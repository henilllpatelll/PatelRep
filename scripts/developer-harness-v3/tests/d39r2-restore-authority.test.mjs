// D3.9-R2 R1 — restore admission, monotonic epochs and authenticated transitions (H1–H4, N-1, N-2, M3, M5, M9; doc 63 §5), SIMULATED. Every refusal below was REPRODUCED on 55391422 before the correction (doc 71 §3).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { writeFileSync, existsSync } from 'node:fs'
import { Ledger } from '../orchestrator/ledger/ledger.mjs'
import { createBackup, fileWitness, recoverLedger, sealAfterRestore } from '../orchestrator/ledger/disaster-recovery.mjs'
import { RestoreSealGate, buildSealDetails, restoreHistory } from '../orchestrator/restore/restore-seal.mjs'
import { CLASSIFIED_TABLES, buildInventory, journalTransition, reviewRuleForTest } from '../orchestrator/restore/seal-inventory.mjs'
import { markStagingUnresolved } from '../orchestrator/delivery/state.mjs'
import { verifyRestoreAdmission, verifyRestoreEpoch } from '../orchestrator/restore/restore-admission.mjs'
import { RestoreAdmissionAuthority } from '../orchestrator/issuer/restore-admission-authority.mjs'
import { GenerationIssuer } from '../orchestrator/issuer/generation-issuer.mjs'
import { acquireKernelLock } from '../orchestrator/exclusion/kernel-lock.mjs'
import { envelopeOf } from '../orchestrator/delivery/observation.mjs'
import { rh, api, st, stopped, tmp } from './d37-helpers.mjs'

const M = (c = 'a') => ({ sha256: c.repeat(64), file: `simulated-${c}`, authority_seq: 1 })
const one = (h, sql, ...a) => h.ledger.db.prepare(sql).get(...a)
const raw = (h) => h.delivery.verifier.handle('observe_restore_seal', {})
const gate = (h) => new RestoreSealGate({ ledger: h.ledger, policy: h.delivery.policy, fetchSeal: async () => raw(h), now: h.clock.now, reverifyMs: 0 })
const drop = (h, table) => { for (const r of h.ledger.db.prepare("SELECT name FROM sqlite_master WHERE type='trigger' AND tbl_name=?").all(table)) h.ledger.db.exec(`DROP TRIGGER IF EXISTS ${r.name}`) }
const sealNow = async (h, c = 'a') => { sealAfterRestore(h.ledger, { manifest: M(c), admission: h.admitRestore(M(c)) }); const s = await raw(h); assert.equal(s.ok, true, s.code); assert.deepEqual(await gate(h).ensure(), { ok: true }, 'control: verifies') }
const authorityFor = (dir) => { const ra = RestoreAdmissionAuthority.create({ file: path.join(dir, 'ra.json') }); return { ra, restoreAuthority: { admit: (x) => ra.admit(x), authorities: [ra.authority] } } }
function corruptLive(fenced = false) {
  const d = tmp('dh3r2-dr-'); const live = path.join(d, 'ledger.sqlite'); const L = Ledger.openFixture(live); let iss = null
  if (fenced) { iss = GenerationIssuer.create({ file: path.join(d, 'gen.json') }); assert.equal(L.appendGeneration(iss.issue({ ledgerIdentity: L.meta('ledger_id'), holder: 'controller' }), iss.authority).ok, true) }
  assert.equal(createBackup(L, path.join(d, 'b'), { freeMb: () => 1e9 }).ok, true); const w = fileWitness(path.join(d, 'w.json'), { simulationTrusted: true }); w.publish(L); const id = L.meta('ledger_id'); L.close(); writeFileSync(live, 'corrupt')
  return { d, live, id, iss, args: { liveFile: live, backupDir: path.join(d, 'b'), candidateDir: path.join(d, 'c'), quarantineDir: path.join(d, 'q'), lockFile: path.join(d, 'lock'), witness: w, isHolderAlive: () => false } }
}

test('H1 (reproduced: unadmitted:1 epoch, EPOCH_NOT_ADMITTED): the SUPPORTED recovery path obtains the authority admission BEFORE the swap; without an authority, with a refusal or a foreign key nothing is swapped', () => {
  const x = corruptLive(); const r0 = recoverLedger(x.args)
  assert.equal(r0.code, 'RESTORE.ADMISSION_AUTHORITY_UNAVAILABLE'); assert.equal(r0.disposition, 'quarantined'); assert.ok(existsSync(`${r0.candidate}.QUARANTINED.json`)); assert.equal(existsSync(`${x.live}.restore-journal.json`), false, 'nothing swapped')
  assert.equal(recoverLedger({ ...x.args, restoreAuthority: { admit: () => { throw Object.assign(new Error('no'), { code: 'RESTORE.AUTHORITY_STATE_CORRUPT' }) }, authorities: [{ key_id: 'k', public_key: 'AA==' }] } }).code, 'RESTORE.AUTHORITY_STATE_CORRUPT')
  const { ra, restoreAuthority } = authorityFor(x.d); const rogue = RestoreAdmissionAuthority.create({ file: path.join(x.d, 'rogue.json'), keyId: 'rogue' })
  assert.equal(recoverLedger({ ...x.args, restoreAuthority: { admit: (y) => rogue.admit(y), authorities: [ra.authority] } }).code, 'RESTORE.ADMISSION_UNKNOWN_AUTHORITY', 'an admission the pinned authority did not sign')
  assert.equal(recoverLedger({ ...x.args, restoreAuthority, requireLive: true }).code, 'RESTORE.ADMISSION_SIMULATED', 'a live recovery refuses a fixture admission')
  const r = recoverLedger({ ...x.args, restoreAuthority }); assert.equal(r.ok, true, JSON.stringify(r)); assert.equal(r.admission_simulated, true, 'the fixture admission is explicitly simulated')
  const L = Ledger.openFixture(x.live); try {
    const rs = restoreHistory(L, { authorities: [ra.authority] }); assert.equal(rs.consistent, true); assert.match(rs.epoch, /^a\d+:/, 'an ADMITTED epoch (was unadmitted:1:… before the correction)')
    const sd = buildSealDetails(L, L.now(), { authorities: [ra.authority], epochSeq: ra.sequence(x.id) }); assert.equal(sd.ok, true, sd.code); assert.equal(sd.details.admission_simulated, true)
  } finally { L.close() }
})

test('M5 (reproduced: LEDGER.WRITE_FENCE_CLOSED thrown): a FENCED ledger is restored, opened and sealed only under an authorized exclusion (new signed generation) — never by disabling fencing; without it the swap is resumable', async () => {
  const x = corruptLive(true); const { restoreAuthority } = authorityFor(x.d)
  const r0 = recoverLedger({ ...x.args, restoreAuthority }); assert.equal(r0.ok, false); assert.equal(r0.code, 'RESTORE.EXCLUSION_REQUIRED'); assert.equal(r0.step, 'swapped'); assert.ok(existsSync(`${x.live}.restore-journal.json`), 'the journal stays for an authorized resume')
  const lock = await acquireKernelLock(`dh3-fixture-r2-restore-${process.pid}-${Date.now()}`); assert.equal(lock.ok, true)
  try {
    const bad = recoverLedger({ ...x.args, restoreAuthority, fence: { lock, issuer: new GenerationIssuer({ keyId: 'other-issuer' }) } }); assert.equal(bad.ok, false); assert.match(bad.code, /RESTORE\.EXCLUSION_FAILED:EXCLUSION\.GENERATION_FAILED:GENERATION\.AUTHORITY_MISMATCH/, 'another issuer cannot arm it')
    const r = recoverLedger({ ...x.args, restoreAuthority, fence: { lock, issuer: x.iss } }); assert.equal(r.ok, true, JSON.stringify(r))
  } finally { await lock.release() }
  const L = Ledger.openFixture(x.live); try {
    assert.equal(L.fenceState().state, 'closed', 'a fresh handle on the (still fenced) restored ledger starts closed'); assert.equal(L.recoveryHistory(null).filter((e) => e.kind === 'ledger_restored').length, 1)
    assert.ok(L.db.prepare("SELECT COUNT(*) n FROM recovery_history WHERE kind='controller_generation'").get().n >= 2, 'the restore ran under a NEW signed generation')
  } finally { L.close() }
})

test('M5 / R-D38-8: Ledger.open on a fenced ledger writes NOTHING before authorization (the enforcement bootstrap, like a migration, is refused) and succeeds only when an authorized exclusion arms the handle first', async () => {
  const d = tmp('dh3r2-open-'); const f = path.join(d, 'l.sqlite'); const L0 = Ledger.openFixture(f); const iss = GenerationIssuer.create({ file: path.join(d, 'g.json') })
  assert.equal(L0.appendGeneration(iss.issue({ ledgerIdentity: L0.meta('ledger_id'), holder: 'x' }), iss.authority).ok, true); L0.close() // a fixture ledger: NO enforcement flag, so an operational open must write it
  assert.throws(() => Ledger.open(f), /LEDGER\.WRITE_FENCE_CLOSED/, 'nothing is written around the fence')
  const { armHeldExclusion } = await import('../orchestrator/exclusion/trusted-exclusion.mjs'); const lock = await acquireKernelLock(`dh3-fixture-r2-open-${process.pid}-${Date.now()}`)
  try { let a = null; const L = Ledger.open(f, { authorize: (h) => { a = armHeldExclusion(h, lock, { issuer: iss, holder: 'maintenance' }) } }); assert.equal(a.ok, true); assert.equal(L.fenceState().state, 'armed'); assert.equal(L.meta('ops:owner_decision_enforced'), '1'); a.disarm(); assert.equal(L.fenceState().state, 'closed'); L.close() } finally { await lock.release() }
  assert.equal(armHeldExclusion(Ledger.openFixture(path.join(tmp('dh3r2-o2-'), 'x.sqlite')), { ok: true, held: () => false }, { issuer: iss }).code, 'EXCLUSION.KERNEL_LOCK_NOT_HELD')
})

test('H3 (reproduced: OLDER EPOCH REGAINED AUTHORITY): a copied OLDER admission appended to the history never regains a seal — the authority\'s signed latest epoch is checked before any stored seal is reused; same-epoch replay stays idempotent', async () => {
  const h = await rh(); api(h); await h.drive({ maxRounds: 30 })
  const a1 = h.admitRestore(M('a')); sealAfterRestore(h.ledger, { manifest: M('a'), admission: a1 }); const s1 = await raw(h); assert.deepEqual(await gate(h).ensure(), { ok: true })
  h.clock.advance(60_000); await sealNow(h, 'b'); const s2 = await raw(h); assert.notEqual(s2.envelope.payload.subject, s1.envelope.payload.subject)
  h.ledger.tx(() => { h.ledger.setMeta('restored_from', M('a').sha256); h.ledger.recordRecovery(null, 'ledger_restored', { from: 'simulated-a', sha256: M('a').sha256, authority_seq: 1, admission: a1 }) })
  const r = await raw(h); assert.equal(r.code, 'RESTORE.EPOCH_NOT_LATEST'); assert.equal(r.epoch_mismatch, true, 'the reader answers with its NEWEST seal, never the older one'); assert.equal((await gate(h).ensure()).code, 'RESTORE.SEAL_WRONG_EPOCH')
  h.close()
  const g = await rh(); api(g); await g.drive({ maxRounds: 30 }); await sealNow(g, 'a'); const first = (await raw(g)).envelope; const adm = restoreHistory(g.ledger).admission
  g.ledger.recordRecovery(null, 'ledger_restored', { sha256: 'a'.repeat(64), admission: adm }); assert.deepEqual((await raw(g)).envelope, first, 'a same-epoch replay is idempotent'); assert.deepEqual(await gate(g).ensure(), { ok: true })
  g.ledger.recordRecovery(null, 'ledger_restored', { sha256: 'z' }); assert.equal((await raw(g)).code, 'RESTORE.EPOCH_NOT_ADMITTED', 'a malformed latest row names no epoch'); assert.equal((await gate(g).ensure()).ok, false); g.close()
})

test('H3: the authority epoch is REQUIRED and authenticated — unavailable, stale, foreign-ledger, forged attestations refuse; an erased history the authority remembers refuses; the verifier is total', async () => {
  const h = await rh(); api(h); await h.drive({ maxRounds: 30 }); sealAfterRestore(h.ledger, { manifest: M(), admission: h.admitRestore(M()) })
  const v = h.issuers.delivery_verifier
  v.restoreEpochWitness = () => { throw new Error('down') }; assert.equal((await raw(h)).code, 'RESTORE.EPOCH_AUTHORITY_UNAVAILABLE')
  v.restoreEpochWitness = (id) => h.restoreAuthority.attestEpoch({ ledgerIdentity: id, at: h.clock.now() - 3600_000 }); assert.equal((await raw(h)).code, 'RESTORE.EPOCH_ATTESTATION_STALE')
  v.restoreEpochWitness = () => h.restoreAuthority.attestEpoch({ ledgerIdentity: 'another-ledger', at: h.clock.now() }); assert.equal((await raw(h)).code, 'RESTORE.EPOCH_ATTESTATION_WRONG_LEDGER')
  v.restoreEpochWitness = (id) => { const a = h.restoreAuthority.attestEpoch({ ledgerIdentity: id, at: h.clock.now() }); return { ...a, doc: { ...a.doc, restore_seq: 0 } } }; assert.equal((await raw(h)).code, 'RESTORE.EPOCH_ATTESTATION_BAD_SIGNATURE')
  v.restoreEpochWitness = null; assert.equal((await raw(h)).code, 'RESTORE.EPOCH_AUTHORITY_UNAVAILABLE', 'no epoch authority configured: a restored ledger is never sealed'); h.close()
  for (const bad of [null, 1, {}, { doc: {}, signature: {} }]) assert.match(verifyRestoreEpoch(bad, { authorities: [], ledgerIdentity: 'x', now: 1 }).code, /^RESTORE\.EPOCH_ATTESTATION_(MISSING|MALFORMED)$/)
  const g = await rh(); api(g); await g.drive({ maxRounds: 30 }); g.restoreAuthority.admit({ ledgerIdentity: g.ledger.meta('ledger_id'), manifestSha256: 'c'.repeat(64) }) // admitted, never sealed, history "erased"
  assert.equal((await raw(g)).code, 'RESTORE.EPOCH_HISTORY_ERASED'); assert.equal((await gate(g).ensure()).ok, false, 'an apparently unrestored ledger is refused when the authority remembers a restore'); g.close()
})

test('M3 (reader store fail-open fixed): an unreadable / corrupt seal store refuses — it is never read as "no seal" (which skipped the latest-epoch guard)', async () => {
  const h = await rh(); api(h); await h.drive({ maxRounds: 30 }); await sealNow(h)
  h.issuers.delivery_verifier.store.prepare("INSERT INTO restore_seals(epoch,envelope_json,sealed_at) VALUES ('garbage-epoch','{',1)").run()
  assert.equal((await raw(h)).code, 'RESTORE.SEAL_STORE_UNREADABLE'); assert.equal((await gate(h).ensure()).ok, false)
  h.issuers.delivery_verifier.store.prepare("DELETE FROM restore_seals WHERE epoch='garbage-epoch'").run(); assert.deepEqual(await gate(h).ensure(), { ok: true }, 'control')
  h.issuers.delivery_verifier.store.prepare('UPDATE restore_seal_inventories SET inventory_json=?').run('{not json'); assert.equal((await raw(h)).code, 'RESTORE.SEAL_STORE_UNREADABLE'); h.close()
})

test('H2 / N-1 (reproduced: gate stayed ok): changes out of NON-TERMINAL sealed states without an authenticated basis are refused — reservation held->released, release planned->verified_healthy, a challenge back to open', async () => {
  const h = await rh(); api(h); await h.drive({ until: () => one(h, "SELECT COUNT(*) n FROM release_reservations WHERE state='held'").n > 0, maxRounds: 2500 })
  const res = one(h, "SELECT reservation_id, release_id FROM release_reservations WHERE state='held'"); await sealNow(h)
  h.ledger.db.prepare("UPDATE release_reservations SET state='released', released_at=?, release_basis='forged:no_evidence' WHERE reservation_id=?").run(h.clock.now(), res.reservation_id)
  assert.equal((await gate(h).ensure()).code, 'RESTORE.SEAL_TRANSITION_UNAUTHENTICATED', 'production ownership is never freed without the reader-signed idle observation'); h.close()
  const g = await rh(); api(g); await g.drive({ until: () => one(g, "SELECT COUNT(*) n FROM releases WHERE state='planned'").n > 0, maxRounds: 2500 })
  const rel = one(g, "SELECT release_id FROM releases WHERE state='planned'"); await sealNow(g); drop(g, 'releases')
  for (const to of ['verified_healthy', 'released', 'requested']) { g.ledger.db.prepare('UPDATE releases SET state=? WHERE release_id=?').run(to, rel.release_id); assert.equal((await gate(g).ensure()).code, 'RESTORE.SEAL_TRANSITION_UNAUTHENTICATED', `planned -> ${to}`) }
  g.ledger.db.prepare("UPDATE releases SET state='suspended' WHERE release_id=?").run(rel.release_id); assert.deepEqual(await gate(g).ensure(), { ok: true }, 'a RESTRICTIVE change needs no basis'); g.close()
})

test('H2 / N-1: tasks, evidence, deadlines, deliveries, reviews and authority meta — authority-granting rewrites are refused; restrictive and legitimate changes (M9) keep the seal', async () => {
  const h = await rh(); const a = api(h); await h.drive({ until: () => one(h, 'SELECT COUNT(*) n FROM evidence WHERE consumed_at IS NOT NULL').n >= 1 && one(h, 'SELECT COUNT(*) n FROM delivery_milestones').n >= 1, maxRounds: 2500 })
  h.ledger.setMeta(`epoch_floor:${a}`, JSON.stringify({ rec: 1, rev: 1 })); const ms = one(h, 'SELECT milestone FROM delivery_milestones WHERE task_id=? ORDER BY reached_at LIMIT 1', a).milestone
  h.ledger.db.prepare('UPDATE delivery_milestones SET invalidated_at=? WHERE task_id=? AND milestone=?').run(h.clock.now(), a, ms); await sealNow(h) // one milestone INVALIDATED at seal time
  const ok = async (why) => assert.deepEqual(await gate(h).ensure(), { ok: true }, why); const refused = async (code, why) => assert.equal((await gate(h).ensure()).code, code, why)
  h.ledger.db.prepare('UPDATE evidence SET invalidated_at=? WHERE consumed_at IS NOT NULL AND invalidated_at IS NULL').run(h.clock.now()); await ok('M9: invalidating consumed evidence is restrictive')
  h.ledger.setMeta(`epoch_floor:${a}`, JSON.stringify({ rec: 5, rev: 2 })); await ok('M9: the epoch floor may rise')
  h.ledger.db.prepare('UPDATE delivery_milestones SET invalidated_at=? WHERE task_id=? AND milestone<>? AND invalidated_at IS NULL').run(h.clock.now(), a, ms); await ok('invalidating a milestone is restrictive')
  const t = h.ledger.getTask(a); drop(h, 'tasks')
  h.ledger.db.prepare('UPDATE tasks SET state=?, lifecycle_json=json_set(lifecycle_json, \'$.state\', ?) WHERE task_id=?').run('completed', 'completed', a); await refused('RESTORE.SEAL_TASK_INCONSISTENT', 'a task state with no appended lifecycle event')
  h.ledger.db.prepare('UPDATE tasks SET state=?, lifecycle_json=? WHERE task_id=?').run(t.state, JSON.stringify(t.lifecycle), a); await ok('restored')
  h.ledger.db.prepare('UPDATE tasks SET fencing_token = fencing_token - 1, lifecycle_json = json_set(lifecycle_json, \'$.fencing_token\', fencing_token - 1) WHERE task_id=?').run(a); await refused('RESTORE.SEAL_TRANSITION_UNAUTHENTICATED', 'fencing never goes back')
  h.ledger.db.prepare('UPDATE tasks SET fencing_token=?, lifecycle_json=? WHERE task_id=?').run(t.fencing_token, JSON.stringify(t.lifecycle), a); await ok('restored')
  // the milestone invalidated AT SEAL TIME revived without new signed evidence (doc 71 records the limit of a sealed-baseline check: a row put back to exactly its sealed values is the sealed state itself)
  drop(h, 'delivery_milestones'); const before = one(h, 'SELECT * FROM delivery_milestones WHERE task_id=? AND milestone=?', a, ms)
  h.ledger.db.prepare('UPDATE delivery_milestones SET invalidated_at=NULL, reached_at=? WHERE task_id=? AND milestone=?').run(h.clock.now(), a, ms); await refused('RESTORE.SEAL_TRANSITION_UNAUTHENTICATED', 'a milestone revived without new signed evidence')
  h.ledger.db.prepare('UPDATE delivery_milestones SET invalidated_at=?, reached_at=? WHERE task_id=? AND milestone=?').run(before.invalidated_at, before.reached_at, a, ms); await ok('restored')
  h.ledger.setMeta(`epoch_floor:${a}`, JSON.stringify({ rec: 0, rev: 0 })); await refused('RESTORE.SEAL_STATE_ALTERED', 'the epoch floor never falls'); h.close()
})

test('H4 / N-2 (reproduced: one genuine but non-conclusive absent read made the gate pass): the seal re-derives the conclusion with THE reconciliation rule over the journaled reader-signed reads', async () => {
  const h = await rh(); h.github.inject('push_ref', 'timeout_before'); api(h); await h.drive({ until: () => !!one(h, "SELECT 1 x FROM action_intents WHERE status='uncertain'"), maxRounds: 800 })
  await sealNow(h); const i = one(h, "SELECT * FROM action_intents WHERE status='uncertain'")
  const o = await h.delivery.observe('observe_intent', { intent_id: i.intent_id }, { intent_id: i.intent_id, task_id: i.task_id, repository: h.ledger.getTask(i.task_id).repository, params_digest: i.params_digest, candidate_sha: i.candidate_sha })
  assert.equal(o.ok, true); assert.equal(o.observation.state, 'absent')
  h.ledger.setMeta(`sealed_read:${i.intent_id}:${o.observation.observation_id}`, JSON.stringify({ envelope: envelopeOf(o.observation) })); h.ledger.db.prepare("UPDATE action_intents SET status='reconciled_absent' WHERE intent_id=?").run(i.intent_id)
  assert.equal((await gate(h).ensure()).code, 'RESTORE.SEAL_TRANSITION_UNAUTHENTICATED', 'ONE genuine absent read is not a conclusive absence (count / settle / spacing)'); h.close()
})

test('R1 legitimate operation after the seal: a restored ledger with a HELD production reservation and a REQUESTED release drives to released, verified-healthy, a completed task and freed ownership — every authority-granting step journaled and accepted', async () => {
  // (sealed at `requested`: a release still `planned` at restore time needs fresh review evidence, because the restore withdraws all unconsumed evidence — by design, unchanged)
  const h = await rh(); const a = api(h); await h.drive({ until: () => one(h, "SELECT COUNT(*) n FROM releases WHERE state='requested'").n > 0 && one(h, "SELECT COUNT(*) n FROM release_reservations WHERE state='held'").n > 0, maxRounds: 2500 })
  await sealNow(h)
  await h.drive({ until: () => st(h, a) === 'completed' || stopped(h, a), maxRounds: 2500 }); assert.equal(st(h, a), 'completed', JSON.stringify(h.ledger.getSuspension(a)?.diagnostics ?? h.trust.sealGate.status()))
  await h.drive({ until: () => one(h, 'SELECT state FROM release_reservations ORDER BY acquired_at DESC LIMIT 1').state === 'released', maxRounds: 400 })
  assert.deepEqual(await gate(h).ensure(), { ok: true }, 'the whole authenticated progression keeps the seal valid')
  const j = h.ledger.db.prepare("SELECT key FROM meta WHERE key LIKE 'sealed_transition:%'").all().map((r) => r.key.split(':').slice(1, 2)[0]); assert.ok(j.includes('releases') && j.includes('release_reservations'), JSON.stringify(j)); h.close()
})

test('restore limitation 1 (reproduced on 04d300e7: every reversal kept the gate ok): a post-seal RESTRICTION written back to exactly its sealed values is refused — continuity is the database-maintained post-seal log, not equality', async () => {
  const h = await rh(); const a = api(h); await h.drive({ until: () => one(h, "SELECT COUNT(*) n FROM releases WHERE state='planned'").n > 0 && one(h, "SELECT COUNT(*) n FROM release_reservations WHERE state='held'").n > 0 && one(h, 'SELECT COUNT(*) n FROM evidence WHERE consumed_at IS NOT NULL').n > 0, maxRounds: 2500 })
  const rel = one(h, "SELECT release_id FROM releases WHERE state='planned'"); const res = one(h, "SELECT reservation_id FROM release_reservations WHERE state='held'"); await sealNow(h)
  const ok = async (why) => assert.deepEqual(await gate(h).ensure(), { ok: true }, why); const refused = async (code, why) => assert.equal((await gate(h).ensure()).code, code, why)
  const set = (sql, ...x) => h.ledger.db.prepare(sql).run(...x)
  set("UPDATE release_reservations SET state='unresolved' WHERE reservation_id=?", res.reservation_id); await ok('the restriction itself is accepted (logged by the database)')
  drop(h, 'release_reservations'); set("UPDATE release_reservations SET state='held' WHERE reservation_id=?", res.reservation_id); await refused('RESTORE.SEAL_HISTORY_INCONSISTENT', 'a reversal written around the database log')
  set("UPDATE release_reservations SET state='unresolved' WHERE reservation_id=?", res.reservation_id); await ok('back to its last logged state')
  const ev = one(h, 'SELECT evidence_id FROM evidence WHERE consumed_at IS NOT NULL AND invalidated_at IS NULL'); set('UPDATE evidence SET invalidated_at=? WHERE evidence_id=?', h.clock.now(), ev.evidence_id); await ok('M9: restrictive')
  drop(h, 'evidence'); set('UPDATE evidence SET invalidated_at=NULL WHERE evidence_id=?', ev.evidence_id); await refused('RESTORE.SEAL_EVIDENCE_REVIVED', 'a post-seal invalidation is never undone'); set('UPDATE evidence SET invalidated_at=? WHERE evidence_id=?', h.clock.now(), ev.evidence_id); await ok('restored')
  const t = one(h, 'SELECT * FROM tasks WHERE task_id=?', a); h.ledger.db.exec('DROP TRIGGER IF EXISTS tasks_cancel_needs_authority'); set('UPDATE tasks SET cancelled=1, updated_at=? WHERE task_id=?', h.clock.now(), a) // an AUTHORIZED cancellation (al_cancel logs it)
  drop(h, 'tasks'); set('UPDATE tasks SET cancelled=?, updated_at=? WHERE task_id=?', t.cancelled, t.updated_at, a); assert.equal(one(h, 'SELECT cancelled FROM tasks WHERE task_id=?', a).cancelled, 0)
  await refused('RESTORE.SEAL_TRANSITION_UNAUTHENTICATED', 'a recorded cancellation is never reversed (the row equals its sealed values)'); set('UPDATE tasks SET cancelled=1 WHERE task_id=?', a); await ok('restored')
  const cand = one(h, 'SELECT candidate_id FROM candidates WHERE superseded=0 ORDER BY candidate_id LIMIT 1'); if (cand) { set('UPDATE candidates SET superseded=1 WHERE candidate_id=?', cand.candidate_id); set('UPDATE candidates SET superseded=0 WHERE candidate_id=?', cand.candidate_id); await ok('HARMLESS equivalence (doc 71 §4B): the issuer only uses the newest non-superseded candidate equal to the event-derived task head and re-derives its facts') }
  set("UPDATE releases SET state='suspended' WHERE release_id=?", rel.release_id); await ok('restrictive')
  set("UPDATE releases SET state='planned' WHERE release_id=?", rel.release_id); await refused('RESTORE.SEAL_TERMINAL_CHANGED', 'a TERMINAL post-seal state is never left, even back to the sealed one (the reversal is logged too: irreversible)')
  for (const r of h.ledger.db.prepare("SELECT name FROM sqlite_master WHERE type='trigger' AND tbl_name='authority_log'").all()) h.ledger.db.exec(`DROP TRIGGER ${r.name}`)
  const mid = one(h, "SELECT seq FROM authority_log WHERE kind='cancellation' ORDER BY seq DESC LIMIT 1").seq; set('DELETE FROM authority_log WHERE seq=?', mid); await refused('RESTORE.SEAL_HISTORY_GAP', 'a deleted post-seal authority record'); h.close()
  const k = await rh(); api(k); await k.drive({ until: () => one(k, "SELECT COUNT(*) n FROM release_reservations WHERE state='held'").n > 0, maxRounds: 2500 }); const kr = one(k, "SELECT reservation_id FROM release_reservations WHERE state='held'"); await sealNow(k)
  k.ledger.db.prepare("UPDATE release_reservations SET state='unresolved' WHERE reservation_id=?").run(kr.reservation_id); k.ledger.db.prepare("UPDATE release_reservations SET state='held' WHERE reservation_id=?").run(kr.reservation_id)
  assert.equal((await gate(k).ensure()).code, 'RESTORE.SEAL_TRANSITION_UNAUTHENTICATED', 'unresolved -> held needs the REL-6 basis even when held is the sealed state'); k.close()
  const g = await rh(); api(g); await g.drive({ maxRounds: 30 }); await sealNow(g); g.ledger.setMeta('probe_after_seal', '1'); g.ledger.db.prepare("INSERT INTO authority_log(kind,ref,at) VALUES ('probe','x',1)").run()
  assert.equal((await g.delivery.verifier.handle('observe_ledger_checkpoint', {})).ok, true, 'the reader signs a checkpoint after the seal')
  for (const r of g.ledger.db.prepare("SELECT name FROM sqlite_master WHERE type='trigger' AND tbl_name='authority_log'").all()) g.ledger.db.exec(`DROP TRIGGER ${r.name}`)
  g.ledger.db.prepare("DELETE FROM authority_log WHERE kind='probe'").run(); assert.equal((await raw(g)).code, 'RESTORE.LEDGER_REWOUND', 'a deleted log TAIL (no gap) is refused against the reader\'s signed checkpoint'); assert.equal((await gate(g).ensure()).ok, false); g.close()
})

test('restore limitation 2: a policy rotation after the seal FAILS CLOSED with a precise owner-visible code — the old seal and its bases are never accepted under the new policy (no authenticated continuation exists before P12)', async () => {
  const h = await rh(); api(h); await h.drive({ maxRounds: 30 }); await sealNow(h)
  const rotated = { ...h.delivery.policy, revision: 'e'.repeat(64) }
  const r = await new RestoreSealGate({ ledger: h.ledger, policy: rotated, fetchSeal: async () => raw(h), now: h.clock.now, reverifyMs: 0 }).ensure()
  assert.equal(r.code, 'RESTORE.SEAL_POLICY_ROTATED'); assert.ok(h.ledger.db.prepare("SELECT COUNT(*) n FROM recovery_history WHERE kind='restore_seal_refused'").get().n >= 1, 'recorded, owner-visible')
  assert.deepEqual(await gate(h).ensure(), { ok: true }, 'control: the unrotated policy still verifies'); h.close()
})

test('inventory completeness: EVERY ledger table is classified (frozen / transition / excluded-with-reason); an unclassified table refuses the seal', async () => {
  const d = tmp('dh3r2-inv-'); const L = Ledger.openFixture(path.join(d, 'l.sqlite'))
  try {
    const tables = L.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").all().map((r) => r.name); assert.deepEqual(tables.filter((t) => !CLASSIFIED_TABLES.includes(t)), [])
    for (const t of ['tasks', 'delivery_milestones', 'reviews', 'operation_deadlines', 'deliveries', 'suspensions', 'action_intents', 'release_reservations', 'releases', 'production_recoveries', 'owner_challenges', 'evidence', 'recovery_history', 'authority_log']) assert.ok(CLASSIFIED_TABLES.includes(t), t)
    assert.equal(buildInventory(L).ok, true); L.db.exec('CREATE TABLE sneaky (x)'); assert.deepEqual([buildInventory(L).code, buildInventory(L).table], ['RESTORE.SEAL_TABLE_UNCLASSIFIED', 'sneaky'])
  } finally { L.close() }
  const A = RestoreAdmissionAuthority.create({ file: path.join(d, 'ra.json') }); const adm = A.admit({ ledgerIdentity: 'L', manifestSha256: 'a'.repeat(64) }); assert.equal(adm.doc.simulated, true)
  assert.equal(verifyRestoreAdmission(adm, { authorities: [A.authority], requireLive: true }).code, 'RESTORE.ADMISSION_SIMULATED'); assert.equal(verifyRestoreAdmission({ ...adm, doc: { ...adm.doc, simulated: false } }, { authorities: [A.authority] }).code, 'RESTORE.ADMISSION_MALFORMED')
})

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------- D3.9-R2 closeout, C2 (doc 72 §3)
test('newer-event task check (closeout C2): after the seal a task row WRITTEN BACK over a post-seal event (equal to its sealed values) or ADVANCED to a state no appended event produced is refused — the row must reflect the NEWEST event; legitimate post-seal progress stays accepted', async () => {
  const h = await rh(); const a = api(h); await h.drive({ maxRounds: 30 }); await sealNow(h)
  const sealed = one(h, 'SELECT * FROM tasks WHERE task_id=?', a); const evAtSeal = one(h, 'SELECT MAX(seq) s FROM task_events WHERE task_id=?', a).s
  await h.drive({ maxRounds: 25 }); const now = one(h, 'SELECT * FROM tasks WHERE task_id=?', a); assert.ok(one(h, 'SELECT MAX(seq) s FROM task_events WHERE task_id=?', a).s > evAtSeal, 'post-seal events exist'); assert.notEqual(now.state_revision, sealed.state_revision)
  assert.equal(now.fencing_token, sealed.fencing_token, 'no fencing advance and no cancellation: the authority log records nothing that would refuse the write-back by itself')
  assert.deepEqual(await gate(h).ensure(), { ok: true }, 'legitimate post-seal progress is accepted')
  const put = (row) => { const cols = Object.keys(row).filter((k) => k !== 'task_id'); h.ledger.db.prepare(`UPDATE tasks SET ${cols.map((c) => `${c}=?`).join(',')} WHERE task_id=?`).run(...cols.map((c) => row[c]), a) }
  drop(h, 'tasks') // a writer not bound by the ledger's own triggers: the seal's check is the layer under test (the triggers are not what is being isolated, so they are removed for this probe only)
  put(sealed); assert.equal((await gate(h).ensure()).code, 'RESTORE.SEAL_TASK_INCONSISTENT', '(1) a row written back over a post-seal event is not the sealed state — it is a write around the event log')
  put(now); assert.deepEqual(await gate(h).ensure(), { ok: true }, 'control: the true row verifies again')
  const lc = JSON.parse(now.lifecycle_json); const rev = now.state_revision + 5; put({ ...now, state: 'completed', state_revision: rev, lifecycle_json: JSON.stringify({ ...lc, state: 'completed', state_revision: rev }) })
  assert.equal((await gate(h).ensure()).code, 'RESTORE.SEAL_TASK_INCONSISTENT', '(2) a lifecycle-consistent state that NO appended event produced is refused'); h.close()
})

test('review rule candidate binding (closeout C4): a post-seal verified_pass needs the signed review evidence of THIS review — same task, kind, candidate AND tree; a valid review of ANOTHER candidate, tree or kind is refused', async () => {
  const h = await rh(); api(h); await h.drive({ until: () => one(h, "SELECT COUNT(*) n FROM reviews WHERE status='verified_pass'").n >= 1, maxRounds: 600 })
  const rv = one(h, "SELECT * FROM reviews WHERE status='verified_pass'"); const c = { L: h.ledger, policy: h.delivery.policy, sealAt: 0 }; const sealed = { aux: { status: 'submitted', evidence_id: null } }; const U = 'RESTORE.SEAL_TRANSITION_UNAUTHENTICATED'
  assert.equal(reviewRuleForTest(c, sealed, rv), null, 'control: the review\'s own signed evidence (same task, kind, candidate, tree) is the basis')
  assert.equal(reviewRuleForTest(c, sealed, { ...rv, candidate_sha: 'e'.repeat(40) }), U, 'a valid review of ANOTHER candidate of the same task')
  assert.equal(reviewRuleForTest(c, sealed, { ...rv, tree_digest: 'd'.repeat(64) }), U, 'a valid review of another TREE')
  assert.equal(reviewRuleForTest(c, sealed, { ...rv, kind: rv.kind === 'independent_review' ? 'security_review' : 'independent_review' }), U, 'a valid review of another KIND')
  assert.equal(reviewRuleForTest(c, sealed, { ...rv, task_id: 'task-someone-else' }), U, 'another task (the original requirement, kept)')
  assert.equal(reviewRuleForTest({ ...c, sealAt: h.clock.now() + 1 }, sealed, rv), U, 'evidence accepted BEFORE the seal is not a post-seal basis (kept)')
  h.close()
})

test('staging reservation release (closeout C4): held -> released needs the reader-signed idle observation journaled with the release (the documented runtime rule); a forged release, a wrong-subject observation or an unresolved reservation is refused; the legitimate controller release and the restrictive held -> unresolved are accepted', async () => {
  const held = async () => { const h = await rh(); const a = api(h); await h.drive({ until: () => one(h, "SELECT COUNT(*) n FROM staging_reservations WHERE state='held'").n > 0, maxRounds: 800 }); const res = one(h, "SELECT reservation_id FROM staging_reservations WHERE state='held'").reservation_id; await sealNow(h); return { h, a, res } }
  const U = 'RESTORE.SEAL_TRANSITION_UNAUTHENTICATED'
  { // (1) a release written around the controller: no authenticated basis at all
    const { h, res } = await held(); h.ledger.db.prepare("UPDATE staging_reservations SET state='released', released_at=?, release_basis='forged:no_evidence' WHERE reservation_id=?").run(h.clock.now(), res)
    assert.equal((await gate(h).ensure()).code, U, 'the shared staging environment is never freed without the reader\'s idle observation'); h.close() }
  { // (2) an authenticated observation of SOMETHING ELSE (the main ref) is no basis for this task's staging idleness
    const { h, res } = await held(); const other = await h.delivery.verifier.handle('observe_main', {}); assert.equal(other.ok, true)
    h.ledger.tx(() => { h.ledger.db.prepare("UPDATE staging_reservations SET state='released', released_at=?, release_basis='forged:wrong_observation' WHERE reservation_id=?").run(h.clock.now(), res); journalTransition(h.ledger, { table: 'staging_reservations', pk: res, to: 'released', basis: { kind: 'observation', envelope: other.envelope } }) })
    assert.equal((await gate(h).ensure()).code, U, 'a signed observation of another subject is refused'); h.close() }
  { // (3) restrictive held -> unresolved is accepted; a release out of the unresolved hold without proof is refused
    const { h, a, res } = await held(); assert.equal(markStagingUnresolved(h.ledger, a), true); assert.deepEqual(await gate(h).ensure(), { ok: true }, 'restrictive: an unresolved effect stays owned')
    h.ledger.db.prepare("UPDATE staging_reservations SET state='released', released_at=?, release_basis='forged' WHERE reservation_id=?").run(h.clock.now(), res); assert.equal((await gate(h).ensure()).code, U); h.close() }
  { // (4) the LEGITIMATE controller release: its own reader-signed idle observation is journaled in the same transaction and the seal accepts it
    const { h, a, res } = await held(); await h.delivery.maybeReleaseStaging(a, 'closeout'); assert.equal(one(h, 'SELECT state FROM staging_reservations WHERE reservation_id=?', res).state, 'released')
    assert.equal(one(h, "SELECT COUNT(*) n FROM meta WHERE key LIKE ?", `sealed_transition:staging_reservations:${res}:released:%`).n, 1, 'journaled with the release'); assert.deepEqual(await gate(h).ensure(), { ok: true }); h.close() }
})
