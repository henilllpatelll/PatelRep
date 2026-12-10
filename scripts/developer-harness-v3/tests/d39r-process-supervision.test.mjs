// D3.9-R A6 (review SEC-06, TRU-6, TRU-7) — supervised spawn and staged termination. A spawn failure is a recorded state (never an unhandled `error` that crashes the controller); root exit is never whole-tree
// termination; tree termination needs the native Job Object helper, whose CONTRACT is evaluated here with synthetic results only (no helper is installed, no pin exists, so nothing is ever accepted today).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { ProcessSupervisor, verifyTerminationProof, verifyTreeTerminationProof } from '../orchestrator/exclusion/process-supervisor.mjs'
import { NATIVE_JOB_CONTRACT, evaluateJobResult, nativeJobHelper } from '../orchestrator/exclusion/native-job-contract.mjs'

const SUP = pathToFileURL(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'orchestrator', 'exclusion', 'process-supervisor.mjs')).href
const ENV = { SystemRoot: process.env.SystemRoot ?? '', PATH: process.env.PATH ?? '' }

test('A6 SEC-06 reproduction (fixed): spawning a MISSING executable returns PROCESS.SPAWN_FAILED and the process SURVIVES (it used to crash with an unhandled `error` event); the attempt is a recorded state', () => {
  const code = `const { ProcessSupervisor } = await import(${JSON.stringify(SUP)}); const s = new ProcessSupervisor(); const r = s.spawn({ command: ${JSON.stringify(path.join(process.cwd(), 'definitely-not-here', 'nope.exe'))}, id: 'probe1' });
    setTimeout(() => { console.log(JSON.stringify({ r, d: s.describe('probe1') })); console.log('SURVIVED') }, 400)`
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', code], { encoding: 'utf8', env: ENV, timeout: 30_000 })
  assert.equal(r.status, 0, r.stderr); assert.match(r.stdout, /SURVIVED/); const j = JSON.parse(r.stdout.split('\n')[0])
  assert.equal(j.r.ok, false); assert.equal(j.r.code, 'PROCESS.SPAWN_FAILED'); assert.equal(j.d.state, 'spawn_failed'); assert.equal(j.d.spawn_error, 'ENOENT'); assert.equal(j.d.root_exited, false)
})

test('A6: a synchronous spawn exception and a never-started child are recorded states; terminate() of a never-started child is NEVER_STARTED (nothing to release on that basis); ids stay unique', async () => {
  const s = new ProcessSupervisor()
  assert.deepEqual(s.spawn({ command: 42, id: 'bad1' }).code, 'PROCESS.SPAWN_FAILED'); assert.equal(s.describe('bad1').state, 'spawn_failed'); assert.equal(s.describe('bad1').spawn_error, 'ERR_INVALID_ARG_TYPE')
  assert.equal((await s.terminate('bad1')).code, 'PROCESS.NEVER_STARTED'); assert.equal(s.spawn({ command: process.execPath, id: 'bad1' }).code, 'PROCESS.BAD_OR_DUPLICATE_ID', 'a failed attempt still owns its id'); assert.equal(s.alive('bad1'), false)
})

test('A6 TRU-7: the lifecycle is explicit — spawned -> running -> cancellation requested -> ROOT exited; a root-exit proof is scoped to the root (descendants unverified, no native container) and is NEVER a tree-termination proof', async (tc) => {
  const s = new ProcessSupervisor(); tc.after(() => s.killAllNow()); const r = s.spawn({ command: process.execPath, args: ['-e', 'setInterval(()=>{},1000)'], id: 'w1', env: ENV }); assert.equal(r.ok, true)
  assert.equal(s.describe('w1').state, 'running'); assert.equal(s.describe('w1').descendants, 'unverified'); assert.equal(s.describe('w1').native_container, 'unavailable')
  const noop = await s.terminate('w1', { waitMs: 200, kill: async () => {} }); assert.equal(noop.code, 'PROCESS.TERMINATION_UNPROVEN'); assert.equal(s.describe('w1').state, 'cancellation_requested'); assert.equal(s.describe('w1').cancellation_requested, true)
  const t = await s.terminate('w1'); assert.equal(t.ok, true); assert.equal(s.describe('w1').state, 'root_exited'); assert.equal(verifyTerminationProof(t.proof), true)
  assert.deepEqual([t.proof.scope, t.proof.descendants, t.proof.native_container], ['root_process', 'unverified', 'unavailable']); assert.equal(verifyTreeTerminationProof(t.proof), false, 'a root exit is not whole-tree termination')
  assert.equal(verifyTreeTerminationProof({ ...t.proof, scope: 'native_container', descendants: 'terminated_verified' }), false, 'a relabelled copy is not minted')
})

test('A6: the native Job Object helper contract — not installed; a result is accepted ONLY for the pinned helper identity with every required limit and an EMPTY container; without a pin (today) nothing is ever accepted', () => {
  assert.deepEqual(nativeJobHelper(), { ok: false, code: 'PROCESS.NATIVE_HELPER_NOT_INSTALLED' })
  const pin = 'a'.repeat(64); const good = { schema: NATIVE_JOB_CONTRACT.schema, version: 1, helper_sha256: pin, job_id: 'job-1', root_pid: 4242, limits: [...NATIVE_JOB_CONTRACT.required_limits], terminated_at: 1, active_processes_after: 0, total_processes_seen: 3, wait_completed: true }
  assert.deepEqual(evaluateJobResult(good, { pinnedHelperSha256: pin, rootPid: 4242 }), { ok: true, scope: 'native_container', descendants: 'terminated_verified' }, 'the RULE, with a synthetic pin and result')
  assert.equal(evaluateJobResult(good).code, 'PROCESS.NATIVE_HELPER_UNPINNED', 'no owner pin exists today'); assert.equal(evaluateJobResult(good, { pinnedHelperSha256: 'b'.repeat(64) }).code, 'PROCESS.NATIVE_HELPER_NOT_PINNED_IDENTITY')
  const bad = (o, c) => assert.equal(evaluateJobResult({ ...good, ...o }, { pinnedHelperSha256: pin, rootPid: 4242 }).code, c, JSON.stringify(o))
  bad({ active_processes_after: 1 }, 'PROCESS.JOB_NOT_EMPTY'); bad({ wait_completed: false }, 'PROCESS.JOB_NOT_EMPTY'); bad({ limits: ['KILL_ON_JOB_CLOSE'] }, 'PROCESS.JOB_LIMITS_MISSING'); bad({ root_pid: 1 }, 'PROCESS.JOB_WRONG_ROOT'); bad({ schema: 'x' }, 'PROCESS.JOB_RESULT_MALFORMED'); bad({ extra: 1 }, 'PROCESS.JOB_RESULT_MALFORMED')
  for (const x of [null, 7, [], 'ok']) assert.equal(evaluateJobResult(x, { pinnedHelperSha256: pin }).code, 'PROCESS.JOB_RESULT_MALFORMED')
})
