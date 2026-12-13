// Developer Harness V3 (D3.9-R A6, review TRU-7) — the CONTRACT for the reviewed native Windows Job Object helper, and the pure evaluation of its results. NOTHING here installs, starts or calls a helper:
// nativeJobHelper() reports it as not installed, and evaluateJobResult() can accept a result only for a helper whose identity is PINNED by the owner-signed policy (inert proposal, doc 69) — no pin exists today, so no
// result is ever a tree-termination proof. The fixture tests feed controlled synthetic results to prove the acceptance RULES.
//
// Why a native helper: Node cannot create a Job Object, so it cannot (a) put a worker and every descendant in one kernel container, (b) have the kernel kill the whole container when the handle closes
// (JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE), or (c) wait until the container is EMPTY (JobObjectBasicAccountingInformation.ActiveProcesses == 0). A root PID exit, `taskkill /T` and a pid re-query prove none of these.
export const NATIVE_JOB_CONTRACT = Object.freeze({
  schema: 'patelrep.developer-harness-v3.native-job-result',
  version: 1,
  operations: Object.freeze(['create_job', 'spawn_in_job', 'terminate_job', 'wait_job_empty']),
  required_limits: Object.freeze(['KILL_ON_JOB_CLOSE', 'DIE_ON_UNHANDLED_EXCEPTION', 'BREAKAWAY_DENIED']),
  // a tree-termination result must state ALL of these, measured by the helper from the kernel (never inferred)
  result_fields: Object.freeze(['schema', 'version', 'helper_sha256', 'job_id', 'root_pid', 'limits', 'terminated_at', 'active_processes_after', 'total_processes_seen', 'wait_completed']),
})

/** The real helper. NOT installed (B-INFRA / B-PROT: binary review, sha256 pin in the signed policy, service account). The reviewed source is native/dh3-job-helper.cs; the driver is native-helper-driver.mjs. */
export const nativeJobHelper = () => ({ ok: false, code: 'PROCESS.NATIVE_HELPER_NOT_INSTALLED' })

/** The job a session execution runs in: one Job Object per execution, named deterministically so a proof can be bound to THE execution it claims to have emptied. */
export const JOB_ID = /^dh3-[A-Za-z0-9][A-Za-z0-9._-]{0,94}$/
/** @returns {string|null} `dh3-exec-<execution_id>`, or null when the execution id cannot form a valid job id (the caller then has no bindable proof: fail closed) */
export function jobIdForExecution(executionId) {
  if (executionId === null || executionId === undefined || String(executionId) === '') return null
  const id = `dh3-exec-${String(executionId)}`; return JOB_ID.test(id) ? id : null
}

/**
 * Pure evaluation of a helper result. @param {object} result
 * @param {{pinnedHelperSha256?:string|null, rootPid?:number, expectedJobId?:string, notBefore?:number}} o
 *   expectedJobId (optional, V3 activation INT-04): the result must be the proof for EXACTLY this job (PROCESS.JOB_WRONG_ID otherwise; an invalid expectation refuses too);
 *   notBefore (optional): `terminated_at` must be an integer >= notBefore (a proof older than the session it claims to have ended is not that session's proof).
 *   Without them the behaviour is exactly the original one.
 * @returns {{ok:true, scope:'native_container', descendants:'terminated_verified'}|{ok:false, code:string}}
 */
export function evaluateJobResult(result, { pinnedHelperSha256 = null, rootPid = undefined, expectedJobId = undefined, notBefore = undefined } = {}) {
  try {
    if (!result || typeof result !== 'object' || Array.isArray(result)) return { ok: false, code: 'PROCESS.JOB_RESULT_MALFORMED' }
    const keys = Object.keys(result).sort(); if (keys.join(',') !== [...NATIVE_JOB_CONTRACT.result_fields].sort().join(',')) return { ok: false, code: 'PROCESS.JOB_RESULT_MALFORMED' }
    if (result.schema !== NATIVE_JOB_CONTRACT.schema || result.version !== NATIVE_JOB_CONTRACT.version) return { ok: false, code: 'PROCESS.JOB_RESULT_MALFORMED' }
    if (typeof pinnedHelperSha256 !== 'string' || !/^[0-9a-f]{64}$/.test(pinnedHelperSha256)) return { ok: false, code: 'PROCESS.NATIVE_HELPER_UNPINNED' } // today: always (no owner pin exists)
    if (result.helper_sha256 !== pinnedHelperSha256) return { ok: false, code: 'PROCESS.NATIVE_HELPER_NOT_PINNED_IDENTITY' }
    if (!Array.isArray(result.limits) || !NATIVE_JOB_CONTRACT.required_limits.every((l) => result.limits.includes(l))) return { ok: false, code: 'PROCESS.JOB_LIMITS_MISSING' }
    if (rootPid !== undefined && result.root_pid !== rootPid) return { ok: false, code: 'PROCESS.JOB_WRONG_ROOT' }
    if (expectedJobId !== undefined && (typeof expectedJobId !== 'string' || !JOB_ID.test(expectedJobId) || result.job_id !== expectedJobId)) return { ok: false, code: 'PROCESS.JOB_WRONG_ID' }
    if (notBefore !== undefined && (!Number.isSafeInteger(notBefore) || !Number.isSafeInteger(result.terminated_at) || result.terminated_at < notBefore)) return { ok: false, code: 'PROCESS.JOB_PROOF_STALE' }
    if (result.wait_completed !== true || result.active_processes_after !== 0 || !Number.isSafeInteger(result.total_processes_seen) || result.total_processes_seen < 1) return { ok: false, code: 'PROCESS.JOB_NOT_EMPTY' }
    return { ok: true, scope: 'native_container', descendants: 'terminated_verified' }
  } catch { return { ok: false, code: 'PROCESS.JOB_RESULT_MALFORMED' } }
}
