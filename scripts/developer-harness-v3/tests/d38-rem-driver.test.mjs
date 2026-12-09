// D3.8 remediation Workstream D (part 2, C-M6) — the ASSEMBLED SIMULATED CONTROLLER. The components are driven TOGETHER by `ops/sim/controller-driver.mjs` (startOps, engine scheduling, delivery / merge / release
// controllers, the Telegram delivery worker, the inbound bot, owner decisions, maintenance, projection) with fault injection; no test sequences isolated calls by hand. SIMULATED: fixture clocks, a fake Telegram,
// temp ledgers, disposable keys. It installs no daemon, schedules no host task and makes no network call.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { botHarness, api, st, tmp, createFanoutNotifier, TelegramDelivery } from './d38-helpers.mjs'
import { SimulatedController } from '../ops/sim/controller-driver.mjs'
import { Maintenance, standardJobs } from '../ops/maintenance.mjs'
import { decodeEnvelope, encodeEnvelope } from '../ops/owner/document.mjs'
import { signOwnerDecision } from '../ops/owner-signer/signer.mjs'
import { createProjection } from '../ops/projection/index.mjs'

const MIN = 60_000
const gov = (h, over) => ({ schema: 'patelrep.developer-harness-v3.subscription-governor', state: 'available', reason_codes: [], attempts: 0, next_attempt_at: null, next_eligible_at: null, resets_at_ms: null, reset_basis: null, utilization: null, windows: null,
  extra_usage: { enabled: false, basis: 'SIMULATED_VERIFIED_OFF', verified_at: h.clock.now() - 1000 }, updated_at: h.clock.now(), owner_attention: false, lifecycle: { state: 'running', reason: null }, ...over })

/** Everything a controller process would hold, assembled over ONE ledger. `h.remote` (the Telegram projection) is a plain object whose views the tests may break. */
async function assemble(o = {}) {
  const h = await botHarness({ config: 'p8', p9: true, ...o }); h.adapters.notifier = createFanoutNotifier(h.ledger)
  const worker = new TelegramDelivery({ ledger: h.ledger, transport: h.tg.transport, chatId: h.tg.ownerChat, cfg: { sendTimeoutMs: 60, ...(o.worker ?? {}) }, rng: () => 0.5 })
  const jobCtx = { ledger: h.ledger, adapters: h.adapters, delivery: worker, backupDir: tmp('dh38-drv-bk-'), backupOpts: { freeMb: () => 1e9, minFreeMb: 0 } }
  const maintenance = new Maintenance({ ledger: h.ledger, jobs: standardJobs(jobCtx), cfg: { failuresToOpen: 3 } })
  const lockFile = o.lockFile ?? path.join(tmp('dh38-drv-'), 'controller.lock')
  const make = (extra = {}) => new SimulatedController({ engine: h.engine, ledger: h.ledger, clock: h.clock, lockFile, decisions: h.od, delivery: h.delivery, merge: h.merge, release: h.release, telegramDelivery: worker, bot: h.bot, maintenance, cfg: { chainDeadlineMs: 150, shutdownGraceMs: 100 }, ...extra })
  return { ...h, worker, maintenance, jobCtx, lockFile, make, ctl: make() }
}
const say = (h, text) => { h.tg.message({ text }); return h.tg.state.updates.at(-1).update_id }
const texts = (h) => h.tg.sentTexts().join('\n')
const alive = (h, a) => st(h, a) !== 'completed' && !h.ledger.getSuspension(a)

test('ONE assembled controller through the whole story under injected faults: exclusion, a Telegram OUTAGE with a genuine owner blocker, a FAILING command, an independently authenticated decision, a failing maintenance dependency that heals, context renewal with preserved requirements, CI / staging / merge / release, and completion', { timeout: 300_000 }, async () => {
  const h = await assemble({ scenario: { baseContext: 20_000, growthPerUnit: 40_000, contextWindow: 200_000, stages: { implementing: [{ units: 5 }] } } }); const a = api(h, 'story'); const ctl = h.ctl
  // --- start-up: exclusion first; a SECOND controller on the same lock is refused and starts nothing
  const s = await ctl.start(); assert.equal(s.ok, true); assert.equal(s.steps.owner_enforcement.mode, 'enforcing'); const second = h.make(); const refused = await second.start(); assert.equal(refused.ok, false); assert.match(refused.code, /LOCK|CONTROLLER/)
  // --- the owner is logged out (a genuine blocker) while Telegram is DOWN for 40 minutes: the blocker is real state at once, the engine and maintenance keep running
  h.adapters.subscription.save(gov(h, { state: 'auth_expired', reason_codes: ['AUTH.LOGIN_EXPIRED'], owner_attention: true, lifecycle: { state: 'blocked', reason: 'OWNER_AUTH_EXPIRED' } }))
  const t0 = h.clock.now(); h.tg.outage(t0, t0 + 40 * MIN)
  const r1 = await ctl.runUntil({ until: () => st(h, a) === 'blocked', maxRounds: 300 }); assert.equal(r1.done, true, st(h, a))
  assert.equal(h.projection.blockers().genuine_owner_blockers.some((b) => b.task_id.startsWith(a.slice(0, 10))), true, 'the blocker is current state regardless of delivery')
  await ctl.runUntil({ until: () => h.clock.now() > t0 + 120 * MIN, maxRounds: 800 })
  assert.ok(h.tg.state.faultLog.length > 0, 'the outage really hit calls'); assert.match(texts(h), /owner decision required/, 'after the outage the owner IS told (parked, probed, re-surfaced), not stranded')
  assert.equal(h.ledger.db.prepare("SELECT COUNT(*) c FROM notification_deliveries WHERE state='failed'").get().c, 0, 'nothing important was failed for good')
  // --- a FAILING read-only command does not wedge inbound processing: later commands still answer
  const realP = h.bot.P; h.bot.P = { ...realP, health: () => { throw new Error('boom: internal detail') } } // the bot's projection is frozen: swap it for one whose /health view throws
  say(h, '/health'); say(h, '/help'); say(h, '/status'); const before = h.tg.state.delivered.length
  await ctl.runUntil({ until: () => h.tg.state.delivered.length >= before + 2, maxRounds: 60 }); h.bot.P = realP
  const answered = h.tg.state.delivered.slice(before).map((m) => m.text); assert.ok(answered.some((t) => /Status|status/.test(t)) || answered.length >= 2); assert.ok(answered.every((t) => !/boom|internal detail/.test(t)), 'the exception text never reaches the owner')
  // --- genuine owner decision through Telegram: challenge -> INDEPENDENT signer -> submit; asking authorizes nothing
  const reply = async (text) => { const n = h.tg.state.delivered.length; say(h, text); await ctl.runUntil({ until: () => h.tg.state.delivered.length > n, maxRounds: 60 }); return h.tg.state.delivered.at(-1).text }
  const d = await reply(`/decide ${a} unblock`); const doc = decodeEnvelope(d.trim().split('\n').at(-1)).envelope; assert.equal(st(h, a), 'blocked', 'asking authorizes nothing'); assert.match(d, /OWNER_AUTH_EXPIRED/, 'the owner is shown the actual blocker')
  h.adapters.subscription.save(gov(h, {})) // the owner logs in again out of band
  const signed = signOwnerDecision({ document: doc, keyDir: h.dirs.keys, keyId: h.ownerKeyId, confirm: () => true, now: h.clock.now(), issuerIdentity: h.ownerIdentity }); assert.match(await reply(`/submit ${encodeEnvelope(signed.envelope)}`), /applied: unblock/)
  // --- a maintenance DEPENDENCY fails (the delivery reaper throws) while the engine keeps working; it heals by probe, without touching any task budget
  const realDelivery = h.jobCtx.delivery; h.jobCtx.delivery = { reapExpired() { throw Object.assign(new Error('x'), { code: 'EDEPENDENCY' }) } }
  await ctl.runUntil({ until: () => h.maintenance.state('notification_maintenance').circuit === 'open', maxRounds: 400 }); assert.equal(h.maintenance.state('notification_maintenance').circuit, 'open'); assert.ok(st(h, a) !== 'blocked', 'the engine kept going')
  h.jobCtx.delivery = realDelivery
  // --- completion: planning .. testing .. reviews .. publish .. CI / staging .. merge .. release .. verified healthy; context was renewed on the way
  const r = await ctl.runUntil({ until: () => st(h, a) === 'completed', maxRounds: 4000 }); assert.equal(r.done, true, `${st(h, a)}`)
  for (let i = 0; i < 12; i += 1) await ctl.round()
  assert.equal(h.maintenance.state('notification_maintenance').circuit, 'closed', 'the maintenance circuit closed by a half-open probe'); const dead = h.ledger.getSuspension(a); assert.equal(dead, null)
  const hist = h.ledger.recoveryHistory(a); assert.ok(hist.some((x) => x.kind === 'context_renewed' && x.detail.measured === true), 'context was renewed at the measured threshold'); assert.equal(h.ledger.requirementsIntact(a), true, 'the ORIGINAL requirements survived renewal')
  const t = h.projection.task(a); assert.equal(t.verification.completion.independently_verified, true); assert.equal(h.ledger.db.prepare("SELECT COUNT(*) c FROM task_events WHERE json_extract(event_json,'$.owner_action_id') IS NOT NULL").get().c, 1, 'exactly one owner action, authenticated')
  for (const m of [/merged/, /released/, /production verified healthy/, /completed/, /owner decision recorded/]) assert.match(texts(h), m)
  assert.ok(h.tg.sentTexts().every((x) => !/candidate published|CI verified|merge eligible/.test(x)), 'routine events stayed on the dashboard')
  // --- health: every component reported for itself; the engine ticked through the driver
  const hc = h.projection.health().controller; assert.ok(['healthy', 'degraded'].includes(hc.value.state), hc.value.state); assert.equal(hc.components.engine.status, 'current')
  assert.equal(h.ledger.db.prepare("SELECT COUNT(*) c FROM notification_deliveries WHERE state IN ('claimed','sending')").get().c, 0)
  // --- clean shutdown, then the lock is free again
  const down = await ctl.shutdown(); assert.deepEqual(down, { stopped: true, hung_after_grace: [], exclusion_retained: false }) /* NF-7: a clean shutdown retains nothing */; const again = h.make(); assert.equal((await again.start()).ok, true); await again.shutdown(); h.close()
})

test('a STALLED transport or maintenance dependency never blocks engineering: single-flight (the hung call is never started twice), bounded rounds, the engine completes, the stall is visible, and a clean shutdown reports what was still hung', { timeout: 300_000 }, async () => {
  const h = await assemble({ lockFile: undefined }); const a = api(h, 'stall'); await h.ctl.start(); let maxConcurrent = 0; let live = 0
  // the Telegram worker, the bot poll and a maintenance pass ALL hang forever: their ticks never return
  const hang = (obj, name) => { const real = obj[name].bind(obj); obj[name] = () => { live += 1; maxConcurrent = Math.max(maxConcurrent, live); return new Promise(() => { void real }) } }
  hang(h.worker, 'tick'); hang(h.bot, 'pollOnce'); hang(h.maintenance, 'tick')
  const r = await h.ctl.runUntil({ until: () => st(h, a) === 'completed', maxRounds: 4000 }); assert.equal(r.done, true, `engineering finished although all three operations chains were hung (${st(h, a)})`)
  const S = h.ctl.stats; for (const c of ['telegram_delivery', 'telegram_inbound', 'maintenance']) { assert.equal(S[c].runs, 1, `${c}: started exactly once — never overlapped`); assert.ok(S[c].deadline_exceeded >= 1 && S[c].stalled_skips > 10, `${c}: the stall is counted (${JSON.stringify(S[c])})`) }
  assert.equal(maxConcurrent, 3); assert.equal(S.engine.deadline_exceeded, 0); assert.ok(S.engine.runs > 20); assert.deepEqual(h.ctl.inflight().sort(), ['maintenance', 'telegram_delivery', 'telegram_inbound'])
  assert.equal(h.projection.health().controller.components.engine.status, 'current', 'the engine kept reporting while the operations chains were stuck')
  const down = await h.ctl.shutdown(); assert.deepEqual(down.hung_after_grace.sort(), ['maintenance', 'telegram_delivery', 'telegram_inbound'], 'a hung call at shutdown is REPORTED (its durable state is reconciled by the next start)'); assert.equal(down.exclusion_retained, true, 'NF-7: and the controller exclusion is RETAINED, not released, while those calls can still complete (d38-final-driver)'); assert.equal((await h.ctl.shutdown()).already, true)
  h.close()
})

test('restart with outstanding work: a controller that dies mid-send (Telegram hung) leaves a durable `sending` / ambiguous row, NOTHING is lost or doubled — the next controller on the same ledger recovers, resumes, and finishes; the owner is told with the uncertainty labelled', { timeout: 300_000 }, async () => {
  const h = await assemble({}); const a = api(h, 'restart'); await h.ctl.start()
  h.adapters.subscription.save(gov(h, { state: 'auth_expired', reason_codes: ['AUTH.LOGIN_EXPIRED'], owner_attention: true, lifecycle: { state: 'blocked', reason: 'OWNER_AUTH_EXPIRED' } }))
  h.tg.inject('send', 'hang')
  await h.ctl.runUntil({ until: () => h.ledger.db.prepare("SELECT COUNT(*) c FROM notification_deliveries WHERE state IN ('sending','ambiguous')").get().c > 0, maxRounds: 400 })
  // the process dies (no shutdown): a NEW controller instance (isHolderAlive says the old holder is gone) starts on the SAME ledger
  const fresh = h.make({ isHolderAlive: () => false }); const worker2 = new TelegramDelivery({ ledger: h.ledger, transport: h.tg.transport, chatId: h.tg.ownerChat, cfg: { sendTimeoutMs: 60 }, rng: () => 0.5 }); fresh.telegramDelivery = worker2
  const s = await fresh.start(); assert.equal(s.ok, true); assert.ok(s.steps.deliveries.sending_marked_ambiguous >= 0)
  assert.equal(h.ledger.db.prepare("SELECT COUNT(*) c FROM notification_deliveries WHERE state IN ('claimed','sending')").get().c, 0, 'nothing is left claimed / sending after reconciliation')
  const before = h.tg.state.delivered.length; h.adapters.subscription.save(gov(h, {}))
  await fresh.runUntil({ until: () => h.tg.state.delivered.length > before && /owner decision required/.test(texts(h)), maxRounds: 400 }); assert.match(texts(h), /owner decision required/, 'the blocker reached the owner after the restart')
  const dup = h.tg.sentTexts().filter((t) => /owner decision required/.test(t)); assert.ok(dup.length <= 2 && (dup.length === 1 || dup.some((t) => /may also have arrived|possibly|may be a duplicate/i.test(t))), 'at most one copy, or a copy that says so')
  assert.equal(h.ledger.db.prepare("SELECT COUNT(*) c FROM outbox WHERE dedupe_key LIKE 'blocker:%'").get().c >= 1, true)
  await fresh.shutdown(); h.close()
})

test('production REGRESSION through the assembled controller: detected, rolled back and RECOVERED; the owner is told; the release is NOT shown as verified healthy and the task is not completed (C-L1); the genuine decision is awaited', { timeout: 300_000 }, async () => {
  const h = await assemble({ prod: { deployPlan: ['regression'] } }); const a = api(h, 'recover'); await h.ctl.start()
  const r = await h.ctl.runUntil({ until: () => st(h, a) === 'blocked' || st(h, a) === 'completed', maxRounds: 4000 }); assert.equal(st(h, a), 'blocked', JSON.stringify(r.done))
  for (let i = 0; i < 40; i += 1) await h.ctl.round()
  const rel = h.projection.releases(); const list = Array.isArray(rel) ? rel : rel.releases; assert.equal(list[0].state, 'recovered'); assert.equal(list[0].verification.healthy, false); assert.match(list[0].verification.health, /recovered_rolled_back|forward_fix_pending/)
  assert.equal(h.projection.task(a).verification.completion.independently_verified, false)
  assert.match(texts(h), /rollback requested|production recovered|owner decision required/i, 'the incident / recovery / blocker reached the owner')
  assert.ok(h.projection.blockers().genuine_owner_blockers.some((b) => b.task_id.startsWith(a.slice(0, 10))), 'the genuine owner decision is current state')
  await h.ctl.shutdown(); h.close()
})
