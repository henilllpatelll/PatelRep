// Milestone 1 package 1 (doc 94 D6): every account service asks for itself whether the milestone of an operation is active, before the fence and while the handler runs. Synthetic keys, policies and handlers only.
import test from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { ACTIVATION_SOURCE_BRAND } from '../orchestrator/effects/brands.mjs'
import { LIVE_PORTS } from '../orchestrator/live/adapter-ports.mjs'
import { liveAuthorityFromPolicy } from '../orchestrator/live/policy-authority.mjs'
import { CAPABILITY, classOf } from '../orchestrator/milestones.mjs'
import { createAccountService } from '../transports/account-service.mjs'
import { openAdmission, serviceAdmission } from '../transports/activation-guard.mjs'
import { FRAME_VERSION, FrameDecoder, MAX_REQUEST_FRAME_BYTES, MAX_RESPONSE_FRAME_BYTES, encodeFrame } from '../transports/frame.mjs'
import { createIpcClient } from '../transports/ipc-client.mjs'
import { makeSignedPolicy } from './support/signed-policy.mjs'

const V3 = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const OK = { verify: async () => ({ ok: true }) }
const until = async (f, ms = 5000) => { const end = Date.now() + ms; while (!f()) { if (Date.now() > end) throw new Error('until: too late'); await new Promise((r) => setTimeout(r, 5)) } }
const deferred = () => { let resolve; const promise = new Promise((r) => { resolve = r }); return { promise, resolve } }
/** One served worker_git port (a write and a read) under `check`; returns the client call and what was seen. */
async function served(t, check, handler = async () => ({ status: 200, body: { ran: true } }), o = {}) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'v4e-')); const endpoint = process.platform === 'win32' ? `\\\\.\\pipe\\v4e-${randomUUID()}` : path.join(dir, 's.sock'); const seen = { asked: [], fence: 0, ran: 0 }
  const h = async (args, ctx) => { seen.ran += 1; return handler(args, ctx) }
  const svc = createAccountService({ role: 'worker_supervisor', account: 'dh3-worker', clientVerifier: OK, fence: { admit: () => { seen.fence += 1; return { ok: true, generation: 7 } } }, admission: { check: async (port, op) => { seen.asked.push(`${port}.${op}`); return check(seen.asked.length) } },
    handlers: { worker_git: { prepare_worktree: h, worker_head: h } }, ...o })
  await svc.listen(endpoint); t.after(async () => { await svc.close({ graceMs: 50 }); rmSync(dir, { recursive: true, force: true }) })
  const client = createIpcClient({ endpoint, role: 'worker_supervisor', expectedSid: 'S-1-5-21-1-2-3-1001', peerVerifier: OK })
  return { svc, seen, endpoint, write: (x = {}) => client.request({ port: 'worker_git', op: 'prepare_worktree', args: {}, generation: { gen: 7 }, ...x }), read: (x = {}) => client.request({ port: 'worker_git', op: 'worker_head', args: {}, ...x }) }
}
const refused = (code, uncertain = false) => (e) => { assert.equal(e.code, code); assert.equal(e.uncertain === true, uncertain, `${code}: uncertain`); return true }

test('a service without an admission cannot be created', () => {
  const make = (admission) => () => createAccountService({ role: 'worker_supervisor', account: 'dh3-worker', clientVerifier: OK, handlers: {}, admission })
  for (const x of [undefined, null, {}, { check: true }, async () => null]) assert.throws(make(x), { code: 'SERVICE.ADMISSION_MISSING' }); assert.doesNotThrow(make({ check: async () => null }))
})

test('an operation whose milestone is not active is refused with certainty: no fence, no handler, reads too', async (t) => {
  const s = await served(t, () => 'ACTIVATION.NOT_ACTIVE'); await assert.rejects(s.write(), refused('SERVICE.REFUSED.INACTIVE:ACTIVATION.NOT_ACTIVE')); await assert.rejects(s.read(), refused('SERVICE.REFUSED.INACTIVE:ACTIVATION.NOT_ACTIVE'))
  assert.deepEqual(s.seen, { asked: ['worker_git.prepare_worktree', 'worker_git.worker_head'], fence: 0, ran: 0 })
  for (const odd of [undefined, true, 0, '', 'not a code', {}, () => { throw new Error('x') }]) { const b = await served(t, typeof odd === 'function' ? odd : () => odd); await assert.rejects(b.write(), refused('SERVICE.REFUSED.INACTIVE:ACTIVATION.UNAVAILABLE')); assert.deepEqual([b.seen.fence, b.seen.ran], [0, 0]) }
  const ok = await served(t, () => null); assert.deepEqual(await ok.write(), { status: 200, body: { ran: true } }); assert.deepEqual([ok.seen.fence, ok.seen.ran], [1, 1])
})

test('while the question is open: a cancel, the deadline and a shutdown end the request, and nothing ever runs', async (t) => {
  const open = []; const wait = () => { const d = deferred(); open.push(d); return d.promise }; const s = await served(t, wait); const ac = new AbortController()
  const p = s.write({ signal: ac.signal }); await until(() => open.length === 1); ac.abort(); await assert.rejects(p, (e) => e.code === 'TRANSPORT.CANCELLED') // both questions stay open until the end: the service must stop waiting by itself
  await assert.rejects(s.write({ timeoutMs: 80 }), (e) => ['TRANSPORT.TIMEOUT', 'SERVICE.REFUSED.DEADLINE_PASSED'].includes(e.code)); await until(() => open.length === 2)
  const last = assert.rejects(s.write(), (e) => ['SERVICE.REFUSED.SHUTTING_DOWN', 'TRANSPORT.CONNECTION_LOST'].includes(e.code)); await until(() => open.length === 3); const closing = s.svc.close({ graceMs: 100 }); open[2].resolve(null); await last; await closing; open[0].resolve(null); open[1].resolve(null); await new Promise((r) => { setTimeout(r, 20) })
  assert.deepEqual([s.seen.fence, s.seen.ran, s.svc.inflight()], [0, 0, 0])
})

test('a question that is never answered: the service itself answers at the deadline and at a cancel frame, with certainty', async (t) => {
  const s = await served(t, () => new Promise(() => {})); const raw = (deadline, cancel) => new Promise((resolve) => {
    const id = randomBytes(16).toString('hex'); const dec = new FrameDecoder(MAX_RESPONSE_FRAME_BYTES); const sock = net.connect(s.endpoint); const late = setTimeout(() => { sock.destroy(); resolve('no answer') }, 5000)
    sock.on('connect', () => { sock.write(encodeFrame({ v: FRAME_VERSION, type: 'request', id, role: 'worker_supervisor', port: 'worker_git', op: 'worker_head', args: {}, deadline_at: deadline }, MAX_REQUEST_FRAME_BYTES)); if (cancel) sock.write(encodeFrame({ v: FRAME_VERSION, type: 'cancel', id }, MAX_REQUEST_FRAME_BYTES)) })
    sock.on('error', () => {}); sock.on('data', (c) => { for (const f of dec.push(c)) { clearTimeout(late); sock.destroy(); resolve([f.code, f.refused]) } })
  })
  assert.deepEqual(await Promise.all([raw(Date.now() + 80, false), raw(Number.MAX_SAFE_INTEGER, true)]), [['SERVICE.REFUSED.DEADLINE_PASSED', true], ['SERVICE.REFUSED.CANCELLED', true]]); assert.deepEqual([s.seen.fence, s.seen.ran], [0, 0])
})

test('a handler that ends while it is asked again: that answer changes nothing and nobody asks once more', async (t) => {
  const second = deferred(); const work = deferred(); const s = await served(t, (n) => (n === 1 ? null : second.promise), async () => { await work.promise; return { status: 200, body: { done: true } } }, { recheckMs: 20 })
  const p = s.write(); await until(() => s.seen.asked.length === 2); work.resolve(); assert.deepEqual((await p).body, { done: true }); second.resolve(null); await new Promise((r) => { setTimeout(r, 80) }); assert.equal(s.seen.asked.length, 2)
})

test('a record that ends while a handler runs: the handler is aborted, its answer never stands, its own error does', async (t) => {
  const stopped = (end) => async (_args, { signal }) => { await new Promise((r) => { signal.addEventListener('abort', r, { once: true }) }); return end() }; const ended = (n) => (n < 3 ? null : 'ACTIVATION.NOT_ACTIVE')
  const half = await served(t, ended, stopped(() => ({ status: 200, body: { passed: false } })), { recheckMs: 20 }); await assert.rejects(half.write(), refused('SERVICE.ACTIVATION_ENDED', true)); assert.equal(half.seen.asked.length, 3, 'asked before, once more, and then it was over')
  const own = await served(t, ended, stopped(() => { throw Object.assign(new Error('x'), { code: 'TESTS.ABORTED' }) }), { recheckMs: 20 }); await assert.rejects(own.write(), refused('TESTS.ABORTED', true))
  const long = await served(t, () => null, async () => { await new Promise((r) => { setTimeout(r, 150) }); return { status: 200, body: { done: true } } }, { recheckMs: 20 }); assert.deepEqual((await long.write()).body, { done: true }); const n = long.seen.asked.length; assert.ok(n > 2, 'asked again while it ran'); await new Promise((r) => { setTimeout(r, 60) }); assert.equal(long.seen.asked.length, n, 'and never after it')
})

test('the admission: only a real source, nothing is read above the ceiling, every milestone below is refreshed first, and it never throws', async () => {
  for (const x of [undefined, null, 'x', {}, { refresh: async () => {}, current: () => ({ milestone: 'M1' }) }]) assert.throws(() => serviceAdmission(x), { code: 'SERVICE.ACTIVATION_SOURCE_NOT_TRUSTED' })
  const log = []; const source = { refresh: async (m) => { log.push(`refresh ${m}`) }, current: (m) => { log.push(`current ${m}`); return null }, state: () => null }; ACTIVATION_SOURCE_BRAND.add(source); const a = serviceAdmission(source); assert.ok(Object.isFrozen(a))
  for (const [port, op] of [['merger', 'merge_pull'], ['production_reader', 'read_runs'], ['releaser', 'dispatch_workflow'], ['worker_git', 'unknown'], ['unknown', 'x'], [undefined, undefined]]) assert.equal(await a.check(port, op), 'MILESTONE.ABOVE_CEILING', `${port}.${op}`); assert.deepEqual(log, [])
  assert.equal(await a.check('worker_git', 'worker_head'), 'ACTIVATION.NOT_ACTIVE'); assert.equal(log[0], 'refresh M1'); assert.ok(log.includes('current M1'))
  const broken = { refresh: async () => { throw new Error('x') }, current: () => null }; ACTIVATION_SOURCE_BRAND.add(broken); assert.equal(await serviceAdmission(broken).check('worker_git', 'worker_head'), 'ACTIVATION.UNAVAILABLE')
  for (const [id, p] of Object.entries(LIVE_PORTS)) if (p.role !== 'controller') for (const g of [...(p.gates ?? []), ...Object.values(p.ops).flatMap((x) => x.gates ?? [])]) assert.notEqual(classOf('gate', g), CAPABILITY, `${id}: a capability gate of a served port would need a question of its own`)
})

test('the admission of a live entry: the verified policy, the installed place, and today a refusal', async (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'v4e-')); t.after(() => rmSync(dir, { recursive: true, force: true })); const hold = setInterval(() => {}, 1000); t.after(() => clearInterval(hold))
  const w = makeSignedPolicy({ issuedAt: Date.now() - 60_000 }); assert.ok(w.policy, w.problems?.join()); const { authority } = liveAuthorityFromPolicy(w.policy); const P = { activationState: path.join(dir, 'activation-state.json') }; const ask = (o) => openAdmission({ loaded: { policy: w.policy }, authority, trustRoot: w.trustRoot, P, ...o })
  const a = ask(); assert.equal(a.ok, true, a.code); assert.equal(await a.admission.check('worker_git', 'worker_head'), 'ACTIVATION.NOT_ACTIVE'); assert.equal(await a.admission.check('merger', 'merge_pull'), 'MILESTONE.ABOVE_CEILING')
  assert.deepEqual(ask({ trustRoot: { ...w.trustRoot } }), { ok: false, code: 'SERVICE.ACTIVATION_REFUSED:ACTIVATION.TRUST_ROOT_MISMATCH' }); assert.deepEqual(ask({ P: {} }), { ok: false, code: 'SERVICE.ACTIVATION_REFUSED:ACTIVATION.STATE_NOT_CONFIGURED' }); assert.equal(ask({ loaded: undefined }).ok, false)
})

test('STATIC: only the two live entries open an admission, and only a test hands in another one', () => {
  const rel = (f) => path.relative(V3, f).split(path.sep).join('/'); const code = (f) => readFileSync(path.join(V3, f), 'utf8').replace(/^\s*(\/\/|\*|\/\*).*$/gm, '')
  const files = readdirSync(V3, { recursive: true, withFileTypes: true }).filter((e) => e.isFile() && e.name.endsWith('.mjs')).map((e) => rel(path.join(e.parentPath, e.name))).filter((f) => !/^(tests|node_modules|ops\/sim)\//.test(f)); assert.ok(files.length > 150)
  const users = (re) => files.filter((f) => re.test(code(f))).sort(); assert.deepEqual(users(/\bserviceAdmission\(/), ['transports/activation-guard.mjs']); assert.deepEqual(users(/\bopenAdmission\(\{ loaded: L\.loaded, authority: A, trustRoot, P \}\)/), ['transports/reader/reader-entry.mjs', 'transports/service-entry.mjs'])
  assert.deepEqual(users(/openServiceActivationStore\(/), ['transports/activation-guard.mjs']); assert.deepEqual(users(/\bcheck: (async )?\(/).filter((f) => f.startsWith('transports/')), [], 'no service brings an answer of its own')
  for (const f of ['transports/supervisor/supervisor-main.mjs', 'transports/reader/reader-main.mjs']) assert.doesNotMatch(code(f), /admission|deps/)
})
