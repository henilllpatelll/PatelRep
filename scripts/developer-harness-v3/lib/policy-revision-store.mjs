// Developer Harness V3 (Gamma Session 8, A1 — the P12r3 rollback requirement made real). A consumer of the signed policy (an issuer process, the controller) keeps the LAST ACCEPTED signed revision
// ({revision, sequence}) in its OWN account state (write-temp + fsync + rename, lib/atomic.mjs) and loads every envelope through authority/contract.mjs loadSignedPolicy WITH it as `previous`: the same statement
// again (a restart) or exactly the next one is accepted; an older revision (one that may still trust a removed or revoked key), a skipped one or a fork is refused. The stored state is advanced only by an accepted
// newer revision. No new bootstrap authority: a missing state is accepted only for the exact {revision, sequence} the OWNER's out-of-band configuration pins (the same owner-controlled config that already pins the
// trust root and the revision); a corrupt, UNREADABLE (any failure but ENOENT, or a symlink / junction at the path) or unwritable state is refused. Track 1: verification and commit are SEPARATE steps — `verifyAcceptedSignedPolicy` loads and checks the
// envelope (the bootstrap rule included) and writes NOTHING; `commitAcceptedPolicy` advances the stored state under the strict lock (lib/atomic.mjs acquireLock, nonce-checked release), re-reading it under the lock
// and never writing a lower or equal sequence; `loadAcceptedSignedPolicy` is verify then commit, for the callers that need no step in between.
import { acquireLock, atomicWriteJson, readJsonState, releaseLock } from './atomic.mjs'
import { loadSignedPolicy } from '../authority/contract.mjs'

const HEX64 = /^[0-9a-f]{64}$/
const pin = (v) => v !== null && typeof v === 'object' && HEX64.test(v.revision ?? '') && Number.isSafeInteger(v.sequence) && v.sequence >= 1
const stateShape = (v) => pin(v) && Number.isSafeInteger(v.accepted_at) && Object.keys(v).sort().join() === 'accepted_at,revision,sequence'
const holderAlive = (rec) => { if (!Number.isSafeInteger(rec?.pid)) return null; try { process.kill(rec.pid, 0); return true } catch (e) { return e?.code === 'ESRCH' ? false : null } } // unknown liveness never breaks a lock
/** What a verified result will commit: the state it was verified against. Kept outside the result so the result keeps exactly the shape loadSignedPolicy returns. */
const PLANS = new WeakMap()

/** The stored state: {ok:true, stored:{revision,sequence}|null} (null ONLY for ENOENT) | {ok:false, problems}. */
function readStored(stateFile) {
  const st = readJsonState(stateFile, stateShape, { strict: true })
  if (st.ok) return { ok: true, stored: { revision: st.value.revision, sequence: st.value.sequence } }
  if (st.code === 'STATE.ABSENT') return { ok: true, stored: null }
  return { ok: false, problems: [st.code === 'STATE.UNREADABLE' ? 'POLICY.STATE_UNREADABLE' : 'POLICY.STATE_CORRUPT'] }
}

/**
 * Verify WITHOUT writing: load and check the signed policy against the stored state (or the owner's bootstrap pin when no state exists). The returned result is exactly loadSignedPolicy's `{ok:true, policy}`; pass it
 * to `commitAcceptedPolicy` once every other check of the consumer has passed.
 * @param {object} envelope  @param {{trustRoot:object, stateFile:string, bootstrap?:{revision:string, sequence:number}|null, now?:number}} o  @returns {{ok:true, policy:object}|{ok:false, problems:string[]}}
 */
export function verifyAcceptedSignedPolicy(envelope, { trustRoot, stateFile, bootstrap = null, now = Date.now() } = {}) {
  if (typeof stateFile !== 'string' || !stateFile) return { ok: false, problems: ['POLICY.STATE_NOT_CONFIGURED'] }
  const st = readStored(stateFile); if (!st.ok) return st
  const previous = st.stored
  if (previous === null && !pin(bootstrap)) return { ok: false, problems: ['POLICY.STATE_MISSING'] }
  const r = loadSignedPolicy(envelope, { trustRoot, previous, now }); if (!r.ok) return r
  if (previous === null && (r.policy.revision !== bootstrap.revision || r.policy.signed.sequence !== bootstrap.sequence)) return { ok: false, problems: ['POLICY.BOOTSTRAP_MISMATCH'] }
  PLANS.set(r, Object.freeze({ stateFile, previous: previous === null ? null : Object.freeze({ ...previous }), now, revision: r.policy.revision, sequence: r.policy.signed.sequence })) // the statement verified, frozen: the commit never re-reads it from the result
  return r
}

/** A lock whose holder claims an acquisition older than this (or in the future, or with no readable time) cannot be a live concurrent start: the critical section takes milliseconds. */
export const LOCK_MAX_AGE_MS = 5 * 60_000
const lockFresh = (holder, now) => { const age = now - Date.parse(holder?.acquired_at); return Number.isFinite(age) && Math.abs(age) <= LOCK_MAX_AGE_MS }
/**
 * The refusal code of a failed strict lock acquisition. HELD with a FRESH holder is a live concurrent start (harmless: try again); IO_ERROR is a state directory that cannot be written; everything else the lock primitive
 * can report (HELD_UNREADABLE, TAKEOVER_BUSY, AMBIGUOUS) is a STALE or ambiguous lock that nothing breaks automatically: OPERATOR ACTION. HELD is judged by the holder's PID alone (lib/atomic.mjs), so a crashed holder whose
 * PID was REUSED by another process reads as live for ever: a HELD lock whose recorded acquisition time is missing, unreadable, in the future or older than LOCK_MAX_AGE_MS is therefore reported as STALE too, never as
 * "try again". After confirming that no issuer or controller start is running, remove `<state file>.lock` (and a leftover `<state file>.lock.takeover`) by hand — exactly as for the other strict lock holders (lib/atomic.mjs acquireLock).
 */
export const policyLockProblem = (code, holder = null, now = Date.now()) => (code === 'LOCK.HELD' ? (lockFresh(holder, now) ? 'POLICY.STATE_BUSY' : 'POLICY.STATE_LOCK_STALE') : code === 'LOCK.IO_ERROR' ? 'POLICY.STATE_UNWRITABLE' : 'POLICY.STATE_LOCK_STALE')

/**
 * Commit a VERIFIED result: under the strict lock, re-read the state. The same statement already stored (a concurrent start that verified the same revision) is a no-op success. Otherwise the state must still be exactly
 * the state the result was verified against (anything else is POLICY.STATE_MOVED: another process advanced, replaced or removed it, so the chain check no longer holds) and a sequence lower than or equal to the stored
 * one is never written. The lock is released in a `finally` that can never throw: the write has happened by then, so a failed release (EPERM / EBUSY on Windows) is a WARNING on an otherwise successful commit
 * (`release_warning: 'POLICY.STATE_LOCK_RELEASE_FAILED'`), never a refusal and never an exception; the leftover lock names a dead holder and the next start takes it over. `hook('release')` is a test-only interleaving point right before the release (never passed in production).
 * @returns {{ok:true, written:boolean, release_warning?:string}|{ok:false, problems:string[]}}
 */
export function commitAcceptedPolicy(verified, { now = null, hook = null } = {}) {
  const plan = verified !== null && typeof verified === 'object' ? PLANS.get(verified) : undefined
  if (!plan || verified.ok !== true) return { ok: false, problems: ['POLICY.NOT_VERIFIED'] }
  const lockFile = `${plan.stateFile}.lock`; let lock
  try { lock = acquireLock(lockFile, { execution_id: 'policy-state', acquired_at: new Date().toISOString() }, { isHolderAlive: holderAlive, strict: true }) } catch { return { ok: false, problems: ['POLICY.STATE_UNWRITABLE'] } } // strict: a leftover takeover mutex is never broken automatically
  if (!lock.ok) return { ok: false, problems: [policyLockProblem(lock.code, lock.holder)] }
  let result
  try { result = commitUnderLock(plan, now) } catch { result = { ok: false, problems: ['POLICY.STATE_UNWRITABLE'] } } finally {
    try { hook?.('release'); const r = releaseLock(lockFile, { execution_id: 'policy-state', nonce: lock.nonce }); if (r?.ok === false && result?.ok === true) result = { ...result, release_warning: 'POLICY.STATE_LOCK_RELEASE_FAILED' } } catch { if (result?.ok === true) result = { ...result, release_warning: 'POLICY.STATE_LOCK_RELEASE_FAILED' } }
  }
  return result
}
function commitUnderLock(plan, now) {
  const cur = readStored(plan.stateFile); if (!cur.ok) return cur
  const stored = cur.stored; const { sequence, revision } = plan
  if (stored !== null && stored.revision === revision && stored.sequence === sequence) return { ok: true, written: false } // the same statement again (a concurrent start that verified it too)
  if (stored === null ? plan.previous !== null : (plan.previous === null || stored.revision !== plan.previous.revision || stored.sequence !== plan.previous.sequence)) return { ok: false, problems: ['POLICY.STATE_MOVED'] }
  if (stored !== null && sequence <= stored.sequence) return stored.sequence === sequence && stored.revision === revision ? { ok: true, written: false } : { ok: false, problems: ['POLICY.SIGNED_ROLLBACK'] }
  try { atomicWriteJson(plan.stateFile, { revision, sequence, accepted_at: now ?? plan.now }) } catch { return { ok: false, problems: ['POLICY.STATE_UNWRITABLE'] } }
  return { ok: true, written: true }
}

/** @param {object} envelope  @param {{trustRoot:object, stateFile:string, bootstrap?:{revision:string, sequence:number}|null, now?:number}} o  @returns {{ok:true, policy:object}|{ok:false, problems:string[]}} verify, then commit. */
export function loadAcceptedSignedPolicy(envelope, o = {}) {
  const r = verifyAcceptedSignedPolicy(envelope, o); if (!r.ok) return r
  const c = commitAcceptedPolicy(r); return c.ok ? r : c
}
