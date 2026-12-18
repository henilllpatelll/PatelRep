// Developer Harness V3 (V3 activation, WP-D) — P12r2 SEAL WIRING, prepared and DISABLED BY DEFAULT. restore-seal.mjs refuses a seal signed under an earlier policy revision with RESTORE.SEAL_POLICY_ROTATED; this module
// is the ONLY path by which such a seal can ever be honoured, and it refuses unless ALL of the following hold (today none does, so every rotation still fails closed exactly as before):
//   1. the caller opted in: verifyRestoreSeal / RestoreSealGate received `continuation` inputs (nothing does today);
//   2. the policy is a LOADED policy (authority/contract.mjs loadPolicy, owner-pinned revision) whose contract carries BOTH protected fields of proposal P12r2c — `owner_root_of_trust` (the pinned owner root key)
//      and `restore_policy_transition` (the owner-signed transition) — each strictly shaped (re-checked here even after the T1 loader validation lands);
//   3. the transition names exactly the loaded policy's `parent_revision` as `from_revision`, the seal's own signed policy revision is that predecessor, and restore/policy-transition.mjs verifyPolicyTransition accepts it
//      (owner signature, bindings, expiry of the FIELD, canonical enumeration with digest + Merkle root + count, the EXTERNAL witness head not behind or forked, the routine reader continuation);
//   4. the seal envelope verifies under the predecessor reader key ONLY (the window of that key is not consulted: MEMBERSHIP, never time), and BOTH the seal envelope's digest and the sealed inventory's digest are
//      MEMBERS of the committed enumeration (`honoured`). Compromise mode honours no predecessor-signed basis at all (re-issue under the new policy).
// The current witness head comes from the configured EXTERNAL witness read (the same read restore-seal.mjs uses for the revocation witness), never from the continuation inputs. Every refusal is RESTORE.SEAL_POLICY_ROTATED
// (detail names the cause) or RESTORE.SEAL_TRANSITION_UNAUTHENTICATED (a non-member basis). The ledger-side checks of verifyRestoreSeal (identity, epoch, evidence, inventory, authority log) still run afterwards, unchanged.
import { createPublicKey } from 'node:crypto'
import { isLoadedPolicy } from '../../authority/contract.mjs'
import { digestOf, isPlainObject } from '../../lib/canonical.mjs'
import { verifyRemoteObservation } from '../delivery/observation.mjs'
import { MAX_ENUMERATION, honoured, verifyPolicyTransition } from './policy-transition.mjs'

export const P12R2_CONTRACT_FIELDS = Object.freeze(['owner_root_of_trust', 'restore_policy_transition'])
const ROTATED = 'RESTORE.SEAL_POLICY_ROTATED'
const HEX64 = /^[0-9a-f]{64}$/
const KEY_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/
const refuse = (detail, code = ROTATED) => Object.freeze({ ok: false, code, detail })
const exact = (o, keys) => isPlainObject(o) && Object.keys(o).length === keys.length && keys.every((k) => Object.hasOwn(o, k))
/** Gamma C-1: key IDENTITY = the raw Ed25519 key of the PARSED key, accepted only in canonical encoding (the same rule as the P12r2c1 loader; kept local so historical reconstructions of the protected loader still import). */
export function keyIdentity(b64) {
  try {
    if (typeof b64 !== 'string' || b64.length > 512 || !/^[A-Za-z0-9+/]+={0,2}$/.test(b64)) return null
    const der = Buffer.from(b64, 'base64'); if (der.toString('base64') !== b64) return null
    const k = createPublicKey({ key: der, format: 'der', type: 'spki' }); if (k.asymmetricKeyType !== 'ed25519' || !k.export({ type: 'spki', format: 'der' }).equals(der)) return null
    const x = Buffer.from(k.export({ format: 'jwk' }).x, 'base64url'); return x.length === 32 ? x.toString('hex') : null
  } catch { return null }
}
const ed25519Spki = (b64) => keyIdentity(b64) !== null

/** Strict shape of the two protected fields (the same rule the T1 loader proposal adds). @returns {string|null} the first problem */
export function transitionFieldProblem(c) {
  const r = c?.owner_root_of_trust; const t = c?.restore_policy_transition
  if (r === undefined && t === undefined) return 'FIELD_ABSENT'
  if (!exact(r, ['key_id', 'alg', 'public_key']) || !KEY_ID.test(r.key_id) || r.alg !== 'ed25519' || !ed25519Spki(r.public_key)) return 'OWNER_ROOT_NOT_PINNED'
  const members = ['mode', 'from_revision', 'from_policy_sha256', 'ledger_identity', 'restore_seq', 'continuation', 'predecessor_reader_key', 'valid_until', 'owner_signature']
  if (!exact(t, members) && !(exact(t, [...members, 'predecessor_reader_key_retained']) && t.predecessor_reader_key_retained === true && t.mode === 'routine')) return 'FIELD_MALFORMED' // P12r3: explicit routine retention only
  if (!['routine', 'compromise'].includes(t.mode) || !HEX64.test(t.from_revision) || !HEX64.test(t.from_policy_sha256) || typeof t.ledger_identity !== 'string' || !t.ledger_identity || t.ledger_identity.length > 200) return 'FIELD_MALFORMED'
  if (!Number.isSafeInteger(t.restore_seq) || t.restore_seq < 1 || !Number.isSafeInteger(t.valid_until) || t.valid_until <= 0) return 'FIELD_MALFORMED'
  const k = t.continuation; if (!exact(k, ['enumeration_digest', 'entry_count', 'merkle_root', 'authority_log_seq', 'witness_head']) || !HEX64.test(k.enumeration_digest) || !HEX64.test(k.merkle_root)) return 'FIELD_MALFORMED'
  if (!Number.isSafeInteger(k.entry_count) || k.entry_count < 0 || k.entry_count > MAX_ENUMERATION || !Number.isSafeInteger(k.authority_log_seq) || k.authority_log_seq < 0) return 'FIELD_MALFORMED'
  if (!exact(k.witness_head, ['count', 'head_digest']) || !Number.isSafeInteger(k.witness_head.count) || k.witness_head.count < 0 || !HEX64.test(k.witness_head.head_digest)) return 'FIELD_MALFORMED'
  if (!exact(t.predecessor_reader_key, ['key_id', 'spki']) || !KEY_ID.test(t.predecessor_reader_key.key_id) || !ed25519Spki(t.predecessor_reader_key.spki)) return 'FIELD_MALFORMED'
  if (!exact(t.owner_signature, ['alg', 'key_id', 'value']) || t.owner_signature.alg !== 'ed25519' || t.owner_signature.key_id !== r.key_id || typeof t.owner_signature.value !== 'string') return 'FIELD_MALFORMED'
  if (keyIdentity(t.predecessor_reader_key.spki) === keyIdentity(r.public_key)) return 'FIELD_MALFORMED' // the owner root never doubles as a reader key (by key identity, Gamma C-1)
  return null
}

/** Gamma C-1 (defence in depth, mirrors the P12r2c1 loader): the owner root is no trusted key; the predecessor reader key is trusted only as delivery_verifier, and not at all in compromise mode. */
export function roleSeparationProblem(policy) {
  const c = policy?.contract; const tk = isPlainObject(policy?.trusted_keys) ? Object.values(policy.trusted_keys).filter(isPlainObject) : []
  const trusted = tk.map((k) => ({ identity: k.identity, key: keyIdentity(k.public_key) })).filter((k) => k.key !== null)
  const root = keyIdentity(c?.owner_root_of_trust?.public_key); const pred = keyIdentity(c?.restore_policy_transition?.predecessor_reader_key?.spki)
  if (root !== null && trusted.some((k) => k.key === root)) return 'ROLE_OVERLAP'
  if (pred !== null && trusted.some((k) => k.key === pred && (k.identity !== 'delivery_verifier' || c.restore_policy_transition.mode === 'compromise'))) return 'ROLE_OVERLAP'
  // P12r3 (owner decision on P12r2c1): the reader key stays trusted ONLY under the explicit, truthful, owner-signed retention statement
  if (pred !== null && trusted.some((k) => k.key === pred) !== (c.restore_policy_transition.predecessor_reader_key_retained === true)) return 'RETENTION_NOT_AUTHORIZED'
  return null
}

/** Is the protected wiring configured in THIS policy? (today: never — no loaded policy carries the fields) @returns {{ok:true}|{ok:false, code:string, detail:string}} */
export function transitionConfigured(policy) {
  if (!isLoadedPolicy(policy)) return refuse('POLICY_NOT_LOADED')
  const p = transitionFieldProblem(policy.contract); if (p) return refuse(p)
  const sep = roleSeparationProblem(policy); if (sep) return refuse(sep)
  if (policy.parent_revision === null || policy.contract.restore_policy_transition.from_revision !== policy.parent_revision) return refuse('BINDING_MISMATCH') // the transition continues exactly the pinned predecessor
  return Object.freeze({ ok: true })
}

/**
 * @param {{policy:object, envelope:object, inventory:object|null, ledgerIdentity:string, restoreSeq:number, witnessRead:((id:string)=>object)|null, now:number,
 *          continuation:{enumeration:string[], readerContinuation?:object|null, fromPolicySha256:string}}} o
 * @returns {{ok:true, observation:object, mode:string}|{ok:false, code:string, detail:string}}  `observation` = the seal observation verified under the predecessor key, for the remaining ledger checks
 */
export function verifyRotatedSeal({ policy, envelope, inventory, ledgerIdentity, restoreSeq, witnessRead, now, continuation }) {
  const cfg = transitionConfigured(policy); if (!cfg.ok) return cfg
  if (!isPlainObject(continuation)) return refuse('CONTINUATION_INPUTS_ABSENT')
  const t = policy.contract.restore_policy_transition; const root = policy.contract.owner_root_of_trust
  if (envelope?.payload?.policy_revision !== policy.parent_revision) return refuse('SEAL_NOT_OF_PREDECESSOR') // only a seal of exactly the predecessor policy can continue
  let w = null; try { w = typeof witnessRead === 'function' ? witnessRead(ledgerIdentity) : null } catch { w = null }
  if (!w?.ok || !isPlainObject(w.head)) return refuse('WITNESS_UNAVAILABLE') // the EXTERNAL witness, never a caller-supplied head
  const current = { from_revision: policy.parent_revision, from_policy_sha256: continuation.fromPolicySha256, ledger_identity: ledgerIdentity, restore_seq: restoreSeq, witness_head: { count: w.head.count, head_digest: w.head.head_digest } }
  const v = verifyPolicyTransition({ transition: t, ownerRoot: { key_id: root.key_id, spki: root.public_key }, current, enumeration: continuation.enumeration, readerContinuation: continuation.readerContinuation ?? null, now })
  if (!v.ok) return v
  // the seal itself, under the PREDECESSOR reader key only; the key window is not consulted (membership, never time)
  const pk = t.predecessor_reader_key
  const pv = { revision: policy.parent_revision, trusted_keys: { [pk.key_id]: { identity: 'delivery_verifier', alg: 'ed25519', public_key: pk.spki, not_before: '1970-01-01T00:00:00.000Z', not_after: '9999-12-31T23:59:59.999Z' } } }
  const o = verifyRemoteObservation(envelope, { policy: pv, now, expect: { task_id: 'repository' }, maxAgeMs: Number.MAX_SAFE_INTEGER })
  if (!o.ok) return refuse('SEAL_NOT_PREDECESSOR_SIGNED')
  const sealMember = honoured(v, digestOf(envelope), { signedBy: 'predecessor' }); if (!sealMember.ok) return refuse('SEAL_NOT_ENUMERATED', sealMember.code)
  if (!isPlainObject(inventory)) return refuse('INVENTORY_ABSENT')
  const invMember = honoured(v, digestOf(inventory), { signedBy: 'predecessor' }); if (!invMember.ok) return refuse('INVENTORY_NOT_ENUMERATED', invMember.code)
  return Object.freeze({ ok: true, observation: o.observation, mode: v.mode })
}
