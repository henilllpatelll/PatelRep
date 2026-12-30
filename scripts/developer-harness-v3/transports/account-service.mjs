// Developer Harness V3 (V3 activation WP-E1) — the ACCOUNT SERVICE skeleton: the process that runs in ONE provisioned account (worker supervisor, review supervisor, reader, publisher, merger, releaser, recovery,
// notifier), owns that account's secret and answers the controller's IPC client (transports/ipc-client.mjs). Deny by default, one request per connection:
//   * the connecting client must be proven to be the controller account (`clientVerifier.verify({socket, role, account})` -> {ok:true}); the real verifier is a reviewed native helper (named-pipe client process ->
//     token owner SID == the provisioned controller SID). No verifier: the service cannot be created;
//   * a request is served only when its role is THIS service's role, its port belongs to that role (LIVE_PORTS) and its operation is allowlisted for that port AND has a configured handler (configuring a handler for
//     any other port / operation is refused at construction);
//   * arguments are a plain object of at most 64 KB; the deadline has not passed; for a WRITE the service's own fence (`fence.admit(generation)`, the durable broker generation fence) admits the request's
//     generation token BEFORE the handler runs — no fence, no token or a refused token is a refusal (`refused: true`, certain);
//   * the milestone of the operation is ACTIVE for this account itself (`admission.check(port, op)` -> null or a code, transports/activation-guard.mjs): asked before the fence, so a refused request raises and stores
//     nothing (SERVICE.REFUSED.INACTIVE, certain), and again every `recheckMs` while the handler runs: once the record is over the handler's AbortSignal fires, and an answer it still returns is replaced by
//     SERVICE.ACTIVATION_ENDED without `refused` (a stopped test run must never read as "tests failed"). No admission: the service cannot be created;
//   * at most `maxConcurrent` handlers run; the handler receives an AbortSignal fired by a cancel frame, the connection closing, the deadline or shutdown;
//   * the answer is `{status, body}`; a body carrying secret-shaped material is NEVER sent (SERVICE.SECRET_IN_RESPONSE); handler errors become a sanitized code (a handler marks a pre-effect refusal `certain:true`).
// The handlers (what the account actually does: the GitHub client of a broker, the VM supervisor, the Telegram call) are supplied per account by reviewed modules; none is written here.
import net from 'node:net'
import { ADMISSION_BRAND } from '../orchestrator/effects/brands.mjs'
import { LIVE_PORTS } from '../orchestrator/live/adapter-ports.mjs'
import { secretMaterialProblems } from '../orchestrator/live/custody.mjs'
import { FRAME_VERSION, FrameDecoder, MAX_REQUEST_FRAME_BYTES, MAX_RESPONSE_FRAME_BYTES, encodeFrame, frameProblem, sanitizeCode } from './frame.mjs'

export const MAX_ARGS_BYTES = 64 * 1024
const plain = (x) => x !== null && typeof x === 'object' && !Array.isArray(x) && Object.getPrototypeOf(x) === Object.prototype
const fail = (code) => Object.assign(new Error(code), { code })
const MAX_TIMER_MS = 2 ** 31 - 1 // above it setTimeout fires at once

/**
 * @param {{role:string, account:string, handlers:Record<string,Record<string,Function>>, fence?:{admit:Function}|null, clientVerifier:{verify:Function}, admission:{check:(port:string, op:string)=>Promise<string|null>} (branded),
 *          clock?:()=>number, recheckMs?:number, maxConcurrent?:number, maxRequestBytes?:number, maxResponseBytes?:number, verifyTimeoutMs?:number}} o
 */
export function createAccountService({ role, account, handlers, fence = null, clientVerifier, admission, clock = Date.now, recheckMs = 5000, maxConcurrent = 4, maxRequestBytes = MAX_REQUEST_FRAME_BYTES, maxResponseBytes = MAX_RESPONSE_FRAME_BYTES, verifyTimeoutMs = 5000 }) {
  const ports = Object.keys(LIVE_PORTS).filter((id) => LIVE_PORTS[id].role === role)
  if (!ports.length || role === 'controller') throw fail('SERVICE.ROLE_NOT_ACCOUNT_OWNED')
  if (typeof account !== 'string' || !account) throw fail('SERVICE.ACCOUNT_REQUIRED')
  if (!clientVerifier || typeof clientVerifier.verify !== 'function') throw fail('SERVICE.CLIENT_VERIFIER_MISSING')
  if (typeof admission !== 'object' || admission === null || !ADMISSION_BRAND.has(admission) || typeof admission.check !== 'function') throw fail('SERVICE.ADMISSION_MISSING') // only an admission made by transports/activation-guard.mjs (or a test stand-in)
  if (!plain(handlers)) throw fail('SERVICE.HANDLERS_REQUIRED')
  for (const [port, ops] of Object.entries(handlers)) {
    if (!ports.includes(port) || !plain(ops)) throw fail('SERVICE.HANDLER_NOT_ALLOWED')
    for (const [op, h] of Object.entries(ops)) if (!Object.hasOwn(LIVE_PORTS[port].ops, op) || typeof h !== 'function') throw fail('SERVICE.HANDLER_NOT_ALLOWED')
  }
  const inflight = new Set(); const sockets = new Set(); let closing = false; let server = null
  /** The activation question for one operation: null = go on, otherwise a code. `gone` (the request was cancelled, is too late or lost its connection) ends the wait; the caller then looks at the signal. */
  const inactive = (f, gone) => Promise.race([(async () => admission.check(f.port, f.op))().then((c) => (c === null ? null : sanitizeCode(c, 'ACTIVATION.UNAVAILABLE')), () => 'ACTIVATION.UNAVAILABLE'), gone])

  function handleConnection(sock) {
    if (closing) { sock.destroy(); return }
    sockets.add(sock); sock.on('close', () => sockets.delete(sock))
    sock.on('error', () => {})
    let state = 'verifying'; let reqId = null; let ac = null
    const dec = new FrameDecoder(maxRequestBytes)
    const send = (obj) => { if (sock.destroyed) return; let buf; try { buf = encodeFrame(obj, maxResponseBytes) } catch { buf = encodeFrame({ v: FRAME_VERSION, type: 'error', id: obj.id, code: 'SERVICE.RESPONSE_TOO_LARGE' }, maxResponseBytes) } sock.end(buf) }
    const refuse = (id, code) => { state = 'done'; send({ v: FRAME_VERSION, type: 'error', id, code: sanitizeCode(code, 'SERVICE.REFUSED'), refused: true }) }
    const pending = []
    const verifyTimer = setTimeout(() => { if (state === 'verifying') { state = 'done'; sock.destroy() } }, verifyTimeoutMs); verifyTimer.unref?.()
    Promise.resolve().then(() => clientVerifier.verify({ socket: sock, role, account })).then((v) => v, () => null).then((v) => {
      clearTimeout(verifyTimer)
      if (state !== 'verifying') return
      if (v?.ok !== true) { state = 'done'; sock.destroy(); return } // an unproven client gets no byte
      state = 'ready'; for (const c of pending.splice(0)) onData(c)
    })
    sock.on('close', () => ac?.abort()) // the client closing the connection cancels the request
    sock.on('data', (c) => (state === 'verifying' ? pending.push(c) : onData(c)))
    function onData(chunk) {
      if (state === 'done') return
      let frames; try { frames = dec.push(chunk) } catch { state = 'done'; ac?.abort(); sock.destroy(); return } // a malformed or oversize frame: drop the connection, answer nothing
      for (const f of frames) {
        if (state === 'running') { if (f.type === 'cancel' && frameProblem(f, 'cancel') === null && f.id === reqId) { ac?.abort(); continue } state = 'done'; ac?.abort(); sock.destroy(); return }
        if (state !== 'ready') return
        if (f.type !== 'request' || frameProblem(f, 'request') !== null) { state = 'done'; sock.destroy(); return }
        serve(f)
      }
    }
    async function serve(f) {
      reqId = f.id
      if (f.role !== role) return refuse(f.id, 'SERVICE.REFUSED.WRONG_ROLE')
      const def = Object.hasOwn(LIVE_PORTS, f.port) ? LIVE_PORTS[f.port] : null
      if (!def || def.role !== role) return refuse(f.id, 'SERVICE.REFUSED.PORT_NOT_SERVED')
      if (!Object.hasOwn(def.ops, f.op) || typeof handlers[f.port]?.[f.op] !== 'function') return refuse(f.id, 'SERVICE.REFUSED.OPERATION_NOT_ALLOWED')
      if (Buffer.byteLength(JSON.stringify(f.args)) > MAX_ARGS_BYTES) return refuse(f.id, 'SERVICE.REFUSED.ARGS_TOO_LARGE')
      if (clock() > f.deadline_at) return refuse(f.id, 'SERVICE.REFUSED.DEADLINE_PASSED')
      if (closing) return refuse(f.id, 'SERVICE.REFUSED.SHUTTING_DOWN')
      // running from here on, although nothing has run yet: while the activation is asked, a cancel, the deadline, a closed connection and a second request frame must be seen
      ac = new AbortController(); state = 'running'; let late = false; const { signal } = ac
      const gone = new Promise((r) => { signal.addEventListener('abort', () => r('SERVICE.ABORTED'), { once: true }) })
      const deadline = setTimeout(() => { late = true; ac.abort() }, Math.min(MAX_TIMER_MS, Math.max(0, f.deadline_at - clock()))); deadline.unref?.()
      const drop = (code) => { clearTimeout(deadline); if (state === 'running') refuse(f.id, code) } // certain: nothing ran
      const closed = await inactive(f, gone)
      if (closing) return drop('SERVICE.REFUSED.SHUTTING_DOWN')
      if (late || clock() > f.deadline_at) return drop('SERVICE.REFUSED.DEADLINE_PASSED')
      if (signal.aborted) return drop('SERVICE.REFUSED.CANCELLED')
      if (closed !== null) return drop(`SERVICE.REFUSED.INACTIVE:${closed}`.slice(0, 80))
      const write = def.ops[f.op].effect === 'write'
      let generation
      if (write) {
        if (!fence || typeof fence.admit !== 'function') return drop('SERVICE.REFUSED.NO_FENCE')
        if (!Object.hasOwn(f, 'generation')) return drop('SERVICE.REFUSED.GENERATION_MISSING')
        let a; try { a = fence.admit(f.generation) } catch { a = { ok: false, code: 'GENERATION.FENCE_FAILED' } }
        if (a?.ok !== true) return drop(`SERVICE.REFUSED.FENCE:${sanitizeCode(a?.code, 'GENERATION.REFUSED')}`.slice(0, 80))
        generation = a.generation
      }
      if (inflight.size >= maxConcurrent) return drop('SERVICE.REFUSED.BUSY')
      const entry = { ac }; inflight.add(entry)
      let ended = false; let watch = null
      const again = () => { watch = setTimeout(async () => { const code = await inactive(f, gone); if (signal.aborted || !inflight.has(entry)) return; if (code === null) again(); else { ended = true; ac.abort() } }, recheckMs); watch.unref?.() }
      again()
      let out
      try {
        const r = await handlers[f.port][f.op](structuredClone(f.args), { signal, generation, port: f.port, op: f.op })
        if (ended) out = { v: FRAME_VERSION, type: 'error', id: f.id, code: 'SERVICE.ACTIVATION_ENDED' } // stopped on the way: what it returned may be half a result, and it ran, so not certain
        else if (!plain(r) || !Number.isInteger(r.status) || r.status < 100 || r.status > 599 || !plain(r.body) || Object.keys(r).some((k) => k !== 'status' && k !== 'body')) out = { v: FRAME_VERSION, type: 'error', id: f.id, code: 'SERVICE.RESPONSE_INVALID' }
        else if (secretMaterialProblems(r.body).length) out = { v: FRAME_VERSION, type: 'error', id: f.id, code: 'SERVICE.SECRET_IN_RESPONSE' } // never echoed
        else out = { v: FRAME_VERSION, type: 'response', id: f.id, status: r.status, body: r.body }
      } catch (e) {
        out = { v: FRAME_VERSION, type: 'error', id: f.id, code: sanitizeCode(e?.code, 'SERVICE.HANDLER_FAILED'), ...(Number.isSafeInteger(e?.reset_at) ? { reset_at: e.reset_at } : {}), ...(e?.certain === true && !ended ? { refused: true } : {}) }
      } finally { clearTimeout(deadline); clearTimeout(watch); inflight.delete(entry) }
      state = 'done'; send(out)
    }
  }

  return Object.freeze({
    role, account, handleConnection,
    /** Listen on the account's endpoint (a named pipe / unix socket path from the provisioning handle). */
    listen(endpoint) { if (server) throw fail('SERVICE.ALREADY_LISTENING'); server = net.createServer(handleConnection); return new Promise((resolve, reject) => { server.once('error', reject); server.listen(endpoint, () => { server.removeListener('error', reject); server.on('error', () => {}); resolve(endpoint) }) }) },
    /** Graceful shutdown: no new connection or request is served; running handlers get `graceMs` to finish, then their AbortSignal fires; after a second `graceMs` every connection is destroyed. */
    async close({ graceMs = 2000 } = {}) {
      closing = true; const closed = server ? new Promise((r) => server.close(() => r())) : Promise.resolve()
      const wait = async (ms, busy) => { const until = Date.now() + ms; while (busy() && Date.now() < until) await new Promise((r) => setTimeout(r, 10)) }
      await wait(graceMs, () => inflight.size > 0)
      for (const e of inflight) e.ac.abort()
      await wait(graceMs, () => inflight.size > 0)
      await wait(graceMs, () => sockets.size > 0) // answers already written are flushed before anything is cut
      for (const s of sockets) s.destroy()
      await closed
    },
    inflight: () => inflight.size,
  })
}
