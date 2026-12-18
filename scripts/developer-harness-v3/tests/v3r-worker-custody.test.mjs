// Gamma Session 8 (independent review R1/C1, R2/C2, C3, the 2 MiB bound, T1, T2, T3, T5) — WORKER-WIDE work preservation and the worker custody journal, in the LIVE-MODE control path
// (tests/support/live-recovery-world.mjs: the live engine, the REAL supervisor handlers behind the REAL account service) over the disposable worker whose BOOT now wipes every worktree exactly as the real
// guest's root sanitizer does (tests/support/inert-worker.mjs `bootWipes`). Several tasks share ONE overlay. Hermetic; NOT live acceptance (C-19 still owns the real VM, helper and host behaviour).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { randomFillSync } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { runSessionStage } from '../orchestrator/session-runner.mjs'
import { reportIncident, superviseIncident } from '../orchestrator/recovery-supervisor.mjs'
import { workerHold } from '../orchestrator/worker-custody.mjs'
import { isAcceptanceTask } from '../transports/acceptance-scope.mjs'
import { createSupervisorHandlers } from '../transports/supervisor/supervisor-handlers.mjs'
import { WorkerCustody } from '../transports/supervisor/worker-custody.mjs'
import { JobChannel, WORKER_SCRIPTS, guestCommand, serializedJob, sessionCommand, testCommand } from '../transports/supervisor/vm-backend.mjs'
import { inertWorker } from './support/inert-worker.mjs'
import { SPEC, TEST_PLAN, implementingTask, liveWorld, supported } from './support/live-recovery-world.mjs'

const write = (wt, rel, text) => { mkdirSync(path.dirname(path.join(wt, rel)), { recursive: true }); writeFileSync(path.join(wt, rel), text) }
const kinds = (h, id) => h.ledger.recoveryHistory(id).map((r) => r.kind)
const SECRET = 'API_KEY=abcdefghijklmnopqrstuvwxyz0123456789'
/** a real unit for `id`, then an unpublished commit and uncommitted work (the session's stop proven, the slot released); `history` adds extra commits first */
async function work(W, C, id, tag, history = null) {
  const { h, f } = W; const e = C.engine
  const acq = h.ledger.acquireLease({ taskId: id, role: 'implementer', stage: 'implementing', model: 'sonnet', effort: 'medium', ttlMs: 35 * 60_000 }); assert.ok(acq.ok, acq.code)
  const task = h.ledger.getTask(id); assert.equal((await e.adapters.worker.ensure(task)).ok, true); assert.equal((await e.adapters.git.prepareWorktree(task, {})).ok, true)
  h.ledger.markExecutionRunning(acq.lease.execution_id)
  assert.equal((await e.adapters.session.runUnit({ task, lease: acq.lease, route: SPEC.route, prompt: 'work LIMIT', resume: false, readonly: false, limits: { maxTurns: 20, timeoutMs: 60_000 }, stage: 'implementing' })).status, 'unit_limit')
  const wt = f.worktree(id); history?.(wt)
  write(wt, `apps/mobile/committed-${tag}.txt`, `committed ${tag}\n`); f.git(wt, ['add', '-A']); f.git(wt, ['commit', '-q', '-m', `commit ${tag}`])
  write(wt, 'apps/mobile/feature.txt', `uncommitted ${tag}\n`)
  assert.equal((await e.adapters.worker.terminateSession(acq.lease, { undispatched: false })).verified, true); assert.ok(h.ledger.closeLease(acq.lease, { terminationVerified: true, endReason: 'completed' }).ok)
  return { wt, head: f.git(wt, ['rev-parse', 'HEAD']).stdout.toString().trim(), tag }
}
/** task A's worker incident handled by the REAL recovery supervisor (only A's step: no other task is scheduled meanwhile) */
async function replaceFor(W, C, id) { reportIncident(W.h.ledger, id, { kind: 'worker_contaminated', code: 'WORKER.ATTESTATION_MISMATCH', stage: 'implementing' }); return superviseIncident(C.engine, id) }
const commitsInStore = (h) => { try { return readdirSync(h.dirs.snapshots).filter((n) => n.startsWith('commits-')).length } catch { return 0 } }

test('Worker custody, shared overlay (R1/C1): a replacement for task A preserves EVERY hosted task first — B\'s unpublished commit and uncommitted work too — confirmed by the worker; the boot wipes the guest; B resumes with its work', { skip: !supported }, async () => {
  const W = await liveWorld(); try {
    const { h, f } = W; const C = await W.controller(); const A = implementingTask(h, W.main, 'task A'); const B = implementingTask(h, W.main, 'task B')
    await work(W, C, A, 'a'); const b = await work(W, C, B, 'b')
    const r = await replaceFor(W, C, A); assert.equal(r.action, 'worker_replaced', kinds(h, A).join())
    const cpB = h.ledger.latestCheckpoint(B); assert.match(cpB.reason, /^WORKER_PRESERVATION:WORKER_REPLACEMENT:worker_contaminated$/, 'B, which raised nothing, was preserved'); assert.equal(cpB.verified, 1)
    assert.equal(cpB.payload.worker_head_sha, b.head); assert.equal(cpB.payload.commits?.head_sha, b.head, 'B\'s unpublished commit is bound into its checkpoint')
    assert.ok(W.handlers.custody.inventory().prior === null || W.handlers.custody.inventory().prior.unpreserved.length === 0, 'the ended instance left nothing unpreserved')
    const out = await runSessionStage(C.engine, B, { ...SPEC, instruction: 'resume WORK:{"done":true}' }); assert.equal(out.status, 'done', JSON.stringify(out).slice(0, 300))
    assert.equal(f.git(b.wt, ['rev-parse', 'HEAD']).stdout.toString().trim(), b.head, 'B\'s unpublished head is back'); assert.equal(readFileSync(path.join(b.wt, 'apps/mobile/feature.txt'), 'utf8'), 'uncommitted b\n')
    assert.ok(!kinds(h, B).includes('checkpoint_unusable'), 'never mislabelled superseded')
  } finally { await W.close() }
})

test('Worker custody fails closed (R2/C2): a refused worker head or an unknown worktree state is never "no commits": nothing is replaced, the worker is held intact, the work stays', { skip: !supported }, async () => {
  for (const op of ['worker_head', 'worktree_state']) {
    const W = await liveWorld(); try {
      const { h } = W; const C = await W.controller(); const A = implementingTask(h, W.main, 'task A'); const B = implementingTask(h, W.main, 'task B')
      await work(W, C, A, 'a'); const b = await work(W, C, B, 'b')
      W.served.wrap = (hs) => ({ ...hs, worker_git: { ...hs.worker_git, [op]: async (a, c) => (a.task_id === B ? Promise.reject(Object.assign(new Error('X'), { code: 'TEST.REFUSED', certain: true })) : hs.worker_git[op](a, c)) } })
      const r = await replaceFor(W, C, A); assert.equal(r.action, 'quarantined_intact', `${op}: ${kinds(h, A).join()}`)
      assert.ok(!W.calls.includes('worker_lifecycle.reprovision_overlay') && !W.calls.includes('worker_lifecycle.stop_worker'), `${op}: nothing stopped or reprovisioned`)
      assert.ok(existsSync(path.join(b.wt, 'apps/mobile/feature.txt')) && W.f.git(b.wt, ['rev-parse', 'HEAD']).stdout.toString().trim() === b.head, `${op}: B's work is intact`)
      assert.ok(workerHold(h.ledger)?.tasks?.some((x) => x.task_id === B), `${op}: a durable worker hold names B`); assert.ok(kinds(h, B).includes('worker_held_work_unpreserved'))
    } finally { await W.close() }
  }
})

test('Worker custody, committed history (C3): a credential in an intermediate (later deleted) commit, an out-of-scope or renamed-out path is refused INSIDE the worker — nothing leaves it, nothing is rewritten, the worker is held', { skip: !supported }, async () => {
  const cases = {
    deleted_secret: (f) => (wt) => { write(wt, 'apps/mobile/cfg.txt', `${SECRET}\n`); f.git(wt, ['add', '-A']); f.git(wt, ['commit', '-q', '-m', 'oops']); f.git(wt, ['rm', '-q', 'apps/mobile/cfg.txt']); f.git(wt, ['commit', '-q', '-m', 'remove']) },
    out_of_scope: (f) => (wt) => { write(wt, 'docs/outside.md', 'outside\n'); f.git(wt, ['add', '-A']); f.git(wt, ['commit', '-q', '-m', 'outside']) },
    renamed_out: (f) => (wt) => { write(wt, 'apps/mobile/x.txt', 'x\n'); f.git(wt, ['add', '-A']); f.git(wt, ['commit', '-q', '-m', 'x']); mkdirSync(path.join(wt, 'docs'), { recursive: true }); f.git(wt, ['mv', 'apps/mobile/x.txt', 'docs/x.txt']); f.git(wt, ['commit', '-q', '-m', 'mv']) },
    credential_name: (f) => (wt) => { write(wt, 'apps/mobile/.env', 'A=1\n'); f.git(wt, ['add', '-f', '-A']); f.git(wt, ['commit', '-q', '-m', 'env']) },
  }
  for (const [name, hist] of Object.entries(cases)) {
    const W = await liveWorld(); try {
      const { h, f } = W; const C = await W.controller(); const A = implementingTask(h, W.main, 'task A'); const B = implementingTask(h, W.main, 'task B')
      await work(W, C, A, 'a'); const b = await work(W, C, B, 'b', hist(f)); const before = commitsInStore(h)
      const r = await replaceFor(W, C, A); assert.equal(r.action, 'quarantined_intact', `${name}: ${kinds(h, A).join()}`)
      const codes = JSON.stringify(h.ledger.recoveryHistory(B)); assert.match(codes, /COMMITS\.HISTORY_UNSAFE/, `${name}: the refusal names its class: ${codes.slice(0, 700)}`)
      assert.ok(!JSON.stringify([...h.ledger.recoveryHistory(A), ...h.ledger.recoveryHistory(B), h.ledger.meta('worker_hold')]).includes('abcdefghijklmnopqrstuvwxyz0123456789'), `${name}: no credential material in any record`)
      assert.ok(commitsInStore(h) <= before + 1, `${name}: B's unsafe history never entered the controller store`) // A's own safe bundle may have been stored first
      assert.equal(f.git(b.wt, ['rev-parse', 'HEAD']).stdout.toString().trim(), b.head, `${name}: the history is not rewritten; the worker is kept intact`)
    } finally { await W.close() }
  }
})

test('Worker custody, 2 MiB bound: an over-bound history is refused on its guest-side SIZE (never read), the worker is held, and later replacement, reprovision and boot by anything else are refused', { skip: !supported }, async () => {
  const W = await liveWorld(); try {
    const { h, f } = W; const C = await W.controller(); const A = implementingTask(h, W.main, 'task A'); const B = implementingTask(h, W.main, 'task B')
    await work(W, C, A, 'a'); const big = Buffer.alloc(3 * 1024 * 1024); randomFillSync(big)
    const b = await work(W, C, B, 'b', (wt) => { mkdirSync(path.join(wt, 'apps/mobile'), { recursive: true }); writeFileSync(path.join(wt, 'apps/mobile/big.bin'), big); f.git(wt, ['add', '-A']); f.git(wt, ['commit', '-q', '-m', 'big']) })
    const r = await replaceFor(W, C, A); assert.equal(r.action, 'quarantined_intact'); assert.match(JSON.stringify(h.ledger.recoveryHistory(B)), /COMMITS\.TOO_LARGE/)
    assert.ok(f.reads.bundleMax <= 2 * 1024 * 1024, 'no over-bound bundle byte was read into the supervisor')
    // another task's replacement later: refused the same way (the work is still unpreserved)
    h.clock.advance(3 * 3600_000); const r2 = await replaceFor(W, C, A); assert.notEqual(r2.action, 'worker_replaced', 'another replacement never runs over the held work')
    // a stop anyway (isolation) keeps the disk: no boot and no reprovision afterwards
    const hs = W.handlers.worker_supervisor; const x = { signal: new AbortController().signal, generation: Number.MAX_SAFE_INTEGER }
    assert.equal((await hs.worker_lifecycle.stop_worker({}, x)).body.verified, true)
    const body = (p) => p.then((r) => r.body, (e) => ({ thrown: e?.code ?? 'ERROR' })) // a refusal by a deeper defence is an assertion here, never an incidental error
    assert.equal((await body(hs.worker_lifecycle.reprovision_overlay({ task_id: A, golden_sha256: f.goldenSha }, x))).code, 'WORKER.PRIOR_WORK_UNPRESERVED', 'no reprovision over the held work')
    assert.equal((await body(hs.worker_lifecycle.ensure_worker({ task_id: A }, x))).code, 'WORKER.PRIOR_WORK_UNPRESERVED', 'no boot over it')
    assert.equal(statSync(path.join(b.wt, 'apps/mobile/big.bin')).size, big.length, 'the retained disk still holds the over-bound work')
    assert.equal(W.handlers.custody.inventory().prior?.unpreserved?.includes(B), true, 'the ended instance names B unpreserved')
  } finally { await W.close() }
})

test('Worker custody across restarts: a supervisor restart (the VM dies with it) refuses the boot; the truth is recorded (last recoverable checkpoint, never "recovered"); a controller restart keeps the hold; only the owner releases', { skip: !supported }, async () => {
  const W = await liveWorld(); try {
    const { h } = W; const C = await W.controller(); const B = implementingTask(h, W.main, 'task B'); const b = await work(W, C, B, 'b')
    W.restartSupervisor() // unexpected: no stop, no preservation
    const out = await runSessionStage(C.engine, B, SPEC); assert.equal(out.status, 'incident'); assert.equal(out.code, 'WORKER.PRIOR_WORK_UNPRESERVED')
    reportIncident(h.ledger, B, { kind: out.incident, code: out.code, stage: 'implementing' }); const s = await superviseIncident(C.engine, B); assert.equal(s.action, 'blocked_worker_held')
    const rec = h.ledger.recoveryHistory(B).find((r) => r.kind === 'work_not_durably_captured'); assert.ok(rec, kinds(h, B).join()); assert.equal(rec.detail.recovered, false)
    assert.equal(h.ledger.getTask(B).state, 'blocked'); assert.ok(workerHold(h.ledger), 'the controller-side hold is durable in the ledger')
    const C2 = await W.controller(); assert.equal((await C2.adapters.worker.ensure(h.ledger.getTask(B))).code, 'WORKER.PRIOR_WORK_UNPRESERVED', 'a restarted controller is refused the same way (the worker\'s own journal)')
    W.restartSupervisor(); assert.equal((await C2.adapters.worker.ensure(h.ledger.getTask(B))).code, 'WORKER.PRIOR_WORK_UNPRESERVED', 'and so is a second supervisor restart')
    assert.ok(existsSync(path.join(b.wt, 'apps/mobile/feature.txt')), 'the un-booted disk keeps the work for the owner')
    const inv = W.handlers.custody.inventory(); W.handlers.custody.ownerRelease({ instance_id: inv.prior.instance_id, tasks: inv.prior.unpreserved, note: 'test: owner extracted the work offline' })
    assert.equal((await C2.adapters.worker.ensure(h.ledger.getTask(B))).ok, true, 'the owner release allows the boot'); assert.equal(existsSync(b.wt), false, 'which wipes the guest, as the real one does')
  } finally { await W.close() }
})

test('Worker custody journal: durable, initialized only by the owner, refused when missing or corrupt; an instance live at load ended uncleanly; the release needs the exact instance, tasks and a note', () => {
  const d = mkdtempSync(path.join(os.tmpdir(), 'v3r-cust-')); const file = path.join(d, 'c.json')
  assert.throws(() => new WorkerCustody(file), /CUSTODY\.NOT_INITIALIZED/); WorkerCustody.initialize(file); assert.throws(() => WorkerCustody.initialize(file), /ALREADY_INITIALIZED/)
  const c = new WorkerCustody(file); c.booted('inst-1'); c.register('task-1'); c.register('dh3-acceptance-0a0b0c0d'); c.preserved('task-1', { fingerprint: 'a'.repeat(64), checkpoint_digest: null, epoch: c.epoch }); c.dirtyAll()
  const c2 = new WorkerCustody(file); assert.deepEqual(c2.inventory().prior.unpreserved, ['task-1'], 'a restart ends the instance uncleanly; acceptance work is disposable'); assert.equal(c2.bootAllowed().ok, false)
  assert.throws(() => c2.booted('inst-2'), /PRIOR_WORK_UNPRESERVED/); assert.throws(() => c2.ownerRelease({ instance_id: 'inst-x', tasks: ['task-1'], note: 'long enough note' }), /INSTANCE_MISMATCH/)
  assert.throws(() => c2.ownerRelease({ instance_id: 'inst-1', tasks: ['task-1'], note: '' }), /NOTE_REQUIRED/); c2.ownerRelease({ instance_id: 'inst-1', tasks: ['task-1'], note: 'owner extracted it' }); assert.equal(c2.bootAllowed().ok, true)
  writeFileSync(file, '{"schema":"x"}'); assert.throws(() => new WorkerCustody(file), /CUSTODY\.CORRUPT/)
})

test('T1 acceptance window: idle or suspended production worktrees exclude acceptance writes; the window is exclusive for the whole operation (controller operations are refused while it is open, and it cannot open beside one)', async () => {
  const f = inertWorker(); try {
    const h = createSupervisorHandlers({ authority: f.authority, backend: f.backend, testPlan: TEST_PLAN, custody: f.custody() }); const x = { signal: new AbortController().signal, generation: 1 }
    await h.worker_supervisor.worker_lifecycle.ensure_worker({ task_id: 'task-prod-1' }, x); await h.worker_supervisor.worker_git.prepare_worktree({ task_id: 'task-prod-1', snapshot_ref: null, readonly: false }, x)
    assert.equal(h.hostsOnly(isAcceptanceTask), false, 'an IDLE production worktree (no session) is production work'); assert.equal(h.acceptanceWindow(isAcceptanceTask), null)
    const g = createSupervisorHandlers({ authority: f.authority, backend: f.backend, testPlan: TEST_PLAN, custody: new WorkerCustody(path.join(f.dir, 'custody', 'worker-custody.json')) })
    void g // a second process view over the same journal sees the same production worktree after a restart (the journal, not memory)
    const f2 = inertWorker(); try {
      const k = createSupervisorHandlers({ authority: f2.authority, backend: f2.backend, testPlan: TEST_PLAN, custody: f2.custody() })
      const release = k.acceptanceWindow(isAcceptanceTask); assert.equal(typeof release, 'function', 'an acceptance-only worker opens the window')
      await assert.rejects(k.worker_supervisor.worker_lifecycle.worker_liveness({}, x), /SUPERVISOR\.ACCEPTANCE_WINDOW_ACTIVE/, 'every controller operation is refused while it is open')
      assert.equal(k.acceptanceWindow(isAcceptanceTask), null, 'one window at a time'); release()
      await assert.rejects(k.worker_supervisor.worker_lifecycle.cleanup_guest({}, { ...x, acceptance: { grant_id: 'g', gate: 'G' } }), /ACCEPTANCE\.WINDOW_NOT_HELD/, 'an acceptance write outside the window is refused')
      const slow = f2.backend.vm.record; f2.backend.vm.record = async () => { await new Promise((r) => setTimeout(r, 200)); return slow() }
      const inflight = k.worker_supervisor.worker_lifecycle.ensure_worker({ task_id: 'task-prod-2' }, x); await new Promise((r) => setTimeout(r, 50))
      assert.equal(k.acceptanceWindow(isAcceptanceTask), null, 'never beside a controller operation in flight'); await inflight; f2.backend.vm.record = slow
    } finally { f2.close() }
  } finally { f.close() }
})

test('T2 termination: a unit whose job end the host cannot prove never completes; the slot and the job stay held (no other unit or test) until terminate_session proves it', async () => {
  const f = inertWorker(); try {
    const h = createSupervisorHandlers({ authority: f.authority, backend: f.backend, testPlan: TEST_PLAN, custody: f.custody() }); const x = { signal: new AbortController().signal, generation: 1 }
    const unit = (id) => ({ task_id: 't1', execution_id: id, stage: 'implementing', model: 'claude-test', effort: null, prompt: 'do it', resume: false, readonly: false, max_turns: null, timeout_ms: null })
    await h.worker_supervisor.worker_lifecycle.ensure_worker({ task_id: 't1' }, x); await h.worker_supervisor.worker_git.prepare_worktree({ task_id: 't1', snapshot_ref: null, readonly: false }, x)
    f.knobs.waitEmptyFails = true; f.knobs.terminateFails = true
    const u = (await h.worker_supervisor.session_execution.run_unit(unit('x1'), x)).body; assert.equal(u.unit_status, 'failed'); assert.equal(u.code, 'SESSION.TERMINATION_UNVERIFIED')
    await assert.rejects(h.worker_supervisor.session_execution.run_unit(unit('x2'), x), /SUPERVISOR\.SESSION_ACTIVE/, 'the unproven job keeps the slot')
    await assert.rejects(h.worker_supervisor.worker_tests.run_tests({ task_id: 't1' }, x), /SUPERVISOR\.SESSION_ACTIVE/, 'and excludes tests')
    f.knobs.waitEmptyFails = false; f.knobs.terminateFails = false
    assert.equal((await h.worker_supervisor.worker_lifecycle.terminate_session({ execution_id: 'x1' }, x)).body.verified, true)
    assert.equal((await h.worker_supervisor.session_execution.run_unit(unit('x3'), x)).body.unit_status, 'work_complete', 'released only by the proven end')
  } finally { f.close() }
})

test('T2/T3 job channel: a guest-written exit line is a claim — the channel closes only on the host\'s proof; output is read incrementally and capped (the job is ended by the host)', async () => {
  const d = mkdtempSync(path.join(os.tmpdir(), 'v3r-job-')); const file = path.join(d, 'out'); writeFileSync(file, '')
  let empty = false; let waits = 0; let terminated = false
  const raw = { alive: () => !terminated && !empty, waitEmpty: async () => { waits += 1; return empty ? { verified: true, proof: { p: 1 } } : { verified: false, code: 'NOT_EMPTY' } }, terminate: async () => { terminated = true; return { verified: true, proof: { t: 1 } } } }
  const ch = new JobChannel(serializedJob(raw), file, { pollMs: 20 }); let closed = null; ch.once('close', (c, why) => { closed = [c, why] })
  writeFileSync(file, 'line 1\n{"type":"dh3_exit","code":0}\n'); await new Promise((r) => setTimeout(r, 300))
  assert.equal(closed, null, 'a forged completion line while the job runs closes nothing'); assert.ok(waits >= 1, 'the claim was checked by the host')
  writeFileSync(file, 'line 1\n{"type":"dh3_exit","code":0}\nlate output\n{"type":"dh3_exit","code":3}\n'); empty = true; await new Promise((r) => setTimeout(r, 2500))
  assert.deepEqual(closed, [3, null], 'closed on the proof, with the LAST exit line (the delayed output was read first)')
  const file2 = path.join(d, 'out2'); writeFileSync(file2, ''); terminated = false; empty = false
  const ch2 = new JobChannel(serializedJob(raw), file2, { pollMs: 20, maxBytes: 1024 }); let c2 = null; ch2.once('close', (c, why) => { c2 = [c, why] })
  writeFileSync(file2, 'x'.repeat(4096)); await new Promise((r) => setTimeout(r, 300))
  assert.deepEqual(c2, [null, 'OUTPUT_LIMIT'], 'over the cap: ended by the host'); assert.equal(terminated, true); assert.equal(existsSync(file2), false, 'the capped file is removed')
})

test('T5 guest commands: cd, the prompt redirect and its removal run INSIDE the worker\'s own shell (positional operands, POSIX-quoted); ctl only runs sudo -u worker', () => {
  const cmds = [guestCommand({ cwd: "/home/worker/tasks/a b'c", argv: ['/usr/bin/git', 'status'] }), sessionCommand({ env: { PATH: '/usr/bin' }, prompt: '/home/worker/.dh3/prompts/p.txt', argv: ['/opt/claude', '-p'], timeoutS: 60 }), testCommand({ env: { PATH: '/usr/bin' }, cwd: '/home/worker/tasks/x/tests', argv: ['/usr/bin/node', '--test'], timeoutS: 60 })]
  for (const c of cmds) {
    assert.ok(c.startsWith('sudo -n -u worker -H /usr/bin/env -i '), c.slice(0, 60)); const pre = c.slice(0, c.indexOf(' /bin/sh -c '))
    assert.ok(!/(^|[;&|]\s*)cd\s/.test(pre) && !pre.includes('<'), 'nothing before the worker shell changes directory or redirects')
  }
  const sh = spawnSync('sh', ['-c', 'echo ok'], { encoding: 'utf8' })
  if (sh.status === 0) { // the real script semantics where a POSIX sh exists (Linux CI; Git Bash on Windows): directories created, cwd with quotes and spaces, argv passed verbatim, exit status kept
    const root = mkdtempSync(path.join(os.tmpdir(), 'v3r-sh-')).replace(/\\/g, '/'); const cwd = `${root}/t a'b`; mkdirSync(cwd)
    const r = spawnSync('sh', ['-c', WORKER_SCRIPTS.inDir, 'dh3', `${root}/tasks`, `${root}/scratch`, cwd, 'sh', '-c', 'pwd; exit 7'], { encoding: 'utf8' })
    assert.equal(r.status, 7); assert.ok(r.stdout.trim().endsWith("t a'b"), r.stdout); assert.ok(existsSync(`${root}/tasks`) && existsSync(`${root}/scratch`))
    const p = `${root}/prompt.txt`; writeFileSync(p, 'hello\n'); const s = spawnSync('sh', ['-c', WORKER_SCRIPTS.session, 'dh3', p, 'cat'], { encoding: 'utf8' })
    assert.equal(s.stdout, 'hello\n'); assert.equal(existsSync(p), false, 'the worker removes its own prompt')
  }
})
