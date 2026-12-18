// Developer Harness V3 (D3.4 remediation F2) — preserving a worker's UNCOMMITTED, scoped work as a verified checkpoint, on EVERY recoverable interruption.
//
// Two halves, so recovery can make the durable half atomic with the lease supersession:
//   captureWork()      async, filesystem-only: ask the git adapter for the uncommitted scoped files, PARTITION them (safe vs unsafe), write the safe subset as a snapshot directory.
//                      Leaves an orphan directory (harmless garbage) if the controller dies before persistCheckpoint(); never touches the ledger.
//   persistCheckpoint() synchronous, ledger-only: build + verify + mark the checkpoint. Safe to call inside a ledger transaction.
// Unsafe artifacts (credential-shaped names/content, out-of-scope paths, oversize, …) are QUARANTINED: recorded by path and problem code (never content), never restored, never silent.
import { randomUUID } from 'node:crypto'
import { buildCheckpoint, snapshotDirResolver, verifyCheckpoint } from './context-renewal.mjs'
import { createSnapshot, partitionFiles, readCommits, readSnapshotFiles, storeCommits } from './snapshot.mjs'
import { commitsBundleProblem } from './live/restore-artifact.mjs'

const SHA = /^[0-9a-f]{40}([0-9a-f]{24})?$/

/** @returns {Promise<{files:number, snapshot:{ref:string,digest:string}|null, quarantined:object[], workerHead:string|null, worktree:'present'|'missing'|'unknown', commits?:object|null, error?:string}>} */
export async function captureWork(e, taskId, lease = null, { commits = false } = {}) {
  const task = e.ledger.getTask(taskId); const g = e.adapters.git
  const failed = (error, worktree = 'unknown') => ({ files: 0, snapshot: null, quarantined: [], workerHead: null, worktree, error })
  // Gamma S8 (R2/C2): POSITIVE evidence only. The worktree state ('present' | 'missing': an EMPTY capture alone cannot tell a clean tree from a gone one) and the worker head must both be KNOWN; a refused, failed,
  // missing or malformed read is a capture ERROR — never "missing", never "no unpublished commits" — so nothing is superseded, discarded or reported preserved on the strength of it.
  let worktree; try { worktree = await g.worktreeState?.(task, lease) } catch { worktree = undefined }
  if (worktree !== 'present' && worktree !== 'missing') return failed('CAPTURE.WORKTREE_STATE_UNKNOWN')
  let wh; try { wh = await g.workerHead?.(task, lease) } catch { wh = undefined }
  if (!wh || typeof wh !== 'object' || wh.code !== undefined || !(wh.head_sha === null || SHA.test(wh.head_sha ?? ''))) return failed('CAPTURE.WORKER_HEAD_UNKNOWN', worktree)
  const workerHead = wh.head_sha
  if (worktree === 'missing' && workerHead !== null) return failed('CAPTURE.WORKER_STATE_INCONSISTENT', worktree)
  let raw = []
  try { raw = (await g.captureSnapshot(task, lease)) ?? [] } catch (err) { return failed(`CAPTURE.FAILED:${String(err?.message).slice(0, 60)}`, worktree) }
  if (worktree === 'missing' && raw.length) return failed('CAPTURE.WORKER_STATE_INCONSISTENT', worktree)
  const { safe, quarantined, unpreservable } = partitionFiles(raw, task.scope)
  // Gamma closeout §3: BEFORE an overlay is replaced (`commits: true`: recovery-supervisor.mjs replaceWorker, worker-custody.mjs preserveWorkerWide) the unpublished guest commits are preserved too — judged and
  // bundled by the worker, checked here (the task base as its only prerequisite, HEAD at the worker head), stored by address in the controller store and bound into the checkpoint. A failure is a capture ERROR,
  // so the old worker is kept intact, never replaced. Only the SIMULATED worker keeps its commits outside the overlay (no captureCommits): a live worker without it fails closed.
  let kept = null
  if (commits && workerHead !== null && typeof g.captureCommits !== 'function' && e.mode === 'live') return failed('CAPTURE.COMMITS_UNSUPPORTED', worktree)
  if (commits && workerHead !== null && typeof g.captureCommits === 'function') {
    let c; try { c = await g.captureCommits(task, lease) } catch (err) { c = { ok: false, code: String(err?.code ?? err?.message ?? 'COMMITS.CAPTURE_FAILED') } }
    const bad = !c?.ok ? `CAPTURE.COMMITS_FAILED:${String(c?.code).slice(0, 50)}` : c.head_sha !== workerHead ? 'CAPTURE.COMMITS_HEAD_MOVED' : commitsBundleProblem(c.bundle, { base_sha: task.base_sha, head_sha: workerHead })
    if (bad) return { files: 0, snapshot: null, quarantined, workerHead, worktree, error: bad.startsWith('CAPTURE.') ? bad : `CAPTURE.COMMITS_${bad.replace(/^BUNDLE\./, '')}` }
    const s = storeCommits(snapshotDirResolver(e.snapshotRoot), c.bundle); if (!s.ok) return { files: 0, snapshot: null, quarantined, workerHead, worktree, error: s.problems[0] }
    kept = { sha256: s.sha256, bytes: s.bytes, head_sha: workerHead }
  }
  // Legitimate work that cannot be snapshotted (oversize / too many files) is NOT discarded: the capture reports an ERROR, so nothing is torn down or reset on the strength of it.
  const tooBig = unpreservable.length ? `CAPTURE.UNPRESERVABLE_WORK:${unpreservable.length}` : null
  if (!safe.length) return { files: 0, snapshot: null, quarantined, workerHead, worktree, commits: kept, ...(tooBig ? { error: tooBig } : {}) }
  const ref = `snap-${randomUUID()}`
  const made = createSnapshot({ dir: snapshotDirResolver(e.snapshotRoot)(ref), base_sha: task.base_sha, head_sha: task.head_sha, files: safe, scope: task.scope })
  if (!made.ok) return { files: 0, snapshot: null, quarantined: [...quarantined, ...safe.map((f) => ({ path: f.path, problems: made.problems.slice(0, 3) }))], workerHead, worktree, error: made.problems[0] }
  return { files: safe.length, snapshot: { ref, digest: made.digest }, quarantined, workerHead, worktree, commits: kept, ...(tooBig ? { error: tooBig } : {}) }
}

/**
 * Gamma closeout §3: a checkpoint's OWN artifacts for a REPLACED worker, read back from the controller store and re-verified (the snapshot against its digest and the task scope; the commits bundle against its size,
 * digest and identity). Called by the live git adapter only when in-place restoration is unavailable. @returns {{ok:true, files:object[], commits:Buffer|null}|{ok:false, code:string}}
 */
export function restoreArtifacts(e, checkpoint) {
  const resolve = snapshotDirResolver(e.snapshotRoot); const t = e.ledger.getTask(checkpoint.task_id); const p = checkpoint.payload
  let files = []
  if (p.snapshot) { const dir = resolve(p.snapshot.ref); const r = dir ? readSnapshotFiles(dir, { scope: t.scope, expectedDigest: p.snapshot.digest }) : { ok: false }; if (!r.ok) return { ok: false, code: 'SNAPSHOT.REPLACEMENT_ARTIFACT_INVALID' }; files = r.files }
  let commits = null
  if (p.commits) { const c = readCommits(resolve, p.commits); if (!c.ok) return { ok: false, code: 'SNAPSHOT.REPLACEMENT_ARTIFACT_INVALID' }; commits = c.bundle }
  return { ok: true, files, commits }
}

/**
 * Persist a verified checkpoint for a capture. `force` records one even when there is nothing to snapshot (so an EMPTY tree supersedes an older snapshot — a reverted change must not be resurrected).
 * @returns {{ok:boolean, id?:string, problems?:string[], recorded:boolean}}
 */
export function persistCheckpoint(e, taskId, cap, { reason, stage, force = false, always = false, carry = false, notes = '' }) {
  const L = e.ledger; const resolve = snapshotDirResolver(e.snapshotRoot)
  if (cap.quarantined.length) L.recordRecovery(taskId, 'unsafe_artifacts_quarantined', { reason, artifacts: cap.quarantined.slice(0, 50).map((q) => ({ path: q.path, problems: q.problems })), count: cap.quarantined.length })
  // A FAILED or INCOMPLETE capture never becomes a (possibly empty) "verified" checkpoint: that would supersede a good older snapshot and license the caller to tear the worktree down.
  if (cap.error) { L.recordRecovery(taskId, 'uncommitted_work_not_preserved', { reason, problems: [cap.error] }); return { ok: false, problems: [cap.error], recorded: true } }
  const prior = L.latestCheckpoint(taskId); const hasPriorSnapshot = !!prior?.snapshot_ref
  // RECOVERY carry-forward: a recovery bumps the fencing epoch, which (by design) makes every earlier checkpoint stale — so when the worktree itself is gone, the last checkpoint's snapshot is carried into a
  // NEW checkpoint of this epoch, but only if that earlier checkpoint is otherwise still valid (same stage, head, plan, requirements and an intact snapshot).
  // Only when the capture says the worktree is GONE (not merely clean) and the worker's head is exactly where the old snapshot was taken (the snapshot sits on that head, not on a later commit).
  if (carry && !cap.snapshot && hasPriorSnapshot && cap.worktree === 'missing' && (prior.payload.worker_head_sha ?? null) === (cap.workerHead ?? null)) {
    const v = verifyCheckpoint(L, prior.checkpoint_id, { snapshotDir: resolve, stage })
    if (v.ok || v.problems.every((p) => p === 'CHECKPOINT.STALE_FENCING_TOKEN')) { cap = { ...cap, snapshot: { ref: prior.snapshot_ref, digest: prior.snapshot_digest }, commits: prior.payload.commits ?? null, files: 0 }; L.recordRecovery(taskId, 'checkpoint_carried_forward', { from: prior.checkpoint_id, snapshot: prior.snapshot_ref }) }
  }
  // Gamma closeout §3: a REPLACED worker's worktree is gone and so is its head; the prior checkpoint's preserved commits reproduce that head, so its snapshot AND its commits are carried into the new epoch the same way
  if (carry && !cap.snapshot && !cap.commits && prior?.payload?.commits && cap.worktree === 'missing' && prior.payload.commits.head_sha === prior.payload.worker_head_sha) {
    const v = verifyCheckpoint(L, prior.checkpoint_id, { snapshotDir: resolve, stage })
    if (v.ok || v.problems.every((p) => p === 'CHECKPOINT.STALE_FENCING_TOKEN')) { cap = { ...cap, snapshot: hasPriorSnapshot ? { ref: prior.snapshot_ref, digest: prior.snapshot_digest } : null, commits: prior.payload.commits, workerHead: prior.payload.worker_head_sha, files: 0 }; L.recordRecovery(taskId, 'checkpoint_carried_forward', { from: prior.checkpoint_id, snapshot: prior.snapshot_ref, commits: prior.payload.commits.sha256 }) }
  }
  // An EMPTY tree supersedes an older snapshot (`force`: a reverted change must not be resurrected) — but a worktree that is GONE reverted nothing: it never supersedes the checkpoint that still holds the work (Gamma §3)
  if (!always && !cap.snapshot && !cap.commits && !cap.quarantined.length && !(force && hasPriorSnapshot && cap.worktree !== 'missing')) return { ok: true, recorded: false }
  const cp = buildCheckpoint(L, taskId, { reason, snapshot: cap.snapshot, workerHead: cap.workerHead, stage, quarantined: cap.quarantined, notes, commits: cap.commits ?? null })
  const v = verifyCheckpoint(L, cp.id, { snapshotDir: resolve, stage })
  if (!v.ok) { L.recordRecovery(taskId, 'uncommitted_work_not_preserved', { reason, checkpoint: cp.id, problems: v.problems }); return { ok: false, id: cp.id, problems: v.problems, recorded: true } }
  L.markCheckpointVerified(cp.id); L.recordRecovery(taskId, 'uncommitted_work_preserved', { reason, checkpoint: cp.id, files: cap.files, quarantined: cap.quarantined.length })
  return { ok: true, id: cp.id, recorded: true }
}

/** Best-effort exit preservation for a session that ended without a deliverable. Never throws; the session is already verified stopped (tree quiescent). */
export async function preserveOnExit(e, taskId, { reason, stage, lease }) {
  try { const cap = await captureWork(e, taskId, lease); return persistCheckpoint(e, taskId, cap, { reason, stage, force: true }) } catch (err) { e.ledger.recordRecovery(taskId, 'uncommitted_work_not_preserved', { reason, error: String(err?.message).slice(0, 80) }); return { ok: false, recorded: false } }
}
