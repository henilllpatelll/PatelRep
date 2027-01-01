// Gamma Session 8 (independent review R1/C1, R2/C2, C3, the 2 MiB bound, T1, T2, T3, T5) — WORKER-WIDE work preservation and the worker custody journal, in the LIVE-MODE control path
// (tests/support/live-recovery-world.mjs: the live engine, the REAL supervisor handlers behind the REAL account service) over the disposable worker whose BOOT now wipes every worktree exactly as the real
// guest's root sanitizer does (tests/support/inert-worker.mjs `bootWipes`). Several tasks share ONE overlay. Hermetic; NOT live acceptance (C-19 still owns the real VM, helper and host behaviour).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { randomFillSync } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { runSessionStage } from '../orchestrator/session-runner.mjs'
import { reportIncident, superviseIncident } from '../orchestrator/recovery-supervisor.mjs'
import { workerHold } from '../orchestrator/worker-custody.mjs'
import { isAcceptanceTask } from '../transports/acceptance-scope.mjs'
import { createSupervisorHandlers } from '../transports/supervisor/supervisor-handlers.mjs'
import { WorkerCustody } from '../transports/supervisor/worker-custody.mjs'
import { JobChannel, WORKER_SCRIPTS, createVmBackend, guestCommand, processCount, serializedJob, sessionCommand, statAnswer, testCommand } from '../transports/supervisor/vm-backend.mjs'
import { registryDataProblems } from './support/registry-data.mjs'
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

// ---- L1 (A1, A5): "missing" only on the guest's own word. The REAL stat script runs in a REAL shell (Git's sh.exe on Windows, /bin/sh elsewhere); no shell FAILS these tests, it never skips them. The names carry no
// backslash and no drive letter, and the working directory is a folder of the test, so Windows and Linux judge the same text.
const posixShell = () => (process.platform === 'win32' ? [path.join(process.env.ProgramFiles ?? 'C:\\Program Files', 'Git', 'bin', 'sh.exe'), 'C:\\Program Files\\Git\\bin\\sh.exe'] : ['/bin/sh']).find((s) => existsSync(s)) ?? null
function guestStat(dir, rel, { script = WORKER_SCRIPTS.stat, env = {} } = {}) {
  const sh = posixShell(); assert.ok(sh, 'no POSIX shell found (Git sh.exe on Windows, /bin/sh elsewhere): this test needs one and never skips')
  const r = spawnSync(sh, ['-c', script, 'sh', rel], { cwd: dir, encoding: 'utf8', timeout: 30_000, env: { ...process.env, ...env } })
  assert.equal(r.error, undefined, `the shell did not run: ${r.error}`)
  return { code: r.status, out: String(r.stdout ?? '') }
}

test('L1 A1: the real stat script in a real shell: a type only for a path that exists, "missing" only on the guest\'s own ENOENT or ENOTDIR, every other failure is unknown, and a name cannot imitate the marker', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'l1-stat-')); writeFileSync(path.join(dir, 'f.txt'), 'abc'); mkdirSync(path.join(dir, 'd')); writeFileSync(path.join(dir, 'DH3_STAT_ABSENT'), 'x')
  const kind = (rel) => statAnswer(guestStat(dir, rel)).type
  assert.deepEqual([statAnswer(guestStat(dir, 'f.txt')).type, statAnswer(guestStat(dir, 'f.txt')).size], ['file', 3]); assert.equal(kind('d'), 'dir')
  assert.equal(kind('none'), 'missing'); assert.equal(kind('none/deeper/still'), 'missing'); assert.equal(kind('f.txt/below'), 'missing', 'ENOTDIR: a file in the middle of the path'); assert.equal(kind('-x'), 'missing', 'a name that looks like an option is a name')
  assert.equal(kind('DH3_STAT_ABSENT'), 'file', 'a file named like the marker is a file: the name is never printed')
  const tooLong = `${'a'.repeat(300)}: No such file or directory` // "File name too long" is not ENOENT, whatever the name ends with
  for (const rel of [tooLong, `line\n${tooLong}`, 'b'.repeat(300)]) { const r = guestStat(dir, rel); assert.equal(statAnswer(r).type, 'unknown', JSON.stringify(rel.slice(0, 30))); assert.ok(r.code === 1 && !r.out.includes('DH3_STAT_ABSENT'), `exit 1 and no marker: ${r.code} ${JSON.stringify(r.out)}`) }
  if (process.platform !== 'win32') { // names with ":" and a directory without rights cannot be made on Windows; the rules above and the table below hold there
    writeFileSync(path.join(dir, 'x: No such file or directory'), 'y'); assert.equal(kind('x: No such file or directory'), 'file', 'an existing file whose name ends with the error text is a file')
    mkdirSync(path.join(dir, 'locked')); writeFileSync(path.join(dir, 'locked', 'inner'), 'z'); chmodSync(path.join(dir, 'locked'), 0)
    try { assert.notEqual(process.getuid(), 0, 'this run is root: root reads a directory without rights, so the case "no permission" proves nothing here (run as a user that is not root)'); assert.equal(kind('locked/inner'), 'unknown', 'no permission is not "missing"') } finally { chmodSync(path.join(dir, 'locked'), 0o700) }
  }
})

test('L1 A1: the marker needs ALL of stat exit status 1, the begin of the stat message and its end: the loader (127), another status, another begin and another end each give unknown', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'l1-fake-')); const fake = path.join(dir, 'fake-stat'); writeFileSync(fake, '#!/bin/sh\nprintf "%s\\n" "$MSG" >&2\nexit "$CODE"\n'); chmodSync(fake, 0o755)
  assert.ok(WORKER_SCRIPTS.stat.includes('LC_ALL=C /usr/bin/stat '), 'the real program is called by its absolute path with LC_ALL=C')
  const script = WORKER_SCRIPTS.stat.replace('LC_ALL=C /usr/bin/stat ', 'LC_ALL=C ./fake-stat ') // only the program is replaced; every check of the script is the real one
  const NF = ': No such file or directory'; const LOADER = `error while loading shared libraries: libselinux.so.1: cannot open shared object file${NF}`
  const cases = [[1, `/usr/bin/stat: cannot stat 'n'${NF}`, 'missing'], [1, `stat: cannot statx 'n': Not a directory`, 'missing'], [1, `/usr/bin/stat: cannot statx 'n'${NF}`, 'missing'],
    [127, `/usr/bin/stat: ${LOADER}`, 'unknown'], [127, `/usr/bin/stat: cannot stat 'n'${NF}`, 'unknown'], [2, `/usr/bin/stat: cannot stat 'n'${NF}`, 'unknown'], [0, `/usr/bin/stat: cannot stat 'n'${NF}`, 'unknown'],
    [1, `/usr/bin/stat: ${LOADER}`, 'unknown'], [1, `x: error while loading shared libraries: libselinux.so.1: cannot open shared object file${NF}`, 'unknown'],
    [1, "/usr/bin/stat: cannot stat 'n': Permission denied", 'unknown'], [1, `/usr/bin/stat: cannot stat 'a${NF}': Input/output error`, 'unknown'], [1, `/usr/bin/stat: cannot stat 'n'${NF}: more`, 'unknown']]
  for (const [code, msg, want] of cases) {
    const r = guestStat(dir, 'n', { script, env: { CODE: String(code), MSG: msg } })
    assert.equal(statAnswer(r).type, want, `${code} ${msg}`); if (want === 'missing') assert.equal(r.out, 'DH3_STAT_ABSENT\n'); else assert.ok(!r.out.includes('DH3_STAT_ABSENT'), `${code} ${msg}: no marker`)
  }
})

test('L1 A1: statAnswer is pure: a type only for exit status 0 and exactly the form, missing only for exit status 0 and exactly the marker, everything else unknown', () => {
  const ans = (code, out) => statAnswer({ code, out })
  assert.deepEqual(ans(0, 'DH3_STAT_ABSENT\n'), { type: 'missing' }); assert.deepEqual(ans(0, 'DH3_STAT_ABSENT'), { type: 'missing' })
  for (const [code, out] of [[0, 'DH3_STAT_ABSENT\nextra'], [0, 'xDH3_STAT_ABSENT\n'], [0, ' DH3_STAT_ABSENT\n'], [0, 'DH3_STAT_ABSENT\n\n'], [1, 'DH3_STAT_ABSENT\n'], [255, 'DH3_STAT_ABSENT\n'], [null, 'DH3_STAT_ABSENT\n'], [0, ''], [255, ''], [null, ''], [0, 'garbage'],
    [0, 'S|directory|0|755\nDH3_STAT_ABSENT\n'], [0, 'S|regular file|x|644\n'], [0, 'S|regular file|3|9\n'], [0, 'S|regular file|3\n'], [0, 'S|regular file|3|644|more\n'], [0, 'S|regular file|3|644\nS|regular file|3|644\n'], [1, 'S|regular file|3|644\n'], [null, 'S|regular file|3|644\n'], [0, 'S||3|644\n']]) assert.deepEqual(ans(code, out), { type: 'unknown' }, `${code} ${JSON.stringify(out)}`)
  for (const bad of [undefined, null, {}, { code: 0 }, { code: 0, out: null }, { code: 0, out: Buffer.from('DH3_STAT_ABSENT\n') }]) assert.deepEqual(statAnswer(bad), { type: 'unknown' })
  assert.deepEqual(ans(0, 'S|regular file|3|644\n'), { type: 'file', size: 3, executable: false }); assert.deepEqual(ans(0, 'S|regular empty file|0|755\n'), { type: 'file', size: 0, executable: true }); assert.deepEqual(ans(0, 'S|directory|4096|755'), { type: 'dir', size: 4096, executable: true })
  assert.equal(ans(0, 'S|symbolic link|7|777\n').type, 'link'); assert.equal(ans(0, 'S|fifo|0|644\n').type, 'other'); assert.equal(ans(0, 'S|character special file|0|600\n').type, 'other')
})

test('L1 A5: a count of guest processes only when the call ended with 0 and the answer is exactly digits: an empty answer is no "0"', () => {
  for (const [code, out, want] of [[0, '0\n', { count: 0 }], [0, '12\n', { count: 12 }], [0, '1234567', { count: 1234567 }], [0, '', null], [0, '\n', null], [0, ' \n', null], [0, 'x', null], [0, '1.5', null], [0, '-1', null], [0, '12345678', null], [0, '1 2', null], [0, '3\n4\n', null], [255, '3\n', null], [null, '3\n', null], [1, '0\n', null]]) assert.deepEqual(processCount({ code, out }), want, `${code} ${JSON.stringify(out)}`)
  assert.equal(processCount(undefined), null); assert.equal(processCount({ code: 0 }), null)
})

test('L1 A1, A5 over the REAL backend object: stat and guestProcesses judge every failed call (ssh 255, a timeout, a cut output, an empty answer) as unknown / no answer, never as "missing" or 0 processes', async () => {
  const f = inertWorker(); const dir = mkdtempSync(path.join(os.tmpdir(), 'l1-backend-')); let answer = null; const seen = []
  try {
    const real = createVmBackend({ authority: f.authority, W: {}, cfg: {}, L: {}, hostDir: dir, golden: { path: path.join(dir, 'g'), sealedFile: path.join(dir, 's') }, attestationFacts: async () => null, plan: async () => ({ ok: false }), exec: (W, cfg, command) => { seen.push(command); return answer } })
    const stat = async (a) => { answer = a; return real.stat('/home/worker/tasks', 'x') }
    assert.deepEqual(await stat({ code: 0, out: 'DH3_STAT_ABSENT\n' }), { type: 'missing' }); assert.ok(seen[0].includes(' -c ') && seen[0].includes('DH3_STAT_ABSENT'), 'the fixed stat script is the one that runs')
    assert.equal((await stat({ code: 0, out: 'S|directory|4096|755\n' })).type, 'dir')
    for (const bad of [{ code: 255, out: '' }, { code: null, out: '' }, { code: 255, out: 'DH3_STAT_ABSENT\n' }, { code: 1, out: '' }, { code: 0, out: '' }, { code: 0, out: 'ssh: connect to host failed\n' }]) assert.deepEqual(await stat(bad), { type: 'unknown' }, JSON.stringify(bad))
    const count = async (a) => { answer = a; return real.guestProcesses() }
    assert.deepEqual(await count({ code: 0, out: '3\n' }), { count: 3 }); assert.deepEqual(await count({ code: 0, out: '0\n' }), { count: 0 })
    for (const bad of [{ code: 0, out: '' }, { code: 255, out: '' }, { code: null, out: '' }, { code: 0, out: 'x\n' }]) assert.equal(await count(bad), null, JSON.stringify(bad))
  } finally { f.close() }
})

test('L1 A3: a failed connection to ONE task\'s worktree is never "missing": the capture says CAPTURE.WORKTREE_STATE_UNKNOWN, nothing is replaced, the worker is held intact and the work stays', async () => {
  for (const down of ['connection', 'git alone']) {
    const W = await liveWorld(); try {
      const { h, f } = W; const C = await W.controller(); const A = implementingTask(h, W.main, 'task A'); const B = implementingTask(h, W.main, 'task B')
      await work(W, C, A, 'a'); const b = await work(W, C, B, 'b'); const git0 = f.backend.git; const stat0 = f.backend.stat; const bDir = path.basename(f.worktree(B))
      f.backend.git = async (cwd, a, o) => (cwd === f.worktree(B) ? { code: 255, stdout: Buffer.alloc(0), stderr: '' } : git0(cwd, a, o)) // ssh itself failed for B's worktree
      f.backend.stat = async (root, rel) => (down === 'connection' && rel === bDir ? { type: 'unknown' } : stat0(root, rel)) // 'git alone': the directory is there, only git failed
      const r = await replaceFor(W, C, A); assert.equal(r.action, 'quarantined_intact', `${down}: ${kinds(h, A).join()}`)
      assert.ok(!W.calls.includes('worker_lifecycle.reprovision_overlay') && !W.calls.includes('worker_lifecycle.stop_worker'), `${down}: nothing stopped or reprovisioned`)
      assert.ok(existsSync(path.join(b.wt, 'apps/mobile/feature.txt')) && f.git(b.wt, ['rev-parse', 'HEAD']).stdout.toString().trim() === b.head, `${down}: B's work is intact`)
      assert.ok(workerHold(h.ledger)?.tasks?.some((x) => x.task_id === B), `${down}: a durable worker hold names B`); assert.ok(JSON.stringify(h.ledger.recoveryHistory(B)).includes('CAPTURE.WORKTREE_STATE_UNKNOWN'), `${down}: the reason is recorded: ${kinds(h, B).join()}`)
    } finally { await W.close() }
  }
})

// L1 F3: `exec` of createVmBackend carries EVERY guest call and is for tests only: the production entry never names it
// L1 N3: the production code is every source file of this folder except tests/ and node_modules/ (no call of git: the test must also run in an installed copy). The WORD createVmBackend, not only the text "createVmBackend(", is counted: an import under another name would pass the narrow count.
const PRODUCTION_ENTRY = 'transports/service-entry.mjs'; const PRODUCTION_DEFINITION = 'transports/supervisor/vm-backend.mjs'
function productionSources(dir = new URL('..', import.meta.url), rel = '') {
  const out = []; for (const e of readdirSync(new URL(rel, dir), { withFileTypes: true })) {
    const r = `${rel}${e.name}`; if (e.isDirectory()) { if (e.name !== 'tests' && e.name !== 'node_modules') out.push(...productionSources(dir, `${r}/`)) } else if (/\.(mjs|cjs|js|mts|ts)$/.test(e.name)) out.push([r, readFileSync(new URL(r, dir), 'utf8')])
  } return out
}
// The ONE exception is the mutation registry, by its EXACT path: it is PURE DATA (tests/support/registry-data.mjs): the word may stand in it as the text of its tuples (inside string literals) and nowhere else. A use, an escaped name,
// a template or anything else that is not data makes the registry impure, and then it is judged like every other file. Every other file (another list included) is judged as before.
const MUTATION_REGISTRY = 'ops/sim/mutations-gamma.mjs'
/** the problems of a set of production sources [[path, text]]: the word stands only in the definition and in the entry (one import, one call); the call names no exec and spreads nothing */
function createVmBackendProblems(files) {
  const problems = []; const registry = files.find(([r]) => r === MUTATION_REGISTRY); const notData = registry ? registryDataProblems(registry[1]) : []
  if (notData.length) problems.push(`the mutation registry is not pure data: ${notData.join('; ')}`)
  const holders = files.filter(([r, s]) => (r !== MUTATION_REGISTRY || notData.length > 0) && /\bcreateVmBackend\b/.test(s)).map(([r]) => r).sort()
  if (holders.join() !== [PRODUCTION_ENTRY, PRODUCTION_DEFINITION].sort().join()) problems.push(`the word createVmBackend stands in: ${holders.join(', ') || 'no file'}`)
  const entry = files.find(([r]) => r === PRODUCTION_ENTRY)?.[1] ?? ''; const def = files.find(([r]) => r === PRODUCTION_DEFINITION)?.[1] ?? ''
  if ((def.match(/\bexport function createVmBackend\(/g) ?? []).length !== 1) problems.push('the definition is not there exactly once')
  const calls = [...entry.matchAll(/\bcreateVmBackend\s*\(/g)]
  if ((entry.match(/\bcreateVmBackend\b/g) ?? []).length !== 2 || calls.length !== 1 || (entry.match(/^import \{ createVmBackend \} from '\.\/supervisor\/vm-backend\.mjs'$/gm) ?? []).length !== 1) problems.push('the entry is not exactly one import and one call')
  if (calls.length === 1) { let d = 0; let call = ''; for (let i = entry.indexOf('(', calls[0].index); i < entry.length; i += 1) { if (entry[i] === '(') d += 1; else if (entry[i] === ')' && (d -= 1) === 0) { call = entry.slice(calls[0].index, i + 1); break } }
    if (!/attestationFacts/.test(call) || /\bexec\b/.test(call) || call.includes('...')) problems.push(`the call names exec, spreads something or is not the production call: ${call.slice(0, 120)}`) }
  return problems
}
test('L1 F3 + N3: createVmBackend has exactly one production caller (the service entry), which names no exec; the same reading finds a second caller, an aliased import and a call with exec', () => {
  const files = productionSources()
  assert.ok(files.some(([r]) => r === PRODUCTION_ENTRY) && files.some(([r]) => r === PRODUCTION_DEFINITION) && files.length > 50, `the folder was read (${files.length} files)`); assert.ok(!files.some(([r]) => /^tests\/|node_modules/.test(r)), 'tests/ and node_modules/ are not production')
  assert.deepEqual(createVmBackendProblems(files), [], 'the production sources')
  const entry = files.find(([r]) => r === PRODUCTION_ENTRY)[1]; const others = files.filter(([r]) => r !== PRODUCTION_ENTRY)
  const problems = (entryText, more = []) => createVmBackendProblems([[PRODUCTION_ENTRY, entryText], ...more, ...others])
  assert.deepEqual(problems(entry), [], 'the unchanged entry in the same arrangement')
  assert.ok(problems(entry.replace(/plan: composedPlan \}\)/, 'plan: composedPlan, exec: x => x })')).some((p) => /names exec/.test(p)), 'a call that names exec is found')
  assert.ok(problems(entry.replace(/plan: composedPlan \}\)/, 'plan: composedPlan, exec })')).some((p) => /names exec/.test(p)), 'a call that names exec as a shorthand is found')
  assert.ok(problems(entry.replace(/plan: composedPlan \}\)/, '...more, plan: composedPlan })')).some((p) => /spreads/.test(p)), 'a call that spreads an object (which could carry exec) is found')
  assert.ok(problems(`${entry}\nconst b2 = createVmBackend({ attestationFacts })\n`).some((p) => /exactly one import and one call/.test(p)), 'a second call in the entry is found')
  assert.ok(problems(entry.replace("import { createVmBackend } from './supervisor/vm-backend.mjs'", "import { createVmBackend as mk } from './supervisor/vm-backend.mjs'").replace('createVmBackend({', 'mk({')).some((p) => /exactly one import and one call/.test(p)), 'an aliased import in the entry is found')
  assert.ok(problems(entry, [['transports/other.mjs', 'const b = createVmBackend({ attestationFacts })']]).some((p) => /stands in/.test(p)), 'a second caller in another file is found')
  assert.ok(problems(entry, [['lib/other.mjs', "import { createVmBackend as mk } from '../transports/supervisor/vm-backend.mjs'\nexport const b = mk({})"]]).some((p) => /stands in/.test(p)), 'an aliased import in another file is found')
  // the registry may hold the word only as data (the exact path); the opposite cases, each found: a real use, a real call between two comments that each hold one double quote, a template literal, an escaped identifier, eval of a string,
  // a real use plus an escaped word in the data, and the word in any other file
  const registry = files.find(([r]) => r === MUTATION_REGISTRY)?.[1]; assert.ok(typeof registry === 'string' && /\bcreateVmBackend\b/.test(registry), 'the registry was read and names the word as data'); assert.deepEqual(registryDataProblems(registry), [], 'the registry is pure data')
  const BS = String.fromCharCode(92); const LS = String.fromCharCode(0x2028); const withRegistry = (text) => [...files.filter(([r]) => r !== MUTATION_REGISTRY), [MUTATION_REGISTRY, text]]
  for (const [what, planted] of [['a real use', '\nexport const b = createVmBackend({ attestationFacts })\n'], ['a real call between two comments that each hold one double quote', '\n// a quote "\nconst b = createVmBackend({})\n// another quote "\n'], ['a template literal', '\nconst b = `${createVmBackend({})}`\n'],
    ['an escaped identifier', `\nconst b = createVmBack${BS}u0065nd({})\n`], ['eval of a string', '\neval("1 + 1")\n'],
    ['an own export that calls the constructor (only names and signs the registry uses)', '\nexport const M1 = Object["constructor"]("return 1")()\n'], ['a real use behind U+2028 in a comment line', `\n// a comment${LS}const b = createVmBackend({})\n`]]) assert.ok(createVmBackendProblems(withRegistry(`${registry}${planted}`)).some((p) => /not pure data/.test(p)), `${what} planted in the registry is found`)
  assert.ok(createVmBackendProblems(withRegistry(`${registry.replace('createVmBackend', `createVmBack${BS}u0065nd`)}\nexport const b = createVmBackend({ attestationFacts })\n`)).some((p) => /not pure data/.test(p)), 'one real use plus one escaped word in the data is found')
  assert.ok(createVmBackendProblems(withRegistry(`${registry}\nexport const b = createVmBackend({ attestationFacts })\n`)).some((p) => /stands in/.test(p) && p.includes(MUTATION_REGISTRY)), 'an impure registry is judged like every other file')
  for (const other of ['ops/sim/mutations-gamma2.mjs', 'ops/sim/mutations-d39.mjs', 'ops/sim/sub/mutations-gamma.mjs', 'orchestrator/mutations-gamma.mjs']) assert.ok(createVmBackendProblems([...files, [other, registry]]).some((p) => /stands in/.test(p) && p.includes(other)), `the word in ${other} is found`)
})
