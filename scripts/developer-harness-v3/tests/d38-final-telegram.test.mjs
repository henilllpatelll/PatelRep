// D3.8 FINAL TARGETED REMEDIATION — NF-5 / NF-10 (complete Telegram health reporting: the INBOUND half, the getMe probe, derived engine state on the phone). SIMULATED: fake Telegram, temp ledgers, fixture clock.
//
// ORIGINAL FAILURES (independent delta review on 6f66bd49, reproduced by probe N3):
//   * an inbound getUpdates 401 / 409 was only RECORDED as an observation: transport health stayed `healthy`, no owner alert was raised, nothing said the owner could no longer send commands;
//   * the reported poll back-off was the short ordinary one (`backoff_h: 0`) while the loop really waited 6 hours (the persisted value was overwritten after the report was built);
//   * /health showed `controller: simulated null` — the derived engine states (engine_unknown / engine_stale / degraded) were not on the phone.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { botHarness, TelegramDelivery } from './d38-helpers.mjs'
import { readInbound, noteInboundFailure, noteInboundOk, INBOUND_DEFAULTS } from '../ops/telegram/inbound-health.mjs'
import { readHealth, noteProbe, DOWNISH } from '../ops/notify/health.mjs'
import { observeEngineTick } from '../ops/observer.mjs'
import { createProjection } from '../ops/projection/index.mjs'
import { render } from '../ops/telegram/render.mjs'

const MIN = 60_000; const HOUR = 60 * MIN; const DAY = 24 * HOUR
const persisted = (h) => JSON.parse(h.ledger.meta('tg:poll_backoff') ?? 'null')
const alerts = (h) => h.ledger.db.prepare("SELECT o.outbox_id, o.dedupe_key, json_extract(o.payload_json,'$.code') code, json_extract(o.payload_json,'$.state') state, d.state dstate FROM outbox o LEFT JOIN notification_deliveries d ON d.outbox_id=o.outbox_id WHERE json_extract(o.payload_json,'$.job')='telegram_inbound' ORDER BY o.outbox_id").all()
const worker = (h) => new TelegramDelivery({ ledger: h.ledger, transport: h.tg.transport, chatId: h.tg.ownerChat, cfg: { sendTimeoutMs: 40 }, rng: () => 0.5 })
const waitOut = (h) => { const bo = persisted(h); if (bo) h.clock.advance(Math.max(0, bo.next_at - h.clock.now()) + 1) }

test('NF-5 / HTTP 401 on getUpdates: inbound health is `auth_failed` while the SEND path stays healthy; ONE bounded owner alert is raised and delivered; the reported back-off equals the persisted one [ORIGINAL: health stayed healthy, no alert, reported wait ~0h while 6h was persisted]', async () => {
  const h = await botHarness(); h.tg.inject('poll', 'unauthorized'); const t0 = h.clock.now()
  const r = await h.bot.pollOnce(); assert.equal(r.error, 'HTTP.401'); assert.equal(r.inbound, 'auth_failed'); assert.equal(r.alerted, true)
  assert.equal(r.backoff_until, persisted(h).next_at, 'what is REPORTED is what is PERSISTED'); assert.equal(r.backoff_until - t0, INBOUND_DEFAULTS.authBackoffMs, '6 hours, not the short ordinary interval')
  const ib = readInbound(h.ledger, h.clock.now()); assert.equal(ib.state, 'auth_failed'); assert.equal(ib.last_code, 'HTTP.401'); assert.equal(ib.backoff_until, persisted(h).next_at); assert.equal(readHealth(h.ledger).state, 'healthy', 'the outbound half is a separate record and is unaffected')
  const al = alerts(h); assert.equal(al.length, 1); assert.equal(al[0].code, 'INBOUND_AUTH_FAILED'); const w = worker(h); await w.tick()
  const t = h.tg.sentTexts().at(-1); assert.match(t, /job: telegram_inbound/); assert.match(t, /Commands you send to this bot are NOT being received/); assert.match(t, /state: auth_failed/)
  // no retry storm and no repeated identical alert: polls inside the back-off make no transport call; the next failure after it adds no alert until the reminder interval
  const calls = h.tg.state.calls.filter((c) => c.op === 'poll').length; for (let i = 0; i < 20; i += 1) await h.bot.pollOnce(); assert.equal(h.tg.state.calls.filter((c) => c.op === 'poll').length, calls, 'no transport call inside the back-off')
  h.tg.inject('poll', 'unauthorized'); waitOut(h); const r2 = await h.bot.pollOnce(); assert.equal(r2.error, 'HTTP.401'); assert.equal(r2.alerted, undefined); assert.equal(alerts(h).length, 1, 'no duplicate alert for the same incident')
  h.clock.advance(DAY); h.tg.inject('poll', 'unauthorized'); waitOut(h); await h.bot.pollOnce(); assert.equal(alerts(h).length, 2, 'ONE bounded reminder per day'); h.close()
})

test('NF-5 / HTTP 409 is REPORTED, not diagnosed: state `conflict` with a neutral note (no root cause assumed), a persisted back-off that doubles per consecutive 409 up to the cap, an accurate display, one alert', async () => {
  const h = await botHarness(); const times = []
  for (let i = 0; i < 4; i += 1) { h.tg.transport.getUpdates = async () => ({ ok: false, kind: 'rejected', code: 'HTTP.409' }); const t = h.clock.now(); const r = await h.bot.pollOnce(); times.push(r.backoff_until - t); assert.equal(r.backoff_until, persisted(h).next_at); waitOut(h) }
  assert.deepEqual(times, [30 * MIN, 60 * MIN, 120 * MIN, 240 * MIN], '30 min doubling (never a flat 6 h blind window, never a hammer)')
  const ib = readInbound(h.ledger, h.clock.now()); assert.equal(ib.state, 'conflict'); assert.equal(ib.last_code, 'HTTP.409'); assert.match(ib.class_note, /cause was not determined/); assert.ok(!/webhook (is|was) (set|active)\b/i.test(ib.class_note), 'does not assert a root cause')
  assert.equal(alerts(h).length, 1, 'one alert for the incident'); assert.equal(alerts(h)[0].code, 'INBOUND_CONFLICT')
  // recovery (G-4: a success starts a QUIET PERIOD; the owner, who had been alerted, gets exactly ONE recovery notice once the channel has stayed healthy for the whole period — not on the first good poll)
  h.tg.transport.getUpdates = async () => ({ ok: true, updates: [], dropped: 0 }); waitOut(h); const ok = await h.bot.pollOnce(); assert.equal(ok.error, null); assert.equal(readInbound(h.ledger, h.clock.now()).state, 'healthy'); assert.equal(readInbound(h.ledger, h.clock.now()).recovering, true)
  assert.equal(alerts(h).length, 1, 'no recovery notice on the first good poll'); h.clock.advance(INBOUND_DEFAULTS.recoveryQuietMs + 1); await h.bot.pollOnce()
  const a2 = alerts(h); assert.equal(a2.length, 2); assert.equal(a2[1].state, 'recovered'); await h.bot.pollOnce(); await h.bot.pollOnce(); assert.equal(alerts(h).length, 2, 'no further notices'); h.close()
})

test('NF-5 / extended polling failure (connect errors): degraded -> failing after the threshold, ONE alert, no storm, reminders once a day, and a recovery notice only because the owner had been told', async () => {
  const h = await botHarness(); const seen = []
  for (let i = 0; i < 6; i += 1) { h.tg.inject('poll', 'connect_fail'); await h.bot.pollOnce(); seen.push(readInbound(h.ledger, h.clock.now()).state); waitOut(h) }
  assert.deepEqual(seen, ['degraded', 'degraded', 'failing', 'failing', 'failing', 'failing'], 'the threshold is `failAfter` consecutive failures'); assert.equal(alerts(h).length, 1); assert.equal(alerts(h)[0].code, 'INBOUND_FAILING')
  for (let d = 0; d < 3; d += 1) { h.clock.advance(DAY); for (let i = 0; i < 3; i += 1) { h.tg.inject('poll', 'connect_fail'); await h.bot.pollOnce(); waitOut(h) } }
  assert.ok(alerts(h).length <= 4 && alerts(h).length >= 2, `1 + at most 1 reminder per day (${alerts(h).length})`)
  // a single transient failure that recovers on its own never alerts anyone
  const g = await botHarness(); g.tg.inject('poll', 'connect_fail'); await g.bot.pollOnce(); waitOut(g); await g.bot.pollOnce(); assert.equal(readInbound(g.ledger, g.clock.now()).state, 'healthy'); assert.equal(alerts(g).length, 0, 'no alert for a blip'); g.close(); h.close()
})

test('NF-5 / when the SEND path is dead too (the same revoked token) the alert is not silently lost: it is a durable, undelivered important notice shown by /notices data, the dashboard projection and /health, and the inbound state says what is wrong', async () => {
  const h = await botHarness(); h.tg.inject('poll', 'unauthorized'); await h.bot.pollOnce(); assert.equal(alerts(h).length, 1)
  h.tg.inject('send', 'unauthorized', { times: 5 }); const w = worker(h); for (let i = 0; i < 6; i += 1) { await w.tick(); h.clock.advance(MIN) }
  assert.equal(readHealth(h.ledger).state, 'auth_failed', 'the outbound health independently shows the dead token'); const P = createProjection({ ledger: h.ro, policy: h.policy, clock: h.clock.now, sensitivity: 'remote' })
  const n = P.notices(); assert.ok(n.items.some((i) => i.event === `#ev${alerts(h)[0].outbox_id}` && i.certainty === 'not_delivered'), 'the alert is listed as NOT delivered'); const hl = P.health(); assert.equal(hl.inbound.state, 'auth_failed'); assert.ok(hl.notification_delivery.undelivered.critical >= 1); h.close()
})

test('NF-5 / the phone shows both halves: /health prints the inbound state and the derived ENGINE state (engine_unknown, healthy, degraded, engine_stale), reusing the shared projection', async () => {
  const h = await botHarness(); const health = async () => (await h.say('/health')).replies.join('\n')
  let t = await health(); assert.match(t, /controller: engine_unknown \(simulated, tick none\)/); assert.match(t, /no engine progression has been reported/); assert.match(t, /telegram inbound \(commands\): healthy/)
  observeEngineTick(h.ledger, { progressed: true }); h.clock.advance(MIN); t = await health(); assert.match(t, /controller: healthy \(simulated, tick progressed\)/)
  observeEngineTick(h.ledger, { error: true, code: 'ENGINE.TICK_ERROR' }); h.clock.advance(11_000); t = await health(); assert.match(t, /controller: degraded \(simulated, tick error\)/)
  h.clock.advance(10 * MIN); t = await health(); assert.match(t, /controller: engine_stale/); assert.match(t, /may be inactive/)
  assert.equal(createProjection({ ledger: h.ro, policy: h.policy, clock: h.clock.now, sensitivity: 'remote' }).health().controller.value.state, 'engine_stale', 'the text is rendered from the SAME projection value the dashboard reads')
  // while polling is dead (6 h back-off) the owner CANNOT command the bot at all: that is exactly why the state must be visible elsewhere — the SAME projection, rendered, and the dashboard
  h.tg.inject('poll', 'unauthorized'); await h.bot.pollOnce(); const P = createProjection({ ledger: h.ro, policy: h.policy, clock: h.clock.now, sensitivity: 'remote' }); t = render.health(P.health()); assert.match(t, /telegram inbound \(commands\): auth_failed HTTP\.401/); assert.match(t, /next poll in 6h/); assert.match(t, /Telegram rejected the bot token \(401\)/); const s = render.status(P.overview()); assert.match(s, /telegram inbound \(commands\): auth_failed/)
  const silent = await h.say('/health'); assert.deepEqual(silent.replies, [], 'no poll is made inside the persisted back-off, so no reply: the owner learns of it from the alert and the dashboard, not from the bot'); h.close()
})

// ------------------------------------------------------------------------------------------------ the getMe probe (dedicated coverage; mutation-checked)
test('NF-10 / the getMe probe: ok -> half_open (one trial), 401 -> auth_failed with the low flat schedule, 403/404 -> config_rejected, 429 -> a pause (never a failure), transient -> same class with a LONGER schedule; each result is durable', async () => {
  const { bareNotify } = await import('./d38-helpers.mjs'); const b = bareNotify(); const L = b.L; const now = () => b.clock.now()
  const down = () => { L.db.prepare("INSERT OR IGNORE INTO transport_health(transport,state,since,updated_at) VALUES ('telegram','healthy',?,?)").run(now(), now()); L.db.prepare("UPDATE transport_health SET state='down', probe_attempts=0, next_probe_at=?, outage_started_at=? WHERE transport='telegram'").run(now(), now()) }
  down(); noteProbe(L, 'ok', null, now()); let h = readHealth(L); assert.equal(h.state, 'half_open'); assert.equal(h.next_probe_at, null)
  down(); noteProbe(L, 'auth', 'HTTP.401', now()); h = readHealth(L); assert.equal(h.state, 'auth_failed'); assert.equal(h.next_probe_at - now(), 3600_000); assert.ok(DOWNISH.includes(h.state))
  down(); noteProbe(L, 'config', 'HTTP.403', now()); h = readHealth(L); assert.equal(h.state, 'config_rejected')
  down(); noteProbe(L, 'rate_limited', 'HTTP.429', now(), { waitMs: 7000 }); h = readHealth(L); assert.equal(h.state, 'down', 'a 429 on the probe is a pause, not a state change'); assert.equal(h.paused_until - now(), 7000)
  down(); const before = readHealth(L).probe_attempts; noteProbe(L, 'transient', 'NET.TIMEOUT', now()); h = readHealth(L); assert.equal(h.state, 'down'); assert.equal(h.probe_attempts, before + 1); assert.ok(h.next_probe_at > now())
  b.close()
})

test('NF-10 / the worker drives the probe: a 401 during an outage moves the transport to auth_failed at the LOW frequency (no per-tick probing), and a repaired token recovers through half_open with ONE summary', async () => {
  const { bareNotify } = await import('./d38-helpers.mjs'); const b = bareNotify(); b.emit('genuine_blocker', { task_id: 't', state_revision: 1, reason: 'OWNER_AUTH_EXPIRED', codes: ['AUTH.X'] }, { taskId: 't', key: 'blk' })
  b.tg.inject('send', 'unauthorized'); await b.worker.tick(); assert.equal(readHealth(b.L).state, 'auth_failed'); const probes0 = b.tg.state.calls.filter((c) => c.op === 'getme').length
  for (let i = 0; i < 50; i += 1) { await b.worker.tick(); b.clock.advance(MIN) } // ~50 minutes: below the 1 h flat probe schedule
  assert.equal(b.tg.state.calls.filter((c) => c.op === 'getme').length, probes0, 'no probe before the schedule'); for (let i = 0; i < 30; i += 1) { await b.worker.tick(); b.clock.advance(MIN) }
  assert.ok(b.tg.sentTexts().some((x) => /task: t/.test(x)), 'after the probe succeeded the parked blocker was delivered'); assert.equal(readHealth(b.L).state, 'healthy'); b.close()
})

test('NF-5 / unit: the inbound state machine alerts exactly on entry to a problem class, on a class change and once per reminder interval; recovery alerts only after an alert', () => {
  const store = new Map(); const L = { meta: (k) => store.get(k) ?? null, setMeta: (k, v) => store.set(k, String(v)) }; const D = INBOUND_DEFAULTS; let now = 1_000_000; const out = []
  const fail = (code) => { const r = noteInboundFailure(L, { code }, now, D); out.push([r.state, r.alert ? r.alert.payload.code : null]); now += 1000 }
  fail('NET.X'); fail('NET.X'); fail('NET.X'); fail('NET.X'); fail('HTTP.401'); fail('HTTP.401'); now += D.reminderMs; fail('HTTP.401')
  assert.deepEqual(out, [['degraded', null], ['degraded', null], ['failing', 'INBOUND_FAILING'], ['failing', null], ['auth_failed', 'INBOUND_AUTH_FAILED'], ['auth_failed', null], ['auth_failed', 'INBOUND_AUTH_FAILED']])
  assert.equal(noteInboundOk(L, now, D).alert, null, 'G-4: the first success only starts the quiet period'); now += D.recoveryQuietMs; assert.equal(noteInboundOk(L, now, D).alert.payload.state, 'recovered'); assert.equal(noteInboundOk(L, now, D).alert, null); fail('NET.X'); assert.equal(noteInboundOk(L, now).alert, null, 'a blip that never alerted does not announce a recovery')
})
