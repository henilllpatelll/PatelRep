// Developer Harness V3 (V3 activation, R-C2) — the CONTROLLER-LOCAL transport of the `maintenance_shutdown` port (controller account; like ops/live-recovery-transport.mjs it is local code, not a broker). It adds no
// maintenance logic and no shutdown logic of its own; it drives the EXISTING mechanisms:
//   * maintenance_tick  ONE bounded pass of the persisted maintenance scheduler (ops/maintenance.mjs `Maintenance.tick`: observers, ledger backup + verification, integrity, WAL checkpoint, notification upkeep —
//                       budgets, circuit breakers and incidents exactly as they are). Single-flight: a tick that has not returned is never started beside itself; after a stop request no tick starts.
//   * shutdown          the controller driver's FAIL-CLOSED stop (the contract of ops/sim/controller-driver.mjs `shutdown()`, which the live driver must implement identically): stop scheduling, give in-flight
//                       units their bounded grace to reach the unit boundary, and release the controller exclusion through the driver's own release (startOps / the exclusion's `release`) ONLY when nothing it
//                       started can still write. `verified:true` means exactly that: stopped AND exclusion released. A retained exclusion (hung work) answers `verified:false`; a later call re-evaluates (idempotent).
// Only a REAL-register port can drive it, and only THROUGH its minted reviewed transport (INT-03 + Gamma composed-transport admission): the reviewed transport consumes the single-use real-port admission and hands
// this transport a single-use REVIEWED DISPATCH token for this port and operation; every call must carry that token, so a test runtime, an injected transport, a direct caller or a replay is refused.
// Residual (stated): `shutdown` is a WRITE op, so with the emergency containment switch ENGAGED the port refuses it before this transport is reached; under containment the controller is stopped by the process owner
// (service stop / process exit), which the kernel exclusion survives safely (WAIT_ABANDONED -> mandatory restart reconciliation).
import { consumeReviewedDispatch } from '../orchestrator/live/reviewed-transports.mjs'

const PORT = 'maintenance_shutdown'
const JOB = /^[a-z][a-z0-9_]{0,39}$/
const CODE = /^[A-Z][A-Z0-9_.:-]{0,79}$/
const MAX_JOBS = 50
const ok = (body) => ({ status: 200, body })
const fail = (code) => Object.assign(new Error(code), { code })
const plain = (x) => x !== null && typeof x === 'object' && !Array.isArray(x) && Object.getPrototypeOf(x) === Object.prototype

/**
 * The operations themselves (no admission check): exported so their behaviour is tested directly. Production wires ONLY `createMaintenanceShutdownTransport`, which refuses every call without a real-port admission.
 * @param {{maintenance:{tick:Function}, driver:{shutdown:Function}}} o
 */
export function maintenanceShutdownHandlers({ maintenance, driver }) {
  if (!maintenance || typeof maintenance.tick !== 'function') throw fail('MAINTENANCE.NOT_CONFIGURED')
  if (!driver || typeof driver.shutdown !== 'function') throw fail('MAINTENANCE.DRIVER_NOT_CONFIGURED')
  let stopping = null; let ticking = false
  const verdict = (r) => ok({ verified: plain(r) && (r.stopped === true || r.already === true) && r.exclusion_retained === false })
  return Object.freeze({
    async maintenance_tick(args) {
      if (!plain(args) || Object.keys(args).length !== 0) throw fail('MAINTENANCE.BAD_ARGUMENTS')
      if (stopping || ticking) return ok({ ran: false, jobs: [] }) // stopped, or the previous pass has not returned: nothing new starts
      ticking = true
      try {
        const r = await maintenance.tick()
        const jobs = (Array.isArray(r?.ran) ? r.ran : []).map((j) => j?.job).filter((j) => typeof j === 'string' && JOB.test(j)).slice(0, MAX_JOBS)
        return ok({ ran: true, jobs })
      } finally { ticking = false }
    },
    async shutdown(args) {
      if (!plain(args) || !Object.keys(args).every((k) => k === 'reason') || (args.reason !== undefined && !(typeof args.reason === 'string' && CODE.test(args.reason)))) throw fail('MAINTENANCE.BAD_ARGUMENTS')
      if (!stopping) { stopping = Promise.resolve().then(() => driver.shutdown()).catch(() => null); return verdict(await stopping) }
      await stopping
      let r = null; try { r = await driver.shutdown() } catch { r = null } // idempotent: the driver re-evaluates a retained exclusion and reports the current state
      return verdict(r)
    },
  })
}

/** The reviewed controller-local transport: the handlers behind the reviewed dispatch (the real-port admission consumed once by the minted transport). @returns {(op:string, args:object, o?:{dispatch?:object})=>Promise<{status:number, body:object}>} */
export function createMaintenanceShutdownTransport(o) {
  const h = maintenanceShutdownHandlers(o)
  const transport = async (op, args, { dispatch = null, generation } = {}) => {
    if (!Object.hasOwn(h, op)) throw fail('MAINTENANCE.OPERATION_UNKNOWN')
    if (!consumeReviewedDispatch(dispatch, PORT, op, { args, generation, receiver: transport })) throw fail('MAINTENANCE.REAL_PORT_ADMISSION_REQUIRED') // Gamma C-2: exactly this call, handed to exactly this transport
    return h[op](args)
  }
  return transport
}
