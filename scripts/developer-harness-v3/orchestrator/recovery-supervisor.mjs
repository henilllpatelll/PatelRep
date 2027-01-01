// Developer Harness V3 (D3.5-C) — the bounded, deterministic recovery SUPERVISOR. Builds only on the D3.3/D3.4 primitives (recoveryDecision via reconcileSlot, captureWork +
// persistCheckpoint, verifyCheckpoint, the cleanup authority, suspendTechnically, applyWait). Every decision is task-scoped, idempotent and recorded.
//
// Rules: (1) no replacement execution before the previous one is PROVEN terminated (or the whole worker is verifiably stopped); (2) failed resources are QUARANTINED (an
// append-only record; nothing is deleted on the strength of a failure); (3) reprovision only from a golden image whose integrity is verified against its SEALED record and
// that is read-only — a mismatching golden is NEVER re-blessed: rebuilding a candidate from the pinned inputs is allowed, PROMOTING it is the owner's root-of-trust ceremony;
// (4) recoverable work is preserved BEFORE a disposable worker is replaced — if preservation cannot be verified the worker is quarantined INTACT and the task is suspended with
// diagnostics, never discarded; (5) no storms: attempts, exponential back-off and a circuit breaker per (task, incident) are PERSISTED, so restarts do not reset them;
// (6) unknown evidence is never success.
import { randomUUID } from 'node:crypto'
import { captureWork, persistCheckpoint } from './preserve.mjs'
import { snapshotDirResolver, verifyCheckpoint } from './context-renewal.mjs'
import { executeCleanup, planTaskCleanup } from './cleanup.mjs'
import { reconcileSlot } from './recovery.mjs'
import { ACTIVATION_ENDED, activationEnded, suspendTechnically } from './suspension.mjs'
import { holdWorker, preserveWorkerWide } from './worker-custody.mjs'
import { enqueueOutbox } from './ledger/intents.mjs'

export const SUPERVISOR_DEFAULTS = Object.freeze({
  maxAttempts: Object.freeze({ worker_replace: 3, unverified_termination: 5, checkpoint_restore: 4, provider_wait: 12, disk_pressure: 4 }),
  backoffMs: Object.freeze([30_000, 2 * 60_000, 10 * 60_000, 30 * 60_000]), circuitOpenMs: 2 * 3600_000, decayMs: 6 * 3600_000,
})
export const INCIDENTS = Object.freeze(['sanitizer_failed', 'worker_contaminated', 'overlay_missing', 'overlay_broken', 'golden_mismatch', 'checkpoint_corrupt', 'restore_failed', 'unverified_termination', 'provider_unavailable', 'network_unavailable', 'disk_pressure', 'worker_held'])
const BUCKET = { sanitizer_failed: 'worker_replace', worker_contaminated: 'worker_replace', overlay_missing: 'worker_replace', overlay_broken: 'worker_replace', checkpoint_corrupt: 'checkpoint_restore', restore_failed: 'checkpoint_restore',
  unverified_termination: 'unverified_termination', provider_unavailable: 'provider_wait', network_unavailable: 'provider_wait', disk_pressure: 'disk_pressure', golden_mismatch: 'golden', worker_held: 'worker_hold' }

const cfgOf = (e) => ({ ...SUPERVISOR_DEFAULTS, ...(e.cfg.supervisor ?? {}), maxAttempts: { ...SUPERVISOR_DEFAULTS.maxAttempts, ...(e.cfg.supervisor?.maxAttempts ?? {}) } })

/** Persisted bounded attempt. @returns {{allowed:boolean, attempts:number, next_at:number, circuit:'closed'|'open', exhausted?:boolean}} */
export function attempt(L, scope, bucket, cfg = SUPERVISOR_DEFAULTS, code = null) {
  return L.tx(() => {
    const now = L.now(); const max = cfg.maxAttempts[bucket] ?? 3
    let row = L.db.prepare('SELECT * FROM recovery_attempts WHERE scope=? AND incident=?').get(scope, bucket)
    if (row && now < row.next_at) return { allowed: false, attempts: row.attempts, next_at: row.next_at, circuit: row.circuit, backing_off: true }
    // review CR-4: a closed circuit whose last attempt is older than decayMs starts over (isolated blips over a long task never accumulate); an OPEN circuit whose wait elapsed is
    // HALF-OPEN: exactly one trial attempt, and a failure re-opens it (each opening is a technical suspension, so the suspension epochs still bound the total)
    if (row && row.circuit === 'closed' && now - row.last_at > (cfg.decayMs ?? Infinity)) row = null
    const attempts = row?.circuit === 'open' ? max : (row?.attempts ?? 0) + 1
    if (attempts > max) {
      const next = now + cfg.circuitOpenMs
      L.db.prepare("INSERT INTO recovery_attempts(scope,incident,attempts,first_at,last_at,next_at,circuit,last_code) VALUES (?,?,?,?,?,?,'open',?) ON CONFLICT(scope,incident) DO UPDATE SET attempts=excluded.attempts, last_at=excluded.last_at, next_at=excluded.next_at, circuit='open', last_code=excluded.last_code").run(scope, bucket, attempts, row?.first_at ?? now, now, next, code)
      return { allowed: false, attempts, next_at: next, circuit: 'open', exhausted: true }
    }
    const next = now + cfg.backoffMs[Math.min(attempts - 1, cfg.backoffMs.length - 1)]
    L.db.prepare("INSERT INTO recovery_attempts(scope,incident,attempts,first_at,last_at,next_at,circuit,last_code) VALUES (?,?,?,?,?,?,'closed',?) ON CONFLICT(scope,incident) DO UPDATE SET attempts=excluded.attempts, last_at=excluded.last_at, next_at=excluded.next_at, circuit='closed', last_code=excluded.last_code").run(scope, bucket, attempts, row?.first_at ?? now, now, next, code)
    return { allowed: true, attempts, next_at: next, circuit: 'closed' }
  })
}
/** Success resets the count but keeps the minimum back-off before the next attempt (review S-6): a replacement that fails again at once is not immediately free. */
export const succeeded = (L, scope, bucket, cfg = SUPERVISOR_DEFAULTS) => L.db.prepare("UPDATE recovery_attempts SET attempts=0, circuit='closed', last_at=?, next_at=? WHERE scope=? AND incident=?").run(L.now(), L.now() + cfg.backoffMs[0], scope, bucket)
export const attemptsOf = (L, scope, bucket) => { const r = L.db.prepare('SELECT * FROM recovery_attempts WHERE scope=? AND incident=?').get(scope, bucket); return r ? { ...r } : null }

export function quarantine(L, { taskId = null, kind, ref, reason, evidence = {} }) {
  const id = `q-${randomUUID()}`
  L.db.prepare('INSERT INTO quarantine(quarantine_id,task_id,kind,ref,reason,evidence_json,at) VALUES (?,?,?,?,?,?,?)').run(id, taskId, kind, String(ref).slice(0, 300), reason, JSON.stringify(evidence).slice(0, 4000), L.now())
  L.recordRecovery(taskId, 'quarantined', { quarantine_id: id, kind, ref: String(ref).slice(0, 120), reason })
  return id
}

/** Report an incident (from a stage or an adapter). Idempotent per task: the supervisor handles it on the task's next scheduling step. */
export function reportIncident(L, taskId, { kind, code = null, stage = null, detail = {} }) {
  if (!INCIDENTS.includes(kind)) throw new Error('INCIDENT.UNKNOWN')
  L.setMeta(`incident:${taskId}`, JSON.stringify({ kind, code, stage, detail, at: L.now() })); L.recordRecovery(taskId, 'incident_reported', { kind, code, stage })
}
export const pendingIncident = (L, taskId) => JSON.parse(L.meta(`incident:${taskId}`) ?? 'null')
// Gamma S11: an incident a termination incident KEPT (an unrelated incident pending when the lease's unresolved termination was reported) is pending again when that termination incident ends
const clearIncident = (L, taskId) => { const kept = pendingIncident(L, taskId)?.detail?.kept_incident ?? null; L.db.prepare('DELETE FROM meta WHERE key=?').run(`incident:${taskId}`); if (kept) L.setMeta(`incident:${taskId}`, JSON.stringify(kept)) }

// ---- Gamma S11 (Sonnet S10 F1): a HELD LEASE reaches the documented bound through the production scheduling (doc 25 §1 "unverified termination")
const TERMINATION = 'unverified_termination'
const terminationKey = (taskId) => `termination_lease:${taskId}`
const terminationState = (L, taskId) => JSON.parse(L.meta(terminationKey(taskId)) ?? 'null')
/** a fresh termination epoch for the task (its lease cleared, a new lease, or the owner's resolution): the attempts, back-off and owner escalation of the previous one are forgotten */
export function resetTermination(L, taskId) { L.db.prepare('DELETE FROM recovery_attempts WHERE scope=? AND incident=?').run(taskId, TERMINATION); L.db.prepare('DELETE FROM meta WHERE key=?').run(terminationKey(taskId)) }
/** the unverified_termination incident of exactly this lease, reported once: an unrelated pending incident is kept inside it (restored when it ends), a stale one of another lease is replaced */
function reportTermination(L, lease, r) {
  const inc = pendingIncident(L, lease.task_id)
  if (inc?.kind === TERMINATION && inc.detail?.lease_id === lease.lease_id) return inc
  const kept = inc && inc.kind !== TERMINATION ? inc : (inc?.detail?.kept_incident ?? null)
  reportIncident(L, lease.task_id, { kind: TERMINATION, code: r.code ?? null, stage: L.getExecution(lease.execution_id)?.stage ?? null, detail: { lease_id: lease.lease_id, execution_id: lease.execution_id, ...(kept ? { kept_incident: kept } : {}) } })
  return pendingIncident(L, lease.task_id)
}
/** the task went to the owner for this lease (held work, or the bound): nothing re-checks it automatically until the owner resolves the task (Engine.ownerResolve starts a fresh epoch) */
const escalated = (L, lease, code) => L.setMeta(terminationKey(lease.task_id), JSON.stringify({ lease_id: lease.lease_id, owner: true, code }))
/**
 * Track 1 (liveness): a CANCELLED task has no owner package, so its unverified lease used to hold the single reasoning slot, re-probe every circuitOpenMs forever and tell the owner nothing. The bounded
 * re-probe stays (it is the only way to free the slot without new authority); on the FIRST exhaustion of a lease the owner gets exactly ONE system notice (genuine_blocker, dedupe key orphan-lease:<lease id>, so a
 * later exhaustion of the same lease, a restart or a replay never sends a second one; a different lease is a different epoch with its own notice). The held slot is also shown by the governors projection.
 * @returns {boolean} true only when this call enqueued the notice
 */
function orphanLeaseNotice(L, lease, a) {
  const fresh = enqueueOutbox(L, { taskId: lease.task_id, kind: 'genuine_blocker', dedupeKey: `orphan-lease:${lease.lease_id}`, payload: { scope: 'the single reasoning slot (all AI work waits behind a cancelled task\'s lease)', reason: 'ORPHAN_LEASE_HELD', codes: ['ISOLATION.WORKER_TERMINATION_UNPROVABLE'],
    task_id: lease.task_id, lease_id: lease.lease_id, attempts: a.attempts, next_reprobe_at: a.next_at, cancelled_task: true,
    owner_step: 'A cancelled task\'s session could not be proven stopped; its lease holds the only AI slot. The controller re-checks about every 2 h and frees it once the session is proven ended. To free it sooner, end that session on the host. Warning: dh3 stop halts the SHARED worker and can put OTHER tasks\' unpreserved work under a custody hold only you can release; check dh3 status first.',
    why_not_automatic: 'The controller never frees a slot on a guess: it needs proof that the session ended, and a cancelled task has no other path to supply it.' } })
  if (fresh) L.recordRecovery(lease.task_id, 'orphan_lease_owner_notified', { lease_id: lease.lease_id, attempts: a.attempts, reopen_at: a.next_at })
  return fresh
}
/**
 * Gamma S11 (Sonnet S10 F1) — the ONE coordinated retry path of an ORPHANED live lease (one this controller is not running), shared by Engine.tick and the scheduler round (engine.reconcileOrphans) and by the
 * start-up reconciliation (recovery.mjs recoverOnStart). Before S11 those reconciled every held lease on every call and returned `held`: superviseIncident (reached only from advance) never ran for a lease
 * holder, so the documented bound and the S9 N1 owner routing were unreachable.
 *  - attempts belong to ONE lease (meta termination_lease:<task>): a different lease of the task starts a fresh count; ticks and restarts never reset it;
 *  - while its persisted back-off has not elapsed, or once it went to the owner, nothing happens: no reconciliation, no worker call, no record;
 *  - when due, ONE reconciliation. The first unresolved one reports unverified_termination for this lease (once) and is attempt 1; later ones run through superviseIncident (its attempt, ONE reconciliation,
 *    its outcome). Cleared: this lease's incident and attempts end. Held work (S9 N1, a permanent refusal): blocked for the owner at once, never counted. Beyond the bound: blocked ISOLATION_UNPROVEN, one
 *    package; the lease and its slot stay held. A cancelled task is bounded the same way but never blocked (no owner package for it).
 * @returns {Promise<{cleared:boolean, code?:string, next_at?:number|null}>}  `next_at`: when this lease is due again (null: only an owner decision re-opens it)
 */
export async function superviseOrphan(e, lease, { reason = 'WORKER_TERMINATED' } = {}) {
  const L = e.ledger; const taskId = lease.task_id; const cfg = cfgOf(e); const t = L.getTask(taskId)
  const heldNow = () => (activationEnded(e) ? { cleared: false, code: ACTIVATION_ENDED, next_at: L.now() + e.cfg.resourceRecheckMs } : null) // doc 94 §7 test 5: a refused stop is no attempt
  { const h = heldNow(); if (h) return h }
  let st = terminationState(L, taskId); let bound = st?.lease_id === lease.lease_id
  const live = () => L.liveLeases().some((x) => x.lease_id === lease.lease_id)
  const row = () => attemptsOf(L, taskId, TERMINATION)
  // Track 1 (M1): a lease escalated to the owner (blocked for a decision) whose task was THEN cancelled has no decision left to wait for (cancel is the owner's answer, and a cancelled task is never resolved): it starts a
  // fresh CANCELLED epoch — the escalation and its attempts are forgotten and the bounded re-probe runs again (its one notice follows at its exhaustion), instead of returning below for ever
  if (bound && st.owner === true && (!t || t.cancelled)) { L.recordRecovery(taskId, 'orphan_lease_cancelled_after_escalation', { lease_id: lease.lease_id, escalation: st.code ?? null }); resetTermination(L, taskId); st = null; bound = false }
  if (bound && st.owner === true) return { cleared: false, code: st.code ?? 'RECOVERY.OWNER_DECISION_REQUIRED', next_at: null }
  if (bound && row() && L.now() < row().next_at) return { cleared: false, code: row().last_code ?? 'RECOVERY.HOST_TERMINATION_UNVERIFIED', next_at: row().next_at }
  const inc = pendingIncident(L, taskId)
  if (bound && t && !t.cancelled && inc?.kind === TERMINATION && inc.detail?.lease_id === lease.lease_id) {
    const s = await superviseIncident(e, taskId)
    if (!live()) { resetTermination(L, taskId); return { cleared: true } }
    if (s.action === 'blocked_isolation_unproven' || s.action === 'blocked_worker_held') { escalated(L, lease, s.action === 'blocked_worker_held' ? 'RECOVERY.WORK_PRESERVATION_UNVERIFIED' : 'ISOLATION.WORKER_TERMINATION_UNPROVABLE'); return { cleared: false, code: 'RECOVERY.OWNER_DECISION_REQUIRED', next_at: null } }
    return { cleared: false, code: row()?.last_code ?? 'RECOVERY.HOST_TERMINATION_UNVERIFIED', next_at: row()?.next_at ?? null }
  }
  const r = await reconcileSlot(e, { reason, lease })
  if (r.cleared) { if (st) resetTermination(L, taskId); if (inc?.kind === TERMINATION && inc.detail?.lease_id === lease.lease_id) clearIncident(L, taskId); return r }
  { const h = heldNow(); if (h) return h }
  if (!bound) { resetTermination(L, taskId); L.setMeta(terminationKey(taskId), JSON.stringify({ lease_id: lease.lease_id })) } // the count belongs to THIS lease, bound before anything is counted
  if (!t || t.cancelled) { const a = attempt(L, taskId, TERMINATION, cfg, r.code ?? null); if (a.exhausted) { L.recordRecovery(taskId, 'recovery_circuit_open', { incident: TERMINATION, attempts: a.attempts, reopen_at: a.next_at, cancelled: true }); orphanLeaseNotice(L, lease, a) } return { ...r, next_at: a.next_at } }
  const held = reportTermination(L, lease, r)
  if (r.held) { heldForOwner(e, taskId, held, r.problems ?? []); escalated(L, lease, r.code ?? 'RECOVERY.WORK_PRESERVATION_UNVERIFIED'); return { ...r, next_at: null } } // S9 N1: the owner's decision, never counted
  const a = attempt(L, taskId, TERMINATION, cfg, r.code ?? null)
  if (!a.allowed && !a.backing_off) { exhausted(e, taskId, held, a); escalated(L, lease, 'ISOLATION.WORKER_TERMINATION_UNPROVABLE'); return { ...r, next_at: null } }
  return { ...r, next_at: a.next_at }
}

/** Golden-image trust: the image must be read-only and its digest must equal the SEALED record. A mismatch is quarantined and never re-blessed. */
async function goldenVerified(e, taskId) {
  let g = null; try { g = await e.adapters.worker.verifyGolden?.() } catch { g = null }
  if (g && g.read_only === true && typeof g.sha256 === 'string' && g.sha256 === g.sealed_sha256) return { ok: true, sha256: g.sha256 }
  if (!g && activationEnded(e)) return { ok: false, held: true, code: ACTIVATION_ENDED } // no answer is not a mismatch: no quarantine, no owner ceremony
  quarantine(e.ledger, { taskId, kind: 'golden_image', ref: g?.sha256 ?? 'unknown', reason: g ? 'GOLDEN.INTEGRITY_MISMATCH' : 'GOLDEN.UNVERIFIABLE', evidence: { sealed: g?.sealed_sha256 ?? null, read_only: g?.read_only ?? null } })
  return { ok: false, code: g ? 'GOLDEN.INTEGRITY_MISMATCH' : 'GOLDEN.UNVERIFIABLE' }
}
/** A mismatching golden: optionally REBUILD a candidate from the pinned inputs (allowed) — promoting it to the trusted golden is the owner's root-of-trust ceremony (protected). */
async function goldenBlocked(e, taskId, code) {
  const L = e.ledger
  try {
    const c = await e.adapters.worker.rebuildGoldenCandidate?.()
    if (c) L.recordRecovery(taskId, 'golden_candidate_built', { ok: c.ok === true, candidate_sha256: c.candidate_sha256 ?? null, inputs_verified: c.inputs_verified === true, promoted: false, promotion: 'OWNER_ROOT_OF_TRUST_CEREMONY (never automatic)' })
  } catch { /* the candidate is optional; the block below stands */ }
  e.applyWait(taskId, { kind: 'blocked', reason: 'OWNER_ROOT_OF_TRUST_CEREMONY', codes: [code, 'GOLDEN.PROMOTION_REQUIRES_OWNER'] })
  clearIncident(L, taskId)
  return { progressed: true, action: 'blocked_golden_trust' }
}

/** Handle the task's pending incident. Called by the engine BEFORE any other step of that task. */
export async function superviseIncident(e, taskId) {
  const L = e.ledger; const inc = pendingIncident(L, taskId); if (!inc) return { progressed: false }
  if (activationEnded(e)) return { progressed: false } // the incident stays pending, its attempt is not used up
  const cfg = cfgOf(e); const bucket = BUCKET[inc.kind]; const t = L.getTask(taskId)
  if (t.cancelled) { clearIncident(L, taskId); return { progressed: true, action: 'incident_dropped_cancelled' } }
  if (inc.kind === 'golden_mismatch') { quarantine(L, { taskId, kind: 'golden_image', ref: inc.detail?.sha256 ?? 'reported', reason: 'GOLDEN.INTEGRITY_MISMATCH' }); return goldenBlocked(e, taskId, 'GOLDEN.INTEGRITY_MISMATCH') }
  const a = attempt(L, taskId, bucket, cfg, inc.code)
  if (a.backing_off) return { progressed: false } // the persisted back-off has not elapsed: nothing happens, nextWakeup includes it
  if (!a.allowed) return exhausted(e, taskId, inc, a)
  switch (inc.kind) {
    case 'sanitizer_failed': case 'worker_contaminated': case 'overlay_missing': case 'overlay_broken': return replaceWorker(e, taskId, inc, cfg)
    case 'checkpoint_corrupt': case 'restore_failed': return fallBackCheckpoint(e, taskId, inc)
    case 'unverified_termination': {
      const r = await reconcileSlot(e, { reason: 'WORKER_TERMINATED', taskId })
      if (r.cleared) { succeeded(L, taskId, bucket); clearIncident(L, taskId); return { progressed: true, action: 'termination_verified' } }
      if (r.held) return heldForOwner(e, taskId, inc, r.problems ?? []) // Gamma S9 (N1): the stop waits on held work: the owner's decision, never an exhausted "isolation unproven"
      return { progressed: true, action: 'termination_still_unverified' } // the slot stays held; the next attempt waits for its back-off
    }
    case 'provider_unavailable': case 'network_unavailable':
      e.applyWait(taskId, { kind: 'wait', state: 'waiting_external', reason: 'NETWORK_UNAVAILABLE', eligible_at: a.next_at, codes: [inc.code ?? `PROVIDER.${inc.kind.toUpperCase()}`] })
      clearIncident(L, taskId); return { progressed: true, action: 'waiting_external' }
    case 'worker_held': return workerHeld(e, taskId, inc)
    case 'disk_pressure': {
      const freed = await diskPressureCleanup(e)
      L.recordRecovery(taskId, 'disk_pressure_cleanup', { freed })
      clearIncident(L, taskId)
      if (!freed.length) e.applyWait(taskId, { kind: 'wait', state: 'waiting_resources', reason: 'DISK_PRESSURE', eligible_at: a.next_at, codes: ['RESOURCE.DISK_LOW'] })
      return { progressed: true, action: 'disk_pressure_handled' }
    }
    default: return { progressed: false }
  }
}

function exhausted(e, taskId, inc, a) {
  const L = e.ledger
  L.recordRecovery(taskId, 'recovery_circuit_open', { incident: inc.kind, attempts: a.attempts, reopen_at: a.next_at })
  clearIncident(L, taskId)
  if (inc.kind === 'unverified_termination') {
    // the worker can be proven neither alive-and-reattachable nor stopped: that is an isolation fact only the owner can resolve (one package); the slot stays held meanwhile
    e.applyWait(taskId, { kind: 'blocked', reason: 'ISOLATION_UNPROVEN', codes: ['ISOLATION.WORKER_TERMINATION_UNPROVABLE'] })
    return { progressed: true, action: 'blocked_isolation_unproven' }
  }
  suspendTechnically(e, taskId, { cause: `RECOVERY_EXHAUSTED:${BUCKET[inc.kind]}`, stage: inc.stage, codes: [inc.code ?? inc.kind] })
  return { progressed: true, action: 'technically_suspended' }
}

/** Preserve → quarantine → verify golden → reprovision. Work that cannot be preserved is NEVER discarded. */
async function replaceWorker(e, taskId, inc, cfg) {
  const L = e.ledger; const A = e.adapters; const lease = L.leaseOfTask(taskId)
  if (lease) { const r = await reconcileSlot(e, { reason: 'WORKER_TERMINATED', taskId }); if (!r.cleared) return r.held ? heldForOwner(e, taskId, inc, r.problems ?? []) : { progressed: true, action: 'replacement_waits_for_verified_termination' } } // rule (1); Gamma S9 (N1): held work waits for the owner
  // Gamma S8 (R1/C1): the overlay and the guest disk are SHARED by every task the worker hosts, and the next boot wipes every worktree: EVERY hosted task is preserved (uncommitted work + unpublished commits, a
  // verified checkpoint each) and CONFIRMED by the worker before anything is stopped or reprovisioned (worker-custody.mjs). A transient refusal waits for the back-off; anything else is a durable worker hold.
  let keptId = null; let problems = []
  if (e.mode === 'live' || typeof A.git.hostedWorktrees === 'function') {
    const w = await preserveWorkerWide(e, { reason: `WORKER_REPLACEMENT:${inc.kind}`, initiator: taskId })
    if (!w.ok && w.transient) { L.recordRecovery(taskId, 'worker_replacement_waits_for_preservation', { code: w.code, affected: w.failures.length }); return { progressed: true, action: 'replacement_waits_for_preservation' } }
    if (!w.ok) problems = [...new Set(w.failures.map((f) => f.code))]
    else keptId = w.preserved.find((p) => p.task_id === taskId)?.checkpoint_id ?? null
  } else {
    // SIMULATED worker only (explicitly: no custody journal; its commits live outside the overlay, sim-adapters.mjs): the incident task's own preservation, as before
    const cap = await captureWork(e, taskId, null, { commits: true })
    const kept = persistCheckpoint(e, taskId, cap, { reason: `WORKER_REPLACEMENT:${inc.kind}`, stage: inc.stage, force: true })
    if (!kept.ok || (!kept.recorded && cap.worktree === 'unknown')) problems = kept.problems ?? ['CAPTURE.WORKTREE_STATE_UNKNOWN']
    else keptId = kept.id ?? null
  }
  if (problems.length) {
    quarantine(L, { taskId, kind: 'worker', ref: inc.detail?.overlay ?? 'task-overlay', reason: 'WORK_PRESERVATION_UNVERIFIED', evidence: { problems: problems.slice(0, 5), incident: inc.kind } })
    // Gamma S9 (N1): work an ENDED instance left unpreserved is released only by the OWNER (the worker custody journal): the task is HELD for that decision — never cooled down and retried into recovery exhaustion
    if (problems.includes('WORKER.PRIOR_WORK_UNPRESERVED')) return heldForOwner(e, taskId, inc, problems)
    clearIncident(L, taskId)
    suspendTechnically(e, taskId, { cause: 'WORK_PRESERVATION_UNVERIFIED', stage: inc.stage, codes: [...problems.slice(0, 3), inc.kind],
      howToResume: 'The shared worker could not be replaced safely: the work of at least one task it hosts (uncommitted files or unpublished commits) could not be preserved as a VERIFIED checkpoint confirmed by the worker, so the worker was kept INTACT under a durable worker hold (no boot, stop-and-reprovision or replacement runs over that work; the codes name why). Extract or discard that work deliberately (owner), then resume the task.' })
    return { progressed: true, action: 'quarantined_intact' }
  }
  quarantine(L, { taskId, kind: 'worker_overlay', ref: inc.detail?.overlay ?? 'task-overlay', reason: inc.code ?? inc.kind, evidence: { preserved_checkpoint: keptId } })
  const g = await goldenVerified(e, taskId)
  if (g.held) return { progressed: true, action: 'replacement_waits_for_activation' }
  if (!g.ok) return goldenBlocked(e, taskId, g.code)
  // V3 activation INT-04: in LIVE mode the worker being replaced must be proven stopped by the HOST (the VM's own job emptied under the pinned native helper) before a replacement is provisioned; a guest
  // statement never suffices. The work was already preserved above; the incident stays pending and retries after its back-off.
  if (e.mode === 'live') {
    let s = null; try { s = await A.worker.stopWorker?.({ lease: null }) } catch { s = null }
    if (s?.verified !== true || s?.host !== true) { L.recordRecovery(taskId, 'worker_replacement_host_termination_unverified', { code: s?.code ?? 'RECOVERY.HOST_TERMINATION_UNVERIFIED', incident: inc.kind }); return { progressed: true, action: 'replacement_waits_for_verified_termination' } }
  }
  let r = null; try { r = await A.worker.reprovisionOverlay?.({ taskId, golden_sha256: g.sha256 }) } catch { r = null }
  if (r?.ok !== true) { L.recordRecovery(taskId, 'worker_reprovision_failed', { code: r?.code ?? 'UNKNOWN' }); return { progressed: true, action: 'reprovision_failed_backoff' } } // the incident stays pending: next attempt after back-off
  succeeded(L, taskId, 'worker_replace'); clearIncident(L, taskId)
  L.recordRecovery(taskId, 'worker_replaced', { from_golden: g.sha256, preserved_checkpoint: keptId, incident: inc.kind })
  return { progressed: true, action: 'worker_replaced' }
}

/**
 * Gamma S9 (N1) — work under a durable WORKER HOLD (preserveWorkerWide refused permanently: preserveWorkerWide/holdWorker recorded it on every affected task) is resolved only by the OWNER (extraction, or the
 * custody release for work an ended instance left unpreserved). The task waits BLOCKED for that decision, naming the original incident and the refusal codes — never cooled down and retried into recovery exhaustion.
 */
function heldForOwner(e, taskId, inc, problems) {
  clearIncident(e.ledger, taskId)
  e.applyWait(taskId, { kind: 'blocked', reason: 'OWNER_DECISION_REQUIRED', codes: [problems.includes('WORKER.PRIOR_WORK_UNPRESERVED') ? 'OWNER_WORKER_CUSTODY_RELEASE_REQUIRED' : 'OWNER_WORKER_HOLD_DECISION_REQUIRED', ...problems.slice(0, 3), String(inc.code ?? inc.kind)] })
  return { progressed: true, action: 'blocked_worker_held' }
}

/**
 * Gamma S8 (R1/C1) — the worker REFUSED A BOOT (ensure_worker WORKER.PRIOR_WORK_UNPRESERVED): an earlier instance ended (supervisor restart, host interruption, a stop) while work on its disk was not preserved, and
 * booting would wipe it. Nothing automatic can resolve that. The truth is recorded ONCE per ended instance for every affected task — its last RECOVERABLE verified checkpoint, and that the work after it was never
 * durably captured by the controller and exists only on the retained, un-booted worker disk — the controller-side hold is recorded, and the task waits for the OWNER (extract the work, or release it in the worker's
 * custody journal: the documented owner procedure, WorkerCustody.ownerRelease run by the owner in the worker account with the supervisor service stopped; no CLI, no port). Never claimed recovered.
 */
async function workerHeld(e, taskId, inc) {
  const L = e.ledger; let inv = null
  try { inv = await e.adapters.git.hostedWorktrees?.() } catch { inv = null }
  const prior = inv?.ok ? inv.prior : null; const unpreserved = Array.isArray(prior?.unpreserved) ? prior.unpreserved : []
  if (prior && !L.meta(`worker_held_recorded:${prior.instance_id}`)) {
    for (const t of unpreserved.slice(0, 50)) {
      if (!L.getTask(t)) continue
      const cp = L.latestCheckpoint(t, { verifiedOnly: true })
      L.recordRecovery(t, 'work_not_durably_captured', { worker_instance: prior.instance_id, instance_end: prior.reason, last_recoverable_checkpoint: cp?.checkpoint_id ?? null, last_checkpoint_commits: !!cp?.payload?.commits,
        retained: 'only on the retained, un-booted worker disk (owner extraction or release)', recovered: false })
    }
    holdWorker(e, { reason: `PRIOR_INSTANCE_WORK_UNPRESERVED:${prior.reason}`, failures: unpreserved.map((t) => ({ task_id: t, code: 'WORKER.PRIOR_WORK_UNPRESERVED' })), initiator: taskId })
    L.setMeta(`worker_held_recorded:${prior.instance_id}`, '1')
  }
  clearIncident(L, taskId)
  e.applyWait(taskId, { kind: 'blocked', reason: 'OWNER_DECISION_REQUIRED', codes: ['OWNER_WORKER_CUSTODY_RELEASE_REQUIRED', String(inc.code ?? 'WORKER.PRIOR_WORK_UNPRESERVED')] })
  return { progressed: true, action: 'blocked_worker_held' }
}

/** A corrupt or unrestorable checkpoint is quarantined and DE-VERIFIED (never deleted); recovery falls back to the newest checkpoint that still verifies. */
function fallBackCheckpoint(e, taskId, inc) {
  const L = e.ledger; const resolve = snapshotDirResolver(e.snapshotRoot)
  const cps = L.db.prepare('SELECT checkpoint_id FROM checkpoints WHERE task_id=? AND verified=1 ORDER BY seq DESC').all(taskId).map((r) => r.checkpoint_id)
  const bad = inc.detail?.checkpoint_id ?? null
  for (const id of cps) {
    const v = id === bad ? { ok: false, problems: [inc.code ?? 'CHECKPOINT.RESTORE_FAILED'] } : verifyCheckpoint(L, id, { snapshotDir: resolve })
    const tolerable = v.ok || v.problems.every((p) => ['CHECKPOINT.STALE_FENCING_TOKEN', 'CHECKPOINT.WRONG_STAGE'].includes(p))
    if (tolerable) { succeeded(L, taskId, 'checkpoint_restore'); clearIncident(L, taskId); L.recordRecovery(taskId, 'checkpoint_fallback', { using: id, quarantined: cps.slice(0, cps.indexOf(id)) }); return { progressed: true, action: 'checkpoint_fallback' } }
    L.db.prepare('UPDATE checkpoints SET verified=0 WHERE checkpoint_id=?').run(id)
    quarantine(L, { taskId, kind: 'checkpoint', ref: id, reason: v.problems[0] ?? 'CHECKPOINT.CORRUPT', evidence: { problems: v.problems.slice(0, 5) } })
  }
  clearIncident(L, taskId)
  // no checkpoint verifies: the committed work on the task branch is still the recovery source; record it, do not invent one
  L.recordRecovery(taskId, 'checkpoint_none_recoverable', { resume_from: 'committed task branch' })
  return { progressed: true, action: 'resume_from_branch' }
}

/** Disk pressure: clean ONLY task-owned, cleanable resources of tasks that are finished (handoff-ready) or cancelled, through the cleanup authority. */
export async function diskPressureCleanup(e) {
  const L = e.ledger; const A = e.adapters; const freed = []
  if (!A.cleanup || !A.procFacts) return freed
  for (const row of L.db.prepare('SELECT task_id FROM tasks WHERE handoff_ready=1 OR cancelled=1 ORDER BY task_id').all()) {
    const p = await planTaskCleanup(e, row.task_id, { procFacts: A.procFacts, kinds: ['snapshot', 'log', 'temp_dir', 'worker_overlay'] })
    if (!p.ok || !p.plan.allowed.length) continue
    const r = await executeCleanup(e, p, { executor: A.cleanup, dryRun: false })
    freed.push(...(r.results ?? []).filter((x) => x.status === 'verified').map((x) => x.id))
  }
  return freed
}
