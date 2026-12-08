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

/** The ONE honest sentence about completion: independently verified means a recorded merge receipt AND (a no-release decision OR a release verified healthy); plan progress is never that. */
export function completionOf(L, task) {
  const merged = !!mergeReceiptOf(L, task.task_id); const { decisions, releases } = releaseOfTask(L, task.task_id)
  const noRelease = decisions.some((d) => d.decision === 'no_release_required'); const healthy = releases.some((r) => r.state === 'verified_healthy' || r.state === 'recovered')
  const verified = task.state === 'completed' && merged && (noRelease || healthy)
  return { independently_verified: verified, state: task.state, merge_receipt: merged, no_release_decision: noRelease, release_verified_healthy: healthy,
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
    verification: { healthy: r.state === 'verified_healthy' || r.state === 'recovered', state: r.state, outcome: outcomeOf(L, r.release_id) } }))
}
