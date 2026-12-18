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
import { acceptKept, dropKept } from './kept-documents.mjs'
import { verifyReceiptLinkage, verifyReleaseMembers } from './receipt-linkage.mjs'
import { ReleaseEffects } from './release-effects.mjs'
import { DISPATCH_REFUSED_GAP_MS, RELEASE_DEFAULTS, REPOSITORY_RELEASE_CONTRACT, WORKFLOWS, refusalStreak } from './release-contract.mjs'
import { planRelease, releaseMembers } from './release-planner.mjs'
import { currentRequestId } from '../issuer/release-reader.mjs'
import { installRecovery } from './release-recovery.mjs'
import { checkExclusion } from '../exclusion/trusted-exclusion.mjs'
import { ensureEffectGate } from '../effects/effect-gate.mjs'
import { neverSentIntents, resolveUnresolvedReservations } from './reservation-disposition.mjs'
import { envelopeOf } from '../delivery/observation.mjs'
import { journalTransition } from '../restore/seal-inventory.mjs'
import { artifactMatchesKept, encodeAdmissionArtifact } from './admission-artifact.mjs'
import { releaseAuthority } from '../live/policy-authority.mjs'

const P = (action) => ({ progressed: true, action })
const NONE = { progressed: false }
const hex = (s) => createHash('sha256').update(s).digest('hex')
const TERMINAL_RELEASE = ['verified_healthy', 'recovered', 'refused', 'suspended', 'failed']
/** P10 C2: under the P10 request-expiry fence (the admission carries `valid_until`) the dispatch carries the reader-signed admission; otherwise
 *  (today's workflows have no such input) nothing is added. @returns {string|null|undefined} undefined = not P10, null = P10 but nothing signed to send */
export const p10Artifact = (kept) => (kept?.document?.valid_until === undefined ? undefined : encodeAdmissionArtifact(kept))
/** P10 C2 validator: an intent's artifact is present exactly under P10 and decodes to exactly the kept admission (digest + reader signature). */
export const artifactBound = (p, kept) => (kept?.document?.valid_until === undefined ? p.admission_artifact === undefined : artifactMatchesKept(p.admission_artifact, kept))

export class ReleaseController {
  /**
   * @param {{delivery:object, adapter:{call:Function}, credentials:{production_release:object, production_recovery:object}, exclusion:{kind:string, verify:Function}, cfg?:object, forwardFix?:{derivedTasks:boolean}}} o
   */
  constructor({ delivery, adapter, credentials, exclusion, cfg = {}, forwardFix = { derivedTasks: false }, contract = REPOSITORY_RELEASE_CONTRACT, effectGate = null, authority = undefined }) {
    this.effectGate = effectGate // D3.9-R A1: MANDATORY (createEffectGate bound to THIS controller's exclusion); absent = the tick is blocked and every dispatch refused
    this.d = delivery; this.cfg = { ...RELEASE_DEFAULTS, networkDeadlineMs: 120_000, maxEffectAttempts: 2, ...cfg }; this.exclusion = exclusion; this.forwardFix = forwardFix; this.contract = contract; this.busy = false; this.started = false
    // Gamma E-3 (R-55, G-DERIVED-TASK-AUTHORITY): derived-task authority is POLICY. With a policy `authority` it is read from the signed policy (and a constructor grant next to it is refused); without one, a
    // controller whose effect gate is LIVE (not simulated) never holds it — the constructor flag stays a labelled-simulation configuration only.
    if (authority !== undefined) {
      const ra = releaseAuthority(authority); if (!ra) throw Object.assign(new Error('RELEASE.AUTHORITY_NOT_POLICY'), { code: 'RELEASE.AUTHORITY_NOT_POLICY' })
      if (forwardFix?.derivedTasks === true) throw Object.assign(new Error('RELEASE.CONSTRUCTOR_AUTHORITY_REFUSED'), { code: 'RELEASE.CONSTRUCTOR_AUTHORITY_REFUSED' })
      this.forwardFix = ra.forwardFix; this.cfg = { ...this.cfg, ...ra.cfg }
    } else if (effectGate && effectGate.simulated === false) this.forwardFix = Object.freeze({ derivedTasks: false })
    this.effects = new ReleaseEffects({ L: delivery.L, ctx: () => ({ ...delivery.ctx(), facts: { ...delivery.evalFacts(), release: (t) => this.releaseFacts(t), recovery: (t) => this.recoveryFacts(t) } }),
      observe: (op, p, e) => delivery.observe(op, p, e), adapter, credentials: Object.freeze({ production_release: credentials.production_release, production_recovery: credentials.production_recovery }),
      api: Object.freeze({
        production_release: Object.freeze({ op: 'dispatch_workflow', args: (p) => ({ workflow: p.workflow, ref: 'main', inputs: { release_sha: p.release_sha, version_bump: p.version_bump, automation_source_run_id: p.request_id, ...(p.reentry_source_run_id ? { reentry_source_run_id: p.reentry_source_run_id } : {}), ...(p.valid_until !== undefined ? { admission_valid_until: String(p.valid_until) } : {}), ...(p.admission_artifact !== undefined ? { admission_artifact: p.admission_artifact } : {}) } }) }),
        production_recovery: Object.freeze({ op: 'dispatch_workflow', args: (p) => ({ workflow: p.workflow, ref: 'main', inputs: { target_version: p.target_version, automation_source_run_id: p.request_id, ...(p.valid_until !== undefined ? { admission_valid_until: String(p.valid_until) } : {}), ...(p.admission_artifact !== undefined ? { admission_artifact: p.admission_artifact } : {}) } }) }) }), // P10 C2: the reader-signed admission travels with the request; the workflow's first job verifies it
      validator: (a) => this.validator(a), evaluatorParams: (a, p) => this.evaluatorParams(a, p), cfg: this.cfg, generation: () => this.exclusion?.generationToken, guard: () => this.d.sealGate?.guard?.() ?? { ok: true }, gate: () => this.effectGate })
  }
  get L() { return this.d.L }
  get policy() { return this.d.policy }
  get e() { return this.d.e }

  /** R-32: a live controller must hold a VERIFIED single-controller exclusion before any recovery or production operation (and keep holding it at every dispatch). */
  start() {
    if (this.started) return
    // D3.9 R-56 / F-6: the exclusion must be MINTED by the trusted exclusion module (a self-declared {kind:'os_lock'} is refused); a simulated one is accepted only in simulation; a live os_lock cannot be acquired yet
    const x = checkExclusion(this.exclusion, { simulated: this.cfg.simulated === true, prefix: 'RELEASE' }); if (!x.ok) throw Object.assign(new Error(x.code), { code: x.code })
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
  /** D3.9 R-50: accept a reader document with crash-safe keeping (kept-documents.mjs): same result shape as `delivery.accept`. */
  acceptKept(kind, op, params, scope) { return acceptKept(this.d, kind, op, params, scope, { maxAgeMs: this.cfg.keptDocumentMaxAgeMs }) }
  evaluatorParams(action, p) {
    const c = this.policy.contract; const a = c.actions[action]; const x = {}
    if (a?.checks?.includes('credential_scope')) x.credential_scope = Object.hasOwn(c.credential_scopes, action) ? action : 'production' // P8 splits the production scope per role
    if (a?.checks?.includes('release_target')) x.release = action === 'production_release' ? { repository: p.repository, kind: 'release', target_sha: p.release_sha, request_id: p.request_id, workflow: p.workflow, version_bump: p.version_bump, admission_digest: p.admission_digest }
      : { repository: p.repository, kind: 'recovery', target_sha: p.target_sha, request_id: p.request_id, workflow: p.workflow, target_version: p.target_version, admission_digest: p.admission_digest }
    return Object.keys(x).length ? x : undefined
  }
  validator(action) {
    return async (p, t) => {
      if (!checkExclusion(this.exclusion, { simulated: this.cfg.simulated === true, prefix: 'RELEASE' }).ok) return { ok: false, code: 'RELEASE.CONTROLLER_EXCLUSION_LOST' }
      const own = this.L.db.prepare("SELECT * FROM release_reservations WHERE kind='production' AND state='held'").get()
      if (action === 'production_release') {
        const f = await this.releaseFacts(t); if (!f?.ok) return { ok: false, code: f?.code ?? 'RELEASE.NOT_PLANNED' }
        const a = this.admission(f.facts.release_id)
        if (!own || own.release_id !== f.facts.release_id) return { ok: false, code: 'RELEASE.PRODUCTION_NOT_OWNED' }
        if (p.release_sha !== f.facts.target_sha || p.request_id !== f.facts.request_id || p.workflow !== WORKFLOWS.release || p.version_bump !== a.document.version_bump || (p.reentry_source_run_id ?? null) !== a.document.reentry_source_run_id || p.admission_digest !== a.digest || (p.valid_until ?? null) !== (a.document.valid_until ?? null)) return { ok: false, code: 'RELEASE.TARGET_MISMATCH' }
        if (!artifactBound(p, a)) return { ok: false, code: 'RELEASE.ADMISSION_ARTIFACT_MISMATCH' } // P10 C2: the artifact IS the kept, reader-signed admission (and only under the P10 fence)
        if (p.valid_until !== undefined && this.L.now() >= p.valid_until) return { ok: false, code: 'RELEASE.ADMISSION_EXPIRED' } // R-49: never dispatch an expired request (the workflow would refuse it anyway)
        const o = await this.observeProduction(t.task_id, f.facts.release_id); if (!o.ok) return { ok: false, code: o.code }
        if (o.details.busy) return { ok: false, code: 'RELEASE.PRODUCTION_BUSY' }
        if (o.details.runtime.sha !== a.document.production_before.sha) return { ok: false, code: 'RELEASE.PRODUCTION_CHANGED_SINCE_ADMISSION' }
        return { ok: true }
      }
      if (action === 'production_recovery') {
        const f = await this.recoveryFacts(t); if (!f?.ok) return { ok: false, code: f?.code ?? 'RECOVERY.NOT_PLANNED' }
        if (!own || own.release_id !== f.facts.release_id) return { ok: false, code: 'RECOVERY.PRODUCTION_NOT_OWNED' }
        if (p.target_sha !== f.facts.target_sha || p.target_version !== f.facts.target_version || p.request_id !== f.facts.request_id || p.workflow !== WORKFLOWS.rollback || p.admission_digest !== f.facts.admission_digest || (p.valid_until ?? null) !== (this.recoveryAdmission(f.facts.recovery_id)?.document?.valid_until ?? null)) return { ok: false, code: 'RECOVERY.TARGET_MISMATCH' }
        if (!artifactBound(p, this.recoveryAdmission(f.facts.recovery_id))) return { ok: false, code: 'RECOVERY.ADMISSION_ARTIFACT_MISMATCH' } // P10 C2
        if (p.valid_until !== undefined && this.L.now() >= p.valid_until) return { ok: false, code: 'RECOVERY.ADMISSION_EXPIRED' }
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
    return o.ok ? { ok: true, details: o.observation.details, envelope: envelopeOf(o.observation) } : { ok: false, code: o.code, reset_at: o.reset_at } // D3.9-R2: the signed envelope, journaled as the basis of a sealed-row transition
  }
  /** D3.9-R2 (R1): journal the independently signed basis of a release-path transition (a no-op unless the ledger was restored; restore/seal-inventory.mjs decides whether it is enough). Call inside the transaction. */
  journal(table, pk, to, basis) { if (basis) journalTransition(this.L, { table, pk, to, basis }) }
  admissionBasis(rel) { const a = this.admission(rel.release_id); return a?.document && a.evidence_id ? { kind: 'document', doc_kind: 'release_admission', document: a.document, evidence_id: a.evidence_id } : null }

  // ------------------------------------------------------------------ the loop
  async tick() {
    if (this.busy) return { progressed: false, busy: true }
    this.busy = true
    try { this.start(); const e = await ensureEffectGate(this.effectGate); if (!e.ok) return { progressed: false, steps: [], blocked: e.code }; const g = this.d.sealGate ? await this.d.sealGate.ensure() : { ok: true }; if (!g.ok) return { progressed: false, steps: [], blocked: g.code }; return await this.#tick() } finally { this.busy = false } // D3.9-R A1: the mandatory effect gate (containment, restore seal, exclusion) first; D3.9 F-1 extra gate after
  }
  async #tick() {
    const L = this.L; const out = []
    // D3.9 R-46: every per-item loop below is individually CONTAINED (contain()): one item's exception is recorded, backs off, and after `maxStepFailures` becomes an observable suspension; it never aborts the tick
    // or the other items, and never releases production ownership (an uncertain effect stays uncertain, a non-terminal release stays non-terminal).
    for (const i of L.db.prepare("SELECT * FROM action_intents WHERE action IN ('production_release','production_recovery') AND status='uncertain' ORDER BY created_at").all()) {
      if (!pollDue(L, i.task_id, `reconcile:${i.intent_id}`)) continue
      out.push({ task_id: i.task_id, ...(await this.contain(i.task_id, `reconcile:${i.intent_id}`, async () => {
        const r = await this.effects.reconcile(i)
        if (r.status === 'uncertain') { schedulePoll(L, i.task_id, `reconcile:${i.intent_id}`, { baseMs: 30_000, maxMs: 10 * 60_000, code: r.code, at: r.reset_at }); this.retain(i, r.code) }
        else if (r.status === 'conflict') return { ...this.ownerBlock([i.task_id], 'PRODUCTION_REMOTE_CONFLICT'), action: `release_reconcile:${r.status}` }
        return { progressed: r.status !== 'uncertain', action: `release_reconcile:${r.status}` }
      }, { kind: 'release_reconcile_error', cause: 'RELEASE_RECONCILE_FAILING' })) })
    }
    // F-3: undecided merges AND decided merges whose follow-up was never applied (completion without a release / mobile owner block: the task is still `merged` although the decision needs no release —
    // a pre-atomic row, or a held suspension that ended). Both re-run decide(), which RE-DERIVES the decision from the reader's own read and acts on the freshly verified document, never on the row.
    for (const t of L.db.prepare(`SELECT m.task_id FROM merge_receipts m JOIN tasks t ON t.task_id=m.task_id WHERE t.state='merged' AND t.cancelled=0 AND (
        NOT EXISTS (SELECT 1 FROM release_decisions d WHERE d.task_id=m.task_id AND d.merge_commit_sha=m.merge_commit_sha) OR
        EXISTS (SELECT 1 FROM release_decisions d WHERE d.task_id=m.task_id AND d.merge_commit_sha=m.merge_commit_sha AND (d.decision<>'release_required' OR json_extract(t.lifecycle_json,'$.production_required')=0))) ORDER BY m.recorded_at, m.rowid`).all()) {
      if (!pollDue(L, t.task_id, 'release_decision') || !suspensionAllowsRun(this.e, t.task_id)) continue
      out.push({ task_id: t.task_id, ...(await this.guarded(t.task_id, 'release_decision', () => this.decide(t.task_id))) })
    }
    // D3.9-R A9 (REL-5): planning is CONTAINED like every other per-item step (a throwing plan never aborts the tick, the sweep, the forward-fix monitor or the ownership checks after it)
    if (!this.active().length) { const pend = () => L.db.prepare("SELECT task_id FROM tasks WHERE state IN ('merged','production_incident') AND cancelled=0 ORDER BY task_id").all().map((x) => x.task_id); const subj = pend()[0] ?? null
      const r = await this.contain(subj, 'release_plan', async () => (await this.plan()) ?? NONE, { kind: 'release_plan_error', cause: 'RELEASE_PLAN_FAILING', ids: pend }); if (r !== NONE) out.push(r) }
    for (const rel of this.active()) {
      if (!pollDue(L, rel.anchor_task_id, `release:${rel.release_id}`)) continue
      const r = await this.contain(rel.anchor_task_id, `release:${rel.release_id}`, () => this.step(rel), { kind: 'release_step_error', cause: 'RELEASE_STEP_FAILING', ids: () => this.tasksOf(rel), detail: { release_id: rel.release_id } })
      out.push({ task_id: rel.anchor_task_id, release_id: rel.release_id, ...r })
    }
    // review M4: a task of a VERIFIED-HEALTHY release that could not complete at that moment (owner hold, suspension) completes as soon as it can — never stranded (D3.9 R-48: d39-release-residuals)
    for (const x of L.db.prepare("SELECT rt.task_id, r.release_id FROM release_tasks rt JOIN releases r ON r.release_id=rt.release_id JOIN tasks t ON t.task_id=rt.task_id WHERE r.state='verified_healthy' AND t.state<>'completed' AND t.cancelled=0").all()) {
      out.push({ task_id: x.task_id, ...(await this.contain(x.task_id, 'release_complete_sweep', () => {
        const rel = L.db.prepare('SELECT * FROM releases WHERE release_id=?').get(x.release_id); return this.completeTask(rel, x.task_id, JSON.parse(rel.outcome_json).verification_digest) ? { progressed: true, action: 'completed_after_hold' } : NONE
      }, { kind: 'release_sweep_error', cause: 'RELEASE_COMPLETION_SWEEP_FAILING' })) })
    }
    // a forward fix outlives the (terminal) release it repairs: its corrective task is monitored until it completes or stops (bounded by that task's own budgets)
    for (const rec of L.db.prepare("SELECT c.* FROM production_recoveries c WHERE c.strategy='forward_fix' AND c.state='started' ORDER BY c.created_at").all()) {
      const rel = L.db.prepare('SELECT * FROM releases WHERE release_id=?').get(rec.release_id); if (!TERMINAL_RELEASE.includes(rel.state)) continue
      if (pollDue(L, rel.anchor_task_id, `forward_fix:${rec.recovery_id}`)) out.push({ task_id: rel.anchor_task_id, ...(await this.contain(rel.anchor_task_id, `forward_fix:${rec.recovery_id}`, async () => { const r = await this.continueRecovery(rel, rec, null); if (!r.progressed) schedulePoll(L, rel.anchor_task_id, `forward_fix:${rec.recovery_id}`, { baseMs: this.cfg.pollBaseMs, maxMs: this.cfg.pollMaxMs, code: 'FORWARD_FIX_IN_PROGRESS' }); return r }, { kind: 'release_forward_fix_error', cause: 'RELEASE_FORWARD_FIX_MONITOR_FAILING' })) })
    }
    // whoever reconciled it (this controller or the delivery controller), a RETAINED production effect keeps production owned as UNRESOLVED (never released by a timeout or a heartbeat)
    for (const i of L.db.prepare("SELECT * FROM action_intents WHERE action IN ('production_release','production_recovery') AND status='uncertain'").all()) await this.contain(i.task_id, `unresolved:${i.intent_id}`, () => { if (L.meta(`unresolved_effect:${i.intent_id}`)) { L.db.prepare("UPDATE release_reservations SET state='unresolved' WHERE kind='production' AND state='held'").run(); this.announceUnresolved(i) } return NONE }, { kind: 'release_unresolved_announce_error', cause: 'RELEASE_UNRESOLVED_ANNOUNCE_FAILING' }) // R-49: observable, once; D3.9-R A9 (REL-5): contained
    // D3.9-R A9 (REL-6): an UNRESOLVED reservation whose retained effects the reader has since resolved (authenticated presence, or the P10 fence's absence) returns to HELD — never to released, never by time
    await this.contain(null, 'reservation_resolution', () => { resolveUnresolvedReservations(L); return NONE }, { kind: 'release_reservation_resolution_error', cause: 'RELEASE_RESERVATION_RESOLUTION_FAILING' })
    for (const r of L.db.prepare("SELECT * FROM release_reservations WHERE kind='production' AND state IN ('held','unresolved')").all()) {
      const rel = L.db.prepare('SELECT anchor_task_id FROM releases WHERE release_id=?').get(r.release_id)
      await this.contain(rel?.anchor_task_id ?? null, `ownership:${r.reservation_id}`, async () => { await this.maybeReleaseOwnership(r); return NONE }, { kind: 'release_ownership_error', cause: 'RELEASE_OWNERSHIP_CHECK_FAILING' }) // a failure keeps production OWNED (the safe default)
    }
    return { progressed: out.some((x) => x.progressed), steps: out, next_wakeup: this.d.nextWakeup() }
  }
  wait(taskId, subject, code, { at = null } = {}) { schedulePoll(this.L, taskId, subject, { baseMs: this.cfg.pollBaseMs, maxMs: this.cfg.pollMaxMs, code, at }); return { progressed: false, waiting: code } }
  /**
   * D3.9 R-46 — per-item containment. `fn`'s exception is recorded (`kind`, sanitized code, attempt), backs the item off, and after `maxStepFailures` consecutive failures (reset only by real progress) suspends `ids`
   * with `cause` — an OBSERVABLE technical suspension. It never changes a release's state, so production ownership (released only for a TERMINAL release on an observed idle production) is never released by it.
   * SIM_CRASH (a simulated process crash) is never swallowed. A null task id (an orphaned reservation) is recorded on the controller's own ledger meta only.
   */
  async contain(taskId, subject, fn, { kind, cause, ids = null, detail = {} }) {
    const L = this.L; const key = `release_failures:${subject}:${taskId ?? 'none'}`
    try { const r = await fn(); if (r?.progressed === true) L.db.prepare('DELETE FROM meta WHERE key=?').run(key); return r ?? NONE } catch (e) {
      if (e?.code === 'SIM_CRASH') throw e
      const code = String(e?.code ?? e?.message ?? 'ERROR').replace(/[^A-Za-z0-9_.:-]/g, '').slice(0, 60); const n = Number(L.meta(key) ?? 0) + 1; L.setMeta(key, n)
      if (taskId === null) return { progressed: false, waiting: code }
      L.recordRecovery(taskId, kind, { subject, code, attempt: n, ...detail })
      const w = this.wait(taskId, subject, code)
      if (n >= this.cfg.maxStepFailures) { let who = null; try { who = typeof ids === 'function' ? ids() : ids } catch { who = null } const fresh = (who?.length ? who : [taskId]).filter((t) => !this.isSettled(t) && !L.getSuspension(t)); if (fresh.length) return this.suspend(fresh, cause, [subject.split(':')[0], code]) }
      return w
    }
  }

  // ------------------------------------------------------------------ D3.7-C: the release decision of each merged change
  async decide(taskId) {
    const L = this.L; const t = L.getTask(taskId); const rc = L.db.prepare('SELECT * FROM merge_receipts WHERE task_id=? AND candidate_sha=?').get(taskId, t.head_sha)
    // D3.9 R-53: a receipt row that does not link to the task's own accepted, reader-signed receipt evidence is never acted on (terminal technical suspension: an integrity question for the owner)
    const link = this.linkage(rc, { currentHead: t.head_sha }); if (!link.ok) return this.suspend([taskId], 'RELEASE_RECEIPT_LINKAGE_BROKEN', [link.code], true, 'The merge receipt row of this task does not link to its own reader-signed receipt evidence (R-53). It is never acted on: inspect the ledger (G-ISSUER-INDEPENDENT-FACTS) before resuming.')
    // F-3 recovery: the reader-SIGNED document is kept (meta) the moment it is verified, BEFORE the transaction, and RE-VERIFIED on every use (signature, digest, evidence link, this merge). A retry after a
    // rolled-back follow-up therefore never depends on the issuer re-serving the same envelope (it re-serves the OLD envelope for a NEW document, which cannot be linked) and never waits out an evidence TTL.
    const mkey = `release_decision_signed:${taskId}:${rc.merge_commit_sha}`; let a = null; let v = null
    // an INVALIDATED evidence row (e.g. after a disaster-recovery restore) is never revived: the kept document is dropped and the decision is re-issued from a fresh reader read
    try { const kept = JSON.parse(L.meta(mkey) ?? 'null'); if (kept) { const ev = L.db.prepare('SELECT * FROM evidence WHERE evidence_id=?').get(kept.evidence_id); const w = ev && ev.invalidated_at === null ? verifyDocument(this.policy, 'release_decision', kept.issued, ev) : { ok: false }; if (w.ok && w.document.merge_commit_sha === rc.merge_commit_sha) { v = w; a = { ok: true, evidence_id: kept.evidence_id } } else L.db.prepare('DELETE FROM meta WHERE key=?').run(mkey) } } catch { L.db.prepare('DELETE FROM meta WHERE key=?').run(mkey) }
    if (!v) {
      a = await this.d.accept(this.d.verifier, 'issue_release_decision', { task_id: taskId })
      if (!a.ok) return /NOT_AN_ISSUER_OF_TYPE|EVIDENCE_TYPE_NOT_IN_POLICY/.test(a.code) ? this.suspend([taskId], 'RELEASE_DECISION_AUTHORITY_MISSING', [a.code], true, 'The active policy has no release_decision evidence (proposal P8).') : this.wait(taskId, 'release_decision', a.code)
      v = verifyDocument(this.policy, 'release_decision', a.issued, L.db.prepare('SELECT * FROM evidence WHERE evidence_id=?').get(a.evidence_id)); if (!v.ok || v.document.merge_commit_sha !== rc.merge_commit_sha) return this.wait(taskId, 'release_decision', v.code ?? 'RELEASE.DECISION_NOT_THIS_MERGE')
      L.setMeta(mkey, JSON.stringify({ evidence_id: a.evidence_id, issued: { document: a.issued.document, document_signature: a.issued.document_signature, document_digest: a.issued.document_digest } }))
    }
    const doc = v.document
    const prior = L.db.prepare('SELECT decision FROM release_decisions WHERE task_id=? AND merge_commit_sha=?').get(taskId, doc.merge_commit_sha)
    if (prior && prior.decision !== doc.decision) { L.recordRecovery(taskId, 'release_decision_row_mismatch', { recorded: prior.decision, verified: doc.decision }); return this.suspend([taskId], 'RELEASE_DECISION_ROW_MISMATCH', [prior.decision, doc.decision], true, 'The ledger row disagrees with the reader-verified release decision for this merge; never acted on. Inspect the ledger (G-ISSUER-INDEPENDENT-FACTS) before resuming.') }
    // F-3: the decision row and its follow-up commit TOGETHER or not at all. A failure inside the follow-up rolls the row back, so the task is simply decided again (the issuer re-serves the same
    // unexpired envelope for the same subject: idempotent); a row can never exist without its follow-up having been applied or deliberately held (suspension / owner block, themselves in the same transaction).
    return L.tx(() => {
      L.db.prepare('INSERT OR IGNORE INTO release_decisions(task_id,merge_commit_sha,decision,classification_json,evidence_id,decided_at) VALUES (?,?,?,?,?,?)').run(taskId, doc.merge_commit_sha, doc.decision, JSON.stringify({ deployable: doc.deployable, mobile: doc.mobile, unclassified: doc.unclassified, non_deployable_count: doc.non_deployable_count }), a.evidence_id, L.now())
      this.status(taskId, 'release_decision', { decision: doc.decision, merge_commit_sha: doc.merge_commit_sha })
      const r = this.followUp(taskId, doc); L.db.prepare('DELETE FROM meta WHERE key=?').run(mkey); return r // the kept document goes in the SAME commit; a rollback keeps it for the retry
    })
  }
  /** The follow-up of a recorded release decision (idempotent: it acts only on a task still in `merged`). */
  followUp(taskId, doc) {
    const t = this.L.getTask(taskId); if (t.state !== 'merged') return NONE
    const pr = t.lifecycle.production_required
    if (doc.decision === 'release_required' && pr) return P('release_required') // the planner takes it from here
    if (doc.decision === 'mobile_distribution_required' && pr) return this.ownerBlock([taskId], 'MOBILE_DISTRIBUTION_NOT_AUTOMATED')
    return this.completeWithoutRelease(taskId, doc)
  }
  /** One task's decision / follow-up must never take the whole tick (and every other task) down: a failure is recorded, backs off, and after a bound becomes an OBSERVABLE technical suspension. */
  async guarded(taskId, subject, fn) {
    const L = this.L; const key = `release_failures:${subject}:${taskId}`
    try { const r = await fn(); if (r?.progressed === true) L.db.prepare('DELETE FROM meta WHERE key=?').run(key); return r } catch (e) {
      if (e?.code === 'SIM_CRASH') throw e
      const code = String(e?.code ?? e?.message ?? 'ERROR').replace(/[^A-Za-z0-9_.:-]/g, '').slice(0, 60); const n = Number(L.meta(key) ?? 0) + 1; L.setMeta(key, n)
      L.recordRecovery(taskId, 'release_followup_error', { subject, code, attempt: n })
      return n >= this.cfg.maxFollowUpFailures ? this.suspend([taskId], 'RELEASE_FOLLOWUP_FAILING', [subject, code]) : this.wait(taskId, subject, code)
    }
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
    const first = L.db.prepare('SELECT task_id FROM merge_receipts ORDER BY recorded_at, rowid LIMIT 1').get(); if (!first) return null
    await this.refreshMergeOrder(first.task_id) // R-54: before ANY receipt-order-dependent decision
    const inp = this.planInputs(); const { receipts, tasks } = inp; const isPending = (id) => ['merged', 'production_incident'].includes(tasks.find((t) => t.task_id === id)?.state)
    const pending = receipts.filter((r) => isPending(r.task_id)); const stuck = inp.mergeOrder.unordered.filter(isPending); const deferred = inp.mergeOrder.deferred.filter(isPending)
    if (!pending.length && !stuck.length) { if (!deferred.length) { this.clearStall(); return null } return { task_id: deferred[0], ...this.stallCheck(deferred[0], { code: 'RELEASE.MERGE_ORDER_HORIZON' }, tasks), ...this.wait(deferred[0], 'release_plan', 'RELEASE.MERGE_ORDER_HORIZON') } } // D3.9-R2 (M8): never silent
    const anchor = pending.at(-1)?.task_id ?? stuck[0]; if (!pollDue(L, anchor, 'release_plan')) return null
    const o = await this.observeProduction(anchor)
    const plan = planRelease({ ...this.planInputs(), production: o.ok ? o.details : null, mergesInFlight: this.mergesInFlight() })
    if (plan.action === 'none') { this.clearStall(); return null }
    if (plan.code !== 'RELEASE.MERGE_ORDER_UNKNOWN') L.db.prepare("DELETE FROM meta WHERE key LIKE 'release_order_unknown:%'").run() // D3.9-R A9 (REL-8): the counter is CONSECUTIVE — a read that places the receipts resets it
    if (plan.action === 'wait' && plan.code === 'RELEASE.MERGE_ORDER_UNKNOWN') { const r = this.orderUnknown(anchor, inp); if (r) return { task_id: anchor, ...r } }
    if (plan.action === 'wait') return { task_id: anchor, ...this.stallCheck(anchor, plan, tasks), ...this.wait(anchor, 'release_plan', plan.code) }
    // D3.9-R2 (M1): the stall is cleared only once the planned release is WRITTEN (below) or the plan is blocked — clearing it before the insert restarted a UNIQUE-conflict wait's timer on every tick (never escalated)
    if (plan.action === 'blocked') this.clearStall()
    if (plan.action === 'blocked') return { task_id: anchor, ...this.suspend(plan.include?.map((x) => x.task_id) ?? [anchor], 'RELEASE_PLAN_BLOCKED', [plan.code], true, 'The release planner found no coherent target that has not already been attempted. A fix must merge a newer change.') }
    const id = `rel-${digestOf({ target: plan.target.sha, anchor: plan.target.anchor_task_id }).slice(0, 20)}`; const req = `v3-rel-${hex(`${id}:1`).slice(0, 24)}`; const now = L.now()
    try {
      L.tx(() => {
        L.db.prepare("INSERT INTO releases(release_id,kind,target_sha,anchor_task_id,previous_sha,previous_version,request_id,plan_digest,state,created_at,updated_at) VALUES (?,'release',?,?,?,?,?,?,'planned',?,?)")
          .run(id, plan.target.sha, plan.target.anchor_task_id, o.details.runtime.sha, o.details.runtime.version, req, digestOf(plan), now, now)
        for (const x of plan.include) L.db.prepare('INSERT INTO release_tasks(release_id,task_id,merge_commit_sha) VALUES (?,?,?)').run(id, x.task_id, x.merge_commit_sha)
        L.db.prepare("INSERT INTO release_reservations(reservation_id,kind,release_id,state,acquired_at) VALUES (?,'production',?,'held',?)").run(`prd-${hex(`${id}:${now}`).slice(0, 20)}`, id, now) // DB-unique: one owner
      })
    } catch (e) { const code = /UNIQUE|constraint/i.test(String(e?.message)) ? 'RELEASE.PRODUCTION_OWNED_OR_TARGET_USED' : 'RELEASE.PLAN_WRITE_FAILED'; return { task_id: anchor, ...this.stallCheck(anchor, { code }, tasks), ...this.wait(anchor, 'release_plan', code) } } // D3.9-R A9 (REL-1): this wait ESCALATES like every planner wait (an ownership that never frees is never silent)
    this.clearStall() // D3.9-R2 (M1): only after a successful write
    this.status(anchor, 'release_planned', { release_id: id, target_sha: plan.target.sha, tasks: plan.include.map((x) => x.task_id), reentry: plan.reentry })
    return { task_id: anchor, ...P('release_planned') }
  }
  /**
   * D3.9 R-54: ask the reader for the order in which the V3 merges LANDED ON MAIN (its own read of the first-parent chain, receipts it issued itself). The result is a signed observation; the controller's
   * `recorded_at` order is never used to pick a release target or to list its members. An unavailable observation means "no independent order" and the planner waits (and its stall is escalated).
   */
  async refreshMergeOrder(taskId) {
    // D3.9-R A9 (REL-2): the reader reports only the WINDOW after the production runtime on main's first-parent chain, in signed PAGES (`next_after_index`); every page must describe the SAME main. More pages
    // than `maxMergeOrderPages` is a loud refusal (the planner waits and its stall escalates), never a silent truncation.
    const rank = new Map(); const unordered = new Map(); const inProduction = new Set(); let main = null; let after = null
    for (let page = 0; page < (this.cfg.maxMergeOrderPages ?? 8); page += 1) {
      const o = await this.d.observe('observe_merge_order', { task_id: taskId, ...(after !== null ? { after_index: after } : {}) }, { task_id: taskId, subject: 'merge_order:main' })
      if (!o.ok) { this.mergeOrder = { ok: false, code: o.code, reset_at: o.reset_at }; return this.mergeOrder }
      const d = o.observation.details; if (main !== null && d.main !== main) { this.mergeOrder = { ok: false, code: 'RELEASE.MERGE_ORDER_INCONSISTENT' }; return this.mergeOrder }
      main = d.main; for (const x of d.order) rank.set(x.merge_commit_sha, x.index); if (page === 0) { for (const x of d.unordered) unordered.set(x.merge_commit_sha, x.reason); for (const x of d.in_production ?? []) inProduction.add(x.merge_commit_sha) }
      if (!Number.isSafeInteger(d.next_after_index)) { this.mergeOrder = { ok: true, rank, unordered, inProduction, main, horizon: null }; return this.mergeOrder }
      if (after !== null && d.next_after_index <= after) { this.mergeOrder = { ok: false, code: 'RELEASE.MERGE_ORDER_INCONSISTENT' }; return this.mergeOrder }
      after = d.next_after_index
    }
    // D3.9-R2 (M8): more pages than the budget is no longer a planner deadlock. The pages read are a COMPLETE PREFIX of the window (contiguous from production; the reader scanned every receipt and listed every
    // unordered / in-production one on page 0), so a release can be planned inside it; every receipt past the HORIZON is ordered after it and is DEFERRED to a later release — listed, never omitted silently.
    this.mergeOrder = { ok: true, rank, unordered, inProduction, main, horizon: after }; return this.mergeOrder
  }
  /**
   * Merges that may still be about to land. A merge that was DISPATCHED or is UNCERTAIN may exist at the remote; an `intended` one counts only while it is still the live intent of a task that is waiting to merge — a
   * never-dispatched intent that was superseded (its authorization expired, a fresh package made a new intent) or whose task has since merged is INERT and must not hold the release plan forever (found by the D3.9
   * containment test: it stalled planning until the 24 h escalation).
   */
  mergesInFlight() {
    return this.L.db.prepare(`SELECT COUNT(*) c FROM action_intents i JOIN tasks t ON t.task_id=i.task_id WHERE i.action='merge_pull_request' AND (i.status IN ('dispatched','uncertain')
      OR (i.status='intended' AND i.superseded_by IS NULL AND t.cancelled=0 AND t.state='merge_eligible' AND i.created_at=(SELECT MAX(j.created_at) FROM action_intents j WHERE j.task_id=i.task_id AND j.action='merge_pull_request')))`).get().c
  }
  /** The ledger facts the planner (and the F-2 amendment) read. Receipts are sorted by the READER's merge order; without one they stay in recording order and `mergeOrder.ok` is false (the planner then waits). */
  planInputs() {
    const L = this.L; const all = L.db.prepare('SELECT * FROM merge_receipts ORDER BY recorded_at, rowid').all(); const mo = this.mergeOrder
    // D3.9 R-53: a receipt row whose evidence link does not hold (missing / foreign / unsigned / wrong candidate) is never planned around — it joins the unordered set with its own reason
    const linkBad = new Map(all.map((r) => [r, this.linkage(r)]).filter(([, l]) => !l.ok).map(([r, l]) => [r.merge_commit_sha, l.code]))
    const placed = (r) => mo?.ok && mo.rank.has(r.merge_commit_sha) && !linkBad.has(r.merge_commit_sha)
    // D3.9-R2 (M8): past the horizon of a complete prefix = ordered after it by the reader's own statement (not unordered, not in production, link sound): deferred to a later release, never planned around
    const beyond = (r) => mo?.ok && mo.horizon != null && !placed(r) && !mo.unordered.has(r.merge_commit_sha) && !mo.inProduction?.has(r.merge_commit_sha) && !linkBad.has(r.merge_commit_sha)
    const why = (r) => linkBad.get(r.merge_commit_sha) ?? mo.unordered.get(r.merge_commit_sha) ?? (mo.inProduction?.has(r.merge_commit_sha) ? 'RANGE_ALREADY_IN_PRODUCTION' : 'RANGE_MERGE_NOT_ON_MAIN')
    const ranked = mo?.ok ? all.filter(placed).sort((a, b) => mo.rank.get(a.merge_commit_sha) - mo.rank.get(b.merge_commit_sha)) : all.filter((r) => !linkBad.has(r.merge_commit_sha))
    const loose = mo?.ok ? all.filter((r) => !placed(r) && !beyond(r)) : []
    const mergeOrder = mo?.ok ? { ok: true, unordered: loose.map((r) => r.task_id), reasons: Object.fromEntries(loose.map((r) => [r.task_id, why(r)])), deferred: all.filter(beyond).map((r) => r.task_id), horizon: mo.horizon } : { ok: false, code: mo?.code ?? 'RELEASE.MERGE_ORDER_NOT_READ', unordered: [], deferred: [] }
    return { mergeOrder, receipts: ranked, decisions: L.db.prepare('SELECT * FROM release_decisions').all(), releases: L.db.prepare('SELECT * FROM releases').all(), releaseTasks: L.db.prepare('SELECT * FROM release_tasks').all(),
      tasks: L.db.prepare('SELECT task_id, state, cancelled, lifecycle_json FROM tasks').all().map((t) => ({ task_id: t.task_id, state: t.state, cancelled: t.cancelled === 1, production_required: JSON.parse(t.lifecycle_json).production_required })) }
  }
  /**
   * D3.9 R-54: a merged task whose receipt has no INDEPENDENT position (the reader did not issue it itself, or its commit is not on main's first-parent chain) is an integrity question for the owner, exactly like
   * an unverified range commit (R-58). A few consecutive observations absorb a transient read; then the task is owner-blocked once, atomically, naming the reader's reason. Never planned around.
   */
  orderUnknown(anchor, inp) {
    const L = this.L; const key = `release_order_unknown:${anchor}`; const n = Number(L.meta(key) ?? 0) + 1; L.setMeta(key, n)
    if (n < (this.cfg.maxOrderUnknownPolls ?? 3)) return null
    const ids = inp.mergeOrder.unordered.filter((id) => ['merged', 'production_incident'].includes(inp.tasks.find((t) => t.task_id === id)?.state)); if (!ids.length) return null
    const reason = inp.mergeOrder.reasons[ids[0]] ?? 'RANGE_MERGE_NOT_ON_MAIN'; const code = /^RECEIPT\./.test(reason) ? reason : `ISSUER.${reason}`
    return L.tx(() => { L.db.prepare('DELETE FROM meta WHERE key=?').run(key); L.recordRecovery(anchor, 'release_merge_order_unknown', { tasks: ids.slice(0, 20), reasons: ids.slice(0, 20).map((i) => inp.mergeOrder.reasons[i]) })
      this.status(anchor, 'release_merge_order_unknown', { code: reason }); return this.ownerBlock(ids, `RELEASE_RANGE_NOT_VERIFIABLE:${code}`) })
  }
  /** D3.9 R-53: the receipt row's evidence link (receipt-linkage.mjs); a verified link is immutable evidence, so only successes are cached. */
  linkage(rc, o) {
    const k = `${rc.evidence_id}:${rc.receipt_digest}:${rc.candidate_sha}:${rc.merge_commit_sha}:${o?.currentHead ?? ''}`; this.linkOk ??= new Set(); if (this.linkOk.has(k)) return { ok: true }
    const l = verifyReceiptLinkage(this.L, this.policy, rc, o); if (l.ok) this.linkOk.add(k); return l
  }
  clearStall() { this.L.db.prepare("DELETE FROM meta WHERE key LIKE 'release_stall:%' OR key LIKE 'release_stall_escalated:%'").run() }
  /** F-2: a planner WAIT that outlives `releaseStallEscalationMs` is never silent: the pending tasks get an owner block naming the code (once per stall), and the stall is recorded. A forward fix in
   *  flight is a legitimate wait for a newer target and is not escalated. Returns {} (the caller still waits; the block removes the pending tasks from the plan). */
  stallCheck(anchor, plan, tasks) {
    const L = this.L; if (plan.code === 'RELEASE.IN_PROGRESS') return {} // an active release has its own bounded timers
    if (plan.code === 'RELEASE.AWAITING_NEWER_TARGET' && L.db.prepare("SELECT 1 FROM production_recoveries WHERE strategy='forward_fix' AND state='started'").get()) return {}
    const key = `release_stall:${plan.code}`; let since = Number(L.meta(key) ?? 0); if (!since) { since = L.now(); L.setMeta(key, since) }
    if (L.now() - since < this.cfg.releaseStallEscalationMs || L.meta(`release_stall_escalated:${plan.code}`)) return {}
    L.setMeta(`release_stall_escalated:${plan.code}`, L.now())
    const ids = tasks.filter((t) => t.production_required && !t.cancelled && ['merged', 'production_incident'].includes(t.state)).map((t) => t.task_id)
    L.recordRecovery(anchor, 'release_plan_stalled', { code: plan.code, since, tasks: ids.slice(0, 20) }); this.status(anchor, 'release_plan_stalled', { code: plan.code })
    try { this.ownerBlock(ids, `RELEASE_PLAN_STALLED:${plan.code.replace(/^RELEASE\./, '')}`) } catch { this.suspend(ids, 'RELEASE_PLAN_STALLED', [plan.code], false, 'The release plan has been waiting beyond its bound; inspect the recorded stall and resume.') }
    return {}
  }
  async maybeReleaseOwnership(r) {
    const rel = this.L.db.prepare('SELECT * FROM releases WHERE release_id=?').get(r.release_id)
    if (!TERMINAL_RELEASE.includes(rel.state) || r.state !== 'held') return
    // D3.9-R A9 (REL-1): an intent that was NEVER SENT (`intended`: never marked dispatched, or returned there by a proven pre-transport refusal) cannot land; one that MAY have been sent keeps production owned
    const ns = neverSentIntents(this.L, rel); if (!ns) return
    const o = await this.observeProduction(rel.anchor_task_id, rel.release_id); if (!o.ok || o.details.busy) return // released ONLY on an observed idle production — never on a timeout or a heartbeat
    this.L.tx(() => {
      for (const x of ns.retire) { this.L.setMeta(`intent_retired:${x.intent.intent_id}`, JSON.stringify({ release_id: rel.release_id, intent_class: x.intent_class, at: this.L.now() })); this.L.recordRecovery(x.intent.task_id, 'production_intent_retired', { intent_id: x.intent.intent_id, release_id: rel.release_id, intent_class: x.intent_class }) }
      this.L.db.prepare("UPDATE release_reservations SET state='released', released_at=?, release_basis=? WHERE reservation_id=? AND state='held'").run(this.L.now(), `observed_idle:${rel.state}${ns.retire.length ? ':never_sent_retired' : ''}`, r.reservation_id)
      this.journal('release_reservations', r.reservation_id, 'released', o.envelope ? { kind: 'observation', envelope: o.envelope } : null) // D3.9-R2 (N-1): the reader-signed idle observation
    })
  }
  retain(i, code) {
    this.d.retainUnresolved(i, code)
    if (this.L.meta(`unresolved_effect:${i.intent_id}`)) { this.L.db.prepare("UPDATE release_reservations SET state='unresolved' WHERE kind='production' AND state='held'").run(); this.announceUnresolved(i) } // production stays owned while an effect may still land
  }
  /**
   * D3.9 R-49 / F-4: an unresolved production dispatch is never a silent stall. ONCE, atomically, the live tasks of its release are owner-blocked PRODUCTION_EFFECT_UNRESOLVED and the retained effect is recorded and
   * announced. Production stays OWNED: nothing releases it except the reader's own evidence (a `present` run, or the workflow-enforced request-expiry fence of proposal P10, observation.mjs fenceAbsenceProven); an owner
   * decision to unblock the TASKS never touches the reservation. Releasing an unresolved reservation by an owner decision is a protected owner-action design (doc 66 §R-49), deliberately not built.
   */
  announceUnresolved(i) {
    const L = this.L; const key = `unresolved_effect_blocked:${i.intent_id}`; if (L.meta(key)) return
    const rel = L.db.prepare('SELECT * FROM releases WHERE anchor_task_id=? ORDER BY created_at DESC LIMIT 1').get(i.task_id); const ids = rel ? this.tasksOf(rel) : []
    L.tx(() => { L.setMeta(key, L.now()); L.recordRecovery(i.task_id, 'production_effect_unresolved', { intent_id: i.intent_id, action: i.action, production_owned: true })
      this.status(i.task_id, 'production_effect_unresolved', { release_id: rel?.release_id ?? null, code: 'PRODUCTION_EFFECT_UNRESOLVED' }); this.ownerBlock(ids.length ? ids : [i.task_id], 'PRODUCTION_EFFECT_UNRESOLVED') })
  }

  // ------------------------------------------------------------------ D3.7-D/E: one release, step by step
  /** The release's LIVE tasks: the ones this controller moves, completes, blocks or suspends. CARRIED members (completed without a release, cancelled — F-2) are listed in release_tasks for the reader's
   *  completeness rule but are never touched here. */
  tasksOf(rel) { return this.L.db.prepare("SELECT rt.task_id FROM release_tasks rt JOIN tasks t ON t.task_id=rt.task_id WHERE rt.release_id=? AND t.state<>'completed' AND t.cancelled=0 ORDER BY rt.rowid").all(rel.release_id).map((r) => r.task_id) }
  setState(rel, state, outcome = null) { this.L.db.prepare('UPDATE releases SET state=?, updated_at=?, outcome_json=COALESCE(?,outcome_json) WHERE release_id=?').run(state, this.L.now(), outcome ? JSON.stringify(outcome) : null, rel.release_id) }
  async step(rel) {
    const L = this.L; const id = rel.anchor_task_id; const sub = `release:${rel.release_id}`
    const intent = (action) => L.db.prepare("SELECT * FROM action_intents WHERE task_id=? AND action=? ORDER BY created_at DESC LIMIT 1").get(id, action)
    if (rel.state === 'planned') {
      const ri = intent('production_release'); if (ri && ri.status === 'uncertain') return this.wait(id, sub, 'RELEASE_EFFECT_UNRESOLVED')
      if (ri && ['succeeded', 'reconciled_succeeded'].includes(ri.status) && JSON.parse(ri.params_json).request_id === this.requestOf(rel)) { L.tx(() => { this.setState(rel, 'requested'); this.journal('releases', rel.release_id, 'requested', this.admissionBasis(rel)) }); return P('release_requested') }
      { const m = verifyReleaseMembers(L, this.policy, rel.release_id) // D3.9 R-53: before any admission or dispatch, every listed member must be its own task's linked receipt
        if (!m.ok) return L.tx(() => { this.setState(rel, 'refused', { code: m.code, task_id: m.task_id }); return this.ownerBlock(this.tasksOf(rel).length ? this.tasksOf(rel) : [id], `RELEASE_MEMBER_RECEIPT_MISMATCH:${m.code}`) }) }
      if (!this.admission(rel.release_id)) {
        const a = await this.acceptKept('release_admission', 'issue_release_admission', { task_id: id, release_id: rel.release_id }, `${rel.release_id}:${this.requestOf(rel)}`)
        if (!a.ok) { if (/RELEASE_TASKS_INCOMPLETE/.test(a.code)) await this.refreshMergeOrder(id); return this.admissionRefused(rel, a.code) }
        const v = verifyDocument(this.policy, 'release_admission', a.issued, L.db.prepare('SELECT * FROM evidence WHERE evidence_id=?').get(a.evidence_id))
        if (!v.ok || v.document.target_sha !== rel.target_sha || v.document.release_id !== rel.release_id || v.document.request_id !== this.requestOf(rel) || v.document.task_id !== id) return this.wait(id, sub, v.code ?? 'RELEASE.ADMISSION_NOT_THIS_RELEASE')
        L.tx(() => { L.setMeta(`release_admission:${rel.release_id}`, JSON.stringify({ document: v.document, digest: v.digest, evidence_id: a.evidence_id, document_signature: a.issued.document_signature })); dropKept(L, 'release_admission', `${rel.release_id}:${this.requestOf(rel)}`) }) // P10 C2: the reader's signature is kept with the admission
      }
      const a = this.admission(rel.release_id).document
      const art = p10Artifact(this.admission(rel.release_id)); if (art === null) { L.db.prepare('DELETE FROM meta WHERE key=?').run(`release_admission:${rel.release_id}`); return this.wait(id, sub, 'RELEASE.ADMISSION_REISSUE_FOR_ARTIFACT') } // a P10 admission kept without its signature is re-admitted, never dispatched
      const params = { repository: L.getTask(id).repository, workflow: WORKFLOWS.release, release_sha: rel.target_sha, version_bump: a.version_bump, request_id: this.requestOf(rel), reentry_source_run_id: a.reentry_source_run_id, admission_digest: this.admission(rel.release_id).digest, ...(a.valid_until !== undefined ? { valid_until: a.valid_until } : {}), ...(art !== undefined ? { admission_artifact: art } : {}) }
      const r = await this.effects.effect(id, 'production_release', `release:${rel.release_id}:${params.request_id}${params.valid_until !== undefined ? `:${params.valid_until}` : ''}`, params) // R-49: a re-admitted (new valid_until) request is a NEW intent, never a reuse of an expired one
      if (['uncertain', 'in_flight', 'succeeded'].includes(r.status)) { L.tx(() => { L.db.prepare('DELETE FROM meta WHERE key=?').run(`release_dispatch_refused_since:${rel.release_id}`); this.setState(rel, 'requested'); this.journal('releases', rel.release_id, 'requested', this.admissionBasis(rel)) }); this.status(id, 'release_requested', { release_id: rel.release_id, target_sha: rel.target_sha, request_id: params.request_id }); return P('release_requested') }
      return this.effectRefused(rel, r)
    }
    if (rel.state === 'requested') {
      const ri = intent('production_release'); if (ri?.status === 'uncertain') return this.wait(id, sub, 'RELEASE_REQUEST_RECONCILING')
      if (ri?.status === 'reconciled_absent') return this.requestProvenAbsent(rel, ri) // D3.9 R-49: only possible through the workflow-enforced expiry fence (P10)
      const o = await this.observeProduction(id, rel.release_id); if (!o.ok) return this.observeFailed(rel, o)
      const run = o.details.release; if (!run) return this.wait(id, sub, 'RELEASE_RUN_NOT_VISIBLE')
      if (rel.run_id !== run.run_id) L.db.prepare('UPDATE releases SET run_id=? WHERE release_id=?').run(run.run_id, rel.release_id)
      this.moveTasks(rel, 'production_release')
      if (run.status !== 'completed') return L.now() - rel.updated_at > this.cfg.releaseRunMaxMs ? this.toRecovery(rel, 'RELEASE_RUN_TOO_LONG', o.details) : this.wait(id, sub, `RELEASE_RUN_${String(run.status).toUpperCase()}`)
      if (run.disposition == null && run.conclusion === 'success') return this.evidencePending(rel)
      L.db.prepare("DELETE FROM meta WHERE key IN (?,?)").run(`release_evidence_pending:${rel.release_id}`, `release_evidence_escalated:${rel.release_id}`)
      if (run.disposition !== 'released') return this.toRecovery(rel, `RELEASE_${String(run.disposition).toUpperCase()}`, o.details)
      const a = await this.acceptKept('release_receipt', 'issue_release_receipt', { task_id: id, release_id: rel.release_id }, `${rel.release_id}:${run.run_id}`)
      if (!a.ok) return /RUNTIME_NOT_THE_RELEASE|RELEASE_NOT_RELEASED|RECORD_MISSING/.test(a.code) ? this.toRecovery(rel, a.code, o.details) : this.wait(id, sub, a.code)
      const v = verifyDocument(this.policy, 'release_receipt', a.issued, L.db.prepare('SELECT * FROM evidence WHERE evidence_id=?').get(a.evidence_id)); if (!v.ok || v.document.target_sha !== rel.target_sha || v.document.release_id !== rel.release_id || v.document.task_id !== id) return this.wait(id, sub, v.code ?? 'RELEASE.RECEIPT_NOT_THIS_RELEASE')
      L.tx(() => { L.db.prepare("UPDATE releases SET state='released', version=?, run_id=?, updated_at=? WHERE release_id=?").run(v.document.version, v.document.run_id, L.now(), rel.release_id); this.moveTasks(rel, 'production_verification'); dropKept(L, 'release_receipt', `${rel.release_id}:${run.run_id}`)
        this.journal('releases', rel.release_id, 'released', { kind: 'document', doc_kind: 'release_receipt', document: v.document, evidence_id: a.evidence_id }) })
      this.status(id, 'released', { release_id: rel.release_id, version: v.document.version, target_sha: rel.target_sha, receipt_digest: v.digest })
      return P('released')
    }
    if (['released', 'stabilizing'].includes(rel.state)) {
      const a = await this.acceptKept('production_verification', 'issue_production_verification', { task_id: id, release_id: rel.release_id }, rel.release_id)
      if (!a.ok) {
        if (/STABILIZATION_PENDING|STABILIZATION_WINDOW_OPEN/.test(a.code)) { if (rel.state !== 'stabilizing') this.setState(rel, 'stabilizing'); return L.now() - rel.updated_at > this.cfg.releaseRunMaxMs ? this.toRecovery(rel, 'STABILIZATION_NEVER_CONCLUDED', null) : this.wait(id, sub, a.code) }
        if (/UNREACHABLE|RATE_LIMITED|UNAVAILABLE/.test(a.code)) return this.observeFailed(rel, a)
        const o = await this.observeProduction(id, rel.release_id); return this.toRecovery(rel, a.code, o.ok ? o.details : null)
      }
      const v = verifyDocument(this.policy, 'production_verification', a.issued, L.db.prepare('SELECT * FROM evidence WHERE evidence_id=?').get(a.evidence_id)); if (!v.ok || v.document.target_sha !== rel.target_sha || v.document.release_id !== rel.release_id || v.document.task_id !== id) return this.wait(id, sub, v.code ?? 'RELEASE.VERIFICATION_NOT_THIS_RELEASE')
      return this.verifiedHealthy(rel, v, a.evidence_id)
    }
    if (['unhealthy', 'recovery_required', 'recovering'].includes(rel.state)) return this.recover(rel)
    return NONE
  }
  /**
   * D3.9 R-49 — the reader PROVED the production dispatch never ran (workflow request-expiry fence, observation.mjs). The release is re-planned under a NEW REQUEST ID (the same `retry_release` reservation
   * the R-45 path uses, one transaction): the fenced request id can only ever produce a run the workflow refuses as expired, so it can never be mistaken for the live run. Bounded by `maxAbsentRetries`
   * (counted in the durable recovery rows): a dispatch that keeps getting lost is an owner question, not a loop. Production stays OWNED throughout.
   */
  requestProvenAbsent(rel, ri) {
    const L = this.L; const done = this.recoveries(rel).filter((r) => r.strategy === 'retry_release').length
    if (done >= (this.cfg.maxAbsentRetries ?? 2)) return L.tx(() => { this.setState(rel, 'suspended', { code: 'DISPATCH_REPEATEDLY_ABSENT' }); L.recordRecovery(rel.anchor_task_id, 'release_dispatch_repeatedly_absent', { release_id: rel.release_id, attempts: done })
      this.status(rel.anchor_task_id, 'release_dispatch_repeatedly_absent', { release_id: rel.release_id, code: 'DISPATCH_REPEATEDLY_ABSENT' }); return this.ownerBlock(this.tasksOf(rel), 'PRODUCTION_DISPATCH_REPEATEDLY_ABSENT') })
    const req = `v3-rel-${hex(`${rel.release_id}:${done + 2}`).slice(0, 24)}`
    L.tx(() => { const rec = this.addRecovery(rel, 'retry_release', 'dispatch_proven_absent', { request_id: req, previous_request_id: this.requestOf(rel), proven_by: 'workflow_request_expiry_fence', intent_id: ri.intent_id })
      L.db.prepare('DELETE FROM meta WHERE key=?').run(`release_admission:${rel.release_id}`); L.db.prepare("UPDATE releases SET state='planned', run_id=NULL, updated_at=? WHERE release_id=?").run(L.now(), rel.release_id)
      this.journal('releases', rel.release_id, 'planned', { kind: 'intent', intent_id: ri.intent_id }) // the fence-proven absence of the earlier dispatch (its reads are re-judged by the seal)
      this.endRecovery(rec, 'succeeded', { note: 'a NEW request id after the reader proved the earlier dispatch never ran (workflow-enforced expiry)' })
      this.status(rel.anchor_task_id, 'release_request_proven_absent', { release_id: rel.release_id, code: `attempt${done + 1}` }) })
    return P('release_request_reissued')
  }
  /** Every task of the release reaches `completed` in ONE transaction with the verified-healthy release (the DB trigger refuses any completion without it). */
  verifiedHealthy(rel, v, evidenceId = null) {
    const L = this.L; const ids = this.tasksOf(rel)
    L.tx(() => {
      this.setState(rel, 'verified_healthy', { verification_digest: v.digest, verified_at: L.now() }); dropKept(L, 'production_verification', rel.release_id)
      this.journal('releases', rel.release_id, 'verified_healthy', evidenceId ? { kind: 'document', doc_kind: 'production_verification', document: v.document, evidence_id: evidenceId } : null)
      for (const tid of ids) this.completeTask({ ...rel, version: rel.version ?? v.document.version }, tid, v.digest)
    })
    this.status(rel.anchor_task_id, 'production_verified_healthy', { release_id: rel.release_id, target_sha: rel.target_sha, tasks: ids })
    return P('verified_healthy')
  }
  /** One task of a verified-healthy release -> completed (resuming from an incident wait). Skipped while an owner hold or a suspension stands; the tick sweep retries. @returns {boolean} */
  completeTask(rel, tid, digest) {
    const L = this.L; const t = L.getTask(tid); if (t.state === 'completed' || t.cancelled === 1 || t.lifecycle.owner_hold || t.state === 'blocked' || L.getSuspension(tid)) return false
    // D3.9 R-53: a task completes through a release only when the release names ITS OWN merge commit and its receipt row links to the reader-signed evidence (never from a row alone)
    const rt = L.db.prepare('SELECT merge_commit_sha FROM release_tasks WHERE release_id=? AND task_id=?').get(rel.release_id, tid); const rc = L.db.prepare('SELECT * FROM merge_receipts WHERE task_id=? AND candidate_sha=?').get(tid, t.head_sha)
    const link = rt && rc && rt.merge_commit_sha === rc.merge_commit_sha ? this.linkage(rc, { currentHead: t.head_sha }) : { ok: false, code: 'RECEIPT.MEMBER_COMMIT_NOT_THIS_TASKS' }
    if (!link.ok) { if (!L.meta(`release_member_unverified:${rel.release_id}:${tid}`)) { L.setMeta(`release_member_unverified:${rel.release_id}:${tid}`, L.now()); L.recordRecovery(tid, 'release_member_unverified', { release_id: rel.release_id, code: link.code }); this.ownerBlock([tid], `RELEASE_MEMBER_RECEIPT_MISMATCH:${link.code}`) } return false }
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
    for (const tid of this.tasksOf(rel)) { const t = L.getTask(tid); if (t.state === to || t.cancelled === 1 || L.getSuspension(tid) || t.lifecycle.owner_hold) continue
      if (to === 'production_release' && t.state === 'merged') L.transition(tid, 'production_release')
      if (to === 'production_verification') { if (L.getTask(tid).state === 'merged') L.transition(tid, 'production_release'); if (L.getTask(tid).state === 'production_release') L.transition(tid, 'production_verification') }
      if (to === 'production_incident' && ['merged', 'production_release', 'production_verification'].includes(t.state)) L.transition(tid, 'production_incident', { reason_code: 'PRODUCTION_HEALTH_FAILED' }) }
  }
  /**
   * D3.9 R-47 — a SUCCESSFUL release run whose evidence artifact is missing. Production may have changed, so the release stays `requested` (non-terminal: production stays OWNED; ownership is released only for a
   * terminal release on an observed idle production) and keeps polling for the artifact. After `releaseEvidenceMaxMs` the wait is escalated ONCE, atomically: recorded, announced, and the live tasks owner-blocked
   * RELEASE_EVIDENCE_MISSING. If the artifact appears later the release proceeds normally (a blocked task completes through the M4 sweep once the owner releases it). Never a timeout-based conclusion.
   */
  evidencePending(rel) {
    const L = this.L; const key = `release_evidence_pending:${rel.release_id}`; let since = Number(L.meta(key) ?? 0); if (!since) { since = L.now(); L.setMeta(key, since) }
    if (L.now() - since >= this.cfg.releaseEvidenceMaxMs && !L.meta(`release_evidence_escalated:${rel.release_id}`)) {
      L.tx(() => { L.setMeta(`release_evidence_escalated:${rel.release_id}`, L.now()); L.recordRecovery(rel.anchor_task_id, 'release_evidence_missing', { release_id: rel.release_id, run_id: rel.run_id ?? null, since, production_owned: true })
        this.status(rel.anchor_task_id, 'release_evidence_missing', { release_id: rel.release_id, code: 'RELEASE_EVIDENCE_MISSING' }); this.ownerBlock(this.tasksOf(rel), 'RELEASE_EVIDENCE_MISSING') })
    }
    return this.wait(rel.anchor_task_id, `release:${rel.release_id}`, 'RELEASE_EVIDENCE_PENDING')
  }
  admissionRefused(rel, code) {
    const id = rel.anchor_task_id; const sub = `release:${rel.release_id}`
    if (/NOT_AN_ISSUER_OF_TYPE|EVIDENCE_TYPE_NOT_IN_POLICY/.test(code)) return this.L.tx(() => { this.setState(rel, 'refused', { code }); return this.suspend(this.tasksOf(rel), 'RELEASE_ADMISSION_AUTHORITY_MISSING', [code], true, 'The active policy has no reader-issued release_admission (proposal P8): no production release can be admitted.') })
    // D3.9 R-58: the reader's own range authentication failing (RANGE_RECEIPT_NOT_ISSUED_BY_READER, RANGE_MERGE_NOT_REDERIVABLE, RANGE_MERGE_LINEAGE_REFUSED, RANGE_MERGE_NOT_ON_MAIN, RANGE_DECISION_ROW_MISMATCH)
    // is an integrity question for the owner, exactly like an unverified included change; RANGE_CANDIDATE_FACTS_UNAVAILABLE is transient and stays a bounded wait below.
    if (/UNVERIFIED_INCLUDED_CHANGE|EXTERNAL_CHANGE_NOT_AUTHORIZED|RELEASE_TASK_NOT_IN_RANGE|RUNTIME_NOT_THE_MANAGED_RELEASE|TARGET_NOT_FORWARD_OF_PRODUCTION|RANGE_(RECEIPT_NOT_ISSUED_BY_READER|MERGE_NOT_REDERIVABLE|MERGE_LINEAGE_REFUSED|MERGE_NOT_ON_MAIN|DECISION_ROW_MISMATCH)/.test(code)) return this.L.tx(() => { this.setState(rel, 'refused', { code }); return this.ownerBlock(this.tasksOf(rel), `RELEASE_RANGE_NOT_VERIFIABLE:${code}`) })
    if (/RELEASE_TASKS_INCOMPLETE/.test(code)) return this.amendPlan(rel, code) // F-2: the listing is stale -> amended from current ledger facts within a durable budget, else an OBSERVABLE owner block
    if (/NOT_PLANNED/.test(code)) return this.planUnresolvable(rel, code)
    const since = rel.created_at; if (this.L.now() - since > this.cfg.providerWaitMaxMs) return this.L.tx(() => { this.setState(rel, 'suspended', { code }); return this.suspend(this.tasksOf(rel), 'RELEASE_ADMISSION_NOT_RECOVERED', [code]) })
    return this.wait(id, sub, code)
  }
  /** F-2 bounded replanning. The reader's completeness rule is untouched: this only re-lists, from the ledger's OWN current facts, the release_required merges up to the SAME target that the plan
   *  missed (append-only insert; no effect has happened, no identity is re-used), at most `maxPlanAmendments` times per release. Nothing missing, or the budget spent: the release is refused and the
   *  owner sees a precise block — the planner never re-uses a target, so a silent re-plan would be a permanent stall. */
  amendPlan(rel, code) {
    const L = this.L; const key = `release_amend:${rel.release_id}`; const n = Number(L.meta(key) ?? 0)
    if (!this.mergeOrder?.ok) return this.wait(rel.anchor_task_id, `release:${rel.release_id}`, this.mergeOrder?.code ?? 'RELEASE.MERGE_ORDER_UNAVAILABLE') // R-54: members are listed by the reader's order only
    const listed = new Set(L.db.prepare('SELECT task_id FROM release_tasks WHERE release_id=?').all(rel.release_id).map((r) => r.task_id))
    const missing = releaseMembers(this.planInputs(), rel.target_sha).include.filter((x) => !listed.has(x.task_id))
    if (!missing.length || n >= this.cfg.maxPlanAmendments) return this.planUnresolvable(rel, code, { amendments: n, missing: missing.map((x) => x.task_id) })
    L.tx(() => { for (const x of missing) L.db.prepare('INSERT INTO release_tasks(release_id,task_id,merge_commit_sha) VALUES (?,?,?)').run(rel.release_id, x.task_id, x.merge_commit_sha); L.setMeta(key, n + 1); L.db.prepare('DELETE FROM meta WHERE key=?').run(`release_admission:${rel.release_id}`) })
    L.recordRecovery(rel.anchor_task_id, 'release_plan_amended', { release_id: rel.release_id, added: missing.map((x) => x.task_id), attempt: n + 1 })
    this.status(rel.anchor_task_id, 'release_plan_amended', { release_id: rel.release_id, code: `attempt${n + 1}` })
    return P('release_plan_amended')
  }
  planUnresolvable(rel, code, detail = {}) {
    return this.L.tx(() => { // D3.9 R-46: state, record, announcement and owner block commit together
      this.setState(rel, 'refused', { code, ...detail })
      this.L.recordRecovery(rel.anchor_task_id, 'release_plan_unresolvable', { release_id: rel.release_id, code, ...detail })
      this.status(rel.anchor_task_id, 'release_plan_unresolvable', { release_id: rel.release_id, code })
      return this.ownerBlock(this.tasksOf(rel).length ? this.tasksOf(rel) : [rel.anchor_task_id], `RELEASE_PLAN_INCOMPLETE_UNRESOLVABLE:${code}`)
    })
  }
  effectRefused(rel, r) {
    const codes = r.decision?.reason_codes ?? []; const T = (fn) => this.L.tx(fn) // D3.9 R-46: a terminal release state and its owner block / suspension are ONE transaction
    if (r.status === 'conflict') return T(() => { this.setState(rel, 'suspended', { code: 'PRODUCTION_REMOTE_CONFLICT' }); return this.ownerBlock(this.tasksOf(rel), 'PRODUCTION_REMOTE_CONFLICT') }) // review M3
    if (r.status === 'exhausted') return T(() => { this.setState(rel, 'suspended', { code: r.code }); return this.suspend(this.tasksOf(rel), 'RELEASE_EFFECT_ATTEMPTS_EXHAUSTED', [r.code ?? 'unknown']) })
    if (codes.some((c) => /^ACTIVATION\.NOT_ACTIVE:|^ACTION\.UNKNOWN$/.test(c))) return T(() => { this.setState(rel, 'refused', { code: 'NOT_ACTIVATED', codes }); return this.suspend(this.tasksOf(rel), 'RELEASE_NOT_ACTIVATED', codes.filter((c) => /^ACTIVATION|^ACTION/.test(c)), true, 'production_release is INACTIVE by policy. The change is merged and verified; release it through the existing owner-controlled Production Release workflow, or complete P8/P10 and the activation ceremony (D3.9).') })
    if (r.decision) return T(() => { this.setState(rel, 'refused', { codes }); return this.suspend(this.tasksOf(rel), 'RELEASE_AUTHORITY_DENIED', codes.slice(0, 6), true) })
    { // D3.9-R A9 (REL-1): a dispatch that keeps being refused BEFORE the transport (containment, gate, busy / changed production, expired admission) is never an indefinite silent hold of production ownership:
      // after `dispatchRefusedMaxMs` the release is suspended (terminal) with an observable task suspension; its intent was never sent, so ownership then frees on an OBSERVED idle production (maybeReleaseOwnership)
      // D3.9-R2: CONSECUTIVE refusals — a streak {since, last, count}; a gap longer than dispatchRefusedGapMs between two refused attempts (the release was not trying to dispatch) starts a new streak, and a single
      // refusal never escalates (count >= dispatchRefusedMinCount). Before: the first refusal ever was the start and only a success reset it (a later lone refusal escalated at once).
      const L = this.L; const key = `release_dispatch_refused_since:${rel.release_id}`; const now = L.now(); const st = refusalStreak(L.meta(key), now, this.cfg.dispatchRefusedGapMs ?? DISPATCH_REFUSED_GAP_MS); L.setMeta(key, JSON.stringify(st)); const since = st.since
      if (st.count >= (this.cfg.dispatchRefusedMinCount ?? 3) && now - since > (this.cfg.dispatchRefusedMaxMs ?? this.cfg.providerWaitMaxMs)) return T(() => { L.db.prepare('DELETE FROM meta WHERE key=?').run(key); this.setState(rel, 'suspended', { code: 'DISPATCH_NOT_ADMITTED', last: r.code ?? null }); L.recordRecovery(rel.anchor_task_id, 'release_dispatch_not_admitted', { release_id: rel.release_id, code: r.code ?? null, since })
        return this.suspend(this.tasksOf(rel).length ? this.tasksOf(rel) : [rel.anchor_task_id], 'RELEASE_DISPATCH_NOT_ADMITTED', [r.code ?? 'RELEASE_REFUSED']) })
    }
    if (/PRODUCTION_BUSY|PRODUCTION_CHANGED|ADMISSION_EXPIRED/.test(r.code ?? '')) { this.L.db.prepare('DELETE FROM meta WHERE key=?').run(`release_admission:${rel.release_id}`); return this.wait(rel.anchor_task_id, `release:${rel.release_id}`, r.code) } // re-admitted from fresh facts
    return this.wait(rel.anchor_task_id, `release:${rel.release_id}`, r.code ?? 'RELEASE_REFUSED')
  }
  observeFailed(rel, o) {
    const n = Number(this.L.meta(`release_unobservable:${rel.release_id}`) ?? 0) + 1; this.L.setMeta(`release_unobservable:${rel.release_id}`, n)
    if (n > 8) return this.toRecovery(rel, o.code, null)
    return this.wait(rel.anchor_task_id, `release:${rel.release_id}`, o.code, { at: o.reset_at })
  }
  toRecovery(rel, code, details) {
    this.L.tx(() => { this.setState(rel, 'recovery_required', { code, at: this.L.now() }); this.moveTasks(rel, 'production_incident') // D3.9 R-46: the incident notice commits with the state change
      enqueueOutbox(this.L, { taskId: rel.anchor_task_id, kind: 'production_incident', dedupeKey: `production_incident:${rel.release_id}`, payload: { release_id: rel.release_id, target_sha: rel.target_sha, code, tasks: this.tasksOf(rel), simulated: true, automatic_recovery: 'deterministic classification first; existing rollback automation preferred' } }) })
    void details; return P('recovery_required')
  }
}
// D3.7-F recovery lives in release-recovery.mjs (file-size limit): recover(), continueRecovery(), startForwardFix(), suspend(), ownerBlock(), status().
installRecovery(ReleaseController)
