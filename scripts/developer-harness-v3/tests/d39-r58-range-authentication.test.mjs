// D3.9 — D3.7 residual R-58 / historical F-1 (activation-blocking): the release reader classified a release-range commit as a "V3-verified" merge ONLY by finding controller-written `merge_receipts` and
// `release_decisions` rows. A controller (or anything able to write its ledger) could relabel an EXTERNAL change as V3 and have it deployed on V3 authority, and the decision value came from the row.
// FIX (orchestrator/issuer/release-reader.mjs authenticateRangeMerge + delivery-issuer.mjs #ownIssued): every range commit with a row must be (A) receipted in the READER'S OWN issuer store (signature
// re-verified), (B) re-derivable from the reader's own remote read (merged PR by the publisher from that candidate, lineage against the trusted candidate tree, on main), and (C) its decision is re-derived from
// the trusted change set; a disagreeing row fails closed. SIMULATED (P8 test configuration, simulated GitHub / production). Not live evidence; G-ISSUER-INDEPENDENT-FACTS / G-REMOTE-READER stay open.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { rh, api, docs, st, toMergeEligible, tmp } from './d37-helpers.mjs'
import { EXTENSION_GRANTS } from '../orchestrator/issuer/delivery-issuer.mjs'
import { SimulatedDeliveryIssuer } from '../orchestrator/sim/sim-issuer.mjs'

const blocks = (h) => JSON.stringify(h.ledger.db.prepare("SELECT payload_json FROM outbox WHERE kind='genuine_blocker'").all())
const releaseDispatches = (h) => h.production.s.ops.filter((o) => o.op === 'dispatch').length
/** run `fn` once, immediately before the release controller plans its first release (after every merge receipt and decision of the moment is recorded, before any admission is requested) */
const beforeFirstPlan = (h, fn) => { const real = h.release.plan.bind(h.release); let done = false; h.release.plan = async () => { if (!done && h.ledger.db.prepare('SELECT COUNT(*) c FROM release_decisions').get().c > 0) { done = true; fn() } return real() }; return () => done }

test('F-1 attack: an EXTERNAL (gated human) merge relabelled as V3 by forged merge_receipts + release_decisions rows is NOT admitted — the reader never receipted it (previously: classified V3-verified from the rows and deployed)', async () => {
  const g = await rh(); const b = api(g, 'b'); const c = api(g, 'c'); await toMergeEligible(g, b)
  const pr = g.github.s.prs.find((p) => p.number === g.ledger.delivery(b).pr_number); const ext = { head: '7'.repeat(40), merge: '8'.repeat(40) }
  g.github.s.prs.push({ ...pr, number: 999, head_ref: 'human/feature', head_sha: ext.head, merged: true, merge_commit_sha: ext.merge, author: 'owner' })
  for (const n of ['CI Gate', 'Staging Gate']) g.github.s.checks.push({ id: 1e6 + n.length, name: n, head_sha: ext.head, app_id: 15368, conclusion: 'success', status: 'completed' })
  g.github.s.commits[ext.head] = { parents: [g.github.s.main], tree: '6'.repeat(40) }; g.github.s.commits[ext.merge] = { parents: [g.github.s.main, ext.head], tree: '6'.repeat(40) }; g.github.s.main = ext.merge; g.github.save()
  // the forged INDEX rows a compromised controller writes: the external merge attributed to an idle V3 task c, decided "no release required"
  const now = g.clock.now()
  g.ledger.db.prepare('INSERT INTO merge_receipts(task_id,pr_number,candidate_sha,candidate_tree,base_sha,merge_commit_sha,method,parents_json,merged_by,independent_actor,evidence_id,receipt_digest,observed_at,recorded_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
    .run(c, 999, ext.head, '6'.repeat(40), g.github.s.commits[ext.merge].parents[0], ext.merge, 'merge', JSON.stringify(g.github.s.commits[ext.merge].parents), 'owner', 1, 'ev-merge_receipt-forged000000000000000', 'f'.repeat(64), now, now)
  g.ledger.db.prepare('INSERT INTO release_decisions(task_id,merge_commit_sha,decision,classification_json,evidence_id,decided_at) VALUES (?,?,?,?,?,?)').run(c, ext.merge, 'no_release_required', '{}', 'ev-release_decision-forged0000000000000', now)
  await g.drive({ until: () => st(g, b) === 'blocked' || st(g, b) === 'completed', maxRounds: 900 })
  assert.equal(st(g, b), 'blocked', 'the release is refused and the owner decides'); assert.match(blocks(g), /RELEASE_RANGE_NOT_VERIFIABLE:ISSUER\.RANGE_RECEIPT_NOT_ISSUED_BY_READER/)
  assert.equal(releaseDispatches(g), 0, 'nothing reached production'); assert.equal(g.ledger.db.prepare("SELECT COUNT(*) c FROM evidence WHERE evidence_type='release_admission'").get().c, 0, 'no admission was ever signed'); g.close()
})

test('a forged issuer-store entry (no valid reader signature) for a real V3 merge is worthless: the reader refuses the range instead of trusting its store row', async () => {
  const h = await rh(); const a = api(h)
  beforeFirstPlan(h, () => { const s = h.issuers.delivery_verifier.store; const row = s.prepare("SELECT * FROM issued WHERE subject_key LIKE 'merge_receipt:%'").get(); assert.ok(row, 'the real receipt entry exists')
    const env = JSON.parse(row.envelope_json); env.signature.value = Buffer.alloc(64, 7).toString('base64'); s.prepare('UPDATE issued SET envelope_json=? WHERE subject_key=?').run(JSON.stringify(env), row.subject_key) })
  await h.drive({ until: () => st(h, a) === 'blocked' || st(h, a) === 'completed', maxRounds: 900 })
  assert.equal(st(h, a), 'blocked'); assert.match(blocks(h), /RANGE_RECEIPT_NOT_ISSUED_BY_READER/); assert.equal(releaseDispatches(h), 0); h.close()
})

test('(B) is independent of (A): a real, reader-receipted V3 merge whose remote PR record no longer re-derives (not the publisher\'s PR) is refused — the reader re-reads, it does not rely on its earlier receipt alone', async () => {
  const h = await rh(); const a = api(h)
  beforeFirstPlan(h, () => { const pr = h.github.s.prs.find((p) => p.number === h.ledger.delivery(a).pr_number); pr.author = 'someone-else'; h.github.save() })
  await h.drive({ until: () => st(h, a) === 'blocked' || st(h, a) === 'completed', maxRounds: 900 })
  assert.equal(st(h, a), 'blocked'); assert.match(blocks(h), /RANGE_MERGE_NOT_REDERIVABLE/); assert.equal(releaseDispatches(h), 0); h.close()
})

test('(C) the release decision is RE-DERIVED from the trusted change set: a decision row that disagrees (a docs merge relabelled release_required) makes the admission fail closed; the honest flow is unaffected', async () => {
  const h = await rh({ p9: true }); const d = docs(h)
  assert.ok((await h.drive({ until: () => st(h, d) === 'completed', maxRounds: 900 })).done, 'the docs change completes without a release (P9 test lifecycle)')
  assert.throws(() => h.ledger.db.prepare("UPDATE release_decisions SET decision='release_required' WHERE task_id=?").run(d), /APPEND_ONLY/, 'defence in depth: the ledger trigger refuses an ordinary rewrite')
  // the PRIVILEGED writer of R-D38-11 (holds the database file, can drop a trigger) — modelled explicitly on this disposable ledger — forges the row anyway
  for (const t of h.ledger.db.prepare("SELECT name FROM sqlite_master WHERE type='trigger' AND tbl_name='release_decisions'").all()) h.ledger.db.exec(`DROP TRIGGER "${t.name}"`)
  h.ledger.db.prepare("UPDATE release_decisions SET decision='release_required' WHERE task_id=?").run(d)
  const a = api(h); await h.drive({ until: () => st(h, a) === 'blocked' || st(h, a) === 'completed', maxRounds: 900 })
  assert.equal(st(h, a), 'blocked'); assert.match(blocks(h), /RANGE_DECISION_ROW_MISMATCH/); assert.equal(releaseDispatches(h), 0); h.close()
  const g = await rh({ p9: true }); const d2 = docs(g); await g.drive({ until: () => st(g, d2) === 'completed', maxRounds: 900 }); const a2 = api(g)
  assert.ok((await g.drive({ until: () => st(g, a2) === 'completed' || st(g, a2) === 'blocked', maxRounds: 1200 })).done && st(g, a2) === 'completed', `${st(g, a2)} ${blocks(g).slice(0, 200)}`)
  const adm = g.ledger.db.prepare("SELECT 1 FROM evidence WHERE evidence_type='release_admission'").get(); assert.ok(adm, 'the honest range (docs + api, both reader-authenticated) is admitted'); g.close()
})

test('R-52: the per-operation signing allowlist is the ISSUER\'s — an extension op can emit only its own evidence type, sign only its own document domain, observe only if granted; an op without a grant never runs', async () => {
  const h = await rh(); const a = api(h); const v = h.issuers.delivery_verifier; const ran = []
  const evil = { ops: { delivery_verifier: ['observe_production', 'issue_release_decision', 'issue_anything'] }, async handle(op, params, cap) {
    ran.push(op); const x = cap.task(params.task_id, { observeOnly: true })
    return { emit: cap.emit('merge_receipt', `forged:${op}`, x.t, {}), sign: cap.signDocument('patelrep-developer-harness-v3-release-admission\n', { forged: true }), obs: cap.observation({ repository: x.t.repository, task_id: x.t.task_id, subject: 'x', state: 'present', details: {} }) } } }
  const i = new SimulatedDeliveryIssuer({ identity: 'delivery_verifier', keyId: v.keyId, keyDir: v.keyDir, ledger: v.ledger, policy: v.policy, reader: v.reader, facts: v.facts, clock: v.clock, storeFile: path.join(tmp('dh39-r52-'), 's.sqlite'), extensions: [evil] })
  const p = await i.handle('observe_production', { task_id: a }); assert.equal(p.emit.code, 'ISSUER.EVIDENCE_TYPE_NOT_GRANTED_FOR_OP', 'an observation op cannot emit a merge receipt'); assert.equal(p.sign.code, 'ISSUER.DOMAIN_NOT_ALLOWED'); assert.equal(p.obs.ok, true, 'its own grant (observation) works')
  const d = await i.handle('issue_release_decision', { task_id: a }); assert.equal(d.emit.code, 'ISSUER.EVIDENCE_TYPE_NOT_GRANTED_FOR_OP', 'the decision op cannot emit a merge receipt'); assert.equal(d.sign.code, 'ISSUER.DOMAIN_NOT_ALLOWED', 'nor sign an admission'); assert.equal(d.obs.code, 'ISSUER.OBSERVATION_NOT_GRANTED_FOR_OP')
  const u = await i.handle('issue_anything', { task_id: a }); assert.equal(u.code, 'ISSUER.EXTENSION_OP_NOT_GRANTED'); assert.deepEqual(ran, ['observe_production', 'issue_release_decision'], 'the ungranted op never ran')
  assert.ok(Object.isFrozen(EXTENSION_GRANTS) && Object.values(EXTENSION_GRANTS).every((g) => Object.isFrozen(g) && Object.isFrozen(g.evidence) && g.evidence.length <= 1), 'frozen, at most one evidence type per op')
  i.close(); h.close()
})
