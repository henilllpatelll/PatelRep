// Gamma recovery continuity test support (never imported by production code) — the SIMULATED worker's `worker_git.prepare_worktree` for the fake supervisor ports of the live-assembly suites (v3c, v3f), which
// run the LIVE engine adapters over the simulated world. A null reference prepares as before; a checkpoint reference is answered the way transports/supervisor/supervisor-handlers.mjs restoreInPlace answers it
// for a real guest: the worktree must be present and on the referenced worker head, its uncommitted SAFE set (orchestrator/snapshot.mjs partition and digest, the same rules) must have exactly the referenced
// snapshot digest, and only then does it converge to the committed tree plus exactly the kept files. Every refusal happens before any change.
import { partitionFiles, snapshotDigestOf } from '../../orchestrator/snapshot.mjs'
import { wipe, writeFileTree, wtDir } from '../../orchestrator/sim/sim-world.mjs'

/** @param {{adapters:object, ledger:object, worldDir:string}} sim  @param {{task_id:string, snapshot_ref:object|null, readonly:boolean}} a */
export async function simPrepareWorktree({ adapters: A, ledger: L, worldDir }, a) {
  const task = L.getTask(a.task_id)
  const answer = (r) => (r.ok ? { ok: true, head_sha: r.head_sha, base_sha: r.base_sha, tree_digest: r.tree_digest, snapshot_digest: r.snapshot_digest } : { ok: false, code: r.code })
  if (a.snapshot_ref === null) return answer(await A.git.prepareWorktree(task, { snapshotDir: null, readonly: a.readonly }))
  const ref = a.snapshot_ref
  if ((await A.git.worktreeState(task)) !== 'present') return { ok: false, code: 'SNAPSHOT.WORKTREE_MISSING' }
  if (L.currentBase(task.task_id) !== ref.base_sha) return { ok: false, code: 'SNAPSHOT.BASE_MISMATCH' }
  if (((await A.git.workerHead(task)).head_sha ?? null) !== ref.worker_head_sha) return { ok: false, code: 'SNAPSHOT.HEAD_MISMATCH' }
  const part = partitionFiles(await A.git.captureSnapshot(task), ref.scope)
  if (part.unpreservable.length) return { ok: false, code: 'SNAPSHOT.UNPRESERVABLE_WORK' }
  const d = snapshotDigestOf({ base_sha: ref.base_sha, head_sha: ref.head_sha, files: part.safe, scope: ref.scope })
  if (!d.ok || d.digest !== ref.snapshot_digest) return { ok: false, code: 'SNAPSHOT.WORKTREE_MISMATCH' }
  const kept = part.safe.map((f) => ({ path: f.path, content: Buffer.from(f.content) }))
  wipe(wtDir(worldDir, task.task_id)); const r = await A.git.prepareWorktree(task, { snapshotDir: null, readonly: false }); if (!r.ok) return answer(r) // the committed tree
  writeFileTree(wtDir(worldDir, task.task_id), kept) // plus exactly the kept files
  return { ...answer(r), snapshot_digest: d.digest, checkpoint_digest: ref.checkpoint_digest }
}
