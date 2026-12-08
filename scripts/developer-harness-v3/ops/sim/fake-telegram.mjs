// Developer Harness V3 (D3.8) — SIMULATED Telegram. In-memory, scenario-driven, deterministic. NO network, NO bot token, NO real chat. It implements the normalized transport interface of
// ops/telegram/transport.mjs directly, with Telegram's semantics where they matter for correctness: updates stay queued until a LATER getUpdates offset confirms them (so a crash before
// the offset is saved re-delivers them), message ids are monotonic, and a send can be accepted-then-lost (the ambiguous case).
export const FAKE_TOKEN = '123456789:AAFAKEFAKEFAKEFAKEFAKEFAKEFAKEFAKE12'

export function createFakeTelegram({ clock = Date.now, ownerId = 1001, ownerChat = 1001 } = {}) {
  const s = { updates: [], forced: [], nextUpdate: 5000, nextMessage: 100, delivered: [], calls: [], injections: [], answered: [], pollWaits: 0, outages: [], faultLog: [] }
  // a scripted fault for this call: the next queued one-shot injection for the op, else an OUTAGE WINDOW covering the fixture clock (windows are tied to `clock`, so a 40-minute or multi-day outage is just two numbers)
  const take = (op) => {
    const i = s.injections.findIndex((x) => x.op === op); if (i >= 0) { const x = s.injections.splice(i, 1)[0]; s.faultLog.push({ op, mode: x.mode, at: clock() }); return x }
    const t = clock(); const w = s.outages.find((o) => t >= o.from && t < o.until && o.ops.includes(op)); if (w) { s.faultLog.push({ op, mode: w.mode, at: t, outage: true }); return { op, mode: w.mode, retry_after: w.retry_after } }
    return null
  }
  // the NORMALIZED failure each scripted mode produces (what ops/telegram/transport.mjs would return); `isSend` selects the ambiguity rules exactly like the real transport
  const failure = (inj, isSend) => {
    switch (inj?.mode) {
      case 'rate_limit': return { ok: false, kind: 'rate_limited', code: 'HTTP.429', retry_after: inj.retry_after ?? 3 }
      case 'connect_fail': return { ok: false, kind: 'not_sent', code: 'NET.ECONNREFUSED' }
      case 'bad_request': return { ok: false, kind: 'rejected', code: 'HTTP.400' }
      case 'unauthorized': return { ok: false, kind: 'rejected', code: 'HTTP.401' }
      case 'forbidden': return { ok: false, kind: 'rejected', code: 'HTTP.403' }
      case 'not_found': return { ok: false, kind: 'rejected', code: 'HTTP.404' }
      case 'http5xx': return { ok: false, kind: isSend ? 'unknown_outcome' : 'not_sent', code: 'HTTP.502' }
      case 'timeout_before': case 'timeout': return { ok: false, kind: isSend ? 'unknown_outcome' : 'not_sent', code: 'NET.TIMEOUT' }
      default: return null
    }
  }
  const api = {
    state: s, ownerId, ownerChat,
    /** inject(op, mode, extra): applies ONCE to the next call of that op (extra.times = n queues n of them). ops: 'send' | 'poll' | 'getme'.
     *  send modes: rate_limit{retry_after} | timeout_after_accept (delivered, reply lost) | timeout_before | connect_fail | bad_request(400) | unauthorized(401) | forbidden(403) | not_found(404) | http5xx(502) | hang.
     *  poll / getme modes: connect_fail | http5xx | timeout | rate_limit | unauthorized | forbidden | not_found | hang (| malformed for poll). A getMe with no injection succeeds. */
    inject(op, mode, extra = {}) { const { times = 1, ...rest } = extra; for (let i = 0; i < times; i += 1) s.injections.push({ op, mode, ...rest }); return api },
    /** outage(from, until, { mode, ops, retry_after }): every call of the given ops whose fixture-clock time falls in [from, until) fails with `mode` (default http5xx on send+getme+poll). Queued one-shot injections win over a window. */
    outage(from, until, { mode = 'http5xx', ops = ['send', 'getme', 'poll'], retry_after } = {}) { s.outages.push({ from, until, mode, ops, retry_after }); return api },
    clearFaults() { s.injections.length = 0; s.outages.length = 0; return api },
    pushUpdate(u) { const id = s.nextUpdate; s.nextUpdate += 1; s.updates.push({ update_id: id, ...u }); return id },
    message({ text, from = { id: ownerId, is_bot: false, first_name: 'Owner', username: 'owner' }, chat = { id: ownerChat, type: 'private' }, extra = {} }) { return api.pushUpdate({ message: { message_id: s.nextMessage++, date: Math.floor(clock() / 1000), from, chat, text, ...extra } }) },
    callback({ data, from = { id: ownerId, is_bot: false }, chat = { id: ownerChat, type: 'private' }, messageId = 1 }) { return api.pushUpdate({ callback_query: { id: `cb-${s.nextUpdate}`, from, data, message: { message_id: messageId, chat } } }) },
    /** A REPLAY: the next poll returns this update (same update_id, optionally altered content) even though the offset already confirmed it — what a relay, a proxy or an attacker could inject. */
    replay(updateId, mutate = (u) => u) { const u = s.confirmedCopies?.get(updateId) ?? s.updates.find((x) => x.update_id === updateId); if (!u) throw new Error('no such update'); s.forced.push(mutate(structuredClone(u))) },
    /** Deliver an arbitrary raw update on the next poll regardless of the offset (e.g. an id BELOW it). */
    deliverRaw(u) { s.forced.push(structuredClone(u)) },
    sentTexts: () => s.delivered.map((d) => d.text),
    transport: {
      kind: 'fake-telegram',
      async sendMessage({ chat_id, text, reply_markup }) {
        s.calls.push({ op: 'send', chat_id, text, at: clock() }); const inj = take('send')
        if (inj?.mode === 'hang') return new Promise(() => {})
        const f = failure(inj, true); if (f) return f
        const m = { message_id: s.nextMessage++, chat_id, text, reply_markup: reply_markup ?? null, at: clock() }; s.delivered.push(m)
        if (inj?.mode === 'timeout_after_accept') return { ok: false, kind: 'unknown_outcome', code: 'NET.TIMEOUT' } // processed by "Telegram", reply lost: the AMBIGUOUS case
        return { ok: true, message_id: m.message_id }
      },
      async getUpdates({ offset = 0 }) {
        s.calls.push({ op: 'poll', offset, at: clock() }); const inj = take('poll'); s.pollWaits += 1
        if (inj?.mode === 'hang') return new Promise(() => {})
        const f = failure(inj, false); if (f) return f
        // confirm (drop) everything below the offset, exactly as the real API does; keep copies so tests can REPLAY them
        s.confirmedCopies ??= new Map(); for (const u of s.updates) s.confirmedCopies.set(u.update_id, structuredClone(u))
        s.updates = s.updates.filter((u) => u.update_id >= offset)
        if (inj?.mode === 'malformed') return { ok: true, updates: [{ update_id: 'x' }, null, 7, { nope: 1 }], dropped: 0 }
        const out = [...structuredClone(s.updates), ...s.forced]; s.forced = []
        return { ok: true, updates: out, dropped: 0 }
      },
      /** the cheap credential / liveness probe (not a send): succeeds unless a fault is scripted for 'getme' */
      async getMe() {
        s.calls.push({ op: 'getme', at: clock() }); const inj = take('getme')
        if (inj?.mode === 'hang') return new Promise(() => {})
        return failure(inj, false) ?? { ok: true }
      },
      async answerCallbackQuery({ callback_query_id, text }) { s.answered.push({ callback_query_id, text }); return { ok: true } },
    },
  }
  return api
}
