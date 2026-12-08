// D3.7 boundaries: worker / candidate / credential / protected-workflow refusals, cancellation after merge, delayed and crash-before effects, unverified included changes,
// restart during stabilization (SIMULATED; repository evaluator unless stated; P8 on a disposable copy in the harness).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { evaluate } from '../authority/evaluator.mjs'
import { buildPolicy, candidate, evidence as ev0, makeKeys, request, trustedFor } from './helpers.mjs'
import { rh, api, st, until, ghOps, toMergeEligible, tmp } from './d37-helpers.mjs'

test('authority refusals: a worker cannot merge, release or recover; a candidate cannot activate policy; credentials and protected production workflows are refused', () => {
  const keys = makeKeys(); const P = buildPolicy({ keys, activate: ['merge_pull_request', 'production_release', 'production_recovery', 'publish_candidate_branch', 'access_credential', 'promote_policy'] })
  const run = (a, id, over = {}, evd = []) => evaluate({ policy: P.policy, request: request(a, over), trusted: trustedFor(id), evidence: evd, now: Date.parse('2026-11-25T12:00:00Z') })
  for (const a of ['merge_pull_request', 'production_release', 'production_recovery']) assert.ok(run(a, 'implementer').reason_codes.includes('IDENTITY.NOT_PERMITTED:implementer'), `worker ${a}`)
  assert.ok(run('production_release', 'trusted_publisher').reason_codes.includes('IDENTITY.NOT_PERMITTED:trusted_publisher'), 'the publisher cannot release'); assert.ok(run('production_recovery', 'merger').reason_codes.includes('IDENTITY.NOT_PERMITTED:merger'), 'the merger cannot recover')
  assert.ok(run('promote_policy', 'implementer').reason_codes.includes('IDENTITY.NOT_PERMITTED:implementer'), 'a candidate cannot activate policy'); assert.equal(run('select_own_policy_revision', 'implementer').reason_codes[0], 'ACTION.PROHIBITED:select_own_policy_revision')
  assert.ok(run('access_credential', 'implementer', { params: { credential_scope: 'merge' } }).reason_codes.includes('IDENTITY.NOT_PERMITTED:implementer'), 'credential access refused to a worker')
  assert.ok(run('access_credential', 'trusted_publisher', { params: { credential_scope: 'merge' } }).reason_codes.includes('CREDENTIAL.SCOPE_NOT_PERMITTED'), 'the publisher cannot obtain the merge credential')
  assert.equal(run('expose_credentials_to_candidate_environment', 'orchestrator').reason_codes[0], 'ACTION.PROHIBITED:expose_credentials_to_candidate_environment')
  const wf = trustedFor('trusted_publisher', { candidate: candidate({ changes: [{ status: 'M', path: '.github/workflows/production-release.yml' }] }) })
  const d = evaluate({ policy: P.policy, request: request('publish_candidate_branch'), trusted: wf, evidence: [ev0('task_authority', { policy: P.policy, keys }), ev0('test_results', { policy: P.policy, keys })], now: Date.parse('2026-11-25T12:00:00Z') })
  assert.equal(d.decision, 'deny'); assert.ok(d.reason_codes.some((c) => /CONTROL_PLANE|PROTECTED_PATH|ROOT_OF_TRUST/.test(c)), 'a candidate editing the production workflow is refused')
})

test('cancellation never after merge; a DELAYED server-side merge and a crash before the effect are reconciled to exactly one merge', async () => {
  const h = await rh(); const a = api(h); await h.drive({ until: until(h, a, 'merged') })
  const c = h.ledger.cancel(a, { ownerActionId: 'owner-act-1' }); assert.equal(c.ok, false); assert.ok(c.problems.includes('TRANSITION.CANCEL_AFTER_MERGE')); h.close()
  const g = await rh(); const b = api(g, 'b'); await toMergeEligible(g, b); g.github.inject('merge_pull', 'delay_effect') // the remote applies it LATER than the client's failure
  assert.ok((await g.drive({ until: until(g, b, 'merged'), maxRounds: 400 })).done && st(g, b) === 'merged'); assert.equal(g.github.s.prs.filter((p) => p.merged).length, 1)
  assert.equal(g.ledger.db.prepare('SELECT COUNT(*) c FROM merge_receipts').get().c, 1); g.close()
  const root = tmp('dh37-cb-'); let k = await rh({ root }); const x = api(k, 'x'); await toMergeEligible(k, x); k.github.inject('merge_pull', 'crash_before')
  await assert.rejects(k.drive({ until: until(k, x, 'merged') }), /SIM.CRASH/); const clock = k.clock; k.close()
  k = await rh({ root, clock }); assert.ok((await k.drive({ until: until(k, x, 'merged'), maxRounds: 400 })).done && st(k, x) === 'merged'); assert.equal(ghOps(k, 'merge_pull').length, 1, 'absence proven by spaced reads after the dead process, then ONE merge'); k.close()
})

test('an UNVERIFIED change in the release range (a direct push to main) is never released: the reader refuses the admission and the owner decides; a restart during stabilization still completes', async () => {
  const h = await rh(); const a = api(h); h.github.advanceMain('9'.repeat(40)) // a commit on main that no verified PR produced
  await h.drive({ until: () => st(h, a) === 'blocked' || st(h, a) === 'completed', maxRounds: 900 })
  assert.equal(st(h, a), 'blocked'); assert.match(JSON.stringify(h.ledger.db.prepare("SELECT payload_json FROM outbox WHERE kind='genuine_blocker'").all()), /UNVERIFIED_INCLUDED_CHANGE/)
  assert.equal(h.production.s.ops.length, 0, 'nothing was dispatched to production'); h.close()
  const root = tmp('dh37-rs-'); let g = await rh({ root }); const b = api(g, 'b'); await g.drive({ until: until(g, b, 'production_verification'), maxRounds: 900 })
  const clock = g.clock; g.close(); g = await rh({ root, clock })
  assert.ok((await g.drive({ until: until(g, b, 'completed'), maxRounds: 400 })).done && st(g, b) === 'completed'); assert.equal(g.ledger.db.prepare('SELECT COUNT(*) c FROM releases').get().c, 1); g.close()
})

test('Opus review M1: a change merged OUTSIDE V3 (a gated human PR) in the release range is never deployed on V3 authority — owner decision', async () => {
  // a human-merged PR (not a V3 task) with green gates lands on main before V3's merge
  const g = await rh(); const b = api(g, 'b'); await toMergeEligible(g, b)
  const pr = g.github.s.prs.find((p) => p.number === g.ledger.delivery(b).pr_number); g.github.s.prs.push({ ...pr, number: 999, head_ref: 'human/feature', head_sha: '7'.repeat(40), merged: true, merge_commit_sha: '8'.repeat(40), author: 'owner' })
  for (const n of ['CI Gate', 'Staging Gate']) g.github.s.checks.push({ id: 1e6 + n.length, name: n, head_sha: '7'.repeat(40), app_id: 15368, conclusion: 'success', status: 'completed' })
  g.github.s.commits['7'.repeat(40)] = { parents: [g.github.s.main], tree: '6'.repeat(40) }; g.github.s.commits['8'.repeat(40)] = { parents: [g.github.s.main, '7'.repeat(40)], tree: '6'.repeat(40) }; g.github.s.main = '8'.repeat(40); g.github.save()
  await g.drive({ until: () => st(g, b) === 'blocked' || st(g, b) === 'completed', maxRounds: 900 })
  assert.equal(st(g, b), 'blocked'); assert.match(JSON.stringify(g.ledger.db.prepare("SELECT payload_json FROM outbox WHERE kind='genuine_blocker'").all()), /EXTERNAL_CHANGE_NOT_AUTHORIZED/); assert.equal(g.production.s.ops.length, 0); g.close()
})
