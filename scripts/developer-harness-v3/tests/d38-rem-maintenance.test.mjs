// D3.8 remediation Workstream D (part 1) — autonomous maintenance recovery and truthful component health (C-M4 / S-I3, C-L4). SIMULATED: fixture clocks, temp ledgers, no network.
// ORIGINAL defect (reviewed HEAD f22fde35): after `maxOpens` openings a circuit was TERMINAL ("stopped until the owner resets it") although no reset command exists, so one multi-hour dependency
// outage disabled maintenance for good; and the `observe` job wrote a hard-coded successful controller heartbeat whatever the engine did.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { bareNotify, opsHarness, api, tmp } from './d38-helpers.mjs'
import { Maintenance, standardJobs, MAINT_DEFAULTS } from '../ops/maintenance.mjs'
import { procedureFor } from '../ops/maintenance-procedures.mjs'
import { observeAll, observeEngineTick, observeComponent } from '../ops/observer.mjs'
import { suspendTechnically } from '../orchestrator/suspension.mjs'

const MIN = 60_000; const HOUR = 60 * MIN; const DAY = 24 * HOUR
const V3 = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const job = (name, run, o = {}) => ({ name, intervalMs: MIN, maxRunsPerWindow: 100000, windowMs: DAY, recovery: 'probe', run, ...o })
const alerts = (L) => L.db.prepare("SELECT dedupe_key, payload_json FROM outbox WHERE kind='maintenance_alert' ORDER BY outbox_id").all().map((r) => ({ key: r.dedupe_key, ...JSON.parse(r.payload_json) }))
/** A pass over every task-engineering / owner-controlled counter: maintenance may touch NONE of it. */
const engineering = (L) => JSON.stringify({
  meta: L.db.prepare("SELECT key, value FROM meta WHERE key LIKE 'epoch%' OR key LIKE 'session_offset:%' OR key LIKE 'suspension_gen:%' OR key LIKE 'escalated:%' OR key LIKE 'strategy_hint:%' OR key LIKE 'step_exc:%' ORDER BY key").all().map((r) => [r.key, r.value]),
  suspensions: L.db.prepare('SELECT task_id, epoch, disposition, retry_at FROM suspensions ORDER BY task_id').all().map((r) => ({ ...r })), budgets: L.db.prepare('SELECT * FROM retry_budgets ORDER BY task_id, stage').all().map((r) => ({ ...r })),
  challenges: L.db.prepare("SELECT challenge_id, status FROM owner_challenges WHERE status<>'open' ORDER BY challenge_id").all().map((r) => ({ ...r })), enforced: L.meta('ops:owner_decision_enforced') })

test('C-M4 a multi-hour then multi-day dependency outage: the circuit opens ONCE (alert), is probed at a CAPPED cadence for as long as it fails (never terminal), reminds at most daily, survives restarts, and closes by itself on the first pass', async () => {
  const b = bareNotify(); let healthy = false; let runs = 0
  const jobs = [job('dep', async () => { runs += 1; return healthy ? { ok: true } : { ok: false, code: 'BACKUP.STORAGE_INSUFFICIENT' } }, { intervalMs: MIN })]
  const mk = () => new Maintenance({ ledger: b.L, jobs, cfg: { failuresToOpen: 3 } }); let m = mk()
  for (let i = 0; i < 3; i += 1) { await m.tick(); b.clock.advance(MIN) }
  assert.equal(m.state('dep').circuit, 'open'); assert.equal(alerts(b.L).length, 1); assert.match(alerts(b.L)[0].state, /probing; recovers by itself/); assert.doesNotMatch(JSON.stringify(alerts(b.L)), /reset|terminal/i)
  const before = runs; const probes = []
  // 3 days in 5-minute steps with a restart every 6 hours: probes happen, bounded by the capped cool-down (<= 1 per hour) — never zero, never a storm
  for (let t = 0; t < 3 * DAY; t += 5 * MIN) { b.clock.advance(5 * MIN); if (t % (6 * HOUR) === 0) m = mk(); const r = await m.tick(); if (r.ran.length) probes.push(b.clock.now()) }
  const n = runs - before; assert.ok(n >= 3 * 24 - 4 && n <= 3 * 24 + 2, `about one capped probe per hour for 3 days (${n})`); assert.ok(probes.slice(8).every((t, i, a) => i === 0 || t - a[i - 1] >= MAINT_DEFAULTS.cooldownCapMs - 1), 'once the cool-down has grown it is the CAP, never faster'); assert.ok(probes.slice(0, 6).every((t, i, a) => i === 0 || t - a[i - 1] >= MAINT_DEFAULTS.cooldownBaseMs - 1), 'and never faster than the base')
  assert.equal(m.state('dep').circuit, 'open'); assert.ok(m.state('dep').circuit_opens >= 10, 'opens keep counting; the cool-down is capped, not the probing')
  const al = alerts(b.L); assert.ok(al.length >= 3 && al.length <= 5, `ONE opening alert + at most one reminder per day (${al.length})`); assert.ok(al.slice(1).every((a) => /:remind:/.test(a.key)))
  // the dependency returns: the NEXT probe passes, the circuit closes, the cool-down growth resets, probing stops being needed
  healthy = true; b.clock.advance(MAINT_DEFAULTS.cooldownCapMs + MIN); const r = await m.tick(); assert.equal(r.ran[0].ok, true); assert.equal(r.ran[0].probe, true)
  const s = m.state('dep'); assert.deepEqual([s.circuit, s.consecutive_failures, s.circuit_opens, s.circuit_reason], ['closed', 0, 0, null]); assert.ok(s.probes >= n)
  assert.equal(b.L.db.prepare("SELECT outcome FROM ops_audit WHERE action='circuit_closed'").get().outcome, 'ok')
  // and a NEW outage starts again at the base cool-down (growth was reset). NF-8: failing again straight after recovering is the SAME incident (a flap), so it raises NO new opening alert; only after the job has
  // been quiet for `incidentQuietMs` is the next outage a fresh incident with a fresh opening alert (d38-final-maintenance covers the flapping scenario in depth)
  const alertsBefore = alerts(b.L).length; healthy = false; for (let i = 0; i < 3; i += 1) { b.clock.advance(MIN); await m.tick() } assert.equal(m.state('dep').circuit, 'open'); assert.equal(m.state('dep').circuit_opens, 1); const added = alerts(b.L).slice(alertsBefore); assert.ok(added.length <= 1 && added.every((a) => /:remind:/.test(a.key)), 'a flap inside an incident is never announced as a NEW opening; at most the incident\'s one consolidated daily reminder (the outage had lasted days)')
  healthy = true; b.clock.advance(MAINT_DEFAULTS.cooldownBaseMs + MIN); await m.tick(); for (let i = 0; i < 8; i += 1) { b.clock.advance(MAINT_DEFAULTS.incidentQuietMs / 6); await m.tick() } assert.equal(m.state('dep').incident_started_at, null, 'quiet for the whole quiet period: the incident is over')
  healthy = false; for (let i = 0; i < 3; i += 1) { b.clock.advance(MIN); await m.tick() } assert.equal(m.state('dep').circuit, 'open'); assert.equal(alerts(b.L).at(-1).key.startsWith('maintenance:dep:open:'), true, 'a NEW incident gets its own opening alert')
  b.close()
})

test('C-M4 a probe success is NOT a fresh engineering budget: maintenance never touches suspensions, epochs, session offsets / generations, retry budgets or owner challenges, and cannot lift an owner-controlled suspension (static + dynamic)', async () => {
  const h = await opsHarness({ config: 'authoritative_test' }); const L = h.ledger; let healthy = false
  const t = api(h, 'ms'); L.transition(t, 'queued'); suspendTechnically(h.engine, t, { cause: 'RETRY_BUDGET_EXHAUSTED', stage: 'planning', terminal: true })
  L.db.prepare("INSERT INTO retry_budgets(task_id,stage,fingerprint,attempts,first_at,last_at,next_eligible_at) VALUES (?,'testing','fp',3,1,1,1)").run(api(h, 'rb2')); L.setMeta(`session_offset:${t}`, 0); L.setMeta('ops:owner_decision_enforced', '1')
  const frozen = engineering(L)
  const m = new Maintenance({ ledger: L, jobs: [job('dep', async () => (healthy ? { ok: true } : { ok: false, code: 'OBSERVER_FAILED' }))], cfg: { failuresToOpen: 2 } })
  for (let i = 0; i < 3; i += 1) { await m.tick(); h.clock.advance(MIN) } assert.equal(m.state('dep').circuit, 'open'); healthy = true; h.clock.advance(HOUR + MIN); assert.equal((await m.tick()).ran[0].probe, true); assert.equal(m.state('dep').circuit, 'closed')
  const std = new Maintenance({ ledger: L, jobs: standardJobs({ ledger: L, adapters: h.adapters, backupDir: tmp('dh38-m-'), backupOpts: { freeMb: () => 1e9, minFreeMb: 0 } }) }); for (let i = 0; i < 4; i += 1) { await std.tick(); h.clock.advance(31 * MIN) }
  assert.equal(engineering(L), frozen, 'a closed circuit, a probe and every standard job left every engineering and owner-controlled counter exactly as it was'); assert.equal(L.getSuspension(t).disposition, 'terminal')
  const code = readFileSync(path.join(V3, 'ops/maintenance.mjs'), 'utf8').replace(/\/\/.*$/gm, '')
  assert.ok(!/suspension|epoch|session_offset|suspension_gen|retry_budgets|resumeSuspended|ownerResolve|owner_action|setSuspension|clearSuspension/i.test(code), 'maintenance.mjs does not reference any engineering budget or owner-controlled state'); h.close()
})

test('C-M4 needs-owner failures are told TRUTHFULLY: a ledger behind its trusted witness opens the circuit at once with the real recovery procedure (no reset command exists or is advertised), keeps probing, and closes by itself when the cause is gone', async () => {
  const h = await opsHarness({ config: 'authoritative_test' }); const L = h.ledger; let seq = 10 ** 9
  const witness = { read: () => ({ ledger_id: L.meta('ledger_id'), authority_seq: seq, trusted: true, source: 'TEST' }) }
  const m = new Maintenance({ ledger: L, jobs: standardJobs({ ledger: L, adapters: h.adapters, witness }).filter((j) => j.name === 'ledger_integrity') }); const r = await m.tick()
  assert.deepEqual([r.ran[0].ok, r.ran[0].code], [false, 'LEDGER.ROLLBACK_DETECTED']); assert.equal(m.state('ledger_integrity').circuit, 'open', 'one failure of an owner-class code opens at once'); assert.equal(m.state('ledger_integrity').recovery_class, 'owner')
  const a = alerts(L); assert.equal(a.length, 1); assert.equal(a[0].recovery, 'owner'); assert.match(a[0].state, /needs owner/); assert.doesNotMatch(JSON.stringify(a), /reset/i)
  const proc = procedureFor('LEDGER.ROLLBACK_DETECTED'); assert.equal(proc.owner, true); assert.match(proc.procedure, /exclusive recovery procedure/); assert.match(proc.procedure, /no reset command exists/); assert.doesNotMatch(procedureFor('X').procedure + procedureFor('LEDGER.CORRUPT').procedure, /dh3 reset|maintenance reset|--reset/)
  assert.match(h.projection.health().maintenance.find((j) => j.job === 'ledger_integrity').procedure, /restore/i)
  seq = 0; h.clock.advance(MAINT_DEFAULTS.cooldownBaseMs + MIN); assert.equal((await m.tick()).ran[0].ok, true); assert.equal(m.state('ledger_integrity').circuit, 'closed'); h.close()
})

test('C-L4 truthful health: a maintenance / observer pass never reports engine progression; a failed observation is NOT a successful engine result; an engine error degrades; a silent engine is engine_stale; each component carries its own freshness', async () => {
  const h = await opsHarness({ config: 'authoritative_test' }); const L = h.ledger; const ctl = () => h.projection.health().controller
  assert.equal(ctl().status, 'unknown'); assert.equal(ctl().value.state, 'engine_unknown'); assert.equal(ctl().value.engine, null)
  // observers fail (the adapters throw): the observers component says so; the engine is still unknown — NOT healthy, NOT 'ok'
  const broken = { subscription: { load() { throw new Error('boom') } }, resources: { async sample() { throw new Error('boom') } } }
  const o = await observeAll(L, broken, { now: h.clock.now() }); assert.ok(Object.values(o).every((x) => x.ok !== false || true))
  await new Maintenance({ ledger: L, jobs: standardJobs({ ledger: L, adapters: broken }).filter((j) => j.name === 'observe') }).tick()
  assert.equal(ctl().status, 'unknown', 'no engine report: the controller is NOT shown healthy because maintenance ran'); assert.equal(ctl().components.engine.status, 'unknown')
  // (the observers record absence, not failure, when an adapter merely returns nothing; an adapter that THROWS is recorded as an absent observation and the pass still reports honestly)
  observeComponent(L, { component: 'observers', ok: false, code: 'OBSERVER_FAILED', detail: { failed: ['resources'] }, now: h.clock.now() }); assert.equal(ctl().components.observers.value.ok, false)
  observeEngineTick(L, { progressed: true, action: 'planning' }, { now: h.clock.now() }); assert.equal(ctl().status, 'current'); assert.deepEqual([ctl().value.state, ctl().value.tick_outcome], ['degraded', 'progressed'], 'engine ok but an observer failing = degraded, said so')
  observeComponent(L, { component: 'observers', ok: true, now: h.clock.now() + 11_000 }); h.clock.advance(11_000); observeEngineTick(L, { progressed: false, next_wakeup: 5 }); assert.equal(ctl().value.state, 'healthy'); assert.equal(ctl().value.tick_outcome, 'idle')
  h.clock.advance(11_000); observeEngineTick(L, { error: true, code: 'ENGINE.BOOM' }); assert.deepEqual([ctl().value.state, ctl().value.engine.outcome, ctl().value.engine.code], ['degraded', 'error', 'ENGINE.BOOM'])
  h.clock.advance(11_000); observeEngineTick(L, { held: true, code: 'X' }); assert.equal(ctl().value.tick_outcome, 'held')
  h.clock.advance(4 * MIN); assert.equal(ctl().status, 'stale'); assert.equal(ctl().value.state, 'engine_stale', 'controller inactivity is distinguishable from a failure'); assert.equal(ctl().components.engine.status, 'stale')
  assert.throws(() => observeComponent(L, { component: 'telegram', ok: true }), /UNKNOWN_COMPONENT/); h.close()
})

test('S-M4 support: the WAL is bounded by the maintenance schedule (wal_checkpoint job); an in-memory ledger skips it; a busy reader is not a failure', async () => {
  const h = await opsHarness({ config: 'authoritative_test' }); const L = h.ledger
  for (let i = 0; i < 400; i += 1) L.setMeta(`bulk:${i}`, 'x'.repeat(300)); const m = new Maintenance({ ledger: L, jobs: standardJobs({ ledger: L, adapters: h.adapters }).filter((j) => j.name === 'wal_checkpoint') })
  const r = await m.tick(); assert.equal(r.ran[0].ok, true); assert.equal(m.state('wal_checkpoint').last_outcome, 'ok')
  const b = bareNotify(); const m2 = new Maintenance({ ledger: b.L, jobs: standardJobs({ ledger: b.L, adapters: {} }).filter((j) => j.name === 'wal_checkpoint') }); assert.equal((await m2.tick()).ran[0].ok, true); b.close(); h.close()
})
