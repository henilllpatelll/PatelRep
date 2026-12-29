// D3.7-F automated recovery: deterministic classification, lowest-cost safe strategy, the EXISTING rollback path, circuit breaker, budgets, unsafe-rollback refusal (SIMULATED).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { chooseStrategy, classifyFailure } from '../orchestrator/release/recovery-policy.mjs'
import { RELEASE_DEFAULTS } from '../orchestrator/release/release-contract.mjs'
import { rh, api, st, until, prodDispatches, ownerActions } from './d37-helpers.mjs'

const A0 = { total: 0, retry_release: 0, dispatch_rollback: 0, forward_fix: 0, reobserve: 0 }
const choose = (cls, o = {}) => chooseStrategy({ failure: { class: cls, rollback_class: true }, production: o.production ?? { release: { mutations: { database: 'no_change' } }, busy: false }, attempts: { ...A0, ...(o.attempts ?? {}) }, limits: RELEASE_DEFAULTS, forwardFixAuthorized: o.ff ?? true })

test('deterministic classification and the lowest-cost SAFE strategy (no model): rollback never over a database change, once per target, never while production is busy; security / credentials stop at once', () => {
  const rel = (disposition, mutations, extra = {}) => ({ release: { status: 'completed', disposition, mutations, release_sha: 'a'.repeat(40), ...extra }, runtime: { sha: 'b'.repeat(40), healthy: true } })
  const c = (code, production = null) => classifyFailure({ code, production }).class
  assert.equal(c('GITHUB.RATE_LIMITED'), 'rate_limited'); assert.equal(c('READER.PRODUCTION_UNREACHABLE'), 'provider_outage'); assert.equal(c('GITHUB.UNAUTHENTICATED'), 'credentials_invalid'); assert.equal(c('SECURITY_INCIDENT_REPORTED'), 'security_incident')
  assert.equal(c('GITHUB.MERGE_CONFLICT'), 'merge_conflict'); assert.equal(c('ISSUER.TARGET_CI_NOT_GREEN'), 'ci_failure'); assert.equal(c(null), 'unknown_remote_state')
  assert.equal(c(null, rel('refused_before_release_eligibility', {}, { refusal: 'PROVENANCE_REFUSED' })), 'release_workflow_refused'); assert.equal(c(null, rel('refused_before_release_eligibility', {}, { refusal: 'NOT_ELIGIBLE' })), 'staging_failure')
  assert.equal(c(null, rel('failed_or_partial', { database: 'not_proven', api: 'not_started' })), 'database_incompatibility'); assert.equal(c(null, rel('refused_before_release_eligibility', { database: 'not_proven', api: 'not_started' })), 'temporary_infrastructure')
  assert.equal(c(null, rel('failed_or_partial', { database: 'no_change', api: 'unknown_after_attempt' })), 'deployment_failure'); assert.equal(c(null, rel('failed_or_partial', { database: 'no_change', api: 'deployed_and_verified', web: 'deployed_and_verified' }, { production_verified: false })), 'runtime_version_mismatch')
  assert.equal(c(null, { stabilization: { outcome: 'post_release_regression' } }), 'post_release_regression'); assert.equal(c('ISSUER.RUNTIME_NOT_THE_RELEASE'), 'runtime_version_mismatch'); assert.equal(c('ISSUER.HEALTH_READ_FAILED'), 'post_release_regression')
  assert.equal(choose('post_release_regression', { production: { incident: { rollback_run_id: 7 }, release: { mutations: { database: 'no_change' } } } }).strategy, 'observe_existing_rollback', 'the existing automation acts: observe, never a second rollback')
  assert.equal(choose('post_release_regression').strategy, 'dispatch_rollback'); assert.equal(choose('post_release_regression', { attempts: { dispatch_rollback: 1 } }).strategy, 'forward_fix', 'circuit breaker: one rollback, then a fix')
  assert.equal(choose('post_release_regression', { production: { release: { mutations: { database: 'verified_applied' } } } }).code, 'RECOVERY.ROLLBACK_UNSAFE_FORWARD_FIX'); assert.equal(choose('post_release_regression', { production: { release: { mutations: { database: 'verified_applied' } } }, ff: false }).strategy, 'owner_blocker')
  assert.equal(choose('post_release_regression', { production: { busy: true, release: { mutations: { database: 'no_change' } } }, ff: false }).strategy, 'owner_blocker', 'never a rollback while another production run is active')
  assert.equal(choose('temporary_infrastructure').strategy, 'retry_release'); assert.equal(choose('temporary_infrastructure', { attempts: { retry_release: 1 } }).strategy, 'suspend', 'retry budget')
  assert.equal(choose('security_incident').strategy, 'owner_blocker'); assert.equal(choose('credentials_invalid').strategy, 'owner_blocker'); assert.equal(choose('release_workflow_refused').terminal, true)
  assert.equal(choose('database_incompatibility', { ff: false }).strategy, 'owner_blocker'); assert.equal(choose('provider_outage').strategy, 'wait_provider'); assert.equal(choose('provider_outage', { attempts: { reobserve: 6 } }).strategy, 'suspend')
  assert.equal(choose('post_release_regression', { attempts: { total: 99 } }).code, 'RECOVERY_EXHAUSTED', 'hard ceiling across every strategy')
})

test('post-release regression with the EXISTING automatic rollback: observed (not duplicated), restored runtime verified by a recovery receipt, the task never "completed"; without forward-fix authority -> genuine owner decision', async () => {
  const h = await rh({ prod: { deployPlan: ['regression'] } }); const a = api(h)
  await h.drive({ until: () => st(h, a) === 'blocked' || st(h, a) === 'completed', maxRounds: 900 })
  assert.equal(st(h, a), 'blocked'); assert.match(JSON.stringify(h.ledger.getTask(a).lifecycle), /OWNER_DECISION_REQUIRED/)
  const rec = h.ledger.db.prepare("SELECT * FROM production_recoveries WHERE strategy='observe_existing_rollback'").get(); assert.equal(rec.state, 'succeeded')
  assert.equal(prodDispatches(h, 'production-rollback.yml').filter((o) => /^v3-rec-/.test(o.inputs.automation_source_run_id ?? '')).length, 0, 'V3 dispatched no rollback of its own')
  assert.equal(h.production.s.runtime.sha, h.production.s.releases[0].sha, 'production restored to the known-good release'); assert.equal(h.ledger.db.prepare('SELECT state FROM releases').get().state, 'recovered')
  assert.ok(h.ledger.db.prepare("SELECT 1 FROM evidence WHERE evidence_type='recovery_receipt'").get()); assert.ok(h.ledger.db.prepare("SELECT 1 FROM outbox WHERE kind='genuine_blocker'").get()); h.close()
})

test('V3 rollback through production-rollback.yml when the existing automation is off: reader-admitted (known-good target, no DB change, circuit closed), dispatched once with the recovery identity, receipt-verified', async () => {
  const h = await rh({ prod: { deployPlan: ['smoke_fail'], autoRollbackEnabled: false } }); const a = api(h)
  await h.drive({ until: () => st(h, a) === 'blocked' || st(h, a) === 'completed', maxRounds: 900 })
  const v3 = prodDispatches(h, 'production-rollback.yml'); assert.equal(v3.length, 1); assert.match(v3[0].inputs.automation_source_run_id, /^v3-rec-/); assert.equal(v3[0].inputs.target_version, 'v1.8.0')
  assert.equal(h.production.s.runs.find((r) => r.workflow.endsWith('production-rollback.yml')).actor, 'patelrep-v3-recovery[bot]')
  assert.equal(h.ledger.db.prepare("SELECT state FROM production_recoveries WHERE strategy='dispatch_rollback'").get().state, 'succeeded'); assert.equal(h.production.s.runtime.health, 'ok')
  assert.equal(st(h, a), 'blocked', 'restored, but the change is not delivered: forward fix needs authority'); h.close()
})

test('doc 93: a web page that does not name its API leaves production unverified and is never a reason for a rollback; a WRONG address is one', async () => {
  const run = async (prod, incident = false) => { const h = await rh({ prod: { ...prod, autoRollbackEnabled: false } }); const a = api(h)
    if (incident) { await h.drive({ until: until(h, a, 'production_verification'), maxRounds: 900 }); const s = h.production.s; s.incidents.push({ release_run_id: s.runs.find((r) => r.workflow.endsWith('production-release.yml')).id, state: 'open', rollback_run_id: null }) }
    await h.drive({ until: () => ['blocked', 'completed', 'technical_suspension'].includes(st(h, a)), maxRounds: 900 })
    const r = { state: st(h, a), verified: h.ledger.db.prepare("SELECT COUNT(*) n FROM evidence WHERE evidence_type='production_verification'").get().n, release: h.ledger.db.prepare('SELECT state FROM releases').get().state,
      plans: h.ledger.db.prepare('SELECT strategy, failure_class FROM production_recoveries').all().map((x) => `${x.strategy}:${x.failure_class}`), rollbacks: prodDispatches(h, 'production-rollback.yml').length }
    const all = h.ledger.db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((x) => JSON.stringify(h.ledger.db.prepare(`SELECT * FROM "${x.name}"`).all())).join() // every reason the ledger holds
    r.reasons = ['API_URL_UNVERIFIED', 'API_URL_DRIFT', 'INCIDENT_OPEN'].filter((c) => all.includes(`ISSUER.${c}`)); h.close(); return r }
  assert.deepEqual(await run({ apiUrlMissing: true }), { state: 'technical_suspension', verified: 0, release: 'suspended', plans: [], rollbacks: 0, reasons: ['API_URL_UNVERIFIED'] }, 'unproven is no fault of the release: looked at again, then stopped')
  assert.deepEqual(await run({ apiUrlDrift: true }), { state: 'blocked', verified: 0, release: 'suspended', plans: ['dispatch_rollback:post_release_regression'], rollbacks: 0, reasons: ['API_URL_DRIFT'] }, 'planned, and not admitted without an open incident: the owner decides')
  const i = await run({ apiUrlMissing: true }, true); assert.equal(i.verified, 0); assert.deepEqual(i.reasons, ['INCIDENT_OPEN'], 'an open incident is judged before the address: a missing tag cannot hide it')
})

test('safe recovery impossible (a migration was applied): no automatic or V3 rollback, no reverse migration, no forward fix without authority -> the harness STOPS with a genuine owner blocker instead of bypassing anything', async () => {
  const h = await rh({ prod: { deployPlan: ['regression_with_migration'] } }); const a = api(h)
  await h.drive({ until: () => st(h, a) === 'blocked' || st(h, a) === 'completed' || !!h.ledger.getSuspension(a), maxRounds: 900 })
  assert.equal(st(h, a), 'blocked'); assert.equal(prodDispatches(h, 'production-rollback.yml').length, 0, 'no rollback of any kind over a schema change')
  assert.match(h.ledger.getTask(a).lifecycle.blocker_reason ?? '', /OWNER_DECISION_REQUIRED/); assert.equal(h.ledger.db.prepare('SELECT state FROM releases').get().state, 'suspended')
  const codes = JSON.stringify(h.ledger.db.prepare("SELECT payload_json FROM outbox WHERE kind='genuine_blocker'").all()); assert.match(codes, /ROLLBACK_UNSAFE_NO_FORWARD_FIX_AUTHORITY/)
  assert.equal(ownerActions(h), 0); assert.equal(h.ledger.db.prepare("SELECT COUNT(*) c FROM production_recoveries WHERE strategy IN ('dispatch_rollback','retry_release')").get().c, 0); h.close()
})

test('a failed rollback is an owner decision (production may be broken); production state unavailable waits within budget; a database-incompatible release changes nothing and is never rolled back', async () => {
  const h = await rh({ prod: { deployPlan: ['smoke_fail'], autoRollbackEnabled: false, rollbackFail: true } }); const a = api(h)
  await h.drive({ until: () => st(h, a) === 'blocked', maxRounds: 900 }); assert.equal(st(h, a), 'blocked')
  assert.equal(h.ledger.db.prepare("SELECT state FROM production_recoveries WHERE strategy='dispatch_rollback'").get().state, 'failed'); assert.match(JSON.stringify(h.ledger.db.prepare("SELECT payload_json FROM outbox WHERE kind='genuine_blocker'").all()), /PRODUCTION_RECOVERY_FAILED/); h.close()
  const g = await rh({ prod: { deployPlan: ['db_incompatible'] } }); const b = api(g, 'b'); const before = g.production.s.runtime.sha
  await g.drive({ until: () => st(g, b) === 'blocked' || st(g, b) === 'completed', maxRounds: 900 })
  assert.equal(st(g, b), 'blocked'); assert.equal(g.production.s.runtime.sha, before, 'nothing deployed'); assert.equal(prodDispatches(g, 'production-rollback.yml').length, 0); g.close()
  const o = await rh(); const c = api(o, 'c'); await o.drive({ until: until(o, c, 'production_verification'), maxRounds: 900 }); o.production.outage(true)
  await o.drive({ maxRounds: 30 }); assert.equal(st(o, c), 'production_verification', 'an outage is waited out, never read as healthy or unhealthy'); o.production.outage(false)
  assert.ok((await o.drive({ until: until(o, c, 'completed'), maxRounds: 400 })).done && st(o, c) === 'completed'); o.close()
})

test('review M1: a release that failed BEFORE touching production is retried under a NEW request id, and the NEW run is the one observed, receipted and verified', async () => {
  const h = await rh({ prod: { deployPlan: ['infra_before_production', 'ok'] } }); const a = api(h)
  assert.ok((await h.drive({ until: until(h, a, 'completed'), maxRounds: 1200 })).done && st(h, a) === 'completed', `${st(h, a)} ${JSON.stringify(h.ledger.getSuspension(a)?.cause ?? null)}`)
  const d = prodDispatches(h, 'production-release.yml'); assert.equal(d.length, 2); assert.notEqual(d[0].inputs.automation_source_run_id, d[1].inputs.automation_source_run_id, 'a NEW request id, never a re-send of the old one')
  assert.equal(h.ledger.db.prepare('SELECT COUNT(*) c FROM releases').get().c, 1, 'the same release identity'); assert.equal(h.ledger.db.prepare("SELECT state FROM production_recoveries WHERE strategy='retry_release'").get().state, 'succeeded')
  const rr = JSON.parse(h.ledger.db.prepare("SELECT detail_json FROM production_recoveries WHERE strategy='retry_release'").get().detail_json).request_id
  assert.equal(h.production.s.runs.find((r) => r.id === h.ledger.db.prepare('SELECT run_id FROM releases').get().run_id).inputs.automation_source_run_id, rr, 'the receipted run is the retry'); assert.equal(ownerActions(h), 0); h.close()
})
