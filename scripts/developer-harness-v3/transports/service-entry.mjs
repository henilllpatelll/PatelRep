// Developer Harness V3 (G-WORKER-ACCOUNT stage 2) — the LIVE ENTRY of the worker and review supervisor services as the `dh3-worker` account runs it (supervisor/supervisor-main.mjs is the process wrapper, started by the
// owner's scheduled task, infra/service-task.mjs). Counterpart of orchestrator/issuer/issuer-main.mjs for the supervisors. Every refusal has ONE fixed code (`SERVICE.*`), the process exits 2 and nothing is served:
//   1. strict CONFIG     exact keys; any test option, retired or unknown key, missing or ill-typed value refuses (`SERVICE.CONFIG_*`);
//   2. TRUST ROOT        the owner-installed root only (supervisor-main passes readInstalledTrustRoot(); nothing in the config names a root);
//   3. SIGNED POLICY     verifyAcceptedSignedPolicy (never an older revision; writes nothing) + the owner's revision pin, then liveAuthorityFromPolicy for the two supervisor roles;
//   4. RUNTIME           validateRuntime against the policy's runtime pin (Node, executable digest, options, environment names and executable-resolution values, closure);
//   5. FENCES, CUSTODY   both durable generation fences exist, are valid and are bound to the policy's generation authority and ledger identity (read-only check); the worker custody journal loads (serveSupervisors);
//   6. SERVE             serveSupervisors (the policy-pinned native pipe helper admits only the controller account), and ONLY THEN the accepted policy revision is committed (commitAcceptedPolicy). A failed commit closes
//                        what was served and refuses: a refused start never advances the stored revision, and a served start always has.
// Everything the process reads or writes lives under ONE account root named in the config (`<profile>\AppData\Local\PatelRep\dh3`, doc 78) in `service\`: the signed policy, its accepted-revision state, the two fence
// stores, the custody journal, the status file and the host scratch directories. Nothing in the config chooses one of those paths. This entry never creates a directory except in `init-custody` and never overwrites
// state: `init-custody` and `init-fences` refuse an existing store.
// STATUS FILE: Task Scheduler gives the process no usable stdin/stdout, so `service\status.json` (bounded, fixed keys, a fixed code) records serving / refused / stopped. It is written only when `service\` already exists as a
// real directory (a wrong root never makes directories), best effort (a status that cannot be written never changes what was decided), and a hard stop by Task Scheduler leaves `serving` behind: read it with its pid.
// SESSION PLANNING AND ATTESTATION FACTS HAVE NO PRODUCTION IMPLEMENTATION (gate G-LIVE-ADAPTER): the backend this entry composes answers `plan` with `{ok:false, code:'SUPERVISOR.PLAN_NOT_COMPOSED'}` and
// `attestationFacts` with null. supervisor-handlers.mjs refuses both before anything runs (run_unit: `B.plan` not ok -> certain refusal with that code; worker_attestation: facts not a plain record ->
// WORKER.ATTESTATION_FACTS_UNAVAILABLE), so a served process can start the VM but can plan no session and attest nothing until a reviewed implementation replaces these two functions.
// Test seams (`deps`: backend, launcher, endpointFor, clock) are parameters of the functions below, never configuration keys; supervisor-main.mjs passes none. Residuals stated: the config file's own location and ACL are the
// owner's (this process reads it, it does not prove who wrote it); the environment a scheduled S4U logon gives the process is UNVERIFIED until `measure` has run under the task; administrators can still replace
// anything under the account root or the installed code; nothing here pins the .NET runtime of the native helpers.
import { lstatSync, mkdirSync, readFileSync, rmSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { DRIVE_PATH, isTrustRoot } from '../authority/trust-root.mjs'
import { hostCollectors, runningRootProblem } from '../infra/accounts.mjs'
import { aclProblems, noReparsePoint } from '../authority/trust-root.mjs'
import { layout } from '../infra/layout.mjs'
import { atomicWriteJson } from '../lib/atomic.mjs'
import { commitAcceptedPolicy, verifyAcceptedSignedPolicy } from '../lib/policy-revision-store.mjs'
import { parseStrictJson } from '../lib/strict-json.mjs'
import { DurableBrokerFence, readDurableFence } from '../orchestrator/exclusion/broker-fence-store.mjs'
import { secretMaterialProblems } from '../orchestrator/live/custody.mjs'
import { liveAuthorityFromPolicy } from '../orchestrator/live/policy-authority.mjs'
import { BASE_ENV_ALLOW, VALUE_PINNED_ENV, closureDigest, closureHazards, executableDigest, validateRuntime } from '../orchestrator/live/trusted-runtime.mjs'
import { SUPERVISOR_ROLES, serveSupervisors } from './supervisor/supervisor-service.mjs'
import { WorkerCustody } from './supervisor/worker-custody.mjs'
import { createVmBackend } from './supervisor/vm-backend.mjs'

const V3_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
export const SERVICE_CONFIG_SCHEMA = 'patelrep.developer-harness-v3.supervisor-service'
export const SERVICE_STATUS_SCHEMA = 'patelrep.developer-harness-v3.supervisor-status'
export const SERVICE_MODES = Object.freeze(['serve', 'measure', 'init-custody', 'init-fences'])
export const LIMITS = Object.freeze({ configBytes: 256 * 1024, policyBytes: 2 * 1024 * 1024, closurePaths: 64 })
const REQUIRED = Object.freeze(['policy_pin', 'root', 'schema', 'unit_plan', 'version', 'vm', 'worker_id'])
const OPTIONAL = Object.freeze(['measure_closure_paths', 'policy_bootstrap'])
const TEST_OPTION = /(^|_)test(_|$)|^allow_|launcher|endpoint|^backend$|^clock$/i
const DEPS = Object.freeze(['backend', 'checkIntervalMs', 'clock', 'collect', 'endpointFor', 'launcher'])
const HEX64 = /^[0-9a-f]{64}$/
const WORKER_ID = /^[a-z0-9][a-z0-9-]{0,31}$/
const plain = (x) => x !== null && typeof x === 'object' && !Array.isArray(x) && Object.getPrototypeOf(x) === Object.prototype
const exactKeys = (o, keys) => plain(o) && Object.keys(o).sort().join() === [...keys].sort().join()
// L3: a refusal code never carries a credential-shaped token (a key, an option, an environment-variable name that looks like one)
const CRED = /gh[pousr]_[A-Za-z0-9]{8,}|github_pat_\w{8,}|sk-[A-Za-z0-9-]{8,}|xox[abp]-[\w-]+|[A-Za-z0-9_-]{40,}/g
const shown = (k) => (/^[A-Za-z0-9_.-]{1,40}$/.test(k) && !new RegExp(CRED.source).test(k) ? k : '?')
/** a code that is safe to print and to store: the fixed alphabet (anything else becomes _), bounded; a non-string is SERVICE.UNEXPECTED */
export const fixedCode = (c) => (typeof c === 'string' && c.length > 0 ? c.replace(CRED, 'REDACTED').replace(/[^A-Za-z0-9._:-]/g, '_').slice(0, 120) : 'SERVICE.UNEXPECTED')
const realDir = (p) => { try { const st = lstatSync(p); return st.isDirectory() && !st.isSymbolicLink() } catch { return false } }

/** the root the config names: a local drive-letter path on Windows (never UNC), an absolute path elsewhere (the hermetic tests); normalized, ending in PatelRep/dh3 (infra/layout.mjs) */
export function rootProblem(root, platform = process.platform) {
  if (typeof root !== 'string' || root.length > 240) return true
  if (platform === 'win32') return !DRIVE_PATH.test(root) || path.win32.normalize(root) !== root || root.split('\\').some((s) => s === '.' || s === '..') || !/\\PatelRep\\dh3$/i.test(root)
  return !path.posix.isAbsolute(root) || path.posix.normalize(root) !== root || root.includes('\0') || !/\/PatelRep\/dh3$/.test(root)
}
/**
 * Strict configuration check. @returns {string|null} the fixed refusal code
 * Keys: schema, version(1), root, worker_id, vm{ram_mb,cpus,accel}, policy_pin(64 hex = the signed policy revision), unit_plan{units}, optional policy_bootstrap{revision,sequence[,root_fingerprint]},
 * optional measure_closure_paths (read by `measure` only).
 */
export function serviceConfigProblem(config, { platform = process.platform } = {}) {
  if (!plain(config)) return 'SERVICE.CONFIG_NOT_OBJECT'
  for (const k of Object.keys(config)) if (TEST_OPTION.test(k)) return `SERVICE.CONFIG_TEST_OPTION:${shown(k)}`
  for (const k of Object.keys(config)) if (![...REQUIRED, ...OPTIONAL].includes(k)) return `SERVICE.CONFIG_UNKNOWN_KEY:${shown(k)}`
  for (const k of REQUIRED) if (!Object.hasOwn(config, k)) return `SERVICE.CONFIG_MISSING:${k}`
  const bad = (k) => `SERVICE.CONFIG_INVALID:${k}`
  if (config.schema !== SERVICE_CONFIG_SCHEMA) return bad('schema')
  if (config.version !== 1) return bad('version')
  if (rootProblem(config.root, platform)) return bad('root')
  if (typeof config.worker_id !== 'string' || !WORKER_ID.test(config.worker_id)) return bad('worker_id')
  const vm = config.vm
  if (!exactKeys(vm, ['accel', 'cpus', 'ram_mb']) || !Number.isSafeInteger(vm.ram_mb) || vm.ram_mb < 1024 || vm.ram_mb > 65536 || !Number.isSafeInteger(vm.cpus) || vm.cpus < 1 || vm.cpus > 64 || !['whpx', 'tcg'].includes(vm.accel)) return bad('vm')
  if (typeof config.policy_pin !== 'string' || !HEX64.test(config.policy_pin)) return bad('policy_pin')
  if (!plain(config.unit_plan) || !plain(config.unit_plan.units)) return bad('unit_plan') // the handlers validate each unit (supervisor-handlers.mjs createSupervisorHandlers)
  if (Object.hasOwn(config, 'policy_bootstrap')) {
    const b = config.policy_bootstrap
    const shape = plain(b) && typeof b.revision === 'string' && HEX64.test(b.revision) && Number.isSafeInteger(b.sequence) && b.sequence >= 1 && Object.keys(b).every((k) => ['revision', 'sequence', 'root_fingerprint'].includes(k)) && Object.hasOwn(b, 'revision') && Object.hasOwn(b, 'sequence')
      && (!Object.hasOwn(b, 'root_fingerprint') || (typeof b.root_fingerprint === 'string' && HEX64.test(b.root_fingerprint)))
    if (!shape) return bad('policy_bootstrap')
  }
  if (Object.hasOwn(config, 'measure_closure_paths')) {
    const m = config.measure_closure_paths
    if (!Array.isArray(m) || !m.length || m.length > LIMITS.closurePaths || !m.every((p) => typeof p === 'string' && /^[A-Za-z0-9._/-]{1,200}$/.test(p) && !p.startsWith('/') && !p.split('/').some((s) => !s || s === '..'))) return bad('measure_closure_paths')
  }
  return null
}

/** Every path this entry touches, derived from the root (the config chooses none of them). */
export function servicePaths(root, platform = process.platform) {
  const J = platform === 'win32' ? path.win32.join : path.posix.join
  const dir = J(root, 'service')
  return Object.freeze({ root, dir, policy: J(dir, 'policy.json'), policyState: J(dir, 'policy-state.json'), custody: J(dir, 'custody.json'), status: J(dir, 'status.json'), measure: J(dir, 'measure.json'),
    sealed: J(dir, 'golden-sealed.json'), host: J(dir, 'host'), hostDirs: Object.freeze([J(dir, 'host', 'jobs'), J(dir, 'host', 'candidates')]),
    fences: Object.freeze({ worker_supervisor: J(dir, 'fence-worker_supervisor.json'), review_supervisor: J(dir, 'fence-review_supervisor.json') }) })
}

/** Read a bounded regular file that is not a link, as strict JSON. @returns {{ok:true, value:*}|{ok:false, code:string}} */
export function readStrictJsonFile(file, { maxBytes, unreadable }) {
  let st; try { st = lstatSync(file) } catch { return { ok: false, code: unreadable } }
  if (st.isSymbolicLink() || !st.isFile() || st.size > maxBytes) return { ok: false, code: unreadable }
  let text; try { text = readFileSync(file, 'utf8') } catch { return { ok: false, code: unreadable } }
  const j = parseStrictJson(text, { maxBytes }); return j.ok ? j : { ok: false, code: `${unreadable}:${j.code}` }
}

const GATE = new WeakMap(); const GATE_MS = 60_000
/**
 * M2: the configured root is trusted by syntax only until THIS check: the root must be exactly the RUNNING account's own D3.3 root (`<profile>\\AppData\\Local\\PatelRep\\dh3`; the profile comes from the machine's
 * profile registry for the SID in the process token, not from a config key or LOCALAPPDATA, which an S4U logon may not set), its path chain holds no reparse point, and its DACL is protected and limited to that
 * account, SYSTEM and Administrators ONLY (lead decision: doc 78 §2.2 also lists the owner; the owner's entry must be removed with `accounts.mjs worker-root-plan`, and a root that still grants anyone else is refused with SERVICE.ROOT_GRANTS_OTHER_PRINCIPAL). Every mode runs it before anything is read or written under the root; an init mode
 * therefore refuses to run as any other account. A check made for the same configuration object within a minute is reused (the check spawns PowerShell). @returns {string|null} a refusal code
 */
export function verifyServiceRoot(config, { collect = hostCollectors, platform = process.platform } = {}) {
  const hit = GATE.get(config); if (hit && hit.collect === collect && Date.now() - hit.at < GATE_MS) return hit.code
  const run = () => {
    if (collect === hostCollectors && platform !== 'win32') return 'SERVICE.ROOT_UNSUPPORTED_PLATFORM'
    const running = collect.running(); const P = servicePaths(config.root)
    const first = runningRootProblem({ root: config.root, running, acl: null, facts: null, platform }); if (first === 'SERVICE.ROOT_ACCOUNT_UNKNOWN' || first === 'SERVICE.ROOT_NOT_PROFILE_ROOT') return first
    if (!collect.exists(config.root)) return 'SERVICE.ROOT_MISSING'
    // F3: everything the service executes or trusts, not only the root: service\\, the QEMU directory (its DLLs) and both QEMU binaries, the golden image and its seal (each that exists), with the same rule
    const L = layout(config.root); const W = L.worker(config.worker_id)
    const things = [['service', P.dir], ['qemu_dir', path.dirname(L.qemu)], ['qemu', L.qemu], ['qemu_img', L.qemuImg], ['golden', W.golden], ['seal', P.sealed]].filter(([, p]) => collect.exists(p))
    if (typeof collect.chainOk !== 'function' || !collect.chainOk(things.map(([, p]) => p))) return 'SERVICE.ROOT_UNSAFE:ROOT.PATH_THROUGH_REPARSE_POINT'
    const acl = collect.acl([config.root, ...things.map(([, p]) => p)]); const facts = collect.rootFacts(config.root, { recurse: false })
    if (acl === null || acl === undefined || facts === null || facts === undefined) return 'SERVICE.ROOT_UNREADABLE'
    const q = runningRootProblem({ root: config.root, running, acl, facts, names: ['root', ...things.map(([n]) => n)], platform }); return q && /ROOT\.PRINCIPAL_NOT_ALLOWED/.test(q) ? 'SERVICE.ROOT_GRANTS_OTHER_PRINCIPAL' : q
  }
  let code; try { code = run() } catch { code = 'SERVICE.ROOT_UNREADABLE' }
  GATE.set(config, { at: Date.now(), collect, code }); return code
}

/**
 * C-M2: the configuration is a trust anchor (it names the policy pin and the VM size), so it is read only from `<ProgramFiles>\\PatelRep\\dh3-service\\<name>.json` (ProgramFiles from the system's known-folder, not the
 * environment, and equal to it), a regular file with ONE link, no reparse point on the chain, owned and writable by administrators only for the file and every directory up to and including PatelRep (collectAcl +
 * aclProblems, the rule that protects the owner root). Checked BEFORE the file is parsed, in every mode. @returns {string|null} a refusal code
 */
export function verifyConfigFile(file, { collect = hostCollectors, platform = process.platform, env = process.env } = {}) {
  try {
    if (collect === hostCollectors && platform !== 'win32') return 'SERVICE.CONFIG_UNSUPPORTED_PLATFORM'
    const pf = collect.programFiles(); if (typeof pf !== 'string' || !(platform === 'win32' ? DRIVE_PATH.test(pf) : path.posix.isAbsolute(pf)) || (collect === hostCollectors && String(env.ProgramFiles ?? '').toLowerCase() !== pf.toLowerCase())) return 'SERVICE.CONFIG_PROGRAM_FILES_UNRELIABLE'
    const P = platform === 'win32' ? path.win32 : path.posix; const dir = P.join(pf, 'PatelRep', 'dh3-service'); const norm = (x) => (platform === 'win32' ? P.normalize(x).toLowerCase() : P.normalize(x))
    if (typeof file !== 'string' || norm(P.dirname(file)) !== norm(dir) || !/^[a-z0-9][a-z0-9._-]{0,63}\.json$/.test(P.basename(file))) return 'SERVICE.CONFIG_NOT_IN_SERVICE_DIR'
    const st = lstatSync(file); if (st.isSymbolicLink() || !st.isFile() || st.nlink !== 1) return 'SERVICE.CONFIG_NOT_A_SINGLE_REGULAR_FILE'
    const chain = [file, dir, P.dirname(dir)]; const acl = collect.acl(chain); if (!acl || !Array.isArray(acl.items) || acl.items.length !== chain.length) return 'SERVICE.CONFIG_ACL_UNREADABLE'
    if (collect === hostCollectors && !noReparsePoint(file)) return 'SERVICE.CONFIG_REPARSE_POINT'
    const q = aclProblems(acl.items); return q.length ? `SERVICE.CONFIG_ACL:${q[0].split(':').slice(0, 2).join(':')}` : null
  } catch { return 'SERVICE.CONFIG_ACL_UNREADABLE' }
}

/** C-M2 (golden image): the sealed digest AND the actual image must equal the signed policy's worker.image_sha256 before anything boots; otherwise the sealed digest is withheld (the handlers then refuse the boot). */
export function policyBoundGolden(vm, workerPin) {
  const bound = (g) => (g && g.sealed_sha256 === workerPin?.image_sha256 ? g : { ...g, sealed_sha256: null })
  return Object.freeze({ ...vm, golden: async () => bound(await vm.golden()) })
}

/** Best effort and never creating a directory: the status of this process in `service\status.json` (see the header). */
export function writeStatus(P, state, code, revision) {
  try {
    if (!realDir(P.dir)) return false
    atomicWriteJson(P.status, { schema: SERVICE_STATUS_SCHEMA, version: 1, state, code: code === null ? null : fixedCode(code), revision: revision ?? null, pid: process.pid, at: new Date().toISOString() })
    return true
  } catch { return false }
}

/** @returns {{ok:true, loaded:object, authority:object}|{ok:false, code:string}} steps 2 and 3 of the header: trust root, signed policy, pin, live authority (writes nothing) */
export function loadServicePolicy({ config, trustRoot, P }) {
  const no = (code) => ({ ok: false, code })
  if (!isTrustRoot(trustRoot)) return no('SERVICE.TRUST_ROOT_REFUSED')
  const env = readStrictJsonFile(P.policy, { maxBytes: LIMITS.policyBytes, unreadable: 'SERVICE.POLICY_UNREADABLE' }); if (!env.ok) return no(env.code)
  const loaded = verifyAcceptedSignedPolicy(env.value, { trustRoot, stateFile: P.policyState, bootstrap: config.policy_bootstrap ?? null })
  if (!loaded.ok) return no(fixedCode(`SERVICE.POLICY_REJECTED:${loaded.problems[0]}`))
  if (loaded.policy.revision !== config.policy_pin) return no('SERVICE.POLICY_PIN_MISMATCH')
  const la = liveAuthorityFromPolicy(loaded.policy, { roles: [...SUPERVISOR_ROLES] }); if (!la.ok) return no(fixedCode(`SERVICE.LIVE_AUTHORITY_REFUSED:${la.problems[0]}`))
  return { ok: true, loaded, authority: la.authority }
}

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
  // M1: the policy's expiry is enforced while serving. Every service and handler reads time from this clock, which jumps past any request deadline once the policy has expired (every operation is then
  // refused before a handler runs); a short interval (never one long timer: setTimeout overflows above ~24.8 days, and a sleeping host resumes late) also closes the services and records the refusal.
  const expiresAt = L.loaded.policy.signed.expires_at; const clock = deps.clock ?? Date.now; const base = clock // the REAL clock: expiryGuard refuses explicitly, so no MAX timestamp can reach a journal
  const s = await serveSupervisors({ authority: A, backend, testPlan: config.unit_plan, fenceFiles: P.fences, custodyFile: P.custody, acceptance: null, launcher: deps.launcher ?? null, clock, notAfter: expiresAt,
    ...(deps.endpointFor ? { endpointFor: deps.endpointFor } : {}) })
  if (!s.ok) return refuse(String(s.code ?? '').startsWith('CUSTODY.') ? `SERVICE.CUSTODY_REFUSED:${s.code}` : `SERVICE.SERVE_REFUSED:${s.code}`)
  const c = commitAcceptedPolicy(L.loaded) // ONLY NOW: the stored revision advances after every check passed and the services are up
  if (!c.ok) { try { await s.close() } catch { /* the refusal below stands */ } return refuse(`SERVICE.POLICY_COMMIT_REFUSED:${c.problems[0]}`) }
  const revision = A.revision; writeStatus(P, 'serving', null, revision)
  let timer = null; let done = false
  const stop = async (code) => { if (done) return; done = true; clearInterval(timer); try { await s.close() } finally { writeStatus(P, code === null ? 'stopped' : 'refused', code, revision) } }
  let resolveExpired; const expired = new Promise((r) => { resolveExpired = r })
  timer = setInterval(() => { if (base() > expiresAt) stop('SERVICE.POLICY_EXPIRED').then(() => resolveExpired({ code: 'SERVICE.POLICY_EXPIRED' }), () => resolveExpired({ code: 'SERVICE.POLICY_EXPIRED' })) }, deps.checkIntervalMs ?? 30_000); timer.unref?.()
  return Object.freeze({ ok: true, revision, handlers: s.handlers, expired, ...(c.release_warning ? { release_warning: c.release_warning } : {}), close: () => stop(null) })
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
export function measureRuntime({ config, env = process.env, execPath = process.execPath, execArgv = process.execArgv, version = process.version, deps = {} } = {}) {
  const bad = serviceConfigProblem(config); if (bad) return { ok: false, code: bad }
  const gate = verifyServiceRoot(config, { collect: deps.collect }); if (gate) return { ok: false, code: fixedCode(gate) }
  if (!Object.hasOwn(config, 'measure_closure_paths')) return { ok: false, code: 'SERVICE.MEASURE_NEEDS_CLOSURE_PATHS' }
  // a NAME shaped like a credential (some tools export one) is never printed: it is counted, and the pin must not allow it anyway
  const all = Object.keys(env); const secretShaped = all.filter((n) => secretMaterialProblems(n).length > 0); const names = all.filter((n) => !secretShaped.includes(n)).map((n) => n.toUpperCase()); const values = {}
  for (const [k, v] of Object.entries(env)) if (VALUE_PINNED_ENV.includes(k.toUpperCase())) values[k.toUpperCase()] = String(v)
  const report = { schema: 'patelrep.developer-harness-v3.supervisor-measure', version: 1, node_version: version, exec_path: execPath, exec_sha256: executableDigest(execPath), exec_argv: [...execArgv].map(String),
    env_names: [...new Set(names)].sort(), env_allow_candidate: [...new Set(names.filter((n) => !BASE_ENV_ALLOW.includes(n)))].sort(), env_values: values, secret_shaped_names_omitted: secretShaped.length,
    closure: { paths: config.measure_closure_paths, digest: closureDigest(V3_ROOT, config.measure_closure_paths), hazards: closureHazards(V3_ROOT, config.measure_closure_paths) } }
  const P = servicePaths(config.root)
  if (realDir(P.dir)) { try { atomicWriteJson(P.measure, report) } catch { /* printed anyway */ } }
  return { ok: true, report }
}

/**
 * The whole process behaviour of supervisor-main.mjs, with the trust-root reader injected (supervisor-main passes readInstalledTrustRoot and nothing else).
 * @param {string[]} argv  [config path] or [config path, mode]
 * @returns {Promise<{exit:number, code?:string, out?:object, service?:object}>}  exit 2 + code on a refusal; exit 0 with `service` while serving (the caller keeps the process alive)
 */
export async function runMain(argv, { readTrustRoot, deps = {} } = {}) {
  if (!Array.isArray(argv) || argv.length < 1 || argv.length > 2) return { exit: 2, code: 'SERVICE.USAGE' }
  const mode = argv.length === 2 ? argv[1] : 'serve'
  if (!SERVICE_MODES.includes(mode)) return { exit: 2, code: 'SERVICE.USAGE' }
  const cg = verifyConfigFile(argv[0], { collect: deps.collect }); if (cg) return { exit: 2, code: cg } // C-M2: before the file is parsed, in every mode
  const j = readStrictJsonFile(argv[0], { maxBytes: LIMITS.configBytes, unreadable: 'SERVICE.CONFIG_UNREADABLE' }); if (!j.ok) return { exit: 2, code: j.code }
  const config = j.value; const bad = serviceConfigProblem(config); if (bad) return { exit: 2, code: bad }
  const gate = verifyServiceRoot(config, { collect: deps.collect }); if (gate) return { exit: 2, code: fixedCode(gate) } // M2, in every mode: before a status file or anything else under the root
  const P = servicePaths(config.root)
  const refused = (code) => { writeStatus(P, 'refused', code, null); return { exit: 2, code: fixedCode(code) } }
  if (mode === 'measure' || mode === 'init-custody') { const r = mode === 'measure' ? measureRuntime({ config, deps }) : initCustody({ config, deps }); return r.ok ? { exit: 0, out: r.report ?? r } : { exit: 2, code: r.code } }
  const t = typeof readTrustRoot === 'function' ? readTrustRoot() : { ok: false, code: 'NO_READER' } // the root is read AFTER the configuration was accepted and BEFORE anything else is read
  if (!t?.ok) return refused(`SERVICE.TRUST_ROOT_REFUSED:${fixedCode(t?.code)}`)
  if (mode === 'init-fences') { const r = initFences({ config, trustRoot: t.root, deps }); return r.ok ? { exit: 0, out: r } : { exit: 2, code: r.code } }
  const s = await startService({ config, trustRoot: t.root, deps }); return s.ok ? { exit: 0, service: s } : { exit: 2, code: s.code }
}
