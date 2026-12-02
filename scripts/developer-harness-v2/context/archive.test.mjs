// Developer Harness V2 — Phase 3 archive and untracking safety tests. Offline; never modifies the repository.
// Run: node --test scripts/developer-harness-v2/context/archive.test.mjs
// Optional: DH_V2_ARCHIVE=<dir> to verify a local copy of the external archive (default: the Phase 3 location if present).
// Required: the historical provenance of PR #247 (docs/developer-harness-v2/historical-provenance.json). In a clone without it, run the
// trusted preparation `node scripts/developer-harness-v2/ci/fetch-pinned-provenance.mjs` first; the historical tests FAIL (never skip) without it.
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { loadEvidence, lsTree, readBlobs, verifyLineage, verifyTransition } from '../ci/historical-provenance.mjs'
import { APPROVED_UNTRACK, ARCHIVE_SELECTORS, archive, isMangledRootPath, verify } from './archive-artifacts.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REPO = path.resolve(HERE, '..', '..', '..')
const manifest = JSON.parse(readFileSync(path.join(REPO, 'docs/developer-harness-v2/phase-3-archive-manifest.json'), 'utf8'))
const HISTORICAL = loadEvidence(REPO)
const git = (...a) => execFileSync('git', ['-C', REPO, ...a], { maxBuffer: 1 << 26 }).toString('utf8')
const indexFiles = new Set(git('ls-files', '-z').split('\0').filter(Boolean))
const hasCommit = (sha) => spawnSync('git', ['-C', REPO, 'cat-file', '-e', `${sha}^{commit}`]).status === 0
const isUntrackSelected = (p) => isMangledRootPath(p) || APPROVED_UNTRACK.some((s) => (s.endsWith('/') ? p.startsWith(s) : p === s))
const PREPARE = 'required historical evidence of PR #247 is missing or does not verify; run the trusted preparation: node scripts/developer-harness-v2/ci/fetch-pinned-provenance.mjs'
let lineageResult = null
const lineage = () => (lineageResult ??= verifyLineage(REPO, HISTORICAL))
const sha256 = (buf) => createHash('sha256').update(buf).digest('hex')
/** Problems between manifest entries and the source tree: blob id (SHA-1), size and independent SHA-256 of the bytes. */
function manifestProblems(entries, treeOids, blobs) {
  const p = []
  for (const e of entries) {
    const oid = treeOids.get(e.path)
    if (!oid) { p.push(`${e.path}: not in the source commit`); continue }
    if (oid !== e.git_blob) p.push(`${e.path}: blob id differs`)
    const data = blobs.get(oid)
    if (!data || data.length !== e.bytes || sha256(data) !== e.sha256) p.push(`${e.path}: bytes differ`)
  }
  return p
}

test('approved untrack selectors are a subset of the archived selectors', () => {
  for (const s of APPROVED_UNTRACK) assert.ok(ARCHIVE_SELECTORS.some((a) => a === s || (a.endsWith('/') && s.startsWith(a))), `${s} is covered by an archive selector`)
})

test('archive manifest is internally consistent', () => {
  assert.equal(manifest.kind, 'developer-harness-v2/phase-3-archive')
  assert.equal(manifest.file_count, manifest.entries.length)
  assert.equal(manifest.total_bytes, manifest.entries.reduce((n, e) => n + e.bytes, 0))
  for (const e of manifest.entries) {
    assert.match(e.sha256, /^[0-9a-f]{64}$/)
    assert.match(e.git_blob, /^[0-9a-f]{40}$/)
    assert.ok(e.archive_file.startsWith('files/'))
  }
  assert.deepEqual(manifest.entries.map((e) => e.path), [...manifest.entries.map((e) => e.path)].sort())
})

test('manifest entries are byte-identical to the source commit blobs, and the reviewed lineage reaches HEAD (no history rewrite)', () => {
  assert.equal(manifest.source_commit, HISTORICAL.commits.phase2_source.sha, 'the archive source is the recorded phase2_source')
  // PR #247 was squash-merged, so the source commit was never an ancestor of main. "No history rewrite" is proven along the reviewed
  // lineage instead: source -> reviewed PR head (ancestry), reviewed head tree == landed squash tree, landed commit -> HEAD (ancestry).
  assert.deepEqual(lineage().problems, [], PREPARE)
  const treeOids = new Map(lsTree(REPO, manifest.source_commit).filter((e) => e.type === 'blob').map((e) => [e.path, e.oid]))
  const blobs = readBlobs(REPO, manifest.entries.map((e) => treeOids.get(e.path)).filter(Boolean))
  assert.deepEqual(manifestProblems(manifest.entries, treeOids, blobs), [])
  // A modified manifest is detected (negative control on copies of real entries: id, size and content digest).
  const distinct = manifest.entries.filter((e, i, all) => all.findIndex((x) => x.git_blob === e.git_blob || x.sha256 === e.sha256) === i)
  const [a, b, c] = distinct
  assert.ok(c, 'three entries with distinct blob ids and digests')
  const tampered = [{ ...a, git_blob: b.git_blob }, { ...b, bytes: b.bytes + 1 }, { ...c, sha256: a.sha256 }, { ...a, path: `${a.path}.moved` }]
  assert.equal(manifestProblems(tampered, treeOids, blobs).length, 4)
})

test('every approved path is archived, removed from the index, and ignored for future work', () => {
  const selected = manifest.entries.filter((e) => isUntrackSelected(e.path))
  assert.ok(selected.length >= 200, `${selected.length} approved paths`)
  for (const e of selected) {
    assert.ok(!indexFiles.has(e.path), `${e.path} is no longer tracked`)
    if (!isMangledRootPath(e.path)) {
      assert.equal(spawnSync('git', ['-C', REPO, 'check-ignore', '-q', '--no-index', e.path]).status, 0, `${e.path} is ignored`)
    }
  }
})

test('curated knowledge and source files remain tracked and are not ignored', () => {
  const keep = ['.wolf/cerebrum.md', '.wolf/knowledge/_provenance.json', '.wolf/buglog.json', '.wolf/anatomy.md', '.wolf/OPENWOLF.md', '.wolf/config.json',
    '.wolf/cron-manifest.json', '.wolf/hooks/session-start.js', 'graphify-out/auto_update.py', 'CLAUDE.md', 'scripts/developer-harness-v2/context/archive-artifacts.mjs']
  for (const p of keep) {
    assert.notEqual(spawnSync('git', ['-C', REPO, 'check-ignore', '-q', '--no-index', p]).status, 0, `${p} not ignored`)
  }
  for (const p of keep.filter((x) => indexFiles.has(x) || existsSync(path.join(REPO, x)))) assert.ok(existsSync(path.join(REPO, p)), p)
  for (const p of ['.wolf/cerebrum.md', '.wolf/buglog.json', '.wolf/anatomy.md', 'graphify-out/auto_update.py']) assert.ok(indexFiles.has(p), `${p} tracked`)
})

test('the reviewed Phase 3 transition untracked only approved, archived paths; later reviewed changes are outside it', () => {
  assert.deepEqual(lineage().problems, [], PREPARE)
  // The transition is source -> landed squash commit (tree == reviewed PR head), pinned by count and path-list digest. Later reviewed
  // changes on main (for example #260's cleanup) come after the landed commit and cannot alter it; the test above guards the current tree.
  const t = verifyTransition(REPO, HISTORICAL, isUntrackSelected)
  assert.deepEqual(t.problems, [])
  const archived = new Set(manifest.entries.map((e) => e.path))
  for (const p of t.removed) assert.ok(archived.has(p), `${p} was archived before it was untracked`)
})

test('external archive verifies byte-for-byte against the manifest (when the archive is present locally)', (t) => {
  const dir = process.env.DH_V2_ARCHIVE ?? 'C:/Users/Henil/projects/PatelRep-archive/developer-harness-v2-phase3/2026-11-21'
  const m = path.join(dir, 'MANIFEST.json')
  // Stable, platform-independent reason (no path): the CI runner allows exactly this skip, by exact text, as NOT EXECUTED.
  if (!existsSync(m)) { t.skip('external Phase 3 archive not available in this environment (optional local-only evidence)'); return }
  const { manifest: local, problems } = verify({ repo: hasCommit(manifest.source_commit) ? REPO : null, manifestPath: m })
  assert.deepEqual(problems, [])
  assert.deepEqual(local, manifest, 'committed manifest copy equals the archive manifest')
})

test('archive() refuses an output directory inside the working tree and verify() detects tampering', () => {
  const repo = mkdtempSync(path.join(os.tmpdir(), 'dhv2-arch-repo-'))
  const out = mkdtempSync(path.join(os.tmpdir(), 'dhv2-arch-out-'))
  try {
    const g = (...a) => execFileSync('git', ['-C', repo, ...a], { stdio: 'pipe' })
    g('init', '-q'); g('config', 'user.email', 'fixture@example.com'); g('config', 'user.name', 'fixture')
    mkdirSync(path.join(repo, '.wolf'), { recursive: true })
    writeFileSync(path.join(repo, '.wolf/memory.md'), 'history\n')
    writeFileSync(path.join(repo, 'keep.txt'), 'x\n')
    g('add', '.'); g('commit', '-qm', 'fixture')
    assert.throws(() => archive({ repo, commit: 'HEAD', out: path.join(repo, 'inside') }), /outside the git working tree/)
    const m = archive({ repo, commit: 'HEAD', out })
    assert.deepEqual(m.entries.map((e) => e.path), ['.wolf/memory.md'])
    assert.deepEqual(verify({ repo, manifestPath: path.join(out, 'MANIFEST.json') }).problems, [])
    writeFileSync(path.join(out, 'files/.wolf/memory.md'), 'tampered\n')
    assert.ok(verify({ repo, manifestPath: path.join(out, 'MANIFEST.json') }).problems.length >= 1)
  } finally {
    rmSync(repo, { recursive: true, force: true }); rmSync(out, { recursive: true, force: true })
  }
})

test('the archive tool never deletes, untracks or rewrites history', () => {
  const src = readFileSync(path.join(HERE, 'archive-artifacts.mjs'), 'utf8')
  assert.doesNotMatch(src, /\brmSync\b|\bunlinkSync\b|\['rm'|'rm',|filter-repo|filter-branch|'update-ref'|'reset'|'push'|'commit'/)
  const gitArgs = [...src.matchAll(/git\(repo, \['([a-z-]+)'/g)].map((m) => m[1])
  assert.deepEqual([...new Set(gitArgs)].sort(), ['cat-file', 'ls-tree', 'rev-parse'], 'only read-only git plumbing is used')
})
