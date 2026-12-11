// Developer Harness V3 (D3.4) — durable action intents, retry budgets and the notification outbox.
//
// A database transaction CANNOT atomically commit a remote side effect (a GitHub push, a PR). So an effect is modelled as an INTENT written (together with the
// evidence consumption that authorizes it) BEFORE the call, then an OUTCOME written after. A crash between the two leaves the intent `dispatched`; on restart
// it becomes `uncertain`, and an uncertain intent may only be reconciled against the remote's real state before anything is retried. D3.4 ships no live
// delivery adapter and activates no action; this is the interface D3.6 must use.
//
// NOT THE AUTHORITY EVALUATOR (F3b): this layer is crash-safety + single-use bookkeeping. It re-checks evidence validity AND satisfaction (D3.2 isSatisfying) but runs none of the evaluator's per-action
// checks and trusts caller-supplied reconciliation observations. D3.6 must call authority evaluate() before every dispatch/retry and use an AUTHENTICATED reconciliation source (doc 18 §8, gate G-INTENT-EVALUATOR).
// Remediation F3: an intent's authorization is re-validated at DISPATCH and at RETRY (not only at creation); reconciliation accepts only explicit, validated, authoritative observations;
// a retry never reuses expired or invalid authorization; a NEW authorized intent supersedes an old PROVEN-absent one without re-consuming single-use evidence.
//
// D3.6 (G-INTENT-EVALUATOR integration; the authority evaluator itself is called by delivery/authorize.mjs BEFORE this layer, which stays the second, durable gate):
//   * consumption: an intent created with `consume` consumes EXACTLY those ids (the evaluator's `consumes`: the single-use evidence it accepted) and only CITES the rest; a cited,
//     unconsumed, multi-use artifact may authorize several intents, a consumed one authorizes ONLY the intent that consumed it (`consumed_by` = `intent:<idempotency_key>`).
//     Without `consume` the D3.4 rule is kept (every cited id is consumed).
//   * outcomes: a failure is `failed` (retryable) ONLY with an authenticated rejection-before-effect observation; any other failure — a timeout, a lost response, an exception,
//     an unclassified error status — is UNCERTAIN, because it does not prove the effect is absent.
//   * reconciliation: ONLY a verified, signed observation (delivery/observation.mjs) bound to THIS intent is accepted; `present` reconciles at once, `absent` only once
//     absenceProven() holds over the durably recorded reads. A caller-supplied object is inconclusive, whatever it says about itself.
import { canonicalize, digestOf } from '../../lib/canonical.mjs'
import { isSatisfying } from '../../authority/evidence.mjs'
import { consumeAll, isSingleUse } from './evidence-store.mjs'
import { ABSENCE_RULE_NO_CAS, NO_CAS_ACTIONS, NO_TIME_ABSENCE_ACTIONS, OBSERVATION_DEFAULTS, absenceProven, envelopeOf, fenceAbsenceProven, isVerifiedObservation } from '../delivery/observation.mjs'
import { effectSubject } from '../delivery/effect-subjects.mjs'

const RETRYABLE = new Set(['failed', 'reconciled_absent'])
const TERMINAL_OK = new Set(['succeeded', 'reconciled_succeeded'])
export const consumerOf = (key) => `intent:${key}`
const MAX_PARAMS_BYTES = 16 * 1024

/** The signed payload as stored at acceptance, only if the row is readable and consistent with it; otherwise null (a corrupted record is never trusted). */
function storedPayload(row) {
  try { const p = JSON.parse(row.envelope_json)?.payload; return p && typeof p === 'object' && p.evidence_id === row.evidence_id && p.evidence_type === row.evidence_type ? p : null } catch { return null }
}

/**
 * EVERY authorization binding an intent depends on, re-checked from the CURRENT ledger and the CURRENT active policy. Used at creation, at DISPATCH and at RETRY: an intent that was valid when
 * it was written is not thereby valid when it is sent. Pure reads. @returns {string|null} the first problem code.
 */
function bindingProblem(ledger, intent, { policy, lease = null, atCreation = false }) {
  const t = ledger.getTask(intent.task_id)
  if (!t) return 'TASK.UNKNOWN'
  if (t.cancelled) return 'TASK.CANCELLED'
  if (!policy?.contract || intent.policy_revision !== policy.revision || t.policy_revision !== policy.revision) return 'INTENT.STALE_POLICY_REVISION'
  if (intent.candidate_sha !== t.head_sha) return 'INTENT.STALE_CANDIDATE'
  if (intent.candidate_sha !== null) {
    const c = ledger.currentCandidate(t.task_id)
    if (!c || c.candidate_sha !== intent.candidate_sha) return 'INTENT.STALE_CANDIDATE'
    if (intent.tree_digest != null && c.tree_digest !== intent.tree_digest) return 'INTENT.STALE_TREE'
  }
  if (intent.fencing_token !== t.fencing_token) return 'INTENT.STALE_FENCING_TOKEN'
  if (intent.lease_id) { if (!lease) return 'INTENT.LEASE_REQUIRED'; if (lease.lease_id !== intent.lease_id) return 'INTENT.LEASE_MISMATCH' }
  if (lease) { const c = ledger.checkLease(lease); if (c) return c }
  const spec = Object.hasOwn(policy.contract.actions ?? {}, intent.action) ? policy.contract.actions[intent.action] : undefined // own keys only: 'constructor'/'toString'/'__proto__' are not actions
  if (!spec) return 'INTENT.UNKNOWN_ACTION'
  if (spec.class === 'prohibited') return 'INTENT.ACTION_PROHIBITED'
  if (!atCreation && spec.requires_activation === true && !(policy.contract.activation?.active_actions ?? []).includes(intent.action)) return 'INTENT.ACTION_NOT_ACTIVE'
  if (!atCreation) { // the EFFECT must be unique too, not only its authorization
    const dup = ledger.db.prepare("SELECT intent_id FROM action_intents WHERE task_id=? AND action=? AND intent_id<>? AND (status IN ('dispatched','uncertain') OR (status IN ('succeeded','reconciled_succeeded') AND params_digest=? AND candidate_sha IS ?))").get(intent.task_id, intent.action, intent.intent_id, intent.params_digest, intent.candidate_sha)
    if (dup) return 'INTENT.EFFECT_NOT_UNIQUE'
  }
  const have = new Set(); const now = ledger.now(); const reviewContexts = { independent_review: new Set(), security_review: new Set() }
  const consumed = intent.consumed_ids_json == null ? null : JSON.parse(intent.consumed_ids_json) // null = D3.4 rule (every cited id consumed by this intent)
  const own = consumerOf(intent.idempotency_key)
  for (const id of JSON.parse(intent.evidence_ids_json)) {
    const e = ledger.db.prepare('SELECT * FROM evidence WHERE evidence_id=? AND task_id=?').get(id, intent.task_id)
    if (!e) return 'EVIDENCE.UNKNOWN'
    if (e.invalidated_at !== null) return 'EVIDENCE.INVALIDATED'
    if (atCreation) { if (e.consumed_at !== null) return 'EVIDENCE.ALREADY_CONSUMED' }
    else if (consumed === null || consumed.includes(id)) { if (e.consumed_by !== own) return 'EVIDENCE.NOT_CONSUMED_BY_THIS_INTENT' } // held by THIS intent, never by another
    else if (e.consumed_at !== null || isSingleUse(policy, e.evidence_type)) return 'EVIDENCE.NOT_CONSUMED_BY_THIS_INTENT' // cited-only: still unconsumed, and never single-use
    if (e.expires_at <= now) return 'EVIDENCE.EXPIRED'
    if (e.policy_revision !== policy.revision) return 'EVIDENCE.STALE_POLICY_REVISION'
    if (e.fencing_token !== t.fencing_token) return 'EVIDENCE.STALE_FENCING_TOKEN'
    if (e.candidate_sha !== null && e.candidate_sha !== t.head_sha) return 'EVIDENCE.STALE_CANDIDATE'
    // F3b: PRESENCE IS NOT AUTHORIZATION. The store records authentic NON-passing evidence (a failed run, a failed review, open findings); only evidence that SATISFIES under the D3.2 rule may authorize
    // an intent, its dispatch or its retry. Every cited artifact must satisfy (a failing one smuggled in beside passing ones is refused), judged from the stored payload as it is NOW.
    const payload = storedPayload(e); if (!payload) return 'EVIDENCE.UNREADABLE'
    let satisfying = false; try { satisfying = isSatisfying(payload) } catch { satisfying = false }
    if (!satisfying) return 'INTENT.EVIDENCE_NOT_SATISFYING'
    if (Object.hasOwn(reviewContexts, e.evidence_type)) reviewContexts[e.evidence_type].add(payload.context_id)
    have.add(e.evidence_type)
  }
  for (const need of spec.required_evidence ?? []) if (!have.has(need)) return 'INTENT.EVIDENCE_NOT_AUTHORIZING_ACTION' // the evidence must be of the kinds THIS action requires, not merely valid
  const req = spec.required_evidence ?? [] // the evaluator's rule (EVIDENCE.REVIEW_CONTEXTS_NOT_DISTINCT): one reviewer context cannot supply both approvals
  if (req.includes('independent_review') && req.includes('security_review') && [...reviewContexts.independent_review].some((c) => reviewContexts.security_review.has(c))) return 'INTENT.REVIEW_CONTEXTS_NOT_DISTINCT'
  return null
}

/**
 * Record an intent (and consume its single-use evidence) in ONE transaction. `supersedes` names an earlier intent of this task whose effect is PROVEN absent (failed / reconciled_absent): the new
 * intent needs its OWN fresh, valid evidence (consumed evidence is never re-consumed), and the old intent becomes permanently non-retryable.
 */
export function beginIntent(ledger, { taskId, action, idempotencyKey, params, evidenceIds: rawEvidenceIds = [], lease = null, policy, policyRevision = policy?.revision, candidateSha = null, supersedes = null, consume = null, requestDigest = null }) {
  const evidenceIds = [...new Set(rawEvidenceIds)] // a repeated id is one authorization, not a consumption race
  const toConsume = consume === null ? evidenceIds : [...new Set(consume)]
  if (toConsume.some((id) => !evidenceIds.includes(id))) return { ok: false, code: 'INTENT.CONSUMES_UNCITED_EVIDENCE' }
  let paramsJson; try { paramsJson = canonicalize(params); if (Buffer.byteLength(paramsJson) > MAX_PARAMS_BYTES) return { ok: false, code: 'INTENT.PARAMS_TOO_LARGE' } } catch { return { ok: false, code: 'INTENT.PARAMS_UNCANONICAL' } }
  return ledger.tx(() => {
    const t = ledger.getTask(taskId)
    if (!t) return { ok: false, code: 'TASK.UNKNOWN' }
    if (t.cancelled) return { ok: false, code: 'TASK.CANCELLED' } // before the replay shortcut: a cancelled task is never advanced by repeating a call
    const params_digest = digestOf(params)
    const prior = ledger.db.prepare('SELECT * FROM action_intents WHERE idempotency_key=?').get(idempotencyKey)
    if (prior) {
      if (prior.params_digest !== params_digest || prior.task_id !== taskId || prior.action !== action) return { ok: false, code: 'INTENT.IDEMPOTENCY_CONFLICT' }
      return { ok: true, duplicate: true, intent: { ...prior }, must_reconcile: prior.status === 'uncertain' || prior.status === 'dispatched' } // a replay authorizes nothing: dispatch re-validates everything
    }
    if (policyRevision !== t.policy_revision || !policy || policy.revision !== policyRevision) return { ok: false, code: 'INTENT.STALE_POLICY_REVISION' }
    if (candidateSha !== t.head_sha) return { ok: false, code: 'INTENT.STALE_CANDIDATE' }
    const cand = candidateSha ? ledger.currentCandidate(taskId) : null
    const unreconciled = ledger.db.prepare("SELECT intent_id FROM action_intents WHERE task_id=? AND action=? AND status IN ('uncertain','dispatched')").get(taskId, action)
    if (unreconciled) return { ok: false, code: 'INTENT.UNRECONCILED_PRIOR', intent_id: unreconciled.intent_id }
    let old = null
    if (supersedes) {
      old = ledger.db.prepare('SELECT * FROM action_intents WHERE intent_id=? AND task_id=?').get(supersedes, taskId)
      if (!old) return { ok: false, code: 'INTENT.SUPERSEDES_UNKNOWN' }
      if (TERMINAL_OK.has(old.status)) return { ok: false, code: 'INTENT.EFFECT_ALREADY_APPLIED' }
      if (old.superseded_by) return { ok: false, code: 'INTENT.ALREADY_SUPERSEDED' }
      if (!RETRYABLE.has(old.status)) return { ok: false, code: 'INTENT.UNRECONCILED_PRIOR', intent_id: old.intent_id } // only a PROVEN-absent or failed effect may be superseded
    }
    const sibling = ledger.db.prepare("SELECT intent_id FROM action_intents WHERE task_id=? AND action=? AND params_digest=? AND candidate_sha IS ? AND status IN ('failed','reconciled_absent') AND superseded_by IS NULL").get(taskId, action, params_digest, candidateSha)
    if (sibling && sibling.intent_id !== old?.intent_id) return { ok: false, code: 'INTENT.SIBLING_NOT_SUPERSEDED', intent_id: sibling.intent_id } // a proven-absent sibling must be superseded explicitly, or two live intents could both fire
    const applied = ledger.db.prepare("SELECT intent_id FROM action_intents WHERE task_id=? AND action=? AND params_digest=? AND candidate_sha IS ? AND status IN ('succeeded','reconciled_succeeded')").get(taskId, action, params_digest, candidateSha)
    if (applied) return { ok: false, code: 'INTENT.EFFECT_ALREADY_APPLIED', intent_id: applied.intent_id }
    const now = ledger.now(); const intentId = `in-${digestOf({ idempotencyKey }).slice(0, 24)}`
    const draft = { intent_id: intentId, task_id: taskId, action, idempotency_key: idempotencyKey, params_digest, candidate_sha: candidateSha, tree_digest: cand?.tree_digest ?? null, policy_revision: policyRevision, fencing_token: t.fencing_token,
      lease_id: lease?.lease_id ?? null, evidence_ids_json: JSON.stringify(evidenceIds) }
    const problem = bindingProblem(ledger, draft, { policy, lease, atCreation: true })
    if (problem) return { ok: false, code: problem }
    if (consume !== null) { // the evaluator's consumption set: every cited SINGLE-USE artifact must be consumed here, so it can never also authorize another intent
      for (const id of evidenceIds) { const e = ledger.db.prepare('SELECT evidence_type FROM evidence WHERE evidence_id=?').get(id); if (isSingleUse(policy, e.evidence_type) && !toConsume.includes(id)) return { ok: false, code: 'INTENT.SINGLE_USE_NOT_CONSUMED' } }
    }
    const c = consumeAll(ledger, toConsume, consumerOf(idempotencyKey)) // one transaction with the intent row below
    if (!c.ok) return c
    ledger.db.prepare('INSERT INTO action_intents(intent_id,task_id,action,idempotency_key,params_digest,candidate_sha,tree_digest,policy_revision,fencing_token,lease_id,supersedes,evidence_ids_json,status,created_at,updated_at,consumed_ids_json,authorized_request_digest,params_json) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
      .run(intentId, taskId, action, idempotencyKey, params_digest, candidateSha, draft.tree_digest, policyRevision, t.fencing_token, draft.lease_id, old?.intent_id ?? null, draft.evidence_ids_json, 'intended', now, now,
        consume === null ? null : JSON.stringify(toConsume), requestDigest, paramsJson)
    if (old) ledger.db.prepare('UPDATE action_intents SET superseded_by=? WHERE intent_id=?').run(intentId, old.intent_id)
    return { ok: true, duplicate: false, intent: { ...ledger.db.prepare('SELECT * FROM action_intents WHERE intent_id=?').get(intentId) } }
  })
}

const setStatus = (ledger, id, from, to, outcome = null) => ledger.tx(() => {
  const r = ledger.db.prepare(`UPDATE action_intents SET status=?, outcome_json=COALESCE(?,outcome_json), updated_at=? WHERE intent_id=? AND status IN (${from.map(() => '?').join(',')})`).run(to, outcome ? JSON.stringify(outcome) : null, ledger.now(), id, ...from)
  return r.changes === 1 ? { ok: true } : { ok: false, code: 'INTENT.BAD_TRANSITION' }
})
const revalidate = (ledger, id, { policy, lease }) => {
  const i = ledger.db.prepare('SELECT * FROM action_intents WHERE intent_id=?').get(id)
  if (!i) return { ok: false, code: 'INTENT.UNKNOWN' }
  const p = bindingProblem(ledger, i, { policy, lease })
  return p ? { ok: false, code: p } : { ok: true, intent: i }
}

/** DISPATCH gate: the task, candidate + tree, policy, fencing epoch, lease, evidence (validity AND expiry) and the action's own authorization are all re-validated NOW. A refusal changes nothing. */
export const markDispatched = (ledger, id, { policy, lease = null } = {}) => ledger.tx(() => {
  const v = revalidate(ledger, id, { policy, lease }); if (!v.ok) return v
  const r = setStatus(ledger, id, ['intended'], 'dispatched'); if (r.ok) ledger.db.prepare('UPDATE action_intents SET dispatched_at=? WHERE intent_id=?').run(ledger.now(), id)
  return r
})
/**
 * Binding of a verified observation to THIS intent at the reconciliation boundary (D3.6 remediation F2): identity (task, intent), the expected REPOSITORY, the EXACT effect subject derived from
 * the recorded parameters, the parameter digest, the candidate, the ACTIVE policy revision (when `policy` is given — reconcileIntent always requires it), freshness, and a read made after the dispatch.
 */
function observationProblems(ledger, i, o, { policy = null } = {}) {
  if (!isVerifiedObservation(o)) return ['OBSERVATION.UNAUTHENTICATED'] // a caller-supplied object is never an observation, whatever fields it carries
  const p = []
  if (o.task_id !== i.task_id) p.push('OBSERVATION.WRONG_TASK')
  if (o.intent_id !== i.intent_id) p.push('OBSERVATION.WRONG_SUBJECT')
  if (o.params_digest !== i.params_digest) p.push('OBSERVATION.WRONG_SUBJECT')
  if ((o.candidate_sha ?? null) !== (i.candidate_sha ?? null)) p.push('OBSERVATION.WRONG_CANDIDATE')
  if (o.policy_revision !== i.policy_revision) p.push('OBSERVATION.WRONG_POLICY_REVISION')
  if (policy && o.policy_revision !== policy.revision) p.push('OBSERVATION.WRONG_POLICY_REVISION') // the ACTIVE policy, not only the one the intent was written under
  const t = ledger.getTask(i.task_id)
  if (!t || o.repository !== t.repository) p.push('OBSERVATION.WRONG_REPOSITORY')
  try { const want = effectSubject(i.action, JSON.parse(i.params_json ?? 'null')); if (want !== null && o.subject !== want) p.push('OBSERVATION.WRONG_SUBJECT') } catch { p.push('OBSERVATION.SUBJECT_UNDERIVABLE') } // a delivery effect whose object cannot be named is never reconciled
  const since = i.dispatched_at ?? i.updated_at
  if (o.observed_at > ledger.now() + OBSERVATION_DEFAULTS.skewMs || o.observed_at < since || (o.state === 'absent' && o.observed_at > ledger.now())) p.push('OBSERVATION.TIME_INVALID') // a read made BEFORE the dispatch says nothing about its effect
  if (ledger.now() - o.observed_at > OBSERVATION_DEFAULTS.maxAgeMs) p.push('OBSERVATION.STALE') // freshness is enforced HERE too, not only when the envelope was verified
  return [...new Set(p)]
}
const recordObservation = (ledger, i, o) => ledger.db.prepare('INSERT OR IGNORE INTO remote_observations(observation_id,intent_id,task_id,subject,state,read_id,observed_at,remote_version,digest,recorded_at) VALUES (?,?,?,?,?,?,?,?,?,?)')
  .run(o.observation_id, i.intent_id, i.task_id, o.subject, o.state, o.read_id, o.observed_at, o.remote_version ?? null, digestOf({ ...o }), ledger.now())

/**
 * The outcome of a DIRECT response. success -> succeeded. A failure is `failed` (retryable) ONLY when `rejection` is a verified observation, bound to this intent, of the remote having
 * REJECTED the request before any effect (state 'rejected'); every other failure becomes `uncertain` and must be reconciled before anything is retried.
 */
export function recordOutcome(ledger, id, { success, outcome = null, rejection = null, policy = null }) {
  return ledger.tx(() => {
    const i = ledger.db.prepare('SELECT * FROM action_intents WHERE intent_id=?').get(id)
    if (!i) return { ok: false, code: 'INTENT.UNKNOWN' }
    if (success === true) { const r = setStatus(ledger, id, ['dispatched'], 'succeeded', outcome); return r.ok ? { ...r, status: 'succeeded' } : r }
    // the `failed` (retryable) conclusion needs the SAME boundary as reconciliation: ACTIVE policy named, a read counted once, no request of ours still in flight
    const pr = rejection ? observationProblems(ledger, i, rejection, { policy }) : ['OBSERVATION.NONE']
    if (rejection && !pr.length) {
      if (!policy?.revision) pr.push('OBSERVATION.ACTIVE_POLICY_REQUIRED')
      if (ledger.db.prepare('SELECT 1 FROM remote_observations WHERE observation_id=?').get(rejection.observation_id)) pr.push('OBSERVATION.REPLAYED')
      if (ledger.db.prepare("SELECT 1 FROM operation_deadlines WHERE op_id LIKE ? AND state IN ('running','unresolved')").get(`effect:${i.intent_id}:%`)) pr.push('OBSERVATION.EFFECT_STILL_IN_FLIGHT')
    }
    if (!pr.length && rejection.state === 'rejected') { recordObservation(ledger, i, rejection); const r = setStatus(ledger, id, ['dispatched'], 'failed', outcome); return r.ok ? { ...r, status: 'failed' } : r }
    const r = setStatus(ledger, id, ['dispatched'], 'uncertain', outcome) // NOT proof of absence: a timeout or a lost response may have had its effect
    return r.ok ? { ...r, status: 'uncertain', problems: pr } : r
  })
}
export const markUncertain = (ledger, id) => setStatus(ledger, id, ['dispatched'], 'uncertain')
/**
 * D3.9-R A1: the mandatory effect gate refused AFTER reauthorization marked the intent dispatched but BEFORE the transport was invoked (same process, same synchronous turn as the would-be call: the adapter never ran).
 * That is a PROVEN non-dispatch, so the intent returns to `intended` (its single-use evidence stays consumed by it; the next dispatch re-validates everything). Anything else — a refusal we cannot prove happened before
 * the transport — never comes here: it stays `dispatched` and becomes `uncertain`. If this write itself is refused (a fenced handle), the intent stays `dispatched` and is reconciled as possibly sent (fail closed).
 */
export const revertUnsentDispatch = (ledger, id, code) => ledger.tx(() => {
  const i = ledger.db.prepare('SELECT task_id, status FROM action_intents WHERE intent_id=?').get(id)
  if (!i || i.status !== 'dispatched') return { ok: false, code: 'INTENT.BAD_TRANSITION' }
  ledger.db.prepare("UPDATE action_intents SET status='intended', dispatched_at=NULL, updated_at=? WHERE intent_id=? AND status='dispatched'").run(ledger.now(), id)
  ledger.recordRecovery(i.task_id, 'effect_refused_before_transport', { intent_id: id, code: String(code ?? '').slice(0, 60) })
  return { ok: true }
})

/**
 * D3.9-R2 (H4 / N-2) — THE reconciliation invariant, ONE function for both boundaries: reconcileIntent (ordinary reconciliation) and the restore seal's validation of a sealed intent's later reconciliation
 * (restore/seal-inventory.mjs). Pure; the caller supplies the AUTHENTICATED reads, the newest read (its fence statement), the in-flight condition and the end of our own request.
 *   present (any)                      -> reconciled_succeeded (present wins forever)
 *   our own request may still land     -> pending (MAND-1)
 *   production dispatch / recovery     -> reconciled_absent ONLY through the workflow-enforced request-expiry fence (R-49 / P10), never from time
 *   everything else                    -> reconciled_absent only when absenceProven() holds (count, settle window after the later of the dispatch and the end of our request, spacing)
 * @param {{action:string, paramsJson:string|null, since:number, rows:{state:string, read_id:string, observed_at:number}[], latest:{state:string, details?:object}|null, inFlight:boolean, ended:number}} x
 * @returns {{to:'reconciled_succeeded'|'reconciled_absent', code:string}|{to:null, code:string}}
 */
export function reconciliationDecision({ action, paramsJson, since, rows, latest, inFlight, ended }) {
  if (rows.some((r) => r.state === 'present')) return { to: 'reconciled_succeeded', code: 'OBSERVATION.PRESENT_SEEN' }
  if (inFlight) return { to: null, code: 'OBSERVATION.EFFECT_STILL_IN_FLIGHT' }
  // D3.7: no conclusive non-execution signal exists for these effects — time-based absence would let a late server-side run and a re-dispatch BOTH deploy production
  // D3.9 R-49: the ONLY exception is the workflow-enforced request-expiry fence (proposal P10) attested by the reader's own signed observation; without it these effects stay uncertain forever
  if (NO_TIME_ABSENCE_ACTIONS.includes(action)) {
    let params = null; try { params = JSON.parse(paramsJson ?? 'null') } catch { params = null }
    return fenceAbsenceProven(rows, latest, params).proven ? { to: 'reconciled_absent', code: 'OBSERVATION.FENCE_ABSENCE_PROVEN' } : { to: null, code: 'OBSERVATION.ABSENCE_NOT_PROVABLE_FOR_ACTION' }
  }
  // the settle window starts at the LATER of the dispatch and the END OF OUR OWN REQUEST — ordinary settlement, late settlement, or the end of the process that made it. No ABSENT read taken before
  // that counts. (The end of a CLIENT never proves the server-side operation cannot still complete: it only starts the window, and the reads that follow decide.)
  const a = absenceProven(rows, Math.max(since, ended), NO_CAS_ACTIONS.includes(action) ? ABSENCE_RULE_NO_CAS : undefined)
  return a.proven ? { to: 'reconciled_absent', code: a.code } : { to: null, code: a.code }
}
/** The deadline facts reconciliation needs for one intent: is OUR request still in flight, and when did it end (0 = never settled). */
export function effectDeadlineFacts(ledger, intentId) {
  const like = `effect:${intentId}:%`
  const inFlight = !!ledger.db.prepare("SELECT 1 FROM operation_deadlines WHERE op_id LIKE ? AND state IN ('running','unresolved')").get(like)
  const ended = ledger.db.prepare("SELECT MAX(settled_at) m FROM operation_deadlines WHERE op_id LIKE ? AND state IN ('settled','settled_late','process_ended')").get(like)?.m ?? 0
  return { inFlight, ended }
}
/** D3.9-R2: the journal key of ONE accepted reader-signed read of an intent on a restored ledger (append-only; restore/seal-inventory.mjs re-verifies every one). */
export const SEALED_READ_PREFIX = 'sealed_read:'
export const sealedReadKey = (intentId, observationId) => `${SEALED_READ_PREFIX}${intentId}:${observationId}`

/**
 * Reconcile an UNCERTAIN intent from an AUTHENTICATED observation (verifyRemoteObservation). Every accepted observation is recorded durably (so the absence rule spans restarts).
 * present -> reconciled_succeeded (conclusive). absent -> reconciled_absent only when absenceProven() holds over every recorded read. conflict -> stays uncertain (escalated by the caller).
 * Anything unauthenticated or bound to another effect is INCONCLUSIVE and changes nothing.
 */
export function reconcileIntent(ledger, id, { observation, policy = null, outcome = null } = {}) {
  return ledger.tx(() => {
    const i = ledger.db.prepare('SELECT * FROM action_intents WHERE intent_id=?').get(id)
    if (!i) return { ok: false, code: 'INTENT.UNKNOWN' }
    const problems = observationProblems(ledger, i, observation, { policy })
    if (isVerifiedObservation(observation) && !policy?.revision) problems.push('OBSERVATION.ACTIVE_POLICY_REQUIRED') // fail closed: the ACTIVE policy must be named at the boundary
    if (!problems.length && !['present', 'absent', 'conflict'].includes(observation.state)) problems.push('OBSERVATION.STATE_NOT_RECONCILING')
    if (problems.length) return { ok: false, code: 'INTENT.RECONCILIATION_INCONCLUSIVE', problems }
    if (i.status !== 'uncertain') return { ok: false, code: 'INTENT.BAD_TRANSITION' }
    if (ledger.db.prepare('SELECT 1 FROM remote_observations WHERE observation_id=?').get(observation.observation_id)) return { ok: false, code: 'INTENT.RECONCILIATION_INCONCLUSIVE', problems: ['OBSERVATION.REPLAYED'] } // each signed read counts ONCE
    recordObservation(ledger, i, observation)
    // D3.9-R2 (H4 / N-2): on a RESTORED ledger EVERY accepted read is journaled with its reader-signed envelope (append-only key per observation, same transaction) — not only the one that concludes. The restore seal
    // then re-derives the conclusion with reconciliationDecision() over the journaled reads (the SAME count, settle, spacing, in-flight and fence rule as here): one genuine but non-conclusive read proves nothing.
    if (ledger.meta('restored_from')) { const env = envelopeOf(observation); if (env) ledger.setMeta(sealedReadKey(i.intent_id, observation.observation_id), JSON.stringify({ envelope: env })) }
    if (observation.state === 'conflict') return { ok: false, code: 'INTENT.RECONCILIATION_CONFLICT', problems: ['OBSERVATION.REMOTE_INCONSISTENT'] }
    const rows = ledger.db.prepare('SELECT state, read_id, observed_at FROM remote_observations WHERE intent_id=?').all(i.intent_id)
    const d = reconciliationDecision({ action: i.action, paramsJson: i.params_json, since: i.dispatched_at ?? i.updated_at, rows, latest: observation, ...effectDeadlineFacts(ledger, i.intent_id) })
    if (!d.to) return { ok: false, code: 'INTENT.RECONCILIATION_PENDING', problems: [d.code] }
    return setStatus(ledger, id, ['uncertain'], d.to, outcome)
  })
}
/** A retry of the SAME intent: only for a proven-absent/failed effect, only while EVERY binding and the original authorization are still valid (expired or invalidated authorization is never reused). */
export const retryIntent = (ledger, id, { policy, lease = null } = {}) => ledger.tx(() => {
  const i = ledger.db.prepare('SELECT status, superseded_by FROM action_intents WHERE intent_id=?').get(id)
  if (!i || !RETRYABLE.has(i.status) || i.superseded_by) return { ok: false, code: 'INTENT.NOT_RETRYABLE' }
  const v = revalidate(ledger, id, { policy, lease }); if (!v.ok) return v
  return setStatus(ledger, id, [...RETRYABLE], 'intended')
})
export const isDone = (intent) => TERMINAL_OK.has(intent.status)
export const getIntent = (ledger, id) => { const r = ledger.db.prepare('SELECT * FROM action_intents WHERE intent_id=?').get(id); return r ? { ...r } : null }

/** On controller restart: anything dispatched but without an outcome is UNCERTAIN, never assumed failed and never blindly retried. Returns the ids changed. */
export function markDispatchedAsUncertain(ledger) {
  return ledger.tx(() => {
    const rows = ledger.db.prepare("SELECT intent_id FROM action_intents WHERE status='dispatched'").all()
    for (const r of rows) ledger.db.prepare("UPDATE action_intents SET status='uncertain', updated_at=? WHERE intent_id=?").run(ledger.now(), r.intent_id)
    return rows.map((r) => r.intent_id)
  })
}

// ---------------------------------------------------------------- retry budgets
export const RETRY_DEFAULTS = Object.freeze({ baseMs: 30_000, maxMs: 30 * 60_000, jitter: 0.25, maxAttemptsPerFingerprint: 3, identicalFailureLimit: 2 })
/**
 * Bounded exponential backoff with jitter per (task, stage, failure fingerprint). `repeated_identical` is true once the SAME fingerprint has recurred
 * `identicalFailureLimit` times: the engine must then change strategy (escalate the model) instead of retrying the same thing.
 */
export function recordFailure(ledger, { taskId, stage, fingerprint, rng = Math.random }, cfg = RETRY_DEFAULTS) {
  return ledger.tx(() => {
    const now = ledger.now()
    const r = ledger.db.prepare('SELECT * FROM retry_budgets WHERE task_id=? AND stage=? AND fingerprint=?').get(taskId, stage, fingerprint)
    const attempts = (r?.attempts ?? 0) + 1
    const delay = Math.min(cfg.maxMs, cfg.baseMs * 2 ** (attempts - 1)); const next = now + Math.round(delay * (1 + cfg.jitter * rng()))
    const exhausted = attempts >= cfg.maxAttemptsPerFingerprint ? 1 : 0
    if (r) ledger.db.prepare('UPDATE retry_budgets SET attempts=?, last_at=?, next_eligible_at=?, exhausted=? WHERE task_id=? AND stage=? AND fingerprint=?').run(attempts, now, next, exhausted, taskId, stage, fingerprint)
    else ledger.db.prepare('INSERT INTO retry_budgets(task_id,stage,fingerprint,attempts,first_at,last_at,next_eligible_at,exhausted) VALUES (?,?,?,?,?,?,?,?)').run(taskId, stage, fingerprint, attempts, now, now, next, exhausted)
    return { attempts, next_eligible_at: next, exhausted: exhausted === 1, repeated_identical: attempts >= cfg.identicalFailureLimit }
  })
}
export function retryEligible(ledger, taskId, stage) {
  const r = ledger.db.prepare('SELECT MAX(next_eligible_at) n FROM retry_budgets WHERE task_id=? AND stage=? AND exhausted=0').get(taskId, stage)
  return r?.n == null || r.n <= ledger.now()
}
export const failureCount = (ledger, taskId, stage) => ledger.db.prepare('SELECT COALESCE(SUM(attempts),0) n FROM retry_budgets WHERE task_id=? AND stage=?').get(taskId, stage).n

// ---------------------------------------------------------------- notification outbox (genuine blockers, completion, handoff only — never routine events)
export function enqueueOutbox(ledger, { taskId = null, kind, dedupeKey, payload }) {
  const r = ledger.db.prepare("INSERT OR IGNORE INTO outbox(task_id,kind,dedupe_key,payload_json,status,next_attempt_at,created_at) VALUES (?,?,?,?,'pending',?,?)").run(taskId, kind, dedupeKey, JSON.stringify(payload), ledger.now(), ledger.now())
  return r.changes === 1
}
export function claimOutbox(ledger, limit = 10) {
  return ledger.tx(() => {
    const rows = ledger.db.prepare("SELECT * FROM outbox WHERE status='pending' AND next_attempt_at<=? ORDER BY outbox_id LIMIT ?").all(ledger.now(), limit)
    for (const r of rows) ledger.db.prepare("UPDATE outbox SET status='claimed', attempts=attempts+1 WHERE outbox_id=?").run(r.outbox_id)
    return rows.map((r) => ({ ...r, payload: JSON.parse(r.payload_json) }))
  })
}
export const ackOutbox = (ledger, id) => ledger.db.prepare("UPDATE outbox SET status='sent' WHERE outbox_id=?").run(id)
/** A claimed-but-unacknowledged row (crash between send and ack) is re-queued: delivery is at-least-once, deduplicated by dedupe_key downstream. */
export const requeueClaimedOutbox = (ledger) => ledger.db.prepare("UPDATE outbox SET status='pending' WHERE status='claimed'").run().changes
