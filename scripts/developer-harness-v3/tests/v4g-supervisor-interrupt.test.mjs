// 5h B-3 (doc 94 section 8): an operation of the worker supervisor that runs when the activation record ends must end soon. Every guest call of a handler gives the event loop one turn and is refused once the operation
// was aborted, the worker stopped or its VM changed; the service asks again about a refusal that came while the event loop was blocked. Synthetic fixture only (tests/support/inert-worker.mjs); each rule has its opposite.
import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { Worker } from 'node:worker_threads'
import { activationStoreOver } from '../lib/activation-store.mjs'
import { buildRestorePackage } from '../orchestrator/live/restore-artifact.mjs'
import { partitionFiles, snapshotDigestOf } from '../orchestrator/snapshot.mjs'
import { createAccountService } from '../transports/account-service.mjs'
import { createIpcClient } from '../transports/ipc-client.mjs'
import { BACKEND_EXEMPT, createSupervisorHandlers } from '../transports/supervisor/supervisor-handlers.mjs'
import { createVmBackend } from '../transports/supervisor/vm-backend.mjs'
import { inertWorker } from './support/inert-worker.mjs'
import { TEST_PLAN } from './support/live-recovery-world.mjs'
import { admissionOf } from './support/open-admission.mjs'

const V3 = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const SCOPE = { allowed_paths: ['apps/mobile/**'], denied_paths: [] }
const OK = { verify: async () => ({ ok: true }) }
const sleep = (ms) => new Promise((r) => { setTimeout(r, ms) })
const until = async (f, ms = 8000) => { const end = Date.now() + ms; while (!f()) { if (Date.now() > end) throw new Error('until: too late'); await sleep(5) } }
const block = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms) // a REAL blocked thread, as a guest call (spawnSync) blocks it
const refused = (code, certain) => (e) => { assert.deepEqual([e.code, e.certain === true], [code, certain]); return true }
const put = (f, t, rel, text) => { const file = path.join(f.worktree(t), rel); mkdirSync(path.dirname(file), { recursive: true }); writeFileSync(file, text) }

async function world(t, { prepare = true, config = {}, testPlan = TEST_PLAN } = {}) {
  const f = inertWorker(); t.after(() => f.close())
  const h = createSupervisorHandlers({ authority: f.authority, backend: f.backend, testPlan, config, custody: f.custody() }); const w = h.worker_supervisor
  const X = (ac = new AbortController()) => ({ signal: ac.signal, generation: 1 })
  assert.equal((await w.worker_lifecycle.ensure_worker({ task_id: 't1' }, X())).body.ok, true)
  const p = prepare ? (await w.worker_git.prepare_worktree({ task_id: 't1', snapshot_ref: null, readonly: false }, X())).body : null
  return { f, h, w, X, p }
}
/** every guest call of the fixture backend is counted in order; `hooks.at(n, name, args)` runs before the real call (its promise is awaited) */
function spy(f) {
  const calls = []; const hooks = { at: null }
  for (const k of ['git', 'stat', 'read', 'readGuest', 'remove', 'removeTree', 'moveTree']) { const real = f.backend[k]; f.backend[k] = async (...a) => { calls.push(k); await hooks.at?.(calls.length, k, a); return real(...a) } }
  return { calls, hooks }
}
/** N5: a scratch index name is 24 hex of the task/destination hash, a dash, a UUID and `.index`; no name is used twice (at least `min` of them were removed) */
const INDEX_NAME = /^[0-9a-f]{24}-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.index$/
function indexNamesOk(names, min) { const idx = names.filter((n) => n.endsWith('.index')); assert.ok(idx.length >= min, `${idx.length} index names`); for (const n of idx) assert.match(n, INDEX_NAME); assert.equal(new Set(idx).size, idx.length, 'no name is used twice') }
const threeFiles = (f) => { for (const n of ['a', 'b', 'c']) put(f, 't1', `apps/mobile/${n}.txt`, `file ${n}\n`) }

test('every guest call gives the loop a turn: a timer set during one call runs before the next call; the exempt calls give none', async (t) => {
  const { f, w, X } = await world(t); threeFiles(f); const s = spy(f); const order = []
  s.hooks.at = (n) => { order.push(`call${n}`); if (n === 1) setTimeout(() => order.push('timer'), 0) }
  assert.equal((await w.worker_git.capture_snapshot({ task_id: 't1' }, X())).body.files.length, 3)
  assert.equal(order[1], 'timer', `the timer ran between call 1 and call 2 (${order.slice(0, 4)})`)
  // the opposite: the calls the stop needs are exempt (no turn): two guest-process measurements in one synchronous run see a timer only after both
  const seen = []; setTimeout(() => seen.push('timer'), 0); const a = f.backend.guestProcesses(); const b = f.backend.guestProcesses(); seen.push('both started'); await Promise.all([a, b]); assert.deepEqual(seen, ['both started'])
})

test('an abort in the middle of a capture: at most one more guest call, the refusal is certain; without the abort the full list', async (t) => {
  const { f, w, X } = await world(t); threeFiles(f); const s = spy(f); const ac = new AbortController(); let first = true
  s.hooks.at = (n, k) => { if (k === 'stat' && first) { first = false; ac.abort() } }
  await assert.rejects(w.worker_git.capture_snapshot({ task_id: 't1' }, X(ac)), refused('SUPERVISOR.OPERATION_ABORTED', true))
  assert.ok(s.calls.length <= 5 && s.calls.at(-1) !== 'read', `calls: ${s.calls.join()}`); const n = s.calls.length
  s.hooks.at = null; assert.equal((await w.worker_git.capture_snapshot({ task_id: 't1' }, X())).body.files.length, 3, 'no abort: the full list'); assert.ok(s.calls.length - n >= 9)
})

test('a stop in the middle of a capture refuses it (STOP_IN_PROGRESS, certain); a stop and a new boot give INSTANCE_CHANGED; no stop gives the full list', async (t) => {
  const A = await world(t); threeFiles(A.f); const s = spy(A.f); let first = true; let stopping = null
  s.hooks.at = (n, k) => { if (k === 'stat' && first) { first = false; stopping = A.h.lifecycle.stop() } }
  await assert.rejects(A.w.worker_git.capture_snapshot({ task_id: 't1' }, A.X()), refused('WORKER.STOP_IN_PROGRESS', true)); await stopping
  const B = await world(t); assert.equal((await B.w.worker_git.confirm_preserved({ task_id: 't1', preservation: { base_sha: B.p.base_sha, head_sha: null, worker_head_sha: null, snapshot_digest: null, checkpoint_digest: null, commits: null, scope: SCOPE } }, B.X())).body.preserved, true, 'preserved: the next boot is allowed'); threeFiles(B.f); const s2 = spy(B.f); let hold = null; let go; const gate = new Promise((r) => { go = r })
  s2.hooks.at = (n, k) => { if (k === 'stat' && hold === null) { hold = true; return gate } }
  const cap = B.w.worker_git.capture_snapshot({ task_id: 't1' }, B.X()); const caught = cap.then(() => null, (e) => e); await until(() => hold === true)
  const sb = (await B.w.worker_lifecycle.stop_worker({}, B.X())).body; assert.equal(sb.verified, true, JSON.stringify(sb)); assert.equal((await B.w.worker_lifecycle.ensure_worker({ task_id: 't1' }, B.X())).body.ok, true); const made = s2.calls.length; go()
  const e = await caught; assert.equal(e?.code, 'WORKER.INSTANCE_CHANGED'); assert.equal(s2.calls.length, made, 'no further guest call of the request was made on the new instance: the one that was running ended, the next was refused before it started')
  const C = await world(t); threeFiles(C.f); assert.equal((await C.w.worker_git.capture_snapshot({ task_id: 't1' }, C.X())).body.files.length, 3)
})

test('exit rule: a refusal the handler swallowed is thrown; a really unreadable worktree still answers its content code; no abort gives the normal answer', async (t) => {
  const { f, w, X, p } = await world(t, { config: { maxCaptureBytes: 5 } }); put(f, 't1', 'apps/mobile/big.txt', 'more than five bytes\n')
  const ac = new AbortController(); ac.abort()
  await assert.rejects(w.session_execution.session_notes({ execution_id: 'x1' }, X(ac)), refused('SUPERVISOR.OPERATION_ABORTED', true)) // the notes read swallows its failure
  assert.equal((await w.session_execution.session_notes({ execution_id: 'x1' }, X())).body.notes, '')
  const claim = { base_sha: p.base_sha, head_sha: null, worker_head_sha: null, snapshot_digest: null, checkpoint_digest: null, commits: null, scope: SCOPE }
  assert.equal((await w.worker_git.confirm_preserved({ task_id: 't1', preservation: claim }, X())).body.code, 'CUSTODY.WORKTREE_UNREADABLE', 'a real content problem is an answer, not a refusal')
  const W2 = await world(t); put(W2.f, 't1', 'apps/mobile/small.txt', 'x\n'); const claim2 = { ...claim, base_sha: W2.p.base_sha }; const s = spy(W2.f); const ac2 = new AbortController(); s.hooks.at = (n, k) => { if (k === 'stat') ac2.abort() }
  await assert.rejects(W2.w.worker_git.confirm_preserved({ task_id: 't1', preservation: claim2 }, W2.X(ac2)), refused('SUPERVISOR.OPERATION_ABORTED', true)) // the refusal inside the capture is swallowed by the handler (UNREADABLE), the exit rule throws it
})

test('the calls the stop and the termination need still run after an abort; a guest call of the same aborted request is refused', async (t) => {
  const { f, w, X } = await world(t); const ac = new AbortController(); ac.abort()
  assert.equal((await w.worker_lifecycle.cleanup_guest({}, X(ac))).body.verified, true); assert.equal((await w.worker_lifecycle.verify_no_worker_processes({}, X(ac))).body.verified, true)
  assert.equal((await w.worker_lifecycle.terminate_session({ execution_id: 'x9' }, X(ac))).body.ended, true)
  await assert.rejects(w.worker_git.capture_snapshot({ task_id: 't1' }, X(ac)), (e) => e.code === 'SUPERVISOR.OPERATION_ABORTED'); assert.ok(f)
  // stop_worker whose own request aborts during the stop still proves the end of the VM
  const ac2 = new AbortController(); const stop = f.backend.vm.stop; f.backend.vm.stop = async (o) => { ac2.abort(); return stop(o) }
  const r = await w.worker_lifecycle.stop_worker({}, X(ac2)); assert.equal(r.body.verified, true)
})

test('the guard over the REAL backend object: both sets pinned by name, nothing started, no handler names the raw backend, the stop uses no guarded member', async (t) => {
  const f = inertWorker(); t.after(() => f.close()); const dir = mkdtempSync(path.join(os.tmpdir(), 'v4g-')); t.after(() => rmSync(dir, { recursive: true, force: true }))
  const real = createVmBackend({ authority: f.authority, W: {}, cfg: {}, L: {}, hostDir: dir, golden: { path: path.join(dir, 'g'), sealedFile: path.join(dir, 's') }, attestationFacts: async () => null, plan: async () => ({ ok: false }) })
  const GUARDED = ['attestationFacts', 'bundle', 'bundleBounded', 'git', 'gitBinary', 'keepCandidate', 'moveTree', 'read', 'readGuest', 'remove', 'removeTree', 'stat']
  assert.deepEqual([...BACKEND_EXEMPT].sort(), ['guestProcesses', 'killGuestProcesses', 'paths', 'plan', 'runInJob', 'spawnSession', 'vm']); assert.deepEqual(Object.keys(real).sort(), [...GUARDED, ...BACKEND_EXEMPT].sort(), 'a new member must be placed in a set on purpose')
  assert.ok(Object.isFrozen(real)); assert.doesNotThrow(() => createSupervisorHandlers({ authority: f.authority, backend: real, testPlan: TEST_PLAN, custody: f.custody() }))
  const src = readFileSync(path.join(V3, 'transports/supervisor/supervisor-handlers.mjs'), 'utf8'); const code = src.replace(/\/\*[\s\S]*?\*\//g, '').split('\n').map((l) => l.replace(/\s\/\/.*$/, ''))
  const lines = code.filter((l) => /\bbackend\b/.test(l) && !l.trim().startsWith('//')); assert.equal(lines.length, 5, `only the signature and the guard builder name the raw backend:\n${lines.join('\n')}`)
  for (const name of ['function stopWorker', 'async function endJob']) { const at = src.indexOf(name); const body = src.slice(at, src.indexOf('\n  }\n', at)); assert.ok(body.length > 100); assert.ok(!new RegExp(`\\bB\\.(${GUARDED.join('|')})\\b`).test(body), `${name} names no guarded member`) }
})

test('reservation checks: a unit test run that was aborted after its last guest call marks nothing dirty; reprovision_overlay aborted during the hash builds no overlay', async (t) => {
  const A = await world(t); const ac = new AbortController(); const s = spy(A.f); s.hooks.at = (n, k, a) => { if (a[1]?.includes('--is-inside-work-tree')) ac.abort() }
  const epoch = A.h.custody.epoch
  await assert.rejects(A.w.worker_tests.run_test_unit({ task_id: 't1', unit: 'u' }, A.X(ac)), refused('SUPERVISOR.OPERATION_ABORTED', true)); assert.equal(A.h.custody.epoch, epoch, 'nothing marked dirty'); assert.equal(A.h.state().tests_active, false)
  s.hooks.at = null; assert.equal((await A.w.worker_tests.run_test_unit({ task_id: 't1', unit: 'u' }, A.X())).status, 200); assert.ok(A.h.custody.epoch > epoch, 'without the abort the run marks every worktree dirty')
  const B = await world(t, { prepare: false }); assert.equal((await B.w.worker_lifecycle.stop_worker({}, B.X())).body.verified, true)
  const ac2 = new AbortController(); const hash = B.f.backend.vm.hashFile; B.f.backend.vm.hashFile = async (file) => { const d = await hash(file); ac2.abort(); return d }
  await assert.rejects(B.w.worker_lifecycle.reprovision_overlay({ task_id: 't1', golden_sha256: B.f.goldenSha }, B.X(ac2)), refused('SUPERVISOR.OPERATION_ABORTED', true))
  B.f.backend.vm.hashFile = hash; assert.equal((await B.w.worker_lifecycle.reprovision_overlay({ task_id: 't1', golden_sha256: B.f.goldenSha }, B.X())).body.ok, true, 'the proven stop was kept: without the abort the overlay is built')
})

test('reservation check of a unit: an aborted unit starts nothing and marks nothing dirty (certain); the same unit without the abort starts', async (t) => {
  const { h, w, X } = await world(t); const epoch = h.custody.epoch; const ac = new AbortController(); ac.abort()
  const unit = (x) => ({ task_id: 't1', execution_id: x, stage: 'implementing', model: 'claude-test', effort: null, prompt: 'LIMIT', resume: false, readonly: false, max_turns: null, timeout_ms: null })
  await assert.rejects(w.session_execution.run_unit(unit('x1'), X(ac)), refused('SUPERVISOR.OPERATION_ABORTED', true)); assert.equal(h.custody.epoch, epoch); assert.equal(h.state().active, null)
  assert.equal((await w.session_execution.run_unit(unit('x2'), X())).body.unit_status, 'unit_limit'); assert.ok(h.custody.epoch > epoch)
})

test('certainty by epoch: an abort before any worktree mark is certain, after the mark of a prepare it is not and the task stays dirty with no worktree at its place', async (t) => {
  const { f, h, w, X } = await world(t); const s = spy(f); const ac = new AbortController(); s.hooks.at = (n, k, a) => { if (a[1]?.includes('--is-inside-work-tree')) ac.abort() }
  await assert.rejects(w.worker_git.worker_head({ task_id: 't1' }, X(ac)), refused('SUPERVISOR.OPERATION_ABORTED', true))
  // 5h B-3 (T1): an abort that arrives during present() is seen by the check directly before the mark: certain, nothing marked (the old case, now the opposite of the next one)
  const ac1 = new AbortController(); s.hooks.at = (n, k, a) => { if (a[1]?.includes('--is-inside-work-tree')) ac1.abort() }
  await assert.rejects(w.worker_git.prepare_worktree({ task_id: 't3', snapshot_ref: null, readonly: false }, X(ac1)), refused('SUPERVISOR.OPERATION_ABORTED', true)); assert.equal(h.custody.hosting().includes('t3'), false, 'not marked')
  // an abort that arrives AFTER the mark (during the clone) is not certain: the task stays dirty with no worktree at its place
  const ac2 = new AbortController(); s.hooks.at = (n, k, a) => { if (a[1]?.includes('clone')) ac2.abort() }
  await assert.rejects(w.worker_git.prepare_worktree({ task_id: 't2', snapshot_ref: null, readonly: false }, X(ac2)), refused('SUPERVISOR.OPERATION_ABORTED', false))
  assert.ok(h.custody.hosting().includes('t2'), 'marked before the first change'); assert.equal(existsSync(f.worktree('t2')), false)
})

test('prepare builds in a staging directory: a cut after the clone, after update-ref or at the move leaves nothing at the place; the next prepare works; an existing destination is untouched', async (t) => {
  const { f, w, X, p } = await world(t, { prepare: false }); const real = f.backend.git; let cut = null
  f.backend.git = async (cwd, args, o) => { if (cut && args.includes(cut)) { cut = null; throw Object.assign(new Error('TEST.CUT'), { code: 'TEST.CUT' }) } return real(cwd, args, o) }
  const prep = (task) => w.worker_git.prepare_worktree({ task_id: task, snapshot_ref: null, readonly: false }, X())
  for (const step of ['update-ref', 'checkout']) { cut = step; await assert.rejects(prep('t3')); assert.equal(existsSync(f.worktree('t3')), false, `cut at ${step}`); const b = await prep('t3').then((r) => r.body, (e) => { if (e?.code === 'GIT.COMMAND_FAILED') return { ok: false, code: e.code }; throw e }); assert.deepEqual([b.ok, b.head_sha], [true, null], `the next prepare works (${b.code}): a leftover staging directory is removed first`); assert.equal(f.git(f.worktree('t3'), ['rev-parse', 'refs/dh3/base']).stdout.toString().trim(), f.git(f.mirror, ['rev-parse', 'refs/heads/main']).stdout.toString().trim()); rmSync(f.worktree('t3'), { recursive: true, force: true }) }
  mkdirSync(f.worktree('t4')); writeFileSync(path.join(f.worktree('t4'), 'marker'), 'mine') // L1 (A3): the place is taken by a directory that is no repository: present() does not say "missing" (the directory exists), so nothing is cloned
  await assert.rejects(prep('t4'), (e) => e.code === 'WORKTREE.STATE_UNKNOWN' && e.certain !== true); assert.equal(readFileSync(path.join(f.worktree('t4'), 'marker'), 'utf8'), 'mine'); assert.equal(existsSync(f.backend.paths.worktree('t4\n#prepare-staging')), false, 'no clone was made')
  const realStat = f.backend.stat; f.backend.stat = async (root, rel) => (rel === path.basename(f.worktree('t4')) ? { type: 'missing' } : realStat(root, rel)) // the old line of defence stays tested: a place taken between the judgement and the move (a race) is never overwritten
  await assert.rejects(prep('t4'), (e) => e.code === 'GIT.WORKTREE_NOT_PLACED' && e.certain !== true); f.backend.stat = realStat; assert.equal(readFileSync(path.join(f.worktree('t4'), 'marker'), 'utf8'), 'mine'); assert.equal(existsSync(f.backend.paths.worktree('t4\n#prepare-staging')), false); assert.ok(p === null)
})

test('two overlapping scratch-index measurements of one task both give the right tree, with names of their own, and leave nothing behind', async (t) => {
  const { f, w, X } = await world(t); threeFiles(f); const names = []; const rm = f.backend.remove; f.backend.remove = async (file) => { names.push(file); return rm(file) }
  const one = (await w.worker_git.tree_digest_after_review({ task_id: 't1' }, X())).body.tree_digest; names.length = 0
  const both = await Promise.all([w.worker_git.tree_digest_after_review({ task_id: 't1' }, X()), w.worker_git.tree_digest_after_review({ task_id: 't1' }, X())])
  assert.deepEqual(both.map((r) => r.body.tree_digest), [one, one]); assert.equal(new Set(names).size, 2, 'two names'); assert.deepEqual(readdirSync(path.join(f.dir, 'scratch')), [])
})

test('N4: a test run that starts during the judgement of an in-place restore refuses it (SESSION_ACTIVE) and nothing is changed; the restore alone works', async (t) => {
  const plan = { units: { long: { argv: [process.execPath, '-e', 'setTimeout(()=>{},30000)'], cwd: '.', timeout_ms: 60_000 } } }
  const { f, h, w, X, p } = await world(t, { testPlan: plan }); put(f, 't1', 'apps/mobile/new.txt', 'brand new\n'); put(f, 't1', 'docs/extra.txt', 'to be converged away\n')
  const files = [{ path: 'apps/mobile/new.txt', mode: '100644', content: Buffer.from('brand new\n') }]; const digest = snapshotDigestOf({ base_sha: p.base_sha, head_sha: null, files: partitionFiles(files, SCOPE).safe, scope: SCOPE }).digest
  const ref = { checkpoint_digest: 'a'.repeat(64), snapshot_digest: digest, base_sha: p.base_sha, head_sha: null, worker_head_sha: null, vm_instance_id: h.state().instance, scope: SCOPE }
  const restore = () => w.worker_git.prepare_worktree({ task_id: 't1', snapshot_ref: ref, readonly: false }, X()); const status = () => f.git(f.worktree('t1'), ['status', '--porcelain', '-uall']).stdout.toString()
  const s = spy(f); const ac = new AbortController(); let tests = null; let first = true
  s.hooks.at = async (n, k) => { if (k === 'stat' && first) { first = false; tests = w.worker_tests.run_test_unit({ task_id: 't1', unit: 'long' }, X(ac)).catch((e) => e); await until(() => h.state().tests_active) } }
  const before = status(); await assert.rejects(restore(), refused('SUPERVISOR.SESSION_ACTIVE', true)); assert.equal(status(), before, 'nothing changed'); assert.ok(existsSync(path.join(f.worktree('t1'), 'docs/extra.txt')))
  ac.abort(); await tests; await until(() => !h.state().tests_active, 20_000); s.hooks.at = null; const names = []; const rm = f.backend.remove; f.backend.remove = async (file) => { names.push(path.basename(file)); return rm(file) }
  assert.equal((await restore()).body.ok, true); assert.equal(existsSync(path.join(f.worktree('t1'), 'docs/extra.txt')), false, 'alone, the restore converges')
  indexNamesOk(names, 2) // N5: every scratch index of an in-place restore (changedVsHead, several times for one task) has its own name
})

// ---- the service: a refusal that came while the loop was blocked is asked again (5h B-3, N1)
async function serve(t, { check, handlers, recheckMs = 30 }) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'v4g-')); const endpoint = process.platform === 'win32' ? `\\\\.\\pipe\\v4g-${randomUUID()}` : path.join(dir, 's.sock'); const seen = { asked: 0 }
  const svc = createAccountService({ role: 'worker_supervisor', account: 'dh3-worker', clientVerifier: OK, fence: { admit: () => ({ ok: true, generation: 7 }) }, recheckMs, handlers,
    admission: admissionOf(async () => { seen.asked += 1; return check(seen.asked) }) })
  await svc.listen(endpoint); t.after(async () => { await svc.close({ graceMs: 50 }); rmSync(dir, { recursive: true, force: true }) })
  const client = createIpcClient({ endpoint, role: 'worker_supervisor', expectedSid: 'S-1-5-21-1-2-3-1001', peerVerifier: OK })
  return { svc, seen, call: (x = {}) => client.request({ port: 'worker_git', op: 'worker_head', args: {}, ...x }) }
}
const handlerOf = (fn) => ({ worker_git: { worker_head: fn } })
const answered = (v) => (async () => v)
/** performance.now jumps (a blocked loop makes time pass without a tick), restored in finally */
async function withJump(fn) { const real = performance.now; let jump = 0; performance.now = () => real.call(performance) + jump; try { return await fn((ms) => { jump += ms }) } finally { performance.now = real } }
const spyIntervals = () => { const set = globalThis.setInterval; const clear = globalThis.clearInterval; const live = new Set(); globalThis.setInterval = (...a) => { const i = set(...a); live.add(i); return i }; globalThis.clearInterval = (i) => { live.delete(i); return clear(i) }; return { live, restore: () => { globalThis.setInterval = set; globalThis.clearInterval = clear } } }
const ended = (e) => e.code === 'SERVICE.ACTIVATION_ENDED'
/** the one error that a test names as a result: it becomes a value to compare (the end of the activation, or a given code), every other error stays an error */
const endedAsValue = (p, code = 'SERVICE.ACTIVATION_ENDED') => p.catch((e) => { if (e?.code === code) return { code: e.code }; throw e })

test('N1: a refusal that came after a jump of time without ticks is asked again and the operation goes on; the third refusal counts; a refusal without a jump counts at once', async (t) => {
  await withJump(async (jump) => {
    const wait = (s) => until(() => s.seen.asked >= 3)
    const a = await serve(t, { check: (n) => { if (n === 2) { jump(4000); return 'ACTIVATION.UNREADABLE' } return null }, handlers: handlerOf(async (args, ctx) => { await until(() => ctx.signal.aborted || a.seen.asked >= 3); await sleep(60); return { status: 200, body: { ran: true } } }) })
    assert.deepEqual(await endedAsValue(a.call()), { status: 200, body: { ran: true } }); assert.equal(a.seen.asked >= 3, true, 'asked again'); void wait
    const b = await serve(t, { check: (n) => { if (n >= 2) { jump(4000); return 'ACTIVATION.UNREADABLE' } return null }, handlers: handlerOf(async (args, ctx) => { await new Promise((r) => ctx.signal.addEventListener('abort', r, { once: true })); return { status: 200, body: { ran: true } } }) })
    await assert.rejects(b.call(), ended); assert.equal(b.seen.asked, 4, 'the entry question and three refusals, the third one counts')
    const e = await serve(t, { check: (n) => { if (n === 1) { jump(4000); return 'ACTIVATION.UNREADABLE' } return null }, handlers: handlerOf(async () => ({ status: 200, body: { ran: true } })) })
    assert.deepEqual(await endedAsValue(e.call(), 'SERVICE.REFUSED.INACTIVE:ACTIVATION.UNREADABLE'), { status: 200, body: { ran: true } }, 'the entry question is asked again too'); assert.equal(e.seen.asked, 2)
    const c = await serve(t, { check: (n) => (n === 2 ? 'ACTIVATION.UNREADABLE' : null), handlers: handlerOf(async (args, ctx) => { await new Promise((r) => ctx.signal.addEventListener('abort', r, { once: true })); return { status: 200, body: { ran: true } } }) })
    await assert.rejects(c.call(), ended); assert.equal(c.seen.asked, 2, 'no block: the first refusal counts')
  })
})

test('N1: an honest slow refusal (about 4 s, nothing blocked) counts at the first answer; a cancel during the second question ends the request at once and no interval stays', async (t) => {
  const spyI = spyIntervals(); t.after(spyI.restore)
  const slow = await serve(t, { check: async (n) => { if (n === 2) { await sleep(4000); return 'ACTIVATION.UNREADABLE' } return null }, handlers: handlerOf(async (args, ctx) => { await new Promise((r) => ctx.signal.addEventListener('abort', r, { once: true })); return { status: 200, body: {} } }) })
  await assert.rejects(slow.call(), ended); assert.equal(slow.seen.asked, 2)
  await withJump(async (jump) => {
    const s = await serve(t, { check: (n) => { if (n === 2) { jump(4000); return 'ACTIVATION.UNREADABLE' } return n === 3 ? new Promise(() => {}) : null }, handlers: handlerOf(async (args, ctx) => { await new Promise((r) => ctx.signal.addEventListener('abort', r, { once: true })); return { status: 200, body: {} } }) })
    const ac = new AbortController(); const p = s.call({ signal: ac.signal }); await until(() => s.seen.asked === 3); const t0 = Date.now(); ac.abort(); await assert.rejects(p, (e) => e.code === 'TRANSPORT.CANCELLED'); assert.ok(Date.now() - t0 < 2000)
    await until(() => spyI.live.size === 0, 3000); assert.equal(spyI.live.size, 0, 'no interval stays after a cancelled question')
  })
})

test('N1 recheck: no guest call starts while the question is open; one question for the timer and the call; no question while the last answer is young; an old answer is asked again', async (t) => {
  let release; let pending = null; const gate = new Promise((r) => { release = r })
  const a = await serve(t, { check: (n) => (n === 2 ? gate : null), recheckMs: 30, handlers: handlerOf(async (args, ctx) => {
    await until(() => a.seen.asked === 2); let done = false; const p = ctx.recheck().then(() => { done = true }); pending = p; await sleep(80); const during = done; release(null); await p; return { status: 200, body: { during, done, asked: a.seen.asked } } }) })
  assert.deepEqual((await a.call()).body, { during: false, done: true, asked: 2 })
  await withJump(async (jump) => {
    const b = await serve(t, { check: () => null, recheckMs: 60_000, handlers: handlerOf(async (args, ctx) => { await ctx.recheck(); const young = b.seen.asked; jump(100_000); await ctx.recheck(); return { status: 200, body: { young, old: b.seen.asked } } }) })
    assert.deepEqual((await b.call()).body, { young: 1, old: 2 })
  }); assert.ok(pending)
})

test('N1 (real block): a refusal that came because ANOTHER thing blocked the loop for more than 3 s is asked again; the operation (many guest calls) is answered, not ended', async (t) => {
  const { f, w, X } = await world(t); for (let i = 0; i < 12; i += 1) put(f, 't1', `apps/mobile/f${i}.txt`, `file ${i}\n`)
  const real = f.backend.stat; f.backend.stat = async (...a) => { await sleep(25); return real(...a) } // the capture takes a few hundred ms in real time
  let blocked = false
  const s = await serve(t, { recheckMs: 60, handlers: { worker_git: { worker_head: (a, ctx) => w.worker_git.capture_snapshot({ task_id: 't1' }, ctx) } },
    check: (n) => { if (n !== 2) return null; setImmediate(() => { block(4300); blocked = true }); return new Promise((resolve) => { const began = performance.now(); setTimeout(() => resolve(performance.now() - began > 3000 ? 'ACTIVATION.UNREADABLE' : null), 10) }) } })
  const r = await s.call(); assert.equal(blocked, true); assert.equal(r.body.files.length, 12, 'answered, not SERVICE.ACTIVATION_ENDED'); assert.ok(s.seen.asked >= 3, `asked again (${s.seen.asked})`); assert.ok(X)
})

test('N1 (real block): a RUNNING UNIT survives a block made by another operation while the record is active', async (t) => {
  const plan = { units: { nap: { argv: [process.execPath, '-e', 'setTimeout(()=>{},6000)'], cwd: '.', timeout_ms: 60_000 } } }
  const { w } = await world(t, { testPlan: plan }); let blocked = false
  const s = await serve(t, { recheckMs: 60, handlers: { worker_git: { worker_head: (a, ctx) => w.worker_tests.run_test_unit({ task_id: 't1', unit: 'nap' }, ctx) } },
    check: (n) => { if (n !== 2) return null; setImmediate(() => { block(4300); blocked = true }); return new Promise((resolve) => { const began = performance.now(); setTimeout(() => resolve(performance.now() - began > 3000 ? 'ACTIVATION.UNREADABLE' : null), 10) }) } })
  const r = await s.call(); assert.equal(blocked, true); assert.deepEqual([r.body.status, r.body.reaper.job_verified], [0, true], 'the unit ran to its end and was answered'); assert.ok(s.seen.asked >= 3)
})

test('N1: a question that was cancelled after a jump of time is not asked again; a question that never answers leaves no interval when the request is over', async (t) => {
  const spyI = spyIntervals(); t.after(spyI.restore); const hang = handlerOf(async (args, ctx) => { await new Promise((r) => ctx.signal.addEventListener('abort', r, { once: true })); return { status: 200, body: {} } })
  await withJump(async (jump) => {
    const c = await serve(t, { check: (n) => (n === 2 ? new Promise(() => {}) : null), handlers: hang }); const ac = new AbortController(); const p = c.call({ signal: ac.signal })
    await until(() => c.seen.asked === 2); jump(4000); ac.abort(); await assert.rejects(p, (e) => e.code === 'TRANSPORT.CANCELLED'); await sleep(150)
    assert.equal(c.seen.asked, 2, 'a cancelled question counts as it is: it is not asked again')
  })
  // the closing of the connection after the answer ends a question too (its own, later event): so the counter is looked at in the check phase right after the service wrote its answer (sock.end), before any close event
  const o = await serve(t, { check: (n) => (n === 2 ? new Promise(() => {}) : null), handlers: handlerOf(async () => { await until(() => o.seen.asked === 2); return { status: 200, body: { done: true } } }) })
  const end = net.Socket.prototype.end; let atAnswer = null; net.Socket.prototype.end = function (...a) { if (atAnswer === null && spyI.live.size > 0) { atAnswer = -1; setImmediate(() => { atAnswer = spyI.live.size }) } return end.apply(this, a) }
  try { assert.deepEqual(await o.call(), { status: 200, body: { done: true } }); await until(() => atAnswer !== null && atAnswer !== -1, 3000) } finally { net.Socket.prototype.end = end }
  assert.equal(atAnswer, 0, 'the question of a finished request is ended with the request, not with the later close of the connection'); await until(() => spyI.live.size === 0, 3000)
})

test('G2: an abort or a stop that arrives IN the turn or in the recheck stops the very next guest call: it does not run at all', async (t) => {
  const A = await world(t); threeFiles(A.f); const s = spy(A.f); const ac = new AbortController(); s.hooks.at = (n) => { if (n === 2) setImmediate(() => ac.abort()) }
  await assert.rejects(A.w.worker_git.capture_snapshot({ task_id: 't1' }, A.X(ac)), refused('SUPERVISOR.OPERATION_ABORTED', true)); assert.equal(s.calls.length, 2, `an abort in the turn of call 3: ${s.calls.join()}`)
  const ac2 = new AbortController(); let asked = 0; s.calls.length = 0; s.hooks.at = null
  await assert.rejects(A.w.worker_git.capture_snapshot({ task_id: 't1' }, { ...A.X(ac2), recheck: async () => { asked += 1; if (asked === 3) ac2.abort() }, young: () => !ac2.signal.aborted }), refused('SUPERVISOR.OPERATION_ABORTED', true)); assert.deepEqual([asked, s.calls.length], [3, 2], 'an abort in the recheck of call 3')
  s.calls.length = 0; asked = 0; assert.equal((await A.w.worker_git.capture_snapshot({ task_id: 't1' }, { ...A.X(), recheck: async () => { asked += 1 }, young: () => true })).body.files.length, 3, 'no abort: the full list'); assert.equal(asked, s.calls.length, 'one recheck before every guest call')
  const B = await world(t); threeFiles(B.f); const s2 = spy(B.f); let stopping = null; s2.hooks.at = (n) => { if (n === 2) setImmediate(() => { stopping = B.h.lifecycle.stop() }) }
  await assert.rejects(B.w.worker_git.capture_snapshot({ task_id: 't1' }, B.X()), refused('WORKER.STOP_IN_PROGRESS', true)); assert.equal(s2.calls.length, 2, 'a stop that began in the turn'); await stopping
})

test('G3: through the whole service no guest call starts while the question of its operation is open; an answer lets it go on, a refusal starts no call', async (t) => {
  for (const answer of [null, 'ACTIVATION.UNREADABLE']) {
    const { f, w } = await world(t); for (let i = 0; i < 12; i += 1) put(f, 't1', `apps/mobile/f${i}.txt`, `file ${i}\n`)
    const s = spy(f); s.hooks.at = async (n, k) => { if (k === 'stat') await sleep(25) }; let release; const gate = new Promise((r) => { release = r })
    const sv = await serve(t, { recheckMs: 30, check: (n) => (n === 2 ? gate : null), handlers: { worker_git: { worker_head: (a, ctx) => w.worker_git.capture_snapshot({ task_id: 't1' }, ctx) } } })
    const done = sv.call().then((r) => r, (e) => e); await until(() => sv.seen.asked === 2); await sleep(80); const held = s.calls.length; await sleep(150)
    assert.equal(s.calls.length, held, `no guest call starts while the question is open (${answer})`); release(answer); const r = await done; await sleep(100)
    if (answer === null) { assert.equal(r.body.files.length, 12, 'an answer lets the operation go on'); assert.ok(s.calls.length > held) } else { assert.equal(r.code, 'SUPERVISOR.OPERATION_ABORTED', 'the operation ends with its own abort'); assert.equal(s.calls.length, held, 'a refusal starts no call') }
  }
})

test('G14: a refusal that was noted and another error thrown afterwards by the handler: the noted refusal is the answer; without an abort the other error stays', async (t) => {
  const { f, w, X } = await world(t); threeFiles(f); const s = spy(f); const ac = new AbortController(); const plain = () => Object.assign(new Error('TEST.PLAIN'), { code: 'TEST.PLAIN' })
  // the read of the scratch index fails and the abort arrives with it: the clean-up call of the handler is refused (and swallowed there), then the handler throws its own error
  s.hooks.at = (n, k, a) => { if (a[1]?.includes('read-tree')) { ac.abort(); throw plain() } }
  await assert.rejects(w.worker_git.tree_digest_after_review({ task_id: 't1' }, X(ac)), refused('SUPERVISOR.OPERATION_ABORTED', true))
  await assert.rejects(w.worker_git.tree_digest_after_review({ task_id: 't1' }, X()), (e) => e.code === 'TEST.PLAIN' && e.certain !== true)
})

test('R2: prepare asks its first guest call BEFORE the mark: an abort during requireInstance marks nothing (certain); a unit of the same task that starts during that call refuses it (SESSION_ACTIVE, nothing marked); alone it works', async (t) => {
  const A = await world(t, { prepare: false }); const epoch = A.h.custody.epoch; const ac = new AbortController(); const rec = A.f.backend.vm.record; A.f.backend.vm.record = async () => { ac.abort(); return rec() }
  const prep = (w, x, task = 't2') => w.worker_git.prepare_worktree({ task_id: task, snapshot_ref: null, readonly: false }, x)
  await assert.rejects(prep(A.w, A.X(ac)), refused('SUPERVISOR.OPERATION_ABORTED', true)); assert.equal(A.h.custody.hosting().includes('t2'), false, 'no mark for a worktree that never existed'); assert.equal(A.h.custody.epoch, epoch); assert.equal(existsSync(A.f.worktree('t2')), false)
  A.f.backend.vm.record = rec; assert.equal((await prep(A.w, A.X())).body.ok, true, 'alone it works'); assert.ok(A.h.custody.hosting().includes('t2'))
  const B = await world(t); const s = spy(B.f); let unit = null; let marked = null
  s.hooks.at = async (n, k, a) => { if (unit === null && a[0] === B.f.worktree('t1') && a[1]?.includes('--is-inside-work-tree')) { unit = B.w.session_execution.run_unit({ ...unitArgs('x1'), prompt: 'HANG' }, B.X()).then(() => null, (e) => e); await until(() => B.h.state().active !== null); marked = B.h.custody.epoch } }
  await assert.rejects(prep(B.w, B.X(), 't1'), refused('SUPERVISOR.SESSION_ACTIVE', true)); assert.equal(B.h.custody.epoch, marked, 'the refusal marked nothing')
  s.hooks.at = null; await sleep(400); assert.equal((await B.w.worker_lifecycle.terminate_session({ execution_id: 'x1' }, B.X())).body.verified, true); await unit
})

const unitArgs = (x) => ({ task_id: 't1', execution_id: x, stage: 'implementing', model: 'claude-test', effort: null, prompt: 'LIMIT', resume: false, readonly: false, max_turns: null, timeout_ms: null })
test('H7: an abort that arrives while plan is pending starts nothing and marks nothing (certain); a stop and a finished new boot while plan is pending end the unit, never a unit on the new instance', async (t) => {
  const A = await world(t); const epoch = A.h.custody.epoch; const ac = new AbortController(); const plan = A.f.backend.plan; let spawned = 0; const sp = A.f.backend.spawnSession; A.f.backend.spawnSession = (o) => { spawned += 1; return sp(o) }
  A.f.backend.plan = async (o) => { ac.abort(); return plan(o) }
  await assert.rejects(A.w.session_execution.run_unit(unitArgs('x1'), A.X(ac)), refused('SUPERVISOR.OPERATION_ABORTED', true)); assert.deepEqual([spawned, A.h.custody.epoch, A.h.state().active], [0, epoch, null])
  A.f.backend.plan = plan; assert.equal((await A.w.session_execution.run_unit(unitArgs('x2'), A.X())).body.unit_status, 'unit_limit'); assert.equal(spawned, 1, 'without the abort the unit starts')
  const B = await world(t); const claim = { base_sha: B.p.base_sha, head_sha: null, worker_head_sha: null, snapshot_digest: null, checkpoint_digest: null, commits: null, scope: SCOPE }
  assert.equal((await B.w.worker_git.confirm_preserved({ task_id: 't1', preservation: claim }, B.X())).body.preserved, true, 'preserved: the next boot is allowed')
  let go; const gate = new Promise((r) => { go = r }); let held = false; let spawned2 = 0; const plan2 = B.f.backend.plan; const sp2 = B.f.backend.spawnSession; B.f.backend.spawnSession = (o) => { spawned2 += 1; return sp2(o) }
  B.f.backend.plan = async (o) => { held = true; await gate; return plan2(o) }
  const run = B.w.session_execution.run_unit(unitArgs('x3'), B.X()).then(() => null, (e) => e); await until(() => held)
  assert.equal((await B.w.worker_lifecycle.stop_worker({}, B.X())).body.verified, true); assert.equal((await B.w.worker_lifecycle.ensure_worker({ task_id: 't1' }, B.X())).body.ok, true); const inst = B.h.state().instance; go()
  const e = await run; assert.deepEqual([e?.code, e?.certain === true], ['SUPERVISOR.SESSION_ENDED', true]); assert.deepEqual([spawned2, B.h.state().active, B.h.state().instance], [0, null, inst])
})

test('I2: a test run that starts during the judgement of a replacement restore refuses it (SESSION_ACTIVE) before its package is consumed; the same package then restores; the scratch index names have their shape', async (t) => {
  const plan = { units: { long: { argv: [process.execPath, '-e', 'setTimeout(()=>{},30000)'], cwd: '.', timeout_ms: 60_000 } } }
  const { f, h, w, X } = await world(t, { testPlan: plan }); const names = []; const rm = f.backend.remove; f.backend.remove = async (file) => { names.push(path.basename(file)); return rm(file) }
  const main = f.git(f.mirror, ['rev-parse', 'refs/heads/main']).stdout.toString().trim(); const files = [{ path: 'apps/mobile/new.txt', mode: '100644', content: Buffer.from('brand new\n') }]; const cp = 'b'.repeat(64)
  const digest = snapshotDigestOf({ base_sha: main, head_sha: null, files: partitionFiles(files, SCOPE).safe, scope: SCOPE }).digest
  const ref = { checkpoint_digest: cp, snapshot_digest: digest, base_sha: main, head_sha: null, worker_head_sha: null, commits: null, vm_instance_id: h.state().instance, scope: SCOPE }
  const pk = buildRestorePackage({ task_id: 't5', checkpoint_digest: cp, files, commits: null }); assert.equal(pk.ok, true)
  for (let i = 0; i < pk.chunks.length; i += 1) await w.worker_git.put_restore_chunk({ task_id: 't5', checkpoint_digest: cp, package_sha256: pk.sha256, index: i, total: pk.chunks.length, chunk_b64: pk.chunks[i] }, X())
  const args = { task_id: 't5', ref, package: { sha256: pk.sha256, bytes: pk.bytes, chunks: pk.chunks.length } }; const s = spy(f); const ac = new AbortController(); let tests = null
  s.hooks.at = async (n, k, a) => { if (tests === null && a[0] === f.worktree('t5') && a[1]?.includes('--is-inside-work-tree')) { tests = w.worker_tests.run_test_unit({ task_id: 't1', unit: 'long' }, X(ac)).catch((e) => e); await until(() => h.state().tests_active) } }
  await assert.rejects(w.worker_git.restore_replacement(args, X()), refused('SUPERVISOR.SESSION_ACTIVE', true)); assert.equal(existsSync(f.worktree('t5')), false, 'nothing was written')
  ac.abort(); await tests; await until(() => !h.state().tests_active, 20_000); s.hooks.at = null; names.length = 0
  const r = (await w.worker_git.restore_replacement(args, X())).body; assert.equal(r.ok, true, `the package was not consumed by the refusal: ${JSON.stringify(r)}`); assert.equal(readFileSync(path.join(f.worktree('t5'), 'apps/mobile/new.txt'), 'utf8'), 'brand new\n')
  indexNamesOk(names, 2) // N5: the index of writePackageFiles and those of changedVsHead
})

// ---- fix round 2 (T1 to T4)
/**
 * T1: a reservation or a mark must not follow a blocking call directly. The end of the record is made visible ONLY in the recheck directly before the step (after the last guest call): the first run (no end) counts the
 * rechecks and the guest calls up to the first mark (custody.register / dirtyAll, or the second job of a test run), the second run ends the record exactly in the last of those rechecks. Every guest call before the step
 * ran, so the refusal comes from the check itself; nothing started and (when certain) nothing was marked.
 */
async function atCheckpoint(build, { certain = true, secondJob = false } = {}) {
  // Y4/Y8(4): `gapAt` = the answer is NOT young at the step itself, in the stretch right after the check number gapAt (the block of another operation landed in the microtask gap); the second young() call after that recheck is
  // the one of the step (the first is the guard's own, inside the checkpoint). `gapAbort` = the end of the record becomes visible exactly there (young is false because of the abort).
  const probe = async (abortAt, gapAt = null, gapAbort = false) => {
    const W = await build(); const s = spy(W.f); const ac = new AbortController(); const st = { n: 0, since: 0, gapDone: false, at: null, callsAt: null, jobs: 0, epoch0: W.h.custody.epoch, started: 0 }
    const hit = () => { if (st.at === null) { st.at = st.n; st.callsAt = s.calls.length } }
    if (!secondJob) for (const k of ['register', 'dirtyAll']) { const real = W.h.custody[k].bind(W.h.custody); W.h.custody[k] = (...a) => { hit(); return real(...a) } }
    for (const k of ['spawnSession', 'runInJob']) { const real = W.f.backend[k]; W.f.backend[k] = (...a) => { st.started += 1; if (secondJob && k === 'runInJob') { st.jobs += 1; if (st.jobs === 2) hit() } return real(...a) } }
    const young = () => { st.since += 1; if (gapAt !== null && !st.gapDone && st.n === gapAt && st.since === 2) { st.gapDone = true; if (gapAbort) ac.abort(); return false } return !ac.signal.aborted }
    const ctx = { ...W.X(ac), recheck: async () => { st.n += 1; st.since = 0; if (st.n === abortAt) ac.abort() }, young }
    const out = await W.run(ctx).then((r) => ({ r }), (e) => ({ e })); return { W, s, st, out }
  }
  const free = await probe(null); assert.ok(free.out.r, `without an end the call works (${free.out.e?.code})`); assert.ok(free.st.at >= 1, 'a check came directly before the step')
  const cut = await probe(free.st.at); assert.ok(cut.out.e, 'the end seen at that check refuses'); assert.deepEqual([cut.out.e.code, cut.out.e.certain === true], ['SUPERVISOR.OPERATION_ABORTED', certain])
  assert.equal(cut.s.calls.length, free.st.callsAt, 'every guest call before the step ran: the refusal came from the check itself'); if (certain) assert.equal(cut.W.h.custody.epoch, cut.st.epoch0, 'nothing was marked')
  // Y4/Y8(4): a block that lands in the gap between the check and the step. An answer that is old at the step is asked again (one more recheck, the same result as without the block); when the end becomes visible in that
  // second check, or the abort itself is what makes the answer not young at the step, nothing starts and (when certain) nothing is marked.
  const gap = await probe(null, free.st.at); assert.ok(gap.out.r, `a block in the gap alone changes nothing (${gap.out.e?.code})`); assert.equal(gap.st.n, free.st.n + 1, 'the answer was asked again at the step'); assert.equal(gap.st.started, free.st.started)
  for (const [name, c] of [['end in the second check', await probe(free.st.at + 1, free.st.at)], ['abort in the gap', await probe(null, free.st.at, true)]]) {
    assert.ok(c.out.e, `${name}: refuses`); assert.deepEqual([c.out.e.code, c.out.e.certain === true], ['SUPERVISOR.OPERATION_ABORTED', certain], name); assert.equal(c.s.calls.length, free.st.callsAt, `${name}: every guest call before the step ran`)
    assert.equal(c.st.started, cut.st.started, `${name}: nothing started`); if (certain) assert.equal(c.W.h.custody.epoch, c.st.epoch0, `${name}: nothing was marked`)
  }
  return { free, cut }
}
const reviewArgs = { task_id: 't1', execution_id: 'r1', stage: 'independent_review', model: 'claude-test', effort: null, prompt: 'review', resume: false, readonly: true, max_turns: null, timeout_ms: null }

test('T1 a, b: a unit (work and review) starts only after a check directly before its reservation; the end seen only there starts nothing and marks nothing', async (t) => {
  const work = await atCheckpoint(async () => { const W = await world(t); return { ...W, run: (ctx) => W.w.session_execution.run_unit(unitArgs('x1'), ctx) } })
  assert.equal(work.free.st.started, 1, 'the unit starts without the end'); assert.equal(work.cut.st.started, 0, 'no session started'); assert.equal(work.cut.W.h.state().active, null)
  const review = await atCheckpoint(async () => { const W = await world(t); return { ...W, run: (ctx) => W.h.review_supervisor.review_execution.run_review_unit(reviewArgs, ctx) } })
  assert.ok(review.free.st.callsAt >= 2, 'a review reads the work state with guest calls first'); assert.equal(review.cut.st.started, 0, 'no review session started'); assert.equal(review.cut.W.h.state().active, null)
})

test('T1 c, d: a test run starts only after a check directly before its reservation; a run of several units checks before every unit but the first (uncertain, the next unit never runs, the tests are released)', async (t) => {
  const quick = { argv: [process.execPath, '-e', '0'], cwd: '.', timeout_ms: 60_000 }
  const one = await atCheckpoint(async () => { const W = await world(t, { testPlan: { units: { u1: quick } } }); return { ...W, run: (ctx) => W.w.worker_tests.run_test_unit({ task_id: 't1', unit: 'u1' }, ctx) } })
  assert.equal(one.free.st.started, 1); assert.equal(one.cut.st.started, 0, 'no test command started'); assert.equal(one.cut.W.h.state().tests_active, false)
  const many = await atCheckpoint(async () => { const W = await world(t, { testPlan: { units: { u1: quick, u2: quick } } }); return { ...W, run: (ctx) => W.w.worker_tests.run_tests({ task_id: 't1' }, ctx) } }, { certain: false, secondJob: true })
  assert.equal(many.free.st.started, 2, 'both units run without the end'); assert.equal(many.cut.st.started, 1, 'the next unit never ran'); assert.equal(many.cut.W.h.state().tests_active, false, 'the tests are released')
  assert.ok(many.cut.W.h.custody.epoch > many.cut.st.epoch0, 'the first unit marked the worktrees: the refusal is not certain')
})

/** an in-place restore of t1 (a snapshot reference, a stray file to converge away) and a replacement restore of t5 (a package of one file); both built on a fresh world */
async function inPlaceBuild(t) {
  const W = await world(t); const { f, h, w, p } = W; put(f, 't1', 'apps/mobile/new.txt', 'brand new\n'); put(f, 't1', 'docs/extra.txt', 'to be converged away\n')
  const files = [{ path: 'apps/mobile/new.txt', mode: '100644', content: Buffer.from('brand new\n') }]; const digest = snapshotDigestOf({ base_sha: p.base_sha, head_sha: null, files: partitionFiles(files, SCOPE).safe, scope: SCOPE }).digest
  const ref = { checkpoint_digest: 'a'.repeat(64), snapshot_digest: digest, base_sha: p.base_sha, head_sha: null, worker_head_sha: null, vm_instance_id: h.state().instance, scope: SCOPE }
  return { ...W, ref, run: (ctx) => w.worker_git.prepare_worktree({ task_id: 't1', snapshot_ref: ref, readonly: false }, ctx) }
}
async function replacementBuild(t) {
  const W = await world(t); const { f, h, w, X } = W; const main = f.git(f.mirror, ['rev-parse', 'refs/heads/main']).stdout.toString().trim(); const cp = 'b'.repeat(64)
  const files = [{ path: 'apps/mobile/new.txt', mode: '100644', content: Buffer.from('brand new\n') }]; const digest = snapshotDigestOf({ base_sha: main, head_sha: null, files: partitionFiles(files, SCOPE).safe, scope: SCOPE }).digest
  const ref = { checkpoint_digest: cp, snapshot_digest: digest, base_sha: main, head_sha: null, worker_head_sha: null, commits: null, vm_instance_id: h.state().instance, scope: SCOPE }
  const pk = buildRestorePackage({ task_id: 't5', checkpoint_digest: cp, files, commits: null }); assert.equal(pk.ok, true)
  for (let i = 0; i < pk.chunks.length; i += 1) await w.worker_git.put_restore_chunk({ task_id: 't5', checkpoint_digest: cp, package_sha256: pk.sha256, index: i, total: pk.chunks.length, chunk_b64: pk.chunks[i] }, X())
  const args = { task_id: 't5', ref, package: { sha256: pk.sha256, bytes: pk.bytes, chunks: pk.chunks.length } }
  return { ...W, args, run: (ctx) => w.worker_git.restore_replacement(args, ctx) }
}
const prep = (w, x, task) => w.worker_git.prepare_worktree({ task_id: task, snapshot_ref: null, readonly: false }, x)
/** the one refusal that a test names as a result: a task that is still marked as changing answers SESSION_ACTIVE; it becomes a value to compare, every other error stays an error */
const okOrActive = (p) => p.then((r) => r.body.ok, (e) => { if (e?.code === 'SUPERVISOR.SESSION_ACTIVE') return e.code; throw e })

test('T1 e, f, g: a prepare, an in-place restore and a replacement restore mark their worktree only after a check directly before the mark; the end seen only there changes nothing', async (t) => {
  const e = await atCheckpoint(async () => { const W = await world(t, { prepare: false }); return { ...W, run: (ctx) => prep(W.w, ctx, 't2') } })
  assert.equal(e.free.st.callsAt, 2, 'present() of a missing worktree is two guest calls before the mark: git, then the stat of the directory (L1 A3)'); assert.equal(e.cut.W.h.custody.hosting().includes('t2'), false, 'no mark for a worktree that never existed'); assert.equal(existsSync(e.cut.W.f.worktree('t2')), false)
  const f = await atCheckpoint(() => inPlaceBuild(t)); assert.ok(f.free.st.callsAt > 3, 'the judgement is many guest calls'); assert.ok(existsSync(path.join(f.cut.W.f.worktree('t1'), 'docs/extra.txt')), 'nothing was converged away')
  assert.equal(existsSync(path.join(f.free.W.f.worktree('t1'), 'docs/extra.txt')), false, 'without the end the restore converges')
  assert.equal(await okOrActive(prep(f.free.W.w, f.free.W.X(), 't1')), true, 'a finished restore leaves its task free for the next prepare')
  const g = await atCheckpoint(() => replacementBuild(t)); assert.equal(g.free.st.callsAt, 2, 'present() of a missing worktree is two guest calls before the mark: git, then the stat of the directory (L1 A3)'); assert.equal(existsSync(g.cut.W.f.worktree('t5')), false, 'nothing was written')
  assert.equal(await okOrActive(g.cut.W.run(g.cut.W.X())), true, 'the package was not consumed by the refusal'); assert.equal(await okOrActive(prep(g.free.W.w, g.free.W.X(), 't5')), true, 'a finished restore leaves its task free for the next prepare')
})

test('T1 through the whole service: present() takes 120 s (a jump of time) and the admission then refuses: no test starts; the same call without the jump starts it', async (t) => {
  const plan = { units: { u: { argv: [process.execPath, '-e', '0'], cwd: '.', timeout_ms: 60_000 } } }
  for (const jumped of [true, false]) {
    const { f, h, w } = await world(t, { testPlan: plan }); let jobs = 0; const rj = f.backend.runInJob; f.backend.runInJob = (...a) => { jobs += 1; return rj(...a) }
    await withJump(async (jump) => {
      const s = spy(f); s.hooks.at = (n, k, a) => { if (jumped && a[1]?.includes('--is-inside-work-tree')) jump(120_000) }
      const sv = await serve(t, { recheckMs: 60_000, check: (n) => (jumped && n >= 2 ? 'ACTIVATION.UNREADABLE' : null), handlers: { worker_git: { worker_head: (a, ctx) => w.worker_tests.run_test_unit({ task_id: 't1', unit: 'u' }, ctx) } } })
      const r = await sv.call().then((x) => x, (e) => e)
      if (jumped) { assert.ok(['SUPERVISOR.OPERATION_ABORTED', 'SERVICE.ACTIVATION_ENDED'].includes(r.code), `${r.code}`); assert.deepEqual([jobs, h.state().tests_active], [0, false], 'no test started') } else { assert.equal(r.status, 200); assert.equal(jobs, 1) }
    })
  }
})

test('T2: a second prepare of a task whose worktree is being built is refused (SESSION_ACTIVE, certain); the first places a worktree WITH its base; another task works at the same time; the second works after the end of the first', async (t) => {
  const { f, w, X } = await world(t, { prepare: false }); const s = spy(f); let seen = false; let second = null; let other = null
  s.hooks.at = async (n, k, a) => { if (!seen && a[1]?.includes('checkout')) { seen = true; second = await prep(w, X(), 't2').then(() => null, (e) => e); other = await prep(w, X(), 't3').then((r) => r.body, (e) => e) } } // between the checkout and the move of the first
  let firstError = null; const first = await prep(w, X(), 't2').then((r) => r.body, (e) => { if (e?.code !== 'GIT.COMMAND_FAILED') throw e; firstError = e; return { ok: false } }); assert.ok(seen) // only the failed git command that a second prepare of the same task causes is held back so that the refusal of the second is judged first; any other error is thrown at once
  assert.deepEqual([second?.code, second?.certain === true], ['SUPERVISOR.SESSION_ACTIVE', true], 'the second prepare of the same task is refused'); assert.equal(other?.ok, true, 'another task is never refused by it')
  if (firstError) throw firstError // an error of the first prepare itself stays an error; what it did to the second one is judged before it
  assert.equal(first.ok, true)
  const main = f.git(f.mirror, ['rev-parse', 'refs/heads/main']).stdout.toString().trim(); assert.equal(f.git(f.worktree('t2'), ['rev-parse', 'refs/dh3/base']).stdout.toString().trim(), main, 'the placed worktree has its base')
  assert.equal(existsSync(f.backend.paths.worktree('t2\n#prepare-staging')), false); s.hooks.at = null; assert.equal(await okOrActive(prep(w, X(), 't2')), true, 'after the end of the first the second works')
})

test('T3: the candidate write on the host is the last backend call of derive: an end during it is no refusal; an end before it stops it as a certain refusal with nothing kept', async (t) => {
  const derive = (w, x) => w.worker_git.derive_candidate({ task_id: 't1' }, x)
  const A = await world(t); put(A.f, 't1', 'feature.txt', 'feature\n'); A.f.git(A.f.worktree('t1'), ['add', '-A']); A.f.git(A.f.worktree('t1'), ['commit', '-q', '-m', 'work'])
  const ac = new AbortController(); const keep = A.f.backend.keepCandidate; A.f.backend.keepCandidate = async (o) => { const r = await keep(o); ac.abort(); return r }
  const r = await derive(A.w, A.X(ac)); assert.equal(r.body.ok, true, 'the write was the last call: the answer stands'); assert.equal(A.f.kept.size, 1)
  const B = await world(t); put(B.f, 't1', 'feature.txt', 'feature\n'); B.f.git(B.f.worktree('t1'), ['add', '-A']); B.f.git(B.f.worktree('t1'), ['commit', '-q', '-m', 'work'])
  const s = spy(B.f); const ac2 = new AbortController(); s.hooks.at = (n, k, a) => { if (a[1]?.some?.((x) => String(x).endsWith('^{tree}'))) ac2.abort() }
  await assert.rejects(derive(B.w, B.X(ac2)), refused('SUPERVISOR.OPERATION_ABORTED', true)); assert.equal(B.f.kept.size, 0, 'nothing was kept')
})

test('T4: a backend member that is no function and is not exempt is refused when the handlers are created; the data members of the real backend (vm, paths) are not', async (t) => {
  const f = inertWorker(); t.after(() => f.close())
  assert.throws(() => createSupervisorHandlers({ authority: f.authority, backend: { ...f.backend, notes: 'data' }, testPlan: TEST_PLAN, custody: f.custody() }), (e) => e.code === 'SUPERVISOR.BACKEND_MEMBER_UNGUARDED' && e.certain === true)
  assert.doesNotThrow(() => createSupervisorHandlers({ authority: f.authority, backend: { ...f.backend }, testPlan: TEST_PLAN, custody: f.custody() }))
})

test('N3 (test run): an end that becomes visible in the microtask gap right after the check is still seen by the reservation step (nothing marked); without it the run starts', async (t) => {
  const plan = { units: { u: { argv: [process.execPath, '-e', '0'], cwd: '.', timeout_ms: 60_000 } } }
  const run = async (flipAt) => { // a signal whose `aborted` is read by every gate and by the reservation step; the end becomes visible in a microtask queued by the read number `flipAt`
    const W = await world(t, { testPlan: plan }); let reads = 0; let ended = false; let readsAtPresent = null; const epoch0 = W.h.custody.epoch
    const git = W.f.backend.git; W.f.backend.git = async (cwd, a, o) => { if (a.includes('--is-inside-work-tree')) readsAtPresent = reads; return git(cwd, a, o) } // the last guest call before the check: two gate reads of its own
    const signal = { get aborted() { reads += 1; if (reads === flipAt) queueMicrotask(() => { ended = true }); return ended }, addEventListener() {}, removeEventListener() {} }
    const out = await W.w.worker_tests.run_test_unit({ task_id: 't1', unit: 'u' }, { signal, generation: 1 }).then((r) => ({ r }), (e) => ({ e })); return { W, out, readsAtPresent, epoch0 }
  }
  const free = await run(null); assert.equal(free.out.r?.status, 200); assert.ok(free.readsAtPresent >= 1)
  const cut = await run(free.readsAtPresent + 2) // the second gate read of the check that follows present(): the next read is the reservation step's own
  assert.deepEqual([cut.out.e?.code, cut.out.e?.certain === true], ['SUPERVISOR.OPERATION_ABORTED', true]); assert.equal(cut.W.h.custody.epoch, cut.epoch0, 'nothing marked'); assert.equal(cut.W.h.state().tests_active, false)
})

test('N3 (whole test run): an end that becomes visible in the microtask gap right after the check is still seen by the reservation step (nothing marked); without it the whole run starts', async (t) => {
  const plan = { units: { u: { argv: [process.execPath, '-e', '0'], cwd: '.', timeout_ms: 60_000 } } }
  const run = async (flipAt) => { // the same signal as above, but through run_tests: the reservation of the whole run gets the signal of the request too
    const W = await world(t, { testPlan: plan }); let reads = 0; let ended = false; let readsAtPresent = null; const epoch0 = W.h.custody.epoch
    const git = W.f.backend.git; W.f.backend.git = async (cwd, a, o) => { if (a.includes('--is-inside-work-tree')) readsAtPresent = reads; return git(cwd, a, o) }
    const signal = { get aborted() { reads += 1; if (reads === flipAt) queueMicrotask(() => { ended = true }); return ended }, addEventListener() {}, removeEventListener() {} }
    const out = await W.w.worker_tests.run_tests({ task_id: 't1' }, { signal, generation: 1 }).then((r) => ({ r }), (e) => ({ e })); return { W, out, readsAtPresent, epoch0 }
  }
  const free = await run(null); assert.equal(free.out.r?.status, 200); assert.ok(free.readsAtPresent >= 1)
  const cut = await run(free.readsAtPresent + 2)
  assert.deepEqual([cut.out.e?.code, cut.out.e?.certain === true], ['SUPERVISOR.OPERATION_ABORTED', true]); assert.equal(cut.W.h.custody.epoch, cut.epoch0, 'nothing marked'); assert.equal(cut.W.h.state().tests_active, false)
})

test('N4 (unit and effect): a unit that takes its slot, or another task\'s prepare that marks its worktree, during the judgement of an in-place restore refuses the restore (SESSION_ACTIVE) and nothing is changed', async (t) => {
  const setup = async () => {
    const W = await world(t); put(W.f, 't1', 'apps/mobile/new.txt', 'brand new\n'); put(W.f, 't1', 'docs/extra.txt', 'to be converged away\n')
    const files = [{ path: 'apps/mobile/new.txt', mode: '100644', content: Buffer.from('brand new\n') }]; const digest = snapshotDigestOf({ base_sha: W.p.base_sha, head_sha: null, files: partitionFiles(files, SCOPE).safe, scope: SCOPE }).digest
    const ref = { checkpoint_digest: 'a'.repeat(64), snapshot_digest: digest, base_sha: W.p.base_sha, head_sha: null, worker_head_sha: null, vm_instance_id: W.h.state().instance, scope: SCOPE }
    return { ...W, restore: () => W.w.worker_git.prepare_worktree({ task_id: 't1', snapshot_ref: ref, readonly: false }, W.X()), status: () => W.f.git(W.f.worktree('t1'), ['status', '--porcelain', '-uall']).stdout.toString() }
  }
  { // a unit of the same task takes the slot while the restore judges
    const A = await setup(); const s = spy(A.f); let unit = null; let first = true; let spawned = 0; const sp = A.f.backend.spawnSession; A.f.backend.spawnSession = async (o) => { const r = await sp(o); setImmediate(() => { spawned += 1 }); return r } // counted one turn after the session exists, when the supervisor holds its job
    s.hooks.at = async (n, k) => { if (k === 'stat' && first) { first = false; unit = A.w.session_execution.run_unit({ ...unitArgs('x1'), prompt: 'HANG' }, A.X()).then(() => null, (e) => e); await until(() => A.h.state().active !== null) } }
    const before = A.status(); await assert.rejects(A.restore(), refused('SUPERVISOR.SESSION_ACTIVE', true)); assert.equal(first, false, 'the unit really started inside the judgement'); assert.equal(A.status(), before, 'nothing changed'); assert.ok(existsSync(path.join(A.f.worktree('t1'), 'docs/extra.txt')))
    s.hooks.at = null; await until(() => spawned >= 1) /* the unit has really started its session before it is ended (a state, not a time) */; assert.equal((await A.w.worker_lifecycle.terminate_session({ execution_id: 'x1' }, A.X())).body.verified, true); await unit
  }
  { // another task's prepare has marked its worktree and is still building while the restore judges
    const B = await setup(); const s = spy(B.f); let phase = 0; let other = null; let release; const held = new Promise((r) => { release = r })
    s.hooks.at = async (n, k) => { if (phase === 0 && k === 'stat') { phase = 1; other = B.w.worker_git.prepare_worktree({ task_id: 't2', snapshot_ref: null, readonly: false }, B.X()).then((r) => r.body.ok, (e) => e); await until(() => phase === 2); return }; if (phase === 1 && B.h.custody.hosting().includes('t2')) { phase = 2; await held } }
    const before = B.status(); await assert.rejects(B.restore(), refused('SUPERVISOR.SESSION_ACTIVE', true)); assert.equal(phase, 2, 'the other prepare really held its mark inside the judgement'); assert.equal(B.status(), before, 'nothing changed'); assert.ok(existsSync(path.join(B.f.worktree('t1'), 'docs/extra.txt')))
    release(); assert.equal(await other, true, 'the other prepare ends normally'); s.hooks.at = null; assert.equal((await B.restore()).body.ok, true, 'alone, the restore converges')
  }
})

test('T2 restores: while an in-place restore or a replacement restore of a task runs after its mark, a prepare of that task is refused (SESSION_ACTIVE, certain, nothing marked by it), a prepare of another task works, and the restore ends ok', async (t) => {
  const during = async (W, task, other, pattern) => { // the first guest call whose arguments name `pattern`, made after the mark of the restore
    const s = spy(W.f); const seen = { first: null, other: null, epochs: null }; let once = false
    s.hooks.at = async (n, k, a) => { if (!once && a[1]?.includes(pattern)) { once = true; const e0 = W.h.custody.epoch; seen.first = await prep(W.w, W.X(), task).then(() => null, (e) => e); seen.epochs = [e0, W.h.custody.epoch]; seen.other = await prep(W.w, W.X(), other).then((r) => r.body, (e) => e) } }
    const r = await W.run(W.X()); s.hooks.at = null; assert.ok(once, `the hook ran (${pattern})`); return { r, seen }
  }
  const A = await inPlaceBuild(t); const a = await during(A, 't1', 't6', 'clean')
  assert.deepEqual([a.seen.first?.code, a.seen.first?.certain === true], ['SUPERVISOR.SESSION_ACTIVE', true], 'a prepare of the task being restored in place'); assert.equal(a.seen.epochs[0], a.seen.epochs[1], 'it marked nothing'); assert.equal(a.seen.other?.ok, true, 'another task works')
  assert.equal(a.r.body.ok, true, 'the restore ends ok'); assert.equal(existsSync(path.join(A.f.worktree('t1'), 'docs/extra.txt')), false); assert.equal(readFileSync(path.join(A.f.worktree('t1'), 'apps/mobile/new.txt'), 'utf8'), 'brand new\n')
  const B = await replacementBuild(t); const b = await during(B, 't5', 't6', 'checkout')
  assert.deepEqual([b.seen.first?.code, b.seen.first?.certain === true], ['SUPERVISOR.SESSION_ACTIVE', true], 'a prepare of the task being restored by replacement'); assert.equal(b.seen.epochs[0], b.seen.epochs[1], 'it marked nothing'); assert.equal(b.seen.other?.ok, true, 'another task works')
  assert.equal(b.r.body.ok, true, 'the restore ends ok'); assert.equal(readFileSync(path.join(B.f.worktree('t5'), 'apps/mobile/new.txt'), 'utf8'), 'brand new\n')
})

// ---- 5h B-3 fix round 3 (Y1 to Y8): an answer that was young when it came in can be old when the next step is reached, because ANOTHER operation's blocking call ran in between (no timer runs meanwhile)
const quickPlan = { units: { u: { argv: [process.execPath, '-e', '0'], cwd: '.', timeout_ms: 60_000 } } }
/**
 * Two requests (A, B) of ONE service wait for the same question (the same store read) and go on in the same round; the first guest call after that blocks the loop for 120 s (a jump of time), as a guest command does.
 * `active` = the record stays active; `blockEvery` = every later guest call blocks that long too (both operations block); `cancelA` = after the block the question hangs, and A is cancelled while it waits.
 * A is a test run (the job start is its step) or a capture (`aTest: false`); B is a capture. `run.started` = the age of A's last answer when A's job started (null = it never started).
 */
async function raced(t, { first = 'A', active = true, aTest = true, blockEvery = 0, recheckMs = 60_000, cancelA = false } = {}) {
  const { f, h, w } = await world(t, { testPlan: quickPlan }); threeFiles(f); const run = { started: null, after: [], blockAsked: null, epoch0: h.custody.epoch, errA: null, jobs: 0 }; let sv; let res
  await withJump(async (jump) => {
    let phase = 'entry'; let releaseQ; const shared = new Promise((r) => { releaseQ = r }); let lastAnswer = null; const inside = { A: null, B: null }
    const rj = f.backend.runInJob; f.backend.runInJob = (...a) => { run.jobs += 1; run.started = performance.now() - lastAnswer; return rj(...a) }
    const s = spy(f)
    s.hooks.at = (n, k, a) => {
      if (phase === 'entry' && a[1]?.includes?.('--is-inside-work-tree')) { const who = inside.A === null ? 'A' : 'B'; return new Promise((r) => { inside[who] = r }) }
      if (phase === 'shared') { phase = 'over'; run.blockAsked = sv.seen.asked; jump(120_000) } else if (phase === 'over') { run.after.push(sv.seen.asked - run.blockAsked); if (blockEvery) jump(blockEvery) }
    }
    const check = () => {
      if (phase === 'entry') return null
      if (phase === 'asking') return shared.then(() => { lastAnswer = performance.now(); return null })
      if (cancelA && phase === 'over') return new Promise(() => {})
      lastAnswer = performance.now(); return active ? null : 'ACTIVATION.NOT_ACTIVE'
    }
    const asA = async (a, ctx) => { try { return await (aTest ? w.worker_tests.run_test_unit({ task_id: 't1', unit: 'u' }, ctx) : w.worker_git.capture_snapshot({ task_id: 't1' }, ctx)) } catch (e) { run.errA = e; throw e } }
    sv = await serve(t, { recheckMs, check, handlers: { worker_git: { worker_head: asA, capture_snapshot: (a, ctx) => w.worker_git.capture_snapshot({ task_id: 't1' }, ctx) } } })
    const acA = new AbortController()
    const A = sv.call({ signal: acA.signal }).then((x) => x, (e) => e); await until(() => inside.A !== null)
    const B = sv.call({ op: 'capture_snapshot', args: {} }).then((x) => x, (e) => e); await until(() => inside.B !== null)
    phase = 'asking'; jump(recheckMs + 1000); const order = first === 'A' ? ['A', 'B'] : ['B', 'A']
    inside[order[0]](); await until(() => sv.seen.asked === 3); inside[order[1]](); await until(() => sv.seen.asked === 4)
    phase = 'shared'; releaseQ()
    if (cancelA) {
      await until(() => run.blockAsked !== null && sv.seen.asked >= run.blockAsked + 2); acA.abort(); res = { ra: await A }; await until(() => sv.svc.inflight() === 1)
      assert.equal(await Promise.race([B, sleep(50).then(() => 'waiting')]), 'waiting', 'B still waits for its question'); return
    }
    const [ra, rb] = await Promise.all([A, B]); res = { ra, rb }
  })
  return { f, h, sv, run, ...res }
}

for (const first of ['A', 'B'])
  test(`Y1 a block of another operation in the gap (${first} asks first): the record ended meanwhile = A starts no test and marks nothing; the record still active = A starts only with an answer younger than recheckMs, after it asked again`, async (t) => {
  const end = await raced(t, { first, active: false })
  assert.equal(end.ra.code, 'SUPERVISOR.OPERATION_ABORTED', JSON.stringify(end.ra)); /* a thrown error keeps its own code */ assert.equal(end.run.jobs, 0, 'no test started'); assert.equal(end.h.custody.epoch, end.run.epoch0, 'nothing was marked'); assert.equal(end.h.state().tests_active, false)
  assert.deepEqual([end.run.errA?.code, end.run.errA?.certain], ['SUPERVISOR.OPERATION_ABORTED', true])
  const live = await raced(t, { first, active: true })
  assert.equal(live.ra.status, 200, JSON.stringify(live.ra)); assert.equal(live.run.jobs, 1); assert.ok(live.run.started < 60_000, `A's job started with an answer ${Math.round(live.run.started)} ms old`); assert.ok(live.sv.seen.asked > live.run.blockAsked, 'A asked again after the block'); assert.equal(live.rb.status, 200)
})

test('Y8(3) a guest call against a guest call: the first guest call after another operation blocked is preceded by a new question; both operations are answered while the record is active, both ended when it is not', async (t) => {
  const r = await raced(t, { aTest: false, active: true })
  assert.deepEqual([r.ra.status, r.rb.status], [200, 200]); assert.ok(r.run.after.length > 0 && r.run.after[0] >= 1, `asked again before the next call: ${r.run.after.slice(0, 5)}`)
  const e = await raced(t, { aTest: false, active: false }); assert.deepEqual([e.ra.code, e.rb.code], ['SUPERVISOR.OPERATION_ABORTED', 'SUPERVISOR.OPERATION_ABORTED'])
})

test('Y8(7) progress: two operations whose guest calls BOTH block (every call longer than recheckMs) are both answered while the record is active, with a question before every call', async (t) => {
  const r = await raced(t, { aTest: false, blockEvery: 6_000, recheckMs: 5_000 })
  assert.deepEqual([r.ra.status, r.rb.status], [200, 200]); assert.ok(new Set(r.run.after).size >= 3, `questions kept coming: ${r.run.after.slice(0, 8)}`)
})

test('Y8(7) a cancel of A while it waits behind the questions of a blocking operation ends it: certain, no test started, nothing marked', async (t) => {
  const r = await raced(t, { cancelA: true })
  assert.equal(r.ra.code, 'TRANSPORT.CANCELLED'); await until(() => r.run.errA !== null); assert.deepEqual([r.run.errA.code, r.run.errA.certain === true], ['SUPERVISOR.OPERATION_ABORTED', true]); assert.equal(r.run.jobs, 0); assert.equal(r.h.custody.epoch, r.run.epoch0); assert.equal(r.h.state().tests_active, false)
})

test('Y2 young(): true right after an answer, false when the answer is old, false after an abort even with a young answer; recheck() makes it true again', async (t) => {
  await withJump(async (jump) => {
    const seen = {}
    const a = await serve(t, { check: () => null, recheckMs: 60_000, handlers: handlerOf(async (args, ctx) => {
      seen.fresh = ctx.young(); jump(100_000); seen.old = ctx.young(); await ctx.recheck(); seen.again = ctx.young()
      await new Promise((r) => ctx.signal.addEventListener('abort', r, { once: true })); seen.aborted = ctx.young(); return { status: 200, body: {} } }) })
    const ac = new AbortController(); const p = a.call({ signal: ac.signal }).catch(() => {}); await until(() => seen.again !== undefined); ac.abort(); await p; await until(() => seen.aborted !== undefined)
    assert.deepEqual(seen, { fresh: true, old: false, again: true, aborted: false })
  })
})

test('Y3 a recheck without young is refused before any handler runs: no guest call, no controller operation counted, no acceptance write counted; the window can still be opened', async (t) => {
  const { f, h, w, X } = await world(t); const s = spy(f); const isPlain = (e) => { assert.equal(e.code, undefined); assert.match(e.message, /recheck without young/); return true }; const before = s.calls.length
  await assert.rejects(w.worker_git.worker_head({ task_id: 't1' }, { ...X(), recheck: async () => {} }), isPlain); assert.equal(s.calls.length, before, 'no guest call')
  const release = h.acceptanceWindow(() => true); assert.equal(typeof release, 'function', 'no controller operation is counted as in flight (the window opens)')
  const writes = h.lifecycle.acceptanceWrites(); await assert.rejects(w.worker_git.prepare_worktree({ task_id: 't7', snapshot_ref: null, readonly: false }, { ...X(), acceptance: true, recheck: async () => {} }), isPlain)
  assert.equal(h.lifecycle.acceptanceWrites(), writes, 'no acceptance write counted'); assert.equal(s.calls.length, before); release()
  assert.equal((await w.worker_git.worker_head({ task_id: 't1' }, { ...X(), recheck: async () => {}, young: () => true })).body.head_sha, null, 'with young the same call works')
})

// ---- V3-1 to V3-4: the boot of the worker and a new overlay follow the same rule; a request that is over is aborted; recheckMs must be a finite number above 0
/** a worker that is not booted yet; `ctxOf(end)`: a request whose answer is NOT young at the step itself (a block of another operation in the gap), once; `end` = the record is over when it is asked again */
function unbooted(t) {
  const f = inertWorker(); t.after(() => f.close()); const h = createSupervisorHandlers({ authority: f.authority, backend: f.backend, testPlan: TEST_PLAN, custody: f.custody() }); const w = h.worker_supervisor
  const probe = { starts: 0, overlays: 0 }; const vs = f.backend.vm.start; f.backend.vm.start = (...a) => { probe.starts += 1; return vs(...a) }; const co = f.backend.vm.createOverlay; f.backend.vm.createOverlay = (...a) => { probe.overlays += 1; return co(...a) }
  const ctxOf = (end) => { const ac = new AbortController(); const st = { rechecks: 0, youngCalls: 0 }; return { st, ctx: { signal: ac.signal, generation: 1, recheck: async () => { st.rechecks += 1; if (end) ac.abort() }, young: () => { st.youngCalls += 1; return st.youngCalls > 1 && !ac.signal.aborted } } } }
  return { f, h, w, probe, ctxOf }
}

test('V3-1 h: ensure_worker boots only with an answer that is young at the step itself: a block in the gap = asked again; the record ended there = WORKER.BOOT_ABORTED, nothing marked, no VM started', async (t) => {
  const A = unbooted(t); const cut = A.ctxOf(true)
  await assert.rejects(A.w.worker_lifecycle.ensure_worker({ task_id: 't1' }, cut.ctx), refused('WORKER.BOOT_ABORTED', true)); assert.deepEqual([cut.st.rechecks, A.probe.starts, A.h.state().instance], [1, 0, null]); assert.equal(A.h.custody.instanceId, null, 'no custody mark')
  const live = A.ctxOf(false); assert.equal((await A.w.worker_lifecycle.ensure_worker({ task_id: 't1' }, live.ctx)).body.ok, true); assert.deepEqual([live.st.rechecks, A.probe.starts], [1, 1], 'asked again, then it boots')
  const B = unbooted(t); assert.equal((await B.w.worker_lifecycle.ensure_worker({ task_id: 't1' }, { signal: new AbortController().signal, generation: 1 })).body.ok, true, 'without a recheck as before')
})

test('V3-1 i: reprovision_overlay builds an overlay only with an answer that is young at the step itself; the record ended there = SUPERVISOR.OPERATION_ABORTED, no overlay, the proven stop is kept', async (t) => {
  const A = unbooted(t); const X = () => ({ signal: new AbortController().signal, generation: 1 }); assert.equal((await A.w.worker_lifecycle.ensure_worker({ task_id: 't1' }, X())).body.ok, true); assert.equal((await A.w.worker_lifecycle.stop_worker({}, X())).body.verified, true)
  const args = { task_id: 't1', golden_sha256: A.f.goldenSha }; const cut = A.ctxOf(true)
  await assert.rejects(A.w.worker_lifecycle.reprovision_overlay(args, cut.ctx), refused('SUPERVISOR.OPERATION_ABORTED', true)); assert.deepEqual([cut.st.rechecks, A.probe.overlays], [1, 0])
  const live = A.ctxOf(false); assert.equal((await A.w.worker_lifecycle.reprovision_overlay(args, live.ctx)).body.ok, true, 'the proven stop was kept'); assert.deepEqual([live.st.rechecks, A.probe.overlays], [1, 1], 'asked again, then it builds')
  const B = unbooted(t); assert.equal((await B.w.worker_lifecycle.ensure_worker({ task_id: 't1' }, X())).body.ok, true); assert.equal((await B.w.worker_lifecycle.stop_worker({}, X())).body.verified, true)
  assert.equal((await B.w.worker_lifecycle.reprovision_overlay({ task_id: 't1', golden_sha256: B.f.goldenSha }, X())).body.ok, true, 'without a recheck as before')
})

test('V3-2 a request that is over is aborted: a guest call a handler left running is refused and nothing more is asked; recheckMs that is no finite number above 0 is refused at construction', async (t) => {
  const { f, w } = await world(t); const s = spy(f); let release; const parked = new Promise((r) => { release = r }); const seen = { aborted: null, left: null }; let first = true
  s.hooks.at = (n, k, a) => { if (first && a[1]?.includes?.('--is-inside-work-tree')) { first = false; return parked } }
  const sv = await serve(t, { recheckMs: 60_000, check: () => null, handlers: handlerOf(async (args, ctx) => {
    seen.left = w.worker_git.capture_snapshot({ task_id: 't1' }, ctx).then(() => null, (e) => e) // not awaited: it runs after the answer
    await until(() => !first); setImmediate(() => { seen.aborted = ctx.signal.aborted; release() }); return { status: 200, body: {} } }) })
  assert.equal((await sv.call()).status, 200); await until(() => seen.aborted !== null); const asked = sv.seen.asked
  assert.equal(seen.aborted, true, 'the finished request is aborted at once'); assert.deepEqual([(await seen.left)?.code, sv.seen.asked], ['SUPERVISOR.OPERATION_ABORTED', asked], 'the left-over call is refused and asks nothing')
  const make = (recheckMs) => () => createAccountService({ role: 'worker_supervisor', account: 'dh3-worker', clientVerifier: OK, handlers: handlerOf(async () => ({ status: 200, body: {} })), admission: admissionOf(async () => null), recheckMs })
  for (const bad of [0, Number.NaN, -1, Infinity, '5000', null]) assert.throws(make(bad), (e) => e.code === 'SERVICE.RECHECK_INVALID', String(bad))
  assert.doesNotThrow(make(1)); assert.doesNotThrow(make(5000))
})

// ---- 5h B-3 fix round 4 (R4-1 to R4-3): the age of an answer counts from the moment its question was ASKED, never from the moment the answer was noticed
/**
 * R = verify_no_worker_processes blocks the loop at once through an exempt call (guestProcesses: a jump of 120 s), C = a test run. Both questions end on ONE shared answer.
 * question 'later': C runs already and asks again; 'entry': C has only just arrived (the shared answer is its entry question). `active`: the record stays active after the block.
 * Returns what C did: `started` = age of the last asking when its job started (null = no job), `old` = guest calls made of C with an answer recheckMs old or older.
 */
async function sharedBlock(t, { question, first, active }) {
  const { f, h, w } = await world(t, { testPlan: quickPlan }); threeFiles(f); const out = { started: null, old: 0, jobs: 0, epoch0: h.custody.epoch, blocks: 0 }
  await withJump(async (jump) => {
    let phase = question === 'later' ? 'entry' : 'asking'; let releaseQ; const shared = new Promise((r) => { releaseQ = r }); let lastAsk = null; let inside = null
    const rj = f.backend.runInJob; f.backend.runInJob = (...a) => { out.jobs += 1; out.started = performance.now() - lastAsk; return rj(...a) }
    const gp = f.backend.guestProcesses; f.backend.guestProcesses = (...a) => { if (phase === 'shared') { phase = 'over'; out.blocks += 1; jump(120_000) } return gp(...a) }
    const s = spy(f)
    s.hooks.at = () => { if (lastAsk !== null && performance.now() - lastAsk >= 60_000) out.old += 1; if (phase === 'entry' && inside === null) return new Promise((r) => { inside = r }) }
    const check = () => { if (phase === 'entry') { lastAsk = performance.now(); return null } if (phase === 'asking') { lastAsk ??= performance.now(); return shared.then(() => null) } lastAsk = performance.now(); return active ? null : 'ACTIVATION.NOT_ACTIVE' }
    const sv = await serve(t, { recheckMs: 60_000, check, handlers: {
      worker_git: { worker_head: (a, ctx) => w.worker_tests.run_test_unit({ task_id: 't1', unit: 'u' }, ctx) },
      worker_lifecycle: { verify_no_worker_processes: (a, ctx) => w.worker_lifecycle.verify_no_worker_processes({}, ctx) } } })
    const quiet = (p) => p.then((x) => x, (e) => e); let C; let R; const base = question === 'later' ? 1 : 0
    const startC = () => { if (question === 'entry') C = quiet(sv.call()); else inside() }
    const startR = () => { R = quiet(sv.call({ port: 'worker_lifecycle', op: 'verify_no_worker_processes', args: {} })) }
    if (question === 'later') { C = quiet(sv.call()); await until(() => inside !== null); phase = 'asking'; jump(61_000) }
    const order = first === 'R' ? [startR, startC] : [startC, startR]
    order[0](); await until(() => sv.seen.asked === base + 1); order[1](); await until(() => sv.seen.asked === base + 2)
    phase = 'shared'; releaseQ(); const [rc, rr] = await Promise.all([C, R]); Object.assign(out, { rc, rr, asked: sv.seen.asked })
  })
  return { ...out, h }
}
for (const question of ['later', 'entry']) for (const first of ['R', 'C'])
  test(`R4-1 the block of another operation between the shared answer and its use (${question} question, ${first} asks first): the record ended = C starts nothing and marks nothing; still active = C asks again and starts with an answer younger than recheckMs`, async (t) => {
  const end = await sharedBlock(t, { question, first, active: false })
  assert.equal(end.blocks, 1, 'R blocked once'); assert.equal(end.rc.code, 'SUPERVISOR.OPERATION_ABORTED', JSON.stringify(end.rc)); assert.equal(end.jobs, 0, 'no test started'); assert.equal(end.h.custody.epoch, end.epoch0, 'nothing marked'); assert.equal(end.h.state().tests_active, false); assert.equal(end.old, 0, 'no guest call with an old answer')
  const live = await sharedBlock(t, { question, first, active: true })
  assert.equal(live.blocks, 1); assert.equal(live.rc.status, 200, JSON.stringify(live.rc)); assert.equal(live.jobs, 1); assert.ok(live.started < 60_000, `C's job started with an answer ${Math.round(live.started)} ms old`); assert.equal(live.old, 0); assert.equal(live.rr.status, 200)
})

/** one operation (a test run) whose OWN question is slow (a block of `by` ms inside it, as a jump of time) and answers null: `at` = which question (1 = the entry question). Later the record is over or still active. */
async function ownBlock(t, { at, active, by = 120_000 }) {
  const { f, h, w } = await world(t, { testPlan: quickPlan }); threeFiles(f); const out = { jobs: 0, askedAtJob: null, epoch0: h.custody.epoch }
  await withJump(async (jump) => {
    let release = null; let first = true; let sv
    const rj = f.backend.runInJob; f.backend.runInJob = (...a) => { out.jobs += 1; out.askedAtJob = sv.seen.asked; return rj(...a) }
    const s = spy(f); s.hooks.at = () => { if (at === 2 && first) { first = false; return new Promise((r) => { release = r }) } }
    sv = await serve(t, { recheckMs: 60_000, check: (n) => { if (n === at) { jump(by); return null } return n > at && !active ? 'ACTIVATION.NOT_ACTIVE' : null }, handlers: handlerOf((a, ctx) => w.worker_tests.run_test_unit({ task_id: 't1', unit: 'u' }, ctx)) })
    const C = sv.call().then((x) => x, (e) => e)
    if (at === 2) { await until(() => release !== null); jump(61_000); release() } // the first answer is old, so the next question is asked, and it is the slow one
    out.rc = await C; out.asked = sv.seen.asked
  })
  return { ...out, h }
}
for (const at of [1, 2])
  test(`R4-1 a block INSIDE the operation's own question (question ${at}; an honest question longer than recheckMs) that answers null: the answer is not young, it is asked again; the record ended = nothing starts and nothing is marked; still active = it goes on after one more question`, async (t) => {
  const end = await ownBlock(t, { at, active: false })
  assert.equal(end.rc.code, 'SUPERVISOR.OPERATION_ABORTED', JSON.stringify(end.rc)); assert.equal(end.jobs, 0, 'no test started'); assert.equal(end.h.custody.epoch, end.epoch0, 'nothing marked'); assert.equal(end.h.state().tests_active, false); assert.ok(end.asked >= at + 1, `asked again: ${end.asked}`)
  const live = await ownBlock(t, { at, active: true })
  assert.equal(live.rc.status, 200, JSON.stringify(live.rc)); assert.equal(live.jobs, 1); assert.ok(live.askedAtJob >= at + 1, `the job started after one more question: ${live.askedAtJob}`)
})

test('R4-2 an answer that came after a retry counts from its LAST asking: the entry refusal that came after a block of 70 s is asked again, the second asking answers null, and the operation starts with two questions (no third); a block inside the SECOND asking makes that answer old', async (t) => {
  for (const blockSecond of [false, true]) {
    const { f, w } = await world(t, { testPlan: quickPlan }); threeFiles(f); let askedAtJob = null; let sv; const rj = f.backend.runInJob; f.backend.runInJob = (...a) => { askedAtJob = sv.seen.asked; return rj(...a) }
    await withJump(async (jump) => {
      sv = await serve(t, { recheckMs: 60_000, check: (n) => { if (n === 1) { jump(70_000); return 'ACTIVATION.UNREADABLE' } if (n === 2 && blockSecond) { jump(70_000) } return null }, handlers: handlerOf((a, ctx) => w.worker_tests.run_test_unit({ task_id: 't1', unit: 'u' }, ctx)) })
      const r = await sv.call(); assert.equal(r.status, 200, JSON.stringify(r)); assert.equal(askedAtJob, blockSecond ? 3 : 2, blockSecond ? 'the old second answer was asked again once' : 'the answer of the last asking is young: no third question')
    })
  }
})

test('R4-3 a recheck without a signal is refused like a recheck without young: a plain error before any handler runs, no guest call, nothing counted; with a signal and young the same call works', async (t) => {
  const { f, h, w, X } = await world(t); const s = spy(f); const isPlain = (e) => { assert.equal(e.code, undefined); assert.match(e.message, /recheck without signal/); return true }; const before = s.calls.length
  const noSignal = { generation: 1, recheck: async () => {}, young: () => true }
  await assert.rejects(w.worker_git.worker_head({ task_id: 't1' }, noSignal), isPlain); assert.equal(s.calls.length, before, 'no guest call')
  await assert.rejects(w.worker_git.worker_head({ task_id: 't1' }, { ...noSignal, signal: {} }), isPlain); await assert.rejects(w.worker_git.worker_head({ task_id: 't1' }, { ...noSignal, signal: { aborted: 'no' } }), isPlain)
  const release = h.acceptanceWindow(() => true); assert.equal(typeof release, 'function', 'no controller operation is counted as in flight (the window opens)'); const writes = h.lifecycle.acceptanceWrites()
  await assert.rejects(w.worker_git.prepare_worktree({ task_id: 't7', snapshot_ref: null, readonly: false }, { ...noSignal, acceptance: true }), isPlain); assert.equal(h.lifecycle.acceptanceWrites(), writes, 'no acceptance write counted'); assert.equal(s.calls.length, before); release()
  assert.equal((await w.worker_git.worker_head({ task_id: 't1' }, { ...X(), recheck: async () => {}, young: () => true })).body.head_sha, null, 'with a signal and young the same call works')
  assert.equal((await w.worker_git.worker_head({ task_id: 't1' }, { generation: 1 })).body.head_sha, null, 'without a recheck a missing signal is as before')
})

const THREAD_MS = Number(process.env.V3_TEST_THREAD_DELAY_MS ?? 20) // the delay inside a reading thread before it posts (the proof of R5-11 sets 500)
// ---- 5h B-3 fix round 5 (R5-1): rule N1 with the REAL store of a service (activationStoreOver, a real reading thread, a real block of the loop longer than the limit of the wait, the rest of the block as a jump of all clocks; scaled: limit 100 ms)
/**
 * One request whose handler makes ONE blocking call (a real block of the loop, `blockS` seconds in all) while the store reads, then asks again until its answer is young and "starts a step" (`steps`).
 * 'text': the text is `age` s old at the question (the question starts a read and does not wait for it) and the guest call blocks while that read runs; 'question': no text is young, so the question WAITS for its read, which the call blocks.
 * `active` false = the record ended: the reads that start after the block (and, for 'question', the read the question waits for) say so.
 */
async function storeBlock(t, { scenario, age = 22, blockS, active }) {
  // R5-11: ONLY the read that is meant to be in flight during the real block (the first one the handler starts) uses a real thread, and the block waits for its flag; the entry read and every later read (also the second read of R5-7) answer at once, so no read races against the scaled limit of 100 ms
  // 'long' (R5-7/R5-10): like 'text', but the service asks again every `recheckMs` (400 ms, REAL): the real block lasts at least twice that, so the overdue watch timer is overdue by construction, and the handler asks nothing before the block that depends on recheckMs not having passed
  const recheckMs = scenario === 'long' ? 400 : 5000; const flag = new Int32Array(new SharedArrayBuffer(4)); const nap = new Int32Array(new SharedArrayBuffer(4)); const out = { steps: 0, reads: 0, r: null }; let ended = false; let total = 0; let threadNext = false
  const reader = () => { out.reads += 1; Atomics.store(flag, 0, 0); const gone = ended; const answer = () => (gone ? { ok: false, code: 'ACTIVATION.NOT_INSTALLED' } : { ok: true, text: 't' }); if (!threadNext) return Promise.resolve(answer()); threadNext = false; return new Promise((res) => {
    const w = new Worker(`const{parentPort,workerData}=require('worker_threads');setTimeout(()=>{Atomics.store(new Int32Array(workerData),0,1);parentPort.postMessage('t')},${THREAD_MS})`, { eval: true, workerData: flag.buffer }); w.unref(); w.once('message', () => res(answer())) }) }
  await withJump(async (jump) => {
    const J = (ms) => { total += ms; jump(ms) }; const store = activationStoreOver(path.join(os.tmpdir(), 'dh3-r5-none.json'), reader, { later: true, readLimitMs: 100, mono: () => performance.now(), wall: () => Date.now() + total })
    const block = (seconds) => { const t0 = Date.now(); Atomics.wait(nap, 0, 0, scenario === 'long' ? 2 * recheckMs : 300); const end = Date.now() + 10_000; while (Atomics.load(flag, 0) === 0 && Date.now() < end) Atomics.wait(nap, 0, 0, 5); Atomics.wait(nap, 0, 0, 50); J(Math.max(0, seconds * 1000 - (Date.now() - t0))) }
    const turn = () => new Promise((r) => { setImmediate(r) })
    const handler = async (a, ctx) => {
      if (scenario === 'text' || scenario === 'long') { threadNext = true; J(age * 1000); await turn(); await ctx.recheck(); await turn(); block(blockS); if (!active) { ended = true; if (scenario === 'text') J(31_000) } }
      else { threadNext = true; if (!active) ended = true; J(31_000); await turn(); const q = ctx.recheck(); await turn(); block(blockS); await q }
      let n = 0; do { await turn(); await ctx.recheck(); n += 1 } while (!ctx.young() && !ctx.signal.aborted && n < 50)
      if (!ctx.signal.aborted && ctx.young()) out.steps += 1
      return { status: 200, body: {} }
    }
    const sv = await serve(t, { recheckMs, check: async () => { await store.refresh('M1'); return store.read('M1').ok ? null : 'ACTIVATION.NOT_ACTIVE' }, handlers: handlerOf(handler) })
    out.r = await sv.call().then((x) => x, (e) => e)
  })
  return out
}
for (const scenario of ['text', 'question'])
  test(`R5-1 rule N1 with the real store (${scenario}): a guest call that blocks the loop for longer than the limit of the read while the record is active does not end the operation (also when the text is older than 30 s afterwards); the record ended = it ends and nothing starts`, async (t) => {
  for (const blockS of [12, 40]) { const live = await storeBlock(t, { scenario, blockS, active: true }); assert.equal(live.r.status, 200, `${blockS} s: ${JSON.stringify(live.r)}`); assert.equal(live.steps, 1, 'the step started with a young answer') }
  const end = await storeBlock(t, { scenario, blockS: 12, active: false }); assert.equal(end.r.code, 'SERVICE.ACTIVATION_ENDED', JSON.stringify(end.r)); assert.equal(end.steps, 0, 'nothing started on an old answer')
})
test('R5-7/R5-10 a block of more than 30 s while a read runs and the REAL overdue watch timer of the service asks first: the text of that read is older than 30 s when it is taken; the record active = the operation goes on after exactly one more read (never two), the record ended = it ends and nothing starts', async (t) => {
  const live = await storeBlock(t, { scenario: 'long', blockS: 40, active: true }); assert.equal(live.r.status, 200, JSON.stringify(live.r)); assert.equal(live.steps, 1, 'the step started with a young answer'); assert.equal(live.reads, 3, 'entry read, the read in flight, exactly one more')
  const end = await storeBlock(t, { scenario: 'long', blockS: 40, active: false }); assert.equal(end.r.code, 'SERVICE.ACTIVATION_ENDED', JSON.stringify(end.r)); assert.equal(end.steps, 0, 'nothing started on an old answer'); assert.equal(end.reads, 3)
})

// ---- L1: "missing" and "dead" only on positive evidence (A2, A3)
const uncertainCode = (code) => (e) => { assert.deepEqual([e.code, e.certain === true], [code, false]); return true }
test('L1 A2: a capture whose stat call fails is uncertain (CAPTURE.PATH_STATE_UNKNOWN), never a shorter list and never NOT_A_REGULAR_FILE; a file that is really gone is still skipped and a non-regular file is still a certain refusal', async (t) => {
  const { f, w, X } = await world(t); threeFiles(f); const stat0 = f.backend.stat; const cap = () => w.worker_git.capture_snapshot({ task_id: 't1' }, X())
  f.backend.stat = async (root, rel) => (rel === 'apps/mobile/b.txt' ? { type: 'unknown' } : stat0(root, rel)); await assert.rejects(cap(), uncertainCode('CAPTURE.PATH_STATE_UNKNOWN'))
  f.backend.stat = async (root, rel) => (rel === 'apps/mobile/b.txt' ? { type: 'other' } : stat0(root, rel)); await assert.rejects(cap(), refused('CAPTURE.NOT_A_REGULAR_FILE', true))
  f.backend.stat = stat0; assert.equal((await cap()).body.files.length, 3, 'no failure: the full list'); rmSync(path.join(f.worktree('t1'), 'README.md')) // a tracked file that is gone is listed by git and judged by stat
  assert.deepEqual((await cap()).body.files.map((x) => x.path), ['apps/mobile/a.txt', 'apps/mobile/b.txt', 'apps/mobile/c.txt'], 'a deleted file is not captured and is no error')
})

test('L1 A2: a replacement restore whose stat of a path fails is uncertain (WORKTREE.PATH_STATE_UNKNOWN), not a refusal of the content; a path that is really a wrong type is still the content refusal; the next restore works', async (t) => {
  const { f, h, w, X } = await world(t, { prepare: false }); const stat0 = f.backend.stat; const stage = f.worktree('t5\n#replacement-staging')
  const main = f.git(f.mirror, ['rev-parse', 'refs/heads/main']).stdout.toString().trim(); const files = [{ path: 'apps/mobile/new.txt', mode: '100644', content: Buffer.from('brand new\n') }]; const cp = 'b'.repeat(64)
  const digest = snapshotDigestOf({ base_sha: main, head_sha: null, files: partitionFiles(files, SCOPE).safe, scope: SCOPE }).digest
  const ref = { checkpoint_digest: cp, snapshot_digest: digest, base_sha: main, head_sha: null, worker_head_sha: null, commits: null, vm_instance_id: h.state().instance, scope: SCOPE }
  const send = async () => { const pk = buildRestorePackage({ task_id: 't5', checkpoint_digest: cp, files, commits: null }); assert.equal(pk.ok, true)
    for (let i = 0; i < pk.chunks.length; i += 1) await w.worker_git.put_restore_chunk({ task_id: 't5', checkpoint_digest: cp, package_sha256: pk.sha256, index: i, total: pk.chunks.length, chunk_b64: pk.chunks[i] }, X())
    return w.worker_git.restore_replacement({ task_id: 't5', ref, package: { sha256: pk.sha256, bytes: pk.bytes, chunks: pk.chunks.length } }, X()) }
  for (const bad of ['apps', 'apps/mobile', 'apps/mobile/new.txt']) { // a leading directory and the target itself
    f.backend.stat = async (root, rel) => (root === stage && rel === bad ? { type: 'unknown' } : stat0(root, rel)); await assert.rejects(send(), uncertainCode('WORKTREE.PATH_STATE_UNKNOWN')); assert.equal(existsSync(f.worktree('t5')), false, `${bad}: nothing placed`)
  }
  f.backend.stat = async (root, rel) => (root === stage && rel === 'apps/mobile/new.txt' ? { type: 'dir', size: 0, executable: true } : stat0(root, rel)); assert.deepEqual((await send()).body, { ok: false, code: 'SNAPSHOT.REPLACEMENT_DESTINATION_UNSAFE' }, 'a directory at the target is the content refusal'); assert.equal(existsSync(f.worktree('t5')), false)
  f.backend.stat = stat0; const r = (await send()).body; assert.equal(r.ok, true, JSON.stringify(r)); assert.equal(readFileSync(path.join(f.worktree('t5'), 'apps/mobile/new.txt'), 'utf8'), 'brand new\n', 'the leftover staging was discarded and the restore went through')
})

test('L1 A3: "no worktree" only on positive evidence: a failed git call is "missing" only when the guest itself says the directory is not there; a directory that exists, a failed connection and a damaged .git are uncertain at every caller', async (t) => {
  const { f, w, X } = await world(t); const s = spy(f); const g = w.worker_git; const t1 = { task_id: 't1' }; const gone = { task_id: 'gone' }
  assert.equal((await g.worktree_state(t1, X())).body.state, 'present'); assert.equal((await g.worker_head(t1, X())).body.head_sha, null); assert.ok(!s.calls.includes('stat'), 'a worktree that git confirms needs no stat')
  assert.equal((await g.worktree_state(gone, X())).body.state, 'missing'); assert.deepEqual((await g.worker_head(gone, X())).body, { head_sha: null }); assert.deepEqual((await g.capture_snapshot(gone, X())).body, { files: [] }); assert.ok(s.calls.includes('stat'), 'the directory itself was asked')
  const git0 = f.backend.git; const stat0 = f.backend.stat; const callsDown = ['worktree_state', 'worker_head', 'capture_snapshot', 'derive_candidate', 'tree_digest_after_review']
  f.backend.git = async () => ({ code: 255, stdout: Buffer.alloc(0), stderr: '' }) // ssh failed: git says nothing (P2 of the proof: this used to read as "no worktree")
  for (const op of callsDown) await assert.rejects(g[op](t1, X()), uncertainCode('WORKTREE.STATE_UNKNOWN'), `${op}: the directory exists, git failed`)
  assert.equal((await g.worktree_state(gone, X())).body.state, 'missing', 'git failed, but the guest says the directory is not there: positive evidence')
  f.backend.stat = async () => ({ type: 'unknown' }) // the connection is down altogether
  for (const op of callsDown) for (const task of [t1, gone]) await assert.rejects(g[op](task, X()), uncertainCode('WORKTREE.STATE_UNKNOWN'), `${op}: connection down`)
  f.backend.git = git0; f.backend.stat = stat0; assert.equal((await g.worktree_state(t1, X())).body.state, 'present', 'the connection is back')
  rmSync(path.join(f.worktree('t1'), '.git'), { recursive: true, force: true }) // a directory that is no worktree any more
  for (const op of callsDown) await assert.rejects(g[op](t1, X()), uncertainCode('WORKTREE.STATE_UNKNOWN'), `${op}: damaged .git`)
})

test('L1 A3: a worktree path that is not a direct child of the tasks root is never "missing", whatever the guest says about it: outside the root, or one level deeper, is uncertain (WORKTREE.STATE_UNKNOWN)', async (t) => {
  const { f, w, X } = await world(t); const g = w.worker_git; const paths = f.backend.paths; const place0 = paths.worktree; const git0 = f.backend.git; const stat0 = f.backend.stat; let asked = 0
  f.backend.git = async () => ({ code: 255, stdout: Buffer.alloc(0), stderr: '' }); f.backend.stat = async () => { asked += 1; return { type: 'missing' } } // git says nothing, and the guest says "not there" for every path it is asked about
  try {
    assert.equal((await g.worktree_state({ task_id: 'gone' }, X())).body.state, 'missing', 'a path directly under the root that the guest says is not there is missing'); assert.equal(asked, 1)
    const root = paths.tasksRoot()
    for (const [name, where] of [['outside the root', path.join(path.dirname(root), 'elsewhere', 'x')], ['one level deeper', path.join(root, 'a', 'b')], ['the root itself', root]]) {
      paths.worktree = () => where; asked = 0
      for (const op of ['worktree_state', 'worker_head', 'capture_snapshot']) await assert.rejects(g[op]({ task_id: 'gone' }, X()), uncertainCode('WORKTREE.STATE_UNKNOWN'), `${op}: ${name}`)
      assert.equal(asked, 0, `${name}: the guest is not even asked`)
    }
  } finally { paths.worktree = place0; f.backend.git = git0; f.backend.stat = stat0 }
})
