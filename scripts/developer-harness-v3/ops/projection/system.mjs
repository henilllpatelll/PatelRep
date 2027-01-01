// Developer Harness V3 (D3.8) — system-level projection: activation readiness, controller health, governors, context, recovery, owner blockers, notification delivery.
//
// Governor and heartbeat facts come from the controller's persisted `controller_observations` (written by ops/observer.mjs), never from an adapter call made on behalf of a viewer, so the
// dashboard and Telegram cannot trigger a probe, a session, a billing re-verification or any other effect by looking. Everything carries its own freshness; unknown stays unknown.
import { GATES } from '../../orchestrator/activation-gates.mjs'
import { AWAITING_ACCEPTANCE, START_MILESTONE, activationLabel, gateSatisfiedUnder, milestoneActive, milestoneState, milestoneWords, refusalsOf } from '../../orchestrator/milestone-state.mjs'
import { MILESTONES } from '../../orchestrator/milestones.mjs'
import { SCHEMA_VERSION } from '../../orchestrator/ledger/schema.mjs'
import { GOVERNOR_DEFAULTS } from '../../runtime/subscription-governor.mjs'
import { fact, latestObservation, DEFAULTS, clampLimit } from './core.mjs'
import { contextOf } from './tasks.mjs'
import { safeId, safeText, safeValue } from '../redact.mjs'
import { procedureFor } from '../maintenance-procedures.mjs'
import { transportOf, undeliveredOf } from './delivery.mjs'
import { readInbound } from '../telegram/inbound-health.mjs'
import { DISPOSITION } from '../notify/summary.mjs'
import { trustControlsOf } from './trust.mjs'

const parse = (s, d = null) => { try { return JSON.parse(s) } catch { return d } }
const count = (L, sql, ...a) => L.db.prepare(sql).get(...a).c

/** Doc 94: what is active is DECIDED (milestone-state.mjs), never a fixed text. `source` = the viewer's own activation source (projection cfg `activation`); without one nothing is shown as active. */
export function activationOf(source = null) {
  const milestones = Object.fromEntries(MILESTONES.map((m) => { const s = milestoneState(m, source); return [m, { active: s.active, reasons: refusalsOf(s) }] })); const active = milestones[START_MILESTONE].active
  const by = (s) => GATES.filter((x) => x.status === s).length
  return { mode: active ? 'LIVE' : 'SIMULATED', label: activationLabel(source), v3_active: active, live_execution_allowed: active, milestones, v2_authoritative: true,
    banner: active ? `Developer Harness V3: ${milestoneWords(source)}. Nothing shown here authorizes a merge, release or activation.`
      : 'Developer Harness V3 is SIMULATED and INACTIVE. V2 policy, DH-01 and the existing gates remain authoritative; nothing shown here authorizes a merge, release or activation.',
    gates: { total: GATES.length, open: by('open'), prepared: by('prepared'), closed: by('closed'), risk_accepted: by('risk_accepted'), awaiting_acceptance: by(AWAITING_ACCEPTANCE) }, open_gate_ids: GATES.filter((x) => !gateSatisfiedUnder(x, source)).map((x) => x.id) }
}

/** Track 1: the cancelled-lease owner notice of one lease — QUEUED (the outbox row exists) is not DELIVERED: `owner_notice_delivery` is the telegram delivery state of that row (null: not classified or not sent yet). */
const noticeOf = (L, leaseId) => {
  const r = L.db.prepare("SELECT o.outbox_id, d.state FROM outbox o LEFT JOIN notification_deliveries d ON d.outbox_id=o.outbox_id AND d.transport='telegram' WHERE o.kind='genuine_blocker' AND o.dedupe_key=?").get(`orphan-lease:${leaseId}`)
  return { owner_notice_queued: r !== undefined, owner_notice_delivery: r?.state ?? null }
}
/** Track 1 (liveness): every lease whose session could not be proven ended and that therefore HOLDS a reasoning slot — the task (and whether it was cancelled), the persisted re-probe deadline, whether the owner was told (bounded, never a probe). */
export function heldLeasesOf(L, limit = 10) {
  return L.db.prepare("SELECT l.lease_id, l.task_id, l.issued_at, t.cancelled FROM leases l LEFT JOIN tasks t ON t.task_id=l.task_id WHERE l.state='termination_unverified' ORDER BY l.issued_at LIMIT ?").all(limit).map((l) => {
    const a = L.db.prepare("SELECT attempts, circuit, next_at FROM recovery_attempts WHERE scope=? AND incident='unverified_termination'").get(l.task_id)
    const owner = parse(L.meta(`termination_lease:${l.task_id}`), null)
    return { task_id: safeId(l.task_id), lease_id: safeId(l.lease_id), held_since: l.issued_at, task_cancelled: l.cancelled === 1, reprobe_attempts: a?.attempts ?? 0, circuit: a?.circuit ?? null, next_reprobe_at: a?.next_at ?? null,
      owner_decision_required: owner?.lease_id === l.lease_id && owner?.owner === true && l.cancelled !== 1, ...noticeOf(L, l.lease_id) }
  })
}

export function governorsOf(L, now, cfg = {}) {
  const fresh = cfg.governorFreshMs ?? DEFAULTS.governorFreshMs
  const sub = latestObservation(L, 'subscription_governor'); const res = latestObservation(L, 'resource_governor')
  const sp = sub?.payload ?? null; const rp = res?.payload ?? null
  const subAsOf = Number.isFinite(sp?.updated_at) ? sp.updated_at : sub?.observed_at ?? null
  const extra = sp?.extra_usage ?? null
  return {
    subscription: sub ? {
      state: fact(sp.state ?? null, { asOf: subAsOf, freshUntil: Number.isFinite(sub.fresh_until) ? sub.fresh_until : subAsOf + fresh, now, basis: 'subscription governor record read by the controller observer' }),
      next_eligible_at: sp.next_eligible_at ?? null, owner_attention: sp.owner_attention === true, reason_codes: (sp.reason_codes ?? []).slice(0, 8).map((c) => safeText(c, 80)), utilization: safeValue(sp.utilization), windows: safeValue(sp.windows, { depth: 3 }),
      // extra usage (billing safety) is its OWN fact with its OWN lifetime: stale-but-off is a re-verification wait, never "OFF"
      extra_usage: extra && Number.isFinite(extra.verified_at) ? fact({ enabled: extra.enabled, basis: safeText(extra.basis, 80) }, { asOf: extra.verified_at, freshUntil: extra.verified_at + GOVERNOR_DEFAULTS.extra_usage_fact_ttl_ms, now, basis: 'verified provider signal; lifetime 6 h' }) : fact(null, { now, basis: 'extra usage has never been positively verified' }),
      observed_at: sub.observed_at } : { state: fact(null, { now }), extra_usage: fact(null, { now }), note: 'the controller has recorded no subscription observation' },
    resources: res ? { pressure: fact(rp.pressure ?? null, { asOf: res.observed_at, freshUntil: Number.isFinite(res.fresh_until) ? res.fresh_until : res.observed_at + fresh, now, basis: 'host sampler + governor pressure state' }),
      host: safeValue(rp.host), guest: safeValue(rp.guest), active: safeValue(rp.active), reservations_mb: rp.reservations_mb ?? null, calibrated: rp.calibrated === true, observed_at: res.observed_at } : { pressure: fact(null, { now }), note: 'the controller has recorded no resource observation' },
    slots: { reasoning: { capacity: L.slotCapacity('reasoning'), live: L.liveLeases().length, termination_unverified: count(L, "SELECT COUNT(*) c FROM leases WHERE state='termination_unverified'"), held: heldLeasesOf(L) },
      heavy_test: { capacity: L.slotCapacity('heavy_test'), live: count(L, "SELECT COUNT(*) c FROM work_leases WHERE kind='heavy_test' AND state IN ('active','termination_unverified')") } },
    waiting: { resources: count(L, "SELECT COUNT(*) c FROM tasks WHERE state='waiting_resources'"), subscription: count(L, "SELECT COUNT(*) c FROM tasks WHERE state='waiting_subscription'"), external: count(L, "SELECT COUNT(*) c FROM tasks WHERE state='waiting_external'") },
  }
}

export function contextSystem(L, now, cfg = {}) {
  const rows = L.db.prepare("SELECT task_id FROM tasks WHERE state IN ('planning','implementing','testing','independent_review','security_review','context_recovery') AND cancelled=0 ORDER BY updated_at DESC LIMIT 20").all()
  const per = rows.map((r) => ({ task_id: safeId(r.task_id), ...contextOf(L, r.task_id, now, cfg) }))
  const since = now - 24 * 3600_000
  const checks = L.db.prepare("SELECT detail_json FROM recovery_history WHERE kind='renewal_check' AND at>=?").all(since).map((r) => parse(r.detail_json, {}))
  return { active_tasks: per, last_24h: { checks: checks.length, measured: checks.filter((c) => c.measured === true).length, fallback: checks.filter((c) => c.measured !== true).length, renewals: count(L, "SELECT COUNT(*) c FROM recovery_history WHERE kind='context_renewed' AND at>=?", since) },
    note: 'A fallback renewal is a bounded work unit (turns / minutes). It is never reported as a measured percentage.' }
}

export function recoverySystem(L, now) {
  const incidents = L.db.prepare("SELECT key, value FROM meta WHERE key LIKE 'incident:%' ORDER BY key LIMIT 30").all().map((m) => { const d = parse(m.value, {}); return { task_id: safeId(m.key.slice(9)), kind: safeText(d.kind, 60), code: safeText(d.code, 80), stage: safeText(d.stage, 40) } })
  const circuits = L.db.prepare("SELECT scope, incident, attempts, circuit, next_at, last_code FROM recovery_attempts WHERE circuit='open' OR attempts>0 ORDER BY last_at DESC LIMIT 30").all().map((a) => ({ scope: safeId(a.scope), incident: a.incident, attempts: a.attempts, circuit: a.circuit, next_at: a.next_at, last_code: safeText(a.last_code, 80) }))
  const suspensions = L.db.prepare('SELECT s.task_id, s.disposition, s.cause, s.epoch, s.since, s.retry_at FROM suspensions s ORDER BY s.since DESC LIMIT 30').all().map((s) => ({ task_id: safeId(s.task_id), disposition: s.disposition, cause: safeText(s.cause, 80), epoch: s.epoch, since: s.since, retry_at: s.retry_at, exhausted: s.disposition === 'terminal' }))
  const unresolved = L.db.prepare("SELECT intent_id, task_id, action, status, updated_at FROM action_intents WHERE status IN ('uncertain','dispatched') ORDER BY updated_at LIMIT 30").all().map((i) => ({ intent_id: safeId(i.intent_id), task_id: safeId(i.task_id), action: i.action, status: i.status, since: i.updated_at, retained: !!L.meta(`unresolved_effect:${i.intent_id}`), retry: 'NEVER until trusted reconciliation' }))
  const quarantine = L.db.prepare('SELECT quarantine_id, task_id, kind, reason, at FROM quarantine ORDER BY at DESC LIMIT 15').all().map((q) => ({ quarantine_id: safeId(q.quarantine_id), task_id: safeId(q.task_id), kind: q.kind, reason: safeText(q.reason, 120), at: q.at }))
  const production = L.db.prepare('SELECT recovery_id, release_id, strategy, attempt, state, failure_class, updated_at FROM production_recoveries ORDER BY updated_at DESC LIMIT 15').all().map((p) => ({ recovery_id: safeId(p.recovery_id), release_id: safeId(p.release_id), strategy: p.strategy, attempt: p.attempt, state: p.state, failure_class: safeText(p.failure_class, 60), updated_at: p.updated_at }))
  return { incidents, circuits, suspensions, unresolved_effects: unresolved, quarantine, production_recoveries: production,
    restore: { restored_from: L.meta('restored_from') ?? null, restored_at: Number(L.meta('restored_at') ?? 0) || null },
    summary: { open_incidents: incidents.length, open_circuits: circuits.filter((c) => c.circuit === 'open').length, terminal_suspensions: suspensions.filter((s) => s.exhausted).length, unresolved_effects: unresolved.length } }
}

export function blockersOf(L, now) {
  const tasks = L.db.prepare("SELECT task_id, state, updated_at, lifecycle_json FROM tasks WHERE (state='blocked' OR json_extract(lifecycle_json,'$.owner_hold')=1) AND cancelled=0 AND state<>'cancelled' ORDER BY updated_at LIMIT 50").all().map((r) => {
    const lc = parse(r.lifecycle_json, {}); const w = L.getWait(r.task_id)
    return { task_id: safeId(r.task_id), state: r.state, since: w?.since ?? r.updated_at, reason: lc.blocker_reason ?? w?.reason ?? null, codes: (w?.detail?.codes ?? []).slice(0, 8).map((c) => safeText(c, 80)), resume_to: lc.resume_to ?? null,
      open_challenges: L.db.prepare("SELECT challenge_id, action, expires_at, status FROM owner_challenges WHERE task_id=? AND status IN ('open','consumed')").all(r.task_id).map((c) => ({ challenge_id: safeId(c.challenge_id), action: c.action, expires_at: c.expires_at, status: c.status })) }
  })
  // the controller-wide billing re-verification package: ONE item for all AI work, however many tasks wait on it (tasks WAIT; none is blocked)
  const billingWaiting = count(L, "SELECT COUNT(*) c FROM waits WHERE detail_json LIKE '%BILLING.REVERIFICATION_REQUIRED%'")
  const billing = billingWaiting > 0 ? { scope: 'all AI work', waiting_tasks: billingWaiting, owner_step: 'Re-verify that extra usage (usage credits) is OFF: `dh3 attest-extra-usage-off`, then `dh3 probe-subscription`. Every waiting task resumes by itself afterwards.' } : null
  const terminal = L.db.prepare("SELECT task_id, cause, since FROM suspensions WHERE disposition='terminal' ORDER BY since LIMIT 30").all().map((s) => ({ task_id: safeId(s.task_id), cause: safeText(s.cause, 80), since: s.since, note: 'engineering retries are exhausted; resuming starts a fresh budget (not a permission decision)' }))
  const challenges = L.db.prepare("SELECT challenge_id, task_id, action, issued_at, expires_at, status FROM owner_challenges WHERE status IN ('open','consumed') ORDER BY issued_at DESC LIMIT 30").all()
    .map((c) => ({ challenge_id: safeId(c.challenge_id), task_id: safeId(c.task_id), action: c.action, issued_at: c.issued_at, expires_at: c.expires_at, status: c.status, expired: c.expires_at <= now }))
  return { genuine_owner_blockers: tasks, billing_reverification: billing, exhausted_recovery: terminal, outstanding_challenges: challenges, summary: { blocked_tasks: tasks.length, exhausted: terminal.length, open_challenges: challenges.filter((c) => !c.expired).length } }
}

export function notificationsView(L, now, { cursor = null, limit = null } = {}) {
  const n = clampLimit(limit); const after = Number.isInteger(Number(cursor)) && Number(cursor) > 0 ? Number(cursor) : Number.MAX_SAFE_INTEGER
  const rows = L.db.prepare("SELECT o.outbox_id, o.task_id, o.kind, o.status, o.attempts, o.created_at, o.payload_json, d.state dstate, d.audience, d.severity, d.attempts dattempts, d.next_attempt_at, d.last_code, d.group_count, d.suppressed_into FROM outbox o LEFT JOIN notification_deliveries d ON d.outbox_id=o.outbox_id AND d.transport='telegram' WHERE o.outbox_id < ? ORDER BY o.outbox_id DESC LIMIT ?").all(after, n + 1)
  const page = rows.slice(0, n)
  const total = (s) => count(L, 'SELECT COUNT(*) c FROM notification_deliveries WHERE transport=\'telegram\' AND state=?', s)
  return { events: page.map((o) => { const p = parse(o.payload_json, {}); return { outbox_id: o.outbox_id, task_id: safeId(o.task_id), kind: o.kind, milestone: safeText(p.milestone, 60) || null, created_at: o.created_at, outbox_status: o.status,
    telegram: { state: o.dstate ?? 'not_classified', audience: o.audience ?? null, severity: o.severity ?? null, attempts: o.dattempts ?? 0, next_attempt_at: o.dstate === 'pending' ? o.next_attempt_at : null, last_code: safeText(o.last_code, 60) || null, grouped: (o.group_count ?? 1) > 1 ? o.group_count : null, suppressed: o.suppressed_into != null,
      disposition: DISPOSITION[o.dstate] ?? null, undelivered: ['parked', 'ambiguous', 'undeliverable', 'failed'].includes(o.dstate) } } }),
    next_cursor: rows.length > n ? String(page.at(-1).outbox_id) : null,
    totals: { pending: total('pending'), claimed: total('claimed'), sending: total('sending'), sent: total('sent'), ambiguous: total('ambiguous'), failed: total('failed'), suppressed: total('suppressed'), dashboard_only: total('not_applicable'), parked: total('parked'), undeliverable: total('undeliverable') },
    transport: transportOf(L, now), undelivered: undeliveredOf(L, now),
    note: 'Telegram delivery is at-least-once with explicit ambiguity; it is never claimed exactly-once. The dashboard only READS this table.' }
}

/**
 * CONTROLLER HEALTH from what the components actually REPORTED (C-L4): the engine (progression, written by the driver after each tick), maintenance and the observers each carry their own freshness.
 * 'state' is derived, never assumed: no engine report => engine_unknown (a healthy observer pass says nothing about engine progression); a stale engine report => engine_stale (controller inactivity);
 * a fresh engine report with a failed engine / failing maintenance / failing observer => degraded; otherwise healthy. The returned fact's freshness is the ENGINE report's.
 */
export function controllerHealth(L, now, cfg = {}) {
  const fresh = cfg.heartbeatFreshMs ?? DEFAULTS.heartbeatFreshMs; const comp = {}
  for (const c of ['engine', 'maintenance', 'observers']) {
    const o = latestObservation(L, 'controller_heartbeat', c); const p = o?.payload ?? {}
    comp[c] = o ? fact({ ok: p.ok === true, outcome: safeText(p.outcome, 20) || null, code: safeText(p.code, 60) || null, failed: Array.isArray(p.failed) ? p.failed.slice(0, 8).map((x) => safeText(x, 30)) : undefined, open_circuits: Array.isArray(p.open_circuits) ? p.open_circuits.slice(0, 8).map((x) => safeText(x, 40)) : undefined },
      { asOf: o.observed_at, freshUntil: o.observed_at + fresh, now, basis: `${c} component report` }) : fact(null, { now, basis: `no ${c} report has ever been recorded` })
  }
  const e = comp.engine; const bad = (f) => f.status === 'current' && f.value?.ok === false
  const state = e.status === 'unknown' ? 'engine_unknown' : e.status === 'stale' ? 'engine_stale' : (bad(e) || bad(comp.maintenance) || bad(comp.observers)) ? 'degraded' : 'healthy'
  const note = { engine_unknown: 'no engine progression has been reported: nothing else proves the controller is running', engine_stale: 'the engine has not reported recently: the controller may be inactive', degraded: 'a component reports a failure', healthy: 'engine, maintenance and observers report ok' }[state]
  const value = { mode: milestoneActive(START_MILESTONE, cfg.activation) ? 'live' : 'simulated', state, note, tick_outcome: e.value?.outcome ?? null, engine: e.value ?? null, maintenance: comp.maintenance.value ?? null, observers: comp.observers.value ?? null }
  return { ...fact(value, { asOf: e.as_of, freshUntil: e.fresh_until ?? null, now, basis: 'engine component report (maintenance and observers are separate, own-freshness reports)' }), components: comp }
}

export function healthOf(L, now, cfg = {}) {
  const bk = latestObservation(L, 'ledger_backup'); const tr = latestObservation(L, 'notification_transport', 'telegram')
  const oldest = L.db.prepare("SELECT MIN(created_at) m FROM outbox WHERE status<>'sent'").get().m
  // D3.9-R2 (M10): component reports alone never make the controller "healthy" while a trust control RESTRICTS it (containment engaged, restore seal refused / not shown verified, exclusion lost / untrusted):
  // the controller state is then `restricted`, naming the restrictions — the overview and the Telegram summaries read this same value. Read-only; nothing is cleared or requested here.
  const trust = trustControlsOf(L, now, cfg); const ch = controllerHealth(L, now, cfg)
  const controller = trust.overall.restrictive.length && ch.value?.state !== 'engine_unknown' ? { ...ch, value: { ...ch.value, state: 'restricted', restrictions: trust.overall.restrictive, component_state: ch.value.state, note: `progress is blocked by ${trust.overall.restrictive.join(', ')} (components report ${ch.value.state})` } } : ch
  return {
    controller,
    ledger: { schema_version: L.db.prepare('PRAGMA user_version').get().user_version, expected_schema_version: SCHEMA_VERSION, ledger_id: L.meta('ledger_id'), authority_seq: count(L, 'SELECT COALESCE(MAX(seq),0) c FROM authority_log'), tasks: count(L, 'SELECT COUNT(*) c FROM tasks') },
    backup: bk ? fact({ ok: bk.payload?.ok === true, authority_seq: bk.payload?.authority_seq ?? null, code: safeText(bk.payload?.code, 60) }, { asOf: bk.observed_at, freshUntil: bk.observed_at + (cfg.backupFreshMs ?? DEFAULTS.backupFreshMs), now, basis: 'last verified ledger backup (verification, not the file)' }) : fact(null, { now, basis: 'no ledger backup verification recorded' }),
    outbox: { pending: count(L, "SELECT COUNT(*) c FROM outbox WHERE status='pending'"), claimed: count(L, "SELECT COUNT(*) c FROM outbox WHERE status='claimed'"), oldest_unsent_age_ms: oldest == null ? null : Math.max(0, now - oldest) },
    notification_delivery: { transport: transportOf(L, now), undelivered: undeliveredOf(L, now, { limit: 10 }) },
    // NF-5: the INBOUND (command polling) half of the Telegram transport, persisted separately from the send path above
    inbound: readInbound(L, now),
    transport: tr ? fact({ transport: 'telegram', ok: tr.payload?.ok === true, code: safeText(tr.payload?.code, 60), configured: tr.payload?.configured === true }, { asOf: tr.observed_at, freshUntil: tr.observed_at + 10 * 60_000, now, basis: 'last transport poll / send outcome' }) : fact(null, { now, basis: 'Telegram is not configured or has not been polled' }),
    leases: { live: L.liveLeases().length, termination_unverified: count(L, "SELECT COUNT(*) c FROM leases WHERE state='termination_unverified'") },
    // D3.9-E: emergency containment, restore seal and controller exclusion, each with its trust state, freshness, provenance and limitations (never "healthy" from a fixture, a self-report or an absent field)
    trust_controls: trust,
    maintenance: L.db.prepare('SELECT job, last_outcome, last_code, consecutive_failures, circuit, next_due_at, circuit_opens, circuit_opened_at, recovery_class, probes, incident_started_at, incident_reopens FROM maintenance_jobs ORDER BY job').all().map((j) => ({ incident_started_at: j.incident_started_at, incident_reopens: j.incident_reopens, job: j.job, last_outcome: j.last_outcome, last_code: safeText(j.last_code, 60), consecutive_failures: j.consecutive_failures, circuit: j.circuit, next_due_at: j.next_due_at, circuit_opens: j.circuit_opens, recovery_class: j.recovery_class, probes: j.probes,
      ...(j.circuit === 'open' ? { circuit_opened_at: j.circuit_opened_at, procedure: procedureFor(j.last_code, j.recovery_class === 'owner').procedure, note: 'an open circuit is probed again after its capped cool-down and closes by itself; there is no reset command' } : {}) })),
  }
}
