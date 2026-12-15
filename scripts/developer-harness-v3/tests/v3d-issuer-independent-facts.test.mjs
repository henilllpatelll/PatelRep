// V3 activation WP-D — G-ISSUER-INDEPENDENT-FACTS: the delivery_verifier issuer composed for the READER ACCOUNT accepts remote facts only from a reader fact source (branded views), candidate facts only from the
// reader's own git facts, requests that carry IDENTIFIERS only, and re-derives the delivery branch from the task id. SIMULATED harness (d37-helpers), synthetic keys only.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { rh, api, st, tmp } from './d37-helpers.mjs'
import { DeliveryIssuer } from '../orchestrator/issuer/delivery-issuer.mjs'
import { verifyRemoteObservation } from '../orchestrator/delivery/observation.mjs'
import { branchFor } from '../orchestrator/delivery/state.mjs'
import { ISSUER_PARAM_KEYS, checkIssuerParams, createReaderFactSource, createReaderGitFacts, isReaderFactSource, isReaderView } from '../orchestrator/reader/reader-facts.mjs'
import { CheckpointStore } from '../orchestrator/issuer/checkpoint-signer.mjs'
import { createIndependentDeliveryIssuer } from '../orchestrator/issuer/independent-issuer.mjs'

async function world() {
  const h = await rh(); const id = api(h)
  await h.drive({ until: () => !!h.ledger.delivery(id)?.pr_number || ['completed', 'blocked'].includes(st(h, id)), maxRounds: 600 })
  const v = h.issuers.delivery_verifier; const repository = v.reader.view().repository
  const source = createReaderFactSource({ read: () => v.reader.view(), jobLog: (r, a) => v.reader.jobLog(r, a), mergeSettings: () => v.reader.mergeSettings(), repository })
  const dir = tmp('v3d-iif-'); const store = CheckpointStore.initialize(path.join(dir, 'state'), { ledgerIdentity: h.ledger.meta('ledger_id') })
  const make = (over = {}) => createIndependentDeliveryIssuer({ identity: 'delivery_verifier', keyId: v.keyId, keyDir: v.keyDir, ledger: v.ledger, policy: v.policy, clock: v.clock, storeFile: path.join(dir, `s-${Math.random().toString(16).slice(2)}.sqlite`),
    extensions: v.extensions, readerSource: source, gitFacts: createReaderGitFacts(v.facts), checkpointStore: store, ...over })
  return { h, id, v, repository, source, store, make, dir }
}

test('WP-D: only a reader-minted source and the reader\'s own git facts compose an independent issuer; look-alikes and overrides are refused', async () => {
  const w = await world(); const { v } = w
  try {
    const iss = w.make(); assert.equal(iss.independentFacts, true); assert.ok(isReaderFactSource(iss.reader)); iss.close()
    const lookAlike = { view: () => v.reader.view(), jobLog: () => null }
    assert.throws(() => w.make({ readerSource: lookAlike }), (e) => e.code === 'ISSUER.READER_NOT_INDEPENDENT', 'a controller-built {view()} is never a reader source')
    assert.throws(() => w.make({ gitFacts: v.facts }), (e) => e.code === 'ISSUER.FACTS_NOT_INDEPENDENT', 'an unbranded facts object is refused')
    assert.throws(() => w.make({ checkpointStore: { latest: () => null, put: () => ({ ok: true }) } }), (e) => e.code === 'ISSUER.CHECKPOINT_STORE_NOT_DURABLE')
    for (const k of ['reader', 'facts', 'independentFacts']) assert.throws(() => createIndependentDeliveryIssuer({ identity: 'delivery_verifier', readerSource: w.source, gitFacts: createReaderGitFacts(v.facts), checkpointStore: w.store, [k]: k === 'independentFacts' ? false : lookAlike }), (e) => e.code === `ISSUER.INDEPENDENCE_OVERRIDE_REFUSED:${k}`, k)
    assert.throws(() => w.make({ identity: 'trusted_publisher' }), (e) => e.code === 'ISSUER.IDENTITY_NOT_THE_READER')
    assert.throws(() => new DeliveryIssuer({ identity: 'delivery_verifier', keyId: v.keyId, keyDir: v.keyDir, ledger: v.ledger, policy: v.policy, reader: lookAlike, facts: v.facts, storeFile: path.join(w.dir, 'x.sqlite'), independentFacts: true }), (e) => e.code === 'ISSUER.READER_NOT_INDEPENDENT', 'the issuer itself refuses too')
  } finally { w.h.close() }
})

test('WP-D: reader views are branded, frozen DATA of this repository; malformed / foreign / unreadable reads fail closed and a rate limit stays a rate limit', async () => {
  const w = await world()
  try {
    const view = w.source.view(); assert.ok(isReaderView(view)); assert.equal(isReaderView(structuredClone(view)), false, 'a copy of a view is not a reader view'); assert.ok(Object.isFrozen(view) && Object.isFrozen(view.runs))
    assert.throws(() => { 'use strict'; view.main = 'f'.repeat(40) }, TypeError)
    const base = structuredClone(view); const mk = (f) => createReaderFactSource({ read: f, repository: w.repository })
    assert.throws(() => mk(() => ({ ...base, repository: 'someone/else' })).view(), (e) => e.code === 'READER.VIEW_NOT_THIS_REPOSITORY')
    for (const bad of [null, [], 'x', { ...base, runs: undefined }, { ...base, main: 'not-a-sha' }, { ...base, refs: [] }, { ...base, jobs: {} }]) assert.throws(() => mk(() => bad).view(), (e) => e.code === 'READER.VIEW_MALFORMED')
    assert.throws(() => mk(() => { throw new Error('token ghp_x leaked') }).view(), (e) => e.code === 'READER.VIEW_UNAVAILABLE' && !/ghp_/.test(e.message))
    assert.throws(() => mk(() => { throw Object.assign(new Error('rl'), { rate_limited: true, reset_at: 77 }) }).view(), (e) => e.rate_limited === true && e.reset_at === 77)
    assert.throws(() => mk(() => { const o = { ...base }; o.self = o; return o }).view(), (e) => e.code === 'READER.VIEW_MALFORMED', 'not JSON data')
    assert.throws(() => createReaderFactSource({ read: () => base, repository: 'bad repo' }), (e) => e.code === 'READER.SOURCE_NOT_CONFIGURED')
    assert.equal(w.source.jobLog(-1, 1), null); assert.equal(w.source.jobLog(1, 0), null)
  } finally { w.h.close() }
})

test('WP-D: a request carries IDENTIFIERS only — a controller-supplied view, check list, SHA, branch or object is refused before any read; the legacy issuer ignored them', async () => {
  const w = await world(); const iss = w.make()
  try {
    assert.equal((await iss.handle('observe_delivery', { task_id: w.id })).ok, true, 'identifiers are accepted')
    for (const extra of [{ view: w.source.view() }, { checks: [] }, { head_sha: 'a'.repeat(40) }, { branch: 'dh3/other' }, { pr_number: 7 }, { candidate: {} }]) {
      const r = await iss.handle('observe_delivery', { task_id: w.id, ...extra }); assert.equal(r.ok, false); assert.equal(r.code, 'ISSUER.CONTROLLER_FACT_REFUSED', JSON.stringify(Object.keys(extra)))
    }
    for (const bad of [{ task_id: { evil: 1 } }, { task_id: ['x'] }, { run_id: 'one' }, { attempt: -1 }, { after_index: 1.5 }]) assert.equal((await iss.handle('ci_failure_details', bad)).code, 'ISSUER.CONTROLLER_FACT_REFUSED', JSON.stringify(bad))
    assert.equal((await iss.handle('observe_main', 'x')).code, 'ISSUER.CONTROLLER_FACT_REFUSED')
    assert.deepEqual(checkIssuerParams('observe_main', undefined), { ok: true }); assert.deepEqual(Object.keys(ISSUER_PARAM_KEYS).sort(), ['after_index', 'attempt', 'intent_id', 'recovery_id', 'release_id', 'run_id', 'task_id'])
    const legacy = w.v; assert.equal((await legacy.handle('observe_delivery', { task_id: w.id, head_sha: 'a'.repeat(40) })).ok, true, 'control: the legacy (controller-composed) issuer silently accepted the extra fact')
  } finally { iss.close(); w.h.close() }
})

test('WP-D: the delivery branch is RE-DERIVED from the task id; a controller row naming another branch is refused (the legacy issuer followed it)', async () => {
  const w = await world(); const iss = w.make()
  try {
    assert.equal(w.h.ledger.delivery(w.id).branch, branchFor(w.id), 'control: the row is the derived branch')
    const ok = await iss.handle('observe_delivery', { task_id: w.id }); assert.equal(ok.ok, true)
    const v = verifyRemoteObservation(ok.envelope, { policy: w.v.policy, now: w.v.clock() }); assert.equal(v.ok, true, 'the independent issuer signs observations the controller verifies'); assert.equal(v.observation.details.branch, branchFor(w.id))
    for (const r of w.h.ledger.db.prepare("SELECT name FROM sqlite_master WHERE type='trigger' AND tbl_name='deliveries'").all()) w.h.ledger.db.exec(`DROP TRIGGER ${r.name}`) // a TAMPERED controller ledger (the immutability trigger removed)
    w.h.ledger.db.prepare('UPDATE deliveries SET branch=? WHERE task_id=?').run('dh3/someone-elses-branch', w.id)
    assert.equal((await iss.handle('observe_delivery', { task_id: w.id })).code, 'ISSUER.DELIVERY_BRANCH_NOT_DERIVED')
    assert.equal((await iss.handle('issue_ci_gate', { task_id: w.id })).code, 'ISSUER.DELIVERY_BRANCH_NOT_DERIVED')
    const leg = await w.v.handle('observe_delivery', { task_id: w.id }); assert.equal(leg.ok, true); assert.equal(leg.envelope.payload.details.branch, 'dh3/someone-elses-branch', 'control: the legacy issuer read whatever branch the row named')
  } finally { iss.close(); w.h.close() }
})
