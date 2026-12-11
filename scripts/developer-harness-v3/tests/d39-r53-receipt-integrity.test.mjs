// D3.9 — D3.7 residual R-53: receipt-to-task and release-member integrity. `merge_receipts.evidence_id` has no foreign key and `release_tasks` pairs a task id with a merge commit that only has to exist in
// `merge_receipts`, so a CONTROLLER-WRITTEN row could stand in for independently authenticated evidence (a receipt of another task / candidate, a missing evidence row, a member paired with a foreign merge).
// Now: (reader) the release decision, the release anchor and EVERY listed member require the reader's OWN issuance record; (controller) a receipt row must link to its task's accepted, reader-signed receipt
// evidence (receipt-linkage.mjs) before it is planned, decided or completed through a release, and every release member must pair with its own merge. SIMULATED: P8 test configuration.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { verifyReceiptLinkage, verifyReleaseMembers } from '../orchestrator/release/receipt-linkage.mjs'
import { rh, api, st, stopped, prodDispatches } from './d37-helpers.mjs'

const one = (h, sql, ...a) => h.ledger.db.prepare(sql).get(...a)
const blocks = (h) => JSON.stringify(h.ledger.db.prepare("SELECT payload_json FROM outbox WHERE kind='genuine_blocker'").all())
const receiptOf = (h, id) => one(h, 'SELECT * FROM merge_receipts WHERE task_id=?', id)
const unappend = (h) => { for (const t of ['merge_receipts_append_only_u', 'release_tasks_append_only_u']) h.ledger.db.exec(`DROP TRIGGER IF EXISTS ${t}`) } // test-only: model a writer that is not bound by the ledger's own triggers

/** Drive ONLY engine + delivery + merge (never the release controller) until every task is merged: receipts exist, no release decision has been taken. */
async function mergedOnly(h, ids, max = 1500) {
  for (let i = 0; i < max && !ids.every((x) => st(h, x) === 'merged'); i += 1) { const a = await h.engine.tick(); const b = await h.delivery.tick(); const c = await h.merge.tick(); if (!a.progressed && !b.progressed && !c.progressed) h.clock.advance(5 * 60_000) }
  assert.ok(ids.every((x) => st(h, x) === 'merged'), ids.map((x) => st(h, x)).join(','))
}
/** Two merged + decided tasks (c earlier, b later) and a release planned by the REAL plan(); with `staleView` the planner does not see c (the stale listing: only b). Returns the planned release row. */
async function planned(h, { staleView = false } = {}) {
  const c = api(h, 'c'); const b = api(h, 'b'); const realPlan = h.release.plan.bind(h.release); h.release.plan = async () => null
  assert.ok((await h.drive({ until: () => st(h, c) === 'merged' && st(h, b) === 'merged' && one(h, 'SELECT COUNT(*) n FROM release_decisions').n === 2, maxRounds: 1500 })).done, `c=${st(h, c)} b=${st(h, b)}`)
  const realInputs = h.release.planInputs.bind(h.release); if (staleView) h.release.planInputs = () => { const i = realInputs(); return { ...i, receipts: i.receipts.filter((r) => r.task_id !== c) } }
  h.release.plan = realPlan; await h.release.plan(); h.release.planInputs = realInputs; h.release.plan = async () => null
  const rel = one(h, "SELECT * FROM releases WHERE state='planned'"); assert.ok(rel, 'a release is planned'); return { c, b, rel, realPlan }
}
const forgeStoreEntry = (h, taskId) => { const s = h.issuers.delivery_verifier.store; const row = s.prepare('SELECT * FROM issued WHERE subject_key LIKE ?').get(`merge_receipt:${taskId}:%`); const env = JSON.parse(row.envelope_json); env.signature.value = Buffer.alloc(64, 7).toString('base64'); s.prepare('UPDATE issued SET envelope_json=? WHERE subject_key=?').run(JSON.stringify(env), row.subject_key) }

test('R-53 linkage: a receipt row links to ITS task\'s accepted, reader-signed evidence — missing, foreign, unsigned, wrong-digest, wrong-candidate and stale rows are refused; a post-restore invalidated evidence row still links (a merge is final)', async () => {
  const h = await rh(); const a = api(h, 'a'); const b = api(h, 'b'); await mergedOnly(h, [a, b]); const L = h.ledger; const pol = h.delivery.policy; const ra = receiptOf(h, a); const rb = receiptOf(h, b)
  assert.deepEqual(verifyReceiptLinkage(L, pol, ra, { currentHead: L.getTask(a).head_sha }), { ok: true }, 'positive control')
  assert.equal(verifyReceiptLinkage(L, pol, { ...ra, evidence_id: 'ev-does-not-exist' }).code, 'RECEIPT.EVIDENCE_MISSING', 'missing evidence')
  assert.equal(verifyReceiptLinkage(L, pol, { ...ra, evidence_id: rb.evidence_id }).code, 'RECEIPT.EVIDENCE_FOR_ANOTHER_TASK', 'another task\'s receipt evidence')
  assert.equal(verifyReceiptLinkage(L, pol, { ...ra, receipt_digest: 'f'.repeat(64) }).code, 'RECEIPT.DOCUMENT_LINK_MISMATCH', 'a document the evidence does not name')
  assert.equal(verifyReceiptLinkage(L, pol, { ...ra, candidate_sha: 'e'.repeat(40) }).code, 'RECEIPT.WRONG_CANDIDATE', 'wrong candidate identity')
  assert.equal(verifyReceiptLinkage(L, pol, ra, { currentHead: 'd'.repeat(40) }).code, 'RECEIPT.STALE_CANDIDATE', 'a receipt of an older candidate is not the current head\'s')
  assert.equal(verifyReceiptLinkage(L, pol, null).code, 'RECEIPT.NO_EVIDENCE_ID')
  // not signed by the reader (the evidence envelope was altered after acceptance)
  L.db.exec('DROP TRIGGER evidence_envelope_immutable'); const row = one(h, 'SELECT envelope_json FROM evidence WHERE evidence_id=?', ra.evidence_id); const env = JSON.parse(row.envelope_json); env.signature.value = Buffer.alloc(64, 9).toString('base64')
  L.db.prepare('UPDATE evidence SET envelope_json=? WHERE evidence_id=?').run(JSON.stringify(env), ra.evidence_id); assert.equal(verifyReceiptLinkage(L, pol, ra).code, 'RECEIPT.EVIDENCE_BAD_SIGNATURE')
  L.db.prepare('UPDATE evidence SET envelope_json=? WHERE evidence_id=?').run(row.envelope_json, ra.evidence_id); assert.equal(verifyReceiptLinkage(L, pol, ra).ok, true, 'restored')
  // the post-restore seal invalidates unconsumed evidence; the merge stays final, so the link must still hold (and nothing resurrects: the receipt is not a new authority)
  L.db.prepare('UPDATE evidence SET invalidated_at=? WHERE evidence_id=?').run(L.now(), ra.evidence_id); assert.equal(verifyReceiptLinkage(L, pol, ra).ok, true, 'invalidated evidence still links a FINAL merge'); h.close()
})

test('R-53 members: every release_tasks row must pair a task with ITS OWN merge commit; a member paired with another task\'s merge is refused', async () => {
  const h = await rh(); const a = api(h, 'a'); const b = api(h, 'b'); await mergedOnly(h, [a, b]); const L = h.ledger; const pol = h.delivery.policy
  L.db.prepare("INSERT INTO releases(release_id,kind,target_sha,anchor_task_id,previous_sha,previous_version,request_id,plan_digest,state,created_at,updated_at) VALUES ('rel-t','release',?,?,?,?,?,?,'planned',1,1)").run(receiptOf(h, b).merge_commit_sha, b, 'p', 'v', 'v3-rel-aaaaaaaaaaaaaaaaaaaaaaaa', 'x')
  L.db.prepare('INSERT INTO release_tasks(release_id,task_id,merge_commit_sha) VALUES (?,?,?)').run('rel-t', b, receiptOf(h, b).merge_commit_sha); assert.deepEqual(verifyReleaseMembers(L, pol, 'rel-t'), { ok: true })
  L.db.prepare('INSERT INTO release_tasks(release_id,task_id,merge_commit_sha) VALUES (?,?,?)').run('rel-t', a, receiptOf(h, b).merge_commit_sha) // task a paired with b's merge
  const m = verifyReleaseMembers(L, pol, 'rel-t'); assert.equal(m.ok, false); assert.equal(m.code, 'RECEIPT.MEMBER_COMMIT_NOT_THIS_TASKS'); assert.equal(m.task_id, a); h.close()
})

test('R-53 reader: the release DECISION is issued only for a merge the reader itself receipted — a receipt row backed by a forged / absent issuer-store entry is refused (RECEIPT_NOT_ISSUED_BY_READER)', async () => {
  const h = await rh(); const a = api(h); await mergedOnly(h, [a])
  const ok = await h.delivery.verifier.handle('issue_release_decision', { task_id: a }); assert.equal(ok.ok, true, 'positive control: the genuine receipt gets a decision'); h.close()
  const g = await rh(); const x = api(g); await mergedOnly(g, [x]); forgeStoreEntry(g, x)
  const bad = await g.delivery.verifier.handle('issue_release_decision', { task_id: x }); assert.equal(bad.ok, false); assert.equal(bad.code, 'ISSUER.RECEIPT_NOT_ISSUED_BY_READER'); g.close()
})

test('R-53 reader: a release ADMISSION refuses a listed member that is paired with another task\'s merge, or whose merge the reader never receipted, or an anchor it never receipted', async () => {
  // (1) a member paired with ANOTHER task's merge (the plan listed only b; c is forged in with b's merge commit)
  const h = await rh(); const { c, b, rel } = await planned(h, { staleView: true }); const rb = receiptOf(h, b); h.clock.advance(3_600_000) // main's own CI (a push run) reports after its simulated duration
  assert.equal(one(h, 'SELECT COUNT(*) n FROM release_tasks WHERE release_id=?', rel.release_id).n, 1)
  assert.equal((await h.delivery.verifier.handle('issue_release_admission', { task_id: b, release_id: rel.release_id })).code, 'ISSUER.RELEASE_TASKS_INCOMPLETE', 'control: without the forged member the stale listing is simply incomplete (F-2)')
  h.ledger.db.prepare('INSERT INTO release_tasks(release_id,task_id,merge_commit_sha) VALUES (?,?,?)').run(rel.release_id, c, rb.merge_commit_sha)
  const r = await h.delivery.verifier.handle('issue_release_admission', { task_id: b, release_id: rel.release_id }); assert.equal(r.ok, false); assert.equal(r.code, 'ISSUER.RELEASE_MEMBER_NOT_AUTHENTICATED'); h.close()
  // (2) a listed member whose merge the reader did not receipt itself (forged store entry)
  const g = await rh(); const p2 = await planned(g); g.clock.advance(3_600_000)
  const ok = await g.delivery.verifier.handle('issue_release_admission', { task_id: p2.b, release_id: p2.rel.release_id }); assert.equal(ok.ok, true, `positive control: the honest complete listing is admitted (${ok.code})`)
  forgeStoreEntry(g, p2.c)
  const r2 = await g.delivery.verifier.handle('issue_release_admission', { task_id: p2.b, release_id: p2.rel.release_id }); assert.equal(r2.ok, false); assert.equal(r2.code, 'ISSUER.RELEASE_MEMBER_NOT_AUTHENTICATED'); g.close()
  // (3) the anchor's own receipt is not the reader's
  const k = await rh(); const p3 = await planned(k); k.clock.advance(3_600_000); forgeStoreEntry(k, p3.b)
  const r3 = await k.delivery.verifier.handle('issue_release_admission', { task_id: p3.b, release_id: p3.rel.release_id }); assert.equal(r3.ok, false); assert.equal(r3.code, 'ISSUER.TARGET_RECEIPT_NOT_ISSUED_BY_READER'); k.close()
})

test('R-53 controller (decision): a receipt row whose evidence link is broken is NEVER acted on — the task is terminally suspended RELEASE_RECEIPT_LINKAGE_BROKEN and no decision, release or dispatch follows', async () => {
  const h = await rh(); const a = api(h); await mergedOnly(h, [a]); unappend(h); h.ledger.db.prepare('UPDATE merge_receipts SET evidence_id=? WHERE task_id=?').run('ev-forged-missing', a)
  await h.drive({ until: () => !!h.ledger.getSuspension(a) || st(h, a) === 'completed', maxRounds: 200 })
  const s = h.ledger.getSuspension(a); assert.equal(s?.cause, 'RELEASE_RECEIPT_LINKAGE_BROKEN'); assert.match(JSON.stringify(s), /RECEIPT\.EVIDENCE_MISSING/); assert.equal(one(h, 'SELECT COUNT(*) c FROM release_decisions').c, 0); assert.equal(one(h, 'SELECT COUNT(*) c FROM releases').c, 0); assert.equal(prodDispatches(h, 'production-release.yml').length, 0); h.close()
})

test('R-53 controller (planning): a decided task whose receipt row later loses its evidence link is excluded from the plan and owner-blocked with the linkage reason; nothing is dispatched', async () => {
  const h = await rh(); const a = api(h, 'a'); const b = api(h, 'b'); const realPlan = h.release.plan.bind(h.release); h.release.plan = async () => null
  assert.ok((await h.drive({ until: () => st(h, a) === 'merged' && st(h, b) === 'merged' && one(h, 'SELECT COUNT(*) n FROM release_decisions').n === 2, maxRounds: 1500 })).done)
  unappend(h); h.ledger.db.prepare('UPDATE merge_receipts SET evidence_id=? WHERE task_id=?').run('ev-forged-missing', a); h.release.plan = realPlan
  await h.drive({ until: () => st(h, a) === 'blocked' || stopped(h, a), maxRounds: 900 }); assert.equal(st(h, a), 'blocked'); assert.match(blocks(h), /RELEASE_RANGE_NOT_VERIFIABLE:RECEIPT\.EVIDENCE_MISSING/)
  assert.equal(prodDispatches(h, 'production-release.yml').length, 0, 'no release is dispatched on the strength of an unlinked receipt'); h.close()
})

test('R-53 controller (release members): a release listing that pairs a task with another task\'s merge is REFUSED before any admission or dispatch (RELEASE_MEMBER_RECEIPT_MISMATCH)', async () => {
  const h = await rh(); const { c, b, rel, realPlan } = await planned(h, { staleView: true }); const rb = receiptOf(h, b)
  h.ledger.db.prepare('INSERT INTO release_tasks(release_id,task_id,merge_commit_sha) VALUES (?,?,?)').run(rel.release_id, c, rb.merge_commit_sha) // forged pairing: c with b's merge
  h.release.plan = realPlan; await h.drive({ until: () => one(h, 'SELECT state FROM releases').state === 'refused' || prodDispatches(h, 'production-release.yml').length > 0, maxRounds: 200 })
  assert.equal(one(h, 'SELECT state FROM releases').state, 'refused'); assert.match(blocks(h), /RELEASE_MEMBER_RECEIPT_MISMATCH:RECEIPT\.MEMBER_COMMIT_NOT_THIS_TASKS/); assert.equal(prodDispatches(h, 'production-release.yml').length, 0)
  assert.equal(one(h, "SELECT COUNT(*) n FROM evidence WHERE evidence_type='release_admission'").n, 0, 'no admission was even requested'); h.close()
})

test('R-53 controller (completion): a task is never completed through a release that does not list ITS OWN merge — completeTask refuses, records, and owner-blocks it once', async () => {
  const h = await rh(); const c = api(h, 'c'); const b = api(h, 'b'); const realPlan = h.release.plan.bind(h.release); h.release.plan = async () => null
  assert.ok((await h.drive({ until: () => st(h, c) === 'merged' && st(h, b) === 'merged' && one(h, 'SELECT COUNT(*) n FROM release_decisions').n === 2, maxRounds: 1500 })).done)
  const realInputs = h.release.planInputs.bind(h.release); h.release.planInputs = () => { const i = realInputs(); return { ...i, receipts: i.receipts.filter((r) => r.task_id !== c) } } // a plan that lists only b
  h.release.plan = realPlan; await h.release.plan(); h.release.planInputs = realInputs; const rel = one(h, "SELECT * FROM releases WHERE state='planned'")
  assert.equal(one(h, 'SELECT COUNT(*) n FROM release_tasks WHERE release_id=? AND task_id=?', rel.release_id, c).n, 0, 'c is NOT a member of this release')
  // D3.9-R2 closeout (M117, doc 72): the CONTROLLER must refuse by returning false — never by letting the completion reach the database, whose no_false_completion trigger (LEDGER.COMPLETION_WITHOUT_VERIFIED_OUTCOME) is the independent backstop for THIS shape (no membership at all)
  const complete = (x) => { try { return h.release.completeTask(rel, x, 'digest') } catch (e) { return assert.fail(`the controller did not refuse (the database trigger did: ${String(e?.message).slice(0, 80)})`) } }
  assert.equal(complete(c), false, 'c cannot be completed through a release that does not list its merge'); assert.equal(st(h, c), 'blocked'); assert.match(blocks(h), /RELEASE_MEMBER_RECEIPT_MISMATCH/)
  assert.equal(one(h, "SELECT COUNT(*) n FROM recovery_history WHERE kind='release_member_unverified'").n, 1); assert.equal(complete(c), false); assert.equal(one(h, "SELECT COUNT(*) n FROM recovery_history WHERE kind='release_member_unverified'").n, 1, 'recorded once'); h.close()
})

test('R-53 completion (closeout C2): AFTER the release was planned and listed, a task paired with a wrong merge commit or a broken receipt is never completed — task identity, merge SHA, membership and receipt linkage are re-verified at completion even though the database trigger would PERMIT the completion (the release is verified healthy and lists the task)', async () => {
  const h = await rh(); const ids = ['c', 'b', 'd', 'e'].map((n) => api(h, n)); const [c, b, d, e] = ids; const realPlan = h.release.plan.bind(h.release); h.release.plan = async () => null
  assert.ok((await h.drive({ until: () => ids.every((x) => st(h, x) === 'merged') && one(h, 'SELECT COUNT(*) n FROM release_decisions').n === 4, maxRounds: 3000 })).done, ids.map((x) => st(h, x)).join(','))
  h.release.plan = realPlan; await h.release.plan(); h.release.plan = async () => null; const rel = one(h, "SELECT * FROM releases WHERE state='planned'"); assert.ok(rel); assert.equal(one(h, 'SELECT COUNT(*) n FROM release_tasks WHERE release_id=?', rel.release_id).n, 4, 'all four are listed members')
  unappend(h); h.ledger.db.prepare("UPDATE releases SET state='verified_healthy' WHERE release_id=?").run(rel.release_id) // the release is verified healthy: the trigger permits a completion of ANY member — only the controller\'s own re-verification can refuse a wrongly paired one
  const complete = (x) => { try { return h.release.completeTask(rel, x, 'digest') } catch (err) { return assert.fail(`the controller did not refuse (the database trigger did: ${String(err?.message).slice(0, 80)})`) } }
  const mb = receiptOf(h, b).merge_commit_sha; const refused = (x, re) => { assert.equal(complete(x), false, `${x} must not complete`); assert.equal(st(h, x), 'blocked'); assert.match(blocks(h), re); assert.equal(one(h, "SELECT COUNT(*) n FROM recovery_history WHERE kind='release_member_unverified' AND task_id=?", x).n, 1, 'recorded once') }
  // (1) the member row pairs c with ANOTHER task's merge commit (SHA mismatch between the listing and the task's own receipt)
  h.ledger.db.prepare('UPDATE release_tasks SET merge_commit_sha=? WHERE release_id=? AND task_id=?').run(mb, rel.release_id, c); refused(c, /RELEASE_MEMBER_RECEIPT_MISMATCH:RECEIPT\.MEMBER_COMMIT_NOT_THIS_TASKS/)
  // (2) b's receipt row loses its evidence link (receipt linkage; a foreign evidence id is impossible by the UNIQUE constraint on merge_receipts.evidence_id — asserted)
  assert.throws(() => h.ledger.db.prepare('UPDATE merge_receipts SET evidence_id=? WHERE task_id=?').run(receiptOf(h, c).evidence_id, b), /UNIQUE constraint failed: merge_receipts\.evidence_id/)
  h.ledger.db.prepare('UPDATE merge_receipts SET evidence_id=? WHERE task_id=?').run('ev-forged-missing', b); assert.equal(verifyReceiptLinkage(h.ledger, h.delivery.policy, receiptOf(h, b)).code, 'RECEIPT.EVIDENCE_MISSING'); refused(b, /RELEASE_MEMBER_RECEIPT_MISMATCH:RECEIPT\.EVIDENCE_MISSING/)
  // (3) rewriting the member row AND the receipt row consistently to another merge commit is refused by the ledger's own constraints (merge_receipts.merge_commit_sha UNIQUE; release_tasks -> merge_receipts FOREIGN KEY): the shape is not constructible
  const other = 'f'.repeat(40); assert.throws(() => h.ledger.db.prepare('UPDATE merge_receipts SET merge_commit_sha=? WHERE task_id=?').run(mb, d), /UNIQUE constraint failed: merge_receipts\.merge_commit_sha/)
  assert.throws(() => h.ledger.db.prepare('UPDATE merge_receipts SET merge_commit_sha=? WHERE task_id=?').run(other, d), /FOREIGN KEY constraint failed/, 'the listing still references the real merge commit')
  // and the reader-signed evidence link independently refuses a receipt row that names a merge the evidence does not (the check the completion relies on when the rows agree)
  const forged = verifyReceiptLinkage(h.ledger, h.delivery.policy, { ...receiptOf(h, d), merge_commit_sha: other }); assert.equal(forged.ok, false); assert.match(forged.code, /^RECEIPT\.(MERGE_COMMIT_NOT_BOUND|EVIDENCE_PAYLOAD_MISMATCH|DOCUMENT_LINK_MISMATCH|DOCUMENT_UNAVAILABLE)$/)
  assert.equal(one(h, "SELECT COUNT(*) n FROM tasks WHERE state='completed'").n, 0, 'nothing completed'); assert.equal(one(h, "SELECT COUNT(*) n FROM outbox WHERE kind='completion'").n, 0, 'no completion was announced')
  // control: an UNTAMPERED member of the very same release completes (the refusals above are caused by the pairing, not by the release or the harness)
  assert.equal(complete(e), true); assert.equal(st(h, e), 'completed'); h.close()
})

test('R-53 golden path: honest receipts, decisions and releases are unaffected (two tasks, one coherent release, both complete)', async () => {
  const h = await rh(); const a = api(h, 'a'); const b = api(h, 'b')
  const r = await h.drive({ until: () => (st(h, a) === 'completed' && st(h, b) === 'completed') || stopped(h, a) || stopped(h, b), maxRounds: 2500 }); assert.ok(r.done && st(h, a) === 'completed' && st(h, b) === 'completed', `${st(h, a)} ${st(h, b)}`)
  assert.equal(one(h, "SELECT COUNT(*) n FROM meta WHERE key LIKE 'release_member_unverified:%'").n, 0); h.close()
})
