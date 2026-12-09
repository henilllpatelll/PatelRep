// D3.8 Workstream 6 — autonomous maintenance: deterministic, bounded, idempotent, persisted budgets and circuit breakers, no AI, no competing authority. SIMULATED.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, readdirSync, mkdirSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { bareNotify, opsHarness, ownerHarness, tmp, api, Ledger, TelegramDelivery } from './d38-helpers.mjs'
import { Maintenance, standardJobs } from '../ops/maintenance.mjs'
import { startOps } from '../ops/controller-start.mjs'
import { OwnerDecisions } from '../ops/owner/decision.mjs'
import { recoverOnStart } from '../orchestrator/recovery.mjs'

const V3 = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..'); const src = (rel) => readFileSync(path.join(V3, rel), 'utf8')
const MIN = 60_000
const job = (name, run, o = {}) => ({ name, intervalMs: MIN, maxRunsPerWindow: 5, windowMs: 3600_000, run, ...o })

test('scheduling is deterministic and persisted: a job runs when due, never twice in flight, and a fresh Maintenance on the same ledger continues the SAME schedule', async () => {
  const b = bareNotify(); let n = 0; const jobs = [job('a', async () => { n += 1; return { ok: true } })]
  const m = new Maintenance({ ledger: b.L, jobs }); assert.equal((await m.tick()).ran.length, 1); assert.equal((await m.tick()).ran.length, 0, 'not due yet'); b.clock.advance(MIN)
  const m2 = new Maintenance({ ledger: b.L, jobs }); assert.equal((await m2.tick()).ran.length, 1, 'the restarted scheduler read the persisted next_due_at'); assert.equal(n, 2); assert.equal(m2.state('a').total_runs, 2)
  let release; const gate = new Promise((r) => { release = r }); const slow = [job('s', () => gate)]; const m3 = new Maintenance({ ledger: b.L, jobs: slow }); const p = m3.tick(); await new Promise((r) => setTimeout(r, 5))
  assert.equal(m3.due(slow[0]).why, 'IN_FLIGHT'); release({ ok: true }); await p; assert.equal(m3.nextWakeup() > 0, true); b.close()
})

test('run budget per window is persisted: a job cannot spin; the budget is NOT reset by a restart, only by the window rolling over', async () => {
  const b = bareNotify(); const jobs = [job('b', async () => ({ ok: true }), { maxRunsPerWindow: 3, intervalMs: 1000 })]; let m = new Maintenance({ ledger: b.L, jobs })
  for (let i = 0; i < 3; i += 1) { await m.tick(); b.clock.advance(2000) }
  m = new Maintenance({ ledger: b.L, jobs }); assert.equal(m.due(jobs[0]).why, 'BUDGET_EXHAUSTED', 'a restart does not refill the budget'); assert.equal((await m.tick()).ran.length, 0)
  b.clock.advance(3600_000); assert.equal(m.due(jobs[0]).run, true, 'a new window starts a new budget'); b.close()
})

test('circuit breaker: consecutive failures open it, ONE deduplicated alert is raised, cool-downs grow (capped), a probe closes it, NEVER terminal (D3.8 remediation C-M4: an open circuit is probed for as long as it fails); all persisted across restart; a throwing or hanging job is a failure not a crash', async () => {
  const b = bareNotify(); let mode = 'fail'; const jobs = [job('c', async () => (mode === 'fail' ? { ok: false, code: 'BACKUP.STORAGE_INSUFFICIENT' } : mode === 'throw' ? (() => { throw new Error('boom') })() : { ok: true }), { maxRunsPerWindow: 1000 })]
  let m = new Maintenance({ ledger: b.L, jobs, cfg: { failuresToOpen: 3, cooldownBaseMs: 10 * MIN, maxOpens: 2 } })
  for (let i = 0; i < 3; i += 1) { await m.tick(); b.clock.advance(MIN) }
  assert.equal(m.state('c').circuit, 'open'); assert.equal(b.L.db.prepare("SELECT COUNT(*) c FROM outbox WHERE kind='maintenance_alert'").get().c, 1)
  m = new Maintenance({ ledger: b.L, jobs, cfg: { failuresToOpen: 3, cooldownBaseMs: 10 * MIN, maxOpens: 2 } }); assert.equal(m.due(jobs[0]).why, 'CIRCUIT_OPEN', 'open across a restart'); b.clock.advance(11 * MIN)
  assert.equal(m.due(jobs[0]).probe, true); await m.tick(); assert.equal(m.state('c').circuit_opens, 2, 'a failed probe re-opens and counts'); assert.equal(b.L.db.prepare("SELECT COUNT(*) c FROM outbox WHERE kind='maintenance_alert'").get().c, 1, 'INTENTIONAL CHANGE (C-M4): ONE alert when the circuit opens; a failed probe re-opens silently (a reminder is due only after a day)')
  b.clock.advance(25 * MIN); await m.tick(); assert.equal(m.state('c').circuit_opens, 3); assert.equal(m.due(jobs[0]).why, 'CIRCUIT_OPEN'); b.clock.advance(48 * 3600_000); const probe = await m.tick(); assert.equal(probe.ran.length, 1, 'INTENTIONAL CHANGE (C-M4): never terminal — a half-open probe runs after the capped cool-down, days later too'); assert.equal(probe.ran[0].probe, true)
  const alerts = b.L.db.prepare("SELECT payload_json FROM outbox WHERE kind='maintenance_alert' ORDER BY outbox_id").all().map((r) => JSON.parse(r.payload_json)); assert.doesNotMatch(JSON.stringify(alerts), /terminal|resets it/, 'no nonexistent reset command is advertised'); assert.ok(!JSON.stringify(alerts).includes('boom'))
  const b2 = bareNotify(); const t = [job('t', async () => { throw new Error('boom secret') }), job('h', () => new Promise(() => {}))]; const m2 = new Maintenance({ ledger: b2.L, jobs: t, cfg: { jobTimeoutMs: 30 } }); const r = await m2.tick()
  assert.deepEqual(r.ran.map((x) => x.ok), [false, false]); assert.match(m2.state('t').last_code, /JOB\.THREW/); assert.equal(m2.state('h').last_code, 'JOB.TIMEOUT'); assert.ok(!String(m2.state('t').last_code).includes('secret')); b.close(); b2.close(); void mode
})

test('a crash mid-job is a persisted FAILURE found at start-up; restarting never launders it into success or resets the failure count', async () => {
  const b = bareNotify(); const jobs = [job('x', async () => ({ ok: true }))]; const m = new Maintenance({ ledger: b.L, jobs, cfg: { failuresToOpen: 2 } })
  b.L.db.prepare("UPDATE maintenance_jobs SET last_started_at=?, consecutive_failures=1 WHERE job='x'").run(b.clock.now())
  const m2 = new Maintenance({ ledger: b.L, jobs, cfg: { failuresToOpen: 2 } }); assert.deepEqual(m2.recoverOnStart(), { interrupted: 1 }); const s = m2.state('x'); assert.equal(s.last_code, 'JOB.INTERRUPTED'); assert.equal(s.consecutive_failures, 2); assert.equal(s.circuit, 'open'); assert.equal(m2.recoverOnStart().interrupted, 0, 'idempotent'); void m; b.close()
})

test('standard jobs reuse the existing mechanisms: observations, delivery reaping, challenge expiry, VERIFIED backups with retention; integrity failure is reported (never "fixed"); nothing restores a ledger, retries an effect or deletes evidence', async () => {
  const h = await ownerHarness(); const dir = tmp('dh38-bk-'); const tg = (await import('./d38-helpers.mjs')).createFakeTelegram({ clock: h.clock.now }); const delivery = new TelegramDelivery({ ledger: h.ledger, transport: tg.transport, chatId: 1001 })
  const a = api(h, 'mt'); h.block(a); const ch = h.ask(a, 'unblock'); const ctx = { ledger: h.ledger, adapters: h.adapters, delivery, backupDir: dir, retain: 2, backupOpts: { freeMb: () => 1e9, minFreeMb: 0 } }
  const m = new Maintenance({ ledger: h.ledger, jobs: standardJobs(ctx) }); const r = await m.tick(); assert.deepEqual(r.ran.map((x) => [x.job, x.ok]), [['observe', true], ['notification_maintenance', true], ['ledger_backup', true], ['ledger_integrity', true], ['wal_checkpoint', true]])
  assert.equal(h.projection.health().backup.status, 'current'); assert.equal(h.projection.health().controller.status, 'unknown', 'INTENTIONAL CHANGE (C-L4): a maintenance / observer pass says nothing about engine progression'); assert.equal(h.projection.health().controller.components.observers.status, 'current'); assert.equal(h.projection.governors().subscription.state.status, 'current')
  h.clock.advance(11 * MIN); await m.tick(); assert.equal(h.ledger.db.prepare("SELECT status, withdrawn_reason FROM owner_challenges WHERE challenge_id=?").get(ch.challenge.challenge_id).withdrawn_reason, 'EXPIRED')
  for (let i = 0; i < 4; i += 1) { h.clock.advance(7 * 3600_000); await m.tick() } assert.ok(readdirSync(dir).filter((f) => f.endsWith('.manifest.json')).length <= 2, 'bounded retention')
  h.clock.advance(7 * 3600_000); const bad = new Maintenance({ ledger: h.ledger, jobs: standardJobs({ ...ctx, backupDir: undefined }).filter((j) => j.name === 'ledger_backup') }); assert.equal((await bad.tick()).ran[0].ok, false)
  const witness = { read: () => ({ ledger_id: h.ledger.meta('ledger_id'), authority_seq: 10 ** 9, trusted: true, source: 'TEST' }) }; const g = standardJobs({ ...ctx, witness }).find((j) => j.name === 'ledger_integrity'); assert.equal((await g.run()).code, 'LEDGER.ROLLBACK_DETECTED')
  const code = src('ops/maintenance.mjs').replace(/\/\/.*$/gm, ''); assert.ok(!/recoverLedger|restore|UPDATE evidence|DELETE FROM|reconcileIntent|authorizeIntent|merge_pull|production_|spawn|child_process/.test(code.replace(/'restore'/g, '')), 'maintenance has no restore / effect / delete / process path')
  assert.ok(!/session-runner|launcher|adapters\.session|runSession|subscription-governor|anthropic|claude/i.test(code.replace(/adapters\.subscription/g, '')), 'zero AI: no session, launcher or model import'); h.close()
})

test('startup order: exclusion first (a second controller, a pending restore journal or a stale ledger STOP everything), then owner enforcement, delivery recovery, inbound reconcile, maintenance recovery', async () => {
  const h = await ownerHarness(); const dir = tmp('dh38-start-'); mkdirSync(dir, { recursive: true }); const lockFile = path.join(dir, 'controller.lock')
  const tg = (await import('./d38-helpers.mjs')).createFakeTelegram({ clock: h.clock.now }); const delivery = new TelegramDelivery({ ledger: h.ledger, transport: tg.transport, chatId: 1001 }); const maintenance = new Maintenance({ ledger: h.ledger, jobs: standardJobs({ ledger: h.ledger, adapters: h.adapters }) })
  const od = new OwnerDecisions({ ledger: h.ledger, engine: h.engine, policy: h.policy, ownerKeyIds: [h.ownerKeyId] })
  h.ledger.db.prepare("INSERT INTO outbox(task_id,kind,dedupe_key,payload_json,status,next_attempt_at,created_at) VALUES (NULL,'completion','s1','{}','pending',0,0)").run(); h.ledger.db.prepare("INSERT INTO notification_deliveries(outbox_id,transport,audience,severity,state,next_attempt_at,created_at,updated_at) VALUES (1,'telegram','owner','milestone','sending',0,0,0)").run()
  const s = await startOps({ engine: h.engine, lockFile, decisions: od, delivery, maintenance }); assert.equal(s.ok, true); assert.equal(s.steps.owner_enforcement.enforced, true); assert.deepEqual(s.steps.deliveries, { claimed_requeued: 0, sending_marked_ambiguous: 1 })
  const second = await startOps({ engine: h.engine, lockFile, decisions: od, delivery, maintenance }); assert.equal(second.ok, false); assert.match(second.code, /LOCK/, 'a second controller never starts')
  s.release(); const witness = { read: () => ({ ledger_id: h.ledger.meta('ledger_id'), authority_seq: 10 ** 9, trusted: true }) }; const stale = await startOps({ engine: h.engine, lockFile, witness }); assert.equal(stale.ok, false); assert.equal(stale.code, 'LEDGER.ROLLBACK_DETECTED', 'a ledger behind its witness refuses to run')
  void recoverOnStart; void Ledger; void opsHarness; h.close()
})
