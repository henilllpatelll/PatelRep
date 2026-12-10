// Developer Harness V3 (D3.9-R A4: SEC-04, TRU-11, D3.8 F-1) — the AUTHENTICATED RESTORE ADMISSION. A restore epoch is no longer the count of controller-writable `ledger_restored` history rows (appending one row
// used to obtain a fresh seal over an altered ledger: re-baselining). An epoch exists only for a restore the INDEPENDENT restore authority admitted: a signed document binding the ledger identity, the authority's own
// strictly increasing restore sequence (its memory lives OUTSIDE the restorable ledger) and the restored backup's manifest digest. This module VERIFIES only (controller / reader side); the signing fixture lives with the
// issuers (issuer/restore-admission-authority.mjs). LIVE: the authority is an owner-authorized service with its own account, key and store (G-ISSUER-ACCOUNTS, G-LEDGER-FRESHNESS-WITNESS) — not provisioned.
import { createPublicKey, verify } from 'node:crypto'
import { canonicalize, digestOf } from '../../lib/canonical.mjs'

export const RESTORE_ADMISSION_SCHEMA = 'patelrep.developer-harness-v3.restore-admission'
export const RESTORE_ADMISSION_DOMAIN = 'patelrep-developer-harness-v3-restore-admission\n'
const isPlain = (x) => typeof x === 'object' && x !== null && !Array.isArray(x) && Object.getPrototypeOf(x) === Object.prototype
const HEX64 = /^[0-9a-f]{64}$/

/**
 * @param {object} adm untrusted `{doc, signature}`  @param {{authorities:{key_id:string, public_key:string}[], ledgerIdentity?:string, manifestSha256?:string}} o
 * @returns {{ok:true, restore_seq:number, digest:string, key_id:string}|{ok:false, code:string}} total: never throws
 */
export function verifyRestoreAdmission(adm, { authorities = [], ledgerIdentity, manifestSha256 } = {}) {
  try {
    if (!isPlain(adm) || !isPlain(adm.doc) || !isPlain(adm.signature)) return { ok: false, code: 'RESTORE.ADMISSION_MISSING' }
    const d = adm.doc; const s = adm.signature
    if (d.schema !== RESTORE_ADMISSION_SCHEMA || typeof d.ledger_identity !== 'string' || !Number.isSafeInteger(d.restore_seq) || d.restore_seq < 1 || !HEX64.test(String(d.manifest_sha256)) || !Number.isSafeInteger(d.admitted_at)) return { ok: false, code: 'RESTORE.ADMISSION_MALFORMED' }
    if (s.alg !== 'ed25519' || typeof s.key_id !== 'string' || typeof s.value !== 'string' || s.key_id !== d.key_id) return { ok: false, code: 'RESTORE.ADMISSION_MALFORMED' }
    const k = (Array.isArray(authorities) ? authorities : []).find((a) => a?.key_id === s.key_id); if (!k) return { ok: false, code: 'RESTORE.ADMISSION_UNKNOWN_AUTHORITY' }
    let good = false; try { good = verify(null, Buffer.from(`${RESTORE_ADMISSION_DOMAIN}${canonicalize(d)}`, 'utf8'), createPublicKey({ key: Buffer.from(k.public_key, 'base64'), format: 'der', type: 'spki' }), Buffer.from(s.value, 'base64')) } catch { good = false }
    if (!good) return { ok: false, code: 'RESTORE.ADMISSION_BAD_SIGNATURE' }
    if (ledgerIdentity !== undefined && d.ledger_identity !== ledgerIdentity) return { ok: false, code: 'RESTORE.ADMISSION_WRONG_LEDGER' }
    if (manifestSha256 !== undefined && d.manifest_sha256 !== manifestSha256) return { ok: false, code: 'RESTORE.ADMISSION_WRONG_BACKUP' }
    return { ok: true, restore_seq: d.restore_seq, digest: digestOf(adm), key_id: s.key_id }
  } catch { return { ok: false, code: 'RESTORE.ADMISSION_MALFORMED' } }
}
