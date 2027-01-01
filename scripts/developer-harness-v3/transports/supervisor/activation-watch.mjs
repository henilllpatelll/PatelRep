// Developer Harness V3 (Milestone 1 package 1, doc 94 section 8) — THE WATCH of the worker supervisor: when the owner's activation record has ended for this account, the worker VM is stopped completely.
// Every service refuses its operations without an active record, but a VM that was started before the end keeps running (and the acceptance surface needs no record at all). This module asks the account's OWN
// admission, the question of the worker's stop (an operation of milestone 1), and when no "active" answer came for 150 seconds without a break, and the supervisor holds a VM (or a boot is in its critical
// section), it stops the worker through the same stop the controller uses (supervisor-handlers.mjs lifecycle.stop, reason ACTIVATION_ENDED: the custody journal records the end like every other stop).
//   * the question: null = active; every other answer, a throw, or no answer after 15 seconds = refused; a late answer of a question that ran out is ignored;
//   * one tick every 5 seconds (monotonic clock), one at a time. An acceptance window that is open means: nothing is asked and nothing is done (it alone forgets nothing); an acceptance WRITE that has run since
//     the last tick (a counter, raised where the handler of a granted write is entered) means: nothing is asked in this tick and the refusals are forgotten (the acceptance surface runs under its own owner-signed
//     grant). Nothing held means: forget everything;
//   * a STALL is a gap of more than 10 seconds between two calls of tick() (every call notes its time, also one that returns at once because a tick is running): a long pause of the process or a blocked event
//     loop. A stall forgets the refusals, and a refused answer that arrives in a stall (a stall began while the question ran, or the last call of tick() is more than 10 seconds old) is not counted;
//   * the 150 seconds count from the answer of the FIRST refusal for one record object (another VM starts the count anew) and need at least 3 refusals; the last judgement (still closed, no stall, no window, no
//     write, the same record) and the call of the stop happen in ONE synchronous step;
//   * a stop that is not verified is PENDING for its record object: status code SUPERVISOR.STOP_UNPROVEN, a new try after 5, 10, 20, 40, then every 60 seconds, each time after a measurement of the VM
//     (vm.liveness: helper and QEMU both exactly false = gone); a pending stop goes on also when the record is active again, because the custody has ended and this VM can never be admitted again. It never touches a VM started later: a boot in its critical section (ensure_worker has then measured the pending VM gone), another record object, or no record after the stop forgets it;
//   * close() ends the watch at once; a question or a stop that still runs is not awaited and writes nothing afterwards.
// The times are constants of this module: createActivationWatch takes no option for them (only a clock and timers for the tests), and startActivationWatch, the only production caller, takes none.
const TICK_MS = 5_000
const ENDED_MS = 150_000
const MIN_REFUSALS = 3
const QUESTION_MS = 15_000
const STALL_MS = 10_000
const RETRY_MS = Object.freeze([5_000, 10_000, 20_000, 40_000, 60_000])
export const WATCH = Object.freeze({ tickMs: TICK_MS, endedMs: ENDED_MS, minRefusals: MIN_REFUSALS, questionMs: QUESTION_MS, stallMs: STALL_MS, retryMs: RETRY_MS })
export const STOP_UNPROVEN = 'SUPERVISOR.STOP_UNPROVEN'
const THROWN = Symbol('record unreadable'); const BOOT = Symbol('boot in progress')
const read = (f, otherwise) => { try { return f() } catch { return otherwise } }

/**
 * @param {{admission:{check:Function}, lifecycle:{windowOpen:Function, acceptanceWrites:Function, bootInProgress:Function, stop:Function}, vm:{record:Function, liveness:Function}, now:()=>number,
 *   status?:(code:string|null)=>void, timers?:{setTimeout:Function, clearTimeout:Function}}} o
 * @returns {{tick:()=>Promise<void>, close:()=>void}}
 */
export function createActivationWatch({ admission, lifecycle, vm, now, status = () => {}, timers = { setTimeout: (...a) => setTimeout(...a), clearTimeout: (...a) => clearTimeout(...a) } }) {
  let closed = false; let ticking = false; let asking = null
  let seen = read(() => lifecycle.acceptanceWrites(), null) // the counter of acceptance writes at the last tick
  let lastCall = now(); let stalls = 0 // the time of the last call of tick() (the creation first), and how many stalls were seen
  let refusals = null // { key, first, count, epoch }: the refusals of one record object, valid while `epoch` is the number of stalls (a later stall forgets them, without touching a step that runs)
  let pending = null // { rec, step, nextAt }: a stop that was not verified, for the record object read directly after the stop, or, when that could not be read, for the one it was decided for (rec null: for none, it lasts only while the record cannot be read; never bound to a record read at a later tick)
  let gone = null // the record object that was measured gone
  let shown = null // the status code written last

  // a status that cannot be written (the answer false, or a throw) is not shown: it is written again at the next occasion; no answer counts as written
  const show = (code) => { if (closed || code === shown) return; try { if (status(code) !== false) shown = code } catch { /* a status that cannot be written changes nothing */ } }
  const clearAll = () => { refusals = null; pending = null; show(null) }
  const bootNow = () => read(() => lifecycle.bootInProgress(), false) === true
  // a pending stop belongs to its record object and to no VM started later: a boot in its critical section means ensure_worker has measured the pending VM gone, and any other record object is another VM
  const stale = (k) => pending !== null && (bootNow() || (k !== THROWN && k !== pending.rec))
  const windowIdle = (n) => read(() => lifecycle.windowOpen(), true) === false && read(() => lifecycle.acceptanceWrites(), null) === n
  const stalled = () => now() - lastCall > STALL_MS // more than 10 seconds since tick() was last called
  const counted = () => (refusals !== null && refusals.epoch === stalls ? refusals : null)

  /** the question: true = active; false = refused, throwing or out of time. A late answer changes nothing. */
  function ask() {
    return new Promise((resolve) => {
      const finish = (active) => { if (asking !== q) return; asking = null; timers.clearTimeout(timer); resolve(active) }
      const q = { finish }; asking = q
      const timer = timers.setTimeout(() => finish(false), QUESTION_MS); timer.unref?.()
      try { Promise.resolve(admission.check('worker_lifecycle', 'stop_worker')).then((a) => finish(a === null), () => finish(false)) } catch { finish(false) }
    })
  }

  /** what is held now: the record object itself, or a sentinel (a record that cannot be read, a boot in its critical section), or null = nothing */
  async function observe() {
    let rec = null; let threw = false
    try { rec = (await vm.record()) ?? null } catch { threw = true }
    if (!threw && rec !== gone) gone = null
    if (threw) return THROWN
    if (rec !== null && rec !== gone) return rec
    return read(() => lifecycle.bootInProgress(), true) === true ? BOOT : null
  }

  /** the stop (called inside a synchronous step) for the record object `decided` (null: none), then what it proved */
  async function stopAndJudge(decided) {
    let verified = false
    try { const r = await lifecycle.stop(); verified = r?.body?.verified === true } catch { verified = false }
    if (closed) return
    if (verified) { clearAll(); return }
    let after = null; let threw = false
    try { after = (await vm.record()) ?? null } catch { threw = true }
    if (closed) return
    // no record, or a boot in its critical section now (it starts another VM, with its own count) = done; a thrown journal error with a proven end of the VM lands here. The record object read DIRECTLY after the stop is the VM this stop
    // tried to end, also when the stop was decided for another object (it waits for a boot in its critical section and ends the VM that boot started)
    if (!threw && (after === null || bootNow())) { clearAll(); return }
    const step = pending ? Math.min(pending.step + 1, RETRY_MS.length - 1) : 0
    pending = { rec: threw ? decided : after, step, nextAt: now() + RETRY_MS[step] }; refusals = null; show(STOP_UNPROVEN)
  }

  async function step() {
    // (b) an acceptance window is open: nothing is asked and nothing is done (it alone forgets nothing). An acceptance write that ran since the last tick (a counter: a call may be shorter than a tick) forgets the
    // refusals and asks nothing in this tick, whether the window is still open or not; a pending stop stays pending
    const open = read(() => lifecycle.windowOpen(), true); const n = read(() => lifecycle.acceptanceWrites(), null); const moved = n === null || n !== seen; seen = n
    if (moved) refusals = null
    if (open !== false || moved) return
    // (c) held?
    const key = await observe(); if (closed) return
    if (key === null) { clearAll(); return }
    if (stale(key)) { pending = null; show(null) } // a boot, or another record object: the VM of this stop is gone
    if (!pending) show(null)
    // (d) a pending stop goes on, nothing is asked
    if (pending) {
      show(STOP_UNPROVEN)
      if (now() < pending.nextAt) return
      let lv = null; if (pending.rec !== null) { try { lv = await vm.liveness(pending.rec) } catch { lv = null } }
      if (closed) return
      if (lv && lv.supervisor === false && lv.qemu === false) { gone = pending.rec; clearAll(); return } // measured gone: nothing is held
      const again = await observe(); if (closed) return
      if (again === null) { clearAll(); return }
      if (stale(again)) { pending = null; show(null); return } // judged in the synchronous step of the stop: no boot, no other VM
      if (!windowIdle(n)) return // one synchronous step from here to the stop
      const run = stopAndJudge(pending.rec); run.catch(() => {}); await run; return
    }
    // (e) ask
    refusals = counted(); if (refusals !== null && refusals.key !== key) refusals = null
    const asked = stalls; const active = await ask(); if (closed) return
    if (active) { refusals = null; return } // an "active" answer is taken in any case
    if (stalls !== asked || stalled()) { refusals = null; return } // a refusal that arrives in a stall counts for nothing (a stall began while the question ran, or the last call of tick() is long ago)
    if (refusals === null) refusals = { key, first: now(), count: 0, epoch: stalls }
    const mine = refusals; mine.count += 1
    // (f) 150 seconds since the first refusal and at least 3 refusals: judge again and stop in one step
    if (now() - mine.first < ENDED_MS || mine.count < MIN_REFUSALS) return
    const again = await observe(); if (closed) return
    // from here to the call of the stop nothing is awaited: no stall, the same refusals, the same record, no window and no acceptance write
    if (again !== key || counted() !== mine || stalled() || now() - mine.first < ENDED_MS || mine.count < MIN_REFUSALS || !windowIdle(n)) return
    const run = stopAndJudge(typeof key === 'object' ? key : null); run.catch(() => {}); await run
  }

  return Object.freeze({
    async tick() { if (closed) return; const t = now(); if (t - lastCall > STALL_MS) stalls += 1; lastCall = t; if (ticking) return; ticking = true; try { await step() } catch { /* a failed tick is no decision: the next tick judges anew */ } finally { ticking = false } },
    close() { closed = true; asking?.finish(false) },
  })
}

/** The production watch: the fixed times of this module, the real monotonic clock, one unref'd timer. The only production caller of createActivationWatch. @returns {{close:()=>void}} */
export function startActivationWatch({ admission, lifecycle, vm, status }) {
  const watch = createActivationWatch({ admission, lifecycle, vm, status, now: () => performance.now() })
  const timer = setInterval(() => watch.tick().catch(() => {}), TICK_MS); timer.unref?.()
  return Object.freeze({ close: () => { clearInterval(timer); watch.close() } })
}
