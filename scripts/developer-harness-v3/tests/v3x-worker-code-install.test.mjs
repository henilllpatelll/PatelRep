// Developer Harness V3 (G-WORKER-ACCOUNT stage 1, doc 78) — infra/worker-code.mjs: the pinned dh3 closure is installed for the dh3-worker account only when the
// pin (read from a commit), the exported files, the target and its ACL all check out; tampering is detected afterwards.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { closureIdentity } from '../isolation/acceptance.mjs'
import { ADMIN_SIDS, CLOSURE, InstallError, MANIFEST, PIN_FILE, REPO, aclProblems, checkAcl, exportPinnedFiles, gitReader, install, lfDigest, main, readPin, safeRelPath, verifyInstalled } from '../infra/worker-code.mjs'

const GIT_ENV = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.invalid', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.invalid' }
const git = (dir, ...args) => execFileSync('git', ['-C', dir, ...args], { env: GIT_ENV, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] }).trim()
const write = (dir, rel, text) => { mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true }); writeFileSync(path.join(dir, rel), text) }
const OK_ACL = () => []
const code = (fn) => { try { fn() } catch (e) { assert.ok(e instanceof InstallError, `not an InstallError: ${e?.message}`); return e.code } assert.fail('expected a refusal') }

const CLOSURE_FILES = {
  'scripts/developer-harness-v3/bin/dh3.mjs': 'export const a = 1\n',
  'scripts/developer-harness-v3/infra/x.mjs': 'export const b = 2\r\n', // CRLF bytes: the pin is LF-normalized, the copy keeps the exact bytes
  'docs/developer-harness-v3/authority-contract.json': '{}\n',
  'docs/developer-harness-v3/task-lifecycle.json': '{"l":1}\n',
}

/** A repository with a reviewed commit and a later pins commit whose bypass-scopes.json pins the reviewed closure (optionally edited). */
function fixture({ editPins = null, extra = null } = {}) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'v3x-repo-'))
  git(dir, 'init', '-q', '-b', 'main'); git(dir, 'config', 'core.autocrlf', 'false'); git(dir, 'config', 'commit.gpgsign', 'false')
  for (const [p, t] of Object.entries(CLOSURE_FILES)) write(dir, p, t)
  write(dir, 'scripts/developer-harness-v3/tests/t.test.mjs', 'excluded\n')
  write(dir, 'docs/other.md', 'outside the closure\n')
  git(dir, 'add', '-A'); extra?.(dir); git(dir, 'commit', '-q', '-m', 'reviewed')
  const reviewed = git(dir, 'rev-parse', 'HEAD')
  const digests = Object.fromEntries(Object.entries(CLOSURE_FILES).map(([p, t]) => [p, lfDigest(Buffer.from(t))]))
  const pins = { version: 1, scopes: [{ id: 'dh3-d33', trusted_executions: [{ id: 'dh3-cli', closure: { include: [...CLOSURE.include], exclude: [...CLOSURE.exclude] }, reviewed_source: { pr: 1, ref: reviewed, pinned_at: '2026-12-18' }, digests }] }] }
  editPins?.(pins, { dir, reviewed })
  write(dir, PIN_FILE, `${JSON.stringify(pins, null, 2)}\n`)
  git(dir, 'add', '-A'); git(dir, 'commit', '-q', '-m', 'pins')
  const base = mkdtempSync(path.join(os.tmpdir(), 'v3x-base-'))
  return { dir, reviewed, pinsRef: git(dir, 'rev-parse', 'HEAD'), base, cleanup: () => { rmSync(dir, { recursive: true, force: true }); rmSync(base, { recursive: true, force: true }) } }
}

test('the pinned closure is exported, verified and installed byte-exactly with a manifest; excluded and outside files are not copied', () => {
  const f = fixture()
  try {
    const g = gitReader(f.dir)
    const pin = readPin(g, f.pinsRef)
    assert.equal(pin.reviewed_ref, f.reviewed)
    const files = exportPinnedFiles(g, pin)
    assert.deepEqual(files.map((x) => x.path).sort(), Object.keys(CLOSURE_FILES).sort())
    const r = install(pin, files, { base: f.base, acl: OK_ACL, now: () => '2026-12-18T00:00:00.000Z' })
    assert.equal(r.target, path.join(f.base, f.reviewed))
    for (const [p, t] of Object.entries(CLOSURE_FILES)) assert.deepEqual(readFileSync(path.join(r.target, ...p.split('/'))), Buffer.from(t), p)
    assert.equal(existsSync(path.join(r.target, 'scripts/developer-harness-v3/tests')), false)
    assert.equal(existsSync(path.join(r.target, 'docs/other.md')), false)
    const m = JSON.parse(readFileSync(path.join(r.target, MANIFEST), 'utf8'))
    assert.deepEqual({ ...m }, { kind: 'dh3-worker-code', version: 1, pins_ref: f.pinsRef, reviewed_ref: f.reviewed, file_count: 4, closure_digest: closureIdentity(f.dir).digest, installed_at: '2026-12-18T00:00:00.000Z' })
    assert.deepEqual(verifyInstalled(pin, { base: f.base, acl: OK_ACL }).problems, [])
    assert.equal(code(() => install(pin, files, { base: f.base, acl: OK_ACL, dryRun: true })), 'INSTALL.TARGET_EXISTS', 'an installed version is never installed over')
  } finally { f.cleanup() }
})

test('the pin is read only from a full commit sha, as a git object, with the exact closure definition and safe digests', () => {
  const f = fixture()
  try {
    const g = gitReader(f.dir)
    assert.equal(code(() => readPin(g, f.pinsRef.slice(0, 12))), 'INSTALL.PINS_REF_NOT_FULL_SHA')
    assert.equal(code(() => readPin(g, git(f.dir, 'rev-parse', `${f.pinsRef}:${PIN_FILE}`))), 'INSTALL.PINS_REF_NOT_A_COMMIT')
    assert.equal(code(() => readPin(g, f.reviewed)), 'INSTALL.PIN_FILE_UNREADABLE') // the reviewed commit has no pin file
    write(f.dir, PIN_FILE, '{"scopes":[]}\n') // the WORKING TREE is never read
    assert.equal(readPin(g, f.pinsRef).reviewed_ref, f.reviewed)
  } finally { f.cleanup() }
  const cases = [
    [(p) => { p.scopes.push(structuredClone(p.scopes[0])) }, 'INSTALL.PIN_EXECUTION_NOT_UNIQUE'],
    [(p) => { p.scopes[0].trusted_executions[0].closure.exclude = [] }, 'INSTALL.PIN_CLOSURE_DEFINITION_CHANGED'],
    [(p) => { p.scopes[0].trusted_executions[0].reviewed_source.ref = 'abc123' }, 'INSTALL.REVIEWED_REF_NOT_FULL_SHA'],
    [(p) => { p.scopes[0].trusted_executions[0].digests['scripts/developer-harness-v3/../../x.mjs'] = 'a'.repeat(64) }, 'INSTALL.PIN_DIGESTS_INVALID'],
    [(p) => { p.scopes[0].trusted_executions[0].digests['scripts/developer-harness-v3/bin/dh3.mjs'] = 'not-hex' }, 'INSTALL.PIN_DIGESTS_INVALID'],
    [(p) => { p.scopes[0].trusted_executions[0].digests = {} }, 'INSTALL.PIN_DIGESTS_INVALID'],
  ]
  for (const [edit, expected] of cases) {
    const h = fixture({ editPins: edit })
    try { assert.equal(code(() => readPin(gitReader(h.dir), h.pinsRef)), expected) } finally { h.cleanup() }
  }
})

test('export refuses any difference between the reviewed tree and the pin before anything is written', () => {
  const cases = [
    [(p) => { p.scopes[0].trusted_executions[0].digests['scripts/developer-harness-v3/bin/dh3.mjs'] = 'b'.repeat(64) }, 'INSTALL.DIGEST_MISMATCH:scripts/developer-harness-v3/bin/dh3.mjs'],
    [(p) => { delete p.scopes[0].trusted_executions[0].digests['scripts/developer-harness-v3/infra/x.mjs'] }, 'INSTALL.UNPINNED_FILE:scripts/developer-harness-v3/infra/x.mjs'],
    [(p) => { p.scopes[0].trusted_executions[0].digests['scripts/developer-harness-v3/gone.mjs'] = 'c'.repeat(64) }, 'INSTALL.MISSING_FILE:scripts/developer-harness-v3/gone.mjs'],
  ]
  for (const [edit, expected] of cases) {
    const f = fixture({ editPins: edit })
    try { const g = gitReader(f.dir); assert.equal(code(() => exportPinnedFiles(g, readPin(g, f.pinsRef))), expected) } finally { f.cleanup() }
  }
  // a symlink entry inside the closure is never a regular file, whatever the pin says
  const f = fixture({ extra: (dir) => {
    const oid = execFileSync('git', ['-C', dir, 'hash-object', '-w', '--stdin'], { input: 'bin/dh3.mjs', encoding: 'utf8' }).trim()
    git(dir, 'update-index', '--add', '--cacheinfo', `120000,${oid},scripts/developer-harness-v3/link.mjs`)
  }, editPins: (p) => { p.scopes[0].trusted_executions[0].digests['scripts/developer-harness-v3/link.mjs'] = lfDigest(Buffer.from('bin/dh3.mjs')) } })
  try { const g = gitReader(f.dir); assert.equal(code(() => exportPinnedFiles(g, readPin(g, f.pinsRef))), 'INSTALL.NON_REGULAR_ENTRY:scripts/developer-harness-v3/link.mjs') } finally { f.cleanup() }
})

test('a planted replace ref cannot change what the pinned commit reads as', () => {
  const f = fixture()
  try {
    const original = git(f.dir, 'rev-parse', `${f.reviewed}:scripts/developer-harness-v3/bin/dh3.mjs`)
    const evil = execFileSync('git', ['-C', f.dir, 'hash-object', '-w', '--stdin'], { input: 'export const a = 666\n', encoding: 'utf8' }).trim()
    git(f.dir, 'replace', original, evil)
    assert.equal(git(f.dir, 'cat-file', 'blob', original), 'export const a = 666', 'the replace ref is active for ordinary git')
    const g = gitReader(f.dir)
    const files = exportPinnedFiles(g, readPin(g, f.pinsRef))
    assert.deepEqual(files.find((x) => x.path === 'scripts/developer-harness-v3/bin/dh3.mjs').bytes, Buffer.from(CLOSURE_FILES['scripts/developer-harness-v3/bin/dh3.mjs']))
  } finally { f.cleanup() }
})

test('install refuses an existing target, a relative base and any ACL problem, and leaves no partial copy', () => {
  const f = fixture()
  try {
    const g = gitReader(f.dir); const pin = readPin(g, f.pinsRef); const files = exportPinnedFiles(g, pin)
    const target = path.join(f.base, f.reviewed)
    assert.equal(code(() => install(pin, files, { base: 'relative/base', acl: OK_ACL })), 'INSTALL.BASE_NOT_ABSOLUTE')
    const dry = install(pin, files, { base: f.base, acl: () => { throw new Error('no ACL work on a dry run') }, dryRun: true })
    assert.equal(dry.dry_run, true); assert.equal(dry.file_count, 4); assert.equal(existsSync(target), false)
    assert.equal(code(() => install(pin, files, { base: f.base, acl: (d) => (d === f.base ? ['ACL.NON_ADMIN_WRITE:S-1-5-11:base'] : []) })), 'INSTALL.BASE_ACL:ACL.NON_ADMIN_WRITE:S-1-5-11:base')
    assert.equal(existsSync(target), false, 'nothing is created under a base that fails the ACL check')
    assert.equal(code(() => install(pin, files, { base: f.base, acl: (d) => (d === target ? ['ACL.OWNER_NOT_ADMIN:t'] : []) })), 'INSTALL.TARGET_ACL:ACL.OWNER_NOT_ADMIN:t')
    assert.equal(existsSync(target), false, 'a target that fails the ACL check is removed')
    assert.equal(code(() => install(pin, files, { base: f.base, acl: (d, o) => (o?.recursive ? ['ACL.NON_ADMIN_WRITE:S-1-5-32-545:file'] : []) })), 'INSTALL.INSTALLED_ACL:ACL.NON_ADMIN_WRITE:S-1-5-32-545:file')
    assert.equal(existsSync(target), false, 'a copy that fails the final ACL check is removed')
    mkdirSync(target); writeFileSync(path.join(target, 'keep.txt'), 'pre-existing')
    assert.equal(code(() => install(pin, files, { base: f.base, acl: OK_ACL })), 'INSTALL.TARGET_EXISTS')
    assert.equal(readFileSync(path.join(target, 'keep.txt'), 'utf8'), 'pre-existing', 'an existing target is never touched')
  } finally { f.cleanup() }
})

test('verify detects any change to an installed copy', () => {
  const f = fixture()
  try {
    const g = gitReader(f.dir); const pin = readPin(g, f.pinsRef)
    assert.deepEqual(verifyInstalled(pin, { base: f.base, acl: OK_ACL }).problems, ['VERIFY.NOT_INSTALLED'])
    const { target } = install(pin, exportPinnedFiles(g, pin), { base: f.base, acl: OK_ACL })
    const p = (rel) => path.join(target, ...rel.split('/'))
    writeFileSync(p('scripts/developer-harness-v3/bin/dh3.mjs'), 'export const a = 2\n')
    writeFileSync(p('scripts/developer-harness-v3/new.mjs'), 'planted\n')
    rmSync(p('docs/developer-harness-v3/task-lifecycle.json'))
    assert.deepEqual(verifyInstalled(pin, { base: f.base, acl: () => ['ACL.NON_ADMIN_WRITE:x'] }).problems.sort(), ['ACL.NON_ADMIN_WRITE:x', 'COPY.DIGEST_MISMATCH:scripts/developer-harness-v3/bin/dh3.mjs', 'COPY.MISSING_FILE:docs/developer-harness-v3/task-lifecycle.json', 'COPY.UNPINNED_FILE:scripts/developer-harness-v3/new.mjs'])
  } finally { f.cleanup() }
})

test('ACL evaluation: only Administrators, SYSTEM and TrustedInstaller may own or write; deny and inherit-only ACEs do not count', () => {
  const [ADM, SYS, TI] = ADMIN_SIDS
  const item = (owner, aces) => ({ path: 'C:\\Program Files\\PatelRep\\dh3-code\\x', owner, aces })
  const read = 0x1200a9
  assert.deepEqual(aclProblems([item(ADM, [{ sid: ADM, allow: true, rights: 0x1f01ff }, { sid: SYS, allow: true, rights: 0x10000000 }, { sid: TI, allow: true, rights: 0x1f01ff }, { sid: 'S-1-5-32-545', allow: true, rights: read }])]), [])
  assert.deepEqual(aclProblems([item('S-1-5-21-1-2-3-1001', [])]), ['ACL.OWNER_NOT_ADMIN:C:\\Program Files\\PatelRep\\dh3-code\\x'])
  for (const rights of [0x2, 0x4, 0x10, 0x40, 0x100, 0x10000, 0x40000, 0x80000, 0x10000000, 0x40000000, 0x1301bf]) {
    assert.equal(aclProblems([item(ADM, [{ sid: 'S-1-5-11', allow: true, rights }])]).length, 1, `write-capable right 0x${rights.toString(16)}`)
  }
  assert.deepEqual(aclProblems([item(ADM, [{ sid: 'S-1-5-11', allow: false, rights: 0x1f01ff }, { sid: 'S-1-3-0', allow: true, rights: 0x10000000, inherit_only: true }])]), [])
  assert.deepEqual(aclProblems([]), ['ACL.NO_ITEMS'])
})

test('the real ACL collector rejects a folder an ordinary user owns (Windows) and reports unreadable elsewhere', () => {
  const d = mkdtempSync(path.join(os.tmpdir(), 'v3x-acl-'))
  try {
    const problems = checkAcl(d, { recursive: true })
    if (process.platform === 'win32') {
      assert.ok(problems.length > 0 && problems.every((p) => /^ACL\.(OWNER_NOT_ADMIN|NON_ADMIN_WRITE):/.test(p)), problems.join(','))
      assert.ok(problems.some((p) => p.startsWith('ACL.OWNER_NOT_ADMIN:')), 'a user-owned folder is refused')
    } else assert.deepEqual(problems, ['ACL.UNREADABLE'])
  } finally { rmSync(d, { recursive: true, force: true }) }
})

test('safe paths stay inside the closure', () => {
  for (const p of ['scripts/developer-harness-v3/bin/dh3.mjs', 'docs/developer-harness-v3/task-lifecycle.json']) assert.equal(safeRelPath(p), true, p)
  for (const p of ['scripts/developer-harness-v3/tests/a.test.mjs', 'docs/developer-harness-v3/other.json', '/scripts/developer-harness-v3/a.mjs', 'scripts/developer-harness-v3/../x.mjs', 'scripts\\developer-harness-v3\\a.mjs',
    'scripts/developer-harness-v3/a.mjs:stream', 'scripts/developer-harness-v3//a.mjs', 'scripts/developer-harness-v3/a.', 'apps/api/.env', '']) assert.equal(safeRelPath(p), false, p)
})

test('a dry run against this repository verifies every file of the real pin without writing anything', () => {
  const head = execFileSync('git', ['-C', REPO, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()
  const out = []
  const base = path.join(mkdtempSync(path.join(os.tmpdir(), 'v3x-dry-')), 'never-created')
  assert.equal(main(['install', '--pins-ref', head, '--base', base, '--dry-run'], { log: (s) => out.push(s) }), 0, out.join('\n'))
  const r = JSON.parse(out.at(-1))
  const pinned = JSON.parse(readFileSync(path.join(REPO, PIN_FILE), 'utf8')).scopes.flatMap((s) => s.trusted_executions).find((e) => e.id === 'dh3-cli')
  assert.equal(r.ok, true); assert.equal(r.dry_run, true); assert.equal(r.reviewed_ref, pinned.reviewed_source.ref); assert.equal(r.file_count, Object.keys(pinned.digests).length)
  assert.equal(existsSync(base), false)
  assert.equal(main(['nope'], { log: () => {} }), 2)
})
