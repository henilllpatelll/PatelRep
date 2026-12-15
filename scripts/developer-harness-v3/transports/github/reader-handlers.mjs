// Developer Harness V3 (V3 activation WP-E2) — the READER handlers (delivery_verifier account, read-only App token): the remote state every issuer signs from, read by the reader ITSELF. Ports and what they answer:
//   remote_reader    read_view {} -> {observed_at, view}   the delivery view remote-state.mjs validates: repository, main, refs (dh3/*), prs, runs (CI, Mobile CI, Staging Candidate within a window), checks of
//                                                         those heads, jobs + job_listings per run attempt (reader-jobs.mjs normalizeJobsListing: complete or explicitly incomplete), each run's workflow_blob_sha
//                                                         and trusted main's workflow blobs (INT-05), check_suite ids;
//                    read_job_log {run_id, attempt} -> {log}   the failed jobs' logs of that attempt (GitHub's signed download, no Authorization header, allowlisted hosts), bounded to 1 MiB (the TAIL is kept,
//                                                         marked; the start of a log is never silently presented as the whole);
//   ci_observer      read_checks {head_sha} / read_run_attempt {run_id, attempt} / read_jobs {run_id, attempt}
//   staging_observer read_staging_runs {pr_number} / read_candidate_context {pr_number}
//   release_range    read_main {} / read_commits {base, head}  (complete or refused: compare lists at most 250 commits per page)
//   production_reader read_runs {} / read_artifacts {run_id} / read_runtime {}  (runtime = the owner-configured PUBLIC identity endpoints, https, no credential)
//   evidence_capture capture_evidence {run_id}  (the run and its artifact digests, as observed)
// Every argument set is exact (anything else is a CERTAIN refusal before any request). Every listing is complete or refused (github-client paginate). Nothing here writes.
import { githubError, repoPath, readBounded } from './github-client.mjs'
import { normalizeJobsListing } from '../../orchestrator/live/reader-jobs.mjs'

const plain = (x) => x !== null && typeof x === 'object' && !Array.isArray(x) && Object.getPrototypeOf(x) === Object.prototype
const SHA = /^[0-9a-f]{40}$/
const BRANCH = /^dh3\/[a-z0-9-]{1,80}$/
const posInt = (x) => Number.isSafeInteger(x) && x >= 1
const ms = (t) => { const v = Date.parse(t ?? ''); return Number.isFinite(v) ? v : null }
const refuse = (op) => githubError(`READER.ARGS_REFUSED:${op.toUpperCase()}`.slice(0, 80), { certain: true })
const exactKeys = (o, keys) => plain(o) && Object.keys(o).length === keys.length && keys.every((k) => Object.hasOwn(o, k))
export const READER_WORKFLOWS = Object.freeze({ ci: '.github/workflows/ci.yml', mobile: '.github/workflows/mobile-ci.yml', staging: '.github/workflows/staging-candidate.yml' })
export const PRODUCTION_WORKFLOWS = Object.freeze(['.github/workflows/production-release.yml', '.github/workflows/production-rollback.yml'])
export const READER_DEFAULTS = Object.freeze({ windowMs: 7 * 24 * 3600_000, maxRunsPerWorkflow: 1000, maxAttempts: 5, maxLogBytes: 1024 * 1024, maxFailedLogs: 5, maxRuntimeBytes: 16 * 1024,
  logHosts: Object.freeze(['.actions.githubusercontent.com', '.blob.core.windows.net']) })

/** One workflow run, as the delivery rules read it (required-checks.mjs / staging-binding.mjs). */
export function normalizeRun(r, workflow) {
  if (!plain(r) || !posInt(r.id) || r.path !== workflow || !SHA.test(r.head_sha ?? '') || !posInt(r.run_attempt) || !posInt(r.check_suite_id)) throw githubError('READER.RUN_MALFORMED')
  const created = ms(r.created_at); const started = r.run_started_at ? ms(r.run_started_at) : null
  if (created === null || (r.run_started_at && started === null)) throw githubError('READER.RUN_MALFORMED')
  const prs = Array.isArray(r.pull_requests) ? r.pull_requests.filter((x) => posInt(x?.number)) : []
  return { id: r.id, workflow, event: String(r.event ?? ''), head_sha: r.head_sha, head_branch: typeof r.head_branch === 'string' ? r.head_branch : null, pr_number: prs.length === 1 ? prs[0].number : null,
    attempt: r.run_attempt, status: String(r.status ?? ''), conclusion: r.conclusion ?? null, created_at: created, ...(started !== null ? { started_at: started } : {}), check_suite_id: r.check_suite_id,
    display_title: typeof r.display_title === 'string' ? r.display_title.slice(0, 300) : '' }
}
const normalizePull = (pr) => ({ number: pr.number, head_ref: pr.head?.ref ?? null, head_sha: pr.head?.sha ?? null, base_ref: pr.base?.ref ?? null, draft: pr.draft === true, state: pr.state, merged: !!pr.merged_at,
  merge_commit_sha: SHA.test(pr.merge_commit_sha ?? '') ? pr.merge_commit_sha : null, author: pr.user?.login ?? null, created_at: ms(pr.created_at), updated_at: ms(pr.updated_at) })

/**
 * @param {{client:ReturnType<import('./github-client.mjs').createGitHubClient>, clock?:()=>number, windowMs?:number, maxRunsPerWorkflow?:number, runtimeEndpoints?:Array<{name:string, url:string}>, fetchImpl?:Function}} o
 * @returns {{handlers:Record<string, Record<string, Function>>, buildView:(o?:{signal?:AbortSignal})=>Promise<object>, jobLog:(runId:number, attempt:number, o?:object)=>Promise<string>}}
 */
export function createReaderHandlers({ client, clock = Date.now, windowMs = READER_DEFAULTS.windowMs, maxRunsPerWorkflow = READER_DEFAULTS.maxRunsPerWorkflow, runtimeEndpoints = [], fetchImpl = globalThis.fetch, logHosts = READER_DEFAULTS.logHosts }) {
  const R = client.repository; const p = (...s) => repoPath(R, ...s)
  const endpoints = Array.isArray(runtimeEndpoints) ? runtimeEndpoints : []
  for (const e of endpoints) { let u = null; try { u = new URL(e?.url) } catch { u = null } if (!plain(e) || !/^[a-z][a-z0-9_]{0,30}$/.test(e.name ?? '') || !u || u.protocol !== 'https:' || u.username || u.password) throw githubError('READER.RUNTIME_ENDPOINT_INVALID', { certain: true }) }

  const runsOf = async (workflow, { signal, since = clock() - windowMs, extra = {} } = {}) => {
    const r = await client.paginate({ path: p('actions', 'workflows', workflow.split('/').pop(), 'runs'), query: { created: `>=${new Date(since).toISOString()}`, exclude_pull_requests: false, ...extra }, itemsKey: 'workflow_runs', signal, pages: Math.ceil(maxRunsPerWorkflow / 100) })
    return r.items.map((x) => normalizeRun(x, workflow))
  }
  /** ONE attempt's jobs listing, normalized (complete or explicitly incomplete — never guessed) */
  const jobsOf = async (runId, attempt, signal) => {
    let pages = null; try { pages = (await client.paginate({ path: p('actions', 'runs', String(runId), 'attempts', String(attempt), 'jobs'), itemsKey: 'jobs', signal, keepPages: true })).pages } catch (e) { if (e?.code === 'GITHUB.RATE_LIMITED') throw e; pages = null }
    return normalizeJobsListing({ repository: R, runId, runAttempt: attempt, pages: pages ?? [] })
  }
  const blobAt = async (workflow, ref, signal) => { const r = await client.request({ path: p('contents', ...workflow.split('/')), query: { ref }, signal }); if (!plain(r.json) || r.json.type !== 'file' || !SHA.test(r.json.sha ?? '')) throw githubError('READER.BLOB_MALFORMED'); return r.json.sha }
  const checksOf = async (sha, signal) => (await client.paginate({ path: p('commits', sha, 'check-runs'), query: { filter: 'all' }, itemsKey: 'check_runs', signal })).items

  async function buildView({ signal } = {}) {
    const observed_at = clock()
    const main = (await client.request({ path: p('git', 'ref', 'heads', 'main'), signal })).json?.object?.sha
    if (!SHA.test(main ?? '')) throw githubError('READER.MAIN_UNREADABLE')
    const refsJson = (await client.request({ path: p('git', 'matching-refs', 'heads', 'dh3'), signal })).json
    if (!Array.isArray(refsJson)) throw githubError('READER.REFS_MALFORMED')
    const refs = {}; for (const r of refsJson) { const b = String(r?.ref ?? '').replace(/^refs\/heads\//, ''); if (BRANCH.test(b) && SHA.test(r?.object?.sha ?? '')) refs[b] = r.object.sha }
    const prs = (await client.paginate({ path: p('pulls'), query: { state: 'all', base: 'main', sort: 'created', direction: 'desc' }, signal, pages: 10 })).items.filter((x) => BRANCH.test(x?.head?.ref ?? '') && x?.head?.repo?.full_name === R).map(normalizePull)
    const all = []; for (const wf of Object.values(READER_WORKFLOWS)) all.push(...(await runsOf(wf, { signal })))
    const runs = all.filter((r) => r.workflow === READER_WORKFLOWS.staging || BRANCH.test(r.head_branch ?? '')) // the delivery reads V3 candidate runs (dh3/*) and the shared Staging Candidate group; per-run reads stay bounded
    const trusted_workflow_blobs = {}; for (const wf of Object.values(READER_WORKFLOWS)) trusted_workflow_blobs[wf] = await blobAt(wf, main, signal)
    const blobCache = new Map()
    for (const r of runs) if (r.workflow !== READER_WORKFLOWS.staging) { const k = `${r.workflow}@${r.head_sha}`; if (!blobCache.has(k)) blobCache.set(k, await blobAt(r.workflow, r.head_sha, signal)); r.workflow_blob_sha = blobCache.get(k) } // the definition at the run's head (residual: a pull_request run executes the merge ref)
    const jobs = []; const job_listings = []
    for (const r of runs) for (let a = 1; a <= Math.min(r.attempt, READER_DEFAULTS.maxAttempts); a += 1) { const l = await jobsOf(r.id, a, signal); job_listings.push(l.listing); jobs.push(...l.jobs) }
    const byCheckRun = new Map(jobs.map((j) => [j.check_run_id, j]))
    const checks = []
    for (const sha of [...new Set(runs.map((r) => r.head_sha))]) for (const c of await checksOf(sha, signal)) {
      if (!plain(c) || !posInt(c.id)) throw githubError('READER.CHECK_MALFORMED')
      const j = byCheckRun.get(c.id) // R-38: a check run is attributable ONLY through the job whose check run it is; otherwise it binds to no run (run_id null) and never counts
      checks.push({ id: c.id, name: String(c.name ?? ''), head_sha: c.head_sha, app_id: c.app?.id ?? null, status: c.status, conclusion: c.conclusion ?? null, check_suite_id: c.check_suite?.id ?? null, details_url: typeof c.details_url === 'string' ? c.details_url.slice(0, 300) : null,
        run_id: j ? j.run_id : null, attempt: j ? j.run_attempt : null, completed_at: ms(c.completed_at) })
    }
    return { observed_at, view: { repository: R, at: observed_at, main, refs, prs, runs, checks, jobs, job_listings, trusted_workflow_blobs } }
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
          let res; try { res = await fetchImpl(e.url, { method: 'GET', redirect: 'error', signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(15_000)]) : AbortSignal.timeout(15_000), headers: { accept: 'application/json' } }) } catch { identities[e.name] = { reachable: false }; continue }
          if (res.status !== 200) { identities[e.name] = { reachable: false, status: res.status }; continue }
          let j = null; try { j = JSON.parse(await readBounded(res, READER_DEFAULTS.maxRuntimeBytes)) } catch { j = null }
          identities[e.name] = plain(j) ? { reachable: true, identity: j } : { reachable: false }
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
  return Object.freeze({ handlers, buildView, jobLog })
}
