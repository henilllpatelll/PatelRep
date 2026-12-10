// Developer Harness V3 (D3.7-B) — PURE verification of what a merge actually produced, by the semantics of the merge form (never by assuming a squash keeps the candidate as a parent).
//
//   merge   : one new commit M, parents === [expected_base, candidate]; on a strict up-to-date branch tree(M) === tree(candidate) (the base is already contained in the candidate).
//   squash  : one new commit M, parents === [expected_base]; tree(M) === tree(candidate). The candidate is NOT an ancestor of main afterwards: lineage is (parent, tree, PR record).
//   rebase  : several new commits; no single commit proves the candidate's content and history — UNSUPPORTED, always a conflict.
// The permitted content is exactly the candidate's tree: any other tree means the merge changed content V3 did not verify.
const SHA = (x) => typeof x === 'string' && /^[0-9a-f]{40}$/.test(x)

/**
 * @param {{method:string, expectedBase:string, candidate:string, candidateTree:string, commit:{sha:string, parents:string[], tree:string}|null}} o
 * @returns {{ok:boolean, method:string|null, code:string}}
 */
export function verifyMergeLineage({ method, expectedBase, candidate, candidateTree, commit }) {
  if (!['merge', 'squash'].includes(method)) return { ok: false, method: null, code: 'LINEAGE.METHOD_UNSUPPORTED' }
  if (![expectedBase, candidate, candidateTree].every(SHA)) return { ok: false, method: null, code: 'LINEAGE.EXPECTATION_MALFORMED' }
  if (!commit || !SHA(commit.sha) || !Array.isArray(commit.parents) || !commit.parents.every(SHA) || !SHA(commit.tree)) return { ok: false, method: null, code: 'LINEAGE.COMMIT_UNKNOWN' }
  const observed = commit.parents.length === 2 && commit.parents[1] === candidate ? 'merge' : commit.parents.length === 1 ? 'squash' : null
  if (observed === null) return { ok: false, method: null, code: 'LINEAGE.FORM_UNRECOGNIZED' }
  if (observed !== method) return { ok: false, method: observed, code: 'LINEAGE.METHOD_MISMATCH' }
  if (commit.parents[0] !== expectedBase) return { ok: false, method: observed, code: 'LINEAGE.WRONG_BASE_PARENT' }
  if (commit.tree !== candidateTree) return { ok: false, method: observed, code: 'LINEAGE.CONTENT_NOT_CANDIDATE' }
  return { ok: true, method: observed, code: 'LINEAGE.VERIFIED' }
}

/** Is `ancestor` reachable from `sha` through recorded first-parent AND merge parents? `commits` = { sha: {parents} } (the reader's view). Bounded. */
export function isAncestor(commits, ancestor, sha, max = 5000) {
  if (!SHA(ancestor) || !SHA(sha)) return false
  const seen = new Set(); const stack = [sha]
  while (stack.length && seen.size < max) { const x = stack.pop(); if (x === ancestor) return true; if (seen.has(x)) continue; seen.add(x); for (const p of commits?.[x]?.parents ?? []) stack.push(p) }
  return false
}

/** D3.9 R-54: the first-parent chain of `tip`, OLDEST FIRST (the order in which merges landed on main), as far as the reader's view knows it (bounded). */
export function firstParentChain(commits, tip, max = 5000) {
  const out = []; let x = tip; const seen = new Set()
  for (let i = 0; i < max && SHA(x) && !seen.has(x); i += 1) { seen.add(x); out.push(x); const c = commits?.[x]; if (!c?.parents?.length) break; x = c.parents[0] }
  return out.reverse()
}

/** Commits reachable from `to` but not from `from` (the release range), oldest first by first-parent walk; null if the range is not a linear first-parent extension of `from`, or longer than `max` commits
 *  (D3.9-R A9, REL-7: a range of EXACTLY `max` commits is returned — `from` is tested after the last permitted step too). */
export function releaseRange(commits, from, to, max = 500) {
  const out = []; let x = to
  for (let i = 0; ; i += 1) { if (x === from) return out.reverse(); if (i >= max) return null; const c = commits?.[x]; if (!c?.parents?.length) return null; out.push(x); x = c.parents[0] }
}
