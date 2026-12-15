// Developer Harness V3 (V3 activation, section 4) — the NODE DRIVERS for the two reviewed native helpers (native/dh3-job-helper.cs, native/dh3-exclusion-helper.cs).
// A driver starts a helper ONLY by an owner-pinned absolute path AND its pinned sha256, re-hashed immediately before every spawn (no PATH lookup, no shell, a minimal environment),
// reads its stdout as bounded, strictly parsed JSON lines, and judges every result with the existing pure contracts (evaluateJobResult / evaluateExclusionResult) under THAT pin. The
// running helper also reports the digest of its own image, which must equal the pin (a file swapped between the hash and the spawn is caught there).
// What this module does NOT do (kept explicit):
//   * it holds no pin and supplies none: the pin is owner data from the signed policy (a protected field that does not exist yet) — without it every call refuses
//     (NATIVE.HELPER_UNPINNED), and no caller-computed digest can turn a stub into a trusted helper anywhere else (trusted-exclusion.mjs still mints no os_lock: acquireOsExclusion()
//     stays EXCLUSION.OS_LOCK_NOT_IMPLEMENTED until the owner-pinned policy field and its loader exist);
//   * `launcher` exists for the hermetic tests only: it may be exactly this Node executable (process.execPath), running a pinned SCRIPT whose bytes the pin still binds.
// Exclusion lifetime: the helper DUPLICATES the share-mode-0 lock-file handle INTO THIS PROCESS, so the exclusion lasts exactly as long as this process and the kernel releases it when this
// process dies. `release()` releases the mutex and the holder record (a CLEAN end); the lock file itself is released only when this process exits. A refused acquisition (after the
// helper already transferred the handle) can therefore leave the lock held by this process until it exits: a controller exits on any refusal (fail closed).
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { lstatSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { JOB_ID, evaluateJobResult } from './native-job-contract.mjs'
import { evaluateExclusionResult } from './native-exclusion-contract.mjs'

export const MAX_HELPER_LINE_BYTES = 8192
export const MAX_HELPER_LINES = 16
export const MAX_JOB_TIMEOUT_MS = 120_000
const MAX_ARGS_BYTES = 32 * 1024
const CLOCK_SKEW_MS = 2_000
const HEX64 = /^[0-9a-f]{64}$/
const HELPER_CODE = /^(NATIVE|PROCESS|EXCLUSION)\.[A-Z0-9_]{1,60}(?::[0-9]{1,10})?$/
const SID = /^S-1-[0-9-]{1,180}$/
const plain = (x) => x !== null && typeof x === 'object' && !Array.isArray(x) && Object.getPrototypeOf(x) === Object.prototype
const sameKeys = (o, keys) => plain(o) && Object.keys(o).sort().join() === [...keys].sort().join()
const refuse = (code) => Object.freeze({ ok: false, code })
const canonicalAbsolute = (p) => typeof p === 'string' && p !== '' && !p.includes('\0') && path.isAbsolute(p) && path.resolve(p) === p
/** A helper's own refusal code, passed on only when it has the helper code shape (never free text). */
const helperCode = (line) => (typeof line?.error === 'string' && HELPER_CODE.test(line.error) ? line.error : 'NATIVE.HELPER_ERROR')

export const sha256File = (file) => createHash('sha256').update(readFileSync(file)).digest('hex')

/**
 * The pin is exactly `{path, sha256}`: an absolute, canonical path to a regular file (not a link) whose CURRENT bytes hash to `sha256`.
 * @returns {{ok:true, path:string, sha256:string}|{ok:false, code:string}}
 */
export function verifyPinnedHelper(pin) {
  if (!sameKeys(pin, ['path', 'sha256']) || typeof pin.path !== 'string' || typeof pin.sha256 !== 'string' || !HEX64.test(pin.sha256)) return refuse('NATIVE.HELPER_UNPINNED')
  if (!canonicalAbsolute(pin.path)) return refuse('NATIVE.HELPER_PATH_NOT_ABSOLUTE')
  let st; try { st = lstatSync(pin.path) } catch { return refuse('NATIVE.HELPER_MISSING') }
  if (st.isSymbolicLink() || !st.isFile()) return refuse('NATIVE.HELPER_NOT_REGULAR_FILE')
  let d; try { d = sha256File(pin.path) } catch { return refuse('NATIVE.HELPER_UNREADABLE') }
  return d === pin.sha256 ? Object.freeze({ ok: true, path: pin.path, sha256: pin.sha256 }) : refuse('NATIVE.HELPER_DIGEST_MISMATCH')
}

const launcherProblem = (launcher) => (launcher === null || launcher === undefined || launcher === process.execPath ? null : 'NATIVE.LAUNCHER_REFUSED')
const helperEnv = () => (process.platform === 'win32' ? Object.fromEntries(['SystemRoot', 'windir'].filter((k) => typeof process.env[k] === 'string').map((k) => [k, process.env[k]])) : {})

/** One running helper: bounded, strictly parsed JSON lines on stdout; stderr drained and discarded (never surfaced: it could carry anything). */
class HelperProcess {
  constructor(file, argv) {
    this.lines = []; this.waiters = []; this.buf = Buffer.alloc(0); this.count = 0; this.fault = null; this.exited = false; this.ended = false
    let child
    try { child = spawn(file, argv, { shell: false, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'], env: helperEnv() }) } catch { this.fault = 'NATIVE.HELPER_SPAWN_FAILED'; this.exited = true; return }
    this.child = child
    child.stdout.on('data', (d) => this.feed(d)); child.stdout.on('end', () => { this.ended = true; this.wake() })
    child.stderr.on('data', () => {}); child.stdin.on('error', () => {})
    child.on('error', () => { this.fault ??= 'NATIVE.HELPER_SPAWN_FAILED'; this.exited = true; this.wake() })
    child.on('exit', () => { this.exited = true; this.wake() })
  }
  feed(d) {
    if (this.fault) return
    this.buf = Buffer.concat([this.buf, d]); let i
    while (!this.fault && (i = this.buf.indexOf(0x0a)) >= 0) {
      let line = this.buf.subarray(0, i); this.buf = this.buf.subarray(i + 1)
      if (line.length && line[line.length - 1] === 0x0d) line = line.subarray(0, line.length - 1)
      if (line.length > MAX_HELPER_LINE_BYTES) { this.fail('NATIVE.HELPER_OUTPUT_OVERSIZED'); break }
      if (++this.count > MAX_HELPER_LINES) { this.fail('NATIVE.HELPER_OUTPUT_OVERSIZED'); break }
      let v; try { v = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(line)) } catch { v = undefined }
      if (!plain(v)) { this.fail('NATIVE.HELPER_OUTPUT_MALFORMED'); break }
      this.lines.push(v)
    }
    if (!this.fault && this.buf.length > MAX_HELPER_LINE_BYTES) this.fail('NATIVE.HELPER_OUTPUT_OVERSIZED')
    this.wake()
  }
  fail(code) { this.fault ??= code; this.kill() }
  wake() { const w = this.waiters; this.waiters = []; for (const f of w) f() }
  /** @returns {Promise<{ok:true, value:object}|{ok:false, code:string}>} the next line, in order; a fault, an exit or the deadline refuses */
  next(timeoutMs) {
    return new Promise((resolve) => {
      let timer = null
      const attempt = () => {
        if (this.lines.length) { clearTimeout(timer); return resolve({ ok: true, value: this.lines.shift() }) }
        if (this.fault) { clearTimeout(timer); return resolve(refuse(this.fault)) }
        if (this.exited || this.ended) { clearTimeout(timer); return resolve(refuse('NATIVE.HELPER_EXITED')) }
        this.waiters.push(attempt)
      }
      timer = setTimeout(() => { this.waiters = this.waiters.filter((f) => f !== attempt); this.fail('NATIVE.HELPER_TIMEOUT'); resolve(refuse('NATIVE.HELPER_TIMEOUT')) }, timeoutMs)
      attempt()
    })
  }
  send(text) { if (this.exited || !this.child?.stdin?.writable) return false; try { this.child.stdin.write(`${text}\n`); return true } catch { return false } }
  closeInput() { try { this.child?.stdin?.end() } catch { /* already closed */ } }
  kill() { try { if (!this.exited) this.child?.kill() } catch { /* already gone */ } }
  waitExit(timeoutMs) { return new Promise((resolve) => { if (this.exited) return resolve(true); const t = setTimeout(() => resolve(false), timeoutMs); this.child.once('exit', () => { clearTimeout(t); resolve(true) }) }) }
}
const spawnHelper = (verified, args, launcher) => (launcher ? new HelperProcess(launcher, [verified.path, ...args]) : new HelperProcess(verified.path, args))

/**
 * NATIVE PROCESS TERMINATION: run `command` (absolute) with `args` as the root of a NEW Job Object `jobId` (KILL_ON_JOB_CLOSE, DIE_ON_UNHANDLED_EXCEPTION, no breakaway).
 * @returns {Promise<{ok:false, code:string}|{ok:true, jobId:string, rootPid:number, terminate:(o?:{timeoutMs?:number})=>Promise<object>, waitEmpty:(o?:{timeoutMs?:number})=>Promise<object>,
 *   alive:()=>boolean, closeWithoutProof:()=>void}>}
 * terminate() / waitEmpty() answer `{verified:true, proof}` ONLY for a result that passes evaluateJobResult under the pin, bound to this job id, this root pid and a terminated_at after the start;
 * anything else is `{verified:false, code}` (the caller keeps the lease / exclusion retained). closeWithoutProof() ends the helper's input: the kernel kills the job, but NOTHING is proven.
 */
export async function startNativeJob({ pin, jobId, command, args = [], cwd = null, stdoutFile = null, stderrFile = null, startTimeoutMs = 10_000, launcher = null } = {}) {
  const v = verifyPinnedHelper(pin); if (!v.ok) return v
  const lp = launcherProblem(launcher); if (lp) return refuse(lp)
  if (typeof jobId !== 'string' || !JOB_ID.test(jobId)) return refuse('NATIVE.BAD_JOB_ID')
  if (!canonicalAbsolute(command)) return refuse('NATIVE.COMMAND_NOT_ABSOLUTE')
  if (!Array.isArray(args) || args.some((a) => typeof a !== 'string' || a.includes('\0')) || Buffer.byteLength(JSON.stringify(args)) > MAX_ARGS_BYTES) return refuse('NATIVE.BAD_ARGUMENTS')
  for (const p of [cwd, stdoutFile, stderrFile]) if (p !== null && !canonicalAbsolute(p)) return refuse('NATIVE.PATH_NOT_ABSOLUTE')
  const hargs = ['run', '--job-id', jobId, ...(cwd ? ['--cwd', cwd] : []), ...(stdoutFile ? ['--stdout-file', stdoutFile] : []), ...(stderrFile ? ['--stderr-file', stderrFile] : []), '--', command, ...args]
  const startedAt = Date.now() - CLOCK_SKEW_MS
  const h = spawnHelper(v, hargs, launcher)
  const s = await h.next(startTimeoutMs); if (!s.ok) { h.kill(); return s }
  const ev = s.value
  if (Object.hasOwn(ev, 'error')) { h.kill(); return refuse(helperCode(ev)) }
  if (!sameKeys(ev, ['event', 'job_id', 'root_pid', 'helper_sha256']) || ev.event !== 'started' || ev.job_id !== jobId || !Number.isSafeInteger(ev.root_pid) || ev.root_pid < 1) { h.kill(); return refuse('NATIVE.JOB_START_MISMATCH') }
  if (ev.helper_sha256 !== v.sha256) { h.kill(); return refuse('PROCESS.NATIVE_HELPER_NOT_PINNED_IDENTITY') }
  const rootPid = ev.root_pid; let done = false
  const finish = async (op, timeoutMs) => {
    if (done) return { verified: false, code: 'NATIVE.JOB_ALREADY_FINISHED' }
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > MAX_JOB_TIMEOUT_MS) return { verified: false, code: 'NATIVE.BAD_TIMEOUT' }
    if (!h.send(`${op} ${timeoutMs}`)) return { verified: false, code: 'NATIVE.HELPER_EXITED' }
    const r = await h.next(timeoutMs + 5_000); if (!r.ok) return { verified: false, code: r.code }
    if (Object.hasOwn(r.value, 'error')) { done = true; return { verified: false, code: helperCode(r.value) } }
    const j = evaluateJobResult(r.value, { pinnedHelperSha256: v.sha256, rootPid, expectedJobId: jobId, notBefore: startedAt })
    if (op === 'terminate_job' || j.ok) { done = true; await h.waitExit(5_000) }
    return j.ok ? { verified: true, proof: r.value } : { verified: false, code: j.code, result: r.value }
  }
  return Object.freeze({ ok: true, jobId, rootPid, terminate: ({ timeoutMs = 10_000 } = {}) => finish('terminate_job', timeoutMs), waitEmpty: ({ timeoutMs = 10_000 } = {}) => finish('wait_job_empty', timeoutMs),
    alive: () => !h.exited, closeWithoutProof: () => h.closeInput() })
}

/** The identity (pid, creation time, account SID) of THIS process, measured by the pinned exclusion helper (it answers only for its own parent). */
async function describeSelf(v, launcher, timeoutMs) {
  const d = spawnHelper(v, ['describe', '--pid', String(process.pid)], launcher)
  const r = await d.next(timeoutMs); d.closeInput()
  if (!r.ok) { d.kill(); return r }
  if (Object.hasOwn(r.value, 'error')) { d.kill(); return refuse(helperCode(r.value)) }
  await d.waitExit(timeoutMs)
  const x = r.value
  if (!sameKeys(x, ['pid', 'creation_time', 'sid']) || x.pid !== process.pid || !Number.isSafeInteger(x.creation_time) || x.creation_time < 1 || typeof x.sid !== 'string' || !SID.test(x.sid)) return refuse('NATIVE.DESCRIBE_MISMATCH')
  return Object.freeze({ ok: true, self: Object.freeze({ ...x }) })
}

/**
 * NATIVE CONTROLLER EXCLUSION: acquire the lock file (share mode 0, delete on close; its handle transferred into THIS process) and the named mutex, judged by evaluateExclusionResult
 * under the pin, with THIS process's identity measured by the same pinned helper. @param {{pin:object, lockPath:string, now?:()=>number, launcher?:string|null, timeoutMs?:number, maxAgeMs?:number}} o
 * @returns {Promise<{ok:false, code:string}|{ok:true, result:object, restartReconciliationRequired:boolean, held:()=>boolean, release:()=>Promise<void>}>}
 * `held()` is false once the helper is gone for any reason (it keeps the mutex): a controller treats that as LOST exclusion (no further effect; restart).
 */
export async function acquireNativeExclusion({ pin, lockPath, now = Date.now, launcher = null, timeoutMs = 10_000, maxAgeMs = 60_000 } = {}) {
  const v = verifyPinnedHelper(pin); if (!v.ok) return v
  const lp = launcherProblem(launcher); if (lp) return refuse(lp)
  if (!canonicalAbsolute(lockPath)) return refuse('EXCLUSION.LOCK_PATH_NOT_ABSOLUTE')
  const me = await describeSelf(v, launcher, timeoutMs); if (!me.ok) return me
  const h = spawnHelper(v, ['acquire', '--lock-path', lockPath, '--holder-pid', String(process.pid)], launcher)
  const r = await h.next(timeoutMs); if (!r.ok) { h.kill(); return r }
  if (Object.hasOwn(r.value, 'error')) { h.kill(); return refuse(helperCode(r.value)) }
  const e = evaluateExclusionResult(r.value, { pinnedHelperSha256: v.sha256, expectedLockPath: lockPath, self: me.self, now: now(), maxAgeMs })
  if (!e.ok) { h.kill(); return e }
  let released = false
  return Object.freeze({ ok: true, result: r.value, restartReconciliationRequired: e.restartReconciliationRequired, held: () => !released && !h.exited && !h.fault,
    release: async () => { if (released) return; released = true; h.send('release'); h.closeInput(); await h.waitExit(timeoutMs) } })
}
