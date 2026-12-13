// D3.9-R A9 — release liveness and receipt integrity (REL-1..REL-9, SEC-11, SEC-14), all SIMULATED. Unknown never releases production ownership; a never-sent intent never holds it forever; the reader's
// merge order survives long histories; the receipt row's merge commit is bound to the reader-signed document; the fence's validity is the reader's own admission.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { releaseRange } from '../orchestrator/release/merge-lineage.mjs'
import { RELEASE_READER_EXTENSION, createReleaseReaderExtension } from '../orchestrator/issuer/release-reader.mjs'
import { ReleaseController } from '../orchestrator/release/release-controller.mjs'
import { verifyReceiptLinkage } from '../orchestrator/release/receipt-linkage.mjs'
import { INTENT_CLASS, applyReservationDisposition, classifyProductionIntent, validateReservationDisposition } from '../orchestrator/release/reservation-disposition.mjs'
import { DeliveryIssuer } from '../orchestrator/issuer/delivery-issuer.mjs'
import { rh, api, st, stopped, prodDispatches } from './d37-helpers.mjs'
import { PRE_W8_RELEASE_CONTRACT } from '../orchestrator/sim/release-harness.mjs'

const HOUR = 3_600_000
const sha = (i) => createHash('sha1').update(`c${i}`).digest('hex')
const one = (h, sql, ...a) => h.ledger.db.prepare(sql).get(...a)
const intents = (h, action = 'production_release') => h.ledger.db.prepare('SELECT * FROM action_intents WHERE action=? ORDER BY created_at, rowid').all(action)
const reservation = (h) => one(h, "SELECT * FROM release_reservations WHERE kind='production' ORDER BY acquired_at DESC LIMIT 1")
const history = (h, kind) => h.ledger.db.prepare('SELECT detail_json FROM recovery_history WHERE kind=?').all(kind).map((r) => JSON.parse(r.detail_json))

// ----------------------------------------------------------------------------------------------- REL-7
test('REL-7: the release range is exact at its bound — EXACTLY 500 commits is a range; 501 is refused (null); 499 too is a range', () => {
  const commits = {}; for (let i = 1; i <= 600; i += 1) commits[sha(i)] = { parents: [sha(i - 1)] }
  assert.equal(releaseRange(commits, sha(0), sha(499)).length, 499)
  assert.equal(releaseRange(commits, sha(0), sha(500))?.length, 500, 'exactly the bound: returned (it used to be null)')
  assert.equal(releaseRange(commits, sha(0), sha(501)), null, 'one past the bound: refused')
  assert.equal(releaseRange(commits, sha(0), sha(3), 3)?.length, 3); assert.equal(releaseRange(commits, sha(0), sha(4), 3), null)
})

// ----------------------------------------------------------------------------------------------- REL-2
function readerCap({ n = 1000, prodAt = 100, receipts, ownIssued = () => ({}), pendingTasks = [] }) {
  const commits = {}; for (let i = 1; i <= n; i += 1) commits[sha(i)] = { parents: [sha(i - 1)] }; commits[sha(0)] = { parents: [] }
  const rt = sha(prodAt); const runtime = { api: { release_sha: rt, release_version: 'v1' }, web: { release_sha: rt, release_version: 'v1' }, ready: {} }
  const view = { commits, main: sha(n), production_unreachable: false, production: { runtime, runs: [], releases: [{ sha: rt }], incidents: [], artifacts: {}, deploy_health: [] } }
  return { task: () => ({ ok: true, t: { task_id: 'task-1', repository: 'r/r' } }), remote: () => ({ view }), ledger: { db: { prepare: (sql) => ({ all: () => { if (/FROM tasks/.test(sql)) return pendingTasks.map((task_id) => ({ task_id })); const m = /\bLIMIT (\d+)/i.exec(sql); return m ? receipts.slice(0, Number(m[1])) : receipts } }) } }, ownIssued, /* D3.9-R2: the pending-task read (M8) */ /* the synthetic ledger honours a LIMIT like SQLite would */ observation: (f) => ({ ok: true, f }) }
}
const rc = (i, task = `t${i}`) => ({ task_id: task, candidate_sha: sha(10_000 + i), merge_commit_sha: sha(i) })
const order = (cap, params = {}) => RELEASE_READER_EXTENSION.handle('observe_merge_order', { task_id: 'task-1', ...params }, cap)

test('REL-2 reader: only the window AFTER production is ranked; 650 in-window receipts arrive in bounded, signed PAGES (each well inside the 32 KB details cap); 2 100 older receipts no longer push a newer one off the end', async () => {
  const receipts = [...Array.from({ length: 2100 }, (_, k) => rc(1 + (k % 99), `old${k}`)), ...Array.from({ length: 650 }, (_, k) => rc(101 + k))]
  const cap = readerCap({ receipts }); const seen = []; let after; let pages = 0
  for (;;) {
    const r = await order(cap, after === undefined ? {} : { after_index: after }); assert.equal(r.ok, true, r.code); pages += 1
    const d = r.f.details; assert.ok(JSON.stringify(d).length < 32_768, `page ${pages} fits the observation cap`); assert.equal(d.window.production_index, 100); assert.equal(d.window.released_before, 2100)
    seen.push(...d.order); if (d.next_after_index === undefined) break; after = d.next_after_index
  }
  assert.equal(pages, 3); assert.equal(seen.length, 650); assert.deepEqual(seen.map((x) => x.index), Array.from({ length: 650 }, (_, k) => 101 + k), 'complete, ordered, no duplicates')
  assert.ok(seen.some((x) => x.merge_commit_sha === sha(750)), 'the NEWEST merge is placed (the old LIMIT 2000 in recording order dropped it)')
})

test('REL-2 reader: failures are LOUD, never truncation — too many unordered receipts, a cursor before the window; unissued / off-main receipts in the window are still reported unordered', async () => {
  const off = Array.from({ length: 101 }, (_, k) => ({ task_id: `x${k}`, candidate_sha: sha(20_000 + k), merge_commit_sha: sha(30_000 + k) }))
  assert.equal((await order(readerCap({ receipts: off }))).code, 'ISSUER.MERGE_ORDER_UNORDERED_OVERFLOW')
  assert.equal((await order(readerCap({ receipts: [rc(150)] }), { after_index: 50 })).code, 'ISSUER.MERGE_ORDER_BAD_CURSOR', 'a cursor before the production window')
  const r = await order(readerCap({ receipts: [rc(150), rc(151), off[0]], ownIssued: (t, k) => (k.includes(sha(151)) ? null : {}) }))
  assert.deepEqual(r.f.details.order.map((x) => x.index), [150]); assert.deepEqual(r.f.details.unordered.map((x) => x.reason).sort(), ['RANGE_MERGE_NOT_ON_MAIN', 'RANGE_RECEIPT_NOT_ISSUED_BY_READER'])
})

test('REL-2 controller: pages are merged only when every page names the SAME main and the cursor advances; more than maxMergeOrderPages is a COMPLETE PREFIX with an explicit horizon (D3.9-R2 M8: before, RELEASE.MERGE_ORDER_TOO_LONG deadlocked the planner)', async () => {
  const page = (main, order, next) => ({ ok: true, observation: { details: { main, order, unordered: [], ...(next !== undefined ? { next_after_index: next } : {}) } } })
  const run = async (pages, max = 8) => { let k = 0; const self = { cfg: { maxMergeOrderPages: max }, d: { observe: async () => pages[Math.min(k++, pages.length - 1)] } }; return ReleaseController.prototype.refreshMergeOrder.call(self, 't') }
  const ok = await run([page('m', [{ merge_commit_sha: 'a', index: 1 }], 1), page('m', [{ merge_commit_sha: 'b', index: 2 }])]); assert.equal(ok.ok, true); assert.deepEqual([...ok.rank.keys()], ['a', 'b'])
  assert.equal((await run([page('m', [], 1), page('other', [])])).code, 'RELEASE.MERGE_ORDER_INCONSISTENT', 'main moved between pages')
  assert.equal((await run([page('m', [], 5), page('m', [], 5)])).code, 'RELEASE.MERGE_ORDER_INCONSISTENT', 'a cursor that does not advance')
  const pre = await run([page('m', [{ merge_commit_sha: 'a', index: 1 }], 1), page('m', [{ merge_commit_sha: 'b', index: 2 }], 2), page('m', [{ merge_commit_sha: 'c', index: 3 }], 3)], 2)
  assert.equal(pre.ok, true); assert.equal(pre.horizon, 2, 'the horizon is the last page read'); assert.deepEqual([...pre.rank.keys()], ['a', 'b'], 'only the complete prefix is ranked')
})

test('M8 (reviewer: pending tasks before the window looked unordered; >2000 ranked receipts deadlocked the planner): in-production pending tasks are LISTED (accurate reason), receipts past the horizon are DEFERRED (never planned around, never silent), pages always fit the cap', async () => {
  const pre = [rc(50, 'p-pending'), rc(51, 'p-done')]; const r = await order(readerCap({ receipts: [...pre, rc(150)], pendingTasks: ['p-pending'] }))
  assert.deepEqual(r.f.details.in_production, [{ merge_commit_sha: sha(50) }], 'only the PENDING pre-window task is listed'); assert.equal(r.f.details.window.released_before, 2)
  const many = Array.from({ length: 101 }, (_, k) => rc(1 + (k % 99), `pp${k}`)); assert.equal((await order(readerCap({ receipts: many, pendingTasks: many.map((x) => x.task_id) }))).code, 'ISSUER.MERGE_ORDER_IN_PRODUCTION_OVERFLOW', 'loud, never truncated')
  const full = [...Array.from({ length: 100 }, (_, k) => rc(1 + k, `ip${k}`)), ...Array.from({ length: 100 }, (_, k) => ({ task_id: `u${k}`, candidate_sha: sha(40_000 + k), merge_commit_sha: sha(50_000 + k) })), ...Array.from({ length: 400 }, (_, k) => rc(101 + k))]
  const f = await order(readerCap({ receipts: full, pendingTasks: full.slice(0, 100).map((x) => x.task_id) })); assert.equal(f.ok, true, f.code); assert.ok(JSON.stringify(f.f.details).length <= 30_000, 'the page shrank to fit'); assert.ok(Number.isSafeInteger(f.f.details.next_after_index), 'the cursor carries the rest')
  // controller classification over a partial (prefix) order
  const mo = { ok: true, rank: new Map([[sha(101), 101]]), unordered: new Map(), inProduction: new Set([sha(50)]), main: 'm', horizon: 101 }
  const rows = { merge_receipts: [rc(50, 'p-pending'), rc(101, 'in-prefix'), rc(900, 'beyond')], tasks: ['p-pending', 'in-prefix', 'beyond'].map((t) => ({ task_id: t, state: 'merged', cancelled: 0, lifecycle_json: '{"production_required":true}' })) }
  const self = { L: { db: { prepare: (sql) => ({ all: () => rows[/FROM (\w+)/.exec(sql)[1]] ?? [] }) } }, mergeOrder: mo, linkage: () => ({ ok: true }) }
  const inp = ReleaseController.prototype.planInputs.call(self)
  assert.deepEqual(inp.receipts.map((x) => x.task_id), ['in-prefix']); assert.deepEqual(inp.mergeOrder.deferred, ['beyond'], 'past the horizon: deferred, listed'); assert.deepEqual(inp.mergeOrder.unordered, ['p-pending'])
  assert.equal(inp.mergeOrder.reasons['p-pending'], 'RANGE_ALREADY_IN_PRODUCTION', 'an accurate reason (before: RANGE_MERGE_NOT_ON_MAIN)')
})

// ----------------------------------------------------------------------------------------------- REL-1
test('REL-1: a release whose dispatch is refused BEFORE the transport for longer than the bound is suspended (observable); its never-sent intent is RETIRED and production ownership frees on an observed idle production — nothing ever reached production, and the retired intent can never be dispatched', async () => {
  const h = await rh(); const a = api(h); const orig = h.release.validator.bind(h.release); let calls = 0
  h.release.validator = (action) => { const v = orig(action); return async (p, t) => { if (action === 'production_release') { calls += 1; if (calls >= 2) return { ok: false, code: 'RELEASE.PRODUCTION_BUSY' } } return v(p, t) } }
  await h.drive({ until: () => intents(h).length > 0, maxRounds: 1500 }); assert.equal(intents(h)[0].status, 'intended', 'authorized, never sent')
  assert.equal(classifyProductionIntent(h.ledger, intents(h)[0]), INTENT_CLASS.NEVER_DISPATCHED); assert.equal(reservation(h).state, 'held')
  // D3.9-R2: the bound is on CONSECUTIVE refused attempts (the release keeps trying every poll) — the refusals now actually occur throughout the 7 h (before: one 7 h clock jump with no attempt in between)
  for (let k = 0; k < 15 && reservation(h).state !== 'released'; k += 1) { h.clock.advance(HOUR / 2); await h.drive({ maxRounds: 6 }) }
  await h.drive({ until: () => reservation(h).state === 'released', maxRounds: 400 })
  assert.equal(one(h, 'SELECT state FROM releases').state, 'suspended'); assert.equal(h.ledger.getSuspension(a)?.cause, 'RELEASE_DISPATCH_NOT_ADMITTED', 'an OBSERVABLE suspension')
  const r = reservation(h); assert.equal(r.state, 'released'); assert.match(r.release_basis, /^observed_idle:suspended:never_sent_retired$/)
  assert.equal(history(h, 'production_intent_retired')[0].intent_class, INTENT_CLASS.NEVER_DISPATCHED); assert.equal(prodDispatches(h, 'production-release.yml').length, 0, 'nothing ever reached production')
  const again = await h.release.effects.dispatch(intents(h)[0], 'dispatch'); assert.equal(again.code, 'RELEASE.INTENT_RETIRED'); assert.equal(prodDispatches(h).length, 0); h.close()
})

test('REL-1 control: an intent that MAY have been sent (uncertain) keeps production OWNED — the same terminal-release path never releases it, whatever the time', async () => {
  const h = await rh({ contract: PRE_W8_RELEASE_CONTRACT }); api(h); h.github.inject('dispatch_workflow', 'timeout_before') // W8: without the P10 fence (pre-W8 contract, explicit) nothing proves absence
  await h.drive({ until: () => intents(h)[0]?.status === 'uncertain', maxRounds: 1500 }); assert.equal(classifyProductionIntent(h.ledger, intents(h)[0]), INTENT_CLASS.RESPONSE_LOST)
  h.ledger.db.prepare("UPDATE releases SET state='suspended'").run() // a TERMINAL release whose production is observed idle: exactly the condition under which never-sent intents are retired
  h.clock.advance(10 * 60_000); for (let k = 0; k < 6; k += 1) { await h.release.tick(); h.clock.advance(60_000) }
  assert.equal(reservation(h).state, 'held', 'while still HELD, an intent that may have been sent keeps production owned (checked before the 6 h retention turns it unresolved)')
  h.clock.advance(50 * HOUR); await h.drive({ maxRounds: 200 })
  assert.notEqual(reservation(h).state, 'released', 'unknown NEVER releases ownership'); assert.equal(history(h, 'production_intent_retired').length, 0); h.close()
})

// ----------------------------------------------------------------------------------------------- REL-6
test('REL-6 (fence variant): an UNRESOLVED reservation returns to HELD once the reader PROVES the dispatch absent (P10 fence) — the release then re-dispatches under a new request id after the owner unblocks the task, and completes; production was reached exactly once', async () => {
  const h = await rh({ p10: true, dcfg: { unresolvedEffectAfterMs: 10 * 60_000 } }); const a = api(h); h.github.inject('dispatch_workflow', 'timeout_before')
  await h.drive({ until: () => reservation(h)?.state === 'unresolved', maxRounds: 1500 }); assert.equal(reservation(h).state, 'unresolved')
  await h.drive({ until: () => history(h, 'production_reservation_resolved').length > 0, maxRounds: 1500 })
  assert.equal(history(h, 'production_reservation_resolved').length, 1, 'the unresolved reservation was resolved (asserted, not dereferenced: D3.9-R2 N-10)'); assert.deepEqual(history(h, 'production_reservation_resolved')[0].basis, [INTENT_CLASS.ABSENT]); assert.equal(reservation(h).state, 'held', 'held again — never released by this path')
  if (st(h, a) === 'blocked') assert.ok(h.engine.ownerResolve(a, 'owner-test-rel6').ok)
  const r = await h.drive({ until: () => st(h, a) === 'completed' || stopped(h, a), maxRounds: 3000 }); assert.equal(st(h, a), 'completed', `${st(h, a)} ${h.ledger.getSuspension(a)?.cause ?? ''}`); void r
  assert.equal(prodDispatches(h, 'production-release.yml').length, 1); assert.equal(one(h, 'SELECT state FROM releases').state, 'verified_healthy')
  await h.drive({ until: () => reservation(h).state === 'released', maxRounds: 200 }); assert.equal(reservation(h).state, 'released'); h.close()
})

test('REL-6 (present variant): a late run that LANDS resolves the retained effect by authenticated presence; the terminal release then frees ownership on an observed idle production (it used to stay unresolved forever)', async () => {
  const h = await rh({ contract: PRE_W8_RELEASE_CONTRACT, dcfg: { unresolvedEffectAfterMs: 10 * 60_000 }, gh: { delayedEffectMs: HOUR } }); const a = api(h); h.github.inject('dispatch_workflow', 'delay_effect') // W8: no P10 fence (pre-W8 contract, explicit), so only the late run's presence can resolve it
  await h.drive({ until: () => reservation(h)?.state === 'unresolved', maxRounds: 1500 })
  await h.drive({ until: () => history(h, 'production_reservation_resolved').length > 0, maxRounds: 2500 }); assert.equal(history(h, 'production_reservation_resolved').length, 1, 'resolved (asserted, not dereferenced)'); assert.deepEqual(history(h, 'production_reservation_resolved')[0].basis, [INTENT_CLASS.PRESENT])
  if (st(h, a) === 'blocked') assert.ok(h.engine.ownerResolve(a, 'owner-test-rel6p').ok)
  await h.drive({ until: () => reservation(h).state === 'released', maxRounds: 3000 }); assert.equal(reservation(h).state, 'released'); assert.equal(prodDispatches(h, 'production-release.yml').length, 1); h.close()
})

// ----------------------------------------------------------------------------------------------- SEC-11 owner reservation action (inert)
test('SEC-11 owner reservation disposition: INERT under the repository contract; bound to intent, reservation, release and the current generation; single-use; the owner can never assert an absence or presence the reader did not authenticate, and accept_unknown never resolves', async () => {
  const h = await rh({ dcfg: { unresolvedEffectAfterMs: 10 * 60_000 } }); api(h); h.github.inject('dispatch_workflow', 'timeout_before')
  await h.drive({ until: () => reservation(h)?.state === 'unresolved', maxRounds: 1500 })
  const i = intents(h)[0]; const r = reservation(h); const q = (d, over = {}) => ({ action: 'release_reservation_disposition', disposition: d, intent_id: i.intent_id, reservation_id: r.reservation_id, release_id: r.release_id, generation: 'g7', ...over })
  assert.equal(applyReservationDisposition(h.ledger, h.release.policy, q('observed_absent'), { generation: 'g7', verifyOwnerDecision: () => ({ ok: true }) }).code, 'OWNER_RESERVATION.INERT_P11_P12_NOT_INTEGRATED', 'the repository contract integrates neither P11 nor P12')
  const V = (x, g = 'g7') => validateReservationDisposition(h.ledger, x, { generation: g }).code
  assert.equal(V(q('observed_absent')), 'OWNER_RESERVATION.ABSENCE_NOT_AUTHENTICATED', 'no owner statement establishes absence'); assert.equal(V(q('observed_present')), 'OWNER_RESERVATION.PRESENCE_NOT_AUTHENTICATED')
  assert.equal(V(q('release_now')), 'OWNER_RESERVATION.DISPOSITION_NOT_ALLOWED'); assert.equal(V(q('accept_unknown_keep_owned'), 'g8'), 'OWNER_RESERVATION.STALE_GENERATION'); assert.equal(V(q('accept_unknown_keep_owned', { release_id: 'rel-other' })), 'OWNER_RESERVATION.BINDING_MISMATCH')
  // a synthetic P11 + P12 policy (fixture only): the authenticated owner channel is a REQUIRED dependency; unknown is acknowledged and changes nothing
  const pol = { ...h.release.policy, contract: { ...h.release.policy.contract, evidence_types: { ...h.release.policy.contract.evidence_types, owner_decision: { issuers: ['owner'] } }, owner_actions: { release_reservation_disposition: { issuer: 'owner' } } } }
  const req = q('accept_unknown_keep_owned'); const okv = validateReservationDisposition(h.ledger, req, { generation: 'g7' }); assert.equal(okv.ok, true)
  assert.equal(applyReservationDisposition(h.ledger, pol, req, { generation: 'g7' }).code, 'OWNER_RESERVATION.NO_OWNER_CHANNEL'); assert.equal(applyReservationDisposition(h.ledger, pol, req, { generation: 'g7', verifyOwnerDecision: () => ({ ok: true, request_digest: 'x' }) }).code, 'OWNER_RESERVATION.DECISION_NOT_AUTHENTICATED')
  assert.equal(applyReservationDisposition(h.ledger, pol, req, { generation: 'g7', verifyOwnerDecision: (d) => ({ ok: true, request_digest: d }) }).ok, true); assert.equal(reservation(h).state, 'unresolved', 'accept_unknown keeps production OWNED')
  assert.equal(V(req), 'OWNER_RESERVATION.REPLAYED', 'single-use'); h.close()
})

// ----------------------------------------------------------------------------------------------- SEC-14 + REL-3 + REL-9
test('SEC-14: the receipt row\'s MERGE COMMIT is bound to the reader-signed document — a rewritten merge_commit_sha is refused even with the genuine document copied under the new commit; the genuine row links', async () => {
  const h = await rh(); const a = api(h); await h.drive({ until: () => st(h, a) === 'merged' || stopped(h, a), maxRounds: 1500 }); assert.equal(st(h, a), 'merged')
  const row = one(h, 'SELECT * FROM merge_receipts WHERE task_id=?', a); const pol = h.release.policy
  assert.equal(verifyReceiptLinkage(h.ledger, pol, row).ok, true)
  const forged = { ...row, merge_commit_sha: 'f'.repeat(40) }; assert.equal(verifyReceiptLinkage(h.ledger, pol, forged).code, 'RECEIPT.DOCUMENT_UNAVAILABLE')
  h.ledger.setMeta(`merge_receipt_document:${a}:${'f'.repeat(40)}`, h.ledger.meta(`merge_receipt_document:${a}:${row.merge_commit_sha}`)); assert.equal(verifyReceiptLinkage(h.ledger, pol, forged).code, 'RECEIPT.MERGE_COMMIT_NOT_BOUND')
  const kept = JSON.parse(h.ledger.meta(`merge_receipt_document:${a}:${row.merge_commit_sha}`)); kept.document.merge_commit_sha = 'e'.repeat(40); h.ledger.setMeta(`merge_receipt_document:${a}:${row.merge_commit_sha}`, JSON.stringify(kept))
  assert.equal(verifyReceiptLinkage(h.ledger, pol, row).code, 'RECEIPT.DOCUMENT_BAD_SIGNATURE', 'an edited document no longer verifies'); h.close()
})

test('REL-3: the issuer\'s P10 fence pin comes from the release contract — an explicit pin that disagrees with the reader extension\'s contract refuses construction', () => {
  const ext = createReleaseReaderExtension({ contract: { p10: { workflow_blobs: ['a'.repeat(40)] } } }); assert.deepEqual(ext.p10WorkflowBlobs, ['a'.repeat(40)])
  assert.throws(() => new DeliveryIssuer({ identity: 'delivery_verifier', extensions: [ext], p10WorkflowBlobs: ['b'.repeat(40)] }), /ISSUER\.P10_PIN_INCONSISTENT/)
  assert.throws(() => new DeliveryIssuer({ identity: 'delivery_verifier', extensions: [ext, createReleaseReaderExtension({ contract: { p10: { workflow_blobs: [] } } })] }), /ISSUER\.P10_PIN_INCONSISTENT/)
})

test('REL-9: the fence is attested only for the validity the READER admitted — a controller that rewrites the intent\'s valid_until gets no fence, so absence stays unprovable (uncertain, owned)', async () => {
  const h = await rh({ p10: true }); api(h); h.github.inject('dispatch_workflow', 'timeout_before')
  await h.drive({ until: () => intents(h)[0]?.status === 'uncertain', maxRounds: 1500 }); const i = intents(h)[0]; const p = JSON.parse(i.params_json)
  const forgedParams = { ...p, valid_until: p.valid_until - 20 * 60_000 }; const { digestOf } = await import('../lib/canonical.mjs')
  h.ledger.db.prepare('UPDATE action_intents SET params_json=?, params_digest=? WHERE intent_id=?').run(JSON.stringify(forgedParams), digestOf(forgedParams), i.intent_id)
  h.clock.advance(2 * HOUR); const o = await h.issuers.delivery_verifier.handle('observe_intent', { intent_id: i.intent_id }); assert.equal(o.ok, true)
  assert.equal(o.envelope.payload.details?.fence ?? null, null, 'no fence for a validity the reader never admitted'); h.close()
})

// ----------------------------------------------------------------------------------------------- REL-4 (ordinary-code half) + REL-5 + REL-8
test('REL-4: a rollback request PROVEN absent by the fence is never reused — the request id is ROTATED, re-admitted and dispatched once; the recovery completes under the new id', async () => {
  const h = await rh({ p10: true, prod: { deployPlan: ['smoke_fail'], autoRollbackEnabled: false } }); const a = api(h); let armed = false
  const r = await h.drive({ until: () => history(h, 'recovery_request_proven_absent').length > 0 || stopped(h, a), maxRounds: 4000, onRound: () => { if (!armed && one(h, "SELECT 1 x FROM production_recoveries WHERE strategy='dispatch_rollback'")) { h.github.inject('dispatch_workflow', 'timeout_before'); armed = true } } })
  assert.ok(r.done && armed, `${st(h, a)} ${h.ledger.getSuspension(a)?.cause ?? ''}`); const rot = history(h, 'recovery_request_proven_absent')[0]; assert.ok(rot, 'the proven absence ROTATED the request id (asserted, not dereferenced: D3.9-R2 N-10)'); assert.notEqual(rot.request_id, rot.previous_request_id)
  await h.drive({ until: () => one(h, 'SELECT state FROM releases').state === 'recovered' || one(h, 'SELECT state FROM releases').state === 'suspended', maxRounds: 3000 })
  assert.equal(one(h, 'SELECT state FROM releases').state, 'recovered'); const rb = prodDispatches(h, 'production-rollback.yml'); assert.equal(rb.length, 1, 'exactly one rollback reached production'); assert.equal(rb[0].inputs.automation_source_run_id, rot.request_id, 'under the ROTATED id'); h.close()
})

test('REL-5 + REL-8: a THROWING plan() is contained (recorded, backed off, later suspended observably) and the rest of the tick still runs; the order-unknown counter resets when a read places the receipts', async () => {
  const h = await rh(); const a = api(h); const real = h.release.plan.bind(h.release); h.release.plan = async () => { throw Object.assign(new Error('boom'), { code: 'PLAN_BOOM' }) }
  const contained = async (fn) => { try { return await fn() } catch (e) { return assert.fail(`a throwing plan() escaped the tick: ${String(e?.code ?? e?.message).slice(0, 40)}`) } } // D3.9-R2 (N-10): asserted, never an uncaught error
  await contained(() => h.drive({ until: () => st(h, a) === 'merged' || stopped(h, a), maxRounds: 1500 })); assert.equal(st(h, a), 'merged')
  for (let k = 0; k < 8; k += 1) { const t = await contained(() => h.release.tick()); assert.ok(Array.isArray(t.steps), 'the tick completed'); h.clock.advance(30 * 60_000) }
  assert.ok(h.ledger.recoveryHistory(a).some((x) => x.kind === 'release_plan_error' && x.detail.code === 'PLAN_BOOM')); assert.equal(h.ledger.getSuspension(a)?.cause, 'RELEASE_PLAN_FAILING', 'observable after the bound')
  assert.equal(one(h, 'SELECT COUNT(*) c FROM releases').c, 0, 'nothing was planned around the failure')
  // REL-8, on a fresh harness: a placed read resets the CONSECUTIVE order-unknown counter
  const g = await rh(); const b = api(g); g.release.plan = async () => null; await g.drive({ until: () => st(g, b) === 'merged' || stopped(g, b), maxRounds: 1500 }); g.release.plan = ReleaseController.prototype.plan.bind(g.release)
  g.ledger.setMeta(`release_order_unknown:${b}`, 2); g.clock.advance(3 * HOUR); await g.release.plan(); assert.equal(g.ledger.meta(`release_order_unknown:${b}`) ?? null, null, 'a placed read resets the counter'); void real; g.close(); h.close()
})
