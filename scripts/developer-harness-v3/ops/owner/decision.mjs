// Developer Harness V3 (D3.8) — AUTHENTICATED OWNER DECISIONS: verification and transactional application (controller side; holds NO signing key and never imports the signer).
//
// A decision is applied only when ALL of these hold, checked inside ONE immediate transaction that either commits everything or nothing:
//   * the envelope is a well-formed `owner_decision` evidence whose signature verifies (acceptEvidence → the D3.2 verifier: Ed25519 against a key pinned by the ACTIVE policy for the issuer
//     identity, freshness, repository + policy binding, task + fencing token, one nonce, one acceptance) AND whose KEY ID is one of the controller's pinned OWNER key ids (a controller-held
//     task_ingress key can never authorize an owner action; with no owner key configured everything fails closed);
//   * its owner_action_id names an OPEN, unexpired challenge of the SAME task, action, repository, policy revision, fencing token and restore epoch, whose row still digests to its id;
//   * the task's CURRENT state still matches the challenge (state revision, fencing token, blocker) and the lifecycle still allows the action (re-verified, not assumed);
//   * the evidence and the challenge are consumed exactly once, then the lifecycle event is applied through the unchanged reducer with the ledger hook / DB trigger checking the SAME challenge.
// Anything missing, ambiguous or invalid REFUSES and rolls back (the evidence is not left half-accepted). Replaying an already-applied envelope is an idempotent no-op, never a second effect.
import { digestOf } from '../../lib/canonical.mjs'
import { acceptEvidence, consumeAll } from '../../orchestrator/ledger/evidence-store.mjs'
import { enqueueOutbox } from '../../orchestrator/ledger/intents.mjs'
import { audit } from '../audit.mjs'
import { checkChallengeDoc, challengeIdOf } from './document.mjs'
import { describeAction, restoreEpoch } from './challenge.mjs'
import { safeId } from '../redact.mjs'

class Refuse extends Error { constructor(code, more = []) { super(code); this.code = code; this.more = more } }
const ID = /^oa-[0-9a-f]{40}$/
export const ENFORCEMENT_KEY = 'ops:owner_decision_enforced'

export class OwnerDecisions {
  #applying = null
  /** @param {{ledger:object, engine?:object, policy:object, ownerKeyIds:string[], validate?:Function}} o  `validate` = the verifier of the authority in use (TEST configurations only). */
  constructor({ ledger, engine = null, policy, ownerKeyIds = [], validate = undefined }) {
    Object.assign(this, { L: ledger, engine, policy, validate, ownerKeyIds: new Set((ownerKeyIds ?? []).filter((k) => typeof k === 'string' && k)) })
  }

  /** Turn authentication ON for this ledger: the in-process hook AND the sticky database-level enforcement. Idempotent; called on EVERY controller start (a ledger restored from an older backup would otherwise lack the flag). */
  install() {
    this.L.ownerActionVerifier = (taskId, id) => this.#verifyBound(taskId, id)
    this.L.setMeta(ENFORCEMENT_KEY, '1')
    return { enforced: this.L.meta(ENFORCEMENT_KEY) === '1', owner_keys: this.ownerKeyIds.size }
  }
  #verifyBound(taskId, id) {
    const a = this.#applying; if (!a || a.taskId !== taskId || a.id !== id) return false // only the decision being applied right now, only for its own task
    const r = this.L.db.prepare('SELECT status, task_id FROM owner_challenges WHERE challenge_id=?').get(id)
    return r?.status === 'consumed' && r.task_id === taskId
  }

  /** @returns {{ok:true, applied:boolean, duplicate?:boolean, action:string, task_id:string}|{ok:false, code:string, more:string[]}} */
  submit(envelope, { channel = 'dashboard', actor = 'owner-channel' } = {}) {
    let res
    try { res = this.L.tx(() => this.#inTx(envelope)) } catch (e) { res = e instanceof Refuse ? { ok: false, code: e.code, more: e.more } : { ok: false, code: 'OWNER.INTERNAL_ERROR', more: [String(e.message).slice(0, 60)] } }
    const p = envelope?.payload
    audit(this.L, { channel, actor, action: 'owner_decision_submit', outcome: res.ok ? 'ok' : 'denied', code: res.ok ? (res.duplicate ? 'DUPLICATE_NOOP' : null) : res.code, detail: { task_id: safeId(p?.task_id), action: p?.decision?.action, challenge: safeId(p?.decision?.owner_action_id), problems: res.more } })
    return res
  }

  #inTx(env) {
    const L = this.L; const p = env?.payload
    if (!p || typeof p !== 'object' || p.evidence_type !== 'owner_decision') throw new Refuse('OWNER.NOT_AN_OWNER_DECISION')
    if (this.ownerKeyIds.size === 0) throw new Refuse('OWNER.NO_OWNER_KEYS_CONFIGURED') // no verifier -> fail closed
    if (!this.ownerKeyIds.has(env.signature?.key_id)) throw new Refuse('OWNER.KEY_NOT_AN_OWNER_KEY')
    const id = p.decision?.owner_action_id; const action = p.decision?.action
    if (typeof id !== 'string' || !ID.test(id)) throw new Refuse('OWNER.BAD_OWNER_ACTION_ID')
    const ch = L.db.prepare('SELECT * FROM owner_challenges WHERE challenge_id=?').get(id)
    if (!ch) throw new Refuse('OWNER.UNKNOWN_CHALLENGE')
    if (ch.status === 'applied' && ch.evidence_id === p.evidence_id) return { ok: true, applied: false, duplicate: true, action: ch.action, task_id: ch.task_id }
    if (ch.status !== 'open') throw new Refuse(`OWNER.CHALLENGE_NOT_OPEN:${ch.status}`)
    let doc = null; try { doc = JSON.parse(ch.challenge_json) } catch { doc = null }
    if (!doc || checkChallengeDoc(doc).length || challengeIdOf(doc) !== ch.challenge_id || digestOf(doc) !== ch.challenge_digest) throw new Refuse('OWNER.CHALLENGE_TAMPERED')
    const now = L.now(); const problems = []
    if (p.task_id !== ch.task_id) problems.push('OWNER.WRONG_TASK')
    if (action !== ch.action) problems.push('OWNER.WRONG_ACTION')
    if (p.repository !== ch.repository) problems.push('OWNER.WRONG_REPOSITORY')
    if (p.policy_revision !== ch.policy_revision || ch.policy_revision !== this.policy.revision) problems.push('OWNER.WRONG_POLICY_REVISION')
    if (p.fencing_token !== ch.fencing_token) problems.push('OWNER.WRONG_FENCING_TOKEN')
    if (ch.restore_epoch !== restoreEpoch(L)) problems.push('OWNER.CHALLENGE_PREDATES_RESTORE')
    if (now >= ch.expires_at) problems.push('OWNER.CHALLENGE_EXPIRED')
    if (!(Date.parse(p.issued_at) >= ch.issued_at - 1000) || !(Date.parse(p.expires_at) <= ch.expires_at + 1000)) problems.push('OWNER.EVIDENCE_OUTSIDE_CHALLENGE_WINDOW')
    if (problems.length) throw new Refuse(problems[0], problems)
    const acc = acceptEvidence(L, env, { policy: this.policy, ...(this.validate ? { validate: this.validate } : {}) })
    if (!acc.ok) throw new Refuse('OWNER.EVIDENCE_REJECTED', acc.problems)
    // current state, re-verified now: a decision about a state that has since changed is void
    const t = L.getTask(ch.task_id); const d = describeAction(L, t, ch.action)
    if (!d.ok) throw new Refuse('OWNER.STATE_NO_LONGER_ALLOWS', d.problems)
    if (t.state_revision !== ch.state_revision || t.fencing_token !== ch.fencing_token || d.blocker_ref !== ch.blocker_ref) throw new Refuse('OWNER.STALE_STATE')
    const c = consumeAll(L, [p.evidence_id], `owner_decision:${ch.challenge_id}`); if (!c.ok) throw new Refuse('OWNER.EVIDENCE_NOT_CONSUMABLE', [c.code])
    if (L.db.prepare("UPDATE owner_challenges SET status='consumed', evidence_id=?, consumed_at=? WHERE challenge_id=? AND status='open'").run(p.evidence_id, now, ch.challenge_id).changes !== 1) throw new Refuse('OWNER.CONCURRENT_CONSUMPTION')
    this.#applying = { taskId: ch.task_id, id: ch.challenge_id, action: ch.action }
    let r; try { r = this.#apply(ch.action, ch.task_id, ch.challenge_id) } finally { this.#applying = null }
    if (!r?.ok) throw new Refuse('OWNER.APPLY_REFUSED', r?.problems ?? ['UNKNOWN'])
    L.db.prepare("UPDATE owner_challenges SET status='applied', applied_at=? WHERE challenge_id=? AND status='consumed'").run(now, ch.challenge_id)
    enqueueOutbox(L, { taskId: ch.task_id, kind: 'owner_decision', dedupeKey: `owner-decision:${ch.challenge_id}`, payload: { task_id: ch.task_id, action: ch.action, result: 'applied', simulated: true } })
    return { ok: true, applied: true, action: ch.action, task_id: ch.task_id }
  }

  #apply(action, taskId, id) {
    if (action === 'cancel') return this.L.cancel(taskId, { ownerActionId: id })
    if (!this.engine) throw new Refuse('OWNER.NO_ENGINE') // unblock / resume go through the engine's own paths, never around them
    if (action === 'unblock') return this.engine.ownerResolve(taskId, id)
    return this.engine.resumeSuspended(taskId)
  }
}
