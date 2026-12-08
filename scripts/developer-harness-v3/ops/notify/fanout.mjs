// Developer Harness V3 (D3.8) — outbox FAN-OUT: the engine's `notifier` adapter in a D3.8 deployment.
//
// The engine acknowledges an outbox row when `notifier.send(row)` returns true. This notifier does NOT talk to any network: it classifies the event, writes ONE durable delivery row per transport
// (and a `not_applicable` row for dashboard-only events), consolidates repeats, applies the storm breaker, and returns. Telegram I/O happens later, in the delivery worker, with its own claims and
// deadlines. So (a) a stalled or failing transport can never block the engine, (b) the outbox is consumed exactly by this one local step, and (c) the dashboard only READS outbox + deliveries:
// it never competes for consumption. The write is idempotent (UNIQUE outbox_id+transport): a re-delivered outbox row (claimed-but-unacked at a crash) cannot create a second delivery.
import { enqueueOutbox } from '../../orchestrator/ledger/intents.mjs'
import { CONSOLIDATE_WINDOW_MS, classify, NOTIFY_LEVELS } from './policy.mjs'

export const FANOUT_DEFAULTS = Object.freeze({ consolidateWindowMs: CONSOLIDATE_WINDOW_MS, stormWindowMs: 10 * 60_000, stormLimit: 12 })
const LIVE_GROUP_STATES = "('pending','claimed','sending','sent','ambiguous')"

export const notifyLevel = (L) => { const v = L.meta('ops:notify_level'); return NOTIFY_LEVELS.includes(v) ? v : 'milestones' }

/** @param {{outbox_id:number, kind:string, task_id:string|null, payload:object}} row @returns {{ok:true, duplicate:boolean, state:string, audience?:string}} */
export function fanOut(L, row, cfg = {}) {
  const c = { ...FANOUT_DEFAULTS, ...cfg }
  return L.tx(() => {
    const prior = L.db.prepare("SELECT state, audience FROM notification_deliveries WHERE outbox_id=? AND transport='telegram'").get(row.outbox_id)
    if (prior) return { ok: true, duplicate: true, state: prior.state, audience: prior.audience }
    const now = L.now(); const cls = classify(row, { level: notifyLevel(L) })
    const ins = (state, extra = {}) => L.db.prepare("INSERT INTO notification_deliveries(outbox_id,transport,audience,severity,group_key,group_count,state,next_attempt_at,suppressed_into,created_at,updated_at) VALUES (?,'telegram',?,?,?,?,?,?,?,?,?)")
      .run(row.outbox_id, cls.audience, cls.severity, cls.group_key, 1, state, now, extra.suppressedInto ?? null, now, now)
    if (cls.audience !== 'owner') { ins('not_applicable'); return { ok: true, duplicate: false, state: 'not_applicable', audience: cls.audience } }
    // consolidation: an identical group (same blocker / incident / exhausted cause / the billing package) already told the owner (or is about to) inside the window -> ONE message, counted
    if (cls.group_key) {
      const lead = L.db.prepare(`SELECT delivery_id, state FROM notification_deliveries WHERE transport='telegram' AND group_key=? AND state IN ${LIVE_GROUP_STATES} AND suppressed_into IS NULL AND created_at>? ORDER BY delivery_id LIMIT 1`).get(cls.group_key, now - c.consolidateWindowMs)
      if (lead) { const r = ins('suppressed', { suppressedInto: lead.delivery_id }); void r; L.db.prepare('UPDATE notification_deliveries SET group_count=group_count+1, updated_at=? WHERE delivery_id=?').run(now, lead.delivery_id); return { ok: true, duplicate: false, state: 'suppressed', audience: 'owner', consolidated_into: lead.delivery_id } }
    }
    // storm breaker: more than stormLimit owner messages inside the window means something upstream is looping; the rest are SUPPRESSED (still on the dashboard) and ONE summary alert is raised
    const exempt = row.kind === 'maintenance_alert' && row.payload?.job === 'notification_storm_breaker'
    if (!exempt) {
      const recent = L.db.prepare("SELECT COUNT(*) c FROM notification_deliveries WHERE transport='telegram' AND audience='owner' AND state NOT IN ('suppressed','not_applicable','failed') AND created_at>?").get(now - c.stormWindowMs).c
      if (recent >= c.stormLimit) {
        ins('suppressed')
        const bucket = Math.floor(now / c.stormWindowMs)
        enqueueOutbox(L, { taskId: null, kind: 'maintenance_alert', dedupeKey: `storm:${bucket}`, payload: { job: 'notification_storm_breaker', code: 'EVENT_STORM', state: 'suppressing', opens: c.stormLimit, simulated: true } })
        return { ok: true, duplicate: false, state: 'suppressed', audience: 'owner', storm: true }
      }
    }
    ins('pending'); return { ok: true, duplicate: false, state: 'pending', audience: 'owner' }
  })
}

/** The engine adapter. `send` returns true ONLY after the delivery row is durable (that is the acknowledgement the outbox needs); any failure returns false and the outbox retries. */
export function createFanoutNotifier(L, cfg = {}) {
  return { kind: 'fanout', async send(row) { try { return fanOut(L, row, cfg).ok === true } catch { return false } } }
}
