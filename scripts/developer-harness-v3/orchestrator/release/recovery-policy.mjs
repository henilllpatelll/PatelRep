// Developer Harness V3 (D3.7-F) — DETERMINISTIC failure classification and recovery-strategy selection. Pure: no model, no clock, no I/O. It runs BEFORE any reasoning token could
// be spent: only a genuine code defect (a forward fix) ever reaches an implementer, and only through a normal, fully re-verified corrective task.
//
// Lowest-cost SAFE action first: re-observe / wait < retry a release that provably never touched production < observe the EXISTING automatic rollback < a V3 rollback through the
// existing rollback workflow (P10) < a forward fix < suspend. A rollback is never chosen over a database change (no reverse migration, no migration repair, ever), never twice to the
// same target in a day (circuit breaker), and never while another production run is active. A security incident or invalid credentials stop automation at once (owner).
export const FAILURE_CLASSES = Object.freeze(['temporary_infrastructure', 'rate_limited', 'provider_outage', 'credentials_invalid', 'ci_failure', 'staging_failure', 'merge_conflict', 'release_workflow_refused',
  'deployment_failure', 'database_incompatibility', 'runtime_version_mismatch', 'smoke_failure', 'post_release_regression', 'security_incident', 'unknown_remote_state'])
export const STRATEGIES = Object.freeze(['reobserve', 'wait_provider', 'retry_release', 'observe_existing_rollback', 'dispatch_rollback', 'forward_fix', 'suspend', 'owner_blocker'])

/**
 * @param {{code?:string|null, production?:object|null}} f  `code`: the refusal / error / verification code; `production`: the reader-signed observe_production details for the release.
 * @returns {{class:string, rollback_class:boolean}}
 */
export function classifyFailure({ code = null, production = null }) {
  const c = String(code ?? '')
  if (/SECURITY|COMPROMIS|CREDENTIAL_LEAK/.test(c)) return { class: 'security_incident', rollback_class: false }
  if (/RATE_LIMITED/.test(c)) return { class: 'rate_limited', rollback_class: false }
  if (/UNAUTHENTICATED|CREDENTIAL_SCOPE|BAD_CREDENTIAL/.test(c)) return { class: 'credentials_invalid', rollback_class: false }
  if (/UNREACHABLE|UNAVAILABLE|ECONN|ETIMEDOUT|NETWORK_TIMEOUT/.test(c)) return { class: 'provider_outage', rollback_class: false }
  if (/MERGE_CONFLICT|BRANCH_NOT_UP_TO_DATE/.test(c)) return { class: 'merge_conflict', rollback_class: false }
  if (/TARGET_CI_NOT_GREEN/.test(c)) return { class: 'ci_failure', rollback_class: false }
  const rel = production?.release; const st = production?.stabilization
  if (rel?.status === 'completed' && rel.disposition !== 'released') {
    if (rel.refusal === 'PROVENANCE_REFUSED' || rel.refusal === 'REENTRY_REQUIRED') return { class: 'release_workflow_refused', rollback_class: false } // the trusted workflow refused OUR request before eligibility
    if (rel.refusal === 'NOT_ELIGIBLE') return { class: 'staging_failure', rollback_class: false }
    const m = rel.mutations ?? {}
    if (m.api === 'not_started' && m.database === 'not_proven' && rel.disposition === 'failed_or_partial') return { class: 'database_incompatibility', rollback_class: false } // the DB preflight hard-stopped: nothing deployed
    if (m.api === 'not_started') return { class: 'temporary_infrastructure', rollback_class: false } // failed before any production access
    if (m.api === 'unknown_after_attempt' || m.web === 'unknown_after_attempt') return { class: 'deployment_failure', rollback_class: true }
    if (production.runtime && production.runtime.sha !== rel.release_sha && rel.production_verified === false && m.api === 'deployed_and_verified' && production.runtime.healthy) return { class: 'runtime_version_mismatch', rollback_class: true }
    return { class: 'smoke_failure', rollback_class: true }
  }
  if (st?.outcome === 'post_release_regression' || st?.classification === 'partial_release_failure') return { class: 'post_release_regression', rollback_class: true }
  if (/RUNTIME_NOT_THE_RELEASE/.test(c)) return { class: 'runtime_version_mismatch', rollback_class: true }
  if (/HEALTH_READ_FAILED|RUNTIME_UNHEALTHY|INCIDENT_OPEN|API_URL_DRIFT|STABILIZATION_FAILED/.test(c)) return { class: 'post_release_regression', rollback_class: true }
  return { class: 'unknown_remote_state', rollback_class: false }
}

/**
 * @param {{failure:{class:string, rollback_class:boolean}, production:object|null, attempts:{total:number, retry_release:number, dispatch_rollback:number, forward_fix:number, reobserve:number}, limits:object, forwardFixAuthorized:boolean, mutations?:object|null}} s
 * @returns {{strategy:string, code:string, terminal?:boolean}}
 */
export function chooseStrategy({ failure, production, attempts, limits, forwardFixAuthorized, mutations = null }) {
  const k = failure.class
  if (k === 'security_incident' || k === 'credentials_invalid') return { strategy: 'owner_blocker', code: `RECOVERY.${k.toUpperCase()}` }
  if (attempts.total >= limits.maxRecoveryAttemptsPerRelease + 2) return { strategy: 'suspend', code: 'RECOVERY_EXHAUSTED', terminal: true } // hard ceiling across every strategy
  if (k === 'rate_limited' || k === 'unknown_remote_state') return attempts.reobserve < 6 ? { strategy: 'reobserve', code: `RECOVERY.${k.toUpperCase()}` } : { strategy: 'suspend', code: 'RECOVERY_EXHAUSTED:REOBSERVE', terminal: false }
  if (k === 'provider_outage') return attempts.reobserve < 6 ? { strategy: 'wait_provider', code: 'RECOVERY.PROVIDER_OUTAGE' } : { strategy: 'suspend', code: 'RECOVERY_EXHAUSTED:PROVIDER', terminal: false }
  if (k === 'release_workflow_refused') return { strategy: 'suspend', code: 'RECOVERY.RELEASE_WORKFLOW_REFUSED_V3_REQUEST', terminal: true } // P10 absent or re-entry unmet: retrying cannot help
  if (k === 'temporary_infrastructure') return attempts.retry_release < limits.maxReleaseRequestsPerTarget - 1 ? { strategy: 'retry_release', code: 'RECOVERY.RETRY_UNTOUCHED_RELEASE' } : { strategy: 'suspend', code: 'RECOVERY_EXHAUSTED:RELEASE_RETRY', terminal: false }
  if (['ci_failure', 'staging_failure', 'merge_conflict'].includes(k)) return attempts.reobserve < 3 ? { strategy: 'reobserve', code: `RECOVERY.${k.toUpperCase()}` } : { strategy: 'suspend', code: `RECOVERY_EXHAUSTED:${k.toUpperCase()}`, terminal: false }
  if (k === 'database_incompatibility') return forwardFixAuthorized && attempts.forward_fix < limits.maxForwardFixesPerIncident ? { strategy: 'forward_fix', code: 'RECOVERY.DATABASE_INCOMPATIBLE_FORWARD_FIX' } : { strategy: 'owner_blocker', code: 'RECOVERY.DATABASE_INCOMPATIBLE' } // nothing was deployed; production is unchanged
  // rollback-class: production may be running the failed change
  if (production?.incident?.rollback_run_id) return { strategy: 'observe_existing_rollback', code: 'RECOVERY.EXISTING_ROLLBACK_ACTING' } // lowest cost: the existing automation already acts
  const dbSafe = (mutations ?? production?.release?.mutations)?.database === 'no_change'
  if (dbSafe && attempts.dispatch_rollback < 1 && production?.busy !== true) return { strategy: 'dispatch_rollback', code: 'RECOVERY.ROLLBACK_SAFE' }
  if (forwardFixAuthorized && attempts.forward_fix < limits.maxForwardFixesPerIncident) return { strategy: 'forward_fix', code: dbSafe ? 'RECOVERY.ROLLBACK_EXHAUSTED_FORWARD_FIX' : 'RECOVERY.ROLLBACK_UNSAFE_FORWARD_FIX' }
  return { strategy: 'owner_blocker', code: dbSafe ? 'RECOVERY.NO_SAFE_AUTOMATED_RECOVERY' : 'RECOVERY.ROLLBACK_UNSAFE_NO_FORWARD_FIX_AUTHORITY' }
}
