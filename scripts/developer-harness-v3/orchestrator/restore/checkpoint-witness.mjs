// Developer Harness V3 (V3 activation, Track C) — the INDEPENDENT LEDGER FRESHNESS WITNESS bridge (G-LEDGER-FRESHNESS-WITNESS; doc 63 §4, §7). The reader account signs ledger checkpoints from its own read-only
// handle (restore/witness.mjs buildCheckpoint / verifyCheckpoint); disaster recovery (ledger/disaster-recovery.mjs recoverLedger / checkNotRolledBack) needs a `witness.read()` that is TRUSTED. Until now nothing
// connected the two, so every restore stayed quarantined. This module is that connection, and it reconciles the two rules that looked inconsistent:
//   * AUTOMATIC replacement (recoverLedger -> freshnessDecision): EQUALITY. The reader checkpoints at every backup (one witness checkpoint per backup, doc 63 §7), so a backup whose authority sequence EQUALS the
//     newest signed checkpoint is the newest authority the independent reader ever saw; a backup BEHIND it is a rollback (RESTORE.STALE_BACKUP) and a backup AHEAD of it is unproven (RESTORE.WITNESS_BEHIND).
//   * OWNER-ADMITTED restore (witness.restoreAdmission): AT LEAST. The owner decides with evidence; the rule only guarantees the chosen backup is not older than the newest checkpoint.
// The two rules answer different questions; neither is weakened. The bridge additionally refuses a REPLAYED older checkpoint (checkpoint_seq below the highest this process accepted) and a stale one (maxAgeMs).
import { restoreAdmission, verifyCheckpoint } from './witness.mjs'

export const WITNESS_RULES = Object.freeze({ automatic: 'equal', owner_admitted: 'at_least' })

/**
 * @param {{source:()=>object|null, policy:object, now:()=>number, maxAgeMs:number, minCheckpointSeq?:number}} o  `source` returns the newest checkpoint envelope from the READER's store (IPC / read-only share)
 * @returns {{read:()=>({trusted:true, ledger_id:string, authority_seq:number, tail_digest:string, checkpoint_seq:number, source:string}|{trusted:false, code:string, source:string}|null), highest:()=>number}}
 */
export function checkpointWitness({ source, policy, now, maxAgeMs, minCheckpointSeq = 0 }) {
  if (typeof source !== 'function' || !policy || typeof now !== 'function' || !Number.isSafeInteger(maxAgeMs) || maxAgeMs <= 0) throw Object.assign(new Error('WITNESS.BRIDGE_NOT_CONFIGURED'), { code: 'WITNESS.BRIDGE_NOT_CONFIGURED' })
  let high = Number.isSafeInteger(minCheckpointSeq) ? minCheckpointSeq : 0
  return Object.freeze({
    highest: () => high,
    read() {
      let env; try { env = source() } catch { return { trusted: false, code: 'WITNESS.SOURCE_UNAVAILABLE', source: 'reader_checkpoint' } }
      if (!env) return null
      const v = verifyCheckpoint(env, { policy, now: now(), maxAgeMs }); if (!v.ok) return { trusted: false, code: v.code, source: 'reader_checkpoint' }
      const d = v.details
      if (!Number.isSafeInteger(d?.checkpoint_seq) || !Number.isSafeInteger(d?.authority_seq) || typeof d?.ledger_identity !== 'string' || typeof d?.tail_digest !== 'string') return { trusted: false, code: 'WITNESS.CHECKPOINT_MALFORMED', source: 'reader_checkpoint' }
      if (d.checkpoint_seq < high) return { trusted: false, code: 'WITNESS.CHECKPOINT_REPLAYED', source: 'reader_checkpoint' }
      high = d.checkpoint_seq
      return { trusted: true, ledger_id: d.ledger_identity, authority_seq: d.authority_seq, tail_digest: d.tail_digest, checkpoint_seq: d.checkpoint_seq, source: 'reader_signed_checkpoint' }
    },
  })
}

/** The owner-admitted path over the SAME bridge (rule: at least the newest checkpoint). @returns {{ok:boolean, code?:string}} */
export function ownerAdmittedRestore(manifest, witness) {
  const w = witness?.read?.() ?? null; if (!w || w.trusted !== true) return { ok: false, code: w?.code ?? 'RESTORE.WITNESS_UNAVAILABLE' }
  return restoreAdmission({ authority_seq: manifest?.authority_seq, ledger_identity: manifest?.ledger_id }, { ledger_identity: w.ledger_id, authority_seq: w.authority_seq })
}
