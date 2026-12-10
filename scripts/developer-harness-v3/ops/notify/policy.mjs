// Developer Harness V3 (D3.8) — who is told what. A DETERMINISTIC table over the durable outbox: (kind, milestone) -> audience, severity, consolidation group. No model, no randomness.
//
// Default = dashboard-only for routine events. The owner is notified for meaningful milestones, genuine owner decisions, exhausted recovery and material incidents. Every milestone documented in
// doc 48 (and every one a controller can enqueue) is listed EXPLICITLY; a test scans the controllers' sources and fails when a milestone is emitted that this table does not know, so a new
// event can never be silently dropped or silently broadcast. An unknown milestone is DASHBOARD-ONLY (visible, never pushed).
import { safeText } from '../redact.mjs'

export const AUDIENCE = Object.freeze({ OWNER: 'owner', DASHBOARD: 'dashboard_only' })
export const SEVERITY = Object.freeze({ INFO: 'info', MILESTONE: 'milestone', ATTENTION: 'attention', INCIDENT: 'incident' })
export const CONSOLIDATE_WINDOW_MS = 30 * 60_000
export const BILLING_GROUP = 'billing-reverification'

const OWNER = AUDIENCE.OWNER; const DASH = AUDIENCE.DASHBOARD
const S = SEVERITY
/** delivery_status milestones (doc 48). [audience, severity, label] */
export const MILESTONES = Object.freeze({
  published: [DASH, S.INFO, 'candidate published'], ci_verified: [DASH, S.INFO, 'CI verified'], staging_verified: [DASH, S.INFO, 'staging verified'], base_updated: [DASH, S.INFO, 'delivery base updated'],
  merge_eligible: [DASH, S.INFO, 'merge eligible (ledger)'], merge_eligibility_withdrawn: [DASH, S.INFO, 'merge eligibility withdrawn'], merge_eligibility_restored: [DASH, S.INFO, 'merge eligibility restored'],
  merged: [OWNER, S.MILESTONE, 'merged'], release_decision: [DASH, S.INFO, 'release decision'], release_planned: [DASH, S.INFO, 'release planned'], release_plan_amended: [DASH, S.INFO, 'release plan amended'],
  release_plan_stalled: [OWNER, S.ATTENTION, 'release plan stalled'], release_merge_order_unknown: [OWNER, S.ATTENTION, 'merge order not verifiable'] /* D3.9 R-54 */, production_effect_unresolved: [OWNER, S.ATTENTION, 'production dispatch unresolved'] /* D3.9 R-49: production stays owned */, release_dispatch_repeatedly_absent: [OWNER, S.ATTENTION, 'production dispatch repeatedly lost'] /* D3.9 R-49 */, release_request_proven_absent: [DASH, S.INFO, 'lost dispatch proven absent, re-issued'] /* D3.9 R-49 */, release_evidence_missing: [OWNER, S.ATTENTION, 'release evidence missing'] /* D3.9 R-47: owner decision; production stays owned */, release_plan_unresolvable: [OWNER, S.ATTENTION, 'release plan unresolvable'], release_requested: [DASH, S.INFO, 'release requested'],
  released: [OWNER, S.MILESTONE, 'released'], production_verified_healthy: [OWNER, S.MILESTONE, 'production verified healthy'], recovery_decision: [DASH, S.INFO, 'recovery decision'],
  rollback_requested: [OWNER, S.INCIDENT, 'rollback requested'], recovered: [OWNER, S.MILESTONE, 'production recovered'], forward_fix_created: [OWNER, S.ATTENTION, 'forward-fix task created'],
  effect_unresolved: [OWNER, S.ATTENTION, 'external effect unresolved'],
  // D3.9-R A7: the trust controls' adverse states are CRITICAL owner events (attention: never suppressed, never discarded): emergency containment engaged, a restored ledger refused by the seal gate, a controller that lost its exclusion
  containment_engaged: [OWNER, S.ATTENTION, 'EMERGENCY containment engaged'], restore_seal_refused: [OWNER, S.ATTENTION, 'restored ledger refused by the seal gate'], exclusion_lost: [OWNER, S.ATTENTION, 'controller exclusion lost (takeover)'],
})

// owner preference (meta `ops:notify_level`): milestones = default; all = every KNOWN event is pushed; minimal = only attention + incident. An unknown event is never pushed at any level.
const LEVELS = Object.freeze({
  milestones: (a) => a,
  all: (a, sev, known) => (known ? OWNER : a),
  minimal: (a, sev) => (a === OWNER && [S.ATTENTION, S.INCIDENT].includes(sev) ? OWNER : DASH),
})
export const NOTIFY_LEVELS = Object.freeze(Object.keys(LEVELS))

/** The suspension GENERATION the engine put in the outbox dedupe key (`suspension:<task>:g<gen>:<epoch>`): an owner resume starts a new generation, whose exhaustion is a NEW event. */
const generationOf = (row) => /:g(\d{1,9}):/.exec(String(row.dedupe_key ?? ''))?.[1] ?? payloadGen(row)
const payloadGen = (row) => (Number.isInteger(row.payload?.suspension_gen) ? String(row.payload.suspension_gen) : 'x')
/** The two LIVE summaries the notification system itself raises (their text is computed at send time from the delivery table). */
export const SUMMARY_JOBS = Object.freeze(['notification_storm_breaker', 'notification_recovery'])
export const isSummaryRow = (row) => row.kind === 'maintenance_alert' && SUMMARY_JOBS.includes(row.payload?.job)
/** ROUTINE = info / milestone (may be suppressed over budget); CRITICAL = attention / incident (never suppressed, never discarded). */
export const isCritical = (severity) => severity === S.ATTENTION || severity === S.INCIDENT

/**
 * @param {{kind:string, task_id?:string|null, payload:object}} row
 * @returns {{audience:string, severity:string, group_key:string|null, label:string, known:boolean}}
 */
export function classify(row, { level = 'milestones' } = {}) {
  const p = row.payload ?? {}; const kind = String(row.kind)
  let audience = DASH; let severity = S.INFO; let group = null; let label = kind; let known = true
  switch (kind) {
    case 'completion': [audience, severity, label] = [OWNER, S.MILESTONE, `completed: ${safeText(p.outcome, 60) || 'ok'}`]; break
    case 'genuine_blocker':
      [audience, severity, label] = [OWNER, S.ATTENTION, 'owner decision required']
      // the controller-wide billing package is ONE item for all AI work: it never splits per task and is re-sent at most once per window
      // C-M1: a blocker is identified by its TASK and its blocker GENERATION (state_revision at the moment it blocked): two tasks, or two generations of one task, are never one message. A payload that carries no
      // generation (legacy) gets a key unique to its outbox row, i.e. it is never absorbed into anything.
      group = p.reason === 'BILLING_REVERIFICATION_REQUIRED' || p.scope?.startsWith?.('all AI work') ? BILLING_GROUP
        : `blocker:${safeText(p.task_id ?? row.task_id, 80)}:${Number.isInteger(p.state_revision) ? p.state_revision : `ob${row.outbox_id ?? 'x'}`}:${safeText(p.reason, 60)}:${(p.codes ?? []).slice(0, 4).map((c) => safeText(c, 60)).join(',')}`; break
    case 'handoff_ready': [audience, severity, label] = [DASH, S.INFO, 'handoff ready']; break
    case 'production_incident': [audience, severity, label] = [OWNER, S.INCIDENT, 'production incident']; group = `incident:${safeText(p.release_id ?? p.task_id, 80)}:${safeText(p.code, 60)}`; break
    case 'technical_suspension':
      // cooling-down suspensions resume by themselves (routine); a TERMINAL one means automatic engineering stopped: that is exhausted recovery
      if (p.disposition === 'terminal') { [audience, severity, label] = [OWNER, S.ATTENTION, 'automatic recovery exhausted']; group = `exhausted:${safeText(p.task_id ?? row.task_id, 80)}:g${generationOf(row)}:e${Number.isInteger(p.epoch) ? p.epoch : 'x'}:${safeText(p.diagnostics?.cause ?? p.diagnostics?.codes?.[0], 60)}` } else label = 'technical suspension (auto-resume)'
      break
    case 'maintenance_alert': [audience, severity, label] = [OWNER, S.ATTENTION, 'maintenance needs attention']; group = `maintenance:${safeText(p.job, 60)}:${Number.isInteger(p.opens) ? p.opens : 0}${p.bucket != null ? `:${safeText(p.bucket, 20)}` : ''}`; break
    case 'owner_decision': [audience, severity, label] = [OWNER, S.INFO, 'owner decision recorded']; break
    case 'delivery_status': {
      const m = MILESTONES[p.milestone]
      if (m) { [audience, severity, label] = m; if (severity === S.INCIDENT || p.milestone === 'effect_unresolved') group = `incident:${safeText(p.release_id ?? p.task_id, 80)}:${p.milestone}` } else { known = false; label = `delivery status: ${safeText(p.milestone, 60) || '?'}` }
      break
    }
    default: known = false
  }
  audience = (LEVELS[level] ?? LEVELS.milestones)(audience, severity, known)
  return { audience, severity, group_key: group, label: safeText(label, 80), known }
}
