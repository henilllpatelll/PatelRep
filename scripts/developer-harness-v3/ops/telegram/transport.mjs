// Developer Harness V3 (D3.8) — Telegram Bot API transport. OUTBOUND-ONLY HTTPS (long polling): no webhook, no listener, no inbound port.
//
// INJECTABLE: the HTTP layer is a function `request({method,url,body,timeoutMs}) -> {status, body} | {error:{phase,code}}`. The DEFAULT refuses the network. This module imports no network
// code at load time; the live request function exists only behind an explicit owner-authorization token and is never constructed by D3.8 code or tests (no real bot token, no live call,
// no enrollment: all owner setup, doc 53). Every outcome is normalized into one of FIVE kinds so callers can reason about duplicates:
//   sent             the API said ok (message_id known)
//   rate_limited     HTTP 429: definitely NOT processed; retry_after seconds
//   rejected         HTTP 400/401/403/404/409: definitely not processed, and retrying the same request will not help
//   not_sent         the request never reached the server (connect-phase failure): definitely not processed, safe to retry
//   unknown_outcome  the request may have been processed (timeout / reset after the write / 5xx / unparseable reply): AMBIGUOUS — Telegram has no idempotency key
// Error text from the network layer is never kept (it can contain the request URL, which contains the bot token): only a short code survives.
export const API_BASE = 'https://api.telegram.org'
export const TOKEN_RE = /^\d{6,12}:[A-Za-z0-9_-]{30,}$/
const MAX_BODY = 1024 * 1024
const MAX_UPDATES = 100
const code = (x) => String(x ?? 'UNKNOWN').toUpperCase().replace(/[^A-Z0-9_.]/g, '_').slice(0, 40)

/** The default HTTP layer: the network is OFF. */
export const refuseNetwork = async () => ({ error: { phase: 'connect', code: 'NETWORK_DISABLED' } })

/** Live HTTPS (node:https, loaded lazily). Constructing it requires the explicit owner authorization string; D3.8 never does. */
export async function createLiveRequest({ authorization }) {
  if (authorization !== 'OWNER_AUTHORIZED_LIVE_TELEGRAM') throw new Error('TRANSPORT.LIVE_NOT_AUTHORIZED')
  const https = await import('node:https')
  return ({ method, url, body, timeoutMs }) => new Promise((resolve) => {
    let connected = false; let wrote = false; let done = false
    const fin = (v) => { if (!done) { done = true; resolve(v) } }
    const u = new URL(url)
    if (u.protocol !== 'https:' || u.hostname !== 'api.telegram.org') return fin({ error: { phase: 'connect', code: 'HOST_NOT_ALLOWED' } })
    const req = https.request({ method, hostname: u.hostname, path: u.pathname, headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body ?? '') }, timeout: timeoutMs, maxHeaderSize: 16384 }, (res) => {
      const chunks = []; let n = 0
      res.on('data', (c) => { n += c.length; if (n > MAX_BODY) { req.destroy(); fin({ error: { phase: 'response', code: 'RESPONSE_TOO_LARGE' } }) } else chunks.push(c) })
      res.on('end', () => fin({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') }))
      res.on('error', (e) => fin({ error: { phase: 'response', code: code(e.code) } }))
    })
    req.on('socket', (s) => { s.once('secureConnect', () => { connected = true }) })
    req.on('timeout', () => { req.destroy(); fin({ error: { phase: connected ? 'response' : 'connect', code: 'TIMEOUT' } }) })
    req.on('error', (e) => fin({ error: { phase: connected || wrote ? 'response' : 'connect', code: code(e.code) } }))
    req.write(body ?? '', () => { wrote = true }); req.end()
  })
}

function parseJson(text) { try { const j = JSON.parse(text); return j && typeof j === 'object' ? j : null } catch { return null } }

/** Normalize one HTTP exchange. `isSend` selects the ambiguity rules (a failed send may have been processed; a failed getUpdates changes nothing). */
export function normalize(res, { isSend }) {
  if (res?.error) {
    const phase = res.error.phase; const c = code(res.error.code)
    return phase === 'connect' ? { ok: false, kind: 'not_sent', code: `NET.${c}` } : { ok: false, kind: isSend ? 'unknown_outcome' : 'not_sent', code: `NET.${c}` }
  }
  const j = typeof res?.body === 'string' && res.body.length <= MAX_BODY ? parseJson(res.body) : null
  const s = res?.status
  if (s === 200 && j?.ok === true) return { ok: true, result: j.result }
  if (s === 429) return { ok: false, kind: 'rate_limited', code: 'HTTP.429', retry_after: Number.isFinite(j?.parameters?.retry_after) ? Math.max(1, Math.min(3600, Math.floor(j.parameters.retry_after))) : 5 }
  if ([400, 401, 403, 404, 409].includes(s)) return { ok: false, kind: 'rejected', code: `HTTP.${s}` }
  return { ok: false, kind: isSend ? 'unknown_outcome' : 'not_sent', code: `HTTP.${Number.isInteger(s) ? s : 'NONE'}` }
}

/** Shape-check the updates a poll returned: bounded count, integer ids, plain objects. A malformed element is dropped and COUNTED, never trusted. */
export function sanitizeUpdates(arr) {
  if (!Array.isArray(arr)) return { updates: [], dropped: 1 }
  const updates = []; let dropped = 0
  for (const u of arr.slice(0, MAX_UPDATES)) { if (u && typeof u === 'object' && !Array.isArray(u) && Number.isSafeInteger(u.update_id) && u.update_id >= 0) updates.push(u); else dropped += 1 }
  return { updates, dropped: dropped + Math.max(0, arr.length - MAX_UPDATES) }
}

/** @param {{token:string, request?:Function, apiBase?:string}} o */
export function createHttpsTransport({ token, request = refuseNetwork, apiBase = API_BASE }) {
  if (typeof token !== 'string' || !TOKEN_RE.test(token)) throw new Error('TRANSPORT.TOKEN_MALFORMED')
  const call = async (method, payload, timeoutMs, isSend) => {
    let res; try { res = await request({ method: 'POST', url: `${apiBase}/bot${token}/${method}`, body: JSON.stringify(payload), timeoutMs }) } catch { res = { error: { phase: 'response', code: 'REQUEST_THREW' } } }
    return normalize(res, { isSend })
  }
  return Object.freeze({
    kind: 'telegram-https',
    async sendMessage({ chat_id, text, reply_markup = undefined, timeoutMs = 15_000 }) {
      const r = await call('sendMessage', { chat_id, text, disable_web_page_preview: true, ...(reply_markup ? { reply_markup } : {}) }, timeoutMs, true)
      return r.ok ? (Number.isSafeInteger(r.result?.message_id) ? { ok: true, message_id: r.result.message_id } : { ok: false, kind: 'unknown_outcome', code: 'API.NO_MESSAGE_ID' }) : r
    },
    async getUpdates({ offset, timeoutS = 25, limit = 50 }) {
      const r = await call('getUpdates', { offset, timeout: Math.max(0, Math.min(50, timeoutS)), limit: Math.max(1, Math.min(MAX_UPDATES, limit)), allowed_updates: ['message', 'callback_query'] }, (timeoutS + 10) * 1000, false)
      if (!r.ok) return r
      const s = sanitizeUpdates(r.result); return { ok: true, updates: s.updates, dropped: s.dropped }
    },
    /** A cheap, side-effect-free liveness / credential probe (NOT a send): normalized like getUpdates, so a failed probe never reads as "possibly delivered". Returns only ok or a normalized failure — nothing about the bot is kept. */
    async getMe({ timeoutMs = 10_000 } = {}) { const r = await call('getMe', {}, timeoutMs, false); return r.ok ? { ok: true } : r },
    async answerCallbackQuery({ callback_query_id, text = '' }) { const r = await call('answerCallbackQuery', { callback_query_id, text: String(text).slice(0, 180) }, 10_000, true); return r.ok ? { ok: true } : r },
  })
}
