// Developer Harness V3 (D3.8 remediation, S-M4) — FIXED-CARDINALITY counters for transport input that did NOT come from the authenticated owner.
//
// SECURITY EVIDENCE vs TRANSPORT DIAGNOSTICS. Security evidence (an authenticated owner's update, an owner decision, an accepted action) is durable, per-item and never deleted: that is `inbound_updates`
// for the owner id, `owner_challenges`, `evidence`, `ops_audit`. What an unauthenticated stranger sends is NOT evidence of anything the owner did; it is disposable DIAGNOSTICS whose only job is to answer
// "is something hammering the bot, how hard and since when". Diagnostics must not grow with attacker input, so they live here: counters whose KEYS come from a closed vocabulary (a reject code from a
// fixed list, one of 64 keyed sender buckets, one of 168 hour-of-week slots, one total), upserted in ONE transaction per poll batch, capped at 512 rows by a database trigger (schema V7) whatever this
// code does. No raw sender id, no update id, no text is stored; the aggregated audit row names counts only.
import { createHmac } from 'node:crypto'
import { audit } from '../audit.mjs'

/** The closed reject-code vocabulary. Anything else is recorded as OTHER, so a code can never become an attacker-controlled counter key. */
export const REJECT_CODES = Object.freeze(['UNAUTHORIZED_USER', 'BOT_SENDER', 'NOT_OWNER_PRIVATE_CHAT', 'UNSUPPORTED_UPDATE_TYPE', 'MALFORMED_UPDATE', 'REPLAYED_STALE_UPDATE_ID', 'BAD_CALLBACK', 'FORWARDED_OR_RELAYED', 'NOT_A_TEXT_COMMAND', 'REJECTED_UPDATE_CAP', 'UPDATE_ID_CONTENT_MISMATCH', 'OTHER'])
export const SENDER_BUCKETS = 64
export const HOURS_PER_WEEK = 168
export const AUDIT_STATE_KEY = 'tg:unauth_audit_state' // the ONE fixed meta key behind the aggregated audit row (never per sender)
const HOUR_MS = 3_600_000

export const slotForCode = (c) => (REJECT_CODES.includes(c) ? c : 'OTHER')
/** Keyed hash of the sender id into one of 64 buckets: the raw id is never stored and a sender cannot choose its bucket without the controller's secret. */
export const senderBucket = (secret, id) => createHmac('sha256', String(secret)).update(`sb1|${Number.isSafeInteger(id) ? id : 'none'}`).digest().readUInt32BE(0) % SENDER_BUCKETS

/** In-memory aggregate for one poll batch (bounded by the vocabulary, not by the number of updates). */
export class RejectedTally {
  total = 0; codes = new Map(); buckets = new Map(); maxUpdateId = null
  add(code, bucket, updateId = null, n = 1) {
    const c = slotForCode(code); this.total += n; this.codes.set(c, (this.codes.get(c) ?? 0) + n)
    if (bucket != null) this.buckets.set(bucket, (this.buckets.get(bucket) ?? 0) + n)
    if (Number.isSafeInteger(updateId) && (this.maxUpdateId === null || updateId > this.maxUpdateId)) this.maxUpdateId = updateId
  }
  get empty() { return this.total === 0 && this.maxUpdateId === null }
  reset() { this.total = 0; this.codes.clear(); this.buckets.clear(); this.maxUpdateId = null }
}

function bump(L, kind, slot, n, now, windowStart = 0) {
  // UPDATE first, INSERT only for a slot never seen: the bounded-table trigger fires on INSERT only, so existing counters keep working even if a raw writer filled the table
  const upd = kind === 'hour_of_week'
    ? L.db.prepare("UPDATE rejected_input_counters SET n = CASE WHEN window_start = ? THEN n + ? ELSE ? END, window_start = ?, last_at = ? WHERE transport='telegram' AND kind=? AND slot=?").run(windowStart, n, n, windowStart, now, kind, slot)
    : L.db.prepare("UPDATE rejected_input_counters SET n = n + ?, last_at = ? WHERE transport='telegram' AND kind=? AND slot=?").run(n, now, kind, slot)
  if (upd.changes === 0) L.db.prepare("INSERT INTO rejected_input_counters(transport,kind,slot,n,window_start,first_at,last_at) VALUES ('telegram',?,?,?,?,?,?)").run(kind, slot, n, windowStart, now, now)
}

/**
 * Persist one batch's tally in ONE transaction, together with whatever `within` does (the offset advance), so counters and the offset move atomically. At most one aggregated ops_audit row per
 * `auditEveryMs` (global; state in ONE meta key). Throws only if the transaction fails (the caller treats diagnostics as disposable and still advances).
 */
export function flushRejected(L, tally, { now = L.now(), auditEveryMs = 60_000, within = null } = {}) {
  L.tx(() => {
    if (tally.total > 0) {
      const hourIndex = Math.floor(now / HOUR_MS)
      for (const [code, n] of tally.codes) bump(L, 'code', code, n, now)
      for (const [b, n] of tally.buckets) bump(L, 'sender_bucket', String(b), n, now)
      bump(L, 'hour_of_week', String(hourIndex % HOURS_PER_WEEK), tally.total, now, hourIndex)
      bump(L, 'total', 'all', tally.total, now)
      let st = null; try { st = JSON.parse(L.meta(AUDIT_STATE_KEY) ?? 'null') } catch { st = null }
      const acc = { ...(st && typeof st.acc === 'object' && st.acc ? st.acc : {}) }; for (const [code, n] of tally.codes) acc[code] = (Number(acc[code]) || 0) + n
      const last = Number.isSafeInteger(st?.last_at) ? st.last_at : null
      if (last === null || now - last >= auditEveryMs) {
        const sorted = Object.entries(acc).sort((a, b) => b[1] - a[1]); const top = Object.fromEntries(sorted.slice(0, 8)); const rest = sorted.slice(8).reduce((s, [, n]) => s + n, 0); if (rest) top.OTHER = (top.OTHER ?? 0) + rest
        audit(L, { channel: 'telegram', actor: 'transport', action: 'unauthorized_input_summary', outcome: 'denied', code: 'UNAUTHORIZED_INPUT_AGGREGATE', detail: { updates: sorted.reduce((s, [, n]) => s + n, 0), since: last, codes: top } })
        L.setMeta(AUDIT_STATE_KEY, JSON.stringify({ last_at: now, acc: {} }))
      } else L.setMeta(AUDIT_STATE_KEY, JSON.stringify({ last_at: last, acc }))
    }
    within?.()
  })
}

/**
 * Read helper for the projection / dashboard (works on a read-only handle). @returns {{total:number, by_code:object, hour_of_week:number[], active_sender_buckets:number, first_at:number|null, last_at:number|null, rows:number}}
 * `hour_of_week` is dense (168 numbers) and counts only slots whose window is still within the last 168 hours.
 */
export function rejectedInputSummary(L, { now = (typeof L.now === 'function' ? L.now() : Date.now()) } = {}) {
  const rows = L.db.prepare("SELECT kind, slot, n, window_start, first_at, last_at FROM rejected_input_counters WHERE transport='telegram'").all()
  const out = { total: 0, by_code: {}, hour_of_week: new Array(HOURS_PER_WEEK).fill(0), active_sender_buckets: 0, first_at: null, last_at: null, rows: rows.length }
  const nowHour = Math.floor(now / HOUR_MS)
  for (const r of rows) {
    if (r.kind === 'total') { out.total = r.n; out.first_at = r.first_at; out.last_at = r.last_at } else if (r.kind === 'code') out.by_code[r.slot] = r.n
    else if (r.kind === 'sender_bucket') { if (r.n > 0) out.active_sender_buckets += 1 } else if (r.kind === 'hour_of_week') { const i = Number(r.slot); if (Number.isInteger(i) && i >= 0 && i < HOURS_PER_WEEK && nowHour - r.window_start < HOURS_PER_WEEK) out.hour_of_week[i] = r.n }
  }
  return out
}
