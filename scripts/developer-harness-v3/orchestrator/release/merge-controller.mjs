// Developer Harness V3 (D3.7-A/B/C) — the deterministic MERGE CONTROLLER: merge_eligible -> merged, through the D3.6 effect protocol with the MERGER's own adapter and credential.
// It never merges on a state name, an unexpired package, an older green run, a worker's claim or an owner action id. Before authorizing AND again at the dispatch boundary it asks the
// D3.6 controller for LIVE eligibility (DeliveryController.currentEligibility: re-observes the remote, withdraws anything superseded) and pins the merge to the exact head (`sha=`),
// the expected base (strict up-to-date main) and the merge form the repository contract allows. `merged` is recorded ONLY from the reader's signed merge receipt (lineage, content,
// base, freshness verified on its own read) — the ledger refuses a merged milestone without it. A refused merge never falls back to another publishing path.
import { digestOf } from '../../lib/canonical.mjs'
import { matchesAny } from '../../lib/paths.mjs'
import { consumerOf, enqueueOutbox, getIntent, recordFailure } from '../ledger/intents.mjs'
import { packageOf } from '../delivery/eligibility.mjs'
import { collectApproval } from '../delivery/approval.mjs'
import { suspendTechnically, suspensionAllowsRun } from '../suspension.mjs'
import { advanceBase, ensureDelivery, pollDue, schedulePoll } from '../delivery/state.mjs'
import { verifyDocument } from './documents.mjs'
import { acceptKept, dropKept } from './kept-documents.mjs'
import { ReleaseEffects } from './release-effects.mjs'
import { REPOSITORY_RELEASE_CONTRACT } from './release-contract.mjs'
import { verifyMergeStrategy } from './merge-strategy.mjs'
import { checkExclusion } from '../exclusion/trusted-exclusion.mjs'
import { ensureEffectGate } from '../effects/effect-gate.mjs'

const P = (action) => ({ progressed: true, action })
const NONE = { progressed: false }
export const MERGE_DEFAULTS = Object.freeze({ pollBaseMs: 60_000, pollMaxMs: 15 * 60_000, networkDeadlineMs: 120_000, maxEffectAttempts: 3, unresolvedEffectAfterMs: 6 * 3600_000 })

export class MergeController {
  /** @param {{delivery:import('../delivery/controller.mjs').DeliveryController, merger:{call:Function}, credential:object, cfg?:object, contract?:object}} o  `credential` = the merge-scoped credential (merger only). */
  constructor({ delivery, merger, credential, exclusion = null, cfg = {}, contract = REPOSITORY_RELEASE_CONTRACT, effectGate = null }) {
    this.effectGate = effectGate // D3.9-R A1: MANDATORY (createEffectGate bound to THIS controller's exclusion); absent = the tick is blocked and every dispatch refused
    this.d = delivery; this.cfg = { ...MERGE_DEFAULTS, ...cfg }; this.contract = contract; this.busy = false; this.exclusion = exclusion // D3.9 R-61: the merge path requires the same verified single-controller exclusion
    this.effects = new ReleaseEffects({ L: delivery.L, ctx: () => this.ctx(), observe: (op, p, e) => delivery.observe(op, p, e), adapter: merger, credentials: Object.freeze({ merge_pull_request: credential }),
      api: Object.freeze({ merge_pull_request: Object.freeze({ op: 'merge_pull', args: (p, i) => ({ number: p.pr_number, sha: p.head_sha, merge_method: p.merge_method, approval: collectApproval(delivery.L, 'merge_pull', i.task_id, packageOf(delivery.L, i.task_id, p.head_sha)) }) }) }),
      validator: (a) => this.validator(a), evaluatorParams: (a, p) => this.evaluatorParams(a, p), cfg: this.cfg, generation: () => this.exclusion?.generationToken, guard: () => this.d.sealGate?.guard?.() ?? { ok: true }, gate: () => this.effectGate })
  }
  get L() { return this.d.L }
  get policy() { return this.d.policy }
  get e() { return this.d.e }
  /** The delivery evaluation context; under a contract with the P8 bindings the trusted delivery facts also carry the merge forms THIS repository allows (trusted code, never the requester). */
  ctx() {
    const c = this.d.ctx(); if (this.policy.contract.delivery_bindings !== 2) return c
    const base = c.facts.delivery; const allowed = [...this.contract.allowed_merge_methods]
    return { ...c, facts: { ...c.facts, async delivery(t) { const d = await base(t); return d ? { ...d, allowed_merge_methods: allowed } : d } } }
  }

  /** Exact target checks against the CURRENT trusted facts, at intent creation AND at the dispatch boundary (a merge intent is re-validated against live eligibility right before the call). */
  /** D3.9 R-61 / F-5: no merge work (and no merge dispatch) without a verified, TRUSTED single-controller exclusion (orchestrator/exclusion/trusted-exclusion.mjs); a simulated one only in simulation. */
  requireExclusion() { const x = checkExclusion(this.exclusion, { simulated: this.cfg.simulated === true, prefix: 'MERGE' }); if (!x.ok) throw Object.assign(new Error(x.code), { code: x.code }) }
  validator() {
    return async (p, t) => {
      if (!checkExclusion(this.exclusion, { simulated: this.cfg.simulated === true, prefix: 'MERGE' }).ok) return { ok: false, code: 'MERGE.CONTROLLER_EXCLUSION_LOST' }
      const L = this.L; const d = L.delivery(t.task_id); const c = L.currentCandidate(t.task_id)
      if (t.cancelled) return { ok: false, code: 'TASK.CANCELLED' }
      if (t.state !== 'merge_eligible') return { ok: false, code: `MERGE.STATE_NOT_MERGE_ELIGIBLE:${t.state}` }
      if (!p || p.repository !== t.repository || !d || p.branch !== d.branch || p.pr_number !== d.pr_number || d.pr_number === null) return { ok: false, code: 'MERGE.TARGET_NOT_TASK_OWNED' }
      if (p.head_sha !== t.head_sha || !c || c.candidate_sha !== t.head_sha || p.head_tree !== c.tree_digest) return { ok: false, code: 'MERGE.HEAD_NOT_CANDIDATE' }
      if (p.expected_base_sha !== L.currentBase(t.task_id)) return { ok: false, code: 'MERGE.BASE_NOT_CURRENT' }
      if (!this.contract.allowed_merge_methods.includes(p.merge_method)) return { ok: false, code: 'MERGE.METHOD_NOT_ALLOWED' }
      const ms = await this.mergeStrategy(); if (!ms.ok) return { ok: false, code: ms.code } // G-MERGE-STRATEGY-VERIFIED: at intent creation AND at the dispatch boundary
      const e = await this.liveEligibility(t, p) // LIVE: re-observed now; withdrawn / superseded results make it false although the package signature is unexpired
      if (!e.eligible) return { ok: false, code: `MERGE.NOT_ELIGIBLE:${e.problems[0] ?? 'UNKNOWN'}` }
      if (e.observed?.candidate_sha !== p.head_sha || e.observed?.pr_head_sha !== p.head_sha || e.observed?.main !== p.expected_base_sha) return { ok: false, code: 'MERGE.REMOTE_MOVED' }
      return { ok: true }
    }
  }
  /**
   * G-MERGE-STRATEGY-VERIFIED: a FRESH reader-signed observation of the repository merge settings and the main ruleset, judged against THIS controller's trusted contract (merge-strategy.mjs). Absent or
   * non-compliant facts refuse every merge (`MERGE.STRATEGY_NOT_VERIFIED:<first problem>`); nothing is cached across calls.
   */
  async mergeStrategy() {
    const o = await this.d.observe('observe_merge_strategy', {}, { subject: 'repository:merge_strategy' }); if (!o.ok) return { ok: false, code: `MERGE.STRATEGY_UNOBSERVED:${o.code}` }
    if (o.observation.state !== 'present') return { ok: false, code: 'MERGE.STRATEGY_NOT_VERIFIED:MERGE_STRATEGY.FACTS_MISSING' }
    const v = verifyMergeStrategy(o.observation.details.settings, { contract: this.contract })
    return v.ok ? { ok: true, ruleset_id: v.ruleset_id } : { ok: false, code: `MERGE.STRATEGY_NOT_VERIFIED:${v.problems[0]}` }
  }
  /**
   * currentEligibility(task), with ONE exception: the single-use delivery_verification this very intent consumed (atomically, at creation) is HELD, not missing — accepted only while it is
   * unexpired, not invalidated, bound to the current head and base, and issued for the package the task holds. Any other problem stands.
   */
  async liveEligibility(t, p) {
    const e = await this.d.currentEligibility(t.task_id)
    const i = this.L.db.prepare("SELECT * FROM action_intents WHERE task_id=? AND action='merge_pull_request' AND params_digest=? AND status IN ('intended','failed','reconciled_absent') ORDER BY created_at DESC LIMIT 1").get(t.task_id, digestOf(p))
    const problems = i ? e.problems.filter((x) => !(x === 'EVIDENCE_NOT_CURRENT:delivery_verification' && this.heldVerificationValid(t, i))) : e.problems
    return { ...e, eligible: problems.length === 0, problems }
  }
  heldVerificationValid(t, i) {
    const L = this.L; const pkg = packageOf(L, t.task_id, t.head_sha); if (!pkg?.package_digest) return false
    const r = L.db.prepare("SELECT * FROM evidence WHERE task_id=? AND evidence_type='delivery_verification' AND consumed_by=? AND invalidated_at IS NULL AND expires_at>? AND candidate_sha=?").get(t.task_id, consumerOf(i.idempotency_key), L.now(), t.head_sha)
    if (!r) return false
    try { const p = JSON.parse(r.envelope_json).payload; return p.base_sha === L.currentBase(t.task_id) && p.idempotency_id === `dvp-${String(pkg.package_digest).slice(0, 48)}` && p.fencing_token === t.fencing_token } catch { return false }
  }
  /** P8 adds `delivery_target` (PR, exact head, expected base, merge form) to merge_pull_request; the authoritative evaluator has no such parameter, so nothing is sent to it. */
  evaluatorParams(action, p) {
    if (!this.policy.contract.actions[action]?.checks?.includes('delivery_target')) return undefined
    return { delivery: { repository: p.repository, branch: p.branch, pr_number: p.pr_number, head_sha: p.head_sha, expected_base_sha: p.expected_base_sha, merge_method: p.merge_method } }
  }
  mergeIntents(taskId, statuses) { return this.L.db.prepare(`SELECT * FROM action_intents WHERE task_id=? AND action='merge_pull_request' AND status IN (${statuses.map(() => '?').join(',')}) ORDER BY created_at`).all(taskId, ...statuses) }

  async tick() {
    if (this.busy) return { progressed: false, busy: true }
    this.busy = true
    try { this.requireExclusion(); this.d.start(); const e = await ensureEffectGate(this.effectGate); if (!e.ok) return { progressed: false, steps: [], blocked: e.code }; const g = this.d.sealGate ? await this.d.sealGate.ensure() : { ok: true }; if (!g.ok) return { progressed: false, steps: [], blocked: g.code }; return await this.#tick() } finally { this.busy = false } // D3.9 F-1: the SAME gate as the delivery controller
  }
  async #tick() {
    const L = this.L; const out = []
    for (const i of L.db.prepare("SELECT * FROM action_intents WHERE action='merge_pull_request' AND status='uncertain' ORDER BY created_at").all()) {
      if (!pollDue(L, i.task_id, `reconcile:${i.intent_id}`)) continue
      const r = await this.effects.reconcile(i)
      if (r.status === 'uncertain') { schedulePoll(L, i.task_id, `reconcile:${i.intent_id}`, { baseMs: 30_000, maxMs: 10 * 60_000, code: r.code, at: r.reset_at }); this.d.retainUnresolved(i, r.code) }
      else if (r.status === 'conflict') out.push({ task_id: i.task_id, ...this.ownerBlock(i.task_id, 'MERGE_REMOTE_CONFLICT') }) // merged with a lineage/content V3 did not verify, or the PR moved under us
      out.push({ task_id: i.task_id, action: `merge_reconcile:${r.status}` })
    }
    for (const t of L.db.prepare("SELECT task_id FROM tasks WHERE cancelled=0 AND handoff_ready=1 AND state='merge_eligible' ORDER BY priority, created_at, task_id").all()) {
      if (!pollDue(L, t.task_id, 'merge') || !suspensionAllowsRun(this.e, t.task_id)) continue
      let r; try { r = await this.step(t.task_id) } catch (e) { if (e?.code === 'SIM_CRASH') throw e; r = { progressed: false, error: String(e?.code ?? e?.message).slice(0, 60) }; schedulePoll(L, t.task_id, 'merge', { baseMs: this.cfg.pollBaseMs, maxMs: this.cfg.pollMaxMs, code: r.error }) }
      out.push({ task_id: t.task_id, ...r })
    }
    return { progressed: out.some((x) => x.progressed), steps: out }
  }
  wait(taskId, code, { at = null } = {}) { schedulePoll(this.L, taskId, 'merge', { baseMs: this.cfg.pollBaseMs, maxMs: this.cfg.pollMaxMs, code, at }); return { progressed: false, waiting: code } }

  async step(taskId) {
    const L = this.L; const t = L.getTask(taskId)
    if (this.mergeIntents(taskId, ['dispatched', 'uncertain']).length) return this.wait(taskId, 'MERGE_EFFECT_UNRESOLVED') // never act around an unresolved merge
    if (this.mergeIntents(taskId, ['succeeded', 'reconciled_succeeded']).length) return this.toMerged(taskId)
    const o = await this.d.observeDelivery(taskId); if (!o.ok) return this.wait(taskId, o.code, { at: o.reset_at })
    if (o.observation.details.pr?.merged === true) return this.toMerged(taskId) // merged by an independently authorized actor (or a lost response): verified through the receipt, never merged twice
    const c = L.currentCandidate(taskId); const dl = L.delivery(taskId)
    // R-30: a task with a NEW migration has no migration authorization or tenant-isolation evidence in task authority — fail closed (owner decision), never merge it automatically
    const f = await this.d.facts.candidate(t)
    if (!f?.ok) return this.wait(taskId, f?.code ?? 'FACTS.CANDIDATE_UNAVAILABLE')
    if (f.facts.changes.some((x) => matchesAny([`${this.policy.contract.migrations.directory}/**`], x.path))) return this.suspend(taskId, 'MERGE_MIGRATION_EVIDENCE_UNAVAILABLE', ['R-30'], { terminal: true, howToResume: 'This candidate adds or changes a database migration. V3 has no migration authorization or tenant-isolation evidence in task authority (R-30): merge it through the existing human-reviewed process.' })
    const ms = await this.mergeStrategy(); if (!ms.ok) return this.wait(taskId, ms.code) // G-MERGE-STRATEGY-VERIFIED: no merge intent while the live repository merge form is not the reviewed one
    const params = { repository: t.repository, branch: dl.branch, pr_number: dl.pr_number, head_sha: t.head_sha, head_tree: c.tree_digest, expected_base_sha: L.currentBase(taskId), merge_method: this.contract.allowed_merge_methods[0] }
    // one intent per (head, base, verified package): a fresh package after an expiry is a NEW intent with its own single-use evidence; a stale never-dispatched intent stays inert
    const pkg = packageOf(L, taskId, t.head_sha); if (!pkg?.package_digest) return this.wait(taskId, 'MERGE_PACKAGE_MISSING')
    const r = await this.effects.effect(taskId, 'merge_pull_request', `merge:${taskId}:${t.head_sha}:${params.expected_base_sha}:${String(pkg.package_digest).slice(0, 16)}`, params)
    return this.after(taskId, r)
  }
  async after(taskId, r) {
    if (r.status === 'succeeded') return this.toMerged(taskId)
    if (['uncertain', 'in_flight'].includes(r.status)) { schedulePoll(this.L, taskId, `reconcile:${r.intent_id}`, { baseMs: 30_000, maxMs: 10 * 60_000, code: r.code, reset: true }); return { ...this.wait(taskId, `MERGE_${r.status.toUpperCase()}`), progressed: true, action: `merge:${r.status}` } }
    if (r.status === 'absent') return this.wait(taskId, 'MERGE_PROVEN_ABSENT') // re-authorized on the next step (the protocol retries a PROVEN-absent effect only)
    if (r.status === 'conflict') return this.ownerBlock(taskId, 'MERGE_REMOTE_CONFLICT')
    const codes = r.decision?.reason_codes ?? []
    if (codes.some((c) => /^ACTIVATION\.NOT_ACTIVE:|^ACTION\.UNKNOWN$/.test(c))) return this.suspend(taskId, 'MERGE_NOT_ACTIVATED', codes.filter((c) => /^ACTIVATION|^ACTION/.test(c)), { terminal: true, howToResume: 'merge_pull_request is INACTIVE by policy. The candidate is merge-eligible; merge it through the existing human review, or complete the P8 integration and the activation ceremony (D3.9).' })
    if (r.unbuildable) { // review M-1: the task is eligible but its request cannot be built (oversized, or an envelope of the held package is gone): bounded, never polled forever
      const f = recordFailure(this.L, { taskId, stage: 'merge:request', fingerprint: String(r.code).slice(0, 120), rng: this.e.rng })
      return f.exhausted ? this.suspend(taskId, 'MERGE_REQUEST_UNBUILDABLE', [r.code]) : this.wait(taskId, r.code, { at: f.next_eligible_at })
    }
    if (r.status === 'exhausted') return this.suspend(taskId, 'MERGE_EFFECT_ATTEMPTS_EXHAUSTED', [r.code ?? 'unknown'])
    if (/^MERGE\.(NOT_ELIGIBLE|REMOTE_MOVED|BASE_NOT_CURRENT|HEAD_NOT_CANDIDATE)/.test(r.code ?? '')) return this.wait(taskId, r.code) // the D3.6 controller withdraws / updates the base; we re-check next time
    if (r.decision) return this.suspend(taskId, 'MERGE_AUTHORITY_DENIED', codes.slice(0, 6), { terminal: true, howToResume: 'The authority evaluator refused the merge for this exact candidate. It is never retried around: inspect the reason codes.' })
    return this.wait(taskId, r.code ?? 'MERGE_REFUSED')
  }

  /** The ONLY way to `merged`: the reader's signed receipt for THIS candidate, verified, recorded with the milestone and the transition in ONE transaction. */
  async toMerged(taskId) {
    const L = this.L; const t = L.getTask(taskId)
    if (t.state === 'merged') return NONE
    const a = await acceptKept(this.d, 'merge_receipt', 'issue_merge_receipt', { task_id: taskId }, `${taskId}:${t.head_sha}`) // D3.9 R-50: kept atomically with the evidence acceptance, re-verified on every use
    if (!a.ok) {
      if (['ISSUER.MERGE_LINEAGE_REFUSED', 'ISSUER.MERGED_PR_NOT_THE_CANDIDATE', 'ISSUER.MERGE_COMMIT_NOT_ON_MAIN'].includes(a.code)) return this.ownerBlock(taskId, `MERGE_NOT_VERIFIABLE:${a.code}`) // something merged that V3 cannot prove is its verified candidate
      if (/NOT_AN_ISSUER_OF_TYPE|EVIDENCE_TYPE_NOT_IN_POLICY/.test(a.code)) return this.suspend(taskId, 'MERGE_RECEIPT_AUTHORITY_MISSING', [a.code], { terminal: true, howToResume: 'The active policy has no reader-issued merge_receipt (proposal P8). A merge that happened cannot be recorded as a verified milestone without it.' })
      return this.wait(taskId, a.code)
    }
    const row = L.db.prepare('SELECT * FROM evidence WHERE evidence_id=?').get(a.evidence_id)
    const v = verifyDocument(this.policy, 'merge_receipt', a.issued, row); if (!v.ok) return this.wait(taskId, v.code)
    const doc = v.document; const dl = L.delivery(taskId); const c = L.currentCandidate(taskId)
    if (doc.candidate_sha !== t.head_sha || doc.candidate_tree !== c.tree_digest || doc.base_sha !== L.currentBase(taskId) || doc.pr_number !== dl.pr_number) return this.ownerBlock(taskId, 'MERGE_RECEIPT_NOT_THIS_CANDIDATE')
    const x = L.tx(() => {
      L.db.prepare('INSERT INTO merge_receipts(task_id,pr_number,candidate_sha,candidate_tree,base_sha,merge_commit_sha,method,parents_json,merged_by,independent_actor,evidence_id,receipt_digest,observed_at,recorded_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
        .run(taskId, doc.pr_number, doc.candidate_sha, doc.candidate_tree, doc.base_sha, doc.merge_commit_sha, doc.method, JSON.stringify(doc.parents), doc.merged_by, doc.independent_actor ? 1 : 0, a.evidence_id, v.digest, doc.observed_at, L.now())
      L.db.prepare("INSERT INTO delivery_milestones(task_id,milestone,candidate_sha,tree_digest,base_sha,evidence_ref,reached_at) VALUES (?, 'merged', ?, ?, ?, ?, ?)").run(taskId, doc.candidate_sha, doc.candidate_tree, doc.base_sha, a.evidence_id, L.now())
      const r = L.transition(taskId, 'merged'); if (!r.ok) throw new Error(`MERGE.TRANSITION_REFUSED:${r.problems[0]}`)
      dropKept(L, 'merge_receipt', `${taskId}:${t.head_sha}`)
      // D3.9-R A9 (SEC-14): the reader-SIGNED receipt document stays with the row (same transaction), so every later linkage check binds the row's merge_commit_sha to what the reader signed
      L.setMeta(`merge_receipt_document:${taskId}:${doc.merge_commit_sha}`, JSON.stringify({ document: a.issued.document, document_signature: a.issued.document_signature, document_digest: a.issued.document_digest }))
      L.recordRecovery(taskId, 'merged', { merge_commit: doc.merge_commit_sha, method: doc.method, independent_actor: doc.independent_actor })
      this.alignMergedDependents(taskId, doc)
      return r
    })
    enqueueOutbox(L, { taskId, kind: 'delivery_status', dedupeKey: `delivery:${taskId}:merged:${doc.merge_commit_sha}`, payload: { task_id: taskId, milestone: 'merged', candidate_sha: doc.candidate_sha, merge_commit_sha: doc.merge_commit_sha, method: doc.method, independent_actor: doc.independent_actor, receipt_digest: v.digest, simulated: true } })
    return x.ok ? P('merged') : NONE
  }
  /**
   * D3.7-C dependency completion: a dependent that REQUIRES this merge (a code dependency) and has not been built yet is moved onto a delivery base that CONTAINS the merge commit (the
   * receipt proved the merge is on the observed main), so it is built on the upstream code, never on an unmerged candidate. A dependent already built on an older base is untouched here
   * (the D3.6 base update / dependency rebuild rules handle it). Ordering-only dependencies are unchanged.
   */
  alignMergedDependents(taskId, doc) {
    const L = this.L
    for (const r of L.db.prepare("SELECT d.task_id FROM task_dependencies d JOIN tasks t ON t.task_id=d.task_id WHERE d.depends_on=? AND d.requires='merged' AND t.cancelled=0").all(taskId)) {
      const t = L.getTask(r.task_id); if (!['submitted', 'queued', 'dependency_waiting', 'planning'].includes(t.state) || L.currentCandidate(r.task_id)) continue
      if (L.openDependencies(r.task_id).filter((x) => x !== taskId).length) continue // another upstream is still open: align when the LAST one merges
      ensureDelivery(L, r.task_id); advanceBase(L, r.task_id, doc.observed_main)
      L.recordRecovery(r.task_id, 'dependency_base_aligned', { upstream: taskId, merge_commit: doc.merge_commit_sha, base: doc.observed_main })
    }
  }
  suspend(taskId, cause, codes = [], extra = {}) { suspendTechnically(this.e, taskId, { cause, stage: this.L.getTask(taskId).state, codes, ...extra }); return P('technically_suspended') }
  ownerBlock(taskId, code) { this.e.applyWait(taskId, { kind: 'blocked', reason: 'OWNER_DECISION_REQUIRED', codes: [`OWNER_DECISION_REQUIRED:${code}`] }); return P('owner_blocked') }
}
export const mergeIntentOf = (L, taskId) => { const r = L.db.prepare("SELECT intent_id FROM action_intents WHERE task_id=? AND action='merge_pull_request' ORDER BY created_at DESC LIMIT 1").get(taskId); return r ? getIntent(L, r.intent_id) : null }
