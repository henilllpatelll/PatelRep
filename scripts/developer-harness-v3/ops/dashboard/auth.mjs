// Developer Harness V3 (D3.8) — dashboard authentication: an owner token, server-side sessions, per-session CSRF tokens, login lockout.
//
// The dashboard listens on loopback only, but loopback is NOT trusted by itself: other local software (browsers, Docker containers, WSL, any local process) can reach it. So every request needs a
// session, every session needs the owner token (256-bit random, shown once to the owner at start, compared in constant time), every mutation needs the session's CSRF token, and failures lock the
// source out. Sessions are random 256-bit ids kept ONLY in memory: a restart logs everyone out (a ledger restore can never resurrect a session).
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'

export const AUTH_DEFAULTS = Object.freeze({ idleMs: 30 * 60_000, absoluteMs: 8 * 3600_000, maxSessions: 8, lockoutAfter: 5, lockoutWindowMs: 10 * 60_000, lockoutMs: 15 * 60_000 })
const sha = (s) => createHash('sha256').update(String(s), 'utf8').digest()
export const newToken = () => randomBytes(32).toString('hex')
/** Constant-time equality of two secrets of any length (both are hashed first, so the length is not leaked either). */
export const sameSecret = (a, b) => timingSafeEqual(sha(a), sha(b))

export class SessionStore {
  #sessions = new Map(); #failures = new Map()
  constructor({ ownerToken, clock = Date.now, cfg = {} }) {
    if (typeof ownerToken !== 'string' || !/^[0-9a-f]{64}$/.test(ownerToken)) throw new Error('DASHBOARD.OWNER_TOKEN_REQUIRED')
    Object.assign(this, { clock, cfg: { ...AUTH_DEFAULTS, ...cfg } }); this.token = ownerToken
  }
  /** @returns {{ok:true, sid:string, csrf:string}|{ok:false, code:string, retry_after_ms?:number}} */
  login(presented, source = 'local') {
    const now = this.clock(); const f = this.#failures.get(source) ?? { n: 0, first: now, until: 0 }
    if (f.until > now) return { ok: false, code: 'AUTH.LOCKED_OUT', retry_after_ms: f.until - now }
    if (typeof presented !== 'string' || presented.length > 200 || !sameSecret(presented, this.token)) {
      const fresh = now - f.first > this.cfg.lockoutWindowMs ? { n: 0, first: now, until: 0 } : f; fresh.n += 1
      if (fresh.n >= this.cfg.lockoutAfter) fresh.until = now + this.cfg.lockoutMs
      this.#failures.set(source, fresh); return { ok: false, code: fresh.until ? 'AUTH.LOCKED_OUT' : 'AUTH.BAD_TOKEN' }
    }
    this.#failures.delete(source)
    while (this.#sessions.size >= this.cfg.maxSessions) this.#sessions.delete(this.#sessions.keys().next().value) // bounded: the oldest session is dropped
    const sid = randomBytes(32).toString('hex'); const csrf = randomBytes(32).toString('hex')
    this.#sessions.set(sid, { csrf, created: now, last: now }); return { ok: true, sid, csrf }
  }
  /** @returns {{csrf:string}|null} a live session, refreshing its idle clock; expired sessions are destroyed. */
  get(sid) {
    if (typeof sid !== 'string' || !/^[0-9a-f]{64}$/.test(sid)) return null
    const s = this.#sessions.get(sid); if (!s) return null; const now = this.clock()
    if (now - s.last > this.cfg.idleMs || now - s.created > this.cfg.absoluteMs) { this.#sessions.delete(sid); return null }
    s.last = now; return { csrf: s.csrf }
  }
  checkCsrf(sid, presented) { const s = this.get(sid); return !!s && typeof presented === 'string' && presented.length === 64 && sameSecret(presented, s.csrf) }
  logout(sid) { return this.#sessions.delete(sid) }
  count() { return this.#sessions.size }
}

export function parseCookie(header, name) {
  if (typeof header !== 'string' || header.length > 2048) return null
  for (const part of header.split(';')) { const i = part.indexOf('='); if (i > 0 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim() }
  return null
}
