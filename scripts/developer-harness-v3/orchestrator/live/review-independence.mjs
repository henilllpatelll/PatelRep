// Developer Harness V3 (V3 activation, Track C) — INDEPENDENT REVIEW-SESSION EXECUTION at the adapter boundary. The issuer already computes independence from the ledger (ISSUER.CONTEXT_NOT_INDEPENDENT,
// ISSUER.REVIEW_CONTEXT_REUSED, ISSUER.READONLY_NOT_VERIFIED); this is the matching check where the live session is STARTED, so a review unit that is not independent never produces a submission at all:
//   * a review stage (independent_review, security_review) runs ONLY through the review_execution port (its own credential role); an implementing stage never does;
//   * the review unit must be read-only, and the supervisor must report it read-only;
//   * the first unit of a review lease must report a FRESH session whose context id was never used by any other session of the task (implementing, planning or another review); later units of the same lease must
//     keep that one context (a context switch mid-review is refused);
//   * an implementing session may never report the context id of a review session of the same task.
// Pure state per assembly (rebuilt from nothing after a restart: the ledger's own checks remain the authority; this guard only adds a refusal earlier).
export const REVIEW_STAGES = Object.freeze(['independent_review', 'security_review'])
export const isReviewStage = (stage) => REVIEW_STAGES.includes(stage)

export class ReviewIndependence {
  #contexts = new Map() // task_id -> Map(context_id -> {kind:'review'|'work', execution_id})
  #leaseContext = new Map() // execution_id -> context_id
  /** @returns {{ok:true}|{ok:false, code:string}} the request-side rule */
  checkRequest({ stage, readonly }) {
    if (isReviewStage(stage) && readonly !== true) return { ok: false, code: 'REVIEW.NOT_READONLY' }
    if (!isReviewStage(stage) && readonly === true && stage !== 'planning') return { ok: false, code: 'REVIEW.READONLY_OUTSIDE_REVIEW' }
    return { ok: true }
  }
  /** @returns {{ok:true}|{ok:false, code:string}} the response-side rule; records the context only when accepted */
  checkResponse({ taskId, stage, executionId, session }) {
    if (session.execution_id !== executionId) return { ok: false, code: 'REVIEW.SESSION_NOT_THIS_LEASE' }
    const ctx = this.#contexts.get(taskId) ?? new Map(); const known = this.#leaseContext.get(executionId)
    const review = isReviewStage(stage)
    if (review && session.readonly !== true) return { ok: false, code: 'REVIEW.SESSION_NOT_READONLY' }
    if (known !== undefined) { if (session.context_id !== known) return { ok: false, code: 'REVIEW.CONTEXT_SWITCHED' }; return { ok: true } }
    // first unit of this lease
    if (review && session.fresh !== true) return { ok: false, code: 'REVIEW.SESSION_NOT_FRESH' }
    const prior = ctx.get(session.context_id)
    if (prior && prior.execution_id !== executionId) return { ok: false, code: review ? 'REVIEW.CONTEXT_NOT_INDEPENDENT' : prior.kind === 'review' ? 'REVIEW.WORK_SESSION_IN_REVIEW_CONTEXT' : 'REVIEW.CONTEXT_REUSED_ACROSS_LEASES' }
    ctx.set(session.context_id, { kind: review ? 'review' : 'work', execution_id: executionId }); this.#contexts.set(taskId, ctx); this.#leaseContext.set(executionId, session.context_id)
    return { ok: true }
  }
}
