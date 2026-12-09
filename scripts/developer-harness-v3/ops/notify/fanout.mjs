// Developer Harness V3 (D3.8) — outbox FAN-OUT: the engine's `notifier` adapter in a D3.8 deployment.
//
// The engine acknowledges an outbox row when `notifier.send(row)` returns true. This notifier does NOT talk to any network: it classifies the event, writes ONE durable delivery row per transport
// (and a `not_applicable` row for dashboard-only events), consolidates repeats, applies the severity-aware storm budgets, and returns. Telegram I/O happens later, in the delivery worker, with its own
// claims and deadlines. So (a) a stalled or failing transport can never block the engine, (b) the outbox is consumed exactly by this one local step, and (c) the dashboard only READS outbox + deliveries:
// it never competes for consumption. The write is idempotent (UNIQUE outbox_id+transport): a re-delivered outbox row (claimed-but-unacked at a crash) cannot create a second delivery.
//
// D3.8 remediation:
//  C-M1  consolidation is by stable ACTIONABLE identity (task + blocker generation, see policy.mjs) and ONLY into a lead that has not been sent yet (pending / claimed / parked). A new event after the lead was sent
//        is a new message. The one deliberate exception is the controller-wide billing package, which may still be absorbed into a sent lead inside its window (it is ONE item for all AI work).
//  C-M2  SEPARATE persisted budgets per severity class (routine = info/milestone, attention, incident), derived from `notification_deliveries` (index notification_deliveries_budget) so they survive a restart.
//        Over budget a ROUTINE row is `suppressed` (the dashboard keeps it); an ATTENTION / INCIDENT row is NEVER suppressed or discarded: it stays `pending` but PACED (next_attempt_at spread over the window), and
//        ONE storm summary per bucket reports the accurate live counts. A routine flood therefore cannot consume the capacity reserved for critical events.
import { enqueueOutbox } from '../../orchestrator/ledger/intents.mjs'
import { CONSOLIDATE_WINDOW_MS, classify, isCritical, isSummaryRow, NOTIFY_LEVELS, BILLING_GROUP } from './policy.mjs'
import { stormKey } from './summary.mjs'

export const FANOUT_DEFAULTS = Object.freeze({ consolidateWindowMs: CONSOLIDATE_WINDOW_MS, stormWindowMs: 10 * 60_000, stormLimit: 12, attentionLimit: 30, incidentLimit: 30, maxPaceMs: 30 * 60_000 })
// consolidation targets: a lead that is still UNSENT (nothing has been put on the wire for it, so its count can still be stated accurately). The billing package is the one exception (see above).
const UNSENT = "('pending','claimed','parked')"
const BILLING_LIVE = "('pending','claimed','sending','sent','ambiguous','parked')"

export const notifyLevel = (L) => { const v = L.meta('ops:notify_level'); return NOTIFY_LEVELS.includes(v) ? v : 'milestones' }
const classOf = (sev) => (sev === 'attention' ? 'attention' : sev === 'incident' ? 'incident' : 'routine')
const SEVS = { routine: "('info','milestone')", attention: "('attention')", incident: "('incident')" }

/** The budget picture for one class RIGHT NOW, derived from the table only (restart-safe): rows of that class created inside the window that were not consolidated away. */
export function budgetUsed(L, klass, now, windowMs) {
  return L.db.prepare(`SELECT COUNT(*) c FROM notification_deliveries WHERE transport='telegram' AND audience='owner' AND severity IN ${SEVS[klass]} AND state NOT IN ('suppressed','not_applicable') AND created_at>?`).get(now - windowMs).c
}

/** @param {{outbox_id:number, kind:string, task_id:string|null, payload:object}} row @returns {{ok:true, duplicate:boolean, state:string, audience?:string}} */
export function fanOut(L, row, cfg = {}) {
  const c = { ...FANOUT_DEFAULTS, ...cfg }
  return L.tx(() => {
    const prior = L.db.prepare("SELECT state, audience FROM notification_deliveries WHERE outbox_id=? AND transport='telegram'").get(row.outbox_id)
    if (prior) return { ok: true, duplicate: true, state: prior.state, audience: prior.audience }
    const now = L.now(); const cls = classify(row, { level: notifyLevel(L) })
    const ins = (state, extra = {}) => L.db.prepare("INSERT INTO notification_deliveries(outbox_id,transport,audience,severity,group_key,group_count,state,next_attempt_at,suppressed_into,last_code,created_at,updated_at) VALUES (?,'telegram',?,?,?,?,?,?,?,?,?,?)")
      .run(row.outbox_id, cls.audience, cls.severity, cls.group_key, 1, state, extra.next ?? now, extra.suppressedInto ?? null, extra.code ?? null, now, now)
    if (cls.audience !== 'owner') { ins('not_applicable'); return { ok: true, duplicate: false, state: 'not_applicable', audience: cls.audience } }
    // consolidation: an identical ACTIONABLE group (same task + blocker generation / incident / exhausted generation / opening count / the billing package) already waiting inside the window -> ONE message, counted
    if (cls.group_key) {
      const live = cls.group_key === BILLING_GROUP ? BILLING_LIVE : UNSENT
      const lead = L.db.prepare(`SELECT delivery_id, state FROM notification_deliveries WHERE transport='telegram' AND group_key=? AND state IN ${live} AND suppressed_into IS NULL AND created_at>? ORDER BY delivery_id LIMIT 1`).get(cls.group_key, now - c.consolidateWindowMs)
      if (lead) { ins('suppressed', { suppressedInto: lead.delivery_id }); L.db.prepare('UPDATE notification_deliveries SET group_count=group_count+1, updated_at=? WHERE delivery_id=?').run(now, lead.delivery_id); return { ok: true, duplicate: false, state: 'suppressed', audience: 'owner', consolidated_into: lead.delivery_id } }
    }
    // storm budgets: the notification system's own summaries are exempt (they are what reports the storm)
    if (!isSummaryRow(row)) {
      const klass = classOf(cls.severity); const limit = klass === 'routine' ? c.stormLimit : klass === 'attention' ? c.attentionLimit : c.incidentLimit
      const used = budgetUsed(L, klass, now, c.stormWindowMs)
      if (used >= limit) {
        const bucket = Math.floor(now / c.stormWindowMs); const bump = (what) => { const k = stormKey(bucket, what, cls.severity); L.setMeta(k, Number(L.meta(k) ?? 0) + 1) }
        let state; let result
        if (!isCritical(cls.severity)) { ins('suppressed', { code: 'STORM_SUPPRESSED' }); bump('sup'); state = 'suppressed'; result = { ok: true, duplicate: false, state, audience: 'owner', storm: true } }
        else { // NEVER discarded: delivered, but spread over the window (bounded), so a flood cannot become an unbounded burst
          const step = Math.max(1000, Math.floor(c.stormWindowMs / Math.max(1, limit))); const delay = Math.min(c.maxPaceMs, (used - limit + 1) * step)
          ins('pending', { next: now + delay, code: 'STORM_PACED' }); bump('paced'); state = 'pending'; result = { ok: true, duplicate: false, state, audience: 'owner', storm: true, paced_ms: delay } }
        raiseStormSummary(L, c, bucket)
        return result
      }
    }
    ins('pending'); return { ok: true, duplicate: false, state: 'pending', audience: 'owner' }
  })
}

/** ONE storm summary per bucket (deduplicated by key). It is an ordinary outbox row: the engine's pump fans it out like any other event (it is exempt from the budgets), so nothing here waits on a network. */
function raiseStormSummary(L, c, bucket) {
  enqueueOutbox(L, { taskId: null, kind: 'maintenance_alert', dedupeKey: `storm:${bucket}`, payload: { job: 'notification_storm_breaker', code: 'EVENT_STORM', state: 'suppressing', opens: c.stormLimit, bucket, window_ms: c.stormWindowMs, simulated: true } })
}

/**
 * A LOCAL, network-free owner alert about the controller's own channels (a `maintenance_alert` outbox row + its delivery row, in ONE transaction, idempotent by `key`). Used for conditions the owner must learn
 * about even though no task is involved (e.g. the Telegram command channel is dead). It is an ordinary durable notice: if the send path is unavailable too it parks / becomes `undeliverable` and stays
 * visible through /notices, /health and the dashboard — never silently lost.
 * @returns {number} the outbox id
 */
export function raiseAlert(L, key, payload) {
  return L.tx(() => {
    enqueueOutbox(L, { taskId: null, kind: 'maintenance_alert', dedupeKey: key, payload: { opens: 1, simulated: true, ...payload } })
    const r = L.db.prepare('SELECT * FROM outbox WHERE dedupe_key=?').get(key); fanOut(L, { ...r, payload: JSON.parse(r.payload_json) })
    return r.outbox_id
  })
}

/** The engine adapter. `send` returns true ONLY after the delivery row is durable (that is the acknowledgement the outbox needs); any failure returns false and the outbox retries. */
export function createFanoutNotifier(L, cfg = {}) {
  return { kind: 'fanout', async send(row) { try { return fanOut(L, row, cfg).ok === true } catch { return false } } }
}
