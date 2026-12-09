// Developer Harness V3 (D3.8) — dashboard authentication: an owner token, server-side sessions, per-session CSRF tokens, BOUNDED failed-attempt accounting (no lockout).
//
// The dashboard listens on loopback only, but loopback is NOT trusted by itself: other local software (browsers, Docker containers, WSL, any local process) can reach it. So every request needs a
// session, every session needs the owner token (256-bit random, shown once to the owner at start, compared in constant time), and every mutation needs the session's CSRF token. Sessions are random
// 256-bit ids kept ONLY in memory: a restart logs everyone out (a ledger restore can never resurrect a session).
//
// Why there is NO lockout (C-L3 / S-L3): the first design locked ONE global bucket after N failures, which let any local process keep the legitimate owner out forever by sending bad logins. The
// token is 256 bits of randomness, so online guessing is infeasible at any rate this server can serve; a lockout therefore protects nothing and only creates a denial of service. Instead:
//   * the CORRECT token is ALWAYS accepted, whatever happened before (no state consulted before the comparison can refuse it);
//   * a failed attempt does constant, bounded work (length cap, one SHA-256 pair, one constant-time compare) and changes NO state that can affect a later attempt, except two fixed-size counters;
//   * the counters are fixed-size (two numbers and a timestamp): nothing grows with attacker input, nothing is keyed by an attacker-chosen identifier (no per-source map to flood or to poison);
//   * the server (server.mjs) bounds connections and in-flight requests, and audits failures only in aggregate, rate-limited.
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'

export const AUTH_DEFAULTS = Object.freeze({ idleMs: 30 * 60_000, absoluteMs: 8 * 3600_000, maxSessions: 8, failureWindowMs: 60_000 })
const sha = (s) => createHash('sha256').update(String(s), 'utf8').digest()
export const newToken = () => randomBytes(32).toString('hex')
/** Constant-time equality of two secrets of any length (both are hashed first, so the length is not leaked either). */
export const sameSecret = (a, b) => timingSafeEqual(sha(a), sha(b))
const MAX_PRESENTED = 200

export class SessionStore {
  #sessions = new Map(); #failTotal = 0; #failWindow = 0; #windowStart = 0
  constructor({ ownerToken, clock = Date.now, cfg = {} }) {
    if (typeof ownerToken !== 'string' || !/^[0-9a-f]{64}$/.test(ownerToken)) throw new Error('DASHBOARD.OWNER_TOKEN_REQUIRED')
    Object.assign(this, { clock, cfg: { ...AUTH_DEFAULTS, ...cfg } }); this.token = ownerToken
  }
  /** @returns {{ok:true, sid:string, csrf:string}|{ok:false, code:'AUTH.BAD_TOKEN'}} one uniform failure: never a "locked out", never a hint. */
  login(presented) {
    const now = this.clock()
    if (typeof presented !== 'string' || presented.length > MAX_PRESENTED || !sameSecret(presented, this.token)) {
      this.#failTotal += 1; if (now - this.#windowStart > this.cfg.failureWindowMs) { this.#windowStart = now; this.#failWindow = 0 } this.#failWindow += 1
      return { ok: false, code: 'AUTH.BAD_TOKEN' }
    }
    while (this.#sessions.size >= this.cfg.maxSessions) this.#sessions.delete(this.#sessions.keys().next().value) // bounded: the oldest session is dropped
    const sid = randomBytes(32).toString('hex'); const csrf = randomBytes(32).toString('hex')
    this.#sessions.set(sid, { csrf, created: now, last: now }); return { ok: true, sid, csrf }
  }
  /** Fixed-size accounting only (observability; it never gates a login). */
  stats() { return { failed_total: this.#failTotal, failed_in_window: this.#failWindow, sessions: this.#sessions.size } }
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
