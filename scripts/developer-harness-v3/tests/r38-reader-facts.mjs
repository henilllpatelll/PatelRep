// Test support (not a suite): the reader facts INT-05 requires for a hand-built SIMULATED view — the per-attempt jobs listing (explicitly complete, with its count), each job's head SHA, each run's check suite,
// and the trusted definition blobs. Every github-actions check is a job's own check run unless a test marks it `unbound`; facts a test sets explicitly are never overwritten.
import { ACTIONS_APP_ID, DEFINITION_BOUND_WORKFLOWS, WORKFLOWS } from '../orchestrator/delivery/required-checks.mjs'

export const TRUSTED_BLOBS = Object.freeze({ [WORKFLOWS.ci]: 'c'.repeat(40), [WORKFLOWS.mobile]: 'd'.repeat(40), [WORKFLOWS.staging]: 'e'.repeat(40) })
export const suiteOf = (runId) => 70_000_000 + runId
const posInt = (x) => Number.isSafeInteger(x) && x >= 1

/** @param {{runs:object[], checks:object[]}} v  @returns the view with jobs, job_listings, check suites, definition blobs and trusted_workflow_blobs added */
export function withReaderFacts(v, { unbound = (c) => c.unbound === true } = {}) {
  const runs = (v.runs ?? []).map((r) => ({ ...r, ...(Object.hasOwn(r, 'check_suite_id') ? {} : { check_suite_id: suiteOf(r.id) }),
    ...(DEFINITION_BOUND_WORKFLOWS.includes(r.workflow) && !Object.hasOwn(r, 'workflow_blob_sha') ? { workflow_blob_sha: TRUSTED_BLOBS[r.workflow] } : {}) }))
  const suite = new Map(runs.map((r) => [r.id, r.check_suite_id]))
  const checks = (v.checks ?? []).map((c) => (Object.hasOwn(c, 'check_suite_id') ? { ...c } : { ...c, check_suite_id: suite.get(c.run_id) ?? suiteOf(c.run_id) }))
  const jobs = Object.hasOwn(v, 'jobs') ? v.jobs : checks.filter((c) => c.app_id === ACTIONS_APP_ID && !unbound(c)).map((c) => ({ id: c.id, check_run_id: c.id, run_id: c.run_id, run_attempt: c.attempt, name: c.name, status: c.status, conclusion: c.conclusion ?? null, head_sha: c.head_sha }))
  const keys = new Map()
  for (const r of runs) if (posInt(r.id) && posInt(r.attempt)) for (let a = 1; a <= r.attempt; a += 1) keys.set(`${r.id}:${a}`, [r.id, a])
  for (const j of Array.isArray(jobs) ? jobs : []) if (posInt(j?.run_id) && posInt(j?.run_attempt)) keys.set(`${j.run_id}:${j.run_attempt}`, [j.run_id, j.run_attempt])
  const job_listings = Object.hasOwn(v, 'job_listings') ? v.job_listings : [...keys.values()].map(([run_id, run_attempt]) => ({ run_id, run_attempt, complete: true, total_count: (Array.isArray(jobs) ? jobs : []).filter((j) => j?.run_id === run_id && j?.run_attempt === run_attempt).length }))
  return { ...v, runs, checks, jobs, job_listings, trusted_workflow_blobs: Object.hasOwn(v, 'trusted_workflow_blobs') ? v.trusted_workflow_blobs : { ...TRUSTED_BLOBS } }
}
