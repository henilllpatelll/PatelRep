// Developer Harness V3 (gate batch 2026-12, doc 84 §5) — SIGNED APPROVAL at the broker: the merger and the publisher (`mark_ready`) verify the signed evidence of the exact candidate THEMSELVES, under their OWN
// signed policy, before any effect. The controller only CARRIES the envelopes; nothing it says about them is believed.
//   controller side  collectApproval (the held delivery package, its signature and the envelopes the package names) and buildEffectArgs (arguments built and size-checked BEFORE the dispatch linearization point,
//                    so an unbuildable or oversized request is a CERTAIN refusal, never an uncertain effect)
//   broker side      createApprovalVerifier (a signed policy or no verifier at all) -> verify(op, approval, facts): `facts` are the broker's own reads of GitHub
// What it proves: exactly the required evidence types, one envelope each, authentic, fresh, passing, bound to this repository, policy, task, fencing token, base, head and tree, and to the reader-signed package that
// names this pull request. What it does NOT prove (doc 84 §7): the independence of the reviewer from the author (G-ISSUER-INDEPENDENT-FACTS), single use, or a verdict issued after the package.
import { createPublicKey, verify as edVerify } from 'node:crypto'
import { isSignedPolicy } from '../../authority/contract.mjs'
import { isSatisfying, validateEvidence } from '../../authority/evidence.mjs'
import { canonicalize, digestOf } from '../../lib/canonical.mjs'

export const PACKAGE_DOMAIN = 'patelrep-developer-harness-v3-delivery-package\n'
export const PACKAGE_SCHEMA = 'patelrep.developer-harness-v3.delivery-verification-package'
/** The evidence each approved broker operation needs: exactly these types, one envelope each. */
export const APPROVAL_EVIDENCE = Object.freeze({
  merge_pull: Object.freeze(['delivery_verification', 'independent_review', 'security_review', 'ci_gate', 'staging_gate']),
  mark_ready: Object.freeze(['independent_review', 'security_review', 'ci_gate']),
})
/** The argument bound of the live ports and account services (64 KB; a test keeps the three equal). */
export const MAX_EFFECT_ARGS_BYTES = 64 * 1024
const PACKAGE_KEYS = Object.freeze(['schema', 'version', 'simulated', 'task_id', 'repository', 'base_sha', 'candidate_sha', 'tree_digest', 'patch_digest', 'policy_revision', 'fencing_token', 'pr_number', 'branch', 'main_at_verification', 'evidence', 'ci', 'staging', 'verified_at', 'merge_authority'])
/** Never a valid context id (spaces): the broker cannot learn the author's context, so it only checks that both reviews carry one and that the two differ. */
const AUTHOR_CONTEXT_NOT_PROVEN_HERE = 'author context not proven at the broker'
const plain = (x) => x !== null && typeof x === 'object' && !Array.isArray(x) && Object.getPrototypeOf(x) === Object.prototype
const exactKeys = (o, keys) => plain(o) && Object.keys(o).length === keys.length && keys.every((k) => Object.hasOwn(o, k))
const SHA = /^[0-9a-f]{40}$/
const coded = (code) => Object.assign(new Error(code), { code })

// ------------------------------------------------------------------ controller side
/**
 * The approval of one task's candidate: the HELD package and the envelopes it names (plus the delivery verification issued for exactly that package). Throws a coded error when a part is missing.
 * @param {object} L ledger  @param {{package:object, package_digest:string, signature:object}|null} held  packageOf(L, task, head)
 */
export function collectApproval(L, op, taskId, held) {
  if (!plain(held?.package) || !plain(held.signature)) throw coded('DELIVERY.APPROVAL_PACKAGE_MISSING')
  const envelopeOf = (row) => { try { return JSON.parse(row.envelope_json) } catch { return null } }
  const evidence = APPROVAL_EVIDENCE[op].map((type) => {
    let e = null
    if (type === 'delivery_verification') {
      const id = `dvp-${String(held.package_digest).slice(0, 48)}`
      e = L.db.prepare("SELECT envelope_json FROM evidence WHERE task_id=? AND evidence_type='delivery_verification' AND candidate_sha=? AND invalidated_at IS NULL ORDER BY accepted_at DESC").all(taskId, held.package.candidate_sha).map(envelopeOf).find((x) => x?.payload?.idempotency_id === id)
    } else {
      const named = (held.package.evidence ?? []).find((x) => x.type === type)
      const row = named ? L.db.prepare('SELECT envelope_json FROM evidence WHERE evidence_id=? AND task_id=? AND evidence_type=? AND invalidated_at IS NULL').get(named.evidence_id, taskId, type) : null
      e = row ? envelopeOf(row) : null
    }
    if (!e) throw coded(`DELIVERY.APPROVAL_EVIDENCE_MISSING:${type}`)
    return e
  })
  return { package: held.package, package_signature: held.signature, evidence }
}
/** Build an effect's arguments and bound them. Call it BEFORE the linearization point: a refusal here proves nothing was sent. @returns {{ok:true, args:object}|{ok:false, code:string}} */
export function buildEffectArgs(build) {
  try {
    const args = build()
    return Buffer.byteLength(JSON.stringify(args)) > MAX_EFFECT_ARGS_BYTES ? { ok: false, code: 'DELIVERY.EFFECT_ARGS_TOO_LARGE' } : { ok: true, args }
  } catch (e) { return { ok: false, code: String(e?.code ?? 'DELIVERY.EFFECT_ARGS_FAILED').slice(0, 80) } }
}

// ------------------------------------------------------------------ broker side
const VERIFIERS = new WeakSet()
export const isApprovalVerifier = (x) => typeof x === 'object' && x !== null && VERIFIERS.has(x)

/** @param {{policy:object, clock?:()=>number}} o  `policy` MUST come from authority/contract.mjs loadSignedPolicy in THIS process; anything else gets no verifier. */
export function createApprovalVerifier({ policy, clock = Date.now } = {}) {
  if (!isSignedPolicy(policy)) throw coded('APPROVAL.POLICY_NOT_SIGNED')
  if (typeof clock !== 'function') throw coded('APPROVAL.CLOCK_INVALID')

  /** The package was signed by the policy's delivery_verifier key, valid now. */
  const packageAuthentic = (pkg, s, now) => {
    if (!exactKeys(s, ['alg', 'key_id', 'value']) || s.alg !== 'ed25519' || typeof s.key_id !== 'string' || typeof s.value !== 'string' || !/^[A-Za-z0-9+/]{86}==$/.test(s.value)) return false
    const key = Object.hasOwn(policy.trusted_keys, s.key_id) ? policy.trusted_keys[s.key_id] : null
    if (!key || key.identity !== 'delivery_verifier' || now < Date.parse(key.not_before) || now >= Date.parse(key.not_after)) return false
    try { return edVerify(null, Buffer.from(`${PACKAGE_DOMAIN}${canonicalize(pkg)}`, 'utf8'), createPublicKey({ key: Buffer.from(key.public_key, 'base64'), format: 'der', type: 'spki' }), Buffer.from(s.value, 'base64')) } catch { return false }
  }

  /** @returns {string|null} the first problem. `f` = {repository, number, branch, head_sha, tree_sha, main_sha} as the BROKER read them (main_sha only for a merge). */
  function problem(op, approvalIn, f) {
    if (!Object.hasOwn(APPROVAL_EVIDENCE, op)) return 'OPERATION'
    const now = clock(); if (!Number.isSafeInteger(now) || now > policy.signed.expires_at) return 'POLICY_EXPIRED'
    if (!plain(f) || !SHA.test(f.head_sha ?? '') || !SHA.test(f.tree_sha ?? '') || (op === 'merge_pull' && !SHA.test(f.main_sha ?? ''))) return 'FACTS'
    const approval = structuredClone(approvalIn) // read once
    if (!exactKeys(approval, ['package', 'package_signature', 'evidence']) || !Array.isArray(approval.evidence)) return 'MALFORMED'
    const pkg = approval.package
    if (!exactKeys(pkg, PACKAGE_KEYS) || pkg.schema !== PACKAGE_SCHEMA || pkg.version !== 1 || !Array.isArray(pkg.evidence) || !pkg.evidence.every(plain)) return 'PACKAGE_MALFORMED'
    if (pkg.simulated !== false) return 'PACKAGE_SIMULATED'
    if (!packageAuthentic(pkg, approval.package_signature, now)) return 'PACKAGE_SIGNATURE'
    if (pkg.repository !== f.repository || pkg.policy_revision !== policy.revision) return 'PACKAGE_POLICY'
    if (pkg.pr_number !== f.number || pkg.branch !== f.branch || pkg.candidate_sha !== f.head_sha || pkg.tree_digest !== f.tree_sha) return 'PACKAGE_NOT_THIS_PULL'
    if (pkg.base_sha !== pkg.main_at_verification) return 'PACKAGE_BASE'
    if (op === 'merge_pull' && pkg.base_sha !== f.main_sha) return 'MAIN_MOVED'

    const need = APPROVAL_EVIDENCE[op]; const got = new Map()
    for (const e of approval.evidence) { const type = e?.payload?.evidence_type; if (!need.includes(type)) return 'EVIDENCE_UNEXPECTED'; if (got.has(type)) return 'EVIDENCE_DUPLICATE'; got.set(type, e) }
    const binding = { repository: f.repository, base_sha: pkg.base_sha, candidate_sha: f.head_sha, tree_digest: f.tree_sha, patch_digest: pkg.patch_digest, policy_revision: policy.revision }
    const contexts = []
    for (const type of need) {
      const label = type.toUpperCase(); if (!got.has(type)) return `MISSING_${label}`
      const r = validateEvidence(got.get(type), { policy, now, binding, task: { task_id: pkg.task_id, fencing_token: pkg.fencing_token }, authorContextId: AUTHOR_CONTEXT_NOT_PROVEN_HERE })
      if (!r.ok || r.payload.evidence_type !== type) return `INVALID_${label}`
      if (!isSatisfying(r.payload)) return `NOT_PASSING_${label}`
      if (type === 'delivery_verification') { if (r.payload.idempotency_id !== `dvp-${digestOf(pkg).slice(0, 48)}`) return 'VERIFICATION_NOT_THIS_PACKAGE'; continue }
      const named = pkg.evidence.filter((x) => x.type === type)
      if (named.length !== 1 || named[0].digest !== r.digest || named[0].evidence_id !== r.payload.evidence_id) return `NOT_IN_PACKAGE_${label}`
      if (type === 'independent_review' || type === 'security_review') contexts.push(r.payload.context_id)
    }
    if (new Set(contexts).size !== contexts.length) return 'REVIEWS_SHARE_CONTEXT'
    return null
  }
  const verifier = Object.freeze({
    /** @returns {{ok:true}|{ok:false, code:string}} never throws */
    verify(op, approval, facts) { let p; try { p = problem(op, approval, facts) } catch { p = 'ERROR' } return p === null ? { ok: true } : { ok: false, code: p } },
  })
  VERIFIERS.add(verifier); return verifier
}
