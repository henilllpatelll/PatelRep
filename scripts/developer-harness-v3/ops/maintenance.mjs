// Developer Harness V3 (D3.8) — AUTONOMOUS MAINTENANCE: a deterministic scheduler over a few idempotent jobs that CALL existing mechanisms (observers, ledger backup + verification, delivery
// reaping, challenge expiry, integrity). It adds no recovery logic of its own and has NO competing authority: it never merges, releases, repairs CI, restores a ledger, retries an unresolved
// external effect, deletes evidence, or touches a process it does not own. No model is involved (a static test forbids importing any session / launcher / adapter module): zero AI tokens.
//
// Every bound is PERSISTED in `maintenance_jobs` (schema V6), so a restart reads it back and NEVER resets it: next due time, runs in the current window (a budget), consecutive failures and
// a circuit breaker with growing cool-downs. A crash mid-job is found at start-up (started but never finished) and counted as a failure. An exhausted circuit raises ONE outbox alert
// (deduplicated per job and opening) and then waits; the dashboard shows it. The alert is the only escalation: no job escalates to an owner prompt for a technical failure.
import { enqueueOutbox } from '../orchestrator/ledger/intents.mjs'
import { createBackup, listBackups, verifyBackup, checkNotRolledBack } from '../orchestrator/ledger/disaster-recovery.mjs'
import { verifyLedgerFile } from '../orchestrator/ledger/backup.mjs'
import { observeAll, observeBackup, observeHeartbeat } from './observer.mjs'
import { audit } from './audit.mjs'
import { safeText } from './redact.mjs'

export const MAINT_DEFAULTS = Object.freeze({ jobTimeoutMs: 120_000, failuresToOpen: 3, cooldownBaseMs: 5 * 60_000, cooldownCapMs: 6 * 3600_000, maxOpens: 5 })
const clean = (c) => String(c ?? 'UNKNOWN').replace(/[^A-Za-z0-9_.:-]/g, '_').slice(0, 60)
const withTimeout = (p, ms) => new Promise((resolve) => { const t = setTimeout(() => resolve({ ok: false, code: 'JOB.TIMEOUT' }), ms); t.unref?.(); Promise.resolve(p).then((v) => { clearTimeout(t); resolve(v) }, (e) => { clearTimeout(t); resolve({ ok: false, code: `JOB.THREW:${clean(e?.code ?? 'ERROR')}` /* the message is never kept: it can carry anything */ }) }) })

/** The standard job set. `ctx` = { ledger, adapters, delivery?, backupDir?, witness?, retain? }. Each job returns { ok, code? } and is safe to run twice. */
export function standardJobs(ctx) {
  const L = ctx.ledger
  return [
    { name: 'observe', intervalMs: 60_000, maxRunsPerWindow: 120, windowMs: 3600_000,
      run: async () => { const r = await observeAll(L, ctx.adapters, { now: L.now() }); observeHeartbeat(L, { mode: 'simulated', tickOutcome: 'ok', now: L.now() }); return Object.values(r).every((x) => x?.ok !== false) ? { ok: true } : { ok: false, code: 'OBSERVER_FAILED' } } },
    { name: 'notification_maintenance', intervalMs: 30_000, maxRunsPerWindow: 240, windowMs: 3600_000,
      run: async () => {
        const reaped = ctx.delivery ? ctx.delivery.reapExpired() : null
        // an owner challenge that expired unanswered is withdrawn (it can never be signed validly again; the row stays for the audit trail)
        const now = L.now(); const exp = L.db.prepare("UPDATE owner_challenges SET status='withdrawn', withdrawn_reason='EXPIRED' WHERE status='open' AND expires_at<=?").run(now).changes
        return { ok: true, detail: { reaped, challenges_expired: exp } }
      } },
    { name: 'ledger_backup', intervalMs: 6 * 3600_000, maxRunsPerWindow: 8, windowMs: 24 * 3600_000,
      run: async () => {
        if (!ctx.backupDir) return { ok: false, code: 'BACKUP.NOT_CONFIGURED' }
        const b = createBackup(L, ctx.backupDir, { ...(ctx.retain ? { retain: ctx.retain } : {}), ...(ctx.backupOpts ?? {}) })
        // a backup that was written is not trusted until it VERIFIES against its manifest (digest, integrity, identity, sequence)
        const v = b.ok ? verifyBackup(ctx.backupDir, b.manifest) : { ok: false, code: b.code }
        observeBackup(L, v.ok ? b : { ok: false, code: v.code ?? b.code })
        return v.ok ? { ok: true } : { ok: false, code: v.code ?? b.code }
      } },
    { name: 'ledger_integrity', intervalMs: 15 * 60_000, maxRunsPerWindow: 48, windowMs: 24 * 3600_000,
      run: async () => {
        if (L.db.prepare('PRAGMA quick_check').get().quick_check !== 'ok') return { ok: false, code: 'LEDGER.CORRUPT' }
        if (L.file && L.file !== ':memory:') { const v = verifyLedgerFile(L.file); if (!v.ok) return { ok: false, code: v.code } }
        // a ledger BEHIND a trusted witness (an old file swapped in) is reported, never "fixed": restoring is an explicit, exclusive, owner-or-startup procedure (recoverLedger)
        if (ctx.witness) { const g = checkNotRolledBack(L, ctx.witness); if (!g.ok) return { ok: false, code: g.code } }
        if (ctx.backupDir) { const m = listBackups(ctx.backupDir).manifests[0]; if (m && !verifyBackup(ctx.backupDir, m).ok) return { ok: false, code: 'BACKUP.LATEST_UNVERIFIABLE' } }
        return { ok: true }
      } },
  ]
}

export class Maintenance {
  #running = new Set()
  constructor({ ledger, jobs, cfg = {} }) { Object.assign(this, { L: ledger, jobs, cfg: { ...MAINT_DEFAULTS, ...cfg } }); for (const j of jobs) this.#ensure(j) }
  #ensure(j) { this.L.db.prepare('INSERT OR IGNORE INTO maintenance_jobs(job,next_due_at,window_started_at) VALUES (?,?,?)').run(j.name, this.L.now(), this.L.now()) }
  state(name) { return this.L.db.prepare('SELECT * FROM maintenance_jobs WHERE job=?').get(name) }

  /** Start-up: a job recorded as started but never finished was interrupted (crash, kill). That is a FAILURE on the persisted record — a restart never launders it. */
  recoverOnStart() {
    const L = this.L; let n = 0
    for (const j of this.jobs) { const s = this.state(j.name); if (s.last_started_at !== null && (s.last_finished_at === null || s.last_finished_at < s.last_started_at)) { this.#finish(j, s, { ok: false, code: 'JOB.INTERRUPTED' }, false); n += 1 } }
    return { interrupted: n }
  }
  #cooldown(opens) { return Math.min(this.cfg.cooldownCapMs, this.cfg.cooldownBaseMs * 2 ** Math.max(0, Math.min(opens, 6) - 1)) }

  /** Decide whether a job may run NOW. Pure over the persisted row. */
  due(j, now = this.L.now()) {
    const s = this.state(j.name)
    if (this.#running.has(j.name)) return { run: false, why: 'IN_FLIGHT' }
    if (s.circuit === 'open') {
      if (s.circuit_opens > this.cfg.maxOpens) return { run: false, why: 'CIRCUIT_TERMINAL' }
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
      const ok = r.ok === true
      const failures = ok ? 0 : s.consecutive_failures + 1
      const open = !ok && (s.circuit === 'open' || failures >= this.cfg.failuresToOpen)
      const opens = open ? s.circuit_opens + 1 : s.circuit_opens // opening, or a failed probe re-opening, counts
      L.db.prepare('UPDATE maintenance_jobs SET next_due_at=?, last_finished_at=?, last_outcome=?, last_code=?, consecutive_failures=?, window_started_at=?, runs_in_window=?, total_runs=total_runs+?, circuit=?, circuit_opened_at=?, circuit_opens=?, circuit_reason=? WHERE job=?')
        .run(now + j.intervalMs, now, ok ? 'ok' : 'failed', ok ? null : clean(r.code), failures, win ? now : s.window_started_at, (win ? 0 : s.runs_in_window) + (ranNow ? 1 : 0), ranNow ? 1 : 0, open ? 'open' : 'closed', open ? now : null, opens, open ? clean(r.code) : null, j.name)
      if (open) {
        enqueueOutbox(L, { taskId: null, kind: 'maintenance_alert', dedupeKey: `maintenance:${j.name}:opens:${opens}`, payload: { job: j.name, code: clean(r.code), state: opens > this.cfg.maxOpens ? 'terminal: stopped until the owner resets it' : 'circuit open: retrying after a cool-down', opens, simulated: true } })
        audit(L, { channel: 'maintenance', actor: `maintenance:${j.name}`, action: 'circuit_open', outcome: 'error', code: clean(r.code), detail: { opens } })
      }
    })
  }

  /** One bounded pass: every due job at most once, sequentially. Never throws. */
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
    return out
  }
  nextWakeup() {
    let m = null
    for (const j of this.jobs) { const s = this.state(j.name); if (s.circuit_opens > this.cfg.maxOpens) continue; const t = s.circuit === 'open' ? s.circuit_opened_at + this.#cooldown(s.circuit_opens) : s.next_due_at; if (m === null || t < m) m = t }
    return m
  }
}
