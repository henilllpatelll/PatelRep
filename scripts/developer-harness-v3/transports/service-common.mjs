// Developer Harness V3 (update B) — the start-up checks every service program shares, moved out of service-entry.mjs (the supervisor services' entry, which keeps its own paths, roles and backend) so that the reader program
// (reader/reader-entry.mjs) runs the SAME code and not a copy. What differs per service is a parameter given by the entry module (a constant there), never a configuration key: the configuration schema and its keys, the status
// schema, the things under the account root that service executes or trusts, and the policy roles it serves.
//   strictConfigProblem   exact keys; any test option, retired or unknown key, missing or ill-typed value refuses (`SERVICE.CONFIG_*`)
//   verifyConfigFile      the configuration file's place, link count and administrator-only ACL chain, BEFORE it is parsed
//   verifyAccountRoot     the configured root is exactly the RUNNING account's own root behind a protected DACL, BEFORE anything is read or written under it
//   verifyRoleRoot        the same, and the running account is this machine's own account of that name (a program that may run as one account only)
//   loadPolicyForRoles    no role above the milestone ceiling, owner root, signed policy, accepted-revision store (read only), the owner's pin, the live authority for the given roles
//   writeServiceStatus    the bounded status file (best effort, never creates a directory)
//   runtimeReport         the facts an owner needs to write the signed policy's runtime pin
//   holdService           the end of every start: the accepted revision is stored ONLY after serving, the status, the policy's expiry while serving, the orderly stop
//   runServiceMain        the process behaviour of a main program: usage, configuration, root gate, modes, trust root, serve (one fixed order)
import { lstatSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { DRIVE_PATH, aclProblems, isTrustRoot, noReparsePoint } from '../authority/trust-root.mjs'
import { hostCollectors, runningRootProblem, whoProblem } from '../infra/accounts.mjs'
import { atomicWriteJson } from '../lib/atomic.mjs'
import { commitAcceptedPolicy, verifyAcceptedSignedPolicy } from '../lib/policy-revision-store.mjs'
import { parseStrictJson } from '../lib/strict-json.mjs'
import { secretMaterialProblems } from '../orchestrator/live/custody.mjs'
import { liveAuthorityFromPolicy } from '../orchestrator/live/policy-authority.mjs'
import { BASE_ENV_ALLOW, VALUE_PINNED_ENV, closureDigest, closureHazards, executableDigest } from '../orchestrator/live/trusted-runtime.mjs'
import { ceilingAllows } from '../orchestrator/milestones.mjs'

export const V3_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
/** the file name of a service configuration in `<ProgramFiles>\PatelRep\dh3-service` (also the rule of infra/service-task.mjs, which plans the tasks that name it) */
export const CONFIG_NAME = /^[a-z0-9][a-z0-9._-]{0,63}\.json$/
export const LIMITS = Object.freeze({ configBytes: 256 * 1024, policyBytes: 2 * 1024 * 1024, closurePaths: 64 })
/** one schema for the measure report of every service account: infra/policy-bundle.mjs reads it */
export const MEASURE_SCHEMA = 'patelrep.developer-harness-v3.supervisor-measure'
const TEST_OPTION = /(^|_)test(_|$)|^allow_|launcher|endpoint|^backend$|^clock$/i
const HEX64 = /^[0-9a-f]{64}$/
export const plain = (x) => x !== null && typeof x === 'object' && !Array.isArray(x) && Object.getPrototypeOf(x) === Object.prototype
export const exactKeys = (o, keys) => plain(o) && Object.keys(o).sort().join() === [...keys].sort().join()
// L3: a refusal code never carries a credential-shaped token (a key, an option, an environment-variable name that looks like one)
const CRED = /gh[pousr]_[A-Za-z0-9]{8,}|github_pat_\w{8,}|sk-[A-Za-z0-9-]{8,}|xox[abp]-[\w-]+|[A-Za-z0-9_-]{40,}/g
const shown = (k) => (/^[A-Za-z0-9_.-]{1,40}$/.test(k) && !new RegExp(CRED.source).test(k) ? k : '?')
/** a code that is safe to print and to store: the fixed alphabet (anything else becomes _), bounded; a non-string is SERVICE.UNEXPECTED */
export const fixedCode = (c) => (typeof c === 'string' && c.length > 0 ? c.replace(CRED, 'REDACTED').replace(/[^A-Za-z0-9._:-]/g, '_').slice(0, 120) : 'SERVICE.UNEXPECTED')
export const realDir = (p) => { try { const st = lstatSync(p); return st.isDirectory() && !st.isSymbolicLink() } catch { return false } }

/** the root the config names: a local drive-letter path on Windows (never UNC), an absolute path elsewhere (the hermetic tests); normalized, ending in PatelRep/dh3 (infra/layout.mjs) */
export function rootProblem(root, platform = process.platform) {
  if (typeof root !== 'string' || root.length > 240) return true
  if (platform === 'win32') return !DRIVE_PATH.test(root) || path.win32.normalize(root) !== root || root.split('\\').some((s) => s === '.' || s === '..') || !/\\PatelRep\\dh3$/i.test(root)
  return !path.posix.isAbsolute(root) || path.posix.normalize(root) !== root || root.includes('\0') || !/\/PatelRep\/dh3$/.test(root)
}

/**
 * Strict configuration check. `required` / `optional` = the service's exact keys (always with schema, version, root and policy_pin; policy_bootstrap{revision,sequence[,root_fingerprint]} and measure_closure_paths where the
 * service lists them); `own(config)` = the first service-specific key whose value is not acceptable, or null. @returns {string|null} the fixed refusal code
 */
export function strictConfigProblem(config, { schema, required, optional, own = () => null, platform = process.platform }) {
  if (!plain(config)) return 'SERVICE.CONFIG_NOT_OBJECT'
  for (const k of Object.keys(config)) if (TEST_OPTION.test(k)) return `SERVICE.CONFIG_TEST_OPTION:${shown(k)}`
  for (const k of Object.keys(config)) if (![...required, ...optional].includes(k)) return `SERVICE.CONFIG_UNKNOWN_KEY:${shown(k)}`
  for (const k of required) if (!Object.hasOwn(config, k)) return `SERVICE.CONFIG_MISSING:${k}`
  const bad = (k) => `SERVICE.CONFIG_INVALID:${k}`
  if (config.schema !== schema) return bad('schema')
  if (config.version !== 1) return bad('version')
  if (rootProblem(config.root, platform)) return bad('root')
  const o = own(config); if (o) return bad(o)
  if (typeof config.policy_pin !== 'string' || !HEX64.test(config.policy_pin)) return bad('policy_pin')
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
 * therefore refuses to run as any other account. A check made for the same configuration object within a minute is reused (the check spawns PowerShell).
 * `things(config)` = [[name, path], ...]: everything below the root the service executes or trusts (each that exists is held to the same rule). @returns {string|null} a refusal code
 */
export function verifyAccountRoot(config, { things: thingsOf, collect = hostCollectors, platform = process.platform }) {
  const hit = GATE.get(config); if (hit && hit.collect === collect && hit.thingsOf === thingsOf && Date.now() - hit.at < GATE_MS) return hit.code
  const run = () => {
    if (collect === hostCollectors && platform !== 'win32') return 'SERVICE.ROOT_UNSUPPORTED_PLATFORM'
    const running = collect.running()
    const first = runningRootProblem({ root: config.root, running, acl: null, facts: null, platform }); if (first === 'SERVICE.ROOT_ACCOUNT_UNKNOWN' || first === 'SERVICE.ROOT_NOT_PROFILE_ROOT') return first
    if (!collect.exists(config.root)) return 'SERVICE.ROOT_MISSING'
    const things = thingsOf(config).filter(([, p]) => collect.exists(p))
    if (typeof collect.chainOk !== 'function' || !collect.chainOk(things.map(([, p]) => p))) return 'SERVICE.ROOT_UNSAFE:ROOT.PATH_THROUGH_REPARSE_POINT'
    const acl = collect.acl([config.root, ...things.map(([, p]) => p)]); const facts = collect.rootFacts(config.root, { recurse: false })
    if (acl === null || acl === undefined || facts === null || facts === undefined) return 'SERVICE.ROOT_UNREADABLE'
    const q = runningRootProblem({ root: config.root, running, acl, facts, names: ['root', ...things.map(([n]) => n)], platform }); return q && /ROOT\.PRINCIPAL_NOT_ALLOWED/.test(q) ? 'SERVICE.ROOT_GRANTS_OTHER_PRINCIPAL' : q
  }
  let code; try { code = run() } catch { code = 'SERVICE.ROOT_UNREADABLE' }
  GATE.set(config, { at: Date.now(), collect, thingsOf, code }); return code
}
/** verifyAccountRoot, and this process is this machine's own `account` (infra/accounts.mjs whoProblem). @returns {string|null} a refusal code */
export function verifyRoleRoot(config, { things, account, collect = hostCollectors, platform = process.platform }) {
  const unsafe = verifyAccountRoot(config, { things, collect, platform }); if (unsafe !== null) return unsafe
  try { const stranger = whoProblem(collect.who(), { sid: collect.running().sid, account }); return stranger === null ? null : `SERVICE.${stranger}` } catch { return 'SERVICE.ACCOUNT_UNKNOWN' }
}

/**
 * C-M2: the configuration is a trust anchor (it names the policy pin and, for the worker, the VM size), so it is read only from `<ProgramFiles>\\PatelRep\\dh3-service\\<name>.json` (ProgramFiles from the system's known-folder, not the
 * environment, and equal to it), a regular file with ONE link, no reparse point on the chain, owned and writable by administrators only for the file and every directory up to and including PatelRep (collectAcl +
 * aclProblems, the rule that protects the owner root). Checked BEFORE the file is parsed, in every mode. @returns {string|null} a refusal code
 */
export function verifyConfigFile(file, { collect = hostCollectors, platform = process.platform, env = process.env } = {}) {
  try {
    if (collect === hostCollectors && platform !== 'win32') return 'SERVICE.CONFIG_UNSUPPORTED_PLATFORM'
    const pf = collect.programFiles(); if (typeof pf !== 'string' || !(platform === 'win32' ? DRIVE_PATH.test(pf) : path.posix.isAbsolute(pf)) || (collect === hostCollectors && String(env.ProgramFiles ?? '').toLowerCase() !== pf.toLowerCase())) return 'SERVICE.CONFIG_PROGRAM_FILES_UNRELIABLE'
    const P = platform === 'win32' ? path.win32 : path.posix; const dir = P.join(pf, 'PatelRep', 'dh3-service'); const norm = (x) => (platform === 'win32' ? P.normalize(x).toLowerCase() : P.normalize(x))
    if (typeof file !== 'string' || norm(P.dirname(file)) !== norm(dir) || !CONFIG_NAME.test(P.basename(file))) return 'SERVICE.CONFIG_NOT_IN_SERVICE_DIR'
    const st = lstatSync(file); if (st.isSymbolicLink() || !st.isFile() || st.nlink !== 1) return 'SERVICE.CONFIG_NOT_A_SINGLE_REGULAR_FILE'
    const chain = [file, dir, P.dirname(dir)]; const acl = collect.acl(chain); if (!acl || !Array.isArray(acl.items) || acl.items.length !== chain.length) return 'SERVICE.CONFIG_ACL_UNREADABLE'
    if (collect === hostCollectors && !noReparsePoint(file)) return 'SERVICE.CONFIG_REPARSE_POINT'
    const q = aclProblems(acl.items); return q.length ? `SERVICE.CONFIG_ACL:${q[0].split(':').slice(0, 2).join(':')}` : null
  } catch { return 'SERVICE.CONFIG_ACL_UNREADABLE' }
}

/** Best effort and never creating a directory: the status of this process in `P.status` (inside the service directory `P.dir`). */
export function writeServiceStatus(schema, P, state, code, revision) {
  try {
    if (!realDir(P.dir)) return false
    atomicWriteJson(P.status, { schema, version: 1, state, code: code === null ? null : fixedCode(code), revision: revision ?? null, pid: process.pid, at: new Date().toISOString() })
    return true
  } catch { return false }
}

/** @returns {{ok:true, loaded:object, authority:object}|{ok:false, code:string}} trust root, signed policy (`P.policy`, never older than `P.policyState` records), pin, live authority for `roles` (writes nothing) */
export function loadPolicyForRoles({ config, trustRoot, P, roles }) {
  const no = (code) => ({ ok: false, code })
  const above = roles.find((r) => !ceilingAllows('role', r)); if (above !== undefined) return no(fixedCode(`MILESTONE.ABOVE_CEILING:${above}`)) // doc 94 D6: before anything is read
  if (!isTrustRoot(trustRoot)) return no('SERVICE.TRUST_ROOT_REFUSED')
  const env = readStrictJsonFile(P.policy, { maxBytes: LIMITS.policyBytes, unreadable: 'SERVICE.POLICY_UNREADABLE' }); if (!env.ok) return no(env.code)
  const loaded = verifyAcceptedSignedPolicy(env.value, { trustRoot, stateFile: P.policyState, bootstrap: config.policy_bootstrap ?? null })
  if (!loaded.ok) return no(fixedCode(`SERVICE.POLICY_REJECTED:${loaded.problems[0]}`))
  if (loaded.policy.revision !== config.policy_pin) return no('SERVICE.POLICY_PIN_MISMATCH')
  const la = liveAuthorityFromPolicy(loaded.policy, { roles: [...roles] }); if (!la.ok) return no(fixedCode(`SERVICE.LIVE_AUTHORITY_REFUSED:${la.problems[0]}`))
  return { ok: true, loaded, authority: la.authority }
}

/** The `measure` report: environment NAMES, the values of the five executable-resolution names, the executable and the closure digest of THIS process. A candidate only, never authority. */
export function runtimeReport({ closurePaths, env = process.env, execPath = process.execPath, execArgv = process.execArgv, version = process.version }) {
  // a NAME shaped like a credential (some tools export one) is never printed: it is counted, and the pin must not allow it anyway
  const all = Object.keys(env); const secretShaped = all.filter((n) => secretMaterialProblems(n).length > 0); const names = all.filter((n) => !secretShaped.includes(n)).map((n) => n.toUpperCase()); const values = {}
  for (const [k, v] of Object.entries(env)) if (VALUE_PINNED_ENV.includes(k.toUpperCase())) values[k.toUpperCase()] = String(v)
  return { schema: MEASURE_SCHEMA, version: 1, node_version: version, exec_path: execPath, exec_sha256: executableDigest(execPath), exec_argv: [...execArgv].map(String),
    env_names: [...new Set(names)].sort(), env_allow_candidate: [...new Set(names.filter((n) => !BASE_ENV_ALLOW.includes(n)))].sort(), env_values: values, secret_shaped_names_omitted: secretShaped.length,
    closure: { paths: closurePaths, digest: closureDigest(V3_ROOT, closurePaths), hazards: closureHazards(V3_ROOT, closurePaths) } }
}

/**
 * The `measure` mode of every service: runtimeReport of THIS process, also written to `service\\measure.json` when that folder exists (Task Scheduler gives no console). `entry` = the service's {configProblem, verifyRoot, paths}.
 * @returns {{ok:true, report:object}|{ok:false, code:string}}
 */
export function measureService(entry, { config, env = process.env, execPath = process.execPath, execArgv = process.execArgv, version = process.version, deps = {} } = {}) {
  const bad = entry.configProblem(config); if (bad) return { ok: false, code: bad }
  const gate = entry.verifyRoot(config, { collect: deps.collect }); if (gate) return { ok: false, code: fixedCode(gate) }
  if (!Object.hasOwn(config, 'measure_closure_paths')) return { ok: false, code: 'SERVICE.MEASURE_NEEDS_CLOSURE_PATHS' }
  const report = runtimeReport({ closurePaths: config.measure_closure_paths, env, execPath, execArgv, version }); const P = entry.paths(config.root)
  if (realDir(P.dir)) { try { atomicWriteJson(P.measure, report) } catch { /* printed anyway */ } }
  return { ok: true, report }
}

/**
 * The end of every start, once `served` answers. ONLY NOW the stored revision advances (commitAcceptedPolicy): every check passed and the service is up. A failed commit closes what was served and refuses.
 * M1: the policy's expiry is enforced while serving by a short interval (never one long timer: setTimeout overflows above ~24.8 days, and a sleeping host resumes late) that closes the service and records the refusal.
 * `status(state, code, revision)` writes the status file, `refuse(code)` records and returns a refusal. @returns {Promise<{ok:true, revision:string, expired:Promise<{code:string}>, release_warning?:string, close:()=>Promise<void>}|{ok:false, code:string}>}
 */
export async function holdService({ served, loaded, status, refuse, clock = Date.now, checkIntervalMs = 30_000 }) {
  const c = commitAcceptedPolicy(loaded)
  if (!c.ok) { try { await served.close() } catch { /* the refusal below stands */ } return refuse(`SERVICE.POLICY_COMMIT_REFUSED:${c.problems[0]}`) }
  const revision = loaded.policy.revision; const expiresAt = loaded.policy.signed.expires_at; status('serving', null, revision)
  let timer = null; let done = false
  const stop = async (code) => { if (done) return; done = true; clearInterval(timer); try { await served.close() } finally { status(code === null ? 'stopped' : 'refused', code, revision) } }
  let resolveExpired; const expired = new Promise((r) => { resolveExpired = r })
  timer = setInterval(() => { if (clock() > expiresAt) stop('SERVICE.POLICY_EXPIRED').then(() => resolveExpired({ code: 'SERVICE.POLICY_EXPIRED' }), () => resolveExpired({ code: 'SERVICE.POLICY_EXPIRED' })) }, checkIntervalMs); timer.unref?.()
  return Object.freeze({ ok: true, revision, expired, ...(c.release_warning ? { release_warning: c.release_warning } : {}), close: () => stop(null) })
}

/**
 * The whole process behaviour of a service's main program, with the trust-root reader injected (the program passes readInstalledTrustRoot and nothing else). `entry` = the service's own constants and functions:
 * {modes, configProblem(config), verifyRoot(config, {collect}), paths(root), status(P, state, code, revision), offline: {mode: ({config, deps})}, signed: {mode: ({config, trustRoot, deps})}, start({config, trustRoot, deps})}.
 * `offline` modes never read the owner root. @param {string[]} argv  [config path] or [config path, mode]
 * @returns {Promise<{exit:number, code?:string, out?:object, service?:object}>}  exit 2 + code on a refusal; exit 0 with `service` while serving (the caller keeps the process alive)
 */
export async function runServiceMain(argv, { readTrustRoot, deps = {} }, entry) {
  if (!Array.isArray(argv) || argv.length < 1 || argv.length > 2) return { exit: 2, code: 'SERVICE.USAGE' }
  const mode = argv.length === 2 ? argv[1] : 'serve'
  if (!entry.modes.includes(mode)) return { exit: 2, code: 'SERVICE.USAGE' }
  const cg = verifyConfigFile(argv[0], { collect: deps.collect }); if (cg) return { exit: 2, code: cg } // C-M2: before the file is parsed, in every mode
  const j = readStrictJsonFile(argv[0], { maxBytes: LIMITS.configBytes, unreadable: 'SERVICE.CONFIG_UNREADABLE' }); if (!j.ok) return { exit: 2, code: j.code }
  const config = j.value; const bad = entry.configProblem(config); if (bad) return { exit: 2, code: bad }
  const gate = entry.verifyRoot(config, { collect: deps.collect }); if (gate) return { exit: 2, code: fixedCode(gate) } // M2, in every mode: before a status file or anything else under the root
  const refused = (code) => { entry.status(entry.paths(config.root), 'refused', code, null); return { exit: 2, code: fixedCode(code) } }
  const done = (r) => (r.ok ? { exit: 0, out: r.report ?? r } : { exit: 2, code: r.code })
  if (Object.hasOwn(entry.offline, mode)) return done(await entry.offline[mode]({ config, deps }))
  const t = typeof readTrustRoot === 'function' ? readTrustRoot() : { ok: false, code: 'NO_READER' } // the root is read AFTER the configuration was accepted and BEFORE anything else is read
  if (!t?.ok) return refused(`SERVICE.TRUST_ROOT_REFUSED:${fixedCode(t?.code)}`)
  if (Object.hasOwn(entry.signed, mode)) return done(await entry.signed[mode]({ config, trustRoot: t.root, deps }))
  const s = await entry.start({ config, trustRoot: t.root, deps }); return s.ok ? { exit: 0, service: s } : { exit: 2, code: s.code }
}
