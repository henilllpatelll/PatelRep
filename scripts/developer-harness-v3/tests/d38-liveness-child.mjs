// D3.8 CI-1 child process (not a test file): ONE awaited deadline scenario, run in a bare `node` process with NO test runner and no unrelated referenced handle.
// Each scenario hangs the underlying operation with a Promise that never settles and awaits the REAL module's deadline. If that deadline's timer is unreferenced, nothing keeps the event loop alive: the
// process exits (Node reports an unsettled top-level await, exit code 13) WITHOUT ever printing the result line. A referenced deadline settles the await and the result line is printed.
// Usage: node d38-liveness-child.mjs <maintenance|delivery|bot|driver>
import path from 'node:path'
import { bareNotify, botHarness, tmp } from './d38-helpers.mjs'
import { Maintenance } from '../ops/maintenance.mjs'
import { SimulatedController } from '../ops/sim/controller-driver.mjs'

const scenario = process.argv[2]
// Sampled while the deadline is pending (a setImmediate callback runs on the first loop turn after the hang began): which referenced resources hold the loop open?
let pendingResources = null; setImmediate(() => { pendingResources = process.getActiveResourcesInfo() })
const never = () => new Promise(() => {})

const SCENARIOS = {
  async maintenance() {
    const b = bareNotify(); const m = new Maintenance({ ledger: b.L, jobs: [{ name: 'hang', intervalMs: 60_000, maxRunsPerWindow: 5, windowMs: 3_600_000, run: never }], cfg: { jobTimeoutMs: 60 } })
    const r = await m.tick(); const out = { settled: true, ran: r.ran.length, code: r.ran[0]?.code ?? r.ran[0]?.result?.code ?? null, underlying_still_outstanding: m.outstanding().length }; b.close(); return out
  },
  async delivery() {
    const b = bareNotify({ delivery: { sendTimeoutMs: 60 } }); b.tg.inject('send', 'hang'); b.emit('genuine_blocker', { reason: 'OWNER_AUTH_EXPIRED', codes: ['AUTH.LOGIN_EXPIRED'], owner_step: 'Run dh3 login.', task_id: 'task-y' }, { taskId: 'task-y', key: 'live-1' })
    const w = await b.worker.tick(); const out = { settled: true, ambiguous: w.ambiguous }; b.close(); return out
  },
  async bot() {
    const h = await botHarness({ bot: { pollTimeoutMs: 60 } }); h.tg.inject('poll', 'hang'); const r = await h.bot.pollOnce(); const out = { settled: true, error: r.error ?? null }; h.close(); return out
  },
  async driver() {
    const h = await botHarness({ config: 'p8', p9: true }); h.engine.tick = never // the REAL engine wiring, its tick replaced by a call that never returns
    const ctl = new SimulatedController({ engine: h.engine, ledger: h.ledger, clock: h.clock, lockFile: path.join(tmp('dh38-live-'), 'controller.lock'), decisions: h.od, delivery: h.delivery, merge: h.merge, release: h.release, cfg: { chainDeadlineMs: 60, shutdownGraceMs: 20 } })
    const s = await ctl.start(); if (!s.ok) return { settled: true, start: s.code ?? 'START_REFUSED' }
    const r = await ctl.round(); const out = { settled: true, engine: r.engine?.skipped ?? null, deadline_exceeded: ctl.stats.engine.deadline_exceeded }; await ctl.shutdown(); return out
  },
}

if (!Object.hasOwn(SCENARIOS, scenario)) { process.stdout.write(`${JSON.stringify({ settled: false, error: 'UNKNOWN_SCENARIO' })}\n`); process.exit(2) }
const result = await SCENARIOS[scenario]()
// reaching this line IS the proof: the awaited deadline settled the await with no other work keeping the loop alive
process.stdout.write(`${JSON.stringify({ scenario, ...result, pending_resources: pendingResources })}\n`, () => process.exit(0))
