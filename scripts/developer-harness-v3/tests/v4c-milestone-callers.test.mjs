// Milestone 1 package 1 (doc 94 D3, D5, D6 and §7 tests 2, 3, 8, 9): the controller side asks the milestone rule everywhere — ports, assembly, launcher and displays. Synthetic registers, sources and transports only; the
// cases that need an all-closed REAL register run on a disposable copy (tests/v3e-transport-infrastructure.test.mjs). Nothing here activates anything.
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { GATES, gateSatisfied } from '../orchestrator/activation-gates.mjs'
import { ACTIVATION_SOURCE_BRAND, ACTIVATION_STORE_BRAND, INSTALLED_ACTIVATION_BRAND } from '../orchestrator/effects/brands.mjs'
import { BrokerFence } from '../orchestrator/exclusion/generation.mjs'
import { GenerationIssuer } from '../orchestrator/issuer/generation-issuer.mjs'
import { createActivationSource, isActivationSourceFor, isInstalledActivationSource } from '../orchestrator/live/activation-record.mjs'
import { LIVE_PORTS } from '../orchestrator/live/adapter-ports.mjs'
import { assembleLive, composeAssembly } from '../orchestrator/live/live-assembly.mjs'
import { composeLive } from '../orchestrator/live/live-launcher.mjs'
import { liveAuthorityFromPolicy } from '../orchestrator/live/policy-authority.mjs'
import { START_MILESTONE, activationLabel, milestoneState, refusalsOf } from '../orchestrator/milestone-state.mjs'
import * as M from '../orchestrator/milestones.mjs'
import { layout, P } from '../ops/dashboard/pages.mjs'
import { formatMinimalNotice, formatNotification } from '../ops/notify/format.mjs'
import { createProjection } from '../ops/projection/index.mjs'
import { activationOf } from '../ops/projection/system.mjs'
import { render } from '../ops/telegram/render.mjs'
import { bareNotify } from './d38-helpers.mjs'
import { RegisterBoundPortRuntime, testActivation } from './support/inert-live-assembly.mjs'
import { makeSignedPolicy } from './support/signed-policy.mjs'
import { createEffectGate, gatedCall } from '../orchestrator/effects/effect-gate.mjs'
import { assembleTrusted } from '../orchestrator/live/adapter-ports.mjs'
import { ACTIVATION_ENDED } from '../orchestrator/suspension.mjs'
import { gateParts } from './support/effect-gate-parts.mjs'

const closed = GATES.map((g) => ({ ...g, status: 'closed' }))
const withStatus = (status, ...ids) => closed.map((g) => (ids.includes(g.id) ? { ...g, status } : g))
const iss = new GenerationIssuer(); const generation = iss.issue({ ledgerIdentity: 'led-4c', holder: 'h' })
const reads = Object.entries(LIVE_PORTS).flatMap(([id, p]) => Object.entries(p.ops).map(([op, o]) => ({ id, op, effect: o.effect, role: p.role })))
/** The refusal code of the checks alone (no transport is touched): the write checks behind the activation answer NO_CONTAINMENT here, which proves that the activation let the call through. */
const answer = ({ id, op, role }, o = {}) => { const r = new RegisterBoundPortRuntime(id, { transport: async () => ({ status: 200 }), gates: closed, ceiling: 'M1', fence: new BrokerFence(null, { authority: iss.authority, ledgerIdentity: 'led-4c' }), ...o }).precheck(op, {}, { credential: { scope: role }, generation }); return r.ok ? 'OK' : r.code }
const passed = (x) => (x.effect === 'read' ? 'OK' : 'ADAPTER.NO_CONTAINMENT')

test('under the real ceiling exactly the M1 operations pass the activation check, even with every gate closed and records for all milestones', () => {
  assert.equal(M.MILESTONE_CEILING, 'M1'); let above = 0
  for (const x of reads) { const m1 = M.classOf('port', x.id, x.op) === 'M1'; if (!m1) above += 1; assert.equal(answer(x), m1 ? passed(x) : 'ADAPTER.INACTIVE', `${x.id}.${x.op}`) }
  assert.equal(above, 7, 'merger 1, release_range.read_commits 1, releaser 1, recovery 1, production_reader 3')
  for (const x of reads) { const cls = M.classOf('port', x.id, x.op); for (const have of ['M1', 'M2']) { const upTo = M.milestonesUpTo(have); assert.equal(answer(x, { ceiling: 'M3', activation: testActivation(upTo) }), upTo.includes(cls) ? passed(x) : 'ADAPTER.INACTIVE', `${x.id}.${x.op} with records up to ${have}`) } }
})

test('a port asks its source again on every call: no source, a look-alike, an ended record and a returned one', () => {
  const x = { id: 'ci_observer', op: 'read_checks', role: 'delivery_verifier' }; const look = { current: () => ({ milestone: 'M1', effect: 'activate', gates: [] }) }
  for (const bad of [null, look, true, 'M1', {}]) assert.equal(answer(x, { activation: bad }), 'ADAPTER.INACTIVE', String(bad))
  let on = true; const live = { current: (m) => (on && m === 'M1' ? { milestone: 'M1', effect: 'activate', gates: [] } : null) }; ACTIVATION_SOURCE_BRAND.add(live)
  const rt = new RegisterBoundPortRuntime(x.id, { transport: async () => ({ status: 200 }), gates: closed, ceiling: 'M1', activation: live }); const ask = () => rt.precheck(x.op, {}, { credential: { scope: x.role } }).ok
  assert.equal(ask(), true); on = false; assert.equal(ask(), false, 'the same port object, the record is gone'); on = true; assert.equal(ask(), true)
})

test('an awaiting gate counts for a port only while the current record names it', () => {
  const x = { id: 'ci_observer', op: 'read_checks', role: 'delivery_verifier' }; const gates = withStatus('awaiting_acceptance', 'G-REMOTE-READER')
  const naming = (ids) => { const s = { current: (m) => (m === 'M1' ? { milestone: 'M1', effect: 'activate', gates: ids.map((gate) => ({ gate })) } : null) }; ACTIVATION_SOURCE_BRAND.add(s); return s }
  assert.equal(answer(x, { gates, activation: naming(['G-REMOTE-READER']) }), 'OK'); assert.equal(answer(x, { gates, activation: naming([]) }), 'ADAPTER.INACTIVE'); assert.equal(answer(x, { gates, activation: naming(['G-ISSUER-KEYS']) }), 'ADAPTER.INACTIVE')
})

test('restore_backup waits for the freshness witness of its own while create and verify do not; release and recovery need both authority gates', () => {
  const op = (name) => ({ id: 'backup_restore', op: name, role: 'controller' })
  for (const status of ['open', 'prepared', 'awaiting_acceptance']) { const gates = withStatus(status, 'G-LEDGER-FRESHNESS-WITNESS')
    assert.equal(answer(op('restore_backup'), { gates }), 'ADAPTER.INACTIVE', status); assert.equal(answer(op('create_backup'), { gates }), 'ADAPTER.NO_CONTAINMENT', status); assert.equal(answer(op('verify_backup'), { gates }), 'OK', status) }
  assert.equal(answer(op('restore_backup')), 'ADAPTER.NO_CONTAINMENT', 'with the witness gate closed'); assert.ok(LIVE_PORTS.backup_restore.gates.includes('G-CONTROLLER-EXCLUSION'))
  for (const id of ['releaser', 'recovery']) for (const g of ['G-MERGE-RELEASE-AUTHORITY', 'G-RELEASE-RECOVERY-AUTHORITY']) assert.ok(LIVE_PORTS[id].gates.includes(g), `${id} ${g}`)
  const real = new Set(GATES.map((g) => g.id)); for (const [id, p] of Object.entries(LIVE_PORTS)) for (const [name, o] of Object.entries(p.ops)) for (const g of o.gates ?? []) assert.ok(real.has(g), `${id}.${name}: ${g}`)
})

test('refusal codes: empty only for an active state, never empty for anything else', () => {
  assert.equal(START_MILESTONE, 'M1'); const all = testActivation(); assert.deepEqual(refusalsOf(milestoneState('M1', all, closed)), [])
  assert.deepEqual(refusalsOf(milestoneState('M1')), ['ACTIVATION.GATES_OPEN:17', 'MILESTONE.NO_CURRENT_RECORD:M1']); assert.deepEqual(refusalsOf(milestoneState('M1', all)), ['ACTIVATION.GATES_OPEN:17'])
  assert.deepEqual(refusalsOf(milestoneState('M1', null, closed)), ['MILESTONE.NO_CURRENT_RECORD:M1']); assert.deepEqual(refusalsOf(milestoneState('M2', all, closed)), ['MILESTONE.ABOVE_CEILING'])
  for (const bad of [undefined, null, {}, { active: 'true' }, { active: 1, open: [], problems: [] }, { active: false, open: [], problems: [] }]) assert.deepEqual(refusalsOf(bad), ['ACTIVATION.NOT_ACTIVE'], JSON.stringify(bad))
})

test('the assembly hands ONE source to every port and to the decision, and the real one accepts only an installed source of exactly its policy', () => {
  const seen = []; const asked = []; const src = testActivation(['M1'])
  const env = { makePort: (id, o) => { seen.push([id, o.activation]); return { kind: 'live' } }, transportProblems: () => [], ledgerProblem: () => null, assemblyEnv: { milestone: (a) => { asked.push(a); return milestoneState('M1', a) }, exclusion: () => ({ ok: true }), runtime: () => ({ ok: true, problems: [] }), effectGate: () => ({ ok: true }) } }
  const c = composeAssembly({ mode: 'live', activation: src }, env); assert.equal(c.ok, false); assert.ok(c.problems.includes('ACTIVATION.GATES_OPEN:17')); assert.ok(!c.problems.some((p) => p.startsWith('MILESTONE.') || p.startsWith('ASSEMBLY.UNKNOWN_OPTION')), c.problems.join())
  assert.deepEqual(seen.map(([id]) => id), Object.keys(LIVE_PORTS)); assert.ok(seen.every(([, a]) => a === src)); assert.deepEqual(asked, [src])
  const code = 'ASSEMBLY.ACTIVATION_NOT_POLICY_BOUND'; const world = () => { const s = makeSignedPolicy(); assert.ok(s.policy, s.problems?.join()); return { ...s, authority: liveAuthorityFromPolicy(s.policy).authority } }
  const A = world(); const B = world(); const store = { read: () => ({ ok: false, code: 'ACTIVATION.NO_RECORD' }), accept: () => ({ ok: true }) }; ACTIVATION_STORE_BRAND.add(store)
  const made = createActivationSource({ policy: A.policy, authority: A.authority, trustRoot: A.trustRoot, store }); assert.equal(made.ok, true, made.code)
  const live = (extra, w = A) => assembleLive({ mode: 'live', ledgerFile: path.resolve('C:/dh3/ledger.sqlite'), policy: w.policy, ...extra }).problems
  assert.equal(isInstalledActivationSource(made.source), false, 'a source under a test root'); assert.ok(live({ activation: made.source }).includes(code)); for (const bad of [null, {}, src, 'M1']) assert.ok(live({ activation: bad }).includes(code), String(bad))
  const none = live({}); assert.ok(!none.includes(code)); assert.ok(none.includes('MILESTONE.NO_CURRENT_RECORD:M1'), 'an absent source is refused by the decision')
  INSTALLED_ACTIVATION_BRAND.add(made.source) // stands in for an installed root (this process only)
  assert.equal(isActivationSourceFor(made.source, A.authority), true); assert.ok(!live({ activation: made.source }).includes(code)); assert.ok(live({ activation: made.source }, B).includes(code), 'a source of another signed policy')
  const viaLauncher = composeLive({ mode: 'live', ledgerFile: path.resolve('C:/dh3/ledger.sqlite'), policy: B.policy, activation: made.source }).problems
  assert.ok(viaLauncher.includes(code), 'the launcher passes the source on'); assert.ok(!viaLauncher.includes('LIVE.UNKNOWN_OPTION:activation')); assert.ok(!composeLive({ mode: 'live', activation: src }).problems.includes('MILESTONE.NO_CURRENT_RECORD:M1'), 'the launcher asks the given source')
})

test('effect gate: without a simulation it needs a real activation source, and with today\'s register it sends nothing, whatever records exist', async () => {
  const { containment, sealGate, exclusion, engage, asked } = gateParts(); const all = testActivation(); const make = (o) => createEffectGate({ containment, sealGate, exclusion, ...o })
  for (const bad of [undefined, null, 'M1', true, {}, { current: (m) => ({ milestone: m, effect: 'activate', gates: [] }) }]) {
    const g = make({ activation: bad }); assert.deepEqual(g.problems, ['EFFECT_GATE.ACTIVATION_NOT_CONFIGURED']); assert.deepEqual([(await g.ensure()).code, g.admit('publish_candidate_branch').code], Array(2).fill('EFFECT_GATE.ACTIVATION_NOT_CONFIGURED'))
  }
  assert.deepEqual([make({ simulated: true, activation: all }).activation, make({ simulated: true }).problems], [null, []], 'a simulated gate asks no source and names none')
  const g = make({ activation: all }); assert.deepEqual([g.problems, g.activation === all, g.simulated], [[], true, false])
  assert.deepEqual([await g.ensure(), g.admit('publish_candidate_branch'), g.admit('merge_pull_request'), g.admit('production_release'), g.admit('promote_policy')].map((x) => x.code), [ACTIVATION_ENDED, ACTIVATION_ENDED, ...Array(3).fill('MILESTONE.ABOVE_CEILING')])
  for (const unknown of [undefined, null, '', 'force_push', '__proto__', 'constructor', 7, {}]) assert.equal(g.admit(unknown).code, 'EFFECT_GATE.ACTION_UNKNOWN', String(unknown))
  assert.equal(asked(), 0, 'the reader is not asked for the restore seal while nothing is active')
  const broken = { current: () => { throw new Error('x') } }; ACTIVATION_SOURCE_BRAND.add(broken); assert.equal(make({ activation: broken }).admit('publish_candidate_branch').code, ACTIVATION_ENDED, 'a source that cannot answer has ended')
  let ran = 0; assert.throws(() => gatedCall(g, 'publish_candidate_branch', () => { ran += 1 }), (e) => e.notSent === true && e.code === ACTIVATION_ENDED); assert.equal(ran, 0)
  engage(); assert.deepEqual([(await g.ensure()).code, g.admit('publish_candidate_branch').code], ['CONTAINMENT.ENGAGED', 'CONTAINMENT.ENGAGED'], 'the emergency switch is named first')
})

test('effect gate: the assembly accepts it only with the SAME activation source as its own', () => {
  const { containment, sealGate, exclusion } = gateParts(); const a = testActivation(); const b = testActivation(); const other = 'ASSEMBLY.EFFECT_GATE_OTHER_ACTIVATION'; const untrusted = 'ASSEMBLY.EFFECT_GATE_NOT_TRUSTED'
  const real = createEffectGate({ containment, sealGate, exclusion, activation: a }); const sim = createEffectGate({ containment, sealGate, exclusion, simulated: true, activation: a })
  const codes = (r) => r.problems.filter((p) => p.startsWith('ASSEMBLY.EFFECT_GATE')); const live = (o) => assembleLive({ mode: 'live', ledgerFile: path.resolve('C:/dh3/ledger.sqlite'), policy: makeSignedPolicy().policy, ...o })
  for (const ask of [live, assembleTrusted]) {
    assert.deepEqual(codes(ask({ effectGate: real, activation: a })), []); assert.deepEqual(codes(ask({ effectGate: real, activation: b })), [other]); assert.deepEqual(codes(ask({ effectGate: real })), [other])
    for (const bad of [sim, { ...real }, null, createEffectGate({ containment, sealGate, exclusion })]) assert.deepEqual(codes(ask({ effectGate: bad, activation: a })), [untrusted])
  }
})

test('displays: nothing is active today, whatever source a viewer brings, and every milestone says why', () => {
  for (const source of [undefined, null, testActivation(), {}]) { const a = activationOf(source); assert.deepEqual([a.mode, a.v3_active, a.live_execution_allowed], ['SIMULATED', false, false]); assert.match(a.banner, /SIMULATED and INACTIVE/); assert.deepEqual(Object.keys(a.milestones), ['M1', 'M2', 'M3']) }
  assert.deepEqual(activationOf().milestones.M1, { active: false, reasons: ['ACTIVATION.GATES_OPEN:17', 'MILESTONE.NO_CURRENT_RECORD:M1'] }); assert.deepEqual(activationOf(testActivation()).milestones.M2, { active: false, reasons: ['MILESTONE.ABOVE_CEILING'] })
  assert.deepEqual(activationOf().open_gate_ids, GATES.filter((g) => !gateSatisfied(g)).map((g) => g.id))
})

const INACTIVE = 'SIMULATED · Developer Harness V3 is INACTIVE'
test('displays: every view, page, chat answer and notice carries the decided line; a page without a view claims nothing; no display file keeps a fixed claim', async () => {
  for (const source of [undefined, null, {}, 'M1', testActivation()]) assert.equal(activationLabel(source), INACTIVE)
  const b = bareNotify()
  try {
    const p = createProjection({ ledger: b.L, clock: b.clock.now }); const views = Object.keys(p).filter((k) => typeof p[k] === 'function'); assert.equal(views.length, 16, 'a new view must be looked at here')
    for (const k of views) assert.deepEqual(p[k]('no-such-task').activation, activationOf(), k)
    for (const [k, view] of Object.entries({ status: 'overview', tasks: 'tasks', progress: 'progress', ci: 'ci', releases: 'releases', resources: 'governors', subscription: 'governors', context: 'context', blockers: 'blockers', recovery: 'recovery', notices: 'notices', health: 'health' })) assert.ok(render[k](p[view]()).split('\n')[1].startsWith(`[${INACTIVE} · snapshot seq `), k)
    assert.match(render.status(p.overview()), /26 open, 5 prepared, 15 closed, 1 risk-accepted, 0 awaiting acceptance \(V3 NOT active\)/); assert.match(render.status(p.overview()), /trust controls: degraded \(simulated self-reports, none independently verified\)/)
    const h = p.health(); assert.equal(h.controller.value.mode, 'simulated'); const page = layout({ title: 'Health', body: P.health(h), view: h }); assert.ok(page.includes(`<div class="banner">${INACTIVE} · `)); assert.match(page, /Trust controls \(simulated self-reports, none independently verified\)/); assert.match(page, /risk-accepted 1 \/ awaiting acceptance 0/)
    const login = layout({ title: 'Log in', body: P.login() }); assert.match(login, /<div class="banner">Developer Harness V3 · log in to see what is active · /); assert.doesNotMatch(login, /INACTIVE|SIMULATED|LIVE/)
    b.emit('completion', { outcome: 'done' }); b.clock.advance(1000); await b.worker.tick(); assert.equal(b.tg.state.delivered.length, 1); assert.equal(b.tg.state.delivered[0].text.split('\n')[1], `[${INACTIVE}]`)
  } finally { b.close() }
  const row = { outbox_id: 1, kind: 'completion', task_id: null, payload: {} }; for (const text of [formatNotification({ row, cls: { label: 'l' } }), formatMinimalNotice({ row })]) assert.equal(text.split('\n')[1], `[${INACTIVE}]`)
  const ops = fileURLToPath(new URL('../ops/', import.meta.url)); const files = ['telegram', 'dashboard', 'notify', 'projection'].flatMap((d) => readdirSync(path.join(ops, d)).filter((f) => f.endsWith('.mjs')).map((f) => `${d}/${f}`)); assert.ok(files.length > 14)
  const claims = files.filter((f) => /V3 is (in)?active|V3 inactive|\[SIMULATED|SIMULATED ·|G-[A-Z-]+ (open|prepared|closed)/i.test(readFileSync(path.join(ops, f), 'utf8').replace(/^\s*(\/\/|\*|\/\*).*$/gm, ''))); assert.deepEqual(claims, [], 'the words come from activationLabel / activationOf')
})
