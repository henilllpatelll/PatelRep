// Gamma E-3 test support — SYNTHETIC signed policies only. Every call makes a fresh owner root, fresh authority keys and placeholder pins; nothing here is, or can stand for, a real owner key, account or pin.
import { generateKeyPairSync, sign } from 'node:crypto'
import { MAX_POLICY_TTL_MS, SIGNED_POLICY_SCHEMA, SIGNED_POLICY_VERSION, buildPolicyBundle, loadContractFile, loadSignedPolicy, policyRevision, policySigningMessage } from '../../authority/contract.mjs'
import { testTrustRoot } from '../../authority/trust-root.mjs'
import { makeKeys } from '../helpers.mjs'

export const sid = (n) => `S-1-5-21-1000-2000-3000-${1000 + n}`
export const keyPair = () => { const k = generateKeyPairSync('ed25519'); return { privateKey: k.privateKey, spki: k.publicKey.export({ type: 'spki', format: 'der' }).toString('base64') } }
const hex = (c) => c.repeat(64)
export const SYNTH_ACCOUNTS = Object.freeze({ controller_sid: sid(1), roles: Object.freeze({
  worker_supervisor: Object.freeze({ account: 'dh3-worker', sid: sid(2), handle_id: 'worker-supervisor' }), review_supervisor: Object.freeze({ account: 'dh3-worker', sid: sid(2), handle_id: 'review-supervisor' }),
  delivery_verifier: Object.freeze({ account: 'dh3-reader', sid: sid(3), handle_id: 'reader' }), publisher: Object.freeze({ account: 'dh3-publisher', sid: sid(4), handle_id: 'publisher' }),
  merge: Object.freeze({ account: 'dh3-merger', sid: sid(5), handle_id: 'merger' }), production_release: Object.freeze({ account: 'dh3-releaser', sid: sid(6), handle_id: 'releaser' }),
  production_recovery: Object.freeze({ account: 'dh3-recovery', sid: sid(7), handle_id: 'recovery' }), controller: Object.freeze({ account: 'dh3-controller', sid: sid(1), handle_id: 'controller' }),
  notifier: Object.freeze({ account: 'dh3-notifier', sid: sid(8), handle_id: 'notifier' }),
  // Gamma E-5 (AC-2): the six issuer custody classes, each its own account
  issuer_tests: Object.freeze({ account: 'dh3-iss-tests', sid: sid(9), handle_id: 'iss-tests' }), issuer_independent_review: Object.freeze({ account: 'dh3-iss-review', sid: sid(10), handle_id: 'iss-review' }),
  issuer_security_review: Object.freeze({ account: 'dh3-iss-security', sid: sid(11), handle_id: 'iss-security' }), issuer_generation: Object.freeze({ account: 'dh3-iss-generation', sid: sid(12), handle_id: 'iss-generation' }),
  issuer_restore_admission: Object.freeze({ account: 'dh3-iss-restore', sid: sid(13), handle_id: 'iss-restore' }), issuer_revocation: Object.freeze({ account: 'dh3-iss-revocation', sid: sid(14), handle_id: 'iss-revocation' }),
  // Track 1: task_ingress and trusted_publisher issuer custody classes (their own accounts, never dh3-publisher)
  issuer_task_ingress: Object.freeze({ account: 'dh3-iss-ingress', sid: sid(16), handle_id: 'iss-ingress' }), issuer_trusted_publisher: Object.freeze({ account: 'dh3-iss-publication', sid: sid(17), handle_id: 'iss-publication' }),
  // Gamma E-13: the owner-run acceptance principal (its own account; it owns no port)
  acceptance_client: Object.freeze({ account: 'dh3-acceptance', sid: sid(15), handle_id: 'acceptance' }) }) })
const { merge: _merge, production_release: _release, production_recovery: _recovery, ...m1Roles } = SYNTH_ACCOUNTS.roles
/** The accounts a policy within milestone ceiling M1 provisions (doc 94 D6): SYNTH_ACCOUNTS without the three roles above it, named here one by one and not computed by the code under test. */
export const M1_ACCOUNTS = Object.freeze({ controller_sid: SYNTH_ACCOUNTS.controller_sid, roles: Object.freeze(m1Roles) })
/** The 15 roles of M1, written out and not derived: a start test under M1_ACCOUNTS proves that the policy it used has exactly these and none of the three above the ceiling. */
export const M1_ROLE_NAMES = Object.freeze(['acceptance_client', 'controller', 'delivery_verifier', 'issuer_generation', 'issuer_independent_review', 'issuer_restore_admission', 'issuer_revocation', 'issuer_security_review', 'issuer_task_ingress', 'issuer_tests', 'issuer_trusted_publisher', 'notifier', 'publisher', 'review_supervisor', 'worker_supervisor'])
const PORTS = ['session_execution', 'review_execution', 'worker_lifecycle', 'worker_git', 'worker_tests', 'owner_notifier', 'remote_reader', 'publisher', 'ci_observer', 'staging_observer', 'merger', 'release_range', 'releaser', 'recovery', 'production_reader', 'backup_restore', 'evidence_capture', 'maintenance_shutdown']
const LOCAL = { backup_restore: 'ops/live-recovery-transport.mjs', maintenance_shutdown: 'ops/live-maintenance-transport.mjs' }
const ROOT_DIR = process.platform === 'win32' ? 'C:\\dh3' : '/opt/dh3'
const at = (...p) => [ROOT_DIR, ...p].join(process.platform === 'win32' ? '\\' : '/')

/**
 * A complete synthetic live authority. `transportPins` / `runtime` / `worker` / `accounts` may be supplied by a test that needs real digests (e.g. a registry fixture); everything else is a placeholder.
 * @returns {{liveAuthority:object, authorityKeys:{revocation:object[], generation:object, restore:object}}}
 */
export function liveAuthorityFixture({ trusted_keys, transportPins = null, runtime = null, worker = null, accounts = SYNTH_ACCOUNTS, helperSha = hex('9'), ledgerIdentity = 'ledger-synthetic-1' } = {}) {
  const rev = [keyPair()]; const gen = keyPair(); const res = keyPair()
  const idOf = (identity) => Object.entries(trusted_keys).find(([, k]) => k.identity === identity)?.[0]
  const liveAuthority = {
    revocation_authority: { keys: rev.map((k, i) => ({ key_id: `revocation-${i + 1}`, spki: k.spki })) },
    generation_authority: { key_id: 'generation-1', spki: gen.spki },
    restore_admission_authority: { key_id: 'restore-1', spki: res.spki },
    issuer_keys: Object.fromEntries(['task_ingress', 'orchestrator', 'independent_reviewer', 'security_reviewer', 'trusted_publisher', 'delivery_verifier'].map((r) => [r, idOf(r)])),
    runtime: runtime ?? { node_version: process.version, exec_path: at('node', 'node.exe'), exec_sha256: hex('1'), exec_argv: [], env_allow: [], env_values: {}, closure: { paths: ['orchestrator/live'], digest: hex('2') } },
    native_helpers: { job: { path: at('native', 'dh3-job-helper.exe'), sha256: helperSha }, exclusion: { path: at('native', 'dh3-exclusion-helper.exe'), sha256: hex('8') }, pipe: { path: at('native', 'dh3-pipe-helper.exe'), sha256: hex('7') } },
    containment: { location: at('containment'), ledger_identity: ledgerIdentity, switch_authority: hex('6') },
    transports: transportPins ?? { ports: Object.fromEntries(PORTS.map((p) => [p, { module: LOCAL[p] ?? 'transports/account-port-transport.mjs', sha256: hex('5') }])), shared: { 'transports/frame.mjs': hex('a'), 'transports/ipc-client.mjs': hex('b'), 'transports/port-table.mjs': hex('c') } },
    worker: worker ?? { worker_account_sid: accounts.roles.worker_supervisor?.sid ?? sid(2), image_sha256: hex('1'), isolation_acceptance_sha256: hex('2'), egress_policy_sha256: hex('3'), managed_settings_sha256: hex('4'), native_job_helper_sha256: helperSha, cli_version: '2.1.0', setting_sources: '', strict_mcp_config: true },
    accounts: structuredClone(accounts),
    derived_tasks: { enabled: false, max_depth: 1, max_per_incident: 1, scope: 'root_original_exact' },
  }
  return { liveAuthority, authorityKeys: { revocation: rev, generation: gen, restore: res } }
}

/** The key id of the synthetic owner root: a test- id, the only kind a branded test root accepts (authority/trust-root.mjs testTrustRoot). */
export const TEST_ROOT_KEY_ID = 'test-owner-root-1'
/** Sign a statement (revision, parent_revision, sequence, issued_at, expires_at) under `root` exactly as the owner device would (synthetic): over policySigningMessage(statement). */
export function signStatement(statement, root, keyId = TEST_ROOT_KEY_ID) {
  return { alg: 'ed25519', key_id: keyId, value: sign(null, policySigningMessage(statement), root.privateKey).toString('base64') }
}

/**
 * Build a synthetic SIGNED policy. `edit(liveAuthority, contract)` may change the live authority / contract before signing; `parent` / `sequence` chain revisions.
 * @returns {{envelope:object, trustRoot:object (a branded test root), plainRoot:{key_id:string, public_key:string}, root:object, keys:object, authorityKeys:object, revision:string, load:(o?:object)=>object, policy:object|null, problems:string[]|null}}
 */
export function makeSignedPolicy({ edit = null, keys = makeKeys(), parent = null, sequence = 1, issuedAt = Date.parse('2026-12-01T00:00:00Z'), expiresAt = issuedAt + MAX_POLICY_TTL_MS, root = keyPair(), rootKeyId = TEST_ROOT_KEY_ID, fixture = {}, withLiveAuthority = true } = {}) {
  const contract = structuredClone(loadContractFile())
  const f = liveAuthorityFixture({ trusted_keys: keys.trusted_keys, ...fixture })
  contract.owner_root_of_trust = { key_id: rootKeyId, alg: 'ed25519', public_key: root.spki }
  contract.owner_actions = { release_reservation_disposition: { issuer: 'owner', single_use: true } }
  if (withLiveAuthority) contract.live_authority = f.liveAuthority
  if (edit) edit(contract.live_authority, contract)
  const bundle = buildPolicyBundle({ contract, trusted_keys: keys.trusted_keys, parent_revision: parent })
  const revision = policyRevision(bundle)
  const statement = { revision, parent_revision: parent, sequence, issued_at: issuedAt, expires_at: expiresAt }
  const envelope = { schema: SIGNED_POLICY_SCHEMA, version: SIGNED_POLICY_VERSION, bundle, statement, signature: signStatement(statement, root, rootKeyId) }
  const plainRoot = { key_id: rootKeyId, public_key: root.spki }; const trustRoot = testTrustRoot(plainRoot)
  const load = (o = {}) => loadSignedPolicy(envelope, { trustRoot, now: issuedAt + 1000, ...o })
  const r = load()
  return { envelope, trustRoot, plainRoot, root, keys, authorityKeys: f.authorityKeys, revision, load, policy: r.ok ? r.policy : null, problems: r.ok ? null : r.problems }
}
