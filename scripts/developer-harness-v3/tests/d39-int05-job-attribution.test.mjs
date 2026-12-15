// Developer Harness V3 — INT-05 (R-38): TRUSTWORTHY required-check job attribution. A check run counts only through a job of a COMPLETE per-attempt jobs listing (normalized from GitHub-shaped pages by
// live/reader-jobs.mjs), claimed by exactly one job, on the same head, in the run's own check suite; and a CI / Mobile CI run counts only if it executed the TRUSTED workflow definition.
// SIMULATED views, GitHub-shaped fixture JSON and the simulated GitHub only (no network, no credential).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { ACTIONS_APP_ID, WORKFLOWS, checkState, ciState, jobAttribution, requiredCiChecks, stagingGate, trustedDefinition } from '../orchestrator/delivery/required-checks.mjs'
import { completeListing, jobFactsProblems, normalizeJobsListing, parseCheckRunUrl } from '../orchestrator/live/reader-jobs.mjs'
import { createRemoteStateReader } from '../orchestrator/live/remote-state.mjs'
import { TRUSTED_BLOBS, withReaderFacts as F } from './r38-reader-facts.mjs'
import { harness, state } from './d36-helpers.mjs'

const REPO = 'henilllpatelll/PatelRep'; const H = 'a'.repeat(40); const BR = 'dh3/t'
const url = (id, repo = REPO) => `https://api.github.com/repos/${repo}/check-runs/${id}`
const gjob = (id, o = {}) => ({ id, run_id: 77, run_attempt: 2, head_sha: H, name: `job-${id}`, status: 'completed', conclusion: 'success', check_run_url: url(5000 + id), workflow_name: 'CI', steps: [], ...o })
const page = (jobs, total) => ({ total_count: total, jobs })
const norm = (pages, o = {}) => normalizeJobsListing({ repository: REPO, runId: 77, runAttempt: 2, pages, perPage: 2, ...o })

test('INT-05 normalizer: a complete, consistent, paginated listing of ONE attempt is normalized exactly (GitHub-shaped pages)', () => {
  const r = norm([page([gjob(1), gjob(2)], 3), page([gjob(3, { status: 'in_progress', conclusion: null })], 3)])
  assert.equal(r.ok, true, r.code); assert.deepEqual(r.listing, { run_id: 77, run_attempt: 2, complete: true, total_count: 3 })
  assert.deepEqual(r.jobs.map((j) => [j.id, j.check_run_id, j.status, j.conclusion, j.head_sha]), [[1, 5001, 'completed', 'success', H], [2, 5002, 'completed', 'success', H], [3, 5003, 'in_progress', null, H]])
  assert.deepEqual(Object.keys(r.jobs[0]).sort(), ['check_run_id', 'conclusion', 'head_sha', 'id', 'name', 'run_attempt', 'run_id', 'status'], 'nothing beyond the attributable fields is carried')
  assert.equal(norm([page([], 0)]).ok, true, 'an attempt with no jobs yet is a complete, empty listing')
})

test('INT-05 normalizer: every partial, inconsistent or foreign listing is NOT a listing (complete:false, binds nothing)', () => {
  const cases = {
    'JOBS.TOTAL_CHANGED': [page([gjob(1), gjob(2)], 3), page([gjob(3)], 4)],
    'JOBS.PAGE_SHORT': [page([gjob(1)], 3), page([gjob(2), gjob(3)], 3)],
    'JOBS.JOB_ID_INVALID_OR_DUPLICATE': [page([gjob(1), gjob(1, { check_run_url: url(9) })], 2)],
    'JOBS.JOB_OF_ANOTHER_ATTEMPT': [page([gjob(1), gjob(2, { run_attempt: 1 })], 2)],
    'JOBS.HEAD_INCONSISTENT': [page([gjob(1), gjob(2, { head_sha: 'b'.repeat(40) })], 2)],
    'JOBS.CHECK_RUN_URL_INVALID': [page([gjob(1, { check_run_url: url(5001, 'someone/else') })], 1)],
    'JOBS.CHECK_RUN_CLAIMED_TWICE': [page([gjob(1), gjob(2, { check_run_url: url(5001) })], 2)],
    'JOBS.CONCLUSION_INCONSISTENT': [page([gjob(1, { conclusion: null })], 1)],
    'JOBS.STATUS_INVALID': [page([gjob(1, { status: 'done' })], 1)],
    'JOBS.COUNT_MISMATCH': [page([gjob(1)], 0)],
    'JOBS.PAGE_COUNT_MISMATCH': [page([gjob(1), gjob(2)], 2), page([], 2)],
    'JOBS.PAGES_MISSING': [],
    'JOBS.PAGE_MALFORMED': [{ jobs: [gjob(1)] }],
  }
  for (const [code, pages] of Object.entries(cases)) { const r = norm(pages); assert.equal(r.ok, false, code); assert.equal(r.code, code, code); assert.deepEqual(r.listing, { run_id: 77, run_attempt: 2, complete: false, total_count: null }); assert.deepEqual(r.jobs, []) }
  assert.equal(norm([page([gjob(1, { run_id: 78 })], 1)]).code, 'JOBS.JOB_OF_ANOTHER_ATTEMPT', 'a job of another run')
  assert.equal(norm([page([gjob(1)], 1)], { repository: 'not a repo' }).code, 'JOBS.REPOSITORY_INVALID')
  for (const bad of [`${url(5)}/`, `${url(5)}?x=1`, `http://api.github.com/repos/${REPO}/check-runs/5`, `https://api.github.com.evil/repos/${REPO}/check-runs/5`, `https://api.github.com/repos/${REPO}/check-runs/05`, url(5).replace('check-runs', 'check-suites'), null, 5])
    assert.equal(parseCheckRunUrl(bad, REPO), null, String(bad))
  assert.equal(parseCheckRunUrl(url(5), REPO), 5)
  assert.equal(parseCheckRunUrl(url(5, 'henilllpatelll/PatelRepX'), REPO), null, 'a sibling repository with a shared prefix is another repository')
})

const run = (id, o = {}) => ({ id, workflow: WORKFLOWS.ci, event: 'pull_request', head_sha: H, head_branch: BR, pr_number: 7, attempt: 1, status: 'completed', conclusion: 'success', created_at: id * 10, ...o })
const chk = (id, runId, o = {}) => ({ id, name: 'CI Gate', head_sha: H, app_id: ACTIONS_APP_ID, run_id: runId, attempt: 1, status: 'completed', conclusion: 'success', ...o })
const job = (c, o = {}) => ({ id: c.id, check_run_id: c.id, run_id: c.run_id, run_attempt: c.attempt, name: c.name, status: c.status, conclusion: c.conclusion ?? null, head_sha: c.head_sha, ...o })
const gate = (v) => checkState(v, { name: 'CI Gate', workflow: WORKFLOWS.ci, head_sha: H, head_branch: BR })

test('INT-05 binding: only a complete listing of the exact attempt, one claiming job, the same head and the run\'s own check suite attribute a check run', () => {
  const c = chk(10, 1); const ok = F({ runs: [run(1)], checks: [c], jobs: [job(c)] })
  assert.equal(gate(ok).state, 'success', 'control'); assert.equal(jobAttribution(ok, ok.checks[0]), 'bound')
  const variants = {
    'listing marked incomplete': F({ runs: [run(1)], checks: [c], jobs: [job(c)], job_listings: [{ run_id: 1, run_attempt: 1, complete: false, total_count: null }] }),
    'listing count disagrees with the jobs held': F({ runs: [run(1)], checks: [c], jobs: [job(c)], job_listings: [{ run_id: 1, run_attempt: 1, complete: true, total_count: 2 }] }),
    'listing of another attempt only': F({ runs: [run(1)], checks: [c], jobs: [job(c)], job_listings: [{ run_id: 1, run_attempt: 2, complete: true, total_count: 1 }] }),
    'two listings for one attempt': F({ runs: [run(1)], checks: [c], jobs: [job(c)], job_listings: [{ run_id: 1, run_attempt: 1, complete: true, total_count: 1 }, { run_id: 1, run_attempt: 1, complete: true, total_count: 1 }] }),
    'job on another head': F({ runs: [run(1)], checks: [c], jobs: [job(c, { head_sha: 'b'.repeat(40) })] }),
    'check run in another check suite': F({ runs: [run(1)], checks: [chk(10, 1, { check_suite_id: 1 })], jobs: [job(c)] }),
    'run without a check suite': F({ runs: [run(1, { check_suite_id: null })], checks: [c], jobs: [job(c)] }),
  }
  for (const [k, v] of Object.entries(variants)) { assert.notEqual(jobAttribution(v, v.checks[0]), 'bound', k); assert.notEqual(gate(v).state, 'success', k) }
  const twice = F({ runs: [run(1)], checks: [c], jobs: [job(c), job(c, { id: 11 })] })
  assert.equal(jobAttribution(twice, twice.checks[0]), 'ambiguous', 'one check run claimed by two jobs'); assert.equal(gate(twice).state, 'ambiguous')
  const c2 = chk(12, 1, { name: 'Lint' }); const dup = F({ runs: [run(1)], checks: [c, c2], jobs: [job(c), job(c2, { id: 10 })] })
  assert.equal(jobAttribution(dup, dup.checks[0]), 'ambiguous', 'one job id claiming two check runs'); assert.equal(gate(dup).state, 'ambiguous')
  const carried = F({ runs: [run(1, { attempt: 2, started_at: 15 })], checks: [c], jobs: [job(c)], job_listings: [{ run_id: 1, run_attempt: 1, complete: false, total_count: null }, { run_id: 1, run_attempt: 2, complete: true, total_count: 0 }] })
  assert.notEqual(gate(carried).state, 'success', 'an earlier-attempt success is carried over only through a COMPLETE listing of that earlier attempt')
})

test('INT-05 trusted definition: a CI / Mobile CI run that executed a changed (or unobserved) workflow definition judges nothing, whatever it reports', () => {
  const names = requiredCiChecks(); const runs = []; const checks = []; let id = 0; const runOf = {}
  for (const x of names) { if (!runOf[x.workflow]) { runOf[x.workflow] = run(++id, { workflow: x.workflow }); runs.push(runOf[x.workflow]) }; checks.push(chk(100 + checks.length, runOf[x.workflow].id, { name: x.name })) }
  const o = { head_sha: H, head_branch: BR, pr_number: 7 }
  assert.equal(ciState(F({ runs, checks }), o).overall, 'success', 'control: both runs executed trusted main\'s definitions')
  const changedCi = F({ runs: runs.map((r) => (r.workflow === WORKFLOWS.ci ? { ...r, workflow_blob_sha: '1'.repeat(40) } : r)), checks })
  const s = ciState(changedCi, o); assert.equal(s.overall, 'failed'); assert.equal(s.untrusted_definition, 1)
  const g = s.checks.find((x) => x.name === 'CI Gate'); assert.equal(g.state, 'untrusted'); assert.equal(g.problem, 'CHECKS.WORKFLOW_DEFINITION_UNTRUSTED')
  assert.equal(ciState(F({ runs: runs.map((r) => (r.workflow === WORKFLOWS.mobile ? { ...r, workflow_blob_sha: '2'.repeat(40) } : r)), checks }), o).untrusted_definition, 4, 'a changed mobile-ci.yml: all four Mobile checks')
  for (const tb of [{}, { ...TRUSTED_BLOBS, [WORKFLOWS.ci]: 'not-a-blob' }, null]) assert.equal(ciState(F({ runs, checks, trusted_workflow_blobs: tb }), o).overall, 'failed', `no trusted blob observed: ${JSON.stringify(tb)}`)
  assert.equal(ciState(F({ runs: runs.map((r) => { const { workflow_blob_sha, ...rest } = r; return rest }), checks: checks.map((c) => ({ ...c })) , trusted_workflow_blobs: TRUSTED_BLOBS, jobs: checks.map((c) => job(c)) }), o).overall, 'success', 'control: F supplies the trusted blob only when a run states none')
  assert.equal(trustedDefinition({ trusted_workflow_blobs: TRUSTED_BLOBS }, { workflow: WORKFLOWS.ci }), false, 'a run that states no blob is never trusted')
  const srun = { id: 50, workflow: WORKFLOWS.staging, event: 'workflow_run', head_sha: H, pr_number: 7, attempt: 1, status: 'completed', conclusion: 'success', created_at: 500 }
  const sg = { id: 60, name: 'Staging Gate', head_sha: H, app_id: ACTIONS_APP_ID, run_id: 50, attempt: 1, status: 'completed', conclusion: 'success', details_url: 'sim://runs/50' }
  assert.equal(stagingGate(F({ runs: [srun], checks: [sg] }), { head_sha: H, pr_number: 7 }).state, 'success', 'Staging Candidate is not definition-bound: GitHub runs main\'s copy for workflow_run')
})

test('INT-05 view rule: a reader view that carries jobs must carry their per-attempt listings with an explicit completeness marker; the remote-state reader refuses one that does not', async () => {
  assert.deepEqual(jobFactsProblems({ repository: REPO, main: H }), [], 'no jobs at all: allowed (nothing is attributable)')
  const good = F({ runs: [run(1)], checks: [chk(10, 1)] }); assert.deepEqual(jobFactsProblems(good), [])
  assert.ok(jobFactsProblems({ ...good, job_listings: undefined }).includes('JOBS.FACTS_INCOMPLETE'))
  assert.ok(jobFactsProblems({ ...good, job_listings: [] }).includes('JOBS.JOB_WITHOUT_LISTING'))
  assert.ok(jobFactsProblems({ ...good, job_listings: [{ run_id: 1, run_attempt: 1, total_count: 1 }] }).includes('JOBS.LISTING_MALFORMED'), 'no explicit completeness marker')
  assert.ok(jobFactsProblems({ ...good, job_listings: [{ run_id: 1, run_attempt: 1, complete: true, total_count: 5 }] }).includes('JOBS.LISTING_COUNT_MISMATCH'))
  assert.ok(jobFactsProblems({ ...good, jobs: [...good.jobs, { ...good.jobs[0] }], job_listings: [{ run_id: 1, run_attempt: 1, complete: true, total_count: 2 }] }).includes('JOBS.JOB_DUPLICATE'))
  assert.ok(jobFactsProblems({ ...good, trusted_workflow_blobs: { x: 'nope' } }).includes('JOBS.TRUSTED_BLOBS_MALFORMED'))
  assert.equal(completeListing({ ...good, job_listings: [{ run_id: 1, run_attempt: 1, complete: false, total_count: null }] }, 1, 1), null)
  let now = 1_000_000; let answer = null
  const port = { call: async () => answer }; const custody = { credentialFor: () => ({ scope: 'delivery_verifier' }) }
  const R = createRemoteStateReader({ port, custody, clock: () => now, repository: REPO })
  const view = { ...good, repository: REPO, main: H }
  answer = { status: 200, body: { view: { ...view, job_listings: [] }, observed_at: now } }; assert.equal((await R.refresh()).code, 'READER.VIEW_JOB_FACTS_MALFORMED')
  assert.throws(() => R.view(), /READER.VIEW_NOT_LOADED/, 'a refused view is never kept')
  answer = { status: 200, body: { view, observed_at: now } }; assert.equal((await R.refresh()).ok, true); assert.equal(gate(R.view()).state, 'success', 'a well-formed reader view attributes')
})

test('INT-05 end to end (simulated GitHub): a candidate whose CI ran its OWN ci.yml never yields a CI Gate, and a main-side workflow change invalidates an older run', async () => {
  const h = await harness({ gh: { candidateWorkflows: [WORKFLOWS.ci] } }); const id = h.submit()
  await h.drive({ until: () => state(h, id) === 'ci_running', maxRounds: 200 })
  const head = h.ledger.getTask(id).head_sha; h.clock.advance(60 * 60_000)
  const pr = h.github.s.prs.find((p) => p.head_sha === head); const v = h.github.view()
  const ci = ciState(v, { head_sha: head, head_branch: pr.head_ref, pr_number: pr.number })
  assert.equal(ci.checks.find((c) => c.name === 'CI Gate').state, 'untrusted'); assert.notEqual(ci.overall, 'success')
  assert.ok(v.runs.filter((r) => r.workflow === WORKFLOWS.ci && r.head_sha === head).every((r) => r.workflow_blob_sha !== v.trusted_workflow_blobs[WORKFLOWS.ci]), 'the run executed the candidate\'s copy')
  assert.equal(ci.checks.filter((c) => c.name.startsWith('Mobile')).every((c) => c.state === 'success'), true, 'the unchanged Mobile CI still attributes normally')
  const refused = await h.issuers.delivery_verifier.handle('issue_ci_gate', { task_id: id }); assert.equal(refused.ok, false)
  await h.drive({ until: () => state(h, id) !== 'ci_running' || !!h.ledger.getSuspension(id), maxRounds: 60 })
  assert.equal(h.ledger.db.prepare("SELECT COUNT(*) c FROM evidence WHERE task_id=? AND evidence_type='ci_gate'").get(id).c, 0, 'no CI Gate evidence was ever issued')
  assert.notEqual(state(h, id), 'staging_verification'); assert.equal(h.ledger.getSuspension(id)?.cause, 'CI_RESULT_UNUSABLE', 'a technical suspension, never a code-fix request (no failed check to diagnose)')
  h.close()

  const h2 = await harness(); const id2 = h2.submit()
  await h2.drive({ until: () => state(h2, id2) === 'ci_running', maxRounds: 200 })
  const head2 = h2.ledger.getTask(id2).head_sha; h2.clock.advance(60 * 60_000)
  const pr2 = h2.github.s.prs.find((p) => p.head_sha === head2); const o2 = { head_sha: head2, head_branch: pr2.head_ref, pr_number: pr2.number }
  assert.equal(ciState(h2.github.view(), o2).overall, 'success', 'control: trusted definitions, complete listings')
  h2.github.changeMainWorkflow(WORKFLOWS.ci)
  const after = ciState(h2.github.view(), o2); assert.equal(after.overall, 'failed'); assert.equal(after.checks.find((c) => c.name === 'CI Gate').state, 'untrusted', 'main changed ci.yml after the run: the run no longer proves the trusted definition')
  h2.close()
})
