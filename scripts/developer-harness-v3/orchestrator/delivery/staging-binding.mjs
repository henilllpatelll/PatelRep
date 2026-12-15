// Developer Harness V3 — the staging-intent and latest-dispatch binding of a shared-staging release (doc 76 §6, S-U1…S-U3). ONE pure rule, used by the runtime release (controller.maybeReleaseStaging)
// and, on a restored ledger, by the restore seal (seal-inventory stagingRule), so both decide `held -> released` from the same facts:
//   S-U1 unresolved intent: no `dispatch_staging_candidate` intent of the task is `intended` / `dispatched` / `uncertain` — an unresolved staging effect stays owned, whatever an idle observation says;
//   S-U3 latest-dispatch binding: the reader-signed observation NAMES the task's latest staging dispatch (intent id, its candidate) exactly as the ledger holds it, and the reservation at its current
//        head binding — an observation naming an earlier dispatch, another dispatch, or no dispatch when one exists, is refused;
//   S-U2 stale observation: ordering comes from those identities, never a clock — the named dispatch must already have been CONCLUSIVE when the reader observed (a read taken while the dispatch was still
//        in flight may simply not show the run yet), and the named reservation head must be the current one (an observation older than a head change names the earlier head).
// S-U4 (independence: reader custody, live adversarial acceptance) is NOT provided here; it stays an activation condition (G-REMOTE-READER, G-ISSUER-INDEPENDENT-FACTS, G-LEDGER-FRESHNESS-WITNESS).
export const UNRESOLVED_INTENT_STATES = Object.freeze(['intended', 'dispatched', 'uncertain'])

/** The ledger's latest staging dispatch of the task (insertion order), the reader's `latest_staging_dispatch` shape. */
export function latestStagingDispatch(db, taskId) {
  const r = db.prepare("SELECT intent_id, status, candidate_sha FROM action_intents WHERE task_id=? AND action='dispatch_staging_candidate' ORDER BY rowid DESC LIMIT 1").get(taskId)
  return r ? { intent_id: r.intent_id, status: r.status, candidate_sha: r.candidate_sha ?? null } : null
}

/**
 * @param {{db:object, taskId:string, reservation:{reservation_id:string, candidate_sha:string|null}, observation:{details?:object}}} o  `observation` = an ALREADY VERIFIED reader observation
 * @returns {string|null} the first problem, or null when the release basis is bound
 */
export function stagingReleaseProblem({ db, taskId, reservation, observation }) {
  if (db.prepare(`SELECT 1 FROM action_intents WHERE task_id=? AND action='dispatch_staging_candidate' AND status IN (${UNRESOLVED_INTENT_STATES.map(() => '?').join(',')})`).get(taskId, ...UNRESOLVED_INTENT_STATES)) return 'STAGING.INTENT_UNRESOLVED' // S-U1
  const d = observation?.details
  if (!d || typeof d !== 'object' || !Object.hasOwn(d, 'latest_staging_dispatch')) return 'STAGING.OBSERVATION_NOT_DISPATCH_BOUND' // an observation from a reader that does not name the dispatch binds nothing
  // S-U2/S-U3: the reader named THIS reservation at its CURRENT head binding (acquireStaging rebinds the head on a candidate change), so the read is not older than the latest head change
  const sr = d.staging_reservation
  if (!sr || typeof sr !== 'object' || sr.reservation_id !== reservation?.reservation_id || typeof reservation?.candidate_sha !== 'string' || sr.candidate_sha !== reservation.candidate_sha) return 'STAGING.OBSERVATION_HEAD_MISMATCH'
  const want = latestStagingDispatch(db, taskId); const got = d.latest_staging_dispatch
  if (want === null) return got === null ? null : 'STAGING.OBSERVATION_DISPATCH_MISMATCH'
  if (!got || typeof got !== 'object' || got.intent_id !== want.intent_id || (got.candidate_sha ?? null) !== want.candidate_sha) return 'STAGING.OBSERVATION_DISPATCH_MISMATCH' // S-U3
  if (UNRESOLVED_INTENT_STATES.includes(got.status) || typeof got.status !== 'string') return 'STAGING.OBSERVATION_PREDATES_RESOLUTION' // S-U2: read before the dispatch was conclusive
  return null
}
