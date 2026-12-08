// Developer Harness V3 (D3.8) — AUTONOMOUS MAINTENANCE: a deterministic scheduler over a few idempotent jobs that CALL existing mechanisms (observers, ledger backup + verification, delivery
// reaping, challenge expiry, integrity). It adds no recovery logic of its own and has NO competing authority: it never merges, releases, repairs CI, restores a ledger, retries an unresolved
// external effect, deletes evidence, or touches a process it does not own. No model is involved (a static test forbids importing any session / launcher / adapter module): zero AI tokens.
//
// Every bound is PERSISTED in `maintenance_jobs` (schema V6/V7), so a restart reads it back and NEVER resets it: next due time, runs in the current window (a budget), consecutive failures and
// a circuit breaker with growing, CAPPED cool-downs.
//
// RECOVERY (C-M4 / S-I3). A maintenance failure is a failure of a DEPENDENCY (an observer input, a backup directory, a transport), not of a task. So a circuit is never a one-way door:
//   * `probe` jobs (the default): after the cool-down exactly ONE half-open probe runs; a pass closes the circuit and resets the cool-down growth, a failure re-opens it with a longer (capped)
//     cool-down. They are probed for as long as they fail (bounded: at most one probe per capped cool-down), so a multi-hour or multi-day outage heals by itself when the dependency returns.
//   * `owner` jobs / owner codes (a corrupt ledger, a ledger behind its trusted witness): nothing here can repair them, so the alert says so accurately — restoring is the explicit, exclusive
//     recovery procedure — and the probe keeps checking (a restored ledger closes the circuit by itself). There is NO reset command and none is advertised.
// Maintenance budgets are a SEPARATE accounting domain from task engineering budgets: this module never reads or writes a suspension, an epoch, a session offset, a retry budget or an owner
// challenge, so a successful probe can never grant a fresh task budget or release an owner-controlled suspension (tested, static + dynamic).
// Alerts: ONE outbox alert when a circuit opens, then at most ONE reminder per day while it stays open (deduplicated by the day), never a storm.
import { enqueueOutbox } from '../orchestrator/ledger/intents.mjs'
import { createBackup, listBackups, verifyBackup, checkNotRolledBack } from '../orchestrator/ledger/disaster-recovery.mjs'
import { verifyLedgerFile } from '../orchestrator/ledger/backup.mjs'
import { observeAll, observeBackup, observeComponent } from './observer.mjs'
import { audit } from './audit.mjs'
import { safeText } from './redact.mjs'
import { procedureFor } from './maintenance-procedures.mjs'

export const MAINT_DEFAULTS = Object.freeze({ jobTimeoutMs: 120_000, failuresToOpen: 3, cooldownBaseMs: 5 * 60_000, cooldownCapMs: 60 * 60_000, reminderMs: 24 * 3600_000, persistentAfterOpens: 5 })
const DAY = 24 * 3600_000
const clean = (c) => String(c ?? 'UNKNOWN').replace(/[^A-Za-z0-9_.:-]/g, '_').slice(0, 60)
const withTimeout = (p, ms) => new Promise((resolve) => { const t = setTimeout(() => resolve({ ok: false, code: 'JOB.TIMEOUT' }), ms); t.unref?.(); Promise.resolve(p).then((v) => { clearTimeout(t); resolve(v) }, (e) => { clearTimeout(t); resolve({ ok: false, code: `JOB.THREW:${clean(e?.code ?? 'ERROR')}` /* the message is never kept: it can carry anything */ }) }) })
const OWNER_LEDGER = /^(LEDGER\.CORRUPT|LEDGER\.ROLLBACK_DETECTED|LEDGER\.WITNESS_LEDGER_MISMATCH|BACKUP\.LATEST_UNVERIFIABLE)/

/** The standard job set. `ctx` = { ledger, adapters, delivery?, backupDir?, witness?, retain? }. Each job returns { ok, code? } and is safe to run twice. */
export function standardJobs(ctx) {
  const L = ctx.ledger
  return [
    { name: 'observe', intervalMs: 60_000, maxRunsPerWindow: 120, windowMs: 3600_000, recovery: 'probe',
      // reports on the OBSERVERS' own health (observeAll records it); it says nothing about engine progression
      run: async () => { const r = await observeAll(L, ctx.adapters, { now: L.now() }); return Object.values(r).every((x) => x?.ok !== false) ? { ok: true } : { ok: false, code: 'OBSERVER_FAILED' } } },
    { name: 'notification_maintenance', intervalMs: 30_000, maxRunsPerWindow: 240, windowMs: 3600_000, recovery: 'probe',
      run: async () => {
        const reaped = ctx.delivery ? ctx.delivery.reapExpired() : null
        // an owner challenge that expired unanswered is withdrawn (it can never be signed validly again; the row stays for the audit trail)
        const now = L.now(); const exp = L.db.prepare("UPDATE owner_challenges SET status='withdrawn', withdrawn_reason='EXPIRED' WHERE status='open' AND expires_at<=?").run(now).changes
        return { ok: true, detail: { reaped, challenges_expired: exp } }
      } },
    { name: 'ledger_backup', intervalMs: 6 * 3600_000, maxRunsPerWindow: 8, windowMs: 24 * 3600_000, recovery: 'probe',
      run: async () => {
        if (!ctx.backupDir) return { ok: false, code: 'BACKUP.NOT_CONFIGURED' }
        const b = createBackup(L, ctx.backupDir, { ...(ctx.retain ? { retain: ctx.retain } : {}), ...(ctx.backupOpts ?? {}) })
        // a backup that was written is not trusted until it VERIFIES against its manifest (digest, integrity, identity, sequence)
        const v = b.ok ? verifyBackup(ctx.backupDir, b.manifest) : { ok: false, code: b.code }
        observeBackup(L, v.ok ? b : { ok: false, code: v.code ?? b.code })
        return v.ok ? { ok: true } : { ok: false, code: v.code ?? b.code }
      } },
    { name: 'ledger_integrity', intervalMs: 15 * 60_000, maxRunsPerWindow: 48, windowMs: 24 * 3600_000, recovery: 'owner',
      run: async () => {
        if (L.db.prepare('PRAGMA quick_check').get().quick_check !== 'ok') return { ok: false, code: 'LEDGER.CORRUPT' }
        if (L.file && L.file !== ':memory:') { const v = verifyLedgerFile(L.file); if (!v.ok) return { ok: false, code: v.code } }
        // a ledger BEHIND a trusted witness (an old file swapped in) is reported, never "fixed": restoring is an explicit, exclusive, owner-or-startup procedure (recoverLedger)
        if (ctx.witness) { const g = checkNotRolledBack(L, ctx.witness); if (!g.ok) return { ok: false, code: g.code } }
        if (ctx.backupDir) { const m = listBackups(ctx.backupDir).manifests[0]; if (m && !verifyBackup(ctx.backupDir, m).ok) return { ok: false, code: 'BACKUP.LATEST_UNVERIFIABLE' } }
        return { ok: true }
      } },
    // the write-ahead log is bounded by the maintenance schedule, not left to grow between OS-driven checkpoints (a busy reader makes TRUNCATE a no-op, which is not a failure)
    { name: 'wal_checkpoint', intervalMs: 30 * 60_000, maxRunsPerWindow: 60, windowMs: 24 * 3600_000, recovery: 'probe',
      run: async () => { if (!L.file || L.file === ':memory:') return { ok: true, detail: { skipped: 'in-memory' } }; const r = L.db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get(); return { ok: true, detail: { busy: r?.busy === 1, log: r?.log ?? null, checkpointed: r?.checkpointed ?? null } } } },
  ]
}

export class Maintenance {
  #running = new Set()
  constructor({ ledger, jobs, cfg = {} }) { Object.assign(this, { L: ledger, jobs, cfg: { ...MAINT_DEFAULTS, ...cfg } }); for (const j of jobs) this.#ensure(j) }
  #ensure(j) {
    this.L.db.prepare('INSERT OR IGNORE INTO maintenance_jobs(job,next_due_at,window_started_at) VALUES (?,?,?)').run(j.name, this.L.now(), this.L.now())
    this.L.db.prepare('UPDATE maintenance_jobs SET recovery_class=? WHERE job=? AND recovery_class<>?').run(j.recovery === 'owner' ? 'owner' : 'probe', j.name, j.recovery === 'owner' ? 'owner' : 'probe')
  }
  state(name) { return this.L.db.prepare('SELECT * FROM maintenance_jobs WHERE job=?').get(name) }

  /** Start-up: a job recorded as started but never finished was interrupted (crash, kill). That is a FAILURE on the persisted record — a restart never launders it. */
  recoverOnStart() {
    let n = 0
    for (const j of this.jobs) { const s = this.state(j.name); if (s.last_started_at !== null && (s.last_finished_at === null || s.last_finished_at < s.last_started_at)) { this.#finish(j, s, { ok: false, code: 'JOB.INTERRUPTED' }, false); n += 1 } }
    return { interrupted: n }
  }
  #cooldown(opens) { return Math.min(this.cfg.cooldownCapMs, this.cfg.cooldownBaseMs * 2 ** Math.max(0, Math.min(opens, 10) - 1)) }

  /** Decide whether a job may run NOW. Pure over the persisted row. An open circuit is never terminal: after its (capped) cool-down exactly one half-open probe is due. */
  due(j, now = this.L.now()) {
    const s = this.state(j.name)
    if (this.#running.has(j.name)) return { run: false, why: 'IN_FLIGHT' }
    if (s.circuit === 'open') {
      if (now < s.circuit_opened_at + this.#cooldown(s.circuit_opens)) return { run: false, why: 'CIRCUIT_OPEN' }
      return { run: true, probe: true } // half-open: exactly one probe after the cool-down
    }
    if (now < s.next_due_at) return { run: false, why: 'NOT_DUE' }
    const used = now - s.window_started_at >= j.windowMs ? 0 : s.runs_in_window // a new window starts a fresh run budget; a restart does not
    if (used >= j.maxRunsPerWindow) return { run: false, why: 'BUDGET_EXHAUSTED' }
    return { run: true }
  }

  #finish(j, s, r, ranNow = true) {
    const L = this.L; const now = L.now()
    L.tx(() => {
      const win = now - s.window_started_at >= j.windowMs
      const ok = r.ok === true; const code = ok ? null : clean(r.code)
      const wasOpen = s.circuit === 'open'; const needsOwner = !ok && OWNER_LEDGER.test(code ?? '')
      const failures = ok ? 0 : s.consecutive_failures + 1
      const open = !ok && (wasOpen || needsOwner || failures >= this.cfg.failuresToOpen)
      const opens = ok ? 0 : open ? s.circuit_opens + 1 : s.circuit_opens // a pass resets the cool-down growth (a new outage starts at the base); opening or a failed probe re-opening counts
      L.db.prepare('UPDATE maintenance_jobs SET next_due_at=?, last_finished_at=?, last_outcome=?, last_code=?, consecutive_failures=?, window_started_at=?, runs_in_window=?, total_runs=total_runs+?, circuit=?, circuit_opened_at=?, circuit_opens=?, circuit_reason=?, probes=probes+? WHERE job=?')
        .run(now + j.intervalMs, now, ok ? 'ok' : 'failed', code, failures, win ? now : s.window_started_at, (win ? 0 : s.runs_in_window) + (ranNow ? 1 : 0), ranNow ? 1 : 0, open ? 'open' : 'closed', open ? now : null, opens, open ? code : null, wasOpen && ranNow ? 1 : 0, j.name)
      if (ok && wasOpen) audit(L, { channel: 'maintenance', actor: `maintenance:${j.name}`, action: 'circuit_closed', outcome: 'ok', detail: { after_opens: s.circuit_opens } })
      if (!open) return
      if (!wasOpen) audit(L, { channel: 'maintenance', actor: `maintenance:${j.name}`, action: 'circuit_open', outcome: 'error', code, detail: { opens } })
      // ONE alert at opening; afterwards at most one reminder per day while the outage lasts (never per probe)
      const due = !wasOpen || (s.last_alert_at !== null && now - s.last_alert_at >= this.cfg.reminderMs) || s.last_alert_at === null
      if (!due) return
      const proc = procedureFor(code, needsOwner)
      enqueueOutbox(L, { taskId: null, kind: 'maintenance_alert', dedupeKey: wasOpen ? `maintenance:${j.name}:remind:${Math.floor(now / DAY)}` : `maintenance:${j.name}:open:${now}`,
        payload: { job: j.name, code, state: safeText(proc.state, 78), opens: Math.max(1, opens), recovery: needsOwner ? 'owner' : 'probe', ...(opens >= this.cfg.persistentAfterOpens ? { persistent: true } : {}), simulated: true } })
      L.db.prepare('UPDATE maintenance_jobs SET last_alert_at=? WHERE job=?').run(now, j.name)
    })
  }

  /** One bounded pass: every due job at most once, sequentially. Never throws. Records the maintenance component's OWN health (C-L4). */
  async tick() {
    const out = { ran: [], skipped: [] }
    for (const j of this.jobs) {
      const d = this.due(j); if (!d.run) { out.skipped.push({ job: j.name, why: d.why }); continue }
      const L = this.L; const now = L.now(); const s0 = this.state(j.name); const win = now - s0.window_started_at >= j.windowMs
      this.#running.add(j.name)
      // persist the START first: a crash inside the job is then visible at the next start-up
      L.db.prepare('UPDATE maintenance_jobs SET last_started_at=?, window_started_at=?, runs_in_window=? WHERE job=?').run(now, win ? now : s0.window_started_at, win ? 0 : s0.runs_in_window, j.name)
      let r; try { r = await withTimeout(j.run(), this.cfg.jobTimeoutMs) } finally { this.#running.delete(j.name) }
      this.#finish(j, this.state(j.name), r ?? { ok: false, code: 'JOB.NO_RESULT' }); out.ran.push({ job: j.name, ok: r?.ok === true, code: r?.ok ? null : safeText(r?.code, 60), probe: !!d.probe })
    }
    try {
      const open = this.jobs.map((j) => this.state(j.name)).filter((s) => s.circuit === 'open'); const failing = this.jobs.map((j) => this.state(j.name)).filter((s) => s.last_outcome === 'failed')
      observeComponent(this.L, { component: 'maintenance', ok: open.length === 0 && failing.length === 0, code: open.length ? 'CIRCUIT_OPEN' : failing.length ? 'JOB_FAILING' : null, detail: { open_circuits: open.map((s) => s.job), failing: failing.map((s) => s.job) } })
    } catch { /* observation must never stop maintenance */ }
    return out
  }
  nextWakeup() {
    let m = null
    for (const j of this.jobs) { const s = this.state(j.name); const t = s.circuit === 'open' ? s.circuit_opened_at + this.#cooldown(s.circuit_opens) : s.next_due_at; if (m === null || t < m) m = t }
    return m
  }
}
