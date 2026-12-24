// Gate batch (doc 84 §5) test support — SYNTHETIC signed approvals only: fresh test keys, a synthetic signed policy and a delivery package marked `simulated: false` ONLY so the live verifier's rules can be tested.
import { sign } from 'node:crypto'
import { signingMessage } from '../../authority/evidence.mjs'
import { canonicalize, digestOf } from '../../lib/canonical.mjs'
import { APPROVAL_EVIDENCE, PACKAGE_DOMAIN, PACKAGE_SCHEMA, createApprovalVerifier } from '../../orchestrator/delivery/approval.mjs'
import { PATCH, evidence, iso, makeKeys } from '../helpers.mjs'
import { makeSignedPolicy } from './signed-policy.mjs'

export const AT = Date.parse('2026-12-02T12:00:00Z')
/** One approval world. `f` = the facts GitHub shows ({repository, number, branch, head_sha, tree_sha, main_sha}). */
export function approvalWorld(f, { keys = makeKeys(), clock = () => AT, at = AT } = {}) {
  const sp = makeSignedPolicy({ keys }); if (!sp.policy) throw new Error(sp.problems.join())
  const policy = sp.policy; const verifier = createApprovalVerifier({ policy, clock })
  /** `over: {field: undefined}` = an envelope signed WITHOUT that field */
  const env = (type, over = {}, o = {}) => {
    const drop = Object.keys(over).filter((k) => over[k] === undefined); const e = envelope(type, Object.fromEntries(Object.entries(over).filter(([k]) => !drop.includes(k))), o); if (!drop.length) return e
    for (const k of drop) delete e.payload[k]
    return { ...e, signature: { ...e.signature, value: sign(null, signingMessage(e.payload), keys.privateKeys[e.signature.key_id]).toString('base64') } }
  }
  const envelope = (type, over, o) => evidence(type, { policy, keys, ...o, over: { repository: f.repository, base_sha: f.main_sha, candidate_sha: f.head_sha, tree_digest: f.tree_sha, issued_at: iso(at - 60_000), expires_at: iso(at + 1_800_000), ...over } })
  const signPackage = (pkg, keyId = 'k-delivery_verifier') => ({ alg: 'ed25519', key_id: keyId, value: sign(null, Buffer.from(`${PACKAGE_DOMAIN}${canonicalize(pkg)}`, 'utf8'), keys.privateKeys[keyId]).toString('base64') })
  /** `pkg` patches the package BEFORE signing; `over[type]` patches that envelope BEFORE signing. */
  const approval = (op, { pkg = {}, over = {}, signer } = {}) => {
    if (op === 'push_ref') return { evidence: APPROVAL_EVIDENCE.push_ref.map((t) => env(t, over[t])) } // published before any package exists (doc 85)
    const reviews = ['independent_review', 'security_review', 'ci_gate', 'staging_gate'].map((t) => env(t, over[t]))
    const p = { schema: PACKAGE_SCHEMA, version: 1, simulated: false, task_id: 'task-1', repository: f.repository, base_sha: f.main_sha, candidate_sha: f.head_sha, tree_digest: f.tree_sha, patch_digest: PATCH, policy_revision: policy.revision,
      fencing_token: 7, pr_number: f.number, branch: f.branch, main_at_verification: f.main_sha, evidence: reviews.map((e) => ({ type: e.payload.evidence_type, evidence_id: e.payload.evidence_id, digest: digestOf(e.payload), expires_at: at + 1_800_000 })),
      ci: [], staging: { run_id: 1, attempt: 1, run_attempt: 1 }, verified_at: at, merge_authority: 'NONE', ...pkg }
    const all = [env('delivery_verification', { idempotency_id: `dvp-${digestOf(p).slice(0, 48)}`, ...over.delivery_verification }), ...reviews]
    return { package: p, package_signature: signPackage(p, signer), evidence: all.filter((e) => APPROVAL_EVIDENCE[op].includes(e.payload.evidence_type)) }
  }
  return { policy, keys, verifier, env, signPackage, approval }
}
