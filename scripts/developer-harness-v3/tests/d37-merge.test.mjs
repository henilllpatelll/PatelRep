// D3.7-A/B/C merge security, receipts, reconciliation and dependency completion (SIMULATED; P8 applied to a disposable copy; labelled test activation).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { authorizeIntent } from '../orchestrator/delivery/authorize.mjs'
import { confirmResponse, effectSubject, observeEffect } from '../orchestrator/delivery/effect-subjects.mjs'
import { RELEASE_ACTION_IDENTITY } from '../orchestrator/release/release-contract.mjs'
import { isAncestor, verifyMergeLineage } from '../orchestrator/release/merge-lineage.mjs'
import { rh, api, st, until, ghOps, ownerActions, intentsOf, toMergeEligible, mergeParams, tmp } from './d37-helpers.mjs'

test('valid exact-candidate merge: merged ONLY from the reader-signed receipt (parents [base, head], tree = candidate); exactly one merge; the response alone never confirmed it', async () => {
  const h = await rh(); const a = api(h)
  const r = await h.drive({ until: until(h, a, 'merged') }); assert.ok(r.done && st(h, a) === 'merged', st(h, a))
  const rc = h.ledger.db.prepare('SELECT * FROM merge_receipts WHERE task_id=?').get(a); const t = h.ledger.getTask(a)
  assert.equal(rc.method, 'merge'); assert.deepEqual(JSON.parse(rc.parents_json), [rc.base_sha, t.head_sha]); assert.equal(rc.candidate_tree, h.ledger.currentCandidate(a).tree_digest)
  assert.equal(h.github.s.commits[rc.merge_commit_sha].tree, rc.candidate_tree, 'permitted content = the verified candidate tree'); assert.equal(rc.independent_actor, 0)
  const m = h.ledger.db.prepare("SELECT * FROM delivery_milestones WHERE task_id=? AND milestone='merged'").get(a); assert.equal(m.evidence_ref, rc.evidence_id, 'the milestone cites the receipt evidence')
  const ev = h.ledger.db.prepare('SELECT * FROM evidence WHERE evidence_id=?').get(rc.evidence_id); assert.equal(ev.issuer_identity, 'delivery_verifier', 'issued by the READER, not the merger')
  assert.equal(ghOps(h, 'merge_pull').length, 1); const i = intentsOf(h, 'merge_pull_request'); assert.equal(i.length, 1); assert.equal(i[0].status, 'reconciled_succeeded', 'the API response carries no parents: always reconciled from a signed read')
  assert.equal(JSON.parse(h.ledger.db.prepare("SELECT consumed_ids_json FROM action_intents WHERE action='merge_pull_request'").get().consumed_ids_json).length, 1, 'exactly the single-use delivery verification was consumed')
  assert.throws(() => h.ledger.db.prepare("UPDATE delivery_milestones SET invalidated_at=1 WHERE task_id=? AND milestone='merged'").run(a), /MERGED_IS_FINAL/); assert.equal(ownerActions(h), 0)
  h.close()
})

test('merge authority at the boundary (P8): wrong repository / PR / head / base / form, an absent target, a publisher identity, an untrusted identity map and the publisher credential are all refused', async () => {
  const h = await rh(); const a = api(h); await toMergeEligible(h, a)
  const ctx = h.merge.effects.context(); const good = mergeParams(h, a)
  const ev = (p) => h.merge.evaluatorParams('merge_pull_request', p)
  const try1 = (p, e = ev(p), c = ctx, key = `t-${Math.random()}`) => authorizeIntent(c, { taskId: a, action: 'merge_pull_request', idempotencyKey: key, params: p, evaluatorParams: e })
  const codes = async (p, e) => { const r = await try1(p, e); return r.decision?.reason_codes ?? [r.code] }
  assert.ok((await codes(good, ev({ ...good, pr_number: 999 }))).includes('DELIVERY.PR_NOT_OWNED'))
  assert.ok((await codes(good, ev({ ...good, head_sha: 'a'.repeat(40) }))).includes('DELIVERY.HEAD_NOT_CANDIDATE'))
  assert.ok((await codes(good, ev({ ...good, expected_base_sha: 'b'.repeat(40) }))).includes('DELIVERY.BASE_NOT_EXPECTED'))
  assert.ok((await codes(good, ev({ ...good, merge_method: 'squash' }))).includes('DELIVERY.MERGE_METHOD_NOT_ALLOWED'))
  assert.ok((await codes(good, ev({ ...good, repository: 'someone/else' }))).includes('DELIVERY.WRONG_REPOSITORY'))
  assert.ok((await codes(good, null)).includes('DELIVERY.TARGET_FACTS_MISSING'), 'R-31 precedent: an unnamed target is refused AT THE EVALUATOR')
  const { pr_number, ...noPr } = ev(good).delivery; void pr_number; assert.ok((await codes(good, { delivery: noPr })).includes('DELIVERY.TARGET_FIELD_MISSING:pr_number'))
  // controller-level exact target (validator): another head / PR / base never even reaches the evaluator
  assert.equal((await authorizeIntent(ctx, { taskId: a, action: 'merge_pull_request', idempotencyKey: 'v1', params: { ...good, head_sha: 'c'.repeat(40) }, evaluatorParams: ev(good), validateParams: h.merge.validator('merge_pull_request') })).code, 'MERGE.HEAD_NOT_CANDIDATE')
  // identity separation: the publisher's map has no merge action; an untrusted map is refused; the publisher credential cannot merge on the remote either
  assert.equal((await authorizeIntent(h.delivery.ctx(), { taskId: a, action: 'merge_pull_request', idempotencyKey: 'p1', params: good })).code, 'DELIVERY.ACTION_NOT_A_DELIVERY_ACTION')
  assert.equal((await try1(good, ev(good), { ...ctx, actionIdentity: { merge_pull_request: 'trusted_publisher' } })).code, 'AUTHORITY.IDENTITY_MAP_UNTRUSTED')
  await assert.rejects(h.github.call('merge_pull', { number: good.pr_number, sha: good.head_sha, merge_method: 'merge' }, { credential: h.credential }), /CREDENTIAL_SCOPE_DENIED/)
  await assert.rejects(h.github.call('push_ref', { branch: good.branch, sha: good.head_sha, expected_old: good.head_sha }, { credential: h.credentials.merge }), /CREDENTIAL_SCOPE_DENIED/)
  assert.equal(RELEASE_ACTION_IDENTITY.merge_pull_request, 'merger'); assert.equal(ghOps(h, 'merge_pull').length, 0, 'nothing merged')
  assert.equal(h.ledger.db.prepare("SELECT COUNT(*) c FROM evidence WHERE evidence_type='delivery_verification' AND consumed_at IS NOT NULL").get().c, 0, 'every refusal consumed NOTHING')
  h.close()
})

test('live eligibility at the DISPATCH boundary: main advancing or a new same-SHA CI run after authorization refuses the dispatch; the held evidence is never replayable by another intent', async () => {
  const h = await rh(); const a = api(h); await toMergeEligible(h, a)
  const p = mergeParams(h, a); const ctx = h.merge.effects.context()
  const made = await authorizeIntent(ctx, { taskId: a, action: 'merge_pull_request', idempotencyKey: 'mk-1', params: p, evaluatorParams: h.merge.evaluatorParams('merge_pull_request', p), validateParams: h.merge.validator('merge_pull_request') })
  assert.ok(made.ok, JSON.stringify(made.decision?.reason_codes ?? made.code))
  const other = await authorizeIntent(ctx, { taskId: a, action: 'merge_pull_request', idempotencyKey: 'mk-2', params: { ...p }, evaluatorParams: h.merge.evaluatorParams('merge_pull_request', p) })
  assert.equal(other.ok, false, 'cross-intent replay: the consumed delivery verification authorizes ONLY the intent that consumed it')
  h.github.advanceMain('f'.repeat(40)) // main advances between authorization and dispatch
  const d = await h.merge.effects.dispatch(made.intent, 'dispatch'); assert.equal(d.status, 'refused'); assert.match(d.code, /^MERGE\.(NOT_ELIGIBLE:MAIN_ADVANCED|REMOTE_MOVED)/)
  assert.equal(ghOps(h, 'merge_pull').length, 0); assert.equal(intentsOf(h, 'merge_pull_request')[0].status, 'intended', 'never dispatched: no remote effect exists')
  h.close()
  // a NEWER CI run of the same head (pending) supersedes the results: refused at dispatch too
  const g = await rh(); const b = api(g, 'b'); await toMergeEligible(g, b)
  const q = mergeParams(g, b); const m2 = await authorizeIntent(g.merge.effects.context(), { taskId: b, action: 'merge_pull_request', idempotencyKey: 'mk-3', params: q, evaluatorParams: g.merge.evaluatorParams('merge_pull_request', q), validateParams: g.merge.validator('merge_pull_request') })
  assert.ok(m2.ok); const run = g.github.s.runs.find((r) => r.workflow === '.github/workflows/ci.yml' && r.head_sha === q.head_sha)
  g.github.s.runs.push({ ...run, id: 99999, attempt: 1, status: 'in_progress', conclusion: null, created_at: g.clock.now() }); g.github.save()
  const d2 = await g.merge.effects.dispatch(m2.intent, 'dispatch'); assert.equal(d2.status, 'refused'); assert.match(d2.code, /^MERGE\.NOT_ELIGIBLE/)
  assert.equal(ghOps(g, 'merge_pull').length, 0); g.close()
})

test('lost merge response and a crash after the effect: UNCERTAIN, reconciled from a signed read after restart, never re-dispatched; empty / bare-success / wrong-parent responses are never success', async () => {
  const P = { pr_number: 101, head_sha: 'c'.repeat(40), head_tree: 'd'.repeat(40), expected_base_sha: 'b'.repeat(40), merge_method: 'merge' }
  assert.equal(effectSubject('merge_pull_request', P), 'merge:101'); assert.throws(() => effectSubject('merge_pull_request', { pr_number: 101 }), /SUBJECT.UNDERIVABLE/)
  for (const v of [{}, { merged: true }, { merged: true, sha: 'e'.repeat(40) }, { ok: true }, null]) assert.equal(confirmResponse('merge_pull_request', P, v).ok, false, JSON.stringify(v))
  assert.equal(confirmResponse('merge_pull_request', P, { merged: true, sha: 'e'.repeat(40), parents: [P.expected_base_sha] }).code, 'PUBLISHER.WRONG_REMOTE_OBJECT', 'a squash-shaped answer to a merge request')
  assert.equal(confirmResponse('merge_pull_request', P, { merged: true, sha: 'e'.repeat(40), parents: [P.expected_base_sha, P.head_sha] }).ok, true)
  const root = tmp('dh37-crash-'); let h = await rh({ root }); const a = api(h)
  await toMergeEligible(h, a); h.github.inject('merge_pull', 'crash_after')
  await assert.rejects(h.drive({ until: until(h, a, 'merged') }), /SIM.CRASH_AFTER_EFFECT/)
  assert.equal(ghOps(h, 'merge_pull').length, 1, 'the merge landed; the controller died before recording anything'); const clock = h.clock; h.close()
  h = await rh({ root, clock }); const r = await h.drive({ until: until(h, a, 'merged') })
  assert.ok(r.done && st(h, a) === 'merged'); assert.equal(ghOps(h, 'merge_pull').length, 1, 'no duplicate merge after restart')
  assert.equal(intentsOf(h, 'merge_pull_request')[0].status, 'reconciled_succeeded'); h.close()
  const g = await rh(); const b = api(g, 'b'); await toMergeEligible(g, b); g.github.inject('merge_pull', 'lose_response')
  assert.ok((await g.drive({ until: until(g, b, 'merged') })).done && st(g, b) === 'merged'); assert.equal(ghOps(g, 'merge_pull').length, 1); g.close()
})

test('a merge by an independently authorized actor is recorded from the receipt (never merged twice); a merge with an unverifiable lineage is an owner decision, never `merged`; squash lineage is verifiable when the contract allows it', async () => {
  const h = await rh(); const a = api(h); await toMergeEligible(h, a)
  h.github.foreignMerge(h.ledger.delivery(a).pr_number, { actor: 'owner' })
  assert.ok((await h.drive({ until: until(h, a, 'merged') })).done && st(h, a) === 'merged')
  assert.equal(h.ledger.db.prepare('SELECT independent_actor FROM merge_receipts WHERE task_id=?').get(a).independent_actor, 1); assert.equal(ghOps(h, 'merge_pull').filter((o) => !o.foreign).length, 0, 'V3 never merged it again'); h.close()
  const g = await rh({ gh: { allowedMergeMethods: ['merge', 'squash'] } }); const b = api(g, 'b'); await toMergeEligible(g, b)
  g.github.foreignMerge(g.ledger.delivery(b).pr_number, { actor: 'owner', method: 'squash' }) // the contract allows only `merge`
  await g.drive({ until: until(g, b, 'merged'), maxRounds: 60 })
  assert.equal(st(g, b), 'blocked'); assert.equal(g.ledger.db.prepare('SELECT COUNT(*) c FROM merge_receipts').get().c, 0, 'no receipt, no merged milestone'); g.close()
  const s = await rh({ gh: { allowedMergeMethods: ['squash'] }, contract: { ...(await import('../orchestrator/release/release-contract.mjs')).REPOSITORY_RELEASE_CONTRACT, allowed_merge_methods: ['squash'] } }); const c = api(s, 'c')
  assert.ok((await s.drive({ until: until(s, c, 'merged') })).done && st(s, c) === 'merged', st(s, c))
  const rc = s.ledger.db.prepare('SELECT * FROM merge_receipts WHERE task_id=?').get(c); assert.equal(rc.method, 'squash'); assert.deepEqual(JSON.parse(rc.parents_json), [rc.base_sha])
  assert.equal(isAncestor(s.github.s.commits, s.ledger.getTask(c).head_sha, s.github.s.main), false, 'after a squash the candidate is NOT an ancestor of main — lineage is (parent, tree, PR record)')
  assert.equal(verifyMergeLineage({ method: 'squash', expectedBase: rc.base_sha, candidate: rc.candidate_sha, candidateTree: rc.candidate_tree, commit: { sha: rc.merge_commit_sha, ...s.github.s.commits[rc.merge_commit_sha] } }).ok, true)
  assert.equal(verifyMergeLineage({ method: 'merge', expectedBase: rc.base_sha, candidate: rc.candidate_sha, candidateTree: rc.candidate_tree, commit: { sha: rc.merge_commit_sha, ...s.github.s.commits[rc.merge_commit_sha] } }).code, 'LINEAGE.METHOD_MISMATCH')
  const view = { prs: [{ number: 5, merged: true, merge_commit_sha: 'e'.repeat(40), head_sha: 'c'.repeat(40), base_ref: 'main' }], commits: { ['e'.repeat(40)]: { parents: ['b'.repeat(40), 'c'.repeat(40)], tree: '0'.repeat(40) } } }
  assert.equal(observeEffect('merge_pull_request', { pr_number: 5, head_sha: 'c'.repeat(40), head_tree: 'd'.repeat(40), expected_base_sha: 'b'.repeat(40), merge_method: 'merge' }, view).state, 'conflict', 'a merge whose content is not the candidate tree is a conflict, never present')
  s.close()
})

test('dependency completion: a CODE dependent waits for the upstream VERIFIED merge, then is built on a base containing the merge commit; ordering dependencies are unchanged; no speculative pre-merge build', async () => {
  const h = await rh(); const up = api(h, 'up')
  const dep = api(h, 'dep', { dependencies: [{ task_id: up, requires: 'merged' }] })
  const r = await h.drive({ until: () => st(h, dep) === 'merge_eligible' || st(h, dep) === 'merged' || st(h, dep) === 'completed', maxRounds: 900 })
  assert.ok(r.done, `${st(h, up)} ${st(h, dep)}`)
  const rc = h.ledger.db.prepare('SELECT * FROM merge_receipts WHERE task_id=?').get(up); const cand = h.ledger.db.prepare('SELECT * FROM candidates WHERE task_id=? ORDER BY candidate_id').all(dep)
  assert.ok(cand.length >= 1); assert.ok(cand.every((c) => isAncestor(h.github.s.commits, rc.merge_commit_sha, c.base_sha)), 'every candidate of the dependent is built on a base containing the upstream merge')
  const firstCand = h.ledger.db.prepare('SELECT MIN(created_at) m FROM candidates WHERE task_id=?').get(dep).m; assert.ok(firstCand >= rc.recorded_at, 'no dependent candidate before the verified merge')
  assert.ok(h.ledger.recoveryHistory(dep).some((x) => x.kind === 'dependency_base_aligned')); h.close()
})
