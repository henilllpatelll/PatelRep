// Developer Harness V3 (V3 activation, Track C) — the CONTROLLER-LOCAL transport of the backup_restore port: it runs in the controller account (the ledger owner) and performs the ledger backup / verification /
// restore with ledger/disaster-recovery.mjs. The ONLY witness it accepts for an automatic restore is the reader-signed checkpoint bridge (restore/checkpoint-witness.mjs): a controller-written file witness is never
// trusted outside simulation, and a bridge that cannot verify a checkpoint answers `trusted:false`, so the candidate stays QUARANTINED for the owner (exactly the pre-existing rule). It is reached only through the
// port (gates, credential role, generation fence, containment switch) and answers only the schema the live side validates.
import { createBackup, listBackups, recoverLedger, verifyBackup } from '../orchestrator/ledger/disaster-recovery.mjs'
import { consumeReviewedDispatch } from '../orchestrator/live/reviewed-transports.mjs'
import { isPolicyAuthority, sameAuthorities } from '../orchestrator/live/policy-authority.mjs'

/**
 * V3 activation INT-03 (integration) + Gamma (composed-transport admission): the TRANSPORT acts only for a call arriving THROUGH its minted reviewed transport, which consumed the one real-port admission (minted by
 * the exact PortRuntime on the REAL register, single-use, for backup_restore and this op) and passes a single-use reviewed dispatch token for the same port and op; a test runtime, an injected caller, a direct call
 * or a replay never drives a restore. The operations themselves are `createLedgerRecoveryOperations` (tests exercise them without the port).
 */
export function createLedgerRecoveryTransport(o) {
  const ops = createLedgerRecoveryOperations(o)
  const transport = async (op, args, opts = {}) => {
    if (!consumeReviewedDispatch(opts?.dispatch, 'backup_restore', op, { args, generation: opts?.generation, receiver: transport })) throw Object.assign(new Error('TRANSPORT.REAL_PORT_ADMISSION_REQUIRED'), { code: 'TRANSPORT.REAL_PORT_ADMISSION_REQUIRED' }) // Gamma C-2: exactly this call (subject, arguments, generation), handed to exactly this transport
    return ops(op, args)
  }
  return transport
}

const CODE = /^[A-Z][A-Z0-9_.:-]{0,79}$/
const codeOf = (c, d) => (typeof c === 'string' && CODE.test(c) ? c : d)
const ok = (body) => ({ status: 200, body })
const WITNESS_BRAND_SOURCES = Object.freeze(['reader_signed_checkpoint', 'reader_checkpoint'])

/**
 * @param {{L:object, liveFile:string, backupDir:string, candidateDir:string, quarantineDir:string, lockFile:string, witness:{read:Function}, isHolderAlive:Function, restoreAuthority?:object|null, fence?:object|null, now?:()=>number}} o
 * @returns {(op:string, args:object)=>Promise<{status:number, body:object}>}
 */
export function createLedgerRecoveryOperations({ L, liveFile, backupDir, candidateDir, quarantineDir, lockFile, witness, isHolderAlive, restoreAuthority = null, fence = null, now = Date.now, authority = undefined, simulated = false }) {
  if (!witness || typeof witness.read !== 'function' || typeof witness.highest !== 'function') throw Object.assign(new Error('RECOVERY.WITNESS_BRIDGE_REQUIRED'), { code: 'RECOVERY.WITNESS_BRIDGE_REQUIRED' }) // only the checkpoint bridge has `highest`
  // Gamma S8 (A2): without the policy authority ONLY an explicitly SIMULATED construction exists (simulated admissions and caller-chosen keys never reach a live restore)
  if (authority === undefined && simulated !== true) throw Object.assign(new Error('RECOVERY.AUTHORITY_REQUIRED'), { code: 'RECOVERY.AUTHORITY_REQUIRED' })
  if (authority !== undefined && simulated === true) throw Object.assign(new Error('RECOVERY.SIMULATION_WITH_AUTHORITY'), { code: 'RECOVERY.SIMULATION_WITH_AUTHORITY' })
  // Gamma E-3 (AC-4, P12.3): with a policy `authority` (policy-authority.mjs) the restore admission service must verify against EXACTLY the policy's restore authority keys; a caller-chosen key list is refused
  if (authority !== undefined) {
    if (!isPolicyAuthority(authority)) throw Object.assign(new Error('RECOVERY.AUTHORITY_NOT_POLICY'), { code: 'RECOVERY.AUTHORITY_NOT_POLICY' })
    if (restoreAuthority !== null && !sameAuthorities(restoreAuthority?.authorities, authority.restoreAuthorities)) throw Object.assign(new Error('RECOVERY.RESTORE_AUTHORITY_NOT_POLICY'), { code: 'RECOVERY.RESTORE_AUTHORITY_NOT_POLICY' })
  }
  const requireLive = authority !== undefined // Gamma E-3 (P12.3): under the signed policy a SIMULATED (fixture) restore admission never restores (RESTORE.ADMISSION_SIMULATED)
  const guarded = Object.freeze({ read: () => { const w = witness.read(); return w && WITNESS_BRAND_SOURCES.includes(w.source) ? w : null } })
  return async (op, args) => {
    switch (op) {
      case 'create_backup': { const r = createBackup(L, backupDir); return ok(r.ok ? { manifest: { file: r.manifest.file, sha256: r.manifest.sha256, ledger_id: r.manifest.ledger_id, authority_seq: r.manifest.authority_seq, created_at: r.manifest.created_at } } : { code: codeOf(r.code, 'BACKUP.FAILED') }) }
      case 'verify_backup': {
        const m = listBackups(backupDir).manifests.find((x) => x.file === args?.file && x.sha256 === args?.sha256); if (!m) return ok({ ok: false, code: 'BACKUP.NOT_FOUND' })
        const v = verifyBackup(backupDir, m); return ok(v.ok ? { ok: true } : { ok: false, code: codeOf(v.code, 'BACKUP.UNVERIFIED') })
      }
      case 'restore_backup': {
        const r = recoverLedger({ liveFile, backupDir, candidateDir, quarantineDir, lockFile, witness: guarded, isHolderAlive, restoreAuthority, fence, now, requireLive })
        if (r.ok) return ok({ outcome: 'restored', manifest_digest: /^[0-9a-f]{64}$/.test(r.manifest?.sha256 ?? '') ? r.manifest.sha256 : null })
        if (r.code === 'RESTORE.NO_VERIFIED_BACKUP') return ok({ outcome: 'no_backup', code: r.code })
        return ok({ outcome: r.disposition === 'quarantined' ? 'quarantined' : 'refused', code: codeOf(r.code, 'RESTORE.REFUSED') })
      }
      default: throw Object.assign(new Error('RECOVERY.OPERATION_UNKNOWN'), { code: 'RECOVERY.OPERATION_UNKNOWN' })
    }
  }
}
