// Developer Harness V3 (Gamma E-2, G-PRODUCTION-READER) — the FULL production model the release reader consumes (orchestrator/issuer/release-reader.mjs `view.production`), read by the reader account ITSELF and
// authenticated piece by piece. Nothing here writes, and nothing is taken from the controller:
//   runtime        the owner-configured PUBLIC identity endpoints `api`, `ready` (JSON) and `web` (a PAGE of the web app: its release stands in two meta tags, webIdentityOf below), https, no credential, bounded, strict
//                  shape. API / web / readiness consistency is judged by the release reader (runtimeOf);
//   runs           production-release and production-rollback runs (the effects listing: actor, triggering actor, attempt, request id) with `inputs` parsed from the FULL run name (the workflows' `run-name`) and
//                  cross-checked against the run's own authenticated evidence; production-release-stabilization runs, each bound to its source release run by its OWN authenticated stabilization document;
//   artifacts      only the documented artifact of each run kind, each AUTHENTICATED: the archive's SHA-256 equals the artifact digest GitHub recorded at upload, the archive holds exactly one JSON member whose CRC-32
//                  matches, and the document has its exact schema; a missing / expired / duplicated artifact is ABSENT (never guessed); a digest or archive mismatch refuses the whole model;
//   incidents      derived ONLY from authenticated stabilization documents: a production-release-incident opens one; its rollback is the rollback run whose automation source is that stabilization run (the
//                  auto-rollback request's `workflow_run.id`), quarantined once that rollback's evidence shows the target restored; a production-incident-closeout naming that rollback closes it;
//   releases       the managed (non-draft) GitHub releases, oldest first, each tag RESOLVED to its commit through the git refs API (an annotated tag dereferenced) — never the release's target text;
//   deploy_health  the reader's OWN runtime reads, retained in the reader's store (`healthStore`), so verification needs independent, time-spaced reads — never a workflow's own report.
// All or nothing: any failure returns {ok:false} and the view says `production_unreachable: true` (every release-reader production document refuses). The R-49 effects listing is independent of this model.
import { createHash } from 'node:crypto'
import { appendFileSync, readFileSync } from 'node:fs'
import { crc32, inflateRawSync } from 'node:zlib'
import { githubError, mapBounded, readBounded, repoPath } from './github-client.mjs'
import { WORKFLOWS } from '../../orchestrator/release/release-contract.mjs'

export const MODEL_LIMITS = Object.freeze({ maxArchiveBytes: 512 * 1024, maxEntryBytes: 256 * 1024, maxIdentityBytes: 16 * 1024, maxPageBytes: 256 * 1024, releasePages: 3, healthKeep: 40, artifactHosts: Object.freeze(['.blob.core.windows.net', '.actions.githubusercontent.com']) })
/** run kind -> the artifacts the release reader reads, with their exact schemas (the real workflows' upload names) */
export const PRODUCTION_ARTIFACTS = Object.freeze({
  release: Object.freeze({ 'production-release-evidence': 'patelrep.production-release-evidence.v1' }),
  rollback: Object.freeze({ 'production-rollback-evidence': 'patelrep.production-rollback-evidence.v1' }),
  stabilization: Object.freeze({ 'production-release-stabilization': 'patelrep.production-release-stabilization.v1', 'production-release-incident': 'patelrep.production-incident.v1', 'production-incident-closeout': 'patelrep.production-incident-closeout.v1' }),
})
const SHA = /^[0-9a-f]{40}$/
const VERSION = /^v(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)$/
const SOURCE = /^[A-Za-z0-9-]{1,40}$/
const RELEASE_NAME = /^Production Release ([0-9a-f]{40}|main-tip)(?: \(automated request from run ([A-Za-z0-9-]{1,40})\))?$/
const ROLLBACK_NAME = /^Production Rollback (v(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*))(?: \(automated request from run ([A-Za-z0-9-]{1,40})\))?$/
const plain = (x) => x !== null && typeof x === 'object' && !Array.isArray(x) && Object.getPrototypeOf(x) === Object.prototype
const str = (x, n = 100) => typeof x === 'string' && x.length > 0 && x.length <= n
const fail = (code) => githubError(code)

/** The single JSON member of a GitHub artifact archive (ZIP: one entry, stored or deflated, CRC-32 checked), or null. Reads the central directory, so streaming archives (data descriptors) parse too. */
export function singleJsonArchive(buf, { maxEntryBytes = MODEL_LIMITS.maxEntryBytes } = {}) {
  try {
    if (!Buffer.isBuffer(buf) || buf.length < 22) return null
    let e = -1; for (let i = buf.length - 22; i >= Math.max(0, buf.length - 22 - 0xffff); i -= 1) if (buf.readUInt32LE(i) === 0x06054b50) { e = i; break }
    if (e < 0 || buf.readUInt16LE(e + 10) !== 1) return null // exactly one member
    const cd = buf.readUInt32LE(e + 16); if (buf.readUInt32LE(cd) !== 0x02014b50) return null
    const method = buf.readUInt16LE(cd + 10); const crc = buf.readUInt32LE(cd + 16); const csize = buf.readUInt32LE(cd + 20); const usize = buf.readUInt32LE(cd + 24)
    const name = buf.subarray(cd + 46, cd + 46 + buf.readUInt16LE(cd + 28)).toString('utf8'); const lh = buf.readUInt32LE(cd + 42)
    if (!/^[A-Za-z0-9._-]{1,100}\.json$/.test(name) || usize > maxEntryBytes || buf.readUInt32LE(lh) !== 0x04034b50) return null
    const start = lh + 30 + buf.readUInt16LE(lh + 26) + buf.readUInt16LE(lh + 28); const data = buf.subarray(start, start + csize); if (data.length !== csize) return null
    const raw = method === 0 ? data : method === 8 ? inflateRawSync(data, { maxOutputLength: maxEntryBytes }) : null
    if (!raw || raw.length !== usize || (crc32(raw) >>> 0) !== crc) return null
    const doc = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(raw)); return plain(doc) ? doc : null
  } catch { return null }
}

/** member of the web identity -> the meta tag that carries it (apps/web/app/layout.tsx). `api_url` is optional: the web app does not publish it today, so the drift check of the release reader has nothing to judge until it does. */
const WEB_TAGS = Object.freeze({ release_sha: 'patelrep-release-sha', release_version: 'patelrep-release-version', api_url: 'patelrep-api-url' })
/** The release identity a page of the web app states: exactly ONE tag per name, in exactly the form the app renders. Anything else (absent, twice, another form) is no identity: null, never a guess. */
export function webIdentityOf(html) {
  const tags = String(html).match(/<meta\b[^>]*>/gi) ?? []; const out = {}
  for (const [key, name] of Object.entries(WEB_TAGS)) {
    const named = tags.filter((t) => t.toLowerCase().includes(name)); if (named.length === 0 && key === 'api_url') continue
    const m = named.length === 1 ? /^<meta name="([a-z-]+)" content="([^"<>&]{1,300})"\s?\/?>$/.exec(named[0]) : null
    if (!m || m[1] !== name) return null
    out[key] = m[2]
  }
  return out
}
/** What an identity endpoint is asked for, and its bounded answer as a plain document (null = none). One definition for the production model and for `read_runtime`. */
export const identityAccept = (name) => (name === 'web' ? 'text/html' : 'application/json')
export async function identityDocument(name, res) {
  try { const d = name === 'web' ? webIdentityOf(await readBounded(res, MODEL_LIMITS.maxPageBytes)) : JSON.parse(await readBounded(res, MODEL_LIMITS.maxIdentityBytes)); return plain(d) ? d : null } catch { return null }
}

const identityShape = {
  api: (j) => str(j.status, 40) && str(j.db, 40) && str(j.environment, 40) && SHA.test(j.release_sha ?? '') && VERSION.test(j.release_version ?? ''),
  ready: (j) => str(j.status, 40) && str(j.database, 40) && SHA.test(j.release_sha ?? ''),
  web: (j) => SHA.test(j.release_sha ?? '') && VERSION.test(j.release_version ?? '') && (j.api_url === undefined || (str(j.api_url, 300) && /^https:\/\//.test(j.api_url))),
}
const ms = (t) => { const v = Date.parse(t ?? ''); return Number.isFinite(v) ? v : null }

/**
 * @param {{client:object, fetchImpl?:Function, endpoints:Array<{name:string, url:string}>, healthStore:{append:Function, recent:Function}, clock?:()=>number, hosts?:string[]}} o
 * @returns {{read:(o:{productionRuns:object[], since:number, signal?:AbortSignal})=>Promise<{ok:true, production:object}|{ok:false, code:string}>}}
 */
export function createProductionModel({ client, fetchImpl = globalThis.fetch, endpoints = [], healthStore, clock = Date.now, hosts = MODEL_LIMITS.artifactHosts } = {}) {
  const R = client.repository; const p = (...s) => repoPath(R, ...s)
  if (!healthStore || typeof healthStore.append !== 'function' || typeof healthStore.recent !== 'function') throw githubError('PRODUCTION.HEALTH_STORE_MISSING', { certain: true })
  const byName = Object.fromEntries((Array.isArray(endpoints) ? endpoints : []).map((e) => [e?.name, e?.url]))
  for (const n of ['api', 'ready', 'web']) { let u = null; try { u = new URL(byName[n]) } catch { u = null } if (!u || u.protocol !== 'https:' || u.username || u.password) throw githubError('PRODUCTION.RUNTIME_ENDPOINT_INVALID', { certain: true }) }

  async function identity(name, signal) {
    let res; try { res = await fetchImpl(byName[name], { method: 'GET', redirect: 'error', signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(15_000)]) : AbortSignal.timeout(15_000), headers: { accept: identityAccept(name) } }) } catch { throw fail('PRODUCTION.RUNTIME_UNREACHABLE') }
    if (res.status !== 200) throw fail('PRODUCTION.RUNTIME_UNREACHABLE')
    const j = await identityDocument(name, res)
    if (j === null || !identityShape[name](j)) throw fail('PRODUCTION.RUNTIME_IDENTITY_MALFORMED')
    return j
  }
  /** one run's documented artifacts: absent ones are absent; a present one is authenticated or the model is refused */
  async function artifactsOf(runId, kind, signal) {
    const items = (await client.paginate({ path: p('actions', 'runs', String(runId), 'artifacts'), itemsKey: 'artifacts', signal })).items; const out = {}
    for (const [name, schema] of Object.entries(PRODUCTION_ARTIFACTS[kind])) {
      const live = items.filter((x) => x?.name === name && x.expired !== true); if (live.length === 0) continue; if (live.length > 1) throw fail('PRODUCTION.ARTIFACT_AMBIGUOUS')
      const a = live[0]; const digest = /^sha256:([0-9a-f]{64})$/.exec(a.digest ?? '')?.[1]; if (!digest || !Number.isSafeInteger(a.id)) throw fail('PRODUCTION.ARTIFACT_UNAUTHENTICATED')
      const r = await client.request({ path: p('actions', 'artifacts', String(a.id), 'zip'), signal, manualRedirect: true }); if (r.status !== 302 || typeof r.location !== 'string') throw fail('PRODUCTION.ARTIFACT_NOT_REDIRECTED')
      const zip = await client.download(r.location, { signal, maxBytes: MODEL_LIMITS.maxArchiveBytes, hosts, binary: true })
      if (createHash('sha256').update(zip).digest('hex') !== digest) throw fail('PRODUCTION.ARTIFACT_DIGEST_MISMATCH') // the bytes ARE the uploaded artifact
      const doc = singleJsonArchive(zip); if (!doc || doc.schema !== schema) throw fail('PRODUCTION.ARTIFACT_DOCUMENT_INVALID')
      out[name] = doc
    }
    return out
  }
  const stabilizationRuns = async (since, signal) => (await client.paginate({ path: p('actions', 'workflows', WORKFLOWS.stabilization.split('/').pop(), 'runs'), query: { created: `>=${new Date(since).toISOString()}` }, itemsKey: 'workflow_runs', signal, pages: 10 })).items
  async function releases(signal) {
    const items = (await client.paginate({ path: p('releases'), signal, pages: MODEL_LIMITS.releasePages })).items.filter((x) => x?.draft !== true && x?.prerelease !== true)
    const out = await mapBounded(items.filter((x) => VERSION.test(x.tag_name ?? '')), async (x) => { // any other tag is not a managed release tag
      const ref = (await client.request({ path: p('git', 'ref', 'tags', x.tag_name), signal })).json
      let obj = ref?.object; if (obj?.type === 'tag') obj = (await client.request({ path: p('git', 'tags', obj.sha), signal })).json?.object
      if (obj?.type !== 'commit' || !SHA.test(obj.sha ?? '')) throw fail('PRODUCTION.RELEASE_TAG_UNRESOLVED')
      return { tag: x.tag_name, sha: obj.sha, draft: false, created_at: ms(x.created_at) }
    })
    return out.sort((a, b) => (a.created_at ?? 0) - (b.created_at ?? 0)).map(({ created_at, ...r }) => r)
  }

  async function read({ productionRuns, since, signal } = {}) {
    try {
      if (!Array.isArray(productionRuns) || !Number.isSafeInteger(since)) return { ok: false, code: 'PRODUCTION.MODEL_INPUT_INVALID' }
      const runtime = { api: await identity('api', signal), ready: await identity('ready', signal), web: await identity('web', signal) }
      const runs = []; const artifacts = {}
      for (const r of productionRuns) {
        const release = r.workflow === WORKFLOWS.release; const m = (release ? RELEASE_NAME : ROLLBACK_NAME).exec(r.title ?? '')
        const inputs = m ? (release ? { release_sha: m[1] === 'main-tip' ? null : m[1], automation_source_run_id: m[2] ?? null } : { target_version: m[1], automation_source_run_id: m[2] ?? null }) : {}
        // Gamma S8 (D3, C-3): EVIDENCE only from a run of exactly this workflow, dispatched on main (the trusted ref); any other run (another branch, event or workflow) keeps its busy weight and nothing else
        const trusted = r.event === 'workflow_dispatch' && r.head_branch === 'main'
        const docs = trusted && r.status === 'completed' ? await artifactsOf(r.id, release ? 'release' : 'rollback', signal) : {}
        const ev = docs[release ? 'production-release-evidence' : 'production-rollback-evidence']
        // the run's name and its own authenticated evidence must tell the same story (a renamed or relabelled run is not this request's run)
        if (ev && ((ev.source?.automation_source_run_id ?? null) !== (inputs.automation_source_run_id ?? null) || (release ? (inputs.release_sha && ev.candidate?.release_sha !== inputs.release_sha) : ev.target?.requested_version !== inputs.target_version))) throw fail('PRODUCTION.RUN_IDENTITY_INCONSISTENT')
        if (Object.keys(docs).length) artifacts[r.id] = docs
        runs.push({ id: r.id, workflow: r.workflow, status: r.status, conclusion: r.conclusion ?? null, created_at: r.created_at, completed_at: r.completed_at ?? null, actor: r.actor ?? null, inputs, trusted })
      }
      const stabs = []
      for (const s of await stabilizationRuns(since, signal)) {
        if (!Number.isSafeInteger(s?.id) || s.id < 1) throw fail('PRODUCTION.RUN_MALFORMED')
        // Gamma S8 (D3, C-3): only the default-branch definition triggered by a release (workflow_run, head branch main, this repository, this workflow path) is stabilization / incident evidence
        if (s.event !== 'workflow_run' || s.head_branch !== 'main' || s.path !== WORKFLOWS.stabilization || s.head_repository?.full_name !== R) continue
        const docs = s.status === 'completed' ? await artifactsOf(s.id, 'stabilization', signal) : {}
        const st = docs['production-release-stabilization']; const source = st ? Number(st.source_release?.run_id) : null
        if (st && !(Number.isSafeInteger(source) && source > 0)) throw fail('PRODUCTION.ARTIFACT_DOCUMENT_INVALID')
        if (Object.keys(docs).length) artifacts[s.id] = docs
        const run = { id: s.id, workflow: WORKFLOWS.stabilization, status: String(s.status ?? ''), conclusion: s.conclusion ?? null, created_at: ms(s.created_at), completed_at: s.status === 'completed' ? ms(s.updated_at) : null, source_run_id: source, trusted: true }
        runs.push(run); stabs.push({ run, docs })
      }
      const evidenceOf = (id, name) => artifacts[id]?.[name] ?? null
      const incidents = []
      for (const { run, docs } of stabs) {
        const d = docs['production-release-incident']; if (!d) continue
        if (Number(d.source_release?.run_id) !== run.source_run_id) throw fail('PRODUCTION.INCIDENT_SOURCE_INCONSISTENT')
        if (!runs.some((y) => y.workflow === WORKFLOWS.release && y.id === run.source_run_id && y.trusted === true)) continue // D3: an incident of no trusted release run admits nothing
        const rb = runs.filter((y) => y.workflow === WORKFLOWS.rollback && y.inputs?.automation_source_run_id === String(run.id)).sort((a, b) => b.id - a.id)[0] ?? null
        const rev = rb ? evidenceOf(rb.id, 'production-rollback-evidence') : null
        const closed = rb !== null && stabs.some((x) => String(x.docs['production-incident-closeout']?.reentry?.rollback_run_id ?? '') === String(rb.id) && x.docs['production-incident-closeout']?.closed === true)
        incidents.push({ id: `inc-${run.id}`, class: String(d.classification ?? ''), state: closed ? 'closed' : 'open', release_run_id: run.source_run_id, rollback_run_id: rb?.id ?? null, quarantined: rev?.disposition === 'restored', failed_sha: SHA.test(d.candidate?.release_sha ?? '') ? d.candidate.release_sha : null })
      }
      const rel = await releases(signal)
      const a = runtime.api; const rd = runtime.ready
      healthStore.append({ at: clock(), ok: a.status === 'ok' && a.db === 'ok' && rd.status === 'ready' && rd.release_sha === a.release_sha, sha: a.release_sha }) // the reader's OWN read, retained
      const deploy_health = healthStore.recent(MODEL_LIMITS.healthKeep)
      return { ok: true, production: { runtime, runs, artifacts, incidents, releases: rel, deploy_health } }
    } catch (e) { return { ok: false, code: typeof e?.code === 'string' && /^(PRODUCTION|GITHUB|TOKEN)\.[A-Z0-9_.]{1,60}$/.test(e.code) ? e.code : 'PRODUCTION.MODEL_FAILED' } }
  }
  return Object.freeze({ read })
}

/** The reader's durable health history: one JSON line per own read in the reader's state directory (bounded read of the newest rows; an unreadable line is skipped, never invented). */
export function fileHealthStore(file) {
  const parse = (l) => { try { const r = JSON.parse(l); return plain(r) && Number.isSafeInteger(r.at) && typeof r.ok === 'boolean' && SHA.test(r.sha ?? '') ? { at: r.at, ok: r.ok, sha: r.sha } : null } catch { return null } }
  return Object.freeze({
    append: (r) => appendFileSync(file, `${JSON.stringify({ at: r.at, ok: r.ok === true, sha: r.sha })}\n`, { mode: 0o600 }),
    recent: (n) => { let t = ''; try { t = readFileSync(file, 'utf8') } catch { t = '' } return t.split('\n').filter(Boolean).slice(-n).map(parse).filter(Boolean) },
  })
}
/** An in-memory health history (tests; the reader assembly keeps the reader's in its own store). Bounded. */
export function memoryHealthStore(max = 200) { const rows = []; return Object.freeze({ append: (r) => { rows.push(Object.freeze({ ...r })); if (rows.length > max) rows.shift() }, recent: (n) => rows.slice(-n).map((r) => ({ ...r })) }) }
