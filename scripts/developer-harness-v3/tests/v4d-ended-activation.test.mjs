// Milestone 1 package 1 (doc 94 §7 test 5): the activation record ENDS while a task runs. From that moment every port refuses; a refusal looks like a failed test, a contaminated worker, a broken stop or a dishonest
// reviewer. Each case ends the activation INSIDE one adapter call and proves: nothing is judged, charged, quarantined or handed to the owner, no adapter is called again, the task waits; and once the activation is
// back the same task completes without paying twice. SIMULATED adapters; only the engine's answer to "is the activation still current" is replaced. Nothing here activates anything.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Engine } from '../orchestrator/engine.mjs'
import { Scheduler } from '../orchestrator/scheduler.mjs'
import { createHarness } from '../orchestrator/sim/harness.mjs'
import { ACTIVATION_ENDED, activationEnded } from '../orchestrator/suspension.mjs'
import { WORKER_HOLD_META, preserveWorkerWide } from '../orchestrator/worker-custody.mjs'
import { InertAssemblyEngine, testActivation } from './support/inert-live-assembly.mjs'
import { createEffectGate } from '../orchestrator/effects/effect-gate.mjs'
import { createOwnerNotifier } from '../orchestrator/live/escalation.mjs'
import { api, ghOps, intentsOf, rh, st } from './d37-helpers.mjs'

const CODE = 'ADAPTER.INACTIVE'
const refusedUnit = () => ({ status: 'failed', adapterRefusal: true, code: CODE, lines: [] })
const thrown = () => { throw Object.assign(new Error(CODE), { code: CODE }) }
const world = () => { const h = createHarness({ root: mkdtempSync(path.join(os.tmpdir(), 'dh3-v4d-')) }); const s = { on: true, calls: 0, sessions: 0 }; h.engine.activationHolds = () => s.on; const run = h.adapters.session.runUnit; h.adapters.session.runUnit = (...a) => { s.sessions += 1; return run(...a) }; return { h, s } }
const n = (h, sql, ...a) => h.ledger.db.prepare(sql).get(...a).c
const kinds = (h, ...names) => names.reduce((x, k) => x + n(h, 'SELECT COUNT(*) c FROM recovery_history WHERE kind=?', k), 0)
async function drive(h, tick, stop, max = 400) {
  for (let i = 0; i < max; i += 1) { if (stop()) return true; const r = await tick(); if (!r.progressed) h.clock.advance(Math.max(1000, (r.next_wakeup ?? 0) - h.clock.now() + 1)) }
  return stop()
}
const units = (h) => { h.adapters.tests.units = async () => ['unit-a', 'unit-b']; h.adapters.tests.runUnit = async () => ({ status: 0, counts: { tests: 1, pass: 1, fail: 0 } }); h.adapters.tests.verifyUnitStopped = async () => ({ verified: true }) }

/** name -> [adapter group, method, what a refusing port makes the adapter answer, {prepare, nth call that ends the activation, attempts: supervisor attempts that may have been counted BEFORE the end}] */
const CASES = {
  'worker attestation': ['worker', 'ensure', () => ({ ok: false, incident: 'worker_contaminated', code: CODE, detail: {} })],
  'first session unit': ['session', 'runUnit', refusedUnit],
  'stop of the session': ['worker', 'terminateSession', () => ({ verified: false })],
  'candidate derivation': ['git', 'deriveCandidate', () => ({ ok: false, code: CODE }), { paid: true }],
  'whole test run': ['tests', 'run', () => ({ passed: false, results: { passed: 0, failed: 0, skipped: 0 }, fingerprint: CODE, summary: '' }), { paid: true }],
  'list of test units': ['tests', 'units', thrown, { prepare: units, paid: true }],
  'one test unit': ['tests', 'runUnit', () => ({ status: null, lost: true }), { prepare: units, nth: 2, paid: true }],
  'issuer of the test evidence': ['issuer', 'testResults', () => ({ ok: false, code: 'ISSUER.REFUSED' }), { paid: true }],
  'digest after a review': ['git', 'treeDigestAfterReview', () => null, { paid: true }],
  'issuer of the review': ['issuer', 'review', () => ({ ok: false, code: 'ISSUER.REFUSED' }), { paid: true }],
  'golden image check': ['worker', 'verifyGolden', () => null, { attempts: 1, prepare: (h) => { h.adapters.worker.verifyGolden = async () => ({ read_only: true, sha256: '5'.repeat(64), sealed_sha256: '5'.repeat(64) }); h.adapters.worker.reprovisionOverlay = async () => ({ ok: true }); const f = h.adapters.worker.ensure; let first = true; h.adapters.worker.ensure = async (...a) => { if (first) { first = false; return { ok: false, incident: 'worker_contaminated', code: 'WORKER.ATTESTATION_MISMATCH', detail: {} } } return f(...a) } } }],
}
const baseline = (async () => { const { h, s } = world(); try { const id = h.submit(); assert.ok(await drive(h, () => h.engine.tick(), () => h.ledger.getTask(id).handoff_ready === 1)); return s.sessions } finally { h.close() } })()

for (const [name, [group, method, refusal, o = {}]] of Object.entries(CASES)) {
  for (const mode of ['engine', 'scheduler']) test(`the record ends during: ${name} (${mode})`, async () => {
    const { h, s } = world()
    try {
      o.prepare?.(h); const id = h.submit(); const real = h.adapters[group][method]; let seen = 0
      h.adapters[group][method] = (...a) => { seen += 1; if (s.on && seen === (o.nth ?? 1)) { s.on = false; return refusal() } if (!s.on) { s.calls += 1; return refusal() } return real.apply(h.adapters[group], a) }
      const sched = new Scheduler(h.engine); const tick = () => (mode === 'engine' ? h.engine.tick() : sched.round())
      assert.ok(await drive(h, tick, () => !s.on), 'the call was reached'); await tick(); s.calls = 0; const sessions = s.sessions; const execs = n(h, 'SELECT COUNT(*) c FROM executions'); const waits = () => JSON.stringify(h.ledger.db.prepare('SELECT * FROM waits').all()); const w0 = waits()
      for (let i = 0; i < 12; i += 1) { const r = await tick(); assert.deepEqual([r.progressed, r.held, r.code], [false, true, ACTIVATION_ENDED]); assert.ok(r.next_wakeup > h.clock.now()); h.clock.advance(10 * 60_000) }
      assert.deepEqual([s.calls, s.sessions, n(h, 'SELECT COUNT(*) c FROM executions')], [0, sessions, execs], 'two hours without an activation (less than the 6 h of the billing fact): no adapter call, no session')
      assert.equal(waits(), w0, 'no task is touched'); assert.equal(kinds(h, 'test_unit_interrupted'), 0, 'no interruption is counted')
      assert.equal(n(h, 'SELECT COUNT(*) c FROM retry_budgets'), 0, 'no retry budget'); assert.equal(n(h, 'SELECT COUNT(*) c FROM suspensions'), 0); assert.equal(n(h, 'SELECT COALESCE(SUM(attempts),0) c FROM recovery_attempts'), o.attempts ?? 0)
      assert.equal(kinds(h, 'stage_failure', 'remediation_entered', 'reviewer_modified_candidate', 'review_deliverable_discarded', 'scheduler_step_exception', 'worker_held_work_unpreserved', 'golden_candidate_built'), 0)
      assert.equal(kinds(h, 'incident_reported'), o.attempts ?? 0); assert.equal(n(h, "SELECT COUNT(*) c FROM reviews WHERE status IN ('verified_fail','invalidated')"), 0); assert.equal(n(h, 'SELECT COUNT(*) c FROM test_runs WHERE passed=0'), 0)
      assert.equal(n(h, "SELECT COUNT(*) c FROM outbox WHERE kind='genuine_blocker'"), 0, 'nothing for the owner'); assert.notEqual(h.ledger.getTask(id).state, 'blocked')
      s.on = true; assert.ok(await drive(h, tick, () => h.ledger.getTask(id).handoff_ready === 1), `completes afterwards (${h.ledger.getTask(id).state})`)
      if (o.paid) assert.equal(s.sessions, await baseline, 'no session was bought twice')
    } finally { h.close() }
  })
}

test('control: the same refusals while the activation holds are still charged, and a missing digest accuses nobody', async () => {
  const { h } = world()
  try {
    const id = h.submit(); const real = h.adapters.git.treeDigestAfterReview; let first = true; h.adapters.git.treeDigestAfterReview = (...a) => { if (first) { first = false; return null } return real.apply(h.adapters.git, a) }
    assert.ok(await drive(h, () => h.engine.tick(), () => h.ledger.getTask(id).handoff_ready === 1)); assert.equal(first, false)
    assert.equal(kinds(h, 'stage_failure'), 1); assert.equal(kinds(h, 'reviewer_modified_candidate', 'outcome_held_by_ended_activation'), 0)
  } finally { h.close() }
  const b = world(); try { b.h.submit(); b.h.adapters.tests.run = async () => ({ passed: false, results: {}, fingerprint: CODE, summary: '' }); assert.ok(await drive(b.h, () => b.h.engine.tick(), () => kinds(b.h, 'remediation_entered') > 0)) } finally { b.h.close() }
})

test('uncommitted work: a refused capture after a proven stop keeps the slot held, and recovery captures the work once the activation is back', async () => {
  const { h, s } = world()
  try {
    const id = h.submit(); const run = h.adapters.session.runUnit; const cap = h.adapters.git.captureSnapshot; const state = h.adapters.git.worktreeState; let once = true
    assert.ok(await drive(h, () => h.engine.tick(), () => h.ledger.getTask(id).state === 'implementing'))
    h.adapters.session.runUnit = (...a) => { if (once) { once = false; s.on = false; return refusedUnit() } return run(...a) }
    h.adapters.git.captureSnapshot = (...a) => (s.on ? cap.apply(h.adapters.git, a) : thrown()); h.adapters.git.worktreeState = (...a) => (s.on ? state.apply(h.adapters.git, a) : 'unknown')
    await h.engine.tick(); assert.equal(h.ledger.liveLeases().length, 1, 'the slot is still held'); assert.equal((await h.engine.tick()).code, ACTIVATION_ENDED)
    s.on = true; assert.ok(await drive(h, () => h.engine.tick(), () => h.ledger.getTask(id).handoff_ready === 1)); assert.equal(kinds(h, 'worker_recovered'), 1); assert.equal(kinds(h, 'stage_failure'), 0)
  } finally { h.close() }
})

for (const [method, answer] of [['cleanupGuest', () => ({ verified: false })], ['worktreeState', () => 'unknown']]) test(`the record ends inside the recovery of an orphaned slot (${method}): no attempt is counted, the slot is not given away`, async () => {
  const { h, s } = world()
  try {
    const id = h.submit(); const stop = h.adapters.worker.terminateSession; let first = true; h.adapters.worker.terminateSession = (...a) => { if (first) { first = false; return { verified: false } } return stop(...a) }
    assert.ok(await drive(h, () => h.engine.tick(), () => h.ledger.liveLeases().length === 1 && !first)); const g = method === 'worktreeState' ? h.adapters.git : h.adapters.worker; const real = g[method]
    let hit = 0; g[method] = (...a) => { if (hit === 0) { hit = 1; s.on = false } return s.on ? real.apply(g, a) : answer() }
    const r = await h.engine.tick(); assert.deepEqual([hit, r.held, r.code], [1, true, ACTIVATION_ENDED]); assert.equal(h.ledger.liveLeases().length, 1); assert.equal(n(h, 'SELECT COALESCE(SUM(attempts),0) c FROM recovery_attempts'), 0)
    s.on = true; assert.ok(await drive(h, () => h.engine.tick(), () => h.ledger.getTask(id).handoff_ready === 1)); assert.equal(kinds(h, 'worker_recovered'), 1)
  } finally { h.close() }
})

test('worker-wide preservation: a refusal after the activation ended is never a durable hold on every hosted task', async () => {
  const { h, s } = world()
  try {
    h.adapters.git.confirmPreserved = async () => ({ ok: false, code: CODE }); h.adapters.git.hostedWorktrees = async () => ({ ok: false, code: CODE }); s.on = false
    assert.equal((await preserveWorkerWide(h.engine, { reason: 'T' })).transient, true); const id = h.submit(); h.adapters.git.hostedWorktrees = async () => ({ ok: true, prior: null, tasks: [{ task_id: id, state: 'unpreserved', checkpoint_digest: null }] })
    const r = await preserveWorkerWide(h.engine, { reason: 'T', initiator: id }); assert.deepEqual([r.ok, r.transient], [false, true]); assert.equal(h.ledger.meta(WORKER_HOLD_META) ?? null, null)
    s.on = true; assert.equal((await preserveWorkerWide(h.engine, { reason: 'T', initiator: id })).transient, false, 'control'); assert.notEqual(h.ledger.meta(WORKER_HOLD_META) ?? null, null)
  } finally { h.close() }
})

test('who answers: a simulated engine always holds; without a real or test assembly nothing holds; a live engine that cannot answer counts as ended', () => {
  const { h } = world(); try { assert.equal(new Engine({ ledger: h.ledger, policy: h.policy, adapters: h.adapters, snapshotRoot: h.dirs.snapshots }).activationHolds(), true) } finally { h.close() }
  let say = () => true; class Asked extends Engine { static admitLive() {} static activationHolds() { return say() } }
  { const w = world(); try { const e = new Asked({ ledger: w.h.ledger, policy: w.h.policy, adapters: w.h.adapters, mode: 'live', snapshotRoot: w.h.dirs.snapshots }); assert.equal(e.activationHolds(), true); for (const bad of [() => false, () => 'yes', () => undefined, thrown]) { say = bad; assert.equal(e.activationHolds(), false) } } finally { w.h.close() } }
  assert.equal(Engine.activationHolds({ adapters: {} }), false); assert.equal(InertAssemblyEngine.activationHolds({ adapters: {} }), false)
  assert.deepEqual([{}, { mode: 'simulated' }, { mode: 'live' }, { mode: 'live', activationHolds: () => true }, { activationHolds: () => 'yes' }].map(activationEnded), [false, false, true, false, true])
})

test('admission is refused as a wait that names the reason; a record that ends in an idle tick still gives a time to ask again', async () => {
  const { h, s } = world()
  try {
    const id = h.submit(); s.on = false; const a = await h.engine.checkAdmission(id, h.engine.needFor('planning')); assert.deepEqual([a.ok, a.kind, a.state, a.reason, a.codes], [false, 'wait', 'waiting_resources', 'HOST_UNRESPONSIVE', [ACTIVATION_ENDED]]); assert.ok(a.eligible_at > h.clock.now())
  } finally { h.close() }
  const b = world(); try { let asked = 0; b.h.engine.activationHolds = () => { asked += 1; return asked === 1 }; const r = await b.h.engine.tick(); assert.deepEqual([r.held, r.code], [true, ACTIVATION_ENDED]); assert.ok(r.next_wakeup > b.h.clock.now()) } finally { b.h.close() }
})

test('delivery: a record that ends during the reauthorization of a push is a proven non-dispatch that charges nothing; the same push goes out once the activation is back', async () => {
  const h = await rh(); const own = h.delivery.effectGate; const orig = h.delivery.validator.bind(h.delivery); let ended = false; const push = 'publish_candidate_branch'
  const inactive = createEffectGate({ containment: h.trust.containment, sealGate: h.trust.sealGate, exclusion: () => h.delivery.exclusion, activation: testActivation() }) // a gate that is NOT simulated: with today's register no record activates anything
  h.delivery.validator = (action) => { const v = orig(action); return async (p, t) => { if (action === push && !ended && intentsOf(h, push).some((i) => i.status === 'intended')) { h.delivery.effectGate = inactive; ended = true } return v(p, t) } }
  try {
    const a = api(h); for (let i = 0; i < 300 && !ended; i += 1) { await h.engine.tick(); await h.delivery.tick(); h.clock.advance(60_000) }
    assert.equal(ended, true); const state = st(h, a); const check = () => { assert.equal(ghOps(h, 'push_ref').length, 0); assert.deepEqual(intentsOf(h, push).map((i) => [i.status, i.dispatched_at]), [['intended', null]]); assert.equal(n(h, "SELECT COUNT(*) c FROM retry_budgets WHERE stage LIKE 'delivery:%'"), 0); assert.equal(n(h, 'SELECT COUNT(*) c FROM suspensions'), 0) }
    check(); for (let i = 0; i < 12; i += 1) { assert.deepEqual([(await h.delivery.tick()).blocked, st(h, a)], [ACTIVATION_ENDED, state]); h.clock.advance(10 * 60_000) } check()
    h.delivery.effectGate = own; const r = await h.drive({ until: () => st(h, a) === 'completed', maxRounds: 2500 }); assert.ok(r.done, st(h, a)); assert.equal(ghOps(h, 'push_ref').length, 1)
    // control: every other refusal is still charged
    h.delivery.afterEffect(a, 'probe', { status: 'refused', code: 'CONTAINMENT.ENGAGED' }); h.delivery.afterEffect(a, 'probe', { status: 'refused', code: ACTIVATION_ENDED }); assert.deepEqual(h.ledger.db.prepare("SELECT fingerprint, attempts FROM retry_budgets WHERE stage='delivery:probe'").all().map((x) => ({ ...x })), [{ fingerprint: 'probe:CONTAINMENT.ENGAGED', attempts: 1 }])
  } finally { h.close() }
})

test('owner notices: a refused notice port loses nothing and never gives up; the same notice goes out once the activation is back', async () => {
  const { h } = world()
  try {
    const sent = []; let on = false; h.adapters.notifier = createOwnerNotifier({ port: { call: async (op, args) => { if (!on) thrown(); sent.push(args.text); return { status: 200, body: { delivered: true } } } }, custody: { credentialFor: () => ({ scope: 'notifier' }) }, generation: () => ({}) }); h.engine.adapters.notifier = h.adapters.notifier
    h.submit(); const open = () => n(h, "SELECT COUNT(*) c FROM outbox WHERE status<>'sent'"); assert.ok(await drive(h, () => h.engine.tick(), () => open() > 0)); const waiting = open()
    for (let i = 0; i < 100; i += 1) { await h.engine.deliverOutbox(); h.clock.advance(61_000) }
    assert.equal(sent.length, 0); assert.equal(open(), waiting); on = true; await h.engine.deliverOutbox(); assert.equal(sent.length, waiting); assert.equal(open(), 0)
  } finally { h.close() }
})
