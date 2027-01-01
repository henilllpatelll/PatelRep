// Developer Harness V3 (V3 activation WP-E1) — REVIEWED TRANSPORTS: the brand the REAL assembly requires of every port transport, and the pin check that alone may grant it. Pure: no file, network or process
// module (the registry that reads module bytes and imports them lives outside orchestrator/live, in transports/registry.mjs).
//   * the owner pins each port's transport module: `transport_pins.ports[portId] = {module: <path relative to scripts/developer-harness-v3>, sha256}` (owner data; nothing in the repository supplies one);
//   * `mintReviewedTransport` brands a transport for ONE port only when the module bytes it was built from hash to that pin;
//   * the minted transport acts only on a REAL-PORT ADMISSION (adapter-ports.mjs consumeRealPortAdmission): the exact PortRuntime on the real register, for this port and operation, once. A test runtime
//     with a synthetic register (tests/support only), an injected path or a direct call never carries one, so test authority can never drive a reviewed transport;
//   * errors leaving it are sanitized (a fixed code, `uncertain`, an optional numeric `reset_at`);
//   * V3 activation Gamma (composed-transport admission, G-LIVE-ADAPTER / G-LIVE-RECOVERY-ADAPTERS): the minted transport is the ONE consumer of the real-port admission. Having consumed it, it hands its implementation
//     a fresh REVIEWED DISPATCH token (single-use, bound to this port and operation, mintable only here). A controller-local implementation (ops/live-recovery-transport.mjs, ops/live-maintenance-transport.mjs) acts
//     only on that token (consumeReviewedDispatch), so a composed authorized call consumes exactly one admission and a direct, replayed, mismatched or test-authority call still reaches nothing.
//   * Gamma review C-2: (a) the admission and the dispatch token are bound to the port, operation, exact arguments, scope, admitted generation and the INTENDED receiver (adapter-ports.mjs callBinding); a token is
//     gone when its call ends, used or not; (b) PROVENANCE: the implementation is never supplied as a free-standing function. The registry (transports/registry.mjs, the only production caller — a static test
//     confines it) imports the pinned module from its hash-checked path and hands THIS module that module NAMESPACE; the implementation is what the namespace's pinned export builds, called here. Source bytes and an
//     unrelated function can no longer be combined into a brand.
// Limitation (stated): the brand proves which pinned module BUILT the transport; that the process itself runs reviewed code is the runtime closure pin's job (trusted-runtime.mjs validateRuntime).
import { createHash } from 'node:crypto'
import { types } from 'node:util'
import { portsWithinCeiling } from '../milestones.mjs'
import { LIVE_PORTS, callBinding, consumeRealPortAdmission } from './adapter-ports.mjs'

/** The shared infrastructure every account-port transport runs on; each is pinned too (`transport_pins.shared[path] = sha256`) and checked against the code the registry actually loaded. */
export const SHARED_TRANSPORT_MODULES = Object.freeze(['transports/frame.mjs', 'transports/ipc-client.mjs', 'transports/port-table.mjs'])
const MODULE = /^(transports|ops)\/[a-z0-9][a-z0-9_-]*(\/[a-z0-9][a-z0-9_-]*)*\.mjs$/
const HEX = /^[0-9a-f]{64}$/
const REVIEWED = new WeakMap() // transport function -> {portId, module, sha256}
const DISPATCHES = new WeakMap() // reviewed dispatch token -> {binding, receiver, used}; minted ONLY inside a minted transport, after it consumed the real-port admission
const EXPORT = /^[A-Za-z_$][A-Za-z0-9_$]{0,79}$/
const plain = (x) => x !== null && typeof x === 'object' && !Array.isArray(x) && Object.getPrototypeOf(x) === Object.prototype
const fail = (code, e = null) => Object.assign(new Error(code), { code, uncertain: e?.uncertain === true, ...(Number.isSafeInteger(e?.reset_at) ? { reset_at: e.reset_at } : {}) })
const CODE = /^[A-Z][A-Z0-9_.:-]{0,79}$/
export const sha256Of = (bytes) => createHash('sha256').update(bytes).digest('hex')

/** @returns {string|null} a problem with one port's pin (shape only) */
export function transportPinProblem(portId, pin) {
  if (!Object.hasOwn(LIVE_PORTS, portId)) return `TRANSPORT.PIN_UNKNOWN_PORT:${String(portId).slice(0, 40)}`
  if (!plain(pin) || Object.keys(pin).sort().join(',') !== 'module,sha256') return `TRANSPORT.PIN_MALFORMED:${portId}`
  if (typeof pin.module !== 'string' || !MODULE.test(pin.module)) return `TRANSPORT.PIN_MODULE_INVALID:${portId}`
  if (typeof pin.sha256 !== 'string' || !HEX.test(pin.sha256)) return `TRANSPORT.PIN_DIGEST_INVALID:${portId}`
  return null
}

/**
 * @param {{portId:string, pin:{module:string, sha256:string}, source:Uint8Array, module:object, exportName:string, factoryArg:object}} o  `module` = the module NAMESPACE the registry imported from the pinned,
 *   hash-checked path; `exportName` = the factory the port table names; `factoryArg` = what that factory builds over. The implementation is `module[exportName](factoryArg)`, built HERE.
 * @returns {{ok:true, transport:Function}|{ok:false, code:string}}
 */
export function mintReviewedTransport({ portId, pin, source, module, exportName, factoryArg, policyRevision = null }) { // Gamma E-3: `policyRevision` = the signed policy whose pin this is (null: pins named by the caller)
  const pp = transportPinProblem(portId, pin); if (pp) return { ok: false, code: pp }
  if (!(source instanceof Uint8Array) || source.length === 0) return { ok: false, code: `TRANSPORT.SOURCE_MISSING:${portId}` }
  if (sha256Of(source) !== pin.sha256) return { ok: false, code: `TRANSPORT.PIN_MISMATCH:${portId}` }
  if (!types.isModuleNamespaceObject(module) || typeof exportName !== 'string' || !EXPORT.test(exportName) || typeof module[exportName] !== 'function') return { ok: false, code: `TRANSPORT.MODULE_PROVENANCE_MISSING:${portId}` } // Gamma C-2: no free-standing implementation
  let implementation; try { implementation = module[exportName](factoryArg) } catch (e) { return { ok: false, code: `TRANSPORT.BUILD_FAILED:${portId}:${typeof e?.code === 'string' && CODE.test(e.code) ? e.code.slice(0, 40) : 'ERROR'}` } }
  if (typeof implementation !== 'function') return { ok: false, code: `TRANSPORT.IMPLEMENTATION_MISSING:${portId}` }
  const transport = async (op, args, opts = {}) => {
    if (!consumeRealPortAdmission(opts?.admission, portId, op, { args, generation: opts?.generation, receiver: transport })) throw fail('TRANSPORT.REAL_PORT_ADMISSION_REQUIRED') // before ANYTHING: no admission for exactly this call, no effect
    const binding = callBinding(portId, op, args, opts.generation); if (!binding) throw fail('TRANSPORT.REAL_PORT_ADMISSION_REQUIRED')
    const dispatch = Object.freeze({ kind: 'reviewed_dispatch' }); DISPATCHES.set(dispatch, { binding, receiver: implementation, used: false }) // the admission is consumed HERE, once; the implementation gets this token instead
    try { return await implementation(op, args, { signal: opts.signal, generation: opts.generation, dispatch }) } catch (e) { throw fail(typeof e?.code === 'string' && CODE.test(e.code) ? e.code : 'TRANSPORT.FAILED', e) } finally { DISPATCHES.delete(dispatch) } // the token dies with its call (pre-review L2)
  }
  REVIEWED.set(transport, Object.freeze({ portId, module: pin.module, sha256: pin.sha256, export: exportName, policy_revision: typeof policyRevision === 'string' && HEX.test(policyRevision) ? policyRevision : null }))
  return { ok: true, transport }
}
/**
 * @param {object} dispatch @param {string} portId @param {string} op @param {{args?:object, generation?:object, receiver?:Function}} call  what the IMPLEMENTATION received, and the implementation itself
 * @returns {boolean} true exactly once, for a dispatch token a reviewed transport minted for THIS exact call (port, operation, arguments, scope, generation) and handed to THIS implementation (anything else: false)
 */
export function consumeReviewedDispatch(dispatch, portId, op, { args, generation, receiver } = {}) {
  const r = dispatch && typeof dispatch === 'object' ? DISPATCHES.get(dispatch) : undefined
  const b = r ? callBinding(portId, op, args, generation) : null
  if (!r || r.used || typeof receiver !== 'function' || r.receiver !== receiver || !b || !Object.keys(b).every((k) => b[k] === r.binding[k])) return false
  r.used = true; return true
}
/** Is `fn` a transport minted for exactly `portId`? */
export const isReviewedTransport = (fn, portId) => typeof fn === 'function' && REVIEWED.get(fn)?.portId === portId
/** The pinned identity of a minted transport (null for anything else). */
export const reviewedTransportIdentity = (fn) => (typeof fn === 'function' ? REVIEWED.get(fn) ?? null : null)
/**
 * The REAL assembly's transport check: every port within the ceiling needs a transport minted for THAT port; a caller function, an unbranded or another port's transport is LIVE.TRANSPORT_NOT_REVIEWED:<port>.
 * Doc 94 D6: naming a port above the ceiling at all (an own key, whatever its value, enumerable or not) is LIVE.TRANSPORT_ABOVE_CEILING:<port>.
 */
export const reviewedTransportProblems = (transports) => {
  const within = portsWithinCeiling()
  return [...within.filter((id) => !isReviewedTransport(plain(transports) ? transports[id] : undefined, id)).map((id) => `LIVE.TRANSPORT_NOT_REVIEWED:${id}`),
    ...(plain(transports) ? Object.getOwnPropertyNames(transports) : []).filter((id) => Object.hasOwn(LIVE_PORTS, id) && !within.includes(id)).map((id) => `LIVE.TRANSPORT_ABOVE_CEILING:${id}`)]
}
