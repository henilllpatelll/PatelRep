// Developer Harness V3 (V3 activation WP-E1) — the PORT TRANSPORT TABLE: for each of the live ports (adapter-ports.mjs LIVE_PORTS), which account service answers it, where its endpoint handle comes from, which
// transport module kind builds it and how long one call may take. Pure data derived from LIVE_PORTS and custody.mjs ROLE_ACCOUNTS (a port added there without a row here fails the table test).
// Also the SUPERVISOR HANDLER PLAN: what the worker supervisor service (inside the dh3-worker account / isolated VM boundary) must implement for every operation of the five supervisor ports, mapped to the existing
// D3.3 local-infrastructure functions where they exist, with the remaining gaps named. It is a plan (data), not an implementation of VM internals.
import { LIVE_PORTS } from '../orchestrator/live/adapter-ports.mjs'
import { ROLE_ACCOUNTS } from '../orchestrator/live/custody.mjs'

/** role -> the account service that answers it */
export const SERVICE_OF_ROLE = Object.freeze({ worker_supervisor: 'worker_supervisor', review_supervisor: 'review_supervisor', delivery_verifier: 'reader', publisher: 'publisher', merge: 'merger', production_release: 'releaser', production_recovery: 'recovery', notifier: 'notifier', controller: 'controller_local' })
/** controller-local ports: their transport is a pinned module exporting a factory over controller-local dependencies (no IPC, no other account) */
export const LOCAL_PORT_EXPORTS = Object.freeze({ backup_restore: 'createLedgerRecoveryTransport', maintenance_shutdown: 'createMaintenanceShutdownTransport' })
const MIN = 60_000
/** per-port call ceilings: a work unit may run 30 minutes (ENGINE_DEFAULTS lease 35 min); VM lifecycle and git operations are bounded below that; GitHub reads/writes and notices are short */
const TIMEOUT_MS = Object.freeze({ session_execution: 35 * MIN, review_execution: 35 * MIN, worker_tests: 35 * MIN, worker_lifecycle: 20 * MIN, worker_git: 10 * MIN, owner_notifier: 1 * MIN, backup_restore: 10 * MIN, maintenance_shutdown: 5 * MIN })
const DEFAULT_TIMEOUT_MS = 2 * MIN

export const PORT_TRANSPORT_TABLE = Object.freeze(Object.fromEntries(Object.entries(LIVE_PORTS).map(([id, p]) => {
  const local = p.role === 'controller'
  return [id, Object.freeze({ role: p.role, account: ROLE_ACCOUNTS[p.role], service: SERVICE_OF_ROLE[p.role], kind: local ? 'local' : 'ipc', handle: local ? 'controller_local' : `provisioning.roles.${p.role}.handle_id`,
    export: local ? LOCAL_PORT_EXPORTS[id] ?? null : 'createPortTransport', timeoutMs: TIMEOUT_MS[id] ?? DEFAULT_TIMEOUT_MS })]
})))

const d33 = (fn) => `runtime/vm-controller.mjs ${fn}`
const H = 'transports/supervisor/supervisor-handlers.mjs'
const JOB = 'native job (orchestrator/exclusion/native-helper-driver.mjs startNativeJob, policy job pin)'
/**
 * supervisor port -> op -> {handler, maps_to, gap}. Gamma E-6 (AC-6): every operation of the five supervisor ports has exactly one IMPLEMENTED handler (`handler`, in transports/supervisor/supervisor-handlers.mjs, served by
 * transports/supervisor/supervisor-service.mjs over the real backend transports/supervisor/vm-backend.mjs); `maps_to` names the existing D3.3 / reviewed functions it uses; `gap` is null or a STATED residual
 * (never an unimplemented handler). Live behaviour on the owner-provisioned worker is acceptance evidence (G-LIVE-ADAPTER / G-LIVE-RECOVERY-ADAPTERS), not something this table claims.
 */
export const SUPERVISOR_HANDLER_PLAN = Object.freeze({
  session_execution: Object.freeze({
    start_session: { handler: `${H} session_execution.start_session`, maps_to: 'session record bound to (task, execution, generation, VM instance); fresh context id', gap: null },
    renew_context: { handler: `${H} session_execution.renew_context`, maps_to: 'fresh context id (a review execution never renews)', gap: null },
    checkpoint: { handler: `${H} session_execution.checkpoint`, maps_to: 'guest HEAD + working-state tree through a scratch index (git read-tree / add -A / write-tree)', gap: null },
    stop_session: { handler: `${H} session_execution.stop_session`, maps_to: `${JOB} terminate / wait-empty of dh3-exec-<execution_id> + ${d33('killWorkerProcesses')}`, gap: null },
    run_unit: { handler: `${H} session_execution.run_unit`, maps_to: `runtime/launcher.mjs runSession + buildWorkerEnvironment (planSession argv, launch invariants re-checked) in ${JOB} dh3-exec-<execution_id>; prompt artifacts (prompt-artifact.mjs)`, gap: null },
    session_notes: { handler: `${H} session_execution.session_notes`, maps_to: 'guest notes file of the execution, bounded and sanitized', gap: null },
    put_prompt_chunk: { handler: `${H} session_execution.put_prompt_chunk`, maps_to: 'orchestrator/live/prompt-artifact.mjs PromptArtifactAssembler (supervisor side, single use, digest-verified)', gap: null },
  }),
  review_execution: Object.freeze({
    run_review_unit: { handler: `${H} review_execution.run_review_unit`, maps_to: `runtime/launcher.mjs runSession in ${JOB}; read-only proof = HEAD and working-state tree equal before and after; a context never used by the task`, gap: null },
    terminate_review: { handler: `${H} review_execution.terminate_review`, maps_to: `${JOB} proof of the review execution's job + guest cleanup`, gap: null },
    put_prompt_chunk: { handler: `${H} review_execution.put_prompt_chunk`, maps_to: 'orchestrator/live/prompt-artifact.mjs PromptArtifactAssembler (shared assembler of the supervisor process)', gap: null },
  }),
  worker_lifecycle: Object.freeze({
    ensure_worker: { handler: `${H} worker_lifecycle.ensure_worker`, maps_to: `VM in ${JOB} dh3-worker-vm (vm-backend start: runtime/qemu-args.mjs buildQemuArgs) after the sealed golden is verified; bounded starts per task`, gap: null },
    worker_attestation: { handler: `${H} worker_lifecycle.worker_attestation`, maps_to: 'one attestation over the WORKER_PIN_FIELDS: provisioned account, verified golden digest, isolation acceptance, egress policy, managed settings digest, re-hashed job helper, CLI version, enforced launch invariants', gap: null },
    worker_liveness: { handler: `${H} worker_lifecycle.worker_liveness`, maps_to: `${d33('readVmRecord')} + ${d33('liveness')} (d33-adapters worker.liveness)`, gap: null },
    terminate_session: { handler: `${H} worker_lifecycle.terminate_session`, maps_to: `${JOB} terminate / wait-empty of dh3-exec-<execution_id>, proof bound by job id (INT-04)`, gap: null },
    cleanup_guest: { handler: `${H} worker_lifecycle.cleanup_guest`, maps_to: `${d33('killWorkerProcesses')} (d33-adapters worker.cleanupGuest)`, gap: null },
    verify_no_worker_processes: { handler: `${H} worker_lifecycle.verify_no_worker_processes`, maps_to: 'no live session / test job and no guest `worker` process', gap: null },
    stop_worker: { handler: `${H} worker_lifecycle.stop_worker`, maps_to: `guest poweroff, then ${JOB} terminate of dh3-worker-vm: the native proof, never a liveness re-query`, gap: null },
    verify_golden: { handler: `${H} worker_lifecycle.verify_golden`, maps_to: 'golden image digest recomputed now vs the sealed record; read-only attribute', gap: null },
    rebuild_golden_candidate: { handler: `${H} worker_lifecycle.rebuild_golden_candidate`, maps_to: 'owner-run provision pipeline (vm-backend candidateBuilder); the candidate is re-hashed and never the sealed golden', gap: null },
    reprovision_overlay: { handler: `${H} worker_lifecycle.reprovision_overlay`, maps_to: `only after a host-proven stop (INT-04) and a golden digest equal to the sealed one and the request: ${d33('createOverlay')}`, gap: null },
  }),
  worker_git: Object.freeze({
    prepare_worktree: { handler: `${H} worker_git.prepare_worktree`, maps_to: 'guest task repository cloned from the mirror at main (refs/dh3/base), reset to the task HEAD; a checkpoint reference is restored BY VERIFICATION IN PLACE (attested instance, proven termination, base + worker head, the safe set\'s snapshot digest, a convergence that never touches a checkpointed file); trusted-git HARDENING on every command; a guest worktree that is GONE (a replaced worker) is answered SNAPSHOT.WORKTREE_MISSING and is then restored ONLY through restore_replacement (Gamma closeout §3); a worktree that is present but is not the checkpoint is refused (a restore incident: fallback, recorded)', gap: null },
    worktree_state: { handler: `${H} worker_git.worktree_state`, maps_to: 'git rev-parse --is-inside-work-tree', gap: null },
    worker_head: { handler: `${H} worker_git.worker_head`, maps_to: 'git rev-parse HEAD (null while HEAD is the task base)', gap: null },
    capture_snapshot: { handler: `${H} worker_git.capture_snapshot`, maps_to: 'git diff --name-only HEAD + ls-files -o (uncommitted against the task HEAD, staged or not); regular files only, bounded count and bytes, path-checked', gap: null },
    capture_commits: { handler: `${H} worker_git.capture_commits`, maps_to: 'every commit of base..HEAD judged in the worker first (paths vs the task scope, credential names, modes; every introduced blob and commit object vs the credential content rules; bounded), then git bundle create HEAD ^refs/dh3/base sized in the guest before it is read, checked host-side (checkBundleBytes + the base as its only prerequisite, HEAD at the worker head), bounded at 2 MiB', gap: 'a larger bundle (COMMITS.TOO_LARGE) or an unsafe history (COMMITS.HISTORY_UNSAFE) is refused: the preservation fails and the worker is kept INTACT (custody journal: no boot or reprovision over it), never replaced, the history never rewritten' },
    confirm_preserved: { handler: `${H} worker_git.confirm_preserved`, maps_to: 'Gamma S8: the worktree re-measured now (verified instance, quiescent: base, worker head, the safe set\'s snapshot digest under the scope) against the checkpoint the controller holds; equal = PRESERVED in the worker custody journal (transports/supervisor/worker-custody.mjs), any later write dirties it', gap: null },
    hosted_worktrees: { handler: `${H} worker_git.hosted_worktrees`, maps_to: 'Gamma S8: the worker custody journal inventory (task ids, dirty / preserved, the ended instance\'s unpreserved tasks); no content', gap: null },
    put_restore_chunk: { handler: `${H} worker_git.put_restore_chunk`, maps_to: 'one chunk of ONE digest-addressed restore package for (task, checkpoint) in memory (orchestrator/live/restore-artifact.mjs RestorePackageAssembler); nothing reaches the guest', gap: null },
    restore_replacement: { handler: `${H} worker_git.restore_replacement`, maps_to: 'ONLY into a worker whose task worktree is gone: the attested replacement instance, proven termination, the package\'s files = the safe set of the scope with the checkpoint\'s snapshot digest, the bundle = the checkpoint\'s (base..worker head, fsck-indexed); built in the supervisor\'s own staging directory, judged, moved into place in one step, judged again', gap: null },
    derive_candidate: { handler: `${H} worker_git.derive_candidate`, maps_to: 'git diff --raw / --binary (the authority/git-facts.mjs forms) + guest bundle checked host-side (runtime/artifact-transfer.mjs checkBundleBytes)', gap: null },
    tree_digest_after_review: { handler: `${H} worker_git.tree_digest_after_review`, maps_to: 'working-state tree through a scratch index', gap: null },
  }),
  worker_tests: Object.freeze({
    run_tests: { handler: `${H} worker_tests.run_tests`, maps_to: `every unit of the owner-configured allowlisted test plan, each in its own ${JOB}; bounded summary and counts`, gap: null },
    verify_tests_stopped: { handler: `${H} worker_tests.verify_tests_stopped`, maps_to: 'last unit job proven empty, nothing running, guest clean', gap: null },
    test_units: { handler: `${H} worker_tests.test_units`, maps_to: 'the allowlisted test plan units (owner configuration, never candidate-controlled)', gap: null },
    run_test_unit: { handler: `${H} worker_tests.run_test_unit`, maps_to: `one unit in its own ${JOB}; node:test counts; reaper {job_verified, guest_clean}`, gap: null },
  }),
})
