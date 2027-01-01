// Gamma Session 11 — Opus S10 F1 as BEHAVIOUR (the held-lease half, Sonnet S10 F1, is tests/v3w-held-lease-escalation-s11). Under the PRODUCTION session-job wrapper (vm-backend.mjs serializedJob: the
// first proof is kept and answered to every later call) a worker stop must exclude later work: a stop closes the worker to new units and tests in its first synchronous step and ends every session;
// terminate_session / stop_session / terminate_review end their session before they await its job. Closing admission is never a proof: a job whose end is not proven keeps its exclusion (T2).
// Over the REAL supervisor handlers and the disposable worker (tests/support/inert-worker.mjs: its session and test jobs are the production serializedJob since S11). Every window is held by a controlled
// barrier and asserted reached: a FIXTURE error (a window not reached, a bounded wait expired) is never an assertion. Hermetic; NOT live acceptance (no VM, helper binary, account or network).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { getEventListeners } from 'node:events'
import { fileURLToPath } from 'node:url'
import { terminationProof } from '../orchestrator/live/recovery-adapters.mjs'
import { jobIdForExecution } from '../orchestrator/exclusion/native-job-contract.mjs'
import { startNativeJob } from '../orchestrator/exclusion/native-helper-driver.mjs'
import { nativeHelperPin } from '../orchestrator/live/policy-authority.mjs'
import { CLAUDE_INSTALL_PATH } from '../runtime/launcher.mjs'
import { serializedJob, stopVmJob } from '../transports/supervisor/vm-backend.mjs'
import { createSupervisorHandlers } from '../transports/supervisor/supervisor-handlers.mjs'
import { inertWorker } from './support/inert-worker.mjs'
import { TEST_PLAN } from './support/live-recovery-world.mjs'

const X = () => ({ signal: new AbortController().signal, generation: 1 })
const J = (o) => JSON.stringify(o)
const uargs = (t, x, prompt, { stage = 'implementing', readonly = false, resume = false } = {}) => ({ task_id: t, execution_id: x, stage, model: 'claude-test', effort: null, prompt, resume, readonly, max_turns: null, timeout_ms: null })
const settle = (p) => p.then((r) => r.body, (e) => ({ thrown: e?.code ?? String(e?.message) }))
const rejection = (p) => p.then((r) => ({ answered: r.body }), (e) => ({ code: e?.code ?? null, certain: e?.certain === true }))
const cleanClaim = (base) => ({ base_sha: base, head_sha: null, worker_head_sha: null, snapshot_digest: null, checkpoint_digest: null, commits: null, scope: { allowed_paths: ['apps/mobile/**'], denied_paths: [] } })
const fixture = (cond, what) => { if (!cond) throw new Error(`FIXTURE: ${what}`) }
async function until(cond, what, ms = 30_000) { const end = Date.now() + ms; while (!cond()) { if (Date.now() > end) throw new Error(`FIXTURE_TIMEOUT: ${what}`); await new Promise((r) => setTimeout(r, 5)) } }
function bounded(p, ms, what) { let t; return Promise.race([p, new Promise((_, rej) => { t = setTimeout(() => rej(new Error(`FIXTURE_TIMEOUT: ${what}`)), ms) })]).finally(() => clearTimeout(t)) }
const barrier = () => { let release; const promise = new Promise((r) => { release = r }); return { promise, release } }
const violations = () => { const v = []; return { v, need: (c, label) => { if (!c) v.push(label) } } }
const CERTAIN_STOP_REFUSALS = ['WORKER.STOP_IN_PROGRESS', 'SUPERVISOR.SESSION_ENDED']

/**
 * The backend's spawnSession under test control (the supervisor's code is never altered): call `n` may wait at a barrier BEFORE the backend is asked, answer `throw`, deliver the channel's close late, or
 * run `onTerminate` when the supervisor terminates its job: { release, k } releases a barrier BEFORE the helper conversation (k < 0) or AFTER it and then yields k microtasks before the answer returns
 * (the microtask sweep below). The job handle is the fixture's own (the production serializedJob); every proof the supervisor obtains is recorded.
 */
function spawnControl(f) {
  const orig = f.backend.spawnSession; const calls = []; const plan = new Map()
  f.backend.spawnSession = async (o) => {
    const c = { n: calls.length + 1, entered: true, settled: false, init: false, proofs: [], job: null }; calls.push(c); const p = plan.get(c.n) ?? {}
    try {
      if (p.hold) await p.hold
      if (p.answer === 'throw') throw Object.assign(new Error('TEST.SPAWN_TRANSPORT_RESET'), { code: 'TEST.SPAWN_TRANSPORT_RESET' })
      const r = await orig(o); if (!r?.ok) return r
      const j = r.job; c.job = j
      const observed = (via) => async (a) => {
        if (via === 'terminate' && p.terminateGate) { const tg = p.terminateGate; p.terminateGate = null; tg.entered = true; await tg.promise } // the termination is held before its helper conversation
        const hk = via === 'terminate' ? p.onTerminate ?? null : null; if (hk) p.onTerminate = null
        if (hk && hk.k < 0) hk.release()
        const x = await j[via](a); c.proofs.push({ via, verified: x?.verified === true, proof: x?.proof ?? null })
        if (hk && hk.k >= 0) { hk.release(); for (let i = 0; i < hk.k; i += 1) await null }
        return x
      }
      const ch = r.child; let text = ''
      const child = { kill: (...a) => ch.kill(...a), stdout: { on: (ev, fn) => ch.stdout.on(ev, ev === 'data' ? (d) => { if (!c.init) { text += String(d); c.init = text.includes('"subtype":"init"') } fn(d) } : fn) },
        on: (ev, fn) => ch.on(ev, ev === 'close' && p.closeGate ? (...a) => { p.closeGate.then(() => fn(...a)) } : fn) }
      return { ok: true, job: { alive: j.alive, waitEmpty: observed('waitEmpty'), terminate: observed('terminate') }, child }
    } finally { c.settled = true }
  }
  return { calls, plan, proofsOf: (n) => (calls[n - 1]?.proofs ?? []).filter((x) => x.verified).map((x) => x.proof) }
}

/** the REAL handlers over a disposable worker (task t1 prepared unless `prepare: false`), the backend's spawn under control and controllable vm.stop / vm.record / plan */
async function handlerWorld({ prepare = true, testPlan = TEST_PLAN } = {}) {
  const f = inertWorker(); const h = createSupervisorHandlers({ authority: f.authority, backend: f.backend, testPlan, custody: f.custody() }); const hs = h.worker_supervisor; const t0 = Date.now()
  fixture((await hs.worker_lifecycle.ensure_worker({ task_id: 't1' }, X())).body.ok === true, 'the worker is admitted')
  const p = prepare ? (await hs.worker_git.prepare_worktree({ task_id: 't1', snapshot_ref: null, readonly: false }, X())).body : null
  /** vm.stop held at a barrier (entered once the stop ended its jobs and the custody instance); `fail` makes the held stop throw */
  const holdStop = ({ fail = false } = {}) => { const g = barrier(); const s = { entered: false, release: g.release }; const vmStop = f.backend.vm.stop; f.backend.vm.stop = async (o) => { s.entered = true; await g.promise; f.backend.vm.stop = vmStop; if (fail) throw Object.assign(new Error('TEST.VM_STOP_FAILED'), { code: 'TEST.VM_STOP_FAILED' }); return vmStop(o) }; return s }
  /** the NEXT vm.record() (the entry check of an operation: requireInstance) waits at a barrier */
  const holdEntry = () => { const g = barrier(); const s = { entered: false, release: g.release }; const rec = f.backend.vm.record; f.backend.vm.record = async () => { f.backend.vm.record = rec; s.entered = true; await g.promise; return rec() }; return s }
  /** the NEXT launch planning waits at a barrier (a unit before its reservation) */
  const holdPlan = () => { const g = barrier(); const s = { entered: false, release: g.release }; const plan = f.backend.plan; f.backend.plan = async (o) => { f.backend.plan = plan; s.entered = true; await g.promise; return plan(o) }; return s }
  /** the NEXT guest git call matching `pred` waits at a barrier (a review unit's last await before its reservation is its worktree measurement, not its launch planning) */
  const holdGit = (pred) => { const g = barrier(); const s = { entered: false, release: g.release }; const git = f.backend.git; f.backend.git = async (cwd, a, o) => { if (!s.entered && pred(a)) { s.entered = true; f.backend.git = git; await g.promise } return git(cwd, a, o) }; return s }
  return { f, h, hs, rs: h.review_supervisor, p, t0, sc: spawnControl(f), pin: f.authority.workerPin.native_job_helper_sha256, holdStop, holdEntry, holdPlan, holdGit,
    unit: (x, prompt, t = 't1') => settle(hs.session_execution.run_unit(uargs(t, x, prompt), X())),
    terminate: (x) => settle(hs.worker_lifecycle.terminate_session({ execution_id: x }, X())),
    stop: () => settle(hs.worker_lifecycle.stop_worker({}, X())),
    idle: async () => (await hs.worker_lifecycle.verify_no_worker_processes({}, X())).body.verified,
    confirm: () => settle(hs.worker_git.confirm_preserved({ task_id: 't1', preservation: cleanClaim(p.base_sha) }, X())) }
}
const judged = (w, body, x) => terminationProof(body, { pinnedHelperSha256: w.pin, expectedJobId: jobIdForExecution(x), notBefore: w.t0 })
const firstUnit = async (w, x = 'x1', t = 't1') => { const r = await w.unit(x, 'LIMIT', t); fixture(r.unit_status === 'unit_limit', `the first unit ran (${J(r).slice(0, 120)})`); const p = w.sc.proofsOf(w.sc.calls.length)[0]; fixture(p, 'the first unit left its own verified proof'); return p }

// =====================================================================================================================================================================================================
// Opus F1 — a stop excludes later work under the production job wrapper
// =====================================================================================================================================================================================================

test('S11 fixture parity: the disposable worker\'s session job is the PRODUCTION serializedJob (one helper conversation at a time; the first proof answers every later and concurrent call); the raw driver handle is the diagnostic control', async () => {
  const f = inertWorker(); const raws = []
  try {
    const pin = nativeHelperPin(f.authority, 'job'); const start = async (x) => { const j = await startNativeJob({ pin, jobId: jobIdForExecution(x), command: process.execPath, launcher: process.execPath }); fixture(j.ok, `job ${x} started`); raws.push(j); return j }
    // diagnostic control: the raw driver handle (the fixture's handle before S11) has no proof for a second call
    const raw = await start('x-raw'); const r1 = await raw.waitEmpty({ timeoutMs: 20_000 }); const r2 = await raw.terminate({ timeoutMs: 20_000 })
    fixture(r1.verified === true, 'the raw handle\'s first call is proven'); assert.notEqual(r2.verified, true, 'raw driver: a second call answers without a proof')
    // the production wrapper over the same driver: concurrent and repeated calls share ONE conversation and its first proof
    const sj = serializedJob(await start('x-prod')); const [a, b] = await Promise.all([sj.terminate({ timeoutMs: 20_000 }), sj.waitEmpty({ timeoutMs: 20_000 })]); const c = await sj.terminate({ timeoutMs: 20_000 })
    assert.equal(a.verified, true); assert.deepEqual(b, a); assert.deepEqual(c, a); assert.deepEqual(sj.proof(), a.proof)
    // the fixture's own session job (what the supervisor handlers receive) behaves exactly so
    const argv = [CLAUDE_INSTALL_PATH, '-p', '--output-format', 'stream-json', '--verbose', '--setting-sources', '', '--strict-mcp-config', '--model', 'claude-test', '--max-turns', '3', '--permission-mode', 'dontAsk']
    const s = await f.backend.spawnSession({ jobId: jobIdForExecution('x-fixture'), argv, env: {}, stdin: 'LIMIT' }); fixture(s.ok === true, 'the fixture spawned a session job')
    const [x, y] = await Promise.all([s.job.waitEmpty({ timeoutMs: 20_000 }), s.job.terminate({ timeoutMs: 20_000 })]); const z = await s.job.waitEmpty({ timeoutMs: 20_000 })
    assert.equal(x.verified, true, 'fixture session job: proven'); assert.deepEqual(y, x, 'concurrent calls: one conversation, one proof'); assert.deepEqual(z, x, 'a later call answers the kept first proof')
  } finally { for (const j of raws) { try { j.closeWithoutProof() } catch { /* closed */ } } f.close() }
})

/** Opus P1 / P1b: N (x1) runs; B (x1) is still in launch planning; stop_worker ends N and is stopping the VM; then B resumes (P1b: B's spawn would answer at once and run) */
async function sameExecutionDuringStop({ bRuns }) {
  const w = await handlerWorld(); let uB = null; let uN = null; let stopP = null; let gN = null; let gB = null; let st = null; let pl = null; let bSettled = false
  try {
    pl = w.holdPlan(); uB = rejection(w.hs.session_execution.run_unit(uargs('t1', 'x1', bRuns ? 'HANG' : 'LIMIT'), X())).then((r) => { bSettled = true; return r })
    await until(() => pl.entered, 'B is inside its launch planning, before its reservation')
    gN = barrier(); w.sc.plan.set(1, { closeGate: gN.promise }); uN = w.unit('x1', 'HANG')
    await until(() => w.sc.calls[0]?.init, 'N is running (its init line was read)'); fixture(w.h.state().active === 'x1', 'N holds the slot')
    st = w.holdStop(); stopP = w.stop(); await until(() => st.entered, 'the stop ended N (its own proof) and is stopping the VM'); fixture(w.h.state().active === null, 'the stop released N\'s slot')
    const pN = w.sc.proofsOf(1)[0]; fixture(pN, 'the stop obtained N\'s own proof')
    if (!bRuns) { gB = barrier(); w.sc.plan.set(2, { hold: gB.promise }) }
    pl.release(); await until(() => bSettled || w.sc.calls.length >= 2, 'B either settled or reached the backend spawn')
    if (bRuns && w.sc.calls.length >= 2) await until(() => w.sc.calls[1].settled, 'B\'s spawn answered')
    gN.release(); await bounded(uN, 60_000, 'N\'s teardown completed while the VM stop is pending')
    const { v, need } = violations(); const bSpawned = w.sc.calls.length >= 2
    need(!bSpawned, `A_UNIT_OF_THE_EXECUTION_STARTED_DURING_THE_STOP:${bSpawned && w.sc.calls[1].settled ? 'spawned' : 'spawn_pending'}`)
    if (bSettled) { const rB = await uB; need(rB.certain === true && CERTAIN_STOP_REFUSALS.includes(rB.code), `B_NOT_REFUSED_CERTAINLY:${J(rB)}`) }
    // whatever B did, a later unit of x1 is never left running untracked or answered for by N's proof
    const bAlive = bSpawned && w.sc.calls[1].job?.alive() === true
    if (bAlive) need(w.h.state().active === 'x1', `A_RUNNING_UNIT_LOST_ITS_SLOT:${w.h.state().active}`)
    const term = await w.terminate('x1')
    if (term.verified === true) need(!bSpawned, `VERIFIED_STOP_WHILE_A_LATER_UNIT_STARTED:${J({ job_result_is_N: J(term.job_result) === J(pN) })}`)
    assert.deepEqual(v, [], 'a stop excludes every later unit of the execution; N\'s kept proof never answers for one')
    // the stop then completes; N's own proof is the execution's true last end; the custody boot guard holds the work N may have written
    st.release(); assert.equal((await bounded(stopP, 60_000, 'the stop finished')).verified, true)
    assert.equal(term.verified, true, 'nothing of x1 ran after N: N\'s own end is the answer'); assert.deepEqual(term.job_result, pN); assert.deepEqual(judged(w, term, 'x1'), { verified: true, host: true })
    assert.deepEqual(w.h.custody.inventory().prior?.unpreserved, ['t1'], 'N ran over t1: its work is held for the owner'); assert.equal(w.f.custody().bootAllowed().ok, false, 'and across a restart')
  } finally { pl?.release(); gN?.release(); gB?.release(); st?.release(); for (const u of [uB, uN, stopP]) if (u) await bounded(u, 60_000, 'cleanup').catch(() => {}); w.f.close() }
}
test('S11 P1 stop, pending window: a unit of the SAME execution still preparing when stop_worker begins never reserves or spawns (refused certainly); N\'s kept proof never answers for it; the stop then completes', () => sameExecutionDuringStop({ bRuns: false }))
test('S11 P1b stop, live window: a unit of the SAME execution whose spawn would answer at once and run never starts during the stop; no running unit is ever left untracked by N\'s late teardown', () => sameExecutionDuringStop({ bRuns: true }))

test('S11 P5 stop, another open session: a unit of ANOTHER execution already preparing when the stop begins never reserves after the custody instance ended (no unjournalled write, no false preservation, the boot stays truthful)', async () => {
  const w = await handlerWorld(); const target = path.join(w.f.worktree('t1'), 'apps', 'mobile', 'p5.txt'); mkdirSync(path.dirname(target), { recursive: true }); let uB = null; let stopP = null; let st = null; let pl = null; let gB = null; let bSettled = false
  try {
    await firstUnit(w, 'x0'); fixture((await w.confirm()).preserved === true, 'precondition: t1 preserved at its current state')
    pl = w.holdPlan(); uB = rejection(w.hs.session_execution.run_unit(uargs('t1', 'y1', `LIMIT\nMODIFY:${target}`), X())).then((r) => { bSettled = true; return r })
    await until(() => pl.entered, 'y1 opened its session and is inside its launch planning')
    st = w.holdStop(); stopP = w.stop(); await until(() => st.entered, 'the stop ended the custody instance and is stopping the VM')
    gB = barrier(); w.sc.plan.set(2, { hold: gB.promise })
    pl.release(); await until(() => bSettled || w.sc.calls.length >= 2, 'y1 either settled or reached the backend spawn'); gB.release()
    if (!bSettled) await bounded(uB, 60_000, 'y1 ran to its end (diagnostic: the S10 ordering)')
    st.release(); const stop = await bounded(stopP, 60_000, 'the stop finished')
    const { v, need } = violations()
    need(w.sc.calls.length === 1, 'Y1_SPAWNED_DURING_THE_STOP'); need(!existsSync(target), 'UNJOURNALLED_WRITE_ON_THE_STOPPED_INSTANCE')
    const rB = await uB; need(rB.certain === true && CERTAIN_STOP_REFUSALS.includes(rB.code), `Y1_NOT_REFUSED_CERTAINLY:${J(rB)}`)
    need(stop.verified === true, 'STOP_NOT_PROVEN')
    assert.deepEqual(v, [], 'a session already open when the stop began never runs a unit during it')
    assert.deepEqual(w.h.custody.inventory().prior?.unpreserved, [], 't1 was preserved and nothing ran after it'); assert.equal(w.f.custody().bootAllowed().ok, true, 'the boot is allowed truthfully')
  } finally { pl?.release(); st?.release(); gB?.release(); for (const u of [uB, stopP]) if (u) await bounded(u, 60_000, 'cleanup').catch(() => {}); w.f.close() }
})

test('S11 stop admission, a NEW execution: a unit whose entry passed before the stop and that opens its session only after the stop began (so no session end covers it) never reserves during the stop', async () => {
  const w = await handlerWorld(); const target = path.join(w.f.worktree('t1'), 'apps', 'mobile', 'z1.txt'); mkdirSync(path.dirname(target), { recursive: true }); let uZ = null; let stopP = null; let st = null; let en = null; let zSettled = false
  try {
    await firstUnit(w, 'x0'); fixture((await w.confirm()).preserved === true, 'precondition: t1 preserved at its current state')
    en = w.holdEntry(); uZ = rejection(w.hs.session_execution.run_unit(uargs('t1', 'z1', `LIMIT\nMODIFY:${target}`), X())).then((r) => { zSettled = true; return r })
    await until(() => en.entered, 'z1 is inside its entry check (requireInstance), its session not yet opened')
    st = w.holdStop(); stopP = w.stop(); await until(() => st.entered, 'the stop ended every existing session and the custody instance; the VM stop is pending')
    fixture(w.h.state().sessions === 1, 'z1 has no session yet (only x0)')
    en.release(); await until(() => zSettled || w.sc.calls.length >= 2, 'z1 either settled or reached the backend spawn')
    if (!zSettled) await bounded(uZ, 60_000, 'z1 ran to its end (diagnostic: no stop admission)')
    st.release(); await bounded(stopP, 60_000, 'the stop finished')
    const { v, need } = violations(); const rZ = await uZ
    need(w.sc.calls.length === 1, 'Z1_SPAWNED_DURING_THE_STOP'); need(!existsSync(target), 'UNJOURNALLED_WRITE_ON_THE_STOPPED_INSTANCE')
    need(rZ.certain === true && rZ.code === 'WORKER.STOP_IN_PROGRESS', `Z1_NOT_REFUSED_BY_THE_STOP:${J(rZ)}`)
    assert.deepEqual(v, [], 'a stop in progress admits no unit at all')
    assert.deepEqual(w.h.custody.inventory().prior?.unpreserved, []); assert.equal(w.f.custody().bootAllowed().ok, true)
  } finally { en?.release(); st?.release(); for (const u of [uZ, stopP]) if (u) await bounded(u, 60_000, 'cleanup').catch(() => {}); w.f.close() }
})

test('S11 stop admission, tests: a test run whose entry passed before the stop never starts a test command during it (its write would be unjournalled)', async () => {
  const plan = { units: { w: { argv: [process.execPath, '-e', "require('fs').writeFileSync('apps/mobile/t.txt','test wrote this')"], cwd: '.', timeout_ms: 60_000 } } }
  const w = await handlerWorld({ testPlan: plan }); const target = path.join(w.f.worktree('t1'), 'apps', 'mobile', 't.txt'); mkdirSync(path.dirname(target), { recursive: true }); let uT = null; let stopP = null; let st = null; let en = null; let runs = 0
  try {
    const rij = w.f.backend.runInJob; w.f.backend.runInJob = async (o) => { runs += 1; return rij(o) }
    fixture((await w.confirm()).preserved === true, 'precondition: t1 preserved at its current state')
    en = w.holdEntry(); uT = settle(w.hs.worker_tests.run_tests({ task_id: 't1' }, X()))
    await until(() => en.entered, 'the test run is inside its entry check')
    st = w.holdStop(); stopP = w.stop(); await until(() => st.entered, 'the stop ended the custody instance; the VM stop is pending')
    en.release(); const rT = await bounded(uT, 60_000, 'the test run answered')
    st.release(); await bounded(stopP, 60_000, 'the stop finished')
    const { v, need } = violations()
    need(runs === 0, `A_TEST_COMMAND_STARTED_DURING_THE_STOP:${runs}`); need(!existsSync(target), 'UNJOURNALLED_TEST_WRITE')
    need(rT.thrown === 'WORKER.STOP_IN_PROGRESS', `TESTS_NOT_REFUSED_BY_THE_STOP:${J(rT).slice(0, 80)}`)
    assert.deepEqual(v, [], 'a stop in progress admits no test run')
    assert.deepEqual(w.h.custody.inventory().prior?.unpreserved, []); assert.equal(w.f.custody().bootAllowed().ok, true)
  } finally { en?.release(); st?.release(); for (const u of [uT, stopP]) if (u) await bounded(u, 60_000, 'cleanup').catch(() => {}); w.f.close() }
})

test('S11 failed stop: when the VM stop itself fails (throws), the sessions it began to stop stay closed — a unit of the execution still preparing never starts afterwards', async () => {
  const w = await handlerWorld(); let uB = null; let uN = null; let stopP = null; let st = null; let pl = null; let gN = null; let bSettled = false
  try {
    pl = w.holdPlan(); uB = rejection(w.hs.session_execution.run_unit(uargs('t1', 'x1', 'LIMIT'), X())).then((r) => { bSettled = true; return r })
    await until(() => pl.entered, 'B is inside its launch planning')
    gN = barrier(); w.sc.plan.set(1, { closeGate: gN.promise }); uN = w.unit('x1', 'HANG'); await until(() => w.sc.calls[0]?.init, 'N is running')
    st = w.holdStop({ fail: true }); stopP = w.stop(); await until(() => st.entered, 'the stop ended N and reached the VM stop')
    st.release(); const stop = await bounded(stopP, 60_000, 'the failed stop answered'); fixture(stop.thrown === 'TEST.VM_STOP_FAILED', `the VM stop failed (${J(stop)})`)
    pl.release(); await until(() => bSettled || w.sc.calls.length >= 2, 'B either settled or reached the backend spawn')
    if (!bSettled) await bounded(uB, 60_000, 'B ran to its end (diagnostic: sessions ended only after a successful VM stop)')
    gN.release(); await bounded(uN, 60_000, 'N\'s teardown')
    const { v, need } = violations(); const rB = await uB
    need(w.sc.calls.length === 1, 'A_UNIT_STARTED_AFTER_A_FAILED_STOP'); need(rB.certain === true && rB.code === 'SUPERVISOR.SESSION_ENDED', `B_NOT_REFUSED:${J(rB)}`)
    assert.deepEqual(v, [], 'a stop that began ends its sessions even if the VM stop fails')
  } finally { pl?.release(); gN?.release(); st?.release(); for (const u of [uB, uN, stopP]) if (u) await bounded(u, 60_000, 'cleanup').catch(() => {}); w.f.close() }
})

test('S11 P4 control: a unit preparing when a COMPLETED stop ended its session (and a new instance booted meanwhile) never starts; the gate is released after the stop and a NEW execution runs normally', async () => {
  const w = await handlerWorld({ prepare: false }); let uB = null; let pl = null
  try {
    await firstUnit(w, 'x1', 't9')
    pl = w.holdPlan(); uB = rejection(w.hs.session_execution.run_unit(uargs('t9', 'x1', 'LIMIT'), X())); await until(() => pl.entered, 'B preparing')
    fixture((await w.stop()).verified === true, 'a host-proven stop'); fixture((await w.hs.worker_lifecycle.ensure_worker({ task_id: 't8' }, X())).body.ok === true, 'a new instance boots')
    pl.release(); const rB = await bounded(uB, 30_000, 'B settled')
    assert.deepEqual(rB, { code: 'SUPERVISOR.SESSION_ENDED', certain: true }); assert.equal(w.sc.calls.length, 1); assert.equal(w.h.state().active, null)
    // normal successive units after the stop (the stop admission is closed only while a stop is in progress)
    assert.equal((await w.unit('y1', 'LIMIT', 't8')).unit_status, 'unit_limit'); assert.equal((await w.unit('y1', 'LIMIT', 't8')).unit_status, 'unit_limit', 'a second unit of the execution after the first one\'s own end')
    const term = await w.terminate('y1'); assert.equal(term.verified, true); assert.deepEqual(term.job_result, w.sc.proofsOf(3)[0], 'the later unit\'s own proof')
  } finally { pl?.release(); if (uB) await bounded(uB, 60_000, 'cleanup').catch(() => {}); w.f.close() }
})

/**
 * The three session terminators end their session BEFORE they await its job: a unit of the same execution still preparing can never reserve between the slot release endJob performs and the end of the
 * session. A microtask SEARCH: B (same execution) waits inside its launch planning; N runs; the terminator's job termination releases B's planning BEFORE the helper conversation (k = -1: B then meets N's
 * held slot) or AFTER it, k microtasks before the answer returns to endJob. A larger k makes B arrive earlier relative to the release, so the outcome is monotone in k: B after the release (k small), B
 * before it (SESSION_ACTIVE, k large). An exponential then binary search finds the exact boundary and probes its neighbourhood: the last k at which B arrives after the release is the instant between the
 * slot release and the session end, whatever the platform's microtask depth. A violation is asserted at once (no cleanup wait can mask it).
 */
async function terminatorSweep(kind) {
  const w = await handlerWorld(); const review = kind === 'terminate_review'; const seen = new Map(); let violation = null
  const run = (x, prompt, resume) => (review ? w.rs.review_execution.run_review_unit(uargs('t1', x, prompt, { stage: 'independent_review', readonly: true, resume }), X()) : w.hs.session_execution.run_unit(uargs('t1', x, prompt), X()))
  const call = (x) => (kind === 'terminate_session' ? w.hs.worker_lifecycle.terminate_session({ execution_id: x }, X()) : kind === 'stop_session' ? w.hs.session_execution.stop_session({ task_id: 't1', execution_id: x }, X()) : w.rs.review_execution.terminate_review({ execution_id: x }, X()))
  const contract = { terminate_session: ['verified', 'job_result', 'execution_id', 'units', 'ended'], stop_session: ['verified', 'job_result'], terminate_review: ['verified'] }[kind]
  const ACTIVE = 'SUPERVISOR.SESSION_ACTIVE'
  async function probe(k) {
    if (violation) return 'VIOLATION'; if (seen.has(k)) return seen.get(k)
    const x = `${kind.slice(0, 5)}-${seen.size + 1}`
    if (review) fixture((await settle(run(x, 'LIMIT', false))).unit_status === 'unit_limit', 'the review execution ran its first unit (a resumable context)')
    // B waits at its LAST await before the reservation step: its launch planning (work) or its worktree measurement's final git call (review: the HEAD read after the scratch-index tree)
    const pl = review ? w.holdGit((a) => a.includes('HEAD^{commit}')) : w.holdPlan(); let bDone = false; const uB = rejection(run(x, 'LIMIT', review)).then((r) => { bDone = true; return r }); await until(() => pl.entered, `k=${k}: B is at its last await before its reservation`)
    const n = w.sc.calls.length + 1; w.sc.plan.set(n, { onTerminate: { release: pl.release, k } }); const uN = settle(run(x, 'HANG', review))
    await until(() => w.sc.calls[n - 1]?.init, `k=${k}: N is running`); fixture(w.h.state().active === x, `k=${k}: N holds the slot`)
    const answer = (await call(x)).body
    await until(() => bDone || w.sc.calls.length > n, `k=${k}: B settled or reached the backend spawn`)
    const spawned = w.sc.calls.length > n; const rB = bDone ? await uB : null; const o = spawned ? 'SPAWNED' : rB.code; seen.set(k, o)
    const bad = []
    if (!Object.keys(answer).every((key) => contract.includes(key))) bad.push(`k=${k}: CONTRACT:${J(answer)}`)
    if (spawned) bad.push(`k=${k}: A_UNIT_STARTED_AFTER_${kind.toUpperCase()}${answer.verified === true ? ' (the answer said verified)' : ''}`)
    else if (!(rB.certain === true && [ACTIVE, 'SUPERVISOR.SESSION_ENDED'].includes(rB.code))) bad.push(`k=${k}: B_NOT_REFUSED_CERTAINLY:${J(rB)}`)
    if (bad.length) { violation = bad; return 'VIOLATION' }
    await bounded(uN, 60_000, `k=${k}: N settled`); await bounded(uB, 60_000, `k=${k}: B settled`); await until(() => w.h.state().active === null, `k=${k}: the slot is free again`, 60_000)
    return o
  }
  try {
    const before = await probe(-1); if (!violation) fixture(before === ACTIVE, `k=-1 meets N's held slot (${before})`)
    let lo = 0; const zero = await probe(0); if (!violation) fixture(zero !== ACTIVE, `k=0 reaches past the slot release (${zero})`)
    let hi = null; for (let k = 1; !violation && hi === null && k <= 1024; k *= 2) { if (await probe(k) === ACTIVE) hi = k; else lo = k }
    if (!violation) fixture(hi !== null, `the search found the boundary (${J([...seen])})`)
    while (!violation && hi - lo > 1) { const mid = (lo + hi) >> 1; if (await probe(mid) === ACTIVE) hi = mid; else lo = mid }
    for (const k of [lo - 1, lo, hi, hi + 1]) if (!violation && k >= 0) await probe(k)
    assert.deepEqual(violation ?? [], [], `${kind}: a terminated session never starts a later unit (${J([...seen])})`)
    fixture(seen.get(lo) !== ACTIVE && seen.get(hi) === ACTIVE, `the boundary was probed on both sides (${J([...seen])})`)
  } finally { w.f.close() }
}
test('S11 terminate_session ends the session before awaiting its job: no later unit of the execution starts in any microtask order', () => terminatorSweep('terminate_session'))
test('S11 stop_session ends the session before awaiting its job: no later unit of the execution starts in any microtask order', () => terminatorSweep('stop_session'))
// terminate_review: a microtask search depends on the length of a review unit's continuation, which differs between environments (the checker's minimal one included); the requirement itself —
// the session is closed BEFORE its job is awaited — is checked deterministically instead: while the review termination waits on the job's helper conversation, a unit of the execution is refused
// SESSION_ENDED (certain) and never spawns (before S11 it reached the slot check: SESSION_ACTIVE, and only N's held slot stood between it and a start after the answer)
test('S11 terminate_review ends the session before awaiting its job: a unit of the execution arriving while the review termination awaits the job is refused SESSION_ENDED and never starts', async () => {
  const w = await handlerWorld(); let uN = null; let tp = null; const tg = barrier()
  try {
    const run = (x, prompt, resume) => w.rs.review_execution.run_review_unit(uargs('t1', x, prompt, { stage: 'independent_review', readonly: true, resume }), X())
    fixture((await settle(run('r1', 'LIMIT', false))).unit_status === 'unit_limit', 'the review execution ran its first unit (a resumable context)')
    const n = w.sc.calls.length + 1; w.sc.plan.set(n, { terminateGate: tg }); uN = settle(run('r1', 'HANG', true))
    await until(() => w.sc.calls[n - 1]?.init, 'N (a resumed review unit) is running'); fixture(w.h.state().active === 'r1', 'N holds the slot')
    tp = settle(w.rs.review_execution.terminate_review({ execution_id: 'r1' }, X())); await until(() => tg.entered === true, 'the review termination is waiting on the job\'s helper conversation')
    const rB = await bounded(rejection(run('r1', 'LIMIT', true)), 30_000, 'a unit of the execution arriving while the termination waits')
    const { v, need } = violations()
    need(J(rB) === J({ code: 'SUPERVISOR.SESSION_ENDED', certain: true }), `NOT_CLOSED_BEFORE_THE_AWAIT:${J(rB)}`); need(w.sc.calls.length === n, 'A_UNIT_SPAWNED')
    tg.release(); const answer = await bounded(tp, 60_000, 'the review termination answered')
    need(Object.keys(answer).every((k) => k === 'verified'), `CONTRACT:${J(answer)}`); need(answer.verified === true, `N_NOT_ENDED_WITH_ITS_OWN_PROOF:${J(answer)}`)
    await bounded(uN, 60_000, 'N settled'); need(w.h.state().active === null && w.sc.calls.length === n, 'SLOT_OR_SPAWN_AFTER_THE_ANSWER')
    assert.deepEqual(v, [], 'a terminated review session admits no later unit')
  } finally { tg.release(); for (const u of [uN, tp]) if (u) await bounded(u, 60_000, 'cleanup').catch(() => {}); w.f.close() }
})

// =====================================================================================================================================================================================================
// Gamma S12 (S11 R1): stop_session verifies a stop only with the job's own proof AND a verified guest cleanup (transports/port-table.mjs: "JOB terminate / wait-empty of dh3-exec-<execution_id> +
// killWorkerProcesses"), as in S10 and as terminate_session / terminate_review do. Each case records the cleanup calls and the answer; the observations are compared in ONE assertion whose message
// carries them and the raw answers, so a failure always shows what was called and what was answered.
// =====================================================================================================================================================================================================

/** the backend's guest cleanup under test control (the supervisor's code is never altered): every call is counted; `impl` (when set) answers instead of the fixture's own kill */
function cleanupControl(w) {
  const own = w.f.backend.killGuestProcesses; const c = { calls: 0, impl: null }
  w.f.backend.killGuestProcesses = (...a) => { c.calls += 1; return (c.impl ?? own)(...a) }
  return c
}
const stopSession = (w, x) => settle(w.hs.session_execution.stop_session({ task_id: 't1', execution_id: x }, X()))
const STOP_SESSION_CONTRACT = ['verified', 'job_result']

test('S12 stop_session guest cleanup: after a proven job end the stop is verified only by a verified guest cleanup, attempted exactly once (false, a rejection, a throw or a non-true answer never verify; no answer before the cleanup ends)', async () => {
  const w = await handlerWorld(); const gc = cleanupControl(w); const obs = []; const exp = []; const answers = []; let g = null; let pending = null
  try {
    const shape = (r, p) => r?.thrown !== undefined || (Object.keys(r).every((k) => STOP_SESSION_CONTRACT.includes(k)) && J(r.job_result) === J(p))
    const cases = [
      ['cleanup answers false', () => { w.f.knobs.guestKill = false }, false],
      ['cleanup answers true', () => { w.f.knobs.guestKill = true }, true],
      ['cleanup rejects', () => { gc.impl = async () => { throw Object.assign(new Error('TEST.GUEST_KILL_REJECTED'), { code: 'TEST.GUEST_KILL_REJECTED' }) } }, false],
      ['cleanup throws synchronously', () => { gc.impl = () => { throw Object.assign(new Error('TEST.GUEST_KILL_THREW'), { code: 'TEST.GUEST_KILL_THREW' }) } }, false],
      ['cleanup answers a non-true value', () => { gc.impl = async () => 1 }, false],
    ]
    for (const [i, [label, arrange, verifies]] of cases.entries()) {
      const x = `s12-gc-${i + 1}`; const p = await firstUnit(w, x); fixture(w.h.state().active === null, `${x}: the unit's proven end released the slot`)
      arrange(); const before = gc.calls; const r = await stopSession(w, x); const calls = gc.calls - before; gc.impl = null; w.f.knobs.guestKill = true
      answers.push({ case: label, answer: r }); obs.push({ case: label, cleanup_calls: calls, verified: r?.verified === true, reply_shape_and_own_proof: shape(r, p) })
      exp.push({ case: label, cleanup_calls: 1, verified: verifies, reply_shape_and_own_proof: true })
    }
    // the cleanup held pending: no answer exists before it ends (none verified early), and the session stays closed meanwhile
    const x = 's12-gc-held'; const p = await firstUnit(w, x); fixture(w.h.state().active === null, `${x}: the unit's proven end released the slot`)
    g = barrier(); let entered = false; let answered = false; gc.impl = async () => { entered = true; await g.promise; return true }
    const before = gc.calls; pending = stopSession(w, x).then((r) => { answered = true; return r })
    await until(() => entered || answered, 'the stop reached its guest cleanup or answered')
    for (let k = 0; k < 20 && !answered; k += 1) await new Promise((res) => setTimeout(res, 5))
    const answeredBeforeCleanupEnded = answered
    const unitMeanwhile = await bounded(rejection(w.hs.session_execution.run_unit(uargs('t1', x, 'LIMIT'), X())), 30_000, 'a unit of the execution while the stop awaits its cleanup')
    g.release(); const r = await bounded(pending, 60_000, 'the stop answered'); const calls = gc.calls - before; gc.impl = null
    answers.push({ case: 'cleanup held pending', answer: r, unit_meanwhile: unitMeanwhile })
    obs.push({ case: 'cleanup held pending', cleanup_calls: calls, answered_before_cleanup_ended: answeredBeforeCleanupEnded, verified: r?.verified === true, reply_shape_and_own_proof: shape(r, p), unit_meanwhile: J(unitMeanwhile) })
    exp.push({ case: 'cleanup held pending', cleanup_calls: 1, answered_before_cleanup_ended: false, verified: true, reply_shape_and_own_proof: true, unit_meanwhile: J({ code: 'SUPERVISOR.SESSION_ENDED', certain: true }) })
    assert.deepEqual(obs, exp, `stop_session: one guest cleanup after a proven end, verified only by it; observed ${J(obs)}; answers ${J(answers)}`)
  } finally { g?.release(); if (pending) await bounded(pending, 60_000, 'cleanup').catch(() => {}); w.f.close() }
})

test('S12 stop_session without a job proof: no guest cleanup is attempted and the stop is never verified (a session that never ran a unit; a job end the host cannot prove keeps the slot until its own later proof)', async () => {
  const w = await handlerWorld(); const gc = cleanupControl(w); const obs = []; const answers = []
  try {
    const step = async (label, x) => { const before = gc.calls; const r = await stopSession(w, x); answers.push({ case: label, answer: r }); obs.push({ case: label, cleanup_calls: gc.calls - before, verified: r?.verified === true, job_result: Object.hasOwn(r ?? {}, 'job_result'), slot: w.h.state().active }) }
    fixture((await settle(w.hs.session_execution.start_session({ task_id: 't1', execution_id: 's12-np-1', stage: 'implementing', readonly: false }, X()))).session?.execution_id === 's12-np-1', 'a session that never ran a unit')
    await step('no unit ever ran', 's12-np-1')
    w.f.knobs.waitEmptyFails = true; w.f.knobs.terminateFails = true
    const u = await w.unit('s12-np-2', 'do it'); fixture(u.unit_status === 'failed' && u.code === 'SESSION.TERMINATION_UNVERIFIED' && w.h.state().active === 's12-np-2', `the unit's end is unproven and keeps the slot (${J(u).slice(0, 160)})`)
    await step('job end not proven', 's12-np-2')
    w.f.knobs.waitEmptyFails = false; w.f.knobs.terminateFails = false
    await step('the same end proven later', 's12-np-2')
    assert.deepEqual(obs, [
      { case: 'no unit ever ran', cleanup_calls: 0, verified: false, job_result: false, slot: null },
      { case: 'job end not proven', cleanup_calls: 0, verified: false, job_result: false, slot: 's12-np-2' },
      { case: 'the same end proven later', cleanup_calls: 1, verified: true, job_result: true, slot: null },
    ], `stop_session: no cleanup and no verified answer without the job's proof; observed ${J(obs)}; answers ${J(answers)}`)
  } finally { w.f.knobs.waitEmptyFails = false; w.f.knobs.terminateFails = false; w.f.close() }
})

test('S12 terminator parity: terminate_session and terminate_review, like stop_session, verify a proven end only with a verified guest cleanup, attempted exactly once (their own answer contracts unchanged)', async () => {
  const w = await handlerWorld(); const gc = cleanupControl(w); const obs = []; const answers = []
  try {
    for (const guestKill of [false, true]) {
      const xw = `s12-ts-${guestKill}`; const pw = await firstUnit(w, xw); w.f.knobs.guestKill = guestKill
      let before = gc.calls; const ts = await w.terminate(xw); w.f.knobs.guestKill = true
      answers.push({ op: 'terminate_session', guestKill, answer: ts })
      obs.push({ op: 'terminate_session', guestKill, cleanup_calls: gc.calls - before, verified: ts?.verified === true, keys: Object.keys(ts ?? {}).sort().join(','), own_proof: J(ts?.job_result) === J(pw) })
      const xr = `s12-tr-${guestKill}`; const ru = await settle(w.rs.review_execution.run_review_unit(uargs('t1', xr, 'LIMIT', { stage: 'independent_review', readonly: true }), X()))
      fixture(ru.unit_status === 'unit_limit' && w.h.state().active === null, `the review unit ran and its proven end released the slot (${J(ru).slice(0, 160)})`); w.f.knobs.guestKill = guestKill
      before = gc.calls; const tr = await settle(w.rs.review_execution.terminate_review({ execution_id: xr }, X())); w.f.knobs.guestKill = true
      answers.push({ op: 'terminate_review', guestKill, answer: tr })
      obs.push({ op: 'terminate_review', guestKill, cleanup_calls: gc.calls - before, verified: tr?.verified === true, keys: Object.keys(tr ?? {}).sort().join(',') })
    }
    const TS = 'ended,execution_id,job_result,units,verified'
    assert.deepEqual(obs, [
      { op: 'terminate_session', guestKill: false, cleanup_calls: 1, verified: false, keys: TS, own_proof: true },
      { op: 'terminate_review', guestKill: false, cleanup_calls: 1, verified: false, keys: 'verified' },
      { op: 'terminate_session', guestKill: true, cleanup_calls: 1, verified: true, keys: TS, own_proof: true },
      { op: 'terminate_review', guestKill: true, cleanup_calls: 1, verified: true, keys: 'verified' },
    ], `the sibling terminators: one guest cleanup after a proven end, verified only by it; observed ${J(obs)}; answers ${J(answers)}`)
  } finally { w.f.knobs.guestKill = true; w.f.close() }
})



// =====================================================================================================================================================================================================
// Part A of step 5h — a stop and a boot exclude each other; a stop is ONE stop for every caller; an unproven or failed stop leaves a truthful state. ("certain" below is the answer of the HANDLER: the account service
// decides what the controller is told when the activation record ended.)
// =====================================================================================================================================================================================================
const bare = (config = {}) => {
  const f = inertWorker(); const h = createSupervisorHandlers({ authority: f.authority, backend: f.backend, testPlan: TEST_PLAN, custody: f.custody(), config }); const hs = h.worker_supervisor; const be = f.backend.vm
  const calls = { start: 0, stop: 0 }; const start = be.start; const stop = be.stop
  be.start = (o) => { calls.start += 1; return start(o) }; be.stop = (o) => { calls.stop += 1; return stop(o) }
  /** the NEXT call of vm[name] waits at a barrier, entered once it is reached */
  const hold = (name) => { const g = barrier(); const s = { entered: false, release: g.release }; const real = be[name]; be[name] = async (...a) => { be[name] = real; s.entered = true; await g.promise; return real(...a) }; return s }
  const holdHash = () => { const g = barrier(); const s = { entered: 0, release: g.release }; const real = be.hashFile; be.hashFile = async (...a) => { s.entered += 1; await g.promise; return real(...a) }; s.restore = () => { be.hashFile = real }; return s }
  return { f, h, hs, calls, hold, holdHash, ensure: (t = 't1', ctx = X()) => rejection(hs.worker_lifecycle.ensure_worker({ task_id: t }, ctx)).then((r) => (r.answered ? { ...r.answered } : r)), stop: () => settle(hs.worker_lifecycle.stop_worker({}, X())) }
}

test('5h A stop and boot exclude each other: a stop during the golden hash (running, or finished meanwhile) leaves no VM behind and counts no start; a stop after the boot ends the VM it started', async () => {
  for (const finished of [false, true]) {
    const w = bare({ maxStartsPerTask: 1 }); let hh = null; let st = null // ONE start for the task: a start counted before the refusal would show in the last assertion
    try {
      hh = w.holdHash(); const boot = w.ensure(); await until(() => hh.entered > 0, 'the boot is inside the golden hash')
      if (!finished) st = w.hold('stop')
      const stopP = w.stop(); if (!finished) { await until(() => st.entered, 'the stop reached the VM stop (no VM: nothing to end)') } else await bounded(stopP, 30_000, 'the stop answered')
      hh.restore(); hh.release(); if (st) st.release(); const r = await bounded(boot, 30_000, 'the boot answered'); await bounded(stopP, 30_000, 'the stop answered')
      assert.deepEqual([r.code, r.certain], ['WORKER.STOP_IN_PROGRESS', true], `finished=${finished}: the boot began before the stop and refuses; certain at the handler`)
      assert.equal(w.calls.start, 0, 'no VM was started'); assert.equal(await w.f.backend.vm.record(), null); assert.equal(w.h.custody.instanceId, null, 'nothing was written to the journal'); assert.equal(w.h.state().instance, null)
      assert.equal((await w.ensure('t1')).ok, true, 'the refused boot cost no start of its task: a later boot is allowed') // the opposite: without the stop the same boot works (and the budget is intact)
    } finally { hh?.release(); st?.release(); w.f.close() }
  }
  const w = bare()
  try { // the other order: the boot was done before the stop
    assert.equal((await w.ensure()).ok, true); const s = await w.stop(); assert.equal(s.verified, true); assert.equal(await w.f.backend.vm.record(), null); assert.equal(w.h.custody.instanceId, null); assert.equal(w.h.state().instance, null); assert.equal(w.calls.stop, 1)
  } finally { w.f.close() }
})

test('5h A a stop during vm.start waits for the boot and then ends the VM it started; without a stop the boot is admitted', async () => {
  const w = bare(); let go = null; let stopHeld = null
  try {
    go = w.hold('start'); const boot = w.ensure(); await until(() => go.entered, 'the boot is inside vm.start (its custody mark is written)')
    assert.notEqual(w.h.custody.instanceId, null, 'the critical section began with the custody mark'); assert.equal(w.h.lifecycle.bootInProgress(), true)
    const stopP = w.stop(); await new Promise((r) => setTimeout(r, 80)); assert.equal(w.calls.stop, 0, 'the stop does not end a VM beside the boot that is starting it')
    const second = await w.ensure('t2'); assert.deepEqual([second.code, second.certain], ['WORKER.STOP_IN_PROGRESS', true], 'a second boot during the stop is refused')
    go.release(); const b = await bounded(boot, 30_000, 'the boot answered'); assert.equal(b.ok, true, 'the boot was not cut'); const s = await bounded(stopP, 30_000, 'the stop answered')
    assert.equal(s.verified, true); assert.equal(w.calls.stop, 1); assert.equal(await w.f.backend.vm.record(), null, 'the VM the boot started was ended'); assert.equal(w.h.state().instance, null); assert.equal(w.h.custody.instanceId, null)
    assert.equal(w.h.lifecycle.bootInProgress(), false)
  } finally { go?.release(); stopHeld?.release(); w.f.close() }
})

test('5h A two boots at the same time start ONE VM: custody, instance and VM agree; the second waits for the first and is answered ok (5h B-1: no refusal, no second start, no start counted for it); a later boot request is answered ok without a start', async () => {
  const w = bare({ maxStartsPerTask: 1 }); const hh = w.holdHash()
  try {
    const a = w.ensure('t1'); const b = w.ensure('t2'); await until(() => hh.entered === 2, 'both boots are inside the golden hash'); hh.restore(); hh.release()
    const rs = await bounded(Promise.all([a, b]), 30_000, 'both answered'); assert.deepEqual(rs.map((r) => r.ok), [true, true], J(rs)); assert.equal(w.calls.start, 1, 'one VM was started')
    assert.notEqual(w.h.custody.instanceId, null); assert.equal(w.h.state().instance !== null, true); assert.notEqual(await w.f.backend.vm.record(), null)
    assert.equal((await w.ensure('t2')).ok, true); assert.equal(w.calls.start, 1, 'the opposite: a boot request when the instance is admitted starts nothing')
    assert.equal((await w.stop()).verified, true); assert.equal((await w.ensure('t1')).code, 'WORKER.START_BUDGET_EXHAUSTED', 'the opposite: t1 started the VM and was charged'); assert.equal((await w.ensure('t2')).ok, true, 'the waiting task t2 was charged no start (budget of ONE)')
  } finally { hh.release(); w.f.close() }
})

test('5h A two stops at the same time are ONE stop (one VM termination, the same answer for both); a stop after a finished stop is a stop of its own', async () => {
  const w = bare()
  try {
    assert.equal((await w.ensure()).ok, true); const st = w.hold('stop'); const a = w.stop(); const b = w.stop(); await until(() => st.entered, 'the stop reached the VM stop'); st.release()
    const [ra, rb] = await bounded(Promise.all([a, b]), 30_000, 'both answered'); assert.equal(w.calls.stop, 1, 'one termination'); assert.deepEqual(ra, rb); assert.equal(ra.verified, true)
    const c = await w.stop(); assert.equal(w.calls.stop, 2, 'a stop after the first one is a stop of its own')
    assert.deepEqual(c, ra, 'no VM since the proven stop: the kept proof is the answer again (never overwritten by a stop that had nothing to stop)')
    assert.equal((await w.hs.worker_lifecycle.reprovision_overlay({ task_id: 't1', golden_sha256: w.f.goldenSha }, X())).body.ok, true, 'the proof stands: the overlay may be reprovisioned')
  } finally { w.f.close() }
  const v = bare() // the opposite: a stop without any earlier proof proves nothing
  try { const s = await v.stop(); assert.equal(s.verified, false, 'no VM and no proof: not verified'); assert.equal((await v.hs.worker_lifecycle.reprovision_overlay({ task_id: 't1', golden_sha256: v.f.goldenSha }, X())).body.code, 'WORKER.STOP_NOT_PROVEN') } finally { v.f.close() }
})

test('5h B-1 B4/A2 the kept proof ends where it must: a VM record read that fails never prevents the VM stop (and counts as "there was a record": no kept proof); the opposite: no record, no failure = the kept proof', async () => {
  const w = bare()
  try {
    assert.equal((await w.ensure()).ok, true); const rec = w.f.backend.vm.record
    w.f.backend.vm.record = async () => { w.f.backend.vm.record = rec; throw Object.assign(new Error('TEST.RECORD_FAILED'), { code: 'TEST.RECORD_FAILED' }) }
    const s = await w.stop(); assert.equal(s.verified, true, 'the VM stop was tried although the record read threw'); assert.equal(w.calls.stop, 1); assert.equal(await w.f.backend.vm.record(), null, 'the VM is gone')
    w.f.backend.vm.record = async () => { w.f.backend.vm.record = rec; throw Object.assign(new Error('TEST.RECORD_FAILED'), { code: 'TEST.RECORD_FAILED' }) }
    const again = await w.stop(); assert.equal(again.verified, false, 'a failed record read is "there was a record": the proof of the earlier stop is not answered'); assert.equal(w.calls.stop, 2)
    assert.equal((await w.hs.worker_lifecycle.reprovision_overlay({ task_id: 't1', golden_sha256: w.f.goldenSha }, X())).body.code, 'WORKER.STOP_NOT_PROVEN')
    assert.equal((await w.stop()).verified, false, 'the failed one overwrote the proof: nothing is kept any more')
  } finally { w.f.close() }
})

test('5h A a boot aborted before its custody mark is a certain refusal that writes nothing and counts no start; an abort after vm.start does not undo the boot', async () => {
  const w = bare(); let hh = null; let go = null
  try {
    for (let i = 0; i < 4; i += 1) { // more attempts than the start budget of one task (3): none of them was counted
      const ac = new AbortController(); hh = w.holdHash(); const boot = w.ensure('t1', { signal: ac.signal, generation: 1 }); await until(() => hh.entered > 0, 'inside the hash'); ac.abort(); hh.restore(); hh.release()
      const r = await bounded(boot, 30_000, 'answered'); assert.deepEqual([r.code, r.certain], ['WORKER.BOOT_ABORTED', true]); assert.equal(w.h.custody.instanceId, null, 'no custody mark'); assert.equal(w.calls.start, 0)
    }
    const ac = new AbortController(); go = w.hold('start'); const boot = w.ensure('t1', { signal: ac.signal, generation: 1 }); await until(() => go.entered, 'inside vm.start'); ac.abort(); go.release()
    const r = await bounded(boot, 30_000, 'answered'); assert.equal(r.ok, true, 'no abort check after vm.start: the admitted instance stays (the next boot request uses it)'); assert.equal(w.calls.start, 1); assert.notEqual(w.h.state().instance, null)
  } finally { hh?.release(); go?.release(); w.f.close() }
})

test('5h A an unproven stop keeps the VM record: no boot while the helper or qemu is measured running or cannot be measured; a boot after both are measured gone', async () => {
  const w = bare()
  try {
    assert.equal((await w.ensure()).ok, true); w.f.knobs.vmStopUnproven = true
    const s = await w.stop(); assert.equal(s.verified, false); assert.notEqual(await w.f.backend.vm.record(), null, 'the record stays while the end is not proven'); assert.equal(w.h.state().instance, null)
    const live = w.f.backend.vm.liveness; const as = (v) => { w.f.backend.vm.liveness = async () => v }
    as({ supervisor: true, qemu: true, qemuImage: 'qemu-system-x86_64.exe', reused: false }) // the fixture's helper is gone after an unproven stop (as the real one): "measured running" is set here
    const again = await w.ensure(); assert.deepEqual([again.ok, again.code], [false, 'WORKER.IDENTITY_UNVERIFIED'], 'measured running')
    for (const v of [{ supervisor: true, qemu: false }, { supervisor: false, qemu: true }, { supervisor: false, qemu: null }, { supervisor: null, qemu: false }]) { as({ ...v, qemuImage: null, reused: false }); const r = await w.ensure(); assert.equal(r.ok, false, J(v)); assert.equal(r.code, 'WORKER.IDENTITY_UNVERIFIED', J(v)) }
    w.f.backend.vm.liveness = live; assert.equal(w.calls.start, 1, 'no second VM was started')
    for (let i = 0; i < 600 && (await w.f.backend.vm.liveness(await w.f.backend.vm.record())).supervisor !== false; i += 1) await new Promise((r) => setTimeout(r, 5)) // the helper of the job (its input closed by the unproven stop) ends
    // 5h B-1 (B2, S1): the helper is gone, so a repeated stop is not proven either (the driver answers JOB_ALREADY_FINISHED), keeps the record, and never replaces what was measured
    const second = await w.stop(); assert.equal(second.verified, false, 'a second terminate of a finished job proves nothing'); assert.notEqual(await w.f.backend.vm.record(), null); assert.equal(w.calls.stop, 2)
    assert.equal((await w.hs.worker_lifecycle.reprovision_overlay({ task_id: 't1', golden_sha256: w.f.goldenSha }, X())).body.code, 'WORKER.STOP_NOT_PROVEN', 'a measurement is not a proof: the overlay stays refused')
    const gone = await w.ensure(); assert.equal(gone.ok, true, `both measured gone: ${J(gone)}`); assert.equal(w.calls.start, 2)
  } finally { w.f.close() }
})

test('5h C a VM stop that is not proven releases no slot: the slot of a session whose end is unproven stays with a stop that is not verified and with an answer whose proof is no plain record; a proven stop releases it', async () => {
  const held = async () => { const w = await handlerWorld(); w.f.knobs.waitEmptyFails = true; w.f.knobs.terminateFails = true; const u = await w.unit('c-1', 'do it'); fixture(u.unit_status === 'failed' && u.code === 'SESSION.TERMINATION_UNVERIFIED' && w.h.state().active === 'c-1', `the unit's end is unproven and keeps the slot (${J(u).slice(0, 160)})`); return w }
  let w = await held()
  try {
    w.f.knobs.vmStopUnproven = true; const s = await w.stop(); assert.equal(s.verified, false); assert.equal(w.h.state().active, 'c-1', 'an unverified VM stop leaves the slot of the unproven session held')
  } finally { w.f.close() }
  w = await held()
  try {
    const real = w.f.backend.vm.stop; let used = 0; w.f.backend.vm.stop = async (o) => { used += 1; await real(o); return { verified: true, job_result: 'not a plain record' } }
    const s = await w.stop(); assert.equal(used, 1, 'the stand-in was really used'); assert.equal(s.verified, false, 'a verified answer with a proof that is no plain record is no proof'); assert.equal(w.h.state().active, 'c-1', 'and it releases nothing')
  } finally { w.f.close() }
  w = await held()
  try {
    w.f.knobs.waitEmptyFails = false; w.f.knobs.terminateFails = false; const s = await w.stop(); assert.equal(s.verified, true, J(s)); assert.equal(w.h.state().active, null, 'a proven stop releases the slot')
  } finally { w.f.close() }
})

test('5h A a stop that throws leaves no admitted instance (no unit runs afterwards), records the stop as not proven, and the next stop is a real one', async () => {
  const w = await handlerWorld(); let st = null
  try {
    st = w.holdStop({ fail: true }); const stopP = w.stop(); await until(() => st.entered, 'the stop reached the VM stop'); st.release()
    assert.equal((await bounded(stopP, 30_000, 'answered')).thrown, 'TEST.VM_STOP_FAILED'); assert.equal(w.h.state().instance, null, 'no admitted instance')
    assert.equal((await w.unit('y1', 'LIMIT')).thrown, 'WORKER.NOT_ADMITTED', 'no unit runs after a failed stop')
    assert.equal((await w.hs.worker_lifecycle.reprovision_overlay({ task_id: 't1', golden_sha256: w.f.goldenSha }, X())).body.code, 'WORKER.STOP_NOT_PROVEN', 'the stop is recorded as not proven')
    const next = await w.stop(); assert.equal(next.verified, true, 'the next stop is a real one (not a joined failed one)'); assert.equal(await w.f.backend.vm.record(), null)
    st = w.holdStop({ fail: true }); const again = w.stop(); await until(() => st.entered, 'the second stop reached the VM stop'); st.release(); assert.equal((await bounded(again, 30_000, 'answered')).thrown, 'TEST.VM_STOP_FAILED')
    assert.equal((await w.hs.worker_lifecycle.reprovision_overlay({ task_id: 't1', golden_sha256: w.f.goldenSha }, X())).body.code, 'WORKER.STOP_NOT_PROVEN', 'a failed stop after a proven one is not proven (the earlier proof does not stand for it)')
  } finally { st?.release(); w.f.close() }
})

test('5h A a boot that meets an instance admitted meanwhile (the other order of two boots) judges anew, is answered ok and starts nothing; the backend keeps the VM record until the end is proven (source of the one rule)', async () => {
  const w = bare(); const gates = []; const real = w.f.backend.vm.hashFile; w.f.backend.vm.hashFile = async (...a) => { const g = barrier(); gates.push(g); await g.promise; return real(...a) }
  try {
    const a = w.ensure('t1'); const b = w.ensure('t2'); await until(() => gates.length === 2, 'both boots are inside the golden hash')
    gates[0].release(); const ra = await bounded(a, 30_000, 'the first boot answered'); assert.equal(ra.ok, true); assert.equal(w.calls.start, 1)
    const id = w.h.custody.instanceId; gates[1].release(); const rb = await bounded(b, 30_000, 'the second boot answered'); assert.equal(rb.ok, true, J(rb)); assert.equal(w.calls.start, 1, 'no second VM'); assert.notEqual(w.h.state().instance, null, 'the admitted instance is still there')
    assert.equal(w.h.custody.instanceId, id, 'and still the one in the journal (never ended by the second call)'); assert.equal(gates.length, 2, 'the second call judged again without a second look at the golden image')
  } finally { for (const g of gates) g.release(); w.f.close() }
  // the real backend (no helper binary here): its stop forgets the VM only for a proven end
  const src = readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'transports', 'supervisor', 'vm-backend.mjs'), 'utf8'); const body = src.slice(src.indexOf('async stop({ jobId })'), src.indexOf('async golden()'))
  assert.ok(body.length > 100 && body.length < 2000, 'the stop was found'); assert.equal(body.split('vm = null').length, 2, 'one place sets vm to null'); assert.ok(/if \(r\.verified\) vm = null/.test(body), 'and only for a verified end')
  // C5: the wiring of the real stop (the tests above call stopVmJob themselves): the VM entry, the job id asked for, the poweroff over ssh and the answer returned unchanged
  assert.ok(/const r = await stopVmJob\(vm, jobId, \(\) => sshExec\(W, cfg, 'sudo -n systemctl poweroff --no-block', \{ timeoutMs: 30_000 \}\)\)/.test(body), 'stop asks stopVmJob with the VM entry, the job id and the poweroff command'); assert.ok(/\n\s*return r\s*\n/.test(body), 'and answers what it returned')
  // C10: the handler puts the kept proof back only for the QEMU refusals that come BEFORE the launch: in vm.start the QEMU binary check stands before startNativeJob, and after it no WORKER.* code is answered
  const startBody = src.slice(src.indexOf('async start({ instanceId })'), src.indexOf('async stop({ jobId })')); const launch = startBody.indexOf('startNativeJob('); const check = startBody.indexOf('assertQemuBinary(')
  assert.ok(startBody.length > 300 && startBody.length < 3000, 'vm.start was found'); assert.ok(check > 0 && launch > check, 'the QEMU binary check comes before the launch'); assert.equal(startBody.split('startNativeJob(').length, 2, 'one launch')
  assert.ok(/WORKER\.\$\{/.test(startBody.slice(check, launch)), 'the QEMU refusal answers a WORKER.* code'); assert.equal(/WORKER\./.test(startBody.slice(launch)), false, 'after the launch no WORKER.* code is answered')
})

// =====================================================================================================================================================================================================
// Part B-1 of step 5h — hardening of stop and boot: a request that meets a boot waits and judges again (at most twice), the kept proof of a stop, a stale journal instance, the overlay and the backend's stop
// =====================================================================================================================================================================================================
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
/** every write of the worker's journal fails (a rename onto a directory); the returned function makes it writable again */
const breakJournal = (f) => { const bak = `${f.custodyFile}.bak`; renameSync(f.custodyFile, bak); mkdirSync(f.custodyFile); writeFileSync(path.join(f.custodyFile, 'x'), 'x'); return () => { rmSync(f.custodyFile, { recursive: true, force: true }); renameSync(bak, f.custodyFile) } }
/** vm.start of the fixture: the n-th call (1-based) answers `late` after the barrier; every other call is the real one. Returns { entered(), release(), calls() } */
function startPlan(w, n, late) {
  const be = w.f.backend.vm; const real = be.start; const g = barrier(); let calls = 0; let entered = false
  be.start = async (o) => { calls += 1; if (calls === n) { entered = true; await g.promise; return late } return real(o) }
  return { entered: () => entered, release: g.release, calls: () => calls }
}

test('5h B-1 B3 a boot request that meets a boot in progress WAITS for it and judges again: the admitted instance answers ok (one start, none charged to the waiting task); a stop during the wait refuses it', async () => {
  let w = bare({ maxStartsPerTask: 1 }); let go = null
  try {
    go = w.hold('start'); const a = w.ensure('t1'); await until(() => go.entered, 'the first boot is inside vm.start')
    const b = w.ensure('t2'); let answered = false; b.then(() => { answered = true }); await sleep(120); assert.equal(answered, false, 'the second request waits (it is not refused)')
    go.release(); const [ra, rb] = await bounded(Promise.all([a, b]), 30_000, 'answered'); assert.deepEqual([ra.ok, rb.ok], [true, true], J([ra, rb])); assert.equal(w.calls.start, 1, 'one VM'); assert.notEqual(w.h.custody.instanceId, null)
    assert.equal((await w.stop()).verified, true); assert.equal((await w.ensure('t2')).ok, true, 't2 was charged no start (budget of ONE)')
  } finally { go?.release(); w.f.close() }
  w = bare(); go = null
  try { // the opposite: a stop that begins during the wait refuses the waiting request, certain; the boot already under way is not cut
    go = w.hold('start'); const a = w.ensure('t1'); await until(() => go.entered, 'the first boot is inside vm.start'); const b = w.ensure('t2'); await sleep(60)
    const stopP = w.stop(); go.release(); const [ra, rb, s] = await bounded(Promise.all([a, b, stopP]), 30_000, 'answered')
    assert.equal(ra.ok, true, 'the boot that began before the stop is not cut'); assert.deepEqual([rb.code, rb.certain], ['WORKER.STOP_IN_PROGRESS', true]); assert.equal(s.verified, true); assert.equal(w.calls.start, 1); assert.equal(await w.f.backend.vm.record(), null)
  } finally { go?.release(); w.f.close() }
})

test('5h B-1 B3 when the first boot fails without a VM the waiting request boots itself and its own start is charged; a boot begun again during its second judgement is BOOT_IN_PROGRESS; an abort during the wait never boots', async () => {
  let w = bare({ maxStartsPerTask: 1 })
  try {
    const sp = startPlan(w, 1, { ok: false, code: 'WORKER.START_FAILED' }); const a = w.ensure('t1'); await until(() => sp.entered(), 'inside vm.start'); const b = w.ensure('t2'); await sleep(60); sp.release()
    const [ra, rb] = await bounded(Promise.all([a, b]), 30_000, 'answered'); assert.deepEqual([ra.ok, ra.code], [false, 'WORKER.START_FAILED']); assert.equal(rb.ok, true, J(rb)); assert.equal(sp.calls(), 2, 'the waiting request started the VM itself')
    assert.notEqual(w.h.state().instance, null); assert.equal((await w.stop()).verified, true); assert.equal((await w.ensure('t2')).code, 'WORKER.START_BUDGET_EXHAUSTED', 'its own start was charged')
  } finally { w.f.close() }
  // the request b waits for a boot that fails, judges (1st time) while another boot fails too, and judges (2nd time): it stands inside the golden hash of its SECOND judgement; vm.start: the 1st (late) and the 2nd answer fail, the 3rd is real
  const second = async (w) => {
    const be = w.f.backend.vm; const hash = be.hashFile; const hg = new Map([[2, barrier()], [4, barrier()]]); const inHash = new Set(); let hashes = 0
    be.hashFile = async (...x) => { hashes += 1; const g = hg.get(hashes); if (g) { inHash.add(hashes); await g.promise } return hash(...x) }
    const sp = startPlan(w, 1, { ok: false, code: 'WORKER.START_FAILED' }); const real2 = be.start; let calls2 = 0
    be.start = async (o) => { calls2 += 1; return calls2 === 2 ? { ok: false, code: 'WORKER.START_FAILED' } : real2(o) }
    const a = w.ensure('t1'); await until(() => sp.entered(), 'inside vm.start'); const b = w.ensure('t2'); await sleep(60); sp.release(); assert.equal((await bounded(a, 30_000, 'a')).ok, false)
    await until(() => inHash.has(2), 'the waiting request judges (the first time) and is inside the golden hash'); assert.equal((await w.ensure('t3')).ok, false, 'another request boots meanwhile and fails'); hg.get(2).release()
    await until(() => inHash.has(4), 'it judges the second time and is inside the golden hash again'); return { b, release: () => hg.get(4).release(), calls: () => calls2 }
  }
  w = bare() // a boot begun during the SECOND judgement: not waited for again
  try {
    const s2 = await second(w); assert.equal((await w.ensure('t4')).ok, true, 'another request boots meanwhile'); s2.release()
    const rb = await bounded(s2.b, 30_000, 'b'); assert.deepEqual([rb.code, rb.certain], ['WORKER.BOOT_IN_PROGRESS', true], J(rb)); assert.equal(s2.calls(), 3, 'no fourth start'); assert.notEqual(w.h.state().instance, null)
  } finally { w.f.close() }
  w = bare() // the opposite and a stop: nothing began meanwhile, but a stop did (and ended) during the second judgement: refused, certain, and nothing started
  try {
    const s2 = await second(w); assert.equal((await w.stop()).verified, false, 'no VM: nothing to prove'); s2.release()
    const rb = await bounded(s2.b, 30_000, 'b'); assert.deepEqual([rb.code, rb.certain], ['WORKER.STOP_IN_PROGRESS', true], J(rb)); assert.equal(s2.calls(), 2, 'no start after the stop'); assert.equal(w.h.state().instance, null)
  } finally { w.f.close() }
  w = bare() // the opposite of both: nothing meanwhile — the second judgement boots, and its start is charged
  try {
    const s2 = await second(w); s2.release(); const rb = await bounded(s2.b, 30_000, 'b'); assert.equal(rb.ok, true, J(rb)); assert.equal(s2.calls(), 3); assert.deepEqual([w.h.lifecycle.bootInProgress(), w.h.lifecycle.windowOpen()], [false, false], 'the boot is over and nothing asked for it is kept')
  } finally { w.f.close() }
  w = bare() // aborted while waiting: it may wait, but it never boots
  try {
    const sp = startPlan(w, 1, { ok: false, code: 'WORKER.START_FAILED' }); const a = w.ensure('t1'); await until(() => sp.entered(), 'inside vm.start'); const ac = new AbortController(); const b = w.ensure('t2', { signal: ac.signal, generation: 1 }); await sleep(60); ac.abort(); sp.release()
    assert.equal((await bounded(a, 30_000, 'a')).ok, false); const rb = await bounded(b, 30_000, 'b'); assert.deepEqual([rb.code, rb.certain], ['WORKER.BOOT_ABORTED', true]); assert.equal(sp.calls(), 1, 'no VM was started for it'); assert.equal(await w.f.backend.vm.record(), null); assert.equal(w.h.lifecycle.bootInProgress(), false, 'no VM and no boot in its critical section')
  } finally { w.f.close() }
})

test('5h B-1 C2 a request that waits for a boot ends its wait with its own abort (also one already aborted): BOOT_ABORTED at once, the boot untouched; a stop is judged first; a boot that ends first leaves no listener on a long-lived signal', async () => {
  let w = bare(); let go = null
  try {
    go = w.hold('start'); let aDone = false; const a = w.ensure('t1').then((r) => { aDone = true; return r }); await until(() => go.entered, 'the first boot is inside vm.start')
    const ac = new AbortController(); const b = w.ensure('t2', { signal: ac.signal, generation: 1 }); await sleep(60); ac.abort()
    const rb = await bounded(b, 5_000, 'b answers while the boot is still held').catch((e) => { if (String(e?.message).startsWith('FIXTURE_TIMEOUT')) return { code: String(e.message).slice(0, 80) }; throw e }); assert.deepEqual([rb.code, rb.certain], ['WORKER.BOOT_ABORTED', true]); assert.equal(aDone, false, 'the boot is still held')
    const done = new AbortController(); done.abort(); const rc = await bounded(w.ensure('t3', { signal: done.signal, generation: 1 }), 5_000, 'c answers at once'); assert.equal(rc.code, 'WORKER.BOOT_ABORTED', 'a signal already aborted when the wait begins'); assert.equal(aDone, false)
    go.release(); const ra = await bounded(a, 30_000, 'a'); assert.equal(ra.ok, true, 'the boot was not touched'); assert.equal(w.calls.start, 1); assert.notEqual(w.h.state().instance, null)
  } finally { go?.release(); w.f.close() }
  w = bare(); go = null
  try { // the opposite: a stop that began wins over the abort; and a boot that ends first removes the listener
    go = w.hold('start'); const a = w.ensure('t1'); await until(() => go.entered, 'inside vm.start'); const ac = new AbortController(); const b = w.ensure('t2', { signal: ac.signal, generation: 1 }); await sleep(60)
    const stopP = w.stop(); ac.abort(); const rb = await bounded(b, 5_000, 'b'); assert.equal(rb.code, 'WORKER.STOP_IN_PROGRESS', 'the stop is judged before the abort'); go.release(); await bounded(Promise.all([a, stopP]), 30_000, 'a and the stop')
  } finally { go?.release(); w.f.close() }
  w = bare(); go = null
  try {
    go = w.hold('start'); const a = w.ensure('t1'); await until(() => go.entered, 'inside vm.start'); const long = new AbortController(); const b = w.ensure('t2', { signal: long.signal, generation: 1 }); await sleep(60)
    assert.equal(getEventListeners(long.signal, 'abort').length, 1, 'the waiting request listens'); go.release(); assert.equal((await bounded(b, 30_000, 'b')).ok, true); await a; assert.equal(getEventListeners(long.signal, 'abort').length, 0, 'the boot ended first: no listener stays')
  } finally { go?.release(); w.f.close() }
})

test('5h B-1 S3 a boot that ends inside the reads of another request is seen (the counter moved): its instance is kept, nothing is started twice', async () => {
  const w = bare()
  try {
    const be = w.f.backend.vm; const rec = be.record; let first = true; const rg = barrier(); let entered = false
    be.record = async () => { const r = await rec(); if (first) { first = false; entered = true; await rg.promise } return r } // the first read is answered BEFORE the other boot and delivered after it
    const b = w.ensure('t2'); await until(() => entered, 'the second request has read the record (none)')
    assert.equal((await w.ensure('t1')).ok, true); const id = w.h.custody.instanceId; assert.notEqual(id, null); rg.release()
    const rb = await bounded(b, 30_000, 'answered'); assert.equal(rb.ok, true, J(rb)); assert.equal(w.calls.start, 1, 'one VM'); assert.equal(w.h.custody.instanceId, id, 'the instance the other boot admitted is still the journal instance'); assert.notEqual(w.h.state().instance, null)
  } finally { w.f.close() }
})

test('5h B-1 B4/C3/C4 a proven stop is kept until a start is attempted: a refusal BEFORE the launch (WORKER.QEMU_BINARY_*, WORKER.NO_QEMU_BINARY_PIN) puts it back; any other code (WORKER.START_FAILED, WORKER.ALREADY_RUNNING, NATIVE.*), a throw and a success do not; a custody mark that throws started nothing and costs no start', async () => {
  const w = bare({ maxStartsPerTask: 1 }); const be = w.f.backend.vm; const reprov = () => w.hs.worker_lifecycle.reprovision_overlay({ task_id: 't1', golden_sha256: w.f.goldenSha }, X()).then((r) => r.body)
  const cycle = async (t) => { assert.equal((await w.ensure(t)).ok, true); assert.equal((await w.stop()).verified, true) }; const start = be.start
  try {
    await cycle('t1'); be.start = async () => ({ ok: false, code: 'WORKER.QEMU_BINARY_UNVERIFIED' }); assert.equal((await w.ensure('t2')).code, 'WORKER.QEMU_BINARY_UNVERIFIED'); assert.equal(w.h.lifecycle.bootInProgress(), false, 'a refused start leaves no boot in its critical section'); be.start = start; assert.equal((await reprov()).ok, true, 'a refusal before the launch: the proof stands')
    await cycle('p1'); be.start = async () => ({ ok: false, code: 'WORKER.NO_QEMU_BINARY_PIN' }); assert.equal((await w.ensure('p2')).code, 'WORKER.NO_QEMU_BINARY_PIN'); be.start = start; assert.equal((await reprov()).ok, true, 'the missing pin: nothing was launched either')
    for (const code of ['WORKER.START_FAILED', 'WORKER.ALREADY_RUNNING', 'WORKER.SOMETHING_NEW']) { // the opposite: a WORKER.* code that is not a pre-launch refusal says nothing about a helper
      await cycle(`o-${code}`); be.start = async () => ({ ok: false, code }); assert.equal((await w.ensure(`o2-${code}`)).code, code); be.start = start; assert.equal((await reprov()).code, 'WORKER.STOP_NOT_PROVEN', `${code}: the proof is gone`)
    }
    let nativeStarts = 0; await cycle('t3'); be.start = async () => { nativeStarts += 1; return { ok: false, code: 'NATIVE.JOB_START_MISMATCH' } }; assert.equal((await w.ensure('t4')).code, 'NATIVE.JOB_START_MISMATCH'); assert.equal((await reprov()).code, 'WORKER.STOP_NOT_PROVEN', 'NATIVE.*: a helper may have run a VM')
    assert.equal((await w.ensure('t4')).code, 'WORKER.START_BUDGET_EXHAUSTED', 'a start that was attempted and refused stays counted (budget of ONE)'); assert.equal(nativeStarts, 1, 'vm.start was not called a second time')
    be.start = start; await cycle('t5'); be.start = async () => { throw new Error('TEST.START_THREW') }; await assert.rejects(w.hs.worker_lifecycle.ensure_worker({ task_id: 't6' }, X())); assert.equal((await reprov()).code, 'WORKER.STOP_NOT_PROVEN', 'a throw')
    be.start = start; await cycle('t7'); const fix = breakJournal(w.f); await assert.rejects(w.hs.worker_lifecycle.ensure_worker({ task_id: 't8' }, X())); fix(); assert.equal((await reprov()).ok, true, 'a custody mark that threw started nothing: the proof stands'); assert.equal((await w.ensure('t8')).ok, true, 'and it cost no start: the same task has its whole budget of ONE')
    await cycle('t9'); assert.equal((await w.ensure('t9')).ok, true); assert.equal((await reprov()).code, 'WORKER.STOP_NOT_PROVEN', 'a success: the VM runs')
  } finally { w.f.close() }
})

test('5h B-1 A1 a boot that begins while reprovision_overlay hashes the golden image refuses it and createOverlay is never called; the opposite: without a boot the overlay is made', async () => {
  const w = bare(); const be = w.f.backend.vm; const co = be.createOverlay; let overlays = 0; be.createOverlay = async (o) => { overlays += 1; return co(o) }; const hash = be.hashFile; const hg = barrier(); let held = false
  const reprov = () => w.hs.worker_lifecycle.reprovision_overlay({ task_id: 't1', golden_sha256: w.f.goldenSha }, X()).then((r) => r.body)
  try {
    assert.equal((await w.ensure('t1')).ok, true); assert.equal((await w.stop()).verified, true)
    be.hashFile = async (...x) => { if (!held) { held = true; await hg.promise } return hash(...x) }
    const r = reprov(); await until(() => held, 'the reprovision is inside the golden hash'); assert.equal((await w.ensure('t2')).ok, true, 'a boot begins and ends meanwhile'); hg.release()
    const body = await bounded(r, 30_000, 'answered'); assert.equal(body.code, 'WORKER.BOOT_IN_PROGRESS', J(body)); assert.equal(overlays, 0, 'createOverlay was not called')
    assert.equal((await w.stop()).verified, true); const ok = await reprov(); assert.equal(ok.ok, true, J(ok)); assert.equal(overlays, 1)
  } finally { hg.release(); w.f.close() }
})

test('5h B-1 B1/S2 a journal that cannot be written never keeps the VM alive: the VM is stopped, the error is thrown, the stop is NOT recorded as proven; a stale journal instance with work holds the next boot (WORKER_HELD, no start charged); an unwritable journal boots nothing', async () => {
  const w = bare({ maxStartsPerTask: 2 }); const f = w.f
  try {
    assert.equal((await w.ensure('t1')).ok, true); assert.equal((await w.hs.worker_git.prepare_worktree({ task_id: 't1', snapshot_ref: null, readonly: false }, X())).body.ok, true)
    const fix = breakJournal(f)
    await assert.rejects(w.hs.worker_lifecycle.stop_worker({}, X())); assert.equal(w.calls.stop, 1, 'the VM stop was asked'); assert.equal(await f.backend.vm.record(), null, 'the VM is gone'); assert.equal(w.h.state().instance, null)
    const cb = w.h.custody.booted.bind(w.h.custody); let marks = 0; w.h.custody.booted = (...x) => { marks += 1; return cb(...x) }
    await assert.rejects(w.hs.worker_lifecycle.ensure_worker({ task_id: 't1' }, X())); assert.equal(w.calls.start, 1, 'an unwritable journal boots nothing'); assert.equal(marks, 0, 'the stale instance is ended (and its write fails) BEFORE any custody mark: the error comes from there'); w.h.custody.booted = cb
    fix(); assert.equal((await w.hs.worker_lifecycle.reprovision_overlay({ task_id: 't1', golden_sha256: f.goldenSha }, X())).body.code, 'WORKER.STOP_NOT_PROVEN', 'the journal still held the instance: not proven')
    const held = await w.ensure('t1'); assert.deepEqual([held.ok, held.code, held.incident], [false, 'WORKER.PRIOR_WORK_UNPRESERVED', 'WORKER_HELD'], J(held)); assert.equal(w.calls.start, 1, 'no start was attempted')
    w.h.custody.ownerRelease({ instance_id: held.detail.prior_instance, tasks: ['t1'], note: 'released by the test owner' })
    assert.equal((await w.ensure('t1')).ok, true, 'the refused request was charged no start (budget of TWO)'); assert.equal(w.calls.start, 2)
  } finally { w.f.close() }
})

test('5h B-1 C1 a VM end that was proven stays proven when the journal could not be written: the stop throws the journal error, the next stop (journal whole again, no VM record) answers verified with the SAME job_result, reprovision is then judged by the custody gate alone; broken twice then whole is still proven; a start attempt or a VM record that is not proven means no kept proof', async () => {
  const mk = () => { const w = bare({ maxStartsPerTask: 3 }); const be = w.f.backend.vm; const real = be.stop; w.proofs = []; be.stop = async (o) => { const r = await real(o); if (r?.verified === true) w.proofs.push(r.job_result); return r }
    w.reprov = () => w.hs.worker_lifecycle.reprovision_overlay({ task_id: 't1', golden_sha256: w.f.goldenSha }, X()).then((r) => r.body)
    w.dirty = async () => { assert.equal((await w.ensure('t1')).ok, true); assert.equal((await w.hs.worker_git.prepare_worktree({ task_id: 't1', snapshot_ref: null, readonly: false }, X())).body.ok, true) }
    w.probe = () => { let p = null; const id = w.h.custody.instanceId; try { w.h.custody.endInstance({ reason: 'STOPPED' }) } catch (e) { p = e } assert.ok(p, 'fixture: the broken journal cannot be written'); assert.equal(w.h.custody.instanceId, id, 'a failed write leaves the journal instance in memory'); return p }
    return w }
  let w = mk()
  try {
    await w.dirty(); const fix = breakJournal(w.f); const probe = w.probe(); const norm = (e) => `${e?.code}|${e?.syscall}|${String(e?.message).replace(/\.[\w.-]+\.tmp/g, '.TMP')}`; const same = (e) => norm(e) === norm(probe) // the temp file name of a write differs by process and call
    await assert.rejects(w.hs.worker_lifecycle.stop_worker({}, X()), same); assert.equal(w.proofs.length, 1); assert.equal(await w.f.backend.vm.record(), null)
    assert.equal((await w.reprov()).code, 'WORKER.STOP_NOT_PROVEN', 'the journal still holds the instance')
    await assert.rejects(w.hs.worker_lifecycle.stop_worker({}, X()), same); assert.equal((await w.reprov()).code, 'WORKER.STOP_NOT_PROVEN', 'broken twice: still not ended in the journal')
    fix(); const s = await w.stop(); assert.equal(s.verified, true, J(s)); assert.deepEqual(s.job_result, w.proofs[0], 'the SAME proof of the VM end'); assert.equal(w.proofs.length, 1, 'no second VM was stopped')
    assert.equal((await w.reprov()).code, 'WORKER.PRIOR_WORK_UNPRESERVED', 'now judged by the custody gate alone: refused over unsaved work')
    const held = await w.ensure('t1'); assert.equal(held.incident, 'WORKER_HELD'); w.h.custody.ownerRelease({ instance_id: held.detail.prior_instance, tasks: ['t1'], note: 'released by the test owner' })
    const again = await w.stop(); assert.equal(again.verified, true, 'the proof stands until a start is attempted'); assert.equal((await w.reprov()).ok, true, 'allowed after the owner\'s release')
  } finally { w.f.close() }
  w = mk() // the opposite: a start attempt between clears the kept proof
  try {
    await w.dirty(); const fix = breakJournal(w.f); await assert.rejects(w.hs.worker_lifecycle.stop_worker({}, X())); fix()
    const held = await w.ensure('t1'); assert.equal(held.incident, 'WORKER_HELD'); w.h.custody.ownerRelease({ instance_id: held.detail.prior_instance, tasks: ['t1'], note: 'released by the test owner' })
    w.f.backend.vm.start = async () => ({ ok: false, code: 'NATIVE.JOB_START_MISMATCH' }); assert.equal((await w.ensure('t1')).code, 'NATIVE.JOB_START_MISMATCH')
    const s = await w.stop(); assert.equal(s.verified, false, 'a helper may have run a VM since: no kept proof'); assert.equal((await w.reprov()).code, 'WORKER.STOP_NOT_PROVEN')
  } finally { w.f.close() }
  w = mk() // the opposite: a VM record that exists and whose end is not proven is never answered with the kept proof
  try {
    await w.dirty(); const fix = breakJournal(w.f); await assert.rejects(w.hs.worker_lifecycle.stop_worker({}, X())); fix()
    const rec = w.f.backend.vm.record; w.f.backend.vm.record = async () => ({ state: 'running' }); const s = await w.stop(); w.f.backend.vm.record = rec
    assert.equal(s.verified, false, 'there was a record and the VM stop proved nothing'); assert.equal((await w.stop()).verified, false, 'and the kept proof was dropped by it')
  } finally { w.f.close() }
  w = mk() // the opposite: a VM stop that THROWS drops the kept proof of an earlier stop, too
  try {
    assert.equal((await w.ensure('t1')).ok, true); assert.equal((await w.stop()).verified, true, 'a proven stop'); const be = w.f.backend.vm; const real = be.stop
    be.stop = async () => { be.stop = real; throw Object.assign(new Error('TEST.VM_STOP_FAILED'), { code: 'TEST.VM_STOP_FAILED' }) }; await assert.rejects(w.hs.worker_lifecycle.stop_worker({}, X()), (e) => e?.code === 'TEST.VM_STOP_FAILED')
    assert.equal((await w.stop()).verified, false, 'no VM record, but the throw dropped the proof'); assert.equal((await w.reprov()).code, 'WORKER.STOP_NOT_PROVEN')
  } finally { w.f.close() }
  w = mk() // the opposite: a job_result that came with an unproven VM stop is answered as today but never stored as a proof
  try {
    await w.dirty(); const be = w.f.backend.vm; const real = be.stop; be.stop = async () => ({ verified: false, job_result: { p: 1 } }); const s = await w.stop(); assert.deepEqual([s.verified, s.job_result], [false, { p: 1 }]); be.stop = real
    assert.equal(await be.record() !== null, true, 'fixture: the VM was not really stopped'); await real({ jobId: 'dh3-worker-vm' }); assert.equal(await be.record(), null)
    assert.equal((await w.stop()).verified, false, 'an unproven answer left no proof behind')
  } finally { w.f.close() }
})

test('5h B-1 B2/S1 stopVmJob: another job id touches nothing; the poweroff is asked only while the helper lives and only once for each VM record; an unproven or throwing terminate ends with closeWithoutProof and stays unproven; a proof is returned and the job is not closed', async () => {
  const fake = ({ jobId = 'dh3-worker-vm', alive = true, terminate = async () => ({ verified: false, code: 'NATIVE.X' }) } = {}) => { const log = { poweroff: 0, terminate: 0, close: 0 }; return { log, entry: { job: { jobId, alive: () => alive, terminate: async () => { log.terminate += 1; return terminate() }, closeWithoutProof: () => { log.close += 1 } }, record: {} }, poweroff: () => { log.poweroff += 1 } } }
  const f1 = fake(); assert.deepEqual(await stopVmJob(f1.entry, 'dh3-worker-vm', f1.poweroff), { verified: false }); assert.deepEqual(f1.log, { poweroff: 1, terminate: 1, close: 1 })
  assert.deepEqual(await stopVmJob(f1.entry, 'dh3-worker-vm', f1.poweroff), { verified: false }); assert.deepEqual(f1.log, { poweroff: 1, terminate: 2, close: 2 }, 'the poweroff is asked once for each VM record')
  const f2 = fake({ alive: false }); await stopVmJob(f2.entry, 'dh3-worker-vm', f2.poweroff); assert.deepEqual(f2.log, { poweroff: 0, terminate: 1, close: 1 }, 'no poweroff when the helper is gone')
  const f3 = fake(); assert.deepEqual(await stopVmJob(f3.entry, 'dh3-exec-x', f3.poweroff), { verified: false }); assert.deepEqual(f3.log, { poweroff: 0, terminate: 0, close: 0 }, 'a job id that is not the VM job touches nothing')
  const f4 = fake({ terminate: async () => { throw new Error('boom') } }); const stop4 = stopVmJob(f4.entry, 'dh3-worker-vm', f4.poweroff); await assert.doesNotReject(stop4, 'a throwing terminate is no error of the stop'); assert.deepEqual(await stop4, { verified: false }); assert.deepEqual(f4.log, { poweroff: 1, terminate: 1, close: 1 }, 'a throwing terminate is closed too')
  const f5 = fake({ terminate: async () => ({ verified: true, proof: { p: 1 } }) }); assert.deepEqual(await stopVmJob(f5.entry, 'dh3-worker-vm', f5.poweroff), { verified: true, job_result: { p: 1 } }); assert.deepEqual(f5.log, { poweroff: 1, terminate: 1, close: 0 }, 'a proof closes nothing')
  const f6 = fake(); const thrower = () => { f6.log.poweroff += 1; throw new Error('ssh') }; assert.deepEqual(await stopVmJob(f6.entry, 'dh3-worker-vm', thrower), { verified: false }); await stopVmJob(f6.entry, 'dh3-worker-vm', thrower); assert.equal(f6.log.poweroff, 1, 'a failed poweroff is not repeated and is no answer'); assert.equal(f6.log.terminate, 2)
  assert.deepEqual(await stopVmJob(null, 'dh3-worker-vm', () => { throw new Error('no VM') }), { verified: false })
})

test('5h B-1 A10 DURING a stop (its VM stop held) an open session is already ended: renew_context is refused with SUPERVISOR.SESSION_UNKNOWN; before the stop the same call works', async () => {
  const w = await handlerWorld(); let st = null
  try {
    const s = await settle(w.hs.session_execution.start_session({ task_id: 't1', execution_id: 'a10-1', stage: 'implementing', readonly: false }, X())); fixture(s.session?.execution_id === 'a10-1', 'an open session')
    const renew = () => rejection(w.hs.session_execution.renew_context({ task_id: 't1', execution_id: 'a10-1' }, X()))
    assert.equal((await renew()).answered?.session?.execution_id, 'a10-1', 'before the stop the call works')
    st = w.holdStop(); const stopP = w.stop(); await until(() => st.entered, 'the stop reached the VM stop')
    const during = await renew(); assert.deepEqual([during.code, during.certain], ['SUPERVISOR.SESSION_UNKNOWN', true], 'during the stop the session is already ended')
    st.release(); assert.equal((await bounded(stopP, 30_000, 'answered')).verified, true)
  } finally { st?.release(); w.f.close() }
})
