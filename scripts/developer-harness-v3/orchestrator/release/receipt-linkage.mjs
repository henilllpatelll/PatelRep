// Developer Harness V3 (D3.9 R-53) — a merge receipt ROW is the controller's own record; it is never the proof of a merge. This module re-establishes, from the ledger's accepted EVIDENCE and the policy's
// reader key, that a `merge_receipts` row really belongs to the task and candidate it names:
//   * `merge_receipts.evidence_id` has no foreign key (schema V5): a row naming a missing or unrelated evidence id is possible through any writer;
//   * `release_tasks` pairs a task id with a merge commit that only has to exist in `merge_receipts` (FK on the commit alone): a row pairing task X with the merge of task Y is possible.
// Checked here (the CONTROLLER-side half; the reader's half — its OWN issuance record per range member — is issuer/release-reader.mjs `authenticateRangeMerge` / `memberAuthentic`):
//   1. the evidence row exists, is a `merge_receipt` of the SAME task, issued by `delivery_verifier`;
//   2. its envelope signature verifies under the ACTIVE policy key of that identity (not only "was accepted once");
//   3. its idempotency id is `mrc-` + the first 48 hex of the row's `receipt_digest` (the document <-> evidence link) and its candidate matches the row's candidate;
//   4. the task's CURRENT candidate head is the receipt's candidate when the receipt is used for the CURRENT head (stale / wrong candidate).
// NOT required: that the evidence is still un-invalidated or unexpired. A merge is final (V5 trigger `delivery_milestones_merged_final`); a post-restore seal invalidates unconsumed evidence but never un-merges.
import { createPublicKey, verify } from 'node:crypto'
import { signingMessage } from '../../authority/evidence.mjs'
import { canonicalize, digestOf } from '../../lib/canonical.mjs'
import { DOCUMENT_DOMAIN } from './release-contract.mjs'

/** @returns {{ok:true}|{ok:false, code:string}} */
export function verifyReceiptLinkage(L, policy, rc, { currentHead = null } = {}) {
  try {
    if (!rc || typeof rc.evidence_id !== 'string') return { ok: false, code: 'RECEIPT.NO_EVIDENCE_ID' }
    const ev = L.db.prepare('SELECT * FROM evidence WHERE evidence_id=?').get(rc.evidence_id); if (!ev) return { ok: false, code: 'RECEIPT.EVIDENCE_MISSING' }
    if (ev.evidence_type !== 'merge_receipt' || ev.issuer_identity !== 'delivery_verifier') return { ok: false, code: 'RECEIPT.EVIDENCE_NOT_A_READER_MERGE_RECEIPT' }
    if (ev.task_id !== rc.task_id) return { ok: false, code: 'RECEIPT.EVIDENCE_FOR_ANOTHER_TASK' }
    const env = JSON.parse(ev.envelope_json); const p = env?.payload; const key = Object.hasOwn(policy.trusted_keys, env?.signature?.key_id) ? policy.trusted_keys[env.signature.key_id] : null
    if (!p || !key || key.identity !== 'delivery_verifier' || env.signature.alg !== 'ed25519') return { ok: false, code: 'RECEIPT.EVIDENCE_NOT_SIGNED_BY_READER' }
    if (!verify(null, signingMessage(p), createPublicKey({ key: Buffer.from(key.public_key, 'base64'), format: 'der', type: 'spki' }), Buffer.from(env.signature.value, 'base64'))) return { ok: false, code: 'RECEIPT.EVIDENCE_BAD_SIGNATURE' }
    if (p.evidence_type !== 'merge_receipt' || p.task_id !== rc.task_id) return { ok: false, code: 'RECEIPT.EVIDENCE_PAYLOAD_MISMATCH' }
    if (typeof rc.receipt_digest !== 'string' || p.idempotency_id !== `mrc-${rc.receipt_digest.slice(0, 48)}`) return { ok: false, code: 'RECEIPT.DOCUMENT_LINK_MISMATCH' }
    if (p.candidate_sha !== rc.candidate_sha) return { ok: false, code: 'RECEIPT.WRONG_CANDIDATE' }
    if (currentHead !== null && rc.candidate_sha !== currentHead) return { ok: false, code: 'RECEIPT.STALE_CANDIDATE' }
    // D3.9-R A9 (SEC-14): the row's MERGE COMMIT is bound to the reader-signed document itself (kept with the row at recording): signature under the reader key in the merge-receipt domain, digest = the
    // row's receipt_digest (which the evidence names), and the document's own task / candidate / merge commit. A row whose merge_commit_sha was rewritten has no document that signs it.
    let kept = null; try { kept = JSON.parse(L.meta(`merge_receipt_document:${rc.task_id}:${rc.merge_commit_sha}`) ?? 'null') } catch { kept = null }
    const doc = kept?.document; const sig = kept?.document_signature; const dk = sig && Object.hasOwn(policy.trusted_keys, sig.key_id) ? policy.trusted_keys[sig.key_id] : null
    if (!doc || !dk || dk.identity !== 'delivery_verifier' || sig.alg !== 'ed25519') return { ok: false, code: 'RECEIPT.DOCUMENT_UNAVAILABLE' }
    if (!verify(null, Buffer.from(`${DOCUMENT_DOMAIN.merge_receipt}${canonicalize(doc)}`, 'utf8'), createPublicKey({ key: Buffer.from(dk.public_key, 'base64'), format: 'der', type: 'spki' }), Buffer.from(sig.value, 'base64'))) return { ok: false, code: 'RECEIPT.DOCUMENT_BAD_SIGNATURE' }
    if (digestOf(doc) !== rc.receipt_digest || doc.kind !== 'merge_receipt' || doc.task_id !== rc.task_id || doc.candidate_sha !== rc.candidate_sha || doc.merge_commit_sha !== rc.merge_commit_sha) return { ok: false, code: 'RECEIPT.MERGE_COMMIT_NOT_BOUND' }
    return { ok: true }
  } catch { return { ok: false, code: 'RECEIPT.LINKAGE_ERROR' } }
}

/** Every `release_tasks` row of a release pairs a task with ITS OWN merge commit (the receipt of that commit names that task). @returns {{ok:true}|{ok:false, code:string, task_id?:string}} */
export function verifyReleaseMembers(L, policy, releaseId) {
  for (const m of L.db.prepare('SELECT * FROM release_tasks WHERE release_id=?').all(releaseId)) {
    const rc = L.db.prepare('SELECT * FROM merge_receipts WHERE merge_commit_sha=?').get(m.merge_commit_sha)
    if (!rc || rc.task_id !== m.task_id) return { ok: false, code: 'RECEIPT.MEMBER_COMMIT_NOT_THIS_TASKS', task_id: m.task_id }
    const l = verifyReceiptLinkage(L, policy, rc); if (!l.ok) return { ...l, task_id: m.task_id }
  }
  return { ok: true }
}
