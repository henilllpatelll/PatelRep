#!/usr/bin/env node
// PatelRep launch guard (DH-01): a user-level, fail-closed Claude Code hook. Reviewed source lives here; the owner installs a
// copy taken from trusted main (git objects, not a work tree) into the user's Claude hooks directory and registers it in the
// user settings with register-hooks.mjs. It is never registered in this repository's .claude/settings.json: a stale checkout
// would not contain it, which is the failure it exists to catch.
//
// When a tool call involves PatelRep, the guard requires the session to have been LAUNCHED in a PatelRep checkout whose V2
// policy configuration is present and equal (LF-normalized SHA-256) to an owner-pinned set, both AT LAUNCH and NOW. Otherwise
// every privileged tool is denied (exit 2). Read-only tools stay available (except credential paths) so an unverified session
// can still report. Sessions that do not involve PatelRep are unaffected, apart from the self-protection rule.
//
// ENFORCEMENT POINT. Claude Code has no hook that can stop a session from starting, and it loads hooks when the session starts.
// So the SessionStart entry verifies the launch checkout and writes a write-once record for the session (review H1); it prints
// a banner but cannot block. Enforcement happens at the first privileged tool invocation (PreToolUse): it needs a VERIFIED
// launch record for this session AND a checkout that still verifies. Fixing a stale checkout in place therefore never unlocks
// a running session; relaunch. Project SessionStart hooks of a stale checkout still run before any tool call (DH-02 residual).
//
// It adds a check and never relaxes one: the V2 policy hook still makes every per-call decision. The decision does not depend
// on the permission mode, and exit 2 blocks in every mode, bypassPermissions included. Configuration comes from argv; the one
// environment input, CLAUDE_PROJECT_DIR, is cross-checked against the launch directory Claude Code reports at SessionStart and
// the transcript location. Diagnostics are fixed codes: no path, command, tool input or file content is echoed.
//
//   hook:    node <wrapper> --pins <pins.json> --home <home> [--session-start]   (reads the hook event on stdin)
//   owner:   node <guard> --pins <pins.json> --pin <checkout> [--ref origin/main] [--expect <40-hex>] [--label text] [--replace]
//            node <guard> --pins <pins.json> --home <home> --verify <checkout>
import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

/** The repository's GitHub origin, anchored at the host (a URL that merely contains the path is not PatelRep). */
export const ORIGIN_RE = /^(?:https:\/\/(?:[^@/]+@)?github\.com\/|git@github\.com:|ssh:\/\/git@github\.com(?::22)?\/)henilllpatelll\/PatelRep(?:\.git)?\/?$/i
export const POLICY_COMMAND = 'node "$CLAUDE_PROJECT_DIR/.claude/hooks/local-hook.mjs" policy'
export const FIXED_PINNED = Object.freeze(['.claude/settings.json', '.claude/hooks/local-hook.mjs', '.claude/hooks/policy-hook.mjs',
  'docs/developer-harness-v2/contract.json', 'docs/developer-harness-v2/bypass-scopes.json'])
/** The V2 policy closure every pin set must cover (floor; pin() walks the real closure and pins exactly FIXED + closure). */
export const REQUIRED_CLOSURE = Object.freeze(['policy-engine', 'path-policy', 'command-policy', 'policy-common', 'github-write-policy',
  'bypass-authorization', 'bypass-digest', 'bypass-git-index', 'shell-recognizer', 'command-tools', 'file-command-policy',
  'http-request-policy', 'github-api-policy', 'writer-options', 'git-policy'].map((m) => `scripts/developer-harness-v2/${m}.mjs`))
const HOOK_ENTRIES = ['.claude/hooks/local-hook.mjs', '.claude/hooks/policy-hook.mjs']
/** policy-hook.mjs loads policy-engine, bypass-digest and bypass-git-index through pathToFileURL (all REQUIRED_CLOSURE members). */
const POLICY_HOOK_COMPUTED_IMPORTS = 3
/** Tools that change no file, repository or remote state, so an unverified session can still report. */
export const READ_ONLY_TOOLS = new Set(['Read', 'Grep', 'Glob', 'LS', 'NotebookRead', 'TodoWrite', 'TodoRead', 'AskUserQuestion', 'ToolSearch',
  'SendMessage', 'BashOutput', 'TaskList', 'TaskGet', 'TaskOutput', 'EnterPlanMode', 'ExitPlanMode'])
/** Launch sources at which Claude Code (re)loads the session's hooks, so a VERIFIED launch record may be created. */
const LAUNCH_SOURCES = new Set(['startup', 'resume'])
const CREDENTIAL_PATH_RE = /(^|[\\/])(\.env(\.[^\\/]*)?|[^\\/]+\.(pem|p12|pfx|key)|\.credentials\.json|\.git-credentials|\.netrc|\.npmrc|\.claude\.json)$|[\\/]\.(ssh|aws|railway|supabase)[\\/]|[\\/]\.config[\\/]gh[\\/]/i
const CREDENTIAL_FILTER_RE = /\.env|\.pem|\.p12|\.pfx|credentials|\.netrc|\.npmrc|\.git-credentials|\.claude\.json|id_rsa|id_ed25519/i
const MAX_INPUT = 5 * 1024 * 1024
const MAX_PINS = 1024 * 1024
/** Keys the unpinned settings.local.json may not carry: they execute commands, load code, or set the session environment. */
const LOCAL_EXEC_KEY_RE = /^(hooks|statusLine|apiKeyHelper|awsAuthRefresh|awsCredentialExport|otelHeadersHelper|[A-Za-z]*Helper|enabledPlugins|extraKnownMarketplaces|enableAllProjectMcpServers|enabledMcpjsonServers)$/
/** Variables the pinned project settings must not set: they redirect identity, home, node, git or the shell, or make V2 inert. */
const PROTECTED_ENV_RE = /^(CLAUDE_PROJECT_DIR|CLAUDE_CONFIG_DIR|CLAUDE_CODE_[A-Z_]*|USERPROFILE|HOME|HOMEDRIVE|HOMEPATH|APPDATA|LOCALAPPDATA|PATH|PATHEXT|COMSPEC|SHELL|BASH_ENV|ENV|NODE_OPTIONS|NODE_PATH|GIT_[A-Z_]*|GITHUB_ACTIONS|RUNNER_TEMP|GITHUB_RUN_ID)$/i
const HEX64 = /^[0-9a-f]{64}$/
const HEX40 = /^[0-9a-f]{40}$/
const SAFE_REL = /^[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*$/
const SESSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{7,127}$/
const SESSIONS_DIR = 'patelrep-launch-guard.sessions'

/** Stable diagnostic codes. The text is fixed: nothing from the event, the file system or the pins is interpolated. */
export const CODES = Object.freeze({
  MALFORMED_EVENT: 'malformed hook event',
  SELF_PROTECTION: 'the launch guard, its pins, its session records and the user-level Claude settings are owner-only; edit them by hand outside Claude Code',
  CREDENTIAL_PATH: 'credential-like path in a PatelRep context',
  LAUNCHED_OUTSIDE: 'PatelRep is touched from a session that was not launched in a PatelRep checkout',
  LAUNCH_UNPROVEN: 'cannot establish the launch directory (transcript path missing or outside the Claude projects directory)',
  LAUNCH_MISMATCH: 'the launch directory does not match the project directory',
  SESSION_NOT_VERIFIED: 'this session was not verified when it was launched (Claude Code loads hooks at launch); relaunch from a verified checkout',
  V2_INERT_ENVIRONMENT: 'the session environment marks a GitHub Actions runner, which makes the V2 policy hook inert',
  PINS_UNAVAILABLE: 'launch-guard pins missing, unreadable or invalid',
  NOT_PATELREP: 'the launch checkout is not a PatelRep checkout (origin remote does not match)',
  ALIAS_PATH: 'launch path is an alias (junction, symlink, 8.3 name or case variant); launch from the real path',
  SUBDIRECTORY: 'launched in a subdirectory, not the checkout root; project hooks load from the launch directory',
  SETTINGS_INVALID: '.claude/settings.json or settings.local.json is not valid JSON',
  SETTINGS_MISSING: '.claude/settings.json missing',
  POLICY_ENTRY_MISSING: '.claude/settings.json lacks the V2 PreToolUse policy entry (matcher "*", onFailure "block")',
  HOOKS_DISABLED: 'project settings set disableAllHooks',
  ENV_OVERRIDE: 'project settings override a protected environment variable',
  LOCAL_ENV: 'settings.local.json sets session environment variables; they belong in reviewed settings',
  LOCAL_EXEC_KEYS: 'settings.local.json sets command-executing keys; they belong in reviewed settings',
  PIN_MISMATCH: 'V2 policy files do not match any owner-pinned set (stale checkout, local modification, link, or pins need refreshing)',
  INTERNAL: 'internal error',
})
const deny = (...codes) => ({ allow: false, codes })

/** Git Bash style /c/Users/... -> C:/Users/... on Windows. */
const toNative = (p) => (process.platform === 'win32' && /^\/[a-zA-Z]\//.test(p) ? `${p[1]}:${p.slice(2)}` : p)
const norm = (p) => path.resolve(toNative(p)).replace(/\\/g, '/').replace(/\/+$/, '')
/** Real path of the nearest existing ancestor plus the remainder: expands 8.3 names, symlinks and junctions. */
function canon(p) {
  let current = path.resolve(toNative(p))
  const rest = []
  for (let i = 0; i < 256; i++) {
    try { return norm(path.join(realpathSync.native(current), ...rest)) } catch {
      const parent = path.dirname(current)
      if (parent === current) return norm(p)
      rest.unshift(path.basename(current))
      current = parent
    }
  }
  return norm(p)
}
const same = (a, b) => (process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b)
const within = (child, parent) => same(child, parent) || (process.platform === 'win32' ? child.toLowerCase().startsWith(`${parent.toLowerCase()}/`) : child.startsWith(`${parent}/`))
/** SHA-256 after CRLF->LF at the byte level (no lossy UTF-8 decoding); equals bypass-digest.contentDigest. */
export function sha256(buf) {
  const b = Buffer.from(buf)
  const out = Buffer.alloc(b.length)
  let n = 0
  for (let i = 0; i < b.length; i++) if (!(b[i] === 0x0d && b[i + 1] === 0x0a)) out[n++] = b[i]
  return createHash('sha256').update(out.subarray(0, n)).digest('hex')
}
function real(p) { try { return norm(realpathSync.native(p)) } catch { return norm(p) } }

/** Claude Code's project key for a launch directory (transcripts live in <home>/.claude/projects/<key>/). Lossy: see the session record. */
export const launchKey = (dir) => path.resolve(dir).replace(/[^A-Za-z0-9]/g, '-')
/** A GitHub Actions runner environment makes .claude/hooks/local-hook.mjs return before the V2 policy (review M1). */
const v2InertEnv = (env) => env.GITHUB_ACTIONS === 'true' && Boolean(env.RUNNER_TEMP) && Boolean(env.GITHUB_RUN_ID)

/** Root, origin URL, all remote URLs and repository markers of the checkout containing `start` (files only, no subprocess). */
export function findCheckout(start) {
  let dir = path.resolve(toNative(start))
  for (let i = 0; i < 64; i++) {
    const dotgit = path.join(dir, '.git')
    if (existsSync(dotgit)) {
      let gitDir = dotgit
      if (statSync(dotgit).isFile()) {
        const m = /^gitdir:\s*(.+)$/m.exec(readFileSync(dotgit, 'utf8'))
        if (!m) return null
        gitDir = path.resolve(dir, m[1].trim())
      }
      let commonDir = gitDir
      const cf = path.join(gitDir, 'commondir')
      if (existsSync(cf)) commonDir = path.resolve(gitDir, readFileSync(cf, 'utf8').trim())
      let origin = null
      const urls = []
      try {
        const cfg = readFileSync(path.join(commonDir, 'config'), 'utf8')
        for (const m of cfg.matchAll(/\[remote\s+"([^"]+)"\]([^[]*)/gi)) {
          const url = /^\s*url\s*=\s*(.+?)\s*$/im.exec(m[2])
          if (!url) continue
          urls.push(url[1])
          if (m[1] === 'origin') origin = url[1]
        }
      } catch { /* no config */ }
      // Repository markers catch a PatelRep checkout whose remotes were renamed, removed or aliased.
      const markers = ['apps/api/main.py', 'apps/api/routers/housekeeping.py', 'apps/web/package.json', 'supabase/migrations'].every((m) => existsSync(path.join(dir, ...m.split('/'))))
      return { root: real(dir), origin, urls, markers }
    }
    const parent = path.dirname(dir)
    if (parent === dir) return null
    dir = parent
  }
  return null
}

/** Strict identity (required for verification): `origin` is the PatelRep repository on GitHub. */
const isPatelRep = (co) => Boolean(co && typeof co.origin === 'string' && ORIGIN_RE.test(co.origin))
/** Broad scope (decides whether the guard applies): any remote on any host naming the repository, or the markers. */
const ANY_HOST_RE = /[/:]henilllpatelll\/PatelRep(?:\.git)?\/?$/i
const looksLikePatelRep = (co) => Boolean(co && (isPatelRep(co) || co.markers || co.urls.some((u) => ANY_HOST_RE.test(u))))

/** Strictly validated pins file. Throws on anything unexpected. */
export function loadPins(pinsPath) {
  const st = statSync(pinsPath)
  if (!st.isFile() || st.size > MAX_PINS) throw new Error('pins file is not a regular file of bounded size')
  const pins = JSON.parse(readFileSync(pinsPath, 'utf8'))
  if (!pins || pins.version !== 1 || !Array.isArray(pins.sets) || pins.sets.length === 0 || pins.sets.length > 16) throw new Error('pins file invalid or empty')
  for (const s of pins.sets) {
    if (!s || typeof s !== 'object' || !s.files || typeof s.files !== 'object' || Array.isArray(s.files)) throw new Error('pin set invalid')
    if (typeof s.commit !== 'string' || !HEX40.test(s.commit)) throw new Error('pin set commit invalid')
    const entries = Object.entries(s.files)
    if (entries.length > 256 || entries.some(([rel, d]) => !SAFE_REL.test(rel) || rel.split('/').includes('..') || typeof d !== 'string' || !HEX64.test(d))) throw new Error('pin set entry invalid')
    for (const p of [...FIXED_PINNED, ...REQUIRED_CLOSURE]) if (!Object.hasOwn(s.files, p)) throw new Error('pin set lacks a required file')
  }
  return pins
}

export function hasPolicyEntry(settings) {
  const pre = settings?.hooks?.PreToolUse
  if (!Array.isArray(pre)) return false
  return pre.some((e) => e && e.matcher === '*' && Array.isArray(e.hooks) &&
    e.hooks.some((h) => h && h.type === 'command' && h.command === POLICY_COMMAND && h.onFailure === 'block'))
}

function readJson(file) { return existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : null }

/** Problem codes for the checkout at `root` (empty array = verified). */
export function verifyCheckout(root, pins) {
  const problems = []
  const add = (c) => { if (!problems.includes(c)) problems.push(c) }
  const co = findCheckout(root)
  if (!isPatelRep(co)) return ['NOT_PATELREP']
  // Exact comparison (only the drive letter normalised): Node's entry check in the V2 hook is case-sensitive.
  const driveNorm = (p) => p.replace(/^[a-z]:/, (d) => d.toUpperCase())
  if (driveNorm(norm(root)) !== driveNorm(real(root))) add('ALIAS_PATH')
  if (!same(co.root, real(root))) add('SUBDIRECTORY')
  let settings = null
  let local = null
  try { settings = readJson(path.join(co.root, '.claude', 'settings.json')) } catch { add('SETTINGS_INVALID') }
  try { local = readJson(path.join(co.root, '.claude', 'settings.local.json')) } catch { add('SETTINGS_INVALID') }
  if (settings === null && !problems.includes('SETTINGS_INVALID')) add('SETTINGS_MISSING')
  else if (settings && !hasPolicyEntry(settings)) add('POLICY_ENTRY_MISSING')
  for (const [name, s] of [['settings.json', settings], ['settings.local.json', local]]) {
    if (!s || typeof s !== 'object') continue
    if (s.disableAllHooks === true) add('HOOKS_DISABLED')
    if (name === 'settings.json' && s.env && typeof s.env === 'object' && Object.keys(s.env).some((k) => PROTECTED_ENV_RE.test(k))) add('ENV_OVERRIDE')
    if (name === 'settings.local.json') {
      // The local file is unpinned: no environment at all (review M1), and no key that executes commands or loads code.
      if (Object.hasOwn(s, 'env')) add('LOCAL_ENV')
      if (Object.keys(s).some((k) => LOCAL_EXEC_KEY_RE.test(k))) add('LOCAL_EXEC_KEYS')
    }
  }
  // Every pinned file must be a real file at its own path: a link inside the checkout (e.g. a junctioned .claude/hooks)
  // would make the V2 hook's main-module check a silent no-op while the bytes still match.
  const matches = pins.sets.some((set) => Object.entries(set.files).every(([rel, digest]) => {
    const file = norm(path.join(co.root, ...rel.split('/')))
    try { return statSync(file).isFile() && real(file) === file && sha256(readFileSync(file)) === digest } catch { return false }
  }))
  if (!matches) add('PIN_MISMATCH')
  return problems
}

/** Session launch records live next to the pins (guard-owned; self-protection covers them). */
const sessionsDir = (pinsPath) => path.join(path.dirname(path.resolve(pinsPath)), SESSIONS_DIR)
const recordPath = (pinsPath, sessionId) => path.join(sessionsDir(pinsPath), `${sessionId}.json`)
function readRecord(pinsPath, sessionId) {
  try {
    const file = recordPath(pinsPath, sessionId)
    const st = statSync(file)
    if (!st.isFile() || st.size > 4096) return null
    const r = JSON.parse(readFileSync(file, 'utf8'))
    return r && r.v === 1 && r.session_id === sessionId && typeof r.project === 'string' && typeof r.verdict === 'string' ? r : null
  } catch { return null }
}

/**
 * SessionStart: verify the launch checkout and write the session's launch record once (review H1). A VERIFIED record is created only
 * for a launch source at which Claude Code loads hooks (startup, resume) and only when CLAUDE_PROJECT_DIR is the launch directory
 * Claude Code reports (review L1); an existing record is never overwritten (compact keeps the launch verdict). Returns the problem
 * codes for the banner, or null when the session does not involve PatelRep.
 */
export function sessionStart(event, { pinsPath, env = process.env }) {
  const cwd = typeof event?.cwd === 'string' && event.cwd ? event.cwd : ''
  const projectDir = (typeof env.CLAUDE_PROJECT_DIR === 'string' && env.CLAUDE_PROJECT_DIR) || cwd
  let co = null
  try { co = projectDir ? findCheckout(projectDir) : null } catch { co = null }
  if (!looksLikePatelRep(co)) return null
  const problems = []
  let pins = null
  try { pins = loadPins(pinsPath) } catch { problems.push('PINS_UNAVAILABLE') }
  if (pins) problems.push(...verifyCheckout(projectDir, pins))
  if (!cwd || !same(norm(projectDir), norm(cwd))) problems.push('LAUNCH_MISMATCH')
  if (v2InertEnv(env)) problems.push('V2_INERT_ENVIRONMENT')
  if (!LAUNCH_SOURCES.has(event?.source)) problems.push('SESSION_NOT_VERIFIED')
  const sessionId = event?.session_id
  if (typeof sessionId === 'string' && SESSION_ID_RE.test(sessionId)) {
    try {
      mkdirSync(sessionsDir(pinsPath), { recursive: true })
      pruneRecords(pinsPath)
      const record = { v: 1, session_id: sessionId, project: norm(projectDir), verdict: problems.length ? 'NOT_VERIFIED' : 'VERIFIED', codes: problems, source: String(event?.source ?? '').slice(0, 16), at: new Date().toISOString() }
      writeFileSync(recordPath(pinsPath, sessionId), `${JSON.stringify(record)}\n`, { flag: 'wx' })
    } catch { /* exists (write-once) or unwritable: a missing record denies later */ }
  } else problems.push('MALFORMED_EVENT')
  return problems
}
/** Bounded housekeeping: remove launch records older than 30 days once more than 256 exist. */
function pruneRecords(pinsPath) {
  const dir = sessionsDir(pinsPath)
  const names = readdirSync(dir).filter((n) => /\.json$/.test(n))
  if (names.length <= 256) return
  const cutoff = Date.now() - 30 * 24 * 3600 * 1000
  for (const n of names.slice(0, 2048)) { try { const f = path.join(dir, n); if (statSync(f).mtimeMs < cutoff) rmSync(f) } catch { /* ignore */ } }
}

/** Paths a tool call targets, its serialized input, and Grep's file selectors. */
function targets(event) {
  const input = event.tool_input && typeof event.tool_input === 'object' ? event.tool_input : {}
  const paths = ['file_path', 'path', 'notebook_path'].map((k) => input[k]).filter((v) => typeof v === 'string' && v)
  const text = JSON.stringify(input) ?? ''
  // Grep's file selectors can pick credential files even when `path` is a directory. Its content `pattern` is not a
  // selector, and Glob returns names only, so neither is filtered.
  const filters = event.tool_name === 'Grep' ? ['glob', 'type'].map((k) => input[k]).filter((v) => typeof v === 'string' && v) : []
  return { paths, text, filters }
}
/** Accident tripwire for shell text that names the user's Claude settings or hooks (not complete; see doc 14 residuals). */
const SELF_TEXT_RE = /(~|\$\{?HOME\}?|\$\{?USERPROFILE\}?|\$env:(USERPROFILE|HOME)|%USERPROFILE%|%HOMEPATH%|[A-Za-z]:[\\/]+Users[\\/]+[^\\/"']+|\/[A-Za-z]\/Users\/[^/"']+|\/home\/[^/"']+|\/Users\/[^/"']+)[\\/]+\.claude[\\/]+(settings(\.local)?\.json|hooks\b)|homedir\(\)[^\n]{0,80}\.claude/i

/** Decision for one PreToolUse event: { allow: true } or { allow: false, codes: [CODE, ...] }. Independent of permission_mode. */
export function decide(event, { pinsPath, home, env = process.env }) {
  if (!event || typeof event !== 'object' || Array.isArray(event) || typeof event.tool_name !== 'string' || !event.tool_name) return deny('MALFORMED_EVENT')
  if (typeof home !== 'string' || !home || typeof pinsPath !== 'string' || !pinsPath) return deny('INTERNAL')
  const tool = event.tool_name
  const homeN = canon(home)
  const cwd = typeof event.cwd === 'string' && event.cwd ? event.cwd : null
  const { paths, text, filters } = targets(event)
  const resolved = paths.map((p) => canon(path.isAbsolute(toNative(p)) ? p : path.join(cwd ?? '.', p)))

  // 1. Self-protection, for every project: the guard, its pins, its session records and the user settings that register it.
  if (!READ_ONLY_TOOLS.has(tool)) {
    const guardDirs = [`${homeN}/.claude/hooks`, canon(path.dirname(path.resolve(pinsPath)))]
    const protectedFiles = [`${homeN}/.claude/settings.json`, `${homeN}/.claude/settings.local.json`]
    const hitsGuard = resolved.some((p) => protectedFiles.some((f) => same(p, f)) || guardDirs.some((d) => within(p, d) && /patelrep-launch-guard/i.test(p)))
    if (hitsGuard || /patelrep-launch-guard/i.test(text) || SELF_TEXT_RE.test(text)) return deny('SELF_PROTECTION')
  }

  // 2. Does this call involve PatelRep?
  const projectDir = (typeof env.CLAUDE_PROJECT_DIR === 'string' && env.CLAUDE_PROJECT_DIR) || cwd
  const project = projectDir ? findCheckout(projectDir) : null
  const cwdCo = cwd ? findCheckout(cwd) : null
  const touches = looksLikePatelRep(project) || looksLikePatelRep(cwdCo) || /patelrep/i.test(`${projectDir ?? ''}|${cwd ?? ''}|${text}`) ||
    resolved.some((p) => /patelrep/i.test(p) || looksLikePatelRep(findCheckout(path.dirname(p))))
  if (!touches) return { allow: true }

  // 3. Read-only tools stay available so an unverified session can still report, except credential paths.
  if (READ_ONLY_TOOLS.has(tool)) {
    if (resolved.some((p) => CREDENTIAL_PATH_RE.test(p)) || filters.some((f) => CREDENTIAL_FILTER_RE.test(f))) return deny('CREDENTIAL_PATH')
    return { allow: true }
  }

  // 4. Privileged tool touching PatelRep: the session must have been launched in a verified PatelRep checkout.
  if (!isPatelRep(project)) return deny('LAUNCHED_OUTSIDE')
  if (v2InertEnv(env)) return deny('V2_INERT_ENVIRONMENT')
  const tp = typeof event.transcript_path === 'string' ? norm(event.transcript_path) : ''
  const base = `${homeN}/.claude/projects/`
  if (!tp || !tp.toLowerCase().startsWith(base.toLowerCase())) return deny('LAUNCH_UNPROVEN')
  const key = tp.slice(base.length).split('/')[0]
  const expected = launchKey(projectDir)
  const keyOk = key.length > 0 && (same(key, expected) || (expected.length > 200 && key.toLowerCase().startsWith(expected.slice(0, 200).toLowerCase())))
  if (!keyOk) return deny('LAUNCH_MISMATCH')
  let pins
  try { pins = loadPins(pinsPath) } catch { return deny('PINS_UNAVAILABLE') }
  // Work in another PatelRep checkout is then governed by the launch checkout's V2 hook (which denies it in bypass).
  const problems = verifyCheckout(projectDir, pins)
  // The launch record binds the verdict to the hooks Claude Code loaded for THIS session (review H1) and to the launch
  // directory Claude Code reported at SessionStart, not to CLAUDE_PROJECT_DIR alone (review L1).
  const sessionId = typeof event.session_id === 'string' && SESSION_ID_RE.test(event.session_id) ? event.session_id : null
  const record = sessionId ? readRecord(pinsPath, sessionId) : null
  if (!record || record.verdict !== 'VERIFIED' || !same(record.project, norm(projectDir))) problems.push('SESSION_NOT_VERIFIED')
  return problems.length ? deny(...problems) : { allow: true }
}

/** The fixed, bounded denial text for a set of codes. */
export function denialText(codes) {
  const known = (Array.isArray(codes) ? codes : []).filter((c) => Object.hasOwn(CODES, c)).slice(0, 8)
  const list = known.length ? known : ['INTERNAL']
  return `PatelRep launch guard (DH-01): denied: ${list.map((c) => `DH01.${c} (${CODES[c]})`).join('; ')}.`
}

/**
 * Relative-import closure of the V2 hooks, read through `show(rel)`. Refuses every form the walk cannot follow (review L4, mirroring
 * context/enforcement-set.mjs): computed imports other than policy-hook's exact three, require/createRequire, a comment next to an
 * import keyword, and any `from '<spec>'` / side-effect import that is neither a node: builtin nor a followed relative specifier.
 */
export function hookClosure(show) {
  const IMPORT_RE = /\b(?:import|export)\s*(?:[^'"`;]*?\sfrom\s*)?['"](\.{1,2}\/[^'"\n]+)['"]|\bimport\(\s*['"](\.{1,2}\/[^'"\n]+)['"]\s*\)/g
  const seen = new Set()
  const queue = [...HOOK_ENTRIES]
  while (queue.length) {
    const rel = queue.shift()
    if (seen.has(rel)) continue
    if (!SAFE_REL.test(rel) || rel.split('/').includes('..') || seen.size >= 128) throw new Error('the hook closure leaves the repository or is unbounded')
    seen.add(rel)
    const src = show(rel).toString('utf8')
    const followed = new Set()
    for (const m of src.matchAll(IMPORT_RE)) {
      const spec = m[1] ?? m[2]
      followed.add(spec)
      queue.push(path.posix.normalize(path.posix.join(path.posix.dirname(rel), spec)))
    }
    const computed = [...src.matchAll(/\bimport\s*\(\s*([^)]*)\)/g)].filter((m) => !/^['"]\.{1,2}\/[^'"\n]+['"]\s*$/.test(m[1])).length
    if (computed !== (rel === '.claude/hooks/policy-hook.mjs' ? POLICY_HOOK_COMPUTED_IMPORTS : 0)) throw new Error('the hook closure has a computed import the walk cannot follow')
    if (/\brequire\s*\(|\bcreateRequire\b/.test(src)) throw new Error('the hook closure uses require/createRequire')
    if (/\b(?:import|from)\s*\/[*/]|\bfrom\s+\/\*|\/\*[^*]*\*\/\s*from\b/.test(src)) throw new Error('the hook closure has a comment adjacent to an import keyword')
    for (const m of src.matchAll(/(?:^|[\s}*])from\s*['"]([^'"\n]*)['"]|^\s*import\s*['"]([^'"\n]*)['"]/gm)) {
      const spec = m[1] ?? m[2]
      if (!spec.startsWith('node:') && !followed.has(spec)) throw new Error('the hook closure has an import form the walk does not follow')
    }
  }
  return [...seen].sort()
}

/** git.exe from an absolute PATH entry outside `checkout` (a planted git in the checkout or the current directory never runs). */
function gitExecutable(checkout) {
  const names = process.platform === 'win32' ? ['git.exe'] : ['git']
  const top = canon(checkout)
  for (const dir of String(process.env.PATH ?? process.env.Path ?? '').split(path.delimiter)) {
    if (!dir || !path.isAbsolute(dir) || within(canon(dir), top)) continue
    for (const n of names) { const f = path.join(dir, n); try { if (statSync(f).isFile()) return f } catch { /* next */ } }
  }
  throw new Error('git not found on an absolute PATH entry outside the checkout')
}

/**
 * Owner-only: pin exactly the V2 hook configuration and import closure as they exist at `ref` in `checkout`, read as git objects with
 * hardened reads (review M2: no replacement objects or grafts, no inherited GIT_* environment, no hooks/fsmonitor/maintenance).
 * `expect` (a full sha, e.g. from `git ls-remote origin refs/heads/main`) refuses any other commit.
 */
export function pin(checkout, ref, label, pinsPath, replace, expect) {
  const exe = gitExecutable(checkout)
  const env = {}
  for (const [k, v] of Object.entries(process.env)) if (!/^GIT_/i.test(k) && v !== undefined) env[k] = v
  Object.assign(env, { GIT_NO_REPLACE_OBJECTS: '1', GIT_GRAFT_FILE: path.join(sessionsDir(pinsPath), 'no-grafts-here'), GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' })
  const git = (...args) => {
    const r = spawnSync(exe, ['--no-replace-objects', '--literal-pathspecs', '-C', checkout, '-c', 'core.hooksPath=', '-c', 'core.fsmonitor=false',
      '-c', 'gc.auto=0', '-c', 'maintenance.auto=false', ...args], { cwd: checkout, env, encoding: 'buffer', maxBuffer: 64 * 1024 * 1024, timeout: 60_000 })
    if (r.status !== 0) throw new Error(`git ${args[0]} failed`)
    return r.stdout
  }
  const commit = git('rev-parse', '--verify', '--end-of-options', `${ref}^{commit}`).toString().trim()
  if (!HEX40.test(commit)) throw new Error('could not resolve the ref to a commit')
  if (expect !== undefined && (typeof expect !== 'string' || !HEX40.test(expect) || commit !== expect)) throw new Error('the ref does not resolve to the expected commit; refusing to pin')
  const show = (rel) => git('cat-file', 'blob', `${commit}:${rel}`)
  const settings = JSON.parse(show('.claude/settings.json').toString())
  if (!hasPolicyEntry(settings)) throw new Error(`${commit} has no V2 policy entry; refusing to pin it`)
  // Review M3: exactly the hook configuration and what the hooks load, not every top-level module.
  const files = [...new Set([...FIXED_PINNED, ...REQUIRED_CLOSURE, ...hookClosure(show)])].sort()
  const digests = {}
  for (const rel of files) digests[rel] = sha256(show(rel))
  let pins = { version: 1, sets: [] }
  if (!replace && existsSync(pinsPath)) pins = loadPins(pinsPath)
  pins.sets = pins.sets.filter((s) => s.commit !== commit)
  pins.sets.push({ label: String(label || ref).slice(0, 80), ref: String(ref).slice(0, 200), commit, pinned_at: new Date().toISOString(), files: digests })
  if (pins.sets.length > 16) throw new Error('at most 16 pin sets; use --replace')
  const tmp = `${pinsPath}.tmp`
  writeFileSync(tmp, `${JSON.stringify(pins, null, 2)}\n`)
  renameSync(tmp, pinsPath)
  return { commit, files: files.length, sets: pins.sets.length }
}

function arg(argv, name) { const i = argv.indexOf(name); return i >= 0 && typeof argv[i + 1] === 'string' && !argv[i + 1].startsWith('--') ? argv[i + 1] : undefined }

async function readStdin() {
  const chunks = []
  let size = 0
  for await (const c of process.stdin) { size += c.length; if (size > MAX_INPUT) return null; chunks.push(c) }
  return Buffer.concat(chunks).toString('utf8')
}

export async function main(argv = process.argv.slice(2)) {
  const pinsPath = arg(argv, '--pins')
  if (!pinsPath) { process.stderr.write('PatelRep launch guard (DH-01): --pins is required; denying.\n'); return 2 }
  if (argv.includes('--pin')) {
    const expect = argv.includes('--expect') ? (arg(argv, '--expect') ?? '') : undefined
    const r = pin(arg(argv, '--pin'), arg(argv, '--ref') || 'origin/main', arg(argv, '--label'), pinsPath, argv.includes('--replace'), expect)
    process.stdout.write(`pinned ${r.files} files at ${r.commit}; ${r.sets} set(s)\n`)
    return 0
  }
  const home = arg(argv, '--home')
  if (!home) { process.stderr.write('PatelRep launch guard (DH-01): --home is required; denying.\n'); return 2 }
  if (argv.includes('--verify')) {
    let problems
    try { problems = verifyCheckout(arg(argv, '--verify'), loadPins(pinsPath)) } catch { problems = ['PINS_UNAVAILABLE'] }
    process.stdout.write(problems.length ? `NOT VERIFIED: ${problems.map((c) => `DH01.${c}`).join(', ')}\n` : 'VERIFIED\n')
    return problems.length ? 1 : 0
  }
  let event
  try { const raw = await readStdin(); event = raw === null ? null : JSON.parse(raw) } catch { event = null }
  if (argv.includes('--session-start')) {
    // Advisory output only: a SessionStart hook cannot stop a session. The record it writes is what PreToolUse requires.
    let problems
    try { problems = sessionStart(event, { pinsPath }) } catch { problems = ['INTERNAL'] }
    if (problems === null) return 0
    process.stdout.write(problems.length
      ? `PATELREP LAUNCH GUARD: NOT VERIFIED (${problems.map((c) => `DH01.${c}`).join(', ')}). Privileged tools will be denied at their first use in this session. Relaunch from a verified main-based checkout.\n`
      : 'PatelRep launch guard: launch checkout verified (V2 policy hook present and pinned); session recorded.\n')
    return 0
  }
  let d
  try { d = decide(event, { pinsPath, home }) } catch { d = deny('INTERNAL') }
  if (d.allow === true) return 0
  process.stderr.write(`${denialText(d.codes)}\n`)
  return 2
}

// Entry detection must never fail open: compare real paths, and run main() when the comparison cannot be made.
function isEntry() {
  if (import.meta.main === true) return true
  if (import.meta.main === false) return false
  try {
    return same(real(path.resolve(process.argv[1] ?? '')), real(fileURLToPath(import.meta.url)))
  } catch { return true }
}
if (isEntry()) process.exitCode = await main()
