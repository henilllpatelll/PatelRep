// Developer Harness V3 (D3.8) — SIMULATED Telegram. In-memory, scenario-driven, deterministic. NO network, NO bot token, NO real chat. It implements the normalized transport interface of
// ops/telegram/transport.mjs directly, with Telegram's semantics where they matter for correctness: updates stay queued until a LATER getUpdates offset confirms them (so a crash before
// the offset is saved re-delivers them), message ids are monotonic, and a send can be accepted-then-lost (the ambiguous case).
export const FAKE_TOKEN = '123456789:AAFAKEFAKEFAKEFAKEFAKEFAKEFAKEFAKE12'

export function createFakeTelegram({ clock = Date.now, ownerId = 1001, ownerChat = 1001 } = {}) {
  const s = { updates: [], forced: [], nextUpdate: 5000, nextMessage: 100, delivered: [], calls: [], injections: [], answered: [], pollWaits: 0 }
  const take = (op) => { const i = s.injections.findIndex((x) => x.op === op); return i >= 0 ? s.injections.splice(i, 1)[0] : null }
  const api = {
    state: s, ownerId, ownerChat,
    /** inject(op, mode, extra): applies ONCE to the next call of that op. send modes: rate_limit{retry_after} | timeout_after_accept | timeout_before | connect_fail | forbidden | unauthorized | http5xx | hang. poll modes: connect_fail | http5xx | rate_limit | hang | malformed */
    inject(op, mode, extra = {}) { s.injections.push({ op, mode, ...extra }); return api },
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
        if (inj?.mode === 'rate_limit') return { ok: false, kind: 'rate_limited', code: 'HTTP.429', retry_after: inj.retry_after ?? 3 }
        if (inj?.mode === 'connect_fail') return { ok: false, kind: 'not_sent', code: 'NET.ECONNREFUSED' }
        if (inj?.mode === 'forbidden') return { ok: false, kind: 'rejected', code: 'HTTP.403' }
        if (inj?.mode === 'unauthorized') return { ok: false, kind: 'rejected', code: 'HTTP.401' }
        if (inj?.mode === 'http5xx' || inj?.mode === 'timeout_before') return { ok: false, kind: 'unknown_outcome', code: inj.mode === 'http5xx' ? 'HTTP.502' : 'NET.TIMEOUT' }
        const m = { message_id: s.nextMessage++, chat_id, text, reply_markup: reply_markup ?? null, at: clock() }; s.delivered.push(m)
        if (inj?.mode === 'timeout_after_accept') return { ok: false, kind: 'unknown_outcome', code: 'NET.TIMEOUT' } // processed by "Telegram", reply lost: the AMBIGUOUS case
        return { ok: true, message_id: m.message_id }
      },
      async getUpdates({ offset = 0 }) {
        s.calls.push({ op: 'poll', offset, at: clock() }); const inj = take('poll'); s.pollWaits += 1
        if (inj?.mode === 'hang') return new Promise(() => {})
        if (inj?.mode === 'connect_fail') return { ok: false, kind: 'not_sent', code: 'NET.ECONNREFUSED' }
        if (inj?.mode === 'http5xx') return { ok: false, kind: 'not_sent', code: 'HTTP.502' }
        if (inj?.mode === 'rate_limit') return { ok: false, kind: 'rate_limited', code: 'HTTP.429', retry_after: inj.retry_after ?? 2 }
        // confirm (drop) everything below the offset, exactly as the real API does; keep copies so tests can REPLAY them
        s.confirmedCopies ??= new Map(); for (const u of s.updates) s.confirmedCopies.set(u.update_id, structuredClone(u))
        s.updates = s.updates.filter((u) => u.update_id >= offset)
        if (inj?.mode === 'malformed') return { ok: true, updates: [{ update_id: 'x' }, null, 7, { nope: 1 }], dropped: 0 }
        const out = [...structuredClone(s.updates), ...s.forced]; s.forced = []
        return { ok: true, updates: out, dropped: 0 }
      },
      async answerCallbackQuery({ callback_query_id, text }) { s.answered.push({ callback_query_id, text }); return { ok: true } },
    },
  }
  return api
}
