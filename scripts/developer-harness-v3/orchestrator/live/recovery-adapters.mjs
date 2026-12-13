// Developer Harness V3 (V3 activation, Track C) — LIVE RECOVERY ADAPTERS (G-LIVE-RECOVERY-ADAPTERS, G-LEDGER-FRESHNESS-WITNESS; doc 63 §3, §4, §7).
//   * TERMINATION WITH PROOF: a worker session or the worker VM is terminated only when the supervisor returns a native Job Object result that passes evaluateJobResult under the OWNER-PINNED helper digest (the
//     worker pin's `native_job_helper_sha256`): the whole container emptied (ActiveProcesses = 0, wait completed, KILL_ON_JOB_CLOSE / BREAKAWAY_DENIED). A supervisor's bare `verified:true` is NOT a proof; without a
//     valid result the termination stays UNVERIFIED and every existing retention rule (leases, exclusion, cleanup) applies.
//   * BACKUP / RESTORE: through the backup_restore port (controller account; its transport is controller-local code: ops/live-recovery-transport.mjs over ledger/disaster-recovery.mjs with the reader-signed
//     checkpoint witness, restore/checkpoint-witness.mjs). This side only validates the answers; restoring is never decided here.
import { LIVE_PORTS } from './adapter-ports.mjs'
import { validateResponse } from './live-schemas.mjs'
import { evaluateJobResult, jobIdForExecution } from '../exclusion/native-job-contract.mjs'

/** INT-04: the job a session runs in is named after its execution (native-job-contract.mjs, the helper's own naming), so a proof for another session's (or the VM's) job never proves THIS session's termination. */
export { jobIdForExecution }
/** the worker VM's own job (QEMU and its descendants on the host) */
export const WORKER_VM_JOB_ID = 'dh3-worker-vm'
/**
 * @param {{pinnedHelperSha256:string|null, expectedJobId?:string|null, notBefore?:number}} o  `expectedJobId` binds the proof to one job (INT-04; PROCESS.JOB_WRONG_ID otherwise; `null` = no bindable job id, never a
 *   proof); `notBefore` = the lease's issue time: a proof older than the session it claims to have ended is PROCESS.JOB_PROOF_STALE
 * @returns {{verified:boolean, code?:string, host?:true}} a supervisor termination answer judged by the native job contract (`host:true` = a HOST job proof, never a guest statement)
 */
export function terminationProof(body, { pinnedHelperSha256, expectedJobId = undefined, notBefore = undefined }) {
  if (!body || body.verified !== true) return { verified: false, code: 'PROCESS.TERMINATION_NOT_REPORTED' }
  if (body.job_result === undefined) return { verified: false, code: 'PROCESS.NO_JOB_PROOF' }
  if (expectedJobId === null) return { verified: false, code: 'PROCESS.JOB_WRONG_ID' }
  const j = evaluateJobResult(body.job_result, { pinnedHelperSha256, expectedJobId, notBefore }); return j.ok ? { verified: true, host: true } : { verified: false, code: j.code }
}

/** @param {{ports:Record<string,{call:Function}>, custody:{credentialFor:Function}, generation:()=>object}} o */
export function createRecoveryAdapters({ ports, custody, generation }) {
  const call = async (op, args) => {
    const def = LIVE_PORTS.backup_restore; let credential; try { credential = custody.credentialFor(def.role) } catch (e) { return { ok: false, code: e?.code ?? 'CUSTODY.ROLE_NOT_PROVISIONED' } }
    let r; try { r = await ports.backup_restore.call(op, args, { credential, generation: def.ops[op].effect === 'write' ? generation() : undefined }) } catch (e) { return { ok: false, code: typeof e?.code === 'string' ? e.code.slice(0, 80) : 'LIVE.TRANSPORT_FAILED' } }
    return validateResponse('backup_restore', op, r)
  }
  return Object.freeze({
    async createBackup() { const r = await call('create_backup', {}); if (!r.ok) return r; return r.body.manifest ? { ok: true, manifest: r.body.manifest } : { ok: false, code: r.body.code } },
    async verifyBackup(manifest) { const r = await call('verify_backup', { file: String(manifest?.file ?? '').slice(0, 120), sha256: String(manifest?.sha256 ?? '').slice(0, 64) }); return r.ok ? r.body : r },
    async restoreLatest({ reason }) { const r = await call('restore_backup', { reason: /^[A-Z][A-Z0-9_.:-]{0,79}$/.test(reason ?? '') ? reason : 'LEDGER.UNHEALTHY' }); return r.ok ? r.body : { outcome: 'refused', code: r.code } },
  })
}
