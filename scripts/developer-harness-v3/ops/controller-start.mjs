// Developer Harness V3 (D3.8) — the controller START-UP SEQUENCE for the operations interface, in the one safe order. Reuses the existing exclusion + restart reconciliation (recoverOnStart:
// single controller lock, rollback guard against a trusted witness, uncertain effects, orphan slots) and only THEN brings the D3.8 parts up. Anything refused stops start-up (fail closed).
import { recoverOnStart } from '../orchestrator/recovery.mjs'

/** @param {{engine:object, lockFile:string, decisions?:object, delivery?:object, bot?:object, maintenance?:object, witness?:object|null, isHolderAlive?:Function}} o */
export async function startOps({ engine, lockFile, decisions = null, delivery = null, bot = null, maintenance = null, witness = null, isHolderAlive }) {
  const rec = await recoverOnStart(engine, { lockFile, witness, ...(isHolderAlive ? { isHolderAlive } : {}) })
  if (!rec.ok) return { ok: false, code: rec.code } // another controller, a pending restore journal, or a ledger behind its witness: nothing of D3.8 starts
  const steps = {
    owner_enforcement: decisions ? decisions.install() : { enforced: false, note: 'no owner decisions configured: bare owner_action_ids keep failing only where a verifier is installed' },
    deliveries: delivery ? delivery.recoverOnStart() : null, // claimed -> pending (never sent); sending -> ambiguous (may have been sent)
    inbound: bot ? { abandoned: bot.reconcile() } : null,
    maintenance: maintenance ? maintenance.recoverOnStart() : null, // an interrupted job counts as a failure on its PERSISTED record
  }
  return { ok: true, recovery: { uncertain_intents: rec.uncertain_intents, outbox_requeued: rec.outbox_requeued }, steps, release: rec.release }
}
