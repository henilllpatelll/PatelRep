// Developer Harness V3 (V3 activation WP-E2) — the OWNER NOTIFIER service handler (owner_notifier.send_notice), run in its OWN account (custody class `dh3-notifier`: the controller holds no secret, so the
// bot token lives only here). Telegram is a CARRIER (doc 63 §8):
//   * the text must be EXACTLY what live/escalation.mjs staticNotice would build (re-derived and compared here; a free-text, simulated, link-carrying or altered notice is refused before any request);
//   * one fixed, positive numeric owner chat id from this account's configuration (never from the request); no parse mode (plain text), link previews off, bounded length;
//   * the bot token is read from this account's key file per send (it appears only in the request URL path, never in an error, a log or an answer);
//   * `delivered: true` only when Telegram confirms the message in THAT chat; a repeated `dedupe_key` already delivered in this process is not sent twice.
import { readFileSync, statSync } from 'node:fs'
import path from 'node:path'
import { NOTICE_MAX_BYTES, staticNotice } from '../../orchestrator/live/escalation.mjs'
import { readBounded } from '../github/github-client.mjs'

export const TELEGRAM_API = 'https://api.telegram.org'
const BOT_TOKEN = /^[0-9]{5,20}:[A-Za-z0-9_-]{30,64}$/
const ID = /^[A-Za-z0-9_.:-]{1,80}$/
const plain = (x) => x !== null && typeof x === 'object' && !Array.isArray(x) && Object.getPrototypeOf(x) === Object.prototype
const fail = (code, extra = {}) => Object.assign(new Error(code), { code, ...extra })

/** Re-derives the notice row from `text` and accepts it only if staticNotice(row) reproduces it byte for byte (live notices only). @returns {boolean} */
export function isStaticNotice(text) {
  if (typeof text !== 'string' || text.length === 0 || Buffer.byteLength(text) > NOTICE_MAX_BYTES) return false
  const lines = text.split('\n'); const m = /^PatelRep Developer Harness V3: ([a-z][a-z0-9 ]{0,39})$/.exec(lines[0] ?? ''); if (!m) return false
  const row = { kind: m[1].replace(/ /g, '_'), payload: {} }
  for (const l of lines.slice(1)) {
    let x
    if ((x = /^Task ([A-Za-z0-9_.:-]{1,80})$/.exec(l))) row.task_id = x[1]
    else if ((x = /^Codes: (.+)$/.exec(l))) row.payload.codes = x[1].split(', ')
    else if ((x = /^#ev([0-9]{1,15})$/.exec(l))) row.outbox_id = Number(x[1])
  }
  try { return staticNotice(row, { live: true }) === text } catch { return false }
}

/**
 * @param {{botTokenFile:string, chatId:number, fetchImpl?:Function, readSecret?:(f:string)=>Buffer, timeoutMs?:number, maxDedupe?:number}} o
 * @returns {{owner_notifier:{send_notice:Function}}} handlers for createAccountService({role:'notifier'})
 */
export function createNotifierHandlers({ botTokenFile, chatId, fetchImpl = globalThis.fetch, readSecret = null, timeoutMs = 15_000, maxDedupe = 500 }) {
  if (typeof botTokenFile !== 'string' || !path.isAbsolute(botTokenFile)) throw fail('NOTIFIER.TOKEN_FILE_NOT_CONFIGURED')
  if (!Number.isSafeInteger(chatId) || chatId < 1) throw fail('NOTIFIER.OWNER_CHAT_NOT_CONFIGURED') // a private chat with the owner (positive id); never a group or channel
  if (typeof fetchImpl !== 'function') throw fail('NOTIFIER.NOT_CONFIGURED')
  const read = readSecret ?? ((f) => { const st = statSync(f); if (!st.isFile() || st.size > 256) throw fail('NOTIFIER.TOKEN_UNREADABLE'); return readFileSync(f) })
  const delivered = new Set()
  return Object.freeze({ owner_notifier: Object.freeze({
    async send_notice(a, { signal } = {}) {
      if (!plain(a) || Object.keys(a).sort().join() !== 'dedupe_key,text' || !(a.dedupe_key === null || (typeof a.dedupe_key === 'string' && ID.test(a.dedupe_key)))) throw fail('NOTIFIER.ARGS_REFUSED', { certain: true })
      if (!isStaticNotice(a.text)) throw fail('NOTIFIER.NOTICE_NOT_STATIC', { certain: true }) // only the controller's static notice, byte for byte
      if (a.dedupe_key && delivered.has(a.dedupe_key)) return { status: 200, body: { delivered: true } }
      let token; try { token = read(botTokenFile).toString('utf8').trim() } catch { throw fail('NOTIFIER.TOKEN_UNREADABLE', { certain: true }) }
      if (!BOT_TOKEN.test(token)) throw fail('NOTIFIER.TOKEN_UNREADABLE', { certain: true })
      const sig = signal ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs)
      let res
      try { res = await fetchImpl(`${TELEGRAM_API}/bot${token}/sendMessage`, { method: 'POST', redirect: 'error', signal: sig, headers: { 'content-type': 'application/json' }, body: JSON.stringify({ chat_id: chatId, text: a.text, link_preview_options: { is_disabled: true } }) }) } catch { throw fail('NOTIFIER.TRANSPORT_FAILED') }
      finally { token = null }
      let j = null; try { j = JSON.parse(await readBounded(res, 64 * 1024)) } catch { j = null }
      if (res.status === 429) { const after = Number(j?.parameters?.retry_after); throw fail('NOTIFIER.RATE_LIMITED', { certain: true, ...(Number.isFinite(after) && after >= 0 ? { reset_at: Date.now() + Math.ceil(after) * 1000 } : {}) }) }
      if (res.status !== 200 || j?.ok !== true) return { status: 200, body: { delivered: false } } // Telegram did not confirm: the outbox retries
      const ok = j.result?.chat?.id === chatId && Number.isSafeInteger(j.result?.message_id)
      if (ok && a.dedupe_key) { delivered.add(a.dedupe_key); while (delivered.size > maxDedupe) delivered.delete(delivered.values().next().value) }
      return { status: 200, body: { delivered: ok } }
    },
  }) })
}
