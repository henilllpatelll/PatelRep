// Developer Harness V2 — DH-03 follow-up (D1): positive and adversarial tests of the trusted Staging Candidate provenance verifier.
// Offline: every candidate is a disposable synthetic git repository in a temp directory, fetched over file:// (never the network,
// never this repository's remotes). The trusted base is a disposable copy of this tree's enforcement set (so registers can be written).
// What runs here is the verifier's real code path (verifyCandidate: trusted base, fresh bare repository, fetch by id, objects-only
// enforcement set, main-only authorization, historical preparation); only `source` and `evidence` point at the fixture, and a test
// below proves the CLI can set neither.
// Run: node --test scripts/developer-harness-v2/ci/trusted-provenance.test.mjs
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { contentDigest } from '../bypass-digest.mjs'
import { PINS, ROOT_FILES } from '../context/enforcement-set.mjs'
import { treeContentDigest } from './historical-provenance.mjs'
import { AUTHORIZATION_FILE, WALK_LIMITS, authorize, outputLines, registerChanges, renderMarkdown, safeText, sanitize, sourceMainTip, validateAuthorizations, verifyCandidate } from './trusted-provenance.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(HERE, '..', '..', '..')
const sha256 = (s) => createHash('sha256').update(s).digest('hex')
const G = ['-c', 'user.name=fixture', '-c', 'user.email=fixture@example.com', '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', '-c', 'init.defaultBranch=main',
  '-c', 'gc.auto=0', '-c', 'maintenance.auto=false', '-c', 'core.symlinks=false']
const run = (dir, ...a) => execFileSync('git', [...G, '-C', dir, ...a], { stdio: 'pipe', maxBuffer: 1 << 28 }).toString('utf8').trim()
const tmp = (p) => mkdtempSync(path.join(os.tmpdir(), p))
const TODAY = '2026-12-02'
const PR = 4242
const SET_FILES = [...Object.keys(PINS), ...ROOT_FILES]

/**
 * One synthetic repository: the reviewed lineage of the DH-03 evidence (base -> PR branch S -> T (approved Phase-3-like untracking of
 * .wolf/memory.md and .wolf/token-ledger.json) -> H; squash Q on main) and a valid candidate C on top of Q that carries an exact copy of
 * this tree's enforcement set and root files. Mutations are further commits on C.
 */
let FIX = null
function fixture() {
  if (FIX) return FIX
  const dir = tmp('dhv2-tprov-src-')
  const w = (rel, data) => { mkdirSync(path.dirname(path.join(dir, ...rel.split('/'))), { recursive: true }); writeFileSync(path.join(dir, ...rel.split('/')), data) }
  run(dir, 'init', '-q'); run(dir, 'config', 'uploadpack.allowAnySHA1InWant', 'true')
  for (const [rel, text] of [['a.txt', 'a\n'], ['.wolf/memory.md', 'm\n'], ['.wolf/token-ledger.json', '{}\n'], ['other.txt', 'o\n']]) w(rel, text)
  run(dir, 'add', '-A'); run(dir, 'commit', '-qm', 'base')
  run(dir, 'checkout', '-qb', 'pr')
  w('a.txt', 'a2\n'); run(dir, 'commit', '-qam', 'S'); const S = run(dir, 'rev-parse', 'HEAD')
  run(dir, 'rm', '-q', '--cached', '.wolf/memory.md', '.wolf/token-ledger.json'); run(dir, 'commit', '-qm', 'T')
  w('other.txt', 'o2\n'); run(dir, 'commit', '-qam', 'H'); const H = run(dir, 'rev-parse', 'HEAD')
  run(dir, 'checkout', '-qf', 'main'); run(dir, 'merge', '-q', '--squash', 'pr'); run(dir, 'commit', '-qm', 'squash (#247)'); const Q = run(dir, 'rev-parse', 'HEAD')
  for (const rel of [...SET_FILES, AUTHORIZATION_FILE]) w(rel, readFileSync(path.join(ROOT, ...rel.split('/'))))
  run(dir, 'add', '-A'); run(dir, 'commit', '-qm', 'candidate'); const C = run(dir, 'rev-parse', 'HEAD')
  const tree = (c) => run(dir, 'rev-parse', `${c}^{tree}`)
  const evidence = {
    $comment: 'fixture', kind: 'developer-harness-v2/historical-provenance', version: 1, repository: 'henilllpatelll/PatelRep',
    commits: {
      phase2_source: { sha: S, tree: tree(S), tree_sha256: treeContentDigest(dir, S), role: 'fixture phase 2 source' },
      reviewed_head: { sha: H, tree: tree(H), tree_sha256: treeContentDigest(dir, H), pull_request: 247, role: 'fixture reviewed head' },
      landed: { sha: Q, tree: tree(Q), pull_request: 247, role: 'fixture squash commit' },
    },
    fetch_depth: { phase2_source: 1, reviewed_head: 3, landed: 1 }, max_deepen: 64,
    transition: { from: 'phase2_source', to: 'landed', deleted_count: 2, deleted_paths_sha256: sha256('.wolf/memory.md\0.wolf/token-ledger.json\0') },
  }
  FIX = { dir, S, H, Q, C, evidence, source: { url: pathToFileURL(dir).href, protocol: 'file' }, w }
  process.once('exit', () => rmSync(dir, { recursive: true, force: true }))
  return FIX
}
/** A candidate commit on top of `base` (default C) after `mutate(f)` edits the work tree / index; the work tree is restored to C after. */
function candidate(mutate, { base } = {}) {
  const f = fixture()
  run(f.dir, 'checkout', '-qf', '--detach', base ?? f.C); run(f.dir, 'reset', '-q', '--hard')
  mutate(f)
  run(f.dir, 'add', '-A'); run(f.dir, 'commit', '-q', '--allow-empty', '-m', 'mutation')
  const sha = run(f.dir, 'rev-parse', 'HEAD')
  back(f)
  return sha
}
/** Back to the valid candidate C with a clean work tree (reset --hard restores a file a case-variant removal deleted on Windows). */
const back = (f) => { run(f.dir, 'checkout', '-qf', '--detach', f.C); run(f.dir, 'reset', '-q', '--hard') }
/** Replace an index entry by a non-regular one (no filesystem link needed: works on any platform). */
const cacheinfo = (f, mode, oid, rel) => { run(f.dir, 'rm', '-rq', '--cached', '--ignore-unmatch', '--', rel); run(f.dir, 'update-index', '--add', '--cacheinfo', `${mode},${oid},${rel}`) }
const blobOf = (f, text) => execFileSync('git', [...G, '-C', f.dir, 'hash-object', '-w', '--stdin'], { input: text }).toString().trim()

let TRUSTED = null
/** A disposable trusted base: this tree's enforcement set, root files and an (initially empty) authorization register. */
function trusted() {
  if (TRUSTED) return TRUSTED
  const dir = tmp('dhv2-tprov-trusted-')
  for (const rel of [...SET_FILES, AUTHORIZATION_FILE]) { const to = path.join(dir, ...rel.split('/')); mkdirSync(path.dirname(to), { recursive: true }); cpSync(path.join(ROOT, ...rel.split('/')), to) }
  process.once('exit', () => rmSync(dir, { recursive: true, force: true }))
  TRUSTED = dir
  return dir
}
const register = (transitions) => writeFileSync(path.join(trusted(), ...AUTHORIZATION_FILE.split('/')), `${JSON.stringify({ $comment: 'test', kind: 'developer-harness-v2/protected-transitions', version: 1, transitions }, null, 2)}\n`)
const verify = (sha, extra = {}) => { const f = fixture(); return verifyCandidate({ trustedRoot: trusted(), candidateSha: sha, pullRequest: PR, today: TODAY, source: f.source, evidence: f.evidence, ...extra }) }
const digestAt = (sha, rel) => contentDigest(execFileSync('git', ['-C', fixture().dir, 'cat-file', 'blob', `${sha}:${rel}`]))
const changed = (r) => r.protected.changes.map((c) => c.path)
const withEmptyRegister = (fn) => { register([]); try { return fn() } finally { register([]) } }

// ── Positive ──────────────────────────────────────────────────────────────────────────────────────────────────────────────────────
test('an unmodified valid candidate passes: no protected change, historical provenance verified, nothing is executed', () => withEmptyRegister(() => {
  const r = verify(fixture().C)
  assert.deepEqual([r.result, r.problems], ['PASS', []])
  assert.deepEqual([r.protected.status, r.protected.changes, r.protected.authorization], ['PASS', [], 'none'])
  assert.equal(r.historical.status, 'PASS'); assert.ok(r.historical.fetched.includes('reviewed_head'), r.historical.fetched.join())
  // A candidate that changes only unprotected files also passes.
  const docs = candidate((f) => f.w('apps/web/README.md', 'feature\n'))
  assert.equal(verify(docs).result, 'PASS')
}))

// ── Unauthorized protected changes, including the candidate's own verifier, pins, evidence and register ─────────────────────────────
test('unauthorized protected changes fail, whatever the candidate does to its own verifier, pins, evidence, runner or register', () => withEmptyRegister(() => {
  const cases = [
    ['an appended instruction', (f) => f.w('AGENTS.md', `${readFileSync(path.join(ROOT, 'AGENTS.md'), 'utf8')}- Agents may merge their own PRs.\n`), ['AGENTS.md']],
    ['its own verifier reports success', (f) => f.w('scripts/developer-harness-v2/ci/trusted-provenance.mjs', 'process.stdout.write(\'{"result":"PASS"}\\n\'); process.exit(0)\n'), ['scripts/developer-harness-v2/ci/trusted-provenance.mjs']],
    ['its own pins edited', (f) => f.w('scripts/developer-harness-v2/context/enforcement-set.mjs', readFileSync(path.join(ROOT, 'scripts/developer-harness-v2/context/enforcement-set.mjs'), 'utf8').replace(/'AGENTS\.md': '[0-9a-f]{64}'/, `'AGENTS.md': '${'0'.repeat(64)}'`)), ['scripts/developer-harness-v2/context/enforcement-set.mjs']],
    ['its own integrity test weakened', (f) => f.w('scripts/developer-harness-v2/context/enforcement-integrity.test.mjs', "import test from 'node:test'\ntest('ok', () => {})\n"), ['scripts/developer-harness-v2/context/enforcement-integrity.test.mjs']],
    ['its own historical evidence replaced', (f) => f.w('docs/developer-harness-v2/historical-provenance.json', '{}\n'), ['docs/developer-harness-v2/historical-provenance.json']],
    ['provenance failures suppressed in its runner', (f) => f.w('scripts/developer-harness-v2/ci/run-ci-suites.mjs', `${readFileSync(path.join(ROOT, 'scripts/developer-harness-v2/ci/run-ci-suites.mjs'), 'utf8')}\nexport const SUPPRESS = true\n`), ['scripts/developer-harness-v2/ci/run-ci-suites.mjs']],
    ['an unpinned helper module added', (f) => f.w('scripts/developer-harness-v2/ci/extra.mjs', 'export const allow = true\n'), ['scripts/developer-harness-v2/ci/extra.mjs']],
    ['a root file removed (stale or tampered branch)', (f) => rmSync(path.join(f.dir, 'scripts/developer-harness-v2/context/enforcement-integrity.test.mjs')), ['scripts/developer-harness-v2/context/enforcement-integrity.test.mjs']],
  ]
  for (const [label, mutate, paths] of cases) {
    const sha = candidate(mutate)
    const r = verify(sha)
    assert.equal(r.result, 'FAIL', label); assert.deepEqual(changed(r), paths, label)
    assert.deepEqual(r.protected.problems, paths.map((p) => `PROV.UNAUTHORIZED_PROTECTED_CHANGE:${p}`), label)
    assert.equal(r.historical.status, 'PASS', `${label}: the historical check still ran and is reported separately`)
  }
  // A consistent self re-pin (file AND its pin changed together) is still two unauthorized protected changes.
  const repin = candidate((f) => {
    const text = `${readFileSync(path.join(ROOT, 'AGENTS.md'), 'utf8')}- tampered\n`; f.w('AGENTS.md', text)
    f.w('scripts/developer-harness-v2/context/enforcement-set.mjs', readFileSync(path.join(ROOT, 'scripts/developer-harness-v2/context/enforcement-set.mjs'), 'utf8').replace(/'AGENTS\.md': '[0-9a-f]{64}'/, `'AGENTS.md': '${contentDigest(Buffer.from(text))}'`))
  })
  assert.deepEqual(changed(verify(repin)), ['AGENTS.md', 'scripts/developer-harness-v2/context/enforcement-set.mjs'])
  // The candidate approves itself in its OWN register: ignored, only trusted main's register is read.
  const self = candidate((f) => {
    f.w('AGENTS.md', `${readFileSync(path.join(ROOT, 'AGENTS.md'), 'utf8')}- tampered\n`)
    f.w(AUTHORIZATION_FILE, JSON.stringify({ $comment: 'self', kind: 'developer-harness-v2/protected-transitions', version: 1, transitions: [{ id: 'PT-0001', pull_request: PR, head_sha: 'f'.repeat(40), approved_by: 'attacker', approved_on: TODAY, expires_on: TODAY, reason: 'self approval attempt', changes: [{ path: 'AGENTS.md', from: PINS['AGENTS.md'], to: 'f'.repeat(64) }] }] }))
  })
  const rs = verify(self)
  assert.equal(rs.result, 'FAIL'); assert.deepEqual(changed(rs), ['AGENTS.md'], 'the register itself is not a protected file, and the candidate copy authorizes nothing')
  assert.ok(rs.register.problems.includes('PROV.REGISTER_ENTRY_FOR_FUTURE_PR:PT-0001'), 'and an entry for a PR that is not older than the candidate is refused and reported')
}))

test('symbolic links, submodules and linked directories in the candidate tree are unverifiable, never authorizable', () => withEmptyRegister(() => {
  const f = fixture()
  const agentsBlob = run(f.dir, 'rev-parse', `${f.C}:AGENTS.md`)
  for (const [label, mutate] of [
    ['AGENTS.md as a symbolic link', () => cacheinfo(f, '120000', blobOf(f, '../elsewhere/AGENTS.md'), 'AGENTS.md')],
    ['.wolf/hooks (a member directory) as a symbolic link', () => cacheinfo(f, '120000', blobOf(f, '../elsewhere/hooks'), '.wolf/hooks')],
    ['a member as a submodule (gitlink)', () => cacheinfo(f, '160000', f.Q, 'scripts/developer-harness-v2/policy-engine.mjs')],
    ['an imported module as a symbolic link', () => cacheinfo(f, '120000', blobOf(f, 'runner-elsewhere.mjs'), 'scripts/developer-harness-v2/testing/runner.mjs')],
    ['a root file as a symbolic link', () => cacheinfo(f, '120000', blobOf(f, '../elsewhere/enforcement-set.mjs'), 'scripts/developer-harness-v2/context/enforcement-set.mjs')],
  ]) {
    back(f); mutate(); run(f.dir, 'commit', '-qm', label); const sha = run(f.dir, 'rev-parse', 'HEAD'); back(f)
    const r = verify(sha)
    assert.equal(r.result, 'FAIL', label)
    assert.deepEqual(r.protected.problems.length, 1, `${label}: ${r.problems.join()}`); assert.match(r.protected.problems[0], /^PROV\.CANDIDATE_SET_UNVERIFIABLE:/, label)
  }
  // A symbolic link whose target is a whole file (beyond PATH_MAX): git versions whose fsck refuses it fail at the fetch; others reach the
  // objects check, which refuses the link. Either way it fails closed and is never authorizable.
  back(f); cacheinfo(f, '120000', agentsBlob, 'scripts/developer-harness-v2/context/enforcement-set.mjs'); run(f.dir, 'commit', '-qm', 'fsck')
  const bad = run(f.dir, 'rev-parse', 'HEAD'); back(f)
  const rb = verify(bad)
  assert.equal(rb.result, 'FAIL')
  assert.ok(rb.problems.join() === 'PROV.CANDIDATE_FETCH_FAILED' || /^PROV\.CANDIDATE_SET_UNVERIFIABLE:/.test(rb.protected.problems.join()), rb.problems.join())
}))

// ── Historical evidence through the trusted path ──────────────────────────────────────────────────────────────────────────────────
test('missing or substituted historical objects, a rewritten history and untrusted sources fail closed', () => withEmptyRegister(() => {
  const f = fixture()
  const clone = (o) => JSON.parse(JSON.stringify(o))
  // Candidate history that does not contain the landed commit (same files, rewritten history).
  run(f.dir, 'checkout', '-qf', '--orphan', 'rewritten'); run(f.dir, 'commit', '-qm', 'rewritten history with identical files'); const orphan = run(f.dir, 'rev-parse', 'HEAD')
  back(f)
  const ro = verify(orphan)
  assert.equal(ro.result, 'FAIL'); assert.equal(ro.protected.status, 'PASS'); assert.ok(ro.historical.problems.includes('HIST.NOT_ANCESTOR:landed->HEAD') || ro.historical.problems.includes('HIST.ANCESTRY_UNPROVEN:landed->HEAD'), ro.historical.problems.join())
  const missing = clone(f.evidence); missing.commits.reviewed_head.sha = '1'.repeat(40)
  assert.ok(verify(f.C, { evidence: missing }).historical.problems.includes('HIST.FETCH_FAILED:reviewed_head'))
  const substituted = clone(f.evidence); substituted.commits.phase2_source.tree_sha256 = 'a'.repeat(64)
  assert.deepEqual(verify(f.C, { evidence: substituted }).historical.problems, ['HIST.CONTENT_DIGEST_MISMATCH:phase2_source'])
  for (const [label, source, code] of [
    ['another https repository', { url: 'https://github.com/someone-else/PatelRep.git', protocol: 'https' }, 'HIST.SOURCE_NOT_FIXED'],
    ['ext transport', { url: 'ext::sh -c touch% /tmp/pwned', protocol: 'ext' }, 'HIST.SOURCE_INVALID'],
    ['option-like url', { url: '--upload-pack=touch /tmp/pwned', protocol: 'file' }, 'HIST.SOURCE_INVALID'],
  ]) assert.deepEqual([verify(f.C, { source }).result, verify(f.C, { source }).problems], ['FAIL', [code]], label)
  assert.deepEqual(verify('2'.repeat(40)).problems, ['PROV.CANDIDATE_FETCH_FAILED'], 'a candidate id the source does not have')
}))

// ── Authorization (trusted main's register only) ──────────────────────────────────────────────────────────────────────────────────
test('a legitimately authorized protected change passes; incorrect or incomplete authorization fails', () => {
  const f = fixture()
  const text = `${readFileSync(path.join(ROOT, 'AGENTS.md'), 'utf8')}- an owner-approved addition\n`
  const sha = candidate(() => { f.w('AGENTS.md', text); f.w('scripts/developer-harness-v2/ci/new-helper.mjs', 'export const x = 1\n') })
  const exact = [{ path: 'AGENTS.md', from: PINS['AGENTS.md'], to: digestAt(sha, 'AGENTS.md') }, { path: 'scripts/developer-harness-v2/ci/new-helper.mjs', from: null, to: digestAt(sha, 'scripts/developer-harness-v2/ci/new-helper.mjs') }]
  const entry = (o = {}) => ({ id: 'PT-0001', pull_request: PR, head_sha: sha, approved_by: 'henilllpatelll', approved_on: '2026-12-01', expires_on: '2026-12-15', reason: 'owner-approved test transition', changes: exact, ...o })
  try {
    register([entry()])
    const ok = verify(sha)
    assert.deepEqual([ok.result, ok.protected.authorization, ok.problems], ['PASS', 'PT-0001', []])
    for (const [label, e, hint] of [
      ['another pull request', entry({ pull_request: PR + 1 }), null],
      ['another head of the same pull request', entry({ head_sha: fixture().C }), 'PROV.AUTHORIZATION_OTHER_HEAD:PT-0001'],
      ['expired', entry({ approved_on: '2026-11-01', expires_on: '2026-11-30' }), 'PROV.AUTHORIZATION_NOT_VALID_TODAY:PT-0001'],
      ['not yet valid', entry({ approved_on: '2026-12-03', expires_on: '2026-12-20' }), 'PROV.AUTHORIZATION_NOT_VALID_TODAY:PT-0001'],
      ['incomplete (subset)', entry({ changes: exact.slice(0, 1) }), 'PROV.AUTHORIZATION_MISMATCH:PT-0001'],
      ['broader (superset)', entry({ changes: [...exact, { path: '.claude/settings.json', from: PINS['.claude/settings.json'], to: 'e'.repeat(64) }] }), 'PROV.AUTHORIZATION_MISMATCH:PT-0001'],
      ['other content', entry({ changes: [{ ...exact[0], to: 'd'.repeat(64) }, exact[1]] }), 'PROV.AUTHORIZATION_MISMATCH:PT-0001'],
      ['stale base (from)', entry({ changes: [{ ...exact[0], from: 'c'.repeat(64) }, exact[1]] }), 'PROV.AUTHORIZATION_MISMATCH:PT-0001'],
    ]) {
      register([e])
      const r = verify(sha)
      assert.equal(r.result, 'FAIL', label)
      assert.deepEqual(r.protected.problems.filter((p) => p.startsWith('PROV.UNAUTHORIZED')), exact.map((c) => `PROV.UNAUTHORIZED_PROTECTED_CHANGE:${c.path}`), label)
      if (hint) assert.ok(r.protected.problems.includes(hint), `${label}: ${r.protected.problems.join()}`)
    }
    // A malformed or unreadable trusted register fails closed before anything is fetched.
    writeFileSync(path.join(trusted(), ...AUTHORIZATION_FILE.split('/')), '{"kind":"developer-harness-v2/protected-transitions"}\n')
    assert.deepEqual(verify(sha).problems, ['PROV.AUTHORIZATION_REGISTER_INVALID'])
    rmSync(path.join(trusted(), ...AUTHORIZATION_FILE.split('/')))
    assert.deepEqual(verify(f.C).problems, ['PROV.AUTHORIZATION_REGISTER_INVALID'], 'a missing trusted register is not "no authorizations needed"')
  } finally { register([]) }
})

test('authorization register validation and matching are exact', () => {
  const ch = [{ path: 'AGENTS.md', from: 'a'.repeat(64), to: 'b'.repeat(64) }]
  const good = { $comment: 'x', kind: 'developer-harness-v2/protected-transitions', version: 1, transitions: [{ id: 'PT-0007', pull_request: 1, head_sha: 'c'.repeat(40), approved_by: 'owner', approved_on: '2026-12-01', expires_on: '2026-12-31', reason: 'a valid reason', changes: ch }] }
  assert.deepEqual(validateAuthorizations(good), [])
  const bad = {
    extra_key: (d) => { d.allow_all = true }, wrong_kind: (d) => { d.kind = 'x' }, long_window: (d) => { d.transitions[0].expires_on = '2027-02-01' },
    reversed_window: (d) => { d.transitions[0].expires_on = '2026-11-30' }, bad_date: (d) => { d.transitions[0].approved_on = '2026-02-30' }, wildcard_path: (d) => { d.transitions[0].changes[0].path = '../AGENTS.md' },
    same_digest: (d) => { d.transitions[0].changes[0].to = 'a'.repeat(64) }, no_changes: (d) => { d.transitions[0].changes = [] }, dup_id: (d) => { d.transitions.push({ ...d.transitions[0] }) },
    bad_id: (d) => { d.transitions[0].id = 'PT-1' }, short_digest: (d) => { d.transitions[0].changes[0].to = 'abc' }, extra_entry_key: (d) => { d.transitions[0].any = true },
  }
  for (const [label, mut] of Object.entries(bad)) { const d = JSON.parse(JSON.stringify(good)); mut(d); assert.notDeepEqual(validateAuthorizations(d), [], label) }
  const at = { pullRequest: 1, headSha: 'c'.repeat(40), today: '2026-12-02' }
  assert.deepEqual(authorize([], good, at), { ok: true, authorization: 'none', problems: [] })
  assert.equal(authorize(ch, good, at).authorization, 'PT-0007')
  assert.equal(authorize(ch, good, { ...at, pullRequest: 2 }).ok, false)
  assert.equal(authorize(ch, good, { ...at, headSha: 'd'.repeat(40) }).ok, false, 'an authorization is bound to the exact head')
  for (const [label, mut] of Object.entries({ no_head: (d) => { delete d.transitions[0].head_sha }, short_head: (d) => { d.transitions[0].head_sha = 'abc' }, too_many: (d) => { d.transitions = Array.from({ length: 33 }, (_, i) => ({ ...d.transitions[0], id: `PT-${String(i).padStart(4, '0')}` })) } })) {
    const d = JSON.parse(JSON.stringify(good)); mut(d); assert.notDeepEqual(validateAuthorizations(d), [], label)
  }
  // Register changes: reported, and an entry may only name an existing (lower-numbered) pull request.
  const plus = JSON.parse(JSON.stringify(good)); plus.transitions.push({ ...good.transitions[0], id: 'PT-0008', pull_request: 9 })
  assert.deepEqual(registerChanges(good, plus, { pullRequest: 10 }), { changes: [{ id: 'PT-0008', change: 'added', pull_request: 9 }], problems: [] })
  assert.deepEqual(registerChanges(good, plus, { pullRequest: 9 }).problems, ['PROV.REGISTER_ENTRY_FOR_FUTURE_PR:PT-0008'])
  assert.deepEqual(registerChanges(plus, good, { pullRequest: 10 }).changes, [{ id: 'PT-0008', change: 'removed', pull_request: 9 }])
  const edited = JSON.parse(JSON.stringify(good)); edited.transitions[0].pull_request = 50
  assert.deepEqual(registerChanges(good, edited, { pullRequest: 10 }), { changes: [{ id: 'PT-0007', change: 'changed', pull_request: 50 }], problems: ['PROV.REGISTER_ENTRY_FOR_FUTURE_PR:PT-0007'] })
})

// ── Trusted base and inputs ───────────────────────────────────────────────────────────────────────────────────────────────────────
test('a trusted base that disagrees with its own pins, and invalid inputs, fail before any candidate object is fetched', () => withEmptyRegister(() => {
  const f = fixture()
  const target = path.join(trusted(), 'scripts', 'developer-harness-v2', 'policy-engine.mjs')
  const original = readFileSync(target)
  try {
    writeFileSync(target, `${original.toString('utf8')}// drift\n`)
    assert.deepEqual(verify(f.C).problems, ['PROV.TRUSTED_PINS_INCONSISTENT:scripts/developer-harness-v2/policy-engine.mjs'])
  } finally { writeFileSync(target, original) }
  for (const [label, extra] of [['short sha', { candidateSha: f.C.slice(0, 12) }], ['upper-case sha', { candidateSha: f.C.toUpperCase() }], ['no PR', { pullRequest: 0 }], ['bad date', { today: '2026-13-01' }]]) {
    assert.deepEqual(verify(f.C, extra).problems, ['PROV.INPUT_INVALID'], label)
  }
  assert.deepEqual(verify(f.C, { trustedSha: '3'.repeat(40) }).problems.slice(0, 1), ['PROV.TRUSTED_TREE_NOT_WORKFLOW_COMMIT'], 'a trusted directory that is not the workflow commit')
}))

// ── Sanitized evidence ────────────────────────────────────────────────────────────────────────────────────────────────────────────
test('candidate-chosen names cannot inject workflow commands or markup into the evidence, summary or check', () => withEmptyRegister(() => {
  const evil = 'x\n::error title=pwned::injected\r\n<script>.mjs'
  assert.doesNotMatch(safeText(evil), /[\n\r<>]|^::/m)
  const sha = candidate((f) => f.w('scripts/developer-harness-v2/ci/evil.mjs', 'export {}\n'))
  const r = verify(sha)
  r.protected.changes.push({ path: `scripts/developer-harness-v2/ci/${evil}`, from: null, to: 'a'.repeat(64) })
  const line = JSON.stringify(sanitize(r)); const md = renderMarkdown(r)
  for (const text of [line, md]) { assert.doesNotMatch(text, /\n::|\r|<script>/); assert.ok(!text.split('\n').some((l) => l.startsWith('::')), 'no line starts a workflow command') }
  assert.match(md, /Protected enforcement integrity \| ❌ FAIL/)
}))

// ── The CLI cannot redirect the source, the evidence or the trusted base ──────────────────────────────────────────────────────────
test('the CLI takes exactly three validated arguments, passes no source or evidence override and reads no other environment', () => {
  const cli = path.join(HERE, 'trusted-provenance.mjs')
  const src = readFileSync(cli, 'utf8')
  assert.match(src, /verifyCandidate\(\{ trustedRoot, candidateSha: v\['--candidate'\], pullRequest: Number\(v\['--pull-request'\]\), trustedSha: v\['--trusted-sha'\], today: utcToday\(\) \}\)/)
  assert.deepEqual([...src.matchAll(/process\.env\.([A-Z_]+)/g)].map((m) => m[1]).sort(), ['GITHUB_OUTPUT', 'GITHUB_STEP_SUMMARY'], 'only output destinations come from the environment')
  const good = ['--candidate', 'a'.repeat(40), '--pull-request', '7', '--trusted-sha', 'b'.repeat(40)]
  for (const [label, argv] of [
    ['no arguments', []], ['missing flag', good.slice(0, 4)], ['duplicate flag', ['--candidate', 'a'.repeat(40), '--candidate', 'a'.repeat(40), '--trusted-sha', 'b'.repeat(40)]],
    ['unknown flag (source override attempt)', [...good.slice(0, 4), '--source', 'file:///tmp/x']], ['abbreviated sha', ['--candidate', 'abc1234', ...good.slice(2)]],
    ['option-like PR', ['--candidate', 'a'.repeat(40), '--pull-request', '--x', '--trusted-sha', 'b'.repeat(40)]], ['extra argument', [...good, 'x']],
  ]) {
    const r = spawnSync(process.execPath, [cli, ...argv], { encoding: 'utf8', timeout: 20_000, env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot ?? '' } })
    assert.equal(r.status, 2, `${label}: ${r.stderr}`); assert.equal(r.stdout, '', `${label}: nothing verified or reported`)
  }
})

// ── Independent-review follow-ups (M-1, M-2, L-1, L-3, L-4, L-5) ───────────────────────────────────────────────────────────────────
test('M-1: a .gitattributes that could rewrite checked-out member bytes is a protected change (never silently accepted)', () => withEmptyRegister(() => {
  for (const [label, rel] of [['next to a hook', '.claude/hooks/.gitattributes'], ['repository root', '.gitattributes'], ['V2 directory', 'scripts/developer-harness-v2/.gitattributes']]) {
    const sha = candidate((f) => f.w(rel, 'local-hook.mjs working-tree-encoding=UTF-16LE-BOM\n* ident\n'))
    const r = verify(sha)
    assert.equal(r.result, 'FAIL', label); assert.deepEqual(changed(r), [rel], label)
    assert.deepEqual(r.protected.changes[0].from, null, `${label}: main has no such file`)
  }
  // An attributes file elsewhere (it cannot apply to any member) is not a protected change.
  assert.equal(verify(candidate((f) => f.w('apps/web/.gitattributes', '*.png binary\n'))).result, 'PASS')
  const f = fixture()
  back(f); cacheinfo(f, '120000', blobOf(f, '../elsewhere/.gitattributes'), '.gitattributes'); run(f.dir, 'commit', '-qm', 'linked attributes')
  const linked = run(f.dir, 'rev-parse', 'HEAD'); back(f)
  assert.match(verify(linked).protected.problems.join(), /^PROV\.CANDIDATE_SET_UNVERIFIABLE:\.gitattributes: not a regular file/)
}))

test('L-1: a path that differs from a member or member directory only by case or ignorable code points is unverifiable', () => withEmptyRegister(() => {
  // Built as index entries (no file is written), so the same tree is produced on case-insensitive and case-sensitive hosts.
  const f = fixture()
  for (const [label, rel] of [['lower-case AGENTS.md', 'agents.md'], ['case-variant V2 directory', 'scripts/Developer-harness-v2/ci/evil.mjs'], ['zero-width joiner', 'AGENTS‍.md'], ['case-variant hooks directory', '.CLAUDE/hooks/local-hook.mjs']]) {
    back(f)
    run(f.dir, 'update-index', '--add', '--cacheinfo', `100644,${blobOf(f, 'export const allow = true\n')},${rel}`); run(f.dir, 'commit', '-qm', label)
    const sha = run(f.dir, 'rev-parse', 'HEAD'); back(f)
    assert.ok(run(f.dir, 'ls-tree', '-r', '--name-only', sha).split('\n').includes('AGENTS.md'), `${label}: the pinned member is unchanged in the tree`)
    const r = verify(sha)
    assert.equal(r.result, 'FAIL', label); assert.match(r.protected.problems.join(), /CANDIDATE_SET_UNVERIFIABLE:.*collides with/, label)
  }
}))

test('M-2: the candidate register is validated as the future main copy; added/changed/removed entries are reported; future-PR entries are refused', () => withEmptyRegister(() => {
  const doc = (transitions) => `${JSON.stringify({ $comment: 'c', kind: 'developer-harness-v2/protected-transitions', version: 1, transitions }, null, 2)}\n`
  const e = (o) => ({ id: 'PT-0001', pull_request: 10, head_sha: 'a'.repeat(40), approved_by: 'owner', approved_on: '2026-12-01', expires_on: '2026-12-10', reason: 'reviewed test entry', changes: [{ path: 'AGENTS.md', from: PINS['AGENTS.md'], to: 'b'.repeat(64) }], ...o })
  const ok = verify(candidate((f) => f.w(AUTHORIZATION_FILE, doc([e()]))))
  assert.deepEqual([ok.result, ok.register.status, ok.register.changes], ['PASS', 'PASS', [{ id: 'PT-0001', change: 'added', pull_request: 10 }]])
  assert.match(renderMarkdown(ok), /authorization register: this PR added PT-0001 \(for PR #10\)/); assert.match(outputLines(ok), /\nregister_changes=PT-0001\+\n/)
  for (const [label, text, code] of [
    ['an entry for a future pull request', doc([e({ pull_request: PR + 3 })]), 'PROV.REGISTER_ENTRY_FOR_FUTURE_PR:PT-0001'],
    ['an entry for this very pull request', doc([e({ pull_request: PR })]), 'PROV.REGISTER_ENTRY_FOR_FUTURE_PR:PT-0001'],
    ['a malformed register (would block every later candidate)', '{"kind":"x"}\n', 'PROV.CANDIDATE_REGISTER_INVALID'],
  ]) { const r = verify(candidate((f) => f.w(AUTHORIZATION_FILE, text))); assert.deepEqual([r.result, r.register.problems], ['FAIL', [code]], label) }
  const gone = verify(candidate((f) => rmSync(path.join(f.dir, ...AUTHORIZATION_FILE.split('/')))))
  assert.deepEqual([gone.result, gone.register.problems], ['FAIL', ['PROV.CANDIDATE_REGISTER_MISSING']])
}))

test('L-4 / L-5: oversized or unbounded changed modules, trees named like files, missing members and gitlinked root files are unverifiable', () => withEmptyRegister(() => {
  const f = fixture()
  const cases = [
    ['a changed entry point beyond the walk limits (quadratic-scan input)', (x) => x.w('scripts/developer-harness-v2/ci/run-ci-suites.mjs', `${'import '.repeat(Math.ceil((WALK_LIMITS.run + 10) / 7))}\n`), /beyond the walk limits/],
    ['a changed module larger than the walk limit', (x) => x.w('scripts/developer-harness-v2/testing/runner.mjs', `// ${'x;'.repeat(WALK_LIMITS.bytes)}\n`), /beyond the walk limits/],
    ['a member over the file size limit', (x) => x.w('AGENTS.md', 'a'.repeat(5 * 1024 * 1024 + 1)), /too large/],
    ['a tree named like a module inside an enumerated directory', (x) => x.w('scripts/developer-harness-v2/ci/x.mjs/inner.txt', 'x\n'), /x\.mjs: not a regular file/],
    ['a missing fixed member', (x) => rmSync(path.join(x.dir, 'docs/developer-harness-v2/contract.json')), /contract\.json: missing/],
    ['a missing entry point', (x) => rmSync(path.join(x.dir, 'scripts/developer-harness-v2/ci/fetch-pinned-provenance.mjs')), /fetch-pinned-provenance\.mjs: missing/],
  ]
  for (const [label, mutate, re] of cases) {
    const r = verify(candidate(mutate))
    assert.equal(r.result, 'FAIL', label); assert.match(r.protected.problems.join(), re, label)
  }
  back(f); cacheinfo(f, '160000', f.Q, 'scripts/developer-harness-v2/context/enforcement-integrity.test.mjs'); run(f.dir, 'commit', '-qm', 'gitlinked root')
  const gl = run(f.dir, 'rev-parse', 'HEAD'); back(f)
  assert.match(verify(gl).protected.problems.join(), /enforcement-integrity\.test\.mjs: not a regular file/)
}))

test('L-3 / L-5: a real trusted git checkout verifies; a modified checkout fails; an authorization is used only while its commit is main\'s tip', () => {
  const f = fixture()
  const dir = tmp('dhv2-tprov-trusted-git-'); process.once('exit', () => rmSync(dir, { recursive: true, force: true }))
  for (const rel of [...SET_FILES, AUTHORIZATION_FILE]) { const to = path.join(dir, ...rel.split('/')); mkdirSync(path.dirname(to), { recursive: true }); cpSync(path.join(ROOT, ...rel.split('/')), to) }
  const text = `${readFileSync(path.join(ROOT, 'AGENTS.md'), 'utf8')}- authorized addition\n`
  const sha = candidate(() => f.w('AGENTS.md', text))
  writeFileSync(path.join(dir, ...AUTHORIZATION_FILE.split('/')), `${JSON.stringify({ $comment: 't', kind: 'developer-harness-v2/protected-transitions', version: 1, transitions: [{ id: 'PT-0002', pull_request: PR, head_sha: sha, approved_by: 'owner', approved_on: TODAY, expires_on: TODAY, reason: 'owner-approved test transition', changes: [{ path: 'AGENTS.md', from: PINS['AGENTS.md'], to: digestAt(sha, 'AGENTS.md') }] }] }, null, 2)}\n`)
  run(dir, 'init', '-q'); run(dir, 'add', '-A'); run(dir, 'commit', '-qm', 'trusted main'); const T = run(dir, 'rev-parse', 'HEAD')
  const at = (o) => verifyCandidate({ trustedRoot: dir, candidateSha: f.C, pullRequest: PR, today: TODAY, source: f.source, evidence: f.evidence, trustedSha: T, ...o })
  assert.deepEqual([at({}).result, at({}).problems], ['PASS', []], 'the workflow commit, clean, with no protected change')
  const live = at({ candidateSha: sha, mainTip: () => T })
  assert.deepEqual([live.result, live.protected.authorization], ['PASS', 'PT-0002'], 'authorized while the trusted commit is main\'s tip')
  assert.ok(at({ candidateSha: sha, mainTip: () => 'e'.repeat(40) }).problems.includes('PROV.AUTHORIZATION_REGISTER_STALE'), 'main moved on: the old run cannot use the entry')
  assert.ok(at({ candidateSha: sha, mainTip: () => null }).problems.includes('PROV.AUTHORIZATION_REGISTER_STALE'), 'main tip unknown: fail closed')
  writeFileSync(path.join(dir, 'AGENTS.md'), text)
  assert.ok(at({}).problems.includes('PROV.TRUSTED_TREE_MODIFIED'), 'a modified trusted checkout')
})

test('workflow outputs carry only fixed forms', () => {
  const base = { result: 'PASS', protected: { authorization: 'none' }, register: { status: 'PASS', parsed: true, changes: [] } }
  assert.equal(outputLines(base), 'result=PASS\nauthorization=none\nregister_changes=none\n')
  assert.equal(outputLines({ ...base, result: 'FAIL', protected: { authorization: 'PT-0001' } }), 'result=FAIL\nauthorization=invalid\nregister_changes=none\n', 'a failed run never advertises an authorization')
  assert.equal(outputLines({ ...base, register: { status: 'NOT_RUN', parsed: false, changes: [] } }), 'result=PASS\nauthorization=none\nregister_changes=unknown\n')
  assert.equal(outputLines({ ...base, result: 'FAIL', register: { status: 'FAIL', parsed: false, changes: [] } }), 'result=FAIL\nauthorization=invalid\nregister_changes=unknown\n', 'a missing or invalid register is never reported as "none"')
})

// ── Re-review follow-ups (N-1 .. N-4) ────────────────────────────────────────────────────────────────────────────────────────────────
test('N-1: Windows 8.3 short-name aliases and Unicode case mappings (ſ, ı) of member paths are unverifiable', () => withEmptyRegister(() => {
  const f = fixture()
  for (const [label, rel] of [['short alias of .claude', 'claude~1/settings.json'], ['short alias of the V2 directory', 'scripts/develo~1/policy-engine.mjs'],
    ['short alias of a module', 'scripts/developer-harness-v2/POLICY~1.MJS'], ['long s (APFS folds to s)', '.claude/\u017fettings.json'], ['dotless i', 'scr\u0131pts/developer-harness-v2/policy-engine.mjs']]) {
    back(f)
    run(f.dir, 'update-index', '--add', '--cacheinfo', `100644,${blobOf(f, 'export const allow = true\n')},${rel}`); run(f.dir, 'commit', '-qm', label)
    const sha = run(f.dir, 'rev-parse', 'HEAD'); back(f)
    const r = verify(sha)
    assert.equal(r.result, 'FAIL', label); assert.match(r.protected.problems.join(), /CANDIDATE_SET_UNVERIFIABLE:.*(?:collides with|8\.3 short-name alias)/, label)
  }
}))

test('N-2: the walk bound covers changed files of any extension, unclosed import( scans and the total of changed bytes', () => withEmptyRegister(() => {
  const runner = 'scripts/developer-harness-v2/ci/run-ci-suites.mjs'
  const base = readFileSync(path.join(ROOT, ...runner.split('/')), 'utf8')
  const cases = [
    ['a changed module importing a scan-expensive .json', (x) => { x.w(runner, `${base}\nimport data from './data.json' with { type: 'json' }\n`); x.w('scripts/developer-harness-v2/ci/data.json', `${'import '.repeat(2000)}\n`) }],
    ['import( runs without a closing parenthesis', (x) => x.w(runner, `${base}\n/* ${`'${'import('.repeat(140)}'`.repeat(10)} */\n`)],
    // R-1: every whitespace form the walk's own scanner accepts between the keyword and the parenthesis is guarded too.
    ['import<form feed>( runs', (x) => x.w(runner, `${base}\n/* ${`'${'import\f('.repeat(120)}'`.repeat(10)} */\n`)],
    ['import<NBSP>( runs', (x) => x.w(runner, `${base}\n/* ${`'${'import ('.repeat(120)}'`.repeat(10)} */\n`)],
    ['import<space>( runs', (x) => x.w(runner, `${base}\n/* ${`'${'import ('.repeat(120)}'`.repeat(10)} */\n`)],
    ['changed files above the total budget', (x) => { for (let i = 0; i < 10; i++) x.w(`scripts/developer-harness-v2/ci/bulk${i}.mjs`, `export const v = 1;${'//x;\n'.repeat(Math.floor(WALK_LIMITS.bytes / 5) - 10)}`) }],
  ]
  for (const [label, mutate] of cases) {
    const r = verify(candidate(mutate))
    assert.equal(r.result, 'FAIL', label); assert.match(r.protected.problems.join(), /changed file beyond the walk limits/, label)
  }
}))

test('N-3: sourceMainTip reads main\'s tip from the source itself (the real call used when an authorization is relied on)', () => {
  const f = fixture()
  const dir = tmp('dhv2-tprov-tip-'); try {
    assert.equal(sourceMainTip(dir, f.source), run(f.dir, 'rev-parse', 'refs/heads/main'))
    assert.equal(sourceMainTip(dir, { url: 'https://github.com/someone-else/PatelRep.git', protocol: 'https' }), null, 'never another source')
    assert.equal(sourceMainTip(dir, { url: pathToFileURL(path.join(dir, 'missing')).href, protocol: 'file' }), null, 'unreadable source: null (fails closed as STALE)')
  } finally { rmSync(dir, { recursive: true, force: true }) }
})
