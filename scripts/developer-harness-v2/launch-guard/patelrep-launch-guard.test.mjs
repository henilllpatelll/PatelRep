// DH-01 launch guard: acceptance and adversarial tests on disposable synthetic repositories (dummy values only; no network).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { CODES, POLICY_COMMAND, REQUIRED_CLOSURE, decide, denialText, launchKey, loadPins, pin, sha256, verifyCheckout } from './patelrep-launch-guard.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const WRAPPER = path.join(HERE, 'patelrep-launch-guard-hook.mjs')
const GUARD = path.join(HERE, 'patelrep-launch-guard.mjs')
const ORIGIN = 'https://github.com/henilllpatelll/PatelRep.git'
const DUMMY = 'DUMMY-VALUE-0000-not-a-credential'
const MODES = ['default', 'acceptEdits', 'plan', 'bypassPermissions', 'dontAsk', 'auto', undefined, 'unknown-mode']
const ROOT = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), 'dh01-')))
process.on('exit', () => { try { rmSync(ROOT, { recursive: true, force: true }) } catch { /* best effort */ } })
let seq = 0
const tmp = (name) => { const d = path.join(ROOT, `${name}-${seq++}`); mkdirSync(d, { recursive: true }); return realpathSync.native(d) }
const git = (cwd, ...args) => {
  const r = spawnSync('git', ['-c', 'gc.auto=0', '-c', 'maintenance.auto=false', '-c', 'core.autocrlf=false', ...args], { cwd, encoding: 'utf8' })
  assert.equal(r.status, 0, `git ${args[0]}: ${r.stderr}`)
  return r.stdout
}
const put = (root, rel, text) => { const f = path.join(root, ...rel.split('/')); mkdirSync(path.dirname(f), { recursive: true }); writeFileSync(f, text) }
const policySettings = (extra = {}) => JSON.stringify({ hooks: { PreToolUse: [{ matcher: '*', hooks: [{ type: 'command', command: POLICY_COMMAND, timeout: 10, onFailure: 'block' }] }] }, ...extra }, null, 2)

/** A disposable synthetic PatelRep-shaped checkout (V2 policy entry, hook closure, markers) committed on its own branch. */
function makeRepo({ origin = ORIGIN, settings = policySettings(), markers = true } = {}) {
  const root = tmp('repo')
  git(root, 'init', '-q', '-b', 'main')
  git(root, 'config', 'user.email', 'dh01@example.invalid'); git(root, 'config', 'user.name', 'dh01 test')
  if (origin) git(root, 'remote', 'add', 'origin', origin)
  put(root, '.claude/settings.json', settings)
  put(root, '.claude/hooks/local-hook.mjs', '// synthetic local hook\nprocess.exitCode = 0\n')
  put(root, '.claude/hooks/policy-hook.mjs', "import '../../scripts/developer-harness-v2/policy-engine.mjs'\n")
  const others = REQUIRED_CLOSURE.filter((p) => !p.endsWith('/policy-engine.mjs')).map((p) => path.posix.basename(p))
  put(root, 'scripts/developer-harness-v2/policy-engine.mjs', `${others.map((b) => `import './${b}'`).join('\n')}\nexport const engine = 1\n`)
  for (const b of others) put(root, `scripts/developer-harness-v2/${b}`, `export const m = '${b}'\n`)
  put(root, 'scripts/developer-harness-v2/policy-engine.test.mjs', '// tests are not pinned\n')
  put(root, 'docs/developer-harness-v2/contract.json', '{}\n')
  put(root, 'docs/developer-harness-v2/bypass-scopes.json', '{}\n')
  if (markers) for (const m of ['apps/api/main.py', 'apps/api/routers/housekeeping.py', 'apps/web/package.json', 'supabase/migrations/.keep']) put(root, m, '\n')
  git(root, 'add', '-A'); git(root, 'commit', '-q', '-m', 'synthetic')
  return root
}
const HOME = tmp('home')
const PINS = path.join(HOME, '.claude', 'hooks', 'patelrep-launch-guard.pins.json')
mkdirSync(path.dirname(PINS), { recursive: true })
const MAIN = makeRepo()
pin(MAIN, 'HEAD', 'main', PINS, true)

/** A PreToolUse event as Claude Code sends it, launched in `launch`. */
function ev(launch, tool, input, { cwd = launch, mode = 'default', transcriptDir = launch, transcript } = {}) {
  return {
    session_id: 'synthetic', hook_event_name: 'PreToolUse', tool_name: tool, tool_input: input, cwd, permission_mode: mode,
    transcript_path: transcript ?? path.join(HOME, '.claude', 'projects', launchKey(transcriptDir), 'synthetic.jsonl'),
  }
}
const run = (launch, tool, input, o = {}) => decide(ev(launch, tool, input, o), { pinsPath: o.pins ?? PINS, home: HOME, env: { CLAUDE_PROJECT_DIR: o.projectDir ?? launch } })
const BASH = { command: 'git status' }
const denied = (d, code) => { assert.equal(d.allow, false); if (code) assert.ok(d.codes.includes(code), `expected ${code}, got ${d.codes}`) }

/** Runs the registered hook entry (the wrapper) as Claude Code does: event on stdin, exit code + stderr. */
function hook(event, { args = ['--pins', PINS, '--home', HOME], projectDir = event?.cwd, wrapper = WRAPPER, env = {}, raw } = {}) {
  const r = spawnSync(process.execPath, [wrapper, ...args], { input: raw ?? JSON.stringify(event), encoding: 'utf8',
    env: { ...process.env, ...(projectDir ? { CLAUDE_PROJECT_DIR: projectDir } : {}), ...env } })
  return { code: r.status, out: r.stdout, err: r.stderr }
}

test('authorized launch: a verified checkout allows privileged tools in every permission mode', () => {
  assert.deepEqual(verifyCheckout(MAIN, loadPins(PINS)), [])
  for (const mode of MODES) {
    assert.deepEqual(run(MAIN, 'Bash', BASH, { mode }), { allow: true })
    assert.deepEqual(run(MAIN, 'Edit', { file_path: path.join(MAIN, 'apps/api/main.py'), old_string: 'a', new_string: 'b' }, { mode }), { allow: true })
  }
  assert.equal(hook(ev(MAIN, 'Bash', BASH)).code, 0)
})

test('stale checkout without the V2 policy entry: privileged tools denied at first use in every mode; reads still work', () => {
  const stale = makeRepo({ settings: JSON.stringify({ hooks: { SessionStart: [] } }) })
  for (const mode of MODES) {
    for (const [tool, input] of [['Bash', BASH], ['PowerShell', BASH], ['Write', { file_path: path.join(stale, 'x.txt'), content: 'x' }], ['Agent', { prompt: 'x' }], ['mcp__any__tool', {}], ['WebFetch', { url: 'https://example.invalid' }], ['Skill', { skill: 'x' }]]) {
      denied(run(stale, tool, input, { mode }), 'POLICY_ENTRY_MISSING')
    }
    assert.deepEqual(run(stale, 'Read', { file_path: path.join(stale, 'apps/api/main.py') }, { mode }), { allow: true })
  }
  const h = hook(ev(stale, 'Bash', BASH, { mode: 'bypassPermissions' }))
  assert.equal(h.code, 2)
  assert.match(h.err, /DH01\.POLICY_ENTRY_MISSING/)
})

test('missing or invalid launch prerequisites fail closed', () => {
  const variants = {
    PIN_MISMATCH: (r) => put(r, 'scripts/developer-harness-v2/path-policy.mjs', 'export const m = "tampered"\n'),
    SETTINGS_MISSING: (r) => rmSync(path.join(r, '.claude/settings.json')),
    SETTINGS_INVALID: (r) => put(r, '.claude/settings.json', '{ not json'),
    HOOKS_DISABLED: (r) => put(r, '.claude/settings.local.json', JSON.stringify({ disableAllHooks: true })),
    ENV_OVERRIDE: (r) => put(r, '.claude/settings.local.json', JSON.stringify({ env: { PATH: DUMMY } })),
    LOCAL_EXEC_KEYS: (r) => put(r, '.claude/settings.local.json', JSON.stringify({ hooks: { PreToolUse: [] } })),
  }
  for (const [code, mutate] of Object.entries(variants)) {
    const r = makeRepo(); mutate(r)
    denied(run(r, 'Bash', BASH), code)
  }
  const noBlock = makeRepo({ settings: policySettings().replace('"onFailure": "block"', '"onFailure": "ignore"') })
  denied(run(noBlock, 'Bash', BASH), 'POLICY_ENTRY_MISSING')
  const removedModule = makeRepo(); rmSync(path.join(removedModule, 'scripts/developer-harness-v2/git-policy.mjs'))
  denied(run(removedModule, 'Bash', BASH), 'PIN_MISMATCH')
  // CRLF checkout of the same content still verifies (LF-normalized digests), a one-byte change does not.
  const crlf = makeRepo(); put(crlf, 'scripts/developer-harness-v2/git-policy.mjs', "export const m = 'git-policy.mjs'\r\n")
  assert.deepEqual(run(crlf, 'Bash', BASH), { allow: true })
})

test('pins missing, malformed or incomplete deny every privileged call', () => {
  const dir = tmp('pins')
  const good = JSON.parse(readFileSync(PINS, 'utf8'))
  const bad = {
    missing: null, notJson: '{', empty: { version: 1, sets: [] }, version: { ...good, version: 2 },
    badDigest: { version: 1, sets: [{ ...good.sets[0], files: { ...good.sets[0].files, '.claude/settings.json': 'abc' } }] },
    lacksClosure: { version: 1, sets: [{ ...good.sets[0], files: Object.fromEntries(Object.entries(good.sets[0].files).filter(([k]) => !k.endsWith('git-policy.mjs'))) }] },
    traversal: { version: 1, sets: [{ ...good.sets[0], files: { ...good.sets[0].files, '../outside.mjs': '0'.repeat(64) } }] },
    badCommit: { version: 1, sets: [{ ...good.sets[0], commit: 'HEAD' }] },
  }
  for (const [name, value] of Object.entries(bad)) {
    const p = path.join(dir, `${name}.json`)
    if (value !== null) writeFileSync(p, typeof value === 'string' ? value : JSON.stringify(value))
    denied(run(MAIN, 'Bash', BASH, { pins: p }), 'PINS_UNAVAILABLE')
  }
  const big = path.join(dir, 'big.json'); writeFileSync(big, ' '.repeat(1024 * 1024 + 1))
  denied(run(MAIN, 'Bash', BASH, { pins: big }), 'PINS_UNAVAILABLE')
})

test('incorrect repository or worktree: outside launch, subdirectory, fork, spoofed origin, transcript mismatch', () => {
  const plain = tmp('plain-project')
  git(plain, 'init', '-q')
  // A session launched outside PatelRep that touches a PatelRep path.
  denied(run(plain, 'Edit', { file_path: path.join(MAIN, 'apps/api/main.py'), old_string: 'a', new_string: 'b' }), 'LAUNCHED_OUTSIDE')
  denied(run(plain, 'Bash', { command: 'git -C ../PatelRep-x status' }), 'LAUNCHED_OUTSIDE')
  // ...but the same session is unaffected when it does not touch PatelRep.
  assert.deepEqual(run(plain, 'Bash', BASH), { allow: true })
  assert.deepEqual(run(plain, 'Write', { file_path: path.join(plain, 'a.txt'), content: 'x' }), { allow: true })
  // Launched in a subdirectory of a verified checkout.
  const sub = path.join(MAIN, 'apps', 'api')
  denied(run(sub, 'Bash', BASH), 'SUBDIRECTORY')
  // A fork or a URL that merely contains the repository path is not PatelRep, yet its markers keep the guard in scope.
  for (const origin of ['https://github.com/someone-else/PatelRep.git', 'https://evil.example/github.com/henilllpatelll/PatelRep', 'https://github.com.evil.example/henilllpatelll/PatelRep.git', null]) {
    const r = makeRepo({ origin })
    denied(run(r, 'Bash', BASH), 'LAUNCHED_OUTSIDE')
  }
  // Launch identity: the transcript directory must be the project directory's key, under the user's Claude projects.
  denied(run(MAIN, 'Bash', BASH, { transcriptDir: plain }), 'LAUNCH_MISMATCH')
  denied(run(MAIN, 'Bash', BASH, { transcript: path.join(tmp('elsewhere'), 'x.jsonl') }), 'LAUNCH_UNPROVEN')
  denied(decide({ ...ev(MAIN, 'Bash', BASH), transcript_path: undefined }, { pinsPath: PINS, home: HOME, env: { CLAUDE_PROJECT_DIR: MAIN } }), 'LAUNCH_UNPROVEN')
  // A project env that claims another directory than the launch.
  denied(run(MAIN, 'Bash', BASH, { projectDir: plain }), 'LAUNCHED_OUTSIDE')
})

test('links: a junction/symlink launch path and a linked .claude/hooks directory are refused', () => {
  const type = process.platform === 'win32' ? 'junction' : 'dir'
  const alias = path.join(tmp('alias'), 'checkout')
  symlinkSync(MAIN, alias, type)
  denied(run(alias, 'Bash', BASH), 'ALIAS_PATH')
  const linked = makeRepo()
  const outside = path.join(tmp('hooks-elsewhere'), 'hooks')
  renameSync(path.join(linked, '.claude', 'hooks'), outside)
  symlinkSync(outside, path.join(linked, '.claude', 'hooks'), type)
  denied(run(linked, 'Bash', BASH), 'PIN_MISMATCH')
  const linkedFile = makeRepo()
  const target = path.join(tmp('file-elsewhere'), 'git-policy.mjs')
  renameSync(path.join(linkedFile, 'scripts/developer-harness-v2/git-policy.mjs'), target)
  try { symlinkSync(target, path.join(linkedFile, 'scripts/developer-harness-v2/git-policy.mjs'), 'file') } catch { return } // file links may need privileges on Windows
  denied(run(linkedFile, 'Bash', BASH), 'PIN_MISMATCH')
})

test('Windows: a case-variant or Git Bash style launch path is an alias', { skip: process.platform !== 'win32' }, () => {
  const upper = MAIN.replace(/[a-z]/g, (c) => c.toUpperCase())
  denied(run(upper, 'Bash', BASH), 'ALIAS_PATH')
  assert.deepEqual(decide(ev(MAIN, 'Bash', BASH), { pinsPath: PINS, home: `/${HOME[0].toLowerCase()}${HOME.slice(2).replace(/\\/g, '/')}`, env: { CLAUDE_PROJECT_DIR: MAIN } }), { allow: true })
})

test('self-protection: the guard, its pins and the user settings cannot be changed through Claude Code, in any project', () => {
  const plain = tmp('other-project')
  const targets = [
    ['Edit', { file_path: path.join(HOME, '.claude', 'settings.json'), old_string: 'a', new_string: 'b' }],
    ['Write', { file_path: path.join(HOME, '.claude', 'settings.local.json'), content: '{}' }],
    ['Write', { file_path: PINS, content: '{}' }],
    ['Bash', { command: 'rm ~/.claude/hooks/patelrep-launch-guard-hook.mjs' }],
    ['Bash', { command: 'echo {} > $HOME/.claude/settings.json' }],
    ['PowerShell', { command: 'Set-Content $env:USERPROFILE\\.claude\\settings.json x' }],
    ['Bash', { command: 'mv x.mjs /c/Users/someone/.claude/hooks/y.mjs' }],
  ]
  for (const launch of [plain, MAIN]) for (const [tool, input] of targets) denied(run(launch, tool, input, { mode: 'bypassPermissions' }), 'SELF_PROTECTION')
  assert.deepEqual(run(plain, 'Read', { file_path: path.join(HOME, '.claude', 'settings.json') }), { allow: true })
})

test('credential paths stay unreadable in a PatelRep context, even for read-only tools in a verified launch', () => {
  for (const file of ['apps/api/.env', 'apps/web/.env.local', 'certs/server.pem']) denied(run(MAIN, 'Read', { file_path: path.join(MAIN, file) }), 'CREDENTIAL_PATH')
  denied(run(MAIN, 'Grep', { pattern: 'KEY', path: MAIN, glob: '**/.env*' }), 'CREDENTIAL_PATH')
  assert.deepEqual(run(MAIN, 'Grep', { pattern: '.env', path: MAIN }), { allow: true })
})

test('malformed events and missing guard dependencies deny (exit 2) through the real hook entry', () => {
  for (const raw of ['', 'not-json', '[]', 'null', '{}', JSON.stringify({ tool_name: '' }), 'x'.repeat(5 * 1024 * 1024 + 10)]) {
    const h = hook(null, { raw, projectDir: MAIN })
    assert.equal(h.code, 2, `raw input ${raw.slice(0, 20)}`)
  }
  assert.equal(hook(ev(MAIN, 'Bash', BASH), { args: ['--home', HOME] }).code, 2)
  assert.equal(hook(ev(MAIN, 'Bash', BASH), { args: ['--pins', PINS] }).code, 2)
  assert.equal(hook(ev(MAIN, 'Bash', BASH), { args: ['--pins', '--home', HOME] }).code, 2)
  // The wrapper installed without the guard module (or with a broken one) denies instead of crashing open.
  const lone = tmp('lone')
  copyFileSync(WRAPPER, path.join(lone, 'patelrep-launch-guard-hook.mjs'))
  const h = hook(ev(MAIN, 'Bash', BASH), { wrapper: path.join(lone, 'patelrep-launch-guard-hook.mjs') })
  assert.equal(h.code, 2); assert.match(h.err, /DH01\.GUARD_UNAVAILABLE/)
  writeFileSync(path.join(lone, 'patelrep-launch-guard.mjs'), 'throw new Error("broken")\n')
  assert.equal(hook(ev(MAIN, 'Bash', BASH), { wrapper: path.join(lone, 'patelrep-launch-guard-hook.mjs') }).code, 2)
  // No git, no PATH: the hook decision reads files only, so it still works (and still denies a stale launch).
  assert.equal(hook(ev(MAIN, 'Bash', BASH), { env: { PATH: '', Path: '' } }).code, 0)
  const stale = makeRepo({ settings: '{}' })
  assert.equal(hook(ev(stale, 'Bash', BASH), { env: { PATH: '', Path: '' } }).code, 2)
})

test('diagnostics are fixed codes: no tool input, path, environment value or file content is echoed', () => {
  const stale = makeRepo({ settings: JSON.stringify({ env: { [`X_${DUMMY.slice(0, 5)}`]: DUMMY } }) })
  const event = ev(stale, 'Bash', { command: `echo ${DUMMY}` })
  const h = hook(event, { env: { DUMMY_CREDENTIAL: DUMMY } })
  assert.equal(h.code, 2)
  for (const leak of [DUMMY, stale, stale.replace(/\\/g, '/'), HOME, HOME.replace(/\\/g, '/'), PINS, 'synthetic']) assert.ok(!h.err.includes(leak), 'diagnostic leaked a value')
  assert.ok(h.err.length < 1200)
  assert.doesNotMatch(h.err, /[\x00-\x09\x0b-\x1f]/)
  assert.equal(denialText(['NOT_A_CODE', '__proto__']), `PatelRep launch guard (DH-01): denied: DH01.INTERNAL (${CODES.INTERNAL}).`)
  const v = spawnSync(process.execPath, [GUARD, '--pins', PINS, '--home', HOME, '--verify', stale], { encoding: 'utf8' })
  assert.equal(v.status, 1); assert.ok(!v.stdout.includes(stale) && !v.stdout.includes(DUMMY))
})

test('SessionStart is advisory: it reports verified / not verified, exits 0, and cannot block the session', () => {
  const ok = hook({ hook_event_name: 'SessionStart', cwd: MAIN }, { args: ['--pins', PINS, '--home', HOME, '--session-start'] })
  assert.equal(ok.code, 0); assert.match(ok.out, /launch checkout verified/)
  const stale = makeRepo({ settings: '{}' })
  const bad = hook({ hook_event_name: 'SessionStart', cwd: stale }, { args: ['--pins', PINS, '--home', HOME, '--session-start'] })
  assert.equal(bad.code, 0); assert.match(bad.out, /NOT VERIFIED \(DH01\.POLICY_ENTRY_MISSING/); assert.ok(!bad.out.includes(stale))
  const plain = tmp('plain-start')
  assert.equal(hook({ hook_event_name: 'SessionStart', cwd: plain }, { args: ['--pins', PINS, '--home', HOME, '--session-start'] }).out, '')
})

test('pin: reads git objects (not the work tree), refuses a ref without the policy entry or with an unpinnable closure', () => {
  const dir = tmp('pin')
  const r = makeRepo()
  put(r, 'scripts/developer-harness-v2/path-policy.mjs', 'export const m = "uncommitted edit"\n')
  const p = path.join(dir, 'p.json')
  const res = pin(r, 'HEAD', 'x', p, true)
  assert.match(res.commit, /^[0-9a-f]{40}$/)
  const set = loadPins(p).sets[0]
  assert.equal(set.files['scripts/developer-harness-v2/path-policy.mjs'], sha256(Buffer.from("export const m = 'path-policy.mjs'\n")))
  assert.ok(!Object.keys(set.files).some((k) => k.endsWith('.test.mjs')))
  const noPolicy = makeRepo({ settings: '{}' })
  assert.throws(() => pin(noPolicy, 'HEAD', 'x', path.join(dir, 'q.json'), true), /no V2 policy entry/)
  const deep = makeRepo()
  put(deep, 'scripts/developer-harness-v2/policy-common.mjs', "import './sub/extra.mjs'\n"); put(deep, 'scripts/developer-harness-v2/sub/extra.mjs', 'export {}\n')
  git(deep, 'add', '-A'); git(deep, 'commit', '-q', '-m', 'deeper closure')
  assert.throws(() => pin(deep, 'HEAD', 'x', path.join(dir, 'r.json'), true), /unpinnable/)
  const computed = makeRepo()
  put(computed, 'scripts/developer-harness-v2/policy-common.mjs', 'const m = await import(process.env.X)\n')
  git(computed, 'add', '-A'); git(computed, 'commit', '-q', '-m', 'computed import')
  assert.throws(() => pin(computed, 'HEAD', 'x', path.join(dir, 's.json'), true), /computed import/)
  assert.throws(() => pin(r, '--output=x', 'x', path.join(dir, 't.json'), true))
})

test('multiple pin sets: a second reviewed base verifies only its own checkout', () => {
  const dir = tmp('multi')
  const p = path.join(dir, 'pins.json')
  pin(MAIN, 'HEAD', 'main', p, true)
  const other = makeRepo(); put(other, 'docs/developer-harness-v2/contract.json', '{"v":2}\n'); git(other, 'add', '-A'); git(other, 'commit', '-q', '-m', 'other base')
  denied(run(other, 'Bash', BASH, { pins: p }), 'PIN_MISMATCH')
  pin(other, 'HEAD', 'other', p, false)
  assert.equal(loadPins(p).sets.length, 2)
  assert.deepEqual(run(other, 'Bash', BASH, { pins: p }), { allow: true })
  assert.deepEqual(run(MAIN, 'Bash', BASH, { pins: p }), { allow: true })
})
