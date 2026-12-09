// Developer Harness V3 (D3.8) — owner-decision CHALLENGES (controller side).
//
// A challenge is the controller's exact, bounded statement of what ONE owner decision would do, bound to everything that could make a decision mean something else later: the authenticated-to-be
// action (unblock | cancel | resume_suspended), repository, task, the applicable blocker, the CURRENT state revision and fencing token, the policy revision, the ledger's restore epoch, a fresh nonce
// and an expiry. The challenge id IS the `owner_action_id` and is a COMMITMENT to the digest of that whole document ('oa-' + 40 hex of its sha-256): a signature over the owner_action_id therefore
// binds every field without widening the evidence payload (no protected contract change). A challenge authorizes NOTHING by itself; it is the thing an independent owner key signs (owner/signer.mjs).
import { randomBytes } from 'node:crypto'
import { digestOf } from '../../lib/canonical.mjs'
import { ACTIONS, CHALLENGE_SCHEMA, CHALLENGE_TTL_MS, DISPLAY_LIMITS, MAX_CHALLENGE_TTL_MS, challengeIdOf, checkChallengeDoc, renderChallenge } from './document.mjs'
import { safeId, safeText } from '../redact.mjs'

export { CHALLENGE_SCHEMA, ACTIONS, CHALLENGE_TTL_MS, MAX_CHALLENGE_TTL_MS, challengeIdOf, checkChallengeDoc, renderChallenge }
/**
 * RESTORE PROVENANCE (G-1). Whether a ledger was ever restored, and which restore it is on, is derived from the APPEND-ONLY `recovery_history` rows of kind `ledger_restored` that sealAfterRestore writes in the same
 * transaction as the `meta` mirror (V8 triggers refuse deleting or rewriting a history row once owner enforcement is established, through any handle). The mutable `meta` keys `restored_from` / `restored_at` are only a
 * display mirror and a fallback for a ledger sealed by an earlier build: deleting or rewriting them can neither make a restored ledger look unrestored nor stand in for a reconciliation. Repeated restores simply
 * append another row (the epoch moves forward). This is a guard rail against ordinary writes through any handle, NOT a defence against a writer who can drop triggers or replace the file (R-D38-2 / R-D38-11).
 * @returns {{restored:boolean, count:number, epoch:string}} `epoch` is a short token bound into challenges and into the private reconciliation record.
 */
export function restoreState(L) {
  const rows = L.db.prepare("SELECT detail_json FROM recovery_history WHERE kind='ledger_restored' AND task_id IS NULL ORDER BY recovery_id").all()
  const meta = L.meta('restored_from'); const count = rows.length
  if (count === 0 && meta === null) return { restored: false, count: 0, epoch: 'none' }
  let sha = null; try { const d = JSON.parse(rows.at(-1)?.detail_json ?? 'null'); if (typeof d?.sha256 === 'string' && /^[0-9a-f]{64}$/.test(d.sha256)) sha = d.sha256 } catch { sha = null }
  const token = String(sha ?? meta ?? 'unknown').replace(/[^A-Za-z0-9_.-]/g, '_').slice(0, 64)
  return { restored: true, count, epoch: `r${count}:${token}` }
}
export const restoreEpoch = (L) => restoreState(L).epoch

/** A genuine owner blocker: `blocked`, or a task whose sticky OWNER HOLD survived a move to another recoverable state (pause, waiting_*). Both leave only through an owner-authenticated transition (C-L7). */
export const isOwnerBlocked = (t) => t.state === 'blocked' || t.lifecycle?.owner_hold === true
const isRecoverable = (L, state) => Object.hasOwn(L.lc.recoverable_states ?? {}, state)
export const effectiveState = (L, t) => (isRecoverable(L, t.state) ? t.lifecycle.resume_to ?? t.state : t.state)

/** The printable facts an owner is shown, bounded and stripped of anything that is not plain ASCII (they become part of the SIGNED document). */
const printable = (x, n) => String(x ?? '').replace(/[^ -~]/g, '?').slice(0, n)
const dsp = (title, state, reason, codes, consequence) => ({ title: printable(title, DISPLAY_LIMITS.title) || '(no title)', state: printable(state, DISPLAY_LIMITS.state) || '(unknown)', reason: printable(reason, DISPLAY_LIMITS.reason) || '(none recorded)',
  codes: (codes ?? []).slice(0, DISPLAY_LIMITS.codes).map((c) => printable(c, DISPLAY_LIMITS.code)).filter(Boolean), consequence: printable(consequence, DISPLAY_LIMITS.consequence) })

/** What would this action do to this task RIGHT NOW? Also the re-verification used at application time. @returns {{ok:boolean, problems:string[], blocker_ref?:string, display?:object}} */
export function describeAction(L, t, action) {
  const problems = []
  if (!ACTIONS.includes(action)) return { ok: false, problems: ['OWNER.UNKNOWN_ACTION'] }
  if (!t) return { ok: false, problems: ['OWNER.UNKNOWN_TASK'] }
  if (action === 'unblock') {
    if (!isOwnerBlocked(t)) problems.push(`OWNER.TASK_NOT_BLOCKED:${t.state}`)
    if (t.cancelled) problems.push('OWNER.TASK_CANCELLED')
    const w = L.getWait(t.task_id)
    const ref = `blk:${digestOf({ reason: t.lifecycle.blocker_reason ?? null, codes: w?.detail?.codes ?? [], since: w?.since ?? null }).slice(0, 24)}`
    return { ok: problems.length === 0, problems, blocker_ref: ref, display: dsp(`UNBLOCK task ${t.task_id}`, `blocked since ${w?.since ? new Date(w.since).toISOString() : 'unknown'}; resumes at "${t.lifecycle.resume_to}"`, t.lifecycle.blocker_reason ?? 'no recorded reason', w?.detail?.codes,
      'It resumes the task. It does NOT merge, release, change policy or fix the cause: if the cause persists the task blocks again.') }
  }
  if (action === 'cancel') {
    if (['completed', 'cancelled'].includes(t.state)) problems.push(`OWNER.TASK_FINAL:${t.state}`)
    if (t.cancelled) problems.push('OWNER.TASK_CANCELLED')
    const eff = effectiveState(L, t)
    if ((L.lc.cancellation?.not_from_effective ?? []).includes(eff)) problems.push(`OWNER.CANCEL_AFTER_MERGE:${eff}`)
    if (!L.lc.terminal_states?.includes('cancelled')) problems.push('OWNER.LIFECYCLE_HAS_NO_CANCELLATION')
    const w = L.getWait(t.task_id)
    return { ok: problems.length === 0, problems, blocker_ref: `state:${t.state}:${t.state_revision}`, display: dsp(`CANCEL task ${t.task_id}`, `currently ${t.state}${t.lifecycle.blocker_reason ? ` (${t.lifecycle.blocker_reason})` : ''}`, t.lifecycle.blocker_reason ?? w?.reason ?? 'no blocker recorded: this is a deliberate abandonment', w?.detail?.codes,
      'PERMANENT and terminal: the task is never scheduled again and its work is not merged. Already-merged work is never undone by this.') }
  }
  const s = L.getSuspension(t.task_id)
  if (!s) problems.push('OWNER.NO_SUSPENSION')
  if (t.cancelled) problems.push('OWNER.TASK_CANCELLED')
  // the suspension GENERATION is part of the blocker identity: a decision about an older generation (an earlier resume) can never authorize the current one
  const gen = Number(L.meta(`suspension_gen:${t.task_id}`) ?? 0)
  return { ok: problems.length === 0, problems, blocker_ref: s ? `susp:g${gen}:${digestOf({ epoch: s.epoch, cause: s.cause, disposition: s.disposition, since: s.since, gen }).slice(0, 20)}` : 'susp:none',
    display: dsp(`RESUME suspended task ${t.task_id}`, s ? `${s.disposition} since ${new Date(s.since).toISOString()}, epoch ${s.epoch}, generation ${gen}` : 'not suspended', s ? s.cause : 'no suspension', s?.diagnostics?.codes,
      'Starts a FRESH engineering budget (sessions and retries). It is not a permission decision and does not bypass any gate; if the cause persists the budget is spent again.') }
}

/**
 * Issue (or return the still-valid existing) challenge. Deterministic apart from the nonce. Never signs, never applies.
 * @returns {{ok:true, existing:boolean, challenge:object, document:object, text:string}|{ok:false, problems:string[]}}
 */
export function issueChallenge(L, policy, { taskId, action, channel, ttlMs = CHALLENGE_TTL_MS }) {
  if (!['dashboard', 'telegram', 'cli'].includes(channel)) return { ok: false, problems: ['CHALLENGE.BAD_CHANNEL'] }
  return L.tx(() => {
    const t = L.getTask(taskId); const d = describeAction(L, t, action)
    if (!d.ok) return { ok: false, problems: d.problems }
    if (!t.policy_revision || t.policy_revision !== policy.revision) return { ok: false, problems: ['OWNER.TASK_POLICY_MISMATCH'] }
    const now = L.now()
    const live = L.db.prepare("SELECT * FROM owner_challenges WHERE task_id=? AND action=? AND status IN ('open','consumed')").get(taskId, action)
    if (live) {
      if (live.status === 'open' && live.expires_at > now && live.state_revision === t.state_revision && live.blocker_ref === d.blocker_ref && live.restore_epoch === restoreEpoch(L)) { const doc = JSON.parse(live.challenge_json); return { ok: true, existing: true, challenge: rowOf(live), document: doc, text: renderChallenge(doc) } }
      if (live.status === 'consumed') return { ok: false, problems: ['CHALLENGE.DECISION_IN_PROGRESS'] }
      L.db.prepare("UPDATE owner_challenges SET status='withdrawn', withdrawn_reason=? WHERE challenge_id=? AND status='open'").run(live.expires_at <= now ? 'EXPIRED' : 'SUPERSEDED_BY_NEW_STATE', live.challenge_id)
    }
    const ttl = Math.min(Math.max(1000, ttlMs), MAX_CHALLENGE_TTL_MS)
    const doc = { schema: CHALLENGE_SCHEMA, version: 1, task_id: t.task_id, repository: t.repository, action, blocker_ref: d.blocker_ref, state_revision: t.state_revision, fencing_token: t.fencing_token, policy_revision: policy.revision, restore_epoch: restoreEpoch(L),
      nonce: randomBytes(16).toString('hex'), issued_at: now, expires_at: now + ttl, display: d.display }
    const bad = checkChallengeDoc(doc); if (bad.length) return { ok: false, problems: bad }
    const id = challengeIdOf(doc)
    L.db.prepare('INSERT INTO owner_challenges(challenge_id,task_id,action,repository,policy_revision,state_revision,fencing_token,blocker_ref,restore_epoch,nonce,challenge_digest,challenge_json,channel,issued_at,expires_at,status) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,\'open\')')
      .run(id, doc.task_id, action, doc.repository, doc.policy_revision, doc.state_revision, doc.fencing_token, doc.blocker_ref, doc.restore_epoch, doc.nonce, digestOf(doc), JSON.stringify(doc), channel, doc.issued_at, doc.expires_at)
    return { ok: true, existing: false, challenge: rowOf(L.db.prepare('SELECT * FROM owner_challenges WHERE challenge_id=?').get(id)), document: doc, text: renderChallenge(doc) }
  })
}
const rowOf = (r) => ({ challenge_id: safeId(r.challenge_id), task_id: safeId(r.task_id), action: r.action, status: r.status, issued_at: r.issued_at, expires_at: r.expires_at, channel: r.channel })

export function withdrawChallenge(L, challengeId, reason) {
  return L.db.prepare("UPDATE owner_challenges SET status='withdrawn', withdrawn_reason=? WHERE challenge_id=? AND status='open'").run(String(reason).slice(0, 80), challengeId).changes === 1
}
