// DH-01 registration: existing user hooks are preserved and the guard is appended (synthetic settings, dummy values only).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { GUARD_FILES, hasDuplicateKeys, hookCommands, register } from './register-hooks.mjs'

const SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), 'register-hooks.mjs')
const DUMMY = 'DUMMY-VALUE-0000-not-a-credential'
const ROOT = mkdtempSync(path.join(os.tmpdir(), 'dh01-reg-'))
process.on('exit', () => { try { rmSync(ROOT, { recursive: true, force: true }) } catch { /* best effort */ } })
const CMDS = hookCommands({ node: path.join(ROOT, 'node.exe'), hooksDir: path.join(ROOT, 'hooks'), home: ROOT })
const group = (command, matcher) => ({ ...(matcher ? { matcher } : {}), hooks: [{ type: 'command', command }] })
/** A realistic user settings file: five existing PreToolUse groups (each with its own nested "hooks"), other events, env. */
const USER = {
  env: { SOME_TOKEN: DUMMY },
  permissions: { allow: ['Bash(ls)'] },
  hooks: {
    PreToolUse: [group('node a.js', 'Bash'), group('node b.js', 'Edit|Write'), group('node c.js', 'Read'), group('python d.py', '*'), group('bash e.sh', 'Task')],
    PostToolUse: [group('node post.js', '*')],
    SessionStart: [group('node start.js')],
  },
  statusLine: { type: 'command', command: 'node status.js' },
}

test('appends exactly one PreToolUse and one SessionStart entry and preserves every existing hook, in order', () => {
  const raw = JSON.stringify(USER, null, 2)
  const naiveHooksCount = (raw.match(/"hooks"\s*:/g) || []).length
  assert.ok(naiveHooksCount > 1, 'fixture has nested "hooks" keys')
  // Regression: the previous registration script refused any file whose raw text had more than one `"hooks":`, which is
  // every real settings file with at least one hook group. The per-object duplicate-key scan accepts it.
  assert.equal(hasDuplicateKeys(raw), false)
  const r = register(raw, CMDS)
  const out = JSON.parse(r.out)
  assert.equal(r.changed, true)
  assert.equal(out.hooks.PreToolUse.length, 6)
  assert.deepEqual(out.hooks.PreToolUse.slice(0, 5), USER.hooks.PreToolUse)
  assert.deepEqual(out.hooks.PreToolUse[5], { matcher: '*', hooks: [{ type: 'command', command: CMDS.pre, timeout: 10, onFailure: 'block' }] })
  assert.deepEqual(out.hooks.SessionStart.slice(0, 1), USER.hooks.SessionStart)
  assert.equal(out.hooks.SessionStart[1].hooks[0].command, CMDS.start)
  assert.deepEqual(out.hooks.PostToolUse, USER.hooks.PostToolUse)
  for (const k of ['env', 'permissions', 'statusLine']) assert.deepEqual(out[k], USER[k])
  assert.deepEqual(Object.keys(out), Object.keys(USER))
  assert.ok(!r.summary.includes(DUMMY))
  assert.match(r.summary, /PreToolUse entries: 5 -> 6; SessionStart entries: 1 -> 2/)
  // Idempotent.
  const again = register(r.out, CMDS)
  assert.equal(again.changed, false)
  assert.equal(JSON.parse(again.out).hooks.PreToolUse.length, 6)
})

test('creates the arrays when the user settings have none, and handles a byte-order mark', () => {
  const r = register('﻿{"model":"x"}', CMDS)
  const out = JSON.parse(r.out)
  assert.equal(out.hooks.PreToolUse.length, 1)
  assert.equal(out.hooks.SessionStart.length, 1)
  assert.equal(out.model, 'x')
})

test('refuses ambiguous, malformed or self-defeating settings', () => {
  const cases = {
    duplicatePreToolUse: '{"hooks":{"PreToolUse":[],"PreToolUse":[]}}',
    duplicateHooks: '{"hooks":{},"hooks":{"PreToolUse":[]}}',
    duplicateSessionStart: '{"hooks":{"SessionStart":[],"SessionStart":[]}}',
    duplicateNested: '{"hooks":{"PreToolUse":[{"matcher":"*","matcher":"Bash","hooks":[]}]}}',
    notJson: '{ "hooks": ',
    notObject: '[]',
    hooksArray: '{"hooks":[]}',
    preObject: '{"hooks":{"PreToolUse":{}}}',
    startString: '{"hooks":{"SessionStart":"x"}}',
    disabled: '{"disableAllHooks":true}',
  }
  for (const [name, raw] of Object.entries(cases)) assert.throws(() => register(raw, CMDS), /^Error: REFUSED: /, name)
  // Escaped keys are compared after unescaping.
  assert.equal(hasDuplicateKeys('{"a":1,"\\u0061":2}'), true)
  assert.equal(hasDuplicateKeys('{"a":{"a":1},"b":["a","a"]}'), false)
  assert.throws(() => hookCommands({ node: 'x"y', hooksDir: '/h', home: '/h' }), /free of quotes/)
  assert.throws(() => hookCommands({ node: '/n', hooksDir: '/h$(x)', home: '/h' }), /free of quotes/)
})

test('main(): backup first, atomic write, nothing printed but counts and key names; refuses when the guard is not installed', () => {
  const dir = path.join(ROOT, 'main')
  const hooksDir = path.join(dir, 'hooks')
  mkdirSync(hooksDir, { recursive: true })
  const settings = path.join(dir, 'settings.json')
  const backup = path.join(dir, 'settings.json.bak')
  writeFileSync(settings, JSON.stringify(USER, null, 2))
  const args = ['--settings', settings, '--backup', backup, '--hooks-dir', hooksDir, '--home', dir]
  const missing = spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8' })
  assert.equal(missing.status, 2); assert.match(missing.stderr, /REFUSED: .* is not installed/)
  assert.equal(readFileSync(settings, 'utf8'), JSON.stringify(USER, null, 2))
  for (const f of GUARD_FILES) writeFileSync(path.join(hooksDir, f), '// placeholder\n')
  const ok = spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8' })
  assert.equal(ok.status, 0, ok.stderr)
  assert.equal(readFileSync(backup, 'utf8'), JSON.stringify(USER, null, 2))
  assert.equal(JSON.parse(readFileSync(settings, 'utf8')).hooks.PreToolUse.length, 6)
  assert.ok(!ok.stdout.includes(DUMMY) && !ok.stderr.includes(DUMMY))
  assert.ok(!existsSync(`${settings}.dh01.tmp`))
  const second = spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8' })
  assert.equal(second.status, 0); assert.match(second.stdout, /Already registered/)
  // A later registration (e.g. another node path) never reuses the first backup: it writes its own, timestamped one.
  const moved = JSON.parse(readFileSync(settings, 'utf8')); moved.model = 'changed-later'; writeFileSync(settings, JSON.stringify(moved))
  const third = spawnSync(process.execPath, [SCRIPT, '--settings', settings, '--backup', backup, '--hooks-dir', path.join(dir, 'hooks2'), '--home', dir], { encoding: 'utf8' })
  assert.equal(third.status, 2) // hooks2 has no guard installed
  mkdirSync(path.join(dir, 'hooks2')); for (const f of GUARD_FILES) writeFileSync(path.join(dir, 'hooks2', f), '// placeholder\n')
  const fourth = spawnSync(process.execPath, [SCRIPT, '--settings', settings, '--backup', backup, '--hooks-dir', path.join(dir, 'hooks2'), '--home', dir], { encoding: 'utf8' })
  assert.equal(fourth.status, 0, fourth.stderr)
  assert.equal(readFileSync(backup, 'utf8'), JSON.stringify(USER, null, 2)) // the first backup is untouched
  assert.ok(readdirSync(dir).some((n) => n.startsWith('settings.json.bak.') && JSON.parse(readFileSync(path.join(dir, n), 'utf8')).model === 'changed-later'))
  // A linked settings file is refused (the atomic rename would replace the link with a plain file).
  const linkDir = path.join(ROOT, 'linked'); mkdirSync(linkDir)
  const realFile = path.join(linkDir, 'real.json'); writeFileSync(realFile, '{}')
  const linkFile = path.join(linkDir, 'settings.json')
  let linked = true
  try { symlinkSync(realFile, linkFile, 'file') } catch { linked = false } // file links may need privileges on Windows
  if (linked) {
    const l = spawnSync(process.execPath, [SCRIPT, '--settings', linkFile, '--backup', `${linkFile}.bak`, '--hooks-dir', hooksDir, '--home', dir], { encoding: 'utf8' })
    assert.equal(l.status, 2); assert.match(l.stderr, /is a link/); assert.equal(readFileSync(realFile, 'utf8'), '{}')
  }
  const noArgs = spawnSync(process.execPath, [SCRIPT], { encoding: 'utf8' })
  assert.equal(noArgs.status, 2)
  const broken = path.join(dir, 'broken.json'); writeFileSync(broken, `{"env":{"K":"${DUMMY}"},`)
  const bad = spawnSync(process.execPath, [SCRIPT, '--settings', broken, '--backup', `${broken}.bak`, '--hooks-dir', hooksDir, '--home', dir], { encoding: 'utf8' })
  assert.equal(bad.status, 2); assert.ok(!bad.stderr.includes(DUMMY)); assert.ok(!existsSync(`${broken}.bak`))
})
