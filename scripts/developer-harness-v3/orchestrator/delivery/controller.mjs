// Developer Harness V3 (D3.6-H) — the deterministic DELIVERY CONTROLLER: publishing -> ci_running -> staging_verification -> merge_eligible. It never merges, never releases,
// never activates anything. No model is used here; a genuine code defect goes back to the implementer through the normal lifecycle (remediation), with a redacted, fenced excerpt.
//
// Every remote effect: trusted param validation -> authorizeIntent (EVALUATOR, consumption only on allow) -> reauthorize (EVALUATOR again, intent layer again) -> the publisher's
// call under a deadline -> success, or UNCERTAIN (any failure) -> authenticated reconciliation (signed observations, absence proven by several reads) -> retry only of a proven-absent
// effect, under re-validated authorization; expired authorization is never reused (a superseding intent with fresh evidence instead).
// Every remote FACT the controller acts on is a verified observation signed by the delivery verifier; every delivery approval is evidence issued by an issuer that re-derived it.
import { evaluate as authoritativeEvaluate } from '../../authority/evaluator.mjs'
import { matchesAny } from '../../lib/paths.mjs'
import { acceptEvidence, satisfyingEvidence, usableEvidence } from '../ledger/evidence-store.mjs'
import { enqueueOutbox, getIntent, markDispatchedAsUncertain, recordFailure, recordOutcome, reconcileIntent } from '../ledger/intents.mjs'
import { budgetExceeded, suspendTechnically, suspensionAllowsRun } from '../suspension.mjs'
import { basisOf, dependencyCurrent, promoteBasis } from '../dependency-basis.mjs'
import { ACTION_IDENTITY, DurableEvidenceView, authorizeIntent, reauthorize, riskRequiredEvidence, trustedFacts } from './authorize.mjs'
import { verifyRemoteObservation } from './observation.mjs'
import { confirmResponse, effectSubject } from './effect-subjects.mjs'
import { recordDiagnosis, remediationText } from './diagnostics.mjs'
import { acquireStaging, advanceBase, branchFor, ensureDelivery, invalidateStaleMilestones, markStagingUnresolved, nextPoll, pollDue, reach, recordPr, releaseStaging, resolveStaging, schedulePoll, stagingOwner } from './state.mjs'
import { withDeadline } from './watchdog.mjs'
import { EffectRefused, admitEffect, ensureEffectGate, isPreTransportRefusal, refuseBeforeTransport } from '../effects/effect-gate.mjs'
import { revertUnsentDispatch } from '../ledger/intents.mjs'
import { journalTransition } from '../restore/seal-inventory.mjs'
import { stagingReleaseProblem } from './staging-binding.mjs'
import { basisOf as resultBasis, clearWithdrawal, deliveryEligibility, packageOf, recordBasis, recordBasisFromPackage, supersededResult, withdrawEligibility, withdrawalOf } from './eligibility.mjs'
import { PUBLISHER_AUTHOR } from '../issuer/delivery-issuer.mjs'
import { buildEffectArgs, collectApproval, collectPushApproval } from './approval.mjs'

export const DELIVERY_STATES = Object.freeze(['publishing', 'ci_running', 'staging_verification', 'merge_eligible'])
export const DELIVERY_DEFAULTS = Object.freeze({ pollBaseMs: 60_000, pollMaxMs: 30 * 60_000, networkDeadlineMs: 120_000, ciMissingGraceMs: 30 * 60_000, stagingMissingGraceMs: 15 * 60_000,
  maxCiRerunsPerCandidate: 2, maxStagingRedispatchPerCandidate: 2, maxEffectAttempts: 4, baseUpdatesPerDay: 3, mergeEligibleRecheckMs: 5 * 60_000, pendingMaxMs: 6 * 3600_000, unresolvedEffectAfterMs: 6 * 3600_000 })
const API = { publish_candidate_branch: 'push_ref', open_draft_pull_request: 'create_pull', update_pull_request_metadata: 'update_pull', mark_pull_request_ready: 'mark_ready', rerun_ci_jobs: 'rerun_failed_jobs', dispatch_staging_candidate: 'dispatch_staging' }
const codeOf = (e) => String(e?.code ?? e?.status ?? 'ERROR').replace(/[^A-Z0-9_.:-]/gi, '').slice(0, 60)
const P = (action) => ({ progressed: true, action })
const NONE = { progressed: false }

export class DeliveryController {
  /**
   * @param {{engine:object, verifier:object, publisherIssuer:object, ingress:object, publisher:{call:Function}, credential:object, facts:object, evaluateFn?:Function, cfg?:object}} o
   *   `publisher` + `credential`: the trusted publisher's write adapter and its credential. Neither is ever given to the implementer or to a worker.
   */
  constructor({ engine, verifier, publisherIssuer, ingress, publisher, credential, facts, evaluateFn, View = DurableEvidenceView, cfg = {}, validateEvidence = undefined, sealGate = null, effectGate = null, exclusion = null }) {
    this.effectGate = effectGate; this.exclusion = exclusion // D3.9-R A1: the MANDATORY effect gate (bound to `exclusion`); absent = the tick is blocked and every dispatch refused
    Object.assign(this, { e: engine, verifier, publisherIssuer, ingress, publisher, credential, facts, evaluateFn, View, validateEvidence, cfg: { ...DELIVERY_DEFAULTS, ...cfg } })
    this.sealGate = sealGate // D3.9 F-1: when set, a RESTORED ledger without a verifying reader-signed seal makes NOTHING progress (restore/restore-seal.mjs)
    this.busy = false; this.started = false
  }
  get L() { return this.e.ledger }
  get policy() { return this.e.policy }
  ctx() { return { ledger: this.L, policy: this.policy, facts: this.evalFacts(), View: this.View, ...(this.evaluateFn ? { evaluateFn: this.evaluateFn } : {}) } }

  // ------------------------------------------------------------------ trusted facts and observations
  async observe(op, params, expect = {}) {
    let r; try { r = await this.verifier.handle(op, params) } catch { r = { ok: false, code: 'VERIFIER.UNAVAILABLE' } }
    if (!r?.ok) return { ok: false, code: r?.code ?? 'VERIFIER.UNAVAILABLE', reset_at: r?.more?.[1] ?? null }
    const v = verifyRemoteObservation(r.envelope, { policy: this.policy, now: this.L.now(), expect })
    return v.ok ? { ok: true, observation: v.observation, envelope: r.envelope } : { ok: false, code: v.problems[0] } // the envelope is returned so a transition of a sealed row can journal its authenticated basis (closeout C4)
  }
  evalFacts() {
    const self = this
    return { ...this.facts,
      async targetTip() { const o = await self.observe('observe_main', {}, { subject: 'ref:main' }); return o.ok ? { ok: true, sha: o.observation.details.sha } : { ok: false, code: o.code } },
      async delivery(t) { const d = self.L.delivery(t.task_id); const checks = self.obsCache?.get(t.task_id)?.details?.ci?.checks ?? []; const runs = checks.map((c) => c.run_id).filter(Number.isInteger)
        // D3.7 / proposal P8 (R-41): the CURRENT attempt of every owned run, from the authenticated observation — sent only to an evaluator whose contract declares the P8 bindings
        const attempts = {}; for (const c of checks) if (Number.isInteger(c.run_id) && Number.isInteger(c.attempt)) attempts[String(c.run_id)] = Math.max(attempts[String(c.run_id)] ?? 0, c.attempt)
        return d ? { repository: t.repository, task_branch: d.branch, owned_pr_number: d.pr_number, owned_run_ids: [...new Set(runs)], ...(self.policy.contract.delivery_bindings === 2 ? { owned_run_attempts: attempts } : {}) } : undefined } }
  }
  async observeDelivery(taskId) {
    const o = await this.observe('observe_delivery', { task_id: taskId }, { task_id: taskId, subject: `delivery:${taskId}` })
    if (o.ok) (this.obsCache ??= new Map()).set(taskId, o.observation)
    return o
  }
  /** `keep` (D3.9 R-50): a `meta` key under which the reader-signed document bundle is written IN THE SAME TRANSACTION as the evidence acceptance, so a crash never leaves accepted evidence without its document. */
  async accept(issuer, op, params, { keep = null } = {}) {
    let r; try { r = await issuer.handle(op, params) } catch { r = { ok: false, code: 'ISSUER.UNAVAILABLE' } }
    if (!r?.ok) return { ok: false, code: r?.code ?? 'ISSUER.UNAVAILABLE', more: r?.more, reset_at: r?.more?.[1] ?? null }
    const a = this.L.tx(() => {
      const x = acceptEvidence(this.L, r.envelope, { policy: this.policy, ...(this.validateEvidence ? { validate: this.validateEvidence } : {}) }) // D3.7: a labelled proposal configuration verifies with ITS verifier
      if (x.ok && keep && r.document && r.document_signature && r.document_digest) this.L.setMeta(keep, JSON.stringify({ evidence_id: x.evidence_id, issued: { document: r.document, document_signature: r.document_signature, document_digest: r.document_digest } }))
      return x
    })
    if (!a.ok) return { ok: false, code: a.problems[0] }
    // an issuer may return the SAME unexpired envelope; if the ledger already invalidated it, it is not usable and is never revived — say so instead of looping on "ok"
    const row = this.L.db.prepare('SELECT invalidated_at, consumed_at FROM evidence WHERE evidence_id=?').get(a.evidence_id)
    if (a.duplicate && row?.invalidated_at !== null) return { ok: false, code: 'EVIDENCE.REISSUE_OF_INVALIDATED' }
    return { ok: true, evidence_id: a.evidence_id, issued: r }
  }
  /** Usable, satisfying evidence of `type` for the CURRENT candidate AND the CURRENT delivery base (after a base update, evidence bound to the old base is not current). */
  have(taskId, type) {
    const head = this.L.getTask(taskId).head_sha; const base = this.L.currentBase(taskId)
    return satisfyingEvidence(this.L, taskId, this.policy, type).filter((r) => (r.candidate_sha === null || r.candidate_sha === head) && (r.envelope.payload.base_sha === undefined || r.envelope.payload.base_sha === base))[0] ?? null
  }

  // ------------------------------------------------------------------ exact effect parameters vs the CURRENT trusted delivery facts
  validator(action) {
    return async (p, t) => {
      const d = this.L.delivery(t.task_id)
      if (!p || p.repository !== t.repository || !d || p.branch !== d.branch || p.branch !== branchFor(t.task_id)) return { ok: false, code: 'DELIVERY.TARGET_NOT_TASK_OWNED' }
      if (t.cancelled) return { ok: false, code: 'TASK.CANCELLED' }
      if (action === 'open_draft_pull_request' && p.draft !== true) return { ok: false, code: 'DELIVERY.PR_TARGET_INVALID' } // drafts only, as at the broker (doc 85)
      if (action === 'publish_candidate_branch') {
        if (p.sha !== t.head_sha) return { ok: false, code: 'DELIVERY.HEAD_NOT_CANDIDATE' }
        const o = await this.observeDelivery(t.task_id); if (!o.ok) return { ok: false, code: o.code }
        if ((o.observation.details.ref ?? null) !== (p.expected_old ?? null)) return { ok: false, code: 'DELIVERY.REMOTE_REF_MOVED' } // reconcile a branch discrepancy BEFORE any mutation
        if (p.expected_old && !this.ownShas(t.task_id).includes(p.expected_old)) return { ok: false, code: 'DELIVERY.FOREIGN_HEAD' }
      }
      if (action === 'open_draft_pull_request' && (p.head !== d.branch || p.base !== 'main' || p.head_sha !== t.head_sha || d.pr_number !== null || p.author !== PUBLISHER_AUTHOR)) return { ok: false, code: 'DELIVERY.PR_TARGET_INVALID' }
      if (['update_pull_request_metadata', 'mark_pull_request_ready'].includes(action) && (p.number !== d.pr_number || d.pr_number === null)) return { ok: false, code: 'DELIVERY.PR_NOT_OWNED' }
      if (action === 'mark_pull_request_ready' && p.head_sha !== t.head_sha) return { ok: false, code: 'DELIVERY.HEAD_NOT_CANDIDATE' } // R-31: marking ready names the exact candidate head it intends (the contract's delivery_target requires it)
      if (['rerun_ci_jobs', 'dispatch_staging_candidate'].includes(action)) { const f = await this.observeDelivery(t.task_id); if (!f.ok) return { ok: false, code: f.code } } // review M3: remote-state preconditions from a FRESH read, at creation and again right before dispatch
      if (action === 'rerun_ci_jobs') { const o = this.obsCache?.get(t.task_id); const ours = o?.details?.ci?.checks?.some((c) => c.run_id === p.run_id && c.attempt === p.attempt); if (!ours || p.head_sha !== t.head_sha) return { ok: false, code: 'DELIVERY.RUN_NOT_OWNED' } }
      // R-25: a V3 staging dispatch ALWAYS names the exact full candidate head it intends (the workflow refuses a different PR head before any staging work)
      if (action === 'dispatch_staging_candidate' && (typeof p.head_sha !== 'string' || !/^[0-9a-f]{40}$/.test(p.head_sha))) return { ok: false, code: 'DELIVERY.STAGING_HEAD_REQUIRED' }
      if (action === 'dispatch_staging_candidate') { const o = this.obsCache?.get(t.task_id); if (p.pr_number !== d.pr_number || p.head_sha !== t.head_sha || o?.details?.staging_busy !== false) return { ok: false, code: 'DELIVERY.STAGING_DISPATCH_UNSAFE' } } // never displace anyone's pending run
      return { ok: true }
    }
  }
  evaluatorParams(action, p) {
    if (!this.policy.contract.actions[action]?.checks?.includes('delivery_target')) return undefined // the authoritative evaluator has no such parameter (proposal P7)
    const x = { repository: p.repository, branch: p.branch }
    for (const k of ['base', 'pr_number', 'run_id', 'attempt', 'head_sha']) if (p[k] !== undefined) x[k] = p[k]
    if (action === 'open_draft_pull_request') x.base = p.base
    if (['update_pull_request_metadata', 'mark_pull_request_ready'].includes(action)) x.pr_number = p.number
    if (action === 'publish_candidate_branch') x.head_sha = p.sha
    return { delivery: x }
  }
  /** Every sha this task itself published (a PR branch may only ever be moved forward from one of these). */
  ownShas(taskId) { return this.L.db.prepare("SELECT params_json FROM action_intents WHERE task_id=? AND action='publish_candidate_branch' AND status IN ('succeeded','reconciled_succeeded')").all(taskId).map((r) => JSON.parse(r.params_json).sha) }

  // ------------------------------------------------------------------ the durable effect protocol
  async effect(taskId, action, key, params) {
    const L = this.L
    const prior = L.db.prepare('SELECT * FROM action_intents WHERE idempotency_key=?').get(key)
    if (prior) return this.resume(prior, params)
    const a = await authorizeIntent(this.ctx(), { taskId, action, idempotencyKey: key, params, evaluatorParams: this.evaluatorParams(action, params), validateParams: this.validator(action) })
    if (!a.ok) return { status: 'refused', code: a.code, decision: a.decision }
    return this.dispatch(a.intent, 'dispatch')
  }
  async resume(i, params) {
    for (let k = 0; i.superseded_by && k < 20; k += 1) i = getIntent(this.L, i.superseded_by) // review M2: always resume the LIVE head of a supersession chain
    params = JSON.parse(i.params_json ?? 'null') ?? params
    if (['succeeded', 'reconciled_succeeded'].includes(i.status)) return { status: 'succeeded', intent_id: i.intent_id }
    if (i.status === 'uncertain') return this.reconcile(i)
    if (i.status === 'dispatched') return { status: 'in_flight', intent_id: i.intent_id } // only after a crash; markDispatchedAsUncertain turns it uncertain at start
    if (i.status === 'intended') return this.dispatch(i, 'dispatch')
    // failed / reconciled_absent: PROVEN absent. Retry under re-validated authorization; if it no longer holds (expired), a NEW intent with fresh evidence supersedes it.
    const n = Number(this.L.meta(`effect_attempts:${i.intent_id}`) ?? 0)
    if (n >= this.cfg.maxEffectAttempts) return { status: 'exhausted', intent_id: i.intent_id, code: 'DELIVERY.EFFECT_ATTEMPTS_EXHAUSTED' }
    this.L.setMeta(`effect_attempts:${i.intent_id}`, n + 1)
    const r = await this.dispatch(i, 'retry')
    if (r.status !== 'refused' || r.unbuildable || i.superseded_by) return r // an unbuildable request is not an expired authorization: a superseding intent would carry the same arguments
    const key = `${i.idempotency_key}#s${n + 1}`
    const a = await authorizeIntent(this.ctx(), { taskId: i.task_id, action: i.action, idempotencyKey: key, params, evaluatorParams: this.evaluatorParams(i.action, params), validateParams: this.validator(i.action), supersedes: i.intent_id })
    return a.ok ? this.dispatch(a.intent, 'dispatch') : { status: 'refused', code: a.code, decision: a.decision }
  }
  /** D3.9-R A1 (SEC-01): the mandatory gate plus the legacy extra boundary guard (`sealGate.guard`, when present) — before reauthorization, after it, and at the transport. */
  admitEffect(action) { const a = admitEffect(this.effectGate, action); if (!a.ok) return a; const g = this.sealGate?.guard?.() ?? { ok: true }; return g.ok ? a : { ok: false, code: g.code } }
  async dispatch(i, mode) {
    const L = this.L; const params = JSON.parse(i.params_json)
    { const e = await ensureEffectGate(this.effectGate); const g = e.ok ? this.admitEffect(i.action) : e; if (!g.ok) return { status: 'refused', code: g.code, intent_id: i.intent_id } } // the full gate (seal re-verified with the reader) BEFORE anything is marked dispatched
    const build = () => buildEffectArgs(() => apiArgs(i.action, params, () => (i.action === 'publish_candidate_branch' ? collectPushApproval((type) => this.have(i.task_id, type)?.envelope) : collectApproval(L, 'mark_ready', i.task_id, packageOf(L, i.task_id, params.head_sha)))))
    // review M-2: a request that cannot be built is refused BEFORE reauthorization, so the intent keeps its status; in a retry the attempt still counts, so the budget holds. An ineligible task keeps its ordinary eligibility refusal; only an ELIGIBLE one is `unbuildable` (counted by the caller).
    { const b = build(); if (!b.ok) { const v = await this.validator(i.action)?.(params, L.getTask(i.task_id)); return v && !v.ok ? { status: 'refused', code: v.code, intent_id: i.intent_id } : { status: 'refused', code: b.code, unbuildable: true, intent_id: i.intent_id } } }
    const r = await reauthorize(this.ctx(), i.intent_id, { mode, validateParams: this.validator(i.action), evaluatorParams: this.evaluatorParams(i.action, params) })
    if (!r.ok) return { status: 'refused', code: r.code, decision: r.decision, intent_id: i.intent_id }
    { const g = this.admitEffect(i.action); if (!g.ok) { revertUnsentDispatch(L, i.intent_id, g.code); return { status: 'refused', code: g.code, intent_id: i.intent_id } } } // after the ASYNCHRONOUS reauthorization
    // the arguments (with the signed approval a broker verifies itself, doc 84 §5) are built and bounded BEFORE the linearization point: an unbuildable or oversized request is a PROVEN non-dispatch
    const built = build(); if (!built.ok) { revertUnsentDispatch(L, i.intent_id, built.code); return { status: 'refused', code: built.code, unbuildable: true, intent_id: i.intent_id } }
    let out; let invoked = false
    try {
      const w = await withDeadline(L, { opId: `effect:${i.intent_id}:${L.now()}`, taskId: i.task_id, kind: `effect:${i.action}`, ms: this.cfg.networkDeadlineMs }, (signal) => {
        const g = this.admitEffect(i.action); if (!g.ok) throw refuseBeforeTransport(g.code) // the ADMISSION LINEARIZATION POINT: no await between this check and the call
        invoked = true // D3.9-R2 (N-5): from here on the transport MAY have run — nothing thrown after this line is ever "not sent"
        return this.publisher.call(API[i.action], built.args, { signal, credential: this.credential, ...(g.generation ? { generation: g.generation } : {}) })
      })
      // security review OPT-2 + F2: success needs the ACTION-SPECIFIC positive confirmation of the exact remote object (an empty or unrelated object is NOT proof); anything else is uncertain and is reconciled from authenticated reads
      out = w.timedOut ? { ok: false, code: 'WATCHDOG.NETWORK_TIMEOUT' } : confirmResponse(i.action, params, w.value)
      if (w.timedOut && i.action === 'dispatch_staging_candidate') markStagingUnresolved(L, i.task_id) // review O3: hold shared staging as UNRESOLVED until proof
    } catch (e) {
      if (e?.code === 'SIM_CRASH') throw e
      if (!invoked && isPreTransportRefusal(e)) { if (e instanceof EffectRefused) { revertUnsentDispatch(L, i.intent_id, e.code); return { status: 'refused', code: e.code, intent_id: i.intent_id } } } // D3.9-R2 (N-5): origin, not class
      out = { ok: false, code: codeOf(e), reset_at: e?.reset_at ?? null }
    }
    const rec = recordOutcome(L, i.intent_id, { success: out.ok, outcome: out.ok ? { simulated: true } : { code: out.code } })
    if (!out.ok && out.reset_at) schedulePoll(L, i.task_id, 'delivery', { baseMs: this.cfg.pollBaseMs, maxMs: this.cfg.pollMaxMs, at: out.reset_at, code: 'GITHUB.RATE_LIMITED' })
    return { status: rec.status ?? 'uncertain', intent_id: i.intent_id, code: out.code ?? null }
  }
  async reconcile(i) {
    let subject; try { subject = effectSubject(i.action, JSON.parse(i.params_json)) } catch { return { status: 'uncertain', intent_id: i.intent_id, code: 'OBSERVATION.SUBJECT_UNDERIVABLE' } }
    const o = await this.observe('observe_intent', { intent_id: i.intent_id }, { intent_id: i.intent_id, task_id: i.task_id, repository: this.L.getTask(i.task_id).repository, ...(subject ? { subject } : {}), params_digest: i.params_digest, candidate_sha: i.candidate_sha })
    if (!o.ok) return { status: 'uncertain', intent_id: i.intent_id, code: o.code, reset_at: o.reset_at }
    const r = reconcileIntent(this.L, i.intent_id, { observation: o.observation, policy: this.policy })
    if (r.ok) return { status: getIntent(this.L, i.intent_id).status === 'reconciled_succeeded' ? 'succeeded' : 'absent', intent_id: i.intent_id }
    return { status: r.code === 'INTENT.RECONCILIATION_CONFLICT' ? 'conflict' : 'uncertain', intent_id: i.intent_id, code: r.code }
  }
  /** Restart duty: anything dispatched without an outcome is uncertain (never assumed failed, never blindly retried). */
  start() {
    if (this.started) return
    this.started = true; markDispatchedAsUncertain(this.L)
    // operations of the PREVIOUS (dead) controller process can no longer land through it: their rows end here, so the absence rule (settle window + spaced reads) can decide again.
    // Without this a crash would make an uncertain effect permanently unreconcilable as absent (liveness). Single-controller lock assumed (D3.4 OS lock).
    this.L.db.prepare("UPDATE operation_deadlines SET state='process_ended', settled_at=? WHERE state IN ('running','unresolved') AND op_id LIKE 'effect:%'").run(this.L.now())
  }

  // ------------------------------------------------------------------ the loop
  async tick() {
    if (this.busy) return { progressed: false, busy: true }
    this.busy = true
    try { this.start(); const e = await ensureEffectGate(this.effectGate); if (!e.ok) return { progressed: false, steps: [], blocked: e.code }; const g = this.sealGate ? await this.sealGate.ensure() : { ok: true }; if (!g.ok) return { progressed: false, steps: [], blocked: g.code }; this.obsCache = new Map(); return await this.#tick() } finally { this.busy = false }
  }
  async #tick() {
    const L = this.L; const out = []
    // reconciliation is READ-ONLY and runs for every task, cancelled ones included: an uncertain effect must be settled before anything else may happen to that task
    for (const i of L.db.prepare("SELECT * FROM action_intents WHERE status='uncertain' AND params_json IS NOT NULL ORDER BY created_at").all()) {
      if (!pollDue(L, i.task_id, `reconcile:${i.intent_id}`)) continue
      const r = await this.reconcile(i)
      if (r.status === 'uncertain') { schedulePoll(L, i.task_id, `reconcile:${i.intent_id}`, { baseMs: 30_000, maxMs: 10 * 60_000, code: r.code, at: r.reset_at }); this.retainUnresolved(i, r.code) }
      else if (r.status === 'conflict') this.ownerBlock(i.task_id, `DELIVERY_REMOTE_CONFLICT:${i.action}`)
      out.push({ task_id: i.task_id, action: `reconcile:${r.status}` })
    }
    for (const t of L.db.prepare(`SELECT task_id FROM tasks WHERE cancelled=0 AND handoff_ready=1 AND state IN (${DELIVERY_STATES.map(() => '?').join(',')}) ORDER BY priority, created_at, task_id`).all(...DELIVERY_STATES)) {
      if (!pollDue(L, t.task_id, 'delivery') || !suspensionAllowsRun(this.e, t.task_id)) continue // a cooled-down suspension ends here (the engine never visits a task in delivery)
      if (L.db.prepare("SELECT 1 FROM action_intents WHERE task_id=? AND status IN ('uncertain','dispatched')").get(t.task_id)) continue // never act around an unresolved effect
      let r
      try { r = await this.step(t.task_id) } catch (e) { if (e?.code === 'SIM_CRASH') throw e; r = { progressed: false, error: codeOf(e) }; schedulePoll(L, t.task_id, 'delivery', { baseMs: this.cfg.pollBaseMs, maxMs: this.cfg.pollMaxMs, code: r.error }) }
      out.push({ task_id: t.task_id, ...r })
    }
    // cancelled tasks: no new effect, ever; their shared-staging hold is released only once observation proves nothing of theirs is queued or running
    // review M1: an owner that can no longer use staging (cancelled, technically suspended, blocked) releases it once observation proves nothing of its own is queued or running
    for (const o of [stagingOwner(L)].filter(Boolean)) { const t = L.getTask(o.task_id); if (t?.cancelled || L.getSuspension(o.task_id) || t?.state === 'blocked' || t?.handoff_ready !== 1 || !DELIVERY_STATES.includes(t?.state)) await this.maybeReleaseStaging(o.task_id, t?.cancelled ? 'TASK_CANCELLED' : L.getSuspension(o.task_id) ? 'TASK_SUSPENDED' : t?.state === 'blocked' ? 'TASK_BLOCKED' : 'TASK_LEFT_DELIVERY') }
    return { progressed: out.some((x) => x.progressed), steps: out, next_wakeup: this.nextWakeup() }
  }
  nextWakeup() { return nextPoll(this.L) }
  /** F2: safe absence could not be established for a long time. The effect is RETAINED as an unresolved SERVER-SIDE effect — explicit, durable, announced once — and stays blocking: never retried, never assumed absent, staging held. */
  retainUnresolved(i, code) {
    const L = this.L; const since = i.dispatched_at ?? i.updated_at; if (L.now() - since < this.cfg.unresolvedEffectAfterMs || L.meta(`unresolved_effect:${i.intent_id}`)) return
    L.setMeta(`unresolved_effect:${i.intent_id}`, JSON.stringify({ at: L.now(), action: i.action, last_code: String(code ?? '').slice(0, 60), since }))
    L.recordRecovery(i.task_id, 'effect_unresolved_retained', { intent_id: i.intent_id, action: i.action, code })
    enqueueOutbox(L, { taskId: i.task_id, kind: 'delivery_status', dedupeKey: `delivery:${i.task_id}:effect_unresolved:${i.intent_id}`, payload: { task_id: i.task_id, milestone: 'effect_unresolved', intent_id: i.intent_id, action: i.action, simulated: true, retained: true, retry: 'NEVER until safe absence or presence is proven' } })
  }
  wait(taskId, code, { at = null } = {}) { if (code === 'ISSUER.SUCCESSOR_BUDGET_EXHAUSTED') return this.suspend(taskId, code, [code]); schedulePoll(this.L, taskId, 'delivery', { baseMs: this.cfg.pollBaseMs, maxMs: this.cfg.pollMaxMs, code, at }); return { progressed: false, waiting: code } }

  async step(taskId) {
    const L = this.L; const t = L.getTask(taskId)
    // D3.7 hand-over: from its first merge intent that is not PROVEN absent, the task belongs to the merge controller (release/merge-controller.mjs); delivery never acts around it
    // (an `intended` merge was never dispatched — no remote effect exists — so delivery may still withdraw / restore around it; the merge controller re-validates before any dispatch)
    if (L.db.prepare("SELECT 1 FROM action_intents WHERE task_id=? AND action='merge_pull_request' AND status IN ('dispatched','uncertain','succeeded','reconciled_succeeded')").get(taskId)) return this.wait(taskId, 'MERGE_IN_PROGRESS')
    if (!dependencyCurrent(L, taskId)) return this.wait(taskId, 'DEPENDENCY_NOT_CURRENT') // the dependency sweep withdraws the handoff; the engine then rebuilds or fails closed
    invalidateStaleMilestones(L, taskId)
    // the LOCAL approvals (tests, reviews) can expire during a long CI or staging wait: hand the task back so the engine re-attests the SAME candidate (bounded by the issuers' 24 h rule;
    // beyond it: proposal P6v2 re-verification, or the authoritative fail-closed suspension). Delivery never proceeds on an approval that is not current.
    if (['test_results', 'independent_review', ...riskRequiredEvidence(t)].some((x) => !this.have(taskId, x))) { withdrawHandoff(L, taskId, 'APPROVALS_NOT_CURRENT'); return P('approvals_reattestation') }
    const o = await this.observeDelivery(taskId)
    if (!o.ok) return this.wait(taskId, o.code, { at: o.reset_at })
    const d = o.observation.details
    // a head on OUR branch that we never pushed (e.g. another automation pushed onto it) is reconciled before ANY mutation: never adopted, never overwritten
    if (d.ref && d.ref !== t.head_sha && !this.ownShas(taskId).includes(d.ref)) return this.ownerBlock(taskId, 'DELIVERY_FOREIGN_HEAD')
    // D3.7: a MERGED PR is not a foreign PR. Merge-eligible: the merge controller verifies it through a receipt. Any earlier state: a candidate V3 had not verified was merged — owner.
    if (d.pr?.merged === true) return t.state === 'merge_eligible' ? this.wait(taskId, 'PR_MERGED_RECEIPT_PENDING') : this.ownerBlock(taskId, 'PR_MERGED_BEFORE_MERGE_ELIGIBILITY')
    if (d.pr && !d.owned_pr) return this.ownerBlock(taskId, 'DELIVERY_PR_NOT_OWNED')
    if (t.state === 'publishing') return this.publishing(t, d)
    if (d.ref !== t.head_sha || (d.pr && d.pr.head_sha !== t.head_sha)) return this.wait(taskId, 'REMOTE_HEAD_NOT_YET_VISIBLE') // eventual consistency: the push is ours (checked above); wait
    // F1: a result the approvals rest on may have been SUPERSEDED by a newer applicable run of the same SHA (pending, failed, cancelled, or just a different run): withdraw what rested on it NOW
    if (d.main && d.main !== L.currentBase(taskId) && ['staging_verification', 'merge_eligible'].includes(t.state)) return this.baseUpdate(t, d, 'MAIN_ADVANCED') // STRICT main ruleset: a newer main needs a new, re-verified candidate
    if (this.withdrawIfSuperseded(t, d)) return P('eligibility_withdrawn')
    if (t.state === 'ci_running') return this.ciRunning(t, d)
    if (t.state === 'staging_verification') return this.staging(t, d)
    if (t.state === 'merge_eligible') return this.mergeEligible(t, d)
    return NONE
  }
  /** F1: withdraw everything that rested on a result a newer applicable run superseded. @returns {object|null} */
  withdrawIfSuperseded(t, d) {
    if (!['staging_verification', 'merge_eligible'].includes(t.state)) return null
    const sup = supersededResult(this.L, t.task_id, d); if (!sup) return null
    const w = withdrawEligibility(this.L, t.task_id, sup); return { ...sup, moved: w.moved }
  }
  /** The LIVE answer to "may this task's delivery results be relied on right now?" (what D3.7 must ask before any merge decision): re-observe, withdraw what a newer run superseded, answer from the ledger. Never merges. */
  async currentEligibility(taskId) {
    const t = this.L.getTask(taskId); if (!t) return { eligible: false, problems: ['TASK.UNKNOWN'] }
    if (this.busy) return { eligible: false, problems: ['CONTROLLER_BUSY'] } // a tick is mutating delivery state: never answer from a half-applied view
    if (['staging_verification', 'merge_eligible'].includes(t.state)) {
      this.obsCache ??= new Map(); const o = await this.observeDelivery(taskId)
      if (!o.ok) return { eligible: false, problems: [`OBSERVATION_UNAVAILABLE:${o.code}`] } // cannot see the remote: never eligible
      const d = o.observation.details; this.withdrawIfSuperseded(t, d)
      const remote = []
      if (d.ref !== t.head_sha || d.pr?.head_sha !== t.head_sha) remote.push('REMOTE_HEAD_NOT_CANDIDATE')
      if (d.pr?.merged === true) remote.push('PR_ALREADY_MERGED') // D3.7: never authorize a second merge; the merge controller records the existing one from a receipt
      if (!d.owned_pr) remote.push('PR_NOT_OWNED'); else if (d.pr.draft) remote.push('PR_DRAFT')
      if (d.main !== this.L.currentBase(taskId)) remote.push('MAIN_ADVANCED') // strict main ruleset; a MISSING main is not eligible either
      const r = deliveryEligibility(this.L, this.policy, taskId); const observed = { candidate_sha: t.head_sha, pr_head_sha: d.pr?.head_sha ?? null, main: d.main ?? null, observed_at: o.observation.observed_at } // D3.7 pins its merge to THESE (the merge API's sha=)
      return { eligible: r.eligible && !remote.length, problems: [...remote, ...r.problems], observed }
    }
    return deliveryEligibility(this.L, this.policy, taskId)
  }

  // ------------------------------------------------------------------ publishing
  async publishing(t, d) {
    const L = this.L; const id = t.task_id
    reach(L, id, 'built'); reach(L, id, 'locally_verified')
    const dl = ensureDelivery(L, id)
    const s = acquireStaging(L, id); if (!s.ok) return this.wait(id, s.code) // a push triggers CI -> staging: V3 serializes its own use of the shared environment
    if (!this.have(id, 'task_authority')) { const a = await this.accept(this.ingress, 'issue_task_authority', { task_id: id }); if (!a.ok) return this.wait(id, a.code) }
    if (d.ref !== t.head_sha) {
      const r = await this.effect(id, 'publish_candidate_branch', `publish:${id}:${t.head_sha}`, { repository: t.repository, branch: dl.branch, sha: t.head_sha, expected_old: d.ref ?? null })
      if (r.status === 'refused' && (r.decision?.reason_codes ?? []).includes('MIGRATION.BASE_NOT_CURRENT')) return this.baseUpdate(t, d, 'NEW_MIGRATION_ON_STALE_BASE')
      return this.afterEffect(id, 'publish', r)
    }
    if (!this.have(id, 'publication_receipt')) { const a = await this.accept(this.publisherIssuer, 'issue_publication_receipt', { task_id: id }); if (!a.ok) return this.wait(id, a.code) }
    if (!d.pr) {
      const r = await this.effect(id, 'open_draft_pull_request', `pr:${id}`, { repository: t.repository, branch: dl.branch, head: dl.branch, base: 'main', head_sha: t.head_sha, draft: true,
        title: `[V3 SIMULATED] ${String(t.requirements?.title ?? t.requirements?.text ?? id).replace(/[\u0000-\u001f]/g, ' ').slice(0, 100)}`, body_digest: this.prBodyDigest(t), author: PUBLISHER_AUTHOR })
      return this.afterEffect(id, 'pull_request', r)
    }
    const pr = recordPr(L, id, d.pr.number); if (!pr.ok) return this.ownerBlock(id, `DELIVERY_PR_RECORD:${pr.code}`)
    if (d.pr.head_sha !== t.head_sha) return this.wait(id, 'PR_HEAD_NOT_YET_VISIBLE')
    const receipt = this.have(id, 'publication_receipt')
    const x = L.tx(() => { const r = L.transition(id, 'ci_running'); if (r.ok) reach(L, id, 'published', { evidenceRef: receipt?.evidence_id }); return r })
    if (!x.ok) return this.wait(id, x.problems[0])
    this.status(id, 'published', { pr_number: d.pr.number })
    return P('published')
  }
  prBodyDigest(t) { return t.requirements_digest }
  afterEffect(taskId, what, r) {
    if (['succeeded', 'absent', 'in_flight', 'uncertain'].includes(r.status)) return { ...this.wait(taskId, `${what}:${r.status}`), progressed: r.status === 'succeeded', action: `${what}:${r.status}` }
    if (r.status === 'conflict') return this.ownerBlock(taskId, `DELIVERY_REMOTE_CONFLICT:${what}`)
    // an action the ACTIVE policy does not activate (or does not know) can never succeed by retrying: ONE terminal, explained suspension — not a retry loop, not an owner prompt per task
    const inactive = (r.decision?.reason_codes ?? []).filter((c) => /^ACTIVATION\.NOT_ACTIVE:|^ACTION\.UNKNOWN$/.test(c))
    if (inactive.length) return this.suspend(taskId, 'DELIVERY_NOT_ACTIVATED', inactive, { terminal: true, howToResume: 'V3 delivery actions are INACTIVE by policy. Nothing is wrong with this task: its candidate is locally verified and handed off. Real delivery needs the protected proposals (P7) and the owner activation ceremony (G-* gates, D3.9); until then the existing human PR process applies.' })
    if (r.status === 'refused' && r.code === 'ACTIVATION.NOT_ACTIVE') return this.wait(taskId, r.code) // doc 94 §7 test 5: the activation record ended during this tick; proven not sent, so nothing is charged
    const f = recordFailure(this.L, { taskId, stage: `delivery:${what}`, fingerprint: `${what}:${r.code}`.slice(0, 120), rng: this.e.rng })
    if (f.exhausted || r.status === 'exhausted') return this.suspend(taskId, `DELIVERY_${what.toUpperCase()}_REFUSED`, [r.code ?? 'unknown', ...((r.decision?.reason_codes ?? []).slice(0, 5))])
    return this.wait(taskId, r.code ?? r.status, { at: f.next_eligible_at })
  }

  // ------------------------------------------------------------------ CI
  async ciRunning(t, d) {
    const L = this.L; const id = t.task_id; const ci = d.ci
    if (!ci) return this.wait(id, 'CI_STATE_UNAVAILABLE')
    if (ci.overall === 'success') {
      const a = await this.accept(this.verifier, 'issue_ci_gate', { task_id: id }); if (!a.ok) return this.wait(id, a.code)
      this.clearHolds(t)
      const x = L.tx(() => { const r = L.transition(id, 'staging_verification'); if (r.ok) { reach(L, id, 'ci_verified', { evidenceRef: a.evidence_id }); recordBasis(L, id, 'ci', d) } return r }); if (!x.ok) return this.wait(id, x.problems[0])
      this.status(id, 'ci_verified', {}); return P('ci_verified')
    }
    if (ci.overall === 'pending') return this.pendingGuard(t, 'ci')
    if (ci.overall === 'missing') {
      const since = L.db.prepare("SELECT reached_at FROM delivery_milestones WHERE task_id=? AND milestone='published' AND candidate_sha=? AND invalidated_at IS NULL").get(id, t.head_sha)?.reached_at ?? L.now()
      return L.now() - since < this.cfg.ciMissingGraceMs ? this.wait(id, 'CI_NOT_STARTED') : this.suspend(id, 'CI_RESULT_MISSING', ['CI.REQUIRED_CHECK_MISSING'])
    }
    // failed / cancelled: deterministic diagnosis first (in the verifier: the controller never sees a raw log)
    const fd = await this.observe('ci_failure_details', { task_id: id }, { task_id: id, subject: `ci_failure:${id}` }); if (!fd.ok) return this.wait(id, fd.code, { at: fd.reset_at })
    const results = fd.observation.details.results ?? []; if (!results.length) return this.suspend(id, 'CI_RESULT_UNUSABLE', ['CI.NO_DIAGNOSABLE_FAILED_CHECK']) // an ambiguous / malformed verdict is a technical condition, never a code-fix request
    for (const r of results) recordDiagnosis(L, { taskId: id, candidateSha: t.head_sha, source: 'ci', runId: r.run_id, attempt: r.attempt, job: r.job, d: r })
    if (results.some((r) => r.classification === 'protected_control_plane')) return this.suspend(id, 'PROTECTED_CONTROL_PLANE_FAILURE', results.filter((r) => r.classification === 'protected_control_plane').map((r) => `CI.PROTECTED:${r.fingerprint}`), { terminal: true, howToResume: 'A protected control-plane guard failed on this candidate. That is never a routine CI repair: prepare a protected proposal through the owner-controlled procedure (doc 39).' })
    if (results.length && results.every((r) => r.classification === 'transient')) return this.rerunCi(t, results)
    return this.toRemediation(id, 'CI_FAILED', remediationText('ci', results.filter((r) => r.classification !== 'transient')), `ci:${results.map((r) => r.fingerprint).sort().join('+')}`.slice(0, 120))
  }
  async rerunCi(t, results) {
    const L = this.L; const id = t.task_id; const key = `ci_reruns:${id}:${t.head_sha}`; const n = Number(L.meta(key) ?? 0)
    if (n >= this.cfg.maxCiRerunsPerCandidate) return this.suspend(id, 'CI_TRANSIENT_FAILURE_REPEATED', results.map((r) => `CI.TRANSIENT:${r.fingerprint}`)) // infrastructure, not code: a cooled-down technical suspension, never remediation
    const r0 = results[0]
    const a = await this.accept(this.verifier, 'issue_ci_failure_diagnosis', { task_id: id, run_id: r0.run_id, attempt: r0.attempt }); if (!a.ok) return this.wait(id, a.code)
    const dl = L.delivery(id)
    const r = await this.effect(id, 'rerun_ci_jobs', `rerun:${id}:${r0.run_id}:${r0.attempt}`, { repository: t.repository, branch: dl.branch, run_id: r0.run_id, attempt: r0.attempt, head_sha: t.head_sha })
    if (r.status === 'succeeded') L.setMeta(key, n + 1)
    return this.afterEffect(id, 'ci_rerun', r)
  }

  // ------------------------------------------------------------------ staging
  async staging(t, d) {
    const L = this.L; const id = t.task_id; const g = d.staging
    const s = acquireStaging(L, id); if (!s.ok) return this.wait(id, s.code)
    // F1: staging is only meaningful on top of the LATEST CI result; the authoritative lifecycle cannot step back to ci_running, so it HOLDS here until CI is current again (P6v3 steps back instead)
    if (d.ci?.overall !== 'success') return this.holdForCurrent(t, d, 'ci_not_current')
    if (!this.have(id, 'ci_gate') || resultBasis(L, id, 'ci') === null) { const a = await this.accept(this.verifier, 'issue_ci_gate', { task_id: id }); if (!a.ok) return this.wait(id, a.code); reach(L, id, 'ci_verified', { evidenceRef: a.evidence_id }); recordBasis(L, id, 'ci', d) }
    if (g?.state === 'success') {
      const a = await this.accept(this.verifier, 'issue_staging_gate', { task_id: id }); if (!a.ok) return this.wait(id, a.code)
      reach(L, id, 'staging_verified', { evidenceRef: a.evidence_id }); recordBasis(L, id, 'staging', d); this.clearHolds(t)
      return this.toMergeEligible(t, d)
    }
    if (g?.state === 'pending') return this.pendingGuard(t, 'staging')
    const runs = (d.staging_runs ?? []).filter((r) => r.head_sha === t.head_sha && !r.ineligible)
    if (g?.state === 'failed') { // deterministic diagnosis in the verifier (the controller never sees a raw staging log)
      const fd = await this.observe('staging_failure_details', { task_id: id }, { task_id: id, subject: `staging_failure:${id}` }); if (!fd.ok) return this.wait(id, fd.code, { at: fd.reset_at })
      const r = fd.observation.details.result
      recordDiagnosis(L, { taskId: id, candidateSha: t.head_sha, source: 'staging', runId: r.run_id, attempt: r.attempt, job: r.job, d: r })
      if (r.classification === 'transient') return this.redispatchStaging(t, d, 'STAGING_TRANSIENT')
      if (r.classification === 'protected_control_plane') return this.suspend(id, 'PROTECTED_CONTROL_PLANE_FAILURE', [`STAGING.PROTECTED:${r.fingerprint}`], { terminal: true, howToResume: 'A protected staging safeguard refused this candidate: a protected proposal, never a routine repair (doc 39).' })
      return this.toRemediation(id, 'STAGING_FAILED', remediationText('staging', [r]), `staging:${r.fingerprint}`)
    }
    // missing: our automatic staging run was displaced by a newer pending run, or never started
    const ciAt = L.db.prepare("SELECT reached_at FROM delivery_milestones WHERE task_id=? AND milestone='ci_verified' AND candidate_sha=? AND invalidated_at IS NULL").get(id, t.head_sha)?.reached_at ?? L.now()
    if (runs.some((r) => ['pending', 'in_progress'].includes(r.status))) return this.wait(id, 'STAGING_QUEUED')
    if (!runs.some((r) => r.displaced) && L.now() - ciAt < this.cfg.stagingMissingGraceMs) return this.wait(id, 'STAGING_NOT_STARTED')
    return this.redispatchStaging(t, d, 'STAGING_DISPLACED_OR_MISSING')
  }
  async redispatchStaging(t, d, why) {
    const L = this.L; const id = t.task_id; const key = `staging_dispatch:${id}:${t.head_sha}`; const n = Number(L.meta(key) ?? 0)
    if (d.staging_busy) return this.wait(id, `STAGING_BUSY:${why}`) // the shared group is in use (perhaps by another PR): never queue behind it, never displace a pending run
    if (n >= this.cfg.maxStagingRedispatchPerCandidate) return this.suspend(id, 'STAGING_REDISPATCH_EXHAUSTED', [why])
    const a = await this.accept(this.verifier, 'issue_staging_admission', { task_id: id }); if (!a.ok) return this.wait(id, a.code)
    const dl = L.delivery(id)
    const r = await this.effect(id, 'dispatch_staging_candidate', `${key}:${n + 1}`, { repository: t.repository, branch: dl.branch, pr_number: dl.pr_number, head_sha: t.head_sha })
    if (['succeeded', 'uncertain', 'in_flight'].includes(r.status)) L.setMeta(key, n + 1)
    return this.afterEffect(id, 'staging_dispatch', r)
  }
  /** The evaluator allows verify_delivery_eligibility for exactly this candidate and policy FIRST; then the verifier issues the package from its own re-reads. */
  async issuePackage(t) {
    const id = t.task_id; const ev = await this.evaluateOnly(id, 'verify_delivery_eligibility')
    if (!ev.ok) return { ok: false, refused: { status: 'refused', code: ev.code, decision: ev.decision } }
    const a = await this.accept(this.verifier, 'issue_delivery_verification', { task_id: id }); if (!a.ok) return { ok: false, wait: a }
    return { ok: true, a }
  }
  async toMergeEligible(t, d) {
    const L = this.L; const id = t.task_id
    const p = await this.issuePackage(t); if (!p.ok) return p.refused ? this.afterEffect(id, 'delivery_verification', p.refused) : this.wait(id, p.wait.code)
    const a = p.a
    const x = L.tx(() => { const r = L.transition(id, 'merge_eligible'); if (r.ok) { if (!reach(L, id, 'merge_eligible', { evidenceRef: a.evidence_id }).ok) throw new Error('MILESTONE.NOT_REACHABLE'); this.holdPackage(t, a); recordBasisFromPackage(L, id, a.issued.package); clearWithdrawal(L, id) } return r })
    if (!x.ok) return this.wait(id, x.problems[0])
    await this.maybeReleaseStaging(id, 'STAGING_VERIFIED')
    await this.ensureReady(t) // review O5: marked ready AFTER the eligibility transition; re-ensured on every merge_eligible step
    this.status(id, 'merge_eligible', { pr_number: L.delivery(id).pr_number, package_digest: a.issued.package_digest, merge: 'NOT PERFORMED (D3.6 has no merge authority)' })
    return P('merge_eligible')
  }
  holdPackage(t, a) { this.L.db.prepare("UPDATE evidence SET invalidated_at=? WHERE task_id=? AND evidence_type='delivery_verification' AND evidence_id<>? AND invalidated_at IS NULL").run(this.L.now(), t.task_id, a.evidence_id); this.L.setMeta(`delivery_package:${t.task_id}:${t.head_sha}`, JSON.stringify({ package: a.issued.package, package_digest: a.issued.package_digest, signature: a.issued.package_signature })) }
  async ensureReady(t) { const L = this.L; const dl = L.delivery(t.task_id); return this.effect(t.task_id, 'mark_pull_request_ready', `ready:${t.task_id}:${t.head_sha}`, { repository: t.repository, branch: dl.branch, number: dl.pr_number, head_sha: t.head_sha }) }
  /** An action with no remote effect (it authorizes ISSUING a delivery verification): the evaluator alone, nothing consumed (`verify_delivery_eligibility` requires no single-use evidence). */
  async evaluateOnly(taskId, action) {
    const tf = await trustedFacts(this.L, taskId, ACTION_IDENTITY[action], this.evalFacts()); if (!tf.ok) return tf
    const pool = usableEvidence(this.L, taskId, this.policy).slice(0, 64)
    const decision = (this.evaluateFn ?? authoritativeEvaluate)({ policy: this.policy, request: { action, task_id: taskId }, trusted: tf.trusted, evidence: pool.map((r) => r.envelope), now: this.L.now(), ledger: new this.View(this.L, `evaluate:${taskId}`) })
    if (decision.decision === 'allow' && decision.consumes.length) return { ok: false, code: 'AUTHORITY.UNEXPECTED_CONSUMPTION', decision } // nothing may be consumed without a durable intent
    return decision.decision === 'allow' ? { ok: true, decision } : { ok: false, code: 'AUTHORITY.DENIED', decision }
  }

  // ------------------------------------------------------------------ merge_eligible: monitored, never merged
  async mergeEligible(t, d) {
    const L = this.L; const id = t.task_id
    // F1: after a withdrawal (authoritative lifecycle: the task stays here with NO valid evidence) or an expiry, re-verify the LATEST green results into a FRESH package
    if (withdrawalOf(L, id) || deliveryEligibility(L, this.policy, id).problems.some((p) => /^(EVIDENCE_NOT_CURRENT|PACKAGE_|MILESTONE_NOT_CURRENT|RESULT_BASIS_MISSING)/.test(p))) return this.restore(t, d)
    // review L-5: only with a CURRENT package — marking ready carries it as its approval, so a stale one is renewed above instead of using up the retry budget
    const pr = d.pr; if (pr?.draft) { const r = await this.ensureReady(t); if (r && r.status !== 'succeeded') return this.afterEffect(id, 'mark_ready', r) }
    return this.wait(id, 'MERGE_ELIGIBLE_AWAITING_D37', { at: L.now() + this.cfg.mergeEligibleRecheckMs })
  }
  /** Latest results not green: wait, BOUNDED (past 2 x ciMissingGraceMs a technical suspension, which also releases an unused shared-staging hold) — never an endless wait. */
  holdForCurrent(t, d, kind) {
    const L = this.L; const id = t.task_id; const key = `eligibility_hold_since:${id}:${t.head_sha}:${kind}`; const since = Number(L.meta(key) ?? 0) || (L.setMeta(key, String(L.now())), L.now())
    if (L.now() - since > this.cfg.ciMissingGraceMs * 2) return this.suspend(id, kind === 'ci_not_current' ? 'CI_NOT_CURRENT_UNRECOVERED' : 'MERGE_ELIGIBILITY_NOT_RECOVERED', [`CI:${d.ci?.overall ?? 'unavailable'}`, `STAGING:${d.staging?.state ?? 'unavailable'}`], { howToResume: 'A newer CI or staging run of this exact candidate superseded its results and has not recovered. The authoritative lifecycle cannot step the task back (proposal P6v3 adds the edges); fix or re-run the failing workflow, then resume.' })
    return this.wait(id, `${kind.toUpperCase()}:CI_${String(d.ci?.overall ?? 'unavailable').toUpperCase()}:STAGING_${String(d.staging?.state ?? 'unavailable').toUpperCase()}`)
  }
  clearHolds(t) { this.L.db.prepare('DELETE FROM meta WHERE key LIKE ? OR key LIKE ? OR key LIKE ?').run(`eligibility_hold_since:${t.task_id}:${t.head_sha}:%`, `pending_since:ci:${t.task_id}:${t.head_sha}`, `pending_since:staging:${t.task_id}:${t.head_sha}`) }
  pendingGuard(t, kind) { const key = `pending_since:${kind}:${t.task_id}:${t.head_sha}`; const since = Number(this.L.meta(key) ?? 0) || (this.L.setMeta(key, String(this.L.now())), this.L.now()); return this.L.now() - since > this.cfg.pendingMaxMs ? this.suspend(t.task_id, `${kind.toUpperCase()}_PENDING_TOO_LONG`, [kind]) : this.wait(t.task_id, `${kind.toUpperCase()}_PENDING`) }

  /** Re-verify into a fresh package without moving the lifecycle (authoritative configuration). Never from a result that is not the LATEST green one. */
  async restore(t, d) {
    const L = this.L; const id = t.task_id
    if (d.ci?.overall !== 'success' || d.staging?.state !== 'success') {
      return this.holdForCurrent(t, d, 'eligibility_withdrawn')
    }
    if (!this.have(id, 'task_authority')) { const a = await this.accept(this.ingress, 'issue_task_authority', { task_id: id }); if (!a.ok) return this.wait(id, a.code) } // long waits outlive the 6 h / 24 h artifacts: renewed from the issuers' own reads, never extended
    if (!this.have(id, 'publication_receipt')) { const a = await this.accept(this.publisherIssuer, 'issue_publication_receipt', { task_id: id }); if (!a.ok) return this.wait(id, a.code) }
    if (!this.have(id, 'ci_gate') || resultBasis(L, id, 'ci') === null) { const a = await this.accept(this.verifier, 'issue_ci_gate', { task_id: id }); if (!a.ok) return this.wait(id, a.code); reach(L, id, 'ci_verified', { evidenceRef: a.evidence_id }); recordBasis(L, id, 'ci', d) }
    if (!this.have(id, 'staging_gate') || resultBasis(L, id, 'staging') === null) { const a = await this.accept(this.verifier, 'issue_staging_gate', { task_id: id }); if (!a.ok) return this.wait(id, a.code); reach(L, id, 'staging_verified', { evidenceRef: a.evidence_id }); recordBasis(L, id, 'staging', d) }
    const p = await this.issuePackage(t); if (!p.ok) return p.refused ? this.afterEffect(id, 'delivery_verification', p.refused) : this.wait(id, p.wait.code)
    L.tx(() => { if (!reach(L, id, 'merge_eligible', { evidenceRef: p.a.evidence_id }).ok) throw new Error('MILESTONE.NOT_REACHABLE'); this.holdPackage(t, p.a); recordBasisFromPackage(L, id, p.a.issued.package); clearWithdrawal(L, id); this.clearHolds(t) })
    this.status(id, 'merge_eligibility_restored', { package_digest: p.a.issued.package_digest, merge: 'NOT PERFORMED (D3.6 has no merge authority)' })
    return P('merge_eligibility_restored')
  }

  // ------------------------------------------------------------------ base advancement (D3.6-F)
  async baseUpdate(t, d, why) {
    const L = this.L; const id = t.task_id; const now = L.now()
    const hist = JSON.parse(L.meta(`base_updates:${id}`) ?? '[]').filter((x) => now - x < 24 * 3600_000)
    if (hist.length >= this.cfg.baseUpdatesPerDay) return this.wait(id, 'BASE_UPDATE_BUDGET', { at: hist[0] + 24 * 3600_000 }) // bounded: main moving all day never becomes an endless update loop
    const newBase = d.main
    let m; try { m = await this.facts.mergeBase(t, newBase) } catch (e) { return this.wait(id, `BASE_UPDATE:${codeOf(e)}`) }
    L.setMeta(`base_updates:${id}`, JSON.stringify([...hist, now]))
    if (!m.ok && m.code === 'MERGE.CONFLICT') {
      const contract = this.policy.contract
      const prot = m.conflicts.filter((p) => matchesAny([...contract.protected_paths, ...contract.root_of_trust_paths, `${contract.migrations.directory}/**`], p) || !matchesAny(t.scope.allowed_paths, p))
      if (prot.length) return this.suspend(id, 'BASE_UPDATE_PROTECTED_CONFLICT', prot.slice(0, 5).map((p) => `CONFLICT:${p}`), { terminal: true, howToResume: 'The new main conflicts with this task in protected, migration or out-of-scope files. Such conflicts are never resolved automatically: review and resubmit the task on the current main.' })
      const edge = L.lc.base_conflict_rebuild
      if (!edge) return this.suspend(id, 'BASE_UPDATE_CONFLICT', m.conflicts.slice(0, 5).map((p) => `CONFLICT:${p}`), { terminal: true, howToResume: 'Main advanced and conflicts with this task. The authoritative lifecycle has no rebuild edge for it (proposal P6v2 base_conflict_rebuild): resubmit the task on the current main, or apply P6v2.' })
      // the conflict is resolved by the implementer ON THE NEW BASE (the trusted git prepares that worktree); the base generation advances with the rebuild edge, atomically
      const r = L.tx(() => { const x = L.transition(id, edge.to, { reason_code: edge.reason }); if (!x.ok) return x; advanceBase(L, id, newBase); withdrawHandoff(L, id, 'BASE_UPDATE_CONFLICT'); invalidateStaleMilestones(L, id)
        L.setMeta(`remediation:${id}`, `Main advanced to ${newBase.slice(0, 12)} and conflicts with this task in: ${m.conflicts.join(', ')}. Resolve the conflict inside the task scope on the NEW base; every approval and delivery result of the old base was withdrawn.`); return x })
      return r.ok ? P('base_conflict_rebuild') : this.wait(id, r.problems[0])
    }
    if (!m.ok) return this.wait(id, `BASE_UPDATE:${m.code}`)
    const r = L.tx(() => {
      advanceBase(L, id, newBase)
      const s = L.submitCandidate(id, { base_sha: newBase, candidate_sha: m.candidate_sha, tree_digest: m.tree_digest, patch_digest: m.patch_digest }); if (!s.ok) throw Object.assign(new Error('BASE_UPDATE_REFUSED'), { s })
      L.setMeta(`paths:${id}:${m.candidate_sha}`, JSON.stringify(m.changed_paths.slice(0, 2000)))
      const b = basisOf(L, id); if (b) promoteBasis(L, id, m.candidate_sha, b.basis) // the dependency basis is unchanged by a base update of THIS task
      withdrawHandoff(L, id, 'BASE_UPDATED'); invalidateStaleMilestones(L, id)
      L.recordRecovery(id, 'base_updated', { why, base: newBase, candidate: m.candidate_sha })
      return s
    })
    this.status(id, 'base_updated', { base: newBase, candidate: m.candidate_sha })
    return r.ok ? P('base_updated') : this.wait(id, 'BASE_UPDATE_REFUSED')
  }

  // ------------------------------------------------------------------ returning work to the implementer, technical suspension, owner blockers, status
  async toRemediation(taskId, reason, instruction, fingerprint) {
    const L = this.L
    const f = recordFailure(L, { taskId, stage: `delivery:${reason.toLowerCase()}`, fingerprint, rng: this.e.rng })
    const x = L.tx(() => { L.setMeta(`remediation:${taskId}`, instruction); const r = L.transition(taskId, 'remediation', { reason_code: reason }); if (r.ok) { withdrawHandoff(L, taskId, reason); L.recordRecovery(taskId, 'delivery_remediation', { reason, fingerprint, attempts: f.attempts }) } return r })
    if (!x.ok) return this.suspend(taskId, `DELIVERY_REMEDIATION_REFUSED:${reason}`, x.problems)
    await this.maybeReleaseStaging(taskId, reason)
    const over = budgetExceeded(this.e, taskId); if (over || f.exhausted) return this.suspend(taskId, over ?? `REPEATED_DELIVERY_FAILURE:${reason}`, [fingerprint])
    return P('remediation')
  }
  async maybeReleaseStaging(taskId, basis) {
    const o = stagingOwner(this.L); if (!o || o.task_id !== taskId) return
    const v = await this.observeDelivery(taskId); if (!v.ok) return
    const own = (v.observation.details.staging_runs ?? []).filter((r) => ['pending', 'in_progress'].includes(r.status) && !r.ineligible)
    const unresolvedIntent = this.L.db.prepare("SELECT 1 FROM action_intents WHERE task_id=? AND action='dispatch_staging_candidate' AND status IN ('intended','dispatched','uncertain')").get(taskId)
    if (stagingReleaseProblem({ db: this.L.db, taskId, reservation: o, observation: v.observation }) !== null) return // S-U1…S-U3: the idle read must name the latest (conclusive) dispatch and this reservation's current head
    if (o.state === 'unresolved' && !unresolvedIntent && own.length === 0) resolveStaging(this.L, taskId, { observedIdle: true }) // review O3: an unresolved hold becomes releasable only with proof
    // D3.9-R2 closeout (C4): on a RESTORED ledger the reader-signed idle observation this release rests on is journaled IN THE SAME TRANSACTION (the seal re-verifies it: a staging reservation is never freed without it)
    this.L.tx(() => { const x = releaseStaging(this.L, taskId, { observedIdle: own.length === 0, basis }); if (x.ok && !x.duplicate) journalTransition(this.L, { table: 'staging_reservations', pk: o.reservation_id, to: 'released', basis: { kind: 'observation', envelope: v.envelope } }) })
  }
  suspend(taskId, cause, codes = [], extra = {}) { this.clearHolds(this.L.getTask(taskId)); suspendTechnically(this.e, taskId, { cause, stage: this.L.getTask(taskId).state, codes, ...extra }); return P('technically_suspended') }
  ownerBlock(taskId, code) { this.e.applyWait(taskId, { kind: 'blocked', reason: 'OWNER_DECISION_REQUIRED', codes: [`OWNER_DECISION_REQUIRED:${code}`] }); return P('owner_blocked') }
  status(taskId, milestone, payload) { enqueueOutbox(this.L, { taskId, kind: 'delivery_status', dedupeKey: `delivery:${taskId}:${milestone}:${this.L.getTask(taskId).head_sha}${payload.package_digest ? `:${String(payload.package_digest).slice(0, 16)}` : ''}`, payload: { task_id: taskId, milestone, candidate_sha: this.L.getTask(taskId).head_sha, simulated: true, ...payload } }) }
}

function apiArgs(action, p, approval) {
  switch (action) {
    case 'publish_candidate_branch': return { branch: p.branch, sha: p.sha, expected_old: p.expected_old ?? null, approval: approval() }
    case 'open_draft_pull_request': return { head: p.head, base: p.base, draft: p.draft === true, title: p.title, body_digest: p.body_digest }
    case 'update_pull_request_metadata': return { number: p.number, title: p.title, body_digest: p.body_digest }
    case 'mark_pull_request_ready': return { number: p.number, approval: approval() }
    case 'rerun_ci_jobs': return { run_id: p.run_id, attempt: p.attempt }
    case 'dispatch_staging_candidate': return { pr_number: p.pr_number, head_sha: p.head_sha } // R-25: the workflow_dispatch `head_sha` input — never omitted for a V3 dispatch
    default: return {}
  }
}
/** Withdraw the task's LOCAL handoff (it goes back to the engine): kept as superseded history, never deleted. */
export function withdrawHandoff(L, taskId, cause) {
  const pkg = L.meta(`handoff:${taskId}`)
  L.db.prepare('UPDATE tasks SET handoff_ready=0, updated_at=? WHERE task_id=?').run(L.now(), taskId)
  if (pkg) { L.setMeta(`handoff_superseded:${taskId}:${L.now()}`, JSON.stringify({ ...JSON.parse(pkg), superseded_at: L.now(), cause })); L.db.prepare('DELETE FROM meta WHERE key=?').run(`handoff:${taskId}`) }
  L.recordRecovery(taskId, 'handoff_withdrawn', { cause })
}
