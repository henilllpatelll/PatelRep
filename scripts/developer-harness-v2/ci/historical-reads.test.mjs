// Developer Harness V2 — DH-03 follow-up: verified historical reads (D2) and no automatic maintenance in the pinned-commit fetch (R1).
// Offline: every repository is a disposable fixture in a temp directory; every fetch uses a local file:// source or a fixture clone's
// own origin (never the network, never this repository's remotes).
// Run: node --test scripts/developer-harness-v2/ci/historical-reads.test.mjs
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { pathToFileURL } from 'node:url'
import { digestRef, verifyPinProvenance } from '../bypass-pins.mjs'
import { treeContentDigest, verifiedTreeContents } from './historical-provenance.mjs'

const sha256 = (s) => createHash('sha256').update(s).digest('hex')
const G = ['-c', 'user.name=fixture', '-c', 'user.email=fixture@example.com', '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', '-c', 'init.defaultBranch=main',
  '-c', 'gc.auto=0', '-c', 'maintenance.auto=false']
const run = (dir, ...a) => execFileSync('git', [...G, '-C', dir, ...a], { stdio: 'pipe' }).toString('utf8').trim()
const tmp = (p) => mkdtempSync(path.join(os.tmpdir(), p))
const dirs = []
process.once('exit', () => { for (const d of dirs) rmSync(d, { recursive: true, force: true }) })

/** base -> PR branch S (phase 2 source: settings + text) -> H (reviewed head); squash Q on main; L a later unrelated commit. */
function fixture() {
  const dir = tmp('dhv2-hreads-'); dirs.push(dir)
  const w = (rel, text) => { mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true }); writeFileSync(path.join(dir, rel), text) }
  run(dir, 'init', '-q'); run(dir, 'config', 'uploadpack.allowAnySHA1InWant', 'true')
  w('.claude/settings.json', '{"hooks":{"PreToolUse":[]}}\n'); w('policy.mjs', 'export const deny = true\r\n'); w('del/x.txt', 'x\n')
  run(dir, 'add', '-A'); run(dir, 'commit', '-qm', 'base')
  run(dir, 'checkout', '-qb', 'pr'); w('policy.mjs', 'export const deny = "always"\r\n'); run(dir, 'commit', '-qam', 'S'); const S = run(dir, 'rev-parse', 'HEAD')
  run(dir, 'rm', '-q', '--cached', 'del/x.txt'); run(dir, 'commit', '-qm', 'H'); const H = run(dir, 'rev-parse', 'HEAD')
  run(dir, 'checkout', '-qf', 'main'); run(dir, 'merge', '-q', '--squash', 'pr'); run(dir, 'commit', '-qm', 'squash'); const Q = run(dir, 'rev-parse', 'HEAD')
  w('policy.mjs', 'export const deny = false\n'); run(dir, 'commit', '-qam', 'L (would weaken the policy)'); const L = run(dir, 'rev-parse', 'HEAD')
  const tree = (c) => run(dir, 'rev-parse', `${c}^{tree}`)
  const doc = { $comment: 'fixture', kind: 'developer-harness-v2/historical-provenance', version: 1, repository: 'henilllpatelll/PatelRep',
    commits: { phase2_source: { sha: S, tree: tree(S), tree_sha256: treeContentDigest(dir, S), role: 'fixture phase 2 source' },
      reviewed_head: { sha: H, tree: tree(H), tree_sha256: treeContentDigest(dir, H), pull_request: 247, role: 'fixture reviewed head' },
      landed: { sha: Q, tree: tree(Q), pull_request: 247, role: 'fixture squash commit' } },
    fetch_depth: { phase2_source: 1, reviewed_head: 3, landed: 1 }, max_deepen: 64,
    transition: { from: 'phase2_source', to: 'landed', deleted_count: 1, deleted_paths_sha256: sha256('del/x.txt\0') } }
  return { dir, S, H, Q, L, doc, tree }
}
/** The vulnerable read the two tests used before this change: plain `git show` (honours replace refs, grafts, alternates; null on error). */
const oldShow = (dir, rev, rel) => { try { return execFileSync('git', ['-C', dir, 'show', `${rev}:${rel}`]).toString('utf8') } catch { return null } }
const clone = (o) => JSON.parse(JSON.stringify(o))

// ── D2: verified historical tree reads ────────────────────────────────────────────────────────────────────────────────────────────
test('verified historical reads return the literal raw bytes of the recorded tree (no CRLF normalization, absent paths absent)', () => {
  const f = fixture()
  const files = verifiedTreeContents(f.dir, f.doc, 'phase2_source')
  assert.equal(files.get('policy.mjs').toString('latin1'), 'export const deny = "always"\r\n', 'raw historical bytes, CRLF preserved')
  assert.equal(files.get('.claude/settings.json').toString('utf8'), '{"hooks":{"PreToolUse":[]}}\n')
  assert.equal(files.get('does/not/exist'), undefined)
  assert.equal(verifiedTreeContents(f.dir, f.doc, 'reviewed_head').has('del/x.txt'), false)
})

test('replace refs, grafts and alternates: the old read is fooled or silently degrades; the verified read refuses', () => {
  const f = fixture()
  // A replace ref makes the Phase 2 source read as the later commit L (which weakens the policy).
  run(f.dir, 'replace', f.S, f.L)
  assert.equal(oldShow(f.dir, f.S, 'policy.mjs'), 'export const deny = false\n', 'the old read returns substituted content (false-pass vector)')
  assert.throws(() => verifiedTreeContents(f.dir, f.doc, 'phase2_source'), /HIST\.OBJECT_REDIRECTION:replace/)
  run(f.dir, 'replace', '-d', f.S)
  assert.equal(verifiedTreeContents(f.dir, f.doc, 'phase2_source').get('policy.mjs').toString('latin1'), 'export const deny = "always"\r\n')
  const grafts = path.join(f.dir, '.git', 'info', 'grafts'); mkdirSync(path.dirname(grafts), { recursive: true }); writeFileSync(grafts, `${f.L} ${f.Q}\n`)
  assert.throws(() => verifiedTreeContents(f.dir, f.doc, 'phase2_source'), /HIST\.OBJECT_REDIRECTION:grafts/)
  rmSync(grafts)
  writeFileSync(path.join(f.dir, '.git', 'objects', 'info', 'alternates'), `${path.join(os.tmpdir(), 'elsewhere', 'objects')}\n`)
  assert.throws(() => verifiedTreeContents(f.dir, f.doc, 'phase2_source'), /HIST\.OBJECT_REDIRECTION:alternates/)
})

test('missing, mismatched or unverifiable evidence fails (never a skip); inherited GIT_* redirection is ignored', () => {
  const f = fixture()
  const shallow = tmp('dhv2-hreads-shallow-'); dirs.push(shallow)
  execFileSync('git', [...G, 'clone', '-q', '--depth=1', '--branch', 'main', pathToFileURL(f.dir).href, shallow], { stdio: 'pipe' })
  assert.equal(oldShow(shallow, f.S, '.claude/settings.json'), null, 'the old read returned null, which the tests turned into a skip')
  assert.throws(() => verifiedTreeContents(shallow, f.doc, 'phase2_source'), /HIST\.OBJECT_MISSING:phase2_source/)
  const wrongTree = clone(f.doc); wrongTree.commits.phase2_source.tree = f.tree(f.H)
  assert.throws(() => verifiedTreeContents(f.dir, wrongTree, 'phase2_source'), /HIST\.TREE_MISMATCH:phase2_source/)
  const wrongDigest = clone(f.doc); wrongDigest.commits.phase2_source.tree_sha256 = 'a'.repeat(64)
  assert.throws(() => verifiedTreeContents(f.dir, wrongDigest, 'phase2_source'), /HIST\.CONTENT_DIGEST_MISMATCH:phase2_source/)
  assert.throws(() => verifiedTreeContents(f.dir, f.doc, 'landed'), /HIST\.NO_CONTENT_DIGEST:landed/, 'only digest-recorded commits can be read as verified')
  const malformed = clone(f.doc); delete malformed.transition
  assert.throws(() => verifiedTreeContents(f.dir, malformed, 'phase2_source'), /EVIDENCE\.KEYS/)
  // GIT_DIR / GIT_OBJECT_DIRECTORY pointing at another repository do not redirect the verified read (hardened git drops GIT_*).
  const other = fixture()
  const saved = { GIT_DIR: process.env.GIT_DIR, GIT_OBJECT_DIRECTORY: process.env.GIT_OBJECT_DIRECTORY }
  try {
    process.env.GIT_DIR = path.join(other.dir, '.git'); process.env.GIT_OBJECT_DIRECTORY = path.join(other.dir, '.git', 'objects')
    assert.throws(() => verifiedTreeContents(shallow, f.doc, 'phase2_source'), /HIST\.OBJECT_MISSING/, 'the other repository\'s objects are not borrowed')
  } finally { for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v } }
})

// ── R1: the pinned-commit fetch of bypass-pins.mjs starts no repository maintenance ───────────────────────────────────────────────
// Technique from PR #271: make auto-maintenance deterministic (foreground) and observable (the incremental-repack task always runs and
// writes objects/pack/multi-pack-index), prove with a control that this git really runs it after a plain fetch, then require that the
// trusted fetch path never triggers it, even with maintenance.auto=true in the repository configuration.
test('R1: verifyPinProvenance\'s shallow-clone fetch starts no automatic maintenance, even when repository config enables it', () => {
  const f = fixture()
  run(f.dir, 'checkout', '-qf', '--detach', f.Q)
  mkdirSync(path.join(f.dir, 'scripts', 'privileged'), { recursive: true }); writeFileSync(path.join(f.dir, 'scripts', 'privileged', 'tool.mjs'), 'export const ok = 1\n')
  run(f.dir, 'add', '-A'); run(f.dir, 'commit', '-qm', 'reviewed privileged code'); const X = run(f.dir, 'rev-parse', 'HEAD')
  run(f.dir, 'checkout', '-qf', 'main')
  const closure = { include: ['scripts/privileged/'], exclude: [] }
  const OBSERVE = [['maintenance.autoDetach', 'false'], ['gc.autoDetach', 'false'], ['maintenance.incremental-repack.enabled', 'true'], ['maintenance.incremental-repack.auto', '-1'], ['maintenance.auto', 'true'], ['gc.auto', '1']]
  const maintained = (dir) => readdirSync(path.join(dir, '.git', 'objects', 'pack')).includes('multi-pack-index')
  const observedClone = (label) => {
    const dir = tmp(`dhv2-hreads-r1-${label}-`); dirs.push(dir)
    execFileSync('git', [...G, 'clone', '-q', '--depth=1', '--branch', 'main', pathToFileURL(f.dir).href, dir], { stdio: 'pipe' })
    for (const [k, v] of OBSERVE) run(dir, 'config', k, v)
    run(dir, 'config', 'protocol.file.allow', 'always')
    return dir
  }
  const control = observedClone('control'); const dir = observedClone('verifier')
  assert.equal(maintained(control) || maintained(dir), false, 'no maintenance before any fetch')
  execFileSync('git', ['-C', control, 'fetch', '-q', '--depth=1', 'origin', X], { stdio: 'pipe' })
  assert.equal(maintained(control), true, 'control: this git runs auto-maintenance after a plain fetch, so the observation is real')
  const digests = digestRef(control, X, closure)
  const r = verifyPinProvenance(dir, { closure, digests, reviewed_source: { ref: X } }, { fetchIfShallow: true })
  assert.deepEqual(r, { ok: true, problems: [], commit: X, files: 1 }, 'the commit was fetched and verified')
  assert.equal(maintained(dir), false, 'the trusted fetch started no repository maintenance (repository config cannot re-enable it)')
})
