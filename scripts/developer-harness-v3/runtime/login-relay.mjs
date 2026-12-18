// Developer Harness V3 (D3.3) — owner-login relay filters (pure). Security review S6.
//
// The owner's terminal shows output produced inside the (untrusted) VM. Before display it is stripped of every escape/control sequence (OSC 52
// clipboard writes, OSC 8 hyperlinks, cursor tricks), and every URL is checked: only the official subscription-login hosts are acceptable, and a
// URL asking for the Console API-key scope (a paid-API path) aborts the login. The pasted code goes straight from the owner's keyboard to ssh
// (stdin is inherited); the relay never reads it.
export const LOGIN_HOSTS = Object.freeze(['claude.ai', 'claude.com', 'platform.claude.com'])

/** Remove ESC-introduced sequences (CSI, OSC, DCS, …) and C0/C1 controls except \n, \r, \t. */
export function sanitizeTerminal(s) {
  return String(s)
    .replace(/\u001b\][\s\S]*?(\u0007|\u001b\\)/g, '') // OSC … BEL/ST
    .replace(/\u001b[P^_X][\s\S]*?\u001b\\/g, '') // DCS/PM/APC/SOS … ST
    .replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, '') // CSI
    .replace(/\u001b[ -/]*[0-~]/g, '') // other ESC sequences
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\u0080-\u009f]/g, '')
}

/** Problems with the (sanitized) login output: any URL outside LOGIN_HOSTS, non-HTTPS, or requesting the API-key scope. */
export function loginOutputProblems(text) {
  const problems = []
  // Gamma E-12: also `https:\\host`, `https:/host` and `https:host` — browsers normalize every such spelling of a special scheme to a real https URL, so each is checked like one
  for (const m of String(text).matchAll(/\b(?:https?:[\\/]*[^\s"'<>\\/][^\s"'<>]*|[a-z][a-z0-9+.-]*:[\\/]{2}[^\s"'<>]+)/gi)) {
    let u
    try { u = new URL(m[0]) } catch { problems.push('LOGIN.URL_UNPARSABLE'); continue }
    if (u.protocol !== 'https:') problems.push('LOGIN.URL_NOT_HTTPS')
    if (!LOGIN_HOSTS.includes(u.hostname.toLowerCase())) problems.push(`LOGIN.URL_HOST_NOT_ALLOWED:${u.hostname.slice(0, 60)}`)
    let q; try { q = decodeURIComponent(u.search) } catch { problems.push('LOGIN.URL_UNPARSABLE'); q = u.search }
    if (/create_api_key/i.test(q) || /create_api_key/i.test(u.search) || /console/i.test(u.hostname)) problems.push('LOGIN.API_KEY_SCOPE_REQUESTED')
    if (u.username || u.password) problems.push('LOGIN.URL_USERINFO')
  }
  return [...new Set(problems)]
}

export const MAX_LOGIN_LINE = 8192
/**
 * Gamma E-12 — the STREAMING relay of the owner login (bin/dh3.mjs), extracted so it is testable. Only COMPLETE lines are shown, each checked IN FULL together with the text shown before it (a URL split across
 * chunks is never partly displayed); a prompt without a newline is shown only while it holds no URL fragment; a complete or pending line longer than MAX_LOGIN_LINE aborts (it is never cut to a window that could
 * hide a URL); any relay error aborts; after an abort NOTHING more is written and `kill()` ends the session. `end()` flushes a remaining fragment through the same check.
 * @param {{write:(s:string)=>void, kill:()=>void, onAbort?:(problems:string[])=>void}} o
 */
export function createLoginRelay({ write, kill, onAbort = () => {} }) {
  let pending = ''; let prev = ''; let aborted = null
  const abort = (p) => { if (!aborted) { aborted = p; try { onAbort(p) } catch { /* reporting never re-opens the relay */ } } try { kill() } catch { /* gone */ } }
  const show = (text) => {
    for (const line of text.split(/(?<=\n)/)) if (line.length > MAX_LOGIN_LINE) return abort(['LOGIN.LINE_TOO_LONG'])
    const p = loginOutputProblems(prev + text); if (p.length) return abort(p) // the tail of what was shown + ALL of the new text
    write(text); prev = text.slice(-512) // a URL split across shown pieces is re-joined with the end of the previous piece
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
