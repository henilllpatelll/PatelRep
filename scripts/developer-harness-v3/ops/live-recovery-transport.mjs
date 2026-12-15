// Developer Harness V3 (V3 activation, Track C) — the CONTROLLER-LOCAL transport of the backup_restore port: it runs in the controller account (the ledger owner) and performs the ledger backup / verification /
// restore with ledger/disaster-recovery.mjs. The ONLY witness it accepts for an automatic restore is the reader-signed checkpoint bridge (restore/checkpoint-witness.mjs): a controller-written file witness is never
// trusted outside simulation, and a bridge that cannot verify a checkpoint answers `trusted:false`, so the candidate stays QUARANTINED for the owner (exactly the pre-existing rule). It is reached only through the
// port (gates, credential role, generation fence, containment switch) and answers only the schema the live side validates.
import { createBackup, listBackups, recoverLedger, verifyBackup } from '../orchestrator/ledger/disaster-recovery.mjs'
import { consumeRealPortAdmission } from '../orchestrator/live/adapter-ports.mjs'

/**
 * V3 activation INT-03 (integration): the TRANSPORT acts only for a call carrying a real-port admission (minted by the exact PortRuntime on the REAL register, single-use, for backup_restore and this op), like every
 * reviewed transport; a test runtime, an injected caller or a direct call never drives a restore. The operations themselves are `createLedgerRecoveryOperations` (tests exercise them without the port).
 */
export function createLedgerRecoveryTransport(o) {
  const ops = createLedgerRecoveryOperations(o)
  return async (op, args, opts = {}) => {
    if (!consumeRealPortAdmission(opts?.admission, 'backup_restore', op)) throw Object.assign(new Error('TRANSPORT.REAL_PORT_ADMISSION_REQUIRED'), { code: 'TRANSPORT.REAL_PORT_ADMISSION_REQUIRED' })
    return ops(op, args)
  }
}

const CODE = /^[A-Z][A-Z0-9_.:-]{0,79}$/
const codeOf = (c, d) => (typeof c === 'string' && CODE.test(c) ? c : d)
const ok = (body) => ({ status: 200, body })
const WITNESS_BRAND_SOURCES = Object.freeze(['reader_signed_checkpoint', 'reader_checkpoint'])

/**
 * @param {{L:object, liveFile:string, backupDir:string, candidateDir:string, quarantineDir:string, lockFile:string, witness:{read:Function}, isHolderAlive:Function, restoreAuthority?:object|null, fence?:object|null, now?:()=>number}} o
 * @returns {(op:string, args:object)=>Promise<{status:number, body:object}>}
 */
export function createLedgerRecoveryOperations({ L, liveFile, backupDir, candidateDir, quarantineDir, lockFile, witness, isHolderAlive, restoreAuthority = null, fence = null, now = Date.now }) {
  if (!witness || typeof witness.read !== 'function' || typeof witness.highest !== 'function') throw Object.assign(new Error('RECOVERY.WITNESS_BRIDGE_REQUIRED'), { code: 'RECOVERY.WITNESS_BRIDGE_REQUIRED' }) // only the checkpoint bridge has `highest`
  const guarded = Object.freeze({ read: () => { const w = witness.read(); return w && WITNESS_BRAND_SOURCES.includes(w.source) ? w : null } })
  return async (op, args) => {
    switch (op) {
      case 'create_backup': { const r = createBackup(L, backupDir); return ok(r.ok ? { manifest: { file: r.manifest.file, sha256: r.manifest.sha256, ledger_id: r.manifest.ledger_id, authority_seq: r.manifest.authority_seq, created_at: r.manifest.created_at } } : { code: codeOf(r.code, 'BACKUP.FAILED') }) }
      case 'verify_backup': {
        const m = listBackups(backupDir).manifests.find((x) => x.file === args?.file && x.sha256 === args?.sha256); if (!m) return ok({ ok: false, code: 'BACKUP.NOT_FOUND' })
        const v = verifyBackup(backupDir, m); return ok(v.ok ? { ok: true } : { ok: false, code: codeOf(v.code, 'BACKUP.UNVERIFIED') })
      }
      case 'restore_backup': {
        const r = recoverLedger({ liveFile, backupDir, candidateDir, quarantineDir, lockFile, witness: guarded, isHolderAlive, restoreAuthority, fence, now })
        if (r.ok) return ok({ outcome: 'restored', manifest_digest: /^[0-9a-f]{64}$/.test(r.manifest?.sha256 ?? '') ? r.manifest.sha256 : null })
        if (r.code === 'RESTORE.NO_VERIFIED_BACKUP') return ok({ outcome: 'no_backup', code: r.code })
        return ok({ outcome: r.disposition === 'quarantined' ? 'quarantined' : 'refused', code: codeOf(r.code, 'RESTORE.REFUSED') })
      }
      default: throw Object.assign(new Error('RECOVERY.OPERATION_UNKNOWN'), { code: 'RECOVERY.OPERATION_UNKNOWN' })
    }
  }
}
