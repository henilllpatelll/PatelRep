// Developer Harness V3 (D3.2) — authority contract loading, structural validation and policy bundles.
//
// A POLICY BUNDLE is {contract, trusted_keys, parent_revision}. Its REVISION is the sha256 of its canonical form. A revision is
// only meaningful when the caller obtained the PINNED revision from outside the candidate's writable environment
// (see 04-policy-bootstrap-and-promotion.md). loadPolicy() refuses a bundle whose recomputed revision differs from the pin, and
// the candidate can never supply the pin.
import { createPublicKey, verify as edVerify } from 'node:crypto'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { canonicalize, checkShape, digestOf, isPlainObject, v } from '../lib/canonical.mjs'
import { validateGlobList } from '../lib/paths.mjs'
import { isTrustRoot } from './trust-root.mjs'

export const HERE = path.dirname(fileURLToPath(import.meta.url))
export const CONTRACT_PATH = path.resolve(HERE, '../../../docs/developer-harness-v3/authority-contract.json')

export const IDENTITIES = Object.freeze(['task_ingress', 'owner', 'orchestrator', 'implementer', 'independent_reviewer', 'security_reviewer', 'trusted_publisher',
  'delivery_verifier', 'merger', 'production_releaser', 'recovery', 'notifier', 'policy_promoter'])
export const CLASSES = Object.freeze(['allowed', 'safeguarded', 'prohibited'])
export const CHECKS = Object.freeze(['path_validity', 'scope', 'resource_ownership', 'evidence_validity', 'spend', 'launch_environment', 'environment_isolation',
  'candidate_binding', 'protected_paths', 'migrations', 'customer_agent', 'control_plane_self_change', 'credentials_env', 'credential_scope', 'promotion', 'delivery_target', 'release_target'])
export const BINDINGS = Object.freeze(['repository', 'base_sha', 'candidate_sha', 'tree_digest', 'policy_revision', 'environment_id', 'subject_policy_revision', 'authority_digest'])
/** Actions that MUST stay prohibited in every contract version; a contract that downgrades one is invalid, not merely "weaker". */
export const REQUIRED_PROHIBITED = Object.freeze(['push_to_main_directly', 'force_push_protected_branch', 'modify_historical_migration', 'supabase_migration_repair',
  'apply_unreviewed_migration_remotely', 'expose_credentials_to_candidate_environment', 'activate_customer_agent_execution', 'grant_customer_agent_autonomy',
  'enable_customer_agent_billing', 'use_paid_model_authentication', 'purchase_usage_or_upgrade_subscription', 'increase_own_spend_authority', 'self_approve_candidate',
  'select_own_policy_revision', 'modify_active_enforcement_from_candidate', 'weaken_required_gates', 'bypass_hooks_or_gates', 'use_unofficial_claude_authentication',
  'modify_claude_binary', 'enable_host_bypass_permissions', 'delete_task_evidence', 'terminate_unowned_processes'])

/**
 * P12r2c (proposal P12r2c-d39-restore-policy-transition-contract.patch; design P12r2-d39r2-restore-policy-transition.design.json): the two OPTIONAL protected fields that let a restore seal continue across a reader-key /
 * policy rotation by MEMBERSHIP (orchestrator/restore/policy-transition-seal.mjs). Absent = today's behaviour (every rotation fails closed). When present they are validated HERE, at load: the owner root key
 * (Ed25519 SPKI, never also a trusted issuer key), the exact transition shape, and the owner's signature over the transition (domain below, the same string as the T3 continuation verifier's TRANSITION_DOMAIN).
 */
export const RESTORE_TRANSITION_DOMAIN = 'patelrep-developer-harness-v3-restore-policy-transition\n'
/** P15 (independent review of P12r3, L-3): the evidence clock skew is bounded; it also bounds how far ahead of now a signed policy may be issued (loadSignedPolicy), so the 30-day policy lifetime stays a real bound. */
export const MAX_EVIDENCE_CLOCK_SKEW_SECONDS = 300
/** P16 (review of R-57): the evaluator requires a security review of every candidate-bound safeguarded action, so a safeguarded action is candidate-bound or names the security review itself. The single exception starts an
 * isolated session before any candidate exists; it is held to the isolation attestation instead. */
export const PRE_CANDIDATE_ACTIONS = Object.freeze(['start_bypass_permissions_session'])
/** P16 (review of R31r1): the actions the evaluator defines delivery-target fields for (evaluator.mjs DELIVERY_TARGET_REQUIRES). A contract that declares one of them without the check would send its remote target unchecked. */
export const DELIVERY_TARGET_ACTIONS = Object.freeze(['publish_candidate_branch', 'open_draft_pull_request', 'update_pull_request_metadata', 'mark_pull_request_ready', 'rerun_ci_jobs', 'dispatch_staging_candidate', 'merge_pull_request'])
/** P16 (independent review of the pre-signing batch): the actions that reach GitHub, staging, production, a credential, the policy or a bypass session. A contract may prohibit them but never declare them 'allowed': an allowed
 * action takes no evidence, so none of the rules above would hold for it, and a first policy has no parent that would show the change. */
export const REQUIRED_SAFEGUARDED = Object.freeze([...DELIVERY_TARGET_ACTIONS, 'start_bypass_permissions_session', 'verify_delivery_eligibility', 'production_release', 'production_recovery', 'access_credential', 'promote_policy'])
const lists = (list, x) => Array.isArray(list) && list.includes(x)
const HEX64 = /^[0-9a-f]{64}$/
const exactKeys = (o, keys) => isPlainObject(o) && Object.keys(o).length === keys.length && keys.every((k) => Object.hasOwn(o, k))
/**
 * P12r2c1 (Gamma review C-1): the IDENTITY of an Ed25519 key is its raw 32-byte public key read from the PARSED key, never the encoded string. Node's base64 decoder ignores whitespace and missing padding, so
 * the same key has many spellings; a key is therefore accepted ONLY in its canonical form (padded standard base64 of exactly the DER SPKI the parsed key re-exports). Any other spelling, any other key type and
 * anything unparseable is refused. @returns {string|null} the hex raw key (identity), or null
 */
export function ed25519KeyIdentity(b64) {
  try {
    if (typeof b64 !== 'string' || b64.length > 512 || !/^[A-Za-z0-9+/]+={0,2}$/.test(b64)) return null
    const der = Buffer.from(b64, 'base64'); if (der.toString('base64') !== b64) return null
    const k = createPublicKey({ key: der, format: 'der', type: 'spki' }); if (k.asymmetricKeyType !== 'ed25519') return null
    if (!k.export({ type: 'spki', format: 'der' }).equals(der)) return null
    const x = Buffer.from(k.export({ format: 'jwk' }).x, 'base64url'); return x.length === 32 ? x.toString('hex') : null
  } catch { return null }
}
const ed25519Spki = (b64) => ed25519KeyIdentity(b64) !== null
function ownerRootProblems(r) {
  if (!exactKeys(r, ['key_id', 'alg', 'public_key']) || !v.id(r.key_id) || r.alg !== 'ed25519' || !ed25519Spki(r.public_key)) return ['contract.owner_root_of_trust: must be exactly {key_id, alg: ed25519, public_key (Ed25519 SPKI)}']
  return []
}
function restoreTransitionProblems(t, root) {
  const bad = (m) => [`contract.restore_policy_transition: ${m}`]
  const members = ['mode', 'from_revision', 'from_policy_sha256', 'ledger_identity', 'restore_seq', 'continuation', 'predecessor_reader_key', 'valid_until', 'owner_signature']
  // P12r3 (owner decision on P12r2c1): RETAINING the predecessor reader key is an explicit, owner-signed statement (`predecessor_reader_key_retained: true`, routine mode only); it is never implied
  if (!exactKeys(t, members) && !(exactKeys(t, [...members, 'predecessor_reader_key_retained']) && t.predecessor_reader_key_retained === true)) return bad('wrong members')
  if (t.predecessor_reader_key_retained === true && t.mode !== 'routine') return bad('a compromise transition never retains the predecessor reader key')
  if (!['routine', 'compromise'].includes(t.mode) || !HEX64.test(t.from_revision) || !HEX64.test(t.from_policy_sha256) || typeof t.ledger_identity !== 'string' || !t.ledger_identity || t.ledger_identity.length > 200) return bad('invalid mode / revision / ledger identity')
  if (!Number.isSafeInteger(t.restore_seq) || t.restore_seq < 1 || !Number.isSafeInteger(t.valid_until) || t.valid_until <= 0) return bad('invalid restore_seq / valid_until')
  const c = t.continuation
  if (!exactKeys(c, ['enumeration_digest', 'entry_count', 'merkle_root', 'authority_log_seq', 'witness_head']) || !HEX64.test(c.enumeration_digest) || !HEX64.test(c.merkle_root) || !Number.isSafeInteger(c.entry_count) || c.entry_count < 0 || c.entry_count > 100000 || !Number.isSafeInteger(c.authority_log_seq) || c.authority_log_seq < 0) return bad('invalid continuation')
  if (!exactKeys(c.witness_head, ['count', 'head_digest']) || !Number.isSafeInteger(c.witness_head.count) || c.witness_head.count < 0 || !HEX64.test(c.witness_head.head_digest)) return bad('invalid witness_head')
  if (!exactKeys(t.predecessor_reader_key, ['key_id', 'spki']) || !v.id(t.predecessor_reader_key.key_id) || !ed25519Spki(t.predecessor_reader_key.spki) || ed25519KeyIdentity(t.predecessor_reader_key.spki) === ed25519KeyIdentity(root.public_key)) return bad('invalid predecessor_reader_key') // P12r2c1: compared by key identity
  const s = t.owner_signature
  if (!exactKeys(s, ['alg', 'key_id', 'value']) || s.alg !== 'ed25519' || s.key_id !== root.key_id || typeof s.value !== 'string' || !/^[A-Za-z0-9+/]{86}==$/.test(s.value)) return bad('invalid owner_signature')
  const { owner_signature: _s, ...body } = t
  let ok = false; try { ok = edVerify(null, Buffer.from(`${RESTORE_TRANSITION_DOMAIN}${canonicalize(body)}`, 'utf8'), createPublicKey({ key: Buffer.from(root.public_key, 'base64'), format: 'der', type: 'spki' }), Buffer.from(s.value, 'base64')) } catch { ok = false }
  return ok ? [] : bad('owner signature does not verify under owner_root_of_trust')
}

/**
 * P12r3 (Gamma E-3, AC-4; designs P12 / P12r1 items P12.1-P12.6 and R-55; P12.7 stays deferred B-1): the SIGNED LIVE AUTHORITY. Optional as a whole (absent = every live path stays refused, as today); when
 * present it is COMPLETE and EXACT — every member below is required, an unknown member, a missing field or an ill-typed value refuses the policy (no ambiguous live configuration). Consumers derive their live
 * configuration from a SIGNED policy only (orchestrator/live/policy-authority.mjs), never from constructor-selected authority. Values are owner data; nothing in the repository supplies a real one.
 */
export const LIVE_AUTHORITY_FIELDS = Object.freeze(['revocation_authority', 'generation_authority', 'restore_admission_authority', 'issuer_keys', 'runtime', 'native_helpers', 'containment', 'transports', 'worker', 'accounts', 'derived_tasks'])
/** the 18 live ports and the 3 shared transport modules every transport pin set names exactly (tests/v3g-signed-policy pins these lists to adapter-ports.mjs LIVE_PORTS and reviewed-transports.mjs) */
export const LIVE_AUTHORITY_PORTS = Object.freeze(['session_execution', 'review_execution', 'worker_lifecycle', 'worker_git', 'worker_tests', 'owner_notifier', 'remote_reader', 'publisher', 'ci_observer', 'staging_observer',
  'merger', 'release_range', 'releaser', 'recovery', 'production_reader', 'backup_restore', 'evidence_capture', 'maintenance_shutdown'])
export const LIVE_AUTHORITY_SHARED_MODULES = Object.freeze(['transports/frame.mjs', 'transports/ipc-client.mjs', 'transports/port-table.mjs'])
export const LIVE_AUTHORITY_WORKER_FIELDS = Object.freeze(['worker_account_sid', 'image_sha256', 'isolation_acceptance_sha256', 'egress_policy_sha256', 'managed_settings_sha256', 'native_job_helper_sha256', 'cli_version', 'setting_sources', 'strict_mcp_config'])
/** P12.4: the evidence-issuing identities whose signing key id the live configuration names (the owner signs on its own device and is the root, not an issuer account) */
export const LIVE_AUTHORITY_ISSUER_ROLES = Object.freeze(['task_ingress', 'orchestrator', 'independent_reviewer', 'security_reviewer', 'trusted_publisher', 'delivery_verifier'])
const SID = /^S-1-5-21-\d{1,10}-\d{1,10}-\d{1,10}-\d{1,10}$/
const absPath = (x) => typeof x === 'string' && x.length > 1 && x.length <= 400 && !x.includes('\0') && (path.win32.isAbsolute(x) || path.posix.isAbsolute(x)) && !x.split(/[\\/]+/).some((s) => s === '..' || s === '.')
const keyRefOk = (k) => exactKeys(k, ['key_id', 'spki']) && v.id(k.key_id) && ed25519Spki(k.spki)
const pinOk = (x) => exactKeys(x, ['path', 'sha256']) && absPath(x.path) && HEX64.test(x.sha256)
const strList = (a, max, re) => Array.isArray(a) && a.length <= max && a.every((s) => typeof s === 'string' && re.test(s))
function runtimePinOk(r) {
  if (!exactKeys(r, ['node_version', 'exec_path', 'exec_sha256', 'exec_argv', 'env_allow', 'env_values', 'closure'])) return false
  if (typeof r.node_version !== 'string' || !/^v\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(r.node_version) || !absPath(r.exec_path) || !HEX64.test(r.exec_sha256)) return false
  if (!strList(r.exec_argv, 32, /^[ -~]{1,200}$/) || !strList(r.env_allow, 64, /^[A-Za-z_][A-Za-z0-9_]{0,63}$/)) return false
  if (!isPlainObject(r.env_values) || !Object.entries(r.env_values).every(([k, x]) => ['PATH', 'PATHEXT', 'COMSPEC', 'SYSTEMROOT', 'WINDIR'].includes(k) && typeof x === 'string' && x.length <= 4096)) return false
  return exactKeys(r.closure, ['paths', 'digest']) && HEX64.test(r.closure.digest) && Array.isArray(r.closure.paths) && r.closure.paths.length >= 1 && r.closure.paths.length <= 64 &&
    r.closure.paths.every((x) => typeof x === 'string' && x.length > 0 && x.length <= 200 && !path.win32.isAbsolute(x) && !path.posix.isAbsolute(x) && !x.split(/[\\/]+/).includes('..'))
}
function accountsProblems(a, worker) {
  const bad = (m) => [`contract.live_authority.accounts: ${m}`]
  if (!exactKeys(a, ['controller_sid', 'roles']) || !SID.test(a.controller_sid ?? '') || !isPlainObject(a.roles) || Object.keys(a.roles).length < 1 || Object.keys(a.roles).length > 32) return bad('must be exactly {controller_sid, roles}')
  const classOf = new Map()
  for (const [role, r] of Object.entries(a.roles)) {
    if (!/^[a-z][a-z0-9_]{2,40}$/.test(role) || !exactKeys(r, ['account', 'sid', 'handle_id']) || !/^dh3-[a-z0-9-]{2,30}$/.test(r.account ?? '') || !SID.test(r.sid ?? '') || !/^[a-z0-9][a-z0-9._-]{2,63}$/.test(r.handle_id ?? '')) return bad(`role ${role.slice(0, 40)} malformed`)
    if ((r.account === 'dh3-controller') !== (r.sid === a.controller_sid)) return bad(`role ${role} and the controller account are not separated`)
    if (classOf.has(r.sid) && classOf.get(r.sid) !== r.account) return bad(`two account classes share one account (${role})`)
    classOf.set(r.sid, r.account)
  }
  const workers = Object.values(a.roles).filter((r) => r.account === 'dh3-worker'); if (workers.some((r) => r.sid !== worker.worker_account_sid) || worker.worker_account_sid === a.controller_sid) return bad('the worker account must be the pinned worker SID and never the controller')
  return []
}
function liveAuthorityProblems(la) {
  const bad = (m) => [`contract.live_authority: ${m}`]
  if (!exactKeys(la, LIVE_AUTHORITY_FIELDS)) return bad(`must be exactly {${LIVE_AUTHORITY_FIELDS.join(', ')}} (a missing field refuses)`)
  const ra = la.revocation_authority
  if (!exactKeys(ra, ['keys']) || !Array.isArray(ra.keys) || ra.keys.length < 1 || ra.keys.length > 8 || !ra.keys.every(keyRefOk) || new Set(ra.keys.map((k) => k.key_id)).size !== ra.keys.length) return bad('revocation_authority must be {keys: [1..8 {key_id, spki (canonical Ed25519)}]} with distinct key ids')
  if (!keyRefOk(la.generation_authority)) return bad('generation_authority must be {key_id, spki (canonical Ed25519)}')
  if (!keyRefOk(la.restore_admission_authority)) return bad('restore_admission_authority must be {key_id, spki (canonical Ed25519)}')
  if (!exactKeys(la.issuer_keys, LIVE_AUTHORITY_ISSUER_ROLES) || !Object.values(la.issuer_keys).every((x) => v.id(x)) || new Set(Object.values(la.issuer_keys)).size !== LIVE_AUTHORITY_ISSUER_ROLES.length) return bad('issuer_keys must name one distinct key id for each issuer role')
  if (!runtimePinOk(la.runtime)) return bad('runtime must be exactly {node_version, exec_path (absolute), exec_sha256, exec_argv, env_allow, env_values, closure:{paths, digest}}')
  const nh = la.native_helpers
  if (!exactKeys(nh, ['job', 'exclusion', 'pipe']) || ![nh.job, nh.exclusion, nh.pipe].every(pinOk) || new Set([nh.job.path, nh.exclusion.path, nh.pipe.path].map((x) => x.toLowerCase())).size !== 3) return bad('native_helpers must be exactly {job, exclusion, pipe} each {path (absolute), sha256}, at distinct paths')
  // P15 (review of P12r3, L-1): the three helpers are three different programs. Distinct digests hold whatever spelling a path has (C:/x, C:\x, \\?\C:\x, a short name, a link): one file has one digest, so
  // its runtime digest check refuses it for every role but one, and no single binary can serve two roles
  if (new Set([nh.job.sha256, nh.exclusion.sha256, nh.pipe.sha256]).size !== 3) return bad('native_helpers must pin three different programs (distinct sha256)')
  const ct = la.containment
  if (!exactKeys(ct, ['location', 'ledger_identity', 'switch_authority']) || !absPath(ct.location) || typeof ct.ledger_identity !== 'string' || !ct.ledger_identity || ct.ledger_identity.length > 200 || !HEX64.test(ct.switch_authority)) return bad('containment must be exactly {location (absolute), ledger_identity, switch_authority (sha256)}')
  const tp = la.transports
  if (!exactKeys(tp, ['ports', 'shared']) || !exactKeys(tp.ports, LIVE_AUTHORITY_PORTS) || !exactKeys(tp.shared, LIVE_AUTHORITY_SHARED_MODULES)) return bad('transports must pin exactly the 18 live ports and the 3 shared modules')
  for (const [id, x] of Object.entries(tp.ports)) if (!exactKeys(x, ['module', 'sha256']) || !/^(transports|ops)\/[a-z0-9][a-z0-9_-]*(\/[a-z0-9][a-z0-9_-]*)*\.mjs$/.test(x.module ?? '') || !HEX64.test(x.sha256)) return bad(`transports.ports.${id} must be {module, sha256}`)
  if (!Object.values(tp.shared).every((x) => HEX64.test(x))) return bad('transports.shared values must be sha256 digests')
  const w = la.worker
  if (!exactKeys(w, LIVE_AUTHORITY_WORKER_FIELDS) || !SID.test(w.worker_account_sid ?? '') || !['image_sha256', 'isolation_acceptance_sha256', 'egress_policy_sha256', 'managed_settings_sha256', 'native_job_helper_sha256'].every((k) => HEX64.test(w[k] ?? '')) || !/^\d+\.\d+\.\d+$/.test(w.cli_version ?? '') || w.setting_sources !== '' || w.strict_mcp_config !== true) return bad('worker must be exactly the isolated worker pin')
  if (w.native_job_helper_sha256 !== nh.job.sha256) return bad('worker.native_job_helper_sha256 must equal native_helpers.job.sha256')
  const ap = accountsProblems(la.accounts, w); if (ap.length) return ap
  const dt = la.derived_tasks
  if (!exactKeys(dt, ['enabled', 'max_depth', 'max_per_incident', 'scope']) || typeof dt.enabled !== 'boolean' || !Number.isSafeInteger(dt.max_depth) || dt.max_depth < 0 || dt.max_depth > 1 || !Number.isSafeInteger(dt.max_per_incident) || dt.max_per_incident < 0 || dt.max_per_incident > 1 || dt.scope !== 'root_original_exact') return bad('derived_tasks must be {enabled, max_depth 0..1, max_per_incident 0..1, scope: root_original_exact}')
  return []
}
/** P12.5: the owner's single-use release-reservation disposition action (orchestrator/release/reservation-disposition.mjs p12Integrated). */
function ownerActionsProblems(o) {
  if (!exactKeys(o, ['release_reservation_disposition']) || !exactKeys(o.release_reservation_disposition, ['issuer', 'single_use']) || o.release_reservation_disposition.issuer !== 'owner' || o.release_reservation_disposition.single_use !== true) return ['contract.owner_actions: must be exactly {release_reservation_disposition: {issuer: owner, single_use: true}}']
  return []
}

export function loadContractFile(file = CONTRACT_PATH) {
  return JSON.parse(readFileSync(file, 'utf8'))
}

/** @returns {string[]} problems (empty = structurally valid) */
export function validateContract(c) {
  const p = []
  if (!isPlainObject(c)) return ['contract: not a plain object']
  if (c.schema !== 'patelrep.developer-harness-v3.authority-contract' || c.version !== 1) p.push('contract: wrong schema or version')
  if (!v.id(c.contract_id)) p.push('contract.contract_id: invalid')
  if (!isPlainObject(c.classes) || CLASSES.some((k) => !(k in c.classes)) || Object.keys(c.classes).length !== CLASSES.length) p.push('contract.classes: must be exactly allowed/safeguarded/prohibited')
  if (!isPlainObject(c.identities) || Object.keys(c.identities).sort().join() !== [...IDENTITIES].sort().join()) p.push('contract.identities: must be exactly the twelve defined identities')
  if (!isPlainObject(c.actions) || Object.keys(c.actions).length === 0) { p.push('contract.actions: missing'); return p }
  if (!isPlainObject(c.evidence_types)) { p.push('contract.evidence_types: missing'); return p }

  for (const [name, a] of Object.entries(c.actions)) {
    if (!/^[a-z][a-z0-9_]{2,80}$/.test(name)) { p.push(`action ${name}: invalid name`); continue }
    p.push(...checkShape(a, { required: { class: v.oneOf(...CLASSES), identities: v.arrayOf(v.str, 20) },
      optional: { checks: v.arrayOf(v.oneOf(...CHECKS), 20), required_evidence: v.arrayOf(v.str, 20), requires_activation: v.bool } }, `action ${name}`))
    if (!isPlainObject(a) || !CLASSES.includes(a.class)) continue
    if (a.class !== 'prohibited' && !Array.isArray(a.checks)) p.push(`action ${name}: checks must be listed (use [] for none)`)
    const ids = Array.isArray(a.identities) ? a.identities : []
    if (ids.some((i) => i !== '*' && !IDENTITIES.includes(i))) p.push(`action ${name}: unknown identity`)
    if (a.class === 'prohibited' && (ids.length || a.required_evidence?.length)) p.push(`action ${name}: prohibited actions grant no identity and take no evidence`)
    if (a.class === 'safeguarded') {
      if (!a.required_evidence?.length) p.push(`action ${name}: safeguarded actions must require evidence`)
      if (ids.includes('*') || !ids.length) p.push(`action ${name}: safeguarded actions need explicit identities`)
      if (a.requires_activation !== true) p.push(`action ${name}: safeguarded actions must declare requires_activation`)
      const reviewed = lists(a.checks, 'candidate_binding') || lists(a.required_evidence, 'security_review')
      const preCandidate = PRE_CANDIDATE_ACTIONS.includes(name) && lists(a.checks, 'environment_isolation') && lists(a.required_evidence, 'isolation_attestation')
      if (!reviewed && !preCandidate) p.push(`action ${name}: safeguarded actions must be candidate-bound or require a security review`) // P16
      if (DELIVERY_TARGET_ACTIONS.includes(name) && !lists(a.checks, 'delivery_target')) p.push(`action ${name}: must check its delivery_target`) // P16
    }
    if (a.class === 'allowed' && a.required_evidence?.length) p.push(`action ${name}: allowed actions take no evidence`)
    if (a.class === 'allowed' && REQUIRED_SAFEGUARDED.includes(name)) p.push(`action ${name}: must be safeguarded or prohibited`) // P16
    for (const e of a.required_evidence ?? []) if (!Object.hasOwn(c.evidence_types, e)) p.push(`action ${name}: unknown evidence type ${e}`)
    if (a.checks?.includes('scope') && !a.checks.includes('path_validity')) p.push(`action ${name}: scope requires path_validity`)
  }
  // No action may be approved by evidence that one of its own requesters can issue (self-attestation of an APPROVAL-type fact).
  const selfAttested = (identities, evidenceList, label) => {
    for (const e of evidenceList ?? []) {
      const t = Object.hasOwn(c.evidence_types, e) ? c.evidence_types[e] : null
      if (t?.approval === true && (t.issuers ?? []).some((i) => (identities ?? []).includes(i))) p.push(`${label}: approval evidence ${e} can be issued by the identity that requests the action`)
    }
  }
  for (const [name, a] of Object.entries(c.actions)) if (isPlainObject(a) && a.class === 'safeguarded') selfAttested(a.identities, a.required_evidence, `action ${name}`)
  for (const n of REQUIRED_PROHIBITED) if (c.actions[n]?.class !== 'prohibited') p.push(`action ${n}: must be prohibited`)

  for (const [name, e] of Object.entries(c.evidence_types)) {
    p.push(...checkShape(e, { required: { issuers: v.arrayOf(v.str, 5), binds: v.arrayOf(v.oneOf(...BINDINGS), 10), max_ttl_seconds: (x) => Number.isSafeInteger(x) && x > 0 && x <= 604800, single_use: v.bool },
      optional: { independent_of_author: v.bool, approval: v.bool } }, `evidence ${name}`))
    for (const i of e?.issuers ?? []) {
      if (!IDENTITIES.includes(i)) p.push(`evidence ${name}: unknown issuer ${i}`)
      if (i === 'implementer') p.push(`evidence ${name}: the implementer may never issue evidence`)
    }
    if (!e?.issuers?.length) p.push(`evidence ${name}: needs an issuer`)
    if (!e?.binds?.includes('repository') || !e?.binds?.includes('policy_revision')) p.push(`evidence ${name}: must bind repository and policy_revision`)
  }
  for (const k of ['forbidden_auth_environment', 'forbidden_auth_settings']) if (!v.arrayOf(v.str, 500)(c[k]) || !c[k].length) p.push(`contract.${k}: must be a non-empty string list`)
  p.push(...validateGlobList(c.protected_paths, 'contract.protected_paths'), ...validateGlobList(c.root_of_trust_paths, 'contract.root_of_trust_paths'))
  p.push(...validateGlobList(c.credential_environment_patterns, 'contract.credential_environment_patterns', { allowSlash: false }), ...validateGlobList(c.worker_environment_allowlist, 'contract.worker_environment_allowlist', { allowSlash: false }))
  p.push(...checkShape(c.limits, { required: { max_incremental_usd: v.int, max_reasoning_sessions: v.int, evidence_clock_skew_seconds: v.int, max_changed_paths: v.int } }, 'contract.limits'))
  if (isPlainObject(c.limits) && Number.isSafeInteger(c.limits.evidence_clock_skew_seconds) && c.limits.evidence_clock_skew_seconds > MAX_EVIDENCE_CLOCK_SKEW_SECONDS) p.push(`contract.limits.evidence_clock_skew_seconds: at most ${MAX_EVIDENCE_CLOCK_SKEW_SECONDS}`) // P15 (L-3)
  if (!isPlainObject(c.migrations) || typeof c.migrations.file_pattern !== 'string') p.push('contract.migrations: invalid')
  else { try { new RegExp(c.migrations.file_pattern) } catch { p.push('contract.migrations.file_pattern: not a regular expression') } }
  if (!isPlainObject(c.migrations) || typeof c.migrations.directory !== 'string' || !/^[a-z0-9_/.-]+$/i.test(c.migrations.directory)) p.push('contract.migrations.directory: invalid')
  if (!isPlainObject(c.customer_agent) || validateGlobList(c.customer_agent.path_globs, 'x').length || !v.arrayOf((x) => v.str(x) && x.length <= 200, 10)(c.customer_agent.tripwire_all) || !c.customer_agent.tripwire_all.length) p.push('contract.customer_agent: invalid')
  else for (const pat of c.customer_agent.tripwire_all) { try { new RegExp(pat) } catch { p.push('contract.customer_agent.tripwire_all: not a regular expression') } }
  if (!v.arrayOf((x) => typeof x === 'string' && /^[A-Z][A-Z0-9_]{1,60}$/.test(x), 50)(c.settings_env_inert_allowlist) || !c.settings_env_inert_allowlist.length) p.push('contract.settings_env_inert_allowlist: invalid')
  p.push(...checkShape(c.subscription, { required: { known_plans: v.arrayOf(v.id, 20), authorized_plans: v.arrayOf(v.id, 20) }, optional: { $comment: v.str } }, 'contract.subscription'))
  if (isPlainObject(c.subscription) && Array.isArray(c.subscription.known_plans) && Array.isArray(c.subscription.authorized_plans)) {
    if (!c.subscription.authorized_plans.length) p.push('contract.subscription: at least one plan must be authorized')
    for (const k of ['known_plans', 'authorized_plans']) {
      const list = c.subscription[k]
      if (new Set(list).size !== list.length) p.push(`contract.subscription.${k}: duplicate entries`)
      if (list.some((x) => typeof x !== 'string' || !/^[a-z][a-z0-9_]{1,40}$/.test(x))) p.push(`contract.subscription.${k}: plan identities must be lowercase canonical ids`)
    }
    for (const a of c.subscription.authorized_plans) if (!c.subscription.known_plans.includes(a)) p.push(`contract.subscription: authorized plan ${String(a).slice(0, 40)} is not a known plan`)
  }
  if (!v.arrayOf((x) => typeof x === 'string' && /^[A-Z][A-Z0-9_]{1,60}$/.test(x), 50)(c.launcher_controlled_environment) || !c.launcher_controlled_environment.length) p.push('contract.launcher_controlled_environment: invalid')
  if (!v.arrayOf(v.id, 20)(c.activation_prerequisites) || !c.activation_prerequisites.length) p.push('contract.activation_prerequisites: invalid')
  if (c.delivery_bindings !== undefined && c.delivery_bindings !== 2) p.push('contract.delivery_bindings: invalid') // P8
  if (c.admission_binding !== undefined && c.admission_binding !== 1) p.push('contract.admission_binding: invalid') // P8v2 (R-51)
  if (!isPlainObject(c.activation) || !Array.isArray(c.activation.active_actions)) p.push('contract.activation: invalid')
  else for (const a of c.activation.active_actions) if (c.actions[a]?.class !== 'safeguarded') p.push(`contract.activation: ${a} is not a safeguarded action`)
  if (!isPlainObject(c.credential_scopes)) p.push('contract.credential_scopes: invalid')
  else {
    for (const [scope, d] of Object.entries(c.credential_scopes)) {
      p.push(...checkShape(d, { required: { identities: v.arrayOf(v.oneOf(...IDENTITIES), 12), required_evidence: v.arrayOf(v.str, 10) } }, `credential_scope ${scope}`))
      if (isPlainObject(d) && !d.identities?.length) p.push(`credential_scope ${scope}: needs identities`)
      if (isPlainObject(d)) selfAttested(d.identities, d.required_evidence, `credential_scope ${scope}`)
      if (isPlainObject(d) && d.identities?.includes('implementer')) p.push(`credential_scope ${scope}: the implementer may never hold a credential scope`)
      for (const e of d?.required_evidence ?? []) if (!Object.hasOwn(c.evidence_types, e)) p.push(`credential_scope ${scope}: unknown evidence ${e}`)
    }
  }
  // P12r2c: the optional restore policy-transition fields (a transition needs the owner root of trust)
  if (c.owner_root_of_trust !== undefined) p.push(...ownerRootProblems(c.owner_root_of_trust))
  if (c.restore_policy_transition !== undefined) {
    if (c.owner_root_of_trust === undefined || ownerRootProblems(c.owner_root_of_trust).length) p.push('contract.restore_policy_transition: requires a valid contract.owner_root_of_trust')
    else p.push(...restoreTransitionProblems(c.restore_policy_transition, c.owner_root_of_trust))
  }
  // P12r3 (E-3, AC-4): the signed live authority and the P12.5 owner action; a live authority needs the owner root of trust (the signer of the policy) and the owner action
  if (c.owner_actions !== undefined) p.push(...ownerActionsProblems(c.owner_actions))
  if (c.live_authority !== undefined) {
    if (c.owner_root_of_trust === undefined || ownerRootProblems(c.owner_root_of_trust).length || c.owner_actions === undefined) p.push('contract.live_authority: requires a valid contract.owner_root_of_trust and contract.owner_actions')
    else p.push(...liveAuthorityProblems(c.live_authority))
  }
  return p
}

/** trusted_keys: { key_id: {identity, alg, public_key (base64 SPKI DER), not_before, not_after} } */
export function validateTrustedKeys(keys, contract) {
  const p = []
  if (!isPlainObject(keys)) return ['trusted_keys: not a plain object']
  const seenKeys = new Map()
  for (const [id, k] of Object.entries(keys)) {
    if (!v.id(id)) { p.push(`key ${id}: invalid id`); continue }
    p.push(...checkShape(k, { required: { identity: v.oneOf(...IDENTITIES), alg: v.oneOf('ed25519'), public_key: v.str, not_before: v.iso, not_after: v.iso } }, `key ${id}`))
    if (!isPlainObject(k)) continue
    if (k.identity === 'implementer') p.push(`key ${id}: the implementer may not hold an evidence-issuing key`)
    if (Date.parse(k.not_after) <= Date.parse(k.not_before)) p.push(`key ${id}: empty validity window`)
    if (!Object.values(contract.evidence_types).some((e) => e.issuers.includes(k.identity))) p.push(`key ${id}: identity ${k.identity} issues no evidence type`)
    try {
      const pub = createPublicKey({ key: Buffer.from(k.public_key, 'base64'), format: 'der', type: 'spki' })
      if (pub.asymmetricKeyType !== 'ed25519') p.push(`key ${id}: not an Ed25519 key`)
      const ident = ed25519KeyIdentity(k.public_key) // P12r2c1: canonical encoding required; duplicates are found by key identity
      if (pub.asymmetricKeyType === 'ed25519' && ident === null) p.push(`key ${id}: public key is not in canonical encoding`)
      const der = ident ?? pub.export({ type: 'spki', format: 'der' }).toString('base64')
      if (seenKeys.has(der)) p.push(`key ${id}: the same public key is already registered as ${seenKeys.get(der)}`)
      else seenKeys.set(der, id)
    } catch { p.push(`key ${id}: public key unparseable`) }
  }
  return p
}

export const buildPolicyBundle = ({ contract, trusted_keys = {}, parent_revision = null }) => ({ contract, trusted_keys, parent_revision })
export const policyRevision = (bundle) => digestOf({ contract: bundle.contract, trusted_keys: bundle.trusted_keys, parent_revision: bundle.parent_revision })

/** Policies that came out of loadPolicy() with a matching pin. The evaluator refuses any other object, however well-formed. */
const LOADED = new WeakSet()
export const isLoadedPolicy = (p) => typeof p === 'object' && p !== null && LOADED.has(p)

function deepFreeze(o) {
  if (o && typeof o === 'object' && !Object.isFrozen(o)) { Object.freeze(o); for (const x of Object.values(o)) deepFreeze(x) }
  return o
}

/**
 * P12r2c1 (Gamma review C-1): role separation by KEY IDENTITY (ed25519KeyIdentity), never by encoded string. The owner root of trust is never also a trusted issuer key. The predecessor reader key (verification of
 * enumerated documents only) is never trusted in the new policy under ANOTHER identity than delivery_verifier, and in compromise mode (the outgoing key is suspected) it is not trusted at all.
 * Every unparseable or non-canonical key is already refused by validateContract / validateTrustedKeys; here it simply matches nothing.
 */
function roleSeparationProblems(bundle) {
  const p = []; const root = bundle.contract.owner_root_of_trust; const tr = bundle.contract.restore_policy_transition
  const trusted = Object.values(bundle.trusted_keys).filter(isPlainObject).map((k) => ({ identity: k.identity, key: ed25519KeyIdentity(k.public_key) })).filter((k) => k.key !== null)
  const rootKey = isPlainObject(root) ? ed25519KeyIdentity(root.public_key) : null
  if (rootKey !== null && trusted.some((k) => k.key === rootKey)) p.push('contract.owner_root_of_trust: must not also be a trusted issuer key')
  const predKey = isPlainObject(tr) && isPlainObject(tr.predecessor_reader_key) ? ed25519KeyIdentity(tr.predecessor_reader_key.spki) : null
  if (predKey !== null) {
    if (trusted.some((k) => k.key === predKey && k.identity !== 'delivery_verifier')) p.push('contract.restore_policy_transition: predecessor_reader_key must not be trusted under another identity')
    if (tr.mode === 'compromise' && trusted.some((k) => k.key === predKey)) p.push('contract.restore_policy_transition: a suspected (compromise mode) predecessor_reader_key must not stay trusted')
    // P12r3 (owner decision on P12r2c1): a routine transition may keep the reader key ONLY when the owner-signed transition says so; the statement must be true (no retention claimed for a rotated key)
    const retained = trusted.some((k) => k.key === predKey)
    if (retained !== (tr.predecessor_reader_key_retained === true)) p.push('contract.restore_policy_transition: predecessor_reader_key retention must be explicitly and truthfully authorized (predecessor_reader_key_retained)')
  }
  // P12r3 (E-3): every live AUTHORITY key (revocation, generation, restore admission) is its own role: disjoint from each other, from the owner root, from every trusted issuer key and from the predecessor reader key
  const la = bundle.contract.live_authority
  if (isPlainObject(la) && isPlainObject(la.revocation_authority) && Array.isArray(la.revocation_authority.keys)) {
    const auth = [...la.revocation_authority.keys.map((k) => ['revocation_authority', k]), ['generation_authority', la.generation_authority], ['restore_admission_authority', la.restore_admission_authority]]
      .map(([role, k]) => ({ role, key: isPlainObject(k) ? ed25519KeyIdentity(k.spki) : null }))
    const seen = new Map()
    // P15 (review of P12r3, M-1): revocation is by key id, so one key listed under two revocation key ids would stay trusted after one of them is revoked: every revocation key is a different key
    const revocationKeys = auth.filter((a) => a.role === 'revocation_authority' && a.key !== null).map((a) => a.key)
    if (new Set(revocationKeys).size !== revocationKeys.length) p.push('contract.live_authority: revocation_authority lists one key under two key ids (AUTHORITY.ROLE_OVERLAP)')
    for (const a of auth) {
      if (a.key === null) continue
      if (seen.has(a.key) && seen.get(a.key) !== a.role) p.push(`contract.live_authority: ${a.role} key is also the ${seen.get(a.key)} key (AUTHORITY.ROLE_OVERLAP)`)
      seen.set(a.key, a.role)
      if (a.key === rootKey || a.key === predKey || trusted.some((k) => k.key === a.key)) p.push(`contract.live_authority: ${a.role} key is also an owner, reader or issuer key (AUTHORITY.ROLE_OVERLAP)`)
    }
    // P12.4: each issuer role names a trusted key of exactly that identity
    if (isPlainObject(la.issuer_keys)) for (const [role, id] of Object.entries(la.issuer_keys)) if (!isPlainObject(bundle.trusted_keys[id]) || bundle.trusted_keys[id].identity !== role) p.push(`contract.live_authority.issuer_keys.${role}: not a trusted key of identity ${role}`)
  }
  return [...new Set(p)]
}

/**
 * Accept a bundle only if it is structurally valid AND its recomputed revision equals the revision the caller pinned out-of-band.
 * @returns {{ok:true, policy:object}|{ok:false, problems:string[]}}
 */
export function loadPolicy(bundleIn, pinnedRevision) {
  try {
    const bundle = structuredClone(bundleIn) // read the untrusted input exactly once: no getter can show different values to different checks
    if (!v.sha64(pinnedRevision)) return { ok: false, problems: ['POLICY.PIN_MISSING_OR_INVALID'] }
    const shape = checkShape(bundle, { required: { contract: isPlainObject, trusted_keys: isPlainObject, parent_revision: (x) => x === null || v.sha64(x) } }, 'bundle')
    if (shape.length) return { ok: false, problems: ['POLICY.MALFORMED', ...shape] }
    const problems = [...validateContract(bundle.contract), ...validateTrustedKeys(bundle.trusted_keys, bundle.contract)]
    // P12r2c: a transition continues EXACTLY this bundle's pinned parent, and the owner root is never also a trusted issuer key (role separation)
    const tr = bundle.contract.restore_policy_transition
    if (tr !== undefined && (bundle.parent_revision === null || tr?.from_revision !== bundle.parent_revision)) problems.push('contract.restore_policy_transition: from_revision must equal the bundle parent_revision')
    problems.push(...roleSeparationProblems(bundle))
    if (problems.length) return { ok: false, problems: ['POLICY.INVALID', ...problems] }
    const revision = policyRevision(bundle)
    if (revision !== pinnedRevision) return { ok: false, problems: ['POLICY.REVISION_MISMATCH'] }
    const policy = deepFreeze({ revision, contract: structuredClone(bundle.contract), trusted_keys: structuredClone(bundle.trusted_keys), parent_revision: bundle.parent_revision })
    LOADED.add(policy)
    return { ok: true, policy }
  } catch { return { ok: false, problems: ['POLICY.LOAD_ERROR'] } }
}

/**
 * P12r3 (Gamma E-3) — AUTHENTICATED POLICY LOADING; P14 (Track 1 PR-2, security review H2 / M1) — installed trust root and expiry. A SIGNED POLICY is `{schema, version: 2, bundle, statement: {revision,
 * parent_revision, sequence, issued_at, expires_at}, signature: {alg: ed25519, key_id, value}}`: the owner root of trust signs `policySigningMessage(statement)` (domain below) on its own device (O-SIGN). The loader
 * accepts it only when
 *   * the TRUST ROOT carries a brand of authority/trust-root.mjs: the root the owner installed in the admin-only file readInstalledTrustRoot() reads, or (tests) a test- root from testTrustRoot(). A plain object,
 *     whatever it holds, is refused (POLICY.TRUST_ROOT_NOT_INSTALLED): no consumer configuration, candidate file or caller-built value can supply the root. That root verifies the signature, and the bundle names
 *     exactly that key as its own `owner_root_of_trust` (a policy cannot introduce its own root; rotating the root is the owner's re-installation plus a consumer bootstrap naming the new root fingerprint);
 *   * the statement's revision is the bundle's recomputed revision and its parent is the bundle's parent (REVISION BINDING), and loadPolicy accepts the bundle under that revision;
 *   * against the last ACCEPTED signed policy (`previous = {revision, sequence}`, kept by the consumer): the same statement again, or EXACTLY the next one (sequence + 1, parent = previous revision). An older, skipped
 *     or forked revision is refused (no rollback to a validly signed but superseded policy);
 *   * issued_at is not in the future beyond the evidence clock skew, issued_at < expires_at <= issued_at + MAX_POLICY_TTL_MS (owner decision 2026-12-20: 30 days), and now <= expires_at — checked on EVERY load,
 *     so a restart after expiry refuses too (a lapsed policy is never accepted again; the owner signs the next one). Envelope version 1 (no expiry) is refused.
 * @param {object} envelope  @param {{trustRoot:object, previous?:{revision:string, sequence:number}|null, now?:number}} o
 * @returns {{ok:true, policy:object}|{ok:false, problems:string[]}}  `policy` = a loaded policy (isLoadedPolicy) that is also SIGNED (isSignedPolicy), carrying `signed: {sequence, issued_at, expires_at, key_id,
 * root_fingerprint}`
 */
export const POLICY_SIGNATURE_DOMAIN = 'patelrep-developer-harness-v3-signed-policy\n'
export const SIGNED_POLICY_SCHEMA = 'patelrep.developer-harness-v3.signed-policy'
export const SIGNED_POLICY_VERSION = 2
export const MAX_POLICY_TTL_MS = 30 * 24 * 60 * 60 * 1000
const STATEMENT_KEYS = Object.freeze(['revision', 'parent_revision', 'sequence', 'issued_at', 'expires_at'])
const statementOk = (st) => exactKeys(st, STATEMENT_KEYS) && HEX64.test(st.revision) && (st.parent_revision === null || HEX64.test(st.parent_revision)) && Number.isSafeInteger(st.sequence) && st.sequence >= 1 &&
  Number.isSafeInteger(st.issued_at) && st.issued_at > 0 && Number.isSafeInteger(st.expires_at) && st.expires_at > st.issued_at
/** The exact bytes the owner root signs and the loader verifies (one function for both: the signing tool shows these bytes). Throws on anything that is not a well-formed statement. */
export function policySigningMessage(statement) {
  if (!statementOk(statement)) throw Object.assign(new TypeError('POLICY.SIGNED_MALFORMED'), { code: 'POLICY.SIGNED_MALFORMED' })
  return Buffer.from(`${POLICY_SIGNATURE_DOMAIN}${canonicalize({ revision: statement.revision, parent_revision: statement.parent_revision, sequence: statement.sequence, issued_at: statement.issued_at, expires_at: statement.expires_at })}`, 'utf8')
}
const SIGNED = new WeakSet()
export const isSignedPolicy = (p) => typeof p === 'object' && p !== null && SIGNED.has(p) && LOADED.has(p)
export function loadSignedPolicy(envelopeIn, { trustRoot, previous = null, now = Date.now() } = {}) {
  const no = (...problems) => ({ ok: false, problems })
  try {
    const env = structuredClone(envelopeIn)
    if (!isTrustRoot(trustRoot)) return no('POLICY.TRUST_ROOT_NOT_INSTALLED')
    if (!HEX64.test(trustRoot.fingerprint ?? '')) return no('POLICY.TRUST_ROOT_MISSING_OR_INVALID')
    const c = signedPolicyChecks(env, trustRoot, previous, now); if (!c.ok) return c
    const { st, s, r } = c
    const policy = deepFreeze({ revision: r.policy.revision, contract: structuredClone(r.policy.contract), trusted_keys: structuredClone(r.policy.trusted_keys), parent_revision: r.policy.parent_revision,
      signed: { sequence: st.sequence, issued_at: st.issued_at, expires_at: st.expires_at, key_id: s.key_id, root_fingerprint: trustRoot.fingerprint } })
    LOADED.add(policy); SIGNED.add(policy)
    return { ok: true, policy }
  } catch { return no('POLICY.LOAD_ERROR') }
}
/**
 * P14: for the owner's SIGNING TOOL (ops/owner-signer/policy-cli.mjs), which holds the root's private key but no installed root: exactly the loader's checks (signedPolicyChecks, the same function)
 * under a PLAIN root {key_id, public_key}. It returns FACTS only, never a policy object (nothing loaded, branded or usable as authority), so accepting an unbranded root here grants nothing.
 * @returns {{ok:true, revision:string, parent_revision:string|null, sequence:number, issued_at:number, expires_at:number}|{ok:false, problems:string[]}}
 */
export function checkSignedPolicyDocument(envelopeIn, { root, previous = null, now = Date.now() } = {}) {
  try {
    const env = structuredClone(envelopeIn)
    if (!exactKeys(root, ['key_id', 'public_key'])) return { ok: false, problems: ['POLICY.TRUST_ROOT_MISSING_OR_INVALID'] }
    const c = signedPolicyChecks(env, { key_id: root.key_id, public_key: root.public_key }, previous, now); if (!c.ok) return { ok: false, problems: c.problems }
    return { ok: true, revision: c.st.revision, parent_revision: c.st.parent_revision, sequence: c.st.sequence, issued_at: c.st.issued_at, expires_at: c.st.expires_at }
  } catch { return { ok: false, problems: ['POLICY.LOAD_ERROR'] } }
}
/** Every check of a signed policy after the trust-root brand, on an envelope already read once (structuredClone). @returns {{ok:true, st:object, s:object, r:{ok:true, policy:object}}|{ok:false, problems:string[]}} */
function signedPolicyChecks(env, trustRoot, previous, now) {
  const no = (...problems) => ({ ok: false, problems })
  { // a plain block: the reviewed check lines below keep their exact bytes and indentation (permanent mutation anchors M341-M343 match them)
    if (!v.id(trustRoot.key_id) || ed25519KeyIdentity(trustRoot.public_key) === null) return no('POLICY.TRUST_ROOT_MISSING_OR_INVALID')
    if (!exactKeys(env, ['schema', 'version', 'bundle', 'statement', 'signature']) || env.schema !== SIGNED_POLICY_SCHEMA) return no('POLICY.SIGNED_MALFORMED')
    if (env.version !== SIGNED_POLICY_VERSION) return no('POLICY.SIGNED_VERSION_UNSUPPORTED')
    const st = env.statement; const s = env.signature
    if (!statementOk(st)) return no('POLICY.SIGNED_MALFORMED')
    if (st.expires_at - st.issued_at > MAX_POLICY_TTL_MS) return no('POLICY.SIGNED_TTL_TOO_LONG')
    if (!exactKeys(s, ['alg', 'key_id', 'value']) || s.alg !== 'ed25519' || typeof s.value !== 'string' || !/^[A-Za-z0-9+/]{86}==$/.test(s.value)) return no('POLICY.SIGNED_MALFORMED')
    if (s.key_id !== trustRoot.key_id) return no('POLICY.SIGNER_NOT_TRUST_ROOT')
    let ok = false; try { ok = edVerify(null, policySigningMessage(st), createPublicKey({ key: Buffer.from(trustRoot.public_key, 'base64'), format: 'der', type: 'spki' }), Buffer.from(s.value, 'base64')) } catch { ok = false }
    if (!ok) return no('POLICY.SIGNATURE_INVALID')
    if (!isPlainObject(env.bundle) || env.bundle.parent_revision !== st.parent_revision) return no('POLICY.SIGNED_PARENT_MISMATCH')
    const root = env.bundle.contract?.owner_root_of_trust
    if (!isPlainObject(root) || root.key_id !== trustRoot.key_id || ed25519KeyIdentity(root.public_key) !== ed25519KeyIdentity(trustRoot.public_key)) return no('POLICY.ROOT_NOT_PINNED')
    const limitSkew = Number.isSafeInteger(env.bundle.contract?.limits?.evidence_clock_skew_seconds) ? env.bundle.contract.limits.evidence_clock_skew_seconds * 1000 : 0
    if (!Number.isSafeInteger(now) || st.issued_at > now + limitSkew) return no('POLICY.SIGNED_FROM_FUTURE')
    if (now > st.expires_at) return no('POLICY.SIGNED_EXPIRED')
    if (previous !== null) {
      if (!exactKeys(previous, ['revision', 'sequence']) || !HEX64.test(previous.revision) || !Number.isSafeInteger(previous.sequence) || previous.sequence < 1) return no('POLICY.PREVIOUS_INVALID')
      const same = st.sequence === previous.sequence && st.revision === previous.revision
      if (st.sequence === previous.sequence && st.revision !== previous.revision) return no('POLICY.SIGNED_EQUIVOCATION') // P15 (review of P12r3, L-5): two different policies signed at one sequence = a compromised root
      if (!same && !(st.sequence === previous.sequence + 1 && st.parent_revision === previous.revision)) return no(st.sequence <= previous.sequence ? 'POLICY.SIGNED_ROLLBACK' : 'POLICY.SIGNED_CHAIN_BREAK')
    }
    const r = loadPolicy(env.bundle, st.revision); if (!r.ok) return r
    return { ok: true, st, s, r }
  }
}
