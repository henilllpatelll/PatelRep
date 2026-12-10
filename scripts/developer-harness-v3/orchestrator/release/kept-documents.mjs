// Developer Harness V3 (D3.9 R-50) — crash-safe handling of the reader-SIGNED documents of the merge / release / recovery paths (merge receipt, release admission, release receipt, production verification,
// recovery admission, recovery receipt; the release DECISION has had this since D3.7 F-3).
//
// THE PROBLEM. `accept()` records the evidence in the ledger; the controller then verifies the document and records its own state. A crash between the two used to lose the signed document while the evidence
// stayed accepted: the issuer re-served the old envelope (single emission per subject) together with a NEW document that could not be linked to it, so the path stalled until the evidence expired (<= 1 h).
//
// THE FIX (two halves).  (1) ISSUER: an envelope is stored with the document it was issued for and a duplicate emission re-serves that pair (issuer/release-reader.mjs `document()`).
//                        (2) CONTROLLER (this module): the bundle is written to the ledger's `meta` IN THE SAME TRANSACTION as the evidence acceptance (`DeliveryController.accept(..., { keep })`), re-verified
//                            on EVERY use, and dropped in the transaction that commits the step that consumed it.
//
// WHAT A KEPT DOCUMENT CAN NEVER BE (the `meta` row is controller-writable, so each of these is checked at use, not trusted at write):
//   * unsigned, mis-signed, signed under a key that is not the reader's, or for another kind / policy revision / digest  -> verifyDocument (documents.mjs)
//   * not linked to an accepted evidence row of that exact document (idempotency id + task + policy)                      -> verifyDocument with the evidence row
//   * linked to evidence the ledger INVALIDATED (e.g. the post-restore seal): never revived                               -> `invalidated_at IS NULL`
//   * linked to evidence that was CONSUMED (a replayed admission of an earlier request)                                    -> `consumed_at IS NULL`
//   * stale: the evidence expired, or the document is older than `keptDocumentMaxAgeMs`                                    -> dropped, re-issued from a fresh read
//   * for another subject: the key names the scope (release / request / recovery / task + candidate) and the CALLER re-checks the document's own fields against that exact scope (as before).
// Residual (documented, doc 66): a writer of `meta` can substitute only a GENUINE, linked, unexpired, unconsumed document of the same kind and scope; it cannot forge one.
import { verifyDocument } from './documents.mjs'

export const KEPT_DOCUMENT_MAX_AGE_MS = 3_600_000
export const keptKey = (kind, scope) => `kept_doc:${kind}:${scope}`

/** @returns {{evidence_id:string, issued:object}|null} a kept document that is STILL usable; an unusable one is deleted (the caller then asks the issuer again). */
export function readKept(L, policy, kind, scope, { maxAgeMs = KEPT_DOCUMENT_MAX_AGE_MS } = {}) {
  const key = keptKey(kind, scope)
  try {
    const kept = JSON.parse(L.meta(key) ?? 'null'); if (!kept) return null
    const ev = L.db.prepare('SELECT * FROM evidence WHERE evidence_id=?').get(kept.evidence_id)
    const v = ev && ev.invalidated_at === null && ev.consumed_at === null && ev.expires_at > L.now() ? verifyDocument(policy, kind, kept.issued, ev) : { ok: false }
    if (v.ok && Number.isFinite(v.document.observed_at) && L.now() - v.document.observed_at <= maxAgeMs && L.now() >= v.document.observed_at) return { evidence_id: kept.evidence_id, issued: kept.issued }
  } catch { /* an unreadable entry proves nothing */ }
  L.db.prepare('DELETE FROM meta WHERE key=?').run(key); return null
}
/** Drop the kept document of `scope` — call it INSIDE the transaction that commits the step which used it (a rolled-back step keeps the document for its retry). */
export const dropKept = (L, kind, scope) => { L.db.prepare('DELETE FROM meta WHERE key=?').run(keptKey(kind, scope)) }
/** `accept()` of the delivery controller with the document kept atomically, or the still-usable kept document (same result shape: {ok, evidence_id, issued}). */
export async function acceptKept(d, kind, op, params, scope, { maxAgeMs } = {}) {
  const kept = readKept(d.L, d.policy, kind, scope, { maxAgeMs }); if (kept) return { ok: true, evidence_id: kept.evidence_id, issued: kept.issued, kept: true }
  return d.accept(d.verifier, op, params, { keep: keptKey(kind, scope) })
}
