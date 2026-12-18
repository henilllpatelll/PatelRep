// Developer Harness V3 (D3.6) — AUTHENTICATED remote observations (the reconciliation boundary demanded by doc 18 §8 / gate G-INTENT-EVALUATOR).
//
// A remote observation says "at observed_at, the remote showed state S for subject X (of effect E)". It is accepted ONLY when it is SIGNED by a key the ACTIVE policy pins for the
// `delivery_verifier` identity (the trusted reader; it reads the remote with its own read access, outside the controller), under a signing domain that differs from evidence
// (an observation can never be replayed as evidence or vice versa), and only while it is fresh. A caller-supplied object with `authoritative: true` is NOT an observation: the
// ledger's reconcileIntent accepts only objects returned by verifyRemoteObservation (a module-private brand). This module VERIFIES; it has no signing code.
//
// What an observation can NOT do: prove absence by itself. One `absent` read may be stale (eventual consistency, a listing lag). absenceProven() requires several DISTINCT reads,
// all made after the dispatch plus a settle window and spread apart, with no `present` ever seen. Until then an uncertain intent stays uncertain and nothing may be retried.
import { createPublicKey, verify } from 'node:crypto'
import { canonicalize, checkShape, digestOf, isPlainObject, v } from '../../lib/canonical.mjs'

export const OBSERVATION_SCHEMA = 'patelrep.developer-harness-v3.remote-observation'
export const OBSERVATION_DOMAIN = 'patelrep-developer-harness-v3-remote-observation\n'
export const READER_IDENTITY = 'delivery_verifier'
export const OBSERVATION_DEFAULTS = Object.freeze({ maxAgeMs: 10 * 60_000, skewMs: 60_000 })
/** The rule an `absent` conclusion must satisfy (persisted reads in remote_observations). */
export const ABSENCE_RULE = Object.freeze({ minReads: 2, settleMs: 60_000, gapMs: 30_000 })

/** Actions the remote does NOT protect against a late duplicate (no compare-and-swap, not idempotent): a delayed server-side effect landing after a retry would duplicate it, so absence needs a much longer settle window. */
export const ABSENCE_RULE_NO_CAS = Object.freeze({ minReads: 2, settleMs: 10 * 60_000, gapMs: 30_000 })
export const NO_CAS_ACTIONS = Object.freeze(['update_pull_request_metadata', 'rerun_ci_jobs', 'dispatch_staging_candidate']) // GitHub's re-run API has no attempt precondition: the simulator's attempt check is NOT a guarantee a live remote gives
/**
 * D3.7: effects whose provider offers NO conclusive non-execution signal and NO idempotency guarantee (a production workflow_dispatch: no request key, no body, a duplicate run would
 * redeploy production). For these, absence is NEVER concluded from time and reads alone: an uncertain intent stays uncertain until a `present` read (the run, found by its request id)
 * or a `conflict`; an effect that cannot be settled is RETAINED (unresolved_effect) and nothing is re-dispatched. A merge is NOT listed: the PR merge API pins the head (`sha`) and a PR
 * merges at most once, so the D3.6 absence rule (settle window after the end of OUR request, spaced reads) is safe for it.
 */
export const NO_TIME_ABSENCE_ACTIONS = Object.freeze(['production_release', 'production_recovery'])
/** D3.9 R-49: the rule for the ONE way a production dispatch's absence can be proven — the WORKFLOW refuses a request after its `valid_until` (proposal P10, the reader verified the pinned definition). */
export const FENCE_RULE = Object.freeze({ graceMs: 5 * 60_000, minReads: 2, gapMs: 60_000 })
const STATES = ['present', 'absent', 'conflict', 'rejected']
const SUBJECT = (x) => typeof x === 'string' && /^[a-z_]{2,40}:[A-Za-z0-9._:/#@+-]{1,200}$/.test(x)
const detailOk = (d) => { try { return isPlainObject(d) && Buffer.byteLength(canonicalize(d)) <= 32768 } catch { return false } }
const PAYLOAD_SPEC = {
  required: { observation_id: v.id, reader_identity: v.oneOf(READER_IDENTITY), repository: v.repo, task_id: v.id, subject: SUBJECT, state: v.oneOf(...STATES),
    observed_at: (x) => Number.isSafeInteger(x) && x > 0, read_id: v.id, policy_revision: v.sha64 },
  optional: { intent_id: v.id, params_digest: v.sha64, candidate_sha: v.sha40, remote_version: (x) => typeof x === 'string' && x.length <= 80, details: detailOk },
}
const ENVELOPE_SPEC = { required: { schema: v.oneOf(OBSERVATION_SCHEMA), version: v.oneOf(1), payload: isPlainObject,
  signature: (s) => isPlainObject(s) && s.alg === 'ed25519' && v.id(s.key_id) && typeof s.value === 'string' && /^[A-Za-z0-9+/]{86}==$/.test(s.value) && Object.keys(s).length === 3 } }

export const observationMessage = (payload) => Buffer.from(`${OBSERVATION_DOMAIN}${canonicalize(payload)}`, 'utf8')

const VERIFIED = new WeakSet()
/** True only for objects produced by verifyRemoteObservation in THIS process. */
export const isVerifiedObservation = (o) => typeof o === 'object' && o !== null && VERIFIED.has(o)
const ENVELOPES = new WeakMap()
/** D3.9-R A4: the signed envelope a VERIFIED observation came from (null for anything else) — so a transition it authorized can be journaled and re-verified independently later. */
export const envelopeOf = (o) => (isVerifiedObservation(o) ? ENVELOPES.get(o) ?? null : null)

/**
 * @param {object} envelopeIn untrusted
 * @param {{policy:object, now:number, expect?:{repository?:string, task_id?:string, intent_id?:string|null, subject?:string, params_digest?:string, candidate_sha?:string|null}, maxAgeMs?:number}} ctx
 * @returns {{ok:true, observation:object, digest:string}|{ok:false, problems:string[]}}
 */
export function verifyRemoteObservation(envelopeIn, { policy, now, expect = {}, maxAgeMs = OBSERVATION_DEFAULTS.maxAgeMs }) {
  try {
    const env = structuredClone(envelopeIn) // read once
    if (checkShape(env, ENVELOPE_SPEC, 'observation').length) return { ok: false, problems: ['OBSERVATION.MALFORMED'] }
    if (Buffer.from(env.signature.value, 'base64').toString('base64') !== env.signature.value) return { ok: false, problems: ['OBSERVATION.MALFORMED'] }
    if (checkShape(env.payload, PAYLOAD_SPEC, 'payload').length) return { ok: false, problems: ['OBSERVATION.MALFORMED'] }
    const p = env.payload; const problems = []
    const key = policy?.trusted_keys && Object.hasOwn(policy.trusted_keys, env.signature.key_id) ? policy.trusted_keys[env.signature.key_id] : null
    if (!key) problems.push('OBSERVATION.UNKNOWN_KEY')
    else {
      if (key.identity !== READER_IDENTITY) problems.push('OBSERVATION.KEY_NOT_A_READER')
      if (now < Date.parse(key.not_before) || now >= Date.parse(key.not_after) || p.observed_at < Date.parse(key.not_before) || p.observed_at >= Date.parse(key.not_after)) problems.push('OBSERVATION.KEY_NOT_VALID')
      let authentic = false
      try { authentic = verify(null, observationMessage(p), createPublicKey({ key: Buffer.from(key.public_key, 'base64'), format: 'der', type: 'spki' }), Buffer.from(env.signature.value, 'base64')) } catch { authentic = false }
      if (!authentic) problems.push('OBSERVATION.BAD_SIGNATURE')
    }
    if (p.policy_revision !== policy?.revision) problems.push('OBSERVATION.WRONG_POLICY_REVISION')
    if (p.observed_at > now + OBSERVATION_DEFAULTS.skewMs) problems.push('OBSERVATION.FROM_THE_FUTURE')
    if (now - p.observed_at > maxAgeMs) problems.push('OBSERVATION.STALE')
    for (const k of ['repository', 'task_id', 'intent_id', 'subject', 'params_digest', 'candidate_sha']) {
      if (!Object.hasOwn(expect, k)) continue
      if ((p[k] ?? null) !== (expect[k] ?? null)) problems.push(`OBSERVATION.WRONG_${k.toUpperCase()}`)
    }
    if (problems.length) return { ok: false, problems: [...new Set(problems)] }
    const observation = Object.freeze({ ...p, details: Object.freeze(structuredClone(p.details ?? {})), key_id: env.signature.key_id })
    VERIFIED.add(observation); ENVELOPES.set(observation, Object.freeze(env))
    return { ok: true, observation, digest: digestOf(p) }
  } catch { return { ok: false, problems: ['OBSERVATION.VALIDATION_ERROR'] } }
}

/**
 * D3.9 R-49 — absence of a production dispatch by the WORKFLOW-ENFORCED request expiry fence. Never from time alone: the CURRENT verified `absent` observation must carry the reader's own fence statement
 * (`details.fence`: kind workflow_request_expiry, the request's own `valid_until`, a pinned workflow blob), and every counted read must be taken at least `graceMs` AFTER `valid_until` (a run that starts later is
 * refused by the workflow's first step before it can touch production), at least `minReads` distinct reads spaced `gapMs`, with no `present` or `conflict` ever seen. Gamma C-4/C-5: the fence names the admission it was
 * read for, and only reads the CURRENT observation attests as distinct, fenced acquisitions of exactly this admission are counted (`details.fenced_reads`).
 * @param {{state:string, read_id:string, observed_at:number}[]} rows  @param {{state:string, details?:object}} observation  @param {{valid_until?:number}} params
 * @returns {{proven:boolean, code:string}}
 */
export function fenceAbsenceProven(rows, observation, params, rule = FENCE_RULE) {
  if (observation?.state !== 'absent') return { proven: false, code: 'OBSERVATION.FENCE_NEEDS_ABSENT_READ' }
  const f = observation.details?.fence; const vu = params?.valid_until
  if (!f || f.kind !== 'workflow_request_expiry' || !Number.isSafeInteger(vu) || f.valid_until !== vu || typeof f.blob_sha !== 'string') return { proven: false, code: 'OBSERVATION.FENCE_NOT_ATTESTED' }
  if (typeof params?.admission_digest !== 'string' || f?.admission_digest !== params.admission_digest) return { proven: false, code: 'OBSERVATION.FENCE_ADMISSION_MISMATCH' } // Gamma C-4: the fence was read for THIS admission
  if (rows.some((r) => r.state === 'present')) return { proven: false, code: 'OBSERVATION.PRESENT_SEEN' }
  if (rows.some((r) => r.state === 'conflict')) return { proven: false, code: 'OBSERVATION.CONFLICT_SEEN' }
  // Gamma C-5: a counted read is a DISTINCT ACQUISITION (one successful remote read; its read_id IS the acquisition id) that the reader attests, in THIS signed observation, to have seen the request absent under exactly
  // this admission and fence. Re-signing a cached view is the same acquisition; a ledger row the reader does not attest (another admission, another fence, a time that is not the read's) counts for nothing.
  const att = Array.isArray(observation.details?.fenced_reads) ? observation.details.fenced_reads : []
  const attested = new Map(att.filter((a) => a && typeof a === 'object' && a.admission_digest === params.admission_digest && a.valid_until === vu && a.blob_sha === f.blob_sha && typeof a.acquisition_id === 'string' && Number.isSafeInteger(a.acquired_at)).map((a) => [a.acquisition_id, a.acquired_at]))
  const bound = rows.filter((r) => attested.has(r.read_id) && attested.get(r.read_id) === r.observed_at)
  const reads = new Map(); for (const r of bound) if (r.state === 'absent' && r.observed_at >= vu + rule.graceMs && !reads.has(r.read_id)) reads.set(r.read_id, r.observed_at)
  if (reads.size < rule.minReads) return { proven: false, code: 'OBSERVATION.FENCE_ABSENCE_NOT_YET_PROVEN' }
  const t = [...reads.values()].sort((a, b) => a - b); if (t.at(-1) - t[0] < rule.gapMs) return { proven: false, code: 'OBSERVATION.FENCE_READS_TOO_CLOSE' }
  return { proven: true, code: 'OBSERVATION.FENCE_ABSENCE_PROVEN' }
}

/**
 * Has the ABSENCE of an effect been proven by the recorded authenticated reads? rows: remote_observations of the intent (any order). Present wins forever (an effect that was
 * seen once happened, whatever a later listing says); a conflict is never absence.
 * @returns {{proven:boolean, code:string}}
 */
export function absenceProven(rows, dispatchedAt, rule = ABSENCE_RULE) {
  if (rows.some((r) => r.state === 'present')) return { proven: false, code: 'OBSERVATION.PRESENT_SEEN' }
  if (rows.some((r) => r.state === 'conflict')) return { proven: false, code: 'OBSERVATION.CONFLICT_SEEN' }
  if (!Number.isFinite(dispatchedAt)) return { proven: false, code: 'OBSERVATION.DISPATCH_TIME_UNKNOWN' }
  const absent = rows.filter((r) => r.state === 'absent' && r.observed_at >= dispatchedAt + rule.settleMs)
  const reads = new Map(); for (const r of absent) if (!reads.has(r.read_id)) reads.set(r.read_id, r.observed_at)
  if (reads.size < rule.minReads) return { proven: false, code: 'OBSERVATION.ABSENCE_NOT_YET_PROVEN' }
  const times = [...reads.values()].sort((a, b) => a - b)
  if (times.at(-1) - times[0] < rule.gapMs) return { proven: false, code: 'OBSERVATION.ABSENCE_READS_TOO_CLOSE' }
  return { proven: true, code: 'OBSERVATION.ABSENCE_PROVEN' }
}
