// Developer Harness V3 — PIN-RETRIEVAL (doc 77 §2 residual; doc 13-v2 §9): a trusted execution's pins are verifiable only while their `reviewed_source.ref` commit can be fetched. A PR head that landed
// single-parent (squash) is retrievable only while GitHub keeps the PR's objects; a commit REACHABLE from the protected main is retained as long as main is (non-fast-forward and deletion are blocked by the
// ruleset, G-MERGE-STRATEGY-VERIFIED). Durable retrieval therefore means: the pinned ref is an ANCESTOR of the protected ref AND its provenance verifies (V2 verifyPinProvenance, exact digests).
// When it is not, this names the newest commit on the protected ref's first-parent history whose closure has EXACTLY the pinned digests (a content-identical, durable re-pin target) — it never re-pins
// anything itself: re-pinning `reviewed_source.ref` is an owner step (bypass-pins.mjs --write --from-ref <sha>, then the DH-01 / dh3 acceptance). Read-only; fails closed.
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { FULL_SHA, digestRef, gitExecutable, verifyPinProvenance } from '../../developer-harness-v2/bypass-pins.mjs'
import { diffDigests } from '../../developer-harness-v2/bypass-digest.mjs'

export const MAX_SEARCH_COMMITS = 400
const REF = /^(refs\/(heads|remotes)\/[A-Za-z0-9._/-]{1,200}|origin\/[A-Za-z0-9._/-]{1,200}|[0-9a-f]{40})$/
const gitRun = (root, args) => spawnSync(gitExecutable(root), ['-C', root, ...args], { encoding: 'utf8', timeout: 60_000, windowsHide: true, env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' } })

/**
 * @param {string} root  a repository with the protected ref present (a CI checkout fetches it; nothing is fetched here)
 * @param {{reviewed_source?:{ref?:string}, digests:object, closure:string[]}} execution  one trusted execution of bypass-scopes.json
 * @param {{protectedRef?:string, maxSearch?:number}} o
 * @returns {{ok:boolean, problems:string[], ref?:string, protected_head?:string, durable_equivalent?:string|null}}
 */
export function verifyDurablePinRetrieval(root, execution, { protectedRef = 'origin/main', maxSearch = MAX_SEARCH_COMMITS } = {}) {
  if (!REF.test(String(protectedRef))) return { ok: false, problems: ['PIN_RETRIEVAL.PROTECTED_REF_INVALID'] }
  const ref = execution?.reviewed_source?.ref
  if (typeof ref !== 'string' || !FULL_SHA.test(ref)) return { ok: false, problems: ['PIN_REF_NOT_A_COMMIT'] }
  const rp = gitRun(root, ['rev-parse', '--verify', '--quiet', `${protectedRef}^{commit}`]); const head = rp.status === 0 ? String(rp.stdout).trim() : ''
  if (!FULL_SHA.test(head)) return { ok: false, problems: ['PIN_RETRIEVAL.PROTECTED_REF_UNRESOLVABLE'] }
  const prov = verifyPinProvenance(root, execution) // exact digests at the pinned commit (fails closed when the commit is gone)
  const anc = gitRun(root, ['merge-base', '--is-ancestor', ref, head])
  const reachable = anc.status === 0
  if (prov.ok && reachable) return { ok: true, problems: [], ref, protected_head: head, durable_equivalent: ref }
  const problems = [...(prov.ok ? [] : prov.problems), ...(reachable ? [] : ['PIN_RETRIEVAL.NOT_REACHABLE_FROM_PROTECTED_REF'])]
  // a content-identical commit on the protected history (newest first, first-parent only: commits main itself recorded); bounded
  const list = gitRun(root, ['rev-list', '--first-parent', `--max-count=${Math.max(1, Math.min(maxSearch, 5000))}`, head])
  // newest match = the durable equivalent; the oldest commit of that contiguous identical run = where the reviewed content landed on main (the natural owner re-pin target)
  let equivalent = null; let introduced = null
  if (list.status === 0) for (const c of String(list.stdout).split('\n').filter((x) => FULL_SHA.test(x))) {
    let d; try { d = digestRef(root, c, execution.closure) } catch { if (equivalent) break; continue }
    const same = diffDigests(execution.digests, d).length === 0
    if (same) { equivalent ??= c; introduced = c } else if (equivalent) break
  }
  return { ok: false, problems, ref, protected_head: head, durable_equivalent: equivalent, introduced_on_protected_ref: introduced }
}

function main(argv) {
  const [root, scopesFile, scopeId, executionId, protectedRef = 'origin/main'] = argv
  const doc = JSON.parse(readFileSync(scopesFile, 'utf8'))
  const e = doc.scopes?.find((s) => s.id === scopeId)?.trusted_executions?.find((x) => x.id === executionId)
  if (!e) { console.error('unknown scope / execution'); return 2 }
  const r = verifyDurablePinRetrieval(root, e, { protectedRef }); console.log(JSON.stringify(r, null, 2)); return r.ok ? 0 : 1
}
if (process.argv[1] && /pin-retrieval\.mjs$/.test(process.argv[1])) process.exitCode = main(process.argv.slice(2))
