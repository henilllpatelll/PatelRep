// Gamma recovery continuity (owner decision 2026-12-16) — RESTORE BY VERIFICATION IN PLACE: doc 18 §4 (context renewal "restore + verify -> resume -> continue", crash restore), §8 F2 (work preservation, restore
// never consumes a checkpoint) and doc 25 §1 (failed restore -> fall back -> none -> resume from the committed branch, recorded). Hermetic: a DISPOSABLE worker (tests/support/inert-worker.mjs: real git on temporary
// repositories, a scripted CLI stub, job proofs from the real native-helper-driver with a pinned STUB helper), the REAL supervisor handlers, the REAL account service + IPC client + broker generation fence over
// loopback pipes, the REAL live engine adapters, and the REAL engine / session runner / recovery supervisor over the simulation harness (engine mode `simulated`; the LIVE engine mode of the same paths is exercised by v3p-early-termination and v3q-replacement-recovery).
// Nothing here reaches a VM, account, provider, network or production state.
import { OPEN } from './support/open-admission.mjs'
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { validateResponse } from '../orchestrator/live/live-schemas.mjs'
import { createLiveEngineAdapters } from '../orchestrator/live/engine-adapters.mjs'
import { BrokerFence } from '../orchestrator/exclusion/generation.mjs'
import { GenerationIssuer } from '../orchestrator/issuer/generation-issuer.mjs'
import { createSnapshot, partitionFiles, snapshotDigestOf } from '../orchestrator/snapshot.mjs'
import { createHarness } from '../orchestrator/sim/harness.mjs'
import { runSessionStage } from '../orchestrator/session-runner.mjs'
import { captureWork, persistCheckpoint } from '../orchestrator/preserve.mjs'
import { reconcileSlot } from '../orchestrator/recovery.mjs'
import { createAccountService } from '../transports/account-service.mjs'
import { createIpcClient } from '../transports/ipc-client.mjs'
import { createPortTransport } from '../transports/account-port-transport.mjs'
import { createSupervisorHandlers } from '../transports/supervisor/supervisor-handlers.mjs'
import { inertWorker } from './support/inert-worker.mjs'
import { preservationIdentity } from '../orchestrator/worker-custody.mjs'

const fixtures = []; const services = []
after(async () => { for (const s of services) await s.close({ graceMs: 50 }); for (const f of fixtures) f.close() })
const sha = (b) => createHash('sha256').update(b).digest('hex')
const tmp = (p) => mkdtempSync(path.join(os.tmpdir(), p))
const OK = Object.freeze({ verify: async () => ({ ok: true }) })
const endpoint = () => (process.platform === 'win32' ? `\\\\.\\pipe\\dh3-v3m-${randomBytes(8).toString('hex')}` : path.join(tmp('v3m-ep-'), 's.sock'))
const SCOPE = Object.freeze({ allowed_paths: ['apps/mobile/**'], denied_paths: [] })
const TEST_PLAN = { units: { u: { argv: [process.execPath, '--version'], cwd: '.', timeout_ms: 60_000 } } }
const SPEC = { stage: 'implementing', role: 'implementer', route: { model: 'sonnet', effort: 'medium' }, mandatory: false, instruction: 'Implement the plan.' }

/** the disposable worker and the REAL supervisor handlers; `call` judges every answer by the controller's schema */
function worker({ knobs = {} } = {}) {
  const f = inertWorker({ knobs }); fixtures.push(f)
  const sp = f.backend.spawnSession; f.backend.spawnSession = (o) => sp({ ...o, argv: o.argv.map((x) => (x === 'sonnet' ? 'claude-sonnet-4-6' : x)) }) // the CLI resolves the family alias, as the real one does
  const h = createSupervisorHandlers({ authority: f.authority, backend: f.backend, testPlan: TEST_PLAN, custody: f.custody() })
  const port = (p) => (p === 'review_execution' ? h.review_supervisor : h.worker_supervisor)[p]
  const call = async (p, op, args, gen = 1) => { const r = await port(p)[op](structuredClone(args), { signal: new AbortController().signal, generation: gen, port: p, op }); const v = validateResponse(p, op, r); assert.ok(v.ok, `${p}.${op}: ${JSON.stringify(r).slice(0, 300)}`); return r.body }
  return { f, h, port, call, main: f.git(f.mirror, ['rev-parse', 'refs/heads/main']).stdout.toString().trim() }
}
const write = (wt, rel, text) => { mkdirSync(path.dirname(path.join(wt, rel)), { recursive: true }); writeFileSync(path.join(wt, rel), text) }
/** committed work, then every kind of state a session can leave uncommitted: modified, new, STAGED-only, credential-shaped, out of scope, a deletion, an ignored file */
function seedWork(f, t, { commit = true } = {}) {
  const wt = f.worktree(t)
  if (commit) { write(wt, '.gitignore', 'build/\n'); write(wt, 'apps/mobile/tracked.txt', 'committed\n'); f.git(wt, ['add', '-A']); f.git(wt, ['commit', '-q', '-m', 'work']) }
  const head = f.git(wt, ['rev-parse', 'HEAD']).stdout.toString().trim()
  if (commit) write(wt, 'apps/mobile/tracked.txt', 'committed\nplus uncommitted\n')
  write(wt, 'apps/mobile/new.txt', 'brand new\n')
  write(wt, 'apps/mobile/staged.txt', 'staged, never committed\n'); f.git(wt, ['add', 'apps/mobile/staged.txt'])
  write(wt, 'apps/mobile/.env', 'API_KEY=abcdefghijklmnopqrstuvwxyz0123456789\n')
  write(wt, 'docs/outside.txt', 'out of scope\n')
  rmSync(path.join(wt, 'README.md'))
  if (commit) write(wt, 'build/artifact.bin', 'ignored\n')
  return { wt, head }
}
const KEPT = Object.freeze({ 'apps/mobile/tracked.txt': 'committed\nplus uncommitted\n', 'apps/mobile/new.txt': 'brand new\n', 'apps/mobile/staged.txt': 'staged, never committed\n' })
/** everything a restore could change: every file below the worktree (not .git), the repository index and HEAD */
function treeState(f, wt) {
  const files = {}; const walk = (d, rel) => { for (const n of readdirSync(d).sort()) { if (!rel && n === '.git') continue; const p = path.join(d, n); const r = rel ? `${rel}/${n}` : n; if (lstatSync(p).isDirectory()) walk(p, r); else files[r] = sha(readFileSync(p)) } }
  walk(wt, ''); return { files, index: f.git(wt, ['ls-files', '-s']).stdout.toString(), head: f.git(wt, ['rev-parse', 'HEAD']).stdout.toString().trim() }
}
/** what the CONTROLLER would have checkpointed: the capture, partitioned and snapshotted in its own store; the reference the live adapter would send */
async function checkpointOf(w, t, head) {
  const files = (await w.call('worker_git', 'capture_snapshot', { task_id: t })).files.map((x) => ({ path: x.path, mode: x.mode, content: Buffer.from(x.content_b64, 'base64') }))
  const part = partitionFiles(files, SCOPE); const made = createSnapshot({ dir: path.join(tmp('v3m-store-'), 'snap-1'), base_sha: w.main, head_sha: null, files: part.safe, scope: SCOPE }); assert.ok(made.ok, JSON.stringify(made))
  assert.equal(snapshotDigestOf({ base_sha: w.main, head_sha: null, files: part.safe, scope: SCOPE }).digest, made.digest, 'one normalization: the in-place digest IS the stored snapshot digest')
  const inst = (await w.call('worker_lifecycle', 'worker_attestation', { task_id: t })).attestation.vm_instance_id
  return { part, made, ref: { checkpoint_digest: sha(`checkpoint:${made.digest}`), snapshot_digest: made.digest, base_sha: w.main, head_sha: null, worker_head_sha: head, vm_instance_id: inst, scope: { ...SCOPE } } }
}
async function prepared(w, t = 't1') { await w.call('worker_lifecycle', 'ensure_worker', { task_id: t }); await w.call('worker_git', 'prepare_worktree', { task_id: t, snapshot_ref: null, readonly: false }); return t }
const restoreArgs = (t, ref) => ({ task_id: t, snapshot_ref: ref, readonly: false })

test('Recovery continuity in place: the guest worktree that holds the checkpoint is verified and converged exactly; a replay is idempotent; a stale reference is refused unchanged', async () => {
  const w = worker(); const t = await prepared(w); const { wt, head } = seedWork(w.f, t)
  const { part, ref } = await checkpointOf(w, t, head)
  assert.deepEqual(part.safe.map((x) => x.path).sort(), Object.keys(KEPT).sort(), 'the capture holds STAGED-only work too (judged against HEAD, not the index)')
  assert.deepEqual(part.quarantined.map((q) => q.path).sort(), ['apps/mobile/.env', 'docs/outside.txt'])
  const r = await w.call('worker_git', 'prepare_worktree', restoreArgs(t, ref))
  assert.deepEqual(r, { ok: true, head_sha: head, base_sha: w.main, tree_digest: w.f.git(wt, ['rev-parse', 'HEAD^{tree}']).stdout.toString().trim(), snapshot_digest: ref.snapshot_digest, checkpoint_digest: ref.checkpoint_digest })
  for (const [p, text] of Object.entries(KEPT)) assert.equal(readFileSync(path.join(wt, p), 'utf8'), text, `${p} restored exactly`)
  for (const gone of ['apps/mobile/.env', 'docs/outside.txt', 'build/artifact.bin']) assert.equal(existsSync(path.join(wt, gone)), false, `${gone}: quarantined / out of scope / ignored content is never carried into the resumed session`)
  assert.equal(readFileSync(path.join(wt, 'README.md'), 'utf8'), 'base\n', 'a deletion that was not checkpointed returns to the head')
  assert.equal(w.f.git(wt, ['rev-parse', 'HEAD']).stdout.toString().trim(), head); assert.equal(w.f.git(wt, ['diff', '--cached', '--quiet']).code, 0, 'the index is the task head, as after a reset')
  const again = (await w.call('worker_git', 'capture_snapshot', { task_id: t })).files.map((x) => ({ path: x.path, mode: x.mode, content: Buffer.from(x.content_b64, 'base64') }))
  const p2 = partitionFiles(again, SCOPE); assert.deepEqual(p2.quarantined, []); assert.equal(snapshotDigestOf({ base_sha: w.main, head_sha: null, files: p2.safe, scope: SCOPE }).digest, ref.snapshot_digest, 'an independent re-capture has the checkpoint digest')
  const before = treeState(w.f, wt)
  assert.deepEqual(await w.call('worker_git', 'prepare_worktree', restoreArgs(t, ref)), r, 'a replayed restore answers the same'); assert.deepEqual(treeState(w.f, wt), before, 'and changes nothing')
  write(wt, 'apps/mobile/new.txt', 'brand new\nand more work after the restore\n'); const moved = treeState(w.f, wt)
  assert.deepEqual(await w.call('worker_git', 'prepare_worktree', restoreArgs(t, ref)), { ok: false, code: 'SNAPSHOT.WORKTREE_MISMATCH' }, 'a stale (replayed older) reference never rolls newer work back'); assert.deepEqual(treeState(w.f, wt), moved)
})

test('Recovery continuity refusals: missing file, mismatched content, unpreservable work, head, base, VM instance, a live session, a missing worktree and malformed references are refused BEFORE any change', async () => {
  const w = worker(); const t = await prepared(w); const { wt, head } = seedWork(w.f, t); const { ref } = await checkpointOf(w, t, head)
  const refused = async (args, code, why, mutate = () => {}, restore = () => {}) => { mutate(); const s = treeState(w.f, wt); assert.deepEqual(await w.call('worker_git', 'prepare_worktree', args), { ok: false, code }, why); assert.deepEqual(treeState(w.f, wt), s, `${why}: nothing changed`); restore() }
  const keep = readFileSync(path.join(wt, 'apps/mobile/new.txt'))
  await refused(restoreArgs(t, ref), 'SNAPSHOT.WORKTREE_MISMATCH', 'a missing checkpointed file', () => rmSync(path.join(wt, 'apps/mobile/new.txt')), () => writeFileSync(path.join(wt, 'apps/mobile/new.txt'), keep))
  await refused(restoreArgs(t, ref), 'SNAPSHOT.WORKTREE_MISMATCH', 'mismatched content', () => write(wt, 'apps/mobile/tracked.txt', 'something else\n'), () => write(wt, 'apps/mobile/tracked.txt', KEPT['apps/mobile/tracked.txt']))
  await refused(restoreArgs(t, ref), 'SNAPSHOT.UNPRESERVABLE_WORK', 'work too large for any snapshot is never converged away', () => writeFileSync(path.join(wt, 'apps/mobile/huge.bin'), Buffer.alloc(6 * 1024 * 1024, 7)), () => rmSync(path.join(wt, 'apps/mobile/huge.bin')))
  await refused(restoreArgs(t, { ...ref, worker_head_sha: w.main }), 'SNAPSHOT.HEAD_MISMATCH', 'another worker head')
  await refused(restoreArgs(t, { ...ref, base_sha: 'd'.repeat(40) }), 'SNAPSHOT.BASE_MISMATCH', 'another base')
  assert.deepEqual(await w.call('worker_git', 'prepare_worktree', restoreArgs(t, ref)), (await w.call('worker_git', 'prepare_worktree', restoreArgs(t, ref))), 'the untouched worktree still restores (the refusals changed nothing)')
  // the VM instance: only the one attested for this session
  const s0 = treeState(w.f, wt)
  await assert.rejects(w.port('worker_git').prepare_worktree(restoreArgs(t, { ...ref, vm_instance_id: 'another-instance' }), { generation: 1 }), /WORKER\.INSTANCE_CHANGED/)
  assert.deepEqual(treeState(w.f, wt), s0)
  // a live session: termination and exclusive use first
  const inst = (await w.call('worker_lifecycle', 'worker_attestation', { task_id: t })).attestation.vm_instance_id; const fresh = { ...ref, vm_instance_id: inst }
  const hang = w.port('session_execution').run_unit({ task_id: t, execution_id: 'x9', stage: 'implementing', model: 'claude-test', effort: null, prompt: 'HANG', resume: false, readonly: false, max_turns: null, timeout_ms: 600_000 }, { signal: new AbortController().signal, generation: 1 })
  await new Promise((r) => setTimeout(r, 400))
  await assert.rejects(w.port('worker_git').prepare_worktree(restoreArgs(t, fresh), { generation: 1 }), /SUPERVISOR\.SESSION_ACTIVE/, 'never beside a running session')
  assert.equal((await w.call('worker_lifecycle', 'terminate_session', { execution_id: 'x9' })).verified, true); await hang
  // a missing worktree is never answered with a fresh clone
  await w.call('worker_lifecycle', 'ensure_worker', { task_id: 't2' })
  assert.deepEqual(await w.call('worker_git', 'prepare_worktree', restoreArgs('t2', fresh)), { ok: false, code: 'SNAPSHOT.WORKTREE_MISSING' }); assert.deepEqual(await w.call('worker_git', 'worktree_state', { task_id: 't2' }), { state: 'missing' })
  // malformed references
  for (const bad of [{ ...fresh, extra: 1 }, { ...fresh, snapshot_digest: 'x' }, { ...fresh, scope: { allowed_paths: 'apps/**' } }, { ...fresh, worker_head_sha: 'HEAD' }, 'snap-1', ['a']]) await assert.rejects(w.port('worker_git').prepare_worktree(restoreArgs(t, bad), { generation: 1 }), /SUPERVISOR\.ARGS_INVALID/, JSON.stringify(bad).slice(0, 80))
  await assert.rejects(w.port('worker_git').prepare_worktree({ ...restoreArgs(t, fresh), readonly: true }, { generation: 1 }), /SUPERVISOR\.ARGS_INVALID/, 'a read-only session never restores')
  assert.equal((await w.call('worker_git', 'prepare_worktree', restoreArgs(t, fresh))).ok, true, 'the same worktree restores on the attested instance')
  // Gamma S8 (R1, fixture fidelity): a restart is a NEW instance and its BOOT wipes the worktree (the real guest sanitizer) — so the boot is refused while that worktree is not preserved (the disk is retained,
  // un-booted); only the owner's release lets it boot; and the old attestation never restores on the new instance
  await w.call('worker_lifecycle', 'stop_worker', {})
  const held = await w.call('worker_lifecycle', 'ensure_worker', { task_id: t }); assert.equal(held.code, 'WORKER.PRIOR_WORK_UNPRESERVED'); assert.equal(held.incident, 'WORKER_HELD')
  await assert.rejects(w.port('worker_git').prepare_worktree(restoreArgs(t, fresh), { generation: 1 }), /WORKER\.NOT_ADMITTED/); assert.ok(Object.keys(treeState(w.f, wt).files).length > 0, 'the un-booted disk keeps the work')
  const inv = w.h.custody.inventory(); w.h.custody.ownerRelease({ instance_id: inv.prior.instance_id, tasks: inv.prior.unpreserved, note: 'test: the owner extracted the work offline' })
  assert.deepEqual(await w.call('worker_lifecycle', 'ensure_worker', { task_id: t }), { ok: true })
  await assert.rejects(w.port('worker_git').prepare_worktree(restoreArgs(t, fresh), { generation: 1 }), /WORKER\.INSTANCE_CHANGED/, 'a restarted VM is a new instance: never restored on the old attestation')
  assert.deepEqual(await w.call('worker_git', 'worktree_state', { task_id: t }), { state: 'missing' }, 'the boot wiped every worktree, as the real guest does')
})

test('Recovery continuity quiescence: a guest process left over, with no unit, test or worktree effect running, refuses an in-place restore BEFORE anything is judged (certain, no git call, nothing changed); a clean guest restores', async () => {
  const w = worker(); const t = await prepared(w); const { wt, head } = seedWork(w.f, t); const { ref } = await checkpointOf(w, t, head)
  const guest = w.f.backend.guestProcesses; const git = w.f.backend.git; let gits = 0; w.f.backend.git = async (...a) => { gits += 1; return git(...a) }
  w.f.backend.guestProcesses = async () => ({ count: 1 }) // a process the supervisor does not track: only the quiescence check sees it (5h B-3: the idle re-check does not)
  const state = treeState(w.f, wt); const n = gits
  await assert.rejects(w.port('worker_git').prepare_worktree(restoreArgs(t, ref), { generation: 1 }), (e) => e.code === 'SUPERVISOR.SESSION_ACTIVE' && e.certain === true)
  assert.equal(gits, n, 'nothing was judged: no git call'); assert.deepEqual(treeState(w.f, wt), state, 'nothing changed')
  w.f.backend.guestProcesses = guest; assert.equal((await w.call('worker_git', 'prepare_worktree', restoreArgs(t, ref))).ok, true, 'the same restore works on a clean guest')
})

test('Recovery continuity interrupted restoration: a crash inside the convergence never touches a checkpointed file and the restore completes on retry; a VM change or an unverified convergence is never answered as restored', async () => {
  const w = worker(); const t = await prepared(w); const { wt, head } = seedWork(w.f, t); const { ref } = await checkpointOf(w, t, head)
  const git0 = w.f.backend.git; let crash = 'checkout'
  w.f.backend.git = async (cwd, a, o) => { const sub = a.find((x, i) => i >= a.lastIndexOf('-c') + 2 && !x.startsWith('-')); if (crash && sub === crash) { crash = null; throw Object.assign(new Error('GIT.CRASHED'), { code: 'GIT.CRASHED' }) } return git0(cwd, a, o) }
  await assert.rejects(w.port('worker_git').prepare_worktree(restoreArgs(t, ref), { generation: 1 }), /GIT\.CRASHED/, 'the interrupted restore is not answered')
  for (const [p, text] of Object.entries(KEPT)) assert.equal(readFileSync(path.join(wt, p), 'utf8'), text, `${p}: a checkpointed file survives the interruption`)
  assert.equal((await w.call('worker_git', 'prepare_worktree', restoreArgs(t, ref))).ok, true, 'restored again: a restore never consumes its checkpoint'); assert.equal(existsSync(path.join(wt, 'apps/mobile/.env')), false)
  // a convergence that did not happen is caught by the re-judgement
  seedWork(w.f, t, { commit: false }); write(wt, 'build/artifact.bin', 'ignored\n'); w.f.backend.git = async (cwd, a, o) => (a.includes('-ffdX') ? { code: 0, stdout: Buffer.alloc(0), stderr: '' } : git0(cwd, a, o))
  assert.deepEqual(await w.call('worker_git', 'prepare_worktree', restoreArgs(t, ref)), { ok: false, code: 'SNAPSHOT.CONVERGENCE_UNVERIFIED' }); w.f.backend.git = git0
  // the VM changes while restoring
  seedWork(w.f, t, { commit: false }); w.f.backend.git = async (cwd, a, o) => { if (a.includes('-ffdX')) w.f.knobs.reusedPid = true; return git0(cwd, a, o) }
  assert.deepEqual(await w.call('worker_git', 'prepare_worktree', restoreArgs(t, ref)), { ok: false, code: 'WORKER.INSTANCE_CHANGED' }, 'never answered as restored'); w.f.knobs.reusedPid = false; w.f.backend.git = git0
  // Gamma S8 (R1, fixture fidelity — corrects the S7 claim "after a restart and a NEW attestation the verified content restores"): the REAL guest's boot wipes every worktree, so a lost instance's
  // not-preserved work is never "restored after a restart": the boot itself is refused and the disk is retained, un-booted, for the owner
  await w.call('worker_lifecycle', 'stop_worker', {})
  const held = await w.call('worker_lifecycle', 'ensure_worker', { task_id: t }); assert.equal(held.code, 'WORKER.PRIOR_WORK_UNPRESERVED'); assert.equal(held.incident, 'WORKER_HELD')
  assert.equal(readFileSync(path.join(wt, Object.keys(KEPT)[0]), 'utf8'), Object.values(KEPT)[0], 'the retained disk still holds the work')
})

/** the same worker behind the REAL account service (its own broker generation fence), the controller's IPC client and port transports, and the REAL live engine adapters */
async function liveWorker({ wrap = null } = {}) {
  const w = worker(); const handlers = wrap ? wrap(w, w.h.worker_supervisor) : w.h.worker_supervisor
  const gi = new GenerationIssuer(); const ledgerIdentity = `v3m-ledger-${randomBytes(4).toString('hex')}`
  const svc = createAccountService({ admission: OPEN, role: 'worker_supervisor', account: 'dh3-worker', handlers, fence: new BrokerFence(null, { authority: gi.authority, ledgerIdentity }), clientVerifier: OK })
  const ep = endpoint(); await svc.listen(ep); services.push(svc)
  const ipc = createIpcClient({ endpoint: ep, role: 'worker_supervisor', expectedSid: w.f.authority.provisioning.roles.worker_supervisor.sid, peerVerifier: OK })
  const ports = Object.fromEntries(['session_execution', 'worker_lifecycle', 'worker_git', 'worker_tests'].map((p) => { const t = createPortTransport({ portId: p, ipc, timeoutMs: 120_000 }); return [p, Object.freeze({ call: (op, args, o = {}) => t(op, args, { signal: o.signal, generation: o.generation }) })] }))
  const g = { token: gi.issue({ ledgerIdentity, holder: 'controller' }) }
  const adapters = () => createLiveEngineAdapters({ ports, custody: { credentialFor: () => Object.freeze({}) }, generation: () => g.token, workerPin: w.f.authority.workerPin, clock: Date.now, hostSampler: () => ({}),
    subscriptionStore: { load: () => null, save: () => {} }, contextPack: async () => '', notifier: { send: async () => true } })
  return { ...w, gi, g, ledgerIdentity, live: adapters(), adapters }
}
const identity = (ref) => ({ checkpoint_digest: ref.checkpoint_digest, snapshot_digest: ref.snapshot_digest, base_sha: ref.base_sha, head_sha: ref.head_sha, worker_head_sha: ref.worker_head_sha })

test('Recovery continuity controller verification: the live adapter accepts a restore only on an exact echo AND its own independent re-capture; a stale generation is refused at the worker fence; an unattested or oversized reference is never sent', async () => {
  const L = await liveWorker(); const task = { task_id: 't1', scope: { ...SCOPE } }
  assert.equal((await L.live.worker.ensure(task)).ok, true); assert.equal((await L.live.git.prepareWorktree(task, {})).ok, true)
  const { wt, head } = seedWork(L.f, 't1'); const { ref } = await checkpointOf(L, 't1', head); const restore = identity(ref)
  // a stale generation: a newer controller generation was admitted by the worker's fence; the older one is refused before any handler runs
  const old = L.g.token; L.g.token = L.gi.issue({ ledgerIdentity: L.ledgerIdentity, holder: 'controller' }); assert.equal((await L.live.worker.ensure(task)).ok, true); L.g.token = old
  const s0 = treeState(L.f, wt); assert.deepEqual(await L.live.git.prepareWorktree(task, { snapshotDir: 'x', restore }), { ok: false, code: 'SERVICE.REFUSED.FENCE:GENERATION.STALE' }); assert.deepEqual(treeState(L.f, wt), s0, 'nothing changed')
  L.g.token = L.gi.issue({ ledgerIdentity: L.ledgerIdentity, holder: 'controller' })
  assert.deepEqual(await L.adapters().git.prepareWorktree(task, { snapshotDir: 'x', restore }), { ok: false, code: 'WORKER.NOT_ATTESTED' }, 'a controller that attested nothing restores nothing')
  assert.deepEqual(await L.live.git.prepareWorktree({ ...task, scope: { allowed_paths: Array.from({ length: 300 }, (_, i) => `apps/${'p'.repeat(180)}/${i}/**`) } }, { snapshotDir: 'x', restore }), { ok: false, code: 'SNAPSHOT.REFERENCE_TOO_LARGE' })
  assert.deepEqual(await L.live.git.prepareWorktree(task, { snapshotDir: 'x', restore: { ...restore, worker_head_sha: undefined } }), { ok: false, code: 'SNAPSHOT.REFERENCE_INCOMPLETE' })
  assert.deepEqual(await L.live.git.prepareWorktree(task, { snapshotDir: 'x', restore, readonly: true }), { ok: false, code: 'SNAPSHOT.RESTORE_READONLY' }); assert.deepEqual(treeState(L.f, wt), s0)
  assert.deepEqual(await L.live.git.prepareWorktree(task, { snapshotDir: 'x', restore }), { ok: true, head_sha: head, base_sha: L.main, tree_digest: L.f.git(wt, ['rev-parse', 'HEAD^{tree}']).stdout.toString().trim(), snapshot_digest: ref.snapshot_digest })
  // a supervisor whose answer is a claim the worktree does not bear out
  const liar = (echo) => (w, hs) => ({ ...hs, worker_git: { ...hs.worker_git, prepare_worktree: async (a, ctx) => (a.snapshot_ref === null ? hs.worker_git.prepare_worktree(a, ctx)
    : { status: 200, body: { ok: true, head_sha: a.snapshot_ref.worker_head_sha, base_sha: a.snapshot_ref.base_sha, tree_digest: w.f.git(w.f.worktree(a.task_id), ['rev-parse', 'HEAD^{tree}']).stdout.toString().trim(), snapshot_digest: a.snapshot_ref.snapshot_digest, checkpoint_digest: echo ?? a.snapshot_ref.checkpoint_digest } }) } })
  for (const [echo, code] of [[null, 'SNAPSHOT.RESTORED_STATE_MISMATCH'], ['e'.repeat(64), 'SNAPSHOT.RESTORE_NOT_CONFIRMED']]) {
    const M = await liveWorker({ wrap: liar(echo) }); assert.equal((await M.live.worker.ensure(task)).ok, true); assert.equal((await M.live.git.prepareWorktree(task, {})).ok, true)
    const s = seedWork(M.f, 't1'); const c = await checkpointOf(M, 't1', s.head)
    assert.deepEqual(await M.live.git.prepareWorktree(task, { snapshotDir: 'x', restore: identity(c.ref) }), { ok: false, code }, `the controller never takes the supervisor's word (${code})`)
  }
})

/** the LIVE adapter functions replace the simulated worker / session / git adapters of the harness (the engine itself, its ledger, governors and recovery supervisor are unchanged) */
function useLive(h, live) {
  for (const k of ['ensure', 'terminateSession', 'cleanupGuest', 'verifyNoWorkerProcesses', 'stopWorker', 'liveness']) h.adapters.worker[k] = live.worker[k]
  h.adapters.session.runUnit = live.session.runUnit; h.adapters.session.notes = live.session.notes; Object.assign(h.adapters.git, live.git)
}
const harnesses = []; after(() => { for (const h of harnesses) { try { h.close() } catch { /* closed */ } } })
function implementingTask(h, L, text = 'Add the offline queue indicator.') {
  const id = h.submit({ base_sha: L.main, requirements: { text } }); for (const s of ['queued', 'planning', 'implementing']) assert.ok(h.ledger.transition(id, s).ok, s)
  h.ledger.savePlan(id, { steps: [{ id: 's1', title: 'indicator' }] }); return id
}
/** what a session leaves at a boundary: a commit (the worker head moves), new and STAGED-only work, a credential-shaped file and an out-of-scope edit */
function sessionWork(f, t, { commit = true } = {}) {
  const wt = f.worktree(t)
  if (commit) { write(wt, 'apps/mobile/committed.txt', 'committed by the session\n'); f.git(wt, ['add', '-A']); f.git(wt, ['commit', '-q', '-m', 'session commit']) }
  write(wt, 'apps/mobile/feature.txt', 'uncommitted feature\n'); write(wt, 'apps/mobile/staged.txt', 'staged only\n'); f.git(wt, ['add', 'apps/mobile/staged.txt'])
  write(wt, 'apps/mobile/.env', 'API_KEY=abcdefghijklmnopqrstuvwxyz0123456789\n'); write(wt, 'README.md', 'base\nan out-of-scope edit\n')
  return { wt, head: f.git(wt, ['rev-parse', 'HEAD']).stdout.toString().trim() }
}
function assertRestored(f, wt, head, why) {
  assert.equal(readFileSync(path.join(wt, 'apps/mobile/feature.txt'), 'utf8'), 'uncommitted feature\n', `${why}: uncommitted work restored`)
  assert.equal(readFileSync(path.join(wt, 'apps/mobile/staged.txt'), 'utf8'), 'staged only\n', `${why}: staged-only work restored`)
  assert.equal(existsSync(path.join(wt, 'apps/mobile/.env')), false, `${why}: quarantined content never restored`); assert.equal(readFileSync(path.join(wt, 'README.md'), 'utf8'), 'base\n', `${why}: out-of-scope edit not restored`)
  assert.equal(f.git(wt, ['rev-parse', 'HEAD']).stdout.toString().trim(), head, `${why}: the worker head`)
}
const kinds = (h, id) => h.ledger.recoveryHistory(id).map((r) => r.kind)

test('Recovery continuity context renewal (REAL engine session runner): work at the renewal boundary is checkpointed, restored IN PLACE, verified independently, and the stage resumes and completes', async () => {
  const L = await liveWorker(); let h = null; let id = null; let seeded = null
  h = createHarness({ root: tmp('v3m-renew-'), cfg: { cliVersion: '2.1.0' }, hook: (name, ctx) => { if (name === 'after_unit' && ctx.taskId === id && seeded === null) { seeded = sessionWork(L.f, id); h.clock.advance(31 * 60_000) } } }); harnesses.push(h)
  useLive(h, L.live); id = implementingTask(h, L, 'Add the offline queue indicator. LIMIT'); const token0 = h.ledger.getTask(id).fencing_token
  const out = await runSessionStage(h.engine, id, SPEC)
  assert.equal(out.status, 'done', JSON.stringify(out).slice(0, 300)); assert.deepEqual(out.deliverable, { done: true }); assert.equal(out.executions.length, 2, 'one renewal: two executions')
  const k = kinds(h, id); assert.ok(k.includes('context_renewed')); for (const bad of ['incident_reported', 'checkpoint_unusable', 'uncommitted_work_not_preserved']) assert.ok(!k.includes(bad), bad)
  const cps = h.ledger.db.prepare('SELECT * FROM checkpoints WHERE task_id=? ORDER BY seq').all(id); assert.equal(cps.length, 1); const cp = h.ledger.getCheckpoint(cps[0].checkpoint_id)
  assert.match(cp.reason, /^CONTEXT_RENEWAL:/); assert.equal(cp.verified, 1); assert.equal(cp.payload.worker_head_sha, seeded.head); assert.ok(existsSync(path.join(h.dirs.snapshots, cp.snapshot_ref, 'manifest.json')), 'the snapshot is kept')
  assert.deepEqual(cp.payload.quarantined.map((q) => q.path).sort(), ['README.md', 'apps/mobile/.env'], 'the loss of unsafe content is recorded, never silent')
  assertRestored(L.f, seeded.wt, seeded.head, 'after the renewal'); assert.equal(h.ledger.getTask(id).fencing_token, token0, 'a clean renewal does not advance the fencing token')
  assert.deepEqual(h.ledger.liveLeases(), []); assert.equal(h.ledger.db.prepare('SELECT COUNT(*) c FROM action_intents WHERE task_id=?').get(id).c, 0, 'no external effect')
})

test('Recovery continuity crash recovery: a dead controller\'s session work becomes a CRASH_RECOVERY checkpoint atomically with the supersession, is restored IN PLACE by the restarted controller and resumes; a second crash after the restore restores again', async () => {
  const L = await liveWorker(); const root = tmp('v3m-crash-'); const cfg = { cliVersion: '2.1.0' }
  let h = createHarness({ root, cfg }); useLive(h, L.live); const id = implementingTask(h, L); let seeded = null
  const die = async (h0, work) => { // the controller that dies: its lease, its running execution, ONE real unit of its session, the session's uncommitted work; no teardown, no checkpoint
    const acq = h0.ledger.acquireLease({ taskId: id, role: 'implementer', stage: 'implementing', model: 'sonnet', effort: 'medium', ttlMs: 35 * 60_000 }); assert.ok(acq.ok, acq.code)
    const task = h0.ledger.getTask(id); assert.equal((await h0.adapters.worker.ensure(task)).ok, true); if (!seeded) assert.equal((await h0.adapters.git.prepareWorktree(task, {})).ok, true)
    h0.ledger.markExecutionRunning(acq.lease.execution_id)
    assert.equal((await h0.adapters.session.runUnit({ task, lease: acq.lease, route: SPEC.route, prompt: 'work LIMIT', resume: false, readonly: false, limits: { maxTurns: 20, timeoutMs: 60_000 }, stage: 'implementing' })).status, 'unit_limit')
    if (work) seeded = sessionWork(L.f, id); h0.close()
  }
  const restart = async () => { // a NEW controller: a new ledger handle and a new live adapter set (nothing attested yet), the same worker and service
    const h1 = createHarness({ root, cfg }); harnesses.push(h1); useLive(h1, L.adapters()); const token = h1.ledger.getTask(id).fencing_token
    const lease = h1.ledger.liveLeases()[0]; assert.equal(lease.task_id, id)
    assert.equal((await reconcileSlot(h1.engine, { reason: 'HOST_RESTARTED', lease })).cleared, true)
    const cp = h1.ledger.latestCheckpoint(id); assert.equal(cp.reason, 'CRASH_RECOVERY'); assert.equal(cp.verified, 1); assert.ok(cp.snapshot_ref); assert.equal(h1.ledger.getTask(id).fencing_token, token + 1, 'the recovery fenced the dead session off')
    assert.ok(h1.ledger.transition(id, h1.ledger.resumeTarget(id)).ok); return { h1, cp }
  }
  await die(h, true); const a = await restart(); h = a.h1
  const out = await runSessionStage(h.engine, id, SPEC); assert.equal(out.status, 'done', JSON.stringify(out).slice(0, 300))
  assert.ok(!kinds(h, id).includes('incident_reported') && !kinds(h, id).includes('checkpoint_unusable')); assertRestored(L.f, seeded.wt, seeded.head, 'after crash recovery')
  await die(h, false); const b = await restart(); h = b.h1 // crashed again right after the restore, before any new work
  assert.equal((await runSessionStage(h.engine, id, SPEC)).status, 'done'); assertRestored(L.f, seeded.wt, seeded.head, 'after the second crash')
  const all = h.ledger.db.prepare("SELECT checkpoint_id, verified FROM checkpoints WHERE task_id=? AND reason='CRASH_RECOVERY'").all(id); assert.equal(all.length, 2); assert.ok(all.every((c) => c.verified === 1), 'every valid checkpoint is kept')
  assert.equal(h.ledger.db.prepare('SELECT COUNT(*) c FROM action_intents WHERE task_id=?').get(id).c, 0, 'no external effect replayed')
})

test('Recovery continuity replaced worker (Gamma closeout §3): a worktree that is gone is never answered with a fresh clone; it is restored from the checkpoint\'s OWN verified artifacts, confirmed by the controller, and the stage resumes with the work', async () => {
  const L = await liveWorker(); const h = createHarness({ root: tmp('v3m-replaced-'), cfg: { cliVersion: '2.1.0' } }); harnesses.push(h); useLive(h, L.live); const id = implementingTask(h, L)
  const acq = h.ledger.acquireLease({ taskId: id, role: 'implementer', stage: 'implementing', model: 'sonnet', effort: 'medium', ttlMs: 35 * 60_000 }); const task = h.ledger.getTask(id)
  assert.equal((await h.adapters.worker.ensure(task)).ok, true); assert.equal((await h.adapters.git.prepareWorktree(task, {})).ok, true); h.ledger.markExecutionRunning(acq.lease.execution_id)
  assert.equal((await h.adapters.session.runUnit({ task, lease: acq.lease, route: SPEC.route, prompt: 'work LIMIT', resume: false, readonly: false, limits: { maxTurns: 20, timeoutMs: 60_000 }, stage: 'implementing' })).status, 'unit_limit')
  const s = sessionWork(L.f, id, { commit: false }); assert.equal((await reconcileSlot(h.engine, { reason: 'HOST_RESTARTED', lease: h.ledger.liveLeases()[0] })).cleared, true); assert.ok(h.ledger.transition(id, h.ledger.resumeTarget(id)).ok)
  const cp = h.ledger.latestCheckpoint(id); assert.equal(cp.reason, 'CRASH_RECOVERY')
  // Gamma S8 (R1): a stop and a replacement boot only follow the worker's OWN confirmation that the hosted worktree is preserved (the controller's worker-wide path does exactly this)
  assert.equal((await h.adapters.git.confirmPreserved(h.ledger.getTask(id), preservationIdentity(cp))).ok, true, 'the worker confirms the checkpoint is its worktree')
  assert.equal((await h.adapters.worker.stopWorker()).verified, true); rmSync(s.wt, { recursive: true, force: true }) // the worker is replaced: its overlay (and the guest worktree) is gone
  const out = await runSessionStage(h.engine, id, SPEC)
  // in place first: the worktree is gone (SNAPSHOT.WORKTREE_MISSING), so — and only so — the checkpoint's own snapshot is sent from the controller store to the replacement and confirmed by the controller's re-capture
  assert.equal(out.status, 'done', JSON.stringify(out).slice(0, 300)); assertRestored(L.f, s.wt, s.head, 'restored into the replaced worker')
  assert.equal(h.ledger.getCheckpoint(cp.checkpoint_id).verified, 1, 'the checkpoint is kept and still verifies (never consumed)')
  for (const bad of ['incident_reported', 'checkpoint_unusable', 'checkpoint_none_recoverable', 'uncommitted_work_not_preserved']) assert.ok(!kinds(h, id).includes(bad), bad)
  assert.ok(existsSync(path.join(h.dirs.snapshots, cp.snapshot_ref, 'manifest.json')), 'the snapshot is kept'); assert.equal(h.ledger.db.prepare('SELECT COUNT(*) c FROM action_intents WHERE task_id=?').get(id).c, 0, 'no external effect')
})

// ---- L1 (A3, A4): "missing" and "dead" only on positive evidence
test('L1 A4: an in-place restore answers SNAPSHOT.WORKTREE_UNREADABLE only for a CERTAIN content refusal of the capture (CAPTURE.*); a failed call goes on (uncertain), changes nothing and costs no checkpoint', async () => {
  const w = worker(); const t = await prepared(w); const { wt, head } = seedWork(w.f, t); const { ref } = await checkpointOf(w, t, head); const s0 = treeState(w.f, wt); const stat0 = w.f.backend.stat
  const via = (stat) => { w.f.backend.stat = stat; return w.call('worker_git', 'prepare_worktree', restoreArgs(t, ref)) }
  const fails = (rel, make) => async (root, r) => { if (r === rel) return make(); return stat0(root, r) }
  const K = 'apps/mobile/new.txt'
  await assert.rejects(via(fails(K, () => ({ type: 'unknown' }))), (e) => e.code === 'CAPTURE.PATH_STATE_UNKNOWN' && e.certain !== true, 'a failed stat is uncertain')
  await assert.rejects(via(fails(K, () => { throw Object.assign(new Error('X'), { code: 'TEST.CERTAIN', certain: true }) })), (e) => e.code === 'TEST.CERTAIN' && e.certain === true, 'a certain refusal that is no content refusal of the capture (an abort, a stop) goes on as it is')
  await assert.rejects(via(fails(K, () => { throw Object.assign(new Error('X'), { code: 'CAPTURE.LOOKALIKE' }) })), (e) => e.code === 'CAPTURE.LOOKALIKE' && e.certain !== true, 'a CAPTURE code that is not certain is no answer')
  assert.deepEqual(treeState(w.f, wt), s0, 'nothing changed')
  assert.deepEqual(await via(fails(K, () => ({ type: 'other' }))), { ok: false, code: 'SNAPSHOT.WORKTREE_UNREADABLE' }, 'a certain content refusal is still the answer'); assert.deepEqual(treeState(w.f, wt), s0)
  w.f.backend.stat = stat0; const r = await w.call('worker_git', 'prepare_worktree', restoreArgs(t, ref)); assert.equal(r.ok, true, 'the same reference restores when the call works')
})

test('L1 A3 (the worst case): a failed connection during a renewal is no clean capture: no new verified checkpoint is made, the older one stays the newest and usable, and the renewal itself ends without the work being lost', async () => {
  const L = await liveWorker(); let down = false; let id = null; let seeded = null
  const git0 = L.f.backend.git; const stat0 = L.f.backend.stat
  L.f.backend.git = async (cwd, a, o) => (down ? { code: 255, stdout: Buffer.alloc(0), stderr: '' } : git0(cwd, a, o)); L.f.backend.stat = async (root, rel) => (down ? { type: 'unknown' } : stat0(root, rel))
  const h = createHarness({ root: tmp('v3m-down-'), cfg: { cliVersion: '2.1.0' }, hook: (name, ctx) => { if (name === 'after_unit' && ctx.taskId === id && seeded === null) { seeded = sessionWork(L.f, id); h.clock.advance(31 * 60_000); down = true } } }); harnesses.push(h)
  useLive(h, L.live); id = implementingTask(h, L, 'Add the offline queue indicator. LIMIT')
  // an older verified checkpoint of the same task, made while the connection works
  const task = h.ledger.getTask(id); assert.equal((await L.live.worker.ensure(task)).ok, true); assert.equal((await L.live.git.prepareWorktree(task, {})).ok, true)
  sessionWork(L.f, id, { commit: false }); const cap0 = await captureWork(h.engine, id, null); assert.equal(cap0.error, undefined, JSON.stringify(cap0).slice(0, 200)); const p0 = persistCheckpoint(h.engine, id, cap0, { reason: 'EARLIER', stage: 'implementing', always: true }); assert.equal(p0.ok, true)
  const older = h.ledger.latestCheckpoint(id); assert.equal(older.verified, 1); const count = () => h.ledger.db.prepare('SELECT COUNT(*) c FROM checkpoints WHERE task_id=?').get(id).c; assert.equal(count(), 1)
  // the capture itself: a failed call is an ERROR, never a clean empty "missing"
  down = true; const cap1 = await captureWork(h.engine, id, null); assert.deepEqual([cap1.error, cap1.worktree, cap1.files], ['CAPTURE.WORKTREE_STATE_UNKNOWN', 'unknown', 0])
  const p1 = persistCheckpoint(h.engine, id, cap1, { reason: 'DIRECT', stage: 'implementing', always: true }); assert.deepEqual([p1.ok, p1.problems], [false, ['CAPTURE.WORKTREE_STATE_UNKNOWN']])
  assert.equal(h.ledger.latestCheckpoint(id).checkpoint_id, older.checkpoint_id, 'the older checkpoint is still the newest'); assert.equal(count(), 1); assert.equal(h.ledger.getCheckpoint(older.checkpoint_id).verified, 1)
  down = false; assert.equal((await captureWork(h.engine, id, null)).error, undefined, 'the opposite: with the connection back the same capture is clean')
  // the renewal of a real stage: the connection fails right at the renewal boundary
  down = false; seeded = null; const out = await runSessionStage(h.engine, id, SPEC)
  assert.notEqual(out.status, 'done', JSON.stringify(out).slice(0, 300)); down = false
  assert.equal(count(), 1, 'no new checkpoint was made during the failure'); assert.equal(h.ledger.latestCheckpoint(id).checkpoint_id, older.checkpoint_id); assert.ok(seeded !== null, 'the renewal boundary was reached'); assert.ok(h.ledger.recoveryHistory(id).some((r) => r.kind === 'uncommitted_work_not_preserved' && /^CONTEXT_RENEWAL:/.test(String(r.detail?.reason)) && String(r.detail?.problems).includes('CAPTURE.WORKTREE_STATE_UNKNOWN')), `the renewal's own capture failed: ${kinds(h, id).join()}`)
  assert.equal(existsSync(path.join(L.f.worktree(id), 'apps/mobile/feature.txt')), true, 'the uncommitted work is still there')
})

test('L1 F4 (A4): a failed call at the SECOND judgement of an in-place restore (after the convergence) is uncertain: no SNAPSHOT.* answer, the worktree stays dirty in custody, and the same call again without the failure ends ok', async () => {
  const w = worker(); const t = await prepared(w); const { head } = seedWork(w.f, t); const { ref } = await checkpointOf(w, t, head); const git0 = w.f.backend.git; const stat0 = w.f.backend.stat; let converged = false
  w.f.backend.git = async (cwd, a, o) => { if (a.includes('read-tree')) converged = true; return git0(cwd, a, o) } // the convergence starts with read-tree: everything judged after it is the SECOND judgement
  w.f.backend.stat = async (root, r) => (converged ? { type: 'unknown' } : stat0(root, r))
  await assert.rejects(w.call('worker_git', 'prepare_worktree', restoreArgs(t, ref)), (e) => e.code === 'CAPTURE.PATH_STATE_UNKNOWN' && e.certain !== true && !/^SNAPSHOT\./.test(e.code), 'uncertain, never a SNAPSHOT.* answer')
  assert.ok(converged, 'the failure was injected after the convergence'); assert.equal(w.h.custody.inventory().tasks.find((x) => x.task_id === t)?.state, 'dirty', 'custody stays dirty')
  w.f.backend.git = git0; w.f.backend.stat = stat0; const r = await w.call('worker_git', 'prepare_worktree', restoreArgs(t, ref)); assert.equal(r.ok, true, 'the same call without the failure ends ok')
})
