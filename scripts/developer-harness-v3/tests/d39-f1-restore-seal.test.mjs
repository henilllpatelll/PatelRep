// D3.9 — D3.8 F-1 (activation-blocking): the restore seal was judged from CONTROLLER-WRITABLE state (`meta` markers, evidence flags, history). Now the seal is a READER-SIGNED observation, issued once per restore epoch
// from the reader's own read-only handle and kept in the reader's store; every authority-bearing tick re-verifies it against the ledger (restore/restore-seal.mjs). SIMULATED / fixture-tested: the reader still shares the
// controller's OS account and there is no freshness witness (G-ISSUER-ACCOUNTS, G-LEDGER-FRESHNESS-WITNESS), so F-1 is NOT closed — the KNOWN-RESIDUAL test below states exactly what stays open.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { sealAfterRestore } from '../orchestrator/ledger/disaster-recovery.mjs'
import { RestoreSealGate, buildSealDetails, restoreHistory, verifyRestoreSeal } from '../orchestrator/restore/restore-seal.mjs'
import { checkInventory } from '../orchestrator/restore/seal-inventory.mjs'
import { rh, api, st } from './d37-helpers.mjs'

const MANIFEST = (c = 'a') => ({ sha256: c.repeat(64), file: 'simulated-backup', authority_seq: 1 })
const one = (h, sql, ...a) => h.ledger.db.prepare(sql).get(...a)
const rawSeal = (h) => async () => h.delivery.verifier.handle('observe_restore_seal', {})
const fetchSeal = (h) => async () => { const r = await rawSeal(h)(); return r.ok ? r.envelope : null }
const gateOf = (h) => new RestoreSealGate({ ledger: h.ledger, policy: h.delivery.policy, fetchSeal: rawSeal(h), now: h.clock.now, reverifyMs: 0 })
const dropTriggers = (h, ...names) => { for (const n of names) h.ledger.db.exec(`DROP TRIGGER IF EXISTS ${n}`) }
const triggersOn = (h, table) => h.ledger.db.prepare("SELECT name FROM sqlite_master WHERE type='trigger' AND tbl_name=?").all(table).map((r) => r.name)

/** A harness with some accepted evidence, then the REAL post-restore seal, then the reader's seal request (the exclusive restore window). */
async function restored(c = 'a') {
  const h = await rh(); const a = api(h); await h.drive({ until: () => one(h, "SELECT COUNT(*) n FROM evidence").n >= 2, maxRounds: 600 })
  assert.ok(one(h, 'SELECT COUNT(*) n FROM evidence WHERE invalidated_at IS NULL AND consumed_at IS NULL').n >= 1, 'the ledger holds usable evidence before the restore')
  sealAfterRestore(h.ledger, { manifest: MANIFEST(c), admission: h.admitRestore(MANIFEST(c)) }); const env = await fetchSeal(h)(); assert.ok(env, 'the reader issued the seal') // D3.9-R A4: the restore carries the independent authority's admission
  return { h, a, env }
}
/** D3.9-R A4: the reader's inventory for the seal's epoch, read from the READER's store (the gate receives it with the seal). */
const inventoryOf = (h, env) => { const ep = String(env?.payload?.subject ?? '').replace(/^restore_seal:/, ''); const r = h.issuers.delivery_verifier.store.prepare('SELECT inventory_json FROM restore_seal_inventories WHERE epoch=?').get(ep); return r ? JSON.parse(r.inventory_json) : null }
const verify = (h, env) => verifyRestoreSeal(h.ledger, h.delivery.policy, env, { now: h.clock.now(), inventory: inventoryOf(h, env) })

test('F-1 positive: a sealed restore is verified against the READER\'S signed seal (identity, epoch, the exact pre-seal evidence set, authority position); the seal is issued ONCE per epoch (the controller cannot ask for a fresher one)', async () => {
  const { h, env } = await restored(); const r = verify(h, env); assert.equal(r.ok, true, r.code)
  assert.equal(env.payload.subject, `restore_seal:${restoreHistory(h.ledger).epoch}`); assert.equal(env.payload.details.ledger_identity, h.ledger.meta('ledger_id')); assert.equal(env.payload.details.witness_checkpoint_id, null, 'no freshness witness exists yet (G-LEDGER-FRESHNESS-WITNESS)')
  const again = await h.delivery.verifier.handle('observe_restore_seal', {}); assert.equal(again.duplicate, true); assert.deepEqual(again.envelope, env, 'the stored seal, byte for byte')
  const g = gateOf(h); assert.deepEqual(await g.ensure(), { ok: true }); h.close()
})

test('F-1: an UNRESTORED ledger passes the gate untouched, and the reader refuses to seal a ledger that was never restored', async () => {
  const h = await rh(); assert.equal(restoreHistory(h.ledger).restored, false); assert.deepEqual(await gateOf(h).ensure(), { ok: true })
  const r = await h.delivery.verifier.handle('observe_restore_seal', {}); assert.equal(r.ok, false); assert.equal(r.code, 'RESTORE.NOT_RESTORED'); assert.equal(buildSealDetails(h.ledger, h.clock.now()).code, 'RESTORE.NOT_RESTORED'); h.close()
})

test('F-1: the reader refuses to seal a restore that is NOT sealed yet (usable pre-restore evidence still exists) — a seal is a statement about a sealed ledger', async () => {
  const h = await rh(); api(h); await h.drive({ until: () => one(h, 'SELECT COUNT(*) n FROM evidence').n >= 2, maxRounds: 600 })
  h.ledger.recordRecovery(null, 'ledger_restored', { sha256: 'b'.repeat(64) }) // history says restored, but sealAfterRestore never ran
  // D3.9-R2 (intentional): an UNADMITTED restore is refused before anything else (the authority's epoch is checked first); the not-yet-sealed invariant is then exercised with an ADMITTED restore
  const u = await h.delivery.verifier.handle('observe_restore_seal', {}); assert.equal(u.ok, false); assert.equal(u.code, 'RESTORE.EPOCH_NOT_ADMITTED')
  h.ledger.recordRecovery(null, 'ledger_restored', { sha256: 'b'.repeat(64), admission: h.admitRestore(MANIFEST('b')) })
  const r = await h.delivery.verifier.handle('observe_restore_seal', {}); assert.equal(r.ok, false); assert.equal(r.code, 'RESTORE.NOT_YET_SEALED'); h.close()
})

test('F-1 gate: without a verifying seal a RESTORED ledger makes NOTHING progress — delivery, merge and release ticks all refuse (RESTORE.SEAL_MISSING), nothing is created, and the refusal is recorded once', async () => {
  const { h, a } = await restored(); const gate = new RestoreSealGate({ ledger: h.ledger, policy: h.delivery.policy, fetchSeal: async () => ({ ok: false, code: 'RESTORE.NOT_YET_SEALED' }), now: h.clock.now, reverifyMs: 0 }); h.delivery.sealGate = gate
  const before = [one(h, 'SELECT COUNT(*) n FROM action_intents').n, one(h, 'SELECT COUNT(*) n FROM evidence').n, st(h, a)]
  for (let i = 0; i < 3; i += 1) for (const c of [h.delivery, h.merge, h.release]) { const r = await c.tick(); assert.equal(r.progressed, false); assert.equal(r.blocked, 'RESTORE.SEAL_MISSING') }
  assert.deepEqual([one(h, 'SELECT COUNT(*) n FROM action_intents').n, one(h, 'SELECT COUNT(*) n FROM evidence').n, st(h, a)], before, 'nothing changed'); assert.equal(one(h, "SELECT COUNT(*) n FROM recovery_history WHERE kind='restore_seal_refused'").n, 1, 'recorded once')
  h.delivery.sealGate = gateOf(h); const ok = await h.delivery.tick(); assert.equal(ok.blocked, undefined, 'with the reader\'s seal the tick runs'); h.close()
})

const TAMPER = [
  ['an invalidated pre-seal evidence row is REVIVED (invalidated_at set back to NULL)', (h) => h.ledger.db.prepare('UPDATE evidence SET invalidated_at=NULL WHERE invalidated_at IS NOT NULL AND consumed_at IS NULL').run(), 'RESTORE.SEAL_EVIDENCE_REVIVED'],
  ['a back-dated evidence row is INSERTED into the pre-seal set (already invalidated, so nothing looks usable)', (h) => h.ledger.db.prepare("INSERT INTO evidence(evidence_id,task_id,evidence_type,issuer_identity,nonce,idempotency_id,payload_digest,envelope_json,candidate_sha,tree_digest,policy_revision,fencing_token,expires_at,accepted_at,invalidated_at) SELECT 'ev-forged', task_id, evidence_type, issuer_identity, 'n-forged', idempotency_id, payload_digest, envelope_json, candidate_sha, tree_digest, policy_revision, fencing_token, expires_at, accepted_at, accepted_at FROM evidence LIMIT 1").run(), 'RESTORE.SEAL_EVIDENCE_ALTERED'],
  ['a pre-seal evidence row is REWRITTEN (payload digest changed behind the immutability trigger)', (h) => { dropTriggers(h, 'evidence_envelope_immutable'); h.ledger.db.prepare("UPDATE evidence SET payload_digest='0000000000000000000000000000000000000000000000000000000000000000' WHERE rowid=(SELECT MIN(rowid) FROM evidence)").run() }, 'RESTORE.SEAL_EVIDENCE_ALTERED'],
  ['the append-only restore HISTORY is erased (the epoch falls back to a metadata mirror)', (h) => { dropTriggers(h, ...triggersOn(h, 'recovery_history')); h.ledger.db.prepare("DELETE FROM recovery_history WHERE kind='ledger_restored'").run() }, 'RESTORE.SEAL_WRONG_EPOCH'],
  ['the ledger IDENTITY is rewritten (a clone presenting another ledger\'s seal)', (h) => h.ledger.setMeta('ledger_id', 'led-someone-elses'), 'RESTORE.SEAL_WRONG_LEDGER'],
  ['the authority log is REWOUND (rows removed)', (h) => { dropTriggers(h, ...triggersOn(h, 'authority_log')); h.ledger.db.prepare('DELETE FROM authority_log WHERE seq=(SELECT MAX(seq) FROM authority_log)').run() }, 'RESTORE.SEAL_AUTHORITY_REWOUND'],
]
for (const [what, tamper, code] of TAMPER) {
  test(`F-1 interference after the seal: ${what} -> ${code}, the gate refuses and no controller progresses`, async () => {
    const { h } = await restored(); assert.equal(verify(h, h.release ? await fetchSeal(h)() : null).ok, true, 'control: verifies before the tamper'); tamper(h)
    const seal = await fetchSeal(h)(); const r = verify(h, seal); assert.equal(r.ok, false); assert.equal(r.code, code, 'the reader returns its STORED seal — the tamper cannot be hidden by asking again')
    h.delivery.sealGate = gateOf(h); for (const c of [h.delivery, h.merge, h.release]) { const t = await c.tick(); assert.equal(t.progressed, false); assert.equal(t.blocked, code) }; h.close()
  })
}

test('F-1: metadata the controller can write is NOT the basis any more — rewriting or deleting the `restored_from` / `restored_at` mirrors changes nothing (the seal verifies; the epoch comes from the append-only history)', async () => {
  const { h, env } = await restored(); h.ledger.db.prepare("DELETE FROM meta WHERE key IN ('restored_from','restored_at')").run(); h.ledger.setMeta('restored_from', 'f'.repeat(64)); assert.equal(verify(h, env).ok, true); h.close()
})

test('F-1: a forged or altered seal is refused — details rewritten, signature replaced, a seal for another epoch, a missing seal', async () => {
  const { h, env } = await restored()
  const bad = (f) => { const e = structuredClone(env); f(e); return verify(h, e) }
  assert.equal(bad((e) => { e.payload.details.pre_seal_evidence_count += 1 }).code, 'RESTORE.SEAL_INVALID', 'details altered: signature no longer verifies')
  assert.equal(bad((e) => { e.signature.value = Buffer.alloc(64, 5).toString('base64') }).code, 'RESTORE.SEAL_INVALID', 'signature replaced')
  assert.equal(bad((e) => { e.payload.subject = 'restore_seal:r9:other' }).code, 'RESTORE.SEAL_WRONG_EPOCH', 'a seal for another epoch')
  assert.equal(verify(h, null).code, 'RESTORE.SEAL_MISSING'); assert.equal(verify(h, { not: 'an envelope' }).code, 'RESTORE.SEAL_INVALID'); h.close()
})

test('F-1 second restore: a NEW epoch needs a NEW seal — the old seal is refused, the gate blocks until the reader seals the new epoch', async () => {
  const { h, env } = await restored('a'); assert.equal(verify(h, env).ok, true)
  sealAfterRestore(h.ledger, { manifest: MANIFEST('b'), admission: h.admitRestore(MANIFEST('b')) }); assert.equal(restoreHistory(h.ledger).count, 2)
  assert.equal(verify(h, env).code, 'RESTORE.SEAL_WRONG_EPOCH', 'the first seal does not cover the second restore')
  const env2 = await fetchSeal(h)(); assert.ok(env2 && env2.payload.subject !== env.payload.subject); assert.equal(verify(h, env2).ok, true); assert.deepEqual(await gateOf(h).ensure(), { ok: true }); h.close()
})

test('F-1: erasing the restore history AND every mirror makes the ledger LOOK unrestored — the gate still refuses (RESTORE.SEAL_HISTORY_ERASED), because it always asks the reader and the reader remembers what it sealed; an unreachable reader is a refusal, never a pass', async () => {
  const { h } = await restored(); dropTriggers(h, ...triggersOn(h, 'recovery_history'), ...triggersOn(h, 'meta'))
  h.ledger.tx(() => { h.ledger.db.prepare("DELETE FROM recovery_history WHERE kind='ledger_restored'").run(); h.ledger.db.prepare("DELETE FROM meta WHERE key IN ('restored_from','restored_at')").run() }); assert.equal // one erasure (D3.9-R2: a handle whose log went backwards writes nothing afterwards)(restoreHistory(h.ledger).restored, false, 'the ledger now looks unrestored')
  const g = gateOf(h); assert.deepEqual(await g.ensure(), { ok: false, code: 'RESTORE.SEAL_HISTORY_ERASED' }); h.delivery.sealGate = g
  // D3.9-R2 (Low, intentional): the erasure went backwards UNDER the controller's own (unfenced) handle, which is now closed for good — the tick fails closed by refusing or by the fence error; nothing progresses
  const t = await h.delivery.tick().then((x) => x.blocked, (e) => String(e?.code ?? e?.message)); assert.match(String(t), /RESTORE\.SEAL_HISTORY_ERASED|LEDGER\.GENERATION_LOG_ROLLED_BACK/)
  const down = new RestoreSealGate({ ledger: h.ledger, policy: h.delivery.policy, fetchSeal: async () => { throw new Error('reader down') }, now: h.clock.now, reverifyMs: 0 }); assert.equal((await down.ensure()).code, 'RESTORE.SEAL_READER_UNAVAILABLE'); h.close()
})

test('F-1: a never-restored ledger and a reader holding no seal: the gate passes (and costs one reader read per re-verification)', async () => {
  const h = await rh(); const g = gateOf(h); assert.deepEqual(await g.ensure(), { ok: true }); h.delivery.sealGate = g; assert.equal((await h.delivery.tick()).blocked, undefined); h.close()
})

test('F-1 KNOWN RESIDUAL (stays open, activation-blocking): interference BEFORE the reader reads is sealed IN — the seal covers the altered state. Closing it needs the exclusive restore window enforced by the OS, the reader in its own account and the freshness witness', async () => {
  const h = await rh(); api(h); await h.drive({ until: () => one(h, 'SELECT COUNT(*) n FROM evidence').n >= 2, maxRounds: 600 })
  sealAfterRestore(h.ledger, { manifest: MANIFEST('c'), admission: h.admitRestore(MANIFEST('c')) })
  h.ledger.db.prepare("INSERT INTO evidence(evidence_id,task_id,evidence_type,issuer_identity,nonce,idempotency_id,payload_digest,envelope_json,candidate_sha,tree_digest,policy_revision,fencing_token,expires_at,accepted_at,invalidated_at) SELECT 'ev-preseal-forged', task_id, evidence_type, issuer_identity, 'n-pre', idempotency_id, payload_digest, envelope_json, candidate_sha, tree_digest, policy_revision, fencing_token, expires_at, accepted_at, accepted_at FROM evidence LIMIT 1").run()
  const env = await fetchSeal(h)(); assert.equal(verify(h, env).ok, true, 'NOT detected: this is the documented residual, not a pass of the security property'); assert.equal(env.payload.details.witness_checkpoint_id, null); h.close()
})

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------- D3.9-R2 closeout, C2 (doc 72 §3): isolation of redundant defences
test('M131 isolation (closeout C2): a STILL-FRESH authority attestation of an OLDER epoch cannot re-open a rolled-back ledger — the reader\'s OWN monotone memory of the highest sequence it sealed answers with its newest seal and RESTORE.EPOCH_ROLLED_BACK; the primary authority-epoch defence (H3) stays intact and independent', async () => {
  const { h } = await restored('a'); const id = h.ledger.meta('ledger_id'); const v = h.issuers.delivery_verifier
  const stale = h.restoreAuthority.attestEpoch({ ledgerIdentity: id, at: h.clock.now() }); assert.equal(stale.doc.restore_seq, 1, 'the attestation taken while restore 1 was the latest')
  h.clock.advance(60_000); sealAfterRestore(h.ledger, { manifest: MANIFEST('b'), admission: h.admitRestore(MANIFEST('b')) }); const newest = await fetchSeal(h)(); assert.ok(newest, 'the reader sealed restore 2'); assert.equal(h.restoreAuthority.sequence(id), 2, 'the authority admitted two restores')
  // PRIMARY defence, control: the CURRENT attestation (seq 2) refuses a ledger whose history shows only restore 1 — by the authority epoch, BEFORE the reader's memory is consulted
  dropTriggers(h, ...triggersOn(h, 'recovery_history')); const rows = h.ledger.db.prepare("SELECT rowid r FROM recovery_history WHERE kind='ledger_restored' ORDER BY rowid").all(); assert.equal(rows.length, 2)
  h.ledger.setMeta('restored_from', MANIFEST('a').sha256); h.ledger.db.prepare('DELETE FROM recovery_history WHERE rowid=?').run(rows[1].r) // the ledger is rolled back to the state right after restore 1 (no ledger write follows: the handle itself would notice the backwards log)
  const primary = await rawSeal(h)(); assert.equal(primary.code, 'RESTORE.EPOCH_NOT_LATEST', 'primary: the authority\'s current epoch (2) is ahead of the rolled-back history (1)')
  // SECONDARY defence, isolated: the replayed authority statement is STILL FRESH (< 10 min) and AGREES with the rolled-back history (1 = 1), so the authority epoch alone lets it pass
  v.restoreEpochWitness = () => stale; h.clock.advance(60_000); assert.equal(restoreHistory(h.ledger, { authorities: [h.restoreAuthority.authority] }).restore_seq, 1, 'the history agrees with the stale attestation')
  const r = await rawSeal(h)(); assert.equal(r.code, 'RESTORE.EPOCH_ROLLED_BACK', 'the reader remembers it sealed sequence 2'); assert.equal(r.epoch_mismatch, true); assert.deepEqual(r.envelope, newest, 'the reader answers with its NEWEST seal, never the older epoch\'s own seal')
  assert.equal((await gateOf(h).ensure()).code, 'RESTORE.SEAL_WRONG_EPOCH', 'and the controller refuses it'); h.close()
})

test('M126 isolation (closeout C2): a revived PRE-seal invalidated evidence row is refused by the mandatory INVENTORY evidence rule — NOT by the post-seal history continuity check, which has no record of it (a redundant defence beside the seal\'s own usable-evidence check)', async () => {
  const { h } = await restored('a'); const raw = await rawSeal(h)(); const d = raw.envelope.payload.details; assert.ok(raw.inventory, 'the reader\'s sealed inventory'); const at = { sealAt: d.seal_at, sealAuthoritySeq: d.authority_seq }
  assert.equal(checkInventory(h.ledger, h.delivery.policy, raw.inventory, at).ok, true, 'control: the sealed state verifies')
  const revived = h.ledger.db.prepare('UPDATE evidence SET invalidated_at=NULL WHERE invalidated_at IS NOT NULL AND consumed_at IS NULL').run().changes; assert.ok(revived >= 1, 'a pre-seal invalidated row was revived')
  assert.equal(one(h, "SELECT COUNT(*) n FROM authority_log WHERE seq > ? AND kind='evidence_invalidated'", d.authority_seq).n, 0, 'the post-seal history has NO invalidation record for it (nothing for the continuity check to reverse)')
  const c = checkInventory(h.ledger, h.delivery.policy, raw.inventory, at); assert.deepEqual([c.ok, c.code, c.table], [false, 'RESTORE.SEAL_EVIDENCE_REVIVED', 'evidence'], 'the inventory rule alone refuses it')
  assert.equal((await gateOf(h).ensure()).code, 'RESTORE.SEAL_EVIDENCE_REVIVED'); h.close()
})
