// Developer Harness V3 (D3.9, proposal R31) — the authority contract itself binds the remote target of `publish_candidate_branch` and `mark_pull_request_ready`.
//
// Before R31 these two actions carried NO `delivery_target` check in the authoritative contract: their remote-target binding lived only in the delivery layer. These tests prove that the
// contract + evaluator now refuse, with the EXISTING codes, a publish or mark-ready that names no target, a missing exact-head / PR field, a head that is not the candidate, a branch the
// task does not own, a repository that is not the candidate's, or a PR the task does not own — and that the exactly-bound request that was accepted before is still accepted.
import assert from 'node:assert/strict'
import test from 'node:test'
import { loadContractFile } from '../authority/contract.mjs'
import { EvidenceLedger } from '../authority/evidence.mjs'
import { evaluate } from '../authority/evaluator.mjs'
import { DELIVERY_BRANCH, DELIVERY_PR, HEAD, NOW, REPO, buildPolicy, evidence, makeKeys, trustedFor } from './helpers.mjs'

const KEYS = makeKeys()
const ACTIVE = buildPolicy({ keys: KEYS, activate: ['publish_candidate_branch', 'mark_pull_request_ready', 'open_draft_pull_request', 'update_pull_request_metadata'] })
const ev = (type, o = {}) => evidence(type, { policy: ACTIVE.policy, keys: KEYS, ...o })
const run = (req, trusted, evd = []) => evaluate({ policy: ACTIVE.policy, request: req, trusted, evidence: evd, now: NOW, ledger: new EvidenceLedger() })
const codes = (d) => d.reason_codes

// The requests below are built WITHOUT the shared helper so that each one names exactly the delivery target the test wants to prove about.
const PUBLISH = 'publish_candidate_branch'
const READY = 'mark_pull_request_ready'
const exactPublish = () => ({ repository: REPO, branch: DELIVERY_BRANCH, head_sha: HEAD })
const exactReady = () => ({ repository: REPO, branch: DELIVERY_BRANCH, pr_number: DELIVERY_PR, head_sha: HEAD })
const asked = (action, delivery) => ({ action, task_id: 'task-1', ...(delivery === undefined ? {} : { params: { delivery } }) })
const trusted = (over = {}) => trustedFor('trusted_publisher', over)
const publishEvidence = () => [ev('task_authority'), ev('test_results'), ev('independent_review'), ev('security_review')] // R-57 T1 (chain entry R57T1): both actions are candidate-bound safeguarded, so a security review is always required
const readyEvidence = () => [...publishEvidence(), ev('publication_receipt'), ev('ci_gate')]
const publish = (delivery, t = trusted(), evd = publishEvidence()) => run(asked(PUBLISH, delivery), t, evd)
const ready = (delivery, t = trusted(), evd = readyEvidence()) => run(asked(READY, delivery), t, evd)
const without = (o, k) => { const x = { ...o }; delete x[k]; return x }

test('R31 contract: both actions now carry the delivery_target check, publish requires an independent review, and nothing that was required before was removed', () => {
  const a = loadContractFile().actions
  // exactly what each action required BEFORE R31 (hard-coded: this is the "nothing may become weaker" pin)
  const publishBefore = { evidence: ['task_authority', 'test_results'], checks: ['candidate_binding', 'path_validity', 'scope', 'protected_paths', 'migrations', 'customer_agent', 'control_plane_self_change', 'credentials_env'] }
  const readyBefore = { evidence: ['task_authority', 'test_results', 'independent_review', 'publication_receipt', 'ci_gate'], checks: ['candidate_binding', 'path_validity', 'scope', 'protected_paths', 'migrations', 'customer_agent', 'control_plane_self_change'] }
  for (const [name, before] of [[PUBLISH, publishBefore], [READY, readyBefore]]) {
    assert.ok(a[name].checks.includes('delivery_target'), `${name} carries delivery_target`)
    for (const c of before.checks) assert.ok(a[name].checks.includes(c), `${name} keeps check ${c}`)
    for (const e of before.evidence) assert.ok(a[name].required_evidence.includes(e), `${name} keeps evidence ${e}`)
    assert.equal(a[name].class, 'safeguarded'); assert.deepEqual(a[name].identities, ['trusted_publisher']); assert.equal(a[name].requires_activation, true)
  }
  assert.deepEqual(a[PUBLISH].checks, [...publishBefore.checks, 'delivery_target'], 'exactly one check was added to publish')
  assert.deepEqual(a[READY].checks, [...readyBefore.checks, 'delivery_target'], 'exactly one check was added to mark-ready')
  assert.deepEqual(a[PUBLISH].required_evidence, [...publishBefore.evidence, 'independent_review'], 'publish gained only independent_review')
  assert.deepEqual(a[READY].required_evidence, readyBefore.evidence, 'mark-ready requires exactly the evidence it required before')
  // the delivery layer already required that review before publishing (DELIVERY_EXTRA) — the contract now says the same, so the two layers agree
  assert.ok(ACTIVE.policy.contract.actions[PUBLISH].checks.includes('delivery_target'))
})

test('R31 differential: the exactly-bound publish and mark-ready requests that were accepted before are still authorized', () => {
  const p = publish(exactPublish())
  assert.equal(p.decision, 'allow', JSON.stringify(p))
  assert.deepEqual(codes(p), ['SAFEGUARDED_VERIFIED'])
  assert.equal(p.accepted_evidence.length, 4) // R-57 T1: + security_review (was 3)
  const r = ready(exactReady())
  assert.equal(r.decision, 'allow', JSON.stringify(r))
  assert.deepEqual(codes(r), ['SAFEGUARDED_VERIFIED'])
  assert.equal(r.accepted_evidence.length, 6) // R-57 T1: + security_review (was 5)
  // an optional extra the delivery shape allows (a base) that is correct does not change the outcome; a wrong one is refused with its existing code
  assert.equal(publish({ ...exactPublish(), base: 'main' }).decision, 'allow')
  assert.deepEqual(codes(publish({ ...exactPublish(), base: 'develop' })), ['DELIVERY.BASE_NOT_MAIN'])
})

test('R31 publish: no delivery target at all is refused (DELIVERY.TARGET_FACTS_MISSING), whether the request or the controller side is missing', () => {
  const none = publish(undefined)
  assert.equal(none.decision, 'deny')
  assert.deepEqual(codes(none), ['DELIVERY.TARGET_FACTS_MISSING'])
  const noTrusted = trusted(); delete noTrusted.delivery
  const d = publish(exactPublish(), noTrusted)
  assert.equal(d.decision, 'deny')
  assert.deepEqual(codes(d), ['DELIVERY.TARGET_FACTS_MISSING'], 'the controller side (trusted delivery record) is just as mandatory')
  const both = run(asked(PUBLISH, undefined), noTrusted, publishEvidence())
  assert.deepEqual(codes(both), ['DELIVERY.TARGET_FACTS_MISSING'])
})

test('R31 publish: the exact candidate head is mandatory and must be the candidate (DELIVERY.TARGET_FIELD_MISSING:head_sha, DELIVERY.HEAD_NOT_CANDIDATE)', () => {
  const missing = publish(without(exactPublish(), 'head_sha'))
  assert.equal(missing.decision, 'deny')
  assert.deepEqual(codes(missing), ['DELIVERY.TARGET_FIELD_MISSING:head_sha'])
  for (const wrong of ['a'.repeat(40), 'b'.repeat(40), '0'.repeat(40)]) {
    const d = publish({ ...exactPublish(), head_sha: wrong })
    assert.equal(d.decision, 'deny', wrong)
    assert.deepEqual(codes(d), ['DELIVERY.HEAD_NOT_CANDIDATE'], wrong)
  }
  // a non-40-hex head is not even a well-formed target
  const malformed = publish({ ...exactPublish(), head_sha: 'HEAD' })
  assert.equal(malformed.decision, 'deny')
  assert.ok(codes(malformed).some((c) => c.startsWith('INPUT.MALFORMED')), codes(malformed).join())
})

test('R31 publish: only the task-owned branch of the candidate repository is a target (DELIVERY.BRANCH_NOT_TASK_OWNED, DELIVERY.WRONG_REPOSITORY)', () => {
  for (const branch of ['main', 'dh3/other-task', 'dh3/task-1/extra', 'feature/ai-x', 'dh3/Task-1', 'refs/heads/dh3/task-1']) {
    const d = publish({ ...exactPublish(), branch })
    assert.equal(d.decision, 'deny', branch)
    assert.deepEqual(codes(d), ['DELIVERY.BRANCH_NOT_TASK_OWNED'], branch)
  }
  // a branch that LOOKS task-owned but is not the one the controller recorded for this task
  const other = trusted({ delivery: { repository: REPO, task_branch: 'dh3/task-2', owned_pr_number: null } })
  assert.deepEqual(codes(publish(exactPublish(), other)), ['DELIVERY.BRANCH_NOT_TASK_OWNED'])
  const repo = publish({ ...exactPublish(), repository: 'someone/else' })
  assert.equal(repo.decision, 'deny')
  assert.deepEqual(codes(repo), ['DELIVERY.WRONG_REPOSITORY'])
  // an unowned protected branch name is refused even if the (untrusted) request and the trusted record agree on it
  const forged = trusted({ delivery: { repository: REPO, task_branch: 'main', owned_pr_number: null } })
  assert.deepEqual(codes(publish({ ...exactPublish(), branch: 'main' }, forged)), ['DELIVERY.BRANCH_NOT_TASK_OWNED'])
})

test('R31 publish: the independent review is contract evidence — a valid target does not replace it, and the author cannot review themselves', () => {
  const noReview = publish(exactPublish(), trusted(), [ev('task_authority'), ev('test_results'), ev('security_review')]) // R-57 T1: + security_review, so only the independent review is missing
  assert.equal(noReview.decision, 'deny')
  assert.deepEqual(codes(noReview), ['EVIDENCE.MISSING:independent_review'])
  const self = publish(exactPublish(), trusted(), [ev('task_authority'), ev('test_results'), ev('security_review'), ev('independent_review', { over: { context_id: 'ctx-author' } })])
  assert.equal(self.decision, 'deny')
  assert.ok(self.rejected_evidence.some((r) => r.codes.includes('EVIDENCE.NOT_INDEPENDENT')))
  // both gates are independent: a missing review AND a wrong target are each reported
  const bad = publish({ ...exactPublish(), head_sha: 'a'.repeat(40) }, trusted(), [ev('task_authority'), ev('test_results'), ev('security_review')])
  assert.deepEqual(codes(bad).sort(), ['DELIVERY.HEAD_NOT_CANDIDATE', 'EVIDENCE.MISSING:independent_review'])
  // R-57 T1: a valid target and an independent review do not replace the security review either, whatever the trusted flag says
  for (const flag of [false, true, undefined]) { const t = trusted(); if (flag === undefined) delete t.task.security_review_required; else t.task.security_review_required = flag; assert.deepEqual(codes(publish(exactPublish(), t, [ev('task_authority'), ev('test_results'), ev('independent_review')])), ['EVIDENCE.MISSING:security_review'], `flag=${flag}`) }
})

test('R31 mark-ready: the PR and the exact head are mandatory; a PR the task does not own is refused (DELIVERY.TARGET_FIELD_MISSING:*, DELIVERY.PR_NOT_OWNED)', () => {
  const noPr = ready(without(exactReady(), 'pr_number'))
  assert.equal(noPr.decision, 'deny')
  assert.deepEqual(codes(noPr), ['DELIVERY.TARGET_FIELD_MISSING:pr_number'])
  const noHead = ready(without(exactReady(), 'head_sha'))
  assert.equal(noHead.decision, 'deny')
  assert.deepEqual(codes(noHead), ['DELIVERY.TARGET_FIELD_MISSING:head_sha'])
  const neither = ready(without(without(exactReady(), 'head_sha'), 'pr_number'))
  assert.deepEqual(codes(neither).sort(), ['DELIVERY.TARGET_FIELD_MISSING:head_sha', 'DELIVERY.TARGET_FIELD_MISSING:pr_number'])
  for (const pr of [DELIVERY_PR + 1, 1, 999999]) {
    const d = ready({ ...exactReady(), pr_number: pr })
    assert.equal(d.decision, 'deny', String(pr))
    assert.deepEqual(codes(d), ['DELIVERY.PR_NOT_OWNED'], String(pr))
  }
  // the task owns no PR at all (null): no PR number can be named
  const noOwned = trusted({ delivery: { repository: REPO, task_branch: DELIVERY_BRANCH, owned_pr_number: null } })
  assert.deepEqual(codes(ready(exactReady(), noOwned)), ['DELIVERY.PR_NOT_OWNED'])
  const wrongHead = ready({ ...exactReady(), head_sha: 'a'.repeat(40) })
  assert.deepEqual(codes(wrongHead), ['DELIVERY.HEAD_NOT_CANDIDATE'])
  assert.deepEqual(codes(ready({ ...exactReady(), branch: 'main' })), ['DELIVERY.BRANCH_NOT_TASK_OWNED'])
  assert.deepEqual(codes(ready(undefined)), ['DELIVERY.TARGET_FACTS_MISSING'])
})

test('R31 mark-ready: every piece of evidence it required before is still required', () => {
  for (const missing of ['task_authority', 'test_results', 'independent_review', 'publication_receipt', 'ci_gate', 'security_review']) { // R-57 T1: + security_review
    const evd = readyEvidence().filter((e) => e.payload.evidence_type !== missing)
    const d = ready(exactReady(), trusted(), evd)
    assert.equal(d.decision, 'deny', missing)
    assert.deepEqual(codes(d), [`EVIDENCE.MISSING:${missing}`], missing)
  }
})

test('R31 nothing else moved: the other delivery actions keep their own required target fields', () => {
  const draft = run(asked('open_draft_pull_request', without(without({ ...exactReady(), base: 'main' }, 'base'), 'pr_number')), trusted(), [])
  assert.ok(codes(draft).includes('DELIVERY.TARGET_FIELD_MISSING:base'))
  const meta = run(asked('update_pull_request_metadata', { repository: REPO, branch: DELIVERY_BRANCH }), trusted(), [])
  assert.ok(codes(meta).includes('DELIVERY.TARGET_FIELD_MISSING:pr_number'))
  // an action that never had a target is not suddenly given one
  assert.ok(!codes(run({ action: 'read_repository', task_id: 'task-1' }, trustedFor('implementer'), [])).some((c) => c.startsWith('DELIVERY.')))
})

test('R31 the shipped (inactive) policy still refuses both actions as dry runs — activation is unchanged', () => {
  const SHIPPED = buildPolicy({ keys: KEYS })
  for (const [action, delivery, evd] of [[PUBLISH, exactPublish(), publishEvidence()], [READY, exactReady(), readyEvidence()]]) {
    const d = evaluate({ policy: SHIPPED.policy, request: asked(action, delivery), trusted: trusted(), evidence: evd.map((e) => evidence(e.payload.evidence_type, { policy: SHIPPED.policy, keys: KEYS })), now: NOW, ledger: new EvidenceLedger() })
    assert.equal(d.decision, 'deny', action)
    assert.deepEqual(codes(d), [`ACTIVATION.NOT_ACTIVE:${action}`], action)
  }
})
