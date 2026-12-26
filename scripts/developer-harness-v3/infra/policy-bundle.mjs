// Developer Harness V3 (update A, item 4; gate G-ISSUER-KEYS) — THE BUILDER OF THE FIRST LIVE POLICY BUNDLE. It turns the files the other owner tools write into ONE unsigned `{contract, trusted_keys, parent_revision: null}`.
//
//   node policy-bundle.mjs build --inputs <absolute folder> --out <file> --worker-not-attested
//
// WHERE IT RUNS: on the HOST, by the owner, from the INSTALLED code copy (`<ProgramFiles>\PatelRep\dh3-code\<sha>`): the closure and the transport digests are taken from the tree this file is in, so that tree must be
// the one the services run. The result is a CANDIDATE: it holds public halves, digests and account ids only, it is not signed, and no consumer accepts it. The owner compares the printed revision with the one the signing
// tool shows on the signing device, and signs there (policy-cli sign-policy). This tool has no key, asks for none, and starts no process.
//
// THE INPUT FOLDER holds exactly these entries (anything missing or extra refuses, so a private key left in it refuses too):
//   owner-root.json      the public descriptor root-keygen wrote (unchanged)
//   trusted-keys\*.json  the trusted_keys entries decision-keygen and issuer-keygen generate print: exactly one key for `owner` and one for each issuer role
//   authority-keys\      exactly generation.json, restore_admission.json and revocation.json: the entries ops/custody/authority-keygen.mjs prints, one per authority account
//   runtime\             one or more <service account>.json: the `measure` report of that account (run under its scheduled task), with measure_closure_paths = every code directory (the refusal prints the list)
//   native-helpers.json  the output of `native-helpers.mjs pins`
//   accounts.json        {<account name>: <SID>} for every account of custody.mjs ROLE_ACCOUNTS
//   containment.json     {location, ledger_identity, switch_authority}
//   worker-provisioned.json  the provisioned.json of the worker, unchanged (`dh3 provision` wrote it): the digest of the golden image and the CLI version in it
//
// WHAT IS DERIVED: from this tree, the contract (the reviewed authority-contract.json plus the three owner fields), the owner action, the port and shared transport pins, the role -> account map, the handles, the digest of the
// managed settings that provisioning writes, the isolation constants of the worker, and derived_tasks (OFF: owner decision 2026-12-20, doc 81 §7); from the other inputs, the issuer key ids, the worker SID (accounts.json) and the job helper digest (native-helpers.json).
// WHAT IS CHECKED: the loader's own loadPolicy; the consumers' own checks (validateRuntime over the facts of EACH measured account and THIS tree, provisioningProblems for every role, containmentPathProblem); Node and the
// three helpers are at their exact install locations, compared BEFORE any of these files is opened (a measure report is written by a service account, one of them the worker's: a path it chose must never be opened by the owner's process), and have the pinned
// digests; the ledger identity is a UUID; no test- key id, no expired key, no text of a known secret shape (a pattern check: it does not recognise every encoding of a key).
// ONE RUNTIME PIN FOR EVERY ACCOUNT: the reports must agree on Node, the code closure and every pinned value (a difference refuses and names both accounts); the extra environment names are the union. An account that was not
// measured is not refused here: the summary names the measured ones, and a service whose environment the pin does not cover refuses to start.
// NO WORKER YET: isolation_acceptance_sha256 and egress_policy_sha256 have no definition (attestation facts, gate G-LIVE-ADAPTER), and the contract demands both. --worker-not-attested is therefore REQUIRED: it writes the mark
// of lib/worker-not-attested.mjs into both, worker admission refuses every worker under it, and this tool and the signing tool both say so.
// WHAT IT DOES NOT PROVE: that an SID, a key or a worker digest is the right one (the owner reviews the printed table), that the golden image holds the managed settings of this code (its
// record does not name them), that a report was made by the account its file is named after, or that the accounts and services exist.
import { closeSync, lstatSync, openSync, readFileSync, readdirSync, writeSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { CONTRACT_PATH, LIVE_AUTHORITY_ISSUER_ROLES, buildPolicyBundle, loadPolicy, policyRevision } from '../authority/contract.mjs'
import { parseTrustRootText, trustRootFingerprint } from '../authority/trust-root.mjs'
import { isPlainObject } from '../lib/canonical.mjs'
import { parseStrictJson } from '../lib/strict-json.mjs'
import { ATTESTED_LATER_FIELDS, noWorkerNotice, notAttestedPins } from '../lib/worker-not-attested.mjs'
import { containmentPathProblem } from '../orchestrator/containment/containment.mjs'
import { nativeInstallRoot } from '../orchestrator/exclusion/native-helper-driver.mjs'
import { ROLE_ACCOUNTS, provisioningProblems, secretMaterialProblems } from '../orchestrator/live/custody.mjs'
import { SHARED_TRANSPORT_MODULES, sha256Of } from '../orchestrator/live/reviewed-transports.mjs'
import { BASE_ENV_ALLOW, executableDigest, validateRuntime } from '../orchestrator/live/trusted-runtime.mjs'
import { PORT_TRANSPORT_TABLE } from '../transports/port-table.mjs'
import { NODE_RELATIVE, NODE_SHA256 } from './accounts.mjs'
import { MANAGED_SETTINGS_TEXT } from './cloud-init.mjs'
import { HELPERS } from './native-helpers.mjs'

export const V3_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
/** Fixed exit codes. 0 is the ONLY success. */
export const EXIT = Object.freeze({ BUILT: 0, USAGE: 2, REFUSED: 3, IO: 7 })
export const INPUTS = Object.freeze(['accounts.json', 'authority-keys', 'containment.json', 'native-helpers.json', 'owner-root.json', 'runtime', 'trusted-keys', 'worker-provisioned.json'])
export const MAX_INPUT_BYTES = 256 * 1024
/** The module each kind of port transport is built from (the table names the factory it must export). */
export const ACCOUNT_PORT_MODULE = 'transports/account-port-transport.mjs'
export const LOCAL_PORT_MODULES = Object.freeze({ backup_restore: 'ops/live-recovery-transport.mjs', maintenance_shutdown: 'ops/live-maintenance-transport.mjs' })
const MEASURE_SCHEMA = 'patelrep.developer-harness-v3.supervisor-measure'
const MEASURE_KEYS = ['schema', 'version', 'node_version', 'exec_path', 'exec_sha256', 'exec_argv', 'env_names', 'env_allow_candidate', 'env_values', 'secret_shaped_names_omitted', 'closure']
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/ // the ledger names itself with randomUUID() (orchestrator/ledger/ledger.mjs)
/** Where the owner installs Node and the native helpers on this host. */
export const installedAt = () => ({ nodeFile: path.win32.join(path.win32.dirname(nativeInstallRoot()), NODE_RELATIVE), nodeSha256: NODE_SHA256, helperFile: (ref, file) => path.win32.join(nativeInstallRoot(), ref, file) })
/** The file of each authority key and the one member it holds (ops/custody/authority-keygen.mjs AUTHORITY_ROLES; a test compares the two). */
export const AUTHORITY_KEY_FILES = Object.freeze({ 'generation.json': 'generation_authority', 'restore_admission.json': 'restore_admission_authority', 'revocation.json': 'revocation_authority' })
/** The record infra/provision.mjs writes when the golden image is sealed. */
export const WORKER_RECORD_SCHEMA = 'patelrep.developer-harness-v3.worker-provisioned'
export const NOT_ATTESTED_FLAG = '--worker-not-attested'
const SERVICE_ACCOUNTS = Object.freeze([...new Set(Object.values(ROLE_ACCOUNTS))].sort())

export class BundleError extends Error { constructor(code, detail = null) { super(code); this.code = code; this.detail = detail } }
const refuse = (code, detail = null) => { throw new BundleError(code, detail) }
const exactKeys = (o, keys) => isPlainObject(o) && Object.keys(o).length === keys.length && keys.every((k) => Object.hasOwn(o, k))
const matches = (x, re) => typeof x === 'string' && re.test(x)
const strings = (a) => Array.isArray(a) && a.every((x) => typeof x === 'string')
/** Text from an input file, made safe to print (no control or bidirectional character can move or hide text). */
const safe = (s) => JSON.stringify(String(s)).slice(1, -1).replace(/[^\x20-\x7e]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`).slice(0, 300)
/** The same for the owner's review: complete (nothing the owner signs is cut) and with single backslashes; any other character is shown as <U+....>. */
const full = (s) => String(s).replace(/[^\x20-\x7e]/g, (c) => `<U+${c.charCodeAt(0).toString(16).toUpperCase().padStart(4, '0')}>`)
/** What differs between a list and the list it must be, for a refusal line. */
const difference = (got, want) => `missing: ${want.filter((x) => !got.includes(x)).map(safe).join(', ') || 'none'}; not expected: ${got.filter((x) => !want.includes(x)).slice(0, 10).map(safe).join(', ') || 'none'}`
const sameList = (a, b) => a.length === b.length && a.every((x, i) => x === b[i])

function readText(file, name) {
  let st; try { st = lstatSync(file) } catch { return refuse('INPUT_UNREADABLE', name) }
  if (!st.isFile() || st.size > MAX_INPUT_BYTES) return refuse('INPUT_NOT_A_PLAIN_FILE', name) // a link is not followed
  try { return readFileSync(file, 'utf8') } catch { return refuse('INPUT_UNREADABLE', name) }
}
function readInput(file, name) {
  const text = readText(file, name); if (text.includes('\0')) return refuse('INPUT_NOT_UTF8', `${name}: write it as UTF-8 (in Windows PowerShell: | Out-File -Encoding utf8)`)
  const r = parseStrictJson(text.replace(/^\ufeff/, ''), { maxBytes: MAX_INPUT_BYTES }) // Out-File -Encoding utf8 starts a file with one byte order mark
  if (!r.ok) return refuse('INPUT_INVALID', `${name}: ${r.code}`)
  if (secretMaterialProblems(r.value).length) return refuse('SECRET_IN_INPUT', name)
  return r.value
}
function entries(dir) { try { if (lstatSync(dir).isDirectory()) return readdirSync(dir).sort() } catch { /* refused below */ } return refuse('INPUT_UNREADABLE', 'an input folder is missing, unreadable or a link') }

/** Everything the runtime closure must cover: each entry of the code tree except the tests (they are not installed). */
export const closurePaths = (root = V3_ROOT) => readdirSync(root).filter((n) => n !== 'tests').sort()

/** The transport pins of the code in `root`: the module of each port and the shared modules, by digest. */
export function transportPins(root = V3_ROOT) {
  const digest = (rel) => sha256Of(readFileSync(path.join(root, rel)))
  const moduleOf = (id, t) => (t.kind === 'local' ? LOCAL_PORT_MODULES[id] ?? refuse('PORT_WITHOUT_MODULE', id) : ACCOUNT_PORT_MODULE)
  return {
    ports: Object.fromEntries(Object.entries(PORT_TRANSPORT_TABLE).map(([id, t]) => { const module = moduleOf(id, t); return [id, { module, sha256: digest(module) }] })),
    shared: Object.fromEntries(SHARED_TRANSPORT_MODULES.map((rel) => [rel, digest(rel)])),
  }
}

/** One key for the owner and one for each issuer role, nothing else. @returns {{trusted_keys:object, issuer_keys:object}} */
function readTrustedKeys(dir) {
  const trusted_keys = {}
  for (const f of entries(dir)) {
    if (!f.endsWith('.json')) refuse('INPUTS_NOT_EXACT', `trusted-keys holds ${safe(f)}`)
    const doc = readInput(path.join(dir, f), `trusted-keys/${safe(f)}`); if (!isPlainObject(doc)) refuse('INPUT_INVALID', `trusted-keys/${safe(f)}`)
    for (const [id, k] of Object.entries(doc)) { if (Object.hasOwn(trusted_keys, id)) refuse('KEY_ID_REPEATED', safe(id)); trusted_keys[id] = k }
  }
  const want = ['owner', ...LIVE_AUTHORITY_ISSUER_ROLES].sort(); const got = Object.values(trusted_keys).map((k) => String(isPlainObject(k) ? k.identity : null)).sort()
  if (!sameList(got, want)) refuse('TRUSTED_KEYS_NOT_EXACT', `exactly one key for each of ${want.join(', ')} (${difference(got, want)}; ${got.length} key(s) given)`)
  const idOf = (role) => Object.keys(trusted_keys).find((id) => trusted_keys[id].identity === role)
  return { trusted_keys, issuer_keys: Object.fromEntries(LIVE_AUTHORITY_ISSUER_ROLES.map((r) => [r, idOf(r)])) }
}

/** The three authority keys, each in its own file with its own single member. */
function readAuthorityKeys(dir) {
  const names = entries(dir); const want = Object.keys(AUTHORITY_KEY_FILES); if (!sameList(names, want)) refuse('INPUTS_NOT_EXACT', `authority-keys: ${difference(names, want)}`)
  return Object.fromEntries(Object.entries(AUTHORITY_KEY_FILES).map(([f, member]) => {
    const doc = readInput(path.join(dir, f), `authority-keys/${f}`); if (!exactKeys(doc, [member])) refuse('INPUT_INVALID', `authority-keys/${f} must hold exactly ${member}`)
    return [member, doc[member]]
  }))
}

/** One measure report, judged on its own. @returns {string[]} the environment names it needs beyond the base list */
function checkMeasure(m, at, paths, { nodeFile, nodeSha256 }) {
  if (!exactKeys(m, MEASURE_KEYS) || m.schema !== MEASURE_SCHEMA || m.version !== 1 || !exactKeys(m.closure, ['paths', 'digest', 'hazards']) || ![m.exec_argv, m.env_names, m.env_allow_candidate, m.closure.paths, m.closure.hazards].every(strings) || !isPlainObject(m.env_values)) refuse('RUNTIME_MALFORMED', `${at} is not a measure report`)
  if (m.secret_shaped_names_omitted !== 0) refuse('RUNTIME_SECRET_NAME', `${at}: the measured environment has a variable whose name looks like a credential: the service would refuse to start`)
  if (m.exec_argv.length) refuse('RUNTIME_OPTIONS', `${at}: the service must run without Node options`)
  if (typeof m.exec_path !== 'string' || m.exec_path.toLowerCase() !== nodeFile.toLowerCase()) refuse('RUNTIME_NOT_THE_INSTALLED_NODE', `${at}: the service must run ${nodeFile}`) // before anything opens that path
  if (m.exec_sha256 !== nodeSha256) refuse('RUNTIME_NOT_THE_PINNED_NODE', at)
  if (!sameList([...m.closure.paths].sort(), paths)) refuse('CLOSURE_NOT_COMPLETE', `${at}: measure_closure_paths must be exactly ${JSON.stringify(paths)}`)
  const env_allow = m.env_names.filter((n) => !BASE_ENV_ALLOW.includes(n))
  if (!Object.keys(m.env_values).every((n) => m.env_names.includes(n)) || !sameList([...m.env_allow_candidate].sort(), [...env_allow].sort())) refuse('RUNTIME_MALFORMED', `the environment names of ${at} do not agree with each other`)
  return env_allow
}

/** One runtime pin for every service account, accepted only when the services' own check (validateRuntime) passes over the facts of each measured account and this code tree. @returns {{pin:object, measured:string[]}} */
function runtimePin(dir, { root, nodeFile, nodeSha256 }) {
  const paths = closurePaths(root); const reports = []
  for (const f of entries(dir)) {
    const account = SERVICE_ACCOUNTS.find((a) => f === `${a}.json`); if (!account) refuse('INPUTS_NOT_EXACT', `runtime holds ${safe(f)}: every file there is <service account>.json`)
    const at = `runtime/${f}`; const m = readInput(path.join(dir, f), at); reports.push({ account, at, m, env_allow: checkMeasure(m, at, paths, { nodeFile, nodeSha256 }) })
  }
  if (!reports.length) refuse('INPUTS_NOT_EXACT', 'runtime holds no measure report')
  const [first] = reports; const values = new Map()
  const same = (what, one, a, two, b) => { if (a !== b) refuse('RUNTIME_DIFFERS', `${what}: ${one} and ${two} measured different values; one policy pins one value for every account`) }
  for (const { account, m } of reports) {
    same('Node version', first.account, first.m.node_version, account, m.node_version)
    same('code closure digest', first.account, first.m.closure.digest, account, m.closure.digest) // validateRuntime reads the tree, never the digest a report states
    for (const [n, value] of Object.entries(m.env_values)) { const seen = values.get(n) ?? { account, value }; same(`environment value ${safe(n)}`, seen.account, seen.value, account, value); values.set(n, seen) }
  }
  const pin = { node_version: first.m.node_version, exec_path: first.m.exec_path, exec_sha256: first.m.exec_sha256, exec_argv: [], env_allow: [...new Set(reports.flatMap((r) => r.env_allow))].sort(), env_values: Object.fromEntries([...values].map(([n, v]) => [n, v.value])), closure: { paths, digest: first.m.closure.digest } }
  for (const { at, m } of reports) {
    const env = Object.fromEntries(m.env_names.map((n) => [n, m.env_values[n] ?? '']))
    const r = validateRuntime({ pin, root, env, execArgv: m.exec_argv, version: m.node_version, execPath: m.exec_path })
    if (!r.ok) refuse('RUNTIME_REFUSED', `${at}: ${r.problems.slice(0, 5).map(safe).join(' | ')}`)
  }
  return { pin, measured: reports.map((r) => r.account) }
}

/** The worker facts of the provisioning record, and the managed settings digest of the text the same code writes into the guest. */
function workerFacts(r) {
  if (!isPlainObject(r) || r.schema !== WORKER_RECORD_SCHEMA || !matches(r.golden_sha256, /^[0-9a-f]{64}$/) || !matches(r.claude_version, /^\d+\.\d+\.\d+$/)) refuse('INPUT_INVALID', 'worker-provisioned.json is not the provisioned.json of a worker')
  return { image_sha256: r.golden_sha256, ...notAttestedPins(), managed_settings_sha256: sha256Of(Buffer.from(MANAGED_SETTINGS_TEXT, 'utf8')), cli_version: r.claude_version }
}

function accountRecord(a) {
  if (!exactKeys(a, SERVICE_ACCOUNTS)) refuse('ACCOUNTS_NOT_EXACT', isPlainObject(a) ? difference(Object.keys(a), SERVICE_ACCOUNTS) : null)
  return { controller_sid: a['dh3-controller'], roles: Object.fromEntries(Object.entries(ROLE_ACCOUNTS).map(([role, account]) => [role, { account, sid: a[account], handle_id: role.replaceAll('_', '-') }])) }
}

/**
 * Build the first live policy bundle from the input folder. Reads only; every refusal is a BundleError with a fixed code.
 * @param {{inputs:string, workerNotAttested:boolean, now?:number, root?:string, installed?:object}} o  `workerNotAttested` must be true (header, NO WORKER YET); `root` and `installed` are test seams; the command line has no option for them
 * @returns {{bundle:object, revision:string, contractSha256:string, measured:string[]}}
 */
export function buildFirstPolicy({ inputs, workerNotAttested, now = Date.now(), root = V3_ROOT, installed = installedAt() }) {
  if (workerNotAttested !== true) refuse('WORKER_NOT_ATTESTED', `${ATTESTED_LATER_FIELDS.join(' and ')} have no definition yet: only a policy that admits no worker can be built, with ${NOT_ATTESTED_FLAG}`)
  const names = entries(inputs); if (!sameList(names, INPUTS)) refuse('INPUTS_NOT_EXACT', difference(names, INPUTS))
  const input = (name) => readInput(path.join(inputs, name), name)
  const ownerRoot = parseTrustRootText(readText(path.join(inputs, 'owner-root.json'), 'owner-root.json')); if (!ownerRoot.ok) refuse('OWNER_ROOT_INVALID', ownerRoot.code)
  const { trusted_keys, issuer_keys } = readTrustedKeys(path.join(inputs, 'trusted-keys'))
  const authorityKeys = readAuthorityKeys(path.join(inputs, 'authority-keys'))
  const helpers = input('native-helpers.json'); if (!exactKeys(helpers, ['ok', 'reviewed_ref', 'record_sha256', 'native_helpers', 'worker']) || helpers.ok !== true || !isPlainObject(helpers.native_helpers)) refuse('INPUT_INVALID', 'native-helpers.json is not the output of native-helpers.mjs pins')
  if (!/^[0-9a-f]{40}$/.test(helpers.reviewed_ref)) refuse('INPUT_INVALID', 'native-helpers.json: reviewed_ref')
  for (const h of HELPERS) { const at = installed.helperFile(helpers.reviewed_ref, h.file); if (helpers.native_helpers[h.id]?.path !== at) refuse('HELPER_NOT_AT_INSTALL_LOCATION', `${h.id} must be ${at}`) } // before anything opens a helper path
  const worker = workerFacts(input('worker-provisioned.json'))
  const accounts = accountRecord(input('accounts.json'))
  const containment = input('containment.json')
  const runtime = runtimePin(path.join(inputs, 'runtime'), { root, ...installed })

  const contractBytes = readFileSync(CONTRACT_PATH)
  const contract = parseStrictJson(contractBytes.toString('utf8')).value
  contract.owner_root_of_trust = { key_id: ownerRoot.key_id, alg: 'ed25519', public_key: ownerRoot.public_key }
  contract.owner_actions = { release_reservation_disposition: { issuer: 'owner', single_use: true } }
  contract.live_authority = {
    ...authorityKeys, issuer_keys, runtime: runtime.pin, native_helpers: helpers.native_helpers, containment, transports: transportPins(root),
    worker: { ...worker, worker_account_sid: accounts.roles.worker_supervisor.sid, native_job_helper_sha256: helpers.native_helpers.job?.sha256, setting_sources: '', strict_mcp_config: true },
    accounts, derived_tasks: { enabled: false, max_depth: 0, max_per_incident: 0, scope: 'root_original_exact' },
  }
  const bundle = buildPolicyBundle({ contract, trusted_keys, parent_revision: null })
  let revision; try { revision = policyRevision(bundle) } catch { return refuse('BUNDLE_INVALID', 'the bundle cannot be canonicalised') }
  const loaded = loadPolicy(bundle, revision); if (!loaded.ok) refuse('BUNDLE_INVALID', loaded.problems.slice(0, 5).map(safe).join(' | '))

  // From here every member has the loader's shape. What a consumer would refuse later is refused now, before the owner signs.
  const provisioning = provisioningProblems(accounts, Object.keys(ROLE_ACCOUNTS)); if (provisioning.length) refuse('ACCOUNTS_REFUSED', provisioning.join(' | '))
  const cp = containmentPathProblem(containment.location); if (cp) refuse('CONTAINMENT_REFUSED', cp)
  if (!UUID.test(containment.ledger_identity)) refuse('LEDGER_IDENTITY_INVALID', 'ledger_identity is the UUID of the ledger')
  const la = contract.live_authority; const keyIds = [...Object.keys(trusted_keys), ...la.revocation_authority.keys.map((k) => k.key_id), la.generation_authority.key_id, la.restore_admission_authority.key_id]
  if (new Set(keyIds).size !== keyIds.length) refuse('KEY_ID_REPEATED', 'one key id names two keys')
  for (const id of keyIds) if (id.startsWith('test-')) refuse('TEST_KEY', safe(id))
  for (const [id, k] of Object.entries(trusted_keys)) if (Date.parse(k.not_after) <= now) refuse('KEY_EXPIRED', safe(id))
  for (const [name, h] of Object.entries(la.native_helpers)) if (executableDigest(h.path) !== h.sha256) refuse('HELPER_NOT_INSTALLED', `${name}: no file with the pinned digest at ${safe(h.path)}`)
  return { bundle, revision, contractSha256: sha256Of(contractBytes), measured: runtime.measured }
}

/** What the owner reviews before signing: every value that came from an input, next to the name it has in the policy. */
export function summaryLines({ bundle, revision, contractSha256, measured }) {
  const c = bundle.contract; const la = c.live_authority; const key = (id, spki) => `${safe(id)} | sha256 ${trustRootFingerprint(spki)}`
  return [
    '================ UNSIGNED POLICY CANDIDATE ================',
    `REVISION        ${revision}`,
    'PARENT          (none: first policy, sequence 1)',
    `OWNER ROOT      ${key(c.owner_root_of_trust.key_id, c.owner_root_of_trust.public_key)}`,
    `REVIEWED CONTRACT SHA256 ${contractSha256}`,
    'TRUSTED KEYS (key id | sha256 of the DER key | identity | valid from | valid to)',
    ...Object.entries(bundle.trusted_keys).map(([id, k]) => `  ${key(id, k.public_key)} | ${k.identity} | ${safe(k.not_before)} | ${safe(k.not_after)}`),
    'AUTHORITY KEYS',
    ...la.revocation_authority.keys.map((k) => `  revocation | ${key(k.key_id, k.spki)}`),
    `  generation | ${key(la.generation_authority.key_id, la.generation_authority.spki)}`,
    `  restore admission | ${key(la.restore_admission_authority.key_id, la.restore_admission_authority.spki)}`,
    'ACCOUNTS',
    ...[...new Set(Object.values(la.accounts.roles).map((r) => `  ${r.account} | ${r.sid}`))].sort(),
    `RUNTIME         Node ${la.runtime.node_version} at ${full(la.runtime.exec_path)}`,
    `  sha256 ${la.runtime.exec_sha256}`,
    `  code closure ${la.runtime.closure.digest} over ${la.runtime.closure.paths.join(', ')}`,
    `  measured by ${measured.join(', ')} (a service whose environment differs refuses to start)`,
    `  extra environment names allowed: ${la.runtime.env_allow.map(full).join(', ') || 'none'}`,
    ...Object.entries(la.runtime.env_values).flatMap(([k, x]) => (k === 'PATH' ? [`  PATH, one entry per line:`, ...x.split(path.delimiter).map((p) => `    ${full(p)}`)] : [`  ${full(k)} = ${full(x)}`])),
    'NATIVE HELPERS',
    ...Object.entries(la.native_helpers).map(([k, h]) => `  ${k} | ${h.sha256} | ${full(h.path)}`),
    'WORKER',
    ...Object.entries(la.worker).map(([k, x]) => `  ${k} = ${full(x) || '(empty)'}`),
    ...noWorkerNotice(la.worker),
    `CONTAINMENT     ${full(la.containment.location)} | ledger ${la.containment.ledger_identity} | switch authority ${la.containment.switch_authority}`,
    `TRANSPORTS      ${Object.keys(la.transports.ports).length} ports and ${Object.keys(la.transports.shared).length} shared modules, digests taken from this code copy`,
    'FORWARD FIXES   off',
    '===========================================================',
    'Not signed. It activates nothing. Compare the revision with the one the signing tool shows before you type the phrase there.',
  ]
}

/** @returns {number} the exit code. Human text goes to stderr; stdout carries only the revision. */
export function main(argv, { stdout = process.stdout, stderr = process.stderr, ...seams } = {}) {
  const say = (s) => stderr.write(`${s}\n`)
  const no = (code, exit, detail = null) => { say(`REFUSED POLICY_BUNDLE.${code}`); if (detail) say(`  ${detail}`); return exit }
  const [sub, ...all] = argv; const rest = all.filter((a) => a !== NOT_ATTESTED_FLAG); const flags = all.length - rest.length; const o = Object.fromEntries([[rest[0], rest[1]], [rest[2], rest[3]]])
  if (sub !== 'build' || flags > 1 || rest.length !== 4 || !exactKeys(o, ['--inputs', '--out']) || !path.isAbsolute(o['--inputs']) || !o['--out']) return no('USAGE', EXIT.USAGE, `build --inputs <absolute folder> --out <file> ${NOT_ATTESTED_FLAG}`)
  let r; try { r = buildFirstPolicy({ inputs: o['--inputs'], workerNotAttested: flags === 1, ...seams }) } catch (e) { return e instanceof BundleError ? no(e.code, EXIT.REFUSED, e.detail) : no('INTERNAL', EXIT.IO) }
  try { const fd = openSync(o['--out'], 'wx'); try { writeSync(fd, `${JSON.stringify(r.bundle, null, 2)}\n`) } finally { closeSync(fd) } } catch { return no('OUTPUT_NOT_WRITTEN', EXIT.IO, 'the output file exists or cannot be written; this tool never overwrites') }
  for (const l of summaryLines(r)) say(l)
  stdout.write(`${r.revision}\n`)
  return EXIT.BUILT
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exitCode = main(process.argv.slice(2))
