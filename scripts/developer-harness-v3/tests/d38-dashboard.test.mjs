// D3.8 Workstream 3 — the loopback dashboard (SIMULATED data, REAL HTTP on 127.0.0.1 with an ephemeral port). Raw http.request so Host, Origin, cookies and bodies are fully controlled.
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import net from 'node:net'
import { readFileSync, readdirSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { ownerHarness, api, st, run, signOwnerDecision } from './d38-helpers.mjs'
import { createDashboard, CSP, LOOPBACK } from '../ops/dashboard/server.mjs'
import { SessionStore, sameSecret, newToken, parseCookie } from '../ops/dashboard/auth.mjs'
import { escapeHtml } from '../ops/redact.mjs'
import { buildQemuArgs, validateQemuArgs } from '../runtime/qemu-args.mjs'

const V3 = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..'); const src = (rel) => readFileSync(path.join(V3, rel), 'utf8')
const XSS = '<script>alert(1)</script><img src=x onerror=alert(2)>"\'`'

const live = new Set() // every booted dashboard is closed when the file ends, even if a test failed half-way (a failing test must FAIL, not hang the process)
after(async () => { for (const c of [...live]) await c().catch(() => {}) })
async function boot(o = {}) {
  const h = await ownerHarness(o); const d = createDashboard({ projection: h.projection, ledger: h.ledger, decisions: h.od, policy: h.policy, clock: h.clock.now, cfg: o.dash })
  const bind = await d.listen({ port: 0 }); const port = bind.port; const chost = bind.canonicalHost // S-L4: the ONLY origin that may log in or carry a session is the per-start canonical `<label>.localhost:<port>`
  const req = (method, p, { headers = {}, body = null, host = chost, raw = false } = {}) => new Promise((resolve) => {
    const r = http.request({ host: '127.0.0.1', port, method, path: p, agent: false, headers: { host, ...Object.fromEntries(Object.entries(headers).filter(([, v]) => v !== undefined)) }, setHost: false }, (res) => { const ch = []; res.on('data', (c) => ch.push(c)); res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(ch).toString('utf8') })) })
    r.on('error', () => resolve({ status: 'closed', headers: {}, body: '' })); if (body !== null) r.write(body); r.end() // the server may cut the connection (413 / timeout): that is a refusal too
  })
  const origin = bind.origin
  const login = async (token = d.ownerToken) => { const r = await req('POST', '/login', { headers: { origin, 'content-type': 'application/x-www-form-urlencoded', 'sec-fetch-site': 'same-origin' }, body: `token=${token}` }); const m = /dh3s=([0-9a-f]{64})/.exec(String(r.headers['set-cookie'] ?? '')); return { r, cookie: m ? `dh3s=${m[1]}` : null } }
  const get = (p, cookie, headers = {}) => req('GET', p, { headers: { cookie, ...headers } })
  const csrfOf = (html) => /name="csrf" value="([0-9a-f]{64})"/.exec(html)?.[1]
  const post = (p, cookie, form, headers = {}) => req('POST', p, { headers: { cookie, origin, 'sec-fetch-site': 'same-origin', 'content-type': 'application/x-www-form-urlencoded', ...headers }, body: new URLSearchParams(form).toString() })
  const close = async () => { live.delete(close); await d.close(); h.close() }; live.add(close)
  return { h, d, port, origin, chost, bind, req, login, get, post, csrfOf, close }
}

test('loopback only: any non-loopback bind is refused BEFORE a socket exists; the live socket is 127.0.0.1; the dashboard shares nothing with the worker network (no hostfwd, no import of runtime code)', async () => {
  const h = await ownerHarness(); const d = createDashboard({ projection: h.projection, ledger: h.ledger })
  for (const host of ['0.0.0.0', '::', '192.168.1.20', '10.0.0.5', 'localhost', '', undefined === 1 ? '' : '0:0:0:0:0:0:0:0', '127.0.0.2', 'example.com']) await assert.rejects(() => d.listen({ host }), /NON_LOOPBACK_BIND_REFUSED/, `host ${host}`)
  assert.equal(d.server.listening, false); assert.deepEqual([...LOOPBACK], ['127.0.0.1', '::1'])
  const b = await d.listen({ port: 0 }); assert.equal(b.host, '127.0.0.1'); assert.equal(d.server.address().address, '127.0.0.1'); await d.close()
  const a = buildQemuArgs({ name: 'dh3-w1', ramMb: 1024, cpus: 2, accel: 'tcg', taskDisk: 'C:\\x\\task.qcow2', authDisk: 'C:\\x\\auth.qcow2', seedIso: null, sshPort: 40022 }); assert.deepEqual(validateQemuArgs(a), [])
  // S-I2 (corrected): QEMU `hostfwd` forwards a HOST port INTO the guest (here: the controller's SSH to guest :22). It is NOT what lets the guest reach the host dashboard. That path is SLIRP's gateway
  // (10.0.2.2 reaches host services) and it is closed by `restrict=on`. So the exact applicable controls are asserted: restrict=on is mandatory, no guest->host forward (`guestfwd`) can be added, and no
  // hostfwd may target any guest port but 22. The dashboard port is never exposed to the guest. (Real worker/host separation is NOT proven by this inspection: gate G-NEIGHBOR-TEST, OUTSTANDING.)
  const nd = a.find((x) => /^user,id=n0/.test(x)); assert.match(nd, /,restrict=on,/)
  for (const bad of [nd.replace('restrict=on', 'restrict=off'), nd.replace(',restrict=on', ''), `${nd},guestfwd=tcp:10.0.2.100:80-tcp:127.0.0.1:${b.port}`, nd.replace(/hostfwd=tcp:127\.0\.0\.1:(\d+)-:22/, `hostfwd=tcp:127.0.0.1:$1-:${b.port}`)]) assert.ok(validateQemuArgs(a.map((x) => (x === nd ? bad : x))).length > 0, bad)
  for (const f of ['runtime', 'orchestrator']) { const walk = (dd) => { for (const e of readdirSync(path.join(V3, dd), { withFileTypes: true })) { const p = path.join(dd, e.name); if (e.isDirectory()) { if (p !== path.join('orchestrator', 'ledger')) walk(p) } else if (e.name.endsWith('.mjs')) assert.ok(!/ops\/dashboard|createDashboard|dashboard\/server/i.test(src(p).replace(/\/\/.*$/gm, '')), `${p} must not know about the dashboard`) } }; walk(f) }; /* the ledger directory only names the audit channel in its schema */
  for (const f of readdirSync(path.join(V3, 'ops/dashboard')).map((x) => `ops/dashboard/${x}`)) assert.ok(!/runtime\/|vm-controller|launcher|egress|qemu|child_process/.test(src(f).replace(/\/\/.*$/gm, '')), `${f} imports no worker-side code`)
  h.close()
})

test('authentication: every page and API needs a session; the owner token is compared in constant time; cookie is HttpOnly + SameSite=Strict; no lockout; sessions live only in memory; idle and absolute expiry; logout', async () => {
  const t = await boot({ dash: { auth: { lockoutAfter: 3 } } }); const { get, login, post, req, origin } = t
  for (const p of ['/', '/tasks', '/task?id=x', '/blockers', '/decisions', '/health']) { const r = await get(p); assert.equal(r.status, 303); assert.equal(r.headers.location, '/login') }
  for (const p of ['/api/overview', '/api/tasks', '/api/health']) assert.equal((await get(p)).status, 401)
  assert.equal((await get('/style.css')).status, 200, 'only the static stylesheet is public')
  for (const bad of ['', 'x', 'a'.repeat(64), t.d.ownerToken.toUpperCase().slice(0, 63), `${t.d.ownerToken}0`]) { const r = await login(bad); assert.equal(r.r.status, 401, bad); assert.equal(r.cookie, null) } // C-L3: one uniform 401, never a 429 / lockout
  const locked = await login(t.d.ownerToken); assert.equal(locked.r.status, 303, 'C-L3: there is NO lockout: the right token is accepted straight after any number of failures (see d38-rem-dashboard)'); assert.ok(locked.cookie)
  t.h.clock.advance(16 * 60_000); const ok = await login(); assert.equal(ok.r.status, 303); assert.ok(ok.cookie); const sc = String(ok.r.headers['set-cookie']); assert.match(sc, /HttpOnly/); assert.match(sc, /SameSite=Strict/); assert.match(sc, /Path=\//)
  const home = await get('/', ok.cookie); assert.equal(home.status, 200); assert.match(home.body, /SIMULATED · Developer Harness V3 is INACTIVE/)
  for (const forged of ['dh3s=' + 'a'.repeat(64), 'dh3s=', 'dh3s=../../x', 'dh3s=' + ok.cookie.slice(5, 60), 'other=' + ok.cookie.slice(5)]) assert.equal((await get('/', forged)).status, 303)
  t.h.clock.advance(31 * 60_000); assert.equal((await get('/', ok.cookie)).status, 303, 'idle expiry (30 min)')
  const again = await login(); t.h.clock.advance(20 * 60_000); assert.equal((await get('/', again.cookie)).status, 200); t.h.clock.advance(20 * 60_000); assert.equal((await get('/', again.cookie)).status, 200)
  for (let i = 0; i < 22; i += 1) { t.h.clock.advance(25 * 60_000); await get('/', again.cookie) } assert.equal((await get('/', again.cookie)).status, 303, 'absolute expiry (8 h) even for a busy session')
  const s3 = await login(); const c3 = csrfOf3(await get('/decisions', s3.cookie)); assert.equal((await post('/logout', s3.cookie, { csrf: c3 })).status, 303); assert.equal((await get('/', s3.cookie)).status, 303, 'logout destroys the session')
  const fresh = createDashboard({ projection: t.h.projection, ledger: t.h.ledger, clock: t.h.clock.now, ownerToken: t.d.ownerToken }); assert.equal(fresh.sessions.get(s3.cookie.slice(5)), null, 'sessions are not persisted anywhere')
  assert.ok(sameSecret('abc', 'abc') && !sameSecret('abc', 'abd') && !sameSecret('abc', 'abcd')); assert.equal(newToken().length, 64); assert.equal(parseCookie('a=1; dh3s=xyz; b=2', 'dh3s'), 'xyz'); assert.equal(parseCookie('x'.repeat(5000), 'dh3s'), null)
  assert.throws(() => new SessionStore({ ownerToken: 'short' }), /OWNER_TOKEN_REQUIRED/); void req; void origin
  assert.ok(t.h.ledger.db.prepare("SELECT COUNT(*) c FROM ops_audit WHERE channel='dashboard' AND action='login' AND outcome='denied'").get().c >= 1); await t.close()
})
const csrfOf3 = (r) => /name="csrf" value="([0-9a-f]{64})"/.exec(r.body)?.[1]

test('DNS rebinding / origin / fetch-metadata: only our exact loopback Host names, only our own Origin; a state change must be provably same-origin; cross-site reads are refused', async () => {
  const t = await boot(); const { req, login, port, origin } = t; const { cookie } = await login()
  for (const h of ['evil.example.com', `evil.example.com:${port}`, `127.0.0.1:${port + 1}`, '127.0.0.1', `localhost.evil.com:${port}`, `127.0.0.1.evil.com:${port}`, '', `0.0.0.0:${port}`, `${t.d.label}.localhost.evil.com:${port}`, `${t.d.label}.localhost`, `0000000000000000.localhost:${port}`]) { const r = await req('GET', '/', { host: h, headers: { cookie } }); assert.equal(r.status, 421, `Host ${h}`) }
  // S-L4: the plain loopback names are NOT where the session lives any more: they only redirect to the canonical origin (no cookie read, none set, no page); see d38-rem-dashboard
  for (const h of [`localhost:${port}`, `LOCALHOST:${port}`, `127.0.0.1:${port}`, `[::1]:${port}`]) { const r = await req('GET', '/', { host: h, headers: { cookie } }); assert.equal(r.status, 303, h); assert.equal(r.headers.location, `${t.origin}/login`); assert.equal(r.headers['set-cookie'], undefined); assert.equal(r.body, '') }
  assert.equal((await req('GET', '/', { host: t.chost.toUpperCase(), headers: { cookie } })).status, 200, 'the canonical host is case-insensitive')
  for (const o of ['http://evil.example.com', 'null', `http://127.0.0.1:${port + 1}`, 'https://127.0.0.1:' + port, `http://127.0.0.1.evil.com:${port}`]) assert.equal((await req('GET', '/', { headers: { cookie, origin: o } })).status, 403, `Origin ${o}`)
  assert.equal((await req('GET', '/', { headers: { cookie, 'sec-fetch-site': 'cross-site' } })).status, 403); assert.equal((await req('GET', '/', { headers: { cookie, 'sec-fetch-site': 'same-site' } })).status, 403); assert.equal((await req('GET', '/', { headers: { cookie, 'sec-fetch-site': 'none' } })).status, 200, 'a user typing the URL')
  const form = { 'content-type': 'application/x-www-form-urlencoded' }
  assert.equal((await req('POST', '/logout', { headers: { cookie, ...form }, body: 'csrf=x' })).status, 403, 'POST without Origin'); assert.equal((await req('POST', '/logout', { headers: { cookie, ...form, origin: 'http://evil.example.com' }, body: 'csrf=x' })).status, 403)
  assert.equal((await req('POST', '/logout', { headers: { cookie, ...form, origin, 'sec-fetch-site': 'none' }, body: 'csrf=x' })).status, 403, 'a POST can never be "user navigation"'); assert.equal((await req('POST', '/logout', { headers: { cookie, ...form, origin, 'sec-fetch-site': 'cross-site' }, body: 'csrf=x' })).status, 403)
  assert.ok(t.h.ledger.db.prepare("SELECT 1 FROM ops_audit WHERE code='HOST_NOT_ALLOWED'").get() && t.h.ledger.db.prepare("SELECT 1 FROM ops_audit WHERE code='ORIGIN_NOT_ALLOWED'").get()); await t.close()
})

test('CSRF: every state change needs the SESSION\'S token; a missing, wrong, other-session or replayed-from-GET-of-another-user token changes nothing', async () => {
  const t = await boot(); const { get, login, post } = t; const a = api(t.h, 'csrf'); t.h.block(a)
  const s1 = await login(); const s2 = await login(); const c1 = t.csrfOf((await get('/decisions', s1.cookie)).body); const c2 = t.csrfOf((await get('/decisions', s2.cookie)).body); assert.ok(c1 && c2 && c1 !== c2)
  const n = () => t.h.ledger.db.prepare('SELECT COUNT(*) c FROM owner_challenges').get().c
  for (const form of [{ task: a, action: 'unblock' }, { task: a, action: 'unblock', csrf: '' }, { task: a, action: 'unblock', csrf: 'x'.repeat(64) }, { task: a, action: 'unblock', csrf: c2 }, { task: a, action: 'unblock', csrf: c1.toUpperCase() }]) assert.equal((await post('/decisions/challenge', s1.cookie, form)).status, 403)
  assert.equal(n(), 0, 'no challenge was issued by a CSRF-less request'); const ok = await post('/decisions/challenge', s1.cookie, { task: a, action: 'unblock', csrf: c1 }); assert.equal(ok.status, 200); assert.equal(n(), 1)
  assert.equal((await post('/logout', s1.cookie, {})).status, 403); assert.equal((await t.get('/', s1.cookie)).status, 200, 'still logged in: the forged logout did nothing'); await t.close()
})

test('request bounds: oversize / streamed-oversize bodies, long URLs, huge headers, wrong content types, wrong methods and slow bodies are refused without touching the application', async () => {
  const t = await boot({ dash: { requestTimeoutMs: 400, headersTimeoutMs: 300 } }); const { req, login, origin, port } = t; const { cookie } = await login(); const hdr = { cookie, origin, 'sec-fetch-site': 'same-origin' }
  assert.ok([413, 'closed'].includes((await req('POST', '/decisions/submit', { headers: { ...hdr, 'content-type': 'application/x-www-form-urlencoded' }, body: 'envelope=' + 'a'.repeat(20_000) })).status), 'declared length over the cap')
  const chunked = await new Promise((resolve) => { const r = http.request({ host: '127.0.0.1', port, method: 'POST', path: '/decisions/submit', headers: { host: t.chost, ...hdr, 'content-type': 'application/x-www-form-urlencoded', 'transfer-encoding': 'chunked' }, setHost: false }, (res) => resolve(res.statusCode)); r.on('error', () => resolve('closed')); for (let i = 0; i < 40; i += 1) r.write('x'.repeat(1000)); r.end() })
  assert.ok([413, 'closed'].includes(chunked), `streamed oversize body: ${chunked}`)
  assert.equal((await req('GET', `/tasks?state=${'a'.repeat(3000)}`, { headers: { cookie } })).status, 414)
  const bigHeader = await req('GET', '/', { headers: { cookie, 'x-pad': 'p'.repeat(20_000) } }).then((r) => r.status, () => 'closed'); assert.ok([431, 'closed'].includes(bigHeader), `${bigHeader}`)
  for (const ct of ['application/json', 'multipart/form-data; boundary=x', 'text/plain', '']) assert.equal((await req('POST', '/decisions/submit', { headers: { ...hdr, 'content-type': ct }, body: 'envelope=x' })).status, 415, ct)
  for (const m of ['PUT', 'DELETE', 'PATCH', 'OPTIONS', 'HEAD', 'TRACE']) assert.equal((await req(m, '/', { headers: { cookie } }).catch(() => ({ status: 'closed' }))).status === 200, false, m)
  assert.equal((await req('PUT', '/', { headers: { cookie } })).status, 405)
  const slow = await new Promise((resolve) => { const s = net.connect(port, '127.0.0.1', () => { s.write(`POST /login HTTP/1.1\r\nHost: ${t.chost}\r\nOrigin: ${origin}\r\nContent-Type: application/x-www-form-urlencoded\r\nContent-Length: 100\r\n\r\ntoken=`) }); s.on('data', () => {}); s.on('close', () => resolve('closed')); s.on('error', () => resolve('closed')); setTimeout(() => { s.destroy(); resolve('still-open') }, 3000) })
  assert.equal(slow, 'closed', 'a slow-body connection is cut by the request timeout')
  assert.equal((await req('GET', '/%2e%2e/%2e%2e/etc/passwd', { headers: { cookie } })).status, 404); assert.equal((await req('GET', '//etc/passwd', { headers: { cookie } })).status, 404); assert.equal((await req('GET', '/task/../../x', { headers: { cookie } })).status, 404)
  for (const q of ['/task?id=x%27%3BDROP', '/task?id=' + encodeURIComponent('../../x'), '/tasks?state=Bad%20State', '/tasks?cursor=1:x;--', '/api/task', '/api/task?id=%00', '/notifications?cursor=abc'].slice(0, 6)) { const r = await req('GET', q, { headers: { cookie } }); assert.ok([400, 200].includes(r.status), q); if (q.startsWith('/notifications')) assert.equal(r.status, 200) ; else assert.equal(r.status, 400, q) }
  assert.equal((await req('GET', '/api/nothing', { headers: { cookie } })).status, 404); await t.close()
})

test('safe rendering: stored XSS in task text, plan steps, codes and recovery details is escaped on every page and API; no script can run (CSP, no JS); headers are set on every response; errors leak nothing', async () => {
  const t = await boot({ p9: true }); const { get, login } = t; const L = t.h.ledger
  const r = L.submitTask({ repository: 'henilllpatelll/PatelRep', base_sha: '5ced4d309cf3532a490a48dbd06c575994822eac', requirements: { text: `${XSS} title` }, scope: { allowed_paths: [`apps/${XSS}/**`], denied_paths: [] }, acceptance: { criteria: [XSS], production_required: false }, risk_class: 'routine', policy_revision: t.h.policy.revision, environment_id: 'vm-isolated-sim' }); assert.ok(r.ok); const a = r.task.task_id
  L.recordRecovery(a, 'stage_failure', { code: XSS, note: XSS, nested: { deep: XSS } }); L.savePlan(a, { steps: [{ id: 'step-x', title: XSS }] }); t.h.engine.applyWait(a, { kind: 'blocked', reason: 'OWNER_AUTH_EXPIRED', codes: [XSS] })
  L.db.prepare("INSERT INTO outbox(task_id,kind,dedupe_key,payload_json,status,next_attempt_at,created_at) VALUES (?,?,?,?,?,?,?)").run(a, 'completion', 'xss-1', JSON.stringify({ milestone: XSS, outcome: XSS }), 'pending', L.now(), L.now())
  const { cookie } = await login(); const pages = ['/', '/tasks', `/task?id=${a}`, '/delivery', '/ci', '/releases', '/governors', '/context', '/recovery', '/blockers', '/notifications', '/health', '/decisions']
  for (const p of pages) {
    const res = await get(p, cookie); assert.equal(res.status, 200, p); assert.doesNotMatch(res.body, /<script/i, p); assert.doesNotMatch(res.body, /<img[^>]+onerror/i, p); assert.doesNotMatch(res.body, /<[a-z][^>]*sonerrors*=/i, p)
    assert.equal(res.headers['content-security-policy'], CSP, p); assert.equal(res.headers['x-content-type-options'], 'nosniff'); assert.equal(res.headers['x-frame-options'], 'DENY'); assert.equal(res.headers['cache-control'], 'no-store'); assert.equal(res.headers['referrer-policy'], 'no-referrer'); assert.match(res.headers['content-type'], /text\/html; charset=utf-8/)
  }
  const task = (await get(`/task?id=${a}`, cookie)).body; assert.match(task, /&lt;script&gt;/, 'escaped, visible as text'); assert.doesNotMatch(task, /<script/i)
  const j = await get(`/api/task?id=${a}`, cookie); assert.match(j.headers['content-type'], /application\/json/); assert.equal(j.headers['x-content-type-options'], 'nosniff'); assert.doesNotThrow(() => JSON.parse(j.body))
  assert.match(CSP, /script-src 'none'/); assert.match(CSP, /frame-ancestors 'none'/); assert.match(CSP, /default-src 'none'/); assert.match(CSP, /form-action 'self'/); assert.match(CSP, /connect-src 'none'/); assert.doesNotMatch(CSP, /unsafe-inline|unsafe-eval|\*/)
  assert.equal(escapeHtml(XSS).includes('<'), false)
  const nf = await get('/definitely-not-a-page', cookie); assert.equal(nf.status, 404); assert.doesNotMatch(nf.body, /Error|at \w+|\.mjs|node_modules|C:\\|stack/i)
  assert.ok(!/<script|javascript:|onclick=|onload=/i.test(src('ops/dashboard/pages.mjs').replace(/\/\/.*$/gm, '').replace(/script-src[^`'"]*/g, '')), 'the page templates contain no script, no inline handler')
  await t.close()
})

test('full simulated lifecycle on the dashboard: every page renders from the SHARED projection with simulation + freshness indicators; the JSON equals the projection; viewing never touches the outbox or deliveries', async () => {
  const t = await boot({ config: 'p8', p9: true }); const a = api(t.h, 'full'); await run(t.h, () => st(t.h, a) === 'completed'); await t.h.observe(); const { get, login } = t; const { cookie } = await login()
  const snap = () => JSON.stringify([t.h.ledger.db.prepare('SELECT outbox_id,status,attempts FROM outbox').all(), t.h.ledger.db.prepare('SELECT * FROM notification_deliveries').all()]); const before = snap()
  const taskPage = (await get(`/task?id=${a}`, cookie)).body; assert.match(taskPage, /independently_verified/); assert.match(taskPage, /merge receipt \+ release verified healthy/); assert.match(taskPage, /not verification/i); assert.match(taskPage, /snapshot 20\d\d-/)
  assert.match((await get('/governors', cookie)).body, /current|STALE|unknown/); assert.match((await get('/delivery', cookie)).body, /not permission; re-observed at dispatch/); assert.match((await get('/releases', cookie)).body, /verified_healthy|class="good"/)
  const ov = await get('/api/overview', cookie); const proj = t.h.projection.overview(); assert.deepEqual(JSON.parse(ov.body).tasks, JSON.parse(JSON.stringify(proj.tasks))); assert.equal((await get('/health', cookie)).status, 200)
  assert.equal(snap(), before, 'viewing every page consumed nothing, changed nothing'); assert.match((await get('/', cookie)).body, /http-equiv="refresh"/, 'overview auto-refreshes with no script'); await t.close()
})

test('owner decisions through the dashboard: the page only PREPARES a request and CARRIES the signed answer; the login alone authorizes nothing; forged / replayed / stale submissions are refused and shown honestly', async () => {
  const t = await boot(); const { get, login, post } = t; const a = api(t.h, 'dd'); t.h.block(a); const { cookie } = await login(); const csrf = t.csrfOf((await get('/decisions', cookie)).body)
  assert.equal((await post('/decisions/challenge', cookie, { csrf, task: a, action: 'merge_pull_request' })).status, 400); assert.equal((await post('/decisions/challenge', cookie, { csrf, task: '../x', action: 'unblock' })).status, 400); assert.equal((await post('/decisions/challenge', cookie, { csrf, task: 'no-such', action: 'cancel' })).status, 409)
  const c = await post('/decisions/challenge', cookie, { csrf, task: a, action: 'unblock' }); assert.equal(c.status, 200); assert.match(c.body, /nothing is authorized yet/); assert.equal(st(t.h, a), 'blocked', 'the owner is logged in, a request exists, and still NOTHING happened')
  const wire = /<pre>([A-Za-z0-9_-]{100,})<\/pre>/.exec(c.body)?.[1]; assert.ok(wire); const { decodeEnvelope } = await import('../ops/owner/document.mjs'); const doc = decodeEnvelope(wire).envelope
  const signed = signOwnerDecision({ document: doc, keyDir: t.h.dirs.keys, keyId: t.h.ownerKeyId, confirm: () => true, now: t.h.clock.now(), issuerIdentity: t.h.ownerIdentity }); const { encodeEnvelope } = await import('../ops/owner/document.mjs')
  for (const bad of ['', 'garbage', '{"payload":1}', encodeEnvelope({ ...signed.envelope, payload: { ...signed.envelope.payload, task_id: 'task-zzz' } }), 'a'.repeat(9500)]) { const r = await post('/decisions/submit', cookie, { csrf, envelope: bad }); assert.ok([422, 400, 413].includes(r.status), `${bad.slice(0, 20)} -> ${r.status}`) }
  assert.equal(st(t.h, a), 'blocked'); const ok = await post('/decisions/submit', cookie, { csrf, envelope: encodeEnvelope(signed.envelope) }); assert.equal(ok.status, 200); assert.match(ok.body, /applied: unblock/); assert.equal(st(t.h, a), 'submitted')
  const rep = await post('/decisions/submit', cookie, { csrf, envelope: encodeEnvelope(signed.envelope) }); assert.match(rep.body, /already applied/); const events = t.h.ledger.db.prepare("SELECT COUNT(*) c FROM task_events WHERE json_extract(event_json,'$.owner_action_id') IS NOT NULL").get().c; assert.equal(events, 1)
  const raw = await post('/decisions/submit', cookie, { csrf, envelope: JSON.stringify(signed.envelope) }); assert.match(raw.body, /already applied/, 'a raw JSON envelope works the same way'); assert.ok(t.h.ledger.db.prepare("SELECT 1 FROM ops_audit WHERE channel='dashboard' AND action='owner_decision_submit' AND outcome='ok'").get()); await t.close()
})
