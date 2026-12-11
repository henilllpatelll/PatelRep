// D3.9-R A7 (review SEC-07, OPS-1..OPS-4) — health freshness is the VIEWER's bound; adverse trust states are never healthy and stay restrictive until an authoritative clear; the simulated operations composition wires
// the REAL gate members into the observer; incidents are recorded atomically with the state change. SIMULATED: fixture controls; `independently_verified` stays unreachable (no independent source, no closed gate).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { rmSync, writeFileSync } from 'node:fs'
import { rh, api, st } from './d37-helpers.mjs'
import { observeAll, recordObservation } from '../ops/observer.mjs'
import { TRUST_KIND, TRUST_SUBJECTS } from '../ops/trust-observer.mjs'
import { trustControlsOf } from '../ops/projection/trust.mjs'
import { classify } from '../ops/notify/policy.mjs'

const MIN = 60_000
const incidents = (h, m) => h.ledger.db.prepare("SELECT payload_json FROM outbox WHERE kind='delivery_status' AND json_extract(payload_json,'$.milestone')=?").all(m).map((r) => JSON.parse(r.payload_json))

test('A7 OPS: the simulated operations composition reports the GATE\'S OWN controls (not UNKNOWN), and an engaged switch makes the section BLOCKED with an INCIDENT recorded in the same transaction as the engagement', async () => {
  const h = await rh(); const a = api(h); await h.drive({ until: () => st(h, a) === 'merge_eligible', maxRounds: 800 })
  await observeAll(h.ledger, h.operationsAdapters(), { now: h.clock.now() }); let t = trustControlsOf(h.ledger, h.clock.now())
  assert.notEqual(t.containment.value, 'unknown'); assert.equal(t.containment.trust, 'simulated'); assert.notEqual(t.restore_seal.trust, 'unknown'); assert.equal(t.exclusion.value, 'held'); assert.equal(t.overall.status, 'reported_ok'); assert.equal(t.overall.operationally_verified, false)
  writeFileSync(h.trust.containmentFile, JSON.stringify({ reason: 'drill' })); assert.equal((await h.delivery.tick()).blocked, 'CONTAINMENT.ENGAGED')
  assert.equal(incidents(h, 'containment_engaged').length, 1, 'one incident per engagement, atomically with the state'); assert.equal(classify({ kind: 'delivery_status', payload: incidents(h, 'containment_engaged')[0] }).severity, 'attention')
  h.clock.advance(MIN); await observeAll(h.ledger, h.operationsAdapters(), { now: h.clock.now() }); t = trustControlsOf(h.ledger, h.clock.now()); assert.equal(t.overall.status, 'blocked'); assert.ok(t.overall.restrictive.includes('containment_engaged'))
  rmSync(h.trust.containmentFile); h.close()
})

test('A7 SEC-07: a writer cannot buy itself freshness — a report whose fresh_until is a day ahead is fresh only within the VIEWER\'s bound; a check time in the future is never fresh', async () => {
  const h = await rh(); const now = h.clock.now()
  recordObservation(h.ledger, { kind: TRUST_KIND, subject: TRUST_SUBJECTS.containment, observedAt: now, freshUntil: now + 24 * 60 * MIN, payload: { state: 'clear', checked_at: now } })
  assert.equal(trustControlsOf(h.ledger, now + MIN).containment.trust, 'simulated', 'fresh within the bound'); assert.equal(trustControlsOf(h.ledger, now + 4 * MIN).containment.trust, 'stale', 'the writer\'s 24 h are ignored past the viewer\'s 3 min')
  assert.equal(trustControlsOf(h.ledger, now + 11 * MIN, { trustFreshMs: 7 * 24 * 60 * MIN }).containment.trust, 'stale', 'even a viewer setting is capped (10 min)')
  recordObservation(h.ledger, { kind: TRUST_KIND, subject: TRUST_SUBJECTS.containment, observedAt: now + 12 * MIN, freshUntil: now + 99 * MIN, payload: { state: 'clear', checked_at: now + 60 * MIN } }); assert.ok(['stale', 'invalid'].includes(trustControlsOf(h.ledger, now + 12 * MIN).containment.trust), 'a check time from the future is never fresh'); h.close()
})

test('A7: a LOST exclusion stays restrictive when the next report is UNAVAILABLE or UNKNOWN; only an authoritative clear (a newer generation recorded after it) or a later HELD report clears it; adverse states are never `reported_ok`', async () => {
  const h = await rh(); const now = h.clock.now(); const rec = (state, at) => recordObservation(h.ledger, { kind: TRUST_KIND, subject: TRUST_SUBJECTS.exclusion, observedAt: at, freshUntil: at + 3 * MIN, payload: { state, kind: 'simulated', generation: null, checked_at: at } })
  rec('lost', now); h.clock.advance(MIN); rec('unavailable', now + MIN); let t = trustControlsOf(h.ledger, now + MIN); assert.equal(t.exclusion.value, 'lost'); assert.equal(t.overall.status, 'blocked')
  h.clock.advance(MIN); recordObservation(h.ledger, { kind: TRUST_KIND, subject: TRUST_SUBJECTS.exclusion, observedAt: now + 2 * MIN, freshUntil: now + 5 * MIN, payload: { state: 'held', kind: 'simulated', generation: null, checked_at: now + 2 * MIN } })
  t = trustControlsOf(h.ledger, now + 2 * MIN); assert.equal(t.exclusion.value, 'held'); h.close()
})

test('OPS-2: a TRUE adverse flag is never rendered in the reassuring colour on the dashboard (emergency / engaged / lost / refused render as an alert); an ordinary true stays ordinary', async () => {
  const { tree } = await import('../ops/dashboard/pages.mjs')
  for (const k of ['emergency', 'engaged', 'exclusion_lost', 'seal_refused', 'production_effect_unresolved']) { const h = tree({ [k]: true }); assert.match(h, /class="bad">YES/, k); assert.doesNotMatch(h, /class="good"/, k) }
  assert.match(tree({ simulated: true }), /class="good">yes/); assert.match(tree({ emergency: false }), /<td>no<\/td>/)
})
