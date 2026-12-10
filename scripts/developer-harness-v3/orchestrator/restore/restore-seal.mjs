// Developer Harness V3 (D3.9 / D3.8 F-1) — the RESTORE SEAL verified against a READER-SIGNED, controller-unwritable record. SIMULATED and fixture-tested; the independent issuer account, the witness and the revocation
// source it depends on are NOT provisioned (G-ISSUER-ACCOUNTS, G-LEDGER-FRESHNESS-WITNESS) — see doc 66 §F-1 for exactly what this does and does not establish.
//
// THE PROBLEM (doc 59 §6, R-D38-11). After a restore the controller seals the ledger (`sealAfterRestore`: intents -> uncertain, every unconsumed evidence row invalidated, leases unverified). Whether the ledger
// "is sealed" was judged from MUTABLE metadata the controller (or any writer of the file during the restricted pre-seal window) can edit: `meta` markers, an evidence `invalidated_at`, history rows.
//
// THE DESIGN IMPLEMENTED HERE (doc 63 §5): the seal decision moves out of controller-writable state.
//   1. Right after the restore is sealed — inside the exclusive restore window — the READER (its own read-only handle, its own key) issues ONE signed `restore_seal` observation for the restore epoch and keeps it in ITS
//      store (issuer/release-reader.mjs `observe_restore_seal`; the first request for an epoch is the seal for that epoch, later requests return the stored one: the controller can never ask for a "fresh" seal).
//   2. The seal commits to: the ledger identity, the restore epoch (derived from the append-only recovery history) and manifest digest, the authority-log position, and the digest + count of EVERY evidence row
//      accepted at or before the seal (and that none of them was usable). It is a signature, not a marker.
//   3. Every authority-bearing tick re-verifies it (RestoreSealGate): signature under the active reader key; the SAME ledger and epoch; the pre-seal evidence set unchanged (a back-dated or altered row changes the
//      digest); NO pre-seal evidence usable again (an `invalidated_at` set back to NULL = a revived row); the authority log not rewound. Any difference -> refuse (`RESTORE.SEAL_*`), nothing progresses.
// WHAT THIS DOES NOT CLOSE (kept explicit): interference BEFORE the reader reads (the seal then covers the altered state — bounded only by the exclusive restore window and the witness); a writer holding the
// reader's key or store; a file replacement with a consistent older ledger plus an older seal (needs the freshness witness); the reader sharing the controller's account. F-1 stays activation-blocking.
import { digestOf } from '../../lib/canonical.mjs'
import { verifyRemoteObservation } from '../delivery/observation.mjs'
import { enqueueOutbox } from '../ledger/intents.mjs'
import { verifyRestoreAdmission } from './restore-admission.mjs'
import { buildInventory, checkInventory, inventoryCounts } from './seal-inventory.mjs'

export const SEAL_REPOSITORY_TASK = 'repository'
export const SEAL_SUBJECT = (epoch) => `restore_seal:${epoch}`
export const SEAL_REVERIFY_MS = 60_000

/** The restore state as the APPEND-ONLY history shows it (same derivation as ops/owner/challenge.mjs restoreState, without importing the ops layer). */
export function restoreHistory(L) {
  const rows = L.db.prepare("SELECT detail_json FROM recovery_history WHERE kind='ledger_restored' AND task_id IS NULL ORDER BY recovery_id").all(); const meta = L.meta('restored_from'); const count = rows.length
  if (count === 0 && meta === null) return { restored: false, count: 0, epoch: 'none', manifest_sha256: null, admission: null, restore_seq: null }
  let sha = null; let admission = null; try { const d = JSON.parse(rows.at(-1)?.detail_json ?? 'null'); if (typeof d?.sha256 === 'string' && /^[0-9a-f]{64}$/.test(d.sha256)) sha = d.sha256; admission = d?.admission ?? null } catch { sha = null; admission = null }
  // D3.9-R A4 (SEC-04): the epoch is the INDEPENDENT authority's restore sequence from the admission the latest restore carries — never the count of controller-writable history rows (appending a row re-baselined the seal)
  const seq = Number.isSafeInteger(admission?.doc?.restore_seq) && admission.doc.restore_seq > 0 ? admission.doc.restore_seq : null; const tag = String(sha ?? meta ?? 'unknown').replace(/[^A-Za-z0-9_.-]/g, '_').slice(0, 64)
  return { restored: true, count, epoch: seq !== null ? `a${seq}:${tag}` : `unadmitted:${count}:${tag}`, manifest_sha256: sha, admission, restore_seq: seq }
}
const evidenceFacts = (L, at) => {
  const rows = L.db.prepare('SELECT evidence_id, payload_digest, invalidated_at, consumed_at FROM evidence WHERE accepted_at <= ? ORDER BY evidence_id').all(at)
  return { count: rows.length, digest: digestOf(rows.map((r) => [r.evidence_id, r.payload_digest])), usable: rows.filter((r) => r.invalidated_at === null && r.consumed_at === null).length }
}
const authoritySeq = (L) => L.db.prepare('SELECT COALESCE(MAX(seq),0) s FROM authority_log').get().s

/**
 * What the READER signs, computed from ITS OWN read-only handle. @returns {{ok:true, epoch:string, details:object}|{ok:false, code:string}}
 * Refused when the ledger was never restored, or when the restore is NOT sealed yet (usable pre-seal evidence exists): a seal is a statement about a sealed ledger.
 */
export function buildSealDetails(L, at, { authorities = [], witness = null } = {}) {
  const rs = restoreHistory(L); if (!rs.restored) return { ok: false, code: 'RESTORE.NOT_RESTORED' }
  const ev = evidenceFacts(L, at); if (ev.usable !== 0) return { ok: false, code: 'RESTORE.NOT_YET_SEALED' }
  const id = L.meta('ledger_id'); if (typeof id !== 'string' || !id) return { ok: false, code: 'RESTORE.LEDGER_IDENTITY_MISSING' }
  // D3.9-R A4: only an ADMITTED restore is sealed (the independent authority's signed admission for THIS ledger and THIS backup), and the seal commits to the COMPLETE authority state (seal-inventory.mjs)
  if (rs.restore_seq === null) return { ok: false, code: 'RESTORE.EPOCH_NOT_ADMITTED' }
  const a = verifyRestoreAdmission(rs.admission, { authorities, ledgerIdentity: id, manifestSha256: rs.manifest_sha256 ?? undefined }); if (!a.ok) return { ok: false, code: a.code }
  let wv = null; if (witness) { const w = witness(id); if (!w?.ok) return { ok: false, code: 'RESTORE.WITNESS_UNAVAILABLE' }; wv = w.head ? { count: w.head.count, head_digest: w.head.head_digest } : { count: 0, head_digest: null } }
  const inventory = buildInventory(L)
  return { ok: true, epoch: rs.epoch, inventory, details: { ledger_identity: id, restore_epoch: rs.epoch, manifest_sha256: rs.manifest_sha256, seal_at: at, pre_seal_evidence_count: ev.count, pre_seal_evidence_digest: ev.digest, authority_seq: authoritySeq(L), witness_checkpoint_id: null,
    restore_seq: a.restore_seq, admission_digest: a.digest, inventory_digest: digestOf(inventory), inventory_counts: inventoryCounts(inventory), revocation_witness: wv } }
}

/**
 * Verify a seal envelope against the CURRENT ledger. @returns {{ok:true, epoch:string, seal_at:number}|{ok:false, code:string}}
 * `L` is the controller's own handle: nothing it holds is trusted — the signature, the identity and the recomputed evidence set decide.
 */
export function verifyRestoreSeal(L, policy, envelope, { now = L.now(), inventory = null, witness = null } = {}) {
  const rs = restoreHistory(L); if (!rs.restored) return { ok: true, epoch: 'none', seal_at: 0, unrestored: true }
  if (!envelope) return { ok: false, code: 'RESTORE.SEAL_MISSING' }
  const v = verifyRemoteObservation(envelope, { policy, now, expect: { task_id: SEAL_REPOSITORY_TASK, subject: SEAL_SUBJECT(rs.epoch) }, maxAgeMs: Number.MAX_SAFE_INTEGER })
  if (!v.ok) return { ok: false, code: /WRONG_SUBJECT/.test(v.problems.join()) ? 'RESTORE.SEAL_WRONG_EPOCH' : 'RESTORE.SEAL_INVALID', problems: v.problems.slice(0, 3) }
  const d = v.observation.details
  if (d.ledger_identity !== L.meta('ledger_id')) return { ok: false, code: 'RESTORE.SEAL_WRONG_LEDGER' }
  if (d.restore_epoch !== rs.epoch || d.manifest_sha256 !== rs.manifest_sha256) return { ok: false, code: 'RESTORE.SEAL_WRONG_EPOCH' }
  if (!Number.isSafeInteger(d.seal_at) || d.seal_at > now + 60_000) return { ok: false, code: 'RESTORE.SEAL_INVALID' }
  const ev = evidenceFacts(L, d.seal_at)
  if (ev.usable !== 0) return { ok: false, code: 'RESTORE.SEAL_EVIDENCE_REVIVED' } // an invalidated pre-seal row is usable again
  if (ev.count !== d.pre_seal_evidence_count || ev.digest !== d.pre_seal_evidence_digest) return { ok: false, code: 'RESTORE.SEAL_EVIDENCE_ALTERED' } // inserted, back-dated, removed or rewritten
  if (authoritySeq(L) < d.authority_seq) return { ok: false, code: 'RESTORE.SEAL_AUTHORITY_REWOUND' }
  // D3.9-R A4: the seal names the ADMITTED restore (sequence + admission digest of the restore the history shows NOW) and the reader's inventory of the complete authority state, re-checked against the ledger
  if (!Number.isSafeInteger(d.restore_seq) || d.restore_seq !== rs.restore_seq || d.admission_digest !== digestOf(rs.admission)) return { ok: false, code: 'RESTORE.SEAL_WRONG_EPOCH' }
  if (!inventory || digestOf(inventory) !== d.inventory_digest) return { ok: false, code: 'RESTORE.SEAL_INVENTORY_MISMATCH' }
  const c = checkInventory(L, policy, inventory, { sealAt: d.seal_at }); if (!c.ok) return { ok: false, code: c.code, table: c.table }
  // the external monotonic revocation witness (outside the restorable ledger) may only have moved FORWARD since the seal; it is required whenever the seal recorded it
  if (d.revocation_witness) { const w = typeof witness === 'function' ? witness(d.ledger_identity) : null; if (!w?.ok) return { ok: false, code: 'RESTORE.WITNESS_UNAVAILABLE' }; if ((w.head?.count ?? 0) < d.revocation_witness.count) return { ok: false, code: 'RESTORE.WITNESS_BEHIND_SEAL' } }
  return { ok: true, epoch: rs.epoch, seal_at: d.seal_at }
}

/**
 * The gate every authority-bearing controller tick asks first. `fetchSeal()` returns the reader's stored seal for the CURRENT epoch (requesting it from the reader on first use). A restored ledger without a seal that
 * verifies makes NOTHING progress (`RESTORE.SEAL_*`), and the refusal is recorded once per code. An unrestored ledger passes untouched. Re-verification is time-bounded (cheap re-check of the recomputed facts).
 */
export class RestoreSealGate {
  #cache = null; #status = null
  constructor({ ledger, policy, fetchSeal, now = () => ledger.now(), reverifyMs = SEAL_REVERIFY_MS, witness = null }) { Object.assign(this, { L: ledger, policy, fetchSeal, now, reverifyMs, witness }) } // `witness(ledgerIdentity)`: a READ of the external revocation witness (D3.9-R A4)
  /**
   * The gate ALWAYS consults the reader — also for a ledger that looks unrestored: the reader remembers every epoch it sealed, so a ledger whose restore history AND mirrors were erased is answered with the reader's
   * seal and refused (RESTORE.SEAL_HISTORY_ERASED). `fetchSeal(epoch|null)` returns the reader's raw answer `{ok, envelope?, code?}`; an unreachable reader is a refusal (fail closed), never a pass.
   */
  async ensure() {
    const L = this.L; const rs = restoreHistory(L); const t = this.now(); const c = this.#cache
    if (c && c.epoch === rs.epoch && t - c.at < this.reverifyMs) return { ok: true } // reused only within reverifyMs, in this process, for this epoch
    let a; try { a = await this.fetchSeal(rs.restored ? rs.epoch : null) } catch { a = { ok: false, code: 'RESTORE.SEAL_READER_UNAVAILABLE' } }
    let r
    if (!rs.restored) r = a?.ok === true && a.envelope ? { ok: false, code: 'RESTORE.SEAL_HISTORY_ERASED' } : a?.ok === false && a.code === 'RESTORE.NOT_RESTORED' ? { ok: true } : { ok: false, code: 'RESTORE.SEAL_READER_UNAVAILABLE' }
    else r = verifyRestoreSeal(L, this.policy, a?.ok === true ? a.envelope : null, { now: t, inventory: a?.ok === true ? a.inventory ?? null : null, witness: this.witness })
    this.#status = { ok: r.ok === true, code: r.ok ? null : String(r.code).slice(0, 60), restored: rs.restored, epoch: rs.epoch, checked_at: t } // D3.9-R A7: the gate's OWN last result, for the health observer
    if (!r.ok) { this.#cache = null; if (L.meta('restore_seal_refused') !== r.code) L.tx(() => { L.setMeta('restore_seal_refused', r.code); L.recordRecovery(null, 'restore_seal_refused', { code: r.code, epoch: rs.epoch }); enqueueOutbox(L, { taskId: null, kind: 'delivery_status', dedupeKey: `restore_seal_refused:${rs.epoch}:${r.code}`, payload: { milestone: 'restore_seal_refused', code: r.code, epoch: rs.epoch, simulated: true } }) }); return { ok: false, code: r.code } } // the refusal, its history and its notification in ONE transaction (A7)
    this.#cache = { epoch: rs.epoch, at: t }; if (L.meta('restore_seal_refused')) L.db.prepare('DELETE FROM meta WHERE key=?').run('restore_seal_refused')
    return { ok: true }
  }
  /**
   * D3.9-R A1 — the SYNCHRONOUS transport-boundary check used by the mandatory effect gate: passes only when THIS gate verified the seal (with the reader) for the epoch the append-only history shows NOW, within
   * `boundaryMs`. A restore that happened after the last verification, an expired verification or a gate that never verified refuses (RESTORE.SEAL_NOT_VERIFIED) — the next tick re-verifies with the reader.
   */
  /** D3.9-R A7: the last result of ensure() — { ok, code, restored, epoch, checked_at } — or `unknown` before the first check. */
  status() { return this.#status ?? { state: 'unknown' } }
  guard() {
    const c = this.#cache; if (!c) return { ok: false, code: 'RESTORE.SEAL_NOT_VERIFIED' }
    let rs; try { rs = restoreHistory(this.L) } catch { return { ok: false, code: 'RESTORE.SEAL_NOT_VERIFIED' } }
    const age = this.now() - c.at
    return rs.epoch === c.epoch && age >= 0 && age <= Math.max(this.reverifyMs, SEAL_BOUNDARY_MS) ? { ok: true } : { ok: false, code: 'RESTORE.SEAL_NOT_VERIFIED' }
  }
}
export const SEAL_BOUNDARY_MS = 5 * 60_000
