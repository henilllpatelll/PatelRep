// Gamma closeout §4 — the STAGING DISPLACEMENT limitation of the live reader (G-REMOTE-READER: GitHub does not expose the simulator's `displaced` / `ineligible` labels; the live reader reports neither).
// Evidence that it is a bounded WAITING limitation only: (1) the Staging Gate verdict never reads either label (authorization, freshness and staging identity are the same with or without them); (2) the delivery
// controller, run over a reader that reports NEITHER label (exactly the live reader's view), still completes autonomously after a displacement, with the same single-use admissions, the same redispatch budget,
// never displacing a busy group, and at most one grace period later. SIMULATED world (the audited workflow semantics), temp ledgers, test keys; no real GitHub or staging.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { DELIVERY_DEFAULTS } from '../orchestrator/delivery/controller.mjs'
import { ACTIONS_APP_ID, TRUSTED_CHECKS, WORKFLOWS, stagingGate } from '../orchestrator/delivery/required-checks.mjs'
import { harness, intents, ops, state, untilState } from './d36-helpers.mjs'
import { withReaderFacts } from './r38-reader-facts.mjs'

const H = 'a'.repeat(40); const PR = 7
const unlabelled = (v) => ({ ...v, runs: v.runs.map(({ displaced, ineligible, ...r }) => r) }) // what the live reader reports: neither label exists
/** the live reader's view of the simulated world: every reader consumer sees runs WITHOUT the labels; the world itself is unchanged */
function liveReaderView(h) { const v0 = h.github.view.bind(h.github); h.github.view = (...a) => unlabelled(v0(...a)) }

test('Staging displacement (bounded): the Staging Gate verdict is identical with and without the displaced / ineligible labels for every run state', () => {
  const run = (id, o) => ({ id, workflow: WORKFLOWS.staging, event: 'workflow_dispatch', head_sha: H, pr_number: PR, attempt: 1, status: 'completed', conclusion: 'success', created_at: id, ...o })
  const gate = (runId, o = {}) => ({ id: 100 + runId, name: TRUSTED_CHECKS.staging_gate.name, head_sha: H, app_id: ACTIONS_APP_ID, run_id: runId, attempt: 1, status: 'completed', conclusion: 'success', details_url: `https://github.com/x/y/actions/runs/${runId}/job/1`, ...o })
  let n = 0; const seen = new Set()
  for (const status of ['pending', 'in_progress', 'completed']) for (const conclusion of [null, 'success', 'cancelled', 'skipped', 'failure']) for (const displaced of [false, true]) for (const ineligible of [false, true]) for (const withCheck of [false, true]) {
    const runs = [run(2, { status, conclusion: status === 'completed' ? conclusion : null, displaced, ineligible }), run(1, { status: 'completed', conclusion: 'success' })] // the LATEST run (2) carries the labels and decides
    const checks = withCheck ? [gate(2, { conclusion: conclusion ?? 'success', status: status === 'completed' ? 'completed' : 'in_progress' }), gate(1)] : [gate(1)]
    const labelled = withReaderFacts({ runs, checks }); const live = withReaderFacts(unlabelled({ runs, checks }))
    const v = stagingGate(labelled, { head_sha: H, pr_number: PR }); seen.add(v.state)
    assert.deepEqual(stagingGate(live, { head_sha: H, pr_number: PR }), v, `${status}/${conclusion}/displaced=${displaced}/ineligible=${ineligible}/check=${withCheck}`); n += 1
  }
  assert.equal(n, 120); assert.deepEqual([...seen].sort(), ['cancelled', 'failed', 'missing', 'pending', 'skipped', 'success'], 'the generated views reach every verdict (the comparison is not vacuous)')
})

async function displacedDelivery({ live }) {
  const h = await harness(); if (live) liveReaderView(h); const id = h.submit(); let foreign = 0
  const onRound = async () => {
    if (state(h, id) === 'ci_running' && foreign === 0) { h.github.foreignStaging(30 * 60_000); foreign = 1 }
    if (foreign === 1 && h.github.s.runs.some((r) => r.workflow === WORKFLOWS.staging && !r.foreign && r.status === 'pending')) { h.github.foreignStaging(10 * 60_000); foreign = 2 }
  }
  const done = (await h.drive({ until: untilState(h, id, 'merge_eligible'), maxRounds: 900, onRound })).done
  const t = h.ledger.getTask(id); const ours = h.github.s.runs.filter((r) => r.workflow === WORKFLOWS.staging && !r.foreign)
  const dispatches = ops(h, 'dispatch_staging'); const busyAt = (at) => h.github.s.runs.some((r) => r.workflow === WORKFLOWS.staging && r.foreign && r.started_at < at && r.completes_at > at)
  const out = { done, state: t.state, suspended: !!h.ledger.getSuspension(id), displaced: ours.some((r) => r.displaced), displacedAt: ours.find((r) => r.displaced)?.completed_at ?? null, dispatches: dispatches.map((d) => d.at), busyDispatch: dispatches.some((d) => busyAt(d.at)),
    admissions: intents(h, id).filter((i) => i.action === 'dispatch_staging_candidate').map((i) => i.status), pushes: ops(h, 'push_ref').length,
    gateEvidence: h.ledger.db.prepare("SELECT candidate_sha FROM evidence WHERE task_id=? AND evidence_type='staging_gate' AND invalidated_at IS NULL").all(id).map((e) => e.candidate_sha), head: t.head_sha }
  h.close(); return out
}

test('Staging displacement (bounded): over a reader that reports NEITHER label, a displaced staging run still ends in an autonomous merge eligibility with the same admissions, budget, identity and busy-group rule, at most one grace period later', async () => {
  const sim = await displacedDelivery({ live: false }); const live = await displacedDelivery({ live: true })
  for (const [name, r] of [['labelled reader', sim], ['live reader (no labels)', live]]) {
    assert.equal(r.done, true, `${name}: completed`); assert.equal(r.state, 'merge_eligible'); assert.equal(r.suspended, false, `${name}: no technical suspension`); assert.equal(r.displaced, true, `${name}: our pending run WAS displaced`)
    assert.equal(r.dispatches.length, 1, `${name}: one redispatch (the same budget)`); assert.equal(r.busyDispatch, false, `${name}: never dispatched while the shared group was busy`)
    assert.ok(r.admissions.length === 1 && ['succeeded', 'reconciled_succeeded'].includes(r.admissions[0]), `${name}: one single-use admission (${r.admissions})`)
    assert.deepEqual(r.gateEvidence, [r.head], `${name}: the Staging Gate evidence is bound to the exact candidate`)
  }
  assert.equal(live.pushes, sim.pushes, 'no extra publication')
  const late = (live.dispatches[0] - live.displacedAt) - (sim.dispatches[0] - sim.displacedAt)
  assert.ok(Math.abs(late) <= DELIVERY_DEFAULTS.stagingMissingGraceMs + DELIVERY_DEFAULTS.pollMaxMs, `the only difference is WHEN the redispatch happens (${Math.round(late / 60_000)} min): bounded by the grace period plus one poll`)
})
