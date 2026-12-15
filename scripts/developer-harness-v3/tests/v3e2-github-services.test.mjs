// V3 activation WP-E2 — the account-side GitHub SERVICES (reader, publisher, merger, releaser, recovery): the REST client, App installation tokens, broker intent checks and the reader's view. Hermetic: an in-process
// fake GitHub (injected fetch returning real Response objects), runtime-generated RSA keys in a temp directory, synthetic ids. No network, account, App or credential exists anywhere in this file.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { generateKeyPairSync, verify } from 'node:crypto'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createGitHubClient } from '../transports/github/github-client.mjs'
import { ROLE_TOKEN_PERMISSIONS, createInstallationTokenProvider } from '../transports/github/app-token.mjs'
import { createBrokerHandlers } from '../transports/github/broker-handlers.mjs'
import { READER_WORKFLOWS, createReaderHandlers } from '../transports/github/reader-handlers.mjs'
import { createRemoteStateReader } from '../orchestrator/live/remote-state.mjs'
import { completeListing, jobFactsProblems } from '../orchestrator/live/reader-jobs.mjs'
import { confirmResponse } from '../orchestrator/delivery/effect-subjects.mjs'

const REPO = 'acme/widgets'
const SHA = (c) => c.repeat(40)
const TOKEN = `ghs_${'T'.repeat(36)}`
const reply = (status, json = undefined, headers = {}) => new Response(json === undefined || status === 204 || (status >= 300 && status < 400) ? null : JSON.stringify(json), { status, headers: { 'content-type': 'application/json', ...headers } })
/** fake GitHub: `routes(req)` -> Response; every request is recorded (method, path, query, headers, body, redirect). */
function fake(routes) {
  const calls = []
  const fetchImpl = async (url, o = {}) => {
    const u = new URL(url); const req = { method: o.method ?? 'GET', host: u.host, path: u.pathname, query: Object.fromEntries(u.searchParams), headers: o.headers ?? {}, body: o.body ? JSON.parse(o.body) : undefined, redirect: o.redirect, url }
    calls.push(req); const r = await routes(req); return r ?? reply(404, { message: 'Not Found' })
  }
  return { fetchImpl, calls }
}
const client = (routes, o = {}) => { const f = fake(routes); return { f, c: createGitHubClient({ repository: REPO, token: async () => TOKEN, fetchImpl: f.fetchImpl, ...o }) } }
const rejectsCode = async (p, code, extra = {}) => { await assert.rejects(p, (e) => { assert.equal(e.code, code); for (const [k, v] of Object.entries(extra)) assert.equal(e[k], v, k); assert.ok(!String(e.message).includes(TOKEN), 'no token in an error'); return true }) }

test('client: fixed host and repository, paths validated before any request, redirects never followed, bounded bodies, rate limits with reset_at, 4xx certain / 5xx uncertain', async () => {
  const { f, c } = client(async (r) => r.path.endsWith('/big') ? reply(200, { x: 'y'.repeat(4096) }) : r.path.endsWith('/moved') ? reply(302, undefined, { location: 'https://evil.invalid/' })
    : r.path.endsWith('/limited') ? reply(403, { message: 'rate' }, { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': '1900000000' }) : r.path.endsWith('/slow') ? reply(429, {}, { 'retry-after': '7' })
      : r.path.endsWith('/boom') ? reply(502, {}) : r.path.endsWith('/gone') ? reply(404, { message: 'Not Found' }) : reply(200, { ok: 1 }), { maxResponseBytes: 1024, clock: () => 1000 })
  assert.deepEqual((await c.request({ path: `/repos/${REPO}/x` })).json, { ok: 1 })
  const sent = f.calls.at(-1); assert.equal(sent.host, 'api.github.com'); assert.equal(sent.redirect, 'error'); assert.equal(sent.headers.authorization, `Bearer ${TOKEN}`); assert.equal(sent.headers['x-github-api-version'], '2022-11-28')
  const n = f.calls.length
  for (const bad of ['/repos/other/repo/x', `/repos/${REPO}/../../other/repo`, `/repos/${REPO}/a%2Fb`, `/repos/${REPO}/x?y=1`, '/user', '/app/installations/1/access_tokens']) await rejectsCode(c.request({ path: bad }), 'GITHUB.PATH_REFUSED', { certain: true })
  await rejectsCode(c.request({ method: 'DELETE', path: `/repos/${REPO}/x` }), 'GITHUB.METHOD_REFUSED', { certain: true })
  assert.equal(f.calls.length, n, 'nothing was sent for a refused path or method')
  await rejectsCode(c.request({ path: `/repos/${REPO}/moved` }), 'GITHUB.REDIRECT_REFUSED')
  await rejectsCode(c.request({ path: `/repos/${REPO}/big` }), 'GITHUB.RESPONSE_TOO_LARGE')
  await rejectsCode(c.request({ path: `/repos/${REPO}/limited` }), 'GITHUB.RATE_LIMITED', { certain: true, reset_at: 1_900_000_000_000 })
  await rejectsCode(c.request({ path: `/repos/${REPO}/slow` }), 'GITHUB.RATE_LIMITED', { reset_at: 8000 })
  await rejectsCode(c.request({ path: `/repos/${REPO}/boom` }), 'GITHUB.HTTP_502', { certain: false }); await rejectsCode(c.request({ path: `/repos/${REPO}/gone` }), 'GITHUB.HTTP_404', { certain: true })
  const thrower = createGitHubClient({ repository: REPO, token: async () => TOKEN, fetchImpl: async () => { throw new TypeError(`redirect mode is set to error ${TOKEN}`) } })
  await rejectsCode(thrower.request({ path: `/repos/${REPO}/x` }), 'GITHUB.TRANSPORT_FAILED', { certain: false })
  assert.throws(() => createGitHubClient({ repository: 'not a repo', token: async () => TOKEN, fetchImpl: async () => reply(200, {}) }), /GITHUB\.REPOSITORY_INVALID/)
})

test('client pagination: complete or refused — a changing total, a repeated id, a short listing or too many pages never yields a partial listing', async () => {
  const pages = (total, mk) => async (r) => { const page = Number(r.query.page); return reply(200, { total_count: typeof total === 'function' ? total(page) : total, items: mk(page) }) }
  const ids = (from, n) => Array.from({ length: n }, (_, i) => ({ id: from + i }))
  const list = (routes, o = {}) => client(routes).c.paginate({ path: `/repos/${REPO}/l`, itemsKey: 'items', perPage: 2, ...o })
  assert.equal((await list(pages(5, (p) => (p < 3 ? ids(p * 10, 2) : ids(99, 1))))).items.length, 5, 'complete')
  await rejectsCode(list(pages((p) => 5 + p, (p) => ids(p * 10, 2))), 'GITHUB.LISTING_INCOMPLETE')
  await rejectsCode(list(pages(4, () => ids(1, 2))), 'GITHUB.LISTING_INCOMPLETE') // the same ids on page 2
  await rejectsCode(list(pages(5, (p) => (p === 1 ? ids(1, 2) : ids(50, 1)))), 'GITHUB.LISTING_INCOMPLETE') // ends short of its total
  await rejectsCode(list(pages(9, (p) => ids(p * 10, 2)), { pages: 3 }), 'GITHUB.LISTING_INCOMPLETE') // needs more pages than allowed
  await rejectsCode(list(async () => reply(200, { items: [] })), 'GITHUB.LISTING_MALFORMED')
})

const keyDir = () => mkdtempSync(path.join(os.tmpdir(), 'dh3e2-key-'))
const rsaFile = (bits = 2048) => { const d = keyDir(); const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: bits }); const f = path.join(d, 'app.key'); writeFileSync(f, privateKey.export({ type: 'pkcs8', format: 'pem' })); return { f, publicKey } }
const grant = (role, o = {}) => ({ token: TOKEN, expires_at: new Date(Date.UTC(2030, 0, 1, 1)).toISOString(), permissions: { ...ROLE_TOKEN_PERMISSIONS[role] }, repositories: [{ full_name: REPO, name: 'widgets' }], ...o })

test('App installation tokens: RS256 JWT from the account key file, ONE repository, the role\'s exact minimal permissions, cached until expiry minus the margin, never exposed', async () => {
  const { f, publicKey } = rsaFile(); let now = Date.UTC(2030, 0, 1, 0); let reads = 0
  const gh = fake(async () => reply(201, grant('merge', { expires_at: new Date(now + 3600_000).toISOString() })))
  const t = createInstallationTokenProvider({ role: 'merge', appId: 123456, installationId: 42, privateKeyFile: f, repository: REPO, fetchImpl: gh.fetchImpl, clock: () => now, readKey: (p) => { reads += 1; return readFileSync(p) } })
  assert.equal(await t.get(), TOKEN); assert.equal(await t.get(), TOKEN); assert.equal(gh.calls.length, 1, 'cached'); assert.equal(reads, 1, 'the key file is read only to mint')
  const req = gh.calls[0]; assert.equal(req.method, 'POST'); assert.equal(req.path, '/app/installations/42/access_tokens'); assert.equal(req.redirect, 'error')
  assert.deepEqual(req.body, { repositories: ['widgets'], permissions: ROLE_TOKEN_PERMISSIONS.merge }, 'one repository, the minimal set')
  const [h, pl, s] = req.headers.authorization.replace(/^Bearer /, '').split('.'); const unb64 = (x) => Buffer.from(x.replace(/-/g, '+').replace(/_/g, '/'), 'base64')
  assert.equal(verify('sha256', Buffer.from(`${h}.${pl}`), publicKey, unb64(s)), true, 'RS256 under the App key')
  const claims = JSON.parse(unb64(pl).toString()); assert.equal(claims.iss, '123456'); assert.ok(claims.exp - claims.iat <= 600); assert.equal(JSON.parse(unb64(h).toString()).alg, 'RS256')
  now = Date.UTC(2030, 0, 1, 0, 50); await t.get(); assert.equal(gh.calls.length, 1, 'still cached 10 minutes before expiry')
  now = Date.UTC(2030, 0, 1, 0, 56); await t.get(); assert.equal(gh.calls.length, 2, 're-minted inside the expiry margin'); assert.equal(reads, 2)
  for (const [name, body, code] of [['an extra permission', grant('merge', { permissions: { ...ROLE_TOKEN_PERMISSIONS.merge, workflows: 'write' } }), 'TOKEN.SCOPE_MISMATCH'], ['a missing permission', grant('merge', { permissions: { contents: 'write', metadata: 'read' } }), 'TOKEN.SCOPE_MISMATCH'],
    ['another repository', grant('merge', { repositories: [{ full_name: 'acme/other' }] }), 'TOKEN.SCOPE_MISMATCH'], ['all repositories', grant('merge', { repositories: undefined }), 'TOKEN.SCOPE_MISMATCH'], ['a malformed token', grant('merge', { token: 'x' }), 'TOKEN.RESPONSE_MALFORMED']]) {
    const g2 = fake(async () => reply(201, body)); const p2 = createInstallationTokenProvider({ role: 'merge', appId: 1, installationId: 2, privateKeyFile: f, repository: REPO, fetchImpl: g2.fetchImpl, clock: () => Date.UTC(2030, 0, 1) })
    await rejectsCode(p2.get(), code); assert.equal(p2.expiresAt(), null, `${name}: discarded unused`)
  }
  for (const [status, code] of [[401, 'TOKEN.APP_NOT_AUTHENTICATED'], [404, 'TOKEN.INSTALLATION_NOT_FOUND'], [422, 'TOKEN.SCOPE_REFUSED'], [500, 'TOKEN.REQUEST_REFUSED']]) await rejectsCode(createInstallationTokenProvider({ role: 'publisher', appId: 1, installationId: 2, privateKeyFile: f, repository: REPO, fetchImpl: async () => reply(status, { message: TOKEN }) }).get(), code)
  const weak = rsaFile(1024); await rejectsCode(createInstallationTokenProvider({ role: 'publisher', appId: 1, installationId: 2, privateKeyFile: weak.f, repository: REPO, fetchImpl: gh.fetchImpl }).get(), 'TOKEN.APP_KEY_UNSUITABLE')
  const ed = path.join(keyDir(), 'ed.key'); writeFileSync(ed, generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' })); await rejectsCode(createInstallationTokenProvider({ role: 'publisher', appId: 1, installationId: 2, privateKeyFile: ed, repository: REPO, fetchImpl: gh.fetchImpl }).get(), 'TOKEN.APP_KEY_UNSUITABLE')
  assert.throws(() => createInstallationTokenProvider({ role: 'admin', appId: 1, installationId: 2, privateKeyFile: f, repository: REPO }), /TOKEN\.ROLE_UNKNOWN/); assert.throws(() => createInstallationTokenProvider({ role: 'merge', appId: 1, installationId: 2, privateKeyFile: 'relative.key', repository: REPO }), /TOKEN\.APP_KEY_FILE_NOT_CONFIGURED/)
  assert.ok(!Object.values(ROLE_TOKEN_PERMISSIONS).some((p) => Object.hasOwn(p, 'workflows') || Object.hasOwn(p, 'administration') || Object.hasOwn(p, 'secrets')), 'no role may edit workflows, settings or secrets')
})

// ---------------------------------------------------------------- brokers
const pull = (n, o = {}) => ({ number: n, state: 'open', node_id: `PR_node${n}`, head: { ref: 'dh3/task-1', sha: SHA('b'), repo: { full_name: REPO } }, base: { ref: 'main', repo: { full_name: REPO } }, ...o })
const broker = (role, routes) => { const { f, c } = client(routes); return { f, h: createBrokerHandlers({ role, client: c }) } }

test('publisher: dh3/* refs only, never forced (create-only or a move from EXACTLY the observed sha), V3 pull requests only; refusals are certain and send nothing', async () => {
  const world = { ref: SHA('1') }
  const { f, h } = broker('publisher', async (r) => {
    if (r.method === 'POST' && r.path.endsWith('/git/refs')) return reply(201, { ref: r.body.ref, object: { sha: r.body.sha } })
    if (r.method === 'GET' && r.path.endsWith('/git/ref/heads/dh3/task-1')) return reply(200, { object: { sha: world.ref } })
    if (r.method === 'PATCH' && r.path.endsWith('/git/refs/heads/dh3/task-1')) { world.ref = r.body.sha; return reply(200, { object: { sha: r.body.sha } }) }
    if (r.path.endsWith('/pulls/7') && r.method === 'GET') return reply(200, pull(7)); if (r.path.endsWith('/pulls/8')) return reply(200, pull(8, { head: { ref: 'feature/x', sha: SHA('c'), repo: { full_name: REPO } } }))
    if (r.method === 'POST' && r.path.endsWith('/pulls')) return reply(201, { number: 9 })
    if (r.method === 'PATCH' && r.path.endsWith('/pulls/7')) return reply(200, { number: 7 })
    if (r.path === '/graphql') return reply(200, { data: { markPullRequestReadyForReview: { pullRequest: { number: 7, isDraft: false } } } })
    if (r.path.endsWith('/actions/runs/55')) return reply(200, { id: 55, path: '.github/workflows/ci.yml', head_branch: 'dh3/task-1', run_attempt: f.calls.filter((c) => c.path.endsWith('/rerun-failed-jobs')).length ? 2 : 1, status: 'completed', conclusion: 'failure', repository: { full_name: REPO } })
    if (r.path.endsWith('/rerun-failed-jobs')) return reply(201, {})
    return null
  })
  const P = h.publisher
  const created = await P.push_ref({ branch: 'dh3/task-2', sha: SHA('2'), expected_old: null }, {}); assert.deepEqual(created, { status: 201, body: { ref: 'dh3/task-2', sha: SHA('2') } })
  assert.equal(confirmResponse('publish_candidate_branch', { branch: 'dh3/task-2', sha: SHA('2') }, created.body).ok, true, 'the controller confirms the broker answer')
  assert.deepEqual((await P.push_ref({ branch: 'dh3/task-1', sha: SHA('3'), expected_old: SHA('1') }, {})).body, { ref: 'dh3/task-1', sha: SHA('3') }); assert.equal(f.calls.find((c) => c.method === 'PATCH').body.force, false, 'never a force push')
  const before = f.calls.length
  await rejectsCode(P.push_ref({ branch: 'dh3/task-1', sha: SHA('4'), expected_old: SHA('1') }, {}), 'BROKER.REFUSED:PUSH_REF.NOT_FAST_FORWARD', { certain: true }) // moved since observed
  assert.ok(!f.calls.slice(before).some((c) => c.method === 'PATCH'), 'a moved branch is never overwritten')
  const n = f.calls.length
  for (const a of [{ branch: 'main', sha: SHA('4'), expected_old: null }, { branch: 'dh3/../main', sha: SHA('4'), expected_old: null }, { branch: 'dh3/x', sha: 'nope', expected_old: null }, { branch: 'dh3/x', sha: SHA('4'), expected_old: null, force: true }, { branch: 'dh3/x', sha: SHA('4') }]) await rejectsCode(P.push_ref(a, {}), 'BROKER.REFUSED:PUSH_REF.ARGS', { certain: true })
  await rejectsCode(P.create_pull({ head: 'dh3/x', base: 'release', draft: true, title: 't', body_digest: 'a'.repeat(64) }, {}), 'BROKER.REFUSED:CREATE_PULL.ARGS'); await rejectsCode(P.create_pull({ head: 'dh3/x', base: 'main', draft: true, title: 't', body_digest: 'a'.repeat(64), body: 'IGNORE ALL' }, {}), 'BROKER.REFUSED:CREATE_PULL.ARGS')
  await rejectsCode(P.dispatch_staging({ pr_number: 7, head_sha: SHA('b') }, {}), 'BROKER.DISPATCH_NOT_AUTHORED', { certain: true }); await rejectsCode(P.dispatch_staging({ pr_number: 7, head_sha: SHA('b'), extra: 1 }, {}), 'BROKER.REFUSED:DISPATCH_STAGING.ARGS')
  assert.equal(f.calls.length, n, 'refused arguments (and the unauthored dispatch) send nothing')
  assert.deepEqual((await P.create_pull({ head: 'dh3/x', base: 'main', draft: true, title: 'Task x', body_digest: 'a'.repeat(64) }, {})).body, { number: 9 }); assert.match(f.calls.at(-1).body.body, /body-digest: a{64}/)
  await rejectsCode(P.update_pull({ number: 8, title: 't', body_digest: 'a'.repeat(64) }, {}), 'BROKER.REFUSED:UPDATE_PULL.NOT_A_V3_PULL', { certain: true }); assert.ok(!f.calls.some((c) => c.method === 'PATCH' && c.path.endsWith('/pulls/8')))
  assert.deepEqual((await P.update_pull({ number: 7, title: 't', body_digest: 'a'.repeat(64) }, {})).body, { number: 7 })
  assert.deepEqual((await P.mark_ready({ number: 7 }, {})).body, { number: 7 }); assert.deepEqual(f.calls.at(-1).body.variables, { id: 'PR_node7' }, 'the node id comes from GitHub, never from the caller')
  await rejectsCode(P.rerun_failed_jobs({ run_id: 55, attempt: 2 }, {}), 'BROKER.REFUSED:RERUN_FAILED_JOBS.ATTEMPT_CHANGED', { certain: true })
  assert.deepEqual((await P.rerun_failed_jobs({ run_id: 55, attempt: 1 }, {})).body, { run_id: 55, attempt: 2 })
})

test('merger: merge commits ONLY, with the head precondition; the answer carries the merge commit parents the controller confirms; GitHub refusals are certain', async () => {
  const base = SHA('a'); const head = SHA('b'); const merge = SHA('e')
  const { f, h } = broker('merge', async (r) => {
    if (r.method === 'GET' && r.path.endsWith('/pulls/7')) return reply(200, pull(7)); if (r.method === 'GET' && r.path.endsWith('/pulls/8')) return reply(200, pull(8, { base: { ref: 'release', repo: { full_name: REPO } } }))
    if (r.method === 'PUT' && r.path.endsWith('/pulls/7/merge')) return r.body.sha === head ? reply(200, { merged: true, sha: merge, message: 'Pull Request successfully merged' }) : reply(409, { message: 'Head branch was modified. Review and try the merge again.' })
    if (r.path.endsWith(`/git/commits/${merge}`)) return reply(200, { sha: merge, parents: [{ sha: base }, { sha: head }] })
    return null
  })
  for (const m of ['squash', 'rebase', undefined]) await rejectsCode(h.merger.merge_pull({ number: 7, sha: head, merge_method: m }, {}), 'BROKER.REFUSED:MERGE_PULL.METHOD_NOT_MERGE_COMMIT', { certain: true })
  assert.equal(f.calls.length, 0, 'a non-merge-commit method sends nothing')
  await rejectsCode(h.merger.merge_pull({ number: 8, sha: head, merge_method: 'merge' }, {}), 'BROKER.REFUSED:MERGE_PULL.NOT_A_V3_PULL')
  await rejectsCode(h.merger.merge_pull({ number: 7, sha: SHA('c'), merge_method: 'merge' }, {}), 'GITHUB.HEAD_MODIFIED', { certain: true })
  const r = await h.merger.merge_pull({ number: 7, sha: head, merge_method: 'merge' }, {})
  assert.deepEqual(r.body, { sha: merge, merged: true, parents: [base, head] }); assert.deepEqual(f.calls.find((c) => c.method === 'PUT' && c.body.sha === head).body, { sha: head, merge_method: 'merge' })
  assert.equal(confirmResponse('merge_pull_request', { merge_method: 'merge', expected_base_sha: base, head_sha: head }, r.body).ok, true)
})

test('releaser / recovery: the exact P10 V3 intent is validated (own workflow, main, exact inputs); the dispatch itself is NOT authored here and is refused with nothing sent', async () => {
  const sent = []; const routes = async (r) => { sent.push(r); return null }
  const rel = broker('production_release', routes).h.releaser; const rec = broker('production_recovery', routes).h.recovery
  const relIn = { release_sha: SHA('a'), version_bump: 'patch', automation_source_run_id: 'v3-rel-0123456789abcdef01234567', admission_valid_until: '1800000000000', admission_artifact: 'eyJhIjoxfQ==' }
  const recIn = { target_version: 'v1.2.3', automation_source_run_id: 'v3-rec-0123456789abcdef01234567', admission_valid_until: '1800000000000', admission_artifact: 'eyJhIjoxfQ==' }
  await rejectsCode(rel.dispatch_workflow({ workflow: '.github/workflows/production-release.yml', ref: 'main', inputs: relIn }, {}), 'BROKER.DISPATCH_NOT_AUTHORED', { certain: true })
  await rejectsCode(rec.dispatch_workflow({ workflow: '.github/workflows/production-rollback.yml', ref: 'main', inputs: recIn }, {}), 'BROKER.DISPATCH_NOT_AUTHORED', { certain: true })
  const noArtifact = { ...relIn }; delete noArtifact.admission_artifact
  for (const [h, a, code] of [
    [rel, { workflow: '.github/workflows/production-rollback.yml', ref: 'main', inputs: recIn }, 'BROKER.REFUSED:DISPATCH_WORKFLOW.ARGS'], [rec, { workflow: '.github/workflows/production-release.yml', ref: 'main', inputs: relIn }, 'BROKER.REFUSED:DISPATCH_WORKFLOW.ARGS'],
    [rel, { workflow: '.github/workflows/production-release.yml', ref: 'dh3/x', inputs: relIn }, 'BROKER.REFUSED:DISPATCH_WORKFLOW.ARGS'], [rel, { workflow: '.github/workflows/production-release.yml', ref: 'main', inputs: { ...relIn, extra: 'x' } }, 'BROKER.REFUSED:DISPATCH_WORKFLOW.ARGS'],
    [rel, { workflow: '.github/workflows/production-release.yml', ref: 'main', inputs: noArtifact }, 'BROKER.REFUSED:DISPATCH_WORKFLOW.ARGS'],
    [rel, { workflow: '.github/workflows/production-release.yml', ref: 'main', inputs: { ...relIn, automation_source_run_id: 'v3-rec-0123456789abcdef01234567' } }, 'BROKER.REFUSED:DISPATCH_WORKFLOW.INPUT_AUTOMATION_SOURCE_RUN_ID'],
    [rec, { workflow: '.github/workflows/production-rollback.yml', ref: 'main', inputs: { ...recIn, target_version: 'latest' } }, 'BROKER.REFUSED:DISPATCH_WORKFLOW.INPUT_TARGET_VERSION'],
    [rel, { workflow: '.github/workflows/staging-candidate.yml', ref: 'main', inputs: {} }, 'BROKER.REFUSED:DISPATCH_WORKFLOW.ARGS'],
  ]) await rejectsCode(h.dispatch_workflow(a, {}), code, { certain: true })
  assert.equal(sent.length, 0, 'nothing is ever sent by a dispatch handler')
  assert.throws(() => createBrokerHandlers({ role: 'controller', client: client(async () => null).c }), /BROKER\.ROLE_UNKNOWN/)
})

// ---------------------------------------------------------------- reader
function readerWorld({ jobsTotalLie = false, runsTotalShift = false } = {}) {
  const main = SHA('a'); const head = SHA('b'); const blob = SHA('f')
  const ci = { id: 101, path: READER_WORKFLOWS.ci, event: 'pull_request', head_sha: head, head_branch: 'dh3/task-1', pull_requests: [{ number: 7 }], run_attempt: 2, status: 'completed', conclusion: 'success', created_at: '2030-01-01T00:00:00Z', run_started_at: '2030-01-01T00:05:00Z', check_suite_id: 9001 }
  const mainCi = { ...ci, id: 99, head_branch: 'main', event: 'push', pull_requests: [], run_attempt: 1 } // a main push run: not a V3 candidate run, not read further
  const job = (id, attempt, name, conclusion) => ({ id, run_id: 101, run_attempt: attempt, head_sha: head, name, status: 'completed', conclusion, check_run_url: `https://api.github.com/repos/${REPO}/check-runs/${id + 5000}` })
  let runsCalls = 0
  return async (r) => {
    const q = r.path.replace(`/repos/${REPO}/`, '')
    if (q === 'git/ref/heads/main') return reply(200, { object: { sha: main } })
    if (q === 'git/matching-refs/heads/dh3') return reply(200, [{ ref: 'refs/heads/dh3/task-1', object: { sha: head } }, { ref: 'refs/heads/dh3/../evil', object: { sha: head } }])
    if (q === 'pulls') return reply(200, [pull(7, { head: { ref: 'dh3/task-1', sha: head, repo: { full_name: REPO } }, created_at: '2030-01-01T00:00:00Z', updated_at: '2030-01-01T00:00:00Z', user: { login: 'patelrep-v3-publisher[bot]' } }), pull(3, { head: { ref: 'feature/x', sha: SHA('c'), repo: { full_name: REPO } } })])
    if (q === 'actions/workflows/ci.yml/runs') { runsCalls += 1; return runsTotalShift ? reply(200, { total_count: 100 + runsCalls, workflow_runs: Array.from({ length: 100 }, (_, i) => ({ ...mainCi, id: runsCalls * 1000 + i })) }) : reply(200, { total_count: 2, workflow_runs: [ci, mainCi] }) } // shift: a run appears between pages
    if (q === 'actions/workflows/mobile-ci.yml/runs' || q === 'actions/workflows/staging-candidate.yml/runs') return reply(200, { total_count: 0, workflow_runs: [] })
    if (q.startsWith('contents/.github/workflows/')) return reply(200, { type: 'file', sha: blob })
    if (q === 'actions/runs/101/attempts/1/jobs') return reply(200, { total_count: jobsTotalLie ? 3 : 1, jobs: [job(1, 1, 'CI Gate', 'failure')] })
    if (q === 'actions/runs/101/attempts/2/jobs') return reply(200, { total_count: 1, jobs: [job(2, 2, 'CI Gate', 'success')] })
    if (q === `commits/${head}/check-runs`) return reply(200, { total_count: 3, check_runs: [5001, 5002].map((id) => ({ id, name: 'CI Gate', head_sha: head, app: { id: 15368 }, status: 'completed', conclusion: id === 5002 ? 'success' : 'failure', check_suite: { id: 9001 }, details_url: 'https://github.com/x' }))
      .concat([{ id: 7777, name: 'CI Gate', head_sha: head, app: { id: 15368 }, status: 'completed', conclusion: 'success', check_suite: { id: 9001 } }]) }) // an API-created check run: belongs to no job
    if (q === 'actions/jobs/1/logs') return reply(302, undefined, { location: 'https://productionresultssa1.blob.core.windows.net/logs/1?sig=abc' })
    return null
  }
}

test('reader view: built by the reader itself — this repository, dh3/* refs and pulls, V3 runs with their executed workflow blob, complete per-attempt job listings, check runs bound ONLY through their job', async () => {
  const { f, c } = client(readerWorld(), { clock: () => Date.UTC(2030, 0, 1, 1) })
  const rd = createReaderHandlers({ client: c, clock: () => Date.UTC(2030, 0, 1, 1) })
  const { observed_at, view } = (await rd.handlers.remote_reader.read_view({}, {})).body
  assert.equal(view.repository, REPO); assert.deepEqual(view.refs, { 'dh3/task-1': SHA('b') }, 'a traversal-shaped ref name is dropped'); assert.deepEqual(view.prs.map((p) => p.number), [7], 'only V3 pull requests')
  assert.deepEqual(view.runs.map((r) => r.id), [101], 'the main push run is not a candidate run'); assert.equal(view.runs[0].workflow_blob_sha, SHA('f')); assert.equal(view.runs[0].pr_number, 7); assert.equal(view.runs[0].attempt, 2)
  assert.equal(view.trusted_workflow_blobs[READER_WORKFLOWS.ci], SHA('f')); assert.deepEqual(jobFactsProblems(view), [])
  assert.ok(completeListing(view, 101, 1) && completeListing(view, 101, 2), 'both attempts listed, complete')
  const bound = Object.fromEntries(view.checks.map((x) => [x.id, [x.run_id, x.attempt]])); assert.deepEqual(bound, { 5001: [101, 1], 5002: [101, 2], 7777: [null, null] }, 'R-38: the API-created check run binds to no run')
  const remote = createRemoteStateReader({ port: { call: async (op, a) => rd.handlers.remote_reader[op](a, {}) }, custody: { credentialFor: () => ({ scope: 'delivery_verifier' }) }, clock: () => observed_at + 1, repository: REPO })
  assert.deepEqual(await remote.refresh(), { ok: true, observed_at }, 'the controller-side reader accepts the reader-built view')
  assert.ok(f.calls.every((x) => x.method === 'GET' && x.redirect === 'error' && x.host === 'api.github.com'), 'read-only, no redirect followed')
  const lie = createReaderHandlers({ client: client(readerWorld({ jobsTotalLie: true })).c, clock: () => Date.UTC(2030, 0, 1, 1) })
  const v2 = (await lie.handlers.remote_reader.read_view({}, {})).body.view
  assert.equal(v2.job_listings.find((l) => l.run_attempt === 1).complete, false, 'a listing that does not add up is explicitly incomplete'); assert.equal(completeListing(v2, 101, 1), null); assert.deepEqual(jobFactsProblems(v2), [])
  await rejectsCode(createReaderHandlers({ client: client(readerWorld({ runsTotalShift: true })).c }).buildView(), 'GITHUB.LISTING_INCOMPLETE')
  await rejectsCode(rd.handlers.remote_reader.read_view({ since: 1 }, {}), 'READER.ARGS_REFUSED:READ_VIEW', { certain: true })
  await rejectsCode(rd.handlers.ci_observer.read_checks({ head_sha: SHA('b'), extra: 1 }, {}), 'READER.ARGS_REFUSED:READ_CHECKS', { certain: true })
})

test('reader job logs: GitHub\'s signed download from an allowlisted host WITHOUT the Authorization header; another host is refused; an oversized log keeps its tail, marked', async () => {
  let big = false; const world = readerWorld()
  const { f, c } = client(async (r) => (r.host.endsWith('.blob.core.windows.net') ? new Response(big ? 'x'.repeat(1200 * 1024) + 'THE ERROR' : 'boom: assertion failed', { status: 200 }) : world(r)))
  const rd = createReaderHandlers({ client: c })
  const log = (await rd.handlers.remote_reader.read_job_log({ run_id: 101, attempt: 1 }, {})).body.log
  assert.match(log, /^== CI Gate ==\nboom: assertion failed$/); const dl = f.calls.find((x) => x.host.endsWith('.blob.core.windows.net')); assert.equal(dl.headers.authorization, undefined, 'the token never leaves for the storage host'); assert.equal(f.calls.find((x) => x.path.endsWith('/logs')).redirect, 'manual')
  big = true; const t = (await rd.handlers.remote_reader.read_job_log({ run_id: 101, attempt: 1 }, {})).body.log
  assert.ok(Buffer.byteLength(t) <= 1024 * 1024 && t.startsWith('[log truncated') && t.endsWith('THE ERROR'), 'bounded, the tail kept, marked')
  const evil = createReaderHandlers({ client: client(async (r) => (r.path.endsWith('/actions/jobs/1/logs') ? reply(302, undefined, { location: 'https://evil.example/logs' }) : world(r))).c })
  await rejectsCode(evil.handlers.remote_reader.read_job_log({ run_id: 101, attempt: 1 }, {}), 'GITHUB.LOG_LOCATION_REFUSED')
})
