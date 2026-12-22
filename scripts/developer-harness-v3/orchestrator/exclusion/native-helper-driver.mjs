// Developer Harness V3 (V3 activation, section 4) — the NODE DRIVERS for the two reviewed native helpers (native/dh3-job-helper.cs, native/dh3-exclusion-helper.cs).
// A driver starts a helper ONLY by an owner-pinned absolute path AND its pinned sha256, re-hashed immediately before every spawn (no PATH lookup, no shell, a minimal environment),
// reads its stdout as bounded, strictly parsed JSON lines, and judges every result with the existing pure contracts (evaluateJobResult / evaluateExclusionResult) under THAT pin. The
// running helper also reports the digest of its own image, which must equal the pin (a file swapped between the hash and the spawn is caught there).
// What this module does NOT do (kept explicit):
//   * it holds no pin and supplies none: the pin is owner data from the SIGNED policy (contract.live_authority.native_helpers, chain entry P12r3) — without it every call refuses
//     (NATIVE.HELPER_UNPINNED). Only trusted-exclusion.mjs acquirePolicyExclusionLock (Gamma E-3) turns a driver result into a lock for an os_lock, and only under a policy authority's pin and
//     controller account; a caller-computed digest never does;
//   * `launcher` exists for the hermetic tests only: it may be exactly this Node executable (process.execPath), running a pinned SCRIPT whose bytes the pin still binds.
// Exclusion lifetime: the helper DUPLICATES the share-mode-0 lock-file handle INTO THIS PROCESS, so the exclusion lasts exactly as long as this process and the kernel releases it when this
// process dies. `release()` releases the mutex and the holder record (a CLEAN end); the lock file itself is released only when this process exits. A refused acquisition (after the
// helper already transferred the handle) can therefore leave the lock held by this process until it exits: a controller exits on any refusal (fail closed).
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { lstatSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { DRIVE_PATH, aclProblems, collectAcl, noReparsePoint } from '../../authority/trust-root.mjs'
import { isInstallRequiredPin } from '../live/policy-authority.mjs'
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

// ---- LAUNCH CHECK (review M4): a helper pinned by a REAL policy runs only from the owner-installed location.
// A pin whose sha256 is marked install-required (policy-authority.mjs isInstallRequiredPin: the policy was accepted under the owner-installed root, not a test root) is refused unless, on EVERY call:
//   win32; the path is exactly `<ProgramFiles>\PatelRep\dh3-native\<40-hex>\<one of the three helper file names>`; its real path equals the path (no reparse point on the way); it is a regular file with ONE
//   link (a hard link from a writable place is a second name for the same bytes); and the ACL of the file, the version directory, dh3-native and PatelRep is clean (aclProblems of authority/trust-root.mjs: every
//   owner and every write-capable ACE is Administrators, SYSTEM or TrustedInstaller; a reparse point anywhere is refused). A passed ACL read is cached for ACL_PASS_TTL_MS keyed by path and file identity
//   (dev, ino, size, mtime, ctime), so a replaced file is read again; the digest check below is NEVER cached.
// A pin copied or spread out of nativeHelperPin is still recognized (the mark is by digest, see policy-authority.mjs), so a copy that "lost its mark" is not a way around this check.
// RESIDUALS (stated, not closed): an administrator can still replace the file or change an ACL; a swap between the hash and the spawn by an administrator is not detected before the helper reports its own image
// digest (which the drivers compare to the pin); the .NET Framework runtime the helpers load is not pinned; the install root comes from the ProgramFiles value of this process's environment (a process whose
// environment an attacker controls is already compromised, the same residual authority/trust-root.mjs states); a pin from a TEST-root policy is not marked and keeps the plain checks (tests only).
// The ACL read is collectAcl of authority/trust-root.mjs, whose PowerShell child has a fixed 120 s timeout this module cannot shorten (trust-root.mjs is protected): on a cache miss a stalled PowerShell
// blocks the caller (a launch, synchronously) for up to 120 s before the call refuses with NATIVE.HELPER_INSTALL_ACL_UNREADABLE. That is why a passed result is cached; the stall is a RESIDUAL, not a bypass (it refuses).
// createPinVerifier is exported only so the tests can inject the Windows facts; a static test (v3z-helper-install-check) refuses any other source file that names it, because a verifier built with another installRequired
// predicate would skip the launch check.
export const NATIVE_INSTALL_RELATIVE = Object.freeze(['PatelRep', 'dh3-native'])
export const NATIVE_HELPER_FILES = Object.freeze(['dh3-job-helper.exe', 'dh3-exclusion-helper.exe', 'dh3-pipe-helper.exe'])
export const ACL_PASS_TTL_MS = 5 * 60_000
const ACL_CACHE_MAX = 64
const VERSION_DIR = /^[0-9a-f]{40}$/
const refuseDetail = (code, detail) => Object.freeze({ ok: false, code, detail: String(detail).slice(0, 200) })

/**
 * The directory the owner installs the helpers under (never a parameter of a caller). The ProgramFiles value comes from this process's environment, which an owner-level process can plant. A WRONG value can only
 * cause a REFUSAL here: the pin's path is fixed by the owner-signed policy, and a pin that is not exactly `<this root>\<40-hex>\<helper name>` is refused (NATIVE.HELPER_NOT_INSTALLED) before anything is read; a
 * planted value cannot make any other location acceptable, because the policy, not the environment, names the file. (The elevated installer does not trust this value: it uses HKLM, see infra/native-helpers.mjs.)
 */
export const nativeInstallRoot = (env = process.env) => path.win32.join(env.ProgramFiles ?? 'C:\\Program Files', ...NATIVE_INSTALL_RELATIVE)

/**
 * Pure: the chain [file, version directory, dh3-native, PatelRep] when `file` is exactly `<root>\<40-hex>\<helper file name>` (case-insensitive prefix, lowercase version), else null.
 * `api` / `local` are injectable so the check can be exercised on any host; the defaults are the Windows ones.
 */
export function installChain(file, root, { api = path.win32, local = (p) => DRIVE_PATH.test(p) } = {}) {
  if (typeof file !== 'string' || typeof root !== 'string' || !local(file) || !local(root)) return null
  const prefix = `${root}${api.sep}`
  if (file.length <= prefix.length || file.slice(0, prefix.length).toLowerCase() !== prefix.toLowerCase()) return null
  const parts = file.slice(prefix.length).split(api.sep)
  if (parts.length !== 2 || !VERSION_DIR.test(parts[0]) || !NATIVE_HELPER_FILES.includes(parts[1].toLowerCase())) return null
  const versionDir = api.dirname(file); const base = api.dirname(versionDir)
  return [file, versionDir, base, api.dirname(base)]
}
const defaultHost = () => ({ platform: process.platform, installRoot: nativeInstallRoot(), api: path.win32, local: (p) => DRIVE_PATH.test(p), noReparse: noReparsePoint, collect: collectAcl, now: Date.now })

/**
 * A pin verifier. `installRequired(pin)` says which pins need the launch check; `host()` supplies the environment facts and collectors (injected by tests only).
 * @returns {(pin:object)=>{ok:true, path:string, sha256:string}|{ok:false, code:string, detail?:string}}
 */
export function createPinVerifier({ installRequired = isInstallRequiredPin, host = defaultHost } = {}) {
  const passed = new Map()
  const installFacts = (pin, st, chain, h) => {
    if (h.noReparse(pin.path) !== true) return refuse('NATIVE.HELPER_INSTALL_REPARSE')
    if (st.nlink !== 1) return refuse('NATIVE.HELPER_INSTALL_MULTIPLE_LINKS')
    const key = [pin.path.toLowerCase(), st.dev, st.ino, st.size, st.mtimeMs, st.ctimeMs].join('|'); const t = h.now()
    if (passed.get(key) > t) return null
    const acl = h.collect(chain)
    if (acl === null || typeof acl !== 'object' || !Array.isArray(acl.items)) return refuse('NATIVE.HELPER_INSTALL_ACL_UNREADABLE')
    // the facts must be about exactly these paths, in this order (never ACLs of something else)
    if (acl.items.length !== chain.length || acl.items.some((it, i) => typeof it?.path !== 'string' || it.path.toLowerCase() !== chain[i].toLowerCase())) return refuse('NATIVE.HELPER_INSTALL_ACL_UNREADABLE')
    const problems = aclProblems(acl.items); if (problems.length) return refuseDetail('NATIVE.HELPER_INSTALL_ACL_UNSAFE', problems[0])
    if (passed.size >= ACL_CACHE_MAX) passed.clear()
    passed.set(key, t + ACL_PASS_TTL_MS)
    return null
  }
  return function verifyPinnedHelper(pin) {
    if (!sameKeys(pin, ['path', 'sha256']) || typeof pin.path !== 'string' || typeof pin.sha256 !== 'string' || !HEX64.test(pin.sha256)) return refuse('NATIVE.HELPER_UNPINNED')
    if (!canonicalAbsolute(pin.path)) return refuse('NATIVE.HELPER_PATH_NOT_ABSOLUTE')
    const must = installRequired(pin) === true; let h = null; let chain = null
    if (must) {
      h = host()
      if (h.platform !== 'win32') return refuse('NATIVE.HELPER_INSTALL_PLATFORM')
      chain = installChain(pin.path, h.installRoot, h); if (chain === null) return refuse('NATIVE.HELPER_NOT_INSTALLED')
    }
    let st; try { st = lstatSync(pin.path) } catch { return refuse('NATIVE.HELPER_MISSING') }
    if (st.isSymbolicLink() || !st.isFile()) return refuse('NATIVE.HELPER_NOT_REGULAR_FILE')
    if (must) { const ip = installFacts(pin, st, chain, h); if (ip !== null) return ip }
    let d; try { d = sha256File(pin.path) } catch { return refuse('NATIVE.HELPER_UNREADABLE') }
    return d === pin.sha256 ? Object.freeze({ ok: true, path: pin.path, sha256: pin.sha256 }) : refuse('NATIVE.HELPER_DIGEST_MISMATCH')
  }
}

/**
 * The pin is exactly `{path, sha256}`: an absolute, canonical path to a regular file (not a link) whose CURRENT bytes hash to `sha256`; a pin from a real policy must also pass the launch check above.
 * @returns {{ok:true, path:string, sha256:string}|{ok:false, code:string}}
 */
export const verifyPinnedHelper = createPinVerifier()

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
