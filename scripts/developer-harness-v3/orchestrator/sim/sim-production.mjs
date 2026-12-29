// Developer Harness V3 (D3.7) — SIMULATED production: the existing release, stabilization, automatic-rollback-request and rollback workflows, the public runtime identity endpoints,
// Deploy Health, GitHub Releases. Everything is labelled simulated; no network, Railway, Vercel, Supabase or credential is involved. Modelled from the audited workflows (doc 42 §2):
//   production-release.yml   workflow_dispatch {release_sha, version_bump, automation_source_run_id, reentry_source_run_id}; ONE run at a time (production-deploy, no cancel);
//                            automated provenance is accepted ONLY as the real workflow does today (Release Engineer) — a V3 request is refused unless scenario `v3Mode`
//                            (= proposal P10 applied, labelled) — then eligibility (on main, merged PR, tree(release)==tree(PR head), CI Gate on the release sha, Staging Gate on
//                            the PR head) -> version (next patch) -> DB -> API -> web (API first) -> strict smoke -> tag + GitHub Release -> evidence {disposition, mutations}
//   stabilization            workflow_run after every release: 3 probes, 2 consecutive failures = post_release_regression; partial failures = partial_release_failure
//   auto-rollback request    workflow_run on stabilization: only when `autoRollbackEnabled`, the incident is rollback-class and the database was not mutated
//   production-rollback.yml  workflow_dispatch {target_version, automation_source_run_id}: provenance -> target resolution (a completed Release, on main) -> compatibility (no DB
//                            change) -> API -> web -> verify; never a reverse migration; the open incident is QUARANTINED until a re-entry release
// Faults (scenario.deploy[sha]): ok · api_fail · web_fail · smoke_fail · stale_identity · regression · flaky · db_incompatible · infra_before_production · no_artifact (D3.9); scenario.rollbackFail; outage().
// P10 C2 (scenario `p10Verifier`, with `readerKeys`): a V3 run is checked by the REAL workflow verifier (scripts/production-v3-request.mjs) over this run's inputs, actor,
// attempt, the simulated workflow blob and the simulated run listing. Because every simulated reader document says `simulated: true` and the verifier checks that LAST, the
// labelled simulation accepts a run only when the verifier's SOLE refusal is P10.SIMULATED_ADMISSION_REFUSED; any other refusal refuses the run with that code.
import path from 'node:path'
import { atomicWriteJson, readJsonState } from '../../lib/atomic.mjs'
import { isAncestor } from '../release/merge-lineage.mjs'
import { WORKFLOWS } from '../release/release-contract.mjs'
import { claimDocument, verifyV3ProductionRequest } from '../../../production-v3-request.mjs'
// Gamma C-8 (opt-in scenario `p10Claims`, with `p10Verifier`): after the REAL verifier accepted a V3 request, the simulated workflow CLAIMS it exactly as claimV3Request does — a create-only tag
// `refs/tags/p10-claim/<request_id>` naming a one-file orphan commit whose claim.json is `claimDocument(...)` — BEFORE any production access; a second run of an already claimed request is refused before production
// (P10.REQUEST_ALREADY_CLAIMED). Faults for the F-3 consequences: `claimDelayMs` (the tag becomes visible to reads only later: T-3), `deleteRun(id)` (the run and its artifacts vanish from listings, the claim
// stays: T-4), `cancelBeforeClaim: {cancellingMs}` (the first V3 run is cancelled after verification and BEFORE its claim: it stays `in_progress` while cancelling, then completes `cancelled` with no artifact: T-6).

export const V3_RELEASER = 'patelrep-v3-releaser[bot]'
export const V3_RECOVERY = 'patelrep-v3-recovery[bot]'
export const EXISTING_AUTOMATION = 'patelrep-app[bot]'
export const SIM_P10_BLOB = 'a1'.repeat(20) // the simulated git blob id of the P10 workflow definitions (labelled; the real ids are owner-pinned in the contract)
/** Gamma C-4: the simulated ROLLBACK definition has its own blob (two workflows, two definitions); SIM_P10_BLOB stays the release definition's id. */
export const SIM_P10_ROLLBACK_BLOB = 'b2'.repeat(20)
const DEFAULTS = Object.freeze({ releaseMs: 12 * 60_000, stabilizationMs: 3 * 60_000, rollbackMs: 8 * 60_000, deployHealthEveryMs: 15 * 60_000, autoRollbackEnabled: true, v3Mode: false })
const next = (v) => { const m = /^v(\d+)\.(\d+)\.(\d+)$/.exec(v); return `v${m[1]}.${m[2]}.${Number(m[3]) + 1}` }

export class SimProduction {
  constructor({ dir, clock, github, scenario = {} }) {
    this.file = path.join(dir, 'production.json'); this.clock = clock; this.github = github; this.sc = { ...DEFAULTS, ...scenario }
    const r = readJsonState(this.file)
    const base = github.s.main // production starts on the release of the initial main
    this.s = r.ok ? r.value : { simulated: true, n: { run: 70000 }, runtime: { sha: base, version: 'v1.8.0', web_sha: base, web_version: 'v1.8.0', health: 'ok', db: 'ok', schema: 'compatible' },
      releases: [{ tag: 'v1.8.0', sha: base, draft: false }], runs: [], artifacts: {}, incidents: [], deploy_health: [], ops: [], last_health_at: clock(), down: false }
    this.save()
  }
  save() { atomicWriteJson(this.file, this.s) }
  outage(on = true) { this.s.down = on; this.save() } // the public endpoints and the production run listing are unreachable (provider outage)

  /** The workflow_dispatch API (called through SimGitHub.call with a production-scoped credential). Returns nothing: GitHub answers 204. */
  dispatch(workflow, inputs, { actor }) {
    if (![WORKFLOWS.release, WORKFLOWS.rollback].includes(workflow)) throw Object.assign(new Error('GITHUB.WORKFLOW_NOT_DISPATCHABLE'), { status: 404, code: 'GITHUB.WORKFLOW_NOT_DISPATCHABLE' })
    const run = { id: (this.s.n.run += 1), workflow, event: 'workflow_dispatch', head_branch: 'main', inputs: { ...inputs }, actor, attempt: 1, status: 'queued', conclusion: null, created_at: this.clock(), head_sha: this.github.s.main } // the commit of `main` the dispatch ran on
    this.s.runs.push(run); this.s.ops.push({ op: 'dispatch', workflow, at: this.clock(), inputs: { ...inputs } }); this.save(); return run.id
  }
  /** P10 (simulated): a request carrying `admission_valid_until` is refused when the run STARTS after it. */
  #expired(run) { const v = run.inputs.admission_valid_until; return this.sc.v3Mode === true && this.sc.requestExpiry !== false && v !== undefined && (run.started_at ?? this.clock()) > Number(v) }
  #artifact(runId, name, value) { (this.s.artifacts[runId] ??= {})[name] = value }
  #openIncident() { return this.s.incidents.find((i) => i.state === 'open') ?? null }
  #provenance(run) {
    const src = run.inputs.automation_source_run_id
    if (!src) return { mode: 'manual', ok: run.actor === 'owner' }
    if (run.workflow === WORKFLOWS.rollback && run.actor === EXISTING_AUTOMATION && this.s.runs.some((r) => r.workflow === WORKFLOWS.auto_rollback_request && String(r.id) === String(src))) return { mode: 'automated_incident', ok: true }
    // P10 (design, labelled): a V3 identity's request is accepted only in v3Mode, only from the V3 App of THAT role, with a V3 request id
    const v3 = this.sc.v3Mode === true && /^v3-(rel|rec)-[0-9a-f]{16,}$/.test(src) && run.actor === (run.workflow === WORKFLOWS.release ? V3_RELEASER : V3_RECOVERY)
    if (v3 && this.sc.p10Verifier === true) { const p = this.#p10(run); return { mode: 'v3_request', ok: p.ok, code: p.code, verified: p.verified ?? null } }
    return { mode: v3 ? 'v3_request' : 'automated_unverified', ok: v3 }
  }
  /** The simulated run name exactly as the workflows' `run-name` renders it. */
  #title(run) { const i = run.inputs; const src = i.automation_source_run_id ? ` (automated request from run ${i.automation_source_run_id})` : ''; return run.workflow === WORKFLOWS.release ? `Production Release ${i.release_sha || 'main-tip'}${src}` : `Production Rollback ${i.target_version}${src}` }
  /** W8: the git blob of the simulated P10 workflow file of `which` (release | rollback) — what the reader reads at main and what the workflow's own checkout has. `scenario.workflowBlobs` (set by the release harness from its ONE
   *  effective contract: the owner-pinned ids of the repository contract, which on main 1d0646ee ARE the content-addressed blobs of the two workflow files) or the labelled simulated id. */
  #blob(which) { const b = this.sc.workflowBlobs?.[which]; return typeof b === 'string' ? b : SIM_P10_BLOB }
  /** P10 C2: the REAL verifier, labelled acceptance of exactly the simulation flag (see the header). */
  #p10(run) {
    const mode = run.workflow === WORKFLOWS.release ? 'release' : 'rollback'
    const listing = this.s.runs.filter((r) => r.workflow === run.workflow).map((r) => ({ id: r.id, display_title: this.#title(r), created_at: new Date(r.created_at).toISOString() }))
    const r = verifyV3ProductionRequest({ mode, inputs: run.inputs, actor: run.actor, triggeringActor: run.actor, runAttempt: run.attempt, runId: run.id, artifact: run.inputs.admission_artifact, readerKeys: this.sc.readerKeys ?? null,
      now: run.started_at ?? this.clock(), workflowBlobSha: this.#blob(mode), priorRuns: listing, listingComplete: true })
    run.p10 = r.ok ? 'OK' : r.code
    return r.ok || r.code === 'P10.SIMULATED_ADMISSION_REFUSED' ? { ok: true, verified: r.ok ? { request_id: r.request_id, admission_digest: r.admission_digest, target_sha: r.target_sha } : null } : { ok: false, code: r.code }
  }
  /** Gamma C-8: the create-only claim of a VERIFIED live request (only under `p10Claims`; a simulated admission is never claimed). @returns {null|string} null = claimed (or no claim in this scenario), else the refusal */
  #claim(run, mode, prov) {
    if (this.sc.p10Claims !== true || !prov.verified) return null
    const req = prov.verified.request_id; const claims = (this.s.claims ??= {})
    if (Object.hasOwn(claims, req)) return 'REQUEST_ALREADY_CLAIMED' // GitHub answers 422 "Reference already exists": the request was claimed by an earlier run
    const now = this.clock(); claims[req] = { doc: claimDocument({ mode, requestId: req, targetSha: prov.verified.target_sha, admissionDigest: prov.verified.admission_digest, runId: run.id }), run_id: run.id, at: now, visible_at: now + (this.sc.claimDelayMs ?? 0) }
    run.claimed = true; return null
  }
  /** Gamma C-8 (T-4): the run is deleted (its listing entry and its artifacts vanish; GitHub deletes a run's artifacts with it); a claim it wrote stays. */
  deleteRun(runId) { const run = this.s.runs.find((r) => r.id === runId); if (!run) return false; run.deleted = true; delete this.s.artifacts[runId]; this.save(); return true }
  #finish(run, conclusion, evidence) { run.status = 'completed'; run.conclusion = conclusion; run.completed_at = this.clock(); this.#artifact(run.id, run.workflow === WORKFLOWS.release ? 'production-release-evidence' : 'production-rollback-evidence', evidence) }

  #startRelease(run) {
    const g = this.github.s; const i = run.inputs; const prov = this.#provenance(run)
    const ev = { schema: 'patelrep.production-release-evidence.v1', simulated: true, run: { id: run.id, attempt: 1 }, source: { mode: prov.mode, automation_source_run_id: i.automation_source_run_id ?? null, version_bump: i.version_bump, reentry: { present: !!i.reentry_source_run_id } },
      candidate: { eligible: false, release_sha: i.release_sha, pr_number: null, version: null }, previous_release: { tag: this.s.releases.at(-1).tag, sha: this.s.releases.at(-1).sha }, database_pending: false,
      mutations: { database: 'not_proven', api: 'not_started', web: 'not_started', release_record: 'not_created' }, production_verified: false, disposition: 'refused_before_release_eligibility' }
    run.plan = { ev }
    if (!prov.ok) return { refuse: prov.code ?? 'PROVENANCE_REFUSED' }
    if (this.#expired(run)) return { refuse: 'REQUEST_EXPIRED' } // P10 (simulated): the workflow's FIRST step refuses a request after its valid_until — before any production access
    if (prov.verified && this.sc.cancelBeforeClaim && !this.s.n.cancelled_before_claim) { this.s.n.cancelled_before_claim = 1; return { cancel: true } } // Gamma C-8 T-6: cancelled between verification and claim
    { const c = this.#claim(run, 'release', prov); if (c) return { refuse: c } } // Gamma C-8: the claim, before any production access
    const inc = this.#openIncident()
    if (inc && i.reentry_source_run_id !== String(inc.rollback_run_id)) return { refuse: 'REENTRY_REQUIRED' } // an open automated-rollback incident blocks every automated release without re-entry
    const pr = g.prs.find((p) => p.merged && p.merge_commit_sha === i.release_sha)
    const ciOk = g.checks.some((c) => c.name === 'CI Gate' && c.head_sha === i.release_sha && c.conclusion === 'success')
    const stOk = pr && g.checks.some((c) => c.name === 'Staging Gate' && c.head_sha === pr.head_sha && c.conclusion === 'success')
    const treeOk = pr && g.commits?.[i.release_sha]?.tree === g.commits?.[pr.head_sha]?.tree
    if (!isAncestor(g.commits, i.release_sha, g.main) || !pr || !ciOk || !stOk || !treeOk || i.version_bump !== 'patch') return { refuse: 'NOT_ELIGIBLE', why: { pr: !!pr, ciOk, stOk, treeOk } }
    ev.candidate = { eligible: true, release_sha: i.release_sha, pr_number: pr.number, version: next(this.s.releases.at(-1).tag) }
    // the outcome of THIS deployment attempt: per sha, else the n-th entry of deployPlan (per eligible release run), else the default
    const n = (this.s.n.eligible = (this.s.n.eligible ?? 0) + 1) - 1
    run.plan.fault = this.sc.deploy?.[i.release_sha] ?? (Array.isArray(this.sc.deployPlan) ? this.sc.deployPlan[Math.min(n, this.sc.deployPlan.length - 1)] : null) ?? this.sc.deploy?.default ?? 'ok'
    return { ok: true }
  }
  #completeRelease(run) {
    const ev = run.plan.ev; const i = run.inputs; const fault = run.plan.fault ?? 'ok'; const v = ev.candidate.version
    if (fault === 'infra_before_production') { ev.disposition = 'refused_before_release_eligibility'; ev.mutations.database = 'not_proven'; return this.#finish(run, 'failure', ev) }
    if (fault === 'db_incompatible') { ev.database_pending = true; ev.mutations.database = 'not_proven'; ev.disposition = 'failed_or_partial'; return this.#finish(run, 'failure', ev) } // the DB preflight hard-stops: nothing deployed
    ev.mutations.database = fault === 'regression_with_migration' ? 'verified_applied' : 'no_change'; if (fault === 'regression_with_migration') ev.database_pending = true
    if (fault === 'api_fail') { ev.mutations.api = 'unknown_after_attempt'; ev.disposition = 'failed_or_partial'; this.s.runtime.health = 'degraded'; return this.#finish(run, 'failure', ev) }
    Object.assign(this.s.runtime, { sha: fault === 'stale_identity' ? this.s.runtime.sha : i.release_sha, version: fault === 'stale_identity' ? this.s.runtime.version : v }); ev.mutations.api = 'deployed_and_verified'
    if (fault === 'web_fail') { ev.mutations.web = 'unknown_after_attempt'; ev.disposition = 'failed_or_partial'; return this.#finish(run, 'failure', ev) }
    Object.assign(this.s.runtime, { web_sha: this.s.runtime.sha, web_version: this.s.runtime.version }); ev.mutations.web = 'deployed_and_verified'
    if (fault === 'smoke_fail' || fault === 'stale_identity') { if (fault === 'smoke_fail') this.s.runtime.health = 'degraded'; ev.disposition = 'failed_or_partial'; return this.#finish(run, 'failure', ev) }
    this.s.releases.push({ tag: v, sha: i.release_sha, draft: false }); ev.mutations.release_record = 'created'; ev.production_verified = true; ev.disposition = 'released'
    if (fault === 'regression' || fault === 'regression_with_migration') this.s.runtime.health = 'degraded'
    if (fault === 'no_artifact') { run.status = 'completed'; run.conclusion = 'success'; run.completed_at = this.clock(); return } // D3.9 R-47: a SUCCESSFUL run whose evidence artifact never appears (upload lost); `ev` stays on run.plan for a later upload
    return this.#finish(run, 'success', ev)
  }
  #stabilize(src) {
    const ev = this.s.artifacts[src.id]?.['production-release-evidence']; if (!ev) return
    const fault = src.plan?.fault ?? 'ok'
    const classification = ev.disposition === 'released' ? 'stabilize_released' : ev.disposition.startsWith('refused') ? 'refused_no_incident' : ev.mutations.api !== 'not_started' ? 'partial_release_failure' : 'pre_production_failure_no_incident'
    const probes = classification !== 'stabilize_released' ? [] : ['regression', 'regression_with_migration'].includes(fault) ? [false, false, false] : fault === 'flaky' ? [true, false, true] : [true, true, true]
    const outcome = classification !== 'stabilize_released' ? null : probes.some((x, k) => !x && probes[k + 1] === false) ? 'post_release_regression' : probes.includes(false) ? 'transient_unconfirmed' : 'stable'
    const st = { id: (this.s.n.run += 1), workflow: WORKFLOWS.stabilization, event: 'workflow_run', source_run_id: src.id, status: 'completed', conclusion: 'success', created_at: this.clock(), completed_at: this.clock() + this.sc.stabilizationMs }
    this.s.runs.push(st)
    this.#artifact(st.id, 'production-release-stabilization', { schema: 'patelrep.production-release-stabilization.v1', simulated: true, source_release: { run_id: src.id }, candidate: ev.candidate, previous_release: ev.previous_release,
      release_state: { disposition: ev.disposition, production_verified: ev.production_verified, mutations: ev.mutations }, classification, stabilization: { outcome, probes: probes.map((ok, k) => ({ attempt: k + 1, ok })) } })
    const incident = classification === 'partial_release_failure' || outcome === 'post_release_regression'
    if (incident) {
      const inc = { id: `inc-${st.id}`, release_run_id: src.id, stabilization_run_id: st.id, failed_sha: ev.candidate.release_sha, previous: ev.previous_release, class: classification === 'partial_release_failure' ? 'partial_release_failure' : 'post_release_regression', state: 'open', rollback_run_id: null, opened_at: this.clock() }
      this.s.incidents.push(inc); this.#artifact(st.id, 'production-release-incident', { schema: 'patelrep.production-incident.v1', simulated: true, ...inc })
      if (this.sc.autoRollbackEnabled === true && ev.mutations.database === 'no_change') { // the EXISTING automatic rollback request (policy: enabled, rollback-class, no DB change)
        const rq = { id: (this.s.n.run += 1), workflow: WORKFLOWS.auto_rollback_request, event: 'workflow_run', source_run_id: st.id, status: 'completed', conclusion: 'success', created_at: this.clock() }
        this.s.runs.push(rq); const rid = this.dispatch(WORKFLOWS.rollback, { target_version: ev.previous_release.tag, automation_source_run_id: String(rq.id) }, { actor: EXISTING_AUTOMATION }); inc.rollback_run_id = rid
      }
    } else if (ev.source.reentry?.present && ['stable', 'transient_unconfirmed'].includes(outcome)) { const inc = this.s.incidents.find((x) => x.state === 'open'); if (inc) { inc.state = 'closed'; inc.closed_by_release_run_id = src.id } } // closeout
  }
  #rollback(run) {
    const prov = this.#provenance(run); const i = run.inputs; const target = this.s.releases.find((r) => r.tag === i.target_version && !r.draft)
    const ev = { schema: 'patelrep.production-rollback-evidence.v1', simulated: true, source: { mode: prov.mode, automation_source_run_id: i.automation_source_run_id ?? null }, before_runtime: { state: 'proven', sha: this.s.runtime.sha, version: this.s.runtime.version },
      target: { requested_version: i.target_version, resolved: !!target, version: target?.tag ?? null, sha: target?.sha ?? null }, mutations: { database: 'not_mutated_by_workflow', release_record: 'not_created_by_workflow' }, after_runtime: { state: 'unproven' }, disposition: 'refused_before_production_access' }
    if (!prov.ok) { if (prov.code) ev.refusal = prov.code; return this.#finish(run, 'failure', ev) }
    if (this.#expired(run)) { ev.disposition = 'refused_request_expired'; return this.#finish(run, 'failure', ev) }
    { const c = this.#claim(run, 'rollback', prov); if (c) { ev.refusal = c; return this.#finish(run, 'failure', ev) } } // Gamma C-8: the claim, before any production access
    if (!target || !isAncestor(this.github.s.commits, target.sha, this.github.s.main)) { ev.disposition = 'refused_before_target_resolution'; return this.#finish(run, 'failure', ev) }
    const failed = this.s.runs.filter((r) => r.workflow === WORKFLOWS.release && r.status === 'completed').at(-1); const fev = failed ? this.s.artifacts[failed.id]?.['production-release-evidence'] : null
    if (fev && fev.mutations.database !== 'no_change') { ev.disposition = 'refused_before_deployment'; return this.#finish(run, 'failure', ev) } // compatibility: never a reverse migration
    if (this.sc.rollbackFail) { ev.disposition = 'failed_or_partial'; return this.#finish(run, 'failure', ev) }
    Object.assign(this.s.runtime, { sha: target.sha, version: target.tag, web_sha: target.sha, web_version: target.tag, health: 'ok' })
    ev.after_runtime = { state: 'verified_target', sha: target.sha, version: target.tag }; ev.disposition = 'restored'
    const inc = this.s.incidents.find((x) => x.state === 'open'); if (inc) { inc.rollback_run_id = run.id; inc.quarantined = true }
    return this.#finish(run, 'success', ev)
  }

  /** D3.9 R-47 test hook: the evidence artifact of a `no_artifact` release run is uploaded LATE (then the existing stabilization workflow runs on it, as it would after a re-upload). */
  uploadLateArtifact(runId) { const run = this.s.runs.find((r) => r.id === runId && r.workflow === WORKFLOWS.release && r.status === 'completed'); if (!run?.plan?.ev || this.s.artifacts[runId]?.['production-release-evidence']) return false; this.#artifact(run.id, 'production-release-evidence', run.plan.ev); this.#stabilize(run); return true }

  /** Progress every run to now (deterministic; ONE production run at a time). */
  tick() {
    const now = this.clock()
    for (let guard = 0; guard < 20; guard += 1) {
      const running = this.s.runs.find((r) => [WORKFLOWS.release, WORKFLOWS.rollback].includes(r.workflow) && r.status === 'in_progress')
      if (running) {
        if (running.completes_at > now) break
        if (running.cancelling_until != null) { running.status = 'completed'; running.conclusion = 'cancelled'; running.completed_at = running.completes_at; continue } // Gamma C-8 T-6: terminal only now; no artifact, nothing deployed
        if (running.workflow === WORKFLOWS.release) { this.#completeRelease(running); running.completed_at = running.completes_at; this.#stabilize(running) } else { this.#rollback(running); running.completed_at = running.completes_at }
        continue
      }
      const q = this.s.runs.find((r) => [WORKFLOWS.release, WORKFLOWS.rollback].includes(r.workflow) && r.status === 'queued'); if (!q) break
      q.status = 'in_progress'; q.started_at = Math.max(q.created_at, ...this.s.runs.filter((r) => r.completed_at != null && r.workflow !== WORKFLOWS.stabilization && r.workflow !== WORKFLOWS.auto_rollback_request).map((r) => r.completed_at))
      if (q.workflow === WORKFLOWS.release) { const s = this.#startRelease(q); if (s.cancel) { q.cancel_requested_at = q.started_at; q.cancelling_until = q.completes_at = q.started_at + (this.sc.cancelBeforeClaim.cancellingMs ?? 0); continue } if (!s.ok) { q.plan.ev.refusal = s.refuse; this.#finish(q, 'failure', q.plan.ev); q.completed_at = q.started_at; this.#stabilize(q); continue } q.completes_at = q.started_at + this.sc.releaseMs }
      else q.completes_at = q.started_at + this.sc.rollbackMs
    }
    while (this.s.last_health_at + this.sc.deployHealthEveryMs <= now) { this.s.last_health_at += this.sc.deployHealthEveryMs; this.s.deploy_health.push({ at: this.s.last_health_at, ok: this.s.runtime.health === 'ok', sha: this.s.runtime.sha }) }
    this.save()
  }
  /** What the PUBLIC endpoints and the read-only workflow listing show (the reader's view). Throws during an outage. */
  view() {
    if (this.s.down) throw Object.assign(new Error('PRODUCTION.UNREACHABLE'), { code: 'PRODUCTION.UNREACHABLE' })
    this.tick(); const s = structuredClone(this.s); const vis = (r) => r.deleted !== true && (r.workflow !== WORKFLOWS.stabilization || r.completed_at <= this.clock())
    const rt = s.runtime
    return { simulated: true, at: this.clock(), workflow_fence: this.sc.v3Mode === true && this.sc.requestExpiry !== false ? { release: { request_expiry: true, blob_sha: this.#blob('release') }, rollback: { request_expiry: true, blob_sha: this.#blob('rollback') } } : {}, releases: s.releases, runs: s.runs.filter(vis), artifacts: Object.fromEntries(Object.entries(s.artifacts).filter(([id]) => vis(s.runs.find((r) => String(r.id) === String(id)) ?? {}))), incidents: s.incidents, deploy_health: s.deploy_health.slice(-20),
      runtime: { api: { status: rt.health === 'ok' ? 'ok' : 'degraded', db: rt.db, environment: 'production', release_sha: rt.sha, release_version: rt.version }, ready: { status: rt.health === 'ok' ? 'ready' : 'not_ready', database: rt.schema, release_sha: rt.sha, release_version: rt.version }, web: { release_sha: rt.web_sha, release_version: rt.web_version, api_url: this.sc.apiUrlMissing ? undefined : this.sc.apiUrlDrift ? 'https://retired-api.example.invalid' : 'https://noble-cooperation-production.up.railway.app' } } }
  }
}
