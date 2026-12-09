// Developer Harness V3 (D3.8) — the Telegram command router and long-poll loop. OUTBOUND-ONLY: it asks Telegram for updates (long polling) and answers; nothing listens.
//
// Trust model: the chat is a CARRIER. Identity is the NUMERIC owner user id AND the private chat id (never a display name or username); everything else is rejected silently (no oracle) and audited.
// A command is looked up in a static table; arguments are validated by strict patterns; free text is never interpreted (it gets the help text). The only side effects a message can cause are
// (1) issuing an owner-decision CHALLENGE (a request document, not an authorization) and (2) carrying a SIGNED envelope to OwnerDecisions, which authenticates it independently. Callbacks are
// navigation-only, MAC-bound to the chat, and can never mutate. Every update FROM THE AUTHENTICATED OWNER is recorded BEFORE it is acted on (inbound_updates, primary key = update_id), the offset is durable and monotonic.
//
// Per-update containment (C-M3): an exception inside one update's handler is contained to THAT update. The update is closed durably with a FIXED code (never the exception text) before the offset moves
// past it, so a failing view can never wedge the commands behind it. An owner /submit whose outcome is uncertain is reconciled through its immutable evidence and the challenge row before it is closed.
// Input that does NOT come from the authenticated owner (S-M4) leaves no per-update row and no per-sender key: it is aggregated into fixed-cardinality counters (counters.mjs); see there for why.
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { digestOf } from '../../lib/canonical.mjs'
import { audit } from '../audit.mjs'
import { looksSensitive, safeText } from '../redact.mjs'
import { observeTransport } from '../observer.mjs'
import { render } from './render.mjs'
import { issueChallenge, ACTIONS } from '../owner/challenge.mjs'
import { decodeEnvelope, encodeEnvelope } from '../owner/document.mjs'
import { RejectedTally, flushRejected, senderBucket } from './counters.mjs'
import { INBOUND_DEFAULTS, noteInboundFailure, noteInboundOk } from './inbound-health.mjs'
import { raiseAlert } from '../notify/fanout.mjs'
export { rejectedInputSummary } from './counters.mjs'

/** G-5: `/notices [all] [cursor]` — `all` selects every outstanding notice, a bare cursor stays important-only. Returns null when the argument is not one of those forms. */
export function parseNoticesArg(arg) {
  const m = /^(?:(all)(?:\s+(\d{1,12}))?|(\d{1,12}))?$/.exec(String(arg ?? '').trim()); if (!m) return null
  return { scope: m[1] === 'all' ? 'all' : 'important', cursor: m[2] ?? m[3] ?? null }
}
export const BOT_DEFAULTS = Object.freeze({ longPollS: 20, pollTimeoutMs: 35_000, replyTimeoutMs: 10_000, batch: 50, backoffBaseMs: 2_000, backoffCapMs: 5 * 60_000, maxTextChars: 4096, maxArgChars: 2600, unauthorizedAuditEveryMs: 60_000, maxRejectedPerHour: 2000, ...INBOUND_DEFAULTS })
// REFERENCED on purpose (D3.8 CI-1): this deadline is the only work that can settle an awaited hung operation; an unref'd timer lets Node 22 end the process/test with the await still pending. Cleared the moment the operation settles, so it never outlives it.
const withTimeout = (p, ms, fallback) => new Promise((resolve) => { const t = setTimeout(() => resolve(fallback), ms); Promise.resolve(p).then((v) => { clearTimeout(t); resolve(v) }, () => { clearTimeout(t); resolve(fallback) }) })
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
      // NF-10: ONE persisted back-off decides the wait, and that exact value is what is reported (the reported interval used to be the short ordinary one while the loop really waited hours)
      const attempts = (bo?.attempts ?? 0) + 1; out.error = String(r?.code ?? 'UNKNOWN').slice(0, 40)
      const wait = r?.kind === 'rate_limited' ? Math.max(1, r.retry_after ?? 5) * 1000 : out.error === 'HTTP.401' ? this.cfg.authBackoffMs : out.error === 'HTTP.409' ? Math.min(this.cfg.authBackoffMs, this.cfg.conflictBackoffMs * 2 ** Math.min(attempts - 1, 10)) : Math.min(this.cfg.backoffCapMs, this.cfg.backoffBaseMs * 2 ** Math.min(attempts - 1, 10)) // a dead token / a conflict: do not hammer
      L.setMeta('tg:poll_backoff', JSON.stringify({ attempts, next_at: now + wait })); out.backoff_until = now + wait
      observeTransport(L, { ok: false, code: out.error, configured: true, now })
      try { const h = noteInboundFailure(L, { code: out.error, kind: r?.kind }, now, this.cfg, { raise: (k, p) => raiseAlert(L, k, p) }); out.inbound = h.state; if (h.alerted) out.alerted = true; if (h.alert_error) out.alert_error = h.alert_error } catch { out.alert_error = 'INBOUND.HEALTH_WRITE_FAILED' } // the health record / alert can never break polling
      return out
    }
    if (bo) L.db.prepare("DELETE FROM meta WHERE key='tg:poll_backoff'").run()
    observeTransport(L, { ok: true, configured: true, now }); out.dropped = r.dropped ?? 0
    try { const h = noteInboundOk(L, now, this.cfg, { raise: (k, p) => raiseAlert(L, k, p) }); if (h.alerted) out.alerted = true; if (h.alert_error) out.alert_error = h.alert_error } catch { out.alert_error = 'INBOUND.HEALTH_WRITE_FAILED' }
    const ups = (Array.isArray(r.updates) ? r.updates : []).filter((u) => u && typeof u === 'object' && Number.isSafeInteger(u.update_id) && u.update_id >= 0)
    out.dropped += (Array.isArray(r.updates) ? r.updates.length : 0) - ups.length; out.fetched = ups.length
    const tally = this.#tally
    try {
      if (out.dropped > 0) tally.add('MALFORMED_UPDATE', null, null, out.dropped) // dropped / malformed elements are counted, never stored
      for (const u of [...ups].sort((a, b) => a.update_id - b.update_id)) {
        if (!this.#isOwnerSender(u)) { tally.add(this.#unauthorizedCode(u), this.#bucketOf(u), u.update_id); out.rejected += 1; continue } // no row, no per-sender key; the offset moves with the counters (one transaction)
        this.#flush(out) // keep the order: everything before an owner update is settled before it is handled
        let res
        try { res = await this.#handle(u) } catch { res = await this.#contain(u) } // per-update containment: one failing update never aborts the batch
        out[res] = (out[res] ?? 0) + 1
        this.#advance(u.update_id) // reached only when the update is durably processed, rejected or classified (a failed #contain throws past this line and the update is re-delivered)
      }
    } catch { out.error = 'LEDGER.WRITE_FAILED' } // the offset was NOT advanced past the update that could not be settled; it is retried on the next poll
    this.#flush(out)
    return out
  }

  #tally = new RejectedTally()
  /** Persist the batch tally (+ the offset it covers) in ONE transaction. Counters are disposable diagnostics: if they cannot be written the offset still moves, so a bad counter table can never wedge polling. */
  #flush() {
    const t = this.#tally; if (t.empty) return
    const upTo = t.maxUpdateId
    try { flushRejected(this.L, t, { now: this.L.now(), auditEveryMs: this.cfg.unauthorizedAuditEveryMs, within: () => { if (upTo !== null) this.#advance(upTo) } }) } catch { if (upTo !== null) this.#advance(upTo) }
    t.reset()
  }
  /** The authenticated owner = the numeric owner user id on a non-bot sender. Everything else (other users, bots, channels, malformed shapes) is not the owner and leaves no per-update row. */
  #isOwnerSender(u) { const from = (u.message ?? u.callback_query)?.from; return !!from && typeof from === 'object' && from.id === this.ownerUserId && from.is_bot !== true }
  #bucketOf(u) { const from = (u.message ?? u.callback_query)?.from; return senderBucket(this.secret, Number.isSafeInteger(from?.id) ? from.id : null) }
  #unauthorizedCode(u) { if (u.update_id < this.#offset()) return 'REPLAYED_STALE_UPDATE_ID'; const a = this.#authorize(u.message ?? null, u.callback_query ?? null); return a.ok ? 'OTHER' : a.code }

  async #handle(u) {
    const L = this.L; const now = L.now(); const msg = u.message ?? null; const cb = u.callback_query ?? null
    const chatId = Number.isSafeInteger((msg ?? cb?.message)?.chat?.id) ? (msg ?? cb.message).chat.id : null; const fromId = Number.isSafeInteger((msg ?? cb)?.from?.id) ? (msg ?? cb).from.id : null
    const digest = this.#digest(u)
    const auth = this.#authorize(msg, cb)
    const prior = L.db.prepare("SELECT status, digest FROM inbound_updates WHERE transport='telegram' AND update_id=?").get(u.update_id)
    if (prior) {
      if (prior.digest !== digest) { audit(L, { channel: 'telegram', actor: `owner:${fromId}`, action: 'inbound_update', outcome: 'denied', code: 'UPDATE_ID_CONTENT_MISMATCH', detail: { update_id: u.update_id } }); return 'rejected' }
      if (prior.status !== 'accepted') return 'duplicates' // processed / rejected before: a replay or a crash-redelivery — nothing is done twice
    } else {
      // even an authenticated owner cannot grow the ledger without bound: past the cap rejected updates are dropped UNRECORDED (counted; the offset still advances)
      if (!auth.ok && L.db.prepare("SELECT COUNT(*) c FROM inbound_updates WHERE transport='telegram' AND status='rejected' AND received_at>?").get(now - 3600_000).c >= this.cfg.maxRejectedPerHour) { this.#tally.add('REJECTED_UPDATE_CAP', this.#bucketOf(u)); return 'rejected' }
      if (u.update_id < this.#offset()) { this.#record(u.update_id, now, chatId, fromId, 'rejected', 'REPLAYED_STALE_UPDATE_ID', null, digest); audit(L, { channel: 'telegram', actor: `owner:${fromId}`, action: 'inbound_update', outcome: 'denied', code: 'REPLAYED_STALE_UPDATE_ID', detail: { update_id: u.update_id } }); return 'rejected' }
      this.#record(u.update_id, now, chatId, fromId, 'accepted', null, null, digest)
    }
    if (!auth.ok) { this.#close(u.update_id, 'rejected', auth.code, null); this.#auditOwnerReject(fromId, auth.code, u.update_id); return 'rejected' } // SILENT: no reply for a rejected message (no oracle, no spam target)
    let text; let command = null
    if (cb) { const verb = this.#checkCallback(cb.data); if (!verb) { this.#close(u.update_id, 'rejected', 'BAD_CALLBACK', null); audit(L, { channel: 'telegram', actor: `owner:${fromId}`, action: 'callback', outcome: 'denied', code: 'BAD_CALLBACK' }); await this.#answer(cb.id); return 'rejected' }
      command = `nav:${verb}`; text = this.#view(verb); await this.#answer(cb.id) } else { const r = await this.#route(msg.text, fromId); command = r.command; text = r.text }
    await this.#reply(text, command === 'help' || command?.startsWith('nav:') || command === 'status' ? this.#keyboard() : undefined)
    this.#close(u.update_id, 'processed', null, command); return 'processed'
  }
  #digest(u) { try { return digestOf(u) } catch { return digestOf({ update_id: u.update_id, uncanonical: true }) } }

  /**
   * An exception escaped the handler of this update. Settle it durably with a FIXED code (never the exception text) so it can neither wedge the commands behind it nor be silently lost:
   *  - a /submit (an owner decision) is reconciled through the immutable evidence + challenge row first: applied -> processed (RECONCILED_APPLIED); anything else -> rejected HANDLER_ERROR_NOT_APPLIED
   *    (never claimed applied unless the evidence proves it; the owner is told it was not applied and may resubmit);
   *  - any other command -> rejected HANDLER_ERROR and a fixed "internal error" reply.
   * Throws only if the settlement itself cannot be written: the caller then does NOT advance the offset, so the update is re-delivered (and handled idempotently).
   */
  async #contain(u) {
    const L = this.L; const now = L.now(); const msg = u.message ?? null; const cb = u.callback_query ?? null
    const row = L.db.prepare("SELECT status FROM inbound_updates WHERE transport='telegram' AND update_id=?").get(u.update_id)
    if (row && row.status !== 'accepted') return row.status === 'processed' ? 'processed' : 'rejected' // already settled before the failure
    const chatId = Number.isSafeInteger((msg ?? cb?.message)?.chat?.id) ? (msg ?? cb.message).chat.id : null; const fromId = Number.isSafeInteger((msg ?? cb)?.from?.id) ? (msg ?? cb).from.id : null
    if (!row) this.#record(u.update_id, now, chatId, fromId, 'accepted', null, null, this.#digest(u))
    const word = typeof msg?.text === 'string' ? /^\/([a-z_]{1,32})/.exec(msg.text)?.[1] ?? null : cb ? 'nav' : null
    if (word === 'submit') {
      const applied = this.#submitWasApplied(msg.text)
      if (applied) { this.#close(u.update_id, 'processed', 'RECONCILED_APPLIED', 'submit'); audit(L, { channel: 'telegram', actor: `owner:${fromId}`, action: 'handler_error', outcome: 'ok', code: 'RECONCILED_APPLIED', detail: { update_id: u.update_id } }); await this.#reply('internal error while answering, but the decision WAS applied (confirmed from the ledger). See the dashboard.'); return 'processed' }
      this.#close(u.update_id, 'rejected', 'HANDLER_ERROR_NOT_APPLIED', 'submit'); audit(L, { channel: 'telegram', actor: `owner:${fromId}`, action: 'handler_error', outcome: 'error', code: 'HANDLER_ERROR_NOT_APPLIED', detail: { update_id: u.update_id } })
      await this.#reply('internal error: the decision was NOT applied. You may submit it again; see the dashboard.'); return 'rejected'
    }
    this.#close(u.update_id, 'rejected', 'HANDLER_ERROR', word); audit(L, { channel: 'telegram', actor: `owner:${fromId}`, action: 'handler_error', outcome: 'error', code: 'HANDLER_ERROR', detail: { update_id: u.update_id } })
    if (cb) await this.#answer(cb.id)
    await this.#reply('internal error, see dashboard'); return 'rejected'
  }
  /** True ONLY when the immutable record proves it: the challenge named by the envelope is applied/consumed with exactly this envelope's evidence (same canonical digest as the stored evidence). Any doubt -> false. */
  #submitWasApplied(text) {
    try {
      const m = /^\/submit(?:@[A-Za-z0-9_]{3,64})?\s+([^\n]{1,2600})\s*$/.exec(String(text)); if (!m) return false
      const d = decodeEnvelope(m[1].trim()); if (!d.ok) return false
      const id = d.envelope?.payload?.decision?.owner_action_id; const evid = d.envelope?.payload?.evidence_id; if (typeof id !== 'string' || typeof evid !== 'string') return false
      const ch = this.L.db.prepare('SELECT status, evidence_id FROM owner_challenges WHERE challenge_id=?').get(id); if (!ch || !['applied', 'consumed'].includes(ch.status) || ch.evidence_id !== evid) return false
      const ev = this.L.db.prepare('SELECT envelope_json FROM evidence WHERE evidence_id=?').get(evid); if (!ev) return false
      return digestOf(JSON.parse(ev.envelope_json)) === digestOf(d.envelope)
    } catch { return false }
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
  /** An authenticated owner's rejected message: at most one audit row per `unauthorizedAuditEveryMs` (ONE fixed meta key, not per sender; the owner id is the only possible subject). */
  #auditOwnerReject(fromId, code, updateId) {
    const L = this.L; const key = 'tg:owner_reject_audit_at'; const last = Number(L.meta(key) ?? 0)
    if (L.now() - last < this.cfg.unauthorizedAuditEveryMs) return
    L.setMeta(key, L.now()); audit(L, { channel: 'telegram', actor: `owner:${fromId ?? 'unknown'}`, action: 'inbound_update', outcome: 'denied', code, detail: { update_id: updateId } })
  }
  #record(id, at, chat, from, status, code, command, digest) { this.L.db.prepare("INSERT INTO inbound_updates(transport,update_id,received_at,chat_id,from_id,status,reject_code,command,digest,processed_at) VALUES ('telegram',?,?,?,?,?,?,?,?,?)").run(id, at, chat, from, status, code, command, digest, status === 'accepted' ? null : at) }
  #close(id, status, code, command) { this.L.db.prepare("UPDATE inbound_updates SET status=?, reject_code=?, command=?, processed_at=? WHERE transport='telegram' AND update_id=? AND status='accepted'").run(status, code, command ? String(command).slice(0, 24) : null, this.L.now(), id) }

  #view(name, arg = null) {
    const P = this.P
    switch (name) {
      case 'status': return render.status(P.overview()); case 'tasks': return render.tasks(P.tasks({ limit: 10, includeFinished: arg !== null, state: arg })); case 'progress': return render.progress(P.progress({ limit: 15 })); case 'ci': return render.ci(P.ci({ limit: 10 })); case 'releases': return render.releases(P.releases({ limit: 8 }))
      case 'resources': return render.resources(P.governors()); case 'subscription': return render.subscription(P.governors()); case 'context': return render.context(P.context()); case 'blockers': return render.blockers(P.blockers()); case 'recovery': return render.recovery(P.recovery()); case 'health': return render.health(P.health())
      case 'task': return render.task(P.task(arg))
      case 'notices': { const n = parseNoticesArg(arg); return render.notices(P.notices({ cursor: n.cursor, scope: n.scope, limit: 8 })) } // NF-1: bounded + paginated; G-5: the selected scope survives pagination
      default: return render.help()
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
    if (cmd === 'notices') return { command: cmd, text: arg && !parseNoticesArg(arg) ? 'usage: /notices [all] [cursor]' : this.#view('notices', arg || null) }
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
    let r; try { r = await withTimeout(this.transport.sendMessage({ chat_id: this.ownerChatId, text: safe, ...(reply_markup ? { reply_markup } : {}) }), this.cfg.replyTimeoutMs, { ok: false, kind: 'unknown_outcome', code: 'LOCAL.TIMEOUT' }) } catch { r = { ok: false, code: 'REPLY_FAILED' } } // a transport that throws is a failed reply, never a failed command
    if (!r?.ok) { try { observeTransport(this.L, { ok: false, code: r?.code ?? 'REPLY_FAILED', configured: true }) } catch { /* best effort */ } }
    return r?.ok === true
  }
}
const L0 = (n) => (Number.isSafeInteger(n) ? n : 0)
