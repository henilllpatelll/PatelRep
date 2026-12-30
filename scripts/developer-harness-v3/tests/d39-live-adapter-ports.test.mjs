// D3.9-D — live-capable adapter PORTS and the trusted assembly's REFUSAL behaviour, with controlled test doubles. SIMULATED: no transport exists; under the current (inactive) configuration no port can reach anything.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { GATES } from '../orchestrator/activation-gates.mjs'
import { portsWithinCeiling } from '../orchestrator/milestones.mjs'
import { LIVE_PORTS, PortRuntime, assembleTrusted, createLivePort, evaluateAssembly } from '../orchestrator/live/adapter-ports.mjs'
import { RegisterBoundPortRuntime, createInertTestPort } from './support/inert-live-assembly.mjs'
import { BrokerFence } from '../orchestrator/exclusion/generation.mjs'
import { GenerationIssuer } from '../orchestrator/issuer/generation-issuer.mjs'
import { EmergencyContainment, containmentIdentity } from '../orchestrator/containment/containment.mjs'
import { mkdtempSync } from 'node:fs'
import os from 'node:os'

const V3 = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const allClosed = GATES.map((g) => ({ ...g, status: 'closed' }))
const cred = (scope) => ({ scope })
// D3.9-R A5: a write port reads the switch itself; D3.9-R2 (N-9, intentional): the switch is bound to its INTENDED identity (a live write port refuses an unbound one)
const CDIR = mkdtempSync(path.join(os.tmpdir(), 'dh39r-port-')); const CID = containmentIdentity(CDIR, { ledgerIdentity: 'led-1', authority: 'a'.repeat(64) }); EmergencyContainment.initialize(CDIR, CID); const C = new EmergencyContainment({ file: path.join(CDIR, 'kill-switch'), expected: CID })
const ISS = new GenerationIssuer(); const T = [null, 1, 2, 3, 4, 5].map((n) => (n === null ? null : ISS.issue({ ledgerIdentity: 'led-1', holder: `h${n}` }))) // D3.9-R A2: signed generation tokens (T[n].doc.generation === n), never bare numbers
const spy = () => { const calls = []; const t = async (op, args) => { calls.push([op, args]); return { status: 200, body: {} } }; return { t, calls } }

test('every port is declared with a credential role, an operation allowlist (read / write) and REAL gate ids; observers / readers are read-only', () => {
  const ids = new Set(GATES.map((g) => g.id)); assert.equal(Object.keys(LIVE_PORTS).length, 18) /* V3 activation Track C: + review_execution, worker_lifecycle, worker_git, worker_tests, owner_notifier (13 before) */
  for (const [name, p] of Object.entries(LIVE_PORTS)) { assert.ok(p.role && Object.keys(p.ops).length, name); for (const id of p.gates) assert.ok(ids.has(id), `${name}: ${id} is a real gate`); for (const o of Object.values(p.ops)) assert.ok(['read', 'write'].includes(o.effect)) }
  for (const [name, p] of Object.entries(LIVE_PORTS)) if (/observer|reader|range|capture/.test(name)) assert.ok(Object.values(p.ops).every((o) => o.effect === 'read'), `${name} is read-only`)
})

test('INACTIVE configuration: createLivePort (the only production factory) refuses EVERY operation of EVERY port and never touches the transport', async () => {
  const s = spy(); const fence = new BrokerFence(null, { authority: ISS.authority, ledgerIdentity: 'led-1' })
  const above = ['merger', 'releaser', 'recovery', 'production_reader']; assert.deepEqual(Object.keys(LIVE_PORTS).filter((name) => !portsWithinCeiling().includes(name)), above)
  for (const [name, p] of Object.entries(LIVE_PORTS)) for (const opName of Object.keys(p.ops)) {
    const o = { transport: s.t, fence, containment: C }; if (above.includes(name)) assert.throws(() => createLivePort(name, o), (e) => e.code === 'MILESTONE.ABOVE_CEILING', `${name} is never minted`)
    const port = above.includes(name) ? new PortRuntime(name, o) : createLivePort(name, o); await assert.rejects(() => port.call(opName, {}, { credential: cred(p.role), generation: T[1] }), (e) => e.code === 'ADAPTER.INACTIVE', `${name}.${opName}`)
  }
  assert.equal(s.calls.length, 0, 'the transport was never invoked'); assert.throws(() => new PortRuntime('nope'), /PORT.UNKNOWN/)
})

test('PortRuntime enforcement with controlled doubles (gates injected CLOSED here only): allowlist, credential role, argument bounds, the generation fence for writes, abort and response shape — each refused BEFORE the transport', async () => {
  const s = spy(); const fence = new BrokerFence(null, { authority: ISS.authority, ledgerIdentity: 'led-1' }); const rt = (port, o = {}) => new RegisterBoundPortRuntime(port, { transport: s.t, gates: allClosed, fence, containment: C, ...o })
  assert.equal((await rt('merger').call('merge_pull', { n: 1 }, { credential: cred('merge'), generation: T[3] })).status, 200); assert.equal(s.calls.length, 1)
  const refused = async (port, opName, args, opts, code, o) => { const before = s.calls.length; await assert.rejects(() => rt(port, o).call(opName, args, opts), (e) => e.code === code, `${port}.${opName} -> ${code}`); assert.equal(s.calls.length, before, 'transport untouched') }
  await refused('merger', 'push_ref', {}, { credential: cred('merge'), generation: T[4] }, 'ADAPTER.OPERATION_NOT_ALLOWED'); await refused('merger', 'merge_pull', {}, { credential: cred('trusted_publisher'), generation: T[4] }, 'ADAPTER.CREDENTIAL_SCOPE_MISMATCH')
  await refused('merger', 'merge_pull', {}, { generation: T[4] }, 'ADAPTER.CREDENTIAL_SCOPE_MISMATCH'); await refused('merger', 'merge_pull', [], { credential: cred('merge'), generation: T[4] }, 'ADAPTER.BAD_ARGUMENTS'); await refused('merger', 'merge_pull', { big: 'x'.repeat(70_000) }, { credential: cred('merge'), generation: T[4] }, 'ADAPTER.BAD_ARGUMENTS')
  await refused('merger', 'merge_pull', Object.create({ inherited: 1 }), { credential: cred('merge'), generation: T[4] }, 'ADAPTER.BAD_ARGUMENTS'); await refused('merger', 'merge_pull', {}, { credential: cred('merge'), generation: T[2] }, 'GENERATION.STALE'); await refused('merger', 'merge_pull', {}, { credential: cred('merge') }, 'GENERATION.MISSING'); await refused('merger', 'merge_pull', {}, { credential: cred('merge'), generation: 5 }, 'GENERATION.UNAUTHENTICATED')
  await refused('merger', 'merge_pull', {}, { credential: cred('merge'), generation: T[5] }, 'ADAPTER.NO_GENERATION_FENCE', { fence: null }); await refused('merger', 'merge_pull', {}, { credential: cred('merge'), generation: T[5], signal: AbortSignal.abort() }, 'ADAPTER.ABORTED'); await refused('merger', 'merge_pull', {}, { credential: cred('merge'), generation: T[5] }, 'ADAPTER.NO_TRANSPORT', { transport: null })
  await refused('releaser', 'dispatch_workflow', {}, { credential: cred('production_release'), generation: T[5] }, 'ADAPTER.INACTIVE', { gates: GATES }); await refused('releaser', 'dispatch_workflow', {}, { credential: cred('production_release'), generation: T[5] }, 'ADAPTER.INACTIVE', { gates: allClosed.filter((g) => g.id !== LIVE_PORTS.releaser.gates[0]) }) /* a gate of the port that is missing from the register is not satisfied */; const partial = allClosed.map((g) => (g.id === 'G-RELEASE-WORKFLOW-V3-MODE' ? { ...g, status: 'prepared' } : g)); await refused('releaser', 'dispatch_workflow', {}, { credential: cred('production_release'), generation: T[5] }, 'ADAPTER.INACTIVE', { gates: partial })
  assert.equal((await rt('production_reader').call('read_runs', {}, { credential: cred('delivery_verifier') })).status, 200, 'a READ needs no generation'); for (const bad of [{ status: 'ok' }, { status: 99 }, { status: 200.5 }, null, 'x', [], { status: 600 }]) await assert.rejects(() => new RegisterBoundPortRuntime('production_reader', { transport: async () => bad, gates: allClosed }).call('read_runs', {}, { credential: cred('delivery_verifier') }), (e) => e.code === 'ADAPTER.RESPONSE_REJECTED')
})

test('trusted assembly: against the REAL environment it always refuses; the pure decision accepts only a complete, non-simulated, non-fixture assembly and then yields a PLAN, never a controller', () => {
  const real = assembleTrusted({}); assert.equal(real.ok, false); assert.ok(real.problems.includes('ACTIVATION.GATES_OPEN:17') /* D3.6 formal closure (doc 77): 43 - 5; worker-gate closure (doc 79): 43 - 7 closed (before: 43) */ && real.problems.includes('EXCLUSION.OS_LOCK_NOT_HELD') && real.problems.includes('RUNTIME.NOT_VALIDATED')); assert.equal(real.problems.filter((p) => p.startsWith('ASSEMBLY.PORT_MISSING')).length, 14) /* doc 94 D6: the ports within the ceiling (before: all 18) */
  assert.equal(assembleTrusted({ runtime: { ok: true }, ports: Object.fromEntries(Object.keys(LIVE_PORTS).map((k) => [k, { kind: 'live' }])) }).ok, false, 'a fully-populated assembly STILL refuses today (gates + exclusion)')
  const env = { ports: Object.keys(LIVE_PORTS), milestone: () => ({ active: true, open: [], problems: [] }), exclusion: (x) => (x === 'MINTED' ? { ok: true } : { ok: false, code: 'EXCLUSION.NOT_TRUSTED' }), runtime: (r) => (r?.ok ? { ok: true, problems: [] } : { ok: false, problems: ['RUNTIME.NOT_VALIDATED'] }), effectGate: (g) => (g === 'GATE' ? { ok: true } : { ok: false, code: 'ASSEMBLY.EFFECT_GATE_NOT_TRUSTED' }) }
  const ports = Object.fromEntries(Object.keys(LIVE_PORTS).map((k) => [k, { kind: 'live', label: 'live' }])); const good = { exclusion: 'MINTED', runtime: { ok: true }, ports, effectGate: 'GATE' }
  const ok = evaluateAssembly(good, env); assert.equal(ok.ok, true); assert.deepEqual(ok.plan, Object.keys(LIVE_PORTS))
  const bad = (p) => evaluateAssembly({ ...good, ...p }, env).problems
  assert.deepEqual(bad({ exclusion: 'LITERAL' }), ['EXCLUSION.NOT_TRUSTED']); assert.deepEqual(bad({ runtime: { ok: false } }), ['RUNTIME.NOT_VALIDATED']); assert.deepEqual(bad({ ports: { ...ports, merger: { simulated: true } } }), ['ASSEMBLY.SIMULATED_PORT:merger']); assert.deepEqual(bad({ ports: { ...ports, releaser: { kind: 'simulated' } } }), ['ASSEMBLY.SIMULATED_PORT:releaser'])
  assert.deepEqual(bad({ ports: { ...ports, merger: { label: 'SIMULATED merger' } } }), ['ASSEMBLY.SIMULATED_PORT:merger']); const { merger, ...rest } = ports; void merger; assert.deepEqual(bad({ ports: rest }), ['ASSEMBLY.PORT_MISSING:merger']); assert.deepEqual(bad({ ports: { ...ports, extra: { kind: 'live' } } }), ['ASSEMBLY.UNKNOWN_PORT:extra'])
  for (const k of ['fixture', 'historicalFixture', 'testActivation', 'evaluateFn', 'View', 'validateEvidence', 'proposalReducer', 'ownerActionVerifier', 'anything']) assert.deepEqual(bad({ [k]: undefined }), [`ASSEMBLY.UNKNOWN_OPTION:${k}`], `${k}: refused by default, never named by the assembly`)
  assert.equal(evaluateAssembly(null, env).ok, false); assert.deepEqual(bad({ effectGate: undefined }), ['ASSEMBLY.EFFECT_GATE_NOT_TRUSTED'], 'the mandatory effect gate (A1) is part of every assembly')
  const { effectGate, ...noGateEnv } = env; void effectGate; assert.ok(evaluateAssembly(good, noGateEnv).problems.includes('ASSEMBLY.EFFECT_GATE_UNCHECKED'), 'an environment that cannot check the gate never passes')
})

test('static boundary: orchestrator/live/** imports no network / process module and calls no fetch (its only file-system use is the read-only closure digest); PortRuntime is not constructed by production code outside adapter-ports.mjs', () => {
  const FORBIDDEN = /from '(node:)?(http|https|http2|net|tls|dgram|dns|child_process|worker_threads|cluster|fs\/promises|vm|inspector|readline|repl)'|\bfetch\s*\(|new WebSocket|XMLHttpRequest|require\(/
  const live = path.join(V3, 'orchestrator/live'); const files = readdirSync(live).filter((x) => x.endsWith('.mjs')); assert.ok(files.length >= 3)
  for (const f of files) { const src = readFileSync(path.join(live, f), 'utf8'); assert.doesNotMatch(src, FORBIDDEN, `${f} reaches no external effect`); if (f !== 'trusted-runtime.mjs') assert.doesNotMatch(src, /from '(node:)?fs'/, `${f} reads no file`) }
  const trusted = readFileSync(path.join(live, 'trusted-runtime.mjs'), 'utf8'); assert.doesNotMatch(trusted, /writeFile|appendFile|unlink|rmSync|mkdirSync|copyFile|rename/, 'trusted-runtime never writes')
  const walk = (d) => readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? (['tests', 'node_modules'].includes(e.name) ? [] : walk(path.join(d, e.name))) : e.name.endsWith('.mjs') ? [path.join(d, e.name)] : []))
  for (const f of [...walk(path.join(V3, 'orchestrator')), ...walk(path.join(V3, 'ops'))]) if (!f.endsWith('adapter-ports.mjs')) assert.doesNotMatch(readFileSync(f, 'utf8'), /new PortRuntime\(/, `${path.relative(V3, f)} does not construct a PortRuntime`)
})
