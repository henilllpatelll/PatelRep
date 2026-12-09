// D3.8 REMEDIATION — Workstream B: notification reliability. SIMULATED: fake Telegram with scripted fault injection and outage windows tied to the fixture clock, in-memory ledgers, no network, no token.
//   C-H1  permanently stranded owner alerts: durable transport health, parked state, bounded probes, recovery scheduling and ONE recovery summary
//   C-M1  blocker consolidation by stable actionable identity (task + generation), only into an UNSENT lead
//   C-M2  separate persisted budgets: a routine flood can never suppress an incident or a genuine owner blocker
//   C-L10 restored-ledger transport behaviour; S-I4 fixed safe codes only
// Each test states the ORIGINAL failure it reproduces (where one exists) and then asserts the corrected behaviour.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { copyFileSync } from 'node:fs'
import path from 'node:path'
import { bareNotify, notifyHarness, fanOut, TelegramDelivery, Ledger, createProjection, tmp, api } from './d38-helpers.mjs'
import { readHealth } from '../ops/notify/health.mjs'
import { classify } from '../ops/notify/policy.mjs'
import { looksSensitive } from '../ops/redact.mjs'
import { createBackup, listBackups, verifyBackup } from '../orchestrator/ledger/disaster-recovery.mjs'

const SEC = 1000; const MIN = 60 * SEC; const HOUR = 60 * MIN; const DAY = 24 * HOUR
/** Tick the worker every `step` ms for `ms` ms of fixture time. */
const pump = async (b, ms, { step = 30 * SEC, worker = b.worker } = {}) => { for (let t = 0; t < ms; t += step) { await worker.tick(); b.clock.advance(step) } }
const blocker = (b, task, key = `blk-${task}`, rev = 3) => b.emit('genuine_blocker', { task_id: task, state_revision: rev, reason: 'OWNER_AUTH_EXPIRED', codes: ['AUTH.LOGIN_EXPIRED'] }, { taskId: task, key })
const incident = (b, rel) => b.emit('production_incident', { release_id: rel, code: 'HEALTH_CHECK_FAILED', state: 'open' }, { key: `inc-${rel}` })
const states = (b, sql) => b.rows(sql).map((x) => x.state)
const sends = (b) => b.tg.state.calls.filter((c) => c.op === 'send').length
const probes = (b) => b.tg.state.calls.filter((c) => c.op === 'getme').length
const worker2 = (b, cfg = {}) => new TelegramDelivery({ ledger: b.L, transport: b.tg.transport, chatId: b.tg.ownerChat, cfg: { sendTimeoutMs: 40, ...cfg }, rng: () => 0.5 })

// ================================================================================================ C-H1
test('C-H1 / 40-minute outage (connect failures): the transport is declared DOWN, rows are PARKED (never `failed`), probing is bounded, and on recovery EVERY critical notice is delivered and ONE recovery summary is sent [ORIGINAL: 8 failed attempts (~10 min) made each row `failed` FOREVER]', async () => {
  const b = bareNotify(); const t0 = b.clock.now()
  for (const t of ['t1', 't2', 't3']) blocker(b, t); incident(b, 'rel-1'); b.emit('delivery_status', { milestone: 'merged', pr_number: 7 }, { key: 'm1', taskId: 't1' })
  b.tg.outage(t0, t0 + 40 * MIN, { mode: 'connect_fail' })
  await pump(b, 41 * MIN)
  // during the outage: nothing failed, nothing was delivered, the transport state is durable and explicit
  assert.equal(b.rows("state='failed'").length, 0, 'no row was failed'); assert.ok(b.tg.state.delivered.every((m) => m.at >= t0 + 40 * MIN), 'nothing reached the owner DURING the outage')
  assert.ok(sends(b) <= 8, `bounded sends (${sends(b)}): maxAttempts consecutive failures, then only probes`); assert.ok(probes(b) <= 7, `bounded probes (${probes(b)}): capped back-off 1..15 min, not every tick`)
  assert.ok(b.rows().every((x) => x.state === 'parked' || x.state === 'sent'), 'parked or already recovered'); assert.ok(b.rows().every((x) => x.attempts === 0 || x.state === 'sent'), 'parking consumed no attempt')
  await pump(b, 15 * MIN); // the outage is over: probe -> half_open -> ONE trial send -> healthy -> bounded un-park + summary
  const h = readHealth(b.L); assert.equal(h.state, 'healthy'); assert.equal(h.consecutive_failures, 0); assert.equal(h.summary_due, 0, 'the recovery summary decision was taken')
  const texts = b.tg.sentTexts(); for (const t of ['t1', 't2', 't3']) assert.ok(texts.some((x) => x.includes(`task: ${t}`)), `${t}'s blocker reached the owner`); assert.ok(texts.some((x) => /production incident/.test(x)), 'the incident reached the owner')
  assert.ok(b.rows().every((x) => ['sent', 'suppressed', 'not_applicable'].includes(x.state)), `final states ${states(b, '1=1')}`)
  const summary = texts.filter((x) => /job: notification_recovery/.test(x)); assert.equal(summary.length, 1, 'ONE recovery summary'); assert.match(summary[0], /recovered after an outage/); assert.ok(summary[0].includes('task t1'), 'it names the affected tasks with their age'); assert.match(summary[0], /old —/)
  assert.ok(!looksSensitive(texts.join('\n')))
  b.close()
})

test('C-H1 / multi-day outage: probing stays at the capped cadence, severity-ordered recovery re-sends critical notices individually, STALE routine ones are folded into the summary (still on the dashboard), and nothing is lost', async () => {
  const b = bareNotify(); const t0 = b.clock.now()
  blocker(b, 'old-task'); incident(b, 'rel-old'); b.emit('delivery_status', { milestone: 'merged', pr_number: 1 }, { key: 'old-m', taskId: 'old-task' })
  b.tg.outage(t0, t0 + 3 * DAY, { mode: 'connect_fail' }) // the network is unreachable for three days
  for (let d = 0; d < 6; d += 1) { await pump(b, 12 * HOUR, { step: 5 * MIN }); b.emit('delivery_status', { milestone: 'merged', pr_number: 10 + d }, { key: `m-${d}`, taskId: `x${d}` }); if (d === 3) blocker(b, 'mid-task') }
  assert.equal(b.rows("state='failed'").length, 0)
  const send = sends(b), probe = probes(b); assert.ok(send <= 12, `sends stay bounded across 3 days (${send})`); assert.ok(probe <= 3 * 24 * 4 + 12, `probes are capped at one per 15 min (${probe})`)
  assert.equal(readHealth(b.L).state, 'down'); assert.ok(readHealth(b.L).outage_started_at <= t0 + 2 * HOUR)
  assert.ok(b.rows().slice(0, -1).every((x) => ['parked', 'ambiguous'].includes(x.state)), `during the outage every row is parked or (possibly delivered) ambiguous, never failed or lost: ${states(b, '1=1')}`) // the newest row arrived after the last tick
  await pump(b, 4 * HOUR, { step: MIN }) // recovered long ago: it comes back
  assert.equal(readHealth(b.L).state, 'healthy'); const texts = b.tg.sentTexts()
  assert.ok(texts.some((x) => x.includes('task: old-task')) && texts.some((x) => x.includes('task: mid-task')) && texts.some((x) => /production incident/.test(x)), 'every critical notice was re-sent after the days-long outage')
  const folded = b.rows("state='suppressed' AND last_code='RECOVERY_FOLDED'"); assert.ok(folded.length >= 3, `stale routine notices were folded (${folded.length})`); assert.ok(folded.every((x) => x.suppressed_into !== null && x.surfaced_in === x.suppressed_into), 'each names the summary that carries it')
  const s = texts.filter((x) => /job: notification_recovery/.test(x)); assert.equal(s.length, 1); assert.match(s[0], /routine notices folded into this message \(still on the dashboard\): \d+/); assert.match(s[0], /\d+d \d+h|\d+h \d+m/, 'ages of days / hours are stated')
  b.close()
})

test('C-H1 / repeated 502 on SEND (ambiguous): a row that may already be on the phone is NEVER blindly re-sent forever; after its single re-send it stays `ambiguous` ("possibly delivered earlier"), is LISTED with a stable event id in ONE summary, and still shows as undelivered [ORIGINAL: next_attempt_at = NEVER, silent forever]', async () => {
  const b = bareNotify({ delivery: { maxAttempts: 50 } }); blocker(b, 'amb-task'); incident(b, 'rel-amb')
  b.tg.inject('send', 'http5xx', { times: 4 }) // every first attempt and the single re-send of both rows get a 502
  await pump(b, 12 * MIN)
  const r = b.rows(); assert.ok(r.every((x) => x.state === 'ambiguous' && x.ambiguous_resends === 1), `both rows are final-ambiguous: ${states(b, '1=1')}`); assert.ok(r.every((x) => x.next_attempt_at > b.clock.now() + 365 * DAY), 'never blindly re-sent again')
  const before = sends(b); assert.equal(before, 4, 'one attempt + one explicit re-send per row, nothing more')
  await pump(b, 30 * MIN) // the unconfirmed critical rows are surfaced exactly once (hourly bucket), even though NO outage was ever declared
  const texts = b.tg.sentTexts(); const sum = texts.filter((x) => /job: notification_recovery/.test(x)); assert.equal(sum.length, 1, 'ONE consolidated notice'); assert.match(sum[0], /possibly delivered earlier \(unconfirmed, may be duplicates\): 2/); assert.ok(sum[0].includes(`#ev${r[0].outbox_id}`) && sum[0].includes(`#ev${r[1].outbox_id}`), 'stable event ids are listed')
  assert.match(sum[0], /task amb-task/); assert.equal(sends(b), before + 1, 'only the summary itself was sent; the ambiguous rows were not re-sent'); assert.ok(b.rows("severity IN ('attention','incident')").filter((x) => x.state === 'ambiguous').every((x) => x.surfaced_in !== null))
  await pump(b, 3 * HOUR); assert.equal(sends(b), before + 1, 'and never again'); b.close()
})

test('C-H1 / REGRESSION (integrated driver): a 40-minute outage that answers 502 to EVERY send and probe — ambiguous rows alone must still drive the transport DOWN, schedule getMe probes, and after the outage the owner is told (final-ambiguous rows are never stranded; transport never stays `degraded` forever)', async () => {
  const b = bareNotify(); const t0 = b.clock.now(); blocker(b, 'strand-1'); b.tg.outage(t0, t0 + 40 * MIN) // default mode http5xx on send + getMe + poll
  await pump(b, 41 * MIN, { step: 60 * SEC }); let h = readHealth(b.L)
  assert.equal(h.state, 'down', 'ORIGINAL defect: stayed degraded forever (4 failures < maxAttempts and nothing left to send, so no further evidence ever arrived)'); assert.ok(Number.isFinite(h.next_probe_at) && h.next_probe_at > b.clock.now() - 2 * MIN, 'a probe is scheduled'); assert.ok(probes(b) >= 1 && probes(b) <= 8, `bounded probes (${probes(b)})`); assert.ok(sends(b) <= 4)
  assert.ok(b.rows().every((x) => x.state === 'ambiguous' || x.state === 'parked'), 'nothing failed or lost'); assert.equal(b.tg.state.delivered.length, 0)
  await pump(b, 80 * MIN, { step: 60 * SEC }); h = readHealth(b.L); assert.equal(h.state, 'healthy'); assert.equal(h.summary_due, 0)
  const texts = b.tg.sentTexts(); const sum = texts.filter((x) => /job: notification_recovery/.test(x)); assert.equal(sum.length, 1, 'ONE consolidated recovery notice reached the owner'); assert.ok(sum[0].includes('task strand-1') && /possibly delivered earlier/.test(sum[0]) && sum[0].includes(`#ev${b.rows()[0].outbox_id}`), 'names the blocker, its stable id and the uncertainty')
  assert.equal(b.rows()[0].state, 'ambiguous', 'the original is not blindly re-sent forever'); assert.ok(b.rows()[0].surfaced_in !== null); const n = sends(b); await pump(b, 4 * HOUR); assert.equal(sends(b), n, 'and then it is quiet'); b.close()
})

test('C-H1 / REGRESSION: a recovery summary that was itself lost to an outage is not the end — the rows it listed are surfaced AGAIN by the next summary', async () => {
  const b = bareNotify(); const t0 = b.clock.now(); blocker(b, 'lost-1'); b.tg.inject('send', 'http5xx', { times: 2 }); await pump(b, 12 * MIN) // blocker: attempt + single re-send both 502 -> final ambiguous
  b.tg.inject('send', 'http5xx', { times: 2 }); await pump(b, 30 * MIN) // the first summary and its single re-send are 502 too: the summary is final-ambiguous
  const s1 = b.rows().find((x) => x.outbox_id !== b.rows()[0].outbox_id); assert.ok(s1 && s1.state === 'ambiguous' && s1.ambiguous_resends === 1, 'the first summary itself became possibly-delivered'); void t0
  await pump(b, 3 * HOUR); const sums = b.tg.sentTexts().filter((x) => /job: notification_recovery/.test(x)); assert.equal(sums.length, 1, 'a later summary got through'); assert.match(sums[0], /task lost-1/); b.close()
})

test('C-H1 / timeouts: a hung send becomes `ambiguous` at its deadline (never an unbounded wait); consecutive timeouts slow the transport (back-off) without declaring it down; delivery resumes by itself', async () => {
  const b = bareNotify({ delivery: { sendTimeoutMs: 30 } }); blocker(b, 'to-1'); blocker(b, 'to-2')
  b.tg.inject('send', 'hang', { times: 2 }); const t0 = Date.now(); let r = await b.worker.tick(); assert.ok(Date.now() - t0 < 1500); assert.equal(r.ambiguous, 1); assert.equal(readHealth(b.L).state, 'degraded'); assert.ok(readHealth(b.L).paused_until > b.clock.now(), 'back-off, not a retry storm')
  r = await b.worker.tick(); assert.equal(r.paused, true, 'the pause is honoured'); assert.equal(sends(b), 1)
  await pump(b, 10 * MIN); assert.equal(readHealth(b.L).state, 'healthy'); const t = b.tg.sentTexts().join('\n'); assert.ok(t.includes('task: to-1') && t.includes('task: to-2')); assert.equal(b.rows("state='failed'").length, 0); b.close()
})

test('C-H1 / 429: pauses the transport until retry_after; it is NOT an attempt and NOT a failure, so a long rate-limit storm never declares the transport down and every notice is eventually delivered once', async () => {
  const b = bareNotify({ delivery: { maxAttempts: 3 } }); for (const t of ['r1', 'r2', 'r3']) blocker(b, t)
  b.tg.inject('send', 'rate_limit', { retry_after: 20, times: 12 })
  await pump(b, 10 * MIN, { step: 10 * SEC }); const h = readHealth(b.L); assert.ok(['rate_limited', 'healthy'].includes(h.state) && h.state !== 'down'); assert.equal(h.consecutive_failures, 0, 'a 429 is not a failure')
  assert.ok(b.rows().every((x) => x.attempts <= 1 && x.state !== 'failed' && x.state !== 'parked'), 'no attempt consumed, nothing parked / failed'); await pump(b, 10 * MIN)
  assert.equal(b.tg.state.delivered.length, 3); assert.equal(new Set(b.tg.sentTexts()).size, 3, 'each exactly once'); assert.equal(readHealth(b.L).state, 'healthy'); b.close()
})

test('C-H1 / 401: transport `auth_failed`, rows PARKED (not failed), a cheap getMe probe at a LOW flat frequency (1 h), recovery after the credential is fixed: half-open trial -> healthy -> summary -> everything delivered', async () => {
  const b = bareNotify(); blocker(b, 'a1'); blocker(b, 'a2'); incident(b, 'rel-auth'); b.tg.inject('send', 'unauthorized')
  await b.worker.tick(); let h = readHealth(b.L); assert.equal(h.state, 'auth_failed'); assert.deepEqual([...new Set(states(b, '1=1'))], ['parked']); assert.equal(sends(b), 1, 'the batch stopped at the first 401')
  await pump(b, 50 * MIN); assert.equal(probes(b), 0, 'no probe before the 1 h schedule'); assert.equal(sends(b), 1)
  b.tg.inject('getme', 'unauthorized', { times: 2 }); await pump(b, 4 * HOUR, { step: 5 * MIN }); h = readHealth(b.L); assert.equal(probes(b), 3, '1 probe per hour while the credential is dead (two rejected, then ok)'); assert.equal(sends(b) >= 2, true)
  assert.equal(h.state, 'healthy'); assert.equal(b.rows("state='failed'").length, 0); const t = b.tg.sentTexts().join('\n'); for (const k of ['task: a1', 'task: a2', 'production incident']) assert.ok(t.includes(k), k); assert.match(t, /job: notification_recovery/)
  b.close()
})

test('C-H1 / 403 & 404: `config_rejected`: getMe probe, then ONE real half-open send decides; a trial rejected again does not loop (one send per probe cycle) and the rows stay parked, never failed', async () => {
  const b = bareNotify(); blocker(b, 'c1'); blocker(b, 'c2'); b.tg.inject('send', 'forbidden'); await b.worker.tick()
  assert.equal(readHealth(b.L).state, 'config_rejected'); assert.deepEqual([...new Set(states(b, '1=1'))], ['parked'])
  b.tg.inject('send', 'not_found') // the half-open trial is rejected too
  await pump(b, 80 * MIN, { step: 5 * MIN }); assert.equal(sends(b), 2, 'exactly ONE trial send for the first probe cycle'); assert.equal(readHealth(b.L).state, 'config_rejected'); assert.ok(readHealth(b.L).probe_attempts >= 1); assert.equal(b.rows("state='failed'").length, 0)
  await pump(b, 2 * HOUR, { step: 5 * MIN }); assert.equal(readHealth(b.L).state, 'healthy'); assert.equal(b.tg.state.delivered.length >= 3, true, 'both blockers and the recovery summary'); b.close()
})

test('C-H1 / 400: a permanent content rejection gets ONE minimal fixed-text fallback (event id + kind label + "see the dashboard"); if THAT is rejected too the row is `undeliverable` — persistent, actionable, never retried unchanged [ORIGINAL: failed after one try with no fallback]', async () => {
  const b = bareNotify(); b.emit('genuine_blocker', { task_id: 'bad', state_revision: 1, reason: 'OWNER_AUTH_EXPIRED', codes: ['AUTH.X'], owner_step: 'run the special-step-text-that-telegram-rejects' }, { taskId: 'bad', key: 'bad' })
  b.tg.inject('send', 'bad_request'); await b.worker.tick(); let row = b.rows()[0]; assert.equal(row.state, 'pending'); assert.equal(row.fallback_level, 1); assert.equal(row.last_code, 'HTTP.400'); assert.equal(readHealth(b.L).state, 'healthy', 'one rejected message is not a transport problem')
  await b.worker.tick(); const t = b.tg.state.delivered.at(-1).text; assert.match(t, /^PatelRep engineering — owner decision required/); assert.match(t, /See the dashboard/); assert.ok(t.includes(`#ev${row.outbox_id}`)); assert.ok(!t.includes('special-step-text') && !t.includes('task: bad'), 'only fixed text + event id'); assert.equal(b.rows()[0].state, 'sent')
  // fallback rejected as well
  b.emit('production_incident', { release_id: 'r-bad', code: 'X', state: 'open' }, { key: 'bad2' }); b.tg.inject('send', 'bad_request', { times: 2 }); await b.worker.tick(); await b.worker.tick(); row = b.rows()[1]
  assert.equal(row.state, 'undeliverable'); assert.equal(row.last_code, 'HTTP.400'); assert.equal(sends(b), 4, 'one full attempt + ONE fallback per row, never the same request twice'); const n = sends(b); await pump(b, 3 * HOUR); const own = (b.tg.sentTexts().filter((x) => !/job: notification_recovery/.test(x))).length; assert.equal(own, 1, 'the rows themselves are never re-sent: only the blocker fallback was ever delivered; the rejected incident was never accepted'); assert.ok(sends(b) - n <= 1, 'NF-1: the ONLY extra send is the single summary that tells the owner the incident was NOT delivered'); assert.equal(b.rows()[1].state, 'undeliverable')
  const view = createProjection({ ledger: b.L, clock: b.clock.now }).notifications(); const item = view.undelivered.items.find((x) => x.outbox_id === row.outbox_id); assert.equal(item.certainty, 'not_delivered'); assert.match(item.disposition, /NOT delivered/); assert.equal(item.severity, 'incident'); b.close()
})

test('C-H1 / repeated rejection of the minimal notice means the CHAT / configuration is wrong, not the messages: the transport goes `config_rejected` instead of burning every row', async () => {
  const b = bareNotify({ delivery: { rejectedPauseAfter: 2 } }); for (const t of ['q1', 'q2', 'q3', 'q4']) blocker(b, t)
  b.tg.inject('send', 'bad_request', { times: 20 }); for (let i = 0; i < 6; i += 1) { await b.worker.tick(); b.clock.advance(MIN) }
  assert.equal(readHealth(b.L).state, 'config_rejected'); assert.ok(b.rows().filter((x) => x.state === 'undeliverable').length <= 2, 'at most the rejected rows were given up on'); assert.ok(b.rows().some((x) => x.state === 'parked'), 'the rest are parked, not burned'); b.close()
})

test('C-H1 / restart at each boundary: parked rows and the probe schedule are DURABLE; a half-open trial that may have been in flight resets to down; a `sending` row becomes ambiguous (never "sent"); a rate-limit pause is honoured by the new process', async () => {
  const b = bareNotify(); blocker(b, 'p1'); blocker(b, 'p2'); b.tg.inject('send', 'connect_fail', { times: 40 })
  for (let i = 0; i < 12; i += 1) { await b.worker.tick(); b.clock.advance(5 * MIN) } // down + parked
  let h = readHealth(b.L); assert.equal(h.state, 'down'); assert.deepEqual([...new Set(states(b, '1=1'))], ['parked']); const probeAt = h.next_probe_at
  // (a) restart while parked: nothing changes, the schedule is the persisted one
  let w = worker2(b); assert.deepEqual(w.recoverOnStart(), { claimed_requeued: 0, sending_marked_ambiguous: 0 }); h = readHealth(b.L); assert.equal(h.state, 'down'); assert.equal(h.next_probe_at, probeAt); assert.deepEqual([...new Set(states(b, '1=1'))], ['parked'])
  // (b) restart during a half-open trial: the trial send may have gone out -> the transport is `down` again and is RE-PROBED (bounded), the in-flight row is ambiguous
  b.L.db.prepare("UPDATE transport_health SET state='half_open', next_probe_at=NULL").run(); b.L.db.prepare("UPDATE notification_deliveries SET state='sending', send_started_at=?, claim_expires_at=? WHERE delivery_id=1").run(b.clock.now(), b.clock.now() + 60_000)
  w = worker2(b); assert.deepEqual(w.recoverOnStart(), { claimed_requeued: 0, sending_marked_ambiguous: 1 }); h = readHealth(b.L); assert.equal(h.state, 'down'); assert.ok(h.next_probe_at <= b.clock.now()); assert.equal(b.rows()[0].state, 'ambiguous'); assert.equal(b.rows()[0].last_code, 'RESTART_DURING_SEND')
  b.tg.clearFaults(); const p0 = probes(b); await w.tick(); assert.equal(probes(b), p0 + 1, 'ONE probe'); assert.equal(readHealth(b.L).state, 'healthy', 'probe ok -> half-open trial -> confirmed -> healthy'); assert.ok(b.rows().every((x) => x.state !== 'failed'))
  await pump(b, 20 * MIN, { worker: w }); assert.ok(b.tg.sentTexts().join('\n').includes('task: p2'), 'the parked blocker was delivered after the restart')
  // (c) a persisted rate-limit pause survives the restart
  const c = bareNotify(); blocker(c, 'rl'); c.tg.inject('send', 'rate_limit', { retry_after: 120 }); await c.worker.tick(); const until = readHealth(c.L).paused_until; assert.ok(until >= c.clock.now() + 119 * SEC)
  const w3 = worker2(c); w3.recoverOnStart(); c.clock.advance(60 * SEC); const r = await w3.tick(); assert.equal(r.paused, true); assert.equal(sends(c), 1, 'the new process did not send into the pause'); c.clock.advance(61 * SEC); await w3.tick(); assert.equal(c.tg.state.delivered.length, 1)
  b.close(); c.close()
})

test('C-L10 / a RESTORED ledger: in-flight claims and sends from the backup are never silently declared delivered; sending -> ambiguous, claimed -> pending, a half-open transport -> down; parked rows stay parked', async () => {
  const dir = tmp('dh38-remn-'); const file = path.join(dir, 'live.sqlite'); const clockOf = bareNotify().clock
  const L = Ledger.open(file, { clock: clockOf.now }); const b = bareNotify({ clock: clockOf }); b.close() // helper only supplies the fake clock + fake Telegram below
  const mk = (ledger) => ({ L: ledger, tg: b.tg })
  const { enqueueOutbox } = await import('../orchestrator/ledger/intents.mjs')
  const ev = (i, kind = 'genuine_blocker') => { enqueueOutbox(L, { taskId: `r${i}`, kind, dedupeKey: `r${i}`, payload: { task_id: `r${i}`, state_revision: 1, reason: 'X', codes: [] } }); const row = L.db.prepare('SELECT * FROM outbox WHERE dedupe_key=?').get(`r${i}`); fanOut(L, { ...row, payload: JSON.parse(row.payload_json) }) }
  for (let i = 1; i <= 4; i += 1) ev(i)
  L.db.prepare("UPDATE notification_deliveries SET state='claimed', attempts=1, claim_expires_at=? WHERE delivery_id=1").run(clockOf.now() + 60_000)
  L.db.prepare("UPDATE notification_deliveries SET state='sending', attempts=1, send_started_at=?, claim_expires_at=? WHERE delivery_id=2").run(clockOf.now(), clockOf.now() + 60_000)
  L.db.prepare("UPDATE notification_deliveries SET state='parked', parked_at=? WHERE delivery_id=3").run(clockOf.now())
  L.db.prepare("INSERT INTO transport_health(transport,state,since,updated_at) VALUES ('telegram','half_open',?,?)").run(clockOf.now(), clockOf.now())
  const bk = createBackup(L, dir, { freeMb: () => 1e9, minFreeMb: 0 }); assert.ok(bk.ok, JSON.stringify(bk)); const m = listBackups(dir).manifests[0]; assert.ok(verifyBackup(dir, m).ok); const restored = path.join(dir, 'restored.sqlite'); copyFileSync(path.join(dir, m.file), restored)
  const R = Ledger.open(restored, { clock: clockOf.now }); const { createFakeTelegram } = await import('./d38-helpers.mjs'); const tg = createFakeTelegram({ clock: clockOf.now })
  const w = new TelegramDelivery({ ledger: R, transport: tg.transport, chatId: tg.ownerChat, cfg: { sendTimeoutMs: 40 }, rng: () => 0.5 }); void mk
  assert.deepEqual(w.recoverOnStart(), { claimed_requeued: 1, sending_marked_ambiguous: 1 }); const st = (id) => R.db.prepare('SELECT state, last_code FROM notification_deliveries WHERE delivery_id=?').get(id)
  assert.equal(st(1).state, 'pending'); assert.equal(st(2).state, 'ambiguous'); assert.equal(st(3).state, 'parked'); assert.equal(R.db.prepare("SELECT COUNT(*) c FROM notification_deliveries WHERE state='sent'").get().c, 0, 'nothing was silently declared delivered')
  assert.equal(readHealth(R).state, 'down', 'a half-open trial in a restored image is not trusted'); assert.equal(tg.state.calls.filter((c) => c.op === 'send').length, 0)
  await w.tick(); await w.tick(); assert.equal(R.db.prepare("SELECT state FROM notification_deliveries WHERE delivery_id=2").get().state, 'ambiguous', 'the ambiguous send is only re-sent after its hold, with the duplicate notice'); R.close(); L.close()
})

test('S-I4 / delivery rows, results and summaries carry fixed safe CODES only: a transport that returns free text or throws an exception with a secret in it never leaks it', async () => {
  const b = bareNotify(); blocker(b, 's1'); const leaky = 'Error: connect ECONNREFUSED https://api.telegram.org/bot123456789:AAFAKE/sendMessage sk-ant-api03-ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789'
  const w = new TelegramDelivery({ ledger: b.L, transport: { sendMessage: async () => ({ ok: false, kind: 'not_sent', code: leaky }), getMe: async () => ({ ok: false, kind: 'not_sent', code: leaky }) }, chatId: 1001, cfg: { sendTimeoutMs: 40 }, rng: () => 0.5 })
  await w.tick(); assert.equal(b.rows()[0].last_code, 'UNKNOWN'); const boom = new TelegramDelivery({ ledger: b.L, transport: { sendMessage: async () => { throw new Error(leaky) } }, chatId: 1001, cfg: { sendTimeoutMs: 40 }, rng: () => 0.5 })
  b.clock.advance(10 * MIN); await boom.tick(); b.clock.advance(10 * MIN); await boom.tick(); b.clock.advance(10 * MIN); await boom.tick()
  const dump = JSON.stringify([b.rows(), readHealth(b.L), w.status()]); assert.ok(!dump.includes('sk-ant') && !dump.includes('api.telegram.org') && !dump.includes('ECONNREFUSED'), 'no transport text survives'); assert.ok(b.rows().every((x) => x.last_code === null || /^[A-Za-z0-9_.:-]{1,60}$/.test(x.last_code)))
  const broken = new TelegramDelivery({ ledger: { ...b.L, db: null, now: () => 0, tx() { throw new Error(leaky) }, meta() { return null } }, transport: b.tg.transport, chatId: 1001 }); const r = await broken.tick(); assert.equal(JSON.stringify(r).includes('sk-ant'), false); assert.equal(r.error, 'DELIVERY.TICK_FAILED'); b.close()
})

// ================================================================================================ C-M1
test('C-M1 / the engine blocker payload carries a stable identity (task_id + state_revision) and two blocked tasks produce two individually delivered, individually actionable messages', async () => {
  const h = await notifyHarness(); const a = api(h, 'blk-a'); const c = api(h, 'blk-c')
  for (const t of [a, c]) h.engine.applyWait(t, { kind: 'blocked', reason: 'OWNER_AUTH_EXPIRED', codes: ['AUTH.LOGIN_EXPIRED'] })
  await h.engine.tick(); await h.engine.tick() // the engine's outbox pump fans out locally
  const ob = h.ledger.db.prepare("SELECT task_id, payload_json FROM outbox WHERE kind='genuine_blocker' ORDER BY outbox_id").all().map((r) => ({ task_id: r.task_id, p: JSON.parse(r.payload_json) })); assert.equal(ob.length, 2)
  for (const x of ob) { assert.equal(x.p.task_id, x.task_id); assert.ok(Number.isInteger(x.p.state_revision) && x.p.state_revision > 0, 'state_revision is the blocker generation') }
  const del = h.ledger.db.prepare("SELECT d.state, d.group_key FROM notification_deliveries d JOIN outbox o ON o.outbox_id=d.outbox_id WHERE o.kind='genuine_blocker' ORDER BY d.delivery_id").all(); assert.deepEqual(del.map((x) => x.state), ['pending', 'pending'], 'neither is hidden behind the other'); assert.notEqual(del[0].group_key, del[1].group_key); assert.ok(del[0].group_key.includes(a) && del[1].group_key.includes(c))
  for (let i = 0; i < 3; i += 1) { await h.worker.tick(); h.clock.advance(MIN) } const t = h.tg.sentTexts().join('\n'); assert.ok(t.includes(`task: ${a}`) && t.includes(`task: ${c}`)); h.close()
})

test('C-M1 / same bug class: `exhausted` carries task + generation + epoch, `maintenance` the opening count; the billing group is unchanged; consolidation never reaches a SENT lead (except billing)', async () => {
  const ex = (task, gen, epoch) => classify({ kind: 'technical_suspension', task_id: task, dedupe_key: `suspension:${task}:g${gen}:${epoch}`, payload: { task_id: task, epoch, disposition: 'terminal', diagnostics: { cause: 'TEST_FAILED' } } }).group_key
  assert.notEqual(ex('t1', 0, 3), ex('t2', 0, 3), 'another task'); assert.notEqual(ex('t1', 0, 3), ex('t1', 1, 3), 'after an owner resume the next exhaustion is a NEW event'); assert.notEqual(ex('t1', 0, 3), ex('t1', 0, 4)); assert.equal(ex('t1', 0, 3), ex('t1', 0, 3))
  const mt = (opens) => classify({ kind: 'maintenance_alert', payload: { job: 'ledger_backup', opens } }).group_key; assert.notEqual(mt(1), mt(2), 'a second opening is a new alert')
  assert.equal(classify({ kind: 'genuine_blocker', payload: { reason: 'BILLING_REVERIFICATION_REQUIRED', scope: 'all AI work' } }).group_key, 'billing-reverification')
  const b = bareNotify(); const bill = (at) => b.emit('genuine_blocker', { scope: 'all AI work (tasks WAIT)', reason: 'BILLING_REVERIFICATION_REQUIRED', codes: ['AUTH.EXTRA_USAGE_UNVERIFIED'], fact_verified_at: at, owner_step: 'Re-verify: `dh3 attest-extra-usage-off`' }, { key: `bill-${at}` })
  bill(1); await b.worker.tick(); assert.equal(b.rows()[0].state, 'sent'); b.clock.advance(5 * MIN); bill(2); assert.equal(b.rows().at(-1).state, 'suppressed', 'billing: ONE item, still absorbed by a SENT lead inside its window'); assert.equal(b.rows().filter((x) => x.group_key === 'billing-reverification').length, 2)
  blocker(b, 'u1'); await b.worker.tick(); blocker(b, 'u1', 'again', 3); assert.equal(b.rows().at(-1).state, 'pending', 'a non-billing event after its lead was sent is a NEW message'); b.close()
})

test('C-M1 / a consolidated lead says how many events it represents, including a lead that is PARKED while the transport is down', async () => {
  const b = bareNotify(); for (let i = 0; i < 3; i += 1) b.emit('genuine_blocker', { task_id: 'same', state_revision: 5, reason: 'OWNER_AUTH_EXPIRED', codes: ['AUTH.LOGIN_EXPIRED'] }, { taskId: 'same', key: `d${i}` })
  b.tg.inject('send', 'unauthorized'); await b.worker.tick(); assert.equal(b.rows()[0].state, 'parked'); b.emit('genuine_blocker', { task_id: 'same', state_revision: 5, reason: 'OWNER_AUTH_EXPIRED', codes: ['AUTH.LOGIN_EXPIRED'] }, { taskId: 'same', key: 'd3' })
  assert.equal(b.rows().at(-1).suppressed_into, 1, 'a parked lead is still UNSENT: consolidation is allowed'); assert.equal(b.rows()[0].group_count, 4); await pump(b, 3 * HOUR, { step: 5 * MIN }); assert.match(b.tg.sentTexts().find((t) => t.includes('task: same')), /\+3 similar events consolidated/); b.close()
})

// ================================================================================================ C-M2
test('C-M2 / the EXACT scenario: a flood of routine `merged` events followed by production incidents and genuine owner blockers — every incident and blocker is delivered, none is suppressed; routine overflow is suppressed with an accurate live count [ORIGINAL: one shared budget suppressed the incidents and blockers]', async () => {
  const b = bareNotify(); for (let i = 0; i < 30; i += 1) b.emit('delivery_status', { milestone: 'merged', pr_number: i }, { key: `mrg-${i}`, taskId: `m${i}` })
  assert.equal(b.rows("state='pending'").length, 12, 'the routine budget'); assert.equal(b.rows("state='suppressed'").length, 18)
  for (let i = 0; i < 5; i += 1) { incident(b, `rel-${i}`); blocker(b, `own-${i}`) }
  const crit = b.rows("severity IN ('attention','incident') AND state<>'suppressed'"); assert.equal(crit.length, 10, 'all 10 critical events are queued'); assert.equal(b.rows("severity IN ('incident')").every((x) => x.state === 'pending'), true); assert.equal(b.rows("severity='attention'").filter((x) => x.state === 'suppressed').length, 0)
  const alert = b.L.db.prepare("SELECT * FROM outbox WHERE kind='maintenance_alert'").all(); assert.equal(alert.length, 1); fanOut(b.L, { ...alert[0], payload: JSON.parse(alert[0].payload_json) }) // the engine pump
  await pump(b, 20 * MIN, { step: 20 * SEC }); const t = b.tg.sentTexts().join('\n')
  for (let i = 0; i < 5; i += 1) assert.ok(t.includes(`task: own-${i}`) && t.includes(`release_id: rel-${i}`), `critical #${i} delivered`)
  assert.equal(b.rows("severity IN ('attention','incident') AND state IN ('suppressed','failed','parked','undeliverable')").length, 0); const storm = b.tg.sentTexts().find((x) => /job: notification_storm_breaker/.test(x)); assert.ok(storm, 'ONE storm summary was delivered'); assert.match(storm, /suppressed \(kept on the dashboard, not pushed\): 18 \(.*milestone 18/)
  assert.match(storm, /PACED, not dropped: 0/); b.close()
})

test('C-M2 / a CRITICAL flood is never suppressed or discarded: over budget it stays `pending` but PACED across the window, one storm summary reports accurate live counts, and every notice is delivered', async () => {
  const fcfg = { attentionLimit: 3, incidentLimit: 2, stormWindowMs: 10 * MIN }; const b = bareNotify({ fanout: fcfg }); for (let i = 0; i < 8; i += 1) blocker(b, `f${i}`); for (let i = 0; i < 5; i += 1) incident(b, `ri${i}`)
  assert.equal(b.rows("severity IN ('attention','incident') AND state='suppressed'").length, 0, 'NEVER suppressed'); const paced = b.rows("last_code='STORM_PACED'"); assert.equal(paced.length, 5 + 3, '5 blockers + 3 incidents over their budgets'); assert.ok(paced.every((x) => x.state === 'pending' && x.next_attempt_at > x.created_at), 'paced, still pending'); assert.ok(paced.at(-1).next_attempt_at > paced[0].next_attempt_at, 'spread over the window')
  const alert = b.L.db.prepare("SELECT * FROM outbox WHERE kind='maintenance_alert'").all(); assert.equal(alert.length, 1, 'ONE summary per bucket'); fanOut(b.L, { ...alert[0], payload: JSON.parse(alert[0].payload_json) }, fcfg)
  const sumRow = b.rows().find((x) => x.outbox_id === alert[0].outbox_id); assert.equal(sumRow.state, 'pending'); assert.equal(sumRow.next_attempt_at, sumRow.created_at, 'the summary itself is exempt from the budgets: never paced, never suppressed')
  await pump(b, 30 * MIN, { step: 10 * SEC }); const t = b.tg.sentTexts(); for (let i = 0; i < 8; i += 1) assert.ok(t.some((x) => x.includes(`task: f${i}`)), `blocker ${i} delivered`); for (let i = 0; i < 5; i += 1) assert.ok(t.some((x) => x.includes(`release_id: ri${i}`)), `incident ${i} delivered`)
  const s = t.find((x) => /job: notification_storm_breaker/.test(x)); assert.match(s, /PACED, not dropped: 8 \(attention 5, incident 3\); still waiting to be sent: attention 5, incident 3/, 'accurate LIVE counts at the moment of sending (the paced notices are still waiting then)'); assert.equal(b.rows("last_code='STORM_PACED'").length, 0, 'every paced notice was delivered (the code is cleared on delivery)'); assert.match(s, /suppressed \(kept on the dashboard, not pushed\): 0/); b.close()
})

test('C-M2 / budgets are derived from the table, so they SURVIVE a restart: a fresh fan-out call and a fresh worker see the same exhausted routine budget, and critical capacity is untouched', async () => {
  const b = bareNotify(); for (let i = 0; i < 12; i += 1) b.emit('delivery_status', { milestone: 'merged', pr_number: i }, { key: `p${i}`, taskId: `n${i}` })
  const w = worker2(b); w.recoverOnStart() // "restart": no in-memory state exists anywhere
  b.emit('delivery_status', { milestone: 'merged', pr_number: 99 }, { key: 'p99', taskId: 'n99' }); assert.equal(b.rows().at(-1).state, 'suppressed', 'routine budget still exhausted after the restart')
  incident(b, 'rel-after-restart'); assert.equal(b.rows().at(-1).state, 'pending', 'critical budget is separate'); b.clock.advance(11 * MIN); b.emit('delivery_status', { milestone: 'merged', pr_number: 100 }, { key: 'p100', taskId: 'n100' }); assert.equal(b.rows().at(-1).state, 'pending', 'the window rolled: budget regenerates'); b.close()
})

test('C-M2 / critical notices deferred by a rate limit or an outage are re-surfaced after recovery (not forgotten) and still outrank routine ones', async () => {
  const b = bareNotify({ fanout: { attentionLimit: 2 } }); for (let i = 0; i < 4; i += 1) b.emit('delivery_status', { milestone: 'merged', pr_number: i }, { key: `rm${i}`, taskId: `rm${i}` }); for (let i = 0; i < 4; i += 1) blocker(b, `rc${i}`)
  b.tg.inject('send', 'rate_limit', { retry_after: 60 }); await pump(b, 40 * MIN, { step: 15 * SEC }); const t = b.tg.sentTexts(); for (let i = 0; i < 4; i += 1) assert.ok(t.some((x) => x.includes(`task: rc${i}`)), `rc${i}`)
  const firstRoutine = t.findIndex((x) => /merged/.test(x)); const lastCritical = Math.max(...[0, 1, 2, 3].map((i) => t.findIndex((x) => x.includes(`task: rc${i}`)))); assert.ok(firstRoutine === -1 || t.findIndex((x) => x.includes('task: rc0')) < firstRoutine, 'critical first'); void lastCritical; b.close()
})

// ================================================================================================ projection
test('delivery uncertainty never hides an owner blocker: projection.blockers() stays ledger-derived while delivery(), notifications() and health() list every parked / possibly-delivered / undeliverable notice with age, severity and disposition', async () => {
  const h = await notifyHarness(); const a = api(h, 'proj-a'); h.engine.applyWait(a, { kind: 'blocked', reason: 'OWNER_AUTH_EXPIRED', codes: ['AUTH.LOGIN_EXPIRED'] }); await h.engine.tick(); await h.engine.tick()
  h.tg.inject('send', 'connect_fail', { times: 30 }); for (let i = 0; i < 14; i += 1) { await h.worker.tick(); h.clock.advance(5 * MIN) } assert.equal(readHealth(h.ledger).state, 'down')
  const P = createProjection({ ledger: h.ro, policy: h.policy, clock: h.clock.now }); assert.equal(P.blockers().genuine_owner_blockers.some((x) => x.task_id === a), true, 'the blocker is in current state regardless of delivery')
  const n = P.notifications(); const it = n.undelivered.items.find((x) => x.task_id === a); assert.ok(it, 'the blocker notice is listed as undelivered'); assert.equal(it.state, 'parked'); assert.equal(it.certainty, 'not_delivered'); assert.equal(it.severity, 'attention'); assert.ok(it.age_ms > 0); assert.match(it.disposition, /waiting for Telegram/); assert.ok(n.undelivered.oldest_critical_age_ms > 0)
  assert.equal(n.transport.state, 'down'); assert.ok(n.transport.next_probe_at > h.clock.now()); assert.ok(n.events.find((e) => e.task_id === a).telegram.undelivered === true)
  assert.equal(P.health().notification_delivery.transport.state, 'down'); assert.ok(P.health().notification_delivery.undelivered.critical >= 1); assert.ok(P.delivery().notifications.undelivered.critical >= 1)
  // possibly delivered (ambiguous) is shown as such, never as delivered
  h.tg.clearFaults(); h.ledger.db.prepare("UPDATE notification_deliveries SET state='ambiguous', ambiguous_resends=1, next_attempt_at=? WHERE state='parked'").run(8_640_000_000_000_000); const n2 = P.notifications(); assert.ok(n2.undelivered.items.some((x) => x.task_id === a && x.certainty === 'possibly_delivered' && /possibly delivered/.test(x.disposition))); assert.equal(n2.undelivered.possibly_delivered >= 1, true)
  h.close()
})
