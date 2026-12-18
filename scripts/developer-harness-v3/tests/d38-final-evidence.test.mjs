// D3.8 FINAL TARGETED REMEDIATION — NF-9 (evidence provenance) and NF-6 (documentation corrections). SIMULATED; reads the repository's own tooling and documents, runs nothing external.
//
// ORIGINAL FINDING (NF-9): the retained artifacts' `result_sha256` was described in a way that suggested tamper-evidence. It detects ACCIDENTAL corruption only: anyone able to replace the artifact can replace the
// digest with it, and nothing is signed. These tests pin the corrected description in the tool output, the new provenance fields, the mutation registry's integrity and the statements the documents make.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { captureProvenance, sealArtifact, DIGEST_NOTE, PROVENANCE_SCHEMA } from '../ops/sim/provenance.mjs'
import { MUTATIONS } from '../ops/sim/mutation-check.mjs'
import { D39R_MUTATIONS } from '../ops/sim/mutations-d39r.mjs'
import { D39R2_MUTATIONS } from '../ops/sim/mutations-d39r2.mjs'
import { GAMMA_MUTATIONS } from '../ops/sim/mutations-gamma.mjs'
import { FINAL_MUTATIONS } from '../ops/sim/mutations-final.mjs'
import { D39_MUTATIONS } from '../ops/sim/mutations-d39.mjs'

const V3 = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..'); const REPO = path.resolve(V3, '../..'); const DOCS = path.join(REPO, 'docs/developer-harness-v3')
const doc = (n) => readFileSync(path.join(DOCS, readFileSyncName(n)), 'utf8')
function readFileSyncName(n) { const f = ['50-d38-architecture-and-interfaces.md', '52-d38-security-residuals-and-gates.md', '53-d38-owner-actions-and-d39-handoff.md', '54-d38-remediation-plan-and-checkpoint.md', '55-d38-findings-register.md', '56-d38-remediation-verification-evidence.md', '57-d38-final-targeted-remediation.md'].find((x) => x.startsWith(`${n}-`)); if (!f) throw new Error(`no doc ${n}`); return f }

test('NF-9 / a sealed artifact says what its digest is: accidental-corruption detection only, not tamper-evidence, not a signature; the digest matches the result', () => {
  const prov = captureProvenance({ command: ['node', 'x'], kind: 'focused_tests', env: { A: '1', B: '2' } }); const sealed = sealArtifact(prov, { ok: true, n: 3 })
  assert.equal(sealed.result_sha256, createHash('sha256').update(JSON.stringify({ ok: true, n: 3 })).digest('hex')); assert.equal(sealed.result_sha256_note, DIGEST_NOTE)
  assert.match(DIGEST_NOTE, /accidental corruption/); assert.match(DIGEST_NOTE, /not tamper-evident/); assert.match(DIGEST_NOTE, /not signed/); assert.ok(!/signed by|signature (proves|verifies)|tamper[- ]proof/i.test(DIGEST_NOTE))
  assert.deepEqual(prov.environment, { variables: ['A', 'B'], values_recorded: false }, 'variable NAMES only, never values'); assert.equal(prov.schema, PROVENANCE_SCHEMA)
})

test('NF-9 / new evidence records exact HEAD, tree, the clean-state flag, command, platform and runtime; a reproduction of an exported commit is labelled as such and is never an exact-candidate result of anything else', () => {
  const p = captureProvenance({ command: ['node', 'a', 'b'], kind: 'full_regression' }); assert.ok(p.candidate.head === undefined || /^[0-9a-f]{40}$/.test(p.candidate.head)); if (p.candidate.head) { assert.match(p.candidate.tree, /^[0-9a-f]{40}$/); assert.equal(typeof p.candidate.working_tree_clean, 'boolean'); assert.equal(p.candidate.exact_candidate, p.candidate.working_tree_clean) }
  assert.deepEqual(p.command, ['node', 'a', 'b']); assert.equal(p.runtime.node, process.version); assert.equal(p.runtime.platform, process.platform); assert.equal(p.runtime.linux_ci_node22, false, 'a local run never claims to be the protected Linux Node 22 CI'); assert.match(p.runtime.note, /NOT the protected Linux Node 22 CI/)
  const r = captureProvenance({ command: ['node', 'repro'], kind: 'prior_candidate_reproduction', identity: { ok: true, head: 'a'.repeat(40), tree: 'b'.repeat(40), branch: null, clean: true, dirty_paths: [] }, subject: 'PRE-FIX reproduction of the named commit' })
  assert.equal(r.kind, 'prior_candidate_reproduction'); assert.equal(r.candidate.head, 'a'.repeat(40)); assert.equal(r.candidate.tree, 'b'.repeat(40)); assert.match(r.subject, /PRE-FIX reproduction/); assert.ok(r.version >= 2)
})

test('NF-9 / the mutation registry is intact: every mutation (M01 - M80) names an existing suite, applies exactly ONCE to its file and actually changes it; the final-remediation set includes the X02 equivalent and the reviewer\'s original X02 target', () => {
  // D3.9 (intentional, stronger): the D3.8 registry stays EXACTLY M01 - M80 in order; D3.9 appends its own set (pinned in d39-evidence) and the whole registry stays contiguous.
  assert.equal(MUTATIONS.length, 80 + D39_MUTATIONS.length + D39R_MUTATIONS.length + D39R2_MUTATIONS.length + GAMMA_MUTATIONS.length); // Gamma (C-10, intentional): the Gamma set (M319-) is appended last // D3.9-R (intentional): the effective registry appends the D3.9-R set (M202-) after D3.9; D3.9-R2 (intentional): then the D3.9-R2 set (M265-)
  const labels = MUTATIONS.map((m) => /^M\d+/.exec(m[0])[0]); /* D3.9: ids are matched by regex (a fixed 3-character slice made M100 collide with M10) */ assert.equal(new Set(labels).size, labels.length, 'labels are unique'); assert.deepEqual(labels.slice(0, 80), Array.from({ length: 80 }, (_, i) => `M${String(i + 1).padStart(2, '0')}`), 'the D3.8 registry M01 - M80 is intact'); assert.deepEqual(labels, Array.from({ length: MUTATIONS.length }, (_, i) => `M${String(i + 1).padStart(2, '0')}`))
  for (const [label, rel, find, repl, suite] of MUTATIONS) {
    assert.ok(existsSync(path.join(V3, 'tests', `${suite}.test.mjs`)), `${label}: suite ${suite} exists`); const src = readFileSync(path.join(V3, rel), 'utf8'); assert.equal(src.split(find).length - 1, 1, `${label}: the find text occurs exactly once in ${rel}`); assert.notEqual(find, repl, `${label}: the mutation changes something`)
  }
  assert.ok(FINAL_MUTATIONS.some(([l, , , , s]) => /^M35 /.test(l) && /X02 equivalent/.test(l) && s === 'd38-final-notify')); assert.ok(FINAL_MUTATIONS.some(([l]) => /^M36 /.test(l) && /original X02/.test(l)))
})

// ---------------------------------------------------------------------------------------------------------------- NF-6 documentation
test('NF-6 / the findings register records NF-1 through NF-10 with disposition, supporting tests, remaining risk and acceptance stage; no row says "none known" where a residual exists', () => {
  const reg = doc(55); const d57 = doc(57)
  for (let i = 1; i <= 10; i += 1) { assert.match(reg, new RegExp(`\\| NF-${i} \\|`), `register row NF-${i}`); assert.match(d57, new RegExp(`\\| NF-${i} \\|`), `doc 57 row NF-${i}`) }
  const row = (id) => reg.split('\n').find((l) => l.startsWith(`| ${id} |`)); for (const id of ['S-M2', 'S-I5']) { assert.ok(row(id)); assert.ok(!/none known/i.test(row(id)), `${id}: the previous "none known" is corrected`) }
  assert.match(row('S-M2'), /NF-4/); assert.match(row('S-I5'), /NF-3/); assert.match(reg, /X02/); assert.match(reg, /M35/)
})

test('NF-6 / doc 54 no longer calls the work IN PROGRESS or lists pending phases; doc 56 states accurate scope and file counts and points to the correction; the historical conclusions are retained, not rewritten', () => {
  const d54 = doc(54); assert.ok(!/Status: IN PROGRESS/.test(d54)); assert.ok(!/\| pending \|/.test(d54)); assert.match(d54, /Status: COMPLETE/); assert.match(d54, /doc 57/)
  const d56 = doc(56); assert.match(d56, /57/); assert.match(d56, /\(70 files at `c3dfd815`, 71 at the documentation commit `cfcda0bd`\)/); assert.match(d56, /remediation-full-regression-windows-node24-SIMULATED/, 'the original artifact table is retained')
})

test('NF-6 / cookies are NOT port-scoped, the random localhost hostname is not proven real-browser isolation, and the live dashboard stays disabled pending real-browser evidence and G-NEIGHBOR-TEST', () => {
  const d52 = doc(52); const r9 = d52.split('\n').find((l) => l.startsWith('* **R-D38-9 ')); assert.ok(r9)
  assert.match(r9, /cookies are NOT port-scoped/i); assert.match(r9, /not proven real-browser isolation/i); assert.match(r9, /live dashboard (stays|remains) disabled/); assert.match(r9, /G-NEIGHBOR-TEST/); assert.ok(!/so no other local port ever receives it/.test(d52), 'the overclaim is gone')
  const reg = doc(55); const l4 = reg.split('\n').find((l) => l.startsWith('| S-L4 |')); assert.match(l4, /not port-scoped|NOT port-scoped/i)
})

test('NF-6 / doc 57 states the limits it must: guard rails not a defence against a hostile controller, restore needs trusted reconciliation, shutdown is retention not termination, and the evidence digest is not tamper-evident', () => {
  const d = doc(57); assert.match(d, /guard rails against ordinary writes/); assert.match(d, /not\*\* a defence against a hostile controller/i); assert.match(d, /R-D38-11/); assert.match(d, /OWNER\.REVOCATION_RECONCILIATION_REQUIRED/); assert.match(d, /no unauthenticated operational revocation command/i)
  assert.match(d, /retention, not termination|retains\*\* the exclusion/); assert.match(d, /Promise timeout is never described as cancellation/); assert.match(d, /not tamper-evident/); assert.match(d, /43 remain open|43 activation gates|All 43 activation gates/)
  for (const r of ['R-D38-13', 'R-D38-14', 'R-D38-15', 'R-D38-16']) assert.match(doc(52), new RegExp(r), `doc 52 records ${r}`)
})
