// Developer Harness V3 (V3 activation, section 4) — LOCAL WINDOWS ACCEPTANCE of the two native helpers. NOT a registered CI suite (CI is Linux; this needs the compiled Windows
// binaries). It compiles nothing: the owner (or a reviewer) builds the helpers from native/*.cs, computes their sha256 and passes both here. It starts, measures and stops ONLY
// processes it created itself, and touches only the work directory it is given (plus the session-scoped kernel objects the helpers create).
//   node acceptance-windows.mjs --job-helper <exe> --job-sha <hex> --exclusion-helper <exe> --exclusion-sha <hex> --probe <dh3-acceptance-probe.exe> --work <empty dir> --out <file.json>
// Measured:
//   J1 a job whose root spawns a child that spawns a grandchild (libuv puts them in its own SILENT_BREAKAWAY job, nested in ours) and runs a CREATE_BREAKAWAY_FROM_JOB probe:
//      the probe must be refused, terminate_job must empty the job (active_processes_after 0, wait_completed true) and every pid must be gone afterwards;
//   J2 a root that exits by itself: wait_job_empty proves the empty job; J3 a wrong pin is refused before anything runs;
//   X  exclusion: A acquires; B is refused while A holds; an observer keeps the mutex object alive; A is KILLED; the lock file disappears (delete on close); C acquires with
//      mutex_state `abandoned` and A as a predecessor proven gone (restart reconciliation required); C releases cleanly; D acquires `acquired` with no predecessor.
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { acquireNativeExclusion, startNativeJob } from '../orchestrator/exclusion/native-helper-driver.mjs'

const arg = (name) => { const i = process.argv.indexOf(name); return i > 0 ? process.argv[i + 1] : null }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const alive = (pid) => { try { process.kill(pid, 0); return true } catch (e) { return e.code === 'EPERM' } }
const SELF = fileURLToPath(import.meta.url)

if (arg('--role') === 'holder') {
  // one controller-like process: acquire, report one JSON line, then hold until killed or told `release`
  const r = await acquireNativeExclusion({ pin: { path: arg('--exclusion-helper'), sha256: arg('--exclusion-sha') }, lockPath: arg('--lock') })
  process.stdout.write(`${JSON.stringify(r.ok ? { ok: true, pid: process.pid, restartReconciliationRequired: r.restartReconciliationRequired, result: r.result } : { ok: false, pid: process.pid, code: r.code })}\n`)
  if (!r.ok) process.exit(0)
  const keep = setInterval(() => {}, 1000)
  process.stdin.setEncoding('utf8'); process.stdin.on('data', async (d) => { if (String(d).includes('release')) { await r.release(); process.stdout.write(`${JSON.stringify({ released: true, held: r.held() })}\n`); clearInterval(keep); process.exit(0) } })
} else {
  const jobPin = { path: arg('--job-helper'), sha256: arg('--job-sha') }; const exPin = { path: arg('--exclusion-helper'), sha256: arg('--exclusion-sha') }
  const probe = arg('--probe'); const work = arg('--work'); const outFile = arg('--out')
  if (!jobPin.path || !exPin.path || !probe || !work || !outFile) { console.error('usage: see header'); process.exit(2) }
  mkdirSync(work, { recursive: true }); if (readdirSync(work).length) { console.error('work directory must be empty'); process.exit(2) }
  const out = { measured_at: new Date().toISOString(), node: process.version, job_helper_sha256: jobPin.sha256, exclusion_helper_sha256: exPin.sha256, job: {}, exclusion: {} }
  const started = [] // every process this script starts (killed at the end if still alive)

  // ---- J1: tree termination + breakaway refusal
  const grand = 'const {spawn}=require("child_process");const gg=spawn(process.execPath,["-e","setInterval(()=>{},1000)"],{stdio:"ignore"});console.log(JSON.stringify({gg:gg.pid}));setInterval(()=>{},1000)'
  const root = `const {spawn}=require("child_process");const g=spawn(process.execPath,["-e",${JSON.stringify(grand)}],{stdio:["ignore","inherit","inherit"]});`
    + `const p=spawn(${JSON.stringify(probe)},["breakaway",process.execPath],{stdio:["ignore","inherit","inherit"]});console.log(JSON.stringify({root:process.pid,g:g.pid,probe:p.pid}));setInterval(()=>{},1000)`
  const j1out = path.join(work, 'j1.out')
  const j1 = await startNativeJob({ pin: jobPin, jobId: 'dh3-exec-acceptance-j1', command: process.execPath, args: ['-e', root], stdoutFile: j1out })
  out.job.j1_start = j1.ok ? { ok: true, root_pid: j1.rootPid } : j1
  if (j1.ok) {
    let lines = []; for (let i = 0; i < 100; i++) { lines = existsSync(j1out) ? readFileSync(j1out, 'utf8').split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l) } catch { return { raw: l.slice(0, 120) } } }) : []; if (lines.some((l) => l.gg) && lines.some((l) => l.breakaway)) break; await sleep(100) }
    const bp = lines.find((l) => l.breakaway) ?? null
    const pids = { root: j1.rootPid, g: lines.find((l) => l.g)?.g ?? null, gg: lines.find((l) => l.gg)?.gg ?? null, breakaway_child: bp?.breakaway === 'created' ? bp.pid : null }
    out.job.j1_tree = pids; out.job.j1_breakaway_probe_in_nested_inner_job = bp
    out.job.j1_alive_before = Object.fromEntries(Object.entries(pids).map(([k, p]) => [k, p ? alive(p) : null]))
    const t = await j1.terminate({ timeoutMs: 15_000 }); out.job.j1_terminate = t
    await sleep(300); out.job.j1_alive_after = Object.fromEntries(Object.entries(pids).map(([k, p]) => [k, p ? alive(p) : null]))
    if (pids.breakaway_child && alive(pids.breakaway_child)) { try { process.kill(pids.breakaway_child) } catch { /* gone */ } out.job.j1_breakaway_child_survived_and_was_killed = true }
  }
  // ---- J4: the breakaway probe as the ROOT, directly in our job (no inner job in between)
  const j4out = path.join(work, 'j4.out')
  const j4 = await startNativeJob({ pin: jobPin, jobId: 'dh3-exec-acceptance-j4', command: probe, args: ['breakaway', process.execPath], stdoutFile: j4out })
  if (j4.ok) {
    let l = null; for (let i = 0; i < 100 && !l; i++) { try { l = JSON.parse(readFileSync(j4out, 'utf8').split('\n')[0]) } catch { l = null } if (!l) await sleep(100) }
    out.job.j4_breakaway_probe_directly_in_job = l
    const child = l?.breakaway === 'created' ? l.pid : null
    out.job.j4_terminate = await j4.terminate({ timeoutMs: 15_000 })
    await sleep(300); out.job.j4_breakaway_child_alive_after = child ? alive(child) : null
    if (child && alive(child)) { try { process.kill(child) } catch { /* gone */ } }
  } else out.job.j4_start = j4
  // ---- J2: natural exit, wait_job_empty
  const j2 = await startNativeJob({ pin: jobPin, jobId: 'dh3-exec-acceptance-j2', command: process.execPath, args: ['-e', 'process.exit(0)'] })
  out.job.j2_wait_empty = j2.ok ? await j2.waitEmpty({ timeoutMs: 10_000 }) : j2
  // ---- J3: a wrong pin never runs anything
  out.job.j3_wrong_pin = await startNativeJob({ pin: { ...jobPin, sha256: '0'.repeat(64) }, jobId: 'dh3-exec-acceptance-j3', command: process.execPath, args: ['-e', 'process.exit(0)'] })

  // ---- X: exclusion
  const lockDir = path.join(work, 'controller'); mkdirSync(lockDir); const lock = path.join(lockDir, 'controller.lock')
  const holder = () => { const c = spawn(process.execPath, [SELF, '--role', 'holder', '--exclusion-helper', exPin.path, '--exclusion-sha', exPin.sha256, '--lock', lock], { stdio: ['pipe', 'pipe', 'inherit'], windowsHide: true }); started.push(c); let buf = ''; const lines = []; c.stdout.on('data', (d) => { buf += d; let i; while ((i = buf.indexOf('\n')) >= 0) { lines.push(JSON.parse(buf.slice(0, i))); buf = buf.slice(i + 1) } }); return { c, lines } }
  const firstLine = async (h, n = 1, ms = 15_000) => { for (let t = 0; t < ms / 50; t++) { if (h.lines.length >= n) return h.lines[n - 1]; await sleep(50) } return null }
  const A = holder(); out.exclusion.a = await firstLine(A); out.exclusion.lock_exists_while_held = existsSync(lock)
  const B = holder(); out.exclusion.b_while_a_holds = await firstLine(B)
  const obs = spawn(probe, ['hold-mutex', 'Global\\PatelRep-dh3-controller'], { stdio: ['pipe', 'pipe', 'inherit'], windowsHide: true }); started.push(obs)
  out.exclusion.observer = await new Promise((r) => obs.stdout.once('data', (d) => r(JSON.parse(String(d).trim()))))
  A.c.kill(); await new Promise((r) => A.c.once('exit', r)); out.exclusion.a_killed_pid = A.c.pid
  let gone = false; for (let i = 0; i < 100 && !gone; i++) { gone = !existsSync(lock); if (!gone) await sleep(50) } out.exclusion.lock_deleted_after_kill = gone
  let C = null; for (let i = 0; i < 10; i++) { C = holder(); const l = await firstLine(C); out.exclusion.c = l; if (l?.ok) break; await sleep(300) }
  C.c.stdin.write('release\n'); out.exclusion.c_release = await firstLine(C, 2); await new Promise((r) => (C.c.exitCode !== null ? r() : C.c.once('exit', r)))
  let gone2 = false; for (let i = 0; i < 100 && !gone2; i++) { gone2 = !existsSync(lock); if (!gone2) await sleep(50) } out.exclusion.lock_deleted_after_clean_exit = gone2
  const D = holder(); out.exclusion.d = await firstLine(D); D.c.stdin.write('release\n'); out.exclusion.d_release = await firstLine(D, 2)
  obs.stdin.end(); await new Promise((r) => (obs.exitCode !== null ? r() : obs.once('exit', r))); await new Promise((r) => (D.c.exitCode !== null ? r() : D.c.once('exit', r)))
  // X2: WITHOUT an observer the mutex object dies with its last handle, so an unclean death is NOT visible as `abandoned`; the persisted holder record still proves it
  const E = holder(); out.exclusion.e = await firstLine(E); E.c.kill(); await new Promise((r) => E.c.once('exit', r)); out.exclusion.e_killed_pid = E.c.pid
  let F = null; for (let i = 0; i < 10; i++) { F = holder(); const l = await firstLine(F); out.exclusion.f_without_observer = l; if (l?.ok) break; await sleep(300) }
  F.c.stdin.write('release\n'); out.exclusion.f_release = await firstLine(F, 2)
  // describe answers only for the helper's own parent
  const describeOther = await new Promise((r) => { const c = spawn(exPin.path, ['describe', '--pid', '4'], { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true }); started.push(c); let s = ''; c.stdout.on('data', (d) => { s += d }); c.on('exit', () => r(s.trim())) })
  out.exclusion.describe_other_pid = describeOther

  await sleep(500); for (const c of started) if (c.exitCode === null && c.signalCode === null) c.kill()
  writeFileSync(outFile, `${JSON.stringify(out, null, 2)}\n`)
  console.log(JSON.stringify(out))
}
