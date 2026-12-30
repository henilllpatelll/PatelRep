// Developer Harness V3 (update B, part 5) — the LIVE ENTRY of the reader service as the `dh3-reader` account runs it (reader-main.mjs is the process wrapper). Counterpart of transports/service-entry.mjs for the supervisors:
// the start-up checks, the end of a start and the process frame are the SAME code (transports/service-common.mjs). Every refusal has ONE fixed code (`SERVICE.*`), the process exits 2 and nothing is served:
//   1. strict CONFIG     exact keys (readerConfigProblem); nothing in it names a path, a key, a repository, a trust root or a test option;
//   2. ACCOUNT, ROOT     this process is this machine's own dh3-reader (whoProblem) and the configured root is exactly its own, behind a protected DACL, before anything under it is read or written;
//   3. TRUST ROOT, POLICY, RUNTIME   the owner-installed root, the signed policy with the owner's pin (never an older revision), this process against the policy's runtime pin;
//   4. STATE             `init` made the four state files and, as its last act, the marker `initialized`; a missing one refuses (the two SQLite stores would otherwise be created empty: a lost acceptance store would make a
//                        used grant usable again; without the marker an init that was cut off is never served), and the checkpoint
//                        store and the revocation witness are for the ledger the policy names;
//   5. SIGNING KEY       the key directory (fixed place, administrator-only parents, readable by this account only) and the key in it, which must be the one the policy names for the reader;
//   6. ACTIVATION        every operation for the controller needs the owner's current activation record, asked by this account itself (activation-guard.mjs openAdmission); without one the service runs and refuses them;
//   7. SERVE             serveReader (reader-service.mjs) with the reader's own issuer, and ONLY THEN the accepted policy revision is committed (holdService).
// WHAT THIS READER CANNOT DO (update B, stated): it has NO ledger and NO candidate repository. Both are objects that refuse every use, so an operation that needs one refuses; `observe_main` needs neither. The reader's
// ledger access and the issuer's controller-facing channel belong to update D (G-ISSUER-INDEPENDENT-FACTS, G-LEDGER-FRESHNESS-WITNESS stay open).
// The acceptance surface exists only while the owner's configuration has `acceptance_baseline` (the commit the grants are for).
import { closeSync, lstatSync, mkdirSync, openSync, rmSync } from 'node:fs'
import { createPublicKey, randomUUID, verify as edVerify } from 'node:crypto'
import path from 'node:path'
import { hostCollectors } from '../../infra/accounts.mjs'
import { atomicWriteJson } from '../../lib/atomic.mjs'
import { ROLE_ACCOUNTS } from '../../orchestrator/live/custody.mjs'
import { validateRuntime } from '../../orchestrator/live/trusted-runtime.mjs'
import { CHECKPOINT_STATE_FILE, CheckpointStore, accountKeyHandle } from '../../orchestrator/issuer/checkpoint-signer.mjs'
import { keyDirAclProblems } from '../../orchestrator/issuer/key-custody.mjs'
import { createReaderGitFacts } from '../../orchestrator/reader/reader-facts.mjs'
import { REPOSITORY_RELEASE_CONTRACT } from '../../orchestrator/release/release-contract.mjs'
import { RevocationWitness } from '../../orchestrator/restore/witness.mjs'
import { AcceptanceCallStore, readAcceptanceRows } from '../acceptance-service.mjs'
import { openAdmission } from '../activation-guard.mjs'
import { V3_ROOT, exactKeys, fixedCode, holdService, loadPolicyForRoles, measureService, plain, realDir, runServiceMain, strictConfigProblem, verifyRoleRoot, writeServiceStatus } from '../service-common.mjs'
import { serveReader } from './reader-service.mjs'

export const READER_SERVICE_SCHEMA = 'patelrep.developer-harness-v3.reader-service'
export const READER_STATUS_SCHEMA = 'patelrep.developer-harness-v3.reader-status'
export const READER_EVIDENCE_SCHEMA = 'patelrep.developer-harness-v3.reader-acceptance-rows'
export const READER_MODES = Object.freeze(['serve', 'measure', 'init', 'evidence'])
const ROLE = 'delivery_verifier'; const ACCOUNT = ROLE_ACCOUNTS[ROLE]
const REQUIRED = Object.freeze(['app_id', 'installation_id', 'policy_pin', 'production_urls', 'root', 'schema', 'version'])
const OPTIONAL = Object.freeze(['acceptance_baseline', 'measure_closure_paths', 'policy_bootstrap'])
const DEPS = Object.freeze(['admission', 'checkIntervalMs', 'clock', 'collect', 'endpointFor', 'fetchImpl', 'launcher'])
const URL_NAMES = Object.freeze(['api', 'ready', 'web'])

const positive = (n) => Number.isSafeInteger(n) && n >= 1
const publicUrl = (u) => { if (typeof u !== 'string' || u.length > 300) return false; try { const x = new URL(u); return x.protocol === 'https:' && !x.username && !x.password } catch { return false } }
/**
 * Strict configuration check. @returns {string|null} the fixed refusal code
 * Keys: schema, version(1), root, policy_pin, app_id and installation_id (the owner's read-only GitHub App), production_urls{api,ready,web} (public identity addresses, https), optional acceptance_baseline (40 hex),
 * policy_bootstrap and measure_closure_paths (read by `measure` only).
 */
export function readerConfigProblem(config, { platform = process.platform } = {}) { return strictConfigProblem(config, { schema: READER_SERVICE_SCHEMA, required: REQUIRED, optional: OPTIONAL, own: ownConfigProblem, platform }) }
function ownConfigProblem(c) {
  if (!positive(c.app_id)) return 'app_id'
  if (!positive(c.installation_id)) return 'installation_id'
  if (!exactKeys(c.production_urls, URL_NAMES) || !URL_NAMES.every((n) => publicUrl(c.production_urls[n]))) return 'production_urls'
  if (Object.hasOwn(c, 'acceptance_baseline') && (typeof c.acceptance_baseline !== 'string' || !/^[0-9a-f]{40}$/.test(c.acceptance_baseline))) return 'acceptance_baseline'
  return null
}

/** Every path below the root this entry touches (the configuration chooses none of them). `appKey` = the App's private key file, which the owner puts there. */
export function readerPaths(root, platform = process.platform) {
  const J = platform === 'win32' ? path.win32.join : path.posix.join
  const dir = J(root, 'service'); const stateDir = J(dir, 'reader')
  return Object.freeze({ root, dir, policy: J(dir, 'policy.json'), policyState: J(dir, 'policy-state.json'), activationState: J(dir, 'activation-state.json'), status: J(dir, 'status.json'), measure: J(dir, 'measure.json'), evidence: J(dir, 'acceptance-rows.json'), appKey: J(dir, 'github-app-key'), stateDir,
    state: Object.freeze({ checkpoints: J(stateDir, CHECKPOINT_STATE_FILE), witness: J(stateDir, 'revocation-witness.json'), issuer: J(stateDir, 'issuer.sqlite'), acceptance: J(stateDir, 'acceptance.sqlite'), initialized: J(stateDir, 'initialized') }) })
}
const readerThings = (config) => { const P = readerPaths(config.root); return [['service', P.dir], ['state', P.stateDir], ['app_key', P.appKey]] }
/** The root gate of every mode: the shared rule for the root, and this process is this machine's own dh3-reader. @returns {string|null} a refusal code */
export const verifyReaderRoot = (config, { collect, platform } = {}) => verifyRoleRoot(config, { things: readerThings, account: ACCOUNT, collect, platform })
export const writeReaderStatus = (P, state, code, revision) => writeServiceStatus(READER_STATUS_SCHEMA, P, state, code, revision)

/** The account's signing key directory: one fixed place (the ceremony of issuer/key-custody.mjs aclPlan prepares and seals it). */
export const readerKeyDir = (programFiles, platform = process.platform) => (platform === 'win32' ? path.win32 : path.posix).join(programFiles, 'PatelRep', 'dh3-keys', ACCOUNT)
/** The custody rule of the key directory, read again at every start: no link, administrator-only parents, nobody but this account and administrators on it. @returns {string|null} */
function keyDirProblem(keyDir, { collect, platform = process.platform }) {
  if (!collect.exists(keyDir)) return 'SERVICE.KEY_DIR_MISSING'
  if (typeof collect.chainOk !== 'function' || !collect.chainOk([keyDir])) return 'SERVICE.KEY_DIR_REPARSE_POINT'
  const up = (platform === 'win32' ? path.win32 : path.posix).dirname; const acl = collect.acl([keyDir, up(keyDir), up(up(keyDir))])
  if (!acl || !Array.isArray(acl.items) || acl.items.length !== 3) return 'SERVICE.KEY_DIR_ACL_UNREADABLE'
  const q = keyDirAclProblems(acl.items, acl.user_sid); return q.length ? `SERVICE.KEY_DIR_ACL:${q[0].split(':').slice(0, 2).join(':')}` : null
}
/** The key in that directory signs, and the policy's public key for the reader verifies it (a statement in a domain of its own: it stands for nothing). @returns {string|null} */
function signingKeyProblem(keyHandle, trusted) {
  const probe = Buffer.from(`patelrep-developer-harness-v3-reader-start-check\n${randomUUID()}`, 'utf8'); const s = keyHandle.sign(probe); if (!s.ok) return s.code
  try { if (edVerify(null, probe, createPublicKey({ key: Buffer.from(trusted.public_key, 'base64'), format: 'der', type: 'spki' }), Buffer.from(s.value, 'base64'))) return null } catch { /* refused below */ }
  return 'KEY.NOT_THE_POLICY_KEY'
}

/** update B: no ledger. Every access throws LEDGER.NOT_READABLE (an issuer operation that needs the ledger then refuses). */
export function unreadableLedger() { const no = () => { throw Object.assign(new Error('LEDGER.NOT_READABLE'), { code: 'LEDGER.NOT_READABLE' }) }; return new Proxy(Object.freeze({}), { get: no, has: no, set: no, ownKeys: no, getOwnPropertyDescriptor: no, defineProperty: no, deleteProperty: no }) }

const singleFile = (f) => { try { const st = lstatSync(f); return st.isFile() && !st.isSymbolicLink() && st.nlink === 1 } catch { return false } }
/** Step 3 of the header (writes nothing). */
function signedRuntime({ config, trustRoot, P }) {
  const L = loadPolicyForRoles({ config, trustRoot, P, roles: [ROLE] }); if (!L.ok) return L
  const rt = validateRuntime({ pin: L.authority.runtimePin, root: V3_ROOT }); return rt.ok ? L : { ok: false, code: fixedCode(`SERVICE.RUNTIME_REFUSED:${String(rt.problems[0]).split(':')[0]}`) } // the code only: never an environment-variable name
}

/**
 * Serve the reader. `deps` is for tests only; reader-main.mjs passes none.
 * @returns {Promise<{ok:true, revision:string, expired:Promise<object>, acceptance:object|null, release_warning?:string, close:()=>Promise<void>}|{ok:false, code:string}>}
 */
export async function startReader({ config, trustRoot, deps = {} } = {}) {
  const bad = readerConfigProblem(config); if (bad) return { ok: false, code: fixedCode(bad) }
  if (!plain(deps) || Object.keys(deps).some((k) => !DEPS.includes(k))) return { ok: false, code: 'SERVICE.DEPS_UNKNOWN' }
  const gate = verifyReaderRoot(config, { collect: deps.collect }); if (gate) return { ok: false, code: fixedCode(gate) } // before anything under the root is read or written, the status file included
  const P = readerPaths(config.root)
  const refuse = (code) => { writeReaderStatus(P, 'refused', code, null); return { ok: false, code: fixedCode(code) } }
  try { return await serve({ config, trustRoot, deps, P, refuse }) } catch { return refuse('SERVICE.UNEXPECTED') }
}
async function serve({ config, trustRoot, deps, P, refuse }) {
  const L = signedRuntime({ config, trustRoot, P }); if (!L.ok) return refuse(L.code)
  const A = L.authority; const { policy } = L.loaded; const ledgerIdentity = A.containment.ledger_identity
  for (const [name, f] of Object.entries(P.state)) if (!singleFile(f)) return refuse(`SERVICE.READER_NOT_INITIALIZED:${name}`)
  let known; try { known = new CheckpointStore(P.stateDir).ledgerIdentity() } catch (e) { return refuse(`SERVICE.CHECKPOINTS_REFUSED:${fixedCode(e?.code)}`) }
  if (known !== ledgerIdentity) return refuse('SERVICE.CHECKPOINTS_REFUSED:WITNESS.LEDGER_IDENTITY_CHANGED')
  const revocationWitness = new RevocationWitness(P.state.witness); const w = revocationWitness.read(ledgerIdentity); if (!w.ok) return refuse(`SERVICE.WITNESS_REFUSED:${w.code}`)
  const collect = deps.collect ?? hostCollectors; const keyDir = readerKeyDir(collect.programFiles()); const kd = keyDirProblem(keyDir, { collect }); if (kd) return refuse(kd)
  const keyId = A.issuerKeyIds[ROLE]; const keyHandle = accountKeyHandle({ keyDir, keyId }); const kp = signingKeyProblem(keyHandle, policy.trusted_keys[keyId]); if (kp) return refuse(`SERVICE.SIGNING_KEY_REFUSED:${kp}`)
  const adm = deps.admission ? { ok: true, admission: deps.admission } : openAdmission({ loaded: L.loaded, authority: A, trustRoot, P }); if (!adm.ok) return refuse(adm.code)
  const clock = deps.clock ?? Date.now
  const s = await serveReader({ authority: A, admission: adm.admission, keyHandle, stateDir: P.stateDir, clock, notAfter: L.loaded.policy.signed.expires_at, launcher: deps.launcher ?? null, ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}), ...(deps.endpointFor ? { endpointFor: deps.endpointFor } : {}),
    config: { repository: REPOSITORY_RELEASE_CONTRACT.repository, appId: config.app_id, installationId: config.installation_id, privateKeyFile: P.appKey, policyPin: A.revision, account: ACCOUNT, runtimeEndpoints: URL_NAMES.map((name) => ({ name, url: config.production_urls[name] })) },
    issuerDeps: { policy, keyDir, ledger: unreadableLedger(), storeFile: P.state.issuer, gitFacts: createReaderGitFacts({ candidate: () => ({ ok: false, code: 'FACTS.NOT_COMPOSED' }) }), revocationWitness },
    acceptance: Object.hasOwn(config, 'acceptance_baseline') ? { policy, storeFile: P.state.acceptance, baseline: config.acceptance_baseline } : null }) // L-3: the acceptance surface judges by the authority's own policy object
  if (!s.ok) return refuse(`SERVICE.SERVE_REFUSED:${s.code}${s.code === 'READER.ASSEMBLY_REFUSED' ? `:${s.problems[0]}` : ''}`)
  const held = await holdService({ served: s, loaded: L.loaded, status: (...a) => writeReaderStatus(P, ...a), refuse, clock, checkIntervalMs: deps.checkIntervalMs }) // ONLY NOW the stored revision advances
  return held.ok ? Object.freeze({ ...held, acceptance: s.acceptance }) : held
}

/**
 * `init`: the reader's state, once. The ledger identity and the revocation keys come from the VERIFIED SIGNED policy only (review M-3). The state folder is made with an exclusive create, so an existing one (complete or not)
 * always refuses, and after a failure only the folder THIS call made is removed. The empty marker `initialized` is made last: a folder without it is the rest of an init that did not finish, and `serve` refuses it.
 */
export function initReader({ config, trustRoot, deps = {} }) {
  const bad = readerConfigProblem(config); if (bad) return { ok: false, code: bad }
  const gate = verifyReaderRoot(config, { collect: deps.collect }); if (gate) return { ok: false, code: fixedCode(gate) }
  const P = readerPaths(config.root)
  const L = signedRuntime({ config, trustRoot, P }); if (!L.ok) return { ok: false, code: L.code } // nothing is written by a process the policy would not run
  if (!realDir(P.dir)) return { ok: false, code: 'SERVICE.SERVICE_DIR_MISSING' }
  try { mkdirSync(P.stateDir) } catch (e) { return { ok: false, code: e?.code === 'EEXIST' ? 'SERVICE.READER_ALREADY_INITIALIZED' : 'SERVICE.INIT_FAILED' } }
  const { revocationKeys, containment: { ledger_identity: ledgerIdentity } } = L.authority
  try {
    CheckpointStore.initialize(P.stateDir, { ledgerIdentity }); RevocationWitness.initialize(P.state.witness, { ledgerIdentity, revocationKeys })
    closeSync(openSync(P.state.issuer, 'wx', 0o600)) // an empty file is an empty database: the issuer makes its tables at its first start
    new AcceptanceCallStore(P.state.acceptance).close()
    closeSync(openSync(P.state.initialized, 'wx', 0o600)) // LAST
  } catch { try { rmSync(P.stateDir, { recursive: true, force: true }) } catch { /* left for the owner: the next init refuses an existing folder */ } return { ok: false, code: 'SERVICE.INIT_FAILED' } }
  return { ok: true, created: [P.stateDir, ...Object.values(P.state)], ledger_identity: ledgerIdentity }
}

/** `measure`: the runtime facts of THIS process for the first policy (service-common.mjs measureService). */
export const measureReader = (o) => measureService({ configProblem: readerConfigProblem, verifyRoot: verifyReaderRoot, paths: readerPaths }, o)

/**
 * `evidence`: this service's own record of every grant call it consumed, also while it serves, written to one file for the owner to copy: the reviewer compares it with the client's unsigned record
 * (ops/acceptance/acceptance-evidence.mjs `serviceRows` = the rows of that grant). It changes no row of the store (opened read-only; SQLite may leave its own -wal and -shm files beside it). A new export replaces the file.
 */
export function exportEvidence({ config, deps = {} }) {
  const bad = readerConfigProblem(config); if (bad) return { ok: false, code: bad }
  const gate = verifyReaderRoot(config, { collect: deps.collect }); if (gate) return { ok: false, code: fixedCode(gate) }
  const P = readerPaths(config.root); if (!singleFile(P.state.acceptance)) return { ok: false, code: 'SERVICE.READER_NOT_INITIALIZED:acceptance' }
  let rows; try { rows = readAcceptanceRows(P.state.acceptance) } catch { return { ok: false, code: 'SERVICE.EVIDENCE_UNREADABLE' } }
  const report = { schema: READER_EVIDENCE_SCHEMA, version: 1, account: ACCOUNT, exported_at: new Date().toISOString(), rows }
  try { atomicWriteJson(P.evidence, report) } catch { return { ok: false, code: 'SERVICE.EVIDENCE_NOT_WRITTEN' } }
  return { ok: true, report }
}

const ENTRY = Object.freeze({ modes: READER_MODES, configProblem: readerConfigProblem, verifyRoot: verifyReaderRoot, paths: readerPaths, status: writeReaderStatus, start: startReader,
  offline: Object.freeze({ measure: measureReader, evidence: exportEvidence }), signed: Object.freeze({ init: initReader }) })
/** The whole process behaviour of reader-main.mjs (service-common.mjs runServiceMain), with the trust-root reader injected (reader-main passes readInstalledTrustRoot and nothing else). */
export const runReader = (argv, { readTrustRoot, deps = {} } = {}) => runServiceMain(argv, { readTrustRoot, deps }, ENTRY)
