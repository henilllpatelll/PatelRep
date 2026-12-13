// TEST-ONLY (V3 activation INT-03). Everything that lets a test run the assembled LIVE path with a synthetic register, test ports and injected (inert) transports lives HERE, under tests/, outside the dh3 production
// closure (bypass-scopes `dh3-d33` excludes tests/) and outside any runtime closure pin. Production modules recognize none of it:
//   * RegisterBoundPortRuntime  a PortRuntime subclass enforcing an INJECTED register; adapter-ports.mjs mints a real-port admission only for the exact PortRuntime class on the real register, so this one never does;
//   * createInertTestPort       ports bound to that runtime (never `isLivePort`; the real assembly refuses them as ASSEMBLY.PORT_NOT_MINTED);
//   * createInertTestEnv        the checks a test composition runs (synthetic register, kernel fixture exclusion, real validateRuntime, temp ledger only);
//   * assembleInert             live-assembly.mjs `composeAssembly` (the SAME composition code) + a test attestation kept in THIS module;
//   * InertAssemblyEngine       an Engine subclass whose static live admission accepts only this module's test attestations, on a temp ledger, with every gate of the synthetic register closed.
// The production Engine refuses every one of these assemblies (real register: ENGINE.LIVE_EXECUTION_DISABLED), and a boundary test forbids importing this module, or subclassing Engine / PortRuntime, outside tests.
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { liveExecutionAllowed } from '../../orchestrator/activation-gates.mjs'
import { EFFECT_GATE_BRAND } from '../../orchestrator/effects/brands.mjs'
import { LIVE_PORTS, PortRuntime } from '../../orchestrator/live/adapter-ports.mjs'
import { composeAssembly } from '../../orchestrator/live/live-assembly.mjs'
import { isLiveEngineAdapters } from '../../orchestrator/live/engine-adapters.mjs'
import { validateRuntime } from '../../orchestrator/live/trusted-runtime.mjs'
import { Engine } from '../../orchestrator/engine.mjs'
import { Ledger } from '../../orchestrator/ledger/ledger.mjs'

const V3_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const underTmp = (f) => { const tmp = path.resolve(os.tmpdir()).toLowerCase(); const r = path.resolve(f).toLowerCase(); return r === tmp || r.startsWith(tmp + path.sep) }

/** A PortRuntime that enforces a SYNTHETIC register (a test copy). Every other check is the production one. */
export class RegisterBoundPortRuntime extends PortRuntime {
  #register
  constructor(portId, { gates, ...rest } = {}) { if (!Array.isArray(gates)) throw new Error('PORT.TEST_REGISTER_REQUIRED'); super(portId, rest); this.#register = gates }
  register() { return this.#register }
}
const TEST_PORTS = new WeakSet()
export const createInertTestPort = (portId, { transport = null, gates, fence = null, containment = null } = {}) => {
  if (!Array.isArray(gates)) throw new Error('PORT.TEST_REGISTER_REQUIRED')
  const p = Object.freeze({ port: LIVE_PORTS[portId] ?? null, test: true, call: (opName, args, opts) => new RegisterBoundPortRuntime(portId, { transport, gates, fence, containment }).call(opName, args, opts) })
  TEST_PORTS.add(p); return p
}
export const isInertTestPort = (p) => TEST_PORTS.has(p)

/** The checks of a TEST composition: synthetic register, a minted kernel-backed FIXTURE exclusion (`exclusionCheck`), the real validateRuntime with a controlled environment, temp ledgers only. */
export function createInertTestEnv({ register, makePort, exclusionCheck, runtimeEnv = {} }) {
  if (!Array.isArray(register) || typeof makePort !== 'function' || typeof exclusionCheck !== 'function') throw new Error('ASSEMBLY.TEST_ENV_INCOMPLETE')
  const reg = Object.freeze(register.map((g) => Object.freeze({ ...g })))
  return Object.freeze({
    register: reg, makePort,
    transportProblems: (transports) => Object.keys(LIVE_PORTS).filter((id) => typeof transports?.[id] !== 'function').map((id) => `LIVE.TRANSPORT_MISSING:${id}`),
    ledgerProblem: (f) => (f === ':memory:' || (typeof f === 'string' && path.isAbsolute(f) && underTmp(f)) ? null : 'ASSEMBLY.TEST_LEDGER_OUTSIDE_TEMP'),
    assemblyEnv: Object.freeze({
      gates: () => liveExecutionAllowed(reg), exclusion: (x) => exclusionCheck(x),
      runtime: (pin) => { if (!pin || typeof pin !== 'object' || Object.hasOwn(pin, 'ok')) return { ok: false, problems: ['RUNTIME.NOT_VALIDATED'] }; const v = validateRuntime({ pin, root: V3_ROOT, env: runtimeEnv, execArgv: [] }); return v.ok ? v : { ok: false, problems: ['RUNTIME.NOT_VALIDATED', ...v.problems] } },
      effectGate: (g) => (EFFECT_GATE_BRAND.has(g) && g.problems.length === 0 ? { ok: true } : { ok: false, code: 'ASSEMBLY.EFFECT_GATE_NOT_TRUSTED' }),
      portMinted: (p) => isInertTestPort(p),
    }),
  })
}

const ATTESTATIONS = new WeakMap()
/** The production composition (composeAssembly) under a test environment, plus a TEST attestation that only InertAssemblyEngine reads. */
export function assembleInert(parts, env) {
  const c = composeAssembly(parts, env); if (!c.ok) return c
  const attestation = Object.freeze({ test: true, register: env.register, ledgerFile: c.assembly.ledgerFile, plan: c.assembly.plan, exclusion: parts.exclusion })
  ATTESTATIONS.set(c.assembly.adapters, attestation)
  return { ok: true, assembly: Object.freeze({ ...c.assembly, attestation }) }
}
export const inertAttestation = (adapters) => ATTESTATIONS.get(adapters) ?? null

/** The production Engine with a TEST live admission: only an inert assembly of this module, every gate of ITS synthetic register closed, a temporary ledger, the assembly's own ledger. */
export class InertAssemblyEngine extends Engine {
  static admitLive({ adapters, ledger, mode }) {
    const att = ATTESTATIONS.get(adapters) ?? null
    const g = liveExecutionAllowed(att ? att.register : undefined) // no test attestation: the REAL register decides (and refuses)
    if (mode !== 'live' || !g.allowed) throw new Error(`ENGINE.LIVE_EXECUTION_DISABLED:${g.open.length} activation gates open`)
    if (!att || !isLiveEngineAdapters(adapters) || adapters.simulated !== false) throw new Error('ENGINE.LIVE_ADAPTERS_NOT_ASSEMBLED')
    const lf = ledger?.file ?? null
    if (!Ledger.isTempLedgerPath(lf)) throw new Error('ENGINE.TEST_ASSEMBLY_OUTSIDE_TEMP')
    if (att.ledgerFile !== (lf === ':memory:' ? ':memory:' : path.resolve(String(lf)))) throw new Error('ENGINE.ASSEMBLY_NOT_FOR_THIS_LEDGER')
  }
}
