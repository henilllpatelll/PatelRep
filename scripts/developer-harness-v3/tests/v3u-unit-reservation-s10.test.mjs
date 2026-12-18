// Gamma Session 10 (Sonnet continuation-01 FAIL on the S9 candidate e7eb5290: stale termination proof, false preservation) — the UNIT RESERVATION as behaviour. From the step in which a unit takes the slot
// until its OWN end is proven, no earlier unit's proof answers a termination, releases the slot, makes the worker idle or admits a competing test, unit or preservation; a delayed completion never takes or
// releases a newer reservation; a spawn failure restores the execution's earlier proof only when the backend contract establishes that nothing of the unit started. Over the REAL supervisor handlers and a
// disposable worker (tests/support/inert-worker.mjs), and through the live-mode control path (tests/support/live-recovery-world.mjs: the live engine, the real session runner, IPC client, account service, live
// adapters and ledger). Every window is held by a controlled barrier and asserted reached: a FIXTURE error (a window not reached, a bounded wait expired) is never an assertion, so never a pass or a detection.
// Hermetic; NOT live acceptance (no VM, helper binary, account or network).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { runSessionStage } from '../orchestrator/session-runner.mjs'
import { reconcileSlot } from '../orchestrator/recovery.mjs'
import { preserveWorkerWide } from '../orchestrator/worker-custody.mjs'
import { terminationProof } from '../orchestrator/live/recovery-adapters.mjs'
import { jobIdForExecution } from '../orchestrator/exclusion/native-job-contract.mjs'
import { createSupervisorHandlers } from '../transports/supervisor/supervisor-handlers.mjs'
import { inertWorker } from './support/inert-worker.mjs'
import { SPEC, TEST_PLAN, implementingTask, liveWorld, supported } from './support/live-recovery-world.mjs'

const X = () => ({ signal: new AbortController().signal, generation: 1 })
const J = (o) => JSON.stringify(o)
const uargs = (t, x, prompt) => ({ task_id: t, execution_id: x, stage: 'implementing', model: 'claude-test', effort: null, prompt, resume: false, readonly: false, max_turns: null, timeout_ms: null })
const settle = (p) => p.then((r) => r.body, (e) => ({ thrown: e?.code ?? String(e?.message) }))
/** the refusal a call ends with: its code and whether the supervisor declared it CERTAIN (nothing of it took effect) */
const rejection = (p) => p.then((r) => ({ answered: r.body }), (e) => ({ code: e?.code ?? null, certain: e?.certain === true }))
const stateOf = (custody, t) => custody.inventory().tasks.find((x) => x.task_id === t)?.state ?? null
const diskState = (file, t) => JSON.parse(readFileSync(file, 'utf8')).worktrees[t]?.state ?? null
const cleanClaim = (base) => ({ base_sha: base, head_sha: null, worker_head_sha: null, snapshot_digest: null, checkpoint_digest: null, commits: null, scope: { allowed_paths: ['apps/mobile/**'], denied_paths: [] } })
const fixture = (cond, what) => { if (!cond) throw new Error(`FIXTURE: ${what}`) }
async function until(cond, what, ms = 30_000) { const end = Date.now() + ms; while (!cond()) { if (Date.now() > end) throw new Error(`FIXTURE_TIMEOUT: ${what}`); await new Promise((r) => setTimeout(r, 5)) } }
function bounded(p, ms, what) { let t; return Promise.race([p, new Promise((_, rej) => { t = setTimeout(() => rej(new Error(`FIXTURE_TIMEOUT: ${what}`)), ms) })]).finally(() => clearTimeout(t)) }
const barrier = () => { let release; const promise = new Promise((r) => { release = r }); return { promise, release } }
const violations = () => { const v = []; return { v, need: (c, label) => { if (!c) v.push(label) } } }

/**
 * The backend's spawnSession under test control (the supervisor's code is never altered): call `n` may wait at a barrier BEFORE the backend is asked (the spawn window: the slot is reserved, nothing exists
 * yet), answer as the backend contract allows (`refuse`: refused before any job or command exists, as vm-backend.mjs answers a failed prompt delivery; `refuse_after_start`: the backend created the job and
 * started its command, then refused, as a native helper refusal after `started` can; `throw`), or deliver the channel's close late. Every job proof the supervisor obtains is recorded as observed.
 */
function spawnControl(f) {
  const orig = f.backend.spawnSession; const calls = []; const plan = new Map()
  f.backend.spawnSession = async (o) => {
    const c = { n: calls.length + 1, entered: true, settled: false, init: false, proofs: [] }; calls.push(c); const p = plan.get(c.n) ?? {}
    try {
      if (p.hold) await p.hold
      if (p.answer === 'throw') throw Object.assign(new Error('TEST.SPAWN_TRANSPORT_RESET'), { code: 'TEST.SPAWN_TRANSPORT_RESET' })
      if (p.answer === 'refuse') return { ok: false, code: p.code }
      const r = await orig(o); if (!r?.ok) return r
      if (p.answer === 'refuse_after_start') return { ok: false, code: p.code } // the job and its command exist; the supervisor is not told
      const j = r.job; const observed = (via) => async (a) => { const x = await j[via](a); c.proofs.push({ via, verified: x?.verified === true, proof: x?.proof ?? null }); return x }
      const ch = r.child; let text = ''
      const child = { kill: (...a) => ch.kill(...a), stdout: { on: (ev, fn) => ch.stdout.on(ev, ev === 'data' ? (d) => { if (!c.init) { text += String(d); c.init = text.includes('"subtype":"init"') } fn(d) } : fn) },
        on: (ev, fn) => ch.on(ev, ev === 'close' && p.closeGate ? (...a) => { p.closeGate.then(() => fn(...a)) } : fn) }
      return { ok: true, job: { alive: j.alive, waitEmpty: observed('waitEmpty'), terminate: observed('terminate') }, child }
    } finally { c.settled = true }
  }
  return { calls, plan, proofsOf: (n) => (calls[n - 1]?.proofs ?? []).filter((x) => x.verified).map((x) => x.proof) }
}

/** the REAL handlers over a disposable worker (with task t1 prepared unless `prepare: false`) and the backend's spawn under control */
async function handlerWorld({ prepare = true } = {}) {
  const f = inertWorker(); const h = createSupervisorHandlers({ authority: f.authority, backend: f.backend, testPlan: TEST_PLAN, custody: f.custody() }); const hs = h.worker_supervisor; const t0 = Date.now()
  fixture((await hs.worker_lifecycle.ensure_worker({ task_id: 't1' }, X())).body.ok === true, 'the worker is admitted')
  const p = prepare ? (await hs.worker_git.prepare_worktree({ task_id: 't1', snapshot_ref: null, readonly: false }, X())).body : null
  return { f, h, hs, p, t0, sc: spawnControl(f), pin: f.authority.workerPin.native_job_helper_sha256,
    unit: (x, prompt, t = 't1') => settle(hs.session_execution.run_unit(uargs(t, x, prompt), X())),
    terminate: (x) => settle(hs.worker_lifecycle.terminate_session({ execution_id: x }, X())),
    idle: async () => (await hs.worker_lifecycle.verify_no_worker_processes({}, X())).body.verified,
    tests: () => settle(hs.worker_tests.run_tests({ task_id: 't1' }, X())),
    confirm: () => settle(hs.worker_git.confirm_preserved({ task_id: 't1', preservation: cleanClaim(p.base_sha) }, X())) }
}
/** the controller's OWN judgement of a termination answer (engine-adapters.mjs terminateSession: the pinned helper, this execution's job id, not older than the lease) */
const judged = (w, body, x) => terminationProof(body, { pinnedHelperSha256: w.pin, expectedJobId: jobIdForExecution(x), notBefore: w.t0 })
const firstUnit = async (w, x = 'x1', t = 't1') => { const r = await w.unit(x, 'LIMIT', t); fixture(r.unit_status === 'unit_limit', `the first unit ran (${J(r).slice(0, 120)})`); const p = w.sc.proofsOf(w.sc.calls.length)[0]; fixture(p, 'the first unit left its own verified proof'); return p }

// ---- PROBE-6a: the stale proof in the spawn window of a later unit of the SAME execution
test('S10 6a stale proof in the spawn window: a later unit of the same execution reserved and still spawning — terminate_session answers at once (never queued), unverified and without the earlier proof; the slot, the idle claim, a competing test and a preservation stay refused; the unit\'s own end then verifies', async () => {
  const w = await handlerWorld(); let g = null; let u2 = null
  try {
    const p1 = await firstUnit(w)
    g = barrier(); w.sc.plan.set(2, { hold: g.promise }); u2 = w.unit('x1', 'LIMIT')
    await until(() => w.sc.calls[1]?.entered, 'unit 2 reached the backend spawn'); fixture(!w.sc.calls[1].settled && w.h.state().active === 'x1', 'the window: slot reserved, spawn unresolved')
    const term = await bounded(w.terminate('x1'), 20_000, 'terminate_session answered while the spawn is pending (not queued behind it)'); fixture(!w.sc.calls[1].settled, 'answered inside the window')
    const { v, need } = violations()
    need(term.verified === false, 'VERIFIED_STOP_FOR_A_UNIT_STILL_STARTING'); need(term.job_result === undefined, 'EARLIER_PROOF_RETURNED'); need(judged(w, term, 'x1').verified === false, 'CONTROLLER_ACCEPTS_THE_ANSWER')
    need(w.h.state().active === 'x1', 'SLOT_RELEASED_IN_THE_WINDOW'); need(await w.idle() === false, 'IDLE_CLAIMED_IN_THE_WINDOW')
    const t = await w.tests(); need(t.thrown === 'SUPERVISOR.SESSION_ACTIVE', `COMPETING_TEST_ADMITTED:${J(t).slice(0, 80)}`)
    const c = await w.confirm(); need(c.thrown === 'SUPERVISOR.SESSION_ACTIVE', `PRESERVATION_CONFIRMED:${J(c).slice(0, 80)}`)
    assert.deepEqual(v, [], 'a later unit still starting is never answered with an earlier unit\'s proof')
    // the controller cannot tell: the earlier proof satisfies every check it applies (job id, pinned helper, lease bound) — only the supervisor can keep it from answering for a later unit
    assert.deepEqual(judged(w, { verified: true, job_result: p1 }, 'x1'), { verified: true, host: true })
    g.release(); const r2 = await bounded(u2, 60_000, 'unit 2 settled'); assert.equal(r2.unit_status, 'unit_limit'); assert.equal(w.h.state().active, null, 'released by the unit\'s own proven end')
    const again = await w.terminate('x1'); assert.equal(again.verified, true); assert.deepEqual(again.job_result, w.sc.proofsOf(2)[0], 'the later unit\'s own proof'); assert.notDeepEqual(again.job_result, p1)
    assert.deepEqual(judged(w, again, 'x1'), { verified: true, host: true })
  } finally { g?.release(); if (u2) await bounded(u2, 60_000, 'cleanup').catch(() => {}); w.f.close() }
})

test('S10 6a-control: terminate_session while the later unit RUNS ends that unit with ITS proof (never the earlier one) and only then releases the slot', async () => {
  const w = await handlerWorld(); let u2 = null
  try {
    const p1 = await firstUnit(w)
    u2 = w.unit('x1', 'HANG'); await until(() => w.sc.calls[1]?.init, 'unit 2 is running (its init line was read)'); fixture(w.h.state().active === 'x1', 'unit 2 holds the slot')
    const term = await w.terminate('x1'); await bounded(u2, 60_000, 'unit 2 settled')
    assert.equal(term.verified, true); assert.ok(w.sc.proofsOf(2).some((p) => J(p) === J(term.job_result)), 'the running unit\'s own proof'); assert.notEqual(J(term.job_result), J(p1))
    assert.deepEqual(judged(w, term, 'x1'), { verified: true, host: true }); assert.equal(w.h.state().active, null)
  } finally { if (u2) await bounded(u2, 60_000, 'cleanup').catch(() => {}); w.f.close() }
})

// ---- PROBE-6b: no preservation across a pending spawn and the unit's later write
test('S10 6b false preservation across a pending spawn: no termination answer lets a preservation be confirmed while a later unit can still start; its write stays unpreserved in the journal and on disk, and after the stop and a supervisor restart the boot guard still holds it', async () => {
  const w = await handlerWorld(); const target = path.join(w.f.worktree('t1'), 'apps', 'mobile', 'u.txt'); mkdirSync(path.dirname(target), { recursive: true }); let g = null; let u2 = null
  try {
    await firstUnit(w); fixture((await w.confirm()).preserved === true, 'precondition: the clean worktree confirms')
    g = barrier(); w.sc.plan.set(2, { hold: g.promise }); u2 = w.unit('x1', `LIMIT\nMODIFY:${target}`)
    await until(() => w.sc.calls[1]?.entered, 'unit 2 reached the backend spawn'); fixture(!w.sc.calls[1].settled && w.h.state().active === 'x1', 'the window: slot reserved, spawn unresolved')
    const { v, need } = violations(); const dirty = () => stateOf(w.h.custody, 't1') === 'dirty' && diskState(w.f.custodyFile, 't1') === 'dirty'
    need(dirty(), 'NOT_DIRTY_BEFORE_THE_SPAWN')
    const term = await bounded(w.terminate('x1'), 20_000, 'terminate_session answered in the window'); need(term.verified === false, 'VERIFIED_STOP_IN_THE_WINDOW')
    const c = await w.confirm(); need(c.thrown === 'SUPERVISOR.SESSION_ACTIVE', `PRESERVATION_CONFIRMED_IN_THE_WINDOW:${J(c).slice(0, 80)}`); need(dirty(), 'JOURNAL_PRESERVED_IN_THE_WINDOW')
    g.release(); const r2 = await bounded(u2, 60_000, 'unit 2 settled'); fixture(r2.unit_status === 'unit_limit' && existsSync(target), 'unit 2 ran and wrote into the worktree')
    need(dirty(), 'UNIT_WORK_RECORDED_PRESERVED')
    fixture((await w.hs.worker_lifecycle.stop_worker({}, X())).body.verified === true, 'the stop is host-proven')
    need(J(w.h.custody.inventory().prior?.unpreserved) === J(['t1']) && w.h.custody.bootAllowed().ok === false, 'BOOT_GUARD_OPEN_OVER_THE_UNIT_WORK')
    const restarted = w.f.custody(); need(J(restarted.inventory().prior?.unpreserved) === J(['t1']) && restarted.bootAllowed().ok === false, 'BOOT_GUARD_OPEN_AFTER_A_RESTART')
    const h2 = createSupervisorHandlers({ authority: w.f.authority, backend: w.f.backend, testPlan: TEST_PLAN, custody: w.f.custody() }); const boot = (await h2.worker_supervisor.worker_lifecycle.ensure_worker({ task_id: 't1' }, X())).body
    need(boot.ok === false && boot.code === 'WORKER.PRIOR_WORK_UNPRESERVED', `A_RESTARTED_SUPERVISOR_BOOTS_OVER_IT:${J(boot).slice(0, 80)}`)
    assert.deepEqual(v, [], 'work a unit may still write is never recorded preserved; the boot guard keeps it')
    assert.ok(existsSync(target), 'the retained disk keeps the unit\'s write')
  } finally { g?.release(); if (u2) await bounded(u2, 60_000, 'cleanup').catch(() => {}); w.f.close() }
})

test('S10 6b-control: after the later unit\'s GENUINE completion (its own proof) the slot is free, the same claim confirms, the stop leaves nothing unpreserved and the next boot is allowed', async () => {
  const w = await handlerWorld(); try {
    await firstUnit(w); fixture((await w.unit('x1', 'LIMIT')).unit_status === 'unit_limit', 'unit 2 ran')
    assert.equal(w.h.state().active, null); const term = await w.terminate('x1'); assert.equal(term.verified, true); assert.deepEqual(term.job_result, w.sc.proofsOf(2)[0])
    assert.equal((await w.confirm()).preserved, true); assert.equal(stateOf(w.h.custody, 't1'), 'preserved')
    assert.equal((await w.hs.worker_lifecycle.stop_worker({}, X())).body.verified, true); assert.deepEqual(w.h.custody.inventory().prior?.unpreserved, []); assert.equal(w.h.custody.bootAllowed().ok, true)
    assert.equal((await w.hs.worker_lifecycle.ensure_worker({ task_id: 't1' }, X())).body.ok, true, 'the boot is allowed')
  } finally { w.f.close() }
})

// ---- PROBE-6c: the production composition
test('S10 6c integrated: real session runner, IPC client, account service, live adapters and ledger — the controller\'s 2nd run_unit call is cancelled at the transport inside the spawn window: the lease is never closed as a verified stop and worker-wide preservation is refused (transient); after the unit\'s own end both succeed', { skip: !supported }, async () => {
  let n = 0; const ac = new AbortController()
  const W = await liveWorld({ transportWrap: (id, op) => (id === 'session_execution' && op === 'run_unit' && ++n === 2 ? ac.signal : undefined) }); let g = null
  try {
    const { h, f } = W; const C = await W.controller(); const A = implementingTask(h, W.main, 'task A'); const sc = spawnControl(f); g = barrier(); sc.plan.set(2, { hold: g.promise })
    const run = runSessionStage(C.engine, A, { ...SPEC, instruction: 'Implement the plan. LIMIT' })
    await until(() => sc.calls[1]?.entered, 'the second unit reached the backend spawn'); fixture(!sc.calls[1].settled && W.handlers.state().active !== null, 'the window, through the real transport')
    const before = W.calls.length; ac.abort()
    const out = await bounded(run, 90_000, 'the session runner returned'); fixture(!sc.calls[1].settled, 'the runner finished its teardown while the spawn was still pending')
    const trace = W.calls.slice(before); fixture(trace.includes('worker_lifecycle.terminate_session'), `the runner asked for the termination (${trace.join()})`)
    const leaseHeld = h.ledger.liveLeases().some((l) => l.task_id === A)
    // observed only (the real handler's own answer, re-thrown unchanged): a thrown refusal crosses the account boundary as a transport failure, so the supervisor's code is read where it is decided
    const confirmations = []; W.served.wrap = (hs) => ({ ...hs, worker_git: { ...hs.worker_git, confirm_preserved: (a, c) => hs.worker_git.confirm_preserved(a, c).then((r) => { confirmations.push(r.body?.preserved === true ? 'preserved' : r.body?.code); return r }, (e) => { confirmations.push(e?.code); throw e }) } })
    const pw = await preserveWorkerWide(C.engine, { reason: 'TEST_S10_6C', initiator: A }); W.served.wrap = null; const hosted = (await C.adapters.git.hostedWorktrees()).tasks.map((t) => t.state)
    const { v, need } = violations()
    need(out.status === 'termination_unverified', `LEASE_CLOSED_AS_A_VERIFIED_STOP:${out.status}`); need(leaseHeld, 'LEASE_RELEASED')
    need(pw.ok === false && pw.transient === true && J(confirmations) === J(['SUPERVISOR.SESSION_ACTIVE']), `WORKER_WIDE_PRESERVATION:${J({ ok: pw.ok, transient: pw.transient, codes: (pw.failures ?? []).map((x) => x.code), confirmations })}`)
    need(J(hosted) === J(['dirty']), `HOSTED_STATE:${J(hosted)}`)
    assert.deepEqual(v, [], 'an earlier unit\'s proof never closes the current lease nor authorizes worker-wide preservation')
    // positive control: once the unit ended with ITS OWN proof, the same production paths succeed
    g.release(); await until(() => sc.calls[1].settled && W.handlers.state().active === null, 'the second unit ended with its own proof', 60_000)
    const ok = await preserveWorkerWide(C.engine, { reason: 'TEST_S10_6C', initiator: A }); assert.equal(ok.ok, true, J(ok.failures))
    const r = await reconcileSlot(C.engine, { reason: 'WORKER_TERMINATED', taskId: A }); assert.equal(r.cleared, true, J(r))
    assert.ok(h.ledger.recoveryHistory(A).some((x) => x.kind === 'worker_recovered' && x.detail?.termination_basis === 'session_job'), 'verified by the session job\'s own proof')
  } finally { g?.release(); await W.close() }
})

// ---- the two apparent "nothing ran" branches, by what the backend contract actually establishes
test('S10 no-start (contract-established): a spawn the backend refuses BEFORE any job or command exists (the prompt delivery) is a certain refusal, frees the slot, and the execution\'s earlier proof answers again — no hold', async () => {
  const w = await handlerWorld(); try {
    const p1 = await firstUnit(w); w.sc.plan.set(2, { answer: 'refuse', code: 'SUPERVISOR.PROMPT_DELIVERY_FAILED' })
    const r2 = await rejection(w.hs.session_execution.run_unit(uargs('t1', 'x1', 'LIMIT'), X())); fixture(w.sc.calls[1]?.settled === true, 'unit 2 reached the backend spawn')
    assert.deepEqual(r2, { code: 'SUPERVISOR.PROMPT_DELIVERY_FAILED', certain: true }); assert.equal(w.h.state().active, null, 'nothing started: the slot is free')
    const term = await w.terminate('x1'); assert.equal(term.verified, true); assert.deepEqual(term.job_result, p1, 'the execution\'s last proven end'); assert.equal(term.units, 1)
    assert.deepEqual(judged(w, term, 'x1'), { verified: true, host: true }, 'the controller can close the lease: no hold for a unit that never started')
    assert.ok(!(await w.tests()).thrown, 'a test run is admitted'); assert.equal((await w.confirm()).preserved, true, 'and a preservation confirms')
  } finally { w.f.close() }
})

/** an UNCERTAIN spawn outcome: the slot stays held, no earlier proof answers, nothing competes; only a host-proven stop releases it */
async function uncertainSpawn(answer, code) {
  const w = await handlerWorld(); try {
    await firstUnit(w); w.sc.plan.set(2, { answer, code })
    const r2 = await rejection(w.hs.session_execution.run_unit(uargs('t1', 'x1', 'HANG'), X())); fixture(w.sc.calls[1]?.settled === true, 'unit 2 reached the backend spawn')
    const { v, need } = violations()
    need(J(r2) === J({ code, certain: false }), `ANSWER:${J(r2)}`); need(w.h.state().active === 'x1', 'SLOT_RELEASED')
    const term = await w.terminate('x1'); need(term.verified === false && term.job_result === undefined, `TERMINATION_VERIFIED:${J(term).slice(0, 80)}`)
    need(await w.idle() === false, 'IDLE_CLAIMED')
    const t = await w.tests(); need(t.thrown === 'SUPERVISOR.SESSION_ACTIVE', `COMPETING_TEST_ADMITTED:${J(t).slice(0, 60)}`)
    const u3 = await w.unit('x2', 'LIMIT'); need(u3.thrown === 'SUPERVISOR.SESSION_ACTIVE', `COMPETING_UNIT_ADMITTED:${J(u3).slice(0, 60)}`)
    const c = await w.confirm(); need(c.thrown === 'SUPERVISOR.SESSION_ACTIVE', `PRESERVATION_CONFIRMED:${J(c).slice(0, 60)}`)
    assert.deepEqual(v, [], 'what may have started keeps its exclusion')
    assert.equal((await w.hs.worker_lifecycle.stop_worker({}, X())).body.verified, true); assert.equal(w.h.state().active, null, 'no permanent hold: the host-proven stop releases it')
  } finally { w.f.close() }
}
test('S10 possibly-started refusal: a spawn refused AFTER the backend may have created the job and started its command (a native helper refusal) is UNCERTAIN — the slot stays held, no earlier proof answers, nothing competes; only a host-proven stop releases it', () => uncertainSpawn('refuse_after_start', 'PROCESS.NATIVE_HELPER_NOT_PINNED_IDENTITY'))
test('S10 uncertain spawn exception: a spawn that throws (a failure, a cancellation, a transport error) is UNCERTAIN — the slot stays held, no earlier proof answers, nothing competes; only a host-proven stop releases it', () => uncertainSpawn('throw', 'TEST.SPAWN_TRANSPORT_RESET'))

// ---- before the reservation: a termination ends the session, so the unit still preparing never starts and the earlier proof the answer carries stays true
test('S10 ended session: terminate_session answered while a later unit of the execution is still BEFORE its reservation (launch planning) ends the session — that unit is refused SESSION_ENDED and never spawns, so the earlier proof in the answer is true', async () => {
  const w = await handlerWorld(); let gp = null; let uB = null
  try {
    const p1 = await firstUnit(w)
    const plan = w.f.backend.plan; let planN = 0; gp = barrier(); w.f.backend.plan = async (o) => { planN += 1; if (planN === 1) await gp.promise; return plan(o) } // the later unit's planning waits
    uB = rejection(w.hs.session_execution.run_unit(uargs('t1', 'x1', 'LIMIT'), X())); await until(() => planN === 1, 'the later unit is inside its launch planning, before its reservation')
    fixture(w.h.state().active === null && w.sc.calls.length === 1, 'nothing of the later unit is reserved or spawned yet')
    const term = await bounded(w.terminate('x1'), 20_000, 'terminate_session answered'); fixture(term.verified === true && J(term.job_result) === J(p1), `the answer carries the execution's last proven end (${J(term).slice(0, 80)})`)
    gp.release(); const rB = await bounded(uB, 30_000, 'the later unit settled')
    const { v, need } = violations()
    need(J(rB) === J({ code: 'SUPERVISOR.SESSION_ENDED', certain: true }), `LATER_UNIT_NOT_REFUSED:${J(rB).slice(0, 80)}`); need(w.sc.calls.length === 1, `LATER_UNIT_SPAWNED:${w.sc.calls.length}`)
    need(w.h.state().active === null, `SLOT_TAKEN:${w.h.state().active}`)
    assert.deepEqual(v, [], 'after a termination nothing of the execution starts: the earlier proof the controller accepted stays true')
    assert.deepEqual(judged(w, term, 'x1'), { verified: true, host: true })
  } finally { gp?.release(); if (uB) await bounded(uB, 60_000, 'cleanup').catch(() => {}); w.f.close() }
})

// ---- a delayed completion never takes or releases a newer reservation
test('S10 late no-start answer: a no-start answer arriving after a verified stop released its reservation, and after a NEW instance admitted another execution\'s reservation, restores nothing and releases nothing', async () => {
  const w = await handlerWorld({ prepare: false }); let gA = null; let gy = null; let uA = null; let uy = null
  try {
    await firstUnit(w, 'x1', 't9'); gA = barrier(); w.sc.plan.set(2, { hold: gA.promise, answer: 'refuse', code: 'SUPERVISOR.PROMPT_DELIVERY_FAILED' }); uA = w.unit('x1', 'LIMIT', 't9')
    await until(() => w.sc.calls[1]?.entered, 'x1 reserved and reached the backend spawn'); fixture(w.h.state().active === 'x1', 'x1 holds the slot')
    fixture((await w.hs.worker_lifecycle.stop_worker({}, X())).body.verified === true && w.h.state().active === null, 'a host-proven stop released it')
    fixture((await w.hs.worker_lifecycle.ensure_worker({ task_id: 't8' }, X())).body.ok === true, 'a new instance boots (nothing was hosted, nothing is unpreserved)')
    gy = barrier(); w.sc.plan.set(3, { hold: gy.promise }); uy = w.unit('y1', 'LIMIT', 't8')
    await until(() => w.sc.calls[2]?.entered, 'y1 reserved and reached the backend spawn'); fixture(w.h.state().active === 'y1', 'y1 holds the slot')
    gA.release(); const rA = await bounded(uA, 30_000, 'x1 answered'); fixture(rA.thrown === 'SUPERVISOR.PROMPT_DELIVERY_FAILED', `x1 was refused before anything of it started (${J(rA)})`)
    const { v, need } = violations()
    need(w.h.state().active === 'y1', `NEWER_RESERVATION_RELEASED:${w.h.state().active}`); need(await w.idle() === false, 'IDLE_CLAIMED')
    const z = await w.unit('z1', 'LIMIT', 't7'); need(z.thrown === 'SUPERVISOR.SESSION_ACTIVE', `COMPETING_UNIT_ADMITTED:${J(z).slice(0, 60)}`)
    assert.deepEqual(v, [], 'only the reservation that still owns the slot may restore or release')
    gy.release(); assert.equal((await bounded(uy, 60_000, 'y1 settled')).unit_status, 'unit_limit'); assert.equal(w.h.state().active, null)
  } finally { gA?.release(); gy?.release(); for (const u of [uA, uy]) if (u) await bounded(u, 60_000, 'cleanup').catch(() => {}); w.f.close() }
})

test('S10 delayed completion (another execution): a unit whose slot terminate_session released finishes its teardown AFTER another execution reserved the slot — the newer reservation stays (no idle claim, no competing test or preservation in its spawn window)', async () => {
  const w = await handlerWorld(); let gx = null; let gy = null; let ux = null; let uy = null
  try {
    gx = barrier(); w.sc.plan.set(1, { closeGate: gx.promise }); ux = w.unit('x1', 'HANG')
    await until(() => w.sc.calls[0]?.init, 'x1 is running (its init line was read)'); fixture(w.h.state().active === 'x1', 'x1 holds the slot')
    const tx = await w.terminate('x1'); fixture(tx.verified === true && w.h.state().active === null, `x1's own proof ended it and released the slot (${J(tx).slice(0, 80)})`)
    gy = barrier(); w.sc.plan.set(2, { hold: gy.promise }); uy = w.unit('y1', 'LIMIT')
    await until(() => w.sc.calls[1]?.entered, 'y1 reserved and reached the backend spawn'); fixture(w.h.state().active === 'y1', 'y1 holds the slot')
    gx.release(); await bounded(ux, 60_000, 'x1\'s teardown completed after y1\'s reservation')
    const { v, need } = violations()
    need(w.h.state().active === 'y1', `NEWER_RESERVATION_RELEASED:${w.h.state().active}`); need(await w.idle() === false, 'IDLE_CLAIMED')
    const t = await w.tests(); need(t.thrown === 'SUPERVISOR.SESSION_ACTIVE', `COMPETING_TEST_ADMITTED:${J(t).slice(0, 60)}`)
    const c = await w.confirm(); need(c.thrown === 'SUPERVISOR.SESSION_ACTIVE', `PRESERVATION_CONFIRMED:${J(c).slice(0, 60)}`)
    assert.deepEqual(v, [], 'an earlier unit\'s completion never releases a newer reservation')
    gy.release(); assert.equal((await bounded(uy, 60_000, 'y1 settled')).unit_status, 'unit_limit'); assert.equal(w.h.state().active, null)
  } finally { gx?.release(); gy?.release(); for (const u of [ux, uy]) if (u) await bounded(u, 60_000, 'cleanup').catch(() => {}); w.f.close() }
})

// Gamma S11 (Opus S10 F1): the S10 form of this test let B reserve during the stop and passed only because the disposable worker handed the supervisor the RAW driver handle (a second call: no proof).
// Under the production serializedJob (now the fixture's handle) N's delayed teardown answers its kept proof and freed B's reservation. The corrected ordering excludes B entirely: asserted here.
test('S10 same-execution unit during a stop (S11 correction of B4): while a host stop is in progress a unit of the SAME execution, still before its reservation, never reserves or spawns (refused certainly); N\'s delayed completion under the production job wrapper finds nothing to free and nothing else is admitted until the stop ends', async () => {
  const w = await handlerWorld(); let gp = null; let gN = null; let gS = null; let gB = null; let uB = null; let uN = null; let stopP = null; let bSettled = false
  try {
    const plan = w.f.backend.plan; let planN = 0; gp = barrier(); w.f.backend.plan = async (o) => { planN += 1; if (planN === 1) await gp.promise; return plan(o) } // B's planning (the first) waits
    uB = w.unit('x1', 'LIMIT').then((r) => { bSettled = true; return r }); await until(() => planN === 1, 'B is inside its launch planning, before its reservation')
    gN = barrier(); w.sc.plan.set(1, { closeGate: gN.promise }); uN = w.unit('x1', 'HANG')
    await until(() => w.sc.calls[0]?.init, 'N is running (its init line was read)'); fixture(w.h.state().active === 'x1', 'N holds the slot')
    gS = barrier(); let stopEntered = false; const vmStop = w.f.backend.vm.stop; w.f.backend.vm.stop = async (o) => { stopEntered = true; await gS.promise; return vmStop(o) }
    stopP = settle(w.hs.worker_lifecycle.stop_worker({}, X())); await until(() => stopEntered, 'the stop ended N (its own proof) and is stopping the VM'); fixture(w.h.state().active === null, 'the stop released N\'s slot')
    gB = barrier(); w.sc.plan.set(2, { hold: gB.promise }); gp.release(); await until(() => bSettled || w.sc.calls[1]?.entered, 'B was answered or reached the backend spawn')
    gN.release(); await bounded(uN, 60_000, 'N\'s teardown completed during the stop')
    const { v, need } = violations()
    need(w.sc.calls.length === 1, 'B_RESERVED_AND_SPAWNED_DURING_THE_STOP')
    if (bSettled) { const rB = await uB; need(['WORKER.STOP_IN_PROGRESS', 'SUPERVISOR.SESSION_ENDED'].includes(rB.thrown), `B_NOT_REFUSED:${J(rB).slice(0, 80)}`) }
    need(w.h.state().active === null, `SLOT_TAKEN:${w.h.state().active}`)
    const z = await w.unit('z1', 'LIMIT', 't7'); need(z.thrown === 'WORKER.STOP_IN_PROGRESS', `UNIT_ADMITTED_DURING_THE_STOP:${J(z).slice(0, 60)}`)
    assert.deepEqual(v, [], 'a stop excludes every later unit: no newer reservation of the execution exists for an earlier unit to free')
    gS.release(); assert.equal((await bounded(stopP, 60_000, 'the stop finished')).verified, true)
  } finally { gp?.release(); gN?.release(); gS?.release(); gB?.release(); for (const u of [uB, uN, stopP]) if (u) await bounded(u, 60_000, 'cleanup').catch(() => {}); w.f.close() }
})

test('S10 late settlement after a verified stop: a spawn that settles after a host-proven stop released its reservation, and after a NEW instance admitted another execution\'s reservation, neither takes nor releases that newer reservation', async () => {
  const w = await handlerWorld({ prepare: false }); let gx = null; let gy = null; let ux = null; let uy = null
  try {
    await firstUnit(w, 'x1', 't9'); gx = barrier(); w.sc.plan.set(2, { hold: gx.promise }); ux = w.unit('x1', 'LIMIT', 't9')
    await until(() => w.sc.calls[1]?.entered, 'x1 reserved and reached the backend spawn'); fixture(w.h.state().active === 'x1', 'x1 holds the slot')
    fixture((await w.hs.worker_lifecycle.stop_worker({}, X())).body.verified === true && w.h.state().active === null, 'a host-proven stop released it')
    fixture((await w.hs.worker_lifecycle.ensure_worker({ task_id: 't8' }, X())).body.ok === true, 'a new instance boots (nothing was hosted, nothing is unpreserved)')
    gy = barrier(); w.sc.plan.set(3, { hold: gy.promise }); uy = w.unit('y1', 'LIMIT', 't8')
    await until(() => w.sc.calls[2]?.entered, 'y1 reserved and reached the backend spawn'); fixture(w.h.state().active === 'y1', 'y1 holds the slot')
    gx.release(); await bounded(ux, 60_000, 'x1\'s late spawn settled and its unit ended')
    const { v, need } = violations()
    need(w.h.state().active === 'y1', `NEWER_RESERVATION_TAKEN_OR_RELEASED:${w.h.state().active}`); need(await w.idle() === false, 'IDLE_CLAIMED')
    const z = await w.unit('z1', 'LIMIT', 't7'); need(z.thrown === 'SUPERVISOR.SESSION_ACTIVE', `COMPETING_UNIT_ADMITTED:${J(z).slice(0, 60)}`)
    assert.deepEqual(v, [], 'a late settlement never takes or releases a newer reservation')
    gy.release(); assert.equal((await bounded(uy, 60_000, 'y1 settled')).unit_status, 'unit_limit'); assert.equal(w.h.state().active, null)
  } finally { gx?.release(); gy?.release(); for (const u of [ux, uy]) if (u) await bounded(u, 60_000, 'cleanup').catch(() => {}); w.f.close() }
})
