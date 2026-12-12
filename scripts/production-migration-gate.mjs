/**
 * Production migration deploy gate (Phase 0.2 Phase E, PR-A): the ONLY migration input to the production API deploy.
 *
 * A skipped migration job is never evidence. The gate passes in exactly two states, each proven by trusted evidence from
 * THIS run attempt plus a fresh read-only re-evaluation taken immediately before the deploy:
 *   applied_verified       the preflight found pending migrations, the approval-gated job succeeded in this attempt, applied
 *                          exactly the preflight's ordered, authorized set, ran trusted main's schema contracts (read-only) and
 *                          recorded the verification, and production is now CLEAN with the exact history the job verified;
 *   none_pending_verified  the preflight found nothing pending, production is still CLEAN with the exact history the preflight
 *                          saw, and the schema contracts are proven for that exact database, history and contracts digest:
 *                          either by the approval-gated job of THIS attempt (verify-schema mode), or by a durable record that
 *                          the boundary authenticated and found current at gate time (production-schema-verification.mjs).
 * Anything else (missing, malformed, stale, cancelled, failed, partial, unverifiable or inconsistent evidence) refuses.
 */
import { isCommit, isSha256 } from './production-migration-authorization.mjs'

export const GATE_STATES = Object.freeze(['applied_verified', 'none_pending_verified'])

export class GateRefusal extends Error {}
const refuse = (message) => {
  throw new GateRefusal(`Production migration gate: ${message}`)
}

const ATTEMPT = /^[1-9][0-9]{0,4}$/

/** The schema verification the approval-gated job recorded in THIS attempt must be about exactly what the gate sees now. */
function assertThisRunSchema(m, { runAttempt, historyFingerprint, schema }) {
  if (m.schema_state !== 'verified') refuse('the approval-gated job did not record a passed schema-contract verification.')
  if (m.schema_run_attempt !== String(runAttempt)) refuse('the schema verification comes from another run attempt.')
  if (m.schema_history_fingerprint !== historyFingerprint) refuse('the schema verification is about another migration history.')
  if (!isSha256(schema?.contractsSha256) || m.schema_contracts_sha256 !== schema.contractsSha256) refuse('the schema verification ran other schema contracts than trusted main\'s.')
  if (!isSha256(schema?.databaseIdentity) || m.schema_database_identity !== schema.databaseIdentity) refuse('the schema verification is about another database.')
}

/**
 * @param {object} input
 * @param {string} input.runAttempt       this job's github.run_attempt
 * @param {string} input.controlPlaneSha  this job's github.sha
 * @param {string} input.targetSha        the resolved release candidate
 * @param {{result: string, outputs: object}} input.preflight
 * @param {{result: string, outputs: object}} input.migrate   the approval-gated job (apply or verify-schema mode)
 * @param {{status: string, pendingCount: number, unknownCount: number, historyFingerprint: string}} input.fresh
 * @param {{databaseIdentity: string, contractsSha256: string, priorRecord: object|null}} input.schema  fresh gate-time facts;
 *        priorRecord is a durable record the boundary already authenticated and matched to these facts (or null)
 */
export function decideMigrationGate({ runAttempt, controlPlaneSha, targetSha, preflight, migrate, fresh, schema }) {
  if (!ATTEMPT.test(String(runAttempt ?? ''))) refuse('the run attempt is unavailable.')
  if (!isCommit(controlPlaneSha) || !isCommit(targetSha)) refuse('the control-plane or release SHA is unavailable.')

  if (preflight?.result !== 'success') refuse(`the database preflight did not succeed (${preflight?.result || 'missing'}).`)
  const p = preflight.outputs ?? {}
  if (p.run_attempt !== String(runAttempt)) refuse('the preflight evidence comes from another run attempt; dispatch a new release.')
  if (p.control_plane_sha !== controlPlaneSha) refuse('the preflight ran a different control plane.')
  if (p.release_sha !== targetSha) refuse('the preflight evaluated a different release candidate.')
  if (!isSha256(p.history_fingerprint)) refuse('the preflight history fingerprint is missing or malformed.')
  if (!['pending', 'none_pending'].includes(p.state)) refuse('the preflight state is missing or malformed.')
  if ((p.state === 'pending') !== (p.pending === 'true') || !['true', 'false'].includes(p.pending)) refuse('the preflight outputs are inconsistent.')
  const expectedSchema = p.state === 'pending' ? ['apply'] : ['verified', 'missing']
  if (!expectedSchema.includes(p.schema_verification)) refuse('the preflight schema-verification state is missing or inconsistent.')

  if (fresh?.status !== 'CLEAN' || fresh.pendingCount !== 0 || fresh.unknownCount !== 0) {
    refuse(`fresh production migration evidence is not CLEAN (status ${fresh?.status ?? 'missing'}); the API is not deployed.`)
  }
  if (!isSha256(fresh.historyFingerprint)) refuse('the fresh history fingerprint is missing or malformed.')
  if (!isSha256(schema?.databaseIdentity) || !isSha256(schema?.contractsSha256)) refuse('the fresh database identity or contracts digest is unavailable.')
  if (p.database_identity !== schema.databaseIdentity) refuse('the preflight verified another database than the gate reaches now.')

  if (p.state === 'none_pending') {
    if (fresh.historyFingerprint !== p.history_fingerprint) refuse('production migration history changed since the preflight; dispatch a new release.')
    if (p.schema_verification === 'verified') {
      // A durable record existed at preflight time; the job must not have run, and the record must still be authenticated and
      // current now (the boundary re-ran the lookup with fresh facts; a record that vanished or went stale refuses).
      if (migrate?.result !== 'skipped') refuse(`the approval-gated job must not run when a current schema verification exists (result ${migrate?.result || 'missing'}).`)
      const r = schema.priorRecord
      if (!r || r.history_fingerprint !== fresh.historyFingerprint || r.contracts_sha256 !== schema.contractsSha256 || r.database_identity !== schema.databaseIdentity) {
        refuse('no authenticated, current schema-verification record matches production now; dispatch a new release to verify the schema.')
      }
      return { state: 'none_pending_verified', schemaSource: 'durable_record' }
    }
    // No current record at preflight time: the approval-gated job must have verified the schema in this attempt.
    if (migrate?.result !== 'success') refuse(`the schema was not verified in this run (approval-gated job ${migrate?.result || 'missing'}).`)
    const m = migrate.outputs ?? {}
    if (m.run_attempt !== String(runAttempt) || m.state !== 'schema_check_ready') refuse('the approval-gated job did not run the schema verification in this attempt.')
    assertThisRunSchema(m, { runAttempt, historyFingerprint: fresh.historyFingerprint, schema })
    return { state: 'none_pending_verified', schemaSource: 'this_run' }
  }

  if (migrate?.result !== 'success') refuse(`pending migrations were not applied and verified (migration job ${migrate?.result || 'missing'}).`)
  const m = migrate.outputs ?? {}
  if (m.run_attempt !== String(runAttempt)) refuse('the migration evidence comes from another run attempt.')
  if (m.state !== 'applied_verified') refuse('the migration job did not record a verified apply.')
  if (!isSha256(p.pending_fingerprint) || m.applied_fingerprint !== p.pending_fingerprint) refuse('the applied migrations differ from the preflight\'s authorized set.')
  if (!isSha256(m.post_history_fingerprint)) refuse('the post-apply history fingerprint is missing or malformed.')
  if (fresh.historyFingerprint !== m.post_history_fingerprint) refuse('production migration history changed after the verified apply; dispatch a new release.')
  assertThisRunSchema(m, { runAttempt, historyFingerprint: fresh.historyFingerprint, schema })
  return { state: 'applied_verified', schemaSource: 'this_run' }
}
