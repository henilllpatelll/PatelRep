// Developer Harness V3 (Gamma E-4, AC-1) — the NODE DRIVER of the reviewed native pipe helper (native/dh3-pipe-helper.cs). Peer identity on every account-service connection is the account SID the
// helper measures from the kernel, on BOTH sides, and nothing else (no shared secret, no fallback): the server's from the owner and exact access list of the pipe object, the client's from its token (doc 92):
//   * CLIENT (controller): `createPipeConnector({authority})` — the helper runs ONLY under the SIGNED policy's `native_helpers.pipe` pin (re-hashed before every spawn; the running image must report the
//     pinned digest). It proves the server's account by the pipe object (owner = that account, protected access list = exactly the one `serve` sets) before relaying; this driver then requires the report to name EXACTLY the provisioned SID and that proof. Until that
//     report is accepted the socket emits nothing and accepts no write: no application byte can precede authentication. `peerVerifier` trusts ONLY sockets authenticated here.
//   * SERVER (account service): `servePipe` / `servePipeAccountService` — the helper owns the pipe (first instance, restrictive DACL, client impersonation + revert) and admits only the policy's CONTROLLER
//     account; this driver requires the helper's own account to be the role's provisioned account, demultiplexes the bounded frame stream into per-connection sockets and `pipeClientVerifier` trusts ONLY
//     those sockets. A Node-owned listener (account-service listen()) can therefore never satisfy a live service's verifier.
//   * bounded everywhere: the authentication line (1 KiB), every multiplexed frame (64 KiB payload), the ready / connect deadlines; cancellation and destroy kill or cut the helper connection; a helper
//     that exits, breaks the protocol or reports anything unexpected ends every affected connection (fail closed).
// `launcher` exists for the hermetic tests only (exactly this Node executable running a pinned SCRIPT whose bytes the pin binds), as in native-helper-driver.mjs.
import { spawn } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { verifyPinnedHelper } from '../orchestrator/exclusion/native-helper-driver.mjs'
import { isPolicyAuthority, nativeHelperPin } from '../orchestrator/live/policy-authority.mjs'
import { createAccountService } from './account-service.mjs'
import { accountEndpoint } from './ipc-client.mjs'

export const MAX_AUTH_LINE_BYTES = 1024
export const MAX_MUX_PAYLOAD = 65536
const HEADER = 9
const SID = /^S-1-5-21-\d{1,10}-\d{1,10}-\d{1,10}-\d{1,10}$/
const HEX64 = /^[0-9a-f]{64}$/
const CODE = /^(PIPE|NATIVE|PROCESS)\.[A-Z0-9_]{1,60}$/
const PEER_IDENTITY_CODES = Object.freeze(['PIPE.SERVER_NOT_EXPECTED_ACCOUNT', 'PIPE.SERVER_DACL_NOT_EXPECTED', 'PIPE.SERVER_ACCESS_DENIED', 'PIPE.SERVER_SECURITY_UNREADABLE', 'PIPE.SERVICE_IN_CLIENT_ACCOUNT', 'PIPE.TOKEN_UNREADABLE', 'PIPE.SID_UNREADABLE', 'PIPE.SERVER_PID_UNREADABLE', 'PROCESS.NATIVE_HELPER_NOT_PINNED_IDENTITY', 'PIPE.HELPER_REPORT_INVALID'])
/** What `server_sid` rests on. The report must name it: a helper that proves the server in another way is not the reviewed one. */
export const SERVER_PROOF = 'pipe-owner-and-access-list'
const SERVER_AUTH = new WeakMap() // client socket -> { server_sid, server_pid (information only), server_proof }   (only this module adds)
const CLIENT_AUTH = new WeakMap() // server-side connection -> { client_sid, client_pid }
const plain = (x) => x !== null && typeof x === 'object' && !Array.isArray(x) && Object.getPrototypeOf(x) === Object.prototype
const exactKeys = (o, keys) => plain(o) && Object.keys(o).sort().join() === [...keys].sort().join()
const fail = (code) => Object.assign(new Error(code), { code })
const helperEnv = () => (process.platform === 'win32' ? Object.fromEntries(['SystemRoot', 'windir'].filter((k) => typeof process.env[k] === 'string').map((k) => [k, process.env[k]])) : {})

/** An endpoint is exactly what accountEndpoint() produces: a `\\.\pipe\patelrep-dh3-<handle>` pipe (Windows) or an absolute `<dir>/<handle>.sock` socket (elsewhere; the hermetic tests). */
export function endpointOk(e, platform = process.platform) {
  if (typeof e !== 'string' || e.length > 300 || e.includes('\0')) return false
  if (platform === 'win32' && e.startsWith('\\\\.\\pipe\\')) return /^\\\\\.\\pipe\\patelrep-dh3-[a-z0-9][a-z0-9._-]{2,63}$/.test(e)
  return /^(\/|[A-Za-z]:[\\/])/.test(e) && /[\\/][a-z0-9][a-z0-9._-]{2,63}\.sock$/.test(e) && !e.split(/[\\/]/).includes('..')
}
function helperFor(authority, launcher) {
  if (!isPolicyAuthority(authority)) throw fail('PIPE.AUTHORITY_NOT_POLICY')
  if (launcher !== null && launcher !== undefined && launcher !== process.execPath) throw fail('NATIVE.LAUNCHER_REFUSED')
  return Object.freeze({ pin: nativeHelperPin(authority, 'pipe'), launcher: launcher ?? null })
}
const spawnHelper = (verified, args, launcher) => spawn(launcher ?? verified.path, launcher ? [verified.path, ...args] : args, { shell: false, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'], env: helperEnv() })

/** The controller-side socket over one `connect` helper. Events: connect (after the accepted report), data, error, close. */
class HelperSocket extends EventEmitter {
  constructor() { super(); this.destroyed = false; this.connected = false; this.code = null; this.child = null }
  write(buf) { if (!this.connected || this.destroyed) return false; try { return this.child.stdin.write(buf) } catch { return false } }
  end(buf) { if (buf !== undefined) this.write(buf); if (this.connected && !this.destroyed) { try { this.child.stdin.end() } catch { /* already closed */ } } }
  destroy() { if (this.destroyed) return; this.destroyed = true; try { this.child?.kill() } catch { /* gone */ } this.emit('close') }
}

/**
 * @param {{authority:object, launcher?:string|null, timeoutMs?:number}} o
 * @returns {{connect:(endpoint:string, o:{expectedSid:string})=>HelperSocket, peerVerifier:{verify:Function}}}
 */
export function createPipeConnector({ authority, launcher = null, timeoutMs = 10_000 } = {}) {
  const h = helperFor(authority, launcher)
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 100 || timeoutMs > 120_000) throw fail('PIPE.TIMEOUT_INVALID')
  function connect(endpoint, { expectedSid } = {}) {
    const sock = new HelperSocket()
    setImmediate(() => {
      // a refusal is final and reported once: an identity refusal surfaces as a connected-but-UNAUTHENTICATED socket (the caller's peer verification refuses it; nothing can be written), anything else as an error
      const refuse = (code, peer = false) => { if (sock.destroyed || sock.code !== null) return; sock.code = code; try { sock.child?.kill() } catch { /* gone */ } if (peer) { sock.emit('connect') } else { if (sock.listenerCount('error')) sock.emit('error', fail(code)); sock.destroy() } }
      if (!endpointOk(endpoint) || typeof expectedSid !== 'string' || !SID.test(expectedSid)) return refuse('PIPE.ARGUMENTS_INVALID')
      const v = verifyPinnedHelper(h.pin); if (!v.ok) return refuse(v.code)
      let child; try { child = spawnHelper(v, ['connect', '--pipe', endpoint, '--expect-sid', expectedSid, '--timeout-ms', String(timeoutMs)], h.launcher) } catch { return refuse('NATIVE.HELPER_SPAWN_FAILED') }
      sock.child = child; child.stderr.on('data', () => {}); child.stdin.on('error', () => {})
      let head = Buffer.alloc(0)
      const timer = setTimeout(() => refuse('PIPE.CONNECT_TIMEOUT'), timeoutMs + 2_000); timer.unref?.()
      child.on('error', () => { clearTimeout(timer); refuse('NATIVE.HELPER_SPAWN_FAILED') })
      child.on('exit', () => { clearTimeout(timer); if (!sock.connected) return refuse('PIPE.HELPER_EXITED'); if (!sock.destroyed) { sock.destroyed = true; sock.emit('close') } })
      child.stdout.on('data', (d) => {
        if (sock.destroyed) return
        if (sock.connected) { sock.emit('data', d); return }
        head = Buffer.concat([head, d]); const i = head.indexOf(0x0a)
        if (i < 0) { if (head.length > MAX_AUTH_LINE_BYTES) refuse('PIPE.HELPER_REPORT_INVALID', true); return }
        if (i > MAX_AUTH_LINE_BYTES) return refuse('PIPE.HELPER_REPORT_INVALID', true)
        let r; try { r = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(head.subarray(0, i))) } catch { return refuse('PIPE.HELPER_REPORT_INVALID', true) }
        clearTimeout(timer)
        if (plain(r) && Object.keys(r).length === 1 && typeof r.error === 'string') { const c = CODE.test(r.error) ? r.error : 'NATIVE.HELPER_ERROR'; return refuse(c, PEER_IDENTITY_CODES.includes(c)) }
        if (!exactKeys(r, ['event', 'helper_sha256', 'server_pid', 'server_proof', 'server_sid']) || r.event !== 'connected' || r.server_proof !== SERVER_PROOF || !HEX64.test(String(r.helper_sha256)) || !Number.isSafeInteger(r.server_pid) || r.server_pid < 1 || typeof r.server_sid !== 'string') return refuse('PIPE.HELPER_REPORT_INVALID', true)
        if (r.helper_sha256 !== v.sha256) return refuse('PROCESS.NATIVE_HELPER_NOT_PINNED_IDENTITY', true)
        if (r.server_sid !== expectedSid) return refuse('PIPE.SERVER_NOT_EXPECTED_ACCOUNT', true) // the native helper refuses first; this is the driver's own check of its report
        SERVER_AUTH.set(sock, Object.freeze({ server_sid: r.server_sid, server_pid: r.server_pid, server_proof: r.server_proof })); sock.connected = true; sock.emit('connect')
        const rest = head.subarray(i + 1); head = null; if (rest.length) sock.emit('data', rest)
      })
    })
    return sock
  }
  /** trusts ONLY a socket this connector authenticated, for exactly the expected SID */
  const peerVerifier = Object.freeze({ verify: async ({ socket, expectedSid }) => { const a = SERVER_AUTH.get(socket); return a && typeof expectedSid === 'string' && a.server_sid === expectedSid ? { ok: true, server_sid: a.server_sid } : { ok: false } } })
  return Object.freeze({ connect, peerVerifier })
}
/** The authenticated server identity of a client socket (null for anything this module did not authenticate). */
export const serverIdentityOf = (socket) => SERVER_AUTH.get(socket) ?? null

/** One admitted connection on the service side (a duplex the account service handles). */
class ServerConn extends EventEmitter {
  constructor(id, send) { super(); this.id = id; this.send = send; this.destroyed = false; this.ended = false }
  write(buf) { if (this.destroyed || this.ended) return false; const b = Buffer.from(buf); for (let o = 0; o < b.length; o += MAX_MUX_PAYLOAD) this.send('D', this.id, b.subarray(o, o + MAX_MUX_PAYLOAD)); return true }
  end(buf) { if (buf !== undefined) this.write(buf); if (!this.destroyed && !this.ended) { this.ended = true; this.send('E', this.id, Buffer.alloc(0)) } }
  destroy() { if (this.destroyed) return; this.destroyed = true; this.send('K', this.id, Buffer.alloc(0)); this.emit('close') }
  closedByPeer() { if (this.destroyed) return; this.destroyed = true; this.emit('close') }
}

/**
 * Serve one pipe through the helper. The allowed client is ALWAYS the policy's controller account; the helper's own account must be `role`'s provisioned account.
 * @param {{authority:object, role:string, endpoint:string, onConnection:(conn:ServerConn)=>void, launcher?:string|null, maxInstances?:number, readyTimeoutMs?:number}} o
 * @returns {Promise<{ok:true, close:()=>Promise<void>, refusals:()=>string[], alive:()=>boolean}|{ok:false, code:string}>}
 */
export async function servePipe({ authority, role, endpoint, onConnection, launcher = null, maxInstances = 4, readyTimeoutMs = 10_000, allow = 'controller' } = {}) {
  let h; try { h = helperFor(authority, launcher) } catch (e) { return { ok: false, code: e.code } }
  // Gamma E-13: the admitted client is the policy's CONTROLLER (every account service) or, for a service's separate ACCEPTANCE surface only, the provisioned acceptance principal — never anyone else
  const allowSid = allow === 'controller' ? authority.provisioning.controller_sid : allow === 'acceptance_client' ? authority.provisioning.roles.acceptance_client?.sid ?? null : null
  if (typeof allowSid !== 'string' || (allow === 'acceptance_client' && allowSid === authority.provisioning.controller_sid)) return { ok: false, code: 'PIPE.CLIENT_NOT_PROVISIONED' }
  const self = authority.provisioning.roles[role]
  if (!self || typeof self.sid !== 'string' || self.sid === authority.provisioning.controller_sid) return { ok: false, code: 'PIPE.ROLE_NOT_PROVISIONED' }
  if (!endpointOk(endpoint) || typeof onConnection !== 'function' || !Number.isSafeInteger(maxInstances) || maxInstances < 1 || maxInstances > 16) return { ok: false, code: 'PIPE.ARGUMENTS_INVALID' }
  const v = verifyPinnedHelper(h.pin); if (!v.ok) return v
  let child; try { child = spawnHelper(v, ['serve', '--pipe', endpoint, '--allow-sid', allowSid, '--max-instances', String(maxInstances)], h.launcher) } catch { return { ok: false, code: 'NATIVE.HELPER_SPAWN_FAILED' } }
  child.stderr.on('data', () => {}); child.stdin.on('error', () => {})
  const conns = new Map(); const refusals = []; let buf = Buffer.alloc(0); let state = 'starting'; let settle
  const ready = new Promise((r) => { settle = r })
  const stop = (code) => { if (state === 'dead') return; const was = state; state = 'dead'; try { child.kill() } catch { /* gone */ } for (const c of conns.values()) c.closedByPeer(); conns.clear(); if (was === 'starting') settle({ ok: false, code }) }
  const send = (type, id, payload) => { if (state !== 'ready') return; const hdr = Buffer.alloc(HEADER); hdr.write(type, 0, 'latin1'); hdr.writeUInt32BE(id >>> 0, 1); hdr.writeUInt32BE(payload.length, 5); try { child.stdin.write(Buffer.concat([hdr, payload])) } catch { stop('PIPE.HELPER_INPUT_CLOSED') } }
  const json = (p) => { try { const x = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(p)); return plain(x) ? x : null } catch { return null } }
  const timer = setTimeout(() => stop('PIPE.SERVE_READY_TIMEOUT'), readyTimeoutMs); timer.unref?.()
  child.on('error', () => stop('NATIVE.HELPER_SPAWN_FAILED')); child.on('exit', () => { clearTimeout(timer); stop('PIPE.HELPER_EXITED') })
  child.stdout.on('data', (d) => {
    if (state === 'dead') return
    buf = Buffer.concat([buf, d])
    while (buf.length >= HEADER) {
      const type = String.fromCharCode(buf[0]); const id = buf.readUInt32BE(1); const len = buf.readUInt32BE(5)
      if (len > MAX_MUX_PAYLOAD) return stop('PIPE.MUX_FRAME_TOO_LARGE') // refused on the header: the payload is never buffered
      if (buf.length < HEADER + len) break
      const p = buf.subarray(HEADER, HEADER + len); buf = buf.subarray(HEADER + len)
      if (state === 'starting') {
        const l = type === 'L' && id === 0 ? json(p) : null
        if (!l || !exactKeys(l, ['event', 'helper_sha256', 'pipe', 'self_sid']) || l.event !== 'listening') return stop(type === 'X' ? sanitize(json(p)?.error) : 'PIPE.HELPER_REPORT_INVALID')
        if (l.helper_sha256 !== v.sha256) return stop('PROCESS.NATIVE_HELPER_NOT_PINNED_IDENTITY')
        if (l.pipe !== endpoint) return stop('PIPE.HELPER_REPORT_INVALID')
        if (l.self_sid !== self.sid) return stop('PIPE.SERVICE_NOT_PROVISIONED_ACCOUNT') // the service runs in exactly its provisioned account
        clearTimeout(timer); state = 'ready'; settle({ ok: true }); continue
      }
      if (type === 'O') {
        const o = json(p); if (!exactKeys(o, ['client_sid', 'client_pid']) || o.client_sid !== allowSid || !Number.isSafeInteger(o.client_pid) || conns.has(id) || id === 0) return stop('PIPE.HELPER_REPORT_INVALID') // the helper admitted someone else: never trusted
        const c = new ServerConn(id, send); CLIENT_AUTH.set(c, Object.freeze({ client_sid: o.client_sid, client_pid: o.client_pid })); conns.set(id, c)
        c.on('close', () => conns.delete(id)); try { onConnection(c) } catch { c.destroy() }
      } else if (type === 'D') { const c = conns.get(id); if (c && !c.destroyed) c.emit('data', Buffer.from(p)) }
      else if (type === 'C') { const c = conns.get(id); if (c) { conns.delete(id); c.closedByPeer() } }
      else if (type === 'A') { const a = json(p); if (refusals.length < 100) refusals.push(typeof a?.refused === 'string' && CODE.test(a.refused) ? a.refused : 'PIPE.REFUSED') }
      else if (type === 'X') return stop(sanitize(json(p)?.error))
      else return stop('PIPE.MUX_FRAME_UNKNOWN')
    }
  })
  const r = await ready; if (!r.ok) return r
  return Object.freeze({ ok: true, alive: () => state === 'ready', refusals: () => [...refusals],
    close: () => new Promise((resolve) => { if (state === 'dead') return resolve(); child.once('exit', () => resolve()); try { child.stdin.end() } catch { /* closed */ } setTimeout(() => { stop('PIPE.CLOSED'); resolve() }, 3_000).unref?.() }) })
}
const sanitize = (c) => (typeof c === 'string' && CODE.test(c) ? c : 'PIPE.HELPER_FATAL')

/** The service-side verifier: trusts ONLY a connection servePipe admitted for the policy's controller account. */
export function pipeClientVerifier(authority) {
  if (!isPolicyAuthority(authority)) throw fail('PIPE.AUTHORITY_NOT_POLICY')
  const controller = authority.provisioning.controller_sid
  return Object.freeze({ verify: async ({ socket }) => (CLIENT_AUTH.get(socket)?.client_sid === controller ? { ok: true } : { ok: false }) })
}
/** The authenticated client identity of a service-side connection (null for anything this module did not admit). */
export const clientIdentityOf = (conn) => CLIENT_AUTH.get(conn) ?? null

/**
 * THE live entry of an account service: the service is created with the pipe verifier (a Node-owned listener can never satisfy it) and served at the endpoint of `role`'s provisioned handle.
 * @param {{authority:object, role:string, handlers:object, admission:{check:Function}, fence?:object|null, clock?:()=>number, launcher?:string|null, endpointFor?:(handle:string)=>string, maxInstances?:number}} o  admission: is the operation's milestone active for this account (activation-guard.mjs)
 */
export async function servePipeAccountService({ authority, role, handlers, admission, fence = null, clock = Date.now, launcher = null, endpointFor = (handle) => accountEndpoint(handle), maxInstances = 4 } = {}) {
  if (!isPolicyAuthority(authority)) return { ok: false, code: 'PIPE.AUTHORITY_NOT_POLICY' }
  const r = authority.provisioning.roles[role]; if (!r) return { ok: false, code: 'PIPE.ROLE_NOT_PROVISIONED' }
  let service; try { service = createAccountService({ role, account: r.account, handlers, fence, clientVerifier: pipeClientVerifier(authority), admission, clock }) } catch (e) { return { ok: false, code: String(e?.code ?? 'SERVICE.INVALID') } }
  const s = await servePipe({ authority, role, endpoint: endpointFor(r.handle_id), onConnection: (c) => service.handleConnection(c), launcher, maxInstances }); if (!s.ok) return s
  return Object.freeze({ ok: true, service, server: s, close: async () => { await service.close(); await s.close() } })
}
