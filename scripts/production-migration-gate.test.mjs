// Phase 0.2 Phase E (PR-A): the production migration deploy gate. A skipped migration job is never evidence; only exact,
// same-attempt, freshly re-verified states pass.
import assert from 'node:assert/strict'
import test from 'node:test'

import { decideMigrationGate } from './production-migration-gate.mjs'

const CP = 'c'.repeat(40)
const TARGET = 'a'.repeat(40)
const H1 = '1'.repeat(64)
const H2 = '2'.repeat(64)
const PF = 'f'.repeat(64)
const ID = 'd'.repeat(64)
const CS = 'e'.repeat(64)
const record = (history = H1, overrides = {}) => ({ history_fingerprint: history, contracts_sha256: CS, database_identity: ID, ...overrides })
const schema = (overrides = {}) => ({ databaseIdentity: ID, contractsSha256: CS, priorRecord: record(), ...overrides })
const thisRunSchema = (history, overrides = {}) => ({ schema_state: 'verified', schema_history_fingerprint: history, schema_contracts_sha256: CS, schema_database_identity: ID, schema_run_attempt: '1', ...overrides })

const pending = (overrides = {}) => ({ result: 'success', outputs: { state: 'pending', pending: 'true', history_fingerprint: H1, pending_fingerprint: PF, run_attempt: '1', control_plane_sha: CP, release_sha: TARGET, schema_verification: 'apply', database_identity: ID, ...overrides } })
const nonePending = (overrides = {}) => ({ result: 'success', outputs: { state: 'none_pending', pending: 'false', history_fingerprint: H1, pending_fingerprint: '', run_attempt: '1', control_plane_sha: CP, release_sha: TARGET, schema_verification: 'verified', database_identity: ID, ...overrides } })
const applied = (overrides = {}) => ({ result: 'success', outputs: { state: 'applied_verified', applied_fingerprint: PF, post_history_fingerprint: H2, run_attempt: '1', ...thisRunSchema(H2), ...overrides } })
const fresh = (overrides = {}) => ({ status: 'CLEAN', pendingCount: 0, unknownCount: 0, historyFingerprint: H2, ...overrides })
const decide = (input) => decideMigrationGate({ runAttempt: '1', controlPlaneSha: CP, targetSha: TARGET, schema: schema(), ...input })
const refuses = (input, pattern) => assert.throws(() => decide(input), (error) => { assert.match(error.message, pattern); return true })

test('POSITIVE: every required migration applied and verified, and fresh evidence matches the verified apply', () => {
  assert.deepEqual(decide({ preflight: pending(), migrate: applied(), fresh: fresh() }), { state: 'applied_verified', schemaSource: 'this_run' })
})

test('POSITIVE: a fresh trusted check proves nothing is pending and history is unchanged since the preflight', () => {
  assert.deepEqual(decide({ preflight: nonePending(), migrate: { result: 'skipped', outputs: {} }, fresh: fresh({ historyFingerprint: H1 }) }), { state: 'none_pending_verified', schemaSource: 'durable_record' })
})

test('REFUSE: a skipped migration job while migrations remain pending', () => {
  refuses({ preflight: pending(), migrate: { result: 'skipped', outputs: {} }, fresh: fresh() }, /were not applied and verified \(migration job skipped\)/)
  refuses({ preflight: pending(), migrate: { result: 'skipped', outputs: {} }, fresh: fresh({ status: 'PENDING', pendingCount: 1 }) }, /not CLEAN/)
})

test('REFUSE: missing or malformed no-pending evidence', () => {
  for (const outputs of [{ history_fingerprint: '' }, { history_fingerprint: 'x' }, { state: '' }, { state: 'clean' }, { pending: 'true' }, { pending: '' }, { run_attempt: '' }, { release_sha: '' }, { control_plane_sha: '' }]) {
    refuses({ preflight: nonePending(outputs), migrate: { result: 'skipped', outputs: {} }, fresh: fresh({ historyFingerprint: H1 }) }, /preflight/)
  }
  refuses({ preflight: { result: 'success' }, migrate: { result: 'skipped' }, fresh: fresh({ historyFingerprint: H1 }) }, /another run attempt|preflight/)
  refuses({ preflight: nonePending(), migrate: { result: 'skipped', outputs: {} }, fresh: fresh({ historyFingerprint: '' }) }, /fresh history fingerprint/)
  refuses({ preflight: nonePending(), migrate: { result: 'skipped', outputs: {} }, fresh: undefined }, /not CLEAN/)
  refuses({ preflight: nonePending(), migrate: { result: 'skipped', outputs: {} }, fresh: fresh({ historyFingerprint: H2 }) }, /history changed since the preflight/)
  refuses({ preflight: nonePending(), migrate: { result: 'success', outputs: {} }, fresh: fresh({ historyFingerprint: H1 }) }, /must not run when a current schema verification exists/)
})

test('REFUSE: cancelled or partially failed migration execution', () => {
  for (const result of ['cancelled', 'failure', '', undefined]) refuses({ preflight: pending(), migrate: { result, outputs: {} }, fresh: fresh() }, /were not applied and verified/)
  refuses({ preflight: pending(), migrate: applied({ state: '' }), fresh: fresh() }, /did not record a verified apply/)
  refuses({ preflight: pending(), migrate: applied({ applied_fingerprint: '9'.repeat(64) }), fresh: fresh() }, /differ from the preflight's authorized set/)
  refuses({ preflight: pending(), migrate: applied({ post_history_fingerprint: '' }), fresh: fresh() }, /post-apply history fingerprint/)
})

test('REFUSE: a successful preflight followed by failed migration verification, or a newer failure behind an older success', () => {
  refuses({ preflight: pending(), migrate: { result: 'failure', outputs: applied().outputs }, fresh: fresh() }, /migration job failure/)
  refuses({ preflight: pending(), migrate: applied(), fresh: fresh({ status: 'BLOCKED', unknownCount: 1 }) }, /not CLEAN/)
  refuses({ preflight: pending(), migrate: applied(), fresh: fresh({ historyFingerprint: '3'.repeat(64) }) }, /changed after the verified apply/)
  refuses({ preflight: { ...pending(), result: 'failure' }, migrate: applied(), fresh: fresh() }, /preflight did not succeed \(failure\)/)
})

test('REFUSE: a workflow re-run using obsolete evidence from an earlier attempt', () => {
  refuses({ runAttempt: '2', preflight: pending(), migrate: applied(), fresh: fresh() }, /preflight evidence comes from another run attempt/)
  refuses({ runAttempt: '2', preflight: pending({ run_attempt: '2' }), migrate: applied(), fresh: fresh() }, /migration evidence comes from another run attempt/)
  refuses({ runAttempt: '2', preflight: nonePending(), migrate: { result: 'skipped' }, fresh: fresh({ historyFingerprint: H1 }) }, /another run attempt/)
})

test('REFUSE: evidence about another candidate or another control plane', () => {
  refuses({ preflight: pending({ release_sha: 'b'.repeat(40) }), migrate: applied(), fresh: fresh() }, /different release candidate/)
  refuses({ preflight: pending({ control_plane_sha: 'd'.repeat(40) }), migrate: applied(), fresh: fresh() }, /different control plane/)
  assert.throws(() => decideMigrationGate({ runAttempt: '1', controlPlaneSha: 'x', targetSha: TARGET, preflight: pending(), migrate: applied(), fresh: fresh(), schema: schema() }), /SHA is unavailable/)
  assert.throws(() => decideMigrationGate({ runAttempt: 'x', controlPlaneSha: CP, targetSha: TARGET, preflight: pending(), migrate: applied(), fresh: fresh(), schema: schema() }), /run attempt is unavailable/)
})

// ---- Phase 0.2 Phase E (PR-A v5, F1): the schema contracts must be proven for this database, history and contracts digest ----

const verifiedNow = (overrides = {}) => ({ result: 'success', outputs: { state: 'schema_check_ready', run_attempt: '1', ...thisRunSchema(H1), ...overrides } })

test('POSITIVE (F1): nothing pending and no record -> the approval-gated job verified the schema in THIS attempt', () => {
  assert.deepEqual(decide({ preflight: nonePending({ schema_verification: 'missing' }), migrate: verifiedNow(), fresh: fresh({ historyFingerprint: H1 }), schema: schema({ priorRecord: null }) }), { state: 'none_pending_verified', schemaSource: 'this_run' })
})

test('REFUSE (F1): run A applied but its contracts failed; run B sees CLEAN with nothing pending -> no deploy until a verification records', () => {
  // Run A: the apply succeeded, the contracts step failed, so no record exists and the migrate job is a failure.
  refuses({ preflight: pending(), migrate: { result: 'failure', outputs: { state: 'applied_verified', applied_fingerprint: PF, post_history_fingerprint: H2, run_attempt: '1' } }, fresh: fresh() }, /were not applied and verified \(migration job failure\)/)
  refuses({ preflight: pending(), migrate: applied({ schema_state: '' }), fresh: fresh() }, /did not record a passed schema-contract verification/)
  // Run B: CLEAN, nothing pending, no durable record. A skipped job is never schema evidence; neither is a failed verification.
  const b = nonePending({ schema_verification: 'missing', history_fingerprint: H2 })
  refuses({ preflight: b, migrate: { result: 'skipped', outputs: {} }, fresh: fresh(), schema: schema({ priorRecord: null }) }, /schema was not verified in this run \(approval-gated job skipped\)/)
  refuses({ preflight: b, migrate: { result: 'failure', outputs: {} }, fresh: fresh(), schema: schema({ priorRecord: null }) }, /approval-gated job failure/)
  refuses({ preflight: b, migrate: { result: 'cancelled', outputs: {} }, fresh: fresh(), schema: schema({ priorRecord: null }) }, /approval-gated job cancelled/)
  // Only a passed verification of exactly H2 in this attempt deploys.
  assert.equal(decide({ preflight: b, migrate: verifiedNow(thisRunSchema(H2)), fresh: fresh(), schema: schema({ priorRecord: null }) }).state, 'none_pending_verified')
})

test('REFUSE (F1): a durable record that vanished, went stale or is about another database, history or contracts', () => {
  const p = nonePending()
  const skipped = { result: 'skipped', outputs: {} }
  for (const [priorRecord, label] of [[null, 'vanished or stale'], [record(H2), 'other history'], [record(H1, { contracts_sha256: '9'.repeat(64) }), 'other contracts'], [record(H1, { database_identity: '8'.repeat(64) }), 'other database']]) {
    refuses({ preflight: p, migrate: skipped, fresh: fresh({ historyFingerprint: H1 }), schema: schema({ priorRecord }) }, /no authenticated, current schema-verification record matches production now/, label)
  }
  refuses({ preflight: p, migrate: verifiedNow(), fresh: fresh({ historyFingerprint: H1 }) }, /must not run when a current schema verification exists/)
})

test('REFUSE (F1): this-run schema evidence must match the fresh database, history, contracts and attempt', () => {
  const p = nonePending({ schema_verification: 'missing' })
  const none = schema({ priorRecord: null })
  for (const [outputs, pattern] of [
    [{ schema_state: 'failed' }, /did not record a passed schema-contract verification/],
    [{ schema_run_attempt: '2' }, /schema verification comes from another run attempt/],
    [{ schema_history_fingerprint: H2 }, /about another migration history/],
    [{ schema_contracts_sha256: '9'.repeat(64) }, /ran other schema contracts than trusted main's/],
    [{ schema_database_identity: '8'.repeat(64) }, /about another database/],
    [{ state: 'applied_verified' }, /did not run the schema verification in this attempt/],
    [{ run_attempt: '2' }, /did not run the schema verification in this attempt/],
  ]) refuses({ preflight: p, migrate: verifiedNow(outputs), fresh: fresh({ historyFingerprint: H1 }), schema: none }, pattern)
  refuses({ preflight: pending(), migrate: applied({ schema_history_fingerprint: H1 }), fresh: fresh() }, /about another migration history/)
  refuses({ preflight: pending(), migrate: applied({ schema_database_identity: '8'.repeat(64) }), fresh: fresh() }, /about another database/)
})

test('REFUSE (F1): inconsistent preflight schema state, another database, or missing fresh facts', () => {
  refuses({ preflight: pending({ schema_verification: 'verified' }), migrate: applied(), fresh: fresh() }, /schema-verification state is missing or inconsistent/)
  refuses({ preflight: nonePending({ schema_verification: 'apply' }), migrate: { result: 'skipped' }, fresh: fresh({ historyFingerprint: H1 }) }, /schema-verification state is missing or inconsistent/)
  refuses({ preflight: nonePending({ schema_verification: '' }), migrate: { result: 'skipped' }, fresh: fresh({ historyFingerprint: H1 }) }, /schema-verification state is missing or inconsistent/)
  refuses({ preflight: nonePending({ database_identity: '8'.repeat(64) }), migrate: { result: 'skipped' }, fresh: fresh({ historyFingerprint: H1 }) }, /preflight verified another database/)
  refuses({ preflight: nonePending(), migrate: { result: 'skipped' }, fresh: fresh({ historyFingerprint: H1 }), schema: schema({ contractsSha256: '' }) }, /fresh database identity or contracts digest is unavailable/)
  refuses({ preflight: nonePending(), migrate: { result: 'skipped' }, fresh: fresh({ historyFingerprint: H1 }), schema: undefined }, /fresh database identity or contracts digest is unavailable/)
})
