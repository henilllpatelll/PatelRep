// Milestone 1 package 1 (doc 94 D6): every account service asks for itself whether the milestone of an operation is active, before the fence and while the handler runs. Synthetic keys, policies and handlers only.
import test from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { EventEmitter, getEventListeners } from 'node:events'
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { digestOf } from '../lib/canonical.mjs'
import { DELIVERY_EFFECTS, RELEASE_EFFECTS } from '../orchestrator/delivery/effect-subjects.mjs'
import { ACTIVATION_SOURCE_BRAND, ADMISSION_BRAND } from '../orchestrator/effects/brands.mjs'
import { CheckpointStore } from '../orchestrator/issuer/checkpoint-signer.mjs'
import { DELIVERY_OPS, DeliveryIssuer, EXTENSION_DOMAINS, EXTENSION_GRANTS } from '../orchestrator/issuer/delivery-issuer.mjs'
import { createIndependentDeliveryIssuer } from '../orchestrator/issuer/independent-issuer.mjs'
import { LIVE_PORTS } from '../orchestrator/live/adapter-ports.mjs'
import { liveAuthorityFromPolicy } from '../orchestrator/live/policy-authority.mjs'
import { CAPABILITY, classOf } from '../orchestrator/milestones.mjs'
import { createReaderFactSource, createReaderGitFacts } from '../orchestrator/reader/reader-facts.mjs'
import { SimulatedDeliveryIssuer } from '../orchestrator/sim/sim-issuer.mjs'
import { createAccountService } from '../transports/account-service.mjs'
import { issuerAdmission, openAdmission, serviceAdmission } from '../transports/activation-guard.mjs'
import { FRAME_VERSION, FrameDecoder, MAX_REQUEST_FRAME_BYTES, MAX_RESPONSE_FRAME_BYTES, encodeFrame } from '../transports/frame.mjs'
import { createIpcClient } from '../transports/ipc-client.mjs'
import { brokerHandlersOfAnyMilestone, createBrokerHandlers } from '../transports/github/broker-handlers.mjs'
import { loadPolicyForRoles } from '../transports/service-common.mjs'
import { createSupervisorHandlers } from '../transports/supervisor/supervisor-handlers.mjs'
import { channelEnd } from '../transports/supervisor/vm-backend.mjs'
import { api, rh } from './d37-helpers.mjs'
import { inertWorker } from './support/inert-worker.mjs'
import { admissionOf, OPEN } from './support/open-admission.mjs'
import { makeSignedPolicy } from './support/signed-policy.mjs'

const V3 = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const OK = { verify: async () => ({ ok: true }) }
const until = async (f, ms = 5000) => { const end = Date.now() + ms; while (!f()) { if (Date.now() > end) throw new Error('until: too late'); await new Promise((r) => setTimeout(r, 5)) } }
const deferred = () => { let resolve; const promise = new Promise((r) => { resolve = r }); return { promise, resolve } }
/** One served worker_git port (a write and a read) under `check`; returns the client call and what was seen. */
async function served(t, check, handler = async () => ({ status: 200, body: { ran: true } }), o = {}) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'v4e-')); const endpoint = process.platform === 'win32' ? `\\\\.\\pipe\\v4e-${randomUUID()}` : path.join(dir, 's.sock'); const seen = { asked: [], fence: 0, ran: 0 }
  const h = async (args, ctx) => { seen.ran += 1; return handler(args, ctx) }
  const svc = createAccountService({ role: 'worker_supervisor', account: 'dh3-worker', clientVerifier: OK, fence: { admit: () => { seen.fence += 1; return { ok: true, generation: 7 } } }, admission: admissionOf(async (port, op) => { seen.asked.push(`${port}.${op}`); return check(seen.asked.length) }),
    handlers: { worker_git: { prepare_worktree: h, worker_head: h } }, ...o })
  await svc.listen(endpoint); t.after(async () => { await svc.close({ graceMs: 50 }); rmSync(dir, { recursive: true, force: true }) })
  const client = createIpcClient({ endpoint, role: 'worker_supervisor', expectedSid: 'S-1-5-21-1-2-3-1001', peerVerifier: OK })
  return { svc, seen, endpoint, write: (x = {}) => client.request({ port: 'worker_git', op: 'prepare_worktree', args: {}, generation: { gen: 7 }, ...x }), read: (x = {}) => client.request({ port: 'worker_git', op: 'worker_head', args: {}, ...x }) }
}
const refused = (code, uncertain = false) => (e) => { assert.equal(e.code, code); assert.equal(e.uncertain === true, uncertain, `${code}: uncertain`); return true }

test('a service without an admission cannot be created, and an object that only looks like one is no admission', () => {
  const make = (admission) => () => createAccountService({ role: 'worker_supervisor', account: 'dh3-worker', clientVerifier: OK, handlers: {}, admission })
  const unbranded = { check: async () => null }; const frozen = Object.freeze({ check: async () => null }); const lent = Object.create(OPEN) // a look-alike, a frozen look-alike and an object that only inherits from a real one
  for (const x of [undefined, null, {}, { check: true }, async () => null, unbranded, frozen, lent, 'check', 1]) assert.throws(make(x), { code: 'SERVICE.ADMISSION_MISSING' }); assert.doesNotThrow(make(admissionOf(async () => null))); assert.doesNotThrow(make(OPEN))
  const branded = admissionOf(async () => null); ADMISSION_BRAND.add(unbranded); assert.doesNotThrow(make(unbranded), 'the brand, not the shape, decides'); assert.throws(make({ ...branded }), { code: 'SERVICE.ADMISSION_MISSING' }, 'a copy of a real one is no admission')
  assert.throws(make(admissionOf(true)), { code: 'SERVICE.ADMISSION_MISSING' }, 'a branded object still needs a check function')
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

test('a deadline that the clock of the service has passed while the question was open is seen at the answer, although its timer has not fired: refused with certainty, no fence, no handler', async (t) => {
  let skew = 0; let asked = 0; const open = deferred(); const s = await served(t, () => { asked += 1; return open.promise }, undefined, { clock: () => Date.now() + skew })
  const p = s.write({ timeoutMs: 60_000 }); const done = assert.rejects(p, refused('SERVICE.REFUSED.DEADLINE_PASSED')); await until(() => asked === 1)
  skew = 120_000; open.resolve(null); await done
  assert.deepEqual([s.seen.fence, s.seen.ran, s.svc.inflight()], [0, 0, 0]); assert.equal(asked, 1, 'the question was asked once and the stand-in clock was the one used')
})

test('a handler that ends while it is asked again: that answer changes nothing and nobody asks once more', async (t) => {
  const second = deferred(); const work = deferred(); const s = await served(t, (n) => (n === 1 ? null : second.promise), async () => { await work.promise; return { status: 200, body: { done: true } } }, { recheckMs: 20 })
  const p = s.write(); await until(() => s.seen.asked.length === 2); work.resolve(); assert.deepEqual((await p).body, { done: true }); second.resolve(null); await new Promise((r) => { setTimeout(r, 80) }); assert.equal(s.seen.asked.length, 2)
})

test('the watch asks nothing once the request is over, whatever turn of the microtask queue the last answer lands in', async (t) => {
  for (let k = 0; k <= 40; k += 1) { // the handler ends k turns after the answer `null` of the second question: for some k the answer is taken just after the end
    const second = deferred(); const work = deferred(); const s = await served(t, (n) => (n === 1 ? null : second.promise), async () => { await work.promise; return { status: 200, body: { done: true } } }, { recheckMs: 20 })
    const p = s.write(); await until(() => s.seen.asked.length === 2); second.resolve(null); for (let i = 0; i < k; i += 1) await Promise.resolve(); work.resolve()
    assert.deepEqual((await p).body, { done: true }, `k=${k}`); await new Promise((r) => { setTimeout(r, 70) }); assert.equal(s.seen.asked.length, 2, `nobody asks once more after the end (k=${k})`)
  }
})

test('a record that ends while a handler runs: the handler is aborted, its answer never stands, its own error does', async (t) => {
  const ended = (n) => (n < 3 ? null : 'ACTIVATION.NOT_ACTIVE')
  // the deadline of the request is far away (60 s): the handler must be aborted by the END of the record itself, seen on the handler's own signal within a bounded wait and asserted; the handler is released in a finally, so the test ends at once when it is not
  const endedRun = async (end) => {
    const release = deferred(); let own = null
    const handler = async (_args, { signal }) => { own = signal; await new Promise((r) => { signal.addEventListener('abort', r, { once: true }); release.promise.then(r) }); return end() }
    const s = await served(t, ended, handler, { recheckMs: 20 }); const answer = s.write({ timeoutMs: 60_000 }).then(() => null, (e) => e)
    try { await until(() => own?.aborted === true, 4000).catch(() => {}); assert.equal(own?.aborted === true, true, 'the handler is aborted by the end of the record, not by the deadline') } finally { release.resolve() }
    const error = await answer; assert.ok(error, 'the request is refused'); return { s, error }
  }
  const half = await endedRun(() => ({ status: 200, body: { passed: false } })); refused('SERVICE.ACTIVATION_ENDED', true)(half.error); assert.equal(half.s.seen.asked.length, 3, 'asked before, once more, and then it was over')
  const own = await endedRun(() => { throw Object.assign(new Error('x'), { code: 'TESTS.ABORTED' }) }); refused('TESTS.ABORTED', true)(own.error)
  const sureEnded = await endedRun(() => { throw Object.assign(new Error('x'), { code: 'TESTS.ABORTED', certain: true }) }); refused('TESTS.ABORTED', true)(sureEnded.error) // a handler that calls its error certain: after the end it is not (it ran), before the end it is
  const sureOpen = await served(t, () => null, async () => { throw Object.assign(new Error('x'), { code: 'TESTS.REFUSED', certain: true }) }, { recheckMs: 20 }); await assert.rejects(sureOpen.write(), refused('TESTS.REFUSED', false))
  const long = await served(t, () => null, async () => { await new Promise((r) => { setTimeout(r, 150) }); return { status: 200, body: { done: true } } }, { recheckMs: 20 }); assert.deepEqual((await long.write()).body, { done: true }); const n = long.seen.asked.length; assert.ok(n > 2, 'asked again while it ran'); await new Promise((r) => { setTimeout(r, 60) }); assert.equal(long.seen.asked.length, n, 'and never after it')
})

test('the admission: only a real source, nothing is read above the ceiling, every milestone below is refreshed first, and it never throws', async () => {
  for (const x of [undefined, null, 'x', {}, { refresh: async () => {}, current: () => ({ milestone: 'M1' }) }]) assert.throws(() => serviceAdmission(x), { code: 'SERVICE.ACTIVATION_SOURCE_NOT_TRUSTED' })
  const log = []; const source = { refresh: async (m) => { log.push(`refresh ${m}`) }, current: (m) => { log.push(`current ${m}`); return null }, state: () => null }; ACTIVATION_SOURCE_BRAND.add(source); const a = serviceAdmission(source); assert.ok(Object.isFrozen(a))
  for (const [port, op] of [['merger', 'merge_pull'], ['production_reader', 'read_runs'], ['releaser', 'dispatch_workflow'], ['worker_git', 'unknown'], ['unknown', 'x'], [undefined, undefined]]) assert.equal(await a.check(port, op), 'MILESTONE.ABOVE_CEILING', `${port}.${op}`); assert.deepEqual(log, [])
  assert.equal(await a.check('worker_git', 'worker_head'), 'ACTIVATION.NOT_ACTIVE'); assert.equal(log[0], 'refresh M1'); assert.ok(log.includes('current M1'))
  const broken = { refresh: async () => { throw new Error('x') }, current: () => null }; ACTIVATION_SOURCE_BRAND.add(broken); const brokenAnswer = serviceAdmission(broken).check('worker_git', 'worker_head'); await assert.doesNotReject(brokenAnswer, 'a source that throws: the question never throws'); assert.equal(await brokenAnswer, 'ACTIVATION.UNAVAILABLE')
  for (const [id, p] of Object.entries(LIVE_PORTS)) if (p.role !== 'controller') for (const g of [...(p.gates ?? []), ...Object.values(p.ops).flatMap((x) => x.gates ?? [])]) assert.notEqual(classOf('gate', g), CAPABILITY, `${id}: a capability gate of a served port would need a question of its own`)
})

test('the issuer admission: only a real source, an operation name, nothing is read above the ceiling (inherited names and `status` included), the milestones below are refreshed first, it never throws, and an admission of the other kind refuses by itself', async () => {
  for (const x of [undefined, null, 'x', {}, { refresh: async () => {}, current: () => ({ milestone: 'M1' }) }]) assert.throws(() => issuerAdmission(x), { code: 'SERVICE.ACTIVATION_SOURCE_NOT_TRUSTED' })
  const log = []; const source = { refresh: async (m) => { log.push(`refresh ${m}`) }, current: (m) => { log.push(`current ${m}`); return null }, state: () => null }; ACTIVATION_SOURCE_BRAND.add(source); const a = issuerAdmission(source); assert.ok(Object.isFrozen(a)); assert.ok(ADMISSION_BRAND.has(a))
  for (const op of ['issue_merge_receipt', 'observe_merge_strategy', 'issue_release_decision', 'observe_production', 'sign_anything', 'constructor', '__proto__', 'toString', 'hasOwnProperty', 'status', '', undefined, null, 5, {}]) assert.equal(await a.check(op), 'MILESTONE.ABOVE_CEILING', String(op)); assert.deepEqual(log, [], 'nothing was read')
  for (const op of ['issue_test_results', 'issue_review', 'issue_isolation_attestation', 'observe_main']) { log.length = 0; assert.equal(await a.check(op), 'ACTIVATION.NOT_ACTIVE', op); assert.equal(log[0], 'refresh M1'); assert.ok(log.includes('current M1')) }
  const broken = { refresh: async () => { throw new Error('x') }, current: () => null }; ACTIVATION_SOURCE_BRAND.add(broken); assert.equal(await issuerAdmission(broken).check('issue_test_results'), 'ACTIVATION.UNAVAILABLE')
  const service = serviceAdmission(source); log.length = 0 // a service admission at an issuer: its first argument is an operation name where it expects a port name
  for (const op of ['issue_test_results', 'issue_review', 'observe_main']) assert.equal(await service.check(op), 'MILESTONE.ABOVE_CEILING', `${op} asked of a service admission`)
  for (const [port, op] of [['worker_git', 'worker_head'], ['remote_reader', 'read_view'], ['publisher', 'push_ref']]) assert.equal(await a.check(port, op), 'MILESTONE.ABOVE_CEILING', `${port} asked of an issuer admission`) // and the other way round
  assert.deepEqual(log, [], 'neither kind reads anything for the other one')
})

test('the admission of a live entry: the verified policy, the installed place, and today a refusal', async (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'v4e-')); t.after(() => rmSync(dir, { recursive: true, force: true })); const hold = setInterval(() => {}, 1000); t.after(() => clearInterval(hold))
  const w = makeSignedPolicy({ issuedAt: Date.now() - 60_000 }); assert.ok(w.policy, w.problems?.join()); const { authority } = liveAuthorityFromPolicy(w.policy); const P = { activationState: path.join(dir, 'activation-state.json') }; const ask = (o) => openAdmission({ loaded: { policy: w.policy }, authority, trustRoot: w.trustRoot, P, ...o })
  const a = ask(); assert.equal(a.ok, true, a.code); assert.equal(await a.admission.check('worker_git', 'worker_head'), 'ACTIVATION.NOT_ACTIVE'); assert.equal(await a.admission.check('merger', 'merge_pull'), 'MILESTONE.ABOVE_CEILING')
  assert.ok(ADMISSION_BRAND.has(a.admission)); const i = ask({ kind: 'issuer_operation' }); assert.equal(i.ok, true, i.code); assert.ok(ADMISSION_BRAND.has(i.admission)); assert.equal(await i.admission.check('issue_test_results'), 'ACTIVATION.NOT_ACTIVE', 'an issuer without a record refuses'); assert.equal(await i.admission.check('observe_merge_strategy'), 'MILESTONE.ABOVE_CEILING')
  assert.deepEqual(ask({ kind: 'both' }), { ok: false, code: 'SERVICE.ACTIVATION_REFUSED:ADMISSION_KIND' }); assert.deepEqual(ask({ kind: undefined }).ok, true, 'the default is the port kind'); assert.equal(await ask({ kind: undefined }).admission.check('issue_test_results'), 'MILESTONE.ABOVE_CEILING')
  assert.deepEqual(ask({ trustRoot: { ...w.trustRoot } }), { ok: false, code: 'SERVICE.ACTIVATION_REFUSED:ACTIVATION.TRUST_ROOT_MISMATCH' }); assert.deepEqual(ask({ P: {} }), { ok: false, code: 'SERVICE.ACTIVATION_REFUSED:ACTIVATION.STATE_NOT_CONFIGURED' }); assert.equal(ask({ loaded: undefined }).ok, false)
})

test('STATIC: only the two live entries and the issuer entry open an admission, and only a test hands in another one', () => {
  const rel = (f) => path.relative(V3, f).split(path.sep).join('/'); const code = (f) => readFileSync(path.join(V3, f), 'utf8').replace(/^\s*(\/\/|\*|\/\*).*$/gm, '')
  const files = readdirSync(V3, { recursive: true, withFileTypes: true }).filter((e) => e.isFile() && e.name.endsWith('.mjs')).map((e) => rel(path.join(e.parentPath, e.name))).filter((f) => !/^(tests|node_modules|ops\/sim)\//.test(f)); assert.ok(files.length > 150)
  const users = (re) => files.filter((f) => re.test(code(f))).sort(); assert.deepEqual(users(/\bserviceAdmission\(/), ['transports/activation-guard.mjs']); assert.deepEqual(users(/\bopenAdmission\(\{ loaded: L\.loaded, authority: A, trustRoot, P \}\)/), ['transports/reader/reader-entry.mjs', 'transports/service-entry.mjs'])
  assert.deepEqual(users(/\bissuerAdmission\(/), ['transports/activation-guard.mjs']); assert.deepEqual(users(/\bopenAdmission\(\{ loaded, authority: la\.authority, trustRoot, P: \{ activationState: cfg\.activation_state_file \}, kind: 'issuer_operation' \}\)/), ['orchestrator/issuer/issuer-main.mjs'])
  assert.deepEqual(users(/\bopenAdmission\(/), ['orchestrator/issuer/issuer-main.mjs', 'transports/activation-guard.mjs', 'transports/reader/reader-entry.mjs', 'transports/service-entry.mjs'], 'every caller of openAdmission is named here')
  assert.deepEqual(users(/\bawait startIssuerServer\(/), ['orchestrator/issuer/issuer-main.mjs'], 'one caller of the issuer server'); assert.deepEqual(users(/\bADMISSION_BRAND\b/), ['orchestrator/effects/brands.mjs', 'orchestrator/issuer/ipc.mjs', 'transports/account-service.mjs', 'transports/activation-guard.mjs'])
  assert.deepEqual(users(/\bADMISSION_BRAND\.add\(/), ['transports/activation-guard.mjs'], 'outside the tests only the guard makes an admission')
  assert.deepEqual(users(/openServiceActivationStore\(/), ['transports/activation-guard.mjs']); assert.deepEqual(users(/\bcheck: (async )?\(/).filter((f) => f.startsWith('transports/')), [], 'no service brings an answer of its own')
  for (const f of ['transports/supervisor/supervisor-main.mjs', 'transports/reader/reader-main.mjs']) assert.doesNotMatch(code(f), /admission|deps/)
})

test('a role above the milestone ceiling gets no authority: refused before anything is read, whatever else is asked for with it', () => {
  const nothing = new Proxy({}, { get: (_, k) => { throw new Error(`read: ${String(k)}`) } }); const load = (roles) => loadPolicyForRoles({ config: nothing, trustRoot: {}, P: nothing, roles })
  for (const r of ['merge', 'production_release', 'production_recovery', 'no_such_role']) for (const roles of [[r], ['delivery_verifier', r]]) assert.deepEqual(load(roles), { ok: false, code: `MILESTONE.ABOVE_CEILING:${r}` })
  for (const roles of [['worker_supervisor', 'review_supervisor'], ['delivery_verifier'], ['acceptance_client', 'delivery_verifier'], ['publisher'], ['notifier']]) assert.deepEqual(load(roles), { ok: false, code: 'SERVICE.TRUST_ROOT_REFUSED' }, 'at or below it: the next check decides')
})

/** The issuers of one simulated world, every one with the same extension: it answers each granted operation and tries to emit and to sign the FIRST type and domain of that operation's grant. */
async function issuerWorld(t) {
  const h = await rh(); const id = api(h); const v = h.issuers.delivery_verifier; const dir = mkdtempSync(path.join(os.tmpdir(), 'v4e-iss-')); const open = []; const ran = []; let n = 0
  t.after(() => { for (const i of open) i.close(); h.close(); rmSync(dir, { recursive: true, force: true, maxRetries: 5 }) })
  const spy = { ops: { delivery_verifier: Object.keys(EXTENSION_GRANTS) }, async handle(op, params, cap) {
    ran.push(op); const g = EXTENSION_GRANTS[op]; const x = cap.task(params.task_id, { observeOnly: true }); const type = g.evidence[0]; n += 1
    return { ok: true, emit: type ? cap.emit(type, `v4e:${n}`, x.t, {}) : null, emitDocument: type ? cap.emitDocument(type, `v4e:doc:${n}`, x.t, {}, { a: 1 }) : null, sign: g.domains[0] ? cap.signDocument(g.domains[0], { a: 1 }) : null } } }
  const o = () => ({ identity: 'delivery_verifier', keyId: v.keyId, keyDir: v.keyDir, ledger: v.ledger, policy: v.policy, clock: v.clock, storeFile: path.join(dir, `s${open.length}.sqlite`), extensions: [spy] })
  const add = (i) => { open.push(i); return i }; const issued = (i) => i.store.prepare('SELECT COUNT(*) c FROM issued').get().c + i.store.prepare('SELECT COUNT(*) c FROM issued_documents').get().c
  /** the class under a ceiling per kind of question: only the kinds named in `raised` are opened to M3 */
  const under = (raised) => { const C = class extends DeliveryIssuer { ceilingFor(kind) { return raised.includes(kind) ? 'M3' : super.ceilingFor(kind) } }; return add(new C({ ...o(), reader: v.reader, facts: v.facts })) }
  return { h, id, v, dir, ran, o, add, issued, under }
}
const ABOVE = 'MILESTONE.ABOVE_CEILING'; const opsOf = (...classes) => Object.keys(EXTENSION_GRANTS).filter((op) => classes.includes(classOf('issuer_operation', op)))

test('the issuer refuses every operation above the ceiling itself, also one that only signs an observation; no option and no property of the instance raises it, and the reader factory builds exactly this class', async (t) => {
  const w = await issuerWorld(t); const above = opsOf('M2', 'M3'); const below = opsOf('M1'); assert.equal(above.length, 9); assert.deepEqual(below, ['observe_restore_seal', 'observe_ledger_checkpoint'])
  const exact = w.add(new DeliveryIssuer({ ...w.o(), reader: w.v.reader, facts: w.v.facts, ceilingFor: () => 'M3', ceiling: 'M3' }))
  const store = CheckpointStore.initialize(path.join(w.dir, 'state'), { ledgerIdentity: w.h.ledger.meta('ledger_id') })
  const source = createReaderFactSource({ read: () => w.v.reader.view(), jobLog: () => null, repository: w.v.reader.view().repository })
  const reader = w.add(createIndependentDeliveryIssuer({ ...w.o(), readerSource: source, gitFacts: createReaderGitFacts(w.v.facts), checkpointStore: store, ceilingFor: () => 'M3' })); assert.equal(Object.getPrototypeOf(reader), DeliveryIssuer.prototype)
  for (const i of [exact, reader]) {
    for (const shadow of [false, true]) { if (shadow) i.ceilingFor = () => 'M3'; w.ran.length = 0; for (const op of above) assert.deepEqual(await i.handle(op, { task_id: w.id }), { ok: false, code: ABOVE, more: [] }, op); assert.deepEqual(w.ran, [], 'the extension never ran') }
    for (const op of below) assert.equal((await i.handle(op, {})).ok, true, op); assert.deepEqual(w.ran, below, 'what belongs to M1 still runs'); assert.equal(w.issued(i), 0)
    const main = await i.handle('observe_main', {}); assert.equal(main.ok, true, main.code)
  }
  const second = ['observe_merge_strategy']; const own = Object.values(DELIVERY_OPS).flat() // the issuer's own operations belong to M1, except the merge-settings observation of the merge controller (M2)
  for (const op of own.filter((o) => !second.includes(o))) assert.equal(classOf('issuer_operation', op), 'M1', op)
  for (const op of second) { assert.ok(own.includes(op), op); assert.equal(classOf('issuer_operation', op), 'M2', op); assert.deepEqual(await w.add(new DeliveryIssuer({ ...w.o(), reader: w.v.reader, facts: w.v.facts })).handle(op, {}), { ok: false, code: ABOVE, more: [] }, op) }
})

test('the issuer refuses evidence types and documents above the ceiling on their own: with the operation let through, and with each of the two let through alone', async (t) => {
  const w = await issuerWorld(t); const signing = opsOf('M2', 'M3').filter((op) => EXTENSION_GRANTS[op].evidence.length); assert.equal(signing.length, 7); assert.deepEqual(signing.map((op) => EXTENSION_GRANTS[op].domains[0]).sort(), [...EXTENSION_DOMAINS].sort(), 'every document domain is tried')
  const codes = (r) => ['emit', 'emitDocument', 'sign'].map((k) => (r[k].ok ? 'ok' : r[k].code))
  for (const [raised, want, rows] of [[['issuer_operation'], [ABOVE, ABOVE, ABOVE], 0], [['issuer_operation', 'evidence'], ['ok', 'ok', ABOVE], 21], [['issuer_operation', 'document'], [ABOVE, ABOVE, 'ok'], 0], [['issuer_operation', 'evidence', 'document'], ['ok', 'ok', 'ok'], 21]]) {
    const i = w.under(raised); for (const op of signing) assert.deepEqual(codes(await i.handle(op, { task_id: w.id })), want, `${raised}: ${op}`)
    assert.equal(w.issued(i), rows, `${raised}: a refused type leaves nothing in the store (two envelopes and one document per operation otherwise)`)
  }
  for (const answer of [undefined, null, 'M4', 'owner', 3, true]) { const C = class extends DeliveryIssuer { ceilingFor() { return answer } }; const i = w.add(new C({ ...w.o(), reader: w.v.reader, facts: w.v.facts })); for (const op of ['issue_merge_receipt', 'observe_main']) assert.equal((await i.handle(op, { task_id: w.id })).code, ABOVE, `an unknown ceiling allows nothing: ${answer}`) }
})

test('an intent whose action is above the ceiling is never observed: no view is read, nothing is signed and nothing is noted, although the operation itself belongs to M1; an unknown action has no class and is refused under every ceiling', async (t) => {
  const w = await issuerWorld(t); const L = w.h.ledger; const { repository } = L.getTask(w.id); const seen = { views: 0, keys: 0 }; const view = () => { seen.views += 1; return w.v.reader.view() }
  const policy = new Proxy(w.v.policy, { get: (p, k) => { if (k === 'trusted_keys') seen.keys += 1; return Reflect.get(p, k) } }) // no signature without a look at the keys of the policy
  const sha = (x) => x.repeat(40); const request = { workflow: '.github/workflows/production-release.yml', request_id: 'v4e-request-1' }
  const params = { publish_candidate_branch: { branch: 'dh3/v4e', sha: sha('a'), expected_old: null }, merge_pull_request: { pr_number: 7, head_sha: sha('a'), head_tree: sha('b'), expected_base_sha: sha('c'), merge_method: 'merge' }, production_release: { ...request, release_sha: sha('a'), version_bump: 'patch' }, production_recovery: { ...request, target_sha: sha('a'), target_version: 'v1.0.0' } }
  const add = (action, i) => { const p = { repository, ...params[action] }; L.db.prepare("INSERT INTO action_intents(intent_id,task_id,action,idempotency_key,params_digest,params_json,policy_revision,fencing_token,evidence_ids_json,status,created_at,updated_at) VALUES (?,?,?,?,?,?,?,0,'[]','intended',?,?)").run('v4e-' + i, w.id, action, 'v4e-key-' + i, digestOf(p), JSON.stringify(p), w.v.policy.revision, L.now(), L.now()); return [action, 'v4e-' + i] }
  const known = [...DELIVERY_EFFECTS, ...RELEASE_EFFECTS].map(add); const [within, above] = [known.slice(0, 6), known.slice(6)]; assert.deepEqual(known.map(([a]) => classOf('action', a)), [...Array(6).fill('M1'), 'M2', 'M3', 'M3'])
  const unknown = ['promote_policy', 'access_credential', 'force_push', 'no_such_action', '__proto__', 'constructor', ''].map((a, i) => add(a, 'u' + i))
  const notes = (i) => i.store.prepare('SELECT COUNT(*) c FROM production_reads').get().c
  const refuses = async (i, list, why) => { const before = notes(i); for (const [action, intent_id] of list) { Object.assign(seen, { views: 0, keys: 0 }); assert.deepEqual(await i.handle('observe_intent', { intent_id }), { ok: false, code: ABOVE, more: [] }, why + ': ' + action); assert.deepEqual([seen, notes(i)], [{ views: 0, keys: 0 }, before], why + ': ' + action) } }
  const observes = async (i, list, why) => { for (const [action, intent_id] of list) { Object.assign(seen, { views: 0, keys: 0 }); const r = await i.handle('observe_intent', { intent_id }); assert.equal(r.ok, true, why + ': ' + action + ' ' + r.code); assert.equal(r.envelope.payload.intent_id, intent_id); assert.ok(seen.views > 0 && seen.keys > 0, 'control: the counters see the read and the signature') } }
  const o = () => ({ ...w.o(), policy }); const legacy = { reader: { view, jobLog: () => null }, facts: w.v.facts }; const build = (C) => w.add(new C({ ...o(), ...legacy }))
  const exact = w.add(new DeliveryIssuer({ ...o(), ...legacy, ceilingFor: () => 'M3', ceiling: 'M3' })); const store = CheckpointStore.initialize(path.join(w.dir, 'state'), { ledgerIdentity: L.meta('ledger_id') })
  const reader = w.add(createIndependentDeliveryIssuer({ ...o(), readerSource: createReaderFactSource({ read: view, jobLog: () => null, repository }), gitFacts: createReaderGitFacts(w.v.facts), checkpointStore: store, ceilingFor: () => 'M3' }))
  for (const [i, why] of [[exact, 'the exact class'], [reader, 'the reader factory']]) for (const shadow of [false, true]) { if (shadow) i.ceilingFor = () => 'M3'; await refuses(i, [...above, ...unknown], why); await observes(i, within, why); assert.equal(notes(i), 0) }
  assert.equal((await exact.handle('observe_intent', { intent_id: within[0][1] })).envelope.payload.state, 'absent')
  // only the kind 'action' decides it, and only for a subclass: the simulation observes all nine, and an action without a class not even there
  const raised = (kinds) => build(class extends DeliveryIssuer { ceilingFor(kind) { return kinds.includes(kind) ? 'M3' : super.ceilingFor(kind) } })
  await refuses(raised(['issuer_operation', 'evidence', 'document']), above, 'every other kind raised')
  for (const [i, why] of [[raised(['action']), 'only the action raised'], [build(SimulatedDeliveryIssuer), 'the simulation']]) { await observes(i, known, why); assert.equal(notes(i), 2, 'control: both production reads were noted'); await refuses(i, unknown, why) }
})

test('no broker is built for a role above the ceiling, before the client or the approvals are looked at; the publisher still needs its verifier', () => {
  const nothing = new Proxy({}, { get: (_, k) => { throw new Error(`read: ${String(k)}`) } }); const code = (c) => (e) => { assert.deepEqual([e.code, e.certain], [c, true]); return true }
  for (const role of ['merge', 'production_release', 'production_recovery', 'no_such_role', undefined, null, '__proto__']) assert.throws(() => createBrokerHandlers({ role, client: nothing, approvals: nothing }), code(ABOVE), String(role))
  assert.throws(() => createBrokerHandlers({ role: 'publisher', client: nothing }), code('BROKER.NO_APPROVAL_VERIFIER')); assert.ok(brokerHandlersOfAnyMilestone({ role: 'production_release', client: { repository: 'a/b' } }).releaser, 'control: only the ceiling refused it')
})

test('only the simulation and the tests name another ceiling for the issuer or build a broker without the question', () => {
  const rel = (f) => path.relative(V3, f).split(path.sep).join('/'); const code = (f) => readFileSync(path.join(V3, f), 'utf8').replace(/^\s*(\/\/|\/?\*).*$/gm, '')
  const files = readdirSync(V3, { recursive: true, withFileTypes: true }).filter((e) => e.isFile() && e.name.endsWith('.mjs')).map((e) => rel(path.join(e.parentPath, e.name))).filter((f) => !/^(tests|node_modules|ops\/sim)\//.test(f)); assert.ok(files.length > 150)
  const users = (re) => files.filter((f) => re.test(code(f))).sort()
  assert.deepEqual(users(/\bceilingFor\b/), ['orchestrator/issuer/delivery-issuer.mjs', 'orchestrator/sim/sim-issuer.mjs']); assert.deepEqual(users(/\bextends DeliveryIssuer\b/), ['orchestrator/sim/sim-issuer.mjs']); assert.deepEqual(users(/sim-issuer\.mjs|SimulatedDeliveryIssuer/), ['orchestrator/sim/delivery-harness.mjs', 'orchestrator/sim/sim-issuer.mjs'])
  assert.deepEqual(users(/\bnew DeliveryIssuer\(/), ['orchestrator/issuer/independent-issuer.mjs'], 'one production builder'); assert.deepEqual(users(/\bbrokerHandlersOfAnyMilestone\b/), ['transports/github/broker-handlers.mjs'])
})

test('no other program mints an App installation token: the request, the App JWT and the provider belong to app-token.mjs, and the only caller builds the reader\'s provider (doc 94 D6)', () => {
  const rel = (f) => path.relative(V3, f).split(path.sep).join('/'); const code = (f) => readFileSync(path.join(V3, f), 'utf8').replace(/^\s*(\/\/|\/?\*).*$/gm, '')
  const files = readdirSync(V3, { recursive: true, withFileTypes: true }).filter((e) => e.isFile() && e.name.endsWith('.mjs')).map((e) => rel(path.join(e.parentPath, e.name))).filter((f) => !/^(tests|node_modules|ops\/sim)\//.test(f)); assert.ok(files.length > 150)
  const users = (re) => files.filter((f) => re.test(code(f))).sort()
  assert.deepEqual(users(/access_tokens/), ['transports/github/app-token.mjs']); assert.deepEqual(users(/\bappJwt\b/), ['transports/github/app-token.mjs'])
  assert.deepEqual(users(/\bcreateInstallationTokenProvider\(/), ['transports/github/app-token.mjs', 'transports/reader/reader-assembly.mjs'], 'the definition and ONE caller')
  assert.deepEqual(users(/\bcreateInstallationTokenProvider\(\{ role: 'delivery_verifier'/), ['transports/reader/reader-assembly.mjs'], 'the caller names a role within the ceiling')
})

test('the end of a test job: closed, out of time or stopped by the signal; the last two end the job, and no listener is left behind', async () => {
  const world = () => { const ch = new EventEmitter(); ch.kills = 0; ch.kill = () => { ch.kills += 1 }; const ac = new AbortController(); return { ch, ac, left: () => getEventListeners(ac.signal, 'abort').length } }
  const a = world(); const pa = channelEnd(a.ch, { timeoutMs: 10_000, signal: a.ac.signal }); assert.equal(a.left(), 1); a.ch.emit('close', 0, null); assert.deepEqual([await pa, a.ch.kills, a.left()], ['closed', 0, 0])
  const b = world(); assert.deepEqual([await channelEnd(b.ch, { timeoutMs: 20, signal: b.ac.signal }), b.ch.kills, b.left()], ['timeout', 1, 0])
  const c = world(); const pc = channelEnd(c.ch, { timeoutMs: 10_000, signal: c.ac.signal }); c.ac.abort(); assert.deepEqual([await pc, c.ch.kills], ['aborted', 1], 'at once, without waiting for the channel')
  const d = world(); d.ac.abort(); assert.deepEqual([await channelEnd(d.ch, { timeoutMs: 10_000, signal: d.ac.signal }), d.ch.kills], ['aborted', 1], 'fired before the wait began')
  const e = world(); const pe = channelEnd(e.ch, { timeoutMs: 10_000 }); e.ch.emit('close', 0, null); assert.equal(await pe, 'closed', 'a caller without a signal')
  // the real backend cannot run here (it needs the installed helpers and a VM): its source must hand the signal on and refuse a call that was stopped before the job exists
  const src = readFileSync(path.join(V3, 'transports/supervisor/vm-backend.mjs'), 'utf8'); const run = src.slice(src.indexOf('async runInJob(')); const body = run.slice(0, run.indexOf('\n    },'))
  assert.match(body, /channelEnd\(ch, \{ timeoutMs: timeoutMs \+ 20_000, signal \}\)/); assert.match(body, /aborted: end === 'aborted', timed_out: end === 'timeout'/); assert.ok(body.indexOf("if (signal?.aborted) return { ok: false, code: 'TESTS.ABORTED' }") > 0 && body.indexOf('TESTS.ABORTED') < body.indexOf('inJob({'))
})

test('a stopped test run is no result: the unit ends on the signal, its end is proven, nothing is passed or failed, and the tests are free again', async (t) => {
  const f = inertWorker(); t.after(() => f.close()); const node = (code) => ({ argv: [process.execPath, '-e', code], cwd: '.', timeout_ms: 60_000 }); const long = 'setTimeout(() => {}, 40_000)'
  const h = createSupervisorHandlers({ authority: f.authority, backend: f.backend, testPlan: { units: { quick: node('0'), long: node(long) } }, custody: f.custody() }); const w = h.worker_supervisor
  const ctx = () => { const ac = new AbortController(); return { ac, x: { signal: ac.signal, generation: 1 } } }; const free = async () => (await w.worker_tests.verify_tests_stopped({}, ctx().x)).body.verified
  await w.worker_lifecycle.ensure_worker({ task_id: 't1' }, ctx().x); await w.worker_git.prepare_worktree({ task_id: 't1', snapshot_ref: null, readonly: false }, ctx().x)
  const jobs = []; const run = f.backend.runInJob; let started = null; f.backend.runInJob = async (o) => { jobs.push(o.jobId); started?.(jobs.length); return run(o) }
  const aborted = (certain, code = 'TESTS.ABORTED') => (e) => { assert.deepEqual([e.code, e.certain === true], [code, certain]); return true }
  // while a unit runs
  const a = ctx(); started = () => setTimeout(() => a.ac.abort(), 300); const t0 = Date.now(); await assert.rejects(w.worker_tests.run_test_unit({ task_id: 't1', unit: 'long' }, a.x), aborted(false)); assert.ok(Date.now() - t0 < 20_000, 'not at its own timeout'); assert.equal(await free(), true, 'its end was proven')
  // before it starts: certain, no job
  started = null; const b = ctx(); b.ac.abort(); await assert.rejects(w.worker_tests.run_test_unit({ task_id: 't1', unit: 'quick' }, b.x), aborted(true, 'SUPERVISOR.OPERATION_ABORTED')); await assert.rejects(w.worker_tests.run_tests({ task_id: 't1' }, b.x), aborted(true, 'SUPERVISOR.OPERATION_ABORTED'), 'nothing ran')
  // a whole run, stopped while the first unit proves its end: that unit is no result either, and the second never starts
  const c = ctx(); jobs.length = 0; const real = f.backend.guestProcesses; f.backend.guestProcesses = async () => { if (jobs.length) c.ac.abort(); return real() }
  await assert.rejects(w.worker_tests.run_tests({ task_id: 't1' }, c.x), aborted(false)); f.backend.guestProcesses = real; assert.equal(jobs.length, 1, 'the second unit was not started'); assert.equal(await free(), true)
  // and an undisturbed unit still answers
  const u = (await w.worker_tests.run_test_unit({ task_id: 't1', unit: 'quick' }, ctx().x)).body; assert.deepEqual([u.status, u.timed_out, u.reaper.job_verified], [0, false, true])
})
