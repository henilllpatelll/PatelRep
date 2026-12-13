// D3.9 pre-activation obligations R-42 (own-key shape checks) and R-43 (git executable digest re-checked on every run). Frozen candidate; inert:
// no git process is started (the R-43 case refuses before any spawn on a stand-in file that is never executed).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { checkShape, v } from '../lib/canonical.mjs'
import { resolveGit, trustedGit } from '../authority/trusted-git.mjs'

test('R-42: an own key named like an Object.prototype member is UNKNOWN unless declared, and a required key is never satisfied by the prototype chain', () => {
  for (const k of ['constructor', 'toString', 'hasOwnProperty', 'valueOf', '__proto__']) {
    const o = JSON.parse(`{"id":"a","${k}":1}`)
    assert.ok(checkShape(o, { required: { id: v.id } }, 'x').includes(`x.${k}: unknown key`), `${k} must be unknown`)
  }
  assert.deepEqual(checkShape({ toString: 'a' }, { required: { toString: v.str } }, 'x'), [], 'a DECLARED own key is still accepted')
  assert.deepEqual(checkShape({}, { required: { toString: v.str } }, 'x'), ['x.toString: missing'], 'an inherited member never counts as present')
  assert.deepEqual(checkShape({}, { optional: { constructor: v.str } }, 'x'), [], 'an absent optional key is not validated against the inherited value')
  const bare = Object.assign(Object.create(null), { id: 'a' }); assert.deepEqual(checkShape(bare, { required: { id: v.id } }, 'x'), [])
})

test('R-43: a git executable replaced after resolution is refused before it runs (resolution digest re-checked per run)', () => {
  const d = mkdtempSync(path.join(tmpdir(), 'dh3-r43-')); const exe = path.join(d, 'git.exe')
  try {
    writeFileSync(exe, 'stand-in: resolved, never executed')
    const g = resolveGit({ candidates: [exe], forbiddenRoots: [] }); assert.equal(g.ok, true)
    writeFileSync(exe, 'replaced after resolution')
    assert.throws(() => trustedGit(g.exe, d, ['--version'], { expectSha256: g.sha256 }), /GIT\.EXECUTABLE_CHANGED_AFTER_RESOLUTION/)
  } finally { rmSync(d, { recursive: true, force: true }) }
  const src = readFileSync(fileURLToPath(new URL('../authority/git-facts.mjs', import.meta.url)), 'utf8')
  assert.ok(src.includes('expectSha256: g.sha256'), 'git-facts passes the resolution digest to every trustedGit call')
  assert.equal((src.match(/trustedGit\(/g) ?? []).length, 1, 'git-facts has exactly one trustedGit call site (the guarded one)')
})
