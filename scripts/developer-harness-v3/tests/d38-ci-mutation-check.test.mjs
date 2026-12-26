// D3.8 CI-4 — the mutation checker must never report success for work it did not do. SIMULATED (the checker copies the tree to a temp directory; the repository is never modified).
//
// ORIGINAL FAILURE (latest reviewer): `res.every(r => r.outcome === 'DETECTED')` is TRUE for an empty array, so a selection that matched no mutation (a typo, an id that does not exist, an empty list) exited 0 — "mutation
// verification passed" with nothing verified. An explicit empty argument (`""`) was also falsy and silently fell through to a FULL run. The label's first three characters were used as the id (M100 would collide with M10).
// Now: the selection is validated BEFORE anything runs (exit 2 and nothing copied or run), success requires results.length > 0 AND exactly the selected mutations, every one DETECTED. The unchanged requirement stays:
// a mutation is DETECTED only when its unmutated baseline suite is green and the mutated copy fails.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { EXTERNAL_CLOSURE, MUTATIONS, idOf, parseSelection, allDetected, run } from '../ops/sim/mutation-check.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url)); const CLI = path.join(HERE, '../ops/sim/mutation-check.mjs')
const cli = (...args) => spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8', timeout: 420_000, env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, TEMP: process.env.TEMP, TMP: process.env.TMP, NODE_NO_WARNINGS: '1' } })

test('the registry has unique, well-formed ids; ids come from the label\'s leading M<digits> (never a fixed-width slice)', () => {
  const ids = MUTATIONS.map(([l]) => idOf(l)); assert.ok(ids.every((x) => /^M\d{2,4}$/.test(x)), 'every label starts with its id'); assert.equal(new Set(ids).size, ids.length, 'ids are unique'); assert.ok(MUTATIONS.length >= 68)
  assert.equal(idOf('M100 a long label'), 'M100'); assert.notEqual(idOf('M100 x'), idOf('M10 y')); assert.equal(idOf('no id here'), null)
})

test('parseSelection accepts null (everything) and well-formed, known, unique ids only', () => {
  assert.deepEqual(parseSelection(null), { ok: true, only: null, problems: [] }); assert.deepEqual(parseSelection('M20'), { ok: true, only: ['M20'], problems: [] }); assert.deepEqual(parseSelection('M20, M21'), { ok: true, only: ['M20', 'M21'], problems: [] })
  assert.deepEqual(parseSelection(['M20']).only, ['M20'])
})

test('parseSelection REFUSES an empty selection, a blank entry, malformed ids, unknown ids and duplicates — and a valid id beside an invalid one does not make the selection acceptable', () => {
  const bad = (sel, re) => { const r = parseSelection(sel); assert.equal(r.ok, false, JSON.stringify(sel)); assert.ok(r.problems.some((p) => re.test(p)), `${JSON.stringify(sel)} -> ${r.problems}`) }
  bad('', /SELECTION_EMPTY/); bad(' ', /SELECTION_EMPTY/); bad(',', /SELECTION_EMPTY/); bad([], /SELECTION_EMPTY/); bad('M20,', /BLANK_ENTRY/); bad('M20,,M21', /BLANK_ENTRY/)
  bad('banana', /INVALID_ID:banana/); bad('m20', /INVALID_ID/); bad('M2', /INVALID_ID/); bad('M20x', /INVALID_ID/); bad('20', /INVALID_ID/); bad('M9998', /UNKNOWN_ID:M9998/); bad('M9999', /UNKNOWN_ID:M9999/); bad('M20,M20', /DUPLICATE_ID:M20/)
  bad('M20,M9998', /UNKNOWN_ID:M9998/); bad('M20,banana', /INVALID_ID/)
})

test('allDetected is false for an empty result set, a count that differs from the selection, and any SURVIVED / NOT_APPLIED / AMBIGUOUS_MATCH outcome — true only when every selected mutation was DETECTED', () => {
  const d = (n) => Array.from({ length: n }, () => ({ outcome: 'DETECTED' }))
  assert.equal(allDetected([], 0), false); assert.equal(allDetected([], 3), false); assert.equal(allDetected(d(2), 3), false); assert.equal(allDetected(d(3), 2), false); assert.equal(allDetected(null, 1), false); assert.equal(allDetected(undefined, 1), false)
  for (const o of ['SURVIVED', 'NOT_APPLIED', 'AMBIGUOUS_MATCH']) assert.equal(allDetected([...d(2), { outcome: o }], 3), false, o)
  assert.equal(allDetected(d(1), 1), true); assert.equal(allDetected(d(4), 4), true)
})

test('run() throws on an invalid selection before copying or running anything', () => {
  for (const sel of [[], [''], ['M9998'], ['M20', 'M20'], ['banana']]) assert.throws(() => run(sel), /MUTATION\.SELECTION_INVALID/, JSON.stringify(sel))
})

test('CLI: an empty, unknown, malformed or duplicate selection exits 2 with NOTHING run (no results on stdout) — the empty string no longer falls through to a full run', () => {
  for (const sel of ['', 'M9998', 'banana', 'M20,M20', 'M20,M9998', ',']) {
    const t0 = Date.now(); const r = cli('', sel); assert.equal(r.status, 2, `selection ${JSON.stringify(sel)} -> exit ${r.status}\n${r.stdout.slice(0, 200)}${r.stderr.slice(0, 300)}`); assert.equal(r.stdout, '', 'no result artifact was produced'); assert.match(r.stderr, /"ok":false/); assert.ok(Date.now() - t0 < 60_000, 'refused up front, not after a run')
  }
})

test('CLI: a valid single-mutation selection really runs it and exits 0 only because that mutation was DETECTED (baseline green, mutated copy red); the artifact says it is incremental', () => {
  const r = cli('', 'M20'); assert.equal(r.status, 0, `${r.stdout.slice(-600)}${r.stderr.slice(-400)}`)
  const art = JSON.parse(r.stdout.slice(r.stdout.indexOf('{'))); const out = art.result; assert.equal(art.provenance.kind, 'incremental_mutation_run'); assert.deepEqual(art.provenance.mutations_run.map((l) => l.slice(0, 3)), ['M20']); assert.equal(out.total, 1); assert.equal(out.detected, 1); assert.equal(out.results[0].outcome, 'DETECTED'); assert.equal(out.results[0].baseline_exit_status, 0); assert.notEqual(out.results[0].exit_status, 0); assert.match(out.scope, /INCREMENTAL/)
  assert.ok(out.results[0].failing_tests >= 1 && out.results[0].failing_test_names.length >= 1, 'the failing evidence is recorded (explicit spec reporter: identical on every Node major)')
})

// E-10 (reconciliation 2026-12-13): the checker copies only scripts/developer-harness-v3 + docs/developer-harness-v3 (plus EXTERNAL_CLOSURE). A suite whose import graph reaches a file outside
// them fails to LOAD in the copy, so every mutation naming it is BASELINE_RED — silently never verified (42 of 49 suites after PR-alpha's sim-production.mjs import of the P10 verifier).
test('E-10: every mutation suite LOADS in the checker\'s copy: its static import graph leaves the two copied trees only through EXTERNAL_CLOSURE, and every EXTERNAL_CLOSURE entry exists and is reached', () => {
  const ROOT = path.resolve(HERE, '../../..'); const rel = (p) => path.relative(ROOT, p).split(path.sep).join('/')
  const copied = (r) => r.startsWith('scripts/developer-harness-v3/') || r.startsWith('docs/developer-harness-v3/') || EXTERNAL_CLOSURE.includes(r)
  const SPEC = /(?:^|[\s;])(?:import|export)\s[^'"`]*?from\s*['"]([^'"]+)['"]|(?:^|[\s;(=])import\s*\(\s*['"]([^'"]+)['"]\s*\)|^\s*import\s*['"]([^'"]+)['"]/gm
  const queue = [...new Set(MUTATIONS.map((m) => m[4]))].map((s) => path.join(HERE, `${s}.test.mjs`)); const seen = new Set(); const outside = []; const reached = new Set()
  while (queue.length) {
    const f = queue.pop(); if (seen.has(f)) continue; seen.add(f); assert.ok(existsSync(f), `imported file exists: ${rel(f)}`)
    for (const m of readFileSync(f, 'utf8').matchAll(SPEC)) {
      const spec = m[1] ?? m[2] ?? m[3]; if (!spec?.startsWith('.')) continue
      const to = path.resolve(path.dirname(f), spec); const r = rel(to)
      if (!copied(r)) { outside.push(`${rel(f)} -> ${r}`); continue }
      if (EXTERNAL_CLOSURE.includes(r)) reached.add(r)
      queue.push(to)
    }
  }
  assert.deepEqual(outside, [], 'a mutation suite imports a file the checker does not copy: its mutations would be BASELINE_RED (never verified)')
  for (const f of EXTERNAL_CLOSURE) assert.ok(existsSync(path.join(ROOT, f)), `EXTERNAL_CLOSURE entry exists: ${f}`)
  assert.deepEqual([...reached].sort(), [...EXTERNAL_CLOSURE].sort(), 'every EXTERNAL_CLOSURE entry is reached by a mutation suite (no stale entry)')
})
