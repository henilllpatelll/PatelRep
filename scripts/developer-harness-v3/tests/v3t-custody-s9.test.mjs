// Gamma Session 9 (independent re-review of the S8 candidate: N1, N2 X1/X2/X5/X9, reconcile-stop preservation; investigation Q2-Q5) — the custody journal's safety invariants as BEHAVIOUR, in the live-mode
// control path (tests/support/live-recovery-world.mjs: the live engine, the REAL supervisor handlers behind the REAL account service, a disposable worker whose BOOT wipes every worktree) or directly against the
// REAL supervisor handlers over the disposable worker (tests/support/inert-worker.mjs). Hermetic; NOT live acceptance (C-19 still owns the real VM, helper, journal ACL and host behaviour).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes, randomFillSync } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { runSessionStage } from '../orchestrator/session-runner.mjs'
import { reportIncident, superviseIncident } from '../orchestrator/recovery-supervisor.mjs'
import { reconcileSlot } from '../orchestrator/recovery.mjs'
import { captureWork, persistCheckpoint } from '../orchestrator/preserve.mjs'
import { preservationIdentity, preserveWorkerWide, workerHold } from '../orchestrator/worker-custody.mjs'
import { createHarness } from '../orchestrator/sim/harness.mjs'
import { ACCEPTANCE_TASK, isAcceptanceTask } from '../transports/acceptance-scope.mjs'
import { createSupervisorHandlers } from '../transports/supervisor/supervisor-handlers.mjs'
import { WorkerCustody } from '../transports/supervisor/worker-custody.mjs'
import { inertWorker } from './support/inert-worker.mjs'
import { SPEC, TEST_PLAN, implementingTask, liveWorld, supported, tmp } from './support/live-recovery-world.mjs'

const write = (wt, rel, text) => { mkdirSync(path.dirname(path.join(wt, rel)), { recursive: true }); writeFileSync(path.join(wt, rel), text) }
const kinds = (h, id) => h.ledger.recoveryHistory(id).map((r) => r.kind)
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const X = () => ({ signal: new AbortController().signal, generation: 1 })
const hex = () => randomBytes(32).toString('hex')
const stateOf = (custody, t) => custody.inventory().tasks.find((x) => x.task_id === t)?.state ?? null
const diskState = (file, t) => JSON.parse(readFileSync(file, 'utf8')).worktrees[t]?.state ?? null
const lease = (h, id) => { const a = h.ledger.acquireLease({ taskId: id, role: 'implementer', stage: 'implementing', model: 'sonnet', effort: 'medium', ttlMs: 35 * 60_000 }); assert.ok(a.ok, a.code); return a.lease }
/** one real unit for `id` (prepared first unless `prepare: false`) with `prompt`; then (optionally) an unpublished commit and uncommitted work; the session's end proven and the slot released */
async function unit(W, C, id, { prompt = 'work LIMIT', prepare = true, tag = null, history = null } = {}) {
  const { h, f } = W; const e = C.engine; const l = lease(h, id); const task = h.ledger.getTask(id)
  assert.equal((await e.adapters.worker.ensure(task)).ok, true); if (prepare) assert.equal((await e.adapters.git.prepareWorktree(task, {})).ok, true)
  h.ledger.markExecutionRunning(l.execution_id)
  assert.equal((await e.adapters.session.runUnit({ task, lease: l, route: SPEC.route, prompt, resume: false, readonly: false, limits: { maxTurns: 20, timeoutMs: 60_000 }, stage: 'implementing' })).status, 'unit_limit')
  const wt = f.worktree(id)
  if (tag) { history?.(wt); write(wt, `apps/mobile/committed-${tag}.txt`, `committed ${tag}\n`); f.git(wt, ['add', '-A']); f.git(wt, ['commit', '-q', '-m', `commit ${tag}`]); write(wt, 'apps/mobile/feature.txt', `uncommitted ${tag}\n`) }
  assert.equal((await e.adapters.worker.terminateSession(l, { undispatched: false })).verified, true); assert.ok(h.ledger.closeLease(l, { terminationVerified: true, endReason: 'completed' }).ok)
  return { wt, head: f.git(wt, ['rev-parse', 'HEAD']).stdout.toString().trim() }
}
const work = (W, C, id, tag, history = null) => unit(W, C, id, { tag, history })
const replaceFor = (W, C, id, kind = 'worker_contaminated', code = 'WORKER.ATTESTATION_MISMATCH') => { reportIncident(W.h.ledger, id, { kind, code, stage: 'implementing' }); return superviseIncident(C.engine, id) }
const bigHistory = (f) => (wt) => { const big = Buffer.alloc(3 * 1024 * 1024); randomFillSync(big); mkdirSync(path.join(wt, 'apps/mobile'), { recursive: true }); writeFileSync(path.join(wt, 'apps/mobile/big.bin'), big); f.git(wt, ['add', '-A']); f.git(wt, ['commit', '-q', '-m', 'big']) }
const destructive = (calls) => calls.filter((c) => c === 'worker_lifecycle.stop_worker' || c === 'worker_lifecycle.reprovision_overlay')
/** controller and worker agree: every task the worker's journal names unpreserved is in the controller's durable worker hold */
function agree(W) { const prior = W.handlers.custody.inventory().prior?.unpreserved ?? []; const held = (workerHold(W.h.ledger)?.tasks ?? []).map((x) => x.task_id); for (const t of prior) assert.ok(held.includes(t), `the controller hold names ${t}`) }
const waitCodes = (h, id) => h.ledger.getWait(id)?.detail?.codes ?? []

// ---- N1: work an ENDED instance left unpreserved (inv.prior.unpreserved) is a permanent preservation failure, never "preserved", never a resolved hold
test('N1 P4 restart hold: a supervisor restart while B is held; another task\'s replacement claims no preservation, keeps the hold, holds A for the owner, runs nothing destructive', { skip: !supported }, async () => {
  const W = await liveWorld(); try {
    const { h } = W; const C = await W.controller(); const e = C.engine
    const B = implementingTask(h, W.main, 'task B'); const b = await work(W, C, B, 'b')
    W.restartSupervisor()
    const out = await runSessionStage(e, B, SPEC); assert.equal(out.code, 'WORKER.PRIOR_WORK_UNPRESERVED')
    reportIncident(h.ledger, B, { kind: out.incident, code: out.code, stage: 'implementing' }); assert.equal((await superviseIncident(e, B)).action, 'blocked_worker_held')
    const A = implementingTask(h, W.main, 'task A'); const before = W.calls.length
    const r = await replaceFor(W, C, A, 'overlay_broken', 'WORKER.OVERLAY_BROKEN'); assert.equal(r.action, 'blocked_worker_held', kinds(h, A).join())
    for (const k of ['worker_work_preserved', 'worker_hold_resolved', 'recovery_circuit_open']) assert.ok(!kinds(h, A).includes(k), `never recorded: ${k}`)
    assert.ok(workerHold(h.ledger)?.tasks?.some((x) => x.task_id === B && x.code === 'WORKER.PRIOR_WORK_UNPRESERVED'), 'the controller hold still names B')
    assert.equal(h.ledger.getTask(A).state, 'blocked'); for (const c of ['OWNER_WORKER_CUSTODY_RELEASE_REQUIRED', 'WORKER.PRIOR_WORK_UNPRESERVED', 'WORKER.OVERLAY_BROKEN']) assert.ok(waitCodes(h, A).includes(c), `held for the owner with ${c}`)
    assert.deepEqual(destructive(W.calls.slice(before)), [], 'no stop, no reprovision over the held work')
    assert.deepEqual(W.handlers.custody.inventory().prior.unpreserved, [B]); assert.equal(W.handlers.custody.bootAllowed().ok, false); agree(W)
    assert.ok(existsSync(path.join(b.wt, 'apps/mobile/feature.txt')), 'the retained disk keeps B\'s work')
  } finally { await W.close() }
})

test('N1 P4b lost identity: A and B dirty, the worker identity unverified (its current inventory emptied); A\'s replacement holds BOTH truthfully, records nothing preserved, never stops or reprovisions', { skip: !supported }, async () => {
  const W = await liveWorld(); try {
    const { h, f } = W; const C = await W.controller(); const e = C.engine
    const A = implementingTask(h, W.main, 'task A'); const B = implementingTask(h, W.main, 'task B'); const a = await work(W, C, A, 'a'); const b = await work(W, C, B, 'b')
    f.knobs.reusedPid = true; assert.equal((await e.adapters.worker.ensure(h.ledger.getTask(A))).code, 'WORKER.IDENTITY_UNVERIFIED'); f.knobs.reusedPid = false
    assert.deepEqual(W.handlers.custody.inventory().tasks, [], 'the lost instance hosts nothing now')
    const before = W.calls.length; const r = await replaceFor(W, C, A, 'worker_contaminated', 'WORKER.IDENTITY_UNVERIFIED'); assert.equal(r.action, 'blocked_worker_held', kinds(h, A).join())
    assert.ok(!kinds(h, A).includes('worker_work_preserved') && !kinds(h, A).includes('worker_hold_resolved'))
    const hold = workerHold(h.ledger); for (const t of [A, B]) { assert.ok(hold?.tasks?.some((x) => x.task_id === t && x.code === 'WORKER.PRIOR_WORK_UNPRESERVED'), `hold names ${t}`); assert.ok(kinds(h, t).includes('worker_held_work_unpreserved'), `a truthful record on ${t}`) }
    assert.deepEqual(destructive(W.calls.slice(before)), []); assert.deepEqual(W.handlers.custody.inventory().prior.unpreserved, [A, B].sort()); agree(W)
    for (const wt of [a.wt, b.wt]) assert.ok(existsSync(path.join(wt, 'apps/mobile/feature.txt')))
  } finally { await W.close() }
})

test('N1 P4c 2 MiB hold across restarts: B is held for its over-bound history; after a supervisor restart A\'s next replacement keeps B\'s ORIGINAL refusal code and holds A; a restarted controller is refused the same way', { skip: !supported }, async () => {
  const W = await liveWorld(); try {
    const { h, f } = W; const C = await W.controller(); const e = C.engine
    const A = implementingTask(h, W.main, 'task A'); const B = implementingTask(h, W.main, 'task B'); await work(W, C, A, 'a'); const b = await work(W, C, B, 'b', bigHistory(f))
    assert.equal((await replaceFor(W, C, A)).action, 'quarantined_intact')
    const first = workerHold(h.ledger); const code = first.tasks.find((x) => x.task_id === B)?.code; assert.match(code ?? '', /COMMITS\.TOO_LARGE/)
    W.restartSupervisor(); h.clock.advance(3 * 3600_000); const before = W.calls.length
    const r = await replaceFor(W, C, A, 'overlay_broken', 'WORKER.OVERLAY_BROKEN'); assert.equal(r.action, 'blocked_worker_held', kinds(h, A).slice(-6).join())
    const hold = workerHold(h.ledger); assert.equal(hold.tasks.find((x) => x.task_id === B)?.code, code, 'B keeps its original refusal code'); assert.equal(hold.reason, first.reason, 'the hold keeps its original reason')
    assert.ok(!kinds(h, A).slice(-6).includes('worker_hold_resolved') && !kinds(h, A).slice(-6).includes('worker_work_preserved'))
    assert.deepEqual(destructive(W.calls.slice(before)), []); assert.deepEqual(W.handlers.custody.inventory().prior.unpreserved, [B]); agree(W)
    const C2 = await W.controller(); assert.ok(workerHold(h.ledger), 'durable in the ledger'); assert.equal((await C2.adapters.worker.ensure(h.ledger.getTask(B))).code, 'WORKER.PRIOR_WORK_UNPRESERVED')
    assert.equal(statSync(path.join(b.wt, 'apps/mobile/big.bin')).size, 3 * 1024 * 1024, 'the over-bound work is still on the retained disk')
  } finally { await W.close() }
})

// ---- N2: the journal's core invariants
test('X1 dirty before a unit: B confirmed preserved between two units while A\'s replacement stalls; B\'s next unit (no prepare) unpreserves it BEFORE it runs, so the next replacement re-captures B\'s newer work', { skip: !supported }, async () => {
  const W = await liveWorld(); try {
    const { h } = W; const C = await W.controller(); const e = C.engine
    const A = implementingTask(h, W.main, 'task A'); const B = implementingTask(h, W.main, 'task B'); await work(W, C, A, 'a'); const b = await work(W, C, B, 'b')
    W.served.wrap = (hs) => ({ ...hs, worker_lifecycle: { ...hs.worker_lifecycle, stop_worker: async () => ({ status: 200, body: { verified: false } }) } }) // the replacement stalls AFTER preserving
    assert.equal((await replaceFor(W, C, A)).action, 'replacement_waits_for_verified_termination'); W.served.wrap = null
    assert.equal(stateOf(W.handlers.custody, B), 'preserved'); const cp1 = h.ledger.latestCheckpoint(B)
    await unit(W, C, B, { prepare: false, prompt: `LIMIT\nMODIFY:${path.join(b.wt, 'apps', 'mobile', 'feature.txt')}` })
    assert.equal(readFileSync(path.join(b.wt, 'apps/mobile/feature.txt'), 'utf8'), 'reviewer wrote this', 'the unit changed B\'s worktree')
    assert.equal(stateOf(W.handlers.custody, B), 'dirty', 'the stale "preserved" mark is gone: B is unpreserved again')
    h.clock.advance(3 * 3600_000); const r = await replaceFor(W, C, A); assert.equal(r.action, 'worker_replaced', kinds(h, A).slice(-6).join())
    const cp2 = h.ledger.latestCheckpoint(B); assert.notEqual(cp2.checkpoint_id, cp1.checkpoint_id, 'B was captured again, never the older checkpoint')
    const out = await runSessionStage(e, B, { ...SPEC, instruction: 'resume WORK:{"done":true}' }); assert.equal(out.status, 'done', JSON.stringify(out).slice(0, 300))
    assert.equal(readFileSync(path.join(b.wt, 'apps/mobile/feature.txt'), 'utf8'), 'reviewer wrote this', 'B resumes with its NEWER work')
  } finally { await W.close() }
})

const cleanClaim = (base) => ({ base_sha: base, head_sha: null, worker_head_sha: null, snapshot_digest: null, checkpoint_digest: null, commits: null, scope: { allowed_paths: ['apps/mobile/**'], denied_paths: [] } })
const WRITER = { units: { w: { argv: [process.execPath, '-e', "require('fs').mkdirSync('apps/mobile',{recursive:true});require('fs').writeFileSync('apps/mobile/t.txt','test wrote this')"], cwd: '.', timeout_ms: 60_000 } } }
/** the REAL handlers over a disposable worker with one prepared task t1 */
async function handlerWorld(testPlan = TEST_PLAN) {
  const f = inertWorker(); const h = createSupervisorHandlers({ authority: f.authority, backend: f.backend, testPlan, custody: f.custody() }); const hs = h.worker_supervisor
  await hs.worker_lifecycle.ensure_worker({ task_id: 't1' }, X()); const p = (await hs.worker_git.prepare_worktree({ task_id: 't1', snapshot_ref: null, readonly: false }, X())).body
  return { f, h, hs, p, confirm: () => hs.worker_git.confirm_preserved({ task_id: 't1', preservation: cleanClaim(p.base_sha) }, X()).then((r) => r.body, (e) => ({ thrown: e.code })) }
}

test('X2 dirty before tests: a test run can write in every hosted worktree, so a worktree confirmed preserved is unpreserved, durably, BEFORE the test command runs; the old measurement then no longer confirms', async () => {
  const w = await handlerWorld(WRITER); try {
    assert.equal((await w.confirm()).preserved, true); assert.equal(stateOf(w.h.custody, 't1'), 'preserved')
    let during = null; let disk = null; const orig = w.f.backend.runInJob; w.f.backend.runInJob = async (o) => { during = stateOf(w.h.custody, 't1'); disk = diskState(w.f.custodyFile, 't1'); return orig(o) }
    await w.hs.worker_tests.run_tests({ task_id: 't1' }, X()) // the writer prints no node:test summary, so the run reports failed: its EFFECT is what matters here
    assert.deepEqual([during, disk], ['dirty', 'dirty'], 'unpreserved in the journal (and on disk) before the test command ran')
    assert.equal(readFileSync(path.join(w.f.worktree('t1'), 'apps/mobile/t.txt'), 'utf8'), 'test wrote this')
    assert.deepEqual(await w.confirm(), { preserved: false, code: 'CUSTODY.SNAPSHOT_MISMATCH' }); assert.equal(stateOf(w.h.custody, 't1'), 'dirty')
  } finally { w.f.close() }
})

test('X5 confirm_preserved measures the snapshot: a worktree changed between the controller\'s capture and the confirmation is refused (CUSTODY.SNAPSHOT_MISMATCH) and stays unpreserved', { skip: !supported }, async () => {
  const W = await liveWorld(); try {
    const { h } = W; const C = await W.controller(); const e = C.engine; const B = implementingTask(h, W.main, 'task B'); const b = await work(W, C, B, 'b'); const t = h.ledger.getTask(B)
    const claimOf = async () => { const cap = await captureWork(e, B, null, { commits: true }); const kept = persistCheckpoint(e, B, cap, { reason: 'TEST:X5', stage: 'implementing', force: true }); assert.ok(kept.ok && kept.recorded, JSON.stringify(kept).slice(0, 200)); return preservationIdentity(h.ledger.getCheckpoint(kept.id)) }
    const claim = await claimOf()
    write(b.wt, 'apps/mobile/feature.txt', 'changed after the capture\n')
    assert.deepEqual(await e.adapters.git.confirmPreserved(t, claim), { ok: false, code: 'CUSTODY.SNAPSHOT_MISMATCH' }); assert.equal(stateOf(W.handlers.custody, B), 'dirty')
    assert.equal((await e.adapters.git.confirmPreserved(t, await claimOf())).ok, true, 'control: the current state confirms'); assert.equal(stateOf(W.handlers.custody, B), 'preserved')
  } finally { await W.close() }
})

test('X9 a worker "preserved" mark never substitutes for the controller\'s verified checkpoint: a missing, de-verified or another task\'s checkpoint is re-captured and re-confirmed, and without a confirmation nothing is preserved', { skip: !supported }, async () => {
  const W = await liveWorld(); try {
    const { h } = W; const C = await W.controller(); const e = C.engine; const cust = () => W.handlers.custody
    const [A, B, D] = ['task A', 'task B', 'task D'].map((n) => implementingTask(h, W.main, n)); for (const [id, tag] of [[A, 'a'], [B, 'b'], [D, 'd']]) await work(W, C, id, tag)
    const cp = async (id) => { const kept = persistCheckpoint(e, id, await captureWork(e, id, null, { commits: true }), { reason: 'TEST:X9', stage: 'implementing', force: true }); assert.ok(kept.ok && kept.recorded); return h.ledger.getCheckpoint(kept.id) }
    const forge = (t, digest) => cust().preserved(t, { fingerprint: hex(), checkpoint_digest: digest, epoch: cust().epoch })
    const cpA = await cp(A); const cpB = await cp(B)
    forge(A, hex()) // missing: no checkpoint has this digest
    forge(B, cpB.payload_digest); h.ledger.db.prepare('UPDATE checkpoints SET verified=0 WHERE checkpoint_id=?').run(cpB.checkpoint_id) // de-verified (as fallBackCheckpoint de-verifies a corrupt one)
    forge(D, cpA.payload_digest) // another task's verified checkpoint
    const w = await preserveWorkerWide(e, { reason: 'TEST_X9', initiator: A }); assert.equal(w.ok, true, JSON.stringify(w.failures))
    assert.deepEqual(w.preserved.map((p) => p.task_id).sort(), [A, B, D].sort())
    for (const p of w.preserved) {
      assert.ok(!p.unchanged, `${p.task_id}: never taken on the worker's mark alone`)
      assert.ok(p.checkpoint_digest && h.ledger.db.prepare('SELECT 1 FROM checkpoints WHERE task_id=? AND payload_digest=? AND verified=1').get(p.task_id, p.checkpoint_digest), `${p.task_id}: its own VERIFIED checkpoint`)
    }
    forge(B, hex()); W.served.wrap = (hs) => ({ ...hs, worker_git: { ...hs.worker_git, confirm_preserved: async (a, c) => (a.task_id === B ? { status: 200, body: { preserved: false, code: 'TEST.NOT_CONFIRMED' } } : hs.worker_git.confirm_preserved(a, c)) } })
    const w2 = await preserveWorkerWide(e, { reason: 'TEST_X9', initiator: A }); W.served.wrap = null
    assert.equal(w2.ok, false, 'a mark without a confirmed verified checkpoint never makes the preservation succeed'); assert.ok(w2.failures.some((x) => x.task_id === B && x.code === 'TEST.NOT_CONFIRMED'))
  } finally { await W.close() }
})

// ---- reconcile stop: the F-1 host stop of the whole worker (a dispatched execution that never spawned a unit)
async function unstartedExecution(W, C, id) { W.f.knobs.unsafeArgv = true; const out = await runSessionStage(C.engine, id, SPEC); W.f.knobs.unsafeArgv = false; assert.equal(out.status, 'termination_unverified'); return out }

test('Reconcile stop preserves every hosted task first: the host stop for a dispatched execution that never spawned a unit runs only after B\'s work is captured, verified and confirmed by the worker', { skip: !supported }, async () => {
  const W = await liveWorld(); try {
    const { h } = W; const C = await W.controller(); const A = implementingTask(h, W.main, 'task A'); const B = implementingTask(h, W.main, 'task B'); const b = await work(W, C, B, 'b')
    await unstartedExecution(W, C, A); const before = W.calls.length
    const r = await reconcileSlot(C.engine, { reason: 'WORKER_TERMINATED', taskId: A }); assert.equal(r.cleared, true, JSON.stringify(r))
    const cp = h.ledger.latestCheckpoint(B) // guarded reads: a missing preservation must fail BY ASSERTION, never by a TypeError
    assert.equal(cp?.reason ?? null, 'WORKER_PRESERVATION:RECONCILE_WORKER_STOP', 'B was preserved worker-wide before the stop'); assert.equal(cp?.verified ?? null, 1); assert.equal(cp?.payload?.commits?.head_sha ?? null, b.head, 'B\'s unpublished commit is bound into it')
    const calls = W.calls.slice(before); assert.ok(calls.lastIndexOf('worker_git.confirm_preserved') >= 0 && calls.lastIndexOf('worker_git.confirm_preserved') < calls.indexOf('worker_lifecycle.stop_worker'), calls.join())
    assert.deepEqual(W.handlers.custody.inventory().prior?.unpreserved ?? [], [], 'the stopped instance left nothing unpreserved')
  } finally { await W.close() }
})

test('Reconcile stop held: a permanent refusal (B\'s over-bound history) keeps the worker running, records the hold, and holds the task for the OWNER instead of retrying into "isolation unproven"', { skip: !supported }, async () => {
  const W = await liveWorld(); try {
    const { h, f } = W; const C = await W.controller(); const A = implementingTask(h, W.main, 'task A'); const B = implementingTask(h, W.main, 'task B'); const b = await work(W, C, B, 'b', bigHistory(f))
    await unstartedExecution(W, C, A); const before = W.calls.length
    const r = await reconcileSlot(C.engine, { reason: 'WORKER_TERMINATED', taskId: A }); assert.deepEqual([r.cleared, r.held], [false, true], JSON.stringify(r)); assert.ok((r.problems ?? []).some((p) => /COMMITS\.TOO_LARGE/.test(p)))
    assert.deepEqual(destructive(W.calls.slice(before)), []); assert.ok(workerHold(h.ledger)?.tasks?.some((x) => x.task_id === B)); assert.ok(kinds(h, B).includes('worker_held_work_unpreserved'))
    reportIncident(h.ledger, A, { kind: 'unverified_termination', code: 'RECOVERY.HOST_TERMINATION_UNVERIFIED', stage: 'implementing' })
    const s = await superviseIncident(C.engine, A); assert.equal(s.action, 'blocked_worker_held'); for (const c of ['OWNER_WORKER_HOLD_DECISION_REQUIRED', 'RECOVERY.HOST_TERMINATION_UNVERIFIED']) assert.ok(waitCodes(h, A).includes(c), c)
    reportIncident(h.ledger, A, { kind: 'worker_contaminated', code: 'WORKER.ATTESTATION_MISMATCH', stage: 'implementing' }) // a replacement for the lease holder: rule (1) reconciles its slot first
    assert.equal((await superviseIncident(C.engine, A)).action, 'blocked_worker_held', 'it waits on the same held work: the owner, never a retry into exhaustion'); assert.deepEqual(destructive(W.calls.slice(before)), [])
    assert.equal(h.ledger.liveLeases()[0]?.task_id, A, 'the slot stays held (no termination is claimed)'); assert.notEqual(W.handlers.state().instance, null, 'the worker keeps running')
    assert.equal(statSync(path.join(b.wt, 'apps/mobile/big.bin')).size, 3 * 1024 * 1024)
  } finally { await W.close() }
})

// ---- Q2: a confirmation never succeeds on a measurement invalidated by later worktree activity
async function raceConfirm(start) {
  const w = await handlerWorld(WRITER); let calls = 0; let release; const gate = new Promise((r) => { release = r }); const orig = w.f.backend.guestProcesses
  w.f.backend.guestProcesses = async () => { calls += 1; if (calls === 2) { const r = await orig(); await gate; return r } return orig() } // the FINAL quiescence check of confirm_preserved waits
  const conf = w.confirm(); while (calls < 2) await sleep(5)
  const other = start(w, release).then((r) => r.body, (e) => ({ thrown: e.code }))
  return { w, c: await conf, o: await other }
}
test('Q2 confirmation race: a test run or a unit that begins inside confirm_preserved\'s final quiescence check (even one that changes the worktree at once) voids it — refused, the worktree stays unpreserved', async () => {
  const t = await raceConfirm((w, release) => { const run = w.f.backend.runInJob; w.f.backend.runInJob = async (o) => { const r = await run(o); release(); return r }; return w.hs.worker_tests.run_tests({ task_id: 't1' }, X()) })
  try {
    assert.deepEqual(t.c, { thrown: 'SUPERVISOR.SESSION_ACTIVE' }); assert.ok(t.o && !t.o.thrown, JSON.stringify(t.o)); assert.equal(readFileSync(path.join(t.w.f.worktree('t1'), 'apps/mobile/t.txt'), 'utf8'), 'test wrote this')
    assert.equal(stateOf(t.w.h.custody, 't1'), 'dirty'); assert.equal(diskState(t.w.f.custodyFile, 't1'), 'dirty')
  } finally { t.w.f.close() }
  const u = await raceConfirm((w, release) => {
    const sp = w.f.backend.spawnSession; w.f.backend.spawnSession = async (o) => { const r = await sp(o); release(); return r }; mkdirSync(path.join(w.f.worktree('t1'), 'apps', 'mobile'), { recursive: true })
    return w.hs.session_execution.run_unit({ task_id: 't1', execution_id: 'q2-unit', stage: 'implementing', model: 'claude-test', effort: null, prompt: `LIMIT\nMODIFY:${path.join(w.f.worktree('t1'), 'apps', 'mobile', 'u.txt')}`, resume: false, readonly: false, max_turns: null, timeout_ms: null }, X())
  })
  try { assert.deepEqual(u.c, { thrown: 'SUPERVISOR.SESSION_ACTIVE' }); assert.equal(u.o.unit_status, 'unit_limit'); assert.equal(stateOf(u.w.h.custody, 't1'), 'dirty') } finally { u.w.f.close() }
})

test('Q2 in-flight worktree effect: a preparation already under way (its reset not yet done) when the confirmation begins keeps it from confirming anything until it returns', async () => {
  const w = await handlerWorld(); try {
    let release; const gate = new Promise((r) => { release = r }); let entered = false; const git = w.f.backend.git
    w.f.backend.git = async (cwd, args, o) => { if (!entered && args.includes('reset')) { entered = true; await gate } return git(cwd, args, o) }
    const prep = w.hs.worker_git.prepare_worktree({ task_id: 't1', snapshot_ref: null, readonly: false }, X()); while (!entered) await sleep(5)
    assert.deepEqual(await w.confirm(), { thrown: 'SUPERVISOR.SESSION_ACTIVE' }, 'never confirmed beside a change still being made'); assert.equal(stateOf(w.h.custody, 't1'), 'dirty')
    release(); assert.equal((await prep).body.ok, true)
    assert.equal((await w.confirm()).preserved, true, 'control: once it returned, the worktree confirms')
  } finally { w.f.close() }
})

// ---- Q3: a failed journal write changes nothing and permits nothing
test('Q3 journal write failure: a failed durable mark changes nothing — the unit and the stop are refused, the next unit writes the mark again before it runs, and after a supervisor restart the work is unpreserved and the boot refused', async () => {
  const w = await handlerWorld(); const { f, h, hs } = w; try {
    assert.equal((await w.confirm()).preserved, true)
    const file = f.custodyFile; const bak = `${file}.bak`; const target = path.join(f.worktree('t1'), 'apps', 'mobile', 'u.txt'); mkdirSync(path.dirname(target), { recursive: true })
    const unitArgs = (x) => ({ task_id: 't1', execution_id: x, stage: 'implementing', model: 'claude-test', effort: null, prompt: `LIMIT\nMODIFY:${target}`, resume: false, readonly: false, max_turns: null, timeout_ms: null })
    renameSync(file, bak); mkdirSync(file); writeFileSync(path.join(file, 'x'), 'x') // every write of the journal now fails (a rename onto a directory), on every platform and account
    await assert.rejects(hs.session_execution.run_unit(unitArgs('q3a'), X())); assert.equal(existsSync(target), false, 'the unit never ran')
    assert.equal(stateOf(h.custody, 't1'), 'preserved', 'memory is still what is durable'); assert.equal(diskState(bak, 't1'), 'preserved'); assert.equal(h.state().active, null)
    rmSync(file, { recursive: true, force: true }); renameSync(bak, file)
    assert.equal((await hs.session_execution.run_unit(unitArgs('q3b'), X())).body.unit_status, 'unit_limit'); assert.equal(existsSync(target), true)
    assert.equal(diskState(file, 't1'), 'dirty', 'the retried mark was written (never skipped as already so) before the unit ran')
    renameSync(file, bak); mkdirSync(file); writeFileSync(path.join(file, 'x'), 'x') // the journal fails again: now the stop itself cannot write the end of the instance
    // 5h B-1 (B1): the failed journal write never keeps the VM alive — it is stopped all the same, the write error is what the caller gets, and the stop is NOT recorded as proven (the journal still holds the instance as live)
    // the error is the one of the journal write itself: the same file refuses custody.endInstance the same way (the probe leaves the journal instance in memory as it was)
    const norm = (e) => `${e?.code}|${e?.syscall}|${String(e?.message).replace(/\.[\w.-]+\.tmp/g, '.TMP')}`; const inst = h.custody.instanceId; let probe = null; try { h.custody.endInstance({ reason: 'STOPPED' }) } catch (e) { probe = e }
    assert.ok(probe, 'fixture: the broken journal cannot be written'); assert.equal(h.custody.instanceId, inst, 'a failed write leaves the journal instance in memory'); assert.notEqual(inst, null, 'fixture: an instance is live'); assert.equal(stateOf(h.custody, 't1'), 'dirty', 'and the state of the worktree')
    await assert.rejects(hs.worker_lifecycle.stop_worker({}, X()), (e) => norm(e) === norm(probe)); assert.equal(h.state().instance, null, 'a stop that threw leaves no admitted instance: nothing runs on what it was ending')
    assert.equal(await f.backend.vm.record(), null, 'the VM was stopped although the journal could not be written'); assert.equal(diskState(bak, 't1'), 'dirty', 'the journal still holds the work as it was')
    const target2 = path.join(f.worktree('t1'), 'apps', 'mobile', 'u2.txt'); assert.equal(existsSync(target2), false, 'fixture: a file no unit has written yet')
    await assert.rejects(hs.session_execution.run_unit({ ...unitArgs('q3c'), prompt: `LIMIT\nMODIFY:${target2}` }, X())); assert.equal(existsSync(target2), false, 'a failed stop leaves no admitted instance: no unit runs on what the custody has ended'); assert.equal(diskState(bak, 't1'), 'dirty')
    assert.equal((await hs.worker_lifecycle.reprovision_overlay({ task_id: 't1', golden_sha256: f.goldenSha }, X())).body.code, 'WORKER.STOP_NOT_PROVEN')
    rmSync(file, { recursive: true, force: true }); renameSync(bak, file)
    f.backend.vm.crash(); const c2 = new WorkerCustody(file)
    assert.deepEqual(c2.inventory().prior?.unpreserved, ['t1'], 'after a restart the work is unpreserved'); assert.equal(c2.bootAllowed().ok, false)
  } finally { f.close() }
})

test('Q3 opposite (5h B-1): with a journal that CAN be written the stop is proven and the overlay is judged by the custody gate alone — refused over unpreserved work, allowed over preserved work', async () => {
  let w = await handlerWorld(); try {
    assert.equal((await w.hs.worker_lifecycle.stop_worker({}, X())).body.verified, true)
    assert.equal((await w.hs.worker_lifecycle.reprovision_overlay({ task_id: 't1', golden_sha256: w.f.goldenSha }, X())).body.code, 'WORKER.PRIOR_WORK_UNPRESERVED', 'the stop is proven; the work t1 left is not preserved')
  } finally { w.f.close() }
  w = await handlerWorld(); try {
    assert.equal((await w.confirm()).preserved, true); assert.equal((await w.hs.worker_lifecycle.stop_worker({}, X())).body.verified, true)
    assert.equal((await w.hs.worker_lifecycle.reprovision_overlay({ task_id: 't1', golden_sha256: w.f.goldenSha }, X())).body.ok, true)
  } finally { w.f.close() }
})

// ---- Q4: the acceptance namespace is reserved at the one production admission boundary (Ledger.submitTask)
test('Q4 acceptance namespace reserved: production task submission refuses an acceptance-shaped id; ordinary and generated ids are unaffected', () => {
  assert.ok(ACCEPTANCE_TASK.source.startsWith('^dh3-acceptance-'), 'every id the worker treats as disposable acceptance work lies in the prefix the ledger reserves')
  const h = createHarness({ root: tmp('v3t-q4-') }); try {
    for (const id of ['dh3-acceptance-0123abcd', 'dh3-acceptance-0123456789abcdef0123456789abcdef', 'dh3-acceptance-not-hex']) {
      if (id !== 'dh3-acceptance-not-hex') assert.equal(isAcceptanceTask(id), true, `${id} is disposable to the worker`)
      assert.throws(() => h.submit({ task_id: id, requirements: { text: `acceptance-shaped ${id}` } }), /TASK\.ID_RESERVED_FOR_ACCEPTANCE/)
    }
    assert.equal(h.submit({ task_id: 'task-prod-q4', requirements: { text: 'ordinary id' } }), 'task-prod-q4')
    assert.match(h.submit({ requirements: { text: 'generated id' } }), /^task-[0-9a-f]{20}$/)
  } finally { h.close() }
})

// ---- Q5: a test unit whose end the host cannot prove keeps the tests active: nothing later runs
test('Q5 unproven test-unit termination: no later unit of the run starts; the tests stay ACTIVE (no session, no other test) until a host-proven stop', async () => {
  const plan = { units: { u1: { argv: [process.execPath, '--version'], cwd: '.', timeout_ms: 60_000 }, u2: { argv: [process.execPath, '--version'], cwd: '.', timeout_ms: 60_000 } } }
  const w = await handlerWorld(plan); const { f, h, hs } = w; try {
    const started = []; const run = f.backend.runInJob
    f.backend.runInJob = async (o) => { started.push(o.jobId); const r = await run(o); return started.length === 1 ? { ...r, job: { alive: () => true, waitEmpty: async () => ({ verified: false }), terminate: async () => ({ verified: false }) } } : r }
    const r = (await hs.worker_tests.run_tests({ task_id: 't1' }, X())).body
    assert.equal(started.length, 1, 'the second unit never started'); assert.equal(r.passed, false); assert.match(r.summary, /TESTS\.TERMINATION_UNVERIFIED/)
    assert.equal(h.state().tests_active, true)
    await assert.rejects(hs.worker_tests.run_tests({ task_id: 't1' }, X()), /SUPERVISOR\.TESTS_ACTIVE/); await assert.rejects(hs.worker_tests.run_test_unit({ task_id: 't1', unit: 'u2' }, X()), /SUPERVISOR\.TESTS_ACTIVE/)
    await assert.rejects(hs.session_execution.run_unit({ task_id: 't1', execution_id: 'q5-unit', stage: 'implementing', model: 'claude-test', effort: null, prompt: 'x', resume: false, readonly: false, max_turns: null, timeout_ms: null }, X()), /SUPERVISOR\.TESTS_ACTIVE/)
    assert.equal((await hs.worker_tests.verify_tests_stopped({}, X())).body.verified, false); assert.equal(started.length, 1)
    assert.equal((await hs.worker_lifecycle.stop_worker({}, X())).body.verified, true); assert.equal(h.state().tests_active, false, 'released only by the host-proven stop')
  } finally { f.close() }
})
