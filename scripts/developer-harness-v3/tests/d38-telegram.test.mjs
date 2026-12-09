// D3.8 Workstream 4 — the Telegram interface (SIMULATED: fake Telegram, no network, no token). Identity, replay, callbacks, durable offsets, redaction, the absence of any execution or authority path.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { botHarness, api, st, run, createProjection } from './d38-helpers.mjs'
import { decodeEnvelope } from '../ops/owner/document.mjs'
import { TelegramBot } from '../ops/telegram/bot.mjs'
import { looksSensitive } from '../ops/redact.mjs'

const V3 = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..'); const src = (rel) => readFileSync(path.join(V3, rel), 'utf8')
const secret = 'sk-ant-api03-ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789'
const rejected = (h) => h.ledger.db.prepare("SELECT update_id, reject_code FROM inbound_updates WHERE status='rejected' ORDER BY update_id").all()
const sends = (h) => h.tg.state.calls.filter((c) => c.op === 'send').length

test('identity: ONLY the numeric owner user id in the owner private chat is served; display names, usernames, groups, bots, forwards, relays, edits, non-text and oversize input are rejected SILENTLY (no reply) and recorded', async () => {
  const h = await botHarness(); const owner = { id: 1001, is_bot: false, first_name: 'Owner', username: 'owner' }
  const cases = [
    ['other user, same name', { from: { id: 2002, is_bot: false, first_name: 'Owner', username: 'owner' }, chat: { id: 2002, type: 'private' } }, 'UNAUTHORIZED_USER'],
    ['owner id but a GROUP chat', { from: owner, chat: { id: -100123, type: 'group' } }, 'NOT_OWNER_PRIVATE_CHAT'],
    ['owner id, supergroup', { from: owner, chat: { id: -100999, type: 'supergroup' } }, 'NOT_OWNER_PRIVATE_CHAT'],
    ['owner id, wrong private chat id', { from: owner, chat: { id: 4004, type: 'private' } }, 'NOT_OWNER_PRIVATE_CHAT'],
    ['a bot with the owner id', { from: { ...owner, is_bot: true }, chat: { id: 1001, type: 'private' } }, 'BOT_SENDER'],
    ['forwarded', { from: owner, chat: { id: 1001, type: 'private' }, extra: { forward_origin: { type: 'user' } } }, 'FORWARDED_OR_RELAYED'],
    ['legacy forward', { from: owner, chat: { id: 1001, type: 'private' }, extra: { forward_from: { id: 5 }, forward_date: 1 } }, 'FORWARDED_OR_RELAYED'],
    ['via inline bot', { from: owner, chat: { id: 1001, type: 'private' }, extra: { via_bot: { id: 9 } } }, 'FORWARDED_OR_RELAYED'],
  ]
  // D3.8 remediation (S-M4): a sender that is NOT the authenticated owner (another user, a bot) leaves NO inbound_updates row (fixed-cardinality counter instead); owner-id senders keep their durable row
  const NOT_OWNER = new Set(['UNAUTHORIZED_USER', 'BOT_SENDER'])
  for (const [label, base, code] of cases) { const id = h.tg.message({ text: '/status', ...base }); await h.bot.pollOnce(); const row = h.ledger.db.prepare("SELECT reject_code FROM inbound_updates WHERE update_id=?").get(id); if (NOT_OWNER.has(code)) assert.equal(row, undefined, `${label}: no per-update row`); else assert.equal(row.reject_code, code, label) }
  h.tg.pushUpdate({ edited_message: { message_id: 1, from: owner, chat: { id: 1001, type: 'private' }, text: '/status' } }); h.tg.pushUpdate({ channel_post: { message_id: 2, chat: { id: 1001, type: 'channel' }, text: '/status' } }); h.tg.pushUpdate({ message: { message_id: 3, from: owner, chat: { id: 1001, type: 'private' }, photo: [{ file_id: 'x' }] } })
  h.tg.message({ text: '/status ' + 'a'.repeat(5000) }); h.tg.message({ text: '' }); await h.bot.pollOnce()
  assert.equal(sends(h), 0, 'unauthorized and malformed input gets NO reply at all (no oracle, no spam target)'); assert.equal(rejected(h).length, cases.length - 2 + 3, 'owner-id rejections keep their rows; the two unsupported update types and the two non-owner senders are counted only')
  assert.deepEqual(rejected(h).slice(cases.length - 2).map((x) => x.reject_code), ['NOT_A_TEXT_COMMAND', 'NOT_A_TEXT_COMMAND', 'NOT_A_TEXT_COMMAND'])
  assert.ok(h.ledger.db.prepare("SELECT COUNT(*) c FROM ops_audit WHERE channel='telegram' AND outcome='denied'").get().c >= 1)
  const r = await h.say('/status'); assert.equal(r.replies.length, 1, 'the real owner is served'); assert.match(r.replies[0], /SIMULATED/); h.close()
})

test('audit cannot be flooded: a hostile sender produces at most one audit row per minute; past the rejected-update cap updates are dropped unrecorded and the offset still advances', async () => {
  const h = await botHarness({ bot: { maxRejectedPerHour: 5 } })
  for (let i = 0; i < 30; i += 1) h.tg.message({ text: '/status', from: { id: 2002, is_bot: false }, chat: { id: 2002, type: 'private' } })
  await h.bot.pollOnce(); assert.equal(h.ledger.db.prepare("SELECT COUNT(*) c FROM ops_audit WHERE channel='telegram'").get().c <= 3, true, 'one audit row per sender per minute (+ the cap notice)'); assert.equal(h.ledger.db.prepare("SELECT COUNT(*) c FROM inbound_updates").get().c, 0, 'unauthorized updates are never stored per update (S-M4: counters only)')
  assert.equal(h.ledger.db.prepare("SELECT next_offset n FROM transport_offsets").get().n, 5000 + 30, 'but every update was confirmed (offset advanced)'); assert.equal(sends(h), 0); h.close()
})

test('commands: every read-only view answers from the shared projection, clearly labelled simulated, with freshness spelled out; free text and unknown / shell-shaped commands only ever get help', async () => {
  const h = await botHarness({ config: 'p8', p9: true }); const a = api(h, 'cmd'); await run(h, () => st(h, a) === 'completed'); await h.observe()
  const text = async (t) => (await h.say(t)).replies.join('\n')
  assert.match(await text('/status'), /tasks: 1 \(completed 1\)/); assert.match(await text('/tasks completed'), new RegExp(a.slice(0, 20))); assert.match(await text('/progress'), /verified YES/)
  const t = await text(`/task ${a}`); assert.match(t, /independently verified: YES/); assert.match(t, /plan progress \(RECORDED, not verified\): 2\/2/); assert.match(t, /merged: [0-9a-f]{12}/); assert.match(t, /release: verified_healthy/)
  assert.match(await text('/ci'), /CI \/ staging/); assert.match(await text('/releases'), /verified healthy/); assert.match(await text('/resources'), /pressure: .*(current|STALE|unknown)/); assert.match(await text('/subscription'), /extra usage: /)
  assert.match(await text('/context'), /last 24h/); assert.match(await text('/blockers'), /no genuine owner blockers/); assert.match(await text('/recovery'), /incidents 0/); assert.match(await text('/health'), /controller: /); assert.match(await text('/help'), /Nothing here can merge, release, change policy or run commands/)
  assert.match(await text('/subscription'), /\(current, \d+[smh] old\)|STALE|UNKNOWN|unknown/, 'freshness is always spelled out')
  for (const t2 of ['hello', 'merge it now', '{"requirements":"do evil"}', '/merge', '/release now', '/rollback', '/sh rm -rf /', '/status; rm -rf /', '/task $(whoami)', '/task ../../etc/passwd', '/tasks ; DROP TABLE tasks', '/unblock x', '/cancel x', '/newtask build me a thing']) {
    const out = await text(t2); assert.ok(/PatelRep engineering \(read-only\)|usage:|takes no argument/.test(out), `${t2} -> help/usage only`); assert.ok(!/applied|merged:|released/.test(out) || /Nothing here can merge/.test(out), t2)
  }
  assert.equal(h.ledger.db.prepare("SELECT COUNT(*) c FROM task_events WHERE json_extract(event_json,'$.owner_action_id') IS NOT NULL").get().c, 0); h.close()
})

test('remote sensitivity: Telegram never carries requirement text, scope paths or diagnostic detail; credential-shaped task data is redacted; a local projection is refused at construction', async () => {
  const h = await botHarness(); const r = h.ledger.submitTask({ repository: 'henilllpatelll/PatelRep', base_sha: '5ced4d309cf3532a490a48dbd06c575994822eac', requirements: { text: `Rotate the key ${secret} in apps/api/billing/secret-area` }, scope: { allowed_paths: ['apps/api/billing/secret-area/**'], denied_paths: [] }, acceptance: { criteria: ['ok'], production_required: false }, risk_class: 'routine', policy_revision: h.policy.revision, environment_id: 'vm-isolated-sim' })
  const a = r.task.task_id; h.ledger.recordRecovery(a, 'stage_failure', { code: 'IMPL.FAILED', access_token: 'zzzzzzzzzzzz', note: `details ${secret}` })
  const out = (await h.say(`/task ${a}`)).replies.join('\n'); assert.ok(!/Rotate the key|secret-area|zzzzzzzzzzzz/.test(out)); assert.equal(looksSensitive(out), false); assert.ok(!out.includes(secret))
  assert.throws(() => new TelegramBot({ ledger: h.ledger, projection: h.projection, transport: h.tg.transport, ownerUserId: 1001 }), /BOT\.REMOTE_PROJECTION_REQUIRED/); assert.throws(() => new TelegramBot({ ledger: h.ledger, projection: h.remote, transport: h.tg.transport, ownerUserId: 'owner' }), /NUMERIC_OWNER_IDENTITY_REQUIRED/)
  assert.throws(() => new TelegramBot({ ledger: h.ledger, projection: h.remote, transport: h.tg.transport, ownerUserId: -5 }), /NUMERIC_OWNER_IDENTITY_REQUIRED/); h.close()
})

test('replay and duplicates: a re-delivered update id is processed ONCE; same id with different content is rejected as tampering; an old id below the offset is a stale replay; the offset only moves forward', async () => {
  const h = await botHarness(); const id = h.tg.message({ text: '/status' }); await h.bot.pollOnce(); assert.equal(sends(h), 1)
  h.tg.replay(id); const r = await h.bot.pollOnce(); assert.equal(r.duplicates, 1); assert.equal(sends(h), 1, 'no second reply, no second processing')
  h.tg.replay(id, (u) => { u.message.text = '/health'; return u }); const r2 = await h.bot.pollOnce(); assert.equal(r2.rejected, 1); assert.equal(sends(h), 1); assert.ok(h.ledger.db.prepare("SELECT 1 FROM ops_audit WHERE code='UPDATE_ID_CONTENT_MISMATCH'").get())
  h.tg.deliverRaw({ update_id: 17, message: { message_id: 9, from: { id: 1001, is_bot: false }, chat: { id: 1001, type: 'private' }, text: '/status' } }); const r3 = await h.bot.pollOnce(); assert.equal(r3.rejected, 1); assert.equal(h.ledger.db.prepare("SELECT reject_code FROM inbound_updates WHERE update_id=17").get().reject_code, 'REPLAYED_STALE_UPDATE_ID'); assert.equal(sends(h), 1)
  assert.throws(() => h.ledger.db.prepare("UPDATE transport_offsets SET next_offset=0 WHERE transport='telegram'").run(), /OFFSET_MONOTONIC/); assert.throws(() => h.ledger.db.prepare("DELETE FROM inbound_updates").run(), /NO_DELETE/)
  assert.throws(() => h.ledger.db.prepare("UPDATE inbound_updates SET digest='x' WHERE update_id=?").run(id), /INBOUND_IDENTITY_IMMUTABLE/); assert.throws(() => h.ledger.db.prepare("UPDATE inbound_updates SET status='accepted' WHERE update_id=?").run(id), /INBOUND_FINAL/); h.close()
})

test('restart boundaries: a crash after the update was recorded but before it finished is re-delivered and finished ONCE; a crash after processing but before the offset save is a harmless duplicate; abandoned rows are closed visibly', async () => {
  const h = await botHarness(); const a = h.tg.message({ text: '/health' }); const upd = structuredClone(h.tg.state.updates[0])
  // (1) crash mid-processing: the row exists as `accepted`, no reply, offset NOT advanced
  const { digestOf } = await import('../lib/canonical.mjs'); h.ledger.db.prepare("INSERT INTO inbound_updates(transport,update_id,received_at,chat_id,from_id,status,digest) VALUES ('telegram',?,?,1001,1001,'accepted',?)").run(a, h.clock.now(), digestOf(upd))
  const bot2 = h.mk(); const r = await bot2.pollOnce(); assert.equal(r.processed, 1); assert.equal(sends(h), 1, 'finished exactly once'); assert.equal(h.ledger.db.prepare("SELECT status FROM inbound_updates WHERE update_id=?").get(a).status, 'processed')
  // (2) crash after processing, offset lost on the Telegram side (re-delivery): duplicate, silent
  h.tg.replay(a); const r2 = await bot2.pollOnce(); assert.equal(r2.duplicates, 1); assert.equal(sends(h), 1)
  // (3) an `accepted` row whose id the offset already passed can never be re-delivered: reconcile closes it as abandoned
  h.ledger.db.prepare("INSERT INTO inbound_updates(transport,update_id,received_at,chat_id,from_id,status,digest) VALUES ('telegram',1,?,1001,1001,'accepted','d')").run(h.clock.now()); assert.equal(bot2.reconcile(), 1)
  assert.deepEqual({ ...h.ledger.db.prepare("SELECT status, reject_code FROM inbound_updates WHERE update_id=1").get() }, { status: 'rejected', reject_code: 'ABANDONED_AT_RESTART' }); h.close()
})

test('polling: bounded long poll, persisted exponential back-off (survives a restart), 429 retry_after, dead token / webhook conflict pauses for hours, malformed updates are dropped and counted, a stalled poll is bounded', async () => {
  const h = await botHarness({ bot: { backoffBaseMs: 2000, backoffCapMs: 10_000, pollTimeoutMs: 50 } })
  h.tg.inject('poll', 'connect_fail'); let r = await h.bot.pollOnce(); assert.equal(r.error, 'NET.ECONNREFUSED'); const bo1 = JSON.parse(h.ledger.meta('tg:poll_backoff')); assert.equal(bo1.attempts, 1)
  const calls = h.tg.state.calls.length; r = await h.bot.pollOnce(); assert.equal(h.tg.state.calls.length, calls, 'inside the back-off window the transport is not even called'); assert.ok(r.backoff_until > h.clock.now())
  const restarted = h.mk(); h.tg.inject('poll', 'connect_fail'); h.clock.advance(2100); await restarted.pollOnce(); assert.equal(JSON.parse(h.ledger.meta('tg:poll_backoff')).attempts, 2, 'the back-off is persisted: a restart does not reset it')
  for (let i = 0; i < 6; i += 1) { h.clock.advance(11_000); h.tg.inject('poll', 'connect_fail'); await restarted.pollOnce() } const bo = JSON.parse(h.ledger.meta('tg:poll_backoff')); assert.ok(bo.next_at - h.clock.now() <= 10_000, 'capped')
  h.clock.advance(11_000); h.tg.inject('poll', 'rate_limit', { retry_after: 40 }); await restarted.pollOnce(); assert.ok(JSON.parse(h.ledger.meta('tg:poll_backoff')).next_at >= h.clock.now() + 40_000)
  h.clock.advance(41_000); h.tg.message({ text: '/health' }); r = await restarted.pollOnce(); assert.equal(r.processed, 1); assert.equal(h.ledger.meta('tg:poll_backoff'), null, 'success resets the back-off')
  h.tg.inject('poll', 'malformed'); r = await restarted.pollOnce(); assert.equal(r.fetched, 0); assert.equal(r.dropped, 4, 'malformed updates dropped and COUNTED')
  h.tg.inject('poll', 'hang'); const t0 = Date.now(); r = await restarted.pollOnce(); assert.ok(Date.now() - t0 < 1500); assert.equal(r.error, 'LOCAL.POLL_TIMEOUT')
  h.clock.advance(60_000); h.tg.state.injections.length = 0; assert.ok((await restarted.pollOnce()).error === null)
  const h2 = await botHarness(); h2.tg.transport.getUpdates = async () => ({ ok: false, kind: 'rejected', code: 'HTTP.409' }); await h2.bot.pollOnce(); assert.ok(JSON.parse(h2.ledger.meta('tg:poll_backoff')).next_at >= h2.clock.now() + 25 * 60_000, 'a conflict is not hammered: NF-10 — the persisted wait is 30 min (doubling per consecutive 409 up to the 6 h dead-token cap), and it is the wait REPORTED') // was a flat 6 h for 409: the owner is now alerted instead, and a fixed conflict is picked up again within the hour; h.close(); h2.close()
})

test('callbacks are navigation-only and MAC-bound: forged, truncated, unknown-verb, mutation-shaped, wrong-user and wrong-chat callbacks are refused; a valid one is read-only and replay-safe; tokens never appear in message text', async () => {
  const h = await botHarness(); const a = api(h, 'cbk'); h.block(a)
  const ok = h.bot.callbackFor('blockers'); assert.match(ok, /^cb1\.blockers\.[A-Za-z0-9_-]{12}$/); assert.ok(Buffer.byteLength(ok) <= 64, 'within Telegram\'s 64-byte limit')
  h.tg.callback({ data: ok }); let r = await h.bot.pollOnce(); assert.equal(r.processed, 1); assert.match(h.tg.sentTexts().at(-1), /BLOCKED/); assert.equal(h.tg.state.answered.length, 1)
  h.tg.callback({ data: ok }); await h.bot.pollOnce(); assert.equal(st(h, a), 'blocked', 'replaying a navigation callback changes nothing')
  for (const bad of ['cb1.blockers.AAAAAAAAAAAA', 'cb1.blockers.', ok.slice(0, -3), 'cb1.decide.' + h.bot.callbackFor('decide').split('.')[2], 'cb1.cancel.AAAAAAAAAAAA', 'cb1.unblock.AAAAAAAAAAAA', `${ok}x`, 'cb1.blockers.AAAAAAAAAAAA.extra', 'cancel:' + a, '']) {
    const n = h.tg.state.delivered.length; h.tg.callback({ data: bad }); const rr = await h.bot.pollOnce(); assert.equal(rr.rejected, 1, bad); assert.equal(h.tg.state.delivered.length, n, 'a bad callback gets no reply')
  }
  const otherChat = h.mk(); void otherChat; const foreign = new TelegramBot({ ledger: h.ledger, projection: h.remote, transport: h.tg.transport, ownerUserId: 1001, ownerChatId: 1001 }); assert.equal(foreign.callbackFor('blockers'), ok, 'same secret + chat = same token (stable across restarts)')
  h.tg.callback({ data: ok, from: { id: 2002, is_bot: false }, chat: { id: 2002, type: 'private' } }); assert.equal((await h.bot.pollOnce()).rejected, 1)
  h.tg.callback({ data: ok, chat: { id: -7, type: 'group' } }); assert.equal((await h.bot.pollOnce()).rejected, 1)
  assert.equal(st(h, a), 'blocked'); assert.equal(looksSensitive(h.tg.sentTexts().join('\n')), false); assert.ok(!h.tg.sentTexts().join('\n').includes('cb1.')); h.close()
})

test('decisions over Telegram are a CARRIER only: /decide prints a challenge for the independent signer, /submit carries the signed envelope; the allowlisted chat alone, a forged envelope, a replay and a controller-held key all fail; nothing else can unblock or cancel', async () => {
  const h = await botHarness(); const a = api(h, 'tg'); h.block(a)
  const d = (await h.say(`/decide ${a} unblock`)).replies.join('\n'); assert.match(d, /OWNER SIGNING DEVICE/); assert.match(d, /UNBLOCK/); const docWire = d.trim().split('\n').at(-1); const doc = decodeEnvelope(docWire); assert.ok(doc.ok)
  assert.equal(st(h, a), 'blocked', 'asking authorizes nothing'); assert.match((await h.say(`/decide ${a} merge_pull_request`)).replies[0], /usage:/); assert.match((await h.say('/decide nope unblock')).replies[0], /not possible now: OWNER\.UNKNOWN_TASK/)
  assert.match((await h.say('/submit')).replies[0], /not an envelope/); assert.match((await h.say('/submit AAAA')).replies[0], /not an envelope|refused/)
  const forged = { ...h.sign({ document: doc.envelope, challenge: { challenge_id: 'x' } }) }; void forged
  const { signOwnerDecision, encodeEnvelope } = await import('./d38-helpers.mjs').then(async (m) => ({ ...m, encodeEnvelope: (await import('../ops/owner/document.mjs')).encodeEnvelope }))
  const signed = signOwnerDecision({ document: doc.envelope, keyDir: h.dirs.keys, keyId: h.ownerKeyId, confirm: () => true, now: h.clock.now(), issuerIdentity: h.ownerIdentity }); assert.ok(signed.ok)
  const tampered = structuredClone(signed.envelope); tampered.payload.task_id = 'task-x'; assert.match((await h.say(`/submit ${encodeEnvelope(tampered)}`)).replies[0], /refused: OWNER\./)
  const ingress = signOwnerDecision({ document: doc.envelope, keyDir: h.dirs.keys, keyId: h.pol.keyIds.task_ingress, confirm: () => true, now: h.clock.now() }); assert.match((await h.say(`/submit ${encodeEnvelope(ingress.envelope)}`)).replies[0], /OWNER\.KEY_NOT_AN_OWNER_KEY/)
  assert.equal(st(h, a), 'blocked'); const ok = (await h.say(`/submit ${encodeEnvelope(signed.envelope)}`)).replies[0]; assert.match(ok, /applied: unblock/); assert.equal(st(h, a), 'submitted')
  assert.match((await h.say(`/submit ${encodeEnvelope(signed.envelope)}`)).replies[0], /already applied/); assert.ok(h.ledger.db.prepare("SELECT COUNT(*) c FROM ops_audit WHERE channel='telegram' AND action='owner_decision_submit' AND outcome='ok'").get().c >= 1)
  // an unauthorized account cannot even obtain a challenge
  h.block(a); const n = h.ledger.db.prepare('SELECT COUNT(*) c FROM owner_challenges').get().c; h.tg.message({ text: `/decide ${a} cancel`, from: { id: 3003, is_bot: false }, chat: { id: 3003, type: 'private' } }); await h.bot.pollOnce(); assert.equal(h.ledger.db.prepare('SELECT COUNT(*) c FROM owner_challenges').get().c, n); h.close()
})

test('structure: outbound-only (no webhook, no listener), no process execution or dynamic evaluation anywhere in the Telegram code, a static command table, no task-submission path (design only), and task data is never interpreted from chat', () => {
  const files = readdirSync(path.join(V3, 'ops/telegram')).filter((f) => f.endsWith('.mjs')).map((f) => `ops/telegram/${f}`)
  for (const f of files) { const s = src(f).replace(/\/\/.*$/gm, ''); assert.ok(!/child_process|\beval\(|new Function|vm\.|require\(|createServer|setWebhook|\.listen\(|WebSocket|execSync|spawn/.test(s), `${f}: no execution, evaluation or listener`) }
  const all = files.map((f) => src(f)).join('\n'); assert.ok(!/submitTask|task_ingress|issue_task_authority/.test(all), 'chat text can never create a task: submission is design-only through the immutable task-ingress contract (doc 50)')
  assert.ok(/getUpdates/.test(src('ops/telegram/transport.mjs')) && /allowed_updates: \['message', 'callback_query'\]/.test(src('ops/telegram/transport.mjs')), 'long polling only, two update types')
  const cmds = [...src('ops/telegram/bot.mjs').matchAll(/cmd === '([a-z_]+)'/g)].map((m) => m[1]); assert.deepEqual([...new Set(cmds)].sort(), ['decide', 'help', 'notices', 'start', 'submit', 'task', 'tasks'], 'plus the table of argument-less views (NF-1: /notices is a READ-ONLY, bounded list of undelivered notices; it takes only a numeric cursor or the word all)')
  const readOnly = ['status', 'progress', 'ci', 'releases', 'resources', 'subscription', 'context', 'blockers', 'recovery', 'health']; for (const c of readOnly) assert.ok(src('ops/telegram/bot.mjs').includes(`'${c}'`))
  assert.ok(!/merge|rollback|deploy|activate/.test(src('ops/telegram/bot.mjs').replace(/\/\/.*$/gm, '').replace(/'[^']*'/g, "''")), 'no merge / release / rollback / deploy / activate verb exists in the router')
})
