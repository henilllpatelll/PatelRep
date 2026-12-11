// Developer Harness V3 (D3.8) — the controller START-UP SEQUENCE for the operations interface, in the one safe order. Reuses the existing exclusion + restart reconciliation (recoverOnStart:
// single controller lock, rollback guard against a trusted witness, uncertain effects, orphan slots) and only THEN brings the D3.8 parts up. Anything refused stops start-up (fail closed).
//
// OWNER-ACTION ENFORCEMENT IS NEVER OPTIONAL (S-M2). Immediately after exclusion is proven — before any interface or delivery / bot / maintenance work exists — the sticky enforcement flag is
// established through the supplied OwnerDecisions, or, when none is supplied (missing configuration, no signer registry), through a DENY-ALL state: every owner_action_id is refused by the in-process
// verifier and by the database itself, and nothing can be accepted. If enforcement cannot be established at all (the install throws, the flag does not persist, the decisions belong to another
// ledger) start-up is REFUSED. The flag is sticky in the database, so a restart, a restored ledger, a fresh or migrated database or a second ledger handle can never fall back to presence-only checks.
import { recoverOnStart } from '../orchestrator/recovery.mjs'
import { OWNER_ENFORCEMENT_KEY } from '../orchestrator/ledger/ledger.mjs'
import { installDenyAll } from './owner/decision.mjs'

/**
 * @param {{engine:object, lockFile:string, decisions?:object, delivery?:object, bot?:object, maintenance?:object, witness?:object|null, isHolderAlive?:Function, startup?:{exclusion:object, containment:object, sealGate:object, simulated:boolean}}} o
 * D3.9-R2 (R-D38-8): `startup` = the trust controls checked BEFORE any start-up mutation (recovery.mjs startupExclusionCheck); required for every non-temporary ledger.
 */
export async function startOps({ engine, lockFile, decisions = null, delivery = null, bot = null, maintenance = null, witness = null, isHolderAlive, startup = null }) {
  const rec = await recoverOnStart(engine, { lockFile, witness, startup, ...(isHolderAlive ? { isHolderAlive } : {}) })
  if (!rec.ok) return { ok: false, code: rec.code } // another controller, a pending restore journal, or a ledger behind its witness: nothing of D3.8 starts
  const L = engine.ledger
  let owner
  try {
    if (decisions && decisions.L !== L) { try { installDenyAll(L, 'OWNER_DECISIONS_FOR_ANOTHER_LEDGER') } catch { /* refusal below */ } return { ok: false, code: 'OWNER.ENFORCEMENT_UNAVAILABLE' } }
    owner = decisions && typeof decisions.install === 'function' ? decisions.install() : installDenyAll(L, 'NO_OWNER_DECISIONS_CONFIGURED')
  } catch {
    try { installDenyAll(L, 'OWNER_INSTALL_FAILED') } catch { /* the database may refuse everything: start-up is refused below either way */ }
    return { ok: false, code: 'OWNER.ENFORCEMENT_UNAVAILABLE' }
  }
  if (owner?.enforced !== true || L.meta(OWNER_ENFORCEMENT_KEY) !== '1' || typeof L.ownerActionVerifier !== 'function') return { ok: false, code: 'OWNER.ENFORCEMENT_UNAVAILABLE' }
  // NF-3: a RESTORED ledger (or one whose independent revocation source has not been read lately) cannot know about newer revocations: try the trusted reconciliation once at start; if it does not succeed the owner-decision
  // path stays CLOSED (fail closed, reported as degraded) until it does. Nothing else about start-up depends on it.
  if (owner.revocation === 'reconciliation_required' && typeof decisions?.reconcileRevocations === 'function') { const r = decisions.reconcileRevocations(); owner = { ...owner, revocation: r.ok ? 'reconciled' : 'reconciliation_required', ...(r.ok ? {} : { revocation_code: r.code }) } }
  const steps = {
    owner_enforcement: owner, // { enforced:true, mode:'enforcing'|'deny_all', owner_keys?, reason? }
    deliveries: delivery ? delivery.recoverOnStart() : null, // claimed -> pending (never sent); sending -> ambiguous (may have been sent)
    inbound: bot ? { abandoned: bot.reconcile() } : null,
    maintenance: maintenance ? maintenance.recoverOnStart() : null, // an interrupted job counts as a failure on its PERSISTED record
  }
  return { ok: true, recovery: { uncertain_intents: rec.uncertain_intents, outbox_requeued: rec.outbox_requeued }, steps, release: rec.release, ...(owner.mode === 'deny_all' || owner.revocation === 'reconciliation_required' ? { degraded: [...(owner.mode === 'deny_all' ? ['OWNER.DENY_ALL:' + (owner.reason ?? 'UNKNOWN')] : []), ...(owner.revocation === 'reconciliation_required' ? ['OWNER.REVOCATION_RECONCILIATION_REQUIRED' + (owner.revocation_code ? `:${owner.revocation_code}` : '')] : [])] } : {}) }
}
