// Developer Harness V3 (Gamma Session 8, R1/C1) — WORKER-WIDE PRESERVATION, controller side. The worker VM and its guest disk are SHARED by every task it hosts: a replacement, a reconciliation stop or a
// reprovision affects all of them, and the next boot's root sanitizer wipes every task worktree (transports/supervisor/worker-custody.mjs explains why). So before ANY controlled destructive worker operation the
// controller preserves EVERY hosted task, not only the one whose incident triggered it:
//   1. the worker's OWN custody inventory names the hosted worktrees (never the controller's guess); an entry this ledger does not know is never assumed disposable (acceptance worktrees are marked by the worker);
//   2. each task's uncommitted scoped work AND unpublished commits are captured fail-closed (preserve.mjs captureWork `commits: true`: unknown head / worktree state = error; the history judged in the worker),
//      persisted as a VERIFIED checkpoint (stage-bound only for a task that is in a session stage), and
//   3. the WORKER re-measures that worktree against exactly that checkpoint (worker_git.confirm_preserved) and records it preserved in its journal.
// Anything short of positive evidence for every hosted task is a refusal: a TRANSIENT one (a unit or test still running, a transport failure) waits for its back-off; a PERMANENT one (unpreservable or over-bound
// work, an unsafe history, an unknown task) places a durable WORKER HOLD — the worker itself then refuses every boot and reprovision over that work — and records it on every affected task, truthfully.
// The simulated worker has no custody journal: its overlay never held the commits (sim-adapters.mjs), so simulation keeps the per-task preservation of the incident task only (explicitly `simulated`).
import { captureWork, persistCheckpoint } from './preserve.mjs'
import { activationEnded } from './suspension.mjs'

const TRANSIENT = /(^|:)(SUPERVISOR\.(SESSION_ACTIVE|TESTS_ACTIVE|ACCEPTANCE_WINDOW_ACTIVE)|LIVE\.TRANSPORT_FAILED|ADAPTER\.TRANSPORT_FAILED|LIVE\.PORT_MISSING:.*|GENERATION\.[A-Z_]+)$/ // a transport failure (also wrapped by a capture) waits; a content refusal holds
const SESSION_STAGES = Object.freeze(['planning', 'implementing', 'fixing'])
export const WORKER_HOLD_META = 'worker_hold'

/** the stage a worker-wide checkpoint is bound to: the task's own session stage (in a stage, or the one it resumes to), else none (stage-agnostic) */
const stageOf = (t) => (SESSION_STAGES.includes(t.state) ? t.state : SESSION_STAGES.includes(t.lifecycle?.resume_to) ? t.lifecycle.resume_to : null)
/** the identity the worker re-measures (the checkpoint's own payload: base, manifest head, worker head, the snapshot digest, the preserved commits) */
export const preservationIdentity = (cp) => ({ checkpoint_digest: cp.payload_digest, base_sha: cp.payload.base_sha, head_sha: cp.payload.head_sha ?? null, worker_head_sha: cp.payload.worker_head_sha ?? null,
  snapshot_digest: cp.payload.snapshot?.digest ?? null, commits: cp.payload.commits ? { sha256: cp.payload.commits.sha256, bytes: cp.payload.commits.bytes } : null })

/** @returns {object|null} the durable controller-side record of the current worker hold */
export const workerHold = (L) => { try { return JSON.parse(L.meta(WORKER_HOLD_META) ?? 'null') } catch { return { corrupt: true } } }

/**
 * Preserve every task the worker hosts, with the worker's confirmation, before a destructive worker operation.
 * @param {object} e engine  @param {{reason:string, initiator?:string|null}} o
 * @returns {Promise<{ok:true, preserved:object[], simulated?:boolean}|{ok:false, transient:boolean, code:string, failures:{task_id:string, code:string}[], preserved:object[]}>}
 */
export async function preserveWorkerWide(e, { reason, initiator = null }) {
  const L = e.ledger; const g = e.adapters.git
  if (typeof g.hostedWorktrees !== 'function' || typeof g.confirmPreserved !== 'function') {
    if (e.mode === 'live') return { ok: false, transient: false, code: 'CUSTODY.NOT_SUPPORTED', failures: [{ task_id: initiator ?? '-', code: 'CUSTODY.NOT_SUPPORTED' }], preserved: [] }
    return { ok: true, simulated: true, preserved: [] }
  }
  let inv = null; try { inv = await g.hostedWorktrees() } catch { inv = null }
  if (!inv?.ok || !Array.isArray(inv.tasks) || !(inv.prior === null || Array.isArray(inv.prior?.unpreserved))) { const code = String(inv?.code ?? 'CUSTODY.INVENTORY_UNAVAILABLE'); return { ok: false, transient: activationEnded(e) || TRANSIENT.test(code), code, failures: [{ task_id: initiator ?? '-', code }], preserved: [] } }
  const failures = []; const preserved = []
  // Gamma S9 (N1): an empty CURRENT inventory proves nothing about the disk. Work an ENDED instance left unpreserved (a stop, a lost or unverified VM, a supervisor restart) is still on it, the worker refuses
  // every boot and reprovision over it, and only the OWNER can release it: each such task is a PERMANENT preservation failure (a durable hold and a record on that task), never "preserved", never a resolved hold
  for (const t of inv.prior?.unpreserved ?? []) failures.push({ task_id: t, code: 'WORKER.PRIOR_WORK_UNPRESERVED' })
  for (const h of inv.tasks) {
    if (h.disposable === true) continue // an owner-run acceptance worktree (the worker's own classification)
    const t = L.getTask(h.task_id)
    if (!t) { failures.push({ task_id: h.task_id, code: 'CUSTODY.TASK_UNKNOWN' }); continue } // never assumed disposable
    if (h.state === 'preserved' && (h.checkpoint_digest === null || L.db.prepare('SELECT 1 FROM checkpoints WHERE task_id=? AND payload_digest=? AND verified=1').get(h.task_id, h.checkpoint_digest))) { preserved.push({ task_id: h.task_id, checkpoint_digest: h.checkpoint_digest, unchanged: true }); continue }
    const cap = await captureWork(e, h.task_id, null, { commits: true })
    const kept = persistCheckpoint(e, h.task_id, cap, { reason: `WORKER_PRESERVATION:${reason}`, stage: stageOf(t), force: true })
    if (!kept.ok) { failures.push({ task_id: h.task_id, code: String(kept.problems?.[0] ?? 'CHECKPOINT.NOT_VERIFIED') }); continue }
    const cp = kept.recorded && kept.id ? L.getCheckpoint(kept.id) : null
    // nothing to record = a clean worktree on the task base (no snapshot, no commits): the worker confirms exactly that
    const claim = cp ? preservationIdentity(cp) : { checkpoint_digest: null, base_sha: t.base_sha, head_sha: t.head_sha ?? null, worker_head_sha: cap.workerHead, snapshot_digest: null, commits: null }
    let c = null; try { c = await g.confirmPreserved(t, claim) } catch { c = null }
    if (c?.ok !== true) { failures.push({ task_id: h.task_id, code: String(c?.code ?? 'CUSTODY.CONFIRMATION_UNAVAILABLE') }); continue }
    preserved.push({ task_id: h.task_id, checkpoint_digest: claim.checkpoint_digest, checkpoint_id: cp?.checkpoint_id ?? null })
  }
  if (failures.length) {
    const transient = activationEnded(e) || failures.every( // a refusal after the activation ended says nothing about the work: never a durable hold
     (f) => TRANSIENT.test(f.code))
    if (!transient) holdWorker(e, { reason, failures, initiator })
    return { ok: false, transient, code: failures[0].code, failures, preserved }
  }
  if (workerHold(L)) { L.db.prepare('DELETE FROM meta WHERE key=?').run(WORKER_HOLD_META); L.recordRecovery(initiator, 'worker_hold_resolved', { reason, tasks: preserved.length }) } // positive evidence for every hosted task, and no ended instance's work outstanding
  L.recordRecovery(initiator, 'worker_work_preserved', { reason, tasks: preserved.map((p) => p.task_id).slice(0, 50), count: preserved.length })
  return { ok: true, preserved }
}

/**
 * A durable WORKER HOLD: the controller's record (the enforcement is the worker's own journal), and a truthful record on every task whose work could not be preserved. Gamma S9 (N1): a later refusal ADDS to an
 * existing hold — the first cause of every task already held (its original refusal code) and the hold's original reason are kept, never overwritten by a later, more generic one.
 */
export function holdWorker(e, { reason, failures, initiator = null }) {
  const L = e.ledger; const prev = workerHold(L); const kept = Array.isArray(prev?.tasks) ? prev.tasks : []
  const tasks = [...kept, ...failures.filter((f) => !kept.some((k) => k.task_id === f.task_id)).map((f) => ({ task_id: f.task_id, code: f.code }))].slice(0, 50)
  L.setMeta(WORKER_HOLD_META, JSON.stringify({ at: prev?.at ?? L.now(), reason: prev?.reason ?? String(reason).slice(0, 80), initiator: prev ? prev.initiator ?? null : initiator, ...(prev ? { last_at: L.now(), last_reason: String(reason).slice(0, 80) } : {}), tasks }))
  for (const f of failures.slice(0, 50)) if (L.getTask(f.task_id)) L.recordRecovery(f.task_id, 'worker_held_work_unpreserved', { reason: String(reason).slice(0, 80), code: f.code, initiator })
  if (initiator && !failures.some((f) => f.task_id === initiator)) L.recordRecovery(initiator, 'worker_held_work_unpreserved', { reason: String(reason).slice(0, 80), code: failures[0]?.code ?? null, affected: failures.length })
}
