// Developer Harness V3 (D3.8 remediation) — what an owner actually does about a maintenance failure. A static, accurate table: it advertises only procedures that EXIST in the repository today.
// There is NO "reset" command for a maintenance circuit: an open circuit is probed again after its capped cool-down and closes by itself when the dependency recovers.
const OWNER = Object.freeze({
  'LEDGER.CORRUPT': { state: 'needs owner: ledger corrupt; restore from backup (exclusive recovery)', procedure: 'The ledger failed its integrity check. Nothing is repaired automatically. Stop the controller, then restore the newest VERIFIED backup through the exclusive recovery procedure (disaster-recovery recoverLedger with a trusted freshness witness). The circuit closes by itself when a probe passes; no reset command exists.' },
  'LEDGER.ROLLBACK_DETECTED': { state: 'needs owner: ledger is behind its witness (rollback)', procedure: 'The ledger is older than the trusted freshness witness (an old file may have been swapped in). Nothing is restored automatically. Stop the controller and restore through the exclusive recovery procedure against the witness. The circuit closes by itself when a probe passes; no reset command exists.' },
  'BACKUP.LATEST_UNVERIFIABLE': { state: 'needs owner: newest backup fails verification', procedure: 'The newest ledger backup does not verify against its manifest. Create a fresh backup (the backup job retries on its own) and investigate the backup directory. The circuit closes by itself when a probe passes; no reset command exists.' },
})
const PROBE = { state: 'probing; recovers by itself when the dependency does', procedure: 'A dependency of a maintenance job is failing. The job is probed again after a capped cool-down (at most hourly) and the circuit closes by itself on the first pass. No task budget is affected and no owner action is needed unless the cause is on this machine (disk, directory, permissions).' }
/** @returns {{state:string, procedure:string, owner:boolean}} */
export function procedureFor(code, needsOwner = false) {
  const c = String(code ?? ''); const hit = Object.entries(OWNER).find(([k]) => c.startsWith(k))?.[1]
  if (hit) return { ...hit, owner: true }
  return needsOwner ? { state: 'needs owner: see dashboard recovery view', procedure: 'This maintenance check cannot be repaired automatically. See the dashboard recovery view; it keeps probing and closes by itself when the cause is gone. No reset command exists.', owner: true } : { ...PROBE, owner: false }
}
