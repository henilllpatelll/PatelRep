// Developer Harness V3 (D3.6) — SIMULATED GitHub + shared staging (every output is labelled simulated; no network, no credential, no real repository).
//
// It models what the delivery path must survive, taken from the audited workflows (doc 31): pushes never to `main` and never non-fast-forward; one open PR per head branch
// ("A pull request already exists"); CI on every PR head with `ci-<ref>` cancel-in-progress; CI Gate + the four Mobile CI checks from the github-actions app (15368);
// Staging Candidate started by a successful PR CI run, ONE shared `staging-release-candidate` group (cancel false) with ONE running and ONE PENDING run where a newer pending
// run REPLACES the older one; a Staging Gate check bound to the head SHA; foreign staging runs of other PRs; re-runs of failed jobs; workflow_dispatch of staging by PR number.
// Faults: lost responses after the effect, rejections before it, hangs (cancellable only through the AbortSignal), crashes after the effect, rate limits, eventual-consistency read
// lag, spoofed check runs from another app. State is a persistent JSON file, so a restarted controller sees what really happened while it was down.
import { createHash } from 'node:crypto'
import path from 'node:path'
import { atomicWriteJson, readJsonState } from '../../lib/atomic.mjs'
import { sha1 } from './sim-world.mjs'
import { SIMULATED_COMPLIANT_SETTINGS } from '../release/merge-strategy.mjs'

export const ACTIONS_APP_ID = 15368
export const CI_WORKFLOW = '.github/workflows/ci.yml'
export const MOBILE_WORKFLOW = '.github/workflows/mobile-ci.yml'
export const STAGING_WORKFLOW = '.github/workflows/staging-candidate.yml'
export const MOBILE_CHECKS = Object.freeze(['Mobile CI Workflow Contract', 'Mobile / Type-check', 'Mobile / Lint', 'Mobile / Jest'])
export class SimCrash extends Error { constructor(op) { super(`SIM.CRASH_AFTER_EFFECT:${op}`); this.code = 'SIM_CRASH' } }
const err = (status, code, extra = {}) => Object.assign(new Error(code), { status, code, ...extra })

const DEFAULTS = Object.freeze({ ciMs: 8 * 60_000, stagingMs: 20 * 60_000, readLagMs: 0, rate: { limit: 5000, windowMs: 3600_000 }, allowedMergeMethods: Object.freeze(['merge']) })
// D3.7: each write operation needs the credential of ITS role: the publisher's credential can never merge, the merger's can never release, and so on (credential separation)
export const OP_SCOPE = Object.freeze({ push_ref: 'publisher', create_pull: 'publisher', update_pull: 'publisher', mark_ready: 'publisher', rerun_failed_jobs: 'publisher', dispatch_staging: 'publisher', merge_pull: 'merge' })
export const WORKFLOW_SCOPE = Object.freeze({ '.github/workflows/production-release.yml': 'production_release', '.github/workflows/production-rollback.yml': 'production_recovery' })
export const SCOPE_ACTOR = Object.freeze({ merge: 'patelrep-v3-merger[bot]', production_release: 'patelrep-v3-releaser[bot]', production_recovery: 'patelrep-v3-recovery[bot]' })

export class SimGitHub {
  #acq = 0
  /** `ancestry(sha)` -> {base, tree}|null: the simulator's model of git ancestry for candidate heads (what the git graph would show); `attachProduction(p)`: a SimProduction (D3.7). */
  constructor({ dir, clock, repository = 'henilllpatelll/PatelRep', mainSha, scenario = {}, ancestry = null }) {
    this.file = path.join(dir, 'github.json'); this.clock = clock; this.repository = repository; this.sc = { ...DEFAULTS, ...scenario }; this.ancestry = ancestry; this.production = null
    const r = readJsonState(this.file)
    this.s = r.ok ? r.value : { simulated: true, n: { pr: 100, run: 5000, check: 9000 }, main: mainSha, refs: {}, refLog: {}, prs: [], runs: [], checks: [], rate: { used: 0, window_start: clock() }, faults: {}, ops: [], counters: {} }
    this.s.commits ??= { [this.s.main]: { parents: [], tree: sha1(`tree:${this.s.main}`) } }
    this.save()
  }
  attachProduction(p) { this.production = p }
  save() { atomicWriteJson(this.file, this.s) }
  // ------------------------------------------------------------- INT-05: workflow DEFINITIONS (blob ids) and check suites, as a reader would observe them
  /** The blob of `wf` on main now (a version counter the scenario bumps when main changes the workflow file). */
  #mainBlob(wf) { return sha1(`workflow:${wf}:v${this.s.workflow_versions?.[wf] ?? 1}`) }
  /** The blob a run of `head` executes: main's, unless the candidate changed the file (scenario `candidateWorkflows`: paths every PR head modifies, or `modifyCandidateWorkflow`). */
  #runBlob(wf, head, branch) { const changed = (branch !== 'main' && (this.sc.candidateWorkflows ?? []).includes(wf)) || this.s.candidate_workflows?.[head]?.includes(wf); return changed ? sha1(`candidate:${head}:${wf}`) : this.#mainBlob(wf) }
  /** main changes a workflow file (a trusted change): runs created before it carry the old blob, so they no longer match trusted main (they must be re-run on an updated head). */
  changeMainWorkflow(wf) { (this.s.workflow_versions ??= {})[wf] = (this.s.workflow_versions[wf] ?? 1) + 1; this.save() }
  /** the candidate head `head` carries its own copy of `wf` (an authorized protected change, or an attack): its CI runs execute THAT definition. */
  modifyCandidateWorkflow(head, wf) { ((this.s.candidate_workflows ??= {})[head] ??= []).push(wf); this.save() }
  #newRun(r) { const id = (this.s.n.run += 1); return { id, ...r, check_suite_id: 70_000_000 + id, ...(r.workflow === STAGING_WORKFLOW ? {} : { workflow_blob_sha: this.#runBlob(r.workflow, r.head_sha, r.head_branch) }) } }
  // ------------------------------------------------------------- fault injection (tests)
  inject(op, fault, times = 1) { this.s.faults[op] = { fault, times }; this.save() }
  #fault(op) { const f = this.s.faults[op]; if (!f || f.times <= 0) return null; f.times -= 1; if (f.times === 0) delete this.s.faults[op]; return f.fault }
  #rate() {
    const now = this.clock(); const R = this.s.rate
    if (now - R.window_start >= this.sc.rate.windowMs) { R.window_start = now; R.used = 0 }
    R.used += 1
    if (R.used > this.sc.rate.limit) throw err(403, 'GITHUB.RATE_LIMITED', { rate_limited: true, reset_at: R.window_start + this.sc.rate.windowMs })
  }
  advanceMain(sha) { (this.s.commits ??= {})[sha] ??= { parents: [this.s.main], tree: sha1(`tree:${sha}`) }; this.s.main = sha; this.s.refLog.main = [...(this.s.refLog.main ?? []), { sha, at: this.clock() }]; this.save() }
  /** D3.7: an independently authorized actor merges the PR (e.g. the owner in the GitHub UI). The same remote checks apply; the actor is recorded. */
  foreignMerge(number, { actor = 'owner', method = 'merge' } = {}) { this.#tick(); const pr = this.s.prs.find((p) => p.number === number); const r = this.#apply('merge_pull', { number, sha: pr?.head_sha, merge_method: method, actor }); this.s.ops.push({ op: 'merge_pull', at: this.clock(), foreign: true, args: { number, actor } }); this.save(); return r }
  /** Another actor (e.g. the Release Engineer) pushes onto a branch: the delivery path must detect a foreign head before any mutation. */
  foreignPush(branch, sha) { this.#setRef(branch, sha); this.save() }
  /** Another PR occupies shared staging for `ms` (a foreign Staging Candidate run). */
  foreignStaging(ms) { this.#tick(); this.#queueStaging({ pr_number: 1, head_sha: sha1(`foreign:${this.clock()}`), foreign: true, duration: ms }); this.save() }

  // ------------------------------------------------------------- the trusted publisher's write path (credential held by the publisher adapter only)
  async call(op, args, { signal, credential } = {}) {
    if (credential?.simulated !== true || typeof credential?.scope !== 'string') throw err(401, 'GITHUB.UNAUTHENTICATED')
    const need = op === 'dispatch_workflow' ? WORKFLOW_SCOPE[args?.workflow] : OP_SCOPE[op]
    if (credential.scope !== (need ?? 'publisher')) throw err(403, 'GITHUB.CREDENTIAL_SCOPE_DENIED') // a credential of another role is refused BEFORE any effect
    this.#rate(); this.#tick()
    const fault = this.#fault(op)
    if (fault === 'reject') { this.save(); throw err(422, 'GITHUB.VALIDATION_FAILED', { before_effect: true }) }
    if (fault === 'timeout_before') { this.save(); throw err(0, 'ETIMEDOUT') }
    if (fault === 'crash_before') { this.save(); throw new SimCrash(op) } // the controller dies after sending, before any effect and before any outcome is recorded
    // a server-side effect that lands LATER than the client's failure (queueing / retry inside the remote): the client sees an error NOW, the remote applies the request at `delayedEffectMs`
    if (fault === 'delay_effect') { (this.s.pending ??= []).push({ op, args: { ...args }, at: this.clock() + (this.sc.delayedEffectMs ?? 300_000) }); this.save(); throw err(0, 'ECONNRESET') }
    if (fault === 'hang') { this.save(); return new Promise((_, rej) => { signal?.addEventListener('abort', () => rej(err(0, 'ABORTED_BY_CALLER')), { once: true }) }) }
    const result = this.#apply(op, args)
    this.s.ops.push({ op, at: this.clock(), args: { ...args, body: undefined } }); this.save()
    if (fault === 'lose_response') throw err(0, 'ECONNRESET')
    if (fault === 'crash_after') throw new SimCrash(op)
    return result
  }
  #apply(op, a) {
    if (op === 'push_ref') {
      if (!/^dh3\/[a-z0-9-]{1,80}$/.test(a.branch ?? '')) throw err(422, 'GITHUB.REF_NAME_INVALID')
      if (a.branch === 'main') throw err(403, 'GITHUB.PROTECTED_BRANCH')
      const cur = this.s.refs[a.branch]?.sha ?? null
      if (cur !== (a.expected_old ?? null)) throw err(422, 'GITHUB.NOT_FAST_FORWARD') // never a force push
      this.#setRef(a.branch, a.sha); return { ref: a.branch, sha: a.sha }
    }
    if (op === 'create_pull') {
      if (a.base !== 'main') throw err(422, 'GITHUB.BASE_INVALID')
      if (this.s.prs.some((p) => p.head_ref === a.head && p.state === 'open')) throw err(422, 'GITHUB.PULL_ALREADY_EXISTS')
      const head = this.s.refs[a.head]?.sha; if (!head) throw err(422, 'GITHUB.HEAD_UNKNOWN')
      const pr = { number: (this.s.n.pr += 1), head_ref: a.head, head_sha: head, base_ref: 'main', draft: a.draft === true, state: 'open', title: a.title, body_digest: a.body_digest, author: 'patelrep-v3-publisher[bot]', created_at: this.clock(), updated_at: this.clock() }
      this.s.prs.push(pr); this.#startCi(pr); return { number: pr.number }
    }
    if (op === 'update_pull') { const pr = this.#pr(a.number); pr.title = a.title; pr.body_digest = a.body_digest; pr.updated_at = this.clock(); return { number: pr.number } }
    if (op === 'mark_ready') { const pr = this.#pr(a.number); pr.draft = false; pr.updated_at = this.clock(); return { number: pr.number } }
    if (op === 'rerun_failed_jobs') {
      const run = this.s.runs.find((r) => r.id === a.run_id); if (!run || run.status !== 'completed' || run.conclusion === 'success') throw err(422, 'GITHUB.RUN_NOT_RERUNNABLE')
      if (run.attempt !== a.attempt) throw err(422, 'GITHUB.RUN_ATTEMPT_CHANGED')
      run.attempt += 1; run.status = 'in_progress'; run.conclusion = null; run.started_at = this.clock(); run.completes_at = this.clock() + this.sc.ciMs; return { run_id: run.id, attempt: run.attempt }
    }
    if (op === 'dispatch_staging') {
      // R-25 (staging-candidate.yml `head_sha` input): the run is bound to the REQUESTED head, never to whatever the PR head is now; a malformed head is refused by the workflow
      // before any staging work (modelled as a refused dispatch), and a head that differs from the PR head at resolution is ineligible (see the resolve step below).
      // A dispatch WITHOUT the input is the legacy manual-caller behaviour (current PR head); the V3 adapter never sends one.
      const pr = this.#pr(a.pr_number)
      if (a.head_sha !== undefined && (typeof a.head_sha !== 'string' || !/^[0-9a-f]{40}$/.test(a.head_sha))) throw err(422, 'GITHUB.DISPATCH_INPUT_INVALID')
      this.#queueStaging({ pr_number: pr.number, head_sha: a.head_sha ?? pr.head_sha, dispatched: true, requested_head: a.head_sha ?? null }); return { accepted: true }
    }
    if (op === 'merge_pull') {
      // the PR merge API (PUT /pulls/{n}/merge with sha= and merge_method): head pin, required checks, strict up-to-date, no draft; the RESPONSE carries {sha, merged, message} only
      const pr = this.s.prs.find((p) => p.number === a.number); if (!pr) throw err(404, 'GITHUB.PULL_NOT_FOUND')
      if (pr.merged) throw err(405, 'GITHUB.ALREADY_MERGED')
      if (pr.state !== 'open') throw err(405, 'GITHUB.PULL_CLOSED')
      if (pr.draft) throw err(405, 'GITHUB.PULL_IS_DRAFT')
      if (a.sha !== pr.head_sha) throw err(409, 'GITHUB.HEAD_MODIFIED')
      if (!this.sc.allowedMergeMethods.includes(a.merge_method)) throw err(405, 'GITHUB.MERGE_METHOD_NOT_ALLOWED')
      const ok = (name) => this.s.checks.some((c) => c.name === name && c.head_sha === pr.head_sha && c.app_id === ACTIONS_APP_ID && c.conclusion === 'success')
      if (!ok('CI Gate') || !ok('Staging Gate')) throw err(405, 'GITHUB.REQUIRED_CHECKS_NOT_PASSING')
      if ((this.sc.mergeConflicts ?? []).includes(pr.number)) throw err(405, 'GITHUB.MERGE_CONFLICT')
      const anc = this.ancestry?.(pr.head_sha); if (!anc) throw err(422, 'GITHUB.HEAD_UNKNOWN')
      if (anc.base !== this.s.main) throw err(405, 'GITHUB.BRANCH_NOT_UP_TO_DATE') // the strict main ruleset
      this.s.commits[pr.head_sha] ??= { parents: [anc.base], tree: anc.tree }
      const parents = a.merge_method === 'squash' ? [this.s.main] : [this.s.main, pr.head_sha]
      const sha = sha1(`merge:${a.merge_method}:${pr.number}:${this.s.main}:${pr.head_sha}`)
      this.s.commits[sha] = { parents, tree: anc.tree, pr_number: pr.number }
      Object.assign(pr, { state: 'closed', merged: true, merge_commit_sha: sha, merged_by: a.actor ?? SCOPE_ACTOR.merge, merged_at: this.clock(), updated_at: this.clock() })
      this.s.main = sha; this.s.refLog.main = [...(this.s.refLog.main ?? []), { sha, at: this.clock() }]
      if (!this.sc.ciDisabled) this.s.runs.push(this.#newRun({ workflow: CI_WORKFLOW, event: 'push', head_sha: sha, head_branch: 'main', pr_number: null, attempt: 1, status: 'in_progress', conclusion: null, created_at: this.clock(), started_at: this.clock(), completes_at: this.clock() + this.sc.ciMs }))
      return { sha, merged: true, message: 'Pull Request successfully merged' }
    }
    if (op === 'dispatch_workflow') {
      if (!this.production) throw err(404, 'GITHUB.WORKFLOW_NOT_FOUND')
      if (a.ref !== 'main') throw err(422, 'GITHUB.DISPATCH_REF_INVALID')
      this.production.dispatch(a.workflow, a.inputs ?? {}, { actor: SCOPE_ACTOR[WORKFLOW_SCOPE[a.workflow]] }); return {} // 204 No Content
    }
    throw err(404, 'GITHUB.UNKNOWN_OPERATION')
  }
  #pr(n) { const pr = this.s.prs.find((p) => p.number === n && p.state === 'open'); if (!pr) throw err(404, 'GITHUB.PULL_NOT_FOUND'); return pr }
  #setRef(branch, sha) {
    this.s.refs[branch] = { sha, updated_at: this.clock() }; this.s.refLog[branch] = [...(this.s.refLog[branch] ?? []), { sha, at: this.clock() }]
    const pr = this.s.prs.find((p) => p.head_ref === branch && p.state === 'open'); if (pr) { pr.head_sha = sha; pr.updated_at = this.clock(); this.#startCi(pr) }
  }
  #outcome(kind, sha, attempt) { const plan = this.sc[kind]?.[sha] ?? this.sc[kind]?.default ?? ['pass']; return plan[Math.min(attempt - 1, plan.length - 1)] }
  #startCi(pr) {
    if (this.sc.ciDisabled) return // a CI that never reports (the missing-check case)
    for (const r of this.s.runs) if (r.workflow === CI_WORKFLOW && r.head_branch === pr.head_ref && r.status !== 'completed') { r.status = 'completed'; r.conclusion = 'cancelled'; r.completed_at = this.clock(); this.#checksFor(r) } // ci-<ref>, cancel-in-progress
    for (const wf of [CI_WORKFLOW, MOBILE_WORKFLOW]) {
      const run = this.#newRun({ workflow: wf, event: 'pull_request', head_sha: pr.head_sha, head_branch: pr.head_ref, pr_number: pr.number, attempt: 1, status: 'in_progress', conclusion: null, created_at: this.clock(), started_at: this.clock(), completes_at: this.clock() + this.sc.ciMs })
      this.s.runs.push(run)
    }
  }
  #queueStaging({ pr_number, head_sha, foreign = false, dispatched = false, requested_head = null, duration = this.sc.stagingMs }) {
    for (const r of this.s.runs) if (r.workflow === STAGING_WORKFLOW && r.status === 'pending') { r.status = 'completed'; r.conclusion = 'cancelled'; r.completed_at = this.clock(); r.displaced = true } // one pending per group: the newer replaces it
    this.s.runs.push(this.#newRun({ workflow: STAGING_WORKFLOW, event: dispatched ? 'workflow_dispatch' : 'workflow_run', head_sha, pr_number, attempt: 1, status: 'pending', conclusion: null, created_at: this.clock(), foreign, duration, ...(dispatched ? { requested_head } : {}) }))
  }
  #checksFor(run) {
    const names = run.workflow === CI_WORKFLOW ? ['CI Gate'] : run.workflow === MOBILE_WORKFLOW ? [...MOBILE_CHECKS] : ['Staging Gate']
    for (const name of names) {
      let c = this.s.checks.find((x) => x.run_id === run.id && x.name === name && x.attempt === run.attempt)
      run.check_suite_id ??= 70_000_000 + run.id // a state persisted before INT-05
      if (!c) { c = { id: (this.s.n.check += 1), name, head_sha: run.head_sha, app_id: ACTIONS_APP_ID, run_id: run.id, attempt: run.attempt, workflow: run.workflow, check_suite_id: run.check_suite_id, details_url: `sim://runs/${run.id}` }; this.s.checks.push(c) }
      c.status = run.status === 'completed' ? 'completed' : 'in_progress'; c.conclusion = run.conclusion; c.completed_at = run.completed_at ?? null
      // R-38: the JOB behind the check run (its own record: a later Checks-API update of the check run does not change what the job concluded)
      const jobs = (this.s.jobs ??= []); let j = jobs.find((x) => x.check_run_id === c.id)
      if (!j) { j = { id: c.id, check_run_id: c.id, run_id: run.id, run_attempt: run.attempt, name, head_sha: run.head_sha }; jobs.push(j) }
      j.status = c.status; j.conclusion = c.conclusion ?? null
    }
  }
  /** Progress every run to the current time (deterministic). */
  #tick() {
    const now = this.clock()
    // INT-05: a run placed in the world directly (a fixture modelling another trigger of the same head) is a GitHub run like any other: it has a check suite and executed a definition (fixed on first sight)
    for (const r of this.s.runs) { r.check_suite_id ??= 70_000_000 + r.id; if (r.workflow !== STAGING_WORKFLOW && r.workflow_blob_sha === undefined) r.workflow_blob_sha = this.#runBlob(r.workflow, r.head_sha, r.head_branch) }
    for (const p of (this.s.pending ?? []).filter((x) => x.at <= now)) { this.s.pending = this.s.pending.filter((x) => x !== p); try { this.#apply(p.op, p.args); this.s.ops.push({ op: p.op, at: p.at, delayed: true, args: { ...p.args, body: undefined } }) } catch { /* the remote rejected the late request (e.g. not fast-forward): no effect */ } }
    for (const r of this.s.runs.filter((x) => x.workflow !== STAGING_WORKFLOW && x.status === 'in_progress' && x.completes_at <= now)) {
      const o = this.#outcome(r.event === 'push' ? 'mainCi' : r.workflow === CI_WORKFLOW ? 'ci' : 'mobile', r.head_sha, r.attempt)
      r.status = 'completed'; r.completed_at = r.completes_at; r.conclusion = o === 'pass' ? 'success' : o === 'cancel' ? 'cancelled' : 'failure'; r.outcome = o
      this.#checksFor(r)
      const pr = this.s.prs.find((p) => p.number === r.pr_number && p.state === 'open')
      if (r.workflow === CI_WORKFLOW && r.conclusion === 'success' && pr) this.#queueStaging({ pr_number: pr.number, head_sha: r.head_sha })
    }
    for (const r of this.s.runs) if (r.workflow !== STAGING_WORKFLOW && r.status === 'in_progress') this.#checksFor(r)
    // the shared staging group: ONE running at a time
    for (let guard = 0; guard < 50; guard += 1) {
      const running = this.s.runs.find((x) => x.workflow === STAGING_WORKFLOW && x.status === 'in_progress')
      if (running) {
        if (running.completes_at > now) break
        const o = running.foreign ? 'pass' : running.ineligible ? 'ineligible' : this.#outcome('staging', running.head_sha, (this.s.counters[`stg:${running.head_sha}`] = (this.s.counters[`stg:${running.head_sha}`] ?? 0) + 1))
        running.status = 'completed'; running.completed_at = running.completes_at; running.conclusion = o === 'pass' ? 'success' : o === 'ineligible' ? 'skipped' : 'failure'; running.outcome = o
        if (!running.ineligible && !running.foreign) this.#checksFor(running)
        continue
      }
      const next = this.s.runs.find((x) => x.workflow === STAGING_WORKFLOW && x.status === 'pending'); if (!next) break
      const startAt = Math.max(next.created_at, ...this.s.runs.filter((x) => x.workflow === STAGING_WORKFLOW && x.completed_at != null && !x.displaced).map((x) => x.completed_at))
      if (startAt > now) break
      next.status = 'in_progress'; next.started_at = startAt; next.completes_at = startAt + (next.duration ?? this.sc.stagingMs)
      const pr = this.s.prs.find((p) => p.number === next.pr_number && p.state === 'open')
      if (!next.foreign && (!pr || pr.head_sha !== next.head_sha)) { next.ineligible = true; next.completes_at = startAt } // resolve: the PR head moved on; no Staging Gate
      else if (!next.foreign) this.#checksFor(next)
    }
  }

  // ------------------------------------------------------------- the trusted READER's path (the delivery verifier; never the controller)
  /** What a read at `now` returns: with read lag, recently created objects and recent ref updates are not visible yet (eventual consistency). Read-only. */
  view() {
    this.#rate(); this.#tick(); this.save()
    const now = this.clock(); const lag = this.sc.readLagMs; const vis = (at) => at <= now - lag
    const refAt = (b) => [...(this.s.refLog[b] ?? [])].reverse().find((e) => vis(e.at))?.sha ?? null
    const refs = Object.fromEntries(Object.keys(this.s.refLog).filter((b) => b !== 'main').map((b) => [b, refAt(b)]).filter(([, s]) => s))
    const s = structuredClone(this.s)
    // D3.7: the read-only production workflow listing and public endpoints join the same read (unreachable is said so, never an empty "nothing happened")
    let prod = null; let unreachable = false
    if (this.production) { try { prod = this.production.view() } catch { unreachable = true } }
    // R-38: the jobs listing of every run attempt (a workflow job's check run id is the job's own); an API-created (spoofed) check run belongs to no job and is never listed here
    const jobs = s.jobs ?? []
    // INT-05: what the reader's paginated per-attempt listing proves (explicitly complete, with its count), the reader-observed definition blobs on trusted main, and each run's own check suite
    const job_listings = s.runs.flatMap((r) => Array.from({ length: r.attempt }, (_, i) => ({ run_id: r.id, run_attempt: i + 1, complete: true, total_count: jobs.filter((j) => j.run_id === r.id && j.run_attempt === i + 1).length })))
    const trusted_workflow_blobs = Object.fromEntries([CI_WORKFLOW, MOBILE_WORKFLOW, STAGING_WORKFLOW].map((wf) => [wf, this.#mainBlob(wf)]))
    const runs = s.runs.map((r) => ({ ...r, check_suite_id: r.check_suite_id ?? 70_000_000 + r.id }))
    this.#acq += 1; const acquisition = { id: `acq-${createHash('sha256').update(`${this.repository}\n${now}\n${this.#acq}`).digest('hex').slice(0, 32)}`, acquired_at: now } // Gamma C-5: every simulated read is one acquisition
    return { simulated: true, at: now, acquisition, repository: this.repository, main: refAt('main') ?? this.s.main, refs, prs: s.prs.filter((p) => vis(p.created_at)), runs: [...runs, ...(prod?.runs ?? [])], checks: [...s.checks, ...(this.s.spoofed ?? [])], jobs, job_listings, trusted_workflow_blobs,
      commits: s.commits ?? {}, ...(this.production ? { production: prod, production_unreachable: unreachable } : {}) }
  }
  /** Bounded job log of a failed run (scenario text; may contain credential-shaped strings, to prove the redaction). */
  jobLog(runId, attempt) { this.#rate(); const r = this.s.runs.find((x) => x.id === runId); if (!r) return null; return (this.sc.logs?.[r.outcome] ?? `job failed (${r.outcome})`).slice(0, 65536) + `\n[attempt ${attempt}]` }
  spoofCheck(c) { this.s.spoofed = [...(this.s.spoofed ?? []), { id: (this.s.n.check += 1), status: 'completed', ...c }]; this.save() }
  /** G-MERGE-STRATEGY-VERIFIED: the repository merge settings and rulesets as a read returns them (labelled simulated facts; scenario `mergeSettings` overrides, `null` = unreadable). Read-only. */
  mergeSettings() {
    this.#rate(); if (Object.hasOwn(this.sc, 'mergeSettings')) return structuredClone(this.sc.mergeSettings)
    // by default the facts describe THIS simulated repository: its merge API accepts exactly `allowedMergeMethods` (the merge_pull handler refuses any other)
    const s = structuredClone(SIMULATED_COMPLIANT_SETTINGS); const m = [...this.sc.allowedMergeMethods]
    s.repository = { allow_merge_commit: m.includes('merge'), allow_squash_merge: m.includes('squash'), allow_rebase_merge: m.includes('rebase') }
    for (const r of s.rulesets[0].rules) if (r.type === 'pull_request') r.parameters.allowed_merge_methods = m
    return s
  }
}
