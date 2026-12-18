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
import { partitionFiles, snapshotDigestOf } from '../snapshot.mjs'
import { buildRestorePackage, commitsBundleProblem } from './restore-artifact.mjs'
import { createHash } from 'node:crypto'

export const MAX_PROMPT_BYTES = PROMPT_ARTIFACT.inlineMaxBytes // PortRuntime bounds a call at 64 KB: a larger prompt goes through the artifact-transfer channel (R-C1, prompt-artifact.mjs), never a silent truncation
/** Gamma recovery continuity: the in-place restore reference (digests, heads, the task scope, the attested instance) must fit one call; a larger one is a restore refusal, never a truncated scope */
export const MAX_RESTORE_REF_BYTES = 48 * 1024
const HEX64 = /^[0-9a-f]{64}$/
const SHA = /^[0-9a-f]{40}([0-9a-f]{24})?$/
const plainObj = (x) => x !== null && typeof x === 'object' && !Array.isArray(x) && Object.getPrototypeOf(x) === Object.prototype
const CODE = /^[A-Z][A-Z0-9_.:-]{0,79}$/
const sanitize = (c) => (typeof c === 'string' && /^[A-Z][A-Z0-9_.:-]{0,79}$/.test(c) ? c : 'LIVE.TRANSPORT_FAILED')
const failedUnit = (code) => Object.freeze({ status: 'failed', code, fingerprint: code, lines: [], exit: null, turns: 0, adapterRefusal: true }) // no session output exists: the runner records THIS code (session-runner.mjs)
const scopeOf = (task) => ({ allowed_paths: [...(task.scope?.allowed_paths ?? [])], denied_paths: [...(task.scope?.denied_paths ?? [])] })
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
  const attested = new Map() // task_id -> the VM instance the LAST worker.ensure attested for it (an in-place restore is bound to exactly that instance)

  /**
   * Gamma recovery continuity — RESTORE BY VERIFICATION IN PLACE, controller side. `restore` = the verified checkpoint's identity from the session runner (checkpoint payload digest, snapshot digest, the manifest's
   * base / head, the worker head it was taken on). The supervisor proves and converges the guest worktree (supervisor-handlers.mjs restoreInPlace); its answer is a CLAIM: this adapter accepts it only when the
   * echo is exact AND an independent re-capture, partitioned and digested by the controller's own rules (orchestrator/snapshot.mjs), is exactly the checkpoint's safe set with nothing quarantined left over.
   * Every refusal of the reference or of the restored state is a SNAPSHOT.* code: the session runner treats it as a restore incident (the recovery supervisor de-verifies, falls back, records).
   */
  async function restoreInPlace(task, restore) {
    const r0 = restore
    if (!plainObj(r0) || !HEX64.test(r0.checkpoint_digest ?? '') || !HEX64.test(r0.snapshot_digest ?? '') || !SHA.test(r0.base_sha ?? '') || !(r0.head_sha === null || SHA.test(r0.head_sha ?? '')) || !(r0.worker_head_sha === null || SHA.test(r0.worker_head_sha ?? ''))) return { ok: false, code: 'SNAPSHOT.REFERENCE_INCOMPLETE' }
    const inst = attested.get(task.task_id); if (!inst) return { ok: false, code: 'WORKER.NOT_ATTESTED' } // never a restore on a VM this adapter did not attest for the task
    const scope = { allowed_paths: [...(task.scope?.allowed_paths ?? [])], denied_paths: [...(task.scope?.denied_paths ?? [])] }
    const ref = { checkpoint_digest: r0.checkpoint_digest, snapshot_digest: r0.snapshot_digest, base_sha: r0.base_sha, head_sha: r0.head_sha, worker_head_sha: r0.worker_head_sha, vm_instance_id: inst, scope }
    if (Buffer.byteLength(JSON.stringify(ref)) > MAX_RESTORE_REF_BYTES) return { ok: false, code: 'SNAPSHOT.REFERENCE_TOO_LARGE' }
    const r = await call('worker_git', 'prepare_worktree', { task_id: task.task_id, snapshot_ref: ref, readonly: false }); if (!r.ok) return { ok: false, code: r.code }
    return confirmRestored(task, ref, r.body)
  }
  /** the supervisor's restore answer (in place or into a replaced worker) is a CLAIM: accepted only on an exact echo AND the controller's own re-capture by its own rules */
  async function confirmRestored(task, ref, b) {
    if (!b.ok) return { ok: false, code: b.code ?? 'SNAPSHOT.RESTORE_REFUSED' }
    if (b.checkpoint_digest !== ref.checkpoint_digest || b.snapshot_digest !== ref.snapshot_digest || b.base_sha !== ref.base_sha || b.head_sha !== ref.worker_head_sha) return { ok: false, code: 'SNAPSHOT.RESTORE_NOT_CONFIRMED' }
    // independent verification of the restored state (the supervisor's answer is never the evidence)
    const st = await call('worker_git', 'worktree_state', { task_id: task.task_id }); if (!st.ok) return { ok: false, code: st.code }
    const hd = await call('worker_git', 'worker_head', { task_id: task.task_id }); if (!hd.ok) return { ok: false, code: hd.code }
    const cap = await call('worker_git', 'capture_snapshot', { task_id: task.task_id }); if (!cap.ok) return { ok: false, code: cap.code }
    if (st.body.state !== 'present' || hd.body.head_sha !== ref.worker_head_sha) return { ok: false, code: 'SNAPSHOT.RESTORED_STATE_MISMATCH' }
    const part = partitionFiles(cap.body.files.map((f) => ({ path: f.path, mode: f.mode, content: Buffer.from(f.content_b64, 'base64') })), task.scope)
    const d = snapshotDigestOf({ base_sha: ref.base_sha, head_sha: ref.head_sha, files: part.safe, scope: task.scope })
    if (part.quarantined.length || part.unpreservable.length || !d.ok || d.digest !== ref.snapshot_digest) return { ok: false, code: 'SNAPSHOT.RESTORED_STATE_MISMATCH' }
    return { ok: true, head_sha: b.head_sha, base_sha: b.base_sha, tree_digest: b.tree_digest, snapshot_digest: d.digest } // the CONTROLLER's digest of what it re-captured
  }

  /**
   * Gamma closeout §3 — RESTORE INTO A REPLACED WORKER, controller side, ONLY after in-place verification found the worktree gone. `restore` = the checkpoint's identity (+ its preserved commits); `artifacts()` =
   * the checkpoint's own files and commits bundle, read and re-verified from the controller store by the caller (preserve.mjs restoreArtifacts: no I/O here). They are judged once more here by the rules the
   * supervisor applies, packaged (restore-artifact.mjs), sent in bounded chunks bound to this task and checkpoint, and restored only on the replacement instance THIS adapter attested; the answer is then confirmed
   * exactly like an in-place restore (confirmRestored: echo + the controller's own re-capture).
   */
  async function restoreReplacement(task, r0, artifacts) {
    if (!plainObj(r0) || !HEX64.test(r0.checkpoint_digest ?? '') || !(r0.snapshot_digest === null || HEX64.test(r0.snapshot_digest ?? '')) || !SHA.test(r0.base_sha ?? '') || !(r0.head_sha === null || SHA.test(r0.head_sha ?? '')) || !(r0.worker_head_sha === null || SHA.test(r0.worker_head_sha ?? ''))
      || !(r0.commits === null || (plainObj(r0.commits) && HEX64.test(r0.commits.sha256 ?? '') && Number.isSafeInteger(r0.commits.bytes)))) return { ok: false, code: 'SNAPSHOT.REFERENCE_INCOMPLETE' }
    // a worker head of its own whose commits were never preserved cannot be reproduced on a fresh worker: refused, never claimed
    if ((r0.worker_head_sha === null) !== (r0.commits === null)) return { ok: false, code: 'SNAPSHOT.REPLACEMENT_COMMITS_NOT_PRESERVED' }
    const instance = attested.get(task.task_id) ?? null; if (instance === null) return { ok: false, code: 'WORKER.NOT_ATTESTED' } // only the replacement instance this adapter attested
    let a = null; try { a = typeof artifacts === 'function' ? await artifacts() : null } catch { a = null }
    if (!a?.ok || !Array.isArray(a.files)) return { ok: false, code: typeof a?.code === 'string' && CODE.test(a.code) ? a.code : 'SNAPSHOT.REPLACEMENT_ARTIFACT_INVALID' }
    const empty = snapshotDigestOf({ base_sha: r0.base_sha, head_sha: r0.head_sha, files: [], scope: task.scope }).digest
    const expected = r0.snapshot_digest ?? empty; const sent = snapshotDigestOf({ base_sha: r0.base_sha, head_sha: r0.head_sha, files: a.files, scope: task.scope })
    if (!sent.ok || sent.digest !== expected) return { ok: false, code: 'SNAPSHOT.REPLACEMENT_ARTIFACT_INVALID' }
    if (r0.commits && (!Buffer.isBuffer(a.commits) || a.commits.length !== r0.commits.bytes || createHash('sha256').update(a.commits).digest('hex') !== r0.commits.sha256 || commitsBundleProblem(a.commits, { base_sha: r0.base_sha, head_sha: r0.worker_head_sha }) !== null)) return { ok: false, code: 'SNAPSHOT.REPLACEMENT_ARTIFACT_INVALID' }
    const scope = { allowed_paths: [...(task.scope?.allowed_paths ?? [])], denied_paths: [...(task.scope?.denied_paths ?? [])] }
    const ref = { checkpoint_digest: r0.checkpoint_digest, snapshot_digest: r0.snapshot_digest, base_sha: r0.base_sha, head_sha: r0.head_sha, worker_head_sha: r0.worker_head_sha, vm_instance_id: instance, scope, commits: r0.commits ? { sha256: r0.commits.sha256, bytes: r0.commits.bytes } : null }
    if (Buffer.byteLength(JSON.stringify(ref)) > MAX_RESTORE_REF_BYTES) return { ok: false, code: 'SNAPSHOT.REFERENCE_TOO_LARGE' }
    const pk = buildRestorePackage({ task_id: task.task_id, checkpoint_digest: r0.checkpoint_digest, files: a.files, commits: r0.commits ? a.commits : null }); if (!pk.ok) return { ok: false, code: pk.code === 'REPLACEMENT.PACKAGE_TOO_LARGE' ? 'SNAPSHOT.REPLACEMENT_PACKAGE_TOO_LARGE' : 'SNAPSHOT.REPLACEMENT_ARTIFACT_INVALID' }
    for (let i = 0; i < pk.chunks.length; i += 1) {
      const c = await call('worker_git', 'put_restore_chunk', { task_id: task.task_id, checkpoint_digest: r0.checkpoint_digest, package_sha256: pk.sha256, index: i, total: pk.chunks.length, chunk_b64: pk.chunks[i] })
      if (!c.ok) return { ok: false, code: c.code }
      if (c.body.package_sha256 !== pk.sha256 || c.body.index !== i) return { ok: false, code: 'REPLACEMENT.CHUNK_ECHO_MISMATCH' }
    }
    const r = await call('worker_git', 'restore_replacement', { task_id: task.task_id, ref, package: { sha256: pk.sha256, bytes: pk.bytes, chunks: pk.chunks.length } }); if (!r.ok) return { ok: false, code: r.code }
    return confirmRestored(task, { ...ref, snapshot_digest: expected }, r.body)
  }
  /** the plain preparation (no checkpoint): the task worktree as the supervisor prepares it */
  async function prepareFresh(task, readonly) {
    const r = await call('worker_git', 'prepare_worktree', { task_id: task.task_id, snapshot_ref: null, readonly: readonly === true }); if (!r.ok) return { ok: false, code: r.code }
    return r.body.ok ? { ok: true, head_sha: r.body.head_sha, base_sha: r.body.base_sha, tree_digest: r.body.tree_digest, snapshot_digest: r.body.snapshot_digest } : { ok: false, code: r.body.code ?? 'WORKTREE.PREPARE_FAILED' }
  }

  const adapters = {
    simulated: false, live: true,
    trace: () => [...calls],
    resources: { sample: () => hostSampler() },
    subscription: { load: () => subscriptionStore.load(), save: (g) => subscriptionStore.save(g) },
    worker: {
      async ensure(task) {
        attested.delete(task.task_id) // an in-place restore is bound to the instance attested by THIS ensure, or to none
        const e = await call('worker_lifecycle', 'ensure_worker', { task_id: task.task_id }); if (!e.ok) return { ok: false, code: e.code }
        if (!e.body.ok) return { ok: false, code: e.body.code ?? 'WORKER.NOT_AVAILABLE', ...(e.body.incident ? { incident: e.body.incident.toLowerCase(), detail: e.body.detail ?? {} } : {}) }
        const a = await call('worker_lifecycle', 'worker_attestation', { task_id: task.task_id }); if (!a.ok) return { ok: false, incident: 'worker_contaminated', code: a.code, detail: {} }
        const v = evaluateWorkerAttestation(a.body.attestation, workerPin, { now: clock() })
        if (v.ok) attested.set(task.task_id, v.vm_instance_id)
        return v.ok ? { ok: true, vm_instance_id: v.vm_instance_id } : { ok: false, incident: 'worker_contaminated', code: v.code, detail: v.field ? { field: v.field } : {} }
      },
      // termination is VERIFIED only by a native Job Object proof under the pinned helper (recovery-adapters.mjs); a bare erified:true keeps the lease / exclusion retained
      // INT-04: the proof must be for THIS execution's own job (jobIdForExecution) and no older than its lease; a proof for another job, or an older one, never verifies this session
      // Gamma F-1: `undispatched` = the controller's OWN durable fact that no unit was ever sent for this execution (ledger executionUndispatched). Such an execution never had a process, so no job proof can exist
      // for it; its termination is the supervisor's TOMBSTONE for exactly this execution (named, ended, zero units, no job), after which every unit, start or replay for it is refused there. Without that fact
      // only the native job proof verifies (unchanged). `unstarted` reports a DISPATCHED execution the supervisor says never spawned a unit: that statement proves nothing here (recovery.mjs needs a host stop).
      async terminateSession(lease, { undispatched = false } = {}) {
        const r = await call('worker_lifecycle', 'terminate_session', { execution_id: lease.execution_id }); if (!r.ok) return { verified: false, code: r.code }
        const p = terminationProof(r.body, { pinnedHelperSha256: workerPin?.native_job_helper_sha256, expectedJobId: jobIdForExecution(lease.execution_id), notBefore: Number.isSafeInteger(lease.issued_at) ? lease.issued_at : undefined })
        if (p.verified) return p
        const b = r.body; const mine = b.execution_id === lease.execution_id && b.ended === true; const none = mine && b.units === 0 && b.job_result === undefined
        if (undispatched === true && none) return { verified: true, basis: 'undispatched' }
        return b.execution_id !== undefined && b.execution_id !== lease.execution_id ? { verified: false, code: 'PROCESS.EXECUTION_MISMATCH' } : { ...p, ...(none ? { unstarted: true } : {}) }
      },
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
      // Gamma recovery continuity: a checkpoint (snapshotDir = the controller's own store; restore = its identity) is restored by verification in place (restoreInPlace above); the controller-local path
      // never crosses the account boundary
      // Gamma closeout §3: in place FIRST (unchanged); ONLY a worktree that is gone (a replaced worker) is restored from the checkpoint's own artifacts. A checkpoint of preserved commits only (no snapshot) is the
      // task worktree prepared as always when it is present (it holds its own commits) and a replacement restore when it is gone.
      async prepareWorktree(task, { snapshotDir = null, readonly = false, restore = null, artifacts = null } = {}) {
        if (!snapshotDir && !restore) return prepareFresh(task, readonly)
        if (readonly === true) return { ok: false, code: 'SNAPSHOT.RESTORE_READONLY' }
        if (plainObj(restore) && restore.snapshot_digest === null) {
          const st = await call('worker_git', 'worktree_state', { task_id: task.task_id }); if (!st.ok) return { ok: false, code: st.code }
          return st.body.state === 'present' ? prepareFresh(task, false) : restoreReplacement(task, restore, artifacts)
        }
        const r = await restoreInPlace(task, restore)
        return r.ok || r.code !== 'SNAPSHOT.WORKTREE_MISSING' ? r : restoreReplacement(task, { ...restore, commits: restore.commits ?? null }, artifacts)
      },
      async worktreeState(task) { const r = await call('worker_git', 'worktree_state', { task_id: task.task_id }); return r.ok ? r.body.state : 'unknown' },
      // Gamma S8 (R2): a refused or failed read is NEVER a head: `code` is set and the caller (preserve.mjs captureWork) fails closed on it
      async workerHead(task) { const r = await call('worker_git', 'worker_head', { task_id: task.task_id }); return r.ok ? { head_sha: r.body.head_sha } : { head_sha: null, code: r.code } },
      // Gamma closeout §3: the unpublished commits of the task worktree as a bundle (checked again by the caller, preserve.mjs captureWork, before it is stored and bound into a checkpoint). Gamma S8 (C3): the task
      // SCOPE travels with the request: the worker judges every commit of the range against it before anything is bundled
      async captureCommits(task) { const r = await call('worker_git', 'capture_commits', { task_id: task.task_id, scope: scopeOf(task) }); if (!r.ok) return { ok: false, code: r.code }; if (r.body.refused === true) return { ok: false, code: r.body.code }; return { ok: true, base_sha: r.body.base_sha, head_sha: r.body.head_sha, bundle: r.body.bundle_b64 === null ? null : Buffer.from(r.body.bundle_b64, 'base64') } },
      // Gamma S8 (R1/C1): the worker's custody inventory, and its re-measured confirmation that a worktree IS the checkpoint the controller holds
      async hostedWorktrees() { const r = await call('worker_git', 'hosted_worktrees', {}); return r.ok ? { ok: true, ...r.body } : { ok: false, code: r.code } },
      async confirmPreserved(task, p) {
        const preservation = { checkpoint_digest: p.checkpoint_digest ?? null, base_sha: p.base_sha, head_sha: p.head_sha ?? null, worker_head_sha: p.worker_head_sha ?? null, snapshot_digest: p.snapshot_digest ?? null, commits: p.commits ? { sha256: p.commits.sha256, bytes: p.commits.bytes } : null, scope: scopeOf(task) }
        const r = await call('worker_git', 'confirm_preserved', { task_id: task.task_id, preservation }); if (!r.ok) return { ok: false, code: r.code }
        return r.body.preserved === true ? { ok: true, fingerprint: r.body.fingerprint } : { ok: false, code: r.body.code }
      },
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
