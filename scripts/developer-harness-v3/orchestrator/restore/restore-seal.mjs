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
import { verifyRotatedSeal } from './policy-transition-seal.mjs'

export const SEAL_REPOSITORY_TASK = 'repository'
export const SEAL_SUBJECT = (epoch) => `restore_seal:${epoch}`
export const SEAL_REVERIFY_MS = 60_000

/**
 * The restore state as the APPEND-ONLY history shows it (same derivation as ops/owner/challenge.mjs restoreState, without importing the ops layer).
 * D3.9-R2 (H3): the history row is NEVER the source of recency (that is the restore authority's signed epoch, verified by the reader). It must only be CONSISTENT: the LATEST restore row must carry the HIGHEST
 * admission sequence any row carries — an appended copy of an older admission, an unadmitted row after an admitted one, or a malformed latest row yields an `inconsistent:` / `unadmitted:` epoch that no seal names.
 * With `authorities` (the reader) only admissions whose signature verifies for THIS ledger and THAT row's manifest count; without (the controller) well-formed sequences are compared (the reader decides).
 */
export function restoreHistory(L, { authorities = null } = {}) {
  const rows = L.db.prepare("SELECT detail_json FROM recovery_history WHERE kind='ledger_restored' AND task_id IS NULL ORDER BY recovery_id").all(); const meta = L.meta('restored_from'); const count = rows.length
  if (count === 0 && meta === null) return { restored: false, count: 0, epoch: 'none', manifest_sha256: null, admission: null, restore_seq: null, consistent: true }
  const id = authorities ? L.meta('ledger_id') : undefined
  const parsed = rows.map((r) => { try { const d = JSON.parse(r.detail_json); const sha = typeof d?.sha256 === 'string' && /^[0-9a-f]{64}$/.test(d.sha256) ? d.sha256 : null; const admission = d?.admission ?? null
    const wf = Number.isSafeInteger(admission?.doc?.restore_seq) && admission.doc.restore_seq > 0 ? admission.doc.restore_seq : null
    const v = wf !== null && authorities ? (sha === null ? { ok: false, code: 'RESTORE.ADMISSION_WRONG_BACKUP' } : verifyRestoreAdmission(admission, { authorities, ledgerIdentity: id, manifestSha256: sha })) : null // an admission binds a NAMED backup
    return { sha, admission, seq: wf === null || (v && !v.ok) ? null : wf, code: wf === null ? 'RESTORE.EPOCH_NOT_ADMITTED' : v && !v.ok ? v.code : null } } catch { return { sha: null, admission: null, seq: null, code: 'RESTORE.EPOCH_NOT_ADMITTED' } } })
  const last = parsed.at(-1) ?? { sha: null, admission: null, seq: null, code: 'RESTORE.EPOCH_NOT_ADMITTED' }; const maxSeq = Math.max(0, ...parsed.map((p) => p.seq ?? 0))
  const tag = String(last.sha ?? meta ?? 'unknown').replace(/[^A-Za-z0-9_.-]/g, '_').slice(0, 64)
  const consistent = last.seq !== null && last.seq === maxSeq
  const epoch = last.seq === null ? `unadmitted:${count}:${tag}` : consistent ? `a${last.seq}:${tag}` : `inconsistent:${count}:${tag}`
  // `code`: why this history names no sealable epoch (the latest row's own admission problem, or a latest row older than the highest admission)
  return { restored: true, count, epoch, manifest_sha256: last.sha, admission: last.admission, restore_seq: consistent ? last.seq : null, max_restore_seq: maxSeq, consistent, code: consistent ? null : last.seq === null ? last.code : 'RESTORE.EPOCH_NOT_LATEST' }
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
export function buildSealDetails(L, at, { authorities = [], witness = null, epochSeq = null } = {}) {
  const rs = restoreHistory(L, { authorities }); if (!rs.restored) return { ok: false, code: 'RESTORE.NOT_RESTORED' }
  const ev = evidenceFacts(L, at); if (ev.usable !== 0) return { ok: false, code: 'RESTORE.NOT_YET_SEALED' }
  const id = L.meta('ledger_id'); if (typeof id !== 'string' || !id) return { ok: false, code: 'RESTORE.LEDGER_IDENTITY_MISSING' }
  // D3.9-R A4: only an ADMITTED restore is sealed (the independent authority's signed admission for THIS ledger and THIS backup), and the seal commits to the COMPLETE authority state (seal-inventory.mjs)
  if (!rs.consistent) return { ok: false, code: rs.code }
  // D3.9-R2 (H3): the restore being sealed must be the LATEST one the authority ever admitted (its signed epoch, verified by the caller) — an older admitted restore never obtains a seal again
  if (!Number.isSafeInteger(epochSeq) || epochSeq !== rs.restore_seq) return { ok: false, code: 'RESTORE.EPOCH_NOT_LATEST' }
  const a = verifyRestoreAdmission(rs.admission, { authorities, ledgerIdentity: id, manifestSha256: rs.manifest_sha256 ?? undefined }); if (!a.ok) return { ok: false, code: a.code }
  let wv = null; if (witness) { const w = witness(id); if (!w?.ok) return { ok: false, code: 'RESTORE.WITNESS_UNAVAILABLE' }; wv = w.head ? { count: w.head.count, head_digest: w.head.head_digest } : { count: 0, head_digest: null } }
  const b = buildInventory(L); if (!b.ok) return { ok: false, code: b.code, table: b.table }
  const inventory = b.inventory
  return { ok: true, epoch: rs.epoch, inventory, details: { ledger_identity: id, restore_epoch: rs.epoch, manifest_sha256: rs.manifest_sha256, seal_at: at, pre_seal_evidence_count: ev.count, pre_seal_evidence_digest: ev.digest, authority_seq: authoritySeq(L), witness_checkpoint_id: null,
    restore_seq: a.restore_seq, admission_digest: a.digest, admission_simulated: a.simulated, inventory_digest: digestOf(inventory), inventory_counts: inventoryCounts(inventory), revocation_witness: wv } }
}

/**
 * Verify a seal envelope against the CURRENT ledger. @returns {{ok:true, epoch:string, seal_at:number}|{ok:false, code:string}}
 * `L` is the controller's own handle: nothing it holds is trusted — the signature, the identity and the recomputed evidence set decide.
 */
export function verifyRestoreSeal(L, policy, envelope, { now = L.now(), inventory = null, witness = null, continuation = null } = {}) {
  const rs = restoreHistory(L); if (!rs.restored) return { ok: true, epoch: 'none', seal_at: 0, unrestored: true }
  if (!envelope) return { ok: false, code: 'RESTORE.SEAL_MISSING' }
  let v = verifyRemoteObservation(envelope, { policy, now, expect: { task_id: SEAL_REPOSITORY_TASK, subject: SEAL_SUBJECT(rs.epoch) }, maxAgeMs: Number.MAX_SAFE_INTEGER })
  // D3.9-R2 (restore limitation 2): a seal (and every basis) signed under an EARLIER policy revision is refused with a precise code — old authority is never accepted under a new policy. A legitimate continuation needs
  // the authenticated predecessor pin of the NEW policy (protected root of trust, P12 `restore_policy_transition`, inert); until then a rotation after a restore fails closed (owner-visible), never open.
  // V3 activation WP-D (P12r2 wiring, DISABLED BY DEFAULT): only with explicit `continuation` inputs AND a loaded policy carrying the protected P12r2c fields can a predecessor-policy seal continue, by MEMBERSHIP
  // (policy-transition-seal.mjs). Without both, every rotation keeps failing closed exactly as before. The ledger-side checks below run unchanged on the continued seal.
  if (!v.ok) {
    const rotated = !/WRONG_SUBJECT/.test(v.problems.join()) && v.problems.includes('OBSERVATION.WRONG_POLICY_REVISION')
    if (!rotated || continuation === null) return { ok: false, code: /WRONG_SUBJECT/.test(v.problems.join()) ? 'RESTORE.SEAL_WRONG_EPOCH' : rotated ? 'RESTORE.SEAL_POLICY_ROTATED' : 'RESTORE.SEAL_INVALID', problems: v.problems.slice(0, 3) }
    const c = verifyRotatedSeal({ policy, envelope, inventory, ledgerIdentity: L.meta('ledger_id'), restoreSeq: rs.restore_seq, witnessRead: witness, now, continuation })
    if (!c.ok) return { ok: false, code: c.code, detail: c.detail }
    if (c.observation.subject !== SEAL_SUBJECT(rs.epoch)) return { ok: false, code: 'RESTORE.SEAL_WRONG_EPOCH' }
    v = { ok: true, observation: c.observation }
  }
  const d = v.observation.details
  if (d.ledger_identity !== L.meta('ledger_id')) return { ok: false, code: 'RESTORE.SEAL_WRONG_LEDGER' }
  if (d.restore_epoch !== rs.epoch || d.manifest_sha256 !== rs.manifest_sha256) return { ok: false, code: 'RESTORE.SEAL_WRONG_EPOCH' }
  if (!Number.isSafeInteger(d.seal_at) || d.seal_at > now + 60_000) return { ok: false, code: 'RESTORE.SEAL_INVALID' }
  const ev = evidenceFacts(L, d.seal_at)
  if (ev.usable !== 0) return { ok: false, code: 'RESTORE.SEAL_EVIDENCE_REVIVED' } // an invalidated pre-seal row is usable again
  if (ev.count !== d.pre_seal_evidence_count || ev.digest !== d.pre_seal_evidence_digest) return { ok: false, code: 'RESTORE.SEAL_EVIDENCE_ALTERED' } // inserted, back-dated, removed or rewritten
  if (authoritySeq(L) < d.authority_seq) return { ok: false, code: 'RESTORE.SEAL_AUTHORITY_REWOUND' }
  // D3.9-R A4: the seal names the ADMITTED restore (sequence + admission digest of the restore the history shows NOW) and the reader's inventory of the complete authority state, re-checked against the ledger
  // D3.9-R2 (H3): the history must still be consistent (its latest restore row carries its highest admission): an appended copy of an older admission is refused here too
  if (!rs.consistent || !Number.isSafeInteger(d.restore_seq) || d.restore_seq !== rs.restore_seq || d.admission_digest !== digestOf(rs.admission)) return { ok: false, code: 'RESTORE.SEAL_WRONG_EPOCH' }
  if (!inventory || digestOf(inventory) !== d.inventory_digest) return { ok: false, code: 'RESTORE.SEAL_INVENTORY_MISMATCH' }
  const c = checkInventory(L, policy, inventory, { sealAt: d.seal_at, sealAuthoritySeq: d.authority_seq }); if (!c.ok) return { ok: false, code: c.code, table: c.table } // D3.9-R2: the post-seal authority log is part of the check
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
  constructor({ ledger, policy, fetchSeal, now = () => ledger.now(), reverifyMs = SEAL_REVERIFY_MS, witness = null, continuation = null }) { Object.assign(this, { L: ledger, policy, fetchSeal, now, reverifyMs, witness, continuation }) } // `witness(ledgerIdentity)`: a READ of the external revocation witness (D3.9-R A4); `continuation` (WP-D, P12r2, default null = disabled): `() => {enumeration, readerContinuation, fromPolicySha256}` read from the owner's retained enumeration next to the policy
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
    else { let cont = null; if (typeof this.continuation === 'function') { try { cont = this.continuation() ?? null } catch { cont = null } } r = verifyRestoreSeal(L, this.policy, a?.ok === true ? a.envelope : null, { now: t, inventory: a?.ok === true ? a.inventory ?? null : null, witness: this.witness, continuation: cont }) }
    const readerCode = typeof a?.code === 'string' ? a.code.slice(0, 60) : null // D3.9-R2: the reader's own refusal / mismatch code (epoch, store, admission) — diagnostics only; the decision above is unchanged
    this.#status = { ok: r.ok === true, code: r.ok ? null : String(r.code).slice(0, 60), reader_code: readerCode, restored: rs.restored, epoch: rs.epoch, checked_at: t } // D3.9-R A7: the gate's OWN last result, for the health observer
    if (!r.ok) { this.#cache = null; let prior = null; try { prior = L.meta('restore_seal_refused') } catch { prior = null } if (prior !== r.code) try { L.tx(() => { L.setMeta('restore_seal_refused', r.code); L.recordRecovery(null, 'restore_seal_refused', { code: r.code, epoch: rs.epoch }); enqueueOutbox(L, { taskId: null, kind: 'delivery_status', dedupeKey: `restore_seal_refused:${rs.epoch}:${r.code}`, payload: { milestone: 'restore_seal_refused', code: r.code, epoch: rs.epoch, simulated: true } }) }) } catch { /* D3.9-R2: a handle that can no longer write (closed / fenced) still REFUSES; the record is best effort */ } return { ok: false, code: r.code } } // the refusal, its history and its notification in ONE transaction (A7)
    this.#cache = { epoch: rs.epoch, at: t }; try { if (L.meta('restore_seal_refused')) L.db.prepare('DELETE FROM meta WHERE key=?').run('restore_seal_refused') } catch { /* clearing the mirror is best effort */ }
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
