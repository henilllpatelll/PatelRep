// D3.9-R A4 — comprehensive restore integrity (SEC-04, TRU-11, D3.8 F-1), SIMULATED. The seal covers the COMPLETE authority state, is bound to an ADMITTED restore (independent authority, its own monotone
// sequence outside the ledger), never re-baselined by controller-written history, and accepts a sealed row's later change only along its authorized path. F-1 itself stays OPEN and activation-blocking: interference
// before the reader reads, a privileged writer of the files and shared-account custody need real accounts, ACLs and witness custody.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { sealAfterRestore } from '../orchestrator/ledger/disaster-recovery.mjs'
import { RestoreSealGate, buildSealDetails, restoreHistory } from '../orchestrator/restore/restore-seal.mjs'
import { verifyRestoreAdmission } from '../orchestrator/restore/restore-admission.mjs'
import { RestoreAdmissionAuthority } from '../orchestrator/issuer/restore-admission-authority.mjs'
import { rh, api, st, stopped, tmp } from './d37-helpers.mjs'

const M = (c = 'a') => ({ sha256: c.repeat(64), file: 'simulated-backup', authority_seq: 1 })
const one = (h, sql, ...a) => h.ledger.db.prepare(sql).get(...a)
const raw = (h) => h.delivery.verifier.handle('observe_restore_seal', {})
const gate = (h, o = {}) => new RestoreSealGate({ ledger: h.ledger, policy: h.delivery.policy, fetchSeal: async () => raw(h), now: h.clock.now, reverifyMs: 0, ...o })
const drop = (h, table) => { for (const r of h.ledger.db.prepare("SELECT name FROM sqlite_master WHERE type='trigger' AND tbl_name=?").all(table)) h.ledger.db.exec(`DROP TRIGGER IF EXISTS ${r.name}`) }
async function sealed({ uncertain = false, pre = null } = {}) {
  const h = await rh(); if (uncertain) h.github.inject('push_ref', 'timeout_before'); api(h)
  await h.drive({ until: () => (uncertain ? !!one(h, "SELECT 1 x FROM action_intents WHERE status='uncertain'") : one(h, 'SELECT COUNT(*) n FROM evidence').n >= 2), maxRounds: 800 })
  if (pre) pre(h)
  sealAfterRestore(h.ledger, { manifest: M(), admission: h.admitRestore(M()) }); const s = await raw(h); assert.equal(s.ok, true, s.code); assert.ok(s.inventory, 'the reader returns its inventory with the seal')
  assert.deepEqual(await gate(h).ensure(), { ok: true }, 'control: the untouched sealed ledger verifies'); return h
}

test('A4 TRU-11 reproduction (fixed): after a VERIFIED seal, flipping an uncertain intent to reconciled_absent / failed (which would re-dispatch) is refused — the seal covers intent state; a copied or forged journal entry does not help', async () => {
  for (const to of ['reconciled_absent', 'failed']) {
    const h = await sealed({ uncertain: true }); const i = one(h, "SELECT intent_id FROM action_intents WHERE status='uncertain'")
    h.ledger.db.prepare('UPDATE action_intents SET status=? WHERE intent_id=?').run(to, i.intent_id)
    assert.equal((await gate(h).ensure()).code, 'RESTORE.SEAL_TRANSITION_UNAUTHENTICATED', `forged -> ${to}`)
    h.ledger.setMeta(`sealed_transition:${i.intent_id}:obs-forged`, JSON.stringify({ state: 'absent', envelope: { schema: 'x', payload: { intent_id: i.intent_id, state: 'absent' }, signature: { alg: 'ed25519', key_id: 'k', value: 'AAAA' } } }))
    assert.equal((await gate(h).ensure()).code, 'RESTORE.SEAL_TRANSITION_UNAUTHENTICATED', 'an unsigned journal entry is worthless')
    h.delivery.sealGate = gate(h); h.release.d.sealGate = h.delivery.sealGate; assert.equal((await h.release.tick()).progressed, false); h.close()
  }
})

test('A4: the LEGITIMATE path still works — the reader-signed reconciliation of a sealed uncertain intent after the seal is journaled with its envelope and accepted; tampering with that envelope is refused', async () => {
  const h = await sealed({ uncertain: true }); const i = one(h, "SELECT intent_id FROM action_intents WHERE status='uncertain'")
  await h.drive({ until: () => one(h, 'SELECT status FROM action_intents WHERE intent_id=?', i.intent_id).status !== 'uncertain', maxRounds: 800 })
  assert.match(one(h, 'SELECT status FROM action_intents WHERE intent_id=?', i.intent_id).status, /^reconciled_/); assert.deepEqual(await gate(h).ensure(), { ok: true }, 'an authenticated transition passes')
  const j = one(h, "SELECT key, value FROM meta WHERE key LIKE ? ORDER BY key DESC", `sealed_read:${i.intent_id}:%`); assert.ok(j, 'journaled with the signed envelope') // D3.9-R2: EVERY accepted read is journaled (sealed_read:)
  for (const e of h.ledger.db.prepare('SELECT key, value FROM meta WHERE key LIKE ?').all(`sealed_read:${i.intent_id}:%`)) { const v = JSON.parse(e.value); v.envelope.signature.value = Buffer.alloc(64, 1).toString('base64'); h.ledger.db.prepare('UPDATE meta SET value=? WHERE key=?').run(JSON.stringify(v), e.key) } // every journaled read tampered
  assert.equal((await gate(h).ensure()).code, 'RESTORE.SEAL_TRANSITION_UNAUTHENTICATED'); h.close()
})

test('A4 SEC-04 re-baselining (fixed): an appended restore row WITHOUT an admission never obtains a fresh seal (EPOCH_NOT_ADMITTED; the gate refuses); a REPLAYED admission gets the STORED seal back, never a new one; an admission from an unpinned authority is refused', async () => {
  const h = await sealed(); const first = (await raw(h)).envelope
  h.ledger.recordRecovery(null, 'ledger_restored', { sha256: 'e'.repeat(64) }) // the historical attack: one more controller-written history row
  assert.equal(buildSealDetails(h.ledger, h.clock.now(), { authorities: [h.restoreAuthority.authority] }).code, 'RESTORE.EPOCH_NOT_ADMITTED'); assert.equal((await gate(h).ensure()).ok, false)
  const g = await sealed(); const s1 = (await raw(g)).envelope; const adm = restoreHistory(g.ledger).admission
  g.ledger.recordRecovery(null, 'ledger_restored', { sha256: 'a'.repeat(64), admission: adm }); const again = await raw(g)
  assert.deepEqual(again.envelope, s1, 'a replayed admission names the SAME epoch: the stored seal, byte for byte'); assert.deepEqual(await gate(g).ensure(), { ok: true })
  const rogue = RestoreAdmissionAuthority.create({ file: path.join(tmp(), 'rogue.json'), keyId: 'rogue-authority' }); g.ledger.recordRecovery(null, 'ledger_restored', { sha256: 'f'.repeat(64), admission: rogue.admit({ ledgerIdentity: g.ledger.meta('ledger_id'), manifestSha256: 'f'.repeat(64) }) })
  assert.equal(buildSealDetails(g.ledger, g.clock.now(), { authorities: [g.restoreAuthority.authority] }).code, 'RESTORE.ADMISSION_UNKNOWN_AUTHORITY'); assert.equal((await gate(g).ensure()).ok, false)
  void first; h.close(); g.close()
})

const TAMPER = [
  ['a restore-history / generation-log row (recovery_history) is rewritten', (h) => { drop(h, 'recovery_history'); h.ledger.db.prepare("UPDATE recovery_history SET detail_json='{\"tampered\":true}' WHERE kind='fixture_pre_seal'").run() }, 'RESTORE.SEAL_STATE_ALTERED'],
  ['a lifecycle event (task_events) is rewritten', (h) => { drop(h, 'task_events'); h.ledger.db.prepare("UPDATE task_events SET event_json='{}' WHERE rowid=(SELECT MIN(rowid) FROM task_events)").run() }, 'RESTORE.SEAL_STATE_ALTERED'],
  ['an intent\'s identity (its parameter digest) is rewritten', (h) => { drop(h, 'action_intents'); h.ledger.db.prepare("UPDATE action_intents SET params_digest='x' WHERE rowid=(SELECT MIN(rowid) FROM action_intents)").run() }, 'RESTORE.SEAL_STATE_ALTERED'],
  ['a retained-effect marker (unresolved_effect) is deleted', (h) => h.ledger.db.prepare("DELETE FROM meta WHERE key='unresolved_effect:fixture'").run(), 'RESTORE.SEAL_STATE_REMOVED'],
  ['a retained-effect marker is rewritten', (h) => h.ledger.setMeta('unresolved_effect:fixture', '2'), 'RESTORE.SEAL_STATE_ALTERED'],
]
for (const [what, tamper, code] of TAMPER) {
  test(`A4 complete coverage: after the seal ${what} -> ${code}; the gate refuses`, async () => {
    const h = await sealed({ uncertain: true, pre: (x) => { x.ledger.setMeta('unresolved_effect:fixture', '1'); x.ledger.setMeta('kept_doc:fixture', 'k'); x.ledger.recordRecovery(null, 'fixture_pre_seal', { n: 1 }) } }); assert.ok(one(h, 'SELECT COUNT(*) n FROM action_intents').n >= 1); tamper(h)
    assert.equal((await gate(h).ensure()).code, code); h.close()
  })
}
test('A4 / D3.9-R2 M9: a CONSUMABLE kept document dropped or REPLACED after the seal is legitimate (a fresh reader read, re-verified at use) — a replaced value that does not verify is never used, it is dropped', async () => {
  const h = await sealed({ pre: (x) => x.ledger.setMeta('kept_doc:fixture', 'k') }); h.ledger.db.prepare("DELETE FROM meta WHERE key='kept_doc:fixture'").run(); assert.deepEqual(await gate(h).ensure(), { ok: true })
  // D3.9-R2 (M9, intentional): before, a re-created consumable document broke the seal for good (SEAL_STATE_ALTERED). Its authority was never the meta value: readKept re-verifies the signature and evidence link
  const { readKept } = await import('../orchestrator/release/kept-documents.mjs')
  const g = await sealed({ pre: (x) => x.ledger.setMeta('kept_doc:release_receipt:fixture', 'k') }); g.ledger.setMeta('kept_doc:release_receipt:fixture', JSON.stringify({ evidence_id: 'ev-forged', issued: { document: { kind: 'release_receipt' } } }))
  assert.deepEqual(await gate(g).ensure(), { ok: true }, 'a replaced consumable value does not break the seal')
  assert.equal(readKept(g.ledger, g.delivery.policy, 'release_receipt', 'fixture'), null, 'the forged value is never used'); assert.equal(g.ledger.meta('kept_doc:release_receipt:fixture'), null, 'it is dropped'); h.close(); g.close()
})

test('A4: a TERMINAL release / released reservation sealed by the restore never changes afterwards (RESTORE.SEAL_TERMINAL_CHANGED)', async () => {
  for (const sql of ["UPDATE releases SET state='planned'", "UPDATE release_reservations SET state='held'"]) {
    const h = await rh(); const a = api(h); await h.drive({ until: () => st(h, a) === 'completed' || stopped(h, a), maxRounds: 2500 }); assert.equal(st(h, a), 'completed')
    await h.drive({ until: () => one(h, "SELECT state FROM release_reservations").state === 'released', maxRounds: 200 })
    sealAfterRestore(h.ledger, { manifest: M(), admission: h.admitRestore(M()) }); assert.equal((await raw(h)).ok, true); assert.deepEqual(await gate(h).ensure(), { ok: true })
    assert.throws(() => h.ledger.db.prepare(sql).run(), /FINAL|IMMUTABLE|APPEND_ONLY|RELEASED/, 'defence in depth: the ledger trigger refuses an ordinary rewrite')
    drop(h, 'releases'); drop(h, 'release_reservations'); h.ledger.db.prepare(sql).run() // a writer that bypasses the triggers: the SEAL still refuses
    assert.equal((await gate(h).ensure()).code, 'RESTORE.SEAL_TERMINAL_CHANGED', sql); h.close()
  }
})

test('A4: the inventory is BOUND to the signed seal — after a tamper, an inventory recomputed from the altered ledger (or none) is refused (RESTORE.SEAL_INVENTORY_MISMATCH)', async () => {
  const { buildInventory } = await import('../orchestrator/restore/seal-inventory.mjs'); const { verifyRestoreSeal } = await import('../orchestrator/restore/restore-seal.mjs')
  const h = await sealed({ uncertain: true }); const env = (await raw(h)).envelope; h.ledger.db.prepare("UPDATE action_intents SET status='reconciled_absent' WHERE status='uncertain'").run()
  const V = (inventory) => verifyRestoreSeal(h.ledger, h.delivery.policy, env, { now: h.clock.now(), inventory }).code
  assert.equal(V(buildInventory(h.ledger)), 'RESTORE.SEAL_INVENTORY_MISMATCH', 'a substituted inventory'); assert.equal(V(null), 'RESTORE.SEAL_INVENTORY_MISMATCH'); h.close()
})

test('A4 witness: a seal that recorded the external revocation witness requires it at every verification and refuses a witness BEHIND the sealed head (rollback) or an unreadable one', async () => {
  const h = await rh(); api(h); await h.drive({ until: () => one(h, 'SELECT COUNT(*) n FROM evidence').n >= 2, maxRounds: 800 })
  h.issuers.delivery_verifier.revocationWitness = () => ({ ok: true, head: { count: 3, head_digest: 'a'.repeat(64) } })
  sealAfterRestore(h.ledger, { manifest: M(), admission: h.admitRestore(M()) }); const s = await raw(h); assert.equal(s.ok, true, s.code); assert.deepEqual(s.envelope.payload.details.revocation_witness, { count: 3, head_digest: 'a'.repeat(64) })
  const at = (count) => gate(h, { witness: () => ({ ok: true, head: { count, head_digest: 'b'.repeat(64) } }) }).ensure()
  assert.deepEqual(await at(3), { ok: true }); assert.deepEqual(await at(5), { ok: true }, 'moved forward'); assert.equal((await at(2)).code, 'RESTORE.WITNESS_BEHIND_SEAL')
  assert.equal((await gate(h).ensure()).code, 'RESTORE.WITNESS_UNAVAILABLE', 'no witness configured'); assert.equal((await gate(h, { witness: () => ({ ok: false, code: 'REVOCATION.WITNESS_CORRUPT' }) }).ensure()).code, 'RESTORE.WITNESS_UNAVAILABLE'); h.close()
})

test('A4 admission authority + verifier: explicit initialization, a durable monotone sequence per ledger (never reused across instances), and a total verifier with fixed codes', () => {
  const file = path.join(tmp(), 'ra.json'); assert.throws(() => new RestoreAdmissionAuthority({ file }), /RESTORE\.AUTHORITY_UNINITIALIZED/)
  const A = RestoreAdmissionAuthority.create({ file }); const a1 = A.admit({ ledgerIdentity: 'L1', manifestSha256: 'a'.repeat(64) }); const a2 = A.admit({ ledgerIdentity: 'L1', manifestSha256: 'b'.repeat(64) })
  assert.deepEqual([a1.doc.restore_seq, a2.doc.restore_seq, A.sequence('L2')], [1, 2, 0]); assert.throws(() => RestoreAdmissionAuthority.create({ file }), /EEXIST/)
  const keys = [A.authority]; const V = (x, o = {}) => verifyRestoreAdmission(x, { authorities: keys, ...o })
  assert.equal(V(a2, { ledgerIdentity: 'L1', manifestSha256: 'b'.repeat(64) }).restore_seq, 2)
  assert.equal(V(a2, { ledgerIdentity: 'L2' }).code, 'RESTORE.ADMISSION_WRONG_LEDGER'); assert.equal(V(a2, { manifestSha256: 'c'.repeat(64) }).code, 'RESTORE.ADMISSION_WRONG_BACKUP')
  assert.equal(V({ ...a2, doc: { ...a2.doc, restore_seq: 9 } }).code, 'RESTORE.ADMISSION_BAD_SIGNATURE'); assert.equal(verifyRestoreAdmission(a2, { authorities: [] }).code, 'RESTORE.ADMISSION_UNKNOWN_AUTHORITY')
  for (const bad of [null, 7, {}, { doc: {}, signature: {} }, { doc: { ...a2.doc, restore_seq: 0 }, signature: a2.signature }]) assert.match(V(bad).code, /^RESTORE\.ADMISSION_(MISSING|MALFORMED)$/)
})
