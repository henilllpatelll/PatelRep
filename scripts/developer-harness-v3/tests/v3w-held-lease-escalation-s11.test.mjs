// Gamma Session 11 — Sonnet S10 F1 as BEHAVIOUR: a held lease reaches the documented bound (doc 25 §1 "unverified termination": re-verified with persisted back-off, the slot stays HELD, after the
// bound blocked ISOLATION_UNPROVEN with one package) through the PRODUCTION scheduling — Engine.tick (the scheduler round and the start-up reconciliation share the same path). No incident is seeded and
// superviseIncident is never called by a test. Held work (S9 N1) goes to the owner instead and is never counted into exhaustion. The first uncertain unit, a later one, a restart mid-back-off, recovery
// before the bound, the owner's resolution, an ordinary orphan (control) and the earlier unproven-end path (classification kept) are covered. Through the live-mode control path
// (tests/support/live-recovery-world.mjs: the live engine, the real session runner, IPC client, account service, live adapters and ledger over the disposable worker). Every window is held by a controlled
// barrier and asserted reached: a FIXTURE error is never an assertion. The fixture clock is advanced to just before and exactly at every persisted deadline. Hermetic; NOT live acceptance.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { recoverOnStart } from '../orchestrator/recovery.mjs'
import { pendingIncident } from '../orchestrator/recovery-supervisor.mjs'
import { governorsOf } from '../ops/projection/system.mjs'
import { classify } from '../ops/notify/policy.mjs'
import { formatNotification } from '../ops/notify/format.mjs'
import { implementingTask, liveWorld, supported } from './support/live-recovery-world.mjs'

const X = () => ({ signal: new AbortController().signal, generation: 1 })
const J = (o) => JSON.stringify(o)
const settle = (p) => p.then((r) => r.body, (e) => ({ thrown: e?.code ?? String(e?.message) }))
const fixture = (cond, what) => { if (!cond) throw new Error(`FIXTURE: ${what}`) }
async function until(cond, what, ms = 30_000) { const end = Date.now() + ms; while (!cond()) { if (Date.now() > end) throw new Error(`FIXTURE_TIMEOUT: ${what}`); await new Promise((r) => setTimeout(r, 5)) } }
function bounded(p, ms, what) { let t; return Promise.race([p, new Promise((_, rej) => { t = setTimeout(() => rej(new Error(`FIXTURE_TIMEOUT: ${what}`)), ms) })]).finally(() => clearTimeout(t)) }
const barrier = () => { let release; const promise = new Promise((r) => { release = r }); return { promise, release } }
const violations = () => { const v = []; return { v, need: (c, label) => { if (!c) v.push(label) } } }

/** the backend's spawnSession under test control: call `n` may wait at a barrier BEFORE the backend is asked, or throw (the supervisor's code is never altered) */
function spawnControl(f) {
  const orig = f.backend.spawnSession; const calls = []; const plan = new Map()
  f.backend.spawnSession = async (o) => {
    const c = { n: calls.length + 1, entered: true, settled: false }; calls.push(c); const p = plan.get(c.n) ?? {}
    try {
      if (p.hold) await p.hold
      if (p.answer === 'throw') throw Object.assign(new Error('TEST.SPAWN_TRANSPORT_RESET'), { code: 'TEST.SPAWN_TRANSPORT_RESET' })
      return await orig(o)
    } finally { c.settled = true }
  }
  return { calls, plan }
}

const termRow = (h, id) => h.ledger.db.prepare("SELECT attempts, next_at, circuit FROM recovery_attempts WHERE scope=? AND incident='unverified_termination'").get(id) ?? null
const packages = (h, id) => h.ledger.db.prepare("SELECT COUNT(*) c FROM outbox WHERE kind='genuine_blocker' AND task_id=?").get(id).c
const workerCalls = (W, from) => W.calls.slice(from).filter((c) => /^worker_/.test(c))
const reported = (h, id) => h.ledger.recoveryHistory(id).filter((r) => r.kind === 'incident_reported' && r.detail?.kind === 'unverified_termination').length
const BACKOFF = [30_000, 120_000, 600_000, 1_800_000, 1_800_000] // doc 25 §1 with the main defaults (recovery-supervisor.mjs SUPERVISOR_DEFAULTS: 5 attempts, [30 s, 2 min, 10 min, 30 min]): the delays before decisions 2..6

/**
 * A task whose implementing session is driven by the PRODUCTION tick (advance -> stages.implementing -> the real session runner) until its `cancelAt`-th unit call is cancelled at the controller's transport
 * while the supervisor's spawn of that unit is HELD (the S10 uncertain window) — or, with `spawnAnswer: 'throw'`, the first spawn throws: the runner closes the lease unverified and the supervisor keeps the
 * slot. Nothing is seeded.
 */
async function heldLeaseWorld({ cancelAt, spawnAnswer = null }) {
  let n = 0; const ac = new AbortController()
  const W = await liveWorld({ transportWrap: (id, op) => (cancelAt && id === 'session_execution' && op === 'run_unit' && ++n === cancelAt ? ac.signal : undefined) })
  const { h, f } = W; const C = await W.controller(); const A = implementingTask(h, W.main, 'task A LIMIT'); const sc = spawnControl(f); const g = barrier() // LIMIT: the first unit ends at its turn limit, so the runner sends a second unit
  if (spawnAnswer) sc.plan.set(1, { answer: spawnAnswer }); else sc.plan.set(cancelAt, { hold: g.promise })
  const tp = C.engine.tick()
  if (!spawnAnswer) { await until(() => sc.calls[cancelAt - 1]?.entered, 'the uncertain unit reached the backend spawn through the real transport'); fixture(!sc.calls[cancelAt - 1].settled && W.handlers.state().active !== null, 'the spawn window'); ac.abort() }
  const r0 = await bounded(tp, 120_000, 'the tick that ran the session returned')
  const lease = h.ledger.liveLeases().find((l) => l.task_id === A)
  fixture(r0.progressed === true && lease?.state === 'termination_unverified', `the session ended with its lease held (${J(r0)}; ${J(lease?.state)})`)
  fixture(W.handlers.state().active !== null, 'the supervisor keeps the slot')
  return { W, h, f, C, A, sc, g, lease }
}
/** advance the fixture clock to `t` and tick once; the worker calls that tick made */
async function tickAt(W, e, t) { const { h } = W; if (t > h.clock.now()) h.clock.advance(t - h.clock.now()); const c = W.calls.length; const r = await e.tick(); return { r, calls: workerCalls(W, c) } }
const restart = async (W) => { const C2 = await W.controller(); const c0 = W.calls.length; const lockDir = mkdtempSync(path.join(os.tmpdir(), 'v3w-lock-')); const rs = await recoverOnStart(C2.engine, { lockFile: path.join(lockDir, 'controller.lock') }); rs.release?.(); return { C2, startCalls: workerCalls(W, c0), start: rs } }

test('S11 held lease, a LATER unit (units >= 1): through Engine.tick the unresolved termination is reported once for its lease and re-verified on the persisted back-off (30 s, 2 min, 10 min, 30 min, 30 min); the sixth decision blocks ISOLATION_UNPROVEN with ONE package; the lease, the slot and the exclusion stay; nothing reopens it', { skip: !supported }, async () => {
  const { W, h, C, A, g } = await heldLeaseWorld({ cancelAt: 2 }); const e = C.engine; const { v, need } = violations()
  try {
    // first encounter: ONE reconciliation, the incident reported for THIS lease, counted as attempt 1
    const t0 = h.clock.now(); const first = await tickAt(W, e, t0)
    need(first.r.held === true, `FIRST_TICK_NOT_HELD:${J(first.r)}`); need(first.calls.filter((c) => c === 'worker_lifecycle.terminate_session').length === 1, `FIRST_RECONCILIATION:${J(first.calls)}`)
    need(reported(h, A) === 1, `INCIDENT_NOT_REPORTED_ONCE:${reported(h, A)}`); need(pendingIncident(h.ledger, A)?.kind === 'unverified_termination', `NO_PENDING_INCIDENT:${J(pendingIncident(h.ledger, A))}`)
    need(pendingIncident(h.ledger, A)?.detail?.lease_id === h.ledger.liveLeases().find((l) => l.task_id === A)?.lease_id, 'INCIDENT_NOT_BOUND_TO_THE_LEASE')
    need(termRow(h, A)?.attempts === 1 && termRow(h, A)?.next_at === t0 + BACKOFF[0], `ATTEMPT_1:${J(termRow(h, A))}`); need(first.r.next_wakeup === t0 + BACKOFF[0], `WAKEUP_NOT_THE_PERSISTED_DEADLINE:${J(first.r)}`)
    const B = implementingTask(h, W.main, 'task B')
    for (let i = 0; i < BACKOFF.length; i += 1) {
      const due = termRow(h, A)?.next_at; if (!Number.isFinite(due)) { need(false, `NO_PERSISTED_NEXT_AT_BEFORE_DECISION_${i + 2}`); break }
      const recsBefore = h.ledger.recoveryHistory(A).length
      const early = await tickAt(W, e, due - 1)
      need(early.calls.length === 0, `WORKER_CALL_BEFORE_DEADLINE_${i + 2}:${J(early.calls)}`); need(h.ledger.recoveryHistory(A).length === recsBefore, `RECORD_BEFORE_DEADLINE_${i + 2}`); need(early.r.held === true, `NOT_HELD_BEFORE_DEADLINE_${i + 2}`)
      const at = await tickAt(W, e, due)
      if (i < BACKOFF.length - 1) {
        need(at.calls.filter((c) => c === 'worker_lifecycle.terminate_session').length === 1, `DECISION_${i + 2}_NOT_ONE_RECONCILIATION:${J(at.calls)}`)
        need(termRow(h, A)?.attempts === i + 2 && termRow(h, A)?.next_at === due + BACKOFF[i + 1], `DECISION_${i + 2}_ATTEMPTS:${J(termRow(h, A))}`)
        need(h.ledger.getTask(A).state !== 'blocked', `BLOCKED_BEFORE_THE_BOUND:${i + 2}`)
      } else {
        need(at.calls.length === 0, `THE_SIXTH_DECISION_CALLED_THE_WORKER:${J(at.calls)}`)
      }
      need(reported(h, A) === 1, `INCIDENT_REPORTED_AGAIN:${reported(h, A)}`)
      need(h.ledger.db.prepare('SELECT COUNT(*) c FROM executions WHERE task_id=?').get(B).c === 0, 'A_SECOND_SESSION_STARTED')
    }
    const t = h.ledger.getTask(A)
    need(t.state === 'blocked' && t.lifecycle.blocker_reason === 'ISOLATION_UNPROVEN', `NOT_BLOCKED_ISOLATION_UNPROVEN:${J({ state: t.state, reason: t.lifecycle.blocker_reason })}`)
    need(packages(h, A) === 1, `PACKAGES:${packages(h, A)}`); need(h.ledger.liveLeases().some((l) => l.task_id === A), 'LEASE_RELEASED_AT_THE_BOUND'); need(W.handlers.state().active !== null, 'SLOT_RELEASED_AT_THE_BOUND')
    const adm = await e.checkAdmission(B, e.needFor('implementing')); need(adm.kind === 'busy', `SECOND_SESSION_ADMISSIBLE:${J(adm)}`)
    // repeated ticks (3 hours) and a controller restart (with its start-up reconciliation) after the bound: nothing reopens it
    const recs = h.ledger.recoveryHistory(A).length; let calls = 0
    for (let i = 0; i < 12; i += 1) calls += (await tickAt(W, e, h.clock.now() + 15 * 60_000)).calls.length
    const { C2, startCalls } = await restart(W); calls += startCalls.length
    for (let i = 0; i < 4; i += 1) calls += (await tickAt(W, C2.engine, h.clock.now() + 15 * 60_000)).calls.length
    need(calls === 0, `REOPENED_AFTER_THE_BOUND:${calls}`); need(h.ledger.recoveryHistory(A).length === recs, 'RECORDS_AFTER_THE_BOUND'); need(packages(h, A) === 1, `PACKAGE_DUPLICATED:${packages(h, A)}`)
    need(h.ledger.getTask(A).state === 'blocked' && h.ledger.getTask(A).lifecycle.blocker_reason === 'ISOLATION_UNPROVEN', 'BLOCK_ERASED')
    assert.deepEqual(v, [], 'a held lease reaches the documented bound through the production engine, once, and stays there for the owner')
    // the documented recovery: the legitimate proof arrives (the unit that may have started ends with ITS OWN proof), then the owner resolves; the next tick re-checks and supersedes the lease
    g.release(); await until(() => W.handlers.state().active === null, 'the uncertain unit ended with its own proof', 60_000)
    assert.equal((await tickAt(W, C2.engine, h.clock.now() + 1000)).calls.length, 0, 'still the owner\'s decision: nothing automatic')
    assert.ok(C2.engine.ownerResolve(A, 'owner-checked-the-host').ok)
    const after = await tickAt(W, C2.engine, h.clock.now() + 1000)
    assert.ok(after.calls.includes('worker_lifecycle.terminate_session'), `the owner's resolution re-opens the re-check (${J(after.calls)})`)
    assert.ok(!h.ledger.liveLeases().some((l) => l.task_id === A), 'the lease is superseded on the unit\'s own proof')
    assert.equal(h.ledger.recoveryHistory(A).filter((r) => r.kind === 'worker_recovered').at(-1)?.detail?.termination_basis, 'session_job')
    assert.equal(packages(h, A), 1, 'no further package'); assert.equal(termRow(h, A), null, 'the termination epoch is closed'); assert.equal(pendingIncident(h.ledger, A), null)
  } finally { g.release(); await W.close() }
})

test('S11 held lease, NO unit (units = 0): the transient preservation refusal (the slot held by the uncertain first spawn) is an unresolved termination: re-verified on the back-off, never a host stop while preservation is refused, blocked ISOLATION_UNPROVEN at the bound', { skip: !supported }, async () => {
  const { W, h, C, A, g } = await heldLeaseWorld({ cancelAt: 1 }); const e = C.engine; const { v, need } = violations()
  try {
    const first = await tickAt(W, e, h.clock.now()); need(first.r.held === true && first.r.code === 'RECOVERY.WORK_PRESERVATION_UNVERIFIED', `FIRST:${J(first.r)}`)
    need(first.calls.includes('worker_git.confirm_preserved'), `NO_PRESERVATION_ATTEMPT:${J(first.calls)}`); need(termRow(h, A)?.attempts === 1, `ATTEMPT_1:${J(termRow(h, A))}`); need(reported(h, A) === 1, 'INCIDENT_NOT_REPORTED')
    let stops = first.calls.filter((c) => c === 'worker_lifecycle.stop_worker').length
    for (let i = 0; i < BACKOFF.length; i += 1) {
      const due = termRow(h, A)?.next_at; if (!Number.isFinite(due)) { need(false, `NO_NEXT_AT_${i + 2}`); break }
      need((await tickAt(W, e, due - 1)).calls.length === 0, `WORKER_CALL_BEFORE_DEADLINE_${i + 2}`)
      const at = await tickAt(W, e, due); stops += at.calls.filter((c) => c === 'worker_lifecycle.stop_worker').length
      if (i < BACKOFF.length - 1) need(termRow(h, A)?.attempts === i + 2, `ATTEMPTS_${i + 2}:${J(termRow(h, A))}`)
    }
    need(stops === 0, `HOST_STOP_WHILE_PRESERVATION_REFUSED:${stops}`)
    const t = h.ledger.getTask(A); need(t.state === 'blocked' && t.lifecycle.blocker_reason === 'ISOLATION_UNPROVEN', `NOT_BLOCKED:${J({ s: t.state, r: t.lifecycle.blocker_reason })}`); need(packages(h, A) === 1, `PACKAGES:${packages(h, A)}`)
    need(W.handlers.state().active !== null && h.ledger.liveLeases().some((l) => l.task_id === A), 'EXCLUSION_RELEASED')
    assert.deepEqual(v, [], 'the no-unit hold reaches the same bound')
  } finally { g.release(); await W.close() }
})

test('S11 held work (S9 N1) through Engine.tick: an owner stop leaves the work an ended instance did not preserve; the held lease goes to the OWNER (blocked_worker_held, OWNER_WORKER_CUSTODY_RELEASE_REQUIRED) at once, is never counted into ISOLATION_UNPROVEN, and the owner\'s resolution re-opens exactly one re-check', { skip: !supported }, async () => {
  const { W, h, C, A } = await heldLeaseWorld({ cancelAt: 0, spawnAnswer: 'throw' }); const e = C.engine; const { v, need } = violations()
  try {
    fixture((await settle(W.handlers.worker_supervisor.worker_lifecycle.stop_worker({}, X()))).verified === true, 'the owner\'s host-proven stop (outside the controller)')
    const first = await tickAt(W, e, h.clock.now())
    const t = h.ledger.getTask(A); const codes = J(h.ledger.getWait(A)?.detail?.codes ?? [])
    need(first.r.held === true, `NOT_HELD:${J(first.r)}`); need(t.state === 'blocked' && t.lifecycle.blocker_reason === 'OWNER_DECISION_REQUIRED' && /OWNER_WORKER_CUSTODY_RELEASE_REQUIRED/.test(codes), `NOT_HELD_FOR_THE_OWNER:${J({ s: t.state, r: t.lifecycle.blocker_reason, codes })}`)
    need((termRow(h, A)?.attempts ?? 0) === 0, `OWNER_HOLD_COUNTED:${J(termRow(h, A))}`); need(packages(h, A) === 1, `PACKAGES:${packages(h, A)}`)
    let calls = 0; for (let i = 0; i < 12; i += 1) calls += (await tickAt(W, e, h.clock.now() + 15 * 60_000)).calls.length
    need(calls === 0, `RECHECKED_WHILE_THE_OWNER_DECIDES:${calls}`); need(h.ledger.getTask(A).lifecycle.blocker_reason === 'OWNER_DECISION_REQUIRED', 'ESCALATED_OVER_THE_OWNER_HOLD'); need(packages(h, A) === 1, 'PACKAGE_DUPLICATED')
    assert.deepEqual(v, [], 'held work is the owner\'s decision, never an exhausted isolation failure')
    // the owner releases the retained work (custody procedure) and resolves the task: ONE re-check. 5h B-1 (point 3): the owner's stop was host-proven and no VM was started since, so the re-check's stop is answered
    // with that KEPT proof: the lease is superseded on it (basis worker_stop), incident and attempts are cleared, no further package, the task is not blocked
    const inv = W.handlers.custody.inventory(); W.handlers.custody.ownerRelease({ instance_id: inv.prior.instance_id, tasks: inv.prior.unpreserved, note: 'test: owner extracted the work offline' })
    assert.ok(e.ownerResolve(A, 'owner-released-the-work').ok); const re = await tickAt(W, e, h.clock.now() + 1000)
    assert.ok(re.calls.includes('worker_lifecycle.terminate_session'), `one re-check after the owner's resolution (${J(re.calls)})`)
    assert.ok(!h.ledger.liveLeases().some((l) => l.task_id === A), 'the lease is superseded on the kept proof of the owner\'s stop')
    assert.equal(h.ledger.recoveryHistory(A).filter((r) => r.kind === 'worker_recovered').at(-1)?.detail?.termination_basis, 'worker_stop')
    assert.equal(termRow(h, A), null, 'incident and attempts are cleared'); assert.equal(packages(h, A), 1, 'no further package'); assert.notEqual(h.ledger.getTask(A).state, 'blocked', 'the task is not blocked')
  } finally { await W.close() }
})

test('S11 held work, opposite of the kept proof (5h B-1): the supervisor RESTARTED between the owner\'s stop and the re-check — no kept proof, so the re-check cannot prove it: still held, attempt 1, the lease stays', { skip: !supported }, async () => {
  const { W, h, C, A } = await heldLeaseWorld({ cancelAt: 0, spawnAnswer: 'throw' }); const e = C.engine
  try {
    fixture((await settle(W.handlers.worker_supervisor.worker_lifecycle.stop_worker({}, X()))).verified === true, 'the owner\'s host-proven stop (outside the controller)')
    const first = await tickAt(W, e, h.clock.now()); fixture(first.r.held === true && h.ledger.getTask(A).lifecycle.blocker_reason === 'OWNER_DECISION_REQUIRED', `held for the owner (${J(first.r)})`)
    W.restartSupervisor() // the supervisor process restarts: no kept proof any more (the new handlers load the same journal; its instance ended unpreserved)
    const inv = W.handlers.custody.inventory(); W.handlers.custody.ownerRelease({ instance_id: inv.prior.instance_id, tasks: inv.prior.unpreserved, note: 'test: owner extracted the work offline' })
    assert.ok(e.ownerResolve(A, 'owner-released-the-work').ok); const re = await tickAt(W, e, h.clock.now() + 1000)
    assert.ok(re.calls.includes('worker_lifecycle.terminate_session'), `one re-check after the owner's resolution (${J(re.calls)})`); assert.equal(termRow(h, A)?.attempts, 1, 'a fresh epoch')
    assert.ok(h.ledger.liveLeases().some((l) => l.task_id === A), 'no proof: the lease stays held (fail closed)')
  } finally { await W.close() }
})

test('S11 held lease recovered BEFORE the bound: the uncertain unit ends with its own proof; the next due re-check supersedes the lease on it, clears exactly this lease\'s incident and attempts, and the task resumes (no package)', { skip: !supported }, async () => {
  const { W, h, C, A, g } = await heldLeaseWorld({ cancelAt: 2 }); const e = C.engine
  try {
    await tickAt(W, e, h.clock.now()); const a1 = termRow(h, A); assert.equal(a1?.attempts, 1, `the first unresolved reconciliation is attempt 1 (${J(a1)})`)
    await tickAt(W, e, a1.next_at); const a2 = termRow(h, A); assert.equal(a2?.attempts, 2, `attempt 2 at its deadline (${J(a2)})`)
    g.release(); await until(() => W.handlers.state().active === null, 'the uncertain unit ended with its own proof', 60_000)
    assert.equal((await tickAt(W, e, a2.next_at - 1)).calls.length, 0, 'the back-off holds until its deadline')
    const at = await tickAt(W, e, a2.next_at); assert.ok(at.calls.includes('worker_lifecycle.terminate_session'))
    assert.ok(!h.ledger.liveLeases().some((l) => l.task_id === A), 'superseded'); assert.equal(h.ledger.recoveryHistory(A).filter((r) => r.kind === 'worker_recovered').at(-1)?.detail?.termination_basis, 'session_job')
    assert.equal(pendingIncident(h.ledger, A), null, 'this lease\'s incident is cleared'); assert.equal(termRow(h, A), null, 'its attempts are reset'); assert.equal(packages(h, A), 0)
    for (let i = 0; i < 4 && h.ledger.getTask(A).state === 'worker_recovery'; i += 1) await tickAt(W, e, h.clock.now() + 1000)
    assert.notEqual(h.ledger.getTask(A).state, 'worker_recovery', 'the task left recovery'); assert.notEqual(h.ledger.getTask(A).state, 'blocked')
  } finally { g.release(); await W.close() }
})

test('S11 restart mid-back-off: a new controller (and its start-up reconciliation) makes no worker call before the persisted deadline and continues the SAME count (never reset)', { skip: !supported }, async () => {
  const { W, h, C, A, g } = await heldLeaseWorld({ cancelAt: 2 }); const { v, need } = violations()
  try {
    await tickAt(W, C.engine, h.clock.now()); const a1 = termRow(h, A); assert.equal(a1?.attempts, 1, `attempt 1 persisted (${J(a1)})`)
    await tickAt(W, C.engine, a1.next_at); const a2 = termRow(h, A); assert.equal(a2?.attempts, 2, `attempt 2 persisted (${J(a2)})`)
    h.clock.advance(Math.floor((a2.next_at - h.clock.now()) / 2))
    const { C2, startCalls } = await restart(W)
    need(startCalls.length === 0, `START_UP_RECONCILED_DURING_THE_BACK_OFF:${J(startCalls)}`)
    need((await tickAt(W, C2.engine, a2.next_at - 1)).calls.length === 0, 'WORKER_CALL_BEFORE_THE_DEADLINE_AFTER_A_RESTART'); need(termRow(h, A)?.attempts === 2, `COUNT_RESET_BY_THE_RESTART:${J(termRow(h, A))}`)
    const at = await tickAt(W, C2.engine, a2.next_at); need(at.calls.filter((c) => c === 'worker_lifecycle.terminate_session').length === 1, `ONE_RECONCILIATION_AT_THE_DEADLINE:${J(at.calls)}`)
    need(termRow(h, A)?.attempts === 3, `COUNT_NOT_CONTINUED:${J(termRow(h, A))}`); need(reported(h, A) === 1, 'REPORTED_AGAIN_AFTER_A_RESTART')
    assert.deepEqual(v, [], 'a restart neither resets nor bypasses the persisted back-off')
  } finally { g.release(); await W.close() }
})

test('S11 control (routing vs reporting): an orphaned lease whose session ended with its OWN proof is superseded at the first reconciliation through the tick — no incident, no attempts, no back-off (ordinary recovery is unchanged)', { skip: !supported }, async () => {
  const W = await liveWorld(); try {
    const { h } = W; const C = await W.controller(); const e = C.engine; const id = implementingTask(h, W.main)
    const acq = h.ledger.acquireLease({ taskId: id, role: 'implementer', stage: 'implementing', model: 'sonnet', effort: 'medium', ttlMs: 35 * 60_000 }); fixture(acq.ok, acq.code)
    const task = h.ledger.getTask(id); fixture((await e.adapters.worker.ensure(task)).ok === true, 'ensured'); fixture((await e.adapters.git.prepareWorktree(task, {})).ok === true, 'prepared')
    h.ledger.markExecutionRunning(acq.lease.execution_id)
    fixture((await e.adapters.session.runUnit({ task, lease: acq.lease, route: { model: 'sonnet', effort: 'medium' }, prompt: 'work LIMIT', resume: false, readonly: false, limits: { maxTurns: 20, timeoutMs: 60_000 }, stage: 'implementing' })).status === 'unit_limit', 'one unit ran to its own end; the controller then died (the lease is an orphan)')
    const r = await e.tick(); assert.ok(!r.held, `reclaimed at once: ${J(r)}`)
    assert.ok(!h.ledger.liveLeases().some((l) => l.lease_id === acq.lease.lease_id)); assert.equal(h.ledger.recoveryHistory(id).filter((x) => x.kind === 'worker_recovered').at(-1)?.detail?.termination_basis, 'session_job')
    assert.equal(reported(h, id), 0, 'no incident'); assert.equal(termRow(h, id), null, 'no attempts'); assert.equal(h.ledger.meta(`termination_lease:${id}`) ?? null, null)
  } finally { await W.close() }
})

test('S11 the earlier unproven-end path keeps its genuine failure classification: a unit whose end the host cannot prove (S8 T2) is a budgeted TERMINATION_UNVERIFIED stage failure with its outcome held, and its held lease then enters the same bounded handling', { skip: !supported }, async () => {
  const W = await liveWorld({ knobs: { waitEmptyFails: true, terminateFails: true } }); try {
    const { h } = W; const C = await W.controller(); const e = C.engine; const A = implementingTask(h, W.main, 'task A')
    const r0 = await bounded(e.tick(), 120_000, 'the session tick'); fixture(r0.progressed === true, `the session ran (${J(r0)})`)
    const held = h.ledger.recoveryHistory(A).find((x) => x.kind === 'outcome_held_by_unverified_termination'); assert.equal(held?.detail?.code, 'SESSION.TERMINATION_UNVERIFIED')
    const sf = h.ledger.recoveryHistory(A).find((x) => x.kind === 'stage_failure'); assert.equal(sf?.detail?.code, 'TERMINATION_UNVERIFIED'); assert.equal(sf?.detail?.fingerprint, 'termination-unverified:implementing')
    assert.equal(h.ledger.db.prepare('SELECT COUNT(*) c FROM retry_budgets WHERE task_id=?').get(A).c > 0, true, 'the failure budget is spent as before')
    const first = await tickAt(W, e, h.clock.now()); assert.equal(first.r.held, true); assert.equal(termRow(h, A)?.attempts, 1, 'and the held lease is now supervised'); assert.equal(reported(h, A), 1)
  } finally { await W.close() }
})

const orphanNotices = (h) => h.ledger.db.prepare("SELECT outbox_id, task_id, kind, dedupe_key, payload_json FROM outbox WHERE dedupe_key LIKE 'orphan-lease:%' ORDER BY outbox_id").all()

test('Track 1 orphan lease: a CANCELLED task whose termination is unverified keeps its slot and its bounded re-probe, but the owner gets exactly ONE system notice (genuine blocker, orphan-lease:<lease id>) at the FIRST exhaustion — never before, never again for the same lease across later exhaustions and a restart — and the projection shows the held slot', { skip: !supported }, async () => {
  const { W, h, C, A, g, lease } = await heldLeaseWorld({ cancelAt: 2 }); const e = C.engine; const { v, need } = violations()
  try {
    assert.ok(h.ledger.cancel(A, { ownerActionId: 'owner-cancel-track1-orphan' }).ok); fixture(h.ledger.getTask(A).cancelled === 1, 'cancelled')
    await tickAt(W, e, h.clock.now()); need(termRow(h, A)?.attempts === 1, `ATTEMPT_1:${J(termRow(h, A))}`); need(orphanNotices(h).length === 0, 'NOTICE_BEFORE_EXHAUSTION')
    for (let i = 0; i < BACKOFF.length - 1; i += 1) { const due = termRow(h, A)?.next_at; await tickAt(W, e, due); need(orphanNotices(h).length === 0, `NOTICE_BEFORE_EXHAUSTION_${i + 2}:${termRow(h, A)?.attempts}`) }
    need(termRow(h, A)?.attempts === 5 && termRow(h, A)?.circuit === 'closed', `NOT_AT_THE_LAST_ATTEMPT:${J(termRow(h, A))}`)
    await tickAt(W, e, termRow(h, A).next_at) // the sixth decision: the circuit opens
    need(termRow(h, A)?.circuit === 'open', `CIRCUIT_NOT_OPEN:${J(termRow(h, A))}`)
    const n1 = orphanNotices(h); need(n1.length === 1, `NOTICES_AT_EXHAUSTION:${n1.length}`)
    const row = n1[0]; const p = row ? JSON.parse(row.payload_json) : {}
    need(row?.kind === 'genuine_blocker' && row?.task_id === A && row?.dedupe_key === `orphan-lease:${lease.lease_id}`, `NOTICE_SHAPE:${J(row)}`)
    need(p.reason === 'ORPHAN_LEASE_HELD' && p.lease_id === lease.lease_id && p.task_id === A && typeof p.owner_step === 'string' && p.owner_step.length > 40, `NOTICE_PAYLOAD:${J(p)}`)
    need(h.ledger.recoveryHistory(A).filter((r) => r.kind === 'orphan_lease_owner_notified').length === 1, 'NOT_RECORDED_ONCE')
    // the owner text names the task and the lease and states the consequence of stopping the shared worker plainly
    const text = row ? formatNotification({ row: { ...row, payload: p }, cls: classify({ kind: row.kind, task_id: row.task_id, payload: p }) }) : ''
    need(text.includes(`task: ${A}`) && text.includes(lease.lease_id) && /dh3 stop/.test(text) && /OTHER tasks/.test(text) && !/No decision is needed/.test(text), `NOTICE_TEXT:${text}`)
    // the slot stays held and is exposed
    need(h.ledger.liveLeases().some((l) => l.lease_id === lease.lease_id) && W.handlers.state().active !== null, 'SLOT_RELEASED')
    const held = governorsOf(h.ledger, h.clock.now()).slots.reasoning.held
    need(held.length === 1 && held[0].task_id === A && held[0].lease_id === lease.lease_id && held[0].task_cancelled === true && held[0].circuit === 'open' && held[0].next_reprobe_at === termRow(h, A).next_at && held[0].owner_notice_queued === true && held[0].owner_decision_required === false, `PROJECTION:${J(held)}`)
    // the re-probe goes on (bounded) and later exhaustions of the SAME lease, then a restart, never send a second notice
    let probes = 0
    for (let i = 0; i < 9; i += 1) probes += (await tickAt(W, e, termRow(h, A).next_at)).calls.filter((c) => c === 'worker_lifecycle.terminate_session').length
    need(probes > 0, 'THE_RE_PROBE_STOPPED'); need(orphanNotices(h).length === 1, `NOTICES_AFTER_LATER_EXHAUSTIONS:${orphanNotices(h).length}`)
    const { C2 } = await restart(W); await tickAt(W, C2.engine, termRow(h, A).next_at); need(orphanNotices(h).length === 1, `NOTICES_AFTER_A_RESTART:${orphanNotices(h).length}`)
    assert.deepEqual(v, [], 'one notice per lease, at the first exhaustion, through the production tick')
  } finally { g.release(); await W.close() }
})

test('Track 1 M1 (escalated, THEN cancelled): a lease that went to the owner (blocked ISOLATION_UNPROVEN) and whose task the owner then cancels starts a fresh cancelled epoch — the bounded re-probe resumes through Engine.tick, exactly ONE cancelled-lease notice follows at its exhaustion (beside the one blocker package), and the projection no longer asks for a decision that can no longer be made', { skip: !supported }, async () => {
  const { W, h, C, A, g, lease } = await heldLeaseWorld({ cancelAt: 2 }); const e = C.engine; const { v, need } = violations()
  try {
    await tickAt(W, e, h.clock.now()); for (let i = 0; i < BACKOFF.length; i += 1) await tickAt(W, e, termRow(h, A).next_at) // up to the sixth decision
    const t1 = h.ledger.getTask(A); need(t1.state === 'blocked' && t1.lifecycle.blocker_reason === 'ISOLATION_UNPROVEN', `NOT_ESCALATED:${J({ s: t1.state, r: t1.lifecycle.blocker_reason })}`)
    need(JSON.parse(h.ledger.meta(`termination_lease:${A}`) ?? 'null')?.owner === true, 'NO_OWNER_ESCALATION_STATE'); need(packages(h, A) === 1, `PACKAGES_BEFORE:${packages(h, A)}`)
    const c0 = W.calls.length; await tickAt(W, e, h.clock.now() + 3 * 3600_000); need(workerCalls(W, c0).length === 0, 'RE_CHECKED_WHILE_THE_OWNER_DECIDES')
    assert.ok(h.ledger.cancel(A, { ownerActionId: 'owner-cancel-track1-m1' }).ok); fixture(h.ledger.getTask(A).cancelled === 1, 'cancelled')
    need(orphanNotices(h).length === 0, 'NOTICE_BEFORE_THE_CANCELLED_EPOCH')
    { const held = governorsOf(h.ledger, h.clock.now()).slots.reasoning.held[0]; need(held?.task_cancelled === true && held?.owner_decision_required === false, `PROJECTION_ASKS_FOR_A_DECISION_RIGHT_AFTER_THE_CANCEL:${J(held)}`) } // the escalation state is still stored here; the cancelled task can no longer decide
    // the cancelled epoch: the re-probe is back (one reconciliation, attempt 1 of a fresh count) and the escalation is gone
    const first = await tickAt(W, e, h.clock.now() + 1000); need(first.calls.filter((c) => c === 'worker_lifecycle.terminate_session').length === 1, `NO_RE_PROBE_AFTER_THE_CANCEL:${J(first.calls)}`)
    need(termRow(h, A)?.attempts === 1 && JSON.parse(h.ledger.meta(`termination_lease:${A}`) ?? 'null')?.owner !== true, `NOT_A_FRESH_EPOCH:${J(termRow(h, A))}`)
    need(h.ledger.recoveryHistory(A).filter((r) => r.kind === 'orphan_lease_cancelled_after_escalation').length === 1, 'EPOCH_NOT_RECORDED_ONCE')
    const held0 = governorsOf(h.ledger, h.clock.now()).slots.reasoning.held[0]; need(held0?.task_cancelled === true && held0?.owner_decision_required === false, `PROJECTION_ASKS_FOR_A_LOST_DECISION:${J(held0)}`)
    for (let i = 0; i < 6 && termRow(h, A)?.circuit !== 'open'; i += 1) await tickAt(W, e, termRow(h, A).next_at)
    need(termRow(h, A)?.circuit === 'open', `CIRCUIT_NOT_OPEN:${J(termRow(h, A))}`); const n = orphanNotices(h); need(n.length === 1 && n[0].dedupe_key === `orphan-lease:${lease.lease_id}`, `NOTICES:${J(n.map((x) => x.dedupe_key))}`)
    need(packages(h, A) === 2, `PACKAGES_AFTER:${packages(h, A)}`) // the earlier blocker package + the one cancelled-lease notice (both genuine_blocker rows of the task)
    for (let i = 0; i < 6; i += 1) await tickAt(W, e, termRow(h, A).next_at); need(orphanNotices(h).length === 1, 'NOTICE_DUPLICATED'); need(h.ledger.liveLeases().some((l) => l.lease_id === lease.lease_id), 'SLOT_RELEASED')
    assert.deepEqual(v, [], 'an escalated lease whose task is then cancelled is re-probed again and tells the owner once')
  } finally { g.release(); await W.close() }
})
