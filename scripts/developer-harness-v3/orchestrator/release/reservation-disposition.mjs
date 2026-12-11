// Developer Harness V3 (D3.9-R A9: REL-1, REL-6, SEC-11) — what is KNOWN about a production effect, and the only ways a production reservation's ownership may progress.
//
// Six classes are kept distinct (never merged into "probably fine"):
//   conclusively_never_dispatched   status `intended`, never marked dispatched (markDispatched precedes every transport call; nothing was sent)
//   dispatch_refused_before_transport status `intended` after a PROVEN non-dispatch (revertUnsentDispatch: the gate refused in the same synchronous turn, the adapter never ran)
//   dispatched_response_lost        status `dispatched` / `uncertain` and not yet retained (the effect may have happened)
//   authenticated_absence           status `reconciled_absent` (reader-signed reads under the P10 request-expiry fence) or `failed` (a reader-signed rejection before any effect)
//   authenticated_presence          status `succeeded` / `reconciled_succeeded`
//   unknown_still_owned             `uncertain` and RETAINED (`unresolved_effect:<intent>`): production stays owned
// Unknown NEVER releases production ownership, and no owner action can establish an absence the reader did not authenticate.
import { digestOf } from '../../lib/canonical.mjs'
import { journalTransition } from '../restore/seal-inventory.mjs'

export const INTENT_CLASS = Object.freeze({ NEVER_DISPATCHED: 'conclusively_never_dispatched', DISPATCH_REFUSED: 'dispatch_refused_before_transport', RESPONSE_LOST: 'dispatched_response_lost',
  ABSENT: 'authenticated_absence', PRESENT: 'authenticated_presence', UNKNOWN_OWNED: 'unknown_still_owned' })
export const PRODUCTION_ACTIONS = Object.freeze(['production_release', 'production_recovery'])
export const RESERVATION_DISPOSITIONS = Object.freeze(['observed_absent', 'observed_present', 'accept_unknown_keep_owned'])

/** @returns {string|null} one of INTENT_CLASS (null for a non-production or unknown intent). Reads only. */
export function classifyProductionIntent(L, i) {
  if (!i || !PRODUCTION_ACTIONS.includes(i.action)) return null
  switch (i.status) {
    case 'intended': {
      const refused = L.db.prepare("SELECT 1 FROM recovery_history WHERE task_id=? AND kind='effect_refused_before_transport' AND json_extract(detail_json,'$.intent_id')=? LIMIT 1").get(i.task_id, i.intent_id)
      return refused ? INTENT_CLASS.DISPATCH_REFUSED : INTENT_CLASS.NEVER_DISPATCHED
    }
    case 'dispatched': return INTENT_CLASS.RESPONSE_LOST
    case 'uncertain': return L.meta(`unresolved_effect:${i.intent_id}`) ? INTENT_CLASS.UNKNOWN_OWNED : INTENT_CLASS.RESPONSE_LOST
    case 'reconciled_absent': case 'failed': return INTENT_CLASS.ABSENT
    case 'succeeded': case 'reconciled_succeeded': return INTENT_CLASS.PRESENT
    default: return null
  }
}
const NOT_SENT = new Set([INTENT_CLASS.NEVER_DISPATCHED, INTENT_CLASS.DISPATCH_REFUSED])
const RESOLVED = new Set([INTENT_CLASS.ABSENT, INTENT_CLASS.PRESENT])
export const isNotSent = (c) => NOT_SENT.has(c)
const productionIntents = (L, taskId) => L.db.prepare(`SELECT * FROM action_intents WHERE task_id=? AND action IN (${PRODUCTION_ACTIONS.map(() => '?').join(',')}) ORDER BY created_at, rowid`).all(taskId, ...PRODUCTION_ACTIONS)

/**
 * REL-6: an `unresolved` reservation returns to `held` ONLY when every effect that made it unresolved has been resolved by the reader's own authenticated evidence (presence, or the P10 fence's absence) and no
 * production effect of the release is in flight or uncertain. It never moves to `released` here (that needs a terminal release AND an observed idle production: maybeReleaseOwnership). A reservation with no
 * retained effect on record proves nothing and stays unresolved. @returns {{reservation_id:string, basis:string[]}[]} the resolved reservations.
 */
export function resolveUnresolvedReservations(L) {
  const out = []
  for (const r of L.db.prepare("SELECT * FROM release_reservations WHERE kind='production' AND state='unresolved' ORDER BY acquired_at").all()) {
    const rel = L.db.prepare('SELECT * FROM releases WHERE release_id=?').get(r.release_id); if (!rel) continue
    const intents = productionIntents(L, rel.anchor_task_id); const retained = intents.filter((i) => L.meta(`unresolved_effect:${i.intent_id}`))
    if (!retained.length) continue
    const classes = intents.map((i) => classifyProductionIntent(L, i))
    if (classes.some((c) => c === INTENT_CLASS.RESPONSE_LOST || c === INTENT_CLASS.UNKNOWN_OWNED)) continue
    const basis = retained.map((i) => classifyProductionIntent(L, i)); if (!basis.every((c) => RESOLVED.has(c))) continue
    L.tx(() => {
      const u = L.db.prepare("UPDATE release_reservations SET state='held' WHERE reservation_id=? AND state='unresolved'").run(r.reservation_id); if (u.changes !== 1) return
      L.recordRecovery(rel.anchor_task_id, 'production_reservation_resolved', { reservation_id: r.reservation_id, release_id: r.release_id, basis: [...new Set(basis)], intents: retained.map((i) => i.intent_id).slice(0, 10) })
      journalTransition(L, { table: 'release_reservations', pk: r.reservation_id, to: 'held', basis: { kind: 'intents', intent_ids: retained.map((i) => i.intent_id).slice(0, 20) } }) // D3.9-R2: re-judged from each intent's reader-signed reads by the seal
      out.push({ reservation_id: r.reservation_id, basis: [...new Set(basis)] })
    })
  }
  return out
}

/**
 * The owner reservation action (SEC-11; INERT until P11 and the P12 owner-reservation authority are integrated). The owner can only CONFIRM what the reader authenticated, or keep production owned:
 *   observed_absent           — needs the intent's reader-authenticated absence (P10 fence); an owner statement alone never establishes absence
 *   observed_present          — needs the reader's authenticated matching effect (presence)
 *   accept_unknown_keep_owned — acknowledges the unknown effect; NEVER changes the reservation
 * The request is bound to the intent, the reservation, its release and the controller's CURRENT generation, and is single-use. Pure validation here; `applyReservationDisposition` performs it.
 * @returns {{ok:true, request_digest:string, intent_class:string}|{ok:false, code:string}}
 */
export function validateReservationDisposition(L, request, { generation }) {
  const q = request ?? {}
  if (!RESERVATION_DISPOSITIONS.includes(q.disposition)) return { ok: false, code: 'OWNER_RESERVATION.DISPOSITION_NOT_ALLOWED' }
  if (q.action !== 'release_reservation_disposition' || typeof q.intent_id !== 'string' || typeof q.reservation_id !== 'string' || typeof q.generation !== 'string') return { ok: false, code: 'OWNER_RESERVATION.MALFORMED' }
  if (typeof generation !== 'string' || !generation || q.generation !== generation) return { ok: false, code: 'OWNER_RESERVATION.STALE_GENERATION' }
  const i = L.db.prepare('SELECT * FROM action_intents WHERE intent_id=?').get(q.intent_id); if (!i || !PRODUCTION_ACTIONS.includes(i.action)) return { ok: false, code: 'OWNER_RESERVATION.UNKNOWN_INTENT' }
  const r = L.db.prepare("SELECT * FROM release_reservations WHERE reservation_id=? AND kind='production'").get(q.reservation_id); if (!r || !['held', 'unresolved'].includes(r.state)) return { ok: false, code: 'OWNER_RESERVATION.RESERVATION_NOT_OWNED' }
  const rel = L.db.prepare('SELECT * FROM releases WHERE release_id=?').get(r.release_id); if (!rel || rel.anchor_task_id !== i.task_id || q.release_id !== rel.release_id) return { ok: false, code: 'OWNER_RESERVATION.BINDING_MISMATCH' }
  const digest = digestOf(q); if (L.meta(`owner_reservation_disposition:${digest}`)) return { ok: false, code: 'OWNER_RESERVATION.REPLAYED' }
  const c = classifyProductionIntent(L, i)
  if (q.disposition === 'observed_absent' && c !== INTENT_CLASS.ABSENT) return { ok: false, code: 'OWNER_RESERVATION.ABSENCE_NOT_AUTHENTICATED' }
  if (q.disposition === 'observed_present' && c !== INTENT_CLASS.PRESENT) return { ok: false, code: 'OWNER_RESERVATION.PRESENCE_NOT_AUTHENTICATED' }
  if (q.disposition === 'accept_unknown_keep_owned' && ![INTENT_CLASS.UNKNOWN_OWNED, INTENT_CLASS.RESPONSE_LOST].includes(c)) return { ok: false, code: 'OWNER_RESERVATION.NOT_UNKNOWN' }
  return { ok: true, request_digest: digest, intent_class: c }
}

/** P11 integrated: `owner` is the sole issuer of owner_decision (the controller-held task_ingress key can never authorize an owner action). */
export const p11Integrated = (policy) => { const t = policy?.contract?.evidence_types?.owner_decision; return Array.isArray(t?.issuers) && t.issuers.length === 1 && t.issuers[0] === 'owner' }
/** P12 (owner-reservation authority, inert proposal) integrated: the contract names the action. */
export const p12Integrated = (policy) => policy?.contract?.owner_actions?.release_reservation_disposition?.issuer === 'owner'

/**
 * Apply a validated disposition. Refused (INERT) unless the ACTIVE policy integrates P11 and P12; `verifyOwnerDecision(request_digest)` must be the authenticated owner channel (signed, challenge-bound,
 * single-use) — it is a required dependency, never defaulted. The reservation is never RELEASED here: absent / present only resolve `unresolved` -> `held` through the same rule as the automatic path; unknown
 * changes nothing but the record. @returns {{ok:boolean, code:string}}
 */
export function applyReservationDisposition(L, policy, request, { generation, verifyOwnerDecision }) {
  if (!p11Integrated(policy) || !p12Integrated(policy)) return { ok: false, code: 'OWNER_RESERVATION.INERT_P11_P12_NOT_INTEGRATED' }
  if (typeof verifyOwnerDecision !== 'function') return { ok: false, code: 'OWNER_RESERVATION.NO_OWNER_CHANNEL' }
  const v = validateReservationDisposition(L, request, { generation }); if (!v.ok) return v
  let d; try { d = verifyOwnerDecision(v.request_digest) } catch { d = null }
  if (d?.ok !== true || d.request_digest !== v.request_digest) return { ok: false, code: 'OWNER_RESERVATION.DECISION_NOT_AUTHENTICATED' }
  return L.tx(() => {
    if (L.meta(`owner_reservation_disposition:${v.request_digest}`)) return { ok: false, code: 'OWNER_RESERVATION.REPLAYED' }
    L.setMeta(`owner_reservation_disposition:${v.request_digest}`, JSON.stringify({ disposition: request.disposition, intent_id: request.intent_id, at: L.now() }))
    const i = L.db.prepare('SELECT task_id FROM action_intents WHERE intent_id=?').get(request.intent_id)
    L.recordRecovery(i.task_id, 'owner_reservation_disposition', { disposition: request.disposition, intent_id: request.intent_id, reservation_id: request.reservation_id, intent_class: v.intent_class, production_owned: true })
    if (request.disposition !== 'accept_unknown_keep_owned') resolveUnresolvedReservations(L)
    return { ok: true, code: `OWNER_RESERVATION.${request.disposition.toUpperCase()}` }
  })
}

/**
 * REL-1: the never-sent production intents of a TERMINAL release are retired (recorded, never dispatchable again: the reservation they would need is released in the same transaction and every dispatch
 * re-checks it). @returns {{retire:object[]}|null} null when any intent may have been sent (dispatched / uncertain) — production stays owned.
 */
export function neverSentIntents(L, rel) {
  const live = productionIntents(L, rel.anchor_task_id).filter((i) => ['intended', 'dispatched', 'uncertain'].includes(i.status))
  const classes = live.map((i) => classifyProductionIntent(L, i))
  if (!classes.every(isNotSent)) return null
  return { retire: live.map((i, k) => ({ intent: i, intent_class: classes[k] })) }
}
