// Developer Harness V3 (D3.4; Gamma E-4 / E-5, AC-1 / AC-3) — issuer IPC over the policy-pinned NATIVE PIPE HELPER (transports/pipe-helper.mjs). The former per-role HMAC secret is REMOVED: the controller holds
// no issuer secret and reads no secret file (AC-3). Identity is the token-user SID the helper measures on both ends: the controller proves the server is the issuer account the signed policy names, and the
// issuer's helper admits only the policy's controller account. Protocol: ONE request line {op, params} (closed schema, bounded), ONE reply line, then the connection ends. The server dispatches only the
// operations its IssuerCore allows. There is no unauthenticated or shared-secret fallback.
import { accountEndpoint } from '../../transports/ipc-client.mjs'
import { servePipe } from '../../transports/pipe-helper.mjs'

export const MAX_FRAME = 64 * 1024
const OPNAME = /^[a-z_]{3,40}$/
const plain = (x) => x !== null && typeof x === 'object' && !Array.isArray(x) && Object.getPrototypeOf(x) === Object.prototype
const err = (code) => Object.assign(new Error(code), { code })
/** the issuer IPC endpoint of an account handle (separate from that account's frame-protocol service endpoint) */
export const issuerEndpoint = (handleId, o = {}) => accountEndpoint(`${handleId}-issuer`, o)

/**
 * @param {{authority:object, role:string, core:{handle:Function}, launcher?:string|null, endpointFor?:(handle:string)=>string, maxConnections?:number, requestTimeoutMs?:number}} o  `role` = the issuer custody role
 * @returns {Promise<{ok:true, close:Function}|{ok:false, code:string}>}
 */
export async function startIssuerServer({ authority, role, core, launcher = null, endpointFor = (h) => issuerEndpoint(h), maxConnections = 8, requestTimeoutMs = 5000 }) {
  if (!core || typeof core.handle !== 'function') return { ok: false, code: 'IPC.CORE_MISSING' }
  const acct = authority?.provisioning?.roles?.[role]; if (!acct) return { ok: false, code: 'PIPE.ROLE_NOT_PROVISIONED' }
  let endpoint; try { endpoint = endpointFor(acct.handle_id) } catch { return { ok: false, code: 'IPC.ENDPOINT_INVALID' } }
  return servePipe({ authority, role, endpoint, launcher, maxInstances: Math.max(1, Math.min(16, maxConnections)), onConnection: (c) => serveOne(c, core, requestTimeoutMs) })
}
function serveOne(c, core, timeoutMs) {
  let buf = Buffer.alloc(0); let done = false
  const t = setTimeout(() => { done = true; c.destroy() }, timeoutMs); t.unref?.()
  const reply = (o) => { if (done) return; done = true; clearTimeout(t); c.end(Buffer.from(`${JSON.stringify(plain(o) ? o : { ok: false, code: 'IPC.HANDLER_ERROR' })}\n`)) }
  c.on('close', () => clearTimeout(t))
  c.on('data', (d) => {
    if (done) return
    buf = Buffer.concat([buf, d]); if (buf.length > MAX_FRAME) return reply({ ok: false, code: 'IPC.FRAME_TOO_LARGE' })
    const nl = buf.indexOf(0x0a); if (nl < 0) return
    let msg; try { msg = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(buf.subarray(0, nl))) } catch { return reply({ ok: false, code: 'IPC.MALFORMED' }) }
    if (!plain(msg) || typeof msg.op !== 'string' || !OPNAME.test(msg.op) || Object.keys(msg).some((k) => k !== 'op' && k !== 'params') || (msg.params !== undefined && !plain(msg.params))) return reply({ ok: false, code: 'IPC.MALFORMED' })
    Promise.resolve().then(() => core.handle(msg.op, msg.params ?? {})).then(reply, () => reply({ ok: false, code: 'IPC.HANDLER_ERROR' }))
  })
}

/**
 * One request per connection. The connector is the policy-pinned pipe connector (transports/pipe-helper.mjs createPipeConnector); nothing is written before its verifier accepts the server as `expectedSid`.
 * Rejects (a TRANSPORT failure, never a verdict) on a refused, unreachable, silent or malformed server; resolves the issuer's own answer (`{ok:false, code}` refusals included).
 * @param {{connector:{connect:Function, peerVerifier:{verify:Function}}, endpoint:string, expectedSid:string, op:string, params?:object, timeoutMs?:number}} o
 */
export function callIssuer({ connector, endpoint, expectedSid, op, params = {}, timeoutMs = 8000 }) {
  return new Promise((resolve, reject) => {
    if (!connector || typeof connector.connect !== 'function' || typeof connector.peerVerifier?.verify !== 'function') return reject(err('IPC.CONNECTOR_MISSING'))
    const sock = connector.connect(endpoint, { expectedSid }); let buf = Buffer.alloc(0); let settled = false
    const done = (fn, v) => { if (settled) return; settled = true; clearTimeout(timer); try { sock.destroy() } catch { /* gone */ } fn(v) }
    const timer = setTimeout(() => done(reject, err('IPC.TIMEOUT')), timeoutMs)
    sock.on('error', () => done(reject, err('IPC.UNREACHABLE')))
    sock.on('close', () => done(reject, err('IPC.CONNECTION_LOST')))
    sock.on('connect', async () => {
      let v; try { v = await connector.peerVerifier.verify({ socket: sock, expectedSid }) } catch { v = null }
      if (settled) return
      if (v?.ok !== true) return done(reject, err('IPC.SERVER_NOT_AUTHENTICATED')) // nothing was written
      sock.write(Buffer.from(`${JSON.stringify({ op, params })}\n`))
    })
    sock.on('data', (d) => {
      if (settled) return
      buf = Buffer.concat([buf, d]); if (buf.length > 4 * MAX_FRAME) return done(reject, err('IPC.RESPONSE_TOO_LARGE'))
      const nl = buf.indexOf(0x0a); if (nl < 0) return
      let m; try { m = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(buf.subarray(0, nl))) } catch { return done(reject, err('IPC.BAD_RESPONSE')) }
      return plain(m) ? done(resolve, m) : done(reject, err('IPC.BAD_RESPONSE'))
    })
  })
}
