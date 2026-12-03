// Developer Harness V2 — DH-03 follow-up (Option A): content-bound carry-forward of protected-change authorizations.
// Offline: synthetic git repositories in temp directories, fetched over file:// only. Two layers:
//   * the carry-forward proof itself (ci/carry-forward.mjs) on small hand-built histories: exact merge base under a bounded shallow
//     history, deepening, conflicts, candidate-controlled attributes, extra changes, rebases, missing objects;
//   * the complete authorization lifecycle through the real verifier (verifyCandidate) under main's STRICT "up to date" rule:
//     reviewed commit X -> authorization merged into main T -> PR updated to H = merge(X, T) -> H verified -> human merge.
// Run: node --test scripts/developer-harness-v2/ci/carry-forward.test.mjs
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { pathToFileURL } from 'node:url'
import { PINS } from '../context/enforcement-set.mjs'
import { CARRY_FORWARD_DEPTHS, EMPTY_TREE, cleanMergeTree, proveCarryForward } from './carry-forward.mjs'
import { G, PR, ROOT, TODAY, back, candidate, digestAt, fixture, register, registerText, run, tmp, verify } from './provenance-fixtures.mjs'
import { AUTHORIZATION_FILE, carryForwardRepository, entryDigest, outputLines, renderMarkdown, verifyCandidate } from './trusted-provenance.mjs'

const isAncestor = (dir, a, b) => spawnSync('git', ['-C', dir, 'merge-base', '--is-ancestor', a, b]).status === 0

// ── Layer 1: the proof on hand-built histories ──────────────────────────────────────────────────────────────────────────────────────
/** A small standalone repository; `write(rel, text)` + `commit(msg)` build history; `src` is its file:// source. */
function repo() {
  const dir = tmp('dhv2-cf-src-'); process.once('exit', () => rmSync(dir, { recursive: true, force: true }))
  run(dir, 'init', '-q'); run(dir, 'config', 'uploadpack.allowAnySHA1InWant', 'true')
  const write = (rel, text) => { mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true }); writeFileSync(path.join(dir, rel), text) }
  const commit = (msg) => { run(dir, 'add', '-A'); run(dir, 'commit', '-q', '--allow-empty', '-m', msg); return run(dir, 'rev-parse', 'HEAD') }
  return { dir, write, commit, src: { url: pathToFileURL(dir).href, protocol: 'file' } }
}
/** Prove in a fresh bare repository; `depths` bounded; returns { result, depthsFetched }. */
function prove(r, { candidate: h, trusted: t, reviewed }, depths = [64]) {
  const cf = tmp('dhv2-cf-bare-')
  try {
    const seen = []
    const repoState = carryForwardRepository(cf, r.src, [h, t])
    assert.deepEqual(repoState.problems, [])
    const result = proveCarryForward(cf, { candidate: h, trusted: t, reviewed }, (d) => { seen.push(d); return repoState.fetchAt(d) }, depths)
    return { result, seen }
  } finally { rmSync(cf, { recursive: true, force: true }) }
}
/** merge `theirs` into the branch at `ours` (normal update procedure); optional resolver for conflicts; returns the merge commit. */
function mergeInto(r, ours, theirs, resolve) {
  run(r.dir, 'checkout', '-qf', '--detach', ours)
  const m = spawnSync('git', [...G, '-C', r.dir, 'merge', '-q', '--no-ff', '--no-edit', theirs], { encoding: 'utf8' })
  if (m.status !== 0) { assert.ok(resolve, `unexpected conflict: ${m.stdout}${m.stderr}`); resolve(); run(r.dir, 'add', '-A'); run(r.dir, 'commit', '-q', '--no-edit') }
  return run(r.dir, 'rev-parse', 'HEAD')
}

test('a clean update merge is proved exactly; extra edits, evil merges, rebases and the unchanged reviewed commit are refused', () => {
  const r = repo()
  r.write('a.txt', 'a\n'); const B = r.commit('base')
  run(r.dir, 'checkout', '-qb', 'pr'); r.write('protected.mjs', 'export const v = 2\n'); const X = r.commit('X: reviewed change')
  run(r.dir, 'checkout', '-qf', 'main'); r.write('register.json', '{"authorizes":"X"}\n'); r.write('main.txt', 'main moved on\n'); const T = r.commit('T: authorization')
  const H = mergeInto(r, X, T)
  const ok = prove(r, { candidate: H, trusted: T, reviewed: [X] }).result
  assert.deepEqual([ok.ok, ok.reviewed, ok.merge_base, ok.tree], [true, X, B, run(r.dir, 'rev-parse', `${H}^{tree}`)])
  run(r.dir, 'checkout', '-qf', '--detach', H); r.write('extra.txt', 'unreviewed\n'); const extra = r.commit('extra push after the update')
  run(r.dir, 'checkout', '-qf', '--detach', X); spawnSync('git', [...G, '-C', r.dir, 'merge', '-q', '--no-commit', '--no-ff', T]); r.write('protected.mjs', 'export const v = 3\n'); const evil = r.commit('evil merge')
  run(r.dir, 'checkout', '-qf', '--detach', T); run(r.dir, 'cherry-pick', X); const rebased = run(r.dir, 'rev-parse', 'HEAD')
  // Pushes that leave the tree EXACTLY merge(X, T) but add unreviewed commits to the history (L2): an empty commit, a commit and its
  // revert, an octopus merge with a discarded parent, a merge of a non-main branch with its content discarded.
  run(r.dir, 'checkout', '-qf', '--detach', H); const empty = r.commit('empty commit after the update')
  run(r.dir, 'checkout', '-qf', '--detach', H); r.write('x.txt', 'x\n'); r.commit('add'); run(r.dir, 'revert', '--no-edit', 'HEAD'); const reverted = run(r.dir, 'rev-parse', 'HEAD')
  run(r.dir, 'checkout', '-qb', 'side-feature', B); r.write('side.txt', 'unreviewed\n'); const S = r.commit('unreviewed side commit')
  const octopus = run(r.dir, 'commit-tree', `${H}^{tree}`, '-p', X, '-p', T, '-p', S, '-m', 'octopus')
  run(r.dir, 'checkout', '-qf', '--detach', H); run(r.dir, 'merge', '-q', '--no-ff', '-s', 'ours', '--no-edit', S); const oursMerge = run(r.dir, 'rev-parse', 'HEAD')
  for (const [label, h] of [['empty commit', empty], ['commit and revert', reverted], ['octopus merge', octopus], ['non-main branch merged with -s ours', oursMerge]]) {
    assert.equal(run(r.dir, 'rev-parse', `${h}^{tree}`), run(r.dir, 'rev-parse', `${H}^{tree}`), `${label}: the tree is unchanged`)
    assert.deepEqual(prove(r, { candidate: h, trusted: T, reviewed: [X] }).result.problems, [`PROV.CARRY_FORWARD_NOT_AN_UPDATE_MERGE:${X}`], label)
  }
  for (const [label, h, code] of [['extra commit', extra, 'PROV.CARRY_FORWARD_NOT_AN_UPDATE_MERGE'], ['evil merge', evil, 'PROV.CARRY_FORWARD_TREE_MISMATCH'],
    ['rebase (X not in history)', rebased, 'PROV.CARRY_FORWARD_REVIEWED_NOT_ANCESTOR'], ['the reviewed commit itself (behind main)', X, 'PROV.CARRY_FORWARD_NOT_CURRENT_WITH_MAIN']]) {
    const p = prove(r, { candidate: h, trusted: T, reviewed: [X] }).result
    assert.deepEqual([p.ok, p.problems], [false, [`${code}:${X}`]], label)
  }
  // Another reviewed commit, or an earlier one with more pushed after it, never carries forward.
  run(r.dir, 'checkout', '-qf', '--detach', B); r.write('protected.mjs', 'export const v = 2\n'); r.write('other.txt', 'x\n'); const other = r.commit('another commit')
  assert.deepEqual(prove(r, { candidate: H, trusted: T, reviewed: [other] }).result.problems, [`PROV.CARRY_FORWARD_REVIEWED_NOT_ANCESTOR:${other}`])
  run(r.dir, 'checkout', '-qf', '--detach', X); r.write('more.txt', 'more\n'); const X1 = r.commit('pushed after review')
  assert.deepEqual(prove(r, { candidate: mergeInto(r, X1, T), trusted: T, reviewed: [X] }).result.problems, [`PROV.CARRY_FORWARD_NOT_AN_UPDATE_MERGE:${X}`])
  // A further main update: merge main again; the tree must equal merge(X, T2).
  run(r.dir, 'checkout', '-qf', 'main'); r.write('main2.txt', 'second main change\n'); const T2 = r.commit('T2')
  const H2 = mergeInto(r, H, T2)
  assert.equal(prove(r, { candidate: H2, trusted: T2, reviewed: [X] }).result.ok, true)
  assert.deepEqual(prove(r, { candidate: H, trusted: T2, reviewed: [X] }).result.problems, [`PROV.CARRY_FORWARD_NOT_CURRENT_WITH_MAIN:${X}`], 'not updated: behind main')
})

test('every intermediate update merge must itself be exactly merge(X, its main parent): content smuggled through history is refused', () => {
  const r = repo()
  r.write('a.txt', 'a\n'); r.commit('base')
  run(r.dir, 'checkout', '-qb', 'pr'); r.write('protected.mjs', 'export const v = 2\n'); const X = r.commit('X')
  run(r.dir, 'checkout', '-qf', 'main'); r.write('old.txt', 'older main change\n'); const O = r.commit('O: main before the authorization')
  r.write('register.json', '{"authorizes":"X"}\n'); const T = r.commit('T')
  // Legitimate: two successive "merge main" updates (O, then T).
  const ok = mergeInto(r, mergeInto(r, X, O), T)
  assert.equal(prove(r, { candidate: ok, trusted: T, reviewed: [X] }).result.ok, true, 'two clean update merges pass')
  // Smuggled: M1 = merge(X, O) plus an unreviewed file, M2 = merge(M1, T) with that file removed again: the final tree is exact.
  run(r.dir, 'checkout', '-qf', '--detach', X); spawnSync('git', [...G, '-C', r.dir, 'merge', '-q', '--no-commit', '--no-ff', O]); r.write('smuggled.txt', 'unreviewed\n'); const M1 = r.commit('M1 with an unreviewed file')
  run(r.dir, 'checkout', '-qf', '--detach', M1); spawnSync('git', [...G, '-C', r.dir, 'merge', '-q', '--no-commit', '--no-ff', T]); run(r.dir, 'rm', '-q', 'smuggled.txt'); const M2 = r.commit('M2 drops it again')
  assert.equal(run(r.dir, 'rev-parse', `${M2}^{tree}`), run(r.dir, 'rev-parse', `${ok}^{tree}`), 'the final tree is exactly merge(X, T)')
  assert.deepEqual(prove(r, { candidate: M2, trusted: T, reviewed: [X] }).result.problems, [`PROV.CARRY_FORWARD_TREE_MISMATCH:${X}`])
})

test('conflicts refuse, including ones a candidate-controlled merge=union attribute resolves silently on a developer checkout', () => {
  const r = repo()
  r.write('list.txt', 'a\n'); r.write('.gitattributes', 'list.txt merge=union\n'); const B = r.commit('base with a union attribute')
  run(r.dir, 'checkout', '-qb', 'pr'); r.write('list.txt', 'a\nx\n'); const X = r.commit('X')
  run(r.dir, 'checkout', '-qf', 'main'); r.write('list.txt', 'a\nm\n'); const T = r.commit('T')
  const H = mergeInto(r, X, T) // the work tree's attributes make this merge "clean" locally
  assert.match(readFileSync(path.join(r.dir, 'list.txt'), 'utf8'), /x[\s\S]*m|m[\s\S]*x/)
  assert.deepEqual(prove(r, { candidate: H, trusted: T, reviewed: [X] }).result.problems, [`PROV.CARRY_FORWARD_CONFLICT:${X}`])
  // Even with the bare repository's HEAD pointing at a tree that carries the attribute (git < 2.46 reads attributes from HEAD in a
  // bare repository), the pinned empty attribute source keeps the merge attribute-free.
  const cf = tmp('dhv2-cf-head-')
  try {
    const st = carryForwardRepository(cf, r.src, [H, T]); assert.deepEqual(st.fetchAt(64), [])
    execFileSync('git', ['-C', cf, 'update-ref', 'refs/heads/x', X]); execFileSync('git', ['-C', cf, 'symbolic-ref', 'HEAD', 'refs/heads/x'])
    assert.deepEqual(cleanMergeTree(cf, B, X, T), { problem: 'PROV.CARRY_FORWARD_CONFLICT' })
    // L1: the runner's global attributes file ($XDG_CONFIG_HOME/git/attributes, read unless core.attributesFile is set) is ignored too.
    const xdg = tmp('dhv2-cf-xdg-'); mkdirSync(path.join(xdg, 'git')); writeFileSync(path.join(xdg, 'git', 'attributes'), '* merge=union\n')
    const saved = { XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME, HOME: process.env.HOME }
    try {
      process.env.XDG_CONFIG_HOME = xdg; process.env.HOME = xdg
      const control = spawnSync('git', ['-C', cf, '-c', `attr.tree=${EMPTY_TREE}`, 'merge-tree', '--write-tree', `--merge-base=${B}`, X, T], { env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: path.join(xdg, 'none') } })
      assert.equal(control.status, 0, 'control: without core.attributesFile the global union attribute resolves the conflict')
      assert.deepEqual(cleanMergeTree(cf, B, X, T), { problem: 'PROV.CARRY_FORWARD_CONFLICT' })
    } finally {
      for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v }
      rmSync(xdg, { recursive: true, force: true })
    }
  } finally { rmSync(cf, { recursive: true, force: true }) }
  // An ordinary textual conflict resolved by hand is refused as well.
  const r2 = repo()
  r2.write('f.txt', 'base\n'); r2.commit('base')
  run(r2.dir, 'checkout', '-qb', 'pr'); r2.write('f.txt', 'pr side\n'); const X2 = r2.commit('X')
  run(r2.dir, 'checkout', '-qf', 'main'); r2.write('f.txt', 'main side\n'); const T2 = r2.commit('T')
  const H2 = mergeInto(r2, X2, T2, () => r2.write('f.txt', 'resolved\n'))
  assert.deepEqual(prove(r2, { candidate: H2, trusted: T2, reviewed: [X2] }).result.problems, [`PROV.CARRY_FORWARD_CONFLICT:${X2}`])
  assert.equal(EMPTY_TREE, '4b825dc642cb6eb9a060e54bf8d69288fbee4904')
})

test('the merge base is exact under a bounded shallow history: undecided depths deepen, never guess', () => {
  // A (root) -> B on main; a long side branch from A merged into main after B; X branches from B. merge-base(X, T) = B, but at a small
  // depth the side branch's boundary commits are not ancestors of B: a hidden commit could be a better base, so the proof deepens.
  const r = repo()
  r.write('a.txt', 'a\n'); const A = r.commit('A')
  r.write('b.txt', 'b\n'); const B = r.commit('B')
  run(r.dir, 'checkout', '-qb', 'side', A); for (let i = 1; i <= 6; i++) { r.write(`side${i}.txt`, `${i}\n`); r.commit(`S${i}`) }
  run(r.dir, 'checkout', '-qf', 'main'); run(r.dir, 'merge', '-q', '--no-ff', '--no-edit', 'side'); r.write('reg.json', '{}\n'); const T = r.commit('T')
  run(r.dir, 'checkout', '-qb', 'pr', B); r.write('p.mjs', 'x\n'); const X = r.commit('X')
  const H = mergeInto(r, X, T)
  const shallow = prove(r, { candidate: H, trusted: T, reviewed: [X] }, [3])
  assert.equal(shallow.result.ok, false)
  assert.ok(shallow.result.problems.every((p) => /CARRY_FORWARD_(?:MERGE_BASE_UNPROVEN|NO_MERGE_BASE|AMBIGUOUS_MERGE_BASE|REVIEWED_NOT_ANCESTOR|NOT_CURRENT_WITH_MAIN):/.test(p)), shallow.result.problems.join())
  const deep = prove(r, { candidate: H, trusted: T, reviewed: [X] }, [3, 64])
  assert.deepEqual([deep.result.ok, deep.result.merge_base, deep.seen], [true, B, [3, 64]])
  // A criss-cross history has two merge bases: refused at every depth (never one picked arbitrarily).
  const c = repo()
  c.write('o.txt', 'o\n'); c.commit('O')
  run(c.dir, 'checkout', '-qb', 'p'); c.write('p.txt', 'p\n'); const P1 = c.commit('P1')
  run(c.dir, 'checkout', '-qf', 'main'); c.write('m.txt', 'm\n'); const M1 = c.commit('M1')
  run(c.dir, 'checkout', '-qf', 'p'); run(c.dir, 'merge', '-q', '--no-edit', M1); c.write('p2.txt', 'p2\n'); const Xc = c.commit('X')
  run(c.dir, 'checkout', '-qf', 'main'); run(c.dir, 'merge', '-q', '--no-edit', P1); c.write('m2.txt', 'm2\n'); const Tc = c.commit('T')
  const Hc = mergeInto(c, Xc, Tc)
  const amb = prove(c, { candidate: Hc, trusted: Tc, reviewed: [Xc] }, CARRY_FORWARD_DEPTHS)
  assert.deepEqual([amb.result.ok, amb.result.problems, amb.seen], [false, [`PROV.CARRY_FORWARD_AMBIGUOUS_MERGE_BASE:${Xc}`], [...CARRY_FORWARD_DEPTHS]])
})

test('fetch failures, missing objects and invalid inputs fail closed', () => {
  const r = repo()
  r.write('a.txt', 'a\n'); const A = r.commit('A')
  const cf = tmp('dhv2-cf-misc-')
  try {
    run(cf, 'init', '-q', '--bare')
    assert.deepEqual(proveCarryForward(cf, { candidate: A, trusted: A, reviewed: [A] }, () => ['PROV.CARRY_FORWARD_FETCH_FAILED']), { ok: false, problems: ['PROV.CARRY_FORWARD_FETCH_FAILED'] })
    assert.deepEqual(proveCarryForward(cf, { candidate: A, trusted: A, reviewed: [A] }, () => []), { ok: false, problems: ['PROV.CARRY_FORWARD_OBJECTS_MISSING'] })
    for (const bad of [{ candidate: 'abc', trusted: A, reviewed: [A] }, { candidate: A, trusted: A, reviewed: [] }, { candidate: A, trusted: A, reviewed: ['--upload-pack=x'] }]) {
      assert.deepEqual(proveCarryForward(cf, bad, () => []).problems, ['PROV.CARRY_FORWARD_INPUT_INVALID'])
    }
    assert.deepEqual(carryForwardRepository(tmp('dhv2-cf-src-'), { url: 'https://github.com/someone-else/PatelRep.git', protocol: 'https' }, [A]).problems, ['HIST.SOURCE_NOT_FIXED'])
    assert.deepEqual(carryForwardRepository(tmp('dhv2-cf-src-'), r.src, ['--depth=1']).problems, ['PROV.CARRY_FORWARD_INPUT_INVALID'])
    const st = carryForwardRepository(tmp('dhv2-cf-src-'), r.src, ['2'.repeat(40)])
    assert.deepEqual(st.fetchAt(64), ['PROV.CARRY_FORWARD_FETCH_FAILED'], 'a commit the source does not have')
  } finally { rmSync(cf, { recursive: true, force: true }) }
})

// ── Layer 2: the complete lifecycle through the verifier ─────────────────────────────────────────────────────────────────────────────
const AGENTS = () => readFileSync(path.join(ROOT, 'AGENTS.md'), 'utf8')
/** X: the originally reviewed implementation commit (a protected AGENTS.md change plus an ordinary file). */
const reviewed = (extra = () => {}, base) => candidate((x) => { x.w('AGENTS.md', `${AGENTS()}- an owner-approved addition\n`); x.w('apps/web/feature.txt', 'feature\n'); extra(x) }, base ? { base } : {})
const changesFor = (X) => [{ path: 'AGENTS.md', from: PINS['AGENTS.md'], to: digestAt(X, 'AGENTS.md') }]
const entryFor = (X, o = {}) => ({ id: 'PT-0001', pull_request: PR, head_sha: X, approved_by: 'henilllpatelll', approved_on: '2026-12-01', expires_on: '2026-12-15', reason: 'owner-approved protected change', changes: changesFor(X), ...o })
/** T: trusted main after the owner merged the authorization (its register bytes equal the trusted base's register). */
const mainWith = (transitions, extra = () => {}, base) => { register(transitions); return candidate((x) => { x.w(AUTHORIZATION_FILE, registerText(transitions)); extra(x) }, base ? { base } : {}) }
/** H: the PR updated by merging main into the branch (the supported procedure). */
function mergeMain(head, main, resolve) {
  const f = fixture()
  run(f.dir, 'checkout', '-qf', '--detach', head)
  const m = spawnSync('git', [...G, '-C', f.dir, 'merge', '-q', '--no-ff', '--no-edit', main], { encoding: 'utf8' })
  if (m.status !== 0) { assert.ok(resolve, `unexpected conflict: ${m.stdout}${m.stderr}`); resolve(f); run(f.dir, 'add', '-A'); run(f.dir, 'commit', '-q', '--no-edit') }
  const h = run(f.dir, 'rev-parse', 'HEAD'); back(f); return h
}
const check = (H, T, o = {}) => verify(H, { trustedCommit: T, ...o })
const unauthorized = (r) => r.protected.problems.includes('PROV.UNAUTHORIZED_PROTECTED_CHANGE:AGENTS.md')

test('lifecycle under the strict rule: authorize X, merge main into the PR, verify H, human merge; the approval loop is gone', () => {
  const f = fixture()
  const X = reviewed()
  const T = mainWith([entryFor(X)], (x) => x.w('apps/api/main-side.txt', 'main moved on\n'))
  // The old procedure: the reviewed head is BEHIND main once the authorization lands, and it can never be both current and authorized.
  assert.equal(isAncestor(f.dir, T, X), false, 'X is behind main (strict: not mergeable)')
  assert.equal(check(X, T).result, 'FAIL')
  // Option A: one authorization, one update, one verification.
  const H = mergeMain(X, T)
  assert.equal(isAncestor(f.dir, T, H), true, 'H is up to date with main (strict: mergeable)')
  const r = check(H, T, { carryForwardDepths: CARRY_FORWARD_DEPTHS })
  assert.deepEqual([r.result, r.problems, r.protected.authorization], ['PASS', [], 'PT-0001'])
  assert.deepEqual(r.protected.carry_forward, { reviewed: X, merge_base: f.C, tree: run(f.dir, 'rev-parse', `${H}^{tree}`) })
  assert.deepEqual(r.protected.entry, { id: 'PT-0001', head_sha: X, approved_on: '2026-12-01', expires_on: '2026-12-15', digest: entryDigest(entryFor(X)) })
  assert.match(outputLines(r), new RegExp(`\\nauthorized_head=${X}\\nauthorization_window=2026-12-01\\.\\.2026-12-15\\nauthorization_digest=${entryDigest(entryFor(X))}\\ncandidate=${H}\\n`))
  assert.match(renderMarkdown(r), /reviewed commit `[0-9a-f]{40}` merged with trusted main/)
  // Human merge (merge commit, as GitHub does for an up-to-date head): main's new tree is H's tree; the register survives unchanged.
  run(f.dir, 'checkout', '-qf', '--detach', T); run(f.dir, 'merge', '-q', '--no-ff', '--no-edit', H); const M = run(f.dir, 'rev-parse', 'HEAD'); back(f)
  assert.equal(run(f.dir, 'rev-parse', `${M}^{tree}`), run(f.dir, 'rev-parse', `${H}^{tree}`))
  assert.equal(run(f.dir, 'show', `${M}:${AUTHORIZATION_FILE}`), registerText([entryFor(X)]).trim())
  // A further legitimate main update: merge main again and re-run; the authorization still binds to X.
  const T2 = mainWith([entryFor(X)], (x) => x.w('apps/api/second.txt', 'second main change\n'), T)
  assert.ok(check(H, T2).protected.problems.includes(`PROV.CARRY_FORWARD_NOT_CURRENT_WITH_MAIN:${X}`), 'not updated: refused (and strict blocks the merge anyway)')
  assert.equal(check(mergeMain(H, T2), T2).result, 'PASS')
  // Main adds another authorization (register changed on main): the PR inherits it by merging main.
  const other = { ...entryFor(X), id: 'PT-0002', pull_request: 100, reason: 'another owner-approved change' }
  const T3 = mainWith([entryFor(X), other], () => {}, T2)
  assert.equal(check(mergeMain(mergeMain(H, T2), T3), T3).result, 'PASS')
})

test('additional unreviewed edits, wrong reviewed commits, other PRs, wrong digests, revoked or expired entries all fail', () => {
  const X = reviewed()
  const T = mainWith([entryFor(X)])
  const H = mergeMain(X, T)
  const extra = candidate((x) => x.w('apps/web/extra.txt', 'not reviewed\n'), { base: H })
  const r1 = check(extra, T)
  assert.ok(unauthorized(r1) && r1.protected.problems.includes(`PROV.CARRY_FORWARD_NOT_AN_UPDATE_MERGE:${X}`), r1.protected.problems.join())
  const moreProtected = candidate((x) => x.w('AGENTS.md', `${AGENTS()}- an owner-approved addition\n- and an unreviewed one\n`), { base: H })
  assert.ok(check(moreProtected, T).protected.problems.includes('PROV.AUTHORIZATION_MISMATCH:PT-0001'), 'a different protected transition never reaches the proof')
  // The entry names another commit with the same protected change (not in H's history).
  const X0 = reviewed((x) => x.w('apps/web/feature.txt', 'other content\n'))
  const T0 = mainWith([entryFor(X0)])
  assert.ok(check(mergeMain(X, T0), T0).protected.problems.includes(`PROV.CARRY_FORWARD_REVIEWED_NOT_ANCESTOR:${X0}`))
  // The entry names an earlier commit; more was pushed after the review.
  register([entryFor(X)])
  const X1 = candidate((x) => x.w('apps/web/later.txt', 'pushed after review\n'), { base: X })
  assert.ok(check(mergeMain(X1, T), T).protected.problems.includes(`PROV.CARRY_FORWARD_NOT_AN_UPDATE_MERGE:${X}`))
  const otherPr = check(H, T, { pullRequest: PR + 1 })
  assert.ok(unauthorized(otherPr) && !otherPr.protected.problems.some((p) => p.includes('CARRY_FORWARD')), 'another PR cannot reuse the authorization')
  const Tbad = mainWith([entryFor(X, { changes: [{ ...changesFor(X)[0], to: 'd'.repeat(64) }] })])
  assert.ok(check(mergeMain(X, Tbad), Tbad).protected.problems.includes('PROV.AUTHORIZATION_MISMATCH:PT-0001'), 'incorrect protected transition digest')
  register([entryFor(X)])
  assert.ok(check(H, T, { today: '2026-12-16' }).protected.problems.includes('PROV.AUTHORIZATION_NOT_VALID_TODAY:PT-0001'), 'expired')
  // Revoked: the owner removes the entry on main (a new main commit); the updated PR is no longer authorized.
  const Trev = mainWith([], () => {}, T)
  const Hrev = mergeMain(H, Trev)
  assert.ok(unauthorized(check(Hrev, Trev)) && check(Hrev, Trev).result === 'FAIL', 'revoked')
})

test('register conflicts and unexpected register edits fail closed; a rebase or an unresolved conflict is refused', () => {
  const X = reviewed()
  const T = mainWith([entryFor(X)])
  // The implementation also edits the register: merging main conflicts textually; the hand resolution is not trusted main's register.
  const smuggled = { id: 'PT-0009', pull_request: 10, head_sha: 'e'.repeat(40), approved_by: 'attacker', approved_on: '2026-12-01', expires_on: '2026-12-15', reason: 'smuggled entry for an older PR', changes: [{ path: 'AGENTS.md', from: PINS['AGENTS.md'], to: 'b'.repeat(64) }] }
  const Xreg = reviewed((x) => x.w(AUTHORIZATION_FILE, registerText([smuggled])))
  const Treg = mainWith([entryFor(Xreg)])
  const Hreg = mergeMain(Xreg, Treg, (f) => f.w(AUTHORIZATION_FILE, registerText([entryFor(Xreg), smuggled])))
  assert.ok(check(Hreg, Treg).protected.problems.includes('PROV.AUTHORIZED_CANDIDATE_REGISTER_NOT_INHERITED'))
  // A register edit after the update (even one that only removes an entry) is refused for an authorized candidate.
  register([entryFor(X)])
  const H = mergeMain(X, T)
  const edited = candidate((x) => x.w(AUTHORIZATION_FILE, registerText([])), { base: H })
  assert.ok(check(edited, T).protected.problems.includes('PROV.AUTHORIZED_CANDIDATE_REGISTER_NOT_INHERITED'))
  // Rebase instead of merge: X is not in the candidate's history.
  const f = fixture()
  run(f.dir, 'checkout', '-qf', '--detach', T); run(f.dir, 'cherry-pick', X); const rebased = run(f.dir, 'rev-parse', 'HEAD'); back(f)
  assert.ok(check(rebased, T).protected.problems.includes(`PROV.CARRY_FORWARD_REVIEWED_NOT_ANCESTOR:${X}`))
  // A conflicting main change resolved by hand.
  const Xc = reviewed((x) => x.w('apps/web/shared.txt', 'pr side\n'))
  const Tc = mainWith([entryFor(Xc)], (x) => x.w('apps/web/shared.txt', 'main side\n'))
  const Hc = mergeMain(Xc, Tc, (fx) => fx.w('apps/web/shared.txt', 'resolved\n'))
  assert.ok(check(Hc, Tc).protected.problems.includes(`PROV.CARRY_FORWARD_CONFLICT:${Xc}`))
})

test('a real trusted git checkout: an authorization is used only while the trusted commit is main\'s tip', () => {
  const f = fixture()
  const X = reviewed()
  const T = mainWith([entryFor(X)])
  const H = mergeMain(X, T)
  const dir = tmp('dhv2-cf-trusted-git-'); process.once('exit', () => rmSync(dir, { recursive: true, force: true }))
  execFileSync('git', [...G, 'clone', '-q', '--no-checkout', f.dir, dir], { stdio: 'pipe' }); run(dir, 'checkout', '-q', '--detach', T)
  const at = (o) => verifyCandidate({ trustedRoot: dir, candidateSha: H, pullRequest: PR, today: TODAY, source: f.source, evidence: f.evidence, trustedSha: T, ...o })
  const live = at({ mainTip: () => T })
  assert.deepEqual([live.result, live.problems, live.protected.authorization], ['PASS', [], 'PT-0001'], 'authorized while the trusted commit is main\'s tip')
  assert.ok(at({ mainTip: () => 'e'.repeat(40) }).problems.includes('PROV.AUTHORIZATION_REGISTER_STALE'), 'main moved on: this run cannot use the entry')
  assert.ok(at({ mainTip: () => null }).problems.includes('PROV.AUTHORIZATION_REGISTER_STALE'), 'main tip unknown: fail closed')
  assert.equal(at({ candidateSha: X, mainTip: () => T }).result, 'FAIL', 'the reviewed commit itself is never authorized')
})
