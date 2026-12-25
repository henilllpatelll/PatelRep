// Developer Harness V3 (D3.6-D) — what the remote must show for each delivery EFFECT. Used by the trusted READER (delivery issuer) to turn a remote view into an observation of one
// recorded intent: `present` (the effect happened), `absent` (it did not — as far as THIS read can tell), or `conflict` (the remote shows something that is neither: a foreign head,
// a second PR, an attempt nobody asked for). The subject is derived from the RECORDED intent parameters, never from the requester.
//
// D3.6 remediation F2 adds the two pure functions the controller and the ledger bind to, so there is ONE definition of "which remote object is this effect about":
//   effectSubject(action, params)       the exact observation subject of the effect (the ledger rejects an observation about any other subject, whatever else it matches)
//   confirmResponse(action, params, v)  the ACTION-SPECIFIC positive confirmation a direct response must carry. A non-array object with no explicit error is NOT enough.

//
// D3.7 adds the merge, production-release and production-recovery effects to the SAME three functions (one definition of the remote object per effect, D3.6 handoff doc 41):
//   merge_pull_request   subject merge:<pr>            success ONLY with merged + merge commit + parents matching the requested form; reconciled from the PR record + commit graph
//   production_release   subject release:<request_id>  a workflow_dispatch has NO response body (HTTP 204): a direct response NEVER confirms it; only an authenticated read of the run
//   production_recovery  subject recovery:<request_id> same rule
import { verifyMergeLineage } from '../release/merge-lineage.mjs'
import { V3_APP_ACTORS, WORKFLOWS } from '../release/release-contract.mjs'
import { digestOf } from '../../lib/canonical.mjs'

const isObj = (x) => typeof x === 'object' && x !== null && !Array.isArray(x)
const posInt = (x) => Number.isSafeInteger(x) && x > 0
const str = (x) => typeof x === 'string' && x.length > 0 && x.length <= 200
const sha40 = (x) => typeof x === 'string' && /^[0-9a-f]{40}$/.test(x)
const reqId = (x) => typeof x === 'string' && /^[a-z0-9][a-z0-9-]{7,80}$/.test(x)
const PRODUCTION_WORKFLOW_PATHS = Object.freeze([WORKFLOWS.release, WORKFLOWS.rollback])
const LISTING_SKEW_MS = 10 * 60_000 // Gamma E-2: a live production listing that starts within this margin of the dispatch does not count as reaching back to it

/** @returns {string|null} the subject, or null when `action` is not a delivery effect; throws 'SUBJECT.UNDERIVABLE' for a delivery effect whose recorded parameters cannot name its object. */
export function effectSubject(action, params) {
  const p = params ?? {}; const bad = () => { throw new Error('SUBJECT.UNDERIVABLE') }
  switch (action) {
    case 'publish_candidate_branch': return str(p.branch) ? `ref:${p.branch}` : bad()
    case 'open_draft_pull_request': return str(p.head) ? `pr_head:${p.head}` : bad()
    case 'update_pull_request_metadata': return posInt(p.number) ? `pr:${p.number}` : bad()
    case 'mark_pull_request_ready': return posInt(p.number) ? `pr_ready:${p.number}` : bad()
    case 'rerun_ci_jobs': return posInt(p.run_id) ? `run:${p.run_id}` : bad()
    case 'dispatch_staging_candidate': return posInt(p.pr_number) ? `staging_dispatch:${p.pr_number}` : bad()
    case 'merge_pull_request': return posInt(p.pr_number) && sha40(p.head_sha) && sha40(p.head_tree) && sha40(p.expected_base_sha) && str(p.merge_method) ? `merge:${p.pr_number}` : bad()
    case 'production_release': return reqId(p.request_id) && sha40(p.release_sha) && str(p.workflow) ? `release:${p.request_id}` : bad()
    case 'production_recovery': return reqId(p.request_id) && sha40(p.target_sha) && str(p.workflow) && str(p.target_version) ? `recovery:${p.request_id}` : bad()
    default: return null
  }
}
export const DELIVERY_EFFECTS = Object.freeze(['publish_candidate_branch', 'open_draft_pull_request', 'update_pull_request_metadata', 'mark_pull_request_ready', 'rerun_ci_jobs', 'dispatch_staging_candidate'])
export const RELEASE_EFFECTS = Object.freeze(['merge_pull_request', 'production_release', 'production_recovery'])

/**
 * The simulated adapter contract: every direct response must POSITIVELY confirm the exact remote object the effect was about. Anything else — empty object, unrelated fields, an explicit
 * error, another branch / sha / PR / run — is NOT a success: the intent stays UNCERTAIN and is reconciled from authenticated reads.
 * @returns {{ok:true}|{ok:false, code:string}}
 */
export function confirmResponse(action, params, v) {
  if (!isObj(v)) return { ok: false, code: 'PUBLISHER.UNRECOGNIZED_RESPONSE' }
  if (v.ok === false || v.error) return { ok: false, code: 'PUBLISHER.UNRECOGNIZED_RESPONSE' }
  const p = params ?? {}; const wrong = { ok: false, code: 'PUBLISHER.WRONG_REMOTE_OBJECT' }; const unconfirmed = { ok: false, code: 'PUBLISHER.UNCONFIRMED_RESPONSE' }
  switch (action) {
    case 'publish_candidate_branch': if (v.ref === undefined || v.sha === undefined) return unconfirmed; return v.ref === p.branch && v.sha === p.sha ? { ok: true } : wrong
    case 'open_draft_pull_request': return posInt(v.number) ? { ok: true } : unconfirmed // the NUMBER is learned from the authenticated observation of the PR, never from this body
    case 'update_pull_request_metadata':
    case 'mark_pull_request_ready': if (v.number === undefined) return unconfirmed; return v.number === p.number ? { ok: true } : wrong
    case 'rerun_ci_jobs': if (v.run_id === undefined || v.attempt === undefined) return unconfirmed; return v.run_id === p.run_id && v.attempt === p.attempt + 1 ? { ok: true } : wrong
    case 'dispatch_staging_candidate': return v.accepted === true ? { ok: true } : unconfirmed
    case 'merge_pull_request': { // a generic `merged: true` or a bare sha is NOT proof: the commit and its parents must match the requested form exactly (the receipt still comes from a read)
      if (v.merged !== true || !sha40(v.sha) || !Array.isArray(v.parents)) return unconfirmed
      const want = p.merge_method === 'merge' ? [p.expected_base_sha, p.head_sha] : p.merge_method === 'squash' ? [p.expected_base_sha] : null
      return want && v.parents.length === want.length && v.parents.every((x, i) => x === want[i]) ? { ok: true } : wrong
    }
    case 'production_release': case 'production_recovery': return unconfirmed // workflow_dispatch answers 204 with no body: never a confirmation of anything
    default: return unconfirmed // an action this module does not know can never be confirmed by a response
  }
}

export function observeEffect(action, params, view, { dispatchedAt = null, ...opts } = {}) {
  const p = params ?? {}
  let subject; try { subject = effectSubject(action, p) } catch { return { subject: `unknown:${String(action).slice(0, 40)}`, state: 'conflict', details: { underivable_subject: true } } }
  switch (action) {
    case 'publish_candidate_branch': {
      const ref = view.refs[p.branch] ?? null
      return { subject, state: ref === p.sha ? 'present' : ref === (p.expected_old ?? null) ? 'absent' : 'conflict', remote_version: ref, details: { ref } }
    }
    case 'open_draft_pull_request': {
      const open = view.prs.filter((x) => x.head_ref === p.head && x.state === 'open')
      if (!open.length) return { subject, state: 'absent', details: { open: 0 } }
      const pr = open[0]; const ours = open.length === 1 && pr.base_ref === p.base && pr.head_sha === p.head_sha && pr.author === p.author
      return { subject, state: ours ? 'present' : 'conflict', remote_version: String(pr.updated_at), details: { open: open.length, number: pr.number, base: pr.base_ref, head_sha: pr.head_sha, author: pr.author } }
    }
    case 'update_pull_request_metadata': {
      const pr = view.prs.find((x) => x.number === p.number && x.state === 'open')
      if (!pr) return { subject, state: 'conflict', details: { missing: true } }
      const now = pr.title === p.title && pr.body_digest === p.body_digest; const before = pr.title === p.from?.title && pr.body_digest === p.from?.body_digest
      return { subject, state: now ? 'present' : before ? 'absent' : 'conflict', remote_version: String(pr.updated_at), details: {} }
    }
    case 'mark_pull_request_ready': {
      const pr = view.prs.find((x) => x.number === p.number && x.state === 'open')
      if (!pr) return { subject, state: 'conflict', details: { missing: true } }
      if (!sha40(p.head_sha) || pr.head_sha !== p.head_sha) return { subject, state: 'conflict', remote_version: String(pr.updated_at), details: { head_moved: true } } // another head than the one this intent approved: neither its success nor its absence
      return { subject, state: pr.draft === false ? 'present' : 'absent', remote_version: String(pr.updated_at), details: {} }
    }
    case 'rerun_ci_jobs': {
      const run = view.runs.find((x) => x.id === p.run_id)
      if (!run || run.head_sha !== p.head_sha) return { subject, state: 'conflict', details: { missing: !run } }
      return { subject, state: run.attempt > p.attempt ? (run.attempt === p.attempt + 1 ? 'present' : 'conflict') : run.status === 'completed' ? 'absent' : 'conflict', remote_version: String(run.attempt), details: { attempt: run.attempt } }
    }
    case 'dispatch_staging_candidate': {
      const runs = view.runs.filter((x) => x.workflow === '.github/workflows/staging-candidate.yml' && x.event === 'workflow_dispatch' && x.pr_number === p.pr_number && x.head_sha === p.head_sha && dispatchedAt !== null && x.created_at >= dispatchedAt)
      return { subject, state: runs.length === 1 ? 'present' : runs.length === 0 ? 'absent' : 'conflict', details: { runs: runs.map((r) => r.id) } }
    }
    case 'merge_pull_request': {
      const pr = view.prs.find((x) => x.number === p.pr_number)
      if (!pr) return { subject, state: 'conflict', details: { missing: true } }
      if (pr.merged === true) {
        const c = view.commits?.[pr.merge_commit_sha] ? { sha: pr.merge_commit_sha, ...view.commits[pr.merge_commit_sha] } : null
        const l = verifyMergeLineage({ method: p.merge_method, expectedBase: p.expected_base_sha, candidate: p.head_sha, candidateTree: p.head_tree, commit: c })
        const exact = l.ok && pr.head_sha === p.head_sha && pr.base_ref === 'main'
        // merged by ANOTHER (independently authorized) actor with the exact verified lineage is the same remote effect: present, with the actor recorded (never a second merge)
        return { subject, state: exact ? 'present' : 'conflict', remote_version: pr.merge_commit_sha ?? 'none', details: { merged: true, merge_commit_sha: pr.merge_commit_sha ?? null, parents: c?.parents ?? null, tree: c?.tree ?? null, method_observed: l.method, lineage: l.code, merged_by: pr.merged_by ?? null } }
      }
      if (pr.state === 'open' && pr.head_sha === p.head_sha) return { subject, state: 'absent', remote_version: pr.head_sha, details: { merged: false, open: true } }
      return { subject, state: 'conflict', details: { merged: false, state: pr.state, head_moved: pr.head_sha !== p.head_sha } } // closed unmerged, or a head we never verified
    }
    case 'production_release': case 'production_recovery': {
      const rel = action === 'production_release'; const mode = rel ? 'release' : 'rollback'
      // Gamma review C-3: the provenance of the view is EXPLICIT — the reader issuer states it from the source that produced the view (reader/reader-facts.mjs viewProvenance), never inferred from a run's shape.
      // `simulated`: the simulated workflow's recorded `inputs`, judged exactly as before. `live`: GitHub's runs API returns no inputs, so a run carries its actor, triggering actor, attempt, head branch, the
      // request id and target parsed from its FULL run name and the blob of the definition that ran (transports/github/reader-handlers.mjs), and it is authenticated against the reader's OWN retained, signed
      // admission. Anything else — an unknown provenance, a missing or disagreeing admission — is uncertainty (conflict), never presence, never absence.
      const provenance = opts.provenance
      if (provenance !== 'live' && provenance !== 'simulated') return { subject, state: 'conflict', remote_version: 'none', details: { provenance_unknown: true } }
      const live = () => provenance === 'live'
      if (live()) return observeLiveProduction({ subject, rel, mode, p, view, dispatchedAt, opts })
      // ---- simulated provenance (D3.7 / D3.9 semantics, unchanged)
      const runs = (view.runs ?? []).filter((x) => x.workflow === p.workflow && x.event === 'workflow_dispatch' && x.inputs?.automation_source_run_id === p.request_id && dispatchedAt !== null && x.created_at >= dispatchedAt)
      const ours = runs.filter((x) => (rel ? x.inputs?.release_sha === p.release_sha && x.inputs?.version_bump === p.version_bump : x.inputs?.target_version === p.target_version))
      const r = ours[0]
      // present = a run of the TRUSTED workflow carrying our request id and our exact inputs; another run with our id but other inputs is a conflict; nothing is ABSENT by time (observation.mjs)
      // D3.9 R-49: the request-expiry FENCE the reader itself verified (never a claim of the requester): the production workflow's definition is at an OWNER-PINNED blob and refuses a request after `valid_until`
      const wf = view?.production?.workflow_fence?.[mode]; const fence = wf?.request_expiry === true && typeof wf.blob_sha === 'string' && (opts.p10WorkflowBlobs ?? []).includes(wf.blob_sha) && Number.isSafeInteger(p.valid_until) ? { kind: 'workflow_request_expiry', valid_until: p.valid_until, blob_sha: wf.blob_sha, ...(typeof p.admission_digest === 'string' ? { admission_digest: p.admission_digest } : {}) } : null
      const state = runs.length === 0 ? 'absent' : ours.length === 1 && runs.length === 1 ? 'present' : 'conflict'
      return { subject, state, remote_version: r ? `${r.id}.${r.attempt ?? 1}` : 'none', details: { runs: runs.map((x) => x.id).slice(0, 10), run_id: r?.id ?? null, status: r?.status ?? null, conclusion: r?.conclusion ?? null, ...(fence ? { fence } : {}) } }
    }
    default: return { subject: `unknown:${String(action).slice(0, 40)}`, state: 'conflict', details: { unknown_action: true } }
  }
}

/** Gamma C-4: a fence counts only at the pinned blob of ITS OWN workflow (release-contract.mjs p10BlobFor); a caller that states no per-workflow pin gets none. */
const ownerPinned = (opts, blob) => Array.isArray(opts.p10WorkflowBlobs) && opts.p10WorkflowBlobs.includes(blob) // the live rule's own owner-pin check (the simulated branch keeps the D3.9 expression)
const pinnedFor = (opts, mode, blob) => typeof opts.p10BlobByMode?.[mode] === 'string' && opts.p10BlobByMode[mode] === blob

/**
 * Gamma review C-3: authenticate a LIVE production observation against the reader's OWN retained, signed admission (`opts.admission` = {document, digest}, found by the issuer in its own store, never the
 * controller's word): repository, task, request, mode, workflow, the workflow's own pinned blob, target, bump / target version, re-entry identity, admission digest and validity must ALL agree with the recorded
 * request. @returns {{ok:true, document:object, digest:string}|{ok:false, code:string}}
 */
export function authenticateAdmission(action, p, view, { admission, taskId, p10BlobByMode } = {}) {
  const rel = action === 'production_release'; const mode = rel ? 'release' : 'rollback'
  if (!isObj(admission) || !isObj(admission.document) || typeof admission.digest !== 'string') return { ok: false, code: 'ADMISSION_NOT_RETAINED' }
  const d = admission.document; let dg = null; try { dg = digestOf(d) } catch { dg = null }
  if (dg !== admission.digest || admission.digest !== p.admission_digest) return { ok: false, code: 'ADMISSION_DIGEST_MISMATCH' }
  const pinned = typeof p10BlobByMode?.[mode] === 'string' ? p10BlobByMode[mode] : null
  const same = d.kind === (rel ? 'release_admission' : 'recovery_admission') && typeof view?.repository === 'string' && d.repository === view.repository && d.repository === p.repository && typeof taskId === 'string' && d.task_id === taskId
    && d.request_id === p.request_id && d.workflow === p.workflow && Number.isSafeInteger(d.valid_until) && d.valid_until === p.valid_until && pinned !== null && d.workflow_blob_sha === pinned
    && (rel ? sha40(d.target_sha) && d.target_sha === p.release_sha && d.version_bump === p.version_bump && (d.reentry_source_run_id ?? null) === (p.reentry_source_run_id ?? null)
      : sha40(d.target_sha) && d.target_sha === p.target_sha && str(d.target_version) && d.target_version === p.target_version)
  return same ? { ok: true, document: d, digest: dg } : { ok: false, code: 'ADMISSION_IDENTITY_MISMATCH' }
}

/**
 * Gamma review C-3/C-4/C-6 — the LIVE production effect rule. A run is OURS only when EVERY identity field agrees with the retained admission: event workflow_dispatch, head branch main (the trusted ref), the
 * mode's V3 App actor as both actor and triggering actor, attempt 1 (a re-run is another dispatch), our request id and target in the run name, the admitted workflow blob as the definition that ran, and — when a
 * claim exists — the exact claim naming that run (lossless string run id). Any run of either production workflow that names our request id without being exactly ours is a conflict. Absence needs COMPLETE,
 * demonstrated coverage: this workflow's listing reaching back past the dispatch (with skew margin) AND an exact lookup of our claim ref. A claim with no listed run (T-4) prevents replacement but proves neither
 * a successful nor a terminal production: without an established exclusive claim-creation authority (C-17, `claimProvenanceExclusive`) it is held as a conflict; with it, presence marked claim_only.
 */
function observeLiveProduction({ subject, rel, mode, p, view, dispatchedAt, opts }) {
  const conflict = (details) => ({ subject, state: 'conflict', remote_version: 'none', details })
  const auth = authenticateAdmission(rel ? 'production_release' : 'production_recovery', p, view, opts); if (!auth.ok) return conflict({ admission: auth.code })
  const d = auth.document; const actor = rel ? V3_APP_ACTORS.production_releaser : V3_APP_ACTORS.recovery
  const names = (x) => x.request_id === p.request_id || (Array.isArray(x.title_ids) && x.title_ids.includes(p.request_id))
  const prodRuns = (view.runs ?? []).filter((x) => PRODUCTION_WORKFLOW_PATHS.includes(x.workflow))
  const naming = prodRuns.filter(names)
  const claims = isObj(view?.production?.claims) ? view.production.claims : null; const claim = claims && Object.hasOwn(claims, p.request_id) ? claims[p.request_id] : null
  const claimExact = isObj(claim) && claim.invalid !== true && claim.request_id === p.request_id && claim.mode === mode && claim.workflow === p.workflow && claim.target_sha === d.target_sha && claim.admission_digest === auth.digest && typeof claim.run_id === 'string'
  const runOk = (x) => x.workflow === p.workflow && x.event === 'workflow_dispatch' && x.head_branch === 'main' && x.actor === actor && x.triggering_actor === actor && x.attempt === 1 && x.request_id === p.request_id
    && x.title_target === (rel ? d.target_sha : d.target_version) && x.workflow_blob_sha === d.workflow_blob_sha && (claim === null || (claimExact && claim.run_id === String(x.id)))
  const ours = naming.filter(runOk); const foreign = naming.filter((x) => !runOk(x))
  // C-4: the fence of THIS workflow, at its own pinned blob, equal to the admitted blob, for the admitted validity
  const wf = view?.production?.workflow_fence?.[mode]
  const fence = wf?.request_expiry === true && typeof wf.blob_sha === 'string' && ownerPinned(opts, wf.blob_sha) && pinnedFor(opts, mode, wf.blob_sha) && wf.blob_sha === d.workflow_blob_sha && Number.isSafeInteger(p.valid_until) && d.valid_until === p.valid_until
    ? { kind: 'workflow_request_expiry', valid_until: p.valid_until, blob_sha: wf.blob_sha, workflow: p.workflow, admission_digest: auth.digest } : null
  const base = { runs: naming.map((x) => x.id).slice(0, 10), admission_digest: auth.digest, ...(claim !== null ? { claim: { exact: claimExact, run_id: claimExact ? claim.run_id : null, ...(claim.moved === true ? { moved: true } : {}) } } : {}), ...(foreign.length ? { runs_naming_request: foreign.map((x) => x.id).slice(0, 10) } : {}), ...(fence ? { fence } : {}) }
  if (foreign.length || ours.length > 1 || (claim !== null && !claimExact)) return { subject, state: 'conflict', remote_version: 'none', details: base }
  if (ours.length === 1) { const r = ours[0]; return { subject, state: 'present', remote_version: `${r.id}.${r.attempt}`, details: { ...base, run_id: String(r.id), status: r.status ?? null, conclusion: r.conclusion ?? null } } }
  if (claimExact) {
    const held = { ...base, run_id: claim.run_id, claim_only: true, completion_unproven: true }
    return opts.claimProvenanceExclusive === true ? { subject, state: 'present', remote_version: `claim.${claim.run_id}`, details: held } : { subject, state: 'conflict', remote_version: 'none', details: { ...held, claim_provenance_unverified: true } }
  }
  // no run and no claim: absent ONLY with complete, demonstrated coverage of THIS workflow's listing back past the dispatch and an exact lookup of OUR claim ref
  const cov = view?.production?.coverage?.[mode]; const checked = Array.isArray(view?.production?.claims_checked) && view.production.claims_checked.includes(p.request_id)
  const covered = view?.production?.effects_listing_complete === true && isObj(cov) && cov.complete === true && Number.isSafeInteger(cov.since) && Number.isSafeInteger(dispatchedAt) && dispatchedAt - LISTING_SKEW_MS >= cov.since && checked
  return covered ? { subject, state: 'absent', remote_version: 'none', details: base } : conflict({ ...base, outside_listing_window: true, ...(checked ? {} : { claim_not_checked: true }) })
}
