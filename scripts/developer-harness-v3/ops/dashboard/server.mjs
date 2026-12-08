// Developer Harness V3 (D3.8) — the local DASHBOARD: a native node:http server bound to LOOPBACK ONLY, server-rendered pages, no JavaScript, no framework, no external service, no second database.
//
// Defences, each tested: loopback-only bind (anything else refuses to start) · exact Host allow-list (DNS rebinding) · Origin / Sec-Fetch-Site validation on every state change · owner-token login with
// constant-time comparison, random in-memory sessions (HttpOnly, SameSite=Strict, HOST-ONLY) · per-session CSRF token on every POST · GET / POST only · bounded URL, headers, body, time ·
// urlencoded forms only · a CSP that forbids ALL scripts, frames, forms to other origins and every external fetch · escaped output only · no stack trace or internal detail ever in a response ·
// every denial and every mutation audited. It reads through the shared projection (a read-only ledger handle) and NEVER consumes the notification outbox.
//
// ORIGIN ISOLATION (S-L4). Browsers do not isolate cookies by PORT: a cookie for `127.0.0.1` or `localhost` is sent to EVERY local web service on any port. So the session is never bound to those names.
// At every start the dashboard draws a random label and its only canonical origin is `http://<label>.localhost:<port>` (browsers resolve `*.localhost` to loopback). Login and every session request
// are accepted ONLY on that exact Host; the session cookie is HOST-ONLY (no Domain attribute), so RFC 6265 sends it to that one host name and to no other, whatever its port. The plain loopback names
// (127.0.0.1, localhost, [::1] with our port) are accepted ONLY to answer `GET /` and `GET /login` with a redirect to the canonical origin: no cookie is read or set, no data, no form.
// RESIDUAL R-D38-9 (D3.9 activation obligation): this is demonstrated against a model of RFC 6265 host-only matching and over raw sockets, NOT in a real browser; browsers differ in how `*.localhost`
// resolves (Chromium and Firefox resolve it to loopback internally; some others rely on the system resolver, so it may fail there). A hostile local program can still shadow the cookie name for the
// whole `localhost` zone (cookie tossing): that can only make a login fail, never reveal the credential, because the server accepts only a 256-bit session id it issued itself.
//
// DENIAL OF SERVICE (C-L3 / S-L3). There is no login lockout (see auth.mjs). Bounds instead: a hard `server.maxConnections`, a soft connection limit that EVICTS the oldest idle (or still-waiting)
// connection to admit a new one, a cap on in-flight requests that drops the oldest request still waiting on its body, short header / body timeouts, bounded sessions, bounded audit maps and
// failed logins audited only in aggregate. A flood can degrade availability while it lasts; it can never lock the owner out, grow memory, or change who is authenticated.
import http from 'node:http'
import { randomBytes } from 'node:crypto'
import { audit } from '../audit.mjs'
import { SessionStore, newToken, parseCookie } from './auth.mjs'
import { CSS, P, layout } from './pages.mjs'
import { issueChallenge, ACTIONS } from '../owner/challenge.mjs'
import { decodeEnvelope, encodeEnvelope } from '../owner/document.mjs'
import { safeText } from '../redact.mjs'

export const DASH_DEFAULTS = Object.freeze({ maxBodyBytes: 16 * 1024, maxUrlChars: 2048, requestTimeoutMs: 10_000, headersTimeoutMs: 8_000, keepAliveMs: 3_000, maxHeaderBytes: 8 * 1024, refreshS: 15, maxConnections: 128, softConnections: 96, maxInFlight: 32, failAuditEveryMs: 10_000 })
export const LOOPBACK = Object.freeze(['127.0.0.1', '::1'])
export const CSP = "default-src 'none'; style-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'; img-src 'none'; script-src 'none'; connect-src 'none'; object-src 'none'"
const SEC = { 'content-security-policy': CSP, 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer', 'cache-control': 'no-store', 'x-frame-options': 'DENY', 'cross-origin-opener-policy': 'same-origin', 'cross-origin-resource-policy': 'same-origin', 'permissions-policy': 'camera=(), microphone=(), geolocation=(), payment=(), usb=()' }
const ID = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/
const STATE = /^[a-z_]{3,32}$/
const CURSOR = /^[0-9]{1,16}(:[A-Za-z0-9][A-Za-z0-9._:/-]{0,127})?$/
const FIXED = /^[A-Za-z0-9_.:-]{1,60}$/ // the only shape a refusal reason may take on an owner-facing page (S-I4): a code, never free text from an exception
const fixed = (x, fb = 'REFUSED') => (typeof x === 'string' && FIXED.test(x) ? x : fb)
const API = ['overview', 'tasks', 'task', 'delivery', 'ci', 'releases', 'governors', 'context', 'recovery', 'blockers', 'notifications', 'health', 'decisions']

/** @param {{projection:object, ledger:object, decisions?:object|null, policy?:object|null, ownerToken?:string, clock?:()=>number, cfg?:object}} o */
export function createDashboard({ projection, ledger, decisions = null, policy = null, ownerToken = newToken(), clock = Date.now, cfg = {} }) {
  const c = { ...DASH_DEFAULTS, ...cfg }; const sessions = new SessionStore({ ownerToken, clock, cfg: cfg.auth })
  const label = cfg.label ?? randomBytes(8).toString('hex'); if (!/^[0-9a-f]{16}$/.test(label)) throw new Error('DASHBOARD.BAD_ORIGIN_LABEL')
  const lastAudit = new Map(); let allowed = { canonical: null, origin: null, aliases: new Set(), hosts: new Set(), origins: new Set() }
  const aud = (action, outcome, code, detail = {}) => { const k = `${action}:${code}`; const t = clock(); if (outcome !== 'ok' && t - (lastAudit.get(k) ?? 0) < 10_000) return; lastAudit.set(k, t); if (lastAudit.size > 200) lastAudit.clear(); audit(ledger, { channel: 'dashboard', actor: outcome === 'denied' ? 'unauthenticated' : 'owner:dashboard', action, outcome, code, detail }) }
  const fails = { n: 0, last: -Infinity } // failed logins are audited in AGGREGATE (one record per interval carrying the count), never one record per attempt
  const noteLoginFailure = () => { fails.n += 1; const t = clock(); if (t - fails.last >= c.failAuditEveryMs) { audit(ledger, { channel: 'dashboard', actor: 'unauthenticated', action: 'login', outcome: 'denied', code: 'AUTH.BAD_TOKEN', detail: { failed_since_last_record: fails.n } }); fails.n = 0; fails.last = t } }
  const flight = new Set() // requests being handled; each is {sock, phase:'body'|'run'}
  const socks = new Map() // connections; each is {flight:null|object}

  const send = (res, status, body, type = 'text/html; charset=utf-8', extra = {}) => { const b = Buffer.from(body, 'utf8'); res.writeHead(status, { ...SEC, 'content-type': type, 'content-length': b.length, ...extra }); res.end(b) }
  const html = (res, status, title, body, o = {}) => send(res, status, layout({ title, body, view: o.view, csrf: o.csrf, refresh: o.refresh ?? 0 }), 'text/html; charset=utf-8', o.headers)
  const json = (res, v) => send(res, 200, JSON.stringify(v), 'application/json; charset=utf-8')
  const deny = (res, status, code) => send(res, status, `<!doctype html><title>${status}</title><p>${safeText(code, 60).replace(/[<>&"']/g, '')}</p>`)
  const redirect = (res, to, extra = {}) => { res.writeHead(303, { ...SEC, location: to, ...extra }); res.end() }
  // HOST-ONLY: deliberately NO Domain attribute (a Domain attribute would widen the cookie to sibling names), HttpOnly, SameSite=Strict. It is only ever set on a response served on the canonical host.
  const cookieOpts = 'HttpOnly; SameSite=Strict; Path=/; Max-Age=28800'

  async function readBody(req, f) {
    const len = Number(req.headers['content-length'] ?? 0); if (!Number.isFinite(len) || len > c.maxBodyBytes) return { ok: false, status: 413 }
    if ((req.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase() !== 'application/x-www-form-urlencoded') return { ok: false, status: 415 }
    const chunks = []; let n = 0; f.phase = 'body'
    try {
      for await (const ch of req) { n += ch.length; if (n > c.maxBodyBytes) { req.destroy(); return { ok: false, status: 413 } } chunks.push(ch) } // the declared length is not trusted: the stream is counted
    } catch { return { ok: false, status: 408 } } finally { f.phase = 'run' } // a connection cut mid-body (timeout, eviction) is a refusal, not an internal error
    try { return { ok: true, form: new URLSearchParams(Buffer.concat(chunks).toString('utf8')) } } catch { return { ok: false, status: 400 } }
  }

  async function handle(req, res, f) {
    const method = req.method
    if (method !== 'GET' && method !== 'POST') return deny(res, 405, 'method not allowed')
    if (typeof req.url !== 'string' || req.url.length > c.maxUrlChars || !req.url.startsWith('/')) return deny(res, 414, 'bad url')
    // DNS-rebinding defence: the Host header must be exactly one of OUR names and our port
    const host = String(req.headers.host ?? '').toLowerCase()
    if (!allowed.hosts.has(String(req.headers.host ?? '').toLowerCase())) { aud('request', 'denied', 'HOST_NOT_ALLOWED'); return deny(res, 421, 'misdirected request') }
    if (host !== allowed.canonical) {
      // A plain loopback alias (127.0.0.1 / localhost / [::1]): the ONLY thing it may do is send the browser to the canonical origin. No cookie is read, none is set, no page, no form, no data.
      const pth = req.url.split('?')[0]; const sfs0 = req.headers['sec-fetch-site']
      if (method === 'GET' && (pth === '/' || pth === '/login') && req.headers.origin === undefined && (sfs0 === undefined || sfs0 === 'none' || sfs0 === 'same-origin')) return redirect(res, `${allowed.origin}/login`)
      aud('request', 'denied', 'HOST_NOT_CANONICAL'); return deny(res, 421, 'misdirected request')
    }
    let url; try { url = new URL(req.url, 'http://local') } catch { return deny(res, 400, 'bad url') }
    const origin = req.headers.origin; const sfs = req.headers['sec-fetch-site']
    const badOrigin = (origin !== undefined && !allowed.origins.has(String(origin).toLowerCase())) // any Origin we did not issue
      || (method === 'POST' && (origin === undefined || (sfs !== undefined && sfs !== 'same-origin'))) // a state change must be provably same-origin
      || (method === 'GET' && sfs !== undefined && !['same-origin', 'none'].includes(String(sfs))) // fetch-metadata: no cross-site reads
    if (badOrigin) { aud('request', 'denied', 'ORIGIN_NOT_ALLOWED', { method }); return deny(res, 403, 'forbidden') }
    const p = url.pathname
    if (method === 'GET' && p === '/style.css') return send(res, 200, CSS, 'text/css; charset=utf-8')
    const sid = parseCookie(req.headers.cookie, 'dh3s'); const sess = sessions.get(sid)

    if (p === '/login') {
      if (method === 'GET') return html(res, 200, 'Log in', P.login())
      const b = await readBody(req, f); if (!b.ok) return deny(res, b.status, 'bad request')
      const r = sessions.login(b.form.get('token') ?? '')
      if (!r.ok) { noteLoginFailure(); return html(res, 401, 'Log in', P.login({ error: 'wrong token' })) } // one uniform answer; nothing here can ever stop a correct attempt
      aud('login', 'ok', null); return redirect(res, '/', { 'set-cookie': `dh3s=${r.sid}; ${cookieOpts}` })
    }
    if (!sess) { if (p.startsWith('/api/')) return deny(res, 401, 'authentication required'); return redirect(res, '/login') }

    if (method === 'POST') {
      const b = await readBody(req, f); if (!b.ok) return deny(res, b.status, 'bad request')
      if (!sessions.checkCsrf(sid, b.form.get('csrf'))) { aud('post', 'denied', 'CSRF_TOKEN_INVALID', { path: p }); return deny(res, 403, 'csrf') }
      if (p === '/logout') { sessions.logout(sid); aud('logout', 'ok', null); return redirect(res, '/login', { 'set-cookie': 'dh3s=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0' }) }
      if (p === '/decisions/challenge') {
        const task = b.form.get('task') ?? ''; const action = b.form.get('action') ?? ''
        if (!ID.test(task) || !ACTIONS.includes(action) || !policy) { aud('owner_challenge_issue', 'denied', 'BAD_REQUEST'); return html(res, 400, 'Decisions', P.decisions(projection.decisions(), { csrf: sess.csrf, flash: { ok: false, text: 'invalid request' } }), { csrf: sess.csrf, view: null }) }
        const r = issueChallenge(ledger, policy, { taskId: task, action, channel: 'dashboard' }); aud('owner_challenge_issue', r.ok ? 'ok' : 'denied', r.ok ? null : fixed(r.problems?.[0]), { task_id: task, action })
        return html(res, r.ok ? 200 : 409, 'Decisions', P.decisions(projection.decisions(), { csrf: sess.csrf, flash: r.ok ? { ok: true, text: 'request prepared — nothing is authorized yet' } : { ok: false, text: `not possible now: ${(r.problems ?? []).slice(0, 3).map((x) => fixed(x)).join(', ')}` }, issued: r.ok ? { text: r.text, wire: encodeEnvelope(r.document) } : null }), { csrf: sess.csrf })
      }
      if (p === '/decisions/submit') {
        const raw = (b.form.get('envelope') ?? '').trim(); const d = raw.startsWith('{') ? (() => { try { return { ok: true, envelope: JSON.parse(raw) } } catch { return { ok: false, code: 'ENVELOPE.MALFORMED' } } })() : decodeEnvelope(raw)
        const r = !decisions ? { ok: false, code: 'OWNER.NOT_CONFIGURED', more: [] } : d.ok ? decisions.submit(d.envelope, { channel: 'dashboard', actor: 'owner:dashboard-session' }) : { ok: false, code: d.code, more: [] }
        return html(res, r.ok ? 200 : 422, 'Decisions', P.decisions(projection.decisions(), { csrf: sess.csrf, flash: r.ok ? { ok: true, text: r.duplicate ? 'already applied (no change)' : `applied: ${r.action} on ${r.task_id}` } : { ok: false, text: `refused: ${fixed(r.code)}${r.more?.length ? ` (${r.more.slice(0, 3).map((x) => fixed(x)).join(', ')})` : ''}` } }), { csrf: sess.csrf })
      }
      return deny(res, 404, 'not found')
    }

    // ---- authenticated GETs: every one is a read of the shared projection
    const q = Object.fromEntries([...url.searchParams].slice(0, 6)); const csrf = sess.csrf; const R = c.refreshS
    const page = (title, v, body, o = {}) => html(res, 200, title, body, { view: v, csrf, refresh: R, ...o })
    if (p.startsWith('/api/')) {
      const name = p.slice(5); if (!API.includes(name)) return deny(res, 404, 'not found')
      if (name === 'task') { if (!ID.test(q.id ?? '')) return deny(res, 400, 'bad id'); return json(res, projection.task(q.id)) }
      if (name === 'tasks') { if ((q.state && !STATE.test(q.state)) || (q.cursor && !CURSOR.test(q.cursor))) return deny(res, 400, 'bad query'); return json(res, projection.tasks({ state: q.state || null, cursor: q.cursor || null, limit: 50 })) }
      if (name === 'notifications') return json(res, projection.notifications({ cursor: /^\d{1,16}$/.test(q.cursor ?? '') ? q.cursor : null, limit: 50 }))
      return json(res, projection[name]())
    }
    switch (p) {
      case '/': { const v = projection.overview(); return page('Overview', v, P.overview(v)) }
      case '/tasks': { if ((q.state && !STATE.test(q.state)) || (q.cursor && !CURSOR.test(q.cursor))) return deny(res, 400, 'bad query'); const v = projection.tasks({ state: q.state || null, cursor: q.cursor || null, limit: 50 }); return page('Tasks', v, P.tasks(v, q)) }
      case '/task': { if (!ID.test(q.id ?? '')) return deny(res, 400, 'bad id'); const v = projection.task(q.id); return page(`Task ${safeText(q.id, 40)}`, v, P.task(v), { refresh: 30 }) }
      case '/delivery': { const v = projection.delivery(); return page('Delivery', v, P.delivery(v)) }
      case '/ci': { const v = projection.ci(); return page('CI / staging', v, P.ci(v)) }
      case '/releases': { const v = projection.releases(); return page('Releases', v, P.releases(v)) }
      case '/governors': { const v = projection.governors(); return page('Resource and Subscription Governors', v, P.governors(v)) }
      case '/context': { const v = projection.context(); return page('Context renewal', v, P.context(v)) }
      case '/recovery': { const v = projection.recovery(); return page('Recovery and maintenance', v, P.recovery(v)) }
      case '/blockers': { const v = projection.blockers(); return page('Owner blockers', v, P.blockers(v)) }
      case '/notifications': { const v = projection.notifications({ cursor: /^\d{1,16}$/.test(q.cursor ?? '') ? q.cursor : null, limit: 50 }); return page('Notification delivery', v, P.notifications(v)) }
      case '/health': { const v = projection.health(); return page('Controller health', v, P.health(v)) }
      case '/decisions': { const v = projection.decisions(); return page('Owner decisions', v, P.decisions(v, { csrf }), { refresh: 0 }) }
      default: return deny(res, 404, 'not found')
    }
  }

  const server = http.createServer({ maxHeaderSize: c.maxHeaderBytes, requestTimeout: c.requestTimeoutMs, headersTimeout: c.headersTimeoutMs, keepAliveTimeout: c.keepAliveMs, connectionsCheckingInterval: Math.max(100, Math.min(1000, Math.floor(c.requestTimeoutMs / 4))) }, (req, res) => {
    const f = { sock: req.socket, phase: 'run' }; const m = socks.get(req.socket)
    if (flight.size >= c.maxInFlight) {
      // Make room by dropping the OLDEST request still waiting for its body (the cheapest, least valuable thing to lose); if every in-flight request is already running, shed this one.
      const victim = [...flight].find((x) => x.phase === 'body')
      if (!victim) { aud('request', 'denied', 'OVERLOADED'); return send(res, 503, '<!doctype html><title>503</title><p>busy</p>', 'text/html; charset=utf-8', { 'retry-after': '1' }) }
      victim.sock.destroy(); flight.delete(victim)
    }
    flight.add(f); if (m) m.flight = f; res.once('close', () => { flight.delete(f); if (m && m.flight === f) m.flight = null })
    handle(req, res, f).catch((e) => { aud('request', 'error', 'INTERNAL', { err: /^[A-Z0-9_.]{1,40}$/.test(String(e?.code)) ? e.code : 'INTERNAL' }); if (!res.headersSent) deny(res, 500, 'internal error'); else res.end() }) // never a stack trace or a message, in the response OR the audit trail (S-I4)
  })
  server.maxHeadersCount = 40; server.maxRequestsPerSocket = 200; server.maxConnections = c.maxConnections
  server.on('connection', (sock) => {
    if (socks.size >= c.softConnections) {
      // Admission by eviction: the oldest connection with NO request in progress goes first (idle keep-alives, sockets that never finished their headers), then the oldest one still sending a body.
      const idle = [...socks].find(([, mm]) => !mm.flight) ?? [...socks].find(([, mm]) => mm.flight?.phase === 'body')
      if (idle) { idle[0].destroy(); socks.delete(idle[0]) }
    }
    socks.set(sock, { flight: null }); sock.once('close', () => socks.delete(sock))
  })

  return {
    server, sessions, ownerToken, label,
    /** Fixed-size occupancy figures (observability and the boundedness tests). */
    stats() { return { connections: socks.size, in_flight: flight.size, audit_keys: lastAudit.size, ...sessions.stats() } },
    /** Binds to loopback ONLY. Any other host (0.0.0.0, ::, a LAN address, a name) is refused before a socket exists. */
    async listen({ port = 0, host = '127.0.0.1' } = {}) {
      if (!LOOPBACK.includes(host)) throw new Error('DASHBOARD.NON_LOOPBACK_BIND_REFUSED')
      return await new Promise((resolve, reject) => {
        server.once('error', reject)
        server.listen({ port, host, exclusive: true }, () => {
          const a = server.address(); if (!a || !LOOPBACK.includes(a.address)) { server.close(); return reject(new Error('DASHBOARD.NON_LOOPBACK_BIND_REFUSED')) }
          const canonical = `${label}.localhost:${a.port}`; const aliases = new Set([`127.0.0.1:${a.port}`, `localhost:${a.port}`, `[::1]:${a.port}`])
          allowed = { canonical, origin: `http://${canonical}`, aliases, hosts: new Set([canonical, ...aliases]), origins: new Set([`http://${canonical}`]) } // ONE origin: aliases never get an Origin or a session
          resolve({ host: a.address, port: a.port, url: allowed.origin, origin: allowed.origin, canonicalHost: canonical })
        })
      })
    },
    close() { return new Promise((r) => { server.closeAllConnections?.(); server.close(() => r()) }) },
  }
}
