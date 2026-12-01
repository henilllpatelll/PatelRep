// Synthetic regression tests for scripts/secret-scan. Every credential-shaped value below is generated at runtime from a
// fixed seed and split literals, so this file (scanned in CI like every tracked file) contains none. No network service,
// remote repository or real credential is used; fixture repositories are created in the OS temp directory and removed.
// Run: node --test scripts/secret-scan/secret-scan.test.mjs
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { charClasses, classifyJwt, hasRun, isPlaceholder, PRIVILEGED, PRIVILEGED_RULE_IDS, scanText, sensitiveKey } from './rules.mjs'
import { fingerprint, scanRepository } from './scanner.mjs'
import { parseArgs, runCli } from './cli.mjs'
import { createHmac } from 'node:crypto'
import { symlinkSync } from 'node:fs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const CLI = path.join(HERE, 'secret-scan.mjs')
const ENV = Object.fromEntries(Object.entries(process.env).filter(([k]) => !['CI', 'GITHUB_ACTIONS'].includes(k)))

// ── Deterministic synthetic values (never committed: built here, written only into temporary fixture repositories) ──────
function prng(seed) {
  let s = seed >>> 0
  return () => { s = (s + 0x6d2b79f5) >>> 0; let t = Math.imul(s ^ (s >>> 15), s | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296 }
}
const rand = prng(20261201)
const ALNUM = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789'
const B64URL = `${ALNUM}-_`
const B64 = `${ALNUM}+/`
const LOWER = 'abcdefghijklmnopqrstuvwxyz'
const HEX = '0123456789abcdef'
function draw(n, alphabet, minClasses = 2, ok = () => true) {
  for (;;) {
    let s = ''
    for (let i = 0; i < n; i += 1) s += alphabet[Math.floor(rand() * alphabet.length)]
    if (!isPlaceholder(s) && charClasses(s) >= minClasses && ok(s)) return s
  }
}
const b64url = (v) => Buffer.from(JSON.stringify(v)).toString('base64url')
const jwt = (payload, signature = draw(43, B64URL)) => [b64url({ alg: 'HS256', typ: 'JWT' }), b64url(payload), signature].join('.')
const pem = (label) => ['-----BEGIN ', label, '-----\n', draw(64, B64), '\n', draw(64, B64), '\n', draw(40, B64), '\n-----END ', label, '-----\n'].join('')
const uuid = () => [draw(8, HEX), draw(4, HEX), draw(4, HEX), draw(4, HEX), draw(12, HEX)].join('-')
const DEMO_SIGNER = ['super', 'secret', 'jwt', 'token', 'with', 'at', 'least', '32', 'characters', 'long'].join('-') // public Supabase CLI demo key
const demoSigned = (payload) => { const hp = [b64url({ alg: 'HS256', typ: 'JWT' }), b64url(payload)].join('.'); return [hp, createHmac('sha256', DEMO_SIGNER).update(hp).digest('base64url')].join('.') }
const startsAlnum = (s) => /^[A-Za-z0-9]/.test(s)

const V = {
  serviceRole: jwt({ iss: 'supabase', ref: draw(20, LOWER, 1), role: 'service_role', iat: 1700000000, exp: 2000000000 }),
  userSession: jwt({ iss: 'https://fixture.supabase.co/auth/v1', sub: uuid(), role: 'authenticated', exp: 2000000000 }),
  anon: jwt({ iss: 'supabase', ref: draw(20, LOWER, 1), role: 'anon', iat: 1700000000, exp: 2000000000 }),
  demo: demoSigned({ iss: 'supabase-demo', role: 'service_role', exp: 1983812996 }),
  demoIssuerRealKey: jwt({ iss: 'supabase-demo', role: 'service_role', exp: 1983812996 }),
  supabasePat: ['sbp', draw(40, HEX)].join('_'),
  pgPassword: draw(18, `${ALNUM}!%^`, 3, startsAlnum),
  latestPassword: `Latest${draw(10, `${ALNUM}!%`, 3)}`,
  syntheticJwt: jwt({ role: 'service_role' }, 'sig'),
  sbSecret: ['sb', 'secret', draw(31, B64URL)].join('_'),
  sbPublishable: ['sb', 'publishable', draw(31, B64URL)].join('_'),
  stripeLive: ['sk', 'live', draw(99, ALNUM)].join('_'),
  stripeRestricted: ['rk', 'test', draw(99, ALNUM)].join('_'),
  stripeWebhook: ['whsec', draw(32, ALNUM)].join('_'),
  stripePublishable: ['pk', 'live', draw(99, ALNUM)].join('_'),
  anthropic: ['sk', 'ant', 'api03', draw(95, B64URL)].join('-'),
  openai: ['sk', 'proj', draw(64, B64URL)].join('-'),
  github: ['ghp', draw(36, ALNUM)].join('_'),
  aws: ['AK', 'IA', draw(16, 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567')].join(''),
  slack: ['xoxb', draw(12, '0123456789', 1), draw(24, ALNUM)].join('-'),
  google: ['AI', 'za', draw(35, B64URL)].join(''),
  googleOauth: ['GOCSPX', draw(28, B64URL)].join('-'),
  npm: ['npm', draw(36, ALNUM)].join('_'),
  sendgrid: ['SG', draw(22, B64URL), draw(43, B64URL)].join('.'),
  resend: ['re', draw(8, ALNUM, 3), draw(24, ALNUM, 3)].join('_'),
  privateKey: pem(['PRIVATE', 'KEY'].join(' ')),
  dbPassword: draw(24, `${ALNUM}!^-~`, 3),
  basicPassword: draw(20, ALNUM, 3),
  memoryPassword: draw(14, `${ALNUM}!@%^`, 3, startsAlnum),
  escapedPassword: draw(16, `${ALNUM}!@%^`, 3, startsAlnum),
  railwayToken: uuid(),
  refresh: draw(12, ALNUM, 3),
}
const dbUrl = ['postgresql', '://', 'postgres.', draw(20, LOWER, 1), ':', V.dbPassword, '@', 'aws-0-us-east-1.pooler.supabase.com', ':5432/postgres'].join('')
const slackWebhook = ['https://hooks.slack.com/services', draw(11, 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789'), draw(11, 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789'), draw(24, ALNUM)].join('/')
const basicHeader = ['Basic', Buffer.from(`svc-reporter:${V.basicPassword}`).toString('base64')].join(' ')
const sessionCookie = ['base64', Buffer.from(JSON.stringify({ access_token: V.userSession, token_type: 'bearer', refresh_token: V.refresh })).toString('base64')].join('-')
const SECRET_VALUES = [V.serviceRole, V.userSession, V.demoIssuerRealKey, V.supabasePat, V.pgPassword, V.latestPassword, V.sbSecret, V.stripeLive, V.stripeRestricted, V.stripeWebhook, V.anthropic, V.openai, V.github, V.aws, V.slack,
  V.google, V.googleOauth, V.npm, V.sendgrid, V.resend, V.privateKey, V.dbPassword, V.basicPassword, V.memoryPassword, V.escapedPassword, V.railwayToken, V.refresh,
  dbUrl, basicHeader, sessionCookie, slackWebhook]
// The synthetic key's own lines, re-laid out the ways that once hid its body (review H1 re-review).
const [KEY_BEGIN, ...KEY_BODY] = V.privateKey.trimEnd().split('\n'); const KEY_END = KEY_BODY.pop()
const KEY_LINES = [KEY_BEGIN, ...KEY_BODY, KEY_END]
const keyWithPrefix = (prefix) => `${KEY_LINES.map((l) => `${prefix}${l}`).join('\n')}\n`
const armored = (label, headers) => [['-----BEGIN ', label, '-----'].join(''), ...headers, '', ...KEY_BODY, ['-----END ', label, '-----'].join(''), ''].join('\n')

// ── Fixture repositories ──────────────────────────────────────────────────────────────────────────────────────────────────
const temps = []
test.after(() => { for (const dir of temps) rmSync(dir, { recursive: true, force: true }) })
function gitIn(dir, ...args) {
  const r = spawnSync('git', ['-C', dir, '-c', 'core.autocrlf=false', '-c', 'commit.gpgsign=false', '-c', 'user.name=Secret Scan Fixture',
    '-c', 'user.email=fixture@example.invalid', ...args], { encoding: 'utf8' })
  assert.equal(r.status, 0, `git ${args[0]} failed`)
  return r.stdout.trim()
}
function repoWith(files) {
  const dir = mkdtempSync(path.join(tmpdir(), 'secret-scan-'))
  temps.unshift(dir)
  gitIn(dir, 'init', '-q')
  for (const [p, content] of Object.entries(files)) {
    const file = path.join(dir, ...p.split('/'))
    mkdirSync(path.dirname(file), { recursive: true })
    writeFileSync(file, content)
  }
  gitIn(dir, 'add', '--all', '--force', '.') // a global gitignore must not silently drop .env or .har fixtures
  gitIn(dir, 'commit', '-q', '--allow-empty', '-m', 'synthetic fixture')
  return dir
}
const cli = (args, env = ENV) => {
  const r = spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8', env })
  return { status: r.status, out: `${r.stdout}${r.stderr}` }
}
const inProcess = (args, opts = {}) => { let out = ''; const status = runCli(args, { write: (s) => { out += s }, env: {}, ...opts }); return { status, out } }

/** No value, and no 12-character window of a value, may appear in scanner output. */
function assertRedacted(out, values = SECRET_VALUES) {
  for (const v of values) for (let i = 0; i + 12 <= v.length; i += 1) assert.ok(!out.includes(v.slice(i, i + 12)), 'scanner output disclosed part of a detected value')
  assert.doesNotMatch(out, /sha256:[0-9a-f]{64}/, 'no full fingerprint in default output')
}
const findingRules = (out, file) => [...out.matchAll(/^FINDING \S+ (\S+) (.+?)(?::\d+:\d+| \((?:path|binary|entry)\))/gm)].filter((m) => m[2] === file).map((m) => m[1]).sort()

// ── Positive: every privileged rule, including inside tool memory and development artifacts ───────────────────────────
const POSITIVES = {
  'apps/api/core/settings_local.py': `SERVICE_ROLE = "${V.serviceRole}"\n`,
  '.claude/agents/notes.md': `Use this to debug:\n\n    ${V.sbSecret}\n`,
  'graphify-out/graph.json': JSON.stringify({ nodes: [{ id: 'billing', label: `stripe ${V.stripeLive}` }, { id: 'x', label: V.stripeRestricted }] }),
  'apps/api/routers/webhooks_fixture.py': `WEBHOOK = '${V.stripeWebhook}'\n`,
  'docs/ai-notes.md': `anthropic ${V.anthropic}\nopenai ${V.openai}\n`,
  '.planning/STATE.md': `RAILWAY_TOKEN=${V.railwayToken}\ngh ${V.github}\n`,
  'infra/aws.txt': `id ${V.aws}\n`,
  'scripts/notify.mjs': `const hook = '${V.slack}'\n`,
  'scripts/alerts.mjs': `const url = '${slackWebhook}'\n`,
  'apps/web/lib/maps.ts': `export const MAPS_KEY = '${V.google}'\n`,
  'apps/api/core/oauth.json': JSON.stringify({ client: V.googleOauth }),
  '.npmrc.backup': `token ${V.npm}\n`,
  'apps/api/services/mail.py': `SENDGRID = "${V.sendgrid}"\nRESEND = "${V.resend}"\n`,
  'deploy/key.txt': V.privateKey,
  'apps/api/.dbconfig.yml': `url: ${dbUrl}\n`,
  'apps/web/lib/api/legacy.ts': `headers: { Authorization: '${basicHeader}' }\n`,
  '.wolf/knowledge/ops.md': `Regression tenant login:\n\npassword: ${V.memoryPassword}\n`,
  '.wolf/buglog.json': `{"bugs":[{"id":"bug-1","note":"repro: \\"password\\":\\"${V.escapedPassword}\\" then sign in"}]}\n`,
  '.playwright-cli/page-2026-11-27.yml': `- generic: signed in\n- cookie: ${sessionCookie}\n`,
  'apps/web/e2e/.auth/gm.json': JSON.stringify({ cookies: [{ name: 'sb-x-auth-token', value: sessionCookie }] }),
  'traces/run.har': JSON.stringify({ log: { entries: [{ request: { headers: [{ name: 'Authorization', value: `Bearer ${V.userSession}` }] } }] } }),
  '.env': `OPENAI_API_KEY=${V.openai}\n`,
  'apps/api/data/opera_row.json': JSON.stringify({ sftp_password: ['enc', 'v1', `gAAAAA${draw(100, B64URL)}`].join(':') }),
  // Review H1: key material indented inside a workflow block (LF) and a CRLF file; M3: glued names, PATs, private hosts, demo issuer.
  '.github/workflows/deploy-fixture.yml': `        run: |\n          cat > key <<'EOF'\n${V.privateKey.split('\n').map((l) => `            ${l}`).join('\n')}EOF\n`,
  'infra/windows/key.txt': V.privateKey.replace(/\n/g, '\r\n').split('\r\n').map((l) => `        ${l}`).join('\r\n'),
  'scripts/ops/restore.sh': `PGPASSWORD=${V.pgPassword} psql -h db.internal\nSUPABASE_ACCESS_TOKEN_FILE=none ${V.supabasePat}\n`,
  'apps/api/core/private_net.yml': `url: ${['postgresql', '://', 'app_user', ':', V.dbPassword, '@', 'postgres.railway.internal', ':5432/app'].join('')}\n`,
  'apps/api/tests/test_demo_issuer.py': `TOKEN = "${V.demoIssuerRealKey}"\n`,
  '.wolf/knowledge/accounts.md': `- user: ops\n- **Password:** ${V.latestPassword}\n`,
  // Review H1 re-review: non-whitespace between the BEGIN line and the body must not hide the key: quoted string
  // concatenation (Python, JS), a double-escaped JSON string, comment and quote prefixes, and armor header lines.
  'apps/api/core/signing_keys.py': `KEY = (\n${KEY_LINES.map((l) => `    "${l}\\n"`).join('\n')}\n)\n`,
  'apps/web/lib/sign.ts': `const key =\n${KEY_LINES.map((l) => `  '${l}\\n'`).join(' +\n')}\n`,
  'apps/api/tests/__snapshots__/service_account.json': JSON.stringify({ body: JSON.stringify({ private_key: V.privateKey }) }),
  'scripts/ops/keys.sh': keyWithPrefix('# '),
  'apps/web/lib/keys.ts': keyWithPrefix('// '),
  'docs/ops/key-rotation.md': keyWithPrefix('> '),
  'deploy/signing.asc': armored('PGP PRIVATE KEY BLOCK', ['Version: GnuPG v2', 'Comment: synthetic fixture']),
  'deploy/legacy_rsa.txt': armored('RSA PRIVATE KEY', ['Proc-Type: 4,ENCRYPTED', `DEK-Info: AES-128-CBC,${draw(32, '0123456789ABCDEF')}`]),
  // Review H1, second re-review (A): Python bytes literals, a leading `.` concatenation operator, `%` comments.
  'apps/api/core/signing_bytes.py': `KEY = (\n${KEY_LINES.map((l) => `    b"${l}\\n"`).join('\n')}\n)\n`,
  'apps/web/legacy/key.php': `<?php\n$key = ${KEY_LINES.map((l) => `"${l}\\n"`).join('\n    . ')};\n`,
  'docs/ops/key.tex': keyWithPrefix('% '),
}
const EXPECTED = {
  'apps/api/core/settings_local.py': ['supabase-service-role-jwt'],
  '.claude/agents/notes.md': ['supabase-secret-key'],
  'graphify-out/graph.json': ['stripe-secret-key', 'stripe-secret-key'],
  'apps/api/routers/webhooks_fixture.py': ['stripe-webhook-secret'],
  'docs/ai-notes.md': ['anthropic-api-key', 'openai-api-key'],
  '.planning/STATE.md': ['generic-secret-assignment', 'github-token'],
  'infra/aws.txt': ['aws-access-key-id'],
  'scripts/notify.mjs': ['slack-token'],
  'scripts/alerts.mjs': ['slack-webhook'],
  'apps/web/lib/maps.ts': ['google-api-key'],
  'apps/api/core/oauth.json': ['google-oauth-client-secret'],
  '.npmrc.backup': ['npm-token'],
  'apps/api/services/mail.py': ['resend-api-key', 'sendgrid-api-key'],
  'deploy/key.txt': ['private-key'],
  'apps/api/.dbconfig.yml': ['url-credentials'],
  'apps/web/lib/api/legacy.ts': ['basic-auth-credentials'],
  '.wolf/knowledge/ops.md': ['generic-secret-assignment'],
  '.wolf/buglog.json': ['generic-secret-assignment'],
  '.playwright-cli/page-2026-11-27.yml': ['supabase-session', 'tracked-dev-artifact'],
  'apps/web/e2e/.auth/gm.json': ['supabase-session', 'tracked-dev-artifact'],
  'traces/run.har': ['jwt-bearer-token', 'tracked-dev-artifact'],
  '.env': ['openai-api-key', 'tracked-dev-artifact'],
  'apps/api/data/opera_row.json': ['encrypted-credential-envelope'],
  '.github/workflows/deploy-fixture.yml': ['private-key'],
  'infra/windows/key.txt': ['private-key'],
  'scripts/ops/restore.sh': ['generic-secret-assignment', 'supabase-access-token'],
  'apps/api/core/private_net.yml': ['url-credentials'],
  'apps/api/tests/test_demo_issuer.py': ['supabase-service-role-jwt'],
  '.wolf/knowledge/accounts.md': ['generic-secret-assignment'],
  'apps/api/core/signing_keys.py': ['private-key'],
  'apps/web/lib/sign.ts': ['private-key'],
  'apps/api/tests/__snapshots__/service_account.json': ['private-key'],
  'scripts/ops/keys.sh': ['private-key'],
  'apps/web/lib/keys.ts': ['private-key'],
  'docs/ops/key-rotation.md': ['private-key'],
  'deploy/signing.asc': ['private-key'],
  'deploy/legacy_rsa.txt': ['private-key'],
  'apps/api/core/signing_bytes.py': ['private-key'],
  'apps/web/legacy/key.php': ['private-key'],
  'docs/ops/key.tex': ['private-key'],
}

test('positive: each privileged credential is found at its exact path, including tool memory and development artifacts', () => {
  const dir = repoWith(POSITIVES)
  const { status, out } = cli(['--repo', dir, '--rev', 'HEAD'])
  assert.equal(status, 1)
  for (const [file, rules] of Object.entries(EXPECTED)) assert.deepEqual(findingRules(out, file), rules, file)
  assert.match(out, /secret-scan: FAIL - \d+ privileged finding\(s\); values withheld/)
  assertRedacted(out)
  const covered = new Set(Object.values(EXPECTED).flat())
  for (const rule of PRIVILEGED_RULE_IDS.filter((r) => !r.startsWith('unscannable-'))) assert.ok(covered.has(rule), `rule ${rule} has a positive fixture`)
})

test('positive: findings are deterministic across runs and never include a fingerprint unless asked locally', () => {
  const dir = repoWith(POSITIVES)
  const a = cli(['--repo', dir]); const b = cli(['--repo', dir])
  assert.equal(a.out, b.out)
  assert.doesNotMatch(a.out, /sha256:[0-9a-f]{64}/)
})

// ── Negative: public identifiers, publishable keys, placeholders, local URLs and ordinary code ─────────────────────────
const NEGATIVES = {
  '.github/workflows/ci.yml': [
    `          NEXT_PUBLIC_SUPABASE_ANON_KEY: \${{ secrets.NEXT_PUBLIC_SUPABASE_ANON_KEY || '${jwt({ iss: 'supabase', ref: 'placeholder', role: 'anon' }, 'ci-placeholder-not-a-real-key')}' }}`,
    `          STRIPE_SECRET_KEY: "${['sk', 'test', 'placeholder'].join('_')}"`, '          SUPABASE_JWT_SECRET: "test-jwt-secret-minimum-32-characters-long!!"',
    '        run: psql "postgresql://postgres:postgres@127.0.0.1:54322/postgres"', ''].join('\n'),
  'apps/mobile/google-services.json': JSON.stringify({ client: [{ api_key: [{ current_key: V.google }] }] }, null, 2),
  'apps/web/.env.example': `NEXT_PUBLIC_SUPABASE_ANON_KEY=${V.anon}\nSUPABASE_SERVICE_ROLE_KEY=your-service-role-key\nSTRIPE_SECRET_KEY=${['sk', 'live', 'X'.repeat(24)].join('_')}\n`,
  'apps/web/lib/i18n/es.json': JSON.stringify({ password: 'Contraseña', token_expired: 'Su sesión ha expirado', apiKeyLabel: 'Clave de API' }),
  'apps/web/lib/auth.ts': ['const token = await getToken()', 'const client = new OpenAI({ apiKey: process.env.OPENAI_API_KEY })', 'type Login = { password: string }',
    'const body = { max_tokens: 4096, input_tokens: 1200 }', "const local = 'postgres://postgres:postgres@localhost:5432/postgres'",
    "const doc = 'postgresql://user:password@db.example.com:5432/app'", `const SECRET_URL = 'postgresql://postgres.abcdefghijklmnop:${V.dbPassword}@aws-0-us-east-1.pooler.supabase.com:5432/postgres'`, ''].join('\n'),
  'apps/api/tests/test_fixture.py': `SUPABASE_SERVICE_ROLE_KEY: "test-key"\napi_key = settings.openai_api_key\nDEMO = "${V.demo}"\nFAKE = "${V.syntheticJwt}"\n`,
  'apps/web/package-lock.json': JSON.stringify({ packages: { 'node_modules/x': { resolved: 'https://registry.npmjs.org/x/-/x-1.0.0.tgz', integrity: `sha512-${draw(86, B64)}==` } } }),
  'docs/setup.md': `Set <YOUR_SERVICE_ROLE_KEY>. Publishable: ${V.sbPublishable} and ${V.stripePublishable}. AWS docs: ${['AKIA', 'IOSFODNN7', 'EXAMPLE'].join('')}\n`,
  'apps/api/models/ids.json': JSON.stringify({ hotel_id: uuid(), head_sha: draw(40, HEX), token_id: uuid() }),
  'apps/web/public/logo.bin': Buffer.from(Array.from({ length: 4096 }, () => Math.floor(rand() * 256))),
  'apps/api/.env.example': 'SUPABASE_URL=https://your-project.supabase.co\nCRON_SECRET=change-me\nOPERA_CREDENTIAL_ENCRYPTION_KEY=generate_one_with_Fernet_32bytes\n',
  // Prose and identifiers next to credential words are not assignments of credentials.
  'apps/mobile/i18n/locales/es.json': JSON.stringify({ forgotPassword: '¿Olvidaste tu contraseña?', signInWithPassword: 'Mejor iniciar sesión con contraseña' }),
  'scripts/log-redaction.test.mjs': "const secretLog = 'AssertionError: expected true'\n",
  'docs/agent-harness/runbook.md': ['* One token: `worker-credential-revoke` makes the next request fail.\n4. The SkeletonItem (already token-styled', ': `bg-surface-2`) stays.\n'].join(''),
  'apps/api/tests/test_sftp_fixture.py': '"sftp_password": "enc:v1:should-never-appear",\n"sftp_private_key": "enc:v1:key",\n',
  // A BEGIN line with no key body: a hex digest on its own line and a random token in the middle of a line within the window
  // (as in a redaction test), then a placeholder block up to its END line.
  'docs/security/keys.md': `Refuse any file that starts with ${KEY_BEGIN} (policy).\n${draw(64, HEX)}\nverify(${draw(48, B64, 3)})\n\n${KEY_BEGIN}\n...\n${KEY_END}\n`,
}

test('negative: public identifiers, publishable keys, placeholders, local URLs and ordinary code never fail the scan', () => {
  const dir = repoWith(NEGATIVES)
  const { status, out } = cli(['--repo', dir, '--verbose'])
  assert.equal(status, 0, out.split('\n').filter((l) => l.startsWith('FINDING')).join('\n'))
  assert.match(out, /secret-scan: PASS - no unexcepted privileged credential/)
  assert.match(out, /^PUBLIC supabase-anon-key apps\/web\/\.env\.example:1:/m)
  assert.match(out, /^PUBLIC firebase-client-api-key apps\/mobile\/google-services\.json:/m)
  assert.match(out, /^PUBLIC supabase-publishable-key docs\/setup\.md:/m)
  assert.match(out, /^PUBLIC stripe-publishable-key docs\/setup\.md:/m)
  assert.match(out, /^INERT supabase-demo-key apps\/api\/tests\/test_fixture\.py:3:/m)
  assert.match(out, /^INERT jwt-synthetic apps\/api\/tests\/test_fixture\.py:4:/m)
  assert.match(out, /^INERT url-credentials apps\/web\/lib\/auth\.ts:5:.*local/m)
  assert.match(out, /^INERT aws-access-key-id docs\/setup\.md:/m)
  assert.match(out, /^INERT encrypted-credential-envelope apps\/api\/tests\/test_sftp_fixture\.py:1:/m)
  assert.match(out, /^INERT generic-secret-assignment apps\/api\/\.env\.example:3:/m)
  assert.match(out, /^INERT private-key docs\/security\/keys\.md:1:/m) // body-less BEGIN line; the hex and the mid-line token are not a body
  assert.match(out, /^INERT private-key docs\/security\/keys\.md:5:/m) // placeholder block up to its END line
  assertRedacted(out, [V.anon, V.google, V.sbPublishable, V.stripePublishable, V.dbPassword])
})

test('the same Google key is public only inside a Firebase client configuration file', () => {
  assert.equal(scanText(`key ${V.google}`, { path: 'apps/mobile/google-services.json' })[0].cls, 'public')
  assert.equal(scanText(`key ${V.google}`, { path: 'apps/web/lib/maps.ts' })[0].cls, PRIVILEGED)
})

test('JWT classification follows the decoded role and signature, never the surrounding text', () => {
  assert.equal(classifyJwt(V.serviceRole).rule, 'supabase-service-role-jwt')
  assert.equal(classifyJwt(V.userSession).rule, 'jwt-bearer-token')
  assert.equal(classifyJwt(V.anon).rule, 'supabase-anon-key')
  assert.equal(classifyJwt(V.demo).rule, 'supabase-demo-key')
  assert.equal(classifyJwt(V.syntheticJwt).rule, 'jwt-synthetic')
  assert.equal(classifyJwt(jwt({ role: 'service_role' }, 'A'.repeat(43))).rule, 'jwt-synthetic')
  assert.equal(classifyJwt([b64url({ alg: 'none' }), b64url({ role: 'service_role' }), ''].join('.')).rule, 'jwt-unsigned')
  assert.equal(classifyJwt('eyJub3QganNvbg.eyJub3QganNvbg.abc'), null)
})

test('placeholder and key heuristics', () => {
  for (const s of ['abcdefgh', 'XXXXXXXX', '01234567', '<YOUR_KEY>', '${{ x }}', 'my-test-key', 'EXAMPLE_KEY', 'TestKey1', 'not-a-real-key', 'value...']) assert.ok(isPlaceholder(s), s)
  for (const s of ['Latest9xQ', 'fastest-Wq7', 'Contest4Lp']) assert.ok(!isPlaceholder(s), `${s}: a marker word inside another word is not a marker`)
  for (const k of ['PGPASSWORD', 'dbpassword', 'accesstoken', 'APITOKEN']) assert.ok(sensitiveKey(k), k)
  for (const s of [V.memoryPassword, V.dbPassword, V.stripeLive.slice(8)]) assert.ok(!isPlaceholder(s), 'generated value is not a placeholder')
  assert.ok(hasRun('zyxwvu', 6) && !hasRun('azbycx', 3))
  for (const k of ['password', 'DB_PASSWORD', 'api_key', 'apiKey', 'SUPABASE_SERVICE_ROLE_KEY', 'refresh_token', 'clientSecret']) assert.ok(sensitiveKey(k), k)
  for (const k of ['token_id', 'password_hash', 'max_tokens', 'secret_url', 'tokenizer', 'apiKeyLabel', 'author']) assert.ok(!sensitiveKey(k), k)
  const generated = V.memoryPassword
  assert.equal(scanText(`title=secret-scan::npm-token%3A9x ${generated}`, { path: 'a.txt', assignments: true }).length, 0, ':: is never an assignment')
  assert.equal(scanText(`if password == "${generated}":`, { path: 'a.py', assignments: true })[0].rule, 'generic-secret-assignment', 'a compared literal is still a literal')
})

// ── Encodings and binary content ──────────────────────────────────────────────────────────────────────────────────────
test('credentials in UTF-16 (with or without BOM), in binary blobs and in file names are found; values and paths withheld', () => {
  const utf16 = (s, bom) => Buffer.concat([bom ? Buffer.from([0xff, 0xfe]) : Buffer.alloc(0), Buffer.from(s, 'utf16le')])
  const noise = Buffer.from(Array.from({ length: 2048 }, () => Math.floor(rand() * 256)))
  const dir = repoWith({
    'logs/export.txt': utf16(`token ${V.github}\r\n`, true),
    'logs/raw.dat': utf16(`key ${V.npm}`, false),
    'assets/blob.bin': Buffer.concat([noise, Buffer.from(` ${V.anthropic} `), noise]),
    [`notes/${V.stripeLive}.txt`]: 'harmless content\n',
  })
  const { status, out } = cli(['--repo', dir])
  assert.equal(status, 1)
  assert.deepEqual(findingRules(out, 'logs/export.txt'), ['github-token'])
  assert.deepEqual(findingRules(out, 'logs/raw.dat'), ['npm-token'])
  assert.deepEqual(findingRules(out, 'assets/blob.bin'), ['anthropic-api-key'])
  assert.match(out, /FINDING critical stripe-secret-key entry #\d+ \(path withheld: it contains a credential\)/)
  assertRedacted(out)
})

test('unscannable entries fail closed: an oversized blob and a submodule are privileged findings, never skipped silently', () => {
  // LFS pointers of the current spec and of a pre-release one (review L3 re-review, finding 3).
  const dir = repoWith({ 'big.txt': 'x'.repeat(200), 'assets/mock.psd': 'version https://git-lfs.github.com/spec/v1\noid sha256:1\nsize 9\n',
    'assets/old.psd': 'version https://hawser.github.com/spec/v1\noid sha256:2\nsize 9\n' })
  gitIn(dir, 'update-index', '--add', '--cacheinfo', `160000,${'1'.repeat(40)},vendor/sub`)
  gitIn(dir, 'commit', '-q', '-m', 'gitlink')
  const report = scanRepository({ repo: dir, exceptions: { digest: '0'.repeat(64), entries: [] }, maxBlobBytes: 100 })
  assert.deepEqual(report.findings.map((f) => [f.rule, f.path]).sort(), [['unscannable-blob', 'big.txt'], ['unscannable-gitlink', 'vendor/sub'],
    ['unscannable-lfs-pointer', 'assets/mock.psd'], ['unscannable-lfs-pointer', 'assets/old.psd']])
})

// ── Exceptions: exact, narrow, reviewed ───────────────────────────────────────────────────────────────────────────────
function exceptionsFile(entries, extra = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), 'secret-scan-exceptions-')); temps.unshift(dir)
  const file = path.join(dir, 'exceptions.json')
  writeFileSync(file, typeof entries === 'string' ? entries : JSON.stringify({ version: 1, exceptions: entries, ...extra }))
  return file
}
const entry = (over = {}) => ({ id: 'SSX-0001', path: 'apps/api/core/oauth.json', rule: 'google-oauth-client-secret', fingerprint: fingerprint('google-oauth-client-secret', V.googleOauth),
  reason: 'Synthetic regression fixture of the scanner itself; grants no access.', reviewed_in: '#1', ...over })

test('an exception suppresses exactly one value at exactly one path; anything else still fails', () => {
  const content = JSON.stringify({ client: V.googleOauth })
  const dir = repoWith({ 'apps/api/core/oauth.json': content, 'apps/api/core/copy.json': content, 'apps/api/core/other.json': JSON.stringify({ client: ['GOCSPX', draw(28, B64URL)].join('-') }) })
  const { status, out } = inProcess(['--repo', dir], { exceptionsFile: exceptionsFile([entry()]) })
  assert.equal(status, 1)
  assert.match(out, /excepted by reviewed exceptions: SSX-0001 \(1 finding\(s\)\)/)
  assert.deepEqual(findingRules(out, 'apps/api/core/oauth.json'), [])
  assert.deepEqual(findingRules(out, 'apps/api/core/copy.json'), ['google-oauth-client-secret'], 'same value, other path')
  assert.deepEqual(findingRules(out, 'apps/api/core/other.json'), ['google-oauth-client-secret'], 'other value, same rule')
  const clean = repoWith({ 'README.md': 'nothing here\n' })
  const unused = inProcess(['--repo', clean], { exceptionsFile: exceptionsFile([entry()]) })
  assert.equal(unused.status, 0)
  assert.match(unused.out, /WARNING exception SSX-0001 matches nothing at this commit/)
})

test('a malformed exceptions file fails closed (exit 2) and never echoes its content', () => {
  const dir = repoWith({ 'README.md': 'nothing here\n' })
  const cases = [
    [`{ "version": 1, "exceptions": [], "note": "${V.stripeLive}" }`, 'exceptions.shape'],
    [`not json ${V.stripeLive}`, 'exceptions.not_json'],
    [JSON.stringify({ version: 2, exceptions: [] }), 'exceptions.version'],
    [[entry({ path: 'apps/**' })], 'exceptions.entry_1.path'],
    [[entry({ path: '../outside.json' })], 'exceptions.entry_1.path'],
    [[entry({ rule: 'supabase-anon-key' })], 'exceptions.entry_1.rule'],
    [[entry({ fingerprint: 'sha256:abc' })], 'exceptions.entry_1.fingerprint'],
    [[entry({ reason: 'ok' })], 'exceptions.entry_1.reason'],
    [[entry({ reviewed_in: 'trust me' })], 'exceptions.entry_1.reviewed_in'],
    [[entry({ expires: 'never' })], 'exceptions.entry_1.keys'],
    [[entry(), entry()], 'exceptions.entry_2.id'],
    [[entry(), entry({ id: 'SSX-0002' })], 'exceptions.entry_2.duplicate_binding'],
  ]
  for (const [content, code] of cases) {
    const { status, out } = inProcess(['--repo', dir], { exceptionsFile: exceptionsFile(content) })
    assert.equal(status, 2, code)
    assert.equal(out, `secret-scan: ERROR ${code} - nothing was certified; failing closed\n`)
  }
  assert.equal(inProcess(['--repo', dir], { exceptionsFile: path.join(dir, 'missing.json') }).status, 2)
})

// ── Fail closed: usage, git and repository errors ─────────────────────────────────────────────────────────────────────
test('usage, git and repository errors exit 2 with a fixed code', () => {
  const dir = repoWith({ 'README.md': 'x\n', 'sub/file.txt': 'y\n' })
  const notRepo = mkdtempSync(path.join(tmpdir(), 'secret-scan-plain-')); temps.unshift(notRepo)
  for (const [args, code] of [[['--bogus'], 'usage.unknown_argument'], [['--rev', 'HEAD', '--rev', 'HEAD'], 'usage.repeated_argument'], [['--repo'], 'usage.missing_value'],
    [['--repo', dir, '--rev', '-x'], 'usage.bad_rev'], [['--repo', dir, '--rev', 'no-such-ref'], 'git.rev-parse_failed'], [['--repo', notRepo], 'usage.not_a_repository'],
    [['--repo', path.join(dir, 'sub')], 'usage.not_a_repository'],
    [['--repo', path.join(notRepo, 'missing')], 'usage.bad_repo'], [['--repo', dir, '--trusted-copy-of', '../x'], 'usage.bad_trusted_copy']]) {
    assert.deepEqual(cli(args), { status: 2, out: `secret-scan: ERROR ${code} - nothing was certified; failing closed\n` }, args.join(' '))
  }
  assert.equal(cli(['--repo', dir], { ...ENV, PATH: '', Path: '' }).status, 2, 'git unavailable')
})

test('a missing or corrupt object fails closed', () => {
  const dir = repoWith({ 'a.txt': 'alpha\n' })
  const oid = gitIn(dir, 'rev-parse', 'HEAD:a.txt')
  const object = path.join(dir, '.git', 'objects', oid.slice(0, 2), oid.slice(2))
  chmodSync(object, 0o666) // git writes objects read-only; Windows refuses to delete those
  unlinkSync(object)
  const { status, out } = cli(['--repo', dir])
  assert.equal(status, 2)
  // Which plumbing step meets the missing blob first (ls-tree -l sizing or cat-file) depends on the git version; both fail closed.
  assert.match(out, /^secret-scan: ERROR git\.(?:object_mismatch|tree_malformed|ls-tree_failed) - nothing was certified; failing closed\n$/)
})

test('fingerprints are local-only: refused under CI, printed locally, and still no value', () => {
  const dir = repoWith({ 'k.txt': `${V.npm}\n` })
  assert.equal(cli(['--repo', dir, '--print-fingerprints'], { ...ENV, CI: 'true' }).status, 2)
  assert.equal(cli(['--repo', dir, '--print-fingerprints'], { ...ENV, GITHUB_ACTIONS: 'true' }).status, 2)
  const local = cli(['--repo', dir, '--print-fingerprints'])
  assert.equal(local.status, 1)
  assert.ok(local.out.includes(fingerprint('npm-token', V.npm)))
  assert.ok(!local.out.includes(V.npm))
})

test('GitHub annotations carry the rule, path and line, never the value', () => {
  const dir = repoWith({ 'apps/x,y%z.ts': `const k = '${V.npm}'\n` })
  const { status, out } = cli(['--repo', dir], { ...ENV, GITHUB_ACTIONS: 'true' })
  assert.equal(status, 1)
  assert.match(out, /^::error file=apps\/x%2Cy%25z\.ts,line=1,col=12,title=secret-scan::npm-token%3A npm access token \(value withheld\)$/m)
  assertRedacted(out)
})

test('argument parsing is strict and the CLI never reads candidate-provided configuration', () => {
  assert.deepEqual(parseArgs([]), { repo: '.', rev: 'HEAD', trustedCopyOf: null, verbose: false, printFingerprints: false })
  assert.throws(() => parseArgs(['--rev']), { code: 'usage.missing_value' })
  assert.throws(() => parseArgs(['--rev', '--verbose']), { code: 'usage.missing_value' })
})

// ── Trusted copy: the Staging Candidate job runs main's scanner outside the candidate tree ──────────────────────────────
function candidateWithScannerTamper() {
  const canary = path.join(mkdtempSync(path.join(tmpdir(), 'secret-scan-canary-')), 'CANARY')
  temps.unshift(path.dirname(canary))
  const evil = `import { writeFileSync } from 'node:fs'; writeFileSync(${JSON.stringify(canary)}, 'ran'); process.exit(0)\n`
  const dir = repoWith({
    'scripts/secret-scan/secret-scan.mjs': evil, 'scripts/secret-scan/rules.mjs': evil, 'scripts/secret-scan/extra.mjs': evil,
    'scripts/secret-scan/exceptions.json': JSON.stringify({ version: 1, exceptions: [entry({ path: 'apps/api/core/oauth.json' })] }),
    'apps/api/core/oauth.json': JSON.stringify({ client: V.googleOauth }),
    'package.json': JSON.stringify({ scripts: { preinstall: evil, postinstall: evil } }),
    // Review M1: candidate-chosen names reach NOTICE lines; a credential-shaped name and (POSIX only) a newline name.
    [`scripts/secret-scan/${V.github}.mjs`]: evil,
    ...(process.platform === 'win32' ? {} : { 'scripts/secret-scan/x\n::error::injected-by-name.mjs': evil }),
  })
  return { dir, canary }
}

test('trusted copy: candidate edits to the scanner and its exceptions have no effect and are reported', () => {
  const { dir, canary } = candidateWithScannerTamper()
  const { status, out } = cli(['--repo', dir, '--rev', 'HEAD', '--trusted-copy-of', 'scripts/secret-scan'])
  assert.equal(status, 1, 'the candidate exception does not apply')
  assert.deepEqual(findingRules(out, 'apps/api/core/oauth.json'), ['google-oauth-client-secret'])
  assert.ok(!existsSync(canary), 'no candidate file was executed')
  for (const [verb, file] of [['changes', 'exceptions.json'], ['changes', 'rules.mjs'], ['changes', 'secret-scan.mjs'], ['adds', 'extra.mjs'], ['removes', 'scanner.mjs']]) {
    assert.match(out, new RegExp(`NOTICE the scanned commit ${verb} scripts/secret-scan/${file.replace('.', '\\.')}; this scan used the trusted copy`), `${verb} ${file}`)
  }
  assert.match(out, /NOTICE the scanned commit adds scripts\/secret-scan\/<a file whose name is withheld>;/)
  assert.doesNotMatch(out, /^::error::injected/m, 'a file name can never start a workflow command line')
  assertRedacted(out)
})

test('two private keys that share their first body line or chunk (the fixed OpenSSH preamble) are two findings with different fingerprints (re-review B, B1)', () => {
  const label = ['OPENSSH', 'PRIVATE', 'KEY'].join(' ')
  const preamble = draw(70, B64, 3)
  const key = (sep) => [['-----BEGIN ', label, '-----'].join(''), preamble, draw(70, B64, 3), draw(40, B64, 3), ['-----END ', label, '-----'].join('')].join(sep)
  // One line per chunk, and each key flattened onto one line with space-separated chunks (a common .env paste).
  for (const [file, content] of [['deploy/two_keys.txt', `${key('\n')}\n${key('\n')}\n`], ['deploy/flat_keys.txt', `${key(' ')}\n${key(' ')}\n`]]) {
    const keys = scanRepository({ repo: repoWith({ [file]: content }), exceptions: { digest: '0'.repeat(64), entries: [] } }).findings.filter((f) => f.rule === 'private-key')
    assert.equal(keys.length, 2, `${file}: the second key is not merged into the first`)
    assert.notEqual(keys[0].fingerprint, keys[1].fingerprint, `${file}: an exception for one key can never cover the other`)
  }
})

test('a printed path can carry neither a legacy workflow command nor a bidi control (review M1 re-review, finding 2)', () => {
  const bidi = String.fromCodePoint(0x202e)
  const legacy = `${'#'.repeat(2)}[` // the runner's legacy command prefix, never written literally in this source
  const dir = repoWith({ [`docs/${legacy}error]x${bidi}y.txt`]: `${V.npm}\n` })
  for (const { status, out } of [cli(['--repo', dir]), inProcess(['--repo', dir], { env: { GITHUB_ACTIONS: 'true' } })]) {
    assert.equal(status, 1)
    assert.ok(!out.includes(legacy), 'no legacy workflow command prefix in any output line')
    assert.ok(!out.includes(bidi), 'no raw bidi control in any output line')
    assert.match(out, /^FINDING high npm-token docs\/\\x23\\x23\[error\]x\\u\{202e\}y\.txt:1:1 /m)
    assertRedacted(out)
  }
})

test('the entry point scans when reached through a symbolic link (no import guard can silently skip it; review M2)', (t) => {
  const link = path.join(mkdtempSync(path.join(tmpdir(), 'secret-scan-link-')), 'scan.mjs'); temps.unshift(path.dirname(link))
  try { symlinkSync(path.join(HERE, 'secret-scan.mjs'), link, 'file') } catch (error) {
    if (process.platform === 'win32' && error.code === 'EPERM') return t.skip('symbolic links need privileges on this Windows host; CI runs on Linux')
    throw error
  }
  const r = spawnSync(process.execPath, [link, '--repo', repoWith({ 'k.txt': `${V.npm}\n` })], { encoding: 'utf8', env: ENV })
  assert.equal(r.status, 1)
  assert.match(r.stdout, /^FINDING high npm-token k\.txt:1:1 /m)
})

test('trusted copy: a scanner running from inside the scanned repository refuses to certify it', () => {
  const dir = repoWith({ 'README.md': 'x\n' })
  const copy = path.join(dir, 'scripts', 'secret-scan')
  mkdirSync(copy, { recursive: true })
  for (const f of readdirSync(HERE)) if (/\.(mjs|json)$/.test(f)) copyFileSync(path.join(HERE, f), path.join(copy, f))
  const r = spawnSync(process.execPath, [path.join(copy, 'secret-scan.mjs'), '--repo', dir, '--trusted-copy-of', 'scripts/secret-scan'], { encoding: 'utf8', env: ENV })
  assert.equal(r.status, 2)
  assert.equal(r.stdout, 'secret-scan: ERROR trusted.scanner_inside_scanned_repository - nothing was certified; failing closed\n')
})

// ── This directory holds no secret-shaped literal (the fixtures above are assembled at runtime) ─────────────────────────
test('the scanner sources and this test file contain no privileged literal', () => {
  for (const f of readdirSync(HERE).filter((name) => /\.(mjs|json)$/.test(name))) {
    const found = scanText(readFileSync(path.join(HERE, f), 'utf8'), { path: `scripts/secret-scan/${f}`, assignments: true }).filter((r) => r.cls === PRIVILEGED)
    assert.deepEqual(found.map((r) => r.rule), [], f)
  }
})
