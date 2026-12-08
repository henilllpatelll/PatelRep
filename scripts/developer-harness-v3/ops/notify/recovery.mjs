// Developer Harness V3 (D3.8 remediation, C-H1) — the RECOVERY half of the delivery worker: parking while the transport is down, bounded severity-ordered un-parking afterwards, and the ONE consolidated
// recovery summary. Pure ledger functions (the caller owns the clock and all I/O); everything happens in one transaction per step so a crash leaves either the old or the new state.
//
//  parked        the transport is down / unauthorized / misconfigured: the row waits WITHOUT consuming attempts (attempts reset, first_failure_at kept) for a health probe.
//  recovery      after the first confirmed send following an outage the transport is healthy and `summary_due`. Then, in bounded batches (`unparkBatch` per tick) and most-important-first:
//                  - attention / incident rows are re-sent INDIVIDUALLY (paced by the batch bound and the rate limiter, never dropped);
//                  - info / milestone rows older than `staleRoutineMs` are FOLDED into the summary (state `suppressed`, suppressed_into = the summary; the dashboard keeps them); younger ones are re-sent normally;
//                  - ambiguous rows whose resend budget is spent ("possibly delivered earlier") and `undeliverable` rows are LISTED in the summary (state kept, so they stay visible as undelivered / unconfirmed).
//                The summary is an ordinary outbox row (kind maintenance_alert, job notification_recovery) whose text is computed LIVE at send time (summary.mjs).
import { enqueueOutbox } from '../../orchestrator/ledger/intents.mjs'
import { fanOut } from './fanout.mjs'
import { isCritical } from './policy.mjs'
import { clearSummaryDue } from './health.mjs'

const RANK = "CASE d.severity WHEN 'incident' THEN 0 WHEN 'attention' THEN 1 WHEN 'milestone' THEN 2 ELSE 3 END"
const NOT_SUMMARY = "NOT (o.kind='maintenance_alert' AND json_extract(o.payload_json,'$.job')='notification_recovery')"

/** Everything not yet on the wire becomes `parked` (also rows that arrive DURING an outage): no attempt is consumed, the original first-failure time is kept. */
export function parkPending(L, now) {
  return L.db.prepare("UPDATE notification_deliveries SET state='parked', parked_at=?, attempts=0, first_failure_at=COALESCE(first_failure_at, ?), claimed_at=NULL, claim_expires_at=NULL, send_started_at=NULL, surfaced_in=NULL, updated_at=? WHERE transport='telegram' AND state IN ('pending','claimed')").run(now, now, now).changes
}

function raiseSummary(L, key, payload) {
  enqueueOutbox(L, { taskId: null, kind: 'maintenance_alert', dedupeKey: key, payload: { job: 'notification_recovery', state: 'summary', opens: 1, simulated: true, ...payload } })
  const r = L.db.prepare('SELECT * FROM outbox WHERE dedupe_key=?').get(key)
  fanOut(L, { ...r, payload: JSON.parse(r.payload_json) }) // local, network-free, idempotent
  return L.db.prepare("SELECT delivery_id FROM notification_deliveries WHERE outbox_id=? AND transport='telegram'").get(r.outbox_id)?.delivery_id ?? null
}
// a row whose summary was itself lost (final-ambiguous / undeliverable / failed) is NOT covered: it is surfaced again by the next summary
const lostSummary = (cfg) => `d.surfaced_in IN (SELECT s.delivery_id FROM notification_deliveries s WHERE s.state IN ('undeliverable','failed') OR (s.state='ambiguous' AND s.ambiguous_resends>=${Math.max(0, Number(cfg.maxAmbiguousResends) | 0)}))`
const finalAmbiguous = (cfg) => `d.state='ambiguous' AND d.ambiguous_resends>=${Math.max(0, Number(cfg.maxAmbiguousResends) | 0)} AND (d.surfaced_in IS NULL OR ${lostSummary(cfg)})`

/** Half-open trial: exactly ONE row becomes eligible (the most important, oldest) so a single real send decides whether the transport is healthy. */
export function unparkTrial(L, now) {
  return L.tx(() => {
    if (L.db.prepare("SELECT COUNT(*) c FROM notification_deliveries WHERE transport='telegram' AND state IN ('pending','claimed','sending') AND next_attempt_at<=?").get(now).c > 0) return 0
    return L.db.prepare(`UPDATE notification_deliveries SET state='pending', attempts=0, next_attempt_at=?, updated_at=? WHERE delivery_id=(SELECT d.delivery_id FROM notification_deliveries d WHERE d.transport='telegram' AND d.state='parked' ORDER BY ${RANK}, d.created_at, d.delivery_id LIMIT 1)`).run(now, now).changes
  })
}

/** One recovery step on a usable (healthy / degraded) transport. @returns {{unparked:number, folded:number, summary:number|null}} */
export function recoverStep(L, cfg, h, now) {
  return L.tx(() => {
    const out = { unparked: 0, folded: 0, summary: null }
    if (h.summary_due === 1) {
      const parked = L.db.prepare("SELECT delivery_id, severity, created_at FROM notification_deliveries WHERE transport='telegram' AND state='parked'").all()
      const stale = parked.filter((p) => !isCritical(p.severity) && p.created_at < now - cfg.staleRoutineMs); const crit = parked.filter((p) => isCritical(p.severity))
      const amb = L.db.prepare(`SELECT d.delivery_id FROM notification_deliveries d JOIN outbox o ON o.outbox_id=d.outbox_id WHERE d.transport='telegram' AND ${finalAmbiguous(cfg)} AND ${NOT_SUMMARY}`).all()
      const und = L.db.prepare(`SELECT d.delivery_id FROM notification_deliveries d WHERE d.transport='telegram' AND d.state='undeliverable' AND (d.surfaced_in IS NULL OR ${lostSummary(cfg)})`).all()
      if (stale.length || crit.length || amb.length || und.length) {
        const id = raiseSummary(L, `notification_recovery:${h.recovered_at ?? now}`, { code: 'TRANSPORT_RECOVERED', bucket: h.recovered_at ?? now, outage_started_at: h.outage_started_at ?? null, recovered_at: h.recovered_at ?? now })
        if (id !== null) {
          const mark = L.db.prepare('UPDATE notification_deliveries SET surfaced_in=?, updated_at=? WHERE delivery_id=?'); const fold = L.db.prepare("UPDATE notification_deliveries SET state='suppressed', suppressed_into=?, surfaced_in=?, last_code='RECOVERY_FOLDED', updated_at=? WHERE delivery_id=? AND state='parked'")
          for (const p of stale) { fold.run(id, id, now, p.delivery_id); out.folded += 1 }
          for (const p of [...crit, ...amb, ...und]) mark.run(id, now, p.delivery_id)
          out.summary = id
        }
      }
      clearSummaryDue(L, now)
    }
    // bounded, most-important-first un-parking: never more rows in flight than one batch (the worker's own rate limiter bounds the wire)
    const inflight = L.db.prepare("SELECT COUNT(*) c FROM notification_deliveries WHERE transport='telegram' AND state IN ('pending','claimed','sending') AND next_attempt_at<=?").get(now).c
    const slots = Math.max(0, cfg.unparkBatch - inflight)
    if (slots > 0) out.unparked = L.db.prepare(`UPDATE notification_deliveries SET state='pending', attempts=0, next_attempt_at=?, updated_at=? WHERE delivery_id IN (SELECT d.delivery_id FROM notification_deliveries d WHERE d.transport='telegram' AND d.state='parked' ORDER BY ${RANK}, d.created_at, d.delivery_id LIMIT ?)`).run(now, now, slots).changes
    return out
  })
}

/** A critical notice whose resend budget is spent stays `ambiguous` ("possibly delivered") — but it must not stay silent forever when no outage ever happened: after a hold, ONE summary per hour lists them. */
export function surfaceUnconfirmed(L, cfg, now) {
  return L.tx(() => {
    const rows = L.db.prepare(`SELECT d.delivery_id, d.updated_at FROM notification_deliveries d JOIN outbox o ON o.outbox_id=d.outbox_id WHERE d.transport='telegram' AND d.severity IN ('attention','incident') AND ${finalAmbiguous(cfg)} AND ${NOT_SUMMARY}`).all()
    if (!rows.length || !rows.some((r) => r.updated_at <= now - cfg.ambiguousSurfaceAfterMs)) return null // the oldest one has waited long enough: then ALL unconfirmed critical rows are listed together
    const bucket = Math.floor(now / 3600_000); const key = `notification_recovery:unconfirmed:${bucket}`
    if (L.db.prepare('SELECT 1 FROM outbox WHERE dedupe_key=?').get(key)) return null // one per hour: the rest wait for the next bucket
    const id = raiseSummary(L, key, { code: 'UNCONFIRMED_DELIVERY', bucket: `u${bucket}`, outage_started_at: null, recovered_at: now })
    if (id === null) return null
    for (const r of rows) L.db.prepare('UPDATE notification_deliveries SET surfaced_in=?, updated_at=? WHERE delivery_id=?').run(id, now, r.delivery_id)
    return id
  })
}
