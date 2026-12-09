// Developer Harness V3 (D3.8) — delivery / release / production projection. Derived from persisted ledger rows ONLY (milestones, signed-package records, remote observations, merge receipts,
// releases). It never calls a remote, never calls the merge or release controller, and never says "you may merge": eligibility here is the ledger's last verified answer, labelled with its age,
// and the merge controller re-observes the remote at dispatch regardless.
import { deliveryEligibility, packageOf, withdrawalOf, basisOf, PACKAGE_TTL_MS } from '../../orchestrator/delivery/eligibility.mjs'
import { fact, DEFAULTS } from './core.mjs'
import { safeId, safeText } from '../redact.mjs'

const parse = (s, d = null) => { try { return JSON.parse(s) } catch { return d } }

export function milestonesOf(L, task) {
  return L.db.prepare('SELECT milestone, candidate_sha, base_sha, reached_at, invalidated_at FROM delivery_milestones WHERE task_id=? ORDER BY reached_at, milestone').all(task.task_id)
    .map((m) => ({ milestone: m.milestone, candidate_sha: m.candidate_sha, reached_at: m.reached_at, invalidated_at: m.invalidated_at,
      // a milestone is CURRENT only for the task's present head and while not invalidated; anything else is history and is labelled so
      status: m.invalidated_at !== null ? 'invalidated' : m.candidate_sha !== task.head_sha ? 'superseded_candidate' : 'current' }))
}

export function mergeReceiptOf(L, taskId) {
  const r = L.db.prepare('SELECT pr_number, candidate_sha, base_sha, merge_commit_sha, method, independent_actor, receipt_digest, observed_at FROM merge_receipts WHERE task_id=? ORDER BY observed_at DESC LIMIT 1').get(taskId)
  return r ? { pr_number: r.pr_number, candidate_sha: r.candidate_sha, base_sha: r.base_sha, merge_commit_sha: r.merge_commit_sha, method: r.method, independent_actor: r.independent_actor === 1, receipt_digest: r.receipt_digest, observed_at: r.observed_at } : null
}

export function releaseOfTask(L, taskId) {
  const decisions = L.db.prepare('SELECT merge_commit_sha, decision, decided_at FROM release_decisions WHERE task_id=? ORDER BY decided_at').all(taskId).map((d) => ({ merge_commit_sha: d.merge_commit_sha, decision: d.decision, decided_at: d.decided_at }))
  const releases = L.db.prepare('SELECT r.release_id, r.kind, r.state, r.target_sha, r.version, r.updated_at FROM release_tasks rt JOIN releases r ON r.release_id=rt.release_id WHERE rt.task_id=? ORDER BY r.created_at').all(taskId)
    .map((r) => ({ release_id: r.release_id, kind: r.kind, state: r.state, target_sha: r.target_sha, version: r.version, updated_at: r.updated_at }))
  return { decisions, releases }
}

/**
 * What the ledger actually KNOWS about production for one release (C-L1). A recovered release is NOT a healthy release: recovery restored the previous runtime, it did not verify the change. Distinct,
 * never conflated: released_verified_healthy | released_unverified (stabilizing) | not_yet_released | incident_detected | recovery_requested | recovered_rolled_back | forward_fix_pending | unknown_unverified.
 */
export const RELEASE_HEALTH = Object.freeze({ verified_healthy: 'released_verified_healthy', released: 'released_unverified', stabilizing: 'released_unverified', planned: 'not_yet_released', requested: 'not_yet_released', refused: 'not_yet_released',
  unhealthy: 'incident_detected', recovery_required: 'incident_detected', recovering: 'recovery_requested', recovered: 'recovered_rolled_back', failed: 'unknown_unverified', suspended: 'unknown_unverified' })
export function releaseHealthOf(L, release) {
  let h = RELEASE_HEALTH[release.state] ?? 'unknown_unverified'
  if (h === 'recovered_rolled_back') { // a corrective forward-fix task that was derived for this release means the change is still owed: not merely "rolled back"
    const fix = L.db.prepare("SELECT 1 FROM outbox WHERE kind='delivery_status' AND json_extract(payload_json,'$.milestone')='forward_fix_created' AND json_extract(payload_json,'$.release_id')=? LIMIT 1").get(release.release_id)
    if (fix) h = 'forward_fix_pending'
  }
  return h
}

/** The ONE honest sentence about completion: independently verified means a recorded merge receipt AND (a no-release decision OR a release verified healthy); plan progress is never that. */
export function completionOf(L, task) {
  const merged = !!mergeReceiptOf(L, task.task_id); const { decisions, releases } = releaseOfTask(L, task.task_id)
  const noRelease = decisions.some((d) => d.decision === 'no_release_required'); const healthy = releases.some((r) => r.state === 'verified_healthy'); const recovered = releases.some((r) => r.state === 'recovered') // INTENTIONAL (C-L1): a recovered (rolled-back) release is never 'verified healthy'
  const verified = task.state === 'completed' && merged && (noRelease || healthy)
  return { independently_verified: verified, state: task.state, merge_receipt: merged, no_release_decision: noRelease, release_verified_healthy: healthy, release_recovered_not_verified: recovered && !healthy, release_health: releases.map((r) => ({ release_id: safeId(r.release_id), health: RELEASE_HEALTH[r.state] ?? 'unknown_unverified' })),
    basis: verified ? (healthy ? 'merge receipt + release verified healthy' : 'merge receipt + recorded no-release decision') : task.state === 'completed' ? 'state says completed but the ledger holds no matching verified outcome' : 'not complete' }
}

export function deliveryOf(L, task, { policy = null, now, cfg = {} } = {}) {
  const d = L.delivery(task.task_id); const head = task.head_sha
  const obs = L.db.prepare('SELECT subject, state, observed_at, remote_version FROM remote_observations WHERE task_id=? ORDER BY observed_at DESC, rowid DESC LIMIT 1').get(task.task_id)
  const pkg = head ? packageOf(L, task.task_id, head) : null
  const wd = head ? withdrawalOf(L, task.task_id) : null
  let elig = null
  if (policy && head) { try { elig = deliveryEligibility(L, policy, task.task_id) } catch { elig = { eligible: false, problems: ['PROJECTION.ELIGIBILITY_UNAVAILABLE'] } } }
  const diagnostics = L.db.prepare('SELECT source, classification, fingerprint, job, recorded_at FROM delivery_diagnostics WHERE task_id=? ORDER BY recorded_at DESC LIMIT 5').all(task.task_id).map((x) => ({ source: x.source, classification: x.classification, job: safeText(x.job, 80), fingerprint: safeText(x.fingerprint, 80), recorded_at: x.recorded_at })) // fingerprint only; never a log
  const ci = head ? basisOf(L, task.task_id, 'ci') : null; const st = head ? basisOf(L, task.task_id, 'staging') : null
  const unresolved = L.db.prepare("SELECT intent_id, action, status, updated_at FROM action_intents WHERE task_id=? AND status IN ('uncertain','dispatched') ORDER BY created_at").all(task.task_id)
    .map((i) => ({ intent_id: safeId(i.intent_id), action: i.action, status: i.status, since: i.updated_at, retained: !!L.meta(`unresolved_effect:${i.intent_id}`), retry: 'NEVER until trusted reconciliation proves absence' }))
  const verifiedAt = pkg?.package?.verified_at ?? null
  return {
    exists: !!d, branch: d ? safeId(d.branch) : null, pr_number: d?.pr_number ?? null, base: d ? { sha: d.base_sha, generation: d.generation } : null,
    milestones: milestonesOf(L, task),
    ci_basis: fact(ci, { asOf: ci ? milestonesOf(L, task).find((m) => m.milestone === 'ci_verified' && m.status === 'current')?.reached_at ?? null : null, freshUntil: null, now, basis: 'identity of the CI results the approvals rest on (a stored identity, not a live read)' }),
    staging_basis: fact(st, { asOf: st ? milestonesOf(L, task).find((m) => m.milestone === 'staging_verified' && m.status === 'current')?.reached_at ?? null : null, freshUntil: null, now, basis: 'identity of the staging result the approvals rest on' }),
    last_remote_observation: obs ? fact({ subject: safeText(obs.subject, 120), state: obs.state, remote_version: safeText(obs.remote_version, 80) }, { asOf: obs.observed_at, freshUntil: obs.observed_at + (cfg.remoteFreshMs ?? DEFAULTS.remoteFreshMs), now, basis: 'authenticated remote observation recorded by the controller' }) : fact(null, { now }),
    package: pkg ? { digest: pkg.package_digest ?? null, verified_at: verifiedAt, expires_at: Number.isFinite(verifiedAt) ? verifiedAt + PACKAGE_TTL_MS : null, valid_now: Number.isFinite(verifiedAt) ? verifiedAt + PACKAGE_TTL_MS > now : false } : null,
    withdrawal: wd ? { scope: wd.scope, cause: safeText(wd.cause, 80), at: wd.at } : null,
    merge_eligibility: !policy ? { status: 'unknown', note: 'no policy loaded: eligibility cannot be derived' } : !elig ? { status: 'not_eligible', problems: ['NO_CANDIDATE_YET'], as_of: now, requires_live_reobservation: true }
      : { status: elig.eligible ? 'eligible_per_ledger' : 'not_eligible', problems: elig.problems.slice(0, 12).map((p) => safeText(p, 100)), as_of: now, requires_live_reobservation: true,
        caveat: 'Derived from the durable ledger alone. It is NOT permission: the merge controller re-observes the remote and re-evaluates authority at dispatch.' },
    merge_receipt: mergeReceiptOf(L, task.task_id),
    release: releaseOfTask(L, task.task_id),
    unresolved_effects: unresolved, diagnostics,
  }
}

const outcomeOf = (L, id) => Object.fromEntries(Object.entries(parse(L.db.prepare('SELECT outcome_json FROM releases WHERE release_id=?').get(id)?.outcome_json, {}) ?? {}).slice(0, 12).map(([k, v]) => [safeText(k, 60), v !== null && typeof v === 'object' ? '[object]' : safeText(v, 120)]))

export function releasesView(L, { limit = 25 } = {}) {
  const rows = L.db.prepare('SELECT release_id, kind, state, target_sha, version, anchor_task_id, plan_digest, created_at, updated_at, run_id FROM releases ORDER BY created_at DESC, release_id LIMIT ?').all(limit)
  return rows.map((r) => ({ release_id: safeId(r.release_id), kind: r.kind, state: r.state, target_sha: r.target_sha, version: r.version, anchor_task_id: safeId(r.anchor_task_id), plan_digest: r.plan_digest, run_id: r.run_id, created_at: r.created_at, updated_at: r.updated_at,
    tasks: L.db.prepare('SELECT task_id FROM release_tasks WHERE release_id=? ORDER BY task_id LIMIT 50').all(r.release_id).map((t) => safeId(t.task_id)),
    recoveries: L.db.prepare('SELECT strategy, attempt, state, failure_class FROM production_recoveries WHERE release_id=? ORDER BY created_at LIMIT 20').all(r.release_id).map((x) => ({ strategy: x.strategy, attempt: x.attempt, state: x.state, failure_class: safeText(x.failure_class, 60) })),
    // `healthy` is ONLY a release the controller verified healthy; `health` says what is actually known (a recovered release is rolled back, not verified)
    verification: { healthy: r.state === 'verified_healthy', health: releaseHealthOf(L, r), state: r.state, outcome: outcomeOf(L, r.release_id) } }))
}

// ---------------------------------------------------------------------------------------------------- notification delivery state (D3.8 remediation, C-H1 / C-M2)
// A genuine owner blocker is derived from the ledger (blockersOf) and never depends on Telegram. This is the OTHER half: whether the owner was actually TOLD. Delivery uncertainty is shown, never hidden:
//   parked        -> NOT delivered yet (the transport is down / unauthorized / misconfigured); it will be re-sent after recovery
//   ambiguous     -> POSSIBLY delivered (the send may have reached the phone); never presented as delivered
//   undeliverable -> NOT delivered and needs the owner (rejected by Telegram even as a minimal notice); use the dashboard
//   a critical (attention / incident) row still queued after DELAYED_AFTER_MS is shown too (paced by the storm budget, or waiting out a pause)
import { classify } from '../notify/policy.mjs'
import { DISPOSITION } from '../notify/summary.mjs'
import { readHealth } from '../notify/health.mjs'

const DELAYED_AFTER_MS = 5 * 60_000
const CERTAINTY = Object.freeze({ parked: 'not_delivered', undeliverable: 'not_delivered', failed: 'not_delivered', ambiguous: 'possibly_delivered', pending: 'queued', claimed: 'queued', sending: 'queued' })
const RANK = "CASE d.severity WHEN 'incident' THEN 0 WHEN 'attention' THEN 1 WHEN 'milestone' THEN 2 ELSE 3 END"
const UNDELIVERED = "d.transport='telegram' AND d.audience='owner' AND (d.state IN ('parked','ambiguous','undeliverable','failed') OR (d.state IN ('pending','claimed','sending') AND d.severity IN ('attention','incident') AND ?-d.created_at>?))"

/** The durable transport health row, with ages (read-only; a ledger without a row reports `healthy`, since nothing has ever failed). */
export function transportOf(L, now) {
  const h = readHealth(L); const age = (t) => (Number.isFinite(t) ? Math.max(0, now - t) : null)
  return { transport: 'telegram', state: h.state, since: h.since, in_state_ms: age(h.since), last_ok_at: h.last_ok_at ?? null, last_failure_at: h.last_failure_at ?? null, last_code: safeText(h.last_code, 40) || null, consecutive_failures: h.consecutive_failures,
    outage_started_at: h.outage_started_at ?? null, outage_age_ms: age(h.outage_started_at), paused_until: h.paused_until ?? null, next_probe_at: h.next_probe_at ?? null, probe_attempts: h.probe_attempts, recovered_at: h.recovered_at ?? null, recovery_summary_due: h.summary_due === 1 }
}
/** Owner-level notices the owner may NOT have received, with age, severity and disposition (bounded; most important and oldest first). */
export function undeliveredOf(L, now, { limit = 25 } = {}) {
  const rows = L.db.prepare(`SELECT d.delivery_id, d.outbox_id, d.severity, d.state, d.attempts, d.last_code, d.created_at, d.group_count, d.fallback_level, d.surfaced_in, d.parked_at, o.kind, o.task_id, o.payload_json FROM notification_deliveries d JOIN outbox o ON o.outbox_id=d.outbox_id WHERE ${UNDELIVERED} ORDER BY ${RANK}, d.created_at, d.delivery_id LIMIT ?`).all(now, DELAYED_AFTER_MS, limit)
  const tot = L.db.prepare(`SELECT d.severity, d.state, COUNT(*) c, MIN(d.created_at) oldest FROM notification_deliveries d WHERE ${UNDELIVERED} GROUP BY d.severity, d.state`).all(now, DELAYED_AFTER_MS)
  const sum = (f) => tot.filter(f).reduce((a, x) => a + x.c, 0); const crit = (x) => x.severity === 'attention' || x.severity === 'incident'
  const oldestCrit = Math.min(...tot.filter(crit).map((x) => x.oldest), Infinity)
  return {
    total: sum(() => true), critical: sum(crit), possibly_delivered: sum((x) => x.state === 'ambiguous'), not_delivered: sum((x) => ['parked', 'undeliverable', 'failed'].includes(x.state)),
    oldest_critical_age_ms: Number.isFinite(oldestCrit) ? Math.max(0, now - oldestCrit) : null,
    // NF-1: the critical picture the phone and the dashboard BOTH show, from this one query: how many important notices the owner has NOT (confirmably) received, how old, and which events (bounded)
    critical_not_delivered: sum((x) => crit(x) && ['parked', 'undeliverable', 'failed'].includes(x.state)), critical_possibly_delivered: sum((x) => crit(x) && x.state === 'ambiguous'), critical_queued: sum((x) => crit(x) && ['pending', 'claimed', 'sending'].includes(x.state)),
    critical_event_ids: L.db.prepare(`SELECT d.outbox_id FROM notification_deliveries d WHERE ${UNDELIVERED} AND d.severity IN ('attention','incident') ORDER BY ${RANK}, d.created_at, d.delivery_id LIMIT 5`).all(now, DELAYED_AFTER_MS).map((r) => `#ev${r.outbox_id}`),
    by_state: Object.fromEntries(tot.reduce((m, x) => m.set(x.state, (m.get(x.state) ?? 0) + x.c), new Map())), by_severity: Object.fromEntries(tot.reduce((m, x) => m.set(x.severity, (m.get(x.severity) ?? 0) + x.c), new Map())),
    items: rows.map((r) => { let p = {}; try { p = JSON.parse(r.payload_json) } catch { p = {} }
      return { outbox_id: r.outbox_id, event: `#ev${r.outbox_id}`, task_id: safeId(r.task_id), kind: r.kind, label: classify({ kind: r.kind, task_id: r.task_id, payload: p }).label, severity: r.severity, state: r.state, certainty: CERTAINTY[r.state] ?? 'queued',
        disposition: DISPOSITION[r.state] ?? r.state, age_ms: Math.max(0, now - r.created_at), attempts: r.attempts, last_code: safeText(r.last_code, 40) || null, represents: r.group_count > 1 ? r.group_count : null,
        fallback_notice: r.fallback_level === 1, listed_in_summary: r.surfaced_in !== null } }),
    note: 'Telegram delivery never decides what is blocked: owner blockers come from the ledger. "possibly_delivered" means the send may have reached the owner; "not_delivered" means it did not (yet).' }
}

/**
 * NF-1: a bounded, paginated list of EVERY outstanding notice the owner may not have received (the phone command /notices and the dashboard read this). Keyset pagination by delivery id, oldest first (the
 * oldest obligation is the one that has waited longest). `scope` = 'important' (attention / incident, default) or 'all'. Read-only; derived from the same table and predicate as undeliveredOf.
 */
export function noticesPage(L, now, { cursor = null, limit = 8, scope = 'important' } = {}) {
  const n = Math.min(Math.max(1, Number.isInteger(limit) ? limit : 8), 25); const after = Number.isSafeInteger(Number(cursor)) && Number(cursor) > 0 ? Number(cursor) : 0
  const sev = scope === 'all' ? '' : " AND d.severity IN ('attention','incident')"
  const rows = L.db.prepare(`SELECT d.delivery_id, d.outbox_id, d.severity, d.state, d.attempts, d.last_code, d.created_at, d.group_count, d.fallback_level, d.surfaced_in, o.kind, o.task_id, o.payload_json FROM notification_deliveries d JOIN outbox o ON o.outbox_id=d.outbox_id WHERE ${UNDELIVERED}${sev} AND d.delivery_id>? ORDER BY d.delivery_id LIMIT ?`).all(now, DELAYED_AFTER_MS, after, n + 1)
  const page = rows.slice(0, n); const tot = undeliveredOf(L, now, { limit: 1 })
  return { scope: scope === 'all' ? 'all' : 'important', items: page.map((r) => { let p = {}; try { p = JSON.parse(r.payload_json) } catch { p = {} }
    return { outbox_id: r.outbox_id, event: `#ev${r.outbox_id}`, task_id: safeId(r.task_id), kind: r.kind, label: classify({ kind: r.kind, task_id: r.task_id, payload: p }).label, severity: r.severity, state: r.state, certainty: CERTAINTY[r.state] ?? 'queued', disposition: DISPOSITION[r.state] ?? r.state,
      age_ms: Math.max(0, now - r.created_at), last_code: safeText(r.last_code, 40) || null, listed_in_summary: r.surfaced_in !== null } }),
    next_cursor: rows.length > n ? String(page.at(-1).delivery_id) : null,
    totals: { outstanding: tot.total, critical: tot.critical, critical_not_delivered: tot.critical_not_delivered, critical_possibly_delivered: tot.critical_possibly_delivered, oldest_critical_age_ms: tot.oldest_critical_age_ms },
    note: 'Delivery status only: it says nothing about whether a task finished or whether production is healthy. "not_delivered" = Telegram did not take it; "possibly_delivered" = it may have reached you.' }
}
