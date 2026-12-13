// Developer Harness V3 — R-38: a candidate job's token cannot spoof a required check. A result is trusted only when the reader observed it as the check run OF A JOB of that exact run attempt,
// and the job agrees with the check. SIMULATED views and the simulated GitHub only (no network, no credential).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { ACTIONS_APP_ID, WORKFLOWS, checkState, ciState, jobBound, requiredCiChecks, stagingGate } from '../orchestrator/delivery/required-checks.mjs'
import { harness, state } from './d36-helpers.mjs'
import { withReaderFacts as F } from './r38-reader-facts.mjs'

const H = 'a'.repeat(40); const BR = 'dh3/t'
const run = (id, o = {}) => ({ id, workflow: WORKFLOWS.ci, event: 'pull_request', head_sha: H, head_branch: BR, pr_number: 7, attempt: 1, status: 'completed', conclusion: 'success', created_at: id * 10, ...o })
const chk = (id, runId, o = {}) => ({ id, name: 'CI Gate', head_sha: H, app_id: ACTIONS_APP_ID, run_id: runId, attempt: 1, status: 'completed', conclusion: 'success', ...o })
const job = (c, o = {}) => ({ id: c.id, check_run_id: c.id, run_id: c.run_id, run_attempt: c.attempt, name: c.name, status: c.status, conclusion: c.conclusion ?? null, head_sha: c.head_sha, ...o })
// INT-05: every hand-built view below carries the reader facts (complete per-attempt listing, check suites, trusted definition blobs) through F (r38-reader-facts.mjs) unless a test omits them on purpose
const gate = (view) => checkState(F(view), { name: 'CI Gate', workflow: WORKFLOWS.ci, head_sha: H, head_branch: BR })
const bound = (c, jobs, runs = [run(1)]) => { const v = F({ runs, checks: [c], jobs }); return jobBound(v, v.checks[0]) }

test('R-38: a CI Gate check run that belongs to NO job (created through the Checks API, same app, same run, same attempt) is never a trusted result', () => {
  const real = chk(10, 1, { status: 'in_progress', conclusion: null }); const spoof = chk(11, 1)
  const v = { runs: [run(1, { status: 'in_progress', conclusion: null })], checks: [real, spoof], jobs: [job(real)] }
  const s = gate(v); assert.equal(s.state, 'pending', 'the real job is still running: the API-created success is ignored'); assert.equal(s.spoofed, 1)
  const done = { runs: [run(1, { conclusion: 'failure' })], checks: [chk(10, 1, { conclusion: 'failure' }), spoof], jobs: [job(chk(10, 1, { conclusion: 'failure' }))] }
  assert.equal(gate(done).state, 'failed', 'a spoofed success never masks the job\'s failure (before R-38 this was only "ambiguous" by luck of ordering)')
  const only = { runs: [run(1)], checks: [spoof], jobs: [] }; assert.equal(gate(only).state, 'missing', 'a run that reported only an API-created check has no trusted result')
})

test('R-38: a check run UPDATED through the API (the job concluded failure, the check run now says success) is refused: the job record decides', () => {
  const c = chk(10, 1); const v = { runs: [run(1, { conclusion: 'failure' })], checks: [c], jobs: [job(c, { conclusion: 'failure' })] }
  assert.equal(bound(c, [job(c, { conclusion: 'failure' })], v.runs), false); assert.notEqual(gate(v).state, 'success')
  for (const o of [{ name: 'Lint' }, { run_attempt: 2 }, { run_id: 2 }, { status: 'in_progress' }, { check_run_id: 99 }, { head_sha: 'b'.repeat(40) }]) assert.equal(bound(c, [job(c, o)]), false, JSON.stringify(o))
  assert.equal(bound(c, [job(c)]), true, 'control: the exact job binds')
})

test('R-38: a view without a jobs listing binds nothing (fail closed): CI Gate, Mobile and Staging Gate are never success', () => {
  const names = requiredCiChecks(); const runs = []; const checks = []; let id = 0; const runOf = {}
  for (const x of names) { if (!runOf[x.workflow]) { runOf[x.workflow] = run(++id, { workflow: x.workflow }); runs.push(runOf[x.workflow]) }; checks.push(chk(100 + checks.length, runOf[x.workflow].id, { name: x.name })) }
  assert.equal(ciState(F({ runs, checks, jobs: checks.map((c) => job(c)) }), { head_sha: H, head_branch: BR, pr_number: 7 }).overall, 'success', 'control')
  assert.notEqual(ciState({ runs, checks }, { head_sha: H, head_branch: BR, pr_number: 7 }).overall, 'success')
  assert.notEqual(ciState({ runs, checks, jobs: 'yes' }, { head_sha: H, head_branch: BR, pr_number: 7 }).overall, 'success')
  assert.notEqual(ciState(F({ runs, checks, jobs: checks.map((c) => job(c)), job_listings: [] }), { head_sha: H, head_branch: BR, pr_number: 7 }).overall, 'success', 'INT-05: jobs without their listing bind nothing')
  const srun = { id: 50, workflow: WORKFLOWS.staging, event: 'workflow_run', head_sha: H, pr_number: 7, attempt: 1, status: 'completed', conclusion: 'success', created_at: 500 }
  const sg = { id: 60, name: 'Staging Gate', head_sha: H, app_id: ACTIONS_APP_ID, run_id: 50, attempt: 1, status: 'completed', conclusion: 'success', details_url: 'sim://runs/50' }
  assert.equal(stagingGate(F({ runs: [srun], checks: [sg], jobs: [job(sg)] }), { head_sha: H, pr_number: 7 }).state, 'success', 'control')
  assert.notEqual(stagingGate({ runs: [srun], checks: [sg] }, { head_sha: H, pr_number: 7 }).state, 'success')
})

test('R-38 end to end (simulated GitHub): a genuine CI failure whose CI Gate check run is later rewritten to success by a token never becomes a CI success for the delivery', async () => {
  const h = await harness({ gh: { ci: { default: ['fail_genuine'] } } }); const id = h.submit()
  await h.drive({ until: () => state(h, id) === 'ci_running', maxRounds: 200 })
  const head = h.ledger.getTask(id).head_sha
  h.clock.advance(60 * 60_000); h.github.view() // the CI run completes (failure) in the simulated remote
  const real = h.github.s.checks.find((c) => c.name === 'CI Gate' && c.head_sha === head && c.conclusion === 'failure'); assert.ok(real, 'the real CI Gate failed')
  real.conclusion = 'success'; h.github.save() // the token's Checks-API update: the check run now claims success; the JOB still concluded failure
  const pr = h.github.s.prs.find((p) => p.head_sha === head)
  const v = h.github.view(); const ci = ciState(v, { head_sha: head, head_branch: pr.head_ref, pr_number: pr.number })
  assert.notEqual(ci.overall, 'success'); assert.equal(ci.checks.find((c) => c.name === 'CI Gate').state, 'failed')
  await h.drive({ until: () => state(h, id) !== 'ci_running', maxRounds: 50 })
  assert.equal(h.ledger.db.prepare("SELECT COUNT(*) c FROM evidence WHERE task_id=? AND evidence_type='ci_gate' AND candidate_sha=?").get(id, head).c, 0, 'no CI Gate evidence was ever issued for the spoofed head')
  h.close()
})

test('R-38 workflow half: ci.yml checkouts do not persist the token and no CI job is granted checks/statuses write (proposed ci.yml patch, see track-b)', () => {
  const ci = readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '../../../.github/workflows/ci.yml'), 'utf8')
  assert.doesNotMatch(ci, /^\s+(checks|statuses): write$/m, 'no CI job may write check runs or statuses')
  // every job's checkout sets persist-credentials: false, EXCEPT the release-workflow-contract job, whose block is pinned byte-for-byte by the V2 CI contract (RELEASE_CHECKOUT: `uses` only) — a stated residual
  const jobs = ci.split(/\n(?=  [a-z0-9-]+:\n)/).filter((b) => b.includes('uses: actions/checkout@'))
  for (const j of jobs) { const id = /^\s*([a-z0-9-]+):/.exec(j)?.[1]; const n = j.split('uses: actions/checkout@').length - 1; const np = (j.match(/uses: actions\/checkout@v\d+\n\s+with:\n(?:\s{8,}[a-z-]+:.*\n)*?\s{8,}persist-credentials: false/g) ?? []).length
    if (id === 'release-workflow-contract') assert.equal(np, 0, 'the pinned V2 contract job is unchanged'); else assert.equal(np, n, `${id}: ${np}/${n} checkouts without a persisted token`) }
  assert.equal(jobs.length, 18, 'eighteen jobs check out the repository')
})
