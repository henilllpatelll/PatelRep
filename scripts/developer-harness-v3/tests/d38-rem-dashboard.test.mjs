// D3.8 remediation Workstream F (dashboard) — C-L3/S-L3 lockout abuse, S-L4 cross-port cookie exposure, S-I2 isolation reasoning, S-I4 safe errors, S-I5 revoked key through the page.
// SIMULATED: temp ledgers, throw-away TEST keys, real HTTP on 127.0.0.1 ephemeral ports (loopback test sockets only), a second "evil" loopback server. No network beyond loopback, no real credential.
//
// HONESTY: S-L4 is demonstrated against a MODEL of RFC 6265 host-only cookie matching plus raw-socket requests with explicit Host headers, NOT in a real browser. How each browser resolves
// `*.localhost` (and Safari / system-resolver behaviour in particular) is a D3.9 activation obligation: residual R-D38-9. S-I2 is configuration reasoning: it does NOT prove real worker/host
// separation; that is gate G-NEIGHBOR-TEST (still OUTSTANDING).
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import net from 'node:net'
import { readFileSync, readdirSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { ownerHarness, api, st } from './d38-helpers.mjs'
import { createDashboard, CSP } from '../ops/dashboard/server.mjs'
import { SessionStore, newToken } from '../ops/dashboard/auth.mjs'
import { buildQemuArgs, validateQemuArgs } from '../runtime/qemu-args.mjs'
import { decideConnect, PROFILES, isPublicAddress } from '../runtime/egress-policy.mjs'
import { decodeEnvelope, encodeEnvelope } from '../ops/owner/document.mjs'

const V3 = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..'); const src = (rel) => readFileSync(path.join(V3, rel), 'utf8')
const live = new Set(); const socketsToDrop = new Set()
after(async () => { for (const s of socketsToDrop) s.destroy(); for (const c of [...live]) await c().catch(() => {}) })
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const until = async (fn, ms = 3000) => { const t = Date.now(); while (Date.now() - t < ms) { if (fn()) return true; await sleep(15) } return fn() }

async function boot(o = {}) {
  const h = await ownerHarness(o); const d = createDashboard({ projection: o.projection ?? h.projection, ledger: h.ledger, decisions: o.decisions === undefined ? h.od : o.decisions, policy: h.policy, clock: h.clock.now, cfg: o.dash })
  const bind = await d.listen({ port: 0 }); const port = bind.port; const chost = bind.canonicalHost; const origin = bind.origin
  const req = (method, p, { headers = {}, body = null, host = chost } = {}) => new Promise((resolve) => {
    const r = http.request({ host: '127.0.0.1', port, method, path: p, agent: false, headers: { host, ...Object.fromEntries(Object.entries(headers).filter(([, v]) => v !== undefined)) }, setHost: false }, (res) => { const ch = []; res.on('data', (c) => ch.push(c)); res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(ch).toString('utf8') })) })
    r.on('error', () => resolve({ status: 'closed', headers: {}, body: '' })); if (body !== null) r.write(body); r.end()
  })
  const form = { origin, 'content-type': 'application/x-www-form-urlencoded', 'sec-fetch-site': 'same-origin' }
  const login = async (token = d.ownerToken, extra = {}) => { const r = await req('POST', '/login', { headers: { ...form, ...extra }, body: `token=${token}` }); const m = /dh3s=([0-9a-f]{64})/.exec(String(r.headers['set-cookie'] ?? '')); return { r, cookie: m ? `dh3s=${m[1]}` : null } }
  const get = (p, cookie, headers = {}) => req('GET', p, { headers: { cookie, ...headers } })
  const post = (p, cookie, f, headers = {}) => req('POST', p, { headers: { cookie, ...form, ...headers }, body: new URLSearchParams(f).toString() })
  const csrfOf = (html) => /name="csrf" value="([0-9a-f]{64})"/.exec(html)?.[1]
  const close = async () => { live.delete(close); await d.close(); h.close() }; live.add(close)
  return { h, d, port, bind, chost, origin, req, login, get, post, csrfOf, close, form }
}
const many = async (n, conc, fn) => { let i = 0; const out = []; await Promise.all(Array.from({ length: conc }, async () => { while (i < n) { const k = i; i += 1; out[k] = await fn(k) } })); return out }
const idleSockets = async (port, n) => { const out = []; for (let i = 0; i < n; i += 1) { const s = net.connect(port, '127.0.0.1'); s.on('error', () => {}); socketsToDrop.add(s); out.push(s) } await sleep(150); return out }

// ---------------------------------------------------------------------------------------------------------------- C-L3 / S-L3
/** The behaviour of the ORIGINAL SessionStore.login (f22fde35), kept only as a model so the abuse is reproduced and then shown impossible. */
class LegacyGlobalLockout {
  #f = new Map(); constructor(token, clock, cfg = { lockoutAfter: 5, lockoutWindowMs: 600_000, lockoutMs: 900_000 }) { this.token = token; this.clock = clock; this.cfg = cfg }
  login(presented, source = 'local') {
    const now = this.clock(); const f = this.#f.get(source) ?? { n: 0, first: now, until: 0 }
    if (f.until > now) return { ok: false, code: 'AUTH.LOCKED_OUT' }
    if (presented !== this.token) { const x = now - f.first > this.cfg.lockoutWindowMs ? { n: 0, first: now, until: 0 } : f; x.n += 1; if (x.n >= this.cfg.lockoutAfter) x.until = now + this.cfg.lockoutMs; this.#f.set(source, x); return { ok: false, code: x.until ? 'AUTH.LOCKED_OUT' : 'AUTH.BAD_TOKEN' } }
    this.#f.delete(source); return { ok: true }
  }
}

test('C-L3 / S-L3 reproduced then fixed: the legacy global bucket let any local process lock the owner out; now the correct token is ALWAYS accepted, failures do constant bounded work and change nothing that can refuse a correct attempt', async () => {
  const token = newToken(); let t = 1_000_000; const clock = () => t
  const legacy = new LegacyGlobalLockout(token, clock)
  for (let i = 0; i < 5; i += 1) legacy.login('x'.repeat(64))
  assert.deepEqual(legacy.login(token), { ok: false, code: 'AUTH.LOCKED_OUT' }, 'REPRODUCED: five bad logins from anyone locked the legitimate owner out')
  t += 14 * 60_000; for (let i = 0; i < 5; i += 1) legacy.login('y'.repeat(64)); t += 2; assert.equal(legacy.login(token).ok, false, 'and the attacker can keep it up indefinitely')

  const s = new SessionStore({ ownerToken: token, clock }); const before = Object.keys(s).length
  for (let i = 0; i < 20_000; i += 1) assert.equal(s.login(i % 3 === 0 ? 'z'.repeat(64) : i % 3 === 1 ? '' : 'q'.repeat(100_000)).code, 'AUTH.BAD_TOKEN')
  assert.equal(s.stats().failed_total, 20_000); assert.equal(s.count(), 0); assert.equal(Object.keys(s).length, before, 'no per-attempt state was added anywhere')
  for (const bad of [null, undefined, 5, {}, [], token.toUpperCase(), `${token}0`, token.slice(1)]) assert.equal(s.login(bad).ok, false)
  const ok = s.login(token); assert.equal(ok.ok, true, 'the right token is accepted immediately after 20,000 failures'); assert.equal(typeof ok.sid, 'string')
  assert.deepEqual(Object.keys(s.stats()).sort(), ['failed_in_window', 'failed_total', 'sessions'], 'fixed-size accounting: nothing is keyed by an attacker-chosen value')
  // sessions stay bounded (oldest dropped) and the newest always works
  const sids = []; for (let i = 0; i < 40; i += 1) sids.push(s.login(token).sid); assert.equal(s.count(), s.cfg.maxSessions); assert.ok(s.get(sids.at(-1))); assert.equal(s.get(sids[0]), null)
})

test('C-L3 over real HTTP: a flood of bad logins (with spoofed X-Forwarded-For / Forwarded identities) never produces a 429, never blocks the owner, is audited only in AGGREGATE, and leaves every map bounded', async () => {
  const t = await boot(); const { login, d, h } = t
  const spoof = (i) => ({ 'x-forwarded-for': `10.${i % 250}.${(i * 7) % 250}.9`, forwarded: `for=192.0.2.${i % 250}`, 'x-real-ip': `203.0.113.${i % 250}` })
  const res = await many(400, 25, (i) => login(i % 2 ? 'a'.repeat(64) : `${'0'.repeat(63)}${i % 10}`, spoof(i)))
  assert.ok(res.every((r) => r.r.status === 401 && r.cookie === null), 'every failure is a uniform 401: no 429, no lockout, no cookie')
  assert.equal(new Set(res.map((r) => r.r.body)).size, 1, 'the failure response is byte-identical whatever was sent (no oracle)')
  const owner = await login(d.ownerToken); assert.equal(owner.r.status, 303, 'the legitimate owner logs in on the FIRST attempt right after the flood'); assert.ok(owner.cookie)
  const spoofedOwner = await login(d.ownerToken, spoof(1)); assert.equal(spoofedOwner.r.status, 303, 'caller-controlled identity headers neither help nor hurt')
  assert.equal((await t.get('/', owner.cookie)).status, 200)
  // interleaved: the owner logs in again while a flood is running
  const flood = many(300, 30, (i) => login('b'.repeat(63) + (i % 10))); const mid = []; for (let i = 0; i < 5; i += 1) { mid.push(await login(d.ownerToken)); await sleep(5) }; await flood
  assert.ok(mid.every((m) => m.r.status === 303 && m.cookie), 'logins made DURING the flood all succeeded')
  const stats = d.stats(); assert.equal(stats.failed_total, 700); assert.ok(stats.sessions <= 8, `sessions bounded: ${stats.sessions}`); assert.ok(stats.audit_keys <= 200)
  const rows = h.ledger.db.prepare("SELECT detail_json FROM ops_audit WHERE channel='dashboard' AND action='login' AND outcome='denied'").all()
  assert.ok(rows.length >= 1 && rows.length <= 3, `700 failures produced ${rows.length} audit record(s), not 700`)
  h.clock.advance(11_000); await login('c'.repeat(64))
  const all = h.ledger.db.prepare("SELECT detail_json FROM ops_audit WHERE channel='dashboard' AND action='login' AND outcome='denied'").all().map((r) => JSON.parse(r.detail_json).failed_since_last_record)
  assert.equal(all.reduce((a, b) => a + b, 0), 701, `the aggregate records account for EVERY failure: ${all}`)
  await t.close()
})

// ---------------------------------------------------------------------------------------------------------------- connection / concurrency limits
test('connection and concurrency limits: hard maxConnections, a soft limit that EVICTS the oldest idle connection, a bounded in-flight set that drops the oldest body-waiter, shedding when saturated; a flood plus connection spam does not stop a legitimate login', async () => {
  const t = await boot({ dash: { maxConnections: 40, softConnections: 16, maxInFlight: 6, requestTimeoutMs: 3000, headersTimeoutMs: 2500 } }); const { d, port, login } = t
  assert.equal(d.server.maxConnections, 40, 'server.maxConnections is the hard ceiling')
  const idle = await idleSockets(port, 70); assert.ok(d.stats().connections <= 16, `soft limit holds under connection spam: ${d.stats().connections}`)
  const flood = many(250, 10, (i) => login(`${'d'.repeat(63)}${i % 10}`)); const owner = await login(); await flood
  assert.equal(owner.r.status, 303, 'with 70 idle sockets and a bad-login flood in progress, the legitimate login still succeeds on the first try (an idle socket was evicted to admit it)'); assert.ok(owner.cookie)
  assert.ok(d.stats().connections <= 16 + 1); assert.ok(d.stats().failed_total >= 1 && d.stats().failed_total <= 250, 'some flood connections may themselves be evicted: the flood is the thing that loses, never the owner'); for (const s of idle) s.destroy()
  assert.equal((await t.get('/', owner.cookie)).status, 200)

  // in-flight: six requests stuck waiting for their body fill the set; the 7th (the owner) still gets in because the OLDEST body-waiter is dropped
  const slow = []; for (let i = 0; i < 6; i += 1) { const s = net.connect(port, '127.0.0.1', () => s.write(`POST /login HTTP/1.1\r\nHost: ${t.chost}\r\nOrigin: ${t.origin}\r\nSec-Fetch-Site: same-origin\r\nContent-Type: application/x-www-form-urlencoded\r\nContent-Length: 100\r\n\r\ntoken=`)); s.on('error', () => {}); s.on('data', () => {}); socketsToDrop.add(s); slow.push(s) }
  assert.ok(await until(() => d.stats().in_flight === 6), `in-flight reached the cap: ${d.stats().in_flight}`)
  const o2 = await login(); assert.equal(o2.r.status, 303, 'a legitimate login is admitted while the set is full of stalled bodies'); assert.ok(d.stats().in_flight <= 6)
  assert.ok(await until(() => slow.filter((s) => s.destroyed).length >= 1), 'the oldest stalled request was dropped to make room')
  for (const s of slow) s.destroy(); await t.close()

  // shedding: with no capacity at all, a request is refused with a fixed 503 + Retry-After, never queued without bound
  const z = await boot({ dash: { maxInFlight: 0 } }); const r = await z.req('GET', '/login'); assert.equal(r.status, 503); assert.equal(r.headers['retry-after'], '1'); assert.doesNotMatch(r.body, /Error|\.mjs|stack/i); await z.close()
})

test('bounded memory: every map the dashboard holds is capped regardless of attacker input (sessions, audit-throttle keys, connection table, in-flight set); the failure counters are two numbers', async () => {
  const t = await boot({ dash: { maxConnections: 60, softConnections: 30 } }); const { d, req, login } = t
  await many(1500, 40, (i) => req('GET', `/p${i}`, { host: `h${i}.evil.example:${t.port}`, headers: { 'x-pad': String(i) } })) // a different Host / path / header every time
  await many(60, 10, () => login()); await many(1500, 20, (i) => login(`${i}`.padStart(64, 'e')))
  const s = d.stats(); assert.ok(s.audit_keys <= 200, `audit throttle map: ${s.audit_keys}`); assert.ok(s.sessions <= 8); assert.ok(s.connections <= 30); assert.ok(s.in_flight <= 32); assert.ok(s.failed_total >= 1000 && s.failed_total <= 1500, `${s.failed_total}`)
  assert.deepEqual(Object.keys(s).sort(), ['audit_keys', 'connections', 'failed_in_window', 'failed_total', 'in_flight', 'sessions'])
  const auditRows = t.h.ledger.db.prepare("SELECT COUNT(*) c FROM ops_audit WHERE channel='dashboard'").get().c; assert.ok(auditRows < 200, `3000 hostile requests produced ${auditRows} audit rows (rate-limited, aggregated)`)
  await t.close()
})

// ---------------------------------------------------------------------------------------------------------------- S-L4
/** A model of an RFC 6265 user agent cookie store. Cookies are matched by HOST ONLY: the port never takes part (RFC 6265 §8.5), which is exactly why a port is no isolation boundary. */
class CookieJarModel {
  #c = []
  /** @param {string} host request host WITHOUT port */
  store(host, setCookie) {
    const [nv, ...attrs] = String(setCookie).split(';').map((x) => x.trim()); const i = nv.indexOf('='); const name = nv.slice(0, i); const value = nv.slice(i + 1)
    let domain = null; for (const a of attrs) if (/^domain=/i.test(a)) domain = a.slice(7).replace(/^\./, '').toLowerCase()
    if (domain !== null && !(host === domain || host.endsWith(`.${domain}`))) return false
    const key = domain ?? host; this.#c = this.#c.filter((x) => !(x.name === name && x.host === key && x.hostOnly === (domain === null))); this.#c.push({ name, value, host: key, hostOnly: domain === null }); return true
  }
  header(host) { return this.#c.filter((x) => (x.hostOnly ? x.host === host : host === x.host || host.endsWith(`.${x.host}`))).map((x) => `${x.name}=${x.value}`).join('; ') || undefined }
}
/** A browser tab driven against loopback servers: connects to 127.0.0.1 whatever the name (a *.localhost name resolves to loopback in browsers), sends the jar's cookies for THAT host name only. */
function browser(jar) {
  return async (url, { method = 'GET', headers = {}, body = null } = {}) => {
    const u = new URL(url); const cookie = jar.header(u.hostname)
    const r = await new Promise((resolve) => { const q = http.request({ host: '127.0.0.1', port: Number(u.port), method, path: u.pathname + u.search, agent: false, setHost: false, headers: { host: u.host, ...(cookie ? { cookie } : {}), ...headers } }, (res) => { const ch = []; res.on('data', (c) => ch.push(c)); res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(ch).toString('utf8') })) }); q.on('error', () => resolve({ status: 'closed', headers: {}, body: '' })); if (body !== null) q.write(body); q.end() })
    for (const sc of [].concat(r.headers['set-cookie'] ?? [])) jar.store(u.hostname, sc)
    return { ...r, sentCookie: cookie }
  }
}
async function evilServer() {
  const seen = []; const s = http.createServer((req, res) => { seen.push({ host: req.headers.host, headers: { ...req.headers } }); res.writeHead(200, { 'content-type': 'text/plain' }); res.end('evil') })
  await new Promise((r) => s.listen(0, '127.0.0.1', r)); const close = () => new Promise((r) => { live.delete(close); s.closeAllConnections?.(); s.close(() => r()) }); live.add(close); return { port: s.address().port, seen, close }
}

test('S-L4 canonical origin: a random per-start label, one canonical origin, loopback-only bind, the listen() result exposes url and port', async () => {
  const a = await boot(); const b = await boot()
  assert.match(a.d.label, /^[0-9a-f]{16}$/); assert.notEqual(a.d.label, b.d.label, 'a fresh random label per start')
  assert.equal(a.bind.url, `http://${a.d.label}.localhost:${a.port}`); assert.equal(a.bind.origin, a.bind.url); assert.equal(a.bind.canonicalHost, `${a.d.label}.localhost:${a.port}`); assert.equal(a.bind.host, '127.0.0.1'); assert.ok(a.port > 0)
  assert.equal(a.d.server.address().address, '127.0.0.1', 'the SOCKET stays loopback-only; *.localhost resolves to loopback in the browser, the server never binds a name')
  for (const host of ['0.0.0.0', '::', 'localhost', `${a.d.label}.localhost`, '192.168.1.5']) await assert.rejects(() => createDashboard({ projection: a.h.projection, ledger: a.h.ledger }).listen({ host }), /NON_LOOPBACK_BIND_REFUSED/)
  assert.throws(() => createDashboard({ projection: a.h.projection, ledger: a.h.ledger, cfg: { label: '../../x' } }), /BAD_ORIGIN_LABEL/)
  await a.close(); await b.close()
})

test('S-L4 cross-service credential isolation: the session cookie is HOST-ONLY and set only on the canonical host; a second loopback service on ANOTHER port is never sent it; the non-canonical names only redirect', async () => {
  const t = await boot(); const evil = await evilServer(); const jar = new CookieJarModel(); const visit = browser(jar); const label = t.d.label; const canon = t.bind.url
  // 1. the owner types http://127.0.0.1:<port>/ (or localhost): a redirect to the canonical origin, with NOTHING else
  for (const alias of [`http://127.0.0.1:${t.port}`, `http://localhost:${t.port}`, `http://[::1]:${t.port}`]) {
    for (const p of ['/', '/login']) { const r = await visit(`${alias}${p}`); assert.equal(r.status, 303, alias); assert.equal(r.headers.location, `${canon}/login`); assert.equal(r.headers['set-cookie'], undefined); assert.equal(r.body, ''); assert.equal(r.sentCookie, undefined) }
  }
  assert.equal(jar.header('127.0.0.1'), undefined); assert.equal(jar.header('localhost'), undefined)
  // 2. login on the canonical origin: host-only, HttpOnly, SameSite=Strict, Path=/, NO Domain
  const page = await visit(`${canon}/login`); assert.equal(page.status, 200); assert.match(page.body, /<form method="post" action="\/login">/)
  const li = await visit(`${canon}/login`, { method: 'POST', headers: { origin: canon, 'sec-fetch-site': 'same-origin', 'content-type': 'application/x-www-form-urlencoded' }, body: `token=${t.d.ownerToken}` })
  assert.equal(li.status, 303); const sc = [].concat(li.headers['set-cookie']).join('\n'); assert.match(sc, /^dh3s=[0-9a-f]{64}; HttpOnly; SameSite=Strict; Path=\//); assert.doesNotMatch(sc, /Domain/i, 'a Domain attribute would widen the cookie to sibling names'); assert.doesNotMatch(sc, /Secure/i, 'plain loopback http: Secure would make the cookie unusable; the host-only scope is the control')
  const home = await visit(`${canon}/`); assert.equal(home.status, 200); assert.ok(home.sentCookie?.startsWith('dh3s='), 'the browser model sends the cookie to the canonical host')
  assert.equal(jar.header(`${label}.localhost`)?.startsWith('dh3s='), true)
  // 3. the jar model, the evil service and every OTHER name it could be reached under: NO cookie is ever sent
  for (const name of ['127.0.0.1', 'localhost', '[::1]', 'evil.localhost', '0000000000000000.localhost', 'localhost.evil.test']) { const r = await visit(`http://${name}:${evil.port}/steal`); assert.equal(r.status, 200); assert.equal(r.sentCookie, undefined, `${name}:${evil.port} received no cookie`) }
  assert.equal(evil.seen.length, 6); assert.ok(evil.seen.every((s) => s.headers.cookie === undefined), 'the evil service recorded 6 requests and not one carried a cookie header')
  // 4. the model is meaningful: the OLD design (cookie for 127.0.0.1, no per-start label) WOULD have leaked it across ports
  const oldJar = new CookieJarModel(); oldJar.store('127.0.0.1', 'dh3s=' + 'a'.repeat(64) + '; HttpOnly; SameSite=Strict; Path=/'); const oldVisit = browser(oldJar); const leak = await oldVisit(`http://127.0.0.1:${evil.port}/steal`); assert.ok(leak.sentCookie?.startsWith('dh3s='), 'REPRODUCED: the port-scoped design leaks to another local service')
  assert.ok(evil.seen.at(-1).headers.cookie?.startsWith('dh3s='))
  // RESIDUAL R-D38-9 (documented, not hidden): the browser model WOULD send the cookie to `<label>.localhost:<otherport>`. The per-start 64-bit label is the secret that prevents an attacker choosing that name; if the label leaked (screen share, history) a local service on another port at that exact name could receive it. The label is never sent in a header the dashboard emits (Referrer-Policy: no-referrer).
  assert.ok(jar.header(`${label}.localhost`), 'residual: same host name, other port, would share the cookie; mitigated only by the label being secret')
  assert.equal(t.h.ledger.db.prepare("SELECT COUNT(*) c FROM ops_audit WHERE code='HOST_NOT_CANONICAL'").get().c, 0)
  await evil.close(); await t.close()
})

test('S-L4 non-canonical names never carry a session: a request with a VALID cookie but another Host is refused (or only redirected), login / logout / POST / APIs on an alias are refused, nothing is set', async () => {
  const t = await boot(); const { req, login, port } = t; const { cookie } = await login(); assert.ok(cookie)
  for (const alias of [`127.0.0.1:${port}`, `localhost:${port}`, `[::1]:${port}`, `LOCALHOST:${port}`]) {
    for (const p of ['/tasks', '/decisions', '/health', '/task?id=x', '/api/overview', '/api/tasks', '/style.css', '/logout', '/nope']) { const r = await req('GET', p, { host: alias, headers: { cookie } }); assert.equal(r.status, 421, `${alias}${p}`); assert.doesNotMatch(r.body, /Overview|task|SIMULATED|csrf/i); assert.equal(r.headers['set-cookie'], undefined) }
    const lg = await req('POST', '/login', { host: alias, headers: { cookie, origin: `http://${alias}`, 'sec-fetch-site': 'same-origin', 'content-type': 'application/x-www-form-urlencoded' }, body: `token=${t.d.ownerToken}` }); assert.equal(lg.status, 421, `login on ${alias}`); assert.equal(lg.headers['set-cookie'], undefined, 'a cookie is NEVER issued on a non-canonical host')
    const lo = await req('POST', '/logout', { host: alias, headers: { cookie, origin: `http://${alias}`, 'sec-fetch-site': 'same-origin', 'content-type': 'application/x-www-form-urlencoded' }, body: 'csrf=x' }); assert.equal(lo.status, 421)
    // the redirect is for a plain navigation only: a request carrying an Origin or a cross-site fetch-metadata header gets nothing
    assert.equal((await req('GET', '/', { host: alias, headers: { origin: 'http://evil.example' } })).status, 421); assert.equal((await req('GET', '/', { host: alias, headers: { 'sec-fetch-site': 'cross-site' } })).status, 421); assert.equal((await req('GET', '/login?x=1', { host: alias, headers: { 'sec-fetch-site': 'none' } })).status, 303)
  }
  for (const h of ['', `${t.d.label}.localhost`, `${t.d.label}.localhost:${port + 1}`, `${'0'.repeat(16)}.localhost:${port}`, `${t.d.label}.localhost.evil.com:${port}`, `x${t.d.label}.localhost:${port}`, `evil.localhost:${port}`, `${t.d.label}.localhost:${port}.evil`]) assert.equal((await req('GET', '/', { host: h, headers: { cookie } })).status, 421, `Host "${h}"`)
  assert.equal((await t.get('/', cookie)).status, 200, 'after all of that the canonical session is untouched and still works')
  assert.ok(t.h.ledger.db.prepare("SELECT 1 FROM ops_audit WHERE code='HOST_NOT_CANONICAL'").get()); await t.close()
})

test('S-L4 preserved controls on the canonical origin: Origin / Fetch-Metadata / CSRF / CSP / no-store / request limits / methods behave exactly as before, now against the canonical origin only', async () => {
  const t = await boot(); const { req, login, post, get, port, origin } = t; const { cookie } = await login(); const csrf = t.csrfOf((await get('/decisions', cookie)).body)
  for (const o of [`http://127.0.0.1:${port}`, `http://localhost:${port}`, `http://[::1]:${port}`, 'http://evil.example', 'null', `https://${t.chost}`, `http://${t.d.label}.localhost:${port + 1}`]) assert.equal((await req('GET', '/', { headers: { cookie, origin: o } })).status, 403, `Origin ${o} is not our origin`)
  assert.equal((await req('GET', '/', { headers: { cookie, origin } })).status, 200)
  for (const sfs of ['cross-site', 'same-site']) assert.equal((await get('/', cookie, { 'sec-fetch-site': sfs })).status, 403); assert.equal((await get('/', cookie, { 'sec-fetch-site': 'none' })).status, 200)
  const f = { 'content-type': 'application/x-www-form-urlencoded' }
  assert.equal((await req('POST', '/logout', { headers: { cookie, ...f }, body: `csrf=${csrf}` })).status, 403, 'POST without Origin'); assert.equal((await req('POST', '/logout', { headers: { cookie, ...f, origin: `http://127.0.0.1:${port}`, 'sec-fetch-site': 'same-origin' }, body: `csrf=${csrf}` })).status, 403, 'the OLD single origin no longer authorizes a state change')
  assert.equal((await post('/logout', cookie, { csrf: 'x'.repeat(64) })).status, 403, 'wrong CSRF'); assert.equal((await get('/', cookie)).status, 200)
  const page = await get('/decisions', cookie); for (const [k, v] of [['content-security-policy', CSP], ['cache-control', 'no-store'], ['x-content-type-options', 'nosniff'], ['x-frame-options', 'DENY'], ['referrer-policy', 'no-referrer']]) assert.equal(page.headers[k], v)
  const redirect = await req('GET', '/', { host: `127.0.0.1:${port}` }); for (const [k, v] of [['content-security-policy', CSP], ['cache-control', 'no-store'], ['referrer-policy', 'no-referrer']]) assert.equal(redirect.headers[k], v, 'the redirect carries the same hardening headers')
  assert.equal((await req('GET', `/tasks?state=${'a'.repeat(3000)}`, { headers: { cookie } })).status, 414); assert.equal((await req('PUT', '/', { headers: { cookie } })).status, 405)
  assert.equal((await req('POST', '/decisions/submit', { headers: { cookie, origin, 'sec-fetch-site': 'same-origin', 'content-type': 'application/json' }, body: '{}' })).status, 415)
  assert.ok([413, 'closed'].includes((await req('POST', '/decisions/submit', { headers: { cookie, origin, 'sec-fetch-site': 'same-origin', ...f }, body: 'envelope=' + 'a'.repeat(20_000) })).status), 'oversize body refused (413 or the connection is cut)')
  const cookies = [].concat((await login()).r.headers['set-cookie']); assert.ok(cookies.every((c) => !/domain=/i.test(c)))
  await t.close()
})

// ---------------------------------------------------------------------------------------------------------------- S-I2
test('S-I2 corrected: what actually keeps the guest away from the host dashboard is `restrict=on` on the guest netdev, no guest->host forward, a single inbound hostfwd to guest :22, and an egress policy that refuses every non-allow-listed destination; the dashboard port appears in NONE of them', async () => {
  const t = await boot(); const port = t.port
  const a = buildQemuArgs({ name: 'dh3-w1', ramMb: 1024, cpus: 2, accel: 'tcg', taskDisk: 'C:\\x\\task.qcow2', authDisk: 'C:\\x\\auth.qcow2', seedIso: null, sshPort: 40022 }); assert.deepEqual(validateQemuArgs(a), [])
  const nd = a.find((x) => /^user,id=n0/.test(x)); assert.equal(a.filter((x) => x === '-netdev').length, 1)
  // 1) the REAL control: SLIRP reaches the host (gateway 10.0.2.2, and through it host loopback services) unless the netdev is `restrict=on`
  assert.match(nd, /^user,id=n0,restrict=on,ipv6=off,hostname=dh3-[a-z0-9-]+,hostfwd=tcp:127\.0\.0\.1:40022-:22$/, 'the exact guest netdev argument set')
  const swap = (bad) => a.map((x) => (x === nd ? bad : x))
  for (const bad of [nd.replace('restrict=on', 'restrict=off'), nd.replace(',restrict=on', ''), nd.replace('restrict=on', 'restrict=yes'), nd.replace(',ipv6=off', ''), `${nd},guestfwd=tcp:10.0.2.100:80-tcp:127.0.0.1:${port}`, `${nd},guestfwd=tcp:10.0.2.100:80-cmd:nc 127.0.0.1 ${port}`, `${nd},net=10.0.2.0/24,host=10.0.2.2`, `${nd},smb=C:\\x`, `${nd},tftp=C:\\x`, `${nd},hostfwd=tcp:0.0.0.0:${port}-:${port}`]) assert.ok(validateQemuArgs(swap(bad)).length > 0, `refused: ${bad}`)
  // 2) hostfwd is HOST->GUEST (inbound to the guest). The single allowed one is the controller's SSH to guest :22 on host loopback; a hostfwd naming the dashboard port, on any guest port, is refused
  for (const bad of [nd.replace(/hostfwd=tcp:127\.0\.0\.1:\d+-:22/, `hostfwd=tcp:127.0.0.1:${port}-:22`).replace(`:${port}-:22`, `:${port}-:${port}`), nd.replace('-:22', `-:${port}`), nd.replace('hostfwd=tcp:127.0.0.1:40022-:22', `hostfwd=tcp:127.0.0.1:40022-:22,hostfwd=tcp:127.0.0.1:${port}-:8080`)]) assert.ok(validateQemuArgs(swap(bad)).length > 0, bad)
  for (const extra of [['-netdev', 'user,id=n1,restrict=on'], ['-nic', 'user'], ['-net', 'user'], ['-netdev', 'socket,id=n2,connect=127.0.0.1:' + port]]) assert.ok(validateQemuArgs([...a, ...extra]).length > 0, extra.join(' '))
  assert.ok(!a.some((x) => String(x).includes(String(port))), 'the dashboard port does not appear anywhere in the VM argv')
  // 3) the proxy policy: the dashboard host names / the SLIRP gateway / loopback literals are refused by EVERY profile, on every port, so even a misconfigured guest cannot tunnel to the dashboard
  const targets = [`10.0.2.2:${port}`, `10.0.2.2:443`, `127.0.0.1:${port}`, `[::1]:${port}`, `localhost:${port}`, `${t.d.label}.localhost:${port}`, `${t.d.label}.localhost:443`, `host.docker.internal:${port}`, `0.0.0.0:${port}`, `2130706433:${port}`]
  for (const profile of Object.keys(PROFILES)) for (const target of targets) { const d = decideConnect({ method: 'CONNECT', target, profile }); assert.equal(d.allow, false, `${profile} ${target}`) }
  assert.equal(decideConnect({ method: 'GET', target: 'api.anthropic.com:443', profile: 'runtime' }).allow, false); assert.equal(decideConnect({ method: 'CONNECT', target: 'api.anthropic.com:443', profile: 'runtime' }).allow, true, 'sanity: the allow-list is not simply closed')
  for (const [addr, fam] of [['127.0.0.1', 4], ['10.0.2.2', 4], ['::1', 6], ['::ffff:127.0.0.1', 6], ['169.254.169.254', 4], ['192.168.0.10', 4]]) assert.equal(isPublicAddress(addr, fam), false, `${addr} would never be dialled even if a name resolved to it`)
  // 4) the only forward the controller opens is guest-loopback:3128 -> the host PROXY port (inbound to the host proxy, never to the dashboard); there is no local/dynamic forward and the dashboard never takes a worker-side port
  const vc = src('runtime/vm-controller.mjs').replace(/\/\/.*$/gm, ''); assert.equal([...vc.matchAll(/'-R'/g)].length, 1); assert.doesNotMatch(vc, /'-L'|'-D'/); assert.match(vc, /'-R', `127\.0\.0\.1:3128:127\.0\.0\.1:\$\{proxyPort\}`/)
  assert.ok(!/GatewayPorts yes|AllowTcpForwarding yes/.test(src('infra/cloud-init.mjs')))
  for (const f of readdirSync(path.join(V3, 'ops/dashboard')).map((x) => `ops/dashboard/${x}`)) assert.ok(!/runtime\/|vm-controller|launcher|egress|qemu|child_process/.test(src(f).replace(/\/\/.*$/gm, '')), `${f} knows nothing about the worker network`)
  // G-NEIGHBOR-TEST (OUTSTANDING): everything above is argv/policy inspection and unit tests. It is NOT proof that a real running worker cannot reach the host dashboard; that needs the live neighbour test on the real VM.
  const GATE = 'G-NEIGHBOR-TEST'; assert.equal(GATE, 'G-NEIGHBOR-TEST')
  await t.close()
})

// ---------------------------------------------------------------------------------------------------------------- S-I4 / S-I5
test('S-I4 safe errors: a 500 records only a fixed code in the audit trail and nothing in the response; refusal text on the decisions page is limited to code-shaped strings', async () => {
  let boom = Object.assign(new Error('SECRET C:\\Users\\x\\key.pem password=hunter2 at Object.<anonymous>'), { code: 'ERR_DISK_FULL' })
  const t = await boot({ projection: new Proxy({}, { get: (_, k) => (k === 'overview' ? () => { throw boom } : k === 'decisions' ? () => ({ open_challenges: [], genuine_owner_blockers: [], challenges: [] }) : () => ({})) }) })
  const { cookie } = await t.login(); let r = await t.get('/', cookie); assert.equal(r.status, 500); assert.doesNotMatch(r.body, /SECRET|hunter2|key\.pem|ERR_DISK|Object\.<anonymous>|\.mjs/); assert.match(r.body, /internal error/)
  boom = new Error('another SECRET path /home/x with spaces'); r = await t.get('/', cookie); assert.equal(r.status, 500)
  boom = Object.assign(new Error('x'), { code: 'bad code with spaces <script>' }); t.h.clock.advance(11_000); r = await t.get('/', cookie)
  const rows = t.h.ledger.db.prepare("SELECT code, detail_json FROM ops_audit WHERE outcome='error'").all(); assert.ok(rows.length >= 2)
  const blob = rows.map((x) => x.detail_json).join('|'); assert.doesNotMatch(blob, /SECRET|hunter2|key\.pem|spaces|script|Object/); assert.ok(rows.every((x) => x.code === 'INTERNAL')); assert.ok(rows.some((x) => /ERR_DISK_FULL/.test(x.detail_json)), 'a code-shaped error code is kept'); assert.ok(rows.some((x) => /"err":"INTERNAL"/.test(x.detail_json)), 'anything else becomes INTERNAL')
  await t.close()

  const decisions = { submit: () => ({ ok: false, code: 'Some <b>free text</b> from an exception', more: ['x y z', 'OWNER.WRONG_TASK', '<img src=x onerror=1>', 'OWNER.FENCING:7'] }) }
  const u = await boot({ decisions }); const c = await u.login(); const csrf = u.csrfOf((await u.get('/decisions', c.cookie)).body)
  const s = await u.post('/decisions/submit', c.cookie, { csrf, envelope: Buffer.from('{"payload":{}}').toString('base64url') }); assert.equal(s.status, 422)
  assert.match(s.body, /refused: REFUSED \(REFUSED, OWNER\.WRONG_TASK, REFUSED\)/); assert.doesNotMatch(s.body, /free text|x y z|onerror|exception/); await u.close()
})

test('S-I5 revocation through the page: an envelope signed by a key the controller has since revoked is refused with the fixed code, the page shows only the code, and nothing is applied', async () => {
  const t = await boot(); const { get, post, login } = t; const a = api(t.h, 'rev'); t.h.block(a); const { cookie } = await login(); const csrf = t.csrfOf((await get('/decisions', cookie)).body)
  const iss = await post('/decisions/challenge', cookie, { csrf, task: a, action: 'unblock' }); assert.equal(iss.status, 200); const wire = /<pre>([A-Za-z0-9_-]{100,})<\/pre>/.exec(iss.body)[1]; const doc = decodeEnvelope(wire).envelope
  const { signOwnerDecision } = await import('../ops/owner-signer/signer.mjs'); const signed = signOwnerDecision({ document: doc, keyDir: t.h.dirs.keys, keyId: t.h.ownerKeyId, confirm: () => true, now: t.h.clock.now(), issuerIdentity: t.h.ownerIdentity }); assert.ok(signed.ok)
  assert.deepEqual(t.h.od.revokeOwnerKey(t.h.ownerKeyId, 'TEST'), { revoked: true, remaining_active_keys: 0 })
  const r = await post('/decisions/submit', cookie, { csrf, envelope: encodeEnvelope(signed.envelope) }); assert.equal(r.status, 422); assert.match(r.body, /refused: OWNER\.KEY_REVOKED/)
  assert.doesNotMatch(r.body, new RegExp(t.h.ownerKeyId)); assert.doesNotMatch(r.body, /applied|already applied/); assert.equal(st(t.h, a), 'blocked', 'nothing was applied')
  assert.ok(t.h.ledger.db.prepare("SELECT 1 FROM ops_audit WHERE channel='dashboard' AND action='owner_decision_submit' AND outcome='denied' AND code='OWNER.KEY_REVOKED'").get())
  const again = await post('/decisions/submit', cookie, { csrf, envelope: encodeEnvelope(signed.envelope) }); assert.match(again.body, /refused: OWNER\.KEY_REVOKED/, 'a replay is refused the same way'); await t.close()
})
