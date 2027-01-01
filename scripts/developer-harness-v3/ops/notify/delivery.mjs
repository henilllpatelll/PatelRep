// Developer Harness V3 (D3.8) — durable TELEGRAM delivery worker over `notification_deliveries`. It owns all Telegram I/O; the engine never waits for it.
//
// Honest delivery semantics (Telegram has NO idempotency key, so exactly-once is impossible and is never claimed):
//   pending -> claimed (bounded batch, claim TTL) -> sending (send_started_at persisted BEFORE the call) -> sent | pending(retry) | parked | ambiguous | undeliverable
//   crash BEFORE the call        row is `claimed`/`pending`: nothing was sent, it is simply retried
//   crash / timeout DURING it    row is `sending` with no outcome: it can have been delivered -> `ambiguous`, never silently retried as if it had not
//   remote accepted, local ack lost   same as above: `ambiguous`
//   ambiguous                    re-sent AT MOST `maxAmbiguousResends` times, after a hold, with an explicit "may be a duplicate" line and the same #ev tag; then it stays `ambiguous` ("possibly delivered",
//                                shown as such on the dashboard) and is LISTED in a recovery summary — never blindly re-sent forever, never silently forgotten
//
// D3.8 remediation (C-H1): every outcome is classified, and the TRANSPORT (not the row) carries the outage state, durably (ops/notify/health.mjs, table transport_health):
//   confirmed delivery              sent
//   rate limited (429)              NOT processed, NOT an attempt, NOT a failure: the transport pauses until retry_after
//   transient (connect / 5xx / timeout)   capped exponential back-off; `maxAttempts` consecutive failures (or the outage window) declare the transport DOWN: rows become `parked` (no attempts consumed) and a bounded
//                                   getMe probe schedule takes over; probe ok -> half_open (ONE trial send) -> first confirmed send -> healthy -> bounded severity-ordered recovery + ONE summary (recovery.mjs)
//   authentication (401)            transport auth_failed: rows parked, getMe probe at a low flat frequency
//   configuration (403 / 404)       transport config_rejected: rows parked, getMe probe, then ONE real half-open send decides
//   permanent content rejection (400)  that row only: ONE minimal fixed-text fallback notice (event id + kind label + "see the dashboard"), then, if that is rejected too, `undeliverable` — a persistent,
//                                   ACTIONABLE status on the dashboard; an unchanged invalid request is never retried
import { activationLabel } from '../../orchestrator/milestone-state.mjs'
import { looksSensitive } from '../redact.mjs'
import { formatNotification, formatMinimalNotice } from './format.mjs'
import { classify, SUMMARY_JOBS } from './policy.mjs'
import { observeTransport } from '../observer.mjs'
import { HEALTH_DEFAULTS, DOWNISH, readHealth, usable, noteSuccess, noteTransient, noteRateLimit, noteConfig, noteProbe, recoverHealthOnStart } from './health.mjs'
import { parkPending, recoverStep, unparkTrial, surfaceUnconfirmed } from './recovery.mjs'
import { recoverySummaryText, stormSummaryText } from './summary.mjs'

export const DELIVERY_DEFAULTS = Object.freeze({ batch: 5, claimTtlMs: 60_000, sendTimeoutMs: 15_000, backoffBaseMs: 5_000, backoffCapMs: 15 * 60_000, maxAttempts: 8, maxAmbiguousResends: 1, ambiguousHoldMs: 2 * 60_000,
  ratePerMinute: 20, jitter: 0.2, rejectedPauseAfter: 3, probeTimeoutMs: 10_000, ...HEALTH_DEFAULTS, unparkBatch: 5, staleRoutineMs: 6 * 3600_000, ambiguousSurfaceAfterMs: 10 * 60_000, unconfirmedRemindMs: 24 * 3600_000, summaryRetryAfterLostMs: 24 * 3600_000 })
const NEVER = 8_640_000_000_000_000
const SEV_RANK = "CASE severity WHEN 'incident' THEN 0 WHEN 'attention' THEN 1 WHEN 'milestone' THEN 2 ELSE 3 END"
/** S-I4: only a short code-shaped string ever leaves this module (a transport could return anything; raw exception text and free text never reach a row, a summary or a dashboard). */
export const safeCode = (x) => (typeof x === 'string' && /^[A-Za-z0-9_.:-]{1,60}$/.test(x) ? x : 'UNKNOWN')

// REFERENCED on purpose (D3.8 CI-1): this deadline is the only work that can settle an awaited hung operation; an unref'd timer lets Node 22 end the process/test with the await still pending. Cleared the moment the operation settles, so it never outlives it.
const withTimeout = (p, ms) => new Promise((resolve) => {
  const t = setTimeout(() => resolve({ ok: false, kind: 'unknown_outcome', code: 'LOCAL.TIMEOUT' }), ms)
  Promise.resolve(p).then((v) => { clearTimeout(t); resolve(v) }, () => { clearTimeout(t); resolve({ ok: false, kind: 'unknown_outcome', code: 'LOCAL.TRANSPORT_THREW' }) })
})

export class TelegramDelivery {
  /** `activation`: the controller's activation source (doc 94); every notice says what is active when it is SENT. Without one: inactive. */
  constructor({ ledger, transport, chatId, cfg = {}, rng = Math.random, activation = null }) {
    if (!Number.isSafeInteger(chatId)) throw new Error('DELIVERY.CHAT_ID_REQUIRED')
    Object.assign(this, { L: ledger, transport, chatId, rng, activation, cfg: { ...DELIVERY_DEFAULTS, ...cfg } })
  }
  #set(id, from, to, f = {}) {
    const cols = Object.keys(f); const sets = ['state=?', 'updated_at=?', ...cols.map((c) => `${c}=?`)].join(',')
    return this.L.db.prepare(`UPDATE notification_deliveries SET ${sets} WHERE delivery_id=? AND state IN (${from.map(() => '?').join(',')})`).run(to, this.L.now(), ...cols.map((c) => f[c]), id, ...from).changes === 1
  }
  #jitter() { return this.cfg.jitter * this.rng() }
  #backoff(attempts) { const d = Math.min(this.cfg.backoffCapMs, this.cfg.backoffBaseMs * 2 ** Math.max(0, attempts - 1)); return Math.round(d * (1 + this.#jitter())) }
  #healthCfg() { const { probeBaseMs, probeCapMs, authProbeMs, outageWindowMs } = this.cfg; return { probeBaseMs, probeCapMs, authProbeMs, outageWindowMs } }

  /** Controller start-up: nothing is `claimed` or `sending` any more in THIS process. `claimed` was never sent (back to pending); `sending` MAY have been (ambiguous). A half-open trial that was in flight is not known to have
   *  failed or succeeded: the transport goes back to `down` and is re-probed (bounded). `parked` rows and the probe schedule are durable and untouched. */
  recoverOnStart() {
    return this.L.tx(() => {
      const now = this.L.now()
      const claimed = this.L.db.prepare("UPDATE notification_deliveries SET state='pending', claim_expires_at=NULL, updated_at=? WHERE transport='telegram' AND state='claimed'").run(now).changes
      const sending = this.L.db.prepare("UPDATE notification_deliveries SET state='ambiguous', last_code='RESTART_DURING_SEND', next_attempt_at=?, updated_at=? WHERE transport='telegram' AND state='sending'").run(now + this.cfg.ambiguousHoldMs, now).changes
      recoverHealthOnStart(this.L, now)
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
  /** An ambiguous row is re-sent after its hold, within its budget, and ONLY while the transport can take a normal send (never into an outage, never as a half-open trial). */
  #promoteAmbiguous(h) {
    const now = this.L.now(); if (h.state === 'half_open' || !usable(h, now)) return 0
    return this.L.db.prepare("UPDATE notification_deliveries SET state='pending', ambiguous_resends=ambiguous_resends+1, last_code='RESEND_AFTER_AMBIGUOUS', next_attempt_at=?, updated_at=? WHERE transport='telegram' AND state='ambiguous' AND ambiguous_resends<? AND next_attempt_at<=?").run(now, now, this.cfg.maxAmbiguousResends, now).changes
  }
  #claim(limit) {
    return this.L.tx(() => {
      const now = this.L.now()
      const rows = this.L.db.prepare(`SELECT d.*, o.kind, o.task_id, o.payload_json FROM notification_deliveries d JOIN outbox o ON o.outbox_id=d.outbox_id WHERE d.transport='telegram' AND d.state='pending' AND d.next_attempt_at<=? ORDER BY ${SEV_RANK}, d.delivery_id LIMIT ?`).all(now, limit)
      for (const r of rows) this.L.db.prepare("UPDATE notification_deliveries SET state='claimed', attempts=attempts+1, claimed_at=?, claim_expires_at=?, updated_at=? WHERE delivery_id=?").run(now, now + this.cfg.claimTtlMs, now, r.delivery_id)
      return rows
    })
  }
  #rateLimited() { const now = this.L.now(); return this.L.db.prepare("SELECT COUNT(*) c FROM notification_deliveries WHERE transport='telegram' AND send_started_at>?").get(now - 60_000).c >= this.cfg.ratePerMinute }
  #observe(ok, code) { try { observeTransport(this.L, { ok, code, configured: true, now: this.L.now() }) } catch { /* observation must never break delivery */ } }

  /** One bounded pass. Never throws; every outcome is persisted before the next row is touched. */
  async tick() {
    const out = { sent: 0, retried: 0, ambiguous: 0, failed: 0, deferred: 0, parked: 0, undeliverable: 0, fallback: 0, probes: 0, unparked: 0, folded: 0, paused: false, reaped: null, resent: 0, transport: null }
    try {
      const L = this.L; out.reaped = this.reapExpired()
      let h = readHealth(L)
      if (DOWNISH.includes(h.state)) { // down / unauthorized / misconfigured: nothing goes out; whatever is waiting is parked; a bounded getMe probe decides when to try again
        out.parked += parkPending(L, L.now())
        if (!Number.isFinite(h.next_probe_at) || L.now() >= h.next_probe_at) { await this.#probe(out); h = readHealth(L) }
      }
      // a DEGRADED transport with nothing left to send (every row ambiguous / parked) would never be touched again: a bounded getMe probe on its schedule keeps outage detection and recovery alive
      if (h.state === 'degraded' && Number.isFinite(h.next_probe_at) && L.now() >= h.next_probe_at && !this.#sendable()) { await this.#probeDegraded(out); h = readHealth(L) }
      out.transport = h.state
      if (!usable(h, L.now())) { out.paused = true; return out }
      if (h.state === 'half_open' && unparkTrial(L, L.now()) === 0 && L.db.prepare("SELECT COUNT(*) c FROM notification_deliveries WHERE transport='telegram' AND state IN ('pending','claimed','sending')").get().c === 0) {
        // nothing is waiting to be the trial send (every outstanding row is `ambiguous` and must not be re-sent blindly): a successful probe is the evidence, the recovery summary raises the first real send
        noteSuccess(L, L.now()); h = readHealth(L); out.transport = h.state }
      if (h.state !== 'half_open') { // (half-open: the claim below takes exactly ONE row, the trial)
        const rec = recoverStep(L, this.cfg, h, L.now()); out.unparked = rec.unparked; out.folded = rec.folded
        if (h.state === 'healthy') surfaceUnconfirmed(L, this.cfg, L.now()) // never into an outage
        out.resent = this.#promoteAmbiguous(h)
      }
      for (const r of this.#claim(h.state === 'half_open' ? 1 : this.cfg.batch)) await this.#deliver(r, out)
      out.transport = readHealth(L).state
    } catch { out.error = 'DELIVERY.TICK_FAILED' } // a fixed code: never raw exception text (S-I4)
    return out
  }

  /** A bounded, side-effect-free credential / liveness probe (getMe). It is NOT a send: its failure never makes anything "possibly delivered". */
  async #probe(out) {
    const L = this.L; out.probes += 1; const jitter = this.#jitter()
    const res = typeof this.transport.getMe === 'function' ? await withTimeout(this.transport.getMe({ timeoutMs: this.cfg.probeTimeoutMs }), this.cfg.probeTimeoutMs) : { ok: true }
    const now = L.now(); const code = safeCode(res?.code)
    if (res?.ok === true) return noteProbe(L, 'ok', null, now)
    if (res?.kind === 'rate_limited') return noteProbe(L, 'rate_limited', 'HTTP.429', now, { waitMs: Math.max(1, res.retry_after ?? 5) * 1000 })
    if (res?.kind === 'rejected') return noteProbe(L, code === 'HTTP.401' ? 'auth' : 'config', code, now, { cfg: this.#healthCfg(), jitter })
    return noteProbe(L, 'transient', code, now, { cfg: this.#healthCfg(), jitter })
  }

  /** Is any row due for a real send right now (a pending row, or an ambiguous one whose hold is over and whose re-send budget remains)? Then that send is the probe. */
  #sendable() {
    const now = this.L.now(); const q = (sql, ...a) => this.L.db.prepare(sql).get(...a).c
    return q("SELECT COUNT(*) c FROM notification_deliveries WHERE transport='telegram' AND state='pending' AND next_attempt_at<=?", now) + q("SELECT COUNT(*) c FROM notification_deliveries WHERE transport='telegram' AND state='ambiguous' AND ambiguous_resends<? AND next_attempt_at<=?", this.cfg.maxAmbiguousResends, now) > 0
  }
  async #probeDegraded(out) {
    const L = this.L; out.probes += 1; const jitter = this.#jitter()
    const res = typeof this.transport.getMe === 'function' ? await withTimeout(this.transport.getMe({ timeoutMs: this.cfg.probeTimeoutMs }), this.cfg.probeTimeoutMs) : { ok: true }
    const now = L.now(); const code = safeCode(res?.code)
    if (res?.ok === true) { noteSuccess(L, now); this.#observe(true, null); return }
    if (res?.kind === 'rate_limited') return noteRateLimit(L, now, Math.max(1, res.retry_after ?? 5) * 1000)
    if (res?.kind === 'rejected') return noteConfig(L, code === 'HTTP.401' ? 'auth_failed' : 'config_rejected', code, now, { cfg: this.#healthCfg(), jitter })
    this.#observe(false, code); const t = noteTransient(L, code, now, { maxAttempts: this.cfg.maxAttempts, pauseMs: this.#backoff(readHealth(L).consecutive_failures + 1), jitter, cfg: this.#healthCfg() })
    if (t.down) parkPending(L, now)
  }

  #text(r, fresh) {
    const payload = (() => { try { return JSON.parse(r.payload_json) } catch { return {} } })(); const row = { outbox_id: r.outbox_id, kind: r.kind, task_id: r.task_id, payload }; const label = activationLabel(this.activation)
    if (fresh.fallback_level === 1) return formatMinimalNotice({ row, label })
    if (row.kind === 'maintenance_alert' && SUMMARY_JOBS.includes(payload.job)) { const d = { delivery_id: r.delivery_id, outbox_id: r.outbox_id, payload }; return payload.job === 'notification_recovery' ? recoverySummaryText(this.L, d, this.L.now(), label) : stormSummaryText(this.L, d, this.L.now(), label) }
    return formatNotification({ row, cls: { label: classify(row).label, severity: r.severity }, groupCount: fresh.group_count, resend: fresh.ambiguous_resends > 0, label })
  }

  async #deliver(r, out) {
    const L = this.L; const id = r.delivery_id; const now = L.now()
    const fresh = L.db.prepare('SELECT state, group_count, fallback_level, ambiguous_resends FROM notification_deliveries WHERE delivery_id=?').get(id)
    if (fresh.state !== 'claimed') return // the transport was declared down earlier in this batch and the row was parked
    // a pause (429 / back-off) or an outage declared earlier in THIS batch: the rest of the batch goes back untouched (never sent, attempt not counted)
    if (!usable(readHealth(L), now)) { L.db.prepare("UPDATE notification_deliveries SET state='pending', attempts=attempts-1, claim_expires_at=NULL, updated_at=? WHERE delivery_id=? AND state='claimed'").run(now, id); out.deferred += 1; return }
    const text = this.#text(r, fresh)
    if (looksSensitive(text)) { this.#rejectedContent(r, 'REDACTION_GUARD', out); return } // never send anything credential-shaped, whatever produced it: only the fixed minimal notice may follow
    if (this.#rateLimited()) { L.db.prepare("UPDATE notification_deliveries SET state='pending', attempts=attempts-1, claim_expires_at=NULL, next_attempt_at=?, updated_at=? WHERE delivery_id=? AND state='claimed'").run(now + 5_000, now, id); out.deferred += 1; return }
    // the intent to send is DURABLE before the call: a crash from here on is an ambiguous send, never a silent non-send
    if (!this.#set(id, ['claimed'], 'sending', { send_started_at: now, claim_expires_at: now + this.cfg.sendTimeoutMs + 5_000 })) return
    const res = await withTimeout(this.transport.sendMessage({ chat_id: this.chatId, text }), this.cfg.sendTimeoutMs)
    this.#apply({ ...r, fallback_level: fresh.fallback_level, ambiguous_resends: fresh.ambiguous_resends }, res, out)
  }

  /** A permanent rejection of THIS row's content: one minimal fixed-text fallback, then `undeliverable` (never the same invalid request again). */
  #rejectedContent(r, code, out) {
    const L = this.L; const now = L.now(); const id = r.delivery_id
    if (r.fallback_level === 0 || r.fallback_level === undefined) { L.db.prepare("UPDATE notification_deliveries SET state='pending', fallback_level=1, attempts=0, next_attempt_at=?, last_code=?, first_failure_at=COALESCE(first_failure_at,?), send_started_at=NULL, claim_expires_at=NULL, updated_at=? WHERE delivery_id=? AND state IN ('claimed','sending')").run(now, code, now, now, id); out.fallback += 1 }
    else { this.#set(id, ['claimed', 'sending'], 'undeliverable', { last_code: code, first_failure_at: r.first_failure_at ?? now }); out.undeliverable += 1 }
  }

  #apply(r, res, out) {
    const L = this.L; const id = r.delivery_id; const now = L.now(); const attempts = r.attempts + 1; const code = safeCode(res?.code)
    if (res?.ok === true) {
      this.#set(id, ['sending'], 'sent', { remote_ref: String(res.message_id ?? '').replace(/[^0-9]/g, '').slice(0, 20), last_code: null }); L.setMeta('tg:rejected_streak', 0); out.sent += 1; noteSuccess(L, now); this.#observe(true, null); return
    }
    switch (res?.kind) {
      case 'rate_limited': { // definitely NOT processed: not an attempt, not a failure; the whole transport waits
        const wait = Math.max(1, Number.isFinite(res.retry_after) ? res.retry_after : 5) * 1000
        L.db.prepare("UPDATE notification_deliveries SET state='pending', attempts=attempts-1, next_attempt_at=?, last_code='RATE_LIMITED', send_started_at=NULL, updated_at=? WHERE delivery_id=? AND state='sending'").run(now + wait, now, id)
        noteRateLimit(L, now, wait); out.retried += 1; this.#observe(false, 'RATE_LIMITED'); return }
      case 'not_sent': return this.#transient(r, code, attempts, out, false)
      case 'rejected': {
        this.#observe(false, code)
        if (code === 'HTTP.401' || code === 'HTTP.403' || code === 'HTTP.404') { // the CONFIGURATION is wrong, not this message: park everything and probe at a low frequency
          this.#parkRow(id, code); noteConfig(L, code === 'HTTP.401' ? 'auth_failed' : 'config_rejected', code, now, { cfg: this.#healthCfg(), jitter: this.#jitter() }); out.parked += 1 + parkPending(L, now); return }
        // 400 (and any other permanent rejection): this row's CONTENT. A rejected MINIMAL notice repeatedly means the chat / configuration is the problem, not any one message.
        const streak = Number(L.meta('tg:rejected_streak') ?? 0) + (r.fallback_level === 1 ? 1 : 0); L.setMeta('tg:rejected_streak', streak)
        this.#rejectedContent(r, code, out)
        if (streak >= this.cfg.rejectedPauseAfter) { noteConfig(L, 'config_rejected', code, now, { cfg: this.#healthCfg(), jitter: this.#jitter() }); L.setMeta('tg:rejected_streak', 0); out.parked += parkPending(L, now) }
        return }
      default: return this.#transient(r, code, attempts, out, true)
    }
  }
  #parkRow(id, code) { const now = this.L.now(); this.L.db.prepare("UPDATE notification_deliveries SET state='parked', parked_at=?, attempts=0, first_failure_at=COALESCE(first_failure_at,?), last_code=?, send_started_at=NULL, claim_expires_at=NULL, surfaced_in=NULL, updated_at=? WHERE delivery_id=? AND state='sending'").run(now, now, code, now, id) }

  /** Connect failure (`not_sent`, definitely not processed) or unknown outcome (`ambiguous`: it MAY have been delivered). Both are evidence the transport is struggling. */
  #transient(r, code, attempts, out, ambiguous) {
    const L = this.L; const id = r.delivery_id; const now = L.now(); this.#observe(false, code)
    const t = noteTransient(L, code, now, { maxAttempts: this.cfg.maxAttempts, pauseMs: this.#backoff(readHealth(L).consecutive_failures + 1), jitter: this.#jitter(), cfg: this.#healthCfg() })
    if (ambiguous) { const finalAmbiguity = r.ambiguous_resends >= this.cfg.maxAmbiguousResends // an ambiguous row is never parked: it may be on the owner's phone already
      this.#set(id, ['sending'], 'ambiguous', { last_code: code, next_attempt_at: finalAmbiguity ? NEVER : now + this.cfg.ambiguousHoldMs, first_failure_at: r.first_failure_at ?? now }); out.ambiguous += 1 }
    else if (t.down) { this.#parkRow(id, code); out.parked += 1 }
    else if (attempts >= this.cfg.maxAttempts) { this.#rejectedContent({ ...r, attempts }, 'RETRIES_EXHAUSTED', out) } // a poison row on a transport that otherwise works: the minimal notice, then undeliverable — bounded
    else { L.db.prepare("UPDATE notification_deliveries SET state='pending', next_attempt_at=?, last_code=?, send_started_at=NULL, first_failure_at=COALESCE(first_failure_at,?), updated_at=? WHERE delivery_id=? AND state='sending'").run(now + this.#backoff(attempts), code, now, now, id); out.retried += 1 }
    if (t.down) out.parked += parkPending(L, now)
  }

  /** What the dashboard shows about this transport (counts only; derived from the tables). */
  status() {
    const L = this.L; const c = (s) => L.db.prepare("SELECT COUNT(*) c FROM notification_deliveries WHERE transport='telegram' AND state=?").get(s).c; const h = readHealth(L)
    return { pending: c('pending'), claimed: c('claimed'), sending: c('sending'), sent: c('sent'), ambiguous: c('ambiguous'), failed: c('failed'), suppressed: c('suppressed'), parked: c('parked'), undeliverable: c('undeliverable'),
      transport: h.state, since: h.since, next_probe_at: h.next_probe_at ?? null, paused_until: (Number.isFinite(h.paused_until) ? h.paused_until : DOWNISH.includes(h.state) ? h.next_probe_at : null) || null, auth_failed: h.state === 'auth_failed' }
  }
}
