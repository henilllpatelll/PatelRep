// Developer Harness V3 (Milestone 1 package 1, doc 94) — THE MILESTONE TABLE. V3 is activated in three steps that build on each other: M1 autonomous development up to a verified staging preview, M2 merge after
// the owner's acceptance, M3 production after the owner's authorization. This module says, for every gate, credential role, contract action, evidence type, signed document, issuer operation and port operation,
// to which milestone it belongs. It is data plus pure decisions: no import, no I/O, no clock. It ACTIVATES nothing; an activation needs an owner-signed record and satisfied gates on top.
//   * MILESTONE_CEILING is the highest milestone this code can ever run. Whatever sits above it is refused whatever the register, the policy or a record says; raising it is a reviewed change of pinned code.
//   * every item has exactly ONE class. An item without a class, or a class without an item, is a table problem, and a table problem refuses (deny by default: an unknown name is never allowed).
//   * `owner` = only the owner does this: no ceiling ever allows it here. `capability` (gates only) = the gate blocks its own capability, never a milestone.

export const MILESTONES = Object.freeze(['M1', 'M2', 'M3'])
export const MILESTONE_CEILING = 'M1'
export const OWNER_ONLY = 'owner'
export const CAPABILITY = 'capability'

/** {M1: [names], ...} -> a frozen, prototype-free name -> class map; a name listed twice is a programming error and stops the import. */
const classes = (byClass) => {
  const out = Object.create(null)
  for (const [cls, names] of Object.entries(byClass)) for (const n of names) { if (n in out) throw new Error(`MILESTONE.DUPLICATE_CLASS:${n}`); out[n] = cls }
  return Object.freeze(out)
}

export const GATE_CLASS = classes({
  M1: ['G-FULL-WORKER', 'G-CRED-ISOLATION', 'G-EGRESS-FIREWALL', 'G-PROVIDER-AUTH', 'G-OWNER-AUTH', 'G-EXTRA-USAGE', 'G-V3-CI', 'G-NEIGHBOR-TEST', 'G-RESIDUALS', 'G-D33-FOLLOWUPS', 'G-V2-PROVENANCE-FETCH', 'G-TRUSTED-GIT',
    'G-CLI-EFFORT', 'G-TECH-SUSPENSION-STATE', 'G-LIFECYCLE-P6', 'G-LIFECYCLE-P9',
    'G-WORKER-ACCOUNT', 'G-ISSUER-KEYS', 'G-ISSUER-ACCOUNTS', 'G-ISSUER-INDEPENDENT-FACTS', 'G-ATTESTATION', 'G-INTENT-EVALUATOR', 'G-LIVE-ADAPTER', 'G-LIVE-RECOVERY-ADAPTERS', 'G-DELIVERY-AUTHORITY', 'G-REMOTE-READER',
    'G-PUBLISHER-CREDENTIAL', 'G-CONTROLLER-EXCLUSION', 'G-OWNER-SIGNER-IDENTITY', 'G-TELEGRAM-LIVE', 'G-BYPASS-ACTIVATION', 'G-OWNER-ACTION-EVIDENCE', 'G-RESTORE-SEAL-BOUNDARY'],
  M2: ['G-MERGER-CREDENTIAL', 'G-MERGE-STRATEGY-VERIFIED', 'G-MERGE-RELEASE-AUTHORITY', 'G-OWNER-ACCEPTANCE-CHECKPOINT'],
  M3: ['G-RELEASE-WORKFLOW-V3-MODE', 'G-RELEASER-CREDENTIAL', 'G-RECOVERY-CREDENTIAL', 'G-PRODUCTION-READER', 'G-DERIVED-TASK-AUTHORITY', 'G-RELEASE-RECOVERY-AUTHORITY', 'G-PRODUCTION-AUTHORIZATION-CHECKPOINT'],
  [CAPABILITY]: ['G-UNATTENDED-LONG-WAIT', 'G-LEDGER-FRESHNESS-WITNESS', 'G-PARALLEL-REASONING'],
})

/** Credential roles (orchestrator/live/custody.mjs ROLE_ACCOUNTS): the class goes by role, not by the name of an action. */
export const ROLE_CLASS = classes({
  M1: ['worker_supervisor', 'review_supervisor', 'delivery_verifier', 'publisher', 'notifier', 'controller', 'acceptance_client',
    'issuer_tests', 'issuer_independent_review', 'issuer_security_review', 'issuer_generation', 'issuer_restore_admission', 'issuer_revocation', 'issuer_task_ingress', 'issuer_trusted_publisher'],
  M2: ['merge'],
  M3: ['production_release', 'production_recovery'],
})

/** Contract actions of class allowed / safeguarded, except `access_credential` (decided per identity below). A `prohibited` action has no class: it is refused under every ceiling. */
export const ACTION_CLASS = classes({
  M1: ['read_repository', 'edit_files_in_task_worktree', 'commit_to_task_branch', 'run_local_checks', 'checkpoint_task', 'queue_task', 'send_notification', 'cleanup_task_owned_resources', 'accept_evidence', 'launch_claude_session',
    'start_bypass_permissions_session', 'publish_candidate_branch', 'open_draft_pull_request', 'update_pull_request_metadata', 'mark_pull_request_ready', 'rerun_ci_jobs', 'dispatch_staging_candidate', 'verify_delivery_eligibility'],
  M2: ['merge_pull_request'],
  M3: ['production_release', 'production_recovery'],
  [OWNER_ONLY]: ['promote_policy'],
})
export const CREDENTIAL_ACTION = 'access_credential'
export const CREDENTIAL_IDENTITY_CLASS = classes({ M1: ['trusted_publisher', 'delivery_verifier'], M2: ['merger'], M3: ['production_releaser', 'recovery'] })

export const EVIDENCE_CLASS = classes({
  M1: ['task_authority', 'test_results', 'independent_review', 'security_review', 'publication_receipt', 'ci_gate', 'staging_gate', 'delivery_verification', 'isolation_attestation', 'ci_failure_diagnosis', 'staging_admission', 'owner_decision'],
  M2: ['merge_receipt'],
  M3: ['release_decision', 'release_admission', 'release_receipt', 'recovery_admission', 'recovery_receipt', 'production_verification'],
  [OWNER_ONLY]: ['policy_promotion_approval'],
})
/** Signed release documents, by the short name in their signing domain (`patelrep-developer-harness-v3-<name>\n`). */
export const DOCUMENT_CLASS = classes({ M2: ['merge-receipt'], M3: ['release-decision', 'release-admission', 'release-receipt', 'production-verification', 'recovery-admission', 'recovery-receipt'] })

/** Operations of the reader and of the other issuers (issuer-core OPS, delivery-issuer DELIVERY_OPS and EXTENSION_GRANTS). Observing production is M3 although it only signs an observation. */
export const ISSUER_OPERATION_CLASS = classes({
  M1: ['issue_test_results', 'issue_review', 'issue_isolation_attestation', 'observe_intent', 'observe_delivery', 'observe_main', 'ci_failure_details', 'staging_failure_details', 'issue_ci_gate',
    'issue_ci_failure_diagnosis', 'issue_staging_admission', 'issue_staging_gate', 'issue_delivery_verification', 'issue_publication_receipt', 'issue_task_authority', 'observe_restore_seal', 'observe_ledger_checkpoint'],
  M2: ['issue_merge_receipt', 'observe_merge_strategy'], // only the merge controller (M2) asks for it, and its gate G-MERGE-STRATEGY-VERIFIED is M2 as well
  M3: ['issue_release_decision', 'issue_release_admission', 'issue_release_receipt', 'issue_production_verification', 'issue_recovery_admission', 'issue_recovery_receipt', 'observe_production', 'observe_merge_order'],
})

/** Port operations (adapter-ports.mjs LIVE_PORTS), one map per port. */
export const PORT_OPERATION_CLASS = Object.freeze(Object.assign(Object.create(null), {
  session_execution: classes({ M1: ['start_session', 'renew_context', 'checkpoint', 'stop_session', 'run_unit', 'session_notes', 'put_prompt_chunk'] }),
  review_execution: classes({ M1: ['run_review_unit', 'terminate_review', 'put_prompt_chunk'] }),
  worker_lifecycle: classes({ M1: ['ensure_worker', 'worker_attestation', 'worker_liveness', 'terminate_session', 'cleanup_guest', 'verify_no_worker_processes', 'stop_worker', 'verify_golden', 'rebuild_golden_candidate', 'reprovision_overlay'] }),
  worker_git: classes({ M1: ['prepare_worktree', 'worktree_state', 'worker_head', 'capture_snapshot', 'capture_commits', 'confirm_preserved', 'hosted_worktrees', 'put_restore_chunk', 'restore_replacement', 'derive_candidate', 'tree_digest_after_review'] }),
  worker_tests: classes({ M1: ['run_tests', 'verify_tests_stopped', 'test_units', 'run_test_unit'] }),
  owner_notifier: classes({ M1: ['send_notice'] }),
  remote_reader: classes({ M1: ['read_view', 'read_job_log'] }),
  publisher: classes({ M1: ['push_ref', 'create_pull', 'update_pull', 'mark_ready', 'rerun_failed_jobs', 'dispatch_staging'] }),
  ci_observer: classes({ M1: ['read_checks', 'read_run_attempt', 'read_jobs'] }),
  staging_observer: classes({ M1: ['read_staging_runs', 'read_candidate_context'] }),
  merger: classes({ M2: ['merge_pull'] }),
  release_range: classes({ M1: ['read_main'], M3: ['read_commits'] }), // read_main serves the acceptance of G-REMOTE-READER
  releaser: classes({ M3: ['dispatch_workflow'] }),
  recovery: classes({ M3: ['dispatch_workflow'] }),
  production_reader: classes({ M3: ['read_runs', 'read_artifacts', 'read_runtime'] }),
  backup_restore: classes({ M1: ['create_backup', 'verify_backup', 'restore_backup'] }), // restore_backup stays behind its capability gate (G-LEDGER-FRESHNESS-WITNESS)
  evidence_capture: classes({ M1: ['capture_evidence'] }),
  maintenance_shutdown: classes({ M1: ['maintenance_tick', 'shutdown'] }),
}))

const TABLES = Object.freeze(Object.assign(Object.create(null), { gate: GATE_CLASS, role: ROLE_CLASS, action: ACTION_CLASS, credential: CREDENTIAL_IDENTITY_CLASS, evidence: EVIDENCE_CLASS, document: DOCUMENT_CLASS, issuer_operation: ISSUER_OPERATION_CLASS }))
const own = (o, k) => (o !== undefined && o !== null && typeof k === 'string' && Object.hasOwn(o, k) ? o[k] : null)

/** @returns {string|null} the class of one item, null when it has none (or the kind is unknown). A port operation is `classOf('port', portId, op)`. */
export const classOf = (kind, name, sub) => (kind === 'port' ? own(own(PORT_OPERATION_CLASS, name), sub) : own(own(TABLES, kind), name))

/** The pure rule: is `cls` a milestone at or below `ceiling`? `owner`, `capability`, null and every unknown value are not. */
export function withinCeiling(cls, ceiling) {
  const c = MILESTONES.indexOf(cls); const top = MILESTONES.indexOf(ceiling)
  return c >= 0 && top >= 0 && c <= top
}
/** THE runtime decision, always against MILESTONE_CEILING (no caller names another one): may this code ever do this? */
export const ceilingAllows = (kind, name, sub) => withinCeiling(classOf(kind, name, sub), MILESTONE_CEILING)
/** `action` for `identity`: opening a credential goes by the identity that opens it, everything else by the action. */
export const ceilingAllowsAction = (action, identity) => (action === CREDENTIAL_ACTION ? ceilingAllows('credential', identity) : ceilingAllows('action', action))
const isObject = (x) => x !== null && typeof x === 'object' && !Array.isArray(x)
/**
 * What the contract of a policy would GRANT above the ceiling (doc 94 D6): a provisioned role, an enabled action, forward fixes. ONE rule for the live authority, the policy builder and the signing tool. What a contract only
 * DECLARES above it (actions, evidence types, credential scopes, the pins of all ports) stays allowed: the reviewed contract declares all of it. An unknown role or action has no class and is a problem; so is
 * `access_credential`, which has no class as an action, because one entry would open it for every identity. A member that cannot be read is a problem too, never "nothing found". Without live_authority only the actions are asked.
 * @param {object} contract  @returns {string[]} problems, empty = within the ceiling
 */
export function policyCeilingProblems(contract) {
  const p = []; const shown = (x) => (typeof x === 'string' ? x.slice(0, 60) : typeof x); const c = isObject(contract) ? contract : { live_authority: null }; const la = c.live_authority
  if (la !== undefined) {
    const roles = isObject(la) && isObject(la.accounts) ? la.accounts.roles : null
    if (isObject(roles)) { for (const r of Object.keys(roles)) if (!ceilingAllows('role', r)) p.push(`POLICY.ROLE_ABOVE_CEILING:${shown(r)}`) } else p.push('POLICY.CEILING_UNREADABLE:accounts')
  }
  const active = isObject(c.activation) ? c.activation.active_actions : null
  if (Array.isArray(active)) { for (const a of active) if (!ceilingAllows('action', a)) p.push(`POLICY.ACTION_ABOVE_CEILING:${shown(a)}`) } else p.push('POLICY.CEILING_UNREADABLE:activation')
  if (la !== undefined && !(isObject(la) && isObject(la.derived_tasks) && la.derived_tasks.enabled === false)) p.push('POLICY.DERIVED_TASKS_ABOVE_CEILING')
  return [...new Set(p)]
}
/** The class of a signing domain `patelrep-developer-harness-v3-<name>\n` of a release document; null for every other domain. */
export function documentClassOfDomain(domain) {
  const m = typeof domain === 'string' ? /^patelrep-developer-harness-v3-([a-z-]{1,60})\n$/.exec(domain) : null
  return m ? classOf('document', m[1]) : null
}
/** The milestone from which a port exists: the lowest class of its operations; null for an unknown port. */
export function portMilestone(portId) {
  const ops = own(PORT_OPERATION_CLASS, portId); if (ops === null) return null
  const ranks = Object.values(ops).map((c) => MILESTONES.indexOf(c)); return ranks.length && ranks.every((r) => r >= 0) ? MILESTONES[Math.min(...ranks)] : null
}
/** The ports this code may mint. */
export const portsWithinCeiling = () => Object.keys(PORT_OPERATION_CLASS).filter((id) => withinCeiling(portMilestone(id), MILESTONE_CEILING))
/** The gates of one milestone (capability gates belong to none). */
export const gatesOf = (milestone) => (MILESTONES.includes(milestone) ? Object.keys(GATE_CLASS).filter((id) => GATE_CLASS[id] === milestone) : [])
/** The milestones that must be active for `milestone`: itself and everything below it; [] for an unknown one. */
export const milestonesUpTo = (milestone) => MILESTONES.slice(0, MILESTONES.indexOf(milestone) + 1)

/**
 * The table against the real inventory of one kind. @param {string} kind  @param {string[]} names  the names that exist  @param {string} [portId]  with kind `port`: the port whose operations `names` are (without it: the ports)
 * @returns {string[]} problems, empty = every item has one class and every class has its item
 */
export function tableProblems(kind, names, portId) {
  const table = kind === 'port' ? (portId === undefined ? PORT_OPERATION_CLASS : own(PORT_OPERATION_CLASS, portId)) : own(TABLES, kind)
  if (table === null || !Array.isArray(names)) return [`MILESTONE.TABLE_UNKNOWN:${String(kind).slice(0, 30)}`]
  const label = portId === undefined ? kind : `${kind}.${String(portId).slice(0, 40)}`
  return [...names.filter((n) => !Object.hasOwn(table, n)).map((n) => `MILESTONE.UNCLASSIFIED:${label}:${String(n).slice(0, 60)}`),
    ...Object.keys(table).filter((n) => !names.includes(n)).map((n) => `MILESTONE.CLASS_WITHOUT_ITEM:${label}:${n}`)]
}
