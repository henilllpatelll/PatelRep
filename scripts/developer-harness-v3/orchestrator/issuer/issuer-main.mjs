// Developer Harness V3 (D3.4; Gamma E-5) — issuer process entry point. One process = one identity = one key = one custody ACCOUNT (custody.mjs ISSUER_ROLE_OF_IDENTITY; started by the owner's service manager
// under that account, activation gate G-ISSUER-ACCOUNTS). D3.4 / Gamma development runs it only with test keys, synthetic signed policies and a stub pipe helper.
//
//   node issuer-main.mjs <config.json>
// The config is OWNER-controlled (never in a candidate checkout) and names: identity, key_id, key_dir, ledger_file (opened READ-ONLY), store_file, signed_policy_file, trust_root {key_id, public_key} (pinned out of
// band), policy_pin (the signed policy's revision, pinned out of band), custody_role, facts_module (absolute path exporting createFacts(config)). There is NO ipc secret: the process serves its IPC only through
// the policy-pinned native pipe helper, which admits only the policy's controller account (ipc.mjs). Test-only, and only with allow_test_keys: helper_launcher (this Node executable), endpoint_dir (non-Windows).
import { readFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import path from 'node:path'
import { commitAcceptedPolicy, verifyAcceptedSignedPolicy } from '../../lib/policy-revision-store.mjs'
import { ISSUER_ROLE_OF_IDENTITY } from '../live/custody.mjs'
import { liveAuthorityFromPolicy } from '../live/policy-authority.mjs'
import { Ledger } from '../ledger/ledger.mjs'
import { IssuerCore } from './issuer-core.mjs'
import { issuerEndpoint, startIssuerServer } from './ipc.mjs'

const fail = (code) => { process.stderr.write(`${code}\n`); process.exit(2) }
const cfgPath = process.argv[2]
if (!cfgPath || process.argv.length !== 3) fail('ISSUER.USAGE')
let cfg; try { cfg = JSON.parse(readFileSync(cfgPath, 'utf8')) } catch { fail('ISSUER.CONFIG_UNREADABLE') }
for (const k of ['identity', 'key_id', 'key_dir', 'ledger_file', 'store_file', 'signed_policy_file', 'policy_pin', 'policy_state_file', 'custody_role', 'facts_module']) if (typeof cfg[k] !== 'string') fail(`ISSUER.CONFIG_MISSING:${k}`)
for (const k of ['ipc_secret_file', 'ipc_path', 'policy_bundle_file']) if (Object.hasOwn(cfg, k)) fail(`ISSUER.CONFIG_RETIRED:${k}`) // Gamma E-5: no shared secret, no self-chosen endpoint, no unsigned policy
if (/^test-/.test(cfg.key_id) && cfg.allow_test_keys !== true) fail('ISSUER.TEST_KEY_REFUSED')
if ((Object.hasOwn(cfg, 'helper_launcher') || Object.hasOwn(cfg, 'endpoint_dir')) && cfg.allow_test_keys !== true) fail('ISSUER.TEST_OPTION_REFUSED')
if (!path.isAbsolute(cfg.facts_module)) fail('ISSUER.FACTS_MODULE_MUST_BE_ABSOLUTE')
if (ISSUER_ROLE_OF_IDENTITY[cfg.identity] !== cfg.custody_role) fail('ISSUER.CUSTODY_ROLE_MISMATCH') // one identity, one account class
let envelope; try { envelope = JSON.parse(readFileSync(cfg.signed_policy_file, 'utf8')) } catch { fail('ISSUER.POLICY_UNREADABLE') }
const loaded = verifyAcceptedSignedPolicy(envelope, { trustRoot: cfg.trust_root, stateFile: cfg.policy_state_file, bootstrap: cfg.policy_bootstrap ?? null }) // Gamma S8 (A1): never an older revision than the last accepted; Track 1: verification writes nothing
if (!loaded.ok) fail(`ISSUER.POLICY_REJECTED:${loaded.problems[0]}`)
if (loaded.policy.revision !== cfg.policy_pin) fail('ISSUER.POLICY_REJECTED:POLICY.REVISION_MISMATCH')
const la = liveAuthorityFromPolicy(loaded.policy, { roles: [cfg.custody_role] }); if (!la.ok) fail(`ISSUER.LIVE_AUTHORITY_REFUSED:${la.problems[0]}`)
if (la.authority.issuerKeyIds[cfg.identity] !== cfg.key_id) fail('ISSUER.KEY_NOT_THE_POLICY_KEY') // Gamma S8 (A3, P12.4): only the key the signed policy names for this identity signs (absent, superseded or revoked ids refused)
const committed = commitAcceptedPolicy(loaded); if (!committed.ok) fail(`ISSUER.POLICY_REJECTED:${committed.problems[0]}`) // Track 1: the stored revision advances only now, after the pin, the live authority and the key were accepted: a refused start never advances it
if (committed.release_warning) process.stderr.write(`${committed.release_warning}\n`) // the state was committed; only the lock file could not be removed (a dead holder's lock is taken over by the next start)
const { createFacts } = await import(pathToFileURL(cfg.facts_module).href)
const core = new IssuerCore({ identity: cfg.identity, keyId: cfg.key_id, keyDir: cfg.key_dir, ledger: Ledger.openReadOnly(cfg.ledger_file), policy: loaded.policy, facts: createFacts(cfg), storeFile: cfg.store_file })
const srv = await startIssuerServer({ authority: la.authority, role: cfg.custody_role, core, launcher: cfg.helper_launcher ?? null, endpointFor: (h) => issuerEndpoint(h, cfg.endpoint_dir ? { baseDir: cfg.endpoint_dir } : {}) })
if (!srv.ok) { core.close(); fail(`ISSUER.SERVE_REFUSED:${srv.code}`) }
process.stdout.write(`READY ${cfg.identity}\n`)
const stop = async () => { await srv.close(); core.close(); process.exit(0) }
process.on('SIGTERM', stop); process.on('SIGINT', stop); process.stdin.on?.('end', stop)
