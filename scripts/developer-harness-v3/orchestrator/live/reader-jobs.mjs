// Developer Harness V3 (V3 activation, INT-05 / R-38) — the READER's JOBS LISTING: pure normalization and strict validation of what the reader account's read-only GitHub client fetches for ONE workflow run
// attempt (GET /repos/{owner}/{repo}/actions/runs/{run_id}/attempts/{attempt}/jobs, every page), and the structural rule a reader VIEW must satisfy before its jobs can attribute any check run.
//   * a listing is COMPLETE only when every page was read and agrees: one stable `total_count`, full pages before the last, exactly `total_count` jobs, unique job ids, unique check runs, every job of THIS run and
//     attempt, one head SHA, and a `check_run_url` that names a check run of THIS repository (https://api.github.com/repos/<owner>/<repo>/check-runs/<id>, nothing else);
//   * anything else is NOT a listing: the attempt is recorded `complete: false` and binds nothing (required-checks.mjs never attributes a check run through it — fail closed, never success);
//   * the view carries `job_listings` = [{run_id, run_attempt, complete, total_count}] beside `jobs`; every job must belong to a listed attempt and every complete listing must hold exactly its count.
// No I/O, no imports: the transport (reader account) fetches the pages; this module decides what they prove.
const plain = (x) => x !== null && typeof x === 'object' && !Array.isArray(x) && Object.getPrototypeOf(x) === Object.prototype
const posInt = (x) => Number.isSafeInteger(x) && x >= 1
const SHA = /^[0-9a-f]{40}([0-9a-f]{24})?$/
const REPO = /^[A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100}$/
export const JOB_STATUSES = Object.freeze(['queued', 'in_progress', 'completed', 'waiting', 'requested', 'pending'])
export const JOB_CONCLUSIONS = Object.freeze(['success', 'failure', 'neutral', 'cancelled', 'skipped', 'timed_out', 'action_required'])
export const JOBS_DEFAULTS = Object.freeze({ perPage: 100, maxPages: 10, maxNameLength: 200 })
const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/** @returns {number|null} the check run id named by a job's `check_run_url`, only for THIS repository's check-runs endpoint (exact form; no query, fragment, trailing slash or other host) */
export function parseCheckRunUrl(url, repository) {
  if (typeof url !== 'string' || typeof repository !== 'string' || !REPO.test(repository) || url.length > 300) return null
  const m = new RegExp(`^https://api\\.github\\.com/repos/${esc(repository)}/check-runs/([1-9][0-9]{0,18})$`).exec(url)
  if (!m) return null
  const id = Number(m[1]); return Number.isSafeInteger(id) ? id : null
}

const incomplete = (runId, runAttempt, code) => Object.freeze({ ok: false, code, listing: Object.freeze({ run_id: runId, run_attempt: runAttempt, complete: false, total_count: null }), jobs: Object.freeze([]) })

/**
 * Normalize every page of ONE attempt's jobs listing. @param {{repository:string, runId:number, runAttempt:number, pages:object[], perPage?:number, maxPages?:number}} o
 * @returns {{ok:true, listing:{run_id, run_attempt, complete:true, total_count}, jobs:object[]}|{ok:false, code:string, listing:{run_id, run_attempt, complete:false, total_count:null}, jobs:[]}}
 */
export function normalizeJobsListing({ repository, runId, runAttempt, pages, perPage = JOBS_DEFAULTS.perPage, maxPages = JOBS_DEFAULTS.maxPages }) {
  if (typeof repository !== 'string' || !REPO.test(repository)) return incomplete(runId, runAttempt, 'JOBS.REPOSITORY_INVALID')
  if (!posInt(runId) || !posInt(runAttempt)) return incomplete(runId, runAttempt, 'JOBS.ATTEMPT_INVALID')
  if (!posInt(perPage) || perPage > 100 || !posInt(maxPages)) return incomplete(runId, runAttempt, 'JOBS.PAGING_INVALID')
  if (!Array.isArray(pages) || pages.length === 0 || pages.length > maxPages) return incomplete(runId, runAttempt, 'JOBS.PAGES_MISSING')
  let total = null; const jobs = []; const ids = new Set(); const checkRuns = new Set(); let head = null
  for (let i = 0; i < pages.length; i += 1) {
    const p = pages[i]
    if (!plain(p) || !Number.isSafeInteger(p.total_count) || p.total_count < 0 || !Array.isArray(p.jobs)) return incomplete(runId, runAttempt, 'JOBS.PAGE_MALFORMED')
    if (total === null) total = p.total_count; else if (p.total_count !== total) return incomplete(runId, runAttempt, 'JOBS.TOTAL_CHANGED') // a job appeared or vanished between pages: pages may overlap or skip
    const last = i === pages.length - 1
    if (p.jobs.length > perPage || (!last && p.jobs.length !== perPage)) return incomplete(runId, runAttempt, 'JOBS.PAGE_SHORT')
    for (const j of p.jobs) {
      if (!plain(j) || !posInt(j.id) || ids.has(j.id)) return incomplete(runId, runAttempt, 'JOBS.JOB_ID_INVALID_OR_DUPLICATE')
      if (j.run_id !== runId || j.run_attempt !== runAttempt) return incomplete(runId, runAttempt, 'JOBS.JOB_OF_ANOTHER_ATTEMPT')
      if (typeof j.head_sha !== 'string' || !SHA.test(j.head_sha) || (head !== null && j.head_sha !== head)) return incomplete(runId, runAttempt, 'JOBS.HEAD_INCONSISTENT')
      if (typeof j.name !== 'string' || j.name.length === 0 || j.name.length > JOBS_DEFAULTS.maxNameLength) return incomplete(runId, runAttempt, 'JOBS.NAME_INVALID')
      if (!JOB_STATUSES.includes(j.status)) return incomplete(runId, runAttempt, 'JOBS.STATUS_INVALID')
      const conclusion = j.conclusion ?? null
      if (conclusion !== null && !JOB_CONCLUSIONS.includes(conclusion)) return incomplete(runId, runAttempt, 'JOBS.CONCLUSION_INVALID')
      if ((j.status === 'completed') !== (conclusion !== null)) return incomplete(runId, runAttempt, 'JOBS.CONCLUSION_INCONSISTENT') // a completed job has a conclusion; a running one has none
      const cr = parseCheckRunUrl(j.check_run_url, repository); if (cr === null) return incomplete(runId, runAttempt, 'JOBS.CHECK_RUN_URL_INVALID')
      if (checkRuns.has(cr)) return incomplete(runId, runAttempt, 'JOBS.CHECK_RUN_CLAIMED_TWICE')
      ids.add(j.id); checkRuns.add(cr); head = j.head_sha
      jobs.push(Object.freeze({ id: j.id, check_run_id: cr, run_id: runId, run_attempt: runAttempt, name: j.name, status: j.status, conclusion, head_sha: j.head_sha }))
    }
    if (last && pages.length !== Math.max(1, Math.ceil(total / perPage))) return incomplete(runId, runAttempt, 'JOBS.PAGE_COUNT_MISMATCH')
  }
  if (jobs.length !== total) return incomplete(runId, runAttempt, 'JOBS.COUNT_MISMATCH')
  return Object.freeze({ ok: true, listing: Object.freeze({ run_id: runId, run_attempt: runAttempt, complete: true, total_count: total }), jobs: Object.freeze(jobs) })
}

/**
 * The structural rule for a reader VIEW's job facts (remote-state.mjs refuses a view that breaks it). A view may carry no jobs at all (then nothing is attributable); if it carries jobs, every one must belong to a
 * listed attempt, every listing must state its completeness explicitly, and a complete listing must hold exactly `total_count` unique jobs. @returns {string[]} problems
 */
export function jobFactsProblems(view) {
  const p = []
  if (!plain(view)) return ['JOBS.VIEW_NOT_OBJECT']
  if (view.jobs === undefined && view.job_listings === undefined) return p
  if (!Array.isArray(view.jobs) || !Array.isArray(view.job_listings)) return ['JOBS.FACTS_INCOMPLETE']
  const key = (r, a) => `${r}:${a}`; const listings = new Map()
  for (const l of view.job_listings) {
    if (!plain(l) || !posInt(l.run_id) || !posInt(l.run_attempt) || typeof l.complete !== 'boolean' || !(l.total_count === null || (Number.isSafeInteger(l.total_count) && l.total_count >= 0)) || (l.complete && l.total_count === null)) { p.push('JOBS.LISTING_MALFORMED'); continue }
    if (listings.has(key(l.run_id, l.run_attempt))) p.push('JOBS.LISTING_DUPLICATE'); else listings.set(key(l.run_id, l.run_attempt), { l, n: 0, ids: new Set() })
  }
  const checkRuns = new Set()
  for (const j of view.jobs) {
    if (!plain(j) || !posInt(j.id) || !posInt(j.check_run_id) || !posInt(j.run_id) || !posInt(j.run_attempt)) { p.push('JOBS.JOB_MALFORMED'); continue }
    const e = listings.get(key(j.run_id, j.run_attempt)); if (!e) { p.push('JOBS.JOB_WITHOUT_LISTING'); continue }
    if (e.ids.has(j.id)) p.push('JOBS.JOB_DUPLICATE'); e.ids.add(j.id); e.n += 1
    if (checkRuns.has(j.check_run_id)) p.push('JOBS.CHECK_RUN_CLAIMED_TWICE'); checkRuns.add(j.check_run_id)
  }
  for (const { l, n } of listings.values()) if (l.complete && n !== l.total_count) p.push('JOBS.LISTING_COUNT_MISMATCH')
  if (view.trusted_workflow_blobs !== undefined && (!plain(view.trusted_workflow_blobs) || !Object.values(view.trusted_workflow_blobs).every((b) => typeof b === 'string' && SHA.test(b)))) p.push('JOBS.TRUSTED_BLOBS_MALFORMED')
  return [...new Set(p)]
}

/** The listing that may attribute check runs of (runId, attempt): exactly one, explicitly complete, holding exactly its count. @returns {object|null} */
export function completeListing(view, runId, attempt) {
  if (!Array.isArray(view?.job_listings) || !Array.isArray(view?.jobs)) return null
  const ls = view.job_listings.filter((l) => plain(l) && l.run_id === runId && l.run_attempt === attempt)
  if (ls.length !== 1 || ls[0].complete !== true || !Number.isSafeInteger(ls[0].total_count)) return null
  const jobs = view.jobs.filter((j) => plain(j) && j.run_id === runId && j.run_attempt === attempt)
  if (jobs.length !== ls[0].total_count || new Set(jobs.map((j) => j.id)).size !== jobs.length) return null
  return { listing: ls[0], jobs }
}
