// Developer Harness V3 (V3 activation WP-E1) — REVIEWED TRANSPORTS: the brand the REAL assembly requires of every port transport, and the pin check that alone may grant it. Pure: no file, network or process
// module (the registry that reads module bytes and imports them lives outside orchestrator/live, in transports/registry.mjs).
//   * the owner pins each port's transport module: `transport_pins.ports[portId] = {module: <path relative to scripts/developer-harness-v3>, sha256}` (owner data; nothing in the repository supplies one);
//   * `mintReviewedTransport` brands a transport for ONE port only when the module bytes it was built from hash to that pin;
//   * the minted transport acts only on a REAL-PORT ADMISSION (adapter-ports.mjs consumeRealPortAdmission): the exact PortRuntime on the real register, for this port and operation, once. A test runtime
//     with a synthetic register (tests/support only), an injected path or a direct call never carries one, so test authority can never drive a reviewed transport;
//   * errors leaving it are sanitized (a fixed code, `uncertain`, an optional numeric `reset_at`).
// Limitation (stated): the brand proves which pinned module BUILT the transport; that the process itself runs reviewed code is the runtime closure pin's job (trusted-runtime.mjs validateRuntime).
import { createHash } from 'node:crypto'
import { LIVE_PORTS, consumeRealPortAdmission } from './adapter-ports.mjs'

/** The shared infrastructure every account-port transport runs on; each is pinned too (`transport_pins.shared[path] = sha256`) and checked against the code the registry actually loaded. */
export const SHARED_TRANSPORT_MODULES = Object.freeze(['transports/frame.mjs', 'transports/ipc-client.mjs', 'transports/port-table.mjs'])
const MODULE = /^(transports|ops)\/[a-z0-9][a-z0-9_-]*(\/[a-z0-9][a-z0-9_-]*)*\.mjs$/
const HEX = /^[0-9a-f]{64}$/
const REVIEWED = new WeakMap() // transport function -> {portId, module, sha256}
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
 * @param {{portId:string, pin:{module:string, sha256:string}, source:Uint8Array, implementation:(op:string, args:object, o:{signal?:AbortSignal, generation?:object})=>Promise<object>}} o
 * @returns {{ok:true, transport:Function}|{ok:false, code:string}}
 */
export function mintReviewedTransport({ portId, pin, source, implementation }) {
  const pp = transportPinProblem(portId, pin); if (pp) return { ok: false, code: pp }
  if (!(source instanceof Uint8Array) || source.length === 0) return { ok: false, code: `TRANSPORT.SOURCE_MISSING:${portId}` }
  if (sha256Of(source) !== pin.sha256) return { ok: false, code: `TRANSPORT.PIN_MISMATCH:${portId}` }
  if (typeof implementation !== 'function') return { ok: false, code: `TRANSPORT.IMPLEMENTATION_MISSING:${portId}` }
  const transport = async (op, args, opts = {}) => {
    if (!consumeRealPortAdmission(opts?.admission, portId, op)) throw fail('TRANSPORT.REAL_PORT_ADMISSION_REQUIRED') // before ANYTHING: no admission, no effect
    try { return await implementation(op, args, { signal: opts.signal, generation: opts.generation }) } catch (e) { throw fail(typeof e?.code === 'string' && CODE.test(e.code) ? e.code : 'TRANSPORT.FAILED', e) }
  }
  REVIEWED.set(transport, Object.freeze({ portId, module: pin.module, sha256: pin.sha256 }))
  return { ok: true, transport }
}
/** Is `fn` a transport minted for exactly `portId`? */
export const isReviewedTransport = (fn, portId) => typeof fn === 'function' && REVIEWED.get(fn)?.portId === portId
/** The pinned identity of a minted transport (null for anything else). */
export const reviewedTransportIdentity = (fn) => (typeof fn === 'function' ? REVIEWED.get(fn) ?? null : null)
/** The REAL assembly's transport check: every port needs a transport minted for THAT port; a caller function, an unbranded or another port's transport is LIVE.TRANSPORT_NOT_REVIEWED:<port>. */
export const reviewedTransportProblems = (transports) => Object.keys(LIVE_PORTS).filter((id) => !isReviewedTransport(plain(transports) ? transports[id] : undefined, id)).map((id) => `LIVE.TRANSPORT_NOT_REVIEWED:${id}`)
