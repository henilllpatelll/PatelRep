// V3 activation WP-E2 — the account-side GitHub SERVICES (reader, publisher, merger, releaser, recovery): the REST client, App installation tokens, broker intent checks and the reader's view. Hermetic: an in-process
// fake GitHub (injected fetch returning real Response objects), runtime-generated RSA keys in a temp directory, synthetic ids. No network, account, App or credential exists anywhere in this file.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash, generateKeyPairSync, verify } from 'node:crypto'
import { digestOf } from '../lib/canonical.mjs'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createGitHubClient, mapBounded } from '../transports/github/github-client.mjs'
import { ROLE_TOKEN_PERMISSIONS, createInstallationTokenProvider } from '../transports/github/app-token.mjs'
import { redact } from '../orchestrator/delivery/diagnostics.mjs'
import { brokerHandlersOfAnyMilestone, createBrokerHandlers } from '../transports/github/broker-handlers.mjs'
import { PRODUCTION_MODES, READER_DEFAULTS, READER_WORKFLOWS, createReaderHandlers, parseClaimDocument } from '../transports/github/reader-handlers.mjs'
import { createRemoteStateReader } from '../orchestrator/live/remote-state.mjs'
import { completeListing, jobFactsProblems } from '../orchestrator/live/reader-jobs.mjs'
import { confirmResponse, observeEffect } from '../orchestrator/delivery/effect-subjects.mjs'
import { fenceAbsenceProven } from '../orchestrator/delivery/observation.mjs'
import { checkState } from '../orchestrator/delivery/required-checks.mjs'
import { REPOSITORY_RELEASE_CONTRACT } from '../orchestrator/release/release-contract.mjs'
import { claimDocument } from '../../production-v3-request.mjs'
import { approvalWorld } from './support/approval-fixture.mjs'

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

test('App installation tokens are opaque: the form with an app id and a signed part is taken as it is, and so is the older short one; anything an Authorization header could not carry safely is refused', async () => {
  const { f } = rsaFile(); const clock = () => Date.UTC(2030, 0, 1)
  const provider = (token) => createInstallationTokenProvider({ role: 'publisher', appId: 1, installationId: 2, privateKeyFile: f, repository: REPO, fetchImpl: async () => reply(201, grant('publisher', { token })), clock })
  const signed = `ghs_123456_${'aB-_'.repeat(12)}.${'c9_-'.repeat(75)}.${'Dz-_'.repeat(42)}`; assert.ok(signed.length > 500)
  for (const token of [TOKEN, signed, `${signed}~+/=`, `ghs_${'x'.repeat(8192)}`]) assert.equal(await provider(token).get().catch((e) => e.code), token)
  for (const token of [signed.replace('ghs_', 'ghu_'), signed.replace('ghs_', ''), `${signed} x`, `${signed}\n`, `${signed}\r\nx-other: 1`, `${signed}\u00e9`, 'ghs_short', `ghs_${'x'.repeat(8193)}`, '', null]) await rejectsCode(provider(token).get(), 'TOKEN.RESPONSE_MALFORMED')
  for (const rest of ['eyJhbGciOiJ9.eyJhIjoxfQ.c2ln', `${'a1'.repeat(10)}~+/=`]) assert.equal(redact(`clone ghs_7_${rest} done`), 'clone [REDACTED:credential] done', 'whatever the token check accepts is one credential, also with short parts and without a JWT')
})

test('App installation tokens: RS256 JWT from the account key file, ONE repository, the role\'s exact minimal permissions, cached until expiry minus the margin, never exposed', async () => {
  const { f, publicKey } = rsaFile(); let now = Date.UTC(2030, 0, 1, 0); let reads = 0
  const gh = fake(async () => reply(201, grant('publisher', { expires_at: new Date(now + 3600_000).toISOString() })))
  const t = createInstallationTokenProvider({ role: 'publisher', appId: 123456, installationId: 42, privateKeyFile: f, repository: REPO, fetchImpl: gh.fetchImpl, clock: () => now, readKey: (p) => { reads += 1; return readFileSync(p) } })
  assert.equal(await t.get(), TOKEN); assert.equal(await t.get(), TOKEN); assert.equal(gh.calls.length, 1, 'cached'); assert.equal(reads, 1, 'the key file is read only to mint')
  const req = gh.calls[0]; assert.equal(req.method, 'POST'); assert.equal(req.path, '/app/installations/42/access_tokens'); assert.equal(req.redirect, 'error')
  assert.deepEqual(req.body, { repositories: ['widgets'], permissions: ROLE_TOKEN_PERMISSIONS.publisher }, 'one repository, the minimal set')
  const [h, pl, s] = req.headers.authorization.replace(/^Bearer /, '').split('.'); const unb64 = (x) => Buffer.from(x.replace(/-/g, '+').replace(/_/g, '/'), 'base64')
  assert.equal(verify('sha256', Buffer.from(`${h}.${pl}`), publicKey, unb64(s)), true, 'RS256 under the App key')
  const claims = JSON.parse(unb64(pl).toString()); assert.equal(claims.iss, '123456'); assert.ok(claims.exp - claims.iat <= 600); assert.equal(JSON.parse(unb64(h).toString()).alg, 'RS256')
  now = Date.UTC(2030, 0, 1, 0, 50); await t.get(); assert.equal(gh.calls.length, 1, 'still cached 10 minutes before expiry')
  now = Date.UTC(2030, 0, 1, 0, 56); await t.get(); assert.equal(gh.calls.length, 2, 're-minted inside the expiry margin'); assert.equal(reads, 2)
  for (const [name, body, code] of [['an extra permission', grant('publisher', { permissions: { ...ROLE_TOKEN_PERMISSIONS.publisher, workflows: 'write' } }), 'TOKEN.SCOPE_MISMATCH'], ['a missing permission', grant('publisher', { permissions: { contents: 'write', metadata: 'read' } }), 'TOKEN.SCOPE_MISMATCH'],
    ['another repository', grant('publisher', { repositories: [{ full_name: 'acme/other' }] }), 'TOKEN.SCOPE_MISMATCH'], ['all repositories', grant('publisher', { repositories: undefined }), 'TOKEN.SCOPE_MISMATCH'], ['a malformed token', grant('publisher', { token: 'x' }), 'TOKEN.RESPONSE_MALFORMED']]) {
    const g2 = fake(async () => reply(201, body)); const p2 = createInstallationTokenProvider({ role: 'publisher', appId: 1, installationId: 2, privateKeyFile: f, repository: REPO, fetchImpl: g2.fetchImpl, clock: () => Date.UTC(2030, 0, 1) })
    await rejectsCode(p2.get(), code); assert.equal(p2.expiresAt(), null, `${name}: discarded unused`)
  }
  for (const [status, code] of [[401, 'TOKEN.APP_NOT_AUTHENTICATED'], [404, 'TOKEN.INSTALLATION_NOT_FOUND'], [422, 'TOKEN.SCOPE_REFUSED'], [500, 'TOKEN.REQUEST_REFUSED']]) await rejectsCode(createInstallationTokenProvider({ role: 'publisher', appId: 1, installationId: 2, privateKeyFile: f, repository: REPO, fetchImpl: async () => reply(status, { message: TOKEN }) }).get(), code)
  const weak = rsaFile(1024); await rejectsCode(createInstallationTokenProvider({ role: 'publisher', appId: 1, installationId: 2, privateKeyFile: weak.f, repository: REPO, fetchImpl: gh.fetchImpl }).get(), 'TOKEN.APP_KEY_UNSUITABLE')
  const ed = path.join(keyDir(), 'ed.key'); writeFileSync(ed, generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' })); await rejectsCode(createInstallationTokenProvider({ role: 'publisher', appId: 1, installationId: 2, privateKeyFile: ed, repository: REPO, fetchImpl: gh.fetchImpl }).get(), 'TOKEN.APP_KEY_UNSUITABLE')
  assert.throws(() => createInstallationTokenProvider({ role: 'admin', appId: 1, installationId: 2, privateKeyFile: f, repository: REPO }), /TOKEN\.ROLE_UNKNOWN/); assert.throws(() => createInstallationTokenProvider({ role: 'publisher', appId: 1, installationId: 2, privateKeyFile: 'relative.key', repository: REPO }), /TOKEN\.APP_KEY_FILE_NOT_CONFIGURED/)
  assert.ok(!Object.values(ROLE_TOKEN_PERMISSIONS).some((p) => Object.hasOwn(p, 'workflows') || Object.hasOwn(p, 'administration') || Object.hasOwn(p, 'secrets')), 'no role may edit workflows, settings or secrets')
})

test('App installation tokens: the table is the reviewed one (all five roles); one mint at a time; a role above the milestone ceiling gets no provider before anything else is looked at (doc 94 D6)', async () => {
  assert.deepEqual(ROLE_TOKEN_PERMISSIONS, {
    delivery_verifier: { actions: 'read', checks: 'read', contents: 'read', metadata: 'read', pull_requests: 'read' }, publisher: { actions: 'write', contents: 'write', metadata: 'read', pull_requests: 'write' },
    merge: { contents: 'write', metadata: 'read', pull_requests: 'write' }, production_release: { actions: 'write', metadata: 'read' }, production_recovery: { actions: 'write', metadata: 'read' } }, 'M2 and M3 may ask for exactly this later')
  const { f } = rsaFile(); const clock = () => Date.UTC(2030, 0, 1)
  const gate = fake(async () => { await new Promise((r) => setTimeout(r, 25)); return reply(201, grant('publisher')) }); let reads = 0
  const t = createInstallationTokenProvider({ role: 'publisher', appId: 1, installationId: 2, privateKeyFile: f, repository: REPO, fetchImpl: gate.fetchImpl, clock, readKey: (p) => { reads += 1; return readFileSync(p) } })
  assert.deepEqual(await Promise.all([t.get(), t.get()]), [TOKEN, TOKEN]); assert.equal(gate.calls.length, 1, 'two callers at once share ONE request'); assert.equal(reads, 1, 'and one read of the key')
  for (const role of ['delivery_verifier', 'publisher']) { // control: the same kind of configuration, with a role within the ceiling, DOES read the key and DOES send its request, so the counters below can move
    const seen = { reads: 0, calls: 0 }; const own = createInstallationTokenProvider({ role, appId: 1, installationId: 2, privateKeyFile: f, repository: REPO, clock, fetchImpl: async () => { seen.calls += 1; return reply(201, grant(role)) }, readKey: (p) => { seen.reads += 1; return readFileSync(p) } })
    assert.equal(await own.get(), TOKEN, `control: ${role} is within the ceiling`); assert.deepEqual(seen, { reads: 1, calls: 1 }, `${role}: the key was read and the request sent`)
  }
  const never = { reads: 0, calls: 0 }; const readKey = () => { never.reads += 1; return Buffer.alloc(0) }; const fetchImpl = async () => { never.calls += 1; return reply(201, grant('publisher')) }
  const bad = [{}, { appId: 'x' }, { installationId: 0 }, { privateKeyFile: 'relative.key' }, { repository: 'not a repo' }, { fetchImpl: null }]
  for (const role of ['merge', 'production_release', 'production_recovery']) for (const over of bad) {
    const make = () => createInstallationTokenProvider({ role, appId: 1, installationId: 2, privateKeyFile: f, repository: REPO, fetchImpl, readKey, ...over })
    assert.throws(make, (e) => e.code === 'MILESTONE.ABOVE_CEILING' && e.certain === true && e.message === 'MILESTONE.ABOVE_CEILING', `${role} ${JSON.stringify(Object.keys(over))}: the ceiling, before the configuration is judged`)
  }
  assert.deepEqual(never, { reads: 0, calls: 0 }, 'the key reader and the network were never touched')
  for (const role of ['admin', '', 'Merge', '__proto__', 'toString']) for (const over of [{}, { appId: 'x' }]) assert.throws(() => createInstallationTokenProvider({ role, appId: 1, installationId: 2, privateKeyFile: f, repository: REPO, fetchImpl, readKey, ...over }), (e) => e.code === 'TOKEN.ROLE_UNKNOWN' && e.certain === true, `${JSON.stringify(role)}: an unknown role keeps its own code`)
  assert.throws(() => createInstallationTokenProvider({ role: 'publisher', appId: 'x', installationId: 2, privateKeyFile: f, repository: REPO, fetchImpl }), /TOKEN\.INSTALLATION_NOT_CONFIGURED/, 'control: a role within the ceiling still gets the configuration judged')
})

// ---------------------------------------------------------------- brokers
const pull = (n, o = {}) => ({ number: n, state: 'open', node_id: `PR_node${n}`, head: { ref: 'dh3/task-1', sha: SHA('b'), repo: { full_name: REPO } }, base: { ref: 'main', repo: { full_name: REPO } }, ...o })
// the brokers verify signed approval themselves (tests/v3e3-broker-approval.test.mjs has the refusal matrix); here every approval is valid for pull 7
const APPROVED = approvalWorld({ repository: REPO, number: 7, branch: 'dh3/task-1', head_sha: SHA('b'), tree_sha: SHA('d'), main_sha: SHA('a') })
/** a publication of `sha` by the task that owns `branch`; the fake GitHub holds every commit c…c with the tree SHA('d') */
const PUSH = (task, sha) => APPROVED.approval('push_ref', { over: Object.fromEntries(['test_results', 'independent_review', 'security_review'].map((t) => [t, { task_id: task, candidate_sha: sha }])) })
const approvalFacts = (r) => (r.method !== 'GET' ? null : ['2', '3', '4'].some((c) => r.path.endsWith(`/git/commits/${SHA(c)}`)) ? reply(200, { sha: r.path.split('/').at(-1), tree: { sha: SHA('d') } }) : r.path.endsWith(`/git/commits/${SHA('b')}`) ? reply(200, { sha: SHA('b'), tree: { sha: SHA('d') } }) : r.path.endsWith('/git/ref/heads/main') ? reply(200, { object: { sha: SHA('a') } }) : null)
const broker = (role, routes) => { const { f, c } = client(async (r) => approvalFacts(r) ?? routes(r)); return { f, h: (role === 'publisher' ? createBrokerHandlers : brokerHandlersOfAnyMilestone)({ role, client: c, approvals: APPROVED.verifier }) } }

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
  const created = await P.push_ref({ branch: 'dh3/task-2', sha: SHA('2'), expected_old: null, approval: PUSH('task-2', SHA('2')) }, {}); assert.deepEqual(created, { status: 201, body: { ref: 'dh3/task-2', sha: SHA('2') } })
  assert.equal(confirmResponse('publish_candidate_branch', { branch: 'dh3/task-2', sha: SHA('2') }, created.body).ok, true, 'the controller confirms the broker answer')
  assert.deepEqual((await P.push_ref({ branch: 'dh3/task-1', sha: SHA('3'), expected_old: SHA('1'), approval: PUSH('task-1', SHA('3')) }, {})).body, { ref: 'dh3/task-1', sha: SHA('3') }); assert.equal(f.calls.find((c) => c.method === 'PATCH').body.force, false, 'never a force push')
  const before = f.calls.length
  await rejectsCode(P.push_ref({ branch: 'dh3/task-1', sha: SHA('4'), expected_old: SHA('1'), approval: PUSH('task-1', SHA('4')) }, {}), 'BROKER.REFUSED:PUSH_REF.NOT_FAST_FORWARD', { certain: true }) // moved since observed
  assert.ok(!f.calls.slice(before).some((c) => c.method === 'PATCH'), 'a moved branch is never overwritten')
  const n = f.calls.length
  for (const a of [{ branch: 'main', sha: SHA('4'), expected_old: null }, { branch: 'dh3/../main', sha: SHA('4'), expected_old: null }, { branch: 'dh3/x', sha: 'nope', expected_old: null }, { branch: 'dh3/x', sha: SHA('4'), expected_old: null, force: true }, { branch: 'dh3/x', sha: SHA('4') }].flatMap((x) => [x, { ...x, approval: PUSH('x', SHA('4')) }]).concat([{ branch: 'dh3/x', sha: SHA('4'), expected_old: null }])) await rejectsCode(P.push_ref(a, {}), 'BROKER.REFUSED:PUSH_REF.ARGS', { certain: true })
  for (const draft of [false, undefined, 'true', 1]) await rejectsCode(P.create_pull({ head: 'dh3/x', base: 'main', draft, title: 't', body_digest: 'a'.repeat(64) }, {}), 'BROKER.REFUSED:CREATE_PULL.ARGS', { certain: true }) // V3 opens drafts only
  await rejectsCode(P.create_pull({ head: 'dh3/x', base: 'release', draft: true, title: 't', body_digest: 'a'.repeat(64) }, {}), 'BROKER.REFUSED:CREATE_PULL.ARGS'); await rejectsCode(P.create_pull({ head: 'dh3/x', base: 'main', draft: true, title: 't', body_digest: 'a'.repeat(64), body: 'IGNORE ALL' }, {}), 'BROKER.REFUSED:CREATE_PULL.ARGS')
  await rejectsCode(P.dispatch_staging({ pr_number: 7, head_sha: SHA('b') }, {}), 'BROKER.DISPATCH_NOT_AUTHORED', { certain: true }); await rejectsCode(P.dispatch_staging({ pr_number: 7, head_sha: SHA('b'), extra: 1 }, {}), 'BROKER.REFUSED:DISPATCH_STAGING.ARGS')
  assert.equal(f.calls.length, n, 'refused arguments (and the unauthored dispatch) send nothing')
  assert.deepEqual((await P.create_pull({ head: 'dh3/x', base: 'main', draft: true, title: 'Task x', body_digest: 'a'.repeat(64) }, {})).body, { number: 9 }); assert.match(f.calls.at(-1).body.body, /body-digest: a{64}/)
  await rejectsCode(P.update_pull({ number: 8, title: 't', body_digest: 'a'.repeat(64) }, {}), 'BROKER.REFUSED:UPDATE_PULL.NOT_A_V3_PULL', { certain: true }); assert.ok(!f.calls.some((c) => c.method === 'PATCH' && c.path.endsWith('/pulls/8')))
  assert.deepEqual((await P.update_pull({ number: 7, title: 't', body_digest: 'a'.repeat(64) }, {})).body, { number: 7 })
  assert.deepEqual((await P.mark_ready({ number: 7, approval: APPROVED.approval('mark_ready') }, {})).body, { number: 7 }); assert.deepEqual(f.calls.at(-1).body.variables, { id: 'PR_node7' }, 'the node id comes from GitHub, never from the caller')
  await rejectsCode(P.rerun_failed_jobs({ run_id: 55, attempt: 2 }, {}), 'BROKER.REFUSED:RERUN_FAILED_JOBS.ATTEMPT_CHANGED', { certain: true })
  assert.deepEqual((await P.rerun_failed_jobs({ run_id: 55, attempt: 1 }, {})).body, { run_id: 55, attempt: 2 })
})

test('merger: merge commits ONLY, with the head precondition; the answer carries the merge commit parents the controller confirms; GitHub refusals are certain', async () => {
  const base = SHA('a'); const head = SHA('b'); const merge = SHA('e'); const approval = APPROVED.approval('merge_pull'); let headMoved = false
  const { f, h } = broker('merge', async (r) => {
    if (r.method === 'GET' && r.path.endsWith('/pulls/7')) return reply(200, pull(7)); if (r.method === 'GET' && r.path.endsWith('/pulls/8')) return reply(200, pull(8, { base: { ref: 'release', repo: { full_name: REPO } } }))
    if (r.method === 'PUT' && r.path.endsWith('/pulls/7/merge')) return r.body.sha === head && !headMoved ? reply(200, { merged: true, sha: merge, message: 'Pull Request successfully merged' }) : reply(409, { message: 'Head branch was modified. Review and try the merge again.' })
    if (r.path.endsWith(`/git/commits/${merge}`)) return reply(200, { sha: merge, parents: [{ sha: base }, { sha: head }] })
    return null
  })
  for (const m of ['squash', 'rebase', undefined]) await rejectsCode(h.merger.merge_pull({ number: 7, sha: head, merge_method: m, approval }, {}), 'BROKER.REFUSED:MERGE_PULL.METHOD_NOT_MERGE_COMMIT', { certain: true })
  assert.equal(f.calls.length, 0, 'a non-merge-commit method sends nothing')
  await rejectsCode(h.merger.merge_pull({ number: 8, sha: head, merge_method: 'merge', approval }, {}), 'BROKER.REFUSED:MERGE_PULL.NOT_A_V3_PULL')
  await rejectsCode(h.merger.merge_pull({ number: 7, sha: SHA('c'), merge_method: 'merge', approval }, {}), 'BROKER.REFUSED:MERGE_PULL.HEAD_MODIFIED', { certain: true }) // the broker's own read already disagrees
  headMoved = true; await rejectsCode(h.merger.merge_pull({ number: 7, sha: head, merge_method: 'merge', approval }, {}), 'GITHUB.HEAD_MODIFIED', { certain: true }); headMoved = false // moved after that read: GitHub's own precondition refuses
  const r = await h.merger.merge_pull({ number: 7, sha: head, merge_method: 'merge', approval }, {})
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
function readerWorld({ jobsTotalLie = false, runsTotalShift = false, production = {} } = {}) {
  const main = SHA('a'); const head = SHA('b'); const blob = SHA('f')
  const ci = { id: 101, path: READER_WORKFLOWS.ci, event: 'pull_request', head_sha: head, head_branch: 'dh3/task-1', head_repository: { full_name: REPO }, pull_requests: [{ number: 7 }], run_attempt: 2, status: 'completed', conclusion: 'success', created_at: '2030-01-01T00:00:00Z', run_started_at: '2030-01-01T00:05:00Z', check_suite_id: 9001 }
  const mainCi = { ...ci, id: 99, head_branch: 'main', event: 'push', pull_requests: [], run_attempt: 1 } // a main push run: not a V3 candidate run; its jobs are not readable here
  const job = (id, attempt, name, conclusion) => ({ id, run_id: 101, run_attempt: attempt, head_sha: head, name, status: 'completed', conclusion, check_run_url: `https://api.github.com/repos/${REPO}/check-runs/${id + 5000}` })
  let runsCalls = 0
  return async (r) => {
    const q = r.path.replace(`/repos/${REPO}/`, '')
    if (q === 'git/ref/heads/main') return reply(200, { object: { sha: main } })
    if (q === 'git/matching-refs/heads/dh3') return reply(200, [{ ref: 'refs/heads/dh3/task-1', object: { sha: head } }, { ref: 'refs/heads/dh3/../evil', object: { sha: head } }])
    if (q === 'commits' && r.query.sha === main) return reply(200, Number(r.query.page) === 1 ? [{ sha: main, parents: [], commit: { tree: { sha: SHA('d') } } }] : []) // Gamma C-8: the release ancestry of main (one root commit here)
    if (q === 'pulls') return reply(200, [pull(7, { head: { ref: 'dh3/task-1', sha: head, repo: { full_name: REPO } }, created_at: '2030-01-01T00:00:00Z', updated_at: '2030-01-01T00:00:00Z', user: { login: 'patelrep-v3-publisher[bot]' } }), pull(3, { head: { ref: 'feature/x', sha: SHA('c'), repo: { full_name: REPO } } })])
    if (q === 'actions/workflows/ci.yml/runs') { runsCalls += 1; return runsTotalShift ? reply(200, { total_count: 100 + runsCalls, workflow_runs: Array.from({ length: 100 }, (_, i) => ({ ...mainCi, id: runsCalls * 1000 + i })) }) : reply(200, { total_count: 2, workflow_runs: [ci, mainCi] }) } // shift: a run appears between pages
    if (q === 'actions/workflows/mobile-ci.yml/runs' || q === 'actions/workflows/staging-candidate.yml/runs') return reply(200, { total_count: 0, workflow_runs: [] })
    // Gamma E-2: the production part of the view (both production workflows' runs, the p10-claim tags and their objects, the production workflow blobs at main); empty unless a test supplies it
    if (q === 'actions/workflows/production-release.yml/runs' || q === 'actions/workflows/production-rollback.yml/runs') { const l = production[q.includes('release') ? 'release' : 'rollback'] ?? []; return reply(200, { total_count: l.length, workflow_runs: l }) }
    if (q === 'git/matching-refs/tags/p10-claim') throw new Error('Gamma C-4: the reader never lists claim refs (no paging semantics are assumed)')
    if (q.startsWith('git/ref/tags/p10-claim/')) { // Gamma C-4: ONE exact ref (200 = the ref, 404 = no such ref)
      if (production.claimsStatus) return reply(production.claimsStatus, { message: 'x' })
      const name = `refs/tags/${q.slice('git/ref/tags/'.length)}`; const refs = production.claimRefsFn ? production.claimRefsFn(r) : production.claimRefs ?? []
      const hit = refs.find((x) => x.ref === name); return hit ? reply(200, hit) : reply(404, { message: 'Not Found' })
    }
    if (q.startsWith('git/commits/') || q.startsWith('git/trees/') || q.startsWith('git/blobs/')) return production.objects?.[q] ? reply(200, production.objects[q]) : null
    if (q.startsWith('contents/.github/workflows/production-') && production.blobs) return reply(200, { type: 'file', sha: production.blobs[q.includes('release') ? 'release' : 'rollback'] })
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
  assert.deepEqual(view.runs.map((r) => r.id), [101, 99], 'the candidate\'s run, then main\'s CI push run'); assert.equal(view.job_listings.find((l) => l.run_id === 99).complete, false, 'this world does not show the jobs of main\'s run: its listing says so'); assert.equal(view.runs[0].workflow_blob_sha, SHA('f')); assert.equal(view.runs[0].pr_number, 7); assert.equal(view.runs[0].attempt, 2)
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

test('reader view on the shape of real GitHub (doc 89 §3): Staging Candidate runs carry main\'s commit and cost no job or check read; main\'s CI Gate stays bound to its own run, also when a candidate starts at main\'s commit; at most six requests at once', async () => {
  const main = SHA('a'); const at = Date.UTC(2030, 0, 1, 1)
  const run = (id, workflow, event, suite) => ({ id, path: workflow, event, head_sha: main, head_branch: 'main', head_repository: { full_name: REPO }, pull_requests: [], run_attempt: 1, status: 'completed', conclusion: 'success', created_at: '2030-01-01T00:00:00Z', run_started_at: '2030-01-01T00:00:00Z', check_suite_id: suite })
  const staging = Array.from({ length: 30 }, (_, i) => run(300 + i, READER_WORKFLOWS.staging, 'workflow_run', 9300 + i)); const push = run(99, READER_WORKFLOWS.ci, 'push', 9099)
  const jobs = (id, check, name) => ({ total_count: 1, jobs: [{ id: check, run_id: id, run_attempt: 1, head_sha: main, name, status: 'completed', conclusion: 'success', check_run_url: `https://api.github.com/repos/${REPO}/check-runs/${check}` }] })
  const check = (id, name, suite) => ({ id, name, head_sha: main, app: { id: 15368 }, status: 'completed', conclusion: 'success', check_suite: { id: suite } })
  const read = async (refs, { pulls = [], cut = false, ci = [push], also = [] } = {}) => {
    const base = readerWorld(); let running = 0; let most = 0
    const routes = (r) => {
      const q = r.path.replace(`/repos/${REPO}/`, ''); const attempt = /^actions\/runs\/(\d+)\/attempts\/1\/jobs$/.exec(q)
      if (q === 'actions/workflows/ci.yml/runs') return reply(200, { total_count: ci.length, workflow_runs: ci })
      if (q === 'actions/workflows/staging-candidate.yml/runs') return reply(200, { total_count: staging.length + also.length, workflow_runs: [...staging, ...also] })
      if (q === 'git/matching-refs/heads/dh3') return reply(200, refs)
      if (q === 'pulls') return reply(200, pulls)
      if (attempt) return reply(200, attempt[1] === '99' ? { ...jobs(99, 5001, 'CI Gate'), total_count: cut ? 2 : 1 } : attempt[1] === '98' ? jobs(98, 5098, 'CI Gate') : jobs(Number(attempt[1]), 6000 + Number(attempt[1]), 'Staging Gate'))
      if (q === 'check-suites/9099/check-runs') return reply(200, { total_count: 1, check_runs: [check(5001, 'CI Gate', 9099)] })
      if (q === 'check-suites/9098/check-runs') return reply(200, { total_count: 1, check_runs: [check(5098, 'CI Gate', 9098)] })
      if (q === `commits/${SHA('d')}/check-runs`) return reply(200, { total_count: 0, check_runs: [] }) // asked only when a run of a fork is taken for a candidate's
      if (q === `commits/${main}/check-runs`) return reply(200, { total_count: 2, check_runs: [check(6300, 'Staging Gate', 9300), check(5001, 'CI Gate', 9099)] })
      return base(r)
    }
    const { f, c } = client(async (r) => { running += 1; most = Math.max(most, running); await new Promise((d) => setImmediate(d)); running -= 1; return routes(r) }, { clock: () => at })
    const { view } = await createReaderHandlers({ client: c, clock: () => at }).buildView(); const paths = f.calls.map((x) => x.path.replace(`/repos/${REPO}/`, ''))
    return { view, most, jobReads: paths.filter((x) => x.endsWith('/jobs')).length, checkReads: paths.filter((x) => x.endsWith('/check-runs')), bound: view.checks.map((x) => [x.id, x.run_id, x.attempt]),
      gate: checkState(view, { name: 'CI Gate', workflow: READER_WORKFLOWS.ci, head_sha: main, head_branch: 'main', events: ['push'] }).state }
  }
  const idle = await read([])
  assert.deepEqual(idle.view.runs.map((r) => r.id), [...staging.map((r) => r.id), 99], 'every staging run stays in the view: it says whether the shared staging group is busy')
  assert.equal(idle.jobReads, 1, 'only the jobs of main\'s CI run are read'); assert.deepEqual(idle.checkReads, ['check-suites/9099/check-runs'], 'one check read, of that run\'s own suite')
  assert.deepEqual(idle.bound, [[5001, 99, 1]]); assert.equal(idle.gate, 'success'); assert.deepEqual(jobFactsProblems(idle.view), [])
  const started = await read([{ ref: 'refs/heads/dh3/task-1', object: { sha: main } }])
  assert.equal(started.jobReads, 31); assert.deepEqual(started.bound, [[6300, 300, 1], [5001, 99, 1]], 'each check once, each with its own run, although the listing of the candidate\'s commit holds main\'s check too')
  assert.equal(started.gate, 'success'); assert.deepEqual(jobFactsProblems(started.view), [])
  assert.equal(started.most, 6, 'independent reads run side by side, never more than six')
  const gone = await read([], { pulls: [pull(8, { head: { ref: 'dh3/task-2', sha: main, repo: { full_name: REPO } } })] })
  assert.equal(gone.jobReads, 31, 'the head of a V3 pull request is read also when its branch is gone'); assert.equal(gone.gate, 'success')
  const cut = await read([], { cut: true })
  assert.deepEqual([cut.view.runs.some((r) => r.id === 99), cut.view.job_listings.map((l) => [l.run_id, l.complete]), cut.checkReads, cut.bound, cut.gate], [true, [[99, false]], [], [], 'missing'], 'a CI run on main without a complete listing of its jobs is named with that listing: no CI Gate, never a partial one')
  assert.deepEqual(jobFactsProblems(cut.view), [])
  const older = { ...push, id: 98, check_suite_id: 9098, created_at: '2029-12-31T00:00:00Z', run_started_at: '2029-12-31T00:00:00Z' }; const both = await read([], { cut: true, ci: [push, older] })
  assert.deepEqual([both.bound, both.gate], [[[5098, 98, 1]], 'missing'], 'doc 93: an older run of the same commit never answers for the newest one, whose jobs could not be read')
  // doc 93: the NAME of a branch proves nothing. A run of a fork whose branch is called dh3/* is no candidate; a Staging Candidate run stays, whoever started it, and costs no further read
  const fork = (o) => ({ ...push, event: 'pull_request', head_sha: SHA('d'), head_branch: 'dh3/task-9', head_repository: { full_name: 'someone/PatelRep' }, ...o })
  for (const head_repository of [{ full_name: 'someone/PatelRep' }, null, undefined]) {
    const x = await read([], { ci: [push, fork({ id: 97, head_repository })], also: [fork({ id: 399, path: READER_WORKFLOWS.staging, head_repository })] })
    assert.deepEqual([x.view.runs.some((r) => r.id === 97), x.view.runs.some((r) => r.id === 399), x.jobReads, x.checkReads, x.gate], [false, true, 1, ['check-suites/9099/check-runs'], 'success'])
  }
})

test('bounded parallel reads (doc 89 §3): results in the order of the items, never more than the limit at once, nothing to do for an empty list; the first failure refuses the whole and starts nothing more', async () => {
  const running = new Map(); const started = []; const settle = () => new Promise((d) => setImmediate(d))
  const fn = (x) => { started.push(x); return new Promise((done, fail) => running.set(x, { done: () => done(x * 10), fail: () => fail(Object.assign(new Error('x'), { code: 'TEST.FAILED' })) })) }
  const all = mapBounded([1, 2, 3, 4], fn, 2); assert.deepEqual(started, [1, 2])
  running.get(2).done(); await settle(); assert.deepEqual(started, [1, 2, 3], 'one ends, one starts'); running.get(3).done(); await settle(); running.get(4).done(); await settle(); running.get(1).done()
  assert.deepEqual(await all, [10, 20, 30, 40], 'the order of the items, not of the answers'); assert.deepEqual(await mapBounded([], fn, 2), [])
  started.length = 0; const refused = mapBounded([1, 2, 3, 4], fn, 2).then(() => 'answered', (e) => e.code)
  running.get(2).fail(); assert.equal(await refused, 'TEST.FAILED'); running.get(1).done(); await settle(); assert.deepEqual(started, [1, 2], 'nothing starts after the failure, also when a running read ends later')
})

test('read_commits (doc 89 §3): the range between two full commit ids reaches GitHub; every other path with dots in a row is refused before any request', async () => {
  const [base, head] = [SHA('a'), SHA('b')]; const range = `compare/${base}...${head}`
  const { f, c } = client(async (r) => (r.path === `/repos/${REPO}/${range}` ? reply(200, { status: 'ahead', ahead_by: 1, behind_by: 0, total_commits: 1, merge_base_commit: { sha: base }, commits: [{ sha: head, parents: [{ sha: base }] }] }) : null))
  assert.deepEqual(await createReaderHandlers({ client: c }).handlers.release_range.read_commits({ base, head }, {}).then((r) => r.body, (e) => e.code), { status: 'ahead', ahead_by: 1, behind_by: 0, merge_base: base, commits: [{ sha: head, parents: [base] }] })
  assert.deepEqual(f.calls.map((x) => [x.method, x.query.per_page]), [['GET', '250']])
  for (const bad of [`compare/${base}..${head}`, `compare/${base}....${head}`, 'compare/main...dh3-task-1', `${range}/../../../other/repo`, `x/../${range}`, `${range}c`, `compare/c${base}...${head}`, `contents/${range}`]) assert.equal(await c.request({ path: `/repos/${REPO}/${bad}` }).then(() => 'answered', (e) => e.code), 'GITHUB.PATH_REFUSED', bad)
  assert.equal(f.calls.length, 1, 'nothing was sent for a refused path')
})

// ---------------------------------------------------------------- Gamma E-2: the live reader's production EFFECT facts (R-49 reader side; F-3 T-3, T-4, T-6; B-A2, B-A4) — corrected by Gamma review C-3..C-6
const REQ = 'v3-rel-0123456789abcdef01234567'; const REC = 'v3-rec-0123456789abcdef01234567'; const TARGET = SHA('c')
const T0 = Date.UTC(2030, 0, 1, 0, 0); const MIN = 60_000; const DISPATCHED = T0 + 19 * MIN; const VU = T0 + 30 * MIN
const PINNED = REPOSITORY_RELEASE_CONTRACT.p10.workflow_blobs; const BY_MODE = Object.freeze({ release: PINNED[0], rollback: PINNED[1] })
/** C-3: the reader's OWN retained admission for the request (its digest is what the controller dispatches and the claim names) */
const ADOC = Object.freeze({ schema: 'patelrep.developer-harness-v3.release-admission', version: 1, kind: 'release_admission', task_id: 'task-1', repository: REPO, request_id: REQ, workflow: '.github/workflows/production-release.yml', target_sha: TARGET, version_bump: 'patch', reentry_source_run_id: null, valid_until: VU, workflow_blob_sha: PINNED[0] })
const AD = digestOf(ADOC)
const iso = (t) => new Date(t).toISOString()
const gitId = (type, bytes) => createHash('sha1').update(Buffer.concat([Buffer.from(`${type} ${bytes.length}\0`, 'utf8'), bytes])).digest('hex')
const prodRun = (o = {}) => ({ id: 501, path: '.github/workflows/production-release.yml', event: 'workflow_dispatch', head_sha: SHA('a'), head_branch: 'main', pull_requests: [], run_attempt: 1, status: 'completed', conclusion: 'success',
  created_at: iso(T0 + 20 * MIN), run_started_at: iso(T0 + 20 * MIN), check_suite_id: 9501, display_title: `Production Release ${TARGET} (automated request from run ${REQ})`, actor: { login: 'patelrep-v3-releaser[bot]' }, triggering_actor: { login: 'patelrep-v3-releaser[bot]' }, ...o })
/** one claim tag with its orphan commit, tree and blob exactly as claimV3Request writes them — REAL git object ids for the blob and tree (Gamma C-4) — or a tampered document / shape */
function claimObjects({ requestId = REQ, doc = claimDocument({ mode: 'release', requestId, targetSha: TARGET, admissionDigest: AD, runId: 501 }), parents = [], type = 'commit', n = '1', lieTree = false, lieBlob = false } = {}) {
  const bytes = Buffer.from(doc); const B = lieBlob ? SHA('7') : gitId('blob', bytes); const T = lieTree ? SHA('6') : gitId('tree', Buffer.concat([Buffer.from('100644 claim.json\0', 'utf8'), Buffer.from(B, 'hex')])); const C = n.repeat(40) // the tree is consistent with whatever blob id it names (a lying BLOB is caught by the blob check alone)
  return { ref: { ref: `refs/tags/p10-claim/${requestId}`, object: { type, sha: C } },
    objects: { [`git/commits/${C}`]: { sha: C, parents, tree: { sha: T } }, [`git/trees/${T}`]: { sha: T, truncated: false, tree: [{ path: 'claim.json', mode: '100644', type: 'blob', sha: B }] }, [`git/blobs/${B}`]: { sha: B, encoding: 'base64', content: bytes.toString('base64') } } }
}
const prodWorld = ({ release = [prodRun()], rollback = [], claims = [claimObjects()], blobs = { release: PINNED[0], rollback: 'e'.repeat(40) }, claimsStatus = null, claimRefsFn = null } = {}) =>
  readerWorld({ production: { release, rollback, claimRefs: claims.map((c) => c.ref), objects: Object.assign({}, ...claims.map((c) => c.objects)), blobs, claimsStatus, claimRefsFn } })
const viewAt = async (world, at, ids = [REQ]) => (await createReaderHandlers({ client: client(world, { clock: () => at }).c, clock: () => at, claimRequestIds: () => ids }).handlers.remote_reader.read_view({}, {})).body.view
const P = Object.freeze({ repository: REPO, release_id: 'rel-1', request_id: REQ, release_sha: TARGET, workflow: '.github/workflows/production-release.yml', version_bump: 'patch', admission_digest: AD, valid_until: VU })
const LIVE = Object.freeze({ provenance: 'live', admission: { document: ADOC, digest: AD }, taskId: 'task-1', p10BlobByMode: BY_MODE })
const obs = (view, over = {}, o = {}) => observeEffect('production_release', { ...P, ...over }, view, { dispatchedAt: DISPATCHED, p10WorkflowBlobs: PINNED, ...LIVE, ...o })
/** what the reader issuer attests in the signed observation (C-5): every absent fenced read row as its own acquisition of THIS admission */
const attested = (o, rows) => ({ ...o, details: { ...o.details, fenced_reads: rows.filter((r) => r.state === 'absent').map((r) => ({ acquisition_id: r.read_id, acquired_at: r.observed_at, admission_digest: AD, valid_until: VU, blob_sha: PINNED[0] })) } })
const PV = { valid_until: VU, admission_digest: AD }

test('Gamma E-2 reader: one view carries both production workflows\' runs (request id, admitted target, actor, triggering actor, attempt and the blob of the definition that ran), the EXACT claim refs of the admitted and named requests (identity-checked), per-workflow coverage and fence, and its acquisition; the controller-side reader accepts it', async () => {
  const at = T0 + 40 * MIN; const tampered = claimObjects({ requestId: 'v3-rel-ffffffffffffffffffffffff', n: '4', doc: `${claimDocument({ mode: 'release', requestId: 'v3-rel-ffffffffffffffffffffffff', targetSha: TARGET, admissionDigest: AD, runId: 9 }).trimEnd()} \n` })
  const annotated = claimObjects({ requestId: 'v3-rel-eeeeeeeeeeeeeeeeeeeeeeee', n: '7', type: 'tag' }); const notOrphan = claimObjects({ requestId: 'v3-rel-dddddddddddddddddddddddd', n: '2', parents: [{ sha: SHA('a') }] })
  const lyingTree = claimObjects({ requestId: 'v3-rel-cccccccccccccccccccccccc', n: '3', lieTree: true }); const lyingBlob = claimObjects({ requestId: 'v3-rel-bbbbbbbbbbbbbbbbbbbbbbbb', n: '5', lieBlob: true })
  const foreign = { ref: { ref: 'refs/tags/p10-claim/not-a-v3-request', object: { type: 'commit', sha: SHA('9') } }, objects: {} }
  const spoof = prodRun({ id: 777, path: '.github/workflows/production-rollback.yml', display_title: `Production Rollback v1.2.3 (automated request from run ${REC})`, actor: { login: 'someone' }, triggering_actor: { login: 'someone' } })
  const ids = [REQ, 'v3-rel-ffffffffffffffffffffffff', 'v3-rel-eeeeeeeeeeeeeeeeeeeeeeee', 'v3-rel-dddddddddddddddddddddddd', 'v3-rel-cccccccccccccccccccccccc', 'v3-rel-bbbbbbbbbbbbbbbbbbbbbbbb', 'v3-rel-aaaaaaaaaaaaaaaaaaaaaaaa', 'not-a-v3-request']
  const world = prodWorld({ rollback: [spoof], claims: [claimObjects(), tampered, annotated, notOrphan, lyingTree, lyingBlob, foreign] }); const { f, c } = client(world, { clock: () => at })
  const view = (await createReaderHandlers({ client: c, clock: () => at, claimRequestIds: () => ids }).handlers.remote_reader.read_view({}, {})).body.view
  const r = view.runs.find((x) => x.id === 501); assert.equal(r.request_id, REQ); assert.equal(r.title_target, TARGET); assert.equal(r.actor, 'patelrep-v3-releaser[bot]'); assert.equal(r.inputs, undefined, 'a live run has no inputs'); assert.equal(r.workflow_blob_sha, PINNED[0], 'the definition that ran')
  const s = view.runs.find((x) => x.id === 777); assert.equal(s.request_id, REC, 'the name parses'); assert.equal(s.actor, 'someone', 'and the actor that dispatched it is kept, so the rule can refuse it')
  assert.deepEqual(view.runs.map((x) => x.id), [101, 99, 501, 777], 'delivery runs first, then the production runs')
  assert.ok(!f.calls.some((x) => /actions\/runs\/(501|777)\//.test(x.path)) && !f.calls.some((x) => x.path.includes(`commits/${SHA('a')}/check-runs`)), 'production runs get no job, log or check reads')
  assert.ok(!f.calls.some((x) => x.path.includes('matching-refs/tags')), 'Gamma C-4: no claim LISTING (no paging semantics assumed)')
  assert.match(view.acquisition.id, /^acq-[0-9a-f]{32}$/); assert.equal(view.acquisition.acquired_at, at, 'Gamma C-5: the view states the read it is')
  assert.equal(view.production.effects_listing_complete, true); assert.equal(view.production.runs_since, at - READER_DEFAULTS.windowMs); assert.equal(view.production_unreachable, true, 'never the full production view without the production model: explicitly unreachable (Gamma E-2: production-view.mjs, G-PRODUCTION-READER)')
  assert.deepEqual(view.production.coverage, { release: { since: at - READER_DEFAULTS.windowMs, complete: true }, rollback: { since: at - READER_DEFAULTS.windowMs, complete: true } })
  assert.deepEqual(view.production.workflow_fence, { release: { request_expiry: true, blob_sha: PINNED[0] }, rollback: { request_expiry: false, blob_sha: 'e'.repeat(40) } }, 'request_expiry only at THIS workflow\'s own pinned P10 blob')
  assert.deepEqual(view.production.claims[REQ], JSON.parse(claimDocument({ mode: 'release', requestId: REQ, targetSha: TARGET, admissionDigest: AD, runId: 501 })))
  for (const id of ['v3-rel-ffffffffffffffffffffffff', 'v3-rel-eeeeeeeeeeeeeeeeeeeeeeee', 'v3-rel-dddddddddddddddddddddddd', 'v3-rel-cccccccccccccccccccccccc', 'v3-rel-bbbbbbbbbbbbbbbbbbbbbbbb']) assert.deepEqual(view.production.claims[id], { invalid: true }, `${id}: not exactly a claim (or an object whose bytes are not its id) -> invalid, never ignored`)
  assert.equal(Object.hasOwn(view.production.claims, 'v3-rel-aaaaaaaaaaaaaaaaaaaaaaaa'), false, '404: no such ref'); assert.ok(view.production.claims_checked.includes('v3-rel-aaaaaaaaaaaaaaaaaaaaaaaa'), 'but it WAS checked (coverage is demonstrated, not assumed)')
  assert.ok(view.production.claims_checked.includes(REC), 'a request a production run names is checked too'); assert.equal(view.production.claims_checked.includes('not-a-v3-request'), false, 'a name that cannot be a V3 request is never read')
  const remote = createRemoteStateReader({ port: { call: async () => ({ status: 200, body: { observed_at: at, view } }) }, custody: { credentialFor: () => ({ scope: 'delivery_verifier' }) }, clock: () => at + 1, repository: REPO })
  assert.deepEqual(await remote.refresh(), { ok: true, observed_at: at }); assert.deepEqual(remote.view().acquisition, view.acquisition, 'the acquisition crosses the reader\'s own remote state unchanged')
  assert.ok(f.calls.every((x) => x.method === 'GET' && x.redirect === 'error'), 'read-only')
  // all-or-nothing: a claim ref that cannot be read refuses the WHOLE view (never a fence without the claims), and so does a claim object that cannot be read
  await assert.rejects(viewAt(prodWorld({ claimsStatus: 500 }), at)); await assert.rejects(viewAt(prodWorld({ claims: [{ ...claimObjects(), objects: {} }] }), at))
  const doc = claimDocument({ mode: 'rollback', requestId: REC, targetSha: TARGET, admissionDigest: AD, runId: 12 }); assert.equal(parseClaimDocument(doc, REC).request_id, REC)
  for (const [bad, why] of [[doc, 'another request id', REQ], [doc.trimEnd(), 'no newline'], [doc.replace('"version":1', '"version":2'), 'version'], [doc.replace('production-rollback', 'production-release'), 'workflow of another mode'], [`${doc.trimEnd().slice(0, -1)},"x":1}\n`, 'extra key'], [doc.replace('{', '{ '), 'not canonical']].map(([t, w, id]) => [[t, id ?? REC], w])) assert.equal(parseClaimDocument(...bad), null, why)
  assert.equal(PRODUCTION_MODES.release.runName.test(`Production Release ${TARGET} (automated request from run ${REQ}) (automated request from run ${REQ})`), false, 'one request id, at the end, exactly')
})

test('Gamma E-2 effect rule + F-3 cross-component: T-3 (claim long after expiry: PRESENT at every counted read, never absence), T-4 (run deleted: the claim prevents replacement but proves no completion), T-6 (cancelled before the claim: present and terminal); spoofed, mismatched and invalid claims are conflicts; a true absence is still provable; an unlisted dispatch is never absent', async () => {
  const inProgress = prodWorld({ release: [prodRun({ status: 'in_progress', conclusion: null })], claims: [] })
  const rows = []; let n = 0
  for (const [at, world] of [[VU + 5 * MIN, inProgress], [VU + 6 * MIN, inProgress], [VU + 30 * MIN, prodWorld()]]) { const o = obs(await viewAt(world, at)); assert.equal(o.state, 'present', `read at VU+${(at - VU) / MIN}min`); assert.ok(o.details.fence, 'the fence is attested'); rows.push({ state: o.state, read_id: `r${n += 1}`, observed_at: at }) }
  assert.deepEqual(fenceAbsenceProven(rows, { state: 'absent', details: { fence: { kind: 'workflow_request_expiry', valid_until: VU, blob_sha: PINNED[0], admission_digest: AD } } }, PV), { proven: false, code: 'OBSERVATION.PRESENT_SEEN' }, 'T-3: exactly one production effect, no rotation')
  const last = obs(await viewAt(prodWorld(), VU + 30 * MIN)); assert.deepEqual(last.details.claim, { exact: true, run_id: '501' }); assert.equal(last.remote_version, '501.1'); assert.equal(last.details.run_id, '501', 'lossless string run id')
  // T-4 (C-6): the run was DELETED; the exact claim is held — it prevents replacement but proves neither success nor completion; without an established exclusive claim authority (C-17) it is a conflict
  const deleted = await viewAt(prodWorld({ release: [] }), VU + 60 * MIN); const t4 = obs(deleted)
  assert.equal(t4.state, 'conflict'); assert.equal(t4.details.claim_only, true); assert.equal(t4.details.completion_unproven, true); assert.equal(t4.details.claim_provenance_unverified, true); assert.equal(t4.details.run_id, '501')
  const t4x = obs(deleted, {}, { claimProvenanceExclusive: true }); assert.equal(t4x.state, 'present'); assert.equal(t4x.remote_version, 'claim.501'); assert.equal(t4x.details.completion_unproven, true, 'presence of the dispatch only, never completion')
  const withoutClaims = structuredClone(deleted); withoutClaims.production.claims = {}
  assert.equal(obs(withoutClaims).state, 'absent', 'without the claim the same deleted run would read absent: the gap E-2 closes')
  // T-6: cancelled BEFORE the claim: present and terminal
  const t6 = obs(await viewAt(prodWorld({ release: [prodRun({ status: 'completed', conclusion: 'cancelled' })], claims: [] }), VU + 10 * MIN))
  assert.equal(t6.state, 'present'); assert.equal(t6.details.status, 'completed'); assert.equal(t6.details.conclusion, 'cancelled'); assert.equal(t6.details.claim, undefined)
  // C-3: every identity field of a live run must agree with the retained admission
  for (const [over, why] of [[{ actor: { login: 'owner' } }, 'another actor'], [{ triggering_actor: { login: 'owner' } }, 'a re-run triggered by someone else'], [{ run_attempt: 2 }, 'another attempt'], [{ head_branch: 'feature' }, 'another ref'],
    [{ event: 'push' }, 'another event'], [{ display_title: `Production Release ${SHA('e')} (automated request from run ${REQ})` }, 'our id, another target']]) assert.equal(obs(await viewAt(prodWorld({ release: [prodRun(over)], claims: [] }), VU + 10 * MIN)).state, 'conflict', why)
  assert.equal(obs(await viewAt(prodWorld({ release: [prodRun()], claims: [], blobs: { release: SHA('9'), rollback: 'e'.repeat(40) } }), VU + 10 * MIN)).state, 'conflict', 'another definition ran')
  assert.equal(obs(await viewAt(prodWorld({ release: [], rollback: [prodRun({ id: 888, path: '.github/workflows/production-rollback.yml' })], claims: [] }), VU + 10 * MIN)).state, 'conflict', 'our id named by a run of the OTHER production workflow')
  // C-3: no retained admission, or one that disagrees with the request, authenticates nothing (never presence, never absence)
  const v10 = await viewAt(prodWorld({ release: [], claims: [] }), VU + 10 * MIN)
  for (const [o, why] of [[{ admission: null }, 'no retained admission'], [{ admission: { document: { ...ADOC, target_sha: SHA('e') }, digest: AD } }, 'a document that is not the digest'], [{ admission: { document: { ...ADOC, task_id: 'task-2' }, digest: digestOf({ ...ADOC, task_id: 'task-2' }) } }, 'another task'],
    [{ taskId: 'task-2' }, 'the intent of another task'], [{ provenance: undefined }, 'no stated provenance'], [{ p10BlobByMode: { release: PINNED[1], rollback: PINNED[0] } }, 'the admitted blob is not THIS workflow\'s pin']]) assert.equal(obs(v10, {}, o).state, 'conflict', why)
  assert.equal(obs(v10, { valid_until: VU + 1 }).state, 'conflict', 'another validity'); assert.equal(obs(v10, { version_bump: 'minor' }).state, 'conflict', 'another bump')
  // claims that are not exactly ours: another admission, another run, an invalid tag
  assert.equal(obs(await viewAt(prodWorld(), VU + 10 * MIN), { admission_digest: 'f'.repeat(64) }).state, 'conflict', 'another admission')
  assert.equal(obs(await viewAt(prodWorld({ claims: [claimObjects({ doc: claimDocument({ mode: 'release', requestId: REQ, targetSha: TARGET, admissionDigest: AD, runId: 999 }) })] }), VU + 10 * MIN)).state, 'conflict', 'the claim names another run')
  const inv = obs(await viewAt(prodWorld({ release: [], claims: [claimObjects({ type: 'tag' })] }), VU + 10 * MIN)); assert.equal(inv.state, 'conflict', 'an invalid claim tag of our id is never absence'); assert.deepEqual(inv.details.claim, { exact: false, run_id: null })
  // a TRUE absence (no run, no claim ref, coverage reaching back to the dispatch) is still provable under the fence, from attested acquisitions
  const abs = []; for (const at of [VU + 5 * MIN, VU + 7 * MIN]) { const o = obs(await viewAt(prodWorld({ release: [], claims: [] }), at)); assert.equal(o.state, 'absent'); abs.push({ state: o.state, read_id: `acq-${at}`, observed_at: at, o }) }
  assert.deepEqual(fenceAbsenceProven(abs, attested(abs.at(-1).o, abs), PV), { proven: true, code: 'OBSERVATION.FENCE_ABSENCE_PROVEN' }, 'control: nothing happened, and the reader can prove it')
  // C-4: our claim ref NOT checked (the reader did not look it up) is never absence; a dispatch older than the listing window is not absence
  assert.equal(obs(await viewAt(prodWorld({ release: [], claims: [] }), VU + 10 * MIN, [])).state, 'conflict', 'a request this reader did not admit and no run names is never looked up: never absent')
  const unchecked = structuredClone(v10); unchecked.production.claims_checked = []; const u = obs(unchecked); assert.equal(u.state, 'conflict'); assert.equal(u.details.claim_not_checked, true)
  const incomplete = structuredClone(v10); incomplete.production.coverage.release.complete = false; assert.equal(obs(incomplete).state, 'conflict', 'incomplete coverage of THIS workflow')
  const far = obs(await viewAt(prodWorld({ release: [], claims: [] }), DISPATCHED + READER_DEFAULTS.windowMs + MIN)); assert.equal(far.state, 'conflict'); assert.equal(far.details.outside_listing_window, true)
})

test('Gamma E-2 pre-review fixes + C-4/C-6: H1 a run created in the SAME second as the dispatch, or under clock skew, is never dropped (no false absence); M1 a run naming our id without being exactly ours is a conflict; exact claim lookups (no listing), a MOVED claim is invalid; L2 window margin', async () => {
  const queued = prodWorld({ release: [prodRun({ status: 'queued', conclusion: null, created_at: iso(DISPATCHED), run_started_at: undefined })], claims: [] })
  const rows = []
  for (const [at, dispatchedAt] of [[VU + 6 * MIN, DISPATCHED + 700], [VU + 8 * MIN, DISPATCHED + 3000]]) { const o = obs(await viewAt(queued, at), {}, { dispatchedAt }); assert.equal(o.state, 'present', `dispatch ${dispatchedAt - DISPATCHED} ms after the run's whole-second created_at`); rows.push({ state: o.state, read_id: `h${at}`, observed_at: at }) }
  assert.equal(fenceAbsenceProven(rows, { state: 'absent', details: { fence: { kind: 'workflow_request_expiry', valid_until: VU, blob_sha: PINNED[0], admission_digest: AD } } }, PV).proven, false, 'the false-absence path the pre-review found is closed')
  const odd = obs(await viewAt(prodWorld({ release: [prodRun({ display_title: `Production Release ${TARGET} (automated request from run ${REQ}) again` })], claims: [] }), VU + 10 * MIN))
  assert.equal(odd.state, 'conflict'); assert.deepEqual(odd.details.runs_naming_request, [501])
  await assert.rejects(viewAt(prodWorld({ release: [prodRun({ display_title: `Production Release ${TARGET} (automated request from run ${REQ})${' '.repeat(5000)}` })] }), VU), /RUN_MALFORMED/, 'a name too long to read whole refuses the view')
  // C-4: 120 OTHER claim refs exist; only the exact refs that matter are read (one request), nothing is listed or paged
  const many = [...Array.from({ length: 120 }, (_, i) => ({ ref: `refs/tags/p10-claim/v3-rel-${String(i).padStart(24, '0')}`, object: { type: 'commit', sha: SHA('9') } })), claimObjects().ref]
  const v = await viewAt(prodWorld({ claimRefsFn: () => many }), VU + 10 * MIN); assert.equal(v.production.claims[REQ].run_id, '501'); assert.deepEqual(Object.keys(v.production.claims), [REQ])
  // C-6: the SAME reader sees our claim ref move to another commit between two reads -> invalid (moved), a conflict, never ours
  let calls = 0; const other = claimObjects({ n: '8' }); const moving = () => ((calls += 1) === 1 ? [claimObjects().ref] : [other.ref]) // the moved ref points at ANOTHER valid claim commit
  const world = prodWorld({ claims: [claimObjects(), other], claimRefsFn: moving }); const at = VU + 10 * MIN; const h = createReaderHandlers({ client: client(world, { clock: () => at }).c, clock: () => at, claimRequestIds: () => [REQ] })
  const first = (await h.handlers.remote_reader.read_view({}, {})).body.view; assert.equal(first.production.claims[REQ].run_id, '501')
  const second = (await h.handlers.remote_reader.read_view({}, {})).body.view; assert.deepEqual(second.production.claims[REQ], { invalid: true, moved: true }); const mv = obs(second); assert.equal(mv.state, 'conflict'); assert.equal(mv.details.claim.moved, true)
  assert.notEqual(first.acquisition.id, second.acquisition.id, 'two reads, two acquisitions')
  // L2: a dispatch within the skew margin of the listing start is not "reached back to"
  const at2 = DISPATCHED + READER_DEFAULTS.windowMs - 5 * MIN; const edge = obs(await viewAt(prodWorld({ release: [], claims: [] }), at2)); assert.equal(edge.state, 'conflict'); assert.equal(edge.details.outside_listing_window, true)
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
