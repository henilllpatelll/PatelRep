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
import { digestOf, v } from '../../lib/canonical.mjs'
import { acceptEvidence, consumeAll } from '../../orchestrator/ledger/evidence-store.mjs'
import { enqueueOutbox } from '../../orchestrator/ledger/intents.mjs'
import { audit } from '../audit.mjs'
import { checkChallengeDoc, challengeIdOf } from './document.mjs'
import { describeAction, restoreEpoch, restoreState } from './challenge.mjs'
import { safeId } from '../redact.mjs'
import { OWNER_ENFORCEMENT_KEY } from '../../orchestrator/ledger/ledger.mjs'

class Refuse extends Error { constructor(code, more = []) { super(code); this.code = code; this.more = more } }
const ID = /^oa-[0-9a-f]{40}$/
export const ENFORCEMENT_KEY = OWNER_ENFORCEMENT_KEY
const REVOKED = (k) => `ops:owner_key_revoked:${k}`
// G-1: there is deliberately NO persisted "reconciled" marker. A marker in `meta` is writable by any handle that can write the ledger, so it could never prove that a trusted source was read. The result of a
// reconciliation lives ONLY in a private field of the initialized OwnerDecisions instance (#recon) and is bound to the exact ledger, restore epoch, source and read time it was obtained for.
const validKeyId = v.id // the SAME rule the evidence envelope applies to `signature.key_id` (1-128 chars, alphanumeric first): a key id the verifier can accept must never be unlistable
const MAX_SNAPSHOT_KEYS = 10_000

/**
 * DENY-ALL (S-M2): the durable, sticky enforcement state WITHOUT any ability to accept a decision. Installed whenever a controller starts without a usable decision verifier (missing configuration,
 * missing signer registry, initialization failure): the verifier hook refuses every owner_action_id and the database itself refuses lifecycle events / budget resets that need one. It can only be
 * left by starting with a real OwnerDecisions — it can never be switched off (the database refuses to clear the flag).
 * @returns {{enforced:boolean, mode:'deny_all', reason:string}}
 */
export function installDenyAll(ledger, reason = 'NO_OWNER_DECISIONS_CONFIGURED') {
  ledger.ownerActionVerifier = () => false
  ledger.setMeta(ENFORCEMENT_KEY, '1')
  return { enforced: ledger.meta(ENFORCEMENT_KEY) === '1', mode: 'deny_all', reason }
}

export class OwnerDecisions {
  #applying = null
  #src = null; #maxAgeMs = 3600_000
  #recon = null // PRIVATE (G-1): { ledgerId, epoch, source, at, as_of } — the one authoritative record that a trusted revocation source was read for THIS initialization. Never persisted, never settable by a caller.
  /**
   * @param {{ledger:object, engine?:object, policy:object, ownerKeyIds:string[], validate?:Function, revocationSource?:{trusted:boolean, read:Function, record?:Function}|null, revocationMaxAgeMs?:number}} o
   * `validate` = the verifier of the authority in use (TEST configurations only). `revocationSource` = an INDEPENDENTLY maintained record of revoked owner key ids (the same shape as the ledger-freshness
   * witness: `trusted`, bound to this ledger's id, with an as-of time). The controller only READS it (and may mirror a local revocation into it); who maintains it is the owner's key custody — a D3.9 obligation.
   * SIMULATED ONLY (R-D38-13): `trusted` is a SELF-ASSERTED boolean of the source object. It is NOT authenticated, live evidence that a custodian vouched for the list; real authenticated source custody
   * and completeness are D3.9 requirements. The source and the freshness bound are private to this instance (never reassignable after construction).
   */
  constructor({ ledger, engine = null, policy, ownerKeyIds = [], validate = undefined, revocationSource = null, revocationMaxAgeMs = 3600_000 }) {
    Object.assign(this, { L: ledger, engine, policy, validate, ownerKeyIds: new Set((ownerKeyIds ?? []).filter((k) => typeof k === 'string' && k)) })
    this.#src = revocationSource; this.#maxAgeMs = revocationMaxAgeMs
  }

  /** Turn authentication ON for this ledger: the in-process hook AND the sticky database-level enforcement. Idempotent; called on EVERY controller start (a ledger restored from an older backup would otherwise lack the flag). */
  install() {
    this.#recon = null // G-1: every initialization of the verification context starts UNRECONCILED; a restored ledger is trusted again only by a fresh read of the trusted source made by THIS instance
    this.L.ownerActionVerifier = (taskId, id) => this.#verifyBound(taskId, id)
    this.L.setMeta(ENFORCEMENT_KEY, '1')
    const enforced = this.L.meta(ENFORCEMENT_KEY) === '1'
    if (!enforced) { installDenyAll(this.L, 'ENFORCEMENT_FLAG_NOT_PERSISTED'); throw new Error('OWNER.ENFORCEMENT_NOT_ESTABLISHED') }
    // no usable owner key -> the controller runs in an explicit DENY-ALL state: every submission is refused (NO_OWNER_KEYS_CONFIGURED), nothing is ever accepted by default
    return { enforced, owner_keys: this.#activeKeys().length, mode: this.#activeKeys().length ? 'enforcing' : 'deny_all', reason: this.#activeKeys().length ? null : 'NO_OWNER_KEYS_CONFIGURED', revocation: this.#revocationNeeded() ? 'reconciliation_required' : 'ok' }
  }
  #activeKeys() { return [...this.ownerKeyIds].filter((k) => !this.L.meta(REVOKED(k))) }
  /**
   * Controller-side revocation of an owner key id (S-I5). Effective IMMEDIATELY and durably (it survives a restart): an envelope already signed with the key — whose lifetime is at most
   * OWNER_EVIDENCE_TTL (10 min) and never longer than its challenge (≤ 15 min) — is refused from this moment, including a replay acknowledgement. Revocation is a controller decision; the
   * signer's own key custody (emergencyDeactivate) stops NEW signatures but cannot recall an envelope that was already issued.
   */
  revokeOwnerKey(keyId, reason = 'REVOKED') {
    const id = String(keyId); const why = String(reason).replace(/[^A-Za-z0-9_.:-]/g, '_').slice(0, 40)
    // STICKY (NF-3): the database refuses to delete, update or replace a revocation row, so a second revocation is a no-op — never an overwrite — and the original record is kept
    if (!this.L.meta(REVOKED(id))) this.L.setMeta(REVOKED(id), `${this.L.now()}:${why}`)
    try { this.#src?.record?.(id, why) } catch { /* best-effort mirror into the independent source: its failure never un-revokes anything */ }
    return { revoked: true, remaining_active_keys: this.#activeKeys().length }
  }
  /**
   * TRUSTED REVOCATION RECONCILIATION (NF-3, G-1, G-3). A ledger cannot know about revocations made AFTER its backup, so a restored ledger's own list proves nothing. It may accept owner decisions again only after
   * the independently maintained revocation source has been read successfully BY THIS INITIALIZED INSTANCE: trusted, bound to THIS ledger, fresh, and a WELL-FORMED snapshot. The snapshot is validated as a whole
   * BEFORE anything is applied (G-3): one malformed or inconsistent entry rejects all of it — nothing is skipped and nothing is partially applied. Its revocations are merged INTO the sticky list (never replacing
   * anything) in ONE transaction. The success is remembered ONLY in the private #recon (bound to ledger, restore epoch, source, read time): there is no persisted marker and no caller-settable flag, so another
   * ledger handle that edits `meta` cannot make a restored ledger look reconciled. SIMULATED: `trusted` is a self-asserted boolean — not authenticated live evidence (R-D38-13, D3.9).
   * @returns {{ok:true, merged:number, as_of:number, source_assurance:'SIMULATED_SELF_ASSERTED'}|{ok:false, code:string}}
   */
  reconcileRevocations() {
    const src = this.#src; if (!src || typeof src.read !== 'function') return { ok: false, code: 'OWNER.REVOCATION_SOURCE_NOT_CONFIGURED' }
    const L = this.L; const closed = (code) => { this.#recon = null; return { ok: false, code } } // an INTEGRITY failure also drops any earlier reconciliation: the source can no longer be relied on
    let epoch0; try { epoch0 = restoreState(L).epoch } catch { return closed('OWNER.RESTORE_PROVENANCE_UNREADABLE') }
    let s; try { s = src.read() } catch { return { ok: false, code: 'OWNER.REVOCATION_SOURCE_UNREADABLE' } }
    if (!s || typeof s !== 'object' || !Array.isArray(s.revoked_key_ids) || !Number.isFinite(s.as_of)) return { ok: false, code: 'OWNER.REVOCATION_SOURCE_UNREADABLE' }
    if (src.trusted !== true || s.trusted !== true) return closed('OWNER.REVOCATION_SOURCE_UNTRUSTED')
    const ledgerId = L.meta('ledger_id'); if (typeof s.ledger_id !== 'string' || s.ledger_id !== ledgerId) return closed('OWNER.REVOCATION_SOURCE_LEDGER_MISMATCH')
    const now = L.now(); if (now - s.as_of > this.#maxAgeMs || s.as_of > now + 60_000) return { ok: false, code: 'OWNER.REVOCATION_STATE_STALE' }
    // G-3: validate EVERYTHING first. Any bad entry (not a string, empty, over-long, outside the key-id alphabet, duplicated) or an absurd size rejects the whole snapshot.
    const ids = s.revoked_key_ids
    if (ids.length > MAX_SNAPSHOT_KEYS || new Set(ids).size !== ids.length || !ids.every((k) => typeof k === 'string' && validKeyId(k))) return closed('OWNER.REVOCATION_SNAPSHOT_INVALID')
    let merged
    try {
      merged = L.tx(() => {
        if (restoreState(L).epoch !== epoch0 || L.meta('ledger_id') !== ledgerId) throw new Refuse('OWNER.RESTORE_EPOCH_CHANGED_DURING_RECONCILIATION') // the ledger was restored (or re-identified) while the source was being read
        let n = 0
        for (const k of ids) if (!L.meta(REVOKED(k))) { L.setMeta(REVOKED(k), `${now}:RECONCILED`); n += 1 }
        return n
      })
    } catch (e) { return closed(e instanceof Refuse ? e.code : 'OWNER.REVOCATION_RECONCILIATION_INTERRUPTED') } // the transaction rolled back: nothing was merged, nothing is remembered
    this.#recon = { ledgerId, epoch: epoch0, source: src, at: now, as_of: s.as_of }
    return { ok: true, merged, as_of: s.as_of, source_assurance: 'SIMULATED_SELF_ASSERTED' }
  }
  /**
   * What (if anything) keeps the owner-decision path closed on the revocation side. A RESTORED ledger (derived from the append-only restore provenance, not from a mutable marker) is closed until THIS instance has
   * reconciled it for its CURRENT restore epoch and ledger; a configured source must also have been read recently. Pure over the private #recon and the ledger's append-only provenance.
   */
  #revocationNeeded() {
    const L = this.L; let rs; try { rs = restoreState(L) } catch { return 'restored' } // unreadable provenance fails closed
    if (!rs.restored && !this.#src) return null
    const r = this.#recon; const why = rs.restored ? 'restored' : 'stale'
    if (!r || r.source !== this.#src) return why
    if (r.ledgerId !== L.meta('ledger_id') || r.epoch !== rs.epoch) return 'restored' // a different ledger identity or a NEWER restore since the read: reconcile again
    if (this.#src && L.now() - r.at > this.#maxAgeMs) return why
    return null
  }
  /** Before a decision is considered: when reconciliation is needed try it once; @returns {string|null} the refusal code, or null when the revocation state is trustworthy. */
  #revocationGate() {
    if (!this.#revocationNeeded()) return null
    if (!this.#src) return 'OWNER.REVOCATION_RECONCILIATION_REQUIRED'
    const r = this.reconcileRevocations(); return r.ok ? null : r.code
  }
  #verifyBound(taskId, id) {
    const a = this.#applying; if (!a || a.taskId !== taskId || a.id !== id) return false // only the decision being applied right now, only for its own task
    if (this.#revocationNeeded()) return false // G-1: the ledger hook is an enforcement boundary too — never true while the revocation state is untrusted
    const r = this.L.db.prepare('SELECT status, task_id FROM owner_challenges WHERE challenge_id=?').get(id)
    return r?.status === 'consumed' && r.task_id === taskId
  }

  /** @returns {{ok:true, applied:boolean, duplicate?:boolean, action:string, task_id:string}|{ok:false, code:string, more:string[]}} */
  submit(envelope, { channel = 'dashboard', actor = 'owner-channel' } = {}) {
    let res
    const gate = this.#revocationGate() // outside the transaction: a successful reconciliation merges revocations durably even if THIS decision is then refused for another reason
    try { if (gate) throw new Refuse(gate); res = this.L.tx(() => this.#inTx(envelope)) } catch (e) { res = e instanceof Refuse ? { ok: false, code: e.code, more: e.more } : { ok: false, code: 'OWNER.INTERNAL_ERROR', more: [] } /* a raw exception message never leaves this module (S-I4): the code is fixed */ }
    const p = envelope?.payload
    audit(this.L, { channel, actor, action: 'owner_decision_submit', outcome: res.ok ? 'ok' : 'denied', code: res.ok ? (res.duplicate ? 'DUPLICATE_ACK_HISTORICAL' : null) : res.code, detail: { task_id: safeId(p?.task_id), action: p?.decision?.action, challenge: safeId(p?.decision?.owner_action_id), problems: res.more } })
    return res
  }

  #inTx(env) {
    const L = this.L; const p = env?.payload
    if (!p || typeof p !== 'object' || p.evidence_type !== 'owner_decision') throw new Refuse('OWNER.NOT_AN_OWNER_DECISION')
    if (this.ownerKeyIds.size === 0) throw new Refuse('OWNER.NO_OWNER_KEYS_CONFIGURED') // no verifier -> fail closed
    if (this.#revocationNeeded()) throw new Refuse('OWNER.REVOCATION_RECONCILIATION_REQUIRED') // re-checked inside the transaction (the state may have changed since the gate)
    if (!this.ownerKeyIds.has(env.signature?.key_id)) throw new Refuse('OWNER.KEY_NOT_AN_OWNER_KEY')
    if (this.L.meta(REVOKED(env.signature.key_id))) throw new Refuse('OWNER.KEY_REVOKED')
    const id = p.decision?.owner_action_id; const action = p.decision?.action
    if (typeof id !== 'string' || !ID.test(id)) throw new Refuse('OWNER.BAD_OWNER_ACTION_ID')
    const ch = L.db.prepare('SELECT * FROM owner_challenges WHERE challenge_id=?').get(id)
    if (!ch) throw new Refuse('OWNER.UNKNOWN_CHALLENGE')
    if (ch.status === 'applied' && ch.evidence_id === p.evidence_id) {
      // HISTORICAL ACKNOWLEDGEMENT, never permission to act: "this exact envelope was authenticated and applied before". The envelope must be BYTE-FOR-BYTE (canonical digest) the one that was accepted: a forged,
      // unsigned, re-signed or altered envelope that merely reuses a known evidence_id or challenge id is refused (C-L2 / S-L1). Nothing is re-applied either way.
      const prior = L.db.prepare('SELECT envelope_json FROM evidence WHERE evidence_id=?').get(ch.evidence_id)
      let same = false; try { same = !!prior && ch.evidence_id === p.evidence_id && digestOf(JSON.parse(prior.envelope_json)) === digestOf(env) } catch { same = false }
      if (!same) throw new Refuse('OWNER.DUPLICATE_ENVELOPE_MISMATCH')
      return { ok: true, applied: false, duplicate: true, historical: true, action: ch.action, task_id: ch.task_id }
    }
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
    return this.engine.resumeSuspended(taskId, { ownerActionId: id })
  }
}
