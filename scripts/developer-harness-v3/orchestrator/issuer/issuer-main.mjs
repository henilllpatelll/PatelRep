// Developer Harness V3 (D3.4; Gamma E-5) — issuer process entry point. One process = one identity = one key = one custody ACCOUNT (custody.mjs ISSUER_ROLE_OF_IDENTITY; started by the owner's service manager
// under that account, activation gate G-ISSUER-ACCOUNTS). D3.4 / Gamma development runs it only with test keys, synthetic signed policies and a stub pipe helper.
//
//   node issuer-main.mjs <config.json>
// The config is OWNER-controlled (never in a candidate checkout; it and both state files lie in a folder that only the issuer account and administrators may write) and names: identity, key_id, key_dir, ledger_file (opened READ-ONLY), store_file, signed_policy_file, policy_pin (the signed policy's revision, pinned out of
// band), activation_state_file (the order of the activation records this issuer accepted, a file of its own, never policy_state_file), custody_role, facts_module (absolute path exporting createFacts(config)).
// The issuer checks its own runtime against the runtime pin of the signed policy like the other services (ISSUER.RUNTIME_REFUSED:<code>), before it imports a test module or the facts module.
// The issuer reads the owner's activation record itself and signs nothing while no current record names the milestone of the operation (transports/activation-guard.mjs issuerAdmission). There is NO ipc secret: the process serves its IPC only through
// the policy-pinned native pipe helper, which admits only the policy's controller account (ipc.mjs). The config carries NO trust root (P14, review H2): the owner root is read from the file the owner installed
// (authority/trust-root.mjs readInstalledTrustRoot), never from this configuration (`trust_root` is retired). Test-only, and only with allow_test_keys (which also requires a test- issuer key id): test_trust_root
// {key_id (test-...), public_key}, test_admission_module (absolute path of a module exporting createAdmission(config), a branded stand-in for the activation record), helper_launcher (this Node executable), endpoint_dir (non-Windows).
import { readFileSync } from 'node:fs'
import { fileURLToPath, pathToFileURL } from 'node:url'
import path from 'node:path'
import { commitAcceptedPolicy, verifyAcceptedSignedPolicy } from '../../lib/policy-revision-store.mjs'
import { readInstalledTrustRoot, testTrustRoot } from '../../authority/trust-root.mjs'
import { ISSUER_ROLE_OF_IDENTITY } from '../live/custody.mjs'
import { liveAuthorityFromPolicy } from '../live/policy-authority.mjs'
import { validateRuntime } from '../live/trusted-runtime.mjs'
import { Ledger } from '../ledger/ledger.mjs'
import { openAdmission } from '../../transports/activation-guard.mjs'
import { IssuerCore, OPS } from './issuer-core.mjs'
import { issuerEndpoint, startIssuerServer } from './ipc.mjs'

const fail = (code) => { process.stderr.write(`${code}\n`); process.exit(2) }
const cfgPath = process.argv[2]
if (!cfgPath || process.argv.length !== 3) fail('ISSUER.USAGE')
let cfg; try { cfg = JSON.parse(readFileSync(cfgPath, 'utf8')) } catch { fail('ISSUER.CONFIG_UNREADABLE') }
for (const k of ['identity', 'key_id', 'key_dir', 'ledger_file', 'store_file', 'signed_policy_file', 'policy_pin', 'policy_state_file', 'activation_state_file', 'custody_role', 'facts_module']) if (typeof cfg[k] !== 'string') fail(`ISSUER.CONFIG_MISSING:${k}`)
const samePath = (a, b) => (process.platform === 'win32' ? path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase() : path.resolve(a) === path.resolve(b))
if (samePath(cfg.activation_state_file, cfg.policy_state_file)) fail('ISSUER.ACTIVATION_STATE_NOT_SEPARATE') // the order of the activation records is kept in a file of its own
for (const k of ['ipc_secret_file', 'ipc_path', 'policy_bundle_file', 'trust_root']) if (Object.hasOwn(cfg, k)) fail(`ISSUER.CONFIG_RETIRED:${k}`) // Gamma E-5: no shared secret, no self-chosen endpoint, no unsigned policy
if (/^test-/.test(cfg.key_id) && cfg.allow_test_keys !== true) fail('ISSUER.TEST_KEY_REFUSED')
if ((Object.hasOwn(cfg, 'helper_launcher') || Object.hasOwn(cfg, 'endpoint_dir') || Object.hasOwn(cfg, 'test_admission_module') || Object.hasOwn(cfg, 'test_trust_root')) && cfg.allow_test_keys !== true) fail('ISSUER.TEST_OPTION_REFUSED')
let trustRoot // the root that verifies the signed policy: the owner-installed file, or (allow_test_keys with a test- issuer key only) a branded synthetic test root
if (cfg.allow_test_keys === true) {
  if (!/^test-/.test(cfg.key_id)) fail('ISSUER.TEST_OPTION_REQUIRES_TEST_KEY')
  try { trustRoot = testTrustRoot(cfg.test_trust_root) } catch { fail('ISSUER.TEST_ROOT_REFUSED') }
} else { const installed = readInstalledTrustRoot(); if (!installed.ok) fail(`ISSUER.TRUST_ROOT_REFUSED:${installed.code}`); trustRoot = installed.root }
if (!path.isAbsolute(cfg.facts_module)) fail('ISSUER.FACTS_MODULE_MUST_BE_ABSOLUTE')
if (ISSUER_ROLE_OF_IDENTITY[cfg.identity] !== cfg.custody_role) fail('ISSUER.CUSTODY_ROLE_MISMATCH') // one identity, one account class
let envelope; try { envelope = JSON.parse(readFileSync(cfg.signed_policy_file, 'utf8')) } catch { fail('ISSUER.POLICY_UNREADABLE') }
const loaded = verifyAcceptedSignedPolicy(envelope, { trustRoot, stateFile: cfg.policy_state_file, bootstrap: cfg.policy_bootstrap ?? null }) // Gamma S8 (A1): never an older revision than the last accepted; Track 1: verification writes nothing
if (!loaded.ok) fail(`ISSUER.POLICY_REJECTED:${loaded.problems[0]}`)
if (loaded.policy.revision !== cfg.policy_pin) fail('ISSUER.POLICY_REJECTED:POLICY.REVISION_MISMATCH')
const la = liveAuthorityFromPolicy(loaded.policy, { roles: [cfg.custody_role] }); if (!la.ok) fail(`ISSUER.LIVE_AUTHORITY_REFUSED:${la.problems[0]}`)
if (la.authority.issuerKeyIds[cfg.identity] !== cfg.key_id) fail('ISSUER.KEY_NOT_THE_POLICY_KEY') // Gamma S8 (A3, P12.4): only the key the signed policy names for this identity signs (absent, superseded or revoked ids refused)
const rt = validateRuntime({ pin: la.authority.runtimePin, root: path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..') }); if (!rt.ok) fail(`ISSUER.RUNTIME_REFUSED:${String(rt.problems[0]).split(':')[0]}`) // like the other services: the runtime and the code the signed policy pins, no option switches it off; the code only, never an environment-variable name or option text
// The issuer asks for itself whether an operation may be signed now: the owner's installed activation record, judged under the policy just accepted, with an order state of its own. Without a record it starts and refuses every
// signing operation. A stand-in comes only from a test (allow_test_keys with a test- key, checked above): a module exporting createAdmission(cfg).
let admission
if (Object.hasOwn(cfg, 'test_admission_module')) {
  if (typeof cfg.test_admission_module !== 'string' || !path.isAbsolute(cfg.test_admission_module)) fail('ISSUER.TEST_ADMISSION_REFUSED')
  try { admission = (await import(pathToFileURL(cfg.test_admission_module).href)).createAdmission(cfg) } catch { fail('ISSUER.TEST_ADMISSION_REFUSED') }
} else {
  const opened = openAdmission({ loaded, authority: la.authority, trustRoot, P: { activationState: cfg.activation_state_file }, kind: 'issuer_operation' }); if (!opened.ok) fail(`ISSUER.${opened.code.slice('SERVICE.'.length)}`)
  admission = opened.admission
}
const committed = commitAcceptedPolicy(loaded); if (!committed.ok) fail(`ISSUER.POLICY_REJECTED:${committed.problems[0]}`) // Track 1: the stored revision advances only now, after the pin, the live authority and the key were accepted: a refused start never advances it
if (committed.release_warning) process.stderr.write(`${committed.release_warning}\n`) // the state was committed; only the lock file could not be removed (a dead holder's lock is taken over by the next start)
const { createFacts } = await import(pathToFileURL(cfg.facts_module).href)
const core = new IssuerCore({ identity: cfg.identity, keyId: cfg.key_id, keyDir: cfg.key_dir, ledger: Ledger.openReadOnly(cfg.ledger_file), policy: loaded.policy, facts: createFacts(cfg), storeFile: cfg.store_file })
const srv = await startIssuerServer({ authority: la.authority, role: cfg.custody_role, core, admission, launcher: cfg.helper_launcher ?? null, endpointFor: (h) => issuerEndpoint(h, cfg.endpoint_dir ? { baseDir: cfg.endpoint_dir } : {}) })
if (!srv.ok) { core.close(); fail(`ISSUER.SERVE_REFUSED:${srv.code}`) }
try { await admission.check(OPS[cfg.identity][0]) } catch { /* the first read of the record is only warmed up here: its answer never decides about the start */ }
process.stdout.write(`READY ${cfg.identity}\n`)
const stop = async () => { await srv.close(); core.close(); process.exit(0) }
process.on('SIGTERM', stop); process.on('SIGINT', stop); process.stdin.on?.('end', stop)
