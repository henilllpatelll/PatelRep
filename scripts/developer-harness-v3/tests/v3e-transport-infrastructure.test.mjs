// V3 activation WP-E1 — the shared TRANSPORT INFRASTRUCTURE: frame codec, controller-side IPC client, account service skeleton, the per-port transport module, the reviewed-transport registry and its brand, and the
// REAL assembly's acceptance rule. Hermetic: loopback named pipes / unix sockets created and closed inside each test, fixture peer / client verifiers, synthetic SIDs, synthetic pins over files of this tree or a
// temporary fixture module. No network, account, credential or external effect exists anywhere in this file.
import { OPEN } from './support/open-admission.mjs'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { createHash, randomBytes } from 'node:crypto'
import { cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { GATES } from '../orchestrator/activation-gates.mjs'
import { LIVE_PORTS, PortRuntime, createLivePort } from '../orchestrator/live/adapter-ports.mjs'
import { ROLE_ACCOUNTS } from '../orchestrator/live/custody.mjs'
import { assembleLive } from '../orchestrator/live/live-assembly.mjs'
import { SHARED_TRANSPORT_MODULES, consumeReviewedDispatch, isReviewedTransport, mintReviewedTransport, reviewedTransportIdentity, reviewedTransportProblems, transportPinProblem } from '../orchestrator/live/reviewed-transports.mjs'
import { createMaintenanceShutdownTransport } from '../ops/live-maintenance-transport.mjs'
import { createLedgerRecoveryTransport } from '../ops/live-recovery-transport.mjs'
import { FRAME_VERSION, FrameDecoder, encodeFrame, frameProblem } from '../transports/frame.mjs'
import { accountEndpoint, createIpcClient } from '../transports/ipc-client.mjs'
import { createAccountService } from '../transports/account-service.mjs'
import { createPortTransport } from '../transports/account-port-transport.mjs'
import { PORT_TRANSPORT_TABLE, SUPERVISOR_HANDLER_PLAN } from '../transports/port-table.mjs'
import { V3_ROOT, mintReviewedTransports } from '../transports/registry.mjs'
import { RegisterBoundPortRuntime, testActivation } from './support/inert-live-assembly.mjs'
import { portsWithinCeiling } from '../orchestrator/milestones.mjs'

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
  const svc = createAccountService({ admission: OPEN, role: 'merge', account: 'dh3-merger', fence, clientVerifier: OK, handlers: { merger: { merge_pull: async (args, o) => { calls.push({ args, gen: o.generation, port: o.port, op: o.op }); return { status: 200, body: { merged: true, n: args.n } } } } } })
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
  const ep2 = endpoint(); const unfenced = createAccountService({ admission: OPEN, role: 'merge', account: 'dh3-merger', clientVerifier: OK, handlers: { merger: { merge_pull: async () => ({ status: 200, body: {} }) } } }); await unfenced.listen(ep2)
  try { await assert.rejects(createIpcClient({ endpoint: ep2, role: 'merge', expectedSid: sid(5), peerVerifier: OK }).request({ port: 'merger', op: 'merge_pull', args: {}, generation: { gen: 7 } }), code('SERVICE.REFUSED.NO_FENCE', { uncertain: false })) } finally { await unfenced.close({ graceMs: 50 }) }
  const ep3 = endpoint(); const reader = createAccountService({ admission: OPEN, role: 'delivery_verifier', account: 'dh3-reader', clientVerifier: OK, handlers: { production_reader: { read_runs: async () => ({ status: 200, body: { runs: [] } }) } } }); await reader.listen(ep3)
  try { assert.deepEqual(await createIpcClient({ endpoint: ep3, role: 'delivery_verifier', expectedSid: sid(3), peerVerifier: OK }).request({ port: 'production_reader', op: 'read_runs', args: {} }), { status: 200, body: { runs: [] } }, 'a read needs no fence') } finally { await reader.close({ graceMs: 50 }) }
})

test('account service deny-by-default: wrong role, foreign port, unlisted or unconfigured operation, oversize arguments, a passed deadline and malformed or oversize frames are refused; configuration outside the role is refused at construction', async () => {
  assert.throws(() => createAccountService({ admission: OPEN, role: 'merge', account: 'dh3-merger', clientVerifier: OK, handlers: { publisher: { push_ref: async () => ({}) } } }), /SERVICE\.HANDLER_NOT_ALLOWED/)
  assert.throws(() => createAccountService({ admission: OPEN, role: 'merge', account: 'dh3-merger', clientVerifier: OK, handlers: { merger: { delete_repository: async () => ({}) } } }), /SERVICE\.HANDLER_NOT_ALLOWED/)
  assert.throws(() => createAccountService({ admission: OPEN, role: 'merge', account: 'dh3-merger', handlers: {} }), /SERVICE\.CLIENT_VERIFIER_MISSING/); assert.throws(() => createAccountService({ admission: OPEN, role: 'controller', account: 'dh3-controller', clientVerifier: OK, handlers: {} }), /SERVICE\.ROLE_NOT_ACCOUNT_OWNED/)
  const ep = endpoint(); let ran = 0
  const svc = createAccountService({ admission: OPEN, role: 'merge', account: 'dh3-merger', fence, clientVerifier: OK, maxRequestBytes: 128 * 1024, handlers: { merger: { merge_pull: async () => { ran += 1; return { status: 200, body: {} } } } } }); await svc.listen(ep)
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
  const ep = endpoint(); let started = 0; let aborted = 0; let release = null; let answerAfter = Promise.resolve()
  // The client's time limit and the service's deadline are the same moment. The handler answers its abort only after `answerAfter`, so the client's own timeout is what the test sees
  // (bounded: a client that never times out gets the handler's answer after 2 s and the test fails).
  const slow = async (args, { signal }) => { started += 1; return new Promise((resolve, reject) => { release = () => resolve({ status: 200, body: { late: true } }); signal.addEventListener('abort', () => { aborted += 1; answerAfter.then(() => reject(Object.assign(new Error('x'), { code: 'HANDLER.ABORTED' }))) }, { once: true }) }) }
  const svc = createAccountService({ admission: OPEN, role: 'merge', account: 'dh3-merger', fence, clientVerifier: OK, maxConcurrent: 1, handlers: { merger: { merge_pull: slow } } }); await svc.listen(ep)
  const ipc = createIpcClient({ endpoint: ep, role: 'merge', expectedSid: sid(5), peerVerifier: OK }); const gen = { gen: 7 }
  try {
    const ac = new AbortController(); const p = ipc.request({ port: 'merger', op: 'merge_pull', args: {}, generation: gen, signal: ac.signal }); await until(() => started === 1)
    ac.abort(); await assert.rejects(p, code('TRANSPORT.CANCELLED', { uncertain: true })); await until(() => aborted === 1)
    const q = ipc.request({ port: 'merger', op: 'merge_pull', args: {}, generation: gen, timeoutMs: 150 }); answerAfter = Promise.race([q.then(() => {}, () => {}), new Promise((r) => setTimeout(r, 2000).unref())]); await assert.rejects(q, code('TRANSPORT.TIMEOUT', { uncertain: true })); await until(() => aborted === 2)
    await until(() => svc.inflight() === 0)
    const first = ipc.request({ port: 'merger', op: 'merge_pull', args: {}, generation: gen }); await until(() => started === 3)
    await assert.rejects(ipc.request({ port: 'merger', op: 'merge_pull', args: {}, generation: gen }), code('SERVICE.REFUSED.BUSY', { uncertain: false }), 'bounded concurrency: refused, certain')
    release(); assert.deepEqual(await first, { status: 200, body: { late: true } })
  } finally { await svc.close({ graceMs: 50 }) }
  const ep2 = endpoint(); let handled = 0
  const svc2 = createAccountService({ admission: OPEN, role: 'delivery_verifier', account: 'dh3-reader', clientVerifier: OK, handlers: { production_reader: { read_runs: async (a) => { handled += 1; return { status: 200, body: a.big ? { blob: 'x'.repeat(4096) } : a.leak ? { note: `ghs_${'a'.repeat(36)}` } : { ok: true } } } } } }); await svc2.listen(ep2)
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
  const strict = createAccountService({ admission: OPEN, role: 'delivery_verifier', account: 'dh3-reader', clientVerifier: NO, handlers: { production_reader: { read_runs: async () => { ran += 1; return { status: 200, body: {} } } } } }); await strict.listen(ep3)
  try { await assert.rejects(createIpcClient({ endpoint: ep3, role: 'delivery_verifier', expectedSid: sid(3), peerVerifier: OK }).request({ port: 'production_reader', op: 'read_runs', args: {} }), code('TRANSPORT.CONNECTION_LOST', { uncertain: false })); assert.equal(ran, 0, 'an unproven CLIENT gets no service') } finally { await strict.close({ graceMs: 50 }) }
  // graceful shutdown: the running handler is aborted after the grace period; nothing new is served
  const ep4 = endpoint(); let s4 = 0; const svc4 = createAccountService({ admission: OPEN, role: 'merge', account: 'dh3-merger', fence, clientVerifier: OK, handlers: { merger: { merge_pull: async (a, { signal }) => { s4 += 1; return new Promise((_, rej) => signal.addEventListener('abort', () => rej(Object.assign(new Error('x'), { code: 'HANDLER.ABORTED' })))) } } } }); await svc4.listen(ep4)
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
  const above = Object.keys(LIVE_PORTS).filter((id) => !portsWithinCeiling().includes(id)); assert.equal(above.length, 4); for (const id of portsWithinCeiling()) assert.ok(none.problems.includes(`LIVE.TRANSPORT_NOT_REVIEWED:${id}`), id)
  const calls = []; const spy = Object.fromEntries(Object.keys(LIVE_PORTS).map((id) => [id, async () => { calls.push(id); return { status: 200, body: {} } }]))
  const r = assembleLive({ mode: 'live', ledgerFile: path.resolve('C:/dh3/ledger.sqlite'), transports: spy, provisioning: PROVISIONING })
  for (const id of Object.keys(LIVE_PORTS)) assert.ok(r.problems.includes(`LIVE.TRANSPORT_${above.includes(id) ? 'ABOVE_CEILING' : 'NOT_REVIEWED'}:${id}`), `caller function for ${id}`)
  assert.deepEqual(reviewedTransportProblems(undefined), portsWithinCeiling().map((id) => `LIVE.TRANSPORT_NOT_REVIEWED:${id}`)); assert.equal(calls.length, 0)
})

test('registry: synthetic owner pins over a fixture module mint one branded transport per port; REAL_ENV accepts each ONLY for its own port; the transport never acts without a real-port admission', async () => {
  globalThis.__dh3e1Calls = []
  const { args } = fixtureRegistry(); const r = await mintReviewedTransports(args); assert.equal(r.ok, true, JSON.stringify(r.problems)); const T = r.transports
  assert.deepEqual(Object.keys(T).sort(), portsWithinCeiling().sort()); assert.deepEqual(reviewedTransportProblems(T), [])
  for (const id of Object.keys(T)) { assert.ok(isReviewedTransport(T[id], id)); assert.equal(reviewedTransportIdentity(T[id]).module, 'transports/fixture-port.mjs') }
  assert.deepEqual(reviewedTransportProblems({ ...T, remote_reader: T.publisher, publisher: T.remote_reader }).sort(), ['LIVE.TRANSPORT_NOT_REVIEWED:publisher', 'LIVE.TRANSPORT_NOT_REVIEWED:remote_reader'], 'a transport minted for another port is not accepted')
  assert.deepEqual(reviewedTransportProblems({ ...T, ci_observer: async () => ({ status: 200 }) }), ['LIVE.TRANSPORT_NOT_REVIEWED:ci_observer'], 'a caller function next to minted ones')
  for (const id of ['merger', 'releaser']) for (const t of [T.publisher, async () => ({ status: 200 })]) assert.deepEqual(reviewedTransportProblems({ ...T, [id]: t }), [`LIVE.TRANSPORT_ABOVE_CEILING:${id}`], 'doc 94 D6: above the ceiling neither a minted transport nor a caller function is looked at')
  // the REAL assembly (REAL_ENV.transportProblems): the minted set raises no transport problem — and the assembly STILL refuses on everything else (gates, exclusion, runtime ...)
  const real = assembleLive({ mode: 'live', ledgerFile: path.resolve('C:/dh3/ledger.sqlite'), transports: T, provisioning: PROVISIONING })
  assert.equal(real.ok, false); assert.ok(!real.problems.some((p) => p.startsWith('LIVE.TRANSPORT_')), real.problems.join()); assert.ok(real.problems.includes('ACTIVATION.GATES_OPEN:17'))
  // admission: a direct call, a forged admission, a synthetic-register (test) runtime and the real register (gates open) all fail to reach the implementation
  await assert.rejects(T.publisher('push_ref', {}, {}), code('TRANSPORT.REAL_PORT_ADMISSION_REQUIRED')); await assert.rejects(T.publisher('push_ref', {}, { admission: Object.freeze({ kind: 'real_port_admission' }) }), code('TRANSPORT.REAL_PORT_ADMISSION_REQUIRED'))
  await assert.rejects(new RegisterBoundPortRuntime('remote_reader', { transport: T.remote_reader, gates: CLOSED }).call('read_view', {}, { credential: { scope: 'delivery_verifier' } }), code('ADAPTER.TRANSPORT_FAILED'), 'test authority never drives a reviewed transport')
  await assert.rejects(createLivePort('remote_reader', { transport: T.remote_reader }).call('read_view', {}, { credential: { scope: 'delivery_verifier' } }), code('ADAPTER.INACTIVE'))
  assert.throws(() => createLivePort('production_reader', { transport: T.remote_reader }), code('MILESTONE.ABOVE_CEILING')); await assert.rejects(new PortRuntime('production_reader', { transport: T.remote_reader }).call('read_runs', {}, { credential: { scope: 'delivery_verifier' } }), code('ADAPTER.INACTIVE'))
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
  const ns = await import('../ops/live-maintenance-transport.mjs'); const pinA = { module: 'transports/x.mjs', sha256: sha(Buffer.from('a')) }
  assert.equal(mintReviewedTransport({ portId: 'merger', pin: pinA, source: Buffer.from('b'), module: ns, exportName: 'createMaintenanceShutdownTransport', factoryArg: {} }).code, 'TRANSPORT.PIN_MISMATCH:merger')
  // Gamma C-2 (provenance): pinned bytes plus a free-standing or look-alike implementation never mint; the implementation is what the imported namespace's export builds
  assert.equal(mintReviewedTransport({ portId: 'merger', pin: pinA, source: Buffer.from('a'), implementation: async () => ({}) }).code, 'TRANSPORT.MODULE_PROVENANCE_MISSING:merger')
  assert.equal(mintReviewedTransport({ portId: 'merger', pin: pinA, source: Buffer.from('a'), module: { createMaintenanceShutdownTransport: () => async () => ({}) }, exportName: 'createMaintenanceShutdownTransport' }).code, 'TRANSPORT.MODULE_PROVENANCE_MISSING:merger', 'a plain object is not a module namespace')
  assert.equal(mintReviewedTransport({ portId: 'merger', pin: pinA, source: Buffer.from('a'), module: ns, exportName: 'nope' }).code, 'TRANSPORT.MODULE_PROVENANCE_MISSING:merger')
  assert.equal(mintReviewedTransport({ portId: 'merger', pin: pinA, source: Buffer.from('a'), module: await import('../orchestrator/live/reviewed-transports.mjs'), exportName: 'transportPinProblem', factoryArg: 'merger' }).code, 'TRANSPORT.IMPLEMENTATION_MISSING:merger', 'the export must build a function')
})

test('Gamma C-2 static boundary: among production modules ONLY transports/registry.mjs mints reviewed transports (provenance is established at the registry boundary)', () => {
  const callers = []
  const walk = (d) => { for (const e of readdirSync(d, { withFileTypes: true })) { const f = path.join(d, e.name); const rel = path.relative(V3, f).replace(/\\/g, '/'); if (e.isDirectory()) { if (rel !== 'tests' && rel !== 'node_modules') walk(f) } else if (f.endsWith('.mjs') && /\bmintReviewedTransport\b/.test(readFileSync(f, 'utf8'))) callers.push(rel) } }
  walk(V3); assert.deepEqual(callers.sort(), ['orchestrator/live/reviewed-transports.mjs', 'transports/registry.mjs'])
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

// ---------------------------------------------------------------- Gamma: composed-transport admission (G-LIVE-ADAPTER / G-LIVE-RECOVERY-ADAPTERS; independent review "composed-transport admission", High)
// The reviewed transport consumed the single-use real-port admission and its controller-local implementation then demanded the SAME admission again, so even an intended authorized call failed closed. The fix: the
// minted transport is the ONE admission consumer and hands its implementation a single-use reviewed-dispatch token (port + op bound, mintable only inside reviewed-transports.mjs).
// A real admission exists only when the EXACT PortRuntime sees an all-closed REAL register, which the repository never has. The positive path therefore runs on a DISPOSABLE COPY of the production tree (tests/ excluded)
// whose copied register is all-closed: labelled, temp-only, nothing in the repository changes and the repository register is asserted to be still open.
async function closedRegisterCopy(t) {
  const copy = mkdtempSync(path.join(os.tmpdir(), 'dh3g-copy-')); const d = mkdtempSync(path.join(os.tmpdir(), 'dh3g-cont-'))
  t.after(() => { for (const x of [copy, d]) rmSync(x, { recursive: true, force: true }) }) // the all-closed copy never outlives its test (pre-review L4)
  cpSync(V3, copy, { recursive: true, filter: (src) => { const rel = path.relative(V3, src); return rel !== 'tests' && !rel.startsWith(`tests${path.sep}`) && !rel.startsWith(`node_modules`) } })
  const reg = path.join(copy, 'orchestrator/activation-gates.mjs'); const src = readFileSync(reg, 'utf8')
  const closed = src.replace(/status: '(open|prepared)'/g, "status: 'closed'"); assert.notEqual(closed, src, 'the copy really changed'); writeFileSync(reg, closed)
  writeFileSync(path.join(copy, 'ops/gamma-probe-transport.mjs'), PROBE_MODULE) // a pinned test module (copy only) whose implementation reports what it was handed
  const imp = (rel) => import(pathToFileURL(path.join(copy, rel)).href)
  // doc 94: the copy's exact runtime also needs an activation source of the installed root; only this copy's own brand module can mark one
  const brands = await imp('orchestrator/effects/brands.mjs'); const activation = Object.freeze({ current: (m) => (m === 'M1' ? { milestone: 'M1', effect: 'activate', gates: [] } : null) }); brands.ACTIVATION_SOURCE_BRAND.add(activation); brands.INSTALLED_ACTIVATION_BRAND.add(activation)
  const [ports, reviewed, gates, maint, recov, cont, gen, fenceMod, registry, probe] = await Promise.all(['orchestrator/live/adapter-ports.mjs', 'orchestrator/live/reviewed-transports.mjs', 'orchestrator/activation-gates.mjs', 'ops/live-maintenance-transport.mjs',
    'ops/live-recovery-transport.mjs', 'orchestrator/containment/containment.mjs', 'orchestrator/issuer/generation-issuer.mjs', 'orchestrator/exclusion/generation.mjs', 'transports/registry.mjs', 'ops/gamma-probe-transport.mjs'].map(imp))
  assert.equal(gates.liveExecutionAllowed().allowed, true, 'the COPY register is all-closed'); assert.equal(GATES.some((g) => g.status !== 'closed'), true, 'the REPOSITORY register is untouched (gates still open)')
  const id = cont.containmentIdentity(d, { ledgerIdentity: 'led-g', authority: 'a'.repeat(64) }); cont.EmergencyContainment.initialize(d, id)
  const containment = new cont.EmergencyContainment({ file: path.join(d, 'kill-switch'), expected: id })
  const iss = new gen.GenerationIssuer(); const generation = iss.issue({ ledgerIdentity: 'led-g', holder: 'controller' }); const fence = new fenceMod.BrokerFence(null, { authority: iss.authority, ledgerIdentity: 'led-g' })
  return { copy, ports, reviewed, maint, recov, registry, containment, generation, fence, iss, probe, activation, brands }
}
const pinOf = (copy, rel) => { const source = readFileSync(path.join(copy, rel)); return { pin: { module: rel, sha256: sha(source) }, source } }
const PROBE_MODULE = 'export function createProbeTransport(probe) { const t = async (op, args, o) => probe(t, op, args, o); return t }\n'

test('Gamma C-2 composed admission (disposable all-closed copy): exact PortRuntime -> reviewed transport minted from the pinned module NAMESPACE -> controller-local maintenance transport acts once; a relaying (wrong) receiver, an expired admission, look-alikes, overrides and a subclass reach nothing', async (t) => {
  const { copy, ports, reviewed, maint, containment, generation, fence, activation } = await closedRegisterCopy(t)
  let ticks = 0; const deps = { maintenance: { tick: async () => { ticks += 1; return { ran: [{ job: 'observe' }] } } }, driver: { shutdown: async () => ({ stopped: true, exclusion_retained: false }) } }
  const { pin, source } = pinOf(copy, 'ops/live-maintenance-transport.mjs')
  const m = reviewed.mintReviewedTransport({ portId: 'maintenance_shutdown', pin, source, module: maint, exportName: 'createMaintenanceShutdownTransport', factoryArg: deps }); assert.equal(m.ok, true, m.code)
  const opts = { credential: { scope: 'controller' }, generation }; const port = new ports.PortRuntime('maintenance_shutdown', { activation, transport: m.transport, fence, containment })
  // (1) the composed authorized call reaches the operation once
  assert.deepEqual(await port.call('maintenance_tick', {}, opts), { status: 200, body: { ran: true, jobs: ['observe'] } }); assert.equal(ticks, 1)
  // (2) a transport that RELAYS its admission to the reviewed transport is not the receiver the admission was handed to: refused, nothing runs; the captured admission is dead once that call ended
  const seen = []; const relay = async (op, args, o) => { seen.push(o.admission); return m.transport(op, args, o) }
  await assert.rejects(new ports.PortRuntime('maintenance_shutdown', { activation, transport: relay, fence, containment }).call('maintenance_tick', {}, opts), code('ADAPTER.TRANSPORT_FAILED')); assert.equal(ticks, 1)
  assert.equal(seen.length, 1); assert.equal(ports.consumeRealPortAdmission(seen[0], 'maintenance_shutdown', 'maintenance_tick', { args: {}, generation, receiver: relay }), false, 'expired with its call, even at its own receiver')
  await assert.rejects(m.transport('maintenance_tick', {}, { admission: seen[0], generation }), code('TRANSPORT.REAL_PORT_ADMISSION_REQUIRED'))
  // (3) look-alikes and direct calls of the local transport; an admission object is never a dispatch
  const local = maint.createMaintenanceShutdownTransport(deps)
  await assert.rejects(local('maintenance_tick', {}, { dispatch: Object.freeze({ kind: 'reviewed_dispatch' }) }), /MAINTENANCE\.REAL_PORT_ADMISSION_REQUIRED/); await assert.rejects(local('maintenance_tick', {}, {}), /MAINTENANCE\.REAL_PORT_ADMISSION_REQUIRED/)
  await assert.rejects(local('maintenance_tick', {}, { admission: seen[0], dispatch: seen[0] }), /MAINTENANCE\.REAL_PORT_ADMISSION_REQUIRED/); assert.equal(ticks, 1)
  // (4) non-overridable: the exact runtime is frozen and its prototype too; a subclass never carries an admission
  assert.throws(() => { port.precheck = () => ({ ok: true }) }, TypeError); assert.throws(() => { port.transport = relay }, TypeError); assert.throws(() => { ports.PortRuntime.prototype.precheck = () => ({ ok: true }) }, TypeError)
  class Sub extends ports.PortRuntime {}
  const subSeen = []; await assert.rejects(new Sub('maintenance_shutdown', { activation, transport: async (op, a, o) => { subSeen.push(o.admission); return m.transport(op, a, o) }, fence, containment }).call('maintenance_tick', {}, opts), code('ADAPTER.TRANSPORT_FAILED'))
  assert.deepEqual(subSeen, [null], 'the subclass passed NO admission'); assert.equal(ticks, 1)
})

test('doc 94 D5, D6 (disposable all-closed copy): with every gate closed the exact runtime still needs a current record, never runs an M2 or M3 operation, and gives an admission only under an INSTALLED source; engine, launcher and displays ask the same rule', async (t) => {
  const { copy, ports, brands, activation, containment, generation, fence } = await closedRegisterCopy(t); const imp = (rel) => import(pathToFileURL(path.join(copy, rel)).href)
  const seen = []; const transport = async (op, a, o) => { seen.push(o.admission); return { status: 200, body: {} } }; const read = { credential: { scope: 'controller' } }
  const source = (ms, installed) => { const s = Object.freeze({ current: (m) => (ms.includes(m) ? { milestone: m, effect: 'activate', gates: [] } : null) }); brands.ACTIVATION_SOURCE_BRAND.add(s); if (installed) brands.INSTALLED_ACTIVATION_BRAND.add(s); return s }
  const port = (id, a) => ports.createLivePort(id, { transport, fence, containment, activation: a })
  await assert.rejects(port('backup_restore').call('verify_backup', {}, read), code('ADAPTER.INACTIVE'), 'closed gates alone are not enough'); await assert.rejects(port('backup_restore', source([], true)).call('verify_backup', {}, read), code('ADAPTER.INACTIVE')); assert.equal(seen.length, 0)
  await port('backup_restore', activation).call('verify_backup', {}, read).catch((e) => { if (e?.code === 'ADAPTER.INACTIVE') assert.fail('the live factory hands its source to the runtime: a current record lets the call through'); throw e }); assert.equal(seen.length, 1); assert.notEqual(seen[0], null, 'an installed source: a real admission')
  await port('backup_restore', source(['M1'], false)).call('verify_backup', {}, read); assert.deepEqual(seen.slice(1), [null], 'a source of a test root: NO admission, a reviewed transport refuses it')
  const all = source(['M1', 'M2', 'M3'], true)
  for (const [id, op, scope] of [['merger', 'merge_pull', 'merge'], ['releaser', 'dispatch_workflow', 'production_release'], ['recovery', 'dispatch_workflow', 'production_recovery'], ['production_reader', 'read_runs', 'delivery_verifier'], ['release_range', 'read_commits', 'delivery_verifier']]) {
    if (id !== 'release_range') assert.throws(() => port(id, all), code('MILESTONE.ABOVE_CEILING'), `${id} is not even minted`) // the exact runtime below refuses it a second time
    await assert.rejects(new ports.PortRuntime(id, { transport, fence, containment, activation: all }).call(op, {}, { credential: { scope }, generation }), code('ADAPTER.INACTIVE'), `${id}.${op} above the ceiling`) }
  await assert.rejects(port('release_range', all).call('read_commits', {}, { credential: { scope: 'delivery_verifier' } }), code('ADAPTER.INACTIVE'), 'an operation above the ceiling of a port within it')
  await port('release_range', all).call('read_main', {}, { credential: { scope: 'delivery_verifier' } }); assert.equal(seen.length, 3)
  // the effect gate of the copy: each action asks for its own milestone, at the tick, at every admission and at the transport
  { const { createEffectGate, gatedCall, isPreTransportRefusal } = await imp('orchestrator/effects/effect-gate.mjs'); const { RestoreSealGate } = await imp('orchestrator/restore/restore-seal.mjs'); const { mintSimulatedExclusion } = await imp('orchestrator/exclusion/trusted-exclusion.mjs'); const { ACTION_CLASS } = await imp('orchestrator/milestones.mjs')
    let sealed = false; const sealGate = Object.assign(Object.create(RestoreSealGate.prototype), { ensure: async () => (sealed ? { ok: true } : { ok: false, code: 'SEAL' }), guard: () => (sealed ? { ok: true } : { ok: false, code: 'SEAL' }) }); let live = true
    const ending = Object.freeze({ current: (m) => (live ? { milestone: m, effect: 'activate', gates: [] } : null) }); brands.ACTIVATION_SOURCE_BRAND.add(ending); const simulatedOnly = mintSimulatedExclusion(); const gate = createEffectGate({ containment, sealGate, exclusion: () => simulatedOnly, activation: ending }); assert.deepEqual(gate.problems, [])
    const answers = (codeOfM1) => { for (const [action, cls] of Object.entries(ACTION_CLASS)) assert.equal(gate.admit(action).code, cls === 'M1' ? codeOfM1 : 'MILESTONE.ABOVE_CEILING', action) }
    answers('SEAL'); assert.equal((await gate.ensure()).code, 'SEAL', 'the activation let both through to the next member')
    sealed = true; answers('EFFECT_GATE.SIMULATED_EXCLUSION_OUTSIDE_SIMULATION'); assert.equal((await gate.ensure()).code, 'EFFECT_GATE.SIMULATED_EXCLUSION_OUTSIDE_SIMULATION', 'a gate that is not simulated never accepts a simulated exclusion')
    live = false; answers('ACTIVATION.NOT_ACTIVE'); assert.equal((await gate.ensure()).code, 'ACTIVATION.NOT_ACTIVE'); let ran = 0; assert.throws(() => gatedCall(gate, 'publish_candidate_branch', () => { ran += 1 }), (e) => isPreTransportRefusal(e) && e.notSent && e.code === 'ACTIVATION.NOT_ACTIVE'); assert.equal(ran, 0) }
  // engine, launcher, displays of the copy
  const [{ Engine }, { composeLive }, { activationOf }, { trustControlsOf }] = await Promise.all(['orchestrator/engine.mjs', 'orchestrator/live/live-launcher.mjs', 'ops/projection/system.mjs', 'ops/projection/trust.mjs'].map(imp))
  assert.throws(() => new Engine({ ledger: { file: 'C:/dh3/l.sqlite' }, policy: null, adapters: { simulated: false }, mode: 'live' }), /^Error: ENGINE\.LIVE_EXECUTION_DISABLED:MILESTONE\.NO_CURRENT_RECORD:M1$/)
  const refused = (o) => composeLive({ mode: 'live', ...o }).problems.filter((p) => /^(ACTIVATION|MILESTONE)\./.test(p)); assert.deepEqual(refused({}), ['MILESTONE.NO_CURRENT_RECORD:M1']); assert.deepEqual(refused({ activation }), [])
  const on = activationOf(all); assert.deepEqual([on.mode, on.v3_active, on.live_execution_allowed, on.milestones.M2.active, on.milestones.M3.active], ['LIVE', true, true, false, false]); assert.match(on.banner, /milestone 1 ACTIVE, milestone 2 not active, milestone 3 not active/); assert.equal(activationOf().v3_active, false)
  const { createHarness } = await import('../orchestrator/sim/harness.mjs'); const { recordObservation } = await import('../ops/observer.mjs'); const { TRUST_KIND, TRUST_SUBJECTS } = await import('../ops/trust-observer.mjs'); const h = createHarness({ root: path.join(copy, 'h') })
  try { const now = h.clock.now(); recordObservation(h.ledger, { kind: TRUST_KIND, subject: TRUST_SUBJECTS.containment, observedAt: now, freshUntil: now + 60_000, payload: { state: 'clear', checked_at: now } })
    assert.equal(trustControlsOf(h.ledger, now).containment.trust, 'simulated'); assert.equal(trustControlsOf(h.ledger, now, { activation }).containment.trust, 'reported', 'reported by an active controller, still not independently verified')
    const { createProjection } = await imp('ops/projection/index.mjs'); const view = (cfg) => { const p = createProjection({ ledger: h.ledger, clock: h.clock.now, cfg }); return [p.overview().activation.v3_active, p.health().activation.v3_active] }; assert.deepEqual(view({ activation }), [true, true]); assert.deepEqual(view({}), [false, false])
    // doc 94 §7 test 9: with an active milestone no display says "simulated" or "inactive" any more, and the limitations of satisfied gates are gone
    const LIVE = 'LIVE · Developer Harness V3: milestone 1 ACTIVE, milestone 2 not active, milestone 3 not active'; const [{ render }, { layout, P }, { TelegramDelivery }] = await Promise.all(['ops/telegram/render.mjs', 'ops/dashboard/pages.mjs', 'ops/notify/delivery.mjs'].map(imp))
    const p = createProjection({ ledger: h.ledger, clock: h.clock.now, cfg: { activation } }); for (const k of Object.keys(p).filter((x) => typeof p[x] === 'function')) assert.equal(p[k]('no-such-task').activation.label, LIVE, k)
    const health = p.health(); const texts = [render.status(p.overview()), render.health(health), layout({ title: 'Health', body: P.health(health), view: health })]; for (const text of texts) { assert.ok(text.includes(LIVE)); assert.doesNotMatch(text, /SIMULATED|INACTIVE|V3 NOT active|simulated(?! exclusion)/) }
    assert.match(texts[0], /\(V3 active: M1\)/); assert.match(texts[1], /trust controls \(controller self-reports, none independently verified\)/); assert.match(health.trust_controls.overall.note, /^These are self-reports of the controller; none is independently verified\. Nothing here shows/); assert.equal(health.controller.value.mode, 'live')
    const limits = (cfg) => { const c = trustControlsOf(h.ledger, now, cfg); return [c.restore_seal.limitations, c.exclusion.limitations].flat().filter((x) => /G-/.test(x)) }; assert.deepEqual(limits({ activation }), [])
    const { trustControlsOf: today } = await import('../ops/projection/trust.mjs'); const c = today(h.ledger, now); assert.deepEqual([c.restore_seal.limitations, c.exclusion.limitations].flat().filter((x) => /G-/.test(x)).map((x) => x.match(/\((.*)\)$/)[1]), ['G-ISSUER-ACCOUNTS prepared', 'G-LEDGER-FRESHNESS-WITNESS open', 'G-CONTROLLER-EXCLUSION open'], 'the repository register: the real status of each gate')
    // a notice says what is true when it is SENT: the record ends between two sends of the same worker
    const { bareNotify } = await import('./d38-helpers.mjs'); const b = bareNotify(); let on = true; const src = Object.freeze({ current: (m) => (on && m === 'M1' ? { milestone: 'M1', effect: 'activate', gates: [] } : null) }); brands.ACTIVATION_SOURCE_BRAND.add(src)
    try { const w = new TelegramDelivery({ ledger: b.L, transport: b.tg.transport, chatId: b.tg.ownerChat, rng: () => 0.5, activation: src }); const send = async (key) => { b.emit('completion', { outcome: 'done' }, { key }); b.clock.advance(60_000); await w.tick(); return b.tg.state.delivered.at(-1).text.split('\n')[1] }
      assert.equal(await send('a'), `[${LIVE}]`); on = false; assert.equal(await send('b'), '[SIMULATED · Developer Harness V3 is INACTIVE]'); assert.equal(b.tg.state.delivered.length, 2)
      // the minimal fallback and the two summaries are written by other functions: the same line, decided at send time
      on = true; const second = async (kind, payload, key, fallback) => { b.emit(kind, payload, { key }); if (fallback) b.L.db.prepare("UPDATE notification_deliveries SET fallback_level=1 WHERE state='pending'").run(); b.clock.advance(60_000); const n = b.tg.state.delivered.length; await w.tick(); assert.equal(b.tg.state.delivered.length, n + 1, key); return b.tg.state.delivered.at(-1).text.split('\n') }
      const minimal = await second('completion', { outcome: 'done' }, 'c', true); assert.equal(minimal[1], `[${LIVE}]`); assert.match(minimal[2], /could not be delivered here/)
      for (const job of ['notification_recovery', 'notification_storm_breaker']) { const x = await second('maintenance_alert', { job, code: 'EVENT_STORM', state: 'summary', opens: 1 }, job); assert.equal(x[1], `[${LIVE}]`); assert.equal(x[2], `job: ${job}`) } } finally { b.close() } } finally { h.close() }
})

test('Gamma C-2 admission binding (disposable all-closed copy): consumed only for EXACTLY the admitted call — port, operation, arguments (subject), scope and generation — at the receiver it was handed to, once; a failed or cancelled call leaves nothing usable', async (t) => {
  const { ports, containment, generation, fence, iss, activation } = await closedRegisterCopy(t)
  const other = iss.issue({ ledgerIdentity: 'led-g', holder: 'controller' }); const opts = { credential: { scope: 'controller' }, generation }; const args = { reason: 'OWNER_STOP' }
  const out = []; const C = async (op, a, o) => {
    const k = (portId, opn, call) => ports.consumeRealPortAdmission(o.admission, portId, opn, call)
    out.push(k('maintenance_shutdown', op, { args: { reason: 'ANOTHER_SUBJECT' }, generation: o.generation, receiver: C }), k('maintenance_shutdown', op, { args: a, generation: other, receiver: C }), k('maintenance_shutdown', op, { args: a, receiver: C }),
      k('maintenance_shutdown', 'maintenance_tick', { args: a, generation: o.generation, receiver: C }), k('backup_restore', op, { args: a, generation: o.generation, receiver: C }), k('maintenance_shutdown', op, { args: a, generation: o.generation, receiver: async () => ({}) }),
      k('maintenance_shutdown', op, { args: a, generation: o.generation, receiver: C }), k('maintenance_shutdown', op, { args: a, generation: o.generation, receiver: C }))
    return { status: 200, body: {} }
  }
  await new ports.PortRuntime('maintenance_shutdown', { activation, transport: C, fence, containment }).call('shutdown', args, opts)
  assert.deepEqual(out, [false, false, false, false, false, false, true, false], 'another subject, another generation, no generation, another operation, another port, another receiver: refused (none uses it up); the exact call works ONCE')
  // failure and cancellation: the admission is expired on every exit path
  let held = null; const F = async (op, a, o) => { held = o.admission; throw Object.assign(new Error('x'), { code: 'X.FAILED' }) }
  await assert.rejects(new ports.PortRuntime('maintenance_shutdown', { activation, transport: F, fence, containment }).call('shutdown', args, opts), code('ADAPTER.TRANSPORT_FAILED'))
  assert.equal(ports.consumeRealPortAdmission(held, 'maintenance_shutdown', 'shutdown', { args, generation, receiver: F }), false, 'a failed call leaves no usable admission')
  const ac = new AbortController(); let heldA = null; const A = (op, a, o) => new Promise((resolve, reject) => { heldA = o.admission; o.signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { code: 'X.ABORTED' }))) })
  const p = new ports.PortRuntime('maintenance_shutdown', { activation, transport: A, fence, containment }).call('shutdown', args, { ...opts, signal: ac.signal }); await until(() => heldA !== null); ac.abort()
  await assert.rejects(p, code('ADAPTER.ABORTED_IN_FLIGHT')); assert.equal(ports.consumeRealPortAdmission(heldA, 'maintenance_shutdown', 'shutdown', { args, generation, receiver: A }), false, 'a cancelled call leaves no usable admission')
})

test('Gamma C-2 dispatch binding (disposable all-closed copy): the reviewed dispatch an implementation receives works only for exactly its call and that implementation, once; it is dead after a return or a failure; the repository module never honours it', async (t) => {
  const { copy, ports, reviewed, containment, generation, fence, iss, probe, activation } = await closedRegisterCopy(t)
  const other = iss.issue({ ledgerIdentity: 'led-g', holder: 'controller' }); const opts = { credential: { scope: 'controller' }, generation }; const args = { reason: 'OWNER_STOP' }
  let mode = 'probe'; const tokens = []; const inCall = []
  const fn = async (self, op, a, o) => {
    tokens.push(o.dispatch); const k = (portId, opn, call) => reviewed.consumeReviewedDispatch(o.dispatch, portId, opn, call)
    if (mode === 'probe') inCall.push(k('maintenance_shutdown', op, { args: { reason: 'ANOTHER_SUBJECT' }, generation: o.generation, receiver: self }), k('maintenance_shutdown', op, { args: a, generation: other, receiver: self }),
      k('maintenance_shutdown', 'maintenance_tick', { args: a, generation: o.generation, receiver: self }), k('backup_restore', op, { args: a, generation: o.generation, receiver: self }), k('maintenance_shutdown', op, { args: a, generation: o.generation, receiver: async () => ({}) }),
      consumeReviewedDispatch(o.dispatch, 'maintenance_shutdown', op, { args: a, generation: o.generation, receiver: self }), k('maintenance_shutdown', op, { args: a, generation: o.generation, receiver: self }), k('maintenance_shutdown', op, { args: a, generation: o.generation, receiver: self }))
    if (mode === 'throw') throw Object.assign(new Error('probe'), { code: 'PROBE.FAILED' })
    return { status: 200, body: {} }
  }
  const { pin, source } = pinOf(copy, 'ops/gamma-probe-transport.mjs'); const m = reviewed.mintReviewedTransport({ portId: 'maintenance_shutdown', pin, source, module: probe, exportName: 'createProbeTransport', factoryArg: fn }); assert.equal(m.ok, true, m.code)
  const port = new ports.PortRuntime('maintenance_shutdown', { activation, transport: m.transport, fence, containment })
  await port.call('shutdown', args, opts)
  assert.deepEqual(inCall, [false, false, false, false, false, false, true, false], "another subject, generation, operation, port or receiver, or the repository module's registry: refused; the exact use works ONCE")
  const impl = reviewedTransportIdentity(m.transport) // null: the repository module never minted this one
  assert.equal(impl, null)
  mode = 'hold'; await port.call('shutdown', args, opts); assert.equal(reviewed.consumeReviewedDispatch(tokens.at(-1), 'maintenance_shutdown', 'shutdown', { args, generation, receiver: async () => ({}) }), false)
  mode = 'throw'; await assert.rejects(port.call('shutdown', args, opts), code('ADAPTER.TRANSPORT_FAILED')); assert.ok(tokens.length === 3)
  for (const tok of tokens) assert.equal(reviewed.consumeReviewedDispatch(tok, 'maintenance_shutdown', 'shutdown', { args, generation, receiver: async () => ({}) }), false, 'no token outlives its call')
})

test('Gamma C-2 recovery WRITES compose on an inert fixture ledger (disposable all-closed copy): create_backup and verify_backup reach the recovery operations exactly through the bound admission; a stale generation is refused before any transport; the repository register still refuses the real ports', async (t) => {
  const { copy, ports, reviewed, recov, containment, generation, fence, iss, activation } = await closedRegisterCopy(t)
  const dir = mkdtempSync(path.join(os.tmpdir(), 'dh3g-rec-'))
  const { Ledger } = await import('../orchestrator/ledger/ledger.mjs') // the inert fixture ledger (repository module: the copy has no docs/ tree)
  const L = Ledger.openFixture(path.join(dir, 'ledger.sqlite')); t.after(() => { try { L.close() } catch {} rmSync(dir, { recursive: true, force: true }) }) // close before removing (Windows)
  const deps = { simulated: true, L, liveFile: path.join(dir, 'ledger.sqlite'), backupDir: path.join(dir, 'b'), candidateDir: path.join(dir, 'c'), quarantineDir: path.join(dir, 'q'), lockFile: path.join(dir, 'l'), witness: { read: () => null, highest: () => null }, isHolderAlive: () => false }
  const { pin, source } = pinOf(copy, 'ops/live-recovery-transport.mjs'); const m = reviewed.mintReviewedTransport({ portId: 'backup_restore', pin, source, module: recov, exportName: 'createLedgerRecoveryTransport', factoryArg: deps }); assert.equal(m.ok, true, m.code)
  const port = new ports.PortRuntime('backup_restore', { activation, transport: m.transport, fence, containment }); const cred = { credential: { scope: 'controller' } }
  const b = await port.call('create_backup', {}, { ...cred, generation }); assert.equal(b.status, 200); assert.match(b.body.manifest?.sha256 ?? '', /^[0-9a-f]{64}$/, JSON.stringify(b.body))
  assert.deepEqual(await port.call('verify_backup', { file: b.body.manifest.file, sha256: b.body.manifest.sha256 }, cred), { status: 200, body: { ok: true } })
  assert.deepEqual(await port.call('verify_backup', { file: b.body.manifest.file, sha256: 'f'.repeat(64) }, cred), { status: 200, body: { ok: false, code: 'BACKUP.NOT_FOUND' } }, 'another subject digest is another subject')
  const newer = iss.issue({ ledgerIdentity: 'led-g', holder: 'controller' }); assert.equal((await port.call('create_backup', {}, { ...cred, generation: newer })).status, 200, 'a successor generation is admitted')
  const before = readdirSync(path.join(dir, 'b')).length; await assert.rejects(port.call('create_backup', {}, { ...cred, generation }), code('GENERATION.STALE')); assert.equal(readdirSync(path.join(dir, 'b')).length, before, 'the stale holder wrote nothing (refused before any transport)')
  const local = recov.createLedgerRecoveryTransport(deps); await assert.rejects(local('create_backup', {}, { dispatch: Object.freeze({ kind: 'reviewed_dispatch' }) }), code('TRANSPORT.REAL_PORT_ADMISSION_REQUIRED'))
  // the REPOSITORY modules: the real register never reaches either local transport
  const repoLocal = createLedgerRecoveryTransport(deps)
  await assert.rejects(createLivePort('backup_restore', { transport: repoLocal }).call('verify_backup', {}, cred), code('ADAPTER.INACTIVE'))
  const repoMaint = createMaintenanceShutdownTransport({ maintenance: { tick: async () => ({ ran: [] }) }, driver: { shutdown: async () => ({ stopped: true, exclusion_retained: false }) } })
  await assert.rejects(createLivePort('maintenance_shutdown', { transport: repoMaint }).call('maintenance_tick', {}, cred), code('ADAPTER.INACTIVE'))
})

test('Gamma pre-review L3 (disposable all-closed copy): the PRODUCTION mint path (transports/registry.mjs: pinned bytes, ?sha256 import, local dependencies) yields controller-local transports that compose with the exact PortRuntime', async (t) => {
  const { copy, ports, registry, containment, generation, fence, activation } = await closedRegisterCopy(t)
  writeFileSync(path.join(copy, 'transports/fixture-port.mjs'), FIXTURE); const pinAt = (rel) => ({ module: rel, sha256: sha(readFileSync(path.join(copy, rel))) })
  const pins = { ports: Object.fromEntries(Object.keys(LIVE_PORTS).map((id) => [id, pinAt('transports/fixture-port.mjs')])), shared: Object.fromEntries(SHARED_TRANSPORT_MODULES.map((f) => [f, pinAt(f).sha256])) }
  pins.ports.maintenance_shutdown = pinAt('ops/live-maintenance-transport.mjs'); pins.ports.backup_restore = pinAt('ops/live-recovery-transport.mjs') // the two REAL controller-local modules
  let ticks = 0; const dir = path.join(copy, 'rec-state')
  const r = await registry.mintReviewedTransports({ transportPins: pins, provisioning: PROVISIONING, peerVerifier: OK, moduleRoot: copy, endpointFor: (h) => accountEndpoint(h, { platform: 'win32' }), localDeps: {
    maintenance_shutdown: { maintenance: { tick: async () => { ticks += 1; return { ran: [{ job: 'observe' }] } } }, driver: { shutdown: async () => ({ stopped: true, exclusion_retained: false }) } },
    backup_restore: { simulated: true, L: null, liveFile: path.join(dir, 'l.sqlite'), backupDir: path.join(dir, 'b'), candidateDir: path.join(dir, 'c'), quarantineDir: path.join(dir, 'q'), lockFile: path.join(dir, 'lock'), witness: { read: () => null, highest: () => null }, isHolderAlive: () => false } } })
  assert.equal(r.ok, true, JSON.stringify(r.problems))
  assert.deepEqual(await new ports.PortRuntime('maintenance_shutdown', { activation, transport: r.transports.maintenance_shutdown, fence, containment }).call('maintenance_tick', {}, { credential: { scope: 'controller' }, generation }), { status: 200, body: { ran: true, jobs: ['observe'] } }); assert.equal(ticks, 1)
  assert.deepEqual(await new ports.PortRuntime('backup_restore', { activation, transport: r.transports.backup_restore }).call('verify_backup', { file: 'x.manifest.json', sha256: 'f'.repeat(64) }, { credential: { scope: 'controller' } }), { status: 200, body: { ok: false, code: 'BACKUP.NOT_FOUND' } })
})

test('Gamma pre-review L1 + C-2: an instance-level override is impossible on the exact runtime (frozen); a subclass whose register answers "closed" passes its own precheck but never gets a real-port admission; the register is read ONCE per call', async () => {
  const seen = []; const transport = async (op, a, o) => { seen.push(o.admission); return { status: 200, body: {} } }
  const rt = new PortRuntime('backup_restore', { transport }); assert.throws(() => { rt.register = () => CLOSED }, TypeError); assert.throws(() => { rt.port = LIVE_PORTS.merger }, TypeError)
  let reads = 0; class Flip extends PortRuntime { register() { return reads++ === 0 ? CLOSED : GATES } }
  assert.equal((await new Flip('backup_restore', { transport, activation: testActivation(['M1']) }).call('verify_backup', {}, { credential: { scope: 'controller' } })).status, 200, 'the precheck saw the subclass (closed) register')
  assert.deepEqual(seen, [null], 'but no real-port admission was minted'); assert.equal(reads, 1, 'one read per call')
  await assert.rejects(rt.call('verify_backup', {}, { credential: { scope: 'controller' } }), code('ADAPTER.INACTIVE'), 'the exact runtime on the real register is refused while gates are open'); assert.equal(seen.length, 1)
})
