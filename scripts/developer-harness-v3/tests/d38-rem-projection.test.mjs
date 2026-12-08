// D3.8 remediation Workstream E — projection and truthful reporting (C-M5 verdict vs freshness, C-L7 owner_hold, C-L1 release health). SIMULATED: temp ledgers, fixture clocks.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { ownerHarness, opsHarness, api, st } from './d38-helpers.mjs'
import { verdictOutcome } from '../ops/projection/tasks.mjs'

/** Insert an evidence row exactly as the projection reads it (no signature needed: the projection reads rows, it never verifies or accepts). */
function evidence(h, taskId, over = {}) {
  const t = h.ledger.getTask(taskId); const n = h.ledger.db.prepare('SELECT COUNT(*) c FROM evidence').get().c; const id = over.id ?? `ev-rem-${n}`
  const payload = { evidence_id: id, evidence_type: over.type ?? 'independent_review', verdict: 'verdict' in over ? over.verdict : 'pass', findings: over.findings ?? [], ...(over.payload ?? {}) }
  h.ledger.db.prepare('INSERT INTO evidence(evidence_id,task_id,evidence_type,issuer_identity,nonce,idempotency_id,payload_digest,envelope_json,candidate_sha,tree_digest,policy_revision,fencing_token,expires_at,accepted_at,invalidated_at,consumed_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
    .run(id, taskId, payload.evidence_type, 'review_gate', `nonce-${id}`, `idem-${id}`, 'pd', JSON.stringify({ payload }), over.candidate ?? null, null, t.policy_revision ?? 'p'.repeat(64), t.fencing_token, h.clock.now() + (over.ttl ?? 3600_000), h.clock.now(), over.invalidated ? h.clock.now() : null, null)
  return id
}
const ev = (d, id) => d.verification.evidence.find((e) => e.evidence_id === id)

test('C-M5 evidence: FRESHNESS, APPLICABILITY and VERDICT are separate; a valid, current, FAILING document is never shown as satisfying approval; findings_open is explicit; stale / invalidated / other-candidate / unknown stay distinguishable', async () => {
  const h = await opsHarness({ config: 'authoritative_test' }); const a = api(h, 'ev')
  const ok = evidence(h, a, { verdict: 'pass' })
  const fail = evidence(h, a, { verdict: 'fail', type: 'security_review' })
  const open = evidence(h, a, { verdict: 'pass', type: 'ci_gate', findings: [{ severity: 'high', resolved: false, id: 'f1' }] })
  const resolved = evidence(h, a, { verdict: 'pass', type: 'staging_gate', findings: [{ severity: 'critical', resolved: true, id: 'f2' }, { severity: 'low', resolved: false, id: 'f3' }] })
  const unknown = evidence(h, a, { verdict: 'maybe', type: 'merge_receipt' })
  const noVerdict = evidence(h, a, { verdict: undefined, type: 'test_run' })
  const inval = evidence(h, a, { verdict: 'pass', type: 'release_gate', invalidated: true })
  const expired = evidence(h, a, { verdict: 'pass', type: 'review_gate', ttl: -1000 })
  const other = evidence(h, a, { verdict: 'pass', type: 'tests_gate', candidate: 'c'.repeat(40) })
  const d = h.projection.task(a)
  const row = (id) => ev(d, id)
  assert.deepEqual([row(ok).freshness, row(ok).outcome, row(ok).counts_as_approval, row(ok).applicability], ['fresh', 'satisfying', true, 'not_candidate_bound'])
  // the original defect: `current: true` for a fresh document whose verdict is FAIL, which the dashboard rendered green
  assert.deepEqual([row(fail).freshness, row(fail).current, row(fail).outcome, row(fail).counts_as_approval, row(fail).satisfying], ['fresh', true, 'fail', false, false])
  assert.deepEqual([row(open).outcome, row(open).counts_as_approval], ['findings_open', false], 'pass with an unresolved high finding is NOT approval and says why')
  assert.deepEqual([row(resolved).outcome, row(resolved).counts_as_approval], ['satisfying', true], 'a resolved critical and an open low do not block')
  assert.deepEqual([row(unknown).outcome, row(noVerdict).outcome], ['unknown', 'unknown']); assert.equal(row(unknown).counts_as_approval, false)
  assert.deepEqual([row(inval).freshness, row(inval).outcome, row(inval).counts_as_approval, row(inval).current], ['invalidated', 'satisfying', false, false], 'a satisfying verdict that is no longer fresh is NOT approval')
  assert.deepEqual([row(expired).freshness, row(expired).counts_as_approval], ['expired', false])
  assert.deepEqual([row(other).applicability, row(other).counts_as_approval], ['other_candidate', false], 'evidence for another candidate never counts for this one')
  for (const x of [ok, fail, open, resolved, unknown, noVerdict, inval, expired, other]) assert.equal(typeof row(x).counts_as_approval, 'boolean')
  assert.equal(verdictOutcome(null), 'unknown'); assert.equal(verdictOutcome({ verdict: 'pass', findings: [{ severity: 'critical' }] }), 'findings_open')
  // surfaces: the page and the Telegram text name the failing verdict explicitly
  const { P } = await import('../ops/dashboard/pages.mjs'); const page = P.task(h.projection.task(a)); assert.match(page, /counts as approval/); assert.match(page, />fail</); assert.match(page, /findings_open/)
  const { render } = await import('../ops/telegram/render.mjs'); const text = render.task(createRemote(h).task(a)); assert.match(text, /evidence APPROVING: .*independent_review/); assert.match(text, /evidence current but NOT approving: .*fail/)
  h.close()
})
function createRemote(h) { return h.projection.constructor === Object ? h.projection : h.projection } // remote text only drops requirement text; evidence is identical

test('C-L7 owner_hold: a task that moved from blocked to another recoverable state (pause, waiting_*) keeps its sticky owner hold; it is still listed as a genuine owner blocker AND can now be resolved by the authenticated unblock (it was a dead end: neither the challenge nor engine.ownerResolve accepted it)', async () => {
  const h = await ownerHarness(); const L = h.ledger
  const a = api(h, 'hold1'); h.block(a); assert.equal(L.getTask(a).lifecycle.owner_hold, true)
  assert.equal(L.pause(a).ok, true); assert.equal(st(h, a), 'paused'); assert.equal(L.getTask(a).lifecycle.owner_hold, true, 'the reducer keeps the hold across the hop (its documented invariant)')
  const b = api(h, 'hold2'); h.block(b); assert.equal(L.transition(b, 'waiting_resources', { reason_code: 'HOST_UNRESPONSIVE' }).ok, true); assert.equal(L.getTask(b).lifecycle.owner_hold, true)
  const listed = h.projection.blockers().genuine_owner_blockers.map((x) => [x.task_id, x.state, x.reason]); assert.deepEqual(listed.map((x) => x[1]).sort(), ['paused', 'waiting_resources'])
  assert.equal(h.projection.task(a).lifecycle.owner_hold, true); assert.equal(h.projection.task(a).owner.reason, 'OWNER_AUTH_EXPIRED')
  // the invariant that makes the leave-by-itself divergence unreachable: nothing but an owner action clears the hold (no owner_action_id => refused, whatever the target)
  assert.deepEqual(L.transition(a, L.resumeTarget(a)).problems, ['TRANSITION.OWNER_ACTION_REQUIRED']); assert.equal(st(h, a), 'paused')
  assert.deepEqual(h.engine.ownerResolve(a, 'bare').problems, ['EVENT.OWNER_ACTION_UNVERIFIED'])
  // before the fix: ['OWNER.TASK_NOT_BLOCKED:paused'] and ['TASK.NOT_BLOCKED']. Now the held task is resolvable ONLY through the authenticated decision, with no new lifecycle transition
  for (const t of [a, b]) { const c = h.ask(t, 'unblock'); assert.ok(c.ok, JSON.stringify(c.problems)); assert.match(c.text, /UNBLOCK/); const r = h.od.submit(h.sign(c).envelope); assert.equal(r.applied, true); assert.equal(L.getTask(t).lifecycle.owner_hold, false); assert.equal(st(h, t), 'submitted') }
  assert.deepEqual(h.projection.blockers().genuine_owner_blockers, []); h.close()
})

test('C-L1 release health: a RECOVERED (rolled-back) release is never shown as verified healthy and the task is not independently verified; a healthy release is; every release state maps to a distinct, honest production state', async () => {
  const { RELEASE_HEALTH, releaseHealthOf } = await import('../ops/projection/delivery.mjs')
  assert.deepEqual(Object.keys(RELEASE_HEALTH).sort(), ['failed', 'planned', 'recovered', 'recovering', 'recovery_required', 'refused', 'released', 'requested', 'stabilizing', 'suspended', 'unhealthy', 'verified_healthy'])
  assert.equal(RELEASE_HEALTH.verified_healthy, 'released_verified_healthy'); assert.equal(Object.entries(RELEASE_HEALTH).filter(([, v]) => v === 'released_verified_healthy').length, 1, 'ONLY verified_healthy is verified healthy')
  assert.notEqual(RELEASE_HEALTH.recovered, RELEASE_HEALTH.verified_healthy); assert.deepEqual([RELEASE_HEALTH.unhealthy, RELEASE_HEALTH.recovering, RELEASE_HEALTH.failed], ['incident_detected', 'recovery_requested', 'unknown_unverified'])
  void releaseHealthOf
  // a post-release regression with the existing automatic rollback: production is restored, the task never completes, the owner decides (d37-recovery scenario)
  const bad = await opsHarness({ prod: { deployPlan: ['regression'] } }); const a = api(bad, 'reg')
  await bad.drive({ until: () => st(bad, a) === 'blocked' || st(bad, a) === 'completed', maxRounds: 900 }); assert.equal(st(bad, a), 'blocked')
  const rel = bad.projection.releases(); const r0 = (Array.isArray(rel) ? rel : rel.releases)[0]; assert.equal(r0.state, 'recovered'); assert.equal(r0.verification.healthy, false, 'recovery succeeded, but nothing verified the CHANGE healthy')
  assert.ok(['recovered_rolled_back', 'forward_fix_pending'].includes(r0.verification.health), r0.verification.health)
  const c = bad.projection.task(a).verification.completion; assert.equal(c.release_verified_healthy, false); assert.equal(c.release_recovered_not_verified, true); assert.equal(c.independently_verified, false); assert.ok(c.release_health.some((x) => /recovered_rolled_back|forward_fix_pending/.test(x.health)))
  bad.close()
  const good = await opsHarness({}); const b = api(good, 'ok'); await good.drive({ until: () => st(good, b) === 'completed', maxRounds: 900 }); assert.equal(st(good, b), 'completed')
  const r1 = (() => { const x = good.projection.releases(); return (Array.isArray(x) ? x : x.releases)[0] })(); assert.deepEqual([r1.state, r1.verification.healthy, r1.verification.health], ['verified_healthy', true, 'released_verified_healthy'])
  const c1 = good.projection.task(b).verification.completion; assert.deepEqual([c1.independently_verified, c1.release_verified_healthy, c1.release_recovered_not_verified], [true, true, false]); good.close()
})
