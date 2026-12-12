// D3.7 independent-review remediation F-3: the release DECISION row and its FOLLOW-UP (completion without a release / mobile owner block) are one transaction, and a stranded decision
// is re-driven from a FRESH reader-verified document — never from the ledger row (F-1 stays open: this adds no trust in rows). SIMULATED (P8 test configuration; P9 on a disposable lifecycle).
// Demonstrated: atomic rollback, crash recovery on a persisted ledger, idempotency, bounded failure handling (one task never takes the tick down; observable suspension), and that
// authority boundaries (no completion without the lifecycle edge, a mismatching row never acted on, a production-required release_required merge only ever completes via a verified release) hold.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { RELEASE_DEFAULTS } from '../orchestrator/release/release-contract.mjs'
import { sealAfterRestore } from '../orchestrator/ledger/disaster-recovery.mjs'
import { rh, api, docs, st, until, prodDispatches, tmp, AUTHORITY_CONFIG } from './d37-helpers.mjs'

const count = (h, sql, ...a) => h.ledger.db.prepare(sql).get(...a).c
const decisions = (h, id) => count(h, 'SELECT COUNT(*) c FROM release_decisions WHERE task_id=?', id)
const completions = (h, id) => count(h, "SELECT COUNT(*) c FROM outbox WHERE kind='completion' AND task_id=?", id)
const errors = (h, id) => count(h, "SELECT COUNT(*) c FROM recovery_history WHERE task_id=? AND kind='release_followup_error'", id)
const boom = (code = 'FOLLOWUP_BOOM') => Object.assign(new Error(code), { code })
const mobile = (h) => h.submit({ requirements: { text: 'mobile change', sim_path: 'apps/mobile/m/x.tsx' }, scope: { allowed_paths: ['apps/mobile/m/**'], denied_paths: [] } })

test('F-3 atomicity: a failure inside the follow-up ROLLS BACK the decision row (no row without its follow-up); the task is decided again and completes exactly once', async () => {
  const h = await rh({ p9: true }); const d = docs(h)
  const real = h.release.completeWithoutRelease.bind(h.release); let n = 0
  h.release.completeWithoutRelease = (...a) => { n += 1; if (n === 1) throw boom(); return real(...a) }
  assert.ok((await h.drive({ until: () => n >= 1, maxRounds: 900 })).done, 'the follow-up was reached'); await h.drive({ maxRounds: 1 })
  assert.equal(st(h, d), 'merged'); assert.equal(decisions(h, d), 0, 'rolled back WITH the follow-up: no stranded decision row'); assert.equal(count(h, "SELECT COUNT(*) c FROM outbox WHERE task_id=? AND payload_json LIKE '%release_decision%'", d), 0, 'and no half-announced status')
  assert.equal(errors(h, d), 1, 'the failure is recorded for the owner'); assert.equal(h.ledger.meta(`release_failures:release_decision:${d}`), '1')
  assert.ok(h.ledger.db.prepare("SELECT 1 FROM meta WHERE key LIKE 'release_decision_signed:%'").get(), 'the reader-signed document is KEPT across the rollback (re-verified on use)'); const tFail = h.clock.now()
  assert.ok((await h.drive({ until: until(h, d, 'completed'), maxRounds: 600 })).done && st(h, d) === 'completed', st(h, d))
  assert.equal(decisions(h, d), 1); assert.equal(completions(h, d), 1, 'completed and announced exactly once'); assert.equal(h.ledger.meta(`release_failures:release_decision:${d}`), null, 'the failure counter resets on success')
  assert.equal(count(h, "SELECT COUNT(*) c FROM evidence WHERE task_id=? AND evidence_type='release_decision'", d), 1, 'a VALID retry reuses the kept signed document: no second evidence was issued')
  assert.ok(h.clock.now() - tFail < 30 * 60_000, 'recovered within the poll back-off, NOT after the evidence TTL expired (the kept signed document is reused)'); assert.equal(h.ledger.db.prepare("SELECT COUNT(*) c FROM meta WHERE key LIKE 'release_decision_signed:%'").get().c, 0, 'and the kept document is removed in the committing transaction')
  assert.equal(prodDispatches(h).length, 0, 'no production effect at any point'); h.close()
})

test('F-3 freshness: a kept signed document whose evidence the ledger INVALIDATED (e.g. a disaster-recovery restore) is never revived: the decision is re-issued from a fresh reader read and the row names the successor evidence', async () => {
  const h = await rh({ p9: true }); const d = docs(h)
  const real = h.release.completeWithoutRelease.bind(h.release); let n = 0
  h.release.completeWithoutRelease = (...a) => { n += 1; if (n === 1) throw boom(); return real(...a) }
  await h.drive({ until: () => n >= 1, maxRounds: 900 }); await h.drive({ maxRounds: 1 }); assert.equal(decisions(h, d), 0)
  const kept = JSON.parse(h.ledger.db.prepare("SELECT value FROM meta WHERE key LIKE 'release_decision_signed:%'").get().value)
  h.ledger.db.prepare('UPDATE evidence SET invalidated_at=? WHERE evidence_id=?').run(h.clock.now(), kept.evidence_id)
  assert.ok((await h.drive({ until: until(h, d, 'completed'), maxRounds: 600 })).done && st(h, d) === 'completed', st(h, d))
  const row = h.ledger.db.prepare('SELECT evidence_id FROM release_decisions WHERE task_id=?').get(d)
  assert.notEqual(row.evidence_id, kept.evidence_id, 'the invalidated evidence was not reused'); assert.equal(h.ledger.db.prepare('SELECT invalidated_at FROM evidence WHERE evidence_id=?').get(row.evidence_id).invalidated_at, null)
  assert.equal(count(h, "SELECT COUNT(*) c FROM evidence WHERE task_id=? AND evidence_type='release_decision'", d), 2, 'a successor was issued; the invalidated row stays invalidated'); assert.equal(completions(h, d), 1); h.close()
})

const keptRow = (h) => h.ledger.db.prepare("SELECT value FROM meta WHERE key LIKE 'release_decision_signed:%'").get()
const DR = { manifest: { sha256: 'd'.repeat(64), file: 'simulated-backup', authority_seq: 0 } }

test('K-1 disaster recovery: after a rollback AND a process restart, the real post-restore seal (sealAfterRestore) invalidates the evidence; the kept decision is never reused, the decision is re-issued from a fresh read, completes once, and a re-decide is idempotent', async () => {
  const root = tmp('dh37-k1-dr-'); let h = await rh({ root, p9: true }); const d = docs(h)
  h.release.completeWithoutRelease = () => { throw boom('SIM_CRASH') }
  let crashed = false; try { await h.drive({ until: () => false, maxRounds: 900 }) } catch (e) { crashed = e?.code === 'SIM_CRASH' }
  assert.ok(crashed); assert.equal(decisions(h, d), 0); assert.ok(keptRow(h), 'the signed document survived the rolled-back transaction'); const clock = h.clock; h.close()
  h = await rh({ root, clock, p9: true }) // restart on the persisted ledger
  const keptBefore = JSON.parse(keptRow(h).value); assert.equal(h.ledger.db.prepare('SELECT invalidated_at FROM evidence WHERE evidence_id=?').get(keptBefore.evidence_id).invalidated_at, null)
  const sealed = sealAfterRestore(h.ledger, { ...DR, admission: h.admitRestore(DR.manifest) }); assert.ok(sealed.evidence_withdrawn >= 1, 'the REAL disaster-recovery seal withdrew the unconsumed evidence'); assert.notEqual(h.ledger.db.prepare('SELECT invalidated_at FROM evidence WHERE evidence_id=?').get(keptBefore.evidence_id).invalidated_at, null)
  assert.ok((await h.drive({ until: until(h, d, 'completed'), maxRounds: 900 })).done && st(h, d) === 'completed', `${st(h, d)} ${h.ledger.getSuspension(d)?.cause}`)
  const row = h.ledger.db.prepare('SELECT evidence_id FROM release_decisions WHERE task_id=?').get(d)
  assert.notEqual(row.evidence_id, keptBefore.evidence_id, 'the decision names the SUCCESSOR evidence, never the invalidated one'); assert.equal(h.ledger.db.prepare('SELECT invalidated_at FROM evidence WHERE evidence_id=?').get(row.evidence_id).invalidated_at, null)
  assert.equal(count(h, "SELECT COUNT(*) c FROM evidence WHERE task_id=? AND evidence_type='release_decision'", d), 2); assert.equal(decisions(h, d), 1); assert.equal(completions(h, d), 1); assert.equal(keptRow(h), undefined, 'the kept document is removed in the committing transaction')
  const before = [decisions(h, d), completions(h, d), count(h, 'SELECT COUNT(*) c FROM task_events WHERE task_id=?', d), count(h, "SELECT COUNT(*) c FROM evidence WHERE task_id=? AND evidence_type='release_decision'", d)]
  await h.release.decide(d); await h.drive({ maxRounds: 20 }); assert.deepEqual([decisions(h, d), completions(h, d), count(h, 'SELECT COUNT(*) c FROM task_events WHERE task_id=?', d), count(h, "SELECT COUNT(*) c FROM evidence WHERE task_id=? AND evidence_type='release_decision'", d)], before, 'a second decide changes nothing')
  assert.equal(prodDispatches(h).length, 0); h.close()
})

test('K-1 fail closed: with the evidence invalidated and NO fresh reader document available, the stale signed decision is NOT used (no row, no completion); it is dropped and the decision waits, then completes from a fresh read once the reader answers', async () => {
  const h = await rh({ p9: true }); const d = docs(h)
  const real = h.release.completeWithoutRelease.bind(h.release); let n = 0
  h.release.completeWithoutRelease = (...a) => { n += 1; if (n === 1) throw boom(); return real(...a) }
  await h.drive({ until: () => n >= 1, maxRounds: 900 }); await h.drive({ maxRounds: 1 })
  const kept = JSON.parse(keptRow(h).value); sealAfterRestore(h.ledger, { ...DR, admission: h.admitRestore(DR.manifest) })
  const realAccept = h.delivery.accept.bind(h.delivery); h.delivery.accept = async () => ({ ok: false, code: 'ISSUER.UNAVAILABLE' }) // the reader cannot answer
  await h.drive({ maxRounds: 30 })
  assert.equal(decisions(h, d), 0, 'no decision row from an invalidated document'); assert.equal(st(h, d), 'merged'); assert.equal(completions(h, d), 0); assert.equal(keptRow(h), undefined, 'the stale signed document was dropped, not kept for later')
  h.delivery.accept = realAccept
  assert.ok((await h.drive({ until: until(h, d, 'completed'), maxRounds: 900 })).done && st(h, d) === 'completed', st(h, d))
  assert.notEqual(h.ledger.db.prepare('SELECT evidence_id FROM release_decisions WHERE task_id=?').get(d).evidence_id, kept.evidence_id); assert.equal(completions(h, d), 1); h.close()
})

test('F-3 mobile: an owner-block failure inside the follow-up also rolls back; the owner then sees ONE block with the precise code and the decision row exists exactly once', async () => {
  const h = await rh(); const m = mobile(h)
  const real = h.release.ownerBlock.bind(h.release); let n = 0
  h.release.ownerBlock = (ids, code) => { if (/^MOBILE_/.test(code)) { n += 1; if (n === 1) throw boom('OWNER_BLOCK_BOOM') } return real(ids, code) }
  await h.drive({ until: () => n >= 1, maxRounds: 900 }); await h.drive({ maxRounds: 1 })
  assert.equal(decisions(h, m), 0, 'no row without its owner block'); assert.notEqual(st(h, m), 'blocked')
  await h.drive({ until: () => st(h, m) === 'blocked', maxRounds: 400 })
  assert.equal(st(h, m), 'blocked'); assert.match(JSON.stringify(h.ledger.getWait(m)), /MOBILE_DISTRIBUTION_NOT_AUTOMATED/); assert.equal(decisions(h, m), 1); assert.equal(h.ledger.db.prepare('SELECT decision FROM release_decisions WHERE task_id=?').get(m).decision, 'mobile_distribution_required')
  assert.equal(prodDispatches(h).length, 0); h.close()
})

test('F-3 crash recovery: the process dies INSIDE the follow-up transaction; the reopened ledger has no decision row, and the restarted controller completes the task exactly once', async () => {
  const root = tmp('dh37-f3-crash-'); let h = await rh({ root, p9: true }); const d = docs(h)
  h.release.completeWithoutRelease = () => { throw boom('SIM_CRASH') }
  let crashed = false; try { await h.drive({ until: () => false, maxRounds: 900 }) } catch (e) { crashed = e?.code === 'SIM_CRASH' }
  assert.ok(crashed, 'the simulated crash propagated (never swallowed by the failure handler)'); assert.equal(decisions(h, d), 0); assert.equal(st(h, d), 'merged'); const clock = h.clock; h.close()
  h = await rh({ root, clock, p9: true })
  assert.equal(decisions(h, d), 0, 'a crash mid-transaction leaves nothing behind'); assert.ok((await h.drive({ until: until(h, d, 'completed'), maxRounds: 600 })).done && st(h, d) === 'completed', st(h, d))
  assert.equal(decisions(h, d), 1); assert.equal(completions(h, d), 1); assert.equal(count(h, "SELECT COUNT(*) c FROM task_events WHERE task_id=? AND to_state='completed'", d), 1); h.close()
})

test('F-3 stranded row (pre-atomic crash window / a suspension that ended): a decision row with the task still `merged` is re-driven from a FRESH reader document, once; nothing is duplicated', async () => {
  const h = await rh({ p9: true }); const d = docs(h); const realDecide = h.release.decide.bind(h.release); h.release.decide = async () => ({ progressed: false })
  assert.ok((await h.drive({ until: () => st(h, d) === 'merged', maxRounds: 900 })).done)
  const rc = h.ledger.db.prepare('SELECT * FROM merge_receipts WHERE task_id=?').get(d)
  h.ledger.db.prepare("INSERT INTO release_decisions(task_id,merge_commit_sha,decision,classification_json,evidence_id,decided_at) VALUES (?,?,?,?,?,?)").run(d, rc.merge_commit_sha, 'no_release_required', '{}', 'ev-stranded', 1) // the old crash window: row committed, follow-up never applied
  h.release.decide = realDecide
  assert.ok((await h.drive({ until: until(h, d, 'completed'), maxRounds: 600 })).done && st(h, d) === 'completed', st(h, d))
  assert.equal(decisions(h, d), 1, 'the existing row is kept (INSERT OR IGNORE), not duplicated'); assert.equal(completions(h, d), 1)
  // idempotent: deciding again after completion changes nothing
  const before = [decisions(h, d), completions(h, d), count(h, 'SELECT COUNT(*) c FROM task_events WHERE task_id=?', d)]
  assert.equal((await h.release.decide(d)).progressed ?? false, false); assert.deepEqual([decisions(h, d), completions(h, d), count(h, 'SELECT COUNT(*) c FROM task_events WHERE task_id=?', d)], before); h.close()
})

// D3.9-F1 (doc 76 §5, mandatory acceptance condition A). This was ONE test with three sequential authority-boundary checks. Step 2 asserted the PRE-P9 refusal under "the authoritative lifecycle" — which, after the owner-authorized
// integration, is the integrated P9 lifecycle — so it failed FIRST and, because a failed assertion ends the test, it MASKED the execution of step 3 (the production-required merge restriction). They are now independent, separately
// named tests: a failure in any one — including the labelled HISTORICAL pre-P9 one — can no longer hide another. Every test prints the authority configuration it ran under in its title. The tests are config-driven exactly like the rest of
// this file: under DH3_AUTHORITY_CONFIG=integrated they run on the repository's OWN authority and lifecycle (nothing reconstructed, no proposal reducer — asserted below); under the default / p8 configuration they run on the labelled
// historical reconstruction. The pre-P9 refusal runs ONLY on the explicitly labelled `p8_pre_p9` configuration (the historical P8 authority the D3.7 suites were written for + the pre-P9 lifecycle, the D3.9 chain reversed on a digest-verified disposable copy), in every mode.
const INTEGRATED_MODE = AUTHORITY_CONFIG === 'integrated'
/** Shows WHICH configuration a harness really is: the integrated mode must be the repository's own authority + lifecycle (no PROPOSAL_UNDER_TEST reducer); a historical mode must be labelled as such. */
const configProof = (h) => { if (INTEGRATED_MODE) { assert.equal(h.ledger.proposal, false, 'integrated: the ledger runs the REPOSITORY lifecycle (no proposal reducer)'); assert.match(h.label, /^AUTHORITATIVE_TEST_ACTIVATION/, 'integrated: the repository authority itself, not P8 / P8v2') } else assert.match(h.label, /^P8/, 'historical: the labelled P8 / P8v2 reconstruction') }

test(`F-3 authority boundary (1) [${AUTHORITY_CONFIG}]: a row that DISAGREES with the reader-verified decision is never acted on (terminal suspension, recorded); a forged no-release row cannot complete a production-required API change`, async () => {
  // forged "no release required" row for an API change that the reader classifies as release_required
  const h = await rh({ p9: true }); configProof(h); const a = api(h, 'a'); const realDecide = h.release.decide.bind(h.release); h.release.decide = async () => ({ progressed: false })
  await h.drive({ until: () => st(h, a) === 'merged', maxRounds: 900 }); const rc = h.ledger.db.prepare('SELECT * FROM merge_receipts WHERE task_id=?').get(a)
  h.ledger.db.prepare("INSERT INTO release_decisions(task_id,merge_commit_sha,decision,classification_json,evidence_id,decided_at) VALUES (?,?,?,?,?,?)").run(a, rc.merge_commit_sha, 'no_release_required', '{}', 'ev-forged', 1)
  h.release.decide = realDecide; await h.drive({ until: () => !!h.ledger.getSuspension(a), maxRounds: 200 })
  assert.equal(h.ledger.getSuspension(a)?.cause, 'RELEASE_DECISION_ROW_MISMATCH'); assert.equal(h.ledger.getSuspension(a).disposition, 'terminal'); assert.notEqual(st(h, a), 'completed'); assert.equal(prodDispatches(h).length, 0)
  assert.equal(count(h, "SELECT COUNT(*) c FROM task_events WHERE task_id=? AND to_state='completed'", a), 0, 'the forged row produced no completion transition'); assert.equal(completions(h, a), 0, 'and no completion notification')
  assert.equal(count(h, "SELECT COUNT(*) c FROM recovery_history WHERE task_id=? AND kind='release_decision_row_mismatch'", a), 1); h.close()
})

test(`F-3 authority boundary (2) [${AUTHORITY_CONFIG}]: a GENUINE reader-verified no-release decision (docs only) follows the P9 lifecycle: the explicit merged -> completed edge with reason NO_RELEASE_REQUIRED, exactly once, with no deployment evidence and no production dispatch`, async () => {
  const g = await rh({ p9: true }); configProof(g); const d = docs(g, 'e')
  assert.ok((await g.drive({ until: until(g, d, 'completed'), maxRounds: 600 })).done && st(g, d) === 'completed', `${st(g, d)} ${g.ledger.getSuspension(d)?.cause ?? ''}`)
  assert.equal(g.ledger.db.prepare('SELECT decision FROM release_decisions WHERE task_id=?').get(d).decision, 'no_release_required'); assert.equal(g.ledger.getSuspension(d), null)
  assert.equal(count(g, "SELECT COUNT(*) c FROM task_events WHERE task_id=? AND from_state='merged' AND to_state='completed'", d), 1, 'exactly one merged -> completed transition'); assert.match(JSON.stringify(g.ledger.db.prepare("SELECT event_json FROM task_events WHERE task_id=? AND to_state='completed'").get(d)), /NO_RELEASE_REQUIRED/, 'by the explicit P9 reason')
  assert.equal(completions(g, d), 1, 'announced exactly once'); assert.equal(prodDispatches(g).length, 0); assert.equal(count(g, 'SELECT COUNT(*) c FROM releases'), 0, 'no release identity was manufactured'); g.close()
})

test('F-3 authority boundary (2h) [HISTORICAL p8_pre_p9, labelled]: under the PRE-P9 lifecycle (the D3.9 chain reversed on a digest-verified copy, with the historical P8 authority the D3.7 suites were written for) a genuine docs no-release decision still fails closed — technical suspension NO_RELEASE_COMPLETION_REQUIRES_P9, never `completed`, not re-driven in a loop', async () => {
  const g = await rh({ config: 'p8_pre_p9' }); assert.match(g.label, /^P8_PROPOSAL_TEST_ACTIVATION\+PRE_P9_LIFECYCLE\(HISTORICAL\)/, 'this is the labelled HISTORICAL configuration, in every mode'); assert.equal(g.ledger.proposal, true, 'the pre-P9 lifecycle is a labelled PROPOSAL_UNDER_TEST reducer (temp-only), never the repository lifecycle')
  const d = docs(g, 'e'); await g.drive({ until: () => !!g.ledger.getSuspension(d) || st(g, d) === 'completed', maxRounds: 600 })
  assert.equal(g.ledger.getSuspension(d)?.cause, 'NO_RELEASE_COMPLETION_REQUIRES_P9'); assert.notEqual(st(g, d), 'completed'); const n0 = decisions(g, d); await g.drive({ maxRounds: 40 }); assert.equal(decisions(g, d), n0, 'the held task is not re-driven in a loop'); assert.equal(completions(g, d), 0); g.close()
})

test(`F-3 authority boundary (3) [${AUTHORITY_CONFIG}]: a production-required release_required merge is NEVER completed by the decision path — it stays merged while the release planner is held (no completion, no notification, no dispatch); restoring the planner permits simulated completion ONLY through a verified-healthy release, exactly once`, async () => {
  const k = await rh(); configProof(k); const x = api(k, 'x'); const realPlan = k.release.plan.bind(k.release); k.release.plan = async () => null // the planner is HELD
  await k.drive({ maxRounds: 400, until: () => st(k, x) === 'merged' && decisions(k, x) === 1 }); await k.drive({ maxRounds: 40 })
  assert.equal(k.ledger.db.prepare('SELECT decision FROM release_decisions WHERE task_id=?').get(x).decision, 'release_required', 'the reader-verified decision is release_required')
  assert.equal(st(k, x), 'merged', 'the decision follow-up leaves it to the planner'); assert.equal(completions(k, x), 0, 'no completion notification'); assert.equal(count(k, "SELECT COUNT(*) c FROM task_events WHERE task_id=? AND to_state='completed'", x), 0, 'no completion transition')
  assert.equal(prodDispatches(k).length, 0, 'no production dispatch at all during the held-planner negative-control period'); assert.equal(count(k, 'SELECT COUNT(*) c FROM releases'), 0, 'and no release identity exists yet'); assert.equal(k.ledger.getSuspension(x), null, 'held, not suspended: nothing was concluded')
  k.release.plan = realPlan; assert.ok((await k.drive({ until: until(k, x, 'completed'), maxRounds: 900 })).done)
  assert.equal(count(k, "SELECT COUNT(*) c FROM release_tasks rt JOIN releases r ON r.release_id=rt.release_id WHERE rt.task_id=? AND r.state='verified_healthy'", x), 1, 'completed ONLY through a verified-healthy release that contains it')
  assert.equal(prodDispatches(k, 'production-release.yml').length, 1, 'exactly one (simulated) release request'); assert.equal(completions(k, x), 1, 'completion announced exactly once'); assert.equal(count(k, "SELECT COUNT(*) c FROM task_events WHERE task_id=? AND to_state='completed'", x), 1, 'one completion transition'); k.close()
})

test('F-3 failure handling: a persistently failing follow-up is isolated (the tick and the other tasks keep running), backs off, becomes an observable technical suspension, and the range it leaves unclassified is REFUSED by the reader (fail closed, observable) — never released', async () => {
  const h = await rh({ p9: true }); const d = docs(h); const a = api(h, 'a')
  h.release.completeWithoutRelease = () => { throw boom('ALWAYS_FAILS') }
  let suspendedSeen = false
  const r = await h.drive({ until: () => !!h.ledger.getSuspension(a), maxRounds: 1800, onRound: () => { if (h.ledger.getSuspension(d)?.cause === 'RELEASE_FOLLOWUP_FAILING') suspendedSeen = true } })
  assert.ok(r.done, `a=${st(h, a)} d=${st(h, d)} errors=${errors(h, d)}`)
  assert.ok(suspendedSeen, 'after the bound the failure is an OBSERVABLE technical suspension, not an endless silent retry'); assert.equal(errors(h, d), RELEASE_DEFAULTS.maxFollowUpFailures, 'exactly the bound, then it stops being retried')
  assert.equal(decisions(h, a), 1, 'the failing task did not stop the others from being decided'); assert.equal(decisions(h, d), 0, 'every attempt rolled back'); assert.equal(completions(h, d), 0)
  assert.equal(h.ledger.getSuspension(a).cause, 'RELEASE_ADMISSION_NOT_RECOVERED'); assert.deepEqual(h.ledger.getSuspension(a).diagnostics.codes, ['ISSUER.INCLUDED_DECISION_MISSING'], 'the reader refused the range whose change is unclassified')
  assert.equal(prodDispatches(h).length, 0, 'fail closed: nothing was released'); h.close()
})
