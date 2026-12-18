// D3.9 — D3.7 residual R-49 / historical F-4: an UNRESOLVED production dispatch. A production workflow_dispatch has no response body, so a lost response leaves the intent `uncertain`; absence is never concluded
// from time (observation.mjs), the reservation turns `unresolved`, production stays owned — and nothing ever moved it ("until the owner resolves it" had no implemented procedure; one silently dropped dispatch
// stopped ALL V3 production work). ORDINARY-CODE portion implemented here, against SIMULATED P10 workflow semantics (the sim workflow refuses a request after its `valid_until`; the reader attests the PINNED
// workflow definition in its signed observation):
//   (a) a production effect that stays unresolved is an OBSERVABLE owner block (once), never a silent stall; production stays OWNED;
//   (b) with the P10 request-expiry fence, absence becomes PROVABLE (observation.mjs fenceAbsenceProven): only after `valid_until` + grace, from spaced reads of a workflow at an owner-pinned blob — a late run
//       is refused by the workflow's first step, so it can never double-deploy; the re-admitted request is a NEW intent with a fresh validity;
//   (c) WITHOUT the fence (today's workflows / an unpinned blob) absence is never provable and ownership is never released.
// NOT claimed: live server-side deduplication. P10 is not integrated; the live P10 workflow, its blob pin and the owner-action design for releasing a reservation by decision are protected / owner items (doc 66).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { fenceAbsenceProven } from '../orchestrator/delivery/observation.mjs'
import { FENCE_DEFAULTS, RELEASE_DEFAULTS } from '../orchestrator/release/release-contract.mjs'
import { rh, api, st, stopped, prodDispatches } from './d37-helpers.mjs'
import { PRE_W8_RELEASE_CONTRACT } from '../orchestrator/sim/release-harness.mjs'

const one = (h, sql, ...a) => h.ledger.db.prepare(sql).get(...a)
const rows = (h) => h.ledger.db.prepare("SELECT * FROM action_intents WHERE action='production_release' ORDER BY created_at").all()
const blocks = (h) => JSON.stringify(h.ledger.db.prepare("SELECT payload_json FROM outbox WHERE kind='genuine_blocker'").all())
const reservation = (h) => one(h, "SELECT state FROM release_reservations WHERE kind='production' ORDER BY acquired_at DESC LIMIT 1")?.state
const HOUR = 3_600_000

// ----------------------------------------------------------------------------------------------- the pure rule
// Gamma C-4/C-5: the fence names the admission it was read for, and the CURRENT observation attests every counted read as a distinct, fenced acquisition of that admission (`fenced_reads`)
const AD = 'd'.repeat(64)
const attest = (rows, fence, over = {}) => rows.filter((r) => r.state === 'absent').map((r) => ({ acquisition_id: r.read_id, acquired_at: r.observed_at, admission_digest: AD, valid_until: fence.valid_until, blob_sha: fence.blob_sha, ...over }))
const obs = (state, fence, rows = [], over = {}) => ({ state, details: fence === undefined ? {} : { fence: { admission_digest: AD, ...fence }, fenced_reads: attest(rows, fence, over) } })
const F = (vu, over = {}) => ({ kind: 'workflow_request_expiry', valid_until: vu, blob_sha: 'a'.repeat(40), ...over })
const R = (state, id, at) => ({ state, read_id: id, observed_at: at })
const PV = (vu) => ({ valid_until: vu, admission_digest: AD })

test('R-49 fenceAbsenceProven: only the CURRENT absent read with the reader\'s own fence statement, every counted read taken after valid_until + grace, two distinct spaced reads, nothing ever present / conflicting', () => {
  const vu = 1_000_000; const late = vu + FENCE_DEFAULTS.graceMs; const ok = [R('absent', 'r1', late + 1), R('absent', 'r2', late + 1 + FENCE_DEFAULTS.gapMs)]
  const run = (rows, o = obs('absent', F(vu), rows), p = PV(vu)) => fenceAbsenceProven(rows, o, p)
  assert.equal(run(ok).proven, true)
  assert.equal(run(ok, obs('absent')).code, 'OBSERVATION.FENCE_NOT_ATTESTED', 'no fence statement: never provable (today\'s workflows)')
  assert.equal(run(ok, obs('absent', F(vu + 1), ok)).code, 'OBSERVATION.FENCE_NOT_ATTESTED', 'a fence for another validity')
  assert.equal(run(ok, obs('absent', F(vu), ok), { admission_digest: AD }).proven, false, 'the request itself carries no valid_until')
  assert.equal(run(ok, obs('present', F(vu), ok)).proven, false)
  const pr = [...ok, R('present', 'r3', late + 5)]; assert.equal(run(pr, obs('absent', F(vu), pr)).code, 'OBSERVATION.PRESENT_SEEN', 'present wins forever')
  const cf = [...ok, R('conflict', 'r3', late + 5)]; assert.equal(run(cf, obs('absent', F(vu), cf)).code, 'OBSERVATION.CONFLICT_SEEN')
  const early = [R('absent', 'r1', vu + 1), R('absent', 'r2', vu + 100_000)]; assert.equal(run(early).proven, false, 'reads before valid_until + grace do not count (a run could still start)')
  const one = [R('absent', 'r1', late + 1)]; assert.equal(run(one).code, 'OBSERVATION.FENCE_ABSENCE_NOT_YET_PROVEN', 'one read is not enough')
  const twice = [R('absent', 'r1', late + 1), R('absent', 'r1', late + 1 + FENCE_DEFAULTS.gapMs)]; assert.equal(run(twice, obs('absent', F(vu), [twice[0]])).code, 'OBSERVATION.FENCE_ABSENCE_NOT_YET_PROVEN', 'the SAME read counted twice is one read')
  const close = [R('absent', 'r1', late + 1), R('absent', 'r2', late + 2)]; assert.equal(run(close).code, 'OBSERVATION.FENCE_READS_TOO_CLOSE')
})

test('Gamma C-4/C-5 fence binding: the fence must name THIS admission, and only reads the current observation attests as distinct fenced acquisitions of exactly this admission, fence and time are counted', () => {
  const vu = 1_000_000; const late = vu + FENCE_DEFAULTS.graceMs; const ok = [R('absent', 'acq-1', late + 1), R('absent', 'acq-2', late + 1 + FENCE_DEFAULTS.gapMs)]
  assert.equal(fenceAbsenceProven(ok, obs('absent', F(vu), ok), PV(vu)).proven, true, 'control')
  assert.equal(fenceAbsenceProven(ok, { state: 'absent', details: { fence: { ...F(vu), admission_digest: 'e'.repeat(64) }, fenced_reads: attest(ok, F(vu)) } }, PV(vu)).code, 'OBSERVATION.FENCE_ADMISSION_MISMATCH', 'a fence read for another admission')
  assert.equal(fenceAbsenceProven(ok, obs('absent', F(vu), ok), { valid_until: vu }).code, 'OBSERVATION.FENCE_ADMISSION_MISMATCH', 'a request that names no admission')
  assert.equal(fenceAbsenceProven(ok, obs('absent', F(vu), []), PV(vu)).code, 'OBSERVATION.FENCE_ABSENCE_NOT_YET_PROVEN', 'ledger rows the reader does not attest count for nothing (a re-signed cached read, a row from another view)')
  for (const [over, why] of [[{ admission_digest: 'e'.repeat(64) }, 'another admission'], [{ blob_sha: 'b'.repeat(40) }, 'another fence blob'], [{ valid_until: vu + 1 }, 'another validity']]) assert.equal(fenceAbsenceProven(ok, obs('absent', F(vu), ok, over), PV(vu)).proven, false, why)
  const moved = { state: 'absent', details: { fence: { ...F(vu), admission_digest: AD }, fenced_reads: attest(ok, F(vu)).map((a, i) => (i === 1 ? { ...a, acquired_at: a.acquired_at + 1 } : a)) } }
  assert.equal(fenceAbsenceProven(ok, moved, PV(vu)).proven, false, 'an attested time that is not the row\'s time is not that read')
  const partial = obs('absent', F(vu), [ok[0]]); assert.equal(fenceAbsenceProven(ok, partial, PV(vu)).code, 'OBSERVATION.FENCE_ABSENCE_NOT_YET_PROVEN', 'only attested reads count')
})

// ----------------------------------------------------------------------------------------------- (a) + (c): no fence
test('R-49 (a)/(c) without the P10 fence: a dispatch that never reached the remote stays UNRESOLVED forever — nothing is re-dispatched, production stays OWNED, and the stall is an OBSERVABLE owner block (once), never silent', async () => {
  const h = await rh({ contract: PRE_W8_RELEASE_CONTRACT }); const a = api(h); h.github.inject('dispatch_workflow', 'timeout_before') // W8: the pre-P10 world (no fence) is modelled explicitly
  await h.drive({ until: () => rows(h).length > 0 && rows(h)[0].status === 'uncertain', maxRounds: 1500 }); assert.equal(rows(h)[0].status, 'uncertain'); assert.equal(prodDispatches(h, 'production-release.yml').length, 0, 'the dispatch never reached production')
  // the owner-block bound (6 h) passes: observable, once
  await h.drive({ until: () => st(h, a) === 'blocked', maxRounds: 600 }); assert.equal(st(h, a), 'blocked'); assert.match(blocks(h), /PRODUCTION_EFFECT_UNRESOLVED/)
  assert.equal(one(h, "SELECT COUNT(*) c FROM recovery_history WHERE kind='production_effect_unresolved'").c, 1); assert.equal(reservation(h), 'unresolved', 'production stays OWNED')
  h.clock.advance(5 * 24 * HOUR); await h.drive({ maxRounds: 200 })
  assert.equal(rows(h).length, 1, 'never a second intent without proof'); assert.equal(rows(h)[0].status, 'uncertain', 'absence is NEVER concluded from time or reads alone'); assert.equal(prodDispatches(h, 'production-release.yml').length, 0, 'never re-dispatched')
  assert.equal(reservation(h), 'unresolved'); assert.equal(one(h, "SELECT COUNT(*) c FROM recovery_history WHERE kind='production_effect_unresolved'").c, 1, 'announced once, not per poll')
  // unblocking the TASK (an owner decision about the task) does not release the production reservation
  assert.ok(h.engine.ownerResolve(a, 'owner-test-r49').ok); await h.drive({ maxRounds: 100 }); assert.equal(reservation(h), 'unresolved', 'a task decision never touches the reservation'); h.close()
})

test('R-49 (c): the fence needs the OWNER-PINNED workflow blob — a workflow definition the reader sees at an unpinned blob proves nothing', async () => {
  const h = await rh({ p10: true }); const a = api(h); void a; h.issuers.delivery_verifier.p10WorkflowBlobs = Object.freeze(['f'.repeat(40)]) // the pin names another blob than the one the workflow is at
  h.github.inject('dispatch_workflow', 'timeout_before')
  await h.drive({ until: () => rows(h).length > 0 && rows(h)[0].status === 'uncertain', maxRounds: 1500 }); h.clock.advance(3 * HOUR); await h.drive({ maxRounds: 300 })
  assert.equal(rows(h)[0].status, 'uncertain', 'unpinned workflow blob: absence not provable'); assert.equal(reservation(h), 'unresolved'); assert.equal(prodDispatches(h, 'production-release.yml').length, 0); h.close()
})

// ----------------------------------------------------------------------------------------------- (b): the fence
test('R-49 (b) with the simulated P10 fence: a dispatch that never reached the remote is PROVEN absent only after valid_until + grace from spaced reads of the pinned workflow; the request is then re-admitted with a fresh validity as a NEW intent and the release completes — exactly one run ever reached production', async () => {
  const h = await rh({ p10: true }); const a = api(h); h.github.inject('dispatch_workflow', 'timeout_before')
  await h.drive({ until: () => rows(h).length > 0 && rows(h)[0].status === 'uncertain', maxRounds: 1500 })
  const first = rows(h)[0]; const p1 = JSON.parse(first.params_json); assert.ok(Number.isSafeInteger(p1.valid_until), 'the request carries the reader-signed validity'); assert.ok(p1.valid_until > h.clock.now())
  // before valid_until + grace nothing is provable
  await h.drive({ until: () => h.clock.now() > p1.valid_until + FENCE_DEFAULTS.graceMs, maxRounds: 400 }); assert.ok(h.clock.now() > p1.valid_until)
  const r = await h.drive({ until: () => st(h, a) === 'completed' || stopped(h, a), maxRounds: 2500 }); assert.ok(r.done && st(h, a) === 'completed', `${st(h, a)} ${h.ledger.getSuspension(a)?.cause ?? ''} ${blocks(h).slice(0, 200)}`)
  const all = rows(h); assert.equal(all[0].status, 'reconciled_absent', 'the first intent was PROVEN absent by the fence'); assert.ok(all.length >= 2); assert.equal(prodDispatches(h, 'production-release.yml').length, 1, 'exactly one run ever reached production')
  const p2 = JSON.parse(all.at(-1).params_json); assert.ok(p2.valid_until > p1.valid_until, 'a fresh validity'); assert.equal(prodDispatches(h, 'production-release.yml')[0].inputs.admission_valid_until, String(p2.valid_until))
  assert.equal(one(h, "SELECT state FROM releases").state, 'verified_healthy'); h.close()
})

test('R-49 (b) late arrival: after the fence proved the dispatch absent and the release completed under a NEW request id, the original dispatch LANDS late — the WORKFLOW refuses it (REQUEST_EXPIRED), production is untouched, and exactly ONE run ever deployed', async () => {
  const h = await rh({ p10: true, gh: { delayedEffectMs: 3 * HOUR } }); const a = api(h); h.github.inject('dispatch_workflow', 'delay_effect')
  const r = await h.drive({ until: () => st(h, a) === 'completed' || stopped(h, a), maxRounds: 3500 }); assert.ok(r.done && st(h, a) === 'completed', `${st(h, a)} ${h.ledger.getSuspension(a)?.cause ?? ''} ${blocks(h).slice(0, 200)}`)
  const intents = rows(h); assert.equal(intents[0].status, 'reconciled_absent', 'the delayed first dispatch was proven absent by the fence while it had not landed'); assert.notEqual(JSON.parse(intents[0].params_json).request_id, JSON.parse(intents.at(-1).params_json).request_id, 'the re-issue uses a NEW request id')
  const runtime = JSON.stringify(h.production.s.runtime); const releases = h.production.s.releases.length
  h.clock.advance(4 * HOUR); await h.drive({ maxRounds: 40 }); h.production.tick()
  const runs = h.production.s.runs.filter((x) => x.workflow.endsWith('production-release.yml')); const ev = (x) => h.production.s.artifacts[x.id]?.['production-release-evidence']
  assert.equal(runs.length, 2, 'the late original dispatch DID land'); const late = runs.find((x) => ev(x)?.refusal === 'REQUEST_EXPIRED'); assert.ok(late, 'the workflow refused the late request (REQUEST_EXPIRED)'); assert.equal(ev(late).mutations.api, 'not_started', 'before any production access')
  assert.equal(JSON.stringify(h.production.s.runtime), runtime, 'production was not touched by the late run'); assert.equal(h.production.s.releases.length, releases); assert.equal(runs.filter((x) => ev(x)?.disposition === 'released').length, 1, 'exactly ONE run deployed'); h.close()
})

test('R-49 (b) bounded: a dispatch that is lost EVERY time is re-issued at most maxAbsentRetries times (new request id each time), then the release is suspended and the tasks are owner-blocked PRODUCTION_DISPATCH_REPEATEDLY_ABSENT — production stays owned, nothing ever reached it', async () => {
  const h = await rh({ p10: true }); const a = api(h); h.github.inject('dispatch_workflow', 'timeout_before', 99)
  const r = await h.drive({ until: () => st(h, a) === 'blocked' || stopped(h, a) || st(h, a) === 'completed', maxRounds: 6000 }); assert.equal(st(h, a), 'blocked', `${st(h, a)} ${h.ledger.getSuspension(a)?.cause ?? ''}`); void r
  assert.match(blocks(h), /PRODUCTION_DISPATCH_REPEATEDLY_ABSENT/); assert.equal(one(h, "SELECT COUNT(*) c FROM production_recoveries WHERE strategy='retry_release'").c, 2, 'two re-issues, then the bound')
  const ids = rows(h).map((x) => JSON.parse(x.params_json).request_id); assert.equal(new Set(ids).size, ids.length, 'a new request id every time'); assert.equal(prodDispatches(h, 'production-release.yml').length, 0, 'nothing ever reached production')
  assert.equal(one(h, 'SELECT state FROM releases').state, 'suspended'); assert.equal(one(h, "SELECT COUNT(*) c FROM recovery_history WHERE kind='release_dispatch_repeatedly_absent'").c, 1); h.close()
})

test('R-49 (b) expired admission: a request whose validity ran out BEFORE the dispatch is refused by the controller (RELEASE.ADMISSION_EXPIRED), re-admitted with a fresh validity and only then dispatched — the dispatched request is never already expired', async () => {
  const h = await rh({ p10: true }); const a = api(h); const real = h.release.effects.effect.bind(h.release.effects); let stale = 0
  h.release.effects.effect = async (...args) => { if (args[1] === 'production_release' && stale === 0) { stale += 1; h.clock.advance(FENCE_DEFAULTS.requestValidityMs + 60_000) } return real(...args) } // the dispatch is attempted after the admitted validity ran out
  const r = await h.drive({ until: () => st(h, a) === 'completed' || stopped(h, a), maxRounds: 2500 }); assert.ok(r.done && st(h, a) === 'completed', `${st(h, a)} ${h.ledger.getSuspension(a)?.cause ?? ''}`)
  const d = prodDispatches(h, 'production-release.yml'); assert.equal(d.length, 1, 'one dispatch'); assert.ok(Number(d[0].inputs.admission_valid_until) > d[0].at, 'the dispatched request was still valid when it was sent')
  assert.equal(h.production.s.runs.filter((x) => h.production.s.artifacts[x.id]?.['production-release-evidence']?.refusal === 'REQUEST_EXPIRED').length, 0, 'the workflow never had to refuse it'); h.close()
})

test('R-49 constants: the fence rule is conservative (grace >= 5 min, >= 2 reads, spaced) and the contract declares the OWNER-PINNED P10 fence (W8: request expiry on, the two workflow blobs in release, rollback order)', async () => {
  const { REPOSITORY_RELEASE_CONTRACT } = await import('../orchestrator/release/release-contract.mjs')
  assert.ok(FENCE_DEFAULTS.graceMs >= 5 * 60_000 && FENCE_DEFAULTS.minReads >= 2 && FENCE_DEFAULTS.gapMs >= 60_000); assert.equal(REPOSITORY_RELEASE_CONTRACT.p10.request_expiry_input, true); assert.deepEqual([...REPOSITORY_RELEASE_CONTRACT.p10.workflow_blobs], ['5e3e30b26a4088415680770f4e61ecaa07b840dc', '124a732ab3b3a984d684317104fb7fe03dac742a'])
  assert.ok(RELEASE_DEFAULTS.unresolvedEffectAfterMs >= 6 * HOUR)
})
