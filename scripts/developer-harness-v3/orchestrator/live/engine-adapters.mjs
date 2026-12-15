// Developer Harness V3 (V3 activation, Track C) — the LIVE SESSION ADAPTER SET for the engine: the same adapter contract the simulated adapters implement (sim/sim-adapters.mjs: worker, session, git, tests, resources,
// subscription, contextPack, notifier, issuer), each method mapped to EXACTLY ONE allowlisted operation of one live port, with a scope token from custody, the broker generation fence for every write, and a
// schema-checked response (live-schemas.mjs). It never throws into the engine: a refused port, a transport failure or a malformed answer becomes the engine's own failure shape (`{status:'failed', code}` for a unit,
// `{ok:false, code}` for worker / git operations, `{verified:false}` for termination), so every existing recovery path (session-runner, recovery-supervisor, test-units) applies unchanged.
//   * worker admission: every `worker.ensure` re-attests the worker against the owner pin (worker-admission.mjs); a mismatch is the `worker_contaminated` incident (replace, bounded, then owner block);
//   * independent review: review stages run only through `review_execution` and must pass review-independence.mjs on every unit;
//   * nothing here holds a secret, opens a file or a socket: the transports belong to the account that owns the secret (custody.mjs).
// This module only BUILDS the set; whether an engine may run it is decided by live-assembly.mjs and the engine itself (activation register, brand, ledger location).
import { LIVE_PORTS } from './adapter-ports.mjs'
import { validateResponse } from './live-schemas.mjs'
import { evaluateWorkerAttestation } from './worker-admission.mjs'
import { ReviewIndependence, isReviewStage } from './review-independence.mjs'
import { WORKER_VM_JOB_ID, jobIdForExecution, terminationProof } from './recovery-adapters.mjs'
import { PROMPT_ARTIFACT, splitPrompt } from './prompt-artifact.mjs'
import { createHash } from 'node:crypto'

export const MAX_PROMPT_BYTES = PROMPT_ARTIFACT.inlineMaxBytes // PortRuntime bounds a call at 64 KB: a larger prompt goes through the artifact-transfer channel (R-C1, prompt-artifact.mjs), never a silent truncation
const HEX64 = /^[0-9a-f]{64}$/
const CODE = /^[A-Z][A-Z0-9_.:-]{0,79}$/
const sanitize = (c) => (typeof c === 'string' && /^[A-Z][A-Z0-9_.:-]{0,79}$/.test(c) ? c : 'LIVE.TRANSPORT_FAILED')
const failedUnit = (code) => Object.freeze({ status: 'failed', code, fingerprint: code, lines: [], exit: null, turns: 0, adapterRefusal: true }) // no session output exists: the runner records THIS code (session-runner.mjs)
const BRAND = new WeakSet()
/** Was this adapter set built by createLiveEngineAdapters? (the engine and the assembly check it; a look-alike object is never one) */
export const isLiveEngineAdapters = (a) => BRAND.has(a)

/**
 * @param {{ports:Record<string,{call:Function}>, custody:{credentialFor:(role:string)=>object}, generation:()=>object, workerPin:object, clock:()=>number,
 *          hostSampler:()=>object, subscriptionStore:{load:Function, save:Function}, contextPack:Function, notifier:{send:Function}, issuer:object|null, review?:ReviewIndependence}} o
 */
export function createLiveEngineAdapters({ ports, custody, generation, workerPin, clock, hostSampler, subscriptionStore, contextPack, notifier, issuer = null, review = new ReviewIndependence() }) {
  const calls = [] // bounded operation trace (no arguments, no bodies): what the operator's health view and the tests read
  async function call(portId, op, args, { signal } = {}) {
    const port = ports?.[portId]; const def = LIVE_PORTS[portId]
    if (!port || typeof port.call !== 'function' || !def) return { ok: false, code: `LIVE.PORT_MISSING:${portId}` }
    if (!Object.hasOwn(def.ops, op)) return { ok: false, code: 'LIVE.OPERATION_NOT_MAPPED' }
    let credential; try { credential = custody.credentialFor(def.role) } catch (e) { return { ok: false, code: sanitize(e?.code) } }
    const write = def.ops[op].effect === 'write'
    let gen; if (write) { try { gen = generation() } catch { gen = undefined } }
    calls.push(`${portId}.${op}`); if (calls.length > 500) calls.shift()
    let r; try { r = await port.call(op, args, { credential, generation: gen, signal }) } catch (e) { return { ok: false, code: sanitize(e?.code) } }
    return validateResponse(portId, op, r)
  }
  const verifiedOf = async (portId, op, args) => { const r = await call(portId, op, args); return { verified: r.ok && r.body.verified === true } }

  const adapters = {
    simulated: false, live: true,
    trace: () => [...calls],
    resources: { sample: () => hostSampler() },
    subscription: { load: () => subscriptionStore.load(), save: (g) => subscriptionStore.save(g) },
    worker: {
      async ensure(task) {
        const e = await call('worker_lifecycle', 'ensure_worker', { task_id: task.task_id }); if (!e.ok) return { ok: false, code: e.code }
        if (!e.body.ok) return { ok: false, code: e.body.code ?? 'WORKER.NOT_AVAILABLE', ...(e.body.incident ? { incident: e.body.incident.toLowerCase(), detail: e.body.detail ?? {} } : {}) }
        const a = await call('worker_lifecycle', 'worker_attestation', { task_id: task.task_id }); if (!a.ok) return { ok: false, incident: 'worker_contaminated', code: a.code, detail: {} }
        const v = evaluateWorkerAttestation(a.body.attestation, workerPin, { now: clock() })
        return v.ok ? { ok: true, vm_instance_id: v.vm_instance_id } : { ok: false, incident: 'worker_contaminated', code: v.code, detail: v.field ? { field: v.field } : {} }
      },
      // termination is VERIFIED only by a native Job Object proof under the pinned helper (recovery-adapters.mjs); a bare erified:true keeps the lease / exclusion retained
      // INT-04: the proof must be for THIS execution's own job (jobIdForExecution) and no older than its lease; a proof for another job, or an older one, never verifies this session
      async terminateSession(lease) { const r = await call('worker_lifecycle', 'terminate_session', { execution_id: lease.execution_id }); return r.ok ? terminationProof(r.body, { pinnedHelperSha256: workerPin?.native_job_helper_sha256, expectedJobId: jobIdForExecution(lease.execution_id), notBefore: Number.isSafeInteger(lease.issued_at) ? lease.issued_at : undefined }) : { verified: false, code: r.code } },
      cleanupGuest: () => verifiedOf('worker_lifecycle', 'cleanup_guest', {}),
      verifyNoWorkerProcesses: () => verifiedOf('worker_lifecycle', 'verify_no_worker_processes', {}),
      async stopWorker() { const r = await call('worker_lifecycle', 'stop_worker', {}); return r.ok ? terminationProof(r.body, { pinnedHelperSha256: workerPin?.native_job_helper_sha256, expectedJobId: WORKER_VM_JOB_ID }) : { verified: false, code: r.code } },
      async liveness() { const r = await call('worker_lifecycle', 'worker_liveness', {}); return r.ok ? { record: r.body.record, liveness: r.body.liveness } : { record: null, liveness: { supervisor: null, qemu: null, code: r.code } } },
      async verifyGolden() { const r = await call('worker_lifecycle', 'verify_golden', {}); return r.ok ? r.body : null },
      async rebuildGoldenCandidate() { const r = await call('worker_lifecycle', 'rebuild_golden_candidate', {}); return r.ok ? r.body : { ok: false, candidate_sha256: null, inputs_verified: false } },
      // the recovery supervisor's worker replacement (recovery-supervisor.mjs replaceWorker): provision a fresh overlay from the VERIFIED golden image; the supervisor answers ok or a code, nothing else
      async reprovisionOverlay({ taskId, golden_sha256: golden } = {}) {
        if (typeof golden !== 'string' || !HEX64.test(golden)) return { ok: false, code: 'LIVE.GOLDEN_DIGEST_MALFORMED' }
        const r = await call('worker_lifecycle', 'reprovision_overlay', { task_id: taskId, golden_sha256: golden }); if (!r.ok) return { ok: false, code: r.code }
        return r.body.ok ? { ok: true } : { ok: false, code: r.body.code }
      },
    },
    session: {
      async runUnit({ task, lease, route, prompt, resume, readonly, limits, stage }) {
        const rq = review.checkRequest({ stage, readonly }); if (!rq.ok) return failedUnit(rq.code)
        if (typeof prompt !== 'string') return failedUnit('LIVE.PROMPT_MALFORMED')
        const rv = isReviewStage(stage); const portId = rv ? 'review_execution' : 'session_execution'
        // R-C1: an inline prompt up to 48 KB; a larger one (up to the 4 MiB hard cap) is transferred as a content-addressed artifact through THIS unit's own port, chunk by chunk, and the supervisor must confirm its digest
        let promptArgs = { prompt }; let expected = null; const bytes = Buffer.byteLength(prompt)
        if (bytes > MAX_PROMPT_BYTES) {
          const s = splitPrompt(prompt); if (!s.ok) return failedUnit(s.code) // LIVE.PROMPT_TOO_LARGE above the hard cap: refused, never truncated
          for (let i = 0; i < s.chunks.length; i += 1) {
            const c = await call(portId, 'put_prompt_chunk', { task_id: task.task_id, execution_id: lease.execution_id, artifact_sha256: s.sha256, index: i, total: s.chunks.length, chunk_b64: s.chunks[i] })
            if (!c.ok) return failedUnit(c.code)
            if (c.body.artifact_sha256 !== s.sha256 || c.body.index !== i) return failedUnit('LIVE.PROMPT_ARTIFACT_ECHO_MISMATCH')
          }
          promptArgs = { prompt: null, prompt_artifact: { sha256: s.sha256, bytes: s.bytes, chunks: s.chunks.length } }; expected = s.sha256
        } else expected = createHash('sha256').update(prompt, 'utf8').digest('hex')
        const args = { task_id: task.task_id, execution_id: lease.execution_id, stage, model: route?.model ?? null, effort: route?.effort ?? null, ...promptArgs, resume: resume === true, readonly: readonly === true,
          max_turns: Number.isSafeInteger(limits?.maxTurns) ? limits.maxTurns : null, timeout_ms: Number.isSafeInteger(limits?.timeoutMs) ? limits.timeoutMs : null }
        const r = await call(portId, rv ? 'run_review_unit' : 'run_unit', args); if (!r.ok) return failedUnit(r.code)
        const b = r.body
        // the digest of the prompt the supervisor RAN: mandatory for an artifact, checked whenever reported for an inline prompt
        if (promptArgs.prompt_artifact ? b.prompt_sha256 !== expected : (b.prompt_sha256 !== undefined && b.prompt_sha256 !== expected)) return failedUnit('LIVE.PROMPT_ARTIFACT_NOT_CONFIRMED')
        const ind = review.checkResponse({ taskId: task.task_id, stage, executionId: lease.execution_id, session: b.session }); if (!ind.ok) return failedUnit(ind.code)
        return { status: b.unit_status, lines: b.lines, exit: b.exit, turns: b.turns, ...(b.work ? { work: b.work } : {}), ...(b.code ? { code: b.code } : {}), ...(b.fingerprint ? { fingerprint: b.fingerprint } : {}), ...(b.killed_reason ? { killedReason: b.killed_reason } : {}) }
      },
      async notes(lease) { const r = await call('session_execution', 'session_notes', { execution_id: lease?.execution_id ?? null }); return r.ok ? r.body.notes : '' },
    },
    git: {
      async prepareWorktree(task, { snapshotDir = null, readonly = false } = {}) {
        if (snapshotDir && String(snapshotDir).length > 400) return { ok: false, code: 'LIVE.SNAPSHOT_REF_TOO_LONG' } // never truncated: a shortened reference could name another snapshot
        const r = await call('worker_git', 'prepare_worktree', { task_id: task.task_id, snapshot_ref: snapshotDir ? String(snapshotDir) : null, readonly: readonly === true }); if (!r.ok) return { ok: false, code: r.code }
        return r.body.ok ? { ok: true, head_sha: r.body.head_sha, base_sha: r.body.base_sha, tree_digest: r.body.tree_digest, snapshot_digest: r.body.snapshot_digest } : { ok: false, code: r.body.code ?? 'WORKTREE.PREPARE_FAILED' }
      },
      async worktreeState(task) { const r = await call('worker_git', 'worktree_state', { task_id: task.task_id }); return r.ok ? r.body.state : 'unknown' },
      async workerHead(task) { const r = await call('worker_git', 'worker_head', { task_id: task.task_id }); return r.ok ? { head_sha: r.body.head_sha } : { head_sha: null, code: r.code } },
      async captureSnapshot(task) { const r = await call('worker_git', 'capture_snapshot', { task_id: task.task_id }); if (!r.ok) throw Object.assign(new Error(r.code), { code: r.code }); return r.body.files.map((f) => ({ path: f.path, mode: f.mode, content: Buffer.from(f.content_b64, 'base64') })) },
      async deriveCandidate(task) { const r = await call('worker_git', 'derive_candidate', { task_id: task.task_id }); if (!r.ok) return { ok: false, code: r.code }; const { ok, code, ...rest } = r.body; return ok ? { ok: true, ...rest } : { ok: false, code } },
      async treeDigestAfterReview(task) { const r = await call('worker_git', 'tree_digest_after_review', { task_id: task.task_id }); return r.ok ? r.body.tree_digest : null },
    },
    tests: {
      async run({ task }) { const r = await call('worker_tests', 'run_tests', { task_id: task.task_id }); return r.ok ? r.body : { passed: false, results: { passed: 0, failed: 0, skipped: 0 }, fingerprint: r.code, summary: '' } },
      verifyStopped: () => verifiedOf('worker_tests', 'verify_tests_stopped', {}),
      verifyUnitStopped: () => verifiedOf('worker_tests', 'verify_tests_stopped', {}),
      async units({ task }) { const r = await call('worker_tests', 'test_units', { task_id: task.task_id }); if (!r.ok) throw Object.assign(new Error(r.code), { code: r.code }); return r.body.units },
      async runUnit({ task, unit }) { const r = await call('worker_tests', 'run_test_unit', { task_id: task.task_id, unit }); if (!r.ok) return { status: null, lost: true }; const b = r.body; return { status: b.status, signal: b.signal ?? null, timedOut: b.timed_out === true, counts: b.counts, ...(b.reaper ? { reaper: b.reaper } : {}) } },
    },
    contextPack: (...a) => contextPack(...a),
    notifier: { send: (row) => notifier.send(row) },
    // R-C2: the controller-local maintenance / shutdown surface (ops/live-maintenance-transport.mjs behind the `maintenance_shutdown` port). The engine never calls it: the LIVE controller driver (the counterpart of
    // ops/sim/controller-driver.mjs) calls `tick()` in its maintenance chain and `shutdown()` on a stop request; both pass the port's gates, generation fence and containment switch like every other write.
    maintenance: {
      async tick() { const r = await call('maintenance_shutdown', 'maintenance_tick', {}); return r.ok ? { ok: true, ran: r.body.ran, jobs: [...r.body.jobs] } : { ok: false, code: r.code } },
      async shutdown({ reason = 'CONTROLLER_STOP' } = {}) { const r = await call('maintenance_shutdown', 'shutdown', { reason: typeof reason === 'string' && CODE.test(reason) ? reason : 'CONTROLLER_STOP' }); return r.ok ? { verified: r.body.verified === true } : { verified: false, code: r.code } },
    },
    issuer,
  }
  BRAND.add(adapters); return adapters
}
