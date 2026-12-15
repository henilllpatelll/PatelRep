// V3 activation WP-E1 — the shared TRANSPORT INFRASTRUCTURE: frame codec, controller-side IPC client, account service skeleton, the per-port transport module, the reviewed-transport registry and its brand, and the
// REAL assembly's acceptance rule. Hermetic: loopback named pipes / unix sockets created and closed inside each test, fixture peer / client verifiers, synthetic SIDs, synthetic pins over files of this tree or a
// temporary fixture module. No network, account, credential or external effect exists anywhere in this file.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { createHash, randomBytes } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { GATES } from '../orchestrator/activation-gates.mjs'
import { LIVE_PORTS, createLivePort } from '../orchestrator/live/adapter-ports.mjs'
import { ROLE_ACCOUNTS } from '../orchestrator/live/custody.mjs'
import { assembleLive } from '../orchestrator/live/live-assembly.mjs'
import { SHARED_TRANSPORT_MODULES, isReviewedTransport, mintReviewedTransport, reviewedTransportIdentity, reviewedTransportProblems, transportPinProblem } from '../orchestrator/live/reviewed-transports.mjs'
import { FRAME_VERSION, FrameDecoder, encodeFrame, frameProblem } from '../transports/frame.mjs'
import { accountEndpoint, createIpcClient } from '../transports/ipc-client.mjs'
import { createAccountService } from '../transports/account-service.mjs'
import { createPortTransport } from '../transports/account-port-transport.mjs'
import { PORT_TRANSPORT_TABLE, SUPERVISOR_HANDLER_PLAN } from '../transports/port-table.mjs'
import { V3_ROOT, mintReviewedTransports } from '../transports/registry.mjs'
import { RegisterBoundPortRuntime } from './support/inert-live-assembly.mjs'

const V3 = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const CLOSED = GATES.map((g) => ({ ...g, status: 'closed' }))
const sid = (n) => `S-1-5-21-1111111111-2222222222-3333333333-${1000 + n}`
const OK = Object.freeze({ verify: async () => ({ ok: true }) })
const NO = Object.freeze({ verify: async () => ({ ok: false, code: 'PEER.SID_MISMATCH' }) })
const fence = { admit: (g) => (g && g.gen === 7 ? { ok: true, generation: 7 } : { ok: false, code: 'GENERATION.STALE' }) }
const endpoint = () => (process.platform === 'win32' ? `\\\\.\\pipe\\dh3-e1-test-${randomBytes(8).toString('hex')}` : path.join(mkdtempSync(path.join(os.tmpdir(), 'dh3e1-')), 's.sock'))
const sha = (b) => createHash('sha256').update(b).digest('hex')
const until = async (fn, ms = 3000) => { const end = Date.now() + ms; while (!fn()) { if (Date.now() > end) throw new Error('until: timed out'); await new Promise((r) => setTimeout(r, 10)) } }
const code = (c, extra = {}) => (e) => { assert.equal(e.code, c, `${e.code} != ${c}`); for (const [k, v] of Object.entries(extra)) assert.equal(e[k], v, `${k}`); return true }
const PROVISIONING = Object.freeze({ controller_sid: sid(1), roles: Object.freeze({
  worker_supervisor: { account: 'dh3-worker', sid: sid(2), handle_id: 'worker-supervisor' }, review_supervisor: { account: 'dh3-worker', sid: sid(2), handle_id: 'review-supervisor' },
  delivery_verifier: { account: 'dh3-reader', sid: sid(3), handle_id: 'reader' }, publisher: { account: 'dh3-publisher', sid: sid(4), handle_id: 'publisher' }, merge: { account: 'dh3-merger', sid: sid(5), handle_id: 'merger' },
  production_release: { account: 'dh3-releaser', sid: sid(6), handle_id: 'releaser' }, production_recovery: { account: 'dh3-recovery', sid: sid(7), handle_id: 'recovery' },
  controller: { account: 'dh3-controller', sid: sid(1), handle_id: 'controller' }, notifier: { account: 'dh3-notifier', sid: sid(8), handle_id: 'notifier' } }) }) // V3 activation: the notifier is its own account

/** Raw client: write bytes, collect every frame until the service closes the connection. */
function raw(ep, bytes) {
  return new Promise((resolve) => {
    const s = net.connect(ep); const dec = new FrameDecoder(1 << 20); const frames = []; let bad = null
    s.on('connect', () => s.write(bytes)); s.on('data', (c) => { try { frames.push(...dec.push(c)) } catch (e) { bad = e.code } }); s.on('error', () => {}); s.on('close', () => resolve({ frames, bad }))
  })
}
const reqFrame = (o) => encodeFrame({ v: FRAME_VERSION, type: 'request', id: randomBytes(16).toString('hex'), role: 'merge', port: 'merger', op: 'merge_pull', args: {}, deadline_at: Date.now() + 60_000, ...o }, 1 << 20)

test('frame codec: exact round trip across chunk boundaries; the bound is enforced on the HEADER; malformed input poisons the decoder', () => {
  const a = encodeFrame({ x: 1 }, 100); const b = encodeFrame({ y: 'z' }, 100); const d = new FrameDecoder(100)
  assert.deepEqual([...d.push(a.subarray(0, 3)), ...d.push(Buffer.concat([a.subarray(3), b]))], [{ x: 1 }, { y: 'z' }])
  const head = Buffer.alloc(4); head.writeUInt32BE(101); const big = new FrameDecoder(100); assert.throws(() => big.push(head), /FRAME\.TOO_LARGE/, 'refused on the 4-byte header, before any body byte')
  assert.throws(() => big.push(encodeFrame({ x: 1 }, 100)), /FRAME\.TOO_LARGE/, 'poisoned: never resynchronized')
  const frame = (body) => { const h = Buffer.alloc(4); h.writeUInt32BE(body.length); return Buffer.concat([h, body]) }
  assert.throws(() => new FrameDecoder(100).push(frame(Buffer.from('abc'))), /FRAME\.MALFORMED_JSON/); assert.throws(() => new FrameDecoder(100).push(frame(Buffer.from('[1]'))), /FRAME\.NOT_AN_OBJECT/)
  assert.throws(() => new FrameDecoder(100).push(frame(Buffer.from([0x7b, 0xff, 0x7d]))), /FRAME\.NOT_UTF8/); assert.throws(() => new FrameDecoder(100).push(Buffer.alloc(4)), /FRAME\.TOO_LARGE/, 'a zero-length frame')
  assert.throws(() => encodeFrame({ s: 'x'.repeat(200) }, 100), /FRAME\.TOO_LARGE/); assert.throws(() => encodeFrame([1], 100), /FRAME\.NOT_AN_OBJECT/)
  const id = 'a'.repeat(32)
  assert.equal(frameProblem({ v: 1, type: 'request', id, role: 'merge', port: 'merger', op: 'merge_pull', args: {}, deadline_at: 1, token: 'x' }, 'request'), 'FRAME.REQUEST_KEYS', 'no extra key (a credential) travels in a request')
  assert.equal(frameProblem({ v: 1, type: 'error', id, code: 'X.Y', refused: false }, 'error'), 'FRAME.ERROR_FIELDS'); assert.equal(frameProblem({ v: 1, type: 'error', id, code: 'X.Y', refused: true, reset_at: 5 }, 'error'), null)
  assert.equal(frameProblem({ v: 1, type: 'response', id: 'short', status: 200, body: {} }, 'response'), 'FRAME.ENVELOPE_INVALID'); assert.equal(frameProblem({ v: 1, type: 'response', id, status: 200, body: [] }, 'response'), 'FRAME.RESPONSE_FIELDS')
})

test('loopback end to end: port transport -> IPC client -> account service; writes are fenced by the SERVICE\'s own fence; refusals are certain, reads need no fence', async () => {
  const ep = endpoint(); const calls = []
  const svc = createAccountService({ role: 'merge', account: 'dh3-merger', fence, clientVerifier: OK, handlers: { merger: { merge_pull: async (args, o) => { calls.push({ args, gen: o.generation, port: o.port, op: o.op }); return { status: 200, body: { merged: true, n: args.n } } } } } })
  await svc.listen(ep)
  try {
    const ipc = createIpcClient({ endpoint: ep, role: 'merge', expectedSid: sid(5), peerVerifier: OK }); const t = createPortTransport({ portId: 'merger', ipc, timeoutMs: 5000 })
    assert.deepEqual(await t('merge_pull', { n: 3 }, { generation: { gen: 7 } }), { status: 200, body: { merged: true, n: 3 } })
    assert.deepEqual(calls, [{ args: { n: 3 }, gen: 7, port: 'merger', op: 'merge_pull' }], 'the handler ran once with the fence-admitted generation')
    await assert.rejects(t('merge_pull', { n: 4 }), code('SERVICE.REFUSED.GENERATION_MISSING', { uncertain: false })); await assert.rejects(t('merge_pull', { n: 5 }, { generation: { gen: 6 } }), code('SERVICE.REFUSED.FENCE:GENERATION.STALE', { uncertain: false }))
    assert.equal(calls.length, 1, 'a refused write never reaches the handler')
    await assert.rejects(ipc.request({ port: 'publisher', op: 'push_ref', args: {} }), code('TRANSPORT.PORT_NOT_THIS_ACCOUNT')); await assert.rejects(ipc.request({ port: 'merger', op: 'push_ref', args: {} }), code('TRANSPORT.OPERATION_NOT_ALLOWED'))
    assert.throws(() => createPortTransport({ portId: 'merger', ipc: { role: 'merge', request: async () => ({}) }, timeoutMs: 5 }), /IPC_CLIENT_NOT_FOR_THIS_ROLE/, 'only the reviewed client'); assert.throws(() => createPortTransport({ portId: 'backup_restore', ipc, timeoutMs: 5 }), /PORT_NOT_ACCOUNT_OWNED/)
  } finally { await svc.close({ graceMs: 50 }) }
  const ep2 = endpoint(); const unfenced = createAccountService({ role: 'merge', account: 'dh3-merger', clientVerifier: OK, handlers: { merger: { merge_pull: async () => ({ status: 200, body: {} }) } } }); await unfenced.listen(ep2)
  try { await assert.rejects(createIpcClient({ endpoint: ep2, role: 'merge', expectedSid: sid(5), peerVerifier: OK }).request({ port: 'merger', op: 'merge_pull', args: {}, generation: { gen: 7 } }), code('SERVICE.REFUSED.NO_FENCE', { uncertain: false })) } finally { await unfenced.close({ graceMs: 50 }) }
  const ep3 = endpoint(); const reader = createAccountService({ role: 'delivery_verifier', account: 'dh3-reader', clientVerifier: OK, handlers: { production_reader: { read_runs: async () => ({ status: 200, body: { runs: [] } }) } } }); await reader.listen(ep3)
  try { assert.deepEqual(await createIpcClient({ endpoint: ep3, role: 'delivery_verifier', expectedSid: sid(3), peerVerifier: OK }).request({ port: 'production_reader', op: 'read_runs', args: {} }), { status: 200, body: { runs: [] } }, 'a read needs no fence') } finally { await reader.close({ graceMs: 50 }) }
})

test('account service deny-by-default: wrong role, foreign port, unlisted or unconfigured operation, oversize arguments, a passed deadline and malformed or oversize frames are refused; configuration outside the role is refused at construction', async () => {
  assert.throws(() => createAccountService({ role: 'merge', account: 'dh3-merger', clientVerifier: OK, handlers: { publisher: { push_ref: async () => ({}) } } }), /SERVICE\.HANDLER_NOT_ALLOWED/)
  assert.throws(() => createAccountService({ role: 'merge', account: 'dh3-merger', clientVerifier: OK, handlers: { merger: { delete_repository: async () => ({}) } } }), /SERVICE\.HANDLER_NOT_ALLOWED/)
  assert.throws(() => createAccountService({ role: 'merge', account: 'dh3-merger', handlers: {} }), /SERVICE\.CLIENT_VERIFIER_MISSING/); assert.throws(() => createAccountService({ role: 'controller', account: 'dh3-controller', clientVerifier: OK, handlers: {} }), /SERVICE\.ROLE_NOT_ACCOUNT_OWNED/)
  const ep = endpoint(); let ran = 0
  const svc = createAccountService({ role: 'merge', account: 'dh3-merger', fence, clientVerifier: OK, maxRequestBytes: 128 * 1024, handlers: { merger: { merge_pull: async () => { ran += 1; return { status: 200, body: {} } } } } }); await svc.listen(ep)
  try {
    const one = async (o) => { const r = await raw(ep, reqFrame(o)); assert.equal(r.frames.length, 1); assert.equal(r.frames[0].refused, true); return r.frames[0].code }
    assert.equal(await one({ role: 'delivery_verifier' }), 'SERVICE.REFUSED.WRONG_ROLE'); assert.equal(await one({ port: 'publisher', op: 'push_ref' }), 'SERVICE.REFUSED.PORT_NOT_SERVED')
    assert.equal(await one({ op: 'force_merge' }), 'SERVICE.REFUSED.OPERATION_NOT_ALLOWED'); assert.equal(await one({ port: '__proto__' }), 'SERVICE.REFUSED.PORT_NOT_SERVED')
    assert.equal(await one({ args: { blob: 'x'.repeat(70 * 1024) }, generation: { gen: 7 } }), 'SERVICE.REFUSED.ARGS_TOO_LARGE'); assert.equal(await one({ deadline_at: Date.now() - 1, generation: { gen: 7 } }), 'SERVICE.REFUSED.DEADLINE_PASSED')
    for (const bytes of [Buffer.from([0, 0, 0, 3, 0x61, 0x62, 0x63]), (() => { const h = Buffer.alloc(4); h.writeUInt32BE(200 * 1024); return h })(), encodeFrame({ v: 1, type: 'cancel', id: 'a'.repeat(32) }, 1000), reqFrame({ extra: 1 })]) {
      const r = await raw(ep, bytes); assert.deepEqual(r.frames, [], 'a malformed / oversize / out-of-order frame gets NO answer: the connection is dropped')
    }
    assert.equal(ran, 0, 'no handler ran for any refused request')
  } finally { await svc.close({ graceMs: 50 }) }
})

test('cancellation, timeout, concurrency bound, response bounds and secrets: a cancelled or timed-out WRITE is uncertain and aborts the handler; a refused one is certain; no secret crosses either way', async () => {
  const ep = endpoint(); let started = 0; let aborted = 0; let release = null
  const slow = async (args, { signal }) => { started += 1; return new Promise((resolve, reject) => { release = () => resolve({ status: 200, body: { late: true } }); signal.addEventListener('abort', () => { aborted += 1; reject(Object.assign(new Error('x'), { code: 'HANDLER.ABORTED' })) }, { once: true }) }) }
  const svc = createAccountService({ role: 'merge', account: 'dh3-merger', fence, clientVerifier: OK, maxConcurrent: 1, handlers: { merger: { merge_pull: slow } } }); await svc.listen(ep)
  const ipc = createIpcClient({ endpoint: ep, role: 'merge', expectedSid: sid(5), peerVerifier: OK }); const gen = { gen: 7 }
  try {
    const ac = new AbortController(); const p = ipc.request({ port: 'merger', op: 'merge_pull', args: {}, generation: gen, signal: ac.signal }); await until(() => started === 1)
    ac.abort(); await assert.rejects(p, code('TRANSPORT.CANCELLED', { uncertain: true })); await until(() => aborted === 1)
    const q = ipc.request({ port: 'merger', op: 'merge_pull', args: {}, generation: gen, timeoutMs: 150 }); await assert.rejects(q, code('TRANSPORT.TIMEOUT', { uncertain: true })); await until(() => aborted === 2)
    await until(() => svc.inflight() === 0)
    const first = ipc.request({ port: 'merger', op: 'merge_pull', args: {}, generation: gen }); await until(() => started === 3)
    await assert.rejects(ipc.request({ port: 'merger', op: 'merge_pull', args: {}, generation: gen }), code('SERVICE.REFUSED.BUSY', { uncertain: false }), 'bounded concurrency: refused, certain')
    release(); assert.deepEqual(await first, { status: 200, body: { late: true } })
  } finally { await svc.close({ graceMs: 50 }) }
  const ep2 = endpoint(); let handled = 0
  const svc2 = createAccountService({ role: 'delivery_verifier', account: 'dh3-reader', clientVerifier: OK, handlers: { production_reader: { read_runs: async (a) => { handled += 1; return { status: 200, body: a.big ? { blob: 'x'.repeat(4096) } : a.leak ? { note: `ghs_${'a'.repeat(36)}` } : { ok: true } } } } } }); await svc2.listen(ep2)
  try {
    const small = createIpcClient({ endpoint: ep2, role: 'delivery_verifier', expectedSid: sid(3), peerVerifier: OK, maxResponseBytes: 1024 })
    await assert.rejects(small.request({ port: 'production_reader', op: 'read_runs', args: { big: true } }), code('FRAME.TOO_LARGE', { uncertain: false }), 'an oversize answer is refused on its header')
    await assert.rejects(small.request({ port: 'production_reader', op: 'read_runs', args: { leak: true } }), code('SERVICE.SECRET_IN_RESPONSE'), 'a secret-shaped answer is never sent')
    const before = handled; await assert.rejects(small.request({ port: 'production_reader', op: 'read_runs', args: { token: 'abc' } }), code('TRANSPORT.SECRET_IN_REQUEST')); assert.equal(handled, before, 'refused before any connection')
    await assert.rejects(createIpcClient({ endpoint: ep2, role: 'delivery_verifier', expectedSid: sid(3), peerVerifier: null }).request({ port: 'production_reader', op: 'read_runs', args: {} }), code('TRANSPORT.PEER_VERIFIER_MISSING'))
    await assert.rejects(createIpcClient({ endpoint: ep2, role: 'delivery_verifier', expectedSid: sid(3), peerVerifier: NO }).request({ port: 'production_reader', op: 'read_runs', args: {} }), code('TRANSPORT.PEER_NOT_VERIFIED', { uncertain: false }))
    await assert.rejects(createIpcClient({ endpoint: ep2, role: 'delivery_verifier', expectedSid: sid(3), peerVerifier: { verify: async () => { throw new Error('native helper crashed') } } }).request({ port: 'production_reader', op: 'read_runs', args: {} }), code('TRANSPORT.PEER_NOT_VERIFIED'))
    assert.equal(handled, before, 'an unproven server never receives the request')
    assert.throws(() => createIpcClient({ endpoint: ep2, role: 'delivery_verifier', expectedSid: 'S-1-1-0', peerVerifier: OK }), /EXPECTED_SID_INVALID/)
  } finally { await svc2.close({ graceMs: 50 }) }
  const ep3 = endpoint(); let ran = 0
  const strict = createAccountService({ role: 'delivery_verifier', account: 'dh3-reader', clientVerifier: NO, handlers: { production_reader: { read_runs: async () => { ran += 1; return { status: 200, body: {} } } } } }); await strict.listen(ep3)
  try { await assert.rejects(createIpcClient({ endpoint: ep3, role: 'delivery_verifier', expectedSid: sid(3), peerVerifier: OK }).request({ port: 'production_reader', op: 'read_runs', args: {} }), code('TRANSPORT.CONNECTION_LOST', { uncertain: false })); assert.equal(ran, 0, 'an unproven CLIENT gets no service') } finally { await strict.close({ graceMs: 50 }) }
  // graceful shutdown: the running handler is aborted after the grace period; nothing new is served
  const ep4 = endpoint(); let s4 = 0; const svc4 = createAccountService({ role: 'merge', account: 'dh3-merger', fence, clientVerifier: OK, handlers: { merger: { merge_pull: async (a, { signal }) => { s4 += 1; return new Promise((_, rej) => signal.addEventListener('abort', () => rej(Object.assign(new Error('x'), { code: 'HANDLER.ABORTED' })))) } } } }); await svc4.listen(ep4)
  const c4 = createIpcClient({ endpoint: ep4, role: 'merge', expectedSid: sid(5), peerVerifier: OK }); const p4 = c4.request({ port: 'merger', op: 'merge_pull', args: {}, generation: gen4() }); await until(() => s4 === 1)
  const r4 = assert.rejects(p4, code('HANDLER.ABORTED', { uncertain: true })); await svc4.close({ graceMs: 50 }); await r4; assert.equal(svc4.inflight(), 0)
  await assert.rejects(c4.request({ port: 'merger', op: 'merge_pull', args: {}, generation: gen4() }), (e) => ['TRANSPORT.UNREACHABLE', 'TRANSPORT.CONNECTION_LOST'].includes(e.code), 'after shutdown nothing is served')
  function gen4() { return { gen: 7 } }
})

test('IPC client accepts nothing but the one answer to ITS request: an uncorrelated id, a malformed answer or bytes before the request fail closed', async () => {
  const fake = async (answer) => {
    const ep = endpoint(); const server = net.createServer((s) => { s.on('error', () => {}); const dec = new FrameDecoder(1 << 20); if (answer === 'early') { s.write(encodeFrame({ v: 1, type: 'response', id: 'a'.repeat(32), status: 200, body: {} }, 1 << 20)); return } s.on('data', (c) => { for (const f of dec.push(c)) s.end(encodeFrame(answer(f), 1 << 20)) }) })
    await new Promise((r) => server.listen(ep, r))
    try { return await createIpcClient({ endpoint: ep, role: 'delivery_verifier', expectedSid: sid(3), peerVerifier: answer === 'early' ? { verify: () => new Promise((r) => setTimeout(() => r({ ok: true }), 100)) } : OK }).request({ port: 'production_reader', op: 'read_runs', args: {}, timeoutMs: 3000 }) } finally { await new Promise((r) => server.close(r)) }
  }
  await assert.rejects(fake((f) => ({ v: 1, type: 'response', id: 'b'.repeat(32), status: 200, body: { forged: true } })), code('TRANSPORT.RESPONSE_UNCORRELATED'))
  await assert.rejects(fake((f) => ({ v: 1, type: 'response', id: f.id, status: 600, body: {} })), code('TRANSPORT.RESPONSE_MALFORMED'))
  await assert.rejects(fake((f) => ({ v: 1, type: 'error', id: f.id, code: 'lower case is not a code' })), code('TRANSPORT.RESPONSE_MALFORMED'))
  await assert.rejects(fake('early'), code('TRANSPORT.UNSOLICITED_DATA'))
  assert.deepEqual(await fake((f) => ({ v: 1, type: 'response', id: f.id, status: 200, body: { ok: true } })), { status: 200, body: { ok: true } }, 'control: the correlated answer is accepted')
})

const FIXTURE = [
  "export const createPortTransport = ({ portId, ipc, timeoutMs }) => { if (!ipc || typeof ipc.request !== 'function' || !Number.isSafeInteger(timeoutMs)) throw new Error('fixture'); return async (op, args) => { (globalThis.__dh3e1Calls ??= []).push(`${portId}.${op}`); return { status: 200, body: { port: portId, op } } } }",
  "export const createLedgerRecoveryTransport = () => async (op) => { (globalThis.__dh3e1Calls ??= []).push(`backup_restore.${op}`); return { status: 200, body: { local: true } } }",
  "export const createMaintenanceShutdownTransport = () => async (op) => { (globalThis.__dh3e1Calls ??= []).push(`maintenance_shutdown.${op}`); return { status: 200, body: { local: true } } }", ''].join('\n')
function fixtureRegistry({ mutate = (x) => x } = {}) {
  const root = mkdtempSync(path.join(os.tmpdir(), 'dh3e1-root-')); mkdirSync(path.join(root, 'transports')); writeFileSync(path.join(root, 'transports/fixture-port.mjs'), FIXTURE)
  const digest = sha(readFileSync(path.join(root, 'transports/fixture-port.mjs')))
  const pins = mutate({ ports: Object.fromEntries(Object.keys(LIVE_PORTS).map((id) => [id, { module: 'transports/fixture-port.mjs', sha256: digest }])), shared: Object.fromEntries(SHARED_TRANSPORT_MODULES.map((f) => [f, sha(readFileSync(path.join(V3_ROOT, f)))])) })
  return { root, pins, args: { transportPins: pins, provisioning: PROVISIONING, peerVerifier: OK, moduleRoot: root, endpointFor: (h) => accountEndpoint(h, { platform: 'win32' }), localDeps: { backup_restore: {}, maintenance_shutdown: {} } } }
}

test('REAL assembly: without owner transport pins every port stays LIVE.TRANSPORT_NOT_REVIEWED; a caller-supplied function is never a reviewed transport', async () => {
  const none = await mintReviewedTransports({}); assert.equal(none.ok, false); assert.ok(none.problems.includes('TRANSPORT.PINS_MISSING'))
  for (const id of Object.keys(LIVE_PORTS)) assert.ok(none.problems.includes(`LIVE.TRANSPORT_NOT_REVIEWED:${id}`), id)
  const calls = []; const spy = Object.fromEntries(Object.keys(LIVE_PORTS).map((id) => [id, async () => { calls.push(id); return { status: 200, body: {} } }]))
  const r = assembleLive({ mode: 'live', ledgerFile: path.resolve('C:/dh3/ledger.sqlite'), transports: spy, provisioning: PROVISIONING })
  for (const id of Object.keys(LIVE_PORTS)) assert.ok(r.problems.includes(`LIVE.TRANSPORT_NOT_REVIEWED:${id}`), `caller function for ${id}`)
  assert.deepEqual(reviewedTransportProblems(undefined).length, Object.keys(LIVE_PORTS).length); assert.equal(calls.length, 0)
})

test('registry: synthetic owner pins over a fixture module mint one branded transport per port; REAL_ENV accepts each ONLY for its own port; the transport never acts without a real-port admission', async () => {
  globalThis.__dh3e1Calls = []
  const { args } = fixtureRegistry(); const r = await mintReviewedTransports(args); assert.equal(r.ok, true, JSON.stringify(r.problems)); const T = r.transports
  assert.deepEqual(Object.keys(T).sort(), Object.keys(LIVE_PORTS).sort()); assert.deepEqual(reviewedTransportProblems(T), [])
  for (const id of Object.keys(T)) { assert.ok(isReviewedTransport(T[id], id)); assert.equal(reviewedTransportIdentity(T[id]).module, 'transports/fixture-port.mjs') }
  assert.deepEqual(reviewedTransportProblems({ ...T, merger: T.publisher, publisher: T.merger }).sort(), ['LIVE.TRANSPORT_NOT_REVIEWED:merger', 'LIVE.TRANSPORT_NOT_REVIEWED:publisher'], 'a transport minted for another port is not accepted')
  assert.deepEqual(reviewedTransportProblems({ ...T, releaser: async () => ({ status: 200 }) }), ['LIVE.TRANSPORT_NOT_REVIEWED:releaser'], 'a caller function next to minted ones')
  // the REAL assembly (REAL_ENV.transportProblems): the minted set raises no transport problem — and the assembly STILL refuses on everything else (gates, exclusion, runtime ...)
  const real = assembleLive({ mode: 'live', ledgerFile: path.resolve('C:/dh3/ledger.sqlite'), transports: T, provisioning: PROVISIONING })
  assert.equal(real.ok, false); assert.ok(!real.problems.some((p) => p.startsWith('LIVE.TRANSPORT_NOT_REVIEWED')), real.problems.join()); assert.ok(real.problems.includes('ACTIVATION.GATES_OPEN:38'))
  // admission: a direct call, a forged admission, a synthetic-register (test) runtime and the real register (gates open) all fail to reach the implementation
  await assert.rejects(T.merger('merge_pull', {}, {}), code('TRANSPORT.REAL_PORT_ADMISSION_REQUIRED')); await assert.rejects(T.merger('merge_pull', {}, { admission: Object.freeze({ kind: 'real_port_admission' }) }), code('TRANSPORT.REAL_PORT_ADMISSION_REQUIRED'))
  await assert.rejects(new RegisterBoundPortRuntime('production_reader', { transport: T.production_reader, gates: CLOSED }).call('read_runs', {}, { credential: { scope: 'delivery_verifier' } }), code('ADAPTER.TRANSPORT_FAILED'), 'test authority never drives a reviewed transport')
  await assert.rejects(createLivePort('production_reader', { transport: T.production_reader }).call('read_runs', {}, { credential: { scope: 'delivery_verifier' } }), code('ADAPTER.INACTIVE'))
  assert.deepEqual(globalThis.__dh3e1Calls, [], 'the pinned implementation was never invoked'); delete globalThis.__dh3e1Calls
})

test('registry fail-closed: missing / malformed / mismatched pins, changed shared code, a look-alike IPC client, missing accounts, verifier or local dependencies refuse the WHOLE set', async () => {
  const bad = async (mutate, extra = {}) => { const f = fixtureRegistry({ mutate }); const r = await mintReviewedTransports({ ...f.args, ...extra }); assert.equal(r.ok, false); return r.problems }
  assert.ok((await bad((p) => ({ ...p, ports: { ...p.ports, merger: { ...p.ports.merger, sha256: 'f'.repeat(64) } } }))).includes('TRANSPORT.PIN_MISMATCH:merger'))
  assert.ok((await bad((p) => ({ ...p, shared: { ...p.shared, 'transports/frame.mjs': '0'.repeat(64) } }))).includes('TRANSPORT.SHARED_PIN_MISMATCH:transports/frame.mjs'), 'the loaded shared code must equal its pin')
  assert.ok((await bad((p) => { const { 'transports/ipc-client.mjs': _x, ...s } = p.shared; return { ...p, shared: s } })).includes('TRANSPORT.SHARED_PIN_MISSING:transports/ipc-client.mjs'))
  assert.ok((await bad((p) => { const { merger, ...ports } = p.ports; void merger; return { ...p, ports } })).includes('TRANSPORT.PIN_MISSING:merger'))
  assert.ok((await bad((p) => ({ ...p, ports: { ...p.ports, admin: p.ports.merger } }))).includes('TRANSPORT.PIN_UNKNOWN_PORT:admin'))
  assert.ok((await bad((p) => ({ ...p, ports: { ...p.ports, merger: { module: '../escape.mjs', sha256: p.ports.merger.sha256 } } }))).includes('TRANSPORT.PIN_MODULE_INVALID:merger'))
  assert.ok((await bad((p) => ({ ...p, extra: true }))).includes('TRANSPORT.PINS_UNKNOWN_KEY:extra'))
  assert.ok((await bad((p) => p, { peerVerifier: null })).includes('TRANSPORT.PEER_VERIFIER_MISSING')); assert.ok((await bad((p) => p, { provisioning: null })).includes('CUSTODY.NOT_PROVISIONED'))
  assert.ok((await bad((p) => p, { localDeps: { backup_restore: {} } })).includes('TRANSPORT.LOCAL_DEPS_MISSING:maintenance_shutdown'))
  assert.ok((await bad((p) => p, { ipcFactory: () => Object.freeze({ role: 'merge', request: async () => ({}) }) })).some((x) => x.startsWith('TRANSPORT.IPC_CLIENT_NOT_REVIEWED:')), 'a look-alike IPC client is refused')
  for (const p of await bad((x) => ({ ...x, ports: { ...x.ports, merger: { ...x.ports.merger, sha256: 'f'.repeat(64) } } }))) assert.ok(!/[a-z]:\\|\/tmp\//i.test(p), 'problems carry no path')
  // the pure mint and pin rules
  assert.equal(transportPinProblem('merger', { module: 'transports/x.mjs', sha256: 'a'.repeat(64), note: 1 }), 'TRANSPORT.PIN_MALFORMED:merger'); assert.equal(transportPinProblem('merger', { module: 'lib/x.mjs', sha256: 'a'.repeat(64) }), 'TRANSPORT.PIN_MODULE_INVALID:merger')
  assert.equal(mintReviewedTransport({ portId: 'merger', pin: { module: 'transports/x.mjs', sha256: sha(Buffer.from('a')) }, source: Buffer.from('b'), implementation: async () => ({}) }).code, 'TRANSPORT.PIN_MISMATCH:merger')
  assert.equal(mintReviewedTransport({ portId: 'merger', pin: { module: 'transports/x.mjs', sha256: sha(Buffer.from('a')) }, source: Buffer.from('a'), implementation: null }).code, 'TRANSPORT.IMPLEMENTATION_MISSING:merger')
})

test('port table and supervisor plan: one row per live port with the custody account of its role; controller-local exactly for the controller ports; every supervisor operation is planned (mapped or a named gap)', () => {
  assert.deepEqual(Object.keys(PORT_TRANSPORT_TABLE).sort(), Object.keys(LIVE_PORTS).sort())
  for (const [id, t] of Object.entries(PORT_TRANSPORT_TABLE)) {
    assert.equal(t.role, LIVE_PORTS[id].role); assert.equal(t.account, ROLE_ACCOUNTS[t.role]); assert.equal(t.kind, t.role === 'controller' ? 'local' : 'ipc', id)
    assert.ok(typeof t.export === 'string' && t.export.length > 0, id); assert.ok(Number.isSafeInteger(t.timeoutMs) && t.timeoutMs > 0 && t.timeoutMs <= 35 * 60_000, id)
  }
  const sup = Object.keys(LIVE_PORTS).filter((id) => ['worker_supervisor', 'review_supervisor'].includes(LIVE_PORTS[id].role)).sort()
  assert.deepEqual(Object.keys(SUPERVISOR_HANDLER_PLAN).sort(), sup)
  for (const port of sup) { assert.deepEqual(Object.keys(SUPERVISOR_HANDLER_PLAN[port]).sort(), Object.keys(LIVE_PORTS[port].ops).sort(), `${port}: exactly its operations`); for (const [op, e] of Object.entries(SUPERVISOR_HANDLER_PLAN[port])) assert.ok(e.maps_to || e.gap, `${port}.${op}`) }
  assert.equal(accountEndpoint('merger', { platform: 'win32' }), '\\\\.\\pipe\\patelrep-dh3-merger'); assert.throws(() => accountEndpoint('../x'), /HANDLE_INVALID/)
})

test('static boundaries: transports/** never imports test code; the pure reviewed-transports module reaches no file, network or process module', () => {
  const dir = path.join(V3, 'transports')
  for (const f of readdirSync(dir).filter((x) => x.endsWith('.mjs'))) assert.doesNotMatch(readFileSync(path.join(dir, f), 'utf8'), /from '[^']*\/tests\/|import\([^)]*tests\//, f)
  assert.doesNotMatch(readFileSync(path.join(V3, 'orchestrator/live/reviewed-transports.mjs'), 'utf8'), /from '(node:)?(fs|fs\/promises|net|http|https|tls|child_process|worker_threads|vm)'/)
})
