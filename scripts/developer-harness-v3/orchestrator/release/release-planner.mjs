// Developer Harness V3 (D3.7-C) — the DETERMINISTIC release planner. Pure: no clock, no I/O, no model. Inputs are ledger rows (verified merge receipts, release decisions, releases)
// and the latest reader-signed production observation; the output is ONE decision.
//
//   classifyChange(paths)  which merged changes need a production release (API / web / migrations / root build files), which ship by EAS (mobile: V3 has no distribution
//                          authority -> an explicit owner decision, never a silent "done"), and which are never part of a runtime (docs, harness code, tests). Anything unknown is
//                          DEPLOYABLE (fail safe: an unnecessary release is cheaper than a change that is reported complete without ever running).
//   planRelease(...)       the exact release target: the NEWEST verified V3 merge commit whose task still needs a release — never an arbitrary newer main commit (a foreign
//                          commit on main is not a target; whatever else lies in the range must be verified by the admission issuer). It waits while a release or recovery is
//                          in progress, while a merge of ours is unresolved (a newer coherent candidate is about to exist), and while production state is unknown.
import { matchesAny } from '../../lib/paths.mjs'
import { REPOSITORY_RELEASE_CONTRACT } from './release-contract.mjs'

export const ACTIVE_RELEASE_STATES = Object.freeze(['planned', 'requested', 'released', 'stabilizing', 'unhealthy', 'recovery_required', 'recovering'])

/** @returns {{decision:'release_required'|'no_release_required'|'mobile_distribution_required', deployable:string[], mobile:string[], non_deployable:string[], unclassified:string[]}} */
export function classifyChange(paths, contract = REPOSITORY_RELEASE_CONTRACT) {
  const out = { deployable: [], mobile: [], non_deployable: [], unclassified: [] }
  for (const p of [...new Set(paths)].sort()) {
    if (matchesAny(contract.deployable_globs, p)) out.deployable.push(p)
    else if (matchesAny(contract.mobile_globs, p)) out.mobile.push(p)
    else if (matchesAny(contract.non_deployable_globs, p)) out.non_deployable.push(p)
    else out.unclassified.push(p)
  }
  const decision = out.deployable.length || out.unclassified.length ? 'release_required' : out.mobile.length ? 'mobile_distribution_required' : paths.length ? 'no_release_required' : 'release_required'
  return { decision, ...out }
}

/**
 * The MEMBERS of a release whose newest merge is `targetSha`: every V3 merge up to and including the target whose decision is `release_required` and that is not already inside a
 * VERIFIED-HEALTHY release. It is the planner's mirror of the reader's completeness rule (release-reader.mjs: every release_required V3 merge in the range must be listed) — F-2.
 * `pending` members are the tasks the release carries to `completed`; `carried` members (completed without a release because acceptance.production_required=false, cancelled, blocked, ...)
 * are LISTED ONLY: the change is on main, inside the range, and ships with it; the release never transitions or completes such a task.
 * Receipts are in merge order — the reader-observed first-parent order (D3.9 R-54; before it was the recording order); a merge AFTER the target is never a member (the reader would refuse it as outside the range).
 */
export function releaseMembers({ receipts, decisions, releases, releaseTasks, tasks }, targetSha) {
  const released = new Set(releaseTasks.filter((rt) => releases.some((r) => r.release_id === rt.release_id && r.state === 'verified_healthy')).map((rt) => rt.task_id))
  const decisionOf = new Map(decisions.map((d) => [`${d.task_id}:${d.merge_commit_sha}`, d.decision]))
  const byTask = new Map(tasks.map((t) => [t.task_id, t]))
  const end = receipts.findIndex((r) => r.merge_commit_sha === targetSha)
  const include = []; const carried = []
  for (const r of end < 0 ? [] : receipts.slice(0, end + 1)) {
    if (decisionOf.get(`${r.task_id}:${r.merge_commit_sha}`) !== 'release_required' || released.has(r.task_id)) continue
    const t = byTask.get(r.task_id); const x = { task_id: r.task_id, merge_commit_sha: r.merge_commit_sha }
    include.push(x); if (!(t && !t.cancelled && t.production_required && ['merged', 'production_incident'].includes(t.state))) carried.push(x)
  }
  return { include, carried }
}

/**
 * @param {{receipts:object[], decisions:object[], releases:object[], releaseTasks:object[], tasks:object[], production:object|null, mergesInFlight:number, mergeOrder?:{ok:boolean, code?:string, unordered:string[]}}} s
 *   mergeOrder (D3.9 R-54): the INDEPENDENT merge order the controller obtained from the reader. `receipts` MUST then already be sorted by it; `ok:false` (no independent order) or an `unordered` pending task = WAIT, never a fallback to recording order. Absent = legacy (pure unit tests only).
 *   receipts: merge_receipts rows (recorded order); decisions: release_decisions rows; releases/releaseTasks: ledger rows; tasks: {task_id, state, production_required, cancelled};
 *   production: the reader's latest signed production observation details (null = unknown); mergesInFlight: our merge intents not yet settled.
 * @returns {{action:'none'|'wait'|'release'|'blocked', code:string, target?:object, include?:object[], carried?:object[]}}
 */
export function planRelease({ receipts, decisions, releases, releaseTasks, tasks, production, mergesInFlight, mergeOrder }) {
  const active = releases.filter((r) => ACTIVE_RELEASE_STATES.includes(r.state))
  if (active.length) return { action: 'wait', code: 'RELEASE.IN_PROGRESS', release_id: active[0].release_id }
  const released = new Set(releaseTasks.filter((rt) => releases.some((r) => r.release_id === rt.release_id && r.state === 'verified_healthy')).map((rt) => rt.task_id))
  const decisionOf = new Map(decisions.map((d) => [`${d.task_id}:${d.merge_commit_sha}`, d.decision]))
  const byTask = new Map(tasks.map((t) => [t.task_id, t]))
  // pending = merged, production required, the decision says release, not yet in a verified release
  const pending = receipts.filter((r) => { const t = byTask.get(r.task_id); return t && !t.cancelled && t.production_required && ['merged', 'production_incident'].includes(t.state) && decisionOf.get(`${r.task_id}:${r.merge_commit_sha}`) === 'release_required' && !released.has(r.task_id) })
  // D3.9 R-54: a merged task whose receipt has NO independent position (the reader did not issue it, or its commit is not on main's first-parent chain) is never silently dropped from the plan
  const stuck = mergeOrder ? mergeOrder.unordered.filter((id) => { const t = byTask.get(id); return t && !t.cancelled && t.production_required && ['merged', 'production_incident'].includes(t.state) }) : []
  if (!pending.length && !stuck.length) return { action: 'none', code: 'RELEASE.NOTHING_PENDING' }
  if (mergeOrder) { // the target is the NEWEST pending merge BY THE REMOTE FIRST-PARENT ORDER; without an independent order nothing is planned
    if (!mergeOrder.ok) return { action: 'wait', code: 'RELEASE.MERGE_ORDER_UNAVAILABLE' }
    if (stuck.length) return { action: 'wait', code: 'RELEASE.MERGE_ORDER_UNKNOWN' }
  }
  if (receipts.some((r) => !decisionOf.has(`${r.task_id}:${r.merge_commit_sha}`) && byTask.get(r.task_id)?.state === 'merged')) return { action: 'wait', code: 'RELEASE.DECISION_PENDING' }
  if (mergesInFlight > 0) return { action: 'wait', code: 'RELEASE.MERGE_IN_FLIGHT' } // a newer coherent candidate is about to exist: never release the older one under it
  if (!production) return { action: 'wait', code: 'RELEASE.PRODUCTION_STATE_UNKNOWN' }
  if (production.busy) return { action: 'wait', code: 'RELEASE.PRODUCTION_BUSY' } // another release / rollback (ours or not) owns production right now
  if (!production.runtime?.consistent) return { action: 'wait', code: 'RELEASE.RUNTIME_INCONSISTENT' }
  const newest = pending[pending.length - 1] // receipts are in merge order; a later merge commit on the strict main contains every earlier one
  const target = newest.merge_commit_sha
  const failed = releases.filter((r) => r.target_sha === target && r.kind === 'release')
  if (failed.length) return { action: 'wait', code: 'RELEASE.AWAITING_NEWER_TARGET', release_id: failed[0].release_id } // a release identity is used ONCE: only a NEWER merge (the forward fix) can carry these changes
  const m = releaseMembers({ receipts, decisions, releases, releaseTasks, tasks }, target) // F-2: pending AND carried (the reader requires every release_required merge in the range to be listed)
  return { action: 'release', code: 'RELEASE.TARGET_SELECTED', target: { sha: target, anchor_task_id: newest.task_id }, include: m.include, carried: m.carried,
    reentry: production.incident?.state === 'open' ? { rollback_run_id: production.incident.rollback_run_id ?? null, failed_sha: production.incident.failed_sha } : null }
}
