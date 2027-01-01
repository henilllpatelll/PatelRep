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
import { UNIT_DEFAULTS, markHeld, markLost, openGroup, startUnit, unitsOf } from '../orchestrator/test-units.mjs'
import { InertAssemblyEngine, testActivation } from './support/inert-live-assembly.mjs'
import { pendingIncident, reportIncident, superviseIncident, superviseOrphan } from '../orchestrator/recovery-supervisor.mjs'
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
/** the approvals of the test run and of the independent review run out (7 h) once the security review is accepted: the handoff has to re-attest them, and that issuer call is the one the record ends in */
const expireAfterSecurityReview = (h) => { let fired = false; h.engine.hookFn = (name) => { if (name === 'after_evidence_accepted' && !fired && n(h, "SELECT COUNT(*) c FROM evidence WHERE evidence_type='security_review'") === 1) { fired = true; h.clock.advance(7 * 3600_000) } } }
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
  'issuer at the re-attestation of the handoff': ['issuer', 'testResults', () => ({ ok: false, code: 'ISSUER.REFUSED' }), { nth: 2, prepare: expireAfterSecurityReview, paid: true }],
  'golden image check': ['worker', 'verifyGolden', () => null, { attempts: 1, prepare: (h) => { h.adapters.worker.verifyGolden = async () => ({ read_only: true, sha256: '5'.repeat(64), sealed_sha256: '5'.repeat(64) }); h.adapters.worker.reprovisionOverlay = async () => ({ ok: true }); const f = h.adapters.worker.ensure; let first = true; h.adapters.worker.ensure = async (...a) => { if (first) { first = false; return { ok: false, incident: 'worker_contaminated', code: 'WORKER.ATTESTATION_MISMATCH', detail: {} } } return f(...a) } } }],
}
const baseline = (async () => { const { h, s } = world(); try { const id = h.submit(); assert.ok(await drive(h, () => h.engine.tick(), () => h.ledger.getTask(id).handoff_ready === 1)); return s.sessions } finally { h.close() } })()

for (const [name, [group, method, refusal, o = {}]] of Object.entries(CASES)) {
  for (const mode of ['engine', 'scheduler'])
  test(`the record ends during: ${name} (${mode})`, async () => {
    const { h, s } = world()
    try {
      o.prepare?.(h); const id = h.submit(); const real = h.adapters[group][method]; let seen = 0
      h.adapters[group][method] = (...a) => { seen += 1; if (s.on && seen === (o.nth ?? 1)) { s.on = false; return refusal() } if (!s.on) { s.calls += 1; return refusal() } return real.apply(h.adapters[group], a) }
      const sched = new Scheduler(h.engine); const tick = async () => { try { return await (mode === 'engine' ? h.engine.tick() : sched.round()) } catch (err) { if (err?.code === CODE) assert.fail(`a tick threw ${CODE}: an ended record never escapes a tick`); throw err } }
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

test('a step that throws as the record ends is no failure of the task: the round charges and backs off nothing, and the task completes afterwards (scheduler)', async () => {
  const { h, s } = world()
  try {
    const id = h.submit(); const real = h.adapters.git.deriveCandidate; let threw = 0
    h.adapters.git.deriveCandidate = (...a) => { if (s.on && threw === 0) { s.on = false; threw += 1; throw new Error('boom: not a code') } return real.apply(h.adapters.git, a) }
    const sched = new Scheduler(h.engine); const round = () => sched.round()
    assert.ok(await drive(h, round, () => !s.on), 'the call was reached'); assert.equal(threw, 1, 'the step really threw once, outside any catch of its own')
    for (let i = 0; i < 4; i += 1) { const r = await round(); assert.deepEqual([r.progressed, r.held, r.code], [false, true, ACTIVATION_ENDED]); h.clock.advance(10 * 60_000) }
    assert.equal(kinds(h, 'scheduler_step_exception'), 0, 'no step exception is recorded'); assert.equal(n(h, "SELECT COUNT(*) c FROM meta WHERE key LIKE 'step_exc:%'"), 0, 'no back-off is persisted'); assert.equal(n(h, 'SELECT COUNT(*) c FROM suspensions'), 0)
    s.on = true; assert.ok(await drive(h, round, () => h.ledger.getTask(id).handoff_ready === 1), `completes afterwards (${h.ledger.getTask(id).state})`)
  } finally { h.close() }
})

test('control: the same refusals while the activation holds are still charged, and a missing digest accuses nobody', async () => {
  const { h } = world()
  try {
    const id = h.submit(); const real = h.adapters.git.treeDigestAfterReview; let first = true; h.adapters.git.treeDigestAfterReview = (...a) => { if (first) { first = false; return null } return real.apply(h.adapters.git, a) }
    assert.ok(await drive(h, () => h.engine.tick(), () => h.ledger.getTask(id).handoff_ready === 1)); assert.equal(first, false)
    assert.equal(kinds(h, 'stage_failure'), 1); assert.equal(kinds(h, 'reviewer_modified_candidate', 'outcome_held_by_ended_activation'), 0)
  } finally { h.close() }
  const b = world(); try { b.h.submit(); b.h.adapters.tests.run = async () => ({ passed: false, results: {}, fingerprint: CODE, summary: '' }); assert.ok(await drive(b.h, () => b.h.engine.tick(), () => kinds(b.h, 'remediation_entered') > 0)) } finally { b.h.close() }
})

// Fix round P1: an issuer that answers with an ACTIVATION code (it reads the record itself) signed nothing, so the paid review stays submitted; ONE failure is charged and the next try asks the issuer for the SAME review.
for (const code of ['ACTIVATION.UNAVAILABLE', 'ACTIVATION.NOT_ACTIVE:finalize_review', 'MILESTONE.ABOVE_CEILING'])
  test(`an issuer that refuses with ${code} while the engine's activation holds keeps the paid review, charges one failure and is asked again for the same review`, async () => {
  const { h, s } = world()
  try {
    const id = h.submit(); const real = h.adapters.issuer.review; const asked = []
    h.adapters.issuer.review = (...a) => { asked.push([a[0], a[2]]); return asked.length === 1 ? { ok: false, code } : real.apply(h.adapters.issuer, a) }
    assert.ok(await drive(h, () => h.engine.tick(), () => asked.length >= 1)); assert.equal(s.on, true)
    assert.equal(h.ledger.db.prepare('SELECT status FROM reviews WHERE review_id=?').get(asked[0][1]).status, 'submitted', 'the paid review is kept'); assert.equal(kinds(h, 'stage_failure'), 1, 'one failure is charged as for any refusal')
    assert.ok(await drive(h, () => h.engine.tick(), () => h.ledger.getTask(id).handoff_ready === 1)); assert.deepEqual(asked[1], asked[0], 'the next try asks for the same review of the same kind')
    assert.equal(kinds(h, 'stage_failure'), 1); assert.equal(n(h, "SELECT COUNT(*) c FROM reviews WHERE status='invalidated'"), 0); assert.equal(n(h, 'SELECT COALESCE(SUM(attempts),0) c FROM retry_budgets'), 1)
    assert.equal(s.sessions, await baseline, 'no session was bought twice')
  } finally { h.close() }
})

// Opposite: a refusal that is no transport and no activation code is substantive and invalidates the review as before.
for (const code of ['ISSUER.REFUSED', 'MILESTONE.ABOVE_CEILING_X', 'MILESTONE.NOT_REACHABLE'])
  test(`an issuer that refuses with ${code} invalidates the review as always`, async () => {
  const { h, s } = world()
  try {
    const id = h.submit(); const real = h.adapters.issuer.review; const asked = []
    h.adapters.issuer.review = (...a) => { asked.push([a[0], a[2]]); return asked.length === 1 ? { ok: false, code } : real.apply(h.adapters.issuer, a) }
    assert.ok(await drive(h, () => h.engine.tick(), () => asked.length >= 1))
    assert.equal(h.ledger.db.prepare('SELECT status FROM reviews WHERE review_id=?').get(asked[0][1]).status, 'invalidated'); assert.equal(kinds(h, 'stage_failure'), 1)
    assert.ok(await drive(h, () => h.engine.tick(), () => h.ledger.getTask(id).handoff_ready === 1)); assert.notEqual(asked[1][1], asked[0][1], 'a new review is asked for'); assert.ok(s.sessions > await baseline, 'the invalidated review had to be bought again')
  } finally { h.close() }
})

// Fix round P2: a unit whose outcome stayed unknown because the record ended is recorded as interrupted WITHOUT adding to the count; the mark is gone at the next start.
test('the record ends four times during the same test unit: no interruption is counted, no suspension, the task completes', async () => {
  const { h, s } = world()
  try {
    units(h); const id = h.submit(); const run = h.adapters.tests.runUnit; let ends = 0; const tick = () => h.engine.tick()
    h.adapters.tests.runUnit = (...a) => { if (a[0].unit === 'unit-b' && ends < 4) { ends += 1; s.on = false; return { status: null, lost: true } } return run(...a) }
    for (let i = 1; i <= 4; i += 1) {
      assert.ok(await drive(h, tick, () => !s.on)); assert.equal((await tick()).code, ACTIVATION_ENDED)
      const row = h.ledger.db.prepare("SELECT status, result_json FROM test_units WHERE unit_id='unit-b'").get(); assert.equal(row.status, 'running'); assert.equal(JSON.parse(row.result_json).held_by_activation, true, 'the held unit carries the mark')
      s.on = true
    }
    assert.ok(await drive(h, tick, () => h.ledger.getTask(id).handoff_ready === 1), `completes (${h.ledger.getTask(id).state})`)
    assert.equal(n(h, 'SELECT COALESCE(SUM(interruptions),0) c FROM test_units'), 0, 'no interruption is counted'); assert.equal(n(h, 'SELECT COUNT(*) c FROM suspensions'), 0); assert.equal(n(h, 'SELECT COUNT(*) c FROM retry_budgets'), 0)
    const rec = h.ledger.recoveryHistory(id).filter((r) => r.kind === 'test_unit_interrupted'); assert.equal(rec.length, 4); assert.ok(rec.every((r) => r.detail.held_by_activation === true && r.detail.unit === 'unit-b'))
    assert.equal(unitsOf(h.ledger, rec[0].detail.group_id).find((u) => u.unit_id === 'unit-b').attempts, 5)
  } finally { h.close() }
})

test('the mark belongs to a held unit only: an unmarked lost unit is counted, a marked one is not, and a marked unit that is started again and then really lost is counted', () => {
  const { h } = world()
  try {
    const L = h.ledger; const count = (u) => unitsOf(L, 'g').find((x) => x.unit_id === u)
    openGroup(L, { groupId: 'g', units: ['held', 'plain'] }); for (const u of ['held', 'plain']) startUnit(L, 'g', u, {}); markHeld(L, 'g', 'held')
    assert.deepEqual(markLost(L, 'g').map((x) => [x.unit, x.held]), [['held', true], ['plain', false]])
    assert.deepEqual([count('held').interruptions, count('held').status, count('held').result.held_by_activation], [0, 'interrupted_ambiguous', undefined], 'recorded as interrupted, uncounted, mark gone')
    assert.deepEqual([count('plain').interruptions, count('plain').status], [1, 'interrupted_ambiguous'])
    startUnit(L, 'g', 'held', { rerun_of: 'interrupted_ambiguous' }); assert.equal(count('held').result.held_by_activation, undefined, 'the mark is gone at the new start')
    assert.deepEqual(markLost(L, 'g').map((x) => [x.unit, x.held]), [['held', false]]); assert.equal(count('held').interruptions, 1, 'really lost after the resume: counted')
    assert.equal(markHeld(L, 'g', 'plain').changes, 0, 'only a running unit is marked')
  } finally { h.close() }
})

// Second round R1: the mark excuses only an ambiguous loss, and only for the first maxUncountedStarts starts of the unit.
test('a marked unit is excused only when the loss is ambiguous: with a reaper record in its window it is counted, and the detail says whether the loss was excused', () => {
  const { h } = world()
  try {
    const L = h.ledger; openGroup(L, { groupId: 'r', units: ['k'] }); startUnit(L, 'r', 'k', {}); markHeld(L, 'r', 'k')
    const [x] = markLost(L, 'r', { reaper: { kind: 'low_memory_reaper', at: L.now() } }); assert.deepEqual([x.kind, x.marked, x.held], ['verified_resource_kill', true, false])
    assert.deepEqual([unitsOf(L, 'r')[0].status, unitsOf(L, 'r')[0].interruptions], ['interrupted_resource', 1], 'a proven resource kill is always counted')
  } finally { h.close() }
})
test('a marked unit is excused for its first maxUncountedStarts starts and counted from the next one', () => {
  const { h } = world()
  try {
    const L = h.ledger; const max = UNIT_DEFAULTS.maxUncountedStarts; const row = () => unitsOf(L, 'm')[0]; openGroup(L, { groupId: 'm', units: ['k'] }); assert.equal(max, 10)
    for (let i = 1; i <= max; i += 1) { startUnit(L, 'm', 'k', {}); markHeld(L, 'm', 'k'); assert.equal(row().attempts, i); const [x] = markLost(L, 'm'); assert.deepEqual([x.marked, x.held, row().interruptions], [true, true, 0], `start ${i} is excused`) }
    startUnit(L, 'm', 'k', {}); markHeld(L, 'm', 'k'); assert.equal(row().attempts, max + 1); const [y] = markLost(L, 'm'); assert.deepEqual([y.marked, y.held, row().interruptions], [true, false, 1], 'start 11 is counted')
  } finally { h.close() }
})
// Third round R8, on the way of the ENGINE: the adapter's answer comes through runUnit and is classified at the hold like in the normal branch; only an ambiguous answer is marked.
const KILL = (h) => ({ status: null, signal: 'SIGKILL', reaper: { kind: 'low_memory_reaper', at: h.clock.now() } })
for (const [name, answer, low, marked] of [
  ['a signal with a reaper record', KILL, false, false], ['a signal with free memory below the floor', () => ({ status: null, signal: 'SIGKILL' }), true, false],
  ['a signal alone with enough memory', () => ({ status: null, signal: 'SIGKILL' }), false, true], ['no answer at all (lost)', () => ({ status: null, lost: true }), false, true],
])
  test(`the record ends during a unit that answers with ${name}: ${marked ? 'marked, excused at the resume' : 'not marked, counted at the resume'}`, async () => {
  const { h, s } = world()
  try {
    units(h); const id = h.submit(); const run = h.adapters.tests.runUnit; const mem = { free: 6200 }; const real = h.adapters.resources.sample.bind(h.adapters.resources); const tick = () => h.engine.tick(); let ended = false
    h.adapters.resources.sample = () => { const x = real(); x.host.available_mb = mem.free; return x }
    h.adapters.tests.runUnit = (...a) => { if (a[0].unit === 'unit-b' && !ended) { ended = true; s.on = false; if (low) mem.free = 1400; return answer(h) } return run(...a) }
    assert.ok(await drive(h, tick, () => !s.on)); assert.equal((await tick()).code, ACTIVATION_ENDED)
    const row = h.ledger.db.prepare("SELECT status, interruptions, result_json FROM test_units WHERE unit_id='unit-b'").get(); assert.deepEqual([row.status, row.interruptions, JSON.parse(row.result_json).held_by_activation === true], ['running', 0, marked], 'still running, nothing recorded; marked only when ambiguous')
    s.on = true; mem.free = 6200; assert.ok(await drive(h, tick, () => h.ledger.getTask(id).handoff_ready === 1))
    assert.equal(n(h, 'SELECT COALESCE(SUM(interruptions),0) c FROM test_units'), marked ? 0 : 1)
    assert.deepEqual(h.ledger.recoveryHistory(id).filter((r) => r.kind === 'test_unit_interrupted').map((r) => r.detail.held_by_activation), [marked ? true : undefined])
  } finally { h.close() }
})

test('a unit that ends together with the record at every start still ends in the suspension that the owner sees, after a bounded number of starts', async () => {
  const { h, s } = world()
  try {
    units(h); const id = h.submit(); const run = h.adapters.tests.runUnit; const tick = () => h.engine.tick(); const suspended = () => n(h, 'SELECT COUNT(*) c FROM suspensions') > 0
    h.adapters.tests.runUnit = (...a) => { if (a[0].unit === 'unit-b') { s.on = false; return { status: null, lost: true } } return run(...a) }
    for (let i = 0; i < 40 && !suspended(); i += 1) { assert.ok(await drive(h, tick, () => !s.on || suspended())); if (suspended()) break; await tick(); s.on = true }
    assert.ok(suspended(), 'ends in a suspension'); assert.equal(h.ledger.getSuspension(id)?.cause, 'TEST_UNIT_INTERRUPTED_REPEATEDLY')
    const b = unitsOf(h.ledger, h.ledger.recoveryHistory(id).find((r) => r.kind === 'test_unit_interrupted').detail.group_id).find((u) => u.unit_id === 'unit-b')
    assert.equal(b.attempts, UNIT_DEFAULTS.maxUncountedStarts + UNIT_DEFAULTS.maxAmbiguousReruns + 1, 'ten excused starts, three counted ones'); assert.equal(b.interruptions, UNIT_DEFAULTS.maxAmbiguousReruns + 1)
  } finally { h.close() }
})

/** a task whose closed lease is held unverified, with a pending `unverified_termination` incident; every call of the worker adapter is counted (the fixture worker proves the stop as soon as it is asked) */
const heldLease = (h) => {
  const L = h.ledger; const id = h.submit(); L.transition(id, 'queued'); L.transition(id, 'planning')
  const lease = L.acquireLease({ taskId: id, role: 'planner', stage: 'planning', model: 'sonnet', effort: 'high' }).lease; L.closeLease(lease, { terminationVerified: false, endReason: 'X' })
  const asked = { n: 0 }; for (const [group, fns] of Object.entries(h.adapters)) for (const name of Object.keys(fns)) { if (group !== 'worker' || typeof fns[name] !== 'function') continue; const real = fns[name]; fns[name] = (...a) => { asked.n += 1; return real.apply(fns, a) } }
  reportIncident(L, id, { kind: 'unverified_termination', stage: 'planning' })
  return { id, lease: L.liveLeases().find((l) => l.task_id === id), asked }
}
const attempts = (h) => n(h, 'SELECT COALESCE(SUM(attempts),0) c FROM recovery_attempts')

test('an orphaned lease is not reconciled while the record is gone: no worker call, no attempt, and the slot stays held until the record is back', async () => {
  const { h, s } = world()
  try {
    const { id, lease, asked } = heldLease(h); assert.ok(lease, 'the lease is live and held'); const before = attempts(h); const reported = kinds(h, 'incident_reported'); s.on = false
    assert.deepEqual(await superviseOrphan(h.engine, lease), { cleared: false, code: ACTIVATION_ENDED, next_at: h.clock.now() + h.engine.cfg.resourceRecheckMs })
    assert.equal(asked.n, 0, 'no call of the worker adapter'); assert.equal(attempts(h), before, 'no attempt is counted'); assert.equal(kinds(h, 'incident_reported'), reported); assert.ok(h.ledger.leaseOfTask(id), 'the slot stays held')
    s.on = true; const r = await superviseOrphan(h.engine, lease); assert.equal(r.cleared, true, 'once the record is back the same lease is reconciled'); assert.ok(asked.n > 0)
  } finally { h.close() }
})

test('a pending incident is left as it is while the record is gone: no attempt is used up, and it is handled once the record is back', async () => {
  const { h, s } = world()
  try {
    const { id, asked } = heldLease(h); const before = attempts(h); s.on = false
    assert.deepEqual(await superviseIncident(h.engine, id), { progressed: false }); assert.equal(asked.n, 0, 'no call of the worker adapter'); assert.equal(attempts(h), before, 'no attempt is used up'); assert.equal(pendingIncident(h.ledger, id)?.kind, 'unverified_termination', 'the incident stays pending'); assert.ok(h.ledger.leaseOfTask(id))
    s.on = true; assert.equal((await superviseIncident(h.engine, id)).action, 'termination_verified'); assert.equal(h.ledger.leaseOfTask(id), null, 'handled afterwards, with its first attempt')
  } finally { h.close() }
})

test('a record that ends inside the proof that a unit left running is stopped: no unproven-workload note and no wait clock are started, and the task completes once the record is back', async () => {
  const { h, s } = world()
  try {
    units(h); const id = h.submit(); const run = h.adapters.tests.runUnit; const tick = () => h.engine.tick(); let first = true
    h.adapters.tests.runUnit = (...a) => { if (a[0].unit === 'unit-b' && first) { first = false; s.on = false; return { status: null, lost: true } } return run(...a) }
    assert.ok(await drive(h, tick, () => !s.on)); assert.equal((await tick()).code, ACTIVATION_ENDED); assert.equal(h.ledger.db.prepare("SELECT status FROM test_units WHERE unit_id='unit-b'").get().status, 'running', 'a unit is left running')
    let proofs = 0; h.adapters.tests.verifyUnitStopped = async () => { proofs += 1; if (proofs === 1) { s.on = false; return { verified: false } } return { verified: true } }
    s.on = true; assert.ok(await drive(h, tick, () => !s.on), 'the proof was reached'); assert.equal(proofs, 1); const r = await tick(); assert.deepEqual([r.progressed, r.held, r.code], [false, true, ACTIVATION_ENDED])
    assert.equal(kinds(h, 'test_unit_workload_unverified'), 0, 'no note that the workload is unproven'); assert.equal(n(h, "SELECT COUNT(*) c FROM meta WHERE key LIKE 'unit_wait_since:%'"), 0, 'no wait clock starts'); assert.equal(n(h, 'SELECT COUNT(*) c FROM suspensions'), 0)
    s.on = true; assert.ok(await drive(h, tick, () => h.ledger.getTask(id).handoff_ready === 1), `completes (${h.ledger.getTask(id).state})`)
  } finally { h.close() }
})

test('a record that ends inside a unit that still answers a real exit status: that result counts, no further unit starts while the record is gone, and the task completes afterwards', async () => {
  const { h, s } = world()
  try {
    units(h); const id = h.submit(); const run = h.adapters.tests.runUnit; const tick = () => h.engine.tick(); const started = []; let ended = false
    h.adapters.tests.runUnit = (...a) => { started.push([a[0].unit, s.on]); if (a[0].unit === 'unit-a' && !ended) { ended = true; s.on = false; return { status: 0, counts: { tests: 1, pass: 1, fail: 0 } } } return run(...a) }
    assert.ok(await drive(h, tick, () => !s.on), 'the first unit ended the record'); const r = await tick(); assert.deepEqual([r.progressed, r.held, r.code], [false, true, ACTIVATION_ENDED])
    assert.deepEqual(started, [['unit-a', true]], 'no second unit was started while the record was gone'); assert.deepEqual(h.ledger.db.prepare('SELECT unit_id, status FROM test_units ORDER BY unit_id').all().map((u) => [u.unit_id, u.status]), [['unit-a', 'passed'], ['unit-b', 'pending']])
    s.on = true; assert.ok(await drive(h, tick, () => h.ledger.getTask(id).handoff_ready === 1), `completes (${h.ledger.getTask(id).state})`); assert.equal(started.filter(([u]) => u === 'unit-a').length, 1, 'the unit that ended with a real status is not run again')
  } finally { h.close() }
})

// Fix round P3 (opposite of the cases above): the adapter does NOT come back honest. The activation ends inside the call, the held tick judges nothing, and once the record is back the SAME bad result is judged as always.
const P3 = {
  'a contaminated worker is reported and replaced': ['worker', 'ensure', () => ({ ok: false, incident: 'worker_contaminated', code: CODE, detail: {} }), () => ({ ok: false, incident: 'worker_contaminated', code: 'WORKER.ATTESTATION_MISMATCH', detail: {} }), { once: true, prepare: (h) => { h.adapters.worker.verifyGolden = async () => ({ read_only: true, sha256: '5'.repeat(64), sealed_sha256: '5'.repeat(64) }); h.adapters.worker.reprovisionOverlay = async () => ({ ok: true }) } },
    (h) => n(h, 'SELECT COUNT(*) c FROM tasks WHERE handoff_ready=1') > 0, (h) => { assert.equal(kinds(h, 'incident_reported'), 1); assert.deepEqual([kinds(h, 'quarantined'), kinds(h, 'worker_replaced')], [1, 1], 'the contaminated worker is quarantined and replaced'); assert.equal(kinds(h, 'outcome_held_by_ended_activation'), 1) }],
  'a failing test unit leads to a failed run and remediation': ['tests', 'runUnit', () => ({ status: null, lost: true }), () => ({ status: 1, counts: { tests: 1, pass: 0, fail: 1, skipped: 0, cancelled: 0 } }), { prepare: units, nth: 2 },
    (h) => kinds(h, 'remediation_entered') > 0, (h) => { assert.equal(n(h, 'SELECT COUNT(*) c FROM test_runs WHERE passed=0'), 1); assert.equal(n(h, "SELECT COUNT(*) c FROM test_units WHERE status='failed' AND unit_id='unit-b'"), 1); assert.equal(n(h, 'SELECT COALESCE(SUM(interruptions),0) c FROM test_units'), 0, 'the lost try is not a failure and not an interruption'); assert.equal(h.ledger.recoveryHistory(h.ledger.db.prepare('SELECT task_id FROM tasks').get().task_id).find((r) => r.kind === 'remediation_entered').detail.fingerprint, 'test:units:unit-b') }],
  'a failing whole test run leads to a failed run and remediation': ['tests', 'run', () => ({ passed: false, results: { passed: 0, failed: 0, skipped: 0 }, fingerprint: CODE, summary: '' }), () => ({ passed: false, results: { passed: 0, failed: 1, skipped: 0 }, fingerprint: 'TEST.FAILS', summary: 'one failing test' }), {},
    (h) => kinds(h, 'remediation_entered') > 0, (h) => { assert.equal(n(h, 'SELECT COUNT(*) c FROM test_runs WHERE passed=0'), 1); assert.equal(h.ledger.recoveryHistory(h.ledger.db.prepare('SELECT task_id FROM tasks').get().task_id).find((r) => r.kind === 'remediation_entered').detail.fingerprint, 'test:TEST.FAILS') }],
  'a reviewer that changed the candidate is recorded as such': ['git', 'treeDigestAfterReview', () => null, () => 'f'.repeat(64), {},
    (h) => kinds(h, 'reviewer_modified_candidate') > 0, (h) => { assert.equal(kinds(h, 'reviewer_modified_candidate'), 1); assert.equal(n(h, "SELECT COUNT(*) c FROM reviews WHERE status='verified_fail'"), 1); assert.equal(kinds(h, 'stage_failure'), 1) }],
  'a substantive refusal of the issuer invalidates the review': ['issuer', 'review', () => ({ ok: false, code: 'ISSUER.REFUSED' }), () => ({ ok: false, code: 'ISSUER.REFUSED' }), {},
    (h) => n(h, "SELECT COUNT(*) c FROM reviews WHERE status='invalidated'") > 0, (h) => { assert.equal(n(h, "SELECT COUNT(*) c FROM reviews WHERE status='invalidated'"), 1); assert.equal(kinds(h, 'stage_failure'), 1) }],
}
for (const [name, [group, method, refusal, badResult, o, done, check]] of Object.entries(P3)) for (const mode of ['engine', 'scheduler'])
  test(`the result stays bad after the record is back: ${name} (${mode})`, async () => {
  const { h, s } = world()
  try {
    o.prepare?.(h); h.submit(); const real = h.adapters[group][method]; let seen = 0; let ended = false; let badGiven = 0
    h.adapters[group][method] = (...a) => { seen += 1; if (s.on && !ended && seen === (o.nth ?? 1)) { s.on = false; ended = true; return refusal() } if (!s.on) return refusal(); if (ended && !(o.once && badGiven > 0)) { badGiven += 1; return badResult() } return real.apply(h.adapters[group], a) }
    const sched = new Scheduler(h.engine); const tick = () => (mode === 'engine' ? h.engine.tick() : sched.round())
    assert.ok(await drive(h, tick, () => !s.on), 'the call was reached'); await tick()
    assert.equal(kinds(h, 'stage_failure', 'remediation_entered', 'reviewer_modified_candidate', 'incident_reported'), 0, 'nothing is judged while the record is gone'); assert.equal(n(h, "SELECT COUNT(*) c FROM reviews WHERE status IN ('verified_fail','invalidated')"), 0); assert.equal(n(h, 'SELECT COUNT(*) c FROM test_runs WHERE passed=0'), 0)
    s.on = true; assert.ok(await drive(h, tick, () => done(h)), 'the bad result is judged once the record is back'); assert.ok(badGiven >= 1, 'the bad result was given after the record was back'); check(h)
  } finally { h.close() }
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

for (const [method, answer] of [['cleanupGuest', () => ({ verified: false })], ['worktreeState', () => 'unknown']])
  test(`the record ends inside the recovery of an orphaned slot (${method}): no attempt is counted, the slot is not given away`, async () => {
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
