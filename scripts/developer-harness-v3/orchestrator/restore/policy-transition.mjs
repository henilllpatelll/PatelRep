// Developer Harness V3 — P12r2 (proposals/P12r2-d39r2-restore-policy-transition.design.json): the CONTINUATION VERIFIER for a restore across a policy revision. Pure ordinary code. V3 activation WP-D: it is
// reachable ONLY through the disabled-by-default seal wiring restore/policy-transition-seal.mjs (a boundary test enforces that), which refuses unless the LOADED policy carries the protected P12r2c contract fields
// (`owner_root_of_trust`, `restore_policy_transition`; loader validation = frozen T1 proposal, owner root of trust). No policy carries them today, so every rotation keeps failing closed with
// RESTORE.SEAL_POLICY_ROTATED (restore-seal.mjs), exactly as before.
// Rule adopted by P12r2: authority crosses a policy revision ONLY by MEMBERSHIP in an enumerated, owner-committed set of historical bases — never by a signed time, never by the mere validity of a predecessor
// signature. Ordering is anchored in the append-only authority-log position and the external monotonic witness head recorded in the continuation.
//   routine     the outgoing reader key is not suspected: the reader's own continuation statement (signed under the predecessor key, before rotation) and the owner's signature must commit to the SAME enumeration;
//               a predecessor-signed basis is honoured only if its digest is a MEMBER.
//   compromise  the outgoing key is suspected: NO predecessor-signed basis is honoured, enumerated or not; the enumeration only lists what the new reader may RE-EXAMINE and re-issue under the new policy.
import { createHash, createPublicKey, verify } from 'node:crypto'
import { canonicalize } from '../../lib/canonical.mjs'

export const TRANSITION_DOMAIN = 'patelrep-developer-harness-v3-restore-policy-transition\n'
export const CONTINUATION_DOMAIN = 'patelrep-developer-harness-v3-restore-continuation\n'
export const MAX_ENUMERATION = 100_000
const HEX64 = /^[0-9a-f]{64}$/
const ROTATED = 'RESTORE.SEAL_POLICY_ROTATED'
const sha = (s) => createHash('sha256').update(s).digest('hex')
const plain = (x) => x !== null && typeof x === 'object' && !Array.isArray(x) && Object.getPrototypeOf(x) === Object.prototype
const refuse = (detail) => Object.freeze({ ok: false, code: ROTATED, detail })

/** sha256 of the canonical sorted digest list. */
export const enumerationDigest = (list) => sha(canonicalize(list))
/** Binary Merkle root over the sorted leaves (leaf = sha256('L'+d), node = sha256('N'+l+r); an odd node is promoted unchanged). */
export function merkleRoot(list) {
  if (!list.length) return sha('EMPTY')
  let level = list.map((d) => sha(`L${d}`))
  while (level.length > 1) { const n = []; for (let i = 0; i < level.length; i += 2) n.push(i + 1 < level.length ? sha(`N${level[i]}${level[i + 1]}`) : level[i]); level = n }
  return level[0]
}
/** A membership proof for `digest` in the sorted list, or null. */
export function merkleProof(list, digest) {
  let idx = list.indexOf(digest); if (idx < 0) return null
  const proof = []; let level = list.map((d) => sha(`L${d}`))
  while (level.length > 1) { const sib = idx ^ 1; if (sib < level.length) proof.push({ side: sib < idx ? 'L' : 'R', hash: level[sib] }); const n = []; for (let i = 0; i < level.length; i += 2) n.push(i + 1 < level.length ? sha(`N${level[i]}${level[i + 1]}`) : level[i]); level = n; idx = Math.floor(idx / 2) }
  return proof
}
export function verifyMerkleProof(root, digest, proof) {
  if (!HEX64.test(String(digest)) || !Array.isArray(proof) || proof.length > 64) return false
  let h = sha(`L${digest}`); for (const p of proof) { if (!p || !HEX64.test(String(p.hash)) || !['L', 'R'].includes(p.side)) return false; h = p.side === 'L' ? sha(`N${p.hash}${h}`) : sha(`N${h}${p.hash}`) }
  return h === root
}
const sigOk = (domain, body, sig, spkiB64) => { try { const k = createPublicKey({ key: Buffer.from(spkiB64, 'base64'), format: 'der', type: 'spki' }); return k.asymmetricKeyType === 'ed25519' && sig?.alg === 'ed25519' && typeof sig.value === 'string' && verify(null, Buffer.from(`${domain}${canonicalize(body)}`, 'utf8'), k, Buffer.from(sig.value, 'base64')) } catch { return false } }
const withoutSig = (o, k) => { const { [k]: _omit, ...rest } = o; return rest }

/**
 * @param {{transition:object, ownerRoot:{key_id:string, spki:string}, current:{from_revision:string, from_policy_sha256:string, ledger_identity:string, restore_seq:number, witness_head:{count:number, head_digest:string}},
 *          enumeration:string[], readerContinuation?:object, now:number}} o
 * @returns {{ok:true, mode:'routine'|'compromise', members:Set<string>, predecessorKey:{key_id:string, spki:string}}|{ok:false, code:'RESTORE.SEAL_POLICY_ROTATED', detail:string}}
 */
export function verifyPolicyTransition({ transition: t, ownerRoot, current, enumeration, readerContinuation = null, now }) {
  if (!plain(t)) return refuse('FIELD_ABSENT')
  if (!plain(ownerRoot) || typeof ownerRoot.spki !== 'string') return refuse('OWNER_ROOT_UNAVAILABLE') // an unavailable root of trust is never a pass
  if (t.owner_signature?.key_id !== ownerRoot.key_id || !sigOk(TRANSITION_DOMAIN, withoutSig(t, 'owner_signature'), t.owner_signature, ownerRoot.spki)) return refuse('OWNER_SIGNATURE_INVALID')
  if (!['routine', 'compromise'].includes(t.mode)) return refuse('MODE_UNKNOWN')
  if (!plain(current) || t.from_revision !== current.from_revision || t.from_policy_sha256 !== current.from_policy_sha256 || t.ledger_identity !== current.ledger_identity || t.restore_seq !== current.restore_seq) return refuse('BINDING_MISMATCH')
  if (!Number.isSafeInteger(now) || !Number.isSafeInteger(t.valid_until) || now > t.valid_until) return refuse('EXPIRED')
  const c = t.continuation; if (!plain(c) || !HEX64.test(String(c.enumeration_digest)) || !HEX64.test(String(c.merkle_root)) || !Number.isSafeInteger(c.entry_count) || !Number.isSafeInteger(c.authority_log_seq) || !plain(c.witness_head)) return refuse('CONTINUATION_MALFORMED')
  // the enumeration: available, bounded, strictly sorted (no duplicate, no reorder), every entry a digest, and EXACTLY the committed digest / root / count (truncation, padding and reordering all change them)
  if (!Array.isArray(enumeration)) return refuse('ENUMERATION_UNAVAILABLE')
  if (enumeration.length > MAX_ENUMERATION) return refuse('ENUMERATION_OVER_BOUND')
  for (let i = 0; i < enumeration.length; i += 1) if (!HEX64.test(String(enumeration[i])) || (i > 0 && !(enumeration[i - 1] < enumeration[i]))) return refuse('ENUMERATION_NOT_CANONICAL')
  if (enumeration.length !== c.entry_count || enumerationDigest(enumeration) !== c.enumeration_digest || merkleRoot(enumeration) !== c.merkle_root) return refuse('ENUMERATION_MISMATCH')
  // the witness only moves forward: the current head must be at or beyond the committed one, and equal to it at the committed count
  const w = c.witness_head; const cw = current.witness_head
  if (!plain(cw) || !Number.isSafeInteger(cw.count) || !Number.isSafeInteger(w.count) || !HEX64.test(String(w.head_digest))) return refuse('WITNESS_UNAVAILABLE')
  if (cw.count < w.count) return refuse('WITNESS_BEHIND')
  if (cw.count === w.count && cw.head_digest !== w.head_digest) return refuse('WITNESS_FORKED')
  const pk = t.predecessor_reader_key; if (!plain(pk) || typeof pk.key_id !== 'string' || typeof pk.spki !== 'string') return refuse('PREDECESSOR_KEY_MISSING')
  if (t.mode === 'routine') {
    // the reader's own statement, signed under the OUTGOING key before rotation, must commit to exactly the same enumeration and positions
    const r = readerContinuation; if (!plain(r) || !plain(r.statement) || r.signature?.key_id !== pk.key_id || !sigOk(CONTINUATION_DOMAIN, r.statement, r.signature, pk.spki)) return refuse('READER_CONTINUATION_INVALID')
    const s = r.statement; if (s.enumeration_digest !== c.enumeration_digest || s.merkle_root !== c.merkle_root || s.entry_count !== c.entry_count || s.authority_log_seq !== c.authority_log_seq || s.witness_head?.count !== w.count || s.witness_head?.head_digest !== w.head_digest || s.ledger_identity !== t.ledger_identity) return refuse('READER_CONTINUATION_DISAGREES')
  }
  return Object.freeze({ ok: true, mode: t.mode, members: new Set(enumeration), predecessorKey: Object.freeze({ ...pk }) })
}

/**
 * Is ONE presented historical basis honoured under the new policy? Never by its claimed time. `signedBy` = 'predecessor' when it verifies only under the predecessor reader key.
 * @returns {{ok:true}|{ok:false, code:string}}
 */
export function honoured(verified, basisDigest, { signedBy }) {
  if (!verified?.ok) return { ok: false, code: ROTATED }
  if (signedBy !== 'predecessor') return { ok: false, code: 'RESTORE.SEAL_TRANSITION_UNAUTHENTICATED' } // a new-policy basis is judged by the ordinary rules, not by this continuation
  if (verified.mode === 'compromise') return { ok: false, code: 'RESTORE.SEAL_TRANSITION_UNAUTHENTICATED' } // re-issue under the new policy; the old key's word is never enough
  return verified.members.has(basisDigest) ? { ok: true } : { ok: false, code: 'RESTORE.SEAL_TRANSITION_UNAUTHENTICATED' }
}
