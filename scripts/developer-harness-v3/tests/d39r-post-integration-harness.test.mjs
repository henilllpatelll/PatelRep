// D3.9-R A10 (SEC-09, EVD-1, EVD-2) + SEC-13 — the harness recognizes the AUTHORITY STATE by digest and never re-applies an integrated proposal; the protected chain's order is machine-enforced. Everything runs on DISPOSABLE
// copies: the repository's authority is never written. A full authoritative post-integration run stays separately authorized (doc 70 §A10 reports the disposable post-integration configuration run).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { AUTHORITY_STATE_FILES, AUTHORITY_STATE_PINS, D39_CHAIN, authorityState, requireKnownAuthorityState } from '../orchestrator/sim/authority-state.mjs'
import { disposableCopy, reverseD39Chain } from '../orchestrator/sim/delivery-harness.mjs'
import { verifyD39Chain } from '../orchestrator/sim/proposal-chain.mjs'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..')
const PROPOSALS = path.join(ROOT, 'docs/developer-harness-v3/proposals')
const manifest = () => JSON.parse(readFileSync(path.join(PROPOSALS, 'manifest.json'), 'utf8'))
/** Every existing file the chain touches (the authority-state files plus the test files P8v2 / R31r1 also carry). */
const CHAIN_FILES = [...new Set([...AUTHORITY_STATE_FILES, ...D39_CHAIN.flatMap((c) => [...readFileSync(path.join(PROPOSALS, c.file), 'utf8').matchAll(/^diff --git a\/(\S+) b\//gm)].map((m) => m[1]))])]
const post = () => disposableCopy(D39_CHAIN.map((c) => c.file), CHAIN_FILES, 'dh39r-post-') // pre-integration checkout: the chain applied ONCE, in order, on a copy

// D3.9-F1 (doc 76 §4): this checkout IS the integrated authority now. The previous assertion (recognized as pre_integration) described the state BEFORE the owner-authorized integration; it is replaced by its exact successor,
// and the pre-integration recognition is kept on the digest-verified reconstruction (the chain reversed on a copy), so both pinned states stay covered. The pins themselves are unchanged.
test('A10: this checkout is recognized EXACTLY as the pinned post-integration authority state; the authority files reconstructed from it (chain reversed on a copy) are recognized EXACTLY as the pinned pre-integration state', () => {
  assert.deepEqual(authorityState(ROOT), { state: 'post_integration' }); assert.equal(requireKnownAuthorityState(ROOT), 'post_integration')
  const pre = disposableCopy([], AUTHORITY_STATE_FILES, 'dh39r-recon-pre-'); reverseD39Chain(pre); assert.deepEqual(authorityState(pre), { state: 'pre_integration' }, 'historical: the reconstruction is the pinned pre-integration state, byte for byte'); assert.equal(requireKnownAuthorityState(pre), 'pre_integration')
  assert.equal(AUTHORITY_STATE_FILES.length, 9); for (const f of AUTHORITY_STATE_FILES) assert.notEqual(AUTHORITY_STATE_PINS.pre_integration[f], AUTHORITY_STATE_PINS.post_integration[f], `${f} is changed by the chain`)
})

test('A10: the chain P8v2 -> P9 -> P11 -> R31r1 applied to a disposable copy yields EXACTLY the pinned post-integration state; reversing it on the copy yields EXACTLY the pinned pre-integration state', () => {
  const t = post(); assert.deepEqual(authorityState(t), { state: 'post_integration' }, 'digest-bound post-integration state')
  reverseD39Chain(t); assert.deepEqual(authorityState(t), { state: 'pre_integration' }, 'and back, byte for byte')
})

test('A10: unknown and PARTIALLY applied authority states are refused (fail closed) — never a guessed configuration', () => {
  const partial = post(); const lf = 'scripts/developer-harness-v3/lifecycle/lifecycle.mjs'
  const preLf = disposableCopy([], [lf], 'dh39r-prelf-'); reverseD39Chain(preLf) // D3.9-F1: the repository's lifecycle is now INTEGRATED, so the pre bytes come from the digest-verified reconstruction
  writeFileSync(path.join(partial, lf), readFileSync(path.join(preLf, lf))) // one file back at its pre bytes, the rest integrated
  const s = authorityState(partial); assert.equal(s.state, 'partial'); assert.throws(() => requireKnownAuthorityState(partial), /AUTHORITY_STATE\.PARTIALLY_INTEGRATED/)
  const half = disposableCopy([D39_CHAIN[0].file], CHAIN_FILES, 'dh39r-half-'); assert.equal(authorityState(half).state, 'unknown', 'P8v2 alone leaves files in a state nobody pinned'); assert.throws(() => requireKnownAuthorityState(half), /AUTHORITY_STATE\.UNKNOWN/)
  const edited = disposableCopy([], AUTHORITY_STATE_FILES, 'dh39r-edited-'); const f = path.join(edited, 'scripts/developer-harness-v3/authority/evaluator.mjs'); writeFileSync(f, `${readFileSync(f, 'utf8')}\n// edited\n`)
  assert.equal(authorityState(edited).state, 'unknown'); assert.throws(() => requireKnownAuthorityState(edited), /AUTHORITY_STATE\.UNKNOWN/)
  const t = post(); writeFileSync(path.join(t, 'docs/developer-harness-v3/task-lifecycle.json'), '{}'); assert.throws(() => reverseD39Chain(t), /does not reverse-apply|REVERSAL_MISMATCH/, 'a post state that does not reverse to the pinned base is refused')
})

test('SEC-13: the chain order is MACHINE-ENFORCED — P8 is never a substitute for P8v2, dependencies come first, the order is exact, and every file carries its pinned digest', () => {
  const m = manifest(); const ok = verifyD39Chain(m, ['P8v2', 'P9', 'P11', 'R31r1'], { dir: PROPOSALS }); assert.deepEqual(ok, { ok: true })
  assert.deepEqual(m.d39r_chain.order, D39_CHAIN.map((c) => c.id), 'the harness chain IS the manifest chain'); for (const c of D39_CHAIN) assert.equal(m.proposals.find((p) => p.id === c.id)?.file, c.file)
  assert.equal(verifyD39Chain(m, ['P8', 'P9', 'P11']).code, 'CHAIN.SUPERSEDED_SUBSTITUTE', 'the historical P8 -> P9 -> P11 order is refused')
  assert.equal(verifyD39Chain(m, ['P9', 'P11']).code, 'CHAIN.DEPENDENCY_ORDER'); assert.equal(verifyD39Chain(m, ['P8v2', 'P11', 'P9']).code, 'CHAIN.DEPENDENCY_ORDER')
  assert.equal(verifyD39Chain(m, ['P8v2', 'P9', 'P11', 'R31']).code, 'CHAIN.SUPERSEDED_SUBSTITUTE', 'the un-rebased R31 is superseded by R31r1')
  const bad = structuredClone(m); bad.proposals.find((p) => p.id === 'P9').sha256 = '0'.repeat(64); assert.equal(verifyD39Chain(bad, ['P8v2', 'P9'], { dir: PROPOSALS }).code, 'CHAIN.DIGEST_MISMATCH')
  assert.equal(verifyD39Chain({ proposals: [] }, ['P8v2']).code, 'CHAIN.NOT_DECLARED')
})

test('A10 preservation: the historical proposals stay byte-for-byte with their pinned digests (P8, R31 and the chain files); the historical P11 ordering text is preserved and superseded by d39r_chain, not rewritten', () => {
  const m = manifest()
  for (const id of ['P8', 'P8v2', 'P9', 'P11', 'R31', 'R31r1', 'R42R43', 'R57T1', 'P12r2c', 'R57T1t', 'P12r2c1', 'R57T2', 'P12r3', 'P14', 'P15', 'P16']) { const p = m.proposals.find((x) => x.id === id); assert.ok(p, id); assert.equal(createHash('sha256').update(readFileSync(path.join(PROPOSALS, p.file))).digest('hex'), p.sha256, id) }
  assert.deepEqual(m.proposals.find((p) => p.id === 'P11').applies_after, ['P8', 'P9'], 'historical text kept'); assert.equal(m.proposals.find((p) => p.id === 'R31').sha256, 'b5b75796e1ce939e2f2c66cb017d6006309eed48bdc020c5c969b809168ce58f')
  assert.equal(m.proposals.find((p) => p.id === 'R31r1').rebases, 'R31'); assert.deepEqual(m.d39r_chain.never_substitute.P8v2, ['P8'])
})
