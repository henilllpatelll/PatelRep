// Developer Harness V3 (D3.7) — the D3.6 durable effect protocol, driven for the merge / release / recovery roles. NOT a second protocol: the same functions and the same order as
// DeliveryController.effect/resume/dispatch/reconcile (delivery/controller.mjs), with the role's OWN adapter and credential instead of the publisher's:
//   trusted param validation -> authorizeIntent (evaluator; single-use evidence consumed atomically with the intent, only on allow) -> reauthorize (evaluator again + intent layer again,
//   SAME request digest, nothing new consumed) -> the role adapter's call under a watchdog deadline -> success only with the action-specific POSITIVE confirmation, otherwise
//   UNCERTAIN -> authenticated reconciliation (reader-signed observation of the exact subject; absence only by the rules in observation.mjs, never by time for a production dispatch).
// A proven-absent effect is retried under re-validated authorization; expired authorization is never reused (a superseding intent with fresh evidence). An uncertain effect is never retried.
import { authorizeIntent, reauthorize } from '../delivery/authorize.mjs'
import { confirmResponse, effectSubject } from '../delivery/effect-subjects.mjs'
import { withDeadline } from '../delivery/watchdog.mjs'
import { getIntent, recordOutcome, reconcileIntent, revertUnsentDispatch } from '../ledger/intents.mjs'
import { EffectRefused, admitEffect, ensureEffectGate, isPreTransportRefusal, refuseBeforeTransport } from '../effects/effect-gate.mjs'
import { RELEASE_ACTION_IDENTITY } from './release-contract.mjs'
import { buildEffectArgs } from '../delivery/approval.mjs'

const codeOf = (e) => String(e?.code ?? e?.status ?? 'ERROR').replace(/[^A-Z0-9_.:-]/gi, '').slice(0, 60)

export class ReleaseEffects {
  /**
   * @param {{L:object, ctx:Function, observe:Function, adapter:{call:Function}, credentials:object, api:object, validator:Function, evaluatorParams:Function, cfg:object}} o
   *   `credentials[action]` — the role credential (merge / production_release / production_recovery); held here ONLY, never given to a worker, a session or the environment.
   */
  constructor({ L, ctx, observe, adapter, credentials, api, validator, evaluatorParams, cfg, generation = null, guard = null, gate = null }) { Object.assign(this, { L, ctx, observe, adapter, credentials, api, validator, evaluatorParams, cfg, generation, guard, gate }) } // `gate`: () => the controller's MANDATORY effect gate (D3.9-R A1; absent = every dispatch refused) // `guard`: () => {ok} — the synchronous emergency-containment check at the dispatch boundary (D3.9) // `generation`: () => the holder's generation (D3.9 fencing at the broker boundary)
  context() { return { ...this.ctx(), actionIdentity: RELEASE_ACTION_IDENTITY } }

  async effect(taskId, action, key, params) {
    const prior = this.L.db.prepare('SELECT * FROM action_intents WHERE idempotency_key=?').get(key)
    if (prior) return this.resume(prior, params) // a duplicate request authorizes nothing new
    const a = await authorizeIntent(this.context(), { taskId, action, idempotencyKey: key, params, evaluatorParams: this.evaluatorParams(action, params), validateParams: this.validator(action) })
    if (!a.ok) return { status: 'refused', code: a.code, decision: a.decision }
    return this.dispatch(a.intent, 'dispatch')
  }
  async resume(i, params) {
    for (let k = 0; i.superseded_by && k < 20; k += 1) i = getIntent(this.L, i.superseded_by)
    params = JSON.parse(i.params_json ?? 'null') ?? params
    if (['succeeded', 'reconciled_succeeded'].includes(i.status)) return { status: 'succeeded', intent_id: i.intent_id }
    if (i.status === 'uncertain') return this.reconcile(i)
    if (i.status === 'dispatched') return { status: 'in_flight', intent_id: i.intent_id }
    if (i.status === 'intended') return this.dispatch(i, 'dispatch')
    const n = Number(this.L.meta(`effect_attempts:${i.intent_id}`) ?? 0)
    if (n >= this.cfg.maxEffectAttempts) return { status: 'exhausted', intent_id: i.intent_id, code: 'DELIVERY.EFFECT_ATTEMPTS_EXHAUSTED' }
    this.L.setMeta(`effect_attempts:${i.intent_id}`, n + 1)
    const r = await this.dispatch(i, 'retry')
    if (r.status !== 'refused' || r.unbuildable || i.superseded_by) return r // an unbuildable request is not an expired authorization: a superseding intent would carry the same arguments
    const a = await authorizeIntent(this.context(), { taskId: i.task_id, action: i.action, idempotencyKey: `${i.idempotency_key}#s${n + 1}`, params, evaluatorParams: this.evaluatorParams(i.action, params), validateParams: this.validator(i.action), supersedes: i.intent_id })
    return a.ok ? this.dispatch(a.intent, 'dispatch') : { status: 'refused', code: a.code, decision: a.decision }
  }
  /** The mandatory gate (D3.9-R A1) plus the legacy extra boundary guard (`guard`, e.g. an additional test gate) — both must pass. */
  #admit(action) {
    const a = admitEffect(this.gate?.(), action); if (!a.ok) return a
    const g = this.guard?.() ?? { ok: true }; return g.ok ? a : { ok: false, code: g.code }
  }
  async dispatch(i, mode) {
    const L = this.L; const params = JSON.parse(i.params_json); const api = this.api[i.action]
    if (!api) return { status: 'refused', code: 'RELEASE.ACTION_HAS_NO_ADAPTER', intent_id: i.intent_id }
    if (L.meta(`intent_retired:${i.intent_id}`)) return { status: 'refused', code: 'RELEASE.INTENT_RETIRED', intent_id: i.intent_id } // D3.9-R A9 (REL-1): a retired never-sent intent is never dispatched
    { const e = await ensureEffectGate(this.gate?.()); const g = e.ok ? this.#admit(i.action) : e; if (!g.ok) return { status: 'refused', code: g.code, intent_id: i.intent_id } } // the full gate BEFORE reauthorization marks anything dispatched — the intent stays `intended`, nothing is sent
    const build = () => buildEffectArgs(() => api.args(params, i))
    // review M-2: a request that cannot be built is refused BEFORE reauthorization, so the intent keeps its status; in a retry the attempt still counts, so the budget holds. An ineligible task keeps its ordinary eligibility refusal; only an ELIGIBLE one is `unbuildable` (counted by the caller).
    { const b = build(); if (!b.ok) { const v = await this.validator(i.action)?.(params, L.getTask(i.task_id)); return v && !v.ok ? { status: 'refused', code: v.code, intent_id: i.intent_id } : { status: 'refused', code: b.code, unbuildable: true, intent_id: i.intent_id } } }
    // the dispatch boundary: the evaluator AND the exact-target validator run again NOW (for a merge the validator re-reads currentEligibility(task))
    const r = await reauthorize(this.context(), i.intent_id, { mode, validateParams: this.validator(i.action), evaluatorParams: this.evaluatorParams(i.action, params) })
    if (!r.ok) return { status: 'refused', code: r.code, decision: r.decision, intent_id: i.intent_id }
    // D3.9-R A1 (SEC-01): everything awaited during reauthorization may have changed — the gate runs AGAIN, and once more at the transport itself (gatedCall). A refusal here is a PROVEN non-dispatch.
    { const g = this.#admit(i.action); if (!g.ok) { revertUnsentDispatch(L, i.intent_id, g.code); return { status: 'refused', code: g.code, intent_id: i.intent_id } } }
    // the arguments (with the signed approval a broker verifies itself, doc 84 §5) are built and bounded BEFORE the linearization point: an unbuildable or oversized request is a PROVEN non-dispatch
    const built = build(); if (!built.ok) { revertUnsentDispatch(L, i.intent_id, built.code); return { status: 'refused', code: built.code, unbuildable: true, intent_id: i.intent_id } }
    let out; let invoked = false
    try {
      const w = await withDeadline(L, { opId: `effect:${i.intent_id}:${L.now()}`, taskId: i.task_id, kind: `effect:${i.action}`, ms: this.cfg.networkDeadlineMs }, (signal) => {
        const g = this.#admit(i.action); if (!g.ok) throw refuseBeforeTransport(g.code) // the ADMISSION LINEARIZATION POINT: no await between this check and the call
        invoked = true // D3.9-R2 (N-5): from here on the transport MAY have run — nothing thrown after this line is ever "not sent"
        return this.adapter.call(api.op, built.args, { signal, credential: this.credentials[i.action], generation: this.generation?.() ?? g.generation ?? undefined })
      })
      out = w.timedOut ? { ok: false, code: 'WATCHDOG.NETWORK_TIMEOUT' } : confirmResponse(i.action, params, w.value)
    } catch (e) {
      if (e?.code === 'SIM_CRASH') throw e
      if (!invoked && isPreTransportRefusal(e)) { if (e instanceof EffectRefused) { revertUnsentDispatch(L, i.intent_id, e.code); return { status: 'refused', code: e.code, intent_id: i.intent_id } } } // D3.9-R2 (N-5): origin, not class
      out = { ok: false, code: codeOf(e), reset_at: e?.reset_at ?? null }
    }
    // every failure — including an explicit remote error — is UNCERTAIN here (a `failed` outcome needs a signed rejection-before-effect observation, ledger rule)
    const rec = recordOutcome(L, i.intent_id, { success: out.ok, outcome: out.ok ? { simulated: true } : { code: out.code } })
    return { status: rec.status ?? 'uncertain', intent_id: i.intent_id, code: out.code ?? null, reset_at: out.reset_at ?? null }
  }
  async reconcile(i) {
    let subject; try { subject = effectSubject(i.action, JSON.parse(i.params_json)) } catch { return { status: 'uncertain', intent_id: i.intent_id, code: 'OBSERVATION.SUBJECT_UNDERIVABLE' } }
    const o = await this.observe('observe_intent', { intent_id: i.intent_id }, { intent_id: i.intent_id, task_id: i.task_id, repository: this.L.getTask(i.task_id).repository, subject, params_digest: i.params_digest, candidate_sha: i.candidate_sha })
    if (!o.ok) return { status: 'uncertain', intent_id: i.intent_id, code: o.code, reset_at: o.reset_at }
    const r = reconcileIntent(this.L, i.intent_id, { observation: o.observation, policy: this.ctx().policy })
    if (r.ok) return { status: getIntent(this.L, i.intent_id).status === 'reconciled_succeeded' ? 'succeeded' : 'absent', intent_id: i.intent_id, observation: o.observation }
    return { status: r.code === 'INTENT.RECONCILIATION_CONFLICT' ? 'conflict' : 'uncertain', intent_id: i.intent_id, code: r.problems?.[0] ?? r.code, observation: o.observation }
  }
}
