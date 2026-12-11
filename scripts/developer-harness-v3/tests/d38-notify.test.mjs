// D3.8 Workstream 2 — durable notification delivery: fan-out, classification, consolidation, storm breaker, the Telegram delivery state machine (crash windows, 429, timeouts, ambiguity), the HTTPS
// transport mapping, and the guarantees that the engine is never blocked and the dashboard never consumes the outbox. SIMULATED: fake Telegram, fixture clocks, no network, no token.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { bareNotify, notifyHarness, enqueueOutbox, fanOut, TelegramDelivery, createFakeTelegram, api, st, run } from './d38-helpers.mjs'
import { MILESTONES, classify, BILLING_GROUP } from '../ops/notify/policy.mjs'
import { formatNotification } from '../ops/notify/format.mjs'
import { createHttpsTransport, createLiveRequest, normalize, sanitizeUpdates, refuseNetwork } from '../ops/telegram/transport.mjs'
import { FAKE_TOKEN } from '../ops/sim/fake-telegram.mjs'
import { readHealth } from '../ops/notify/health.mjs'
import { looksSensitive } from '../ops/redact.mjs'

const V3 = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..'); const src = (rel) => readFileSync(path.join(V3, rel), 'utf8')
const secret = 'sk-ant-api03-ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789'
const MIN = 60_000

test('classification covers EVERY milestone a controller can emit and every doc-48 milestone; unknown events are dashboard-only (visible, never pushed); routine events are dashboard-only', () => {
  const files = ['orchestrator/delivery/controller.mjs', 'orchestrator/delivery/eligibility.mjs', 'orchestrator/release/release-controller.mjs', 'orchestrator/release/release-recovery.mjs', 'orchestrator/release/merge-controller.mjs', 'orchestrator/delivery/watchdog.mjs']
  const emitted = new Set()
  for (const f of files) { const s = src(f); for (const m of s.matchAll(/status\(\s*[A-Za-z_.()]+\s*,\s*'([a-z_]+)'/g)) emitted.add(m[1]); for (const m of s.matchAll(/milestone:\s*'([a-z_]+)'/g)) emitted.add(m[1]) }
  assert.ok(emitted.size >= 18, `scanner found the milestones (${[...emitted].join(',')})`)
  for (const m of emitted) assert.ok(Object.hasOwn(MILESTONES, m), `milestone ${m} is classified explicitly`)
  const doc = readFileSync(path.join(V3, '../../docs/developer-harness-v3/48-d37-d38-handoff.md'), 'utf8'); const documented = new Set([...doc.matchAll(/`([a-z_]{4,40})`/g)].map((x) => x[1]))
  for (const m of ['merge_eligible', 'merge_eligibility_withdrawn', 'merge_eligibility_restored', 'merged', 'release_decision', 'release_planned', 'release_requested', 'released', 'production_verified_healthy', 'recovery_decision', 'rollback_requested', 'recovered', 'forward_fix_created', 'release_plan_stalled', 'release_plan_amended', 'release_plan_unresolvable', 'effect_unresolved']) { assert.ok(documented.has(m), `doc 48 documents ${m}`); assert.ok(Object.hasOwn(MILESTONES, m)) }
  // D3.9 (intentional expectation change, doc 65 §5): release_evidence_missing (R-47) is pushed like release_plan_stalled — an owner-blocking stall while production stays owned
  const pushed = ['merged', 'released', 'production_verified_healthy', 'recovered', 'rollback_requested', 'forward_fix_created', 'effect_unresolved', 'release_plan_stalled', 'release_plan_unresolvable', 'release_evidence_missing', 'release_merge_order_unknown', 'production_effect_unresolved', 'release_dispatch_repeatedly_absent',
    /* D3.9-R A7 (intentional expectation change, doc 69 §4.3): the trust controls' adverse states are pushed to the owner */ 'containment_engaged', 'restore_seal_refused', 'exclusion_lost']
  for (const [m, [aud]] of Object.entries(MILESTONES)) assert.equal(aud === 'owner', pushed.includes(m), `${m}: routine = dashboard-only, milestones / attention = owner`)
  assert.equal(classify({ kind: 'delivery_status', payload: { milestone: 'brand_new' } }).audience, 'dashboard_only'); assert.equal(classify({ kind: 'brand_new_kind', payload: {} }).audience, 'dashboard_only'); assert.equal(classify({ kind: 'brand_new_kind', payload: {} }, { level: 'all' }).audience, 'dashboard_only', 'unknown is never pushed, even at level all')
  assert.equal(classify({ kind: 'completion', payload: {} }).audience, 'owner'); assert.equal(classify({ kind: 'genuine_blocker', payload: { reason: 'X' } }).audience, 'owner'); assert.equal(classify({ kind: 'production_incident', payload: {} }).severity, 'incident')
  assert.equal(classify({ kind: 'technical_suspension', payload: { disposition: 'cooling_down' } }).audience, 'dashboard_only', 'a suspension that resumes by itself is routine'); assert.equal(classify({ kind: 'technical_suspension', payload: { disposition: 'terminal' } }).audience, 'owner', 'exhausted recovery reaches the owner')
  assert.equal(classify({ kind: 'handoff_ready', payload: {} }).audience, 'dashboard_only')
  // the outbox CHECK admits exactly the kinds the policy knows
  const kinds = [...src('orchestrator/ledger/schema-v6.mjs').match(/kind IN \(([^)]*)\)/)[1].matchAll(/'([a-z_]+)'/g)].map((x) => x[1]); const b = bareNotify()
  for (const k of kinds) { b.emit(k, k === 'delivery_status' ? { milestone: 'merged' } : {}, { key: `kind-${k}` }) }
  assert.equal(b.rows().length, kinds.length); b.close()
})

test('fan-out is LOCAL, durable and idempotent: one delivery row per outbox event, no transport call, a re-delivered outbox row creates no second delivery; the engine acknowledges the outbox from it', async () => {
  const h = await notifyHarness({ p9: true }); const a = api(h, 'fan')
  await run(h, () => st(h, a) === 'completed'); await h.engine.tick(); await h.engine.tick()
  assert.equal(h.tg.state.calls.length, 0, 'the engine and controllers never touched Telegram')
  const ob = h.ledger.db.prepare('SELECT COUNT(*) c FROM outbox').get().c; const dl = h.ledger.db.prepare("SELECT COUNT(*) c FROM notification_deliveries WHERE transport='telegram'").get().c
  assert.ok(ob >= 8); assert.equal(dl, ob, 'exactly one delivery per outbox event'); assert.equal(h.ledger.db.prepare("SELECT COUNT(*) c FROM outbox WHERE status<>'sent'").get().c, 0, 'every outbox event was acknowledged from the local fan-out')
  const by = Object.fromEntries(h.ledger.db.prepare("SELECT o.kind||':'||COALESCE(json_extract(o.payload_json,'$.milestone'),'') k, d.audience a, d.state s FROM outbox o JOIN notification_deliveries d ON d.outbox_id=o.outbox_id").all().map((r) => [r.k, `${r.a}/${r.s}`]))
  assert.equal(by['delivery_status:merged'], 'owner/pending'); assert.equal(by['delivery_status:released'], 'owner/pending'); assert.equal(by['completion:'], 'owner/pending'); assert.equal(by['delivery_status:merge_eligible'], 'dashboard_only/not_applicable'); assert.equal(by['delivery_status:release_decision'], 'dashboard_only/not_applicable')
  // a claimed-but-unacked outbox row re-delivered after a crash: the UNIQUE (outbox_id, transport) row makes the second fan-out a no-op
  const row = h.ledger.db.prepare("SELECT * FROM outbox WHERE kind='completion'").get(); let again = null; let refusal = null; try { again = fanOut(h.ledger, { ...row, payload: JSON.parse(row.payload_json) }) } catch (e) { refusal = e }
  // D3.9-R2 closeout (M15, doc 72): the re-delivery is answered IDEMPOTENTLY by fanOut itself (a result, not an exception); the UNIQUE constraint below is the independent backstop and is asserted on its own
  assert.equal(refusal, null, 'the re-delivered outbox row is answered by the fan-out idempotence check, NOT by the database constraint throwing'); assert.equal(again?.duplicate, true)
  assert.throws(() => h.ledger.db.prepare('INSERT INTO notification_deliveries(outbox_id,transport,audience,severity,group_count,state,next_attempt_at,created_at,updated_at) SELECT outbox_id,transport,audience,severity,group_count,state,next_attempt_at,created_at,updated_at FROM notification_deliveries WHERE outbox_id=?').run(row.outbox_id), /UNIQUE constraint failed: notification_deliveries\.outbox_id, notification_deliveries\.transport/, 'the database itself refuses a second delivery row for one outbox event')
  assert.equal(h.ledger.db.prepare("SELECT COUNT(*) c FROM notification_deliveries WHERE outbox_id=?").get(row.outbox_id).c, 1)
  // the worker then delivers the owner-level ones, each once, in severity order; the dashboard-only ones are never sent
  for (let i = 0; i < 5; i += 1) { await h.worker.tick(); h.clock.advance(1000) }
  const texts = h.tg.sentTexts(); assert.ok(texts.length >= 4); assert.ok(texts.every((t) => /SIMULATED/.test(t) && /#ev\d+/.test(t))); assert.ok(!texts.some((t) => /merge eligible/.test(t)), 'routine events are not pushed')
  assert.equal(new Set(texts.map((t) => t.match(/#ev(\d+)/)[1])).size, texts.length, 'no event twice in a clean run')
  h.close()
})

test('the engine is never blocked by Telegram: a hanging, failing or rate-limited transport does not slow or stop a tick; the worker alone absorbs it', async () => {
  const h = await notifyHarness({ delivery: { sendTimeoutMs: 60 } }); const a = api(h, 'free')
  h.tg.inject('send', 'hang'); h.tg.inject('send', 'hang'); h.tg.inject('send', 'hang')
  for (let i = 0; i < 6; i += 1) { await h.engine.tick(); h.clock.advance(1000) }
  await run(h, () => st(h, a) === 'completed', 4000) // the whole pipeline completes with no Telegram involvement at all
  h.tg.state.injections.length = 0; h.tg.inject('send', 'hang')
  const t0 = Date.now(); const [w, e] = await Promise.all([h.worker.tick(), h.engine.tick()]); const el = Date.now() - t0
  assert.ok(el < 1500, `worker deadline bounds the stall (${el} ms)`); assert.ok(w.ambiguous >= 1, 'the hung send became AMBIGUOUS after its deadline, not an infinite wait'); assert.ok(e && typeof e.progressed === 'boolean')
  h.close()
})

test('delivery happy path and redaction: plain text, whitelisted fields only, credential-shaped values never leave, an unlisted payload field is never shown', async () => {
  const b = bareNotify()
  b.emit('completion', { outcome: 'released_and_verified_healthy', release_id: 'rel-1', version: 'v1.2.3', secret_detail: secret, access_token: 'abc' }, { taskId: 'task-x' })
  b.emit('genuine_blocker', { reason: 'OWNER_AUTH_EXPIRED', codes: ['AUTH.LOGIN_EXPIRED'], owner_step: `Run dh3 login. token ${secret} https://claude.ai/oauth/authorize?code_challenge=abcdefghijklmnop&state=zz`, task_id: 'task-y' }, { taskId: 'task-y' })
  const r = await b.worker.tick(); assert.equal(r.sent, 2)
  const all = b.tg.sentTexts().join('\n---\n'); assert.ok(!all.includes(secret) && !all.includes('secret_detail') && !all.includes('access_token') && !/code_challenge=/.test(all)); assert.equal(looksSensitive(all), false)
  assert.match(all, /owner decision required/); assert.match(all, /what to do:/); assert.match(all, /released_and_verified_healthy/); assert.match(all, /task: task-x/); assert.ok(b.tg.state.delivered.every((m) => m.chat_id === b.tg.ownerChat))
  assert.deepEqual(b.rows().map((x) => [x.state, x.attempts]), [['sent', 1], ['sent', 1]]); assert.ok(b.rows().every((x) => /^\d+$/.test(x.remote_ref)))
  assert.ok(formatNotification({ row: { outbox_id: 1, kind: 'completion', task_id: null, payload: { outcome: 'x'.repeat(10_000) } }, cls: { label: 'l', severity: 'info' } }).length <= 3500)
  b.close()
})

test('429: definitely NOT sent — honours retry_after, pauses the whole transport, does not consume the attempt budget, and resumes without loss or duplicate', async () => {
  const b = bareNotify({ delivery: { maxAttempts: 3 } }); b.emit('completion', { outcome: 'a' }); b.emit('completion', { outcome: 'b' })
  for (let i = 0; i < 30; i += 1) b.tg.inject('send', 'rate_limit', { retry_after: 30 })
  let r = await b.worker.tick(); assert.equal(r.sent, 0); assert.equal(r.retried, 1); assert.equal(b.tg.state.calls.filter((c) => c.op === 'send').length, 1, 'after the first 429 the second row was NOT even tried (transport paused)')
  assert.ok(readHealth(b.L).paused_until >= b.clock.now() + 30_000, 'the pause is durable in transport_health (D3.8 remediation: it used to be the meta flag tg:paused_until)'); assert.equal(readHealth(b.L).consecutive_failures, 0, 'a 429 is not a failure')
  for (let i = 0; i < 4; i += 1) { b.clock.advance(10_000); r = await b.worker.tick(); assert.equal(r.sent, 0) }
  b.clock.advance(60_000); r = await b.worker.tick(); assert.equal(r.retried, 1, 'second 429')
  for (let i = 0; i < 4; i += 1) { b.clock.advance(40_000); await b.worker.tick() }
  assert.ok(b.rows().every((x) => x.state !== 'failed'), 'many 429s never exhaust the budget (429 means not processed)'); assert.ok(b.rows().every((x) => x.attempts <= 1), 'a 429 is not counted as an attempt'); assert.equal(b.tg.state.delivered.length, 0)
  b.tg.state.injections.length = 0; b.clock.advance(60_000); await b.worker.tick(); await b.worker.tick()
  assert.equal(b.tg.state.delivered.length, 2); assert.equal(new Set(b.tg.sentTexts()).size, 2, 'each delivered exactly once'); b.close()
})

test('connect failures (never sent): capped jittered back-off, then a bounded number of attempts, then the TRANSPORT is declared down and the row is PARKED (never `failed`; no attempts consumed; D3.8 remediation C-H1) — no unbounded retry', async () => {
  const b = bareNotify({ delivery: { maxAttempts: 4, backoffBaseMs: 1000, backoffCapMs: 5000 } }); b.emit('completion', { outcome: 'a' }); const delays = []
  for (let i = 0; i < 12; i += 1) { b.tg.inject('send', 'connect_fail'); const before = b.clock.now(); await b.worker.tick(); const row = b.rows()[0]; if (row.state === 'pending') delays.push(row.next_attempt_at - before); b.clock.advance(6_000) }
  const row = b.rows()[0]; assert.equal(row.state, 'parked', 'ORIGINAL defect: this row was `failed` forever after 4 attempts'); assert.equal(row.last_code, 'NET.ECONNREFUSED'); assert.equal(row.attempts, 0, 'parking consumes no attempt'); assert.equal(readHealth(b.L).state, 'down'); assert.ok(delays.every((d) => d <= 5000 * 1.2 + 1), `capped ${delays}`); assert.ok(delays[1] > delays[0], 'grows')
  assert.equal(b.tg.state.calls.filter((c) => c.op === 'send').length, 4, 'exactly maxAttempts send calls; after that only the bounded getMe probe may touch the transport'); b.close()
})

test('ambiguity: a send that timed out AFTER the remote accepted it is `ambiguous`, held, re-sent at most ONCE with an explicit duplicate notice, never claimed exactly-once, never a loop', async () => {
  const b = bareNotify({ delivery: { ambiguousHoldMs: 2 * MIN } }); b.emit('completion', { outcome: 'once' }, { taskId: 't1' })
  b.tg.inject('send', 'timeout_after_accept')
  let r = await b.worker.tick(); assert.equal(r.ambiguous, 1); let row = b.rows()[0]; assert.equal(row.state, 'ambiguous'); assert.equal(b.tg.state.delivered.length, 1, 'the remote DID deliver it')
  await b.worker.tick(); assert.equal(b.tg.state.calls.filter((c) => c.op === 'send').length, 1, 'held: nothing re-sent immediately')
  b.clock.advance(3 * MIN); r = await b.worker.tick(); assert.equal(r.sent, 1); row = b.rows()[0]; assert.equal(row.state, 'sent'); assert.equal(row.ambiguous_resends, 1)
  assert.equal(b.tg.state.delivered.length, 2, 'honest: BOTH copies exist at the remote; exactly-once is impossible and not claimed'); assert.match(b.tg.state.delivered[1].text, /re-sent: the first copy may also have arrived/); assert.ok(!/re-sent/.test(b.tg.state.delivered[0].text))
  assert.equal(b.tg.state.delivered[0].text.match(/#ev\d+/)[0], b.tg.state.delivered[1].text.match(/#ev\d+/)[0], 'same event tag lets the owner see it is the same event')
  // ambiguous twice -> stays ambiguous for good: no third send, no loop
  b.emit('completion', { outcome: 'twice' }, { key: 'twice' }); b.tg.inject('send', 'timeout_before'); b.tg.inject('send', 'http5xx')
  await b.worker.tick(); b.clock.advance(3 * MIN); await b.worker.tick(); b.clock.advance(3 * MIN)
  const sends = b.tg.state.calls.filter((c) => c.op === 'send').length; for (let i = 0; i < 5; i += 1) { await b.worker.tick(); b.clock.advance(60 * MIN) }
  assert.equal(b.tg.state.calls.filter((c) => c.op === 'send').length, sends, 'no further sends'); assert.equal(b.rows()[1].state, 'ambiguous'); assert.equal(b.rows()[1].ambiguous_resends, 1); b.close()
})

test('crash windows: BEFORE the send the row is simply retried; DURING the send it becomes ambiguous (never assumed unsent); AFTER acceptance but before the local ack it is the same ambiguous case', async () => {
  const b = bareNotify({ delivery: { ambiguousHoldMs: MIN } }); b.emit('completion', { outcome: 'pre' }, { key: 'pre' }); b.emit('completion', { outcome: 'mid' }, { key: 'mid' }); b.emit('completion', { outcome: 'post' }, { key: 'post' })
  // (1) crash before the send: claimed, process dies, no call made
  b.L.db.prepare("UPDATE notification_deliveries SET state='claimed', attempts=1, claimed_at=?, claim_expires_at=? WHERE delivery_id=1").run(b.clock.now(), b.clock.now() + 60_000)
  // (2) crash during the send: `sending` persisted, no outcome ever recorded
  b.L.db.prepare("UPDATE notification_deliveries SET state='sending', attempts=1, send_started_at=?, claim_expires_at=? WHERE delivery_id=2").run(b.clock.now(), b.clock.now() + 60_000)
  // (3) remote accepted, the process died before the ack: indistinguishable from (2) locally
  b.L.db.prepare("UPDATE notification_deliveries SET state='sending', attempts=1, send_started_at=?, claim_expires_at=? WHERE delivery_id=3").run(b.clock.now(), b.clock.now() + 60_000)
  b.tg.state.delivered.push({ message_id: 1, chat_id: b.tg.ownerChat, text: 'post (delivered before the crash)', at: b.clock.now() })
  const restarted = new TelegramDelivery({ ledger: b.L, transport: b.tg.transport, chatId: b.tg.ownerChat, cfg: { ambiguousHoldMs: MIN, sendTimeoutMs: 40 }, rng: () => 0.5 })
  const rec = restarted.recoverOnStart(); assert.deepEqual(rec, { claimed_requeued: 1, sending_marked_ambiguous: 2 }); assert.deepEqual(b.rows().map((x) => x.state), ['pending', 'ambiguous', 'ambiguous'])
  let r = await restarted.tick(); assert.equal(r.sent, 1, 'only the never-sent row went out'); assert.equal(b.tg.state.calls.filter((c) => c.op === 'send').length, 1); assert.match(b.tg.sentTexts().at(-1), /pre/.test('pre') ? /#ev1/ : /./)
  b.clock.advance(2 * MIN); r = await restarted.tick(); assert.equal(r.resent, 2); assert.equal(r.sent, 2, 'each ambiguous row is re-sent ONCE after the hold, with the duplicate notice'); assert.ok(b.tg.sentTexts().slice(-2).every((t) => /re-sent/.test(t)))
  assert.ok(b.rows().every((x) => x.state === 'sent')); b.clock.advance(10 * MIN); r = await restarted.tick(); assert.equal(r.sent, 0); b.close()
})

test('stalled sends are reaped: a claim or send that outlives its deadline in a LIVE process is released (claimed -> pending, sending -> ambiguous), never left holding the pipeline', async () => {
  const b = bareNotify(); b.emit('completion', { outcome: 'a' }, { key: 'a' }); b.emit('completion', { outcome: 'b' }, { key: 'b' })
  b.L.db.prepare("UPDATE notification_deliveries SET state='claimed', attempts=1, claim_expires_at=? WHERE delivery_id=1").run(b.clock.now() + 1000); b.L.db.prepare("UPDATE notification_deliveries SET state='sending', attempts=1, send_started_at=?, claim_expires_at=? WHERE delivery_id=2").run(b.clock.now(), b.clock.now() + 1000)
  assert.deepEqual(b.worker.reapExpired(), { claimed: 0, sending: 0 }, 'not yet expired'); b.clock.advance(5000); assert.deepEqual(b.worker.reapExpired(), { claimed: 1, sending: 1 }); assert.deepEqual(b.rows().map((x) => x.state), ['pending', 'ambiguous']); b.close()
})

test('auth and configuration rejection: 401 -> transport auth_failed and 403 -> config_rejected: the rows are PARKED (never `failed`: the message was fine, the configuration is not), a low-frequency getMe probe replaces sending (D3.8 remediation C-H1)', async () => {
  const b = bareNotify(); b.emit('completion', { outcome: 'a' }, { key: 'a' }); b.emit('completion', { outcome: 'b' }, { key: 'b' }); b.tg.inject('send', 'unauthorized')
  let r = await b.worker.tick(); assert.equal(r.failed, 0, 'ORIGINAL defect: the row was `failed` forever'); assert.deepEqual(b.rows().map((x) => x.state), ['parked', 'parked']); assert.equal(b.worker.status().auth_failed, true); assert.ok(b.worker.status().next_probe_at >= b.clock.now() + 3600_000, 'probe at a low flat frequency (1 h)')
  b.clock.advance(MIN); r = await b.worker.tick(); assert.equal(r.paused, true); assert.equal(b.tg.state.calls.filter((c) => c.op === 'send').length, 1, 'paused: no more sends'); assert.equal(b.tg.state.calls.filter((c) => c.op === 'getme').length, 0, 'and no probe before its time')
  const b2 = bareNotify(); for (const k of ['a', 'b', 'c', 'd']) b2.emit('completion', { outcome: k }, { key: k }); for (let i = 0; i < 4; i += 1) b2.tg.inject('send', 'forbidden')
  r = await b2.worker.tick(); assert.equal(r.failed, 0); assert.equal(b2.worker.status().transport, 'config_rejected'); assert.ok(b2.worker.status().paused_until > b2.clock.now()); assert.equal(b2.rows().every((x) => x.state === 'parked'), true); assert.equal(b2.tg.state.calls.filter((c) => c.op === 'send').length, 1, 'a configuration rejection stops the batch at once'); b.close(); b2.close()
})

test('spam prevention (D3.8 remediation C-M1): a blocker is identified by TASK + blocker GENERATION — distinct tasks are never one message; the same actionable blocker repeated while its lead is still UNSENT is ONE counted message; a repeat after the lead was sent is a NEW message; the controller-wide billing package is ONE item', async () => {
  const b = bareNotify(); const blk = (task, rev, key) => b.emit('genuine_blocker', { task_id: task, state_revision: rev, reason: 'OWNER_AUTH_EXPIRED', codes: ['AUTH.LOGIN_EXPIRED'] }, { taskId: task, key })
  for (let i = 0; i < 4; i += 1) blk(`t${i}`, 3, `blk-${i}`)
  assert.deepEqual(b.rows().map((x) => x.state), ['pending', 'pending', 'pending', 'pending'], 'ORIGINAL defect: t1..t3 were suppressed behind the message of t0 (the key omitted the task)'); assert.equal(new Set(b.rows().map((x) => x.group_key)).size, 4)
  blk('t0', 3, 'blk-dup'); assert.equal(b.rows().at(-1).state, 'suppressed', 'the SAME task + generation while the lead is unsent: consolidated'); assert.equal(b.rows()[0].group_count, 2); assert.equal(b.rows().at(-1).suppressed_into, 1)
  await b.worker.tick(); assert.equal(b.tg.state.delivered.length, 4, 'every blocked task is individually discoverable'); const texts = b.tg.sentTexts()
  for (let i = 0; i < 4; i += 1) assert.ok(texts.some((t) => t.includes(`task: t${i}`)), `task t${i} has its own message`); assert.match(texts.find((t) => t.includes('task: t0')), /[+]1 similar event consolidated/, 'the message says how many it represents')
  b.clock.advance(10 * MIN); blk('t0', 3, 'blk-again'); assert.equal(b.rows().at(-1).state, 'pending', 'ORIGINAL defect: absorbed into the already-SENT lead and never told; now a new message')
  blk('t0', 4, 'blk-gen4'); assert.equal(b.rows().at(-1).state, 'pending', 'a new blocker GENERATION of the same task is never suppressed by an older one that used the same reason code')
  // the billing package: payload has no task id; the group never splits per task; the exact owner step survives
  const bill = (at) => b.emit('genuine_blocker', { scope: 'all AI work (tasks WAIT; none is blocked; nothing needs a per-task action)', reason: 'BILLING_REVERIFICATION_REQUIRED', codes: ['AUTH.EXTRA_USAGE_UNVERIFIED'], fact_verified_at: at, waiting_tasks: 7, owner_step: 'Re-verify that extra usage is OFF: `dh3 attest-extra-usage-off`, then `dh3 probe-subscription`.' }, { key: `billing-reverification:${at}` })
  bill(1); bill(2); bill(3); const billing = b.rows().filter((x) => x.group_key === BILLING_GROUP); assert.equal(billing.length, 3); assert.deepEqual(billing.map((x) => x.state), ['pending', 'suppressed', 'suppressed'])
  await b.worker.tick(); await b.worker.tick(); const t = b.tg.sentTexts().at(-1); assert.match(t, /attest-extra-usage-off/); assert.match(t, /all AI work|BILLING/i); assert.ok(!/task: /.test(t), 'a controller-wide package names no single task'); b.close()
})

test('storm breaker: a runaway source cannot flood the owner — at most stormLimit owner messages per window, the rest suppressed (still on the dashboard), ONE summary alert raised and delivered', async () => {
  const b = bareNotify({ fanout: { stormLimit: 5 } })
  for (let i = 0; i < 40; i += 1) b.emit('completion', { outcome: `o${i}` }, { key: `c${i}`, taskId: `t${i}` })
  assert.equal(b.rows("state='pending'").length, 5); assert.equal(b.rows("state='suppressed'").length, 35)
  const alerts = b.L.db.prepare("SELECT * FROM outbox WHERE kind='maintenance_alert'").all(); assert.equal(alerts.length, 1, 'ONE summary')
  const row = alerts[0]; fanOut(b.L, { ...row, payload: JSON.parse(row.payload_json) }, { stormLimit: 5 }); assert.equal(b.L.db.prepare("SELECT state FROM notification_deliveries WHERE outbox_id=?").get(row.outbox_id).state, 'pending', 'the summary is exempt from the breaker')
  for (let i = 0; i < 4; i += 1) { await b.worker.tick(); b.clock.advance(1000) }
  assert.equal(b.tg.state.delivered.length, 6); assert.match(b.tg.sentTexts().join('\n'), /maintenance needs attention/); b.close()
})

test('rate limiting: no more than ratePerMinute sends per minute even with a deep backlog; the backlog drains over time', async () => {
  const b = bareNotify({ delivery: { ratePerMinute: 3, batch: 10 }, fanout: { stormLimit: 1000 } }); for (let i = 0; i < 8; i += 1) b.emit('completion', { outcome: `o${i}` }, { key: `c${i}`, taskId: `t${i}` })
  await b.worker.tick(); assert.equal(b.tg.state.delivered.length, 3); b.clock.advance(61_000); await b.worker.tick(); await b.worker.tick(); assert.equal(b.tg.state.delivered.length, 6); b.clock.advance(61_000); await b.worker.tick(); b.clock.advance(61_000); await b.worker.tick(); assert.equal(b.tg.state.delivered.length, 8); b.close()
})

test('notify level preference: minimal / all / invalid; the classification of the event never changes, only whether it is pushed', () => {
  const b = bareNotify(); b.L.setMeta('ops:notify_level', 'minimal'); b.emit('delivery_status', { milestone: 'merged' }, { key: 'm1' }); b.emit('delivery_status', { milestone: 'rollback_requested' }, { key: 'm2' })
  assert.deepEqual(b.rows().map((x) => x.state), ['not_applicable', 'pending']); b.L.setMeta('ops:notify_level', 'all'); b.emit('delivery_status', { milestone: 'merge_eligible' }, { key: 'm3' }); assert.equal(b.rows().at(-1).state, 'pending')
  b.L.setMeta('ops:notify_level', 'bogus'); b.emit('delivery_status', { milestone: 'merge_eligible' }, { key: 'm4' }); assert.equal(b.rows().at(-1).state, 'not_applicable', 'an invalid value falls back to the default'); b.close()
})

test('the dashboard side NEVER consumes the outbox: no read path references the claim / ack / requeue functions, and reading leaves outbox and deliveries untouched', async () => {
  const files = []; const walk = (d) => { for (const e of readdirSync(path.join(V3, d), { withFileTypes: true })) { if (e.isDirectory()) walk(path.join(d, e.name)); else if (e.name.endsWith('.mjs')) files.push(path.join(d, e.name)) } }
  walk('ops/projection'); try { walk('ops/dashboard') } catch { /* built later in D3.8 */ }
  for (const f of files) assert.ok(!/claimOutbox|ackOutbox|requeueClaimedOutbox|UPDATE outbox|INSERT INTO outbox|INSERT INTO notification_deliveries|UPDATE notification_deliveries/.test(src(f)), `${f} only reads`)
  const b = bareNotify(); b.emit('completion', { outcome: 'x' }); const snap = JSON.stringify([b.L.db.prepare('SELECT * FROM outbox').all(), b.rows()])
  const { createProjection } = await import('../ops/projection/index.mjs'); const p = createProjection({ ledger: b.L, clock: b.clock.now }); p.notifications(); p.overview(); p.health()
  assert.equal(JSON.stringify([b.L.db.prepare('SELECT * FROM outbox').all(), b.rows()]), snap); b.close()
})

test('HTTPS transport mapping: ok / 429 / rejected / connect failure / reset after write / 5xx / garbage are normalized into the five kinds; the bot token never appears in any result; the network is OFF by default', async () => {
  const mk = (res) => createHttpsTransport({ token: FAKE_TOKEN, request: async () => res })
  const send = (res) => mk(res).sendMessage({ chat_id: 1, text: 'x' })
  assert.deepEqual(await send({ status: 200, body: JSON.stringify({ ok: true, result: { message_id: 42 } }) }), { ok: true, message_id: 42 })
  assert.deepEqual(await send({ status: 429, body: JSON.stringify({ ok: false, parameters: { retry_after: 17 } }) }), { ok: false, kind: 'rate_limited', code: 'HTTP.429', retry_after: 17 })
  assert.equal((await send({ status: 429, body: 'nonsense' })).retry_after, 5); assert.equal((await send({ status: 429, body: JSON.stringify({ parameters: { retry_after: 99999 } }) })).retry_after, 3600)
  for (const s of [400, 401, 403, 404, 409]) assert.equal((await send({ status: s, body: '{}' })).kind, 'rejected')
  assert.equal((await send({ error: { phase: 'connect', code: 'ECONNREFUSED' } })).kind, 'not_sent'); assert.equal((await send({ error: { phase: 'response', code: 'ECONNRESET' } })).kind, 'unknown_outcome'); assert.equal((await send({ error: { phase: 'request', code: 'TIMEOUT' } })).kind, 'unknown_outcome')
  assert.equal((await send({ status: 502, body: '<html>' })).kind, 'unknown_outcome'); assert.equal((await send({ status: 200, body: 'not json' })).kind, 'unknown_outcome'); assert.equal((await send({ status: 200, body: JSON.stringify({ ok: true, result: {} }) })).code, 'API.NO_MESSAGE_ID')
  assert.equal((await mk({ status: 502, body: '' }).getUpdates({ offset: 0 })).kind, 'not_sent', 'a failed POLL changes nothing: safe to repeat')
  const boom = createHttpsTransport({ token: FAKE_TOKEN, request: async () => { throw new Error(`failed https://api.telegram.org/bot${FAKE_TOKEN}/sendMessage`) } }); const r = await boom.sendMessage({ chat_id: 1, text: 'x' }); assert.equal(r.kind, 'unknown_outcome'); assert.ok(!JSON.stringify(r).includes(FAKE_TOKEN), 'a thrown error message (which carries the URL) is discarded')
  const seen = []; const spy = createHttpsTransport({ token: FAKE_TOKEN, request: async (q) => { seen.push(q); return { status: 200, body: JSON.stringify({ ok: true, result: [] }) } } }); await spy.getUpdates({ offset: 7, timeoutS: 25 }); assert.equal(seen[0].url, `https://api.telegram.org/bot${FAKE_TOKEN}/getUpdates`); assert.deepEqual(JSON.parse(seen[0].body).allowed_updates, ['message', 'callback_query']); assert.equal(seen[0].timeoutMs, 35_000)
  assert.equal((await createHttpsTransport({ token: FAKE_TOKEN }).sendMessage({ chat_id: 1, text: 'x' })).code, 'NET.NETWORK_DISABLED', 'default: the network is off'); assert.equal(await refuseNetwork().then((x) => x.error.phase), 'connect')
  assert.throws(() => createHttpsTransport({ token: 'not-a-token' }), /TOKEN_MALFORMED/); await assert.rejects(() => createLiveRequest({}), /LIVE_NOT_AUTHORIZED/); await assert.rejects(() => createLiveRequest({ authorization: 'yes' }), /LIVE_NOT_AUTHORIZED/)
  assert.ok(!/^\s*import .*node:https/m.test(src('ops/telegram/transport.mjs')), 'no network module is loaded at import time'); assert.deepEqual(sanitizeUpdates([{ update_id: 1 }, { update_id: 'x' }, null, 5, [], { update_id: -1 }]), { updates: [{ update_id: 1 }], dropped: 5 }); assert.deepEqual(sanitizeUpdates('no'), { updates: [], dropped: 1 })
  void normalize
})

test('fake Telegram keeps real semantics: updates stay queued until a later offset confirms them (a crash before the offset save re-delivers); replays carry the same update id', async () => {
  const tg = createFakeTelegram(); const id = tg.message({ text: '/status' }); let r = await tg.transport.getUpdates({ offset: 0 }); assert.equal(r.updates.length, 1)
  r = await tg.transport.getUpdates({ offset: 0 }); assert.equal(r.updates.length, 1, 'not confirmed: delivered again'); r = await tg.transport.getUpdates({ offset: id + 1 }); assert.equal(r.updates.length, 0, 'confirmed by the offset')
  tg.replay(id); r = await tg.transport.getUpdates({ offset: id + 1 }); assert.equal(r.updates[0].update_id, id, 'a replay carries the SAME update id even after the offset confirmed it')
})
