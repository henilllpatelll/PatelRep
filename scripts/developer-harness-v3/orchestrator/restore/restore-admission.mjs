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

const sigOk = (domain, d, s, authorities) => {
  const k = (Array.isArray(authorities) ? authorities : []).find((a) => a?.key_id === s.key_id); if (!k) return 'UNKNOWN_AUTHORITY'
  let good = false; try { good = verify(null, Buffer.from(`${domain}${canonicalize(d)}`, 'utf8'), createPublicKey({ key: Buffer.from(k.public_key, 'base64'), format: 'der', type: 'spki' }), Buffer.from(s.value, 'base64')) } catch { good = false }
  return good ? null : 'BAD_SIGNATURE'
}
/**
 * @param {object} adm untrusted `{doc, signature}`  @param {{authorities:{key_id:string, public_key:string}[], ledgerIdentity?:string, manifestSha256?:string, requireLive?:boolean}} o
 * D3.9-R2 (H1): a FIXTURE admission is explicitly simulated (`doc.simulated === true`); `requireLive` (every live recovery path) refuses it (RESTORE.ADMISSION_SIMULATED).
 * @returns {{ok:true, restore_seq:number, digest:string, key_id:string, simulated:boolean}|{ok:false, code:string}} total: never throws
 */
export function verifyRestoreAdmission(adm, { authorities = [], ledgerIdentity, manifestSha256, requireLive = false } = {}) {
  try {
    if (!isPlain(adm) || !isPlain(adm.doc) || !isPlain(adm.signature)) return { ok: false, code: 'RESTORE.ADMISSION_MISSING' }
    const d = adm.doc; const s = adm.signature
    if (d.schema !== RESTORE_ADMISSION_SCHEMA || typeof d.ledger_identity !== 'string' || !Number.isSafeInteger(d.restore_seq) || d.restore_seq < 1 || !HEX64.test(String(d.manifest_sha256)) || !Number.isSafeInteger(d.admitted_at) || (d.simulated !== undefined && d.simulated !== true)) return { ok: false, code: 'RESTORE.ADMISSION_MALFORMED' }
    if (s.alg !== 'ed25519' || typeof s.key_id !== 'string' || typeof s.value !== 'string' || s.key_id !== d.key_id) return { ok: false, code: 'RESTORE.ADMISSION_MALFORMED' }
    const bad = sigOk(RESTORE_ADMISSION_DOMAIN, d, s, authorities); if (bad) return { ok: false, code: `RESTORE.ADMISSION_${bad}` }
    if (ledgerIdentity !== undefined && d.ledger_identity !== ledgerIdentity) return { ok: false, code: 'RESTORE.ADMISSION_WRONG_LEDGER' }
    if (manifestSha256 !== undefined && d.manifest_sha256 !== manifestSha256) return { ok: false, code: 'RESTORE.ADMISSION_WRONG_BACKUP' }
    if (requireLive && d.simulated === true) return { ok: false, code: 'RESTORE.ADMISSION_SIMULATED' }
    return { ok: true, restore_seq: d.restore_seq, digest: digestOf(adm), key_id: s.key_id, simulated: d.simulated === true }
  } catch { return { ok: false, code: 'RESTORE.ADMISSION_MALFORMED' } }
}

export const RESTORE_EPOCH_SCHEMA = 'patelrep.developer-harness-v3.restore-epoch'
export const RESTORE_EPOCH_DOMAIN = 'patelrep-developer-harness-v3-restore-epoch\n'
export const RESTORE_EPOCH_MAX_AGE_MS = 10 * 60_000
/**
 * D3.9-R2 (H3) — the INDEPENDENTLY AUTHENTICATED latest restore epoch: the restore authority's signed statement of the highest sequence it has EVER admitted for a ledger identity (its own durable memory, outside the
 * restorable ledger). Authoritative recency comes from here, never from the last controller-written history row. @param {{authorities, ledgerIdentity, now, maxAgeMs?}} o
 * @returns {{ok:true, restore_seq:number, simulated:boolean}|{ok:false, code:string}} total
 */
export function verifyRestoreEpoch(att, { authorities = [], ledgerIdentity, now, maxAgeMs = RESTORE_EPOCH_MAX_AGE_MS } = {}) {
  try {
    if (!isPlain(att) || !isPlain(att.doc) || !isPlain(att.signature)) return { ok: false, code: 'RESTORE.EPOCH_ATTESTATION_MISSING' }
    const d = att.doc; const s = att.signature
    if (d.schema !== RESTORE_EPOCH_SCHEMA || typeof d.ledger_identity !== 'string' || !Number.isSafeInteger(d.restore_seq) || d.restore_seq < 0 || !Number.isSafeInteger(d.attested_at) || (d.simulated !== undefined && d.simulated !== true)) return { ok: false, code: 'RESTORE.EPOCH_ATTESTATION_MALFORMED' }
    if (s.alg !== 'ed25519' || typeof s.key_id !== 'string' || typeof s.value !== 'string' || s.key_id !== d.key_id) return { ok: false, code: 'RESTORE.EPOCH_ATTESTATION_MALFORMED' }
    const bad = sigOk(RESTORE_EPOCH_DOMAIN, d, s, authorities); if (bad) return { ok: false, code: `RESTORE.EPOCH_ATTESTATION_${bad}` }
    if (d.ledger_identity !== ledgerIdentity) return { ok: false, code: 'RESTORE.EPOCH_ATTESTATION_WRONG_LEDGER' }
    if (!Number.isSafeInteger(now) || d.attested_at > now + 60_000 || now - d.attested_at > maxAgeMs) return { ok: false, code: 'RESTORE.EPOCH_ATTESTATION_STALE' }
    return { ok: true, restore_seq: d.restore_seq, simulated: d.simulated === true }
  } catch { return { ok: false, code: 'RESTORE.EPOCH_ATTESTATION_MALFORMED' } }
}
