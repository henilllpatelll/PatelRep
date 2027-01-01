// Developer Harness V3 (Gamma E-13; design brief 8a3f64b2…, accepted with six required corrections) — the ACCEPTANCE SCOPE: what an owner-run acceptance client may ask the account services, per gate, and the
// owner-signed GRANT that authorizes one bounded acceptance run. Pure: no I/O, no network, no process. Shared by the service-side acceptance surface (transports/acceptance-service.mjs) and the owner's client
// (ops/acceptance/acceptance-client.mjs); the SERVICE enforces it, the client only prepares requests.
//   * correction 1 — nothing here touches liveExecutionAllowed, the register, PortRuntime, adapter-ports, the engine or the launcher; there is no production admission, synthetic or otherwise;
//   * correction 2 — authority is a GRANT signed by the owner root of trust the service already pins (the signed policy's `owner_root_of_trust`), for ONE named acceptance principal (the `acceptance_client` account
//     of the signed provisioning record, never the controller or any service account): possession of the controller SID grants nothing here;
//   * correction 3 — the grant carries identifiers and exact argument digests only; facts are the services' own answers; the client never holds a credential, a trust root or a signing key;
//   * correction 4 — each gate lists exactly its ports, operations, call bounds and resource predicates; no publisher, merger, releaser, recovery, ledger-recovery or maintenance operation exists in any gate,
//     worker writes are confined to the disposable acceptance namespace AND to a worker that hosts nothing else (its actual state, never the acceptance generation number), and the notifier may send one fixed
//     acceptance notice;
//   * correction 5 — the grant binds the baseline (M*), the policy revision (R1), the runtime closure, the transport and native-helper pin sets and the principal; every call is bound to its exact arguments.
import { createPublicKey, verify as edVerify } from 'node:crypto'
import { canonicalize, digestOf } from '../lib/canonical.mjs'
import { LIVE_PORTS } from '../orchestrator/live/adapter-ports.mjs'
import { provisioningProblems } from '../orchestrator/live/custody.mjs'
import { staticNotice } from '../orchestrator/live/escalation.mjs'
import { ceilingAllows } from '../orchestrator/milestones.mjs'

export const ACCEPTANCE_GRANT_DOMAIN = 'patelrep-developer-harness-v3-acceptance-grant\n'
export const ACCEPTANCE_GRANT_SCHEMA = 'patelrep.developer-harness-v3.acceptance-grant'
export const ACCEPTANCE_ROLE = 'acceptance_client'
export const ACCEPTANCE_TASK = /^dh3-acceptance-[0-9a-f]{8,32}$/
/** an acceptance execution: `<acceptance task>-<suffix>` (bound to its task wherever the operation names both) */
export const ACCEPTANCE_EXECUTION = /^dh3-acceptance-[0-9a-f]{8,32}-[a-z0-9]{1,16}$/
export const MAX_GRANT_MS = 2 * 3600_000
const MAX_CALLS = 32
/** the one-frame request bound of an acceptance surface (here, so the client never loads the service module) */
export const ACCEPTANCE_FRAME_BYTES = 192 * 1024
/** the single notice the notifier gate may send: a STATIC notice of the controller's own grammar (escalation.mjs staticNotice; the notifier refuses anything else), never free text */
export const ACCEPTANCE_NOTICE = Object.freeze({ text: staticNotice({ kind: 'acceptance_check', code: 'ACCEPTANCE.OWNER_NOTIFICATION_CHECK' }, { live: true }) })
/** the generation number an acceptance write runs under: below every production generation, so it can never act on a production session */
export const ACCEPTANCE_GENERATION = 0
const HEX64 = /^[0-9a-f]{64}$/
const SHA40 = /^[0-9a-f]{40}$/
const SID = /^S-1-5-21-\d{1,10}-\d{1,10}-\d{1,10}-\d{1,10}$/
const ID = /^[a-z0-9][a-z0-9._-]{7,63}$/
const plain = (x) => x !== null && typeof x === 'object' && !Array.isArray(x) && Object.getPrototypeOf(x) === Object.prototype
const exact = (o, keys) => plain(o) && Object.keys(o).sort().join() === [...keys].sort().join()

/**
 * resource predicates (correction 4). They are REQUIREMENTS, never defaults: an operation that names a task must name an acceptance task, one that names an execution must name an acceptance execution of THAT
 * task, and a worker-wide operation takes exactly no arguments (what it may touch is then decided by the worker's actual state: `exclusive` below, checked by the service, never by the generation number).
 */
export const isAcceptanceTask = (t) => typeof t === 'string' && ACCEPTANCE_TASK.test(t)
const task = (a) => isAcceptanceTask(a.task_id)
const exec = (a) => typeof a.execution_id === 'string' && ACCEPTANCE_EXECUTION.test(a.execution_id) && (!Object.hasOwn(a, 'task_id') || (task(a) && a.execution_id.startsWith(`${a.task_id}-`)))
const taskExec = (a) => task(a) && exec(a)
const none = (a) => exact(a, [])
const anyRead = () => true
const op = (max, ok = anyRead) => Object.freeze({ max, ok })
/**
 * gate -> {role, ops: {port: {op: {max, ok(args)}}}}. Ports are LIVE_PORTS of the gate's service role, EXCEPT the reader's acceptance-only read surface `acceptance_reader` (two reads the reader performs
 * itself: the repository merge settings with their evaluation, and one signed non-actionable observation of main), which no controller port offers.
 */
export const ACCEPTANCE_GATES = Object.freeze({
  'G-REMOTE-READER': Object.freeze({ role: 'delivery_verifier', ops: Object.freeze({ remote_reader: Object.freeze({ read_view: op(3) }), release_range: Object.freeze({ read_main: op(3) }), ci_observer: Object.freeze({ read_checks: op(3) }) }) }),
  'G-PRODUCTION-READER': Object.freeze({ role: 'delivery_verifier', ops: Object.freeze({ production_reader: Object.freeze({ read_runs: op(3), read_runtime: op(3), read_artifacts: op(10) }), remote_reader: Object.freeze({ read_view: op(3) }) }) }),
  'G-LIVE-ADAPTER': Object.freeze({ role: 'worker_supervisor', ops: Object.freeze({
    worker_lifecycle: Object.freeze({ ensure_worker: op(1, task), worker_attestation: op(2, task), worker_liveness: op(3, none) }),
    worker_git: Object.freeze({ prepare_worktree: op(1, (a) => task(a) && a.snapshot_ref === null && a.readonly === false), worker_head: op(3, task), worktree_state: op(3, task) }),
    session_execution: Object.freeze({ start_session: op(1, (a) => taskExec(a) && a.stage === 'implementing'), put_prompt_chunk: op(16, taskExec), run_unit: op(1, (a) => taskExec(a) && a.stage === 'implementing'), checkpoint: op(2, taskExec), stop_session: op(1, taskExec), session_notes: op(2, exec) }) }) }),
  'G-LIVE-RECOVERY-ADAPTERS': Object.freeze({ role: 'worker_supervisor', ops: Object.freeze({
    worker_lifecycle: Object.freeze({ worker_liveness: op(3, none), terminate_session: op(2, exec), cleanup_guest: op(2, none), verify_no_worker_processes: op(3, none), verify_golden: op(2, none), stop_worker: op(1, none), reprovision_overlay: op(1, task), ensure_worker: op(1, task) }),
    worker_tests: Object.freeze({ test_units: op(2, task), run_test_unit: op(2, task), verify_tests_stopped: op(2, none) }) }) }),
  'G-TELEGRAM-LIVE': Object.freeze({ role: 'notifier', ops: Object.freeze({ owner_notifier: Object.freeze({ send_notice: op(1, (a) => exact(a, ['text', 'dedupe_key']) && a.text === ACCEPTANCE_NOTICE.text && /^acceptance-[0-9a-f]{16}$/.test(String(a.dedupe_key))) }) }) }),
  'G-MERGE-STRATEGY-VERIFIED': Object.freeze({ role: 'delivery_verifier', ops: Object.freeze({ acceptance_reader: Object.freeze({ read_merge_strategy: op(2) }) }) }),
  'G-INTENT-EVALUATOR': Object.freeze({ role: 'delivery_verifier', ops: Object.freeze({ acceptance_reader: Object.freeze({ observe_main: op(2) }) }) }),
})
/** operations of the acceptance-only reader surface (all reads; exact empty arguments) */
export const ACCEPTANCE_READER_OPS = Object.freeze({ read_merge_strategy: 'read', observe_main: 'read' })
/** the roles no acceptance gate may ever reach (production effects, ledger recovery, controller-local operations) — a static test checks the table never names them */
export const NEVER_ACCEPTED_ROLES = Object.freeze(['publisher', 'merge', 'production_release', 'production_recovery', 'controller'])

/**
 * @returns {{role:string, effect:'read'|'write', max:number, ok:Function, exclusive:boolean}|null} the scope of (gate, port, op), or null when the gate does not allow it. `exclusive`: every WRITE on the worker
 * (the VM and its guest are shared by whatever it hosts) runs only while the worker hosts nothing but acceptance work — the service asks the worker's own state (acceptance-service `resourceGuard`).
 */
export function acceptanceScope(gate, port, opName) {
  const g = Object.hasOwn(ACCEPTANCE_GATES, gate) ? ACCEPTANCE_GATES[gate] : null; if (!g) return null
  const ops = Object.hasOwn(g.ops, port) ? g.ops[port] : null; const s = ops && Object.hasOwn(ops, opName) ? ops[opName] : null; if (!s) return null
  if (port === 'acceptance_reader') return { role: g.role, effect: ACCEPTANCE_READER_OPS[opName] ?? 'write', max: s.max, ok: s.ok, exclusive: false }
  const def = Object.hasOwn(LIVE_PORTS, port) ? LIVE_PORTS[port] : null
  if (!def || def.role !== g.role || !Object.hasOwn(def.ops, opName) || NEVER_ACCEPTED_ROLES.includes(def.role)) return null
  const effect = def.ops[opName].effect
  return { role: g.role, effect, max: s.max, ok: s.ok, exclusive: g.role === 'worker_supervisor' && effect === 'write' }
}

/**
 * The deployment identity a grant must name: the signed policy revision (R1) and the component identities the SAME signed policy pins (runtime closure, transport pins, native helper pins).
 * @param {object} authority  a policy authority (orchestrator/live/policy-authority.mjs)
 */
export const deploymentIdentity = (authority) => Object.freeze({ policy_revision: authority.revision, runtime_closure: authority.runtimePin?.closure?.digest ?? null, transport_pins_digest: digestOf(authority.transportPins), helper_pins_digest: digestOf(authority.nativeHelpers) })
export const callDigest = (port, opName, args) => digestOf({ port, op: opName, args })
export const grantMessage = (grant) => Buffer.from(`${ACCEPTANCE_GRANT_DOMAIN}${canonicalize(grant)}`, 'utf8')
const GRANT_KEYS = ['schema', 'version', 'grant_id', 'gate', 'role', 'baseline', 'policy_revision', 'runtime_closure', 'transport_pins_digest', 'helper_pins_digest', 'principal_sid', 'not_before', 'not_after', 'calls']

/** The grant the owner signs (ops/owner-signer/grant-cli.mjs builds it; nothing here signs). @returns {object} */
export function grantTemplate({ grantId, gate, baseline, identity, principalSid, notBefore, notAfter, calls }) {
  return { schema: ACCEPTANCE_GRANT_SCHEMA, version: 1, grant_id: grantId, gate, role: ACCEPTANCE_GATES[gate]?.role ?? null, baseline, ...identity, principal_sid: principalSid, not_before: notBefore, not_after: notAfter,
    calls: calls.map((c) => ({ port: c.port, op: c.op, call_digest: callDigest(c.port, c.op, c.args) })) }
}

/**
 * The gate at or below the milestone ceiling of this code (doc 94 D6: the acceptance surface needs no activation record, but no grant reaches a gate above the ceiling), every call inside its gate, and no operation more often
 * than the gate allows. The service, the client and the signing device each run it in their own process. @returns {string|null} the refusal
 */
function callBoundsProblem(gate, calls) {
  if (!ceilingAllows('gate', gate)) return 'MILESTONE.ABOVE_CEILING'
  const counts = new Map()
  for (const c of calls) {
    const sc = acceptanceScope(gate, c.port, c.op); if (!sc) return 'ACCEPTANCE.OP_NOT_IN_GATE'
    if (c.port !== 'acceptance_reader' && !ceilingAllows('port', c.port, c.op)) return 'MILESTONE.ABOVE_CEILING' // the port operation itself must be within the ceiling too (the reader's acceptance port is no live port and has no class)
    const k = `${c.port}.${c.op}`; counts.set(k, (counts.get(k) ?? 0) + 1); if (counts.get(k) > sc.max) return 'ACCEPTANCE.CALL_BOUND_EXCEEDED'
  }
  return null
}

export const ACCEPTANCE_REQUEST_SCHEMA = 'patelrep.developer-harness-v3.acceptance-request'
const REQUEST_KEYS = ['schema', 'version', 'gate', 'baseline', 'policy_revision', 'calls']
/**
 * The REQUEST the client writes for the owner's signing device: the gate, the baseline and the calls with their ARGUMENTS (a grant holds only their digests, so nobody could read them there). It names no account, pin
 * or window: the signing device takes those from the signed policy and from the owner. Whatever the service would refuse about the calls is refused here, before the owner is asked.
 * @returns {string|null} the refusal
 */
export function acceptanceRequestProblem(r) {
  try {
    if (!exact(r, REQUEST_KEYS) || r.schema !== ACCEPTANCE_REQUEST_SCHEMA || r.version !== 1 || [r.gate, r.baseline, r.policy_revision].some((x) => typeof x !== 'string') || !SHA40.test(r.baseline) || !HEX64.test(r.policy_revision)) return 'ACCEPTANCE.REQUEST_MALFORMED'
    if (!Array.isArray(r.calls) || r.calls.length < 1 || r.calls.length > MAX_CALLS || !r.calls.every((c) => exact(c, ['port', 'op', 'args']) && typeof c.port === 'string' && typeof c.op === 'string' && plain(c.args) && HEX64.test(callDigest(c.port, c.op, c.args)))) return 'ACCEPTANCE.REQUEST_MALFORMED'
    if (!Object.hasOwn(ACCEPTANCE_GATES, r.gate)) return 'ACCEPTANCE.GATE_UNKNOWN'
    const bounds = callBoundsProblem(r.gate, r.calls); if (bounds) return bounds
    if (!r.calls.every((c) => acceptanceScope(r.gate, c.port, c.op).ok(structuredClone(c.args)) === true)) return 'ACCEPTANCE.RESOURCE_OUT_OF_SCOPE'
    return null
  } catch { return 'ACCEPTANCE.REQUEST_MALFORMED' }
}

/**
 * The service-side check of a signed grant against what the SERVICE itself pins. @param {{grant:object, signature:object}} envelope  @param {{policy:object, authority:object, role:string, baseline:string, now:number}} o
 * @returns {{ok:true, grant:object, digest:string, principal:string}|{ok:false, code:string}}
 */
export function verifyAcceptanceGrant(envelope, { policy, authority, role, baseline, now }) {
  const no = (code) => ({ ok: false, code })
  try {
    if (!exact(envelope, ['grant', 'signature'])) return no('ACCEPTANCE.GRANT_MALFORMED')
    const g = structuredClone(envelope.grant); const s = envelope.signature
    if (!exact(g, GRANT_KEYS) || g.schema !== ACCEPTANCE_GRANT_SCHEMA || g.version !== 1 || !ID.test(g.grant_id ?? '') || !Array.isArray(g.calls) || g.calls.length < 1 || g.calls.length > MAX_CALLS) return no('ACCEPTANCE.GRANT_MALFORMED')
    if (!g.calls.every((c) => exact(c, ['port', 'op', 'call_digest']) && HEX64.test(c.call_digest))) return no('ACCEPTANCE.GRANT_MALFORMED')
    if (!exact(s, ['alg', 'key_id', 'value']) || s.alg !== 'ed25519' || typeof s.value !== 'string' || !/^[A-Za-z0-9+/]{86}==$/.test(s.value)) return no('ACCEPTANCE.GRANT_MALFORMED')
    // correction 2: the ONLY grant authority is the owner root of trust the service's signed policy pins (never a key the client names or supplies)
    const root = policy?.contract?.owner_root_of_trust
    if (!plain(root) || typeof root.public_key !== 'string' || s.key_id !== root.key_id) return no('ACCEPTANCE.GRANT_NOT_OWNER_SIGNED')
    let ok = false; try { ok = edVerify(null, grantMessage(g), createPublicKey({ key: Buffer.from(root.public_key, 'base64'), format: 'der', type: 'spki' }), Buffer.from(s.value, 'base64')) } catch { ok = false }
    if (!ok) return no('ACCEPTANCE.GRANT_SIGNATURE_INVALID')
    // correction 5: the deployment this service IS
    const id = deploymentIdentity(authority)
    if (g.policy_revision !== policy.revision || g.policy_revision !== id.policy_revision) return no('ACCEPTANCE.POLICY_REVISION_MISMATCH')
    if (!SHA40.test(String(g.baseline)) || g.baseline !== baseline) return no('ACCEPTANCE.BASELINE_MISMATCH')
    if (g.runtime_closure !== id.runtime_closure) return no('ACCEPTANCE.RUNTIME_MISMATCH')
    if (g.transport_pins_digest !== id.transport_pins_digest || g.helper_pins_digest !== id.helper_pins_digest) return no('ACCEPTANCE.PINS_MISMATCH')
    if (!Number.isSafeInteger(g.not_before) || !Number.isSafeInteger(g.not_after) || g.not_after <= g.not_before || g.not_after - g.not_before > MAX_GRANT_MS) return no('ACCEPTANCE.GRANT_WINDOW_INVALID')
    if (!Number.isSafeInteger(now) || now < g.not_before || now >= g.not_after) return no('ACCEPTANCE.GRANT_NOT_CURRENT')
    // correction 4: this service's role, the gate's role, and every listed call allowed by the gate (a production effect is never listable)
    if (!Object.hasOwn(ACCEPTANCE_GATES, g.gate) || ACCEPTANCE_GATES[g.gate].role !== role || g.role !== role) return no('ACCEPTANCE.GATE_NOT_THIS_SERVICE')
    const bounds = callBoundsProblem(g.gate, g.calls); if (bounds) return no(bounds)
    // correction 2: the principal is the provisioned acceptance account — never the controller, never a service account
    const rec = authority.provisioning; const pp = provisioningProblems(rec, [ACCEPTANCE_ROLE, role]); if (pp.length) return no('ACCEPTANCE.PRINCIPAL_NOT_PROVISIONED')
    const principal = rec.roles[ACCEPTANCE_ROLE].sid
    if (!SID.test(String(g.principal_sid)) || g.principal_sid !== principal || principal === rec.controller_sid || Object.entries(rec.roles).some(([r, x]) => r !== ACCEPTANCE_ROLE && x.sid === principal)) return no('ACCEPTANCE.PRINCIPAL_MISMATCH')
    return { ok: true, grant: Object.freeze(g), digest: digestOf({ grant: g, signature: s }), principal }
  } catch { return no('ACCEPTANCE.GRANT_INVALID') }
}
