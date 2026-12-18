// V3 activation (section 4) — the Node drivers of the two native helpers, HERMETIC and platform-independent: every helper here is a STUB script written by the test at runtime and run
// through this Node executable (the driver's test-only launcher), so the pin still binds the exact bytes that run. The real Windows helpers are measured by native/acceptance-windows.mjs
// (local, not registered: CI is Linux). Nothing here pins a real helper, mints an os_lock or touches a kernel object.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { MAX_HELPER_LINE_BYTES, acquireNativeExclusion, sha256File, startNativeJob, verifyPinnedHelper } from '../orchestrator/exclusion/native-helper-driver.mjs'
import { NATIVE_JOB_CONTRACT, evaluateJobResult, jobIdForExecution, nativeJobHelper } from '../orchestrator/exclusion/native-job-contract.mjs'
import { NATIVE_EXCLUSION_CONTRACT } from '../orchestrator/exclusion/native-exclusion-contract.mjs'
import { acquireOsExclusion } from '../orchestrator/exclusion/trusted-exclusion.mjs'

const DIR = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'v3c-native-')))
process.on('exit', () => { try { rmSync(DIR, { recursive: true, force: true }) } catch { /* best effort */ } })
const L = process.execPath
let n = 0
/** a stub helper (CommonJS) whose behaviour is fixed IN ITS BYTES, so each scenario has its own digest */
function stub(kind, scenario = {}) {
  const src = `'use strict'
const S = ${JSON.stringify(scenario)}; const KIND = ${JSON.stringify(kind)}
const self = require('crypto').createHash('sha256').update(require('fs').readFileSync(process.argv[1])).digest('hex')
const a = process.argv.slice(2); const out = (o) => process.stdout.write((typeof o === 'string' ? o : JSON.stringify(o)) + '\\n')
const lines = (f) => { let b = ''; process.stdin.setEncoding('utf8'); process.stdin.on('data', (d) => { b += d; let i; while ((i = b.indexOf('\\n')) >= 0) { f(b.slice(0, i)); b = b.slice(i + 1) } }); process.stdin.on('end', () => process.exit(3)) }
if (S.silent) process.exit(0)
if (S.hang) setInterval(() => {}, 1000)
else if (KIND === 'job') {
  const jobId = a[a.indexOf('--job-id') + 1]
  if (S.startRaw !== undefined) out(S.startRaw); else out(Object.assign({ event: 'started', job_id: jobId, root_pid: 4242, helper_sha256: self }, S.start || {}))
  lines((l) => {
    const op = l.split(' ')[0]
    if (S.resultRaw !== undefined) out(S.resultRaw)
    else out(Object.assign({ schema: ${JSON.stringify(NATIVE_JOB_CONTRACT.schema)}, version: 1, helper_sha256: self, job_id: jobId, root_pid: 4242, limits: ['KILL_ON_JOB_CLOSE', 'DIE_ON_UNHANDLED_EXCEPTION', 'BREAKAWAY_DENIED'],
      terminated_at: Date.now(), active_processes_after: 0, total_processes_seen: 3, wait_completed: true }, S.result || {}))
    if (op === 'terminate_job' || !S.keepAfterWait) process.exit(0)
  })
} else if (a[0] === 'describe') {
  out(Object.assign({ pid: Number(a[2]), creation_time: 1234, sid: 'S-1-5-21-1-2-3-1001' }, S.describe || {})); process.exit(0)
} else {
  if (S.acquireRaw !== undefined) { out(S.acquireRaw); process.exit(2) }
  out(Object.assign({ schema: ${JSON.stringify(NATIVE_EXCLUSION_CONTRACT.schema)}, version: 1, helper_sha256: self, lock_path: a[2], share_mode: 0, delete_on_close: true, mutex_name: ${JSON.stringify(NATIVE_EXCLUSION_CONTRACT.mutex_name)},
    mutex_state: 'acquired', holder: { pid: Number(a[4]), creation_time: 1234, sid: 'S-1-5-21-1-2-3-1001' }, predecessor: null, acquired_at: Date.now() }, S.acquire || {}))
  if (S.dieAfterAcquire) setTimeout(() => process.exit(9), 50)
  lines((l) => { if (l === 'release') process.exit(0) })
}
`
  const f = path.join(DIR, `stub-${kind}-${++n}.cjs`); writeFileSync(f, src); return { path: f, sha256: sha256File(f) }
}
const job = (pin, o = {}) => startNativeJob({ pin, jobId: 'dh3-exec-e1', command: L, args: ['-e', '0'], launcher: L, startTimeoutMs: 5_000, ...o })
const lockPath = path.join(DIR, 'controller', 'controller.lock')
const excl = (pin, o = {}) => acquireNativeExclusion({ pin, lockPath, launcher: L, timeoutMs: 5_000, ...o })

test('a helper runs only under an exact owner pin: unpinned, malformed, relative, non-canonical, missing, non-file and mismatched pins all refuse before anything starts', () => {
  const good = stub('job')
  for (const p of [null, undefined, {}, { path: good.path }, { sha256: good.sha256 }, { path: good.path, sha256: 'x'.repeat(64) }, { path: good.path, sha256: good.sha256.toUpperCase() }, { ...good, extra: 1 }, [good.path, good.sha256]]) assert.equal(verifyPinnedHelper(p).code, 'NATIVE.HELPER_UNPINNED', JSON.stringify(p))
  assert.equal(verifyPinnedHelper({ path: path.basename(good.path), sha256: good.sha256 }).code, 'NATIVE.HELPER_PATH_NOT_ABSOLUTE')
  assert.equal(verifyPinnedHelper({ path: `${path.dirname(good.path)}${path.sep}.${path.sep}${path.basename(good.path)}`, sha256: good.sha256 }).code, 'NATIVE.HELPER_PATH_NOT_ABSOLUTE', 'a non-canonical path is never resolved for the caller')
  assert.equal(verifyPinnedHelper({ path: path.join(DIR, 'absent.cjs'), sha256: good.sha256 }).code, 'NATIVE.HELPER_MISSING')
  const d = path.join(DIR, 'a-directory'); mkdirSync(d); assert.equal(verifyPinnedHelper({ path: d, sha256: good.sha256 }).code, 'NATIVE.HELPER_NOT_REGULAR_FILE')
  assert.equal(verifyPinnedHelper({ path: good.path, sha256: createHash('sha256').update('other').digest('hex') }).code, 'NATIVE.HELPER_DIGEST_MISMATCH')
  assert.equal(verifyPinnedHelper(good).ok, true)
})

test('job driver: the pinned stub runs, terminate_job proves an EMPTY job bound to THIS job id and root; the launcher can only be this Node executable', async () => {
  const pin = stub('job'); const j = await job(pin); assert.equal(j.ok, true, j.code); assert.equal(j.rootPid, 4242)
  const t = await j.terminate({ timeoutMs: 2_000 }); assert.equal(t.verified, true, t.code); assert.equal(t.proof.job_id, 'dh3-exec-e1')
  assert.equal((await j.terminate()).code, 'NATIVE.JOB_ALREADY_FINISHED', 'one proof per job')
  assert.equal((await job(pin, { launcher: path.join(DIR, 'node') })).code, 'NATIVE.LAUNCHER_REFUSED')
  assert.equal((await job(pin, { jobId: 'job-1' })).code, 'NATIVE.BAD_JOB_ID'); assert.equal((await job(pin, { command: 'node' })).code, 'NATIVE.COMMAND_NOT_ABSOLUTE')
  assert.equal((await job(pin, { args: ['a\0b'] })).code, 'NATIVE.BAD_ARGUMENTS'); assert.equal((await job(pin, { stdoutFile: 'out.txt' })).code, 'NATIVE.PATH_NOT_ABSOLUTE')
  const w = stub('job', { keepAfterWait: true, result: { active_processes_after: 1, wait_completed: false } }); const j2 = await job(w)
  const r = await j2.waitEmpty({ timeoutMs: 2_000 }); assert.equal(r.code, 'PROCESS.JOB_NOT_EMPTY'); assert.equal(j2.alive(), true, 'a job that is not empty keeps its helper (the caller then terminates)'); j2.closeWithoutProof()
  assert.equal((await j2.terminate({ timeoutMs: 1_000 })).verified, false, 'closing without proof proves nothing')
})

test('job driver refusals: wrong job id, start mismatch, non-empty job, missing limits, foreign helper identity, stale proof, malformed / oversized / absent output, helper errors and a hang', async () => {
  const term = async (sc) => { const j = await job(stub('job', sc)); if (!j.ok) return j.code; return (await j.terminate({ timeoutMs: 2_000 })).code }
  assert.equal(await term({ result: { job_id: 'dh3-exec-other' } }), 'PROCESS.JOB_WRONG_ID')
  assert.equal(await term({ start: { job_id: 'dh3-exec-other' } }), 'NATIVE.JOB_START_MISMATCH')
  assert.equal(await term({ start: { root_pid: 0 } }), 'NATIVE.JOB_START_MISMATCH')
  assert.equal(await term({ result: { root_pid: 777 } }), 'PROCESS.JOB_WRONG_ROOT')
  assert.equal(await term({ result: { active_processes_after: 2 } }), 'PROCESS.JOB_NOT_EMPTY')
  assert.equal(await term({ result: { wait_completed: false } }), 'PROCESS.JOB_NOT_EMPTY')
  assert.equal(await term({ result: { limits: ['KILL_ON_JOB_CLOSE', 'DIE_ON_UNHANDLED_EXCEPTION'] } }), 'PROCESS.JOB_LIMITS_MISSING')
  assert.equal(await term({ start: { helper_sha256: 'f'.repeat(64) } }), 'PROCESS.NATIVE_HELPER_NOT_PINNED_IDENTITY', 'the running image must report the pinned digest')
  assert.equal(await term({ result: { helper_sha256: 'f'.repeat(64) } }), 'PROCESS.NATIVE_HELPER_NOT_PINNED_IDENTITY')
  assert.equal(await term({ result: { terminated_at: 1 } }), 'PROCESS.JOB_PROOF_STALE', 'a proof older than the job start is not this job\'s proof')
  assert.equal(await term({ result: { extra: 1 } }), 'PROCESS.JOB_RESULT_MALFORMED')
  assert.equal(await term({ startRaw: 'not json' }), 'NATIVE.HELPER_OUTPUT_MALFORMED')
  assert.equal(await term({ startRaw: '[1,2]' }), 'NATIVE.HELPER_OUTPUT_MALFORMED')
  assert.equal(await term({ startRaw: JSON.stringify({ event: 'started', pad: 'x'.repeat(MAX_HELPER_LINE_BYTES) }) }), 'NATIVE.HELPER_OUTPUT_OVERSIZED')
  assert.equal(await term({ resultRaw: 'x'.repeat(MAX_HELPER_LINE_BYTES + 10) }), 'NATIVE.HELPER_OUTPUT_OVERSIZED')
  assert.equal(await term({ silent: true }), 'NATIVE.HELPER_EXITED')
  assert.equal(await term({ startRaw: JSON.stringify({ error: 'PROCESS.SPAWN_FAILED:2' }) }), 'PROCESS.SPAWN_FAILED:2', 'a helper code of the right shape is passed on')
  assert.equal(await term({ startRaw: JSON.stringify({ error: 'token ghp_secret leaked' }) }), 'NATIVE.HELPER_ERROR', 'free text never is')
  assert.equal((await job(stub('job', { hang: true }), { startTimeoutMs: 300 })).code, 'NATIVE.HELPER_TIMEOUT')
  const pin = stub('job'); writeFileSync(pin.path, '// changed after pinning\n', { flag: 'a' }); assert.equal((await job(pin)).code, 'NATIVE.HELPER_DIGEST_MISMATCH', 'the file is re-hashed before every spawn')
})

test('evaluateJobResult: the optional job-id / freshness binding (INT-04) leaves the original behaviour unchanged when unused', () => {
  const pin = 'a'.repeat(64); const good = { schema: NATIVE_JOB_CONTRACT.schema, version: 1, helper_sha256: pin, job_id: 'job-1', root_pid: 4242, limits: [...NATIVE_JOB_CONTRACT.required_limits], terminated_at: 1000, active_processes_after: 0, total_processes_seen: 3, wait_completed: true }
  assert.equal(evaluateJobResult(good, { pinnedHelperSha256: pin, rootPid: 4242 }).ok, true, 'unbound: as before (any job id)')
  const bound = { ...good, job_id: 'dh3-exec-7' }
  assert.equal(evaluateJobResult(bound, { pinnedHelperSha256: pin, expectedJobId: 'dh3-exec-7' }).ok, true)
  assert.equal(evaluateJobResult(bound, { pinnedHelperSha256: pin, expectedJobId: 'dh3-exec-8' }).code, 'PROCESS.JOB_WRONG_ID')
  for (const bad of [null, '', 'job-1', 7]) assert.equal(evaluateJobResult(good, { pinnedHelperSha256: pin, expectedJobId: bad }).code, 'PROCESS.JOB_WRONG_ID', `an unusable expectation refuses: ${bad}`)
  assert.equal(evaluateJobResult(good, { pinnedHelperSha256: pin, notBefore: 1000 }).ok, true); assert.equal(evaluateJobResult(good, { pinnedHelperSha256: pin, notBefore: 1001 }).code, 'PROCESS.JOB_PROOF_STALE')
  assert.equal(evaluateJobResult({ ...good, terminated_at: '1000' }, { pinnedHelperSha256: pin, notBefore: 1 }).code, 'PROCESS.JOB_PROOF_STALE')
  assert.equal(jobIdForExecution('exec-12'), 'dh3-exec-exec-12'); for (const bad of [null, undefined, '', 'a b', 'x/y', 'é']) assert.equal(jobIdForExecution(bad), null, String(bad))
  assert.deepEqual(nativeJobHelper(), { ok: false, code: 'PROCESS.NATIVE_HELPER_NOT_INSTALLED' }, 'still not installed: the repository holds no helper pin')
})

test('exclusion driver: the pinned stub acquires for THIS process; abandoned => restart reconciliation; held() ends with release or the helper', async () => {
  const pin = stub('exclusion'); const x = await excl(pin); assert.equal(x.ok, true, x.code); assert.equal(x.restartReconciliationRequired, false); assert.equal(x.held(), true)
  await x.release(); assert.equal(x.held(), false)
  const a = await excl(stub('exclusion', { acquire: { mutex_state: 'abandoned' } })); assert.equal(a.ok, true); assert.equal(a.restartReconciliationRequired, true); await a.release()
  const p = await excl(stub('exclusion', { acquire: { predecessor: { pid: 9, creation_time: 5, gone: true, proof: 'process_absent' } } })); assert.equal(p.restartReconciliationRequired, true, 'a recorded predecessor proven gone still forces reconciliation'); await p.release()
  const d = await excl(stub('exclusion', { dieAfterAcquire: true })); assert.equal(d.ok, true); await new Promise((r) => setTimeout(r, 400)); assert.equal(d.held(), false, 'a dead helper is LOST exclusion')
  assert.equal((await excl(pin, { lockPath: 'controller.lock' })).code, 'EXCLUSION.LOCK_PATH_NOT_ABSOLUTE')
  assert.equal((await excl({ path: pin.path, sha256: '0'.repeat(64) })).code, 'NATIVE.HELPER_DIGEST_MISMATCH')
  assert.equal((await acquireNativeExclusion({ pin: null, lockPath })).code, 'NATIVE.HELPER_UNPINNED')
  assert.deepEqual(acquireOsExclusion(), { ok: false, code: 'EXCLUSION.OS_LOCK_NOT_HELD' }, 'no os_lock is minted from a bare driver result: only a policy lock armed with the policy generation authority (Gamma E-3) mints one')
})

test('exclusion driver refusals: another holder, foreign holder, describe mismatch, wrong lock path, predecessor not proven gone, stale or malformed results', async () => {
  const code = async (sc, o) => { const x = await excl(stub('exclusion', sc), o); if (x.ok) await x.release(); return x.code }
  assert.equal(await code({ acquireRaw: JSON.stringify({ error: 'EXCLUSION.HELD_BY_ANOTHER' }) }), 'EXCLUSION.HELD_BY_ANOTHER')
  assert.equal(await code({ acquire: { holder: { pid: 1, creation_time: 1234, sid: 'S-1-5-21-1-2-3-1001' } } }), 'EXCLUSION.HOLDER_NOT_THIS_PROCESS')
  assert.equal(await code({ acquire: { holder: { pid: process.pid, creation_time: 1234, sid: 'S-1-5-21-9-9-9-1001' } } }), 'EXCLUSION.HOLDER_NOT_THIS_PROCESS', 'another account is not this process')
  assert.equal(await code({ describe: { pid: 1 } }), 'NATIVE.DESCRIBE_MISMATCH'); assert.equal(await code({ describe: { sid: 'admin' } }), 'NATIVE.DESCRIBE_MISMATCH')
  assert.equal(await code({ acquire: { lock_path: path.join(DIR, 'other.lock') } }), 'EXCLUSION.WRONG_LOCK_PATH')
  assert.equal(await code({ acquire: { share_mode: 1 } }), 'EXCLUSION.LOCK_NOT_EXCLUSIVE'); assert.equal(await code({ acquire: { mutex_name: 'Local\\x' } }), 'EXCLUSION.WRONG_MUTEX')
  assert.equal(await code({ acquire: { mutex_state: 'timeout' } }), 'EXCLUSION.MUTEX_NOT_OWNED')
  assert.equal(await code({ acquire: { predecessor: { pid: 9, creation_time: 5, gone: false, proof: 'alive' } } }), 'EXCLUSION.PREDECESSOR_NOT_PROVEN_GONE')
  assert.equal(await code({ acquire: { acquired_at: 1 } }), 'EXCLUSION.RESULT_STALE')
  assert.equal(await code({ acquire: { helper_sha256: 'e'.repeat(64) } }), 'EXCLUSION.NATIVE_HELPER_NOT_PINNED_IDENTITY')
  assert.equal(await code({ acquireRaw: '{"schema":' }), 'NATIVE.HELPER_OUTPUT_MALFORMED')
})
