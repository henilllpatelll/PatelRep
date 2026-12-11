// Developer Harness V3 (D3.9-R A4) — FIXTURE of the INDEPENDENT RESTORE ADMISSION AUTHORITY (owner-authorized in a live deployment). Like the generation issuer it lives with the issuers, outside the controller's import
// graph; controller and reader code only VERIFY (restore/restore-admission.mjs). Its restore sequence per ledger identity is its OWN durable memory (explicitly created; a missing or corrupt store refuses to admit), so a
// restored ledger can never make it forget a restore. LIVE: separate account / service / key (G-ISSUER-ACCOUNTS), not provisioned.
import { createPublicKey, generateKeyPairSync, sign } from 'node:crypto'
import { readFileSync, renameSync, writeFileSync } from 'node:fs'
import { canonicalize } from '../../lib/canonical.mjs'
import { RESTORE_ADMISSION_DOMAIN, RESTORE_ADMISSION_SCHEMA, RESTORE_EPOCH_DOMAIN, RESTORE_EPOCH_SCHEMA } from '../restore/restore-admission.mjs'
const fail = (code) => Object.assign(new Error(code), { code })
const STORE = `${RESTORE_ADMISSION_SCHEMA}.authority`

export class RestoreAdmissionAuthority {
  #priv; #file
  constructor({ file, keyId = 'restore-authority-fixture', privateKey = null }) {
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,60}$/.test(String(keyId))) throw fail('RESTORE.AUTHORITY_BAD_KEY_ID')
    const kp = privateKey ? { privateKey, publicKey: createPublicKey(privateKey) } : generateKeyPairSync('ed25519')
    this.#priv = kp.privateKey; this.keyId = keyId; this.#file = file; RestoreAdmissionAuthority.#load(file)
    this.authority = Object.freeze({ key_id: keyId, public_key: kp.publicKey.export({ format: 'der', type: 'spki' }).toString('base64') })
  }
  static #load(file) {
    let j; try { j = JSON.parse(readFileSync(file, 'utf8')) } catch (e) { throw fail(e?.code === 'ENOENT' ? 'RESTORE.AUTHORITY_UNINITIALIZED' : 'RESTORE.AUTHORITY_STATE_CORRUPT') }
    if (j?.schema !== STORE || typeof j.sequences !== 'object' || j.sequences === null || Object.values(j.sequences).some((n) => !Number.isSafeInteger(n) || n < 0)) throw fail('RESTORE.AUTHORITY_STATE_CORRUPT')
    return j
  }
  /** Explicit trusted initialization (refuses to overwrite existing state). */
  static create({ file, keyId, privateKey = null }) { writeFileSync(file, JSON.stringify({ schema: STORE, sequences: {} }), { flag: 'wx' }); return new RestoreAdmissionAuthority({ file, keyId, privateKey }) }
  /** The authority's own memory for a ledger identity (0 = never restored). */
  sequence(ledgerIdentity) { return RestoreAdmissionAuthority.#load(this.#file).sequences[ledgerIdentity] ?? 0 }
  /** Admit ONE restore of `ledgerIdentity` from the backup `manifestSha256`: the next sequence number, made durable BEFORE the admission is returned (a crash burns a number, never reuses one). */
  admit({ ledgerIdentity, manifestSha256, at = Date.now() }) {
    if (typeof ledgerIdentity !== 'string' || !ledgerIdentity) throw fail('RESTORE.LEDGER_IDENTITY_REQUIRED')
    if (!/^[0-9a-f]{64}$/.test(String(manifestSha256))) throw fail('RESTORE.MANIFEST_REQUIRED')
    const j = RestoreAdmissionAuthority.#load(this.#file); const seq = (j.sequences[ledgerIdentity] ?? 0) + 1
    writeFileSync(`${this.#file}.tmp`, JSON.stringify({ ...j, sequences: { ...j.sequences, [ledgerIdentity]: seq } })); renameSync(`${this.#file}.tmp`, this.#file)
    const doc = { schema: RESTORE_ADMISSION_SCHEMA, ledger_identity: ledgerIdentity, restore_seq: seq, manifest_sha256: manifestSha256, admitted_at: at, key_id: this.keyId, simulated: true } // D3.9-R2 (H1): a fixture admission says so
    return Object.freeze({ doc: Object.freeze(doc), signature: Object.freeze({ alg: 'ed25519', key_id: this.keyId, value: sign(null, Buffer.from(`${RESTORE_ADMISSION_DOMAIN}${canonicalize(doc)}`, 'utf8'), this.#priv).toString('base64') }) })
  }
  /** D3.9-R2 (H3): a signed statement of the HIGHEST sequence this authority ever admitted for `ledgerIdentity` (0 = never) — read from its own durable memory (a missing / corrupt store throws: no statement). */
  attestEpoch({ ledgerIdentity, at = Date.now() }) {
    if (typeof ledgerIdentity !== 'string' || !ledgerIdentity) throw fail('RESTORE.LEDGER_IDENTITY_REQUIRED')
    const doc = { schema: RESTORE_EPOCH_SCHEMA, ledger_identity: ledgerIdentity, restore_seq: this.sequence(ledgerIdentity), attested_at: at, key_id: this.keyId, simulated: true }
    return Object.freeze({ doc: Object.freeze(doc), signature: Object.freeze({ alg: 'ed25519', key_id: this.keyId, value: sign(null, Buffer.from(`${RESTORE_EPOCH_DOMAIN}${canonicalize(doc)}`, 'utf8'), this.#priv).toString('base64') }) })
  }
}
