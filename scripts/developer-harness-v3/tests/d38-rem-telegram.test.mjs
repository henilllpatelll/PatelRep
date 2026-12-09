// D3.8 remediation, Workstream C (SIMULATED: fake Telegram, temp ledgers, fixture clock, generated TEST keys; no network, no token).
//   C-M3  per-update error containment + durable dispositions + reconciliation of uncertain owner decisions
//   S-M4  unauthorized / malformed input becomes FIXED-CARDINALITY counters (no per-update rows, no per-sender keys), proven with sustained synthetic traffic
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, statSync, existsSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { botHarness, api, st, TelegramBot } from './d38-helpers.mjs'
import { digestOf } from '../lib/canonical.mjs'
import { encodeEnvelope } from '../ops/owner/document.mjs'
import { rejectedInputSummary, slotForCode, REJECT_CODES, flushRejected, RejectedTally } from '../ops/telegram/counters.mjs'

const V3 = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const secret = 'sk-ant-api03-ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789'
const q = (h, sql, ...a) => h.ledger.db.prepare(sql).all(...a)
const one = (h, sql, ...a) => h.ledger.db.prepare(sql).get(...a)
const rowOf = (h, id) => one(h, 'SELECT status, reject_code, command FROM inbound_updates WHERE transport=\'telegram\' AND update_id=?', id)
const offsetOf = (h) => one(h, "SELECT next_offset n FROM transport_offsets WHERE transport='telegram'")?.n ?? 0
const ownerEvents = (h) => one(h, "SELECT COUNT(*) c FROM task_events WHERE json_extract(event_json,'$.owner_action_id') IS NOT NULL").c
const updateOf = (h, id) => structuredClone(h.tg.state.updates.find((u) => u.update_id === id))
/** What a crash leaves behind: the update recorded as `accepted` (digest of exactly what Telegram delivered), the offset NOT advanced. */
const insertAccepted = (h, id, status = 'accepted') => h.ledger.db.prepare("INSERT INTO inbound_updates(transport,update_id,received_at,chat_id,from_id,status,digest,processed_at) VALUES ('telegram',?,?,1001,1001,?,?,?)").run(id, h.clock.now(), status, digestOf(updateOf(h, id)), status === 'accepted' ? null : h.clock.now())
/** A blocked task, a challenge issued over Telegram and its signed envelope (wire form). */
const prepDecision = (h, tag, action = 'unblock') => { const a = api(h, tag); h.block(a); const ch = h.ask(a, action, 'telegram'); const signed = h.sign(ch); assert.ok(signed.ok); return { a, ch, signed, wire: encodeEnvelope(signed.envelope) } }
const challengeStatus = (h, id) => one(h, 'SELECT status, evidence_id FROM owner_challenges WHERE challenge_id=?', id)
/** The shared projection is frozen: build a bot over a COPY whose named views can be switched to throw (an injected throwing projection method). */
const breakable = (h, extra = {}) => { const broken = new Set(); const P = { ...h.remote }; for (const [k, v] of Object.entries(h.remote)) if (typeof v === 'function') P[k] = (...a) => { if (broken.has(k)) throw new Error(`boom ${k} ${secret} /etc/passwd`); return v(...a) }
  const mk = () => new TelegramBot({ ledger: h.ledger, projection: P, transport: h.tg.transport, ownerUserId: h.tg.ownerId, ownerChatId: h.tg.ownerChat, decisions: h.od, policy: h.policy, cfg: { pollTimeoutMs: 80, replyTimeoutMs: 80, ...extra } }); return { bot: mk(), broken, mk } }
const NOT_OWNER = (n = 0) => ({ from: { id: 700000 + n, is_bot: false, first_name: 'X' }, chat: { id: 700000 + n, type: 'private' } })

// ---------------------------------------------------------------------------------------------------------------- C-M3
test('C-M3 (was: a throwing view aborted pollOnce, left the update `accepted` and never ran the commands behind it): the failing update is closed rejected HANDLER_ERROR with a FIXED code, the owner gets a fixed reply, later commands in the SAME batch and the next poll succeed, and the exception text never leaves', async () => {
  const h = await botHarness(); const { bot, broken } = breakable(h); broken.add('overview') // an injected throwing projection method (the /status view)
  const failing = h.tg.message({ text: '/status' }); const help = h.tg.message({ text: '/help' }); const health = h.tg.message({ text: '/health' })
  const r = await bot.pollOnce(); assert.equal(r.error, null); assert.equal(r.rejected, 1); assert.equal(r.processed, 2)
  assert.deepEqual({ ...rowOf(h, failing) }, { status: 'rejected', reject_code: 'HANDLER_ERROR', command: 'status' }); assert.equal(rowOf(h, help).status, 'processed', 'the command behind the failing one WAS processed in the same batch'); assert.equal(rowOf(h, health).status, 'processed')
  const out = h.tg.sentTexts(); assert.equal(out.length, 3); assert.equal(out[0], 'internal error, see dashboard'); assert.match(out[1], /PatelRep engineering \(read-only\)/); assert.match(out[2], /controller: /)
  assert.equal(offsetOf(h), health + 1, 'the offset moved past the whole batch: nothing is stuck `accepted`'); assert.equal(one(h, "SELECT COUNT(*) c FROM inbound_updates WHERE status='accepted'").c, 0)
  const everything = JSON.stringify([q(h, 'SELECT * FROM inbound_updates'), q(h, 'SELECT * FROM ops_audit'), out]); assert.ok(!/boom|passwd|sk-ant/.test(everything), 'the exception text is never recorded, audited or sent')
  assert.ok(one(h, "SELECT 1 x FROM ops_audit WHERE action='handler_error' AND code='HANDLER_ERROR'"))
  // next poll: still failing /status does not stop /help; and once the view works again the same command succeeds
  const again = h.tg.message({ text: '/status' }); const help2 = h.tg.message({ text: '/help' }); await bot.pollOnce(); assert.equal(rowOf(h, again).reject_code, 'HANDLER_ERROR'); assert.equal(rowOf(h, help2).status, 'processed')
  broken.delete('overview'); h.tg.message({ text: '/status' }); const before = h.tg.sentTexts().length; await bot.pollOnce(); assert.match(h.tg.sentTexts()[before], /tasks: /)
  // re-delivery of the failed id never re-runs the view
  broken.add('overview'); const sentBefore = h.tg.sentTexts().length; h.tg.replay(failing); const dup = await bot.pollOnce(); assert.equal(dup.duplicates, 1); assert.equal(h.tg.sentTexts().length, sentBefore, 'redelivery re-runs nothing and replies nothing'); h.close()
})

test('C-M3: a throwing view behind a NAVIGATION callback and a failing reply transport are contained too; a transport that THROWS is a failed reply, never a failed command', async () => {
  const h = await botHarness(); const a = api(h, 'cbx'); h.block(a); const { bot, broken } = breakable(h); broken.add('blockers')
  const cb = h.tg.callback({ data: bot.callbackFor('blockers') }); const help = h.tg.message({ text: '/help' }); await bot.pollOnce()
  assert.deepEqual({ ...rowOf(h, cb) }, { status: 'rejected', reject_code: 'HANDLER_ERROR', command: 'nav' }); assert.equal(rowOf(h, help).status, 'processed'); assert.equal(h.tg.state.answered.length, 1, 'the callback is still answered (no spinner left)')
  broken.clear()
  const real = h.tg.transport.sendMessage; h.tg.transport.sendMessage = async () => { throw new Error('socket exploded') }
  const id = h.tg.message({ text: '/status' }); const r = await bot.pollOnce(); assert.equal(r.processed, 1); assert.equal(rowOf(h, id).status, 'processed', 'the command ran; only its reply failed'); h.tg.transport.sendMessage = real; h.close()
})

test('C-M3: when the settlement ITSELF cannot be written the offset does not advance (the update is re-delivered), the batch stops; once it can be written the update is settled and the commands behind it run', async () => {
  const h = await botHarness(); const { bot: bad, broken, mk } = breakable(h); broken.add('overview')
  const failing = h.tg.message({ text: '/status' }); const help = h.tg.message({ text: '/help' })
  h.ledger.db.exec("CREATE TRIGGER test_block_settlement BEFORE UPDATE OF status ON inbound_updates WHEN NEW.reject_code = 'HANDLER_ERROR' BEGIN SELECT RAISE(ABORT, 'test: settlement blocked'); END")
  const r1 = await bad.pollOnce(); assert.equal(r1.error, 'LEDGER.WRITE_FAILED'); assert.equal(offsetOf(h), 0, 'offset NOT advanced past an unsettled update'); assert.equal(rowOf(h, failing).status, 'accepted'); assert.equal(rowOf(h, help), undefined, 'the batch stopped: nothing behind it was acted on out of order')
  h.ledger.db.exec('DROP TRIGGER test_block_settlement')
  const bot2 = mk(); bot2.reconcile(); const r2 = await bot2.pollOnce(); assert.equal(r2.error, null); assert.equal(rowOf(h, failing).reject_code, 'HANDLER_ERROR'); assert.equal(rowOf(h, help).status, 'processed'); assert.equal(offsetOf(h), help + 1); h.close()
})

test('C-M3: an owner /submit that throws AFTER the decision was applied is reconciled from the immutable evidence: closed processed RECONCILED_APPLIED, the owner is told it WAS applied, nothing runs twice, and the next command in the batch works', async () => {
  const h = await botHarness(); const { a, ch, wire } = prepDecision(h, 'rec')
  const real = h.od.submit.bind(h.od); h.od.submit = (...args) => { real(...args); throw new Error('thrown after commit') }
  const id = h.tg.message({ text: `/submit ${wire}` }); const help = h.tg.message({ text: '/help' }); const r = await h.bot.pollOnce()
  assert.equal(st(h, a), 'submitted', 'the decision really was applied'); assert.equal(challengeStatus(h, ch.challenge.challenge_id).status, 'applied')
  assert.deepEqual({ ...rowOf(h, id) }, { status: 'processed', reject_code: 'RECONCILED_APPLIED', command: 'submit' }); assert.equal(rowOf(h, help).status, 'processed'); assert.equal(r.processed, 2)
  assert.match(h.tg.sentTexts()[0], /decision WAS applied/); assert.ok(!/NOT applied/.test(h.tg.sentTexts()[0])); assert.equal(ownerEvents(h), 1)
  h.od.submit = real; h.tg.replay(id); const dup = await h.bot.pollOnce(); assert.equal(dup.duplicates, 1); assert.equal(ownerEvents(h), 1, 'redelivery of the same update id applies nothing again'); h.close()
})

test('C-M3: an owner /submit that throws BEFORE the decision was applied (challenge still open, evidence unconsumed) is closed rejected HANDLER_ERROR_NOT_APPLIED with a fixed "NOT applied, you may resubmit" reply, and resubmitting works; an unclassifiable /submit is never claimed applied', async () => {
  const h = await botHarness(); const { a, ch, wire } = prepDecision(h, 'nap')
  const real = h.od.submit.bind(h.od); h.od.submit = () => { throw new Error(`pre-commit failure ${secret}`) }
  const id = h.tg.message({ text: `/submit ${wire}` }); const unk = structuredClone(prepDecision(h, 'unk').signed.envelope); unk.payload.decision.owner_action_id = `oa-${'0'.repeat(40)}`; const junk = h.tg.message({ text: `/submit ${encodeEnvelope(unk)}` }); const help = h.tg.message({ text: '/help' }); await h.bot.pollOnce()
  assert.equal(st(h, a), 'blocked'); assert.equal(challengeStatus(h, ch.challenge.challenge_id).status, 'open')
  assert.deepEqual({ ...rowOf(h, id) }, { status: 'rejected', reject_code: 'HANDLER_ERROR_NOT_APPLIED', command: 'submit' }); assert.equal(rowOf(h, junk).reject_code, 'HANDLER_ERROR_NOT_APPLIED', 'unknown challenge: cannot classify -> never claimed applied'); assert.equal(rowOf(h, help).status, 'processed')
  const texts = h.tg.sentTexts(); assert.match(texts[0], /decision was NOT applied.*submit it again/); assert.match(texts[1], /NOT applied/); assert.ok(!texts.join('\n').includes('pre-commit') && !texts.join('\n').includes('sk-ant'))
  h.od.submit = real; const again = (await h.say(`/submit ${wire}`)).replies[0]; assert.match(again, /applied: unblock/); assert.equal(st(h, a), 'submitted'); assert.equal(ownerEvents(h), 1)
  // a forged envelope that merely REUSES an applied evidence id must not be reconciled as applied
  const f = structuredClone(JSON.parse(JSON.stringify(prepDecision(h, 'frg').signed.envelope))); f.payload.decision.owner_action_id = ch.challenge.challenge_id; f.payload.evidence_id = h.ledger.db.prepare('SELECT evidence_id e FROM owner_challenges WHERE challenge_id=?').get(ch.challenge.challenge_id).e
  h.od.submit = () => { throw new Error('x') }; const fid = h.tg.message({ text: `/submit ${encodeEnvelope(f)}` }); await h.bot.pollOnce(); assert.equal(rowOf(h, fid).reject_code, 'HANDLER_ERROR_NOT_APPLIED', 'digest of the envelope must equal the stored evidence'); h.close()
})

test('C-M3: restart (new TelegramBot + reconcile()) at EACH processing boundary: nothing runs twice, every update ends settled, the offset ends past it, and later commands in the batch run', async () => {
  const h = await botHarness()
  // (1) recorded `accepted`, crash BEFORE the view ran
  const a1 = h.tg.message({ text: '/status' }); const a1b = h.tg.message({ text: '/help' }); insertAccepted(h, a1)
  let bot = h.mk(); assert.equal(bot.reconcile(), 0, 'its id is not below the offset: it WILL be re-delivered, so it is not abandoned'); let r = await bot.pollOnce()
  assert.equal(r.processed, 2); assert.equal(rowOf(h, a1).status, 'processed'); assert.equal(rowOf(h, a1b).status, 'processed'); assert.equal(h.tg.sentTexts().length, 2); assert.equal(offsetOf(h), a1b + 1)
  // (2) crash AFTER the side effect (the view of a /submit is the decision) but BEFORE the reply: the re-run is an idempotent acknowledgement
  const d2 = prepDecision(h, 'b2'); h.od.submit(d2.signed.envelope, { channel: 'telegram', actor: 'owner:telegram:1001' }); assert.equal(ownerEvents(h), 1)
  const s2 = h.tg.message({ text: `/submit ${d2.wire}` }); const s2b = h.tg.message({ text: '/health' }); insertAccepted(h, s2); const before2 = h.tg.sentTexts().length
  bot = h.mk(); bot.reconcile(); r = await bot.pollOnce(); assert.equal(r.processed, 2); assert.equal(ownerEvents(h), 1, 'the decision was NOT applied a second time'); assert.match(h.tg.sentTexts()[before2], /already applied \(no change\)/); assert.equal(rowOf(h, s2).status, 'processed'); assert.equal(rowOf(h, s2b).status, 'processed')
  // (3) crash AFTER the reply but BEFORE the close: the reply may be repeated (at-least-once, fixed text) but no effect repeats
  const d3 = prepDecision(h, 'b3'); h.od.submit(d3.signed.envelope, { channel: 'telegram', actor: 'owner:telegram:1001' }); const s3 = h.tg.message({ text: `/submit ${d3.wire}` }); const s3b = h.tg.message({ text: '/status' }); insertAccepted(h, s3)
  await h.tg.transport.sendMessage({ chat_id: h.tg.ownerChat, text: 'applied: unblock (first attempt, before the crash)' }); const before3 = h.tg.sentTexts().length
  bot = h.mk(); bot.reconcile(); r = await bot.pollOnce(); assert.equal(ownerEvents(h), 2, 'exactly one event per decision'); assert.equal(rowOf(h, s3).status, 'processed'); assert.equal(rowOf(h, s3b).status, 'processed'); assert.equal(h.tg.sentTexts().length - before3, 2); assert.equal(offsetOf(h), s3b + 1)
  // (4) crash AFTER the close but BEFORE the offset advance: the row is final, the re-delivery is a silent duplicate and the offset moves
  const c4 = h.tg.message({ text: '/health' }); const c4b = h.tg.message({ text: '/help' }); insertAccepted(h, c4, 'processed'); const off4 = offsetOf(h); const before4 = h.tg.sentTexts().length
  bot = h.mk(); bot.reconcile(); r = await bot.pollOnce(); assert.equal(r.duplicates, 1); assert.equal(r.processed, 1); assert.equal(h.tg.sentTexts().length - before4, 1, 'no reply for the already-closed update'); assert.ok(offsetOf(h) > off4); assert.equal(offsetOf(h), c4b + 1)
  // (5) an `accepted` row whose id the offset ALREADY passed can never be re-delivered: reconcile closes it visibly (unchanged behaviour)
  h.ledger.db.prepare("INSERT INTO inbound_updates(transport,update_id,received_at,chat_id,from_id,status,digest) VALUES ('telegram',2,?,1001,1001,'accepted','d')").run(h.clock.now()); assert.equal(h.mk().reconcile(), 1); assert.equal(rowOf(h, 2).reject_code, 'ABANDONED_AT_RESTART')
  assert.equal(one(h, "SELECT COUNT(*) c FROM inbound_updates WHERE status='accepted'").c, 0); h.close()
})

// ---------------------------------------------------------------------------------------------------------------- S-M4
test('S-M4 (was: N unauthorized updates produced N permanent inbound_updates rows and one `tg:unauth_audit:<id>` meta key PER SENDER): now NO row and NO per-sender key; fixed counters, ONE aggregated audit row, offset still advances, the owner is unaffected', async () => {
  const h = await botHarness(); const N = 300; const metaBefore = one(h, 'SELECT COUNT(*) c FROM meta').c; let last
  for (let i = 0; i < N; i += 1) last = h.tg.message({ text: i % 3 === 0 ? '/status' : 'hello', ...NOT_OWNER(i % 100) })
  const r = await h.bot.pollOnce(); assert.equal(r.rejected, N)
  assert.equal(one(h, 'SELECT COUNT(*) c FROM inbound_updates').c, 0, 'no per-update row for a stranger'); assert.equal(one(h, "SELECT COUNT(*) c FROM meta WHERE key LIKE 'tg:unauth_audit:%'").c, 0, 'no per-sender key')
  assert.ok(one(h, 'SELECT COUNT(*) c FROM meta').c - metaBefore <= 1, 'at most the ONE fixed aggregate-state key'); assert.equal(h.tg.sentTexts().length, 0); assert.equal(offsetOf(h), last + 1, 'the offset advanced past every unauthorized update')
  const sum = rejectedInputSummary(h.ledger); assert.equal(sum.total, N); assert.deepEqual(sum.by_code, { UNAUTHORIZED_USER: N }); assert.ok(sum.active_sender_buckets > 8 && sum.active_sender_buckets <= 64, `100 senders -> ${sum.active_sender_buckets} buckets (never 100 keys)`); assert.equal(sum.hour_of_week.reduce((a, b) => a + b, 0), N)
  const slots = q(h, "SELECT kind, slot FROM rejected_input_counters WHERE kind='sender_bucket'").map((x) => x.slot); assert.ok(slots.every((s) => Number(s) >= 0 && Number(s) < 64), 'a hashed bucket, never a raw sender id')
  const audits = q(h, "SELECT * FROM ops_audit WHERE action='unauthorized_input_summary'"); assert.equal(audits.length, 1); assert.ok(!JSON.stringify(audits).includes('7000'), 'the aggregate names counts, never a sender'); assert.match(audits[0].detail_json, new RegExp(`"UNAUTHORIZED_USER":${N}`))
  // a second batch inside the audit window adds NO audit row; after the window exactly one more (global, not per sender)
  for (let i = 0; i < 50; i += 1) h.tg.message({ text: 'x', ...NOT_OWNER(500 + i) }); await h.bot.pollOnce(); assert.equal(q(h, "SELECT 1 FROM ops_audit WHERE action='unauthorized_input_summary'").length, 1)
  h.clock.advance(61_000); h.tg.message({ text: 'x', ...NOT_OWNER(900) }); await h.bot.pollOnce(); const agg = q(h, "SELECT detail_json FROM ops_audit WHERE action='unauthorized_input_summary' ORDER BY audit_id"); assert.equal(agg.length, 2); assert.match(agg[1].detail_json, /"UNAUTHORIZED_USER":51/, 'the second row summarizes everything since the first')
  // the authenticated owner keeps the durable per-update semantics, interleaved with the noise
  h.tg.message({ text: 'noise', ...NOT_OWNER(1) }); const own = h.tg.message({ text: '/health' }); h.tg.message({ text: 'noise', ...NOT_OWNER(2) }); const fwd = h.tg.message({ text: '/status', extra: { forward_origin: { type: 'user' } } }); await h.bot.pollOnce()
  assert.equal(rowOf(h, own).status, 'processed'); assert.deepEqual({ ...rowOf(h, fwd) }, { status: 'rejected', reject_code: 'FORWARDED_OR_RELAYED', command: null }, 'an owner message that is rejected still gets its durable row'); assert.equal(one(h, 'SELECT COUNT(*) c FROM inbound_updates').c, 2)
  assert.equal(h.tg.sentTexts().length, 1); h.close()
})

test('S-M4: malformed elements, bot / channel / edited updates, non-owner callbacks and stale replays from strangers are all counted by a FIXED code (an unknown code collapses to OTHER); a stranger can neither mint a counter key nor reach a command', async () => {
  const h = await botHarness(); const a = api(h, 'str'); h.block(a)
  h.tg.deliverRaw({ update_id: 'x' }); h.tg.deliverRaw(null); h.tg.deliverRaw(7); h.tg.deliverRaw({ nope: 1 })
  h.tg.message({ text: '/cancel x', from: { id: 1001, is_bot: true }, chat: { id: 1001, type: 'private' } }) // a BOT carrying the owner id is not the owner
  h.tg.pushUpdate({ channel_post: { message_id: 1, chat: { id: -5, type: 'channel' }, text: 'x' } }); h.tg.pushUpdate({ edited_message: { message_id: 1, from: { id: 31337, is_bot: false }, chat: { id: 31337, type: 'private' }, text: 'x' } })
  h.tg.callback({ data: h.bot.callbackFor('blockers'), from: { id: 31337, is_bot: false }, chat: { id: 31337, type: 'private' } }); h.tg.callback({ data: 'cancel:' + a, from: { id: 1, is_bot: true }, chat: { id: 1, type: 'private' } })
  h.tg.message({ text: '/decide ' + a + ' cancel', ...NOT_OWNER(3) })
  const r = await h.bot.pollOnce(); assert.equal(r.dropped, 4); assert.equal(r.rejected, 6); assert.equal(h.tg.sentTexts().length, 0); assert.equal(one(h, 'SELECT COUNT(*) c FROM inbound_updates').c, 0); assert.equal(h.tg.state.answered.length, 0, 'not even a callback is answered for a stranger'); assert.equal(st(h, a), 'blocked'); assert.equal(one(h, 'SELECT COUNT(*) c FROM owner_challenges').c, 0)
  h.tg.deliverRaw({ update_id: 3, message: { message_id: 4, ...NOT_OWNER(9), text: 'old' } }); await h.bot.pollOnce()
  const s = rejectedInputSummary(h.ledger); assert.deepEqual(s.by_code, { MALFORMED_UPDATE: 4, BOT_SENDER: 2, UNSUPPORTED_UPDATE_TYPE: 2, UNAUTHORIZED_USER: 2, REPLAYED_STALE_UPDATE_ID: 1 }); assert.equal(s.total, 11)
  assert.equal(slotForCode('<script>alert(1)</script>'), 'OTHER'); assert.equal(slotForCode('UNAUTHORIZED_USER'), 'UNAUTHORIZED_USER'); assert.ok(REJECT_CODES.includes('OTHER'))
  const t = new RejectedTally(); for (let i = 0; i < 100; i += 1) t.add(`ATTACKER_CODE_${i}`, i % 64, 9000 + i); flushRejected(h.ledger, t, { now: h.clock.now() }); assert.equal(one(h, "SELECT COUNT(*) c FROM rejected_input_counters WHERE kind='code' AND slot LIKE 'ATTACKER%'").c, 0); assert.equal(rejectedInputSummary(h.ledger).by_code.OTHER, 100); h.close()
})

test('S-M4: hour-of-week counters reset when stale (a slot reused a week later holds only the new window); the DB refuses to delete a counter', async () => {
  const h = await botHarness(); const HOUR = 3_600_000
  for (let i = 0; i < 3; i += 1) h.tg.message({ text: 'x', ...NOT_OWNER(i) }); await h.bot.pollOnce(); const slot = String(Math.floor(h.clock.now() / HOUR) % 168)
  assert.equal(one(h, "SELECT n FROM rejected_input_counters WHERE kind='hour_of_week' AND slot=?", slot).n, 3)
  h.clock.advance(HOUR * 168); for (let i = 0; i < 2; i += 1) h.tg.message({ text: 'x', ...NOT_OWNER(i) }); await h.bot.pollOnce()
  assert.equal(one(h, "SELECT n FROM rejected_input_counters WHERE kind='hour_of_week' AND slot=?", slot).n, 2, 'the stale window was reset, not added to'); assert.equal(rejectedInputSummary(h.ledger).total, 5, 'lifetime total still accumulates')
  assert.equal(rejectedInputSummary(h.ledger).hour_of_week.reduce((a, b) => a + b, 0), 2, 'the dashboard view only shows the last 168 hours')
  assert.throws(() => h.ledger.db.prepare('DELETE FROM rejected_input_counters').run(), /LEDGER\.NO_DELETE/); h.close()
})

test('S-M4 storage proof: 20,000 updates from 5,000 distinct sender ids (plus malformed, bot, channel, stale and non-owner callback updates) over 20 poll batches and a restart leave inbound_updates / ops_audit / meta / counters, the page count and the DB + WAL size essentially unchanged, while an owner decision in the middle is preserved', async (t) => {
  const h = await botHarness(); const file = h.dirs.ledger; const checkpoint = () => h.ledger.db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get()
  const size = () => statSync(file).size + (existsSync(`${file}-wal`) ? statSync(`${file}-wal`).size : 0)
  await h.say('/status'); checkpoint() // baseline AFTER the schema, secret, offset and one owner update exist
  const base = { pages: one(h, 'PRAGMA page_count').page_count, bytes: size(), inbound: one(h, 'SELECT COUNT(*) c FROM inbound_updates').c, audit: one(h, 'SELECT COUNT(*) c FROM ops_audit').c, meta: one(h, 'SELECT COUNT(*) c FROM meta').c }
  const dec = prepDecision(h, 'mid'); let bot = h.bot; let expectedUnauth = 0; let rejectedSum = 0; let droppedSum = 0; let ownerRows = 0; const senders = new Set(); let peakWal = 0; let midPages = null
  for (let batch = 0; batch < 20; batch += 1) {
    for (let k = 0; k < 1000; k += 1) {
      const i = batch * 1000 + k; const sender = 100_000 + (i % 5000); senders.add(sender); const kind = i % 10
      if (kind <= 5) h.tg.message({ text: i % 7 === 0 ? '/cancel everything' : `spam ${i}`, from: { id: sender, is_bot: false }, chat: { id: sender, type: 'private' } })
      else if (kind === 6) h.tg.message({ text: '/status', from: { id: sender, is_bot: false }, chat: { id: -sender, type: 'supergroup' } })
      else if (kind === 7) h.tg.callback({ data: h.bot.callbackFor('status'), from: { id: sender, is_bot: false }, chat: { id: sender, type: 'private' } })
      else if (kind === 8) h.tg.message({ text: 'bot', from: { id: sender, is_bot: true }, chat: { id: sender, type: 'private' } })
      else h.tg.pushUpdate({ channel_post: { message_id: i, chat: { id: -sender, type: 'channel' }, text: 'post' } })
      expectedUnauth += 1
      if (i % 200 === 0) { h.tg.deliverRaw({ update_id: 'x', junk: i }); expectedUnauth += 1 } // malformed (counted, never stored)
      if (i % 500 === 0) { h.tg.deliverRaw({ update_id: 3, message: { message_id: i, from: { id: sender, is_bot: false }, chat: { id: sender, type: 'private' }, text: 'replay' } }); expectedUnauth += 1 } // stale replay from a stranger
    }
    if (batch === 4) { h.tg.message({ text: '/health' }); ownerRows += 1 }
    let decisionId = null; if (batch === 12) { decisionId = h.tg.message({ text: `/submit ${dec.wire}` }); ownerRows += 1 }
    if (batch === 10) { bot = h.mk(); bot.reconcile() } // restart in the middle of the sustained traffic
    h.clock.advance(30_000); const r = await bot.pollOnce(); assert.equal(r.error, null, `batch ${batch}`); rejectedSum += r.rejected; droppedSum += r.dropped
    if (decisionId !== null) assert.equal(rowOf(h, decisionId).status, 'processed')
    peakWal = Math.max(peakWal, existsSync(`${file}-wal`) ? statSync(`${file}-wal`).size : 0); if (batch === 9) midPages = one(h, 'PRAGMA page_count').page_count
  }
  assert.equal(senders.size, 5000); assert.ok(expectedUnauth >= 20_000)
  checkpoint(); const end = { pages: one(h, 'PRAGMA page_count').page_count, bytes: size(), inbound: one(h, 'SELECT COUNT(*) c FROM inbound_updates').c, audit: one(h, 'SELECT COUNT(*) c FROM ops_audit').c, meta: one(h, 'SELECT COUNT(*) c FROM meta').c, counters: one(h, 'SELECT COUNT(*) c FROM rejected_input_counters').c }
  // everything stranger-shaped was counted exactly; the owner's rows are the only inbound rows
  t.diagnostic(`updates=${expectedUnauth} senders=${senders.size} base=${JSON.stringify(base)} end=${JSON.stringify(end)} midPages=${midPages} peakWal=${peakWal}`); const sum = rejectedInputSummary(h.ledger); assert.equal(sum.total, expectedUnauth); assert.equal(rejectedSum + droppedSum, expectedUnauth); assert.equal(Object.values(sum.by_code).reduce((a, b) => a + b, 0), sum.total)
  assert.equal(end.inbound - base.inbound, ownerRows, 'inbound_updates grew ONLY by the owner\'s own updates (2), not by 20,000+ strangers'); assert.equal(ownerRows, 2)
  assert.ok(end.audit - base.audit <= 14, `ops_audit grew by ${end.audit - base.audit} rows: one aggregate per window (+ the owner decision audit), never per update`); assert.ok(end.audit - base.audit >= 5, 'the aggregation window is actually exercised')
  assert.ok(end.meta - base.meta <= 2, `meta grew by ${end.meta - base.meta}: only the fixed aggregate-state key (+ nothing per sender)`); assert.equal(one(h, "SELECT COUNT(*) c FROM meta WHERE key LIKE 'tg:unauth%' AND key <> 'tg:unauth_audit_state'").c, 0)
  assert.ok(end.counters <= 12 + 64 + 168 + 1, `counters ${end.counters}`); assert.ok(end.counters <= 512)
  assert.ok(end.pages - base.pages <= 16, `page_count grew by ${end.pages - base.pages} pages`); assert.ok(end.pages - midPages <= 2, `second half of the traffic grew the file by ${end.pages - midPages} pages: growth has stopped`)
  assert.ok(end.bytes - base.bytes <= 64 * 1024, `DB + WAL grew by ${end.bytes - base.bytes} bytes after wal_checkpoint(TRUNCATE)`); assert.ok(peakWal < 4 * 1024 * 1024, `peak WAL ${peakWal} bytes`)
  assert.ok(sum.active_sender_buckets > 48 && sum.active_sender_buckets <= 64); assert.ok(sum.hour_of_week.some((n) => n > 0) )
  // the decision evidence made in the middle of the noise is intact
  assert.equal(st(h, dec.a), 'submitted'); assert.equal(challengeStatus(h, dec.ch.challenge.challenge_id).status, 'applied'); assert.equal(one(h, "SELECT COUNT(*) c FROM evidence WHERE evidence_type='owner_decision'").c, 1); assert.equal(offsetOf(h) > 5000 + 20_000, true, 'offsets advanced past all unauthorized updates')
  // the DB itself caps the table: a raw writer cannot make it exceed 512 rows (the 513th is refused), and the bot keeps counting existing slots when it is full
  let n = one(h, 'SELECT COUNT(*) c FROM rejected_input_counters').c; for (let i = 0; n < 512; i += 1, n += 1) h.ledger.db.prepare("INSERT INTO rejected_input_counters(transport,kind,slot,n,window_start,first_at,last_at) VALUES ('telegram','code',?,1,0,1,1)").run(`RAW${i}`)
  assert.equal(one(h, 'SELECT COUNT(*) c FROM rejected_input_counters').c, 512); assert.throws(() => h.ledger.db.prepare("INSERT INTO rejected_input_counters(transport,kind,slot,n,window_start,first_at,last_at) VALUES ('telegram','code','ONE_TOO_MANY',1,0,1,1)").run(), /LEDGER\.COUNTER_TABLE_FULL/)
  const tot = rejectedInputSummary(h.ledger).total; h.tg.message({ text: 'x', ...NOT_OWNER(77) }); const r2 = await bot.pollOnce(); assert.equal(r2.error, null); assert.equal(rejectedInputSummary(h.ledger).total, tot + 1, 'a full counter table never wedges polling'); assert.equal(one(h, 'SELECT COUNT(*) c FROM rejected_input_counters').c, 512); h.close()
})

test('structure: the new Telegram code adds no command, no authority, no signing or task-submission import, and no per-sender persistence key', () => {
  const bot = readFileSync(path.join(V3, 'ops/telegram/bot.mjs'), 'utf8'); const counters = readFileSync(path.join(V3, 'ops/telegram/counters.mjs'), 'utf8')
  const codeOnly = bot.replace(/\/\/.*$/gm, ''); assert.ok(!/tg:unauth_audit:/.test(codeOnly))
  assert.ok(!/(setMeta|\.meta)\(\s*`/.test(codeOnly), 'no meta key is built from a sender id (no template literal in any meta key)')
  for (const [name, s] of [['bot', bot], ['counters', counters]]) { const code = s.replace(/\/\/.*$/gm, ''); assert.ok(!/signOwnerDecision|owner-signer|key-custody|submitTask|task_ingress|issue_task_authority|child_process/.test(code), `${name}: no signing, task-submission or process primitives`) }
  assert.deepEqual([...new Set([...bot.matchAll(/cmd === '([a-z_]+)'/g)].map((m) => m[1]))].sort(), ['decide', 'help', 'notices', 'start', 'submit', 'task', 'tasks'], 'the command table is unchanged except the READ-ONLY /notices (NF-1)')
  assert.ok(!/fromId|from\.id|senderId/.test(counters.replace(/\/\/.*$/gm, '').replace(/\/\*[\s\S]*?\*\//g, '')), 'the counter module never sees a raw sender id (only a keyed bucket)')
})
