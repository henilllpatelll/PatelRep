// D3.4 V3 CI runner: registry exactness, result judgement (no vacuous pass, no skips), environment hygiene. The runner itself is NOT run here recursively.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { EXPECTED_FILES, checkRegistry, discover, judge, minimalEnv, parseCounts, runAll } from '../ci/run-v3-suites.mjs'

test('the pinned list equals the discovered list: a test file cannot silently drop out of (or sneak into) CI', () => {
  assert.deepEqual(checkRegistry(), []); assert.deepEqual(discover(), [...EXPECTED_FILES].sort())
  assert.deepEqual(checkRegistry([...discover(), 'evil.test.mjs']), ['REGISTRY.UNLISTED_TEST_FILE:evil.test.mjs']); assert.deepEqual(checkRegistry(discover().slice(1)), [`REGISTRY.MISSING_TEST_FILE:${discover()[0]}`])
})

test('result judgement fails closed: unparseable output, zero tests, any failure/cancel/skip, pass-count mismatch and a non-zero exit are all failures', () => {
  const ok = parseCounts('ℹ tests 5\nℹ pass 5\nℹ fail 0\nℹ cancelled 0\nℹ skipped 0\n'); assert.deepEqual(judge(ok, 0), [])
  assert.deepEqual(judge(parseCounts('garbage'), 0), ['RESULT.UNPARSEABLE']); assert.ok(judge(parseCounts('ℹ tests 0\nℹ pass 0\nℹ fail 0\nℹ skipped 0'), 0).includes('RESULT.ZERO_TESTS'))
  assert.ok(judge(parseCounts('ℹ tests 5\nℹ pass 4\nℹ fail 1\nℹ cancelled 0\nℹ skipped 0'), 1).includes('RESULT.FAILURES')); assert.ok(judge(parseCounts('ℹ tests 5\nℹ pass 4\nℹ fail 0\nℹ cancelled 0\nℹ skipped 1'), 0).includes('RESULT.SKIPS_NOT_ALLOWED'))
  assert.ok(judge(parseCounts('ℹ tests 5\nℹ pass 3\nℹ fail 0\nℹ cancelled 0\nℹ skipped 0'), 0).includes('RESULT.PASS_COUNT_MISMATCH')); assert.ok(judge(ok, 1).includes('RESULT.NONZERO_EXIT:1')); assert.ok(judge(parseCounts('ℹ tests 5\nℹ pass 5\nℹ fail 0\nℹ cancelled 1\nℹ skipped 0'), 0).includes('RESULT.FAILURES'))
})

test('the child environment is rebuilt: no secrets, proxies or tokens are inherited; heap is bounded; execution is sequential per file', () => {
  process.env.DH34_CANARY_TOKEN = 'must-not-leak'; process.env.HTTPS_PROXY = 'http://example.invalid'; process.env.ANTHROPIC_API_KEY = 'sk-test'
  try { const e = minimalEnv(); assert.ok(!Object.keys(e).some((k) => /TOKEN|KEY|PROXY|SECRET/i.test(k))); assert.equal(e.NODE_OPTIONS, '--max-old-space-size=1024'); assert.equal(e.CI, 'true') } finally { delete process.env.DH34_CANARY_TOKEN; delete process.env.HTTPS_PROXY; delete process.env.ANTHROPIC_API_KEY }
  const seen = []; const fake = (cmd, args) => { seen.push(args); return { status: 0, stdout: 'ℹ tests 2\nℹ pass 2\nℹ fail 0\nℹ cancelled 0\nℹ skipped 0\n' } }
  const w = process.stdout.write; process.stdout.write = () => true
  try { const r = runAll({ files: discover(), spawn: fake }); assert.ok(r.ok, r.problems.join()); assert.equal(seen.length, EXPECTED_FILES.length); assert.ok(seen.every((a) => a.includes('--test-concurrency=1') && a.includes('--test-reporter=spec') && a[0] === '--test')) } finally { process.stdout.write = w }
  const bad = (cmd, args) => ({ status: args.at(-1).includes('d34-glue') ? 1 : 0, stdout: 'ℹ tests 1\nℹ pass 1\nℹ fail 0\nℹ cancelled 0\nℹ skipped 0\n' }); process.stdout.write = () => true
  try { assert.equal(runAll({ files: discover(), spawn: bad }).ok, false) } finally { process.stdout.write = w }
})

test('D3.6 (G-V3-CI negative fixture): the REAL runner CLI exits 0 only when every registered file passes, and NON-ZERO when one registered file fails — so the CI step, and with it Release Workflow Contract and CI Gate, fail', async () => {
  // A DISPOSABLE tree: the unmodified runner copied next to the full registry, every file a trivial passing test. Nothing in the repository is changed or run.
  const { copyFileSync, mkdtempSync, mkdirSync, writeFileSync } = await import('node:fs'); const os = await import('node:os'); const path = await import('node:path'); const { spawnSync } = await import('node:child_process'); const { fileURLToPath } = await import('node:url')
  const root = mkdtempSync(path.join(os.tmpdir(), 'dh36-ci-neg-')); const ci = path.join(root, 'scripts/developer-harness-v3/ci'); const d = path.join(root, 'scripts/developer-harness-v3/tests'); mkdirSync(ci, { recursive: true }); mkdirSync(d, { recursive: true })
  copyFileSync(fileURLToPath(new URL('../ci/run-v3-suites.mjs', import.meta.url)), path.join(ci, 'run-v3-suites.mjs'))
  for (const f of EXPECTED_FILES) writeFileSync(path.join(d, f), "import {test} from 'node:test'; test('fixture', () => {})")
  const cli = () => spawnSync(process.execPath, [path.join(ci, 'run-v3-suites.mjs')], { cwd: root, encoding: 'utf8', env: { PATH: process.env.PATH, SYSTEMROOT: process.env.SYSTEMROOT, TEMP: os.tmpdir(), TMP: os.tmpdir() }, maxBuffer: 16 * 1024 * 1024, timeout: 600_000 })
  const control = cli(); assert.equal(control.status, 0, `control: every registered file passes -> exit 0\n${control.stdout.slice(-400)}`); assert.match(control.stdout, new RegExp(`"ok":true,"total_tests":${EXPECTED_FILES.length},"files":${EXPECTED_FILES.length}`))
  writeFileSync(path.join(d, EXPECTED_FILES[7]), "import {test} from 'node:test'; import assert from 'node:assert/strict'; test('fixture', () => assert.equal(1, 2))")
  const failing = cli(); assert.equal(failing.status, 1, 'ONE failing registered file -> non-zero exit (a GitHub Actions step failure)'); assert.match(failing.stdout, new RegExp(`FAIL ${EXPECTED_FILES[7].replace(/\./g, '\\.')}`)); assert.match(failing.stdout, /"ok":false/)
})

test('REAL spawn on tiny fixture files: the spec-reporter output is parsed, a passing file is judged ok, a failing and a skipping file are judged bad', async () => {
  const { mkdtempSync, mkdirSync, writeFileSync } = await import('node:fs'); const os = await import('node:os'); const path = await import('node:path')
  const root = mkdtempSync(path.join(os.tmpdir(), 'dh34-ci-')); const d = path.join(root, 'scripts/developer-harness-v3/tests'); mkdirSync(d, { recursive: true })
  writeFileSync(path.join(d, 'a-ok.test.mjs'), "import {test} from 'node:test'; test('x', () => {}); test('y', () => {})")
  writeFileSync(path.join(d, 'b-fail.test.mjs'), "import {test} from 'node:test'; import assert from 'node:assert/strict'; test('x', () => assert.equal(1, 2))")
  writeFileSync(path.join(d, 'c-skip.test.mjs'), "import {test} from 'node:test'; test('x', { skip: true }, () => {}); test('y', () => {})")
  const w = process.stdout.write; process.stdout.write = () => true
  let r; try { r = runAll({ root, files: ['a-ok.test.mjs', 'b-fail.test.mjs', 'c-skip.test.mjs'] }) } finally { process.stdout.write = w }
  const by = Object.fromEntries(r.results.map((x) => [x.file, x]))
  assert.deepEqual([by['a-ok.test.mjs'].tests, by['a-ok.test.mjs'].pass, by['a-ok.test.mjs'].problems], [2, 2, []])
  assert.ok(by['b-fail.test.mjs'].problems.includes('RESULT.FAILURES')); assert.ok(by['c-skip.test.mjs'].problems.includes('RESULT.SKIPS_NOT_ALLOWED')); assert.equal(r.ok, false)
})
// D3.9 CI compatibility: the runtime identity / capability gate the V3 regression step runs first. It refuses an unsupported runtime BY NAME and never turns one into a pass. The check is functional and covers EVERY write class
// the ledger's fence uses (not one convenient statement). Three requirements stay distinct: general capability (no argument), exact protected-CI certification (--exact X.Y.Z, supplied by the pinned workflow), and (not provided) live runtime identity.
import { spawnSync } from 'node:child_process'
import { CLASSES, MIN_NODE, REQUIRED_CONSTANTS, atLeast, checkRuntime, parseArgs } from '../ci/assert-runtime.mjs'
import { DatabaseSync, constants as SQLC } from 'node:sqlite'

const GATE = new URL('../ci/assert-runtime.mjs', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')
const gateCli = (args, nodeArgs = []) => spawnSync(process.execPath, [...nodeArgs, GATE, ...args], { encoding: 'utf8', env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, NODE_NO_WARNINGS: '1' } })
/** A DatabaseSync whose authorizer enforces everything EXCEPT the given class(es), or hands the callback altered arguments. */
const wrapped = (transform) => class extends DatabaseSync { setAuthorizer(cb) { super.setAuthorizer(typeof cb === 'function' ? (code, a1, a2, d) => transform(cb, code, a1, a2, d) : cb) } }

test('assert-runtime: the version comparison is exact (24.10.0 is the floor; a malformed or non-triple version never passes)', () => {
  assert.deepEqual([['24.10.0', '24.10.0'], ['24.19.0', '24.10.0'], ['25.0.0', '24.10.0'], ['24.9.9', '24.10.0'], ['22.23.5', '24.10.0'], ['24.10', '24.10.0'], ['garbage', '24.10.0'], ['24.x.0', '24.10.0'], ['24.10.1.5', '24.10.0'], ['25', '24.10.0'], ['24.10.0', '24.10']].map(([h, n]) => atLeast(h, n)),
    [true, true, true, false, false, false, false, false, false, false, false])
})

test('assert-runtime: the argument grammar is exactly [] or [--exact X.Y.Z]; anything else is refused', () => {
  assert.deepEqual(parseArgs([]), { exact: null }); assert.deepEqual(parseArgs(['--exact', '24.24.0']), { exact: '24.24.0' })
  for (const bad of [['--exact'], ['--exact', '24'], ['--exact', '24.24.0', 'x'], ['24.24.0'], ['--exact=24.24.0'], ['--skip'], ['--exact', '24.24.0-rc.1']]) assert.equal(parseArgs(bad), null, bad.join(' '))
})

test('assert-runtime: the REAL runtime passes with every write class ENFORCED (all constants present, every class refused when denied and runnable once the authorizer is cleared, callback arguments as the ledger relies on)', () => {
  const real = checkRuntime(); assert.equal(real.ok, true, JSON.stringify(real)); assert.equal(real.sqlite_authorizer, 'enforcing'); assert.deepEqual(real.problems, [])
  assert.ok(real.classes_probed >= CLASSES.length && real.classes_probed <= CLASSES.length + 2, 'every class was probed (virtual-table classes only where the build has a module)'); assert.ok(['enforcing', 'constant_only'].includes(real.virtual_tables))
  assert.equal(CLASSES.length + 2, REQUIRED_CONSTANTS.filter((k) => !['SQLITE_OK', 'SQLITE_DENY'].includes(k)).length, 'every non-control constant has a probe class (virtual tables included)')
  for (const [k] of CLASSES) assert.ok(REQUIRED_CONSTANTS.includes(k), k)
})

test('assert-runtime: ONE unenforced write class, a wrong callback shape, a missing constant, no setAuthorizer, Node 22 and an authorizer that never refuses are each refused BY NAME', () => {
  const old = checkRuntime({ version: '22.23.5' }); assert.deepEqual(old.problems, ['RUNTIME.NODE_TOO_OLD:22.23.5<24.10.0']); assert.equal(old.sqlite_authorizer, 'unavailable')
  for (const [k] of CLASSES) { // an authorizer that enforces every class except k: only k is reported (so no class is covered by another's probe)
    const r = checkRuntime({ Db: wrapped((cb, code, a1, a2, d) => (code === SQLC[k] ? SQLC.SQLITE_OK : cb(code, a1, a2, d))) })
    assert.equal(r.ok, false, k); assert.ok(r.problems.includes(`RUNTIME.AUTHORIZER_NOT_ENFORCING:${k}`), `${k}: ${r.problems.join(',')}`)
  }
  assert.ok(checkRuntime({ Db: wrapped((cb, code, a1, a2) => cb(code, a1, a2, undefined)) }).problems.includes('RUNTIME.CALLBACK_SHAPE:database_name'))
  assert.ok(checkRuntime({ Db: wrapped((cb, code, a1) => cb(code, a1, null, 'main')) }).problems.includes('RUNTIME.CALLBACK_SHAPE:pragma_argument'))
  for (const k of ['SQLITE_ATTACH', 'SQLITE_PRAGMA', 'SQLITE_DENY', 'SQLITE_DROP_TEMP_TRIGGER', 'SQLITE_CREATE_VTABLE']) assert.deepEqual(checkRuntime({ constants: { ...SQLC, [k]: undefined } }).problems, [`RUNTIME.CONSTANT_UNAVAILABLE:${k}`])
  class NoAuthorizer { exec() {} close() {} }; assert.ok(checkRuntime({ Db: NoAuthorizer }).problems.includes('RUNTIME.SETAUTHORIZER_UNAVAILABLE'))
  class Inert { exec() {} setAuthorizer() {} close() {} }; Object.setPrototypeOf(Inert.prototype, Object.getPrototypeOf(DatabaseSync.prototype))
  assert.ok(checkRuntime({ Db: Inert }).problems.includes('RUNTIME.AUTHORIZER_NOT_ENFORCING:SQLITE_INSERT'), 'an authorizer that never refuses is not accepted')
})

test('assert-runtime: exact certification demands the exact resolved version; an invalid or sub-floor exact value is refused; the general mode is unaffected', () => {
  const here = process.versions.node
  assert.equal(checkRuntime({ exact: here }).ok, true); assert.equal(checkRuntime({ exact: here }).exact, here)
  assert.deepEqual(checkRuntime({ exact: '99.0.0' }).problems, [`RUNTIME.EXACT_VERSION_MISMATCH:${here}!=99.0.0`])
  assert.deepEqual(checkRuntime({ exact: '24.9.9', version: '24.9.9' }).problems.slice(0, 2), ['RUNTIME.NODE_TOO_OLD:24.9.9<24.10.0', 'RUNTIME.EXACT_INVALID:24.9.9'])
  assert.ok(checkRuntime({ exact: '24.x' }).problems.includes('RUNTIME.EXACT_INVALID:24.x')); assert.equal(checkRuntime({ exact: null }).ok, true)
  assert.equal(MIN_NODE, '24.10.0')
})

test('assert-runtime CLI: exit 0 with one JSON identity record (general and exact modes); a mismatching exact version, bad arguments and a runtime without node:sqlite each exit NON-ZERO with a named record', () => {
  const g = gateCli([]); assert.equal(g.status, 0, `${g.stdout}${g.stderr}`); const rec = JSON.parse(g.stdout.trim()); assert.equal(rec.ok, true); assert.equal(rec.node, process.versions.node); assert.equal(rec.min_node, '24.10.0'); assert.equal(rec.sqlite_authorizer, 'enforcing'); assert.equal(rec.exact, null)
  const e = gateCli(['--exact', process.versions.node]); assert.equal(e.status, 0, e.stdout); assert.equal(JSON.parse(e.stdout.trim()).exact, process.versions.node)
  const m = gateCli(['--exact', '99.0.0']); assert.equal(m.status, 1); assert.deepEqual(JSON.parse(m.stdout.trim()).problems, [`RUNTIME.EXACT_VERSION_MISMATCH:${process.versions.node}!=99.0.0`])
  const b = gateCli(['--skip']); assert.equal(b.status, 1); assert.deepEqual(JSON.parse(b.stdout.trim()).problems, ['RUNTIME.BAD_ARGUMENTS'])
  const n = gateCli([], ['--no-experimental-sqlite']); assert.equal(n.status, 1, `${n.stdout}${n.stderr}`); const nr = JSON.parse(n.stdout.trim()); assert.equal(nr.ok, false); assert.equal(nr.sqlite_authorizer, 'unavailable'); assert.ok(nr.problems.includes('RUNTIME.SQLITE_UNAVAILABLE') && nr.problems.includes('RUNTIME.SETAUTHORIZER_UNAVAILABLE'))
})

test('assert-runtime: a statement that cannot run even WITHOUT the authorizer is reported as a failed baseline (the refusal could not be attributed to the authorizer), never as enforcement', () => {
  class Broken extends DatabaseSync { exec(sql) { if (/INSERT INTO t VALUES \(9\)/.test(sql)) throw new Error('broken'); return super.exec(sql) } }
  const r = checkRuntime({ Db: Broken }); assert.equal(r.ok, false); assert.deepEqual(r.problems, ['RUNTIME.PROBE_BASELINE_FAILED:SQLITE_INSERT'])
})
