// D3.7 independent-review remediation F-2 (release liveness): a V3 merge whose decision is `release_required` but whose task is NOT a production-required pending task
// (acceptance.production_required=false, completed without a release) lies in the next release's range. The reader's completeness rule (every release_required V3 merge in the range is LISTED)
// is UNCHANGED; the planner therefore lists it, a stale listing is amended within a durable budget, and anything unrecoverable ends in an OBSERVABLE owner block — never a silent, permanent wait.
// SIMULATED (labelled P8 test configuration; P10 workflow mode simulated). Adversarial cases: the reader is never weakened, carried tasks are never transitioned, nothing outside the range is listed.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { planRelease, releaseMembers } from '../orchestrator/release/release-planner.mjs'
import { RELEASE_DEFAULTS } from '../orchestrator/release/release-contract.mjs'
import { rh, api, st, until, prodDispatches, ownerActions } from './d37-helpers.mjs'

const NOREL = { acceptance: { criteria: ['indicator visible when queue is non-empty', 'existing tests pass'], production_required: false } }
const M = (n) => String(n).repeat(40)
const prod = { busy: false, runtime: { consistent: true, sha: 'b'.repeat(40) }, incident: null }
const rc = (task, m) => ({ task_id: task, merge_commit_sha: m })
const dec = (task, m, d = 'release_required') => ({ task_id: task, merge_commit_sha: m, decision: d })
const stopped = (h, id) => !!h.ledger.getSuspension(id) || st(h, id) === 'blocked'
const waitOf = (h, id) => JSON.stringify(h.ledger.getWait(id) ?? {})

test('planner (pure): an unreleased release_required merge of a completed, cancelled or blocked task is LISTED (carried) so the reader\'s completeness rule holds; released and later merges are not', () => {
  const tasks = [{ task_id: 'a', state: 'completed', production_required: false, cancelled: false }, { task_id: 'c', state: 'paused', production_required: true, cancelled: true }, { task_id: 'k', state: 'blocked', production_required: true, cancelled: false },
    { task_id: 'b', state: 'merged', production_required: true, cancelled: false }, { task_id: 'z', state: 'merged', production_required: true, cancelled: false }]
  const base = { receipts: [rc('a', M(1)), rc('c', M(2)), rc('k', M(3)), rc('b', M(4)), rc('z', M(5))], decisions: [dec('a', M(1)), dec('c', M(2)), dec('k', M(3)), dec('b', M(4)), dec('z', M(5), 'no_release_required')], releases: [], releaseTasks: [], tasks, production: prod, mergesInFlight: 0 }
  const p = planRelease(base); assert.equal(p.action, 'release'); assert.equal(p.target.sha, M(4)); assert.equal(p.target.anchor_task_id, 'b')
  assert.deepEqual(p.include.map((x) => x.task_id), ['a', 'c', 'k', 'b'], 'every unreleased release_required merge up to the target: pending (b) AND carried (a completed, c cancelled, k blocked); never the no-release merge z')
  assert.deepEqual(p.carried.map((x) => x.task_id), ['a', 'c', 'k'], 'carried members are reported separately: they are listed for completeness only and never transitioned')
  // already inside a verified-healthy release -> not carried again; inside a FAILED release -> still carried (it never reached production)
  const healthy = planRelease({ ...base, releases: [{ release_id: 'r0', kind: 'release', state: 'verified_healthy', target_sha: M(9) }], releaseTasks: [{ release_id: 'r0', task_id: 'a', merge_commit_sha: M(1) }] })
  assert.deepEqual(healthy.include.map((x) => x.task_id), ['c', 'k', 'b'])
  const failedRel = planRelease({ ...base, releases: [{ release_id: 'r0', kind: 'release', state: 'refused', target_sha: M(9) }], releaseTasks: [{ release_id: 'r0', task_id: 'a', merge_commit_sha: M(1) }] })
  assert.deepEqual(failedRel.include.map((x) => x.task_id), ['a', 'c', 'k', 'b'])
  // a merge AFTER the target is never a member (the reader would refuse it as outside the range)
  assert.deepEqual(releaseMembers(base, M(2)).include.map((x) => x.task_id), ['a', 'c'], 'members stop at the target')
  assert.deepEqual(releaseMembers(base, M(7)).include, [], 'an unknown target lists nothing')
  // a mobile / no-release merge is never listed: the reader only requires release_required ones
  assert.ok(!planRelease(base).include.some((x) => x.task_id === 'z'))
  // with nothing pending (only carried members) there is still no release: carried members never trigger one
  assert.equal(planRelease({ ...base, tasks: tasks.map((t) => ({ ...t, state: t.state === 'merged' ? 'completed' : t.state })) }).action, 'none')
})

test('F-2 end to end: a deployable change completed WITHOUT a release (production_required=false) no longer stalls the next release; it is listed, never transitioned, and the release completes', async () => {
  const h = await rh(); const a = api(h, 'a', NOREL)
  assert.ok((await h.drive({ until: until(h, a, 'completed'), maxRounds: 900 })).done, st(h, a))
  assert.equal(h.ledger.db.prepare('SELECT decision FROM release_decisions WHERE task_id=?').get(a).decision, 'release_required', 'deployable paths: the decision says release_required')
  assert.equal(h.ledger.db.prepare('SELECT COUNT(*) c FROM releases').get().c, 0, 'completed without a release (requester-settable acceptance)')
  const b = api(h, 'b'); const r = await h.drive({ until: () => st(h, b) === 'completed' || stopped(h, b), maxRounds: 1200 })
  assert.equal(st(h, b), 'completed', `b=${st(h, b)} susp=${h.ledger.getSuspension(b)?.cause} rounds=${r.rounds}`)
  const rel = h.ledger.db.prepare('SELECT * FROM releases').all(); assert.equal(rel.length, 1); assert.equal(rel[0].state, 'verified_healthy')
  const listed = h.ledger.db.prepare('SELECT task_id FROM release_tasks WHERE release_id=?').all(rel[0].release_id).map((x) => x.task_id).sort()
  assert.deepEqual(listed, [a, b].sort(), 'the carried task is listed (reader completeness) alongside the pending one')
  assert.equal(st(h, a), 'completed'); assert.equal(h.ledger.db.prepare("SELECT COUNT(*) c FROM task_events WHERE task_id=? AND to_state IN ('production_release','production_verification','production_incident')").get(a).c, 0, 'the carried task is never transitioned by the release')
  assert.equal(h.ledger.db.prepare("SELECT COUNT(*) c FROM outbox WHERE kind='completion' AND task_id=?").get(a).c, 1, 'and never completed twice')
  assert.equal(prodDispatches(h, 'production-release.yml').length, 1); assert.equal(ownerActions(h), 0)
  // the reader was not weakened: it still refuses a release whose listing omits a release_required merge in the range (RELEASE_TASKS_INCOMPLETE is a live refusal code)
  assert.match(String(h.release.constructor.prototype.admissionRefused), /RELEASE_TASKS_INCOMPLETE/); h.close()
})

test('F-2 adversarial: a carried task that is cancelled (state corrupted outside the P6 lifecycle) in the range is listed but is NEVER moved, completed or blocked by the release', async () => {
  const h = await rh(); const a = api(h, 'a'); const b = api(h, 'b')
  const realPlan = h.release.plan.bind(h.release); h.release.plan = async () => null // hold planning so the cancellation lands BEFORE any release is anchored on a
  assert.ok((await h.drive({ until: () => h.ledger.db.prepare('SELECT 1 FROM release_decisions WHERE task_id=?').get(a) && st(h, a) === 'merged', maxRounds: 900 })).done, `a=${st(h, a)}`)
  assert.equal(h.ledger.cancel(a).ok, false, 'the P6 lifecycle refuses cancellation after merge (d37-merge); here the flag is forced to model a corrupted/legacy ledger')
  h.ledger.db.prepare('UPDATE tasks SET cancelled=1 WHERE task_id=?').run(a); h.release.plan = realPlan
  const r = await h.drive({ until: () => st(h, b) === 'completed' || stopped(h, b), maxRounds: 1500 })
  assert.equal(st(h, b), 'completed', `b=${st(h, b)} a=${st(h, a)} ${JSON.stringify(h.ledger.getSuspension(b)?.cause)} rounds=${r.rounds}`)
  assert.equal(h.ledger.getTask(a).cancelled, 1); assert.equal(st(h, a), 'merged', 'a cancelled task is never completed, resumed or moved by the release')
  assert.ok(h.ledger.db.prepare('SELECT 1 FROM release_tasks rt JOIN releases r ON r.release_id=rt.release_id WHERE rt.task_id=? AND r.state=\'verified_healthy\'').get(a), 'its merged change shipped with the range, so it is listed')
  assert.equal(h.ledger.db.prepare("SELECT COUNT(*) c FROM outbox WHERE kind='completion' AND task_id=?").get(a).c, 0); h.close()
})

/** A planned release for task `b` plus an EARLIER, fully recorded release_required merge `c` the plan missed (the stale-plan case); rows are inserted exactly as the controller records them. */
async function staleHarness() {
  const h = await rh(); const b = api(h, 'b'); await h.drive({ until: () => h.ledger.db.prepare("SELECT 1 FROM releases WHERE state='planned'").get(), maxRounds: 900 })
  const rel = h.ledger.db.prepare("SELECT * FROM releases WHERE state='planned'").get(); assert.ok(rel, 'a release is planned')
  const c = api(h, 'c'); h.ledger.db.prepare("UPDATE tasks SET state='merged' WHERE task_id=?").run(c)
  const cm = 'c'.repeat(40)
  // D3.9 R-54: the amendment lists members by the reader's INDEPENDENT merge order. A real reader observation is taken, and the synthetic earlier merge `c` (which exists nowhere on the simulated remote) is ranked
  // before the real merge — the test targets the amendment logic, not the ordering (which has its own suite, d39-r54-merge-order).
  await h.release.refreshMergeOrder(b); h.release.mergeOrder.rank.set(cm, -1)
  h.ledger.db.prepare("INSERT INTO merge_receipts(task_id,pr_number,candidate_sha,candidate_tree,base_sha,merge_commit_sha,method,parents_json,merged_by,independent_actor,evidence_id,receipt_digest,observed_at,recorded_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)").run(c, 99, 'd'.repeat(40), 't', 'e'.repeat(40), cm, 'merge', '[]', 'patelrep-v3-merger[bot]', 0, 'ev-test-c', 'x', 1, 1)
  h.ledger.db.prepare("INSERT INTO release_decisions(task_id,merge_commit_sha,decision,classification_json,evidence_id,decided_at) VALUES (?,?,?,?,?,?)").run(c, cm, 'release_required', '{}', 'ev-test-cd', 1)
  return { h, b, c, rel, row: () => h.ledger.db.prepare('SELECT * FROM releases WHERE release_id=?').get(rel.release_id) }
}

test('F-2 bounded replan: a stale listing (an earlier release_required merge the plan missed) is AMENDED from the ledger\'s own facts, the old admission is dropped, and the amendment budget is durable', async () => {
  const { h, c, rel, row } = await staleHarness()
  assert.equal(h.ledger.db.prepare('SELECT COUNT(*) c FROM release_tasks WHERE release_id=?').get(rel.release_id).c, 1)
  h.ledger.setMeta(`release_admission:${rel.release_id}`, JSON.stringify({ stale: true }))
  const r1 = h.release.admissionRefused(row(), 'ISSUER.RELEASE_TASKS_INCOMPLETE'); assert.equal(r1.action, 'release_plan_amended')
  assert.deepEqual(h.ledger.db.prepare('SELECT task_id FROM release_tasks WHERE release_id=? ORDER BY rowid').all(rel.release_id).map((x) => x.task_id).includes(c), true, 'the missing member is now listed (append-only insert)')
  assert.equal(h.ledger.meta(`release_admission:${rel.release_id}`), null, 'the stale admission is dropped: the reader re-verifies the amended listing from scratch'); assert.equal(h.ledger.meta(`release_amend:${rel.release_id}`), '1')
  assert.equal(row().state, 'planned', 'amended in place: no new release identity, no effect')
  assert.equal(h.ledger.db.prepare("SELECT COUNT(*) c FROM recovery_history WHERE kind='release_plan_amended'").get().c, 1, 'recorded')
  // nothing is missing any more: the SECOND refusal is unresolvable -> refused + an observable owner block, never another silent re-plan
  const r2 = h.release.admissionRefused(row(), 'ISSUER.RELEASE_TASKS_INCOMPLETE'); assert.equal(r2.action, 'owner_blocked'); assert.equal(row().state, 'refused')
  h.close()
})

test('F-2 unresolvable: the amendment budget is spent -> the release is REFUSED with an owner block that names the cause (RELEASE_PLAN_INCOMPLETE_UNRESOLVABLE) on the live tasks only; completed members are never touched', async () => {
  const { h, b, c, rel, row } = await staleHarness()
  h.ledger.setMeta(`release_amend:${rel.release_id}`, String(RELEASE_DEFAULTS.maxPlanAmendments))
  const r = h.release.admissionRefused(row(), 'ISSUER.RELEASE_TASKS_INCOMPLETE'); assert.equal(r.action, 'owner_blocked'); assert.equal(row().state, 'refused')
  assert.equal(st(h, b), 'blocked'); assert.match(waitOf(h, b), /RELEASE_PLAN_INCOMPLETE_UNRESOLVABLE/); assert.equal(h.ledger.db.prepare('SELECT COUNT(*) c FROM release_tasks WHERE release_id=?').get(rel.release_id).c, 1, 'no amendment beyond the budget')
  assert.equal(h.ledger.db.prepare("SELECT COUNT(*) c FROM recovery_history WHERE kind='release_plan_unresolvable'").get().c, 1, 'recorded for the owner'); assert.ok(h.ledger.db.prepare("SELECT 1 FROM outbox WHERE kind='delivery_status' AND payload_json LIKE '%release_plan_unresolvable%'").get(), 'announced')
  // a release is never planned twice for one target: the refused identity stays, there is no hidden replan
  assert.equal(h.ledger.db.prepare('SELECT COUNT(*) c FROM releases').get().c, 1); void c
  // NOT_PLANNED (nothing amendable) takes the same observable path
  const g = await rh(); const x = api(g, 'x'); await g.drive({ until: () => g.ledger.db.prepare("SELECT 1 FROM releases WHERE state='planned'").get(), maxRounds: 900 })
  const rel2 = g.ledger.db.prepare("SELECT * FROM releases WHERE state='planned'").get(); assert.equal(g.release.admissionRefused(rel2, 'ISSUER.RELEASE_NOT_PLANNED_FOR_TASK').action, 'owner_blocked'); assert.equal(st(g, x), 'blocked'); g.close(); h.close()
})

test('F-2 stall escalation: a planner wait that outlives its bound is an OBSERVABLE owner block (once per stall); a forward fix in flight is not a stall; the stall clears when the plan moves', async () => {
  const h = await rh(); const b = api(h, 'b'); await h.drive({ until: () => h.ledger.db.prepare("SELECT 1 FROM releases WHERE state='planned'").get(), maxRounds: 900 })
  const rel = h.ledger.db.prepare("SELECT * FROM releases WHERE state='planned'").get()
  h.ledger.db.prepare("UPDATE releases SET state='refused' WHERE release_id=?").run(rel.release_id) // a spent identity for the only target: AWAITING_NEWER_TARGET, forever, until a newer merge
  await h.drive({ maxRounds: 6 }); assert.equal(st(h, b), 'merged'); assert.ok(h.ledger.meta('release_stall:RELEASE.AWAITING_NEWER_TARGET'), 'the stall clock started')
  h.clock.advance(RELEASE_DEFAULTS.releaseStallEscalationMs - 3600_000); await h.drive({ maxRounds: 6 }); assert.equal(st(h, b), 'merged', 'inside the bound: still a wait')
  // a forward fix in flight is a legitimate wait for a newer target
  const fix = api(h, 'fix'); h.ledger.db.prepare("INSERT INTO production_recoveries(recovery_id,release_id,failure_class,strategy,attempt,state,detail_json,created_at,updated_at) VALUES ('rcv-t',?,?,?,?,?,?,?,?)").run(rel.release_id, 'x', 'forward_fix', 1, 'started', JSON.stringify({ corrective_task: fix }), 1, 1)
  h.clock.advance(2 * 3600_000); await h.drive({ maxRounds: 6 }); assert.equal(st(h, b), 'merged', 'a forward fix in flight is not escalated')
  h.ledger.db.prepare("UPDATE production_recoveries SET state='failed' WHERE recovery_id='rcv-t'").run()
  h.clock.advance(2 * 3600_000); await h.drive({ maxRounds: 6 })
  assert.equal(st(h, b), 'blocked', 'beyond the bound: an owner block, not a silent wait'); assert.match(waitOf(h, b), /RELEASE_PLAN_STALLED:AWAITING_NEWER_TARGET/)
  assert.equal(h.ledger.db.prepare("SELECT COUNT(*) c FROM recovery_history WHERE kind='release_plan_stalled'").get().c, 1); assert.ok(h.ledger.db.prepare("SELECT 1 FROM outbox WHERE kind='delivery_status' AND payload_json LIKE '%release_plan_stalled%'").get())
  await h.drive({ maxRounds: 12 }); assert.equal(h.ledger.db.prepare("SELECT COUNT(*) c FROM recovery_history WHERE kind='release_plan_stalled'").get().c, 1, 'announced once, not on every tick')
  assert.equal(prodDispatches(h).length, 0, 'and nothing was deployed'); assert.equal(ownerActions(h), 0, 'the harness made no owner decision itself'); h.close()
})
