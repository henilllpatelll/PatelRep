// Developer Harness V3 (D3.9-C/D) — INDEPENDENT FRESHNESS WITNESS and REVOCATION-CHAIN VERIFICATION (doc 63 §4). SIMULATED / fixture-tested: the witness account, its store location and the owner's separate signing device
// are NOT provisioned (G-LEDGER-FRESHNESS-WITNESS, G-OWNER-SIGNER-IDENTITY, G-ISSUER-ACCOUNTS).
//
// WITNESS. The reader periodically signs a checkpoint of the ledger it reads through its own read-only handle: { ledger_identity, authority_seq, tail_digest, checkpoint_seq, at }. It keeps them in ITS store with a
//   strictly increasing checkpoint_seq and REFUSES to sign a ledger whose authority position went BACKWARDS (a rolled-back file). A restore is admitted only from a backup whose authority position is at least the newest
//   checkpoint's (a backup older than the witness is a rollback).
// REVOCATION CHAIN. Owner-key revocations are entries { seq, key_id, at, prev_digest } signed by an owner key, hash-chained, and a separately signed HEAD { count, head_digest }: a source that omits, reorders or truncates an
//   entry cannot satisfy the head, a gap in `seq` is visible, and a forged entry has no valid signature. Completeness is relative to the head the owner signed, which is why the owner (separate device) must keep it current.
import { createHash, createPublicKey, verify as edVerify } from 'node:crypto'
import { canonicalize, digestOf } from '../../lib/canonical.mjs'
import { verifyRemoteObservation } from '../delivery/observation.mjs'

export const CHECKPOINT_SUBJECT = 'ledger_checkpoint:main'
export const REVOCATION_DOMAIN = 'patelrep-developer-harness-v3-owner-revocation\n'
export const REVOCATION_HEAD_DOMAIN = 'patelrep-developer-harness-v3-owner-revocation-head\n'

/** What the reader signs, from ITS read-only handle. `previous` = the newest checkpoint it already holds ({authority_seq, checkpoint_seq}) or null. */
export function buildCheckpoint(L, previous, at) {
  const id = L.meta('ledger_id'); if (typeof id !== 'string' || !id) return { ok: false, code: 'WITNESS.LEDGER_IDENTITY_MISSING' }
  const authority_seq = L.db.prepare('SELECT COALESCE(MAX(seq),0) s FROM authority_log').get().s
  if (previous && authority_seq < previous.authority_seq) return { ok: false, code: 'WITNESS.LEDGER_ROLLED_BACK' } // the reader never signs a rewound ledger
  if (previous && previous.ledger_identity !== id) return { ok: false, code: 'WITNESS.LEDGER_IDENTITY_CHANGED' }
  const tail = L.db.prepare('SELECT seq, kind, ref FROM authority_log ORDER BY seq DESC LIMIT 20').all()
  return { ok: true, details: { ledger_identity: id, authority_seq, tail_digest: digestOf(tail), checkpoint_seq: (previous?.checkpoint_seq ?? 0) + 1, at } }
}
/** Verify a checkpoint envelope (reader signature, the subject, bounded age optional) and return its details. */
export function verifyCheckpoint(envelope, { policy, now, maxAgeMs = Number.MAX_SAFE_INTEGER }) {
  const v = verifyRemoteObservation(envelope, { policy, now, expect: { task_id: 'repository', subject: CHECKPOINT_SUBJECT }, maxAgeMs }); return v.ok ? { ok: true, details: v.observation.details } : { ok: false, code: 'WITNESS.CHECKPOINT_INVALID', problems: v.problems.slice(0, 3) }
}
/**
 * A restore is admitted only from a backup NOT older than the newest witnessed checkpoint of THIS ledger identity. `manifest` = { authority_seq, ledger_identity? }. Without a witness the decision is `witness_unavailable`
 * (never a pass): the owner decides with the evidence of what is missing.
 */
export function restoreAdmission(manifest, checkpoint) {
  if (!checkpoint) return { ok: false, code: 'RESTORE.WITNESS_UNAVAILABLE' }
  if (manifest.ledger_identity && manifest.ledger_identity !== checkpoint.ledger_identity) return { ok: false, code: 'RESTORE.BACKUP_OF_ANOTHER_LEDGER' }
  if (!Number.isSafeInteger(manifest.authority_seq) || manifest.authority_seq < checkpoint.authority_seq) return { ok: false, code: 'RESTORE.BACKUP_OLDER_THAN_WITNESS' }
  return { ok: true }
}

const keyOf = (keys, id) => (Object.hasOwn(keys, id) ? keys[id] : null)
const sigOk = (domain, doc, sig, keys) => { try { const k = keyOf(keys, sig?.key_id); if (!k || sig.alg !== 'ed25519') return false; return edVerify(null, Buffer.from(`${domain}${canonicalize(doc)}`, 'utf8'), createPublicKey({ key: Buffer.from(k.public_key, 'base64'), format: 'der', type: 'spki' }), Buffer.from(sig.value, 'base64')) } catch { return false } }
export const entryDigest = (e) => createHash('sha256').update(canonicalize({ seq: e.seq, key_id: e.key_id, at: e.at, prev_digest: e.prev_digest })).digest('hex')
/**
 * Verify a revocation list against its signed head. @param {{entries:object[], head:{doc:{count:number, head_digest:string}, signature:object}}} list  @param {Record<string,{public_key:string}>} ownerKeys
 * @returns {{ok:true, revoked:string[], count:number}|{ok:false, code:string}}
 */
export function verifyRevocationChain(list, ownerKeys) {
  if (!list || !Array.isArray(list.entries) || !list.head?.doc) return { ok: false, code: 'REVOCATION.MALFORMED' }
  if (!sigOk(REVOCATION_HEAD_DOMAIN, list.head.doc, list.head.signature, ownerKeys)) return { ok: false, code: 'REVOCATION.HEAD_NOT_SIGNED_BY_OWNER' }
  let prev = '0'.repeat(64); const revoked = []
  for (let i = 0; i < list.entries.length; i += 1) {
    const e = list.entries[i]; const doc = { seq: e.seq, key_id: e.key_id, at: e.at, prev_digest: e.prev_digest }
    if (e.seq !== i + 1) return { ok: false, code: 'REVOCATION.SEQUENCE_GAP' }
    if (e.prev_digest !== prev) return { ok: false, code: 'REVOCATION.CHAIN_BROKEN' }
    if (!sigOk(REVOCATION_DOMAIN, doc, e.signature, ownerKeys)) return { ok: false, code: 'REVOCATION.ENTRY_NOT_SIGNED_BY_OWNER' }
    revoked.push(e.key_id); prev = entryDigest(e)
  }
  if (list.head.doc.count !== list.entries.length) return { ok: false, code: list.entries.length < list.head.doc.count ? 'REVOCATION.TRUNCATED' : 'REVOCATION.EXTRA_ENTRIES' }
  if (list.head.doc.head_digest !== prev) return { ok: false, code: 'REVOCATION.HEAD_MISMATCH' }
  return { ok: true, revoked, count: list.entries.length }
}

/**
 * D3.9 (OwnerDecisions integration): verify a revocation chain AND bind it to the ledger it is used for. verifyRevocationChain() proves the chain is internally consistent and signed by a pinned owner key; this adds the
 * properties a consumer needs before it may rely on the chain:
 *   * IDENTITY  the owner-signed head names THIS ledger (`ledger_identity`): a chain (or head) made for another ledger, or an unbound one, is refused;
 *   * FRESHNESS the owner-signed head carries `as_of`; a head from the future or older than `maxAgeMs` is refused (a stale chain cannot show the latest revocation);
 *   * SIGNER    the head signer and every entry signer must not already be revoked: a revoked key cannot extend or re-sign the list that revokes it.
 * What it cannot establish (kept explicit): an OLDER owner-signed head that omits later revocations is only detected against memory the consumer keeps (OwnerDecisions remembers the highest head it has seen).
 * @returns {{ok:true, revoked:string[], count:number, as_of:number, head_digest:string, head_signer:string}|{ok:false, code:string}}
 */
export function verifyBoundRevocationChain(list, ownerKeys, { ledgerIdentity, now, maxAgeMs }) {
  const r = verifyRevocationChain(list, ownerKeys); if (!r.ok) return r
  const doc = list.head.doc
  if (typeof ledgerIdentity !== 'string' || !ledgerIdentity || doc.ledger_identity !== ledgerIdentity) return { ok: false, code: 'REVOCATION.WRONG_CHAIN_IDENTITY' }
  if (!Number.isSafeInteger(doc.as_of) || doc.as_of > now + 60_000) return { ok: false, code: 'REVOCATION.HEAD_TIME_INVALID' }
  if (!(now - doc.as_of <= maxAgeMs)) return { ok: false, code: 'REVOCATION.HEAD_STALE' }
  if (r.revoked.includes(list.head.signature.key_id)) return { ok: false, code: 'REVOCATION.HEAD_SIGNER_REVOKED' }
  const seen = new Set(); for (const e of list.entries) { if (seen.has(e.signature.key_id)) return { ok: false, code: 'REVOCATION.ENTRY_SIGNED_AFTER_REVOCATION' }; seen.add(e.key_id) }
  return { ok: true, revoked: r.revoked, count: r.count, as_of: doc.as_of, head_digest: doc.head_digest, head_signer: list.head.signature.key_id }
}
