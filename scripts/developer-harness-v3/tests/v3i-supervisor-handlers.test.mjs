// Gamma E-6 (AC-6) — the worker / review supervisor handlers over a DISPOSABLE worker (tests/support/inert-worker.mjs): real git on disposable repositories, the reviewed launcher's runSession over a scripted
// CLI stub, and native job proofs from the real native-helper-driver with a policy-pinned STUB helper. Every answer is judged by the CONTROLLER's own rules (live-schemas validateResponse,
// worker-admission evaluateWorkerAttestation, recovery-adapters terminationProof), so the supervisor and the controller are verified against each other. No VM, account, provider or real helper is involved.
import { OPEN } from './support/open-admission.mjs'
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { LIVE_PORTS } from '../orchestrator/live/adapter-ports.mjs'
import { RESPONSE_SCHEMAS, validateResponse } from '../orchestrator/live/live-schemas.mjs'
import { evaluateWorkerAttestation } from '../orchestrator/live/worker-admission.mjs'
import { WORKER_VM_JOB_ID, jobIdForExecution, terminationProof } from '../orchestrator/live/recovery-adapters.mjs'
import { splitPrompt } from '../orchestrator/live/prompt-artifact.mjs'
import { createAccountService } from '../transports/account-service.mjs'
import { SUPERVISOR_HANDLER_PLAN } from '../transports/port-table.mjs'
import { createSupervisorHandlers, parseTestCounts } from '../transports/supervisor/supervisor-handlers.mjs'
import { serveSupervisors } from '../transports/supervisor/supervisor-service.mjs'
import { isAcceptanceTask } from '../transports/acceptance-scope.mjs'
import { inertWorker } from './support/inert-worker.mjs'

const SUP = ['session_execution', 'review_execution', 'worker_lifecycle', 'worker_git', 'worker_tests']
const fixtures = []; after(() => { for (const f of fixtures) f.close() })
const UNIT_TEST = "import { test } from 'node:test'\ntest('a', () => {})\ntest('b', () => {})\n"
function setup(knobs, config = {}, edit = null) {
  const f = inertWorker({ knobs, edit }); fixtures.push(f)
  const testPlan = { units: { 'unit-a': { argv: [process.execPath, '--test', '--test-reporter=spec', 'u.test.mjs'], cwd: 'tests', timeout_ms: 60_000 } } }
  const h = createSupervisorHandlers({ authority: f.authority, backend: f.backend, testPlan, config, custody: f.custody() })
  const port = (p) => (p === 'review_execution' ? h.review_supervisor : h.worker_supervisor)[p]
  /** one call as the account service makes it, judged by the controller's schema */
  const call = async (p, op, args, gen = 1) => { const r = await port(p)[op](structuredClone(args), { signal: new AbortController().signal, generation: gen, port: p, op }); const v = validateResponse(p, op, r); assert.ok(v.ok, `${p}.${op} answer must pass the controller schema: ${JSON.stringify(r).slice(0, 300)}`); return r.body }
  return { f, h, call, port }
}
const commit = (f, t, file, text) => { const wt = f.worktree(t); writeFileSync(path.join(wt, file), text); f.git(wt, ['add', '-A']); f.git(wt, ['commit', '-q', '-m', 'work']) }
const unit = (t, x, extra = {}) => ({ task_id: t, execution_id: x, stage: 'implementing', model: 'claude-test', effort: null, prompt: 'do the work', resume: false, readonly: false, max_turns: null, timeout_ms: null, ...extra })

test('Gamma E-6 matrix: all 30 supervisor operations have one implemented handler, a plan row naming it, a controller response schema, and are served only under their own role', () => {
  const { h } = setup()
  let n = 0
  for (const p of SUP) {
    const set = (p === 'review_execution' ? h.review_supervisor : h.worker_supervisor)[p]
    assert.deepEqual(Object.keys(set).sort(), Object.keys(LIVE_PORTS[p].ops).sort(), `${p}: exactly its operations`)
    for (const op of Object.keys(LIVE_PORTS[p].ops)) { n += 1; assert.equal(typeof set[op], 'function'); assert.match(SUPERVISOR_HANDLER_PLAN[p][op].handler, new RegExp(`supervisor-handlers\\.mjs ${p}\\.${op}$`)); assert.equal(typeof RESPONSE_SCHEMAS[p][op], 'function', `${p}.${op} schema`) }
  }
  assert.equal(n, 35) // Gamma closeout §3: + worker_git.capture_commits, put_restore_chunk, restore_replacement; Gamma S8 (R1): + worker_git.confirm_preserved, hosted_worktrees
  assert.deepEqual(Object.entries(SUPERVISOR_HANDLER_PLAN).flatMap(([p, ops]) => Object.entries(ops).filter(([, e]) => e.gap).map(([op]) => `${p}.${op}`)), ['worker_git.capture_commits'], 'the one stated residual (a replaced worker is now restored; the commits bound is stated)')
  const verifier = { verify: async () => ({ ok: false }) }
  assert.doesNotThrow(() => createAccountService({ admission: OPEN, role: 'worker_supervisor', account: 'dh3-worker', handlers: h.worker_supervisor, clientVerifier: verifier }))
  assert.doesNotThrow(() => createAccountService({ admission: OPEN, role: 'review_supervisor', account: 'dh3-worker', handlers: h.review_supervisor, clientVerifier: verifier }))
  assert.throws(() => createAccountService({ admission: OPEN, role: 'worker_supervisor', account: 'dh3-worker', handlers: h.review_supervisor, clientVerifier: verifier }), /HANDLER_NOT_ALLOWED/)
  assert.throws(() => createSupervisorHandlers({ authority: { ...h }, backend: {}, testPlan: { units: { a: {} } } }), /AUTHORITY_NOT_POLICY/)
  assert.throws(() => createSupervisorHandlers({ authority: setup().f.authority, backend: {}, testPlan: { units: { a: {} } } }), /SUPERVISOR\.CUSTODY_NOT_CONFIGURED/, 'Gamma S8: no custody journal, no supervisor')
})

test('Gamma E-6 lifecycle: the sealed golden gates the start; the VM runs in its native job; the attestation passes the owner pin; the stop is the dh3-worker-vm job proof; reprovision only after it', async () => {
  const { f, call, port } = setup()
  await assert.rejects(port('worker_git').worktree_state({ task_id: 't1' }, {}), /WORKER\.NOT_ADMITTED/)
  f.knobs.goldenTamper = true; assert.deepEqual(await call('worker_lifecycle', 'ensure_worker', { task_id: 't1' }), { ok: false, code: 'WORKER.GOLDEN_UNVERIFIED', incident: 'WORKER_CONTAMINATED', detail: {} }); f.knobs.goldenTamper = false
  assert.deepEqual(await call('worker_lifecycle', 'ensure_worker', { task_id: 't1' }), { ok: true })
  const att = (await call('worker_lifecycle', 'worker_attestation', { task_id: 't1' })).attestation
  assert.deepEqual(evaluateWorkerAttestation(att, f.authority.workerPin, { now: Date.now() }), { ok: true, vm_instance_id: att.vm_instance_id })
  assert.equal(att.image_sha256, f.goldenSha); assert.equal(att.worker_account_sid, f.authority.provisioning.roles.worker_supervisor.sid)
  const live = await call('worker_lifecycle', 'worker_liveness', {}); assert.equal(live.liveness.qemu, true)
  assert.equal((await call('worker_lifecycle', 'verify_golden', {})).sha256, f.goldenSha)
  assert.deepEqual(await call('worker_lifecycle', 'reprovision_overlay', { task_id: 't1', golden_sha256: f.goldenSha }), { ok: false, code: 'WORKER.STOP_NOT_PROVEN' }, 'never over a running VM')
  f.knobs.reusedPid = true; await assert.rejects(port('worker_git').worker_head({ task_id: 't1' }, {}), /WORKER\.INSTANCE_NOT_VERIFIED/, 'a recorded pid that is no longer our QEMU admits nothing'); f.knobs.reusedPid = false
  assert.deepEqual(await call('worker_lifecycle', 'ensure_worker', { task_id: 't1' }), { ok: false, code: 'WORKER.IDENTITY_UNVERIFIED', incident: 'WORKER_CONTAMINATED', detail: { reused: false } }, 'a VM this supervisor no longer admits is an incident, never adopted')
  const stop = await call('worker_lifecycle', 'stop_worker', {})
  assert.deepEqual(terminationProof(stop, { pinnedHelperSha256: f.authority.workerPin.native_job_helper_sha256, expectedJobId: WORKER_VM_JOB_ID }), { verified: true, host: true })
  assert.equal(terminationProof(stop, { pinnedHelperSha256: f.authority.workerPin.native_job_helper_sha256, expectedJobId: jobIdForExecution('x1') }).code, 'PROCESS.JOB_WRONG_ID')
  assert.deepEqual(await call('worker_lifecycle', 'reprovision_overlay', { task_id: 't1', golden_sha256: 'e'.repeat(64) }), { ok: false, code: 'WORKER.GOLDEN_MISMATCH' })
  assert.deepEqual(await call('worker_lifecycle', 'reprovision_overlay', { task_id: 't1', golden_sha256: f.goldenSha }), { ok: true })
  assert.deepEqual(await call('worker_lifecycle', 'reprovision_overlay', { task_id: 't1', golden_sha256: f.goldenSha }), { ok: false, code: 'WORKER.STOP_NOT_PROVEN' }, 'one overlay per proven stop')
  const cand = await call('worker_lifecycle', 'rebuild_golden_candidate', {}); assert.equal(cand.ok, true); assert.notEqual(cand.candidate_sha256, f.goldenSha)
  assert.deepEqual(await call('worker_lifecycle', 'ensure_worker', { task_id: 't1' }), { ok: true }); assert.deepEqual(await call('worker_lifecycle', 'stop_worker', {}).then((b) => b.verified), true)
  assert.deepEqual(await call('worker_lifecycle', 'ensure_worker', { task_id: 't1' }), { ok: true }); await call('worker_lifecycle', 'stop_worker', {})
  assert.deepEqual(await call('worker_lifecycle', 'ensure_worker', { task_id: 't1' }), { ok: false, code: 'WORKER.START_BUDGET_EXHAUSTED' }, 'bounded starts per task')
  const g = setup(); await g.call('worker_lifecycle', 'ensure_worker', { task_id: 't2' })
  writeFileSync(g.f.helper, '// swapped after pinning\n'); await assert.rejects(g.port('worker_lifecycle').worker_attestation({ task_id: 't2' }, {}), /NATIVE\.HELPER_DIGEST_MISMATCH/, 'the installed job helper is re-hashed for every attestation')
})

test('Gamma E-6 sessions: run_unit runs the reviewed launcher inside the execution job; termination is THIS execution\'s job proof (INT-04); one session at a time; launch invariants, generation and task bound', async () => {
  const { f, call, port } = setup(); await call('worker_lifecycle', 'ensure_worker', { task_id: 't1' })
  await call('worker_git', 'prepare_worktree', { task_id: 't1', snapshot_ref: null, readonly: false })
  const issued = Date.now() - 1
  const u = await call('session_execution', 'run_unit', unit('t1', 'x1', { prompt: 'do it WORK:{"plan":{"steps":[]}}' }))
  assert.equal(u.unit_status, 'work_complete'); assert.deepEqual(u.work, { plan: { steps: [] } }); assert.equal(u.session.fresh, true); assert.equal(u.session.execution_id, 'x1')
  assert.equal(u.prompt_sha256, createHash('sha256').update('do it WORK:{"plan":{"steps":[]}}').digest('hex'))
  const u2 = await call('session_execution', 'run_unit', unit('t1', 'x1', { resume: true, prompt: 'more LIMIT' })); assert.equal(u2.unit_status, 'unit_limit'); assert.equal(u2.session.fresh, false); assert.equal(u2.session.context_id, u.session.context_id)
  const bad = await call('session_execution', 'run_unit', unit('t1', 'x1', { resume: true, prompt: 'BADWORK' })); assert.equal(bad.code, 'SESSION.WORK_DOCUMENT_INVALID')
  // a large prompt through the content-addressed artifact channel
  const big = `${'x'.repeat(60 * 1024)} WORK:{"big":true}`; const s = splitPrompt(big)
  for (let i = 0; i < s.chunks.length; i += 1) await call('session_execution', 'put_prompt_chunk', { task_id: 't1', execution_id: 'x1', artifact_sha256: s.sha256, index: i, total: s.chunks.length, chunk_b64: s.chunks[i] })
  const ua = await call('session_execution', 'run_unit', unit('t1', 'x1', { resume: true, prompt: null, prompt_artifact: { sha256: s.sha256, bytes: s.bytes, chunks: s.chunks.length } }))
  assert.equal(ua.prompt_sha256, s.sha256); assert.deepEqual(ua.work, { big: true })
  await assert.rejects(port('session_execution').run_unit(unit('t2', 'x1'), { generation: 1 }), /EXECUTION_TASK_MISMATCH/)
  await assert.rejects(port('session_execution').run_unit(unit('t1', 'x1', { resume: true }), { generation: 0 }), /GENERATION\.SESSION_STALE/)
  await assert.rejects(port('session_execution').run_unit(unit('t1', 'x9', { stage: 'security_review', readonly: true }), { generation: 1 }), /REVIEW_STAGE_ON_WORK_PORT/)
  f.knobs.unsafeArgv = true; await assert.rejects(port('session_execution').run_unit(unit('t1', 'x8'), { generation: 1 }), /SUPERVISOR\.LAUNCH_INVARIANT/, 'nothing starts with a bypass argv, whatever planned it'); f.knobs.unsafeArgv = false
  // one reasoning session at a time: a hanging unit holds the slot until its job is terminated with proof
  const hang = port('session_execution').run_unit(unit('t1', 'x2', { prompt: 'HANG', timeout_ms: 600_000 }), { signal: new AbortController().signal, generation: 1 })
  await new Promise((r) => setTimeout(r, 400))
  await assert.rejects(port('session_execution').run_unit(unit('t1', 'x3'), { generation: 1 }), /SUPERVISOR\.SESSION_ACTIVE/)
  await assert.rejects(port('worker_tests').run_tests({ task_id: 't1' }, { generation: 1 }), /SUPERVISOR\.SESSION_ACTIVE/, 'tests never run beside a session')
  const term = await call('worker_lifecycle', 'terminate_session', { execution_id: 'x2' })
  const judged = terminationProof(term, { pinnedHelperSha256: f.authority.workerPin.native_job_helper_sha256, expectedJobId: jobIdForExecution('x2'), notBefore: issued })
  assert.deepEqual(judged, { verified: true, host: true }, `the controller accepts this execution's job proof: ${JSON.stringify(term).slice(0, 200)}`)
  assert.equal(terminationProof(term, { pinnedHelperSha256: f.authority.workerPin.native_job_helper_sha256, expectedJobId: jobIdForExecution('x1') }).code, 'PROCESS.JOB_WRONG_ID', 'never a proof for another execution')
  assert.equal((await hang).body.unit_status, 'failed')
  // Gamma F-1: no job held: no proof — the execution is named, ended (tombstoned) with zero units, and nothing may run under it afterwards
  assert.deepEqual(await call('worker_lifecycle', 'terminate_session', { execution_id: 'never-ran' }), { verified: false, execution_id: 'never-ran', units: 0, ended: true }, 'no job held: no proof')
  await assert.rejects(port('session_execution').run_unit(unit('t1', 'never-ran'), { generation: 1 }), /SUPERVISOR\.SESSION_ENDED/, 'a tombstoned execution never runs a unit (a delayed or replayed request)')
  await assert.rejects(port('session_execution').start_session({ task_id: 't1', execution_id: 'never-ran', stage: 'implementing', readonly: false }, { generation: 1 }), /SUPERVISOR\.EXECUTION_EXISTS/)
  const notes = await call('session_execution', 'session_notes', { execution_id: 'x1' }); assert.equal(notes.notes, '')
  writeFileSync(f.backend.paths.notes('x1'), 'note\u0007 with bell\n'); assert.equal((await call('session_execution', 'session_notes', { execution_id: 'x1' })).notes, 'note with bell\n')
  const st = await call('session_execution', 'start_session', { task_id: 't1', execution_id: 'x4', stage: 'implementing', readonly: false }); assert.equal(st.session.fresh, true)
  const cp = await call('session_execution', 'checkpoint', { task_id: 't1', execution_id: 'x4' }); assert.equal(cp.checkpoint.context_id, st.session.context_id)
  const rn = await call('session_execution', 'renew_context', { task_id: 't1', execution_id: 'x4' }); assert.notEqual(rn.session.context_id, st.session.context_id)
  const stop = await call('session_execution', 'stop_session', { task_id: 't1', execution_id: 'x1' }); assert.deepEqual(terminationProof(stop, { pinnedHelperSha256: f.authority.workerPin.native_job_helper_sha256, expectedJobId: jobIdForExecution('x1') }), { verified: true, host: true })
  await assert.rejects(port('session_execution').run_unit(unit('t1', 'x1', { resume: true }), { generation: 1 }), /SESSION_ENDED/)
})

test('BUILT-IN PLUGINS (live path): a work or review unit whose CLI lists a foreign, look-alike or switched-off plugin, or no plugin list, fails; the two guards of the pinned version pass', async () => {
  const { f, call } = setup({}, {}, (la) => { la.worker.cli_version = '2.1.331' }); await call('worker_lifecycle', 'ensure_worker', { task_id: 't1' }); await call('worker_git', 'prepare_worktree', { task_id: 't1', snapshot_ref: null, readonly: false })
  const guards = ['sec-default', 'privacy'].map((n) => ({ name: `cc-plugin-${n}`, source: `cc-plugin-${n}@builtin` })); const prompt = (plugins) => `do it\nINIT:${JSON.stringify({ claude_code_version: '2.1.331', plugins })}`
  const run = (x, plugins, o = {}) => call(...(o.readonly ? ['review_execution', 'run_review_unit'] : ['session_execution', 'run_unit']), unit('t1', x, { prompt: prompt(plugins), ...o })); let n = 0
  assert.equal((await run('ok', guards)).unit_status, 'work_complete')
  for (const plugins of [[...guards, { name: 'x', source: 'x@market' }], [{ ...guards[0], source: 'cc-plugin-sec-default@market' }], [{ name: 'cc-plugin-agents-md', source: 'cc-plugin-agents-md@builtin' }], null]) {
    const r = await run(`bad${n += 1}`, plugins); assert.equal(r.unit_status, 'failed'); assert.equal(r.code, 'LAUNCH.INIT_MISMATCH:SESSION.UNEXPECTED_PLUGIN', JSON.stringify(plugins))
  }
  commit(f, 't1', 'a.txt', 'work'); const review = { stage: 'security_review', readonly: true }
  assert.equal((await run('r1', [{ name: 'x', source: 'x@market' }], review)).code, 'LAUNCH.INIT_MISMATCH:SESSION.UNEXPECTED_PLUGIN'); assert.equal((await run('r2', guards, review)).unit_status, 'work_complete')
})

test('Gamma E-6 review: a review unit is fresh, read-only by measurement, in a context the task never used; a modified worktree fails the unit; the context never renews', async () => {
  const { f, call, port } = setup(); await call('worker_lifecycle', 'ensure_worker', { task_id: 't1' })
  await call('worker_git', 'prepare_worktree', { task_id: 't1', snapshot_ref: null, readonly: false }); commit(f, 't1', 'a.txt', 'candidate\n')
  const work = await call('session_execution', 'run_unit', unit('t1', 'w1'))
  const rv = { task_id: 't1', execution_id: 'r1', stage: 'independent_review', model: 'claude-test', effort: null, prompt: 'review', resume: false, readonly: true, max_turns: null, timeout_ms: null }
  const r = await call('review_execution', 'run_review_unit', rv); assert.equal(r.unit_status, 'work_complete'); assert.equal(r.session.readonly, true); assert.equal(r.session.fresh, true); assert.notEqual(r.session.context_id, work.session.context_id)
  await assert.rejects(port('review_execution').run_review_unit({ ...rv, resume: false }, { generation: 1 }), /REVIEW\.CONTEXT_FIXED/)
  await assert.rejects(port('review_execution').run_review_unit({ ...rv, execution_id: 'r2', readonly: false }, { generation: 1 }), /REVIEW\.NOT_READONLY/)
  await assert.rejects(port('review_execution').run_review_unit({ ...rv, execution_id: 'w1' }, { generation: 1 }), /REVIEW\.EXECUTION_NOT_REVIEW/, 'a work execution never becomes a review')
  const m = await call('review_execution', 'run_review_unit', { ...rv, execution_id: 'r3', prompt: `MODIFY:${path.join(f.worktree('t1'), 'a.txt')}` })
  assert.equal(m.unit_status, 'failed'); assert.equal(m.code, 'REVIEW.WORKTREE_MODIFIED'); assert.equal(m.session.readonly, false)
  assert.deepEqual(await call('review_execution', 'terminate_review', { execution_id: 'r1' }), { verified: true })
  assert.deepEqual(await call('review_execution', 'terminate_review', { execution_id: 'w1' }), { verified: false }, 'a work execution is not terminated through the review port')
})

test('Gamma E-6 git: a disposable task repository from the mirror; head, capture, candidate facts and the read-only tree digest are exact; a snapshot reference is a stated restore refusal', async () => {
  const { f, call, port } = setup(); await call('worker_lifecycle', 'ensure_worker', { task_id: 't1' })
  assert.deepEqual(await call('worker_git', 'worktree_state', { task_id: 't1' }), { state: 'missing' })
  const p = await call('worker_git', 'prepare_worktree', { task_id: 't1', snapshot_ref: null, readonly: false })
  const main = f.git(f.mirror, ['rev-parse', 'refs/heads/main']).stdout.toString().trim()
  assert.deepEqual(p, { ok: true, head_sha: null, base_sha: main, tree_digest: null, snapshot_digest: null })
  assert.deepEqual(await call('worker_git', 'worker_head', { task_id: 't1' }), { head_sha: null })
  assert.deepEqual(await call('worker_git', 'derive_candidate', { task_id: 't1' }), { ok: false, code: 'CANDIDATE.NOT_DERIVABLE' })
  commit(f, 't1', 'feature.txt', 'feature\n'); const wt = f.worktree('t1'); const head = f.git(wt, ['rev-parse', 'HEAD']).stdout.toString().trim()
  writeFileSync(path.join(wt, 'dirty.txt'), 'uncommitted\n')
  const snap = await call('worker_git', 'capture_snapshot', { task_id: 't1' }); assert.deepEqual(snap.files.map((x) => [x.path, Buffer.from(x.content_b64, 'base64').toString()]), [['dirty.txt', 'uncommitted\n']])
  const d = await call('worker_git', 'derive_candidate', { task_id: 't1' })
  const patch = f.git(wt, ['diff', '--binary', '--full-index', '--no-renames', '--no-color', '--ignore-submodules=none', '--no-ext-diff', '--no-textconv', main, head]).stdout
  assert.deepEqual({ ...d, patch_digest: undefined }, { ok: true, base_sha: main, candidate_sha: head, tree_digest: f.git(wt, ['rev-parse', `${head}^{tree}`]).stdout.toString().trim(), patch_digest: undefined, changed_paths: ['feature.txt'], changes: [{ status: 'A', path: 'feature.txt' }] })
  assert.equal(d.patch_digest, createHash('sha256').update(patch).digest('hex'), 'the patch digest is the trusted git-facts form'); assert.ok(f.kept.get(head)?.length > 0, 'the bundle was checked and kept')
  const t1 = (await call('worker_git', 'tree_digest_after_review', { task_id: 't1' })).tree_digest
  assert.notEqual(t1, d.tree_digest, 'the uncommitted file is part of the working-state digest'); assert.equal(f.git(wt, ['status', '--porcelain']).stdout.toString(), '?? dirty.txt\n', 'and the repository index was never touched')
  // Gamma recovery continuity: a controller-local snapshot PATH is never a reference; a digest-bound reference whose digest the worktree does not hold is refused before any change (restore in place)
  await assert.rejects(port('worker_git').prepare_worktree({ task_id: 't1', snapshot_ref: '/controller/snapshots/snap-1', readonly: false }, { generation: 1 }), /SUPERVISOR\.ARGS_INVALID/)
  const inst = (await call('worker_lifecycle', 'worker_attestation', { task_id: 't1' })).attestation.vm_instance_id
  const wrongRef = { checkpoint_digest: 'a'.repeat(64), snapshot_digest: 'b'.repeat(64), base_sha: main, head_sha: null, worker_head_sha: head, vm_instance_id: inst, scope: { allowed_paths: ['**'], denied_paths: [] } }
  assert.deepEqual(await call('worker_git', 'prepare_worktree', { task_id: 't1', snapshot_ref: wrongRef, readonly: false }), { ok: false, code: 'SNAPSHOT.WORKTREE_MISMATCH' }, 'a reference is never answered as restored without its bytes in the worktree')
  assert.equal(f.git(wt, ['status', '--porcelain']).stdout.toString(), '?? dirty.txt\n', 'and nothing was changed')
  const again = await call('worker_git', 'prepare_worktree', { task_id: 't1', snapshot_ref: null, readonly: false }); assert.equal(again.head_sha, head); assert.equal(again.base_sha, main)
  assert.deepEqual((await call('worker_git', 'capture_snapshot', { task_id: 't1' })).files, [], 'prepare resets to the task head')
  await assert.rejects(port('worker_git').worker_head({ task_id: '../t1' }, {}), /ARGS_INVALID/)
  const small = setup({}, { maxCaptureBytes: 4 }); await small.call('worker_lifecycle', 'ensure_worker', { task_id: 't1' }); await small.call('worker_git', 'prepare_worktree', { task_id: 't1', snapshot_ref: null, readonly: false })
  writeFileSync(path.join(small.f.worktree('t1'), 'big.txt'), 'more than four bytes')
  await assert.rejects(small.port('worker_git').capture_snapshot({ task_id: 't1' }, {}), /CAPTURE\.TOO_LARGE/, 'a capture never exceeds its byte bound (nothing is truncated)')
})

test('Gamma E-6 tests: only allowlisted units run, each in its own native job with a verified reaper; counts come from the runner; tests and sessions exclude each other', async () => {
  const { f, call, port } = setup(); await call('worker_lifecycle', 'ensure_worker', { task_id: 't1' })
  await call('worker_git', 'prepare_worktree', { task_id: 't1', snapshot_ref: null, readonly: false })
  const wt = f.worktree('t1'); mkdirSync(path.join(wt, 'tests')); writeFileSync(path.join(wt, 'tests', 'u.test.mjs'), UNIT_TEST)
  assert.deepEqual(await call('worker_tests', 'test_units', { task_id: 't1' }), { units: ['unit-a'] })
  const one = await call('worker_tests', 'run_test_unit', { task_id: 't1', unit: 'unit-a' })
  assert.equal(one.status, 0); assert.deepEqual(one.counts, { tests: 2, pass: 2, fail: 0, cancelled: 0, skipped: 0, todo: 0 }); assert.deepEqual(one.reaper, { job_verified: true, guest_clean: true })
  const all = await call('worker_tests', 'run_tests', { task_id: 't1' }); assert.deepEqual({ passed: all.passed, results: all.results, fingerprint: all.fingerprint }, { passed: true, results: { passed: 2, failed: 0, skipped: 0 }, fingerprint: null })
  assert.deepEqual(await call('worker_tests', 'verify_tests_stopped', {}), { verified: true })
  await assert.rejects(port('worker_tests').run_test_unit({ task_id: 't1', unit: 'rm-rf' }, { generation: 1 }), /TESTS\.UNIT_NOT_IN_PLAN/)
  writeFileSync(path.join(wt, 'tests', 'u.test.mjs'), "import { test } from 'node:test'\ntest('f', () => { throw new Error('x') })\n")
  const failing = await call('worker_tests', 'run_tests', { task_id: 't1' }); assert.equal(failing.passed, false); assert.equal(failing.fingerprint, 'TESTS.FAILED:unit-a')
  assert.equal(parseTestCounts('ℹ tests 1\nℹ pass 1\nℹ fail 0'), null, 'incomplete counts are never guessed')
  writeFileSync(path.join(wt, 'tests', 'u.test.mjs'), "import { test } from 'node:test'\ntest('slow', async () => { await new Promise((r) => setTimeout(r, 1500)) })\n")
  const slow = port('worker_tests').run_test_unit({ task_id: 't1', unit: 'unit-a' }, { signal: new AbortController().signal, generation: 1 }); await new Promise((r) => setTimeout(r, 400))
  await assert.rejects(port('session_execution').run_unit(unit('t1', 'x1'), { signal: new AbortController().signal, generation: 1 }), /SUPERVISOR\.TESTS_ACTIVE/, 'no session starts beside a running test unit')
  assert.equal((await slow).body.status, 0)
  f.knobs.guestKill = false
  assert.deepEqual(await call('worker_lifecycle', 'cleanup_guest', {}), { verified: false })
})

test('Gamma E-6 live entry: a non-policy authority and an unvalidated runtime are refused before any fence, handler or pipe exists', async () => {
  const f = inertWorker(); fixtures.push(f)
  assert.deepEqual(await serveSupervisors({ authority: {}, backend: f.backend, testPlan: {}, fenceFiles: {} }), { ok: false, code: 'SUPERVISOR.AUTHORITY_NOT_POLICY' })
  const r = await serveSupervisors({ admission: OPEN, authority: f.authority, backend: f.backend, testPlan: {}, fenceFiles: {} })
  assert.equal(r.ok, false); assert.equal(r.code, 'RUNTIME.NOT_VALIDATED', 'the synthetic runtime pin is not this process')
})

// ---- step 5h part B-2: the facts the supervisor's own watch reads (activation-watch.mjs); the VM has no owner, who asked for it decides nothing
const ownerWorld = () => { const f = inertWorker(); fixtures.push(f); const h = createSupervisorHandlers({ authority: f.authority, backend: f.backend, testPlan: { units: { 'unit-a': { argv: [process.execPath, '--version'], cwd: '.', timeout_ms: 60_000 } } }, custody: f.custody() }); return { f, h } }
const ctrl = () => ({ signal: new AbortController().signal, generation: 1 })
const acc = () => ({ signal: new AbortController().signal, generation: 1_000_000, acceptance: Object.freeze({ grant_id: 'g1', gate: 'G-TEST' }) })
const ACC_TASK = 'dh3-acceptance-0123abcd'

test('5h B-2 the lifecycle facts: windowOpen follows the acceptance windows, acceptanceWrites counts the acceptance writes that run (no window, a refused window, a read and a refused write are not counted), no owner of the VM is kept, and the way of the call or the task id decides nothing', async () => {
  const { h } = ownerWorld(); const hs = h.worker_supervisor
  assert.equal(h.lifecycle.vmOwner, undefined, 'no owner of the VM is kept'); assert.equal(h.lifecycle.windowsOpened, undefined, 'a window that was opened is no fact of the lifecycle'); assert.deepEqual([h.lifecycle.windowOpen(), h.lifecycle.acceptanceWrites(), h.lifecycle.bootInProgress()], [false, 0, false])
  const release = h.acceptanceWindow(isAcceptanceTask); assert.equal(typeof release, 'function'); assert.deepEqual([h.lifecycle.windowOpen(), h.lifecycle.acceptanceWrites()], [true, 0], 'a window that was opened and has not written is not counted')
  assert.equal(h.acceptanceWindow(isAcceptanceTask), null, 'one window at a time'); assert.equal(h.lifecycle.acceptanceWrites(), 0, 'a refused window is not counted')
  try { assert.equal((await hs.worker_lifecycle.ensure_worker({ task_id: ACC_TASK }, acc())).body.ok, true) } finally { release() }
  assert.deepEqual([h.lifecycle.windowOpen(), h.lifecycle.acceptanceWrites()], [false, 1], 'closed again, and the counter keeps the write that ran')
  release(); assert.equal(h.lifecycle.acceptanceWrites(), 1, 'a second release changes nothing')
  await assert.rejects(hs.worker_lifecycle.ensure_worker({ task_id: ACC_TASK }, acc()), (e) => /WINDOW_NOT_HELD/.test(String(e?.code ?? e?.message))); assert.equal(h.lifecycle.acceptanceWrites(), 1, 'a write that is refused (no window) is not counted')
  // the VM an acceptance call booted is served to a controller operation and to a second acceptance window alike: nothing changed hands, nothing is kept about who asked
  assert.ok((await hs.worker_lifecycle.worker_liveness({}, ctrl())).body.record, 'a controller operation is served'); assert.deepEqual([h.lifecycle.windowOpen(), h.lifecycle.acceptanceWrites()], [false, 1], 'a controller operation opens no window and counts nothing')
  const w2 = h.acceptanceWindow(isAcceptanceTask); try { await hs.worker_lifecycle.worker_liveness({}, acc()) } finally { w2() } assert.equal(h.lifecycle.acceptanceWrites(), 1, 'a window with an acceptance read only: a read is not counted')
  assert.equal((await hs.worker_lifecycle.stop_worker({}, ctrl())).body.verified, true)
  // the opposite orders: an acceptance-shaped task id booked by the controller, a production task id booked through the acceptance surface: both boot, both are stopped the same way
  assert.equal((await hs.worker_lifecycle.ensure_worker({ task_id: ACC_TASK }, ctrl())).body.ok, true); await hs.worker_lifecycle.stop_worker({}, ctrl()); assert.equal(h.lifecycle.acceptanceWrites(), 1, 'a controller write is not an acceptance write')
  const w3 = h.acceptanceWindow(isAcceptanceTask); try { assert.equal((await hs.worker_lifecycle.ensure_worker({ task_id: 't-production' }, acc())).body.ok, true) } finally { w3() } assert.equal(h.lifecycle.acceptanceWrites(), 2)
  // the stop the supervisor asks for itself counts as a controller operation: no acceptance window opens beside it, and one opens again afterwards
  const p = h.lifecycle.stop(); assert.equal(h.acceptanceWindow(isAcceptanceTask), null, 'refused while the stop runs'); assert.equal(h.lifecycle.acceptanceWrites(), 2, 'and nothing is counted'); assert.equal((await p).body.verified, true)
  const w4 = h.acceptanceWindow(isAcceptanceTask); assert.equal(typeof w4, 'function', 'and possible again afterwards'); assert.equal(h.lifecycle.acceptanceWrites(), 2); w4()
})

test('5h A only the acceptance service can put `acceptance` into the context of a handler (no other production file builds one), and the service builds it only for the owner\'s signed grant', () => {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..'); const out = []
  const walk = (d) => { for (const e of readdirSync(d, { withFileTypes: true })) { if (e.name === 'tests' || e.name === 'node_modules' || e.name.startsWith('.')) continue; const p = path.join(d, e.name); if (e.isDirectory()) walk(p); else if (e.name.endsWith('.mjs') && /\bacceptance\s*:\s*(Object\.freeze\(|\{|[A-Za-z_$])/.test(readFileSync(p, 'utf8').replace(/\/\/[^\n]*/g, '')) && /\b(generation|signal)\s*:/.test(readFileSync(p, 'utf8'))) out.push(path.relative(root, p).split(path.sep).join('/')) } }
  walk(root)
  const builders = out.filter((f) => /acceptance\s*:\s*Object\.freeze\(\{\s*grant_id/.test(readFileSync(path.join(root, f), 'utf8')))
  assert.deepEqual(builders, ['transports/acceptance-service.mjs'], `files that build the acceptance context (candidates: ${out.join(', ')})`)
  const accSrc = readFileSync(path.join(root, 'transports/acceptance-service.mjs'), 'utf8'); assert.ok(/ctx\.acceptance|acceptance: Object\.freeze\(\{ grant_id: g\.grant\.grant_id/.test(accSrc))
  const svc = readFileSync(path.join(root, 'transports/account-service.mjs'), 'utf8'); assert.ok(!/acceptance\s*:/.test(svc.replace(/\/\/[^\n]*/g, '')), 'the controller-facing service never sets it')
})
