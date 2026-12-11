// D3.8 REMAINING BOUNDARY CORRECTIONS G-1 .. G-6 (independent targeted verification of the final remediation). SIMULATED: temp ledgers, isolated TEST owner keys, fixture clock, fake Telegram, no network.
//
// ORIGINAL FAILURES (reproduced by the independent reviewer on candidate aedbafef / HEAD 5707463e; this file re-creates each one with disposable fixtures):
//   G-1  restore reconciliation trusted MUTABLE meta (`ops:revocation_reconciled_for/at`, `restored_from`): a second ledger handle could mark a restored ledger "reconciled" (or erase its restore marker) and a decision
//        signed by a REVOKED key was then accepted without any read of the revocation source.
//   G-2  `Maintenance.tick()` returns at the job's own timeout while the UNDERLYING job keeps running; the driver tracked the enclosing tick only, so shutdown released controller exclusion with a job still able to write.
//   G-3  a malformed entry in a revocation snapshot was silently skipped and the rest applied as authoritative.
//   G-4  flapping Telegram polling raised a new "failing" alert AND a new "recovered" notice on every cycle.
//   G-5  `/notices all` paginated with a cursor that silently switched back to important-only notices.
//   G-6  ordinary database write access can fabricate authority-SHAPED rows (SQL cannot verify a signature) — a documented residual (R-D38-11), pinned here so the documentation cannot overclaim.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { copyFileSync, mkdtempSync, readFileSync, readdirSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { ownerHarness, botHarness, api, tmp, Ledger, OwnerDecisions, issueChallenge, signOwnerDecision, fanOut, enqueueOutbox, createFanoutNotifier, restoreUnderSeal } from './d38-helpers.mjs'
import { createBackup, listBackups, sealAfterRestore } from '../orchestrator/ledger/disaster-recovery.mjs'
import { restoreState } from '../ops/owner/challenge.mjs'
import { Maintenance } from '../ops/maintenance.mjs'
import { SimulatedController } from '../ops/sim/controller-driver.mjs'
import { readInbound, noteInboundFailure, noteInboundOk, INBOUND_DEFAULTS } from '../ops/telegram/inbound-health.mjs'
import { parseNoticesArg } from '../ops/telegram/bot.mjs'

const V3 = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const MIN = 60_000; const HOUR = 60 * MIN; const DAY = 24 * HOUR
const tmpd = (p = 'dh38-g-') => mkdtempSync(path.join(os.tmpdir(), p))
const tick = (ms = 5) => new Promise((r) => setTimeout(r, ms))
/** A simulated independently maintained revocation source (what an owner-controlled custodian would run in D3.9). `trusted` is SELF-ASSERTED here: it is NOT authenticated evidence. */
const revSource = (h, R, ids = [], over = {}) => ({ trusted: over.trusted ?? true, ids, down: false, read() { if (this.down || over.throws) throw new Error('unreadable'); return { ledger_id: over.ledger_id ?? R.meta('ledger_id'), revoked_key_ids: over.entries ?? [...this.ids], as_of: over.as_of ?? h.clock.now(), trusted: true } }, record(id) { if (!this.ids.includes(id)) this.ids.push(id) } })

/** A ledger RESTORED (through the real seal) from a backup taken BEFORE a key was revoked. Decisions use `cancel` (needs no engine) so "accepted" is directly observable as a cancelled task. */
async function restored() {
  const h = await ownerHarness(); const a = api(h, 'g1'); h.block(a); const dir = tmpd(); assert.ok(createBackup(h.ledger, dir, { freeMb: () => 1e9, minFreeMb: 0 }).ok); const m = listBackups(dir).manifests[0]
  const live = revSource(h, h.ledger, []); const od1 = new OwnerDecisions({ ledger: h.ledger, engine: h.engine, policy: h.policy, ownerKeyIds: [h.ownerKeyId], validate: h.authority?.evidence?.validateEvidence, revocationSource: live }); od1.install(); od1.revokeOwnerKey(h.ownerKeyId, 'COMPROMISED') // AFTER the backup
  const file = path.join(dir, 'restored.sqlite'); copyFileSync(path.join(dir, m.file), file); const R = Ledger.open(file, { clock: h.clock.now }); const sg = await restoreUnderSeal(h, R, file, m) // D3.9-R2 (H1 + doc 63 §5, intentional): admitted, sealed, owner path behind the verified gate
  assert.equal(R.meta(`ops:owner_key_revoked:${h.ownerKeyId}`), null, 'the restored ledger genuinely does NOT know about the revocation')
  const mk = (src = null) => { const od = new OwnerDecisions({ ledger: R, engine: null, policy: h.policy, ownerKeyIds: [h.ownerKeyId], validate: h.authority?.evidence?.validateEvidence, sealGate: sg.sealGate, ...(src ? { revocationSource: src } : {}) }); od.install(); return od }
  const ch = issueChallenge(R, h.policy, { taskId: a, action: 'cancel', channel: 'dashboard' }); assert.ok(ch.ok, JSON.stringify(ch))
  const env = signOwnerDecision({ document: ch.document, claimedId: ch.challenge.challenge_id, keyDir: h.dirs.keys, keyId: h.ownerKeyId, confirm: () => true, now: h.clock.now(), issuerIdentity: h.ownerIdentity }).envelope
  const reissue = () => { const c = issueChallenge(R, h.policy, { taskId: a, action: 'cancel', channel: 'dashboard' }); assert.ok(c.ok, JSON.stringify(c)); return signOwnerDecision({ document: c.document, claimedId: c.challenge.challenge_id, keyDir: h.dirs.keys, keyId: h.ownerKeyId, confirm: () => true, now: h.clock.now(), issuerIdentity: h.ownerIdentity }).envelope } // what an attacker/owner does after the tamper: ask again
  const second = () => Ledger.open(file, { clock: h.clock.now }) // ANOTHER ordinary handle on the same file (it runs the schema's triggers; it is not a hostile file holder)
  return { h, R, a, m, mk, env, live, file, second, reissue, sg, source: (ids = [], over = {}) => revSource(h, R, ids, over), close: () => { sg.close(); R.close(); h.close() } }
}
const cancelled = (x) => x.R.getTask(x.a).cancelled

// ================================================================================================ G-1
test('G-1 / the reviewer\'s EXACT scenario: a SECOND handle writes the old reconciliation markers and erases the restore marker; a fresh controller still refuses a decision signed by the revoked key [ORIGINAL: the decision was ACCEPTED with no read of the revocation source]', async () => {
  const x = await restored(); const s2 = x.second()
  // what the independent review did through an ordinary handle: forge "already reconciled for this restore", then erase the restore provenance mirror
  s2.setMeta('ops:revocation_reconciled_for', s2.meta('restored_from')); s2.setMeta('ops:revocation_reconciled_at', x.h.clock.now())
  s2.db.prepare("DELETE FROM meta WHERE key IN ('restored_from','restored_at')").run(); assert.equal(s2.meta('restored_from'), null)
  assert.equal(restoreState(x.R).restored, true, 'the restore is still PROVEN by the append-only provenance')
  const env = x.reissue() // a challenge ASKED AFTER the tamper (so it carries whatever restore epoch the tampered ledger reports)
  // (1) no source at all
  const od = x.mk(); const r = od.submit(env); assert.deepEqual([r.ok, r.code], [false, 'OWNER.REVOCATION_RECONCILIATION_REQUIRED']); assert.equal(cancelled(x), 0)
  // (2) a source is configured but unreadable: the forged markers cannot stand in for a read
  const dark = x.source([], { throws: true }); const od2 = x.mk(dark); const r2 = od2.submit(env); assert.deepEqual([r2.ok, r2.code], [false, 'OWNER.REVOCATION_SOURCE_UNREADABLE']); assert.equal(cancelled(x), 0)
  // (3) the real source: reconciliation brings the revocation back and the revoked key stays refused
  const good = x.source([x.h.ownerKeyId]); const od3 = x.mk(good); const r3 = od3.submit(env); assert.deepEqual([r3.ok, r3.code], [false, 'OWNER.KEY_REVOKED']); assert.equal(cancelled(x), 0)
  s2.close(); x.close()
})

test('G-1 / restore provenance cannot be deleted or rewritten through another handle (append-only), and a LEGITIMATE repeated restore simply appends: the epoch moves forward and reconciliation is required again', async () => {
  const x = await restored(); const s2 = x.second(); const E = /LEDGER\.RECOVERY_HISTORY_APPEND_ONLY/
  assert.throws(() => s2.db.prepare("DELETE FROM recovery_history WHERE kind='ledger_restored'").run(), E); assert.throws(() => s2.db.prepare("UPDATE recovery_history SET detail_json='{}' WHERE kind='ledger_restored'").run(), E); assert.throws(() => s2.db.prepare('DELETE FROM recovery_history').run(), E)
  const before = restoreState(x.R); assert.equal(before.count, 1); assert.match(before.epoch, /^r1:[0-9a-f]{64}$/)
  const src = x.source([x.h.ownerKeyId]); const od = x.mk(src); assert.equal(od.reconcileRevocations().ok, true); assert.equal(od.submit(x.env).code, 'OWNER.KEY_REVOKED')
  // a second legitimate restore (a different backup) appends another provenance row
  const m2 = { ...x.m, file: 'second.sqlite', sha256: 'b'.repeat(64) }; sealAfterRestore(x.R, { manifest: m2, admission: x.h.restoreAuthority.admit({ ledgerIdentity: x.R.meta('ledger_id'), manifestSha256: m2.sha256, at: x.h.clock.now() }) }); const after = restoreState(x.R); assert.equal(after.count, 2); assert.notEqual(after.epoch, before.epoch)
  // D3.9-R2 (doc 63 §5, intentional addition): until the NEW epoch is sealed the owner path is closed by the seal gate itself; the reader then seals the admitted second restore
  assert.equal(od.submit(x.env).code, 'OWNER.RESTORE_SEAL_NOT_VERIFIED'); assert.deepEqual(await x.sg.sealGate.ensure(), { ok: true })
  src.down = true; const r = od.submit(x.env); assert.deepEqual([r.ok, r.code], [false, 'OWNER.REVOCATION_SOURCE_UNREADABLE'], 'the earlier reconciliation was for the EARLIER epoch: with the source dark the path is closed again')
  src.down = false; assert.equal(od.reconcileRevocations().ok, true); assert.equal(od.submit(x.env).code, 'OWNER.KEY_REVOKED', 'and once reconciled for the NEW epoch the revoked key is refused again')
  s2.close(); x.close()
})

test('G-1 / reconciliation is PRIVATE to the initialized instance: a restart (new instance), an alternate handle and an unreadable source all start UNRECONCILED; there is no persisted marker and no settable flag', async () => {
  const x = await restored(); const src = x.source([x.h.ownerKeyId]); const od1 = x.mk(src); const rec = od1.reconcileRevocations()
  assert.deepEqual([rec.ok, rec.merged, rec.source_assurance], [true, 1, 'SIMULATED_SELF_ASSERTED'], 'the result never claims authenticated live evidence (R-D38-13 / D3.9)')
  assert.equal(x.R.db.prepare("SELECT COUNT(*) c FROM meta WHERE key LIKE 'ops:revocation_reconciled%'").get().c, 0, 'nothing authoritative is persisted')
  // a restart / alternate handle: a NEW instance with the source now dark cannot inherit the earlier success
  src.down = true; const od2 = x.mk(src); assert.equal(od2.install().revocation, 'reconciliation_required'); assert.equal(od2.submit(x.env).code, 'OWNER.REVOCATION_SOURCE_UNREADABLE')
  // re-initializing the SAME instance (install is called on every controller start) also drops its earlier reconciliation
  src.down = false; const od3 = x.mk(src); assert.equal(od3.reconcileRevocations().ok, true); assert.equal(od3.install().revocation, 'reconciliation_required')
  // no caller-settable authority: nothing named like a flag / source / marker exists on the object, and assigning one is inert
  for (const k of Object.getOwnPropertyNames(od3)) assert.ok(!/recon|revocationSource|revocationMaxAge|trusted/i.test(k), `no settable reconciliation property (${k})`)
  const bare = x.mk(); bare.revocationSource = src; bare.reconciled = true; bare.revocationReconciled = true; assert.equal(bare.reconcileRevocations().code, 'OWNER.REVOCATION_SOURCE_NOT_CONFIGURED'); assert.equal(bare.submit(x.env).code, 'OWNER.REVOCATION_RECONCILIATION_REQUIRED')
  x.close()
})

test('G-1 / source failure modes stay fail-closed for a restored ledger: untrusted, foreign ledger id, stale, unreadable — and the reconciliation window expires', async () => {
  const x = await restored()
  for (const [name, over, code] of [['untrusted source', { trusted: false }, 'OWNER.REVOCATION_SOURCE_UNTRUSTED'], ['foreign ledger', { ledger_id: 'someone-else' }, 'OWNER.REVOCATION_SOURCE_LEDGER_MISMATCH'], ['stale', { as_of: x.h.clock.now() - 2 * HOUR }, 'OWNER.REVOCATION_STATE_STALE'], ['unreadable', { throws: true }, 'OWNER.REVOCATION_SOURCE_UNREADABLE']]) {
    const od = x.mk(x.source([], over)); const r = od.submit(x.env); assert.deepEqual([name, r.ok, r.code], [name, false, code]); assert.equal(cancelled(x), 0, name)
  }
  const src = x.source([]); const od = x.mk(src); assert.equal(od.reconcileRevocations().ok, true); x.h.clock.advance(2 * HOUR); src.down = true; assert.equal(od.submit(x.env).code, 'OWNER.REVOCATION_SOURCE_UNREADABLE', 'freshness: a reconciliation older than the bound no longer counts')
  x.close()
})

// ================================================================================================ G-3
test('G-3 / a snapshot with ANY malformed, inconsistent or invalid entry is rejected AS A WHOLE: nothing is merged, nothing is remembered, the owner path stays closed [ORIGINAL: invalid entries were skipped and the rest applied]', async () => {
  const x = await restored(); const K = x.h.ownerKeyId; const revoked = (k) => x.R.meta(`ops:owner_key_revoked:${k}`)
  const bad = [['non-string entry', [K, 123]], ['empty string', [K, '']], ['null entry', [K, null]], ['object entry', [K, { id: 'x' }]], ['over-long (> 128, the envelope key-id limit)', [K, 'k'.repeat(129)]], ['must start alphanumeric', [K, '-lead']], ['outside the key-id alphabet', [K, 'a b']], ['path-like', [K, '../x']], ['newline', [K, 'a\nb']], ['duplicate', [K, K]], ['mixed valid then invalid', ['good-1', 'good-2', K, 42]]]
  for (const [name, entries] of bad) {
    const od = x.mk(x.source([], { entries })); const r = od.reconcileRevocations(); assert.deepEqual([name, r.ok, r.code], [name, false, 'OWNER.REVOCATION_SNAPSHOT_INVALID'])
    assert.equal(revoked(K), null, `${name}: the valid revocation inside a bad snapshot was NOT applied`); assert.equal(revoked('good-1'), null, name)
    assert.equal(od.submit(x.env).ok, false, name); assert.equal(cancelled(x), 0, name)
  }
  // every key id the evidence verifier can accept is listable (a legitimate id with a slash or 128 chars must not invalidate the snapshot)
  const okIds = ['owner-2026/a', 'k'.repeat(128), 'a.b:c_d-e']; const good = x.mk(x.source([], { entries: okIds })); assert.deepEqual([good.reconcileRevocations().ok, x.R.meta(`ops:owner_key_revoked:${okIds[0]}`) !== null], [true, true])
  // shape failures at the snapshot level
  for (const [name, mkSrc] of [['not an array', (s) => ({ ...s, read: () => ({ ...s.read(), revoked_key_ids: 'abc' }) })], ['missing as_of', (s) => ({ ...s, read: () => ({ ...s.read(), as_of: undefined }) })], ['null snapshot', (s) => ({ ...s, read: () => null })]]) {
    const base = x.source([]); const od = x.mk(mkSrc({ trusted: true, read: () => base.read() })); assert.equal(od.reconcileRevocations().code, 'OWNER.REVOCATION_SOURCE_UNREADABLE', name)
  }
  const huge = x.mk(x.source([], { entries: Array.from({ length: 10_001 }, (_, i) => `k${i}`) })); assert.equal(huge.reconcileRevocations().code, 'OWNER.REVOCATION_SNAPSHOT_INVALID', 'an absurd snapshot is refused (bounded)')
  // a previously valid reconciliation does not survive a later INVALID snapshot from the same source
  let entries = []; const src = x.source([], {}); const live = { trusted: true, read: () => ({ ...src.read(), revoked_key_ids: entries }) }; const od = x.mk(live); assert.equal(od.reconcileRevocations().ok, true); entries = [K, 7]
  assert.equal(od.reconcileRevocations().code, 'OWNER.REVOCATION_SNAPSHOT_INVALID'); assert.equal(od.submit(x.env).code, 'OWNER.REVOCATION_SNAPSHOT_INVALID', 'the gate re-reads, finds the invalid snapshot and refuses'); assert.equal(cancelled(x), 0)
  x.close()
})

test('G-3 / an INTERRUPTED reconciliation (a write fails midway) rolls back completely: no partial revocation list, no remembered success, the owner path stays closed; a retry then succeeds', async () => {
  const x = await restored(); const K = x.h.ownerKeyId; const real = x.R.setMeta.bind(x.R); let n = 0
  x.R.setMeta = (k, v) => { if (String(k).startsWith('ops:owner_key_revoked:') && (n += 1) === 2) throw new Error('simulated interruption'); return real(k, v) }
  const od = x.mk(x.source([], { entries: ['first-key', K, 'third-key'] })); const r = od.reconcileRevocations(); assert.deepEqual([r.ok, r.code], [false, 'OWNER.REVOCATION_RECONCILIATION_INTERRUPTED'])
  assert.equal(x.R.meta('ops:owner_key_revoked:first-key'), null, 'the first merge was rolled back with the rest'); assert.equal(x.R.meta(`ops:owner_key_revoked:${K}`), null)
  assert.equal(od.submit(x.env).ok, false); assert.equal(cancelled(x), 0); x.R.setMeta = real
  assert.equal(od.reconcileRevocations().ok, true, 'after the interruption a retry succeeds'); assert.equal(x.R.meta(`ops:owner_key_revoked:${K}`) !== null, true); assert.equal(od.submit(x.env).code, 'OWNER.KEY_REVOKED')
  // the restore epoch moving while the source is being read is also refused (nothing remembered for an epoch that no longer holds)
  const y = await restored(); const od2 = y.mk({ trusted: true, read: () => { sealAfterRestore(y.R, { manifest: { ...y.m, file: 'x.sqlite', sha256: 'c'.repeat(64) } }); return { ledger_id: y.R.meta('ledger_id'), revoked_key_ids: [], as_of: y.h.clock.now(), trusted: true } } })
  assert.equal(od2.reconcileRevocations().code, 'OWNER.RESTORE_EPOCH_CHANGED_DURING_RECONCILIATION'); y.close(); x.close()
})

// ================================================================================================ G-2
test('G-2 / a maintenance job that EXCEEDS its own timeout is still outstanding work: shutdown retains exclusion, a replacement is refused, the late write happens while exclusion is held, and exclusion is released only when the job really returns [ORIGINAL: released at once — the enclosing tick had returned]', async () => {
  const h = await botHarness({ config: 'p8', p9: true }); h.adapters.notifier = createFanoutNotifier(h.ledger)
  const out = { release: null }; const slow = { name: 'slow', intervalMs: 1000, maxRunsPerWindow: 1000, windowMs: DAY, recovery: 'probe', run: () => new Promise((resolve) => { out.release = () => { h.ledger.setMeta('g2:late_write', 'late'); resolve({ ok: true }) } }) }
  const maintenance = new Maintenance({ ledger: h.ledger, jobs: [slow], cfg: { jobTimeoutMs: 20 } }); const lockFile = path.join(tmp('dh38-g2-'), 'controller.lock')
  const make = () => new SimulatedController({ engine: h.engine, ledger: h.ledger, clock: h.clock, lockFile, decisions: h.od, maintenance, cfg: { chainDeadlineMs: 80, shutdownGraceMs: 60 } })
  const ctl = make(); assert.equal((await ctl.start()).ok, true)
  const round = await ctl.round(); assert.equal(round.maintenance.ran?.[0]?.code, 'JOB.TIMEOUT', 'tick() returned at the job timeout'); assert.deepEqual(ctl.inflight(), [], 'the enclosing chain is NOT in flight any more (the original blind spot)')
  assert.deepEqual(maintenance.outstanding(), ['slow'], 'but the UNDERLYING job has not returned'); assert.deepEqual(ctl.outstanding(), ['maintenance_job:slow'])
  const down = await ctl.shutdown(); assert.deepEqual([down.stopped, down.exclusion_retained, down.hung_after_grace], [true, true, ['maintenance_job:slow']], 'reported honestly: not cancelled, still outstanding'); assert.equal(ctl.exclusionRetained, true)
  const refused = await make().start(); assert.equal(refused.ok, false, 'a replacement controller is not admitted while the job can still write'); assert.deepEqual(await ctl.start(), { ok: false, code: 'DRIVER.EXCLUSION_RETAINED' })
  assert.equal(h.ledger.meta('g2:late_write'), null); out.release(); await tick(20)
  assert.equal(h.ledger.meta('g2:late_write'), 'late', 'the late mutation happened — while exclusion was still held'); assert.equal(ctl.exclusionRetained, false, 'released when (and only when) the underlying job returned'); assert.deepEqual(maintenance.outstanding(), [])
  assert.deepEqual([maintenance.state('slow').last_outcome, maintenance.state('slow').last_code], ['failed', 'JOB.TIMEOUT'], 'the late success does not rewrite the recorded timeout')
  const next = make(); assert.equal((await next.start()).ok, true, 'clean subsequent controller start-up'); assert.equal((await next.shutdown()).exclusion_retained, false); h.close()
})

test('G-2 / a job that finishes INSIDE the shutdown grace holds nothing; an already-stopped driver re-checks eligibility when the job returns; single flight is preserved while the job is outstanding', async () => {
  const h = await botHarness({ config: 'p8', p9: true }); h.adapters.notifier = createFanoutNotifier(h.ledger); let calls = 0; const rel = []
  const slow = { name: 'slow', intervalMs: 1, maxRunsPerWindow: 1000, windowMs: DAY, recovery: 'probe', run: () => { calls += 1; return new Promise((resolve) => { rel.push(() => resolve({ ok: true })) }) } }
  const maintenance = new Maintenance({ ledger: h.ledger, jobs: [slow], cfg: { jobTimeoutMs: 15 } }); const lockFile = path.join(tmp('dh38-g2b-'), 'controller.lock')
  const make = () => new SimulatedController({ engine: h.engine, ledger: h.ledger, clock: h.clock, lockFile, decisions: h.od, maintenance, cfg: { chainDeadlineMs: 80, shutdownGraceMs: 120 } })
  const ctl = make(); await ctl.start(); await ctl.round(); h.clock.advance(5); await ctl.round(); assert.equal(calls, 1, 'single flight: the outstanding job is never started a second time beside itself')
  setTimeout(() => rel[0](), 30); const down = await ctl.shutdown(); assert.deepEqual([down.exclusion_retained, down.hung_after_grace], [false, []], 'returned within the grace: nothing outstanding')
  assert.equal((await make().start()).ok, true); h.close()
})

// ================================================================================================ G-4
const infoCount = (h, code) => h.ledger.db.prepare("SELECT COUNT(*) c FROM outbox WHERE kind='maintenance_alert' AND json_extract(payload_json,'$.job')='telegram_inbound' AND json_extract(payload_json,'$.code')=?").get(code).c
const inboundAlerts = (h) => h.ledger.db.prepare("SELECT dedupe_key key, json_extract(payload_json,'$.code') code, json_extract(payload_json,'$.reopens') reopens FROM outbox WHERE kind='maintenance_alert' AND json_extract(payload_json,'$.job')='telegram_inbound' ORDER BY outbox_id").all()
const persisted = (h) => JSON.parse(h.ledger.meta('tg:poll_backoff') ?? 'null')
const waitOut = (h) => { const bo = persisted(h); if (bo) h.clock.advance(Math.max(0, bo.next_at - h.clock.now()) + 1) }
test('G-4 / the reported 24-hour flapping scenario: 144 failing/recovering cycles are ONE incident — one alert, no per-cycle recovery notice, a single bounded reminder at most; a restart mid-way keeps the incident; one recovery notice only after the quiet period [ORIGINAL: ~144 failing + ~144 recovered notices]', async () => {
  const h = await botHarness(); let bot = h.bot
  for (let c = 0; c < 144; c += 1) {
    for (let i = 0; i < 3; i += 1) { h.tg.inject('poll', 'connect_fail'); await bot.pollOnce(); waitOut(h) }
    await bot.pollOnce(); h.clock.advance(10 * MIN)
    if (c === 70) bot = h.mk() // controller restart: a NEW bot instance on the same durable ledger
  }
  const al = inboundAlerts(h); assert.ok(al.length >= 1 && al.length <= 2, `one alert + at most one daily reminder over 24 h (${al.map((a) => a.key)})`); assert.equal(infoCount(h, 'INBOUND_POLLING_RECOVERED'), 0, 'no recovery notice while the incident keeps reopening')
  const ib = readInbound(h.ledger, h.clock.now()); assert.ok(ib.reopens >= 100, `the reopen count is persisted (${ib.reopens})`); assert.equal(ib.state, 'healthy'); assert.equal(ib.recovering, true); assert.match(ib.class_note, /closes after a quiet period/)
  if (al.length === 2) assert.ok(al[1].reopens > 0, 'the reminder states that the channel has recovered and failed again')
  // a different ACTIONABLE class inside the incident is still reported immediately
  const before = inboundAlerts(h).length; h.tg.inject('poll', 'unauthorized'); await bot.pollOnce(); assert.equal(inboundAlerts(h).length, before + 1); assert.equal(inboundAlerts(h).at(-1).code, 'INBOUND_AUTH_FAILED', 'a 401 is new information, not part of the flap'); waitOut(h)
  // quiet period: healthy for the whole period -> exactly ONE recovery notice, only because the owner was told
  for (let i = 0; i < 14; i += 1) { await bot.pollOnce(); h.clock.advance(10 * MIN) }; assert.equal(infoCount(h, 'INBOUND_POLLING_RECOVERED'), 1); for (let i = 0; i < 6; i += 1) { await bot.pollOnce(); h.clock.advance(10 * MIN) }; assert.equal(infoCount(h, 'INBOUND_POLLING_RECOVERED'), 1, 'and never a second one')
  // a failure after the incident closed is a NEW incident and is reported at once
  const n = inboundAlerts(h).length; for (let i = 0; i < 3; i += 1) { h.tg.inject('poll', 'connect_fail'); await bot.pollOnce(); waitOut(h) }; assert.equal(inboundAlerts(h).length, n + 1, 'a genuinely new incident alerts immediately'); h.close()
})

test('G-4 / unit: the quiet period, same-incident reopening, immediate class change and restart persistence of the state machine', () => {
  const store = new Map(); const L = { meta: (k) => store.get(k) ?? null, setMeta: (k, v) => store.set(k, String(v)) }; const D = INBOUND_DEFAULTS; let now = 5_000_000
  const fail = (code = 'NET.X') => { const r = noteInboundFailure(L, { code }, now, D); now += 1000; return r }; const ok = () => { const r = noteInboundOk(L, now, D); now += 1000; return r }
  assert.deepEqual([fail().alert, fail().alert].map((a) => a?.payload.code ?? null), [null, null]); const first = fail(); assert.equal(first.alert.payload.code, 'INBOUND_FAILING')
  for (let cycle = 0; cycle < 30; cycle += 1) { assert.equal(ok().alert, null, 'a success only starts the quiet period'); now += 5 * MIN; assert.equal(fail().alert, null, 'a failure inside the quiet period reopens the SAME incident without a new alert'); fail(); fail() }
  const rec = readInbound(L, now); assert.equal(rec.reopens, 30); assert.equal(rec.incident, JSON.parse(store.get('tg:inbound_health')).incident)
  assert.equal(fail('HTTP.409').alert.payload.code, 'INBOUND_CONFLICT', 'a new class is immediate'); ok(); now += D.recoveryQuietMs - 2000; assert.equal(ok().alert, null, 'just short of the quiet period'); now += 5000
  const done = ok(); assert.equal(done.alert.payload.state, 'recovered'); assert.ok(done.alert.payload.reopens >= 30, 'the recovery notice states how often the incident reopened'); assert.equal(ok().alert, null); assert.equal(JSON.parse(store.get('tg:inbound_health')).incident, null, 'incident closed')
  // restart persistence: the state lives only in the ledger (a "restart" is just calling again with the same store), a single blip never alerts and leaves nothing behind
  assert.equal(fail().alert, null); assert.equal(ok().alert, null); assert.equal(JSON.parse(store.get('tg:inbound_health')).alerted_at, null)
})

// ================================================================================================ G-5
async function seedNotices(h, important, routine) {
  const mk = (i, kind, payload) => { enqueueOutbox(h.ledger, { taskId: null, kind, dedupeKey: `g5-${kind}-${i}`, payload }); const r = h.ledger.db.prepare('SELECT * FROM outbox WHERE dedupe_key=?').get(`g5-${kind}-${i}`); fanOut(h.ledger, { ...r, payload: JSON.parse(r.payload_json) }) }
  for (let i = 0; i < Math.max(important, routine); i += 1) { if (i < important) mk(i, 'production_incident', { release_id: `rel-${i}`, code: 'HEALTH_CHECK_FAILED', state: 'open' }); if (i < routine) mk(i, 'completion', { outcome: `ok-${i}`, task_id: `t-${i}` }) }
  h.ledger.db.prepare("UPDATE notification_deliveries SET state='undeliverable' WHERE audience='owner' AND state IN ('pending','claimed')").run()
}
const evIds = (t) => t.match(/^#ev\d+/gm) ?? []
async function walk(h, first) { // follows the "more:" command EXACTLY as printed (what the owner would tap/type)
  const seen = []; let cmd = first; const cmds = []
  for (let guard = 0; guard < 30; guard += 1) { cmds.push(cmd); const r = (await h.say(cmd)).replies.join('\n'); seen.push(...evIds(r)); const m = /more: (\/notices[^\n]*)/.exec(r); if (!m) return { seen, cmds }; cmd = m[1].trim() }
  assert.fail('pagination did not terminate')
}
test('G-5 / /notices pagination keeps the selected scope: all-mode emits and accepts the `all` cursor form and reaches EVERY notice once; important-only never leaks routine notices; the reviewer\'s 25-notice mixed-severity scenario [ORIGINAL: `more: /notices <n>` silently switched all-mode back to important-only]', async () => {
  const h = await botHarness(); await seedNotices(h, 13, 12)
  const total = h.ledger.db.prepare("SELECT COUNT(*) c FROM notification_deliveries WHERE audience='owner' AND state='undeliverable'").get().c; assert.equal(total, 25, 'seeded 25 outstanding notices: 13 important + 12 routine')
  const all = await walk(h, '/notices all'); assert.equal(all.seen.length, 25); assert.equal(new Set(all.seen).size, 25, 'all-mode reaches every notice, none twice'); assert.ok(all.cmds.length >= 4, `bounded pages (${all.cmds.length})`)
  for (const c of all.cmds.slice(1)) assert.match(c, /^\/notices all \d+$/, 'every continuation keeps `all`')
  const imp = await walk(h, '/notices'); assert.equal(imp.seen.length, 13, 'important-only lists every important notice'); assert.equal(new Set(imp.seen).size, 13); for (const c of imp.cmds.slice(1)) assert.match(c, /^\/notices \d+$/, 'important-mode continuations stay important-only')
  const routineIds = new Set(h.ledger.db.prepare("SELECT 'ev' || d.outbox_id id FROM notification_deliveries d JOIN outbox o ON o.outbox_id=d.outbox_id WHERE o.kind='completion'").all().map((r) => `#${r.id}`)); for (const id of imp.seen) assert.ok(!routineIds.has(id), 'no routine notice in important mode')
  // argument grammar
  assert.deepEqual(parseNoticesArg('all 17'), { scope: 'all', cursor: '17' }); assert.deepEqual(parseNoticesArg('17'), { scope: 'important', cursor: '17' }); assert.deepEqual(parseNoticesArg('all'), { scope: 'all', cursor: null }); assert.deepEqual(parseNoticesArg(''), { scope: 'important', cursor: null })
  for (const bad of ['17 all', 'all all', 'all 1 2', 'ALL', 'all x', '-1', 'all  ;']) assert.equal(parseNoticesArg(bad), null, bad)
  assert.match((await h.say('/notices 17 all')).replies.join(''), /usage: \/notices \[all\] \[cursor\]/); h.close()
})

test('G-5 / pagination is stable under a changing snapshot: a notice delivered or added between pages causes neither an omission nor a duplicate of the others', async () => {
  const h = await botHarness(); await seedNotices(h, 6, 12); const seen = []; let cmd = '/notices all'; let mutated = false
  for (let guard = 0; guard < 20; guard += 1) {
    const r = (await h.say(cmd)).replies.join('\n'); const ids = evIds(r); seen.push(...ids)
    if (!mutated) { mutated = true; const lead = ids[0]?.replace('#ev', ''); h.ledger.db.prepare("UPDATE notification_deliveries SET state='sent' WHERE outbox_id=?").run(Number(lead)); seedNoticesLate(h) } // the first listed notice is delivered; a NEW one arrives (higher id)
    const m = /more: (\/notices[^\n]*)/.exec(r); if (!m) break; cmd = m[1].trim()
  }
  assert.equal(new Set(seen).size, seen.length, 'no duplicates'); const outstandingAtStart = 18; assert.ok(seen.length >= outstandingAtStart, `every notice that was outstanding for the whole walk is listed (${seen.length})`); h.close()
})
function seedNoticesLate(h) { enqueueOutbox(h.ledger, { taskId: null, kind: 'production_incident', dedupeKey: 'g5-late', payload: { release_id: 'late', code: 'HEALTH_CHECK_FAILED', state: 'open' } }); const r = h.ledger.db.prepare("SELECT * FROM outbox WHERE dedupe_key='g5-late'").get(); fanOut(h.ledger, { ...r, payload: JSON.parse(r.payload_json) }); h.ledger.db.prepare("UPDATE notification_deliveries SET state='undeliverable' WHERE outbox_id=?").run(r.outbox_id) }

// ================================================================================================ G-6
test('G-6 / the EXACT trust boundary of the SQL triggers: an ordinary writer can fabricate authority-SHAPED rows (SQL cannot verify a signature) — pinned so the documentation cannot overclaim; the controller path still verifies', async () => {
  const h = await ownerHarness(); const a = api(h, 'g6'); h.block(a); const ch = h.ask(a, 'cancel'); assert.ok(ch.ok); const id = ch.challenge.challenge_id
  const raw = new DatabaseSync(h.dirs.ledger); raw.exec('PRAGMA busy_timeout = 2000') // an ordinary SQL connection: no trigger is dropped, no table is altered
  // (1) what the triggers DO refuse for the same writer
  assert.throws(() => raw.prepare("UPDATE owner_challenges SET status='consumed' WHERE challenge_id=?").run(id), /LEDGER\.CHALLENGE_CONSUMPTION_WITHOUT_EVIDENCE/); assert.throws(() => raw.prepare('UPDATE tasks SET cancelled=1 WHERE task_id=?').run(a), /LEDGER\.OWNER_CANCEL_UNAUTHENTICATED/)
  // (2) what they CANNOT refuse: an evidence row whose envelope merely LOOKS like an owner decision (no signature is checked in SQL), then a consumed challenge, then the cancel
  const env = { payload: { evidence_type: 'owner_decision', decision: { owner_action_id: id, action: 'cancel' } }, signature: { key_id: 'forged', sig: 'AAAA' } }; const t = h.ledger.getTask(a)
  raw.prepare('INSERT INTO evidence(evidence_id,task_id,evidence_type,issuer_identity,nonce,idempotency_id,payload_digest,envelope_json,policy_revision,fencing_token,expires_at,accepted_at,consumed_at,consumed_by) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
    .run('ev-forged', a, 'owner_decision', 'forged', 'n-forged', 'i-forged', 'd-forged', JSON.stringify(env), h.policy.revision, t.fencing_token, h.clock.now() + HOUR, h.clock.now(), h.clock.now(), 'forged')
  raw.prepare("UPDATE owner_challenges SET status='consumed', evidence_id='ev-forged', consumed_at=? WHERE challenge_id=?").run(h.clock.now(), id)
  raw.prepare('UPDATE tasks SET cancelled=1 WHERE task_id=?').run(a); assert.equal(h.ledger.getTask(a).cancelled, 1, 'DOCUMENTED RESIDUAL (R-D38-11): triggers guard transitions and invariants; they do not establish the cryptographic authenticity of a row a privileged writer inserts')
  raw.close()
  // (3) the controller path never trusts such rows: an envelope must verify against a pinned key and its challenge must be open, digest-bound and unconsumed
  const h2 = await ownerHarness(); const b = api(h2, 'g6b'); h2.block(b); const c2 = h2.ask(b, 'cancel'); const good = h2.sign(c2).envelope
  const forged = JSON.parse(JSON.stringify(good)); forged.signature.sig = Buffer.from('x'.repeat(64)).toString('base64'); assert.equal(h2.od.submit(forged).ok, false); assert.equal(h2.ledger.getTask(b).cancelled, 0)
  assert.equal(h2.od.submit(good).applied, true); h2.close(); h.close()
})

test('G-6 / reachability: no untrusted-facing module (Telegram bot, dashboard, notification worker) writes an authority table or authority meta key — the only paths are challenge issuance and the signature-verifying OwnerDecisions.submit', () => {
  const files = ['ops/telegram', 'ops/dashboard', 'ops/notify'].flatMap((d) => readdirSync(path.join(V3, d)).filter((f) => f.endsWith('.mjs')).map((f) => `${d}/${f}`))
  const WRITES = /(INSERT\s+(OR\s+\w+\s+)?INTO|UPDATE|DELETE\s+FROM|REPLACE\s+INTO)\s+(evidence|evidence_nonces|owner_challenges|retry_budgets|recovery_history|suspensions|authority_log|tasks|executions|reviews|leases|work_leases|action_intents)\b/i
  const KEYS = /ops:owner_|ops:revocation|restored_from|restored_at|ledger_id|reducer|schema/
  const offenders = []
  for (const f of files) {
    const src = readFileSync(path.join(V3, f), 'utf8'); if (WRITES.test(src)) offenders.push(`${f}: direct write to an authority table`)
    for (const m of src.matchAll(/setMeta\(\s*([^,)]+)/g)) if (KEYS.test(m[1])) offenders.push(`${f}: setMeta(${m[1]})`)
    if (/\.(applyLifecycleEvent|transition|cancel|ownerResolve|resumeSuspended)\(/.test(src)) offenders.push(`${f}: calls a lifecycle mutator`)
  }
  assert.deepEqual(offenders, [], 'an untrusted input reaching an authority write would be a blocker (G-6)')
  const dyn = []; for (const f of files) { const src = readFileSync(path.join(V3, f), 'utf8'); for (const m of src.matchAll(/(?:prepare|exec)\(`([^`]*)`/g)) { const interp = [...m[1].matchAll(/\$\{([^}]*)\}/g)].map((x) => x[1]); if (interp.length) dyn.push(`${f}: ${interp.join(' | ')}`) } }
  // every interpolated fragment must be a code-side constant / placeholder builder, never request data: the list below is the complete, reviewed set
  for (const d of dyn) assert.ok(!/\b(req|body|form|arg|text|msg|update|u\.|q\.|query|cb\b|data)\b/.test(d.split(': ')[1]), `dynamic SQL fragment derived from request data? ${d}`)
})
