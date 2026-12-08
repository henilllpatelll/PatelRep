// Developer Harness V3 (D3.8) — durable TELEGRAM delivery worker over `notification_deliveries`. It owns all Telegram I/O; the engine never waits for it.
//
// Honest delivery semantics (Telegram has NO idempotency key, so exactly-once is impossible and is never claimed):
//   pending -> claimed (bounded batch, claim TTL) -> sending (send_started_at persisted BEFORE the call) -> sent | pending(retry) | failed | ambiguous
//   crash BEFORE the call        row is `claimed`/`pending`: nothing was sent, it is simply retried
//   crash / timeout DURING it    row is `sending` with no outcome: it can have been delivered -> `ambiguous`, never silently retried as if it had not
//   remote accepted, local ack lost   same as above: `ambiguous`
//   ambiguous                    re-sent AT MOST `maxAmbiguousResends` times, after a hold, with an explicit "may be a duplicate" line and the same #ev tag; then it stays `ambiguous`
//                                (visible on the dashboard as "possibly delivered"), never a loop and never a storm
//   429 / connect failure        definitely NOT processed: retried with capped, jittered back-off (429 honours retry_after and pauses the whole transport)
//   rejected (400/403/404)       permanent for that row; 401 means the token is dead: the transport PAUSES (rows stay pending), the owner is told on the dashboard
import { looksSensitive } from '../redact.mjs'
import { formatNotification } from './format.mjs'
import { classify } from './policy.mjs'
import { observeTransport } from '../observer.mjs'

export const DELIVERY_DEFAULTS = Object.freeze({ batch: 5, claimTtlMs: 60_000, sendTimeoutMs: 15_000, backoffBaseMs: 5_000, backoffCapMs: 15 * 60_000, maxAttempts: 8, maxAmbiguousResends: 1, ambiguousHoldMs: 2 * 60_000,
  ratePerMinute: 20, jitter: 0.2, rejectedPauseAfter: 3, rejectedPauseMs: 3600_000, authFailedPauseMs: 6 * 3600_000 })
const NEVER = 8_640_000_000_000_000
const SEV_RANK = "CASE severity WHEN 'incident' THEN 0 WHEN 'attention' THEN 1 WHEN 'milestone' THEN 2 ELSE 3 END"

const withTimeout = (p, ms) => new Promise((resolve) => {
  const t = setTimeout(() => resolve({ ok: false, kind: 'unknown_outcome', code: 'LOCAL.TIMEOUT' }), ms); t.unref?.()
  Promise.resolve(p).then((v) => { clearTimeout(t); resolve(v) }, () => { clearTimeout(t); resolve({ ok: false, kind: 'unknown_outcome', code: 'LOCAL.TRANSPORT_THREW' }) })
})

export class TelegramDelivery {
  constructor({ ledger, transport, chatId, cfg = {}, rng = Math.random }) {
    if (!Number.isSafeInteger(chatId)) throw new Error('DELIVERY.CHAT_ID_REQUIRED')
    Object.assign(this, { L: ledger, transport, chatId, rng, cfg: { ...DELIVERY_DEFAULTS, ...cfg } })
  }
  #set(id, from, to, f = {}) {
    const cols = Object.keys(f); const sets = ['state=?', 'updated_at=?', ...cols.map((c) => `${c}=?`)].join(',')
    return this.L.db.prepare(`UPDATE notification_deliveries SET ${sets} WHERE delivery_id=? AND state IN (${from.map(() => '?').join(',')})`).run(to, this.L.now(), ...cols.map((c) => f[c]), id, ...from).changes === 1
  }
  #backoff(attempts) { const d = Math.min(this.cfg.backoffCapMs, this.cfg.backoffBaseMs * 2 ** Math.max(0, attempts - 1)); return Math.round(d * (1 + this.cfg.jitter * this.rng())) }

  /** Controller start-up: nothing is `claimed` or `sending` any more in THIS process. `claimed` was never sent (back to pending); `sending` MAY have been (ambiguous). */
  recoverOnStart() {
    return this.L.tx(() => {
      const now = this.L.now()
      const claimed = this.L.db.prepare("UPDATE notification_deliveries SET state='pending', claim_expires_at=NULL, updated_at=? WHERE transport='telegram' AND state='claimed'").run(now).changes
      const sending = this.L.db.prepare("UPDATE notification_deliveries SET state='ambiguous', last_code='RESTART_DURING_SEND', next_attempt_at=?, updated_at=? WHERE transport='telegram' AND state='sending'").run(now + this.cfg.ambiguousHoldMs, now).changes
      return { claimed_requeued: claimed, sending_marked_ambiguous: sending }
    })
  }
  /** Same rule while running: a claim or a send that outlived its deadline (stalled I/O) is released, never left holding the pipeline. */
  reapExpired() {
    return this.L.tx(() => {
      const now = this.L.now()
      const claimed = this.L.db.prepare("UPDATE notification_deliveries SET state='pending', claim_expires_at=NULL, updated_at=? WHERE transport='telegram' AND state='claimed' AND claim_expires_at<=?").run(now, now).changes
      const sending = this.L.db.prepare("UPDATE notification_deliveries SET state='ambiguous', last_code='SEND_DEADLINE_EXCEEDED', next_attempt_at=?, updated_at=? WHERE transport='telegram' AND state='sending' AND claim_expires_at<=?").run(now + this.cfg.ambiguousHoldMs, now, now).changes
      return { claimed, sending }
    })
  }
  #promoteAmbiguous() {
    const now = this.L.now()
    return this.L.db.prepare("UPDATE notification_deliveries SET state='pending', ambiguous_resends=ambiguous_resends+1, last_code='RESEND_AFTER_AMBIGUOUS', next_attempt_at=?, updated_at=? WHERE transport='telegram' AND state='ambiguous' AND ambiguous_resends<? AND next_attempt_at<=?").run(now, now, this.cfg.maxAmbiguousResends, now).changes
  }
  #claim() {
    return this.L.tx(() => {
      const now = this.L.now(); const meta = (k) => Number(this.L.meta(k) ?? 0)
      if (meta('tg:paused_until') > now) return { rows: [], paused: true }
      const rows = this.L.db.prepare(`SELECT d.*, o.kind, o.task_id, o.payload_json FROM notification_deliveries d JOIN outbox o ON o.outbox_id=d.outbox_id WHERE d.transport='telegram' AND d.state='pending' AND d.next_attempt_at<=? ORDER BY ${SEV_RANK}, d.delivery_id LIMIT ?`).all(now, this.cfg.batch)
      for (const r of rows) this.L.db.prepare("UPDATE notification_deliveries SET state='claimed', attempts=attempts+1, claimed_at=?, claim_expires_at=?, updated_at=? WHERE delivery_id=?").run(now, now + this.cfg.claimTtlMs, now, r.delivery_id)
      return { rows, paused: false }
    })
  }
  #rateLimited() { const now = this.L.now(); return this.L.db.prepare("SELECT COUNT(*) c FROM notification_deliveries WHERE transport='telegram' AND send_started_at>?").get(now - 60_000).c >= this.cfg.ratePerMinute }

  /** One bounded pass. Never throws; every outcome is persisted before the next row is touched. */
  async tick() {
    const out = { sent: 0, retried: 0, ambiguous: 0, failed: 0, deferred: 0, paused: false, reaped: null, resent: 0 }
    try {
      out.reaped = this.reapExpired(); out.resent = this.#promoteAmbiguous()
      const { rows, paused } = this.#claim(); out.paused = paused
      for (const r of rows) await this.#deliver(r, out)
    } catch (e) { out.error = String(e.message).slice(0, 80) }
    return out
  }

  async #deliver(r, out) {
    const L = this.L; const id = r.delivery_id; const now = L.now()
    // a 429 / auth failure / rejection streak earlier in THIS batch pauses the transport: the rest of the batch goes back untouched (never sent, attempt not counted)
    if (Number(L.meta('tg:paused_until') ?? 0) > now) { L.db.prepare("UPDATE notification_deliveries SET state='pending', attempts=attempts-1, claim_expires_at=NULL, updated_at=? WHERE delivery_id=? AND state='claimed'").run(now, id); out.deferred += 1; return }
    let payload = {}; try { payload = JSON.parse(r.payload_json) } catch { payload = {} }
    const row = { outbox_id: r.outbox_id, kind: r.kind, task_id: r.task_id, payload }
    const text = formatNotification({ row, cls: { label: classify(row).label, severity: r.severity }, groupCount: r.group_count, resend: r.ambiguous_resends > 0 })
    if (looksSensitive(text)) { this.#set(id, ['claimed'], 'failed', { last_code: 'REDACTION_GUARD' }); out.failed += 1; return } // never send anything credential-shaped, whatever produced it
    if (this.#rateLimited()) { L.db.prepare("UPDATE notification_deliveries SET state='pending', attempts=attempts-1, claim_expires_at=NULL, next_attempt_at=?, updated_at=? WHERE delivery_id=? AND state='claimed'").run(now + 5_000, now, id); out.deferred += 1; return }
    // the intent to send is DURABLE before the call: a crash from here on is an ambiguous send, never a silent non-send
    if (!this.#set(id, ['claimed'], 'sending', { send_started_at: now, claim_expires_at: now + this.cfg.sendTimeoutMs + 5_000 })) return
    const res = await withTimeout(this.transport.sendMessage({ chat_id: this.chatId, text }), this.cfg.sendTimeoutMs)
    this.#apply(r, res, out)
  }
  #apply(r, res, out) {
    const L = this.L; const id = r.delivery_id; const now = L.now(); const attempts = r.attempts + 1
    const health = (ok, code) => { try { observeTransport(L, { ok, code, configured: true, now }) } catch { /* observation must never break delivery */ } }
    if (res?.ok === true) { this.#set(id, ['sending'], 'sent', { remote_ref: String(res.message_id ?? ''), last_code: null }); L.setMeta('tg:rejected_streak', 0); out.sent += 1; health(true, null); return }
    const code = String(res?.code ?? 'UNKNOWN').slice(0, 60)
    switch (res?.kind) {
      case 'rate_limited': { const wait = Math.max(1, res.retry_after ?? 5) * 1000; L.db.prepare("UPDATE notification_deliveries SET state='pending', attempts=attempts-1, next_attempt_at=?, last_code='RATE_LIMITED', send_started_at=NULL, updated_at=? WHERE delivery_id=? AND state='sending'").run(now + wait, now, id)
        L.setMeta('tg:paused_until', now + wait); out.retried += 1; health(false, 'RATE_LIMITED'); return }
      case 'not_sent': {
        if (attempts >= this.cfg.maxAttempts) { this.#set(id, ['sending'], 'failed', { last_code: 'RETRIES_EXHAUSTED' }); out.failed += 1 }
        else { L.db.prepare("UPDATE notification_deliveries SET state='pending', next_attempt_at=?, last_code=?, send_started_at=NULL, updated_at=? WHERE delivery_id=? AND state='sending'").run(now + this.#backoff(attempts), code, now, id); out.retried += 1 }
        health(false, code); return }
      case 'rejected': {
        this.#set(id, ['sending'], 'failed', { last_code: code }); out.failed += 1; health(false, code)
        if (code === 'HTTP.401') { L.setMeta('tg:paused_until', now + this.cfg.authFailedPauseMs); L.setMeta('tg:auth_failed', now) }
        else { const n = Number(L.meta('tg:rejected_streak') ?? 0) + 1; L.setMeta('tg:rejected_streak', n); if (n >= this.cfg.rejectedPauseAfter) L.setMeta('tg:paused_until', now + this.cfg.rejectedPauseMs) }
        return }
      default: {
        const finalAmbiguity = r.ambiguous_resends >= this.cfg.maxAmbiguousResends
        this.#set(id, ['sending'], 'ambiguous', { last_code: code, next_attempt_at: finalAmbiguity ? NEVER : now + this.cfg.ambiguousHoldMs }); out.ambiguous += 1; health(false, code)
      }
    }
  }

  /** What the dashboard shows about this transport (counts only; derived from the table). */
  status() {
    const L = this.L; const c = (s) => L.db.prepare("SELECT COUNT(*) c FROM notification_deliveries WHERE transport='telegram' AND state=?").get(s).c
    return { pending: c('pending'), claimed: c('claimed'), sending: c('sending'), sent: c('sent'), ambiguous: c('ambiguous'), failed: c('failed'), suppressed: c('suppressed'), paused_until: Number(L.meta('tg:paused_until') ?? 0) || null, auth_failed: !!L.meta('tg:auth_failed') }
  }
}
