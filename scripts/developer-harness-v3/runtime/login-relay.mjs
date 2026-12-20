// Developer Harness V3 (D3.3) — owner-login relay filters (pure). Security review S6.
//
// The owner's terminal shows output produced inside the (untrusted) VM. Before display it is stripped of every escape/control sequence (OSC 52
// clipboard writes, OSC 8 hyperlinks, cursor tricks), and every URL is checked: only the official subscription-login hosts are acceptable, and a
// URL asking for the Console API-key scope (a paid-API path) aborts the login. The pasted code goes straight from the owner's keyboard to ssh
// (stdin is inherited); the relay never reads it.
export const LOGIN_HOSTS = Object.freeze(['claude.ai', 'claude.com', 'platform.claude.com'])

/**
 * Remove everything the terminal could compose or hide: Unicode format characters (\p{Cf}: bidi controls, zero-width characters, BOM) and U+2028/U+2029, ESC-introduced sequences (CSI, OSC, DCS, …) and C0/C1
 * controls except \n, \r, \t; then every lone \r (one not followed by \n) becomes a line break. A lone carriage return would let the guest overwrite text already shown on the line, so what is CHECKED is exactly
 * what is DISPLAYED and no \r reaches the display except as part of \r\n. (A \r\n split across two chunks becomes two line breaks: an extra blank line, never a hidden one.)
 */
export function sanitizeTerminal(s) {
  return String(s)
    .replace(/[\p{Cf}\u2028\u2029]/gu, '')
    .replace(/\u001b\][\s\S]*?(\u0007|\u001b\\)/g, '') // OSC … BEL/ST
    .replace(/\u001b[P^_X][\s\S]*?\u001b\\/g, '') // DCS/PM/APC/SOS … ST
    .replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, '') // CSI
    .replace(/\u001b[ -/]*[0-~]/g, '') // other ESC sequences
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\u0080-\u009f]/g, '')
    .replace(/\r(?!\n)/g, '\n')
}

/**
 * Problems with the (sanitized) login output: any URL outside LOGIN_HOSTS, non-HTTPS, or requesting the API-key scope.
 * EVERY occurrence of a scheme-like token is a URL start, validated on its own with the same rules, wherever it sits. Pass 1 is the word-boundary scan (the original rule). Pass 2 adds the starts pass 1 cannot
 * see: a start with NO word boundary before it (`_https://`, `1https:/`) and a start INSIDE an already matched URL (`…#(https://…`, which one URL match would otherwise swallow). A start that continues a longer
 * scheme-like word (`xhttps://`) is that other scheme and is refused as not HTTPS. Pass 2 finds its starts in one linear pass (a scheme word is only started where the previous character cannot belong to a scheme
 * word; `http(s):` is a start at ANY position, scanned SEPARATELY so the scheme-word scan can never swallow an inner `https:` as in `Openhttps:/evil`), so there is no nested-quantifier or quadratic backtracking.
 * A `http(s):` start that has no URL body at all (a bare `https://` or `https:` at the end of the text) is a problem too: a terminal can complete it with the next row (see the join model below).
 */
const SCHEME_WORD_START = /(?<![a-z0-9+.-])[a-z][a-z0-9+.-]*:(?=[\\/])/gi
const HTTP_START = /https?:/gi
const URL_AT = /(?:https?:[\\/]*[^\s"'<>\\/][^\s"'<>]*|[a-z][a-z0-9+.-]*:[\\/]{2}[^\s"'<>]+)/iy
const isWord = (c) => c !== undefined && /\w/.test(c)
export function loginOutputProblems(text) {
  const problems = []; const t = String(text); const spans = []
  const check = (str) => {
    let u
    try { u = new URL(str) } catch { problems.push('LOGIN.URL_UNPARSABLE'); return }
    if (u.protocol !== 'https:') problems.push('LOGIN.URL_NOT_HTTPS')
    if (!LOGIN_HOSTS.includes(u.hostname.toLowerCase())) problems.push(`LOGIN.URL_HOST_NOT_ALLOWED:${u.hostname.slice(0, 60)}`)
    let q; try { q = decodeURIComponent(u.search) } catch { problems.push('LOGIN.URL_UNPARSABLE'); q = u.search }
    if (/create_api_key/i.test(q) || /create_api_key/i.test(u.search) || /console/i.test(u.hostname)) problems.push('LOGIN.API_KEY_SCOPE_REQUESTED')
    if (u.username || u.password) problems.push('LOGIN.URL_USERINFO')
  }
  // Gamma E-12: also `https:\\host`, `https:/host` and `https:host` — browsers normalize every such spelling of a special scheme to a real https URL, so each is checked like one
  for (const m of t.matchAll(/\b(?:https?:[\\/]*[^\s"'<>\\/][^\s"'<>]*|[a-z][a-z0-9+.-]*:[\\/]{2}[^\s"'<>]+)/gi)) { spans.push([m.index, m.index + m[0].length]); check(m[0]) }
  for (const [re, isHttp] of [[SCHEME_WORD_START, false], [HTTP_START, true]]) {
    for (const s of t.matchAll(re)) {
      const i = s.index; URL_AT.lastIndex = i; const m = URL_AT.exec(t)
      if (!m) { if (isHttp && /^[\\/]*\s*$/.test(t.slice(i + s[0].length))) problems.push('LOGIN.URL_UNPARSABLE'); continue } // a bare scheme (nothing but slashes and white space to the end of the text) is a problem, never skipped
      if (isWord(t[i - 1]) !== isWord(t[i]) && !spans.some(([a, b]) => a < i && i < b)) continue // a boundary start outside every match is pass 1's: it matched it, or it is no URL
      check(m[0])
    }
  }
  return [...new Set(problems)]
}

export const MAX_LOGIN_LINE = 8192
const isBlank = (s) => s.trim() === ''
/**
 * THE JOIN MODEL. A terminal may soft-wrap ANY row and link a URL across the wrapped rows (rows are joined with no separator), and a link can never continue across white space. So the relay keeps, as its
 * only join state, the TRAILING TOKEN of everything displayed so far, taken on a JOIN VIEW of the displayed text where (a) a blank row (a row of nothing or of white space only, next to a row break) is a
 * break (it counts as a space) and (b) every other single row break is DELETED (the rows join). Whatever is about to be displayed is first appended to that view: check = token + view(new text); the full URL
 * validation (pass 1, pass 2, the bare-scheme rule) runs on `check`, and only a passing text is displayed and becomes the new token. The state is { token, endBreak (the displayed text ended with a row break that
 * the next text may resolve), lastBlank (the row before that point is blank) }. Cost: each check is over the carried token plus the new text; a non-white-space run longer than MAX_LOGIN_LINE (a token, or a
 * run inside the new text) aborts, so the carried part is at most 8 KiB and no regular expression ever runs over an unbounded run.
 * A legitimate cost of the model: a row that ends in a word and is followed by a row that starts with a URL joins into one token (`visit` + `https://claude.ai/x` = `visithttps://claude.ai/x`), which is refused.
 */
const START_STATE = Object.freeze({ token: '', endBreak: false, lastBlank: true })
function joinView(state, text) {
  const segs = text.split(/\r?\n/); let view = state.token; let lastBlank = state.lastBlank
  for (let i = 0; i < segs.length; i += 1) {
    const seg = segs[i]
    if (i > 0 && i === segs.length - 1 && seg === '') break // the empty piece after a final row break: that break stays pending
    if (i > 0 || state.endBreak) { if (lastBlank || isBlank(seg)) view += ' '; lastBlank = isBlank(seg) } else lastBlank = lastBlank && isBlank(seg) // a break before this row: blank row = break, otherwise deleted
    view += seg
  }
  const endBreak = segs.length > 1 && segs[segs.length - 1] === ''
  let run = 0; let longest = 0
  for (let k = 0; k < view.length; k += 1) { if (/\s/.test(view[k])) run = 0; else { run += 1; if (run > longest) longest = run } }
  let k = view.length; while (k > 0 && !/\s/.test(view[k - 1])) k -= 1
  return { view, tooLong: longest > MAX_LOGIN_LINE, next: { token: endBreak && lastBlank ? '' : view.slice(k), endBreak, lastBlank } }
}
/**
 * Gamma E-12 — the STREAMING relay of the owner login (bin/dh3.mjs), extracted so it is testable. Only COMPLETE lines are shown, each checked IN FULL together with the text shown before it (a URL split across
 * chunks is never partly displayed); a prompt without a newline is shown only while it holds no URL fragment; a complete or pending line longer than MAX_LOGIN_LINE aborts (it is never cut to a window that could
 * hide a URL); any relay error aborts; after an abort NOTHING more is written and `kill()` ends the session. `end()` flushes a remaining fragment through the same check.
 * @param {{write:(s:string)=>void, kill:()=>void, onAbort?:(problems:string[])=>void}} o
 */
export function createLoginRelay({ write, kill, onAbort = () => {} }) {
  let pending = ''; let aborted = null; let state = START_STATE // state: the carried trailing token (see the join model above)
  const abort = (p) => { if (!aborted) { aborted = p; try { onAbort(p) } catch { /* reporting never re-opens the relay */ } } try { kill() } catch { /* gone */ } }
  const show = (text) => {
    for (const line of text.split(/(?<=\n)/)) if (line.length > MAX_LOGIN_LINE) return abort(['LOGIN.LINE_TOO_LONG'])
    // nothing reaches the display without a check that includes the carried token: check = token + join view of the new text (a piece, a prompt or complete lines alike)
    const j = joinView(state, text)
    if (j.tooLong) return abort(['LOGIN.LINE_TOO_LONG'])
    const p = [...new Set([...loginOutputProblems(text), ...loginOutputProblems(j.view)])]; if (p.length) return abort(p) // the text alone (cheap defence in depth) and the join view (the authority for joins)
    write(text); state = j.next
  }
  return Object.freeze({
    push(d) {
      if (aborted) return
      try {
        pending += sanitizeTerminal(Buffer.isBuffer(d) ? d.toString('utf8') : String(d))
        const i = pending.lastIndexOf('\n')
        if (i >= 0) { const lines = pending.slice(0, i + 1); pending = pending.slice(i + 1); show(lines); if (aborted) return }
        if (pending && !/https?:|[a-z][a-z0-9+.-]*:[\\/]|\bh(t(t(ps?)?)?)?:?[\\/]*$/i.test(pending) && pending.length < 512) { const t = pending; pending = ''; show(t) } // a prompt ("Paste code here:") shows at once; a URL fragment waits
        if (pending.length > MAX_LOGIN_LINE) abort(['LOGIN.LINE_TOO_LONG'])
      } catch { abort(['LOGIN.RELAY_ERROR']) }
    },
    end() { if (!aborted && pending) { try { const t = pending; pending = ''; show(t) } catch { abort(['LOGIN.RELAY_ERROR']) } } },
    aborted: () => aborted,
  })
}
