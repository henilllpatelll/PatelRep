// Developer Harness V3 (D3.7-C/D/E/F/G) — the deterministic RELEASE CONTROLLER: merged -> production_release -> production_verification -> completed, plus bounded recovery.
// It REUSES the existing production architecture and creates no deployment path: a release is a workflow_dispatch of production-release.yml, a V3 rollback is a workflow_dispatch of
// production-rollback.yml, and the existing automatic rollback request is OBSERVED, not duplicated. Every production effect goes through the D3.6 protocol (release-effects.mjs) with the
// production_releaser's / recovery identity's OWN credential, and only after the reader signed an admission for the exact target. Every milestone comes from a reader-signed document.
//
//   one production owner     release_reservations (DB-unique): one V3 release or recovery effect at a time; released only when production is OBSERVED idle and no effect is unresolved
//   no duplicate release     one release identity per target sha (DB-unique); a production dispatch is never concluded absent by time (observation.mjs); a retry is a new request id
//                            only after the reader proved the earlier run finished without touching production
//   no false completion      completed only from a reader-signed production_verification of a release that CONTAINS the task's merge (DB trigger as defence in depth), or from a
//                            reader-signed no-release decision (lifecycle proposal P9 for production_required tasks)
//   single controller (R-32) start() and every dispatch require a verified exclusion; a SIMULATED exclusion is accepted only by the simulation harness and is NOT OS-enforced
import { createHash } from 'node:crypto'
import { digestOf } from '../../lib/canonical.mjs'
import { enqueueOutbox } from '../ledger/intents.mjs'
import { suspendTechnically, suspensionAllowsRun } from '../suspension.mjs'
import { pollDue, schedulePoll } from '../delivery/state.mjs'
import { verifyDocument } from './documents.mjs'
import { ReleaseEffects } from './release-effects.mjs'
import { RELEASE_DEFAULTS, REPOSITORY_RELEASE_CONTRACT, WORKFLOWS } from './release-contract.mjs'
import { planRelease } from './release-planner.mjs'
import { currentRequestId } from '../issuer/release-reader.mjs'
import { installRecovery } from './release-recovery.mjs'

const P = (action) => ({ progressed: true, action })
const NONE = { progressed: false }
const hex = (s) => createHash('sha256').update(s).digest('hex')
const TERMINAL_RELEASE = ['verified_healthy', 'recovered', 'refused', 'suspended', 'failed']

export class ReleaseController {
  /**
   * @param {{delivery:object, adapter:{call:Function}, credentials:{production_release:object, production_recovery:object}, exclusion:{kind:string, verify:Function}, cfg?:object, forwardFix?:{derivedTasks:boolean}}} o
   */
  constructor({ delivery, adapter, credentials, exclusion, cfg = {}, forwardFix = { derivedTasks: false }, contract = REPOSITORY_RELEASE_CONTRACT }) {
    this.d = delivery; this.cfg = { ...RELEASE_DEFAULTS, networkDeadlineMs: 120_000, maxEffectAttempts: 2, ...cfg }; this.exclusion = exclusion; this.forwardFix = forwardFix; this.contract = contract; this.busy = false; this.started = false
    this.effects = new ReleaseEffects({ L: delivery.L, ctx: () => ({ ...delivery.ctx(), facts: { ...delivery.evalFacts(), release: (t) => this.releaseFacts(t), recovery: (t) => this.recoveryFacts(t) } }),
      observe: (op, p, e) => delivery.observe(op, p, e), adapter, credentials: Object.freeze({ production_release: credentials.production_release, production_recovery: credentials.production_recovery }),
      api: Object.freeze({
        production_release: Object.freeze({ op: 'dispatch_workflow', args: (p) => ({ workflow: p.workflow, ref: 'main', inputs: { release_sha: p.release_sha, version_bump: p.version_bump, automation_source_run_id: p.request_id, ...(p.reentry_source_run_id ? { reentry_source_run_id: p.reentry_source_run_id } : {}) } }) }),
        production_recovery: Object.freeze({ op: 'dispatch_workflow', args: (p) => ({ workflow: p.workflow, ref: 'main', inputs: { target_version: p.target_version, automation_source_run_id: p.request_id } }) }) }),
      validator: (a) => this.validator(a), evaluatorParams: (a, p) => this.evaluatorParams(a, p), cfg: this.cfg })
  }
  get L() { return this.d.L }
  get policy() { return this.d.policy }
  get e() { return this.d.e }

  /** R-32: a live controller must hold a VERIFIED single-controller exclusion before any recovery or production operation (and keep holding it at every dispatch). */
  start() {
    if (this.started) return
    if (!this.exclusion || typeof this.exclusion.verify !== 'function' || this.exclusion.verify() !== true) throw Object.assign(new Error('RELEASE.CONTROLLER_EXCLUSION_UNVERIFIED'), { code: 'RELEASE.CONTROLLER_EXCLUSION_UNVERIFIED' })
    if (this.exclusion.kind !== 'os_lock' && this.cfg.simulated !== true) throw Object.assign(new Error('RELEASE.SIMULATED_EXCLUSION_OUTSIDE_SIMULATION'), { code: 'RELEASE.SIMULATED_EXCLUSION_OUTSIDE_SIMULATION' }) // a simulated lock is never accepted live
    this.d.start(); this.started = true
  }

  // ------------------------------------------------------------------ trusted facts for the evaluator (P8 release_target) and the exact-target validator
  admission(releaseId) { try { return JSON.parse(this.L.meta(`release_admission:${releaseId}`) ?? 'null') } catch { return null } }
  recoveryAdmission(recoveryId) { try { return JSON.parse(this.L.meta(`recovery_admission:${recoveryId}`) ?? 'null') } catch { return null } }
  active() { return this.L.db.prepare(`SELECT * FROM releases WHERE state NOT IN (${TERMINAL_RELEASE.map(() => '?').join(',')}) ORDER BY created_at`).all(...TERMINAL_RELEASE) }
  async releaseFacts(t) {
    const r = this.L.db.prepare("SELECT * FROM releases WHERE anchor_task_id=? AND kind='release' AND state IN ('planned','requested') ORDER BY created_at DESC LIMIT 1").get(t.task_id); if (!r) return undefined
    const a = this.admission(r.release_id); if (!a) return { ok: false, code: 'FACTS.RELEASE_NOT_ADMITTED' }
    return { ok: true, facts: { repository: t.repository, release_id: r.release_id, request_id: this.requestOf(r), target_sha: r.target_sha, workflow: WORKFLOWS.release, version_bump: a.document.version_bump, admission_digest: a.digest } }
  }
  async recoveryFacts(t) {
    const rec = this.L.db.prepare("SELECT c.* FROM production_recoveries c JOIN releases r ON r.release_id=c.release_id WHERE r.anchor_task_id=? AND c.strategy='dispatch_rollback' AND c.state='started' ORDER BY c.created_at DESC LIMIT 1").get(t.task_id); if (!rec) return undefined
    const a = this.recoveryAdmission(rec.recovery_id); if (!a) return { ok: false, code: 'FACTS.RECOVERY_NOT_ADMITTED' }
    return { ok: true, facts: { repository: t.repository, release_id: rec.release_id, recovery_id: rec.recovery_id, request_id: a.document.request_id, target_sha: a.document.target_sha, target_version: a.document.target_version, workflow: WORKFLOWS.rollback, admission_digest: a.digest } }
  }
  requestOf(rel) { return currentRequestId(this.L, rel) } // review M1: the SAME function the reader uses
  evaluatorParams(action, p) {
    const c = this.policy.contract; const a = c.actions[action]; const x = {}
    if (a?.checks?.includes('credential_scope')) x.credential_scope = Object.hasOwn(c.credential_scopes, action) ? action : 'production' // P8 splits the production scope per role
    if (a?.checks?.includes('release_target')) x.release = action === 'production_release' ? { repository: p.repository, kind: 'release', target_sha: p.release_sha, request_id: p.request_id, workflow: p.workflow, version_bump: p.version_bump, admission_digest: p.admission_digest }
      : { repository: p.repository, kind: 'recovery', target_sha: p.target_sha, request_id: p.request_id, workflow: p.workflow, target_version: p.target_version, admission_digest: p.admission_digest }
    return Object.keys(x).length ? x : undefined
  }
  validator(action) {
    return async (p, t) => {
      if (this.exclusion?.verify?.() !== true) return { ok: false, code: 'RELEASE.CONTROLLER_EXCLUSION_LOST' }
      const own = this.L.db.prepare("SELECT * FROM release_reservations WHERE kind='production' AND state='held'").get()
      if (action === 'production_release') {
        const f = await this.releaseFacts(t); if (!f?.ok) return { ok: false, code: f?.code ?? 'RELEASE.NOT_PLANNED' }
        const a = this.admission(f.facts.release_id)
        if (!own || own.release_id !== f.facts.release_id) return { ok: false, code: 'RELEASE.PRODUCTION_NOT_OWNED' }
        if (p.release_sha !== f.facts.target_sha || p.request_id !== f.facts.request_id || p.workflow !== WORKFLOWS.release || p.version_bump !== a.document.version_bump || (p.reentry_source_run_id ?? null) !== a.document.reentry_source_run_id || p.admission_digest !== a.digest) return { ok: false, code: 'RELEASE.TARGET_MISMATCH' }
        const o = await this.observeProduction(t.task_id, f.facts.release_id); if (!o.ok) return { ok: false, code: o.code }
        if (o.details.busy) return { ok: false, code: 'RELEASE.PRODUCTION_BUSY' }
        if (o.details.runtime.sha !== a.document.production_before.sha) return { ok: false, code: 'RELEASE.PRODUCTION_CHANGED_SINCE_ADMISSION' }
        return { ok: true }
      }
      if (action === 'production_recovery') {
        const f = await this.recoveryFacts(t); if (!f?.ok) return { ok: false, code: f?.code ?? 'RECOVERY.NOT_PLANNED' }
        if (!own || own.release_id !== f.facts.release_id) return { ok: false, code: 'RECOVERY.PRODUCTION_NOT_OWNED' }
        if (p.target_sha !== f.facts.target_sha || p.target_version !== f.facts.target_version || p.request_id !== f.facts.request_id || p.workflow !== WORKFLOWS.rollback || p.admission_digest !== f.facts.admission_digest) return { ok: false, code: 'RECOVERY.TARGET_MISMATCH' }
        const o = await this.observeProduction(t.task_id, f.facts.release_id); if (!o.ok) return { ok: false, code: o.code }
        if (o.details.busy) return { ok: false, code: 'RECOVERY.PRODUCTION_BUSY' }
        if (o.details.incident?.rollback_run_id) return { ok: false, code: 'RECOVERY.EXISTING_ROLLBACK_PRESENT' } // the existing automation acted meanwhile: never a second rollback
        return { ok: true }
      }
      return { ok: false, code: 'RELEASE.UNKNOWN_ACTION' }
    }
  }
  async observeProduction(taskId, releaseId = null) {
    const o = await this.d.observe('observe_production', { task_id: taskId, ...(releaseId ? { release_id: releaseId } : {}) }, { task_id: taskId, subject: `production:${releaseId ?? 'current'}` })
    return o.ok ? { ok: true, details: o.observation.details } : { ok: false, code: o.code, reset_at: o.reset_at }
  }

  // ------------------------------------------------------------------ the loop
  async tick() {
    if (this.busy) return { progressed: false, busy: true }
    this.busy = true
    try { this.start(); return await this.#tick() } finally { this.busy = false }
  }
  async #tick() {
    const L = this.L; const out = []
    for (const i of L.db.prepare("SELECT * FROM action_intents WHERE action IN ('production_release','production_recovery') AND status='uncertain' ORDER BY created_at").all()) {
      if (!pollDue(L, i.task_id, `reconcile:${i.intent_id}`)) continue
      const r = await this.effects.reconcile(i)
      if (r.status === 'uncertain') { schedulePoll(L, i.task_id, `reconcile:${i.intent_id}`, { baseMs: 30_000, maxMs: 10 * 60_000, code: r.code, at: r.reset_at }); this.retain(i, r.code) }
      else if (r.status === 'conflict') out.push({ task_id: i.task_id, ...this.ownerBlock([i.task_id], 'PRODUCTION_REMOTE_CONFLICT') })
      out.push({ task_id: i.task_id, action: `release_reconcile:${r.status}` })
    }
    for (const t of L.db.prepare("SELECT m.task_id FROM merge_receipts m JOIN tasks t ON t.task_id=m.task_id WHERE t.state='merged' AND t.cancelled=0 AND NOT EXISTS (SELECT 1 FROM release_decisions d WHERE d.task_id=m.task_id AND d.merge_commit_sha=m.merge_commit_sha) ORDER BY m.recorded_at").all()) {
      if (!pollDue(L, t.task_id, 'release_decision') || !suspensionAllowsRun(this.e, t.task_id)) continue
      out.push({ task_id: t.task_id, ...(await this.decide(t.task_id)) })
    }
    if (!this.active().length) { const r = await this.plan(); if (r) out.push(r) }
    for (const rel of this.active()) {
      if (!pollDue(L, rel.anchor_task_id, `release:${rel.release_id}`)) continue
      let r; try { r = await this.step(rel) } catch (e) { if (e?.code === 'SIM_CRASH') throw e; const code = String(e?.code ?? e?.message ?? 'ERROR').replace(/[^A-Za-z0-9_.:-]/g, '').slice(0, 60); L.recordRecovery(rel.anchor_task_id, 'release_step_error', { release_id: rel.release_id, code }); r = this.wait(rel.anchor_task_id, `release:${rel.release_id}`, code) }
      out.push({ task_id: rel.anchor_task_id, release_id: rel.release_id, ...r })
    }
    // review M4: a task of a VERIFIED-HEALTHY release that could not complete at that moment (owner hold, suspension) completes as soon as it can — never stranded
    for (const x of L.db.prepare("SELECT rt.task_id, r.release_id FROM release_tasks rt JOIN releases r ON r.release_id=rt.release_id JOIN tasks t ON t.task_id=rt.task_id WHERE r.state='verified_healthy' AND t.state<>'completed' AND t.cancelled=0").all()) {
      const rel = L.db.prepare('SELECT * FROM releases WHERE release_id=?').get(x.release_id); if (this.completeTask(rel, x.task_id, JSON.parse(rel.outcome_json).verification_digest)) out.push({ task_id: x.task_id, progressed: true, action: 'completed_after_hold' })
    }
    // a forward fix outlives the (terminal) release it repairs: its corrective task is monitored until it completes or stops (bounded by that task's own budgets)
    for (const rec of L.db.prepare("SELECT c.* FROM production_recoveries c WHERE c.strategy='forward_fix' AND c.state='started' ORDER BY c.created_at").all()) {
      const rel = L.db.prepare('SELECT * FROM releases WHERE release_id=?').get(rec.release_id); if (!TERMINAL_RELEASE.includes(rel.state)) continue
      if (pollDue(L, rel.anchor_task_id, `forward_fix:${rec.recovery_id}`)) { const r = await this.continueRecovery(rel, rec, null); if (!r.progressed) schedulePoll(L, rel.anchor_task_id, `forward_fix:${rec.recovery_id}`, { baseMs: this.cfg.pollBaseMs, maxMs: this.cfg.pollMaxMs, code: 'FORWARD_FIX_IN_PROGRESS' }); out.push({ task_id: rel.anchor_task_id, ...r }) }
    }
    // whoever reconciled it (this controller or the delivery controller), a RETAINED production effect keeps production owned as UNRESOLVED (never released by a timeout or a heartbeat)
    for (const i of L.db.prepare("SELECT intent_id FROM action_intents WHERE action IN ('production_release','production_recovery') AND status='uncertain'").all()) if (L.meta(`unresolved_effect:${i.intent_id}`)) L.db.prepare("UPDATE release_reservations SET state='unresolved' WHERE kind='production' AND state='held'").run()
    for (const r of L.db.prepare("SELECT * FROM release_reservations WHERE kind='production' AND state IN ('held','unresolved')").all()) await this.maybeReleaseOwnership(r)
    return { progressed: out.some((x) => x.progressed), steps: out, next_wakeup: this.d.nextWakeup() }
  }
  wait(taskId, subject, code, { at = null } = {}) { schedulePoll(this.L, taskId, subject, { baseMs: this.cfg.pollBaseMs, maxMs: this.cfg.pollMaxMs, code, at }); return { progressed: false, waiting: code } }

  // ------------------------------------------------------------------ D3.7-C: the release decision of each merged change
  async decide(taskId) {
    const L = this.L; const t = L.getTask(taskId); const rc = L.db.prepare('SELECT * FROM merge_receipts WHERE task_id=? AND candidate_sha=?').get(taskId, t.head_sha)
    const a = await this.d.accept(this.d.verifier, 'issue_release_decision', { task_id: taskId })
    if (!a.ok) return /NOT_AN_ISSUER_OF_TYPE|EVIDENCE_TYPE_NOT_IN_POLICY/.test(a.code) ? this.suspend([taskId], 'RELEASE_DECISION_AUTHORITY_MISSING', [a.code], true, 'The active policy has no release_decision evidence (proposal P8).') : this.wait(taskId, 'release_decision', a.code)
    const v = verifyDocument(this.policy, 'release_decision', a.issued, L.db.prepare('SELECT * FROM evidence WHERE evidence_id=?').get(a.evidence_id)); if (!v.ok || v.document.merge_commit_sha !== rc.merge_commit_sha) return this.wait(taskId, 'release_decision', v.code ?? 'RELEASE.DECISION_NOT_THIS_MERGE')
    const doc = v.document
    L.db.prepare('INSERT OR IGNORE INTO release_decisions(task_id,merge_commit_sha,decision,classification_json,evidence_id,decided_at) VALUES (?,?,?,?,?,?)').run(taskId, doc.merge_commit_sha, doc.decision, JSON.stringify({ deployable: doc.deployable, mobile: doc.mobile, unclassified: doc.unclassified, non_deployable_count: doc.non_deployable_count }), a.evidence_id, L.now())
    this.status(taskId, 'release_decision', { decision: doc.decision, merge_commit_sha: doc.merge_commit_sha })
    const pr = t.lifecycle.production_required
    if (doc.decision === 'release_required' && pr) return P('release_required') // the planner takes it from here
    if (doc.decision === 'mobile_distribution_required' && pr) return this.ownerBlock([taskId], 'MOBILE_DISTRIBUTION_NOT_AUTOMATED')
    return this.completeWithoutRelease(taskId, doc)
  }
  completeWithoutRelease(taskId, doc) {
    const L = this.L; const t = L.getTask(taskId)
    if (t.lifecycle.production_required && !L.lc.no_release_completion) return this.suspend([taskId], 'NO_RELEASE_COMPLETION_REQUIRES_P9', ['LIFECYCLE.NO_RELEASE_EDGE'], true, 'The merged change needs no production release (verified decision), but the authoritative lifecycle can complete a production-required task only after a production release. Lifecycle proposal P9 adds the verified no-release completion edge.')
    const r = L.transition(taskId, 'completed', t.lifecycle.production_required ? { reason_code: L.lc.no_release_completion.reason } : {})
    if (!r.ok) return this.suspend([taskId], 'COMPLETION_REFUSED', r.problems.slice(0, 3), true)
    enqueueOutbox(L, { taskId, kind: 'completion', dedupeKey: `completion:${taskId}`, payload: { task_id: taskId, outcome: 'merged_no_release_required', merge_commit_sha: doc.merge_commit_sha, decision: doc.decision, simulated: true } })
    return P('completed_no_release')
  }

  // ------------------------------------------------------------------ D3.7-C/G: planning and production ownership
  async plan() {
    const L = this.L
    const receipts = L.db.prepare('SELECT * FROM merge_receipts ORDER BY recorded_at, rowid').all(); if (!receipts.length) return null
    const tasks = L.db.prepare('SELECT task_id, state, cancelled, lifecycle_json FROM tasks').all().map((t) => ({ task_id: t.task_id, state: t.state, cancelled: t.cancelled === 1, production_required: JSON.parse(t.lifecycle_json).production_required }))
    const pending = receipts.filter((r) => ['merged', 'production_incident'].includes(tasks.find((t) => t.task_id === r.task_id)?.state)); if (!pending.length) return null
    const anchor = pending.at(-1).task_id; if (!pollDue(L, anchor, 'release_plan')) return null
    const o = await this.observeProduction(anchor)
    const plan = planRelease({ receipts, decisions: L.db.prepare('SELECT * FROM release_decisions').all(), releases: L.db.prepare('SELECT * FROM releases').all(), releaseTasks: L.db.prepare('SELECT * FROM release_tasks').all(), tasks,
      production: o.ok ? o.details : null, mergesInFlight: L.db.prepare("SELECT COUNT(*) c FROM action_intents WHERE action='merge_pull_request' AND status IN ('intended','dispatched','uncertain')").get().c })
    if (plan.action === 'none') return null
    if (plan.action === 'wait') return { task_id: anchor, ...this.wait(anchor, 'release_plan', plan.code) }
    if (plan.action === 'blocked') return { task_id: anchor, ...this.suspend(plan.include?.map((x) => x.task_id) ?? [anchor], 'RELEASE_PLAN_BLOCKED', [plan.code], true, 'The release planner found no coherent target that has not already been attempted. A fix must merge a newer change.') }
    const id = `rel-${digestOf({ target: plan.target.sha, anchor: plan.target.anchor_task_id }).slice(0, 20)}`; const req = `v3-rel-${hex(`${id}:1`).slice(0, 24)}`; const now = L.now()
    try {
      L.tx(() => {
        L.db.prepare("INSERT INTO releases(release_id,kind,target_sha,anchor_task_id,previous_sha,previous_version,request_id,plan_digest,state,created_at,updated_at) VALUES (?,'release',?,?,?,?,?,?,'planned',?,?)")
          .run(id, plan.target.sha, plan.target.anchor_task_id, o.details.runtime.sha, o.details.runtime.version, req, digestOf(plan), now, now)
        for (const x of plan.include) L.db.prepare('INSERT INTO release_tasks(release_id,task_id,merge_commit_sha) VALUES (?,?,?)').run(id, x.task_id, x.merge_commit_sha)
        L.db.prepare("INSERT INTO release_reservations(reservation_id,kind,release_id,state,acquired_at) VALUES (?,'production',?,'held',?)").run(`prd-${hex(`${id}:${now}`).slice(0, 20)}`, id, now) // DB-unique: one owner
      })
    } catch (e) { return { task_id: anchor, ...this.wait(anchor, 'release_plan', /UNIQUE|constraint/i.test(String(e?.message)) ? 'RELEASE.PRODUCTION_OWNED_OR_TARGET_USED' : 'RELEASE.PLAN_WRITE_FAILED') } }
    this.status(anchor, 'release_planned', { release_id: id, target_sha: plan.target.sha, tasks: plan.include.map((x) => x.task_id), reentry: plan.reentry })
    return { task_id: anchor, ...P('release_planned') }
  }
  async maybeReleaseOwnership(r) {
    const rel = this.L.db.prepare('SELECT * FROM releases WHERE release_id=?').get(r.release_id)
    if (!TERMINAL_RELEASE.includes(rel.state) || r.state !== 'held') return
    if (this.L.db.prepare("SELECT 1 FROM action_intents WHERE task_id=? AND action IN ('production_release','production_recovery') AND status IN ('intended','dispatched','uncertain')").get(rel.anchor_task_id)) return
    const o = await this.observeProduction(rel.anchor_task_id, rel.release_id); if (!o.ok || o.details.busy) return // released ONLY on an observed idle production — never on a timeout or a heartbeat
    this.L.db.prepare("UPDATE release_reservations SET state='released', released_at=?, release_basis=? WHERE reservation_id=? AND state='held'").run(this.L.now(), `observed_idle:${rel.state}`, r.reservation_id)
  }
  retain(i, code) {
    this.d.retainUnresolved(i, code)
    if (this.L.meta(`unresolved_effect:${i.intent_id}`)) this.L.db.prepare("UPDATE release_reservations SET state='unresolved' WHERE kind='production' AND state='held'").run() // production stays owned while an effect may still land
  }

  // ------------------------------------------------------------------ D3.7-D/E: one release, step by step
  tasksOf(rel) { return this.L.db.prepare('SELECT task_id FROM release_tasks WHERE release_id=?').all(rel.release_id).map((r) => r.task_id) }
  setState(rel, state, outcome = null) { this.L.db.prepare('UPDATE releases SET state=?, updated_at=?, outcome_json=COALESCE(?,outcome_json) WHERE release_id=?').run(state, this.L.now(), outcome ? JSON.stringify(outcome) : null, rel.release_id) }
  async step(rel) {
    const L = this.L; const id = rel.anchor_task_id; const sub = `release:${rel.release_id}`
    const intent = (action) => L.db.prepare("SELECT * FROM action_intents WHERE task_id=? AND action=? ORDER BY created_at DESC LIMIT 1").get(id, action)
    if (rel.state === 'planned') {
      const ri = intent('production_release'); if (ri && ri.status === 'uncertain') return this.wait(id, sub, 'RELEASE_EFFECT_UNRESOLVED')
      if (ri && ['succeeded', 'reconciled_succeeded'].includes(ri.status) && JSON.parse(ri.params_json).request_id === this.requestOf(rel)) { this.setState(rel, 'requested'); return P('release_requested') }
      if (!this.admission(rel.release_id)) {
        const a = await this.d.accept(this.d.verifier, 'issue_release_admission', { task_id: id, release_id: rel.release_id })
        if (!a.ok) return this.admissionRefused(rel, a.code)
        const v = verifyDocument(this.policy, 'release_admission', a.issued, L.db.prepare('SELECT * FROM evidence WHERE evidence_id=?').get(a.evidence_id))
        if (!v.ok || v.document.target_sha !== rel.target_sha || v.document.release_id !== rel.release_id || v.document.request_id !== this.requestOf(rel) || v.document.task_id !== id) return this.wait(id, sub, v.code ?? 'RELEASE.ADMISSION_NOT_THIS_RELEASE')
        L.setMeta(`release_admission:${rel.release_id}`, JSON.stringify({ document: v.document, digest: v.digest, evidence_id: a.evidence_id }))
      }
      const a = this.admission(rel.release_id).document
      const params = { repository: L.getTask(id).repository, workflow: WORKFLOWS.release, release_sha: rel.target_sha, version_bump: a.version_bump, request_id: this.requestOf(rel), reentry_source_run_id: a.reentry_source_run_id, admission_digest: this.admission(rel.release_id).digest }
      const r = await this.effects.effect(id, 'production_release', `release:${rel.release_id}:${params.request_id}`, params)
      if (['uncertain', 'in_flight', 'succeeded'].includes(r.status)) { this.setState(rel, 'requested'); this.status(id, 'release_requested', { release_id: rel.release_id, target_sha: rel.target_sha, request_id: params.request_id }); return P('release_requested') }
      return this.effectRefused(rel, r)
    }
    if (rel.state === 'requested') {
      const ri = intent('production_release'); if (ri?.status === 'uncertain') return this.wait(id, sub, 'RELEASE_REQUEST_RECONCILING')
      const o = await this.observeProduction(id, rel.release_id); if (!o.ok) return this.observeFailed(rel, o)
      const run = o.details.release; if (!run) return this.wait(id, sub, 'RELEASE_RUN_NOT_VISIBLE')
      if (rel.run_id !== run.run_id) L.db.prepare('UPDATE releases SET run_id=? WHERE release_id=?').run(run.run_id, rel.release_id)
      this.moveTasks(rel, 'production_release')
      if (run.status !== 'completed') return L.now() - rel.updated_at > this.cfg.releaseRunMaxMs ? this.toRecovery(rel, 'RELEASE_RUN_TOO_LONG', o.details) : this.wait(id, sub, `RELEASE_RUN_${String(run.status).toUpperCase()}`)
      if (run.disposition == null && run.conclusion === 'success') return this.wait(id, sub, 'RELEASE_EVIDENCE_PENDING')
      if (run.disposition !== 'released') return this.toRecovery(rel, `RELEASE_${String(run.disposition).toUpperCase()}`, o.details)
      const a = await this.d.accept(this.d.verifier, 'issue_release_receipt', { task_id: id, release_id: rel.release_id })
      if (!a.ok) return /RUNTIME_NOT_THE_RELEASE|RELEASE_NOT_RELEASED|RECORD_MISSING/.test(a.code) ? this.toRecovery(rel, a.code, o.details) : this.wait(id, sub, a.code)
      const v = verifyDocument(this.policy, 'release_receipt', a.issued, L.db.prepare('SELECT * FROM evidence WHERE evidence_id=?').get(a.evidence_id)); if (!v.ok || v.document.target_sha !== rel.target_sha || v.document.release_id !== rel.release_id || v.document.task_id !== id) return this.wait(id, sub, v.code ?? 'RELEASE.RECEIPT_NOT_THIS_RELEASE')
      L.tx(() => { L.db.prepare("UPDATE releases SET state='released', version=?, run_id=?, updated_at=? WHERE release_id=?").run(v.document.version, v.document.run_id, L.now(), rel.release_id); this.moveTasks(rel, 'production_verification') })
      this.status(id, 'released', { release_id: rel.release_id, version: v.document.version, target_sha: rel.target_sha, receipt_digest: v.digest })
      return P('released')
    }
    if (['released', 'stabilizing'].includes(rel.state)) {
      const a = await this.d.accept(this.d.verifier, 'issue_production_verification', { task_id: id, release_id: rel.release_id })
      if (!a.ok) {
        if (/STABILIZATION_PENDING|STABILIZATION_WINDOW_OPEN/.test(a.code)) { if (rel.state !== 'stabilizing') this.setState(rel, 'stabilizing'); return L.now() - rel.updated_at > this.cfg.releaseRunMaxMs ? this.toRecovery(rel, 'STABILIZATION_NEVER_CONCLUDED', null) : this.wait(id, sub, a.code) }
        if (/UNREACHABLE|RATE_LIMITED|UNAVAILABLE/.test(a.code)) return this.observeFailed(rel, a)
        const o = await this.observeProduction(id, rel.release_id); return this.toRecovery(rel, a.code, o.ok ? o.details : null)
      }
      const v = verifyDocument(this.policy, 'production_verification', a.issued, L.db.prepare('SELECT * FROM evidence WHERE evidence_id=?').get(a.evidence_id)); if (!v.ok || v.document.target_sha !== rel.target_sha || v.document.release_id !== rel.release_id || v.document.task_id !== id) return this.wait(id, sub, v.code ?? 'RELEASE.VERIFICATION_NOT_THIS_RELEASE')
      return this.verifiedHealthy(rel, v)
    }
    if (['unhealthy', 'recovery_required', 'recovering'].includes(rel.state)) return this.recover(rel)
    return NONE
  }
  /** Every task of the release reaches `completed` in ONE transaction with the verified-healthy release (the DB trigger refuses any completion without it). */
  verifiedHealthy(rel, v) {
    const L = this.L; const ids = this.tasksOf(rel)
    L.tx(() => {
      this.setState(rel, 'verified_healthy', { verification_digest: v.digest, verified_at: L.now() })
      for (const tid of ids) this.completeTask({ ...rel, version: rel.version ?? v.document.version }, tid, v.digest)
    })
    this.status(rel.anchor_task_id, 'production_verified_healthy', { release_id: rel.release_id, target_sha: rel.target_sha, tasks: ids })
    return P('verified_healthy')
  }
  /** One task of a verified-healthy release -> completed (resuming from an incident wait). Skipped while an owner hold or a suspension stands; the tick sweep retries. @returns {boolean} */
  completeTask(rel, tid, digest) {
    const L = this.L; const t = L.getTask(tid); if (t.state === 'completed' || t.lifecycle.owner_hold || t.state === 'blocked' || L.getSuspension(tid)) return false
    return L.tx(() => {
      if (t.state === 'production_incident') { const back = L.transition(tid, L.resumeTarget(tid)); if (!back.ok) return false }
      if (L.getTask(tid).state === 'merged') L.transition(tid, 'production_release')
      if (L.getTask(tid).state === 'production_release') L.transition(tid, 'production_verification')
      if (L.getTask(tid).state !== 'production_verification') return false
      const r = L.transition(tid, 'completed'); if (!r.ok) return false
      enqueueOutbox(L, { taskId: tid, kind: 'completion', dedupeKey: `completion:${tid}`, payload: { task_id: tid, outcome: 'released_and_verified_healthy', release_id: rel.release_id, target_sha: rel.target_sha, version: rel.version ?? null, verification_digest: digest ?? null, simulated: true } })
      return true
    })
  }
  moveTasks(rel, to) {
    const L = this.L
    for (const tid of this.tasksOf(rel)) { const t = L.getTask(tid); if (t.state === to || L.getSuspension(tid) || t.lifecycle.owner_hold) continue
      if (to === 'production_release' && t.state === 'merged') L.transition(tid, 'production_release')
      if (to === 'production_verification') { if (L.getTask(tid).state === 'merged') L.transition(tid, 'production_release'); if (L.getTask(tid).state === 'production_release') L.transition(tid, 'production_verification') }
      if (to === 'production_incident' && ['merged', 'production_release', 'production_verification'].includes(t.state)) L.transition(tid, 'production_incident', { reason_code: 'PRODUCTION_HEALTH_FAILED' }) }
  }
  admissionRefused(rel, code) {
    const id = rel.anchor_task_id; const sub = `release:${rel.release_id}`
    if (/NOT_AN_ISSUER_OF_TYPE|EVIDENCE_TYPE_NOT_IN_POLICY/.test(code)) { this.setState(rel, 'refused', { code }); return this.suspend(this.tasksOf(rel), 'RELEASE_ADMISSION_AUTHORITY_MISSING', [code], true, 'The active policy has no reader-issued release_admission (proposal P8): no production release can be admitted.') }
    if (/UNVERIFIED_INCLUDED_CHANGE|EXTERNAL_CHANGE_NOT_AUTHORIZED|RELEASE_TASK_NOT_IN_RANGE|RUNTIME_NOT_THE_MANAGED_RELEASE|TARGET_NOT_FORWARD_OF_PRODUCTION/.test(code)) { this.setState(rel, 'refused', { code }); return this.ownerBlock(this.tasksOf(rel), `RELEASE_RANGE_NOT_VERIFIABLE:${code}`) }
    if (/RELEASE_TASKS_INCOMPLETE|NOT_PLANNED/.test(code)) { this.setState(rel, 'refused', { code }); return P('release_replanned') } // the plan is stale: a fresh plan is made from current facts
    const since = rel.created_at; if (this.L.now() - since > this.cfg.providerWaitMaxMs) { this.setState(rel, 'suspended', { code }); return this.suspend(this.tasksOf(rel), 'RELEASE_ADMISSION_NOT_RECOVERED', [code]) }
    return this.wait(id, sub, code)
  }
  effectRefused(rel, r) {
    const codes = r.decision?.reason_codes ?? []
    if (r.status === 'conflict') { this.setState(rel, 'suspended', { code: 'PRODUCTION_REMOTE_CONFLICT' }); return this.ownerBlock(this.tasksOf(rel), 'PRODUCTION_REMOTE_CONFLICT') } // review M3
    if (r.status === 'exhausted') { this.setState(rel, 'suspended', { code: r.code }); return this.suspend(this.tasksOf(rel), 'RELEASE_EFFECT_ATTEMPTS_EXHAUSTED', [r.code ?? 'unknown']) }
    if (codes.some((c) => /^ACTIVATION\.NOT_ACTIVE:|^ACTION\.UNKNOWN$/.test(c))) { this.setState(rel, 'refused', { code: 'NOT_ACTIVATED', codes }); return this.suspend(this.tasksOf(rel), 'RELEASE_NOT_ACTIVATED', codes.filter((c) => /^ACTIVATION|^ACTION/.test(c)), true, 'production_release is INACTIVE by policy. The change is merged and verified; release it through the existing owner-controlled Production Release workflow, or complete P8/P10 and the activation ceremony (D3.9).') }
    if (r.decision) { this.setState(rel, 'refused', { codes }); return this.suspend(this.tasksOf(rel), 'RELEASE_AUTHORITY_DENIED', codes.slice(0, 6), true) }
    if (/PRODUCTION_BUSY|PRODUCTION_CHANGED/.test(r.code ?? '')) { this.L.db.prepare('DELETE FROM meta WHERE key=?').run(`release_admission:${rel.release_id}`); return this.wait(rel.anchor_task_id, `release:${rel.release_id}`, r.code) } // re-admitted from fresh facts
    return this.wait(rel.anchor_task_id, `release:${rel.release_id}`, r.code ?? 'RELEASE_REFUSED')
  }
  observeFailed(rel, o) {
    const n = Number(this.L.meta(`release_unobservable:${rel.release_id}`) ?? 0) + 1; this.L.setMeta(`release_unobservable:${rel.release_id}`, n)
    if (n > 8) return this.toRecovery(rel, o.code, null)
    return this.wait(rel.anchor_task_id, `release:${rel.release_id}`, o.code, { at: o.reset_at })
  }
  toRecovery(rel, code, details) {
    this.L.tx(() => { this.setState(rel, 'recovery_required', { code, at: this.L.now() }); this.moveTasks(rel, 'production_incident') })
    enqueueOutbox(this.L, { taskId: rel.anchor_task_id, kind: 'production_incident', dedupeKey: `production_incident:${rel.release_id}`, payload: { release_id: rel.release_id, target_sha: rel.target_sha, code, tasks: this.tasksOf(rel), simulated: true, automatic_recovery: 'deterministic classification first; existing rollback automation preferred' } })
    void details; return P('recovery_required')
  }
}
// D3.7-F recovery lives in release-recovery.mjs (file-size limit): recover(), continueRecovery(), startForwardFix(), suspend(), ownerBlock(), status().
installRecovery(ReleaseController)
