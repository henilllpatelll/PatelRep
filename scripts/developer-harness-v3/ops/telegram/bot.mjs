// Developer Harness V3 (D3.8) — the Telegram command router and long-poll loop. OUTBOUND-ONLY: it asks Telegram for updates (long polling) and answers; nothing listens.
//
// Trust model: the chat is a CARRIER. Identity is the NUMERIC owner user id AND the private chat id (never a display name or username); everything else is rejected silently (no oracle) and audited.
// A command is looked up in a static table; arguments are validated by strict patterns; free text is never interpreted (it gets the help text). The only side effects a message can cause are
// (1) issuing an owner-decision CHALLENGE (a request document, not an authorization) and (2) carrying a SIGNED envelope to OwnerDecisions, which authenticates it independently. Callbacks are
// navigation-only, MAC-bound to the chat, and can never mutate. Every update is recorded BEFORE it is acted on (inbound_updates, primary key = update_id), the offset is durable and monotonic.
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { digestOf } from '../../lib/canonical.mjs'
import { audit } from '../audit.mjs'
import { looksSensitive, safeText } from '../redact.mjs'
import { observeTransport } from '../observer.mjs'
import { render } from './render.mjs'
import { issueChallenge, ACTIONS } from '../owner/challenge.mjs'
import { decodeEnvelope, encodeEnvelope } from '../owner/document.mjs'

export const BOT_DEFAULTS = Object.freeze({ longPollS: 20, pollTimeoutMs: 35_000, replyTimeoutMs: 10_000, batch: 50, backoffBaseMs: 2_000, backoffCapMs: 5 * 60_000, maxTextChars: 4096, maxArgChars: 2600, unauthorizedAuditEveryMs: 60_000, maxRejectedPerHour: 2000 })
const withTimeout = (p, ms, fallback) => new Promise((resolve) => { const t = setTimeout(() => resolve(fallback), ms); t.unref?.(); Promise.resolve(p).then((v) => { clearTimeout(t); resolve(v) }, () => { clearTimeout(t); resolve(fallback) }) })
const TASK_ID = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/
const NAV = Object.freeze({ status: 'status', tasks: 'tasks', blockers: 'blockers', health: 'health', progress: 'progress', recovery: 'recovery' })

export class TelegramBot {
  /** @param {{ledger:object, projection:object, transport:object, ownerUserId:number, ownerChatId?:number, decisions?:object|null, policy?:object|null, clock?:()=>number, cfg?:object}} o  `ledger` is the controller's WRITE handle (updates, offsets, audit); `projection` must be the remote-sensitivity projection. */
  constructor({ ledger, projection, transport, ownerUserId, ownerChatId = ownerUserId, decisions = null, policy = null, cfg = {} }) {
    if (!Number.isSafeInteger(ownerUserId) || ownerUserId <= 0 || !Number.isSafeInteger(ownerChatId) || ownerChatId <= 0) throw new Error('BOT.NUMERIC_OWNER_IDENTITY_REQUIRED')
    if (projection.sensitivity !== 'remote') throw new Error('BOT.REMOTE_PROJECTION_REQUIRED') // requirement text / scope / diagnostics never leave through Telegram
    Object.assign(this, { L: ledger, P: projection, transport, ownerUserId, ownerChatId, decisions, policy, cfg: { ...BOT_DEFAULTS, ...cfg } })
    this.secret = this.#secret()
  }
  #secret() { let s = this.L.meta('tg:callback_secret'); if (!s) { s = randomBytes(32).toString('hex'); this.L.setMeta('tg:callback_secret', s) } return s }
  #mac(verb) { return createHmac('sha256', this.secret).update(`cb1|${this.ownerChatId}|${verb}`).digest('base64url').slice(0, 12) }
  callbackFor(verb) { return `cb1.${verb}.${this.#mac(verb)}` }
  #checkCallback(data) {
    const m = /^cb1\.([a-z]{3,12})\.([A-Za-z0-9_-]{12})$/.exec(String(data ?? '')); if (!m || !Object.hasOwn(NAV, m[1])) return null
    const want = Buffer.from(this.#mac(m[1])); const got = Buffer.from(m[2]); return want.length === got.length && timingSafeEqual(want, got) ? m[1] : null
  }
  #keyboard() { return { inline_keyboard: [Object.keys(NAV).slice(0, 4).map((v) => ({ text: v, callback_data: this.callbackFor(v) })), Object.keys(NAV).slice(4).map((v) => ({ text: v, callback_data: this.callbackFor(v) }))] } }

  /** Restart boundary: an update recorded `accepted` whose offset was already confirmed can no longer be re-delivered, so it is closed as abandoned, visibly. */
  reconcile() {
    const L = this.L; const off = this.#offset()
    return L.db.prepare("UPDATE inbound_updates SET status='rejected', reject_code='ABANDONED_AT_RESTART', processed_at=? WHERE transport='telegram' AND status='accepted' AND update_id<?").run(L.now(), off).changes
  }
  #offset() { return L0(this.L.db.prepare("SELECT next_offset n FROM transport_offsets WHERE transport='telegram'").get()?.n) }
  #advance(updateId) { const L = this.L; L.db.prepare("INSERT INTO transport_offsets(transport,next_offset,updated_at) VALUES ('telegram',?,?) ON CONFLICT(transport) DO UPDATE SET next_offset=excluded.next_offset, updated_at=excluded.updated_at WHERE excluded.next_offset>transport_offsets.next_offset").run(updateId + 1, L.now()) }

  /** One bounded poll. Backs off (persisted) on failure; never throws. */
  async pollOnce() {
    const L = this.L; const now = L.now(); const out = { fetched: 0, processed: 0, rejected: 0, duplicates: 0, dropped: 0, backoff_until: null, error: null }
    const bo = JSON.parse(L.meta('tg:poll_backoff') ?? 'null'); if (bo && bo.next_at > now) { out.backoff_until = bo.next_at; return out }
    const r = await withTimeout(this.transport.getUpdates({ offset: this.#offset(), timeoutS: this.cfg.longPollS, limit: this.cfg.batch }), this.cfg.pollTimeoutMs, { ok: false, kind: 'not_sent', code: 'LOCAL.POLL_TIMEOUT' })
    if (!r?.ok) {
      const attempts = (bo?.attempts ?? 0) + 1; const wait = r?.kind === 'rate_limited' ? Math.max(1, r.retry_after ?? 5) * 1000 : Math.min(this.cfg.backoffCapMs, this.cfg.backoffBaseMs * 2 ** Math.min(attempts - 1, 10))
      L.setMeta('tg:poll_backoff', JSON.stringify({ attempts, next_at: now + wait })); out.error = String(r?.code ?? 'UNKNOWN').slice(0, 40); out.backoff_until = now + wait
      if (r?.code === 'HTTP.401' || r?.code === 'HTTP.409') L.setMeta('tg:poll_backoff', JSON.stringify({ attempts, next_at: now + 6 * 3600_000 })) // dead token / a webhook is set: do not hammer
      observeTransport(L, { ok: false, code: out.error, configured: true, now }); return out
    }
    if (bo) L.db.prepare("DELETE FROM meta WHERE key='tg:poll_backoff'").run()
    observeTransport(L, { ok: true, configured: true, now }); out.dropped = r.dropped ?? 0
    const ups = (Array.isArray(r.updates) ? r.updates : []).filter((u) => u && typeof u === 'object' && Number.isSafeInteger(u.update_id) && u.update_id >= 0)
    out.dropped += (Array.isArray(r.updates) ? r.updates.length : 0) - ups.length; out.fetched = ups.length
    for (const u of [...ups].sort((a, b) => a.update_id - b.update_id)) {
      const res = await this.#handle(u); out[res] = (out[res] ?? 0) + 1
      this.#advance(u.update_id)
    }
    return out
  }

  async #handle(u) {
    const L = this.L; const now = L.now(); const msg = u.message ?? null; const cb = u.callback_query ?? null
    const chatId = Number.isSafeInteger((msg ?? cb?.message)?.chat?.id) ? (msg ?? cb.message).chat.id : null; const fromId = Number.isSafeInteger((msg ?? cb)?.from?.id) ? (msg ?? cb).from.id : null
    let digest; try { digest = digestOf(u) } catch { digest = digestOf({ update_id: u.update_id, uncanonical: true }) }
    const auth = this.#authorize(msg, cb)
    const prior = L.db.prepare("SELECT status, digest FROM inbound_updates WHERE transport='telegram' AND update_id=?").get(u.update_id)
    if (prior) {
      if (prior.digest !== digest) { audit(L, { channel: 'telegram', actor: `tg:${fromId}`, action: 'inbound_update', outcome: 'denied', code: 'UPDATE_ID_CONTENT_MISMATCH', detail: { update_id: u.update_id } }); return 'rejected' }
      if (prior.status !== 'accepted') return 'duplicates' // processed / rejected before: a replay or a crash-redelivery — nothing is done twice
    } else {
      // a hostile sender cannot grow the ledger without bound: past the cap rejected updates are dropped UNRECORDED (the offset still advances) and one audit row says so
      if (!auth.ok && L.db.prepare("SELECT COUNT(*) c FROM inbound_updates WHERE transport='telegram' AND status='rejected' AND received_at>?").get(now - 3600_000).c >= this.cfg.maxRejectedPerHour) { this.#auditUnauthorized(fromId, 'REJECTED_UPDATE_CAP', u.update_id); return 'rejected' }
      if (u.update_id < this.#offset()) { this.#record(u.update_id, now, chatId, fromId, 'rejected', 'REPLAYED_STALE_UPDATE_ID', null, digest); audit(L, { channel: 'telegram', actor: `tg:${fromId}`, action: 'inbound_update', outcome: 'denied', code: 'REPLAYED_STALE_UPDATE_ID', detail: { update_id: u.update_id } }); return 'rejected' }
      this.#record(u.update_id, now, chatId, fromId, 'accepted', null, null, digest)
    }
    if (!auth.ok) { this.#close(u.update_id, 'rejected', auth.code, null); this.#auditUnauthorized(fromId, auth.code, u.update_id); return 'rejected' } // SILENT: no reply for an unauthorized sender (no oracle, no spam target)
    let text; let command = null
    if (cb) { const verb = this.#checkCallback(cb.data); if (!verb) { this.#close(u.update_id, 'rejected', 'BAD_CALLBACK', null); audit(L, { channel: 'telegram', actor: `owner:${fromId}`, action: 'callback', outcome: 'denied', code: 'BAD_CALLBACK' }); await this.#answer(cb.id); return 'rejected' }
      command = `nav:${verb}`; text = this.#view(verb); await this.#answer(cb.id) } else { const r = await this.#route(msg.text, fromId); command = r.command; text = r.text }
    await this.#reply(text, command === 'help' || command?.startsWith('nav:') || command === 'status' ? this.#keyboard() : undefined)
    this.#close(u.update_id, 'processed', null, command); return 'processed'
  }

  #authorize(msg, cb) {
    if (cb) { if (cb.from?.is_bot === true) return { ok: false, code: 'BOT_SENDER' }; if (cb.from?.id !== this.ownerUserId) return { ok: false, code: 'UNAUTHORIZED_USER' }; if (cb.message?.chat?.type !== 'private' || cb.message.chat.id !== this.ownerChatId) return { ok: false, code: 'NOT_OWNER_PRIVATE_CHAT' }; return { ok: true } }
    if (!msg || typeof msg !== 'object') return { ok: false, code: 'UNSUPPORTED_UPDATE_TYPE' }
    if (msg.from?.is_bot === true) return { ok: false, code: 'BOT_SENDER' }
    if (msg.from?.id !== this.ownerUserId) return { ok: false, code: 'UNAUTHORIZED_USER' }
    if (msg.chat?.type !== 'private' || msg.chat.id !== this.ownerChatId || msg.chat.id !== msg.from.id) return { ok: false, code: 'NOT_OWNER_PRIVATE_CHAT' }
    if (msg.forward_origin || msg.forward_from || msg.forward_date || msg.via_bot || msg.sender_chat ) return { ok: false, code: 'FORWARDED_OR_RELAYED' } // content that did not originate from the owner typing here is not a command
    if (typeof msg.text !== 'string' || msg.text.length === 0 || msg.text.length > this.cfg.maxTextChars) return { ok: false, code: 'NOT_A_TEXT_COMMAND' }
    return { ok: true }
  }
  #auditUnauthorized(fromId, code, updateId) {
    const L = this.L; const key = `tg:unauth_audit:${fromId ?? 'x'}`; const last = Number(L.meta(key) ?? 0)
    if (L.now() - last < this.cfg.unauthorizedAuditEveryMs) return // a hostile sender cannot fill the audit table
    L.setMeta(key, L.now()); audit(L, { channel: 'telegram', actor: `tg:${fromId ?? 'unknown'}`, action: 'inbound_update', outcome: 'denied', code, detail: { update_id: updateId } })
  }
  #record(id, at, chat, from, status, code, command, digest) { this.L.db.prepare("INSERT INTO inbound_updates(transport,update_id,received_at,chat_id,from_id,status,reject_code,command,digest,processed_at) VALUES ('telegram',?,?,?,?,?,?,?,?,?)").run(id, at, chat, from, status, code, command, digest, status === 'accepted' ? null : at) }
  #close(id, status, code, command) { this.L.db.prepare("UPDATE inbound_updates SET status=?, reject_code=?, command=?, processed_at=? WHERE transport='telegram' AND update_id=? AND status='accepted'").run(status, code, command ? String(command).slice(0, 24) : null, this.L.now(), id) }

  #view(name, arg = null) {
    const P = this.P
    switch (name) {
      case 'status': return render.status(P.overview()); case 'tasks': return render.tasks(P.tasks({ limit: 10, includeFinished: arg !== null, state: arg })); case 'progress': return render.progress(P.progress({ limit: 15 })); case 'ci': return render.ci(P.ci({ limit: 10 })); case 'releases': return render.releases(P.releases({ limit: 8 }))
      case 'resources': return render.resources(P.governors()); case 'subscription': return render.subscription(P.governors()); case 'context': return render.context(P.context()); case 'blockers': return render.blockers(P.blockers()); case 'recovery': return render.recovery(P.recovery()); case 'health': return render.health(P.health())
      case 'task': return render.task(P.task(arg)); default: return render.help()
    }
  }

  /** Static command table. Anything else — including every non-command message — answers with help. Nothing is ever evaluated, executed or forwarded. */
  async #route(raw, fromId) {
    const m = /^\/([a-z_]{1,32})(?:@[A-Za-z0-9_]{3,64})?(?:\s+([^\n]{0,2600}))?\s*$/.exec(String(raw))
    if (!m) return { command: 'help', text: render.help() }
    const cmd = m[1]; const arg = (m[2] ?? '').trim()
    if (arg.length > this.cfg.maxArgChars) return { command: cmd, text: 'argument too long' }
    const none = ['status', 'progress', 'ci', 'releases', 'resources', 'subscription', 'context', 'blockers', 'recovery', 'health']
    if (cmd === 'help' || cmd === 'start') return { command: 'help', text: render.help() }
    if (none.includes(cmd)) return { command: cmd, text: arg ? `/${cmd} takes no argument` : this.#view(cmd) }
    if (cmd === 'tasks') return { command: cmd, text: arg && !/^[a-z_]{3,32}$/.test(arg) ? 'usage: /tasks [state]' : this.#view('tasks', arg || null) }
    if (cmd === 'task') return TASK_ID.test(arg) ? { command: cmd, text: this.#view('task', arg) } : { command: cmd, text: 'usage: /task <task id>' }
    if (cmd === 'decide') return { command: cmd, text: this.#decide(arg) }
    if (cmd === 'submit') return { command: cmd, text: this.#submit(arg, fromId) }
    return { command: 'help', text: render.help() }
  }

  /** Issue a CHALLENGE for the independent signer. This authorizes nothing; it only prepares what the owner will read and sign elsewhere. */
  #decide(arg) {
    const m = /^(\S+)\s+(\S+)$/.exec(arg); if (!m || !TASK_ID.test(m[1]) || !ACTIONS.includes(m[2])) return `usage: /decide <task id> <${ACTIONS.join('|')}>`
    if (!this.policy) return 'owner decisions are not configured on this controller'
    const r = issueChallenge(this.L, this.policy, { taskId: m[1], action: m[2], channel: 'telegram' })
    audit(this.L, { channel: 'telegram', actor: `owner:${this.ownerUserId}`, action: 'owner_challenge_issue', outcome: r.ok ? 'ok' : 'denied', code: r.ok ? null : r.problems[0], detail: { task_id: m[1], action: m[2] } })
    if (!r.ok) return `not possible now: ${r.problems.map((p) => safeText(p, 60)).join(', ')}`
    return [r.text, '', 'Sign this on your OWNER SIGNING DEVICE (it shows you this text again and asks you to confirm). Then send:', '/submit <signed envelope>', '', 'Challenge document for the signer:', encodeEnvelope(r.document)].join('\n')
  }
  #submit(arg, fromId) {
    if (!this.decisions) return 'owner decisions are not configured on this controller'
    const d = decodeEnvelope(arg); if (!d.ok) return `not an envelope: ${d.code}`
    const r = this.decisions.submit(d.envelope, { channel: 'telegram', actor: `owner:telegram:${fromId}` })
    return r.ok ? (r.duplicate ? 'already applied (no change)' : `applied: ${r.action} on ${safeText(r.task_id, 60)}`) : `refused: ${safeText(r.code, 60)}${r.more?.length ? ` (${r.more.slice(0, 3).map((x) => safeText(x, 50)).join(', ')})` : ''}`
  }

  async #answer(id) { try { await withTimeout(this.transport.answerCallbackQuery?.({ callback_query_id: id, text: '' }), this.cfg.replyTimeoutMs, null) } catch { /* best effort */ } }
  /** Best-effort, ONE attempt, bounded. A failed reply never re-runs the command and never retries in a loop. */
  async #reply(text, reply_markup) {
    const safe = safeText(text, 3900)
    if (looksSensitive(safe)) { audit(this.L, { channel: 'telegram', actor: 'system', action: 'reply', outcome: 'denied', code: 'REDACTION_GUARD' }); return false }
    const r = await withTimeout(this.transport.sendMessage({ chat_id: this.ownerChatId, text: safe, ...(reply_markup ? { reply_markup } : {}) }), this.cfg.replyTimeoutMs, { ok: false, kind: 'unknown_outcome', code: 'LOCAL.TIMEOUT' })
    if (!r?.ok) observeTransport(this.L, { ok: false, code: r?.code ?? 'REPLY_FAILED', configured: true })
    return r?.ok === true
  }
}
const L0 = (n) => (Number.isSafeInteger(n) ? n : 0)
