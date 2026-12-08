// D3.8 test helpers (not a test file). Everything is SIMULATED: temp ledgers, the simulated GitHub + production world, generated TEST keys, a fake Telegram. No network, no real token.
import { Ledger } from '../orchestrator/ledger/ledger.mjs'
import { createProjection } from '../ops/projection/index.mjs'
import { observeAll } from '../ops/observer.mjs'
export * from './d37-helpers.mjs'
import { rh, api, st, tmp, toMergeEligible } from './d37-helpers.mjs'

/** A release harness + a READ-ONLY ledger handle + the shared projection over it (what the dashboard and the Telegram router consume). */
export async function opsHarness(o = {}) {
  const h = await rh(o)
  const ro = Ledger.openReadOnly(h.dirs.ledger, { clock: h.clock.now })
  const projection = createProjection({ ledger: ro, policy: h.policy, clock: h.clock.now, sensitivity: o.sensitivity ?? 'local' })
  const close = () => { ro.close(); h.close() }
  return { ...h, ro, projection, close, observe: () => observeAll(h.ledger, h.adapters, { now: h.clock.now() }) }
}
/** Drive everything (engine, delivery, merge, release) until the predicate holds. */
export const run = (h, until, maxRounds = 3000) => h.drive({ until, maxRounds })
export { rh, api, st, tmp, toMergeEligible }

// ---- notification helpers (D3.8 Workstream 2) ----
import { createFanoutNotifier, fanOut } from '../ops/notify/fanout.mjs'
import { TelegramDelivery } from '../ops/notify/delivery.mjs'
import { createFakeTelegram } from '../ops/sim/fake-telegram.mjs'
import { FixtureClock } from '../orchestrator/sim/harness.mjs'
import { enqueueOutbox } from '../orchestrator/ledger/intents.mjs'
export { createFanoutNotifier, fanOut, TelegramDelivery, createFakeTelegram, FixtureClock, enqueueOutbox }

/** A bare in-memory ledger on a fixture clock + fake Telegram + the delivery worker (no engine). */
export function bareNotify(o = {}) {
  const clock = o.clock ?? new FixtureClock(); const L = Ledger.open(':memory:', { clock: clock.now }); const tg = createFakeTelegram({ clock: clock.now })
  const worker = new TelegramDelivery({ ledger: L, transport: tg.transport, chatId: tg.ownerChat, cfg: { sendTimeoutMs: 40, ...(o.delivery ?? {}) }, rng: () => 0.5 })
  const emit = (kind, payload, { taskId = null, key = `k-${Math.random()}` } = {}) => { enqueueOutbox(L, { taskId, kind, dedupeKey: key, payload }); const row = L.db.prepare('SELECT * FROM outbox WHERE dedupe_key=?').get(key); return fanOut(L, { ...row, payload: JSON.parse(row.payload_json) }, o.fanout) }
  const rows = (sql = '1=1') => L.db.prepare(`SELECT * FROM notification_deliveries WHERE ${sql} ORDER BY delivery_id`).all()
  return { L, clock, tg, worker, emit, rows, close: () => L.close() }
}
/** The full release harness whose engine notifies through the LOCAL fan-out, with a fake Telegram + worker beside it. */
export async function notifyHarness(o = {}) {
  const h = await opsHarness(o); h.adapters.notifier = createFanoutNotifier(h.ledger, o.fanout)
  const tg = createFakeTelegram({ clock: h.clock.now }); const worker = new TelegramDelivery({ ledger: h.ledger, transport: tg.transport, chatId: tg.ownerChat, cfg: { sendTimeoutMs: 40, ...(o.delivery ?? {}) }, rng: () => 0.5 })
  return { ...h, tg, worker }
}
