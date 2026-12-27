// Gamma C-8 (F-3 consequences, B-A2) — the LIVE-PROVENANCE production path END TO END through the implemented components: the reader (reader-handlers + production-view + remote-state + a reader fact source
// declared 'live', tests/support/live-release-reader.mjs) over a fake GitHub REST service of the simulated world (tests/support/fake-github-world.mjs: runs without inputs, run names, actors, attempts, p10-claim tags
// and their objects, authenticated artifacts, releases, runtime identities), the issuer (DeliveryIssuer + release-reader extension: signed admissions labelled LIVE, signed observations with the reader's attested
// acquisitions), the REAL P10 workflow verifier inside the simulated workflow (it accepts only a live, reader-signed admission) and the simulated workflow's create-only claim, the controller's evidence
// verification (observation.mjs), durable reconciliation (ledger intents, remote_observations, fenceAbsenceProven) and the release controller (release states, retry by a NEW request id, the production
// reservation). Scenarios: T-3 delayed claim, T-4 deleted completed run, T-6 cancellation before the claim, genuine absence; negatives: stale and replayed evidence, a wrong workflow blob, an incomplete
// observation, invalid claim provenance, an admission mismatch. Everything SIMULATED: temp ledgers, generated TEST keys, no network. C-17 (exclusive claim provenance) is NOT established anywhere: the issuer
// passes claimProvenanceExclusive=false, so claim-only states are HELD (R-G-1 stays an activation obligation).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { rh, api, st, stopped, prodDispatches } from './d37-helpers.mjs'
import { attachLiveReader } from './support/live-release-reader.mjs'
import { decodeAdmissionArtifact } from '../../production-v3-request.mjs'

const HOUR = 3_600_000; const MIN = 60_000
const one = (h, sql, ...a) => h.ledger.db.prepare(sql).get(...a)
const intents = (h) => h.ledger.db.prepare("SELECT * FROM action_intents WHERE action='production_release' ORDER BY created_at").all()
const blocks = (h) => JSON.stringify(h.ledger.db.prepare("SELECT payload_json FROM outbox WHERE kind='genuine_blocker'").all())
const reservation = (h) => one(h, "SELECT state FROM release_reservations WHERE kind='production' ORDER BY acquired_at DESC LIMIT 1")?.state ?? null
const releaseRuns = (h) => h.production.s.runs.filter((r) => r.workflow.endsWith('production-release.yml'))
const deployed = (h) => releaseRuns(h).filter((r) => h.production.s.artifacts[r.id]?.['production-release-evidence']?.disposition === 'released' || r.plan?.ev?.disposition === 'released')
const obsOf = (h, intentId) => h.ledger.db.prepare('SELECT state, read_id, observed_at FROM remote_observations WHERE intent_id=? ORDER BY observed_at').all(intentId)
const PROD = Object.freeze({ v3Mode: true, p10Verifier: true, p10Claims: true })

/** a release harness whose task is driven to `merged` on the labelled simulated reader (engine, delivery, merge only), then served by the LIVE reader from the release stage on */
async function liveAtRelease({ prod = {}, gh = {}, faults = {}, maxViewAgeMs = null } = {}) {
  const h = await rh({ prod: { ...PROD, ...prod }, gh }); const a = api(h)
  for (let i = 0; i < 1200 && st(h, a) !== 'merged' && !stopped(h, a); i += 1) { const x = await h.engine.tick(); const y = await h.delivery.tick(); const z = await h.merge.tick(); if (!x.progressed && !y.progressed && !z.progressed) h.clock.advance(5 * MIN) }
  assert.equal(st(h, a), 'merged', `not merged: ${st(h, a)} ${JSON.stringify(h.ledger.getSuspension(a)?.diagnostics?.codes ?? null)}`)
  const live = attachLiveReader(h, { faults, ...(maxViewAgeMs ? { maxViewAgeMs } : {}) })
  return { h, a, live }
}

test('Gamma C-8 baseline: from the release stage on, the LIVE reader admits (simulated:false), the REAL P10 verifier accepts only that live admission, the workflow claims it, the live effect rule binds run + claim to the retained admission, and the release completes — exactly one production run', async () => {
  const { h, a, live } = await liveAtRelease()
  const r = await h.drive({ until: () => st(h, a) === 'completed' || stopped(h, a), maxRounds: 2500 })
  assert.ok(r.done && st(h, a) === 'completed', `${st(h, a)} ${h.ledger.getSuspension(a)?.cause ?? ''} ${blocks(h).slice(0, 300)} ${JSON.stringify(live.refreshes().filter((x) => !x.ok).slice(0, 3))}`)
  const runs = releaseRuns(h); assert.equal(runs.length, 1, 'exactly one production run'); assert.equal(runs[0].p10, 'OK', 'the REAL verifier accepted the request outright (not the simulation label)')
  const art = decodeAdmissionArtifact(prodDispatches(h, 'production-release.yml')[0].inputs.admission_artifact); assert.equal(art.ok, true); assert.equal(art.document.simulated, false, 'a LIVE admission')
  assert.ok(h.production.s.claims[art.document.request_id], 'claimed by the workflow before production')
  const i = intents(h); assert.equal(i.length, 1); assert.equal(i[0].status, 'reconciled_succeeded', 'a dispatch answer (204) never confirms: the run was reconciled from the reader\'s signed read')
  assert.ok(live.refreshes().length > 0 && live.refreshes().every((x) => x.ok), 'every served request came after a successful live refresh')
  const signed = live.refreshes().filter((x) => x.op === 'observe_intent' && x.served); assert.ok(signed.length >= 1)
  for (const s of signed) { assert.equal(s.state, 'present'); assert.equal(s.details.admission_digest, i[0].params_json && JSON.parse(i[0].params_json).admission_digest, 'the LIVE rule authenticated the run against the retained admission'); assert.match(s.read_id, /^acq-[0-9a-f]{32}$/) }
  assert.ok(signed.some((s) => s.details.claim?.exact === true && s.details.claim.run_id === String(runs[0].id)), 'the claim names exactly this run (lossless string id)')
  assert.ok(obsOf(h, i[0].intent_id).every((o) => o.state === 'present'))
  assert.equal(one(h, 'SELECT state FROM releases').state, 'verified_healthy'); assert.equal(reservation(h), 'released')
  h.close()
})

const VU = (i) => JSON.parse(i.params_json).valid_until
const AD = (i) => JSON.parse(i.params_json).admission_digest
const REQ = (i) => JSON.parse(i.params_json).request_id
/** set ONCE, when the first production intent turns uncertain: `fn(intent)` mutates the fake's faults (what the reader can see from then on) */
const onUncertain = (h, fn) => { let done = false; return async () => { if (done) return; const i = intents(h)[0]; if (i?.status === 'uncertain') { done = true; await fn(i) } } }
const signedReads = (live) => live.refreshes().filter((x) => x.op === 'observe_intent' && x.served)
const settle = (h, a) => () => st(h, a) === 'completed' || stopped(h, a)

test('Gamma C-8 T-3 delayed claim: the dispatch answer is lost and the claim tag becomes visible only HOURS after valid_until; the run is read PRESENT at every counted read (never absence), no request is rotated, exactly ONE production effect, and production stays owned until verified', async () => {
  const { h, a, live } = await liveAtRelease({ prod: { claimDelayMs: 3 * HOUR } }); h.github.inject('dispatch_workflow', 'lose_response')
  const hook = onUncertain(h, (i) => { live.world.faults.readsFailUntil = VU(i) + 7 * MIN }) // the first successful read happens only after valid_until + grace
  const held = []; const r = await h.drive({ until: settle(h, a), maxRounds: 3000, onRound: async () => { await hook(); if (releaseRuns(h).length && st(h, a) !== 'completed') held.push(reservation(h)) } })
  assert.ok(r.done && st(h, a) === 'completed', `${st(h, a)} ${blocks(h).slice(0, 300)}`)
  const i = intents(h); assert.equal(i.length, 1, 'no rotation: one request, one intent'); assert.equal(i[0].status, 'reconciled_succeeded'); assert.equal(one(h, "SELECT COUNT(*) c FROM production_recoveries WHERE strategy='retry_release'").c, 0)
  const reads = signedReads(live).filter((x) => x.params.intent_id === i[0].intent_id); assert.ok(reads.length >= 1)
  assert.ok(reads.every((x) => x.state === 'present'), 'PRESENT at every signed read')
  assert.ok(live.refreshes().some((x) => x.op === 'observe_intent' && x.refusal === 'READER.VIEW_PREDATES_EFFECT'), 'a cached snapshot taken before the dispatch was REFUSED, never signed (it says nothing about the effect)'); assert.ok(reads.some((x) => x.at > VU(i[0]) + 5 * MIN && x.details.claim === undefined), 'a read after valid_until + grace with the claim NOT yet visible is still presence (the run, bound to the retained admission)')
  assert.ok(obsOf(h, i[0].intent_id).every((o) => o.state !== 'absent'), 'the ledger never recorded an absent read')
  assert.equal(prodDispatches(h, 'production-release.yml').length, 1); assert.equal(releaseRuns(h).length, 1); assert.equal(deployed(h).length, 1, 'exactly one production effect')
  assert.ok(held.length && held.every((s) => s === 'held' || s === 'unresolved'), 'production stayed owned while the effect was open'); assert.equal(reservation(h), 'released', 'released only after verification')
  h.close()
})

test('Gamma C-8 T-4 deleted completed run: the run completed (and deployed), then vanished from the listing with its artifacts; the durable claim remains — the controller never reads that as absence: claim-only is HELD (C-17 not established), owner-blocked, production stays owned, nothing is dispatched again', async () => {
  const { h, a, live } = await liveAtRelease(); h.github.inject('dispatch_workflow', 'lose_response')
  let deletedAt = null
  const hook = onUncertain(h, (i) => { live.world.faults.readsFailUntil = i.dispatched_at + 40 * MIN }) // the reader is down while the run completes and is deleted
  const r = await h.drive({ until: () => stopped(h, a) || st(h, a) === 'completed', maxRounds: 3000, onRound: async () => { await hook(); const run = releaseRuns(h)[0]; if (run?.status === 'completed' && deletedAt === null) { h.production.deleteRun(run.id); deletedAt = h.clock.now() } } })
  void r; assert.ok(deletedAt !== null, 'the run completed and was deleted'); assert.equal(st(h, a), 'blocked', `${st(h, a)} ${blocks(h).slice(0, 200)}`); assert.match(blocks(h), /REMOTE_CONFLICT:production_release|PRODUCTION_REMOTE_CONFLICT/, 'whoever reconciles the intent (delivery or release controller) owner-blocks the conflict')
  const i = intents(h); assert.equal(i.length, 1); assert.notEqual(i[0].status, 'reconciled_absent', 'missing run visibility is never authenticated absence')
  const reads = signedReads(live).filter((x) => x.params.intent_id === i[0].intent_id && x.at >= deletedAt); assert.ok(reads.length >= 1)
  for (const x of reads) { assert.equal(x.state, 'conflict'); assert.equal(x.details.claim_only, true); assert.equal(x.details.completion_unproven, true); assert.equal(x.details.claim_provenance_unverified, true, 'R-G-1/C-17: no exclusive claim authority established') }
  assert.deepEqual(reads[0].details.runs, [], 'no run listed any more')
  h.clock.advance(6 * HOUR); await h.drive({ maxRounds: 200 })
  assert.equal(prodDispatches(h, 'production-release.yml').length, 1, 'no replacement dispatch'); assert.equal(intents(h).length, 1); assert.ok(['held', 'unresolved'].includes(reservation(h)), 'production stays owned'); assert.equal(deployed(h).length, 1)
  h.close()
})

test('Gamma C-8 T-6 cancellation before the claim: a cancel requested after verification and before the claim is NOT termination and NOT absence — the run stays present and owned while cancelling; only after the reader sees it terminal (cancelled, no artifact, nothing deployed) does recovery proceed, and production is released only on an observed idle production', async () => {
  const { h, a, live } = await liveAtRelease({ prod: { cancelBeforeClaim: { cancellingMs: 50 * MIN } } })
  const during = []; let terminalAt = null
  await h.drive({ until: settle(h, a), maxRounds: 4000, onRound: async () => { const run = releaseRuns(h)[0]; if (!run) return; if (run.status !== 'completed') during.push({ reservation: reservation(h), dispatches: prodDispatches(h, 'production-release.yml').length, release: one(h, 'SELECT state FROM releases').state }); else terminalAt ??= run.completed_at } })
  const first = releaseRuns(h)[0]; assert.equal(first.conclusion, 'cancelled'); assert.ok(first.cancel_requested_at && first.completed_at - first.cancel_requested_at === 50 * MIN, 'the cancel request preceded termination by the whole cancelling period')
  assert.equal(h.production.s.claims?.[first.inputs.automation_source_run_id], undefined, 'cancelled BEFORE the claim')
  assert.ok(during.length > 5, 'reads happened while the run was cancelling'); assert.ok(during.every((d) => d.dispatches === 1 && ['held', 'unresolved'].includes(d.reservation) && !['verified_healthy', 'recovered', 'failed'].includes(d.release)), 'while cancelling: owned, nothing re-dispatched, nothing concluded')
  const i0 = intents(h)[0]; const reads = signedReads(live).filter((x) => x.params.intent_id === i0.intent_id); assert.ok(reads.length >= 1 && reads.every((x) => x.state === 'present'), 'the cancelling run is PRESENT, never absent')
  const later = prodDispatches(h, 'production-release.yml').slice(1); assert.ok(later.every((d) => d.at >= terminalAt), 'any later dispatch only after the cancelled run was terminal')
  if (later.length) assert.notEqual(later[0].inputs.automation_source_run_id, first.inputs.automation_source_run_id, 'a NEW request id')
  assert.ok(deployed(h).length <= 1, 'at most one production deployment'); assert.equal(h.production.s.runtime.sha === first.inputs.release_sha && deployed(h).length === 0, false, 'the cancelled run touched nothing')
  h.close()
})

test('Gamma C-8 genuine absence: a dispatch that never reached GitHub is proven absent ONLY from complete, independently acquired reads after valid_until + grace, spaced, each attested with the exact admission and the pinned release fence; then ONE bounded replacement under a NEW request id and a fresh admission — exactly one production run', async () => {
  const { h, a, live } = await liveAtRelease(); h.github.inject('dispatch_workflow', 'timeout_before')
  let absentAt = null; const r = await h.drive({ until: settle(h, a), maxRounds: 4000, onRound: () => { if (absentAt === null && intents(h)[0]?.status === 'reconciled_absent') absentAt = h.clock.now() } })
  assert.ok(r.done && st(h, a) === 'completed', `${st(h, a)} ${blocks(h).slice(0, 300)}`)
  const [first, ...rest] = intents(h); assert.equal(first.status, 'reconciled_absent'); assert.ok(rest.length >= 1); assert.notEqual(REQ(rest.at(-1)), REQ(first), 'a NEW request id'); assert.ok(VU(rest.at(-1)) > VU(first), 'a fresh admission validity')
  assert.ok(absentAt >= VU(first) + 5 * MIN + 60_000, 'never before valid_until + grace + separation')
  const reads = signedReads(live).filter((x) => x.params.intent_id === first.intent_id && x.state === 'absent'); const last = reads.at(-1)
  assert.ok(last.details.fence && last.details.fence.admission_digest === AD(first) && last.details.fence.blob_sha === '5e3e30b26a4088415680770f4e61ecaa07b840dc', 'the W8-pinned release definition, for THIS admission')
  const att = last.details.fenced_reads.filter((x) => x.acquired_at >= VU(first) + 5 * MIN); assert.ok(att.length >= 2, 'at least two counted reads'); assert.equal(new Set(att.map((x) => x.acquisition_id)).size, att.length, 'distinct acquisitions')
  assert.ok(att.every((x) => x.admission_digest === AD(first) && x.valid_until === VU(first) && x.blob_sha === last.details.fence.blob_sha), 'every counted read retains the admission and the fence'); assert.ok(att.at(-1).acquired_at - att[0].acquired_at >= 60_000, 'separated')
  assert.equal(releaseRuns(h).length, 1, 'exactly one run ever reached production'); assert.equal(one(h, "SELECT COUNT(*) c FROM production_recoveries WHERE strategy='retry_release'").c, 1, 'one bounded replacement')
  h.close()
})

// ------------------------------------------------------------------------------------------------ negatives (each through the same live reader, issuer, verifier, ledger and release controller)
test('Gamma C-8 negatives — wrong workflow blob, incomplete observation: a lost dispatch whose reads show an UNPINNED release definition at main, or a production listing that contradicts itself, is never proven absent — the intent stays uncertain, production stays owned (unresolved, announced once), nothing is re-dispatched', async () => {
  for (const [why, fault, expectRefused] of [['wrong workflow blob', (f) => { f.workflowBlobAtMain = { release: 'f'.repeat(40) } }, false], ['incomplete observation', (f) => { f.productionListingInconsistent = true }, true]]) {
    const { h, a, live } = await liveAtRelease(); h.github.inject('dispatch_workflow', 'timeout_before')
    const hook = onUncertain(h, () => fault(live.world.faults))
    await h.drive({ until: () => st(h, a) === 'blocked' || st(h, a) === 'completed', maxRounds: 3000, onRound: hook })
    h.clock.advance(3 * HOUR); await h.drive({ maxRounds: 300 })
    const i = intents(h); assert.equal(i.length, 1, `${why}: one intent`); assert.equal(i[0].status, 'uncertain', `${why}: absence never proven`); assert.equal(prodDispatches(h, 'production-release.yml').length, 0, `${why}: nothing reached production`)
    assert.ok(['held', 'unresolved'].includes(reservation(h)), `${why}: production owned`); assert.equal(one(h, "SELECT COUNT(*) c FROM recovery_history WHERE kind='production_effect_unresolved'").c, 1, `${why}: an observable owner block, once`)
    const late = live.refreshes().filter((x) => x.op === 'observe_intent' && x.at > VU(i[0]) + 5 * MIN)
    if (expectRefused) { assert.ok(late.length && late.every((x) => !x.ok && !x.served), `${why}: the refused view signs nothing`); assert.ok(late.some((x) => x.code === 'GITHUB.LISTING_INCOMPLETE')) }
    else { assert.ok(late.some((x) => x.served && x.state === 'absent')); assert.ok(late.filter((x) => x.served).every((x) => x.details.fence === undefined && x.details.fenced_reads.length === 0), `${why}: no fence is attested for an unpinned definition`) }
    h.close()
  }
})

test('Gamma C-8 negatives — replayed and stale evidence: a cached view re-signed while the remote is unreadable is the SAME acquisition (counted once, absence not proven from it); a signed observation older than its freshness bound is refused by the verifier', async () => {
  // (1) replay: a reader whose snapshot outlives its refreshes (the age bound is generous here ON PURPOSE): once ONE read after valid_until + grace succeeded, every refresh fails for 30 minutes and the cached
  // acquisition is re-signed at every reconciliation poll
  const { h, a, live } = await liveAtRelease({ maxViewAgeMs: 2 * HOUR }); void a; h.github.inject('dispatch_workflow', 'timeout_before'); let cut = null
  await h.drive({ maxRounds: 3000, until: () => cut !== null && h.clock.now() > cut + 25 * MIN, onRound: () => { const i = intents(h)[0]; if (!i || cut !== null) return; const ok = live.refreshes().find((x) => x.ok && x.served && x.op === 'observe_intent' && x.at >= VU(i) + 5 * MIN); if (ok) { cut = h.clock.now(); live.world.faults.readsFailUntil = cut + 30 * MIN } } })
  const i = intents(h)[0]; const after = live.refreshes().filter((x) => x.op === 'observe_intent' && x.served && x.at >= VU(i) + 5 * MIN)
  assert.ok(after.length >= 2, 're-signed several times'); assert.equal(new Set(after.map((x) => x.read_id)).size, 1, 'ONE acquisition, however often it is signed'); assert.equal(i.status, 'uncertain', 'absence is not proven from one acquisition')
  assert.equal(after.at(-1).details.fenced_reads.filter((x) => x.acquired_at >= VU(i) + 5 * MIN).length, 1, 'the reader attests it once')
  assert.equal(new Set(obsOf(h, i.intent_id).filter((o) => o.observed_at >= VU(i) + 5 * MIN).map((o) => o.read_id)).size, 1, 'the ledger holds one counted acquisition')
  // (2) stale evidence: the last signed observation, verified 11 minutes after its read, is refused; a view older than the reader's bound signs nothing
  const { verifyRemoteObservation } = await import('../orchestrator/delivery/observation.mjs')
  const o = await live.served.handle('observe_intent', { intent_id: i.intent_id }); assert.equal(o.ok, true)
  assert.equal(verifyRemoteObservation(o.envelope, { policy: h.policy, now: o.envelope.payload.observed_at + 60_000 }).ok, true, 'control: fresh')
  const stale = verifyRemoteObservation(o.envelope, { policy: h.policy, now: o.envelope.payload.observed_at + 11 * MIN }); assert.equal(stale.ok, false); assert.ok(stale.problems.includes('OBSERVATION.STALE'))
  live.world.faults.readsFailUntil = h.clock.now() + 4 * HOUR; h.clock.advance(3 * HOUR)
  const v = await live.served.handle('observe_intent', { intent_id: i.intent_id }); assert.equal(v.ok, false, 'a view older than the reader\'s bound signs nothing'); assert.match(JSON.stringify(v.more), /READER\.VIEW_STALE/)
  assert.equal(prodDispatches(h, 'production-release.yml').length, 0); h.close()
})

test('Gamma C-8 negatives — invalid claim provenance and admission mismatch: a claim naming another run, a claim that is not exactly the canonical document, or a claim for another admission makes the lost dispatch a CONFLICT (owner-blocked), never presence and never absence; nothing is re-dispatched', async () => {
  const swap = (doc, k, v) => { const d = JSON.parse(doc); d[k] = v; return `${JSON.stringify(Object.fromEntries(Object.keys(d).sort().map((x) => [x, d[x]])))}\n` }
  for (const [why, claimDoc] of [['claim names another run', (id, doc) => swap(doc, 'run_id', '99999')], ['not the canonical claim document', (id, doc) => doc.replace('{', '{ ')], ['claim for another admission', (id, doc) => swap(doc, 'admission_digest', 'e'.repeat(64))]]) {
    const { h, a, live } = await liveAtRelease({ faults: { claimDoc } }); h.github.inject('dispatch_workflow', 'lose_response')
    await h.drive({ until: () => stopped(h, a) || st(h, a) === 'completed', maxRounds: 3000 })
    assert.equal(st(h, a), 'blocked', `${why}: ${st(h, a)}`); assert.match(blocks(h), /REMOTE_CONFLICT/)
    const i = intents(h); assert.equal(i.length, 1); assert.notEqual(i[0].status, 'reconciled_succeeded', why); assert.notEqual(i[0].status, 'reconciled_absent', why)
    const c = signedReads(live).filter((x) => x.params.intent_id === i[0].intent_id && x.details?.claim); assert.ok(c.length && c.every((x) => x.state === 'conflict' && (x.details.claim.exact === false || (x.details.runs_naming_request ?? []).length > 0)), `${why}: held as a conflict (an inexact claim, or our run disowned by the claim)`)
    assert.equal(prodDispatches(h, 'production-release.yml').length, 1, `${why}: no replacement`); assert.ok(['held', 'unresolved'].includes(reservation(h)), `${why}: production owned`)
    h.close()
  }
})

test('Gamma C-8 reader (E-2 release ancestry): the live view carries the commit graph of main (bounded and labelled when cut) and the CI Gate of main\'s pushed commits bound ONLY through their own job; a malformed listing refuses the whole view; an API-created check run is never included', async () => {
  const { createGitHubClient } = await import('../transports/github/github-client.mjs'); const { createReaderHandlers, READER_DEFAULTS } = await import('../transports/github/reader-handlers.mjs')
  const R = 'acme/widgets'; const S = (n) => n.toString(16).padStart(40, '0'); const main = S(1); let commitsBad = false
  const ci = { id: 900, path: '.github/workflows/ci.yml', event: 'push', head_sha: main, head_branch: 'main', pull_requests: [], run_attempt: 1, status: 'completed', conclusion: 'success', created_at: '2030-01-01T00:00:00Z', check_suite_id: 5 }
  const fetchImpl = async (url) => {
    const u = new URL(url); const q = u.pathname.replace(`/repos/${R}/`, ''); const page = Number(u.searchParams.get('page') ?? 1); const ok = (b) => new Response(JSON.stringify(b), { status: 200, headers: { 'content-type': 'application/json' } })
    if (q === 'git/ref/heads/main') return ok({ object: { sha: main } }); if (q === 'git/matching-refs/heads/dh3' || q === 'pulls') return ok([])
    if (q === 'actions/workflows/ci.yml/runs') return ok({ total_count: 1, workflow_runs: [ci] }); if (q.endsWith('/runs')) return ok({ total_count: 0, workflow_runs: [] })
    if (q.startsWith('contents/')) return ok({ type: 'file', sha: S(7) })
    if (q === 'actions/runs/900/attempts/1/jobs') return ok({ total_count: 1, jobs: [{ id: 1, run_id: 900, run_attempt: 1, head_sha: main, name: 'CI Gate', status: 'completed', conclusion: 'success', check_run_url: `https://api.github.com/repos/${R}/check-runs/71` }] })
    if (q === 'check-suites/5/check-runs') return ok({ total_count: 2, check_runs: [{ id: 71, name: 'CI Gate', head_sha: main, app: { id: 15368 }, status: 'completed', conclusion: 'success', check_suite: { id: 5 } }, { id: 72, name: 'CI Gate', head_sha: main, app: { id: 15368 }, status: 'completed', conclusion: 'success', check_suite: { id: 5 } }] }) // 72: created through the API, even inside the run's own suite
    if (q === 'commits') { const from = (page - 1) * 100 + 1; return ok(commitsBad ? [{ sha: main, parents: [{ sha: 'nope' }], commit: { tree: { sha: S(9) } } }] : Array.from({ length: 100 }, (_, k) => ({ sha: S(from + k), parents: [{ sha: S(from + k + 1) }], commit: { tree: { sha: S(1_000_000 + from + k) } } }))) }
    return new Response(JSON.stringify({ message: 'Not Found' }), { status: 404 })
  }
  const rd = createReaderHandlers({ client: createGitHubClient({ repository: R, token: async () => 'ghs_x', fetchImpl }), fetchImpl })
  const v = (await rd.buildView()).view
  assert.equal(Object.keys(v.commits).length, READER_DEFAULTS.maxCommitPages * 100, 'bounded'); assert.equal(v.commits_complete, false, 'a graph cut at the bound says so'); assert.deepEqual(v.commits[main], { parents: [S(2)], tree: S(1_000_001) })
  assert.deepEqual(v.checks.map((c) => [c.id, c.run_id, c.attempt]), [[71, 900, 1]], 'the CI Gate of main bound through its job; the API-created check run (72) is not included')
  commitsBad = true; await assert.rejects(rd.buildView(), /READER\.COMMITS_MALFORMED/)
  const { isAncestor, releaseRange } = await import('../orchestrator/release/merge-lineage.mjs')
  assert.equal(isAncestor(v.commits, S(501), main), true, 'the cut commit is still named by its child'); assert.equal(isAncestor(v.commits, S(502), main), false, 'a commit beyond the cut is NOT an ancestor (fail closed)'); assert.equal(releaseRange(v.commits, S(900), main), null, 'no range reaches beyond the cut')
})
