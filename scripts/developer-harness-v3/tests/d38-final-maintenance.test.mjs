// D3.8 FINAL TARGETED REMEDIATION — NF-8 (alert fatigue from flapping dependencies) and the hung-job registration half of NF-7. SIMULATED: in-memory ledgers, fixture clock.
//
// ORIGINAL FAILURE (independent delta review): every time a flapping dependency re-opened a maintenance circuit the owner got a NEW opening alert (`maintenance:<job>:open:<time>`). A dependency that fails,
// recovers and fails again every ten minutes therefore produced an alert every ten minutes.
//
// Now a flapping dependency is ONE persisted INCIDENT: the first opening and any DISTINCT failure code alert at once; everything else is consolidated into at most one reminder per day that states how often the
// dependency has recovered and failed again; ONE recovery notice follows after a quiet period. Prolonged degradation is never concealed, only never repeated; the circuit / probe logic and every
// engineering budget are untouched.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { bareNotify, createProjection } from './d38-helpers.mjs'
import { Maintenance, MAINT_DEFAULTS } from '../ops/maintenance.mjs'

const MIN = 60_000; const HOUR = 60 * MIN; const DAY = 24 * HOUR
const job = (name, run, over = {}) => ({ name, intervalMs: MIN, maxRunsPerWindow: 100000, windowMs: DAY, recovery: 'probe', run, ...over })
const alerts = (L) => L.db.prepare("SELECT outbox_id, dedupe_key key, json_extract(payload_json,'$.code') code, json_extract(payload_json,'$.state') state, json_extract(payload_json,'$.reopens') reopens FROM outbox WHERE kind='maintenance_alert' AND json_extract(payload_json,'$.job')='dep' ORDER BY outbox_id").all()
const snapshotBudgets = (L) => JSON.stringify({ rb: L.db.prepare('SELECT COUNT(*) c FROM retry_budgets').get().c, sus: L.db.prepare('SELECT COUNT(*) c FROM suspensions').get().c, m: L.db.prepare("SELECT key, value FROM meta WHERE key LIKE 'epoch%' OR key LIKE 'session_offset%' OR key LIKE 'suspension_gen%' ORDER BY key").all().map((x) => ({ ...x })), ch: L.db.prepare('SELECT COUNT(*) c FROM owner_challenges').get().c })
/** One flap cycle: three failures open the circuit, then (after the cool-down) one probe passes and closes it. */
async function flapOnce(b, m, state) {
  state.healthy = false; for (let i = 0; i < 3; i += 1) { await m.tick(); b.clock.advance(MIN) }
  state.healthy = true; b.clock.advance(MAINT_DEFAULTS.cooldownBaseMs + MIN); await m.tick(); b.clock.advance(MIN)
}

test('NF-8 / a dependency that FLAPS 12 times is ONE incident: exactly one opening alert, the reopen count is persisted, and recovery logic is unchanged (every cycle still opens and then closes by itself) [ORIGINAL: one alert per opening = 12]', async () => {
  const b = bareNotify(); const st = { healthy: false }; const m = new Maintenance({ ledger: b.L, jobs: [job('dep', async () => (st.healthy ? { ok: true } : { ok: false, code: 'BACKUP.STORAGE_INSUFFICIENT' }))], cfg: { failuresToOpen: 3 } })
  for (let c = 0; c < 12; c += 1) { await flapOnce(b, m, st); assert.equal(m.state('dep').circuit, 'closed', `cycle ${c}: the circuit still closes by itself on a passing probe`) }
  const al = alerts(b.L); assert.equal(al.length, 1, `ONE alert for the whole incident (${al.map((a) => a.key)})`); assert.match(al[0].key, /^maintenance:dep:open:/); const s = m.state('dep')
  assert.equal(s.incident_reopens, 11, 'the 11 reopenings after the first are counted, not announced'); assert.ok(s.incident_started_at !== null); assert.equal(s.circuit_opens, 0, 'the cool-down growth still resets on every recovery (recovery is not weakened)'); b.close()
})

test('NF-8 / restart: the incident is persisted per job, so a restart at ANY point of the flapping neither forgets the incident nor re-announces it', async () => {
  const b = bareNotify(); const st = { healthy: false }; const jobs = [job('dep', async () => (st.healthy ? { ok: true } : { ok: false, code: 'BACKUP.STORAGE_INSUFFICIENT' }))]
  let m = new Maintenance({ ledger: b.L, jobs, cfg: { failuresToOpen: 3 } })
  for (let c = 0; c < 10; c += 1) { await flapOnce(b, m, st); m = new Maintenance({ ledger: b.L, jobs, cfg: { failuresToOpen: 3 } }); m.recoverOnStart() }
  assert.equal(alerts(b.L).length, 1); assert.equal(m.state('dep').incident_reopens, 9); b.close()
})

test('NF-8 / prolonged degradation is NOT concealed: flapping for 3 days yields the opening alert plus at most one consolidated reminder per day, which states the reopen count', async () => {
  const b = bareNotify(); const st = { healthy: false }; const m = new Maintenance({ ledger: b.L, jobs: [job('dep', async () => (st.healthy ? { ok: true } : { ok: false, code: 'BACKUP.STORAGE_INSUFFICIENT' }))], cfg: { failuresToOpen: 3 } })
  const end = b.clock.now() + 3 * DAY; while (b.clock.now() < end) await flapOnce(b, m, st)
  const al = alerts(b.L); assert.equal(al[0].key.startsWith('maintenance:dep:open:'), true); const rest = al.slice(1); assert.ok(rest.length >= 2 && rest.length <= 3, `at most one reminder per day (${rest.length})`)
  assert.ok(rest.every((a) => /^maintenance:dep:remind:/.test(a.key))); assert.ok(rest.every((a) => /recovered and failed again \d+ time\(s\)/.test(a.state)), 'the reminder says it is flapping and how often'); assert.ok(rest.every((a) => a.reopens >= 1))
  const days = new Set(rest.map((a) => a.key.split(':').at(-1))); assert.equal(days.size, rest.length, 'one per day-bucket, never two in a day'); b.close()
})

test('NF-8 / a DISTINCT failure code inside the incident is new information: it alerts at once (once); the same code repeating does not', async () => {
  const b = bareNotify(); let code = 'BACKUP.STORAGE_INSUFFICIENT'; let healthy = false; const m = new Maintenance({ ledger: b.L, jobs: [job('dep', async () => (healthy ? { ok: true } : { ok: false, code }))], cfg: { failuresToOpen: 3 } }); const st = { get healthy() { return healthy }, set healthy(v) { healthy = v } }
  await flapOnce(b, m, st); await flapOnce(b, m, st); assert.equal(alerts(b.L).length, 1)
  code = 'LEDGER.ROLLBACK_DETECTED'; await flapOnce(b, m, st); assert.equal(alerts(b.L).length, 2, 'a different problem is announced immediately'); assert.match(alerts(b.L)[1].key, /^maintenance:dep:code:/)
  await flapOnce(b, m, st); await flapOnce(b, m, st); assert.equal(alerts(b.L).length, 2, 'the same new code repeating is the same incident again'); b.close()
})

test('NF-8 / recovery: after the quiet period the incident ENDS with ONE recovery notice (only because the owner had been told); a later failure is a NEW incident with its own opening alert; a blip that never opened a circuit announces nothing', async () => {
  const b = bareNotify(); const st = { healthy: false }; const m = new Maintenance({ ledger: b.L, jobs: [job('dep', async () => (st.healthy ? { ok: true } : { ok: false, code: 'BACKUP.STORAGE_INSUFFICIENT' }))], cfg: { failuresToOpen: 3 } })
  for (let c = 0; c < 3; c += 1) await flapOnce(b, m, st); assert.equal(alerts(b.L).length, 1)
  st.healthy = true; for (let i = 0; i < 9; i += 1) { b.clock.advance(MAINT_DEFAULTS.incidentQuietMs / 6); await m.tick() }
  const al = alerts(b.L); assert.equal(al.length, 2); assert.equal(al[1].code, 'DEPENDENCY_RECOVERED'); assert.equal(al[1].state, 'recovered'); assert.equal(m.state('dep').incident_started_at, null); assert.equal(m.state('dep').incident_reopens, 0)
  for (let i = 0; i < 6; i += 1) { b.clock.advance(HOUR); await m.tick() } assert.equal(alerts(b.L).length, 2, 'no repeated recovery notice')
  b.clock.advance(MIN); await flapOnce(b, m, st); assert.equal(alerts(b.L).length, 3); assert.match(alerts(b.L)[2].key, /^maintenance:dep:open:/, 'a NEW incident announces itself')
  // a blip: one or two failures that never open the circuit leave no incident and no alert
  const c = bareNotify(); const sc = { healthy: false }; const mc = new Maintenance({ ledger: c.L, jobs: [job('dep', async () => (sc.healthy ? { ok: true } : { ok: false, code: 'X.BLIP' }))], cfg: { failuresToOpen: 3 } })
  await mc.tick(); c.clock.advance(MIN); sc.healthy = true; for (let i = 0; i < 5; i += 1) { c.clock.advance(MIN); await mc.tick() } assert.equal(alerts(c.L).length, 0); assert.equal(mc.state('dep').incident_started_at, null); c.close(); b.close()
})

test('NF-8 / maintenance incidents never touch an engineering budget or an owner decision; genuine owner blockers and production incidents are unaffected by consolidation; the projection shows the incident', async () => {
  const b = bareNotify(); const st = { healthy: false }; const m = new Maintenance({ ledger: b.L, jobs: [job('dep', async () => (st.healthy ? { ok: true } : { ok: false, code: 'BACKUP.STORAGE_INSUFFICIENT' }))], cfg: { failuresToOpen: 3 } })
  const before = snapshotBudgets(b.L); for (let c = 0; c < 4; c += 1) await flapOnce(b, m, st); assert.equal(snapshotBudgets(b.L), before, 'no suspension, epoch, session offset, retry budget or owner challenge was read-modified')
  b.emit('production_incident', { release_id: 'rel-x', code: 'HEALTH_CHECK_FAILED', state: 'open' }, { key: 'inc-x' }); b.emit('genuine_blocker', { task_id: 'tb', state_revision: 1, reason: 'OWNER_AUTH_EXPIRED', codes: ['AUTH.X'] }, { taskId: 'tb', key: 'blk-tb' })
  const pending = b.rows("audience='owner' AND state='pending'"); assert.ok(pending.some((r) => r.severity === 'incident'), 'the production incident is queued at once'); assert.ok(pending.some((r) => r.group_key?.startsWith('blocker:tb')), 'the genuine owner blocker is queued at once')
  const P = createProjection({ ledger: b.L, clock: b.clock.now }); const row = P.health().maintenance.find((x) => x.job === 'dep'); assert.equal(row.incident_reopens, 3); assert.ok(row.incident_started_at !== null); b.close()
})

test('NF-7 / a HUNG job is never started beside itself: a timeout records the failure, the job stays IN FLIGHT until it really returns, the maintenance component reports JOB_HUNG, and the job runs again only after the late completion', async () => {
  const b = bareNotify(); let starts = 0; let release; const hang = () => new Promise((resolve) => { release = () => resolve({ ok: true }) })
  const m = new Maintenance({ ledger: b.L, jobs: [job('dep', async () => { starts += 1; return hang() })], cfg: { jobTimeoutMs: 40, failuresToOpen: 3 } })
  const r1 = await m.tick(); assert.equal(r1.ran[0].ok, false); assert.equal(r1.ran[0].code, 'JOB.TIMEOUT'); assert.equal(m.state('dep').last_code, 'JOB.TIMEOUT')
  for (let i = 0; i < 6; i += 1) { b.clock.advance(2 * MIN); const r = await m.tick(); assert.deepEqual(r.skipped.find((x) => x.job === 'dep'), { job: 'dep', why: 'IN_FLIGHT' }) }
  assert.equal(starts, 1, 'never started a second time while the first call can still complete')
  const beat = b.L.db.prepare("SELECT payload_json FROM controller_observations WHERE kind='controller_heartbeat' AND subject='maintenance' ORDER BY obs_id DESC LIMIT 1").get(); assert.equal(JSON.parse(beat.payload_json).code, 'JOB_HUNG'); assert.deepEqual(JSON.parse(beat.payload_json).hung, ['dep'])
  release(); await new Promise((r) => setTimeout(r, 15)); b.clock.advance(2 * MIN); const r2 = await m.tick(); assert.equal(starts, 2, 'after the late completion the job is eligible again'); release(); await new Promise((r) => setTimeout(r, 15)); void r2; b.close()
})
