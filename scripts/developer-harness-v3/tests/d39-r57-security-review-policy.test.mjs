// Developer Harness V3 — R-57 (owner-selected stronger policy, doc 77 §8 item 2): EVERY candidate-bound safeguarded action requires a security review.
// Ordinary-code (T3) half, applied here: the controller can no longer express a waiver — every task is created with the security review stage (an explicit waiver is refused), the trusted task the delivery
// authorization hands the evaluator ALWAYS says `security_review_required: true`, the delivery layer cites a security review for every task, and the reader's delivery-verification package demands it.
// The authority (T1) half — removing the evaluator's honouring of an explicit `false` — is the D3.9 chain entry R57T1 (the frozen track-b patch, byte-for-byte); it changes the digest-recognized
// authority state (evaluator.mjs post-integration pin) and lands only with that chain pin, the dh3 re-pin and its PT entry (PR-gamma).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { evaluate } from '../authority/evaluator.mjs'
import { loadContractFile } from '../authority/contract.mjs'
import { EvidenceLedger } from '../authority/evidence.mjs'
import { riskRequiredEvidence, trustedFacts } from '../orchestrator/delivery/authorize.mjs'
import { Ledger } from '../orchestrator/ledger/ledger.mjs'
import { BASE, NOW, REPO, buildPolicy, evidence, request, trustedFor } from './helpers.mjs'
import { harness, state, untilState } from './d36-helpers.mjs'

const C = loadContractFile()
export const CANDIDATE_BOUND = Object.entries(C.actions).filter(([, a]) => a.class === 'safeguarded' && (a.checks ?? []).includes('candidate_binding')).map(([k]) => k).sort()
const IDENT = { publish_candidate_branch: 'trusted_publisher', open_draft_pull_request: 'trusted_publisher', update_pull_request_metadata: 'trusted_publisher', mark_pull_request_ready: 'trusted_publisher',
  rerun_ci_jobs: 'trusted_publisher', dispatch_staging_candidate: 'trusted_publisher', verify_delivery_eligibility: 'delivery_verifier', merge_pull_request: 'merger', production_release: 'production_releaser', production_recovery: 'recovery', access_credential: 'trusted_publisher' }
const TASK = (over = {}) => ({ repository: REPO, base_sha: BASE, requirements: { text: 'r57' }, scope: { allowed_paths: ['apps/mobile/**'] }, acceptance: { criteria: ['c1'], production_required: true }, risk_class: 'routine', ...over })
function withLedger(fn) { const dir = mkdtempSync(path.join(os.tmpdir(), 'dh3-r57-')); let t = 1_000_000; const L = Ledger.openFixture(path.join(dir, 'l.sqlite'), { clock: () => (t += 1) }); try { return fn(L) } finally { L.close(); rmSync(dir, { recursive: true, force: true }) } }

test('R-57 coverage: the contract has exactly the eleven candidate-bound safeguarded actions the policy names', () => {
  assert.deepEqual(CANDIDATE_BOUND, ['access_credential' /* P16 */, 'dispatch_staging_candidate', 'mark_pull_request_ready', 'merge_pull_request', 'open_draft_pull_request', 'production_recovery', 'production_release',
    'publish_candidate_branch', 'rerun_ci_jobs', 'update_pull_request_metadata', 'verify_delivery_eligibility'])
})

test('R-57: with the trusted task the controller now always builds (security_review_required: true), every candidate-bound safeguarded action demands a security review', () => {
  const pol = buildPolicy({ activate: CANDIDATE_BOUND })
  for (const action of CANDIDATE_BOUND) {
    const tr = trustedFor(IDENT[action]); tr.task.security_review_required = true
    const d = evaluate({ policy: pol.policy, request: request(action), trusted: tr, evidence: [], now: NOW, ledger: new EvidenceLedger() })
    assert.notEqual(d.decision, 'allow', action)
    assert.ok(d.reason_codes.includes('EVIDENCE.MISSING:security_review'), `${action}: ${d.reason_codes.join(',')}`)
  }
})

test('R-57: a presented, valid security review satisfies the requirement (it adds a requirement, it does not refuse a reviewed candidate)', () => {
  const pol = buildPolicy({ activate: ['update_pull_request_metadata'] }); const tr = trustedFor('trusted_publisher'); tr.task.security_review_required = true
  const ev = ['task_authority', 'publication_receipt', 'security_review'].map((t) => evidence(t, pol))
  const run = (e) => evaluate({ policy: pol.policy, request: request('update_pull_request_metadata'), trusted: tr, evidence: e, now: NOW, ledger: new EvidenceLedger() })
  assert.equal(run(ev).reason_codes.includes('EVIDENCE.MISSING:security_review'), false, run(ev).reason_codes.join(','))
  assert.ok(run(ev.slice(0, 2)).reason_codes.includes('EVIDENCE.MISSING:security_review'))
})

test('R-57: the delivery authorization hands the evaluator security_review_required: true for EVERY task, and cites a security review whatever the lifecycle flag or risk class', async () => {
  for (const t of [{ lifecycle: { security_review_required: false }, risk_class: 'routine' }, { lifecycle: {}, risk_class: 'routine' }, { lifecycle: { security_review_required: true }, risk_class: 'security_sensitive' }]) assert.deepEqual(riskRequiredEvidence(t), ['security_review'])
  const dir = mkdtempSync(path.join(os.tmpdir(), 'dh3-r57t-')); let t = 1_000_000
  try {
    const L = Ledger.openFixture(path.join(dir, 'l.sqlite'), { clock: () => (t += 1) }); const { task } = L.submitTask(TASK())
    L.db.prepare('UPDATE tasks SET lifecycle_json=json_set(lifecycle_json, \'$.security_review_required\', json(\'false\')) WHERE task_id=?').run(task.task_id) // even a row that claims a waiver (a forged / legacy row)
    const facts = { candidate: async () => ({ ok: true, facts: {} }), environment: async () => ({}), targetTip: async () => null }
    const tf = await trustedFacts(L, task.task_id, 'trusted_publisher', facts); L.close(); assert.equal(tf.ok, true, tf.code); assert.equal(tf.trusted.task.security_review_required, true)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('R-57: the ledger refuses a task submitted with an explicit waiver and records every other task as requiring the security review', () => withLedger((L) => {
  const w = L.submitTask(TASK({ security_review_required: false })); assert.equal(w.ok, false); assert.deepEqual(w.problems, ['TASK.SECURITY_REVIEW_WAIVER_REFUSED'])
  assert.equal(L.submitTask(TASK()).task.lifecycle.security_review_required, true)
  assert.equal(L.submitTask(TASK({ requirements: { text: 'r57-b' }, security_review_required: true })).task.lifecycle.security_review_required, true)
}))

test('R-57 issuer level (reader package need-list): with every other delivery evidence current, the delivery-verification package is refused when ONLY the security review is missing', async () => {
  // WP-A (mutation R-57 M5): the reader-side need-list was previously untested — dropping 'security_review' from it let a package issue without any review. SIMULATED harness, temp ledger, test keys.
  const h = await harness(); const id = h.submit()
  try {
    assert.ok((await h.drive({ until: untilState(h, id, 'merge_eligible'), maxRounds: 500 })).done); assert.equal(state(h, id), 'merge_eligible')
    const issue = () => h.issuers.delivery_verifier.handle('issue_delivery_verification', { task_id: id })
    const control = await issue(); assert.equal(control.ok, true, `control: every evidence present, the package issues (${control.code})`)
    assert.ok(control.package.evidence.some((e) => e.type === 'security_review'), 'the issued package cites the security review')
    const n = h.ledger.db.prepare("UPDATE evidence SET invalidated_at=? WHERE task_id=? AND evidence_type='security_review' AND invalidated_at IS NULL").run(h.clock.now(), id).changes
    assert.ok(n >= 1, 'the current security review was withdrawn')
    const r = await issue(); assert.equal(r.ok, false); assert.equal(r.code, 'ISSUER.DELIVERY_EVIDENCE_MISSING'); assert.deepEqual(r.more, ['security_review'], 'the reader itself demands the review, whatever the controller holds')
  } finally { h.close() }
})

test('R-57 T1 integrated (chain entry R57T1): the authoritative evaluator NO LONGER honours an explicit false — every candidate-bound safeguarded action demands a security review whatever the flag says (true, false or absent)', () => {
  const pol = buildPolicy({ activate: CANDIDATE_BOUND })
  for (const action of CANDIDATE_BOUND) for (const flag of [false, true, undefined]) {
    const tr = trustedFor(IDENT[action]); if (flag === undefined) delete tr.task.security_review_required; else tr.task.security_review_required = flag
    const d = evaluate({ policy: pol.policy, request: request(action), trusted: tr, evidence: [], now: NOW, ledger: new EvidenceLedger() })
    assert.notEqual(d.decision, 'allow', `${action} flag=${flag}`)
    assert.ok(d.reason_codes.includes('EVIDENCE.MISSING:security_review'), `${action} flag=${flag}: the former waiver is gone (${d.reason_codes.join(',')})`)
  }
})
