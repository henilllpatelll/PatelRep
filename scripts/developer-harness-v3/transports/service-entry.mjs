// Developer Harness V3 (G-WORKER-ACCOUNT stage 2) — the LIVE ENTRY of the worker and review supervisor services as the `dh3-worker` account runs it (supervisor/supervisor-main.mjs is the process wrapper, started by the
// owner's scheduled task, infra/service-task.mjs). Counterpart of orchestrator/issuer/issuer-main.mjs for the supervisors. Every refusal has ONE fixed code (`SERVICE.*`), the process exits 2 and nothing is served:
//   1. strict CONFIG     exact keys; any test option, retired or unknown key, missing or ill-typed value refuses (`SERVICE.CONFIG_*`);
//   2. TRUST ROOT        the owner-installed root only (supervisor-main passes readInstalledTrustRoot(); nothing in the config names a root);
//   3. SIGNED POLICY     verifyAcceptedSignedPolicy (never an older revision; writes nothing) + the owner's revision pin, then liveAuthorityFromPolicy for the two supervisor roles;
//   4. RUNTIME           validateRuntime against the policy's runtime pin (Node, executable digest, options, environment names and executable-resolution values, closure);
//   5. FENCES, CUSTODY   both durable generation fences exist, are valid and are bound to the policy's generation authority and ledger identity (read-only check); the worker custody journal loads (serveSupervisors);
//   6. ACTIVATION        every operation needs the owner's current activation record, asked by this account itself (activation-guard.mjs openAdmission); without one the service runs and refuses every request;
//   7. SERVE             serveSupervisors (the policy-pinned native pipe helper admits only the controller account), and ONLY THEN the accepted policy revision is committed (service-common.mjs holdService). A failed commit closes
//                        what was served and refuses: a refused start never advances the stored revision, and a served start always has.
// Everything the process reads or writes lives under ONE account root named in the config (`<profile>\AppData\Local\PatelRep\dh3`, doc 78) in `service\`: the signed policy, its accepted-revision state, the order state of the activation records, the two fence
// stores, the custody journal, the status file and the host scratch directories. Nothing in the config chooses one of those paths. This entry never creates a directory except in `init-custody` and never overwrites
// state: `init-custody` and `init-fences` refuse an existing store.
// STATUS FILE: Task Scheduler gives the process no usable stdin/stdout, so `service\status.json` (bounded, fixed keys, a fixed code) records serving / refused / stopped. It is written only when `service\` already exists as a
// real directory (a wrong root never makes directories), best effort (a status that cannot be written never changes what was decided), and a hard stop by Task Scheduler leaves `serving` behind: read it with its pid.
// `serving` with a code (SUPERVISOR.STOP_UNPROVEN) means the activation watch (supervisor/activation-watch.mjs) stopped the worker because the activation record ended and has not yet proven the end of the VM; `serving` with no code means
// that the WATCH has nothing pending (it does not say that no stop anywhere is unproven); `stopped` replaces an earlier code.
// SESSION PLANNING AND ATTESTATION FACTS HAVE NO PRODUCTION IMPLEMENTATION (gate G-LIVE-ADAPTER): the backend this entry composes answers `plan` with `{ok:false, code:'SUPERVISOR.PLAN_NOT_COMPOSED'}` and
// `attestationFacts` with null. supervisor-handlers.mjs refuses both before anything runs (run_unit: `B.plan` not ok -> certain refusal with that code; worker_attestation: facts not a plain record ->
// WORKER.ATTESTATION_FACTS_UNAVAILABLE), so a served process can start the VM but can plan no session and attest nothing until a reviewed implementation replaces these two functions.
// Test seams (`deps`: admission, backend, launcher, endpointFor, clock) are parameters of the functions below, never configuration keys; supervisor-main.mjs passes none. Residuals stated: the config file's own location and ACL are the
// owner's (this process reads it, it does not prove who wrote it); the environment a scheduled S4U logon gives the process is UNVERIFIED until `measure` has run under the task; administrators can still replace
// anything under the account root or the installed code; nothing here pins the .NET runtime of the native helpers.
import { lstatSync, mkdirSync, rmSync } from 'node:fs'
import path from 'node:path'
import { hostCollectors } from '../infra/accounts.mjs'
import { layout } from '../infra/layout.mjs'
import { DurableBrokerFence, readDurableFence } from '../orchestrator/exclusion/broker-fence-store.mjs'
import { validateRuntime } from '../orchestrator/live/trusted-runtime.mjs'
import { openAdmission } from './activation-guard.mjs'
import { LIMITS, V3_ROOT, exactKeys, fixedCode, holdService, loadPolicyForRoles, measureService, plain, readStrictJsonFile, realDir, rootProblem, runServiceMain, strictConfigProblem, verifyAccountRoot, verifyConfigFile, writeServiceStatus } from './service-common.mjs'
import { SUPERVISOR_ROLES, serveSupervisors } from './supervisor/supervisor-service.mjs'
import { WorkerCustody } from './supervisor/worker-custody.mjs'
import { createVmBackend } from './supervisor/vm-backend.mjs'
export { LIMITS, fixedCode, readStrictJsonFile, rootProblem, verifyConfigFile } // the shared start-up checks (service-common.mjs), under the names this module always had

export const SERVICE_CONFIG_SCHEMA = 'patelrep.developer-harness-v3.supervisor-service'
export const SERVICE_STATUS_SCHEMA = 'patelrep.developer-harness-v3.supervisor-status'
export const SERVICE_MODES = Object.freeze(['serve', 'measure', 'init-custody', 'init-fences'])
const REQUIRED = Object.freeze(['policy_pin', 'root', 'schema', 'unit_plan', 'version', 'vm', 'worker_id'])
const OPTIONAL = Object.freeze(['measure_closure_paths', 'policy_bootstrap'])
const DEPS = Object.freeze(['admission', 'backend', 'checkIntervalMs', 'clock', 'collect', 'endpointFor', 'launcher'])
const WORKER_ID = /^[a-z0-9][a-z0-9-]{0,31}$/

/**
 * Strict configuration check. @returns {string|null} the fixed refusal code
 * Keys: schema, version(1), root, worker_id, vm{ram_mb,cpus,accel}, policy_pin(64 hex = the signed policy revision), unit_plan{units}, optional policy_bootstrap{revision,sequence[,root_fingerprint]},
 * optional measure_closure_paths (read by `measure` only).
 */
export function serviceConfigProblem(config, { platform = process.platform } = {}) { return strictConfigProblem(config, { schema: SERVICE_CONFIG_SCHEMA, required: REQUIRED, optional: OPTIONAL, own: ownConfigProblem, platform }) }
function ownConfigProblem({ worker_id: worker, vm, unit_plan: plan }) {
  if (typeof worker !== 'string' || !WORKER_ID.test(worker)) return 'worker_id'
  if (!exactKeys(vm, ['accel', 'cpus', 'ram_mb']) || !Number.isSafeInteger(vm.ram_mb) || vm.ram_mb < 1024 || vm.ram_mb > 65536 || !Number.isSafeInteger(vm.cpus) || vm.cpus < 1 || vm.cpus > 64 || !['whpx', 'tcg'].includes(vm.accel)) return 'vm'
  if (!plain(plan) || !plain(plan.units)) return 'unit_plan' // the handlers validate each unit (supervisor-handlers.mjs createSupervisorHandlers)
  return null
}

/** Every path this entry touches, derived from the root (the config chooses none of them). */
export function servicePaths(root, platform = process.platform) {
  const J = platform === 'win32' ? path.win32.join : path.posix.join
  const dir = J(root, 'service')
  return Object.freeze({ root, dir, policy: J(dir, 'policy.json'), policyState: J(dir, 'policy-state.json'), activationState: J(dir, 'activation-state.json'), custody: J(dir, 'custody.json'), status: J(dir, 'status.json'), measure: J(dir, 'measure.json'),
    sealed: J(dir, 'golden-sealed.json'), host: J(dir, 'host'), hostDirs: Object.freeze([J(dir, 'host', 'jobs'), J(dir, 'host', 'candidates')]),
    fences: Object.freeze({ worker_supervisor: J(dir, 'fence-worker_supervisor.json'), review_supervisor: J(dir, 'fence-review_supervisor.json') }) })
}

/** F3: everything the service executes or trusts, not only the root: service\\, the QEMU directory (its DLLs) and both QEMU binaries, the golden image and its seal (each that exists), with the same rule */
const serviceThings = (config) => {
  const P = servicePaths(config.root); const L = layout(config.root); const W = L.worker(config.worker_id)
  return [['service', P.dir], ['qemu_dir', path.dirname(L.qemu)], ['qemu', L.qemu], ['qemu_img', L.qemuImg], ['golden', W.golden], ['seal', P.sealed]]
}
/** M2: service-common.mjs verifyAccountRoot over this service's things. @returns {string|null} a refusal code */
export function verifyServiceRoot(config, { collect = hostCollectors, platform = process.platform } = {}) { return verifyAccountRoot(config, { things: serviceThings, collect, platform }) }

/** C-M2 (golden image): the sealed digest AND the actual image must equal the signed policy's worker.image_sha256 before anything boots; otherwise the sealed digest is withheld (the handlers then refuse the boot). */
export function policyBoundGolden(vm, workerPin) {
  const bound = (g) => (g && g.sealed_sha256 === workerPin?.image_sha256 ? g : { ...g, sealed_sha256: null })
  return Object.freeze({ ...vm, golden: async () => bound(await vm.golden()) })
}

/** The status of this process in `service\status.json` (see the header). */
export const writeStatus = (P, state, code, revision) => writeServiceStatus(SERVICE_STATUS_SCHEMA, P, state, code, revision)

/** Steps 2 and 3 of the header for the two supervisor roles (service-common.mjs loadPolicyForRoles; writes nothing). */
export const loadServicePolicy = ({ config, trustRoot, P }) => loadPolicyForRoles({ config, trustRoot, P, roles: SUPERVISOR_ROLES })

/** G-LIVE-ADAPTER: no production implementation of session planning or of the attestation facts exists; both refuse (see the header). */
export const composedPlan = async () => ({ ok: false, code: 'SUPERVISOR.PLAN_NOT_COMPOSED' })
export const composedAttestationFacts = async () => null

/** The real VM backend over the account's own D3.3 layout (`<root>`), the policy's pinned job helper and the two refusing functions above. */
export function composeBackend({ authority, config, P }) {
  const L = layout(config.root); const W = L.worker(config.worker_id)
  const cfg = { name: `dh3-${config.worker_id}`, ram_mb: config.vm.ram_mb, cpus: config.vm.cpus, accel: config.vm.accel, disk_gb: 24 } // 24: the task overlay size infra/provision.mjs startTaskWorker creates
  const b = createVmBackend({ authority, W, cfg, L, hostDir: P.host, golden: { path: W.golden, sealedFile: P.sealed }, candidateBuilder: null, attestationFacts: composedAttestationFacts, plan: composedPlan })
  return Object.freeze({ ...b, vm: policyBoundGolden(b.vm, authority.workerPin) }) // the image that boots is the image the signed policy names
}

/**
 * Serve the two supervisor services. `deps` is for tests only (backend, launcher, endpointFor, clock); supervisor-main.mjs passes none.
 * @returns {Promise<{ok:true, revision:string, handlers:object, release_warning?:string, close:()=>Promise<void>}|{ok:false, code:string}>}
 */
export async function startService({ config, trustRoot, deps = {} } = {}) {
  const bad = serviceConfigProblem(config); if (bad) return { ok: false, code: fixedCode(bad) } // nothing is known about where to report: stderr only
  if (!plain(deps) || Object.keys(deps).some((k) => !DEPS.includes(k))) return { ok: false, code: 'SERVICE.DEPS_UNKNOWN' }
  const gate = verifyServiceRoot(config, { collect: deps.collect }); if (gate) return { ok: false, code: fixedCode(gate) } // before anything under the root is read or written, the status file included
  const P = servicePaths(config.root)
  const refuse = (code) => { writeStatus(P, 'refused', code, null); return { ok: false, code: fixedCode(code) } }
  try { return await serve({ config, trustRoot, deps, P, refuse }) } catch { return refuse('SERVICE.UNEXPECTED') } // L6: an exception is a refusal with a status, never a stack trace
}
async function serve({ config, trustRoot, deps, P, refuse }) {
  const L = loadServicePolicy({ config, trustRoot, P }); if (!L.ok) return refuse(L.code)
  const A = L.authority
  const rt = validateRuntime({ pin: A.runtimePin, root: V3_ROOT }); if (!rt.ok) return refuse(`SERVICE.RUNTIME_REFUSED:${String(rt.problems[0]).split(':')[0]}`) // the code only: never an environment-variable name or option text
  for (const role of SUPERVISOR_ROLES) { const f = readDurableFence(P.fences[role], { authority: A.generationAuthority, ledgerIdentity: A.containment.ledger_identity }); if (!f.ok) return refuse(`SERVICE.FENCE_REFUSED:${f.code}`) }
  let backend = deps.backend
  if (!backend) {
    if (!P.hostDirs.every(realDir)) return refuse('SERVICE.HOST_DIR_MISSING')
    try { backend = composeBackend({ authority: A, config, P }) } catch { return refuse('SERVICE.BACKEND_REFUSED') }
    try { const g = await backend.vm.golden(); const h = g?.path && g.sealed_sha256 ? await backend.vm.hashFile(g.path) : null; if (!g || g.sealed_sha256 !== A.workerPin.image_sha256 || h !== A.workerPin.image_sha256) return refuse('SERVICE.GOLDEN_NOT_POLICY_IMAGE') } catch { return refuse('SERVICE.GOLDEN_NOT_POLICY_IMAGE') }
  }
  const adm = deps.admission ? { ok: true, admission: deps.admission } : openAdmission({ loaded: L.loaded, authority: A, trustRoot, P }); if (!adm.ok) return refuse(adm.code)
  // M1: the policy's expiry is enforced while serving: `notAfter` makes expiryGuard refuse every operation after it, before a handler runs, and holdService closes the services.
  const expiresAt = L.loaded.policy.signed.expires_at; const clock = deps.clock ?? Date.now // the REAL clock: expiryGuard refuses explicitly, so no MAX timestamp can reach a journal
  const s = await serveSupervisors({ authority: A, admission: adm.admission, backend, testPlan: config.unit_plan, fenceFiles: P.fences, custodyFile: P.custody, acceptance: null, launcher: deps.launcher ?? null, clock, notAfter: expiresAt,
    status: (code) => writeStatus(P, 'serving', code, L.loaded.policy.revision), ...(deps.endpointFor ? { endpointFor: deps.endpointFor } : {}) })
  if (!s.ok) return refuse(String(s.code ?? '').startsWith('CUSTODY.') ? `SERVICE.CUSTODY_REFUSED:${s.code}` : `SERVICE.SERVE_REFUSED:${s.code}`)
  const held = await holdService({ served: s, loaded: L.loaded, status: (...a) => writeStatus(P, ...a), refuse, clock, checkIntervalMs: deps.checkIntervalMs }) // ONLY NOW the stored revision advances
  return held.ok ? Object.freeze({ ...held, handlers: s.handlers }) : held
}

/** `init-custody`: the worker custody journal (once) and the host scratch directories, inside an EXISTING account root. Never overwrites. */
export function initCustody({ config, deps = {} }) {
  const bad = serviceConfigProblem(config); if (bad) return { ok: false, code: bad }
  const gate = verifyServiceRoot(config, { collect: deps.collect }); if (gate) return { ok: false, code: fixedCode(gate) }
  const P = servicePaths(config.root); const created = []
  if (!realDir(P.root)) return { ok: false, code: 'SERVICE.ROOT_MISSING' }
  try {
    for (const d of [P.dir, P.host, ...P.hostDirs]) { if (realDir(d)) continue; mkdirSync(d); created.push(d) } // not recursive; an existing real directory is fine, anything else is not
    if (![P.dir, P.host, ...P.hostDirs].every(realDir)) return { ok: false, code: 'SERVICE.SERVICE_DIR_INVALID' }
    WorkerCustody.initialize(P.custody); created.push(P.custody)
  } catch (e) { return { ok: false, code: fixedCode(e?.code === 'CUSTODY.ALREADY_INITIALIZED' ? 'SERVICE.CUSTODY_ALREADY_INITIALIZED' : 'SERVICE.INIT_FAILED') } }
  return { ok: true, created }
}

/** `init-fences`: both durable generation fences, bound to the SIGNED policy's generation authority and ledger identity (nothing is committed; nothing is overwritten; all or none). */
export function initFences({ config, trustRoot, deps = {} }) {
  const bad = serviceConfigProblem(config); if (bad) return { ok: false, code: bad }
  const gate = verifyServiceRoot(config, { collect: deps.collect }); if (gate) return { ok: false, code: fixedCode(gate) }
  const P = servicePaths(config.root)
  const L = loadServicePolicy({ config, trustRoot, P }); if (!L.ok) return { ok: false, code: L.code }
  if (!realDir(P.dir)) return { ok: false, code: 'SERVICE.SERVICE_DIR_MISSING' }
  const rt = validateRuntime({ pin: L.authority.runtimePin, root: V3_ROOT }); if (!rt.ok) return { ok: false, code: fixedCode(`SERVICE.RUNTIME_REFUSED:${String(rt.problems[0]).split(':')[0]}`) } // L6: nothing is written by a process the policy would not run
  const files = SUPERVISOR_ROLES.flatMap((r) => [P.fences[r], `${P.fences[r]}.journal`])
  for (const f of files) { try { lstatSync(f); return { ok: false, code: 'SERVICE.FENCE_ALREADY_INITIALIZED' } } catch (e) { if (e?.code !== 'ENOENT') return { ok: false, code: 'SERVICE.INIT_FAILED' } } }
  const created = [] // L5: only files this call created are ever removed: each pair is re-checked absent immediately before its role is initialized
  const gone = (x) => { try { lstatSync(x); return false } catch (e) { return e?.code === 'ENOENT' } }
  try {
    for (const r of SUPERVISOR_ROLES) {
      const pair = [P.fences[r], `${P.fences[r]}.journal`]; if (!pair.every(gone)) throw new Error('RACE')
      try { DurableBrokerFence.initialize(P.fences[r], { authority: L.authority.generationAuthority, ledgerIdentity: L.authority.containment.ledger_identity }) } finally { for (const x of pair) if (!gone(x)) created.push(x) }
    }
  } catch { for (const x of created) { try { rmSync(x, { force: true }) } catch { /* left for the owner: the next init refuses an existing store */ } } return { ok: false, code: 'SERVICE.INIT_FAILED' } }
  return { ok: true, created }
}

/**
 * `measure`: the facts an owner needs to write the signed policy's runtime pin for THIS process. Run it under the scheduled task (the environment of an S4U logon is not the environment of a console): it writes
 * `service\measure.json` too. A candidate only: environment NAMES, the values of the five executable-resolution names, the executable and the closure digest. Never authority.
 */
export const measureRuntime = (o) => measureService({ configProblem: serviceConfigProblem, verifyRoot: verifyServiceRoot, paths: servicePaths }, o)

const ENTRY = Object.freeze({ modes: SERVICE_MODES, configProblem: serviceConfigProblem, verifyRoot: verifyServiceRoot, paths: servicePaths, status: writeStatus, start: startService,
  offline: Object.freeze({ measure: measureRuntime, 'init-custody': initCustody }), signed: Object.freeze({ 'init-fences': initFences }) })
/**
 * The whole process behaviour of supervisor-main.mjs (service-common.mjs runServiceMain), with the trust-root reader injected (supervisor-main passes readInstalledTrustRoot and nothing else).
 * @param {string[]} argv  [config path] or [config path, mode]
 * @returns {Promise<{exit:number, code?:string, out?:object, service?:object}>}  exit 2 + code on a refusal; exit 0 with `service` while serving (the caller keeps the process alive)
 */
export const runMain = (argv, { readTrustRoot, deps = {} } = {}) => runServiceMain(argv, { readTrustRoot, deps }, ENTRY)
