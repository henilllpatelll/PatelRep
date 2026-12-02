// Developer Harness V2 — DH-03 historical provenance: positive and adversarial tests. Offline: every repository is a disposable
// fixture in a temp directory and every fetch uses a local file:// fixture source (never the network, never this repository's remotes).
// Run: node --test scripts/developer-harness-v2/ci/historical-provenance.test.mjs
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync, mkdirSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { EVIDENCE_FILE, FETCH_URL, isShallow, loadEvidence, prepareHistoricalEvidence, redirected, treeContentDigest, validateEvidence, verifyLineage,
  verifyTransition } from './historical-provenance.mjs'
// Note: verifyLineage, verifyTransition and prepareHistoricalEvidence all start from validateEvidence, so malformed records are covered once.

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(HERE, '..', '..', '..')
const sha256 = (s) => createHash('sha256').update(s).digest('hex')
const clone = (o) => JSON.parse(JSON.stringify(o))
// No automatic maintenance in fixture setup either: a detached background repack started by a fixture commit or fetch (git >= 2.47)
// would race the code under test in the same repository (see the hardened git in historical-provenance.mjs).
const G = ['-c', 'user.name=fixture', '-c', 'user.email=fixture@example.com', '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', '-c', 'init.defaultBranch=main',
  '-c', 'gc.auto=0', '-c', 'maintenance.auto=false']
const run = (dir, ...a) => execFileSync('git', [...G, '-C', dir, ...a], { stdio: 'pipe' }).toString('utf8').trim()
const tmp = (p) => mkdtempSync(path.join(os.tmpdir(), p))

/** main: B --squash(PR)--> Q --> L (later deletion of keep.txt). PR branch: B -> S -> T (Phase-3-like untracking of del/*) -> H. */
function fixture() {
  const dir = tmp('dhv2-hist-')
  const w = (rel, text) => { mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true }); writeFileSync(path.join(dir, rel), text) }
  run(dir, 'init', '-q'); run(dir, 'config', 'uploadpack.allowAnySHA1InWant', 'true')
  for (const [rel, text] of [['a.txt', 'a\n'], ['keep.txt', 'k\n'], ['del/one.txt', '1\n'], ['del/two.txt', '2\n'], ['other.txt', 'o\n']]) w(rel, text)
  run(dir, 'add', '-A'); run(dir, 'commit', '-qm', 'base')
  run(dir, 'checkout', '-qb', 'pr')
  w('a.txt', 'a2\n'); run(dir, 'commit', '-qam', 'S'); const S = run(dir, 'rev-parse', 'HEAD')
  run(dir, 'rm', '-q', '--cached', 'del/one.txt', 'del/two.txt'); run(dir, 'commit', '-qm', 'T')
  w('other.txt', 'o2\n'); run(dir, 'commit', '-qam', 'H'); const H = run(dir, 'rev-parse', 'HEAD')
  run(dir, 'checkout', '-qf', 'main'); run(dir, 'merge', '-q', '--squash', 'pr'); run(dir, 'commit', '-qm', 'squash (#247)'); const Q = run(dir, 'rev-parse', 'HEAD')
  run(dir, 'rm', '-q', 'keep.txt'); run(dir, 'commit', '-qm', 'later reviewed cleanup'); const L = run(dir, 'rev-parse', 'HEAD')
  const tree = (c) => run(dir, 'rev-parse', `${c}^{tree}`)
  const doc = {
    $comment: 'fixture', kind: 'developer-harness-v2/historical-provenance', version: 1, repository: 'henilllpatelll/PatelRep',
    commits: {
      phase2_source: { sha: S, tree: tree(S), tree_sha256: treeContentDigest(dir, S), role: 'fixture phase 2 source' },
      reviewed_head: { sha: H, tree: tree(H), tree_sha256: treeContentDigest(dir, H), pull_request: 247, role: 'fixture reviewed head' },
      landed: { sha: Q, tree: tree(Q), pull_request: 247, role: 'fixture squash commit' },
    },
    fetch_depth: { phase2_source: 1, reviewed_head: 3, landed: 1 },
    max_deepen: 64,
    transition: { from: 'phase2_source', to: 'landed', deleted_count: 2, deleted_paths_sha256: sha256('del/one.txt\0del/two.txt\0') },
  }
  return { dir, S, H, Q, L, doc, source: { url: pathToFileURL(dir).href, protocol: 'file' }, tree }
}
const approved = (p) => p.startsWith('del/')
const withFixture = (fn) => { const f = fixture(); try { return fn(f) } finally { rmSync(f.dir, { recursive: true, force: true }) } }

// ── The real record ───────────────────────────────────────────────────────────────────────────────────────────────────────────
test('the repository evidence record is valid, names PR #247 and the fixed public source only', () => {
  const doc = loadEvidence(ROOT)
  assert.deepEqual(validateEvidence(doc), [])
  assert.equal(doc.commits.phase2_source.sha, '8cccb11b944ef77b1f29897d0d7575f519f54e90')
  assert.equal(doc.commits.phase2_source.sha, JSON.parse(readFileSync(path.join(ROOT, 'docs/developer-harness-v2/phase-3-archive-manifest.json'), 'utf8')).source_commit)
  assert.equal(FETCH_URL, 'https://github.com/henilllpatelll/PatelRep.git')
  const src = readFileSync(path.join(HERE, 'historical-provenance.mjs'), 'utf8')
  assert.doesNotMatch(src, /['"]origin['"]|['"]remote\.|remote\.[a-z*]+\.url|process\.env\.[A-Z_]*(URL|REMOTE|SOURCE|CONFIG)/, 'no configurable remote or source')
  const cli = readFileSync(path.join(HERE, 'fetch-pinned-provenance.mjs'), 'utf8')
  assert.match(cli, /prepareHistoricalEvidence\(REPO, historical, \{ isApproved \}\)/, 'the CLI passes no source override')
  assert.doesNotMatch(cli, /process\.argv|process\.env/, 'the CLI reads no arguments or environment')
})

test('malformed evidence is rejected (exact shape, full ids, bounded depths, landed tree = reviewed tree)', () => {
  const good = loadEvidence(ROOT)
  const cases = {
    extra_top_key: (d) => { d.optional = true },
    missing_transition: (d) => { delete d.transition },
    short_sha: (d) => { d.commits.phase2_source.sha = '8cccb11b' },
    upper_sha: (d) => { d.commits.reviewed_head.sha = d.commits.reviewed_head.sha.toUpperCase() },
    bad_digest: (d) => { d.commits.reviewed_head.tree_sha256 = 'skip' },
    extra_commit_key: (d) => { d.commits.landed.url = 'https://example.invalid/x.git' },
    extra_commit: (d) => { d.commits.other = clone(d.commits.landed) },
    landed_differs: (d) => { d.commits.landed.tree = d.commits.phase2_source.tree },
    duplicate_commit: (d) => { d.commits.landed.sha = d.commits.reviewed_head.sha },
    zero_depth: (d) => { d.fetch_depth.reviewed_head = 0 },
    huge_depth: (d) => { d.fetch_depth.reviewed_head = 100000 },
    unbounded_deepen: (d) => { d.max_deepen = 1e9 },
    transition_retargeted: (d) => { d.transition.to = 'reviewed_head' },
    zero_count: (d) => { d.transition.deleted_count = 0 },
    wrong_pr: (d) => { d.commits.landed.pull_request = 260 },
    proto_key: (d) => { Object.defineProperty(d.commits, '__proto__', { value: {}, enumerable: true }) },
    not_object: () => 'skip',
  }
  for (const [label, mutate] of Object.entries(cases)) {
    let d = clone(good); const r = mutate(d); if (r !== undefined) d = r
    assert.notDeepEqual(validateEvidence(d), [], label)
  }
})

// ── Offline verification on fixtures ──────────────────────────────────────────────────────────────────────────────────────────
test('correct historical bytes and evidence verify; the transition excludes later reviewed changes', () => withFixture((f) => {
  assert.deepEqual(verifyLineage(f.dir, f.doc).problems, [])
  const t = verifyTransition(f.dir, f.doc, approved)
  assert.deepEqual(t.problems, []); assert.deepEqual(t.removed, ['del/one.txt', 'del/two.txt'])
  assert.ok(!t.removed.includes('keep.txt'), 'the later cleanup is not part of the reviewed transition')
  // The squash commit is not a descendant of the source commit (the reason plain ancestry was the wrong invariant).
  assert.equal(spawnSync('git', ['-C', f.dir, 'merge-base', '--is-ancestor', f.S, 'HEAD']).status, 1)
}))

test('tree digest is an independent SHA-256 of every blob (not the SHA-1 object ids)', () => withFixture((f) => {
  const lines = run(f.dir, 'ls-tree', '-r', f.S).split('\n').map((l) => { const [meta, p] = l.split('\t'); const [mode, type, oid] = meta.split(' '); return { mode, type, oid, p } })
  const h = createHash('sha256')
  for (const e of lines) h.update(`${e.mode} ${e.type} ${e.p}\0${sha256(execFileSync('git', ['-C', f.dir, 'cat-file', 'blob', e.oid]))}\n`)
  assert.equal(treeContentDigest(f.dir, f.S), h.digest('hex'))
}))

test('availability, byte identity, ancestry and approval are reported separately', () => withFixture((f) => {
  const codes = (mut, head) => { const d = clone(f.doc); mut(d); return verifyLineage(f.dir, d, head ? { head } : {}).problems }
  assert.deepEqual(codes((d) => { d.commits.reviewed_head.sha = '1'.repeat(40) }), ['HIST.OBJECT_MISSING:reviewed_head'])
  assert.deepEqual(codes((d) => { d.commits.phase2_source.tree = f.tree(f.H) }), ['HIST.TREE_MISMATCH:phase2_source'])
  assert.deepEqual(codes((d) => { d.commits.phase2_source.tree_sha256 = 'a'.repeat(64) }), ['HIST.CONTENT_DIGEST_MISMATCH:phase2_source'])
  assert.deepEqual(codes((d) => { d.commits.reviewed_head.tree_sha256 = d.commits.phase2_source.tree_sha256 }), ['HIST.CONTENT_DIGEST_MISMATCH:reviewed_head'])
  // a different "source" that is not on the reviewed branch: right ids and bytes for that commit, wrong lineage
  assert.deepEqual(codes((d) => { d.commits.phase2_source = { ...d.commits.phase2_source, sha: f.L, tree: f.tree(f.L), tree_sha256: treeContentDigest(f.dir, f.L) } }),
    ['HIST.NOT_ANCESTOR:phase2_source->reviewed_head'])
  // HEAD that does not contain the landed commit (history rewritten / unrelated branch)
  run(f.dir, 'checkout', '-q', '--orphan', 'rewritten'); run(f.dir, 'commit', '-qm', 'rewritten history')
  assert.deepEqual(verifyLineage(f.dir, f.doc).problems, ['HIST.NOT_ANCESTOR:landed->HEAD'])
}))

test('a landed commit whose tree differs from the reviewed head is refused', () => withFixture((f) => {
  run(f.dir, 'checkout', '-q', f.Q); writeFileSync(path.join(f.dir, 'a.txt'), 'unreviewed\n'); run(f.dir, 'commit', '-qam', 'landed with an extra change')
  const Q2 = run(f.dir, 'rev-parse', 'HEAD')
  const lie = clone(f.doc); lie.commits.landed.sha = Q2 // still claims the reviewed tree
  assert.deepEqual(verifyLineage(f.dir, lie).problems, ['HIST.TREE_MISMATCH:landed'])
  const honest = clone(lie); honest.commits.landed.tree = f.tree(Q2)
  assert.ok(validateEvidence(honest).includes('EVIDENCE.LANDED_NOT_REVIEWED'))
}))

test('object redirection (replace refs, grafts, alternates) is refused before anything is read', () => withFixture((f) => {
  // A replace ref, even one git itself would ignore here, fails closed: nothing that can make an object read as another is tolerated.
  run(f.dir, 'replace', f.Q, f.L)
  assert.deepEqual(verifyLineage(f.dir, f.doc).problems, ['HIST.OBJECT_REDIRECTION:replace'])
  assert.deepEqual(prepareHistoricalEvidence(f.dir, f.doc, { source: f.source, isApproved: approved }).problems, ['HIST.OBJECT_REDIRECTION:replace'])
  run(f.dir, 'replace', '-d', f.Q)
  assert.deepEqual(verifyLineage(f.dir, f.doc).problems, [])
  // A graft that would make the landed commit look like a parent of an unrelated HEAD.
  run(f.dir, 'checkout', '-q', '--orphan', 'unrelated'); run(f.dir, 'commit', '-qm', 'unrelated')
  const grafts = path.join(f.dir, '.git', 'info', 'grafts'); mkdirSync(path.dirname(grafts), { recursive: true })
  writeFileSync(grafts, `${run(f.dir, 'rev-parse', 'HEAD')} ${f.Q}\n`)
  assert.deepEqual(verifyLineage(f.dir, f.doc).problems, ['HIST.OBJECT_REDIRECTION:grafts'])
  rmSync(grafts)
  assert.deepEqual(verifyLineage(f.dir, f.doc).problems, ['HIST.NOT_ANCESTOR:landed->HEAD'], 'without the graft the truth is visible')
  // Borrowed objects from another object store.
  writeFileSync(path.join(f.dir, '.git', 'objects', 'info', 'alternates'), `${path.join(os.tmpdir(), 'elsewhere', 'objects')}\n`)
  assert.deepEqual(verifyLineage(f.dir, f.doc).problems, ['HIST.OBJECT_REDIRECTION:alternates'])
}))

test('repository configuration that could steer the fetch (URL-named remote, proxy, askpass, credential helper) is refused', () => withFixture((f) => {
  for (const [key, value] of [[`remote.${f.source.url}.vcs`, 'evil'], ['http.proxy', 'http://127.0.0.1:9'], ['http.https://github.com/.proxy', 'http://127.0.0.1:9'],
    ['core.askPass', '/bin/true'], ['credential.helper', 'store']]) {
    const dir = tmp('dhv2-hist-cfg-')
    try {
      execFileSync('git', [...G, 'clone', '-q', '--depth=1', '--branch', 'main', f.source.url, dir], { stdio: 'pipe' })
      assert.deepEqual(prepareHistoricalEvidence(dir, f.doc, { source: f.source, isApproved: approved }).ok, true, 'a plain clone prepares')
      run(dir, 'config', key, value)
      const r = prepareHistoricalEvidence(dir, f.doc, { source: f.source, isApproved: approved })
      assert.deepEqual([r.ok, r.problems], [false, ['HIST.FETCH_STEERING_CONFIG']], key)
    } finally { rmSync(dir, { recursive: true, force: true }) }
  }
  // The same key hidden in a file the repository config includes.
  const dir = tmp('dhv2-hist-cfg-inc-')
  try {
    execFileSync('git', [...G, 'clone', '-q', '--depth=1', '--branch', 'main', f.source.url, dir], { stdio: 'pipe' })
    const inc = path.join(dir, '.git', 'extra.gitconfig'); writeFileSync(inc, '[credential]\n\thelper = store\n')
    run(dir, 'config', 'include.path', inc)
    assert.deepEqual(prepareHistoricalEvidence(dir, f.doc, { source: f.source, isApproved: approved }).problems, ['HIST.FETCH_STEERING_CONFIG'], 'included file')
  } finally { rmSync(dir, { recursive: true, force: true }) }
}))

test('the transition: unapproved, missing or extra deletions and a modified record all fail', () => withFixture((f) => {
  assert.deepEqual(verifyTransition(f.dir, f.doc, (p) => p === 'del/one.txt').problems, ['HIST.TRANSITION_UNAPPROVED:del/two.txt'])
  const count = clone(f.doc); count.transition.deleted_count = 1
  assert.deepEqual(verifyTransition(f.dir, count, approved).problems, ['HIST.TRANSITION_COUNT:2'])
  const digest = clone(f.doc); digest.transition.deleted_paths_sha256 = sha256('del/one.txt\0')
  assert.deepEqual(verifyTransition(f.dir, digest, approved).problems, ['HIST.TRANSITION_DIGEST'])
}))

// ── Trusted preparation against a local fixture source ────────────────────────────────────────────────────────────────────────
test('shallow clone: required evidence is missing until the trusted preparation fetches it; then it verifies', () => withFixture((f) => {
  const dir = tmp('dhv2-hist-shallow-')
  try {
    execFileSync('git', [...G, 'clone', '-q', '--depth=1', '--branch', 'main', f.source.url, dir], { stdio: 'pipe' })
    assert.equal(isShallow(dir), true)
    assert.deepEqual(verifyLineage(dir, f.doc).problems, ['HIST.OBJECT_MISSING:phase2_source', 'HIST.OBJECT_MISSING:reviewed_head', 'HIST.OBJECT_MISSING:landed'])
    // objects present but history truncated: ancestry is UNPROVEN, never assumed
    run(dir, '-c', 'protocol.file.allow=always', 'fetch', '-q', '--depth=3', f.source.url, f.H)
    run(dir, '-c', 'protocol.file.allow=always', 'fetch', '-q', '--depth=1', f.source.url, f.Q)
    assert.deepEqual(verifyLineage(dir, f.doc).problems, ['HIST.ANCESTRY_UNPROVEN:landed->HEAD'])
    const r = prepareHistoricalEvidence(dir, f.doc, { source: f.source, isApproved: approved })
    assert.deepEqual(r.problems, []); assert.equal(r.ok, true)
    assert.ok(r.fetched.some((x) => x.startsWith('HEAD~')), 'HEAD history was deepened')
    assert.deepEqual(verifyLineage(dir, f.doc).problems, [])
  } finally { rmSync(dir, { recursive: true, force: true }) }
}))

test('full clone without the PR objects: preparation fetches them and does not make the clone shallow', () => withFixture((f) => {
  const dir = tmp('dhv2-hist-full-')
  try {
    execFileSync('git', [...G, 'clone', '-q', '--single-branch', '--branch', 'main', f.source.url, dir], { stdio: 'pipe' })
    assert.deepEqual(verifyLineage(dir, f.doc).problems, ['HIST.OBJECT_MISSING:phase2_source', 'HIST.OBJECT_MISSING:reviewed_head'])
    const r = prepareHistoricalEvidence(dir, f.doc, { source: f.source, isApproved: approved })
    assert.deepEqual(r.problems, []); assert.deepEqual(r.fetched, ['reviewed_head'], 'the source commit arrived with the reviewed head history')
    assert.equal(isShallow(dir), false)
  } finally { rmSync(dir, { recursive: true, force: true }) }
}))

test('retrieval failures and untrusted sources fail closed and fetch nothing', () => withFixture((f) => {
  const empty = tmp('dhv2-hist-empty-'); const dir = tmp('dhv2-hist-target-')
  try {
    run(empty, 'init', '-q')
    execFileSync('git', [...G, 'clone', '-q', '--depth=1', '--branch', 'main', f.source.url, dir], { stdio: 'pipe' })
    const bad = prepareHistoricalEvidence(dir, f.doc, { source: { url: pathToFileURL(empty).href, protocol: 'file' }, isApproved: approved })
    assert.equal(bad.ok, false); assert.ok(bad.problems.includes('HIST.FETCH_FAILED:reviewed_head'), bad.problems.join())
    for (const [label, source, code] of [
      ['other https repository', { url: 'https://github.com/someone-else/PatelRep.git', protocol: 'https' }, 'HIST.SOURCE_NOT_FIXED'],
      ['ext transport', { url: 'ext::sh -c touch% /tmp/pwned', protocol: 'ext' }, 'HIST.SOURCE_INVALID'],
      ['option-like url', { url: '--upload-pack=touch /tmp/pwned', protocol: 'file' }, 'HIST.SOURCE_INVALID'],
      ['no source', null, 'HIST.SOURCE_INVALID'],
    ]) {
      const r = prepareHistoricalEvidence(dir, f.doc, { source, isApproved: approved })
      assert.deepEqual([r.ok, r.problems, r.fetched], [false, [code], []], label)
    }
    run(dir, 'config', 'url.https://example.invalid/.insteadOf', 'git@example.invalid:')
    assert.equal(redirected(dir, f.source.url), false, 'a rewrite that does not apply to the source is not a redirect')
    assert.equal(redirected(dir, FETCH_URL), false)
    run(dir, 'config', '--add', `url.${pathToFileURL(empty).href}.insteadOf`, f.source.url)
    assert.equal(redirected(dir, f.source.url), true)
    run(dir, 'config', '--add', `url.${pathToFileURL(empty).href}.insteadOf`, 'https://github.com/')
    assert.equal(redirected(dir, FETCH_URL), true, 'a prefix rewrite of the fixed https source is a redirect')
    const redirectedRun = prepareHistoricalEvidence(dir, f.doc, { source: f.source, isApproved: approved })
    assert.deepEqual([redirectedRun.ok, redirectedRun.problems, redirectedRun.fetched], [false, ['HIST.FETCH_REDIRECT_CONFIG'], []])
    const unchecked = prepareHistoricalEvidence(f.dir, f.doc, { source: f.source })
    assert.ok(unchecked.problems.includes('HIST.TRANSITION_NOT_CHECKED'), 'the transition can never be silently omitted')
  } finally { rmSync(empty, { recursive: true, force: true }); rmSync(dir, { recursive: true, force: true }) }
}))

// Regression (PR #271 CI runs 46744949161 / 46747429826): with git >= 2.47 every fetch started `git maintenance run --auto --detach`; in a
// fresh clone the background `git repack -d` then deleted packs under the next fetch ("fatal: bad object", HIST.DEEPEN_FAILED) or blob
// read (HIST.CONTENT_DIGEST_MISMATCH), so "a plain clone prepares" failed intermittently. The race itself is timing-dependent; its
// precondition is not: here auto-maintenance is made deterministic (foreground) and observable (the incremental-repack task always runs
// and, like the geometric repack, writes objects/pack/multi-pack-index), a control proves this git really runs it after a fetch, and the
// verifier must never trigger it.
test('the verifier starts no repository maintenance, so no background repack can race its fetches and object reads', () => withFixture((f) => {
  const OBSERVE = [['maintenance.autoDetach', 'false'], ['gc.autoDetach', 'false'], ['maintenance.incremental-repack.enabled', 'true'], ['maintenance.incremental-repack.auto', '-1']]
  const maintained = (dir) => readdirSync(path.join(dir, '.git', 'objects', 'pack')).includes('multi-pack-index')
  const dirs = []
  const observedClone = (label) => {
    const dir = tmp(`dhv2-hist-maint-${label}-`); dirs.push(dir)
    execFileSync('git', [...G, 'clone', '-q', '--depth=1', '--branch', 'main', f.source.url, dir], { stdio: 'pipe' })
    for (const [k, v] of OBSERVE) run(dir, 'config', k, v)
    return dir
  }
  try {
    const control = observedClone('control'); const dir = observedClone('verifier')
    assert.equal(maintained(control) || maintained(dir), false, 'no maintenance before any fetch')
    execFileSync('git', ['-C', control, '-c', 'maintenance.auto=true', '-c', 'protocol.file.allow=always', 'fetch', '-q', '--depth=3', f.source.url, f.H], { stdio: 'pipe' })
    assert.equal(maintained(control), true, 'control: this git runs auto-maintenance after a plain fetch, so the observation is real')
    const r = prepareHistoricalEvidence(dir, f.doc, { source: f.source, isApproved: approved })
    assert.deepEqual([r.ok, r.problems], [true, []]); assert.ok(r.fetched.includes('reviewed_head') && r.fetched.some((x) => x.startsWith('HEAD~')), r.fetched.join())
    assert.equal(maintained(dir), false, 'the verifier\'s fetches started no repository maintenance (repository config cannot re-enable it)')
  } finally { for (const d of dirs) rmSync(d, { recursive: true, force: true }) }
}))

test('the evidence file path is fixed and inside the protected V2 docs directory', () => {
  assert.equal(EVIDENCE_FILE, 'docs/developer-harness-v2/historical-provenance.json')
})
