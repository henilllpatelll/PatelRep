// Developer Harness V3 (Gamma E-6, AC-6) — the REAL backend of the supervisor handlers: the D3.3 worker VM architecture (runtime/vm-controller.mjs SSH to the guest, runtime/qemu-args.mjs, runtime/launcher.mjs
// guest command forms) with every host process tree inside a native Job Object of the POLICY-pinned job helper (orchestrator/exclusion/native-helper-driver.mjs startNativeJob): the VM in `dh3-worker-vm`, each
// session's SSH channel in `dh3-exec-<execution_id>`, each test unit in its own job. Guest commands are built from argv with POSIX single-quote quoting only (launcher.mjs shellQuote) and run as the guest
// `worker` user with an environment rebuilt from nothing; guest answers are data, bounded, never authority.
// SOURCE-LEVEL ONLY in this repository: it needs the owner-provisioned dh3-worker account, the installed and pinned native helper binaries, QEMU and a provisioned golden image (owner C-5 / C-13 ceremony and
// the live acceptance of G-LIVE-ADAPTER / G-LIVE-RECOVERY-ADAPTERS). The hermetic tests exercise the handlers over a disposable fixture backend instead.
import { createHash, randomUUID } from 'node:crypto'
import { closeSync, createReadStream, openSync, readFileSync, readSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { EventEmitter } from 'node:events'
import path from 'node:path'
import { startNativeJob } from '../../orchestrator/exclusion/native-helper-driver.mjs'
import { isPolicyAuthority, nativeHelperPin } from '../../orchestrator/live/policy-authority.mjs'
import { shellQuote } from '../../runtime/launcher.mjs'
import { buildQemuArgs } from '../../runtime/qemu-args.mjs'
import { SSH, assertQemuBinary, createOverlay as createOverlayDisk, freePort, killWorkerProcesses, processFacts, sshArgs, sshExec } from '../../runtime/vm-controller.mjs'

export const GUEST = Object.freeze({ home: '/home/worker', tasks: '/home/worker/tasks', dh3: '/home/worker/.dh3', mirror: '/srv/dh3/mirror.git', git: '/usr/bin/git', path: '/usr/local/bin:/usr/bin:/bin' })
const SENTINEL = /^\{"type":"dh3_exit","code":(\d{1,3})\}$/
const safeName = (s) => createHash('sha256').update(String(s)).digest('hex').slice(0, 32)
const exitLine = `; printf '{"type":"dh3_exit","code":%d}\\n' "$?"`
const taskChild = (p) => typeof p === 'string' && p.startsWith(`${GUEST.tasks}/`) && /^[0-9a-f]{32}$/.test(p.slice(GUEST.tasks.length + 1)) // a worktree path is the tasks root + safeName (32 hex)

/**
 * Gamma S8 (T5) — every guest command runs ENTIRELY in the guest `worker` user's own shell. /home/worker is the worker's 0700 home (infra/cloud-init.mjs): a `cd` into a worktree, the prompt redirect and the
 * prompt removal done by the `ctl` login shell would be refused there. The ctl shell therefore only runs `sudo -n -u worker` with an environment rebuilt from nothing and a FIXED script whose operands are
 * positional arguments (POSIX single-quoted): the worker's shell creates its own directories (the boot sanitizer leaves only the login files), changes directory, redirects and runs argv. No new privilege:
 * ctl already runs exactly `sudo -u worker` (D3.3); nothing runs as root, nothing follows a worker-controlled path as another user.
 */
export function workerCommand(env, script, args) {
  return `sudo -n -u worker -H /usr/bin/env -i ${Object.entries(env).map(([k, v]) => `${k}=${shellQuote(v)}`).join(' ')} /bin/sh -c ${shellQuote(script)} dh3 ${args.map((a) => shellQuote(a)).join(' ')}`.trimEnd()
}
export const WORKER_SCRIPTS = Object.freeze({
  /** $1 tasks root, $2 scratch dir (created 0700 by the worker), $3 working directory, then argv */
  inDir: 'umask 077; mkdir -p -- "$1" "$2" || exit 125; cd -- "$3" || exit 125; shift 3; exec "$@"',
  /** $1 prompt file (the worker's own), then argv: run with the prompt on stdin, remove the prompt, keep the exit status */
  session: 'p=$1; shift; cd /tmp || exit 125; "$@" < "$p"; s=$?; rm -f -- "$p"; exit $s',
  /** $1 working directory, then argv */
  test: 'cd -- "$1" || exit 125; shift; exec "$@"',
  /** $1 byte cap, then argv: binary output as base64, cut at the cap (the cut fails the pipeline) */
  binary: 'set -o pipefail; m=$1; shift; "$@" | head -c "$m" | base64 -w0',
  /**
   * L1 (A1) $1 the path (relative to the working directory): the guest's own judgement of ONE path. Success prints `S|<type>|<size>|<mode>` (never the name). The marker DH3_STAT_ABSENT is printed only when ALL hold:
   * stat ended with exactly 1 (the dynamic loader and a missing program end with 127, sudo and the shell with codes of their own), its error text begins with `stat: cannot stat` (GNU stat: `cannot stat` and `cannot statx`; it
   * prints the name it was called with in front: `/usr/bin/stat: cannot stat 'none': ...`), and it ENDS with the message of ENOENT or ENOTDIR. The text of a failure ends with the system's message, never with the name (a name
   * chosen by the worker stands in the middle), so a name cannot imitate that end. Everything else ends with 1.
   */
  stat: 'o=$(LC_ALL=C /usr/bin/stat -c "S|%F|%s|%a" -- "$1" 2>&1); s=$?; if [ "$s" -eq 0 ]; then printf "%s\\n" "$o"; exit 0; fi; [ "$s" -eq 1 ] || exit 1; '
    + 'case "$o" in "/usr/bin/stat: cannot stat"*|"stat: cannot stat"*) ;; *) exit 1;; esac; '
    + 'case "$o" in *": No such file or directory"|*": Not a directory") printf "DH3_STAT_ABSENT\\n"; exit 0;; esac; exit 1',
})

/** L1 (A5): the answer of `pgrep -c -u worker; true` as a count: only when the call ended with 0 and its output is exactly digits (at most 7); an empty or any other output is no "0 processes" but no answer (null). */
export function processCount(r) {
  const s = typeof r?.out === 'string' ? r.out.trim() : ''
  return r?.code === 0 && /^\d{1,7}$/.test(s) ? { count: Number(s) } : null
}

/**
 * L1 (A1): the host's judgement of the answer of WORKER_SCRIPTS.stat (`r`: { code, out }, as runGuest answers). 'missing' only for exit status 0 and exactly the marker; a type only for exit status 0 and exactly the form
 * `S|<type>|<digits>|<octal digits>`; everything else (a failed ssh, sudo or shell, a timeout or a cut output = code null, any other text) is { type: 'unknown' }.
 */
export function statAnswer(r) {
  if (!r || r.code !== 0 || typeof r.out !== 'string') return { type: 'unknown' }
  if (/^DH3_STAT_ABSENT\n?$/.test(r.out)) return { type: 'missing' }
  const m = /^S\|([a-z ]{1,40})\|(\d{1,16})\|([0-7]{1,6})\n?$/.exec(r.out); if (!m) return { type: 'unknown' }
  const [, t, s, mode] = m
  return { type: t === 'regular file' || t === 'regular empty file' ? 'file' : t === 'directory' ? 'dir' : t === 'symbolic link' ? 'link' : 'other', size: Number(s), executable: (parseInt(mode, 8) & 0o111) !== 0 }
}
const BASE_ENV = Object.freeze({ PATH: GUEST.path, HOME: GUEST.home, LC_ALL: 'C' })
export const guestCommand = ({ cwd, env = {}, argv }) => workerCommand({ ...BASE_ENV, ...env }, WORKER_SCRIPTS.inDir, [GUEST.tasks, `${GUEST.dh3}/scratch`, cwd, ...argv])
export const sessionCommand = ({ env, prompt, argv, timeoutS }) => `${workerCommand(env, WORKER_SCRIPTS.session, [prompt, '/usr/bin/timeout', '--kill-after=15s', `${timeoutS}s`, ...argv])}${exitLine}`
export const testCommand = ({ env, cwd, argv, timeoutS }) => `${workerCommand(env, WORKER_SCRIPTS.test, [cwd, '/usr/bin/timeout', '--kill-after=10s', `${timeoutS}s`, ...argv])}${exitLine}`

/** Gamma S8 (T3): the host-side output of a job is bounded: read incrementally (never re-read whole), at most `maxBytes` (the session stream bound with margin); beyond it the job is ended by the host. */
export const JOB_OUTPUT = Object.freeze({ maxBytes: 16 * 1024 * 1024, readChunk: 1024 * 1024, pollMs: 200, claimCheckMs: 2_000, proofWaitMs: 1_500 })

/** one job handle whose termination / emptiness operations are SERIALIZED (one helper conversation at a time) and whose first proof is kept (a later wait or terminate answers it) */
export function serializedJob(job) {
  let chain = Promise.resolve(); let proof = null
  const run = (fn) => { const p = chain.then(fn, fn); chain = p.catch(() => {}); return p }
  const keep = (r) => { if (r?.verified === true && proof === null) proof = r.proof; return r }
  return Object.freeze({ alive: () => job.alive(), proof: () => proof, closeWithoutProof: () => job.closeWithoutProof?.(),
    waitEmpty: (o) => run(async () => (proof ? { verified: true, proof } : keep(await job.waitEmpty(o)))),
    terminate: (o) => run(async () => (proof ? { verified: true, proof } : keep(await job.terminate(o)))) })
}

/**
 * The stop of the VM's job (vm.stop answers it), for `entry` = { job, record } (null: no VM). A job id other than the job's own touches nothing. The guest's poweroff over ssh is asked only while the helper
 * still lives and only ONCE for each VM record (`poweroffSent`, set before the call; it blocks for up to 30 s and its failure is no answer). Then the job is terminated; a termination that is not verified (or that
 * throws) ends with closeWithoutProof (the helper's input closes, the kernel kills the whole job) as the LAST step and the answer stays `verified: false`: only a proof is a proof, what is left is measured.
 * @returns {Promise<{verified:true, job_result:object}|{verified:false}>}
 */
export async function stopVmJob(entry, jobId, poweroff) {
  if (!entry || entry.job.jobId !== jobId) return { verified: false }
  if (entry.poweroffSent !== true && entry.job.alive()) { entry.poweroffSent = true; try { poweroff() } catch { /* the job termination below is the stop */ } }
  let r = { verified: false }; try { r = await entry.job.terminate({ timeoutMs: 60_000 }) } catch { r = { verified: false } }
  if (r?.verified === true) return { verified: true, job_result: r.proof }
  try { entry.job.closeWithoutProof() } catch { /* already closed */ }
  return { verified: false }
}

/** Is there no process with this pid? true only when the operating system itself says so (ESRCH); success, EPERM, any other error and a pid that is no safe integer above 0 (never signalled: 0 and negative values address groups) are not. */
export function processAbsent(pid, kill = process.kill) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false
  try { kill(pid, 0); return false } catch (e) { return e?.code === 'ESRCH' }
}

/**
 * Is the recorded QEMU process still ours? A pure judgement of the answer of processFacts, asked for the record's QEMU pid AND this process's own pid (the positive control: an answer that does not contain this
 * process proves nothing, because an empty answer can also be a query that failed without an error). `qemu`: true = ours; false = PROVEN not there or not ours (no such pid, in an answer that holds this process AND
 * confirmed by `absent`, a second, independent answer; another image; a readable command line without our -name); null = unknown (no usable answer, a missing pid that `absent` does not confirm, an image name or
 * command line that cannot be read, a start time that is unreadable or more than 10 s away). `absent(pid)` is called only when the pid is not in the answer; only the answer true confirms (no function, a throw or
 * anything else = unknown). `reused`: a process with the recorded pid exists and is not proven to be ours. Nothing may boot beside a process that might be ours, and nothing counts as gone that was not proven gone.
 * @returns {{qemu:boolean|null, qemuImage:string|null, reused:boolean}}
 */
export function qemuIdentity({ facts, record, vmName, selfPid, absent = null }) {
  const unknown = { qemu: null, qemuImage: null, reused: false }
  if (!Array.isArray(facts) || !Number.isSafeInteger(selfPid) || !Number.isSafeInteger(record?.qemu_pid) || record.qemu_pid <= 0) return unknown
  if (!facts.every((p) => p !== null && typeof p === 'object' && !Array.isArray(p))) return unknown // something that is no object: the query proves nothing
  if (!facts.some((p) => p.pid === selfPid)) return unknown
  const q = facts.find((p) => p.pid === record.qemu_pid)
  if (!q) { let gone = false; try { gone = typeof absent === 'function' && absent(record.qemu_pid) === true } catch { gone = false } return gone ? { qemu: false, qemuImage: null, reused: false } : unknown }
  const image = typeof q.name === 'string' && q.name.length > 0 ? q.name : null; const cmd = typeof q.cmdline === 'string' && q.cmdline.length > 0 ? q.cmdline : null
  if ((image !== null && !/^qemu-system-x86_64\.exe$/i.test(image)) || (cmd !== null && !cmd.includes(`-name ${vmName}`))) return { qemu: false, qemuImage: image, reused: true }
  if (image === null || cmd === null) return { qemu: null, qemuImage: image, reused: true }
  const started = Date.parse(record.qemu_start)
  if (!Number.isFinite(q.created_ms) || !Number.isFinite(started) || Math.abs(q.created_ms - started) > 10_000) return { qemu: null, qemuImage: image, reused: true }
  return { qemu: true, qemuImage: image, reused: false }
}

/**
 * A child-like view of a job whose stdout goes to a host file (the helper redirects it). Gamma S8: (T2) the guest's exit line is a CLAIM only — the channel closes when the HOST proves the job empty
 * (wait_job_empty under the pinned helper); a false or early claim is ignored and checked again later, and a helper gone without a proof closes it UNPROVEN; (T3) the file is read incrementally and capped.
 */
export class JobChannel extends EventEmitter {
  constructor(job, file, { maxBytes = JOB_OUTPUT.maxBytes, pollMs = JOB_OUTPUT.pollMs } = {}) {
    super(); this.stdout = new EventEmitter(); this.job = job; this.file = file; this.pos = 0; this.tail = ''; this.done = false; this.code = null; this.claimed = false; this.checking = false; this.lastCheck = Date.now()
    this.max = maxBytes; this.overflow = false; this.reason = null
    this.timer = setInterval(() => this.poll(), pollMs); this.timer.unref?.()
  }
  /** at most one bounded chunk of NEW bytes per call (never the whole file again) */
  readNew() {
    let size = 0; try { size = statSync(this.file).size } catch { size = 0 }
    if (size > this.max) return { overflow: true }
    if (size <= this.pos) return { bytes: 0 }
    const n = Math.min(size - this.pos, JOB_OUTPUT.readChunk); const buf = Buffer.alloc(n); let fd = null; let got = 0
    try { fd = openSync(this.file, 'r'); got = readSync(fd, buf, 0, n, this.pos) } catch { got = 0 } finally { if (fd !== null) try { closeSync(fd) } catch { /* closed */ } }
    if (got <= 0) return { bytes: 0 }
    const chunk = buf.subarray(0, got); this.pos += got
    const lines = (this.tail + chunk.toString('utf8')).split('\n'); this.tail = lines.pop().slice(-4096)
    for (const l of lines) { const m = SENTINEL.exec(l.trim()); if (m) { this.code = Number(m[1]); this.claimed = true } }
    this.stdout.emit('data', chunk); return { bytes: got }
  }
  poll() {
    if (this.done || this.overflow) return
    const r = this.readNew(); if (r.overflow) { this.overflowed(); return }
    if (this.claimed || !this.job.alive() || Date.now() - this.lastCheck > 5 * JOB_OUTPUT.claimCheckMs) this.verifyEnd() // a claim, a gone helper, or periodically: the host decides
  }
  async verifyEnd() {
    if (this.checking || this.done) return
    if (this.job.alive() && this.lastFailed && Date.now() - this.lastFailed < JOB_OUTPUT.claimCheckMs) return // a false claim is re-checked at most every claimCheckMs
    this.checking = true; this.lastCheck = Date.now()
    try {
      const w = await this.job.waitEmpty({ timeoutMs: JOB_OUTPUT.proofWaitMs })
      if (w?.verified === true) { for (let i = 0; i < 64; i += 1) { const r = this.readNew(); if (r.overflow) { this.overflowed(); return } if (!r.bytes) break } this.finish(this.code, null); return } // complete: drain, then close
      if (!this.job.alive()) { this.code = null; this.finish(null, 'JOB_ENDED_UNPROVEN'); return } // the helper is gone with no proof: nothing is claimed (the supervisor keeps the job tracked)
      this.claimed = false; this.lastFailed = Date.now() // a false or early claim (the guest can write its own stdout): keep reading, check a later claim again
    } catch { this.claimed = false; this.lastFailed = Date.now() } finally { this.checking = false }
  }
  overflowed() {
    if (this.overflow) return; this.overflow = true; this.code = null
    this.job.terminate({ timeoutMs: 10_000 }).catch(() => null).finally(() => this.finish(null, 'OUTPUT_LIMIT'))
  }
  finish(code, reason) { if (this.done) return; this.done = true; this.reason = reason; clearInterval(this.timer); try { rmSync(this.file, { force: true }) } catch { /* bounded garbage */ } this.emit('close', code, code === null ? (reason ?? 'JOB_ENDED') : null) }
  kill() { this.job.terminate({ timeoutMs: 10_000 }).catch(() => {}) }
}

/**
 * Wait for the end of a test job: its channel closed, its time ran out, or `signal` fired (a cancel, a deadline, the end of the policy or of the activation record). In the last two cases the job is told to end and the
 * wait is over at once; whether it ended is proven by the caller through the job handle, never here. @returns {Promise<'closed'|'timeout'|'aborted'>}
 */
export function channelEnd(ch, { timeoutMs, signal = null }) {
  return new Promise((resolve) => {
    const over = (how) => { clearTimeout(t); signal?.removeEventListener('abort', stop); resolve(how) }
    const stop = () => { ch.kill(); over('aborted') }
    const t = setTimeout(() => { ch.kill(); over('timeout') }, timeoutMs); ch.once('close', () => over('closed'))
    if (signal?.aborted) stop(); else signal?.addEventListener('abort', stop, { once: true })
  })
}

/**
 * @param {{authority:object, W:object, cfg:{name:string, ram_mb:number, cpus:number, accel:string, ssh_port?:number}, L:{qemu:string, qemuImg:string}, hostDir:string, golden:{path:string, sealedFile:string},
 *          candidateBuilder?:Function, attestationFacts:Function, plan:Function, exec?:Function}} o  `exec(W, cfg, command, { input, timeoutMs })` answers { code, out } as sshExec does (default: sshExec).
 *          L1 (F3): `exec` carries EVERY guest call of the backend, so it is for TESTS ONLY (they answer the guest calls with it, to test the judgement of a failed call over the real backend). Production never names it:
 *          transports/service-entry.mjs calls createVmBackend without it, and a source test (v3r-worker-custody) keeps it that way.
 */
export function createVmBackend({ authority, W, cfg, L, hostDir, golden, candidateBuilder = null, attestationFacts, plan, exec = sshExec }) {
  if (!isPolicyAuthority(authority)) throw Object.assign(new Error('SUPERVISOR.AUTHORITY_NOT_POLICY'), { code: 'SUPERVISOR.AUTHORITY_NOT_POLICY' })
  const jobPin = nativeHelperPin(authority, 'job'); let vm = null // {job, record}
  const ssh = (command, o = {}) => exec(W, cfg, command, o)
  const runGuest = (cwd, env, argv, { input = null, timeoutMs = 120_000 } = {}) => ssh(guestCommand({ cwd, env, argv }), { input, timeoutMs }) // Gamma S8 (T5): cd INSIDE the worker's shell
  async function inJob({ jobId, guestCommand }) {
    const out = path.join(hostDir, 'jobs', `${jobId}-${randomUUID()}.out`); writeFileSync(out, '', { mode: 0o600 })
    const job = await startNativeJob({ pin: jobPin, jobId, command: SSH, args: [...sshArgs(W, cfg, { extra: ['-T'] }), guestCommand], stdoutFile: out })
    return job.ok ? { ok: true, job, out } : { ok: false, code: job.code }
  }
  return Object.freeze({
    paths: Object.freeze({ worktree: (t) => `${GUEST.tasks}/${safeName(t)}`, tasksRoot: () => GUEST.tasks, mirror: () => GUEST.mirror, notes: (x) => `${GUEST.dh3}/notes/${safeName(x)}.md`, scratch: (n) => `${GUEST.dh3}/scratch/${n}` }),
    async git(cwd, args, { env = {}, input = null, timeoutMs = 120_000 } = {}) { const r = runGuest(cwd, env, [GUEST.git, ...args], { input, timeoutMs }); return { code: r.code, stdout: Buffer.from(r.out, 'utf8'), stderr: '' } },
    async stat(root, rel) { return statAnswer(runGuest(root, {}, ['/bin/sh', '-c', WORKER_SCRIPTS.stat, 'sh', rel])) }, // L1 (A1): 'missing' only on the guest's own word that this path does not exist; every failure of the call is 'unknown'
    async read(root, rel, max) { const r = runGuest(root, {}, ['/bin/sh', '-c', 'head -c "$1" -- "$2" | base64 -w0', 'sh', String(max + 1), rel]); return r.code === 0 ? Buffer.from(r.out.trim(), 'base64') : null },
    async readGuest(file, max) { const r = runGuest('/', {}, ['/bin/sh', '-c', 'test -f "$2" || exit 0; head -c "$1" -- "$2" | base64 -w0', 'sh', String(max), file]); return r.code === 0 ? Buffer.from(r.out.trim(), 'base64') : null },
    async remove(file) { runGuest('/', {}, ['/bin/rm', '-f', '--', file]) },
    // Gamma closeout §3 (replacement restore): ONLY a direct child of the guest tasks root (the supervisor's own staging and task directories, never a path a caller names), as the guest worker user
    async removeTree(dir) { if (!taskChild(dir)) throw Object.assign(new Error('SUPERVISOR.PATH_OUTSIDE_TASKS'), { code: 'SUPERVISOR.PATH_OUTSIDE_TASKS' }); runGuest('/', {}, ['/bin/rm', '-rf', '--', dir]) },
    async moveTree(from, to) { if (!taskChild(from) || !taskChild(to)) return false; return runGuest('/', {}, ['/bin/sh', '-c', 'test ! -e "$2" && test ! -L "$2" && /bin/mv -T -- "$1" "$2"', 'sh', from, to]).code === 0 }, // never over an existing path
    // a bundle needs a REF: HEAD (checked to be the candidate) minus the base; a raw sha range would be an empty bundle
    async bundle(repo, { from, to }) { const f = `${GUEST.dh3}/scratch/${safeName(`${repo}${to}`)}.bundle`; if (runGuest(repo, {}, [GUEST.git, 'rev-parse', 'HEAD']).out.trim() !== to) return Buffer.alloc(0); runGuest(repo, {}, [GUEST.git, 'bundle', 'create', '-q', f, 'HEAD', `^${from}`]); const b = await this.readGuest(f, 512 * 1024 * 1024); await this.remove(f); return b ?? Buffer.alloc(0) },
    // Gamma S8 (2 MiB bound, enforced early): the bundle is built in the guest and SIZED there; a bundle over `maxBytes` is removed unread (never a byte of it in this process)
    async bundleBounded(repo, { from, to, maxBytes }) {
      const f = `${GUEST.dh3}/scratch/${safeName(`bounded\n${repo}${to}`)}.bundle`
      if (runGuest(repo, {}, [GUEST.git, 'rev-parse', 'HEAD']).out.trim() !== to) return { ok: false, code: 'HEAD_MOVED' }
      if (runGuest(repo, {}, [GUEST.git, 'bundle', 'create', '-q', f, 'HEAD', `^${from}`]).code !== 0) { await this.remove(f); return { ok: false, code: 'FAILED' } }
      const st = runGuest('/', {}, ['/usr/bin/stat', '-c', '%s', '--', f]); const size = Number(st.out.trim())
      if (st.code !== 0 || !Number.isSafeInteger(size) || size < 0) { await this.remove(f); return { ok: false, code: 'FAILED' } }
      if (size > maxBytes) { await this.remove(f); return { ok: false, code: 'TOO_LARGE', size } }
      const b = await this.readGuest(f, maxBytes); await this.remove(f); return b && b.length === size ? { ok: true, bundle: b } : { ok: false, code: 'FAILED' }
    },
    // Gamma S8 (C3): a git command with BINARY output (object contents), base64 in transit, cut at `maxBytes` (a cut output is `tooLarge`, never a truncated answer)
    async gitBinary(cwd, args, { input = null, maxBytes, timeoutMs = 300_000 } = {}) {
      const r = runGuest(cwd, {}, ['/bin/bash', '-c', WORKER_SCRIPTS.binary, 'dh3', String(maxBytes + 1), GUEST.git, ...args], { input, timeoutMs })
      const out = Buffer.from(String(r.out ?? '').trim(), 'base64'); if (out.length > maxBytes) return { code: null, tooLarge: true }
      return { code: r.code, stdout: out }
    },
    async keepCandidate({ candidate_sha, bundle }) { writeFileSync(path.join(hostDir, 'candidates', `${candidate_sha}.bundle`), bundle, { mode: 0o600 }) },
    async guestProcesses() { return processCount(ssh('pgrep -c -u worker; true', { timeoutMs: 60_000 })) },
    async killGuestProcesses() { return killWorkerProcesses(W, cfg) === true },
    async spawnSession({ jobId, argv, env, stdin, timeoutMs }) {
      const prompt = `${GUEST.dh3}/prompts/${safeName(jobId)}.txt`
      const w = ssh(`sudo -n -u worker -H /bin/sh -c ${shellQuote(`umask 077; mkdir -p ${GUEST.dh3}/prompts && cat > ${prompt}`)}`, { input: stdin, timeoutMs: 60_000 }); if (w.code !== 0) return { ok: false, code: 'SUPERVISOR.PROMPT_DELIVERY_FAILED' }
      // Gamma S8 (T5): the redirect from the prompt and its removal happen in the WORKER's shell (the prompt is in its 0700 home); ctl only prints the exit line, which is a claim (T2)
      const cmd = sessionCommand({ env, prompt, argv, timeoutS: Math.ceil(timeoutMs / 1000) })
      const j = await inJob({ jobId, guestCommand: cmd }); if (!j.ok) return j
      const job = serializedJob(j.job) // Gamma S8 (T2): the channel and the handlers share ONE serialized helper conversation and its first proof
      return { ok: true, job, child: new JobChannel(job, j.out) }
    },
    async runInJob({ jobId, argv, cwd, timeoutMs, env, signal = null }) {
      if (signal?.aborted) return { ok: false, code: 'TESTS.ABORTED' } // nothing was started
      const j = await inJob({ jobId, guestCommand: testCommand({ env, cwd, argv, timeoutS: Math.ceil(timeoutMs / 1000) }) }); if (!j.ok) return j
      const job = serializedJob(j.job); const ch = new JobChannel(job, j.out); let output = ''; ch.stdout.on('data', (d) => { if (output.length < 1024 * 1024) output += String(d) })
      const end = await channelEnd(ch, { timeoutMs: timeoutMs + 20_000, signal })
      const status = ch.code; return { ok: true, job, status, signal: null, aborted: end === 'aborted', timed_out: end === 'timeout' || status === 124 || status === 137 || ch.reason === 'OUTPUT_LIMIT', output }
    },
    vm: Object.freeze({
      async record() { return vm?.record ?? null },
      async liveness(record) {
        if (!vm || record !== vm.record) return { supervisor: false, qemu: false, qemuImage: null, reused: false }
        let f = null; try { f = processFacts([record.qemu_pid, process.pid]) } catch { f = null } // this process's own pid is the positive control (qemuIdentity)
        return { supervisor: vm.job.alive(), ...qemuIdentity({ facts: f, record, vmName: cfg.name, selfPid: process.pid, absent: processAbsent }) }
      },
      async start({ instanceId }) {
        if (vm?.job.alive()) return { ok: false, code: 'WORKER.ALREADY_RUNNING' }
        // the QEMU executable must equal its sha256 pin before it is launched (fail closed: the code carries no file name, so the handler keeps it)
        try { assertQemuBinary(L, 'qemu-system-x86_64.exe') } catch (e) { return { ok: false, code: `WORKER.${/^VM\.(QEMU_BINARY_[A-Z_]+|NO_QEMU_BINARY_PIN)/.exec(String(e?.message))?.[1] ?? 'QEMU_BINARY_UNVERIFIED'}` } }
        const port = cfg.ssh_port ?? await freePort(); cfg.ssh_port = port
        const j = await startNativeJob({ pin: jobPin, jobId: 'dh3-worker-vm', command: L.qemu, args: buildQemuArgs({ name: cfg.name, ramMb: cfg.ram_mb, cpus: cfg.cpus, accel: cfg.accel, taskDisk: W.task, authDisk: W.auth, seedIso: null, sshPort: port }) })
        if (!j.ok) return { ok: false, code: j.code }
        vm = { job: j, record: Object.freeze({ schema: 'patelrep.developer-harness-v3.vm-supervisor', supervisor_pid: process.pid, qemu_pid: j.rootPid, marker: `dh3:${cfg.name}:${instanceId}`, qemu_start: new Date().toISOString(), state: 'running' }) }
        return { ok: true }
      },
      async stop({ jobId }) {
        const r = await stopVmJob(vm, jobId, () => sshExec(W, cfg, 'sudo -n systemctl poweroff --no-block', { timeoutMs: 30_000 }))
        if (r.verified) vm = null // the record stays while the end of the VM is not proven: record() and liveness() keep telling the truth, and ensure_worker boots only after helper and qemu are measured gone
        return r
      },
      async golden() { let sealed = null; try { sealed = JSON.parse(readFileSync(golden.sealedFile, 'utf8')).sha256 } catch { sealed = null } let ro = false; try { ro = (statSync(golden.path).mode & 0o222) === 0 } catch { ro = false } return { path: golden.path, sealed_sha256: sealed, read_only: ro } },
      hashFile: (file) => new Promise((resolve) => { const h = createHash('sha256'); createReadStream(file).on('data', (d) => h.update(d)).on('error', () => resolve(null)).on('end', () => resolve(h.digest('hex'))) }),
      async buildGoldenCandidate() { return candidateBuilder ? candidateBuilder() : { ok: false, inputs_verified: false } }, // the dh3 provision pipeline (owner-run): never writes the sealed golden
      // a fresh task overlay on the VERIFIED golden (D3.3 createOverlay: the backing chain is the reset; the old overlay is discarded)
      async createOverlay({ golden_sha256 }) { if (vm) return { ok: false, code: 'WORKER.ALREADY_RUNNING' }; try { createOverlayDisk(L, W.task, golden.path, cfg.disk_gb ?? 40) } catch { return { ok: false, code: 'WORKER.OVERLAY_FAILED' } } return { ok: true, golden_sha256 } },
    }),
    attestationFacts, plan,
  })
}
