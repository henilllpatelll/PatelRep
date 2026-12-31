// Gamma E-6 test support — a DISPOSABLE worker for the supervisor handlers. The "guest" is a temporary directory on this host, git runs on disposable repositories, the session CLI is a scripted Node stub
// (stream-json events chosen by directives in the prompt), and every job proof comes from the REAL native-helper-driver running a STUB job helper whose digest is pinned in a SYNTHETIC signed policy (launcher =
// this Node executable). Nothing here is, or reaches, a real VM, account, provider or helper binary.
import { spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { startNativeJob } from '../../orchestrator/exclusion/native-helper-driver.mjs'
import { NATIVE_JOB_CONTRACT } from '../../orchestrator/exclusion/native-job-contract.mjs'
import { liveAuthorityFromPolicy, nativeHelperPin } from '../../orchestrator/live/policy-authority.mjs'
import { CLAUDE_INSTALL_PATH } from '../../runtime/launcher.mjs'
import { makeSignedPolicy } from './signed-policy.mjs'
import { WorkerCustody } from '../../transports/supervisor/worker-custody.mjs'
import { serializedJob } from '../../transports/supervisor/vm-backend.mjs'

export const GIT_ENV = { GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.invalid', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.invalid', GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0' }
const sha = (b) => createHash('sha256').update(b).digest('hex')
export const MANAGED_TEXT = '{"disableAllHooks":true}'

/** the stub job helper: answers `started`, then one contract result per operation (its own digest as helper_sha256) */
const JOB_HELPER = `'use strict'
const self = require('crypto').createHash('sha256').update(require('fs').readFileSync(process.argv[1])).digest('hex')
const a = process.argv.slice(2); const jobId = a[a.indexOf('--job-id') + 1]; const out = (o) => process.stdout.write(JSON.stringify(o) + '\\n')
out({ event: 'started', job_id: jobId, root_pid: 4242, helper_sha256: self })
let b = ''; process.stdin.setEncoding('utf8'); process.stdin.on('end', () => process.exit(3))
process.stdin.on('data', (d) => { b += d; let i; while ((i = b.indexOf('\\n')) >= 0) { const op = b.slice(0, i).split(' ')[0]; b = b.slice(i + 1)
  out({ schema: ${JSON.stringify(NATIVE_JOB_CONTRACT.schema)}, version: 1, helper_sha256: self, job_id: jobId, root_pid: 4242, limits: ['KILL_ON_JOB_CLOSE', 'DIE_ON_UNHANDLED_EXCEPTION', 'BREAKAWAY_DENIED'], terminated_at: Date.now(), active_processes_after: 0, total_processes_seen: 2, wait_completed: true })
  process.exit(0) } })
`
/** the stub session CLI: prompt directives LIMIT, HANG, BADWORK, MODIFY:<abs file>, INIT:{json} (fields of the init message, on a line of its own); the work document is the prompt's WORK:{json} (default {"done":true}) */
const CLI = `'use strict'
const argv = process.argv.slice(2); const model = argv[argv.indexOf('--model') + 1]; const resume = argv.includes('--resume')
let p = ''; process.stdin.setEncoding('utf8'); process.stdin.on('data', (d) => { p += d }); process.stdin.on('end', () => {
  const sid = resume ? argv[argv.indexOf('--resume') + 1] : require('crypto').randomUUID(); const out = (o) => process.stdout.write(JSON.stringify(o) + '\\n')
  const init = /^INIT:(\\{.*\\})$/m.exec(p)
  out({ type: 'system', subtype: 'init', apiKeySource: 'none', model, permissionMode: 'dontAsk', claude_code_version: '2.1.0', tools: [], mcp_servers: [], plugins: [], session_id: sid, ...(init ? JSON.parse(init[1]) : {}) })
  out({ type: 'assistant', message: { model, usage: { input_tokens: 10, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 5 } } })
  const m = /MODIFY:(.+)$/m.exec(p); if (m) require('fs').writeFileSync(m[1].trim(), 'reviewer wrote this')
  if (/HANG/.test(p)) { setInterval(() => {}, 1000); return }
  const w = /WORK:(\\{.*\\})$/m.exec(p)
  out({ type: 'result', subtype: /LIMIT/.test(p) ? 'error_max_turns' : 'success', is_error: false, num_turns: 3, result: /BADWORK/.test(p) ? 'not json' : (w ? w[1] : '{"done":true}'), modelUsage: {} })
  process.exit(0) })
`

/**
 * @param {{knobs?:object, edit?:(liveAuthority:object)=>void}} [o]  knobs (mutable during a test): reusedPid, goldenTamper, readOnly, unsafeArgv, guestKill, startFails, overlayDiscards; edit: further SYNTHETIC policy
 *   changes after the fixture's own (Gamma E-13: a runtime pin of the test's child process, a pipe-helper stub pin, handle ids)
 * @returns {{dir:string, authority:object, policy:object, backend:object, knobs:object, git:Function, mirror:string, worktree:(t:string)=>string, close:()=>void}}
 */
export function inertWorker({ knobs = {}, edit = null } = {}) {
  const dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'v3i-worker-'))); for (const d of ['tasks', 'scratch', 'notes', 'bin']) mkdirSync(path.join(dir, d))
  const helper = path.join(dir, 'bin', 'job-helper.cjs'); writeFileSync(helper, JOB_HELPER); const helperSha = sha(readFileSync(helper))
  const cli = path.join(dir, 'bin', 'cli.cjs'); writeFileSync(cli, CLI)
  const golden = path.join(dir, 'golden.qcow2'); writeFileSync(golden, 'synthetic golden image'); const goldenSha = sha(readFileSync(golden))
  const facts = { isolation_acceptance_sha256: 'b'.repeat(64), egress_policy_sha256: 'c'.repeat(64), managed_settings_text: MANAGED_TEXT, cli_version: '2.1.0' }
  const signed = makeSignedPolicy({ edit: (la) => { la.native_helpers.job = { path: helper, sha256: helperSha }
    la.worker = { ...la.worker, image_sha256: goldenSha, isolation_acceptance_sha256: facts.isolation_acceptance_sha256, egress_policy_sha256: facts.egress_policy_sha256, managed_settings_sha256: sha(Buffer.from(MANAGED_TEXT)), native_job_helper_sha256: helperSha, cli_version: '2.1.0' }; edit?.(la) } })
  if (!signed.policy) throw new Error(`fixture policy refused: ${signed.problems}`)
  const a = liveAuthorityFromPolicy(signed.policy); if (!a.ok) throw new Error(`fixture authority refused: ${a.problems}`)
  const authority = a.authority; const pin = nativeHelperPin(authority, 'job')
  // Gamma S8 (fixture fidelity): `bootWipes` (default ON) is the real guest's root sanitizer (infra/cloud-init.mjs SANITIZER_PY): EVERY boot empties the worker home — every task worktree, the scratch, notes and
  // prompts — so a worktree never survives a VM stop and start here either; `bundleLimitReads` records the largest commits bundle the supervisor read (the early 2 MiB bound)
  const K = Object.assign({ reusedPid: false, goldenTamper: false, readOnly: true, unsafeArgv: false, guestKill: true, startFails: false, overlayDiscards: false, bootWipes: true, waitEmptyFails: false, terminateFails: false, vmStopUnproven: false }, knobs)
  const custodyFile = path.join(dir, 'custody', 'worker-custody.json'); WorkerCustody.initialize(custodyFile) // the owner's provisioning of the worker account's custody journal
  const reads = { bundleMax: 0 }
  const children = new Set(); const jobs = new Set(); let vm = null; const kept = new Map()
  const job = async (jobId) => { const j = await startNativeJob({ pin, jobId, command: process.execPath, launcher: process.execPath }); if (j.ok) jobs.add(j); return j }
  const childEnv = { SystemRoot: process.env.SystemRoot ?? '', PATH: process.env.PATH ?? '' } // never the test runner's own environment (NODE_TEST_CONTEXT would change a nested runner's output)
  const git = (cwd, args, { env = {}, input = null, maxBytes = 64 * 1024 * 1024 } = {}) => { const r = spawnSync('git', args, { cwd, env: { ...process.env, ...GIT_ENV, ...env }, input: input ?? undefined, maxBuffer: maxBytes, windowsHide: true }); return { code: r.status, stdout: r.stdout ?? Buffer.alloc(0), stderr: '' } }
  const mirror = path.join(dir, 'mirror.git'); const seed = path.join(dir, 'seed')
  mkdirSync(seed); git(seed, ['init', '-q', '-b', 'main']); writeFileSync(path.join(seed, 'README.md'), 'base\n'); git(seed, ['add', '-A']); git(seed, ['commit', '-q', '-m', 'base']); git(dir, ['clone', '-q', '--bare', seed, mirror])
  const track = (c) => { children.add(c); c.once('exit', () => children.delete(c)); return c }
  const worktree = (t) => path.join(dir, 'tasks', sha(t).slice(0, 24))
  const taskChild = (p) => typeof p === 'string' && path.dirname(p) === path.join(dir, 'tasks') && /^[0-9a-f]{24}$/.test(path.basename(p))
  const backend = {
    paths: { worktree, tasksRoot: () => path.join(dir, 'tasks'), mirror: () => mirror, notes: (x) => path.join(dir, 'notes', `${sha(x).slice(0, 16)}.md`), scratch: (n) => path.join(dir, 'scratch', n) },
    git: async (cwd, args, o) => git(cwd, args, o),
    async stat(root, rel) { const f = path.join(root, rel); let st; try { st = lstatSync(f) } catch (e) { return { type: e?.code === 'ENOENT' || e?.code === 'ENOTDIR' ? 'missing' : 'unknown' } } return { type: st.isSymbolicLink() ? 'link' : st.isFile() ? 'file' : st.isDirectory() ? 'dir' : 'other', size: st.size, executable: (st.mode & 0o111) !== 0 && process.platform !== 'win32' } },
    async read(root, rel, max) { const b = readFileSync(path.join(root, rel)); return b.subarray(0, max + 1) },
    async readGuest(file, max) { return existsSync(file) ? readFileSync(file).subarray(0, max) : null },
    async remove(file) { rmSync(file, { force: true }) },
    // Gamma closeout §3: confined to direct children of this fixture's tasks directory (as the real backend is to the guest tasks root)
    async removeTree(d) { if (!taskChild(d)) throw Object.assign(new Error('SUPERVISOR.PATH_OUTSIDE_TASKS'), { code: 'SUPERVISOR.PATH_OUTSIDE_TASKS' }); rmSync(d, { recursive: true, force: true }) },
    async moveTree(from, to) { if (!taskChild(from) || !taskChild(to) || existsSync(to)) return false; renameSync(from, to); return true },
    async bundle(repo, { from, to }) { const f = path.join(dir, 'scratch', `${to}.bundle`); if (git(repo, ['rev-parse', 'HEAD']).stdout.toString().trim() !== to) return Buffer.alloc(0); git(repo, ['bundle', 'create', '-q', f, 'HEAD', `^${from}`]); const b = readFileSync(f); rmSync(f, { force: true }); return b },
    // Gamma S8: the real backend's bounded bundle (sized in the guest, never read beyond the bound) and binary git output (cut at the cap)
    async bundleBounded(repo, { from, to, maxBytes }) {
      const f = path.join(dir, 'scratch', `bounded-${to}.bundle`); if (git(repo, ['rev-parse', 'HEAD']).stdout.toString().trim() !== to) return { ok: false, code: 'HEAD_MOVED' }
      if (git(repo, ['bundle', 'create', '-q', f, 'HEAD', `^${from}`]).code !== 0) { rmSync(f, { force: true }); return { ok: false, code: 'FAILED' } }
      const size = statSync(f).size; if (size > maxBytes) { rmSync(f, { force: true }); return { ok: false, code: 'TOO_LARGE', size } }
      const b = readFileSync(f); rmSync(f, { force: true }); reads.bundleMax = Math.max(reads.bundleMax, b.length); return { ok: true, bundle: b }
    },
    async gitBinary(cwd, args, { input = null, maxBytes } = {}) {
      const r = spawnSync('git', args, { cwd, env: { ...process.env, ...GIT_ENV }, input: input ?? undefined, maxBuffer: maxBytes + 1, windowsHide: true })
      if (r.error?.code === 'ENOBUFS' || (r.stdout && r.stdout.length > maxBytes)) return { code: null, tooLarge: true }
      return { code: r.status, stdout: r.stdout ?? Buffer.alloc(0) }
    },
    async keepCandidate({ candidate_sha, bundle }) { kept.set(candidate_sha, bundle) },
    async guestProcesses() { return { count: [...children].filter((c) => c.exitCode === null && c.signalCode === null).length } },
    async killGuestProcesses() { for (const c of children) { try { c.kill() } catch { /* gone */ } } await new Promise((r) => setTimeout(r, 50)); return K.guestKill },
    async spawnSession({ jobId, argv, env, stdin }) {
      const j = await job(jobId); if (!j.ok) return j
      const c = track(spawn(process.execPath, [cli, ...argv.slice(1)], { env: { ...env, SystemRoot: childEnv.SystemRoot }, stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true })); c.stdin.end(stdin)
      if (argv[0] !== CLAUDE_INSTALL_PATH) { c.kill(); return { ok: false, code: 'FIXTURE.NOT_THE_CLI' } }
      // Gamma S8 (T2 knobs): `waitEmptyFails` / `terminateFails` = the host cannot prove the job's end (the helper keeps the job): the supervisor must keep it tracked
      // Gamma S11 (fixture fidelity, Opus S10 F1 / A-5): the handle is wrapped by the PRODUCTION vm-backend serializedJob, exactly as vm-backend.mjs spawnSession wraps the session job: one helper
      // conversation at a time and the FIRST proof kept and answered to every later waitEmpty / terminate (the raw driver handle answers a second call NATIVE.JOB_ALREADY_FINISHED instead)
      return { ok: true, child: c, job: serializedJob({ alive: j.alive, closeWithoutProof: () => j.closeWithoutProof(), waitEmpty: (o) => (K.waitEmptyFails ? Promise.resolve({ verified: false, code: 'TEST.NO_PROOF' }) : j.waitEmpty(o)), terminate: (o) => { c.kill(); return K.terminateFails ? Promise.resolve({ verified: false, code: 'TEST.NO_PROOF' }) : j.terminate(o) } }) }
    },
    async runInJob({ jobId, argv, cwd, signal: stop = null }) {
      if (stop?.aborted) return { ok: false, code: 'TESTS.ABORTED' } // as the real backend: nothing was started
      const j = await job(jobId); if (!j.ok) return j
      const c = track(spawn(argv[0], argv.slice(1), { cwd, env: childEnv, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })); let output = ''; c.stdout.on('data', (d) => { output += d }); c.stderr.on('data', () => {})
      let aborted = false; const end = () => { aborted = true; c.kill() }; if (stop?.aborted) end(); else stop?.addEventListener('abort', end, { once: true })
      const [status, signal] = await new Promise((r) => c.once('exit', (s, g) => r([s, g]))); stop?.removeEventListener('abort', end)
      return { ok: true, job: serializedJob(j), status, signal, aborted, timed_out: false, output } // Gamma S11: the production wrapper (vm-backend.mjs runInJob)
    },
    vm: {
      async record() { return vm?.record ?? null },
      async liveness(rec) { const up = !!vm && rec === vm.record && vm.job.alive(); return { supervisor: up, qemu: up && !K.reusedPid ? true : !up ? false : false, qemuImage: up ? 'qemu-system-x86_64.exe' : null, reused: up && K.reusedPid } },
      async start({ instanceId }) {
        if (vm?.job.alive()) return { ok: false, code: 'WORKER.ALREADY_RUNNING' } // as the real backend
        if (K.startFails) return { ok: false, code: 'WORKER.START_FAILED' }
        if (K.bootWipes) for (const d of ['tasks', 'scratch', 'notes']) { rmSync(path.join(dir, d), { recursive: true, force: true }); mkdirSync(path.join(dir, d)) } // the sanitizer: nothing of /home/worker survives a boot
        const j = await job('dh3-worker-vm'); if (!j.ok) return j; vm = { job: j, record: { schema: 'patelrep.developer-harness-v3.vm-supervisor', supervisor_pid: process.pid, qemu_pid: 4242, marker: `dh3:test:${instanceId}`, state: 'running' } }; return { ok: true }
      },
      /** the VM dies under the supervisor (host interruption / QEMU crash): no stop, no proof; the disk keeps what it held until the next boot */
      crash() { if (vm) { vm.job.closeWithoutProof(); vm = null } }, // the SUPERVISOR PROCESS dies with its VM and starts again: the new process has no record (tests that restart the supervisor)
      /** only the VM dies, the supervisor process lives on: as the real backend, the record stays (helper and qemu gone) until the next boot replaces it */
      crashVm() { if (vm) vm.job.closeWithoutProof() },
      // `vmStopUnproven` (5h B-1, as the real driver): the helper's answer is terminated through the driver but the PROOF is dropped, the record stays, and the helper's input is closed (closeWithoutProof) — the VM
      // is then gone and measured so, a second terminate answers NATIVE.JOB_ALREADY_FINISHED, and a test that wants "measured running" sets the liveness itself
      async stop({ jobId }) { if (!vm || jobId !== 'dh3-worker-vm') return { verified: false }; const r = await vm.job.terminate({ timeoutMs: 10_000 }); if (K.vmStopUnproven) { vm.job.closeWithoutProof(); return { verified: false } } if (r.verified) vm = null; return r.verified ? { verified: true, job_result: r.proof } : { verified: false } },
      async golden() { return { path: golden, sealed_sha256: K.goldenTamper ? 'f'.repeat(64) : goldenSha, read_only: K.readOnly } },
      async hashFile(f) { return sha(readFileSync(f)) },
      async buildGoldenCandidate() { const c = path.join(dir, 'candidate.qcow2'); writeFileSync(c, 'rebuilt candidate'); return { ok: true, path: c, inputs_verified: true } },
      // `overlayDiscards`: a fresh overlay discards the old one with every guest task worktree in it (the real D3.3 reset), so a replaced worker holds no worktree
      async createOverlay() { if (vm) return { ok: false, code: 'WORKER.ALREADY_RUNNING' }; if (K.overlayDiscards) { rmSync(path.join(dir, 'tasks'), { recursive: true, force: true }); mkdirSync(path.join(dir, 'tasks')) } return { ok: true } },
    },
    async attestationFacts() { return { ...facts } },
    async plan({ model, maxTurns }) {
      const argv = [CLAUDE_INSTALL_PATH, '-p', '--output-format', 'stream-json', '--verbose', '--setting-sources', '', '--strict-mcp-config', '--model', model ?? 'claude-test', '--max-turns', String(maxTurns), '--permission-mode', 'dontAsk']
      return { ok: true, argv: K.unsafeArgv ? [...argv, '--dangerously-skip-permissions'] : argv }
    },
  }
  return { dir, authority, policy: signed.policy, root: signed.root, rootKeyId: signed.trustRoot.key_id, backend, knobs: K, git, mirror, worktree, goldenSha, helper, kept, custodyFile, reads,
    /** the worker account's custody journal as a (re)starting supervisor process loads it */
    custody: () => new WorkerCustody(custodyFile),
    close: () => { for (const c of children) { try { c.kill() } catch { /* gone */ } } for (const j of jobs) j.closeWithoutProof(); try { rmSync(dir, { recursive: true, force: true }) } catch { /* best effort */ } } }
}
