import assert from 'node:assert/strict'
import test from 'node:test'
import { parseFailedRunIdInput, resolveRepairContext } from './resolve-release-engineer-context.mjs'

const REPO = 'acme/patelrep'
const MAIN_SHA = 'a'.repeat(40)
const PR_SHA = 'b'.repeat(40)
const RELEASE_SHA = 'c'.repeat(40)
const OTHER_SHA = 'd'.repeat(40)

const prHead = (overrides = {}) => ({ sha: PR_SHA, ref: 'feature/x', repo: { full_name: REPO }, ...overrides })
const openPr = (overrides = {}) => ({ number: 12, state: 'open', base: { ref: 'main' }, head: prHead(), ...overrides })

const stagingContext = (overrides = {}) => ({
  pr_number: '12',
  candidate_sha: PR_SHA,
  candidate_branch: 'feature/x',
  ci_run_id: '77',
  ...overrides,
})

// Staging workflow_run payloads report main, not the PR candidate.
const stagingRun = { id: 500, name: 'Staging Candidate', head_sha: MAIN_SHA, head_branch: 'main', head_repository: { full_name: REPO } }

// The Staging Gate that the failed staging run's trusted resolve job stamped with its own run id (external_id).
const gateCheck = (overrides = {}) => ({ name: 'Staging Gate', app: { slug: 'github-actions', id: 15368 }, head_sha: PR_SHA, external_id: '500', ...overrides })

const makeDeps = ({ pr = openPr(), artifact, openPrs = [], commitKnown = true, commit = { message: 'feat: x', authorEmail: 'dev@example.com' }, gates = [gateCheck()] } = {}) => ({
  getCommit: async () => commit,
  getPr: async () => pr,
  listOpenPrsForBranch: async () => openPrs,
  listStagingGateChecks: async (sha) => gates.filter((check) => check.head_sha === sha),
  readArtifactJson: async (_runId, name) => {
    if (artifact === undefined) throw new Error(`release-engineer context: artifact ${name} is missing`)
    return artifact
  },
  commitExists: async () => commitKnown,
  ownerRequiredMarkerExists: async () => false,
})

const resolve = (run, deps, eventName = 'workflow_run') =>
  resolveRepairContext({ eventName, run, repo: REPO, fallbackSha: MAIN_SHA, currentRunId: '9' }, deps)

test('staging failure resolves the candidate from the artifact, not the run head_sha', async () => {
  const result = await resolve(stagingRun, makeDeps({ artifact: stagingContext() }))
  assert.equal(result.repairSha, PR_SHA)
  assert.notEqual(result.repairSha, stagingRun.head_sha)
  assert.equal(result.repairBranch, 'feature/x')
  assert.equal(result.repairPrNumber, '12')
  assert.equal(result.rootFailedRunId, '500')
  assert.equal(result.skip, false)
})

test('NEGATIVE: a staging context is trusted only when bound to the Staging Gate this failed run claimed on the candidate head', async () => {
  // A run that executes candidate code can replace its own artifact: a forged context naming ANOTHER open PR at that PR's
  // real head must be refused, because that head's Staging Gate was claimed by a different run.
  const otherPr = openPr({ number: 34, head: prHead({ sha: OTHER_SHA, ref: 'feature/victim' }) })
  const forged = stagingContext({ pr_number: '34', candidate_sha: OTHER_SHA, candidate_branch: 'feature/victim' })
  await assert.rejects(resolve(stagingRun, makeDeps({ artifact: forged, pr: otherPr, gates: [gateCheck(), gateCheck({ head_sha: OTHER_SHA, external_id: '777' })] })), /not bound to the Staging Gate that run 500 claimed/)
  for (const [why, gates] of [['no gate at all', []], ['a gate from another app', [gateCheck({ app: { slug: 'spoofer', id: 15368 } })]], ['another app id', [gateCheck({ app: { slug: 'github-actions', id: 1 } })]],
    ['a gate claimed by a later run', [gateCheck({ external_id: '501' })]], ['a gate without a run binding', [gateCheck({ external_id: null })]], ['another check name', [gateCheck({ name: 'CI Gate' })]]]) {
    await assert.rejects(resolve(stagingRun, makeDeps({ artifact: stagingContext(), gates })), /not bound to the Staging Gate/, why)
  }
})

test('staging failure fails closed when the artifact is missing', async () => {
  await assert.rejects(resolve(stagingRun, makeDeps()), /missing/)
})

test('staging failure fails closed on malformed or extra artifact fields', async () => {
  await assert.rejects(resolve(stagingRun, makeDeps({ artifact: stagingContext({ candidate_sha: 'abc123' }) })), /40-character/)
  await assert.rejects(resolve(stagingRun, makeDeps({ artifact: stagingContext({ pr_number: 'x' }) })), /PR number/)
  await assert.rejects(resolve(stagingRun, makeDeps({ artifact: { ...stagingContext(), token: 'secret' } })), /unexpected fields/)
})

test('staging failure fails closed for stale SHA, changed head branch, closed PR, fork PR, and wrong base', async () => {
  const artifact = stagingContext()
  await assert.rejects(resolve(stagingRun, makeDeps({ artifact, pr: openPr({ head: prHead({ sha: OTHER_SHA }) }) })), /no longer matches/)
  await assert.rejects(resolve(stagingRun, makeDeps({ artifact, pr: openPr({ head: prHead({ ref: 'feature/other' }) }) })), /head branch/)
  await assert.rejects(resolve(stagingRun, makeDeps({ artifact, pr: openPr({ state: 'closed' }) })), /not open/)
  await assert.rejects(resolve(stagingRun, makeDeps({ artifact, pr: openPr({ head: prHead({ repo: { full_name: 'evil/fork' } }) }) })), /not from this repository/)
  await assert.rejects(resolve(stagingRun, makeDeps({ artifact, pr: openPr({ base: { ref: 'develop' } }) })), /does not target main/)
})

test('CI failure resolves from its exact failed SHA and revalidates its PR', async () => {
  const run = { id: 600, name: 'CI', head_sha: PR_SHA, head_branch: 'feature/x', head_repository: { full_name: REPO }, pull_requests: [{ number: 12 }] }
  const result = await resolve(run, makeDeps())
  assert.deepEqual([result.repairSha, result.repairBranch, result.repairPrNumber], [PR_SHA, 'feature/x', '12'])
  await assert.rejects(resolve(run, makeDeps({ pr: openPr({ head: prHead({ sha: OTHER_SHA }) }) })), /no longer matches/)
  await assert.rejects(resolve(run, makeDeps({ pr: openPr({ state: 'closed' }) })), /not open/)
})

test('CI failure finds the open PR by branch and uses a recovery branch on main', async () => {
  const branchRun = { id: 601, name: 'CI', head_sha: PR_SHA, head_branch: 'feature/x', head_repository: { full_name: REPO }, pull_requests: [] }
  assert.equal((await resolve(branchRun, makeDeps({ openPrs: [openPr()] }))).repairPrNumber, '12')
  const mainRun = { id: 602, name: 'CI', head_sha: MAIN_SHA, head_branch: 'main', head_repository: { full_name: REPO }, pull_requests: [] }
  const result = await resolve(mainRun, makeDeps({ openPrs: [openPr()] }))
  assert.deepEqual([result.repairSha, result.repairBranch, result.repairPrNumber], [MAIN_SHA, 'claude/recovery-602', ''])
})

test('evidence audit failure resolves from its exact failed SHA on a recovery branch', async () => {
  const run = { id: 700, name: 'Production Migration Evidence Audit', head_sha: RELEASE_SHA, head_branch: 'main', head_repository: { full_name: REPO } }
  const result = await resolve(run, makeDeps())
  assert.deepEqual([result.repairSha, result.repairBranch, result.repairPrNumber], [RELEASE_SHA, 'claude/recovery-700', ''])
})

test('production release failure resolves the exact release target, not run head_sha', async () => {
  const run = { id: 800, name: 'Production Release', head_sha: MAIN_SHA, head_branch: 'main', head_repository: { full_name: REPO } }
  const result = await resolve(run, makeDeps({ artifact: { release_sha: RELEASE_SHA, pr_number: '12' } }))
  assert.equal(result.repairSha, RELEASE_SHA)
  assert.notEqual(result.repairSha, run.head_sha)
  assert.equal(result.repairBranch, 'claude/recovery-800')
  await assert.rejects(resolve(run, makeDeps()), /missing/)
  await assert.rejects(resolve(run, makeDeps({ artifact: { release_sha: 'main', pr_number: '' } })), /40-character/)
  await assert.rejects(resolve(run, makeDeps({ artifact: { release_sha: RELEASE_SHA, pr_number: '' }, commitKnown: false })), /known commit/)
})

test('fork runs, unknown workflows, and successful manual targets are rejected', async () => {
  const fork = { id: 900, name: 'CI', head_sha: PR_SHA, head_branch: 'x', head_repository: { full_name: 'evil/fork' } }
  await assert.rejects(resolve(fork, makeDeps()), /not from this repository/)
  await assert.rejects(resolve({ ...stagingRun, name: 'Other' }, makeDeps()), /unsupported/)
  const succeeded = { ...stagingRun, status: 'completed', conclusion: 'success' }
  await assert.rejects(resolve(succeeded, makeDeps({ artifact: stagingContext() }), 'workflow_dispatch'), /did not fail/)
})

test('manual dispatch without a run id repairs from a recovery branch at the dispatched SHA', async () => {
  const result = await resolve(undefined, makeDeps(), 'workflow_dispatch')
  assert.deepEqual([result.repairSha, result.repairBranch, result.upstreamWorkflow], [MAIN_SHA, 'claude/recovery-manual-9', 'manual'])
})

const ciRun = (overrides) => ({ id: 123, name: 'CI', head_sha: PR_SHA, head_branch: 'feature/x', head_repository: { full_name: REPO }, pull_requests: [{ number: 12 }], ...overrides })

test('retry guard: CI failure on a normal feature PR is not skipped and uses the PR branch', async () => {
  const result = await resolve(ciRun(), makeDeps())
  assert.equal(result.skip, false)
  assert.equal(result.repairBranch, 'feature/x')
})

test('retry guard: CI failure on main creates a recovery branch and is NOT skipped', async () => {
  const run = ciRun({ id: 321, head_sha: MAIN_SHA, head_branch: 'main', pull_requests: [] })
  const result = await resolve(run, makeDeps())
  assert.equal(result.skip, false)
  assert.equal(result.repairBranch, 'claude/recovery-321')
})

test('retry guard: evidence audit failure on main is NOT skipped and gets a new recovery branch', async () => {
  const run = { id: 710, name: 'Production Migration Evidence Audit', head_sha: RELEASE_SHA, head_branch: 'main', head_repository: { full_name: REPO } }
  const result = await resolve(run, makeDeps())
  assert.equal(result.skip, false)
  assert.equal(result.repairBranch, 'claude/recovery-710')
})

test('retry guard: production release failure is NOT skipped, keeps the exact release SHA', async () => {
  const run = { id: 810, name: 'Production Release', head_sha: MAIN_SHA, head_branch: 'main', head_repository: { full_name: REPO } }
  const result = await resolve(run, makeDeps({ artifact: { release_sha: RELEASE_SHA, pr_number: '' } }))
  assert.equal(result.skip, false)
  assert.equal(result.repairSha, RELEASE_SHA)
  assert.equal(result.repairBranch, 'claude/recovery-810')
})

test('real-shaped 11-digit GitHub run ids are accepted for automatic and manual resolution', async () => {
  for (const id of [37165282257, 37165114302]) {
    const ci = ciRun({ id, head_branch: 'main', head_sha: MAIN_SHA, pull_requests: [] })
    const automatic = await resolve(ci, makeDeps())
    assert.equal(automatic.rootFailedRunId, String(id))
    assert.equal(automatic.repairBranch, `claude/recovery-${id}`)
    assert.equal(automatic.skip, false)
    const manual = await resolve({ ...ci, status: 'completed', conclusion: 'failure' }, makeDeps(), 'workflow_dispatch')
    assert.equal(manual.rootFailedRunId, String(id))
    assert.equal(parseFailedRunIdInput(String(id)), String(id))
  }
  assert.equal(parseFailedRunIdInput('  37165282257 '), '37165282257')
  assert.equal(parseFailedRunIdInput('99999999999999999999'), '99999999999999999999')
})

test('malformed or unsafe run ids still fail closed', async () => {
  for (const bad of ['0', '-1', '12a', '1e10', '0123', '1'.repeat(21), '37165282257; rm -rf /']) {
    assert.throws(() => parseFailedRunIdInput(bad), /invalid/, bad)
  }
  assert.equal(parseFailedRunIdInput(''), '')
  assert.equal(parseFailedRunIdInput(undefined), '')
  await assert.rejects(resolve(ciRun({ id: 0 }), makeDeps()), /invalid/)
  await assert.rejects(resolve(ciRun({ id: 2 ** 60 }), makeDeps()), /safe integer/)
  await assert.rejects(resolve(ciRun({ id: '12a' }), makeDeps()), /invalid/)
})

test('Deploy Health Check failures resolve from the exact failed SHA on a recovery branch', async () => {
  const run = { id: 37165114302, name: 'Deploy Health Check', head_sha: MAIN_SHA, head_branch: 'main', head_repository: { full_name: REPO } }
  const result = await resolve(run, makeDeps())
  assert.deepEqual([result.skip, result.repairSha, result.repairBranch, result.repairPrNumber, result.upstreamWorkflow], [false, MAIN_SHA, 'claude/recovery-37165114302', '', 'Deploy Health Check'])
  await assert.rejects(resolve({ ...run, head_sha: 'main' }, makeDeps()), /head SHA is invalid/)
  await assert.rejects(resolve({ ...run, head_repository: { full_name: 'evil/fork' } }, makeDeps()), /not from this repository/)
})

test('production release with its dynamic run-name is identified by workflow path (real run 37216970315 shape)', async () => {
  const run = {
    id: 37216970315,
    name: 'Production Release ' + MAIN_SHA,
    path: '.github/workflows/production-release.yml@refs/heads/main',
    head_sha: MAIN_SHA, head_branch: 'main', head_repository: { full_name: REPO },
  }
  const artifact = { release_sha: RELEASE_SHA, pr_number: '' }
  const result = await resolve(run, makeDeps({ artifact }))
  assert.equal(result.upstreamWorkflow, 'Production Release')
  assert.equal(result.repairSha, RELEASE_SHA)
  const mainTip = { ...run, name: 'Production Release main-tip (automated request from run 5)' }
  assert.equal((await resolve(mainTip, makeDeps({ artifact }))).upstreamWorkflow, 'Production Release')
})

test('workflow identity fails closed: a spoofed name cannot override the path, and unknown paths are rejected', async () => {
  const base = { id: 820, head_sha: MAIN_SHA, head_branch: 'main', head_repository: { full_name: REPO } }
  const artifact = { release_sha: RELEASE_SHA, pr_number: '' }
  await assert.rejects(resolve({ ...base, name: 'Production Release', path: '.github/workflows/other.yml@refs/heads/main' }, makeDeps({ artifact })), /unsupported upstream workflow/)
  await assert.rejects(resolve({ ...base, name: 'Production Release ' + MAIN_SHA }, makeDeps({ artifact })), /unsupported upstream workflow/)
  await assert.rejects(resolve({ ...base, name: 'Production Release', path: '.github/workflows/claude-release-engineer.yml@refs/heads/main' }, makeDeps({ artifact })), /unsupported upstream workflow/)
})

// ---- Phase 0.2 Phase E (review round 3, F3): an owner-required result is not re-attempted automatically -----------------------
test('owner-required marker: automatic runs for the same workflow and exact code skip Claude; manual dispatch never does', async () => {
  const healthRun = { id: 610, name: 'Deploy Health Check', path: '.github/workflows/deploy-check.yml', head_sha: MAIN_SHA, head_branch: 'main', head_repository: { full_name: REPO } }
  const asked = []
  const withMarker = (exists) => ({ ...makeDeps(), ownerRequiredMarkerExists: async (name) => { asked.push(name); return exists } })
  const pending = await resolve(healthRun, withMarker(true))
  assert.equal(pending.skip, true)
  assert.equal(pending.ownerRequiredPending, true)
  assert.deepEqual(asked, [`release-engineer-owner-required-deploy-health-check-${MAIN_SHA}`])
  const fresh = await resolve(healthRun, withMarker(false))
  assert.equal(fresh.skip, false)
  assert.equal(fresh.ownerRequiredPending, undefined)
  const manual = await resolve({ ...healthRun, status: 'completed', conclusion: 'failure' }, withMarker(true), 'workflow_dispatch')
  assert.equal(manual.skip, false, 'a manual dispatch is never skipped')
  await assert.rejects(resolve(healthRun, { ...makeDeps(), ownerRequiredMarkerExists: async () => { throw new Error('api down') } }), /api down/, 'lookup errors fail closed (no Claude)')
})
