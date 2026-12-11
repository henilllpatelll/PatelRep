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
// Alerts are BOUNDED: ONE per incident per class (the first time a class is reached in the incident), then at most one reminder per `reminderMs` counted from the LAST alert actually enqueued; a monotonic per-incident
// sequence in the dedupe key makes a replay idempotent and a key is never reused by a different alert (CI-3 / F-2: a return to an already-reported class neither re-alerts nor restarts the reminder clock — alternating
// classes used to refresh `alerted_at` on a duplicate key the outbox then rejected, starving every reminder). This module never sends anything by itself:
// it decides WHETHER an alert is due and returns its key / payload. With `{ raise }` (the bot passes the durable outbox + fan-out enqueue) the enqueue and the bookkeeping commit in ONE transaction: bookkeeping advances only
// when the enqueue committed (ENQUEUED, not delivered: delivery, parking and undeliverable marking belong to the outbox / fan-out like any other notice), and a failed enqueue leaves the alert DUE for the next poll.
// Without `raise` (decision-only, e.g. a ledger stub) the caller enqueues and the bookkeeping is advanced as before.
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
const blank = () => ({ state: 'healthy', since: null, last_ok_at: null, last_failure_at: null, last_code: null, consecutive_failures: 0, first_failure_at: null, incident: null, alerted_at: null, alerted_state: null, alerted_classes: [], alerts: 0, quiet_since: null, reopens: 0, key_ns: null }) // alerted_at = when the LAST alert was ENQUEUED; alerts = how many were enqueued in this incident (monotonic); alerted_classes = classes already reported in it (<= 3); key_ns = alert-key namespace (D3.9 H3)

// D3.9 H3 — LEGACY RECORD UPGRADE. A record written before 17ea801e has no `alerted_classes` array; its incident's alerts were keyed `<incident>:<state>:0` on a class change and `<incident>:<state>:<alerts+1>` for reminders,
// so the current monotonic sequence (`alerts + 1`) can land on a key the OLD code already put in the outbox. The outbox then (correctly) dedupes the new alert, but the bookkeeping advances with it and one reminder is lost
// for a whole `reminderMs`. An OPEN incident read from a legacy record (an upgrade in place, or a ledger restored from a pre-upgrade backup — both are the same bytes) is therefore moved, deterministically and once, into
// the dedicated key namespace UPGRADE_NS: every later key of THAT incident is `<incident>:u1:<state>:<seq>`, which no legacy key can equal (`u1` is not a state). The reminder clock (`alerted_at`) and the class the owner
// was demonstrably told about (`alerted_state`) are kept; classes the legacy record did not list may be announced once more (a possible duplicate notice, never a missing one). No outbox read is needed, so the
// decision-only mode behaves identically, and the enqueue + bookkeeping transaction is unchanged. A record written by the current code keeps `key_ns: null` and its keys are byte-identical to before.
const UPGRADE_NS = 'u1'
const parse = (s) => { try { const v = JSON.parse(s); if (!v || typeof v !== 'object') return blank(); const r = { ...blank(), ...v }; const legacy = !Array.isArray(v.alerted_classes); r.alerted_classes = !legacy ? v.alerted_classes.filter((c) => PROBLEM.includes(c)).slice(0, PROBLEM.length) : (PROBLEM.includes(r.alerted_state) ? [r.alerted_state] : []); r.key_ns = v.key_ns === UPGRADE_NS || (legacy && r.incident !== null) ? UPGRADE_NS : null; return r } catch { return blank() } }
const nsPart = (r) => (r.key_ns ? `${r.key_ns}:` : '')
/** Read-only (safe on a read-only handle). `backoff_until` is the PERSISTED poll back-off (what the loop will really wait), not a recomputed value. */
export function readInbound(L, now) {
  const r = parse(L.meta(KEY)); let bo = null; try { bo = JSON.parse(L.meta('tg:poll_backoff') ?? 'null') } catch { bo = null }
  const recovering = r.state === 'healthy' && r.incident !== null && r.quiet_since !== null
  return { ...r, recovering, backoff_until: Number.isFinite(bo?.next_at) ? bo.next_at : null, as_of: now, class_note: NOTE[recovering ? 'recovering' : r.state] ?? null }
}
const save = (L, r) => L.setMeta(KEY, JSON.stringify(r))

/** Persist `next`; when an alert is due, enqueue it. With `raise` the enqueue and the bookkeeping (`advance`) are ONE transaction; a failed enqueue rolls both back, `fallback` is saved instead and the alert stays due. */
function commit(L, next, advance, alert, raise, fallback = next) {
  if (!alert) { save(L, next); return { alert: null, alerted: false, alert_error: null } }
  if (typeof raise !== 'function') { save(L, { ...next, ...advance }); return { alert, alerted: false, alert_error: null } } // decision-only: the caller enqueues
  const both = () => { raise(alert.key, alert.payload); save(L, { ...next, ...advance }) }
  try { if (typeof L.tx === 'function') L.tx(both); else both() } catch { if (fallback) save(L, fallback); return { alert: null, alerted: false, alert_error: 'INBOUND.ALERT_ENQUEUE_FAILED' } }
  return { alert, alerted: true, alert_error: null }
}

const NONE = Object.freeze({ recovered: false, alert: null, alerted: false, alert_error: null })
/** A poll succeeded. @returns {{recovered:boolean, alert:object|null, alerted?:boolean, alert_error?:string|null}} an alert only when the owner had been told about the failure (one recovery notice, deduplicated by incident). */
export function noteInboundOk(L, now, cfg = INBOUND_DEFAULTS, { raise } = {}) {
  const r = parse(L.meta(KEY)); if (r.state === 'healthy' && r.consecutive_failures === 0 && r.incident === null) return NONE // nothing is written on a healthy poll (no write per poll; the last poll outcome is the transport observation)
  const told = r.alerted_at !== null; const incident = r.incident
  if (!told) { save(L, { ...blank(), last_ok_at: now, since: now }); return NONE } // a blip nobody was told about leaves no incident behind
  // the owner WAS told: this is the start (or continuation) of a quiet period, not yet the end of the incident (G-4)
  if (r.quiet_since === null) { save(L, { ...r, state: 'healthy', since: now, last_ok_at: now, consecutive_failures: 0, first_failure_at: null, quiet_since: now }); return NONE }
  if (now - r.quiet_since < cfg.recoveryQuietMs) return NONE // still inside the quiet period: no write per poll, no alert
  const alert = { key: `telegram_inbound:${incident}:recovered`, payload: { job: 'telegram_inbound', code: 'INBOUND_POLLING_RECOVERED', state: 'recovered', bucket: `i${incident}r`, reopens: r.reopens } }
  // the incident closes only together with its recovery notice: a failed enqueue leaves the record untouched (still quiet) so the next healthy poll retries
  const c = commit(L, { ...blank(), last_ok_at: now, since: now }, {}, alert, raise, null)
  return { recovered: c.alert_error === null, alert: c.alert, alerted: c.alerted, alert_error: c.alert_error }
}

/**
 * A poll failed. @param {{code:string, kind?:string}} f  @returns {{state:string, alert:{key:string,payload:object}|null, alerted:boolean, alert_error:string|null}}
 * `alert` is non-null only when one is DUE: the first time each problem class is reached in an incident, and once per `reminderMs` (from the last alert enqueued) afterwards. `alerted` = it was enqueued (with `raise`).
 */
export function noteInboundFailure(L, f, now, cfg = INBOUND_DEFAULTS, { raise } = {}) {
  const r = parse(L.meta(KEY)); const code = String(f.code ?? 'UNKNOWN').slice(0, 40)
  const first = r.first_failure_at ?? now; const failures = r.consecutive_failures + 1
  const state = code === 'HTTP.401' ? 'auth_failed' : code === 'HTTP.409' ? 'conflict' : (failures >= cfg.failAfter || now - first >= cfg.failAfterMs) ? 'failing' : 'degraded'
  const reopened = r.incident !== null && r.quiet_since !== null // a failure inside a quiet period reopens THE SAME incident (G-4)
  const next = { ...r, state, since: r.state === state ? r.since ?? now : now, last_failure_at: now, last_code: code, consecutive_failures: failures, first_failure_at: first, incident: r.incident ?? first, quiet_since: null, reopens: r.reopens + (reopened ? 1 : 0) }
  let alert = null; let advance = {}
  if (PROBLEM.includes(state)) {
    const newClass = !r.alerted_classes.includes(state); const due = r.alerted_at === null || newClass || now - r.alerted_at >= cfg.reminderMs
    if (due) { const seq = r.alerts + 1 // monotonic per incident: the key is unique to THIS alert and is reused only by a retry of the same one
      alert = { key: `telegram_inbound:${next.incident}:${nsPart(next)}${state}:${seq}`, payload: { job: 'telegram_inbound', code: `INBOUND_${state.toUpperCase()}`, state, bucket: `i${next.incident}${next.key_ns ? 'u' : ''}${state[0]}${seq}`, last_code: code, ...(next.reopens > 0 ? { reopens: next.reopens } : {}) } }
      advance = { alerted_at: now, alerted_state: state, alerted_classes: newClass ? [...r.alerted_classes, state] : r.alerted_classes, alerts: seq } }
  }
  const c = commit(L, next, advance, alert, raise)
  return { state, alert: c.alert, alerted: c.alerted, alert_error: c.alert_error }
}
