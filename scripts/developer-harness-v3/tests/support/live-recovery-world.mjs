// TEST-ONLY (Gamma closeout §2 F-1 and §3 replacement-worker recovery; never imported by production code). The LIVE-MODE control path over controlled fixtures: the production Engine's boundary-confined test
// subclass (InertAssemblyEngine) runs in mode `live` over the composed live assembly (live-assembly.mjs composeAssembly through tests/support/inert-live-assembly.mjs assembleInert: synthetic CLOSED register, kernel
// fixture exclusion, real runtime validation, temp ledger), so every `e.mode === 'live'` branch of the session runner, recovery and recovery supervisor is the one under test. Its worker ports reach the REAL
// supervisor handlers through the REAL account service, IPC client and port transports, behind the worker account's OWN durable broker generation fence; the worker itself is the disposable fixture
// (tests/support/inert-worker.mjs: real git on temporary repositories, a scripted CLI stub, job proofs from the real native-helper-driver with a pinned STUB helper). Every other port refuses.
// Nothing here reaches a VM, account, provider, credential, network or production state, and no activation gate is touched.
import { OPEN } from './open-admission.mjs'
import { mkdtempSync } from 'node:fs'
import { createHash, randomBytes } from 'node:crypto'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { readFileSync } from 'node:fs'
import { GATES } from '../../orchestrator/activation-gates.mjs'
import { createHarness } from '../../orchestrator/sim/harness.mjs'
import { LIVE_PORTS } from '../../orchestrator/live/adapter-ports.mjs'
import { closureDigest } from '../../orchestrator/live/trusted-runtime.mjs'
import { createLiveEngineAdapters } from '../../orchestrator/live/engine-adapters.mjs'
import { acquireFixtureExclusion, describeExclusion } from '../../orchestrator/exclusion/trusted-exclusion.mjs'
import { lockAddress } from '../../orchestrator/exclusion/kernel-lock.mjs'
import { BrokerFence } from '../../orchestrator/exclusion/generation.mjs'
import { GenerationIssuer } from '../../orchestrator/issuer/generation-issuer.mjs'
import { EmergencyContainment, containmentIdentity } from '../../orchestrator/containment/containment.mjs'
import { createEffectGate } from '../../orchestrator/effects/effect-gate.mjs'
import { RestoreSealGate } from '../../orchestrator/restore/restore-seal.mjs'
import { createAccountService } from '../../transports/account-service.mjs'
import { createIpcClient } from '../../transports/ipc-client.mjs'
import { createPortTransport } from '../../transports/account-port-transport.mjs'
import { createSupervisorHandlers } from '../../transports/supervisor/supervisor-handlers.mjs'
import { InertAssemblyEngine, assembleInert, createInertTestEnv, createInertTestPort } from './inert-live-assembly.mjs'
import { inertWorker } from './inert-worker.mjs'

const V3 = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const OK = Object.freeze({ verify: async () => ({ ok: true }) })
const CLOSED = GATES.map((g) => ({ ...g, status: 'closed' }))
const lockName = () => `dh3-fixture-${randomBytes(6).toString('hex')}`
export const supported = lockAddress(lockName()).ok
export const tmp = (p) => mkdtempSync(path.join(os.tmpdir(), p))
const endpoint = () => (process.platform === 'win32' ? `\\\\.\\pipe\\dh3-v3pq-${randomBytes(8).toString('hex')}` : path.join(tmp('v3pq-ep-'), 's.sock'))
export const TEST_PLAN = { units: { u: { argv: [process.execPath, '--version'], cwd: '.', timeout_ms: 60_000 } } }
export const SPEC = Object.freeze({ stage: 'implementing', role: 'implementer', route: { model: 'sonnet', effort: 'medium' }, mandatory: false, instruction: 'Implement the plan.' })
const WORKER_PORTS = ['session_execution', 'worker_lifecycle', 'worker_git', 'worker_tests']

/**
 * One worker (fixture + REAL supervisor handlers behind its account service) and a factory of live controllers over ONE ledger root.
 * @param {{knobs?:object, supervisorConfig?:object, wrap?:(handlers:object)=>object, transportWrap?:(portId:string, op:string, args:object)=>AbortSignal|undefined}} o  `wrap` may intercept the worker
 *   supervisor's handler set (a test double for one answer), never the fence or the service; `transportWrap` (Gamma S10) may return an AbortSignal for ONE controller-side worker port call: the controller's
 *   call then fails at the transport (the real IPC client sends its cancel and destroys the socket) while the supervisor's handler keeps running — nothing on the worker side is replaced
 */
export async function liveWorld({ knobs = {}, supervisorConfig = {}, wrap = null, transportWrap = null } = {}) {
  const f = inertWorker({ knobs })
  const sp = f.backend.spawnSession; f.backend.spawnSession = (o) => sp({ ...o, argv: o.argv.map((x) => (x === 'sonnet' ? 'claude-sonnet-4-6' : x)) }) // the CLI resolves the family alias, as the real one does
  const root = tmp('v3pq-root-'); const cfg = { cliVersion: '2.1.0' }
  const h = createHarness({ root, cfg })
  // Gamma S8: the worker account's durable custody journal (a supervisor RESTART is modelled by `restartSupervisor`: new handlers over the same journal file and a dead VM)
  let handlers = createSupervisorHandlers({ authority: f.authority, backend: f.backend, testPlan: TEST_PLAN, clock: h.clock.now, config: supervisorConfig, custody: f.custody() })
  const ledgerIdentity = h.ledger.meta('ledger_id'); const issuer = new GenerationIssuer() // ONE generation authority for the ledger: every controller of this root takes its generations from it
  // the served set delegates every operation to the REAL handlers, or to `served.wrap(real)` while a test installs one answer double (never the fence, the service or the transport)
  const served = { wrap }
  const delegating = Object.fromEntries(WORKER_PORTS.map((p) => [p, Object.fromEntries(Object.keys(handlers.worker_supervisor[p]).map((op) => [op, (a, ctx) => (served.wrap ? served.wrap(handlers.worker_supervisor) : handlers.worker_supervisor)[p][op](a, ctx)]))]))
  const svc = createAccountService({ admission: OPEN, role: 'worker_supervisor', account: 'dh3-worker', handlers: delegating, fence: new BrokerFence(null, { authority: issuer.authority, ledgerIdentity }), clientVerifier: OK })
  const ep = endpoint(); await svc.listen(ep)
  const ipc = createIpcClient({ endpoint: ep, role: 'worker_supervisor', expectedSid: f.authority.provisioning.roles.worker_supervisor.sid, peerVerifier: OK })
  const workerTransports = Object.fromEntries(WORKER_PORTS.map((p) => [p, createPortTransport({ portId: p, ipc, timeoutMs: 120_000 })]))
  const calls = []
  const transports = Object.fromEntries(Object.keys(LIVE_PORTS).map((id) => [id, async (op, args, o = {}) => {
    calls.push(`${id}.${op}`)
    if (workerTransports[id]) return workerTransports[id](op, args, { signal: transportWrap?.(id, op, args) ?? o.signal, generation: o.generation })
    if (id === 'owner_notifier') return { status: 200, body: { delivered: true } }
    throw Object.assign(new Error('TEST.PORT_NOT_IN_THIS_WORLD'), { code: 'TEST.PORT_NOT_IN_THIS_WORLD' }) // no publisher, reader, merger, releaser, review: nothing external can happen here
  }]))
  const pin = { node_version: process.version, exec_path: process.execPath, exec_sha256: createHash('sha256').update(readFileSync(process.execPath)).digest('hex'), exec_argv: [], env_allow: [], closure: { paths: ['orchestrator/live'], digest: null } }
  pin.closure.digest = closureDigest(V3, pin.closure.paths)
  const env = createInertTestEnv({ register: CLOSED, makePort: (id, o) => createInertTestPort(id, { ...o, gates: CLOSED }), exclusionCheck: (ex) => { const d = describeExclusion(ex); return d.kind === 'os_fixture' && d.held ? { ok: true } : { ok: false, code: 'EXCLUSION.NOT_A_KERNEL_FIXTURE_LOCK' } } })
  const controllers = []
  /** a live controller over THIS ledger handle: a fresh fixture exclusion (a new generation from the one authority), containment, effect gate and the composed assembly, run by the live engine */
  async function controller(hh = h) {
    const x = await acquireFixtureExclusion(hh.ledger, lockName(), { issuer }); if (!x.ok) throw new Error(`fixture exclusion: ${x.code}`)
    const cdir = tmp('v3pq-cont-'); const cid = containmentIdentity(cdir, { ledgerIdentity, authority: 'a'.repeat(64) }); EmergencyContainment.initialize(cdir, cid)
    const containment = new EmergencyContainment({ file: path.join(cdir, 'kill-switch'), expected: cid })
    const effectGate = createEffectGate({ containment, sealGate: new RestoreSealGate({ ledger: hh.ledger, policy: hh.policy, fetchSeal: async () => null, now: hh.clock.now }), exclusion: () => x.exclusion, simulated: true })
    const r = assembleInert({ mode: 'live', ledgerFile: hh.ledger.file, exclusion: x.exclusion, runtime: pin, effectGate, transports, fence: new BrokerFence(null, { authority: issuer.authority, ledgerIdentity }), containment,
      provisioning: f.authority.provisioning, workerPin: f.authority.workerPin,
      services: { hostSampler: () => hh.adapters.resources.sample(), subscriptionStore: { load: () => hh.adapters.subscription.load(), save: (g) => hh.adapters.subscription.save(g) }, contextPack: async () => '', issuer: hh.adapters.issuer, clock: hh.clock.now } }, env)
    if (!r.ok) throw new Error(`assembly: ${JSON.stringify(r.problems)}`)
    const engine = new InertAssemblyEngine({ ledger: hh.ledger, policy: hh.policy, adapters: r.assembly.adapters, rng: () => 0.5, snapshotRoot: hh.dirs.snapshots, mode: 'live', cfg })
    const c = { engine, adapters: r.assembly.adapters, exclusion: x, generation: () => x.exclusion.generationToken, release: async () => { await x.release?.() } }; controllers.push(c); return c
  }
  /** a DIRECT live adapter set over the same worker service with a caller-chosen generation token (the stale-controller tests: no controller-side fence, only the worker account's own) */
  const directAdapters = (generation) => createLiveEngineAdapters({ ports: Object.fromEntries(WORKER_PORTS.map((p) => [p, Object.freeze({ call: (op, args, o = {}) => workerTransports[p](op, args, { signal: o.signal, generation: o.generation }) })])),
    custody: { credentialFor: () => Object.freeze({}) }, generation, workerPin: f.authority.workerPin, clock: h.clock.now, hostSampler: () => ({}), subscriptionStore: { load: () => null, save: () => {} }, contextPack: async () => '', notifier: { send: async () => true } })
  const close = async () => { for (const c of controllers) { try { await c.release() } catch { /* released */ } } await svc.close({ graceMs: 50 }); try { h.close() } catch { /* closed */ } f.close() }
  /** Gamma S8: the supervisor PROCESS restarts — its VM job closes (KILL_ON_JOB_CLOSE: the VM dies, no proof) and NEW handlers load the same custody journal; the served service keeps its fence */
  const restartSupervisor = () => { f.backend.vm.crash(); handlers = createSupervisorHandlers({ authority: f.authority, backend: f.backend, testPlan: TEST_PLAN, clock: h.clock.now, config: supervisorConfig, custody: f.custody() }); world.handlers = handlers; return handlers }
  const world = { f, h, root, cfg, handlers, served, issuer, ledgerIdentity, calls, controller, directAdapters, close, restartSupervisor, main: f.git(f.mirror, ['rev-parse', 'refs/heads/main']).stdout.toString().trim() }
  return world
}

/** a task in `implementing` with a saved plan, on the worker's mirror main */
export function implementingTask(h, main, text = 'Add the offline queue indicator.') {
  const id = h.submit({ base_sha: main, requirements: { text } }); for (const s of ['queued', 'planning', 'implementing']) { const r = h.ledger.transition(id, s); if (!r.ok) throw new Error(`transition ${s}: ${r.problems}`) }
  h.ledger.savePlan(id, { steps: [{ id: 's1', title: 'indicator' }] }); return id
}
