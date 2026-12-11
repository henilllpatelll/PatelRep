// D3.9 — D3.7 release-controller residuals R-45 (atomic retry reservation), R-46 (atomic terminal paths, per-item containment, bounded escalation), R-47 (bounded missing-evidence wait that keeps production
// owned) and R-48 (dedicated coverage of the review-M4 completion sweep). SIMULATED: the P8 test configuration of the release harness (disposable authority copy, simulated GitHub / production, fixture clock).
// Nothing here is live evidence and no activation gate is closed by it.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { RELEASE_DEFAULTS, WORKFLOWS } from '../orchestrator/release/release-contract.mjs'
import { rh, api, st, until, prodDispatches, tmp } from './d37-helpers.mjs'

const one = (h, sql, ...a) => h.ledger.db.prepare(sql).get(...a)
const count = (h, sql, ...a) => one(h, sql, ...a).c
const crash = () => Object.assign(new Error('SIM_CRASH'), { code: 'SIM_CRASH' })
const reservation = (h) => one(h, "SELECT state FROM release_reservations WHERE kind='production' ORDER BY acquired_at DESC LIMIT 1")?.state
const blockCodes = (h, id) => JSON.stringify(h.ledger.db.prepare("SELECT payload_json FROM outbox WHERE kind='genuine_blocker' AND task_id=?").all(id))

test('R-45: a crash INSIDE the retry transaction leaves no retry reservation and no reset (previously: the row survived alone, naming a never-dispatched request id and spending the retry budget); after a restart exactly one retry is dispatched and the release completes', async () => {
  const root = tmp('dh39-r45-'); let h = await rh({ root, prod: { deployPlan: ['infra_before_production', 'ok'] } }); const a = api(h)
  const real = h.release.endRecovery.bind(h.release); let armed = true
  h.release.endRecovery = (rec, state, d) => { if (armed && rec.strategy === 'retry_release') { armed = false; throw crash() } return real(rec, state, d) }
  let crashed = false; try { await h.drive({ until: () => false, maxRounds: 1200 }) } catch (e) { crashed = e?.code === 'SIM_CRASH' }
  assert.ok(crashed, 'the crash was injected inside the retry transaction')
  assert.equal(count(h, "SELECT COUNT(*) c FROM production_recoveries WHERE strategy='retry_release'"), 0, 'the retry reservation rolled back with the reset')
  const rel = one(h, 'SELECT * FROM releases'); assert.notEqual(rel.state, 'planned', 'the release was NOT reset to planned without its reservation'); assert.equal(rel.request_id, one(h, 'SELECT request_id FROM releases').request_id)
  assert.equal(prodDispatches(h, 'production-release.yml').length, 1, 'only the first (failed-before-production) request so far'); const clock = h.clock; h.close()
  h = await rh({ root, clock, prod: { deployPlan: ['infra_before_production', 'ok'] } }) // restart on the persisted ledger and the same simulated world
  assert.ok((await h.drive({ until: until(h, a, 'completed'), maxRounds: 1200 })).done && st(h, a) === 'completed', `${st(h, a)} ${h.ledger.getSuspension(a)?.cause ?? ''}`)
  const d = prodDispatches(h, 'production-release.yml'); assert.equal(d.length, 2, 'exactly ONE retry after the restart, never a lost budget'); assert.notEqual(d[0].inputs.automation_source_run_id, d[1].inputs.automation_source_run_id)
  const retry = h.ledger.db.prepare("SELECT * FROM production_recoveries WHERE strategy='retry_release'").all(); assert.equal(retry.length, 1); assert.equal(retry[0].state, 'succeeded')
  assert.equal(JSON.parse(retry[0].detail_json).request_id, d[1].inputs.automation_source_run_id, 'the reserved request id is the one that was dispatched'); h.close()
})

test('R-47: a successful release run whose evidence artifact is missing waits WITH production owned, escalates exactly once after the bound (atomic owner block RELEASE_EVIDENCE_MISSING), never concludes by time, and proceeds when the evidence appears', async () => {
  const h = await rh({ prod: { deployPlan: ['no_artifact'] } }); const a = api(h)
  await h.drive({ until: () => !!one(h, "SELECT 1 FROM meta WHERE key LIKE 'release_evidence_pending:%'"), maxRounds: 1200 })
  const rel0 = one(h, 'SELECT * FROM releases'); assert.equal(rel0.state, 'requested'); assert.equal(reservation(h), 'held'); assert.notEqual(st(h, a), 'blocked')
  const since = Number(one(h, "SELECT value v FROM meta WHERE key LIKE 'release_evidence_pending:%'").v)
  // (the harness jumps the fixture clock to the next persisted wake-up, so the bound is checked against the recorded times rather than by holding the clock)
  await h.drive({ until: () => st(h, a) === 'blocked', maxRounds: 400 }); assert.equal(st(h, a), 'blocked'); assert.match(blockCodes(h, a), /RELEASE_EVIDENCE_MISSING/)
  const escalatedAt = Number(one(h, "SELECT value v FROM meta WHERE key LIKE 'release_evidence_escalated:%'").v)
  assert.ok(escalatedAt - since >= RELEASE_DEFAULTS.releaseEvidenceMaxMs, 'never escalated inside the bound'); // the escalation fires at the first release poll at or after the bound: one poll interval is at most pollMaxMs plus schedulePoll's documented +20 % jitter (delivery/state.mjs), and the harness advances
  // its fixture clock in 60 s steps. (The first D3.9 version of this assertion omitted the jitter and failed intermittently in the full registry run; corrected to the specified bound, controller unchanged.)
  assert.ok(escalatedAt - since <= RELEASE_DEFAULTS.releaseEvidenceMaxMs + Math.ceil(RELEASE_DEFAULTS.pollMaxMs * 1.2) + 60_000, `escalated within one jittered poll interval of the bound (${escalatedAt - since - RELEASE_DEFAULTS.releaseEvidenceMaxMs} ms over)`)
  assert.equal(one(h, 'SELECT state FROM releases').state, 'requested'); assert.equal(reservation(h), 'held')
  assert.equal(count(h, "SELECT COUNT(*) c FROM recovery_history WHERE kind='release_evidence_missing'"), 1); assert.equal(count(h, "SELECT COUNT(*) c FROM outbox WHERE kind='delivery_status' AND payload_json LIKE '%release_evidence_missing%'"), 1)
  h.clock.advance(3 * RELEASE_DEFAULTS.releaseEvidenceMaxMs); await h.drive({ maxRounds: 60 })
  assert.equal(count(h, "SELECT COUNT(*) c FROM recovery_history WHERE kind='release_evidence_missing'"), 1, 'escalated ONCE, not per poll'); assert.equal(one(h, 'SELECT state FROM releases').state, 'requested', 'never concluded by time')
  assert.equal(reservation(h), 'held', 'production stays OWNED while the outcome of a successful run is unknown'); assert.equal(prodDispatches(h, 'production-release.yml').length, 1, 'no second release request')
  // the artifact appears late: the release proceeds on reader-verified evidence; the blocked task is completed by the M4 sweep only after the owner resolves the block
  const run = h.production.s.runs.find((r) => r.workflow === WORKFLOWS.release); assert.ok(h.production.uploadLateArtifact(run.id))
  await h.drive({ until: () => one(h, 'SELECT state FROM releases').state === 'verified_healthy', maxRounds: 900 }); assert.equal(one(h, 'SELECT state FROM releases').state, 'verified_healthy')
  assert.equal(st(h, a), 'blocked', 'a held task is not completed behind the owner block'); assert.equal(one(h, "SELECT 1 x FROM meta WHERE key LIKE 'release_evidence_pending:%'"), undefined, 'the pending marker is cleared once evidence exists')
  assert.ok(h.engine.ownerResolve(a, 'owner-test-r47').ok); assert.ok((await h.drive({ until: until(h, a, 'completed'), maxRounds: 200 })).done && st(h, a) === 'completed', st(h, a))
  assert.equal(count(h, "SELECT COUNT(*) c FROM outbox WHERE kind='completion' AND task_id=?", a), 1); h.close()
})

test('R-48 (review M4 sweep): a task held at the moment its release is verified healthy is NOT completed then, is never stranded, and the sweep completes it exactly once after the hold ends', async () => {
  const h = await rh(); const a = api(h)
  await h.drive({ until: () => ['released', 'stabilizing'].includes(one(h, 'SELECT state FROM releases')?.state ?? ''), maxRounds: 1200 })
  assert.deepEqual(h.ledger.db.prepare('SELECT task_id FROM release_tasks').all().map((r) => r.task_id), [a])
  h.engine.applyWait(a, { kind: 'blocked', reason: 'OWNER_DECISION_REQUIRED', codes: ['OWNER_DECISION_REQUIRED:TEST_HOLD'] }); assert.equal(st(h, a), 'blocked')
  await h.drive({ until: () => one(h, 'SELECT state FROM releases').state === 'verified_healthy', maxRounds: 900 }); assert.equal(one(h, 'SELECT state FROM releases').state, 'verified_healthy')
  assert.equal(st(h, a), 'blocked', 'held at verification: not completed'); await h.drive({ maxRounds: 20 }); assert.equal(st(h, a), 'blocked', 'the sweep respects the hold on every tick'); assert.equal(count(h, "SELECT COUNT(*) c FROM outbox WHERE kind='completion'"), 0)
  assert.ok(h.engine.ownerResolve(a, 'owner-test-r48').ok); const r = await h.drive({ until: until(h, a, 'completed'), maxRounds: 200 }); assert.ok(r.done && st(h, a) === 'completed', st(h, a))
  assert.equal(count(h, "SELECT COUNT(*) c FROM outbox WHERE kind='completion' AND task_id=?", a), 1, 'completed and announced exactly once'); assert.match(one(h, "SELECT payload_json p FROM outbox WHERE kind='completion' AND task_id=?", a).p, /released_and_verified_healthy/)
  assert.ok(h.ledger.db.prepare("SELECT 1 FROM task_events WHERE task_id=? AND to_state='completed'").get(a)); await h.drive({ maxRounds: 20 }); assert.equal(count(h, "SELECT COUNT(*) c FROM outbox WHERE kind='completion'"), 1, 'idempotent sweep'); h.close()
})

test('R-46: one release step that keeps THROWING is contained (other work continues), escalates to an observable suspension after maxStepFailures, and never releases production ownership', async () => {
  const h = await rh(); const a = api(h)
  await h.drive({ until: () => one(h, 'SELECT state FROM releases')?.state === 'requested', maxRounds: 1200 }); assert.equal(reservation(h), 'held')
  const real = h.release.step.bind(h.release); h.release.step = async () => { throw Object.assign(new Error('READER_EXPLODED'), { code: 'READER_EXPLODED' }) }
  for (let i = 0; i < RELEASE_DEFAULTS.maxStepFailures + 3 && !h.ledger.getSuspension(a); i += 1) { await h.release.tick(); h.clock.advance(RELEASE_DEFAULTS.pollMaxMs + 1000) }
  assert.equal(h.ledger.getSuspension(a)?.cause, 'RELEASE_STEP_FAILING', 'bounded escalation into an OBSERVABLE suspension')
  assert.equal(count(h, "SELECT COUNT(*) c FROM recovery_history WHERE kind='release_step_error'"), RELEASE_DEFAULTS.maxStepFailures, 'each failure recorded, exactly up to the bound')
  assert.equal(one(h, 'SELECT state FROM releases').state, 'requested', 'the release state is never changed by containment'); assert.equal(reservation(h), 'held', 'production ownership is retained')
  const t = await h.release.tick(); assert.equal(t.busy, undefined, 'the tick itself completes (nothing escaped)')
  h.release.step = real; assert.equal(prodDispatches(h, 'production-release.yml').length, 1); h.close()
})

test('R-46: the recovery CONFLICT path (end row, release state, owner block) is ONE transaction — a failure inside it leaves the recovery row and the release unchanged; the next attempt applies all of it', async () => {
  const h = await rh({ prod: { deployPlan: ['smoke_fail'], autoRollbackEnabled: false, rollbackFail: true } }); const a = api(h)
  const real = h.release.ownerBlock.bind(h.release); let armed = true
  h.release.ownerBlock = (ids, code) => { if (armed && /^PRODUCTION_RECOVERY_FAILED/.test(code)) { armed = false; throw Object.assign(new Error('BLOCK_WRITE_FAILED'), { code: 'BLOCK_WRITE_FAILED' }) } return real(ids, code) }
  await h.drive({ until: () => !armed, maxRounds: 1200 }); assert.equal(armed, false, 'the failure path was reached')
  const rec = one(h, "SELECT state FROM production_recoveries WHERE strategy='dispatch_rollback'"); assert.equal(rec.state, 'started', 'the end row rolled back with the failed owner block (previously: failed row, suspended release, no block)')
  assert.notEqual(one(h, 'SELECT state FROM releases').state, 'suspended'); assert.notEqual(st(h, a), 'blocked')
  await h.drive({ until: () => st(h, a) === 'blocked', maxRounds: 900 }); assert.equal(st(h, a), 'blocked'); assert.equal(one(h, "SELECT state FROM production_recoveries WHERE strategy='dispatch_rollback'").state, 'failed'); assert.equal(one(h, 'SELECT state FROM releases').state, 'suspended')
  assert.match(blockCodes(h, a), /PRODUCTION_RECOVERY_FAILED/); h.close()
})

test('D3.9 liveness (found by the containment test): a never-dispatched, superseded merge intent of an ALREADY-MERGED task is inert — it does not count as "merge in flight" and does not hold the release plan; a live intended merge of a waiting task still does', async () => {
  const h = await rh(); const a = api(h); await h.drive({ until: () => st(h, a) === 'merged', maxRounds: 1500 }); const L = h.ledger
  const live = one(h, "SELECT * FROM action_intents WHERE action='merge_pull_request' ORDER BY created_at DESC LIMIT 1"); assert.ok(live)
  // an OLDER, never-dispatched intent for the same task (what a superseded / expired authorization leaves behind)
  L.db.exec("DROP TRIGGER IF EXISTS action_intents_identity_immutable"); for (const t of L.db.prepare("SELECT name FROM sqlite_master WHERE type='trigger' AND tbl_name='action_intents'").all()) if (/immutable|identity|no_insert/i.test(t.name)) L.db.exec(`DROP TRIGGER IF EXISTS ${t.name}`)
  const cols = L.db.prepare('PRAGMA table_info(action_intents)').all().map((c) => c.name); const sel = cols.map((c) => ({ intent_id: "'in-stale-test'", idempotency_key: "'merge:stale-test'", status: "'intended'", dispatched_at: 'NULL', superseded_by: 'NULL', created_at: 'created_at - 1000' }[c] ?? c)).join(',')
  L.db.prepare(`INSERT INTO action_intents(${cols.join(',')}) SELECT ${sel} FROM action_intents WHERE intent_id=?`).run(live.intent_id)
  assert.equal(h.release.mergesInFlight(), 0, 'the task has merged: the stale intended intent is inert')
  L.db.prepare("UPDATE tasks SET state='merge_eligible' WHERE task_id=?").run(a); L.db.prepare("UPDATE action_intents SET status='intended', dispatched_at=NULL WHERE intent_id=?").run(live.intent_id); assert.equal(h.release.mergesInFlight(), 1, 'a LIVE intended merge of a waiting task still holds the plan (the OLDER one does not)')
  L.db.prepare("UPDATE action_intents SET status='dispatched' WHERE intent_id='in-stale-test'").run(); L.db.prepare("UPDATE action_intents SET status='reconciled_succeeded' WHERE intent_id=?").run(live.intent_id); assert.equal(h.release.mergesInFlight(), 1, 'a DISPATCHED merge may exist at the remote: it counts whatever the task state')
  L.db.prepare("UPDATE tasks SET state='merged' WHERE task_id=?").run(a); L.db.prepare("UPDATE action_intents SET status='uncertain' WHERE intent_id='in-stale-test'").run(); assert.equal(h.release.mergesInFlight(), 1, 'an UNCERTAIN merge counts'); h.close()
})
