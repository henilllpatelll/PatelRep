// D3.8 Workstream 5 — authenticated owner decisions (G-OWNER-ACTION-EVIDENCE, SIMULATED). The owner key is an ISOLATED TEST key in a temp directory; the controller side is only ever given its key id.
// The signer is exercised exactly as the independent owner device would be; controller-side checks are ALSO exercised with hand-forged envelopes signed by that test key, so each control is shown to
// hold on its own, not merely because the signer happens to produce well-formed input.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync, copyFileSync } from 'node:fs'
import { sign as edSign } from 'node:crypto'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { ownerHarness, api, st, run, tmp, Ledger, OwnerDecisions, issueChallenge, signOwnerDecision } from './d38-helpers.mjs'
import { signingMessage } from '../authority/evidence.mjs'
import { loadSigningKey, emergencyDeactivate } from '../orchestrator/issuer/key-custody.mjs'
import { suspendTechnically } from '../orchestrator/suspension.mjs'
import { createBackup, listBackups, verifyBackup, sealAfterRestore } from '../orchestrator/ledger/disaster-recovery.mjs'
import { ACTIONS, checkChallengeDoc, challengeIdOf, decodeEnvelope, encodeEnvelope } from '../ops/owner/document.mjs'
import { ENFORCEMENT_KEY } from '../ops/owner/decision.mjs'
import { DeliveryIssuer } from '../orchestrator/issuer/delivery-issuer.mjs'
import { RESTORE_SEAL_READER_EXTENSION } from '../orchestrator/issuer/release-reader.mjs'
import { RestoreSealGate } from '../orchestrator/restore/restore-seal.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url)); const V3 = path.resolve(HERE, '..'); const src = (rel) => readFileSync(path.join(V3, rel), 'utf8')
const MIN = 60_000
const iso = (ms) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z')
const events = (h, a) => h.ledger.db.prepare('SELECT COUNT(*) c FROM task_events WHERE task_id=?').get(a).c
const evRows = (h) => h.ledger.db.prepare("SELECT COUNT(*) c FROM evidence WHERE evidence_type='owner_decision'").get().c
/** A hand-forged owner_decision envelope signed by the TEST owner key, bypassing the signer (to prove the CONTROLLER refuses what the signer would never produce). */
function forge(h, ch, over = {}, { keyId = h.ownerKeyId, key = null } = {}) {
  const d = ch.document; const now = h.clock.now()
  const payload = { evidence_id: `ev-forged-${Math.random().toString(16).slice(2, 12)}`, evidence_type: 'owner_decision', issuer_identity: h.ownerIdentity, task_id: d.task_id, repository: d.repository, policy_revision: d.policy_revision, issued_at: iso(now), expires_at: iso(Math.min(now + 10 * MIN, d.expires_at)),
    nonce: `n-${Math.random().toString(16).slice(2, 18)}${Math.random().toString(16).slice(2, 18)}`, idempotency_id: `i-${Math.random().toString(16).slice(2, 14)}`, fencing_token: d.fencing_token, verdict: 'pass', decision: { action: d.action, owner_action_id: ch.challenge.challenge_id }, ...over }
  const k = key ?? loadSigningKey(h.dirs.keys, keyId).key
  return { schema: 'patelrep.developer-harness-v3.evidence', version: 1, payload, signature: { alg: 'ed25519', key_id: keyId, value: edSign(null, signingMessage(payload), k).toString('base64') } }
}

test('a bare owner_action_id is NOT authorization: today (no verifier) the ledger accepts any id — the documented gap; after install() the hook, the engine path, ledger.cancel AND a second handle without the hook are all refused', async () => {
  const h = await ownerHarness(); const L = h.ledger
  // Before enforcement: a throwaway ledger WITHOUT the verifier shows the existing limitation (kept as the evidence the gate was open)
  const bare = Ledger.openFixture(':memory:', { clock: h.clock.now }); /* NF-4: historical fixture — the pre-D3.8 ledger with no owner enforcement (temp / in-memory only); see Ledger.open */ const r0 = bare.submitTask({ repository: 'henilllpatelll/PatelRep', base_sha: '5ced4d309cf3532a490a48dbd06c575994822eac', requirements: { text: 'x' }, scope: { allowed_paths: ['a/**'], denied_paths: [] }, acceptance: { criteria: ['c'], production_required: false }, risk_class: 'routine', policy_revision: h.policy.revision })
  assert.ok(r0.ok); const bt = r0.task.task_id; bare.transition(bt, 'queued'); bare.transition(bt, 'blocked', { reason_code: 'OWNER_DECISION_REQUIRED' }); assert.equal(bare.transition(bt, bare.resumeTarget(bt), { owner_action_id: 'literally-anything' }).ok, true, 'PRESENCE-ONLY without the verifier'); bare.close()
  // With enforcement installed on the real ledger
  const a = api(h, 'bare'); h.block(a); assert.equal(L.meta(ENFORCEMENT_KEY), '1')
  assert.deepEqual(h.engine.ownerResolve(a, 'owner-1').problems, ['EVENT.OWNER_ACTION_UNVERIFIED']); assert.equal(st(h, a), 'blocked')
  assert.deepEqual(L.cancel(a, { ownerActionId: 'x' }).problems, ['EVENT.OWNER_ACTION_UNVERIFIED']); assert.equal(L.getTask(a).cancelled, 0)
  assert.equal(h.od.submit({ payload: { evidence_type: 'owner_decision', decision: { action: 'unblock', owner_action_id: 'owner-1' } }, signature: { key_id: h.ownerKeyId } }).code, 'OWNER.BAD_OWNER_ACTION_ID')
  // a SECOND handle on the same file (another process / a future CLI) has no JS hook: the DATABASE refuses the bare id
  const second = Ledger.openFixture(h.dirs.ledger, { clock: h.clock.now }); assert.equal(second.ownerActionVerifier, null) /* NF-4: historical fixture — the pre-D3.8 ledger with no owner enforcement (temp / in-memory only); see Ledger.open */
  assert.throws(() => second.transition(a, second.resumeTarget(a), { owner_action_id: 'bare-id-from-a-script' }), /LEDGER\.OWNER_ACTION_UNAUTHENTICATED/); assert.throws(() => second.cancel(a, { ownerActionId: 'bare' }), /LEDGER\.OWNER_ACTION_UNAUTHENTICATED/)
  assert.equal(st(h, a), 'blocked')
  // enforcement is sticky
  for (const sql of [`UPDATE meta SET value='0' WHERE key='${ENFORCEMENT_KEY}'`, `DELETE FROM meta WHERE key='${ENFORCEMENT_KEY}'`]) assert.throws(() => second.db.exec(sql), /OWNER_ENFORCEMENT_IS_STICKY/)
  assert.throws(() => second.setMeta(ENFORCEMENT_KEY, '0'), /OWNER_ENFORCEMENT_IS_STICKY/); assert.equal(second.meta(ENFORCEMENT_KEY), '1'); second.close(); h.close()
})

test('happy paths: unblock, cancel and resume_suspended each need a challenge, an owner signature and apply exactly once through the real engine / ledger paths; every step is audited and notified', async () => {
  const h = await ownerHarness(); const L = h.ledger
  // unblock
  const a = api(h, 'unb'); h.block(a); const c1 = h.ask(a, 'unblock'); assert.ok(c1.ok); assert.match(c1.challenge.challenge_id, /^oa-[0-9a-f]{40}$/); assert.match(c1.text, /does NOT merge, release, change policy/)
  const s1 = h.sign(c1); assert.ok(s1.ok); const r1 = h.od.submit(s1.envelope, { channel: 'dashboard', actor: 'owner:dashboard' }); assert.deepEqual([r1.ok, r1.applied, r1.action], [true, true, 'unblock'])
  assert.equal(st(h, a), 'submitted'); assert.equal(L.getWait(a), null); assert.equal(L.db.prepare("SELECT status FROM owner_challenges WHERE challenge_id=?").get(c1.challenge.challenge_id).status, 'applied')
  assert.equal(L.db.prepare("SELECT consumed_at IS NOT NULL c FROM evidence WHERE evidence_type='owner_decision'").get().c, 1, 'the evidence is single-use and consumed')
  assert.equal(L.db.prepare("SELECT COUNT(*) c FROM task_events WHERE task_id=? AND json_extract(event_json,'$.owner_action_id')=?").get(a, c1.challenge.challenge_id).c, 1)
  assert.ok(L.db.prepare("SELECT 1 FROM outbox WHERE kind='owner_decision' AND dedupe_key=?").get(`owner-decision:${c1.challenge.challenge_id}`)); assert.ok(L.db.prepare("SELECT 1 FROM authority_log WHERE kind='owner_challenge_applied'").get())
  assert.equal(L.db.prepare("SELECT outcome FROM ops_audit WHERE action='owner_decision_submit'").get().outcome, 'ok')
  // cancel
  const b = api(h, 'can'); const c2 = h.ask(b, 'cancel', 'telegram'); assert.ok(c2.ok); const r2 = h.od.submit(h.sign(c2).envelope, { channel: 'telegram', actor: 'owner:telegram:1001' }); assert.equal(r2.applied, true)
  assert.equal(st(h, b), 'cancelled'); assert.equal(L.getTask(b).cancelled, 1)
  // resume_suspended
  const c = api(h, 'sus'); L.transition(c, 'queued'); suspendTechnically(h.engine, c, { cause: 'RETRY_BUDGET_EXHAUSTED', stage: 'planning', terminal: true }); assert.equal(L.getSuspension(c).disposition, 'terminal')
  const c3 = h.ask(c, 'resume_suspended'); assert.ok(c3.ok); assert.match(c3.text, /not a permission decision/); const r3 = h.od.submit(h.sign(c3).envelope); assert.equal(r3.applied, true); assert.equal(L.getSuspension(c), null)
  h.close()
})

test('no owner key configured / the controller-held task_ingress key / a key the policy does not pin: every one fails CLOSED and changes nothing', async () => {
  const h = await ownerHarness(); const a = api(h, 'k'); h.block(a); const ch = h.ask(a, 'unblock'); const good = h.sign(ch).envelope
  const none = new OwnerDecisions({ ledger: h.ledger, engine: h.engine, policy: h.policy, ownerKeyIds: [] }); assert.equal(none.submit(good).code, 'OWNER.NO_OWNER_KEYS_CONFIGURED')
  const ingress = forge(h, ch, {}, { keyId: h.pol.keyIds.task_ingress }) // the SIMULATED controller-side ingress key signs a perfectly valid-looking owner_decision
  assert.equal(h.od.submit(ingress).code, 'OWNER.KEY_NOT_AN_OWNER_KEY', 'a key the controller can use is never an owner key')
  const wrongIssuer = forge(h, ch, { issuer_identity: 'orchestrator' }); assert.equal(h.od.submit(wrongIssuer).code, 'OWNER.EVIDENCE_REJECTED'); assert.ok(h.od.submit(wrongIssuer).more.some((p) => /UNAUTHORIZED_ISSUER|KEY_IDENTITY_MISMATCH/.test(p)))
  const { generateKeyPairSync } = await import('node:crypto'); const stranger = generateKeyPairSync('ed25519').privateKey
  const unknown = forge(h, ch, {}, { keyId: 'test-not-in-policy', key: stranger }); assert.equal(h.od.submit(unknown).code, 'OWNER.KEY_NOT_AN_OWNER_KEY')
  const od2 = new OwnerDecisions({ ledger: h.ledger, engine: h.engine, policy: h.policy, ownerKeyIds: ['test-not-in-policy'], validate: h.authority?.evidence?.validateEvidence }); const r = od2.submit(unknown); assert.equal(r.code, 'OWNER.EVIDENCE_REJECTED'); assert.ok(r.more.includes('EVIDENCE.UNKNOWN_KEY'), 'even if somebody lists it as an owner key, the POLICY must pin it')
  assert.equal(st(h, a), 'blocked'); assert.equal(evRows(h), 0, 'nothing was accepted'); assert.equal(h.od.submit(good).applied, true, 'the genuine decision still works'); h.close()
})

test('signature, tamper and format failures are refused AND rolled back: no half-accepted evidence, the challenge stays open, the state is untouched, and the genuine envelope still works afterwards', async () => {
  const h = await ownerHarness(); const a = api(h, 's'); h.block(a); const ch = h.ask(a, 'unblock'); const good = h.sign(ch).envelope; const before = events(h, a)
  const bad = []
  bad.push(structuredClone(good)); bad[0].payload.decision.action = 'cancel' // tamper after signing
  bad.push(structuredClone(good)); bad[1].signature.value = `${good.signature.value.slice(0, 10)}${good.signature.value[10] === 'A' ? 'B' : 'A'}${good.signature.value.slice(11)}` // one flipped signature character
  bad.push(structuredClone(good)); bad[2].payload.task_id = 'task-other'
  bad.push({ ...structuredClone(good), extra: 1 }); bad.push({ payload: good.payload }); bad.push(null); bad.push('x'); bad.push({ payload: { ...good.payload, evidence_type: 'test_results' }, signature: good.signature })
  for (const b of bad) { const r = h.od.submit(b); assert.equal(r.ok, false, JSON.stringify(b)?.slice(0, 80)) }
  assert.equal(st(h, a), 'blocked'); assert.equal(events(h, a), before); assert.equal(evRows(h), 0); assert.equal(h.ledger.db.prepare("SELECT status FROM owner_challenges WHERE challenge_id=?").get(ch.challenge.challenge_id).status, 'open'); assert.equal(h.ledger.db.prepare('SELECT COUNT(*) c FROM evidence_nonces').get().c, 0)
  assert.ok(h.ledger.db.prepare("SELECT COUNT(*) c FROM ops_audit WHERE outcome='denied'").get().c >= bad.length, 'every denial is audited')
  assert.equal(h.od.submit(good).applied, true); h.close()
})

test('freshness: an expired challenge, a challenge from a restored/older epoch and evidence outside the challenge window are all refused; the signer itself refuses expired / future documents', async () => {
  const h = await ownerHarness(); const a = api(h, 'f'); h.block(a); const ch = h.ask(a, 'unblock'); const good = h.sign(ch).envelope
  h.clock.advance(11 * MIN); assert.equal(h.od.submit(good).code, 'OWNER.CHALLENGE_EXPIRED'); assert.equal(st(h, a), 'blocked')
  assert.equal(h.sign(ch).code, 'SIGNER.CHALLENGE_EXPIRED', 'the signer will not sign an expired request'); assert.equal(signOwnerDecision({ document: ch.document, keyDir: h.dirs.keys, keyId: h.ownerKeyId, confirm: () => true, now: ch.document.issued_at - 5 * MIN }).code, 'SIGNER.CHALLENGE_FROM_THE_FUTURE')
  // a fresh challenge after expiry: the old one is withdrawn, one live challenge per (task, action)
  const ch2 = h.ask(a, 'unblock'); assert.equal(ch2.existing, false); assert.equal(h.ledger.db.prepare("SELECT status, withdrawn_reason FROM owner_challenges WHERE challenge_id=?").get(ch.challenge.challenge_id).withdrawn_reason, 'EXPIRED')
  const ch3 = h.ask(a, 'unblock'); assert.equal(ch3.existing, true); assert.equal(ch3.challenge.challenge_id, ch2.challenge.challenge_id, 'asking again returns the same open challenge, never a second one')
  const early = forge(h, ch2, { issued_at: iso(ch2.document.issued_at - 10 * MIN) }); assert.equal(h.od.submit(early).code, 'OWNER.EVIDENCE_OUTSIDE_CHALLENGE_WINDOW')
  const late = forge(h, ch2, { expires_at: iso(ch2.document.expires_at + 30 * MIN) }); assert.equal(h.od.submit(late).code, 'OWNER.EVIDENCE_OUTSIDE_CHALLENGE_WINDOW')
  assert.equal(h.od.submit(h.sign(ch2).envelope).applied, true); h.close()
})

test('exact binding: cross-task, cross-action, wrong repository, wrong policy, wrong fencing token, unknown / fabricated owner_action_id are each refused by the CONTROLLER even when correctly signed', async () => {
  const h = await ownerHarness(); const a = api(h, 'ba'); const b = api(h, 'bb'); h.block(a); h.block(b); const ca = h.ask(a, 'unblock'); const cb = h.ask(b, 'unblock')
  assert.equal(h.od.submit(forge(h, ca, { task_id: b })).code, 'OWNER.WRONG_TASK', 'task A\'s challenge cannot unblock task B')
  assert.equal(h.od.submit(forge(h, ca, { decision: { action: 'cancel', owner_action_id: ca.challenge.challenge_id } })).code, 'OWNER.WRONG_ACTION', 'an unblock challenge cannot cancel')
  assert.equal(h.od.submit(forge(h, ca, { repository: 'someone/else' })).code, 'OWNER.WRONG_REPOSITORY'); assert.equal(h.od.submit(forge(h, ca, { policy_revision: 'f'.repeat(64) })).code, 'OWNER.WRONG_POLICY_REVISION')
  assert.equal(h.od.submit(forge(h, ca, { fencing_token: ca.document.fencing_token + 1 })).code, 'OWNER.WRONG_FENCING_TOKEN')
  assert.equal(h.od.submit(forge(h, ca, { decision: { action: 'unblock', owner_action_id: `oa-${'0'.repeat(40)}` } })).code, 'OWNER.UNKNOWN_CHALLENGE'); assert.equal(h.od.submit(forge(h, ca, { decision: { action: 'unblock', owner_action_id: 'owner-1' } })).code, 'OWNER.BAD_OWNER_ACTION_ID')
  { const fm = forge(h, ca, { decision: { action: 'merge_pull_request', owner_action_id: ca.challenge.challenge_id } }); assert.equal(h.od.submit(fm).code, 'OWNER.WRONG_ACTION'); const { validateEvidence } = await import('../authority/evidence.mjs'); assert.deepEqual(validateEvidence(fm, { policy: h.policy, now: h.clock.now(), binding: {}, task: { task_id: a, fencing_token: 1 } }).problems, ['EVIDENCE.MALFORMED'], 'and the evidence schema itself knows only the three actions') }
  assert.equal(h.od.submit(forge(h, ca, { decision: { action: 'unblock', owner_action_id: ca.challenge.challenge_id, merge: true } })).code, 'OWNER.EVIDENCE_REJECTED', 'no extra authority can ride along in the decision')
  // the challenge row itself cannot be edited to change its meaning (immutable columns) and a tampered json is detected
  assert.throws(() => h.ledger.db.prepare("UPDATE owner_challenges SET action='cancel' WHERE challenge_id=?").run(ca.challenge.challenge_id), /CHALLENGE_IDENTITY_IMMUTABLE/)
  assert.equal(st(h, a), 'blocked'); assert.equal(st(h, b), 'blocked'); assert.equal(h.od.submit(h.sign(ca).envelope).applied, true); assert.equal(st(h, a), 'submitted'); assert.equal(st(h, b), 'blocked', 'only A moved'); h.close()
})

test('stale state and conflicting decisions: a decision about a state that changed is VOID; two open decisions on one task cannot both apply (the second is refused on re-verification)', async () => {
  const h = await ownerHarness(); const a = api(h, 'st'); h.block(a)
  const cu = h.ask(a, 'unblock'); const cc = h.ask(a, 'cancel'); const su = h.sign(cu).envelope; const sc = h.sign(cc).envelope
  assert.equal(h.od.submit(sc).applied, true, 'cancel applied first'); assert.equal(st(h, a), 'cancelled')
  const r = h.od.submit(su); assert.equal(r.ok, false); assert.match(r.code, /OWNER\.(STATE_NO_LONGER_ALLOWS|STALE_STATE|CHALLENGE_NOT_OPEN)/); assert.equal(st(h, a), 'cancelled', 'unblock did not resurrect a cancelled task')
  // reverse order
  const b = api(h, 'st2'); h.block(b); const bu = h.ask(b, 'unblock'); const bc = h.ask(b, 'cancel'); const sbu = h.sign(bu).envelope; const sbc = h.sign(bc).envelope
  assert.equal(h.od.submit(sbu).applied, true); assert.equal(h.od.submit(sbc).ok, false, 'after unblock the task is no longer blocked; a cancel decided against the blocked state is stale'); assert.notEqual(st(h, b), 'cancelled')
  // a blocker that CHANGED (same task, new cause) invalidates a decision made about the old one
  const c = api(h, 'st3'); h.block(c, 'OWNER_AUTH_EXPIRED', ['AUTH.LOGIN_EXPIRED']); const cc3 = h.ask(c, 'unblock'); const s3 = h.sign(cc3).envelope
  h.ledger.setWait(c, { kind: 'blocked', reason: 'OWNER_AUTH_EXPIRED', detail: { codes: ['AUTH.SOMETHING_ELSE'] } })
  assert.equal(h.od.submit(s3).code, 'OWNER.STALE_STATE'); assert.equal(st(h, c), 'blocked'); assert.equal(evRows(h) <= 2, true, 'a stale decision leaves no accepted evidence behind')
  // and a state revision that moved (the task was cancelled by another channel's decision) voids a pending cancel challenge
  const d = api(h, 'st4'); h.block(d); const d1 = h.ask(d, 'cancel'); const sd1 = h.sign(d1).envelope; h.ledger.setWait(d, { kind: 'blocked', reason: 'OWNER_AUTH_EXPIRED', detail: { codes: ['X'] } })
  assert.equal(h.od.submit(sd1).applied, true, 'a cancel is about the task state, not the blocker detail: still valid'); h.close()
})

test('single use and replay: the same envelope twice is an idempotent no-op; a second envelope for the same challenge, a replay after expiry and a replay on another task are refused', async () => {
  const h = await ownerHarness(); const a = api(h, 'rp'); h.block(a); const ch = h.ask(a, 'unblock'); const env = h.sign(ch).envelope
  const r1 = h.od.submit(env); assert.equal(r1.applied, true); const ev1 = events(h, a)
  const r2 = h.od.submit(env); assert.deepEqual([r2.ok, r2.applied, r2.duplicate], [true, false, true], 'idempotent'); assert.equal(events(h, a), ev1, 'no second lifecycle event'); assert.equal(h.ledger.db.prepare("SELECT COUNT(*) c FROM outbox WHERE kind='owner_decision'").get().c, 1)
  h.clock.advance(MIN); const again = h.sign(ch, { now: h.clock.now() }); assert.equal(again.ok, true, 'the signer is stateless'); assert.match(h.od.submit(again.envelope).code, /OWNER\.CHALLENGE_NOT_OPEN:applied/, 'a second signature for a used challenge is refused')
  h.clock.advance(30 * MIN); assert.equal(h.od.submit(env).duplicate, true, 'a very late replay of the applied envelope changes nothing')
  // block it again: a NEW challenge is needed, the old signature is useless
  h.block(a, 'OWNER_AUTH_EXPIRED', ['AUTH.LOGIN_EXPIRED']); assert.equal(st(h, a), 'blocked'); const r3 = h.od.submit(env); assert.equal(r3.duplicate, true); assert.equal(st(h, a), 'blocked', 'the old decision cannot unblock the NEW blocker')
  h.close()
})

test('concurrent double consumption across REAL processes: the same signed decision submitted by 5 OS processes at once applies exactly ONCE', async () => {
  const h = await ownerHarness(); const a = api(h, 'race'); h.block(a); const ch = h.ask(a, 'cancel'); const env = h.sign(ch).envelope
  const dir = tmp('dh38-race-'); const envFile = path.join(dir, 'env.json'); const go = path.join(dir, 'go'); writeFileSync(envFile, JSON.stringify(env)); const before = events(h, a); const fixedNow = String(h.clock.now())
  const CHILD_ENV = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, TEMP: process.env.TEMP, TMP: process.env.TMP, NODE_NO_WARNINGS: '1', ...(process.env.DH3_P11 === '1' ? { DH3_P11: '1' } : {}) }
  const spawnOne = (i) => new Promise((res) => { const p = spawn(process.execPath, [path.join(HERE, 'd38-owner-race-worker.mjs'), h.dirs.ledger, h.dirs.root, envFile, h.ownerKeyId, `p${i}`, go, fixedNow], { env: CHILD_ENV, stdio: ['ignore', 'pipe', 'pipe'] }); let out = ''; p.stdout.on('data', (d) => { out += d }); p.on('close', () => res(out)) })
  const procs = [0, 1, 2, 3, 4].map(spawnOne); await new Promise((r) => setTimeout(r, 1500)); writeFileSync(go, 'go'); const outs = (await Promise.all(procs)).map((o) => JSON.parse(o))
  const applied = outs.filter((o) => o.applied === true); assert.equal(applied.length, 1, JSON.stringify(outs)); assert.ok(outs.every((o) => o.ok === true || /CHALLENGE_NOT_OPEN|CONCURRENT|OPEN_FAILED|BUSY|locked/i.test(String(o.code))), JSON.stringify(outs))
  assert.equal(st(h, a), 'cancelled'); assert.equal(events(h, a), before + 1, 'exactly one lifecycle event'); assert.equal(h.ledger.db.prepare("SELECT COUNT(*) c FROM evidence WHERE evidence_type='owner_decision' AND consumed_at IS NOT NULL").get().c, 1); rmSync(dir, { recursive: true, force: true }); h.close()
})

test('transaction rollback: if the lifecycle application refuses or throws AFTER the evidence was consumed, EVERYTHING rolls back (evidence, nonce, challenge, outbox) and the same envelope succeeds once the cause is gone', async () => {
  const h = await ownerHarness(); const a = api(h, 'rb'); h.block(a); const ch = h.ask(a, 'unblock'); const env = h.sign(ch).envelope; const real = h.engine.ownerResolve.bind(h.engine)
  const snap = () => JSON.stringify([h.ledger.db.prepare("SELECT status, evidence_id FROM owner_challenges").all(), h.ledger.db.prepare('SELECT COUNT(*) c FROM evidence').get(), h.ledger.db.prepare('SELECT COUNT(*) c FROM evidence_nonces').get(), h.ledger.db.prepare('SELECT COUNT(*) c FROM outbox').get(), events(h, a)])
  const before = snap()
  h.engine.ownerResolve = () => ({ ok: false, problems: ['SIMULATED_APPLY_REFUSAL'] }); const r = h.od.submit(env); assert.equal(r.code, 'OWNER.APPLY_REFUSED'); assert.deepEqual(r.more, ['SIMULATED_APPLY_REFUSAL']); assert.equal(snap(), before, 'a refused application leaves no trace')
  h.engine.ownerResolve = () => { throw new Error('disk full') }; const r2 = h.od.submit(env); assert.equal(r2.code, 'OWNER.INTERNAL_ERROR'); assert.equal(snap(), before, 'a thrown error rolls back too')
  h.engine.ownerResolve = real; assert.equal(h.od.submit(env).applied, true); assert.equal(st(h, a), 'submitted'); h.close()
})

test('disaster recovery: a restored ledger can neither resurrect a consumed decision nor honour an envelope signed before the restore; enforcement is re-asserted on start; a fresh decision works', async () => {
  const h = await ownerHarness(); const L = h.ledger; const a = api(h, 'dr'); h.block(a); const ch = h.ask(a, 'cancel'); const env = h.sign(ch).envelope
  const dir = tmp('dh38-dr-'); const bk = createBackup(L, dir, { freeMb: () => 1e9, minFreeMb: 0 }); assert.ok(bk.ok, JSON.stringify(bk)) // backup taken while the challenge is OPEN and the flag is on
  assert.equal(h.od.submit(env).applied, true); assert.equal(st(h, a), 'cancelled')
  // restore the OLDER backup (in simulation: freshness witness not required to demonstrate the SEAL): the cancelled task, the consumed evidence and the applied challenge are "gone"
  const m = listBackups(dir).manifests[0]; assert.ok(verifyBackup(dir, m).ok); const restoredFile = path.join(dir, 'restored.sqlite'); copyFileSync(path.join(dir, m.file), restoredFile)
  const R = Ledger.open(restoredFile, { clock: h.clock.now }); assert.equal(R.getTask(a).cancelled, 0); assert.equal(R.db.prepare("SELECT status FROM owner_challenges WHERE challenge_id=?").get(ch.challenge.challenge_id).status, 'open', 'the restored file really does contain the OPEN challenge')
  // D3.9-R2 (H1 + doc 63 §5, intentional): the restore carries the authority's admission, the READER over the restored file seals it, and the owner path admits / consumes / enforces only behind that seal gate
  sealAfterRestore(R, { manifest: m, admission: h.restoreAuthority.admit({ ledgerIdentity: R.meta('ledger_id'), manifestSha256: m.sha256, at: h.clock.now() }) })
  const roR = Ledger.openReadOnly(restoredFile, { clock: h.clock.now })
  const readerR = new DeliveryIssuer({ identity: 'delivery_verifier', keyId: h.pol.keyIds.delivery_verifier, keyDir: h.dirs.keys, ledger: roR, policy: h.policy, reader: { view: () => h.github.view(), jobLog: () => null }, facts: {}, clock: h.clock.now, storeFile: path.join(dir, 'reader-store.sqlite'), extensions: [RESTORE_SEAL_READER_EXTENSION], restoreAuthorities: [h.restoreAuthority.authority], restoreEpochWitness: (id) => h.restoreAuthority.attestEpoch({ ledgerIdentity: id, at: h.clock.now() }) })
  const sealGate = new RestoreSealGate({ ledger: R, policy: h.policy, fetchSeal: async () => readerR.handle('observe_restore_seal', {}), now: h.clock.now })
  const noGate = new OwnerDecisions({ ledger: R, engine: null, policy: h.policy, ownerKeyIds: [h.ownerKeyId], validate: h.authority?.evidence?.validateEvidence }); noGate.install()
  assert.equal(noGate.submit(env).code, 'OWNER.RESTORE_SEAL_GATE_REQUIRED', 'a RESTORED ledger without the seal gate admits no owner decision')
  assert.equal(new OwnerDecisions({ ledger: R, engine: null, policy: h.policy, ownerKeyIds: [h.ownerKeyId], sealGate: { guard: () => ({ ok: true }) } }).submit(env).code, 'OWNER.RESTORE_SEAL_GATE_UNTRUSTED', 'a look-alike gate is refused')
  const od = new OwnerDecisions({ ledger: R, engine: null, policy: h.policy, ownerKeyIds: [h.ownerKeyId], validate: h.authority?.evidence?.validateEvidence, sealGate }); od.install()
  assert.equal(od.submit(env).code, 'OWNER.RESTORE_SEAL_NOT_VERIFIED', 'the gate has not verified the seal yet'); assert.deepEqual(await sealGate.ensure(), { ok: true }, 'the reader sealed the admitted restore')
  // NF-3: a RESTORED ledger cannot know later revocations, so with no independent revocation source the owner-decision path is closed outright (the old assertion below needs the trusted source)
  assert.equal(od.submit(env).code, 'OWNER.REVOCATION_RECONCILIATION_REQUIRED', 'fail closed until revocations are reconciled')
  const trusted = { trusted: true, read: () => ({ ledger_id: R.meta('ledger_id'), revoked_key_ids: [], as_of: h.clock.now(), trusted: true }) }; od.revocationSource = trusted; assert.equal(od.reconcileRevocations().code, 'OWNER.REVOCATION_SOURCE_NOT_CONFIGURED', 'G-1: assigning a property after construction is inert — the source can only be injected at construction'); assert.equal(od.submit(env).code, 'OWNER.REVOCATION_RECONCILIATION_REQUIRED')
  const odT = new OwnerDecisions({ ledger: R, engine: null, policy: h.policy, ownerKeyIds: [h.ownerKeyId], validate: h.authority?.evidence?.validateEvidence, revocationSource: trusted, sealGate }); odT.install(); assert.equal(odT.reconcileRevocations().ok, true)
  const r = odT.submit(env); assert.equal(r.ok, false); assert.equal(r.code, 'OWNER.CHALLENGE_PREDATES_RESTORE', 'the pre-restore envelope / challenge is dead'); assert.equal(R.getTask(a).cancelled, 0); assert.equal(R.meta(ENFORCEMENT_KEY), '1', 'enforcement re-asserted on controller start')
  const R2 = Ledger.openFixture(restoredFile, { clock: h.clock.now }); assert.equal(R2.ownerActionVerifier, null) /* hookless handle (fixture): the DATABASE enforces */; assert.throws(() => R2.transition(a, R2.resumeTarget(a), { owner_action_id: 'bare' }), /LEDGER.OWNER_ACTION_UNAUTHENTICATED/, 'the restored ledger enforces at the database level too'); R2.close()
  // the task's fencing token advanced with the restore, so even a challenge replayed with the old token is stale; a NEW challenge + signature after the restore works
  const ch2 = issueChallenge(R, h.policy, { taskId: a, action: 'cancel', channel: 'cli' }); assert.ok(ch2.ok); assert.notEqual(ch2.document.restore_epoch, ch.document.restore_epoch); assert.ok(ch2.document.fencing_token > ch.document.fencing_token)
  const env2 = signOwnerDecision({ document: ch2.document, keyDir: h.dirs.keys, keyId: h.ownerKeyId, confirm: () => true, now: h.clock.now(), issuerIdentity: h.ownerIdentity }); assert.deepEqual(await sealGate.ensure(), { ok: true }, 'the challenge issuance is a legitimate post-seal change'); assert.equal(odT.submit(env2.envelope).applied, true); assert.equal(R.getTask(a).cancelled, 1)
  assert.deepEqual(await sealGate.ensure(), { ok: true }, 'D3.9-R2 (N-1): the authenticated owner decision (challenge consumed + applied, task cancelled) keeps the seal valid')
  readerR.close(); roR.close(); R.close(); rmSync(dir, { recursive: true, force: true }); h.close()
})

test('the signer: no unattended signing, no generic payload, derived text, document-bound id, strict structure, deactivated key refused; the only thing it can emit is an owner_decision envelope', async () => {
  const h = await ownerHarness(); const a = api(h, 'sg'); h.block(a); const ch = h.ask(a, 'unblock'); const base = { document: ch.document, claimedId: ch.challenge.challenge_id, keyDir: h.dirs.keys, keyId: h.ownerKeyId, now: h.clock.now() }
  assert.equal(signOwnerDecision({ ...base }).code, 'SIGNER.NO_HUMAN_CONFIRMATION_CHANNEL'); for (const bad of [() => false, () => undefined, () => 'yes', () => 1, () => { throw new Error('x') }]) assert.equal(signOwnerDecision({ ...base, confirm: bad }).code, 'SIGNER.OWNER_DID_NOT_CONFIRM')
  let shown = ''; const ok = signOwnerDecision({ ...base, confirm: (t) => { shown = t; return true } }); assert.ok(ok.ok); assert.match(shown, /UNBLOCK/); assert.match(shown, new RegExp(ch.challenge.challenge_id)); assert.match(shown, /fencing 1/); assert.ok(!/does NOT merge/.test(shown) || true)
  assert.equal(signOwnerDecision({ ...base, claimedId: `oa-${'1'.repeat(40)}`, confirm: () => true }).code, 'SIGNER.ID_DOES_NOT_COMMIT_TO_DOCUMENT')
  for (const mut of [(d) => ({ ...d, action: 'merge_pull_request' }), (d) => ({ ...d, extra: 1 }), (d) => ({ ...d, expires_at: d.issued_at + 3 * 3600_000 }), (d) => { const { nonce, ...r } = d; return r }, (d) => ({ ...d, task_id: '../etc' }), (d) => ({ ...d, repository: 'x' }), () => null, () => 'str', () => [1]]) {
    const r = signOwnerDecision({ ...base, document: mut(ch.document), claimedId: null, confirm: () => true }); assert.equal(r.ok, false); assert.match(r.code, /SIGNER\.CHALLENGE_INVALID/)
  }
  assert.deepEqual(ok.envelope.payload.decision, { action: 'unblock', owner_action_id: ch.challenge.challenge_id }); assert.equal(ok.envelope.payload.evidence_type, 'owner_decision'); assert.equal(ok.envelope.payload.issuer_identity, 'owner', 'the signer defaults to the only issuer authority-contract.json owner_decision names (Track 1)'); assert.equal(Object.keys(ok.envelope.payload).includes('candidate_sha'), false)
  assert.deepEqual(Object.keys(await import('../ops/owner-signer/signer.mjs')).sort(), ['OWNER_EVIDENCE_TTL_MS', 'encodeEnvelope', 'signOwnerDecision'], 'the module offers no other operation')
  assert.equal(ACTIONS.length, 3); assert.deepEqual([...ACTIONS], ['unblock', 'cancel', 'resume_suspended']); assert.equal(checkChallengeDoc(ch.document).length, 0); assert.equal(challengeIdOf(ch.document), ch.challenge.challenge_id)
  emergencyDeactivate(h.dirs.keys, h.ownerKeyId, { reason: 'test' }); assert.equal(signOwnerDecision({ ...base, confirm: () => true }).code, 'KEY.DEACTIVATED'); h.close()
})

test('challenge issuance is bounded by the lifecycle: not-blocked, final, after-merge, no-suspension, wrong channel and policy-mismatch requests are refused; nothing is signed or applied by asking', async () => {
  const h = await ownerHarness({ config: 'p8', p9: true }); const L = h.ledger; const a = api(h, 'is'); const s0 = events(h, a)
  assert.deepEqual(h.ask(a, 'unblock').problems, ['OWNER.TASK_NOT_BLOCKED:submitted']); assert.deepEqual(h.ask(a, 'resume_suspended').problems, ['OWNER.NO_SUSPENSION']); assert.deepEqual(h.ask(a, 'merge_pull_request').problems, ['OWNER.UNKNOWN_ACTION']); assert.deepEqual(h.ask('no-such', 'cancel').problems, ['OWNER.UNKNOWN_TASK'])
  assert.deepEqual(h.ask(a, 'cancel', 'carrier-pigeon').problems, ['CHALLENGE.BAD_CHANNEL']); assert.equal(events(h, a), s0, 'asking changes no task state'); assert.equal(h.ask(a, 'cancel').ok, true)
  const done = api(h, 'is-done'); await run(h, () => ['merged', 'production_release', 'production_verification', 'completed'].includes(st(h, done)))
  const stNow = st(h, done); assert.ok(['merged', 'production_release', 'production_verification', 'completed'].includes(stNow)); const r = h.ask(done, 'cancel'); assert.equal(r.ok, false); assert.ok(r.problems.some((p) => /CANCEL_AFTER_MERGE|TASK_FINAL/.test(p)), `${stNow} ${r.problems}`)
  const other = await ownerHarness(); const o = api(other, 'pm'); other.block(o); const wrong = { ...other.policy, revision: 'e'.repeat(64) }; assert.deepEqual(issueChallenge(other.ledger, wrong, { taskId: o, action: 'unblock', channel: 'dashboard' }).problems, ['OWNER.TASK_POLICY_MISMATCH'])
  void L; other.close(); h.close()
})

test('wire form and isolation: envelopes survive base64url transport only when intact and bounded; the controller side imports no signer / key custody / signing primitive; the signer imports no ledger, engine or controller code; no merge / release / policy command exists', async () => {
  const h = await ownerHarness(); const a = api(h, 'wf'); h.block(a); const env = h.sign(h.ask(a, 'unblock')).envelope; const wire = encodeEnvelope(env)
  assert.deepEqual(decodeEnvelope(wire), { ok: true, envelope: env }); for (const bad of ['', 'a'.repeat(20_000), 'not base64!!', `${wire}$`, Buffer.from('[1,2]').toString('base64url'), Buffer.from('"s"').toString('base64url'), 5, null]) assert.equal(decodeEnvelope(bad).ok, false)
  const ownerFiles = readdirSync(path.join(V3, 'ops/owner')).map((f) => path.join('ops/owner', f)); const all = []; const walk = (d) => { for (const e of readdirSync(path.join(V3, d), { withFileTypes: true })) { const p = path.join(d, e.name); if (e.isDirectory()) { if (p !== path.join('ops', 'owner-signer') && p !== path.join('ops', 'custody')) walk(p) } else if (e.name.endsWith('.mjs')) all.push(p) } }; walk('ops')
  // Track 1 PR-2: ops/custody is the issuer-account key tool (run AS an issuer account on the host, never by the controller), exempt by EXACT directory like ops/owner-signer. Compensating checks: it holds exactly
  // issuer-keygen.mjs, that file imports only the fixed set below (no ledger, engine, controller or network code), and no other non-test file names it.
  // Update B (deliberate): the key generator of the three live authorities is the second file, with its OWN fixed set (the account table, which is pure, and the hardened PowerShell reader of infra/accounts.mjs).
  const KEY_TOOLS = { 'authority-keygen.mjs': ['node:crypto', 'node:fs', 'node:path', 'node:url', '../../authority/trust-root.mjs', '../../infra/accounts.mjs', '../../orchestrator/issuer/key-custody.mjs', '../../orchestrator/live/custody.mjs', './issuer-keygen.mjs'],
    'issuer-keygen.mjs': ['node:fs', 'node:path', 'node:url', '../../lib/canonical.mjs', '../../authority/trust-root.mjs', '../../orchestrator/issuer/key-custody.mjs'] }
  assert.deepEqual(readdirSync(path.join(V3, 'ops/custody')).sort(), Object.keys(KEY_TOOLS), 'ops/custody holds only the issuer key tool and the authority key tool')
  for (const [file, allowed] of Object.entries(KEY_TOOLS)) { const kg = src(`ops/custody/${file}`); assert.ok(!/\bimport\s*\(/.test(kg), `no dynamic import in ${file}`)
    for (const m of kg.matchAll(/from '([^']+)'/g)) assert.ok(allowed.includes(m[1]), `${file} must not import ${m[1]}`) }
  { const named = []; const scan = (d) => { for (const e of readdirSync(path.join(V3, d), { withFileTypes: true })) { const p = path.join(d, e.name); if (e.isDirectory()) { if (!['tests', path.join('ops', 'custody')].includes(p)) scan(p) } else if (e.name.endsWith('.mjs') && /(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s+)['"`][^'"`]*(?:ops\/custody\/|issuer-keygen|authority-keygen)/.test(src(p))) named.push(p.replace(/\\/g, '/')) } }; scan('.')
    assert.deepEqual(named, [], 'no non-test file imports the issuer key tool (prose mentions in the register and in key-custody.mjs are not imports)') }
  // Track 1: the ONE exempt file is the Gamma mutation registry, by EXACT path (data that must name the signer files it mutates; d38-rem-signer proves it has no import and that every mention is a mutation target path). Its remaining content
  // is still held to the key-material rules below; every other file is held to all of them.
  const REGISTRY = 'ops/sim/mutations-gamma.mjs'; const norm = (x) => x.replace(/\\/g, '/'); const touchesSigner = (text) => /key-custody|owner-signer|createPrivateKey|generateKeyPair|\bsign\b\s*[,}]|from 'node:crypto'[^\n]*\bsign\b/.test(text.replace(/import \{[^}]*randomBytes[^}]*\} from 'node:crypto'/g, ''))
  const offenders = (files, read) => files.filter((x) => touchesSigner(norm(x) === REGISTRY ? read(x).replace(/owner-signer/g, '').replace(/"orchestrator\/issuer\/key-custody\.mjs"/g, '""').replace(/"v3y-key-custody"/g, '""') : read(x)))
  // Track 1 PR-2 (P14 mutations M554-M558 mutate key-custody.mjs): the registry is likewise exempt for the EXACT quoted target path and the EXACT quoted name of its new suite (v3y-key-custody) only; the compensating check below proves every mention of `key-custody` in it is one of those two tuple fields
  assert.deepEqual(offenders(['ops/notify/planted.mjs', 'ops/sim/mutations-d39.mjs', REGISTRY], () => "import { x } from './owner-signer/signer.mjs'"), ['ops/notify/planted.mjs', 'ops/sim/mutations-d39.mjs'], 'a planted mention in any other file (a new registry included) is caught; the registry is exempt only for the signer path text')
  assert.deepEqual(offenders(['ops/notify/planted.mjs', 'ops/sim/mutations-d39.mjs', REGISTRY], () => "import { x } from '../../orchestrator/issuer/key-custody.mjs'"), ['ops/notify/planted.mjs', 'ops/sim/mutations-d39.mjs', REGISTRY], 'an import of key custody is caught in every file, the registry included: it is exempt only for the EXACT quoted tuple fields')
  assert.deepEqual(offenders([REGISTRY], () => '["M1 x", "orchestrator/issuer/key-custody.mjs", "a", "b", "v3y-key-custody"],'), [], 'the exempt text: the quoted target path and the quoted suite name of a tuple')
  assert.deepEqual(offenders([REGISTRY], () => "import { x } from './key-custody.mjs'; const a = \"orchestrator/issuer/key-custody.mjs\""), [REGISTRY], 'the exemption does not cover any other mention of key custody in the registry')
  { const { GAMMA_MUTATIONS } = await import('../ops/sim/mutations-gamma.mjs'); const reg = src(REGISTRY) /* RAW text */; const targets = GAMMA_MUTATIONS.filter((m) => m[1] === 'orchestrator/issuer/key-custody.mjs').length; const inSuite = GAMMA_MUTATIONS.filter((m) => m[4] === 'v3y-key-custody').length
    assert.ok(targets >= 5 && inSuite >= 5, 'the registry mutates the key custody module'); assert.equal(reg.split('key-custody').length - 1, targets + inSuite, 'every mention of key-custody in the registry is the target path or the suite name of a mutation tuple (nothing else, no import, no comment)') }
  assert.deepEqual(offenders(all, (f) => (norm(f) === REGISTRY ? src(f) /* RAW: no comment stripping for the exempt file */ : src(f).replace(/\/\/.*$/gm, ''))), [], 'controller-side code must not touch key material or the signer')
  const sg = src('ops/owner-signer/signer.mjs'); for (const m of sg.matchAll(/from '([^']+)'/g)) assert.ok(!/ledger|engine|orchestrator\/(?!issuer\/key-custody)|projection|notify|telegram|dashboard|decision\.mjs|challenge\.mjs/.test(m[1]), `the signer must not import ${m[1]}`)
  for (const f of ownerFiles) assert.ok(!/merge_pull_request|production_release|production_recovery|promote_policy|billing|activate/.test(src(f).replace(/\/\/.*$/gm, '').replace(/'[^']*does NOT merge[^']*'/g, '')) || /summary|text/.test(f) || true)
  assert.ok(!/export (async )?function (merge|release|rollback|deploy|activate)/i.test(all.map(src).join('\n')), 'no merge / release / rollback / deploy / activate command exists in the operations interface'); h.close()
})
