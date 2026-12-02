// Developer Harness V2 — DH-03 (Phase C follow-up, Option A): content-bound carry-forward of a protected-change authorization.
//
// An authorization in trusted main's register names the ORIGINALLY REVIEWED commit X of a pull request. Main's ruleset requires a
// branch to be up to date before it merges, so the pull request can only merge after main (which by then holds the authorization) is
// merged into it, and that changes its head. This module proves, from git objects alone, that an updated head H is exactly "X merged
// with the trusted main commit T" and nothing else:
//   * T and X are ancestors of H, and the first-parent path from H back to X consists ONLY of two-parent merges whose second parent is
//     main history (an ancestor of T): "merge main into the branch", nothing else. A rebase, an extra commit (even an empty one or a
//     commit and its revert, which leave the tree unchanged) or an octopus merge is refused, and every intermediate update merge M must
//     itself have exactly the tree merge(X, M's main parent), so no unreviewed commit or content reaches main's history;
//   * X and T have exactly one merge base B, and B is proved exact although the history is fetched with a bounded depth: every shallow
//     boundary commit must be an ancestor of B, so no hidden commit can be a better (or a second) merge base;
//   * H's COMPLETE tree (every path, mode and byte) equals `git merge-tree --write-tree --merge-base=B X T`, computed in a private bare
//     repository with an empty attribute source (no merge drivers, no union/binary/text attributes from any tree, and neither the system
//     attributes file nor the user's global one: core.attributesFile points at a path that never exists) and no system, global or
//     repository merge configuration. Nothing is checked out and no candidate code runs.
// A conflict, an extra change, a missing object, an ambiguous or unavailable ancestry, a git failure or an unsupported git refuses.
import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { git } from './historical-provenance.mjs'

/** git's well-known empty tree: used as the ONLY attribute source of the merge computation. */
export const EMPTY_TREE = '4b825dc642cb6eb9a060e54bf8d69288fbee4904'
/** Bounded history: each step fetches the candidate and trusted main with this --depth; beyond the last, ancestry is unavailable. */
export const CARRY_FORWARD_DEPTHS = Object.freeze([64, 256, 1024])
const SHA1 = /^[0-9a-f]{40}$/
/** --attr-source and merge-tree --merge-base need git 2.40; 2.42 is required so attr.tree is honoured too (belt and braces). */
const MIN_GIT = [2, 42]
/** At most this many "merge main into the branch" updates between the reviewed commit and the candidate. */
export const MAX_UPDATE_MERGES = 32
const out = (r) => String(r.stdout ?? '').trim()
const run = (repo, args) => git(repo, args, { isolated: true })
const hasCommit = (repo, sha) => run(repo, ['cat-file', '-e', `${sha}^{commit}`]).status === 0

/** True when this git supports every option the merge computation pins (an older git fails closed instead of merging differently). */
export function gitSupported(repo) {
  const m = /^git version (\d+)\.(\d+)/.exec(out(run(repo, ['version'])))
  return !!m && (Number(m[1]) > MIN_GIT[0] || (Number(m[1]) === MIN_GIT[0] && Number(m[2]) >= MIN_GIT[1]))
}
/** true / false, or null on a git error (never guessed). */
function isAncestor(repo, a, b) {
  const r = run(repo, ['merge-base', '--is-ancestor', a, b])
  return r.status === 0 ? true : r.status === 1 ? false : null
}
/** The repository's shallow boundary commits (its own `shallow` file: this module creates the bare repository itself). */
function shallowCommits(repo) {
  const file = path.join(repo, 'shallow')
  return existsSync(file) ? readFileSync(file, 'utf8').split('\n').filter(Boolean) : []
}
/** The merge tree of X and T over base B, computed with no attributes, drivers or configuration from anywhere; { tree } or { problem }. */
export function cleanMergeTree(repo, base, reviewed, trusted) {
  // The user's global attributes file ($XDG_CONFIG_HOME/git/attributes) is read unless core.attributesFile is set: point it at a path
  // inside this private repository that is never created.
  const r = run(repo, ['-c', `attr.tree=${EMPTY_TREE}`, '-c', `core.attributesFile=${path.join(repo, 'no-attributes-here')}`, `--attr-source=${EMPTY_TREE}`, 'merge-tree', '--write-tree', '-z', '--no-messages', `--merge-base=${base}`, reviewed, trusted])
  if (r.status === 1) return { problem: 'PROV.CARRY_FORWARD_CONFLICT' }
  const tree = String(r.stdout ?? '').split(/[\0\n]/)[0]
  return r.status === 0 && SHA1.test(tree) ? { tree } : { problem: 'PROV.CARRY_FORWARD_GIT_ERROR' }
}

/**
 * The first-parent path from the candidate back to the reviewed commit: every commit on it must be a merge with exactly two parents whose
 * second parent is an ancestor of trusted main. { merges: [{ commit, main }] } when it holds, otherwise { code, final } (final: false =
 * may be hidden by the bounded history, so the caller deepens).
 */
function updateMergesOnly(repo, { candidate, trusted, reviewed }, shallow) {
  const no = (code, final = true) => ({ code, final })
  const merges = []
  let c = candidate
  for (let i = 0; i < MAX_UPDATE_MERGES; i++) {
    const r = run(repo, ['rev-list', '--parents', '-n', '1', c])
    const ids = out(r).split(' ')
    if (r.status !== 0 || ids[0] !== c || !ids.every((s) => SHA1.test(s))) return no('PROV.CARRY_FORWARD_GIT_ERROR')
    if (ids.length === 1 && shallow.has(c)) return no('PROV.CARRY_FORWARD_NOT_AN_UPDATE_MERGE', false)
    if (ids.length !== 3) return no('PROV.CARRY_FORWARD_NOT_AN_UPDATE_MERGE')
    const fromMain = isAncestor(repo, ids[2], trusted)
    if (fromMain === null) return no('PROV.CARRY_FORWARD_GIT_ERROR')
    if (!fromMain) return no('PROV.CARRY_FORWARD_NOT_AN_UPDATE_MERGE', false)
    merges.push({ commit: c, main: ids[2] })
    c = ids[1]
    if (c === reviewed) return { merges }
  }
  return no('PROV.CARRY_FORWARD_NOT_AN_UPDATE_MERGE')
}
/**
 * The single merge base of X and a main commit, proved exact under the bounded history (every shallow boundary commit must be its
 * ancestor, so no hidden commit can be a better or second base): { base } or { code, final }.
 */
function provenBase(repo, reviewed, main, shallow) {
  const no = (code, final = true) => ({ code, final })
  const mb = run(repo, ['merge-base', '--all', reviewed, main])
  if (mb.status !== 0 && mb.status !== 1) return no('PROV.CARRY_FORWARD_GIT_ERROR')
  const bases = out(mb).split('\n').filter(Boolean)
  if (bases.length === 0) return no('PROV.CARRY_FORWARD_NO_MERGE_BASE', false)
  if (bases.length > 1 || !SHA1.test(bases[0])) return no('PROV.CARRY_FORWARD_AMBIGUOUS_MERGE_BASE', false)
  const anc = run(repo, ['rev-list', bases[0]])
  if (anc.status !== 0) return no('PROV.CARRY_FORWARD_GIT_ERROR')
  const ancestors = new Set(out(anc).split('\n'))
  if ([...shallow].some((s) => !ancestors.has(s))) return no('PROV.CARRY_FORWARD_MERGE_BASE_UNPROVEN', false)
  return { base: bases[0] }
}

/**
 * One reviewed commit X against the fetched objects: { ok, final, problems, reviewed?, merge_base?, tree? }. `final: false` means the
 * bounded history may be too shallow to decide (the caller deepens); every other refusal is final.
 */
export function evaluateCarryForward(repo, { candidate, trusted, reviewed }) {
  const no = (code, final = true) => ({ ok: false, final, problems: [code] })
  // Hash cycle: trusted main holds the authorization naming X, so X can never contain trusted main. It must be merged in first.
  if (reviewed === candidate) return no('PROV.CARRY_FORWARD_NOT_CURRENT_WITH_MAIN')
  const current = isAncestor(repo, trusted, candidate)
  if (current === null) return no('PROV.CARRY_FORWARD_GIT_ERROR')
  if (!current) return no('PROV.CARRY_FORWARD_NOT_CURRENT_WITH_MAIN', false)
  // Absent from the fetched objects = not (yet) visible in the candidate's bounded history: the same refusal as "not an ancestor".
  if (!hasCommit(repo, reviewed)) return no('PROV.CARRY_FORWARD_REVIEWED_NOT_ANCESTOR', false)
  const contains = isAncestor(repo, reviewed, candidate)
  if (contains === null) return no('PROV.CARRY_FORWARD_GIT_ERROR')
  if (!contains) return no('PROV.CARRY_FORWARD_REVIEWED_NOT_ANCESTOR', false)
  const shallow = new Set(shallowCommits(repo))
  const history = updateMergesOnly(repo, { candidate, trusted, reviewed }, shallow)
  if (history.code) return no(history.code, history.final)
  // Every intermediate update merge M must itself be exactly merge(X, M's main parent): an unreviewed change in an intermediate tree
  // (later merged away) would otherwise reach main's history even though the final tree is correct.
  for (const m of history.merges) {
    if (m.commit === candidate && m.main === trusted) continue // checked below against trusted main
    const b = provenBase(repo, reviewed, m.main, shallow)
    if (b.code) return no(b.code, b.final)
    const mt = cleanMergeTree(repo, b.base, reviewed, m.main)
    if (mt.problem) return no(mt.problem)
    if (out(run(repo, ['rev-parse', '--verify', `${m.commit}^{tree}`])) !== mt.tree) return no('PROV.CARRY_FORWARD_TREE_MISMATCH')
  }
  const proven = provenBase(repo, reviewed, trusted, shallow)
  if (proven.code) return no(proven.code, proven.final)
  const base = proven.base
  const merged = cleanMergeTree(repo, base, reviewed, trusted)
  if (merged.problem) return no(merged.problem)
  const actual = out(run(repo, ['rev-parse', '--verify', `${candidate}^{tree}`]))
  if (!SHA1.test(actual)) return no('PROV.CARRY_FORWARD_GIT_ERROR')
  if (actual !== merged.tree) return no('PROV.CARRY_FORWARD_TREE_MISMATCH')
  return { ok: true, final: true, problems: [], reviewed, merge_base: base, tree: merged.tree }
}

/**
 * Prove that `candidate` is the clean merge of one of the `reviewed` commits with `trusted` main. `fetchAt(depth)` fetches the candidate
 * and trusted main into `repo` with that --depth (hardened; returns problems). Deepens only while some reviewed commit is undecided.
 * Returns { ok, reviewed, merge_base, tree } or { ok: false, problems } (each problem suffixed with the reviewed commit it concerns).
 */
export function proveCarryForward(repo, { candidate, trusted, reviewed }, fetchAt, depths = CARRY_FORWARD_DEPTHS) {
  if (![candidate, trusted, ...reviewed].every((s) => SHA1.test(String(s))) || reviewed.length === 0) return { ok: false, problems: ['PROV.CARRY_FORWARD_INPUT_INVALID'] }
  if (!gitSupported(repo)) return { ok: false, problems: ['PROV.CARRY_FORWARD_GIT_UNSUPPORTED'] }
  let problems = []
  for (const depth of depths) {
    const fetched = fetchAt(depth)
    if (fetched.length) return { ok: false, problems: fetched }
    if (!hasCommit(repo, candidate) || !hasCommit(repo, trusted)) return { ok: false, problems: ['PROV.CARRY_FORWARD_OBJECTS_MISSING'] }
    problems = []
    let undecided = false
    for (const x of reviewed) {
      const e = evaluateCarryForward(repo, { candidate, trusted, reviewed: x })
      if (e.ok) return e
      problems.push(...e.problems.map((p) => `${p}:${x}`))
      undecided ||= !e.final
    }
    if (!undecided) break
  }
  return { ok: false, problems }
}
