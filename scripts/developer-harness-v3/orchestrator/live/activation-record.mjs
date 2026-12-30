// Developer Harness V3 (Milestone 1 package 1, doc 94 D4 and D5) — THE ACTIVATION RECORD: the owner-signed statement that one milestone is active, bound to one exact deployment. Pure: no file, no network, no process.
//   * authority = the owner root of trust alone (a branded root, the same one that signed the policy), under a signing domain of its own: a policy, a grant or a release document is never an activation record;
//   * the record names the milestone, the policy (revision AND sequence), the runtime closure, both pin sets and the root. Under any other deployment it is void;
//   * it lists the gates whose acceptance it carries. Whether these are EXACTLY the awaiting gates of the register is decided in orchestrator/milestone-state.mjs (this module must not import the register's rule: a cycle);
//   * it is current only inside its window, never longer than the policy lives. The clock is Date.now as it was when this module loaded; no caller hands one in;
//   * a consumer never holds a record, it holds a SOURCE: a branded object that reads, verifies and orders the record again on every call, so an expired, replaced or deleted record stops counting by itself.
// The file itself is read by lib/activation-store.mjs (modules of this folder touch no file). Nothing here signs, and nothing here activates: without an installed record every answer is a refusal.
import { createPublicKey, verify as edVerify } from 'node:crypto'
import { isSignedPolicy } from '../../authority/contract.mjs'
import { isInstalledTrustRoot, isTrustRoot } from '../../authority/trust-root.mjs'
import { canonicalize, digestOf } from '../../lib/canonical.mjs'
import { ACTIVATION_SOURCE_BRAND, ACTIVATION_STORE_BRAND, INSTALLED_ACTIVATION_BRAND } from '../effects/brands.mjs'
import { MILESTONES, MILESTONE_CEILING, classOf, withinCeiling } from '../milestones.mjs'
import { isPolicyAuthority } from './policy-authority.mjs'

export const ACTIVATION_RECORD_DOMAIN = 'patelrep-developer-harness-v3-milestone-activation\n'
export const ACTIVATION_RECORD_SCHEMA = 'patelrep.developer-harness-v3.milestone-activation'
export const ACTIVATION_RECORD_MAX_BYTES = 32 * 1024
export const ACTIVATION_EFFECTS = Object.freeze(['activate', 'deactivate'])
export const EVIDENCE_KINDS = Object.freeze(['acceptance_run', 'owner_ceremony', 'review'])
/** The gates that have an acceptance scope (transports/acceptance-scope.mjs ACCEPTANCE_GATES; a test compares the two lists): only a real acceptance run is evidence for them. */
export const ACCEPTANCE_RUN_GATES = Object.freeze(['G-REMOTE-READER', 'G-PRODUCTION-READER', 'G-LIVE-ADAPTER', 'G-LIVE-RECOVERY-ADAPTERS', 'G-TELEGRAM-LIVE', 'G-MERGE-STRATEGY-VERIFIED', 'G-INTENT-EVALUATOR'])
const RECORD_KEYS = ['schema', 'version', 'record_id', 'sequence', 'effect', 'milestone', 'root_fingerprint', 'policy_revision', 'policy_sequence', 'runtime_closure', 'transport_pins_digest', 'helper_pins_digest', 'gates', 'not_before', 'not_after']
const GATE_KEYS = ['gate', 'evidence_kind', 'evidence_digest', 'review_digest']
const HEX64 = /^[0-9a-f]{64}$/
const RECORD_ID = /^[a-z0-9][a-z0-9._-]{7,63}$/
const SIGNATURE = /^[A-Za-z0-9+/]{86}==$/
const NOW = Date.now // taken once at load: a later replacement of Date.now changes nothing here

const plain = (x) => x !== null && typeof x === 'object' && !Array.isArray(x) && Object.getPrototypeOf(x) === Object.prototype
const exact = (o, keys) => plain(o) && Object.keys(o).length === keys.length && keys.every((k) => Object.hasOwn(o, k))
const hex = (x) => typeof x === 'string' && HEX64.test(x)
const deepFreeze = (o) => { if (o !== null && typeof o === 'object') { Object.freeze(o); for (const x of Object.values(o)) deepFreeze(x) } return o }

/** What the owner signs: the domain, then the canonical record. */
export const activationMessage = (record) => Buffer.from(`${ACTIVATION_RECORD_DOMAIN}${canonicalize(record)}`, 'utf8')
/** The one accepted file text of a signed record (one line, LF). */
export const activationRecordText = ({ record, signature }) => `${canonicalize({ record, signature })}\n`
/**
 * The deployment a record must name. The four component digests equal `deploymentIdentity` of transports/acceptance-scope.mjs (a test compares them), so a grant and a record speak of the same deployment.
 * @param {object} authority  a policy authority (policy-authority.mjs)
 */
export const activationIdentity = (authority) => Object.freeze({ root_fingerprint: authority.rootFingerprint, policy_revision: authority.revision, policy_sequence: authority.sequence, runtime_closure: authority.runtimePin?.closure?.digest ?? null,
  transport_pins_digest: digestOf(authority.transportPins), helper_pins_digest: digestOf(authority.nativeHelpers) })

/** One listed gate: known, of the record's own milestone, with the kind of evidence that gate takes. */
function gateEntryProblem(entry, milestone) {
  if (!exact(entry, GATE_KEYS) || typeof entry.gate !== 'string' || !EVIDENCE_KINDS.includes(entry.evidence_kind) || !hex(entry.evidence_digest) || !hex(entry.review_digest)) return 'ACTIVATION.GATE_ENTRY_MALFORMED'
  if (classOf('gate', entry.gate) !== milestone) return 'ACTIVATION.GATE_NOT_OF_MILESTONE'
  return (entry.evidence_kind === 'acceptance_run') === ACCEPTANCE_RUN_GATES.includes(entry.gate) ? null : 'ACTIVATION.EVIDENCE_KIND_MISMATCH'
}

/** Everything about a record that does not depend on the time. @returns {string|null} the refusal */
function recordProblem(r, { policy, identity, milestone }) {
  if (!exact(r, RECORD_KEYS) || r.schema !== ACTIVATION_RECORD_SCHEMA || r.version !== 1 || typeof r.record_id !== 'string' || !RECORD_ID.test(r.record_id)) return 'ACTIVATION.RECORD_MALFORMED'
  if (!Number.isSafeInteger(r.sequence) || r.sequence < 1 || !ACTIVATION_EFFECTS.includes(r.effect) || !MILESTONES.includes(r.milestone) || !Array.isArray(r.gates)) return 'ACTIVATION.RECORD_MALFORMED'
  if (r.milestone !== milestone) return 'ACTIVATION.MILESTONE_MISMATCH'
  if (!withinCeiling(r.milestone, MILESTONE_CEILING)) return 'ACTIVATION.ABOVE_CEILING'
  for (const g of r.gates) { const p = gateEntryProblem(g, r.milestone); if (p) return p }
  if (new Set(r.gates.map((g) => g.gate)).size !== r.gates.length) return 'ACTIVATION.DUPLICATE_GATE'
  if (r.effect === 'deactivate' && r.gates.length !== 0) return 'ACTIVATION.DEACTIVATION_NAMES_GATES'
  if (r.root_fingerprint !== identity.root_fingerprint) return 'ACTIVATION.ROOT_MISMATCH'
  if (r.policy_revision !== identity.policy_revision || r.policy_sequence !== identity.policy_sequence) return 'ACTIVATION.POLICY_MISMATCH'
  if (!hex(r.runtime_closure) || r.runtime_closure !== identity.runtime_closure) return 'ACTIVATION.RUNTIME_MISMATCH'
  if (r.transport_pins_digest !== identity.transport_pins_digest || r.helper_pins_digest !== identity.helper_pins_digest) return 'ACTIVATION.PINS_MISMATCH'
  if (!Number.isSafeInteger(r.not_before) || !Number.isSafeInteger(r.not_after) || r.not_before < 1 || r.not_after <= r.not_before) return 'ACTIVATION.WINDOW_INVALID'
  return r.not_after <= policy.signed.expires_at ? null : 'ACTIVATION.OUTLIVES_POLICY'
}

/** The policy, the authority derived from it and the root that signed it belong together. @returns {string|null} the refusal */
function contextProblem({ policy, authority, trustRoot } = {}) {
  if (!isSignedPolicy(policy)) return 'ACTIVATION.POLICY_NOT_SIGNED'
  if (!isPolicyAuthority(authority) || authority.revision !== policy.revision || authority.sequence !== policy.signed.sequence || authority.rootFingerprint !== policy.signed.root_fingerprint) return 'ACTIVATION.AUTHORITY_MISMATCH'
  return isTrustRoot(trustRoot) && trustRoot.fingerprint === policy.signed.root_fingerprint && trustRoot.key_id === policy.signed.key_id ? null : 'ACTIVATION.TRUST_ROOT_MISMATCH'
}

/** Text -> verified record, without the time. The context was checked by the caller. */
function openRecord(text, { policy, trustRoot, identity, milestone }) {
  const no = (code) => ({ ok: false, code })
  if (typeof text !== 'string' || text.length > ACTIVATION_RECORD_MAX_BYTES) return no('ACTIVATION.RECORD_MALFORMED')
  let envelope; try { envelope = JSON.parse(text) } catch { return no('ACTIVATION.RECORD_MALFORMED') }
  if (!exact(envelope, ['record', 'signature'])) return no('ACTIVATION.RECORD_MALFORMED')
  const { record, signature: s } = envelope
  let canonical; try { canonical = activationRecordText(envelope) } catch { return no('ACTIVATION.RECORD_MALFORMED') }
  if (text !== canonical) return no('ACTIVATION.NOT_CANONICAL') // a duplicate key, BOM, other order or trailing data never matches
  if (!exact(s, ['alg', 'key_id', 'value']) || s.alg !== 'ed25519' || typeof s.value !== 'string' || !SIGNATURE.test(s.value)) return no('ACTIVATION.RECORD_MALFORMED')
  if (s.key_id !== trustRoot.key_id) return no('ACTIVATION.NOT_OWNER_SIGNED')
  let signed = false
  try { signed = edVerify(null, activationMessage(record), createPublicKey({ key: Buffer.from(trustRoot.public_key, 'base64'), format: 'der', type: 'spki' }), Buffer.from(s.value, 'base64')) === true } catch { signed = false }
  if (!signed) return no('ACTIVATION.SIGNATURE_INVALID')
  const problem = recordProblem(record, { policy, identity, milestone }); if (problem) return no(problem)
  return Object.freeze({ ok: true, record: deepFreeze(record), digest: digestOf(record) })
}
/** Is the record current at `now`? @returns {string|null} the refusal */
const windowProblem = (r, now) => (!Number.isSafeInteger(now) || now < r.not_before ? 'ACTIVATION.NOT_YET_VALID' : now >= r.not_after ? 'ACTIVATION.EXPIRED' : null)

/**
 * The whole check of one record text at an explicit time. ONLY the owner's signing tool and the tests call it with a time; consumers use a source (below), whose clock nobody chooses.
 * @param {string} text  @param {{policy:object, authority:object, trustRoot:object, milestone:string, now:number}} o  @returns {{ok:true, record:object, digest:string}|{ok:false, code:string}}
 */
export function verifyActivationRecord(text, { policy, authority, trustRoot, milestone, now } = {}) {
  const context = contextProblem({ policy, authority, trustRoot }); if (context) return { ok: false, code: context }
  const r = openRecord(text, { policy, trustRoot, identity: activationIdentity(authority), milestone }); if (!r.ok) return r
  const w = windowProblem(r.record, now); return w ? { ok: false, code: w } : r
}

/** source -> {revision}: what a consumer may ask about a source without trusting the object itself. */
const SOURCES = new WeakMap()
/** Was this source made under the root the OWNER installed (never under a test root)? A real port, service or start accepts no other. */
export const isInstalledActivationSource = (s) => INSTALLED_ACTIVATION_BRAND.has(s)
/** Was this source made for exactly this policy authority (the same policy revision)? A source of an earlier policy never serves a later one. */
export const isActivationSourceFor = (s, authority) => typeof s === 'object' && s !== null && isPolicyAuthority(authority) && SOURCES.get(s)?.revision === authority.revision

/**
 * The activation source of one consumer. `state(milestone)` says why a record counts or not (displays, refusal texts); `current(milestone)` is the current ACTIVATING record or null (milestone-state.mjs). Both ask the
 * store, the verification and the clock again on every call; only the verification of an unchanged text is remembered (policy, authority and root of a source never change).
 * `refresh(milestone)` lets the store of an account service bring its text up to date (awaited before a question; the blocking store does nothing). It decides nothing and never throws: the question after it answers.
 * @param {{policy:object, authority:object, trustRoot:object, store:object}} o  store = lib/activation-store.mjs (branded)  @returns {{ok:true, source:object}|{ok:false, code:string}}
 */
export function createActivationSource({ policy, authority, trustRoot, store } = {}) {
  const context = contextProblem({ policy, authority, trustRoot }); if (context) return { ok: false, code: context }
  if (typeof store !== 'object' || store === null || !ACTIVATION_STORE_BRAND.has(store)) return { ok: false, code: 'ACTIVATION.STORE_NOT_TRUSTED' }
  const identity = activationIdentity(authority); const verified = new Map()
  const refuse = (code) => Object.freeze({ ok: false, code: typeof code === 'string' && code.startsWith('ACTIVATION.') ? code : 'ACTIVATION.UNAVAILABLE' })
  const open = (milestone, text) => {
    const known = verified.get(milestone); if (known?.text === text) return known.result
    const result = openRecord(text, { policy, trustRoot, identity, milestone }); if (result.ok) verified.set(milestone, { text, result }); return result
  }
  const state = (milestone) => {
    try {
      if (!MILESTONES.includes(milestone)) return refuse('ACTIVATION.MILESTONE_UNKNOWN')
      const file = store.read(milestone); if (file?.ok !== true) return refuse(file?.code)
      const r = open(milestone, file.text); if (!r.ok) return refuse(r.code)
      const w = windowProblem(r.record, NOW()); if (w) return refuse(w)
      const order = store.accept({ root_fingerprint: identity.root_fingerprint, milestone, sequence: r.record.sequence, digest: r.digest }); if (order?.ok !== true) return refuse(order?.code)
      return r
    } catch { return refuse('ACTIVATION.UNAVAILABLE') }
  }
  const refresh = async (milestone) => { try { await store.refresh?.(milestone) } catch { /* state() decides over what the store has */ } }
  const source = Object.freeze({ state, current: (milestone) => { const s = state(milestone); return s.ok && s.record.effect === 'activate' ? s.record : null }, refresh })
  SOURCES.set(source, Object.freeze({ revision: authority.revision })); ACTIVATION_SOURCE_BRAND.add(source); if (isInstalledTrustRoot(trustRoot)) INSTALLED_ACTIVATION_BRAND.add(source)
  return { ok: true, source }
}
