// D3.9-R A1 (review SEC-01, TRU-4, TRU-12) — the MANDATORY EFFECT GATE at every effect-capable dispatch path: containment (fail closed), restore seal, minted exclusion with an authenticated generation, checked at the
// tick, after the asynchronous reauthorization and at the transport itself. SIMULATED: one process; the broker-side contract is a fixture (live broker = B-INFRA). A local check is NOT claimed atomic against another OS
// process; a request admitted at the transport is an accepted external request and is reconciled, never assumed undone.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { CONTAINMENT_MARKER, EmergencyContainment, isContainment } from '../orchestrator/containment/containment.mjs'
import { EffectRefused, brokerGuardedAdapter, createEffectGate, gatedCall, isEffectGate } from '../orchestrator/effects/effect-gate.mjs'
import { RestoreSealGate } from '../orchestrator/restore/restore-seal.mjs'
import { acquireFixtureExclusion, mintSimulatedExclusion } from '../orchestrator/exclusion/trusted-exclusion.mjs'
import { BrokerFence } from '../orchestrator/exclusion/generation.mjs'
import { GenerationIssuer } from '../orchestrator/issuer/generation-issuer.mjs'
import { lockAddress } from '../orchestrator/exclusion/kernel-lock.mjs'
import { Ledger } from '../orchestrator/ledger/ledger.mjs'
import { revertUnsentDispatch } from '../orchestrator/ledger/intents.mjs'
import { rh, api, st, ghOps, prodDispatches } from './d37-helpers.mjs'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const tmp = () => mkdtempSync(path.join(os.tmpdir(), 'dh39r-a1-'))
const ctmp = () => { const d = tmp(); EmergencyContainment.initialize(d); return d }
const one = (h, sql, ...a) => h.ledger.db.prepare(sql).get(...a)
const ENGAGE = (h) => writeFileSync(h.trust.containmentFile, JSON.stringify({ reason: 'owner emergency stop', at: 1 }))

test('A1 SEC-01 reproduction (fixed): the switch engaged DURING the merge reauthorization (after every earlier check passed) — nothing is sent, the intent goes BACK to `intended` (proven unsent), and the same merge completes once the switch is removed', async () => {
  const h = await rh(); const orig = h.merge.validator.bind(h.merge); let calls = 0; let engagedAt = null
  h.merge.validator = (action) => { const v = orig(action); return async (p, t) => { calls += 1; if (calls >= 2 && engagedAt === null) { ENGAGE(h); engagedAt = ghOps(h, 'merge_pull').length } return v(p, t) } }
  const a = api(h)
  for (let i = 0; i < 600 && engagedAt === null; i += 1) { await h.engine.tick(); await h.delivery.tick(); await h.merge.tick(); h.clock.advance(60_000) }
  assert.equal(engagedAt, 0, 'engaged before any merge'); assert.equal(ghOps(h, 'merge_pull').length, 0, 'NOTHING was sent after the engagement (it used to be 1)')
  const mi = h.ledger.db.prepare("SELECT status, dispatched_at FROM action_intents WHERE action='merge_pull_request'").all(); assert.ok(mi.length >= 1 && mi.every((x) => x.status === 'intended' && x.dispatched_at === null), JSON.stringify(mi))
  assert.equal(one(h, "SELECT COUNT(*) n FROM recovery_history WHERE kind='effect_refused_before_transport'").n >= 1, true, 'the proven non-dispatch is recorded')
  assert.equal(one(h, "SELECT COUNT(*) n FROM operation_deadlines WHERE kind='effect:merge_pull_request'").n, 0, 'refused right after the reauthorization: no request was even started')
  for (const t of [h.delivery, h.merge, h.release]) assert.equal((await t.tick()).blocked, 'CONTAINMENT.ENGAGED')
  rmSync(h.trust.containmentFile); const r = await h.drive({ until: () => st(h, a) === 'completed', maxRounds: 2500 }); assert.ok(r.done, st(h, a)); assert.equal(ghOps(h, 'merge_pull').length, 1, 'exactly one merge'); h.close()
})

test('A1: the DELIVERY dispatch path is gated too (it had no guard) — a switch engaged during a publication\'s reauthorization stops the push; publication / PR / CI rerun / staging all share the gate', async () => {
  const h = await rh(); const orig = h.delivery.validator.bind(h.delivery); let engaged = false
  h.delivery.validator = (action) => { const v = orig(action); return async (p, t) => { if (action === 'publish_candidate_branch' && !engaged && one(h, "SELECT 1 x FROM action_intents WHERE action='publish_candidate_branch' AND status='intended'")) { ENGAGE(h); engaged = true } return v(p, t) } }
  const a = api(h); for (let i = 0; i < 300 && !engaged; i += 1) { await h.engine.tick(); await h.delivery.tick(); h.clock.advance(60_000) }
  assert.equal(engaged, true); assert.equal(ghOps(h, 'push_ref').length, 0, 'no push left'); assert.ok(h.ledger.db.prepare("SELECT status FROM action_intents WHERE action='publish_candidate_branch'").all().every((x) => x.status === 'intended'))
  rmSync(h.trust.containmentFile); const r = await h.drive({ until: () => st(h, a) === 'completed', maxRounds: 2500 }); assert.ok(r.done, st(h, a)); h.close()
})

test('A1: the switch engaged at the LAST moment — after the post-reauthorization check, while the watchdog row for the request is being written — is caught by the TRANSPORT check alone; the merge never leaves and the intent is proven unsent', async () => {
  const h = await rh(); const a = api(h); let engagedAtStart = false
  const db = h.ledger.db; const prep = db.prepare
  db.prepare = (sql) => { const st0 = prep(sql); if (!/INSERT OR REPLACE INTO operation_deadlines/.test(sql)) return st0; return { ...st0, run: (...args) => { if (!engagedAtStart && args[2] === 'effect:merge_pull_request') { ENGAGE(h); engagedAtStart = true } return st0.run(...args) } } }
  for (let i = 0; i < 800 && !engagedAtStart; i += 1) { await h.engine.tick(); await h.delivery.tick(); await h.merge.tick(); h.clock.advance(60_000) }
  assert.equal(engagedAtStart, true, 'the switch was engaged while the request was being started'); assert.equal(ghOps(h, 'merge_pull').length, 0, 'the transport check stopped it')
  assert.ok(h.ledger.db.prepare("SELECT status FROM action_intents WHERE action='merge_pull_request'").all().every((x) => x.status === 'intended')); db.prepare = prep
  rmSync(h.trust.containmentFile); const r = await h.drive({ until: () => st(h, a) === 'completed', maxRounds: 2500 }); assert.ok(r.done, st(h, a)); h.close()
})

test('A1: the gate is MANDATORY and only the real thing counts — no gate, a look-alike gate, a gate missing a member, a look-alike containment or seal gate: the tick is blocked and nothing is dispatched', async () => {
  const h = await rh(); const a = api(h); const saved = h.merge.effectGate
  for (const bad of [null, undefined, { ensure: async () => ({ ok: true }), admit: () => ({ ok: true, generation: null }) }]) { h.merge.effectGate = bad; assert.equal((await h.merge.tick()).blocked, 'EFFECT_GATE.NOT_CONFIGURED') }
  h.merge.effectGate = saved; assert.equal(isEffectGate(saved), true); assert.equal(isEffectGate({ ...saved }), false)
  const L = h.ledger; const sg = h.trust.sealGate; const c = h.trust.containment; const ex = () => h.merge.exclusion
  assert.deepEqual(createEffectGate({ sealGate: sg, exclusion: ex, simulated: true }).problems, ['EFFECT_GATE.CONTAINMENT_NOT_CONFIGURED'])
  assert.deepEqual(createEffectGate({ containment: { guard: () => ({ ok: true }), ensure: async () => ({ ok: true }) }, sealGate: sg, exclusion: ex, simulated: true }).problems, ['EFFECT_GATE.CONTAINMENT_NOT_CONFIGURED'], 'a look-alike switch')
  assert.deepEqual(createEffectGate({ containment: c, sealGate: { ensure: async () => ({ ok: true }), guard: () => ({ ok: true }) }, exclusion: ex, simulated: true }).problems, ['EFFECT_GATE.RESTORE_SEAL_NOT_CONFIGURED'], 'a look-alike seal gate')
  assert.deepEqual(createEffectGate({ containment: c, sealGate: sg, simulated: true }).problems, ['EFFECT_GATE.EXCLUSION_NOT_CONFIGURED']); assert.equal(isContainment(c), true)
  assert.deepEqual(createEffectGate({ containment: c, sealGate: sg, exclusion: ex }).problems, ['EFFECT_GATE.ACTIVATION_NOT_CONFIGURED'], 'a NON-simulated gate needs an activation source (doc 94); that it refuses a simulated exclusion is proven on the all-closed copy (v3e)')
  const neverVerified = createEffectGate({ containment: c, sealGate: new RestoreSealGate({ ledger: L, policy: h.delivery.policy, fetchSeal: async () => ({ ok: false, code: 'RESTORE.NOT_RESTORED' }), now: h.clock.now }), exclusion: ex, simulated: true })
  assert.equal(neverVerified.admit('merge_pull_request').code, 'RESTORE.SEAL_NOT_VERIFIED', 'the transport check never passes a seal gate that has not verified with the reader')
  assert.equal(ghOps(h, 'merge_pull').length, 0); h.close(); void a
})

test('A1 TRU-4: containment FAILS CLOSED — only a positively absent switch in a VALID INITIALIZED directory is clear; every malformed path, missing / uninitialized / linked / non-directory location, corrupt marker and filesystem error engages', () => {
  const d = ctmp(); const ok = new EmergencyContainment({ file: path.join(d, 'kill-switch') }); assert.deepEqual(ok.guard(), { ok: true }, 'control: absent switch in an initialized directory')
  const notDir = path.join(tmp(), 'plainfile'); writeFileSync(notDir, 'x'); const raw = tmp(); const corrupt = tmp(); writeFileSync(path.join(corrupt, CONTAINMENT_MARKER), '{nope')
  const cases = [['parent is a regular file (ENOTDIR)', path.join(notDir, 'kill-switch'), 'CONTAINMENT.DIRECTORY_INVALID'], ['unconfigured', undefined, 'CONTAINMENT.NOT_CONFIGURED'], ['null', null, 'CONTAINMENT.NOT_CONFIGURED'], ['NUL byte', path.join(d, 'ks\0x'), 'CONTAINMENT.PATH_INVALID'],
    ['relative path', 'kill-switch', 'CONTAINMENT.PATH_INVALID'], ['dot segments', `${d}${path.sep}..${path.sep}x${path.sep}kill-switch`, 'CONTAINMENT.PATH_INVALID'], ['missing directory', path.join(d, 'no', 'such', 'x'), 'CONTAINMENT.DIRECTORY_UNAVAILABLE'],
    ['uninitialized directory', path.join(raw, 'kill-switch'), 'CONTAINMENT.NOT_INITIALIZED'], ['corrupt marker', path.join(corrupt, 'kill-switch'), 'CONTAINMENT.NOT_INITIALIZED'], ['a number', 7, 'CONTAINMENT.NOT_CONFIGURED']]
  for (const [label, file, reason] of cases) assert.deepEqual(new EmergencyContainment({ file }).guard(), { ok: false, code: 'CONTAINMENT.ENGAGED', reason }, label)
  let linked = null; try { const target = ctmp(); linked = path.join(tmp(), 'link'); symlinkSync(target, linked, 'junction') } catch { linked = null }
  if (linked) assert.equal(new EmergencyContainment({ file: path.join(linked, 'kill-switch') }).guard().reason, 'CONTAINMENT.DIRECTORY_INVALID', 'a junction / symlink in place of the directory engages')
  mkdirSync(path.join(d, 'kill-switch')); assert.equal(ok.guard().ok, false, 'a directory as the switch engages'); rmSync(path.join(d, 'kill-switch'), { recursive: true })
  writeFileSync(path.join(d, 'kill-switch'), ''); assert.equal(ok.guard().ok, false, 'an empty file engages'); rmSync(path.join(d, 'kill-switch')); assert.equal(ok.guard().ok, true)
  assert.throws(() => EmergencyContainment.initialize(d), /EEXIST/, 'initialization never overwrites')
})

test('A1: containment state and its history are written ATOMICALLY; a handle that cannot record (fenced) refuses instead of passing; containment survives a restart (a new process reads the same switch)', { skip: !lockAddress(`dh3-fixture-${randomBytes(4).toString('hex')}`).ok }, async () => {
  const dir = tmp(); const file = path.join(dir, 'l.db'); const L = Ledger.openFixture(file); const d = ctmp(); const sw = path.join(d, 'kill-switch'); const c = new EmergencyContainment({ file: sw, ledger: L, now: () => 1 })
  writeFileSync(sw, '{}'); assert.equal((await c.ensure()).code, 'CONTAINMENT.ENGAGED'); assert.equal(L.meta('containment_state'), 'engaged'); assert.equal(L.db.prepare("SELECT COUNT(*) n FROM recovery_history WHERE kind='containment_engaged'").get().n, 1)
  const iss = new GenerationIssuer(); const other = Ledger.openFixture(file); const x = await acquireFixtureExclusion(other, `dh3-fixture-${randomBytes(6).toString('hex')}`, { issuer: iss }); assert.equal(x.ok, true)
  rmSync(sw); const r = await c.ensure(); assert.equal(r.code, 'CONTAINMENT.STATE_UNRECORDED', 'a release that cannot be recorded is NOT a pass'); assert.equal(L.meta('containment_state'), 'engaged', 'nothing half-written'); assert.equal(c.status().state, 'engaged')
  writeFileSync(sw, '{}'); assert.equal(new EmergencyContainment({ file: sw }).guard().ok, false, 'a restarted process reads the owner\'s switch, not controller memory'); await x.release(); L.close(); other.close()
})

test('A1: a gate with a FENCING exclusion passes the issuer-signed token to the transport and refuses the moment the generation is lost; the broker-side contract refuses on its own (switch, stale or missing token) before the adapter', { skip: !lockAddress(`dh3-fixture-${randomBytes(4).toString('hex')}`).ok }, async () => {
  const h = await rh(); const iss = new GenerationIssuer(); const x = await acquireFixtureExclusion(h.ledger, `dh3-fixture-${randomBytes(6).toString('hex')}`, { issuer: iss }); assert.equal(x.ok, true)
  await h.trust.sealGate.ensure(); const g = createEffectGate({ containment: h.trust.containment, sealGate: h.trust.sealGate, exclusion: () => x.exclusion, simulated: true })
  const seen = []; const res = gatedCall(g, 'merge_pull_request', (a) => { seen.push(a.generation); return 'sent' }); assert.equal(res, 'sent'); assert.equal(seen[0], x.exclusion.generationToken)
  const L2 = Ledger.openFixture(h.ledger.file); assert.equal(L2.appendGeneration(iss.issue({ ledgerIdentity: h.ledger.meta('ledger_id'), holder: 'B' }), iss.authority).ok, true)
  assert.throws(() => gatedCall(g, 'merge_pull_request', () => seen.push('LEAKED')), (e) => e instanceof EffectRefused && e.notSent === true && /EXCLUSION_UNVERIFIED/.test(e.code)); assert.equal(seen.length, 1, 'the call never ran')
  const fence = new BrokerFence(null, { authority: iss.authority, ledgerIdentity: h.ledger.meta('ledger_id') }); const reached = []; const b = brokerGuardedAdapter({ call: async (op) => { reached.push(op); return { ok: true } } }, { containment: new EmergencyContainment({ file: h.trust.containmentFile }), fence })
  assert.deepEqual(await b.call('merge_pull', {}, { generation: iss.issue({ ledgerIdentity: h.ledger.meta('ledger_id'), holder: 'C' }) }), { ok: true }); await assert.rejects(() => b.call('merge_pull', {}, { generation: x.exclusion.generationToken }), (e) => e.code === 'GENERATION.STALE' && e.rejectedBeforeEffect)
  await assert.rejects(() => b.call('merge_pull', {}, {}), (e) => e.code === 'GENERATION.MISSING'); ENGAGE(h); await assert.rejects(() => b.call('merge_pull', {}, { generation: iss.issue({ ledgerIdentity: h.ledger.meta('ledger_id'), holder: 'D' }) }), (e) => e.code === 'BROKER.CONTAINMENT_ENGAGED')
  assert.deepEqual(reached, ['merge_pull']); assert.throws(() => brokerGuardedAdapter({ call: async () => 1 }, { containment: { guard: () => ({ ok: true }) }, fence }), /BROKER.NOT_CONFIGURED/)
  await x.release(); L2.close(); h.close(); void mintSimulatedExclusion
})

test('A1: a proven non-dispatch is the ONLY way back to `intended` — revertUnsentDispatch refuses every other status; a production release refused at the gate is never dispatched and ownership is retained', async () => {
  const h = await rh(); const a = api(h); await h.drive({ until: () => st(h, a) === 'merged', maxRounds: 1500 }); assert.equal(st(h, a), 'merged')
  const done = h.ledger.db.prepare("SELECT intent_id FROM action_intents WHERE action='merge_pull_request' AND status IN ('succeeded','reconciled_succeeded')").get(); assert.ok(done)
  assert.equal(revertUnsentDispatch(h.ledger, done.intent_id, 'X').code, 'INTENT.BAD_TRANSITION'); assert.equal(revertUnsentDispatch(h.ledger, 'in-nope', 'X').code, 'INTENT.BAD_TRANSITION')
  ENGAGE(h); for (let i = 0; i < 20; i += 1) { await h.release.tick(); h.clock.advance(60_000) } assert.equal(prodDispatches(h, 'production-release.yml').length, 0)
  rmSync(h.trust.containmentFile); const r = await h.drive({ until: () => st(h, a) === 'completed', maxRounds: 2500 }); assert.ok(r.done, st(h, a)); h.close()
})

test('A1 inventory: every effect transport call in the controllers sits behind the gate in the same synchronous closure (publisher, merger, releaser, recovery); nothing else in orchestrator/ calls a write adapter', () => {
  const src = (f) => readFileSync(path.join(ROOT, f), 'utf8')
  const d = src('orchestrator/delivery/controller.mjs'); const r = src('orchestrator/release/release-effects.mjs')
  // D3.9-R2 (N-5, intentional): the refusal is the gate's registered pre-transport refusal and the `invoked` flag is set on the line right before the call (nothing thrown after it is ever "not sent")
  assert.equal((d.match(/this\.publisher\.call\(/g) ?? []).length, 1); assert.match(d, /const g = this\.admitEffect\(i\.action\); if \(!g\.ok\) throw refuseBeforeTransport\(g\.code\)[^\n]*\n\s*invoked = true[^\n]*\n\s*return this\.publisher\.call\(/)
  assert.equal((r.match(/this\.adapter\.call\(/g) ?? []).length, 1); assert.match(r, /const g = this\.#admit\(i\.action\); if \(!g\.ok\) throw refuseBeforeTransport\(g\.code\)[^\n]*\n\s*invoked = true[^\n]*\n\s*return this\.adapter\.call\(/)
  for (const s of [d, r]) assert.match(s, /if \(!invoked && isPreTransportRefusal\(e\)\)/, 'reverts only a registered refusal raised before the transport was invoked')
  for (const f of ['orchestrator/release/merge-controller.mjs', 'orchestrator/release/release-controller.mjs', 'orchestrator/release/release-recovery.mjs']) assert.doesNotMatch(src(f), /\.(call)\(\s*'(push_ref|create_pull|update_pull|mark_ready|rerun_failed_jobs|dispatch_staging|merge_pull|dispatch_workflow)'/, f)
  for (const f of ['orchestrator/delivery/controller.mjs', 'orchestrator/release/merge-controller.mjs', 'orchestrator/release/release-controller.mjs']) assert.match(src(f), /ensureEffectGate\(this\.effectGate\)/, `${f}: the tick ensures the mandatory gate`)
})
