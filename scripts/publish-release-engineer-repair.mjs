#!/usr/bin/env node
// Trusted publisher for the Claude release engineer. Claude only edits/tests locally and hands over a
// patch; this script (the only holder of the write-capable GitHub App token) creates exactly ONE commit
// per attempt, stamps the authoritative recovery-lineage trailers, pushes normally (never force) and
// creates or updates exactly one PR. Every precondition failure throws, so publishing fails closed.
import { execFileSync } from 'node:child_process'
import { appendFileSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  MAX_AUTOMATIC_REPAIR_ATTEMPTS,
  PUBLISHER_EMAIL,
  PUBLISHER_NAME,
  RUN_ID_PATTERN,
  ROOT_PATTERN,
  formatTrailers,
  ownerRequiredMarkerName,
  parseTrailers,
  recoveryBranchFor,
} from './recovery-lineage.mjs'
import { findHumanOnlyPath, linkPathsFromRawZ } from './automation-path-policy.mjs'
import { gitHubPushEnv } from './publisher-git-auth.mjs'

const SHA = /^[0-9a-f]{40}$/
const BRANCH = /^[A-Za-z0-9._/-]{1,200}$/
const MARK_START = '<!-- patelrep-recovery:start -->'
const MARK_END = '<!-- patelrep-recovery:end -->'
const HISTORY_HEADING = '### History'
const MAX_SUMMARY_CHARS = 6000

function fail(message) {
  throw new Error(`publish repair: ${message}`)
}

function sanitizeSummary(text) {
  return String(text ?? '').replace(/<!--/g, '&lt;!--').slice(0, MAX_SUMMARY_CHARS).trim()
}

/** Builds the single repair commit message; trailers are the authoritative lineage record. */
export function buildCommitMessage({ upstreamWorkflow, failedRunId, root, attempt }) {
  const subject = `fix: automated repair of ${upstreamWorkflow} failure (attempt ${attempt}/${MAX_AUTOMATIC_REPAIR_ATTEMPTS})`
  const body = `Automated repair by the PatelRep release engineer for ${upstreamWorkflow} run ${failedRunId}.`
  return `${subject}\n\n${body}\n\n${formatTrailers({ root, attempt, sourceRun: failedRunId })}\n`
}

/** Renders the managed recovery section, keeping prior history; PR text is never the retry counter. */
export function renderPrBody({ existingBody, root, attempt, failedRunId, upstreamWorkflow, commitSha, summary, manual }) {
  const body = existingBody ?? ''
  const start = body.indexOf(MARK_START)
  const end = body.indexOf(MARK_END)
  const outside = start >= 0 && end > start ? `${body.slice(0, start)}${body.slice(end + MARK_END.length)}`.trim() : body.trim()
  let history = []
  if (start >= 0 && end > start) {
    const section = body.slice(start, end)
    const at = section.indexOf(HISTORY_HEADING)
    if (at >= 0) history = section.slice(at + HISTORY_HEADING.length).split('\n').filter((line) => line.startsWith('- attempt '))
  }
  history.push(`- attempt ${attempt}${manual ? ' (manual)' : ''}: ${upstreamWorkflow} run ${failedRunId} → ${commitSha.slice(0, 7)}`)
  const section = [
    MARK_START,
    '## Automated recovery (PatelRep release engineer)',
    `- Root failure: run ${root}`,
    `- Latest failure: ${upstreamWorkflow} run ${failedRunId}`,
    `- Autonomous attempt: ${attempt}/${MAX_AUTOMATIC_REPAIR_ATTEMPTS}${manual ? ' (manual dispatch; not bound by the automatic cap)' : ''}`,
    `<!-- patelrep-recovery:meta root=${root} attempt=${attempt} (informational; commit trailers are authoritative) -->`,
    '',
    '### Latest repair',
    sanitizeSummary(summary) || '_The repair agent provided no summary; see the commit and workflow run._',
    '',
    '### Safety notes',
    '- Claude edited and tested locally only; this commit was created and pushed by the trusted publisher (no force push).',
    '- No production credentials, environments, migrations or releases were involved. Normal CI Gate and Staging Gate must pass before merge; nothing is auto-merged.',
    '',
    HISTORY_HEADING,
    ...history,
    MARK_END,
  ].join('\n')
  return outside ? `${outside}\n\n${section}\n` : `${section}\n`
}

/**
 * Phase 0.2 Phase E (PR-B): the publisher never writes a record that authorizes automation itself (production migration
 * registry, recovery floor and evidence, staging approval records, the V2/V3 enforcement set and its protected-transition
 * register, agent configuration), in any alias or rename direction, and never appends a commit to a pull request that
 * already changes one (that would move a reviewed authorization head). The shared definition is automation-path-policy.mjs.
 */
export function requireNoAuthorizationPaths(paths, what) {
  const hit = findHumanOnlyPath(paths)
  if (hit) fail(`${what} ${hit.path} is a human-only ${hit.category} path; the release engineer never publishes it`)
}

async function requireTargetPrHasNoAuthorizationPaths(deps, pr) {
  const files = await deps.listPrFiles(pr.number)
  if (!Array.isArray(files) || !Number.isInteger(pr.changed_files) || files.length !== pr.changed_files) {
    fail(`PR #${pr.number} changed-file list could not be proven complete`)
  }
  const names = files.flatMap((f) => [f.filename, f.previous_filename || null])
  if (names.some((n) => n != null && (typeof n !== 'string' || /[\u0000-\u001f\u007f]/.test(n)))) fail(`PR #${pr.number} lists a file name with a control character`)
  requireNoAuthorizationPaths(names, `PR #${pr.number} already changes`)
  return names
}

/**
 * F3 (owner decision 2026-12-03): the release engineer never publishes a change under .github/ (workflow files included, in any
 * alias, case or rename direction), never adds a symbolic link or submodule, and never appends to a PR that already changes
 * .github/. Such a repair is a diagnosis for the owner: nothing is committed or pushed, the proposed patch stays in the
 * repair job's `repair-output` artifact, and the run ends with an actionable owner-required result (not a failure, so it is
 * never retried as a repair of its own).
 */
export const OWNER_APPLIED_CATEGORIES = Object.freeze(['github-automation'])
const ownerRequired = (reason, paths) => ({ action: 'owner_required', reason, paths })

function requireOpenSameRepoPr(pr, repo, expectedBranch, expectedSha) {
  if (pr.state !== 'open') fail(`PR #${pr.number} is no longer open`)
  if (pr.base?.ref !== 'main') fail(`PR #${pr.number} does not target main`)
  if (pr.head?.repo?.full_name !== repo) fail(`PR #${pr.number} is not from this repository`)
  if (pr.head.ref !== expectedBranch) fail(`PR #${pr.number} head branch changed to ${pr.head.ref}`)
  if (pr.head.sha !== expectedSha) fail(`PR #${pr.number} head moved to ${pr.head.sha} while the repair ran; refusing to overwrite`)
}

/**
 * @param {object} input repo, repairSha, repairBranch, repairPrNumber ('' for none), root, attempt, failedRunId,
 *   upstreamWorkflow, manual, summary
 * @param {object} deps headSha, applyPatch, hasStagedChanges, stagedPaths(sha), stagedLinks(sha), commit(message), commitsAhead(sha), push(branch),
 *   getPr(n), listPrFiles(n), findOpenPrs(branch), remoteBranchSha(branch), createPr({title, body, head}), updatePrBody(n, body)
 */
export async function publishRepair(input, deps) {
  const { repo, repairSha, repairBranch, repairPrNumber, root, attempt, failedRunId, upstreamWorkflow, manual = false, summary = '' } = input
  if (!SHA.test(repairSha ?? '')) fail('repair SHA is invalid')
  if (!BRANCH.test(repairBranch ?? '') || repairBranch === 'main') fail('repair branch is invalid')
  if (!ROOT_PATTERN.test(root ?? '')) fail('root is invalid')
  if (!RUN_ID_PATTERN.test(String(failedRunId))) fail('failed run id is invalid')
  if (!Number.isInteger(attempt) || attempt < 1) fail('attempt is invalid')
  if (!manual && attempt > MAX_AUTOMATIC_REPAIR_ATTEMPTS) fail('automatic attempt limit exceeded')

  if ((await deps.headSha()) !== repairSha) fail('checkout HEAD is not the exact repair SHA; Claude must not change history')

  if (repairPrNumber) {
    const target = await deps.getPr(Number(repairPrNumber))
    requireOpenSameRepoPr(target, repo, repairBranch, repairSha)
    const prPaths = await requireTargetPrHasNoAuthorizationPaths(deps, target)
    const prWorkflow = findHumanOnlyPath(prPaths, OWNER_APPLIED_CATEGORIES)
    if (prWorkflow) return ownerRequired(`PR #${target.number} already changes ${prWorkflow.path}; the release engineer never adds commits to it`, [prWorkflow.path])
  } else {
    if (repairBranch !== recoveryBranchFor(root)) fail('new recovery branch must be claude/recovery-<root>')
    // A NEW recovery branch must start from a commit already on main: otherwise the one repair commit would carry along
    // whatever the unmerged base already changes (authorization records, .github) into an App-authored PR.
    if ((await deps.isOnMain(repairSha)) !== true) fail(`repair SHA ${repairSha} is not on main; a new recovery branch must start from main`)
    if (await deps.remoteBranchSha(repairBranch)) fail(`recovery branch ${repairBranch} already exists; refusing to overwrite or reuse it`)
    if ((await deps.findOpenPrs(repairBranch)).length > 0) fail(`an open PR already exists for ${repairBranch}`)
  }

  await deps.applyPatch()
  if (!(await deps.hasStagedChanges())) fail('the repair produced no changes')
  const staged = await deps.stagedPaths(repairSha)
  if (!Array.isArray(staged) || staged.length === 0) fail('the staged change list could not be read')
  requireNoAuthorizationPaths(staged, 'the repair changes')
  const workflow = findHumanOnlyPath(staged, OWNER_APPLIED_CATEGORIES)
  if (workflow) return ownerRequired(`the repair changes ${workflow.path}, which only the owner may apply`, staged.filter((p) => findHumanOnlyPath([p], OWNER_APPLIED_CATEGORIES)))
  const links = await deps.stagedLinks(repairSha)
  if (!Array.isArray(links)) fail('the staged link list could not be read')
  if (links.length > 0) return ownerRequired(`the repair adds a symbolic link or submodule at ${links[0]}`, links)

  const commitSha = await deps.commit(buildCommitMessage({ upstreamWorkflow, failedRunId, root, attempt }))
  if ((await deps.commitsAhead(repairSha)) !== 1) fail('expected exactly one repair commit')
  const stamped = parseTrailers(await deps.commitMessage(commitSha))
  if (!stamped || stamped.root !== root || stamped.attempt !== attempt || stamped.sourceRun !== String(failedRunId)) {
    fail('commit trailers do not match the expected lineage')
  }

  // Re-prove the remote target immediately before the (non-force) push.
  if (repairPrNumber) {
    requireOpenSameRepoPr(await deps.getPr(Number(repairPrNumber)), repo, repairBranch, repairSha)
  } else if (await deps.remoteBranchSha(repairBranch)) {
    fail(`recovery branch ${repairBranch} appeared during the repair; refusing to overwrite it`)
  }
  await deps.push(repairBranch)

  const entry = { root, attempt, failedRunId, upstreamWorkflow, commitSha, summary, manual }
  if (repairPrNumber) {
    const pr = await deps.getPr(Number(repairPrNumber))
    await deps.updatePrBody(pr.number, renderPrBody({ ...entry, existingBody: pr.body }))
    return { action: 'updated', prNumber: pr.number, commitSha }
  }
  // Another run may have opened the PR meanwhile; never create a duplicate.
  const existing = await deps.findOpenPrs(repairBranch)
  if (existing.length > 0) {
    await deps.updatePrBody(existing[0].number, renderPrBody({ ...entry, existingBody: existing[0].body }))
    return { action: 'updated', prNumber: existing[0].number, commitSha }
  }
  const prNumber = await deps.createPr({
    title: `fix: automated repair for ${upstreamWorkflow} failure (run ${root})`,
    body: renderPrBody({ ...entry, existingBody: '' }),
    head: repairBranch,
  })
  return { action: 'created', prNumber, commitSha }
}

function run(cmd, args, options = {}) {
  return execFileSync(cmd, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'], ...options })
}

export function realDeps({ repo, patchFile }) {
  const gh = (args) => run('gh', args)
  const gitEnv = {
    ...process.env,
    GIT_AUTHOR_NAME: PUBLISHER_NAME,
    GIT_AUTHOR_EMAIL: PUBLISHER_EMAIL,
    GIT_COMMITTER_NAME: PUBLISHER_NAME,
    GIT_COMMITTER_EMAIL: PUBLISHER_EMAIL,
  }
  return {
    headSha: async () => run('git', ['rev-parse', 'HEAD']).trim(),
    applyPatch: async () => { run('git', ['apply', '--index', '--binary', '--whitespace=nowarn', patchFile]) },
    hasStagedChanges: async () => {
      try { run('git', ['diff', '--cached', '--quiet']); return false } catch { return true }
    },
    commit: async (message) => {
      run('git', ['commit', '--quiet', '--message', message], { env: gitEnv })
      return run('git', ['rev-parse', 'HEAD']).trim()
    },
    commitMessage: async (sha) => run('git', ['log', '-1', '--format=%B', sha]),
    commitsAhead: async (sha) => Number(run('git', ['rev-list', '--count', `${sha}..HEAD`]).trim()),
    // NUL-separated, never quoted/escaped; --no-renames lists both sides of a rename. A control character fails closed.
    stagedPaths: async (sha) => {
      const paths = run('git', ['diff', '--cached', '--name-only', '--no-renames', '-z', sha]).split('\0').filter((p) => p !== '')
      if (paths.some((p) => /[\u0000-\u001f\u007f]/.test(p))) fail('a staged path contains a control character')
      return paths
    },
    // The checkout fetched all branches (fetch-depth 0); a missing origin/main or an error is "not on main" (fail closed).
    isOnMain: async (sha) => {
      try { execFileSync('git', ['merge-base', '--is-ancestor', sha, 'refs/remotes/origin/main'], { stdio: 'ignore' }); return true } catch { return false }
    },
    stagedLinks: async (sha) => linkPathsFromRawZ(run('git', ['diff', '--cached', '--raw', '--no-renames', '--no-abbrev', '-z', sha])),
    // The checkout persists no credential; only this push receives the App token (scoped header, this child process only).
    push: async (branch) => { run('git', ['push', 'origin', `HEAD:refs/heads/${branch}`], { env: gitHubPushEnv(process.env.GH_TOKEN) }) },
    getPr: async (number) => JSON.parse(gh(['api', `repos/${repo}/pulls/${number}`])),
    listPrFiles: async (number) => gh(['api', '--paginate', `repos/${repo}/pulls/${number}/files?per_page=100`, '--jq', '.[] | [.filename, (.previous_filename // "")] | @json'])
      .split('\n').filter((line) => line !== '').map((line) => { const [filename, previous] = JSON.parse(line); return { filename, previous_filename: previous || null } }),
    findOpenPrs: async (branch) =>
      JSON.parse(gh(['api', `repos/${repo}/pulls?state=open&per_page=100&head=${encodeURIComponent(`${repo.split('/')[0]}:${branch}`)}`])),
    remoteBranchSha: async (branch) => run('git', ['ls-remote', '--heads', 'origin', `refs/heads/${branch}`]).split(/\s/)[0] || null,
    createPr: async ({ title, body, head }) =>
      JSON.parse(gh(['api', '--method', 'POST', `repos/${repo}/pulls`, '-f', `title=${title}`, '-f', `body=${body}`, '-f', `head=${head}`, '-f', 'base=main'])).number,
    updatePrBody: async (number, body) => { gh(['api', '--method', 'PATCH', `repos/${repo}/pulls/${number}`, '-f', `body=${body}`]) },
  }
}

async function main() {
  const env = process.env
  const patchFile = path.resolve(env.PATCH_FILE ?? '')
  if (!env.PATCH_FILE || !existsSync(patchFile) || statSync(patchFile).size === 0) fail('no repair patch was provided')
  const summaryFile = env.SUMMARY_FILE && existsSync(env.SUMMARY_FILE) ? readFileSync(env.SUMMARY_FILE, 'utf8') : ''
  const result = await publishRepair(
    {
      repo: env.REPO,
      repairSha: env.REPAIR_SHA,
      repairBranch: env.REPAIR_BRANCH,
      repairPrNumber: env.REPAIR_PR_NUMBER ?? '',
      root: env.ROOT_FAILED_RUN_ID,
      attempt: Number(env.REPAIR_ATTEMPT),
      failedRunId: env.FAILED_RUN_ID,
      upstreamWorkflow: env.UPSTREAM_WORKFLOW,
      manual: env.MANUAL === 'true',
      summary: summaryFile,
    },
    realDeps({ repo: env.REPO, patchFile }),
  )
  if (result.action === 'owner_required') {
    const report = renderOwnerRequired({ ...result, root: env.ROOT_FAILED_RUN_ID, failedRunId: env.FAILED_RUN_ID, upstreamWorkflow: env.UPSTREAM_WORKFLOW })
    console.log(`::warning::Owner action required: ${clean(result.reason)}. Nothing was committed or pushed.`)
    if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, report)
    // Dedupe marker (identifiers only, no patch content): the resolver skips a later automatic run for the same upstream
    // workflow and exact code while this marker exists, so a persistent failure does not re-run Claude every time.
    const key = ownerRequiredMarkerName(env.UPSTREAM_WORKFLOW, env.REPAIR_SHA)
    const dir = path.join(env.RUNNER_TEMP || '.', 'owner-required')
    mkdirSync(dir, { recursive: true })
    writeFileSync(path.join(dir, 'marker.json'), `${JSON.stringify({ upstream_workflow: env.UPSTREAM_WORKFLOW, repair_sha: env.REPAIR_SHA, root: env.ROOT_FAILED_RUN_ID })}\n`)
    if (env.GITHUB_OUTPUT) appendFileSync(env.GITHUB_OUTPUT, `owner_required=true\nowner_required_key=${key}\n`)
    return
  }
  console.log(`Repair ${result.action}: PR #${result.prNumber} at ${result.commitSha}`)
}

/** Control characters (workflow-command and markdown injection) replaced in anything echoed to the log or summary. */
const clean = (s) => String(s ?? '').replace(/[\u0000-\u001f\u007f`]/g, '?')

/** The owner-required job summary: what was refused, where the proposed patch is, and that no retry follows. */
export function renderOwnerRequired({ reason, paths, root, failedRunId, upstreamWorkflow }) {
  const list = (paths ?? []).slice(0, 20).map((p) => `- \`${clean(p).slice(0, 200)}\``)
  return [
    '## Owner action required (release engineer)',
    '',
    `The repair for ${clean(upstreamWorkflow).slice(0, 80)} run ${clean(failedRunId)} (recovery root ${clean(root)}) was NOT published: ${clean(reason)}.`,
    'Automated publishers never create, modify, rename or delete files under `.github/` (workflow files included) and never add',
    'symbolic links or submodules. Nothing was committed or pushed, and no PR was created or updated.',
    '',
    ...list,
    '',
    "Next step: download this run's `repair-output` artifact (`repair.patch` and `summary.md`, see \"Owner action required\"),",
    'review it, and apply it yourself on a branch through the normal PR, CI Gate and Staging Gate path.',
    'This result is final: later automatic runs for the same workflow and exact code are skipped while the marker artifact',
    'of this run exists (14 days); a manual dispatch of the release engineer is never skipped.',
    '',
  ].join('\n')
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(error.message)
    process.exit(1)
  })
}
