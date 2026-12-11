// D3.8 FINAL TARGETED REMEDIATION — NF-2 (budget enforcement), NF-3 (revocation durability), NF-4 (enforcement BEFORE controller start-up). SIMULATED: temp ledgers, isolated TEST owner keys, no network.
//
// ORIGINAL FAILURES (independent delta review on 6f66bd49; probe output retained as private evidence):
//   P1  a fresh V7 ledger that had not yet passed startOps let `engine.resumeSuspended(id)` clear a TERMINAL suspension with no owner action and let `ledger.cancel(id, { ownerActionId: 'bare-id' })` cancel a task.
//   P2  another ledger handle could UPDATE retry_budgets back to zero / un-exhausted and DELETE recovery_history rows (which the stage-failure budget counts) and executions / reviews.
//   P3  another ledger handle could DELETE an owner-key revocation row, after which a decision signed by the revoked key was applied; a restore from a backup that predates the revocation re-enabled the key.
// What each layer defends, and what it cannot, is stated in docs/developer-harness-v3/57 (these tests pin the statements that doc makes).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { copyFileSync, existsSync, mkdtempSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { ownerHarness, opsHarness, api, Ledger, OwnerDecisions, issueChallenge, signOwnerDecision, restoreUnderSeal } from './d38-helpers.mjs'
import { startOps } from '../ops/controller-start.mjs'
import { ENFORCEMENT_KEY, installDenyAll } from '../ops/owner/decision.mjs'
import { suspendTechnically, suspensionAllowsRun, resumeSuspended } from '../orchestrator/suspension.mjs'
import { recordFailure } from '../orchestrator/ledger/intents.mjs'
import { createBackup, listBackups, sealAfterRestore } from '../orchestrator/ledger/disaster-recovery.mjs'
import { SCHEMA_VERSION, MIGRATIONS } from '../orchestrator/ledger/schema.mjs'

const V3 = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const MIN = 60_000
const tmpd = (p = 'dh38-final-') => mkdtempSync(path.join(os.tmpdir(), p))
const refuses = (fn, re) => assert.throws(fn, re)
const second = (h) => Ledger.open(h.dirs.ledger, { clock: h.clock.now })
function terminal(h, name) { const id = api(h, name); h.ledger.transition(id, 'queued'); suspendTechnically(h.engine, id, { cause: 'RETRY_BUDGET_EXHAUSTED', stage: 'planning', terminal: true }); assert.equal(h.ledger.getSuspension(id).disposition, 'terminal'); return id }
/** A simulated, trusted, INDEPENDENT revocation source (what an owner-controlled custodian would maintain in D3.9). The controller only READS it (plus an optional best-effort `record`). */
const revSource = (h, ids = [], over = {}) => ({ trusted: over.trusted ?? true, ids, read() { if (over.throws) throw new Error('unreadable'); return { ledger_id: over.ledger_id ?? h.ledger.meta('ledger_id'), revoked_key_ids: [...this.ids], as_of: over.as_of ?? h.clock.now(), source: 'SIMULATED_AUTHORITATIVE_SOURCE', trusted: over.snapshotTrusted ?? true } }, record(id) { if (!this.ids.includes(id)) this.ids.push(id) } })

// ================================================================================================ NF-4
test('NF-4 / the EXACT original P1 failure: an operationally opened ledger refuses an unauthenticated terminal-suspension resume and a bare-id cancel BEFORE startOps ever runs [ORIGINAL: both succeeded, enforcement flag unset]', async () => {
  const h = await opsHarness({ ledgerOptions: { historicalFixture: false } }) // opened exactly as an operational caller would open it: no flag handed in, no controller started
  assert.equal(h.ledger.meta(ENFORCEMENT_KEY), '1', 'enforcement is established by the open itself'); assert.equal(typeof h.ledger.ownerActionVerifier, 'function', 'a deny-all verifier is in place')
  const id = api(h, 'p1'); h.ledger.transition(id, 'queued'); suspendTechnically(h.engine, id, { cause: 'RETRY_BUDGET_EXHAUSTED', stage: 'planning', terminal: true })
  assert.deepEqual(h.engine.resumeSuspended(id), { ok: false, problems: ['OWNER.ACTION_UNAUTHENTICATED'] }); assert.deepEqual(h.engine.resumeSuspended(id, { ownerActionId: 'bare-id-from-a-script' }), { ok: false, problems: ['OWNER.ACTION_UNAUTHENTICATED'] })
  assert.equal(h.ledger.getSuspension(id).disposition, 'terminal', 'the terminal suspension stands')
  const b = api(h, 'p1b'); const r = h.ledger.cancel(b, { ownerActionId: 'bare-id-from-a-script' }); assert.equal(r.ok, false, 'a bare owner-action id cancels nothing'); assert.equal(h.ledger.getTask(b).cancelled, 0)
  // and the DATABASE refuses the same writes from a handle that has no hook at all (a raw second handle)
  const raw = new DatabaseSync(h.dirs.ledger); raw.exec('PRAGMA busy_timeout = 2000')
  refuses(() => raw.prepare('UPDATE tasks SET cancelled=1 WHERE task_id=?').run(b), /LEDGER\.OWNER_CANCEL_UNAUTHENTICATED/); refuses(() => raw.prepare('DELETE FROM suspensions WHERE task_id=?').run(id), /LEDGER\.OWNER_RESUME_UNAUTHENTICATED/); raw.close()
  h.close()
})

test('NF-4 / fresh, migrated (V5 and V6), existing V7 and restored-before-enforcement databases all come up ENFORCED and DENY-ALL on the first operational open; a second handle inherits the sticky flag', () => {
  const dir = tmpd(); const open = (f, o = {}) => Ledger.open(f, { clock: () => 5, ...o })
  // fresh
  const fresh = path.join(dir, 'fresh.sqlite'); let L = open(fresh); assert.equal(L.meta(ENFORCEMENT_KEY), '1'); assert.equal(L.ownerActionVerifier('t', 'oa-x'), false, 'deny-all'); L.close()
  // an EXISTING database that was created without the flag (a fixture / an older build / a backup taken before enforcement) is brought under it by the first operational open
  const old = path.join(dir, 'old.sqlite'); L = Ledger.openFixture(old, { clock: () => 5 }); assert.equal(L.meta(ENFORCEMENT_KEY), null, 'fixture: no enforcement (the historical pre-D3.8 state)'); L.close()
  L = open(old); assert.equal(L.meta(ENFORCEMENT_KEY), '1'); L.close(); const raw = new DatabaseSync(old); assert.equal(raw.prepare("SELECT value FROM meta WHERE key='ops:owner_decision_enforced'").get().value, '1', 'persisted: sticky for every later handle, including a raw one'); raw.close()
  // migrated from V5 / V6 / V7 (older schema, live row), then opened operationally
  for (const v of [5, 6, 7]) {
    const f = path.join(dir, `v${v}.sqlite`); const db = new DatabaseSync(f); db.exec('PRAGMA foreign_keys = ON'); for (const m of MIGRATIONS.filter((x) => x.version <= v)) db.exec(m.sql)
    db.exec(`PRAGMA application_id = 0x44483334; PRAGMA user_version = ${v}`); db.exec("INSERT INTO meta(key,value) VALUES ('ledger_id','legacy')"); db.close()
    L = open(f); assert.equal(L.db.prepare('PRAGMA user_version').get().user_version, SCHEMA_VERSION); assert.equal(L.meta(ENFORCEMENT_KEY), '1', `V${v} -> V${SCHEMA_VERSION} comes up enforced`); assert.equal(L.ownerActionVerifier('t', 'oa-x'), false); L.close()
  }
})

test('NF-4 / missing and failing verifier configuration: start-up stays enforced (deny-all) or is REFUSED; nothing falls back to presence-only checks; a restart keeps the enforcement', async () => {
  const h = await opsHarness({ ledgerOptions: { historicalFixture: false } }); const dir = tmpd()
  const none = await startOps({ engine: h.engine, lockFile: path.join(dir, 'a.lock') }); assert.equal(none.ok, true); assert.equal(none.steps.owner_enforcement.mode, 'deny_all'); assert.ok(none.degraded.some((d) => /OWNER\.DENY_ALL/.test(d))); none.release()
  const broken = new OwnerDecisions({ ledger: h.ledger, engine: h.engine, policy: h.policy, ownerKeyIds: ['k'] }); broken.install = () => { throw new Error('verifier init failed') }
  const r = await startOps({ engine: h.engine, lockFile: path.join(dir, 'b.lock'), decisions: broken }); assert.deepEqual([r.ok, r.code], [false, 'OWNER.ENFORCEMENT_UNAVAILABLE']); assert.equal(h.ledger.meta(ENFORCEMENT_KEY), '1'); assert.equal(h.ledger.ownerActionVerifier('t', 'oa-x'), false)
  const other = await opsHarness({ ledgerOptions: { historicalFixture: false } }); const foreign = new OwnerDecisions({ ledger: other.ledger, engine: other.engine, policy: other.policy, ownerKeyIds: ['k'] })
  const fr = await startOps({ engine: h.engine, lockFile: path.join(dir, 'c.lock'), decisions: foreign }); assert.deepEqual([fr.ok, fr.code], [false, 'OWNER.ENFORCEMENT_UNAVAILABLE'], 'a verifier that belongs to another ledger is refused'); other.close()
  const good = new OwnerDecisions({ ledger: h.ledger, engine: h.engine, policy: h.policy, ownerKeyIds: [h.pol.keyIds.owner_decision ?? 'k'] }); const ok = await startOps({ engine: h.engine, lockFile: path.join(dir, 'd.lock'), decisions: good }); assert.equal(ok.ok, true); ok.release()
  const again = await startOps({ engine: h.engine, lockFile: path.join(dir, 'e.lock'), decisions: good }); assert.equal(again.ok, true, 'restart'); assert.equal(h.ledger.meta(ENFORCEMENT_KEY), '1'); again.release(); h.close()
})

test('NF-4 / historical-fixture compatibility is ISOLATED: refused outside the OS temp directory (before anything is created), absent from every production module, and it never CLEARS enforcement', () => {
  // a path that is genuinely OUTSIDE the OS temp directory even when this very tree is a copy under it (the mutation checker runs from a temp copy): the filesystem root's child
  const outside = path.join(path.parse(os.tmpdir()).root, `dh38-must-not-exist-${process.pid}.sqlite`)
  refuses(() => Ledger.open(outside, { historicalFixture: true }), /LEDGER\.FIXTURE_OUTSIDE_TEMP/); assert.equal(existsSync(outside), false, 'nothing was created')
  refuses(() => Ledger.openFixture(outside), /LEDGER\.FIXTURE_OUTSIDE_TEMP/)
  const f = path.join(tmpd(), 'x.sqlite'); let L = Ledger.open(f, { clock: () => 1 }); L.close(); L = Ledger.openFixture(f, { clock: () => 1 }); assert.equal(L.meta(ENFORCEMENT_KEY), '1', 'opening as a fixture AFTER an operational open does not undo enforcement'); L.close()
  // static boundary: only the ledger itself and the simulation harness may mention the opt-out; nothing a controller, CLI, runner or recovery path imports does
  const hits = []; const walk = (d) => { for (const e of readdirSync(d, { withFileTypes: true })) { const p = path.join(d, e.name); if (e.isDirectory()) { if (!['tests', 'node_modules'].includes(e.name)) walk(p) } else if (/\.mjs$/.test(e.name) && /historicalFixture|openFixture/.test(readFileSync(p, 'utf8'))) hits.push(path.relative(V3, p).replace(/\\/g, '/')) } }; walk(V3)
  assert.deepEqual(hits.sort(), ['ops/sim/mutation-amendments-d39r2.mjs', 'ops/sim/mutations-final.mjs', 'orchestrator/ledger/ledger.mjs', 'orchestrator/sim/harness.mjs'], // D3.9-R2 (intentional): the recorded M45 amendment quotes the same mutation target (evidence-only, imported by no controller)
'the opt-out exists only in the ledger and the simulation fixture harness (plus the evidence-only mutation registry, which MENTIONS it as a mutation target and is imported by no controller)')
  for (const prod of ['ops/controller-start.mjs', 'ops/sim/controller-driver.mjs', 'orchestrator/ledger/disaster-recovery.mjs', 'ci/resumable-runner.mjs']) assert.ok(!/historicalFixture|openFixture/.test(readFileSync(path.join(V3, prod), 'utf8')), `${prod}: no enforcement opt-out`)
})

test('NF-4 / V8 migration is atomic: an interruption inside the V8 migration rolls the WHOLE step back (still V7, no V8 object), and reopening completes it', () => {
  const f = path.join(tmpd(), 'int.sqlite'); const db = new DatabaseSync(f); for (const m of MIGRATIONS.filter((x) => x.version <= 7)) db.exec(m.sql); db.exec('PRAGMA application_id = 0x44483334; PRAGMA user_version = 7'); db.close()
  refuses(() => Ledger.open(f, { migrationHook: (v) => { if (v === 8) throw new Error('INTERRUPTED') } }), /INTERRUPTED/)
  const mid = new DatabaseSync(f); assert.equal(mid.prepare('PRAGMA user_version').get().user_version, 7); assert.equal(mid.prepare("SELECT COUNT(*) c FROM sqlite_master WHERE name IN ('retry_budgets_monotonic','meta_owner_revocation_no_delete')").get().c, 0, 'no V8 trigger leaked'); mid.close()
  const L = Ledger.open(f); assert.equal(L.db.prepare('PRAGMA user_version').get().user_version, 8); assert.equal(L.db.prepare("SELECT COUNT(*) c FROM sqlite_master WHERE name IN ('retry_budgets_monotonic','meta_owner_revocation_no_delete')").get().c, 2); L.close()
})

// ================================================================================================ NF-2
test('NF-2 / a SECOND ledger handle can no longer rewrite a spent budget downwards, un-exhaust it, replace it with a lower one, or delete the history the budgets are counted from [ORIGINAL: UPDATE attempts=0 and DELETE recovery_history both succeeded]', async () => {
  const h = await ownerHarness(); const L2 = second(h); const id = api(h, 'p2'); h.ledger.transition(id, 'queued')
  h.ledger.recordRecovery(id, 'stage_failure', { stage: 'planning', code: 'X' }); h.ledger.recordRecovery(id, 'stage_failure', { stage: 'planning', code: 'Y' })
  h.ledger.db.prepare("INSERT INTO retry_budgets(task_id,stage,fingerprint,attempts,first_at,last_at,next_eligible_at,exhausted) VALUES (?,'testing','fp',7,1,1,1,1)").run(id)
  const E = /LEDGER\.OWNER_BUDGET_RESET_UNAUTHENTICATED/
  refuses(() => L2.db.prepare('UPDATE retry_budgets SET attempts=0, exhausted=0 WHERE task_id=?').run(id), E); refuses(() => L2.db.prepare('UPDATE retry_budgets SET exhausted=0 WHERE task_id=?').run(id), E); refuses(() => L2.db.prepare('UPDATE retry_budgets SET attempts=6 WHERE task_id=?').run(id), E)
  refuses(() => L2.db.prepare("UPDATE retry_budgets SET stage='other' WHERE task_id=?").run(id), E, 'a budget cannot be renamed away from its counter')
  refuses(() => L2.db.prepare("INSERT OR REPLACE INTO retry_budgets(task_id,stage,fingerprint,attempts,first_at,last_at,next_eligible_at,exhausted) VALUES (?,'testing','fp',0,1,1,1,0)").run(id), E)
  refuses(() => L2.db.prepare('DELETE FROM recovery_history WHERE task_id=?').run(id), /LEDGER\.RECOVERY_HISTORY_APPEND_ONLY/); refuses(() => L2.db.prepare("UPDATE recovery_history SET kind='x' WHERE task_id=?").run(id), /LEDGER\.RECOVERY_HISTORY_APPEND_ONLY/)
  const ex = h.ledger.db.prepare('SELECT COUNT(*) c FROM executions').get().c; h.ledger.db.prepare("INSERT INTO executions(execution_id,task_id,role,stage,context_id,ordinal,model_requested,effort_requested,status,fencing_token,started_at) VALUES ('ex-1',?,'planner','planning','c1',1,'m','e','ended',1,1)").run(id)
  refuses(() => L2.db.prepare("DELETE FROM executions WHERE execution_id='ex-1'").run(), /LEDGER\.EXECUTION_HISTORY_APPEND_ONLY/); refuses(() => L2.db.prepare("UPDATE executions SET task_id='other' WHERE execution_id='ex-1'").run(), /LEDGER\.EXECUTION_IDENTITY_IMMUTABLE/)
  L2.db.prepare("UPDATE executions SET turns=3, status='ended' WHERE execution_id='ex-1'").run() // the working columns stay writable: the engine updates them
  const after = h.ledger.db.prepare('SELECT attempts, exhausted FROM retry_budgets WHERE task_id=?').get(id); assert.deepEqual({ ...after }, { attempts: 7, exhausted: 1 }); assert.equal(h.ledger.recoveryHistory(id).filter((x) => x.kind === 'stage_failure').length, 2); assert.equal(h.ledger.db.prepare('SELECT COUNT(*) c FROM executions').get().c, ex + 1)
  L2.close(); h.close()
})

test('NF-2 / legitimate operation is NOT blocked: failures only ever add, exhaustion is monotonic, entering a suspension clears the next epoch\'s budgets, automatic cool-down recovery proceeds, rolled-back transactions leave no trace, and an AUTHENTICATED resume resets budgets', async () => {
  const h = await ownerHarness(); const id = api(h, 'ok'); h.ledger.transition(id, 'queued')
  const a = recordFailure(h.ledger, { taskId: id, stage: 'testing', fingerprint: 'f1', rng: () => 0.5 }); const b = recordFailure(h.ledger, { taskId: id, stage: 'testing', fingerprint: 'f1', rng: () => 0.5 }); const c = recordFailure(h.ledger, { taskId: id, stage: 'testing', fingerprint: 'f1', rng: () => 0.5 })
  assert.deepEqual([a.attempts, b.attempts, c.attempts, c.exhausted], [1, 2, 3, true]); const d = recordFailure(h.ledger, { taskId: id, stage: 'testing', fingerprint: 'f1', rng: () => 0.5 }); assert.equal(d.attempts, 4, 'a spent budget keeps counting up')
  assert.throws(() => h.ledger.tx(() => { recordFailure(h.ledger, { taskId: id, stage: 'testing', fingerprint: 'f2', rng: () => 0.5 }); throw new Error('rollback') }), /rollback/); assert.equal(h.ledger.db.prepare("SELECT COUNT(*) c FROM retry_budgets WHERE fingerprint='f2'").get().c, 0)
  suspendTechnically(h.engine, id, { cause: 'RETRY_BUDGET_EXHAUSTED', stage: 'testing' }); assert.equal(h.ledger.db.prepare('SELECT COUNT(*) c FROM retry_budgets WHERE task_id=?').get(id).c, 0, 'entering a suspension starts the next epoch with fresh per-fingerprint budgets')
  h.clock.advance(24 * 60 * MIN); assert.equal(suspensionAllowsRun(h.engine, id), true, 'automatic bounded recovery ends the cool-down (the floor is written while the cooling-down suspension still exists)')
  const t = terminal(h, 'authd'); recordFailure(h.ledger, { taskId: t, stage: 'testing', fingerprint: 'g', rng: () => 0.5 }); const ch = h.ask(t, 'resume_suspended'); assert.ok(ch.ok); const r = h.od.submit(h.sign(ch).envelope); assert.ok(r.applied, JSON.stringify(r)); assert.equal(h.ledger.getSuspension(t), null)
  assert.equal(resumeSuspended(h.engine, t).ok, false, 'nothing left to resume: and still no unauthenticated path'); h.close()
})

test('NF-2 / the protection inventory in doc 57 is accurate: what is protected (and by which trigger) and what is deliberately NOT, so the documentation cannot overclaim', async () => {
  const h = await ownerHarness(); const L = h.ledger; const trig = (n) => L.db.prepare("SELECT COUNT(*) c FROM sqlite_master WHERE type='trigger' AND name=?").get(n).c
  for (const n of ['retry_budgets_monotonic', 'retry_budgets_no_downward_replace', 'recovery_history_append_only_d', 'recovery_history_append_only_u', 'executions_no_delete', 'executions_identity', 'reviews_no_delete', 'reviews_identity', 'meta_owner_revocation_no_delete', 'meta_owner_revocation_no_update', 'meta_owner_revocation_no_replace']) assert.equal(trig(n), 1, n)
  // NOT protected (documented): backoff timing, the watchdog's own circuit counters and the working status columns. A handle can change them; none of them is an engineering budget the owner resets.
  const id = api(h, 'np'); L.db.prepare("INSERT INTO retry_budgets(task_id,stage,fingerprint,attempts,first_at,last_at,next_eligible_at,exhausted) VALUES (?,'testing','fp',2,1,1,999,0)").run(id)
  L.db.prepare('UPDATE retry_budgets SET next_eligible_at=0 WHERE task_id=?').run(id); L.db.prepare("INSERT INTO recovery_attempts(scope,incident,attempts,first_at,last_at,next_at,circuit,last_code) VALUES ('s','watchdog_timeout',3,1,1,1,'open','X')").run(); L.db.prepare("UPDATE recovery_attempts SET attempts=0, circuit='closed' WHERE scope='s'").run()
  assert.equal(L.db.prepare('SELECT next_eligible_at n FROM retry_budgets WHERE task_id=?').get(id).n, 0); h.close()
})

// ================================================================================================ NF-3
test('NF-3 / a revocation is STICKY at the database boundary: a second handle cannot delete, update, replace or re-insert it, ordinary controller methods are idempotent, and the key stays refused [ORIGINAL: DELETE FROM meta succeeded, the revoked key then applied a decision]', async () => {
  const h = await ownerHarness(); const L2 = second(h); const a = api(h, 'rv'); h.block(a); const key = `ops:owner_key_revoked:${h.ownerKeyId}`
  assert.equal(h.od.revokeOwnerKey(h.ownerKeyId, 'KEY_COMPROMISED').revoked, true); const stamp = h.ledger.meta(key); assert.ok(stamp)
  const E = /LEDGER\.OWNER_REVOCATION_STICKY/
  refuses(() => L2.db.prepare("DELETE FROM meta WHERE key LIKE 'ops:owner_key_revoked:%'").run(), E); refuses(() => L2.db.prepare('DELETE FROM meta WHERE key=?').run(key), E); refuses(() => L2.db.prepare('DELETE FROM meta').run(), /STICKY/, 'a bulk delete is refused too (by the revocation or the enforcement trigger, whichever fires first)')
  refuses(() => L2.db.prepare('UPDATE meta SET value=? WHERE key=?').run('0:UNREVOKED', key), E); refuses(() => L2.db.prepare("UPDATE meta SET key='ops:x' WHERE key=?").run(key), E)
  refuses(() => L2.setMeta(key, 'x'), E, 'INSERT OR REPLACE'); refuses(() => L2.db.prepare('INSERT OR REPLACE INTO meta(key,value) VALUES (?,?)').run(key, '1:AGAIN'), E)
  assert.equal(h.od.revokeOwnerKey(h.ownerKeyId, 'AGAIN').revoked, true, 'idempotent: a second revocation is a no-op, not an error'); assert.equal(h.ledger.meta(key), stamp, 'the original revocation record is untouched')
  const c = h.ask(a, 'unblock'); const r = h.od.submit(h.sign(c).envelope); assert.deepEqual([r.ok, r.code], [false, 'OWNER.KEY_REVOKED']); assert.equal(h.ledger.getTask(a).state, 'blocked'); L2.close(); h.close()
})

test('NF-3 / previously signed envelopes and authenticated duplicate acknowledgements: a revoked key\'s envelope is refused even if signed before the revocation, and so is the replay acknowledgement of one it already applied', async () => {
  const h = await ownerHarness(); const a = api(h, 'pre'); h.block(a); const c1 = h.ask(a, 'unblock'); const signedBefore = h.sign(c1).envelope
  const done = api(h, 'dup'); h.block(done); const c2 = h.ask(done, 'unblock'); const applied = h.sign(c2).envelope; assert.ok(h.od.submit(applied).applied)
  assert.deepEqual({ ...h.od.submit(JSON.parse(JSON.stringify(applied))) }, { ok: true, applied: false, duplicate: true, historical: true, action: 'unblock', task_id: done }, 'before revocation the exact replay is acknowledged')
  h.od.revokeOwnerKey(h.ownerKeyId, 'ROTATED')
  const r1 = h.od.submit(signedBefore); assert.deepEqual([r1.ok, r1.code], [false, 'OWNER.KEY_REVOKED'], 'signed BEFORE the revocation, submitted after it'); assert.equal(h.ledger.getTask(a).state, 'blocked')
  const r2 = h.od.submit(JSON.parse(JSON.stringify(applied))); assert.deepEqual([r2.ok, r2.code], [false, 'OWNER.KEY_REVOKED'], 'even the historical acknowledgement is refused once the key is revoked'); h.close()
})

/** A ledger RESTORED from a backup taken BEFORE the revocation (the file is the backup; sealAfterRestore marks it restored, exactly like the recovery path). */
async function restoredPreRevocation(extra = {}) {
  const h = await ownerHarness(); const a = api(h, 'rs'); h.block(a); const dir = tmpd('dh38-rs-'); assert.ok(createBackup(h.ledger, dir, { freeMb: () => 1e9, minFreeMb: 0 }).ok); const m = listBackups(dir).manifests[0]
  const src = revSource(h, [])
  const od1 = new OwnerDecisions({ ledger: h.ledger, engine: h.engine, policy: h.policy, ownerKeyIds: [h.ownerKeyId], validate: h.authority?.evidence?.validateEvidence, revocationSource: src }); od1.install(); od1.revokeOwnerKey(h.ownerKeyId, 'COMPROMISED') // the revocation happens AFTER the backup
  const restored = path.join(dir, 'restored.sqlite'); copyFileSync(path.join(dir, m.file), restored); const R = Ledger.open(restored, { clock: h.clock.now }); const sg = await restoreUnderSeal(h, R, restored, m) // D3.9-R2 (H1 + doc 63 §5, intentional): admitted, sealed, owner path behind the verified gate
  assert.equal(R.meta(`ops:owner_key_revoked:${h.ownerKeyId}`), null, 'the restored ledger genuinely does NOT know about the revocation')
  const srcFor = typeof extra.source === 'function' ? extra.source(h, R, src) : src
  const od = new OwnerDecisions({ ledger: R, engine: null, policy: h.policy, ownerKeyIds: [h.ownerKeyId], validate: h.authority?.evidence?.validateEvidence, sealGate: sg.sealGate, ...(srcFor ? { revocationSource: srcFor } : {}) }); const inst = od.install()
  const ch = issueChallenge(R, h.policy, { taskId: a, action: 'unblock', channel: 'dashboard' }); assert.ok(ch.ok, JSON.stringify(ch)); const env = signOwnerDecision({ document: ch.document, claimedId: ch.challenge.challenge_id, keyDir: h.dirs.keys, keyId: h.ownerKeyId, confirm: () => true, now: h.clock.now(), issuerIdentity: h.ownerIdentity }).envelope
  return { h, R, od, inst, env, a, src, close: () => { sg.close(); R.close(); h.close() } }
}

test('NF-3 / restore from a PRE-REVOCATION backup: with no independent revocation source the owner-decision path FAILS CLOSED (a ledger cannot know about revocations after its backup); start-up reports it', async () => {
  const x = await restoredPreRevocation({ source: () => null })
  assert.equal(x.inst.revocation, 'reconciliation_required'); const r = x.od.submit(x.env); assert.deepEqual([r.ok, r.code], [false, 'OWNER.REVOCATION_RECONCILIATION_REQUIRED'], 'the revoked key is NOT trusted just because this ledger has not heard of the revocation')
  assert.equal(x.od.reconcileRevocations().code, 'OWNER.REVOCATION_SOURCE_NOT_CONFIGURED'); assert.equal(x.R.getTask(x.a).state, 'blocked'); x.close()
})

test('NF-3 / restore + trusted reconciliation: the authoritative source brings the revocation back (sticky), the revoked key stays refused, and a FRESH signer key is unaffected', async () => {
  const x = await restoredPreRevocation(); // the default source knows the revocation (the controller recorded it there)
  assert.equal(x.inst.revocation, 'reconciliation_required', 'restored and not yet reconciled at install time')
  const rec = x.od.reconcileRevocations(); assert.equal(rec.ok, true); assert.equal(rec.merged, 1); assert.ok(x.R.meta(`ops:owner_key_revoked:${x.h.ownerKeyId}`), 'the revocation is back in the ledger')
  refuses(() => x.R.db.prepare("DELETE FROM meta WHERE key LIKE 'ops:owner_key_revoked:%'").run(), /LEDGER\.OWNER_REVOCATION_STICKY/)
  const r = x.od.submit(x.env); assert.deepEqual([r.ok, r.code], [false, 'OWNER.KEY_REVOKED']); assert.equal(x.od.reconcileRevocations().merged, 0, 'idempotent'); x.close()
})

test('NF-3 / missing, stale, untrusted, foreign or unreadable authoritative revocation state keeps owner decisions FAIL CLOSED; a decision is accepted only after a successful reconciliation', async () => {
  const cases = [['stale', (h) => revSource(h, [], { as_of: h.clock.now() - 3 * 3600_000 }), 'OWNER.REVOCATION_STATE_STALE'], ['future-dated', (h) => revSource(h, [], { as_of: h.clock.now() + 3 * 3600_000 }), 'OWNER.REVOCATION_STATE_STALE'], ['untrusted source', (h) => revSource(h, [], { trusted: false }), 'OWNER.REVOCATION_SOURCE_UNTRUSTED'],
    ['untrusted snapshot', (h) => revSource(h, [], { snapshotTrusted: false }), 'OWNER.REVOCATION_SOURCE_UNTRUSTED'], ['other ledger', (h) => revSource(h, [], { ledger_id: 'some-other-ledger' }), 'OWNER.REVOCATION_SOURCE_LEDGER_MISMATCH'], ['unreadable', (h) => revSource(h, [], { throws: true }), 'OWNER.REVOCATION_SOURCE_UNREADABLE']]
  for (const [name, mk, code] of cases) {
    const x = await restoredPreRevocation({ source: (h) => mk(h) }); const r = x.od.submit(x.env); assert.deepEqual([r.ok, r.code], [false, code], name); assert.equal(x.R.getTask(x.a).state, 'blocked', name); assert.equal(x.od.reconcileRevocations().ok, false, name); x.close()
  }
  const ok = await restoredPreRevocation({ source: (h) => revSource(h, []) }) // an authoritative, fresh source that does NOT list the key (e.g. nothing was ever revoked there): reconciliation succeeds and the decision is evaluated normally
  assert.equal(ok.od.reconcileRevocations().ok, true); const r = ok.od.submit(ok.env); assert.notEqual(r.code, 'OWNER.REVOCATION_RECONCILIATION_REQUIRED'); ok.close()
})

test('NF-3 / a configured source that goes stale during normal operation stops owner decisions (fail closed) until it is read again; the controller\'s own revocation is mirrored to the source', async () => {
  const h = await ownerHarness(); const src = revSource(h, []); const od = new OwnerDecisions({ ledger: h.ledger, engine: h.engine, policy: h.policy, ownerKeyIds: [h.ownerKeyId], validate: h.authority?.evidence?.validateEvidence, revocationSource: src, revocationMaxAgeMs: 30 * MIN }); od.install()
  const a = api(h, 'st'); h.block(a); assert.equal(od.reconcileRevocations().ok, true); h.clock.advance(3 * MIN); const c = h.ask(a, 'unblock'); const live = od.submit(h.sign(c).envelope); assert.equal(live.ok, true, JSON.stringify(live)) // fresh: accepted
  const b = api(h, 'st2'); h.block(b); src.read = () => ({ ledger_id: h.ledger.meta('ledger_id'), revoked_key_ids: [], as_of: h.clock.now() - 2 * 3600_000, source: 'SIMULATED', trusted: true }); h.clock.advance(45 * MIN)
  const c2 = h.ask(b, 'unblock'); const r = od.submit(h.sign(c2).envelope); assert.deepEqual([r.ok, r.code], [false, 'OWNER.REVOCATION_STATE_STALE']); assert.equal(h.ledger.getTask(b).state, 'blocked')
  od.revokeOwnerKey('some-other-key', 'ROTATED'); assert.ok(src.ids.includes('some-other-key'), 'revocation recorded in the independent source (best effort)'); h.close()
})
