// D3.9 — D3.7 residual R-50: crash-safe handling of the reader-signed documents of EVERY merge / release / recovery path (merge receipt, release admission, release receipt, production verification, recovery admission,
// recovery receipt). Before: a crash between "evidence accepted" and "document recorded" lost the signed document while the evidence stayed accepted, and the issuer re-served the old envelope with a NEW document that
// could not be linked to it, so the path stalled until the evidence expired (<= 1 h). SIMULATED: P8 test configuration, simulated GitHub / production, fixture clock, generated test keys. No live evidence.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { rh, api, st, until, tmp } from './d37-helpers.mjs'
import { readKept, keptKey, KEPT_DOCUMENT_MAX_AGE_MS } from '../orchestrator/release/kept-documents.mjs'

const one = (h, sql, ...a) => h.ledger.db.prepare(sql).get(...a)
const crash = () => Object.assign(new Error('SIM_CRASH'), { code: 'SIM_CRASH' })
const keptRows = (h) => h.ledger.db.prepare("SELECT key, value FROM meta WHERE key LIKE 'kept_doc:%'").all()
const TTL = 3_600_000

/** Run until the FIRST successful acceptance of `op`, then crash (the process dies after the evidence is accepted and before anything else is recorded). */
async function crashAfterAccept(h, op) {
  const real = h.delivery.accept.bind(h.delivery); let armed = true
  h.delivery.accept = async (iss, o, p, opts) => { const r = await real(iss, o, p, opts); if (armed && o === op && r.ok) { armed = false; throw crash() } return r }
  let crashed = false; try { await h.drive({ until: () => false, maxRounds: 1500 }) } catch (e) { crashed = e?.code === 'SIM_CRASH'; if (!crashed) throw e }
  assert.ok(crashed, `a crash was injected right after ${op} was accepted`)
}
/** Restart on the persisted ledger, issuer store and simulated world; count how often the issuer is asked for `op` from now on. */
async function restart(h, root, prod) {
  const clock = h.clock; h.close(); const n = await rh({ root, clock, ...(prod ? { prod } : {}) }); const asked = []; const real = n.delivery.verifier.handle.bind(n.delivery.verifier)
  n.delivery.verifier.handle = (op, p) => { asked.push(op); return real(op, p) }; return { h: n, asked, at: clock.now() }
}

for (const [op, kind] of [['issue_merge_receipt', 'merge_receipt'], ['issue_release_admission', 'release_admission'], ['issue_release_receipt', 'release_receipt'], ['issue_production_verification', 'production_verification']]) {
  test(`R-50 ${kind}: a crash right after the evidence is accepted loses nothing — the signed document was kept in the SAME transaction, the restart uses it WITHOUT asking the issuer again, the path completes, and nothing stale is left behind`, async () => {
    const root = tmp('dh39-r50-'); let h = await rh({ root }); const a = api(h)
    await crashAfterAccept(h, op)
    const kept = keptRows(h); assert.equal(kept.length, 1, 'exactly one kept document, written atomically with the acceptance'); assert.match(kept[0].key, new RegExp(`^kept_doc:${kind}:`))
    const evBefore = h.ledger.db.prepare('SELECT COUNT(*) c FROM evidence WHERE evidence_type=?').get(kind).c; assert.ok(evBefore >= 1)
    const r = await restart(h, root); h = r.h
    assert.ok((await h.drive({ until: until(h, a, 'completed'), maxRounds: 1500 })).done && st(h, a) === 'completed', `${st(h, a)} ${h.ledger.getSuspension(a)?.cause ?? ''}`)
    assert.equal(r.asked.filter((x) => x === op).length, 0, 'the kept, re-verified document was used: the issuer was never asked for this document again')
    assert.equal(h.ledger.db.prepare('SELECT COUNT(*) c FROM evidence WHERE evidence_type=?').get(kind).c, evBefore, 'no duplicate evidence was issued')
    assert.deepEqual(keptRows(h), [], 'every kept document was dropped in the transaction that committed its step (no residue to replay)'); h.close()
  })
}

test('R-50 issuer half: with the kept copy LOST (a crash before the controller recorded anything, or a pre-upgrade ledger) the issuer re-serves the envelope TOGETHER WITH ITS OWN document, so a fixed-subject document (the release receipt) is recorded within minutes — never after the evidence expires', async () => {
  const root = tmp('dh39-r50-'); let h = await rh({ root }); const a = api(h)
  await crashAfterAccept(h, 'issue_release_receipt')
  h.ledger.db.prepare("DELETE FROM meta WHERE key LIKE 'kept_doc:%'").run(); assert.deepEqual(keptRows(h), [])
  const r = await restart(h, root); h = r.h
  await h.drive({ until: () => ['released', 'stabilizing', 'verified_healthy'].includes(one(h, 'SELECT state FROM releases').state) || !!h.ledger.getSuspension(a), maxRounds: 600 })
  assert.ok(['released', 'stabilizing', 'verified_healthy'].includes(one(h, 'SELECT state FROM releases').state), one(h, 'SELECT state FROM releases').state)
  assert.ok(h.clock.now() - r.at < TTL / 2, `recorded ${Math.round((h.clock.now() - r.at) / 1000)} s after the restart (the old behaviour waited for the evidence TTL of ${TTL / 1000} s)`)
  assert.equal(r.asked.filter((x) => x === 'issue_release_receipt').length >= 1, true); assert.equal(h.ledger.db.prepare("SELECT COUNT(*) c FROM evidence WHERE evidence_type='release_receipt'").get().c, 1)
  assert.ok((await h.drive({ until: until(h, a, 'completed'), maxRounds: 1500 })).done && st(h, a) === 'completed'); h.close()
})

test('R-50 issuer half: an issued entry WITHOUT a stored document (written before R-50) fails closed (ISSUER.DUPLICATE_WITHOUT_DOCUMENT) — it is never served with a different document', async () => {
  const root = tmp('dh39-r50-'); let h = await rh({ root }); const a = api(h)
  await crashAfterAccept(h, 'issue_release_receipt')
  const row = one(h, "SELECT value FROM meta WHERE key LIKE 'kept_doc:release_receipt:%'"); assert.ok(row); h.ledger.db.prepare("DELETE FROM meta WHERE key LIKE 'kept_doc:%'").run()
  const r = await restart(h, root); h = r.h
  // erase the issuer's stored documents (what an entry from before R-50 looks like): the issuer store is the reader's own file under the harness root
  const { DatabaseSync } = await import('node:sqlite'); const { readdirSync } = await import('node:fs'); const path = (await import('node:path')).default
  const stores = readdirSync(h.dirs.issuer).filter((f) => /\.(sqlite|db)$/.test(f)).map((f) => path.join(h.dirs.issuer, f))
  let erased = 0; for (const f of stores) { const s = new DatabaseSync(f); try { erased += s.prepare('DELETE FROM issued_documents').run().changes } catch { /* not a store with documents */ } s.close() }
  assert.ok(erased >= 1, `the reader's stored document was erased (${stores.length} store files)`)
  const res = await h.delivery.verifier.handle('issue_release_receipt', { task_id: a, release_id: one(h, 'SELECT release_id FROM releases').release_id })
  assert.equal(res.ok, false); assert.equal(res.code, 'ISSUER.DUPLICATE_WITHOUT_DOCUMENT'); h.close()
})

test('R-50 adversarial: a kept document is NEVER resurrected when it is tampered with, linked to invalidated or consumed evidence, stale, expired, or presented as another kind', async () => {
  const root = tmp('dh39-r50-'); const h = await rh({ root }); const a = api(h)
  await crashAfterAccept(h, 'issue_release_receipt'); void a
  const [{ key, value }] = keptRows(h); const scope = key.replace(/^kept_doc:release_receipt:/, ''); const L = h.ledger; const pol = h.delivery.policy
  const put = (v = value) => L.setMeta(key, v); const ev = JSON.parse(value).evidence_id
  put(); assert.ok(readKept(L, pol, 'release_receipt', scope), 'positive control: the genuine kept document is usable'); put()
  // tampered document content (the signature and the digest no longer match)
  { const k = JSON.parse(value); k.issued.document.version = '9.9.9'; put(JSON.stringify(k)); assert.equal(readKept(L, pol, 'release_receipt', scope), null); assert.equal(L.meta(key), null, 'an unusable kept document is deleted') }
  // a document whose signature was replaced (a forged signer)
  { const k = JSON.parse(value); k.issued.document_signature.value = Buffer.alloc(64, 7).toString('base64'); put(JSON.stringify(k)); assert.equal(readKept(L, pol, 'release_receipt', scope), null) }
  // linked to a different (or no) evidence row
  { const k = JSON.parse(value); k.evidence_id = 'ev-release_receipt-does-not-exist'; put(JSON.stringify(k)); assert.equal(readKept(L, pol, 'release_receipt', scope), null) }
  // presented as another kind (domain separation)
  { put(); assert.equal(readKept(L, pol, 'production_verification', scope), null, 'a release receipt is not a production verification') }
  // invalidated evidence (the post-restore seal) is never revived
  { put(); L.db.prepare('UPDATE evidence SET invalidated_at=? WHERE evidence_id=?').run(L.now(), ev); assert.equal(readKept(L, pol, 'release_receipt', scope), null); L.db.prepare('UPDATE evidence SET invalidated_at=NULL WHERE evidence_id=?').run(ev) }
  // consumed evidence (a replay of something already spent) is never reused
  { put(); L.db.prepare("UPDATE evidence SET consumed_at=?, consumed_by='test' WHERE evidence_id=?").run(L.now(), ev); assert.equal(readKept(L, pol, 'release_receipt', scope), null); L.db.prepare('UPDATE evidence SET consumed_at=NULL, consumed_by=NULL WHERE evidence_id=?').run(ev) }
  // stale by AGE alone: the evidence is still unexpired (TTL 1 h) but the document is older than the (here tiny) maximum age
  { put(); h.clock.advance(2_000); assert.ok(readKept(L, pol, 'release_receipt', scope, { maxAgeMs: 60_000 }), 'inside its age bound it is usable'); put(); assert.equal(readKept(L, pol, 'release_receipt', scope, { maxAgeMs: 1_000 }), null, 'older than the age bound'); assert.equal(L.meta(key), null) }
  // expired evidence
  { put(); h.clock.advance(KEPT_DOCUMENT_MAX_AGE_MS + 1); assert.equal(readKept(L, pol, 'release_receipt', scope), null, 'expired') }
  assert.equal(keptKey('release_receipt', scope), key); h.close()
})

test('R-50 recovery paths: a crash right after the recovery ADMISSION or the recovery RECEIPT is accepted keeps the document; the restart uses it and the V3 rollback completes without a second admission / receipt', async () => {
  for (const [op, kind] of [['issue_recovery_admission', 'recovery_admission'], ['issue_recovery_receipt', 'recovery_receipt']]) {
    const root = tmp('dh39-r50-'); const prod = { deployPlan: ['smoke_fail'], autoRollbackEnabled: false }; let h = await rh({ root, prod }); const a = api(h)
    await crashAfterAccept(h, op)
    assert.equal(keptRows(h).filter((r) => r.key.startsWith(`kept_doc:${kind}:`)).length, 1, `${kind} kept atomically`)
    const evBefore = h.ledger.db.prepare('SELECT COUNT(*) c FROM evidence WHERE evidence_type=?').get(kind).c
    const r = await restart(h, root, prod); h = r.h
    await h.drive({ until: () => !!h.ledger.db.prepare("SELECT 1 FROM production_recoveries WHERE strategy='dispatch_rollback' AND state='succeeded'").get() || !!h.ledger.getSuspension(a) || st(h, a) === 'blocked', maxRounds: 1500 })
    assert.equal(h.ledger.db.prepare("SELECT state FROM production_recoveries WHERE strategy='dispatch_rollback'").get().state, 'succeeded', `${kind}: the rollback recovery completed`)
    assert.equal(r.asked.filter((x) => x === op).length, 0, `${kind}: the issuer was not asked again`); assert.equal(h.ledger.db.prepare('SELECT COUNT(*) c FROM evidence WHERE evidence_type=?').get(kind).c, evBefore)
    assert.equal(keptRows(h).filter((x) => x.key.startsWith(`kept_doc:${kind}:`)).length, 0, `${kind}: dropped when its step committed`); h.close()
  }
})

test('R-50 accept(): the kept bundle is written ONLY together with a successful acceptance (a refused envelope leaves nothing), and the same evidence is accepted once', async () => {
  const h = await rh(); const a = api(h); void a
  const real = h.delivery.verifier.handle.bind(h.delivery.verifier)
  h.delivery.verifier.handle = async (op, p) => { const r = await real(op, p); if (op === 'issue_merge_receipt' && r.ok) { r.envelope = { ...r.envelope, payload: { ...r.envelope.payload, nonce: 'n-tampered' } } } return r } // the envelope no longer verifies
  await h.drive({ until: () => false, maxRounds: 700 })
  assert.equal(keptRows(h).filter((r) => r.key.startsWith('kept_doc:merge_receipt:')).length, 0, 'a refused acceptance keeps nothing'); assert.equal(h.ledger.db.prepare("SELECT COUNT(*) c FROM evidence WHERE evidence_type='merge_receipt'").get().c, 0); h.close()
})
