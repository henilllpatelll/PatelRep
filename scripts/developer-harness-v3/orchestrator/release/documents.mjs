// Developer Harness V3 (D3.7) — verification of the reader-signed release documents (merge receipt, release decision, admissions, receipts, production verification).
// A document is trusted ONLY when (1) its Ed25519 signature verifies under the ACTIVE policy's key for the `delivery_verifier` identity in the document's own domain, (2) its canonical
// digest equals the digest the reader reported, and (3) the accepted evidence it travels with names that digest (`<prefix>-<48 hex>` idempotency id) for the same task and policy.
// The controller never trusts its own copy of a document field it did not get through this check.
import { createPublicKey, verify } from 'node:crypto'
import { canonicalize, digestOf } from '../../lib/canonical.mjs'
import { DOCUMENT_DOMAIN, DOCUMENT_PREFIX } from './release-contract.mjs'

/** @returns {{ok:true, document:object, digest:string}|{ok:false, code:string}} */
export function verifyDocument(policy, kind, issued, evidenceRow = null) {
  try {
    if (!Object.hasOwn(DOCUMENT_DOMAIN, kind)) return { ok: false, code: 'DOCUMENT.UNKNOWN_KIND' }
    const doc = structuredClone(issued?.document); const sig = issued?.document_signature
    if (!doc || !sig || sig.alg !== 'ed25519') return { ok: false, code: 'DOCUMENT.MISSING' }
    const key = Object.hasOwn(policy.trusted_keys, sig.key_id) ? policy.trusted_keys[sig.key_id] : null
    if (!key || key.identity !== 'delivery_verifier') return { ok: false, code: 'DOCUMENT.KEY_NOT_A_READER' }
    const ok = verify(null, Buffer.from(`${DOCUMENT_DOMAIN[kind]}${canonicalize(doc)}`, 'utf8'), createPublicKey({ key: Buffer.from(key.public_key, 'base64'), format: 'der', type: 'spki' }), Buffer.from(sig.value, 'base64'))
    if (!ok) return { ok: false, code: 'DOCUMENT.BAD_SIGNATURE' }
    const digest = digestOf(doc); if (digest !== issued.document_digest) return { ok: false, code: 'DOCUMENT.DIGEST_MISMATCH' }
    if (doc.policy_revision !== policy.revision || doc.kind !== kind) return { ok: false, code: 'DOCUMENT.NOT_FOR_THIS_POLICY_OR_KIND' }
    if (evidenceRow) {
      const p = JSON.parse(evidenceRow.envelope_json).payload
      if (p.idempotency_id !== `${DOCUMENT_PREFIX[kind]}-${digest.slice(0, 48)}` || p.task_id !== doc.task_id || p.policy_revision !== policy.revision) return { ok: false, code: 'DOCUMENT.EVIDENCE_LINK_MISMATCH' }
    }
    return { ok: true, document: doc, digest }
  } catch { return { ok: false, code: 'DOCUMENT.VALIDATION_ERROR' } }
}
