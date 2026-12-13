// Developer Harness V3 — PIN-RETRIEVAL: a trusted execution's `reviewed_source.ref` is durable only when it is reachable from the protected ref and its exact digests verify; otherwise the verifier names a
// content-identical commit on the protected first-parent history as the owner's re-pin target (it never re-pins). Disposable git repositories only (no network, no remote).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { verifyDurablePinRetrieval } from '../ci/pin-retrieval.mjs'
import { digestTree } from '../../developer-harness-v2/bypass-digest.mjs'

const CLOSURE = { include: ['scripts/developer-harness-v3/'], exclude: [] }
const g = (d, ...a) => { const r = spawnSync('git', ['-C', d, '-c', 'user.name=t', '-c', 'user.email=t@invalid', '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', ...a], { encoding: 'utf8' }); if (r.status !== 0) throw new Error(`${a.join(' ')}: ${r.stderr}`); return r.stdout.trim() }
const put = (d, rel, text) => { const f = path.join(d, rel); mkdirSync(path.dirname(f), { recursive: true }); writeFileSync(f, text) }
function repo() {
  const d = mkdtempSync(path.join(os.tmpdir(), 'dh3-pinret-')); g(d, 'init', '-q', '-b', 'main')
  put(d, 'scripts/developer-harness-v3/a.mjs', 'export const a = 1\n'); put(d, 'README.md', 'x\n'); g(d, 'add', '-A'); g(d, 'commit', '-q', '-m', 'base')
  // the reviewed PR head (side branch), then main lands the same content as ONE squash commit (single parent): the PR head is NOT an ancestor of main
  g(d, 'checkout', '-q', '-b', 'pr'); put(d, 'scripts/developer-harness-v3/a.mjs', 'export const a = 2\n'); g(d, 'add', '-A'); g(d, 'commit', '-q', '-m', 'pr-1'); put(d, 'scripts/developer-harness-v3/b.mjs', 'export const b = 1\n'); g(d, 'add', '-A'); g(d, 'commit', '-q', '-m', 'pr-2')
  const prHead = g(d, 'rev-parse', 'HEAD'); const pins = digestTree(d, CLOSURE)
  g(d, 'checkout', '-q', 'main'); g(d, 'checkout', '-q', 'pr', '--', 'scripts'); g(d, 'commit', '-q', '-m', 'squash of pr'); const squash = g(d, 'rev-parse', 'HEAD')
  put(d, 'README.md', 'later docs\n'); g(d, 'add', '-A'); g(d, 'commit', '-q', '-m', 'docs only'); const later = g(d, 'rev-parse', 'HEAD')
  return { d, prHead, squash, later, pins }
}
const exec = (ref, digests) => ({ closure: CLOSURE, digests, reviewed_source: { ref } })

test('PIN-RETRIEVAL: a pin at a squashed PR head is NOT durable (not reachable from main) even though its digests verify; the content-identical commit on main is named as the re-pin target', () => {
  const r0 = repo(); try {
    const r = verifyDurablePinRetrieval(r0.d, exec(r0.prHead, r0.pins), { protectedRef: 'refs/heads/main' })
    assert.equal(r.ok, false); assert.deepEqual(r.problems, ['PIN_RETRIEVAL.NOT_REACHABLE_FROM_PROTECTED_REF'], 'the pinned digests themselves still verify')
    assert.equal(r.durable_equivalent, r0.later, 'the NEWEST content-identical first-parent commit (a docs-only commit keeps the closure identical)')
    assert.equal(r.introduced_on_protected_ref, r0.squash, 'and where that content landed on main (the natural re-pin target)')
    const re = verifyDurablePinRetrieval(r0.d, exec(r.durable_equivalent, r0.pins), { protectedRef: 'refs/heads/main' }); assert.equal(re.ok, true, re.problems.join()); assert.equal(re.ref, r0.later)
    assert.equal(verifyDurablePinRetrieval(r0.d, exec(r0.squash, r0.pins), { protectedRef: 'refs/heads/main' }).ok, true, 'the squash commit itself is durable too')
  } finally { rmSync(r0.d, { recursive: true, force: true }) }
})

test('PIN-RETRIEVAL: a REACHABLE pinned ref whose content is not the pinned content is NOT durable (reachability never substitutes for provenance)', () => {
  // WP-A (mutation PIN M4): before, every negative case was also unreachable, so dropping the provenance requirement for a reachable ref went unnoticed.
  const r0 = repo(); try {
    const base = g(r0.d, 'rev-list', '--max-parents=0', 'refs/heads/main')
    const older = verifyDurablePinRetrieval(r0.d, exec(base, r0.pins), { protectedRef: 'refs/heads/main' }) // the base commit is ON main, but its closure predates the reviewed content
    assert.equal(older.ok, false); assert.ok(older.problems.some((p) => p.startsWith('PIN_DIGEST_MISMATCH')), older.problems.join()); assert.equal(older.problems.includes('PIN_RETRIEVAL.NOT_REACHABLE_FROM_PROTECTED_REF'), false, 'it IS reachable')
    assert.equal(older.durable_equivalent, r0.later, 'the content-identical commit is still named')
    const forged = verifyDurablePinRetrieval(r0.d, exec(r0.squash, { ...r0.pins, 'scripts/developer-harness-v3/b.mjs': '0'.repeat(64) }), { protectedRef: 'refs/heads/main' }) // reachable ref, a pin it does not satisfy
    assert.equal(forged.ok, false); assert.ok(forged.problems.some((p) => p.startsWith('PIN_DIGEST_MISMATCH')), forged.problems.join()); assert.equal(forged.durable_equivalent, null)
  } finally { rmSync(r0.d, { recursive: true, force: true }) }
})

test('PIN-RETRIEVAL fails closed: no content-identical commit on main, a vanished pinned commit, a malformed ref, an unresolvable or malformed protected ref', () => {
  const r0 = repo(); try {
    const changed = { ...r0.pins, 'scripts/developer-harness-v3/a.mjs': 'f'.repeat(64) }
    const r = verifyDurablePinRetrieval(r0.d, exec(r0.prHead, changed), { protectedRef: 'refs/heads/main' }); assert.equal(r.ok, false); assert.equal(r.durable_equivalent, null); assert.ok(r.problems.some((p) => p.startsWith('PIN_DIGEST_MISMATCH')))
    const gone = verifyDurablePinRetrieval(r0.d, exec('0'.repeat(40), r0.pins), { protectedRef: 'refs/heads/main' }); assert.equal(gone.ok, false); assert.ok(gone.problems.includes('PIN_REF_UNRESOLVABLE')); assert.equal(gone.durable_equivalent, r0.later, 'a lost commit still gets its durable equivalent named')
    assert.deepEqual(verifyDurablePinRetrieval(r0.d, exec('HEAD', r0.pins)).problems, ['PIN_REF_NOT_A_COMMIT'])
    assert.deepEqual(verifyDurablePinRetrieval(r0.d, exec(r0.squash, r0.pins), { protectedRef: 'refs/heads/nope' }).problems, ['PIN_RETRIEVAL.PROTECTED_REF_UNRESOLVABLE'])
    assert.deepEqual(verifyDurablePinRetrieval(r0.d, exec(r0.squash, r0.pins), { protectedRef: 'main; rm -rf /' }).problems, ['PIN_RETRIEVAL.PROTECTED_REF_INVALID'])
    assert.equal(verifyDurablePinRetrieval(r0.d, exec(r0.prHead, r0.pins), { protectedRef: 'refs/heads/main', maxSearch: 1 }).durable_equivalent, r0.later, 'bounded search')
  } finally { rmSync(r0.d, { recursive: true, force: true }) }
})
