// Gamma closeout §2 (owner decision 2026-12-16, F-1) — EARLY-SESSION TERMINATION in the LIVE-MODE control path. tests/support/live-recovery-world.mjs: the live engine (mode `live`) over the composed live assembly;
// its worker ports reach the REAL supervisor handlers through the REAL account service, IPC client and the worker account's own durable generation fence; the worker is a disposable fixture.
// The rule under test: an execution that ends before its first unit never had a process, so no native job proof can exist for it (the contract requires a process seen). Its termination is established from the
// controller's OWN durable record that no unit was ever dispatched (ledger executionUndispatched) AND the supervisor's tombstone for exactly that execution; a DISPATCHED execution with no spawned unit is proven only
// by a host stop of the worker; anything else keeps the slot held (fail closed). Hermetic; this is NOT live acceptance and closes no gate.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { runSessionStage } from '../orchestrator/session-runner.mjs'
import { reconcileSlot } from '../orchestrator/recovery.mjs'
import { SPEC, implementingTask, liveWorld, supported } from './support/live-recovery-world.mjs'

const write = (wt, rel, text) => { mkdirSync(path.dirname(path.join(wt, rel)), { recursive: true }); writeFileSync(path.join(wt, rel), text) }
const kinds = (h, id) => h.ledger.recoveryHistory(id).map((r) => r.kind)
const ctx = () => ({ signal: new AbortController().signal, generation: Number.MAX_SAFE_INTEGER })
const lateUnit = (taskId, x) => ({ task_id: taskId, execution_id: x, stage: 'implementing', model: null, effort: null, prompt: 'late or replayed', resume: false, readonly: false, max_turns: null, timeout_ms: null })
async function ticks(e, n, until = () => false) { const log = []; for (let i = 0; i < n; i += 1) { const r = await e.tick(); log.push(r); if (until(r)) break } return log }

/** a session that ran ONE real unit and left work in the guest, then its controller died: the recovery checkpoint is taken on the session's own job proof (a dispatched execution) */
async function crashedSessionWithWork(W, C, id) {
  const { h, f } = W; const e = C.engine
  const acq = h.ledger.acquireLease({ taskId: id, role: 'implementer', stage: 'implementing', model: 'sonnet', effort: 'medium', ttlMs: 35 * 60_000 }); assert.ok(acq.ok, acq.code)
  const task = h.ledger.getTask(id); assert.equal((await e.adapters.worker.ensure(task)).ok, true); assert.equal((await e.adapters.git.prepareWorktree(task, {})).ok, true)
  h.ledger.markExecutionRunning(acq.lease.execution_id)
  assert.equal((await e.adapters.session.runUnit({ task, lease: acq.lease, route: SPEC.route, prompt: 'work LIMIT', resume: false, readonly: false, limits: { maxTurns: 20, timeoutMs: 60_000 }, stage: 'implementing' })).status, 'unit_limit')
  const wt = f.worktree(id); write(wt, 'apps/mobile/feature.txt', 'uncommitted feature\n')
  const r = await reconcileSlot(e, { reason: 'HOST_RESTARTED', lease: h.ledger.liveLeases()[0] }); assert.equal(r.cleared, true, JSON.stringify(r))
  assert.equal(h.ledger.recoveryHistory(id).filter((x) => x.kind === 'worker_recovered').at(-1)?.detail?.termination_basis, 'session_job', 'a dispatched execution: its own native job proof')
  assert.ok(h.ledger.transition(id, h.ledger.resumeTarget(id)).ok)
  return { wt, cp: h.ledger.latestCheckpoint(id), crashed: acq.lease.execution_id }
}

test('F-1 failure before the first unit, live mode: a REFUSED checkpoint restoration ends the session with its termination established (ledger record + tombstone), the slot reclaimed, the restore incident reported and handled', { skip: !supported }, async () => {
  const W = await liveWorld(); try {
    const { h } = W; const C = await W.controller(); const e = C.engine; assert.equal(e.mode, 'live')
    const id = implementingTask(h, W.main); const { wt, cp } = await crashedSessionWithWork(W, C, id)
    write(wt, 'apps/mobile/feature.txt', 'changed behind the controller\'s back\n') // the worktree no longer IS the checkpoint: the in-place restore is refused before any unit
    const before = h.ledger.db.prepare('SELECT execution_id FROM executions WHERE task_id=?').all(id).map((r) => r.execution_id)
    const log = await ticks(e, 6, () => kinds(h, id).includes('incident_reported'))
    assert.ok(!log.some((r) => r.held), `the engine never holds a slot it cannot release: ${JSON.stringify(log).slice(0, 300)}`)
    const x = h.ledger.db.prepare('SELECT execution_id FROM executions WHERE task_id=?').all(id).map((r) => r.execution_id).find((v) => !before.includes(v)); assert.ok(x, 'the refused session had its own execution')
    const ex = h.ledger.getExecution(x); assert.equal(ex.status, 'terminated_verified', 'its termination is established before any unit'); assert.equal(ex.turns, 0)
    assert.deepEqual((await W.handlers.worker_supervisor.worker_lifecycle.terminate_session({ execution_id: x }, ctx())).body, { verified: false, execution_id: x, units: 0, ended: true }, 'tombstoned with zero units, no job, no proof claimed')
    assert.deepEqual(h.ledger.liveLeases(), [], 'the slot is reclaimed'); assert.equal(h.ledger.db.prepare("SELECT COUNT(*) c FROM reservations WHERE state='held' AND task_id=?").get(id).c, 0)
    const inc = h.ledger.recoveryHistory(id).find((r) => r.kind === 'incident_reported'); assert.equal(inc?.detail?.kind, 'restore_failed'); assert.equal(inc?.detail?.code, 'SNAPSHOT.WORKTREE_MISMATCH', 'the ORIGINAL incident, never masked')
    for (const bad of ['recovery_host_termination_unverified', 'outcome_held_by_unverified_termination']) assert.ok(!kinds(h, id).includes(bad), bad)
    await assert.rejects(W.handlers.worker_supervisor.session_execution.run_unit(lateUnit(id, x), ctx()), /SUPERVISOR\.SESSION_ENDED/, 'the supervisor tombstoned exactly this execution: a late unit never runs')
    await ticks(e, 3, () => kinds(h, id).includes('checkpoint_fallback') || kinds(h, id).includes('checkpoint_none_recoverable'))
    assert.ok(kinds(h, id).some((k) => k === 'checkpoint_fallback' || k === 'checkpoint_none_recoverable'), 'the recovery supervisor handled the incident')
    assert.ok(h.ledger.getCheckpoint(cp.checkpoint_id), 'the checkpoint is kept (never deleted)'); assert.equal(h.ledger.db.prepare('SELECT COUNT(*) c FROM action_intents WHERE task_id=?').get(id).c, 0, 'no external effect')
  } finally { await W.close() }
})

test('F-1 interrupted session startup, live mode: a controller that died between admission and its first unit leaves a lease the engine reclaims on the ledger record and the tombstone; the supervisor refuses the dead execution afterwards', { skip: !supported }, async () => {
  const W = await liveWorld(); try {
    const { h } = W; const C = await W.controller(); const e = C.engine
    const id = implementingTask(h, W.main)
    const acq = h.ledger.acquireLease({ taskId: id, role: 'implementer', stage: 'implementing', model: 'sonnet', effort: 'medium', ttlMs: 35 * 60_000 }); assert.ok(acq.ok)
    assert.equal((await e.adapters.worker.ensure(h.ledger.getTask(id))).ok, true) // admitted and attested; it died before restoring or running anything (no lease close, no teardown)
    const x = acq.lease.execution_id; assert.equal(h.ledger.getExecution(x).status, 'starting')
    const r = await e.tick(); assert.ok(!r.held, `reclaimed, not held: ${JSON.stringify(r)}`)
    const rec = h.ledger.recoveryHistory(id).filter((k) => k.kind === 'worker_recovered').at(-1); assert.equal(rec?.detail?.termination_basis, 'undispatched')
    assert.equal(h.ledger.db.prepare('SELECT state FROM leases WHERE lease_id=?').get(acq.lease.lease_id).state, 'superseded'); assert.equal(h.ledger.getExecution(x).status, 'abandoned')
    await assert.rejects(W.handlers.worker_supervisor.session_execution.run_unit(lateUnit(id, x), ctx()), /SUPERVISOR\.SESSION_ENDED/, 'the dead execution never runs a unit')
    await assert.rejects(W.handlers.worker_supervisor.session_execution.start_session({ task_id: id, execution_id: x, stage: 'implementing', readonly: false }, ctx()), /SUPERVISOR\.EXECUTION_EXISTS/)
    const out = await runSessionStage(e, id, SPEC); assert.equal(out.status, 'done', `the task proceeds on a fresh execution: ${JSON.stringify(out).slice(0, 200)}`)
  } finally { await W.close() }
})

test('F-1 fails closed, live mode: a mismatched execution identity never verifies; the slot stays held, the original incident is recorded durably and handled once the termination is established', { skip: !supported }, async () => {
  const W = await liveWorld(); try {
    const { h } = W; const C = await W.controller(); const e = C.engine
    const id = implementingTask(h, W.main); const { wt } = await crashedSessionWithWork(W, C, id)
    write(wt, 'apps/mobile/feature.txt', 'changed\n')
    // the supervisor's termination answer names ANOTHER execution
    W.served.wrap = (hs) => ({ ...hs, worker_lifecycle: { ...hs.worker_lifecycle, terminate_session: async (a, c) => { const r = await hs.worker_lifecycle.terminate_session(a, c); return { ...r, body: { ...r.body, execution_id: 'x-someone-else' } } } } })
    const log = await ticks(e, 4)
    const x = h.ledger.db.prepare("SELECT execution_id FROM executions WHERE task_id=? AND status='termination_unverified'").get(id)?.execution_id; assert.ok(x, `the session's stop stays unverified: ${JSON.stringify(log).slice(0, 300)}`)
    assert.equal(h.ledger.liveLeases()[0]?.execution_id, x, 'the slot stays HELD'); assert.equal(h.ledger.executionUndispatched(x), true, 'its undispatched record survives the unverified close')
    assert.ok(log.slice(1).some((r) => r.held), 'nothing else advances while it is held')
    const held = h.ledger.recoveryHistory(id).find((r) => r.kind === 'outcome_held_by_unverified_termination'); assert.equal(held?.detail?.incident, 'restore_failed'); assert.equal(held?.detail?.code, 'SNAPSHOT.WORKTREE_MISMATCH')
    assert.ok(h.ledger.recoveryHistory(id).some((r) => r.kind === 'incident_reported' && r.detail.kind === 'restore_failed'), 'the original incident is reported durably')
    assert.ok(kinds(h, id).includes('recovery_host_termination_unverified'))
    // the supervisor names the right execution but says it ran a unit: inconsistent with the ledger record, never an undispatched termination
    W.served.wrap = (hs) => ({ ...hs, worker_lifecycle: { ...hs.worker_lifecycle, terminate_session: async (a, c) => { const r = await hs.worker_lifecycle.terminate_session(a, c); return { ...r, body: { ...r.body, units: 1 } } } } })
    // Gamma S11 (Sonnet S10 F1): a held lease is re-verified on its PERSISTED back-off (doc 25 §1), no longer on every tick: the fixture clock reaches its deadline before each phase, and each phase
    // is asserted to have reached a reconciliation (a phase inside the back-off would check nothing)
    const toDeadline = () => { const due = h.ledger.db.prepare("SELECT next_at FROM recovery_attempts WHERE scope=? AND incident='unverified_termination'").get(id)?.next_at; if (Number.isFinite(due) && due > h.clock.now()) h.clock.advance(due - h.clock.now()) }
    toDeadline(); const c2 = W.calls.length
    const r3 = await ticks(e, 2); assert.equal(h.ledger.liveLeases()[0]?.execution_id, x, `still HELD: ${JSON.stringify(r3)}`)
    assert.ok(W.calls.slice(c2).includes('worker_lifecycle.terminate_session'), 'the "ran units" answer was actually judged (a reconciliation took place)')
    // the answer is honest again: the held slot is reclaimed on the ledger record + the tombstone, then the incident is handled
    W.served.wrap = null
    toDeadline()
    await ticks(e, 4, () => kinds(h, id).includes('checkpoint_fallback') || kinds(h, id).includes('checkpoint_none_recoverable'))
    assert.deepEqual(h.ledger.liveLeases().filter((l) => l.execution_id === x), [], 'reclaimed'); assert.equal(h.ledger.recoveryHistory(id).filter((r) => r.kind === 'worker_recovered').at(-1)?.detail?.termination_basis, 'undispatched')
    assert.ok(kinds(h, id).some((k) => k === 'checkpoint_fallback' || k === 'checkpoint_none_recoverable'), 'the held incident is handled')
  } finally { await W.close() }
})

test('F-1 a DISPATCHED execution that never spawned a unit is proven only by a host-proven stop of the worker, never by the supervisor saying so; while that proof is missing the slot stays held', { skip: !supported }, async () => {
  const W = await liveWorld(); try {
    const { h, f } = W; const C = await W.controller(); const e = C.engine
    const id = implementingTask(h, W.main)
    f.knobs.unsafeArgv = true // the supervisor refuses the first unit BEFORE anything is spawned (SUPERVISOR.LAUNCH_INVARIANT); the controller cannot tell that from an uncertain transport failure
    const out = await runSessionStage(e, id, SPEC); f.knobs.unsafeArgv = false
    assert.equal(out.status, 'termination_unverified'); const x = out.lease.execution_id
    assert.equal(h.ledger.executionUndispatched(x), false, 'a unit WAS dispatched'); assert.equal(h.ledger.getExecution(x).status, 'termination_unverified')
    W.served.wrap = (hs) => ({ ...hs, worker_lifecycle: { ...hs.worker_lifecycle, stop_worker: async () => ({ status: 200, body: { verified: false } }) } })
    const r1 = await reconcileSlot(e, { reason: 'WORKER_TERMINATED', taskId: id }); assert.deepEqual([r1.cleared, r1.code], [false, 'RECOVERY.HOST_TERMINATION_UNVERIFIED'], 'the supervisor\'s "zero units" report alone never releases the slot')
    assert.equal(h.ledger.liveLeases()[0]?.execution_id, x)
    W.served.wrap = null
    const r2 = await reconcileSlot(e, { reason: 'WORKER_TERMINATED', taskId: id }); assert.equal(r2.cleared, true, JSON.stringify(r2))
    assert.equal(h.ledger.recoveryHistory(id).filter((r) => r.kind === 'worker_recovered').at(-1)?.detail?.termination_basis, 'worker_stop', 'the host-proven stop of the whole worker')
  } finally { await W.close() }
})

test('F-1 stale generation and replay, live mode: a stale controller can neither tombstone nor reclaim; a replayed unit, start or termination of a tombstoned execution never runs or proves anything', { skip: !supported }, async () => {
  const W = await liveWorld(); try {
    const { h } = W; const stale = W.issuer.issue({ ledgerIdentity: W.ledgerIdentity, holder: 'controller' }) // an OLDER generation
    const C = await W.controller(); const e = C.engine // the current controller: a newer generation
    const id = implementingTask(h, W.main)
    const acq = h.ledger.acquireLease({ taskId: id, role: 'implementer', stage: 'implementing', model: 'sonnet', effort: 'medium', ttlMs: 35 * 60_000 }); assert.ok(acq.ok)
    assert.equal((await e.adapters.worker.ensure(h.ledger.getTask(id))).ok, true) // the worker fence has admitted the current generation
    const old = W.directAdapters(() => stale)
    assert.deepEqual(await old.worker.terminateSession(acq.lease, { undispatched: true }), { verified: false, code: 'SERVICE.REFUSED.FENCE:GENERATION.STALE' }, 'refused at the worker\'s own fence: nothing is tombstoned')
    assert.equal(W.handlers.state().sessions, 0)
    const engineOld = { ...e, adapters: { ...e.adapters, worker: old.worker }, mode: 'live', ledger: h.ledger, hook: () => {} }
    assert.equal((await reconcileSlot(engineOld, { reason: 'HOST_RESTARTED', lease: acq.lease })).cleared, false, 'a stale controller never reclaims the slot')
    // the current controller establishes it; replays change nothing
    const t1 = await e.adapters.worker.terminateSession(acq.lease, { undispatched: true }); assert.deepEqual(t1, { verified: true, basis: 'undispatched' })
    assert.deepEqual(await e.adapters.worker.terminateSession(acq.lease, { undispatched: false }), { verified: false, code: 'PROCESS.TERMINATION_NOT_REPORTED', unstarted: true }, 'without the ledger record the same answer proves nothing')
    assert.deepEqual(await e.adapters.worker.terminateSession(acq.lease, { undispatched: true }), t1, 'a replayed termination answers the same and runs nothing')
    await assert.rejects(W.handlers.worker_supervisor.session_execution.run_unit(lateUnit(id, acq.lease.execution_id), ctx()), /SUPERVISOR\.SESSION_ENDED/)
    await assert.rejects(W.handlers.worker_supervisor.session_execution.start_session({ task_id: id, execution_id: acq.lease.execution_id, stage: 'implementing', readonly: false }, ctx()), /SUPERVISOR\.EXECUTION_EXISTS/)
    assert.equal(h.ledger.executionUndispatched('x-unknown-execution'), false, 'an unknown execution is never undispatched (fail closed)')
  } finally { await W.close() }
})
