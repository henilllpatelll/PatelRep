// Developer Harness V3 (D3.9-C) — PROCESS IDENTITY and VERIFIED TERMINATION for a supervised child, for CONTROLLED FIXTURES. SIMULATED-level evidence: the live worker is a QEMU VM under its own account (G-WORKER-ACCOUNT)
// supervised through a Windows Job Object (KILL_ON_JOB_CLOSE + a wait on the job), which Node cannot create (reviewed native helper, doc 63 §3). What this module establishes is the RULE and its fixture proof:
//   * a recorded PID is never trusted alone: identity = (pid, spawn time, image, argument digest, supervisor-minted id);
//   * TERMINATION is proven only when BOTH hold: the supervisor's OWN child handle reported the exit (an `exit` event — not a kill request, a timeout, a lease expiry, a cancellation or a recorded shutdown) AND a
//     re-query shows no live process under that pid; the proof object is minted here (module-private brand) and a look-alike is refused by verifyTerminationProof();
//   * until the proof exists the answer is `unproven` and the caller RETAINS the exclusion (never releases on a request or a timeout).
import { execFile, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'

const PROOFS = new WeakSet()
const pidGone = (pid) => { try { process.kill(pid, 0); return false } catch (e) { return e?.code === 'ESRCH' } } // EPERM = exists
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

export class ProcessSupervisor {
  #children = new Map()
  /** @param {{command:string, args?:string[], id:string, env?:object, cwd?:string}} o  @returns {{ok:true, identity:object}|{ok:false, code:string}} */
  spawn({ command, args = [], id, env = {}, cwd = undefined }) {
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,60}$/.test(String(id)) || this.#children.has(id)) return { ok: false, code: 'PROCESS.BAD_OR_DUPLICATE_ID' }
    const child = spawn(command, args, { env, cwd, stdio: 'ignore', detached: process.platform !== 'win32', windowsHide: true })
    if (!Number.isSafeInteger(child.pid)) return { ok: false, code: 'PROCESS.SPAWN_FAILED' }
    const rec = { child, exit: null, identity: Object.freeze({ id, pid: child.pid, started_at: Date.now(), image: command, args_digest: createHash('sha256').update(JSON.stringify(args)).digest('hex') }) }
    child.once('exit', (code, signal) => { rec.exit = Object.freeze({ code, signal, at: Date.now() }) }); child.once('error', () => { rec.exit ??= Object.freeze({ code: null, signal: 'SPAWN_ERROR', at: Date.now() }) })
    this.#children.set(id, rec); return { ok: true, identity: rec.identity }
  }
  /** Shutdown / test cleanup: SIGKILL every child that has not exited (best effort, synchronous; NOT a termination proof). */
  killAllNow() { for (const r of this.#children.values()) if (r.exit === null) { try { process.kill(r.identity.pid, 'SIGKILL') } catch { /* already gone */ } } }
  /** The process is alive as far as THIS supervisor knows (its own handle, then a pid re-query). */
  alive(id) { const r = this.#children.get(id); return !!r && r.exit === null && !pidGone(r.identity.pid) }
  /**
   * Terminate the whole tree and prove it. @returns {Promise<{ok:true, proof:object}|{ok:false, code:'PROCESS.TERMINATION_UNPROVEN'|'PROCESS.UNKNOWN', detail?:object}>}
   * A call that returns before the exit event + pid-gone proof is `unproven`: the caller keeps the exclusion.
   */
  async terminate(id, { waitMs = 8000, kill = null } = {}) {
    const r = this.#children.get(id); if (!r) return { ok: false, code: 'PROCESS.UNKNOWN' }
    if (r.exit === null && kill) await kill(r.identity) // a caller-supplied kill (tests: one that does NOTHING, to prove that a kill REQUEST is not termination)
    else if (r.exit === null) {
      if (process.platform === 'win32') await new Promise((done) => execFile(process.env.SystemRoot ? `${process.env.SystemRoot}\\System32\\taskkill.exe` : 'taskkill.exe', ['/PID', String(r.identity.pid), '/T', '/F'], { windowsHide: true }, () => done()))
      else { try { process.kill(-r.identity.pid, 'SIGKILL') } catch { try { process.kill(r.identity.pid, 'SIGKILL') } catch { /* already gone */ } } }
    }
    const until = Date.now() + waitMs; while (r.exit === null && Date.now() < until) await sleep(20)
    while (!pidGone(r.identity.pid) && Date.now() < until) await sleep(20)
    if (r.exit === null || !pidGone(r.identity.pid)) return { ok: false, code: 'PROCESS.TERMINATION_UNPROVEN', detail: { exit_event_seen: r.exit !== null, pid_gone: pidGone(r.identity.pid) } }
    const proof = Object.freeze({ identity: r.identity, exit: r.exit, pid_gone: true, observed_by: 'supervisor_child_handle', proven_at: Date.now() }); PROOFS.add(proof); return { ok: true, proof }
  }
}
/** Only a proof MINTED by a supervisor (a module-private brand) counts; an object literal, a copy or a claim of exit does not. */
export const verifyTerminationProof = (p) => !!p && PROOFS.has(p) && p.pid_gone === true && p.exit != null && pidGone(p.identity.pid)
