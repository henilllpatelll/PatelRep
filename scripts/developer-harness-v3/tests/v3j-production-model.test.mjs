// Gamma E-2 (G-PRODUCTION-READER) — the reader's FULL production model over a fake GitHub (no network): authenticated artifacts (archive digest = GitHub's recorded digest, one CRC-checked JSON member,
// exact schema), runs bound to their own evidence, incidents derived only from authenticated stabilization documents, release tags resolved through git refs, and the reader's own retained health reads.
// Any inconsistency refuses the WHOLE model (production stays unreachable for the release reader).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { crc32 } from 'node:zlib'
import { createGitHubClient } from '../transports/github/github-client.mjs'
import { MODEL_LIMITS, createProductionModel, memoryHealthStore, singleJsonArchive, webIdentityOf } from '../transports/github/production-view.mjs'
import { createReaderHandlers } from '../transports/github/reader-handlers.mjs'
import { webPage } from './support/fake-github-world.mjs'
import { WORKFLOWS } from '../orchestrator/release/release-contract.mjs'

const REPO = 'henilllpatelll/PatelRep'; const S = (c) => c.repeat(40); const REQ = `v3-rel-${'a'.repeat(24)}`
/** a stored (uncompressed) single-member ZIP, as the artifact service returns it */
function zip(name, obj) {
  const data = Buffer.from(JSON.stringify(obj)); const n = Buffer.from(name); const crc = crc32(data) >>> 0
  const lh = Buffer.alloc(30); lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(20, 4); lh.writeUInt32LE(crc, 14); lh.writeUInt32LE(data.length, 18); lh.writeUInt32LE(data.length, 22); lh.writeUInt16LE(n.length, 26)
  const cd = Buffer.alloc(46); cd.writeUInt32LE(0x02014b50, 0); cd.writeUInt32LE(crc, 16); cd.writeUInt32LE(data.length, 20); cd.writeUInt32LE(data.length, 24); cd.writeUInt16LE(n.length, 28); cd.writeUInt32LE(0, 42)
  const cdOff = 30 + n.length + data.length; const eo = Buffer.alloc(22); eo.writeUInt32LE(0x06054b50, 0); eo.writeUInt16LE(1, 8); eo.writeUInt16LE(1, 10); eo.writeUInt32LE(46 + n.length, 12); eo.writeUInt32LE(cdOff, 16)
  return Buffer.concat([lh, n, data, cd, n, eo])
}
const reply = (status, body, headers = {}) => new Response(body === null ? null : Buffer.isBuffer(body) ? body : JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } })
function world({ tamperDigest = false, renamed = false, web = null } = {}) {
  const evidence = { schema: 'patelrep.production-release-evidence.v1', source: { automation_source_run_id: REQ }, candidate: { release_sha: S('b'), version: 'v1.0.1' }, disposition: 'released', production_verified: true, mutations: {} }
  const stab = { schema: 'patelrep.production-release-stabilization.v1', source_release: { run_id: '501' }, classification: 'post_release_regression' }
  const incident = { schema: 'patelrep.production-incident.v1', source_release: { run_id: '501' }, classification: 'post_release_regression', candidate: { release_sha: S('b') } }
  const rbEv = { schema: 'patelrep.production-rollback-evidence.v1', source: { automation_source_run_id: '601' }, target: { requested_version: 'v1.0.0' }, disposition: 'restored' }
  const arts = { 501: { 'production-release-evidence': zip('evidence.json', evidence) }, 601: { 'production-release-stabilization': zip('result.json', stab), 'production-release-incident': zip('context.json', incident) }, 701: { 'production-rollback-evidence': zip('evidence.json', rbEv) } }
  const ids = new Map(); let n = 9000; const meta = {}
  for (const [run, set] of Object.entries(arts)) meta[run] = Object.entries(set).map(([name, bytes]) => { const id = (n += 1); ids.set(id, bytes); return { id, name, expired: false, digest: `sha256:${tamperDigest && name === 'production-release-incident' ? '0'.repeat(64) : createHash('sha256').update(bytes).digest('hex')}` } })
  const identity = { 'https://api.example.invalid/identity': { status: 'ok', db: 'ok', environment: 'production', release_sha: S('c'), release_version: 'v1.0.0' }, 'https://api.example.invalid/ready': { status: 'ready', database: 'compatible', release_sha: S('c') }, 'https://web.example.invalid/identity': { release_sha: S('c'), release_version: 'v1.0.0', api_url: 'https://noble-cooperation-production.up.railway.app' } }
  const fetchImpl = async (url) => {
    const u = new URL(url); if (u.host === 'web.example.invalid') return web ? web() : webPage(identity[url]); if (identity[url]) return reply(200, identity[url])
    if (u.hostname.endsWith('.blob.core.windows.net')) return reply(200, ids.get(Number(u.pathname.slice(2))), { 'content-type': 'application/zip' })
    const path = u.pathname.replace(`/repos/${REPO}`, '')
    let m
    if (path === `/actions/workflows/${WORKFLOWS.stabilization.split('/').pop()}/runs`) return reply(200, { total_count: 1, workflow_runs: [{ id: 601, event: 'workflow_run', head_branch: 'main', path: WORKFLOWS.stabilization, head_repository: { full_name: REPO }, status: 'completed', conclusion: 'success', created_at: '2030-01-01T00:10:00Z', updated_at: '2030-01-01T00:12:00Z' }] })
    if ((m = /^\/actions\/runs\/(\d+)\/artifacts$/.exec(path))) return reply(200, { total_count: (meta[m[1]] ?? []).length, artifacts: meta[m[1]] ?? [] })
    if ((m = /^\/actions\/artifacts\/(\d+)\/zip$/.exec(path))) return reply(302, null, { location: `https://x.blob.core.windows.net/a${m[1]}` })
    if (path === '/releases') return reply(200, [{ tag_name: 'v1.0.1', draft: false, prerelease: false, created_at: '2030-01-01T00:05:00Z' }, { tag_name: 'v1.0.0', draft: false, prerelease: false, created_at: '2029-12-01T00:00:00Z' }, { tag_name: 'v1.0.2', draft: true }])
    if (path === '/git/ref/tags/v1.0.0') return reply(200, { object: { type: 'commit', sha: S('c') } })
    if (path === '/git/ref/tags/v1.0.1') return reply(200, { object: { type: 'tag', sha: S('9') } })
    if (path === `/git/tags/${S('9')}`) return reply(200, { object: { type: 'commit', sha: S('b') } })
    return reply(404, { message: 'not found' })
  }
  const runs = [{ id: 501, workflow: WORKFLOWS.release, event: 'workflow_dispatch', head_branch: 'main', status: 'completed', conclusion: 'success', created_at: Date.UTC(2030, 0, 1), completed_at: Date.UTC(2030, 0, 1, 0, 9), actor: 'patelrep-v3-releaser[bot]', title: `Production Release ${renamed ? S('d') : S('b')} (automated request from run ${REQ})` },
    { id: 701, workflow: WORKFLOWS.rollback, event: 'workflow_dispatch', head_branch: 'main', status: 'completed', conclusion: 'success', created_at: Date.UTC(2030, 0, 1, 0, 13), completed_at: Date.UTC(2030, 0, 1, 0, 20), actor: 'github-actions[bot]', title: 'Production Rollback v1.0.0 (automated request from run 601)' }]
  const client = createGitHubClient({ repository: REPO, token: async () => 'tkn', fetchImpl })
  const health = memoryHealthStore()
  const model = createProductionModel({ client, fetchImpl, healthStore: health, clock: () => Date.UTC(2030, 0, 1, 1), endpoints: [{ name: 'api', url: 'https://api.example.invalid/identity' }, { name: 'ready', url: 'https://api.example.invalid/ready' }, { name: 'web', url: 'https://web.example.invalid/identity' }] })
  return { model, runs, health }
}

test('Gamma E-2 production model: authenticated artifacts, runs bound to their evidence, incidents from authenticated stabilization documents, tags resolved by git refs, the reader\'s own health reads', async () => {
  const { model, runs, health } = world()
  const r = await model.read({ productionRuns: runs, since: Date.UTC(2029, 11, 25) }); assert.equal(r.ok, true, JSON.stringify(r))
  const p = r.production
  assert.deepEqual(p.runs.find((x) => x.id === 501).inputs, { release_sha: S('b'), automation_source_run_id: REQ })
  assert.deepEqual(p.runs.find((x) => x.id === 601).source_run_id, 501, 'the stabilization run is bound by its OWN authenticated document')
  assert.equal(p.artifacts[501]['production-release-evidence'].disposition, 'released')
  assert.deepEqual(p.incidents, [{ id: 'inc-601', class: 'post_release_regression', state: 'open', release_run_id: 501, rollback_run_id: 701, quarantined: true, failed_sha: S('b') }])
  assert.deepEqual(p.releases, [{ tag: 'v1.0.0', sha: S('c'), draft: false }, { tag: 'v1.0.1', sha: S('b'), draft: false }], 'oldest first, drafts excluded, the annotated tag dereferenced')
  assert.equal(p.runtime.api.release_sha, S('c')); assert.deepEqual(p.deploy_health, [{ at: Date.UTC(2030, 0, 1, 1), ok: true, sha: S('c') }])
  assert.equal((await model.read({ productionRuns: runs, since: Date.UTC(2029, 11, 25) })).production.deploy_health.length, 2, 'every read is retained by the reader itself'); assert.equal(health.recent(10).length, 2)
})

test('Gamma E-2 production model refuses whole: an artifact whose bytes are not its recorded digest, a run renamed against its own evidence, a malformed archive', async () => {
  assert.deepEqual(await world({ tamperDigest: true }).model.read({ productionRuns: world().runs, since: 0 }), { ok: false, code: 'PRODUCTION.ARTIFACT_DIGEST_MISMATCH' })
  const w = world({ renamed: true }); assert.deepEqual(await w.model.read({ productionRuns: w.runs, since: 0 }), { ok: false, code: 'PRODUCTION.RUN_IDENTITY_INCONSISTENT' })
  const good = zip('a.json', { x: 1 }); assert.deepEqual(singleJsonArchive(good), { x: 1 })
  const bad = Buffer.from(good); bad[30 + 'a.json'.length + 5] = 0x32; assert.equal(singleJsonArchive(bad), null, 'a CRC mismatch is no document (the member is still valid JSON: {"x":2})')
  assert.equal(singleJsonArchive(Buffer.concat([good.subarray(0, -22), Buffer.from(good.subarray(-22)).fill(0, 8, 12)])), null, 'not exactly one member')
})

test('doc 93 the web app states its release in two meta tags of a page: exactly one of each, in the form it renders; any other page is no identity and refuses the model', async () => {
  const id = { release_sha: S('c'), release_version: 'v1.0.0' }; const page = await webPage(id).text(); const tag = (n, v) => `<meta name="patelrep-release-${n}" content="${v}"/>`; const SHA_TAG = tag('sha', S('c')); const VERSION_TAG = tag('version', 'v1.0.0')
  assert.ok(page.includes(SHA_TAG) && page.includes(VERSION_TAG)); assert.deepEqual(webIdentityOf(page), id, 'without an API address in the page there is none in the identity')
  assert.deepEqual(webIdentityOf(await webPage({ ...id, api_url: 'https://api.example.invalid' }).text()), { ...id, api_url: 'https://api.example.invalid' })
  for (const [why, html] of Object.entries({
    'no tag of the version': page.replace(VERSION_TAG, ''), 'no tag at all': '<html><head></head></html>', 'the same tag twice': page.replace(SHA_TAG, SHA_TAG + SHA_TAG), 'a second tag with another value': page.replace('</head>', `${tag('sha', S('d'))}</head>`),
    'a second tag in another form': page.replace('</head>', `<META content='${S('d')}' name='patelrep-release-sha'></head>`), 'another order of the attributes': page.replace(SHA_TAG, `<meta content="${S('c')}" name="patelrep-release-sha"/>`),
    'a longer name': page.replace(SHA_TAG, `<meta name="patelrep-release-sha-old" content="${S('c')}"/>`), 'a further attribute': page.replace(SHA_TAG, `<meta name="patelrep-release-sha" data-x="1" content="${S('c')}"/>`), 'an entity in the value': page.replace(VERSION_TAG, tag('version', 'v1.0.0&#32;')),
    'two tags of the API address': page.replace('</head>', '<meta name="patelrep-api-url" content="https://a.invalid"/><meta name="patelrep-api-url" content="https://b.invalid"/></head>'), 'the JSON of the time before': JSON.stringify(id) })) assert.equal(webIdentityOf(html), null, why)
  const read = async (web) => { const w = world({ web }); return w.model.read({ productionRuns: w.runs, since: 0 }) }; const html = (text, status = 200) => () => new Response(text, { status, headers: { 'content-type': 'text/html' } })
  const good = await read(html(page)); assert.equal(good.ok, true, JSON.stringify(good)); assert.deepEqual(good.production.runtime.web, id)
  for (const text of ['<html></html>', page.replaceAll(S('c'), 'unknown'), page.replace('v1.0.0', 'dev'), page + ' '.repeat(MODEL_LIMITS.maxPageBytes)]) assert.deepEqual(await read(html(text)), { ok: false, code: 'PRODUCTION.RUNTIME_IDENTITY_MALFORMED' })
  assert.deepEqual(await read(html(page, 503)), { ok: false, code: 'PRODUCTION.RUNTIME_UNREACHABLE' })
})

test('doc 93 read_runtime reads the page of the web app and the JSON of the others by the same rules, and asks each for its own form', async () => {
  const id = { release_sha: S('c'), release_version: 'v1.0.0' }; const asked = {}; const E = { api: 'https://api.example.invalid/health', web: 'https://web.example.invalid/login' }
  const runtime = async (web) => { const fetchImpl = async (url, o) => { asked[url] = [o.headers.accept, o.redirect, o.headers.authorization]; return url === E.web ? web() : reply(200, { status: 'ok' }) }
    const client = createGitHubClient({ repository: REPO, token: async () => 'tkn', fetchImpl }); return (await createReaderHandlers({ client, fetchImpl, runtimeEndpoints: Object.entries(E).map(([name, url]) => ({ name, url })) }).handlers.production_reader.read_runtime({}, {})).body.identities }
  assert.deepEqual(await runtime(() => webPage(id)), { api: { url: E.api, reachable: true, identity: { status: 'ok' } }, web: { url: E.web, reachable: true, identity: id } })
  assert.deepEqual(asked, { [E.api]: ['application/json', 'error', undefined], [E.web]: ['text/html', 'error', undefined] })
  assert.deepEqual((await runtime(() => reply(200, id))).web, { url: E.web, reachable: false }, 'a page without the tags states no release')
  assert.deepEqual((await runtime(() => reply(404, id))).web, { url: E.web, reachable: false, status: 404 }, 'a page that answers another status is named with its address and that status')
  assert.deepEqual((await runtime(() => { throw new Error('down') })).web, { url: E.web, reachable: false }, 'a fetch that fails is named with its address and states no release')
})
