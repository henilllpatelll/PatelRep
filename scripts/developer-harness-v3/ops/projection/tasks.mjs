// Developer Harness V3 (D3.8) — task projection: list and detail. Every field is a ledger row or a pure function of ledger rows.
//
// Two ideas are kept visibly apart: PLAN PROGRESS (the controller's record of which plan steps a session reported done: a claim) and VERIFICATION (independent evidence bound to the current
// candidate: tests, reviews, gates, merge receipt). Evidence that was invalidated, consumed, expired, issued for another fencing epoch or for a superseded candidate is shown with that
// status; it is never rendered as current.
import { isSatisfying } from '../../authority/evidence.mjs'
import { fact, clampLimit, decodeCursor, encodeCursor, STATES, DEFAULTS } from './core.mjs'
import { deliveryOf, completionOf } from './delivery.mjs'
import { safeId, safeText, safeValue } from '../redact.mjs'

const parse = (s, d = null) => { try { return JSON.parse(s) } catch { return d } }

/** What an evidence document SAYS, independent of whether it may still be relied on. */
export function verdictOutcome(p) {
  if (!p || typeof p.verdict !== 'string') return 'unknown'
  if (p.verdict === 'pass') return isSatisfying(p) ? 'satisfying' : 'findings_open'
  return p.verdict === 'fail' ? 'fail' : 'unknown'
}

export function evidenceStatus(row, task, now) {
  if (row.invalidated_at !== null) return 'invalidated'
  if (row.consumed_at !== null) return 'consumed'
  if (row.expires_at <= now) return 'expired'
  if (row.fencing_token !== task.fencing_token) return 'stale_fencing_epoch'
  if (task.policy_revision && row.policy_revision !== task.policy_revision) return 'stale_policy'
  if (row.candidate_sha !== null && row.candidate_sha !== task.head_sha) return 'superseded_candidate'
  return 'usable'
}

function evidenceOf(L, task, now) {
  return L.db.prepare('SELECT evidence_id, evidence_type, issuer_identity, candidate_sha, tree_digest, fencing_token, policy_revision, expires_at, accepted_at, invalidated_at, consumed_at, envelope_json FROM evidence WHERE task_id=? ORDER BY accepted_at DESC, rowid DESC LIMIT 60').all(task.task_id)
    .map((r) => { const p = parse(r.envelope_json)?.payload ?? {}; const status = evidenceStatus(r, task, now)
      // THREE separate questions (C-M5): FRESHNESS (status: usable | invalidated | consumed | expired | stale_* | superseded_candidate — may it still be relied on at all?), APPLICABILITY (is it bound to the CURRENT
      // candidate?) and VERDICT / OUTCOME (what does it actually SAY: satisfying | fail | findings_open | unknown). Only fresh AND applicable AND satisfying counts as approval; a valid, current, FAILING document is
      // shown as current-but-failing, never as approval.
      const outcome = verdictOutcome(p); const applicability = r.candidate_sha === null ? 'not_candidate_bound' : r.candidate_sha === task.head_sha ? 'current_candidate' : 'other_candidate'
      return { evidence_id: safeId(r.evidence_id), type: r.evidence_type, issuer: r.issuer_identity, verdict: p.verdict ?? null, outcome, satisfying: outcome === 'satisfying', status, freshness: status === 'usable' ? 'fresh' : status, applicability, current: status === 'usable', counts_as_approval: status === 'usable' && applicability !== 'other_candidate' && outcome === 'satisfying', candidate_sha: r.candidate_sha, accepted_at: r.accepted_at, expires_at: r.expires_at, invalidated_at: r.invalidated_at, consumed_at: r.consumed_at } })
}

function planOf(L, taskId) {
  const p = L.currentPlan(taskId); if (!p) return null
  const count = (s) => p.steps.filter((x) => x.status === s).length
  return { version: p.version, digest: p.digest, steps: p.steps.map((s) => ({ id: safeId(s.id), title: safeText(s.title, 120), status: s.status, depends_on: s.depends_on.slice(0, 20).map((d) => safeId(d)) })),
    progress: { done: count('done'), abandoned: count('abandoned'), total: p.steps.length, remaining: p.steps.length - count('done') - count('abandoned') },
    note: 'RECORDED plan progress (what a session reported). It is not verification: see `verification` for independently attested facts.' }
}

function reviewsOf(L, task) {
  return L.db.prepare('SELECT review_id, kind, round, status, candidate_sha, tree_digest, readonly_verified, created_at FROM reviews WHERE task_id=? ORDER BY created_at DESC, rowid DESC LIMIT 12').all(task.task_id).map((r) => ({
    review_id: safeId(r.review_id), kind: r.kind, round: r.round, status: r.status, for_current_candidate: r.candidate_sha === task.head_sha && r.status !== 'invalidated', readonly_verified: r.readonly_verified === 1,
    open_mandatory_findings: L.db.prepare("SELECT COUNT(*) c FROM findings WHERE review_id=? AND status='open' AND (mandatory=1 OR severity IN ('critical','high'))").get(r.review_id).c, created_at: r.created_at }))
}

function executionsOf(L, task) {
  const rows = L.db.prepare('SELECT execution_id, role, stage, ordinal, status, model_requested, model_actual, turns, context_window, started_at, ended_at, end_reason FROM executions WHERE task_id=? ORDER BY ordinal DESC LIMIT 8').all(task.task_id)
  const leases = L.db.prepare("SELECT lease_id, execution_id, state, reasoning_slot, expires_at FROM leases WHERE task_id=? AND state IN ('active','termination_unverified')").all(task.task_id)
  return { total: L.db.prepare('SELECT COUNT(*) c FROM executions WHERE task_id=?').get(task.task_id).c,
    recent: rows.map((e) => ({ execution_id: safeId(e.execution_id), role: e.role, stage: e.stage, ordinal: e.ordinal, status: e.status, model_requested: e.model_requested, model_actual: e.model_actual ?? null, turns: e.turns, context_window: e.context_window, started_at: e.started_at, ended_at: e.ended_at, end_reason: safeText(e.end_reason, 60) })),
    live_leases: leases.map((l) => ({ lease_id: safeId(l.lease_id), execution_id: safeId(l.execution_id), state: l.state, slot: l.reasoning_slot, expires_at: l.expires_at })) }
}

/** Context utilization for ONE task from the controller's own renewal checks. A bounded-unit renewal is NEVER presented as a measured percentage (measured:false, utilization:null stays so). */
export function contextOf(L, taskId, now, cfg = {}) {
  const last = L.db.prepare("SELECT detail_json, at FROM recovery_history WHERE task_id=? AND kind='renewal_check' ORDER BY recovery_id DESC LIMIT 1").get(taskId)
  const renewals = L.db.prepare("SELECT detail_json, at FROM recovery_history WHERE task_id=? AND kind='context_renewed' ORDER BY recovery_id DESC LIMIT 5").all(taskId).map((r) => { const d = parse(r.detail_json, {}); return { at: r.at, basis: safeText(d.basis, 60), measured: d.measured === true, utilization: d.measured === true ? d.utilization : null, checkpoint: safeId(d.checkpoint) } })
  const cps = L.db.prepare('SELECT checkpoint_id, seq, reason, verified, created_at FROM checkpoints WHERE task_id=? ORDER BY seq DESC LIMIT 5').all(taskId).map((c) => ({ checkpoint_id: safeId(c.checkpoint_id), seq: c.seq, reason: safeText(c.reason, 80), verified: c.verified === 1, created_at: c.created_at }))
  const d = last ? parse(last.detail_json, {}) : null
  const measured = d?.measured === true
  return {
    latest_check: d ? fact({ basis: safeText(d.basis, 60), measured, utilization: measured ? d.utilization : null, renew: d.renew === true, rejected: (d.rejected ?? []).slice(0, 8).map((x) => safeText(x, 60)) }, { asOf: last.at, freshUntil: last.at + (cfg.contextFreshMs ?? DEFAULTS.contextFreshMs), now, basis: measured ? 'measured from provider-reported telemetry' : 'FALLBACK bounded work unit (turns / minutes); no percentage is claimed' }) : fact(null, { now }),
    renewals, checkpoints: cps, renewal_count: L.db.prepare("SELECT COUNT(*) c FROM recovery_history WHERE task_id=? AND kind='context_renewed'").get(taskId).c }
}

function recoveryOf(L, task) {
  return {
    suspension: ((s) => (s ? { disposition: s.disposition, cause: safeText(s.cause, 80), epoch: s.epoch, since: s.since, retry_at: s.retry_at, codes: (s.diagnostics?.codes ?? []).slice(0, 10).map((c) => safeText(c, 80)) } : null))(L.getSuspension(task.task_id)),
    wait: ((w) => (w ? { kind: w.kind, reason: w.reason, since: w.since, eligible_at: w.eligible_at } : null))(L.getWait(task.task_id)),
    retry_budgets: L.db.prepare('SELECT stage, fingerprint, attempts, exhausted, next_eligible_at FROM retry_budgets WHERE task_id=? ORDER BY stage, fingerprint LIMIT 30').all(task.task_id).map((r) => ({ stage: r.stage, fingerprint: safeText(r.fingerprint, 80), attempts: r.attempts, exhausted: r.exhausted === 1, next_eligible_at: r.next_eligible_at })),
    attempts: L.db.prepare('SELECT incident, attempts, circuit, next_at, last_code FROM recovery_attempts WHERE scope=? ORDER BY incident').all(task.task_id).map((a) => ({ incident: a.incident, attempts: a.attempts, circuit: a.circuit, next_at: a.next_at, last_code: safeText(a.last_code, 80) })),
    quarantine: L.db.prepare('SELECT kind, ref, reason, at FROM quarantine WHERE task_id=? ORDER BY at DESC LIMIT 10').all(task.task_id).map((q) => ({ kind: q.kind, ref: safeText(q.ref, 120), reason: safeText(q.reason, 120), at: q.at })),
    history: L.recoveryHistory(task.task_id).slice(-12).map((h) => ({ kind: h.kind, at: h.at, detail: safeValue(h.detail, { depth: 2, maxKeys: 8, maxString: 100 }) })),
    session_epoch: Number(L.meta(`epoch:${task.task_id}`) ?? 0), suspension_generation: Number(L.meta(`suspension_gen:${task.task_id}`) ?? 0),
  }
}

function notificationsOf(L, taskId) {
  return L.db.prepare('SELECT o.outbox_id, o.kind, o.status, o.created_at, o.payload_json, d.state dstate, d.audience, d.severity, d.last_code FROM outbox o LEFT JOIN notification_deliveries d ON d.outbox_id=o.outbox_id AND d.transport=\'telegram\' WHERE o.task_id=? ORDER BY o.outbox_id DESC LIMIT 10').all(taskId)
    .map((o) => { const p = parse(o.payload_json, {}); return { outbox_id: o.outbox_id, kind: o.kind, milestone: safeText(p.milestone, 60) || null, created_at: o.created_at, outbox_status: o.status, telegram: o.dstate ?? 'not_classified', audience: o.audience ?? null, severity: o.severity ?? null } })
}

export function taskSummaryRow(r) {
  return { task_id: safeId(r.task_id), state: r.state, priority: r.priority, risk_class: r.risk_class, cancelled: r.cancelled === 1, handoff_ready: r.handoff_ready === 1, head_sha: r.head_sha, created_at: r.created_at, updated_at: r.updated_at, state_revision: r.state_revision }
}

export function taskList(L, { cursor = null, limit = null, state = null, includeFinished = true } = {}) {
  const c = decodeCursor(cursor); if (!c.ok) return { ok: false, code: c.code }
  if (state !== null && !STATES.includes(state)) return { ok: false, code: 'PROJECTION.BAD_STATE_FILTER' }
  const n = clampLimit(limit)
  const rows = L.db.prepare(`SELECT task_id,state,priority,risk_class,cancelled,handoff_ready,head_sha,created_at,updated_at,state_revision FROM tasks WHERE (created_at > ? OR (created_at = ? AND task_id > ?)) AND (? IS NULL OR state = ?) AND (? = 1 OR state NOT IN ('completed','cancelled')) ORDER BY created_at, task_id LIMIT ?`)
    .all(c.at, c.at, c.id, state, state, includeFinished ? 1 : 0, n + 1)
  const page = rows.slice(0, n)
  const byState = Object.fromEntries(L.db.prepare('SELECT state, COUNT(*) c FROM tasks GROUP BY state').all().map((x) => [x.state, x.c]))
  return { ok: true, tasks: page.map(taskSummaryRow), next_cursor: rows.length > n ? encodeCursor(page.at(-1).created_at, page.at(-1).task_id) : null, page: { limit: n, returned: page.length }, totals: { tasks: L.db.prepare('SELECT COUNT(*) c FROM tasks').get().c, by_state: byState } }
}

/** @param {{policy?:object|null, now:number, cfg?:object, sensitivity?:'local'|'remote'}} o  sensitivity 'remote' (Telegram) omits requirement text, scope paths and diagnostic detail. */
export function taskDetail(L, taskId, { policy = null, now, cfg = {}, sensitivity = 'local' } = {}) {
  if (typeof taskId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/.test(taskId)) return { ok: false, code: 'PROJECTION.BAD_TASK_ID' }
  const t = L.getTask(taskId); if (!t) return { ok: false, code: 'PROJECTION.UNKNOWN_TASK' }
  const lc = t.lifecycle; const remote = sensitivity === 'remote'
  const deps = L.db.prepare('SELECT d.depends_on id, d.requires, t.state, t.cancelled FROM task_dependencies d JOIN tasks t ON t.task_id=d.depends_on WHERE d.task_id=?').all(taskId)
  const open = new Set(L.openDependencies(taskId))
  const evidence = evidenceOf(L, t, now); const reviews = reviewsOf(L, t)
  const tr = L.latestTestRun(taskId); const cand = L.currentCandidate(taskId)
  const delivery = deliveryOf(L, t, { policy, now, cfg })
  const completion = completionOf(L, t)
  return { ok: true, task: {
    task_id: safeId(t.task_id), repository: t.repository, state: t.state, state_revision: t.state_revision, fencing_token: t.fencing_token, priority: t.priority, risk_class: t.risk_class, cancelled: t.cancelled === 1,
    created_at: t.created_at, updated_at: t.updated_at, submitted_base_sha: t.base_sha, current_base_sha: L.currentBase(taskId), head_sha: t.head_sha, policy_revision: t.policy_revision, requirements_digest: t.requirements_digest,
    requirements_intact: L.requirementsIntact(taskId), requirements_summary: remote ? null : safeText(typeof t.requirements.text === 'string' ? t.requirements.text : '', 200), scope: remote ? { allowed_paths: (t.scope.allowed_paths ?? []).length, denied_paths: (t.scope.denied_paths ?? []).length } : safeValue(t.scope, { depth: 3, maxItems: 30 }) },
    lifecycle: { resume_to: lc.resume_to ?? null, via_remediation: lc.via_remediation === true, blocker_reason: lc.blocker_reason ?? null, owner_hold: lc.owner_hold === true, production_required: lc.production_required === true, security_review_required: lc.security_review_required === true },
    dependencies: deps.map((d) => ({ task_id: safeId(d.id), requires: d.requires, state: d.state, status: d.cancelled === 1 ? 'dead' : open.has(d.id) ? 'open' : 'satisfied' })),
    plan: planOf(L, taskId),
    verification: {
      note: 'Independently attested facts bound to the CURRENT candidate. Plan progress above is not verification.',
      candidate: cand ? { sha: cand.candidate_sha, tree_digest: cand.tree_digest, created_at: cand.created_at, superseded_candidates: L.db.prepare('SELECT COUNT(*) c FROM candidates WHERE task_id=? AND superseded=1').get(taskId).c } : null,
      latest_test_run: tr ? { run_id: safeId(tr.run_id), passed: tr.passed === 1, for_current_candidate: !!cand && tr.candidate_sha === cand.candidate_sha && tr.tree_digest === cand.tree_digest, at: tr.created_at } : null,
      reviews, evidence, completion },
    executions: executionsOf(L, t), context: contextOf(L, taskId, now, cfg), delivery, recovery: recoveryOf(L, t), notifications: notificationsOf(L, taskId),
    owner: ownerBlockerOf(L, t),
  }
}

/** A genuine owner blocker of one task (or null). The blocker is the controller's own wait row + lifecycle reason; nothing here asks the owner for an action the lifecycle would not need. */
export function ownerBlockerOf(L, t) {
  if (t.state !== 'blocked' && t.lifecycle.owner_hold !== true) return null
  const w = L.getWait(t.task_id)
  return { blocked_since: w?.since ?? t.updated_at, reason: t.lifecycle.blocker_reason ?? w?.reason ?? null, codes: (w?.detail?.codes ?? []).slice(0, 8).map((c) => safeText(c, 80)), resume_to: t.lifecycle.resume_to ?? null,
    open_challenges: L.db.prepare("SELECT challenge_id, action, issued_at, expires_at, status FROM owner_challenges WHERE task_id=? AND status IN ('open','consumed') ORDER BY issued_at DESC").all(t.task_id).map((c) => ({ challenge_id: safeId(c.challenge_id), action: c.action, issued_at: c.issued_at, expires_at: c.expires_at, status: c.status })) }
}
