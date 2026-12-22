// Developer Harness V3 (native helpers, review M4) — infra/native-helpers.mjs: a user-account build shows determinism only; the ELEVATED install rebuilds from the reviewed git objects in an admin-only
// staging directory with the recorded toolchain and installs only bytes equal to the reviewed record, into a NEW versioned directory; cleanup never deletes recursively; verify and pins are read only.
// Hermetic: temp repositories and directories, an injected compiler runner and an injected ACL collector. The real compiler run is an owner/lead measurement, not a test.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFileSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, rmdirSync, symlinkSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { ADMIN_SIDS } from '../authority/trust-root.mjs'
import { CLOSURE, InstallError, PIN_FILE, REPO, gitReader, lfDigest } from '../infra/worker-code.mjs'
import { closureIdentity } from '../isolation/acceptance.mjs'
import { guardLines } from '../infra/accounts.mjs'
import { ARG_TEMPLATE, Created, HELPERS, INSTALLED_RECORD, PASS_DIRS, RECORD_FILE, RECORD_TRUST, build, aclChunked, chainProblems, compilerEnv, installPlanLines, installedCopyRoot, machineFacts, parseRegValue, inheritableWriteProblems, install, loadRecord, main, nodeEnvironmentProblem, parseArgs, parseRecord, pinsFor, readSources, toolchainPaths, verifyInstalled } from '../infra/native-helpers.mjs'

const GIT_ENV = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.invalid', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.invalid' }
const git = (dir, ...args) => execFileSync('git', ['-C', dir, ...args], { env: GIT_ENV, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] }).trim()
const sha = (b) => createHash('sha256').update(b).digest('hex')
const write = (dir, rel, text) => { mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true }); writeFileSync(path.join(dir, rel), text) }
/** the refusal of `fn`: its fixed code and the leftovers it reports */
const refusal = (fn) => { try { fn() } catch (e) { assert.ok(e instanceof InstallError, `not a coded refusal: ${e?.message}`); return { code: e.code, left: e.leftovers ?? [] } } assert.fail('expected a refusal') }
const code = (fn) => refusal(fn).code
/** the result of `fn`, or `{ refused: <code> }` when it refuses (so a success test fails on an ASSERTION, never by a thrown refusal) */
const refusalOrResult = (fn) => { try { return fn() } catch (e) { return { refused: e?.code ?? String(e?.message) } } }
const SOURCES = Object.fromEntries(HELPERS.map((h, i) => [h.source, `// fake ${h.id} helper\r\nclass P${i} {}\r\n`.replace(/\r\n$/, i === 0 ? '\r\n' : '\n')]))
const ENV = Object.freeze({ SystemRoot: 'C:\\Windows', windir: 'C:\\Windows' })
/** an elevated shell as it can really look: variables that must never reach the compiler (none is NODE_*, which install refuses outright) */
const NOISY = Object.freeze({ ...ENV, COMPLUS_Version: 'v1', COR_ENABLE_PROFILING: '1', CORECLR_PROFILER: 'x', DOTNET_ROOT: 'y', LIB: 'z', CSC_OPTIONS: '/define:EVIL', PATH: 'p', TEMP: 'C:\\Users\\x\\Temp' })

/** A repository with a reviewed commit holding the three sources and a later pins commit (optionally edited), plus a fake toolchain and a work directory. */
function fixture({ editPins = null, edit = null } = {}) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'v3z-nh-repo-')); const work = mkdtempSync(path.join(os.tmpdir(), 'v3z-nh-work-'))
  git(dir, 'init', '-q', '-b', 'main'); git(dir, 'config', 'core.autocrlf', 'false'); git(dir, 'config', 'commit.gpgsign', 'false')
  for (const [p, t] of Object.entries(SOURCES)) write(dir, p, t)
  edit?.(dir); git(dir, 'add', '-A'); git(dir, 'commit', '-q', '-m', 'reviewed')
  const reviewed = git(dir, 'rev-parse', 'HEAD')
  const digests = Object.fromEntries(Object.entries(SOURCES).map(([p, t]) => [p, lfDigest(Buffer.from(t))]))
  const pins = { version: 1, scopes: [{ id: 'dh3-d33', trusted_executions: [{ id: 'dh3-cli', closure: { include: [...CLOSURE.include], exclude: [...CLOSURE.exclude] }, reviewed_source: { pr: 1, ref: reviewed, pinned_at: '2026-12-21' }, digests }] }] }
  editPins?.(pins)
  write(dir, PIN_FILE, `${JSON.stringify(pins, null, 2)}\n`); git(dir, 'add', '-A'); git(dir, 'commit', '-q', '-m', 'pins')
  const compiler = path.join(work, 'compiler'); const refs = path.join(work, 'refs'); mkdirSync(path.join(compiler, 'cs'), { recursive: true }); mkdirSync(refs)
  for (const [n, t] of [['csc.exe', 'fake csc'], ['Microsoft.CodeAnalysis.dll', 'fake codeanalysis'], ['csc.exe.config', '<configuration/>']]) writeFileSync(path.join(compiler, n), t)
  writeFileSync(path.join(compiler, 'cs', 'x.resources.dll'), 'satellite')
  for (const n of ['mscorlib.dll', 'System.dll', 'System.Core.dll']) writeFileSync(path.join(refs, n), `ref ${n}`)
  const csc = path.join(compiler, 'csc.exe')
  return { dir, work, reviewed, pinsRef: git(dir, 'rev-parse', 'HEAD'), csc, cscSha256: sha(readFileSync(csc)), refDir: refs, out: path.join(work, 'out'), g: gitReader(dir), cleanup: () => { rmSync(dir, { recursive: true, force: true }); rmSync(work, { recursive: true, force: true }) } }
}
const exeFor = (src, salt = '') => Buffer.concat([Buffer.from('MZ'), Buffer.from(sha(Buffer.concat([src, Buffer.from(salt)]))), Buffer.alloc(4096)])
/** A fake compiler: records every call and writes a deterministic "exe" for the source it is given. `tweak(callIndex, outFile, callOptions)` may make a pass differ or misbehave. */
function fakeRun({ tweak = null, status = 0 } = {}) {
  const calls = []
  const run = (exe, args, o) => {
    calls.push({ exe, args, cwd: o.cwd, env: o.env }); if (status !== 0) return { status, stdout: 'error CS0001: boom' }
    const out = args.find((a) => a.startsWith('/out:')).slice(5); writeFileSync(out, exeFor(readFileSync(args[args.length - 1]))); tweak?.(calls.length, out, o); return { status: 0, stdout: '' }
  }
  return { run, calls }
}
const opts = (f, over = {}) => ({ pinsRef: f.pinsRef, csc: f.csc, cscSha256: f.cscSha256, refDir: f.refDir, out: f.out, ...over })
const NOW = () => '2026-12-21T00:00:00.000Z'
const buildOk = (f, run = fakeRun().run) => build(opts(f), { git: f.g, run, now: NOW, env: ENV })

test('native-helpers build: the sources come from the reviewed commit, each is built twice in a fresh pass directory with the exact recorded arguments and a minimal environment, and the record binds toolchain, sources and outputs', () => {
  const f = fixture()
  try {
    const { run, calls } = fakeRun(); const r = buildOk(f, run)
    assert.equal(calls.length, 6, 'three helpers, two passes')
    const [p1, p2] = PASS_DIRS.map((p) => path.join(f.out, p)); assert.notEqual(p1, p2)
    for (const [i, c] of calls.entries()) {
      const pass = i < 3 ? p1 : p2; const h = HELPERS[i % 3]
      assert.equal(c.exe, f.csc); assert.equal(c.cwd, pass); assert.deepEqual(c.env, { SystemRoot: 'C:\\Windows', windir: 'C:\\Windows', TEMP: path.join(f.out, 'tmp'), TMP: path.join(f.out, 'tmp') }, 'four variables, nothing inherited')
      assert.deepEqual(c.args, ['/nologo', '/noconfig', '/nostdlib+', '/deterministic+', '/debug-', '/optimize+', '/platform:x64', '/target:exe', '/langversion:5', `/pathmap:${pass}=C:\\dh3-native-src`,
        ...['mscorlib.dll', 'System.dll', 'System.Core.dll'].map((n) => `/r:${path.join(f.refDir, n)}`), `/out:${path.join(pass, h.file)}`, path.join(pass, path.basename(h.source))])
    }
    assert.deepEqual(readdirSync(f.out).sort(), [...PASS_DIRS, RECORD_FILE].sort(), 'the empty temp directory is removed again')
    for (const p of [p1, p2]) assert.deepEqual(readdirSync(p).sort(), [...HELPERS.map((h) => h.file), ...HELPERS.map((h) => path.basename(h.source))].sort())
    for (const h of HELPERS) assert.deepEqual(readFileSync(path.join(p1, path.basename(h.source))), Buffer.from(SOURCES[h.source]), 'the compiled source is the git blob, byte for byte (CRLF kept)')
    const text = readFileSync(r.record_file); assert.equal(r.record_sha256, sha(text)); assert.equal(r.record_file, path.join(f.out, RECORD_FILE))
    const rec = parseRecord(text.toString('utf8')); assert.deepEqual(rec, r.record)
    assert.equal(rec.reviewed_ref, f.reviewed); assert.equal(rec.pins_ref, f.pinsRef); assert.deepEqual(rec.arguments, [...ARG_TEMPLATE]); assert.equal(rec.built_at, NOW()); assert.equal(rec.trust, RECORD_TRUST)
    assert.match(rec.trust, /determinism evidence only/)
    assert.deepEqual(rec.toolchain.csc, { path: f.csc, sha256: f.cscSha256 })
    assert.deepEqual(rec.toolchain.compiler_files.map((x) => x.name), ['Microsoft.CodeAnalysis.dll', 'csc.exe', 'csc.exe.config'], 'top-level files of the compiler directory only (the satellite directory is not listed)')
    assert.deepEqual(rec.toolchain.references.map((x) => x.name), ['mscorlib.dll', 'System.dll', 'System.Core.dll']); assert.equal(rec.toolchain.reference_dir, f.refDir)
    HELPERS.forEach((h, i) => {
      const raw = Buffer.from(SOURCES[h.source]); assert.deepEqual(rec.sources[i], { id: h.id, path: h.source, blob_oid: git(f.dir, 'rev-parse', `${f.reviewed}:${h.source}`), raw_sha256: sha(raw), lf_sha256: lfDigest(raw) })
      assert.deepEqual(rec.outputs[i], { id: h.id, file: h.file, sha256: sha(exeFor(raw)), size: exeFor(raw).length })
    })
    assert.notEqual(rec.sources[0].raw_sha256, rec.sources[0].lf_sha256, 'the CRLF source: raw and LF digests differ and both are recorded')
    assert.deepEqual(compilerEnv('T', { SystemRoot: 'S', windir: 'W', NODE_OPTIONS: 'x', COMPLUS_Version: 'y', DOTNET_ROOT: 'z', LIB: 'l', PATH: 'p' }), { SystemRoot: 'S', windir: 'W', TEMP: 'T', TMP: 'T' })
  } finally { f.cleanup() }
})

test('native-helpers build: every refusal has its own fixed code; the run removes what it created and reports (never deletes) anything foreign', () => {
  const cases = [
    ['a pass that differs from the other', {}, () => ({ run: fakeRun({ tweak: (n, out) => { if (n === 4) writeFileSync(out, exeFor(Buffer.from('x'), 'other')) } }).run }), 'NATIVE_BUILD.NOT_REPRODUCIBLE:job'],
    ['two helpers compiled to the same bytes', {}, () => ({ run: fakeRun({ tweak: (n, out) => { writeFileSync(out, exeFor(Buffer.from('same'))) } }).run }), 'NATIVE_BUILD.OUTPUTS_NOT_DISTINCT'],
    ['a compile failure', {}, () => ({ run: fakeRun({ status: 1 }).run }), 'NATIVE_BUILD.COMPILE_FAILED:job'],
    ['an output that is too small', {}, () => ({ run: fakeRun({ tweak: (n, out) => writeFileSync(out, 'MZ') }).run }), 'NATIVE_BUILD.OUTPUT_INVALID:job'],
    ['a stray file the compiler left in the pass directory', {}, () => ({ run: fakeRun({ tweak: (n, out) => writeFileSync(`${out}.pdb`, 'x') }).run }), 'NATIVE_BUILD.PASS_DIR_UNEXPECTED_FILES', true],
    ['a compiler file that changes during the build', {}, (f) => ({ run: fakeRun({ tweak: (n) => { if (n === 1) writeFileSync(path.join(path.dirname(f.csc), 'Microsoft.CodeAnalysis.dll'), 'swapped') } }).run }), 'NATIVE_BUILD.TOOLCHAIN_CHANGED'],
    ['a compiler file that changes during the second pass only', {}, (f) => ({ run: fakeRun({ tweak: (n) => { if (n === 4) writeFileSync(path.join(path.dirname(f.csc), 'csc.exe.config'), '<changed/>') } }).run }), 'NATIVE_BUILD.TOOLCHAIN_CHANGED'],
    ['a compiler file changed during the first pass and put back before the end (the second pass would have run on it)', {}, (f) => ({ run: fakeRun({ tweak: (n) => { const p = path.join(path.dirname(f.csc), 'csc.exe.config'); if (n === 1) writeFileSync(p, '<changed/>'); if (n === 6) writeFileSync(p, '<configuration/>') } }).run }), 'NATIVE_BUILD.TOOLCHAIN_CHANGED'],
    ['a compiler that is not the one named by its digest', { cscSha256: 'a'.repeat(64) }, null, 'NATIVE_BUILD.CSC_DIGEST_MISMATCH'],
    ['no compiler digest', { cscSha256: undefined }, null, 'NATIVE_BUILD.CSC_SHA256_MISSING'],
    ['an upper-case compiler digest', { cscSha256: 'A'.repeat(64) }, null, 'NATIVE_BUILD.CSC_SHA256_MISSING'],
    ['a relative compiler path', { csc: 'csc.exe' }, null, 'NATIVE_BUILD.CSC_NOT_ABSOLUTE'],
    ['a compiler that is not named csc.exe', (f) => ({ csc: path.join(path.dirname(f.csc), 'csc.exe.config') }), null, 'NATIVE_BUILD.CSC_NOT_ABSOLUTE'],
    ['a missing compiler', (f) => ({ csc: path.join(f.work, 'absent', 'csc.exe') }), null, 'NATIVE_BUILD.CSC_NOT_A_FILE'],
    ['a relative reference directory', { refDir: 'refs' }, null, 'NATIVE_BUILD.REF_DIR_NOT_ABSOLUTE'],
    ['a reference assembly that is missing', (f) => { rmSync(path.join(f.refDir, 'System.Core.dll')); return {} }, null, 'NATIVE_BUILD.REFERENCE_MISSING:System.Core.dll'],
    ['a compiler set that is not the expected one', { compilerSetSha256: 'b'.repeat(64) }, null, 'NATIVE_BUILD.COMPILER_SET_MISMATCH'],
    ['an output directory that exists', (f) => { mkdirSync(f.out); return {} }, null, 'NATIVE_BUILD.OUT_EXISTS'],
    ['a relative output directory', { out: 'out' }, null, 'NATIVE_BUILD.OUT_NOT_ABSOLUTE'],
    ['an output path with a character that would split the pathmap argument', (f) => ({ out: path.join(f.work, 'a,b') }), null, 'NATIVE_BUILD.OUT_NOT_ABSOLUTE'],
    ['an output directory whose parent is missing', (f) => ({ out: path.join(f.work, 'absent', 'out') }), null, 'NATIVE_BUILD.OUT_PARENT_MISSING'],
    ['an output directory inside a git working tree', (f) => ({ out: path.join(f.dir, 'out') }), null, 'NATIVE_BUILD.OUT_INSIDE_REPOSITORY'],
    ['an output directory inside this repository', () => ({ out: path.join(REPO, 'native-build-out-never-created') }), null, 'NATIVE_BUILD.OUT_INSIDE_REPOSITORY'],
    ['a pins ref that is not a full sha', { pinsRef: 'main' }, null, 'INSTALL.PINS_REF_NOT_FULL_SHA']]
  for (const [name, over, make, want, foreign] of cases) {
    const f = fixture()
    try {
      const o = typeof over === 'function' ? over(f) : over; const x = make ? make(f) : { run: fakeRun().run }
      const r = refusal(() => build(opts(f, o), { git: f.g, run: x.run, now: NOW, env: ENV })); assert.equal(r.code, want, name)
      if (foreign) { assert.ok(existsSync(f.out) && r.left.length > 0, `${name}: the foreign file stays and is reported`); assert.ok(readdirSync(path.join(f.out, 'pass1')).every((n) => n.endsWith('.pdb')), `${name}: only the foreign file stays in the pass directory`) }
      else if (!/OUT_EXISTS/.test(want) && !existsSync(path.join(f.dir, 'out'))) { assert.equal(existsSync(f.out), false, `${name}: nothing left behind`); assert.deepEqual(r.left, []) }
    } finally { f.cleanup() }
  }
})

test('native-helpers build: a source that is not exactly the pinned one, not in the commit, or not a regular blob is refused before anything is compiled', () => {
  const key = HELPERS[1].source
  for (const [name, f, want] of [
    ['digest differs from the pin', fixture({ editPins: (p) => { p.scopes[0].trusted_executions[0].digests[key] = 'c'.repeat(64) } }), 'NATIVE_BUILD.SOURCE_DIGEST_MISMATCH:exclusion'],
    ['not pinned at all', fixture({ editPins: (p) => { delete p.scopes[0].trusted_executions[0].digests[key] } }), 'NATIVE_BUILD.SOURCE_NOT_PINNED:exclusion'],
    ['absent from the reviewed commit', fixture({ edit: (d) => rmSync(path.join(d, key)) }), 'NATIVE_BUILD.SOURCE_NOT_IN_COMMIT:exclusion'],
    ['a directory where the source should be', fixture({ edit: (d) => { const p = path.join(d, key); rmSync(p); mkdirSync(p); writeFileSync(path.join(p, 'x'), 'x') } }), 'NATIVE_BUILD.SOURCE_NOT_REGULAR:exclusion']]) {
    try { const { run, calls } = fakeRun(); assert.equal(code(() => build(opts(f), { git: f.g, run, now: NOW, env: ENV })), want, name); assert.equal(calls.length, 0, `${name}: nothing was compiled`); assert.equal(existsSync(f.out), false) } finally { f.cleanup() }
  }
  const f = fixture(); try { assert.deepEqual(readSources(f.g, { reviewed_ref: f.reviewed, digests: JSON.parse(readFileSync(path.join(f.dir, PIN_FILE), 'utf8')).scopes[0].trusted_executions[0].digests }).map((s) => s.id), ['job', 'exclusion', 'pipe'])
    assert.equal(code(() => readSources(f.g, { reviewed_ref: 'd'.repeat(40), digests: {} })), 'NATIVE_BUILD.REVIEWED_REF_NOT_A_COMMIT') } finally { f.cleanup() }
})

test('native-helpers record: every field is typed, the compiler set is recomputed, the compiler digest is its directory entry, and the digest the owner passes in is what the record must hash to', () => {
  const f = fixture()
  try {
    const r = buildOk(f); const text = readFileSync(r.record_file, 'utf8'); const rec = JSON.parse(text)
    const bad = (mut, want, name) => { const x = structuredClone(rec); mut(x); assert.equal(code(() => parseRecord(JSON.stringify(x))), want, name) }
    const M = 'NATIVE_RECORD.MALFORMED'
    bad((x) => { x.extra = 1 }, M, 'unknown key'); bad((x) => { x.version = 2 }, M, 'version'); bad((x) => { x.reproducible = false }, M, 'not reproducible'); bad((x) => { x.trust = 'verified provenance' }, M, 'the trust note')
    bad((x) => { x.passes = 1 }, M, 'one pass'); bad((x) => { x.reviewed_ref = 'main' }, M, 'ref'); bad((x) => { x.built_at = 5 }, M, 'built_at type'); bad((x) => { x.arguments = x.arguments.filter((a) => a !== '/deterministic+') }, 'NATIVE_RECORD.ARGUMENTS_NOT_THE_REVIEWED_ONES', 'arguments')
    bad((x) => { x.outputs[1].sha256 = x.outputs[0].sha256 }, 'NATIVE_RECORD.OUTPUTS_NOT_DISTINCT', 'equal outputs'); bad((x) => { x.outputs[0].size = 10 }, M, 'tiny output'); bad((x) => { x.outputs.reverse() }, M, 'order')
    bad((x) => { x.sources[0].path = 'elsewhere.cs' }, M, 'source path'); bad((x) => { x.sources[0].blob_oid = 'abc' }, M, 'blob id')
    bad((x) => { x.toolchain.references[0].sha256 = 'zz' }, M, 'reference digest'); bad((x) => { x.toolchain.references[1].name = 'Other.dll' }, M, 'reference name'); bad((x) => { x.toolchain.references.pop() }, M, 'a reference missing'); bad((x) => { delete x.toolchain.csc }, M, 'no compiler')
    bad((x) => { x.toolchain.csc.path = 'C:\\tools\\notcsc.exe' }, M, 'compiler path name'); bad((x) => { x.toolchain.csc.path = 7 }, M, 'compiler path type'); bad((x) => { x.toolchain.reference_dir = 7 }, M, 'reference dir type'); bad((x) => { x.toolchain.reference_dir = 'a,b' }, M, 'reference dir characters')
    bad((x) => { x.toolchain.compiler_files[0].name = 'sub\\Microsoft.CodeAnalysis.dll' }, M, 'a file name with a separator'); bad((x) => { x.toolchain.compiler_files.reverse() }, M, 'unsorted files'); bad((x) => { x.toolchain.compiler_files.push({ ...x.toolchain.compiler_files[0] }) }, M, 'duplicate file')
    bad((x) => { x.toolchain.compiler_files[0].sha256 = 'f'.repeat(64) }, 'NATIVE_RECORD.COMPILER_SET_NOT_THE_FILES', 'the set is recomputed from the files'); bad((x) => { x.toolchain.compiler_set_sha256 = 'f'.repeat(64) }, 'NATIVE_RECORD.COMPILER_SET_NOT_THE_FILES', 'a set digest that is not the files')
    bad((x) => { const e = x.toolchain.compiler_files.find((y) => y.name === 'csc.exe'); e.sha256 = 'e'.repeat(64); x.toolchain.compiler_set_sha256 = sha(x.toolchain.compiler_files.map((y) => `${y.name}:${y.sha256}\n`).join('')) }, 'NATIVE_RECORD.COMPILER_NOT_ITS_DIRECTORY_ENTRY', 'a compiler digest that is not its directory entry')
    assert.equal(code(() => parseRecord('{')), M); assert.equal(code(() => parseRecord('[]')), M)
    assert.equal(loadRecord(r.record_file, r.record_sha256).record.reviewed_ref, f.reviewed)
    assert.equal(code(() => loadRecord(r.record_file, 'e'.repeat(64))), 'NATIVE_RECORD.DIGEST_MISMATCH'); assert.equal(code(() => loadRecord(r.record_file, undefined)), 'NATIVE_RECORD.SHA256_MISSING'); assert.equal(code(() => loadRecord(r.record_file, r.record_sha256.toUpperCase())), 'NATIVE_RECORD.SHA256_MISSING')
    assert.equal(code(() => loadRecord('record.json', r.record_sha256)), 'NATIVE_RECORD.FILE_NOT_ABSOLUTE'); assert.equal(code(() => loadRecord(path.join(f.work, 'absent.json'), r.record_sha256)), 'NATIVE_RECORD.MISSING'); assert.equal(code(() => loadRecord(f.work, r.record_sha256)), 'NATIVE_RECORD.NOT_A_FILE')
    writeFileSync(r.record_file, `${text} `); assert.equal(code(() => loadRecord(r.record_file, r.record_sha256)), 'NATIVE_RECORD.DIGEST_MISMATCH', 'one added byte')
  } finally { f.cleanup() }
})

// ---------------------------------------------------------------- install / verify / pins
const ADMIN = ADMIN_SIDS[0]; const USER = 'S-1-5-21-1000-2000-3000-1001'
const aclItem = (p, over = {}) => ({ path: p, reparse: false, owner: ADMIN, aces: [{ sid: ADMIN, allow: true, rights: 0x1f01ff, inherit_only: false }], ...over })
const okCollect = (paths) => ({ user_sid: USER, items: paths.map((p) => aclItem(p)) })
const LAYOUT = { api: path, local: () => true, drive: () => 'C:' }
/** a build, its record copied out (the build directory is then deleted), and an INSTALLED dh3-code copy, pinned Node and install root under a fake ProgramFiles, with the options an elevated install takes */
function installFixture(over = {}) {
  const f = fixture(over); const r = buildOk(f)
  const pf = mkdtempSync(path.join(os.tmpdir(), 'v3z-nh-pf-')); const root = path.join(pf, 'PatelRep', 'dh3-native'); const copy = path.join(pf, 'PatelRep', 'dh3-code', f.reviewed); const nodeExe = path.join(pf, 'PatelRep', 'node-v24.24.0-win-x64', 'node.exe')
  for (const [p, t] of Object.entries(SOURCES)) write(copy, p, t)
  write(copy, 'scripts/developer-harness-v3/infra/native-helpers.mjs', '// the installed copy of the tool\n'); write(copy, 'docs/developer-harness-v3/authority-contract.json', '{}\n'); write(copy, 'docs/developer-harness-v3/task-lifecycle.json', '{}\n')
  write(path.dirname(nodeExe), 'node.exe', 'pinned node')
  const seal = () => { const d = closureIdentity(copy).digest; writeFileSync(path.join(copy, 'dh3-worker-code.json'), JSON.stringify({ kind: 'dh3-worker-code', version: 1, reviewed_ref: f.reviewed, closure_digest: d })); return d }
  const closureDigest = seal()
  const recordFile = path.join(f.work, 'reviewed-record.json'); copyFileSync(r.record_file, recordFile); rmSync(f.out, { recursive: true, force: true })
  const compile = fakeRun(); const env = { ...NOISY, ProgramFiles: pf }; const moduleFile = path.join(copy, 'scripts', 'developer-harness-v3', 'infra', 'native-helpers.mjs')
  return { ...f, ...r, pf, root, copy, nodeExe, seal, env, moduleFile, recordFile, compile, closureDigest, target: path.join(root, f.reviewed), staging: path.join(root, `stage-${f.reviewed}`), args: { recordFile, recordSha256: r.record_sha256, closureDigest },
    cleanup: () => { f.cleanup(); rmSync(pf, { recursive: true, force: true }) },
    o: (x = {}) => ({ installRoot: root, machine: () => ({ systemRoot: 'C:\\Windows', programFiles: pf }), moduleFile, execPath: nodeExe, collect: okCollect, layout: LAYOUT, run: compile.run, env, execArgv: [], ...x }) }
}
const listing = (d) => readdirSync(d).sort()

test('native-helpers install: the elevated install REBUILDS in an admin-only staging directory from git objects and the recorded toolchain, installs the bytes it built, and needs nothing from the user build directory', () => {
  const f = installFixture()
  try {
    const dry = install(f.args, f.o({ dryRun: true, env: { ...f.env, NODE_OPTIONS: '--require x' } })); assert.equal(dry.dry_run, true); assert.equal(existsSync(f.root), false, 'a dry run creates nothing (and is not refused for NODE_OPTIONS)')
    const r = refusalOrResult(() => install(f.args, f.o())); assert.equal(r.refused, undefined, `the install must succeed, not refuse with ${r.refused}`); assert.equal(r.target, f.target); assert.deepEqual(r.staging_leftovers, [])
    assert.deepEqual(listing(f.root), [f.reviewed], 'the staging directory is gone'); assert.deepEqual(listing(f.target), [...HELPERS.map((h) => h.file), INSTALLED_RECORD].sort())
    assert.equal(f.compile.calls.length, 3, 'one rebuild, in staging'); for (const [i, c] of f.compile.calls.entries()) {
      assert.equal(c.exe, f.csc, 'the compiler of the record'); assert.equal(c.cwd, f.staging); assert.deepEqual(c.env, { SystemRoot: 'C:\\Windows', windir: 'C:\\Windows', TEMP: path.join(f.staging, 'tmp'), TMP: path.join(f.staging, 'tmp') })
      assert.equal(path.dirname(c.env.TEMP), f.staging, 'the compiler temp directory is INSIDE the staging directory'); assert.equal(c.env.TEMP, c.env.TMP); assert.ok(c.args.includes(`/r:${path.join(f.refDir, 'mscorlib.dll')}`)); assert.ok(c.args.includes(`/out:${path.join(f.staging, HELPERS[i].file)}`)) }
    HELPERS.forEach((h, i) => assert.equal(sha(readFileSync(path.join(f.target, h.file))), f.record.outputs[i].sha256))
    assert.deepEqual(readFileSync(path.join(f.target, INSTALLED_RECORD)), readFileSync(f.recordFile))
    const v = verifyInstalled({ reviewedRef: f.reviewed, recordSha256: f.record_sha256 }, f.o()); assert.deepEqual(v.problems, []); assert.equal(v.ok, true)
    assert.equal(code(() => install(f.args, f.o())), 'NATIVE_INSTALL.TARGET_EXISTS', 'an installed version is never installed over')
    const p = pinsFor(f.args, { installRoot: 'C:\\Program Files\\PatelRep\\dh3-native' })
    assert.deepEqual(p, { reviewed_ref: f.reviewed, record_sha256: f.record_sha256, worker: { native_job_helper_sha256: f.record.outputs[0].sha256 },
      native_helpers: Object.fromEntries(HELPERS.map((h, i) => [h.id, { path: `C:\\Program Files\\PatelRep\\dh3-native\\${f.reviewed}\\${h.file}`, sha256: f.record.outputs[i].sha256 }])) })
  } finally { f.cleanup() }
})

test('native-helpers install: everything the user-account build could have tampered with is checked against the reviewed record BEFORE a byte is installed', () => {
  const run = (name, make, want, after) => {
    const f = installFixture()
    try { const o = make(f); const r = refusal(() => install(f.args, o)); assert.equal(r.code, want, name); assert.equal(existsSync(f.target), false, `${name}: nothing installed`); after?.(f, r, name) } finally { f.cleanup() }
  }
  run('a compiler that produces other bytes than the record', (f) => { mkdirSync(f.root); return f.o({ run: fakeRun({ tweak: (n, out) => { if (n === 2) writeFileSync(out, exeFor(Buffer.from('evil'))) } }).run }) }, 'NATIVE_INSTALL.STAGED_OUTPUT_MISMATCH:exclusion', (f, r) => { assert.deepEqual(listing(f.root), [], 'staging is removed and a base that was already there stays'); assert.deepEqual(r.left, []) })
  run('a compile failure', (f) => f.o({ run: fakeRun({ status: 1 }).run }), 'NATIVE_BUILD.COMPILE_FAILED:job', (f) => assert.equal(existsSync(f.root), false))
  run('one .cs of the copy modified (the closure digest the owner copied no longer matches)', (f) => { writeFileSync(path.join(f.copy, ...HELPERS[0].source.split('/')), 'evil'); return f.o() }, 'NATIVE_INSTALL.CLOSURE_DIGEST_MISMATCH', (f) => assert.equal(f.compile.calls.length, 0))
  run('a copy that is consistently modified (digest and manifest recomputed) but no longer holds the recorded sources', (f) => { writeFileSync(path.join(f.copy, ...HELPERS[0].source.split('/')), 'evil'); f.args.closureDigest = f.seal(); return f.o() }, 'NATIVE_INSTALL.SOURCES_NOT_THE_RECORDED_ONES', (f) => assert.equal(f.compile.calls.length, 0))
  run('a compiler directory that changed since the record (a file swapped)', (f) => { writeFileSync(path.join(path.dirname(f.csc), 'Microsoft.CodeAnalysis.dll'), 'swapped'); return f.o() }, 'NATIVE_INSTALL.TOOLCHAIN_NOT_THE_RECORDED_ONE', (f) => { assert.equal(f.compile.calls.length, 0); assert.equal(existsSync(f.root), false, 'staging and the base this run created are removed') })
  run('a compiler directory with an added file', (f) => { writeFileSync(path.join(path.dirname(f.csc), 'extra.dll'), 'x'); return f.o() }, 'NATIVE_INSTALL.TOOLCHAIN_NOT_THE_RECORDED_ONE')
  run('a reference assembly that changed', (f) => { writeFileSync(path.join(f.refDir, 'System.dll'), 'swapped'); return f.o() }, 'NATIVE_INSTALL.TOOLCHAIN_NOT_THE_RECORDED_ONE')
  run('a compiler that is not admin-only (its directory is writable by a user)', (f) => f.o({ collect: (ps) => ({ user_sid: USER, items: ps.map((p) => aclItem(p, p === path.dirname(f.csc) ? { aces: [{ sid: USER, allow: true, rights: 0x2, inherit_only: false }] } : {})) }) }), 'NATIVE_INSTALL.TOOLCHAIN_ACL', (f) => { assert.equal(f.compile.calls.length, 0); assert.equal(existsSync(f.root), false) })
  run('an ancestor of the compiler that a user owns', (f) => f.o({ collect: (ps) => ({ user_sid: USER, items: ps.map((p) => aclItem(p, p === f.work ? { owner: USER } : {})) }) }), 'NATIVE_INSTALL.TOOLCHAIN_ACL')
  run('a reparse point above the reference assemblies', (f) => f.o({ collect: (ps) => ({ user_sid: USER, items: ps.map((p) => aclItem(p, p === f.refDir ? { reparse: true } : {})) }) }), 'NATIVE_INSTALL.TOOLCHAIN_ACL')
  run('NODE_OPTIONS in the environment', (f) => f.o({ env: { ...ENV, NODE_OPTIONS: '--require evil.js' } }), 'NATIVE_INSTALL.NODE_ENVIRONMENT_REFUSED', (f) => assert.equal(existsSync(f.root), false))
  run('a Node option on the command line', (f) => f.o({ execArgv: ['--import', 'evil.mjs'] }), 'NATIVE_INSTALL.NODE_ENVIRONMENT_REFUSED')
  run('a SystemRoot that is not the system directory of the module drive', (f) => f.o({ env: { ...f.env, SystemRoot: '\\\\host\\share' } }), 'NATIVE_INSTALL.SYSTEMROOT_NOT_THE_MODULE_DRIVE')
  assert.equal(nodeEnvironmentProblem({}, []), null); for (const k of ['OPENSSL_CONF', 'openssl_modules', 'SSL_CERT_FILE', 'SSL_CERT_DIR']) assert.match(nodeEnvironmentProblem({ [k]: 'x' }, []), new RegExp(k, 'i'), k); assert.equal(nodeEnvironmentProblem({ SSLKEYLOG: 'x', OPENSS: 'y' }, []), null, 'only the named prefixes'); assert.match(nodeEnvironmentProblem({ node_options: 'x' }, []), /node_options/i, 'any case'); assert.match(nodeEnvironmentProblem({ NODE_PATH: 'x' }, []), /NODE_PATH/); assert.equal(nodeEnvironmentProblem({ OTHER: 'x' }, ['--require=x']) !== null, true)
})

test('native-helpers install: a refusal removes only what this run created with non-recursive removal, and leaves and reports anything foreign', () => {
  const run = (name, make, want, after) => {
    const f = installFixture()
    try { const o = make(f); const r = refusal(() => install(f.args, o)); assert.equal(r.code, want, name); after?.(f, r, name) } finally { f.cleanup() }
  }
  const baseItem = (p, extra) => aclItem(p, { aces: [{ sid: ADMIN, allow: true, rights: 0x1f01ff, inherit_only: false }, ...extra] })
  run('base ACL unsafe', (f) => f.o({ collect: (ps) => (ps.length === 2 && ps[1] === f.root ? { user_sid: USER, items: ps.map((p, i) => (i === 1 ? baseItem(p, [{ sid: USER, allow: true, rights: 0x2, inherit_only: false }]) : aclItem(p))) } : okCollect(ps)) }), 'NATIVE_INSTALL.BASE_ACL', (f) => assert.equal(existsSync(f.root), false, 'the base this run created is removed again'))
  run('an INHERITABLE non-admin write entry on the base', (f) => f.o({ collect: (ps) => (ps.length === 2 && ps[1] === f.root ? { user_sid: USER, items: ps.map((p, i) => (i === 1 ? baseItem(p, [{ sid: USER, allow: true, rights: 0x2, inherit_only: true }]) : aclItem(p))) } : okCollect(ps)) }), 'NATIVE_INSTALL.BASE_ACL', (f) => { assert.equal(existsSync(f.root), false); assert.equal(f.compile.calls.length, 0) })
  run('ACL unreadable', (f) => f.o({ collect: () => null }), 'NATIVE_INSTALL.NODE_ACL', (f) => assert.equal(existsSync(f.root), false))
  run('ACL facts about other paths', (f) => f.o({ collect: (ps) => ({ user_sid: USER, items: ps.map((p) => aclItem(`${p}-other`)) }) }), 'NATIVE_INSTALL.NODE_ACL')
  run('staging ACL unsafe', (f) => f.o({ collect: (ps) => (ps.length === 3 && ps[2] === f.staging ? { user_sid: USER, items: ps.map((p, i) => aclItem(p, i === 2 ? { owner: USER } : {})) } : okCollect(ps)) }), 'NATIVE_INSTALL.STAGING_ACL', (f) => { assert.equal(existsSync(f.root), false, 'staging and the new base removed'); assert.equal(f.compile.calls.length, 0, 'nothing compiled in an unsafe directory') })
  run('target ACL unsafe', (f) => f.o({ collect: (ps) => (ps.length === 3 && ps[2] === f.target ? { user_sid: USER, items: ps.map((p, i) => aclItem(p, i === 2 ? { owner: USER } : {})) } : okCollect(ps)) }), 'NATIVE_INSTALL.TARGET_ACL', (f) => { assert.equal(existsSync(f.root), false, 'target, staging and the new base are all removed') })
  run('installed ACL unsafe after writing', (f) => f.o({ collect: (ps) => (ps.length === 7 && ps[2] === f.target ? { user_sid: USER, items: ps.map((p, i) => aclItem(p, i === 4 ? { aces: [{ sid: USER, allow: true, rights: 0x40000000, inherit_only: false }] } : {})) } : okCollect(ps)) }), 'NATIVE_INSTALL.INSTALLED_ACL', (f) => { assert.equal(existsSync(f.root), false) })
  run('a reparse point on the installed chain', (f) => f.o({ collect: (ps) => (ps.length === 7 && ps[2] === f.target ? { user_sid: USER, items: ps.map((p, i) => aclItem(p, i === 1 ? { reparse: true } : {})) } : okCollect(ps)) }), 'NATIVE_INSTALL.INSTALLED_ACL')
  run('something planted in the target while it is written: our four files go, the foreign one and the directories holding it stay and are reported', (f) => f.o({ collect: (ps) => { if (ps.length === 3 && ps[2] === f.target) writeFileSync(path.join(f.target, 'planted.txt'), 'x'); return okCollect(ps) } }), 'NATIVE_INSTALL.POST_WRITE', (f, r) => {
    assert.deepEqual(listing(f.target), ['planted.txt'], 'no recursive delete: exactly our own files were unlinked'); assert.deepEqual(listing(f.root), [f.reviewed]); assert.ok(r.left.includes(f.target), 'reported'); assert.ok(r.left.includes(f.root), 'the base that still holds it is reported too') })
  run('a target somebody else creates after the existence check survives untouched (fixed code, never reused)', (f) => f.o({ collect: (ps) => { if (ps.length === 3 && ps[2] === f.staging) { mkdirSync(f.target); writeFileSync(path.join(f.target, 'theirs.txt'), 'theirs') } return okCollect(ps) } }), 'NATIVE_INSTALL.TARGET_APPEARED', (f, r) => {
    assert.deepEqual(listing(f.target), ['theirs.txt']); assert.equal(readFileSync(path.join(f.target, 'theirs.txt'), 'utf8'), 'theirs'); assert.equal(existsSync(f.staging), false, 'our staging is cleaned'); assert.ok(!r.left.includes(f.target), 'a directory this run did not create is never reported as its own leftover') })
  run('a staging directory that already exists is never reused or removed', (f) => { mkdirSync(f.root); mkdirSync(f.staging); writeFileSync(path.join(f.staging, 'old.txt'), 'old'); return f.o() }, 'NATIVE_INSTALL.STAGING_EXISTS', (f) => { assert.deepEqual(listing(f.staging), ['old.txt']); assert.equal(f.compile.calls.length, 0) })
  // a foreign file in the compiler's temp directory is never deleted: the install still stands and the leftovers are reported
  const f = installFixture()
  try {
    const r = install(f.args, f.o({ run: fakeRun({ tweak: (n) => { if (n === 1) writeFileSync(path.join(f.staging, 'tmp', 'compiler-temp.bin'), 'x') } }).run }))
    assert.equal(r.reviewed_ref, f.reviewed); assert.deepEqual(r.staging_leftovers.sort(), [f.staging, path.join(f.staging, 'tmp')].sort()); assert.deepEqual(listing(path.join(f.staging, 'tmp')), ['compiler-temp.bin'], 'left in place')
    assert.deepEqual(listing(f.staging), ['tmp'], 'our own sources and outputs were unlinked'); assert.equal(verifyInstalled({ reviewedRef: f.reviewed, recordSha256: f.record_sha256 }, f.o()).ok, true)
  } finally { f.cleanup() }
})

test('native-helpers cleanup never follows a junction or a link and never deletes recursively', () => {
  const w = mkdtempSync(path.join(os.tmpdir(), 'v3z-created-'))
  try {
    // a directory this run created is replaced by a junction (a symlink off Windows) to a directory holding a file of the same name
    const other = path.join(w, 'other'); mkdirSync(other); writeFileSync(path.join(other, 'ours.txt'), 'must survive')
    const c = new Created(); const d = path.join(w, 'made'); c.dir(d); c.file(path.join(d, 'ours.txt'), Buffer.from('x'))
    rmSync(path.join(d, 'ours.txt')); rmSync(d, { recursive: true }); symlinkSync(other, d, 'junction')
    const left = c.cleanup(); assert.equal(existsSync(path.join(other, 'ours.txt')), true, 'nothing was unlinked through the junction: the victim file still exists'); assert.equal(readFileSync(path.join(other, 'ours.txt'), 'utf8'), 'must survive'); assert.ok(left.includes(d) && left.includes(path.join(d, 'ours.txt')), 'both reported'); rmSync(d)
    // our file replaced by a directory, and a directory with a foreign file
    const c2 = new Created(); const e = path.join(w, 'e'); c2.dir(e); c2.file(path.join(e, 'a.bin'), Buffer.from('x')); c2.file(path.join(e, 'b.bin'), Buffer.from('y'))
    rmSync(path.join(e, 'a.bin')); mkdirSync(path.join(e, 'a.bin')); writeFileSync(path.join(e, 'a.bin', 'inner'), 'z'); writeFileSync(path.join(e, 'foreign.txt'), 'f')
    const left2 = c2.cleanup(); assert.deepEqual(listing(e), ['a.bin', 'foreign.txt'], 'b.bin (ours, still a regular file) went; the replacement directory and the foreign file stayed'); assert.deepEqual(listing(path.join(e, 'a.bin')), ['inner'])
    assert.deepEqual(left2.sort(), [path.join(e, 'a.bin'), e].sort())
    // a file path of ours that has become a junction or link (even to a directory) is neither unlinked nor followed: it stays and is reported
    const c7 = new Created(); const k = path.join(w, 'k'); c7.dir(k); const kf = path.join(k, 'f.bin'); c7.file(kf, Buffer.from('1')); rmSync(kf); symlinkSync(other, kf, 'junction')
    const left7 = c7.cleanup(); assert.ok(left7.includes(kf), 'reported'); assert.equal(existsSync(kf), true, 'the link is still there'); assert.equal(readFileSync(path.join(other, 'ours.txt'), 'utf8'), 'must survive'); rmSync(kf); rmdirSync(k)
    // a clean run leaves nothing; a directory somebody else created is never recorded
    const c3 = new Created(); const g = path.join(w, 'g'); c3.dir(g); c3.file(path.join(g, 'f'), Buffer.from('1')); assert.deepEqual(c3.cleanup(), []); assert.equal(existsSync(g), false)
    mkdirSync(path.join(w, 'theirs')); const c4 = new Created(); assert.throws(() => c4.dir(path.join(w, 'theirs')), (x) => x.code === 'EEXIST'); assert.deepEqual(c4.cleanup(), []); assert.equal(existsSync(path.join(w, 'theirs')), true)
    // a file that already exists is never overwritten or recorded
    writeFileSync(path.join(w, 'prior'), 'prior'); const c5 = new Created(); assert.throws(() => c5.file(path.join(w, 'prior'), Buffer.from('x')), (x) => x.code === 'EEXIST'); assert.deepEqual(c5.cleanup(), []); assert.equal(existsSync(path.join(w, 'prior')), true, 'a file that already existed is never recorded as ours, so cleanup never removes it'); assert.equal(readFileSync(path.join(w, 'prior'), 'utf8'), 'prior')
    // a hard-linked foreign name is not a regular single file of ours only through lstat: the unlink removes the NAME this run wrote, never the other link
    const c6 = new Created(); const h = path.join(w, 'h'); c6.dir(h); c6.file(path.join(h, 'x'), Buffer.from('1')); linkSync(path.join(h, 'x'), path.join(w, 'x-other-name')); assert.deepEqual(c6.cleanup(), []); assert.equal(readFileSync(path.join(w, 'x-other-name'), 'utf8'), '1')
  } finally { rmSync(w, { recursive: true, force: true }) }
})

test('native-helpers toolchain and inheritance helpers: ancestors stop below the drive root and are listed once; an inheritable non-admin write entry is found, CREATOR OWNER is not', () => {
  const tc = { csc: { path: 'C:\\Tools\\Roslyn\\csc.exe' }, compiler_files: [{ name: 'Microsoft.CodeAnalysis.dll' }, { name: 'csc.exe' }], reference_dir: 'C:\\Windows\\Microsoft.NET\\Framework64\\v4.0.30319', references: [{ name: 'mscorlib.dll' }, { name: 'System.dll' }] }
  assert.deepEqual(toolchainPaths(tc), ['C:\\Tools\\Roslyn\\Microsoft.CodeAnalysis.dll', 'C:\\Tools\\Roslyn\\csc.exe', 'C:\\Tools\\Roslyn', 'C:\\Tools', 'C:\\Windows\\Microsoft.NET\\Framework64\\v4.0.30319\\mscorlib.dll', 'C:\\Windows\\Microsoft.NET\\Framework64\\v4.0.30319\\System.dll',
    'C:\\Windows\\Microsoft.NET\\Framework64\\v4.0.30319', 'C:\\Windows\\Microsoft.NET\\Framework64', 'C:\\Windows\\Microsoft.NET', 'C:\\Windows'], 'no drive root, no duplicate')
  const ace = (sid, rights, inherit_only, allow = true) => ({ sid, allow, rights, inherit_only })
  const item = (...aces) => ({ path: 'C:\\Program Files\\PatelRep\\dh3-native', aces })
  assert.deepEqual(inheritableWriteProblems(item(ace(ADMIN, 0x1f01ff, true), ace('S-1-3-0', 0x10000000, true), ace('S-1-5-32-545', 0x1200a9, true), ace('S-1-5-32-545', -0x60000000, true), ace(USER, 0x2, false))), [], 'admin, CREATOR OWNER, read-only and non-inheritable entries are not this check')
  for (const [name, a] of [['write data', ace(USER, 0x2, true)], ['append', ace(USER, 0x4, true)], ['delete', ace(USER, 0x10000, true)], ['generic all', ace(USER, 0x10000000, true)], ['generic write', ace(USER, 0x40000000, true)], ['change permissions', ace('S-1-5-11', 0x40000, true)]]) assert.equal(inheritableWriteProblems(item(a)).length, 1, name)
  assert.deepEqual(inheritableWriteProblems(item(ace(USER, 0x2, true, false))), [], 'a deny entry never widens access'); assert.deepEqual(inheritableWriteProblems(null), [])
  assert.match(inheritableWriteProblems(item(ace(USER, 0x2, true)))[0], /^ACL\.INHERITABLE_NON_ADMIN_WRITE:S-1-5-21-/)
  assert.ok(chainProblems(['x'], () => ({ user_sid: USER, items: [{ ...aclItem('x'), aces: [ace(USER, 0x2, true)] }] }), { inheritableAt: 0 }).some((p) => p.startsWith('ACL.INHERITABLE_NON_ADMIN_WRITE:')))
  assert.deepEqual(chainProblems(['x'], () => ({ user_sid: USER, items: [{ ...aclItem('x'), aces: [ace(USER, 0x2, true)] }] })), [], 'without the request only the ordinary rule applies')
})

test('native-helpers verify: a tampered, extended, linked or badly protected installation is reported, and verify never changes anything', () => {
  const f = installFixture()
  try {
    install(f.args, f.o()); const ref = { reviewedRef: f.reviewed, recordSha256: f.record_sha256 }
    const problems = (o = f.o()) => verifyInstalled(ref, o).problems
    assert.deepEqual(problems(), [])
    const exe = path.join(f.target, HELPERS[0].file); const original = readFileSync(exe)
    writeFileSync(exe, Buffer.concat([original.subarray(0, original.length - 1), Buffer.from('X')])); assert.deepEqual(problems(), [`VERIFY.DIGEST_MISMATCH:${HELPERS[0].file}`], 'one changed byte'); writeFileSync(exe, original)
    writeFileSync(path.join(f.target, 'extra.exe'), 'x'); assert.ok(problems().includes('VERIFY.UNEXPECTED_ENTRIES')); rmSync(path.join(f.target, 'extra.exe'))
    linkSync(exe, path.join(f.work, 'second-name.exe')); assert.deepEqual(problems(), [`VERIFY.MULTIPLE_LINKS:${HELPERS[0].file}`], 'a hard link from elsewhere'); rmSync(path.join(f.work, 'second-name.exe'))
    assert.ok(problems(f.o({ collect: (ps) => ({ user_sid: USER, items: ps.map((p, i) => aclItem(p, i === 3 ? { aces: [{ sid: USER, allow: true, rights: 0x2, inherit_only: false }] } : {})) }) })).some((p) => p.startsWith('ACL.NON_ADMIN_WRITE:')), 'a write-capable ACE on a helper')
    assert.deepEqual(problems(f.o({ collect: () => null })), ['ACL.UNREADABLE'])
    assert.equal(problems(f.o({ layout: { api: path, local: () => false } })).filter((p) => p.startsWith('VERIFY.LAYOUT:')).length, 3, 'the launch check would not accept these paths')
    assert.deepEqual(verifyInstalled({ ...ref, reviewedRef: 'd'.repeat(40) }, f.o()).problems, ['VERIFY.NOT_INSTALLED'])
    assert.deepEqual(verifyInstalled({ ...ref, recordSha256: 'f'.repeat(64) }, f.o()).problems, ['VERIFY.RECORD_DIGEST_MISMATCH'], 'the digest the owner reviewed')
    assert.equal(code(() => verifyInstalled({ ...ref, reviewedRef: 'HEAD' }, f.o())), 'NATIVE_VERIFY.REVIEWED_REF_NOT_FULL_SHA'); assert.equal(code(() => verifyInstalled({ ...ref, recordSha256: undefined }, f.o())), 'NATIVE_RECORD.SHA256_MISSING')
    rmSync(path.join(f.target, INSTALLED_RECORD)); assert.deepEqual(problems(), ['VERIFY.RECORD_MISSING'])
    assert.ok(chainProblems([f.root], () => ({ user_sid: USER, items: [aclItem(f.root, { owner: USER })] })).some((p) => p.startsWith('ACL.OWNER_NOT_ADMIN:')))
  } finally { f.cleanup() }
})

test('native-helpers command line: strict arguments, Windows only for anything that writes, fixed refusal codes, leftovers reported, and pins/install --dry-run work from a reviewed record file', () => {
  const spec = { value: ['--a', '--b'], flag: ['--f'] }
  assert.deepEqual([...parseArgs(['--a', '1', '--f'], spec)], [['--a', '1'], ['--f', true]])
  for (const bad of [['--c', '1'], ['--a'], ['--a', '--b'], ['--a', '1', '--a', '2'], ['--f', '--f'], ['x'], ['--a', '1', 'stray']]) assert.equal(parseArgs(bad, spec), null, JSON.stringify(bad))
  const out = []; const log = (s) => out.push(s); const last = () => JSON.parse(out.at(-1))
  assert.equal(main([], { log }), 2); assert.equal(main(['frobnicate'], { log }), 2)
  assert.equal(main(['build', '--bogus', 'x'], { log, platform: 'win32' }), 2); assert.deepEqual(last(), { ok: false, code: 'NATIVE_HELPERS.BAD_ARGUMENTS' })
  assert.equal(main(['install', '--build-dir', 'x', '--record-sha256', 'a'.repeat(64)], { log, platform: 'win32' }), 2); assert.deepEqual(last(), { ok: false, code: 'NATIVE_HELPERS.BAD_ARGUMENTS' }, 'the user build directory is no longer an input')
  assert.equal(main(['build', '--pins-ref', 'a'.repeat(40)], { log, platform: 'win32' }), 2); assert.deepEqual(last(), { ok: false, code: 'NATIVE_HELPERS.BAD_ARGUMENTS' }, 'a missing required value')
  for (const argv of [['build', '--pins-ref', 'a'.repeat(40), '--csc', 'x', '--csc-sha256', 'a'.repeat(64), '--ref-dir', 'y', '--out', 'z'], ['install', '--record', 'x', '--record-sha256', 'a'.repeat(64)], ['verify', '--reviewed-ref', 'a'.repeat(40), '--record-sha256', 'a'.repeat(64)]]) {
    assert.equal(main(argv, { log, platform: 'linux' }), 2, argv[0]); assert.deepEqual(last(), { ok: false, code: 'NATIVE_HELPERS.WINDOWS_ONLY' }, argv[0]) }
  assert.equal(main(['install', '--record', 'x', '--record-sha256', 'a'.repeat(64), '--dry-run'], { log, platform: 'linux' }), 1); assert.equal(last().code, 'NATIVE_RECORD.FILE_NOT_ABSOLUTE', 'a dry run is allowed off Windows and reaches the record check')
  const f = installFixture()
  try {
    assert.equal(main(['pins', '--record', f.recordFile, '--record-sha256', f.record_sha256], { log, platform: 'linux' }), 0); assert.equal(last().native_helpers.job.sha256, f.record.outputs[0].sha256); assert.equal(last().ok, true)
    assert.equal(main(['pins', '--record', f.recordFile, '--record-sha256', 'e'.repeat(64)], { log, platform: 'linux' }), 1); assert.deepEqual(last(), { ok: false, code: 'NATIVE_RECORD.DIGEST_MISMATCH' })
    assert.equal(main(['install', '--record', f.recordFile, '--record-sha256', f.record_sha256, '--dry-run'], { log, platform: 'linux' }), 0); assert.equal(last().dry_run, true)
  } finally { f.cleanup() }
})

test('native-helpers install: it runs only from the installed pinned dh3-code copy, by the pinned Node, with the machine environment, and trusts only a copy whose closure equals the digest the owner copied from the merged PR', () => {
  const run = (name, make, want, after) => {
    const f = installFixture()
    try { const o = make(f); const r = refusal(() => install(f.args, o)); assert.equal(r.code, want, name); assert.equal(f.compile.calls.length, 0, `${name}: nothing was compiled`); assert.equal(existsSync(f.root), false, `${name}: nothing was created`); after?.(f, name) } finally { f.cleanup() }
  }
  const tool = (d) => path.join(d, 'scripts', 'developer-harness-v3', 'infra', 'native-helpers.mjs')
  run('run from a checkout', (f) => f.o({ moduleFile: tool(f.dir) }), 'NATIVE_INSTALL.NOT_RUN_FROM_THE_INSTALLED_CODE')
  run('another file of the installed copy', (f) => f.o({ moduleFile: path.join(f.copy, 'scripts', 'developer-harness-v3', 'native', 'x.mjs') }), 'NATIVE_INSTALL.NOT_RUN_FROM_THE_INSTALLED_CODE')
  run('a directory that is not a full sha', (f) => f.o({ moduleFile: tool(path.join(f.pf, 'PatelRep', 'dh3-code', 'latest')) }), 'NATIVE_INSTALL.NOT_RUN_FROM_THE_INSTALLED_CODE')
  run('a copy of another review than the record', (f) => { const other = path.join(f.pf, 'PatelRep', 'dh3-code', 'b'.repeat(40)); renameSync(f.copy, other); return f.o({ moduleFile: tool(other) }) }, 'NATIVE_INSTALL.COPY_NOT_THE_RECORDED_REVIEW')
  run('a wrong closure digest', (f) => { f.args.closureDigest = 'a'.repeat(64); return f.o() }, 'NATIVE_INSTALL.CLOSURE_DIGEST_MISMATCH')
  run('no closure digest', (f) => { delete f.args.closureDigest; return f.o() }, 'NATIVE_INSTALL.CLOSURE_DIGEST_MISSING')
  run('an upper-case closure digest', (f) => { f.args.closureDigest = f.closureDigest.toUpperCase(); return f.o() }, 'NATIVE_INSTALL.CLOSURE_DIGEST_MISSING')
  run('a file of the copy added after the digest was copied', (f) => { writeFileSync(path.join(f.copy, 'scripts', 'developer-harness-v3', 'extra.mjs'), 'x'); return f.o() }, 'NATIVE_INSTALL.CLOSURE_DIGEST_MISMATCH')
  run('a manifest that names another closure', (f) => { writeFileSync(path.join(f.copy, 'dh3-worker-code.json'), JSON.stringify({ kind: 'dh3-worker-code', reviewed_ref: f.reviewed, closure_digest: 'c'.repeat(64) })); return f.o() }, 'NATIVE_INSTALL.COPY_MANIFEST_MISMATCH')
  run('no manifest', (f) => { rmSync(path.join(f.copy, 'dh3-worker-code.json')); return f.o() }, 'NATIVE_INSTALL.COPY_MANIFEST_MISMATCH')
  run('a non-admin write entry on ONE closure file', (f) => f.o({ collect: (ps) => ({ user_sid: USER, items: ps.map((p) => aclItem(p, p === path.join(f.copy, ...HELPERS[1].source.split('/')) ? { aces: [{ sid: USER, allow: true, rights: 0x2, inherit_only: false }] } : {})) }) }), 'NATIVE_INSTALL.COPY_ACL')
  run('a directory of the copy that a user owns', (f) => f.o({ collect: (ps) => ({ user_sid: USER, items: ps.map((p) => aclItem(p, p === path.join(f.copy, 'scripts', 'developer-harness-v3', 'native') ? { owner: USER } : {})) }) }), 'NATIVE_INSTALL.COPY_ACL')
  run('a writable ancestor of the copy (dh3-code)', (f) => f.o({ collect: (ps) => ({ user_sid: USER, items: ps.map((p) => aclItem(p, p === path.dirname(f.copy) ? { aces: [{ sid: USER, allow: true, rights: 0x4, inherit_only: false }] } : {})) }) }), 'NATIVE_INSTALL.COPY_ACL')
  run('a link inside the copy', (f) => { symlinkSync(f.work, path.join(f.copy, 'scripts', 'link'), 'junction'); return f.o() }, 'NATIVE_INSTALL.COPY_HAS_A_LINK')
  run('a Node that is not the pinned one', (f) => f.o({ execPath: path.join(f.pf, 'elsewhere', 'node.exe') }), 'NATIVE_INSTALL.NOT_THE_PINNED_NODE')
  run('a pinned Node whose directory a user owns', (f) => f.o({ collect: (ps) => ({ user_sid: USER, items: ps.map((p) => aclItem(p, p === path.dirname(f.nodeExe) ? { owner: USER } : {})) }) }), 'NATIVE_INSTALL.NODE_ACL')
  run('a ProgramFiles in the environment that is not the machine value', (f) => f.o({ env: { ...f.env, ProgramFiles: path.join(f.work, 'PF2') } }), 'NATIVE_INSTALL.ENVIRONMENT_NOT_THE_MACHINE')
  run('a windir in the environment that is not the system directory of the module drive', (f) => f.o({ env: { ...f.env, windir: 'D:\\Planted' } }), 'NATIVE_INSTALL.SYSTEMROOT_NOT_THE_MODULE_DRIVE')
  run('machine values that cannot be read', (f) => f.o({ machine: () => { throw new InstallError('NATIVE_INSTALL.MACHINE_FACTS_UNREADABLE') } }), 'NATIVE_INSTALL.MACHINE_FACTS_UNREADABLE')
  // a dry run needs no installed copy; a big copy is ACL-checked in chunks and installs
  const f = installFixture()
  try {
    assert.equal(install(f.args, f.o({ dryRun: true, moduleFile: tool(f.dir), execPath: process.execPath })).dry_run, true, 'a dry run is evidence only and may run from a checkout')
    for (let i = 0; i < 120; i++) write(f.copy, `scripts/developer-harness-v3/extra/file-${i}.mjs`, `// ${i}\n`); f.args.closureDigest = f.seal(); const sizes = []
    const r = install(f.args, f.o({ collect: (ps) => { sizes.push(ps.length); return okCollect(ps) } })); assert.equal(r.reviewed_ref, f.reviewed); assert.ok(Math.max(...sizes) <= 40 && sizes.length > 4, `chunks: ${sizes}`)
  } finally { f.cleanup() }
})

test('native-helpers machine facts and installed-copy location: HKLM values via an absolute reg.exe with an empty environment, the module path decides the copy, nothing comes from the environment', () => {
  const out = (name, value) => `\r\nHKEY_LOCAL_MACHINE\\SOFTWARE\\X\r\n    ${name}    REG_SZ    ${value}\r\n\r\n`
  assert.equal(parseRegValue(out('SystemRoot', 'C:\\WINDOWS'), 'SystemRoot'), 'C:\\WINDOWS'); assert.equal(parseRegValue(out('ProgramFilesDir', 'C:\\Program Files'), 'ProgramFilesDir'), 'C:\\Program Files')
  assert.equal(parseRegValue(out('SystemRoot', 'C:\\WINDOWS'), 'ProgramFilesDir'), null); assert.equal(parseRegValue('    SystemRoot    REG_EXPAND_SZ    %x%', 'SystemRoot'), null); assert.equal(parseRegValue('', 'SystemRoot'), null)
  const mod = `C:\\Program Files\\PatelRep\\dh3-code\\${'a'.repeat(40)}\\scripts\\developer-harness-v3\\infra\\native-helpers.mjs`
  const reg = (over = {}) => { const calls = []; const acl = []; const values = { SystemRoot: 'C:\\WINDOWS', ProgramFilesDir: 'C:\\Program Files', ...over }
    const run = (exe, args) => { calls.push([exe, args]); const name = args[3]; return values[name] === undefined ? { status: 1, stdout: '' } : { status: 0, stdout: out(name, values[name]) } }
    return { calls, acl, run, collect: (ps) => { acl.push(ps); return okCollect(ps) } } }
  const w = reg(); assert.deepEqual(machineFacts({ moduleFile: mod, run: w.run, collect: w.collect }), { systemRoot: 'C:\\WINDOWS', programFiles: 'C:\\Program Files' })
  assert.deepEqual(w.calls, [['C:\\Windows\\System32\\reg.exe', ['query', 'HKLM\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion', '/v', 'SystemRoot']], ['C:\\Windows\\System32\\reg.exe', ['query', 'HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion', '/v', 'ProgramFilesDir']]])
  assert.deepEqual(w.acl, [['C:\\Windows\\System32\\reg.exe', 'C:\\Windows\\System32', 'C:\\Windows']], 'reg.exe and its ancestors (below the drive root) are checked admin-only first')
  for (const [name, o, mk] of [['reg.exe not admin-only', {}, (x) => ({ ...x, collect: (ps) => ({ user_sid: USER, items: ps.map((p, i) => aclItem(p, i === 0 ? { owner: USER } : {})) }) })], ['reg fails', { SystemRoot: undefined }, (x) => x], ['no program files value', { ProgramFilesDir: undefined }, (x) => x],
    ['a Windows directory other than <drive>\\Windows', { SystemRoot: 'D:\\Windows' }, (x) => x], ['a program files value that is not a drive path', { ProgramFilesDir: '\\\\host\\share' }, (x) => x]]) {
    const x = mk(reg(o)); assert.equal(code(() => machineFacts({ moduleFile: mod, run: x.run, collect: x.collect })), 'NATIVE_INSTALL.MACHINE_FACTS_UNREADABLE', name) }
  assert.equal(code(() => machineFacts({ moduleFile: '/not/a/drive/path', run: w.run, collect: w.collect })), 'NATIVE_INSTALL.MACHINE_FACTS_UNREADABLE'); assert.equal(code(() => machineFacts({ moduleFile: undefined })), 'NATIVE_INSTALL.MACHINE_FACTS_UNREADABLE')
  const base = 'C:\\Program Files\\PatelRep\\dh3-code'; const ok = (rel) => installedCopyRoot(`${base}\\${'a'.repeat(40)}\\${rel}`, base)
  assert.equal(ok('scripts\\developer-harness-v3\\infra\\native-helpers.mjs'), `${base}\\${'a'.repeat(40)}`); assert.equal(installedCopyRoot(mod.toLowerCase(), base.toLowerCase()), `${base.toLowerCase()}\\${'a'.repeat(40)}`)
  for (const rel of ['scripts\\developer-harness-v3\\infra\\other.mjs', 'scripts\\developer-harness-v3\\native-helpers.mjs', 'scripts\\developer-harness-v3\\infra\\sub\\native-helpers.mjs', '..\\x\\scripts\\developer-harness-v3\\infra\\native-helpers.mjs']) assert.equal(ok(rel), null, rel)
  assert.equal(installedCopyRoot(`${base}\\${'A'.repeat(40)}\\scripts\\developer-harness-v3\\infra\\native-helpers.mjs`, base), null, 'an upper-case sha'); assert.equal(installedCopyRoot(`C:\\Users\\x\\repo\\scripts\\developer-harness-v3\\infra\\native-helpers.mjs`, base), null); assert.equal(installedCopyRoot(undefined, base), null)
  const sizes = []; assert.deepEqual(aclChunked(Array.from({ length: 95 }, (_, i) => `p${i}`), (ps) => { sizes.push(ps.length); return okCollect(ps) }), []); assert.deepEqual(sizes, [40, 40, 15])
  assert.ok(aclChunked(['a', 'b'], (ps) => ({ user_sid: USER, items: ps.map((p) => aclItem(p, { owner: USER })) })).length > 0)
})

test('native-helpers install ORDER: the environment SystemRoot and windir are checked against the system directory of the module drive BEFORE any child process (machine facts, any ACL collector) starts', () => {
  const run = (name, make) => {
    const f = installFixture(); const seen = []
    try { const o = make(f); const r = refusal(() => install(f.args, { ...o, machine: () => { seen.push('machine'); return o.machine() }, collect: (ps) => { seen.push('collect'); return o.collect(ps) } })); assert.equal(r.code, 'NATIVE_INSTALL.SYSTEMROOT_NOT_THE_MODULE_DRIVE', name); assert.deepEqual(seen, [], `${name}: no HKLM read and no ACL read (each starts a child process) happened first`); assert.equal(f.compile.calls.length, 0) } finally { f.cleanup() }
  }
  run('a SystemRoot planted on another drive', (f) => f.o({ env: { ...f.env, SystemRoot: 'D:\\Windows' } }))
  run('a windir planted on another drive', (f) => f.o({ env: { ...f.env, windir: 'D:\\Windows' } }))
  run('a SystemRoot in another directory of the right drive', (f) => f.o({ env: { ...f.env, SystemRoot: 'C:\\Users\\x\\Windows' } }))
  run('a module path without a drive', (f) => f.o({ layout: { ...LAYOUT, drive: () => null } }))
  const f = installFixture(); try { const seen = []; const r = install(f.args, f.o({ collect: (ps) => { seen.push(ps.length); return okCollect(ps) }, env: { ...f.env, windir: undefined } })); assert.equal(r.reviewed_ref, f.reviewed, 'an absent windir falls back to SystemRoot'); assert.ok(seen.length > 0) } finally { f.cleanup() }
})

test('native-helpers install: OPENSSL_* and SSL_CERT_* variables are refused like NODE_*, and the printed elevated block is one guarded PowerShell block of short lines built on guardLines()', () => {
  const f = installFixture()
  try {
    for (const k of ['OPENSSL_CONF', 'SSL_CERT_FILE']) { const r = refusal(() => install(f.args, f.o({ env: { ...f.env, [k]: 'x' } }))); assert.equal(r.code, 'NATIVE_INSTALL.NODE_ENVIRONMENT_REFUSED', k); assert.match(String(r.detail ?? ''), /.*/) }
    assert.equal(install(f.args, f.o({ dryRun: true, env: { ...f.env, OPENSSL_CONF: 'x' } })).dry_run, true, 'a dry run is evidence only')
    const base = { record: f.record, recordFile: f.recordFile, recordSha256: f.record_sha256, closureDigest: f.closureDigest }
    const lines = installPlanLines(base); assert.ok(lines.every((l) => l.length <= 78), 'short lines that do not wrap'); assert.equal(lines.at(-1), '}'); assert.equal(lines.indexOf('& {') >= 0, true)
    const at = lines.indexOf(guardLines()[0]); assert.ok(at > 0 && JSON.stringify(lines.slice(at, at + guardLines().length)) === JSON.stringify(guardLines()), 'the guard of infra/accounts.mjs, imported and not copied')
    const text = lines.join('\n'); for (const want of ["'OPENSSL_*'", "'SSL_CERT_*'", "WindowsBuiltInRole]::Administrator", "IsInRole($ra)", `dh3-code\\${f.reviewed}`, `'${f.record_sha256}'`, `'${f.closureDigest}'`, '& $node $tool @a', 'SEPARATE administrator account']) assert.ok(text.includes(want), want)
    assert.ok(!text.includes("IsInRole('Administrators')"), 'no localized role name'); assert.ok(lines.includes("  if ($ev) { throw 'OPENSSL_* or SSL_CERT_* variable is set' }"), 'the guard actually throws'); assert.ok(lines.includes("  if ($LASTEXITCODE -ne 0) { throw 'install failed' }"), 'the exit code is checked')
    assert.ok(lines.indexOf("  $ErrorActionPreference = 'Stop'") < at && at < lines.findIndex((l) => l.startsWith('  & $node')), 'stop-on-error first, guard before the install')
    assert.equal(code(() => installPlanLines({ ...base, recordSha256: 'x' })), 'NATIVE_PLAN.DIGEST_INVALID'); assert.equal(code(() => installPlanLines({ ...base, closureDigest: undefined })), 'NATIVE_PLAN.DIGEST_INVALID')
    for (const bad of ['relative.json', `${f.recordFile}'; evil`, `${f.recordFile}$x`]) assert.equal(code(() => installPlanLines({ ...base, recordFile: bad })), 'NATIVE_PLAN.RECORD_PATH_INVALID', bad)
    const out = []; assert.equal(main(['plan', '--record', f.recordFile, '--record-sha256', f.record_sha256, '--closure-digest', f.closureDigest], { log: (s) => out.push(s), platform: 'linux' }), 0); assert.equal(out[0], lines.join('\n'), 'the command prints exactly this block')
  } finally { f.cleanup() }
})
