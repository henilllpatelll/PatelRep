// Developer Harness V3 (D3.7-F) — bounded, durable, independently verified RECOVERY for the release controller (installed on ReleaseController.prototype; split for the file-size rule).
//
// Order of preference (recovery-policy.mjs decides deterministically, before any reasoning): re-observe / wait < retry a release the reader proved never touched production < OBSERVE the
// existing automatic rollback (production-auto-rollback-request.yml already acts) < a V3 rollback through production-rollback.yml, admitted by the reader only when the database was not
// changed, the known-good target is a completed Release on main, no other production run is active and the circuit breaker allows it < a forward fix (a NORMAL corrective task that goes
// through implementation, tests, both reviews, CI, staging, merge and release again — authorized only when derived corrective tasks are enabled; otherwise an owner decision) < suspend.
// Every attempt is a production_recoveries row; every outcome is a reader-signed receipt; nothing here ever repairs migration history, invents a migration or reverses a schema change.
import { createHash } from 'node:crypto'
import { enqueueOutbox } from '../ledger/intents.mjs'
import { suspendTechnically } from '../suspension.mjs'
import { schedulePoll } from '../delivery/state.mjs'
import { verifyDocument } from './documents.mjs'
import { dropKept } from './kept-documents.mjs'
import { WORKFLOWS } from './release-contract.mjs'
import { chooseStrategy, classifyFailure } from './recovery-policy.mjs'
import { encodeAdmissionArtifact } from './admission-artifact.mjs'

/** P10 C2 (same rule as release-controller.mjs): undefined = not P10; null = P10 but no signed admission to send (re-admit). */
const p10Artifact = (kept) => (kept?.document?.valid_until === undefined ? undefined : encodeAdmissionArtifact(kept))

const P = (action) => ({ progressed: true, action })
const hex = (s) => createHash('sha256').update(s).digest('hex')
/** D3.9 R-55: walk `requirements.derived_from` to the ROOT original. depth 0 = an original task. `broken` = a cycle, a missing ancestor or an implausible chain (fail closed: owner decision). */
export function derivationRoot(L, task, max = 16) {
  let t = task; let depth = 0; const seen = new Set([task.task_id])
  while (t?.requirements?.derived_from?.task_id) {
    const up = L.getTask(t.requirements.derived_from.task_id); if (!up || seen.has(up.task_id) || depth >= max) return { task: t, depth: depth + 1, broken: true }
    seen.add(up.task_id); t = up; depth += 1
  }
  return { task: t, depth, broken: false }
}
const fixPath = (p) => (typeof p === 'string' && /\.[a-z0-9]+$/i.test(p) ? p.replace(/(\.[a-z0-9]+)$/i, '.fix$1') : `${p ?? 'apps/api/fix'}.fix`)

export function installRecovery(C) {
  Object.assign(C.prototype, {
    recoveries(rel) { return this.L.db.prepare('SELECT * FROM production_recoveries WHERE release_id=? ORDER BY created_at, attempt').all(rel.release_id) },
    addRecovery(rel, strategy, failureClass, detail = {}, targetSha = null) {
      const L = this.L; const attempt = this.recoveries(rel).filter((r) => r.strategy === strategy).length + 1; const id = `rcv-${hex(`${rel.release_id}:${strategy}:${attempt}`).slice(0, 20)}`
      L.db.prepare("INSERT INTO production_recoveries(recovery_id,release_id,failure_class,strategy,attempt,state,target_sha,detail_json,created_at,updated_at) VALUES (?,?,?,?,?,'started',?,?,?,?)").run(id, rel.release_id, failureClass, strategy, attempt, targetSha, JSON.stringify(detail), L.now(), L.now())
      L.recordRecovery(rel.anchor_task_id, 'production_recovery_started', { release_id: rel.release_id, strategy, failure_class: failureClass, attempt, reasoning_used: false })
      return L.db.prepare('SELECT * FROM production_recoveries WHERE recovery_id=?').get(id)
    },
    endRecovery(rec, state, detail = {}) { this.L.db.prepare('UPDATE production_recoveries SET state=?, detail_json=json_patch(detail_json, ?), updated_at=? WHERE recovery_id=?').run(state, JSON.stringify(detail), this.L.now(), rec.recovery_id) },

    async recover(rel) {
      const L = this.L; const id = rel.anchor_task_id; const sub = `release:${rel.release_id}`
      const ri = L.db.prepare("SELECT status FROM action_intents WHERE task_id=? AND action='production_recovery' ORDER BY created_at DESC LIMIT 1").get(id)
      if (ri?.status === 'uncertain') return this.wait(id, sub, 'RECOVERY_EFFECT_UNRESOLVED') // never decide around an effect that may still land
      const o = await this.observeProduction(id, rel.release_id)
      const open = this.recoveries(rel).find((r) => r.state === 'started'); if (open) return this.continueRecovery(rel, open, o)
      const outcome = JSON.parse(rel.outcome_json ?? '{}'); const failure = o.ok ? classifyFailure({ code: outcome.code, production: o.details }) : classifyFailure({ code: o.code })
      const rows = this.recoveries(rel); const count = (s) => rows.filter((r) => r.strategy === s && r.state !== 'refused').length
      const attempts = { total: rows.length, retry_release: count('retry_release'), dispatch_rollback: rows.filter((r) => r.strategy === 'dispatch_rollback').length, forward_fix: count('forward_fix'), reobserve: Number(L.meta(`recovery_reobserve:${rel.release_id}`) ?? 0) }
      const s = chooseStrategy({ failure, production: o.ok ? o.details : null, attempts, limits: this.cfg, forwardFixAuthorized: this.forwardFix?.derivedTasks === true, mutations: o.ok ? o.details.release?.mutations : null })
      if (rel.state !== 'recovering') this.setState(rel, 'recovering', { ...outcome, failure_class: failure.class, strategy: s.strategy })
      this.status(id, 'recovery_decision', { release_id: rel.release_id, failure_class: failure.class, strategy: s.strategy, code: s.code, reasoning_used: false })
      switch (s.strategy) {
        case 'reobserve': case 'wait_provider': L.setMeta(`recovery_reobserve:${rel.release_id}`, attempts.reobserve + 1); return this.wait(id, sub, s.code)
        case 'retry_release': {
          const req = `v3-rel-${hex(`${rel.release_id}:${attempts.retry_release + 2}`).slice(0, 24)}`
          // D3.9 R-45: the retry RESERVATION (the production_recoveries row that currentRequestId() turns into the new request id) and the release reset commit in ONE transaction. Before, the row was written
          // first: a crash in between left `planned`-less state with a request id that was never dispatched and spent the whole retry budget (maxReleaseRequestsPerTarget = 2 -> one retry).
          L.tx(() => { const rec = this.addRecovery(rel, 'retry_release', failure.class, { request_id: req, previous_request_id: this.requestOf(rel) })
            L.db.prepare('DELETE FROM meta WHERE key=?').run(`release_admission:${rel.release_id}`); L.db.prepare("UPDATE releases SET state='planned', run_id=NULL, updated_at=? WHERE release_id=?").run(L.now(), rel.release_id)
            this.journal('releases', rel.release_id, 'planned', o.ok && o.envelope ? { kind: 'observation', envelope: o.envelope } : null) // D3.9-R2: the reader-signed production observation the retry was decided on
            for (const tid of this.tasksOf(rel)) { const t = L.getTask(tid); if (t.state === 'production_incident' && !t.lifecycle.owner_hold) L.transition(tid, L.resumeTarget(tid)) } this.endRecovery(rec, 'succeeded', { note: 'a NEW request id after the reader proved the earlier run never reached production' }) })
          return P('release_retry_planned')
        }
        case 'observe_existing_rollback': this.addRecovery(rel, 'observe_existing_rollback', failure.class, { by: 'existing_automation', rollback_run_id: o.details.incident.rollback_run_id }); return P('observing_existing_rollback')
        case 'dispatch_rollback': this.addRecovery(rel, 'dispatch_rollback', failure.class, { request_id: `v3-rec-${hex(`${rel.release_id}:rollback:${attempts.dispatch_rollback + 1}`).slice(0, 24)}` }); return P('rollback_planned')
        case 'forward_fix': return this.startForwardFix(rel, failure, o)
        case 'owner_blocker': return L.tx(() => { this.setState(rel, 'suspended', { ...outcome, failure_class: failure.class, code: s.code }); return this.ownerBlock(this.tasksOf(rel), s.code.replace(/^RECOVERY\./, 'PRODUCTION_')) }) // D3.9 R-46: one transaction
        default: return L.tx(() => { this.setState(rel, 'suspended', { ...outcome, failure_class: failure.class, code: s.code }); return this.suspend(this.tasksOf(rel), s.code, [failure.class], s.terminal === true, 'Automatic production recovery stopped within its budgets. Production state and every attempt are recorded in production_recoveries; inspect them and resume with a fresh budget.') })
      }
    },

    async continueRecovery(rel, rec, o) {
      const L = this.L; const id = rel.anchor_task_id; const sub = `release:${rel.release_id}`; const detail = JSON.parse(rec.detail_json)
      if (rec.strategy === 'forward_fix') {
        const t = L.getTask(detail.corrective_task); if (!t) { this.endRecovery(rec, 'failed', { code: 'CORRECTIVE_TASK_MISSING' }); return P('forward_fix_failed') }
        if (t.state === 'completed') { L.tx(() => { this.endRecovery(rec, 'succeeded'); this.journal('production_recoveries', rec.recovery_id, 'succeeded', o.ok && o.envelope ? { kind: 'observation', envelope: o.envelope } : null) }); return P('forward_fix_completed') }
        if (L.getSuspension(t.task_id)?.disposition === 'terminal' || t.state === 'blocked' || t.cancelled) return L.tx(() => { this.endRecovery(rec, 'failed', { code: 'CORRECTIVE_TASK_STOPPED' }); return this.suspend(this.tasksOf(rel), 'RECOVERY_EXHAUSTED:FORWARD_FIX', [t.state], true) })
        return this.wait(id, sub, 'FORWARD_FIX_IN_PROGRESS')
      }
      if (!['observe_existing_rollback', 'dispatch_rollback'].includes(rec.strategy)) { this.endRecovery(rec, 'failed', { code: 'UNEXPECTED_OPEN_STRATEGY' }); return P('recovery_reset') }
      if (rec.strategy === 'dispatch_rollback') {
        if (!this.recoveryAdmission(rec.recovery_id)) {
          const a = await this.acceptKept('recovery_admission', 'issue_recovery_admission', { task_id: id, release_id: rel.release_id, recovery_id: rec.recovery_id }, rec.recovery_id)
          if (!a.ok) {
            if (/PRODUCTION_BUSY|UNREACHABLE|RATE_LIMITED/.test(a.code)) return this.wait(id, sub, a.code)
            return L.tx(() => { this.endRecovery(rec, 'refused', { code: a.code }) // unsafe (database changed), circuit open, the existing automation already acts, or no authority: the next decision picks the next-safest strategy
              if (/NOT_AN_ISSUER_OF_TYPE|EVIDENCE_TYPE_NOT_IN_POLICY/.test(a.code)) { this.setState(rel, 'suspended', { code: a.code }); return this.suspend(this.tasksOf(rel), 'RECOVERY_ADMISSION_AUTHORITY_MISSING', [a.code], true) }
              return P('rollback_refused') }) // D3.9 R-46: end row + state + suspension are one transaction
          }
          const v = verifyDocument(this.policy, 'recovery_admission', a.issued, L.db.prepare('SELECT * FROM evidence WHERE evidence_id=?').get(a.evidence_id))
          if (!v.ok || v.document.recovery_id !== rec.recovery_id || v.document.request_id !== detail.request_id) return this.wait(id, sub, v.code ?? 'RECOVERY.ADMISSION_NOT_THIS_RECOVERY')
          L.tx(() => { L.setMeta(`recovery_admission:${rec.recovery_id}`, JSON.stringify({ document: v.document, digest: v.digest, evidence_id: a.evidence_id, document_signature: a.issued.document_signature })) // P10 C2: the reader's signature is kept with the admission
            L.db.prepare('UPDATE production_recoveries SET target_sha=? WHERE recovery_id=?').run(v.document.target_sha, rec.recovery_id); dropKept(L, 'recovery_admission', rec.recovery_id)
            this.journal('production_recoveries', rec.recovery_id, 'target', { kind: 'document', doc_kind: 'recovery_admission', document: v.document, evidence_id: a.evidence_id }) })
        }
        const ri = L.db.prepare("SELECT * FROM action_intents WHERE task_id=? AND action='production_recovery' AND (idempotency_key=? OR idempotency_key LIKE ?) ORDER BY created_at DESC, rowid DESC LIMIT 1").get(id, `recovery:${rec.recovery_id}`, `recovery:${rec.recovery_id}:%`)
        // D3.9-R A9 (REL-4, ordinary-code half): the reader PROVED (P10 request-expiry fence) that the rollback request never ran -> the request id is ROTATED (never reused: a late run of the old id is the
        // workflow's refused run and can never be mistaken for this one), re-admitted, bounded by `maxAbsentRetries`. The late-landing refused-run classification itself needs P10's workflow semantics.
        if (ri?.status === 'reconciled_absent' && JSON.parse(ri.params_json ?? '{}').request_id === detail.request_id) {
          const n = Number(detail.absent_rotations ?? 0)
          if (n >= (this.cfg.maxAbsentRetries ?? 2)) return this.failRecovery(rel, rec, 'ROLLBACK_DISPATCH_REPEATEDLY_ABSENT')
          const req = `v3-rec-${hex(`${rel.release_id}:rollback:${rec.attempt}:a${n + 1}`).slice(0, 24)}`
          L.tx(() => { L.db.prepare('UPDATE production_recoveries SET detail_json=json_patch(detail_json, ?), updated_at=? WHERE recovery_id=?').run(JSON.stringify({ request_id: req, previous_request_id: detail.request_id, absent_rotations: n + 1 }), L.now(), rec.recovery_id)
            L.db.prepare('DELETE FROM meta WHERE key=?').run(`recovery_admission:${rec.recovery_id}`); L.recordRecovery(id, 'recovery_request_proven_absent', { recovery_id: rec.recovery_id, intent_id: ri.intent_id, previous_request_id: detail.request_id, request_id: req })
            this.journal('production_recoveries', rec.recovery_id, 'request', { kind: 'intent', intent_id: ri.intent_id }) })
          return P('rollback_request_reissued')
        }
        if (!ri || !['succeeded', 'reconciled_succeeded'].includes(ri.status)) {
          const a = this.recoveryAdmission(rec.recovery_id).document
          const art = p10Artifact(this.recoveryAdmission(rec.recovery_id)); if (art === null) { L.db.prepare('DELETE FROM meta WHERE key=?').run(`recovery_admission:${rec.recovery_id}`); return this.wait(id, sub, 'RECOVERY.ADMISSION_REISSUE_FOR_ARTIFACT') } // a P10 admission kept without its signature is re-admitted, never dispatched
          const r = await this.effects.effect(id, 'production_recovery', `recovery:${rec.recovery_id}${a.valid_until !== undefined ? `:${a.valid_until}` : ''}`, { repository: L.getTask(id).repository, workflow: WORKFLOWS.rollback, target_sha: a.target_sha, target_version: a.target_version, request_id: a.request_id, admission_digest: this.recoveryAdmission(rec.recovery_id).digest, ...(a.valid_until !== undefined ? { valid_until: a.valid_until } : {}), ...(art !== undefined ? { admission_artifact: art } : {}) })
          if (['uncertain', 'in_flight'].includes(r.status)) { this.status(id, 'rollback_requested', { release_id: rel.release_id, recovery_id: rec.recovery_id, target: a.target_version }); return P('rollback_requested') }
          if (r.status === 'refused') {
            const codes = r.decision?.reason_codes ?? []
            if (/ADMISSION_EXPIRED/.test(r.code ?? '')) { L.db.prepare('DELETE FROM meta WHERE key=?').run(`recovery_admission:${rec.recovery_id}`); return this.wait(id, sub, r.code) } // R-49: re-admitted with a fresh validity
            if (/EXISTING_ROLLBACK_PRESENT|PRODUCTION_BUSY/.test(r.code ?? '')) { if (/EXISTING/.test(r.code)) this.endRecovery(rec, 'refused', { code: r.code }); return this.wait(id, sub, r.code) }
            return L.tx(() => { this.endRecovery(rec, 'refused', { code: r.code, codes: codes.slice(0, 5) })
              if (codes.some((c) => /^ACTIVATION\.NOT_ACTIVE:|^ACTION\.UNKNOWN$/.test(c))) { this.setState(rel, 'suspended', { code: 'RECOVERY_NOT_ACTIVATED' }); return this.ownerBlock(this.tasksOf(rel), 'PRODUCTION_RECOVERY_NOT_ACTIVATED') } // production may be degraded and V3 may not act: the owner's existing runbook applies
              return P('rollback_refused') })
          }
          if (r.status === 'conflict') return L.tx(() => { this.endRecovery(rec, 'failed', { code: 'PRODUCTION_REMOTE_CONFLICT' }); this.setState(rel, 'suspended', { code: 'PRODUCTION_REMOTE_CONFLICT' }); return this.ownerBlock(this.tasksOf(rel), 'PRODUCTION_REMOTE_CONFLICT') }) // review M3; D3.9 R-46: one transaction
          if (r.status === 'exhausted') return this.failRecovery(rel, rec, r.code ?? 'RECOVERY_EFFECT_ATTEMPTS_EXHAUSTED')
          if (r.status !== 'succeeded') return this.wait(id, sub, r.code ?? r.status)
        }
      }
      // observe the rollback (ours or the existing automation's) until a reader-signed receipt proves the known-good runtime is back
      const a = await this.acceptKept('recovery_receipt', 'issue_recovery_receipt', { task_id: id, release_id: rel.release_id, recovery_id: rec.recovery_id }, rec.recovery_id)
      if (!a.ok) {
        if (/ROLLBACK_NOT_COMPLETED|UNREACHABLE|RATE_LIMITED/.test(a.code)) return L.now() - rec.created_at > this.cfg.releaseRunMaxMs ? this.failRecovery(rel, rec, a.code) : this.wait(id, sub, a.code)
        return this.failRecovery(rel, rec, a.code)
      }
      const v = verifyDocument(this.policy, 'recovery_receipt', a.issued, L.db.prepare('SELECT * FROM evidence WHERE evidence_id=?').get(a.evidence_id)); if (!v.ok || v.document.recovery_id !== rec.recovery_id) return this.wait(id, sub, v.code ?? 'RECOVERY.RECEIPT_NOT_THIS_RECOVERY')
      if (v.document.release_id !== rel.release_id || v.document.task_id !== id) return this.wait(id, sub, 'RECOVERY.RECEIPT_NOT_THIS_RELEASE')
      // production is SAFE again; the tasks' change is NOT in production — they stay in production_incident (never "completed") until a forward fix release containing them is verified healthy
      const commit = () => { dropKept(L, 'recovery_receipt', rec.recovery_id); this.endRecovery(rec, 'succeeded', { receipt_digest: v.digest, restored_sha: v.document.restored_sha, restored_version: v.document.restored_version, by: v.document.by }); this.setState(rel, 'recovered', { restored_sha: v.document.restored_sha, restored_version: v.document.restored_version, by: v.document.by })
        const basis = { kind: 'document', doc_kind: 'recovery_receipt', document: v.document, evidence_id: a.evidence_id }; this.journal('production_recoveries', rec.recovery_id, 'succeeded', basis); this.journal('releases', rel.release_id, 'recovered', basis) }
      const r = await this.startForwardFix(rel, { class: JSON.parse(rel.outcome_json ?? '{}').failure_class ?? 'post_release_regression' }, o, { afterRollback: true, commit })
      if (this.L.db.prepare('SELECT state FROM releases WHERE release_id=?').get(rel.release_id).state === 'recovered') this.status(id, 'recovered', { release_id: rel.release_id, restored_version: v.document.restored_version, by: v.document.by, receipt_digest: v.digest })
      return r
    },
    failRecovery(rel, rec, code) { return this.L.tx(() => { this.endRecovery(rec, 'failed', { code }); this.setState(rel, 'suspended', { code }); return this.ownerBlock(this.tasksOf(rel), `PRODUCTION_RECOVERY_FAILED:${code}`) }) }, // D3.9 R-46: one transaction

    /** A forward fix is a NEW, fully verified corrective task (same scope and acceptance as the original, never wider), depending on the merged original. Bounded per incident. */
    /** Review M2: `commit` (the recovery receipt's state change, after a rollback) is applied in the SAME transaction as the follow-up, and a final release is never re-stated. */
    async startForwardFix(rel, failure, o, { afterRollback = false, commit = () => {} } = {}) {
      const L = this.L; const orig = L.getTask(rel.anchor_task_id); const ids = this.tasksOf(rel)
      const stop = (code, then) => L.tx(() => { commit(); if (!afterRollback) this.setState(rel, 'suspended', { code }); return then() })
      if (this.forwardFix?.derivedTasks !== true) return stop('FORWARD_FIX_AUTHORITY_REQUIRED', () => this.ownerBlock(ids, 'FORWARD_FIX_AUTHORITY_REQUIRED'))
      if (this.recoveries(rel).filter((r) => r.strategy === 'forward_fix').length >= this.cfg.maxForwardFixesPerIncident) return stop('RECOVERY_EXHAUSTED:FORWARD_FIX', () => this.suspend(ids, 'RECOVERY_EXHAUSTED:FORWARD_FIX', [failure.class], true))
      // D3.9 R-55: the per-incident bound above never limited a CHAIN across releases (a fix of a fix of a fix...). The derivation depth of the task being repaired is bounded too: at `maxDerivedTaskDepth`
      // (default 1: the original's fix may not itself spawn another fix automatically) the next corrective step is an owner decision. Scope / acceptance are always the ROOT original's (never wider).
      const root = derivationRoot(L, orig); if (root.depth >= this.cfg.maxDerivedTaskDepth || root.broken) return stop('FORWARD_FIX_DEPTH_EXCEEDED', () => this.ownerBlock(ids, root.broken ? 'FORWARD_FIX_DERIVATION_UNVERIFIABLE' : 'FORWARD_FIX_DEPTH_EXCEEDED'))
      const tip = await this.d.evalFacts().targetTip(); if (!tip.ok) return this.wait(rel.anchor_task_id, `release:${rel.release_id}`, tip.code) // nothing committed: retried (the rollback row is still `started`)
      let r; try { r = L.tx(() => { commit(); const s = L.submitTask({ repository: orig.repository, base_sha: tip.sha, requirements: { text: `Forward fix for release ${rel.release_id} (${failure.class}) of: ${String(orig.requirements.text ?? '').slice(0, 300)}`, derived_from: { task_id: orig.task_id, release_id: rel.release_id, failure_class: failure.class }, ...(orig.requirements.sim_path ? { sim_path: fixPath(orig.requirements.sim_path) } : {}) },
        scope: root.task.scope, acceptance: root.task.acceptance, risk_class: orig.risk_class, policy_revision: this.policy.revision, environment_id: orig.environment_id ?? undefined, security_review_required: orig.lifecycle.security_review_required, dependencies: [{ task_id: orig.task_id, requires: 'merged' }] })
        if (!s.ok) throw Object.assign(new Error('FORWARD_FIX_SUBMIT_REFUSED'), { problems: s.problems })
        this.addRecovery(rel, 'forward_fix', failure.class, { corrective_task: s.task.task_id, after_rollback: afterRollback, base: tip.sha })
        if (!afterRollback) this.setState(rel, 'failed', { code: 'FORWARD_FIX_STARTED', failure_class: failure.class }) // this release identity is spent; the fix is a NEWER target
        return s }) } catch (e) { if (e?.message !== 'FORWARD_FIX_SUBMIT_REFUSED') throw e; return stop('FORWARD_FIX_SUBMIT_REFUSED', () => this.suspend(ids, 'FORWARD_FIX_SUBMIT_REFUSED', (e.problems ?? []).slice(0, 3), true)) }
      this.status(rel.anchor_task_id, 'forward_fix_created', { release_id: rel.release_id, corrective_task: r.task.task_id, after_rollback: afterRollback })
      return P('forward_fix_created')
    },

    suspend(ids, cause, codes = [], terminal = false, howToResume = null) { for (const tid of ids) if (!this.isSettled(tid) && !this.L.getSuspension(tid)) suspendTechnically(this.e, tid, { cause, stage: this.L.getTask(tid).state, codes, terminal, ...(howToResume ? { howToResume } : {}) }); return P('technically_suspended') },
    ownerBlock(ids, code) { for (const tid of ids) if (!this.isSettled(tid) && this.L.getTask(tid).state !== 'blocked') this.e.applyWait(tid, { kind: 'blocked', reason: 'OWNER_DECISION_REQUIRED', codes: [`OWNER_DECISION_REQUIRED:${code}`] }); return P('owner_blocked') },
    /** A completed or cancelled task is never blocked or suspended (F-2: carried members of a release may be in such states; a block would also be an illegal transition). */
    isSettled(tid) { const t = this.L.getTask(tid); return t.state === 'completed' || t.cancelled === 1 },
    status(taskId, milestone, payload) { enqueueOutbox(this.L, { taskId, kind: 'delivery_status', dedupeKey: `release:${taskId}:${milestone}:${payload.release_id ?? ''}:${payload.recovery_id ?? payload.corrective_task ?? payload.code ?? ''}`, payload: { task_id: taskId, milestone, simulated: true, ...payload } }) },
  })
  return C
}
export const pollRelease = (L, rel, cfg, code) => schedulePoll(L, rel.anchor_task_id, `release:${rel.release_id}`, { baseMs: cfg.pollBaseMs, maxMs: cfg.pollMaxMs, code })
