// D3.8 CI-3 / F-2 — polling-incident reminders must not be starved by alternating failure classes, and alert bookkeeping must follow the DURABLE outbox. SIMULATED (fixture clock, in-memory / temp ledgers, fake Telegram).
//
// ORIGINAL FAILURE (independent reviewer, Low): on a CLASS CHANGE the alert key was `incident:state:0`. Alternating failing / auth_failed re-used the key of that class's first alert; the outbox rejected the duplicate
// (INSERT OR IGNORE) but `alerted_at` and `alerts` were advanced anyway, so the 24 h reminder clock restarted on every alternation and NO reminder was ever produced (two alerts in ~94 simulated hours). The bookkeeping was
// also saved BEFORE the bot enqueued, so a failed enqueue still counted as "alerted". Now: each class alerts once per incident, reminders count from the last alert actually ENQUEUED, keys carry a monotonic per-incident
// sequence, and with `raise` the enqueue + bookkeeping commit together (a failed enqueue leaves the alert due).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { FixtureClock, Ledger, tmp, botHarness } from './d38-helpers.mjs'
import { raiseAlert } from '../ops/notify/fanout.mjs'
import { INBOUND_DEFAULTS, noteInboundFailure, noteInboundOk, readInbound } from '../ops/telegram/inbound-health.mjs'

const MIN = 60_000; const HOUR = 3600_000; const D = INBOUND_DEFAULTS
const keys = (L) => L.db.prepare("SELECT dedupe_key k FROM outbox WHERE dedupe_key LIKE 'telegram_inbound:%' ORDER BY outbox_id").all().map((r) => r.k)
const rec = (L) => JSON.parse(L.meta('tg:inbound_health'))
const sim = (o = {}) => {
  const clock = o.clock ?? new FixtureClock(); const file = o.file ?? ':memory:'; const s = { clock, L: o.L ?? Ledger.open(file, { clock: clock.now }), file, raise: null }
  const raise = (k, p) => (s.raise ?? raiseAlert)(s.L, k, p)
  s.fail = (code = 'NET.X') => noteInboundFailure(s.L, { code }, clock.now(), D, { raise }); s.ok = () => noteInboundOk(s.L, clock.now(), D, { raise })
  s.reopen = () => { s.L.close(); s.L = Ledger.open(file, { clock: clock.now }) }
  return s
}
/** the independent reviewer's scenario: a 10-minute poll cadence where the failure class alternates NET.X (failing) / HTTP.401 (auth_failed) with no success in between */
const alternate = (s, hours, from = 0) => { const out = []; for (let i = from; i * 10 * MIN < hours * HOUR; i += 1) { out.push([s.clock.now(), s.fail(i % 2 === 0 ? 'NET.X' : 'HTTP.401')]); s.clock.advance(10 * MIN) } return out }

test('F-2 reproduction: alternating failing / auth_failed over 100 simulated hours yields the two class alerts and then ONE reminder per 24 h (previously two alerts and no reminder at all); keys are unique and monotonic; the persisted count equals the outbox', () => {
  const s = sim(); const calls = alternate(s, 100); const k = keys(s.L)
  assert.equal(k.length, 6, `2 class-first alerts + reminders at +24/48/72/96 h: ${k}`); assert.equal(new Set(k).size, k.length, 'no key is ever reused'); assert.deepEqual(k.map((x) => Number(x.split(':').pop())), [1, 2, 3, 4, 5, 6], 'monotonic sequence')
  const alerted = calls.filter(([, r]) => r.alerted).map(([t]) => t); assert.equal(alerted.length, 6); assert.deepEqual(alerted.slice(2).map((t, i, a) => t - (a[i - 1] ?? alerted[1])), [24 * HOUR, 24 * HOUR, 24 * HOUR, 24 * HOUR], 'reminders are spaced exactly reminderMs from the previous alert')
  const r = rec(s.L); assert.equal(r.alerts, 6, 'the persisted alert count is accurate'); assert.deepEqual([...r.alerted_classes].sort(), ['auth_failed', 'failing']); assert.ok(JSON.stringify(r).length < 700, 'the record stays small'); assert.equal(calls.every(([, c]) => c.alert_error === null), true); s.L.close()
})

test('a RETURN to an already-reported class neither alerts nor restarts the reminder clock; a genuinely NEW class in the same incident alerts immediately', () => {
  const s = sim(); s.fail('NET.X'); s.fail('HTTP.401'); const r2 = s.fail('NET.X'); assert.equal(r2.alerted, true, 'failing: first alert of its class'); const t2 = s.clock.now(); const a2 = rec(s.L).alerted_at; assert.equal(a2, t2)
  for (let i = 0; i < 12; i += 1) { s.clock.advance(5 * MIN); assert.equal(s.fail(i % 2 ? 'NET.X' : 'HTTP.401').alerted, false, 'a class the owner already knows') }
  assert.equal(keys(s.L).length, 2); assert.equal(rec(s.L).alerted_at, a2, 'the reminder clock was NOT refreshed by the alternation'); s.clock.advance(5 * MIN); const c = s.fail('HTTP.409'); assert.equal(c.alerted, true, 'a third, distinct class'); assert.equal(c.alert.payload.code, 'INBOUND_CONFLICT'); assert.equal(keys(s.L).length, 3); assert.ok(rec(s.L).alerted_classes.length <= 3); s.L.close()
})

test('the reminder falls due exactly at reminderMs after the last alert (one tick earlier: nothing), and the next reminder is counted from the one just sent', () => {
  const s = sim(); s.fail('HTTP.401'); const t0 = s.clock.now(); s.clock.advance(D.reminderMs - 1); assert.equal(s.fail('HTTP.401').alerted, false); s.clock.advance(1); const due = s.fail('HTTP.401'); assert.equal(due.alerted, true); assert.equal(due.alert.key, `telegram_inbound:${rec(s.L).incident}:auth_failed:2`)
  s.clock.advance(D.reminderMs - 1); assert.equal(s.fail('HTTP.401').alerted, false); s.clock.advance(1); assert.equal(s.fail('HTTP.401').alerted, true); assert.equal(rec(s.L).alerts, 3); assert.equal(rec(s.L).alerted_at, s.clock.now()); assert.ok(s.clock.now() - t0 >= 2 * D.reminderMs); s.L.close()
})

test('restart in the middle of an incident: the incident identity, alerted classes, reminder clock and sequence all continue from the persisted record (same totals as an uninterrupted run, no duplicate alert, no lost reminder)', () => {
  const file = path.join(tmp('dh38-f2-restart-'), 'ledger.db'); const s = sim({ file }); alternate(s, 30); const before = rec(s.L); assert.equal(before.alerts, 3, '2 class alerts + the 24 h reminder')
  s.reopen(); const after = rec(s.L); assert.deepEqual(after, before, 'the record survived the restart intact'); assert.deepEqual(keys(s.L).length, 3)
  alternate(s, 100, 180); assert.equal(keys(s.L).length, 6, 'the same six alerts an uninterrupted run produces'); assert.equal(new Set(keys(s.L)).size, 6); assert.equal(rec(s.L).incident, before.incident, 'ONE incident across the restart'); assert.equal(rec(s.L).alerts, 6); s.L.close()
})

test('an enqueue that FAILS leaves the alert due and the bookkeeping untouched; the next poll retries the SAME key and exactly one outbox row results — for a class alert and for a reminder', () => {
  const s = sim(); let boom = true; s.raise = (L, k, p) => { if (boom) throw new Error('outbox down'); return raiseAlert(L, k, p) }
  const f = s.fail('HTTP.401'); assert.equal(f.state, 'auth_failed'); assert.equal(f.alerted, false); assert.equal(f.alert, null); assert.equal(f.alert_error, 'INBOUND.ALERT_ENQUEUE_FAILED'); assert.equal(rec(s.L).alerted_at, null, 'no false "alerted"'); assert.equal(rec(s.L).alerts, 0); assert.equal(keys(s.L).length, 0)
  assert.equal(rec(s.L).consecutive_failures, 1, 'the failure itself is still recorded'); boom = false; s.clock.advance(MIN); const retry = s.fail('HTTP.401'); assert.equal(retry.alerted, true); assert.match(retry.alert.key, /:auth_failed:1$/); assert.equal(keys(s.L).length, 1); assert.equal(rec(s.L).alerts, 1)
  s.clock.advance(D.reminderMs); boom = true; assert.equal(s.fail('HTTP.401').alert_error, 'INBOUND.ALERT_ENQUEUE_FAILED'); assert.equal(rec(s.L).alerts, 1, 'a failed reminder does not advance the count or restart the clock'); boom = false; s.clock.advance(MIN); const rem = s.fail('HTTP.401'); assert.equal(rem.alerted, true, 'retried on the very next poll, not a day later'); assert.match(rem.alert.key, /:auth_failed:2$/); assert.equal(keys(s.L).length, 2); s.L.close()
})

test('a key that already exists in the outbox (the enqueue committed but the bookkeeping did not) is reconciled idempotently: bookkeeping advances once, no second row, no double alert', () => {
  const s = sim(); s.fail('HTTP.401'); const first = keys(s.L); assert.equal(first.length, 1)
  // simulate the lost bookkeeping: roll the record back to "nothing alerted" while the outbox row stays
  const r = rec(s.L); s.L.setMeta('tg:inbound_health', JSON.stringify({ ...r, alerted_at: null, alerted_state: null, alerted_classes: [], alerts: 0 })); s.clock.advance(MIN)
  const again = s.fail('HTTP.401'); assert.equal(again.alerted, true, 'bookkeeping reconciled'); assert.equal(keys(s.L).length, 1, 'the existing row is the alert: no duplicate'); assert.equal(rec(s.L).alerts, 1); assert.equal(rec(s.L).alerted_classes.length, 1)
  s.clock.advance(MIN); assert.equal(s.fail('HTTP.401').alerted, false, 'and it is not alerted a third time'); s.L.close()
})

test('recovery and the two-hour quiet period are unchanged: a failure inside it reopens the SAME incident (no alert), a full quiet period + one success closes it with exactly ONE recovery notice, and the next incident alerts immediately with a fresh class set', () => {
  const s = sim(); alternate(s, 3); const inc = rec(s.L).incident; assert.equal(keys(s.L).length, 2)
  assert.equal(s.ok().alerted, false); s.clock.advance(90 * MIN); assert.equal(s.ok().alerted, false, 'inside the quiet period'); assert.equal(s.fail('NET.X').alerted, false, 'a failure inside the quiet period reopens the same incident'); assert.equal(rec(s.L).incident, inc); assert.equal(rec(s.L).reopens, 1)
  assert.equal(s.ok().alerted, false); s.clock.advance(D.recoveryQuietMs - 1); assert.equal(s.ok().alerted, false, 'one tick short of the quiet period'); s.clock.advance(1)
  let boom = true; s.raise = (L, k, p) => { if (boom) throw new Error('outbox down'); return raiseAlert(L, k, p) }
  const lost = s.ok(); assert.equal(lost.alert_error, 'INBOUND.ALERT_ENQUEUE_FAILED'); assert.equal(lost.recovered, false); assert.equal(rec(s.L).incident, inc, 'the incident is NOT closed without its recovery notice'); boom = false; s.clock.advance(MIN)
  const done = s.ok(); assert.equal(done.alerted, true); assert.equal(done.alert.payload.state, 'recovered'); assert.equal(rec(s.L).incident, null); assert.equal(keys(s.L).filter((x) => /:recovered$/.test(x)).length, 1); assert.equal(s.ok().alerted, false, 'never announced twice')
  s.clock.advance(MIN); const n = s.fail('HTTP.401'); assert.equal(n.alerted, true, 'a new incident alerts at once'); assert.notEqual(rec(s.L).incident, inc); assert.deepEqual(rec(s.L).alerted_classes, ['auth_failed']); assert.match(n.alert.key, /:auth_failed:1$/); s.L.close()
})

test('no amplification: a 10-minute cadence of alternating failures for 100 h (600 polls) enqueues at most 6 notices and never more than one per class-first or per 24 h; decision-only mode (no raise) still returns the same alerts for a caller that enqueues itself', () => {
  const s = sim(); const calls = alternate(s, 100); assert.equal(calls.length, 600); assert.ok(keys(s.L).length <= 6); s.L.close()
  const store = new Map(); const stub = { meta: (k) => store.get(k) ?? null, setMeta: (k, v) => store.set(k, String(v)) }; let now = 1_000_000; const out = []
  for (let i = 0; i < 600; i += 1) { const r = noteInboundFailure(stub, { code: i % 2 === 0 ? 'NET.X' : 'HTTP.401' }, now, D); out.push(r.alert?.key ?? null); now += 10 * MIN }
  assert.equal(out.filter(Boolean).length, 6, 'decision-only mode agrees'); assert.equal(new Set(out.filter(Boolean)).size, 6)
})

test('through the REAL bot: alternating network failure / HTTP 401 / HTTP 409 polls over 100 simulated hours produce reminders (not just the class-first alerts), every key unique, the persisted count equal to the outbox, and the poll result reports accurately whether an alert was enqueued', async () => {
  const h = await botHarness(); const L = h.ledger; let mode = 0; const seq = [{ ok: false, kind: 'not_sent', code: 'NET.X' }, { ok: false, kind: 'rejected', code: 'HTTP.401' }, { ok: false, kind: 'rejected', code: 'HTTP.409' }]
  h.tg.transport.getUpdates = async () => seq[mode % 3]; let enqueued = 0; const t0 = h.clock.now()
  while (h.clock.now() - t0 < 100 * HOUR) { const bo = JSON.parse(L.meta('tg:poll_backoff') ?? 'null'); if (bo && bo.next_at > h.clock.now()) h.clock.advance(bo.next_at - h.clock.now() + 1); const r = await h.bot.pollOnce(); if (r.alerted) enqueued += 1; assert.equal(r.alert_error ?? null, null); mode += 1 }
  const k = keys(L); assert.equal(k.length, enqueued, 'every reported alert is an outbox row and vice versa'); assert.equal(new Set(k).size, k.length); assert.equal(rec(L).alerts, k.length)
  assert.ok(k.length >= 6 && k.length <= 9, `3 class-first alerts + ~one reminder per 24 h (got ${k.length})`); assert.ok(rec(L).alerted_classes.length === 3); h.close()
})

// ---- D3.8 H2 — the enqueue + bookkeeping transaction (`L.tx(both)` in inbound-health `commit`) is itself protected. The two failure directions the independent reviewer reproduced (removing the wrapper used to pass every test above):
//   A. the enqueue WRITES the outbox + delivery rows and THEN fails;  B. the enqueue succeeds and the bookkeeping write (meta) THEN fails. Both must roll back completely; the alert stays due; the next successful poll enqueues exactly one.
const counts = (L) => ({ outbox: L.db.prepare('SELECT COUNT(*) n FROM outbox').get().n, deliveries: L.db.prepare('SELECT COUNT(*) n FROM notification_deliveries').get().n, keys: keys(L).length })
/** make the bookkeeping write (the `tg:inbound_health` meta row) throw while `armed.on` — the enqueue before it has already succeeded. `armed.once` = only the FIRST write fails (a transient fault); otherwise every write fails (the store is down) */
const failBookkeeping = (L, armed) => { const orig = L.setMeta.bind(L); L.setMeta = (k, v) => { if (armed.on && k === 'tg:inbound_health') { if (armed.once) armed.on = false; throw new Error('bookkeeping write failed') } return orig(k, v) } }

test('H2-A: the enqueue writes the outbox row AND the delivery rows and then fails — the whole transaction rolls back (no partial outbox/delivery row), the bookkeeping does not advance, the reminder stays due, and the next successful poll enqueues exactly one alert', () => {
  const s = sim(); s.fail('HTTP.401'); const base = counts(s.L); assert.equal(base.keys, 1); const before = rec(s.L)
  let armed = true; s.raise = (L, k, p) => { const id = raiseAlert(L, k, p); if (armed) throw new Error('failed after the outbox and delivery rows were written'); return id }
  s.clock.advance(D.reminderMs); const f = s.fail('HTTP.401')
  assert.equal(f.alerted, false); assert.equal(f.alert, null); assert.equal(f.alert_error, 'INBOUND.ALERT_ENQUEUE_FAILED')
  assert.deepEqual(counts(s.L), base, 'no partial outbox or delivery row survived the failed enqueue'); const r = rec(s.L); assert.equal(r.alerts, before.alerts, 'the alert count did not advance'); assert.equal(r.alerted_at, before.alerted_at, 'the reminder clock did not restart'); assert.equal(r.consecutive_failures, before.consecutive_failures + 1, 'the failure itself is still recorded')
  armed = false; s.clock.advance(MIN); const ok = s.fail('HTTP.401'); assert.equal(ok.alerted, true, 'the reminder was still due'); assert.match(ok.alert.key, /:auth_failed:2$/)
  const after = counts(s.L); assert.equal(after.keys, 2); assert.equal(after.outbox, base.outbox + 1, 'exactly ONE new outbox row'); assert.ok(after.deliveries > base.deliveries, 'its delivery state is present'); assert.equal(rec(s.L).alerts, 2)
  s.clock.advance(MIN); assert.equal(s.fail('HTTP.401').alerted, false, 'and it is not alerted again'); assert.equal(counts(s.L).keys, 2); s.L.close()
})

test('H2-B: the enqueue succeeds but the bookkeeping write fails — the outbox and delivery rows roll back with it, the bookkeeping is unchanged, the next attempt is not suppressed, and retrying is idempotent (one row, one key)', () => {
  const s = sim(); const armed = { on: false }; failBookkeeping(s.L, armed); s.fail('HTTP.401'); const base = counts(s.L); const before = rec(s.L); assert.equal(base.keys, 1)
  s.clock.advance(D.reminderMs); armed.on = true; armed.once = true; const f = s.fail('HTTP.401')
  assert.equal(f.alerted, false); assert.equal(f.alert_error, 'INBOUND.ALERT_ENQUEUE_FAILED')
  assert.deepEqual(counts(s.L), base, 'the committed-looking enqueue was rolled back with the failed bookkeeping'); assert.equal(rec(s.L).alerts, before.alerts); assert.equal(rec(s.L).alerted_at, before.alerted_at)
  armed.once = false; armed.on = true; s.clock.advance(MIN); assert.throws(() => s.fail('HTTP.401'), /bookkeeping write failed/, 'the bookkeeping store is down: the fault surfaces (the bot reports it) rather than being swallowed'); assert.deepEqual(counts(s.L), base, 'even then nothing is left behind')
  armed.on = false; s.clock.advance(MIN); const ok = s.fail('HTTP.401'); assert.equal(ok.alerted, true, 'not suppressed by the earlier attempts'); assert.match(ok.alert.key, /:auth_failed:2$/); assert.equal(counts(s.L).keys, 2); assert.equal(counts(s.L).outbox, base.outbox + 1)
  assert.equal(rec(s.L).alerts, 2); s.clock.advance(MIN); assert.equal(s.fail('HTTP.401').alerted, false, 'idempotent: no second row for the same alert'); assert.equal(counts(s.L).keys, 2); s.L.close()
})

test('H2 through the REAL bot (real raiseAlert and fan-out, disposable ledger, fake Telegram): a polling failure whose alert enqueue or bookkeeping fails after writing leaves no partial row and the alert is enqueued exactly once on the next successful attempt — both directions', async () => {
  const h = await botHarness(); const L = h.ledger; h.tg.transport.getUpdates = async () => ({ ok: false, kind: 'rejected', code: 'HTTP.401' })
  const step = async () => { const bo = JSON.parse(L.meta('tg:poll_backoff') ?? 'null'); if (bo && bo.next_at > h.clock.now()) h.clock.advance(bo.next_at - h.clock.now() + 1); return h.bot.pollOnce() }
  const first = await step(); assert.equal(first.alerted, true); const base = counts(L); assert.equal(base.keys, 1)
  // B: the meta write after a successful real enqueue fails
  const armed = { on: false }; failBookkeeping(L, armed); h.clock.advance(D.reminderMs); armed.on = true; armed.once = true; const b = await step()
  assert.equal(b.alert_error, 'INBOUND.ALERT_ENQUEUE_FAILED'); assert.notEqual(b.alerted, true); assert.deepEqual(counts(L), base, 'B: nothing left behind'); assert.equal(rec(L).alerts, 1)
  // A: the fan-out writes its rows and then the process-level enqueue fails (the delivery INSERT is the last write of raiseAlert)
  const ins = L.db.prepare.bind(L.db); let trip = true; L.db.prepare = (sql) => { const st = ins(sql); if (trip && /INSERT INTO notification_deliveries/.test(sql)) { const run = st.run.bind(st); st.run = (...a) => { const r = run(...a); throw new Error('failed after the delivery row was written') }; } return st }
  h.clock.advance(MIN); const a = await step(); assert.equal(a.alert_error, 'INBOUND.ALERT_ENQUEUE_FAILED'); assert.deepEqual(counts(L), base, 'A: the outbox row and the written delivery row rolled back'); assert.equal(rec(L).alerts, 1)
  trip = false; L.db.prepare = ins; h.clock.advance(MIN); const ok = await step(); assert.equal(ok.alerted, true, 'not suppressed'); const end = counts(L); assert.equal(end.keys, 2); assert.equal(end.outbox, base.outbox + 1, 'exactly one new alert'); assert.equal(rec(L).alerts, 2)
  h.clock.advance(MIN); const again = await step(); assert.notEqual(again.alerted, true); assert.equal(counts(L).keys, 2, 'idempotent'); h.close()
})
