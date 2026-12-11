// D3.4 V3 CI runner: registry exactness, result judgement (no vacuous pass, no skips), environment hygiene. The runner itself is NOT run here recursively.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { EXPECTED_FILES, HISTORICAL_PASS_CONFIG, HISTORICAL_PASS_FILES, checkRegistry, discover, judge, minimalEnv, parseCounts, planAuthorityRuns, runAll } from '../ci/run-v3-suites.mjs'
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { AUTHORITY_CONFIGS, AUTHORITY_STATE_FILES, resolveAuthorityConfig } from '../orchestrator/sim/authority-state.mjs'
import { disposableCopy, reverseD39Chain } from '../orchestrator/sim/delivery-harness.mjs'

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

// D3.9-F1 (doc 76 §7): the runner binds the authority configuration from the DIGEST-RECOGNIZED state of the tree it runs in. The fixture tree therefore carries what the runner imports (the recognizer) and the seven real authority-state
// files in the stated state; the registry files stay trivial tests, each ASSERTING the configuration the runner bound for it (so a child that did not receive the explicit value fails).
const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..')
const STATE_PROBE = 'scripts/developer-harness-v3/orchestrator/sim/authority-state.mjs'
const body = (expect) => `import {test} from 'node:test'; import assert from 'node:assert/strict'; test('fixture', () => assert.ok(${JSON.stringify(expect)}.includes(process.env.DH3_AUTHORITY_CONFIG), 'bound authority config: ' + process.env.DH3_AUTHORITY_CONFIG))`
function runnerFixture(state, { prefix = 'dh39f-runner-', tamper = null } = {}) {
  const root = mkdtempSync(path.join(os.tmpdir(), prefix)); const w = (rel, data) => { mkdirSync(path.dirname(path.join(root, rel)), { recursive: true }); writeFileSync(path.join(root, rel), data) }
  w('scripts/developer-harness-v3/ci/run-v3-suites.mjs', readFileSync(fileURLToPath(new URL('../ci/run-v3-suites.mjs', import.meta.url)))); w(STATE_PROBE, readFileSync(path.join(REPO, STATE_PROBE)))
  let src = REPO; if (state === 'pre_integration') { src = disposableCopy([], AUTHORITY_STATE_FILES, 'dh39f-fx-pre-'); reverseD39Chain(src) }
  for (const f of AUTHORITY_STATE_FILES) w(f, readFileSync(path.join(src, f)))
  for (const f of EXPECTED_FILES) w(`scripts/developer-harness-v3/tests/${f}`, body(state === 'pre_integration' ? ['p8'] : HISTORICAL_PASS_FILES.includes(f) ? ['integrated', 'p8'] : ['integrated']))
  tamper?.(root, w)
  // a HOSTILE inherited value: the runner and its children must ignore it (it is not in the keep list)
  const cli = () => spawnSync(process.execPath, [path.join(root, 'scripts/developer-harness-v3/ci/run-v3-suites.mjs')], { cwd: root, encoding: 'utf8', env: { PATH: process.env.PATH, SYSTEMROOT: process.env.SYSTEMROOT, TEMP: os.tmpdir(), TMP: os.tmpdir(), DH3_AUTHORITY_CONFIG: 'p8' }, maxBuffer: 16 * 1024 * 1024, timeout: 600_000 })
  return { root, w, cli }
}
const lastJson = (r) => JSON.parse(r.stdout.trim().split('\n').at(-1))

test('D3.6 (G-V3-CI negative fixture): the REAL runner CLI exits 0 only when every registered file passes, and NON-ZERO when one registered file fails — so the CI step, and with it Release Workflow Contract and CI Gate, fail', () => {
  // A DISPOSABLE tree: the unmodified runner copied next to the full registry, every file a trivial passing test. Nothing in the repository is changed or run.
  const { root, cli } = runnerFixture('post_integration', { prefix: 'dh36-ci-neg-' })
  const control = cli(); assert.equal(control.status, 0, `control: every registered file passes -> exit 0\n${control.stdout.slice(-400)}`); assert.match(control.stdout, new RegExp(`"ok":true,"total_tests":${EXPECTED_FILES.length},"files":${EXPECTED_FILES.length}`))
  writeFileSync(path.join(root, 'scripts/developer-harness-v3/tests', EXPECTED_FILES[7]), "import {test} from 'node:test'; import assert from 'node:assert/strict'; test('fixture', () => assert.equal(1, 2))")
  const failing = cli(); assert.equal(failing.status, 1, 'ONE failing registered file -> non-zero exit (a GitHub Actions step failure)'); assert.match(failing.stdout, new RegExp(`FAIL ${EXPECTED_FILES[7].replace(/\./g, '\\.')}`)); assert.match(failing.stdout, /"ok":false/)
})

test('D3.9-F1 authority binding: on a POST-integration tree the runner runs every file on `integrated` (a hostile inherited DH3_AUTHORITY_CONFIG=p8 is ignored) and then a SEPARATELY LABELLED historical p8 pass; the selection is printed and recorded', () => {
  const { cli } = runnerFixture('post_integration'); const r = cli(); assert.equal(r.status, 0, r.stdout.slice(-600)); const j = lastJson(r)
  assert.equal(j.ok, true); assert.deepEqual([j.authority.state, j.authority.selected_config, j.authority.source], ['post_integration', 'integrated', 'digest'])
  assert.equal(j.total_tests, EXPECTED_FILES.length, 'the top-level totals are the PRIMARY (integrated) pass only'); assert.equal(j.files, EXPECTED_FILES.length); assert.equal(j.authority.passes.length, 2)
  assert.deepEqual([j.authority.passes[0].config, j.authority.passes[0].integrated, j.authority.passes[0].files], ['integrated', true, EXPECTED_FILES.length])
  assert.deepEqual([j.authority.passes[1].config, j.authority.passes[1].integrated, j.authority.passes[1].files], [HISTORICAL_PASS_CONFIG, false, HISTORICAL_PASS_FILES.length], 'the historical pass is labelled NOT integrated and covers exactly the pinned files')
  assert.match(r.stdout, /-- primary pass: INTEGRATED authority[^\n]*config=integrated \(digest\)/); assert.match(r.stdout, /-- supplementary pass: HISTORICAL reconstruction \(p8; labelled, NOT integrated-authority verification\)/); assert.match(r.stdout, /ok   d37-release\.test\.mjs [^\n]* config=integrated/)
})

test('D3.9-F1 authority binding: a PARTIALLY integrated or UNKNOWN authority is REFUSED — exit 1, a named problem, and NO test file is run', () => {
  const unknown = runnerFixture('post_integration', { tamper: (root, w) => w('scripts/developer-harness-v3/authority/evaluator.mjs', `${readFileSync(path.join(root, 'scripts/developer-harness-v3/authority/evaluator.mjs'), 'utf8')}\n// edited\n`) }).cli()
  assert.equal(unknown.status, 1); assert.deepEqual(lastJson(unknown).problems, ['AUTHORITY.AUTHORITY_STATE.UNKNOWN']); assert.ok(!/^ok {2}/m.test(unknown.stdout), 'no test file was run')
  const pre = disposableCopy([], AUTHORITY_STATE_FILES, 'dh39f-fx-partial-'); reverseD39Chain(pre); const lf = 'scripts/developer-harness-v3/lifecycle/lifecycle.mjs'
  const partial = runnerFixture('post_integration', { tamper: (root, w) => w(lf, readFileSync(path.join(pre, lf))) }).cli() // ONE file back at its pre-integration bytes
  assert.equal(partial.status, 1); assert.deepEqual(lastJson(partial).problems, ['AUTHORITY.AUTHORITY_STATE.PARTIALLY_INTEGRATED']); assert.ok(!/^ok {2}/m.test(partial.stdout), 'no test file was run')
})

test('D3.9-F1 authority binding: a PRE-integration tree keeps the single historical pass exactly as before (every file on p8); nothing integrated is claimed', () => {
  const { cli } = runnerFixture('pre_integration'); const r = cli(); assert.equal(r.status, 0, r.stdout.slice(-600)); const j = lastJson(r)
  assert.deepEqual([j.authority.state, j.authority.selected_config, j.authority.passes.length, j.authority.passes[0].integrated], ['pre_integration', 'p8', 1, false])
})

test('D3.9-F1 configuration resolution: absent -> the digest-recognized default (integrated on a post-integration tree, NEVER p8); explicit values are validated; unknown / empty / non-string values, `integrated` on a non-integrated tree and unrecognized authority are each refused by name', () => {
  const post = runnerFixture('post_integration').root; const pre = runnerFixture('pre_integration').root
  assert.deepEqual(resolveAuthorityConfig({ root: post }), { ok: true, state: 'post_integration', config: 'integrated', source: 'digest' }, 'no silent fallback to the historical reconstruction')
  assert.deepEqual(resolveAuthorityConfig({ root: pre }), { ok: true, state: 'pre_integration', config: 'p8', source: 'digest' })
  for (const c of AUTHORITY_CONFIGS) assert.deepEqual(resolveAuthorityConfig({ root: post, requested: c }), { ok: true, state: 'post_integration', config: c, source: 'explicit' }, `${c} on a post-integration tree`)
  assert.deepEqual(resolveAuthorityConfig({ root: pre, requested: 'integrated' }), { ok: false, code: 'AUTHORITY_CONFIG.INTEGRATED_REQUIRES_POST_INTEGRATION_CHECKOUT' }, 'state mismatch: integrated verification is never claimed on a checkout that is not integrated')
  for (const bad of ['', 'P8', 'integrated ', 'pre_integration', 'p8_pre_p9', 'authoritative_test', 5, null, {}]) assert.match(resolveAuthorityConfig({ root: post, requested: bad }).code, /^AUTHORITY_CONFIG\.UNKNOWN:/, `${JSON.stringify(bad)} is refused`)
  const t = runnerFixture('post_integration', { tamper: (root, w) => w('docs/developer-harness-v3/task-lifecycle.json', '{}') }).root; assert.equal(resolveAuthorityConfig({ root: t, requested: 'p8' }).code, 'AUTHORITY_STATE.UNKNOWN', 'even an explicit historical request is refused on an unrecognized authority')
  assert.equal(planAuthorityRuns({ root: t }).ok, false)
  assert.deepEqual(planAuthorityRuns({ root: post }).passes.map((p) => [p.config, p.integrated]), [['integrated', true], ['p8', false]]); assert.deepEqual(planAuthorityRuns({ root: pre }).passes.map((p) => [p.config, p.integrated]), [['p8', false]])
})

test('D3.9-F1 environment hygiene: the child gets ONLY a validated DH3_AUTHORITY_CONFIG on top of the unchanged minimal environment; an inherited value is never forwarded; secrets are still dropped', () => {
  process.env.DH3_AUTHORITY_CONFIG = 'p8'; process.env.DH34_CANARY_TOKEN = 'must-not-leak'; process.env.GITHUB_TOKEN = 'ghs-test'
  try {
    const base = minimalEnv(); assert.equal(base.DH3_AUTHORITY_CONFIG, undefined, 'an inherited configuration is NOT forwarded'); assert.ok(!Object.keys(base).some((k) => /TOKEN|KEY|PROXY|SECRET/i.test(k)))
    const e = minimalEnv('integrated'); assert.equal(e.DH3_AUTHORITY_CONFIG, 'integrated'); assert.deepEqual(Object.keys(e).filter((k) => !Object.hasOwn(base, k)), ['DH3_AUTHORITY_CONFIG'], 'exactly one added variable'); assert.ok(!Object.keys(e).some((k) => /TOKEN|KEY|PROXY|SECRET/i.test(k)))
    for (const bad of ['', 'evil', 'p8_pre_p9', 'pre_integration', null, 7]) assert.throws(() => minimalEnv(bad), /AUTHORITY_CONFIG\.UNKNOWN/, `${JSON.stringify(bad)}`)
  } finally { delete process.env.DH3_AUTHORITY_CONFIG; delete process.env.DH34_CANARY_TOKEN; delete process.env.GITHUB_TOKEN }
})

test('D3.9-F1 suite default: tests/d37-helpers.mjs resolves its authority configuration from the digest-recognized state — no variable means `integrated` on this (post-integration) checkout, never P8; an unknown or empty value stops the suite at load', () => {
  const probe = (extra) => spawnSync(process.execPath, ['--input-type=module', '-e', `import(${JSON.stringify(new URL('./d37-helpers.mjs', import.meta.url).href)}).then((m) => console.log(m.AUTHORITY_CONFIG + ' ' + m.AUTHORITY_CONFIG_SOURCE))`], { encoding: 'utf8', env: { PATH: process.env.PATH, SYSTEMROOT: process.env.SYSTEMROOT, TEMP: os.tmpdir(), TMP: os.tmpdir(), ...extra }, timeout: 120_000 })
  assert.equal(probe({}).stdout.trim(), 'integrated digest'); assert.equal(probe({ DH3_AUTHORITY_CONFIG: 'p8' }).stdout.trim(), 'p8 explicit'); assert.equal(probe({ DH3_AUTHORITY_CONFIG: 'integrated' }).stdout.trim(), 'integrated explicit')
  for (const bad of ['', 'bogus', 'P8']) { const r = probe({ DH3_AUTHORITY_CONFIG: bad }); assert.notEqual(r.status, 0, JSON.stringify(bad)); assert.match(r.stderr, /AUTHORITY_CONFIG\.UNKNOWN/, JSON.stringify(bad)) }
})

test('D3.9-F1 historical pass registry: the pinned pass is a unique subset of the registry and contains EXACTLY the suites whose tests are configuration-conditional (a new conditional suite cannot be forgotten)', () => {
  assert.equal(new Set(HISTORICAL_PASS_FILES).size, HISTORICAL_PASS_FILES.length); for (const f of HISTORICAL_PASS_FILES) assert.ok(EXPECTED_FILES.includes(f), `${f} is registered`)
  const dir = fileURLToPath(new URL('.', import.meta.url)); const conditional = discover().filter((f) => /AUTHORITY_CONFIG\s*(===|!==|==|!=)/.test(readFileSync(path.join(dir, f), 'utf8')))
  assert.deepEqual([...HISTORICAL_PASS_FILES].sort(), conditional.sort(), 'the historical pass is exactly the set of files that compare AUTHORITY_CONFIG')
  for (const f of ['d37-release', 'd37-rem-f3-decision-atomicity', 'd39-p8v2-admission-binding']) assert.ok(HISTORICAL_PASS_FILES.includes(`${f}.test.mjs`), `${f} (configuration-conditional tests) is in the historical pass`)
  assert.equal(HISTORICAL_PASS_CONFIG, 'p8')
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
