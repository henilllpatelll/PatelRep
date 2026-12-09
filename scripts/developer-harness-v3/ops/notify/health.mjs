// Developer Harness V3 (D3.8 remediation, C-H1) — DURABLE transport health for the Telegram delivery worker. One row in `transport_health` (schema V7); outage start, probe schedule, rate-limit pause and the
// pending recovery summary all survive a restart (the old in-meta pause flags said neither WHY nor since when).
//
//   healthy ──transient fail──> degraded ──(maxAttempts consecutive | outage window)──> down ──probe ok (getMe)──> half_open ──first confirmed send──> healthy (+ summary_due)
//   any ──HTTP 401──> auth_failed   ──probe (1 h, getMe) ok──> half_open        any ──HTTP 403/404──> config_rejected ──probe (1 h) ok──> half_open (ONE real send decides)
//   any ──HTTP 429──> rate_limited until retry_after (NOT an attempt, never a failure)
//
// Pure ledger functions: no I/O, no clock of their own (the caller passes `now` from the ledger clock). The projection reads the same row through a read-only handle (`readHealth` never writes).
export const HEALTH_DEFAULTS = Object.freeze({ probeBaseMs: 60_000, probeCapMs: 15 * 60_000, authProbeMs: 3600_000, outageWindowMs: 20 * 60_000 })
export const DOWNISH = Object.freeze(['down', 'auth_failed', 'config_rejected'])
const T = 'telegram'

const blank = (now = 0) => ({ transport: T, state: 'healthy', since: now, last_ok_at: null, last_failure_at: null, last_code: null, consecutive_failures: 0, outage_started_at: null, paused_until: null, next_probe_at: null, probe_attempts: 0, recovered_at: null, summary_due: 0, updated_at: now })

/** Read-only: the persisted row, or the default healthy record when none exists yet. Never writes (safe on a read-only ledger handle). */
export const readHealth = (L) => L.db.prepare('SELECT * FROM transport_health WHERE transport=?').get(T) ?? blank(0)

function patch(L, f, now) {
  L.db.prepare('INSERT OR IGNORE INTO transport_health(transport,state,since,updated_at) VALUES (?,?,?,?)').run(T, 'healthy', now, now)
  const cols = Object.keys(f); L.db.prepare(`UPDATE transport_health SET ${[...cols.map((c) => `${c}=?`), 'updated_at=?'].join(',')} WHERE transport=?`).run(...cols.map((c) => f[c]), now, T)
}
const setState = (cur, next, now) => (cur.state === next ? {} : { state: next, since: now })
export const probeBackoff = (attempts, cfg = HEALTH_DEFAULTS, jitter = 0) => Math.round(Math.min(cfg.probeCapMs, cfg.probeBaseMs * 2 ** Math.max(0, attempts)) * (1 + jitter))

/** Can a normal send go out NOW? (half_open admits the single trial send; a pause — 429 / transient back-off — holds everything.) */
export const usable = (h, now) => !DOWNISH.includes(h.state) && !(Number.isFinite(h.paused_until) && h.paused_until > now)

/** A confirmed delivery. After a declared outage (down / auth_failed / config_rejected / half_open) this is RECOVERY: healthy again and a recovery summary is due. */
export function noteSuccess(L, now) {
  const h = readHealth(L); const outage = DOWNISH.includes(h.state) || h.state === 'half_open'
  // the outage start is KEPT after a declared outage (the recovery summary states it); `clearSummaryDue` removes it once the summary has been raised
  patch(L, { state: 'healthy', since: h.state === 'healthy' ? h.since : now, last_ok_at: now, last_code: null, consecutive_failures: 0, paused_until: null, next_probe_at: null, probe_attempts: 0, ...(outage ? { recovered_at: now, summary_due: 1 } : { outage_started_at: null }) }, now)
  return { recovered: outage }
}
/** A transient failure (connect failure, timeout, 5xx, unparseable reply). Declares the transport DOWN after `maxAttempts` consecutive failures or once the outage window has elapsed; a failed half-open trial goes straight back to down with a longer probe interval. */
export function noteTransient(L, code, now, { maxAttempts, pauseMs, jitter = 0, cfg = HEALTH_DEFAULTS }) {
  const h = readHealth(L); const failures = h.consecutive_failures + 1; const started = h.state === 'healthy' ? now : h.outage_started_at ?? now
  const trial = h.state === 'half_open'; const down = trial || failures >= maxAttempts || now - started >= cfg.outageWindowMs || DOWNISH.includes(h.state)
  if (down) { const attempts = trial || DOWNISH.includes(h.state) ? h.probe_attempts + 1 : 0
    patch(L, { ...setState(h, 'down', now), consecutive_failures: failures, last_failure_at: now, last_code: code, outage_started_at: started, paused_until: null, probe_attempts: attempts, next_probe_at: now + probeBackoff(attempts, cfg, jitter) }, now) }
  // degraded: the next send is the next probe while work is waiting; with NOTHING left to send (every row ambiguous / parked) a getMe probe is scheduled so the outage is still detected and recovery still happens
  else patch(L, { ...setState(h, 'degraded', now), consecutive_failures: failures, last_failure_at: now, last_code: code, outage_started_at: started, paused_until: now + pauseMs, next_probe_at: now + probeBackoff(Math.max(0, failures - 1), cfg, jitter) }, now)
  return { down, failures }
}
/** HTTP 429: the request was definitely NOT processed. It is a PAUSE until retry_after, never a failure and never an attempt. */
export function noteRateLimit(L, now, waitMs) {
  const h = readHealth(L)
  patch(L, { ...(['healthy', 'degraded', 'rate_limited'].includes(h.state) ? setState(h, 'rate_limited', now) : {}), paused_until: Math.max(waitMs + now, h.paused_until ?? 0), last_failure_at: now, last_code: 'HTTP.429' }, now)
}
/** 401 -> auth_failed; 403 / 404 (or any other configuration rejection) -> config_rejected. Both probe at a LOW, flat frequency (default 1 h). */
export function noteConfig(L, state, code, now, { cfg = HEALTH_DEFAULTS, jitter = 0 } = {}) {
  const h = readHealth(L); const trial = h.state === 'half_open'
  patch(L, { ...setState(h, state, now), last_failure_at: now, last_code: code, outage_started_at: h.outage_started_at ?? now, paused_until: null, probe_attempts: trial || DOWNISH.includes(h.state) ? h.probe_attempts + 1 : 0, next_probe_at: now + Math.round(cfg.authProbeMs * (1 + jitter)) }, now)
}
/** The result of a bounded getMe probe. ok -> half_open (batch of 1); a transient failure keeps the class and lengthens the schedule. */
export function noteProbe(L, kind, code, now, { cfg = HEALTH_DEFAULTS, jitter = 0, waitMs = 0 } = {}) {
  const h = readHealth(L)
  if (kind === 'ok') { patch(L, { ...setState(h, 'half_open', now), next_probe_at: null, paused_until: null, last_code: null, consecutive_failures: 0 }, now); return }
  if (kind === 'rate_limited') { patch(L, { paused_until: now + waitMs, next_probe_at: now + waitMs, last_code: 'HTTP.429' }, now); return }
  if (kind === 'auth') { noteConfig(L, 'auth_failed', code, now, { cfg, jitter }); return }
  if (kind === 'config') { noteConfig(L, 'config_rejected', code, now, { cfg, jitter }); return }
  const attempts = h.probe_attempts + 1 // transient: stay in the same class; auth / config keep their flat low-frequency schedule, an ordinary outage backs off to the cap
  patch(L, { last_failure_at: now, last_code: code, probe_attempts: attempts, next_probe_at: now + (h.state === 'down' ? probeBackoff(attempts, cfg, jitter) : Math.round(cfg.authProbeMs * (1 + jitter))) }, now)
}
/** A restart while a half-open trial may have been in flight: it is not known whether that send went out, so the transport goes back to `down` and is re-probed at once (bounded: one getMe, then one send). */
export function recoverHealthOnStart(L, now) {
  const h = readHealth(L); if (h.state !== 'half_open') return { half_open_reset: false }
  patch(L, { state: 'down', since: now, next_probe_at: now, probe_attempts: 0 }, now); return { half_open_reset: true }
}
/** The recovery summary has been decided: clear the flag (and the outage start, unless a NEW outage has begun in the meantime). */
export const clearSummaryDue = (L, now) => patch(L, { summary_due: 0, ...(readHealth(L).state === 'healthy' ? { outage_started_at: null } : {}) }, now)
