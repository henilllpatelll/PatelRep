// Developer Harness V3 (V3 activation WP-E1) — the controller-side transport MODULE of an account-owned port (every port except the two controller-local ones). The owner pins this file per port
// (`transport_pins.ports[portId] = {module: 'transports/account-port-transport.mjs', sha256}`); transports/registry.mjs builds it with the account's reviewed IPC client and the pure
// orchestrator/live/reviewed-transports.mjs brands it. It maps a port call onto exactly one IPC request to that port's account service: same port, same operation, the arguments as given, the generation token
// for the account's own fence, the caller's AbortSignal, and the port's timeout. Nothing else: no credential, no retry (a retry of an uncertain write is the controller's reconciliation decision, never this layer's).
import { LIVE_PORTS } from '../orchestrator/live/adapter-ports.mjs'
import { isIpcClient } from './ipc-client.mjs'

const fail = (code) => Object.assign(new Error(code), { code })

/** @param {{portId:string, ipc:{role:string, request:Function}, timeoutMs:number}} o  @returns {(op:string, args:object, o:{signal?:AbortSignal, generation?:object})=>Promise<{status:number, body:object}>} */
export function createPortTransport({ portId, ipc, timeoutMs }) {
  const def = Object.hasOwn(LIVE_PORTS, portId) ? LIVE_PORTS[portId] : null
  if (!def || def.role === 'controller') throw fail('TRANSPORT.PORT_NOT_ACCOUNT_OWNED')
  if (!isIpcClient(ipc) || ipc.role !== def.role) throw fail('TRANSPORT.IPC_CLIENT_NOT_FOR_THIS_ROLE') // only the reviewed client of THIS port's account
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1) throw fail('TRANSPORT.TIMEOUT_INVALID')
  return async (op, args, { signal = undefined, generation = undefined } = {}) => ipc.request({ port: portId, op, args, signal, generation, timeoutMs })
}
