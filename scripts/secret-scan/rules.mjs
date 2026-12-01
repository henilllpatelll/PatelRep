// PatelRep secret scan: detection and classification rules.
//
// Pure, deterministic functions of the scanned text and its repository-relative path: no clock, network, locale,
// environment or randomness. Every match is classified, and only the classification is ever reported, never the value:
//   privileged - a credential that grants access: fails the scan unless a reviewed exception matches it exactly
//   public     - a legitimate public identifier or publishable client key: counted, never fails
//   inert      - a synthetic, placeholder, local-only or well-known demo value: counted, never fails
// Rule ids are part of the exception contract (scripts/secret-scan/exceptions.json): rename one only together with its
// exceptions. The regression fixtures in secret-scan.test.mjs are built at runtime, so no secret-shaped literal is committed.

import { createHmac } from 'node:crypto'

export const RULESET_VERSION = 1
// The Supabase CLI's published local-development JWT signing key (public by design; assembled so no literal looks assigned).
const DEMO_SIGNER = ['super', 'secret', 'jwt', 'token', 'with', 'at', 'least', '32', 'characters', 'long'].join('-')
export const PRIVILEGED = 'privileged'
export const PUBLIC = 'public'
export const INERT = 'inert'

const priv = (rule, severity, reason) => ({ cls: PRIVILEGED, rule, severity, reason })
const pub = (rule, reason) => ({ cls: PUBLIC, rule, severity: 'none', reason })
const inert = (rule, reason) => ({ cls: INERT, rule, severity: 'none', reason })

// ── Value heuristics ──────────────────────────────────────────────────────────────────────────────────────────────────────
// Marker words count only in lower, UPPER or Capitalized form: a random base62 credential then contains one by chance
// with a probability of about 1e-4, instead of the ~1e-2 of case-insensitive matching (which would hide real keys).
const WORDS = ['example', 'placeholder', 'dummy', 'fake', 'sample', 'changeme', 'your', 'redacted', 'notreal', 'mock', 'synthetic', 'fixture',
  'lorem', 'replaceme', 'generate', 'test']
// Whole tokens only: `test` counts in my-test-key or TestKey1, never inside Latest or fastest (review M3d).
const PLACEHOLDER_WORDS = new RegExp(WORDS.flatMap((w) => [`(?<![a-z])${w}(?![a-z])`, `(?<![A-Z])${w.toUpperCase()}(?![A-Z])`,
  `(?<![A-Za-z])${w[0].toUpperCase()}${w.slice(1)}(?![a-z])`]).join('|'))
const PLACEHOLDER_PHRASES = /not[-_ ]a[-_ ]real|change[-_]me|replace[-_]me|insert[-_](?:your|key|token|secret)/i
const TEMPLATE_SYNTAX = /[<>{}[\]]|\$\(|^\$[A-Za-z_]|%[A-Za-z_]+%|\*{3,}|\.{3}|…/

/** True when the string has a run of `min` identical characters, or of consecutively rising or falling code points. */
export function hasRun(s, min) {
  let same = 1; let up = 1; let down = 1
  for (let i = 1; i < s.length; i += 1) {
    const a = s.charCodeAt(i - 1); const b = s.charCodeAt(i)
    same = b === a ? same + 1 : 1
    up = b === a + 1 ? up + 1 : 1
    down = b === a - 1 ? down + 1 : 1
    if (same >= min || up >= min || down >= min) return true
  }
  return false
}

/** Placeholder, template or synthetic-looking value (marker words, `abcdef`/`000000` runs, `<...>`, `${...}`, `...`). */
export function isPlaceholder(s) {
  return PLACEHOLDER_WORDS.test(s) || PLACEHOLDER_PHRASES.test(s) || TEMPLATE_SYNTAX.test(s) || hasRun(s, 6)
}

export function shannon(s) {
  if (!s.length) return 0
  const counts = new Map()
  for (const c of s) counts.set(c, (counts.get(c) ?? 0) + 1)
  let h = 0
  for (const n of counts.values()) { const p = n / s.length; h -= p * Math.log2(p) }
  return h
}

// Unicode-aware: a letter such as ñ is a letter, not a symbol (so "Contraseña" is a word, not a mixed-class value).
export const charClasses = (s) => [/\p{Ll}/u, /\p{Lu}/u, /\p{Nd}/u, /[^\p{L}\p{M}\p{N}]/u].filter((re) => re.test(s)).length
export const looksRandom = (s, minLength) => s.length >= minLength && charClasses(s) >= 2 && shannon(s) >= 3

/** A synthetic generated-credential body: placeholder-like, or not random enough to be generated. */
const synthetic = (body, minLength = 16) => isPlaceholder(body) || !looksRandom(body, minLength)
/** Key material (DER/OpenSSH bodies legitimately contain AAAAAA runs, so no run heuristic here). */
const keyMaterial = (body) => body.length >= 40 && !PLACEHOLDER_WORDS.test(body) && !TEMPLATE_SYNTAX.test(body) && shannon(body.slice(0, 256)) >= 3.5

// A private key's BEGIN line is matched alone. Its body is the first LINE of key material in a bounded window after it, up
// to the next BEGIN or END line (review H1 and its re-reviews). Recognised layout: CRLF; escaped and double-escaped line
// breaks; indentation; string quotes, also with a one- or two-letter prefix (b"..", rb"..", u"..", L".."); `+` and `.`
// concatenation; separators; comment and quote markers (# // * > - % ; |); armor header lines (Version:, Comment:,
// Proc-Type:, DEK-Info:). A key line that starts with any other text, such as one statement per line (echo "<line>" >>
// file, key += "<line>"), is NOT recognised: see the scanner header. A run must begin its line (a long token in the middle
// of unrelated code is not a key body) and have three character classes (a hex digest is not key material).
const KEY_BODY_WINDOW = 1024
const KEY_VALUE_WINDOW = 16384
const KEY_LINE_LAYOUT = /^[\s"'`+,;#/*>|([.%@-]*/
const KEY_STRING_PREFIX = /^(?:[A-Za-z]{1,2}|u8)(?=["'`])/
const KEY_LINE_RUN = /^[A-Za-z0-9+/]{40,}/
// One start per run of backslashes (the lookbehind), so a long run cannot make the replacement quadratic.
const keyLines = (text) => text.replace(/(?<!\\)\\+[nr]/g, '\n').replace(/(?<!\\)\\+t/g, ' ').split(/\r\n|\r|\n/)
  .map((line) => line.replace(KEY_LINE_LAYOUT, '').replace(KEY_STRING_PREFIX, '').replace(KEY_LINE_LAYOUT, ''))
const afterHeader = (m, limit) => {
  const from = m.index + m[0].length
  const rest = m.input.slice(from, from + limit)
  const stop = rest.search(/-----(?:BEGIN|END) /)
  return stop < 0 ? rest : rest.slice(0, stop)
}
function keyBody(m) {
  for (const line of keyLines(afterHeader(m, KEY_BODY_WINDOW))) {
    const run = KEY_LINE_RUN.exec(line)?.[0]
    if (run && charClasses(run) >= 3 && keyMaterial(run)) return run
  }
  return null
}
// The fingerprinted value is the BEGIN line plus EVERY run of 16+ base64 characters on every line up to the END line
// (bounded): unencrypted OpenSSH keys of one type share their first body line or chunk (a fixed preamble), so that alone
// would let one reviewed exception cover a different key at the same path, and merge two keys of one file into one
// finding. Every run, not only each line's first: a key flattened onto one line (space-separated chunks, a one-line array,
// %0A-encoded breaks) is covered too (re-review B and B1).
const keyValue = (m) => [m[0], ...keyLines(afterHeader(m, KEY_VALUE_WINDOW)).flatMap((line) => line.match(/[A-Za-z0-9+/=]{16,}/g) ?? [])].join('\n')

// ── JWT and encoded-session decoding ──────────────────────────────────────────────────────────────────────────────────────
function decodeJson(base64ish) {
  if (!/^[A-Za-z0-9+/_-]+={0,2}$/.test(base64ish) || base64ish.replace(/=+$/, '').length % 4 === 1) return null
  try {
    const value = JSON.parse(Buffer.from(base64ish.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8'))
    return value && typeof value === 'object' && !Array.isArray(value) ? value : null
  } catch { return null }
}

const PRIVILEGED_DB_ROLES = new Set(['service_role', 'supabase_admin', 'supabase_auth_admin', 'supabase_storage_admin', 'supabase_functions_admin',
  'supabase_realtime_admin', 'supabase_replication_admin', 'supabase_read_only_user', 'postgres', 'dashboard_user', 'pgbouncer', 'authenticator'])

/** Classifies a compact JWS (`header.payload.signature`). Returns null when it does not decode as a JWT at all. */
export function classifyJwt(token) {
  const [h, p, s = ''] = token.split('.')
  const header = decodeJson(h); const payload = decodeJson(p)
  if (!header || !payload || typeof header.alg !== 'string') return null
  if (header.alg.toLowerCase() === 'none') return inert('jwt-unsigned', 'unsigned token (alg none) verifies against no key')
  // Only a token actually signed with the Supabase CLI's PUBLIC demo signing key is the demo key (review M3g).
  if (payload.iss === 'supabase-demo' && header.alg === 'HS256' && createHmac('sha256', DEMO_SIGNER).update(`${h}.${p}`).digest('base64url') === s) {
    return inert('supabase-demo-key', 'well-known Supabase local-development demo key (signed with the public demo key)')
  }
  // Every real algorithm's signature is at least 43 base64url characters (HS256) and random.
  if (s.length < 40 || synthetic(s, 40)) return inert('jwt-synthetic', 'signature too short or not random to verify against any key')
  if (payload.role === 'anon') return pub('supabase-anon-key', 'Supabase anon key: a publishable client key')
  if (PRIVILEGED_DB_ROLES.has(payload.role)) return priv('supabase-service-role-jwt', 'critical', 'signed JWT for a privileged database role')
  return priv('jwt-bearer-token', 'high', 'signed JWT bearer token (session or service credential)')
}

function classifySession(encoded) {
  const session = decodeJson(encoded)
  if (!session || (typeof session.access_token !== 'string' && typeof session.refresh_token !== 'string')) return null
  const access = typeof session.access_token === 'string' ? classifyJwt(session.access_token) : null
  const refresh = typeof session.refresh_token === 'string' && !synthetic(session.refresh_token, 8)
  if (access?.cls === PRIVILEGED || refresh) return priv('supabase-session', 'high', 'encoded Supabase auth session (access or refresh token)')
  return inert('supabase-session', 'encoded session with synthetic tokens')
}

// ── Credentials embedded in URLs and Basic authorization ──────────────────────────────────────────────────────────────────
// Loopback and RFC 2606 names only: private networks (*.railway.internal, *.local, service names) carry real passwords (review M3c).
const LOCAL_HOST = /^(?:localhost|127(?:\.\d{1,3}){3}|0\.0\.0\.0|::1|host\.docker\.internal)$/i
const RESERVED_HOST = /\.(?:example|invalid|test|localhost)$|(?:^|\.)example\.(?:com|net|org)$/i
const DEFAULT_PASSWORDS = new Set(['postgres', 'password', 'pass', 'passwd', 'secret', 'admin', 'root', 'changeme', 'pw', 'pwd', 'user', 'guest', 'test'])
const DATABASE_SCHEMES = /^(?:postgres(?:ql)?|mysql|mariadb|mongodb(?:\+srv)?|rediss?|amqps?|mssql|sqlserver)$/i

const weakCredential = (user, password) => password.length < 8 || DEFAULT_PASSWORDS.has(password.toLowerCase()) || isPlaceholder(password) ||
  isPlaceholder(user) || (charClasses(password) < 2 && password.length < 16)

function classifyUrl(scheme, user, password, host) {
  const name = host.replace(/^\[|\]$/g, '')
  if (LOCAL_HOST.test(name) || RESERVED_HOST.test(name)) return inert('url-credentials', 'local, container or reserved test host')
  if (weakCredential(user, password)) return inert('url-credentials', 'placeholder, default or synthetic credentials')
  return priv('url-credentials', DATABASE_SCHEMES.test(scheme) ? 'critical' : 'high', 'credentials embedded in a URL')
}

function classifyBasic(encoded) {
  const text = Buffer.from(encoded, 'base64').toString('utf8')
  const colon = text.indexOf(':')
  if (colon <= 0 || /[\u0000-\u001f\u007f�]/.test(text)) return null
  return weakCredential(text.slice(0, colon), text.slice(colon + 1)) ? inert('basic-auth-credentials', 'placeholder, default or synthetic credentials')
    : priv('basic-auth-credentials', 'high', 'Basic authorization credentials')
}

// ── Provider-format rules. `value(m)` returns [value, offset in the match]; default: the whole match ────────────────────
const FIREBASE_CLIENT_CONFIG = /(?:^|\/)(?:google-services\.json|GoogleService-Info\.plist)$/
const gen = (rule, severity, reason, body, minLength = 16) => (synthetic(body, minLength) ? inert(rule, 'placeholder or synthetic value') : priv(rule, severity, reason))

export const RULES = [
  // The fingerprinted value is the BEGIN line plus every run of key material up to the END line (see keyValue).
  { id: 'private-key', needles: ['PRIVATE KEY'], re: /-----BEGIN (?:[A-Z0-9]+ ){0,4}PRIVATE KEY(?: BLOCK)?-----/g,
    value: (m) => [keyValue(m), 0],
    classify: (m) => (keyBody(m) ? priv('private-key', 'critical', 'private key material') : inert('private-key', 'key header without key material')) },
  { id: 'jwt', needles: ['eyJ'], re: /(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{8,8192}\.eyJ[A-Za-z0-9_-]{8,65536}\.[A-Za-z0-9_-]{0,2048}/g, classify: (m) => classifyJwt(m[0]) },
  { id: 'supabase-session', needles: ['base64-eyJ'], re: /base64-(eyJ[A-Za-z0-9+/_-]{16,65536}={0,2})/g, classify: (m) => classifySession(m[1]) },
  { id: 'supabase-access-token', needles: ['sbp_'], re: /(?<![A-Za-z0-9_])sbp_([A-Za-z0-9]{32,64})(?![A-Za-z0-9])/g,
    classify: (m) => gen('supabase-access-token', 'critical', 'Supabase personal access token (Management API)', m[1], 30) },
  { id: 'supabase-secret-key', needles: ['sb_secret_'], re: /(?<![A-Za-z0-9_])sb_secret_([A-Za-z0-9_-]{20,256})/g,
    classify: (m) => gen('supabase-secret-key', 'critical', 'Supabase secret API key', m[1]) },
  { id: 'supabase-publishable-key', needles: ['sb_publishable_'], re: /(?<![A-Za-z0-9_])sb_publishable_[A-Za-z0-9_-]{20,256}/g,
    classify: () => pub('supabase-publishable-key', 'Supabase publishable client key') },
  { id: 'stripe-secret-key', needles: ['sk_live_', 'sk_test_', 'rk_live_', 'rk_test_'], re: /(?<![A-Za-z0-9_])(?:sk|rk)_(live|test)_([A-Za-z0-9]{16,256})/g,
    classify: (m) => gen('stripe-secret-key', m[1] === 'live' ? 'critical' : 'high', 'Stripe secret or restricted key', m[2]) },
  { id: 'stripe-webhook-secret', needles: ['whsec_'], re: /(?<![A-Za-z0-9_])whsec_([A-Za-z0-9+/=]{16,256})/g,
    classify: (m) => gen('stripe-webhook-secret', 'high', 'Stripe webhook signing secret', m[1]) },
  { id: 'stripe-publishable-key', needles: ['pk_live_', 'pk_test_'], re: /(?<![A-Za-z0-9_])pk_(?:live|test)_[A-Za-z0-9]{16,256}/g,
    classify: () => pub('stripe-publishable-key', 'Stripe publishable key') },
  { id: 'anthropic-api-key', needles: ['sk-ant-'], re: /(?<![A-Za-z0-9_-])sk-ant-[a-z]{2,10}[0-9]{0,4}-([A-Za-z0-9_-]{20,256})/g,
    classify: (m) => gen('anthropic-api-key', 'critical', 'Anthropic API key', m[1], 20) },
  { id: 'openai-api-key', needles: ['sk-'], re: /(?<![A-Za-z0-9_-])sk-(?:(?:proj|svcacct|admin|None)-([A-Za-z0-9_-]{20,256})|([A-Za-z0-9]{20}T3BlbkFJ[A-Za-z0-9]{20})|([A-Za-z0-9]{40,256}))(?![A-Za-z0-9_-])/g,
    classify: (m) => gen('openai-api-key', 'critical', 'OpenAI API key', m[1] ?? m[2] ?? m[3], 20) },
  { id: 'github-token', needles: ['ghp_', 'gho_', 'ghu_', 'ghs_', 'ghr_', 'github_pat_'], re: /(?<![A-Za-z0-9_])(?:gh[pousr]_([A-Za-z0-9]{36,255})|github_pat_([A-Za-z0-9_]{50,255}))/g,
    classify: (m) => gen('github-token', 'critical', 'GitHub token', m[1] ?? m[2], 30) },
  { id: 'aws-access-key-id', needles: ['AKIA', 'ASIA', 'ABIA', 'ACCA'], re: /(?<![A-Z0-9])(?:AKIA|ASIA|ABIA|ACCA)([A-Z0-9]{16})(?![A-Z0-9])/g,
    classify: (m) => (isPlaceholder(m[0]) || hasRun(m[1], 5) || shannon(m[1]) < 3 ? inert('aws-access-key-id', 'placeholder or documentation example') : priv('aws-access-key-id', 'high', 'AWS access key id')) },
  { id: 'slack-token', needles: ['xox'], re: /(?<![A-Za-z0-9_-])xox[abposr]-([A-Za-z0-9-]{10,255})/g, classify: (m) => gen('slack-token', 'high', 'Slack token', m[1], 10) },
  { id: 'slack-webhook', needles: ['hooks.slack.com'], re: /https:\/\/hooks\.slack\.com\/services\/([A-Za-z0-9_/]{20,255})/g,
    classify: (m) => gen('slack-webhook', 'high', 'Slack incoming webhook URL', m[1], 20) },
  { id: 'google-api-key', needles: ['AIza'], re: /(?<![A-Za-z0-9_-])AIza([0-9A-Za-z_-]{35})(?![A-Za-z0-9_-])/g,
    classify: (m, ctx) => (synthetic(m[1], 30) ? inert('google-api-key', 'placeholder or synthetic value')
      : FIREBASE_CLIENT_CONFIG.test(ctx.path) ? pub('firebase-client-api-key', 'Firebase client API key in the app configuration (a public identifier)')
        : priv('google-api-key', 'high', 'Google API key outside a Firebase client configuration file')) },
  { id: 'google-oauth-client-secret', needles: ['GOCSPX-'], re: /(?<![A-Za-z0-9_-])GOCSPX-([A-Za-z0-9_-]{24,64})/g,
    classify: (m) => gen('google-oauth-client-secret', 'high', 'Google OAuth client secret', m[1], 20) },
  { id: 'npm-token', needles: ['npm_'], re: /(?<![A-Za-z0-9_])npm_([A-Za-z0-9]{36})(?![A-Za-z0-9])/g, classify: (m) => gen('npm-token', 'high', 'npm access token', m[1], 30) },
  { id: 'sendgrid-api-key', needles: ['SG.'], re: /(?<![A-Za-z0-9_])SG\.([A-Za-z0-9_-]{22})\.([A-Za-z0-9_-]{43})/g,
    classify: (m) => gen('sendgrid-api-key', 'high', 'SendGrid API key', m[2], 40) },
  { id: 'resend-api-key', needles: ['re_'], re: /(?<![A-Za-z0-9_])re_([A-Za-z0-9]{8,12})_([A-Za-z0-9]{16,40})(?![A-Za-z0-9_])/g,
    classify: (m) => (synthetic(m[2]) || charClasses(m[1] + m[2]) < 3 ? inert('resend-api-key', 'placeholder, identifier or synthetic value') : priv('resend-api-key', 'high', 'Resend API key')) },
  // The API's at-rest envelope (apps/api/services/opera/crypto.py): a real Fernet token is ciphertext that is only as safe as
  // OPERA_CREDENTIAL_ENCRYPTION_KEY; anything else after the prefix is a test marker.
  { id: 'encrypted-credential-envelope', needles: ['enc:v1:'], re: /enc:v1:([A-Za-z0-9_=-]{1,4096})/g,
    classify: (m) => (/^gAAAAA[A-Za-z0-9_-]{60,}={0,2}$/.test(m[1]) ? priv('encrypted-credential-envelope', 'high', 'encrypted credential envelope (Fernet ciphertext)')
      : inert('encrypted-credential-envelope', 'envelope marker without ciphertext')) },
  { id: 'url-credentials', needles: ['://'], re: /\b([a-z][a-z0-9+.-]{1,24}):\/\/([^\s:@/?#"'`<>()[\]{}\\,;|]{1,128}):([^\s@/?#"'`<>()[\]{}\\,;|]{1,256})@([A-Za-z0-9._~%-]{1,253}|\[[0-9A-Fa-f:.]{2,64}\])/gi,
    value: (m) => [m[3], m[1].length + 3 + m[2].length + 1], classify: (m) => classifyUrl(m[1], m[2], m[3], m[4]) },
  { id: 'basic-auth-credentials', needles: ['Basic'], re: /\bBasic[ \t]+([A-Za-z0-9+/]{12,512}={0,2})(?![A-Za-z0-9+/=])/g,
    value: (m) => [m[1], m[0].length - m[1].length], classify: (m) => classifyBasic(m[1]) },
]

// ── Credential-named assignments (`password: "..."`, `API_KEY=...`, `\"refresh_token\":\"...\"`) ─────────────────────────
const KEY_HIT = /passw(?:or)?d|passphrase|secret|token|credential|pwd|api[_-]?key|apikey|(?:private|access|signing|encryption|master|auth|webhook|role)[_-]?key/gi
const KEY_CHAR = /[A-Za-z0-9_.-]/
const SENSITIVE_SEGMENT = new Set(['password', 'passwd', 'pwd', 'passphrase', 'secret', 'secrets', 'token', 'credential', 'credentials', 'apikey'])
const SENSITIVE_PAIR_FIRST = new Set(['api', 'private', 'access', 'signing', 'encryption', 'master', 'auth', 'webhook', 'role', 'secret'])
const NON_SECRET_LAST = new Set(['id', 'ids', 'url', 'uri', 'urls', 'path', 'file', 'files', 'dir', 'name', 'names', 'type', 'types', 'kind', 'length', 'len',
  'count', 'size', 'limit', 'limits', 'ttl', 'expiry', 'expires', 'expiration', 'header', 'headers', 'field', 'fields', 'label', 'labels', 'hint', 'placeholder',
  'prompt', 'prefix', 'suffix', 'pattern', 'regex', 'format', 'version', 'hash', 'hashed', 'digest', 'endpoint', 'scope', 'scopes', 'mode', 'policy',
  'status', 'source', 'provider', 'env', 'var', 'vars', 'ref', 'refs', 'required', 'enabled', 'min', 'max', 'rotation', 'at', 'used', 'usage', 'budget',
  'cost', 'rate', 'error', 'errors', 'message', 'text', 'title', 'description', 'help', 'schema', 'column', 'tokens'])
// `::` (scope operators, annotation syntax) is never an assignment; `==`/`===` comparisons with a literal still count.
// Markdown emphasis around the separator (`**Password:** x`) is skipped.
const ASSIGN_TAIL = /(?:\\?["'])?(?:\*{1,2}|_{1,2})?[ \t]*(?:=>|:=|={1,3}|:(?!:))(?:\*{1,2}|_{1,2})?[ \t]*(\\?["'`])?([^\s"'`\\,;)}\]<>|]{1,4096})/y

const segmentsOf = (key) => key.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase().split(/[^a-z0-9]+/).filter(Boolean)

export function sensitiveKey(key) {
  const seg = segmentsOf(key)
  if (!seg.length || NON_SECRET_LAST.has(seg[seg.length - 1])) return false
  // Glued names count too: PGPASSWORD, dbpassword, accesstoken, apitoken, clientsecret (review M3a).
  if (seg.some((s) => SENSITIVE_SEGMENT.has(s) || /(?:password|passwd|secret|token|apikey)$/.test(s))) return true
  return seg.some((s, i) => s === 'key' && i > 0 && SENSITIVE_PAIR_FIRST.has(seg[i - 1]))
}

function classifyAssignedValue(key, v) {
  if (v.length < (/passw|pwd|passphrase/i.test(key) ? 8 : 12)) return null
  if (/^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)+$/.test(v) || v.includes('(') || /^[$@!&*%#?:=]/.test(v)) return null // expressions and references
  if (v.includes('://') || /^[./~]/.test(v)) return null // URLs (see url-credentials) and paths
  if (/^[\p{L}\p{M}_]+$/u.test(v) || /^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+$/.test(v) || /^[0-9.:+-]+$/.test(v)) return null // words, CONSTANT_NAMES, numbers
  if (/^[a-z]+(?:[-_][a-z]+)+$/.test(v)) return null // lowercase-word identifiers such as worker-credential-revoke (limitation: diceware passphrases)
  if (isPlaceholder(v)) return inert('generic-secret-assignment', 'placeholder or synthetic value')
  const classes = charClasses(v)
  if (classes >= 3 || (classes >= 2 && v.length >= 20 && shannon(v) >= 3.5)) return priv('generic-secret-assignment', 'high', 'literal value assigned to a credential-named key')
  return null
}

/**
 * Credential-named assignments in `text` whose values do not overlap a span already claimed by a provider rule.
 * A quoted value counts only when its closing quote follows directly (a value cut at a space is prose, not a token).
 * In prose files (`prose`), the key must begin its line, after indentation, list or quote markers only.
 */
export function scanAssignments(text, claimed, prose = false) {
  const out = []
  KEY_HIT.lastIndex = 0
  for (let hit = KEY_HIT.exec(text); hit; hit = KEY_HIT.exec(text)) {
    let start = hit.index; let end = hit.index + hit[0].length
    while (start > 0 && hit.index - start < 80 && KEY_CHAR.test(text[start - 1])) start -= 1
    while (end < text.length && end - hit.index < 80 && KEY_CHAR.test(text[end])) end += 1
    KEY_HIT.lastIndex = Math.max(KEY_HIT.lastIndex, end)
    const key = text.slice(start, end)
    if (!sensitiveKey(key)) continue
    if (prose) { // bounded look-back (no quadratic scan of a long single line, review L1): the key must begin its line
      const window = text.slice(Math.max(0, start - 200), start); const nl = window.lastIndexOf('\n')
      if ((nl < 0 && start > 200) || !/^[ \t>*+\-#\d.)`"'|]*$/.test(nl < 0 ? window : window.slice(nl + 1))) continue
    }
    ASSIGN_TAIL.lastIndex = end
    const tail = ASSIGN_TAIL.exec(text)
    if (!tail) continue
    const value = tail[2]
    const index = tail.index + tail[0].length - value.length
    if (tail[1] && !text.startsWith(tail[1], index + value.length)) continue
    if (claimed.some(([a, b]) => index < b && a < index + value.length)) continue
    const result = classifyAssignedValue(key, value)
    if (result) out.push({ ...result, value, index })
  }
  return out
}

// ── Tracked development artifacts that capture credentials by nature (path rules) ────────────────────────────────────────
export const DEV_ARTIFACT_PATHS = [
  /(?:^|\/)\.playwright-(?:cli|mcp)\//, /(?:^|\/)(?:playwright-report|test-results|blob-report)\//, /\.(?:har|trace)$/i, /(?:^|\/)trace\.zip$/i,
  /(?:^|\/)\.auth\//, /(?:^|\/)storage-?state[^/]*\.json$/i,
  /(?:^|\/)\.env(?:\.(?!(?:example|sample|template|dist|defaults)$)[^/]+)?$/i,
  /\.(?:pem|key|p12|pfx|jks|keystore|mobileprovision|ovpn)$/i, /(?:^|\/)id_(?:rsa|dsa|ecdsa|ed25519)$/, /(?:^|\/)\.(?:netrc|pgpass|git-credentials)$/,
]

/** Privileged rule ids an exception may name. */
export const PRIVILEGED_RULE_IDS = Object.freeze(['private-key', 'supabase-service-role-jwt', 'jwt-bearer-token', 'supabase-session', 'supabase-secret-key', 'supabase-access-token', 'unscannable-lfs-pointer',
  'stripe-secret-key', 'stripe-webhook-secret', 'anthropic-api-key', 'openai-api-key', 'github-token', 'aws-access-key-id', 'slack-token', 'slack-webhook',
  'google-api-key', 'google-oauth-client-secret', 'npm-token', 'sendgrid-api-key', 'resend-api-key', 'url-credentials', 'basic-auth-credentials',
  'generic-secret-assignment', 'encrypted-credential-envelope', 'tracked-dev-artifact', 'unscannable-blob', 'unscannable-gitlink'])

// Prose documents only; tool memory (.wolf, .claude) and .txt logs keep the strict assignment rule (review M3e).
const proseFile = (p) => /\.(?:md|mdx|markdown|rst|adoc)$/i.test(p) && !/^\.(?:wolf|claude)\//.test(p)

/**
 * Every classified match in `text`. `ctx.path` is the repository-relative path; `ctx.assignments` enables the
 * credential-named assignment rule (off for binary content). Results carry the value for fingerprinting only.
 */
export function scanText(text, ctx) {
  const out = []
  const claimed = []
  for (const rule of RULES) {
    if (!rule.needles.some((needle) => text.includes(needle))) continue
    rule.re.lastIndex = 0
    for (let m = rule.re.exec(text); m; m = rule.re.exec(text)) {
      claimed.push([m.index, m.index + m[0].length])
      const result = rule.classify(m, ctx)
      if (!result) continue
      const [value, offset] = rule.value ? rule.value(m) : [m[0], 0]
      out.push({ ...result, value, index: m.index + offset })
    }
  }
  if (ctx.assignments) out.push(...scanAssignments(text, claimed, proseFile(ctx.path)))
  return out
}
