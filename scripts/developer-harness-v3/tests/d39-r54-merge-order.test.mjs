// D3.9 — D3.7 residual R-54: the release planner ordered merge receipts by the CONTROLLER'S recording time. A receipt recorded out of merge order (a delayed receipt, a lost response, or a hostile writer of the
// ledger) made the planner choose an OLDER commit as the target and list a member whose merge lies AFTER it, ending in an owner block (RELEASE_TASK_NOT_IN_RANGE). Now the order is a reader-SIGNED observation
// of main's first-parent chain (`observe_merge_order`, receipts the reader issued itself); without an independent order nothing is planned. SIMULATED: P8 test configuration, simulated GitHub / production.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { planRelease } from '../orchestrator/release/release-planner.mjs'
import { firstParentChain } from '../orchestrator/release/merge-lineage.mjs'
import { rh, api, st, stopped, prodDispatches } from './d37-helpers.mjs'

const one = (h, sql, ...a) => h.ledger.db.prepare(sql).get(...a)
const blocks = (h) => JSON.stringify(h.ledger.db.prepare("SELECT payload_json FROM outbox WHERE kind='genuine_blocker'").all())
const sha = (c) => c.repeat(40)

// ----------------------------------------------------------------------------------------- pure planner
const base = { decisions: [], releases: [], releaseTasks: [], production: { busy: false, runtime: { consistent: true } }, mergesInFlight: 0 }
const task = (id, state = 'merged') => ({ task_id: id, state, cancelled: false, production_required: true })
const rc = (id, m) => ({ task_id: id, merge_commit_sha: m })
const dec = (id, m) => ({ task_id: id, merge_commit_sha: m, decision: 'release_required' })

test('R-54 planner: with an independent order the target is the newest merge BY THAT ORDER (not by the order the receipts are listed), and without one nothing is planned', () => {
  const tasks = [task('a'), task('b')]; const decisions = [dec('a', sha('1')), dec('b', sha('2'))]
  const ordered = planRelease({ ...base, tasks, decisions, receipts: [rc('a', sha('1')), rc('b', sha('2'))], mergeOrder: { ok: true, unordered: [] } })
  assert.equal(ordered.action, 'release'); assert.equal(ordered.target.sha, sha('2')); assert.deepEqual(ordered.include.map((x) => x.task_id), ['a', 'b'])
  assert.deepEqual(planRelease({ ...base, tasks, decisions, receipts: [rc('a', sha('1')), rc('b', sha('2'))], mergeOrder: { ok: false, code: 'X', unordered: [] } }), { action: 'wait', code: 'RELEASE.MERGE_ORDER_UNAVAILABLE' })
  // a pending task whose receipt has no independent position is never silently dropped from the plan ...
  const stuck = planRelease({ ...base, tasks, decisions, receipts: [rc('b', sha('2'))], mergeOrder: { ok: true, unordered: ['a'] } }); assert.deepEqual(stuck, { action: 'wait', code: 'RELEASE.MERGE_ORDER_UNKNOWN' })
  // ... but a COMPLETED task with an unplaceable receipt never blocks forever
  assert.equal(planRelease({ ...base, tasks: [task('a', 'completed'), task('b')], decisions, receipts: [rc('b', sha('2'))], mergeOrder: { ok: true, unordered: ['a'] } }).action, 'release')
  assert.equal(planRelease({ ...base, tasks: [task('a')], decisions: [dec('a', sha('1'))], receipts: [], mergeOrder: { ok: true, unordered: ['a'] } }).code, 'RELEASE.MERGE_ORDER_UNKNOWN', 'only unordered pending tasks: still a wait, not "nothing pending"')
  assert.equal(planRelease({ ...base, tasks: [], decisions: [], receipts: [], mergeOrder: { ok: false, unordered: [] } }).code, 'RELEASE.NOTHING_PENDING', 'nothing pending: nothing to wait for even without an order')
})

test('R-54 firstParentChain: oldest first, bounded, cycle-safe', () => {
  const c = { [sha('3')]: { parents: [sha('2'), sha('f')] }, [sha('2')]: { parents: [sha('1')] }, [sha('1')]: { parents: [] } }
  assert.deepEqual(firstParentChain(c, sha('3')), [sha('1'), sha('2'), sha('3')]); assert.deepEqual(firstParentChain({ [sha('1')]: { parents: [sha('1')] } }, sha('1')), [sha('1')]); assert.deepEqual(firstParentChain(c, 'nope'), [])
})

// ----------------------------------------------------------------------------------------- reader + controller
async function twoMerged(o = {}) {
  const h = await rh(o); const a = api(h, 'a'); const b = api(h, 'b'); const realPlan = h.release.plan.bind(h.release); h.release.plan = async () => null // hold planning: both merge first
  const r = await h.drive({ until: () => st(h, a) === 'merged' && st(h, b) === 'merged', maxRounds: 1500 }); assert.ok(r.done, `a=${st(h, a)} b=${st(h, b)}`)
  return { h, a, b, release: () => { h.release.plan = realPlan } }
}
const receiptOf = (h, id) => one(h, 'SELECT * FROM merge_receipts WHERE task_id=?', id)

test('R-54 reader: observe_merge_order is a signed reader observation ranking the receipts IT issued by main\'s first-parent chain; a receipt it did not issue (forged store entry) is reported UNORDERED with its reason', async () => {
  const { h, a, b } = await twoMerged()
  const o = await h.delivery.observe('observe_merge_order', { task_id: a }, { task_id: a, subject: 'merge_order:main' }); assert.ok(o.ok, o.code); const d = o.observation.details
  assert.deepEqual(d.order.map((x) => x.merge_commit_sha), [receiptOf(h, a).merge_commit_sha, receiptOf(h, b).merge_commit_sha], 'a merged before b on main'); assert.ok(d.order[0].index < d.order[1].index); assert.deepEqual(d.unordered, [])
  // forge: the reader's own store entry for b's receipt loses its signature -> b has no independent position
  const s = h.issuers.delivery_verifier.store; const row = s.prepare("SELECT * FROM issued WHERE subject_key LIKE ?").get(`merge_receipt:${b}:%`); const env = JSON.parse(row.envelope_json); env.signature.value = Buffer.alloc(64, 7).toString('base64'); s.prepare('UPDATE issued SET envelope_json=? WHERE subject_key=?').run(JSON.stringify(env), row.subject_key)
  const o2 = await h.delivery.observe('observe_merge_order', { task_id: a }, { task_id: a, subject: 'merge_order:main' }); assert.deepEqual(o2.observation.details.unordered, [{ merge_commit_sha: receiptOf(h, b).merge_commit_sha, reason: 'RANGE_RECEIPT_NOT_ISSUED_BY_READER' }]); assert.equal(o2.observation.details.order.length, 1)
  h.close()
})

test('R-54 out-of-order recording: receipts RECORDED in the opposite order of the merges (a delayed receipt / a hostile writer) still give ONE coherent release at the newest merge with BOTH members, and both tasks complete (the recording-order planner chose the older commit and ended in an owner block)', async () => {
  const { h, a, b, release } = await twoMerged()
  const ra = receiptOf(h, a); const rb = receiptOf(h, b); assert.ok(ra.recorded_at <= rb.recorded_at)
  h.ledger.db.exec('DROP TRIGGER merge_receipts_append_only_u'); h.ledger.db.prepare('UPDATE merge_receipts SET recorded_at=? WHERE task_id=?').run(rb.recorded_at + 100_000, a) // test-only: model the inverted recording order
  assert.deepEqual(h.ledger.db.prepare('SELECT task_id FROM merge_receipts ORDER BY recorded_at, rowid').all().map((x) => x.task_id), [b, a], 'recording order is now b, a')
  release(); const r = await h.drive({ until: () => (st(h, a) === 'completed' && st(h, b) === 'completed') || stopped(h, a) || stopped(h, b), maxRounds: 2500 })
  assert.ok(r.done && st(h, a) === 'completed' && st(h, b) === 'completed', `a=${st(h, a)} b=${st(h, b)} ${blocks(h).slice(0, 300)}`)
  const rel = h.ledger.db.prepare("SELECT * FROM releases WHERE state='verified_healthy'").all(); assert.equal(rel.length, 1, 'one coherent release'); assert.equal(rel[0].target_sha, rb.merge_commit_sha, 'the target is the NEWEST merge on main, not the last-recorded receipt')
  assert.deepEqual(h.ledger.db.prepare('SELECT task_id FROM release_tasks WHERE release_id=? ORDER BY rowid').all(rel[0].release_id).map((x) => x.task_id).sort(), [a, b].sort())
  assert.equal(prodDispatches(h, 'production-release.yml').length, 1); assert.equal(prodDispatches(h, 'production-release.yml')[0].inputs.release_sha, rb.merge_commit_sha); assert.doesNotMatch(blocks(h), /RELEASE_TASK_NOT_IN_RANGE/); h.close()
})

test('R-54 no independent order -> no plan: while the reader cannot give the order nothing is planned or dispatched (never a fallback to recording order); when it can, the release proceeds', async () => {
  const { h, a, b, release } = await twoMerged(); release()
  const realObserve = h.delivery.observe.bind(h.delivery); let denied = true
  h.delivery.observe = (op, p, e) => (denied && op === 'observe_merge_order' ? { ok: false, code: 'GITHUB.RATE_LIMITED', reset_at: null } : realObserve(op, p, e))
  await h.drive({ until: () => false, maxRounds: 60 })
  assert.equal(h.ledger.db.prepare('SELECT COUNT(*) c FROM releases').get().c, 0, 'no release planned without an independent order'); assert.equal(prodDispatches(h, 'production-release.yml').length, 0); assert.equal(h.release.mergeOrder.ok, false)
  denied = false; const r = await h.drive({ until: () => st(h, a) === 'completed' && st(h, b) === 'completed' || stopped(h, a) || stopped(h, b), maxRounds: 2500 }); assert.ok(r.done && st(h, a) === 'completed' && st(h, b) === 'completed', `a=${st(h, a)} b=${st(h, b)}`); h.close()
})

test('R-54 unvouched receipt: a merged task whose receipt the reader cannot place (forged store entry) is owner-blocked once with the reader\'s reason after a few observations; nothing is dispatched on the strength of it', async () => {
  const { h, a, b, release } = await twoMerged()
  const s = h.issuers.delivery_verifier.store; const row = s.prepare("SELECT * FROM issued WHERE subject_key LIKE ?").get(`merge_receipt:${a}:%`); const env = JSON.parse(row.envelope_json); env.signature.value = Buffer.alloc(64, 7).toString('base64'); s.prepare('UPDATE issued SET envelope_json=? WHERE subject_key=?').run(JSON.stringify(env), row.subject_key)
  release(); await h.drive({ until: () => st(h, a) === 'blocked' || st(h, b) === 'blocked', maxRounds: 900 })
  assert.equal(st(h, a), 'blocked'); assert.match(blocks(h), /RELEASE_RANGE_NOT_VERIFIABLE:ISSUER\.RANGE_RECEIPT_NOT_ISSUED_BY_READER/); assert.equal(prodDispatches(h, 'production-release.yml').length, 0)
  assert.equal(one(h, "SELECT COUNT(*) c FROM recovery_history WHERE kind='release_merge_order_unknown'").c, 1, 'recorded once'); h.close()
})
