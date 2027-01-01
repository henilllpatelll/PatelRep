// Developer Harness V3 (V3 activation, Track C) — the LIVE ASSEMBLY. It is the one place a live controller is put together, and it is complete: it mints every port, provisions custody, admits the worker pin, builds
// the engine adapter set (live session adapter, independent review sessions, trusted worker admission), the durable-effect transport (brokers), the owner notifier, and binds them to ONE ledger with an attestation the
// engine re-checks. What it can NOT do is succeed against the real environment today, and that refusal now comes from the real conditions themselves, each reported:
//   * ACTIVATION.GATES_OPEN:<n>          the gates of the start milestone (activation-gates.mjs, milestones.mjs) — owner data, changed only by reviewed commit;
//   * MILESTONE.NO_CURRENT_RECORD:<m>    no current owner-signed activation record (live/activation-record.mjs, doc 94); ASSEMBLY.ACTIVATION_NOT_POLICY_BOUND: a source of a test root or of another policy;
//   * EXCLUSION.OS_LOCK_NOT_HELD / _LOST the controller's process-lifetime os_lock, minted only from the reviewed native helper under the SIGNED policy's pin, controller account and generation authority
//                                        (trusted-exclusion.mjs acquirePolicyExclusionLock + armHeldExclusion; Gamma E-3) — no owner-built, owner-pinned helper exists yet;
//   * RUNTIME.NOT_VALIDATED / ...        the owner runtime + closure pin (trusted-runtime.mjs);
//   * CUSTODY.NOT_PROVISIONED            the owner's account-provisioning record (custody.mjs);
//   * WORKER.PIN_MISSING                 the owner worker pin (worker-admission.mjs);
//   * LIVE.TRANSPORT_NOT_REVIEWED:<port> no reviewed transport exists for any port (each needs its broker / reader / supervisor account and a pinned, reviewed transport module);
//     LIVE.TRANSPORT_ABOVE_CEILING:<port> a transport was supplied for a port above the milestone ceiling (doc 94 D6: such a port is never minted, planned or provisioned);
//   * ASSEMBLY.*                         the protected assembly decision (adapter-ports.mjs evaluateAssembly): minted ports, a trusted effect gate, no fixture option.
// V3 activation INT-03 — test authority is OUTSIDE this module. `composeAssembly` is the pure composition (every problem under the given checks, then the adapter set) and mints nothing; the ONLY attestation an engine
// accepts is minted by `assembleLive` against the REAL environment below (real register, real ports, reviewed transports, a non-temporary ledger). The inert end-to-end tests compose with their own environment in
// tests/support/inert-live-assembly.mjs and run a test-only engine subclass there; nothing in this module recognizes a test environment, a synthetic register or an injected transport.
import os from 'node:os'
import path from 'node:path'
import { GATES } from '../activation-gates.mjs'
import { EFFECT_GATE_BRAND } from '../effects/brands.mjs'
import { acquireOsExclusion, checkExclusion } from '../exclusion/trusted-exclusion.mjs'
import { START_MILESTONE, milestoneState } from '../milestone-state.mjs'
import { isActivationSourceFor, isInstalledActivationSource } from './activation-record.mjs'
import { portsWithinCeiling } from '../milestones.mjs'
import { LIVE_PORTS, createLivePort, evaluateAssembly, isLivePort, portListOf } from './adapter-ports.mjs'
import { CredentialCustody, ISSUER_CUSTODY_ROLES, provisioningProblems, secretMaterialProblems } from './custody.mjs'
import { createEffectTransport } from './effect-transport.mjs'
import { createLiveEngineAdapters } from './engine-adapters.mjs'
import { createOwnerNotifier } from './escalation.mjs'
import { createRecoveryAdapters } from './recovery-adapters.mjs'
import { liveAuthorityFromPolicy } from './policy-authority.mjs'
import { reviewedTransportIdentity, reviewedTransportProblems } from './reviewed-transports.mjs'
import { validateRuntime } from './trusted-runtime.mjs'
import { workerPinProblem } from './worker-admission.mjs'

/** The only option names an assembly accepts (deny by default; the launcher's FORBIDDEN_INJECTION names are refused by composeLive before this module is reached). */
export const ASSEMBLY_PART_KEYS = Object.freeze(['mode', 'ledgerFile', 'exclusion', 'runtime', 'effectGate', 'transports', 'fence', 'containment', 'activation', 'provisioning', 'workerPin', 'services'])
const SERVICE_KEYS = Object.freeze(['hostSampler', 'subscriptionStore', 'contextPack', 'issuer', 'clock'])
const rolesOf = (ids) => Object.freeze([...new Set(ids.map((id) => LIVE_PORTS[id].role))])
/** Doc 94 D6: the roles of the ports within the ceiling (merge, production_release and production_recovery are above it and never provisioned for an assembly). */
export const ASSEMBLY_ROLES = rolesOf(portsWithinCeiling())
const ENV_FUNCTIONS = Object.freeze(['makePort', 'transportProblems', 'ledgerProblem'])
const V3_ROOT = decodeURIComponent(new URL('../../', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'))
const ATTESTATIONS = new WeakMap() // engine adapter set -> frozen attestation (REAL assemblies only)
const underTmp = (f) => { const tmp = path.resolve(os.tmpdir()).toLowerCase(); const r = path.resolve(f).toLowerCase(); return r === tmp || r.startsWith(tmp + path.sep) }

/** The REAL environment: every fact is established here, from the real register and the real modules. Nothing a caller passes can make it accept a fixture. */
const REAL_ENV = Object.freeze({
  makePort: (id, o) => createLivePort(id, o),
  // WP-E1: a port's transport must be one minted by the reviewed-transport registry (transports/registry.mjs) for THAT port from its owner-pinned module (reviewed-transports.mjs brand); a caller-supplied,
  // unbranded or other-port function is LIVE.TRANSPORT_NOT_REVIEWED:<port>. No owner transport pin exists today, so every port is still refused (and each needs its account, its credential and its gates).
  transportProblems: (transports) => reviewedTransportProblems(transports),
  ledgerProblem: (f) => (typeof f !== 'string' || !path.isAbsolute(f) || f === ':memory:' || underTmp(f) ? 'LIVE.FIXTURE_PATH:ledgerFile' : null),
  assemblyEnv: Object.freeze({
    ports: Object.freeze(portsWithinCeiling()), // doc 94 D6: the ONE list of this assembly (minting, custody, provisioning, plan); nothing in `parts` names it
    milestone: (activation) => milestoneState(START_MILESTONE, activation, GATES),
    // only a minted os_lock (from the reviewed native helper under the signed policy) is accepted; without one the refusal names why (not held / lost)
    exclusion: (x) => { const c = checkExclusion(x, { simulated: false, prefix: 'ASSEMBLY' }); if (c.ok) return { ok: true }; const a = acquireOsExclusion(); return a.ok ? c : a },
    runtime: (pin) => { if (!pin || typeof pin !== 'object' || Object.hasOwn(pin, 'ok')) return { ok: false, problems: ['RUNTIME.NOT_VALIDATED'] }; const v = validateRuntime({ pin, root: V3_ROOT }); return v.ok ? v : { ok: false, problems: ['RUNTIME.NOT_VALIDATED', ...v.problems] } },
    effectGate: (g, activation) => (!(EFFECT_GATE_BRAND.has(g) && g.simulated === false && g.problems.length === 0) ? { ok: false, code: 'ASSEMBLY.EFFECT_GATE_NOT_TRUSTED' } : g.activation === activation ? { ok: true } : { ok: false, code: 'ASSEMBLY.EFFECT_GATE_OTHER_ACTIVATION' }),
    portMinted: (p) => isLivePort(p),
  }),
})

/**
 * The PURE composition. `env` supplies the checks (makePort, transportProblems, ledgerProblem, assemblyEnv). Every problem is gathered first; only when there is none are the ports minted with env.makePort and the
 * adapter set, effect transport, notifier, recovery adapters and custody built. It grants NOTHING: the result carries no attestation, so no engine runs it in live mode (only `assembleLive` attests, and only for REAL_ENV).
 * @returns {{ok:false, problems:string[]}|{ok:true, assembly:{adapters:object, effects:object, notifier:object, recovery:object, custody:CredentialCustody, plan:string[], ledgerFile:string, credentialFor:Function}}}
 */
export function composeAssembly(parts, env) {
  if (!env || typeof env !== 'object' || ENV_FUNCTIONS.some((k) => typeof env[k] !== 'function') || !env.assemblyEnv || typeof env.assemblyEnv !== 'object') return { ok: false, problems: ['ASSEMBLY.ENVIRONMENT_INCOMPLETE'] }
  const portIds = portListOf(env.assemblyEnv); if (!portIds) return { ok: false, problems: ['ASSEMBLY.ENVIRONMENT_INCOMPLETE'] }
  const roles = rolesOf(portIds)
  const p = parts && typeof parts === 'object' ? parts : {}; const problems = []
  for (const k of Object.keys(p)) if (!ASSEMBLY_PART_KEYS.includes(k)) problems.push(`ASSEMBLY.UNKNOWN_OPTION:${String(k).slice(0, 40)}`)
  if (p.mode !== 'live') problems.push('LIVE.MODE_NOT_LIVE')
  const lp = env.ledgerProblem(p.ledgerFile); if (lp) problems.push(lp)
  const svc = p.services && typeof p.services === 'object' ? p.services : {}
  for (const k of SERVICE_KEYS) if (k !== 'issuer' && !(typeof svc[k] === 'function' || (k === 'subscriptionStore' && typeof svc[k]?.load === 'function' && typeof svc[k]?.save === 'function'))) problems.push(`ASSEMBLY.SERVICE_MISSING:${k}`)
  for (const k of Object.keys(svc)) if (!SERVICE_KEYS.includes(k)) problems.push(`ASSEMBLY.UNKNOWN_SERVICE:${String(k).slice(0, 30)}`)
  problems.push(...secretMaterialProblems({ provisioning: p.provisioning, workerPin: p.workerPin, runtime: p.runtime, ledgerFile: p.ledgerFile }))
  problems.push(...provisioningProblems(p.provisioning, roles))
  const wp = workerPinProblem(p.workerPin); if (wp) problems.push(wp)
  problems.push(...env.transportProblems(p.transports))
  // the ports are minted with the env's factory; minting touches no transport (PortRuntime is constructed per call, after every check)
  const ports = Object.fromEntries(portIds.map((id) => [id, env.makePort(id, { transport: typeof p.transports?.[id] === 'function' ? p.transports[id] : null, fence: p.fence ?? null, containment: p.containment ?? null, activation: p.activation ?? null })]))
  const ev = evaluateAssembly({ exclusion: p.exclusion, runtime: p.runtime, ports, effectGate: p.effectGate, activation: p.activation }, env.assemblyEnv); problems.push(...ev.problems)
  if (problems.length) return { ok: false, problems: [...new Set(problems)] }

  const custody = new CredentialCustody({ record: p.provisioning, needed: roles })
  const generation = () => { const t = p.exclusion?.generationToken; if (!t || typeof t !== 'object') throw Object.assign(new Error('GENERATION.MISSING'), { code: 'GENERATION.MISSING' }); return t }
  const notifier = createOwnerNotifier({ port: ports.owner_notifier, custody, generation })
  const adapters = createLiveEngineAdapters({ ports, custody, generation, workerPin: p.workerPin, clock: svc.clock, hostSampler: svc.hostSampler, subscriptionStore: svc.subscriptionStore, contextPack: svc.contextPack, notifier, issuer: svc.issuer ?? null })
  const effects = createEffectTransport({ ports })
  const recovery = createRecoveryAdapters({ ports, custody, generation })
  const ledgerFile = p.ledgerFile === ':memory:' ? ':memory:' : path.resolve(p.ledgerFile)
  return { ok: true, assembly: Object.freeze({ adapters, effects, notifier, recovery, custody, plan: Object.freeze(ev.plan), ledgerFile, credentialFor: (role) => custody.credentialFor(role) }) }
}

/** Gamma E-3: authority the REAL assembly never takes from its caller — it derives each from the signed policy (policy-authority.mjs). */
export const CONSTRUCTOR_AUTHORITY_KEYS = Object.freeze(['runtime', 'workerPin', 'provisioning', 'transportPins'])
/**
 * Gamma E-3: the bindings between the policy authority and the live objects the caller supplies: every port transport was minted by the registry FROM THIS POLICY's pins (module, digest and revision), and the
 * containment switch is bound to the policy's containment identity. @returns {string[]}
 */
function policyBindingProblems(auth, p) {
  const out = []
  for (const id of portsWithinCeiling()) {
    const t = reviewedTransportIdentity(p.transports?.[id]); if (!t) continue // unreviewed: already LIVE.TRANSPORT_NOT_REVIEWED
    const pin = auth.transportPins.ports[id]; if (t.policy_revision !== auth.revision || t.module !== pin.module || t.sha256 !== pin.sha256) out.push(`LIVE.TRANSPORT_NOT_POLICY_BOUND:${id}`)
  }
  const e = p.containment?.expected
  if (!e || p.containment.identityBound !== true || e.location !== auth.containment.location || e.ledger_identity !== auth.containment.ledger_identity || e.authority !== auth.containment.authority) out.push('ASSEMBLY.CONTAINMENT_NOT_POLICY_BOUND')
  // Gamma E-3 (P12.2): a supplied exclusion must be the os_lock minted under THIS signed policy (its helper pin, controller account and generation authority); an absent one is already refused by the assembly decision
  if (p.exclusion !== undefined && p.exclusion?.policy_revision !== auth.revision) out.push('ASSEMBLY.EXCLUSION_NOT_POLICY_BOUND')
  // doc 94 D5: a supplied activation source must come from the INSTALLED owner root and from exactly this signed policy; an absent one is already refused by the assembly decision (no current record)
  if (p.activation !== undefined && !(isInstalledActivationSource(p.activation) && isActivationSourceFor(p.activation, auth))) out.push('ASSEMBLY.ACTIVATION_NOT_POLICY_BOUND')
  return out
}

/**
 * THE production entry: the real environment only. Today it always refuses, and says why. On success (only once every real condition holds) it is the one place an engine attestation is minted.
 * Gamma E-3 (AC-4): the runtime pin, the worker pin, the provisioning record and the transport pins come ONLY from `parts.policy` (a signed policy, policy-authority.mjs); a caller that names any of them is
 * refused (ASSEMBLY.CONSTRUCTOR_AUTHORITY_REFUSED:<k>), and the supplied transports and containment must be bound to that same policy.
 */
export function assembleLive(parts) {
  const p = parts && typeof parts === 'object' ? parts : {}; const problems = []
  for (const k of CONSTRUCTOR_AUTHORITY_KEYS) if (Object.hasOwn(p, k)) problems.push(`ASSEMBLY.CONSTRUCTOR_AUTHORITY_REFUSED:${k}`)
  // Gamma E-5 (AC-2): the provisioning record must also list the six independent issuer custody classes (distinct accounts, never the controller)
  const a = liveAuthorityFromPolicy(p.policy, { roles: [...ASSEMBLY_ROLES, ...ISSUER_CUSTODY_ROLES] }); if (!a.ok) problems.push(...a.problems)
  const auth = a.ok ? a.authority : null
  const rest = Object.fromEntries(Object.entries(p).filter(([k]) => k !== 'policy' && !CONSTRUCTOR_AUTHORITY_KEYS.includes(k)))
  const c = composeAssembly({ ...rest, ...(auth ? { runtime: auth.runtimePin, workerPin: auth.workerPin, provisioning: auth.provisioning } : {}) }, REAL_ENV)
  if (auth) problems.push(...policyBindingProblems(auth, rest))
  if (!c.ok || problems.length) return { ok: false, problems: [...new Set([...problems, ...(c.ok ? [] : c.problems)])] }
  const attestation = Object.freeze({ register: GATES, ledgerFile: c.assembly.ledgerFile, plan: c.assembly.plan, exclusion: parts.exclusion, activation: parts.activation, policy_revision: auth.revision })
  ATTESTATIONS.set(c.assembly.adapters, attestation)
  return { ok: true, assembly: Object.freeze({ ...c.assembly, attestation, authority: auth }) }
}
/** The attestation of an engine adapter set produced by the REAL assembly (null for anything else, including every composed-but-unattested set). The engine binds to it. */
export const liveAssemblyAttestation = (adapters) => ATTESTATIONS.get(adapters) ?? null
