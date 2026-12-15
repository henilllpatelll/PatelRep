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
/** supervisor port -> op -> {maps_to: existing D3.3 function(s) or null, gap: what is still missing or null}. Every operation of the five supervisor ports has exactly one entry (table test). */
export const SUPERVISOR_HANDLER_PLAN = Object.freeze({
  session_execution: Object.freeze({
    start_session: { maps_to: 'runtime/launcher.mjs buildTrustedLaunch + guestSessionCommand (planSession in orchestrator/d33-adapters.mjs)', gap: 'per-session native job (dh3-exec-<execution_id>, WP-C helper) and session record' },
    renew_context: { maps_to: 'runtime/launcher.mjs runSession (fresh context)', gap: 'context id / freshness report in the unit answer' },
    checkpoint: { maps_to: null, gap: 'guest worktree checkpoint capture over the supervisor channel' },
    stop_session: { maps_to: null, gap: 'terminate the session job and return the native job proof (WP-C)' },
    run_unit: { maps_to: 'runtime/launcher.mjs runSession + runtime/session-telemetry.mjs createTelemetry/feedLine', gap: 'unit framing, prompt artifact transfer > 48 KB (WP-F), session block {execution_id, context_id, fresh, readonly}' },
    session_notes: { maps_to: null, gap: 'read the session notes file of the execution (bounded, sanitized)' },
    put_prompt_chunk: { maps_to: 'orchestrator/live/prompt-artifact.mjs PromptArtifactAssembler (WP-F, supervisor side)', gap: 'per-execution chunk store in the supervisor account; digest confirmed back as prompt_sha256' },
  }),
  review_execution: Object.freeze({
    run_review_unit: { maps_to: 'runtime/launcher.mjs runSession (read-only worktree)', gap: 'read-only proof of the review worktree and a context never used by the task' },
    terminate_review: { maps_to: null, gap: 'terminate the review session job with a native job proof (WP-C)' },
    put_prompt_chunk: { maps_to: 'orchestrator/live/prompt-artifact.mjs PromptArtifactAssembler (WP-F, supervisor side)', gap: 'per-execution chunk store in the supervisor account; digest confirmed back as prompt_sha256' },
  }),
  worker_lifecycle: Object.freeze({
    ensure_worker: { maps_to: `${d33('startVm')} + waitForSsh (dh3 start)`, gap: 'owner admission inputs (worker pin, isolation acceptance) and the bounded replacement policy' },
    worker_attestation: { maps_to: 'runtime/launcher.mjs verifyEffectiveSettings + verifyBinary/parseBinaryFacts', gap: 'one attestation document over image, managed settings, egress policy, isolation acceptance and helper digests (worker-admission.mjs WORKER_PIN_FIELDS)' },
    worker_liveness: { maps_to: `${d33('readVmRecord')} + ${d33('liveness')} (d33-adapters worker.liveness)`, gap: null },
    terminate_session: { maps_to: null, gap: 'native job helper (WP-C): terminate + wait-empty of dh3-exec-<execution_id>, proof bound by job id (INT-04)' },
    cleanup_guest: { maps_to: `${d33('killWorkerProcesses')} (d33-adapters worker.cleanupGuest)`, gap: null },
    verify_no_worker_processes: { maps_to: `${d33('identifyProcesses')} (d33-adapters workerProcessesGone probe)`, gap: 'the probe is injected today; wire identifyProcesses as the verifying probe' },
    stop_worker: { maps_to: `${d33('stopVm')} + ${d33('liveness')} (d33-adapters worker.stopWorker)`, gap: 'native job proof of the VM job dh3-worker-vm (WP-C); a liveness re-query alone is not a proof' },
    verify_golden: { maps_to: `${d33('qemuImg')} (image facts)`, gap: 'sealed golden digest record and read-only verification' },
    rebuild_golden_candidate: { maps_to: 'dh3 provision pipeline (bin/dh3.mjs provision)', gap: 'reproducible candidate build with verified inputs; never replaces the sealed golden by itself' },
    reprovision_overlay: { maps_to: 'dh3 provision pipeline (overlay from the sealed golden)', gap: 'host-proven stop of the old worker first (INT-04, controller side) and a fresh overlay bound to the verified golden digest' },
  }),
  worker_git: Object.freeze({
    prepare_worktree: { maps_to: null, gap: 'guest worktree preparation at the task base (snapshot restore by reference)' },
    worktree_state: { maps_to: null, gap: 'guest git status summary' },
    worker_head: { maps_to: null, gap: 'guest HEAD read' },
    capture_snapshot: { maps_to: null, gap: 'bounded, path-checked snapshot of uncommitted files (live-schemas capture_snapshot)' },
    derive_candidate: { maps_to: 'runtime/artifact-transfer.mjs importBundle/checkBundleBytes (bundle transfer)', gap: 'guest bundle creation and host-side import over the supervisor channel' },
    tree_digest_after_review: { maps_to: null, gap: 'guest tree digest after a read-only review' },
  }),
  worker_tests: Object.freeze({
    run_tests: { maps_to: `${d33('sshExec')} + runtime/resource-governor.mjs planTestExecution`, gap: 'test command allowlist and bounded result summary' },
    verify_tests_stopped: { maps_to: `${d33('identifyProcesses')}`, gap: 'test process tree under its own native job (WP-C)' },
    test_units: { maps_to: null, gap: 'unit enumeration of the task test plan' },
    run_test_unit: { maps_to: `${d33('sshExec')}`, gap: 'per-unit job, reaper report and counts' },
  }),
})
