// Developer Harness V3 (D3.9-D) — LIVE ADAPTER PORTS and the TRUSTED ASSEMBLY decision. The ports state, as code, what each live adapter may do (credential role, operation allowlist, read / write, the activation gates
// it needs) and `PortRuntime` is the ONE enforcement wrapper every live adapter must sit behind; the real transport (HTTP client, VM supervisor ...) is a separate, not-yet-written module (G-LIVE-ADAPTER). Today:
//   * `createLivePort()` — the only factory production code may use — binds the REAL activation register and the real milestone ceiling: no milestone is active, so every call is `ADAPTER.INACTIVE` and the transport is NEVER touched;
//   * this module imports NO network, process or file-system module (a boundary test scans `orchestrator/live/**` for them): it cannot reach an external effect by itself;
//   * `PortRuntime` always enforces the REAL register; tests exercise the enforcement logic with a synthetic register only through a subclass in tests/support (INT-03), which can never mint a real-port admission.
// Doc 94: an operation runs only while the milestone of ITS class is active (milestones.mjs, milestone-state.mjs) under the activation source the port was made with; the source is asked again on every call, so an expired,
// replaced or deleted activation record stops the next call. An operation above the ceiling is refused whatever the register, the policy or a record says.
// `evaluateAssembly()` is the pure decision a future live assembly must pass (exclusion, runtime pin, gates, ports); `assembleTrusted()` runs it against the REAL environment and therefore refuses.
import { GATES } from '../activation-gates.mjs'
import { CONTAINMENT_BRAND, EFFECT_GATE_BRAND, INSTALLED_ACTIVATION_BRAND } from '../effects/brands.mjs'
import { START_MILESTONE, gateSatisfiedUnder, milestoneActive, milestoneState, refusalsOf } from '../milestone-state.mjs'
import { classOf, portsWithinCeiling } from '../milestones.mjs'
import { digestOf } from '../../lib/canonical.mjs'
import { validateRuntime } from './trusted-runtime.mjs'

const op = (effect) => Object.freeze({ effect })
const R = op('read'); const W = op('write')
/** port id -> { role (the ONLY credential scope it accepts), ops, gates (activation gates that must be satisfied before it may run) }. An operation may name further gates of its own (`gates` beside its effect). */
export const LIVE_PORTS = Object.freeze({
  session_execution: Object.freeze({ role: 'worker_supervisor', ops: Object.freeze({ start_session: W, renew_context: W, checkpoint: W, stop_session: W, run_unit: W, session_notes: R, put_prompt_chunk: W }), gates: Object.freeze(['G-LIVE-ADAPTER', 'G-WORKER-ACCOUNT', 'G-FULL-WORKER', 'G-EGRESS-FIREWALL', 'G-PROVIDER-AUTH']) }),
  // V3 activation Track C (live assembly): the worker-side surfaces the engine's adapter contract needs, each behind its own allowlist. Independent review sessions have their OWN port and credential role
  // (`review_supervisor`): a review unit can never be started through the implementing session's port, and the review guard (review-independence.mjs) checks freshness and read-only state on every unit.
  review_execution: Object.freeze({ role: 'review_supervisor', ops: Object.freeze({ run_review_unit: W, terminate_review: W, put_prompt_chunk: W }), gates: Object.freeze(['G-LIVE-ADAPTER', 'G-WORKER-ACCOUNT', 'G-FULL-WORKER', 'G-EGRESS-FIREWALL', 'G-PROVIDER-AUTH']) }),
  worker_lifecycle: Object.freeze({ role: 'worker_supervisor', ops: Object.freeze({ ensure_worker: W, worker_attestation: R, worker_liveness: R, terminate_session: W, cleanup_guest: W, verify_no_worker_processes: R, stop_worker: W, verify_golden: R, rebuild_golden_candidate: W, reprovision_overlay: W }), gates: Object.freeze(['G-LIVE-ADAPTER', 'G-WORKER-ACCOUNT', 'G-FULL-WORKER', 'G-EGRESS-FIREWALL', 'G-ATTESTATION']) }),
  // Gamma closeout §3: capture_commits (the unpublished guest commits, bundled before an overlay is replaced), put_restore_chunk + restore_replacement (a checkpoint's own artifacts into a REPLACED worker only)
  // Gamma S8 (R1/C1): confirm_preserved (the worker re-measures a worktree against the checkpoint the controller holds and records it preserved in its custody journal) and hosted_worktrees (that journal's inventory)
  worker_git: Object.freeze({ role: 'worker_supervisor', ops: Object.freeze({ prepare_worktree: W, worktree_state: R, worker_head: R, capture_snapshot: R, capture_commits: R, confirm_preserved: W, hosted_worktrees: R, put_restore_chunk: W, restore_replacement: W, derive_candidate: R, tree_digest_after_review: R }), gates: Object.freeze(['G-LIVE-ADAPTER', 'G-WORKER-ACCOUNT', 'G-TRUSTED-GIT']) }),
  worker_tests: Object.freeze({ role: 'worker_supervisor', ops: Object.freeze({ run_tests: W, verify_tests_stopped: R, test_units: R, run_test_unit: W }), gates: Object.freeze(['G-LIVE-ADAPTER', 'G-WORKER-ACCOUNT', 'G-FULL-WORKER']) }),
  owner_notifier: Object.freeze({ role: 'notifier', ops: Object.freeze({ send_notice: W }), gates: Object.freeze(['G-TELEGRAM-LIVE']) }),
  remote_reader: Object.freeze({ role: 'delivery_verifier', ops: Object.freeze({ read_view: R, read_job_log: R }), gates: Object.freeze(['G-REMOTE-READER', 'G-ISSUER-INDEPENDENT-FACTS', 'G-ISSUER-ACCOUNTS']) }),
  publisher: Object.freeze({ role: 'publisher', ops: Object.freeze({ push_ref: W, create_pull: W, update_pull: W, mark_ready: W, rerun_failed_jobs: W, dispatch_staging: W }), gates: Object.freeze(['G-PUBLISHER-CREDENTIAL', 'G-LIVE-ADAPTER', 'G-DELIVERY-AUTHORITY']) }),
  ci_observer: Object.freeze({ role: 'delivery_verifier', ops: Object.freeze({ read_checks: R, read_run_attempt: R, read_jobs: R }), gates: Object.freeze(['G-REMOTE-READER']) }),
  staging_observer: Object.freeze({ role: 'delivery_verifier', ops: Object.freeze({ read_staging_runs: R, read_candidate_context: R }), gates: Object.freeze(['G-REMOTE-READER']) }),
  merger: Object.freeze({ role: 'merge', ops: Object.freeze({ merge_pull: W }), gates: Object.freeze(['G-MERGER-CREDENTIAL', 'G-MERGE-RELEASE-AUTHORITY', 'G-MERGE-STRATEGY-VERIFIED', 'G-CONTROLLER-EXCLUSION']) }),
  release_range: Object.freeze({ role: 'delivery_verifier', ops: Object.freeze({ read_commits: R, read_main: R }), gates: Object.freeze(['G-REMOTE-READER', 'G-ISSUER-INDEPENDENT-FACTS']) }),
  releaser: Object.freeze({ role: 'production_release', ops: Object.freeze({ dispatch_workflow: W }), gates: Object.freeze(['G-RELEASER-CREDENTIAL', 'G-RELEASE-WORKFLOW-V3-MODE', 'G-MERGE-RELEASE-AUTHORITY', 'G-RELEASE-RECOVERY-AUTHORITY', 'G-CONTROLLER-EXCLUSION']) }),
  recovery: Object.freeze({ role: 'production_recovery', ops: Object.freeze({ dispatch_workflow: W }), gates: Object.freeze(['G-RECOVERY-CREDENTIAL', 'G-RELEASE-WORKFLOW-V3-MODE', 'G-LIVE-RECOVERY-ADAPTERS', 'G-MERGE-RELEASE-AUTHORITY', 'G-RELEASE-RECOVERY-AUTHORITY', 'G-CONTROLLER-EXCLUSION']) }),
  production_reader: Object.freeze({ role: 'delivery_verifier', ops: Object.freeze({ read_runs: R, read_artifacts: R, read_runtime: R }), gates: Object.freeze(['G-PRODUCTION-READER']) }),
  // doc 94 section 2: making and checking a backup gives no power, so only the RESTORE waits for the independent freshness witness
  backup_restore: Object.freeze({ role: 'controller', ops: Object.freeze({ create_backup: W, verify_backup: R, restore_backup: Object.freeze({ effect: 'write', gates: Object.freeze(['G-LEDGER-FRESHNESS-WITNESS']) }) }), gates: Object.freeze(['G-CONTROLLER-EXCLUSION']) }),
  evidence_capture: Object.freeze({ role: 'delivery_verifier', ops: Object.freeze({ capture_evidence: R }), gates: Object.freeze(['G-ISSUER-ACCOUNTS', 'G-ISSUER-KEYS']) }),
  maintenance_shutdown: Object.freeze({ role: 'controller', ops: Object.freeze({ maintenance_tick: W, shutdown: W }), gates: Object.freeze(['G-CONTROLLER-EXCLUSION', 'G-LIVE-ADAPTER']) }),
})
const ASSEMBLY_KEYS = Object.freeze(['exclusion', 'runtime', 'ports', 'effectGate', 'activation']) // `runtime` = the owner PIN (the assembly validates it ITSELF); `effectGate` = the mandatory gate (A1); `activation` = the source of the activation record (doc 94)
const MINTED_PORTS = new WeakSet() // D3.9-R A5 (SEC-15): only a port made by createLivePort is a port; a self-declared `{kind:'live'}` is not
const MAX_ARGS_BYTES = 64 * 1024
const plain = (x) => x !== null && typeof x === 'object' && !Array.isArray(x) && Object.getPrototypeOf(x) === Object.prototype
const refuse = (code) => Object.assign(new Error(code), { code })

/**
 * V3 activation INT-03 — the REAL-PORT ADMISSION. A reviewed transport (the only kind that can hold a real effect: it is the IPC client of the account that owns the secret) acts only when the call carries an
 * admission minted HERE by an exact `PortRuntime` (never a subclass) bound to the REAL register, after every check passed, for that port and operation. It is single-use and cannot be constructed elsewhere: a test
 * runtime with a synthetic register (tests/support only), an injected transport or a look-alike object never carries one, so test authority can never drive a reviewed transport.
 */
const REAL_ADMISSIONS = new WeakMap() // admission -> the frozen binding (below) + {used}
/**
 * Gamma review C-2: ONE immutable, validated representation of the admitted call. The admission is bound to the port and operation, the EXACT arguments (canonical digest of the structured clone the transport
 * receives), the credential scope, the admitted generation (canonical digest; null for a read) and the INTENDED RECEIVING transport (the function this runtime hands it to). A missing or non-canonical value never binds.
 * @returns {{portId:string, op:string, args:string, scope:string, generation:string|null}|null}
 */
export function callBinding(portId, op, args, generation) {
  try { return Object.freeze({ portId, op, args: digestOf(args), scope: LIVE_PORTS[portId].role, generation: generation === undefined || generation === null ? null : digestOf(generation) }) } catch { return null }
}
const sameBinding = (a, b) => !!a && !!b && a.portId === b.portId && a.op === b.op && a.args === b.args && a.scope === b.scope && a.generation === b.generation
const mintRealAdmission = (binding, receiver) => { const a = Object.freeze({ kind: 'real_port_admission' }); REAL_ADMISSIONS.set(a, { binding, receiver, used: false }); return a }
/**
 * @param {object} admission  @param {string} portId  @param {string} op  @param {{args?:object, generation?:object, receiver?:Function}} call  what the CONSUMER actually received, and itself
 * @returns {boolean} true exactly once, for a live admission minted by the exact real-register PortRuntime for THIS port, operation, arguments, scope and generation, presented at the transport it was handed to
 */
export function consumeRealPortAdmission(admission, portId, op, { args, generation, receiver } = {}) {
  const r = admission && typeof admission === 'object' ? REAL_ADMISSIONS.get(admission) : undefined
  if (!r || r.used || typeof receiver !== 'function' || r.receiver !== receiver || !sameBinding(r.binding, callBinding(portId, op, args, generation))) return false
  r.used = true; return true
}
/** Gamma C-2: an admission lives only for its call — on return, cancellation or failure it is gone, used or not. */
const expireRealAdmission = (admission) => { if (admission) REAL_ADMISSIONS.delete(admission) }

/**
 * The enforcement wrapper. It ALWAYS reads the REAL activation register (`register()`); no register can be injected (INT-03: a synthetic register exists only in tests/support, as a subclass a boundary test confines
 * to tests, and such a subclass never mints a real-port admission).
 */
const RUNTIME_KEYS = Object.freeze(['portId', 'port', 'transport', 'fence', 'containment', 'activation'])
/** INT-03 + Gamma C-2: only the EXACT class, frozen at construction with exactly its own fields (no instance override of anything), bound to the REAL register, the reviewed port table and an activation source of the INSTALLED owner root (doc 94 D5: never a test root), may admit a reviewed transport. */
const isRealRuntime = (rt, gates) => Object.getPrototypeOf(rt) === PortRuntime.prototype && Object.isFrozen(rt) && Reflect.ownKeys(rt).length === RUNTIME_KEYS.length && RUNTIME_KEYS.every((k) => Object.hasOwn(rt, k))
  && gates === GATES && rt.port === LIVE_PORTS[rt.portId] && INSTALLED_ACTIVATION_BRAND.has(rt.activation)

export class PortRuntime {
  constructor(portId, options = {}) {
    if (!Object.hasOwn(LIVE_PORTS, portId)) throw new Error('PORT.UNKNOWN')
    if (options && Object.hasOwn(options, 'gates')) throw new Error('PORT.REGISTER_NOT_INJECTABLE')
    const { transport = null, fence = null, containment = null, activation = null } = options ?? {}
    Object.assign(this, { portId, port: LIVE_PORTS[portId], transport, fence, containment, activation })
    if (new.target === PortRuntime) Object.freeze(this) // Gamma C-2: the exact runtime cannot be re-pointed or have a method shadowed after construction (a test subclass stays extensible for its private register)
  }
  /** The activation register this runtime enforces: the REAL one. */
  register() { return GATES }
  /** Is `milestone` active under this runtime's activation source? The REAL rule: real ceiling, a current record, every gate of the milestone (a test subclass may bring its own ceiling; it never mints an admission). */
  milestoneActive(milestone, gates) { return milestoneActive(milestone, this.activation, gates) }
  /** @returns {{ok:true}|{ok:false, code:string}} every check that needs NO transport; the transport is touched only after all of them pass. */
  precheck(opName, args, { credential, generation, signal } = {}, gates = this.register()) {
    if (!Object.hasOwn(this.port.ops, opName)) return { ok: false, code: 'ADAPTER.OPERATION_NOT_ALLOWED' }
    // the milestone of THIS operation, then the gates of the port and of the operation: a capability gate (the restore witness) belongs to no milestone, so only this list holds it
    const open = [...this.port.gates, ...(this.port.ops[opName].gates ?? [])].filter((id) => !gateSatisfiedUnder(gates.find((g) => g.id === id), this.activation))
    if (this.milestoneActive(classOf('port', this.portId, opName), gates) !== true || open.length) return { ok: false, code: 'ADAPTER.INACTIVE' }
    if (typeof this.transport !== 'function') return { ok: false, code: 'ADAPTER.NO_TRANSPORT' }
    if (!plain(args) || Buffer.byteLength(JSON.stringify(args)) > MAX_ARGS_BYTES) return { ok: false, code: 'ADAPTER.BAD_ARGUMENTS' }
    if (!credential || credential.scope !== this.port.role) return { ok: false, code: 'ADAPTER.CREDENTIAL_SCOPE_MISMATCH' }
    if (this.port.ops[opName].effect === 'write') { if (!this.fence) return { ok: false, code: 'ADAPTER.NO_GENERATION_FENCE' }; const a = this.fence.admit(generation); if (!a.ok) return { ok: false, code: a.code } }
    if (this.port.ops[opName].effect === 'write') { if (!CONTAINMENT_BRAND.has(this.containment)) return { ok: false, code: 'ADAPTER.NO_CONTAINMENT' }; if (this.containment.identityBound !== true) return { ok: false, code: 'ADAPTER.CONTAINMENT_IDENTITY_UNBOUND' } /* D3.9-R2 (N-9): a live write port reads only the INTENDED switch */; let c; try { c = this.containment.guard() } catch { c = { ok: false } } if (!c?.ok) return { ok: false, code: 'ADAPTER.CONTAINMENT_ENGAGED' } } // D3.9-R A1/A5: the port reads the switch ITSELF
    if (signal?.aborted) return { ok: false, code: 'ADAPTER.ABORTED' }
    return { ok: true }
  }
  async call(opName, args, opts = {}) {
    // Gamma (pre-review L1): the register is read ONCE and the same value decides the precheck and the admission, so no instance-level `register` can answer one thing to the gates and another to INT-03
    const gates = this.register(); const real = isRealRuntime(this, gates)
    const p = this.precheck(opName, args, opts, gates); if (!p.ok) throw refuse(p.code) // the exact runtime and PortRuntime.prototype are frozen: for a real runtime this IS the reviewed method (Gamma C-2)
    // the generation token (already admitted by the controller-side fence above) travels with every WRITE so the account service's OWN durable fence can refuse a stale generation too (SEC-01…04)
    const generation = this.port.ops[opName].effect === 'write' ? opts.generation : undefined
    const sent = structuredClone(args) // the ONE representation: the admission binds exactly what the transport receives
    let admission = null
    if (real) { const b = callBinding(this.portId, opName, sent, generation); if (!b) throw refuse('ADAPTER.BAD_ARGUMENTS'); admission = mintRealAdmission(b, this.transport) }
    let r
    try { r = await this.transport(opName, sent, { signal: opts.signal, admission, ...(generation !== undefined ? { generation } : {}) }) } catch (e) { throw Object.assign(refuse(opts.signal?.aborted ? 'ADAPTER.ABORTED_IN_FLIGHT' : 'ADAPTER.TRANSPORT_FAILED'), { reset_at: Number.isSafeInteger(e?.reset_at) ? e.reset_at : null }) } // the credential is NOT forwarded: the transport owns its own secret; a transport error is sanitized (no message, no secret) and is UNCERTAIN for the caller
    finally { expireRealAdmission(admission) } // Gamma C-2: used or not, the admission never outlives this call (return, cancellation, failure)
    if (!plain(r) || !Number.isInteger(r.status) || r.status < 100 || r.status > 599) throw refuse('ADAPTER.RESPONSE_REJECTED')
    return r
  }
}
Object.freeze(PortRuntime.prototype); Object.freeze(PortRuntime) // Gamma C-2: no prototype or static patch can change a real decision (subclasses define their own members)
/** The ONLY factory production code may use: bound to the real register (no active milestone -> every call refused, the transport is never invoked). Doc 94 D6: a known port above the ceiling is never minted (an unknown one is refused at its first call, as before). */
export const createLivePort = (portId, { transport = null, fence = null, containment = null, activation = null } = {}) => { if (Object.hasOwn(LIVE_PORTS, portId) && !portsWithinCeiling().includes(portId)) throw refuse('MILESTONE.ABOVE_CEILING'); const p = Object.freeze({ port: LIVE_PORTS[portId] ?? null, call: (opName, args, opts) => new PortRuntime(portId, { transport, fence, containment, activation }).call(opName, args, opts) }); MINTED_PORTS.add(p); return p }
/** Was this port made by createLivePort (bound to the REAL activation register)? */
export const isLivePort = (p) => MINTED_PORTS.has(p)
// INT-03: the former test-only port factory (an injected register) is no longer part of this module; it lives in tests/support/inert-live-assembly.mjs, outside the production closure.

/**
 * Doc 94 D6: the ports an assembly environment handles (`env.ports`; the real environments: the ports within the ceiling), as a frozen copy. @returns {readonly string[]|null} null when there is no list, when it is
 * empty (an empty list must never be a complete assembly) or when it names an unknown or a repeated port.
 */
export function portListOf(env) {
  const ids = Array.isArray(env?.ports) ? [...env.ports] : []
  return ids.length > 0 && new Set(ids).size === ids.length && ids.every((id) => typeof id === 'string' && Object.hasOwn(LIVE_PORTS, id)) ? Object.freeze(ids) : null
}
/**
 * The pure assembly decision. `env` supplies the checks (defaults = the REAL environment). A live assembly needs: the start milestone active (doc 94), a minted `os_lock` exclusion, a validated runtime + closure, no simulated / fixture
 * dependency, every port of the environment's list present and live, and no other port. @returns {{ok:boolean, problems:string[]}} — `ok` produces a PLAN of port ids, never a constructed controller.
 */
export function evaluateAssembly(parts, env) {
  const problems = []; const p = parts && typeof parts === 'object' ? parts : {}
  problems.push(...refusalsOf(env.milestone(p.activation)))
  const x = env.exclusion(p.exclusion); if (!x.ok) problems.push(x.code)
  const r = env.runtime(p.runtime); if (!r.ok) problems.push(...r.problems)
  const eg = typeof env.effectGate === 'function' ? env.effectGate(p.effectGate, p.activation) : { ok: false, code: 'ASSEMBLY.EFFECT_GATE_UNCHECKED' }; if (!eg.ok) problems.push(eg.code)
  const listed = portListOf(env); if (!listed) problems.push('ASSEMBLY.PORT_LIST_UNCHECKED') // doc 94 D6: without a list no port is judged against it (the assembly is refused anyway)
  for (const [name, a] of Object.entries(p.ports ?? {})) { if (!Object.hasOwn(LIVE_PORTS, name)) problems.push(`ASSEMBLY.UNKNOWN_PORT:${String(name).slice(0, 30)}`); else if (listed && !listed.includes(name)) problems.push(`ASSEMBLY.PORT_ABOVE_CEILING:${name}`); else if (!a || a.simulated === true || a.kind === 'simulated' || /SIMULATED/i.test(String(a.label ?? ''))) problems.push(`ASSEMBLY.SIMULATED_PORT:${name}`); else if (env.portMinted && !env.portMinted(a)) problems.push(`ASSEMBLY.PORT_NOT_MINTED:${name}`) }
  for (const name of listed ?? []) if (!Object.hasOwn(p.ports ?? {}, name)) problems.push(`ASSEMBLY.PORT_MISSING:${name}`)
  for (const k of Object.keys(p)) if (!ASSEMBLY_KEYS.includes(k)) problems.push(`ASSEMBLY.UNKNOWN_OPTION:${String(k).slice(0, 40)}`) // deny by default: no fixture opt-out, test activation or injected evaluator can be named here, let alone accepted
  return problems.length ? { ok: false, problems } : { ok: true, problems: [], plan: listed }
}
// D3.9-R A5 (TRU-9 / SEC-15): the REAL environment establishes every fact ITSELF — it validates the runtime PIN (never a caller-authored `{ok:true}`), accepts only minted ports and a minted, NON-simulated effect gate.
const V3_ROOT = new URL('../../', import.meta.url)
const realEnv = { ports: Object.freeze(portsWithinCeiling()), milestone: (activation) => milestoneState(START_MILESTONE, activation, GATES), exclusion: () => ({ ok: false, code: 'EXCLUSION.OS_LOCK_NOT_HELD' }), // the D3.9 pure decision never accepts an exclusion; the live path is live-assembly.mjs (Gamma E-3)
  runtime: (pin) => { if (!pin || typeof pin !== 'object' || Object.hasOwn(pin, 'ok')) return { ok: false, problems: ['RUNTIME.NOT_VALIDATED'] }; const v = validateRuntime({ pin, root: decodeURIComponent(V3_ROOT.pathname.replace(/^\/([A-Za-z]:)/, '$1')) }); return v.ok ? v : { ok: false, problems: ['RUNTIME.NOT_VALIDATED', ...v.problems] } },
  effectGate: (g, activation) => (!(EFFECT_GATE_BRAND.has(g) && g.simulated === false && g.problems.length === 0) ? { ok: false, code: 'ASSEMBLY.EFFECT_GATE_NOT_TRUSTED' } : g.activation === activation ? { ok: true } : { ok: false, code: 'ASSEMBLY.EFFECT_GATE_OTHER_ACTIVATION' }), portMinted: (a) => MINTED_PORTS.has(a) }
export const assembleTrusted = (parts) => evaluateAssembly(parts, realEnv)
