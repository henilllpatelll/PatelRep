// Phase 0.2 Phase E (PR-A v5, F3): simulation of the DOCUMENTED GitHub Actions concurrency-queue behaviour for the shared
// `production-deploy` group, applied to the approval-gated release. F3 is NOT resolved by PR-A: it is an open blocking dependency
// assigned to PR-D, and production activation stays NO-GO until PR-D's acceptance criteria hold (docs/RELEASE_PROCESS.md).
// This file pins (1) the configuration the model assumes and (2) the hazard and the bounded interim procedure, so neither can
// drift silently. It models documented rules only; behaviour GitHub does not document is listed, not assumed.
//
// Documented rules modelled (GitHub Docs, "Control the concurrency of workflows and jobs", default queue behaviour):
//   R1  At most one running and one pending run per concurrency group.
//   R2  A run queued while another run of the group is in progress becomes pending.
//   R3  A newly queued run cancels the existing pending run of the group and takes its place (cancel-in-progress: false only
//       protects the RUNNING run, never the pending one).
//   R4  With workflow-level concurrency the whole run holds the group until it completes; a job waiting for environment
//       approval keeps the run in progress (it is not complete).
//   R5  A deployment waiting for required reviewers fails automatically after 30 days if nobody approves or rejects it.
// Not documented (empirical rehearsal items, see the owner F6 rehearsal): whether `queue: max` is accepted by this repository's
// runner/parser and how it orders runs; whether job-level concurrency would release the group while a job waits for approval.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

const GROUP = 'production-deploy'
const SHARED = ['production-release.yml', 'production-rollback.yml', 'production-release-record.yml']

/** Minimal model of one concurrency group under R1-R5. Times are minutes. */
function group() {
  const state = { running: null, pending: null, log: [] }
  const start = (run) => { state.running = run; run.status = run.waitsForApproval ? 'waiting_for_approval' : 'in_progress'; state.log.push(`${run.name}:start`) }
  const finish = (name, conclusion) => {
    assert.equal(state.running?.name, name, `${name} is the running run`)
    state.running.status = conclusion
    state.log.push(`${name}:${conclusion}`)
    state.running = null
    if (state.pending) { const next = state.pending; state.pending = null; start(next) }
  }
  return {
    state,
    dispatch(name, { waitsForApproval = false } = {}) {
      const run = { name, waitsForApproval, status: 'queued' }
      if (!state.running) { start(run); return run }
      if (state.pending) { state.pending.status = 'cancelled'; state.log.push(`${state.pending.name}:cancelled(replaced by ${name})`) }
      state.pending = run
      run.status = 'pending'
      state.log.push(`${name}:pending`)
      return run
    },
    approve: (name) => { assert.equal(state.running?.status, 'waiting_for_approval'); state.running.status = 'in_progress'; state.log.push(`${name}:approved`) },
    reject: (name) => finish(name, 'failure'),
    cancel: (name) => finish(name, 'cancelled'),
    complete: (name) => finish(name, 'success'),
    /** R5: an unanswered approval fails after 30 days; nothing shorter frees the group. */
    elapse: (minutes) => { if (state.running?.status === 'waiting_for_approval' && minutes >= 30 * 24 * 60) finish(state.running.name, 'failure') },
  }
}

// ---- the configuration the model assumes --------------------------------------------------------------------------------

// PR-D must update this precondition deliberately when it changes the concurrency design (for example job-level groups or a
// rehearsed `queue:` setting); it pins PR-A's assumptions, not a permanent rule.
test('F3 model precondition: release, rollback and release recording share one workflow-level group with default queueing', () => {
  for (const file of SHARED) {
    const text = readFileSync(`.github/workflows/${file}`, 'utf8').replace(/\r\n/g, '\n')
    assert.match(text, new RegExp(`\\nconcurrency:\\n(?: {2}#[^\\n]*\\n)* {2}group: ${GROUP}\\n {2}cancel-in-progress: false\\n`), file)
    assert.doesNotMatch(text, /^\s+queue:/m, `${file}: no queue key (an undocumented or unsupported key could break release AND rollback)`)
  }
  const release = readFileSync('.github/workflows/production-release.yml', 'utf8')
  assert.match(release, /\n {4}environment: production-migration-approval\n/, 'the release has an approval-waiting job inside the group')
})

// ---- the hazard (why F3 blocks production activation) ---------------------------------------------------------------------

test('F3 hazard: a release waiting for migration approval blocks an emergency rollback (R2, R4)', () => {
  const g = group()
  g.dispatch('release-1', { waitsForApproval: true })
  const rollback = g.dispatch('rollback')
  assert.equal(rollback.status, 'pending', 'the rollback cannot start while the release waits for approval')
  g.elapse(240)
  assert.equal(rollback.status, 'pending', 'the 240-minute approval-evidence limit does not free the group')
  g.elapse(29 * 24 * 60)
  assert.equal(rollback.status, 'pending', 'nothing short of 30 days frees it without a human action')
})

test('F3 hazard: any later dispatch in the group silently cancels a pending emergency rollback (R3)', () => {
  for (const later of ['release-2', 'release-record', 'rollback-2']) {
    const g = group()
    g.dispatch('release-1', { waitsForApproval: true })
    const rollback = g.dispatch('rollback')
    g.dispatch(later)
    assert.equal(rollback.status, 'cancelled', `${later} replaced the pending rollback`)
    assert.ok(g.state.log.includes(`rollback:cancelled(replaced by ${later})`))
  }
})

test('F3 hazard: an automated rollback request behaves exactly like a manual one (it is just another dispatch into the group)', () => {
  const g = group()
  g.dispatch('release-1', { waitsForApproval: true })
  const auto = g.dispatch('auto-rollback')
  g.dispatch('release-record')
  assert.equal(auto.status, 'cancelled')
})

// ---- the bounded interim operational procedure (until PR-D) ---------------------------------------------------------------

test('F3 interim procedure: reject the pending approval (or cancel the run) FIRST, then dispatch the rollback: it starts at once', () => {
  for (const release of ['reject', 'cancel']) {
    const g = group()
    g.dispatch('release-1', { waitsForApproval: true })
    g[release]('release-1')
    const rollback = g.dispatch('rollback')
    assert.equal(rollback.status, 'in_progress', `after ${release}`)
    g.complete('rollback')
    assert.equal(rollback.status, 'success')
  }
})

test('F3 interim procedure: dispatch a migration release only when ready to approve immediately; approve or reject before anything else', () => {
  const g = group()
  g.dispatch('release-1', { waitsForApproval: true })
  g.approve('release-1')
  g.complete('release-1')
  const rollback = g.dispatch('rollback')
  assert.equal(rollback.status, 'in_progress', 'no waiting release, no blocked rollback')
})

test('F3 interim procedure: never queue a second production run while one waits (it would sit pending and be replaceable)', () => {
  const g = group()
  g.dispatch('release-1', { waitsForApproval: true })
  const second = g.dispatch('release-record')
  assert.equal(second.status, 'pending')
  const third = g.dispatch('release-2')
  assert.equal(second.status, 'cancelled', 'the earlier queued run was dropped without being run')
  assert.equal(third.status, 'pending')
})

test('F3 interim procedure: a waiting release past its approval deadline is useless (the apply refuses) and must be cancelled to free the group', () => {
  const g = group()
  g.dispatch('release-1', { waitsForApproval: true })
  g.elapse(241)
  assert.equal(g.state.running?.name, 'release-1', 'still holding the group after the 240-minute evidence limit')
  g.cancel('release-1')
  assert.equal(g.state.running, null)
})
