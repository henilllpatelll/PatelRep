// D3.9-R2 R3 — release liveness and operations (M1, the dispatch-refusal timer, M8 in d39r-release-liveness, OPS-2, OPS-3, M10), SIMULATED.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { writeFileSync, rmSync } from 'node:fs'
import { tree } from '../ops/dashboard/pages.mjs'
import { P as PAGES } from '../ops/dashboard/pages.mjs'
import { render } from '../ops/telegram/render.mjs'
import { createProjection } from '../ops/projection/index.mjs'
import { observeAll, recordObservation } from '../ops/observer.mjs'
import { observeTrustControls, readExclusionLosses } from '../ops/trust-observer.mjs'
import { trustControlsOf } from '../ops/projection/trust.mjs'
import { armHeldExclusion } from '../orchestrator/exclusion/trusted-exclusion.mjs'
import { acquireKernelLock } from '../orchestrator/exclusion/kernel-lock.mjs'
import { GenerationIssuer } from '../orchestrator/issuer/generation-issuer.mjs'
import { tmp } from './d37-helpers.mjs'

test('OPS-2 (reviewer: exhausted / retained / owner_attention / expired rendered a green "yes"): the ACTUAL renderer shows every adverse flag as an alert; an independently-verified or ordinary true stays ordinary', () => {
  for (const k of ['exhausted', 'retained', 'owner_attention', 'expired', 'quarantined', 'unverified', 'rewound', 'restricted']) { const h = tree({ [k]: true }); assert.match(h, /class="bad">YES/, k); assert.doesNotMatch(h, /class="good"/, k) }
  for (const k of ['independently_verified', 'simulated', 'configured']) assert.match(tree({ [k]: true }), /class="good">yes/, k)
  assert.match(tree({ recovery: { suspensions: [{ task_id: 't', exhausted: true }] }, blockers: { outstanding: [{ expired: true }] } }), /class="bad">YES[\s\S]*class="bad">YES/, 'nested in the overview tree too')
})

test('OPS-3 (reproduced on 04d300e7: a loss without a successor was neither recorded nor shown — the closed handle cannot write and the projection kept "held"): the loss is recorded in the append-only sidecar and shown LOST; fencing is untouched', async () => {
  const h = await rh(); const lock = await acquireKernelLock(`dh3-fixture-ops3-${process.pid}-${Date.now()}`); const iss = new GenerationIssuer(); const side = path.join(tmp('dh3r2-ops3-'), 'exclusion-loss.jsonl')
  const a = armHeldExclusion(h.ledger, lock, { issuer: iss }); assert.equal(a.ok, true); const trust = { exclusion: a.exclusion, exclusionLossFile: side }
  assert.equal(observeTrustControls(h.ledger, trust, { now: h.clock.now() }).exclusion.ok, true); assert.equal(trustControlsOf(h.ledger, h.clock.now(), { exclusionLossFile: side }).exclusion.value, 'held')
  await lock.release(); h.clock.advance(60_000) // the kernel lock is LOST; no successor generation exists
  assert.throws(() => h.ledger.setMeta('x', '1'), /STALE_GENERATION|WRITE_FENCE/, 'fencing unchanged: the old holder writes nothing')
  const o = observeTrustControls(h.ledger, trust, { now: h.clock.now() }); assert.equal(o.exclusion.ok, false); assert.deepEqual(o.exclusion.sidecar, { ok: true })
  assert.equal(observeTrustControls(h.ledger, trust, { now: h.clock.now() + 1 }).exclusion.sidecar.duplicate, true, 'one record per generation'); assert.equal(readExclusionLosses(side).length, 1)
  const t = trustControlsOf(h.ledger, h.clock.now(), { exclusionLossFile: side }); assert.equal(t.exclusion.value, 'lost'); assert.equal(t.exclusion.loss_record.verified, false); assert.equal(t.exclusion.loss_record.termination_evidence, false); assert.equal(t.overall.status, 'blocked')
  writeFileSync(side, 'x'.repeat(140 * 1024)); assert.equal(trustControlsOf(h.ledger, h.clock.now(), { exclusionLossFile: side }).exclusion.value, 'lost', 'an overflowing sidecar fails closed (restrictive)'); rmSync(side); h.close()
})

test('M10 (health half): with containment engaged the overview, the dashboard page and the Telegram status all say RESTRICTED (component reports alone never read "healthy"); read-only, carrier-only', async () => {
  const h = await rh(); const a = api(h); await h.drive({ until: () => st(h, a) === 'merge_eligible', maxRounds: 800 })
  writeFileSync(h.trust.containmentFile, JSON.stringify({ reason: 'drill' })); await h.delivery.tick(); h.clock.advance(60_000); await observeAll(h.ledger, h.operationsAdapters(), { now: h.clock.now() })
  recordObservation(h.ledger, { kind: 'controller_heartbeat', subject: 'engine', observedAt: h.clock.now(), freshUntil: h.clock.now() + 180_000, payload: { ok: true, outcome: 'progressed' } }) // the engine component reports OK
  const before = h.ledger.db.prepare('SELECT COUNT(*) n FROM authority_log').get().n; const v = createProjection({ ledger: h.ledger, clock: h.clock.now }).overview()
  assert.equal(h.ledger.db.prepare('SELECT COUNT(*) n FROM authority_log').get().n, before, 'the projection wrote nothing')
  assert.ok(v.health.trust_controls.overall.restrictive.includes('containment_engaged')); assert.equal(v.health.controller.value.state, 'restricted', 'components report ok, yet the controller is RESTRICTED (never "healthy")'); assert.equal(v.health.controller.value.component_state, 'healthy')
  assert.match(PAGES.overview(v), /RESTRICTED: containment_engaged/); assert.match(render.status(v), /RESTRICTED: containment_engaged/); rmSync(h.trust.containmentFile); h.close()
})

import { rh, api, st, stopped } from './d37-helpers.mjs'
import { DISPATCH_REFUSED_GAP_MS, refusalStreak } from '../orchestrator/release/release-contract.mjs'

test('dispatch-refusal timer (reviewer: "resets only on success; not consecutive"): the bound is on CONSECUTIVE refused attempts — a long gap restarts the streak, one lone refusal never escalates, malformed / legacy state is safe', () => {
  const H = 3600_000; let s = refusalStreak(null, 0); assert.deepEqual(s, { since: 0, last: 0, count: 1 })
  for (let t = H / 2; t <= 7 * H; t += H / 2) s = refusalStreak(JSON.stringify(s), t); assert.equal(s.since, 0); assert.equal(s.count, 15, 'refusals every 30 min are one streak')
  const late = refusalStreak(JSON.stringify({ since: 0, last: H, count: 3 }), H + DISPATCH_REFUSED_GAP_MS + 1); assert.deepEqual(late, { since: H + DISPATCH_REFUSED_GAP_MS + 1, last: H + DISPATCH_REFUSED_GAP_MS + 1, count: 1 }, 'a refusal after a gap is a NEW streak (before: escalated at once)')
  assert.deepEqual(refusalStreak('12345', 12345 + 60_000), { since: 12345, last: 12345 + 60_000, count: 2 }, 'a legacy bare timestamp is a streak of one')
  for (const bad of ['{', '{"since":5,"last":1,"count":2}', '{"since":1,"last":99,"count":2}', 'null']) assert.equal(refusalStreak(bad, 50).count, 1, `${bad}: never a longer streak than proven`)
})

test('dispatch-refusal timer, actual controller path: a refusal after a long gap or a short streak never suspends; a consecutive streak past the bound does (observable)', async () => {
  const h = await rh(); const a = api(h); await h.drive({ until: () => !!h.ledger.db.prepare("SELECT 1 x FROM releases WHERE state='planned'").get(), maxRounds: 2500 })
  const rel = () => h.ledger.db.prepare("SELECT * FROM releases ORDER BY created_at DESC LIMIT 1").get(); const key = `release_dispatch_refused_since:${rel().release_id}`; const now = h.clock.now(); const H = 3600_000
  h.ledger.setMeta(key, JSON.stringify({ since: now - 7 * H, last: now - 2 * H, count: 9 })); h.release.effectRefused(rel(), { status: 'refused', code: 'CONTAINMENT.ENGAGED' })
  assert.equal(rel().state, 'planned', 'a gap of 2 h: a NEW streak (before: escalated at once)'); assert.equal(JSON.parse(h.ledger.meta(key)).count, 1)
  h.ledger.setMeta(key, JSON.stringify({ since: now - 7 * H, last: now - 600_000, count: 1 })); h.release.effectRefused(rel(), { status: 'refused', code: 'CONTAINMENT.ENGAGED' }); assert.equal(rel().state, 'planned', 'two refusals are not yet a streak')
  h.ledger.setMeta(key, JSON.stringify({ since: now - 7 * H, last: now - 600_000, count: 5 })); h.release.effectRefused(rel(), { status: 'refused', code: 'CONTAINMENT.ENGAGED' })
  assert.equal(rel().state, 'suspended'); assert.equal(h.ledger.getSuspension(a)?.cause, 'RELEASE_DISPATCH_NOT_ADMITTED'); assert.equal(h.ledger.meta(key), null); h.close()
})

test('R4 continuing invariant (P9): FORGED no-release completion evidence — a recorded no_release_required row and a forged kept document — never completes a production-required task; the decision is re-derived from the reader', async () => {
  const h = await rh({ p9: true }); const a = api(h); const real = h.release.decide.bind(h.release); let forged = false
  h.release.decide = async (id) => {
    if (!forged && id === a) {
      forged = true; const rc = h.ledger.db.prepare('SELECT merge_commit_sha FROM merge_receipts WHERE task_id=?').get(id); const ev = h.ledger.db.prepare('SELECT evidence_id FROM evidence WHERE task_id=? LIMIT 1').get(id).evidence_id
      h.ledger.db.prepare('INSERT INTO release_decisions(task_id,merge_commit_sha,decision,classification_json,evidence_id,decided_at) VALUES (?,?,?,?,?,?)').run(id, rc.merge_commit_sha, 'no_release_required', '{}', ev, h.clock.now())
      h.ledger.setMeta(`release_decision_signed:${id}:${rc.merge_commit_sha}`, JSON.stringify({ evidence_id: ev, issued: { document: { kind: 'release_decision', decision: 'no_release_required', merge_commit_sha: rc.merge_commit_sha, task_id: id }, document_signature: { alg: 'ed25519', key_id: 'x', value: 'AA==' }, document_digest: '0'.repeat(64) } }))
    }
    return real(id)
  }
  await h.drive({ until: () => (forged && (stopped(h, a) || st(h, a) === 'completed')), maxRounds: 3000 })
  assert.equal(forged, true); assert.notEqual(st(h, a), 'completed', 'a production-required task is never completed on forged no-release evidence')
  assert.equal(h.ledger.getSuspension(a)?.cause, 'RELEASE_DECISION_ROW_MISMATCH', 'the forged row disagrees with the reader-verified decision: held for the owner')
  assert.equal(h.ledger.db.prepare("SELECT COUNT(*) n FROM outbox WHERE kind='completion' AND task_id=?").get(a).n, 0); h.close()
})

test('M1 (reviewer: clearStall() before every insert restarted the wait, it never escalated): a planner UNIQUE-conflict wait ESCALATES within its bound — recorded, owner-visible, never silent', async () => {
  const h = await rh(); const a = api(h); await h.drive({ until: () => st(h, a) === 'merge_eligible' || stopped(h, a), maxRounds: 2500 }); assert.equal(st(h, a), 'merge_eligible')
  const real = h.ledger.db.prepare; const stalled = () => !!real("SELECT 1 x FROM recovery_history WHERE kind='release_plan_stalled'").get()
  h.ledger.db.prepare = (sql) => (/^INSERT INTO releases\(/.test(sql) ? { run: () => { throw new Error('UNIQUE constraint failed: releases (forced: production owned)') } } : real(sql)) // fault injection: the planned release can never be written
  try { await h.drive({ until: stalled, maxRounds: 4000 }) } finally { h.ledger.db.prepare = real }
  assert.equal(stalled(), true, 'the UNIQUE-conflict wait escalated (release_plan_stalled recorded)')
  assert.equal(real("SELECT COUNT(*) n FROM releases").get().n, 0, 'nothing was planned around the conflict'); h.close()
})
