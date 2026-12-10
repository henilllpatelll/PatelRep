// Developer Harness V3 (D3.9-R A4: SEC-04, TRU-11) — the COMPLETE authority-relevant state a restore seal covers, and the only transitions a sealed row may make afterwards.
//
// The historical seal covered the pre-seal EVIDENCE set and the authority-log position only: after a verified seal a writer could flip an uncertain production intent to `reconciled_absent` (which re-dispatches
// production under a new request id) and the seal stayed valid. The inventory below is built by the READER from its own read-only handle at seal time, kept in the READER's store, and committed to by the signed seal
// (`inventory_digest`). The gate re-checks the CURRENT ledger against it on every verification:
//   FROZEN tables   evidence (incl. invalidation and consumption), evidence_nonces, merge_receipts, release_decisions, release_tasks, remote_observations, recovery_history (restore history, the generation log, owner
//                   decisions and every recorded transition), authority_log, controller_observations, task_events — every sealed row must still exist UNCHANGED (multiset of row digests); new rows are legitimate.
//   TRANSITION tables (a sealed row may change only along its authorized path):
//     action_intents        identity columns frozen; `uncertain` may become reconciled_succeeded / reconciled_absent ONLY with a reader-signed observation of THAT intent taken after the seal, journaled with the
//                           transition (meta `sealed_transition:<intent>`, verified here under the active reader key); `superseded_by` may only name an intent created after the seal; nothing else moves
//     releases, production_recoveries, release_reservations, owner_challenges   identity columns frozen; a TERMINAL sealed state never changes; `released` reservations never change
//     meta (authority keys)  values frozen; deletion only for the consumable documents (kept / admission / decision documents are dropped on use: deletion can only force a fresh reader read)
// No circularity: the inventory excludes everything the seal machinery itself writes (`restore_seal_refused`, the seal gate's recovery rows are NEW rows). NOT covered (explicit): a writer holding the reader's key or
// store, interference BEFORE the reader reads, and a privileged writer of the files (account / ACL boundary, B-INFRA). F-1 stays activation-blocking.
import { digestOf } from '../../lib/canonical.mjs'
import { verifyRemoteObservation } from '../delivery/observation.mjs'

export const FROZEN_TABLES = Object.freeze(['evidence', 'evidence_nonces', 'merge_receipts', 'release_decisions', 'release_tasks', 'remote_observations', 'recovery_history', 'authority_log', 'controller_observations', 'task_events'])
const TRANSITION = Object.freeze({
  action_intents: { pk: 'intent_id', mutable: ['status', 'outcome_json', 'updated_at', 'superseded_by', 'dispatched_at'], state: 'status', terminal: [] },
  releases: { pk: 'release_id', mutable: ['state', 'updated_at', 'outcome_json', 'run_id', 'version'], state: 'state', terminal: ['verified_healthy', 'recovered', 'refused', 'suspended', 'failed'] },
  production_recoveries: { pk: 'recovery_id', mutable: ['state', 'detail_json', 'updated_at', 'target_sha'], state: 'state', terminal: ['succeeded', 'failed', 'refused'] },
  release_reservations: { pk: 'reservation_id', mutable: ['state', 'released_at', 'release_basis'], state: 'state', terminal: ['released'] },
  owner_challenges: { pk: 'challenge_id', mutable: ['status', 'evidence_id', 'consumed_at', 'applied_at', 'withdrawn_reason'], state: 'status', terminal: ['applied', 'withdrawn'] }, // consumed -> applied is the decision's own second step
})
export const AUTHORITY_META = Object.freeze(['ledger_id', 'merge_receipt_document:', 'intent_retired:', 'owner_reservation_disposition:', 'unresolved_effect:', 'sealed_transition:', 'kept_doc:', 'release_admission:', 'recovery_admission:', 'release_decision_signed:', 'epoch_floor:'])
const DELETABLE_META = Object.freeze(['kept_doc:', 'release_admission:', 'recovery_admission:', 'release_decision_signed:'])
const isAuthorityMeta = (k) => AUTHORITY_META.some((p) => (p.endsWith(':') ? k.startsWith(p) : k === p))
const hasTable = (L, t) => !!L.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(t)
const rowsOf = (L, t) => (hasTable(L, t) ? L.db.prepare(`SELECT * FROM ${t}`).all() : [])
const frozenPart = (row, mutable) => Object.fromEntries(Object.entries(row).filter(([k]) => !mutable.includes(k)))

/** Built by the READER at seal time (its own read-only handle). @returns {object} the inventory (deterministic: sorted). */
export function buildInventory(L) {
  const frozen = {}; for (const t of FROZEN_TABLES) frozen[t] = rowsOf(L, t).map((r) => digestOf(r)).sort()
  const transition = {}
  for (const [t, s] of Object.entries(TRANSITION)) transition[t] = rowsOf(L, t).map((r) => [String(r[s.pk]), digestOf(frozenPart(r, s.mutable)), r[s.state] ?? null, digestOf(r)]).sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
  const meta = L.db.prepare('SELECT key, value FROM meta ORDER BY key').all().filter((r) => isAuthorityMeta(r.key)).map((r) => [r.key, digestOf(r.value)])
  return { schema: 'patelrep.developer-harness-v3.restore-seal-inventory', version: 1, frozen, transition, meta }
}
export const inventoryCounts = (inv) => ({ frozen: Object.fromEntries(Object.entries(inv.frozen).map(([k, v]) => [k, v.length])), transition: Object.fromEntries(Object.entries(inv.transition).map(([k, v]) => [k, v.length])), meta: inv.meta.length })

/** Is `toStatus` of a sealed `uncertain` intent backed by a reader-signed observation of that intent taken at or after the seal (journaled with the transition)? */
function transitionAuthenticated(L, policy, intentId, toStatus, sealAt) {
  const want = toStatus === 'reconciled_succeeded' ? 'present' : toStatus === 'reconciled_absent' ? 'absent' : null; if (want === null) return false
  const esc = intentId.replace(/[\\%_]/g, (c) => `\\${c}`)
  for (const row of L.db.prepare("SELECT value FROM meta WHERE key LIKE ? ESCAPE '\\' LIMIT 64").all(`sealed_transition:${esc}:%`)) {
    let j = null; try { j = JSON.parse(row.value) } catch { j = null }
    if (!j?.envelope || j.state !== want) continue
    const v = verifyRemoteObservation(j.envelope, { policy, now: L.now(), expect: { intent_id: intentId }, maxAgeMs: Number.MAX_SAFE_INTEGER })
    if (v.ok && v.observation.state === want && v.observation.observed_at >= sealAt) return true
  }
  return false
}

/**
 * The CURRENT ledger against the sealed inventory. @returns {{ok:true}|{ok:false, code:string, table?:string, key?:string}}
 */
export function checkInventory(L, policy, inv, { sealAt }) {
  if (inv?.schema !== 'patelrep.developer-harness-v3.restore-seal-inventory') return { ok: false, code: 'RESTORE.SEAL_INVENTORY_MISSING' }
  for (const t of FROZEN_TABLES) {
    const have = new Map(); for (const r of rowsOf(L, t)) { const d = digestOf(r); have.set(d, (have.get(d) ?? 0) + 1) }
    for (const d of inv.frozen[t] ?? []) { const n = have.get(d) ?? 0; if (n < 1) return { ok: false, code: 'RESTORE.SEAL_STATE_ALTERED', table: t }; have.set(d, n - 1) }
  }
  for (const [t, s] of Object.entries(TRANSITION)) {
    const cur = new Map(rowsOf(L, t).map((r) => [String(r[s.pk]), r]))
    for (const [pk, fdig, sealedState, full] of inv.transition[t] ?? []) {
      const r = cur.get(pk); if (!r) return { ok: false, code: 'RESTORE.SEAL_STATE_REMOVED', table: t, key: pk }
      if (digestOf(r) === full) continue
      if (digestOf(frozenPart(r, s.mutable)) !== fdig) return { ok: false, code: 'RESTORE.SEAL_STATE_ALTERED', table: t, key: pk }
      if (s.terminal.includes(sealedState)) return { ok: false, code: 'RESTORE.SEAL_TERMINAL_CHANGED', table: t, key: pk }
      if (t === 'action_intents') {
        if (r.status !== sealedState && !(sealedState === 'uncertain' && ['reconciled_succeeded', 'reconciled_absent'].includes(r.status) && transitionAuthenticated(L, policy, pk, r.status, sealAt))) return { ok: false, code: 'RESTORE.SEAL_TRANSITION_UNAUTHENTICATED', table: t, key: pk }
        if (r.superseded_by !== null && r.superseded_by !== undefined) { const nx = cur.get(String(r.superseded_by)); if (!nx || nx.created_at < sealAt || (inv.transition[t] ?? []).some((x) => x[0] === String(r.superseded_by))) return { ok: false, code: 'RESTORE.SEAL_TRANSITION_UNAUTHENTICATED', table: t, key: pk } }
      }
    }
  }
  const metaNow = new Map(L.db.prepare('SELECT key, value FROM meta').all().filter((r) => isAuthorityMeta(r.key)).map((r) => [r.key, digestOf(r.value)]))
  for (const [k, d] of inv.meta) {
    if (!metaNow.has(k)) { if (DELETABLE_META.some((p) => k.startsWith(p))) continue; return { ok: false, code: 'RESTORE.SEAL_STATE_REMOVED', table: 'meta', key: k } }
    if (metaNow.get(k) !== d) return { ok: false, code: 'RESTORE.SEAL_STATE_ALTERED', table: 'meta', key: k }
  }
  return { ok: true }
}
