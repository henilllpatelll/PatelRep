// Pre-signing batch (doc 85) — the authority and lifecycle rules a delivery rests on, tested WITHOUT the delivery harness (which refuses a changed authority file before any test runs).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { DELIVERY_TARGET_ACTIONS, PRE_CANDIDATE_ACTIONS, REQUIRED_SAFEGUARDED, buildPolicyBundle, loadContractFile, loadPolicy, policyRevision, validateContract } from '../authority/contract.mjs'
import { evaluate } from '../authority/evaluator.mjs'
import { EvidenceLedger } from '../authority/evidence.mjs'
import { applyEvent, createTask, loadLifecycle } from '../lifecycle/lifecycle.mjs'
import { DELIVERY_BRANCH, DELIVERY_PR, HEAD, NOW, REPO as TASK_REPO, buildPolicy, evidence, iso, makeKeys, trustedFor } from './helpers.mjs'

test('SECURITY REVIEW IS ALWAYS REQUIRED: every candidate-bound safeguarded action names it as missing, and no task moves from the independent review straight to publishing', () => {
  const { policy } = buildPolicy(); let n = 0
  for (const [action, a] of Object.entries(policy.contract.actions)) if (a.class === 'safeguarded' && a.checks.includes('candidate_binding')) { n += 1; const d = evaluate({ policy, request: { action, task_id: 'task-1' }, trusted: trustedFor(a.identities[0]), evidence: [], now: NOW, ledger: new EvidenceLedger() }); assert.equal(d.decision, 'deny'); assert.ok(d.reason_codes.includes('EVIDENCE.MISSING:security_review'), action) }
  assert.equal(n, 11) // P16: access_credential is candidate-bound too
  const at = { ...createTask({ task_id: 'task-1' }), state: 'independent_review' }
  const r = applyEvent(loadLifecycle(), at, { event_id: 'e1', idempotency_id: 'i1', task_id: at.task_id, kind: 'transition', to: 'publishing', expected_revision: at.state_revision, fencing_token: at.fencing_token }); assert.equal(r.ok, false); assert.ok(r.problems.includes('TRANSITION.SECURITY_REVIEW_REQUIRED'), String(r.problems))
})

test('DELIVERY TARGET: the repository is compared with the candidate itself and by exact spelling, also when the request and the delivery record agree with each other', () => {
  const keys = makeKeys(); const { policy } = buildPolicy({ keys, activate: ['publish_candidate_branch'] }); const evd = ['task_authority', 'test_results', 'independent_review', 'security_review'].map((t) => evidence(t, { policy, keys }))
  const ask = (repository) => evaluate({ policy, request: { action: 'publish_candidate_branch', task_id: 'task-1', params: { delivery: { repository, branch: DELIVERY_BRANCH, head_sha: HEAD } } }, trusted: trustedFor('trusted_publisher', { delivery: { repository, task_branch: DELIVERY_BRANCH, owned_pr_number: null } }), evidence: evd, now: NOW, ledger: new EvidenceLedger() })
  assert.equal(ask(TASK_REPO).decision, 'allow')
  for (const other of ['acme/other', TASK_REPO.toUpperCase()]) assert.deepEqual(ask(other).reason_codes, ['DELIVERY.WRONG_REPOSITORY'], other)
})

test('CREDENTIAL ACCESS (P16): every scope needs the security review of the exact candidate for every identity that may hold it, and works with it', () => {
  const keys = makeKeys(); const { policy } = buildPolicy({ keys, activate: ['access_credential'] }); const ev = (t, over = {}) => evidence(t, { policy, keys, over: { expires_at: iso(NOW + 600_000), ...over } }); let n = 0 // an admission lives at most 15 minutes
  for (const [scope, d] of Object.entries(policy.contract.credential_scopes)) for (const id of d.identities) {
    n += 1; const have = [ev('task_authority'), ...d.required_evidence.map((t) => ev(t))]
    const ask = (evd, trusted = trustedFor(id)) => evaluate({ policy, request: { action: 'access_credential', task_id: 'task-1', params: { credential_scope: scope } }, trusted, evidence: evd, now: NOW, ledger: new EvidenceLedger() })
    const ok = ask([...have, ev('security_review')]); assert.equal(ok.decision, 'allow', `${scope} / ${id}: ${ok.reason_codes}`)
    assert.deepEqual(ask(have).reason_codes, ['EVIDENCE.MISSING:security_review'], `${scope} / ${id} without the review`)
    assert.deepEqual(ask([...have, ev('security_review', { candidate_sha: 'a'.repeat(40) })]).reason_codes, ['EVIDENCE.MISSING:security_review'], `${scope} / ${id} with the review of another candidate`)
    assert.deepEqual(ask([...have, ev('security_review', { verdict: 'fail' })]).reason_codes, ['EVIDENCE.NOT_PASSING:security_review'], `${scope} / ${id} with a failed review`)
    assert.ok(ask([...have, ev('security_review')], trustedFor(id, { candidate: undefined })).reason_codes.includes('FACTS.MISSING'), `${scope} / ${id} without a candidate`)
  }
  assert.equal(n, 7)
})

test('CONTRACT INVARIANT (P16): a safeguarded action is candidate-bound or names the security review; only the pre-candidate session start is exempt, and only with its isolation check and attestation', () => {
  const problems = (mutate) => { const c = structuredClone(loadContractFile()); mutate(c); return validateContract(c) }
  assert.deepEqual(problems(() => {}), []); assert.deepEqual([...PRE_CANDIDATE_ACTIONS], ['start_bypass_permissions_session'])
  const unbound = (name) => `action ${name}: safeguarded actions must be candidate-bound or require a security review`
  const drop = (name, check) => (c) => { c.actions[name].checks = c.actions[name].checks.filter((x) => x !== check) }
  for (const [name, a] of Object.entries(loadContractFile().actions)) if (a.class === 'safeguarded' && a.checks.includes('candidate_binding')) assert.deepEqual(problems(drop(name, 'candidate_binding')), [unbound(name)], name)
  assert.deepEqual(problems((c) => { c.actions.promote_policy.required_evidence = c.actions.promote_policy.required_evidence.filter((e) => e !== 'security_review') }), [unbound('promote_policy')])
  const start = 'start_bypass_permissions_session'
  assert.deepEqual(problems(drop(start, 'environment_isolation')), [unbound(start)]); assert.deepEqual(problems((c) => { c.actions[start].required_evidence = ['test_results'] }), [unbound(start)])
  assert.deepEqual(problems((c) => { c.actions.start_other_session = structuredClone(c.actions[start]) }), [unbound('start_other_session')], 'the exemption is by exact name')
})

test('CONTRACT INVARIANT (P16): an action with a remote, credential, production, policy or session effect is safeguarded or prohibited, never allowed, also in a first policy', () => {
  const live = loadContractFile(); assert.deepEqual([...REQUIRED_SAFEGUARDED].sort(), Object.keys(live.actions).filter((a) => live.actions[a].class === 'safeguarded').sort(), 'every action that is safeguarded today')
  const load = (name, action) => { const contract = structuredClone(live); contract.actions[name] = action; const b = buildPolicyBundle({ contract, trusted_keys: makeKeys().trusted_keys, parent_revision: null }); return loadPolicy(b, policyRevision(b)) }
  for (const name of REQUIRED_SAFEGUARDED) {
    for (const checks of [[], live.actions[name].checks]) assert.deepEqual(load(name, { class: 'allowed', identities: live.actions[name].identities, checks }).problems, ['POLICY.INVALID', `action ${name}: must be safeguarded or prohibited`], name)
    assert.equal(load(name, { class: 'prohibited', identities: [] }).ok, true, `${name} may be prohibited`)
  }
})

test('CONTRACT INVARIANT (P16): every delivery action checks its delivery target; a policy without the check does not load', () => {
  const live = loadContractFile(); const listed = Object.keys(live.actions).filter((a) => live.actions[a].checks?.includes('delivery_target'))
  assert.deepEqual([...DELIVERY_TARGET_ACTIONS].sort(), listed.sort()); const { policy } = buildPolicy()
  for (const name of DELIVERY_TARGET_ACTIONS) {
    const contract = structuredClone(live); contract.actions[name].checks = contract.actions[name].checks.filter((x) => x !== 'delivery_target')
    const b = buildPolicyBundle({ contract, trusted_keys: makeKeys().trusted_keys }); const r = loadPolicy(b, policyRevision(b)); assert.equal(r.ok, false); assert.deepEqual(r.problems, ['POLICY.INVALID', `action ${name}: must check its delivery_target`], name)
    const d = evaluate({ policy, request: { action: name, task_id: 'task-1', params: { delivery: { repository: TASK_REPO, branch: DELIVERY_BRANCH, pr_number: DELIVERY_PR } } }, trusted: trustedFor(live.actions[name].identities[0]), evidence: [], now: NOW, ledger: new EvidenceLedger() })
    assert.ok(!d.reason_codes.includes('DELIVERY.TARGET_REQUIREMENTS_UNDEFINED'), `${name}: the evaluator defines its target fields`)
  }
})
