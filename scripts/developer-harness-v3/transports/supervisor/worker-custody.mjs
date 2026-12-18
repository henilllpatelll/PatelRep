// Developer Harness V3 (Gamma Session 8, R1/C1) — the WORKER CUSTODY JOURNAL: the worker account's own durable record of which task worktrees the guest holds and whether each one's CURRENT state
// is preserved in the controller's custody. Why it exists: the guest's task worktrees live under /home/worker, which the root sanitizer (infra/cloud-init.mjs SANITIZER_PY) wipes at EVERY boot, and a
// supervisor restart kills the VM (KILL_ON_JOB_CLOSE). So a VM stop is not what destroys work — the NEXT BOOT (or an overlay reprovision followed by one) is. This journal makes that moment safe:
//   * every operation that can change a guest worktree marks it (or, for a session or test unit, which can write anywhere in the tasks root, EVERY hosted worktree) DIRTY, durably, BEFORE it runs;
//   * a worktree is PRESERVED only after the supervisor itself re-measured it (base, worker head, the controller's safe set under the task scope) and found exactly the checkpoint the controller
//     names (supervisor-handlers.mjs `confirm_preserved`); any later write makes it dirty again;
//   * an instance that ENDS (a stop, a lost VM, a supervisor restart found at load) carries its not-preserved tasks forward as `prior.unpreserved`, and while that list is not empty NO BOOT and NO
//     REPROVISION happens on this worker (the disk keeps the work, un-booted, for the owner): durable across controller and supervisor restarts, independent of any controller record;
//   * only the OWNER clears unpreserved work (ownerRelease: the documented owner procedure — with the supervisor service stopped, in the worker account, after extracting or deliberately abandoning the
//     retained work; there is no CLI and no port operation for it), stating what is acknowledged; the controller cannot.
// The journal is a write-temp + fsync + rename JSON file in the worker account's own state directory (lib/atomic.mjs), created once by the owner's provisioning (WorkerCustody.initialize): a missing or
// corrupt journal is refused (never treated as "nothing hosted"). Acceptance-task worktrees (acceptance-scope.mjs) are owner-run, disposable and never count as unpreserved production work.
// Gamma S9 (Q3): every change is written durably FIRST and only then becomes this process's state, so a failed write changes nothing (a retried mark is written again, never skipped as "already so").
// Gamma S9 (Q2): `epoch` advances on every attempt to mark a worktree changed; a preservation is recorded only if nothing was marked since its measurement began.
import { existsSync } from 'node:fs'
import { atomicWriteJson, readJsonState } from '../../lib/atomic.mjs'
import { isAcceptanceTask } from '../acceptance-scope.mjs'

export const CUSTODY_SCHEMA = 'patelrep.developer-harness-v3.worker-custody'
export const CUSTODY_LIMITS = Object.freeze({ maxWorktrees: 200, maxReleases: 50, maxNote: 300 })
const ID = /^[A-Za-z0-9._:-]{1,100}$/
const HEX64 = /^[0-9a-f]{64}$/
const plain = (x) => x !== null && typeof x === 'object' && !Array.isArray(x) && Object.getPrototypeOf(x) === Object.prototype
const fail = (code) => Object.assign(new Error(code), { code })
const okInt = (n) => Number.isSafeInteger(n) && n >= 0

function validState(s) {
  if (!plain(s) || s.schema !== CUSTODY_SCHEMA || s.version !== 1) return false
  if (!(s.instance === null || (plain(s.instance) && ID.test(s.instance.id ?? '') && okInt(s.instance.booted_at)))) return false
  if (!plain(s.worktrees) || Object.keys(s.worktrees).length > CUSTODY_LIMITS.maxWorktrees) return false
  for (const [t, w] of Object.entries(s.worktrees)) {
    if (!ID.test(t) || !plain(w) || !['dirty', 'preserved'].includes(w.state) || !okInt(w.at)) return false
    if (w.state === 'preserved' && !(plain(w.preserved) && HEX64.test(w.preserved.fingerprint ?? '') && (w.preserved.checkpoint_digest === null || HEX64.test(w.preserved.checkpoint_digest ?? '')))) return false
  }
  if (!(s.prior === null || (plain(s.prior) && ID.test(s.prior.instance_id ?? '') && okInt(s.prior.ended_at) && typeof s.prior.reason === 'string' && Array.isArray(s.prior.unpreserved) && s.prior.unpreserved.every((t) => ID.test(t))))) return false
  return Array.isArray(s.releases) && s.releases.length <= CUSTODY_LIMITS.maxReleases
}

export class WorkerCustody {
  #epoch = 0
  /** The owner's provisioning step (once, in the worker account's state directory): an empty journal. Refuses to overwrite an existing one. */
  static initialize(file, { clock = Date.now } = {}) {
    if (typeof file !== 'string' || !file) throw fail('CUSTODY.FILE_REQUIRED')
    if (existsSync(file)) throw fail('CUSTODY.ALREADY_INITIALIZED')
    atomicWriteJson(file, { schema: CUSTODY_SCHEMA, version: 1, initialized_at: clock(), instance: null, worktrees: {}, prior: null, releases: [] })
  }

  /** @param {string} file  @param {{clock?:()=>number, disposable?:(taskId:string)=>boolean}} [o] */
  constructor(file, { clock = Date.now, disposable = isAcceptanceTask } = {}) {
    const r = readJsonState(file, validState)
    if (!r.ok) throw fail(r.code === 'STATE.ABSENT' ? 'CUSTODY.NOT_INITIALIZED' : 'CUSTODY.CORRUPT')
    this.file = file; this.clock = clock; this.disposable = disposable; this.s = r.value
    // an instance still marked live when this process starts ended with the previous supervisor (its job closed, the VM was killed): it ended UNCLEANLY, and its not-preserved work stays on the disk
    if (this.s.instance !== null) this.endInstance({ reason: 'SUPERVISOR_RESTART' })
  }
  /** durable FIRST, then this process's state (Gamma S9, Q3); throws: the caller's effect then never runs (every mark is written BEFORE the effect) and nothing here changed */
  #commit(next) { atomicWriteJson(this.file, next); this.s = next }
  #draft() { return structuredClone(this.s) }
  /** advances on EVERY register / dirtyAll attempt, changed or not (Gamma S9, Q2): a confirmation measured before it is stale */
  get epoch() { return this.#epoch }

  /** May a VM boot (or an overlay be reprovisioned) now? Never while an ended instance left work that was not preserved. */
  bootAllowed() {
    const p = this.s.prior; const open = p ? p.unpreserved : []
    return open.length ? { ok: false, code: 'WORKER.PRIOR_WORK_UNPRESERVED', instance_id: p.instance_id, unpreserved: open.length, reason: p.reason } : { ok: true }
  }
  /** A NEW instance is about to boot (recorded BEFORE the boot: the boot wipes every worktree of an earlier one). */
  booted(instanceId) {
    if (!ID.test(instanceId ?? '')) throw fail('CUSTODY.INSTANCE_ID_INVALID')
    if (this.s.instance !== null) this.endInstance({ reason: 'SUPERSEDED_BY_BOOT' }) // an instance never ended explicitly is ended (with its unpreserved work) before anything is decided
    if (!this.bootAllowed().ok) throw fail('WORKER.PRIOR_WORK_UNPRESERVED')
    this.#commit({ ...this.#draft(), instance: { id: instanceId, booted_at: this.clock() }, worktrees: {}, prior: null })
  }
  get instanceId() { return this.s.instance?.id ?? null }
  /** task ids whose worktree the CURRENT instance holds (created through this supervisor) */
  hosting() { return Object.keys(this.s.worktrees) }
  /** a worktree is created (or restored, reset or converged) for `taskId`: hosted and dirty, written before the effect */
  register(taskId) {
    if (!ID.test(taskId ?? '')) throw fail('CUSTODY.TASK_ID_INVALID')
    if (this.s.instance === null) throw fail('CUSTODY.NO_INSTANCE')
    if (!Object.hasOwn(this.s.worktrees, taskId) && Object.keys(this.s.worktrees).length >= CUSTODY_LIMITS.maxWorktrees) throw fail('CUSTODY.TOO_MANY_WORKTREES')
    this.#epoch += 1
    const n = this.#draft(); n.worktrees[taskId] = { state: 'dirty', at: this.clock() }; this.#commit(n)
  }
  /** every hosted worktree may change (a session or test unit runs as the guest worker, which can write anywhere in the tasks root): all dirty, written before the effect */
  dirtyAll() {
    this.#epoch += 1
    const n = this.#draft(); const at = this.clock(); let changed = false
    for (const [t, w] of Object.entries(n.worktrees)) if (w.state !== 'dirty') { n.worktrees[t] = { state: 'dirty', at }; changed = true }
    if (changed) this.#commit(n)
  }
  /** the supervisor re-measured `taskId` and it IS the checkpoint the controller holds — measured from `epoch` on, with nothing marked changed since (Gamma S9, Q2) */
  preserved(taskId, { fingerprint, checkpoint_digest = null, epoch }) {
    if (!Object.hasOwn(this.s.worktrees, taskId)) throw fail('CUSTODY.TASK_NOT_HOSTED')
    if (!HEX64.test(fingerprint ?? '') || !(checkpoint_digest === null || HEX64.test(checkpoint_digest))) throw fail('CUSTODY.PRESERVATION_INVALID')
    if (epoch !== this.#epoch) throw fail('CUSTODY.CHANGED_SINCE_MEASUREMENT')
    const n = this.#draft(); n.worktrees[taskId] = { state: 'preserved', at: this.clock(), preserved: { fingerprint, checkpoint_digest } }; this.#commit(n)
  }
  /** The current instance ended (stopped, lost, or found live at start-up). Its worktrees are gone at the next boot; those NOT preserved stay `prior.unpreserved` (the boot gate). Idempotent. */
  endInstance({ reason = 'STOPPED' } = {}) {
    if (this.s.instance === null) return this.s.prior
    const unpreserved = Object.entries(this.s.worktrees).filter(([t, w]) => w.state !== 'preserved' && !this.disposable(t)).map(([t]) => t).sort()
    // a later end never forgets earlier unpreserved work (a boot clears `prior` only when it was allowed, i.e. after the owner's release)
    const earlier = this.s.prior?.unpreserved ?? []
    this.#commit({ ...this.#draft(), prior: { instance_id: this.s.instance.id, ended_at: this.clock(), reason: String(reason).slice(0, 60), unpreserved: [...new Set([...earlier, ...unpreserved])].sort() }, instance: null, worktrees: {} })
    return this.s.prior
  }
  /**
   * The OWNER's disposition of work an ended instance left unpreserved (extracted from the retained disk, or deliberately abandoned): only the named tasks of exactly that instance; recorded with the
   * owner's note. The controller has no path to this (it is not an operation of any port).
   */
  ownerRelease({ instance_id, tasks, note }) {
    const p = this.s.prior; if (!p || p.instance_id !== instance_id) throw fail('CUSTODY.RELEASE_INSTANCE_MISMATCH')
    if (!Array.isArray(tasks) || !tasks.length || !tasks.every((t) => p.unpreserved.includes(t))) throw fail('CUSTODY.RELEASE_TASKS_NOT_UNPRESERVED')
    if (typeof note !== 'string' || note.trim().length < 8) throw fail('CUSTODY.RELEASE_NOTE_REQUIRED')
    const n = this.#draft(); n.prior.unpreserved = p.unpreserved.filter((t) => !tasks.includes(t))
    n.releases = [...n.releases, { at: this.clock(), instance_id, tasks: [...tasks].sort(), note: note.slice(0, CUSTODY_LIMITS.maxNote) }].slice(-CUSTODY_LIMITS.maxReleases)
    this.#commit(n); return { remaining: n.prior.unpreserved.length }
  }
  /** what the controller may read (worker_git.hosted_worktrees): no content, ids and states only */
  inventory() {
    const p = this.s.prior
    return { instance_id: this.instanceId, tasks: Object.entries(this.s.worktrees).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([task_id, w]) => ({ task_id, state: w.state, checkpoint_digest: w.preserved?.checkpoint_digest ?? null, disposable: this.disposable(task_id) === true })),
      prior: p ? { instance_id: p.instance_id, reason: p.reason, ended_at: p.ended_at, unpreserved: [...p.unpreserved] } : null }
  }
}
