// Developer Harness V3 (D3.8 remediation, C-M6) — the ASSEMBLED SIMULATED CONTROLLER DRIVER.
//
// D3.8 delivered parts (startOps, engine scheduling, projection, notification delivery, inbound Telegram, owner decisions, maintenance) and tested them mostly one at a time with hand-sequenced
// calls. This module runs them TOGETHER, the way one controller process would, so that the interactions — a stalled transport next to a progressing engine, a failing command next to a pending
// owner decision, a restart in the middle of outstanding work — are exercised rather than assumed. It is a SIMULATION driver, not a daemon: it installs nothing, schedules no host task, makes no
// network call, and is never constructed by production code (live daemon installation, OS-enforced isolation and trusted activation remain D3.9 obligations).
//
// It REUSES the existing controllers and adds NO scheduler, authority evaluator, recovery system or task ledger of its own:
//   * ONE engineering chain per round, in the order the existing drivers use — engine.tick -> delivery.tick -> merge.tick -> release.tick — recorded as the ENGINE component's health;
//   * three OPERATIONS chains (Telegram delivery worker, inbound bot poll, maintenance) that run beside it and can never hold it up;
//   * every chain is SINGLE-FLIGHT (a chain whose previous invocation has not returned is skipped and counted as stalled, never started twice) and bounded by a DEADLINE (a hung call is abandoned
//     for that round; the engine chain never awaits an operations chain);
//   * all durable state lives in the ledger: a stopped and re-created driver continues from it (start-up reconciliation is startOps, the existing exclusion + recovery sequence).
//
// SHUTDOWN IS FAIL-CLOSED (D3.8 final remediation, NF-7). A Promise deadline does NOT cancel the work behind it: a hung engine / maintenance / transport call can still complete — and write — after the controller
// 'stopped'. So this driver NEVER releases controller exclusion while any call it started may still be running: shutdown with outstanding work RETAINS the exclusion (reported as `exclusion_retained`), a replacement
// controller is refused by the lock (and a restart of this very driver is refused with DRIVER.EXCLUSION_RETAINED), the late result of a stopped generation is DISCARDED (never recorded as that generation's health),
// and the exclusion is released only when the last outstanding call has really returned. In this SIMULATION the 'process' cannot be killed, so retention is the strongest available guarantee. ACTUAL process
// termination, OS-enforced exclusion and trusted live controller fencing are D3.9 requirements and are not implemented or claimed here.
// G-2: the maintenance CHAIN returns when Maintenance.tick() returns, and tick() returns at the job's own timeout while the UNDERLYING job keeps running. Outstanding work is therefore the union of this driver's in-flight
// chains AND the maintenance component's still-unreturned jobs (Maintenance.outstanding()); exclusion is retained while either exists and is re-evaluated each time an underlying job really returns. No Promise is claimed to be cancelled.
import { startOps } from '../controller-start.mjs'
import { observeEngineTick } from '../observer.mjs'

export const DRIVER_DEFAULTS = Object.freeze({ chainDeadlineMs: 2_000, shutdownGraceMs: 500, maxIdleAdvanceMs: 10 * 60_000, stepMs: 60_000 })
const CHAINS = Object.freeze(['engine', 'telegram_delivery', 'telegram_inbound', 'maintenance'])

// REFERENCED on purpose (D3.8 CI-1): this deadline is the only work that can settle an awaited hung operation; an unref'd timer lets Node 22 end the process/test with the await still pending. Cleared the moment the operation settles, so it never outlives it.
const deadline = (p, ms) => new Promise((resolve) => {
  const t = setTimeout(() => resolve({ timedOut: true }), ms)
  Promise.resolve(p).then((value) => { clearTimeout(t); resolve({ value }) }, (error) => { clearTimeout(t); resolve({ error }) })
})

export class SimulatedController {
  #inflight = new Map(); #stopped = false; #started = null; #generation = 0; #retained = null
  /**
   * @param {{engine:object, ledger:object, clock:{now:Function,advance:Function}, lockFile:string, decisions?:object, delivery?:object, merge?:object, release?:object,
   *   telegramDelivery?:object, bot?:object, maintenance?:object, witness?:object|null, isHolderAlive?:Function, cfg?:object}} o
   * `delivery` / `merge` / `release` are the D3.6 / D3.7 controllers (the engineering chain); `telegramDelivery` is the D3.8 Telegram worker.
   */
  constructor({ engine, ledger, clock, lockFile, decisions = null, delivery = null, merge = null, release = null, telegramDelivery = null, bot = null, maintenance = null, witness = null, isHolderAlive = undefined, cfg = {}, startup = null }) {
    Object.assign(this, { engine, L: ledger, clock, lockFile, decisions, delivery, merge, release, telegramDelivery, bot, maintenance, witness, isHolderAlive, startup, cfg: { ...DRIVER_DEFAULTS, ...cfg } }) // D3.9-R2 (R-D38-8): `startup` trust controls
    this.maintenance?.onSettled?.(() => this.#settleRetained()) // G-2: re-check release eligibility when an underlying maintenance job really returns
    this.stats = Object.fromEntries(CHAINS.map((c) => [c, { runs: 0, stalled_skips: 0, deadline_exceeded: 0, errors: 0, last_ok_at: null, max_concurrent: 0, late_completions: 0, discarded_stale: 0 }]))
  }

  /** The existing start-up sequence (exclusion first, then enforcement, delivery / inbound / maintenance reconciliation). Refused => nothing runs. */
  async start() {
    this.#settleRetained(); if (this.#retained) return { ok: false, code: 'DRIVER.EXCLUSION_RETAINED' } // an earlier generation still has a call that may complete: no replacement while it can still write
    if (this.#started) throw new Error('DRIVER.ALREADY_STARTED')
    const s = await startOps({ engine: this.engine, lockFile: this.lockFile, decisions: this.decisions, delivery: this.telegramDelivery, bot: this.bot, maintenance: this.maintenance, witness: this.witness, startup: this.startup, ...(this.isHolderAlive ? { isHolderAlive: this.isHolderAlive } : {}) })
    if (!s.ok) return s
    this.#started = s; this.#stopped = false; this.#generation += 1; return s
  }

  /** Run ONE chain once, single-flight and under a deadline. Returns what the chain returned, or a marker; never throws. */
  async #chain(name, fn) {
    const st = this.stats[name]; const gen = this.#generation
    if (this.#stopped) return { skipped: 'stopped' }
    if (this.#inflight.has(name)) { st.stalled_skips += 1; return { skipped: 'in_flight' } } // the previous call has not returned: it is NOT started a second time
    st.runs += 1
    const p = (async () => fn())(); this.#inflight.set(name, p)
    let abandoned = false
    const track = Promise.resolve(p).then(() => {}, () => {}).finally(() => { if (this.#inflight.get(name) === p) this.#inflight.delete(name); if (abandoned) st.late_completions += 1; this.#settleRetained() }) // a hung call stays "in flight" until it really returns
    void track
    const r = await deadline(p, this.cfg.chainDeadlineMs)
    if (r.timedOut) { abandoned = true; st.deadline_exceeded += 1; return { skipped: 'deadline_exceeded' } }
    if (this.#stopped || gen !== this.#generation) { st.discarded_stale += 1; return { skipped: 'stale_generation' } } // a stopped generation's result is never recorded
    if (r.error) { st.errors += 1; return { error: true, code: r.error?.code ? String(r.error.code).slice(0, 40) : 'CHAIN.THREW' } }
    st.last_ok_at = this.clock.now(); return r.value ?? {}
  }

  /** The engineering chain: exactly the order the existing drivers use. Its outcome is the ENGINE component's own health report (a stalled operations chain cannot affect it). */
  async #engineering() {
    const a = await this.engine.tick(); const b = this.delivery ? await this.delivery.tick() : { progressed: false }; const c = this.merge ? await this.merge.tick() : { progressed: false }; const d = this.release ? await this.release.tick() : { progressed: false }
    return { a, b, c, d, progressed: !!(a.progressed || b.progressed || c.progressed || d.progressed) }
  }

  /** One round. The engineering chain and the three operations chains run CONCURRENTLY; the round ends when each has returned or exceeded its deadline. @returns {Promise<object>} */
  async round() {
    const gen = this.#generation
    const engine = this.#chain('engine', () => this.#engineering()).then((r) => {
      if (this.#stopped || gen !== this.#generation) return r // a stopped / replaced generation never reports engine health
      if (r.error) observeEngineTick(this.L, { error: true, code: r.code }); else if (r.skipped) observeEngineTick(this.L, { error: true, code: `ENGINE.${String(r.skipped).toUpperCase()}` }); else observeEngineTick(this.L, { progressed: r.progressed, held: r.a?.held === true, busy: r.a?.busy === true, action: r.a?.action, next_wakeup: r.a?.next_wakeup })
      return r
    })
    const ops = [
      this.telegramDelivery ? this.#chain('telegram_delivery', () => this.telegramDelivery.tick()) : null,
      this.bot ? this.#chain('telegram_inbound', () => this.bot.pollOnce()) : null,
      this.maintenance ? this.#chain('maintenance', () => this.maintenance.tick()) : null,
    ]
    const [e, td, ti, m] = await Promise.all([engine, ...ops])
    return { engine: e, telegram_delivery: td, telegram_inbound: ti, maintenance: m, progressed: e?.progressed === true }
  }

  /** The earliest persisted wake-up any component asked for (the fixture clock jumps there when nothing is runnable). */
  nextWakeup() {
    const xs = [this.engine.nextWakeup?.(), this.delivery?.nextWakeup?.(), this.maintenance?.nextWakeup?.()].filter((x) => Number.isFinite(x) && x > this.clock.now())
    return xs.length ? Math.min(...xs) : null
  }

  /**
   * Run rounds until `until()` holds. Idle rounds advance the fixture clock to the next wake-up (bounded), exactly like the existing drive loops. Operations activity (a delivered message, a polled
   * command) also counts as activity: it does not advance the clock.
   */
  async runUntil({ until = () => false, maxRounds = 600, onRound = null } = {}) {
    const log = []
    for (let i = 0; i < maxRounds; i += 1) {
      if (until()) return { done: true, rounds: i, log }
      const r = await this.round(); log.push({ progressed: r.progressed }); if (onRound) await onRound(i, r)
      const opsActive = [r.telegram_delivery, r.telegram_inbound].some((x) => (x?.sent ?? 0) + (x?.processed ?? 0) + (x?.fetched ?? 0) + (x?.retried ?? 0) > 0)
      if (!r.progressed && !opsActive) { const next = this.nextWakeup(); this.clock.advance(next ? Math.min(next - this.clock.now() + 1, this.cfg.maxIdleAdvanceMs) : this.cfg.stepMs) }
    }
    return { done: until(), rounds: maxRounds, log }
  }

  /** Components that are in flight right now (a hung operations call shows up here, never in the engine). */
  inflight() { return [...this.#inflight.keys()] }

  /**
   * CLEAN SHUTDOWN: stop accepting rounds, give in-flight calls a bounded grace, then release the controller lock. A call that is still hung after the grace is REPORTED (its durable row is
   * `sending` / `claimed` and is reconciled by the next start-up, never silently dropped). Idempotent.
   */
  async shutdown() {
    if (this.#stopped) { this.#settleRetained(); return { already: true, exclusion_retained: this.#retained !== null, ...(this.#retained ? { hung_after_grace: this.outstanding() } : {}) } }
    this.#stopped = true
    const pending = [...this.#inflight.values(), ...(this.maintenance?.outstanding?.().length ? [this.maintenance.idle()] : [])]; if (pending.length) await deadline(Promise.allSettled(pending), this.cfg.shutdownGraceMs)
    const hung = this.outstanding() // what REALLY has not returned after the grace — chains AND underlying maintenance jobs (G-2)
    if (hung.length) { this.#retained = { chains: hung, generation: this.#generation }; return { stopped: true, hung_after_grace: hung, exclusion_retained: true } } // FAIL CLOSED: the exclusion stays until the last call has returned
    this.#releaseExclusion(); return { stopped: true, hung_after_grace: [], exclusion_retained: false }
  }
  #releaseExclusion() { try { this.#started?.release?.() } catch { /* the lock file is released best-effort; a stale one is reconciled by the next start */ } this.#started = null }
  /** The retained exclusion is released when (and only when) nothing this driver started can still be running. */
  #settleRetained() { if (this.#retained && this.outstanding().length === 0) { this.#releaseExclusion(); this.#retained = null; this.stats.engine.exclusion_released_after_retention = true } }
  /** Everything this driver started that has not really returned: in-flight chains plus underlying maintenance jobs (a timed-out job is still here). */
  outstanding() { return [...this.#inflight.keys(), ...(this.maintenance?.outstanding?.() ?? []).map((j) => `maintenance_job:${j}`)] }
  /** True while a shut-down driver keeps the controller exclusion because an earlier call may still complete. */
  get exclusionRetained() { return this.#retained !== null }
}
