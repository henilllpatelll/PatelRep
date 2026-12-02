// Developer Harness V2 — DH-03 (Phase C follow-up, Option A): content-bound carry-forward of a protected-change authorization.
//
// An authorization in trusted main's register names the ORIGINALLY REVIEWED commit X of a pull request. Main's ruleset requires a
// branch to be up to date before it merges, so the pull request can only merge after main (which by then holds the authorization) is
// merged into it, and that changes its head. This module proves, from git objects alone, that an updated head H is exactly "X merged
// with the trusted main commit T" and nothing else:
//   * T and X are ancestors of H (merge main into the branch; a rebase is not accepted: X must stay in H's history);
//   * X and T have exactly one merge base B, and B is proved exact although the history is fetched with a bounded depth: every shallow
//     boundary commit must be an ancestor of B, so no hidden commit can be a better (or a second) merge base;
//   * H's COMPLETE tree (every path, mode and byte) equals `git merge-tree --write-tree --merge-base=B X T`, computed in a private bare
//     repository with an empty attribute source (no merge drivers, no union/binary/text attributes from any tree, no system or global
//     attributes) and no system, global or repository merge configuration. Nothing is checked out and no candidate code runs.
// A conflict, an extra change, a missing object, an ambiguous or unavailable ancestry, a git failure or an unsupported git refuses.
import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { git } from './historical-provenance.mjs'

/** git's well-known empty tree: used as the ONLY attribute source of the merge computation. */
export const EMPTY_TREE = '4b825dc642cb6eb9a060e54bf8d69288fbee4904'
/** Bounded history: each step fetches the candidate and trusted main with this --depth; beyond the last, ancestry is unavailable. */
export const CARRY_FORWARD_DEPTHS = Object.freeze([64, 256, 1024])
const SHA1 = /^[0-9a-f]{40}$/
/** --attr-source and merge-tree --merge-base need git 2.40; attr.tree needs 2.42. */
const MIN_GIT = [2, 42]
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
  const r = run(repo, ['-c', `attr.tree=${EMPTY_TREE}`, `--attr-source=${EMPTY_TREE}`, 'merge-tree', '--write-tree', '-z', '--no-messages', `--merge-base=${base}`, reviewed, trusted])
  if (r.status === 1) return { problem: 'PROV.CARRY_FORWARD_CONFLICT' }
  const tree = String(r.stdout ?? '').split(/[\0\n]/)[0]
  return r.status === 0 && SHA1.test(tree) ? { tree } : { problem: 'PROV.CARRY_FORWARD_GIT_ERROR' }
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
  const mb = run(repo, ['merge-base', '--all', reviewed, trusted])
  if (mb.status !== 0 && mb.status !== 1) return no('PROV.CARRY_FORWARD_GIT_ERROR')
  const bases = out(mb).split('\n').filter(Boolean)
  if (bases.length === 0) return no('PROV.CARRY_FORWARD_NO_MERGE_BASE', false)
  if (bases.length > 1 || !SHA1.test(bases[0])) return no('PROV.CARRY_FORWARD_AMBIGUOUS_MERGE_BASE', false)
  const base = bases[0]
  // Exactness of B under a bounded history: a boundary commit that is not an ancestor of B could hide a better or second merge base.
  const anc = run(repo, ['rev-list', base])
  if (anc.status !== 0) return no('PROV.CARRY_FORWARD_GIT_ERROR')
  const ancestors = new Set(out(anc).split('\n'))
  if (shallowCommits(repo).some((s) => !ancestors.has(s))) return no('PROV.CARRY_FORWARD_MERGE_BASE_UNPROVEN', false)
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
