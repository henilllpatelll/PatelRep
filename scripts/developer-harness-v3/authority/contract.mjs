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
const HEX64 = /^[0-9a-f]{64}$/
const exactKeys = (o, keys) => isPlainObject(o) && Object.keys(o).length === keys.length && keys.every((k) => Object.hasOwn(o, k))
const ed25519Spki = (b64) => { try { return typeof b64 === 'string' && createPublicKey({ key: Buffer.from(b64, 'base64'), format: 'der', type: 'spki' }).asymmetricKeyType === 'ed25519' } catch { return false } }
function ownerRootProblems(r) {
  if (!exactKeys(r, ['key_id', 'alg', 'public_key']) || !v.id(r.key_id) || r.alg !== 'ed25519' || !ed25519Spki(r.public_key)) return ['contract.owner_root_of_trust: must be exactly {key_id, alg: ed25519, public_key (Ed25519 SPKI)}']
  return []
}
function restoreTransitionProblems(t, root) {
  const bad = (m) => [`contract.restore_policy_transition: ${m}`]
  if (!exactKeys(t, ['mode', 'from_revision', 'from_policy_sha256', 'ledger_identity', 'restore_seq', 'continuation', 'predecessor_reader_key', 'valid_until', 'owner_signature'])) return bad('wrong members')
  if (!['routine', 'compromise'].includes(t.mode) || !HEX64.test(t.from_revision) || !HEX64.test(t.from_policy_sha256) || typeof t.ledger_identity !== 'string' || !t.ledger_identity || t.ledger_identity.length > 200) return bad('invalid mode / revision / ledger identity')
  if (!Number.isSafeInteger(t.restore_seq) || t.restore_seq < 1 || !Number.isSafeInteger(t.valid_until) || t.valid_until <= 0) return bad('invalid restore_seq / valid_until')
  const c = t.continuation
  if (!exactKeys(c, ['enumeration_digest', 'entry_count', 'merkle_root', 'authority_log_seq', 'witness_head']) || !HEX64.test(c.enumeration_digest) || !HEX64.test(c.merkle_root) || !Number.isSafeInteger(c.entry_count) || c.entry_count < 0 || c.entry_count > 100000 || !Number.isSafeInteger(c.authority_log_seq) || c.authority_log_seq < 0) return bad('invalid continuation')
  if (!exactKeys(c.witness_head, ['count', 'head_digest']) || !Number.isSafeInteger(c.witness_head.count) || c.witness_head.count < 0 || !HEX64.test(c.witness_head.head_digest)) return bad('invalid witness_head')
  if (!exactKeys(t.predecessor_reader_key, ['key_id', 'spki']) || !v.id(t.predecessor_reader_key.key_id) || !ed25519Spki(t.predecessor_reader_key.spki) || t.predecessor_reader_key.spki === root.public_key) return bad('invalid predecessor_reader_key')
  const s = t.owner_signature
  if (!exactKeys(s, ['alg', 'key_id', 'value']) || s.alg !== 'ed25519' || s.key_id !== root.key_id || typeof s.value !== 'string' || !/^[A-Za-z0-9+/]{86}==$/.test(s.value)) return bad('invalid owner_signature')
  const { owner_signature: _s, ...body } = t
  let ok = false; try { ok = edVerify(null, Buffer.from(`${RESTORE_TRANSITION_DOMAIN}${canonicalize(body)}`, 'utf8'), createPublicKey({ key: Buffer.from(root.public_key, 'base64'), format: 'der', type: 'spki' }), Buffer.from(s.value, 'base64')) } catch { ok = false }
  return ok ? [] : bad('owner signature does not verify under owner_root_of_trust')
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
    }
    if (a.class === 'allowed' && a.required_evidence?.length) p.push(`action ${name}: allowed actions take no evidence`)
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
      const der = pub.export({ type: 'spki', format: 'der' }).toString('base64')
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
    const tr = bundle.contract.restore_policy_transition; const root = bundle.contract.owner_root_of_trust
    if (tr !== undefined && (bundle.parent_revision === null || tr?.from_revision !== bundle.parent_revision)) problems.push('contract.restore_policy_transition: from_revision must equal the bundle parent_revision')
    if (root !== undefined && isPlainObject(root) && Object.values(bundle.trusted_keys).some((k) => isPlainObject(k) && k.public_key === root.public_key)) problems.push('contract.owner_root_of_trust: must not also be a trusted issuer key')
    if (problems.length) return { ok: false, problems: ['POLICY.INVALID', ...problems] }
    const revision = policyRevision(bundle)
    if (revision !== pinnedRevision) return { ok: false, problems: ['POLICY.REVISION_MISMATCH'] }
    const policy = deepFreeze({ revision, contract: structuredClone(bundle.contract), trusted_keys: structuredClone(bundle.trusted_keys), parent_revision: bundle.parent_revision })
    LOADED.add(policy)
    return { ok: true, policy }
  } catch { return { ok: false, problems: ['POLICY.LOAD_ERROR'] } }
}
