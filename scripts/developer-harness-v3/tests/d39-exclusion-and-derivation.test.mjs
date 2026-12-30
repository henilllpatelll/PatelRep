// D3.9 — D3.7 residuals R-56 / F-6 (self-declared exclusion and live-mode injection), R-61 / F-5 (the merge path had no controller exclusion) and R-55 (forward-fix chains unbounded across releases).
// SIMULATED: release harness in the P8 test configuration; the trusted exclusion module and the fail-closed live launcher are exercised directly. A simulated exclusion is NOT OS-enforced, the live os_lock
// cannot be acquired, and no gate is closed by any of this.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import os from 'node:os'
import path from 'node:path'
import { ReleaseController } from '../orchestrator/release/release-controller.mjs'
import { MergeController } from '../orchestrator/release/merge-controller.mjs'
import { acquireOsExclusion, checkExclusion, mintSimulatedExclusion } from '../orchestrator/exclusion/trusted-exclusion.mjs'
import { composeLive, FORBIDDEN_INJECTION } from '../orchestrator/live/live-launcher.mjs'
import { derivationRoot } from '../orchestrator/release/release-recovery.mjs'
import { rh, api, st, toMergeEligible, ghOps } from './d37-helpers.mjs'

test('R-56: only MINTED exclusions count — a self-declared {kind:"os_lock"} literal, a copy or a frozen look-alike of a minted one are refused; a simulated one only in simulation; the live os_lock fails closed', async () => {
  const h = await rh(); const mk = (exclusion, cfg = {}) => new ReleaseController({ delivery: h.delivery, adapter: h.github, credentials: h.credentials, exclusion, cfg })
  assert.throws(() => mk({ kind: 'os_lock', verify: () => true }).start(), /RELEASE\.EXCLUSION_NOT_TRUSTED/, 'previously accepted outside simulation')
  assert.throws(() => mk({ kind: 'os_lock', verify: () => true }, { simulated: true }).start(), /RELEASE\.EXCLUSION_NOT_TRUSTED/, 'and not even in simulation')
  const sim = mintSimulatedExclusion(); assert.throws(() => mk(sim).start(), /SIMULATED_EXCLUSION_OUTSIDE_SIMULATION/); assert.doesNotThrow(() => mk(sim, { simulated: true }).start())
  assert.throws(() => mk({ ...sim }, { simulated: true }).start(), /EXCLUSION_NOT_TRUSTED/, 'a copy is not the minted object'); assert.throws(() => mk(Object.freeze({ kind: 'simulated', verify: () => true }), { simulated: true }).start(), /EXCLUSION_NOT_TRUSTED/)
  assert.throws(() => mk({ kind: 'os_lock', verify: () => { throw new Error('x') } }).start(), /CONTROLLER_EXCLUSION_UNVERIFIED/)
  assert.deepEqual(acquireOsExclusion(), { ok: false, code: 'EXCLUSION.OS_LOCK_NOT_HELD' }, 'no os_lock is held: only the policy-pinned native helper path can mint one (Gamma E-3)')
  assert.equal(checkExclusion(new Proxy(sim, {}), { simulated: true }).code, 'CONTROLLER.EXCLUSION_NOT_TRUSTED', 'a proxy is not the minted object'); h.close()
})

test('R-61: the MERGE path requires the same trusted exclusion — none, a look-alike or a simulated one outside simulation refuse the tick; losing it before the dispatch means no merge reaches GitHub', async () => {
  const h = await rh(); const mk = (exclusion, cfg = {}) => new MergeController({ delivery: h.delivery, merger: h.github, credential: h.credentials.merge, exclusion, cfg })
  await assert.rejects(mk(null).tick(), /MERGE\.CONTROLLER_EXCLUSION_UNVERIFIED/, 'previously the merge controller checked no exclusion at all')
  await assert.rejects(mk({ kind: 'os_lock', verify: () => true }).tick(), /MERGE\.EXCLUSION_NOT_TRUSTED/); await assert.rejects(mk(mintSimulatedExclusion()).tick(), /MERGE\.SIMULATED_EXCLUSION_OUTSIDE_SIMULATION/); h.close()
  let holding = true; const g = await rh({ exclusion: mintSimulatedExclusion({ held: () => holding }) }); const a = api(g); await toMergeEligible(g, a)
  holding = false; await assert.rejects(g.merge.tick(), /MERGE\.CONTROLLER_EXCLUSION_UNVERIFIED/); await g.delivery.tick(); await assert.rejects(g.merge.tick(), /EXCLUSION/)
  assert.equal(ghOps(g, 'merge_pull').length, 0, 'no merge was dispatched without the exclusion'); assert.equal(st(g, a), 'merge_eligible')
  holding = true; assert.ok((await g.drive({ until: () => st(g, a) === 'merged' || st(g, a) === 'production_release' || st(g, a) === 'completed', maxRounds: 400 })).done); assert.equal(ghOps(g, 'merge_pull').length, 1, 'exactly one merge once the exclusion is held again'); g.close()
})

test('R-56: the live launcher composition FAILS CLOSED — open gates, any injection point (even present-but-undefined), fixture paths, simulated mode / adapters and the missing OS lock are all refused, and it never constructs a live controller', () => {
  const r = composeLive({}); assert.equal(r.ok, false); assert.ok(r.problems.some((p) => /^ACTIVATION\.GATES_OPEN:17$/.test(p)), r.problems.join()) /* D3.6 formal closure (doc 77): 43 - 5 = 38; worker-gate closure (doc 79): 43 gates - 7 closed = 36 unclosed (before: 43) */; assert.ok(r.problems.includes('EXCLUSION.OS_LOCK_NOT_HELD')); assert.ok(r.problems.includes('LIVE.MODE_NOT_LIVE')); /* V3 activation Track C: the unconditional stub refusal is replaced by the live assembly's CONCRETE refusals (each real condition named); the composition still never succeeds */ assert.equal(r.ok, false); assert.ok(!('assembly' in r)); for (const p of ['RUNTIME.NOT_VALIDATED', 'CUSTODY.NOT_PROVISIONED', 'WORKER.PIN_MISSING', 'ASSEMBLY.EFFECT_GATE_NOT_TRUSTED', 'LIVE.TRANSPORT_NOT_REVIEWED:session_execution', 'LIVE.TRANSPORT_NOT_REVIEWED:publisher']) assert.ok(r.problems.includes(p), p)
  // doc 94 D6: the releaser is above the ceiling, so a transport for it is not merely unreviewed: naming it at all is refused
  assert.ok(!r.problems.some((p) => p.endsWith(':releaser'))); for (const t of [async () => ({ status: 200 }), undefined]) assert.ok(composeLive({ mode: 'live', transports: { releaser: t } }).problems.includes('LIVE.TRANSPORT_ABOVE_CEILING:releaser'), String(t))
  const inj = Object.fromEntries(FORBIDDEN_INJECTION.map((k) => [k, undefined])); const q = composeLive({ ...inj, mode: 'live' }); for (const k of FORBIDDEN_INJECTION) assert.ok(q.problems.includes(`LIVE.INJECTION_REFUSED:${k}`), k)
  const f = composeLive({ mode: 'live', ledgerFile: path.join(os.tmpdir(), 'x', 'ledger.db'), root: ':memory:', stateDir: 'relative/dir', adapters: { reader: { kind: 'simulated' }, publisher: { label: 'SIMULATED publisher' }, merger: null } })
  for (const p of ['LIVE.FIXTURE_PATH:ledgerFile', 'LIVE.FIXTURE_PATH:root', 'LIVE.FIXTURE_PATH:stateDir', 'LIVE.SIMULATED_ADAPTER:reader', 'LIVE.SIMULATED_ADAPTER:publisher', 'LIVE.SIMULATED_ADAPTER:merger']) assert.ok(f.problems.includes(p), p)
  assert.equal(composeLive({ simulated: true, mode: 'live' }).problems.includes('LIVE.MODE_NOT_LIVE'), true)
  const u = composeLive({ mode: 'live', historicalFixture: true, openFixture: true, anything: 1 }); for (const k of ['historicalFixture', 'openFixture', 'anything']) assert.ok(u.problems.includes(`LIVE.UNKNOWN_OPTION:${k}`), `deny by default: ${k}`)
  for (const x of [null, 7, 'live', []]) assert.equal(composeLive(x).ok, false)
})

test('R-55: a forward fix of a forward fix is NOT created automatically across releases (previously unbounded): the second regression becomes an owner decision FORWARD_FIX_DEPTH_EXCEEDED; derivationRoot walks to the root and fails closed on a cycle', async () => {
  const h = await rh({ prod: { deployPlan: ['regression', 'regression'] }, p9: true, forwardFix: { derivedTasks: true } }); const a = api(h)
  const fix = () => h.ledger.db.prepare("SELECT json_extract(detail_json,'$.corrective_task') t FROM production_recoveries WHERE strategy='forward_fix' ORDER BY created_at").all().map((r) => r.t)
  await h.drive({ until: () => fix().length >= 1 && (st(h, fix()[0]) === 'blocked' || h.ledger.getSuspension(fix()[0]) || st(h, fix()[0]) === 'completed'), maxRounds: 4000 })
  const [f1] = fix(); assert.ok(f1, 'the first forward fix (depth 0 -> 1) is created'); assert.equal(fix().length, 1, 'no second derived task')
  assert.equal(st(h, f1), 'blocked'); assert.match(JSON.stringify(h.ledger.db.prepare("SELECT payload_json FROM outbox WHERE kind='genuine_blocker' AND task_id=?").all(f1)), /FORWARD_FIX_DEPTH_EXCEEDED/)
  const t1 = h.ledger.getTask(f1); assert.deepEqual(t1.scope, h.ledger.getTask(a).scope, 'the corrective task has the ROOT original scope (never wider)'); assert.deepEqual(derivationRoot(h.ledger, t1), { task: h.ledger.getTask(a), depth: 1, broken: false }); h.close()
  const tasks = { x: { task_id: 'x', requirements: { derived_from: { task_id: 'y' } } }, y: { task_id: 'y', requirements: { derived_from: { task_id: 'x' } } } }
  assert.equal(derivationRoot({ getTask: (id) => tasks[id] }, tasks.x).broken, true, 'a cycle fails closed'); assert.equal(derivationRoot({ getTask: () => null }, tasks.x).broken, true, 'a missing ancestor fails closed')
})

test('P15 R-55 / R-57: a forward fix derived from a LEGACY waived original is still created, and always WITH the security review required (it never copies the original\'s flag)', async () => {
  const h = await rh({ prod: { deployPlan: ['regression', 'regression'] }, p9: true, forwardFix: { derivedTasks: true } }); const a = api(h)
  try {
    // the ledger refuses to create a task that waives the review, so a derived task that copied a legacy original's `false` would never be created: simulate the legacy row for exactly the duration of the forward-fix creation
    const real = h.ledger.getTask.bind(h.ledger); const realStart = h.release.startForwardFix.bind(h.release); let waivedDuring = 0; let on = false
    h.ledger.getTask = (id) => { const t = real(id); return on && id === a && t ? { ...t, lifecycle: { ...t.lifecycle, security_review_required: false } } : t }
    h.release.startForwardFix = async (...args) => { on = true; waivedDuring += 1; try { return await realStart(...args) } finally { on = false } }
    const fix = () => h.ledger.db.prepare("SELECT json_extract(detail_json,'$.corrective_task') t FROM production_recoveries WHERE strategy='forward_fix' ORDER BY created_at").all().map((r) => r.t)
    await h.drive({ until: () => fix().length >= 1, maxRounds: 4000 })
    assert.ok(waivedDuring >= 1, 'the forward fix ran against the legacy waived original'); const [f1] = fix(); assert.ok(f1, 'the derived task was created (it was not refused for a waiver)')
    assert.equal(h.ledger.getTask(f1).lifecycle.security_review_required, true, 'the derived task requires the security review'); assert.deepEqual(h.ledger.getTask(f1).requirements.derived_from.task_id, a)
    assert.equal(h.ledger.db.prepare("SELECT count(*) c FROM suspensions WHERE task_id=? AND cause LIKE 'FORWARD_FIX_SUBMIT_REFUSED%'").get(a)?.c ?? 0, 0, 'no FORWARD_FIX_SUBMIT_REFUSED suspension')
  } finally { h.close() }
})
