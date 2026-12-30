// Developer Harness V3 (D3.8 remediation, C-H1 / C-M2) — the two LIVE summary messages the notification system raises about itself:
//   notification_recovery        raised once per recovered outage (and for unconfirmed critical sends): what was held back, what may have been delivered earlier, what still needs the owner
//   notification_storm_breaker   raised once per storm bucket: how many routine notices were suppressed and how many critical ones were only delayed
// Their text is NOT stored: it is computed from `notification_deliveries` at SEND time (so a count is never stale), from fixed vocabulary + safeText'd identifiers. Nothing here is credential-shaped, and the
// delivery worker still runs the redaction guard over the final text.
import { activationLabel } from '../../orchestrator/milestone-state.mjs'
import { safeText } from '../redact.mjs'
import { classify, isCritical } from './policy.mjs'

const MAX = 3500
const OUTSTANDING = ['parked', 'pending', 'claimed', 'sending', 'ambiguous', 'undeliverable', 'failed']
const iso = (ms) => (Number.isFinite(ms) ? new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z') : '?')
export const age = (ms) => { const m = Math.max(0, Math.floor(ms / 60_000)); return m < 60 ? `${m}m` : m < 2880 ? `${Math.floor(m / 60)}h ${m % 60}m` : `${Math.floor(m / 1440)}d ${Math.floor((m % 1440) / 60)}h` }
const parse = (s) => { try { return JSON.parse(s) } catch { return {} } }
/** How the owner should read each state (explicit uncertainty labels; never "delivered" for something that is only possibly delivered). */
export const DISPOSITION = Object.freeze({ parked: 'waiting for Telegram; will be re-sent', pending: 'queued; being re-sent', claimed: 'queued; being re-sent', sending: 'sending now', ambiguous: 'possibly delivered earlier (delivery unconfirmed)',
  undeliverable: 'NOT delivered (rejected by Telegram); see /notices or the dashboard', failed: 'NOT delivered; see /notices or the dashboard', sent: 'delivered', suppressed: 'on the dashboard only', not_applicable: 'dashboard only' })
const by = (rows, f) => { const m = {}; for (const r of rows) { const k = f(r); m[k] = (m[k] ?? 0) + 1 } return m }
const fmtCounts = (m) => Object.entries(m).filter(([, n]) => n > 0).map(([k, n]) => `${k} ${n}`).join(', ') || 'none'

/** @param {object} L ledger @param {{delivery_id:number,outbox_id:number,payload:object}} r the summary's own delivery row joined with its outbox row @param {number} now */
export function recoverySummaryText(L, r, now, label = activationLabel()) {
  const p = r.payload ?? {}
  const members = L.db.prepare('SELECT d.delivery_id, d.severity, d.state, d.created_at, o.kind, o.task_id, o.outbox_id, o.payload_json FROM notification_deliveries d JOIN outbox o ON o.outbox_id=d.outbox_id WHERE d.surfaced_in=? ORDER BY d.created_at, d.delivery_id').all(r.delivery_id)
  const out = members.filter((m) => OUTSTANDING.includes(m.state)); const crit = out.filter((m) => isCritical(m.severity)); const critAll = members.filter((m) => isCritical(m.severity) && m.state !== 'suppressed')
  const folded = members.filter((m) => m.state === 'suppressed').length; const delivered = members.filter((m) => m.state === 'sent').length
  const lines = ['PatelRep engineering — maintenance needs attention', `[${label}]`, 'job: notification_recovery']
  lines.push(Number.isFinite(p.outage_started_at) ? `Telegram delivery recovered after an outage (${iso(p.outage_started_at)} to ${iso(p.recovered_at)}, ${age(p.recovered_at - p.outage_started_at)}).` : p.code === 'UNCONFIRMED_DELIVERY_REMINDER' ? 'Reminder: some important notices are still not confirmed as delivered.' : 'Some important notices could not be confirmed as delivered.')
  lines.push(`undelivered or unconfirmed critical notices: ${crit.length} (${fmtCounts(by(crit, (m) => m.severity))}; ${fmtCounts(by(crit, (m) => m.state))})`)
  const notDel = out.filter((m) => ['undeliverable', 'failed'].includes(m.state)).length; if (notDel) lines.push(`NOT delivered to you (Telegram rejected them): ${notDel} — list them with /notices; the dashboard has the same list`)
  const amb = out.filter((m) => m.state === 'ambiguous').length; if (amb) lines.push(`possibly delivered earlier (unconfirmed, may be duplicates): ${amb}`)
  if (folded) lines.push(`routine notices folded into this message (still on the dashboard): ${folded}`)
  if (delivered) lines.push(`already re-sent individually since: ${delivered}`)
  const top = critAll.slice(0, 10) // oldest first; the CURRENT state of each is shown (re-sent individually since = delivered)
  if (top.length) { lines.push(`oldest critical items covered by this notice (${top.length} of ${critAll.length}):`)
    for (const m of top) { const row = { kind: m.kind, task_id: m.task_id, payload: parse(m.payload_json) }; lines.push(`- #ev${m.outbox_id}${m.task_id ? ` task ${safeText(m.task_id, 60)}` : ''} — ${classify(row).label} — ${age(now - m.created_at)} old — ${DISPOSITION[m.state] ?? m.state}`) } }
  if (critAll.length > top.length) lines.push(`(+${critAll.length - top.length} more: see the dashboard)`)
  lines.push('Open the dashboard for the exact state of every item; nothing was merged, released or approved because of this message.', `#ev${r.outbox_id}`)
  const t = lines.join('\n'); return t.length > MAX ? `${t.slice(0, MAX - 1)}…` : t
}

/** The storm summary: accurate, live counts by severity for ITS bucket: routine notices suppressed (the dashboard keeps them) and critical notices PACED (still delivered, never dropped). The per-bucket counters are written by
 *  the fan-out in the SAME transaction as the delivery row (so they cannot drift and they survive a restart); "still waiting" is read live from the table. */
export const stormKey = (bucket, what, sev) => `storm:${bucket}:${what}:${sev}`
export function stormSummaryText(L, r, now, label = activationLabel()) {
  const p = r.payload ?? {}; const w = Number.isFinite(p.window_ms) ? p.window_ms : 600_000; const bucket = Number.isFinite(p.bucket) ? p.bucket : Math.floor(now / w); const start = bucket * w
  const n = (what, sev) => Number(L.meta(stormKey(bucket, what, sev)) ?? 0)
  const waiting = (sev) => L.db.prepare("SELECT COUNT(*) c FROM notification_deliveries WHERE transport='telegram' AND audience='owner' AND severity=? AND created_at>=? AND created_at<? AND state IN ('pending','claimed','sending','parked') AND next_attempt_at>created_at").get(sev, start, start + w).c
  const sup = { info: n('sup', 'info'), milestone: n('sup', 'milestone') }; const paced = { attention: n('paced', 'attention'), incident: n('paced', 'incident') }
  const lines = ['PatelRep engineering — maintenance needs attention', `[${label}]`, 'job: notification_storm_breaker', `code: ${safeText(p.code, 40) || 'EVENT_STORM'}`, `window: ${iso(start)} to ${iso(start + w)}`,
    `routine notices suppressed (kept on the dashboard, not pushed): ${sup.info + sup.milestone} (${fmtCounts(sup)})`,
    `critical notices over their budget were PACED, not dropped: ${paced.attention + paced.incident} (${fmtCounts(paced)}); still waiting to be sent: attention ${waiting('attention')}, incident ${waiting('incident')}`,
    'Something upstream is emitting events in a loop; the dashboard shows every event.', `#ev${r.outbox_id}`]
  const t = lines.join('\n'); return t.length > MAX ? `${t.slice(0, MAX - 1)}…` : t
}
