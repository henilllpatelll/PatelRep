// Developer Harness V3 (Gamma E-6, AC-6) — the WORKER and REVIEW SUPERVISOR handlers: every operation of the five supervisor ports (transports/port-table.mjs SUPERVISOR_HANDLER_PLAN, 30 operations), served in
// the dh3-worker account behind servePipeAccountService (authenticated controller peer, role/port/operation allowlist, 64 KB arguments, deadline, cancellation, and the account's OWN durable broker generation fence
// admitting every write BEFORE a handler runs: account-service.mjs). What the handlers add:
//   * identity binding: a session is bound to (task_id, execution_id), the admitting generation and the VM INSTANCE admitted by ensure_worker; its processes run in the native Job Object
//     `dh3-exec-<execution_id>` (the policy-pinned job helper, native-helper-driver.mjs) and its termination is answered ONLY with that job's proof (a guest statement is never one); the VM is `dh3-worker-vm`;
//   * one reasoning session at a time, sessions and tests mutually exclusive; a review unit is fresh, read-only (worktree tree digest and HEAD unchanged, measured before and after) and never in a context the task
//     used before; a work session's context is renewable, a review session's never;
//   * exact bodies (orchestrator/live/live-schemas.mjs); a refusal before any effect is CERTAIN (the controller sees `refused`); a failure after an effect started is uncertain (the controller reconciles).
// Host and guest facilities are the D3.3 worker architecture behind a narrow `backend` (transports/supervisor/vm-backend.mjs binds the real VM; the tests use a disposable fixture). Nothing here holds a secret.
import { AsyncLocalStorage } from 'node:async_hooks'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { HARDENING } from '../../authority/trusted-git.mjs'
import { digestOf } from '../../lib/canonical.mjs'
import { verifyPinnedHelper } from '../../orchestrator/exclusion/native-helper-driver.mjs'
import { JOB_ID, jobIdForExecution } from '../../orchestrator/exclusion/native-job-contract.mjs'
import { LIVE_PORTS } from '../../orchestrator/live/adapter-ports.mjs'
import { LIMITS } from '../../orchestrator/live/live-schemas.mjs'
import { isPolicyAuthority, nativeHelperPin } from '../../orchestrator/live/policy-authority.mjs'
import { PROMPT_ARTIFACT, PromptArtifactAssembler, validArtifactDescriptor } from '../../orchestrator/live/prompt-artifact.mjs'
import { RESTORE_PACKAGE, RestorePackageAssembler, commitsBundleProblem, parseRestorePackage, validPackageDescriptor } from '../../orchestrator/live/restore-artifact.mjs'
import { WORKER_VM_JOB_ID } from '../../orchestrator/live/recovery-adapters.mjs'
import { isReviewStage } from '../../orchestrator/live/review-independence.mjs'
import { LIMITS as SNAPSHOT_LIMITS, checkEntry, partitionFiles, scanContent, snapshotDigestOf } from '../../orchestrator/snapshot.mjs'
import { checkBundleBytes } from '../../runtime/artifact-transfer.mjs'
import { CLAUDE_INSTALL_PATH, buildWorkerEnvironment, runSession } from '../../runtime/launcher.mjs'
import { WorkerCustody } from './worker-custody.mjs'

const ID = /^[A-Za-z0-9._:-]{1,100}$/
const HEX64 = /^[0-9a-f]{64}$/
const SHA = /^[0-9a-f]{40}([0-9a-f]{24})?$/
const MODEL = /^[a-z0-9.-]{2,64}$/
const CODE = /^[A-Z][A-Z0-9_.:-]{0,79}$/
const CLI_SESSION = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const STAGES = Object.freeze(['planning', 'implementing', 'fixing', 'independent_review', 'security_review'])
/** the launch invariants every session argv must satisfy (the attestation reports exactly these, so the controller's pin comparison is about what IS enforced) */
export const SESSION_ARGV_INVARIANTS = Object.freeze({ setting_sources: '', strict_mcp_config: true, permission_mode: 'dontAsk' })
export const SUPERVISOR_DEFAULTS = Object.freeze({ maxStartsPerTask: 3, defaultMaxTurns: 40, minUnitMs: 60_000, maxUnitMs: 30 * 60_000, jobTimeoutMs: 20_000, maxCaptureFiles: LIMITS.maxSnapshotFiles, maxCaptureBytes: LIMITS.maxSnapshotBytes, maxCommitsBytes: RESTORE_PACKAGE.maxCommitsBytes,
  maxHistoryCommits: 200, maxHistoryScanBytes: 32 * 1024 * 1024 })
/** Gamma S10: the ONE spawn refusal the backend contract establishes as "nothing of this unit started, and nothing can start later": vm-backend.mjs answers it when the prompt could not be delivered, BEFORE
 *  any job, helper or session command exists. Every other refusal may follow a started job and its command (the native helper's own NATIVE.* / PROCESS.* / EXCLUSION.* refusals: native-helper-driver.mjs) */
const SPAWN_NOT_STARTED = Object.freeze(['SUPERVISOR.PROMPT_DELIVERY_FAILED'])
/** 5h B-3 (N2): the backend members that are NEVER refused because an operation ended: the host-side worker control (vm, paths), the launch planning (`plan`: exempt because the microtask-order tests of S11 hold a unit exactly inside it and need its exact depth; it loses
 *  nothing, because for a work unit nothing is awaited between plan and the reservation step, which judges stop, ended session and abort in one synchronous step, and for a review the next call is guarded. A real plan
 *  later must make no loop of guest calls and runs outside the guard), the cleanup and measurement of the guest's processes and the two calls that start a job (a refusal there would leave a started job unaccounted for,
 *  or a unit's slot held). Every other member of the backend is a GUEST CALL and is guarded (guardBackend), also one added later. */
export const BACKEND_EXEMPT = Object.freeze(['vm', 'paths', 'plan', 'killGuestProcesses', 'guestProcesses', 'spawnSession', 'runInJob'])
const plain =(x) => x !== null && typeof x === 'object' && !Array.isArray(x) && Object.getPrototypeOf(x) === Object.prototype
const refuse = (code) => Object.assign(new Error(code), { code, certain: true })
const uncertain = (code) => Object.assign(new Error(code), { code })
const ok = (body) => ({ status: 200, body })
const sha256 = (b) => createHash('sha256').update(b).digest('hex')
const codeOf = (c, d) => (typeof c === 'string' && CODE.test(c) ? c : d)
/** exactly these argument keys (the controller adapter sends exactly them) */
function args(a, keys) { if (!plain(a) || Object.keys(a).sort().join() !== [...keys].sort().join()) throw refuse('SUPERVISOR.ARGS_INVALID'); return a }
const taskId = (a) => { if (typeof a.task_id !== 'string' || !ID.test(a.task_id)) throw refuse('SUPERVISOR.ARGS_INVALID'); return a.task_id }
const execId = (a) => { if (typeof a.execution_id !== 'string' || !ID.test(a.execution_id) || jobIdForExecution(a.execution_id) === null) throw refuse('SUPERVISOR.ARGS_INVALID'); return a.execution_id }

/** parse `git diff --raw -z --no-abbrev` (the trusted git-facts form): [{status, path, src_mode, dst_mode, dst_sha}] */
function parseRaw(buf) {
  const parts = buf.toString('utf8').split('\0'); if (parts.at(-1) === '') parts.pop(); const out = []
  for (let i = 0; i < parts.length; i += 2) { const m = /^:(\d{6}) (\d{6}) [0-9a-f]{40,64} ([0-9a-f]{40,64}) ([A-Z])$/.exec(parts[i] ?? ''); if (!m || parts[i + 1] === undefined) throw uncertain('GIT.OUTPUT_UNPARSEABLE'); out.push({ status: m[4], path: parts[i + 1], src_mode: m[1], dst_mode: m[2], dst_sha: m[3] }) }
  return out
}
/** parse `git cat-file --batch` output: [{sha, type, content}] (exactly the requested objects, in order) or null */
function parseBatch(buf, wanted) {
  const out = []; let at = 0
  for (const w of wanted) {
    const nl = buf.indexOf(0x0a, at); if (nl < 0) return null
    const m = /^([0-9a-f]{40}) (blob|commit|tree|tag) (\d{1,12})$/.exec(buf.subarray(at, nl).toString('latin1')); if (!m || m[1] !== w) return null
    const size = Number(m[3]); const start = nl + 1; if (start + size + 1 > buf.length || buf[start + size] !== 0x0a) return null
    out.push({ sha: m[1], type: m[2], content: buf.subarray(start, start + size) }); at = start + size + 1
  }
  return at === buf.length ? out : null
}
const relPath = (p) => typeof p === 'string' && p.length > 0 && p.length <= 400 && !p.startsWith('/') && !/^[A-Za-z]:/.test(p) && !p.split(/[\\/]/).includes('..') && !p.includes('\0')
/** node:test summary counts from untrusted output (spec `ℹ tests N` or TAP `# tests N`); null unless all six are present */
export function parseTestCounts(text) {
  const out = {}; for (const k of ['tests', 'pass', 'fail', 'cancelled', 'skipped', 'todo']) { const m = new RegExp(`^(?:ℹ|#) ${k} (\\d{1,9})\\s*$`, 'm').exec(String(text)); if (!m) return null; out[k] = Number(m[1]) }
  return out
}

/**
 * @param {{authority:object, backend:object, clock?:()=>number, testPlan:{units:Record<string,{argv:string[], cwd:string, timeout_ms:number}>}, config?:object}} o
 * @returns {{worker_supervisor:object, review_supervisor:object, state:()=>object}} the handler sets of the two services (both in the dh3-worker account, sharing ONE registry)
 */
export function createSupervisorHandlers({ authority, backend, clock = Date.now, testPlan, config = {}, custody = null } = {}) {
  if (!isPolicyAuthority(authority)) throw refuse('SUPERVISOR.AUTHORITY_NOT_POLICY') // identities, pins and accounts come from the signed policy only
  // Gamma S8 (R1/C1): the worker account's durable custody journal (worker-custody.mjs) is mandatory: no boot, reprovision or worktree effect is possible without it
  if (!(custody instanceof WorkerCustody)) throw refuse('SUPERVISOR.CUSTODY_NOT_CONFIGURED')
  const cfg = { ...SUPERVISOR_DEFAULTS, ...config }
  if (!plain(testPlan) || !plain(testPlan.units) || !Object.keys(testPlan.units).length || Object.keys(testPlan.units).length > 200) throw refuse('SUPERVISOR.TEST_PLAN_INVALID')
  for (const [id, u] of Object.entries(testPlan.units)) if (!/^[A-Za-z0-9._-]{1,120}$/.test(id) || !plain(u) || !Array.isArray(u.argv) || !u.argv.length || !u.argv.every((x) => typeof x === 'string' && !x.includes('\0')) || !/^(\/|[A-Za-z]:\\)/.test(u.argv[0]) /* absolute: never a search-path lookup */ || !relPath(u.cwd) || !Number.isSafeInteger(u.timeout_ms) || u.timeout_ms < 1000 || u.timeout_ms > 30 * 60_000) throw refuse('SUPERVISOR.TEST_PLAN_INVALID')
  const S = { instance: null, sessions: new Map(), contexts: new Map(), active: null, tests: { active: false, task: null, runs: 0, lastVerified: true, job: null }, starts: new Map(), lastStop: null, window: false, acceptanceWrites: 0, controllerOps: 0, effects: 0, changing: new Set(), stops: new Set(), stopRun: null, stopCount: 0, boot: null, bootCount: 0 }
  // 5h B-3 (N2): NO handler names the raw backend; B is the guard object. Every guarded call gives the event loop one turn (so the service's question, abort, deadline and the watch can run) and is refused once the operation
  // ended or the worker stopped or changed. The raw member is looked up at the time of the call (tests reassign members; the real backend object is frozen, so no Proxy). The store belongs to ONE request (guarded() below).
  const als = new AsyncLocalStorage()
  const refusalOf = (st, code) => Object.assign(new Error(code), { code, ...(custody.epoch === st.epoch ? { certain: true } : {}) }) // certain only while no worktree mark was made since the entry, judged when it is thrown
  /** 5h B-3 (V3-1): the turn of the event loop and the recheck of ONE request, WITHOUT the gate: the one definition `guest` and the two handlers that are no guest call (ensure_worker, reprovision_overlay) use */
  async function turn(st) { await new Promise((r) => setImmediate(r)); if (st.recheck !== null) await st.recheck() }
  async function guest(call) {
    const st = als.getStore(); if (st === undefined) return call() // no request (the supervisor's own watch, timers): direct
    const gate = () => {
      if (st.refused === null) st.refused = S.stops.size ? 'WORKER.STOP_IN_PROGRESS' : (S.instance?.id ?? null) !== st.instance ? 'WORKER.INSTANCE_CHANGED' : st.signal?.aborted ? 'SUPERVISOR.OPERATION_ABORTED' : null
      if (st.refused !== null) throw refusalOf(st, st.refused) // the first refusal of the request stays its refusal
    }
    // 5h B-3 (Y3): the turn, the recheck and the gate are repeated until the answer of the operation is young AT THIS MOMENT: another operation's blocking call may have run in the microtask gap after the recheck returned
    // (no timer runs meanwhile), so an answer that was young when it came in can be old now. A request without recheck (acceptance surface, direct calls) has no answer to judge: one round, the turn and the signal only.
    gate()
    do { await turn(st); gate() } while (st.recheck !== null && !st.young())
    return call() // nothing awaited between the last check (gate and young) and the call
  }
  /** 5h B-3 (Y4): SYNCHRONOUS, true when the operation may enter a reservation or mark step in this very stretch: no request or no recheck (nothing to judge), otherwise its answer is young at this moment (not aborted, no question open).
   *  Every place of T1 follows its checkpoint with `while (!settled()) await checkpoint()` INLINE, never through an awaited helper (that would open a new gap between the question and the step) */
  const settled = () => { const st = als.getStore(); return st === undefined || st.recheck === null || st.young() }
  /** 5h B-3 (T1): a guarded call that does nothing (the turn, the recheck and the gate of `guest`), awaited directly before a synchronous reservation or mark step, with no guest call and no other blocking call
   *  between them: while a blocking call runs no timer does, so the end of the record is only visible after a turn and a fresh answer */
  const checkpoint = () => guest(() => undefined)
  const B = {}
  for (const k of Object.keys(backend)) {
    // 5h B-3 (T4): fail closed, a data member that is no exempt member would pass the guard unseen
    if (typeof backend[k] !== 'function') { if (!BACKEND_EXEMPT.includes(k)) throw refuse('SUPERVISOR.BACKEND_MEMBER_UNGUARDED'); Object.defineProperty(B, k, { enumerable: true, get: () => backend[k] }) }
    else if (BACKEND_EXEMPT.includes(k)) Object.defineProperty(B, k, { enumerable: true, value: (...x) => backend[k](...x) })
    else Object.defineProperty(B, k, { enumerable: true, value: (...x) => guest(() => backend[k](...x)) })
  }
  Object.freeze(B)
  const assembler = new PromptArtifactAssembler({ maxOpen: 8 })
  const git = async (cwd, a, o = {}) => { const r = await B.git(cwd, [...HARDENING, ...a], o); if (!r || !Number.isSafeInteger(r.code) && r.code !== null) throw uncertain('GIT.UNAVAILABLE'); return r }
  const gitOk = async (cwd, a, o) => { const r = await git(cwd, a, o); if (r.code !== 0) throw uncertain('GIT.COMMAND_FAILED'); return r.stdout }
  /**
   * L1 (F2): a yes/no question to git is answered by the TEXT of a command that ended with 0, never by an exit code (sudo and the shell end with 1 for errors of their own). `commitThere`: git cat-file --batch-check answers exactly
   * "<sha> commit <size>" (yes) or "<input> missing" (no), both with code 0; every other text and every other code is no answer (uncertain). `isAncestor`: git rev-list --count <a> ^<b> answers 0 when a is an ancestor of b.
   */
  const commitThere = async (cwd, sha) => {
    if (typeof sha !== 'string' || !SHA.test(sha)) throw uncertain('GIT.COMMAND_FAILED')
    const input = `${sha}^{commit}`; const r = await git(cwd, ['cat-file', '--batch-check'], { input: `${input}\n` }); if (r.code !== 0) throw uncertain('GIT.COMMAND_FAILED')
    const out = r.stdout.toString('utf8'); const m = /^([0-9a-f]+) commit \d+\n$/.exec(out)
    if (m && m[1] === sha) return true
    if (out === `${input} missing\n`) return false
    throw uncertain('GIT.COMMAND_FAILED')
  }
  const isAncestor = async (cwd, anc, desc) => { const out = (await gitOk(cwd, ['rev-list', '--count', anc, `^${desc}`])).toString('utf8'); if (!/^\d{1,12}\n$/.test(out)) throw uncertain('GIT.COMMAND_FAILED'); return Number(out) === 0 }
  const shaOut = (b) => { const s = b.toString('utf8').trim(); if (!SHA.test(s)) throw uncertain('GIT.OUTPUT_UNPARSEABLE'); return s }
  const P = (t) => B.paths.worktree(t)

  // ---- identities
  /** the VM this supervisor admitted is up and is still the process it identified (record + host liveness), else nothing runs on it */
  async function requireInstance() {
    if (!S.instance) throw refuse('WORKER.NOT_ADMITTED')
    const rec = await B.vm.record(); const lv = rec ? await B.vm.liveness(rec) : null
    try {
      if (!rec || lv?.supervisor !== true || lv?.qemu !== true || lv?.reused !== false) { S.instance = null; throw refuse('WORKER.INSTANCE_NOT_VERIFIED') }
    } catch (e) { lost('INSTANCE_LOST'); throw e }
    return S.instance
  }
  /** the admitted instance is gone or no longer identified: its worktrees will not survive the next boot, so its custody ends here (not-preserved work then blocks every boot: worker-custody.mjs) */
  function lost(reason) { try { custody.endInstance({ reason }) } catch { /* the journal keeps the instance live; the next load or boot ends it with the same result */ } }
  /**
   * The ONE worker stop (stop_worker answers it): a stop in progress is JOINED (one VM termination, one answer for every caller). Its first synchronous step, with nothing awaited before it, closes the worker to new
   * units and tests; a boot in its critical section (custody mark until the instance is admitted) ends first, so a stop never runs beside a boot; a stop that throws leaves no admitted instance behind.
   * 5h B-3: a stop calls only backend members that are never refused (vm, killGuestProcesses, guestProcesses: BACKEND_EXEMPT), so it needs no store of its own and never inherits a request's abort.
   * 5h B-2: `reason` (the supervisor's own watch passes ACTIVATION_ENDED) is the reason the custody journal records for the instance; a stop that joins a running stop keeps that stop's reason.
   */
  function stopWorker(reason = null) {
    if (S.stopRun !== null) return S.stopRun
    // Gamma S11 (Opus F1): in the stop's FIRST synchronous step, before anything is awaited, the worker is closed to new units and tests (S.stops, refused on entry and in every reservation step) and every
    // session is ended (a unit still preparing never reserves: SESSION_ENDED, even if the VM stop below fails). No unit can then take a slot this stop's endJob releases, and an earlier unit's late
    // completion (whose kept proof the production job wrapper answers again) finds no newer reservation to free. Closing admission proves nothing: an unproven job keeps its slot (T2).
    const stop = {}; S.stops.add(stop); for (const s of S.sessions.values()) s.ended = true // Gamma S11: closed and ended in one step
    S.stopCount += 1; let over = false; let proof // proof: the job proof of a VM end known to be proven by this stop (set only after the VM stop answered)
    const run = (async () => {
      try {
        if (S.boot !== null) await S.boot // a boot in its critical section is never cut: the stop follows it and then ends the VM it started
        for (const s of S.sessions.values()) if (s.job?.alive()) await endJob(s)
        // Gamma S8 (R1/C1): the instance's custody ends BEFORE the VM stops — what was not preserved at its current state is then `prior.unpreserved` and no later boot or reprovision may run over it.
        // A stop itself destroys nothing on the disk (isolation always may stop the VM); the NEXT BOOT is gated (ensure_worker / reprovision_overlay).
        // 5h B-1 (B1, S2): a journal that cannot be written never keeps the VM alive: the error is kept, the VM is stopped all the same, and the kept error is thrown afterwards.
        let kept = null
        try {
          if (reason !== null) custody.endInstance({ reason }) // the reason of the supervisor's own stop; the call below then changes nothing
          custody.endInstance({ reason: 'STOPPED' })
        } catch (e) { kept = e }
        // 5h B-1 (B4, A2): was there a VM record before this stop? A record() that fails counts as "yes": the VM stop below is tried all the same
        let had = true; try { had = await B.vm.record() !== null } catch { had = true }
        const r = await B.vm.stop({ jobId: WORKER_VM_JOB_ID }); S.instance = null; for (const s of S.sessions.values()) s.ended = true
        const verified = r?.verified === true && plain(r.job_result)
        if (verified) { S.active = null; S.tests.active = false; S.tests.task = null; S.tests.job = null; for (const s of S.sessions.values()) s.job = null } // T2: the whole VM's job is proven empty
        // S.lastStop: job_result present = the VM is proven gone and no start was attempted since; verified true = that AND the instance's custody ended in the journal. Only stopWorker reads job_result of an
        // unverified one. B4: no VM record before this stop and an earlier proof stands (every start attempt clears it): it is the answer again, never a proof the host does not have.
        proof = verified ? r.job_result : (!had && plain(S.lastStop?.job_result) ? S.lastStop.job_result : undefined)
        if (kept !== null) throw kept // the catch below records the proof as not yet ended in the journal
        if (proof !== undefined) { S.lastStop = { verified: true, at: clock(), job_result: proof }; return ok({ verified: true, job_result: proof }) }
        S.lastStop = { verified: false, at: clock() }
        return ok({ verified: false, ...(plain(r?.job_result) ? { job_result: r.job_result } : {}) })
      } catch (e) { S.instance = null; S.lastStop = { verified: false, at: clock(), ...(proof !== undefined ? { job_result: proof } : {}) }; for (const s of S.sessions.values()) s.ended = true; throw e // an unproven or failed stop: the custody has ended, so no unit may run on what is left
      } finally { over = true; S.stops.delete(stop); S.stopRun = null } // the stop admission reopens only once THIS stop has answered (or failed); the sessions stay ended
    })()
    if (!over) S.stopRun = run
    return run
  }
  function sessionFor(a, kind) {
    const t = taskId(a); const x = execId(a); const s = S.sessions.get(x)
    if (s?.kind === 'tombstone') throw refuse('SUPERVISOR.SESSION_ENDED') // Gamma F-1: an execution ended before this supervisor ever opened it never runs anything here
    if (s && s.task_id !== t) throw refuse('SUPERVISOR.EXECUTION_TASK_MISMATCH')
    if (s && s.kind !== kind) throw refuse(kind === 'review' ? 'REVIEW.EXECUTION_NOT_REVIEW' : 'REVIEW.REVIEW_EXECUTION_ON_WORK_PORT')
    return { t, x, s }
  }
  function newContext(taskIdValue) { const c = randomUUID(); const used = S.contexts.get(taskIdValue) ?? new Set(); if (used.has(c)) throw refuse('REVIEW.CONTEXT_NOT_INDEPENDENT'); used.add(c); S.contexts.set(taskIdValue, used); return c }
  function open(t, x, kind, stage, readonly, generation) {
    const s = { task_id: t, execution_id: x, kind, stage, readonly, context_id: newContext(t), cli_session: null, fresh: true, instance: S.instance.id, generation, job: null, proof: null, units: 0, ended: false }
    S.sessions.set(x, s); return s
  }
  const sessionBlock = (s, readonly) => ({ execution_id: s.execution_id, context_id: s.context_id, fresh: s.fresh, readonly })
  const genNumber = (ctx) => (Number.isSafeInteger(ctx?.generation) ? ctx.generation : null)
  /** a write for a session must come from a generation not older than the one that opened it (the service fence already refuses a stale one globally; this binds the session) */
  const sameGeneration = (s, ctx) => { const g = genNumber(ctx); if (g === null || (s.generation !== null && g < s.generation)) throw refuse('GENERATION.SESSION_STALE') }
  async function guestClean() { try { const r = await B.guestProcesses(); return r !== null && r.count === 0 } catch { return false } }
  /** no session or test job alive, no active unit or test run, no guest worker process: the worker's own proof of termination (verify_no_worker_processes answers it; an in-place restore requires it).
   *  Gamma S9 (Q2): and no worktree effect in flight (a prepare, an in-place or a replacement restore after its custody mark), so a preservation is never confirmed beside a change still being made */
  const quiescent = async () => [...S.sessions.values()].every((s) => !s.job || !s.job.alive()) && S.active === null && !S.tests.active && S.effects === 0 && await guestClean()

  /** end a session's job with a proof (terminate when still alive, else the proof its last unit produced); never a proof for another job. Gamma S8 (T2): a job whose end is NOT proven stays tracked (and
   *  keeps the unit slot): only a host-verified termination releases it */
  async function endJob(s) {
    const job = s.job
    if (job && job.alive()) { const r = await job.terminate({ timeoutMs: cfg.jobTimeoutMs }).catch(() => ({ verified: false })); if (r.verified === true) { s.proof = r.proof; s.job = null } else s.proof = null }
    if (s.proof !== null && s.job === null && S.active === s.execution_id) S.active = null
    return s.proof !== null && s.job === null
  }

  // ---- sessions
  async function planArgv(s, a) {
    if (!(a.model === null || (typeof a.model === 'string' && MODEL.test(a.model)))) throw refuse('SUPERVISOR.ARGS_INVALID')
    const maxTurns = a.max_turns === null ? cfg.defaultMaxTurns : a.max_turns; if (!Number.isSafeInteger(maxTurns) || maxTurns < 1 || maxTurns > 400) throw refuse('SUPERVISOR.ARGS_INVALID')
    const p = await B.plan({ taskId: s.task_id, model: a.model, effort: a.effort, maxTurns, readonly: s.readonly }); if (!p?.ok || !Array.isArray(p.argv)) throw refuse(codeOf(p?.code, 'SUPERVISOR.PLAN_REFUSED'))
    const v = p.argv; const at = (f) => v.indexOf(f)
    // defence in depth: whatever planned the launch, these hold or nothing starts
    if (v[0] !== CLAUDE_INSTALL_PATH || at('-p') < 0 || v[at('--output-format') + 1] !== 'stream-json' || at('--setting-sources') < 0 || v[at('--setting-sources') + 1] !== SESSION_ARGV_INVARIANTS.setting_sources
      || !v.includes('--strict-mcp-config') || v.some((x) => /^--(mcp-config|dangerously-skip-permissions|allow-dangerously-skip-permissions|add-dir|plugin-dir|settings)$/.test(x)) || v.filter((x) => x === '--permission-mode').length !== 1
      || v[at('--permission-mode') + 1] !== SESSION_ARGV_INVARIANTS.permission_mode || (a.model !== null && v[at('--model') + 1] !== a.model) || v[at('--max-turns') + 1] !== String(maxTurns)) throw refuse('SUPERVISOR.LAUNCH_INVARIANT')
    return s.cli_session && !s.fresh ? [...v, '--resume', s.cli_session] : v
  }
  async function promptOf(a, x) {
    if (typeof a.prompt === 'string' && !Object.hasOwn(a, 'prompt_artifact')) { if (Buffer.byteLength(a.prompt) > PROMPT_ARTIFACT.inlineMaxBytes || !a.prompt.length) throw refuse('SUPERVISOR.ARGS_INVALID'); return { prompt: a.prompt, sha: sha256(Buffer.from(a.prompt, 'utf8')) } }
    if (a.prompt !== null || !validArtifactDescriptor(a.prompt_artifact)) throw refuse('SUPERVISOR.ARGS_INVALID')
    const t = assembler.take(x, a.prompt_artifact); if (!t.ok) throw refuse(t.code); return { prompt: t.prompt, sha: t.sha256 }
  }
  const notAborted = (signal) => { if (signal?.aborted) throw refuse('SUPERVISOR.OPERATION_ABORTED') }
  /** no unit, no test and no worktree effect runs (5h B-3, N4: judged with no await, in the step before an in-place or replacement restore changes anything; the turn of the loop lets one start meanwhile) */
  const idleNow = () => { if (S.active !== null || S.tests.active || S.effects !== 0) throw refuse('SUPERVISOR.SESSION_ACTIVE') }
  /** the unit slot is free: no unit active, no test run (sessions and tests mutually exclusive). Gamma S9 (Q2): ONE definition, checked on entry and again, with no await, in the step that takes the slot */
  function slotFree() {
    if (S.stops.size) throw refuse('WORKER.STOP_IN_PROGRESS') // Gamma S11 (Opus F1): a worker stop in progress admits no unit (on entry and again in the reservation step: a unit prepared before the stop never reserves during it)
    if (S.active !== null) throw refuse('SUPERVISOR.SESSION_ACTIVE') // one reasoning session at a time (the invariant the recovery design upholds)
    if (S.tests.active) throw refuse('SUPERVISOR.TESTS_ACTIVE')
  }
  /** one unit: the reviewed launcher's runSession over a session channel started INSIDE the execution's native job; the stream is teed, bounded, and the work document is the final result's JSON */
  async function runUnitIn(s, a, ctx, review) {
    slotFree()
    if (s.instance !== S.instance.id) throw refuse('WORKER.INSTANCE_CHANGED')
    const pr = await promptOf(a, s.execution_id)
    const timeoutMs = a.timeout_ms === null ? cfg.maxUnitMs : a.timeout_ms; if (!Number.isSafeInteger(timeoutMs) || timeoutMs < cfg.minUnitMs || timeoutMs > cfg.maxUnitMs) throw refuse('SUPERVISOR.ARGS_INVALID')
    await checkpoint() // 5h B-3 (T1a): BEFORE plan, never between plan and the reservation (the S11 sweeps hold a work unit inside plan and need the depth after it)
    const argv = await planArgv(s, a)
    const before = review ? await workState(s.task_id) : null
    if (review) await checkpoint() // 5h B-3 (T1b): a review reads the work state with guest calls, which block
    while (!settled()) await checkpoint() // 5h B-3 (Y4a, Y4b): for a work unit directly after plan (nothing awaited when the answer is young); no await between this line and the start of the job
    // Gamma S9 (Q2): the awaits above may have let another unit or a test start: re-checked with NO await before the slot is taken, and the slot is taken in the same step as the dirty mark (a confirmation
    // that has not yet seen the mark sees the slot held)
    slotFree()
    if (s.ended) throw refuse('SUPERVISOR.SESSION_ENDED') // Gamma S10: a termination answered while this unit was still before its reservation ended the session: the unit never starts (that answer stays true)
    notAborted(ctx.signal) // 5h B-3 (N3): an operation that ended marks no worktree dirty and starts nothing
    custody.dirtyAll() // Gamma S8 (R1): a unit runs as the guest worker, which can write in every hosted worktree — durably dirty BEFORE it starts
    // Gamma S10: the reservation ENDS the earlier unit's proof in the same synchronous step, before the backend is asked: from here until THIS unit's own end is proven, no earlier proof answers a termination
    // (endJob), releases the slot, makes the worker quiescent or admits a test, unit or preservation. The earlier proof stays local to this reservation. While the slot names this execution it is THIS
    // reservation's: no second unit of the execution can reserve beside it (slotFree), endJob cannot release it (no job, no proof), and a stop ends the session before it releases the slot (SESSION_ENDED above).
    const earlier = s.proof; S.active = s.execution_id; s.proof = null
    const owns = () => S.active === s.execution_id
    const jobId = jobIdForExecution(s.execution_id)
    // an EXCEPTION (a failure, a cancellation, a transport error) proves nothing about what started: the slot stays held and no earlier proof answers for this unit; only a host-proven stop releases it (T2)
    const started = await B.spawnSession({ jobId, argv, env: buildWorkerEnvironment({ proxyUrl: 'http://127.0.0.1:3128' }).env, stdin: pr.prompt, timeoutMs, signal: ctx.signal })
    if (!started?.ok) {
      const code = codeOf(started?.code, 'SUPERVISOR.SESSION_SPAWN_REFUSED')
      if (!SPAWN_NOT_STARTED.includes(code)) throw uncertain(code) // the backend may have created the job and started its command before refusing: held exactly as an exception
      // the contract establishes that nothing of this unit started or can start later: only while THIS reservation still owns the slot (and nothing proved anything for the execution since) is the earlier
      // proof the execution's answer again and the slot free; a reservation a verified stop released, or a newer one, is never touched
      if (owns() && s.proof === null && s.job === null) { s.proof = earlier; S.active = null }
      throw refuse(code)
    }
    s.job = started.job; s.units += 1 // T2: this unit's end must be proven on its own (an earlier unit's proof proves nothing about it)
    if (S.active === null) S.active = s.execution_id // a verified stop released the slot while this spawn was pending: the late job holds it again, never over a newer reservation
    const lines = []; let bytes = 0; let overflow = false
    started.child.stdout.on('data', (() => { let pend = ''; return (d) => { pend += String(d); let i; while ((i = pend.indexOf('\n')) >= 0) { const l = pend.slice(0, i); pend = pend.slice(i + 1); if (!l.trim()) continue; const n = Buffer.byteLength(l); if (n > LIMITS.maxLineBytes || lines.length >= LIMITS.maxLines || bytes + n > LIMITS.maxStreamBytes) { overflow = true; continue } lines.push(l); bytes += n } } })())
    let r
    try {
      r = await runSession({ spawnSession: () => started.child, argv, env: {}, prompt: pr.prompt, expectInit: { permissionMode: SESSION_ARGV_INVARIANTS.permission_mode, version: authority.workerPin.cli_version, mcpServers: [] },
        timeoutMs, signal: ctx.signal, taskId: s.task_id, fencingToken: s.generation, now: clock, closeGraceMs: 5_000,
        terminateRemote: async () => { await started.job.terminate({ timeoutMs: cfg.jobTimeoutMs }).then((t) => { s.proof = t.verified ? t.proof : null }, () => {}); await B.killGuestProcesses().catch(() => false) },
        verifyStopped: async () => !started.job.alive() && s.proof !== null && await guestClean() })
    } catch { r = { exit: null, killed_reason: 'SESSION.RUNNER_FAILED', termination_verified: false } }
    // Gamma S8 (T2): the unit has ended only when the HOST proves its job empty (or terminated): a guest line claiming completion proves nothing. Without that proof the job stays tracked and the unit keeps the
    // slot (S.active): no other unit or test starts until terminate_session / stop_worker proves the end.
    if (s.proof === null) { const w = await started.job.waitEmpty({ timeoutMs: cfg.jobTimeoutMs }).catch(() => ({ verified: false })); if (w.verified === true) s.proof = w.proof }
    if (s.proof === null && started.job.alive()) { const t = await started.job.terminate({ timeoutMs: cfg.jobTimeoutMs }).catch(() => ({ verified: false })); if (t.verified === true) s.proof = t.proof }
    const proven = s.proof !== null && !started.job.alive()
    if (proven) { if (owns()) S.active = null; s.job = null } else s.proof = null // Gamma S10: a slot terminate_session or a stop already released may now be another execution's reservation (never
    // released here). Gamma S11 (Opus F1, correcting the S10 argument): no newer reservation of THIS execution can exist while this unit is in flight: whoever releases its slot first ends the session
    // (terminate_session / stop_session / terminate_review) or closes the worker (stop_worker), and its own release happens only here. The production job wrapper answers a kept proof again, so the
    // shared s.proof would NOT protect a newer reservation; the admission order does.
    const init = lines.map((l) => { try { return JSON.parse(l) } catch { return null } }).find((e) => e?.type === 'system' && e.subtype === 'init')
    if (typeof init?.session_id === 'string' && CLI_SESSION.test(init.session_id)) s.cli_session = init.session_id
    let readonly = s.readonly
    if (review && proven) { const after = await workState(s.task_id); readonly = after.head === before.head && after.tree === before.tree } else if (review) readonly = false
    const block = sessionBlock(s, readonly); s.fresh = false
    const exit = { code: Number.isSafeInteger(r.exit?.code) ? r.exit.code : null, signal: typeof r.exit?.signal === 'string' ? r.exit.signal.slice(0, 20) : null }
    const base = { lines, exit, turns: Number.isSafeInteger(r.telemetry?.result?.num_turns) && r.telemetry.result.num_turns >= 0 ? r.telemetry.result.num_turns : 0, session: block, prompt_sha256: pr.sha }
    const failed = (code) => ok({ unit_status: 'failed', ...base, code, fingerprint: code, ...(r.killed_reason && CODE.test(r.killed_reason) ? { killed_reason: r.killed_reason } : {}) })
    if (!proven) return failed('SESSION.TERMINATION_UNVERIFIED') // never work_complete without the host's proof (T2)
    if (overflow) return failed('SUPERVISOR.STREAM_LIMIT_EXCEEDED')
    if (review && !readonly) return failed('REVIEW.WORKTREE_MODIFIED')
    if (r.killed_reason || r.termination_verified === false) return failed(codeOf(r.killed_reason, 'SESSION.KILLED'))
    const res = r.telemetry?.result
    if (res?.subtype === 'error_max_turns') return ok({ unit_status: 'unit_limit', ...base })
    if (!res || res.is_error || res.subtype !== 'success' || exit.code !== 0) return failed('SESSION.FAILED')
    const final = [...lines].reverse().map((l) => { try { return JSON.parse(l) } catch { return null } }).find((e) => e?.type === 'result')
    let work = null; try { work = JSON.parse(final?.result ?? 'null') } catch { work = null }
    if (!plain(work) || Buffer.byteLength(JSON.stringify(work)) > LIMITS.maxWorkBytes) return failed('SESSION.WORK_DOCUMENT_INVALID')
    return ok({ unit_status: 'work_complete', ...base, work })
  }

  const unitKeys = ['task_id', 'execution_id', 'stage', 'model', 'effort', 'prompt', 'resume', 'readonly', 'max_turns', 'timeout_ms']
  function unitArgs(a) { if (!plain(a)) throw refuse('SUPERVISOR.ARGS_INVALID'); return args(a, Object.hasOwn(a, 'prompt_artifact') ? [...unitKeys, 'prompt_artifact'] : unitKeys) }
  async function runUnit(a, ctx, review) {
    unitArgs(a); if (!STAGES.includes(a.stage) || typeof a.resume !== 'boolean' || typeof a.readonly !== 'boolean' || !(a.effort === null || (typeof a.effort === 'string' && /^[a-z]{2,16}$/.test(a.effort)))) throw refuse('SUPERVISOR.ARGS_INVALID')
    if (review !== isReviewStage(a.stage)) throw refuse(review ? 'REVIEW.NOT_A_REVIEW_STAGE' : 'REVIEW.REVIEW_STAGE_ON_WORK_PORT')
    if (review && a.readonly !== true) throw refuse('REVIEW.NOT_READONLY')
    if (!review && a.readonly && a.stage !== 'planning') throw refuse('REVIEW.READONLY_OUTSIDE_REVIEW')
    await requireInstance()
    const { t, x } = sessionFor(a, review ? 'review' : 'work'); let s = S.sessions.get(x)
    if (s?.ended) throw refuse('SUPERVISOR.SESSION_ENDED')
    if (s) { sameGeneration(s, ctx); if (s.stage !== a.stage) throw refuse('SUPERVISOR.STAGE_MISMATCH') }
    if (!s) s = open(t, x, review ? 'review' : 'work', a.stage, a.readonly, genNumber(ctx))
    else if (a.resume !== true) { if (review) throw refuse('REVIEW.CONTEXT_FIXED'); s.context_id = newContext(t); s.cli_session = null; s.fresh = true }
    else if (!s.cli_session) throw refuse('SUPERVISOR.NOTHING_TO_RESUME')
    return runUnitIn(s, a, ctx, review)
  }
  async function putChunk(a) { const r = assembler.put(a); if (!r.ok) throw refuse(r.code); return ok({ received: true, artifact_sha256: r.artifact_sha256, index: r.index }) }

  // ---- worktree (guest git: the guest repository is candidate-controlled, so every command runs with the trusted-git HARDENING options; its answers are data)
  // L1 (A3): "no worktree" only on positive evidence. A failed call of ssh, sudo, cd or git is no answer: when git does not say `true`, ONE stat of the task directory (asked from the tasks root) decides. Only the guest's own
  // word that the directory does not exist is false; a directory that exists without being a worktree (a damaged or deleted .git), a failed call and everything else is an uncertain refusal, never "missing".
  async function present(t) {
    const r = await git(P(t), ['rev-parse', '--is-inside-work-tree']); if (r.code === 0 && r.stdout.toString('utf8').trim() === 'true') return true
    const root = B.paths.tasksRoot(); const dir = P(t); const rel = typeof dir === 'string' && typeof root === 'string' && dir.startsWith(root) ? dir.slice(root.length + 1) : ''
    if (!rel || /[\\/]/.test(rel)) throw uncertain('WORKTREE.STATE_UNKNOWN')
    if ((await B.stat(root, rel)).type === 'missing') return false
    throw uncertain('WORKTREE.STATE_UNKNOWN')
  }
  const base = async (t) => shaOut(await gitOk(P(t), ['rev-parse', '--verify', '-q', 'refs/dh3/base^{commit}']))
  const head = async (t) => shaOut(await gitOk(P(t), ['rev-parse', '--verify', '-q', 'HEAD^{commit}']))
  /** the tree of the CURRENT working state (tracked changes and untracked, non-ignored files) through a scratch index: the repository's own index is never touched */
  async function workState(t) {
    const idx = B.paths.scratch(`${sha256(t).slice(0, 24)}-${randomUUID()}.index`); const env = { GIT_INDEX_FILE: idx } // 5h B-3 (N5): a name of its own for each call (two operations on one task may now overlap)
    let tree; try { await gitOk(P(t), ['read-tree', 'HEAD'], { env }); await gitOk(P(t), ['add', '-A'], { env }); tree = shaOut(await gitOk(P(t), ['write-tree'], { env })) } finally { await B.remove(idx).catch(() => {}) }
    return { head: await head(t), tree }
  }
  async function prepare(a) {
    const t = taskId(args(a, ['task_id', 'snapshot_ref', 'readonly'])); if (!(a.snapshot_ref === null || restoreRef(a.snapshot_ref) !== null) || typeof a.readonly !== 'boolean' || (a.snapshot_ref !== null && a.readonly)) throw refuse('SUPERVISOR.ARGS_INVALID')
    await requireInstance()
    // Gamma recovery continuity: a checkpoint reference is restored BY VERIFICATION IN PLACE (restoreInPlace below). No snapshot byte crosses the account boundary in either direction.
    if (a.snapshot_ref !== null) return restoreInPlace(t, a.snapshot_ref)
    // 5h B-3 (R2): the first guest call comes BEFORE the mark (it refuses an operation that already ended, certain: nothing is marked for a worktree that never existed); then, in ONE synchronous step, the check of the
    // same task's unit, the mark and the effect count
    const there = await present(t)
    await checkpoint() // 5h B-3 (T1): nothing blocks between this check and the synchronous step below
    while (!settled()) await checkpoint() // 5h B-3 (Y4e)
    if (S.active !== null && S.sessions.get(S.active)?.task_id === t) throw refuse('SUPERVISOR.SESSION_ACTIVE')
    if (S.changing.has(t)) throw refuse('SUPERVISOR.SESSION_ACTIVE') // 5h B-3 (T2): one worktree, one effect: a second prepare would share the staging directory of the first
    custody.register(t) // Gamma S8 (R1): hosted and dirty, durably, before the clone or reset changes anything
    S.changing.add(t)
    S.effects += 1; try { // Gamma S9 (Q2): this worktree effect is IN FLIGHT from its mark until it returns (quiescent: no preservation is confirmed beside it)
    if (!there) {
      const main = shaOut(await gitOk(B.paths.mirror(), ['rev-parse', '--verify', '-q', 'refs/heads/main^{commit}']))
      // 5h B-3 (N6): built in a staging directory and moved into place in one step, so an operation that is cut off never leaves a worktree without refs/dh3/base (a leftover staging directory is removed by the next prepare)
      const stage = B.paths.worktree(`${t}\n#prepare-staging`)
      await B.removeTree(stage)
      await gitOk(B.paths.tasksRoot(), ['-c', 'protocol.file.allow=always', 'clone', '--quiet', '--no-hardlinks', '--no-checkout', B.paths.mirror(), stage])
      await gitOk(stage, ['update-ref', 'refs/dh3/base', main]); await gitOk(stage, ['checkout', '--quiet', '-B', 'dh3/task', main])
      if (await B.moveTree(stage, P(t)) !== true) { await B.removeTree(stage).catch(() => {}); throw uncertain('GIT.WORKTREE_NOT_PLACED') } // never over an existing path
    } else {
      await gitOk(P(t), ['reset', '--quiet', '--hard', 'HEAD']); await gitOk(P(t), ['clean', '-q', '-ffdx'])
    }
    const b = await base(t); const h = await head(t)
    return ok({ ok: true, head_sha: h === b ? null : h, base_sha: b, tree_digest: h === b ? null : shaOut(await gitOk(P(t), ['rev-parse', '--verify', 'HEAD^{tree}'])), snapshot_digest: null })
    } finally { S.effects -= 1; S.changing.delete(t) }
  }
  /**
   * The UNCOMMITTED files of the task worktree, judged against its HEAD (not against the repository's own index: a change the session staged but did not commit is uncommitted work too — Gamma recovery
   * continuity; the earlier `ls-files -m` listing compared with the index and silently left staged work out of every checkpoint). Regular files only, never through a link, bounded, nothing truncated.
   */
  async function captureFiles(t) {
    const tracked = (await gitOk(P(t), ['diff', '--name-only', '-z', '--no-renames', 'HEAD', '--'])).toString('utf8').split('\0').filter(Boolean)
    const others = (await gitOk(P(t), ['ls-files', '-z', '-o', '--exclude-standard'])).toString('utf8').split('\0').filter(Boolean)
    const paths = [...new Set([...tracked, ...others])].sort(); if (paths.length > cfg.maxCaptureFiles) throw refuse('CAPTURE.TOO_MANY_FILES')
    const files = []; let total = 0
    for (const p of paths) {
      if (!relPath(p)) throw refuse('CAPTURE.PATH_INVALID')
      const st = await B.stat(P(t), p); if (st.type === 'unknown') throw uncertain('CAPTURE.PATH_STATE_UNKNOWN') // L1 (A2): a failed call is never a shorter list; the capture is uncertain
      if (st.type === 'missing') continue // deleted: not captured (a snapshot restores content, the base restores deletions)
      if (st.type !== 'file') throw refuse('CAPTURE.NOT_A_REGULAR_FILE') // a link or special file is never followed
      if (total + st.size > cfg.maxCaptureBytes) throw refuse('CAPTURE.TOO_LARGE')
      const bytes = await B.read(P(t), p, cfg.maxCaptureBytes - total); if (!bytes || bytes.length !== st.size) throw uncertain('CAPTURE.READ_CHANGED')
      total += bytes.length; files.push({ path: p, mode: st.executable ? '100755' : '100644', bytes })
    }
    return files
  }
  async function capture(a) {
    const t = taskId(args(a, ['task_id'])); await requireInstance(); if (!await present(t)) return ok({ files: [] })
    return ok({ files: (await captureFiles(t)).map((f) => ({ path: f.path, mode: f.mode, content_b64: f.bytes.toString('base64') })) })
  }

  // ---- Gamma recovery continuity (owner decision 2026-12-16): RESTORE BY VERIFICATION IN PLACE (doc 18 §4 renewal "restore + verify -> resume", §8 F2 crash restore; doc 25 §1).
  // The controller sends a digest-bound REFERENCE — no content, no path, nothing this account could not already read. This supervisor proves that the guest worktree it holds IS the checkpoint's: the attested VM
  // instance, every session and test job proven ended, the same base and worker head, and the SAFE set of its uncommitted files (partitioned by the controller's own rules: credential-shaped, out-of-scope,
  // malformed are never kept) has exactly the checkpoint's snapshot digest. Only then is everything else converged to the task head (quarantined files, deletions, staged state, ignored files) — a checkpointed
  // file is never written or removed, so an interrupted restore is simply restored again — and the result is re-judged. Missing, different or unpreservable content is a refusal BEFORE any change; a
  // missing worktree (a replaced worker) is never answered with a fresh clone. The controller then re-captures and judges the result again by its own rules (live/engine-adapters.mjs).
  const REF_KEYS = Object.freeze(['checkpoint_digest', 'snapshot_digest', 'base_sha', 'head_sha', 'worker_head_sha', 'vm_instance_id', 'scope'])
  const globs = (x) => Array.isArray(x) && x.length <= 500 && x.every((p) => typeof p === 'string' && p.length > 0 && p.length <= 400 && !p.includes('\0'))
  function restoreRef(r) {
    if (!plain(r) || Object.keys(r).sort().join() !== [...REF_KEYS].sort().join()) return null
    if (!HEX64.test(r.checkpoint_digest ?? '') || !HEX64.test(r.snapshot_digest ?? '') || !SHA.test(r.base_sha ?? '') || !(r.head_sha === null || SHA.test(r.head_sha)) || !(r.worker_head_sha === null || SHA.test(r.worker_head_sha))) return null
    if (typeof r.vm_instance_id !== 'string' || !ID.test(r.vm_instance_id) || !plain(r.scope) || Object.keys(r.scope).some((k) => k !== 'allowed_paths' && k !== 'denied_paths') || !globs(r.scope.allowed_paths) || !globs(r.scope.denied_paths ?? [])) return null
    return r
  }
  /** every path whose working state differs from HEAD (tracked, staged or not; deletions; untracked non-ignored), measured through a scratch index (the repository's own index is not read for it) */
  async function changedVsHead(t) {
    const idx = B.paths.scratch(`${sha256(`restore\n${t}`).slice(0, 24)}-${randomUUID()}.index`); const scratchEnv = { GIT_INDEX_FILE: idx }
    try {
      await gitOk(P(t), ['read-tree', 'HEAD'], { env: scratchEnv }); await gitOk(P(t), ['add', '-A'], { env: scratchEnv })
      return parseRaw(await gitOk(P(t), ['diff', '--cached', '--raw', '-z', '--no-abbrev', '--no-renames', 'HEAD'], { env: scratchEnv }))
    } finally { await B.remove(idx).catch(() => {}) }
  }
  /** the worktree's uncommitted SAFE set judged against the reference: {keep} when its digest is the checkpoint's, else a SNAPSHOT.* code (nothing changed) */
  async function judgeInPlace(t, ref) {
    let files; try { files = (await captureFiles(t)).map((f) => ({ path: f.path, mode: f.mode, content: f.bytes })) } catch (e) { if (e?.certain === true && /^CAPTURE\./.test(String(e.code))) return { code: 'SNAPSHOT.WORKTREE_UNREADABLE' }; throw e } // L1 (A4): only a CERTAIN content refusal of the capture is an answer; a failed call goes on (it would drop a good checkpoint)
    const part = partitionFiles(files, ref.scope)
    if (part.unpreservable.length) return { code: 'SNAPSHOT.UNPRESERVABLE_WORK' } // legitimate work that never fit a snapshot is never converged away
    const d = snapshotDigestOf({ base_sha: ref.base_sha, head_sha: ref.head_sha, files: part.safe, scope: ref.scope })
    if (!d.ok || d.digest !== ref.snapshot_digest) return { code: 'SNAPSHOT.WORKTREE_MISMATCH' } // a missing, extra or different checkpointed file
    return { keep: new Set(part.safe.map((f) => f.path)), quarantined: part.quarantined.length, digest: d.digest }
  }
  /** batches of literal pathspecs bounded in argument length */
  const batches = (paths) => { const out = []; let cur = []; let n = 0; for (const p of paths) { if (cur.length && n + p.length > 8000) { out.push(cur); cur = []; n = 0 } cur.push(p); n += p.length + 1 } if (cur.length) out.push(cur); return out }
  /** everything that is not a kept file returns to the task head; a kept file is never written or removed (idempotent: a repeated or interrupted convergence converges again) */
  async function converge(t, keep) {
    await gitOk(P(t), ['read-tree', 'HEAD']) // the repository's index := the task head; the worktree is untouched (as after a reset, every kept file is again an uncommitted change against it)
    const extra = (await changedVsHead(t)).filter((c) => !keep.has(c.path))
    for (const b of batches(extra.filter((c) => c.status !== 'A').map((c) => c.path))) await gitOk(P(t), ['--literal-pathspecs', 'checkout', '-q', '--', ...b]) // tracked: the head's content (a deletion is restored)
    for (const b of batches(extra.filter((c) => c.status === 'A').map((c) => c.path))) await gitOk(P(t), ['--literal-pathspecs', 'clean', '-q', '-ffd', '--', ...b]) // not in the head: removed (quarantined or out of scope)
    await gitOk(P(t), ['clean', '-q', '-ffdX']) // ignored files: never kept (a capture lists only non-ignored files), removed as a reset would remove them
  }
  async function restoreInPlace(t, ref) {
    const inst = await requireInstance(); if (inst.id !== ref.vm_instance_id) throw refuse('WORKER.INSTANCE_CHANGED') // only on the VM instance attested for this session
    if (!await quiescent()) throw refuse('SUPERVISOR.SESSION_ACTIVE') // termination proven and the worker exclusively idle before anything is judged or changed
    if (!await present(t)) return ok({ ok: false, code: 'SNAPSHOT.WORKTREE_MISSING' }) // a replaced worker holds no worktree: refused, never a fresh clone answered as restored
    const b = await base(t); const h = await head(t)
    if (b !== ref.base_sha) return ok({ ok: false, code: 'SNAPSHOT.BASE_MISMATCH' })
    if ((h === b ? null : h) !== ref.worker_head_sha) return ok({ ok: false, code: 'SNAPSHOT.HEAD_MISMATCH' })
    const before = await judgeInPlace(t, ref); if (before.code) return ok({ ok: false, code: before.code }) // nothing has been changed
    await checkpoint() // 5h B-3 (T1f): nothing blocks between this check and the mark
    while (!settled()) await checkpoint() // 5h B-3 (Y4f)
    idleNow() // 5h B-3 (N4): nothing started during the judgement above
    custody.register(t) // Gamma S8 (R1): the convergence below changes the worktree
    S.changing.add(t) // 5h B-3 (T2)
    S.effects += 1; try { // Gamma S9 (Q2): in flight from its mark until it returns
    await converge(t, before.keep)
    const after = await judgeInPlace(t, ref); const changed = await changedVsHead(t)
    const ignored = (await gitOk(P(t), ['ls-files', '-z', '-o', '-i', '--exclude-standard', '--directory'])).toString('utf8').split('\0').filter(Boolean)
    if (after.code || after.quarantined !== 0 || ignored.length || changed.length !== after.keep.size || changed.some((c) => !after.keep.has(c.path) || c.status === 'D')) return ok({ ok: false, code: 'SNAPSHOT.CONVERGENCE_UNVERIFIED' })
    if (!await requireInstance().then((i) => i.id === ref.vm_instance_id, () => false)) return ok({ ok: false, code: 'WORKER.INSTANCE_CHANGED' }) // the VM changed while restoring: never answered as restored
    return ok({ ok: true, head_sha: h === b ? null : h, base_sha: b, tree_digest: h === b ? null : shaOut(await gitOk(P(t), ['rev-parse', '--verify', 'HEAD^{tree}'])), snapshot_digest: after.digest, checkpoint_digest: ref.checkpoint_digest })
    } finally { S.effects -= 1; S.changing.delete(t) }
  }

  // ---- Gamma closeout §3 (owner decision 2026-12-16): REPLACEMENT-WORKER RESTORATION, ONLY where in-place verification is unavailable — the guest worktree is GONE (a replaced worker: in-place answers
  // SNAPSHOT.WORKTREE_MISSING). The unpublished guest commits were bundled into the checkpoint BEFORE the old overlay was discarded (capture_commits below, recovery-supervisor.mjs replaceWorker); the controller
  // sends the checkpoint's own artifacts as ONE digest-addressed package (orchestrator/live/restore-artifact.mjs) bound to this task, this checkpoint and the replacement instance IT attested. Accepted only: every
  // file is the controller's SAFE set for the task scope and together they ARE the checkpoint's snapshot digest; the bundle is exactly the checkpoint's (digest, size) from the task base to its worker head; the
  // base is a commit the mirror holds (never a claim of objects that are not there). Built in this supervisor's OWN staging directory (never a path the controller names), judged, then moved into place in one
  // step: an interrupted restoration leaves no partial task worktree (a leftover staging directory is discarded and rebuilt), and a present worktree is never overwritten (it is restored in place or not at all).
  const restoreAssembler = new RestorePackageAssembler({ maxOpen: 2 })
  function replacementRef(r) {
    if (!plain(r) || Object.keys(r).sort().join() !== [...REF_KEYS, 'commits'].sort().join()) return null
    if (!HEX64.test(r.checkpoint_digest ?? '') || !(r.snapshot_digest === null || HEX64.test(r.snapshot_digest ?? '')) || !SHA.test(r.base_sha ?? '') || !(r.head_sha === null || SHA.test(r.head_sha)) || !(r.worker_head_sha === null || SHA.test(r.worker_head_sha))) return null
    if (typeof r.vm_instance_id !== 'string' || !ID.test(r.vm_instance_id) || !plain(r.scope) || Object.keys(r.scope).some((k) => k !== 'allowed_paths' && k !== 'denied_paths') || !globs(r.scope.allowed_paths) || !globs(r.scope.denied_paths ?? [])) return null
    // the commits are named exactly when the checkpoint's worker head is a commit of its own (not the base); nothing to restore is no restore
    if (r.worker_head_sha === null ? r.commits !== null : !(plain(r.commits) && Object.keys(r.commits).sort().join() === 'bytes,sha256' && HEX64.test(r.commits.sha256 ?? '') && Number.isSafeInteger(r.commits.bytes) && r.commits.bytes > 0 && r.commits.bytes <= RESTORE_PACKAGE.maxCommitsBytes)) return null
    return r.snapshot_digest === null && r.worker_head_sha === null ? null : r
  }
  /**
   * Gamma S8 (C3, owner decision: committed history is under the same credential and scope rules as uncommitted work) — EVERY commit of base..HEAD and the objects it introduces, judged INSIDE the worker before
   * anything is bundled: each path a commit adds, modifies, deletes or retypes (renames are delete + add: no rename detection) against the task scope, git internals, credential file names and allowed modes;
   * the content of every blob the range introduces (an intermediate secret later deleted included) and every commit object (messages, identities) against the credential content rules. Bounded (commit count,
   * scanned bytes). @returns {Promise<string|null>} a fixed refusal code — never a path, a name or content — or null
   */
  async function historyProblem(dir, b, h, scope) {
    const revs = (await gitOk(dir, ['rev-list', '--topo-order', '--reverse', h, `^${b}`])).toString('utf8').split('\n').filter(Boolean)
    if (!revs.length || !revs.every((x) => SHA.test(x))) throw uncertain('GIT.OUTPUT_UNPARSEABLE')
    if (revs.length > cfg.maxHistoryCommits) return 'COMMITS.HISTORY_TOO_LONG'
    const blobs = new Set(); let unsafe = false
    for (const c of revs) {
      for (const e of parseRaw(await gitOk(dir, ['diff-tree', '-r', '-m', '--no-renames', '--raw', '-z', '--no-abbrev', '--no-commit-id', c]))) {
        if (!relPath(e.path) || checkEntry({ path: e.path, mode: e.status === 'D' ? 'deleted' : e.dst_mode }, scope).length) unsafe = true // out of scope, git internals, credential names, links, gitlinks
        else if (e.status !== 'D') blobs.add(e.dst_sha)
      }
    }
    if (unsafe) return 'COMMITS.HISTORY_UNSAFE'
    const wanted = [...revs, ...blobs]
    const r = await B.gitBinary(dir, [...HARDENING, 'cat-file', '--batch'], { input: Buffer.from(`${wanted.join('\n')}\n`, 'latin1'), maxBytes: cfg.maxHistoryScanBytes + wanted.length * 64 })
    if (!r || r.code !== 0 || !Buffer.isBuffer(r.stdout)) return r?.tooLarge === true ? 'COMMITS.HISTORY_TOO_LARGE' : 'COMMITS.HISTORY_UNREADABLE'
    const objs = parseBatch(r.stdout, wanted); if (!objs) return 'COMMITS.HISTORY_UNREADABLE'
    for (const o of objs) {
      if (o.type === 'blob' && o.content.length > SNAPSHOT_LIMITS.max_file_bytes) return 'COMMITS.HISTORY_FILE_TOO_LARGE'
      if (scanContent(o.content).length) return 'COMMITS.HISTORY_UNSAFE'
    }
    return null
  }
  /** the unpublished commits of a task worktree (base..HEAD) as a git bundle checked HOST-side, bounded; the capture the controller binds into the checkpoint before an overlay is replaced */
  async function captureCommits(a) {
    const t = taskId(args(a, ['task_id', 'scope'])); if (!scopeOf(a.scope)) throw refuse('SUPERVISOR.ARGS_INVALID')
    await requireInstance(); if (!await present(t)) return ok({ refused: true, code: 'COMMITS.WORKTREE_MISSING' }) // S8: a CONTENT refusal is a body (a thrown refusal reaches the controller only as a transport failure)
    const b = await base(t); const h = await head(t); if (h === b) return ok({ base_sha: b, head_sha: null, bundle_b64: null })
    if ((await git(P(t), ['merge-base', '--is-ancestor', b, h])).code !== 0) return ok({ refused: true, code: 'COMMITS.BASE_NOT_ANCESTOR' })
    const hp = await historyProblem(P(t), b, h, a.scope); if (hp) return ok({ refused: true, code: hp }) // C3: nothing of an unsafe history leaves the worker; the history is never rewritten (the worker is kept intact)
    // the 2 MiB bound is enforced on the bundle's SIZE in the guest, before a byte of it is read into this process (never truncated: the preservation fails and the worker is kept intact)
    const bb = await B.bundleBounded(P(t), { from: b, to: h, maxBytes: cfg.maxCommitsBytes })
    if (bb?.ok !== true && bb?.code === 'TOO_LARGE') return ok({ refused: true, code: 'COMMITS.TOO_LARGE' }) // a certain refusal: the worker is held intact (never a transient wait, never truncated)
    if (bb?.ok !== true || !Buffer.isBuffer(bb.bundle)) throw uncertain('COMMITS.BUNDLE_REFUSED')
    const bundle = bb.bundle; if (checkBundleBytes(bundle) !== null) throw uncertain('COMMITS.BUNDLE_REFUSED')
    const p = commitsBundleProblem(bundle, { base_sha: b, head_sha: h }); if (p) throw uncertain(p.replace(/^BUNDLE\./, 'COMMITS.')) // incl. BUNDLE.TOO_LARGE (defence in depth: the backend sized it already)
    return ok({ base_sha: b, head_sha: h, bundle_b64: bundle.toString('base64') })
  }
  const scopeOf = (s) => plain(s) && Object.keys(s).every((k) => k === 'allowed_paths' || k === 'denied_paths') && globs(s.allowed_paths) && globs(s.denied_paths ?? [])
  /**
   * Gamma S8 (R1/C1) — CONFIRM PRESERVATION. The controller states which checkpoint it holds for this task's worktree (base, worker head, the snapshot digest of its safe set under the task scope, the
   * preserved commits); this supervisor RE-MEASURES the worktree now (instance verified, every session and test proven ended, the guest quiescent) and records it PRESERVED in the custody journal only if it is
   * exactly that. A preserved worktree that anything later touches is dirty again. Nothing is changed in the guest.
   */
  async function confirmPreserved(a) {
    const t = taskId(args(a, ['task_id', 'preservation'])); const c = a.preservation
    if (!plain(c) || Object.keys(c).sort().join() !== 'base_sha,checkpoint_digest,commits,head_sha,scope,snapshot_digest,worker_head_sha' || !SHA.test(c.base_sha ?? '') || !(c.head_sha === null || SHA.test(c.head_sha))
      || !(c.worker_head_sha === null || SHA.test(c.worker_head_sha)) || !(c.snapshot_digest === null || HEX64.test(c.snapshot_digest ?? '')) || !(c.checkpoint_digest === null || HEX64.test(c.checkpoint_digest ?? ''))
      || !(c.commits === null || (plain(c.commits) && Object.keys(c.commits).sort().join() === 'bytes,sha256' && HEX64.test(c.commits.sha256 ?? '') && Number.isSafeInteger(c.commits.bytes) && c.commits.bytes > 0 && c.commits.bytes <= cfg.maxCommitsBytes)) || !scopeOf(c.scope)) throw refuse('SUPERVISOR.ARGS_INVALID')
    await requireInstance()
    const epoch = custody.epoch // Gamma S9 (Q2): BEFORE the first quiescence check — a unit, test or worktree effect marked after it (even one that also ended meanwhile) voids this confirmation
    if (!await quiescent()) throw refuse('SUPERVISOR.SESSION_ACTIVE')
    if (!custody.hosting().includes(t)) return ok({ preserved: false, code: 'CUSTODY.TASK_NOT_HOSTED' })
    if (!await present(t)) return ok({ preserved: false, code: 'CUSTODY.WORKTREE_MISSING' })
    const b = await base(t); const h = await head(t); const wh = h === b ? null : h
    if (b !== c.base_sha) return ok({ preserved: false, code: 'CUSTODY.BASE_MISMATCH' })
    if (wh !== c.worker_head_sha) return ok({ preserved: false, code: 'CUSTODY.HEAD_MISMATCH' })
    if ((wh === null) !== (c.commits === null)) return ok({ preserved: false, code: 'CUSTODY.COMMITS_NOT_PRESERVED' }) // unpublished commits are preserved only as the controller's bundle of exactly this head
    let files; try { files = (await captureFiles(t)).map((f) => ({ path: f.path, mode: f.mode, content: f.bytes })) } catch { return ok({ preserved: false, code: 'CUSTODY.WORKTREE_UNREADABLE' }) }
    const part = partitionFiles(files, c.scope); if (part.unpreservable.length) return ok({ preserved: false, code: 'CUSTODY.UNPRESERVABLE_WORK' })
    const d = snapshotDigestOf({ base_sha: b, head_sha: c.head_sha, files: part.safe, scope: c.scope })
    const expected = c.snapshot_digest ?? snapshotDigestOf({ base_sha: b, head_sha: c.head_sha, files: [], scope: c.scope }).digest
    if (!d.ok || d.digest !== expected) return ok({ preserved: false, code: 'CUSTODY.SNAPSHOT_MISMATCH' })
    if (!await quiescent()) throw refuse('SUPERVISOR.SESSION_ACTIVE') // still nothing ran while it was measured
    const fingerprint = digestOf({ base_sha: b, worker_head_sha: wh, snapshot_digest: d.digest, commits: c.commits, scope: c.scope })
    // Gamma S9 (Q2): no await between here and the mark; the journal itself refuses a preservation measured before a later change mark (a unit or test that began after the checks above): a certain, transient refusal
    try { custody.preserved(t, { fingerprint, checkpoint_digest: c.checkpoint_digest, epoch }) } catch (err) { if (err?.code === 'CUSTODY.CHANGED_SINCE_MEASUREMENT') throw refuse('SUPERVISOR.SESSION_ACTIVE'); throw err }
    return ok({ preserved: true, fingerprint, quarantined: part.quarantined.length })
  }
  /** files of the package, written by git from blobs through a scratch index (the repository's own index stays the head); every leading directory must be a real directory and every target a file or absent */
  async function writePackageFiles(dir, files) {
    for (const f of files) {
      const parts = f.path.split('/'); for (let i = 1; i < parts.length; i += 1) { const st = await B.stat(dir, parts.slice(0, i).join('/')); if (st.type === 'unknown') throw uncertain('WORKTREE.PATH_STATE_UNKNOWN'); if (st.type !== 'dir' && st.type !== 'missing') return false } // L1 (A2): a failed call is not a refusal of the content
      const st = await B.stat(dir, f.path); if (st.type === 'unknown') throw uncertain('WORKTREE.PATH_STATE_UNKNOWN'); if (st.type !== 'file' && st.type !== 'missing') return false // never through a link, never over a directory or a special file
    }
    const idx = B.paths.scratch(`${sha256(`replace\n${dir}`).slice(0, 24)}-${randomUUID()}.index`); const scratchIndex = { GIT_INDEX_FILE: idx }
    try {
      await gitOk(dir, ['read-tree', 'HEAD'], { env: scratchIndex })
      const info = []; for (const f of files) info.push(`${f.mode} ${shaOut(await gitOk(dir, ['hash-object', '-w', '--stdin'], { input: f.content }))}\t${f.path}\0`)
      await gitOk(dir, ['update-index', '-z', '--index-info'], { env: scratchIndex, input: Buffer.from(info.join(''), 'utf8') })
      await gitOk(dir, ['checkout-index', '-f', '-q', '-z', '--stdin'], { env: scratchIndex, input: Buffer.from(files.map((f) => `${f.path}\0`).join(''), 'utf8') })
    } finally { await B.remove(idx).catch(() => {}) }
    return true
  }
  async function restoreReplacement(a) {
    const t = taskId(args(a, ['task_id', 'ref', 'package'])); const ref = replacementRef(a.ref); if (ref === null || !validPackageDescriptor(a.package)) throw refuse('SUPERVISOR.ARGS_INVALID')
    const inst = await requireInstance(); if (inst.id !== ref.vm_instance_id) throw refuse('WORKER.INSTANCE_CHANGED') // only on the replacement instance the controller attested for this session
    if (!await quiescent()) throw refuse('SUPERVISOR.SESSION_ACTIVE') // termination proven and the worker exclusively idle before anything is written
    if (await present(t)) { restoreAssembler.discardTask(t); return ok({ ok: false, code: 'REPLACEMENT.WORKTREE_PRESENT' }) } // a worktree that exists is restored in place or not at all: never overwritten
    await checkpoint() // 5h B-3 (T1g): from here to the mark everything is synchronous
    while (!settled()) await checkpoint() // 5h B-3 (Y4g)
    idleNow() // 5h B-3 (N4): nothing started since the quiescence check, and the package is not consumed by a refusal
    const pk = restoreAssembler.take(t, ref.checkpoint_digest, a.package); if (!pk.ok) return ok({ ok: false, code: pk.code })
    const pkg = parseRestorePackage(pk.bytes, { task_id: t, checkpoint_digest: ref.checkpoint_digest }); if (!pkg.ok) return ok({ ok: false, code: pkg.code })
    // authorized task artifacts only: the controller's SAFE set for this scope (credential-shaped, out-of-scope, oversize or malformed content is refused, never written), together exactly the checkpoint
    const part = partitionFiles(pkg.files, ref.scope)
    if (part.quarantined.length || part.unpreservable.length || part.safe.length !== pkg.files.length) return ok({ ok: false, code: 'SNAPSHOT.REPLACEMENT_UNAUTHORIZED_FILE' })
    const empty = snapshotDigestOf({ base_sha: ref.base_sha, head_sha: ref.head_sha, files: [], scope: ref.scope }).digest
    if ((ref.snapshot_digest === null ? pkg.files.length !== 0 : snapshotDigestOf({ base_sha: ref.base_sha, head_sha: ref.head_sha, files: pkg.files, scope: ref.scope }).digest !== ref.snapshot_digest)) return ok({ ok: false, code: 'SNAPSHOT.REPLACEMENT_SNAPSHOT_MISMATCH' })
    if (ref.worker_head_sha === null ? pkg.commits !== null : (pkg.commits === null || pkg.commits.length !== ref.commits.bytes || sha256(pkg.commits) !== ref.commits.sha256 || checkBundleBytes(pkg.commits) !== null
      || commitsBundleProblem(pkg.commits, { base_sha: ref.base_sha, head_sha: ref.worker_head_sha }) !== null)) return ok({ ok: false, code: 'SNAPSHOT.REPLACEMENT_COMMITS_MISMATCH' })
    const stage = B.paths.worktree(`${t}\n#replacement-staging`)
    custody.register(t) // Gamma S8 (R1): the restored worktree is hosted (dirty until the controller's preservation is confirmed again)
    S.changing.add(t) // 5h B-3 (T2)
    S.effects += 1; try { // Gamma S9 (Q2): in flight from its mark until it returns
    await B.removeTree(stage) // the leftover of an interrupted restoration (never a task worktree: no session ever runs there)
    await gitOk(B.paths.tasksRoot(), ['-c', 'protocol.file.allow=always', 'clone', '--quiet', '--no-hardlinks', '--no-checkout', B.paths.mirror(), stage])
    if (!await commitThere(stage, ref.base_sha)) { await B.removeTree(stage); return ok({ ok: false, code: 'SNAPSHOT.REPLACEMENT_BASE_UNAVAILABLE' }) }
    await gitOk(stage, ['update-ref', 'refs/dh3/base', ref.base_sha])
    let tip = ref.base_sha
    if (pkg.commits) { // the pack of the bundle, indexed with full object checks; the commit id IS its content: the worker head must exist and descend from the base
      await gitOk(stage, ['index-pack', '--stdin', '--fix-thin', '--strict'], { input: pkg.commits.subarray(pkg.commits.indexOf('\n\n') + 2) })
      if (!await commitThere(stage, ref.worker_head_sha) || !await isAncestor(stage, ref.base_sha, ref.worker_head_sha)) { await B.removeTree(stage); return ok({ ok: false, code: 'SNAPSHOT.REPLACEMENT_COMMITS_UNVERIFIED' }) }
      // Gamma S8 (C3): the restored history is judged by the same rules as at capture (defence in depth: a checkpoint from before this rule, or a store altered at rest, never restores unsafe history)
      const hp = await historyProblem(stage, ref.base_sha, ref.worker_head_sha, ref.scope) // L1 (A4): a failed call goes on (uncertain); an answer that the history could not be read is no proof of unsafe history here
      if (hp === 'COMMITS.HISTORY_UNREADABLE') throw uncertain('GIT.OUTPUT_UNPARSEABLE')
      if (hp !== null) { await B.removeTree(stage); return ok({ ok: false, code: 'SNAPSHOT.REPLACEMENT_COMMITS_UNSAFE' }) }
      tip = ref.worker_head_sha
    }
    await gitOk(stage, ['checkout', '--quiet', '-B', 'dh3/task', tip])
    if (!await writePackageFiles(stage, pkg.files)) { await B.removeTree(stage); return ok({ ok: false, code: 'SNAPSHOT.REPLACEMENT_DESTINATION_UNSAFE' }) }
    if (shaOut(await gitOk(stage, ['rev-parse', '--verify', '-q', 'HEAD^{commit}'])) !== tip || shaOut(await gitOk(stage, ['rev-parse', '--verify', '-q', 'refs/dh3/base^{commit}'])) !== ref.base_sha) { await B.removeTree(stage); return ok({ ok: false, code: 'SNAPSHOT.REPLACEMENT_UNVERIFIED' }) }
    if (await B.moveTree(stage, P(t)) !== true) { await B.removeTree(stage); return ok({ ok: false, code: 'REPLACEMENT.WORKTREE_PRESENT' }) }
    // judged in place exactly as an in-place restore is (the same rules): the head, the base, the safe set's digest, nothing quarantined, nothing else changed, no ignored file; the VM unchanged
    const b = await base(t); const h = await head(t); const jr = { ...ref, snapshot_digest: ref.snapshot_digest ?? empty }
    const after = await judgeInPlace(t, jr); const changed = await changedVsHead(t)
    if (b !== ref.base_sha || (h === b ? null : h) !== ref.worker_head_sha || after.code || after.quarantined !== 0 || changed.length !== after.keep.size || changed.some((c) => !after.keep.has(c.path) || c.status === 'D')) return ok({ ok: false, code: 'SNAPSHOT.REPLACEMENT_UNVERIFIED' })
    if (!await requireInstance().then((i) => i.id === ref.vm_instance_id, () => false)) return ok({ ok: false, code: 'WORKER.INSTANCE_CHANGED' })
    return ok({ ok: true, head_sha: h === b ? null : h, base_sha: b, tree_digest: h === b ? null : shaOut(await gitOk(P(t), ['rev-parse', '--verify', 'HEAD^{tree}'])), snapshot_digest: after.digest, checkpoint_digest: ref.checkpoint_digest })
    } finally { S.effects -= 1; S.changing.delete(t) }
  }
  async function putRestoreChunk(a) { const r = restoreAssembler.put(a); if (!r.ok) throw refuse(r.code); return ok({ received: true, package_sha256: r.package_sha256, index: r.index }) }
  async function derive(a) {
    const t = taskId(args(a, ['task_id'])); await requireInstance(); if (!await present(t)) return ok({ ok: false, code: 'CANDIDATE.WORKTREE_MISSING' })
    const b = await base(t); const h = await head(t); if (h === b) return ok({ ok: false, code: 'CANDIDATE.NOT_DERIVABLE' })
    if ((await git(P(t), ['merge-base', '--is-ancestor', b, h])).code !== 0) return ok({ ok: false, code: 'CANDIDATE.BASE_NOT_ANCESTOR' })
    const diff = ['--no-renames', '--no-color', '--ignore-submodules=none', '--no-ext-diff', '--no-textconv']
    const changes = parseRaw(await gitOk(P(t), ['diff', '--raw', '--no-abbrev', ...diff, '-z', b, h])); if (changes.length > LIMITS.maxPaths || !changes.every((c) => relPath(c.path))) return ok({ ok: false, code: 'CANDIDATE.CHANGES_INVALID' })
    const patch = await gitOk(P(t), ['diff', '--binary', '--full-index', ...diff, b, h], { maxBytes: 128 * 1024 * 1024 }) // the same bytes the trusted verifier digests (authority/git-facts.mjs)
    // the candidate leaves the guest only as a git bundle, checked HOST-side before it is kept (runtime/artifact-transfer.mjs); the trusted verifier re-derives every fact from it
    const bundle = await B.bundle(P(t), { from: b, to: h }); if (checkBundleBytes(bundle) !== null) return ok({ ok: false, code: 'CANDIDATE.BUNDLE_REFUSED' }) // checkBundleBytes: a problem code, or null
    const tree = shaOut(await gitOk(P(t), ['rev-parse', '--verify', `${h}^{tree}`])) // 5h B-3 (T3): read BEFORE the write on the host, which is the last backend call (no refusal can follow it as certain)
    await B.keepCandidate({ task_id: t, candidate_sha: h, bundle })
    return ok({ ok: true, base_sha: b, candidate_sha: h, tree_digest: tree, patch_digest: sha256(patch), changed_paths: changes.map((c) => c.path), changes: changes.map((c) => ({ status: c.status, path: c.path })) })
  }

  // ---- tests (an allowlisted plan: commands are owner configuration, never candidate-controlled; each unit runs in its own native job)
  async function runTestUnit(t, unit, signal) {
    const u = testPlan.units[unit]; const jobId = `dh3-test-${sha256(`${t}\n${unit}`).slice(0, 40)}`; if (!JOB_ID.test(jobId)) throw refuse('TESTS.JOB_ID_INVALID')
    const r = await B.runInJob({ jobId, argv: u.argv, cwd: `${P(t)}/${u.cwd}`, timeoutMs: u.timeout_ms, signal, env: buildWorkerEnvironment({}).env }); if (!r?.ok) throw refuse(codeOf(r?.code, 'TESTS.SPAWN_REFUSED'))
    let end = r.job.alive() ? await r.job.terminate({ timeoutMs: cfg.jobTimeoutMs }).catch(() => ({ verified: false })) : await r.job.waitEmpty({ timeoutMs: cfg.jobTimeoutMs }).catch(() => ({ verified: false }))
    if (end.verified !== true && r.job.alive()) end = await r.job.terminate({ timeoutMs: cfg.jobTimeoutMs }).catch(() => ({ verified: false }))
    if (end.verified !== true) S.tests.job = r.job // Gamma S8 (T2): a test job whose end is not host-proven keeps the tests ACTIVE (no session, no other test) until stop_worker proves the worker stopped
    const clean = await guestClean(); S.tests.lastVerified = end.verified === true && clean
    if (r.aborted === true || signal?.aborted) throw uncertain('TESTS.ABORTED') // stopped from outside: its end was proven (or is held) above, but it is no test result, neither passed nor failed
    return { status: Number.isSafeInteger(r.status) ? r.status : null, signal: typeof r.signal === 'string' ? r.signal.slice(0, 20) : null, timed_out: r.timed_out === true, counts: parseTestCounts(r.output), reaper: { job_verified: end.verified === true, guest_clean: clean } }
  }
  async function withTests(t, signal, fn) {
    await checkpoint() // 5h B-3 (T1c): nothing blocks between this check and the synchronous step below
    while (!settled()) await checkpoint() // 5h B-3 (Y4c): nothing is awaited between this line and the start of the job (fn, runTestUnit, runInJob)
    if (S.stops.size) throw refuse('WORKER.STOP_IN_PROGRESS') // Gamma S11 (Opus F1): no test command during a worker stop (after its custody end the dirty mark below would record nothing)
    if (S.active !== null) throw refuse('SUPERVISOR.SESSION_ACTIVE'); if (S.tests.active) throw refuse('SUPERVISOR.TESTS_ACTIVE')
    notAborted(signal) // 5h B-3 (N3)
    custody.dirtyAll() // Gamma S8 (R1): test commands run as the guest worker and can write in every hosted worktree
    S.tests.active = true; S.tests.task = t; S.tests.runs += 1; try { return await fn() } finally { if (S.tests.job === null) { S.tests.active = false; S.tests.task = null } }
  }

  const worker_supervisor = {
    session_execution: {
      async start_session(a, ctx) { const t = taskId(args(a, ['task_id', 'execution_id', 'stage', 'readonly'])); const x = execId(a); if (!STAGES.includes(a.stage) || isReviewStage(a.stage) || typeof a.readonly !== 'boolean' || (a.readonly && a.stage !== 'planning')) throw refuse('SUPERVISOR.ARGS_INVALID')
        await requireInstance(); if (S.sessions.has(x)) throw refuse('SUPERVISOR.EXECUTION_EXISTS'); return ok({ session: sessionBlock(open(t, x, 'work', a.stage, a.readonly, genNumber(ctx)), a.readonly) }) },
      async renew_context(a, ctx) { args(a, ['task_id', 'execution_id']); const { t, s } = sessionFor(a, 'work'); if (!s || s.ended) throw refuse('SUPERVISOR.SESSION_UNKNOWN'); sameGeneration(s, ctx); if (S.active === s.execution_id) throw refuse('SUPERVISOR.SESSION_ACTIVE')
        s.context_id = newContext(t); s.cli_session = null; s.fresh = true; return ok({ session: sessionBlock(s, s.readonly) }) },
      async checkpoint(a, ctx) { args(a, ['task_id', 'execution_id']); const { t, s } = sessionFor(a, 'work'); if (!s || s.ended) throw refuse('SUPERVISOR.SESSION_UNKNOWN'); sameGeneration(s, ctx); await requireInstance(); if (S.active === s.execution_id) throw refuse('SUPERVISOR.SESSION_ACTIVE')
        const w = await workState(t); return ok({ checkpoint: { execution_id: s.execution_id, context_id: s.context_id, head_sha: w.head, tree_digest: w.tree, at: clock() } }) },
      async stop_session(a, ctx) { args(a, ['task_id', 'execution_id']); const { s } = sessionFor(a, 'work'); if (!s) throw refuse('SUPERVISOR.SESSION_UNKNOWN'); sameGeneration(s, ctx)
        // Gamma S11 (Opus F1): ended BEFORE the job is awaited (closed to new units, never a proof). Gamma S12 (S11 R1): verified only by the job's proof AND a verified guest cleanup (the S10 condition)
        s.ended = true; const proven = await endJob(s); assembler.discard(s.execution_id); const verified = proven ? await B.killGuestProcesses().catch(() => false) === true : false
        return ok({ verified: verified && s.proof !== null, ...(s.proof ? { job_result: s.proof } : {}) }) },
      run_unit: (a, ctx) => runUnit(a, ctx, false),
      async session_notes(a) { const x = execId(args(a, ['execution_id'])); const b = await B.readGuest(B.paths.notes(x), LIMITS.maxNotesBytes * 4).catch(() => null)
        const text = b ? b.toString('utf8').replace(/[^\n\t\x20-\x7e -￿]/g, '') : ''; let out = text.slice(0, LIMITS.maxNotesBytes); while (Buffer.byteLength(out) > LIMITS.maxNotesBytes) out = out.slice(0, -1); return ok({ notes: out }) },
      put_prompt_chunk: (a) => putChunk(a),
    },
    worker_lifecycle: {
      async ensure_worker(a, ctx) {
        const t = taskId(args(a, ['task_id']))
        if (S.stops.size) throw refuse('WORKER.STOP_IN_PROGRESS') // a stop and a boot never run beside each other
        const begun = S.stopCount // read ONCE: a stop begun since this request always refuses it (both judgements)
        const noStop = () => { if (S.stops.size || S.stopCount !== begun) throw refuse('WORKER.STOP_IN_PROGRESS') }
        // 5h B-1 (B3, S3): a boot in progress, or one begun since the counter was read, is WAITED for and the request is judged anew from the top: at most two judgements and two waits in one call, then BOOT_IN_PROGRESS
        let judgements = 0; let waits = 0
        for (;;) {
        noStop()
        if (judgements >= 2) throw refuse('WORKER.BOOT_IN_PROGRESS') // a call that can no longer judge does not wait for another boot first
        // a waiting call ends its wait with the boot OR with the abort of its own request (no listener stays on the signal once the boot ended first), so a cancelled request never holds a service slot until the boot ends
        const waitBoot = () => new Promise((resolve) => { if (ctx?.signal?.aborted) return resolve(); const done = () => { ctx?.signal?.removeEventListener('abort', done); resolve() }; ctx?.signal?.addEventListener('abort', done, { once: true }); S.boot.then(done) })
        while (S.boot !== null) { if (waits >= 2) throw refuse('WORKER.BOOT_IN_PROGRESS'); waits += 1; await waitBoot(); noStop(); if (ctx?.signal?.aborted) throw refuse('WORKER.BOOT_ABORTED') } // after a wait another call may have set S.boot again: wait again, never read the counter beside a running boot
        judgements += 1; const seen = S.bootCount // read only while no boot runs: a boot that ended during the reads below is seen as a changed counter
        const moved = () => { noStop(); return S.boot !== null || S.bootCount !== seen }
        const rec = await B.vm.record(); const lv = rec ? await B.vm.liveness(rec) : null
        if (moved()) continue // before anything below changes a state: a VM that another boot is just starting is not a VM this supervisor lost
        if (S.instance && rec && lv?.supervisor === true && lv?.qemu === true && lv?.reused === false) return ok({ ok: true })
        if (rec && rec.state !== 'exited' && (lv?.supervisor !== false || lv?.qemu !== false)) { S.instance = null; lost('INSTANCE_UNVERIFIED'); return ok({ ok: false, code: 'WORKER.IDENTITY_UNVERIFIED', incident: 'WORKER_CONTAMINATED', detail: { reused: lv?.reused === true } }) } // a VM this supervisor did not admit, or cannot identify
        // 5h B-1 (A3): an admitted VM that is gone, or a journal instance no boot admitted (a failed boot, a failed stop's journal): its custody ends BEFORE bootAllowed is asked, with the throwing form. A journal that
        // cannot be written = the error goes out, S.instance stays null, nothing boots and no start is counted
        if (S.instance !== null || custody.instanceId !== null) { const admitted = S.instance !== null; S.instance = null; custody.endInstance({ reason: admitted ? 'INSTANCE_LOST' : 'INSTANCE_NOT_ADMITTED' }) }
        // Gamma S8 (R1/C1): a BOOT wipes every worktree an earlier instance left on the disk (the root sanitizer): never while that instance's work is not preserved — the disk is kept, un-booted, for the owner
        const gate = custody.bootAllowed(); if (!gate.ok) return ok({ ok: false, code: gate.code, incident: 'WORKER_HELD', detail: { prior_instance: gate.instance_id, unpreserved: gate.unpreserved } })
        const n = S.starts.get(t) ?? 0; if (n >= cfg.maxStartsPerTask) return ok({ ok: false, code: 'WORKER.START_BUDGET_EXHAUSTED' })
        const g = await B.vm.golden(); const digest = g?.path ? await B.vm.hashFile(g.path) : null
        if (!g || !HEX64.test(g.sealed_sha256 ?? '') || digest !== g.sealed_sha256 || g.read_only !== true) return ok({ ok: false, code: 'WORKER.GOLDEN_UNVERIFIED', incident: 'WORKER_CONTAMINATED', detail: {} })
        // 5h B-3 (V3-1): the hash is a stream (timers run), but a blocking call of ANOTHER operation (cleanup_guest, a liveness measurement) can run in the round in which it ends: the answer of this request must be young at the step itself. INLINE and no gate (ensure_worker clears S.instance itself);
        // nothing is awaited between this line and custody.booted
        while (!settled() && !ctx?.signal?.aborted) await turn(als.getStore())
        // ONE synchronous step from here to the custody mark: the awaits above (record, liveness, golden hash) may have let a cancel, a stop or another boot happen. Nothing is written and no start is counted on a refusal here.
        if (ctx?.signal?.aborted) throw refuse('WORKER.BOOT_ABORTED') // certain at the handler; the service decides what the controller is told when the activation record ended
        if (moved()) continue // a boot (or an instance it admitted) began meanwhile: wait for it and judge anew; nothing was written and no start is counted
        const id = randomBytes(16).toString('base64url'); S.bootCount += 1
        let bootEnded; S.boot = new Promise((resolve) => { bootEnded = resolve }) // the critical section: from the custody mark until the instance is admitted or the boot failed (no abort check inside it)
        try {
        custody.booted(id); S.starts.set(t, n + 1) // durably BEFORE the boot (the boot is what wipes the previous worktrees); a mark that threw started nothing and counts no start
        // 5h B-1 (B4, A5): from the mark on, an earlier proven stop says nothing about the VM that starts now (a custody mark that threw started nothing and left it); nothing is awaited between the clearing and the start
        const keptStop = S.lastStop; S.lastStop = null
        const r = await B.vm.start({ instanceId: id, golden_sha256: digest }); if (!r?.ok) { if (/^WORKER\.(QEMU_BINARY_|NO_QEMU_BINARY_PIN$)/.test(codeOf(r?.code, ''))) S.lastStop = keptStop; return ok({ ok: false, code: codeOf(r?.code, 'WORKER.START_FAILED') }) } // only the refusals that come BEFORE the launch (vm-backend.mjs start: the QEMU binary check) are certain: nothing was launched
        const rec2 = await B.vm.record(); const lv2 = rec2 ? await B.vm.liveness(rec2) : null
        if (!rec2 || lv2?.supervisor !== true || lv2?.qemu !== true || lv2?.reused !== false) return ok({ ok: false, code: 'WORKER.IDENTITY_UNVERIFIED', incident: 'WORKER_CONTAMINATED', detail: {} })
        S.instance = Object.freeze({ id, image_sha256: digest, started_at: clock() }); return ok({ ok: true })
        } finally { S.boot = null; bootEnded() }
        }
      },
      async worker_attestation(a) {
        taskId(args(a, ['task_id'])); const inst = await requireInstance()
        const helper = verifyPinnedHelper(nativeHelperPin(authority, 'job')); if (!helper.ok) throw refuse(helper.code) // the job helper actually installed, re-hashed now
        const f = await B.attestationFacts(); if (!plain(f) || !HEX64.test(f.isolation_acceptance_sha256 ?? '') || !HEX64.test(f.egress_policy_sha256 ?? '') || typeof f.managed_settings_text !== 'string' || !/^\d+\.\d+\.\d+$/.test(f.cli_version ?? '')) throw refuse('WORKER.ATTESTATION_FACTS_UNAVAILABLE')
        return ok({ attestation: { worker_account_sid: authority.provisioning.roles.worker_supervisor.sid, image_sha256: inst.image_sha256, isolation_acceptance_sha256: f.isolation_acceptance_sha256, egress_policy_sha256: f.egress_policy_sha256,
          managed_settings_sha256: sha256(Buffer.from(f.managed_settings_text, 'utf8')), native_job_helper_sha256: helper.sha256, cli_version: f.cli_version, setting_sources: SESSION_ARGV_INVARIANTS.setting_sources,
          strict_mcp_config: SESSION_ARGV_INVARIANTS.strict_mcp_config, vm_instance_id: inst.id, attested_at: clock() } })
      },
      async worker_liveness(a) { args(a, []); const record = await B.vm.record(); if (!plain(record)) throw refuse('WORKER.NO_VM_RECORD'); return ok({ record, liveness: await B.vm.liveness(record) }) }, // existing mapping (d33-adapters worker.liveness)
      async terminate_session(a, ctx) {
        const x = execId(args(a, ['execution_id'])); let s = S.sessions.get(x)
        // Gamma F-1: an execution this supervisor never opened is TOMBSTONED here (ended, no unit, bound to this instance and generation), so a later unit, start or replay for it is refused (SESSION_ENDED /
        // EXECUTION_EXISTS); before, nothing was recorded and a delayed unit could still open it. No job exists for it, so there is no proof: the answer says so, it never claims one.
        if (!s) { s = { task_id: null, execution_id: x, kind: 'tombstone', stage: null, readonly: true, context_id: null, cli_session: null, fresh: false, instance: S.instance?.id ?? null, generation: genNumber(ctx), job: null, proof: null, units: 0, ended: true }; S.sessions.set(x, s) }
        s.ended = true; const proven = await endJob(s); assembler.discard(x) // a running unit's job is terminated here; its runSession then sees the channel close. Gamma S11 (Opus F1): the session is ended
        // BEFORE its job is awaited, so no unit of it still preparing can reserve between endJob's slot release and the answer (closing admission proves nothing: only the job's proof verifies)
        const guest = proven ? await B.killGuestProcesses().catch(() => false) === true : false
        // the answer NAMES this execution and how many units it ever spawned (0: no process of it ever existed); what that is worth is the controller's decision (engine-adapters.mjs terminateSession)
        return ok({ verified: proven && guest, ...(s.proof ? { job_result: s.proof } : {}), execution_id: x, units: s.units, ended: true })
      },
      async cleanup_guest(a) { args(a, []); try { return ok({ verified: await B.killGuestProcesses() === true }) } catch { return ok({ verified: false }) } }, // existing mapping (d33-adapters worker.cleanupGuest)
      async verify_no_worker_processes(a) { args(a, []); return ok({ verified: await quiescent() }) },
      async stop_worker(a) { args(a, []); return stopWorker() },
      async verify_golden(a) { args(a, []); const g = await B.vm.golden(); if (!g || !HEX64.test(g.sealed_sha256 ?? '')) throw refuse('WORKER.GOLDEN_NOT_SEALED'); const sha = await B.vm.hashFile(g.path); if (!HEX64.test(sha ?? '')) throw uncertain('WORKER.GOLDEN_UNREADABLE'); return ok({ read_only: g.read_only === true, sha256: sha, sealed_sha256: g.sealed_sha256 }) },
      async rebuild_golden_candidate(a) {
        args(a, []); const g = await B.vm.golden(); const r = await B.vm.buildGoldenCandidate()
        if (!r?.ok || typeof r.path !== 'string' || r.path === g?.path) return ok({ ok: false, candidate_sha256: null, inputs_verified: r?.inputs_verified === true }) // a candidate never replaces the sealed golden by itself
        const sha = await B.vm.hashFile(r.path); return ok({ ok: HEX64.test(sha ?? '') && r.inputs_verified === true, candidate_sha256: HEX64.test(sha ?? '') ? sha : null, inputs_verified: r.inputs_verified === true })
      },
      async reprovision_overlay(a, ctx) {
        taskId(args(a, ['task_id', 'golden_sha256'])); if (!HEX64.test(a.golden_sha256 ?? '')) throw refuse('SUPERVISOR.ARGS_INVALID')
        if (S.instance !== null || S.lastStop?.verified !== true) return ok({ ok: false, code: 'WORKER.STOP_NOT_PROVEN' }) // INT-04: never over a VM whose stop is not host-proven
        const boots = S.bootCount // 5h B-1 (A1): the awaits below may let a boot begin; createOverlay would then replace the disk under a VM that is just starting (a boot already in its critical section was refused above: its mark cleared the proof)
        const g = await B.vm.golden(); const sha = g?.path ? await B.vm.hashFile(g.path) : null
        if (!g || sha !== g.sealed_sha256 || sha !== a.golden_sha256) return ok({ ok: false, code: 'WORKER.GOLDEN_MISMATCH' })
        while (!settled() && !ctx?.signal?.aborted) await turn(als.getStore()) // 5h B-3 (V3-1): the hash is a stream, but a blocking call of ANOTHER operation can run in the round in which it ends; the answer must be young at the step itself (inline, nothing is awaited before the start of createOverlay)
        const gate = custody.bootAllowed(); if (!gate.ok) return ok({ ok: false, code: gate.code }) // Gamma S8 (R1): never a fresh overlay (and its boot) over work the ended instance did not preserve
        if (S.bootCount !== boots) return ok({ ok: false, code: 'WORKER.BOOT_IN_PROGRESS' })
        notAborted(ctx?.signal) // 5h B-3 (N3): the hash of the golden can take minutes; no new overlay once the operation ended
        S.lastStop = null; const r = await B.vm.createOverlay({ golden_sha256: sha }); return ok(r?.ok === true ? { ok: true } : { ok: false, code: codeOf(r?.code, 'WORKER.OVERLAY_FAILED') })
      },
    },
    worker_git: {
      prepare_worktree: (a) => prepare(a),
      async worktree_state(a) { const t = taskId(args(a, ['task_id'])); await requireInstance(); return ok({ state: await present(t) ? 'present' : 'missing' }) },
      async worker_head(a) { const t = taskId(args(a, ['task_id'])); await requireInstance(); if (!await present(t)) return ok({ head_sha: null }); const b = await base(t); const h = await head(t); return ok({ head_sha: h === b ? null : h }) },
      capture_snapshot: (a) => capture(a),
      capture_commits: (a) => captureCommits(a),
      confirm_preserved: (a) => confirmPreserved(a),
      async hosted_worktrees(a) { args(a, []); return ok(custody.inventory()) }, // Gamma S8 (R1): ids and states only, readable with or without a running VM (the journal is the worker account's own)
      put_restore_chunk: (a) => putRestoreChunk(a),
      restore_replacement: (a) => restoreReplacement(a),
      derive_candidate: (a) => derive(a),
      async tree_digest_after_review(a) { const t = taskId(args(a, ['task_id'])); await requireInstance(); if (!await present(t)) throw refuse('CANDIDATE.WORKTREE_MISSING'); return ok({ tree_digest: (await workState(t)).tree }) },
    },
    worker_tests: {
      async run_tests(a, ctx) {
        const t = taskId(args(a, ['task_id'])); await requireInstance(); if (!await present(t)) throw refuse('TESTS.WORKTREE_MISSING')
        return withTests(t, ctx.signal, async () => {
          const res = { passed: 0, failed: 0, skipped: 0 }; const lines = []; let firstFail = null
          for (const unit of Object.keys(testPlan.units)) {
            if (lines.length > 0) await checkpoint() // 5h B-3 (T1d): before every unit but the first (nothing blocks between the reservation and the first); a refusal here is uncertain (the epoch moved) and the tests are released
            if (lines.length > 0) while (!settled()) await checkpoint() // 5h B-3 (Y4d)
            const u = await runTestUnit(t, unit, ctx.signal); const c = u.counts
            const bad = u.status !== 0 || u.timed_out || !c || c.fail > 0 || c.cancelled > 0
            res.passed += c?.pass ?? 0; res.failed += c ? c.fail + c.cancelled : 1; res.skipped += c ? c.skipped + c.todo : 0
            if (bad && firstFail === null) firstFail = unit; lines.push(`${unit}: ${bad ? 'FAIL' : 'ok'} exit=${u.status} pass=${c?.pass ?? '?'} fail=${c?.fail ?? '?'}`)
            // Gamma S9 (Q5): a unit whose end the host could not prove keeps the tests ACTIVE (T2) — no other test runs, in this run either: the remaining units are not started
            if (S.tests.job !== null) { if (firstFail === null) firstFail = unit; if (!bad) res.failed += 1; lines.push(`${unit}: TESTS.TERMINATION_UNVERIFIED (remaining units not run)`); break }
          }
          const summary = lines.join('\n').slice(0, 4096)
          return ok({ passed: firstFail === null, results: res, fingerprint: firstFail === null ? null : `TESTS.FAILED:${firstFail}`.slice(0, 200), summary })
        })
      },
      async verify_tests_stopped(a) { args(a, []); return ok({ verified: !S.tests.active && S.tests.lastVerified === true && S.active === null && await guestClean() }) },
      async test_units(a) { taskId(args(a, ['task_id'])); return ok({ units: Object.keys(testPlan.units) }) },
      async run_test_unit(a, ctx) {
        const t = taskId(args(a, ['task_id', 'unit'])); if (typeof a.unit !== 'string' || !Object.hasOwn(testPlan.units, a.unit)) throw refuse('TESTS.UNIT_NOT_IN_PLAN')
        await requireInstance(); if (!await present(t)) throw refuse('TESTS.WORKTREE_MISSING')
        return withTests(t, ctx.signal, async () => ok(await runTestUnit(t, a.unit, ctx.signal)))
      },
    },
  }
  const review_supervisor = {
    review_execution: {
      run_review_unit: (a, ctx) => runUnit(a, ctx, true),
      async terminate_review(a) { const x = execId(args(a, ['execution_id'])); const s = S.sessions.get(x); if (!s || s.kind !== 'review') return ok({ verified: false })
        s.ended = true; const proven = await endJob(s); assembler.discard(x); return ok({ verified: proven && await B.killGuestProcesses().catch(() => false) === true }) }, // Gamma S11: ended before awaiting the job
      put_prompt_chunk: (a) => putChunk(a),
    },
  }
  /**
   * Gamma E-13 (read-only; grants nothing): does this worker host ONLY work whose task satisfies `isTask` — every session not yet ended, the active unit and a running test unit — and (Gamma S8, T1) every
   * worktree its custody journal holds (idle and suspended tasks' worktrees included), no work an ended instance left unpreserved, and no controller operation in flight?
   */
  const hostsOnly = (isTask) => [...S.sessions.values()].every((s) => s.ended || isTask(s.task_id) === true) && (S.active === null || isTask(S.sessions.get(S.active)?.task_id) === true) && (!S.tests.active || isTask(S.tests.task) === true)
    && custody.hosting().every((t) => isTask(t) === true) && (custody.inventory().prior?.unpreserved ?? []).every((t) => isTask(t) === true) && S.controllerOps === 0
  /**
   * Gamma S8 (T1) — the EXCLUSIVE ACCEPTANCE WINDOW: opened only while the worker hosts nothing but acceptance work (hostsOnly), held for the WHOLE acceptance operation (the acceptance surface releases it
   * after the handler returns), and while it is open every controller-facing operation of this worker is refused (and an acceptance write outside it is refused). @returns {(()=>void)|null} the release
   */
  function acceptanceWindow(isTask) {
    if (S.window || !hostsOnly(isTask)) return null
    S.window = true; let open = true
    return () => { if (open) { open = false; S.window = false } }
  }
  /** every handler, wrapped: controller calls count as in flight and are refused while an acceptance window is open; an acceptance WRITE runs only inside the window it holds */
  const guarded = (set) => Object.freeze(Object.fromEntries(Object.entries(set).map(([port, ops]) => [port, Object.freeze(Object.fromEntries(Object.entries(ops).map(([op, fn]) => {
    const write = LIVE_PORTS[port]?.ops?.[op]?.effect !== 'read'
    return [op, async (a, ctx = {}) => {
      // 5h B-3 (N2): the store of THIS request, in both branches; a refusal the guard noted is thrown at the end whatever the handler returned or threw (a handler that swallows a failed call must not answer as if it had succeeded)
      // 5h B-3 (Y3): a recheck without the synchronous young() cannot judge the age of its answer: no handler runs, nothing is counted (a plain error, before S.controllerOps and S.acceptanceWrites move; it cannot be swallowed by a handler)
      if (typeof ctx?.recheck === 'function' && typeof ctx?.young !== 'function') throw new Error('supervisor guard: recheck without young')
      // 5h B-3 (R4-3): the same for a recheck without a signal (the loops of guest() and of the places read ctx.signal.aborted: without it they could never end)
      if (typeof ctx?.recheck === 'function' && typeof ctx?.signal?.aborted !== 'boolean') throw new Error('supervisor guard: recheck without signal')
      const st = { signal: ctx?.signal, recheck: typeof ctx?.recheck === 'function' ? ctx.recheck : null, young: typeof ctx?.young === 'function' ? ctx.young : null, instance: S.instance?.id ?? null, epoch: custody.epoch, refused: null }
      const run = async (work) => { let out; try { out = await work() } catch (e) { if (st.refused !== null) throw refusalOf(st, st.refused); throw e } if (st.refused !== null) throw refusalOf(st, st.refused); return out }
      return als.run(st, () => {
        if (ctx?.acceptance) { if (write && !S.window) throw refuse('ACCEPTANCE.WINDOW_NOT_HELD'); if (write) S.acceptanceWrites += 1; return run(() => fn(a, ctx)) } // an acceptance write that runs is counted in the step that enters its handler (never a read, never a refused write)
        if (S.window) throw refuse('SUPERVISOR.ACCEPTANCE_WINDOW_ACTIVE')
        S.controllerOps += 1
        return run(() => fn(a, ctx)).finally(() => { S.controllerOps -= 1 })
      })
    }]
  })))])))
  /**
   * For the supervisor's own watch (activation-watch.mjs: read-only facts and the one stop it may ask for; the stop counts as a controller operation, so no acceptance window opens beside it): whether an acceptance
   * window is open, how many acceptance writes have run (a counter: a write shorter than a tick still shows), whether a boot is in its critical section. The VM belongs to nobody: who asked for it decides nothing.
   */
  const lifecycle = Object.freeze({ windowOpen: () => S.window, acceptanceWrites: () => S.acceptanceWrites, bootInProgress: () => S.boot !== null,
    stop: () => { S.controllerOps += 1; return stopWorker('ACTIVATION_ENDED').finally(() => { S.controllerOps -= 1 }) } })
  return Object.freeze({ worker_supervisor: guarded(worker_supervisor), review_supervisor: guarded(review_supervisor), hostsOnly, acceptanceWindow, lifecycle, custody,
    state: () => ({ instance: S.instance?.id ?? null, sessions: S.sessions.size, active: S.active, tests_active: S.tests.active, acceptance_window: S.window }) })
}
