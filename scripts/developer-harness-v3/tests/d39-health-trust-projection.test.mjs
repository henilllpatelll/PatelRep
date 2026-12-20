// D3.9-E — the TRUST CONTROLS section of the durable operations health projection: emergency containment, restore seal, single-controller exclusion. SIMULATED / fixture-tested.
// The controller REPORTS (ops/trust-observer.mjs -> append-only controller_observations); the read-only projection (ops/projection/trust.mjs) shows each report with its trust state, freshness and provenance.
// The rules under test: a fixture, a self-report, an absent field or a failed reader is NEVER shown as healthy / verified; a restriction is always shown; freshness is the time of the last CHECK, not of the last observer pass;
// the ledger's own append-only records overrule a contradicting report; the projection never writes and never triggers a check. NOT established: any OS-backed control, the real switch, the reader / witness accounts.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { rh, api } from './d37-helpers.mjs'
import { EmergencyContainment } from '../orchestrator/containment/containment.mjs'
const ctmp = () => { const d = mkdtempSync(path.join(os.tmpdir(), 'dh39-ctl-')); EmergencyContainment.initialize(d); return d } // D3.9-R A1: a containment directory is valid only once INITIALIZED
import { RestoreSealGate } from '../orchestrator/restore/restore-seal.mjs'
import { sealAfterRestore } from '../orchestrator/ledger/disaster-recovery.mjs'
import { acquireFixtureExclusion, describeExclusion, mintSimulatedExclusion } from '../orchestrator/exclusion/trusted-exclusion.mjs'
import { GenerationIssuer } from '../orchestrator/issuer/generation-issuer.mjs'
import { Ledger } from '../orchestrator/ledger/ledger.mjs'
import { nextGeneration } from '../orchestrator/exclusion/generation.mjs'
import { observeTrustControls, trackContainment, trackSealGate, TRUST_KIND, TRUST_SUBJECTS } from '../ops/trust-observer.mjs'
import { observeAll, recordObservation } from '../ops/observer.mjs'
import { createProjection } from '../ops/projection/index.mjs'
import { INDEPENDENCE_GATES, TRUST_STATES, trustState } from '../ops/projection/trust.mjs'
import { GATES } from '../orchestrator/activation-gates.mjs'
import { APPROVED_CLOSED, closedIds } from './d36-closure-fixture.mjs'
import { render } from '../ops/telegram/render.mjs'

const MIN = 60_000
const tmp = () => mkdtempSync(path.join(os.tmpdir(), 'dh39-trust-'))
const one = (h, sql, ...a) => h.ledger.db.prepare(sql).get(...a)
const proj = (h) => createProjection({ ledger: h.ledger, policy: h.delivery.policy, clock: h.clock.now })
const trust = (h) => proj(h).health().trust_controls
const MANIFEST = (c = 'a') => ({ sha256: c.repeat(64), file: 'simulated-backup', authority_seq: 1 })
const rawSeal = (h) => async () => h.delivery.verifier.handle('observe_restore_seal', {})

/** A harness whose controls are WIRED the way a controller would wire them: tracked containment, tracked seal gate, a simulated exclusion. Nothing is observed until `pass()`. */
async function wired({ restore = false } = {}) {
  const h = await rh(); const dir = ctmp(); const file = path.join(dir, 'kill-switch')
  if (restore) { api(h); await h.drive({ until: () => one(h, 'SELECT COUNT(*) n FROM evidence').n >= 2, maxRounds: 600 }); sealAfterRestore(h.ledger, { manifest: MANIFEST(), admission: h.admitRestore(MANIFEST()) }); await rawSeal(h)() }
  const containment = trackContainment(new EmergencyContainment({ file, ledger: h.ledger, now: h.clock.now }), { now: h.clock.now })
  const gate = trackSealGate(new RestoreSealGate({ ledger: h.ledger, policy: h.delivery.policy, fetchSeal: rawSeal(h), now: h.clock.now, reverifyMs: 0 }), h.ledger, { now: h.clock.now })
  const exclusion = mintSimulatedExclusion()
  const controls = { containment, restoreSeal: gate, exclusion }
  const tick = async () => { await containment.ensure(); await gate.ensure() }
  const pass = () => observeTrustControls(h.ledger, controls, { now: h.clock.now() })
  return { h, dir, file, containment, gate, exclusion, controls, tick, pass, close: () => { try { rmSync(dir, { recursive: true, force: true }) } catch { /* temp */ } h.close() } }
}

test('NOTHING reported: every control is UNKNOWN, no positive claim is shown, and the overall status is never "verified" — an absent field is not a healthy one', async () => {
  const h = await rh(); const t = trust(h)
  for (const k of ['containment', 'restore_seal', 'exclusion']) { assert.equal(t[k].trust, 'unknown', k); assert.notEqual(t[k].value, 'clear'); assert.notEqual(t[k].value, 'held'); assert.notEqual(t[k].value, 'restored_sealed'); assert.equal(t[k].report.status, 'unknown'); assert.equal(t[k].provenance.independent, false) }
  assert.equal(t.containment.value, 'unknown'); assert.equal(t.exclusion.value, 'unknown'); assert.equal(t.overall.operationally_verified, false); assert.equal(t.overall.independently_verified_controls, 0)
  assert.match(t.overall.note, /SIMULATED/); assert.ok(TRUST_STATES.includes('independently_verified'))
  assert.deepEqual(observeTrustControls(h.ledger, undefined), { ok: true, skipped: true }); assert.equal(one(h, "SELECT COUNT(*) n FROM controller_observations WHERE subject LIKE 'trust:%'").n, 0, 'no trust object -> nothing recorded, not a fabricated "clear"')
  h.close()
})

test('a CURRENT report of fixture-tested controls is SIMULATED, never verified; containment clear / exclusion held / an unrestored ledger are shown with their limitations and open gates; independent verification stays 0', async () => {
  const w = await wired(); await w.tick(); assert.equal(w.pass().ok, true); const t = trust(w.h)
  assert.deepEqual([t.containment.value, t.containment.trust], ['clear', 'simulated']); assert.deepEqual([t.restore_seal.value, t.restore_seal.trust], ['not_restored', 'simulated']); assert.deepEqual([t.exclusion.value, t.exclusion.trust], ['held', 'simulated'])
  assert.equal(t.exclusion.acceptable_for_live, false); assert.equal(t.exclusion.os_backed, false); assert.ok(t.exclusion.limitations.some((l) => /G-CONTROLLER-EXCLUSION/.test(l)))
  assert.deepEqual(t.exclusion.depends_on, [{ gate: 'G-CONTROLLER-EXCLUSION', status: GATES.find((g) => g.id === 'G-CONTROLLER-EXCLUSION').status }]); assert.ok(t.restore_seal.depends_on.length === 2 && t.restore_seal.depends_on.every((d) => d.status !== 'closed'))
  assert.equal(t.containment.report.status, 'current'); assert.equal(t.containment.provenance.source, 'controller_report'); assert.equal(t.overall.operationally_verified, false); assert.equal(t.overall.independently_verified_controls, 0); assert.deepEqual(t.overall.restrictive, [])
  w.close()
})

test('a RESTORED ledger with the reader\'s verifying seal is shown as sealed-by-the-gate (still simulated); without a verifying seal it is REFUSED (restrictive, always shown) and the refusal code is the gate\'s own', async () => {
  const w = await wired({ restore: true }); await w.tick(); w.pass(); let t = trust(w.h)
  assert.deepEqual([t.restore_seal.value, t.restore_seal.trust, t.restore_seal.restored], ['restored_sealed', 'simulated', true]); assert.equal(t.restore_seal.limitations.some((l) => /does not re-verify the reader/.test(l)), true)
  // the seal stops verifying: an invalidated pre-seal row is REVIVED (the F-1 tamper), the gate refuses at the next tick and the projection shows the refusal
  w.h.ledger.db.prepare('UPDATE evidence SET invalidated_at=NULL WHERE invalidated_at IS NOT NULL AND consumed_at IS NULL').run(); w.h.ledger.db.prepare("UPDATE evidence SET invalidated_at=NULL WHERE evidence_id=(SELECT MIN(evidence_id) FROM evidence)").run()
  await w.tick(); assert.equal(trust(w.h).restore_seal.value, 'refused', 'the gate\'s durable refusal record is shown BEFORE the observer has run (the older "verified" report does not mask it)')
  w.h.clock.advance(MIN); w.pass(); t = trust(w.h)
  assert.equal(t.restore_seal.value, 'refused'); assert.match(t.restore_seal.refusal_code, /^RESTORE\.SEAL_/); assert.ok(t.overall.restrictive.includes('restore_seal_refused')); assert.equal(t.overall.operationally_verified, false)
  w.close()
})

test('a restored ledger with NO gate report is "not shown verified" (restrictive), never sealed; a report about an EARLIER epoch is stale; a report that contradicts the append-only restore history is INVALID', async () => {
  const w = await wired({ restore: true })
  let t = trust(w.h); assert.deepEqual([t.restore_seal.value, t.restore_seal.trust], ['restored_not_shown_verified', 'unknown']); assert.ok(t.overall.restrictive.includes('restore_seal_restored_not_shown_verified'))
  await w.tick(); w.pass(); assert.equal(trust(w.h).restore_seal.value, 'restored_sealed')
  // another restore: the old "verified" report is about a superseded epoch
  w.h.ledger.recordRecovery(null, 'ledger_restored', { sha256: 'c'.repeat(64) }); t = trust(w.h)
  assert.equal(t.restore_seal.trust, 'stale'); assert.equal(t.restore_seal.value, 'restored_not_shown_verified'); assert.match(t.restore_seal.note, /earlier restore epoch/)
  // a controller-written report that says "verified" for an UNRESTORED ledger (or "unrestored" for a restored one) contradicts the append-only history
  const u = await wired(); recordObservation(u.h.ledger, { kind: TRUST_KIND, subject: TRUST_SUBJECTS.restore_seal, observedAt: u.h.clock.now(), freshUntil: u.h.clock.now() + 3 * MIN, payload: { state: 'verified', restored: true, epoch: 'r1:fake', checked_at: u.h.clock.now() } })
  let ut = trust(u.h); assert.deepEqual([ut.restore_seal.trust, ut.restore_seal.value], ['invalid', 'unknown']); assert.match(ut.restore_seal.note, /contradicts/)
  recordObservation(w.h.ledger, { kind: TRUST_KIND, subject: TRUST_SUBJECTS.restore_seal, observedAt: w.h.clock.now(), freshUntil: w.h.clock.now() + 3 * MIN, payload: { state: 'unrestored', restored: false, epoch: 'none', checked_at: w.h.clock.now() } })
  assert.equal(trust(w.h).restore_seal.trust, 'invalid'); u.close(); w.close()
})

test('EMERGENCY containment: engaged is shown at once, with its reason and since, even from a STALE report or from the durable record alone; releasing it is shown only after the controller checked again; a clear report that contradicts the durable engaged record is INVALID and still shown engaged', async () => {
  const w = await wired(); await w.tick(); w.pass(); assert.equal(trust(w.h).containment.value, 'clear')
  writeFileSync(w.file, JSON.stringify({ reason: 'owner: credential exposure suspected', at: w.h.clock.now() })); w.h.clock.advance(MIN); await w.tick(); w.pass(); let t = trust(w.h)
  assert.deepEqual([t.containment.value, t.containment.emergency, t.containment.trust], ['engaged', true, 'simulated']); assert.match(t.containment.engaged_reason, /credential exposure/); assert.ok(t.overall.restrictive.includes('containment_engaged')); assert.equal(t.containment.engagements, 1)
  // the controller stops ticking: the report goes STALE but the restriction is still shown (last known), never relaxed
  w.h.clock.advance(10 * MIN); w.pass(); t = trust(w.h); assert.deepEqual([t.containment.value, t.containment.trust], ['engaged', 'stale'])
  // released at the switch but the controller has not checked yet: still engaged
  rmSync(w.file); assert.equal(trust(w.h).containment.value, 'engaged'); await w.tick(); w.pass(); assert.deepEqual([trust(w.h).containment.value, trust(w.h).containment.trust], ['clear', 'simulated'])
  // contradiction: the durable record says engaged, a (forged / racing) report says clear
  w.h.ledger.setMeta('containment_state', 'engaged'); t = trust(w.h); assert.deepEqual([t.containment.value, t.containment.trust], ['engaged', 'invalid']); assert.match(t.containment.note, /durable record/)
  // durable record alone (no report at all)
  const bare = await rh(); bare.ledger.setMeta('containment_state', 'engaged'); const b = trust(bare).containment; assert.deepEqual([b.value, b.trust, b.emergency], ['engaged', 'unknown', true]); bare.close(); w.close()
})

test('FRESHNESS is the time of the last CHECK: an observer pass without a controller tick cannot keep a report current; a stale positive claim is NOT shown (value "unverified", kept as last_reported)', async () => {
  const w = await wired(); await w.tick(); w.pass(); assert.equal(trust(w.h).containment.trust, 'simulated')
  w.h.clock.advance(5 * MIN); w.pass(); w.pass() // the observer keeps running, the controller does not tick
  const t = trust(w.h); assert.equal(t.containment.trust, 'stale'); assert.equal(t.containment.value, 'unverified'); assert.equal(t.containment.last_reported, 'clear'); assert.equal(t.containment.report.status, 'stale'); assert.ok(t.containment.report.age_ms >= 5 * MIN)
  assert.equal(t.restore_seal.trust, 'stale'); assert.equal(t.restore_seal.value, 'unverified'); assert.equal(t.restore_seal.last_reported, 'not_restored'); assert.equal(t.overall.operationally_verified, false)
  await w.tick(); w.pass(); assert.equal(trust(w.h).containment.trust, 'simulated', 'a fresh controller check makes it current again'); w.close()
  // the FIRST observer pass after a check happens LATER than the check: the bound still counts from the check, not from the pass
  const v = await wired(); await v.tick(); v.h.clock.advance(2 * MIN); v.pass(); assert.equal(trust(v.h).containment.trust, 'simulated', '2 min after the check: still current'); v.h.clock.advance(2 * MIN); assert.equal(trust(v.h).containment.trust, 'stale', '4 min after the check (2 min after the pass): stale'); assert.equal(trust(v.h).containment.report.fresh_until, trust(v.h).containment.report.as_of + 3 * MIN); v.close()
})

test('a control that cannot be read, was never checked, is not configured, or reports without a check time is UNAVAILABLE / UNKNOWN — never healthy', async () => {
  const h = await rh()
  const throwing = { status() { throw new Error('boom') } }
  const noTime = { status: () => ({ state: 'clear' }) } // a control that reports WITHOUT a check time (D3.9-R A7: the real EmergencyContainment now reports its own via lastCheckedAt(), so a look-alike stands in for the old unwrapped case)
  observeTrustControls(h.ledger, { containment: throwing, restoreSeal: throwing, exclusion: undefined }, { now: h.clock.now() })
  let t = trust(h); assert.deepEqual([t.containment.trust, t.containment.value], ['unavailable', 'unknown']); assert.equal(t.restore_seal.trust, 'unavailable'); assert.deepEqual([t.exclusion.trust, t.exclusion.value], ['unavailable', 'none_configured'])
  h.clock.advance(MIN); observeTrustControls(h.ledger, { containment: noTime, restoreSeal: undefined, exclusion: mintSimulatedExclusion() }, { now: h.clock.now() })
  t = trust(h); assert.equal(t.containment.trust, 'unavailable'); assert.match(JSON.stringify(h.ledger.db.prepare("SELECT payload_json FROM controller_observations WHERE subject='trust:containment' ORDER BY obs_id DESC LIMIT 1").get()), /CHECK_TIME_UNKNOWN/)
  assert.equal(t.restore_seal.trust, 'unavailable'); assert.match(JSON.stringify(h.ledger.db.prepare("SELECT payload_json FROM controller_observations WHERE subject='trust:restore_seal' ORDER BY obs_id DESC LIMIT 1").get()), /NOT_CONFIGURED/)
  // a tracked control that has not been checked yet reports UNKNOWN, not "clear"
  const fresh = trackContainment(new EmergencyContainment({ file: path.join(ctmp(), 'k2') }), { now: h.clock.now }); assert.deepEqual(fresh.status(), { state: 'unknown', checked_at: null })
  const g = (await wired()); observeTrustControls(g.h.ledger, g.controls, { now: g.h.clock.now() }); assert.deepEqual([trust(g.h).containment.trust, trust(g.h).containment.value], ['unknown', 'unknown'], 'never checked -> unknown'); g.close(); h.close()
})

test('the RESTORE-SEAL READER being unreachable is never a pass: on a RESTORED ledger the gate refuses (shown refused, restrictive); on an unrestored one the gate reports the reader unavailable and the projection shows UNAVAILABLE, never "not restored"', async () => {
  const h = await rh(); api(h); await h.drive({ until: () => one(h, 'SELECT COUNT(*) n FROM evidence').n >= 2, maxRounds: 600 }); sealAfterRestore(h.ledger, { manifest: MANIFEST(), admission: h.admitRestore(MANIFEST()) })
  const down = async () => { throw new Error('reader down') }
  const gate = trackSealGate(new RestoreSealGate({ ledger: h.ledger, policy: h.delivery.policy, fetchSeal: down, now: h.clock.now, reverifyMs: 0 }), h.ledger, { now: h.clock.now })
  const r = await gate.ensure(); assert.equal(r.ok, false); observeTrustControls(h.ledger, { restoreSeal: gate }, { now: h.clock.now() })
  const t = trust(h).restore_seal; assert.equal(t.value, 'refused'); assert.match(t.refusal_code, /^RESTORE\.SEAL_/); assert.notEqual(t.value, 'restored_sealed'); assert.ok(trust(h).overall.restrictive.includes('restore_seal_refused')); h.close()
  const u = await rh(); const g2 = trackSealGate(new RestoreSealGate({ ledger: u.ledger, policy: u.delivery.policy, fetchSeal: down, now: u.clock.now, reverifyMs: 0 }), u.ledger, { now: u.clock.now })
  assert.deepEqual(await g2.ensure(), { ok: false, code: 'RESTORE.SEAL_READER_UNAVAILABLE' }); observeTrustControls(u.ledger, { restoreSeal: g2 }, { now: u.clock.now() })
  const s = trust(u).restore_seal; assert.deepEqual([s.trust, s.value], ['unavailable', 'unknown']); u.close()
})

test('EXCLUSION: a kernel-backed FIXTURE is simulated, never live-acceptable; losing it, a takeover by a newer generation (the LEDGER contradicts the report) and a self-declared look-alike are restrictive; no os_lock can appear', async () => {
  const ISS139 = new GenerationIssuer(); const h = await rh(); const a = await acquireFixtureExclusion(h.ledger, `dh3-fixture-${randomBytes(6).toString('hex')}`, { issuer: ISS139 }); assert.equal(a.ok, true, a.code)
  assert.deepEqual(describeExclusion(a.exclusion), { configured: true, kind: 'os_fixture', held: true, generation: a.generation })
  observeTrustControls(h.ledger, { exclusion: a.exclusion }, { now: h.clock.now() }); let t = trust(h).exclusion
  assert.deepEqual([t.value, t.trust, t.kind, t.generation, t.acceptable_for_live, t.os_backed], ['held', 'simulated', 'os_fixture', a.generation, false, false])
  // a takeover: a NEWER generation exists in the append-only ledger while the report still says "held at generation g"
  // D3.9-R A2: after a takeover the STALE holder's handle can record nothing (TRU-2) — the new holder (its own handle, its own kernel lock, the issuer's next generation) records what follows
  h.clock.advance(MIN); const L2 = Ledger.openFixture(h.ledger.file, { clock: h.clock.now }); const b = await acquireFixtureExclusion(L2, `dh3-fixture-${randomBytes(6).toString('hex')}`, { issuer: ISS139 }); assert.equal(b.ok, true, b.code)
  assert.deepEqual(observeTrustControls(h.ledger, { exclusion: a.exclusion }, { now: h.clock.now() }).exclusion, { ok: false, code: 'TRUST.OBSERVER_THREW' }, 'the stale holder records nothing (its handle is fenced)'); observeTrustControls(L2, { exclusion: { ...a.exclusion } }, { now: h.clock.now() }) // a copy is not minted -> untrusted
  t = trust(h).exclusion; assert.deepEqual([t.value, t.trust], ['untrusted', 'invalid'])
  recordObservation(L2, { kind: TRUST_KIND, subject: TRUST_SUBJECTS.exclusion, observedAt: h.clock.now() + 1, freshUntil: h.clock.now() + 3 * MIN, payload: { state: 'held', kind: 'os_fixture', generation: a.generation, checked_at: h.clock.now() + 1 } })
  t = trust(h).exclusion; assert.deepEqual([t.value, t.trust], ['lost', 'invalid']); assert.match(t.note, /newer controller generation/); assert.ok(trust(h).overall.restrictive.includes('exclusion_lost'))
  await a.release(); const x = mintSimulatedExclusion({ held: () => false }); h.clock.advance(MIN); observeTrustControls(L2, { exclusion: x }, { now: h.clock.now() }); assert.deepEqual([trust(h).exclusion.value, trust(h).exclusion.trust], ['lost', 'simulated'], 'a holder that no longer holds it is LOST')
  const lit = { kind: 'os_lock', verify: () => true }; h.clock.advance(MIN); observeTrustControls(L2, { exclusion: lit }, { now: h.clock.now() }); t = trust(h).exclusion
  assert.deepEqual([t.value, t.trust, t.os_backed, t.acceptable_for_live], ['untrusted', 'invalid', false, false], 'a self-declared os_lock is never an exclusion'); await b.release(); L2.close(); h.close()
})

test('SELF-CLAIMS are ignored: a controller-written payload that says independent / verified / healthy changes nothing; a report from the FUTURE and a malformed payload are INVALID', async () => {
  const w = await wired(); await w.tick(); const now = w.h.clock.now()
  recordObservation(w.h.ledger, { kind: TRUST_KIND, subject: TRUST_SUBJECTS.containment, observedAt: now, freshUntil: now + 3 * MIN, payload: { state: 'clear', checked_at: now, independent: true, independently_verified: true, verified: true, healthy: true, mode: 'live', trust: 'independently_verified', source: 'independent_attester' } })
  let t = trust(w.h); assert.deepEqual([t.containment.value, t.containment.trust], ['clear', 'simulated']); assert.equal(t.provenance, undefined); assert.equal(t.containment.provenance.independent, false); assert.equal(t.overall.operationally_verified, false)
  w.h.clock.advance(1000); recordObservation(w.h.ledger, { kind: TRUST_KIND, subject: TRUST_SUBJECTS.containment, observedAt: w.h.clock.now(), freshUntil: w.h.clock.now() + 3 * MIN, payload: { state: 'clear', checked_at: w.h.clock.now() + 600_000 } })
  assert.equal(trust(w.h).containment.trust, 'invalid', 'a check from the future is not a check'); assert.notEqual(trust(w.h).containment.value, 'clear')
  w.h.clock.advance(1000); recordObservation(w.h.ledger, { kind: TRUST_KIND, subject: TRUST_SUBJECTS.containment, observedAt: w.h.clock.now(), freshUntil: w.h.clock.now() + 3 * MIN, payload: { state: 'perfectly-fine', checked_at: w.h.clock.now() } })
  assert.equal(trust(w.h).containment.trust, 'invalid'); w.h.clock.advance(1000); recordObservation(w.h.ledger, { kind: TRUST_KIND, subject: TRUST_SUBJECTS.containment, observedAt: w.h.clock.now(), freshUntil: w.h.clock.now() + 3 * MIN, payload: { state: 'clear' } })
  assert.equal(trust(w.h).containment.trust, 'invalid', 'a positive claim with no check time is invalid'); w.close()
})

test('trustState(): the ONLY route to independently_verified needs a viewer-verified independent source AND the dependency gates CLOSED; today no gate it depends on is closed (the D3.6 formal closure closed none of them), so the state is unreachable — and a self-claim can never reach it', () => {
  const closed = GATES.map((g) => ({ ...g, status: 'closed' })); const base = { present: true, valid: true, fresh: true, simulated: true }
  assert.equal(trustState({ ...base, component: 'exclusion', viewerVerified: true, gates: closed }), 'independently_verified'); assert.equal(trustState({ ...base, component: 'restore_seal', viewerVerified: true, gates: closed }), 'independently_verified')
  assert.equal(trustState({ ...base, component: 'exclusion', viewerVerified: true }), 'simulated', 'open gates (the real register)'); assert.equal(trustState({ ...base, component: 'exclusion', viewerVerified: false, gates: closed }), 'simulated', 'not verified by this layer')
  assert.equal(trustState({ ...base, component: 'containment', viewerVerified: true, gates: closed }), 'simulated', 'containment has NO independent source at all'); assert.equal(INDEPENDENCE_GATES.containment, null)
  const partial = closed.map((g) => (g.id === 'G-LEDGER-FRESHNESS-WITNESS' ? { ...g, status: 'prepared' } : g)); assert.equal(trustState({ ...base, component: 'restore_seal', viewerVerified: true, gates: partial }), 'simulated', 'every dependency gate must be closed')
  const order = [[{ present: false }, 'unknown'], [{ valid: false }, 'invalid'], [{ unavailable: true, fresh: false }, 'unavailable'], [{ fresh: false }, 'stale'], [{ simulated: false }, 'reported'], [{}, 'simulated']]
  for (const [o, want] of order) assert.equal(trustState({ ...base, ...o }), want, JSON.stringify(o))
  // D3.6 formal closure (doc 77): before, "no activation gate is closed". Now only the reviewed five are, and every trust-dependency gate stays unclosed
  assert.deepEqual(closedIds(GATES), [...APPROVED_CLOSED], 'only the reviewed closure sets (doc 77, doc 79) are closed in this repository')
  for (const ids of Object.values(INDEPENDENCE_GATES)) for (const id of ids ?? []) assert.notEqual(GATES.find((g) => g.id === id).status, 'closed', `${id}: a trust dependency gate stays unclosed`)
})

test('the projection is READ-ONLY: viewing writes no observation, requests no seal and engages / releases nothing; the Telegram carrier repeats the projection\'s own words (engaged is always stated; "verified" never appears)', async () => {
  const w = await wired({ restore: true }); await w.tick(); w.pass()
  const before = [one(w.h, 'SELECT COUNT(*) n FROM controller_observations').n, one(w.h, 'SELECT COUNT(*) n FROM recovery_history').n, one(w.h, 'SELECT COALESCE(MAX(seq),0) s FROM authority_log').s]
  const p = proj(w.h); for (let i = 0; i < 3; i += 1) { p.health(); p.overview() }
  assert.deepEqual([one(w.h, 'SELECT COUNT(*) n FROM controller_observations').n, one(w.h, 'SELECT COUNT(*) n FROM recovery_history').n, one(w.h, 'SELECT COALESCE(MAX(seq),0) s FROM authority_log').s], before)
  assert.ok(p.overview().health.trust_controls, 'the overview carries the same section')
  let text = render.health(p.health()); assert.match(text, /trust controls \(simulated self-reports, none independently verified\): containment clear\/simulated; restore seal restored_sealed\/simulated; exclusion held\/simulated/); assert.doesNotMatch(text, /independently[_ ]verified(?!\))/)
  writeFileSync(w.file, JSON.stringify({ reason: 'owner stop', at: 1 })); w.h.clock.advance(MIN); await w.tick(); w.pass(); text = render.health(proj(w.h).health()); assert.match(text, /containment engaged\/simulated EMERGENCY/); w.close()
})

test('observeAll() carries the trust pass; a controller without trust controls simply records none (every control UNKNOWN); the observers\' own health is unchanged', async () => {
  const w = await wired(); await w.tick(); const r = await observeAll(w.h.ledger, { trustControls: w.controls }, { now: w.h.clock.now() })
  assert.ok(r.trust, 'the observation pass carries the trust pass (D3.9-R2 N-10: asserted, not dereferenced)'); assert.equal(r.trust.ok, true); assert.equal(r.trust.containment.skipped, false); assert.equal(trust(w.h).containment.trust, 'simulated')
  const bare = await rh(); const r2 = await observeAll(bare.ledger, {}, { now: bare.clock.now() }); assert.deepEqual(r2.trust, { ok: true, skipped: true }); assert.equal(trust(bare).exclusion.trust, 'unknown')
  assert.equal(bare.ledger.db.prepare("SELECT payload_json FROM controller_observations WHERE kind='controller_heartbeat' AND subject='observers'").get().payload_json.includes('"ok":true'), true); bare.close(); w.close()
})
