// D3.8 FINAL TARGETED REMEDIATION — NF-7 (shutdown with outstanding work) and the hung-job half of NF-8's maintenance consolidation (hung jobs are never started beside themselves). SIMULATED.
//
// ORIGINAL FAILURE (independent delta review): the simulated driver's single-flight was verified, but `shutdown()` released the controller lock after a bounded grace even though a hung engine / maintenance /
// transport call could still COMPLETE — and write — later. A replacement controller could then be admitted while an earlier operation was still capable of unfenced state mutation. A Promise timeout does not
// cancel the work behind it. The simulation has no way to kill a call, so the strongest guarantee it can give is FAIL-CLOSED RETENTION: exclusion is kept until the last call has really returned.
// Actual process termination, OS-enforced exclusion and trusted live controller fencing remain D3.9 requirements (doc 57 §NF-7); nothing here claims them.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { botHarness, api, tmp, createFanoutNotifier, TelegramDelivery } from './d38-helpers.mjs'
import { SimulatedController } from '../ops/sim/controller-driver.mjs'
import { Maintenance, standardJobs } from '../ops/maintenance.mjs'

const engineBeats = (h) => h.ledger.db.prepare("SELECT COUNT(*) c FROM controller_observations WHERE kind='controller_heartbeat' AND subject='engine'").get().c
async function assemble(o = {}) {
  const h = await botHarness({ config: 'p8', p9: true, ...o }); h.adapters.notifier = createFanoutNotifier(h.ledger)
  const worker = new TelegramDelivery({ ledger: h.ledger, transport: h.tg.transport, chatId: h.tg.ownerChat, cfg: { sendTimeoutMs: 60 }, rng: () => 0.5 })
  const jobCtx = { ledger: h.ledger, adapters: h.adapters, delivery: worker, backupDir: tmp('dh38-fdrv-bk-'), backupOpts: { freeMb: () => 1e9, minFreeMb: 0 } }
  const maintenance = new Maintenance({ ledger: h.ledger, jobs: standardJobs(jobCtx), cfg: { failuresToOpen: 3 } })
  const lockFile = path.join(tmp('dh38-fdrv-'), 'controller.lock')
  const make = (extra = {}) => new SimulatedController({ engine: h.engine, ledger: h.ledger, clock: h.clock, lockFile, decisions: h.od, delivery: h.delivery, merge: h.merge, release: h.release, telegramDelivery: worker, bot: h.bot, maintenance, cfg: { chainDeadlineMs: 80, shutdownGraceMs: 60 }, ...extra })
  return { ...h, worker, maintenance, make, ctl: make() }
}
const tick = (ms = 5) => new Promise((r) => setTimeout(r, ms))

test('NF-7 / clean shutdown: nothing outstanding -> the exclusion is released and a replacement controller is admitted at once', async () => {
  const h = await assemble(); assert.equal((await h.ctl.start()).ok, true); await h.ctl.round()
  const down = await h.ctl.shutdown(); assert.deepEqual(down, { stopped: true, hung_after_grace: [], exclusion_retained: false })
  const next = h.make(); const s = await next.start(); assert.equal(s.ok, true, 'a replacement is admitted after a clean shutdown'); await next.shutdown(); h.close()
})

test('NF-7 / a HUNG engine call at shutdown: the exclusion is RETAINED, a replacement controller is refused, a restart of the same driver is refused, the late result is DISCARDED (no health written by a stopped generation), and the exclusion is released only when the call really returns [ORIGINAL: the lock was released after the grace period while the call could still complete]', async () => {
  const h = await assemble(); assert.equal((await h.ctl.start()).ok, true)
  let finish; const realTick = h.engine.tick.bind(h.engine); h.engine.tick = () => new Promise((resolve) => { finish = () => resolve({ progressed: true }) }) // hangs until the test lets it complete
  const r = await h.ctl.round(); assert.equal(r.engine.skipped, 'deadline_exceeded'); assert.equal(h.ctl.stats.engine.deadline_exceeded, 1); assert.ok(h.ctl.inflight().includes('engine'))
  const down = await h.ctl.shutdown(); assert.equal(down.stopped, true); assert.ok(down.hung_after_grace.includes('engine')); assert.equal(down.exclusion_retained, true); assert.equal(h.ctl.exclusionRetained, true)
  // replacement admission: refused by the controller lock (the holder is alive and has not released it)
  const second = h.make(); const refused = await second.start(); assert.equal(refused.ok, false); assert.match(refused.code, /LOCK|CONTROLLER/, 'a replacement cannot start while an earlier operation is still capable of writing')
  assert.deepEqual(await h.ctl.start(), { ok: false, code: 'DRIVER.EXCLUSION_RETAINED' }, 'and neither can this driver restart on top of its own hung call')
  assert.equal((await h.ctl.shutdown()).already, true); assert.equal((await h.ctl.shutdown()).exclusion_retained, true, 'repeated shutdown stays retained')
  assert.deepEqual(await h.ctl.round(), { engine: { skipped: 'stopped' }, telegram_delivery: { skipped: 'stopped' }, telegram_inbound: { skipped: 'stopped' }, maintenance: { skipped: 'stopped' }, progressed: false }, 'a stopped driver runs nothing')
  const beats = engineBeats(h)
  // LATE COMPLETION of the stopped generation's call: it finishes, it is counted, nothing is recorded as that generation's health, and ONLY NOW is the exclusion released
  finish(); await tick(20)
  assert.equal(h.ctl.exclusionRetained, false, 'released when (and only when) the last outstanding call returned'); assert.equal(h.ctl.stats.engine.late_completions, 1); assert.equal(engineBeats(h), beats, 'a stopped generation writes no engine health after the fact')
  const third = h.make(); const ok = await third.start(); assert.equal(ok.ok, true, 'now the replacement is admitted'); h.engine.tick = realTick; await third.shutdown(); h.close()
})

test('NF-7 / shutdown with a hung OPERATIONS chain (Telegram delivery) retains the exclusion the same way, and releases it after the late completion', async () => {
  const h = await assemble(); await h.ctl.start(); let finish; h.worker.tick = () => new Promise((resolve) => { finish = () => resolve({ sent: 0 }) })
  await h.ctl.round(); const down = await h.ctl.shutdown(); assert.deepEqual(down.hung_after_grace, ['telegram_delivery']); assert.equal(down.exclusion_retained, true)
  assert.equal((await h.make().start()).ok, false); finish(); await tick(20); assert.equal(h.ctl.exclusionRetained, false); assert.equal(h.ctl.stats.telegram_delivery.late_completions, 1); const fresh = h.make(); assert.equal((await fresh.start()).ok, true); await fresh.shutdown(); h.close()
})

test('NF-7 / stale-generation writes: a call that RETURNS during the shutdown grace is a stopped generation\'s result and is discarded, not recorded; and a call that never returns keeps the exclusion until the process would be terminated (D3.9) — never silently abandoned', async () => {
  const h = await assemble(); await h.ctl.start(); h.engine.tick = () => new Promise((resolve) => setTimeout(() => resolve({ progressed: true }), 30)) // returns within the grace
  const round = h.ctl.round(); const beatsBefore = engineBeats(h); const down = await h.ctl.shutdown(); await round
  assert.equal(down.exclusion_retained, false, 'it returned inside the grace: nothing outstanding'); assert.equal(engineBeats(h), beatsBefore, 'the result of the stopped generation was discarded')
  assert.ok(h.ctl.stats.engine.discarded_stale >= 1); const fresh = h.make(); assert.equal((await fresh.start()).ok, true); await fresh.shutdown(); h.close()
})
