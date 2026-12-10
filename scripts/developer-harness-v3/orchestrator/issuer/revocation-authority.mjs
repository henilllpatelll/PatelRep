// Developer Harness V3 (D3.9-R A3) — FIXTURE of the INDEPENDENT REVOCATION AUTHORITY. It holds the revocation-authority keys (never an owner decision key), appends hash-chained revocation entries when the owner asks
// for a revocation, and RE-ATTESTS the head automatically (`attest(now)`) so a fresh head exists without the owner signing anything periodically. Freshness is not weakened: an OwnerDecisions instance still refuses a
// head older than its `maxAgeMs`, and while the authority is unreachable decisions are refused (fail closed). LIVE: a separate account / device / service (B-INFRA, OWNER); fixture keys only, no real enrollment.
import { generateKeyPairSync, sign } from 'node:crypto'
import { canonicalize } from '../../lib/canonical.mjs'
import { REVOCATION_DOMAIN, REVOCATION_HEAD_DOMAIN, entryDigest } from '../restore/witness.mjs'

const ZERO = '0'.repeat(64)
export class RevocationAuthority {
  #keys = new Map(); #entries = []
  /** @param {{ledgerIdentity:string, keyIds?:string[]}} o */
  constructor({ ledgerIdentity, keyIds = ['revauth-1', 'revauth-2'] }) {
    this.ledgerIdentity = ledgerIdentity
    for (const id of keyIds) { const { privateKey, publicKey } = generateKeyPairSync('ed25519'); this.#keys.set(id, { privateKey, public_key: publicKey.export({ type: 'spki', format: 'der' }).toString('base64') }) }
  }
  /** The PUBLIC key set a verifier and the witness pin. */
  get publicKeys() { return Object.fromEntries([...this.#keys].map(([id, k]) => [id, { public_key: k.public_key }])) }
  #sig(domain, doc, by) { const k = this.#keys.get(by); if (!k) throw new Error('REVOCATION_AUTHORITY.UNKNOWN_SIGNER'); return { alg: 'ed25519', key_id: by, value: sign(null, Buffer.from(`${domain}${canonicalize(doc)}`, 'utf8'), k.privateKey).toString('base64') } }
  #signer(by) { const revoked = new Set(this.#entries.map((e) => e.key_id)); const id = by ?? [...this.#keys.keys()].find((k) => !revoked.has(k)); if (!id || revoked.has(id)) throw new Error('REVOCATION_AUTHORITY.NO_USABLE_SIGNER'); return id }
  /** Append a revocation of `keyId` (owner-requested). */
  revoke(keyId, { at = Date.now(), by = undefined } = {}) {
    const prev = this.#entries.at(-1) ? entryDigest(this.#entries.at(-1)) : ZERO
    const doc = { seq: this.#entries.length + 1, key_id: keyId, at, prev_digest: prev }; const e = { ...doc, signature: this.#sig(REVOCATION_DOMAIN, doc, this.#signer(by)) }; this.#entries.push(e); return e
  }
  /** Automated re-attestation: a fresh signed head over the current entries. */
  attest(now, { by = undefined } = {}) {
    const doc = { count: this.#entries.length, head_digest: this.#entries.at(-1) ? entryDigest(this.#entries.at(-1)) : ZERO, ledger_identity: this.ledgerIdentity, as_of: now }
    return { doc, signature: this.#sig(REVOCATION_HEAD_DOMAIN, doc, this.#signer(by)) }
  }
  /** What a chain source serves: every entry plus a head attested at `now`. */
  list(now) { return { entries: this.#entries.map((e) => ({ ...e, signature: { ...e.signature } })), head: this.attest(now) } }
}
