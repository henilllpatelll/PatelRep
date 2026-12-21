// Gamma review C-7 / owner decision D-9 (R-57 fail closed): the lifecycle half (chain entry R57T2, protected lifecycle.mjs) lands in the SAME change as the evaluator half (R57T1) and the release / recovery
// binding. (1) No task can be created with a waiver and the security review is never skipped; an existing waived task fails safely. (2) Every production release and recovery needs BOTH the candidate-bound
// security review AND the exact, reader-signed target admission — at creation, at dispatch and at the retry after a proven-absent dispatch — and an unrelated, expired, revoked or mismatched piece of either refuses.
// No separate release-review authority is invented. SIMULATED release harness, temp ledgers, test keys only.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { evaluate } from '../authority/evaluator.mjs'
import { EvidenceLedger } from '../authority/evidence.mjs'
import { applyEvent, createTask, loadLifecycle } from '../lifecycle/lifecycle.mjs'
import { BASE, HEAD, NOW, REPO, buildPolicy, evidence, trustedFor } from './helpers.mjs'
import { FENCE_DEFAULTS } from '../orchestrator/release/release-contract.mjs'
// the release harness is loaded LAZILY: d37-helpers refuses an unrecognized authority state at import, and a lifecycle mutant (C-10) must still reach the reducer tests above by assertion
let rh; let api; let st; let stopped; let prodDispatches
const loadHarness = async () => { ({ rh, api, st, stopped, prodDispatches } = await import('./d37-helpers.mjs')) }

const LC = loadLifecycle()
let n = 0
const lev = (task, over = {}) => ({ event_id: `r${++n}`, idempotency_id: `ri${n}`, task_id: task.task_id, kind: 'transition', expected_revision: task.state_revision, fencing_token: task.fencing_token, ...over })
const step = (task, to, extra = {}) => { const r = applyEvent(LC, task, lev(task, { to, ...extra })); assert.equal(r.ok, true, `${task.state} -> ${to}: ${r.problems}`); return r.task }
const walk = (task, states) => states.reduce((t, s) => step(t, s), task)
const TO_REVIEW = ['queued', 'planning', 'implementing', 'testing', 'independent_review']

test('R57T2: no waiver can be constructed; the security review is never skipped; entering it records the requirement', () => {
  for (const bad of [false, 'false', 0, null, 'yes']) assert.throws(() => createTask({ task_id: 'task-1', security_review_required: bad }), /TASK.SECURITY_REVIEW_WAIVER_REFUSED/, String(bad))
  const t = createTask({ task_id: 'task-1' }); assert.equal(t.security_review_required, true)
  const ir = walk(t, TO_REVIEW); assert.deepEqual(applyEvent(LC, ir, lev(ir, { to: 'publishing' })).problems, ['TRANSITION.SECURITY_REVIEW_REQUIRED'])
  assert.equal(walk(ir, ['security_review', 'publishing']).state, 'publishing')
})

test('R57T2: an EXISTING task that records a waiver (legacy / forged row) fails safely — it cannot move forward past the security review, but can still enter it (clearing the flag), wait, be rebuilt or be cancelled', () => {
  const waived = (state, extra = {}) => Object.freeze({ ...createTask({ task_id: 'task-1' }), state, security_review_required: false, ...extra })
  for (const [state, to] of [['publishing', 'ci_running'], ['ci_running', 'staging_verification'], ['merge_eligible', 'merged'], ['merged', 'production_release'], ['production_release', 'production_verification']]) {
    const t = waived(state); assert.deepEqual(applyEvent(LC, t, lev(t, { to })).problems, ['TASK.SECURITY_REVIEW_WAIVER_STATE'], `${state} -> ${to}`)
  }
  const atReview = waived('independent_review'); assert.deepEqual(applyEvent(LC, atReview, lev(atReview, { to: 'publishing' })).problems, ['TRANSITION.SECURITY_REVIEW_REQUIRED'])
  const reviewed = step(atReview, 'security_review'); assert.equal(reviewed.security_review_required, true, 'entering the security review clears the waiver'); assert.equal(step(reviewed, 'publishing').state, 'publishing')
  const ci = waived('ci_running'); assert.equal(step(ci, 'blocked', { reason_code: 'OWNER_DECISION_REQUIRED' }).state, 'blocked', 'a wait is still possible')
  assert.equal(step(ci, 'cancelled', { owner_action_id: 'own-1' }).state, 'cancelled', 'cancellation is still possible')
  const head = applyEvent(LC, ci, lev(ci, { kind: 'head_changed', head_sha: 'e'.repeat(40) })); assert.equal(head.ok, true); assert.equal(head.task.state, 'testing', 'a rebuild sends it back through verification (and so through the security review)')
})

// ------------------------------------------------------------------------------------------------ evaluator level: BOTH bindings for both production actions
const ADM = { release: { type: 'release_admission', prefix: 'rad', field: 'version_bump', value: 'patch', wf: '.github/workflows/production-release.yml', identity: 'production_releaser', action: 'production_release' },
  recovery: { type: 'recovery_admission', prefix: 'cad', field: 'target_version', value: 'v1.2.3', wf: '.github/workflows/production-rollback.yml', identity: 'recovery', action: 'production_recovery' } }
function releaseCase(kind, { review = {}, admission = {}, target = {} } = {}) {
  const k = ADM[kind]; const pol = buildPolicy({ activate: [k.action] }); const digest = 'a'.repeat(64); const req = 'v3-rel-0123456789abcdef01234567'
  const facts = { repository: REPO, target_sha: HEAD, request_id: req, workflow: k.wf, admission_digest: digest, [k.field]: k.value }
  const tr = trustedFor(k.identity); tr.task.security_review_required = true; tr[kind] = facts
  const params = { release: { kind, ...facts, ...target } }
  const adm = evidence(k.type, { policy: pol.policy, keys: pol.keys, over: { subject_sha: HEAD, request_id: req, admission_digest: digest, idempotency_id: `${k.prefix}-${digest.slice(0, 48)}`,
    issued_at: new Date(NOW - 60_000).toISOString(), expires_at: new Date(NOW + 600_000).toISOString(), ...admission } }) // an admission lives at most 900 s (contract max_ttl_seconds)
  const sec = evidence('security_review', { policy: pol.policy, keys: pol.keys, over: review })
  const run = (ev) => evaluate({ policy: pol.policy, request: { action: k.action, task_id: 'task-1', params }, trusted: tr, evidence: ev, now: NOW, ledger: new EvidenceLedger() }).reason_codes
  return { run, adm, sec }
}
const about = (codes, type) => codes.filter((c) => c.includes(type))

test('C-7 evaluator: a production release / recovery needs the candidate-bound security review AND the exact admission; an unrelated, expired or missing review, or a mismatched admission, refuses', () => {
  for (const kind of ['release', 'recovery']) {
    const k = ADM[kind]; const ok = releaseCase(kind)
    assert.deepEqual([...about(ok.run([ok.adm, ok.sec]), 'security_review'), ...about(ok.run([ok.adm, ok.sec]), k.type)], [], `${kind}: both present and exact (control)`)
    assert.ok(ok.run([ok.adm]).includes('EVIDENCE.MISSING:security_review'), `${kind}: the admission alone never suffices (no release-review shortcut)`)
    assert.ok(about(ok.run([ok.sec]), k.type).length > 0, `${kind}: the review alone never suffices`)
    const unrelated = releaseCase(kind, { review: { candidate_sha: 'f'.repeat(40) } }); assert.ok(about(unrelated.run([unrelated.adm, unrelated.sec]), 'security_review').length > 0, `${kind}: a review of another candidate`)
    const otherBase = releaseCase(kind, { review: { base_sha: '1'.repeat(40) } }); assert.ok(about(otherBase.run([otherBase.adm, otherBase.sec]), 'security_review').length > 0, `${kind}: a review of another base`)
    const expired = releaseCase(kind, { review: { issued_at: new Date(NOW - 7_200_000).toISOString(), expires_at: new Date(NOW - 60_000).toISOString() } }); assert.ok(about(expired.run([expired.adm, expired.sec]), 'security_review').length > 0, `${kind}: an expired review`)
    const failing = releaseCase(kind, { review: { verdict: 'fail' } }); assert.ok(about(failing.run([failing.adm, failing.sec]), 'security_review').length > 0, `${kind}: a failing review`)
    const otherReq = releaseCase(kind, { admission: { request_id: 'v3-rel-ffffffffffffffffffffffff' } }); assert.ok(about(otherReq.run([otherReq.adm, otherReq.sec]), k.type).length > 0, `${kind}: an admission of another request`)
    const otherTarget = releaseCase(kind, { target: { target_sha: 'b'.repeat(40) } }); assert.ok(otherTarget.run([otherTarget.adm, otherTarget.sec]).some((c) => c.startsWith('RELEASE.TARGET_MISMATCH')), `${kind}: a request for another target`)
    assert.equal(BASE.length, 40)
  }
})

// ------------------------------------------------------------------------------------------------ the real release path: creation, dispatch and retry
const revokeReview = (h, id) => h.ledger.db.prepare("UPDATE evidence SET invalidated_at=? WHERE task_id=? AND evidence_type='security_review' AND invalidated_at IS NULL").run(h.clock.now(), id).changes
const releaseIntents = (h) => h.ledger.db.prepare("SELECT * FROM action_intents WHERE action='production_release' ORDER BY created_at, rowid").all()
const typesCited = (h, i) => JSON.parse(i.evidence_ids_json).map((e) => h.ledger.db.prepare('SELECT evidence_type FROM evidence WHERE evidence_id=?').get(e)?.evidence_type).sort()
function capture(h) {
  const out = []; const effect = h.release.effects.effect.bind(h.release.effects); const dispatch = h.release.effects.dispatch.bind(h.release.effects)
  h.release.effects.effect = async (...a) => { const r = await effect(...a); if (a[1] === 'production_release') out.push({ at: 'effect', ...r }); return r }
  return { out, effect, dispatch }
}

test('C-7 control: the golden release cites BOTH the security review and the reader-signed admission on its one production intent', async () => {
  await loadHarness(); const h = await rh(); const a = api(h)
  try {
    const r = await h.drive({ until: () => st(h, a) === 'completed' || stopped(h, a), maxRounds: 900 }); assert.ok(r.done && st(h, a) === 'completed', st(h, a))
    const i = releaseIntents(h); assert.equal(i.length, 1); assert.deepEqual(typesCited(h, i[0]).filter((t) => ['release_admission', 'security_review'].includes(t)), ['release_admission', 'security_review'])
  } finally { h.close() }
})

test('C-7 CREATION: a revoked security review refuses the production intent before anything is recorded or sent', async () => {
  await loadHarness(); const h = await rh(); const a = api(h); const c = capture(h)
  h.release.effects.effect = async (id, action, key, p) => { if (action === 'production_release') revokeReview(h, a); const r = await c.effect(id, action, key, p); if (action === 'production_release') c.out.push(r); return r }
  try {
    await h.drive({ until: () => c.out.length >= 2 || stopped(h, a), maxRounds: 900 })
    assert.ok(c.out.length >= 1, 'the release reached the effect boundary'); for (const r of c.out) assert.equal(r.status, 'refused')
    assert.ok(c.out.some((r) => (r.decision?.reason_codes ?? []).includes('EVIDENCE.MISSING:security_review') || /security_review/.test(r.code ?? '')), JSON.stringify(c.out[0]).slice(0, 300))
    assert.equal(releaseIntents(h).length, 0, 'no intent'); assert.equal(prodDispatches(h, 'production-release.yml').length, 0, 'nothing reached production')
  } finally { h.close() }
})

test('C-7 DISPATCH: a security review revoked between authorization and dispatch, or a kept admission that no longer matches, refuses at the dispatch boundary — nothing is sent', async () => {
  for (const tamper of ['revoke_review', 'mismatch_admission']) {
    await loadHarness(); const h = await rh(); const a = api(h); const c = capture(h); let fired = false
    h.release.effects.dispatch = async (i, mode) => {
      if (i.action === 'production_release' && !fired) {
        fired = true
        if (tamper === 'revoke_review') assert.ok(revokeReview(h, a) >= 1)
        else { const key = h.ledger.db.prepare("SELECT key FROM meta WHERE key LIKE 'release_admission:%'").get().key; const m = JSON.parse(h.ledger.meta(key)); m.digest = 'f'.repeat(64); h.ledger.setMeta(key, JSON.stringify(m)) }
        const r = await c.dispatch(i, mode); c.out.push({ at: 'dispatch', ...r }); return r
      }
      return c.dispatch(i, mode)
    }
    try {
      await h.drive({ until: () => fired, maxRounds: 900 }); assert.ok(fired, tamper)
      const d = c.out.find((r) => r.at === 'dispatch'); assert.equal(d.status, 'refused', `${tamper}: ${JSON.stringify(d).slice(0, 200)}`)
      assert.match(d.code, tamper === 'revoke_review' ? /EVIDENCE\.INVALIDATED|security_review/ : /TARGET_MISMATCH|ARTIFACT_MISMATCH/, tamper)
      assert.equal(prodDispatches(h, 'production-release.yml').length, 0, `${tamper}: nothing reached production`)
      assert.notEqual(releaseIntents(h)[0].status, 'dispatched', 'the intent was never marked dispatched')
    } finally { h.close() }
  }
})

test('C-7 RETRY: after a dispatch PROVEN absent (P10 fence), the re-admitted request needs the security review again — a review revoked meanwhile refuses the retry and nothing is ever deployed', async () => {
  await loadHarness(); const h = await rh({ p10: true }); const a = api(h); h.github.inject('dispatch_workflow', 'timeout_before'); const c = capture(h)
  try {
    await h.drive({ until: () => releaseIntents(h).length > 0 && releaseIntents(h)[0].status === 'uncertain', maxRounds: 1500 })
    const first = releaseIntents(h)[0]; const p1 = JSON.parse(first.params_json); assert.ok(revokeReview(h, a) >= 1, 'the review is revoked while the first dispatch is unresolved')
    await h.drive({ until: () => h.clock.now() > p1.valid_until + FENCE_DEFAULTS.graceMs + 3 * FENCE_DEFAULTS.gapMs && releaseIntents(h)[0].status === 'reconciled_absent', maxRounds: 2500 })
    assert.equal(releaseIntents(h)[0].status, 'reconciled_absent', 'the first dispatch was proven absent by the fence')
    await h.drive({ maxRounds: 200 })
    assert.equal(prodDispatches(h, 'production-release.yml').length, 0, 'no retry reached production without a current security review')
    assert.ok(releaseIntents(h).slice(1).every((i) => i.status !== 'dispatched' && i.status !== 'succeeded'), 'no superseding intent was dispatched')
    assert.ok(c.out.some((r) => r.status === 'refused' && ((r.decision?.reason_codes ?? []).includes('EVIDENCE.MISSING:security_review') || /security_review|EVIDENCE\.INVALIDATED/.test(r.code ?? ''))), JSON.stringify(c.out.slice(-2)).slice(0, 400))
  } finally { h.close() }
})

test('P15 R57T2: a waived task waiting with resume_to security_review resumes INTO the review with the requirement recorded, and can then go security_review -> publishing -> ci_running', () => {
  for (const [state, extra] of [['waiting_external', {}], ['paused', {}], ['blocked', { owner_hold: true }]]) {
    const waiting = Object.freeze({ ...createTask({ task_id: 'task-1' }), state, resume_to: 'security_review', security_review_required: false, ...extra })
    const resumed = step(waiting, 'security_review', extra.owner_hold ? { owner_action_id: 'own-1' } : {}); assert.equal(resumed.state, 'security_review', state)
    assert.equal(resumed.security_review_required, true, `${state}: the resume INTO the security review clears the waiver (as the forward edge does)`); assert.equal(resumed.resume_to, null)
    assert.equal(walk(resumed, ['publishing', 'ci_running']).state, 'ci_running', `${state}: and the task can then move forward`)
  }
  // a resume to any OTHER state does not touch the flag (it is not entering the review)
  const other = Object.freeze({ ...createTask({ task_id: 'task-1' }), state: 'waiting_external', resume_to: 'testing', security_review_required: false }); assert.equal(step(other, 'testing').security_review_required, false)
})

test('P15 R57T2: applyEvent treats a missing flag, the string "true" and the number 1 as a waiver too — every forward move after the security review is TASK.SECURITY_REVIEW_WAIVER_STATE', () => {
  const noFlag = (state) => { const { security_review_required: _drop, ...rest } = createTask({ task_id: 'task-1' }); return Object.freeze({ ...rest, state }) }
  const forms = { missing: noFlag, string_true: (state) => Object.freeze({ ...createTask({ task_id: 'task-1' }), state, security_review_required: 'true' }), one: (state) => Object.freeze({ ...createTask({ task_id: 'task-1' }), state, security_review_required: 1 }) }
  assert.equal('security_review_required' in noFlag('publishing'), false)
  for (const [name, mk] of Object.entries(forms)) for (const [state, to] of [['publishing', 'ci_running'], ['ci_running', 'staging_verification'], ['staging_verification', 'merge_eligible'], ['merge_eligible', 'merged']]) {
    const t = mk(state); assert.deepEqual(applyEvent(LC, t, lev(t, { to })).problems, ['TASK.SECURITY_REVIEW_WAIVER_STATE'], `${name}: ${state} -> ${to}`)
  }
  const atReview = forms.one('independent_review'); assert.deepEqual(applyEvent(LC, atReview, lev(atReview, { to: 'publishing' })).problems, ['TRANSITION.SECURITY_REVIEW_REQUIRED'])
  assert.equal(step(forms.string_true('independent_review'), 'security_review').security_review_required, true, 'entering the review still repairs it')
})
