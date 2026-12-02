#!/usr/bin/env node
// DH-01: register the PatelRep launch guard in the USER's Claude Code settings. Owner-run only, in a plain terminal with
// every Claude Code session closed (the guard denies agents any edit of the user settings):
//
//   node register-hooks.mjs --settings <user settings.json> --backup <backup path> --hooks-dir <dir holding the guard> --home <home>
//
// It APPENDS one entry to the EXISTING hooks.PreToolUse array (creating the array only when the file has no PreToolUse key)
// and one to hooks.SessionStart. Existing entries keep their order and content. It never adds a second key, refuses
// ambiguous, malformed or linked files, writes a fresh backup first (a new timestamped one when the backup path exists), is idempotent, and prints
// only counts and key names, never values. Paths come only from argv: nothing personal is built in.
import { constants as fsConstants, copyFileSync, existsSync, lstatSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

export const GUARD_FILES = Object.freeze(['patelrep-launch-guard-hook.mjs', 'patelrep-launch-guard.mjs'])
const fwd = (p) => path.resolve(p).replace(/\\/g, '/')
const quoteOk = (p) => !/["`$\r\n]/.test(p)

/** The two hook commands for a node binary, guard directory and home (all absolute, forward slashes, double-quoted). */
export function hookCommands({ node, hooksDir, home }) {
  for (const p of [node, hooksDir, home]) if (typeof p !== 'string' || !p || !quoteOk(p)) throw new Error('paths must be non-empty and free of quotes, backticks, $ and newlines')
  const pre = `"${fwd(node)}" "${fwd(path.join(hooksDir, GUARD_FILES[0]))}" --pins "${fwd(path.join(hooksDir, 'patelrep-launch-guard.pins.json'))}" --home "${fwd(home)}"`
  return { pre, start: `${pre} --session-start` }
}

/**
 * True when any JSON object in `raw` repeats a key. JSON.parse silently keeps only the last duplicate, so a second
 * "PreToolUse" (or "hooks") would hide the first; such a file is refused. Assumes `raw` already parsed as JSON. Keys are
 * compared after JSON unescaping. (A plain count of `"hooks":` is wrong: every hook group has its own nested "hooks".)
 */
export function hasDuplicateKeys(raw) {
  const stack = []
  let i = 0
  const readString = () => {
    let j = i + 1
    while (raw[j] !== '"') j += raw[j] === '\\' ? 2 : 1
    const s = JSON.parse(raw.slice(i, j + 1))
    i = j + 1
    return s
  }
  while (i < raw.length) {
    const c = raw[i]
    if (c === '"') {
      const s = readString()
      let k = i
      while (/\s/.test(raw[k] ?? '')) k++
      const top = stack[stack.length - 1]
      if (raw[k] === ':' && top instanceof Set) { if (top.has(s)) return true; top.add(s) }
      continue
    }
    if (c === '{') stack.push(new Set())
    else if (c === '[') stack.push('array')
    else if (c === '}' || c === ']') stack.pop()
    i++
  }
  return false
}

/** Pure transformation: returns { out, changed, summary } or throws Error('REFUSED: ...'). */
export function register(raw, commands) {
  const refuse = (m) => { throw new Error(`REFUSED: ${m}`) }
  if (typeof raw !== 'string') refuse('settings file could not be read')
  raw = raw.replace(/^﻿/, '')
  let settings
  try { settings = JSON.parse(raw) } catch { refuse('settings file is not valid JSON') }
  if (hasDuplicateKeys(raw)) refuse('settings file repeats a key inside one object (JSON would silently drop the earlier value)')
  if (!settings || typeof settings !== 'object' || Array.isArray(settings)) refuse('settings file is not a JSON object')
  if (settings.disableAllHooks === true) refuse('user settings set disableAllHooks; the guard would never run')
  if (settings.hooks === undefined) settings.hooks = {}
  const hooks = settings.hooks
  if (!hooks || typeof hooks !== 'object' || Array.isArray(hooks)) refuse('"hooks" is not an object')
  for (const k of ['PreToolUse', 'SessionStart']) if (hooks[k] !== undefined && !Array.isArray(hooks[k])) refuse(`"hooks.${k}" is not an array`)
  const has = (arr, cmd) => (arr || []).some((g) => Array.isArray(g?.hooks) && g.hooks.some((h) => h?.command === cmd))
  const before = { pre: (hooks.PreToolUse || []).length, start: (hooks.SessionStart || []).length }
  const addPre = !has(hooks.PreToolUse, commands.pre)
  const addStart = !has(hooks.SessionStart, commands.start)
  if (addPre) (hooks.PreToolUse ||= []).push({ matcher: '*', hooks: [{ type: 'command', command: commands.pre, timeout: 10, onFailure: 'block' }] })
  if (addStart) (hooks.SessionStart ||= []).push({ hooks: [{ type: 'command', command: commands.start, timeout: 10 }] })
  const out = `${JSON.stringify(settings, null, 2)}\n`
  JSON.parse(out)
  return {
    out, changed: addPre || addStart,
    summary: `PreToolUse entries: ${before.pre} -> ${(hooks.PreToolUse || []).length}; SessionStart entries: ${before.start} -> ${(hooks.SessionStart || []).length}; top-level keys: ${Object.keys(settings).join(', ')}`,
  }
}

function arg(argv, name) { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : undefined }

export function main(argv = process.argv.slice(2)) {
  const settingsPath = arg(argv, '--settings'); const backup = arg(argv, '--backup'); const hooksDir = arg(argv, '--hooks-dir'); const home = arg(argv, '--home')
  if (!settingsPath || !backup || !hooksDir || !home) { process.stderr.write('REFUSED: --settings, --backup, --hooks-dir and --home are all required\n'); return 2 }
  for (const f of GUARD_FILES) if (!existsSync(path.join(hooksDir, f))) { process.stderr.write(`REFUSED: ${f} is not installed in the hooks directory\n`); return 2 }
  let result
  try { result = register(readFileSync(settingsPath, 'utf8'), hookCommands({ node: process.execPath, hooksDir, home })) } catch (e) {
    process.stderr.write(`${String(e?.message ?? '').startsWith('REFUSED:') ? e.message : 'REFUSED: could not read or update the settings file'}\n`); return 2
  }
  if (!result.changed) { process.stdout.write('Already registered; nothing changed.\n'); return 0 }
  // A linked settings file would be replaced by a plain file; refuse instead.
  const fold = (p) => (process.platform === 'win32' ? p.toLowerCase() : p)
  if (lstatSync(settingsPath).isSymbolicLink() || fold(realOf(settingsPath)) !== fold(path.resolve(settingsPath))) { process.stderr.write('REFUSED: the settings file is a link; register against the real file\n'); return 2 }
  // Never reuse an older backup (rolling it back would also revert later, unrelated edits): each run writes its own.
  const backupFile = existsSync(backup) ? `${backup}.${new Date().toISOString().replace(/[^0-9]/g, '')}` : backup
  copyFileSync(settingsPath, backupFile, fsConstants.COPYFILE_EXCL)
  const tmp = `${settingsPath}.dh01.tmp`
  writeFileSync(tmp, result.out, 'utf8')
  renameSync(tmp, settingsPath)
  process.stdout.write(`${result.summary}\nRollback (all Claude Code sessions closed): copy the backup over the settings file.\n`)
  return 0
}

const realOf = (p) => { try { return realpathSync.native(p) } catch { return path.resolve(p) } }
if (import.meta.main === true || (import.meta.main === undefined && process.argv[1] && realOf(process.argv[1]) === realOf(fileURLToPath(import.meta.url)))) process.exitCode = main()
