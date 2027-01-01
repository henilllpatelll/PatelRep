// Developer Harness V3 (D3.8) — the shared trusted state projection. ONE implementation consumed by the dashboard AND the Telegram router.
//
// Read-only by construction: it is given a ledger handle (use Ledger.openReadOnly in production, where SQLite itself refuses writes), exposes a FIXED set of typed methods, accepts no SQL, takes
// no model output, calls no adapter and no remote. Each method answers from one consistent snapshot. Results are bounded and paginated.
import { Snapshotter, PAGE, clampLimit } from './core.mjs'
import { taskList, taskDetail, taskSummaryRow, contextOf } from './tasks.mjs'
import { deliveryOf, releasesView, completionOf, transportOf, undeliveredOf, noticesPage } from './delivery.mjs'
import { activationOf, governorsOf, contextSystem, recoverySystem, blockersOf, notificationsView, healthOf } from './system.mjs'
import { safeId } from '../redact.mjs'

const DELIVERY_STATES = ['publishing', 'ci_running', 'staging_verification', 'merge_eligible', 'merged', 'production_release', 'production_verification']

export function createProjection({ ledger, policy = null, clock = Date.now, cfg = {}, sensitivity = 'local' }) {
  if (!ledger?.db) throw new Error('PROJECTION.LEDGER_REQUIRED')
  const S = new Snapshotter(ledger, () => clock())
  const now = () => clock()
  const L = ledger
  // doc 94: EVERY view says what is active, decided for this answer from the viewer's own activation source (cfg.activation)
  const read = (fn) => S.read(() => ({ ...fn(), activation: activationOf(cfg.activation) }))
  return Object.freeze({
    sensitivity,
    overview() {
      return read(() => {
        const n = now(); const by = Object.fromEntries(L.db.prepare('SELECT state, COUNT(*) c FROM tasks GROUP BY state').all().map((x) => [x.state, x.c]))
        const active = L.db.prepare("SELECT task_id, state, priority, risk_class, cancelled, handoff_ready, head_sha, created_at, updated_at, state_revision FROM tasks WHERE state NOT IN ('completed','cancelled') ORDER BY priority, created_at, task_id LIMIT 12").all().map(taskSummaryRow)
        return { view: 'overview', tasks: { total: L.db.prepare('SELECT COUNT(*) c FROM tasks').get().c, by_state: by, active },
          health: healthOf(L, n, cfg), blockers: blockersOf(L, n).summary, recovery: recoverySystem(L, n).summary, governors: (({ subscription, resources }) => ({ subscription: { state: subscription.state, extra_usage: subscription.extra_usage }, resources: { pressure: resources.pressure } }))(governorsOf(L, n, cfg)) }
      })
    },
    tasks(opts = {}) { return read(() => { const r = taskList(L, opts); return r.ok ? { view: 'tasks', ...r } : { view: 'tasks', error: r.code } }) },
    task(taskId) { return read(() => { const r = taskDetail(L, taskId, { policy, now: now(), cfg, sensitivity }); return r.ok ? { view: 'task', ...r } : { view: 'task', error: r.code } }) },
    /** Per-task recorded plan progress SIDE BY SIDE with independently verified completion. */
    progress({ limit = null } = {}) {
      return read(() => {
        const n = clampLimit(limit)
        const rows = L.db.prepare("SELECT task_id FROM tasks WHERE state NOT IN ('cancelled') ORDER BY (state='completed'), updated_at DESC, task_id LIMIT ?").all(n)
        return { view: 'progress', tasks: rows.map((r) => { const t = L.getTask(r.task_id); const plan = L.currentPlan(r.task_id); const done = plan ? plan.steps.filter((s) => s.status === 'done').length : 0
          return { task_id: safeId(t.task_id), state: t.state, plan_progress: plan ? { done, total: plan.steps.length } : null, independently_verified: completionOf(L, t).independently_verified, note: 'plan_progress is recorded, not verified' } }) }
      })
    },
    delivery({ limit = null } = {}) {
      return read(() => {
        const n = clampLimit(limit); const ph = DELIVERY_STATES.map(() => '?').join(',')
        const rows = L.db.prepare(`SELECT task_id FROM tasks WHERE state IN (${ph}) OR task_id IN (SELECT task_id FROM deliveries) ORDER BY updated_at DESC, task_id LIMIT ?`).all(...DELIVERY_STATES, n)
        return { view: 'delivery', tasks: rows.map((r) => { const t = L.getTask(r.task_id); const d = deliveryOf(L, t, { policy, now: now(), cfg })
          return { task_id: safeId(t.task_id), state: t.state, head_sha: t.head_sha, branch: d.branch, pr_number: d.pr_number, milestones: d.milestones.filter((m) => m.status === 'current').map((m) => m.milestone), ci_basis: d.ci_basis, staging_basis: d.staging_basis,
            merge_eligibility: d.merge_eligibility, withdrawal: d.withdrawal, merge_receipt: d.merge_receipt, release: d.release, unresolved_effects: d.unresolved_effects } }),
          // whether the owner was actually TOLD (Telegram) is a separate fact from what is blocked: undelivered / possibly-delivered notices are listed with age, severity and disposition
          notifications: { transport: transportOf(L, now()), undelivered: undeliveredOf(L, now(), { limit: n > 25 ? 25 : n }) } }
      })
    },
    /** CI / staging view: the identities the approvals rest on, the latest remote observation and failure classification for every task in delivery. */
    ci({ limit = null } = {}) {
      return read(() => {
        const n = clampLimit(limit)
        const rows = L.db.prepare("SELECT task_id FROM tasks WHERE state IN ('publishing','ci_running','staging_verification','merge_eligible','remediation') AND cancelled=0 ORDER BY updated_at DESC LIMIT ?").all(n)
        return { view: 'ci', tasks: rows.map((r) => { const t = L.getTask(r.task_id); const d = deliveryOf(L, t, { policy, now: now(), cfg })
          return { task_id: safeId(t.task_id), state: t.state, pr_number: d.pr_number, ci_basis: d.ci_basis, staging_basis: d.staging_basis, last_remote_observation: d.last_remote_observation, diagnostics: d.diagnostics } }),
          staging_owner: (() => { const o = L.db.prepare("SELECT task_id, state, acquired_at FROM staging_reservations WHERE kind='shared_staging' AND state IN ('held','unresolved')").get(); return o ? { task_id: safeId(o.task_id), state: o.state, since: o.acquired_at } : null })() }
      })
    },
    releases({ limit = null } = {}) { return read(() => ({ view: 'releases', releases: releasesView(L, { limit: clampLimit(limit) }),
      production_owner: (() => { const o = L.db.prepare("SELECT release_id, state, acquired_at FROM release_reservations WHERE kind='production' AND state IN ('held','unresolved')").get(); return o ? { release_id: safeId(o.release_id), state: o.state, since: o.acquired_at } : null })() })) },
    governors() { return read(() => ({ view: 'governors', ...governorsOf(L, now(), cfg) })) },
    context() { return read(() => ({ view: 'context', ...contextSystem(L, now(), cfg) })) },
    taskContext(taskId) { return read(() => ({ view: 'task_context', task_id: safeId(taskId), ...contextOf(L, taskId, now(), cfg) })) },
    recovery() { return read(() => ({ view: 'recovery', ...recoverySystem(L, now()) })) },
    blockers() { return read(() => ({ view: 'blockers', ...blockersOf(L, now()) })) },
    /** NF-1: every outstanding (undelivered / possibly delivered) important notice, bounded and paginated; the phone (/notices) and the dashboard show this same list. */
    notices({ cursor = null, limit = null, scope = 'important' } = {}) { return read(() => ({ view: 'notices', transport: transportOf(L, now()), ...noticesPage(L, now(), { cursor, limit: limit ?? 8, scope }) })) },
    notifications(opts = {}) { return read(() => ({ view: 'notifications', ...notificationsView(L, now(), opts) })) },
    health() { return read(() => ({ view: 'health', ...healthOf(L, now(), cfg) })) },
    /** Open challenges and the tasks they are for (the data a signer needs; never the signing material). */
    decisions() { return read(() => ({ view: 'decisions', ...blockersOf(L, now()) })) },
    limits: Object.freeze({ page: PAGE }),
  })
}

