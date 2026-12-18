// D3.7-C/D/E/G release planning, the trusted release controller, production verification and release ownership (SIMULATED; P8 on a disposable copy; P10 workflow mode simulated).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { classifyChange, planRelease } from '../orchestrator/release/release-planner.mjs'
import { RELEASE_DEFAULTS, WORKFLOWS } from '../orchestrator/release/release-contract.mjs'
import { rh, api, docs, st, until, prodDispatches, ownerActions, intentsOf, tmp, AUTHORITY_CONFIG } from './d37-helpers.mjs'
import { PRE_W8_RELEASE_CONTRACT } from '../orchestrator/sim/release-harness.mjs'

test('planner (pure): docs/harness/tests need no release, API/web/migrations/unknown do, mobile is an owner decision; it waits for in-flight merges, busy or unknown production, and never re-uses a release identity', () => {
  assert.equal(classifyChange(['docs/x.md', 'scripts/developer-harness-v3/tests/a.test.mjs', 'README.md']).decision, 'no_release_required')
  assert.equal(classifyChange(['docs/x.md', 'apps/api/routers/a.py']).decision, 'release_required')
  assert.equal(classifyChange(['apps/web/app/page.tsx']).decision, 'release_required'); assert.equal(classifyChange(['supabase/migrations/300_x.sql']).decision, 'release_required')
  assert.equal(classifyChange(['packages/shared/x.ts']).decision, 'release_required', 'unknown = deployable (fail safe)'); assert.equal(classifyChange(['apps/mobile/app/x.tsx']).decision, 'mobile_distribution_required')
  const rc = (task, m) => ({ task_id: task, merge_commit_sha: m }); const tasks = [{ task_id: 't1', state: 'merged', production_required: true }, { task_id: 't2', state: 'merged', production_required: true }]
  const dec = [{ task_id: 't1', merge_commit_sha: '1'.repeat(40), decision: 'release_required' }, { task_id: 't2', merge_commit_sha: '2'.repeat(40), decision: 'release_required' }]
  const prod = { busy: false, runtime: { consistent: true, sha: 'b'.repeat(40) }, incident: null }
  const base = { receipts: [rc('t1', '1'.repeat(40)), rc('t2', '2'.repeat(40))], decisions: dec, releases: [], releaseTasks: [], tasks, production: prod, mergesInFlight: 0 }
  const p = planRelease(base); assert.equal(p.action, 'release'); assert.equal(p.target.sha, '2'.repeat(40), 'the NEWEST verified V3 merge, never the main tip'); assert.deepEqual(p.include.map((x) => x.task_id), ['t1', 't2'], 'one coherent release for both')
  assert.equal(planRelease({ ...base, mergesInFlight: 1 }).code, 'RELEASE.MERGE_IN_FLIGHT'); assert.equal(planRelease({ ...base, production: null }).code, 'RELEASE.PRODUCTION_STATE_UNKNOWN')
  assert.equal(planRelease({ ...base, production: { ...prod, busy: true } }).code, 'RELEASE.PRODUCTION_BUSY'); assert.equal(planRelease({ ...base, releases: [{ release_id: 'r', state: 'requested', target_sha: 'x' }] }).code, 'RELEASE.IN_PROGRESS')
  assert.equal(planRelease({ ...base, releases: [{ release_id: 'r', kind: 'release', state: 'recovered', target_sha: '2'.repeat(40) }] }).code, 'RELEASE.AWAITING_NEWER_TARGET')
  assert.equal(planRelease({ ...base, decisions: [dec[0]] }).code, 'RELEASE.DECISION_PENDING')
})

test('golden release: the exact target through the EXISTING production-release.yml; reader-signed admission and receipt; healthy only after stabilization + spaced health reads; production ownership released only when observed idle', async () => {
  const h = await rh(); const a = api(h)
  const r = await h.drive({ until: until(h, a, 'completed'), maxRounds: 900 }); assert.ok(r.done && st(h, a) === 'completed', st(h, a))
  const rel = h.ledger.db.prepare('SELECT * FROM releases').all(); assert.equal(rel.length, 1); assert.equal(rel[0].state, 'verified_healthy')
  const rc = h.ledger.db.prepare('SELECT * FROM merge_receipts WHERE task_id=?').get(a); assert.equal(rel[0].target_sha, rc.merge_commit_sha)
  const d = prodDispatches(h, 'production-release.yml'); assert.equal(d.length, 1, 'exactly one release request')
  // W8: under the owner-pinned P10 contract the request ALSO carries the reader-signed admission (artifact) and its validity bound (R-49); nothing else
  const { admission_valid_until: vu, admission_artifact: art, ...core } = d[0].inputs
  assert.deepEqual(core, { release_sha: rc.merge_commit_sha, version_bump: 'patch', automation_source_run_id: rel[0].request_id })
  assert.ok(/^\d+$/.test(vu) && typeof art === 'string' && art.length > 0, 'the P10 inputs are present'); assert.equal(JSON.parse(Buffer.from(art, 'base64').toString('utf8')).document.valid_until, Number(vu), 'the validity bound is the signed admission\'s')
  const run = h.production.s.runs.find((x) => x.workflow === WORKFLOWS.release); assert.equal(run.actor, 'patelrep-v3-releaser[bot]', 'dispatched with the releaser identity, not the publisher or merger')
  const pv = h.ledger.db.prepare("SELECT * FROM evidence WHERE evidence_type='production_verification'").get(); assert.ok(pv); assert.ok(pv.accepted_at - run.completed_at >= RELEASE_DEFAULTS.stabilizationWindowMs, 'never healthy from one request right after the deploy')
  for (const t of ['release_admission', 'release_receipt', 'release_decision', 'merge_receipt']) assert.equal(h.ledger.db.prepare('SELECT issuer_identity FROM evidence WHERE evidence_type=?').get(t)?.issuer_identity, 'delivery_verifier', t)
  assert.equal(h.ledger.db.prepare("SELECT state FROM release_reservations").get().state, 'released'); assert.match(h.ledger.db.prepare("SELECT release_basis FROM release_reservations").get().release_basis, /^observed_idle:/)
  assert.equal(h.production.s.runtime.sha, rc.merge_commit_sha); assert.equal(ownerActions(h), 0)
  assert.ok(h.ledger.db.prepare("SELECT COUNT(*) c FROM outbox WHERE kind='completion' AND task_id=?").get(a).c === 1)
  // NO FALSE COMPLETION below the controller: a production-required merged task cannot complete without a verified release containing it
  const b = api(h, 'b'); h.ledger.db.prepare("UPDATE tasks SET state='merged' WHERE task_id=?").run(b)
  assert.throws(() => h.ledger.db.prepare("INSERT INTO task_events(task_id,idempotency_id,event_digest,event_json,from_state,to_state,resulting_revision,at) VALUES (?,?,?,?,?,?,?,?)").run(b, 'i-x', 'd', '{}', 'merged', 'completed', 9, 1), /COMPLETION_WITHOUT_VERIFIED_OUTCOME/)
  assert.throws(() => h.ledger.db.prepare("INSERT INTO releases(release_id,kind,target_sha,anchor_task_id,request_id,plan_digest,state,created_at,updated_at) VALUES ('dup','release',?,?,'v3-rel-ffffffffffffffffffff','x','planned',1,1)").run(rel[0].target_sha, a), /UNIQUE/, 'one release identity per target')
  h.close()
})

// D3.9-F1 (doc 76 §4): the second half of this test asserted the PRE-P9 refusal under "the authoritative lifecycle". After the owner-authorized integration the repository lifecycle IS the P9 lifecycle, so that assertion described a
// state that no longer exists in the repository. It is kept as its own, labelled HISTORICAL test on the digest-verified pre-integration reconstruction (config `p8_pre_p9`: the historical P8 authority + the pre-P9 lifecycle), and the integrated behaviour is asserted separately.
test(`no-release outcome [${AUTHORITY_CONFIG}]: a docs-only merge completes WITHOUT any deployment evidence under the P9 lifecycle (the integrated lifecycle under the integrated configuration, the labelled P9 proposal reducer under a historical one), never a manufactured release`, async () => {
  const h = await rh({ p9: true }); const d = docs(h)
  assert.equal(h.ledger.proposal, AUTHORITY_CONFIG !== 'integrated', 'integrated: the repository lifecycle itself; historical: the labelled temp-only P9 reducer')
  assert.ok((await h.drive({ until: until(h, d, 'completed'), maxRounds: 600 })).done && st(h, d) === 'completed', st(h, d))
  assert.equal(h.ledger.db.prepare('SELECT decision FROM release_decisions WHERE task_id=?').get(d).decision, 'no_release_required'); assert.equal(prodDispatches(h).length, 0); assert.equal(h.ledger.db.prepare('SELECT COUNT(*) c FROM releases').get().c, 0)
  h.close()
})

test('no-release outcome [HISTORICAL p8_pre_p9, labelled]: under the PRE-P9 lifecycle (the D3.9 chain reversed on a digest-verified copy, with the historical P8 authority) a docs-only merge fails closed (technical suspension NO_RELEASE_COMPLETION_REQUIRES_P9), never a manufactured release', async () => {
  const g = await rh({ config: 'p8_pre_p9' }); const e = docs(g, 'e'); assert.match(g.label, /^P8_PROPOSAL_TEST_ACTIVATION\+PRE_P9_LIFECYCLE\(HISTORICAL\)/)
  await g.drive({ until: () => !!g.ledger.getSuspension(e) || st(g, e) === 'completed', maxRounds: 600 })
  assert.equal(g.ledger.getSuspension(e)?.cause, 'NO_RELEASE_COMPLETION_REQUIRES_P9'); assert.equal(st(g, e) === 'completed', false); assert.equal(prodDispatches(g).length, 0); g.close()
})

test('the CURRENT production workflow refuses a V3 request (no P10): refused before eligibility, production untouched, a terminal technical suspension — never another deployment path', async () => {
  const h = await rh({ prod: { v3Mode: false }, contract: PRE_W8_RELEASE_CONTRACT }); const a = api(h); // W8: the pre-P10 workflows are modelled with the pre-W8 contract, explicitly
  const before = h.production.s.runtime.sha
  await h.drive({ until: () => !!h.ledger.getSuspension(a) || st(h, a) === 'completed', maxRounds: 900 })
  const ev = Object.values(h.production.s.artifacts).map((x) => x['production-release-evidence']).find(Boolean)
  assert.equal(ev.disposition, 'refused_before_release_eligibility'); assert.equal(ev.refusal, 'PROVENANCE_REFUSED'); assert.equal(h.production.s.runtime.sha, before, 'production unchanged')
  assert.match(h.ledger.getSuspension(a).cause, /RELEASE_WORKFLOW_REFUSED_V3_REQUEST/); assert.equal(h.ledger.getSuspension(a).disposition, 'terminal')
  assert.equal(prodDispatches(h, 'production-release.yml').length, 1, 'one request, no retry around a refusal'); assert.equal(prodDispatches(h, 'production-rollback.yml').length, 0); h.close()
})

test('two merged tasks -> ONE coherent release; a competing foreign production run makes V3 wait; a lost dispatch response + restart reconcile to the ONE run; nothing is released twice', async () => {
  const root = tmp('dh37-rel2-'); let h = await rh({ root }); const a = api(h, 'a'); const b = api(h, 'b')
  let foreign = false; let crashed = false
  const onRound = () => {
    if (!foreign && st(h, a) === 'merged' && st(h, b) !== 'merged') { h.production.dispatch(WORKFLOWS.release, { release_sha: h.github.s.main, version_bump: 'patch' }, { actor: 'owner' }); foreign = true } // a competing owner release
  }
  h.github.inject('dispatch_workflow', 'crash_after')
  try { await h.drive({ until: () => ['completed'].includes(st(h, a)) && st(h, b) === 'completed', maxRounds: 1500, onRound }) } catch (e) { assert.match(e.message, /SIM.CRASH_AFTER_EFFECT/); crashed = true }
  assert.ok(crashed, 'the controller died right after the production dispatch landed'); const clock = h.clock; h.close()
  h = await rh({ root, clock }); const r = await h.drive({ until: () => st(h, a) === 'completed' && st(h, b) === 'completed', maxRounds: 1500 })
  assert.ok(r.done, `${st(h, a)} ${st(h, b)} ${JSON.stringify(h.ledger.getSuspension(a)?.cause ?? h.ledger.getSuspension(b)?.cause ?? null)}`)
  const v3 = prodDispatches(h, 'production-release.yml').filter((o) => /^v3-rel-/.test(o.inputs.automation_source_run_id ?? '')); const rels = h.ledger.db.prepare("SELECT * FROM releases WHERE state='verified_healthy'").all()
  assert.equal(v3.length, h.ledger.db.prepare('SELECT COUNT(*) c FROM releases').get().c, 'one V3 dispatch per release identity (no duplicate after the crash)')
  assert.ok(rels.length >= 1); assert.ok(h.ledger.db.prepare('SELECT COUNT(DISTINCT task_id) c FROM release_tasks rt JOIN releases r ON r.release_id=rt.release_id WHERE r.state=\'verified_healthy\'').get().c === 2, 'both tasks are in a verified release')
  assert.ok(intentsOf(h, 'production_release').every((i) => ['reconciled_succeeded', 'succeeded'].includes(i.status))); assert.equal(ownerActions(h), 0); h.close()
})

test('an uncertain production dispatch is NEVER concluded absent by time: it is retained, production stays owned (unresolved), nothing is re-dispatched', async () => {
  const h = await rh({ contract: PRE_W8_RELEASE_CONTRACT }); const a = api(h); h.github.inject('dispatch_workflow', 'timeout_before') // W8: without the P10 fence (pre-W8 contract, explicit); the request never reached the remote, but the client cannot know that
  await h.drive({ until: () => intentsOf(h, 'production_release').some((i) => i.status === 'uncertain'), maxRounds: 900 })
  h.clock.advance(RELEASE_DEFAULTS.unresolvedEffectAfterMs + 3600_000); await h.drive({ maxRounds: 40 })
  const i = intentsOf(h, 'production_release'); assert.equal(i.length, 1); assert.equal(i[0].status, 'uncertain', 'still uncertain after 7 h: no conclusive non-execution signal exists')
  assert.equal(prodDispatches(h).length, 0, 'and nothing was dispatched again'); assert.ok(h.ledger.meta(`unresolved_effect:${i[0].intent_id}`), 'retained as an unresolved server-side effect')
  assert.equal(h.ledger.db.prepare("SELECT state FROM release_reservations").get().state, 'unresolved', 'production stays owned — never released by a timeout')
  // D3.9 R-49 (intentional, stronger): the stall is no longer SILENT — the task is owner-blocked PRODUCTION_EFFECT_UNRESOLVED (once); it was previously left `merged` with no signal at all. Everything above is unchanged.
  assert.equal(st(h, a), 'blocked'); assert.match(JSON.stringify(h.ledger.db.prepare("SELECT payload_json FROM outbox WHERE kind='genuine_blocker'").all()), /PRODUCTION_EFFECT_UNRESOLVED/); h.close()
})
