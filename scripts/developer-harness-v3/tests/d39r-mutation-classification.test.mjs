// D3.9-R A8 (review SEC-10, EVD-3, EVD-4) — mutation outcomes are classified by the INTENDED invariant, not by a nonzero exit; the historical registry and its provenance are preserved; amendments are recorded, never
// silent. SIMULATED: pure functions over synthetic run results and the repository's own registry files; nothing external runs.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { AMENDED_IDS, HISTORICAL_MUTATIONS, MUTATIONS, OUTCOMES, SIGNATURE_AMENDMENTS, allDetected, applyAmendments, classifyMutation, expectedFor, idOf } from '../ops/sim/mutation-check.mjs'
import { AMENDMENTS } from '../ops/sim/mutation-amendments.mjs'
import { EXPECTED_FAILURES, SIGNATURE_SOURCE } from '../ops/sim/mutation-signatures.mjs'
import { D39R_MUTATIONS, D39R_SIGNATURES } from '../ops/sim/mutations-d39r.mjs'
import { INTEGRITY_SCOPE, sealArtifact } from '../ops/sim/provenance.mjs'

const V3 = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const ok = { status: 0 }; const red = { status: 1 }
const C = (o) => classifyMutation({ baseline: ok, mutated: red, expected: ['the intended test'], failing: ['the intended test: fails as designed'], stdout: '', ...o })

test('A8 SEC-10 reproduction (fixed): a nonzero exit is NOT a detection — failures of OTHER tests are UNRELATED_FAILURE, a suite that did not load is INVALID_MUTATION, an unsigned mutation is never counted, and none of them passes allDetected', () => {
  assert.equal(C({}), 'DETECTED', 'the intended test failed')
  assert.equal(C({ failing: ['some other test'] }), 'UNRELATED_FAILURE', 'red for an unrelated reason (it used to be DETECTED)')
  assert.equal(C({ failing: ['scripts\\developer-harness-v3\\tests\\x.test.mjs'] }), 'INVALID_MUTATION', 'only a file-level failure: the suite did not load')
  assert.equal(C({ failing: [], stdout: '' }), 'INVALID_MUTATION', 'red with no failing test at all')
  assert.equal(C({ stdout: "SyntaxError: Unexpected token\n    at compileSourceTextModule (node:internal/modules/esm/utils:318:16)" }), 'INVALID_MUTATION', 'the mutated module does not compile')
  assert.equal(C({ stdout: 'Error [ERR_MODULE_NOT_FOUND]: Cannot find module' }), 'INVALID_MUTATION'); assert.equal(C({ expected: null }), 'UNSIGNED_FAILURE'); assert.equal(C({ expected: [] }), 'UNSIGNED_FAILURE')
  assert.equal(C({ mutated: ok }), 'SURVIVED'); assert.equal(C({ baseline: red }), 'BASELINE_RED', 'the control must pass first'); assert.equal(C({ baseline: { status: null } }), 'BASELINE_INTERRUPTED')
  assert.equal(C({ mutated: { status: null, signal: 'SIGTERM', error: Object.assign(new Error('x'), { code: 'ETIMEDOUT' }) } }), 'INTERRUPTED'); assert.equal(C({ mutated: { status: null, error: Object.assign(new Error('x'), { code: 'ENOENT' }) } }), 'INFRASTRUCTURE_FAILURE')
  for (const o of OUTCOMES.filter((x) => x !== 'DETECTED')) assert.equal(allDetected([{ outcome: 'DETECTED' }, { outcome: o }], 2), false, o)
  assert.equal(new Set(OUTCOMES).size, 14); for (const o of ['NOT_APPLIED', 'AMBIGUOUS_MATCH', 'NOT_EXECUTED', 'UNRELATED_FAILURE', 'INVALID_MUTATION', 'AMBIGUOUS_SIGNATURE', 'INCIDENTAL_FAILURE']) assert.ok(OUTCOMES.includes(o)) // D3.9-R2 (N-10, intentional): two outcomes added
})

test('A8: the historical registry M01-M201 is preserved; every amendment quotes its historical tuple EXACTLY, keeps label and suite, states a reason, and a mismatching amendment is refused (no silent redefinition)', async () => {
  assert.equal(HISTORICAL_MUTATIONS.length, 201); assert.deepEqual(HISTORICAL_MUTATIONS.map(([l]) => idOf(l)), Array.from({ length: 201 }, (_, i) => `M${String(i + 1).padStart(2, '0')}`))
  // D3.9-R checkpoint 3: M130 / M131 amended (A4 rewrote the reader's seal answers). D3.9-R2 (intentional): a second recorded layer (mutation-amendments-d39r2.mjs) for the anchors D3.9-R2 rewrote; M153 there since update B
  assert.deepEqual([...AMENDED_IDS].sort(), ['M121', 'M130', 'M131', 'M135', 'M136', 'M141', 'M142', 'M143', 'M144', 'M145', 'M146', 'M150', 'M153', 'M160', 'M166', 'M200', 'M206', 'M207', 'M230', 'M234', 'M241', 'M252', 'M253', 'M254', 'M255', 'M256', 'M257', 'M258', 'M261', 'M263', 'M45', 'M51'])
  { const { D39R2_AMENDMENTS } = await import('../ops/sim/mutation-amendments-d39r2.mjs'); const layer1 = [...applyAmendments(HISTORICAL_MUTATIONS, AMENDMENTS), ...D39R_MUTATIONS]
    for (const a of D39R2_AMENDMENTS) { const e = layer1.find(([l]) => idOf(l) === a.id); assert.deepEqual(a.original, e, `${a.id}: quotes the EFFECTIVE tuple`); assert.equal(a.amended[0], e[0]); assert.equal(a.amended[4], e[4]); assert.ok(a.reason.length >= 20); assert.notEqual(a.amended[2], e[2]) } }
  for (const a of AMENDMENTS) { const h = HISTORICAL_MUTATIONS.find(([l]) => idOf(l) === a.id); assert.deepEqual(a.original, h, a.id); assert.equal(a.amended[0], h[0]); assert.equal(a.amended[4], h[4]); assert.ok(a.reason.length >= 20); assert.notEqual(a.amended[2], h[2], `${a.id}: an amendment changes the anchor`) }
  assert.throws(() => applyAmendments(HISTORICAL_MUTATIONS, [{ ...AMENDMENTS[0], original: [...AMENDMENTS[0].original.slice(0, 4), 'other-suite'] }]), /AMENDMENT_ORIGINAL_MISMATCH/)
  assert.throws(() => applyAmendments(HISTORICAL_MUTATIONS, [{ ...AMENDMENTS[0], amended: [...AMENDMENTS[0].amended.slice(0, 4), 'other-suite'] }]), /AMENDMENT_INVALID/, 'an amendment cannot move a mutation to another suite')
  assert.throws(() => applyAmendments(HISTORICAL_MUTATIONS, [{ ...AMENDMENTS[0], id: 'M999' }]), /AMENDMENT_UNKNOWN_ID/)
  for (const [id, s] of Object.entries(SIGNATURE_AMENDMENTS)) { assert.ok(EXPECTED_FAILURES[id], id); assert.ok(s.reason.length >= 20) }
})

test('A8: every mutation has a declared signature, and every signature names a test that EXISTS in its suite (a stale signature would turn every run into UNRELATED_FAILURE); the signature source is the recorded 4ea066a7 run', () => {
  assert.equal(SIGNATURE_SOURCE.candidate, '4ea066a78dcf4f437cc5fdfbb4594a41f260d8b0'); assert.match(SIGNATURE_SOURCE.sha256, /^[0-9a-f]{64}$/)
  const titles = new Map()
  // titles: static ('...') and templated (`...${x}...`, e.g. generated in a loop) — a templated title matches when its static prefix (before the first ${) prefixes the signature
  const of = (suite) => { if (!titles.has(suite)) titles.set(suite, [...readFileSync(path.join(V3, 'tests', `${suite}.test.mjs`), 'utf8').matchAll(/^\s*test\((['`])([\s\S]*?)\1, /gm)].map((m) => ({ t: m[2].replace(/\\'/g, "'"), tpl: m[1] === '`' && m[2].includes('${') }))); return titles.get(suite) }
  const hit = (e, { t, tpl }) => (tpl ? e.startsWith(t.slice(0, t.indexOf('${'))) && t.indexOf('${') >= 20 : t.startsWith(e) || e.startsWith(t.slice(0, 140)))
  for (const [label, , , , suite] of MUTATIONS) {
    const id = idOf(label); const exp = expectedFor(id); assert.ok(Array.isArray(exp) && exp.length > 0, `${id}: declared`)
    const ts = of(suite); assert.ok(exp.some((e) => ts.some((x) => hit(e, x))), `${id}: a signature matches a test title of ${suite}`)
  }
})

test('A8: the D3.9-R set is contiguous after M201, every entry names an existing suite, applies exactly once to the CURRENT tree and changes it; its signatures are complete', () => {
  // D3.9-R2 (intentional): the D3.9-R set is MUTATIONS[201 .. 201+|D39R|) — the D3.9-R2 set follows it (separate test below)
  assert.deepEqual(D39R_MUTATIONS.map(([l]) => idOf(l)), Array.from({ length: D39R_MUTATIONS.length }, (_, i) => `M${202 + i}`)); assert.deepEqual(MUTATIONS.slice(201, 201 + D39R_MUTATIONS.length).map(([l]) => l), D39R_MUTATIONS.map(([l]) => l))
  for (const [label, rel, find, repl, suite] of MUTATIONS.slice(201, 201 + D39R_MUTATIONS.length)) { // D3.9-R2 (intentional): the EFFECTIVE definitions (recorded amendments applied) must apply to the current tree
    assert.ok(existsSync(path.join(V3, 'tests', `${suite}.test.mjs`)), label); const src = readFileSync(path.join(V3, rel), 'utf8'); assert.equal(src.split(find).length - 1, 1, `${label}: once in ${rel}`); assert.notEqual(find, repl)
    assert.ok(D39R_SIGNATURES[idOf(label)]?.length > 0, label)
  }
})

test('D3.9-R2: the new set is contiguous after the D3.9-R set, appended after the amendment layers, applies exactly once to the CURRENT tree, changes it, and every entry has a signature declared before any run', async () => {
  const { D39R2_MUTATIONS, D39R2_SIGNATURES } = await import('../ops/sim/mutations-d39r2.mjs'); const start = 202 + D39R_MUTATIONS.length
  assert.deepEqual(D39R2_MUTATIONS.map(([l]) => idOf(l)), Array.from({ length: D39R2_MUTATIONS.length }, (_, i) => `M${start + i}`)); assert.deepEqual(MUTATIONS.slice(201 + D39R_MUTATIONS.length, 201 + D39R_MUTATIONS.length + D39R2_MUTATIONS.length).map(([l]) => l), D39R2_MUTATIONS.map(([l]) => l)) // Gamma: the D3.9-R2 set is followed by the Gamma set (below)
  for (const [label, rel, find, repl, suite] of D39R2_MUTATIONS) {
    assert.ok(existsSync(path.join(V3, 'tests', `${suite}.test.mjs`)), label); const src = readFileSync(path.join(V3, rel), 'utf8'); assert.equal(src.split(find).length - 1, 1, `${label}: once in ${rel}`); assert.notEqual(find, repl)
    assert.ok(D39R2_SIGNATURES[idOf(label)]?.length > 0, label); assert.equal(expectedFor(idOf(label)), D39R2_SIGNATURES[idOf(label)])
  }
  assert.equal(new Set(MUTATIONS.map(([l]) => idOf(l))).size, MUTATIONS.length, 'ids are unique across the whole effective registry')
})

test('Gamma C-10: the Gamma set is contiguous after the D3.9-R2 set, appended last, applies exactly once to the CURRENT tree, changes it, and every entry has a signature declared before any run (M126 and every historical entry untouched)', async () => {
  const { D39R2_MUTATIONS } = await import('../ops/sim/mutations-d39r2.mjs'); const { GAMMA_MUTATIONS, GAMMA_SIGNATURES } = await import('../ops/sim/mutations-gamma.mjs'); const start = 202 + D39R_MUTATIONS.length + D39R2_MUTATIONS.length
  assert.equal(start, 319); assert.deepEqual(GAMMA_MUTATIONS.map(([l]) => idOf(l)), Array.from({ length: GAMMA_MUTATIONS.length }, (_, i) => `M${start + i}`)); assert.deepEqual(MUTATIONS.slice(start - 1).map(([l]) => l), GAMMA_MUTATIONS.map(([l]) => l))
  for (const [label, rel, find, repl, suite] of GAMMA_MUTATIONS) {
    assert.ok(existsSync(path.join(V3, 'tests', `${suite}.test.mjs`)), label); const src = readFileSync(path.join(V3, rel), 'utf8'); assert.equal(src.split(find).length - 1, 1, `${label}: once in ${rel}`); assert.notEqual(find, repl)
    assert.ok(GAMMA_SIGNATURES[idOf(label)]?.length > 0, label); assert.equal(expectedFor(idOf(label)), GAMMA_SIGNATURES[idOf(label)])
  }
})

test('A8 EVD-4: every sealed artifact states the scope of its hash — integrity relative to the recorded digest, not independent authenticity', () => {
  const s = sealArtifact({ kind: 'x' }, { ok: true }); assert.equal(s.integrity_scope, INTEGRITY_SCOPE); assert.match(INTEGRITY_SCOPE, /relative to the recorded digest/); assert.match(INTEGRITY_SCOPE, /not independent authenticity/)
})
