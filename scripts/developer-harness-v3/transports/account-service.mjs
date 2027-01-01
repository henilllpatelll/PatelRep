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
//     SERVICE.ACTIVATION_ENDED without `refused` (a stopped test run must never read as "tests failed"); an error it throws keeps its own code, also without `refused`. The handler context also carries `recheck()` (waits for the
//     question of its own operation when one is open or the last answer is `recheckMs` old) and the synchronous `young()` (no question open, last answer younger than `recheckMs`): a handler starts a blocking call or a
//     reservation only when `young()` is true in the same synchronous stretch. The age of an answer counts from the moment its question was ASKED (the last asking of that question), never from the moment the answer
//     was noticed: no block of the event loop between the question and the use can make an old answer young. No admission: the service cannot be created;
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
const STALL_TICK_MS = 1000; const STALL_BLOCKED_MS = 3000; const STALL_RETRIES = 2 // 5h B-3 (N1): see askOnce / judged

/**
 * @param {{role:string, account:string, handlers:Record<string,Record<string,Function>>, fence?:{admit:Function}|null, clientVerifier:{verify:Function}, admission:{check:(port:string, op:string)=>Promise<string|null>} (branded),
 *          clock?:()=>number, recheckMs?:number, maxConcurrent?:number, maxRequestBytes?:number, maxResponseBytes?:number, verifyTimeoutMs?:number}} o
 */
export function createAccountService({ role, account, handlers, fence = null, clientVerifier, admission, clock = Date.now, recheckMs = 5000, maxConcurrent = 4, maxRequestBytes = MAX_REQUEST_FRAME_BYTES, maxResponseBytes = MAX_RESPONSE_FRAME_BYTES, verifyTimeoutMs = 5000 }) {
  const ports = Object.keys(LIVE_PORTS).filter((id) => LIVE_PORTS[id].role === role)
  if (!ports.length || role === 'controller') throw fail('SERVICE.ROLE_NOT_ACCOUNT_OWNED')
  if (typeof recheckMs !== 'number' || !Number.isFinite(recheckMs) || recheckMs <= 0) throw fail('SERVICE.RECHECK_INVALID') // 5h B-3 (V3-2): with 0 or NaN the answer of a request is never young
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
  /**
   * One question with its STALL measured (5h B-3, N1): a 1 s counter ticks while the question is open; time of the question minus ticks x 1 s is how long the event loop was blocked meanwhile, exact to one tick (1 s: a block must exceed the limit by about that much to count for certain) (a guest call that
   * blocks it makes the store's own timer end a good answer as a refusal, because overdue timers run before the reading thread's message). Time is read from the global performance.now() at the time of each call.
   * The counter ends on every way out of the question (an answer, or `gone`, which the cancel, the deadline, a closed connection, the shutdown and the end of the request all fire).
   */
  async function askOnce(f, gone) {
    let ticks = 0; const began = performance.now(); const tick = setInterval(() => { ticks += 1 }, STALL_TICK_MS); tick.unref?.()
    try { const code = await inactive(f, gone); return { code, began, blocked: performance.now() - began - ticks * STALL_TICK_MS } } finally { clearInterval(tick) }
  }
  /** A refusal that came while the loop was blocked for more than STALL_BLOCKED_MS is no answer: ask again, at most STALL_RETRIES more times, then the refusal counts. null counts always, a cancelled question is not asked again.
   *  It gives back the code AND the time (performance.now()) at which its LAST asking began: the age of the answer counts from there (5h B-3, R4-2). */
  async function judged(f, gone, signal) {
    for (let n = 0; ; n += 1) { const { code, blocked, began } = await askOnce(f, gone); if (code === null || signal.aborted || n >= STALL_RETRIES || blocked <= STALL_BLOCKED_MS) return { code, began } }
  }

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
      const { code: closed, began: enteredAt } = await judged(f, gone, signal)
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
      // ONE question at a time for the timer and for recheck() (5h B-3, N1): its judgement is made once, here. A question is also ended when the request is over (the abort in the finally below fires `gone`: an admission that never answers keeps nothing open).
      // `answeredAt` is the time at which the LAST asking of the last answered question began (5h B-3, R4-2): the entry question's own, then that of every later one; never the time at which an answer was noticed.
      let open = null; let answeredAt = enteredAt
      const ask = () => open ?? (open = (async () => {
        try { const { code, began } = await judged(f, gone, signal); if (!signal.aborted && inflight.has(entry)) { answeredAt = began; if (code !== null) { ended = true; ac.abort() } } return code } finally { open = null }
      })())
      /** SYNCHRONOUS (5h B-3, Y2): is the last answer of this request young at this very moment? Not aborted, no question open, the last answer younger than recheckMs, its age counted from the moment its question was ASKED. A handler that reserves
       *  or marks something asks it in the same synchronous stretch as the step itself: while another operation's blocking call runs no timer runs, so an answer that was young when it came in can be old when the step is reached;
       *  a block inside the question itself, or between the answer and its use, makes the answer old for the same reason (the age never starts later than the question). */
      const young = () => !signal.aborted && open === null && performance.now() - answeredAt < recheckMs
      /** the handler's wait before it starts a blocking call: a question open = wait for it; the last answer is recheckMs old or older (counted from the moment its question was asked) = ask now; else return at once. It never rejects and answers nothing: the caller looks at the signal. */
      const recheck = async () => { if (signal.aborted || young()) return; try { await ask() } catch { /* the question never rejects */ } }
      const again = () => { watch = setTimeout(async () => { const code = await ask(); if (signal.aborted || !inflight.has(entry)) return; if (code === null) again() }, recheckMs); watch.unref?.() }
      again()
      let out
      try {
        const r = await handlers[f.port][f.op](structuredClone(f.args), { signal, generation, port: f.port, op: f.op, recheck, young })
        if (ended) out = { v: FRAME_VERSION, type: 'error', id: f.id, code: 'SERVICE.ACTIVATION_ENDED' } // stopped on the way: what it returned may be half a result, and it ran, so not certain
        else if (!plain(r) || !Number.isInteger(r.status) || r.status < 100 || r.status > 599 || !plain(r.body) || Object.keys(r).some((k) => k !== 'status' && k !== 'body')) out = { v: FRAME_VERSION, type: 'error', id: f.id, code: 'SERVICE.RESPONSE_INVALID' }
        else if (secretMaterialProblems(r.body).length) out = { v: FRAME_VERSION, type: 'error', id: f.id, code: 'SERVICE.SECRET_IN_RESPONSE' } // never echoed
        else out = { v: FRAME_VERSION, type: 'response', id: f.id, status: r.status, body: r.body }
      } catch (e) {
        out = { v: FRAME_VERSION, type: 'error', id: f.id, code: sanitizeCode(e?.code, 'SERVICE.HANDLER_FAILED'), ...(Number.isSafeInteger(e?.reset_at) ? { reset_at: e.reset_at } : {}), ...(e?.certain === true && !ended ? { refused: true } : {}) }
      } finally { clearTimeout(deadline); clearTimeout(watch); inflight.delete(entry); ac.abort() } // 5h B-3 (V3-2): a request that is over is aborted: what a handler still has running of it is refused at its next guest call and asks nothing more (the answer is built before)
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
