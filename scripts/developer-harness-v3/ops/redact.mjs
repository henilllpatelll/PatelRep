// Developer Harness V3 (D3.8) — redaction and safe text for everything the operations interface shows or sends.
//
// Pure. The dashboard and Telegram never print a ledger string raw: it passes through here first. Two jobs: (1) never let a credential-shaped value, an authentication challenge or a callback
// token leave the controller; (2) neutralize text that could attack the viewer (control characters, bidirectional overrides). Escaping for a particular output (HTML) is a separate, explicit step.
import { scanContent } from '../orchestrator/snapshot.mjs'

export const REDACTED = '[REDACTED]'
const MAX_STRING = 400
// key names whose VALUE is never shown. Deliberately NOT a bare /token/ match: `used_tokens`, `window_tokens`, `sessions_used` are measurements, not credentials.
const SECRET_KEY = /(^|[_-])(secret|passw(or)?d|credentials?|authorization|cookie|private[_-]?key|bearer|signature|code_verifier|code_challenge|device_code|user_code)([_-]|$)|(^|[_-])((access|refresh|auth|api|bot|id|session|oauth|csrf|callback)[_-]?token|token)$|api[_-]?key|callback_data|auth_challenge/i
// values: provider keys / JWTs / private keys (the repository's own scanner patterns) plus the shapes THIS interface handles: Telegram bot tokens, bearer headers, URL userinfo,
// OAuth / login URLs (an authentication challenge is a URL carrying a code or a state) and our own callback tokens.
const VALUE_PATTERNS = [
  /\b\d{6,12}:[A-Za-z0-9_-]{30,}\b/g, // Telegram bot token
  /\bBearer\s+[A-Za-z0-9._~+/=-]{12,}/gi,
  /\b(?:authorization|cookie|set-cookie)\s*:\s*[^\r\n]{4,}/gi,
  /\b[a-z][a-z0-9+.-]*:\/\/[^\s/@:]+:[^\s/@]+@[^\s]+/gi, // scheme://user:pass@host
  /\bhttps?:\/\/[^\s]*(?:oauth|authorize|login|device)[^\s]*[?&](?:code|state|code_challenge|user_code|device_code)=[^\s]*/gi, // login / device-code URLs
  /\b(?:code_challenge|code_verifier|user_code|device_code|refresh_token|access_token|id_token)\s*[=:]\s*["']?[A-Za-z0-9._~+/=-]{8,}/gi,
  /\bcb1\.[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{8,}/g, // this interface's callback tokens
]
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f​-‏‪-‮⁦-⁩﻿]/g

/** Bounded, control-free, credential-free text. Newlines and tabs survive; bidi overrides and zero-width characters do not. */
export function safeText(x, max = MAX_STRING) {
  let s = String(x ?? '').replace(CONTROL, '')
  for (const re of VALUE_PATTERNS) s = s.replace(re, REDACTED)
  if (scanContent(Buffer.from(s)).length) s = REDACTED // anything the repository's credential scanner recognizes is dropped whole, never partially masked
  return s.length > max ? `${s.slice(0, max)}…` : s
}

/** A short identifier-shaped value (task id, state, code); anything else collapses to a marker so a hostile string never reaches a viewer as "an id". */
export const safeId = (x, max = 128) => (typeof x === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:/#@=+|-]{0,127}$/.test(x) && x.length <= max && !scanContent(Buffer.from(x)).length ? x : x == null ? null : '[INVALID_ID]')

/**
 * Deep, bounded sanitation of an arbitrary ledger value for display: secret-named keys are dropped (their presence is reported as `[REDACTED]`), strings pass through safeText,
 * non-JSON values become null, depth / width / total size are capped. Never throws.
 */
export function safeValue(v, { depth = 4, maxKeys = 40, maxItems = 40, maxString = MAX_STRING } = {}) {
  const seen = new WeakSet()
  const walk = (x, d) => {
    if (x === null || x === undefined) return null
    if (typeof x === 'string') return safeText(x, maxString)
    if (typeof x === 'number') return Number.isFinite(x) ? x : null
    if (typeof x === 'boolean') return x
    if (typeof x !== 'object') return null
    if (seen.has(x)) return null
    seen.add(x)
    if (d <= 0) return Array.isArray(x) ? `[array of ${x.length}]` : '[object]'
    if (Array.isArray(x)) return x.slice(0, maxItems).map((i) => walk(i, d - 1))
    const out = {}
    for (const k of Object.keys(x).slice(0, maxKeys)) { if (k === '__proto__') continue; out[safeText(k, 80)] = SECRET_KEY.test(k) ? REDACTED : walk(x[k], d - 1) }
    return out
  }
  try { return walk(v, depth) } catch { return null }
}

/** HTML text-node / attribute escaping. Used for EVERY dynamic value the dashboard renders; templates contain no other way to place data. */
export const escapeHtml = (x) => String(x ?? '').replace(/[&<>"'`]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;', '`': '&#96;' })[c])

/** Does this string still contain anything credential-shaped? (test oracle and last-line guard before a transport send) */
export const looksSensitive = (s) => { const t = String(s ?? ''); return scanContent(Buffer.from(t)).length > 0 || VALUE_PATTERNS.some((re) => { re.lastIndex = 0; return re.test(t) }) }
