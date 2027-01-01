// Milestone 1 package 1 (doc 94 D3, D5, D6 and §7 tests 2, 3, 8, 9): the controller side asks the milestone rule everywhere — ports, assembly, launcher and displays. Synthetic registers, sources and transports only; the
// cases that need an all-closed REAL register run on a disposable copy (tests/v3e-transport-infrastructure.test.mjs). Nothing here activates anything.
import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { GATES, gateSatisfied } from '../orchestrator/activation-gates.mjs'
import { ACTIVATION_SOURCE_BRAND, ACTIVATION_STORE_BRAND, INSTALLED_ACTIVATION_BRAND } from '../orchestrator/effects/brands.mjs'
import { BrokerFence } from '../orchestrator/exclusion/generation.mjs'
import { GenerationIssuer } from '../orchestrator/issuer/generation-issuer.mjs'
import { createActivationSource, isActivationSourceFor, isInstalledActivationSource } from '../orchestrator/live/activation-record.mjs'
import { LIVE_PORTS } from '../orchestrator/live/adapter-ports.mjs'
import { ASSEMBLY_ROLES, assembleLive, composeAssembly } from '../orchestrator/live/live-assembly.mjs'
import { composeLive } from '../orchestrator/live/live-launcher.mjs'
import { PORT_ROLES, liveAuthorityFromPolicy } from '../orchestrator/live/policy-authority.mjs'
import { START_MILESTONE, activationLabel, milestoneState, refusalsOf } from '../orchestrator/milestone-state.mjs'
import * as M from '../orchestrator/milestones.mjs'
import { layout, P } from '../ops/dashboard/pages.mjs'
import { formatMinimalNotice, formatNotification } from '../ops/notify/format.mjs'
import { createProjection } from '../ops/projection/index.mjs'
import { activationOf } from '../ops/projection/system.mjs'
import { render } from '../ops/telegram/render.mjs'
import { bareNotify } from './d38-helpers.mjs'
import { RegisterBoundPortRuntime, createInertTestEnv, testActivation } from './support/inert-live-assembly.mjs'
import { M1_ACCOUNTS, SYNTH_ACCOUNTS, makeSignedPolicy, sid } from './support/signed-policy.mjs'
import { createEffectGate, gatedCall, isPreTransportRefusal } from '../orchestrator/effects/effect-gate.mjs'
import { assembleTrusted, createLivePort, evaluateAssembly } from '../orchestrator/live/adapter-ports.mjs'
import { CredentialCustody } from '../orchestrator/live/custody.mjs'
import { ROUTES, createEffectTransport } from '../orchestrator/live/effect-transport.mjs'
import { SHARED_TRANSPORT_MODULES, reviewedTransportProblems } from '../orchestrator/live/reviewed-transports.mjs'
import { accountEndpoint } from '../transports/ipc-client.mjs'
import { PORT_TRANSPORT_TABLE } from '../transports/port-table.mjs'
import { V3_ROOT, mintReviewedTransports } from '../transports/registry.mjs'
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
  const env = { makePort: (id, o) => { seen.push([id, o.activation]); return { kind: 'live' } }, transportProblems: () => [], ledgerProblem: () => null, assemblyEnv: { ports: M.portsWithinCeiling(), milestone: (a) => { asked.push(a); return milestoneState('M1', a) }, exclusion: () => ({ ok: true }), runtime: () => ({ ok: true, problems: [] }), effectGate: () => ({ ok: true }) } }
  const c = composeAssembly({ mode: 'live', activation: src }, env); assert.equal(c.ok, false); assert.ok(c.problems.includes('ACTIVATION.GATES_OPEN:17')); assert.ok(!c.problems.some((p) => p.startsWith('MILESTONE.') || p.startsWith('ASSEMBLY.UNKNOWN_OPTION')), c.problems.join())
  assert.deepEqual(seen.map(([id]) => id), M.portsWithinCeiling()); assert.ok(seen.every(([, a]) => a === src)); assert.deepEqual(asked, [src])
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
  const broken = { current: () => { throw new Error('x') } }; ACTIVATION_SOURCE_BRAND.add(broken); let brokenAnswer; assert.doesNotThrow(() => { brokenAnswer = make({ activation: broken }).admit('publish_candidate_branch') }, 'a source that throws is a refusal, never an escaping error'); assert.equal(brokenAnswer.code, ACTIVATION_ENDED, 'a source that cannot answer has ended')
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

// ---- step 5e (doc 94 D6): which ports, accounts and modules an assembly handles at all
const WITHIN = M.portsWithinCeiling(); const ALL = Object.keys(LIVE_PORTS); const ABOVE = ['merger', 'releaser', 'recovery', 'production_reader']; const M1_ROLES = ['worker_supervisor', 'review_supervisor', 'notifier', 'delivery_verifier', 'publisher', 'controller']
const portSet = (ids) => Object.fromEntries(ids.map((id) => [id, { kind: 'live' }]))
/** An assembly environment that accepts everything, so that only the port list decides. */
const openEnv = (ports) => ({ ports, milestone: () => ({ active: true, open: [], problems: [] }), exclusion: () => ({ ok: true }), runtime: () => ({ ok: true, problems: [] }), effectGate: () => ({ ok: true }) })
const BAD_LISTS = { missing: undefined, null: null, 'a text': 'publisher', 'an object': portSet(WITHIN), empty: [], hole: new Array(1), repeated: [...WITHIN, 'publisher'], unknown: [...WITHIN, 'admin'], inherited: [...WITHIN, 'toString'], nested: [['publisher']] }

test('the assembly decision handles exactly the ports of its environment, and each fault is refused alone', () => {
  assert.deepEqual([WITHIN.length, ALL.filter((id) => !WITHIN.includes(id))], [14, ABOVE])
  for (const list of [WITHIN, ALL, ['publisher']]) assert.deepEqual(evaluateAssembly({ ports: portSet(list) }, openEnv(list)), { ok: true, problems: [], plan: list })
  const own = [...WITHIN]; const { plan } = evaluateAssembly({ ports: portSet(own) }, openEnv(own)); assert.deepEqual([Object.isFrozen(plan), Object.isFrozen(own)], [true, false], 'a frozen copy, not the list itself')
  for (const [name, list] of Object.entries(BAD_LISTS)) { const env = openEnv(list)
    for (const ports of [{}, portSet(WITHIN), portSet(ALL)]) assert.deepEqual(evaluateAssembly({ ports }, env), { ok: false, problems: ['ASSEMBLY.PORT_LIST_UNCHECKED'] }, name)
    assert.deepEqual(evaluateAssembly({ ports: { admin: { kind: 'live' }, merger: { simulated: true } } }, env).problems, ['ASSEMBLY.PORT_LIST_UNCHECKED', 'ASSEMBLY.UNKNOWN_PORT:admin', 'ASSEMBLY.SIMULATED_PORT:merger'], 'the other faults are still named') }
  const ask = (ports) => evaluateAssembly({ ports }, openEnv(WITHIN)).problems; const full = portSet(WITHIN)
  for (const id of ABOVE) for (const port of [{ kind: 'live' }, { simulated: true }, undefined]) assert.deepEqual(ask({ ...full, [id]: port }), ['ASSEMBLY.PORT_ABOVE_CEILING:' + id])
  for (const id of WITHIN) { const { [id]: _gone, ...rest } = full; assert.deepEqual(ask(rest), ['ASSEMBLY.PORT_MISSING:' + id]) }
  assert.deepEqual(ask({ ...full, admin: { kind: 'live' } }), ['ASSEMBLY.UNKNOWN_PORT:admin']); assert.deepEqual(ask({ ...full, publisher: null }), ['ASSEMBLY.SIMULATED_PORT:publisher'])
  assert.deepEqual(assembleTrusted({}).problems.filter((p) => p.startsWith('ASSEMBLY.PORT_')), WITHIN.map((id) => 'ASSEMBLY.PORT_MISSING:' + id), 'the real environment')
  assert.deepEqual(assembleTrusted({ ports: portSet(ABOVE) }).problems.filter((p) => ABOVE.some((id) => p.endsWith(':' + id))), ABOVE.map((id) => 'ASSEMBLY.PORT_ABOVE_CEILING:' + id))
})

test('the factory mints no port above the ceiling; an unknown name still fails at its first call', async () => {
  for (const id of ABOVE) assert.throws(() => createLivePort(id), (e) => e.code === 'MILESTONE.ABOVE_CEILING', id)
  for (const id of WITHIN) assert.equal(createLivePort(id).port, LIVE_PORTS[id]); await assert.rejects(async () => createLivePort('admin').call('x', {}), /PORT\.UNKNOWN/)
})

test('the composition: ONE list decides what is minted, whose accounts are needed and what custody holds; without a list nothing is minted', () => {
  assert.deepEqual(ASSEMBLY_ROLES, M1_ROLES); const { provisioning: record, workerPin } = liveAuthorityFromPolicy(makeSignedPolicy().policy).authority
  const { merge, production_release: release, production_recovery: recovery, ...roles } = record.roles; assert.ok(merge && release && recovery); const narrow = { ...record, roles }; const nothing = () => null
  const compose = (ports, provisioning) => { const made = []; const env = { makePort: (id) => { made.push(id); return { kind: 'live', call: async () => ({ status: 200, body: {} }) } }, transportProblems: () => [], ledgerProblem: nothing, assemblyEnv: openEnv(ports) }
    return { made, r: composeAssembly({ mode: 'live', ledgerFile: ':memory:', provisioning, workerPin, services: { hostSampler: nothing, subscriptionStore: { load: nothing, save: nothing }, contextPack: nothing, clock: () => 0 } }, env) } }
  for (const [name, list] of Object.entries(BAD_LISTS)) { const c = compose(list, record); assert.deepEqual(c.r, { ok: false, problems: ['ASSEMBLY.ENVIRONMENT_INCOMPLETE'] }, name); assert.deepEqual(c.made, [], name) }
  for (const provisioning of [narrow, record]) { const c = compose(WITHIN, provisioning); assert.equal(c.r.ok, true, c.r.problems?.join()); const a = c.r.assembly
    assert.deepEqual([c.made, a.plan, a.custody.roles()], [WITHIN, WITHIN, M1_ROLES]); for (const role of ['merge', 'production_release', 'production_recovery']) assert.throws(() => a.credentialFor(role), /CUSTODY\.ROLE_NOT_PROVISIONED/, role) }
  const wide = compose(ALL, record); assert.equal(wide.r.ok, true, wide.r.problems?.join()); assert.deepEqual([wide.made, wide.r.assembly.plan, wide.r.assembly.custody.roles().length], [ALL, ALL, 9], 'a test list of all ports needs and holds the other three')
  let wideNarrow; assert.doesNotThrow(() => { wideNarrow = compose(ALL, narrow) }, 'accounts missing for the list are a refusal of the composition, never a throw')
  assert.deepEqual(wideNarrow.r.problems, ['merge', 'production_release', 'production_recovery'].map((role) => 'CUSTODY.ROLE_NOT_PROVISIONED:' + role))
  const s = makeSignedPolicy({ fixture: { accounts: narrow } }); assert.ok(s.policy, s.problems?.join()); assert.deepEqual(assembleLive({ mode: 'live', policy: s.policy }).problems.filter((p) => /^(CUSTODY|POLICY)\./.test(p)), [], 'the real assembly asks no account above the ceiling')
})

test('a transport for a port above the ceiling is refused by name as soon as its key is there, in the real check and in the test environment', () => {
  const testEnv = (ports) => createInertTestEnv({ register: closed, makePort: () => null, exclusionCheck: () => ({ ok: true }), ...(ports ? { ports } : {}) }); const f = async () => ({ status: 200 }); const over = (id) => 'LIVE.TRANSPORT_ABOVE_CEILING:' + id
  const unreviewed = WITHIN.map((id) => 'LIVE.TRANSPORT_NOT_REVIEWED:' + id); const missing = (ids) => ids.map((id) => 'LIVE.TRANSPORT_MISSING:' + id)
  for (const none of [undefined, null, {}]) { assert.deepEqual(reviewedTransportProblems(none), unreviewed); assert.deepEqual(testEnv(WITHIN).transportProblems(none), missing(WITHIN)); assert.deepEqual(testEnv().transportProblems(none), missing(ALL)) }
  for (const id of ABOVE) for (const value of [f, undefined, null]) { const t = { [id]: value }
    assert.deepEqual(reviewedTransportProblems(t), [...unreviewed, over(id)], String(value)); assert.deepEqual(testEnv(WITHIN).transportProblems(t), [...missing(WITHIN), over(id)], String(value)); assert.ok(assembleLive({ transports: t }).problems.includes(over(id)))
    assert.deepEqual(testEnv().transportProblems(t), missing(ALL.filter((x) => x !== id || value !== f)), 'a list that names the port asks for its transport') }
  for (const id of ABOVE) { const hidden = Object.defineProperty({}, id, { value: f, enumerable: false }); assert.deepEqual(reviewedTransportProblems(hidden), [...unreviewed, over(id)], 'a key that Object.keys does not show'); assert.deepEqual(testEnv(WITHIN).transportProblems(hidden), [...missing(WITHIN), over(id)]); assert.ok(assembleLive({ transports: hidden }).problems.includes(over(id))) }
  for (const [name, ports] of Object.entries(BAD_LISTS)) if (ports !== undefined) assert.throws(() => createInertTestEnv({ register: closed, makePort: () => null, exclusionCheck: () => null, ports }), /ASSEMBLY\.TEST_ENV_INCOMPLETE/, name)
})

test('the registry mints exactly the ports within the ceiling: it hashes the module of every port, but never loads one for a port above', async (t) => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'v4c-')); t.after(() => { rmSync(root, { recursive: true, force: true }); delete globalThis.__v4cLoaded }); mkdirSync(path.join(root, 'transports')); const loaded = globalThis.__v4cLoaded = []
  const sha = (f) => createHash('sha256').update(readFileSync(f)).digest('hex'); const build = "const make = () => async () => ({ status: 200, body: {} })\nexport { make as createPortTransport, make as createLedgerRecoveryTransport, make as createMaintenanceShutdownTransport }\n"
  const module = (id) => 'transports/' + (ABOVE.includes(id) ? id.replace('_', '-') : 'within') + '.mjs'; const file = (id) => path.join(root, module(id)); for (const id of ALL) writeFileSync(file(id), 'globalThis.__v4cLoaded.push(' + JSON.stringify(module(id)) + ')\n' + build)
  const { controller_sid, roles } = liveAuthorityFromPolicy(makeSignedPolicy().policy).authority.provisioning; const provisioning = { controller_sid, roles: Object.fromEntries(M1_ROLES.map((r) => [r, roles[r]])) }
  const pins = (edit = {}) => ({ ports: { ...Object.fromEntries(ALL.map((id) => [id, { module: module(id), sha256: sha(file(id)) }])), ...edit }, shared: Object.fromEntries(SHARED_TRANSPORT_MODULES.map((f) => [f, sha(path.join(V3_ROOT, f))])) })
  const mint = (transportPins, o = {}) => mintReviewedTransports({ transportPins, provisioning, peerVerifier: { verify: async () => ({ ok: true }) }, moduleRoot: root, endpointFor: (h) => accountEndpoint(h, { platform: 'win32' }), localDeps: { backup_restore: {}, maintenance_shutdown: {} }, ...o })
  const good = pins(); const r = await mint(good); assert.equal(r.ok, true, r.problems?.join()); assert.deepEqual(Object.keys(r.transports), WITHIN); assert.deepEqual(reviewedTransportProblems(r.transports), []); assert.deepEqual(loaded, ['transports/within.mjs'], 'the one module of the ports within was loaded, none of the four others')
  for (const id of ABOVE) { const bytes = readFileSync(file(id))
    assert.deepEqual(await mint(pins({ [id]: { module: module(id), sha256: 'f'.repeat(64) } })), { ok: false, problems: ['TRANSPORT.PIN_MISMATCH:' + id] }, 'a wrong hash above the ceiling refuses the whole set')
    writeFileSync(file(id), bytes + '\n'); assert.deepEqual(await mint(good), { ok: false, problems: ['TRANSPORT.PIN_MISMATCH:' + id] }, 'a changed module'); rmSync(file(id)); assert.deepEqual(await mint(good), { ok: false, problems: ['TRANSPORT.MODULE_MISSING:' + id] }); writeFileSync(file(id), bytes)
    const { [id]: _gone, ...ports } = good.ports; assert.ok((await mint({ ...good, ports })).problems.includes('TRANSPORT.PIN_MISSING:' + id)) }
  assert.deepEqual(loaded, ['transports/within.mjs']); assert.equal((await mint(good)).ok, true, 'control: the restored files mint again')
  const unreviewed = WITHIN.map((id) => 'LIVE.TRANSPORT_NOT_REVIEWED:' + id); assert.deepEqual((await mintReviewedTransports({})).problems, ['TRANSPORT.PINS_MISSING', ...unreviewed])
  for (const role of M1_ROLES.filter((x) => x !== 'controller')) { const { [role]: _gone, ...rest } = provisioning.roles; assert.deepEqual((await mint(good, { provisioning: { controller_sid, roles: rest } })).problems, ['CUSTODY.ROLE_NOT_PROVISIONED:' + role, ...unreviewed]) }
  assert.deepEqual(ABOVE.map((id) => PORT_TRANSPORT_TABLE[id].kind), Array(4).fill('ipc'), 'no port above the ceiling has local dependencies to ask for'); assert.deepEqual((await mint(good, { localDeps: {} })).problems, ['TRANSPORT.LOCAL_DEPS_MISSING:backup_restore', 'TRANSPORT.LOCAL_DEPS_MISSING:maintenance_shutdown', ...unreviewed])
})

/** A module of the repository with one text replaced, as a second module beside the real one: its imports are the real modules, so brands and signed policies are shared. */
const changedCopy = async (t, rel, from, to) => { const dir = mkdtempSync(path.join(os.tmpdir(), 'v4c-copy-')); t.after(() => rmSync(dir, { recursive: true, force: true })); const url = pathToFileURL(path.join(V3_ROOT, rel)); const src = readFileSync(url, 'utf8'); assert.equal(src.split(from).length, 2, from)
  const f = path.join(dir, 'copy.mjs'); writeFileSync(f, src.replace(from, () => to).replace(/ from '(\.[^']+)'/g, (_, s) => " from '" + new URL(s, url).href + "'")); return import(pathToFileURL(f).href) }
const M1_ACTIVE = ['start_bypass_permissions_session', 'publish_candidate_branch', 'open_draft_pull_request', 'update_pull_request_metadata', 'mark_pull_request_ready', 'rerun_ci_jobs', 'dispatch_staging_candidate', 'verify_delivery_eligibility']
test('a signed policy that grants something above the ceiling yields no authority: always under a real root, under a test root on request; no option and no role list of the caller loosens it', async (t) => {
  assert.deepEqual(PORT_ROLES, ASSEMBLY_ROLES); assert.deepEqual(PORT_ROLES, M1_ROLES)
  const sign = (edit = null, accounts = M1_ACCOUNTS) => { const s = makeSignedPolicy({ edit, fixture: { accounts } }); assert.ok(s.policy, s.problems?.join()); return s.policy }
  const role = (name, account, n) => (la) => { la.accounts.roles[name] = { account, sid: sid(n), handle_id: 'above' } }; const active = (...a) => (la, c) => { c.activation.active_actions = a }
  const within = [sign(), sign(active(...M1_ACTIVE))]
  const above = [['ROLE_ABOVE_CEILING:merge', role('merge', 'dh3-merger', 5)], ['ROLE_ABOVE_CEILING:production_release', role('production_release', 'dh3-releaser', 6)], ['ROLE_ABOVE_CEILING:production_recovery', role('production_recovery', 'dh3-recovery', 7)], ['ROLE_ABOVE_CEILING:merge_helper', role('merge_helper', 'dh3-helper', 30)],
    ...['merge_pull_request', 'production_release', 'production_recovery', 'access_credential', 'promote_policy'].map((a) => ['ACTION_ABOVE_CEILING:' + a, active(...M1_ACTIVE, a)]), ['ACTION_ABOVE_CEILING:merge_two', (la, c) => { c.actions.merge_two = structuredClone(c.actions.merge_pull_request); active('merge_two')(la, c) }],
    ['DERIVED_TASKS_ABOVE_CEILING', (la) => { la.derived_tasks.enabled = true }]].map(([code, edit]) => ['POLICY.' + code, sign(edit)])
  // under a root the real code takes for the owner's: a copy of the module in which the ids that count as test roots begin with another word
  const real = (await changedCopy(t, 'orchestrator/live/policy-authority.mjs', "keyId.startsWith('test-')", "keyId.startsWith('trial-')")).liveAuthorityFromPolicy; const strict = (p, o) => liveAuthorityFromPolicy(p, { ...o, enforceCeiling: true })
  for (const p of within) for (const ask of [liveAuthorityFromPolicy, strict, real]) assert.equal(ask(p).ok, true, ask(p).problems?.join())
  for (const [code, p] of above) {
    assert.equal(liveAuthorityFromPolicy(p).ok, true, 'a test root without the option: ' + code); assert.equal(liveAuthorityFromPolicy(p, { enforceCeiling: false }).ok, true)
    for (const roles of [undefined, ['delivery_verifier'], ['issuer_tests'], []]) { const o = roles ? { roles } : {}; assert.deepEqual(strict(p, o), { ok: false, problems: [code] }); assert.deepEqual(real(p, o), { ok: false, problems: [code] }); for (const enforceCeiling of [false, null, 'no']) assert.deepEqual(real(p, { ...o, enforceCeiling }), { ok: false, problems: [code] }) }
  }
  const full = sign(null, SYNTH_ACCOUNTS); const three = ['merge', 'production_release', 'production_recovery'].map((r) => 'POLICY.ROLE_ABOVE_CEILING:' + r); assert.deepEqual(real(full, { roles: ['merge'] }), { ok: false, problems: three }, 'asking for the role does not grant it')
  assert.deepEqual(real(within[0], { roles: ['merge'] }), { ok: false, problems: ['CUSTODY.ROLE_NOT_PROVISIONED:merge'] })
  const both = sign((la) => { la.accounts.roles.merge = { ...SYNTH_ACCOUNTS.roles.merge }; la.accounts.roles.publisher.account = 'dh3-publish' }); assert.deepEqual(real(both).problems, [three[0], 'CUSTODY.ROLE_WRONG_ACCOUNT:publisher'], 'first, because a service reports its first problem only')
  const src = readFileSync(path.join(V3_ROOT, 'orchestrator/live/policy-authority.mjs'), 'utf8'); const rule = 'if (rootRequiresInstalledHelpers(policy.signed.key_id) || enforceCeiling === true) problems.push(...policyCeilingProblems(policy.contract))'
  assert.equal(src.split(rule).length, 2, 'the exact rule, once'); assert.ok(src.indexOf("['POLICY.LIVE_AUTHORITY_MISSING']") < src.indexOf(rule) && src.indexOf(rule) < src.indexOf('runtimePinProblem(la.runtime)'), 'before the pins')
})

test('ONE signed policy without the three accounts above the ceiling is enough for the registry and for the real assembly; without an account within the ceiling both refuse', async (t) => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'v4c-both-')); t.after(() => rmSync(root, { recursive: true, force: true })); mkdirSync(path.join(root, 'transports')); const file = path.join(root, 'transports/one.mjs'); const sha = (f) => createHash('sha256').update(readFileSync(f)).digest('hex')
  writeFileSync(file, "const make = () => async () => ({ status: 200, body: {} })\nexport { make as createPortTransport, make as createLedgerRecoveryTransport, make as createMaintenanceShutdownTransport }\n")
  const transportPins = { ports: Object.fromEntries(ALL.map((id) => [id, { module: 'transports/one.mjs', sha256: sha(file) }])), shared: Object.fromEntries(SHARED_TRANSPORT_MODULES.map((f) => [f, sha(path.join(V3_ROOT, f))])) }
  const sign = (edit = null) => { const s = makeSignedPolicy({ edit, fixture: { accounts: M1_ACCOUNTS, transportPins } }); assert.ok(s.policy, s.problems?.join()); return s.policy }
  const mint = (policy) => mintReviewedTransports({ policy, moduleRoot: root, endpointFor: (h) => accountEndpoint(h, { platform: 'win32' }), localDeps: { backup_restore: {}, maintenance_shutdown: {} } })
  const assembled = (policy, transports) => assembleLive({ mode: 'live', policy, transports }).problems.filter((p) => /^(CUSTODY|POLICY|TRANSPORT|LIVE\.TRANSPORT)/.test(p))
  const policy = sign(); assert.equal(liveAuthorityFromPolicy(policy, { enforceCeiling: true }).ok, true); const r = await mint(policy); assert.equal(r.ok, true, r.problems?.join()); assert.deepEqual(Object.keys(r.transports), WITHIN); assert.deepEqual(assembled(policy, r.transports), [])
  const gone = sign((la) => { delete la.accounts.roles.publisher }); assert.ok((await mint(gone)).problems.includes('CUSTODY.ROLE_NOT_PROVISIONED:publisher')); assert.ok(assembled(gone, r.transports).includes('CUSTODY.ROLE_NOT_PROVISIONED:publisher'))
})

/** The faults of a route table: every entry must be a classified operation of a known port that accepts exactly the role of the entry. */
const routesOf = (table) => Object.entries(table).flatMap(([role, ops]) => Object.entries(ops).map(([op, [port, portOp]]) => ({ role, op, port, portOp })))
const routeProblems = (table) => routesOf(table).filter(({ role, port, portOp }) => !Object.hasOwn(LIVE_PORTS, port) || !Object.hasOwn(LIVE_PORTS[port].ops, portOp) || LIVE_PORTS[port].role !== role || !M.MILESTONES.includes(M.classOf('port', port, portOp))).map((r) => r.role + '.' + r.op)
test('the effect transport refuses a route above the ceiling before it reads the ports, whatever option is given, and without a "not sent" mark; every route is a classified operation of a port of its own role', async (t) => {
  assert.equal(routesOf(ROUTES).length, 9); assert.deepEqual(routeProblems(ROUTES), []); const custody = new CredentialCustody({ record: liveAuthorityFromPolicy(makeSignedPolicy().policy).authority.provisioning, needed: Object.keys(ROUTES) })
  const sent = []; let reads = 0; const seen = (f) => (...a) => { reads += 1; return Reflect[f](...a) }
  const ports = new Proxy(Object.fromEntries(ALL.map((id) => [id, { call: async (op, _args, o) => { sent.push([id, op, o.credential.scope]); return { status: 200, body: { id } } } }])), Object.fromEntries(['get', 'has', 'ownKeys', 'getOwnPropertyDescriptor'].map((f) => [f, seen(f)])))
  const refusal = (e) => { assert.deepEqual([e.code, isPreTransportRefusal(e), e.notSent, e.certain], ['MILESTONE.ABOVE_CEILING', false, undefined, undefined]); return true }
  const ask = async (make, { role, op, port, portOp }, within, more = {}) => { reads = 0; sent.length = 0; const answer = make({ ports, ...more }).call(op, {}, { credential: custody.credentialFor(role), ...more })
    if (within) { assert.deepEqual(await answer, { id: port }, op); assert.ok(reads > 0); assert.deepEqual(sent, [[port, portOp, role]]) } else { await assert.rejects(answer, refusal, role + '.' + op); assert.deepEqual([reads, sent], [0, []]) } }
  for (const more of [{}, { ceiling: 'M3', ceilingFor: () => 'M3', ceilingAllows: () => true, milestone: 'M3' }]) for (const r of routesOf(ROUTES)) await ask(createEffectTransport, r, r.role === 'publisher', more)
  // a changed table (a copy of the module): the question is about the operation of the PORT, and an entry without a class is refused at run time as well as by the table check above
  const dir = mkdtempSync(path.join(os.tmpdir(), 'v4c-fx-')); t.after(() => rmSync(dir, { recursive: true, force: true })); const file = pathToFileURL(path.join(V3_ROOT, 'orchestrator/live/effect-transport.mjs')); const src = readFileSync(file, 'utf8').replace(/ from '(\.[^']+)'/g, (_, s) => " from '" + new URL(s, file).href + "'")
  const entry = "push_ref: ['publisher', 'push_ref']"; assert.equal(src.split(entry).length, 2)
  for (const [name, changed, op, portOp, within] of [['unclassified', "push_ref: ['publisher', 'force_push']", 'push_ref', 'force_push', false], ['renamed', "push: ['publisher', 'push_ref']", 'push', 'push_ref', true]]) {
    const f = path.join(dir, name + '.mjs'); writeFileSync(f, src.replace(entry, () => changed)); const m = await import(pathToFileURL(f).href); await ask(m.createEffectTransport, { role: 'publisher', op, port: 'publisher', portOp }, within); assert.deepEqual(routeProblems(m.ROUTES), within ? [] : ['publisher.push_ref'], name) }
})

test('static: only the two real environments name a port list, both times the ceiling; the code that still walks all ports is known by name', () => {
  const rel = (f) => path.relative(V3_ROOT, f).split(path.sep).join('/'); const code = new Map(readdirSync(V3_ROOT, { recursive: true, withFileTypes: true }).filter((e) => e.isFile() && e.name.endsWith('.mjs')).map((e) => path.join(e.parentPath, e.name)).filter((f) => !/^(tests|node_modules|ops\/sim)\//.test(rel(f)))
    .map((f) => [rel(f), readFileSync(f, 'utf8').replace(/^\s*(\/\/|\*|\/\*).*$/gm, '').replace(/\s\/\/\s.*$/gm, '')])); assert.ok(code.size > 150)
  const users = (re) => [...code].filter(([, src]) => re.test(src)).map(([f]) => f).sort(); const two = ['orchestrator/live/adapter-ports.mjs', 'orchestrator/live/live-assembly.mjs']
  assert.deepEqual(users(/\b(evaluateAssembly|composeAssembly)\b/), two); for (const f of two) assert.deepEqual([...code.get(f).matchAll(/\bports['"]?\s*:\s*(.{0,36})/g)].map((m) => m[1]), ['Object.freeze(portsWithinCeiling()),'], f)
  // the exact places where an environment is handed over: any other call, wrapper or copy of a real environment changes a number here
  const [ports, live] = two.map((f) => code.get(f)); const named = (src, word) => src.split(new RegExp('\\b' + word + '\\b')).length - 1
  assert.deepEqual([named(ports, 'evaluateAssembly'), named(ports, 'realEnv')], [2, 2], 'definition and one call'); assert.match(ports, /^export const assembleTrusted = \(parts\) => evaluateAssembly\(parts, realEnv\)$/m)
  assert.deepEqual([named(live, 'evaluateAssembly'), named(live, 'composeAssembly'), named(live, 'REAL_ENV')], [2, 2, 2], 'import or definition, and one call'); assert.match(live, /^  const ev = evaluateAssembly\(\{[^\n]*\}, env\.assemblyEnv\);/m); assert.match(live, /^  const c = composeAssembly\(\{[^\n]*\}, REAL_ENV\)$/m)
  // every use of a table counts as a walk (a loop, another name for it, handing it on), except its definition, a plain import and asking for ONE port. Not seen, because this reads text and is no parser: a list that
  // another module derived from the table (as policy-authority.mjs PORT_ROLES was, until it took the ports within the ceiling), and a table reached under a name put together at run time
  const walkers = (name) => [...code].filter(([, src]) => new RegExp('\\b' + name + '\\b').test(src.replace(new RegExp('^import (?!.*\\b' + name + ' as\\b).*$', 'gm'), '').replace(new RegExp('export const ' + name + ' =|Object\\.hasOwn\\(' + name + ',|\\b' + name + '(\\?\\.)?(\\[|\\.\\w)', 'g'), ''))).map(([f]) => f).sort()
  assert.deepEqual(walkers('LIVE_PORTS'), ['orchestrator/live/policy-authority.mjs', 'transports/account-service.mjs', 'transports/ipc-client.mjs', 'transports/port-table.mjs', 'transports/registry.mjs'])
  assert.deepEqual(walkers('PORT_TRANSPORT_TABLE'), ['infra/policy-bundle.mjs', 'transports/registry.mjs'])
})
