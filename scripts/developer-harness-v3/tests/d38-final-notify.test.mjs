// D3.8 FINAL TARGETED REMEDIATION — NF-1 (critical notification visibility). SIMULATED: fake Telegram, in-memory / temp ledgers, fixture clock, no network, no token.
//
// ORIGINAL FAILURE (independent delta review, reproduced on 6f66bd49): a `production_incident` rejected twice with HTTP 400 (the full text AND the minimal fallback) became `undeliverable` with `surfaced_in` unset.
// The transport stayed HEALTHY, so no outage ever happened, so no recovery summary was ever raised: over 24 simulated hours the owner's phone never learned that the incident notice was not delivered, and
// /health, /status, /recovery and /blockers did not mention it either.
//
// The durable unconfirmed-notification model now makes "an important notice the owner has not confirmably received" an obligation that is surfaced WITHOUT an outage, bounded, never falsely acknowledged, and
// always readable from the same durable state on the phone (/health, /status, /notices) and on the dashboard.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { bareNotify, botHarness, TelegramDelivery, fanOut, enqueueOutbox, Ledger, createProjection, FixtureClock, createFakeTelegram, tmp } from './d38-helpers.mjs'
import { readHealth } from '../ops/notify/health.mjs'
import { unconfirmedCriticalRows } from '../ops/notify/recovery.mjs'
import { DELIVERY_DEFAULTS } from '../ops/notify/delivery.mjs'

const SEC = 1000; const MIN = 60 * SEC; const HOUR = 60 * MIN; const DAY = 24 * HOUR
const pump = async (b, ms, { step = 30 * SEC, worker = b.worker } = {}) => { for (let t = 0; t < ms; t += step) { await worker.tick(); b.clock.advance(step) } }
const incident = (b, rel, key = `inc-${rel}`) => b.emit('production_incident', { release_id: rel, code: 'HEALTH_CHECK_FAILED', state: 'open' }, { key })
const summaries = (b) => b.L.db.prepare("SELECT o.outbox_id, o.dedupe_key, d.state FROM outbox o JOIN notification_deliveries d ON d.outbox_id=o.outbox_id WHERE o.kind='maintenance_alert' AND json_extract(o.payload_json,'$.job')='notification_recovery' ORDER BY o.outbox_id").all()
const sentSummaries = (b) => b.tg.sentTexts().filter((t) => /job: notification_recovery/.test(t))
const cfg = DELIVERY_DEFAULTS

// ================================================================================================ NF-1 the exact reported scenario
test('NF-1 / the REPORTED scenario: an incident rejected twice with HTTP 400 on a HEALTHY transport is surfaced to the owner by a bounded summary — not left silent for 24 hours [ORIGINAL: surfaced_in unset, 0 summaries, nothing on the phone]', async () => {
  const b = bareNotify(); incident(b, 'rel-1'); b.tg.inject('send', 'bad_request', { times: 2 })
  for (let i = 0; i < 6; i += 1) { await b.worker.tick(); b.clock.advance(MIN) }
  const row = b.rows("severity='incident'")[0]; assert.equal(row.state, 'undeliverable', 'the exact reported state'); assert.equal(row.surfaced_in, null, 'not surfaced yet: the hold has not elapsed')
  b.emit('completion', { task_id: 't-2' }, { key: 'ok-1' }) // ordinary traffic keeps succeeding: the transport is HEALTHY throughout
  await pump(b, 24 * HOUR, { step: 30 * MIN })
  const after = b.rows("severity='incident'")[0]
  assert.equal(readHealth(b.L).state, 'healthy', 'no outage ever occurred: the old model (outage-only summaries) could never have surfaced this')
  assert.equal(after.state, 'undeliverable', 'never relabelled delivered'); assert.ok(after.surfaced_in !== null, 'the row is now listed in a summary')
  const texts = sentSummaries(b); assert.ok(texts.length >= 1, 'the owner was told'); assert.match(texts[0], /#ev1\b/, 'the summary names the event'); assert.match(texts[0], /NOT delivered/); assert.ok(!/^.*\bdelivered successfully\b/m.test(texts[0]))
  assert.match(texts[0], /\/notices/, 'it says where to see the list')
  b.close()
})

test('NF-1 / bounded: over 3 healthy days the same undelivered incident produces ONE summary + at most ONE reminder per day — never a stream of summaries', async () => {
  const b = bareNotify(); incident(b, 'rel-1'); b.tg.inject('send', 'bad_request', { times: 2 })
  await pump(b, 3 * DAY, { step: 10 * MIN })
  const s = summaries(b); assert.ok(s.length >= 1 && s.length <= 4, `1 summary + <=1 reminder/day over 3 days, saw ${s.length}`); assert.ok(s.every((x) => x.state === 'sent'))
  const keys = s.map((x) => x.dedupe_key); assert.equal(new Set(keys).size, keys.length, 'each summary has its own hour-bucket key (no duplicate creation)')
  const gaps = s.slice(1).map((x, i) => x.outbox_id - s[i].outbox_id); assert.ok(gaps.every((g) => g > 0))
  assert.ok(sentSummaries(b).slice(1).every((t) => /Reminder/.test(t)), 'later ones are labelled reminders'); assert.equal(b.rows("severity='incident'")[0].state, 'undeliverable'); b.close()
})

test('NF-1 / legacy FAILED critical rows (the reviewed candidate\'s terminal state) are surfaced exactly like undeliverable ones', async () => {
  const b = bareNotify(); incident(b, 'rel-legacy'); b.L.db.prepare("UPDATE notification_deliveries SET state='failed', last_code='RETRIES_EXHAUSTED', attempts=8 WHERE severity='incident'").run()
  assert.equal(unconfirmedCriticalRows(b.L, cfg, b.clock.now()).length, 1)
  await pump(b, 2 * HOUR, { step: 5 * MIN }); const t = sentSummaries(b); assert.equal(t.length, 1); assert.match(t[0], /#ev1\b/); assert.match(t[0], /NOT delivered/); assert.equal(b.rows("severity='incident'")[0].state, 'failed', 'the legacy state is left as it was (final), only SURFACED'); b.close()
})

test('NF-1 / a final-ambiguous critical notice is listed as POSSIBLY delivered (never as delivered, never blindly re-sent forever)', async () => {
  const b = bareNotify(); incident(b, 'rel-amb'); b.tg.inject('send', 'http5xx', { times: 2 }) // attempt and the single resend are both unknown outcomes
  await pump(b, 3 * HOUR, { step: MIN }); const r = b.rows("severity='incident'")[0]; assert.equal(r.state, 'ambiguous'); assert.ok(r.ambiguous_resends >= cfg.maxAmbiguousResends)
  const t = sentSummaries(b); assert.ok(t.length >= 1); assert.match(t[0], /possibly delivered/); assert.equal(b.rows("severity='incident'")[0].state, 'ambiguous', 'a summary does not convert uncertainty into delivery'); b.close()
})

test('NF-1 / an unconfirmed notice that arrives DURING an outage is still covered: the outage-recovery summary lists the undeliverable critical row (the recoverStep path)', async () => {
  const b = bareNotify(); const t0 = b.clock.now(); incident(b, 'rel-o'); b.tg.inject('send', 'bad_request', { times: 2 })
  await pump(b, 3 * MIN, { step: 30 * SEC }) // the row becomes undeliverable < the 10-minute hold: the outage path, not the periodic path, must carry it
  assert.equal(b.rows("severity='incident'")[0].state, 'undeliverable'); assert.equal(b.rows("severity='incident'")[0].surfaced_in, null)
  b.tg.outage(b.clock.now(), b.clock.now() + 40 * MIN, { mode: 'connect_fail' }); b.emit('genuine_blocker', { task_id: 'tb', state_revision: 1, reason: 'OWNER_AUTH_EXPIRED', codes: ['AUTH.X'] }, { taskId: 'tb', key: 'blk-tb' })
  await pump(b, 70 * MIN); const t = sentSummaries(b); assert.ok(t.length >= 1, 'a recovery summary was sent'); assert.ok(t.some((x) => /#ev1\b/.test(x) && /NOT delivered/.test(x)), 'it lists the undeliverable incident')
  const via = b.L.db.prepare("SELECT o.dedupe_key k FROM notification_deliveries d JOIN outbox o ON o.outbox_id=d.outbox_id WHERE d.delivery_id=(SELECT surfaced_in FROM notification_deliveries WHERE severity='incident')").get()
  assert.ok(via && !/:unconfirmed:/.test(via.k), `it was listed by the OUTAGE-RECOVERY summary itself (${via?.k}), not left to the later periodic one`); void t0; b.close()
})

test('NF-1 / a summary that is itself REJECTED keeps the underlying obligation, is retried only with exponential spacing (never a loop), is visible through the read-only queries, and the owner is told once the channel works', async () => {
  const b = bareNotify(); incident(b, 'rel-s'); const P = createProjection({ ledger: b.L, clock: b.clock.now })
  b.tg.inject('send', 'bad_request', { times: 400 }) // Telegram rejects EVERYTHING with 400 for the next days (a chat / configuration fault)
  await pump(b, 3 * DAY, { step: 10 * MIN })
  const s = summaries(b); assert.ok(s.length <= 16, `bounded summary creation while everything is rejected (${s.length})`); assert.ok(sends(b) <= 80, `bounded sends (${sends(b)})`)
  const inc = b.rows("severity='incident'")[0]; assert.equal(inc.state, 'undeliverable', 'the obligation is retained, not dropped and not "delivered"')
  const n = P.notices(); assert.ok(n.totals.critical_not_delivered >= 1, 'readable through the authenticated read-only projection'); assert.ok(n.items.some((i) => i.event === '#ev1'))
  const dash = P.notifications(); assert.equal(dash.undelivered.critical, n.totals.critical, 'the dashboard list and /notices are the SAME state')
  // the channel works again: the owner is told, at the latest after the spacing cap (a day)
  b.tg.clearFaults(); await pump(b, 2 * DAY, { step: 10 * MIN }); assert.ok(sentSummaries(b).length >= 1, 'once Telegram accepts messages the owner receives the summary naming the incident'); assert.ok(sentSummaries(b).some((t) => /#ev1\b/.test(t))); b.close()
})
const sends = (b) => b.tg.state.calls.filter((c) => c.op === 'send').length

test('NF-1 / restart: the obligation and its summary state are durable — a new worker over the reopened ledger neither loses nor duplicates the summary', async () => {
  const dir = tmp('dh38-nf1-'); const file = path.join(dir, 'ledger.sqlite'); const clock = new FixtureClock(); const tg = createFakeTelegram({ clock: clock.now })
  let L = Ledger.open(file, { clock: clock.now, historicalFixture: true }); const mk = (led) => new TelegramDelivery({ ledger: led, transport: tg.transport, chatId: tg.ownerChat, cfg: { sendTimeoutMs: 40 }, rng: () => 0.5 })
  enqueueOutbox(L, { taskId: null, kind: 'production_incident', dedupeKey: 'inc-r', payload: { release_id: 'rel-r', code: 'HEALTH_CHECK_FAILED', state: 'open' } }); const row = L.db.prepare("SELECT * FROM outbox WHERE dedupe_key='inc-r'").get(); fanOut(L, { ...row, payload: JSON.parse(row.payload_json) })
  tg.inject('send', 'bad_request', { times: 2 }); let w = mk(L); for (let i = 0; i < 4; i += 1) { await w.tick(); clock.advance(MIN) }
  assert.equal(L.db.prepare("SELECT state FROM notification_deliveries WHERE severity='incident'").get().state, 'undeliverable')
  L.close(); L = Ledger.open(file, { clock: clock.now, historicalFixture: true }); w = mk(L); w.recoverOnStart() // RESTART: nothing is in memory
  for (let i = 0; i < 40; i += 1) { await w.tick(); clock.advance(MIN) }
  const sums = tg.sentTexts().filter((t) => /job: notification_recovery/.test(t)); assert.equal(sums.length, 1, 'exactly one summary across the restart'); assert.match(sums[0], /#ev1\b/)
  L.close(); L = Ledger.open(file, { clock: clock.now, historicalFixture: true }); w = mk(L); w.recoverOnStart(); for (let i = 0; i < 90; i += 1) { await w.tick(); clock.advance(MIN) }
  assert.equal(tg.sentTexts().filter((t) => /job: notification_recovery/.test(t)).length, 1, 'a second restart inside the reminder interval adds nothing'); L.close()
})

// ================================================================================================ the phone
async function undeliverableCritical(h, n = 1) {
  const w = new TelegramDelivery({ ledger: h.ledger, transport: h.tg.transport, chatId: h.tg.ownerChat, cfg: { sendTimeoutMs: 40 }, rng: () => 0.5 })
  for (let i = 0; i < n; i += 1) { enqueueOutbox(h.ledger, { taskId: null, kind: 'production_incident', dedupeKey: `inc-${i}`, payload: { release_id: `rel-${i}`, code: 'HEALTH_CHECK_FAILED', state: 'open' } }); const r = h.ledger.db.prepare('SELECT * FROM outbox WHERE dedupe_key=?').get(`inc-${i}`); fanOut(h.ledger, { ...r, payload: JSON.parse(r.payload_json) }) }
  h.tg.inject('send', 'bad_request', { times: 2 * n })
  for (let i = 0; i < 400 && h.ledger.db.prepare("SELECT COUNT(*) c FROM notification_deliveries WHERE state='undeliverable'").get().c < n; i += 1) { await w.tick(); h.clock.advance(5 * SEC) }
  h.tg.clearFaults() // (the bot's own replies must not inherit leftover scripted faults)
  return w
}

test('NF-1 / the PHONE: /health and /status show the undelivered-critical count, its age and bounded event ids, labelled as delivery status (not task or production health); /notices lists every one, paginated', async () => {
  const h = await botHarness(); await undeliverableCritical(h, 12); h.clock.advance(7 * MIN)
  for (const cmd of ['/health', '/status']) {
    const r = await h.say(cmd); const t = r.replies.join('\n')
    assert.match(t, /notification delivery \(about Telegram only, not task or production health\): 12 important notice\(s\) NOT confirmed delivered \(12 not delivered, 0 possibly delivered\), oldest \d+m/, `${cmd}: count and age`)
    const ids = t.match(/#ev\d+/g) ?? []; assert.ok(ids.length >= 1 && ids.length <= 5, `${cmd}: bounded event ids (${ids.length})`); assert.match(t, /\/notices/)
  }
  const seen = []; let cursor = ''; let pages = 0
  for (;;) { const r = await h.say(`/notices${cursor}`); const t = r.replies.join('\n'); pages += 1; seen.push(...(t.match(/^#ev\d+/gm) ?? [])); assert.match(t, /Delivery status only/, 'distinguished from task completion / production health'); const m = /more: \/notices (\d+)/.exec(t); if (!m) break; cursor = ` ${m[1]}`; assert.ok(pages < 10) }
  assert.equal(new Set(seen).size, 12, 'the owner can discover EVERY outstanding important notice from the phone'); assert.equal(seen.length, 12, 'no duplicates across pages'); assert.ok(pages >= 2, 'bounded pages')
  const bad = await h.say('/notices nonsense'); assert.match(bad.replies.join(''), /usage: \/notices/); const all = await h.say('/notices all'); assert.match(all.replies.join('\n'), /all outstanding/); h.close()
})

test('NF-1 / the dashboard and the phone derive the numbers from the SAME durable state, and an undelivered notice never changes what a task or production health says', async () => {
  const h = await botHarness(); await undeliverableCritical(h, 3)
  const local = createProjection({ ledger: h.ro, policy: h.policy, clock: h.clock.now, sensitivity: 'local' }); const remote = h.remote
  const a = local.health().notification_delivery.undelivered; const b2 = remote.health().notification_delivery.undelivered; const n = remote.notices().totals
  assert.equal(a.critical, 3); assert.equal(b2.critical, 3); assert.equal(n.critical, 3); assert.deepEqual(a.critical_event_ids, b2.critical_event_ids)
  assert.equal(local.overview().tasks.total, 0, 'no task was created or changed by a notification failure'); assert.ok(!('production' in local.notices()), 'the notices view carries no task or production verdict'); assert.match(remote.notices().note, /says nothing about whether a task finished or whether production is healthy/); h.close()
})

test('NF-1 / no false acknowledgement: a critical row is never moved to `sent` by a summary, a re-listing or a restart; only a confirmed send of THAT row does', async () => {
  const b = bareNotify(); incident(b, 'rel-fa'); b.tg.inject('send', 'bad_request', { times: 2 }); await pump(b, 2 * DAY, { step: 10 * MIN })
  const r = b.rows("severity='incident'")[0]; assert.equal(r.state, 'undeliverable'); assert.equal(r.remote_ref, null, 'no remote message reference: nothing was ever accepted for this row')
  const P = createProjection({ ledger: b.L, clock: b.clock.now }); assert.equal(P.notices().items.find((i) => i.event === '#ev1').certainty, 'not_delivered'); b.close()
})
