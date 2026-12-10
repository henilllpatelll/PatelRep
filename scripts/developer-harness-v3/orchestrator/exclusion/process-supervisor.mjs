// Developer Harness V3 (D3.9-C, remediated D3.9-R A6) — PROCESS IDENTITY, SUPERVISED LIFECYCLE and VERIFIED TERMINATION for a supervised child, for CONTROLLED FIXTURES. SIMULATED-level evidence: the live worker is a QEMU
// VM under its own account (G-WORKER-ACCOUNT) supervised through a Windows Job Object (KILL_ON_JOB_CLOSE + a wait on the job), which Node cannot create (reviewed native helper, doc 63 §3; contract in
// exclusion/native-job-contract.mjs, NOT installed). What this module establishes is the RULE and its fixture proof:
//   * a recorded PID is never trusted alone: identity = (pid, spawn time, image, argument digest, supervisor-minted id);
//   * SPAWN is supervised (review SEC-06 / TRU-6): the child's `error` listener is attached BEFORE anything else, so a missing executable, a refused spawn or a synchronous spawn exception is a recorded
//     `spawn_failed` state — it can never escape as an unhandled `error` event and crash the controller;
//   * every child has an explicit LIFECYCLE (review TRU-7) — spawn_attempted, spawn_failed, running, cancellation_requested, root_exited — and the facts that are NOT available from Node stay explicit:
//     `descendants: 'unverified'` and `native_container: 'unavailable'`. A root PID exit (and a best-effort `taskkill /T`) is never presented as whole-tree termination;
//   * ROOT termination is proven only when BOTH hold: the supervisor's OWN child handle reported the exit (an `exit` event — not a kill request, a timeout, a lease expiry, a cancellation or a recorded shutdown) AND a
//     re-query shows no live process under that pid; the proof object is minted here (module-private brand) and a look-alike is refused by verifyTerminationProof();
//   * TREE termination (what releasing an exclusion or a resource needs) requires a native-container proof; verifyTreeTerminationProof() is therefore FALSE for every proof this module can mint. Until it is true the
//     caller RETAINS ownership (never releases on a request, a timeout or a root exit) and reconciles external effects separately.
import { execFile, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'

const PROOFS = new WeakSet()
const pidGone = (pid) => { try { process.kill(pid, 0); return false } catch (e) { return e?.code === 'ESRCH' } } // EPERM = exists
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
export const PROCESS_STATES = Object.freeze(['spawn_attempted', 'spawn_failed', 'running', 'cancellation_requested', 'root_exited'])
const code = (e) => String(e?.code ?? 'ERROR').replace(/[^A-Z0-9_]/gi, '').slice(0, 30)

export class ProcessSupervisor {
  #children = new Map()
  /** @param {{command:string, args?:string[], id:string, env?:object, cwd?:string}} o  @returns {{ok:true, identity:object}|{ok:false, code:string}} */
  spawn({ command, args = [], id, env = {}, cwd = undefined }) {
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,60}$/.test(String(id)) || this.#children.has(id)) return { ok: false, code: 'PROCESS.BAD_OR_DUPLICATE_ID' }
    const rec = { child: null, exit: null, state: 'spawn_attempted', spawnError: null, identity: null, cancelRequestedAt: null }
    this.#children.set(id, rec) // the attempt is recorded BEFORE the OS call: a failure is a state of this record, not a lost event
    let child
    try { child = spawn(command, args, { env, cwd, stdio: 'ignore', detached: process.platform !== 'win32', windowsHide: true }) } catch (e) { rec.state = 'spawn_failed'; rec.spawnError = code(e); return { ok: false, code: 'PROCESS.SPAWN_FAILED', detail: rec.spawnError } }
    child.on('error', (e) => { rec.spawnError ??= code(e); if (rec.state === 'spawn_attempted' || rec.state === 'spawn_failed') rec.state = 'spawn_failed'; else rec.exit ??= Object.freeze({ code: null, signal: 'CHILD_ERROR', at: Date.now() }) }) // attached FIRST: never unhandled
    rec.child = child
    if (!Number.isSafeInteger(child.pid)) { rec.state = 'spawn_failed'; return { ok: false, code: 'PROCESS.SPAWN_FAILED' } } // the `error` event (ENOENT ...) arrives later and lands on the listener above
    rec.identity = Object.freeze({ id, pid: child.pid, started_at: Date.now(), image: command, args_digest: createHash('sha256').update(JSON.stringify(args)).digest('hex') }); rec.state = 'running'
    child.once('exit', (c, signal) => { rec.exit = Object.freeze({ code: c, signal, at: Date.now() }); rec.state = 'root_exited' })
    return { ok: true, identity: rec.identity }
  }
  /** The supervised lifecycle of `id` as THIS supervisor knows it. Descendants and the native container are never claimed. */
  describe(id) {
    const r = this.#children.get(id); if (!r) return { known: false }
    return Object.freeze({ known: true, state: r.state, spawn_error: r.spawnError, cancellation_requested: r.cancelRequestedAt !== null, root_exited: r.exit !== null, descendants: 'unverified', native_container: 'unavailable', effects: 'not_reconciled_here' })
  }
  /** Shutdown / test cleanup: SIGKILL every child that has not exited (best effort, synchronous; NOT a termination proof). */
  killAllNow() { for (const r of this.#children.values()) if (r.exit === null && r.identity) { try { process.kill(r.identity.pid, 'SIGKILL') } catch { /* already gone */ } } }
  /** The process is alive as far as THIS supervisor knows (its own handle, then a pid re-query). */
  alive(id) { const r = this.#children.get(id); return !!r && !!r.identity && r.exit === null && !pidGone(r.identity.pid) }
  /**
   * Terminate the ROOT and prove ROOT termination. @returns {Promise<{ok:true, proof:object}|{ok:false, code:'PROCESS.TERMINATION_UNPROVEN'|'PROCESS.UNKNOWN'|'PROCESS.NEVER_STARTED', detail?:object}>}
   * `ok` proves the ROOT only (proof.scope = 'root_process', proof.descendants = 'unverified'). A call that returns before the exit event + pid-gone proof is `unproven`: the caller keeps the exclusion.
   */
  async terminate(id, { waitMs = 8000, kill = null } = {}) {
    const r = this.#children.get(id); if (!r) return { ok: false, code: 'PROCESS.UNKNOWN' }
    if (!r.identity) return { ok: false, code: 'PROCESS.NEVER_STARTED', detail: { state: r.state, spawn_error: r.spawnError } } // nothing ran under a pid we could prove: there is nothing to terminate and nothing to release on this basis
    r.cancelRequestedAt ??= Date.now(); if (r.state === 'running') r.state = 'cancellation_requested'
    if (r.exit === null && kill) await kill(r.identity) // a caller-supplied kill (tests: one that does NOTHING, to prove that a kill REQUEST is not termination)
    else if (r.exit === null) {
      if (process.platform === 'win32') await new Promise((done) => execFile(process.env.SystemRoot ? `${process.env.SystemRoot}\\System32\\taskkill.exe` : 'taskkill.exe', ['/PID', String(r.identity.pid), '/T', '/F'], { windowsHide: true }, () => done()))
      else { try { process.kill(-r.identity.pid, 'SIGKILL') } catch { try { process.kill(r.identity.pid, 'SIGKILL') } catch { /* already gone */ } } }
    }
    const until = Date.now() + waitMs; while (r.exit === null && Date.now() < until) await sleep(20)
    while (!pidGone(r.identity.pid) && Date.now() < until) await sleep(20)
    if (r.exit === null || !pidGone(r.identity.pid)) return { ok: false, code: 'PROCESS.TERMINATION_UNPROVEN', detail: { exit_event_seen: r.exit !== null, pid_gone: pidGone(r.identity.pid) } }
    const proof = Object.freeze({ identity: r.identity, exit: r.exit, pid_gone: true, observed_by: 'supervisor_child_handle', proven_at: Date.now(), scope: 'root_process', descendants: 'unverified', native_container: 'unavailable' }); PROOFS.add(proof); return { ok: true, proof }
  }
}
/** Only a proof MINTED by a supervisor (a module-private brand) counts; an object literal, a copy or a claim of exit does not. Proves the ROOT process only. */
export const verifyTerminationProof = (p) => !!p && PROOFS.has(p) && p.pid_gone === true && p.exit != null && pidGone(p.identity.pid)
/** WHOLE-TREE termination (the basis for releasing an exclusion or a resource): needs a native-container proof (native-job-contract.mjs). No such proof can be minted here, so this is false for every input today. */
export const verifyTreeTerminationProof = (p) => verifyTerminationProof(p) && p.scope === 'native_container' && p.descendants === 'terminated_verified'
