// Developer Harness V3 (D3.4) — restart / recovery. Reuses the D3.3 `recoveryDecision` (host-fact liveness, PID-reuse and unknown-liveness fail-closed)
// and ADDS what D3.3 left declarative: the mandatory guest cleanup (kill the worker's processes, then verify) BEFORE a lease is superseded or any new
// session is admitted. Nothing the old session reported is believed; only host facts and the verified cleanup count. Unrelated processes are never touched
// (the adapters only know task-owned supervisor/guest worker processes — `terminate_unowned_processes` is a prohibited action in the contract).
import { existsSync } from 'node:fs'
import { acquireLock, releaseLock } from '../lib/atomic.mjs'
import { captureWork, persistCheckpoint } from './preserve.mjs'
import { isPidAlive } from '../runtime/launcher.mjs'
import { recoveryDecision } from '../runtime/worker-lifecycle.mjs'
import { markDispatchedAsUncertain, requeueClaimedOutbox } from './ledger/intents.mjs'
import { checkNotRolledBack } from './ledger/disaster-recovery.mjs'
import { Ledger } from './ledger/ledger.mjs'
import { armHeldExclusion, checkExclusion } from './exclusion/trusted-exclusion.mjs'

/**
 * Resolve the reasoning slot if it is held. Fail closed: on any doubt the slot stays held and NO session starts. EVIDENCE MUST BE EXPLICIT: a liveness probe that throws or reports unknown,
 * a cleanup/stop/process-verification result that is missing or is not exactly `verified: true` — none of these is ever treated as "cleaned up".
 * The dead session's uncommitted work is captured BEFORE the lease is superseded and its checkpoint commits IN THE SAME TRANSACTION as the supersession, so there is no instant at which the
 * slot is free but the work is not durable.
 * @returns {Promise<{cleared:boolean, code?:string, decision?:string, new_fencing_token?:number}>}
 */
export async function reconcileSlot(e, { reason = 'HOST_RESTARTED', taskId = null, lease = null } = {}) {
  const L = e.ledger; const A = e.adapters
  // D3.5: recovery is TASK-SCOPED. `lease` / `taskId` name the lease to reconcile; without either, the single live lease is meant (D3.4 single slot). With several live leases and no
  // name nothing is guessed: each must be reconciled by name (engine.reconcileOrphans and recoverOnStart do exactly that).
  if (!lease && !taskId && L.liveLeases().length > 1) return { cleared: false, code: 'RECOVERY.LEASE_REQUIRED', decision: 'investigate' }
  const holder = lease ? L.liveLeases().find((x) => x.lease_id === lease.lease_id) ?? null : taskId ? L.leaseOfTask(taskId) : L.slotHolder()
  if (!holder) return { cleared: true }
  const w = { lease: holder } // the worker adapter is told WHICH execution's worker to inspect or stop; it must never act on another slot's worker
  let facts = null
  try { facts = await A.worker.liveness(w) } catch { facts = null }
  if (!facts || typeof facts !== 'object' || typeof facts.liveness !== 'object' || facts.liveness === null) {
    L.recordRecovery(holder.task_id, 'recovery_investigate', { codes: ['RECOVERY.LIVENESS_UNAVAILABLE'] }); return { cleared: false, code: 'RECOVERY.LIVENESS_UNAVAILABLE', decision: 'investigate' }
  }
  const leaseFacts = { expires_at: new Date(holder.expires_at).toISOString(), fencing_token: holder.fencing_token }
  const d = recoveryDecision({ record: facts.record, lease: leaseFacts, liveness: facts.liveness, now: L.now() })
  if (d.action === 'investigate') { L.recordRecovery(holder.task_id, 'recovery_investigate', { codes: d.codes }); return { cleared: false, code: d.codes[0], decision: d.action } }
  // The task is shown as recovering BEFORE the lease is superseded, so a crash between the two is still found in `worker_recovery`.
  const t = L.getTask(holder.task_id)
  if (!t.lifecycle.resume_to && t.state !== 'completed') L.transition(holder.task_id, 'worker_recovery', { reason_code: reason === 'HOST_RESTARTED' ? 'HOST_RESTARTED' : 'WORKER_TERMINATED' })
  // V3 activation INT-04 (R-C3): in LIVE mode a session is never abandoned (lease superseded) or replaced on a guest statement. The HOST must prove the termination: the worker VM's own job (stop) or the
  // session's own job (`terminateSession`, bound to this execution) emptied under the pinned native helper (live adapters return `host:true` only for such a proof). Simulated mode is unchanged.
  const live = e.mode === 'live'
  let verified = false; let hostProof = false
  try {
    if (d.action === 'terminate' || d.action === 'mark_exited') { const s = await A.worker.stopWorker?.(w); verified = s?.verified === true; hostProof = verified && s?.host === true }
    else {
      if (live) { const h = await A.worker.terminateSession?.(holder); hostProof = h?.verified === true && h?.host === true }
      // 'reattach' / 'none': the session under the OLD lease must be dead before the new lease exists — kill, then independently verify that no worker process remains
      verified = (!live || hostProof) && (await A.worker.cleanupGuest?.(w))?.verified === true && (await A.worker.verifyNoWorkerProcesses?.(w))?.verified === true
    }
  } catch { verified = false }
  if (live && !hostProof) { L.recordRecovery(holder.task_id, 'recovery_host_termination_unverified', { decision: d.action, codes: ['RECOVERY.HOST_TERMINATION_UNVERIFIED'] }); return { cleared: false, code: 'RECOVERY.HOST_TERMINATION_UNVERIFIED', decision: d.action } }
  const lc = reason === 'HOST_RESTARTED' ? 'HOST_RESTARTED' : 'WORKER_TERMINATED'
  const stage = L.getExecution(holder.execution_id)?.stage ?? null
  const cap = verified ? await captureWork(e, holder.task_id, null) : null // only a verified-dead session leaves a quiescent tree to read
  e.hook('before_lease_supersede', { taskId: holder.task_id })
  const r = L.supersedeLease({ guestCleanupVerified: verified, reason: lc, leaseId: holder.lease_id, alsoOnSuperseded: () => {
    if (!cap) return null
    try { return persistCheckpoint(e, holder.task_id, cap, { reason: 'CRASH_RECOVERY', stage, carry: true }) } catch (err) { L.recordRecovery(holder.task_id, 'uncommitted_work_not_preserved', { error: String(err?.message).slice(0, 80) }); return null }
  } })
  if (!r.ok) return { cleared: false, code: r.code, decision: d.action }
  e.hook('after_lease_superseded', { taskId: holder.task_id })
  L.recordRecovery(holder.task_id, 'worker_recovered', { decision: d.action, codes: d.codes, new_fencing_token: r.new_fencing_token })
  return { cleared: true, decision: d.action, new_fencing_token: r.new_fencing_token }
}

/**
 * D3.9-R2 (R-D38-8) — the start-up TRUST CHECKS that precede every authoritative start-up mutation (uncertain marking, outbox requeue, tick meta, lease reconciliation):
 *   (1) EXCLUSION: an exclusion minted by the trusted module that verifies NOW, and THIS ledger handle ARMED by it (Ledger.open({ authorize }) / armHeldExclusion — also how a never-fenced ledger is fenced on its first
 *       start); (2) CONTAINMENT: the emergency switch read and not engaged; (3) RESTORE: the restore seal gate verified (an unrestored ledger passes; a restored one only with its admitted, verifying seal).
 * `startup` = { exclusion, containment, sealGate, simulated }. Without it only a TEMPORARY ledger (Ledger.isTempLedgerPath: the historical fixtures) may start (START.TRUST_CONTROLS_REQUIRED otherwise).
 * @returns {{ok:true}|{ok:false, code:string}}  (2) and (3) are async and run after (1): their own records are written under the armed exclusion.
 */
export function startupExclusionCheck(L, startup) {
  if (!startup) return Ledger.isTempLedgerPath(L.file ?? null) ? { ok: true, unchecked: true } : { ok: false, code: 'START.TRUST_CONTROLS_REQUIRED' }
  const x = checkExclusion(startup.exclusion, { simulated: startup.simulated === true, prefix: 'START' }); if (!x.ok) return x
  let armed = false; try { armed = L.fenceState().state === 'armed' } catch { armed = false }
  return armed ? { ok: true } : { ok: false, code: 'START.LEDGER_NOT_ARMED' }
}
/**
 * D3.9-R2 (R-D38-8) — the SUPPORTED start-up open: the ledger (brand-new, never fenced, or fenced) is opened with an AUTHORIZED exclusion that arms the handle before any migration or authority write. `lock` = a HELD
 * kernel lock, `issuer` = the independent generation issuer (live: not provisioned — B-INFRA — so a live start stays impossible, fail closed). @returns {{ok:true, ledger, exclusion, disarm}|{ok:false, code}}
 */
export function openLedgerForStart(file, { lock, issuer, holder = 'controller', clock = Date.now, generationAuthority = null }) {
  let armed = null; let fail = null
  const authorize = (h) => { const a = armHeldExclusion(h, lock, { holder, issuer }); if (a.ok) armed = a; else fail = a.code }
  let L; try { L = Ledger.open(file, { clock, authorize, ...(generationAuthority ? { generationAuthority } : {}) }) } catch (e) { return { ok: false, code: fail ?? String(e?.code ?? e?.message ?? 'START.OPEN_FAILED').slice(0, 60) } }
  if (!armed || fail) { L.close(); return { ok: false, code: fail ?? 'START.LEDGER_NOT_ARMED' } }
  return { ok: true, ledger: L, exclusion: armed.exclusion, generation: armed.generation, disarm: armed.disarm }
}
async function startupTrustChecks(startup) {
  for (const [name, g] of [['containment', startup.containment], ['sealGate', startup.sealGate]]) {
    if (!g || typeof g.ensure !== 'function') return { ok: false, code: `START.${name === 'containment' ? 'CONTAINMENT' : 'RESTORE_SEAL'}_NOT_CONFIGURED` }
    let r; try { r = await g.ensure() } catch { r = { ok: false, code: `START.${name === 'containment' ? 'CONTAINMENT' : 'RESTORE_SEAL'}_UNAVAILABLE` } }
    if (r?.ok !== true) return { ok: false, code: String(r?.code ?? 'START.TRUST_CHECK_FAILED').slice(0, 60) }
  }
  return { ok: true }
}

/** Controller start-up: single controller (OS-level lock), uncertain effects, unacknowledged outbox, orphaned reasoning slot. */
export async function recoverOnStart(e, { lockFile, isHolderAlive = (rec) => isPidAlive(rec.pid), witness = null, startup = null }) {
  const L = e.ledger
  if (witness) { const g = checkNotRolledBack(L, witness); if (!g.ok) return { ok: false, code: g.code } }
  if (L.file && L.file !== ':memory:' && existsSync(`${L.file}.restore-journal.json`)) return { ok: false, code: 'RESTORE.JOURNAL_PENDING' } // review S-4: an unsealed restore is completed by recoverLedger, never run // D3.5 (review CR-9): a ledger behind a trusted witness never runs
  const ex = startupExclusionCheck(L, startup); if (!ex.ok) return { ok: false, code: ex.code } // D3.9-R2 (R-D38-8): nothing is written before the exclusion is proven
  const lock = acquireLock(lockFile, { execution_id: 'controller', acquired_at: new Date(L.now()).toISOString() }, { isHolderAlive })
  if (!lock.ok) return { ok: false, code: lock.code }
  if (startup) { const t = await startupTrustChecks(startup); if (!t.ok) { releaseLock(lockFile, { execution_id: 'controller' }); return { ok: false, code: t.code } } } // containment and restore admission BEFORE any start-up mutation
  const uncertain = markDispatchedAsUncertain(L)
  const requeued = requeueClaimedOutbox(L)
  const prevTick = Number(L.meta('last_tick_at') ?? 0); const now = L.now()
  const clockJump = prevTick && (now < prevTick || now - prevTick > (e.cfg.maxClockGapMs ?? 6 * 3600_000))
  if (clockJump) L.recordRecovery(null, 'clock_jump', { previous: prevTick, now })
  L.setMeta('last_tick_at', now)
  // regardless of lease expiry: the previous controller is gone, so EVERY live lease is an orphan; each is reconciled on its own (task-scoped), none is guessed
  const slots = []
  for (const l of L.liveLeases()) slots.push({ task_id: l.task_id, lease_id: l.lease_id, ...(await reconcileSlot(e, { reason: 'HOST_RESTARTED', lease: l })) })
  const slot = slots.find((x) => !x.cleared) ?? slots[0] ?? { cleared: true }
  return { ok: true, uncertain_intents: uncertain, outbox_requeued: requeued, clock_jump: !!clockJump, slot, slots, release: () => releaseLock(lockFile, { execution_id: 'controller' }) }
}
