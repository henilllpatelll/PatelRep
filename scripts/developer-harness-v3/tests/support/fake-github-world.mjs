// Gamma C-8 (test support, not a test file) — a FAKE GitHub REST service over the SIMULATED world (SimGitHub + SimProduction), so the LIVE reader stack — github-client.mjs -> reader-handlers.mjs ->
// production-view.mjs -> remote-state.mjs -> reader-facts.mjs (provenance 'live') — reads the same world the simulated controllers act on. Hermetic: an injected fetch answering real Response objects; no network,
// no credential, no real repository. It renders what GitHub's REST API returns (runs WITHOUT inputs, run names, actors, attempts, check runs and jobs, the commit listing of main, the workflow file blobs,
// the p10-claim tags and their orphan commit / tree / blob objects with REAL git object ids for the blob and the tree, artifacts as single-member ZIP archives whose SHA-256 is the digest GitHub records, the
// managed releases and their tags) and the owner-configured public runtime identity endpoints. Every documented fault is explicit (`faults`), never random.
import { createHash } from 'node:crypto'
import { crc32 } from 'node:zlib'
import { CI_WORKFLOW, MOBILE_WORKFLOW, STAGING_WORKFLOW } from '../../orchestrator/sim/sim-github.mjs'
import { SIM_P10_BLOB } from '../../orchestrator/sim/sim-production.mjs'
import { sha1 } from '../../orchestrator/sim/sim-world.mjs'
import { WORKFLOWS } from '../../orchestrator/release/release-contract.mjs'
import { SIMULATED_COMPLIANT_SETTINGS } from '../../orchestrator/release/merge-strategy.mjs'
import { bodyForDigest } from '../../transports/github/broker-handlers.mjs'

export const RUNTIME_ENDPOINTS = Object.freeze([Object.freeze({ name: 'api', url: 'https://api.sim.invalid/identity' }), Object.freeze({ name: 'ready', url: 'https://api.sim.invalid/ready' }), Object.freeze({ name: 'web', url: 'https://web.sim.invalid/identity' })])
const BLOB_HOST = 'https://pipelines.blob.core.windows.net'
/** A page of the web app as Next.js renders it: the release in meta tags, and the same names once more inside the page data (which is no tag). */
export const webPage = (w) => new Response(`<!DOCTYPE html><html lang="en"><head><meta charSet="utf-8"/><meta name="viewport" content="width=device-width, initial-scale=1"/>${[['patelrep-release-sha', w.release_sha], ['patelrep-release-version', w.release_version], ['patelrep-api-url', w.api_url]].filter(([, v]) => v !== undefined).map(([k, v]) => `<meta name="${k}" content="${v}"/>`).join('')}</head><body><script>self.__next_f.push([1,"[\\"$\\",\\"meta\\",\\"3\\",{\\"name\\":\\"patelrep-release-sha\\",\\"content\\":\\"${w.release_sha}\\"}]"])</script></body></html>`, { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } })
const json = (status, body, headers = {}) => new Response(body === null ? null : Buffer.isBuffer(body) ? body : JSON.stringify(body), { status, headers: { 'content-type': Buffer.isBuffer(body) ? 'application/zip' : 'application/json', ...headers } })
const iso = (ms) => new Date(Math.floor(ms / 1000) * 1000).toISOString().replace(/\.\d{3}Z$/, 'Z') // GitHub's whole-second timestamps
export const gitId = (type, bytes) => createHash('sha1').update(Buffer.concat([Buffer.from(`${type} ${bytes.length}\0`, 'utf8'), bytes])).digest('hex')
/** a stored (uncompressed) single-member ZIP, as the artifact service returns it */
export function zip(name, obj) {
  const data = Buffer.from(JSON.stringify(obj)); const n = Buffer.from(name); const crc = crc32(data) >>> 0
  const lh = Buffer.alloc(30); lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(20, 4); lh.writeUInt32LE(crc, 14); lh.writeUInt32LE(data.length, 18); lh.writeUInt32LE(data.length, 22); lh.writeUInt16LE(n.length, 26)
  const cd = Buffer.alloc(46); cd.writeUInt32LE(0x02014b50, 0); cd.writeUInt32LE(crc, 16); cd.writeUInt32LE(data.length, 20); cd.writeUInt32LE(data.length, 24); cd.writeUInt16LE(n.length, 28); cd.writeUInt32LE(0, 42)
  const eo = Buffer.alloc(22); eo.writeUInt32LE(0x06054b50, 0); eo.writeUInt16LE(1, 8); eo.writeUInt16LE(1, 10); eo.writeUInt32LE(46 + n.length, 12); eo.writeUInt32LE(30 + n.length + data.length, 16)
  return Buffer.concat([lh, n, data, cd, n, eo])
}
/** the claim objects claimV3Request writes for `doc`: blob = the bytes, tree = exactly one entry claim.json, an orphan commit naming that tree */
export function claimObjects(requestId, doc) {
  const bytes = Buffer.from(doc, 'utf8'); const blob = gitId('blob', bytes); const tree = gitId('tree', Buffer.concat([Buffer.from('100644 claim.json\0', 'utf8'), Buffer.from(blob, 'hex')]))
  const commit = sha1(`p10-claim-commit:${requestId}:${tree}`)
  return { ref: `refs/tags/p10-claim/${requestId}`, blob, tree, commit, objects: { [`git/commits/${commit}`]: { sha: commit, parents: [], tree: { sha: tree }, message: `P10 V3 request claim ${requestId}\n` }, [`git/trees/${tree}`]: { sha: tree, truncated: false, tree: [{ path: 'claim.json', mode: '100644', type: 'blob', sha: blob }] }, [`git/blobs/${blob}`]: { sha: blob, encoding: 'base64', content: bytes.toString('base64') } } }
}
const ARTIFACT_FILE = Object.freeze({ 'production-release-evidence': 'evidence.json', 'production-rollback-evidence': 'evidence.json', 'production-release-stabilization': 'result.json', 'production-release-incident': 'context.json', 'production-incident-closeout': 'closeout.json' })
const strip = ({ simulated, ...d }) => d // a real workflow document carries no simulation label
/** the documents in the shape the REAL workflows upload them (SimProduction keeps its own internal incident record) */
function realDocument(name, d) {
  if (name === 'production-release-incident') return { schema: 'patelrep.production-incident.v1', source_release: { run_id: String(d.release_run_id) }, classification: d.class, candidate: { release_sha: d.failed_sha } }
  return strip(d)
}

/**
 * @param {{github:object, production:object, clock:()=>number, faults?:object}} o  `faults` (all optional, mutable by the test): readsFailUntil (ms: every REST read answers 502 before it), productionListingInconsistent
 *   (the production-release listing's total changes between pages), workflowBlobAtMain ({release|rollback: blob} served for the production workflow file at main), runBlob (blob served at a production run's own head),
 *   claimDoc ((requestId, doc) => doc: what the claim blob holds), claimCommit ((requestId, commit) => commit: the commit the ref names), hideRuns (Set of production run ids missing from listings)
 */
export function createFakeGitHubWorld({ github, production, clock, faults = {} }) {
  const R = github.repository; const calls = []
  const artifactIds = new Map(); const artifactBytes = new Map(); let nextArtifact = 90_000
  const claimStore = new Map() // object path -> object (claim objects, accumulated: a git object, once written, stays readable)
  const mainBlob = (wf) => sha1(`workflow:${wf}:v${github.s.workflow_versions?.[wf] ?? 1}`)
  const prodBlob = (which) => (typeof production.sc.workflowBlobs?.[which] === 'string' ? production.sc.workflowBlobs[which] : SIM_P10_BLOB)
  const prodTitle = (r) => { const i = r.inputs ?? {}; const src = i.automation_source_run_id ? ` (automated request from run ${i.automation_source_run_id})` : ''; return r.workflow === WORKFLOWS.release ? `Production Release ${i.release_sha || 'main-tip'}${src}` : `Production Rollback ${i.target_version}${src}` }
  const runOut = (r) => ({ id: r.id, path: r.workflow, event: r.event, head_sha: r.head_sha, head_branch: r.head_branch ?? null, head_repository: { full_name: R }, pull_requests: r.pr_number ? [{ number: r.pr_number }] : [], run_attempt: r.attempt ?? 1, status: r.status, conclusion: r.conclusion ?? null,
    created_at: iso(r.created_at), ...(r.started_at ? { run_started_at: iso(r.started_at) } : {}), updated_at: iso(r.completed_at ?? r.started_at ?? r.created_at), check_suite_id: r.check_suite_id ?? 70_000_000 + r.id })
  const prodRunOut = (r) => ({ ...runOut({ ...r, head_branch: 'main', check_suite_id: 80_000_000 + r.id }), display_title: prodTitle(r), actor: { login: r.actor }, triggering_actor: { login: r.actor } })
  const visibleProd = (r) => r.deleted !== true && !(faults.hideRuns?.has?.(r.id))
  const prodRunsOf = (wf) => production.s.runs.filter((r) => r.workflow === wf && visibleProd(r))
  const stabRuns = () => production.s.runs.filter((r) => r.workflow === WORKFLOWS.stabilization && r.completed_at <= clock() && visibleProd(r))
  const page = (items, q, key) => { const per = Number(q.per_page ?? 30); const n = Number(q.page ?? 1); const slice = items.slice((n - 1) * per, n * per); return key === null ? slice : { total_count: items.length, [key]: slice } }
  const since = (q) => { const m = /^>=(.+)$/.exec(q.created ?? ''); return m ? Date.parse(m[1]) : -Infinity }
  const artifactsOf = (runId) => {
    const run = production.s.runs.find((r) => r.id === runId); if (!run || !visibleProd(run)) return []
    if (run.workflow === WORKFLOWS.stabilization && run.completed_at > clock()) return []
    return Object.entries(production.s.artifacts[runId] ?? {}).map(([name, doc]) => {
      const k = `${runId}:${name}`; if (!artifactIds.has(k)) { const id = (nextArtifact += 1); artifactIds.set(k, id); artifactBytes.set(id, zip(ARTIFACT_FILE[name] ?? 'document.json', realDocument(name, doc))) }
      const id = artifactIds.get(k); return { id, name, expired: false, size_in_bytes: artifactBytes.get(id).length, digest: `sha256:${createHash('sha256').update(artifactBytes.get(id)).digest('hex')}`, created_at: iso(run.completed_at ?? clock()) }
    })
  }
  /** the claim tags visible NOW, with their objects (written once, kept) */
  const claimRef = (id) => {
    const c = production.s.claims?.[id]; if (!c || c.visible_at > clock()) return null
    const doc = faults.claimDoc ? faults.claimDoc(id, c.doc) : c.doc; const o = claimObjects(id, doc)
    for (const [k, v] of Object.entries(o.objects)) claimStore.set(k, v)
    const commit = faults.claimCommit ? faults.claimCommit(id, o.commit, claimStore) : o.commit
    return { ref: o.ref, object: { type: 'commit', sha: commit } }
  }
  const commitsFrom = (sha) => { const out = []; const seen = new Set(); const stack = [sha]; while (stack.length) { const x = stack.pop(); if (seen.has(x) || !github.s.commits?.[x]) continue; seen.add(x); out.push(x); for (const p of [...github.s.commits[x].parents].reverse()) stack.push(p) } return out }
  const runtime = () => { const rt = production.s.runtime; return { api: { status: rt.health === 'ok' ? 'ok' : 'degraded', db: rt.db, environment: 'production', release_sha: rt.sha, release_version: rt.version }, ready: { status: rt.health === 'ok' ? 'ready' : 'not_ready', database: rt.schema, release_sha: rt.sha, release_version: rt.version }, web: { release_sha: rt.web_sha, release_version: rt.web_version, api_url: production.sc.apiUrlMissing ? undefined : production.sc.apiUrlDrift ? 'https://retired-api.example.invalid' : 'https://noble-cooperation-production.up.railway.app' } } }

  async function fetchImpl(url, o = {}) {
    const u = new URL(url); const q = Object.fromEntries(u.searchParams); calls.push({ method: o.method ?? 'GET', host: u.host, path: u.pathname, query: q, redirect: o.redirect, auth: o.headers?.authorization ?? null })
    if ((o.method ?? 'GET') !== 'GET') return json(405, { message: 'read-only fake' })
    if (Number.isSafeInteger(faults.readsFailUntil) && clock() < faults.readsFailUntil) return json(502, { message: 'Server Error' })
    const ep = RUNTIME_ENDPOINTS.find((e) => e.url === url)
    if (ep) { if (production.s.down) throw new TypeError('fetch failed'); return ep.name === 'web' ? webPage(runtime().web) : json(200, runtime()[ep.name]) }
    if (u.origin === BLOB_HOST) { const b = artifactBytes.get(Number(u.pathname.split('/').pop())); return b ? json(200, b) : json(404, { message: 'gone' }) }
    if (u.host === 'api.github.com' && u.pathname === `/repos/${R}`) { const m = SIMULATED_COMPLIANT_SETTINGS.repository; return json(200, { full_name: R, default_branch: 'main', ...m, ...(faults.repositorySettings ?? {}) }) } // Gamma E-13: merge settings
    if (u.host !== 'api.github.com' || !u.pathname.startsWith(`/repos/${R}/`)) return json(404, { message: 'Not Found' })
    const p = u.pathname.slice(`/repos/${R}/`.length); let m
    if (p === 'git/ref/heads/main') { github.view(); production.tick(); return json(200, { ref: 'refs/heads/main', object: { type: 'commit', sha: github.s.main } }) } // ONE world snapshot per acquisition (the reader reads main first)
    if (p === 'git/matching-refs/heads/dh3') return json(200, Object.entries(github.s.refs).filter(([b]) => b.startsWith('dh3/')).map(([b, v]) => ({ ref: `refs/heads/${b}`, object: { type: 'commit', sha: v.sha } })))
    if (p === 'pulls') return json(200, page([...github.s.prs].sort((a, b) => b.created_at - a.created_at).map((pr) => ({ number: pr.number, state: pr.state, draft: pr.draft === true, head: { ref: pr.head_ref, sha: pr.head_sha, repo: { full_name: R } }, base: { ref: 'main', repo: { full_name: R } },
      title: pr.title, body: typeof pr.body_digest === 'string' ? bodyForDigest(pr.body_digest) : null, // the bytes the publisher broker wrote (broker-handlers.mjs create_pull / update_pull)
      merged_at: pr.merged ? iso(pr.merged_at) : null, merge_commit_sha: pr.merge_commit_sha ?? null, user: { login: pr.author }, created_at: iso(pr.created_at), updated_at: iso(pr.updated_at) })), q, null))
    if (p === 'commits' && /^[0-9a-f]{40}$/.test(q.sha ?? '')) return json(200, page(commitsFrom(q.sha).map((s) => ({ sha: s, commit: { tree: { sha: github.s.commits[s].tree } }, parents: github.s.commits[s].parents.map((x) => ({ sha: x })) })), q, null))
    if ((m = /^actions\/workflows\/([a-z-]+\.yml)\/runs$/.exec(p))) {
      const wf = `.github/workflows/${m[1]}`; const from = since(q)
      if (wf === WORKFLOWS.release || wf === WORKFLOWS.rollback) {
        const runs = prodRunsOf(wf).filter((r) => r.created_at >= from - 1000).sort((a, b) => b.id - a.id).map(prodRunOut)
        const body = page(runs, q, 'workflow_runs'); if (faults.productionListingInconsistent && wf === WORKFLOWS.release) body.total_count += Number(q.page ?? 1) // the total moves between pages
        return json(200, body)
      }
      if (wf === WORKFLOWS.stabilization) return json(200, page(stabRuns().filter((r) => r.created_at >= from - 1000).sort((a, b) => b.id - a.id).map((r) => ({ id: r.id, status: r.status, conclusion: r.conclusion, created_at: iso(r.created_at), updated_at: iso(r.completed_at), event: 'workflow_run', head_branch: 'main', path: WORKFLOWS.stabilization, head_repository: { full_name: R } })), q, 'workflow_runs'))
      if ([CI_WORKFLOW, MOBILE_WORKFLOW, STAGING_WORKFLOW].includes(wf)) return json(200, page(github.s.runs.filter((r) => r.workflow === wf && r.created_at >= from - 1000).sort((a, b) => b.id - a.id).map(runOut), q, 'workflow_runs'))
      return json(200, { total_count: 0, workflow_runs: [] })
    }
    if ((m = /^contents\/(\.github\/workflows\/[a-z-]+\.yml)$/.exec(p))) {
      const wf = m[1]; const ref = q.ref ?? 'main'; const atMain = ref === 'main' || ref === github.s.main
      if (wf === WORKFLOWS.release || wf === WORKFLOWS.rollback) {
        const which = wf === WORKFLOWS.release ? 'release' : 'rollback'
        const sha = atMain && faults.workflowBlobAtMain?.[which] ? faults.workflowBlobAtMain[which] : !atMain && faults.runBlob?.[which] ? faults.runBlob[which] : prodBlob(which)
        return json(200, { type: 'file', path: wf, sha })
      }
      const run = atMain ? null : github.s.runs.find((r) => r.workflow === wf && r.head_sha === ref && typeof r.workflow_blob_sha === 'string')
      return json(200, { type: 'file', path: wf, sha: run ? run.workflow_blob_sha : mainBlob(wf) })
    }
    if ((m = /^actions\/runs\/(\d+)\/attempts\/(\d+)\/jobs$/.exec(p))) {
      const run = Number(m[1]); const a = Number(m[2]); const jobs = (github.s.jobs ?? []).filter((j) => j.run_id === run && j.run_attempt === a)
      return json(200, page(jobs.map((j) => ({ id: j.id, run_id: j.run_id, run_attempt: j.run_attempt, head_sha: j.head_sha, name: j.name, status: j.status, conclusion: j.status === 'completed' ? j.conclusion ?? null : null, check_run_url: `https://api.github.com/repos/${R}/check-runs/${j.check_run_id}` })), q, 'jobs'))
    }
    if ((m = /^(?:commits\/([0-9a-f]{40})|check-suites\/(\d+))\/check-runs$/.exec(p))) {
      const checks = [...github.s.checks, ...(github.s.spoofed ?? [])].filter((c) => (m[1] ? c.head_sha === m[1] : c.check_suite_id === Number(m[2])))
      return json(200, page(checks.map((c) => ({ id: c.id, name: c.name, head_sha: c.head_sha, app: { id: c.app_id ?? null }, status: c.status ?? 'completed', conclusion: c.conclusion ?? null, check_suite: { id: c.check_suite_id ?? null }, details_url: c.details_url ?? null, completed_at: c.completed_at ? iso(c.completed_at) : null })), q, 'check_runs'))
    }
    if ((m = /^git\/ref\/tags\/p10-claim\/([A-Za-z0-9-]{1,80})$/.exec(p))) { const r = claimRef(m[1]); return r ? json(200, r) : json(404, { message: 'Not Found' }) }
    if (/^git\/(commits|trees|blobs)\/[0-9a-f]{40}$/.test(p)) { const x = claimStore.get(p); return x ? json(200, x) : json(404, { message: 'Not Found' }) }
    if ((m = /^actions\/runs\/(\d+)\/artifacts$/.exec(p))) return json(200, page(artifactsOf(Number(m[1])), q, 'artifacts'))
    if ((m = /^actions\/artifacts\/(\d+)\/zip$/.exec(p))) return artifactBytes.has(Number(m[1])) ? json(302, null, { location: `${BLOB_HOST}/artifacts/${m[1]}` }) : json(404, { message: 'Not Found' })
    if (p === 'rulesets') return json(200, page(SIMULATED_COMPLIANT_SETTINGS.rulesets.map((r) => ({ id: r.id, name: 'main', enforcement: r.enforcement })), q, null))
    if ((m = /^rulesets\/(\d+)$/.exec(p))) { const r = SIMULATED_COMPLIANT_SETTINGS.rulesets.find((x) => x.id === Number(m[1])); if (!r) return json(404, { message: 'Not Found' }); const { bypass_actors, ...rest } = structuredClone(r); return json(200, faults.bypassActorsHidden ? rest : { ...rest, bypass_actors }) }
    if (p === 'releases') return json(200, page(production.s.releases.map((r, i) => ({ tag_name: r.tag, draft: r.draft === true, prerelease: false, created_at: iso(Date.UTC(2026, 0, 1) + i * 1000) })).reverse(), q, null))
    if ((m = /^git\/ref\/tags\/(v\d+\.\d+\.\d+)$/.exec(p))) { const r = production.s.releases.find((x) => x.tag === m[1]); return r ? json(200, { ref: `refs/tags/${r.tag}`, object: { type: 'commit', sha: r.sha } }) : json(404, { message: 'Not Found' }) }
    return json(404, { message: 'Not Found' })
  }
  return Object.freeze({ fetchImpl, calls, endpoints: RUNTIME_ENDPOINTS, faults, claimStore })
}
