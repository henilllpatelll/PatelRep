// Developer Harness V3 (D3.8 final remediation, NF-5 / NF-10) — DURABLE health of the INBOUND half of the Telegram transport (getUpdates long polling), kept apart from the OUTBOUND half (`transport_health`,
// ops/notify/health.mjs). A healthy send path must never conceal a dead command channel: the owner can receive messages and still be unable to answer any of them (revoked token, a second consumer, a webhook).
//
//   healthy ──transient failure──> degraded ──(failAfter consecutive | failAfterMs)──> failing
//   any ──HTTP 401──> auth_failed         any ──HTTP 409──> conflict          any ──ok──> healthy (+ ONE recovery notice if the owner was alerted)
//
// 409 is REPORTED, not diagnosed: Telegram answers 409 when another getUpdates consumer or an active webhook conflicts, but the controller cannot tell which (or whether something else is wrong), so the record carries
// the observed code and a SAFE classification ("conflict") with a neutral note, never a presumed root cause.
//
// The record is one JSON value in `meta` (key tg:inbound_health) so it survives a restart without a schema change, is read through the read-only projection handle, and is rewritten only by the bot's poll loop.
// Alerts are BOUNDED: one per incident per class (a change of class is a new alert), then at most one reminder per `reminderMs`; a dedupe key makes a replay idempotent. This module never sends anything by itself:
// it decides WHETHER an alert is due and returns its key / payload; the bot enqueues it through the existing durable outbox + fan-out (which parks / marks it undeliverable like any other notice when the send path is down too).
// FLAPPING (G-4). A connection that fails, recovers, fails again is ONE persisted INCIDENT, not one conflict alert plus one recovery alert per cycle. A success after an alerted failure does not end the incident: it starts a
// QUIET PERIOD (`quiet_since`), the record reports `healthy`, and the incident (identity, which class the owner was told about, when, how many times it reopened) is kept. A failure inside the quiet period reopens THE SAME
// incident (reopens + 1) and, being the same class the owner already knows, raises no alert until the next reminder; only a quiet period of `recoveryQuietMs` without any failure closes the incident, and then (and only then,
// and only if the owner had been told) ONE recovery notice is raised. `recoveryQuietMs` = 2 h: longer than the longest back-off the poller applies (a conflict waits 30 min) and than any single failure-detection window
// (15 min), so a pause between failures cannot be mistaken for a repair; a genuinely repaired channel is still reported the same day, and /health shows `recovering` meanwhile. Still IMMEDIATE: the first alert of an
// incident, and a CHANGE OF CLASS inside it (401 / 409 / sustained failure are different actionable problems), and a new incident after a full quiet period. Reminders stay at most one per `reminderMs` and state the reopen count.
export const INBOUND_DEFAULTS = Object.freeze({ failAfter: 3, failAfterMs: 15 * 60_000, reminderMs: 24 * 3600_000, authBackoffMs: 6 * 3600_000, conflictBackoffMs: 30 * 60_000, recoveryQuietMs: 2 * 3600_000 })
const KEY = 'tg:inbound_health'
const PROBLEM = Object.freeze(['failing', 'auth_failed', 'conflict'])
const NOTE = Object.freeze({
  auth_failed: 'Telegram rejected the bot token (401) for command polling. Commands cannot be received until the token is valid again. Sends will also fail while the token is invalid.',
  conflict: 'Telegram reported a conflict (409) on command polling. This is commonly another getUpdates consumer or an active webhook, but the cause was not determined here. Commands cannot be received meanwhile.',
  failing: 'Command polling has been failing for an extended period; commands cannot be received meanwhile. Sending notices may still work.',
  degraded: 'Command polling is failing intermittently; it is retried with a capped back-off.',
  recovering: 'Command polling works again; the incident closes after a quiet period without failures (a failure meanwhile reopens the same incident).',
})
const blank = () => ({ state: 'healthy', since: null, last_ok_at: null, last_failure_at: null, last_code: null, consecutive_failures: 0, first_failure_at: null, incident: null, alerted_at: null, alerted_state: null, alerts: 0, quiet_since: null, reopens: 0 })

const parse = (s) => { try { const v = JSON.parse(s); return v && typeof v === 'object' ? { ...blank(), ...v } : blank() } catch { return blank() } }
/** Read-only (safe on a read-only handle). `backoff_until` is the PERSISTED poll back-off (what the loop will really wait), not a recomputed value. */
export function readInbound(L, now) {
  const r = parse(L.meta(KEY)); let bo = null; try { bo = JSON.parse(L.meta('tg:poll_backoff') ?? 'null') } catch { bo = null }
  const recovering = r.state === 'healthy' && r.incident !== null && r.quiet_since !== null
  return { ...r, recovering, backoff_until: Number.isFinite(bo?.next_at) ? bo.next_at : null, as_of: now, class_note: NOTE[recovering ? 'recovering' : r.state] ?? null }
}
const save = (L, r) => L.setMeta(KEY, JSON.stringify(r))

/** A poll succeeded. @returns {{recovered:boolean, alert:object|null}} an alert only when the owner had been told about the failure (one recovery notice, deduplicated by incident). */
export function noteInboundOk(L, now, cfg = INBOUND_DEFAULTS) {
  const r = parse(L.meta(KEY)); if (r.state === 'healthy' && r.consecutive_failures === 0 && r.incident === null) return { recovered: false, alert: null } // nothing is written on a healthy poll (no write per poll; the last poll outcome is the transport observation)
  const told = r.alerted_at !== null; const incident = r.incident
  if (!told) { save(L, { ...blank(), last_ok_at: now, since: now }); return { recovered: false, alert: null } } // a blip nobody was told about leaves no incident behind
  // the owner WAS told: this is the start (or continuation) of a quiet period, not yet the end of the incident (G-4)
  if (r.quiet_since === null) { save(L, { ...r, state: 'healthy', since: now, last_ok_at: now, consecutive_failures: 0, first_failure_at: null, quiet_since: now }); return { recovered: false, alert: null } }
  if (now - r.quiet_since < cfg.recoveryQuietMs) return { recovered: false, alert: null } // still inside the quiet period: no write per poll, no alert
  save(L, { ...blank(), last_ok_at: now, since: now })
  return { recovered: true, alert: { key: `telegram_inbound:${incident}:recovered`, payload: { job: 'telegram_inbound', code: 'INBOUND_POLLING_RECOVERED', state: 'recovered', bucket: `i${incident}r`, reopens: r.reopens } } }
}

/**
 * A poll failed. @param {{code:string, kind?:string}} f  @returns {{state:string, alert:{key:string,payload:object}|null}}
 * `alert` is non-null only when one is DUE: the first time a problem state is reached in an incident, when the class changes, and once per `reminderMs` afterwards.
 */
export function noteInboundFailure(L, f, now, cfg = INBOUND_DEFAULTS) {
  const r = parse(L.meta(KEY)); const code = String(f.code ?? 'UNKNOWN').slice(0, 40)
  const first = r.first_failure_at ?? now; const failures = r.consecutive_failures + 1
  const state = code === 'HTTP.401' ? 'auth_failed' : code === 'HTTP.409' ? 'conflict' : (failures >= cfg.failAfter || now - first >= cfg.failAfterMs) ? 'failing' : 'degraded'
  const reopened = r.incident !== null && r.quiet_since !== null // a failure inside a quiet period reopens THE SAME incident (G-4)
  const next = { ...r, state, since: r.state === state ? r.since ?? now : now, last_failure_at: now, last_code: code, consecutive_failures: failures, first_failure_at: first, incident: r.incident ?? first, quiet_since: null, reopens: r.reopens + (reopened ? 1 : 0) }
  let alert = null
  if (PROBLEM.includes(state)) {
    const classChanged = r.alerted_state !== state; const due = r.alerted_at === null || classChanged || now - r.alerted_at >= cfg.reminderMs
    if (due) { const n = classChanged ? 0 : r.alerts; alert = { key: `telegram_inbound:${next.incident}:${state}:${classChanged ? 0 : n + 1}`, payload: { job: 'telegram_inbound', code: `INBOUND_${state.toUpperCase()}`, state, bucket: `i${next.incident}${state[0]}${classChanged ? 0 : n + 1}`, last_code: code, ...(next.reopens > 0 ? { reopens: next.reopens } : {}) } }
      next.alerted_at = now; next.alerted_state = state; next.alerts = classChanged ? 1 : r.alerts + 1 }
  }
  save(L, next)
  return { state, alert }
}
