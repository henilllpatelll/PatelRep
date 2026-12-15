// Developer Harness V3 — S-U1…S-U3 (doc 76 §6): the shared-staging release (runtime AND restore seal) is bound to "no unresolved staging intent", to the task's LATEST staging dispatch and to the
// reservation's current head — by identity, never by a clock. Each negative control below was ACCEPTED by the rule before this change (verified by the mutation check). S-U4 (independent custody,
// live adversarial acceptance) is not claimed. SIMULATED only.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { stagingReleaseProblem, latestStagingDispatch } from '../orchestrator/delivery/staging-binding.mjs'
import { sealAfterRestore } from '../orchestrator/ledger/disaster-recovery.mjs'
import { RestoreSealGate } from '../orchestrator/restore/restore-seal.mjs'
import { journalTransition } from '../orchestrator/restore/seal-inventory.mjs'
import { rh, api } from './d37-helpers.mjs'
import { signObservation } from './d36-helpers.mjs'

const T = 'task-1'; const RES = { reservation_id: 'stg-1', candidate_sha: 'c'.repeat(40) }
function db(intents = []) { const d = new DatabaseSync(':memory:'); d.exec('CREATE TABLE action_intents (intent_id TEXT, task_id TEXT, action TEXT, status TEXT, candidate_sha TEXT)'); for (const i of intents) d.prepare('INSERT INTO action_intents VALUES (?,?,?,?,?)').run(i.intent_id, T, i.action ?? 'dispatch_staging_candidate', i.status, i.candidate_sha ?? RES.candidate_sha); return d }
const obs = (latest, sr = { reservation_id: RES.reservation_id, candidate_sha: RES.candidate_sha, state: 'held' }) => ({ details: { staging_runs: [], latest_staging_dispatch: latest, staging_reservation: sr } })
const P = (d, o) => stagingReleaseProblem({ db: d, taskId: T, reservation: RES, observation: o })

test('S-U1: an unresolved staging dispatch intent (intended / dispatched / uncertain) refuses the release even with a valid idle observation naming it', () => {
  for (const status of ['intended', 'dispatched', 'uncertain']) { const d = db([{ intent_id: 'i1', status }]); assert.equal(P(d, obs({ intent_id: 'i1', status: 'succeeded', candidate_sha: RES.candidate_sha })), 'STAGING.INTENT_UNRESOLVED', status) }
  assert.equal(P(db([{ intent_id: 'i1', status: 'succeeded' }, { intent_id: 'x', status: 'uncertain', action: 'publish_candidate_branch' }]), obs({ intent_id: 'i1', status: 'succeeded', candidate_sha: RES.candidate_sha })), null, 'another action\'s unresolved intent is not a staging intent')
})

test('S-U2: a read taken before the latest dispatch was conclusive, or before the reservation\'s latest head change, is stale', () => {
  const d = db([{ intent_id: 'i1', status: 'succeeded' }])
  for (const status of ['intended', 'dispatched', 'uncertain', undefined]) assert.equal(P(d, obs({ intent_id: 'i1', status, candidate_sha: RES.candidate_sha })), 'STAGING.OBSERVATION_PREDATES_RESOLUTION', String(status))
  assert.equal(P(d, obs({ intent_id: 'i1', status: 'succeeded', candidate_sha: RES.candidate_sha }, { reservation_id: RES.reservation_id, candidate_sha: 'b'.repeat(40) })), 'STAGING.OBSERVATION_HEAD_MISMATCH', 'named the earlier head')
  assert.equal(P(d, obs({ intent_id: 'i1', status: 'succeeded', candidate_sha: RES.candidate_sha }, { reservation_id: 'stg-other', candidate_sha: RES.candidate_sha })), 'STAGING.OBSERVATION_HEAD_MISMATCH', 'another reservation')
  assert.equal(P(d, obs({ intent_id: 'i1', status: 'succeeded', candidate_sha: RES.candidate_sha }, null)), 'STAGING.OBSERVATION_HEAD_MISMATCH', 'no reservation named')
})

test('S-U3: the read must name exactly the LATEST dispatch (intent id and candidate); an earlier or another dispatch, or none when one exists, is refused; the latest is accepted', () => {
  const d = db([{ intent_id: 'i1', status: 'reconciled_absent', candidate_sha: 'b'.repeat(40) }, { intent_id: 'i2', status: 'reconciled_succeeded' }])
  assert.equal(latestStagingDispatch(d, T).intent_id, 'i2', 'insertion order decides, never a clock')
  assert.equal(P(d, obs({ intent_id: 'i1', status: 'reconciled_absent', candidate_sha: 'b'.repeat(40) })), 'STAGING.OBSERVATION_DISPATCH_MISMATCH', 'the earlier dispatch')
  assert.equal(P(d, obs({ intent_id: 'i2', status: 'reconciled_succeeded', candidate_sha: 'b'.repeat(40) })), 'STAGING.OBSERVATION_DISPATCH_MISMATCH', 'right id, wrong candidate')
  assert.equal(P(d, obs(null)), 'STAGING.OBSERVATION_DISPATCH_MISMATCH', 'claims no dispatch exists')
  // WP-A (mutation S-U M3): an EARLIER dispatch of the SAME candidate (a re-dispatch after a reconciled-absent one) differs from the latest only by intent id — the candidate comparison alone cannot tell
  const same = db([{ intent_id: 'i1', status: 'reconciled_absent' }, { intent_id: 'i2', status: 'reconciled_succeeded' }])
  assert.equal(P(same, obs({ intent_id: 'i1', status: 'reconciled_absent', candidate_sha: RES.candidate_sha })), 'STAGING.OBSERVATION_DISPATCH_MISMATCH', 'the earlier dispatch of the same candidate')
  assert.equal(P(same, obs({ intent_id: 'i2', status: 'reconciled_succeeded', candidate_sha: RES.candidate_sha })), null, 'the latest dispatch of that candidate: accepted')
  assert.equal(P(d, obs({ intent_id: 'i2', status: 'reconciled_succeeded', candidate_sha: RES.candidate_sha })), null, 'the latest, conclusive: accepted')
  assert.equal(P(db(), obs(null)), null, 'no dispatch at all and the read says so: accepted')
  assert.equal(P(db(), obs({ intent_id: 'ghost', status: 'succeeded' })), 'STAGING.OBSERVATION_DISPATCH_MISMATCH', 'names a dispatch the ledger does not have')
  assert.equal(P(db(), { details: { staging_runs: [] } }), 'STAGING.OBSERVATION_NOT_DISPATCH_BOUND', 'a read that does not name the dispatch binds nothing')
  assert.equal(P(db(), {}), 'STAGING.OBSERVATION_NOT_DISPATCH_BOUND')
})

// ------------------------------------------------------------------ the restore seal and the reader, end to end (simulated harness)
const one = (h, sql, ...a) => h.ledger.db.prepare(sql).get(...a)
const raw = (h) => h.delivery.verifier.handle('observe_restore_seal', {})
const gate = (h) => new RestoreSealGate({ ledger: h.ledger, policy: h.delivery.policy, fetchSeal: async () => raw(h), now: h.clock.now, reverifyMs: 0 })
const M = (c = 'a') => ({ sha256: c.repeat(64), file: `simulated-${c}`, authority_seq: 1 })
const U = 'RESTORE.SEAL_TRANSITION_UNAUTHENTICATED'
async function heldAndSealed() {
  const h = await rh(); const a = api(h); await h.drive({ until: () => one(h, "SELECT COUNT(*) n FROM staging_reservations WHERE state='held'").n > 0, maxRounds: 800 })
  const res = one(h, "SELECT reservation_id FROM staging_reservations WHERE state='held'").reservation_id
  sealAfterRestore(h.ledger, { manifest: M(), admission: h.admitRestore(M()) }); assert.equal((await raw(h)).ok, true); assert.deepEqual(await gate(h).ensure(), { ok: true }, 'control')
  return { h, a, res }
}
const releaseWith = (h, res, envelope) => h.ledger.tx(() => { h.ledger.db.prepare("UPDATE staging_reservations SET state='released', released_at=?, release_basis='test' WHERE reservation_id=?").run(h.clock.now(), res); journalTransition(h.ledger, { table: 'staging_reservations', pk: res, to: 'released', basis: { kind: 'observation', envelope } }) })

test('S-U reader: the delivery observation names the latest staging dispatch and the task\'s reservation at its current head', async () => {
  const { h, a, res } = await heldAndSealed()
  const o = await h.delivery.verifier.handle('observe_delivery', { task_id: a }); assert.equal(o.ok, true)
  const d = o.envelope.payload.details; assert.ok(Object.hasOwn(d, 'latest_staging_dispatch')); assert.deepEqual(d.latest_staging_dispatch, latestStagingDispatch(h.ledger.db, a))
  assert.equal(d.staging_reservation.reservation_id, res); assert.equal(d.staging_reservation.candidate_sha, one(h, 'SELECT candidate_sha FROM staging_reservations WHERE reservation_id=?', res).candidate_sha); h.close()
})

test('S-U1 seal negative control: a genuine reader-signed IDLE observation journaled with the release is refused while a staging dispatch intent of the task is unresolved', async () => {
  const { h, a, res } = await heldAndSealed()
  const o = await h.delivery.verifier.handle('observe_delivery', { task_id: a }); assert.equal(o.ok, true); assert.ok((o.envelope.payload.details.staging_runs ?? []).every((x) => !['pending', 'in_progress'].includes(x.status) || x.ineligible), 'idle')
  // an UNRESOLVED staging dispatch of the task appears after the idle read (the row the authorization path would write; inserted directly — the seal judges ledger rows, not how they were written)
  const t = h.ledger.getTask(a); const cols = h.ledger.db.prepare('PRAGMA table_info(action_intents)').all()
  const row = { intent_id: 'intent-su1', task_id: a, action: 'dispatch_staging_candidate', idempotency_key: `su1:${a}`, params_digest: 'f'.repeat(64), candidate_sha: t.head_sha, policy_revision: h.delivery.policy.revision, fencing_token: t.fencing_token, evidence_ids_json: '[]', status: 'intended', created_at: h.clock.now(), updated_at: h.clock.now(), params_json: '{}' }
  for (const c of cols) if (c.notnull && c.dflt_value === null && !Object.hasOwn(row, c.name)) row[c.name] = c.type === 'INTEGER' ? 0 : ''
  const names = Object.keys(row).filter((k) => cols.some((c) => c.name === k)); h.ledger.db.prepare(`INSERT INTO action_intents(${names.join(',')}) VALUES (${names.map(() => '?').join(',')})`).run(...names.map((k) => row[k]))
  releaseWith(h, res, o.envelope)
  assert.equal((await gate(h).ensure()).code, U, 'an unresolved staging effect stays owned'); h.close()
})

test('S-U3 seal negative control: a validly signed idle observation that does not name the latest dispatch (an older reader\'s read) is refused; the legitimate controller release is accepted', async () => {
  { const { h, a, res } = await heldAndSealed()
    const o = await h.delivery.verifier.handle('observe_delivery', { task_id: a }); const p = structuredClone(o.envelope.payload); delete p.details.latest_staging_dispatch; delete p.details.staging_reservation
    releaseWith(h, res, signObservation(h, 'delivery_verifier', p)); assert.equal((await gate(h).ensure()).code, U); h.close() }
  { const { h, a, res } = await heldAndSealed()
    const o = await h.delivery.verifier.handle('observe_delivery', { task_id: a }); const p = structuredClone(o.envelope.payload); p.details.staging_reservation = { ...p.details.staging_reservation, candidate_sha: 'f'.repeat(40) }
    releaseWith(h, res, signObservation(h, 'delivery_verifier', p)); assert.equal((await gate(h).ensure()).code, U, 'a read bound to another head'); h.close() }
  { const { h, a, res } = await heldAndSealed(); await h.delivery.maybeReleaseStaging(a, 'closeout')
    assert.equal(one(h, 'SELECT state FROM staging_reservations WHERE reservation_id=?', res).state, 'released'); assert.deepEqual(await gate(h).ensure(), { ok: true }, 'the controller release with the bound read'); h.close() }
})

test('S-U runtime negative control: the controller\'s own release (maybeReleaseStaging) keeps the reservation HELD when the verified idle read does not name the latest dispatch or the current head', async () => {
  // WP-A (mutation S-U M6): before, only the seal path was exercised negatively; the runtime rule could be dropped unnoticed. releaseStaging re-checks S-U1 on its own, so the runtime rule is the ONLY
  // guard for S-U2/S-U3 at release time. The verified observation is altered after verification (as an older reader's read would look) — the rule takes an already-verified observation.
  const tamper = { 'no dispatch named': (d) => { delete d.latest_staging_dispatch }, 'an earlier head named': (d) => { d.staging_reservation = { ...d.staging_reservation, candidate_sha: 'f'.repeat(40) } },
    'another dispatch named': (d) => { d.latest_staging_dispatch = { ...d.latest_staging_dispatch, intent_id: 'intent-older' } }, 'read before the dispatch resolved': (d) => { d.latest_staging_dispatch = { ...d.latest_staging_dispatch, status: 'dispatched' } } }
  for (const [name, edit] of Object.entries(tamper)) {
    const { h, a, res } = await heldAndSealed()
    const real = h.delivery.observeDelivery.bind(h.delivery)
    h.delivery.observeDelivery = async (id) => { const v = await real(id); if (!v.ok) return v; const o = structuredClone(v.observation); edit(o.details); return { ...v, observation: o } }
    await h.delivery.maybeReleaseStaging(a, 'closeout')
    assert.equal(one(h, 'SELECT state FROM staging_reservations WHERE reservation_id=?', res).state, 'held', name)
    h.delivery.observeDelivery = real; await h.delivery.maybeReleaseStaging(a, 'closeout')
    assert.equal(one(h, 'SELECT state FROM staging_reservations WHERE reservation_id=?', res).state, 'released', `${name}: control, the untampered bound read releases`); h.close()
  }
})
