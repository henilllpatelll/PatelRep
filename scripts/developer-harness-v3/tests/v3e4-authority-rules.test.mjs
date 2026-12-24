// Pre-signing batch (doc 85) — the authority and lifecycle rules a delivery rests on, tested WITHOUT the delivery harness (which refuses a changed authority file before any test runs).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { evaluate } from '../authority/evaluator.mjs'
import { EvidenceLedger } from '../authority/evidence.mjs'
import { applyEvent, createTask, loadLifecycle } from '../lifecycle/lifecycle.mjs'
import { DELIVERY_BRANCH, HEAD, NOW, REPO as TASK_REPO, buildPolicy, evidence, makeKeys, trustedFor } from './helpers.mjs'

test('SECURITY REVIEW IS ALWAYS REQUIRED: every candidate-bound safeguarded action names it as missing, and no task moves from the independent review straight to publishing', () => {
  const { policy } = buildPolicy(); let n = 0
  for (const [action, a] of Object.entries(policy.contract.actions)) if (a.class === 'safeguarded' && a.checks.includes('candidate_binding')) { n += 1; const d = evaluate({ policy, request: { action, task_id: 'task-1' }, trusted: trustedFor(a.identities[0]), evidence: [], now: NOW, ledger: new EvidenceLedger() }); assert.equal(d.decision, 'deny'); assert.ok(d.reason_codes.includes('EVIDENCE.MISSING:security_review'), action) }
  assert.equal(n, 10)
  const at = { ...createTask({ task_id: 'task-1' }), state: 'independent_review' }
  const r = applyEvent(loadLifecycle(), at, { event_id: 'e1', idempotency_id: 'i1', task_id: at.task_id, kind: 'transition', to: 'publishing', expected_revision: at.state_revision, fencing_token: at.fencing_token }); assert.equal(r.ok, false); assert.ok(r.problems.includes('TRANSITION.SECURITY_REVIEW_REQUIRED'), String(r.problems))
})

test('DELIVERY TARGET: the repository is compared with the candidate itself and by exact spelling, also when the request and the delivery record agree with each other', () => {
  const keys = makeKeys(); const { policy } = buildPolicy({ keys, activate: ['publish_candidate_branch'] }); const evd = ['task_authority', 'test_results', 'independent_review', 'security_review'].map((t) => evidence(t, { policy, keys }))
  const ask = (repository) => evaluate({ policy, request: { action: 'publish_candidate_branch', task_id: 'task-1', params: { delivery: { repository, branch: DELIVERY_BRANCH, head_sha: HEAD } } }, trusted: trustedFor('trusted_publisher', { delivery: { repository, task_branch: DELIVERY_BRANCH, owned_pr_number: null } }), evidence: evd, now: NOW, ledger: new EvidenceLedger() })
  assert.equal(ask(TASK_REPO).decision, 'allow')
  for (const other of ['acme/other', TASK_REPO.toUpperCase()]) assert.deepEqual(ask(other).reason_codes, ['DELIVERY.WRONG_REPOSITORY'], other)
})
