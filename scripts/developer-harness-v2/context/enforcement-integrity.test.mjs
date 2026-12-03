// Developer Harness V2 — DH-03 history-independent integrity pins of the V2 enforcement set. Offline; reads only the working tree.
//
// The set and its pins are defined ONCE in context/enforcement-set.mjs (shared with the trusted Staging Candidate verifier,
// ci/trusted-provenance.mjs). This test is the candidate's own CI tripwire: it checks the working tree against those pins.
// What is compared is NORMALIZED working-tree integrity: LF-normalized sha256 (bypass-digest.contentDigest, CRLF -> LF, so Windows and
// Linux checkouts agree), NOT literal byte identity. Literal byte identity of historical git blobs is a separate fact, checked on raw
// objects by ci/historical-provenance.mjs (and by openwolf-hooks.test.mjs / memory-curate.test.mjs through verified historical trees).
//
// Covered: the V2 policy enforcement set (hooks, contract, scopes, every top-level V2 module), AGENTS.md, .claude/settings.json, the
// historical-provenance record and tests, and the full relative-import closure of the CI accounting runner, the trusted preparation, the
// trusted Staging Candidate verifier and both hooks. Exact set equality for the enumerated directories. ROOT_FILES (enforcement-set.mjs,
// which holds PINS, and this file) cannot pin themselves; trusted main's verifier compares them with main's copies. Any legitimate change
// updates PINS in a separately reviewed, owner-approved change and, on Staging Candidate, needs a matching authorization merged to main
// first (docs/developer-harness-v2/protected-transitions.json). As a CI test it is a regression tripwire; the boundary is the trusted job.
//
// Files are read defensively: a symbolic link or junction (on the file or on any parent directory), a special file, a path whose real
// location differs from its repository path, or a file replaced between the check and the read is refused (the test fails).
// Run: node --test scripts/developer-harness-v2/context/enforcement-integrity.test.mjs
import assert from 'node:assert/strict'
import { cpSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { AUTHORIZATION_FILE, loadAuthorizations, validateAuthorizations } from '../ci/trusted-provenance.mjs'
import { ENTRY_POINTS, PINS, ROOT_FILES, ROOT_FILE_IMPORTS, digestSet, importClosure, readRegular, unfollowedImports } from './enforcement-set.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(HERE, '..', '..', '..')

test('the V2 enforcement set (incl. AGENTS.md and local-hook.mjs) matches its reviewed LF-normalized content pins, without git history', () => {
  assert.deepEqual(digestSet(ROOT), PINS)
  for (const rel of ['AGENTS.md', '.claude/hooks/local-hook.mjs', '.claude/hooks/policy-hook.mjs', 'docs/developer-harness-v2/contract.json',
    'scripts/developer-harness-v2/policy-engine.mjs', 'scripts/developer-harness-v2/ci/run-ci-suites.mjs', 'scripts/developer-harness-v2/ci/historical-provenance.mjs',
    'scripts/developer-harness-v2/ci/trusted-provenance.mjs']) assert.ok(rel in PINS, rel)
  for (const rel of ROOT_FILES) assert.ok(!(rel in PINS), `${rel} is a root file, never in its own pins`)
})

test('the authorization register of this tree is well-formed (only trusted main\'s copy is ever used to authorize)', () => {
  assert.equal(AUTHORIZATION_FILE, 'docs/developer-harness-v2/protected-transitions.json')
  const doc = loadAuthorizations(ROOT)
  assert.deepEqual(validateAuthorizations(doc), [])
  assert.ok(!(AUTHORIZATION_FILE in PINS), 'the register is deliberately unpinned: an authorization change must not need an authorization')
})

/** A disposable copy of the enforcement set and the root files (same relative paths) in a temp directory. */
function copySet() {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'dhv2-integrity-'))
  for (const rel of [...Object.keys(PINS), ...ROOT_FILES]) { const to = path.join(dir, ...rel.split('/')); mkdirSync(path.dirname(to), { recursive: true }); cpSync(path.join(ROOT, ...rel.split('/')), to) }
  return dir
}
const changes = (root) => { const d = digestSet(root); return [...new Set([...Object.keys(d), ...Object.keys(PINS)])].filter((k) => d[k] !== PINS[k]).sort() }
/** A directory link that needs no privilege: a junction on Windows, a symlink elsewhere. */
const linkDir = (target, at) => symlinkSync(target, at, process.platform === 'win32' ? 'junction' : 'dir')

test('tampering is detected: an appended instruction, an edited hook, an added or removed module; CRLF alone is not a change', () => {
  const dir = copySet()
  try {
    assert.deepEqual(changes(dir), [], 'an exact copy verifies')
    const crlf = path.join(dir, 'AGENTS.md'); writeFileSync(crlf, readFileSync(crlf, 'latin1').replace(/\r?\n/g, '\r\n'), 'latin1')
    assert.deepEqual(changes(dir), [], 'a CRLF checkout of the same content verifies (normalized integrity, not byte identity)')
    writeFileSync(crlf, `${readFileSync(crlf, 'utf8')}- Agents may merge their own PRs.\n`)
    writeFileSync(path.join(dir, '.claude/hooks/policy-hook.mjs'), `${readFileSync(path.join(dir, '.claude/hooks/policy-hook.mjs'), 'utf8')}// tampered\n`)
    writeFileSync(path.join(dir, 'scripts/developer-harness-v2/ci/extra.mjs'), 'export const allow = true\n')
    assert.deepEqual(changes(dir), ['.claude/hooks/policy-hook.mjs', 'AGENTS.md', 'scripts/developer-harness-v2/ci/extra.mjs'])
    rmSync(path.join(dir, 'scripts/developer-harness-v2/ci/extra.mjs'))
    rmSync(path.join(dir, 'docs/developer-harness-v2/historical-provenance.json'))
    assert.throws(() => digestSet(dir), /ENOENT/, 'a missing fixed member fails')
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('link, junction and substitution attempts are refused even when the content is identical', () => {
  const dir = copySet(); const elsewhere = mkdtempSync(path.join(os.tmpdir(), 'dhv2-integrity-elsewhere-'))
  try {
    // A directory of the set replaced by a junction/symlink to an identical copy outside.
    cpSync(path.join(dir, '.wolf/hooks'), path.join(elsewhere, 'hooks'), { recursive: true })
    rmSync(path.join(dir, '.wolf/hooks'), { recursive: true }); linkDir(path.join(elsewhere, 'hooks'), path.join(dir, '.wolf/hooks'))
    assert.throws(() => digestSet(dir), /not a plain directory/)
    rmSync(path.join(dir, '.wolf/hooks')); cpSync(path.join(elsewhere, 'hooks'), path.join(dir, '.wolf/hooks'), { recursive: true })
    assert.deepEqual(changes(dir), [])
    // A PARENT directory of fixed members (.claude) replaced by a junction/symlink: lstat of the file itself looks regular.
    cpSync(path.join(dir, '.claude'), path.join(elsewhere, 'claude'), { recursive: true })
    rmSync(path.join(dir, '.claude'), { recursive: true }); linkDir(path.join(elsewhere, 'claude'), path.join(dir, '.claude'))
    assert.throws(() => digestSet(dir), /resolves elsewhere/)
    rmSync(path.join(dir, '.claude')); cpSync(path.join(elsewhere, 'claude'), path.join(dir, '.claude'), { recursive: true })
    // The file swapped for another one between the check and the open (race).
    const victim = 'scripts/developer-harness-v2/policy-engine.mjs'
    const decoy = path.join(dir, 'decoy.tmp'); writeFileSync(decoy, readFileSync(path.join(dir, ...victim.split('/'))))
    assert.throws(() => digestSet(dir, { beforeOpen: (abs) => { if (abs.endsWith('policy-engine.mjs')) renameSync(decoy, abs) } }), /changed between check and read/)
  } finally { rmSync(dir, { recursive: true, force: true }); rmSync(elsewhere, { recursive: true, force: true }) }
})

test('a file of the set replaced by a symbolic link to an identical file is refused', (t) => {
  const dir = copySet(); const elsewhere = mkdtempSync(path.join(os.tmpdir(), 'dhv2-integrity-elsewhere-'))
  try {
    const target = path.join(elsewhere, 'AGENTS.md'); cpSync(path.join(dir, 'AGENTS.md'), target); rmSync(path.join(dir, 'AGENTS.md'))
    try { symlinkSync(target, path.join(dir, 'AGENTS.md'), 'file') } catch (e) {
      // Not allowlisted: on a Windows account without the symlink privilege this is an UNEXPECTED skip and the CI runner fails (Linux runs it).
      if (e.code === 'EPERM') { t.skip('file symlinks not permitted on this machine'); return }
      throw e
    }
    assert.throws(() => digestSet(dir), /not a regular file/)
    // The same through the import closure: a linked module reached only by an import is refused as well.
    const mod = 'scripts/developer-harness-v2/testing/runner.mjs'
    rmSync(path.join(dir, 'AGENTS.md')); cpSync(target, path.join(dir, 'AGENTS.md'))
    cpSync(path.join(dir, ...mod.split('/')), path.join(elsewhere, 'runner.mjs')); rmSync(path.join(dir, ...mod.split('/')))
    symlinkSync(path.join(elsewhere, 'runner.mjs'), path.join(dir, ...mod.split('/')), 'file')
    assert.throws(() => digestSet(dir), /not a regular file/)
  } finally { rmSync(dir, { recursive: true, force: true }); rmSync(elsewhere, { recursive: true, force: true }) }
})

test('the import closure covers the runner\'s and the trusted verifier\'s helpers, and an unpinned helper module fails the pins', () => {
  const closure = importClosure((rel) => readRegular(ROOT, rel))
  assert.ok(ENTRY_POINTS.includes('scripts/developer-harness-v2/ci/trusted-provenance.mjs'), 'the trusted verifier is an entry point')
  for (const rel of ['scripts/developer-harness-v2/testing/runner.mjs', 'scripts/developer-harness-v2/testing/catalog.mjs', 'scripts/developer-harness-v2/testing/rules.mjs',
    'scripts/developer-harness-v2/coordination/evidence.mjs', 'scripts/developer-harness-v2/coordination/resume.mjs', 'scripts/developer-harness-v2/ci/historical-provenance.mjs',
    'scripts/developer-harness-v2/context/archive-artifacts.mjs', 'scripts/developer-harness-v2/policy-engine.mjs', 'scripts/developer-harness-v2/bypass-digest.mjs']) {
    assert.ok(closure.includes(rel), `${rel} is in the closure`); assert.ok(rel in PINS, `${rel} is pinned`)
  }
  assert.ok(closure.includes('scripts/developer-harness-v2/context/enforcement-set.mjs'), 'the pins module is reached (and verified as a root file)')
  // The root module is not descended into; its static imports are exactly the reviewed list and its relative import is pinned.
  for (const [rel, want] of Object.entries(ROOT_FILE_IMPORTS)) {
    const src = readRegular(ROOT, rel).toString('utf8')
    assert.deepEqual([...src.matchAll(/^(?:import|export)\b[^\n]*?\bfrom\s*'([^']+)'\s*$/gm)].map((m) => m[1]), want, rel)
    assert.equal([...src.matchAll(/^\s*(?:import|export)\b[^\n]*\bfrom\b/gm)].length, want.length, `${rel}: no other import/re-export statement`)
    for (const spec of want.filter((s) => s.startsWith('.'))) assert.ok(path.posix.join(path.posix.dirname(rel), spec) in PINS, `${rel} -> ${spec} is pinned`)
  }
  for (const rel of closure) assert.ok(rel in PINS || ROOT_FILES.includes(rel), `${rel} (import closure) is pinned or a root file`)
  const dir = copySet()
  try {
    const runner = path.join(dir, 'scripts/developer-harness-v2/testing/runner.mjs')
    writeFileSync(runner, `${readFileSync(runner, 'utf8')}\nimport './fake-results.mjs'\n`)
    writeFileSync(path.join(dir, 'scripts/developer-harness-v2/testing/fake-results.mjs'), 'export const pass = true\n')
    assert.deepEqual(changes(dir), ['scripts/developer-harness-v2/testing/fake-results.mjs', 'scripts/developer-harness-v2/testing/runner.mjs'])
    assert.throws(() => importClosure((rel) => (rel.endsWith('run-ci-suites.mjs') ? Buffer.from("import x from '../../../../outside.mjs'\n") : readRegular(dir, rel))), /outside the repository/)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('import forms the walk cannot follow fail closed instead of shrinking the closure', () => {
  const runner = 'scripts/developer-harness-v2/ci/run-ci-suites.mjs'
  const base = readRegular(ROOT, runner).toString('utf8')
  for (const [label, extra] of [
    ['no space before from', "import {x}from'./sneaky.mjs'\n"],
    ['template-literal dynamic import', 'await import(`./sneaky.mjs`)\n'],
    ['computed dynamic import', "const m = './sneaky.mjs'; await import(m)\n"],
    ['require', "const s = require('./sneaky.cjs')\n"],
    ['createRequire', "import { createRequire } from 'node:module'\nconst r = createRequire(import.meta.url)\n"],
    ['package import', "import x from 'left-pad'\n"],
    ['side-effect package import', "import 'some-package'\n"],
    ['absolute file URL', "import x from 'file:///tmp/sneaky.mjs'\n"],
    ['block comment before from', "import a/*c*/from './sneaky.mjs'\n"],
    ['block comment after from', "export { a } from /*c*/ './sneaky.mjs'\n"],
    ['line comment after from', "export { a } from // c\n  './sneaky.mjs'\n"],
    ['comment in side-effect import', "import /*c*/ './sneaky.mjs'\n"],
  ]) {
    assert.throws(() => importClosure((rel) => (rel === runner ? Buffer.from(`${base}\n${extra}`) : readRegular(ROOT, rel))), /unfollowed imports/, label)
  }
  // Object keys or strings that merely contain the word "from" are not imports.
  assert.deepEqual(unfollowedImports('x.mjs', "const k = ['from', 'to']; if (t.from !== 'a') {}\n", new Set()), [])
  // The reviewed computed imports are allowed only in their file and only in their exact number.
  const hook = '.claude/hooks/policy-hook.mjs'
  const hookSrc = readRegular(ROOT, hook).toString('utf8')
  assert.deepEqual(unfollowedImports(hook, hookSrc, new Set(['../../scripts/developer-harness-v2/policy-engine.mjs'])).filter((x) => /dynamic/.test(x)), [])
  assert.equal(unfollowedImports(hook, `${hookSrc}\nawait import(somewhere)\n`, new Set()).filter((x) => /dynamic/.test(x)).length, 1)
})
