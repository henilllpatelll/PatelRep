// D3.8 remediation Workstream A — the owner-authorization boundary (S-M1, S-M2, C-L2/S-L1, S-I4, S-I5, C-L9/S-L5 display binding). SIMULATED: temp ledgers, isolated TEST owner keys, no network.
// Every control is shown on the layer that owns it: the engine entry point, the ledger / database (a SECOND handle with no in-process hook), the start-up sequence and the verifier itself.
// The pre-fix behaviour (direct engine.resumeSuspended clearing a terminal suspension and resetting budgets; an alternate handle doing the same; start-up without a verifier) was reproduced on
// f22fde35 and is retained as private evidence (remediation-repro-prefix-SIMULATED.txt); these tests prove each fails safely now.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, copyFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { sign as edSign } from 'node:crypto'
import { ownerHarness, opsHarness, api, st, Ledger, OwnerDecisions } from './d38-helpers.mjs'
import { startOps } from '../ops/controller-start.mjs'
import { installDenyAll, ENFORCEMENT_KEY } from '../ops/owner/decision.mjs'
import { suspendTechnically, suspensionAllowsRun, epochOf } from '../orchestrator/suspension.mjs'
import { checkChallengeDoc, challengeIdOf, renderChallenge } from '../ops/owner/document.mjs'
import { signingMessage } from '../authority/evidence.mjs'
import { loadSigningKey } from '../orchestrator/issuer/key-custody.mjs'
import { signOwnerDecision } from '../ops/owner-signer/signer.mjs'
import { createBackup, listBackups, sealAfterRestore } from '../orchestrator/ledger/disaster-recovery.mjs'

const MIN = 60_000
const events = (h, a) => h.ledger.db.prepare('SELECT COUNT(*) c FROM task_events WHERE task_id=?').get(a).c
const second = (h) => Ledger.openFixture(h.dirs.ledger, { clock: h.clock.now }) // another HOOKLESS handle on the SAME database (NF-4: opened as a fixture so it has no in-process verifier — the point is that the DATABASE refuses; the default-open handle is covered in d38-final-owner)
/** A task with a TERMINAL suspension (automatic engineering stopped for good). */
function terminal(h, name) { const id = api(h, name); h.ledger.transition(id, 'queued'); suspendTechnically(h.engine, id, { cause: 'RETRY_BUDGET_EXHAUSTED', stage: 'planning', terminal: true }); assert.equal(h.ledger.getSuspension(id).disposition, 'terminal'); return id }
const snapshot = (h, id) => JSON.stringify({ s: h.ledger.getSuspension(id), gen: h.ledger.meta(`suspension_gen:${id}`), off: h.ledger.meta(`session_offset:${id}`), epoch: h.ledger.meta(`epoch:${id}`), floor: h.ledger.meta(`epoch_floor:${id}`), ev: events(h, id) })

test('S-M1 engine boundary: a direct engine.resumeSuspended — no argument, a bare id, a made-up id, another task\'s challenge — is REFUSED and changes nothing; budgets are untouched', async () => {
  const h = await ownerHarness(); const id = terminal(h, 'sus1'); const other = terminal(h, 'sus2'); const before = snapshot(h, id)
  assert.equal(h.ledger.meta(ENFORCEMENT_KEY), '1')
  // D3.9-R2 closeout (M22, doc 72): the ENGINE check must refuse by RETURNING OWNER.ACTION_UNAUTHENTICATED — never by letting the call reach the database, whose sticky trigger is the independent backstop (asserted separately below)
  const resume = (...a) => { try { return h.engine.resumeSuspended(...a) } catch (e) { return assert.fail(`the engine boundary did not refuse (the database trigger did: ${String(e?.message).slice(0, 80)})`) } }
  assert.deepEqual(resume(id), { ok: false, problems: ['OWNER.ACTION_UNAUTHENTICATED'] })
  assert.deepEqual(resume(id, { ownerActionId: 'owner-1' }), { ok: false, problems: ['OWNER.ACTION_UNAUTHENTICATED'] })
  assert.deepEqual(resume(id, { ownerActionId: `oa-${'0'.repeat(40)}` }), { ok: false, problems: ['OWNER.ACTION_UNAUTHENTICATED'] })
  const c = h.ask(other, 'resume_suspended'); assert.ok(c.ok) // an OPEN challenge of another task authorizes nothing, and neither does its id for this task
  assert.deepEqual(resume(id, { ownerActionId: c.challenge.challenge_id }), { ok: false, problems: ['OWNER.ACTION_UNAUTHENTICATED'] })
  assert.equal(h.ledger.ownerActionVerifier(id, c.challenge.challenge_id), false, 'the verifier answers only for the decision being applied RIGHT NOW, for its own task')
  assert.equal(snapshot(h, id), before); assert.equal(h.ledger.getSuspension(id).disposition, 'terminal')
  // the sticky DATABASE trigger refuses the very same operation made AROUND the engine (a second hookless handle): a second, independent boundary — neither is disabled to show the other
  const L2 = second(h); assert.throws(() => L2.clearSuspension(id), /LEDGER\.OWNER_RESUME_UNAUTHENTICATED/, 'the database refusal')
  assert.throws(() => L2.db.prepare("UPDATE suspensions SET disposition='cooling_down', retry_at=1 WHERE task_id=?").run(id), /LEDGER\.OWNER_RESUME_UNAUTHENTICATED/); assert.equal(snapshot(h, id), before, 'still nothing changed'); L2.close()
  h.close()
})

test('S-M1 end to end: the authenticated decision resets exactly the targeted task\'s budget, once; the same task cannot be reset again with the old decision; other tasks are untouched', async () => {
  const h = await ownerHarness(); const a = terminal(h, 'sus3'); const b = terminal(h, 'sus4'); const bBefore = snapshot(h, b)
  const c = h.ask(a, 'resume_suspended'); assert.ok(c.ok); assert.match(c.text, /FRESH engineering budget/); const env = h.sign(c).envelope
  const r = h.od.submit(env); assert.equal(r.applied, true)
  assert.equal(h.ledger.getSuspension(a), null); assert.equal(h.ledger.meta(`suspension_gen:${a}`), '1'); assert.equal(h.ledger.meta(`epoch:${a}`), '0'); assert.equal(snapshot(h, b), bBefore)
  assert.deepEqual(h.engine.resumeSuspended(a, { ownerActionId: c.challenge.challenge_id }), { ok: false, problems: ['SUSPENSION.NONE'] })
  // a second suspension of the same task needs a NEW challenge (new generation => new blocker identity): the first decision is spent
  suspendTechnically(h.engine, a, { cause: 'RETRY_BUDGET_EXHAUSTED', stage: 'planning', terminal: true })
  assert.deepEqual(h.engine.resumeSuspended(a, { ownerActionId: c.challenge.challenge_id }), { ok: false, problems: ['OWNER.ACTION_UNAUTHENTICATED'] })
  const replay = h.od.submit(env); assert.equal(replay.ok, true); assert.equal(replay.duplicate, true); assert.equal(h.ledger.getSuspension(a).disposition, 'terminal', 'a replay acknowledges history; it never re-applies')
  const c2 = h.ask(a, 'resume_suspended'); assert.ok(c2.ok); assert.notEqual(c2.document.blocker_ref, c.document.blocker_ref, 'the suspension generation is part of the blocker identity')
  assert.match(c2.document.blocker_ref, /^susp:g1:/)
  h.close()
})

test('S-M1 database boundary: a SECOND ledger handle (no hook, no OwnerDecisions) cannot clear or downgrade a terminal suspension, reset a generation / offset / epoch / floor, forge or consume a challenge, cancel a task or clear retry budgets', async () => {
  const h = await ownerHarness(); const id = terminal(h, 'sus5'); const L2 = second(h); const before = snapshot(h, id)
  const refused = (fn, code = /LEDGER\.OWNER_(RESUME|BUDGET_RESET|CANCEL)_UNAUTHENTICATED/) => assert.throws(fn, code)
  refused(() => L2.clearSuspension(id)); refused(() => L2.db.prepare("UPDATE suspensions SET disposition='cooling_down', retry_at=1 WHERE task_id=?").run(id))
  refused(() => L2.setSuspension(id, { epoch: 9, disposition: 'cooling_down', cause: 'X', retryAt: 1 })) // INSERT OR REPLACE over a terminal row
  refused(() => L2.setMeta(`session_offset:${id}`, 99)); refused(() => L2.setMeta(`suspension_gen:${id}`, 5))
  h.ledger.setMeta(`epoch:${id}`, 2); refused(() => L2.setMeta(`epoch:${id}`, 0)); refused(() => L2.db.prepare('UPDATE meta SET value=? WHERE key=?').run('0', `epoch:${id}`)); L2.setMeta(`epoch:${id}`, 3) // rising is fine
  refused(() => L2.setMeta(`epoch_floor:${id}`, '{"rec":0,"rev":0}'))
  // per-fingerprint retry budgets of a task that is NOT being suspended: clearing them is a budget reset
  const live = api(h, 'rb'); h.ledger.db.prepare("INSERT INTO retry_budgets(task_id,stage,fingerprint,attempts,first_at,last_at,next_eligible_at) VALUES (?,'testing','fp',3,1,1,1)").run(live)
  refused(() => L2.db.prepare('DELETE FROM retry_budgets WHERE task_id=?').run(live), /LEDGER\.OWNER_BUDGET_RESET_UNAUTHENTICATED/)
  refused(() => L2.db.prepare('UPDATE tasks SET cancelled=1 WHERE task_id=?').run(id), /LEDGER\.OWNER_CANCEL_UNAUTHENTICATED/)
  // a challenge cannot be minted consumed, nor consumed without genuine consumed owner_decision evidence of this task carrying this id and action
  const ins = (status, ev = null) => L2.db.prepare(`INSERT INTO owner_challenges(challenge_id,task_id,action,repository,policy_revision,state_revision,fencing_token,blocker_ref,restore_epoch,nonce,challenge_digest,challenge_json,channel,issued_at,expires_at,status,evidence_id) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
    .run(`oa-${'a'.repeat(40)}`, id, 'resume_suspended', 'x/y', 'p'.repeat(64), 0, 0, 'susp:g0:x', 'none', 'n'.repeat(32), 'd', '{}', 'dashboard', 1, 2, status, ev)
  refused(() => ins('consumed'), /LEDGER\.CHALLENGE_MUST_BE_CREATED_OPEN/); refused(() => ins('open', 'ev-x'), /LEDGER\.CHALLENGE_MUST_BE_CREATED_OPEN/)
  const c = h.ask(id, 'resume_suspended'); assert.ok(c.ok)
  refused(() => L2.db.prepare("UPDATE owner_challenges SET status='consumed', evidence_id='ev-made-up', consumed_at=1 WHERE challenge_id=?").run(c.challenge.challenge_id), /LEDGER\.CHALLENGE_CONSUMPTION_WITHOUT_EVIDENCE/)
  // even a REAL consumed owner_decision of ANOTHER challenge cannot be re-pointed at this one (the signed payload must carry this id and action)
  const other = terminal(h, 'sus6'); const co = h.ask(other, 'resume_suspended'); assert.ok(h.od.submit(h.sign(co).envelope).applied)
  const evId = h.ledger.db.prepare("SELECT evidence_id FROM evidence WHERE task_id=? AND evidence_type='owner_decision'").get(other).evidence_id
  refused(() => L2.db.prepare("UPDATE owner_challenges SET status='consumed', evidence_id=?, consumed_at=1 WHERE challenge_id=?").run(evId, c.challenge.challenge_id), /LEDGER\.CHALLENGE_CONSUMPTION_WITHOUT_EVIDENCE/)
  assert.equal(snapshot(h, id).replace(/"epoch":"\d"/, ''), before.replace(/"epoch":"\d"/, '')); assert.equal(h.ledger.getSuspension(id).disposition, 'terminal')
  L2.close(); h.close()
})

test('S-M1 transactions: a failed application rolls EVERYTHING back (challenge stays open, suspension and budgets untouched) and the same envelope works once the cause is gone; consumption and mutation are one unit', async () => {
  const h = await ownerHarness(); const id = terminal(h, 'sus7'); const c = h.ask(id, 'resume_suspended'); const env = h.sign(c).envelope; const before = snapshot(h, id)
  const realClear = h.ledger.clearSuspension.bind(h.ledger); h.ledger.clearSuspension = () => { throw new Error('boom') }
  const bad = h.od.submit(env); assert.equal(bad.ok, false); assert.equal(bad.code, 'OWNER.INTERNAL_ERROR'); assert.deepEqual(bad.more, [], 'a raw exception message never reaches the owner channel')
  h.ledger.clearSuspension = realClear
  assert.equal(snapshot(h, id), before); assert.equal(h.ledger.db.prepare('SELECT status FROM owner_challenges WHERE challenge_id=?').get(c.challenge.challenge_id).status, 'open')
  assert.equal(h.ledger.db.prepare("SELECT COUNT(*) c FROM evidence WHERE task_id=? AND consumed_at IS NOT NULL").get(id).c, 0)
  assert.equal(h.od.submit(env).applied, true); assert.equal(h.ledger.getSuspension(id), null)
  h.close()
})

test('S-M1 automatic bounded recovery is NOT mistaken for an owner reset: a cool-down ends by itself with enforcement ON (floor restarts, strategy escalates, epoch only rises) while the owner-controlled generation / session offset never move', async () => {
  const h = await ownerHarness(); const id = api(h, 'auto'); h.ledger.transition(id, 'queued')
  const s = suspendTechnically(h.engine, id, { cause: 'STAGE_FAILURES_EXCEEDED', stage: 'planning' }); assert.equal(s.disposition, 'cooling_down'); assert.equal(epochOf(h.ledger, id), 1)
  assert.equal(suspensionAllowsRun(h.engine, id), false, 'still cooling down')
  h.clock.advance(s.retry_at - h.clock.now() + 1000); assert.equal(suspensionAllowsRun(h.engine, id), true); assert.equal(h.ledger.getSuspension(id), null)
  assert.ok(h.ledger.meta(`epoch_floor:${id}`)); assert.equal(h.ledger.meta(`escalated:${id}`), '1'); assert.equal(h.ledger.meta(`suspension_gen:${id}`), null); assert.equal(h.ledger.meta(`session_offset:${id}`), null)
  const s2 = suspendTechnically(h.engine, id, { cause: 'STAGE_FAILURES_EXCEEDED', stage: 'planning' }); assert.equal(s2.epoch, 2); assert.equal(epochOf(h.ledger, id), 2)
  // an early / alternate-handle clear of a cooling-down suspension grants no fresh budget: counters did not move and the floor stays closed to anyone but the automatic path
  // the floor restarts the per-epoch counts: with NO suspension to end, nobody but an authenticated resume may move it (it can move only together with the cool-down it ends)
  const L2 = second(h); h.clock.advance(s2.retry_at - h.clock.now() + 1000); assert.equal(suspensionAllowsRun(h.engine, id), true); assert.throws(() => L2.setMeta(`epoch_floor:${id}`, '{"rec":0,"rev":0}'), /LEDGER.OWNER_RESUME_UNAUTHENTICATED/); assert.throws(() => L2.setMeta(`epoch:${id}`, 0), /LEDGER.OWNER_RESUME_UNAUTHENTICATED/)
  L2.close(); h.close()
})

test('S-M1 other entry points: unblock and cancel are refused without authority at the engine, the ledger and the database; every owner_action_id event needs a consumed challenge of its own task', async () => {
  const h = await ownerHarness(); const a = api(h, 'blk'); h.block(a); const b = api(h, 'cnl'); h.ledger.transition(b, 'queued')
  assert.deepEqual(h.engine.ownerResolve(a, 'bare').problems, ['EVENT.OWNER_ACTION_UNVERIFIED']); assert.equal(st(h, a), 'blocked')
  assert.deepEqual(h.ledger.cancel(b, {}).problems, ['TASK.OWNER_ACTION_REQUIRED']); assert.equal(h.ledger.cancel(b, { ownerActionId: 'bare' }).ok, false); assert.equal(h.ledger.getTask(b).cancelled, 0)
  const L2 = second(h); assert.throws(() => L2.transition(a, L2.resumeTarget(a), { owner_action_id: 'bare' }), /LEDGER\.OWNER_ACTION_UNAUTHENTICATED/); assert.throws(() => L2.cancel(b, { ownerActionId: 'bare' }), /LEDGER\.OWNER_ACTION_UNAUTHENTICATED/)
  // a consumed challenge of task A never authorizes an event of task B
  const ca = h.ask(a, 'unblock'); assert.ok(h.od.submit(h.sign(ca).envelope).applied); assert.notEqual(st(h, a), 'blocked')
  const blk2 = api(h, 'blk2'); h.block(blk2); assert.throws(() => L2.transition(blk2, L2.resumeTarget(blk2), { owner_action_id: ca.challenge.challenge_id }), /LEDGER\.OWNER_ACTION_UNAUTHENTICATED/)
  L2.close(); h.close()
})

test('S-M2 start-up is FAIL CLOSED: no decisions configured -> durable deny-all (explicit, degraded, nothing accepted); no signer registry -> deny-all; install failure -> start-up REFUSED with deny-all persisted; decisions of another ledger -> refused; a second handle can never restore presence-only behaviour', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'dh38-start-'))
  // (1) fresh database, nothing configured: the pre-fix code reported {enforced:false}
  const h = await opsHarness({ config: 'authoritative_test' }); assert.equal(h.ledger.meta(ENFORCEMENT_KEY), null)
  const s = await startOps({ engine: h.engine, lockFile: path.join(dir, 'a.lock'), decisions: null }); assert.equal(s.ok, true)
  assert.deepEqual([s.steps.owner_enforcement.enforced, s.steps.owner_enforcement.mode, s.steps.owner_enforcement.reason], [true, 'deny_all', 'NO_OWNER_DECISIONS_CONFIGURED']); assert.deepEqual(s.degraded, ['OWNER.DENY_ALL:NO_OWNER_DECISIONS_CONFIGURED'])
  assert.equal(h.ledger.meta(ENFORCEMENT_KEY), '1'); assert.equal(h.ledger.ownerActionVerifier('t', 'oa-x'), false)
  const a = api(h, 'blk'); h.engine.applyWait(a, { kind: 'blocked', reason: 'OWNER_AUTH_EXPIRED', codes: ['AUTH.LOGIN_EXPIRED'] }); assert.deepEqual(h.engine.ownerResolve(a, 'bare').problems, ['EVENT.OWNER_ACTION_UNVERIFIED'])
  const L2 = second(h); assert.equal(L2.ownerActionVerifier, null); assert.throws(() => L2.transition(a, L2.resumeTarget(a), { owner_action_id: 'bare' }), /LEDGER\.OWNER_ACTION_UNAUTHENTICATED/, 'the database itself keeps refusing after a restart / second handle'); L2.close()
  s.release()
  // (2) decisions configured but NO signer registry / owner keys: explicit deny-all, every submission refused
  const od0 = new OwnerDecisions({ ledger: h.ledger, engine: h.engine, policy: h.policy, ownerKeyIds: [] }); const s2 = await startOps({ engine: h.engine, lockFile: path.join(dir, 'b.lock'), decisions: od0 }); assert.equal(s2.ok, true)
  assert.deepEqual([s2.steps.owner_enforcement.mode, s2.steps.owner_enforcement.reason, s2.steps.owner_enforcement.owner_keys], ['deny_all', 'NO_OWNER_KEYS_CONFIGURED', 0]); assert.deepEqual(od0.submit({ payload: { evidence_type: 'owner_decision' } }).code, 'OWNER.NO_OWNER_KEYS_CONFIGURED'); s2.release()
  // (3) initialization failure: start-up REFUSED, deny-all persisted anyway
  const broken = { L: h.ledger, install() { throw new Error('registry unreadable') } }; const s3 = await startOps({ engine: h.engine, lockFile: path.join(dir, 'c.lock'), decisions: broken }); assert.deepEqual([s3.ok, s3.code], [false, 'OWNER.ENFORCEMENT_UNAVAILABLE'])
  assert.equal(h.ledger.meta(ENFORCEMENT_KEY), '1'); assert.equal(h.ledger.ownerActionVerifier('t', 'x'), false)
  // (4) the flag that does not persist is a refusal, not a warning
  const lying = { L: h.ledger, install: () => ({ enforced: false }) }; const s4 = await startOps({ engine: h.engine, lockFile: path.join(dir, 'd.lock'), decisions: lying }); assert.equal(s4.ok, false)
  // (5) decisions that belong to ANOTHER ledger never count for this one
  const other = await opsHarness({ config: 'authoritative_test' }); const foreign = new OwnerDecisions({ ledger: other.ledger, engine: other.engine, policy: other.policy, ownerKeyIds: ['k'] })
  const s5 = await startOps({ engine: h.engine, lockFile: path.join(dir, 'e.lock'), decisions: foreign }); assert.deepEqual([s5.ok, s5.code], [false, 'OWNER.ENFORCEMENT_UNAVAILABLE'])
  assert.throws(() => h.ledger.setMeta(ENFORCEMENT_KEY, '0'), /LEDGER\.OWNER_ENFORCEMENT_IS_STICKY/); assert.throws(() => h.ledger.db.prepare('DELETE FROM meta WHERE key=?').run(ENFORCEMENT_KEY), /LEDGER\.OWNER_ENFORCEMENT_IS_STICKY/)
  other.close(); h.close()
})

test('S-M2 migrated, restored and re-opened databases: start-up re-asserts enforcement on a restored ledger that predates the flag; a re-open of an enforcing database keeps it; installDenyAll is idempotent', async () => {
  const h = await ownerHarness(); const a = api(h, 'dr'); h.block(a)
  const bdir = mkdtempSync(path.join(os.tmpdir(), 'dh38-bk-')); const b = createBackup(h.ledger, bdir); assert.ok(b.ok)
  const L3 = Ledger.open(h.dirs.ledger, { clock: h.clock.now }); assert.equal(L3.meta(ENFORCEMENT_KEY), '1'); L3.close()
  assert.equal(installDenyAll(h.ledger).enforced, true); assert.equal(installDenyAll(h.ledger, 'AGAIN').enforced, true)
  // a ledger from a build WITHOUT the flag: emulate with a pristine ledger file (never installed) and start the controller on it
  const pristine = await opsHarness({ config: 'authoritative_test' }); assert.equal(pristine.ledger.meta(ENFORCEMENT_KEY), null)
  const s = await startOps({ engine: pristine.engine, lockFile: path.join(bdir, 'p.lock'), decisions: new OwnerDecisions({ ledger: pristine.ledger, engine: pristine.engine, policy: pristine.policy, ownerKeyIds: ['k1'] }) }); assert.equal(s.ok, true); assert.equal(s.steps.owner_enforcement.mode, 'enforcing')
  assert.equal(pristine.ledger.meta(ENFORCEMENT_KEY), '1'); s.release(); pristine.close(); h.close()
})

test('C-L2 / S-L1 forged duplicate acknowledgement: only the EXACT, previously authenticated envelope is acknowledged (historically, with no effect); forged, unsigned, re-signed, altered, wrong-issuer or wrong-action envelopes reusing a known evidence_id are refused and audited as denied', async () => {
  const h = await ownerHarness(); const id = terminal(h, 'dup'); const c = h.ask(id, 'resume_suspended'); const env = h.sign(c).envelope; assert.ok(h.od.submit(env).applied)
  const evBefore = events(h, id); const audits = () => h.ledger.db.prepare("SELECT outcome, code FROM ops_audit WHERE action='owner_decision_submit' ORDER BY audit_id DESC LIMIT 1").get()
  const exact = h.od.submit(JSON.parse(JSON.stringify(env))); assert.deepEqual([exact.ok, exact.applied, exact.duplicate, exact.historical], [true, false, true, true]); assert.deepEqual({ ...audits() }, { outcome: 'ok', code: 'DUPLICATE_ACK_HISTORICAL' })
  const k = loadSigningKey(h.dirs.keys, h.ownerKeyId).key; const clone = () => JSON.parse(JSON.stringify(env))
  const variants = {
    unsigned: (e) => { delete e.signature; return e }, 'garbage signature': (e) => { e.signature.value = Buffer.alloc(64, 7).toString('base64'); return e }, 'empty signature': (e) => { e.signature.value = ''; return e },
    'altered payload': (e) => { e.payload.expires_at = '2099-01-01T00:00:00Z'; return e }, 'altered decision': (e) => { e.payload.decision.action = 'cancel'; return e }, 'wrong task': (e) => { e.payload.task_id = 'other-task'; return e },
    'wrong issuer identity': (e) => { e.payload.issuer_identity = 'review_gate'; return e }, 'extra field': (e) => { e.extra = 1; return e },
    're-signed with the OWNER key but a different nonce (a second signature)': (e) => { e.payload.nonce = `n-${'ab'.repeat(16)}`; e.signature.value = edSign(null, signingMessage(e.payload), k).toString('base64'); return e },
  }
  for (const [name, f] of Object.entries(variants)) {
    const r = h.od.submit(f(clone())); assert.equal(r.ok, false, `${name} must be refused`); assert.ok(!r.duplicate && !r.historical, name); assert.notEqual(audits().outcome, 'ok', name)
    assert.ok(['OWNER.DUPLICATE_ENVELOPE_MISMATCH', 'OWNER.KEY_NOT_AN_OWNER_KEY', 'OWNER.BAD_OWNER_ACTION_ID', 'OWNER.NOT_AN_OWNER_DECISION', 'OWNER.UNKNOWN_CHALLENGE'].includes(r.code) || /^OWNER\.CHALLENGE_NOT_OPEN/.test(r.code), `${name}: ${r.code}`)
  }
  assert.equal(events(h, id), evBefore, 'no variant changed any state')
  h.close()
})

test('S-I5 revocation: a controller-side revoked owner key is refused IMMEDIATELY and durably — a fresh decision, an already-signed envelope within its lifetime AND the duplicate acknowledgement — and a restart does not forget it', async () => {
  const h = await ownerHarness(); const a = terminal(h, 'rv1'); const b = terminal(h, 'rv2')
  const ca = h.ask(a, 'resume_suspended'); const ea = h.sign(ca).envelope; assert.ok(h.od.submit(ea).applied)
  const cb = h.ask(b, 'resume_suspended'); const eb = h.sign(cb).envelope // signed, not yet submitted: its lifetime is up to 10 minutes
  assert.equal(h.od.revokeOwnerKey(h.ownerKeyId, 'KEY_COMPROMISED').remaining_active_keys, 0)
  assert.equal(h.od.submit(eb).code, 'OWNER.KEY_REVOKED'); assert.equal(h.od.submit(ea).code, 'OWNER.KEY_REVOKED', 'even the historical acknowledgement is withheld for a revoked key')
  assert.equal(h.ledger.getSuspension(b).disposition, 'terminal')
  const restarted = new OwnerDecisions({ ledger: h.ledger, engine: h.engine, policy: h.policy, ownerKeyIds: [h.ownerKeyId], validate: h.authority?.evidence?.validateEvidence }); const inst = restarted.install()
  assert.deepEqual([inst.owner_keys, inst.mode], [0, 'deny_all']); assert.equal(restarted.submit(eb).code, 'OWNER.KEY_REVOKED')
  h.close()
})

test('C-L9 / S-L5 display binding: the blocker reason, codes, state and consequences the owner reads are INSIDE the signed challenge document; changing any of them changes the id; the signer regenerates the text from the document alone', async () => {
  const h = await ownerHarness(); const a = api(h, 'disp'); h.block(a, 'OWNER_AUTH_EXPIRED', ['AUTH.LOGIN_EXPIRED']); const c = h.ask(a, 'unblock'); assert.ok(c.ok)
  const d = c.document; assert.deepEqual(checkChallengeDoc(d), []); assert.equal(d.display.reason, 'OWNER_AUTH_EXPIRED'); assert.deepEqual(d.display.codes, ['AUTH.LOGIN_EXPIRED']); assert.match(d.display.consequence, /does NOT merge, release, change policy/)
  const text = renderChallenge(d); for (const needle of [a, 'UNBLOCK', 'OWNER_AUTH_EXPIRED', 'AUTH.LOGIN_EXPIRED', 'does NOT merge', d.repository, challengeIdOf(d), `state revision ${d.state_revision}`]) assert.ok(text.includes(needle), needle)
  assert.equal(c.text, text, 'what the controller shows and what the signer regenerates are the same function of the same document')
  for (const [k, v] of [['reason', 'something else'], ['consequence', 'harmless'], ['codes', ['OTHER']], ['title', 'x'], ['state', 'y']]) { const tampered = { ...d, display: { ...d.display, [k]: v } }; assert.notEqual(challengeIdOf(tampered), challengeIdOf(d), k) }
  // the signer refuses a document whose display is malformed / unbounded / non-printable, and one whose id does not commit to the (tampered) display
  const t1 = { ...d, display: { ...d.display, reason: 'x'.repeat(500) } }; assert.ok(checkChallengeDoc(t1).includes('CHALLENGE.BAD_DISPLAY_REASON'))
  const t2 = { ...d, display: { ...d.display, reason: 'line\nbreak' } }; assert.ok(checkChallengeDoc(t2).includes('CHALLENGE.BAD_DISPLAY_REASON')); assert.ok(checkChallengeDoc({ ...d, display: undefined }).includes('CHALLENGE.BAD_DISPLAY'))
  const t3 = { ...d, display: { ...d.display, reason: 'a different reason' } }; const sg = signOwnerDecision({ document: t3, claimedId: c.challenge.challenge_id, keyDir: h.dirs.keys, keyId: h.ownerKeyId, confirm: () => true, now: h.clock.now() }); assert.equal(sg.code, 'SIGNER.ID_DOES_NOT_COMMIT_TO_DOCUMENT')
  let shown = null; const ok = signOwnerDecision({ document: d, claimedId: c.challenge.challenge_id, keyDir: h.dirs.keys, keyId: h.ownerKeyId, confirm: (t) => { shown = t; return true }, now: h.clock.now() }); assert.ok(ok.ok); assert.equal(shown, text)
  h.close()
})
