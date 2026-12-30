// Developer Harness V3 (V3 activation WP-E1) — the CONTROLLER-SIDE IPC CLIENT shared by every account-owned port (worker supervisor, review supervisor, reader, the four brokers, the notifier). One request per
// connection over a local named pipe (Windows) / unix socket, framed by transports/frame.mjs:
//   * the controller sends NO credential: the account service owns its secret; a request whose arguments carry secret-shaped material is refused before any connection (custody.mjs secretMaterialProblems);
//   * the server must be PROVEN to run as the provisioned account BEFORE the request is written: `peerVerifier.verify({socket, endpoint, expectedSid, role})` must answer `{ok:true}`. No verifier, a throwing
//     verifier or any other answer refuses (TRANSPORT.PEER_VERIFIER_MISSING / TRANSPORT.PEER_NOT_VERIFIED). The real verifier needs a reviewed native helper (owner and access list of the pipe object -> account SID, doc 92);
//   * every request carries a fresh 128-bit id, a deadline and a bounded frame; the answer must be exactly one response / error frame for THAT id (anything else fails closed);
//   * cancellation (AbortSignal) and timeout send a cancel frame and close the connection (the service aborts the handler on either); a cancelled or timed-out WRITE is UNCERTAIN (`uncertain:true`): the caller's
//     existing uncertain-effect reconciliation applies, it is never retried blindly;
//   * errors are sanitized: a fixed code, `uncertain`, and a numeric `reset_at` when the service reported one — never a message, a body or a peer string.
import net from 'node:net'
import path from 'node:path'
import { randomBytes } from 'node:crypto'
import { LIVE_PORTS } from '../orchestrator/live/adapter-ports.mjs'
import { secretMaterialProblems } from '../orchestrator/live/custody.mjs'
import { FRAME_VERSION, FrameDecoder, MAX_REQUEST_FRAME_BYTES, MAX_RESPONSE_FRAME_BYTES, encodeFrame, frameProblem, sanitizeCode } from './frame.mjs'

export const IPC_DEFAULT_TIMEOUT_MS = 60_000
const HANDLE = /^[a-z0-9][a-z0-9._-]{2,63}$/
const SID = /^S-1-5-21-\d{1,10}-\d{1,10}-\d{1,10}-\d{1,10}$/
const CLIENTS = new WeakSet()
/** Was `c` created by createIpcClient (the reviewed client, never a look-alike)? */
export const isIpcClient = (c) => CLIENTS.has(c)

/** A sanitized transport error: a code, whether the effect is uncertain, and an optional provider reset time. */
export const transportError = (code, { uncertain = false, reset_at = undefined } = {}) =>
  Object.assign(new Error(sanitizeCode(code, 'TRANSPORT.FAILED')), { code: sanitizeCode(code, 'TRANSPORT.FAILED'), uncertain: uncertain === true, ...(Number.isSafeInteger(reset_at) ? { reset_at } : {}) })

/** The endpoint of an account service, named by its provisioning-record handle (owner data). Windows: a named pipe; elsewhere a unix socket under `baseDir`. */
export function accountEndpoint(handleId, { platform = process.platform, baseDir = '/run/patelrep-dh3' } = {}) {
  if (typeof handleId !== 'string' || !HANDLE.test(handleId)) throw transportError('TRANSPORT.HANDLE_INVALID')
  return platform === 'win32' ? `\\\\.\\pipe\\patelrep-dh3-${handleId}` : path.join(baseDir, `${handleId}.sock`)
}

/**
 * @param {{endpoint:string, role:string, expectedSid:string, peerVerifier:{verify:Function}, clock?:()=>number, connect?:Function, maxRequestBytes?:number, maxResponseBytes?:number}} o
 * @returns {{endpoint:string, role:string, request:Function}}
 */
export function createIpcClient({ endpoint, role, expectedSid, peerVerifier, clock = Date.now, connect = (p) => net.connect(p), maxRequestBytes = MAX_REQUEST_FRAME_BYTES, maxResponseBytes = MAX_RESPONSE_FRAME_BYTES }) {
  if (typeof endpoint !== 'string' || !endpoint) throw transportError('TRANSPORT.ENDPOINT_INVALID')
  if (!Object.values(LIVE_PORTS).some((p) => p.role === role) || role === 'controller') throw transportError('TRANSPORT.ROLE_NOT_ACCOUNT_OWNED')
  if (typeof expectedSid !== 'string' || !SID.test(expectedSid)) throw transportError('TRANSPORT.EXPECTED_SID_INVALID')

  /** @returns {Promise<{status:number, body:object}>} */
  async function request({ port, op, args, signal = undefined, generation = undefined, timeoutMs = IPC_DEFAULT_TIMEOUT_MS }) {
    const def = LIVE_PORTS[port]
    if (!def || !Object.hasOwn(LIVE_PORTS, port) || def.role !== role) throw transportError('TRANSPORT.PORT_NOT_THIS_ACCOUNT')
    if (!Object.hasOwn(def.ops, op)) throw transportError('TRANSPORT.OPERATION_NOT_ALLOWED')
    if (secretMaterialProblems({ args, generation }).length) throw transportError('TRANSPORT.SECRET_IN_REQUEST') // the controller never sends a secret; a token-shaped value is refused, not forwarded
    if (!peerVerifier || typeof peerVerifier.verify !== 'function') throw transportError('TRANSPORT.PEER_VERIFIER_MISSING')
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1) throw transportError('TRANSPORT.TIMEOUT_INVALID')
    if (signal?.aborted) throw transportError('TRANSPORT.CANCELLED')
    const write = def.ops[op].effect === 'write'
    const id = randomBytes(16).toString('hex')
    const frame = encodeFrame({ v: FRAME_VERSION, type: 'request', id, role, port, op, args, deadline_at: clock() + timeoutMs, ...(generation !== undefined ? { generation } : {}) }, maxRequestBytes)
    const cancel = encodeFrame({ v: FRAME_VERSION, type: 'cancel', id }, maxRequestBytes)
    return new Promise((resolve, reject) => {
      let sent = false; let settled = false
      const sock = connect(endpoint)
      const finish = (fn, v, graceful = false) => {
        if (settled) return; settled = true; clearTimeout(timer); signal?.removeEventListener('abort', onAbort)
        if (graceful) { try { sock.end(cancel) } catch { /* closing anyway */ } setTimeout(() => sock.destroy(), 1000).unref() } else sock.destroy()
        fn(v)
      }
      const failWith = (code, o = {}) => finish(reject, transportError(code, { uncertain: write && sent, ...o }), sent)
      const timer = setTimeout(() => failWith('TRANSPORT.TIMEOUT'), timeoutMs)
      const onAbort = () => failWith('TRANSPORT.CANCELLED')
      signal?.addEventListener('abort', onAbort, { once: true })
      sock.on('error', () => failWith(sent ? 'TRANSPORT.CONNECTION_LOST' : 'TRANSPORT.UNREACHABLE'))
      sock.on('close', () => failWith(sent ? 'TRANSPORT.CONNECTION_LOST' : 'TRANSPORT.UNREACHABLE'))
      sock.on('connect', async () => {
        let v; try { v = await peerVerifier.verify({ socket: sock, endpoint, expectedSid, role }) } catch { v = null }
        if (settled) return
        if (v?.ok !== true) return failWith('TRANSPORT.PEER_NOT_VERIFIED') // nothing was written: never uncertain
        sent = true; sock.write(frame)
      })
      const dec = new FrameDecoder(maxResponseBytes)
      sock.on('data', (chunk) => {
        if (settled) return
        if (!sent) return failWith('TRANSPORT.UNSOLICITED_DATA')
        let frames; try { frames = dec.push(chunk) } catch (e) { return failWith(e?.code ?? 'FRAME.MALFORMED') }
        for (const f of frames) {
          if (f.id !== id) return failWith('TRANSPORT.RESPONSE_UNCORRELATED')
          if (f.type === 'response' && frameProblem(f, 'response') === null) return finish(resolve, Object.freeze({ status: f.status, body: f.body }))
          // a service REFUSAL (before its handler ran) is certain; any other service error of a write is uncertain
          if (f.type === 'error' && frameProblem(f, 'error') === null) return finish(reject, transportError(f.code, { uncertain: write && f.refused !== true, reset_at: f.reset_at }))
          return failWith('TRANSPORT.RESPONSE_MALFORMED')
        }
      })
    })
  }
  const client = Object.freeze({ endpoint, role, request })
  CLIENTS.add(client); return client
}
