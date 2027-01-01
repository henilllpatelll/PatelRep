// Milestone 1 package 1, 5h part B-2 (doc 94 section 8) — THE WATCH of the worker supervisor: transports/supervisor/activation-watch.mjs stops the worker when this account gets no "active" answer for 150 seconds.
// First on small stand-ins with an injected clock and injected timers (every rule with its opposite), then the production factory with its fixed times, then the same rules on the REAL handlers over the inert
// worker (the custody journal, held and saved work, a joined stop, a stop that is not proven), then the pure judgement of the QEMU process and text checks of the wiring. Synthetic only: no VM, key or account.
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { readFileSync, readdirSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { isAcceptanceTask } from '../transports/acceptance-scope.mjs'
import { STOP_UNPROVEN, WATCH, createActivationWatch, startActivationWatch } from '../transports/supervisor/activation-watch.mjs'
import { createSupervisorHandlers } from '../transports/supervisor/supervisor-handlers.mjs'
import { processAbsent, qemuIdentity } from '../transports/supervisor/vm-backend.mjs'
import { inertWorker } from './support/inert-worker.mjs'

const V3 = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const flush = () => new Promise((r) => setImmediate(r))
let serial = 0; const newRec = () => Object.freeze({ id: ++serial })

/** the stand-ins: one rig = one watch over a held record, an admission that answers as told, a lifecycle with counters, a VM with a liveness that answers as told, a status log and injected timers */
function rig(o = {}) {
  const R = { t: 0, answer: 'refuse', rec: newRec(), boot: false, win: false, writes: 0, stopCalls: 0, stopTimes: [], stopResult: { verified: true }, stopThrows: false, stopGate: null, onStop: null, onAsk: null,
    liveness: { supervisor: true, qemu: true }, livenessThrows: false, recThrows: false, statuses: [], asks: [], measured: [], timers: [], late: [], statusThrows: false, statusThrowsOnNull: false, statusFalse: new Set(), statusCalls: [], recordCalls: 0, ...o }
  if (!('onStop' in o)) R.onStop = () => { if (R.stopResult.verified) R.rec = null }
  const vm = { async record() { R.recordCalls += 1; R.onRecord?.(R.recordCalls); if (R.recThrows) throw new Error('unreadable'); return R.rec }, async liveness(rec) { R.measured.push(rec); R.onMeasure?.(); if (R.livenessThrows) throw new Error('no measurement'); return R.liveness } }
  const lifecycle = { windowOpen: () => R.win, acceptanceWrites: () => R.writes, bootInProgress: () => R.boot,
    stop: () => { R.stopCalls += 1; R.stopTimes.push(R.t); const done = () => { R.onStop?.(); if (R.stopThrows) throw new Error('stop failed'); return { ok: true, body: { ...R.stopResult } } }
      if (R.stopGate) return R.stopGate.then(done); try { return Promise.resolve(done()) } catch (e) { return Promise.reject(e) } } }
  const admission = { check(port, op) { R.asks.push([port, op]); R.onAsk?.()
    switch (R.answer) { case 'null': return Promise.resolve(null); case 'refuse': return Promise.resolve('ACTIVATION.NOT_ACTIVE'); case 'undefined': return Promise.resolve(undefined); case 'reject': return Promise.reject(new Error('unavailable'))
      case 'sync': throw new Error('thrown at once'); case 'hang': return new Promise(() => {}); case 'late': return new Promise((resolve) => { R.late.push(resolve) }); default: throw new Error('rig') } } }
  const timers = { setTimeout(fn, ms) { const h = { fn, ms, off: false, unref() {} }; R.timers.push(h); return h }, clearTimeout(h) { h.off = true } }
  R.w = createActivationWatch({ admission, lifecycle, vm, now: () => R.t, status: (c) => { R.statusCalls.push(c); if (R.statusThrows || (R.statusThrowsOnNull && c === null)) throw new Error('status'); if (R.statusFalse.has(c)) return false; R.statuses.push(c) }, timers })
  // the timer calls tick() every 5 seconds: raw = ONE call at second s; begin = the same, not awaited; at = ticks every 5 seconds up to s (counted back from s, so the events stay at the seconds the test names), then the call at s
  R.last = null
  R.begin = (s) => { R.t = s * 1000; R.last = s; return R.w.tick() }
  R.raw = async (s) => { await R.begin(s) }
  R.at = async (s) => { if (R.last !== null) { const from = R.last; const mid = []; for (let x = s - 5; x > from; x -= 5) mid.unshift(x); for (const x of mid) await R.raw(x) } await R.raw(s) }
  R.run = async (...secs) => { for (const s of secs) await R.at(s) }
  return R
}

test('the question is the worker stop of this account, and the times are the constants of the module', () => {
  assert.deepEqual({ ...WATCH, retryMs: [...WATCH.retryMs] }, { tickMs: 5000, endedMs: 150_000, minRefusals: 3, questionMs: 15_000, stallMs: 10_000, retryMs: [5000, 10_000, 20_000, 40_000, 60_000] }); assert.equal(STOP_UNPROVEN, 'SUPERVISOR.STOP_UNPROVEN')
  return (async () => { const R = rig(); await R.at(0); assert.deepEqual(R.asks, [['worker_lifecycle', 'stop_worker']]) })()
})

test('150 seconds from the answer of the first refusal: 149 does not stop, 150 and 151 do', async () => {
  const a = rig(); await a.run(0, 75, 149); assert.equal(a.stopCalls, 0, '149 seconds'); await a.at(151); assert.deepEqual(a.stopTimes, [151_000])
  const b = rig(); await b.run(0, 75, 150); assert.deepEqual(b.stopTimes, [150_000], 'exactly 150 seconds')
  const c = rig(); await c.run(0, 5, 10, 15, 100, 145); assert.equal(c.stopCalls, 0)
})

test('at least 3 refusals: two refusals only do not stop, however long they are apart', async () => {
  const R = rig(); await R.at(0); R.win = true; await R.at(195); assert.equal(R.asks.length, 1, 'an open window asks nothing'); R.win = false; await R.at(200); assert.equal(R.asks.length, 2); assert.equal(R.stopCalls, 0, 'two refusals 200 seconds apart')
  await R.at(205); assert.deepEqual(R.stopTimes, [205_000], 'the third one')
})

test('an answer null breaks the count: the 150 seconds start anew with the next refusal', async () => {
  const R = rig(); await R.run(0, 100); R.answer = 'null'; await R.at(140); R.answer = 'refuse'; await R.run(145, 200, 294); assert.equal(R.stopCalls, 0, '149 seconds after the new first refusal'); await R.at(295); assert.deepEqual(R.stopTimes, [295_000])
  const S = rig(); await S.run(0, 75, 140); S.answer = 'refuse'; await S.at(151); assert.equal(S.stopCalls, 1, 'without the break the same ticks stop')
})

test('every answer but null is a refusal: a code, undefined, a rejection and a throw at once', async () => {
  for (const answer of ['refuse', 'undefined', 'reject', 'sync']) { const R = rig({ answer }); await R.run(0, 75, 149); assert.equal(R.stopCalls, 0, answer); await R.at(151); assert.equal(R.stopCalls, 1, answer) }
})

test('a question without an answer after 15 seconds is a refusal at the time it ran out, and a late answer is ignored', async () => {
  const R = rig({ answer: 'hang' }); const p = R.begin(0); await flush(); assert.equal(R.timers.length, 1); assert.equal(R.timers[0].ms, 15_000); await R.raw(5); await R.raw(10); assert.equal(R.asks.length, 1, 'the calls of tick() that find a tick running ask nothing')
  R.t = 15_000; R.timers[0].fn(); await p; assert.equal(R.asks.length, 1, 'ticks that return at once are no stall: the answer that ran out at 15 s counts'); R.answer = 'refuse'; await R.run(70, 140, 150, 164); assert.equal(R.stopCalls, 0, 'the first refusal is the time of its answer (15 s), not the time the question began'); await R.at(166); assert.deepEqual(R.stopTimes, [166_000])
  const L = rig({ answer: 'late' }); const q = L.begin(0); await flush(); await L.raw(5); await L.raw(10); L.t = 15_000; L.timers[0].fn(); await q; L.late[0](null); await flush()
  L.answer = 'refuse'; await L.run(70, 140, 164); L.late[0] = null; assert.equal(L.stopCalls, 0); await L.at(166); assert.equal(L.stopCalls, 1, 'the late null did not break the count')
  const K = rig({ answer: 'late' }); const k = K.begin(0); await flush(); K.late[0](null); await k; assert.equal(K.timers[0].off, true, 'an answer in time clears its timer'); K.answer = 'refuse'; await K.run(10, 80); assert.equal(K.stopCalls, 0, 'an answer null in time breaks the count')
})

test('one tick at a time: a tick that runs holds back the next one', async () => {
  const R = rig({ answer: 'hang' }); R.t = 0; const a = R.w.tick(); const b = R.w.tick(); await b; await flush(); assert.equal(R.asks.length, 1); R.timers[0].fn(); await a
})

test('nothing held: nothing is asked and nothing stops; held again after the record was gone starts the count anew', async () => {
  const R = rig({ rec: null }); for (let s = 0; s <= 400; s += 20) await R.at(s); assert.equal(R.asks.length, 0); assert.equal(R.stopCalls, 0); assert.deepEqual(R.statuses, [])
  const S = rig(); await S.run(0, 100); const before = S.asks.length; S.rec = null; await S.at(120); assert.equal(S.asks.length, before, 'nothing is asked while nothing is held'); S.rec = newRec(); await S.run(125, 200, 274); assert.equal(S.stopCalls, 0, 'forgotten while nothing was held'); await S.at(276); assert.deepEqual(S.stopTimes, [276_000])
  const T = rig(); await T.run(0, 100); const same = T.rec; T.rec = null; await T.at(120); T.rec = same; await T.run(125, 200, 274); assert.equal(T.stopCalls, 0, 'what was counted before the record was gone is forgotten, also for the same record object'); await T.at(276); assert.equal(T.stopCalls, 1)
  const U = rig({ stopResult: { verified: false }, onStop: null }); await U.run(0, 75, 151); U.rec = null; await U.at(156); assert.deepEqual(U.statuses, [STOP_UNPROVEN, null], 'a pending stop is forgotten when nothing is held'); assert.equal(U.stopCalls, 1)
})

test('a record() that throws counts as held', async () => {
  const R = rig({ recThrows: true }); await R.run(0, 75, 149); assert.equal(R.stopCalls, 0); await R.at(151); assert.equal(R.stopCalls, 1); assert.ok(R.asks.length >= 3)
})

test('acceptance window and writes: an open window asks nothing and forgets nothing; a write that ran forgets the refusals, also one that ran between two ticks; a window without a write (a replay) forgets nothing; a write during the last question = no stop; closed and no write = the rules above', async () => {
  const a = rig({ win: true }); for (let s = 0; s <= 300; s += 30) await a.at(s); assert.equal(a.asks.length, 0, 'an open window asks nothing'); assert.equal(a.stopCalls, 0)
  a.win = false; await a.run(300, 375, 449); assert.equal(a.stopCalls, 0, 'the count starts when the window is closed'); await a.at(451); assert.deepEqual(a.stopTimes, [451_000])
  const b = rig(); await b.run(0, 100); b.writes += 1; const n = b.asks.length; await b.at(105); assert.equal(b.asks.length, n, 'a write that ran since the last tick (the window is closed again): nothing is asked in that tick'); await b.run(110, 200, 259); assert.equal(b.stopCalls, 0, 'the refusals were forgotten'); await b.at(260); assert.deepEqual(b.stopTimes, [260_000], '150 seconds from the first refusal after it')
  const d = rig(); await d.run(0, 75); d.win = true; await d.run(80, 100); assert.equal(d.asks.length, 16, 'an open window asks nothing'); d.win = false; await d.run(105, 145, 149); assert.equal(d.stopCalls, 0); await d.at(150); assert.deepEqual(d.stopTimes, [150_000], 'a window that was open and closed without a write forgets nothing')
  const f = rig(); await f.run(0, 75); f.win = true; await f.run(80, 300); assert.equal(f.stopCalls, 0, 'nothing is done while the window is open'); const asked = f.asks.length; f.win = false; await f.at(305); assert.equal(f.asks.length, asked + 1); assert.deepEqual(f.stopTimes, [305_000], 'a long window without a write keeps what was counted before it')
  const e = rig({ win: true }); await e.run(0, 75); e.writes += 1; await e.run(80, 200); assert.equal(e.asks.length, 0, 'a write that runs for minutes: nothing is asked'); await e.run(290, 300); e.win = false; await e.run(305, 340, 454); assert.equal(e.stopCalls, 0); await e.at(455); assert.deepEqual(e.stopTimes, [455_000], '150 seconds from the end of the write')
  const g = rig({ win: true }); await g.at(0); g.writes += 1; await g.at(5); g.writes += 1; await g.at(10); g.win = false; await g.run(15, 100, 164); assert.equal(g.stopCalls, 0, 'forgotten at the tick that saw the write: the first refusal is at 15'); await g.at(165); assert.equal(g.stopCalls, 1)
  const c = rig(); await c.run(0, 75, 146); c.onAsk = () => { c.win = true; c.writes += 1 }; await c.at(151); assert.equal(c.stopCalls, 0, 'a write that ran while the last question ran: judged again in the step of the stop'); c.onAsk = null; c.win = false
  await c.at(155); await c.run(160, 240, 309); assert.equal(c.stopCalls, 0); await c.at(311); assert.deepEqual(c.stopTimes, [311_000])
})

test('another record object starts the count anew', async () => {
  const R = rig(); await R.run(0, 70, 140); R.rec = newRec(); await R.run(145, 220, 294); assert.equal(R.stopCalls, 0); await R.at(295); assert.deepEqual(R.stopTimes, [295_000])
})

test('a boot in its critical section is held (counted for what is there); the VM the boot admits starts the count anew', async () => {
  const a = rig({ rec: null, boot: true }); await a.run(0, 75, 149); assert.equal(a.stopCalls, 0); await a.at(151); assert.equal(a.stopCalls, 1, 'a boot alone holds the worker')
  const b = rig({ rec: null, boot: true }); await b.run(0, 70); b.boot = false; b.rec = newRec(); await b.run(75, 145, 200, 224); assert.equal(b.stopCalls, 0); await b.at(226); assert.deepEqual(b.stopTimes, [226_000], 'the VM the boot admitted: its own 150 seconds from the first refusal at 75')
})

test('a stop that is verified is done: no status, no pending stop, nothing asked afterwards', async () => {
  const R = rig(); await R.run(0, 75, 151); assert.equal(R.stopCalls, 1); const asked = R.asks.length; await R.run(156, 300, 600); assert.equal(R.asks.length, asked); assert.equal(R.stopCalls, 1); assert.deepEqual(R.statuses, [])
})

test('a stop that answers verified is done even while a record still stands: nothing is pending, no status, no new try', async () => {
  const R = rig({ stopResult: { verified: true }, onStop: null }); await R.run(0, 75, 151); assert.equal(R.stopCalls, 1); assert.deepEqual(R.statuses, []); await R.run(156, 160); assert.equal(R.measured.length, 0); assert.equal(R.stopCalls, 1)
})

test('a stop that is not verified is pending: the status code, and a new try after a measurement; both exactly false = measured gone, done', async () => {
  const R = rig({ stopResult: { verified: false }, onStop: null }); await R.run(0, 75, 151); assert.equal(R.stopCalls, 1); assert.deepEqual(R.statuses, [STOP_UNPROVEN]); const asked = R.asks.length
  await R.at(155); assert.equal(R.measured.length, 0, 'the next try is after 5 seconds'); R.liveness = { supervisor: false, qemu: false }; await R.at(156)
  assert.equal(R.measured.length, 1); assert.equal(R.stopCalls, 1, 'measured gone: no new stop'); assert.deepEqual(R.statuses, [STOP_UNPROVEN, null])
  await R.run(200, 400, 800); assert.equal(R.asks.length, asked, 'the record that was measured gone is not held'); assert.equal(R.stopCalls, 1)
  R.rec = newRec(); R.liveness = { supervisor: true, qemu: true }; await R.run(805, 880, 954); assert.equal(R.stopCalls, 1); await R.at(956); assert.equal(R.stopCalls, 2, 'a new VM is held again and counted anew')
})

test('only both exactly false is gone: a null, a throw, no answer or one half false is not, and the stop is tried again', async () => {
  for (const [name, set] of [['qemu null', (R) => { R.liveness = { supervisor: false, qemu: null } }], ['supervisor null', (R) => { R.liveness = { supervisor: null, qemu: false } }], ['supervisor alive', (R) => { R.liveness = { supervisor: true, qemu: false } }],
    ['qemu alive', (R) => { R.liveness = { supervisor: false, qemu: true } }], ['no answer', (R) => { R.liveness = null }], ['a throw', (R) => { R.livenessThrows = true }], ['empty', (R) => { R.liveness = {} }]]) {
    const R = rig({ stopResult: { verified: false }, onStop: null }); set(R); await R.run(0, 75, 151, 156); assert.equal(R.stopCalls, 2, name); assert.deepEqual(R.statuses, [STOP_UNPROVEN], name)
  }
})

test('the times of the new tries: 5, 10, 20, 40, 60, 60 seconds, each one after a measurement; the status is written once', async () => {
  const R = rig({ stopResult: { verified: false }, onStop: null, liveness: { supervisor: false, qemu: null } }); await R.run(0, 75, 151); for (let s = 152; s <= 420; s += 1) await R.at(s)
  assert.deepEqual(R.stopTimes, [151, 156, 166, 186, 226, 286, 346, 406].map((s) => s * 1000)); assert.equal(R.measured.length, 7); assert.deepEqual(R.statuses, [STOP_UNPROVEN], 'only on a change')
  R.liveness = { supervisor: false, qemu: false }; await R.at(466); assert.deepEqual(R.statuses, [STOP_UNPROVEN, null])
})

test('a stop that throws: with the record gone nothing is held (done, no pending); with the record still there it is pending', async () => {
  const a = rig({ stopThrows: true, onStop: null }); a.onStop = () => { a.rec = null }; await a.run(0, 75, 151); assert.equal(a.stopCalls, 1); assert.deepEqual(a.statuses, []); await a.run(156, 300); assert.equal(a.stopCalls, 1)
  const b = rig({ stopThrows: true, onStop: null }); await b.run(0, 75, 151); assert.deepEqual(b.statuses, [STOP_UNPROVEN]); await b.at(156); assert.equal(b.stopCalls, 2)
})

test('a stop that is not verified and a record that cannot be read afterwards is pending for the record object it was decided for: the same object later is measured, another one ends it', async () => {
  const a = rig({ stopResult: { verified: false }, onStop: null }); a.onStop = () => { a.recThrows = true }; const decided = a.rec; await a.run(0, 75, 151); assert.deepEqual(a.statuses, [STOP_UNPROVEN]); a.recThrows = false; a.liveness = { supervisor: false, qemu: false }; await a.at(156)
  assert.deepEqual(a.statuses, [STOP_UNPROVEN, null], 'the same VM, measured gone'); assert.deepEqual(a.measured, [decided])
  const b = rig({ stopResult: { verified: false }, onStop: null }); b.onStop = () => { b.recThrows = true }; await b.run(0, 75, 151); b.recThrows = false; b.rec = newRec(); await b.at(156)
  assert.deepEqual(b.statuses, [STOP_UNPROVEN, null], 'another record object is another VM: forgotten'); assert.equal(b.stopCalls, 1); assert.equal(b.measured.length, 0); await b.run(230, 300); assert.equal(b.stopCalls, 1); await b.at(307); assert.equal(b.stopCalls, 2, 'its own 150 seconds')
  const D = rig({ stopResult: { verified: false }, onStop: null }); await D.run(0, 75, 151); D.onStop = () => { D.recThrows = true }; await D.at(156); assert.equal(D.stopCalls, 2, 'the new try')
  D.recThrows = false; await D.at(166); assert.equal(D.stopCalls, 3, 'unreadable after the new try: still pending for the object it was decided for, measured, not gone, stopped again'); assert.deepEqual(D.statuses, [STOP_UNPROVEN])
})

test('a stop that was decided for no record object stays pending only while the record cannot be read: the first record object, boot or null ends it, and it is never bound to a record read later', async () => {
  const mk = () => rig({ recThrows: true, stopResult: { verified: false }, onStop: null })
  const a = mk(); await a.run(0, 75, 151); assert.equal(a.stopCalls, 1); assert.deepEqual(a.statuses, [STOP_UNPROVEN]); await a.at(156); assert.equal(a.stopCalls, 2, 'still unreadable: goes on'); assert.equal(a.measured.length, 0, 'nothing to measure')
  a.recThrows = false; await a.at(166); assert.deepEqual(a.statuses, [STOP_UNPROVEN, null], 'the first record object ends it'); assert.equal(a.stopCalls, 2, 'and it is not stopped for being a record read later'); assert.equal(a.measured.length, 0)
  await a.run(240, 310); assert.equal(a.stopCalls, 2); await a.at(311); assert.equal(a.stopCalls, 3, 'counted anew from the first refusal (the tick at 161 was the first one to read a record object)')
  const b = mk(); await b.run(0, 75, 151); b.recThrows = false; b.rec = null; await b.at(156); assert.deepEqual(b.statuses, [STOP_UNPROVEN, null], 'null ends it'); assert.equal(b.stopCalls, 1)
  const c = mk(); await c.run(0, 75, 151); c.recThrows = false; c.rec = null; c.boot = true; await c.at(156); assert.deepEqual(c.statuses, [STOP_UNPROVEN, null], 'a boot ends it'); assert.equal(c.stopCalls, 1)
})

test('after a stop that is not verified, no record is done also while a boot runs now; the VM that boot admits has its own count', async () => {
  const R = rig({ stopResult: { verified: false }, onStop: null }); R.onStop = () => { R.rec = null; R.boot = true }; await R.run(0, 75, 151); assert.equal(R.stopCalls, 1); assert.deepEqual(R.statuses, [], 'nothing is held that this stop could still end')
  R.boot = false; R.rec = newRec(); await R.run(156, 230, 300); assert.equal(R.stopCalls, 1); await R.at(307); assert.equal(R.stopCalls, 2, 'its own 150 seconds')
  const O = rig({ stopResult: { verified: false }, onStop: null }); const older = O.rec; let boomed; O.onStop = () => { boomed = O.rec = newRec() }; await O.run(0, 75, 151); assert.equal(O.stopCalls, 1); assert.deepEqual(O.statuses, [STOP_UNPROVEN], 'decided for one object while a boot replaced it by another: pending for the object read after the stop')
  assert.notEqual(older, boomed); O.liveness = { supervisor: false, qemu: false }; await O.at(156); assert.deepEqual(O.measured, [boomed], 'the next try measures the object read after the stop'); assert.deepEqual(O.statuses, [STOP_UNPROVEN, null])
  const B = rig({ rec: null, boot: true, stopResult: { verified: false }, onStop: null }); let admitted; B.onStop = () => { admitted = B.rec = newRec(); B.boot = false }; await B.run(0, 75, 151); assert.equal(B.stopCalls, 1)
  assert.deepEqual(B.statuses, [STOP_UNPROVEN], 'decided for a boot: the stop ended the VM that boot started, pending for it'); B.liveness = { supervisor: false, qemu: false }; await B.at(156); assert.deepEqual(B.measured, [admitted]); assert.deepEqual(B.statuses, [STOP_UNPROVEN, null])
  const N = rig({ stopResult: { verified: false }, onStop: null }); N.onStop = () => { N.rec = newRec(); N.boot = true }; await N.run(0, 75, 151); assert.deepEqual(N.statuses, [], 'a record object but a boot in its critical section now: done, the boot starts another VM')
})

test('a boot in its critical section forgets a pending stop, even with the old record object still answered and no measurement: no second stop, no stop of the new VM', async () => {
  const R = rig({ stopResult: { verified: false }, onStop: null, liveness: null }); await R.run(0, 75, 151); assert.deepEqual(R.statuses, [STOP_UNPROVEN]); R.boot = true; await R.at(156)
  assert.equal(R.stopCalls, 1); assert.deepEqual(R.statuses, [STOP_UNPROVEN, null]); assert.equal(R.measured.length, 0, 'judged at the start of the pending step')
  R.boot = false; R.rec = newRec(); await R.run(160, 300); assert.equal(R.stopCalls, 1); await R.at(311); assert.equal(R.stopCalls, 2, 'the VM of the boot has its own 150 seconds')
  const S = rig({ stopResult: { verified: false }, onStop: null, liveness: null }); await S.run(0, 75, 151); S.onMeasure = () => { S.boot = true }; await S.at(156)
  assert.equal(S.stopCalls, 1, 'a boot that began while the VM was measured: judged again in the step of the stop'); assert.deepEqual(S.statuses, [STOP_UNPROVEN, null])
})

test('a status that is not written (the answer false or a throw) counts as not shown and is written again; no answer counts as written', async () => {
  const R = rig({ stopResult: { verified: false }, onStop: null }); R.statusFalse.add(STOP_UNPROVEN); await R.run(0, 75, 151); assert.deepEqual(R.statuses, []); assert.deepEqual(R.statusCalls, [STOP_UNPROVEN])
  await R.at(152); assert.deepEqual(R.statusCalls, [STOP_UNPROVEN, STOP_UNPROVEN], 'written again at the next tick'); R.statusFalse.clear(); await R.at(153); assert.deepEqual(R.statuses, [STOP_UNPROVEN]); await R.run(154, 155); assert.deepEqual(R.statusCalls, [STOP_UNPROVEN, STOP_UNPROVEN, STOP_UNPROVEN], 'written, so not again')
  R.statusFalse.add(null); R.liveness = { supervisor: false, qemu: false }; await R.at(156); assert.deepEqual(R.statuses, [STOP_UNPROVEN]); const tries = R.statusCalls.length; await R.at(157); assert.equal(R.statusCalls.length, tries + 1, 'null is written again at the next tick with nothing held')
  R.statusFalse.clear(); await R.at(158); assert.deepEqual(R.statuses, [STOP_UNPROVEN, null]); await R.run(159, 160); assert.deepEqual(R.statusCalls.slice(-1), [null]); assert.equal(R.statusCalls.filter((c) => c === null).length, 3)
  const U = rig({ stopResult: { verified: false }, onStop: null, liveness: null }); await U.run(0, 75, 151); U.boot = true; U.statusFalse.add(null); await U.at(156); assert.deepEqual(U.statuses, [STOP_UNPROVEN], 'forgotten, but null could not be written')
  U.boot = false; U.statusFalse.clear(); await U.at(157); assert.deepEqual(U.statuses, [STOP_UNPROVEN, null], 'written at the next tick even with a record held')
  const T = rig({ stopResult: { verified: false }, onStop: null, statusThrows: true }); await T.run(0, 75, 151); await T.at(152); assert.deepEqual(T.statuses, []); assert.ok(T.statusCalls.length >= 2, 'a throw is written again too')
})

test('a pending stop goes on when the record is active again: nothing is asked, the VM is measured and stopped again', async () => {
  const R = rig({ stopResult: { verified: false }, onStop: null }); await R.run(0, 75, 151); const asked = R.asks.length; R.answer = 'null'; await R.at(156); assert.equal(R.asks.length, asked, 'nothing is asked while a stop is pending'); assert.equal(R.stopCalls, 2)
})

test('a pending stop belongs to its record object: a VM started later is never touched and starts its own count', async () => {
  const R = rig({ stopResult: { verified: false }, onStop: null }); await R.run(0, 75, 151); const old = R.rec; R.rec = newRec(); await R.at(156); assert.equal(R.stopCalls, 1, 'no new stop for the new record'); assert.deepEqual(R.statuses, [STOP_UNPROVEN, null])
  assert.ok(!R.measured.includes(old) || R.measured.length === 0, 'the old record is not measured again'); await R.run(230, 300); assert.equal(R.stopCalls, 1); await R.at(307); assert.equal(R.stopCalls, 2, 'its own 150 seconds')
})

test('a late answer of an earlier question does not end the question that runs now', async () => {
  const R = rig({ answer: 'late' }); const a = R.begin(0); await flush(); await R.raw(5); await R.raw(10); R.t = 15_000; R.timers[0].fn(); await a
  const b = R.begin(20); await flush(); assert.equal(R.asks.length, 2); R.late[0](null); await flush(); assert.equal(R.timers[1].off, false, 'the running question keeps its timer')
  R.w.close(); const ended = await Promise.race([b.then(() => 'ended'), flush().then(() => 'hung')]); assert.equal(ended, 'ended', 'the running question was still the watch\'s to end')
})

test('judged again in the step of the stop: a VM that changed during the last question, a window that opens or a VM that changes while a pending stop is measured: no stop', async () => {
  const a = rig(); await a.run(0, 75, 146); a.onAsk = () => { a.rec = newRec() }; await a.at(151); assert.equal(a.stopCalls, 0, 'another VM since the question began'); a.onAsk = null
  const b = rig({ stopResult: { verified: false }, onStop: null }); await b.run(0, 75, 151); b.onMeasure = () => { b.win = true; b.writes += 1 }; await b.at(156); assert.equal(b.stopCalls, 1, 'a window opened and a write run while the VM was measured'); b.onMeasure = null; b.win = false
  const c = rig({ stopResult: { verified: false }, onStop: null }); await c.run(0, 75, 151); c.onMeasure = () => { c.rec = newRec() }; await c.at(156); assert.equal(c.stopCalls, 1, 'another VM while the old one was measured'); assert.deepEqual(c.statuses, [STOP_UNPROVEN, null])
})

test('an open window holds a pending stop back without forgetting it', async () => {
  const R = rig({ stopResult: { verified: false }, onStop: null }); await R.run(0, 75, 151); R.win = true; await R.run(156, 200, 400); assert.equal(R.stopCalls, 1); assert.deepEqual(R.statuses, [STOP_UNPROVEN]); assert.equal(R.measured.length, 0)
  R.win = false; await R.at(410); assert.equal(R.stopCalls, 2, 'the window closed: the pending stop goes on')
})

test('a status that throws changes nothing, and none is written after close', async () => {
  const R = rig({ stopResult: { verified: false }, onStop: null, statusThrows: true }); await R.run(0, 75, 151); assert.equal(R.stopCalls, 1); await R.at(156); assert.equal(R.stopCalls, 2, 'the watch goes on')
  const S = rig({ stopResult: { verified: false }, onStop: null }); await S.run(0, 75, 151); S.w.close(); S.liveness = { supervisor: false, qemu: false }; await S.run(156, 200); assert.deepEqual(S.statuses, [STOP_UNPROVEN]); assert.equal(S.measured.length, 0, 'a closed watch measures nothing')
})

test('a status that throws at the end of a pending stop does not end the tick', async () => {
  const R = rig({ stopResult: { verified: false }, onStop: null, statusThrowsOnNull: true }); await R.run(0, 75, 151); assert.deepEqual(R.statuses, [STOP_UNPROVEN]); R.rec = newRec(); const asked = R.asks.length; await R.at(156)
  assert.equal(R.asks.length, asked + 1, 'the tick went on after the status that threw')
})

test('close during a running question: the tick ends at once, nothing stops, nothing is written, a late answer is ignored', async () => {
  const R = rig(); await R.run(0, 75, 146); R.answer = 'late'; const before = R.asks.length; const p = R.begin(151); await flush(); R.w.close(); assert.equal(await Promise.race([p.then(() => 'ended'), flush().then(() => 'hung')]), 'ended', 'the running question is ended by close'); assert.equal(R.stopCalls, 0); R.late.at(-1)(null); await flush(); const read = R.recordCalls; await R.at(200); assert.equal(R.asks.length, before + 1, 'a closed watch asks nothing'); assert.equal(R.recordCalls, read, 'and reads nothing'); assert.deepEqual(R.statuses, [])
})

test('close during a running stop: the stop is not awaited, and its answer writes nothing and starts nothing', async () => {
  let release; const gate = new Promise((r) => { release = r }); const R = rig({ stopResult: { verified: false }, onStop: null, stopGate: gate }); await R.run(0, 75, 146); const p = R.begin(151); await flush(); await flush(); assert.equal(R.stopCalls, 1)
  R.w.close(); release(); await p; await flush(); assert.deepEqual(R.statuses, []); await R.run(156, 400); assert.equal(R.stopCalls, 1)
})

// ---- a stall: more than 10 seconds between two calls of tick() (a long pause of the process or a blocked event loop)
test('a stall forgets the refusals: a gap of more than 10 s starts the count anew, exactly 10 s and 9 s do not', async () => {
  const a = rig(); await a.run(0, 75, 140); await a.raw(151); assert.equal(a.stopCalls, 0, 'a gap of 11 seconds: the refusals are forgotten, this answer is the first one'); await a.run(160, 300); assert.equal(a.stopCalls, 0); await a.at(301); assert.deepEqual(a.stopTimes, [301_000], '150 seconds from the first refusal after the stall')
  const b = rig(); await b.run(0, 75, 140); await b.raw(150); assert.deepEqual(b.stopTimes, [150_000], 'a gap of exactly 10 seconds is no stall')
  const c = rig(); await c.run(0, 75, 140); await c.raw(149); assert.equal(c.stopCalls, 0); await c.raw(151); assert.deepEqual(c.stopTimes, [151_000], 'a gap of 9 seconds goes on')
  const d = rig(); await d.run(0, 75, 140); await d.raw(1000); assert.equal(d.stopCalls, 0, 'a long pause'); await d.run(1005, 1100); assert.equal(d.stopCalls, 0)
  const e = rig(); await e.raw(11); await e.run(16, 160); assert.equal(e.stopCalls, 0, 'the first call 11 s after the creation is a stall, and the first answer after it counts'); await e.at(161); assert.deepEqual(e.stopTimes, [161_000])
})

test('a refusal that arrives in a stall is not counted, in either order of the timers; blocks with an active record never stop the VM', async () => {
  // order 1: the overdue interval is called first (its tick() returns at once and notes the gap), then the timer of the question that ran out
  const a = rig(); await a.run(0, 75, 146); a.answer = 'hang'; const pa = a.begin(151); await flush(); a.t = 211_000; a.last = 211; const early = a.w.tick(); a.timers.at(-1).fn(); await pa; await early
  assert.equal(a.stopCalls, 0, 'refused after a block of 60 s: not counted'); a.answer = 'refuse'; await a.run(215, 300); assert.equal(a.stopCalls, 0, 'and the count started anew'); await a.at(365); assert.deepEqual(a.stopTimes, [365_000])
  // order 2: the timer of the question first (the last call of tick() is then 60 s old), then the interval
  const b = rig(); await b.run(0, 75, 146); b.answer = 'hang'; const pb = b.begin(151); await flush(); b.t = 211_000; b.last = 211; b.timers.at(-1).fn(); await pb; b.answer = 'refuse'; await b.w.tick()
  assert.equal(b.stopCalls, 0, 'refused at an answer that came 60 s after the last call of tick(): not counted'); await b.run(216, 300, 360); assert.equal(b.stopCalls, 0); await b.at(361); assert.deepEqual(b.stopTimes, [361_000], 'counted from the tick after the block')
  // an answer of the store after a block: the interval ran first, so the last call is fresh, but a stall began while the question ran
  const c = rig(); await c.run(0, 75, 146); c.answer = 'late'; const pc = c.begin(151); await flush(); c.t = 211_000; c.last = 211; const t2 = c.w.tick(); c.late.at(-1)('ACTIVATION.NOT_ACTIVE'); await pc; await t2
  assert.equal(c.stopCalls, 0, 'a stall began while the question ran: its refusal is not counted')
  // the same with nothing counted before: the first answer arrives in the stall (the interval first, so the last call is fresh) and is not the first refusal
  const h = rig({ answer: 'hang' }); const ph = h.begin(0); await flush(); h.t = 60_000; h.last = 60; const early2 = h.w.tick(); h.timers.at(-1).fn(); await ph; await early2
  h.answer = 'refuse'; await h.run(65, 150, 210); assert.equal(h.stopCalls, 0, 'the answer of the stall did not start the count'); await h.at(215); assert.deepEqual(h.stopTimes, [215_000], '150 seconds from the first refusal after it')
  // three blocks of 80 s: the questions run out each time (the record is active, the loop was blocked); three answers over more than 150 s, and no stop
  const e = rig({ answer: 'hang' }); let t = 0; for (let i = 0; i < 3; i += 1) { const p = e.begin(t); await flush(); e.t = (t + 80) * 1000; e.last = t + 80; const q = e.w.tick(); e.timers.at(-1).fn(); await p; await q; t += 85 }
  assert.equal(e.asks.length, 3); assert.equal(e.stopCalls, 0, 'three blocks with an active record')
  // the opposite: the same questions, none of them blocked (the calls of tick() come every 5 s while a question runs): the count reaches 150 s and stops
  const f = rig({ answer: 'hang' }); for (let i = 0; i < 10 && f.stopCalls === 0; i += 1) { const p = f.begin(20 * i); await flush(); await f.raw(20 * i + 5); await f.raw(20 * i + 10); f.t = (20 * i + 15) * 1000; f.timers.at(-1).fn(); await p }
  assert.equal(f.stopCalls, 1, 'the same questions without a block')
})

test('the step of the stop judges the stall again: a pause after the last answer, before the stop, is no stop', async () => {
  const R = rig(); await R.run(0, 75, 146); const n0 = R.recordCalls
  R.onRecord = (n) => { if (n === n0 + 2) R.t += 60_000 } // the second read of the record of this tick is the last await before the stop; the clock jumps there while no tick() is called
  await R.begin(151); assert.equal(R.stopCalls, 0, 'the last call of tick() is 60 s old in the step of the stop'); assert.equal(R.recordCalls, n0 + 2)
  const S = rig(); await S.run(0, 75, 146); await S.begin(151); assert.equal(S.stopCalls, 1, 'without the pause the same tick stops')
  const U = rig(); await U.run(0, 75, 146); const m0 = U.recordCalls
  U.onRecord = (n) => { if (n === m0 + 2) { U.t += 60_000; void U.w.tick() } } // a call of tick() that returns at once notes the gap: the last call is fresh again, but a stall was seen
  await U.begin(151); assert.equal(U.stopCalls, 0, 'a stall seen since the answer: no stop although the last call of tick() is fresh')
})

test('an answer exactly 10 s after the last call of tick() is no stall and counts; 10 s and a millisecond is a stall', async () => {
  const mk = async (ms) => { const g = rig({ answer: 'hang' }); const p = g.begin(0); await flush(); await g.raw(5); g.t = 5_000 + ms; g.timers.at(-1).fn(); await p; g.answer = 'refuse'; g.win = true; await g.raw(15); await g.run(20, 190); g.win = false; await g.at(195); await g.at(200); return g }
  const a = await mk(10_000); assert.equal(a.stopCalls, 1, 'the answer after exactly 10 s counted: three refusals at 200 s'); const b = await mk(10_001); assert.equal(b.stopCalls, 0, 'the answer after 10 s and a millisecond did not count: two refusals at 200 s')
})

test('a pending stop is not touched by a stall: it goes on after one', async () => {
  const R = rig({ stopResult: { verified: false }, onStop: null }); await R.run(0, 75, 151); assert.equal(R.stopCalls, 1); await R.raw(300); assert.equal(R.stopCalls, 2, 'a gap of 150 s: the new try is made'); assert.deepEqual(R.statuses, [STOP_UNPROVEN])
  R.liveness = { supervisor: false, qemu: false }; await R.raw(400); assert.deepEqual(R.statuses, [STOP_UNPROVEN, null])
})

test('processAbsent: only the answer ESRCH of the system proves that no process has the pid; nothing is signalled for a pid that is no number above 0', () => {
  const calls = []; const fail = (code) => (pid, sig) => { calls.push([pid, sig]); const e = new Error(code); e.code = code; throw e }
  assert.equal(processAbsent(4321, fail('ESRCH')), true); assert.deepEqual(calls.at(-1), [4321, 0], 'signal 0: nothing is sent')
  for (const code of ['EPERM', 'EINVAL', 'EACCES', undefined]) assert.equal(processAbsent(4321, fail(code)), false, String(code))
  assert.equal(processAbsent(4321, () => true), false, 'success: a process exists'); assert.equal(processAbsent(4321, () => { throw 'ESRCH' }), false, 'a thrown string is no answer')
  const n = calls.length; for (const pid of [0, -1, -4321, 1.5, NaN, Infinity, '4321', null, undefined, 2 ** 53]) assert.equal(processAbsent(pid, fail('ESRCH')), false, String(pid)); assert.equal(calls.length, n, 'never signalled')
  assert.equal(processAbsent(2 ** 30, (pid, sig) => { assert.equal(sig, 0); const e = new Error('x'); e.code = 'ESRCH'; throw e }), true)
})

test('processAbsent with the real process.kill (nothing injected): this process and a running child are not absent, the same child after its close event is', async () => {
  assert.equal(processAbsent(process.pid), false, 'this process')
  const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore', windowsHide: true })
  try {
    await new Promise((resolve, reject) => { child.once('spawn', resolve); child.once('error', reject) })
    assert.equal(processAbsent(child.pid), false, 'a child that runs')
    const closed = new Promise((resolve) => child.once('close', resolve)); child.kill(); await closed
    assert.equal(processAbsent(child.pid), true, 'the same child after its close event')
  } finally { child.kill() }
})

test('the production factory: a 5 s unref\'d interval, the real monotonic clock, the 15 s question and the 150 s bound, closed with the interval', async () => {
  const realSI = globalThis.setInterval; const realCI = globalThis.clearInterval; const realST = globalThis.setTimeout; let T = 0; let timer = null; const seen = []
  const R = rig({ answer: 'refuse' })
  const parts = { admission: { check: (p, o) => { R.asks.push([p, o]); return Promise.resolve(R.answer === 'null' ? null : 'ACTIVATION.NOT_ACTIVE') } }, lifecycle: { windowOpen: () => false, acceptanceWrites: () => 0, bootInProgress: () => false, stop: () => { R.stopTimes.push(T); R.rec = null; return Promise.resolve({ ok: true, body: { verified: true } }) } },
    vm: { record: async () => R.rec, liveness: async () => ({ supervisor: true, qemu: true }) }, status: (c) => R.statuses.push(c) }
  let handle
  try {
    Object.defineProperty(performance, 'now', { value: () => T, configurable: true, writable: true })
    globalThis.setInterval = (fn, ms) => { timer = { fn, ms, unref: false, cleared: false }; return { unref() { timer.unref = true } } }; globalThis.clearInterval = () => { timer.cleared = true }
    handle = startActivationWatch(parts)
  } finally { globalThis.setInterval = realSI; globalThis.clearInterval = realCI }
  try {
    assert.equal(timer.ms, 5000); assert.equal(timer.unref, true); assert.equal(typeof handle.close, 'function'); assert.deepEqual(Object.keys(handle), ['close'])
    let last = null; const go = async (s) => { if (last !== null) for (const x of Array.from({ length: Math.max(0, Math.ceil((s - last) / 5) - 1) }, (_, i) => s - 5 * (i + 1)).reverse()) { T = x * 1000; await timer.fn() } T = s * 1000; last = s; await timer.fn() } // every 5 seconds, as the interval calls it
    for (const s of [0, 75, 149]) await go(s)
    assert.equal(R.stopTimes.length, 0, '149 s'); await go(151); assert.deepEqual(R.stopTimes, [151_000])
    globalThis.setTimeout = (fn, ms, ...a) => { seen.push(ms); return realST(fn, ms === 15_000 ? 1 : ms, ...a) }
    R.rec = newRec(); parts.admission.check = () => new Promise(() => {}); await go(196); try { await go(200) } finally { globalThis.setTimeout = realST } assert.ok(seen.includes(15_000), 'a question that is not answered runs out after 15 s')
  } finally { globalThis.clearInterval = (() => { timer.cleared = true }); handle.close(); globalThis.clearInterval = realCI; delete performance.now }
  assert.equal(timer.cleared, true); assert.equal(typeof performance.now(), 'number')
})

// ---- the same rules on the REAL handlers over the inert worker
const fixtures = []; after(() => { for (const f of fixtures) f.close() })
const ctrl = () => ({ signal: new AbortController().signal, generation: 1 })
const acc = () => ({ signal: new AbortController().signal, generation: 1_000_000, acceptance: Object.freeze({ grant_id: 'g1', gate: 'G-TEST' }) })
const TASK = 'task-prod-1'; const ACC_TASK = 'dh3-acceptance-0123abcd'
async function world({ task = TASK, boot = true } = {}) {
  const f = inertWorker(); fixtures.push(f); const c = f.custody()
  const h = createSupervisorHandlers({ authority: f.authority, backend: f.backend, testPlan: { units: { u: { argv: [process.execPath, '--version'], cwd: '.', timeout_ms: 60_000 } } }, custody: c })
  const W = { f, c, h, hs: h.worker_supervisor, t: 0, answer: 'refuse', statuses: [], stops: 0, gate: null }
  const origStop = f.backend.vm.stop; f.backend.vm.stop = async (a) => { W.stops += 1; if (W.gate) await W.gate; return origStop(a) }
  W.ensure = (t = task) => W.hs.worker_lifecycle.ensure_worker({ task_id: t }, ctrl())
  W.watch = (lifecycle = h.lifecycle) => createActivationWatch({ admission: { check: async () => (W.answer === 'null' ? null : 'ACTIVATION.NOT_ACTIVE') }, lifecycle, vm: f.backend.vm, now: () => W.t, status: (x) => W.statuses.push(x) })
  // every 5 seconds, as the timer calls tick() (counted back from the second the test names, so its events stay there); begin = one call, not awaited
  const lastOf = new Map()
  W.begin = (w, s) => { W.t = s * 1000; lastOf.set(w, s); return w.tick() }
  W.drive = async (w, ...secs) => { for (const s of secs) { const from = lastOf.get(w) ?? null; if (from !== null) { const mid = []; for (let x = s - 5; x > from; x -= 5) mid.unshift(x); for (const x of mid) await W.begin(w, x) } await W.begin(w, s) } }
  W.journal = () => JSON.parse(readFileSync(f.custodyFile, 'utf8'))
  if (boot) assert.equal((await W.ensure()).body.ok, true)
  return W
}
const saved = (c, t) => c.preserved(t, { fingerprint: 'a'.repeat(64), epoch: c.epoch })

test('real handlers: the stop of the watch ends the VM, the custody journal says ACTIVATION_ENDED, and work that was not saved holds the next boot', async () => {
  const W = await world(); W.c.register(TASK); const w = W.watch(); await W.drive(w, 0, 75, 149); assert.notEqual(await W.f.backend.vm.record(), null, 'the VM runs at 149 seconds'); await W.drive(w, 151)
  assert.equal(await W.f.backend.vm.record(), null); assert.equal(W.stops, 1); const p = W.journal().prior; assert.equal(p.reason, 'ACTIVATION_ENDED'); assert.deepEqual(p.unpreserved, [TASK]); assert.deepEqual(W.statuses, [])
  const r = await W.ensure('task-prod-2'); assert.deepEqual([r.body.ok, r.body.code, r.body.incident], [false, 'WORKER.PRIOR_WORK_UNPRESERVED', 'WORKER_HELD'], 'the work that was not saved holds the next boot')
})

test('real handlers: saved work does not hold the next boot, and a new ensure_worker after the stop works', async () => {
  const W = await world(); W.c.register(TASK); saved(W.c, TASK); const w = W.watch(); await W.drive(w, 0, 75, 151)
  assert.equal(W.journal().prior.reason, 'ACTIVATION_ENDED'); assert.deepEqual(W.journal().prior.unpreserved, []); const r = await W.ensure('task-prod-2'); assert.equal(r.body.ok, true, JSON.stringify(r.body)); assert.notEqual(await W.f.backend.vm.record(), null)
})

test('real handlers: the controller stops at the same moment: one termination for both, whoever came first sets the reason', async () => {
  const W = await world(); W.c.register(TASK); saved(W.c, TASK); let ctl = null; let reached = false
  const w = W.watch({ ...W.h.lifecycle, stop: () => { const p = W.h.lifecycle.stop(); ctl = W.hs.worker_lifecycle.stop_worker({}, ctrl()); reached = true; return p } }); await W.drive(w, 0, 75, 151)
  assert.equal(reached, true); assert.equal((await ctl).body.verified, true); assert.equal(W.stops, 1, 'one termination'); assert.equal(W.journal().prior.reason, 'ACTIVATION_ENDED')
  const V = await world(); V.c.register(TASK); saved(V.c, TASK); let release; V.gate = new Promise((r) => { release = r }); const first = V.hs.worker_lifecycle.stop_worker({}, ctrl()); let joined = false
  const v = V.watch({ ...V.h.lifecycle, stop: () => { joined = true; return V.h.lifecycle.stop() } }); await V.drive(v, 0, 75, 146); const tick = V.begin(v, 151); while (!joined) await flush(); release(); await tick
  assert.equal((await first).body.verified, true); assert.equal(V.stops, 1, 'the watch joined the stop that was running'); assert.equal(V.journal().prior.reason, 'STOPPED')
})

test('real handlers: a stop that is not proven is pending, measured gone at the next try, and the next boot works', async () => {
  const W = await world(); W.c.register(TASK); saved(W.c, TASK); W.f.knobs.vmStopUnproven = true; const w = W.watch(); await W.drive(w, 0, 75, 151)
  assert.deepEqual(W.statuses, [STOP_UNPROVEN]); assert.notEqual(await W.f.backend.vm.record(), null, 'the record stays while the end is not proven'); assert.equal(W.journal().prior.reason, 'ACTIVATION_ENDED')
  await W.drive(w, 156); assert.deepEqual(W.statuses, [STOP_UNPROVEN, null]); assert.equal(W.stops, 1, 'measured gone: no second stop'); W.f.knobs.vmStopUnproven = false
  const r = await W.ensure('task-prod-2'); assert.equal(r.body.ok, true, JSON.stringify(r.body))
})

test('real handlers: an acceptance window keeps the VM, an active answer keeps it, and the watch stops it 150 seconds after the window is closed', async () => {
  const W = await world({ task: ACC_TASK }); const w = W.watch(); const release = W.h.acceptanceWindow(isAcceptanceTask); assert.equal(typeof release, 'function'); await W.drive(w, 0, 100, 200, 400); assert.equal(W.stops, 0); release()
  W.answer = 'null'; await W.drive(w, 405, 600); assert.equal(W.stops, 0, 'active'); W.answer = 'refuse'; await W.drive(w, 605, 700, 754); assert.equal(W.stops, 0); await W.drive(w, 756); assert.equal(W.stops, 1)
  const V = await world({ task: ACC_TASK }); const v = V.watch(); await V.drive(v, 0, 75, 146); const rel = V.h.acceptanceWindow(isAcceptanceTask); rel(); await V.drive(v, 151); assert.equal(V.stops, 1, 'a window that was opened and closed without a write (a replayed call is refused before its handler) forgets nothing')
  const U = await world({ task: ACC_TASK }); const u = U.watch(); await U.drive(u, 0, 75); const w2 = U.h.acceptanceWindow(isAcceptanceTask); try { assert.equal((await U.hs.worker_lifecycle.ensure_worker({ task_id: ACC_TASK }, acc())).body.ok, true) } finally { w2() }
  assert.equal(U.h.lifecycle.acceptanceWrites(), 1); await U.drive(u, 100, 151, 230); assert.equal(U.stops, 0, 'an acceptance write that ran between two ticks forgets the refusals'); await U.drive(u, 236); assert.equal(U.stops, 1, '150 seconds from the first refusal after the write')
})

test('real handlers: bootInProgress shows a boot in its critical section, and a stop that comes then waits for the boot and ends the VM it started', async () => {
  const W = await world({ boot: false }); let release; const gate = new Promise((r) => { release = r }); const start = W.f.backend.vm.start; W.f.backend.vm.start = async (a) => { await gate; return start(a) }
  assert.equal(W.h.lifecycle.bootInProgress(), false); const boot = W.ensure(); await flush(); assert.equal(W.h.lifecycle.bootInProgress(), true); const stop = W.h.lifecycle.stop(); release()
  assert.equal((await boot).body.ok, true); assert.equal((await stop).body.verified, true); assert.equal(W.h.lifecycle.bootInProgress(), false); assert.equal(await W.f.backend.vm.record(), null); assert.equal(W.journal().prior.reason, 'ACTIVATION_ENDED')
})

test('real handlers: a stop decided while a boot is in its critical section waits for it and is pending for the VM that boot started', async () => {
  const W = await world({ boot: false }); const real = W.f.backend.vm; let release; const gate = new Promise((r) => { release = r }); const start = real.start; real.start = async (a) => { await gate; return start(a) }
  let called = false; const w = W.watch({ ...W.h.lifecycle, stop: () => { called = true; return W.h.lifecycle.stop() } }); W.f.knobs.vmStopUnproven = true
  const boot = W.ensure(); await flush(); await flush(); assert.equal(W.h.lifecycle.bootInProgress(), true); assert.equal(await real.record(), null); await W.drive(w, 0, 75, 146); const tick = W.begin(w, 151); const limit = Date.now() + 10_000; while (!called && Date.now() < limit) await flush(); const decided = called; release(); assert.equal(decided, true, 'the watch decides the stop while the boot runs'); await tick; await boot
  assert.deepEqual(W.statuses, [STOP_UNPROVEN], 'the stop ended the VM of that boot, unproven: pending for it'); const n = await real.record(); assert.notEqual(n, null); W.f.knobs.vmStopUnproven = false
  await W.drive(w, 156); assert.deepEqual(W.statuses, [STOP_UNPROVEN, null], 'measured gone'); assert.equal(W.stops, 1)
})

test('real handlers: a pending stop is forgotten when a boot begins (the old record still answered, our own measurement unknown): the new VM is not stopped', async () => {
  const W = await world(); W.c.register(TASK); saved(W.c, TASK); W.f.knobs.vmStopUnproven = true; const real = W.f.backend.vm
  const w = createActivationWatch({ admission: { check: async () => 'ACTIVATION.NOT_ACTIVE' }, lifecycle: W.h.lifecycle, vm: { record: () => real.record(), liveness: async () => ({ supervisor: null, qemu: null, qemuImage: null, reused: false }) }, now: () => W.t, status: (x) => W.statuses.push(x) })
  await W.drive(w, 0, 75, 151); assert.deepEqual(W.statuses, [STOP_UNPROVEN]); assert.notEqual(await real.record(), null); W.f.knobs.vmStopUnproven = false
  let release; const gate = new Promise((r) => { release = r }); const start = real.start; real.start = async (a) => { await gate; return start(a) }
  const boot = W.ensure('task-prod-2'); await flush(); await flush(); assert.equal(W.h.lifecycle.bootInProgress(), true, 'ensure_worker measured the old VM gone and boots'); await W.drive(w, 156)
  assert.equal(W.stops, 1, 'no second stop: it would wait for this boot and end the new VM'); assert.deepEqual(W.statuses, [STOP_UNPROVEN, null]); release(); assert.equal((await boot).body.ok, true)
  await W.drive(w, 160, 200); assert.equal(W.stops, 1); assert.notEqual(await real.record(), null, 'the new VM runs')
})

test('real handlers: a controller stop in the middle of a count leaves nothing to stop, and a record that is gone is not held', async () => {
  const W = await world(); W.c.register(TASK); saved(W.c, TASK); const w = W.watch(); await W.drive(w, 0, 75); await W.hs.worker_lifecycle.stop_worker({}, ctrl()); await W.drive(w, 151, 300); assert.equal(W.stops, 1, 'only the controller stopped it'); assert.equal(W.journal().prior.reason, 'STOPPED')
})

// ---- the pure judgement of the QEMU process (W8 and the positive control)
test('qemuIdentity: ours = true; no such process in an answer that holds this process = false; another image or command line = false and reused; what cannot be read or proven = null', () => {
  const rec = { qemu_pid: 100, qemu_start: new Date(1_000_000).toISOString() }; const self = { pid: 7, name: 'node.exe', created_ms: 5, cmdline: 'node' }
  const good = { pid: 100, name: 'qemu-system-x86_64.exe', created_ms: 1_009_000, cmdline: 'qemu -name dh3-w -m 1024' }; const id = (facts, over = {}) => qemuIdentity({ facts, record: rec, vmName: 'dh3-w', selfPid: 7, absent: () => true, ...over })
  assert.deepEqual(id([self, good]), { qemu: true, qemuImage: 'qemu-system-x86_64.exe', reused: false }); assert.deepEqual(id([good, self]), { qemu: true, qemuImage: 'qemu-system-x86_64.exe', reused: false })
  assert.equal(id([self, { ...good, created_ms: 1_010_000 }]).qemu, true, '10 s apart'); assert.deepEqual(id([self, { ...good, created_ms: 1_010_001 }]), { qemu: null, qemuImage: 'qemu-system-x86_64.exe', reused: true }); assert.equal(id([self, { ...good, created_ms: 989_999 }]).qemu, null)
  assert.deepEqual(id([self]), { qemu: false, qemuImage: null, reused: false }, 'no such process, in an answer that holds this process, and confirmed by the second answer')
  const unk = { qemu: null, qemuImage: null, reused: false }
  for (const absent of [() => false, () => undefined, () => null, () => 'yes', () => 1, () => { throw new Error('probe failed') }, undefined, null, 'x', true]) assert.deepEqual(id([self], { absent }), unk, `the pid is missing but the second answer is not true: ${String(absent)}`)
  let asked = 0; const probe = (pid) => { asked += 1; assert.equal(pid, 100); return true }
  assert.equal(id([self, good], { absent: probe }).qemu, true); assert.equal(asked, 0, 'the second answer is not asked while the pid is in the answer'); assert.equal(id([self, { ...good, name: 'notepad.exe' }], { absent: probe }).qemu, false); assert.equal(id([self, { ...good, created_ms: 1 }], { absent: probe }).qemu, null); assert.equal(asked, 0)
  assert.equal(id([self], { absent: probe }).qemu, false); assert.equal(asked, 1, 'asked once, for the recorded pid, only when the pid is missing'); for (const facts of [null, 'x', [], [good], [self, 5]]) id(facts, { absent: probe }); assert.equal(asked, 1, 'and not for an answer that proves nothing')
  for (const qemu_pid of [0, -1, -100, 1.5, '100', null, undefined, NaN, Infinity]) { let called = false; assert.deepEqual(qemuIdentity({ facts: [self, good], record: { ...rec, qemu_pid }, vmName: 'dh3-w', selfPid: 7, absent: () => { called = true; return true } }), unk, `a pid that is no number above 0: ${String(qemu_pid)}`); assert.equal(called, false) }
  for (const facts of [null, undefined, 'x', 5, {}, [], [good], [{ ...self, pid: 8 }, good], [self, null, good], [self, 5, good], [self, 'x'], [self, [good]]]) assert.deepEqual(id(facts), { qemu: null, qemuImage: null, reused: false }, JSON.stringify(facts))
  assert.deepEqual(id([self, { ...good, name: 'notepad.exe' }]), { qemu: false, qemuImage: 'notepad.exe', reused: true }); assert.equal(id([self, { ...good, name: 'QEMU-SYSTEM-X86_64.EXE' }]).qemu, true, 'the image name is not case sensitive')
  assert.deepEqual(id([self, { ...good, cmdline: 'qemu -name other' }]), { qemu: false, qemuImage: 'qemu-system-x86_64.exe', reused: true }); assert.equal(id([self, { ...good, cmdline: 'qemu -m 1' }]).qemu, false)
  for (const name of [undefined, null, '', 5]) assert.deepEqual(id([self, { ...good, name }]), { qemu: null, qemuImage: null, reused: true }, `image ${String(name)}`)
  for (const cmdline of [undefined, null, '', 5]) assert.deepEqual(id([self, { ...good, cmdline }]), { qemu: null, qemuImage: 'qemu-system-x86_64.exe', reused: true }, `command line ${String(cmdline)}`)
  assert.equal(id([self, { ...good, name: 'notepad.exe', cmdline: undefined }]).qemu, false, 'a readable wrong image is proof enough'); assert.equal(id([self, { ...good, name: undefined, cmdline: 'qemu -m 1' }]).qemu, false, 'a readable wrong command line too')
  for (const created_ms of [undefined, null, NaN, '1009000']) assert.deepEqual(id([self, { ...good, created_ms }]), { qemu: null, qemuImage: 'qemu-system-x86_64.exe', reused: true }, `time ${String(created_ms)}`)
  assert.equal(qemuIdentity({ facts: [self, good], record: { ...rec, qemu_start: 'not a time' }, vmName: 'dh3-w', selfPid: 7 }).qemu, null, 'an unreadable recorded start')
  assert.equal(id([self, good], { selfPid: undefined }).qemu, null); assert.equal(id([self, good], { selfPid: 1.5 }).qemu, null); assert.equal(qemuIdentity({ facts: [self, good], record: { ...rec, qemu_pid: 'x' }, vmName: 'dh3-w', selfPid: 7 }).qemu, null)
})

// ---- text checks (the wiring itself needs a real runtime pin and a native helper)
const strip = (s) => s.replace(/^\s*(\/\/|\*|\/\*).*$/gm, '')
const src = (f) => strip(readFileSync(path.join(V3, f), 'utf8'))

test('wiring (text): the watch starts after everything is served, ends first in close(), and takes the status of the entry; the entry passes the same revision the hold writes', () => {
  const s = src('transports/supervisor/supervisor-service.mjs'); const at = s.indexOf('startActivationWatch({ admission, lifecycle: handlers.lifecycle, vm: backend.vm, status })')
  assert.ok(at > 0 && s.indexOf('startActivationWatch({') === at, 'one start, with these parts'); assert.ok(s.indexOf('if (!acc.ok)') < s.indexOf('served.push(acc)') && s.indexOf('served.push(acc)') < at, 'after the acceptance surface was served')
  assert.ok(at < s.indexOf('return Object.freeze({ ok: true, handlers'), 'before the answer'); assert.ok(s.includes('close: async () => { watch.close(); for (const x of served) await x.close() }'), 'the first step of close, synchronous, before any service is closed')
  assert.ok(/acceptance = null, notAfter = null, status = \(\) => \{\} \} = \{\}\) \{/.test(s), 'the parameter, default: nothing'); assert.ok(s.includes('resourceGuard: () => handlers.acceptanceWindow(isAcceptanceTask) })'))
  const e = src('transports/service-entry.mjs'); assert.ok(e.includes("status: (code) => writeStatus(P, 'serving', code, L.loaded.policy.revision)"), 'the entry writes serving with the code'); assert.ok(e.includes('clock, notAfter: expiresAt,'), 'the expiry still reaches the services (M746)')
  const c = src('transports/service-common.mjs'); assert.ok(c.includes('const revision = loaded.policy.revision') && c.includes("status('serving', null, revision)"), 'the hold writes the same revision')
})

test('wiring (text): createActivationWatch is used by the module itself and by tests only; the production factory takes no time and no timer; no option of the module changes a time', () => {
  const walk = (d, out = []) => { for (const e of readdirSync(d, { withFileTypes: true })) { const p = path.join(d, e.name); if (e.isDirectory()) { if (!['tests', 'node_modules', 'sim'].includes(e.name) && !e.name.startsWith('.')) walk(p, out) } else if (e.name.endsWith('.mjs')) out.push(path.relative(V3, p).split(path.sep).join('/')) } return out }
  const files = walk(V3).filter((f) => !f.startsWith('ops/sim/')); assert.ok(files.length > 150); const users = (re) => files.filter((f) => re.test(src(f))).sort()
  assert.deepEqual(users(/\bcreateActivationWatch\b/), ['transports/supervisor/activation-watch.mjs'], 'no production file outside the module calls it'); assert.deepEqual(users(/\bstartActivationWatch\(/), ['transports/supervisor/activation-watch.mjs', 'transports/supervisor/supervisor-service.mjs'])
  const m = src('transports/supervisor/activation-watch.mjs'); assert.ok(m.includes('export function startActivationWatch({ admission, lifecycle, vm, status }) {')); assert.ok(m.includes('now: () => performance.now() })'))
  assert.ok(m.includes('export function createActivationWatch({ admission, lifecycle, vm, now, status = () => {}, timers = { setTimeout: (...a) => setTimeout(...a), clearTimeout: (...a) => clearTimeout(...a) } }) {'), 'a clock, a status and two timers: no time')
  assert.ok(m.includes("admission.check('worker_lifecycle', 'stop_worker')")); assert.ok(m.includes('lifecycle.stop()')); assert.ok(m.includes('.catch(() => {}), TICK_MS); timer.unref?.()') && !/\bprocess\.|child_process|fetch\(|writeFile/.test(m))
  assert.ok(/const TICK_MS = 5_000\nconst ENDED_MS = 150_000\nconst MIN_REFUSALS = 3\nconst QUESTION_MS = 15_000\nconst STALL_MS = 10_000\n/.test(m))
})

test('wiring (text): the handlers stop with a reason before the unchanged line of the plain stop; the lifecycle stop gives the reason; no owner of the VM is kept; the liveness asks with this process as control', () => {
  const h = src('transports/supervisor/supervisor-handlers.mjs'); assert.ok(h.includes("          if (reason !== null) custody.endInstance({ reason })") || /if \(reason !== null\) custody\.endInstance\(\{ reason \}\)[^\n]*\n\s*custody\.endInstance\(\{ reason: 'STOPPED' \}\)\n/.test(h), 'the reason call stands directly before the plain one')
  assert.ok(h.includes("function stopWorker(reason = null) {")); assert.ok(h.includes("return stopWorker('ACTIVATION_ENDED').finally(() => { S.controllerOps -= 1 })")); assert.ok(h.includes('S.window = true; let open = true'), 'the window itself counts nothing')
  assert.ok(h.includes("if (ctx?.acceptance) { if (write && !S.window) throw refuse('ACCEPTANCE.WINDOW_NOT_HELD'); if (write) S.acceptanceWrites += 1; return run(() => fn(a, ctx)) }"), 'an acceptance write is counted after the window check, directly before its handler is entered'); assert.equal(h.split('S.acceptanceWrites += 1').length, 2, 'in one place only')
  assert.ok(!/vmOwner|windowsOpened/.test(h) && !/vmOwner/.test(src('transports/supervisor/supervisor-service.mjs'))); assert.ok(h.includes('windowOpen: () => S.window, acceptanceWrites: () => S.acceptanceWrites, bootInProgress: () => S.boot !== null'))
  const v = src('transports/supervisor/vm-backend.mjs'); assert.ok(v.includes('processFacts([record.qemu_pid, process.pid])')); assert.ok(v.includes('...qemuIdentity({ facts: f, record, vmName: cfg.name, selfPid: process.pid, absent: processAbsent })'), 'the second answer is made by processAbsent, asked inside qemuIdentity only for a missing pid')
})
