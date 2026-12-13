// Developer Harness V3 (D3.9-R A4, D3.9-R2 R1: SEC-04, TRU-11, H2 / N-1, H4 / N-2, M9) — the COMPLETE authority state a restore seal covers, and the ONLY transitions a sealed row may make afterwards.
//
// The READER builds the inventory from its own read-only handle at seal time, keeps it in ITS store and commits to it in the signed seal (`inventory_digest`); the seal gate re-checks the CURRENT ledger against it on
// every verification. Inventory version 2 (D3.9-R2):
//   * EVERY ledger table is classified (TABLES below). A table the classification does not name refuses the seal (`RESTORE.SEAL_TABLE_UNCLASSIFIED`): a new table can never escape silently.
//   * FROZEN tables: every sealed row must still exist UNCHANGED (multiset of row digests); new rows are legitimate.
//   * TRANSITION tables: identity columns frozen, a sealed row is never removed (one exception, `suspensions`, by an authenticated owner resume), and a CHANGE of a sealed row is accepted only along that table's
//     rule. A change that GRANTS authority (frees production ownership, marks a release healthy, completes, consumes an owner challenge, revives evidence, concludes an uncertain effect) needs an INDEPENDENTLY
//     AUTHENTICATED basis taken AFTER the seal: a reader-signed document or observation, the reader-signed reads of an intent re-judged with the SAME reconciliation rule as reconcileIntent
//     (ledger/intents.mjs reconciliationDecision: count, settle window, spacing, in-flight, the P10 fence), or a signed evidence row. A RESTRICTIVE change (towards refused / failed / suspended / unresolved /
//     invalidated) needs none: it can only take authority away. Nothing moves backwards.
//   * EXCLUDED tables carry an explicit threat-model disposition (why their content is never authority).
//   * Authority meta: values frozen; consumable reader documents may be dropped or replaced (re-verified at use); `epoch_floor:` may only rise; the journals are append-only.
// The controller cannot certify its own authority here: every accepted basis is a signature of a key the ACTIVE policy pins (the reader identity, or the issuer identity of the evidence type), bound to the row, and
// taken after the reader's signed seal time. NOT covered (explicit): a writer holding the reader's key or store, interference BEFORE the reader reads, a privileged writer of the files (account / ACL boundary,
// B-INFRA), the controller-internal lifecycle events of a task (their effects are authority-gated elsewhere), a policy rotation after the seal (every basis is verified under the ACTIVE policy: fails closed).
// F-1 stays activation-blocking.
import { createPublicKey, verify } from 'node:crypto'
import { digestOf } from '../../lib/canonical.mjs'
import { signingMessage } from '../../authority/evidence.mjs'
import { verifyRemoteObservation } from '../delivery/observation.mjs'
import { effectSubject } from '../delivery/effect-subjects.mjs'
import { stagingReleaseProblem } from '../delivery/staging-binding.mjs'
import { SEALED_READ_PREFIX, reconciliationDecision } from '../ledger/intents.mjs'
import { DOCUMENT_PREFIX } from '../release/release-contract.mjs'

export const INVENTORY_SCHEMA = 'patelrep.developer-harness-v3.restore-seal-inventory'
export const INVENTORY_VERSION = 2
export const TRANSITION_PREFIX = 'sealed_transition:'
const MAX_JOURNAL = 64
const TERMINAL_RELEASE = Object.freeze(['verified_healthy', 'recovered', 'refused', 'suspended', 'failed'])
const RESTRICTIVE_RELEASE = Object.freeze(['stabilizing', 'unhealthy', 'recovery_required', 'recovering', 'refused', 'failed', 'suspended'])

/** Why an excluded table is never authority (the threat-model disposition the review demanded for every exclusion). */
const EXCLUDED = Object.freeze({
  plans: 'model-produced plan; never authority (nothing read back is authority, ledger.mjs header)', plan_steps: 'model-produced plan progress; never authority',
  executions: 'session telemetry; review / test authority is the issuer-signed evidence (covered), re-derived by the issuer', checkpoints: 'session resume data; explicitly not authority',
  findings: 'issuer input; the signed review evidence (covered) is the authority', coverage: 'issuer input (review coverage); re-derived before evidence is signed', review_deliverables: 'untrusted reviewer output until the issuer verifies it',
  test_runs: 'issuer input; the signed test evidence (covered) is the authority', test_units: 'local test scheduling', retry_budgets: 'liveness only: a budget can only stop work; every retry is re-authorized',
  waits: 'scheduling', schedule_state: 'scheduling', slot_config: 'local capacity', reservations: 'local CPU / memory / disk reservations; no external effect', resources: 'local resource ownership (worktrees, processes); no external effect',
  resource_samples: 'telemetry', task_workspaces: 'local paths', scope_claims: 'local concurrency between tasks; every merge still needs its own signed evidence on its exact candidate', recovery_attempts: 'self-healing budgets (liveness)',
  cleanup_intents: 'local cleanup', maintenance_jobs: 'job scheduling', delivery_polls: 'polling schedule', delivery_diagnostics: 'CI diagnostics (untrusted input)',
  outbox: 'notification carrier; carrier-only, never authority', notification_deliveries: 'carrier', inbound_updates: 'carrier input; the signed owner envelope is the authority', transport_offsets: 'carrier', transport_health: 'carrier', rejected_input_counters: 'carrier',
})
const FROZEN = Object.freeze(['task_events', 'evidence_nonces', 'merge_receipts', 'release_decisions', 'release_tasks', 'remote_observations', 'recovery_history', 'authority_log', 'controller_observations', 'task_dependencies', 'ops_audit', 'quarantine'])
/** pk, the columns that may change at all, and the rule a change of a SEALED row must satisfy (null = accepted, else a refusal code). `aux` = the sealed values of the mutable columns. */
const TRANSITION = Object.freeze({
  action_intents: { pk: 'intent_id', mutable: ['status', 'outcome_json', 'updated_at', 'superseded_by', 'dispatched_at'], rule: (c, s, r) => intentRule(c, s, r) },
  releases: { pk: 'release_id', mutable: ['state', 'updated_at', 'outcome_json', 'run_id', 'version'], rule: (c, s, r) => releaseRule(c, s, r) },
  production_recoveries: { pk: 'recovery_id', mutable: ['state', 'detail_json', 'updated_at', 'target_sha'], rule: (c, s, r) => recoveryRule(c, s, r) },
  release_reservations: { pk: 'reservation_id', mutable: ['state', 'released_at', 'release_basis'], rule: (c, s, r) => reservationRule(c, s, r) },
  staging_reservations: { pk: 'reservation_id', mutable: ['state', 'released_at', 'release_basis'], rule: (c, s, r) => stagingRule(c, s, r) }, // staging (non-production): an unresolved effect stays owned; a release needs the reader's idle observation (closeout C4)
  owner_challenges: { pk: 'challenge_id', mutable: ['status', 'evidence_id', 'consumed_at', 'applied_at', 'withdrawn_reason'], rule: (c, s, r) => challengeRule(c, s, r) },
  tasks: { pk: 'task_id', mutable: ['priority', 'lifecycle_json', 'state', 'state_revision', 'fencing_token', 'head_sha', 'policy_revision', 'environment_id', 'handoff_ready', 'cancelled', 'updated_at'], rule: (c, s, r) => taskRule(c, s, r) },
  evidence: { pk: 'evidence_id', mutable: ['invalidated_at'], rule: (c, s, r) => (s.aux.invalidated_at === null ? null : 'RESTORE.SEAL_EVIDENCE_REVIVED') }, // invalidating is restrictive (M9); reviving is never accepted
  delivery_milestones: { pk: ['task_id', 'milestone', 'candidate_sha'], mutable: ['evidence_ref', 'reached_at', 'invalidated_at'], rule: (c, s, r) => milestoneRule(c, s, r) },
  reviews: { pk: 'review_id', mutable: ['execution_id', 'context_id', 'status', 'snapshot_digest', 'readonly_verified', 'post_tree_digest', 'evidence_id'], rule: (c, s, r) => reviewRule(c, s, r) },
  operation_deadlines: { pk: 'op_id', mutable: ['state', 'settled_at', 'holds_json'], rule: (c, s, r) => deadlineRule(s, r) },
  deliveries: { pk: 'task_id', mutable: ['pr_number', 'base_sha', 'generation', 'updated_at'], rule: (c, s, r) => ((s.aux.pr_number !== null && r.pr_number !== s.aux.pr_number) || r.generation < s.aux.generation || (r.base_sha !== s.aux.base_sha && r.generation <= s.aux.generation) ? 'RESTORE.SEAL_TRANSITION_UNAUTHENTICATED' : null) },
  suspensions: { pk: 'task_id', mutable: ['epoch', 'disposition', 'cause', 'stage', 'since', 'retry_at', 'diagnostics_json'], removable: true, rule: (c, s, r, pk) => suspensionRule(c, s, r, pk) },
  leases: { pk: 'lease_id', mutable: ['state', 'expires_at', 'closed_at'], rule: (c, s, r) => (s.state !== 'active' && r.state === 'active' ? 'RESTORE.SEAL_TRANSITION_UNAUTHENTICATED' : null) }, // a lease whose termination is unverified never becomes active again
  work_leases: { pk: 'work_id', mutable: ['state', 'expires_at', 'closed_at'], rule: (c, s, r) => (s.state !== 'active' && r.state === 'active' ? 'RESTORE.SEAL_TRANSITION_UNAUTHENTICATED' : null) },
  candidates: { pk: 'candidate_id', mutable: ['superseded'], rule: (c, s, r) => (s.aux.superseded && !r.superseded ? 'RESTORE.SEAL_TRANSITION_UNAUTHENTICATED' : null) },
})
/** Meta keys that are authority state (values frozen unless named below). */
export const AUTHORITY_META = Object.freeze(['ledger_id', 'ops:owner_decision_enforced', 'ops:owner_key_revoked:', 'merge_receipt_document:', 'intent_retired:', 'owner_reservation_disposition:', 'unresolved_effect:', TRANSITION_PREFIX, SEALED_READ_PREFIX, 'kept_doc:', 'release_admission:', 'recovery_admission:', 'release_decision_signed:', 'epoch_floor:'])
const CONSUMABLE_META = Object.freeze(['kept_doc:', 'release_admission:', 'recovery_admission:', 'release_decision_signed:']) // reader documents cached for one step: dropped on use, re-verified whenever used (M9)
const isAuthorityMeta = (k) => AUTHORITY_META.some((p) => (p.endsWith(':') ? k.startsWith(p) : k === p))
export const CLASSIFIED_TABLES = Object.freeze(['meta', ...FROZEN, ...Object.keys(TRANSITION), ...Object.keys(EXCLUDED)])
export const classificationDigest = () => digestOf({ frozen: FROZEN, transition: Object.fromEntries(Object.entries(TRANSITION).map(([t, s]) => [t, { pk: s.pk, mutable: s.mutable }])), excluded: Object.keys(EXCLUDED).sort(), meta: AUTHORITY_META, consumable: CONSUMABLE_META })

const tablesOf = (L) => L.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").all().map((r) => r.name)
const rowsOf = (L, t, have) => (have.has(t) ? L.db.prepare(`SELECT * FROM ${t}`).all() : [])
const pkOf = (s, r) => (Array.isArray(s.pk) ? JSON.stringify(s.pk.map((k) => r[k])) : String(r[s.pk]))
const pick = (row, cols, keep) => Object.fromEntries(Object.entries(row).filter(([k]) => cols.includes(k) === keep))

/** Built by the READER at seal time (its own read-only handle). @returns {{ok:true, inventory:object}|{ok:false, code:string, table?:string}} deterministic (sorted). */
export function buildInventory(L) {
  const have = new Set(tablesOf(L)); const unknown = [...have].filter((t) => !CLASSIFIED_TABLES.includes(t)); if (unknown.length) return { ok: false, code: 'RESTORE.SEAL_TABLE_UNCLASSIFIED', table: unknown.sort()[0] }
  const frozen = {}; for (const t of FROZEN) frozen[t] = rowsOf(L, t, have).map((r) => digestOf(r)).sort()
  const transition = {}
  for (const [t, s] of Object.entries(TRANSITION)) transition[t] = rowsOf(L, t, have).map((r) => [pkOf(s, r), digestOf(pick(r, s.mutable, false)), digestOf(r), pick(r, s.mutable, true)]).sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
  // per task: the newest sealed lifecycle event (a later state must be the result of a NEWER appended event)
  const events = have.has('task_events') ? Object.fromEntries(L.db.prepare('SELECT task_id, MAX(seq) s FROM task_events GROUP BY task_id').all().map((r) => [r.task_id, r.s])) : {}
  const meta = L.db.prepare('SELECT key, value FROM meta ORDER BY key').all().filter((r) => isAuthorityMeta(r.key)).map((r) => [r.key, digestOf(r.value), r.key.startsWith('epoch_floor:') ? r.value : null])
  return { ok: true, inventory: { schema: INVENTORY_SCHEMA, version: INVENTORY_VERSION, classification: classificationDigest(), frozen, transition, events, meta } }
}
export const inventoryCounts = (inv) => ({ frozen: Object.fromEntries(Object.entries(inv.frozen).map(([k, v]) => [k, v.length])), transition: Object.fromEntries(Object.entries(inv.transition).map(([k, v]) => [k, v.length])), meta: inv.meta.length })

// ------------------------------------------------------------------ journals (append-only meta keys; written by the controller, NEVER trusted: every entry's basis is re-verified here)
const esc = (s) => String(s).replace(/[\\%_]/g, (ch) => `\\${ch}`)
/** @returns {object[]|null} parsed entries under `prefix`; null when the journal is over its bound (fail closed). Unparseable entries authenticate nothing and are skipped. */
function entries(L, prefix) {
  const rows = L.db.prepare("SELECT value FROM meta WHERE key LIKE ? ESCAPE '\\' ORDER BY key LIMIT ?").all(`${esc(prefix)}%`, MAX_JOURNAL + 1); if (rows.length > MAX_JOURNAL) return null
  const out = []; for (const r of rows) { try { const j = JSON.parse(r.value); if (j && typeof j === 'object') out.push(j) } catch { /* proves nothing */ } } return out
}
/** Record the authenticated basis of a transition of a sealed-table row (only on a RESTORED ledger; the seal decides whether it is enough). Call inside the transaction that makes the change. */
export function journalTransition(L, { table, pk, to, basis }) {
  if (!L.meta('restored_from')) return
  L.setMeta(`${TRANSITION_PREFIX}${table}:${pk}:${to}:${digestOf(basis).slice(0, 16)}`, JSON.stringify({ table, pk: String(pk), to, basis }))
}
const transitionsOf = (c, table, pk, to) => { const e = entries(c.L, `${TRANSITION_PREFIX}${table}:${pk}:${to}:`); return e === null ? null : e.filter((j) => j.table === table && j.pk === String(pk) && j.to === to) }

// ------------------------------------------------------------------ independent verification of a basis
/** A signed evidence row (any type): the policy pins the key, the key's identity is the payload's issuer, the type allows that issuer, the signature verifies. @returns {object|null} the payload */
export function verifiedEvidencePayload(policy, row) {
  try {
    const env = JSON.parse(row?.envelope_json ?? 'null'); const p = env?.payload; const sig = env?.signature
    if (!p || !sig || sig.alg !== 'ed25519' || typeof sig.value !== 'string') return null
    const key = Object.hasOwn(policy.trusted_keys ?? {}, sig.key_id) ? policy.trusted_keys[sig.key_id] : null; const type = policy.contract?.evidence_types?.[p.evidence_type]
    if (!key || !type || key.identity !== p.issuer_identity || !type.issuers.includes(p.issuer_identity) || p.policy_revision !== policy.revision || p.evidence_id !== row.evidence_id) return null
    return verify(null, signingMessage(p), createPublicKey({ key: Buffer.from(key.public_key, 'base64'), format: 'der', type: 'spki' }), Buffer.from(sig.value, 'base64')) ? p : null
  } catch { return null }
}
const evidenceRow = (c, id) => (typeof id === 'string' ? c.L.db.prepare('SELECT * FROM evidence WHERE evidence_id=?').get(id) ?? null : null)
/** A reader document carried by its reader-signed evidence row: the evidence signature verifies and its idempotency id binds THIS document's digest (DOCUMENT_PREFIX), for the same task; issued after the seal. */
function documentOk(c, basis, kind) {
  if (basis?.kind !== 'document' || basis.doc_kind !== kind || !basis.document || typeof basis.document !== 'object') return null
  const row = evidenceRow(c, basis.evidence_id); const p = row ? verifiedEvidencePayload(c.policy, row) : null; const d = basis.document
  if (!p || p.issuer_identity !== 'delivery_verifier' || p.idempotency_id !== `${DOCUMENT_PREFIX[kind]}-${digestOf(d).slice(0, 48)}` || p.task_id !== d.task_id || d.kind !== kind || d.policy_revision !== c.policy.revision) return null
  return Number.isSafeInteger(d.observed_at) && d.observed_at >= c.sealAt && row.accepted_at >= c.sealAt ? d : null
}
/** A reader-signed observation, verified under the ACTIVE policy, taken after the seal. */
function observationOk(c, basis, expect) {
  if (basis?.kind !== 'observation') return null
  const v = verifyRemoteObservation(basis.envelope, { policy: c.policy, now: c.L.now(), expect, maxAgeMs: Number.MAX_SAFE_INTEGER })
  return v.ok && v.observation.observed_at >= c.sealAt ? v.observation : null
}
/**
 * Is the CURRENT reconciled status of an intent backed by reader-signed reads, judged with THE reconciliation rule? Reads = the intent's sealed observations (frozen, committed by the seal) + every journaled post-seal
 * read (each envelope re-verified, bound to this intent, its parameters and effect subject). In-flight and settlement facts are read from the (inventoried) deadline rows.
 */
function intentConclusionAuthenticated(c, row, since) {
  if (!['reconciled_succeeded', 'reconciled_absent'].includes(row.status)) return false
  const journal = entries(c.L, `${SEALED_READ_PREFIX}${row.intent_id}:`); if (journal === null) return false
  let subject = null; try { subject = effectSubject(row.action, JSON.parse(row.params_json ?? 'null')) } catch { return false }
  const reads = []
  for (const j of journal) {
    const v = verifyRemoteObservation(j.envelope, { policy: c.policy, now: c.L.now(), expect: { intent_id: row.intent_id, params_digest: row.params_digest, candidate_sha: row.candidate_sha ?? null }, maxAgeMs: Number.MAX_SAFE_INTEGER })
    if (!v.ok || (subject !== null && v.observation.subject !== subject) || v.observation.observed_at < since) continue // exactly observationProblems' binding (identity, parameters, subject, after the dispatch)
    reads.push(v.observation)
  }
  if (!reads.length) return false // the conclusion of an intent on a restored ledger needs at least one journaled reader-signed read
  const frozen = new Set(c.inv.frozen.remote_observations ?? [])
  const sealedRows = c.L.db.prepare('SELECT * FROM remote_observations WHERE intent_id=?').all(row.intent_id).filter((r) => frozen.has(digestOf(r)))
  const rows = [...new Map([...sealedRows.map((r) => [r.observation_id, { state: r.state, read_id: r.read_id, observed_at: r.observed_at }]), ...reads.map((o) => [o.observation_id, { state: o.state, read_id: o.read_id, observed_at: o.observed_at }])]).values()]
  const latest = reads.sort((a, b) => a.observed_at - b.observed_at).at(-1)
  const facts = deadlineFacts(c, row.intent_id)
  return reconciliationDecision({ action: row.action, paramsJson: row.params_json, since, rows, latest, ...facts }).to === row.status
}
const deadlineFacts = (c, intentId) => {
  const rows = c.L.db.prepare('SELECT state, settled_at FROM operation_deadlines WHERE op_id LIKE ?').all(`effect:${intentId}:%`) // the same pattern effectDeadlineFacts uses
  return { inFlight: rows.some((r) => ['running', 'unresolved'].includes(r.state)), ended: Math.max(0, ...rows.filter((r) => ['settled', 'settled_late', 'process_ended'].includes(r.state)).map((r) => r.settled_at ?? 0)) }
}
const intentBasisOk = (c, basis, { taskId, action, status = 'reconciled_absent' }) => {
  if (basis?.kind !== 'intent') return false
  const i = c.L.db.prepare('SELECT * FROM action_intents WHERE intent_id=?').get(String(basis.intent_id)); if (!i || i.task_id !== taskId || (action && i.action !== action) || i.status !== status) return false
  return intentConclusionAuthenticated(c, i, i.dispatched_at ?? i.updated_at)
}

// ------------------------------------------------------------------ table rules (s = sealed {state, aux}, r = current row)
function intentRule(c, s, r) {
  const a = s.aux
  if (r.status === a.status) { if (r.superseded_by !== a.superseded_by && r.superseded_by !== null) { const nx = c.L.db.prepare('SELECT created_at FROM action_intents WHERE intent_id=?').get(r.superseded_by); if (!nx || nx.created_at < c.sealAt || c.sealedKeys.action_intents.has(String(r.superseded_by))) return 'RESTORE.SEAL_TRANSITION_UNAUTHENTICATED' } return a.dispatched_at === r.dispatched_at ? null : 'RESTORE.SEAL_TRANSITION_UNAUTHENTICATED' }
  if (a.status === 'uncertain' && r.dispatched_at === a.dispatched_at && intentConclusionAuthenticated(c, r, a.dispatched_at ?? a.updated_at)) return null // the SEALED dispatch time, exactly what reconcileIntent used
  return 'RESTORE.SEAL_TRANSITION_UNAUTHENTICATED'
}
const DOC_FOR_RELEASE = Object.freeze({ requested: 'release_admission', released: 'release_receipt', verified_healthy: 'production_verification', recovered: 'recovery_receipt' })
function releaseRule(c, s, r) {
  const from = s.aux.state; if (TERMINAL_RELEASE.includes(from)) return 'RESTORE.SEAL_TERMINAL_CHANGED'
  if (r.state === from) return r.version === s.aux.version || s.aux.version === null ? null : 'RESTORE.SEAL_TRANSITION_UNAUTHENTICATED'
  if (RESTRICTIVE_RELEASE.includes(r.state)) return null
  const j = transitionsOf(c, 'releases', r.release_id, r.state); if (j === null) return 'RESTORE.SEAL_TRANSITION_UNAUTHENTICATED'
  const ok = j.some((e) => {
    if (r.state === 'planned') return intentBasisOk(c, e.basis, { taskId: r.anchor_task_id, action: 'production_release' }) || !!observationOk(c, e.basis, { task_id: r.anchor_task_id, subject: `production:${r.release_id}` })
    const d = documentOk(c, e.basis, DOC_FOR_RELEASE[r.state]); if (!d || d.release_id !== r.release_id || d.task_id !== r.anchor_task_id) return false
    if (r.state === 'released' && d.version !== r.version) return false
    return r.state === 'recovered' || d.target_sha === r.target_sha
  })
  return ok ? null : 'RESTORE.SEAL_TRANSITION_UNAUTHENTICATED'
}
function recoveryRule(c, s, r) {
  const a = s.aux; if (['succeeded', 'failed', 'refused'].includes(a.state)) return 'RESTORE.SEAL_TERMINAL_CHANGED'
  const rel = c.L.db.prepare('SELECT anchor_task_id FROM releases WHERE release_id=?').get(r.release_id); if (!rel) return 'RESTORE.SEAL_TRANSITION_UNAUTHENTICATED'
  const basis = (to, test) => { const j = transitionsOf(c, 'production_recoveries', r.recovery_id, to); return j !== null && j.some((e) => test(e.basis)) }
  if (r.target_sha !== a.target_sha && !basis('target', (b) => { const d = documentOk(c, b, 'recovery_admission'); return !!d && d.recovery_id === r.recovery_id && d.target_sha === r.target_sha })) return 'RESTORE.SEAL_TRANSITION_UNAUTHENTICATED'
  let reqNow = null; let reqSealed = null; try { reqNow = JSON.parse(r.detail_json).request_id ?? null; reqSealed = JSON.parse(a.detail_json).request_id ?? null } catch { return 'RESTORE.SEAL_TRANSITION_UNAUTHENTICATED' }
  if (reqNow !== reqSealed && !basis('request', (b) => intentBasisOk(c, b, { taskId: rel.anchor_task_id, action: 'production_recovery' }))) return 'RESTORE.SEAL_TRANSITION_UNAUTHENTICATED'
  if (r.state === a.state || ['failed', 'refused', 'unresolved'].includes(r.state)) return null
  if (r.state !== 'succeeded') return 'RESTORE.SEAL_TRANSITION_UNAUTHENTICATED'
  return basis('succeeded', (b) => { const d = documentOk(c, b, 'recovery_receipt'); return (!!d && d.recovery_id === r.recovery_id && d.release_id === r.release_id) || intentBasisOk(c, b, { taskId: rel.anchor_task_id }) || !!observationOk(c, b, { task_id: rel.anchor_task_id, subject: `production:${r.release_id}` }) }) ? null : 'RESTORE.SEAL_TRANSITION_UNAUTHENTICATED'
}
function reservationRule(c, s, r) {
  const from = s.aux.state; if (from === 'released') return 'RESTORE.SEAL_TERMINAL_CHANGED'
  if (r.state === from || (from === 'held' && r.state === 'unresolved')) return null
  const rel = c.L.db.prepare('SELECT * FROM releases WHERE release_id=?').get(r.release_id); if (!rel) return 'RESTORE.SEAL_TRANSITION_UNAUTHENTICATED'
  const j = transitionsOf(c, 'release_reservations', r.reservation_id, r.state); if (j === null) return 'RESTORE.SEAL_TRANSITION_UNAUTHENTICATED'
  // held -> released: the release is terminal AND the reader observed production idle after the seal (never a timeout)
  if (from === 'held' && r.state === 'released') return TERMINAL_RELEASE.includes(rel.state) && j.some((e) => { const o = observationOk(c, e.basis, { task_id: rel.anchor_task_id, subject: `production:${rel.release_id}` }); return !!o && o.details?.busy === false }) ? null : 'RESTORE.SEAL_TRANSITION_UNAUTHENTICATED'
  // unresolved -> held: every retained effect named by the basis is resolved by its reader-signed reads (REL-6); never `released` directly, never by time
  if (from === 'unresolved' && r.state === 'held') return j.some((e) => e.basis?.kind === 'intents' && Array.isArray(e.basis.intent_ids) && e.basis.intent_ids.length > 0 && e.basis.intent_ids.length <= 20 && e.basis.intent_ids.every((id) => { const i = c.L.db.prepare('SELECT * FROM action_intents WHERE intent_id=?').get(String(id)); return !!i && ['reconciled_succeeded', 'reconciled_absent'].includes(i.status) && intentConclusionAuthenticated(c, i, i.dispatched_at ?? i.updated_at) })) ? null : 'RESTORE.SEAL_TRANSITION_UNAUTHENTICATED'
  return 'RESTORE.SEAL_TRANSITION_UNAUTHENTICATED'
}
/**
 * D3.9-R2 closeout (C4): the shared-staging reservation is the ONLY cross-task mutual exclusion of the one staging environment, and its documented runtime rule (doc 33) is that it is "released only when an authenticated
 * observation shows no queued or running staging run of the task". The seal therefore requires the same evidence for held -> released: the reader-signed delivery observation taken after the seal, journaled with the
 * release, naming NO pending / in-progress eligible staging run. held -> unresolved is restrictive (an unresolved effect stays owned) and needs none. Staging is non-production — this never touches production
 * release authority — but an unauthenticated release would let a second task's run share (and contaminate) the environment a first candidate's staging evidence is read from.
 */
function stagingRule(c, s, r) {
  const from = s.state; if (r.state === from) return null
  if (from === 'held' && r.state === 'unresolved') return null
  if (from === 'held' && r.state === 'released') {
    const j = transitionsOf(c, 'staging_reservations', r.reservation_id, 'released'); if (j === null) return 'RESTORE.SEAL_TRANSITION_UNAUTHENTICATED'
    // S-U1…S-U3 (doc 76 §6): besides the idle read, no staging intent of the task is unresolved, and the journaled read names the latest (conclusive) staging dispatch and this reservation's head
    return j.some((e) => { const o = observationOk(c, e.basis, { task_id: r.task_id, subject: `delivery:${r.task_id}` }); return !!o && (o.details?.staging_runs ?? []).every((x) => !['pending', 'in_progress'].includes(x.status) || x.ineligible)
      && stagingReleaseProblem({ db: c.L.db, taskId: r.task_id, reservation: r, observation: o }) === null }) ? null : 'RESTORE.SEAL_TRANSITION_UNAUTHENTICATED'
  }
  return 'RESTORE.SEAL_TRANSITION_UNAUTHENTICATED'
}
/** An owner decision consumed / applied after the seal: its evidence row is an owner-issued, signed `owner_decision` for exactly this challenge, task and action, accepted after the seal. */
function ownerDecisionOk(c, ch) {
  const row = evidenceRow(c, ch.evidence_id); const p = row ? verifiedEvidencePayload(c.policy, row) : null
  return !!p && p.evidence_type === 'owner_decision' && p.decision?.owner_action_id === ch.challenge_id && p.decision?.action === ch.action && p.task_id === ch.task_id && row.accepted_at >= c.sealAt
}
function challengeRule(c, s, r) {
  const from = s.aux.status; if (['applied', 'withdrawn'].includes(from)) return 'RESTORE.SEAL_TERMINAL_CHANGED'
  if (r.status === from) return r.evidence_id === s.aux.evidence_id ? null : 'RESTORE.SEAL_TRANSITION_UNAUTHENTICATED'
  if (from === 'open' && r.status === 'withdrawn') return null
  if ((from === 'open' && ['consumed', 'applied'].includes(r.status)) || (from === 'consumed' && r.status === 'applied' && r.evidence_id === s.aux.evidence_id)) return ownerDecisionOk(c, r) ? null : 'RESTORE.SEAL_TRANSITION_UNAUTHENTICATED'
  return 'RESTORE.SEAL_TRANSITION_UNAUTHENTICATED' // nothing returns to `open`
}
function taskRule(c, s, r) {
  const a = s.aux
  if (r.state_revision < a.state_revision || r.fencing_token < a.fencing_token || (a.cancelled === 1 && r.cancelled !== 1)) return 'RESTORE.SEAL_TRANSITION_UNAUTHENTICATED'
  let lc = null; try { lc = JSON.parse(r.lifecycle_json) } catch { lc = null }
  if (!lc || lc.state !== r.state || lc.state_revision !== r.state_revision || lc.fencing_token !== r.fencing_token) return 'RESTORE.SEAL_TASK_INCONSISTENT'
  // a later lifecycle state is the result of a NEWER appended event (task_events is frozen: sealed events cannot be rewritten); D3.9-R2: when a newer event EXISTS, the row must reflect it even if it equals
  // its sealed values (a row written back over a post-seal event — e.g. a reversed cancellation or suspension — is not the sealed state, it is a write around the event log)
  const e = c.L.db.prepare('SELECT seq, to_state, resulting_revision FROM task_events WHERE task_id=? ORDER BY seq DESC LIMIT 1').get(r.task_id); const newer = !!e && e.seq > (c.inv.events?.[r.task_id] ?? 0)
  if (!newer) return r.state === a.state && r.state_revision === a.state_revision ? null : 'RESTORE.SEAL_TASK_INCONSISTENT'
  return e.to_state === r.state && e.resulting_revision === r.state_revision ? null : 'RESTORE.SEAL_TASK_INCONSISTENT'
}
function milestoneRule(c, s, r) {
  const a = s.aux; if (a.invalidated_at === null || r.invalidated_at !== null) return a.invalidated_at !== null && r.invalidated_at !== a.invalidated_at ? 'RESTORE.SEAL_TRANSITION_UNAUTHENTICATED' : null
  // revival of an invalidated milestone: new reader / issuer evidence for THIS task and candidate, accepted after the seal
  const row = evidenceRow(c, r.evidence_ref); const p = row ? verifiedEvidencePayload(c.policy, row) : null
  return p && p.task_id === r.task_id && (p.candidate_sha ?? r.candidate_sha) === r.candidate_sha && row.accepted_at >= c.sealAt && r.reached_at >= c.sealAt ? null : 'RESTORE.SEAL_TRANSITION_UNAUTHENTICATED'
}
function reviewRule(c, s, r) {
  const from = s.aux.status; if (r.status === from) return r.evidence_id === s.aux.evidence_id ? null : 'RESTORE.SEAL_TRANSITION_UNAUTHENTICATED'
  if (r.status === 'invalidated') return null
  if (['verified_pass', 'verified_fail', 'invalidated'].includes(from)) return 'RESTORE.SEAL_TERMINAL_CHANGED'
  if (from === 'open' && r.status === 'submitted') return null
  if (r.status === 'verified_fail') return null
  const row = evidenceRow(c, r.evidence_id); const p = row ? verifiedEvidencePayload(c.policy, row) : null // verified_pass: the signed review evidence for this task, accepted after the seal
  // D3.9-R2 closeout (C4, security review reviewRule): the evidence must belong to THIS review — its kind (the evidence type), the CANDIDATE and the tree it judged — not merely to the same task (a valid review of another candidate is not this one's pass)
  return p && p.task_id === r.task_id && p.evidence_type === r.kind && p.candidate_sha === r.candidate_sha && p.tree_digest === r.tree_digest && row.accepted_at >= c.sealAt ? null : 'RESTORE.SEAL_TRANSITION_UNAUTHENTICATED'
}
/** Exposed for the targeted regression of the review rule only (closeout C4). */
export const reviewRuleForTest = reviewRule
const DEADLINE_NEXT = Object.freeze({ running: ['settled', 'unresolved', 'settled_late', 'process_ended'], unresolved: ['settled_late', 'process_ended'], settled: [], settled_late: [], process_ended: [] })
function deadlineRule(s, r) {
  const a = s.aux; if (a.settled_at !== null && r.settled_at !== a.settled_at) return 'RESTORE.SEAL_TRANSITION_UNAUTHENTICATED'
  return r.state === a.state || (DEADLINE_NEXT[a.state] ?? []).includes(r.state) ? null : 'RESTORE.SEAL_TRANSITION_UNAUTHENTICATED'
}
/** A sealed suspension: a cooling-down one may end (automatic retry) or become terminal; a TERMINAL one is lifted / relaxed only by an authenticated owner resume issued after the seal. */
function suspensionRule(c, s, r, pk) {
  if (s.aux.disposition !== 'terminal') return null
  if (r && r.disposition === 'terminal' && r.epoch === s.aux.epoch) return null
  const ch = c.L.db.prepare("SELECT * FROM owner_challenges WHERE task_id=? AND action='resume_suspended' AND status IN ('consumed','applied') ORDER BY issued_at DESC LIMIT 8").all(pk)
  return ch.some((x) => ownerDecisionOk(c, x)) ? null : 'RESTORE.SEAL_TRANSITION_UNAUTHENTICATED'
}
const metaRule = (k, sealedDigest, sealedValue, now) => {
  if (now === undefined) return CONSUMABLE_META.some((p) => k.startsWith(p)) ? null : 'RESTORE.SEAL_STATE_REMOVED'
  if (digestOf(now) === sealedDigest || CONSUMABLE_META.some((p) => k.startsWith(p))) return null
  if (k.startsWith('epoch_floor:')) { try { const a = JSON.parse(sealedValue); const b = JSON.parse(now); if (Number.isSafeInteger(b.rec) && Number.isSafeInteger(b.rev) && b.rec >= a.rec && b.rev >= a.rev) return null } catch { /* altered */ } }
  return 'RESTORE.SEAL_STATE_ALTERED'
}

// ------------------------------------------------------------------ D3.9-R2 (restore limitation 1): POST-SEAL HISTORY CONTINUITY
// Equality with the sealed baseline is NOT continuity: a sealed row restricted after the seal (release suspended, production reservation unresolved, task cancelled, evidence / milestone invalidated, delivery
// generation advanced) and later written back to exactly its sealed values would otherwise pass. The DATABASE-MAINTAINED append-only `authority_log` (triggers, not controller code) records every such change; its
// post-seal part must be gapless, every state-logged row must currently be in its LAST logged state (a write around the triggers is refused), and the row's rule is judged along EVERY logged step (sealed -> s1 ->
// ... -> current), not only sealed -> current. A rewound log tail is refused by the reader against its signed checkpoints (release-reader observe_restore_seal). Bounded: MAX_HISTORY rows, overflow refuses.
const MAX_HISTORY = 100_000
const STATE_LOG = Object.freeze({ releases: { prefix: 'release_state_', col: 'state' }, release_reservations: { prefix: 'production_', col: 'state' }, staging_reservations: { prefix: 'staging_', col: 'state' } })
function postSealHistory(L, sealSeq) {
  if (!Number.isSafeInteger(sealSeq) || sealSeq < 0) return { ok: false, code: 'RESTORE.SEAL_INVENTORY_MISSING' }
  const g = L.db.prepare('SELECT COUNT(*) n, COALESCE(MAX(seq), ?) m FROM authority_log WHERE seq > ?').get(sealSeq, sealSeq)
  if (g.n !== g.m - sealSeq) return { ok: false, code: 'RESTORE.SEAL_HISTORY_GAP' } // a post-seal authority record was deleted
  const rows = L.db.prepare("SELECT seq, kind, ref FROM authority_log WHERE seq > ? AND (kind LIKE 'release\\_state\\_%' ESCAPE '\\' OR kind LIKE 'production\\_%' ESCAPE '\\' OR kind LIKE 'staging\\_%' ESCAPE '\\' OR kind IN ('owner_challenge_consumed','owner_challenge_applied','evidence_invalidated','milestone_invalidated','cancellation','fencing_advanced','delivery_base')) ORDER BY seq LIMIT ?").all(sealSeq, MAX_HISTORY + 1)
  if (rows.length > MAX_HISTORY) return { ok: false, code: 'RESTORE.SEAL_HISTORY_UNBOUNDED' }
  const h = { states: { releases: new Map(), release_reservations: new Map(), staging_reservations: new Map(), owner_challenges: new Map() }, evidence: new Set(), milestones: new Set(), cancelled: new Set(), fencing: new Map(), generation: new Map() }
  const push = (m, k, v) => { const a = m.get(k) ?? []; a.push(v); m.set(k, a) }
  const tail = (ref) => { const i = ref.lastIndexOf(':'); return i < 0 ? [ref, null] : [ref.slice(0, i), ref.slice(i + 1)] }
  for (const { kind, ref } of rows) {
    if (kind.startsWith('release_state_')) push(h.states.releases, ref, kind.slice(14))
    else if (kind.startsWith('production_')) push(h.states.release_reservations, ref, kind.slice(11))
    else if (kind.startsWith('staging_')) push(h.states.staging_reservations, ref, kind.slice(8))
    else if (kind === 'owner_challenge_consumed' || kind === 'owner_challenge_applied') push(h.states.owner_challenges, ref, kind.slice(16))
    else if (kind === 'evidence_invalidated') h.evidence.add(ref)
    else if (kind === 'milestone_invalidated') h.milestones.add(ref)
    else if (kind === 'cancellation') { const [t, v] = tail(ref); if (v === '1') h.cancelled.add(t) }
    else { const [t, v] = tail(ref); const n = Number(v); const m = kind === 'fencing_advanced' ? h.fencing : h.generation; if (Number.isSafeInteger(n)) m.set(t, Math.max(m.get(t) ?? n, n)) }
  }
  return { ok: true, h }
}
/** The table rule along every logged step of a state-logged sealed row. @returns {string|null} a refusal code or null */
function alongHistory(c, t, s, aux, r, pk, logged) {
  const col = t === 'owner_challenges' ? 'status' : 'state'
  if (STATE_LOG[t] && logged.at(-1) !== r[col]) return 'RESTORE.SEAL_HISTORY_INCONSISTENT' // the row was written around the database-maintained log
  const steps = [aux[col], ...logged, r[col]].filter((x, i, a) => i === 0 || x !== a[i - 1])
  for (let i = 1; i < steps.length; i += 1) { const why = s.rule(c, { aux: { ...aux, [col]: steps[i - 1] }, state: steps[i - 1] }, { ...r, [col]: steps[i] }, pk); if (why) return why }
  return null
}
/** Monotone post-seal facts of a sealed row that no rule may undo (restrictions recorded by the database). @returns {string|null} */
function monotoneFacts(c, t, s, aux, r, h) {
  if (t === 'evidence' && h.evidence.has(String(r.evidence_id)) && r.invalidated_at === null) return 'RESTORE.SEAL_EVIDENCE_REVIVED'
  if (t === 'tasks') {
    if (h.cancelled.has(String(r.task_id)) && r.cancelled !== 1) return 'RESTORE.SEAL_TRANSITION_UNAUTHENTICATED' // a recorded cancellation is never reversed
    if (r.fencing_token < (h.fencing.get(String(r.task_id)) ?? -Infinity)) return 'RESTORE.SEAL_TRANSITION_UNAUTHENTICATED'
  }
  if (t === 'deliveries' && r.generation < (h.generation.get(String(r.task_id)) ?? -Infinity)) return 'RESTORE.SEAL_TRANSITION_UNAUTHENTICATED'
  if (t === 'delivery_milestones' && r.invalidated_at === null && h.milestones.has(`${r.task_id}:${r.milestone}`)) return milestoneRule(c, { aux: { ...aux, invalidated_at: aux.invalidated_at ?? c.sealAt } }, r) // a post-seal invalidation is undone only like a sealed one: new signed evidence
  return null
}
const hasHistory = (t, r, h, newerEvent) => (STATE_LOG[t] || t === 'owner_challenges' ? (h.states[t].get(String(r[TRANSITION[t].pk])) ?? []).length > 0 : t === 'tasks' ? newerEvent || h.cancelled.has(String(r.task_id)) || h.fencing.has(String(r.task_id)) : t === 'evidence' ? h.evidence.has(String(r.evidence_id)) : t === 'deliveries' ? h.generation.has(String(r.task_id)) : t === 'delivery_milestones' ? h.milestones.has(`${r.task_id}:${r.milestone}`) : false)

/**
 * The CURRENT ledger against the sealed inventory. @returns {{ok:true}|{ok:false, code:string, table?:string, key?:string}}
 * `sealAuthoritySeq` = the authority-log position the reader signed in the seal (the start of the post-seal history).
 */
export function checkInventory(L, policy, inv, { sealAt, sealAuthoritySeq }) {
  if (inv?.schema !== INVENTORY_SCHEMA || inv.version !== INVENTORY_VERSION || inv.classification !== classificationDigest()) return { ok: false, code: 'RESTORE.SEAL_INVENTORY_MISSING' }
  const have = new Set(tablesOf(L)); const unknown = [...have].filter((t) => !CLASSIFIED_TABLES.includes(t)); if (unknown.length) return { ok: false, code: 'RESTORE.SEAL_TABLE_UNCLASSIFIED', table: unknown.sort()[0] }
  for (const t of FROZEN) {
    const count = new Map(); for (const r of rowsOf(L, t, have)) { const d = digestOf(r); count.set(d, (count.get(d) ?? 0) + 1) }
    for (const d of inv.frozen[t] ?? []) { const n = count.get(d) ?? 0; if (n < 1) return { ok: false, code: 'RESTORE.SEAL_STATE_ALTERED', table: t }; count.set(d, n - 1) }
  }
  const ph = postSealHistory(L, sealAuthoritySeq); if (!ph.ok) return { ok: false, code: ph.code, table: 'authority_log' }
  const newest = have.has('task_events') ? new Map(L.db.prepare('SELECT task_id, MAX(seq) s FROM task_events GROUP BY task_id').all().map((x) => [x.task_id, x.s])) : new Map()
  const sealedKeys = Object.fromEntries(Object.entries(inv.transition).map(([t, rows]) => [t, new Set(rows.map((x) => x[0]))]))
  const c = { L, policy, inv, sealAt, sealedKeys }
  for (const [t, s] of Object.entries(TRANSITION)) {
    const cur = new Map(rowsOf(L, t, have).map((r) => [pkOf(s, r), r]))
    for (const [pk, identity, full, aux] of inv.transition[t] ?? []) {
      const r = cur.get(pk)
      if (!r) { if (s.removable) { const why = s.rule(c, { aux }, null, pk); if (why) return { ok: false, code: why, table: t, key: pk }; continue } return { ok: false, code: 'RESTORE.SEAL_STATE_REMOVED', table: t, key: pk } }
      const newerEvent = t === 'tasks' && (newest.get(r.task_id) ?? 0) > (inv.events?.[r.task_id] ?? 0)
      if (digestOf(r) === full && !hasHistory(t, r, ph.h, newerEvent)) continue // equal to the sealed row AND nothing was recorded for it after the seal
      if (digestOf(pick(r, s.mutable, false)) !== identity) return { ok: false, code: 'RESTORE.SEAL_STATE_ALTERED', table: t, key: pk }
      const mono = monotoneFacts(c, t, s, aux, r, ph.h); if (mono) return { ok: false, code: mono, table: t, key: pk }
      const logged = STATE_LOG[t] || t === 'owner_challenges' ? ph.h.states[t].get(String(r[s.pk])) ?? [] : []
      const why = logged.length ? alongHistory(c, t, s, aux, r, pk, logged) : s.rule(c, { aux, state: aux.state ?? aux.status ?? null }, r, pk); if (why) return { ok: false, code: why, table: t, key: pk }
    }
  }
  const metaNow = new Map(L.db.prepare('SELECT key, value FROM meta').all().filter((r) => isAuthorityMeta(r.key)).map((r) => [r.key, r.value]))
  for (const [k, d, v] of inv.meta) { const why = metaRule(k, d, v, metaNow.get(k)); if (why) return { ok: false, code: why, table: 'meta', key: k } }
  return { ok: true }
}
