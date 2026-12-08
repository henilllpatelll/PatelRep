// D3.7 END-TO-END ACCEPTANCE (SIMULATED; P8 + P9 on disposable copies, P10 workflow mode simulated, derived forward-fix tasks enabled — all labelled test configuration).
// One initial feature request (+ a code dependent) travels: admission -> plan -> implementation (a failing first test run) -> verification -> publication -> a transient CI failure ->
// staging -> merge eligibility -> live re-validation -> merge with a LOST response -> receipt -> dependent unlocked -> release target -> a controller CRASH right after the production
// dispatch (uncertain) -> restart -> a COMPETING owner release -> post-release regression -> the existing automatic rollback -> recovery receipt -> forward fix -> re-entry release ->
// verified healthy -> terminal completion. Zero owner interventions, no duplicate merge or release, no unauthorized effect, no stale-candidate delivery, no false completion.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { WORKFLOWS } from '../orchestrator/release/release-contract.mjs'
import { rh, api, st, ghOps, prodDispatches, ownerActions, tmp } from './d37-helpers.mjs'

test('E2E: one request -> merged, released, regressed, recovered through the existing rollback, forward-fixed, verified healthy and COMPLETED — autonomously, with every effect exactly once', async () => {
  const root = tmp('dh37-e2e-')
  const gh = { ci: { default: ['fail_transient', 'pass'] }, logs: { fail_transient: 'npm ERR! network socket hang up' } }
  const scenario = { tests: [{ passed: false, fingerprint: 'unit:health' }, { passed: true }] }
  const prod = { deployPlan: ['regression', 'ok'] }
  let h = await rh({ root, gh, scenario, prod, p9: true, forwardFix: { derivedTasks: true } })
  const a = api(h, 'feature', { requirements: { text: 'API: room readiness summary endpoint', sim_path: 'apps/api/feature/summary.py' } })
  const b = api(h, 'dep', { requirements: { text: 'API: use the summary in the GM digest', sim_path: 'apps/api/dep/digest.py' }, dependencies: [{ task_id: a, requires: 'merged' }] })
  h.github.inject('merge_pull', 'lose_response')
  let crashed = false; let competing = false
  const onRound = () => { if (!competing && h.ledger.db.prepare("SELECT 1 FROM releases WHERE state='planned'").get()) { h.production.dispatch(WORKFLOWS.release, { release_sha: h.github.s.main, version_bump: 'patch' }, { actor: 'owner' }); competing = true } }
  h.github.inject('dispatch_workflow', 'crash_after')
  try { await h.drive({ until: () => st(h, a) === 'completed', maxRounds: 3000, onRound }) } catch (e) { assert.match(e.message, /SIM.CRASH_AFTER_EFFECT/); crashed = true }
  assert.ok(crashed, 'the controller crashed with a production dispatch in flight'); const clock = h.clock; h.close()
  h = await rh({ root, clock, gh, scenario, prod, p9: true, forwardFix: { derivedTasks: true } })
  const allDone = () => h.ledger.db.prepare("SELECT COUNT(*) c FROM tasks WHERE state<>'completed'").get().c === 0 && h.ledger.db.prepare("SELECT COUNT(*) c FROM tasks").get().c >= 3 // the forward fix too
  const r = await h.drive({ until: allDone, maxRounds: 5000 })
  const sus = [a, b].map((x) => h.ledger.getSuspension(x)?.cause ?? st(h, x))
  assert.ok(r.done, `A=${st(h, a)} B=${st(h, b)} ${JSON.stringify(sus)}`)
  const L = h.ledger; const hist = (id) => L.recoveryHistory(id).map((x) => x.kind)
  // every failure class happened, and was handled deterministically
  assert.ok(L.db.prepare('SELECT COUNT(*) c FROM test_runs WHERE task_id=? AND passed=0').get(a).c >= 1, 'implementation failure')
  assert.ok(ghOps(h, 'rerun_failed_jobs').length >= 1, 'transient CI failure re-run')
  assert.ok(L.db.prepare("SELECT 1 FROM remote_observations o JOIN action_intents i ON i.intent_id=o.intent_id WHERE i.action='merge_pull_request' AND o.state='present'").get(), 'lost merge response reconciled from a signed read')
  assert.ok(L.db.prepare("SELECT 1 FROM merge_receipts WHERE task_id=?").get(a) && L.db.prepare("SELECT 1 FROM merge_receipts WHERE task_id=?").get(b), 'both merged from verified receipts')
  assert.ok(hist(b).includes('dependency_base_aligned'), 'the dependent was unlocked by the verified merge and built on it')
  assert.ok(L.db.prepare("SELECT 1 FROM production_recoveries WHERE strategy='observe_existing_rollback' AND state='succeeded'").get(), 'recovered through the EXISTING rollback, observed')
  const fix = JSON.parse(L.db.prepare("SELECT detail_json FROM production_recoveries WHERE strategy='forward_fix'").get().detail_json).corrective_task
  assert.equal(st(h, fix), 'completed', 'the forward fix went through the full pipeline'); assert.ok(competing)
  // exactly once
  const merges = ghOps(h, 'merge_pull'); assert.equal(merges.length, L.db.prepare('SELECT COUNT(*) c FROM merge_receipts').get().c, 'one merge per merged task (no duplicate)')
  const v3rel = prodDispatches(h, 'production-release.yml').filter((o) => /^v3-rel-/.test(o.inputs.automation_source_run_id ?? '')); assert.equal(v3rel.length, L.db.prepare('SELECT COUNT(*) c FROM releases').get().c, 'one V3 release request per release identity, crash included')
  assert.equal(prodDispatches(h, 'production-rollback.yml').filter((o) => /^v3-rec-/.test(o.inputs.automation_source_run_id ?? '')).length, 0, 'no rollback of our own when the existing automation acts')
  // no false completion, no stale delivery, no owner
  const healthy = L.db.prepare("SELECT * FROM releases WHERE state='verified_healthy'").all(); assert.ok(healthy.length >= 1)
  for (const id of [a, b, fix]) assert.ok(L.db.prepare("SELECT 1 FROM release_tasks rt JOIN releases r ON r.release_id=rt.release_id WHERE rt.task_id=? AND r.state='verified_healthy'").get(id), `${id} completed only with a verified-healthy release containing it`)
  assert.equal(h.production.s.runtime.sha, healthy.at(-1).target_sha); assert.equal(h.production.s.runtime.health, 'ok')
  for (const m of L.db.prepare('SELECT * FROM merge_receipts').all()) assert.equal(m.candidate_sha, L.db.prepare('SELECT head_sha FROM tasks WHERE task_id=?').get(m.task_id).head_sha, 'every merge is of the exact final candidate')
  assert.equal(ownerActions(h), 0); assert.equal(L.db.prepare("SELECT COUNT(*) c FROM outbox WHERE kind='genuine_blocker'").get().c, 0)
  // bounded reasoning: sessions only for implementation / review work, never for polling, classification or recovery decisions
  const sessions = L.db.prepare('SELECT COUNT(*) c FROM executions').get().c; assert.ok(sessions <= 30, `reasoning sessions ${sessions}`)
  assert.ok(L.recoveryHistory(a).filter((x) => x.kind === 'production_recovery_started').every((x) => x.detail.reasoning_used === false))
  const report = { simulated: true, label: h.label, tasks: [a, b, fix].map((id) => ({ id, state: st(h, id) })), merges: merges.length, releases: L.db.prepare('SELECT release_id, state FROM releases').all(), recoveries: L.db.prepare('SELECT strategy, state FROM production_recoveries').all(), owner_interventions: 0, reasoning_sessions: sessions }
  assert.ok(report.tasks.every((t) => t.state === 'completed')); h.close()
})
