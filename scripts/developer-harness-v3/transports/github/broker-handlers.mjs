// Developer Harness V3 (V3 activation WP-E2) — the BROKER handlers: what the publisher, merger, releaser and recovery accounts actually do with their App token, plugged into transports/account-service.mjs
// (which already enforced role, port, operation allowlist, argument bound and the account's own generation fence before any handler runs). Each handler accepts EXACTLY the arguments of its controller intent and
// refuses anything outside it before any request (a CERTAIN refusal: no effect):
//   publisher  push_ref          dh3/* branch only; create (expected_old null: create-only ref) or move from EXACTLY expected_old to a fast-forward (`force:false`); never main, never a force push; only with the SIGNED APPROVAL of that exact commit (below)
//              create_pull       head dh3/*, base main, always a draft; the body carries only the controller's body digest
//              update_pull / mark_ready   only for an open V3 pull request (head dh3/*, base main) of THIS repository; mark_ready also needs the SIGNED APPROVAL of that exact head (below)
//              rerun_failed_jobs only a CI / Mobile CI run of a dh3/* branch, and only from the attempt the controller observed (the attempt is re-read; a moved attempt refuses)
//              dispatch_staging  intent validated ({pr_number, head_sha} exactly), then CERTAINLY refused: see below
//   merger     merge_pull        merge_method MUST be 'merge' (the owner requires merge commits), with the `sha` head precondition (GitHub refuses a moved head) and the SIGNED APPROVAL of that exact head on the current main (below); the answer carries the merge commit's parents
//   releaser   dispatch_workflow intent validated (production-release.yml, main, exactly the P10 V3 release inputs), then CERTAINLY refused
//   recovery   dispatch_workflow intent validated (production-rollback.yml, main, exactly the P10 V3 rollback inputs), then CERTAINLY refused
// Workflow dispatch: the V2 policy refuses developer-harness authorship of workflow-dispatch code (content.workflow_dispatch). The three dispatch operations therefore send NOTHING and answer
// BROKER.DISPATCH_NOT_AUTHORED; their transport must be authored and reviewed by a human through the trusted path before the release / staging brokers can act.
// Signed approval (doc 84 §5, doc 85 for push_ref): the publisher and the merger are built ONLY with an approval verifier under their own signed policy (orchestrator/delivery/approval.mjs). The caller supplies signed envelopes; the pull
// request, the commit's tree and main are read HERE. A missing, foreign, stale, duplicate or non-passing envelope is a CERTAIN refusal before the effect.
// Answers are the normalized objects the controllers confirm (delivery/effect-subjects.mjs confirmResponse); they never contain a token or a GitHub message.
import { githubError, repoPath } from './github-client.mjs'
import { isApprovalVerifier } from '../../orchestrator/delivery/approval.mjs'
import { ceilingAllows } from '../../orchestrator/milestones.mjs'

const plain = (x) => x !== null && typeof x === 'object' && !Array.isArray(x) && Object.getPrototypeOf(x) === Object.prototype
const SHA = /^[0-9a-f]{40}$/
const BRANCH = /^dh3\/[a-z0-9-]{1,80}$/
const posInt = (x) => Number.isSafeInteger(x) && x >= 1
const refuse = (op, why) => githubError(`BROKER.REFUSED:${op.toUpperCase()}.${why}`.slice(0, 80), { certain: true })
const exactKeys = (o, required, optional = []) => plain(o) && required.every((k) => Object.hasOwn(o, k)) && Object.keys(o).every((k) => required.includes(k) || optional.includes(k))
const TITLE = (s) => typeof s === 'string' && s.length >= 1 && s.length <= 256 && !/[\u0000-\u001f\u007f]/.test(s)
export const CI_WORKFLOWS = Object.freeze(['.github/workflows/ci.yml', '.github/workflows/mobile-ci.yml'])
/** Exactly the P10 dispatch inputs (release-controller.mjs api args): required + optional keys and their value rules. */
export const PRODUCTION_DISPATCH = Object.freeze({
  production_release: Object.freeze({ workflow: '.github/workflows/production-release.yml', required: Object.freeze(['release_sha', 'version_bump', 'automation_source_run_id', 'admission_valid_until', 'admission_artifact']), optional: Object.freeze(['reentry_source_run_id']), id: /^v3-rel-[0-9a-f]{24}$/ }),
  production_recovery: Object.freeze({ workflow: '.github/workflows/production-rollback.yml', required: Object.freeze(['target_version', 'automation_source_run_id', 'admission_valid_until', 'admission_artifact']), optional: Object.freeze([]), id: /^v3-rec-[0-9a-f]{24}$/ }),
})
const INPUT_RULES = Object.freeze({
  release_sha: (v) => SHA.test(v), version_bump: (v) => ['patch', 'minor', 'major'].includes(v), reentry_source_run_id: (v) => /^[1-9][0-9]{0,19}$/.test(v), target_version: (v) => /^v(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$/.test(v),
  admission_valid_until: (v) => /^[1-9][0-9]{12,15}$/.test(v), admission_artifact: (v) => v.length <= 11_000 && /^[A-Za-z0-9+/]+={0,2}$/.test(v) && v.length % 4 === 0,
})
export const bodyForDigest = (digest) => `PatelRep Developer Harness V3 delivery.\n\nbody-digest: ${digest}\n`

/** The roles whose handlers verify signed approval; without a verifier they are never built. */
const APPROVED_ROLES = Object.freeze(['publisher', 'merge'])
/**
 * The brokers this code may ever build: a role above the milestone ceiling (merge, production_release, production_recovery; also an unknown role) is refused before anything else is looked at (doc 94 D6).
 * @param {{role:string, client:ReturnType<import('./github-client.mjs').createGitHubClient>, approvals?:ReturnType<import('../../orchestrator/delivery/approval.mjs').createApprovalVerifier>}} o  @returns {Record<string, Record<string, Function>>} handlers for createAccountService
 */
export function createBrokerHandlers({ role, client, approvals = null }) {
  if (!ceilingAllows('role', role)) throw githubError('MILESTONE.ABOVE_CEILING', { certain: true })
  return brokerHandlersOfAnyMilestone({ role, client, approvals })
}
/** The handlers WITHOUT the ceiling question. Exported for the tests of the M2 / M3 handlers only; no program names it (static test: tests/v4e-service-admission.test.mjs). */
export function brokerHandlersOfAnyMilestone({ role, client, approvals = null }) {
  if (APPROVED_ROLES.includes(role) && !isApprovalVerifier(approvals)) throw githubError('BROKER.NO_APPROVAL_VERIFIER', { certain: true })
  const R = client.repository; const p = (...s) => repoPath(R, ...s)
  /** an OPEN V3 pull request of this repository (head dh3/*, base main) — everything the publisher may touch after creating it */
  async function v3Pull(number, op, signal) {
    if (!posInt(number)) throw refuse(op, 'NUMBER')
    const r = await client.request({ path: p('pulls', String(number)), signal })
    const pr = r.json
    if (!plain(pr) || pr.number !== number || pr.state !== 'open' || !BRANCH.test(pr.head?.ref ?? '') || pr.base?.ref !== 'main' || pr.head?.repo?.full_name !== R || pr.base?.repo?.full_name !== R) throw refuse(op, 'NOT_A_V3_PULL')
    return pr
  }
  /** The signed approval of THIS pull request's exact head, checked against the broker's own reads (never against anything the caller says). */
  async function requireApproval(op, a, pr, signal) {
    const head = pr.head?.sha; if (!SHA.test(head ?? '')) throw refuse(op, 'HEAD')
    const tree = (await client.request({ path: p('git', 'commits', head), signal })).json?.tree?.sha
    const main = op === 'merge_pull' ? (await client.request({ path: p('git', 'ref', 'heads', 'main'), signal })).json?.object?.sha : null
    const r = approvals.verify(op, a.approval, { repository: R, number: a.number, branch: pr.head.ref, head_sha: head, tree_sha: tree, main_sha: main })
    if (!r.ok) throw refuse(op, `APPROVAL.${r.code}`)
  }
  /** The signed approval of the exact commit to publish. The commit is on no ref yet, so it is read by its sha: a commit GitHub does not hold (or answers differently for) is refused before any write. */
  async function requirePushApproval(a, signal) {
    const c = (await client.request({ path: p('git', 'commits', a.sha), signal }).catch((e) => { if (e.status === 404) throw refuse('push_ref', 'COMMIT_NOT_FOUND'); throw e })).json
    if (c?.sha !== a.sha) throw refuse('push_ref', 'COMMIT')
    const r = approvals.verify('push_ref', a.approval, { repository: R, branch: a.branch, head_sha: a.sha, tree_sha: c.tree?.sha })
    if (!r.ok) throw refuse('push_ref', `APPROVAL.${r.code}`)
  }
  const publisher = {
    async push_ref(a, { signal }) {
      if (!exactKeys(a, ['branch', 'sha', 'expected_old', 'approval']) || !BRANCH.test(a.branch ?? '') || !SHA.test(a.sha ?? '') || !(a.expected_old === null || SHA.test(a.expected_old ?? ''))) throw refuse('push_ref', 'ARGS')
      await requirePushApproval(a, signal)
      if (a.expected_old === null) {
        const r = await client.request({ method: 'POST', path: p('git', 'refs'), body: { ref: `refs/heads/${a.branch}`, sha: a.sha }, expect: [201], signal })
        if (r.json?.ref !== `refs/heads/${a.branch}` || r.json?.object?.sha !== a.sha) throw githubError('BROKER.UNCONFIRMED:PUSH_REF')
        return { status: 201, body: { ref: a.branch, sha: a.sha } }
      }
      const cur = await client.request({ path: p('git', 'ref', 'heads', ...a.branch.split('/')), expect: [200], signal }).catch((e) => { if (e.status === 404) throw refuse('push_ref', 'NOT_FAST_FORWARD'); throw e })
      if (cur.json?.object?.sha !== a.expected_old) throw refuse('push_ref', 'NOT_FAST_FORWARD') // the branch moved since the controller observed it: never overwritten
      const r = await client.request({ method: 'PATCH', path: p('git', 'refs', 'heads', ...a.branch.split('/')), body: { sha: a.sha, force: false }, expect: [200], signal })
      if (r.json?.object?.sha !== a.sha) throw githubError('BROKER.UNCONFIRMED:PUSH_REF')
      return { status: 200, body: { ref: a.branch, sha: a.sha } }
    },
    async create_pull(a, { signal }) {
      if (!exactKeys(a, ['head', 'base', 'draft', 'title', 'body_digest']) || !BRANCH.test(a.head ?? '') || a.base !== 'main' || a.draft !== true || !TITLE(a.title) || !/^[0-9a-f]{64}$/.test(a.body_digest ?? '')) throw refuse('create_pull', 'ARGS')
      const r = await client.request({ method: 'POST', path: p('pulls'), body: { title: a.title, head: a.head, base: 'main', draft: true, body: bodyForDigest(a.body_digest), maintainer_can_modify: false }, expect: [201], signal })
      if (!posInt(r.json?.number)) throw githubError('BROKER.UNCONFIRMED:CREATE_PULL')
      return { status: 201, body: { number: r.json.number } }
    },
    async update_pull(a, { signal }) {
      if (!exactKeys(a, ['number', 'title', 'body_digest']) || !TITLE(a.title) || !/^[0-9a-f]{64}$/.test(a.body_digest ?? '')) throw refuse('update_pull', 'ARGS')
      await v3Pull(a.number, 'update_pull', signal)
      const r = await client.request({ method: 'PATCH', path: p('pulls', String(a.number)), body: { title: a.title, body: bodyForDigest(a.body_digest) }, expect: [200], signal })
      return { status: 200, body: { number: r.json?.number === a.number ? a.number : null } }
    },
    async mark_ready(a, { signal }) {
      if (!exactKeys(a, ['number', 'approval'])) throw refuse('mark_ready', 'ARGS')
      const pr = await v3Pull(a.number, 'mark_ready', signal)
      if (typeof pr.node_id !== 'string' || !/^[A-Za-z0-9_=-]{1,100}$/.test(pr.node_id)) throw refuse('mark_ready', 'NODE_ID')
      await requireApproval('mark_ready', a, pr, signal)
      // REST has no ready-for-review endpoint: ONE fixed GraphQL mutation, the id from the pull request read above (never from the caller)
      const r = await client.request({ method: 'POST', path: '/graphql', body: { query: 'mutation($id: ID!) { markPullRequestReadyForReview(input: {pullRequestId: $id}) { pullRequest { number isDraft } } }', variables: { id: pr.node_id } }, expect: [200], signal })
      if (Array.isArray(r.json?.errors) && r.json.errors.length) throw githubError('BROKER.REFUSED:MARK_READY.GRAPHQL', { certain: true }) // a GraphQL mutation that reports an error did not apply
      const got = r.json?.data?.markPullRequestReadyForReview?.pullRequest
      if (got?.number !== a.number || got?.isDraft !== false) throw githubError('BROKER.UNCONFIRMED:MARK_READY')
      return { status: 200, body: { number: a.number } }
    },
    async rerun_failed_jobs(a, { signal }) {
      if (!exactKeys(a, ['run_id', 'attempt']) || !posInt(a.run_id) || !posInt(a.attempt)) throw refuse('rerun_failed_jobs', 'ARGS')
      const run = (await client.request({ path: p('actions', 'runs', String(a.run_id)), signal })).json
      if (!plain(run) || run.id !== a.run_id || !CI_WORKFLOWS.includes(run.path) || !BRANCH.test(run.head_branch ?? '') || run.repository?.full_name !== R) throw refuse('rerun_failed_jobs', 'NOT_A_V3_CI_RUN')
      if (run.run_attempt !== a.attempt) throw refuse('rerun_failed_jobs', 'ATTEMPT_CHANGED')
      if (run.status !== 'completed' || run.conclusion === 'success') throw refuse('rerun_failed_jobs', 'NOT_RERUNNABLE')
      await client.request({ method: 'POST', path: p('actions', 'runs', String(a.run_id), 'rerun-failed-jobs'), body: {}, expect: [201], signal })
      const after = (await client.request({ path: p('actions', 'runs', String(a.run_id)), signal })).json // report what GitHub now SAYS (the controller confirms attempt + 1)
      return { status: 201, body: { run_id: a.run_id, attempt: posInt(after?.run_attempt) ? after.run_attempt : a.attempt } }
    },
    // V2 policy (this session): authoring workflow-dispatch code is a protected effect a developer-harness role may not write (content.workflow_dispatch). The intent is validated, then CERTAINLY refused:
    // the dispatch transport itself must be authored and reviewed by a human through the trusted path.
    async dispatch_staging(a) {
      if (!exactKeys(a, ['pr_number', 'head_sha']) || !posInt(a.pr_number) || !SHA.test(a.head_sha ?? '')) throw refuse('dispatch_staging', 'ARGS')
      throw githubError('BROKER.DISPATCH_NOT_AUTHORED', { certain: true })
    },
  }
  const merger = {
    async merge_pull(a, { signal }) {
      if (!exactKeys(a, ['number', 'sha', 'merge_method', 'approval']) || !posInt(a.number) || !SHA.test(a.sha ?? '')) throw refuse('merge_pull', 'ARGS')
      if (a.merge_method !== 'merge') throw refuse('merge_pull', 'METHOD_NOT_MERGE_COMMIT') // squash and rebase drop the reviewed commits from main's history (owner decision: merge commits only)
      const pr = await v3Pull(a.number, 'merge_pull', signal)
      if (pr.head.sha !== a.sha) throw refuse('merge_pull', 'HEAD_MODIFIED')
      await requireApproval('merge_pull', a, pr, signal)
      const r = await client.request({ method: 'PUT', path: p('pulls', String(a.number), 'merge'), body: { sha: a.sha, merge_method: 'merge' }, expect: [200], signal })
      if (r.json?.merged !== true || !SHA.test(r.json?.sha ?? '')) throw githubError('BROKER.UNCONFIRMED:MERGE_PULL')
      const c = (await client.request({ path: p('git', 'commits', r.json.sha), signal })).json // the merge commit's parents are read back (the controller checks [base, head])
      const parents = Array.isArray(c?.parents) ? c.parents.map((x) => x?.sha).filter((s) => SHA.test(s ?? '')) : []
      return { status: 200, body: { sha: r.json.sha, merged: true, parents } }
    },
  }
  const dispatcher = (r) => ({
    // same V2 policy constraint as dispatch_staging: the intent is validated exactly, then CERTAINLY refused (no request); the production dispatch transport is human-authored work
    async dispatch_workflow(a) {
      const d = PRODUCTION_DISPATCH[r]
      if (!exactKeys(a, ['workflow', 'ref', 'inputs']) || a.workflow !== d.workflow || a.ref !== 'main' || !exactKeys(a.inputs, d.required, d.optional)) throw refuse('dispatch_workflow', 'ARGS')
      for (const [k, v] of Object.entries(a.inputs)) if (typeof v !== 'string' || !(k === 'automation_source_run_id' ? d.id.test(v) : INPUT_RULES[k]?.(v))) throw refuse('dispatch_workflow', `INPUT_${k.toUpperCase()}`)
      throw githubError('BROKER.DISPATCH_NOT_AUTHORED', { certain: true })
    },
  })
  const table = { publisher: { publisher }, merge: { merger }, production_release: { releaser: dispatcher('production_release') }, production_recovery: { recovery: dispatcher('production_recovery') } }
  if (!Object.hasOwn(table, role)) throw githubError('BROKER.ROLE_UNKNOWN', { certain: true })
  return table[role]
}
