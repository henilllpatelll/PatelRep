// D3.8 CI-2 — the P11 nested `node --test` runner must be explicit, deterministic across Node majors, and strict. SIMULATED (throwaway fixture test files in a temp directory).
//
// ORIGINAL FAILURE (protected Linux CI, Node 22): d38-rem-p11 reported `{"tests":null,"pass":null,...}` for d38-owner-decision. The nested child was spawned as `node --test <file>` with a PIPED stdout and no
// reporter: Node 22 then emits TAP (`# tests 5`), Node 24 the spec reporter (`ℹ tests 5`). The test parsed only the spec format, so every count was NaN. It also resolved on the child's 'exit' (output may
// still be in flight) and had no spawn-error / timeout handling. The runner now reuses the protected runner's strict parseCounts + judge (ci/run-v3-suites.mjs), states the spec reporter, and evaluates on 'close'.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import path from 'node:path'
import { tmp } from './d38-helpers.mjs'
import { judgeNested, runNested, NESTED_ARGS } from './d38-nested.mjs'
import { judge, parseCounts } from '../ci/run-v3-suites.mjs'

const SPEC = (o = {}) => { const c = { tests: 5, pass: 5, fail: 0, cancelled: 0, skipped: 0, ...o }; return `✔ a test\nℹ tests ${c.tests}\nℹ suites 0\nℹ pass ${c.pass}\nℹ fail ${c.fail}\nℹ cancelled ${c.cancelled}\nℹ skipped ${c.skipped}\nℹ todo 0\nℹ duration_ms 12\n` }
const TAP = '1..5\n# tests 5\n# suites 0\n# pass 5\n# fail 0\n# cancelled 0\n# skipped 0\n# todo 0\n# duration_ms 12\n'
const D = tmp('dh38-nested-'); let n = 0
const fixture = (body) => { const f = path.join(D, `fx${n++}.test.mjs`); writeFileSync(f, `import { test } from 'node:test'\nimport assert from 'node:assert/strict'\n${body}\n`); return f }
const run = (body, o = {}) => runNested('unused', {}, { target: fixture(body), timeoutMs: 60_000, ...o })

test('the nested runner states its reporter explicitly (spec, serial) and reuses the protected runner\'s strict implementation — it does not carry a second, permissive parser', () => {
  assert.deepEqual([...NESTED_ARGS], ['--test', '--test-reporter=spec', '--test-concurrency=1'])
  assert.deepEqual(judgeNested({ out: SPEC(), status: 0 }), []); assert.deepEqual(judgeNested({ out: SPEC(), status: 0 }), judge(parseCounts(SPEC()), 0), 'identical verdict to the protected runner')
})

test('judgeNested FAILS when: the child exits non-zero, the result cannot be parsed (TAP, empty, garbage), no tests ran, a test failed, was cancelled or skipped, or pass differs from tests; spawn errors and timeouts fail too', () => {
  const bad = (a, re) => { const p = judgeNested(a); assert.ok(p.length > 0 && p.some((x) => re.test(x)), `${JSON.stringify(a).slice(0, 80)} -> ${p}`) }
  bad({ out: SPEC(), status: 1 }, /NONZERO_EXIT:1/); bad({ out: SPEC(), status: null }, /NONZERO_EXIT:-1/) // a signal-killed child has no numeric status
  bad({ out: TAP, status: 0 }, /UNPARSEABLE/); bad({ out: '', status: 0 }, /UNPARSEABLE/); bad({ out: 'ℹ tests banana', status: 0 }, /UNPARSEABLE/)
  bad({ out: SPEC({ tests: 0, pass: 0 }), status: 0 }, /ZERO_TESTS/); bad({ out: SPEC({ tests: 2, pass: 2 }), status: 0, minTests: 3 }, /TOO_FEW_TESTS:2<3/); bad({ out: SPEC(), status: 0, mustInclude: ['a specific title'] }, /EXPECTED_TEST_MISSING/); bad({ out: SPEC({ fail: 1, pass: 4 }), status: 0 }, /FAILURES/); bad({ out: SPEC({ cancelled: 2, pass: 3 }), status: 0 }, /FAILURES/)
  bad({ out: SPEC({ skipped: 1, pass: 4 }), status: 0 }, /SKIPS_NOT_ALLOWED/); bad({ out: SPEC({ pass: 4 }), status: 0 }, /PASS_COUNT_MISMATCH/)
  bad({ out: SPEC().replace(/ℹ cancelled 0\n/, ''), status: 0 }, /UNPARSEABLE/) // a summary that does not state `cancelled` is never trusted
  bad({ out: SPEC(), status: 0, error: new Error('spawn ENOENT') }, /SPAWN_ERROR/); bad({ out: SPEC(), status: 0, timedOut: true }, /TIMEOUT/)
})

test('a real nested child: a passing file is judged clean with exact totals, under whatever Node major runs this suite (the reporter is no longer the runtime default)', async () => {
  const r = await run("test('one', () => {}); test('two', () => { assert.equal(1, 1) })"); assert.deepEqual(r.problems, [], r.out.slice(-500)); assert.deepEqual(r.counts, { tests: 2, pass: 2, fail: 0, skipped: 0, cancelled: 0 }); assert.equal(r.status, 0)
})

test('a real nested child: a FAILING test, a CANCELLED test (never settles), a SKIPPED test, and an EMPTY file are each a failure — never a pass', async () => {
  const fail = await run("test('boom', () => { assert.equal(1, 2) })"); assert.ok(fail.problems.some((p) => /FAILURES/.test(p)) && fail.problems.some((p) => /NONZERO_EXIT/.test(p)), fail.problems.join())
  const cancelled = await run("test('hang', () => new Promise(() => {}))", { timeoutMs: 5_000 }); assert.ok(cancelled.problems.length > 0, `a never-settling test is cancelled (Node 22) or runs into the nested timeout (Node 24): either way a failure: ${cancelled.problems} ${JSON.stringify(cancelled.counts)}`)
  const skipped = await run("test('a', () => {}); test.skip('b', () => {})"); assert.ok(skipped.problems.some((p) => /SKIPS_NOT_ALLOWED/.test(p)), skipped.problems.join())
  // an EMPTY file registers no test but Node (22 and 24) still reports `tests 1 / pass 1`: count > 0 alone cannot see it, so the caller's floor does
  const empty = await run('', { minTests: 2 }); assert.ok(empty.counts.tests <= 1, JSON.stringify(empty.counts)); assert.ok(empty.problems.some((p) => /TOO_FEW_TESTS|ZERO_TESTS/.test(p)), `an empty file ran no tests: ${empty.problems}`)
})

test('a real nested child: a spawn error and a timeout fail safely (no hang, no pass) and the timed-out child is killed', async () => {
  const f = fixture("test('ok', () => {})"); const missing = await runNested('unused', {}, { target: f, execPath: path.join(D, 'no-such-node.exe'), timeoutMs: 30_000 }); assert.ok(missing.problems.includes('NESTED.SPAWN_ERROR'), missing.problems.join())
  const t0 = Date.now(); const slow = await run("test('slow', async () => { await new Promise((r) => setTimeout(r, 60_000)) })", { timeoutMs: 400 }); assert.ok(slow.problems.includes('NESTED.TIMEOUT'), slow.problems.join()); assert.ok(Date.now() - t0 < 30_000, 'the timeout killed the child promptly')
})

test('output is judged only after it has been fully received (evaluated on the child\'s close): a child that writes a large volume and exits immediately is still counted exactly', async () => {
  const r = await run("test('chatty', () => { process.stdout.write('x'.repeat(3_000_000)); console.error('y'.repeat(200_000)) }); test('after', () => {})"); assert.deepEqual(r.problems, [], r.out.slice(-300)); assert.deepEqual(r.counts, { tests: 2, pass: 2, fail: 0, skipped: 0, cancelled: 0 })
})

test('deterministic ordering: a child whose \'exit\' arrives BEFORE its final output is still judged on the complete output (evaluated on \'close\'); an \'error\' event or a missing close never yields a pass', async () => {
  const fake = (script) => () => { const c = new EventEmitter(); c.stdout = new PassThrough(); c.stderr = new PassThrough(); c.kill = () => {}; setImmediate(() => script(c)); return c }
  const exitFirst = fake((c) => { c.emit('exit', 0, null); setImmediate(() => { c.stdout.write(SPEC()); c.stdout.end(); setImmediate(() => c.emit('close', 0, null)) }) })
  const a = await runNested('unused', {}, { spawnImpl: exitFirst, timeoutMs: 30_000 }); assert.deepEqual(a.problems, [], 'the summary that arrives after \'exit\' is still counted'); assert.deepEqual(a.counts, { tests: 5, pass: 5, fail: 0, skipped: 0, cancelled: 0 })
  const errored = fake((c) => { c.emit('error', new Error('spawn EACCES')) }); const b = await runNested('unused', {}, { spawnImpl: errored, timeoutMs: 30_000 }); assert.ok(b.problems.includes('NESTED.SPAWN_ERROR') && b.problems.some((p) => /UNPARSEABLE/.test(p)), b.problems.join())
  const thrown = await runNested('unused', {}, { spawnImpl: () => { throw new Error('boom') }, timeoutMs: 30_000 }); assert.ok(thrown.problems.includes('NESTED.SPAWN_ERROR'), thrown.problems.join())
})
