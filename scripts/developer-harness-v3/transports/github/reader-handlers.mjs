// Developer Harness V3 (V3 activation WP-E2) — the READER handlers (delivery_verifier account, read-only App token): the remote state every issuer signs from, read by the reader ITSELF. Ports and what they answer:
//   remote_reader    read_view {} -> {observed_at, view}   the delivery view remote-state.mjs validates: repository, main, refs (dh3/*), prs, runs (CI, Mobile CI, Staging Candidate within a window); for the runs at
//                                                         a V3 candidate's head and main's newest CI push runs also the checks and the jobs + job_listings per run attempt (reader-jobs.mjs normalizeJobsListing:
//                                                         complete or explicitly incomplete); each CI / Mobile CI run's workflow_blob_sha and trusted main's workflow blobs (INT-05), check_suite ids;
//                    read_job_log {run_id, attempt} -> {log}   the failed jobs' logs of that attempt (GitHub's signed download, no Authorization header, allowlisted hosts), bounded to 1 MiB (the TAIL is kept,
//                                                         marked; the start of a log is never silently presented as the whole);
//   ci_observer      read_checks {head_sha} / read_run_attempt {run_id, attempt} / read_jobs {run_id, attempt}
//   staging_observer read_staging_runs {pr_number} / read_candidate_context {pr_number}
//   release_range    read_main {} / read_commits {base, head}  (complete or refused: compare lists at most 250 commits per page)
//   production_reader read_runs {} / read_artifacts {run_id} / read_runtime {}  (runtime = the owner-configured PUBLIC identity endpoints, https, no credential)
//   evidence_capture capture_evidence {run_id}  (the run and its artifact digests, as observed)
// Every argument set is exact (anything else is a CERTAIN refusal before any request). Every listing is complete or refused (github-client paginate). Nothing here writes.
// V3 activation Gamma E-2 (R-49 reader side, F-3 T-3/T-4/T-6, B-A2/B-A4): `read_view` also carries the PRODUCTION facts the effect rules need, all-or-nothing in ONE view (a failed listing refuses the whole view):
//   * the runs of both production workflows: GitHub's runs API returns NO workflow inputs, so each run carries its actor and the request id and admitted target parsed from its run name (the workflows' `run-name`);
//     a run name alone is spoofable by anyone allowed to dispatch, so the effect rule counts a run as ours only for the mode's V3 App actor (otherwise a conflict, never present and never absent);
//   * the claim tags `refs/tags/p10-claim/<request_id>` (scripts/production-v3-request.mjs claimV3Request: written only after the workflow verified the admission, one orphan commit with one claim.json), each
//     document re-validated here byte for byte; a tag that is not exactly such a claim is reported `invalid` for its request id (a conflict, never absence). A claim outlives its run (T-4);
//   * the request-expiry FENCE: the blob of each production workflow at main, and request_expiry only when that blob is an owner-pinned P10 blob of the release contract.
// The fence is reported ONLY together with the complete runs and claims listings, so an absence can never be proven from a view that could not see a run or a claim.
// Gamma review C-3..C-6 (corrections of the above): (a) every view states the ACQUISITION it is (one successful read: a fresh id and the time the read began) so a signed read can never be minted by re-signing a
// cached view; (b) claim tags are looked up EXACTLY by ref name (`git/ref/tags/p10-claim/<id>`: 200 = a ref, 404 = no such ref) for the requests the reader itself admitted and every request a production run names —
// GitHub's matching-refs listing documents no paging, so no listing semantics are assumed; (c) every claim object is identity-checked locally (blob and tree hashes recomputed from their bytes, the commit's tree
// equal to the tree read); a claim seen at two commits in this process is `moved` (invalid); (d) coverage is stated PER WORKFLOW and the fence is pinned PER WORKFLOW (W8 order: release, rollback); (e) each
// production run carries the blob of its workflow at the run's own head (the definition that ran).
import { createHash, randomBytes } from 'node:crypto'
import { githubError, mapBounded, repoPath } from './github-client.mjs'
import { identityAccept, identityDocument } from './production-view.mjs'
import { bodyForDigest } from './broker-handlers.mjs'
import { normalizeJobsListing } from '../../orchestrator/live/reader-jobs.mjs'
import { canonicalize } from '../../lib/canonical.mjs'
import { REPOSITORY_RELEASE_CONTRACT, V3_APP_ACTORS, p10BlobFor } from '../../orchestrator/release/release-contract.mjs'

const plain = (x) => x !== null && typeof x === 'object' && !Array.isArray(x) && Object.getPrototypeOf(x) === Object.prototype
const SHA = /^[0-9a-f]{40}$/
const BRANCH = /^dh3\/[a-z0-9-]{1,80}$/
const posInt = (x) => Number.isSafeInteger(x) && x >= 1
const ms = (t) => { const v = Date.parse(t ?? ''); return Number.isFinite(v) ? v : null }
const refuse = (op) => githubError(`READER.ARGS_REFUSED:${op.toUpperCase()}`.slice(0, 80), { certain: true })
const exactKeys = (o, keys) => plain(o) && Object.keys(o).length === keys.length && keys.every((k) => Object.hasOwn(o, k))
export const READER_WORKFLOWS = Object.freeze({ ci: '.github/workflows/ci.yml', mobile: '.github/workflows/mobile-ci.yml', staging: '.github/workflows/staging-candidate.yml' })
export const PRODUCTION_WORKFLOWS = Object.freeze(['.github/workflows/production-release.yml', '.github/workflows/production-rollback.yml'])
export const READER_DEFAULTS = Object.freeze({ windowMs: 7 * 24 * 3600_000, maxRunsPerWorkflow: 1000, maxAttempts: 5, maxLogBytes: 1024 * 1024, maxFailedLogs: 5,
  logHosts: Object.freeze(['.actions.githubusercontent.com', '.blob.core.windows.net']), maxClaims: 5000, maxCommitPages: 5, maxMainHeads: 20 })
/** E-2: the V3 production modes as the reader reads them: workflow, run-name grammar (production-release.yml / production-rollback.yml `run-name`), request id shape, the V3 App actor. */
export const PRODUCTION_MODES = Object.freeze({
  release: Object.freeze({ workflow: PRODUCTION_WORKFLOWS[0], fence: 'release', id: /^v3-rel-[0-9a-f]{24}$/, actor: V3_APP_ACTORS.production_releaser, runName: /^Production Release ([0-9a-f]{40}|main-tip) \(automated request from run (v3-rel-[0-9a-f]{24})\)$/ }),
  rollback: Object.freeze({ workflow: PRODUCTION_WORKFLOWS[1], fence: 'rollback', id: /^v3-rec-[0-9a-f]{24}$/, actor: V3_APP_ACTORS.recovery, runName: /^Production Rollback (v(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)) \(automated request from run (v3-rec-[0-9a-f]{24})\)$/ }), // the broker's exact target_version grammar
})
const V3_ID_ANYWHERE = /v3-re[lc]-[0-9a-f]{24}/g
const MAX_TITLE = 4096
export const CLAIM_REF_PREFIX = 'refs/tags/p10-claim/'
const CLAIM_SCHEMA = 'patelrep.developer-harness-v3.p10-request-claim'
const CLAIM_KEYS = 'admission_digest,mode,request_id,run_id,schema,target_sha,version,workflow'
const modeOf = (workflow) => Object.values(PRODUCTION_MODES).find((m) => m.workflow === workflow) ?? null
const login = (a) => (plain(a) && typeof a.login === 'string' && a.login.length > 0 && a.login.length <= 100 ? a.login : null)

/** One workflow run, as the delivery rules read it (required-checks.mjs / staging-binding.mjs). */
export function normalizeRun(r, workflow) {
  if (!plain(r) || !posInt(r.id) || r.path !== workflow || !SHA.test(r.head_sha ?? '') || !posInt(r.run_attempt) || !posInt(r.check_suite_id)) throw githubError('READER.RUN_MALFORMED')
  const created = ms(r.created_at); const started = r.run_started_at ? ms(r.run_started_at) : null
  if (created === null || (r.run_started_at && started === null)) throw githubError('READER.RUN_MALFORMED')
  const prs = Array.isArray(r.pull_requests) ? r.pull_requests.filter((x) => posInt(x?.number)) : []
  return { id: r.id, workflow, event: String(r.event ?? ''), head_sha: r.head_sha, head_branch: typeof r.head_branch === 'string' ? r.head_branch : null, head_repository: typeof r.head_repository?.full_name === 'string' ? r.head_repository.full_name : null, pr_number: prs.length === 1 ? prs[0].number : null,
    attempt: r.run_attempt, status: String(r.status ?? ''), conclusion: r.conclusion ?? null, created_at: created, ...(started !== null ? { started_at: started } : {}), check_suite_id: r.check_suite_id,
    display_title: typeof r.display_title === 'string' ? r.display_title.slice(0, 300) : '' }
}
/**
 * E-2: one PRODUCTION run: the delivery normalization plus its actor and triggering actor, the request id and admitted target parsed from its FULL run name (never the 300-character display copy; null when the
 * name is not exactly a V3 request's), and `title_ids`: every V3 request id the name mentions at all, so a run that names a request id without being exactly that request's run is seen (a conflict), never ignored.
 */
export function normalizeProductionRun(r, workflow) {
  const run = normalizeRun(r, workflow); const title = typeof r.display_title === 'string' ? r.display_title : ''
  if (title.length > MAX_TITLE) throw githubError('READER.RUN_MALFORMED') // never parse a prefix: a run we cannot read whole refuses the view
  const m = modeOf(workflow)?.runName.exec(title) ?? null
  return { ...run, actor: login(r.actor), triggering_actor: login(r.triggering_actor), request_id: m ? m[2] : null, title_target: m ? m[1] : null, title_ids: [...new Set(title.match(V3_ID_ANYWHERE) ?? [])],
    title, completed_at: r.status === 'completed' ? ms(r.updated_at) : null } // Gamma E-2: the full name and completion time the production model reads (production-view.mjs)
}
/** E-2: the claim document exactly as claimV3Request writes it (canonical JSON + "\n", schema v1, the request id of its tag, the mode's workflow), or null. Independent of the writer's code on purpose. */
export function parseClaimDocument(text, requestId) {
  if (typeof text !== 'string' || text.length > 2048 || !text.endsWith('\n')) return null
  let d; try { d = JSON.parse(text) } catch { return null }
  if (!plain(d) || Object.keys(d).sort().join() !== CLAIM_KEYS || `${canonicalize(d)}\n` !== text) return null
  const m = Object.hasOwn(PRODUCTION_MODES, d.mode) ? PRODUCTION_MODES[d.mode] : null
  if (!m || d.schema !== CLAIM_SCHEMA || d.version !== 1 || d.workflow !== m.workflow || d.request_id !== requestId || !m.id.test(requestId) || !SHA.test(d.target_sha) || !/^[0-9a-f]{64}$/.test(d.admission_digest) || !/^[1-9][0-9]{0,15}$/.test(d.run_id)) return null
  return Object.freeze({ ...d })
}
/**
 * Gamma G-REMOTE-READER: the PR metadata the delivery rules compare (effect-subjects.mjs update_pull_request_metadata, the delivery observation's details.pr): the title exactly as GitHub holds it (a non-string
 * or over-long title is null, never truncated) and the body digest ONLY when the body is byte-for-byte the publisher's grammar (broker-handlers.mjs bodyForDigest); any other body — edited, empty, foreign — is
 * null, which those rules read as neither the intended nor the previous metadata (a conflict, never a match).
 */
export function pullBodyDigest(body) { const m = /^PatelRep Developer Harness V3 delivery\.\n\nbody-digest: ([0-9a-f]{64})\n$/.exec(typeof body === 'string' ? body : ''); return m && body === bodyForDigest(m[1]) ? m[1] : null }
const pullTitle = (t) => (typeof t === 'string' && t.length >= 1 && t.length <= 1024 ? t : null)
const normalizePull = (pr) => ({ number: pr.number, head_ref: pr.head?.ref ?? null, head_sha: pr.head?.sha ?? null, base_ref: pr.base?.ref ?? null, draft: pr.draft === true, state: pr.state, merged: !!pr.merged_at,
  merge_commit_sha: SHA.test(pr.merge_commit_sha ?? '') ? pr.merge_commit_sha : null, author: pr.user?.login ?? null, created_at: ms(pr.created_at), updated_at: ms(pr.updated_at),
  title: pullTitle(pr.title), body_digest: pullBodyDigest(pr.body) })

/**
 * @param {{client:ReturnType<import('./github-client.mjs').createGitHubClient>, clock?:()=>number, windowMs?:number, maxRunsPerWorkflow?:number, runtimeEndpoints?:Array<{name:string, url:string}>, fetchImpl?:Function}} o
 * @returns {{handlers:Record<string, Record<string, Function>>, buildView:(o?:{signal?:AbortSignal})=>Promise<object>, jobLog:(runId:number, attempt:number, o?:object)=>Promise<string>}}
 */
export function createReaderHandlers({ client, clock = Date.now, windowMs = READER_DEFAULTS.windowMs, maxRunsPerWorkflow = READER_DEFAULTS.maxRunsPerWorkflow, runtimeEndpoints = [], fetchImpl = globalThis.fetch, logHosts = READER_DEFAULTS.logHosts, claimRequestIds = () => [], productionModel = null }) {
  const R = client.repository; const p = (...s) => repoPath(R, ...s)
  const endpoints = Array.isArray(runtimeEndpoints) ? runtimeEndpoints : []
  for (const e of endpoints) { let u = null; try { u = new URL(e?.url) } catch { u = null } if (!plain(e) || !/^[a-z][a-z0-9_]{0,30}$/.test(e.name ?? '') || !u || u.protocol !== 'https:' || u.username || u.password) throw githubError('READER.RUNTIME_ENDPOINT_INVALID', { certain: true }) }

  const runsOf = async (workflow, { signal, since = clock() - windowMs, extra = {}, normalize = normalizeRun } = {}) => {
    const r = await client.paginate({ path: p('actions', 'workflows', workflow.split('/').pop(), 'runs'), query: { created: `>=${new Date(since).toISOString()}`, exclude_pull_requests: false, ...extra }, itemsKey: 'workflow_runs', signal, pages: Math.ceil(maxRunsPerWorkflow / 100) })
    return r.items.map((x) => normalize(x, workflow))
  }
  /** ONE attempt's jobs listing, normalized (complete or explicitly incomplete — never guessed) */
  const jobsOf = async (runId, attempt, signal) => {
    let pages = null; try { pages = (await client.paginate({ path: p('actions', 'runs', String(runId), 'attempts', String(attempt), 'jobs'), itemsKey: 'jobs', signal, keepPages: true })).pages } catch (e) { if (e?.code === 'GITHUB.RATE_LIMITED') throw e; pages = null }
    return normalizeJobsListing({ repository: R, runId, runAttempt: attempt, pages: pages ?? [] })
  }
  const blobAt = async (workflow, ref, signal) => { const r = await client.request({ path: p('contents', ...workflow.split('/')), query: { ref }, signal }); if (!plain(r.json) || r.json.type !== 'file' || !SHA.test(r.json.sha ?? '')) throw githubError('READER.BLOB_MALFORMED'); return r.json.sha }
  const checksOf = async (sha, signal) => (await client.paginate({ path: p('commits', sha, 'check-runs'), query: { filter: 'all' }, itemsKey: 'check_runs', signal })).items
  /** the check runs of ONE check suite (a workflow run's own): its jobs' check runs, without every other check of the same commit */
  const suiteChecksOf = async (suite, signal) => (await client.paginate({ path: p('check-suites', String(suite), 'check-runs'), query: { filter: 'all' }, itemsKey: 'check_runs', signal })).items
  // E-2 + Gamma C-4/C-6: claim tags. A claim commit is an immutable orphan commit, so its re-validated document is cached by commit id. Every object of the chain is IDENTITY-checked: the blob and the tree are
  // re-hashed from their bytes (git object ids), the commit names exactly that tree and is the object the ref names. A ref seen at another commit than before in THIS process is `moved` (invalid, never ours).
  const claimCache = new Map(); const claimSeen = new Map()
  const gitId = (type, bytes) => createHash('sha1').update(Buffer.concat([Buffer.from(`${type} ${bytes.length}\0`, 'utf8'), bytes])).digest('hex')
  const claimAt = async (sha, id, signal) => {
    const c = (await client.request({ path: p('git', 'commits', sha), signal })).json
    if (!plain(c) || c.sha !== sha || !Array.isArray(c.parents) || c.parents.length !== 0 || !SHA.test(c.tree?.sha ?? '')) return null
    const t = (await client.request({ path: p('git', 'trees', c.tree.sha), signal })).json
    const e = plain(t) && t.sha === c.tree.sha && Array.isArray(t.tree) && t.truncated !== true && t.tree.length === 1 ? t.tree[0] : null
    if (!plain(e) || e.path !== 'claim.json' || e.mode !== '100644' || e.type !== 'blob' || !SHA.test(e.sha ?? '')) return null
    if (gitId('tree', Buffer.concat([Buffer.from('100644 claim.json\0', 'utf8'), Buffer.from(e.sha, 'hex')])) !== c.tree.sha) return null // the tree IS exactly this one entry
    const b = (await client.request({ path: p('git', 'blobs', e.sha), signal })).json
    if (!plain(b) || b.sha !== e.sha || b.encoding !== 'base64' || typeof b.content !== 'string' || b.content.length > 4096) return null
    const bytes = Buffer.from(b.content.replace(/\n/g, ''), 'base64'); if (gitId('blob', bytes) !== e.sha) return null // the bytes ARE that blob
    return parseClaimDocument(bytes.toString('utf8'), id)
  }
  /** ONE exact claim ref: null = definitively no such ref (404); otherwise the document, or {invalid:true} (not exactly a claim of THAT request id, or moved). Anything else refuses the view. */
  const claimOf = async (id, signal) => {
    const r = await client.request({ path: p('git', 'ref', 'tags', 'p10-claim', id), signal, expect: [200, 404] })
    if (r.status === 404) return null
    if (!plain(r.json) || r.json.ref !== `${CLAIM_REF_PREFIX}${id}`) throw githubError('READER.CLAIMS_MALFORMED')
    const sha = r.json.object?.type === 'commit' && SHA.test(r.json.object?.sha ?? '') ? r.json.object.sha : null
    if (sha && claimSeen.has(id) && claimSeen.get(id) !== sha) return Object.freeze({ invalid: true, moved: true }); if (sha) claimSeen.set(id, sha)
    if (sha && !claimCache.has(sha)) claimCache.set(sha, await claimAt(sha, id, signal))
    const c = sha ? claimCache.get(sha) : null; return c && c.request_id === id ? c : Object.freeze({ invalid: true })
  }
  /** the claims of exactly the requests that matter: those this reader admitted (its retained admissions) and every V3 request id a production run names. Complete for that set, or refused. */
  const claimsOf = async (runs, signal) => {
    let own = []; try { own = claimRequestIds() } catch { throw githubError('READER.CLAIM_IDS_UNAVAILABLE') }
    if (!Array.isArray(own)) throw githubError('READER.CLAIM_IDS_UNAVAILABLE')
    const ids = [...new Set([...own, ...runs.flatMap((r) => [r.request_id, ...(r.title_ids ?? [])])])].filter((id) => typeof id === 'string' && Object.values(PRODUCTION_MODES).some((m) => m.id.test(id))).sort()
    if (ids.length > READER_DEFAULTS.maxClaims) throw githubError('GITHUB.LISTING_INCOMPLETE') // never a partial claim set
    const claims = {}; for (const id of ids) { const c = await claimOf(id, signal); if (c !== null) claims[id] = c }
    return { claims, claims_checked: ids }
  }
  /** the production part of ONE view: both workflows' runs, every claim, and the fence — all read, or the view is refused */
  const productionOf = async (main, signal) => {
    const since = clock() - windowMs // the listing reaches back to here and no further: stated in the view so an older dispatch is never read as absent
    const runs = []; const coverage = {}
    for (const m of Object.values(PRODUCTION_MODES)) { runs.push(...(await runsOf(m.workflow, { signal, since, normalize: normalizeProductionRun }))); coverage[m.fence] = { since, complete: true } } // Gamma C-4: coverage stated PER workflow
    const blobs = new Map(); for (const r of runs) { const k = `${r.workflow}@${r.head_sha}`; if (!blobs.has(k)) blobs.set(k, await blobAt(r.workflow, r.head_sha, signal)); r.workflow_blob_sha = blobs.get(k) } // Gamma C-3: the definition that ran
    const { claims, claims_checked } = await claimsOf(runs, signal)
    const expiry = REPOSITORY_RELEASE_CONTRACT.p10?.request_expiry_input === true
    const workflow_fence = {}; for (const m of Object.values(PRODUCTION_MODES)) { const blob_sha = await blobAt(m.workflow, main, signal); const own = p10BlobFor(REPOSITORY_RELEASE_CONTRACT, m.fence); workflow_fence[m.fence] = { request_expiry: expiry && own !== null && blob_sha === own, blob_sha } } // Gamma C-4: THIS workflow's own pinned blob
    // `effects_listing_complete` says exactly this: both production run listings (from `runs_since`), every claim and the fence were read in THIS view. The FULL production model (runtime, artifacts, incidents,
    // releases, the reader's own health reads: G-PRODUCTION-READER) is production-view.mjs, added by buildView only when it was read completely.
    return { runs, production: { runs_since: since, coverage, effects_listing_complete: true, workflow_fence, claims, claims_checked } }
  }

  async function buildView({ signal } = {}) {
    const observed_at = clock(); const acquisition = { id: `acq-${randomBytes(16).toString('hex')}`, acquired_at: observed_at } // Gamma C-5: THIS successful read (minted only here, once per read)
    const main = (await client.request({ path: p('git', 'ref', 'heads', 'main'), signal })).json?.object?.sha
    if (!SHA.test(main ?? '')) throw githubError('READER.MAIN_UNREADABLE')
    const refsJson = (await client.request({ path: p('git', 'matching-refs', 'heads', 'dh3'), signal })).json
    if (!Array.isArray(refsJson)) throw githubError('READER.REFS_MALFORMED')
    const refs = {}; for (const r of refsJson) { const b = String(r?.ref ?? '').replace(/^refs\/heads\//, ''); if (BRANCH.test(b) && SHA.test(r?.object?.sha ?? '')) refs[b] = r.object.sha }
    const prs = (await client.paginate({ path: p('pulls'), query: { state: 'all', base: 'main', sort: 'created', direction: 'desc' }, signal, pages: 10 })).items.filter((x) => BRANCH.test(x?.head?.ref ?? '') && x?.head?.repo?.full_name === R).map(normalizePull)
    const all = (await mapBounded(Object.values(READER_WORKFLOWS), (wf) => runsOf(wf, { signal }))).flat()
    const candidate = (r) => BRANCH.test(r.head_branch ?? '') && r.head_repository === R // a branch NAME proves nothing: only a dh3/* branch of this repository is a V3 candidate
    const runs = all.filter((r) => r.workflow === READER_WORKFLOWS.staging || candidate(r)) // the delivery reads V3 candidate runs and the WHOLE shared Staging Candidate group (busy is busy, whoever started it)
    const trusted_workflow_blobs = {}; const trusted = await mapBounded(Object.values(READER_WORKFLOWS), (wf) => blobAt(wf, main, signal)); Object.values(READER_WORKFLOWS).forEach((wf, i) => { trusted_workflow_blobs[wf] = trusted[i] })
    // Doc 89 §3: jobs and checks are read only for the runs a V3 candidate can have: those at the head of a dh3/* ref, of a V3 pull or of a dh3/* run. On GitHub a Staging Candidate run carries MAIN's commit
    // (R-35): it stays in `runs` (is the shared staging group busy?) and costs no further request.
    const heads = new Set([...Object.values(refs), ...prs.map((x) => x.head_sha), ...runs.filter(candidate).map((r) => r.head_sha)])
    const read = runs.filter((r) => heads.has(r.head_sha)); const attempts = read.flatMap((r) => Array.from({ length: Math.min(r.attempt, READER_DEFAULTS.maxAttempts) }, (_, i) => [r.id, i + 1]))
    // Gamma C-8 (E-2 release ancestry): the CI Gate of the commits main was pushed to — the release reader admits a release target only with it — read for the newest `maxMainHeads` CI push runs on main and
    // bound to a run ONLY through that run's own COMPLETE jobs listing of its latest attempt (R-38: an API-created check run binds to no job and is not included at all)
    const mainRuns = all.filter((r) => r.workflow === READER_WORKFLOWS.ci && r.head_branch === 'main' && r.event === 'push').sort((a, b) => b.created_at - a.created_at || b.id - a.id).slice(0, READER_DEFAULTS.maxMainHeads)
    const listings = await mapBounded([...attempts, ...mainRuns.map((r) => [r.id, r.attempt])], ([id, attempt]) => jobsOf(id, attempt, signal))
    const mainRead = mainRuns.map((r, i) => ({ r, l: listings[attempts.length + i] })) // a run whose jobs could not be read stays in the view with its incomplete listing: leaving it out would let an older run speak for the commit
    // Gamma S8 (D1, R-38): the run, the definition that ran (its workflow blob at its head) and its COMPLETE jobs listing join the view, so the release admission judges the CI Gate exactly like a delivery
    // check (required-checks.mjs checkState: the github-actions app, a job's own check run of this run attempt, the trusted ci.yml definition, a push on main of the exact target)
    runs.push(...mainRead.map((x) => x.r))
    const defined = runs.filter((r) => r.workflow !== READER_WORKFLOWS.staging); const definitions = [...new Map(defined.map((r) => [`${r.workflow}@${r.head_sha}`, r])).entries()]
    const blobs = new Map((await mapBounded(definitions, ([, r]) => blobAt(r.workflow, r.head_sha, signal))).map((b, i) => [definitions[i][0], b]))
    for (const r of defined) r.workflow_blob_sha = blobs.get(`${r.workflow}@${r.head_sha}`) // the definition at the run's head (residual: a pull_request run executes the merge ref)
    const read_listings = [...listings.slice(0, attempts.length), ...mainRead.map((x) => x.l)]; const jobs = read_listings.flatMap((l) => l.jobs); const job_listings = read_listings.map((l) => l.listing)
    const byCheckRun = new Map(jobs.map((j) => [j.check_run_id, j])) // EVERY job is known before the first check is bound: a check of main's commit keeps its run whichever listing shows it first
    const checks = []; const seen = new Set()
    const add = (c, j) => { seen.add(c.id); checks.push({ id: c.id, name: String(c.name ?? ''), head_sha: c.head_sha, app_id: c.app?.id ?? null, status: c.status, conclusion: c.conclusion ?? null, check_suite_id: c.check_suite?.id ?? null, details_url: typeof c.details_url === 'string' ? c.details_url.slice(0, 300) : null,
      run_id: j ? j.run_id : null, attempt: j ? j.run_attempt : null, completed_at: ms(c.completed_at) }) }
    const wellFormed = (c) => { if (!plain(c) || !posInt(c.id)) throw githubError('READER.CHECK_MALFORMED') }
    for (const c of (await mapBounded([...new Set(read.map((r) => r.head_sha))], (sha) => checksOf(sha, signal))).flat()) { wellFormed(c); add(c, byCheckRun.get(c.id)) } // R-38: a check run is attributable ONLY through the job whose check run it is; otherwise it binds to no run (run_id null) and never counts
    const suites = await mapBounded(mainRead, (x) => (x.l.ok ? suiteChecksOf(x.r.check_suite_id, signal) : [])) // no complete listing, no check of that run
    for (const [i, { r, l }] of mainRead.entries()) {
      const own = new Map(l.jobs.map((j) => [j.check_run_id, j]))
      for (const c of suites[i]) { wellFormed(c); const j = own.get(c.id); if (!j || seen.has(c.id) || c.head_sha !== r.head_sha) continue; add(c, j) }
    }
    // Gamma C-8 (E-2 release ancestry): the commit graph reachable from main (GitHub's commit listing of exactly that commit: each commit with its parents and tree), at most `maxCommitPages` pages. A graph cut at
    // the bound says so (`commits_complete: false`); every consumer (merge-lineage.mjs isAncestor / releaseRange / firstParentChain) treats a commit it cannot see as NOT an ancestor: no admission, range or lineage
    const commits = {}; let commitsComplete = false
    for (let page = 1; page <= READER_DEFAULTS.maxCommitPages; page += 1) {
      const batch = (await client.request({ path: p('commits'), query: { sha: main, per_page: 100, page }, signal })).json
      if (!Array.isArray(batch)) throw githubError('READER.COMMITS_MALFORMED')
      for (const c of batch) {
        if (!plain(c) || !SHA.test(c.sha ?? '') || !Array.isArray(c.parents) || c.parents.length > 8 || c.parents.some((x) => !SHA.test(x?.sha ?? '')) || !SHA.test(c.commit?.tree?.sha ?? '') || Object.hasOwn(commits, c.sha)) throw githubError('READER.COMMITS_MALFORMED')
        commits[c.sha] = { parents: c.parents.map((x) => x.sha), tree: c.commit.tree.sha }
      }
      if (batch.length < 100) { commitsComplete = true; break }
    }
    if (!Object.hasOwn(commits, main)) throw githubError('READER.COMMITS_MALFORMED') // the listing is of exactly the main this view read
    const prod = await productionOf(main, signal) // E-2: after the delivery reads (production runs get no job or check reads); any failure refuses the whole view
    // Gamma E-2: the full production model, authenticated by production-view.mjs; `production_unreachable` is false ONLY when it was read completely (otherwise every release-reader production document refuses,
    // while the R-49 effects listing above still stands on its own)
    const model = productionModel ? await productionModel.read({ productionRuns: prod.runs, since: prod.production.runs_since, signal }) : null
    const production = model?.ok === true ? { ...prod.production, ...model.production } : prod.production
    return { observed_at, view: { repository: R, at: observed_at, acquisition, main, refs, prs, runs: [...runs, ...prod.runs], checks, jobs, job_listings, trusted_workflow_blobs, commits, commits_complete: commitsComplete, production, production_unreachable: model?.ok !== true,
      ...(model && model.ok !== true ? { production_model_code: model.code } : {}) } }
  }

  /** The failed jobs' logs of ONE attempt (bounded; the tail is kept). */
  async function jobLog(runId, attempt, { signal } = {}) {
    const l = await jobsOf(runId, attempt, signal); if (!l.ok) throw githubError('READER.JOBS_INCOMPLETE')
    const failed = l.jobs.filter((j) => j.conclusion && j.conclusion !== 'success' && j.conclusion !== 'skipped').slice(0, READER_DEFAULTS.maxFailedLogs)
    const parts = []
    for (const j of failed) {
      const r = await client.request({ path: p('actions', 'jobs', String(j.id), 'logs'), signal, manualRedirect: true, expect: [200] })
      if (r.status !== 302 || typeof r.location !== 'string') throw githubError('READER.LOG_NOT_REDIRECTED')
      parts.push(`== ${j.name} ==\n${await client.download(r.location, { signal, maxBytes: 8 * READER_DEFAULTS.maxLogBytes, hosts: logHosts })}`)
    }
    let log = parts.join('\n'); const max = READER_DEFAULTS.maxLogBytes
    if (Buffer.byteLength(log) > max) { const marker = '[log truncated: earlier bytes omitted]\n'; const tail = Buffer.from(log).subarray(-(max - Buffer.byteLength(marker))).toString('utf8').replace(/^�+/, ''); log = marker + tail }
    return log
  }

  /**
   * Gamma E-13 (G-MERGE-STRATEGY-VERIFIED): the repository merge settings and the rulesets of this repository AS READ by the reader (orchestrator/release/merge-strategy.mjs judges them). Read-only; complete or
   * refused; a field GitHub does not show this credential (e.g. `bypass_actors`) stays ABSENT — the judgment then refuses it, it is never defaulted.
   */
  async function mergeSettings({ signal } = {}) {
    const repo = (await client.request({ path: `/repos/${R}`, signal })).json
    if (!plain(repo) || repo.full_name !== R || typeof repo.default_branch !== 'string') throw githubError('READER.REPOSITORY_MALFORMED')
    const list = (await client.paginate({ path: p('rulesets'), query: { includes_parents: true }, signal, pages: 3 })).items
    const rulesets = []
    for (const x of list) {
      if (!posInt(x?.id)) throw githubError('READER.RULESET_MALFORMED')
      const rs = (await client.request({ path: p('rulesets', String(x.id)), signal })).json
      if (!plain(rs) || rs.id !== x.id || !Array.isArray(rs.rules)) throw githubError('READER.RULESET_MALFORMED')
      rulesets.push({ id: rs.id, enforcement: rs.enforcement ?? null, target: rs.target ?? null, conditions: plain(rs.conditions) ? rs.conditions : null, ...(Array.isArray(rs.bypass_actors) ? { bypass_actors: rs.bypass_actors } : {}), rules: rs.rules.filter(plain).map((r) => ({ type: String(r.type ?? ''), ...(plain(r.parameters) ? { parameters: r.parameters } : {}) })) })
    }
    return { default_branch: repo.default_branch, repository: { allow_merge_commit: repo.allow_merge_commit, allow_squash_merge: repo.allow_squash_merge, allow_rebase_merge: repo.allow_rebase_merge }, rulesets }
  }

  const op = (port, name, keys, fn) => [name, async (a, o = {}) => { if (!exactKeys(a, keys)) throw refuse(name); return { status: 200, body: await fn(a, o) } }]
  const handlers = {
    remote_reader: Object.fromEntries([
      op('remote_reader', 'read_view', [], async (a, { signal }) => buildView({ signal })),
      op('remote_reader', 'read_job_log', ['run_id', 'attempt'], async (a, { signal }) => { if (!posInt(a.run_id) || !posInt(a.attempt)) throw refuse('read_job_log'); return { log: await jobLog(a.run_id, a.attempt, { signal }) } }),
    ]),
    ci_observer: Object.fromEntries([
      op('ci_observer', 'read_checks', ['head_sha'], async (a, { signal }) => { if (!SHA.test(a.head_sha ?? '')) throw refuse('read_checks'); return { checks: (await checksOf(a.head_sha, signal)).map((c) => ({ id: c.id, name: String(c.name ?? ''), head_sha: c.head_sha, app_id: c.app?.id ?? null, status: c.status, conclusion: c.conclusion ?? null, check_suite_id: c.check_suite?.id ?? null })) } }),
      op('ci_observer', 'read_run_attempt', ['run_id', 'attempt'], async (a, { signal }) => {
        if (!posInt(a.run_id) || !posInt(a.attempt)) throw refuse('read_run_attempt')
        const r = (await client.request({ path: p('actions', 'runs', String(a.run_id), 'attempts', String(a.attempt)), signal })).json
        if (!plain(r) || r.id !== a.run_id || r.run_attempt !== a.attempt || ![...Object.values(READER_WORKFLOWS), ...PRODUCTION_WORKFLOWS].includes(r.path)) throw githubError('READER.RUN_MALFORMED')
        return { run: normalizeRun(r, r.path) }
      }),
      op('ci_observer', 'read_jobs', ['run_id', 'attempt'], async (a, { signal }) => { if (!posInt(a.run_id) || !posInt(a.attempt)) throw refuse('read_jobs'); const l = await jobsOf(a.run_id, a.attempt, signal); return { listing: l.listing, jobs: l.jobs } }),
    ]),
    staging_observer: Object.fromEntries([
      op('staging_observer', 'read_staging_runs', ['pr_number'], async (a, { signal }) => { if (!posInt(a.pr_number)) throw refuse('read_staging_runs'); return { runs: (await runsOf(READER_WORKFLOWS.staging, { signal })).filter((r) => r.pr_number === a.pr_number || r.pr_number === null) } }),
      op('staging_observer', 'read_candidate_context', ['pr_number'], async (a, { signal }) => {
        if (!posInt(a.pr_number)) throw refuse('read_candidate_context')
        const pr = (await client.request({ path: p('pulls', String(a.pr_number)), signal })).json
        if (!plain(pr) || pr.number !== a.pr_number || pr.base?.repo?.full_name !== R) throw githubError('READER.PULL_MALFORMED')
        return { pr: normalizePull(pr) }
      }),
    ]),
    release_range: Object.fromEntries([
      op('release_range', 'read_main', [], async (a, { signal }) => { const s = (await client.request({ path: p('git', 'ref', 'heads', 'main'), signal })).json?.object?.sha; if (!SHA.test(s ?? '')) throw githubError('READER.MAIN_UNREADABLE'); return { main: s } }),
      op('release_range', 'read_commits', ['base', 'head'], async (a, { signal }) => {
        if (!SHA.test(a.base ?? '') || !SHA.test(a.head ?? '')) throw refuse('read_commits')
        const r = (await client.request({ path: p('compare', `${a.base}...${a.head}`), query: { per_page: 250 }, signal })).json
        if (!plain(r) || !Array.isArray(r.commits) || !Number.isSafeInteger(r.total_commits)) throw githubError('READER.COMPARE_MALFORMED')
        if (r.commits.length !== r.total_commits) throw githubError('GITHUB.LISTING_INCOMPLETE') // more than one page: refused, never a partial range
        return { status: String(r.status ?? ''), ahead_by: r.ahead_by, behind_by: r.behind_by, merge_base: r.merge_base_commit?.sha ?? null, commits: r.commits.map((c) => ({ sha: c.sha, parents: (c.parents ?? []).map((x) => x.sha) })) }
      }),
    ]),
    production_reader: Object.fromEntries([
      op('production_reader', 'read_runs', [], async (a, { signal }) => { const runs = []; for (const wf of PRODUCTION_WORKFLOWS) runs.push(...(await runsOf(wf, { signal }))); return { runs } }),
      op('production_reader', 'read_artifacts', ['run_id'], async (a, { signal }) => {
        if (!posInt(a.run_id)) throw refuse('read_artifacts')
        const items = (await client.paginate({ path: p('actions', 'runs', String(a.run_id), 'artifacts'), itemsKey: 'artifacts', signal })).items
        return { artifacts: items.map((x) => ({ id: x.id, name: String(x.name ?? '').slice(0, 200), size_in_bytes: x.size_in_bytes, digest: typeof x.digest === 'string' ? x.digest.slice(0, 100) : null, expired: x.expired === true, created_at: ms(x.created_at) })) }
      }),
      op('production_reader', 'read_runtime', [], async (a, { signal }) => {
        const identities = {}
        for (const e of endpoints) {
          const at = (x) => { identities[e.name] = { url: e.url, ...x } } // every answer names the address it came from
          let res; try { res = await fetchImpl(e.url, { method: 'GET', redirect: 'error', signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(15_000)]) : AbortSignal.timeout(15_000), headers: { accept: identityAccept(e.name) } }) } catch { at({ reachable: false }); continue }
          if (res.status !== 200) { at({ reachable: false, status: res.status }); continue }
          const j = await identityDocument(e.name, res)
          at(j !== null ? { reachable: true, identity: j } : { reachable: false })
        }
        return { identities }
      }),
    ]),
    evidence_capture: Object.fromEntries([
      op('evidence_capture', 'capture_evidence', ['run_id'], async (a, { signal }) => {
        if (!posInt(a.run_id)) throw refuse('capture_evidence')
        const r = (await client.request({ path: p('actions', 'runs', String(a.run_id)), signal })).json
        if (!plain(r) || r.id !== a.run_id || !PRODUCTION_WORKFLOWS.includes(r.path)) throw githubError('READER.RUN_MALFORMED')
        const artifacts = (await client.paginate({ path: p('actions', 'runs', String(a.run_id), 'artifacts'), itemsKey: 'artifacts', signal })).items
        return { run: normalizeRun(r, r.path), artifacts: artifacts.map((x) => ({ id: x.id, name: String(x.name ?? '').slice(0, 200), digest: typeof x.digest === 'string' ? x.digest.slice(0, 100) : null })) }
      }),
    ]),
  }
  return Object.freeze({ handlers, buildView, jobLog, mergeSettings })
}
