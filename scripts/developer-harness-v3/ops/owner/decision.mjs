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
import { RevocationWitness, revocationAuthorityFingerprint, revocationContinuity, revocationRoleProblem, verifyRevocationAuthorityChain } from '../../orchestrator/restore/witness.mjs'
import { recordObservation } from '../observer.mjs'
import { RestoreSealGate, restoreHistory } from '../../orchestrator/restore/restore-seal.mjs'
import { isSignedPolicy } from '../../authority/contract.mjs'

class Refuse extends Error { constructor(code, more = []) { super(code); this.code = code; this.more = more } }
const ID = /^oa-[0-9a-f]{40}$/
export const ENFORCEMENT_KEY = OWNER_ENFORCEMENT_KEY
const REVOKED = (k) => `ops:owner_key_revoked:${k}`
// G-1: there is deliberately NO persisted "reconciled" marker. A marker in `meta` is writable by any handle that can write the ledger, so it could never prove that a trusted source was read. The result of a
// reconciliation lives ONLY in a private field of the initialized OwnerDecisions instance (#recon) and is bound to the exact ledger, restore epoch, source and read time it was obtained for.
const validKeyId = v.id // the SAME rule the evidence envelope applies to `signature.key_id` (1-128 chars, alphanumeric first): a key id the verifier can accept must never be unlistable
const MAX_SNAPSHOT_KEYS = 10_000
// D3.9: the durable, APPEND-ONLY memory of the highest owner-signed revocation head this ledger has accepted (controller_observations has no update / delete). A chain-merged revocation row is tagged ':CHAIN' so a later
// chain that DROPS one is recognised as a fork. Local (controller-authored) revocations and the legacy self-asserted source keep their own tags and are never confused with chain-authenticated ones.
const HEAD_KIND = 'controller_heartbeat' // the observation kind set is CHECK-constrained in the ledger schema; the head memory is a heartbeat under its own subject
const HEAD_SUBJECT = 'owner_revocation_head'
const CHAIN_TAG = 'CHAIN'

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
  #seal = null // D3.9-R2: the restore seal gate (never reassignable after construction)
  #chain = null // PRIVATE (D3.9, D3.9-R A3): { read, revocationKeys, witness, maxAgeMs, bad, why } — the REVOCATION-AUTHORITY chain source and its external witness. Never reassignable after construction.
  #recon = null // PRIVATE (G-1): { ledgerId, epoch, source, at, as_of } — the one authoritative record that a trusted revocation source was read for THIS initialization. Never persisted, never settable by a caller.
  /**
   * @param {{ledger:object, engine?:object, policy:object, ownerKeyIds:string[], validate?:Function, revocationSource?:{trusted:boolean, read:Function, record?:Function}|null, revocationMaxAgeMs?:number}} o
   * `validate` = the verifier of the authority in use (TEST configurations only). `revocationSource` = an INDEPENDENTLY maintained record of revoked owner key ids (the same shape as the ledger-freshness
   * witness: `trusted`, bound to this ledger's id, with an as-of time). The controller only READS it (and may mirror a local revocation into it); who maintains it is the owner's key custody — a D3.9 obligation.
   * SIMULATED ONLY (R-D38-13): `trusted` is a SELF-ASSERTED boolean of the source object. It is NOT authenticated, live evidence that a custodian vouched for the list; real authenticated source custody
   * and completeness are D3.9 requirements. The source and the freshness bound are private to this instance (never reassignable after construction).
   */
  constructor({ ledger, engine = null, policy, ownerKeyIds = [], validate = undefined, revocationSource = null, revocationMaxAgeMs = 3600_000, revocationChain = null, sealGate = null }) {
    Object.assign(this, { L: ledger, engine, policy, validate, ownerKeyIds: new Set((ownerKeyIds ?? []).filter((k) => typeof k === 'string' && k)) })
    this.#src = revocationSource; this.#maxAgeMs = revocationMaxAgeMs
    // D3.9-R2 (doc 63 §5): `sealGate` = the RestoreSealGate the effect gate uses. On a RESTORED ledger an owner decision is admitted, consumed and enforced ONLY while that gate verified the restore seal of the CURRENT
    // epoch (its synchronous guard()); without a gate a restored ledger accepts no owner decision at all (fail closed). An unrestored ledger without a gate keeps the pre-D3.9-R2 behaviour.
    this.#seal = sealGate === null || sealGate === undefined ? null : sealGate instanceof RestoreSealGate ? sealGate : 'untrusted' // a look-alike object is never a seal gate (fails closed for every decision)
    // D3.9: `revocationChain` = { read(): {entries, head}, ownerKeys: { [key_id]: { public_key } }, maxAgeMs? }. When configured it is the ONLY revocation authority consulted: the chain is verified cryptographically (owner signatures, hash chain,
    // signed head bound to THIS ledger and fresh) and the controller-asserted `revocationSource.trusted` flag is ignored. A malformed configuration fails closed (every decision refused), never open.
    // D3.9-R A3 (SEC-02 / OWN-1): `revocationChain` = { read(), revocationKeys: { [key_id]: { public_key } }, witness: RevocationWitness, maxAgeMs? }. The chain is signed by the REVOCATION AUTHORITY, never by an owner
    // decision key: a configuration whose revocation keys overlap ANY key of the policy (decision or issuer) or this instance's owner key ids, the legacy owner-keyed shape (`ownerKeys`), a missing / foreign witness or a
    // witness pinned to other keys is MISCONFIGURED and fails closed (every decision refused).
    if (revocationChain !== null && revocationChain !== undefined) {
      const rc = revocationChain; const k = rc.revocationKeys; const why = []
      if (typeof rc.read !== 'function') why.push('NO_READ')
      if (Object.hasOwn(rc, 'ownerKeys')) why.push('LEGACY_OWNER_KEYED_CHAIN')
      const role = revocationRoleProblem(k, this.#decisionKeys()); if (role) why.push(role)
      if (!(rc.witness instanceof RevocationWitness)) why.push('NO_WITNESS')
      // Gamma E-3 (AC-4, P12.1): a SIGNED policy names the revocation authority; a chain configured with any other key set is misconfigured (every decision refused)
      const pla = isSignedPolicy(policy) ? policy.contract.live_authority : undefined
      if (pla && revocationAuthorityFingerprint(k) !== revocationAuthorityFingerprint(Object.fromEntries(pla.revocation_authority.keys.map((x) => [x.key_id, { public_key: x.spki }])))) why.push('NOT_THE_POLICY_REVOCATION_AUTHORITY')
      this.#chain = Object.freeze({ read: typeof rc.read === 'function' ? rc.read : null, revocationKeys: role ? null : Object.freeze({ ...k }), authority: role ? null : revocationAuthorityFingerprint(k), witness: rc.witness instanceof RevocationWitness ? rc.witness : null,
        maxAgeMs: Number.isSafeInteger(rc.maxAgeMs) && rc.maxAgeMs > 0 ? rc.maxAgeMs : revocationMaxAgeMs, bad: why.length > 0, why: Object.freeze(why) })
    } else if (isSignedPolicy(policy) && policy.contract.live_authority) { // Gamma E-3: a signed live policy never falls back to the self-asserted revocation source
      this.#chain = Object.freeze({ read: null, revocationKeys: null, authority: null, witness: null, maxAgeMs: revocationMaxAgeMs, bad: true, why: Object.freeze(['POLICY_REQUIRES_REVOCATION_CHAIN']) })
    }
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
  /** Every key the revocation authority must NOT share (D3.9-R A3): the policy's trusted keys (decision and issuer roles) plus this instance's owner key ids. */
  #decisionKeys() { const out = {}; for (const [id, x] of Object.entries(this.policy?.trusted_keys ?? {})) out[id] = { public_key: x?.public_key }; for (const id of this.ownerKeyIds) out[id] ??= {}; return out }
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
    if (this.#chain) return this.#reconcileChain()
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
   * D3.9: read and VERIFY the owner-signed revocation chain RIGHT NOW (synchronously, so it can run inside the decision transaction and the enforcement hook). Checks, in order: the source is readable; the chain is internally consistent and
   * signed by a pinned owner key; its signed head names THIS ledger and is fresh; no revoked key signed or extended it; it never goes BACKWARDS or forks against the highest head this ledger accepted before; and every revocation previously merged
   * from a chain is still in it. Anything else fails closed with a fixed code. A source that merely says "trusted" is not a chain and is never consulted here.
   * @returns {{ok:true, revoked:string[], count:number, as_of:number, head_digest:string, head_signer:string}|{ok:false, code:string, more?:string[]}}
   */
  #readChain() {
    const c = this.#chain; const L = this.L
    if (!c || c.bad) return { ok: false, code: 'OWNER.REVOCATION_CHAIN_MISCONFIGURED', more: [...(c?.why ?? [])] }
    let list; try { list = c.read() } catch { return { ok: false, code: 'OWNER.REVOCATION_SOURCE_UNREADABLE' } }
    if (!list || typeof list !== 'object') return { ok: false, code: 'OWNER.REVOCATION_SOURCE_UNREADABLE' }
    const now = L.now(); const ledgerId = L.meta('ledger_id'); const decisionKeys = this.#decisionKeys()
    const v = verifyRevocationAuthorityChain(list, { revocationKeys: c.revocationKeys, decisionKeys, ledgerIdentity: ledgerId, now, maxAgeMs: c.maxAgeMs })
    if (!v.ok) return { ok: false, code: v.code === 'REVOCATION.WRONG_CHAIN_IDENTITY' ? 'OWNER.REVOCATION_CHAIN_WRONG_IDENTITY' : v.code === 'REVOCATION.HEAD_STALE' || v.code === 'REVOCATION.HEAD_TIME_INVALID' ? 'OWNER.REVOCATION_STATE_STALE' : 'OWNER.REVOCATION_CHAIN_INVALID', more: [v.code] }
    // D3.9-R A3 (OWN-1): the AUTHORITATIVE monotonic memory is the external witness — a restore of the ledger cannot rewind it. The chain must EXTEND the witnessed head (continuity), and the witness then advances itself.
    const w = c.witness.read(ledgerId); if (!w.ok) return { ok: false, code: 'OWNER.REVOCATION_WITNESS_UNAVAILABLE', more: [w.code] }
    if (w.authority !== c.authority) return { ok: false, code: 'OWNER.REVOCATION_CHAIN_MISCONFIGURED', more: ['WITNESS_PINS_OTHER_AUTHORITY'] }
    const cont = revocationContinuity(v, w.head); if (!cont.ok) return { ok: false, code: cont.code === 'REVOCATION.ROLLED_BACK' ? 'OWNER.REVOCATION_CHAIN_ROLLED_BACK' : 'OWNER.REVOCATION_CHAIN_CONFLICT', more: [cont.code] }
    let last = null; try { const r = L.db.prepare('SELECT payload_json FROM controller_observations WHERE kind=? AND subject=? ORDER BY obs_id DESC LIMIT 1').get(HEAD_KIND, HEAD_SUBJECT); last = r ? JSON.parse(r.payload_json) : null } catch { return { ok: false, code: 'OWNER.REVOCATION_CHAIN_MEMORY_UNREADABLE' } }
    if (last && Number.isSafeInteger(last.count)) {
      if (v.count < last.count) return { ok: false, code: 'OWNER.REVOCATION_CHAIN_ROLLED_BACK', more: [`${v.count}<${last.count}`] }
      if (v.count === last.count && v.head_digest !== last.head_digest) return { ok: false, code: 'OWNER.REVOCATION_CHAIN_CONFLICT', more: ['SAME_COUNT_DIFFERENT_HEAD'] }
    }
    const merged = L.db.prepare("SELECT key, value FROM meta WHERE key LIKE 'ops:owner_key_revoked:%'").all().filter((r) => String(r.value).endsWith(`:${CHAIN_TAG}`)).map((r) => r.key.slice('ops:owner_key_revoked:'.length))
    if (merged.some((k) => !v.revoked.includes(k))) return { ok: false, code: 'OWNER.REVOCATION_CHAIN_CONFLICT', more: ['DROPS_A_KNOWN_REVOCATION'] } // a fork that omits a revocation this ledger already took from a chain
    const adv = c.witness.advance(list, { now, maxAgeMs: c.maxAgeMs, decisionKeys }); if (!adv.ok) return { ok: false, code: 'OWNER.REVOCATION_WITNESS_UNAVAILABLE', more: [adv.code] } // the witness re-verifies the chain ITSELF and never goes down
    return v
  }
  /** D3.9 reconciliation against the OWNER-SIGNED chain (see #readChain). Same shape and same fail-closed integrity rules as the legacy path; the result is remembered only in the private #recon, bound to ledger, restore epoch, source and read time. */
  #reconcileChain() {
    const L = this.L; const closed = (code, more) => { this.#recon = null; return { ok: false, code, ...(more ? { more } : {}) } }
    let epoch0; try { epoch0 = restoreState(L).epoch } catch { return closed('OWNER.RESTORE_PROVENANCE_UNREADABLE') }
    const ledgerId = L.meta('ledger_id'); const c = this.#readChain()
    if (!c.ok) return closed(c.code, c.more) // any failure drops an earlier reconciliation: the source can no longer be relied on
    const now = L.now(); let applied
    try {
      applied = L.tx(() => {
        if (restoreState(L).epoch !== epoch0 || L.meta('ledger_id') !== ledgerId) throw new Refuse('OWNER.RESTORE_EPOCH_CHANGED_DURING_RECONCILIATION')
        let n = 0
        for (const k of c.revoked) if (!L.meta(REVOKED(k))) { L.setMeta(REVOKED(k), `${now}:${CHAIN_TAG}`); n += 1 }
        recordObservation(L, { kind: HEAD_KIND, subject: HEAD_SUBJECT, observedAt: now, freshUntil: null, minIntervalMs: 60_000, payload: { count: c.count, head_digest: c.head_digest, as_of: c.as_of, signer: c.head_signer } })
        return n
      })
    } catch (e) { return closed(e instanceof Refuse ? e.code : 'OWNER.REVOCATION_RECONCILIATION_INTERRUPTED') }
    this.#recon = { ledgerId, epoch: epoch0, source: this.#chain, at: now, as_of: c.as_of }
    return { ok: true, merged: applied, as_of: c.as_of, count: c.count, source_assurance: 'OWNER_SIGNED_CHAIN_VERIFIED_SIMULATED_CUSTODY' }
  }
  /**
   * What (if anything) keeps the owner-decision path closed on the revocation side. A RESTORED ledger (derived from the append-only restore provenance, not from a mutable marker) is closed until THIS instance has
   * reconciled it for its CURRENT restore epoch and ledger; a configured source must also have been read recently. Pure over the private #recon and the ledger's append-only provenance.
   */
  #revocationNeeded() {
    const L = this.L; let rs; try { rs = restoreState(L) } catch { return 'restored' } // unreadable provenance fails closed
    if (this.#chain) return this.#chainNeeded(rs) // D3.9: a configured owner-signed chain supersedes the self-asserted source
    if (!rs.restored && !this.#src) return null
    const r = this.#recon; const why = rs.restored ? 'restored' : 'stale'
    if (!r || r.source !== this.#src) return why
    if (r.ledgerId !== L.meta('ledger_id') || r.epoch !== rs.epoch) return 'restored' // a different ledger identity or a NEWER restore since the read: reconcile again
    if (this.#src && L.now() - r.at > this.#maxAgeMs) return why
    return null
  }
  /** D3.9: the same decision as #revocationNeeded for the owner-signed chain (the chain is always required: restored or not, a read made by THIS instance, for THIS ledger and epoch, within the freshness bound). */
  #chainNeeded(rs) {
    const L = this.L; const r = this.#recon; const why = rs.restored ? 'restored' : 'stale'
    if (!r || r.source !== this.#chain) return why
    if (r.epoch !== rs.epoch || r.ledgerId !== L.meta('ledger_id')) return 'restored'
    if (L.now() - r.at > this.#chain.maxAgeMs) return why
    return null
  }
  /** Before a decision is considered: when reconciliation is needed try it once; @returns {string|null} the refusal code, or null when the revocation state is trustworthy. */
  /** D3.9-R2 (doc 63 §5): null when the restore state permits an owner decision now, else the refusal code. Called at admission, inside the consumption transaction and by the enforcement hook. */
  #sealProblem() {
    if (this.#seal === 'untrusted') return 'OWNER.RESTORE_SEAL_GATE_UNTRUSTED'
    let restored = true; try { restored = restoreHistory(this.L).restored } catch { restored = true }
    if (this.#seal) { let g; try { g = this.#seal.guard() } catch { g = { ok: false } } return g?.ok === true ? null : 'OWNER.RESTORE_SEAL_NOT_VERIFIED' }
    return restored ? 'OWNER.RESTORE_SEAL_GATE_REQUIRED' : null
  }
  #revocationGate() {
    const s = this.#sealProblem(); if (s) return s
    if (this.#chain) { const r = this.reconcileRevocations(); return r.ok ? null : r.code } // D3.9: with a chain, EVERY submission starts from a fresh verified read (admission boundary)
    if (!this.#revocationNeeded()) return null
    if (!this.#src) return 'OWNER.REVOCATION_RECONCILIATION_REQUIRED'
    const r = this.reconcileRevocations(); return r.ok ? null : r.code
  }
  #verifyBound(taskId, id) {
    const a = this.#applying; if (!a || a.taskId !== taskId || a.id !== id) return false // only the decision being applied right now, only for its own task
    if (this.#revocationNeeded()) return false // G-1: the ledger hook is an enforcement boundary too — never true while the revocation state is untrusted
    if (this.#sealProblem()) return false // D3.9-R2 (doc 63 §5): the enforcement boundary re-checks the restore seal
    if (this.#chain) { const c = this.#readChain(); if (!c.ok || c.revoked.includes(a.keyId) || this.L.meta(REVOKED(a.keyId))) return false } // D3.9 consumption boundary: the chain is read AGAIN at the moment the effect is applied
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
    { const s = this.#sealProblem(); if (s) throw new Refuse(s) } // D3.9-R2 (doc 63 §5): the consumption boundary re-checks the restore seal inside the transaction
    if (!this.ownerKeyIds.has(env.signature?.key_id)) throw new Refuse('OWNER.KEY_NOT_AN_OWNER_KEY')
    if (this.#chain) { // D3.9: the chain is read AGAIN inside the decision transaction (a revocation published between admission and consumption refuses this decision)
      const c = this.#readChain(); if (!c.ok) throw new Refuse(c.code, c.more ?? [])
      if (c.revoked.includes(env.signature.key_id)) throw new Refuse('OWNER.KEY_REVOKED')
    }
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
    this.#applying = { taskId: ch.task_id, id: ch.challenge_id, action: ch.action, keyId: env.signature.key_id }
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
