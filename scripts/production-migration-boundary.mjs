#!/usr/bin/env node
/**
 * Production migration authorization boundary (Phase 0.2 Phase E, PR-A). Every credential-bearing production database step
 * of Production Release, Production Rollback and the evidence audit runs THIS trusted script from a checkout of the run's
 * own commit on main; the release candidate is never checked out, installed, imported or executed in those jobs.
 *
 *   preflight               read-only evidence role: candidate migrations (git blobs) vs live history; when anything is
 *                           pending, the single reviewed authorization on trusted main must bind the exact candidate, files,
 *                           order, digests, history and control plane, and the approval environment must really gate.
 *                           When nothing is pending it also looks for a durable, authenticated, current schema-verification
 *                           record (production-schema-verification.mjs); without one the approval-gated job must verify.
 *   apply                   approval-gated credential, first attempt only. Mode `apply` (something pending): re-proves every
 *                           preflight fact, the recorded environment approval and freshness, then applies ONLY the authorized
 *                           files, with a final mandatory re-verification immediately before the mutation (v5 F2). Mode
 *                           `verify-schema` (nothing pending, no current record): re-proves the same facts and mutates nothing;
 *                           the job then runs the schema contracts in a READ ONLY transaction.
 *   schema-record           approval-gated credential, after the schema contracts passed: writes the durable verification record.
 *   gate                    read-only evidence role: fresh re-evaluation immediately before the API deploy (see gate module).
 *   rollback-compatibility  read-only evidence role: a rollback target must be CLEAN against production (never a mutation).
 *   evidence-role-check     read-only evidence role: the credential really is the least-privilege read-only role.
 *   review-evidence         read-only evidence role: what a reviewer needs to write an authorization record (v5 F4). Its output
 *                           is explicitly NOT an authorization; nothing in this boundary ever reads it back.
 *
 * Candidate data is read with `git cat-file` from the trusted clone: only regular, non-executable files directly under
 * supabase/migrations/, byte-identical to trusted main's copies (git blob id). Mode, symlink, nested path, submodule and content
 * substitutions are refused before anything is written to disk. The digest contract (raw blob bytes; non-empty UTF-8, no BOM)
 * applies to every PENDING file, i.e. everything an authorization can name; already-applied historical files are immutable and
 * only need to be byte-identical to main. Line endings are never normalized (255 is committed with CRLF).
 */
import { execFileSync } from 'node:child_process'
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

import { classifyPsqlFailure, evaluateLiveMigrationDrift } from './check-db-drift.mjs'
import { checkMigrations, loadMigrations } from './check-migrations.mjs'
import { EVIDENCE_ROLE_QUERY, assertEvidenceRole, describeObserved } from './production-evidence-role.mjs'
import {
  assertTrustedProductionEvidence, runApply, selectPendingMigrationFiles, verifyApplied, workspacePendingFiles,
} from './production-migration-apply-workspace.mjs'
import {
  APPROVAL_ENVIRONMENT, AUTHORIZATION_REGISTRY_PATH, DIGEST_CONTRACT, EVIDENCE_ENVIRONMENT, MAX_APPROVAL_WAIT_MINUTES,
  assertAuthorizationBinding, assertEnvironmentProtection, assertEvidenceAge, assertExactFiles, assertMigrationBlob,
  assertRunApproved, filesFingerprint, historyFingerprint, isCommit, isSha256, parseAuthorizationRegistry, refuse,
  selectAuthorization, sha256Hex, versionOf,
} from './production-migration-authorization.mjs'
import { decideMigrationGate } from './production-migration-gate.mjs'
import {
  DATABASE_IDENTITY_QUERY, MAX_SCHEMA_VERIFICATION_AGE_DAYS, SCHEMA_CONTRACTS_PATH, SCHEMA_RECORD_FILE, SCHEMA_VERIFICATION_ARTIFACT, buildSchemaRecord, databaseIdentity,
  findTrustedSchemaRecord,
} from './production-schema-verification.mjs'
import { assertProductionTarget } from './production-target-guard.mjs'

export { EVIDENCE_ROLE_QUERY, assertEvidenceRole }

/** F4: the read-only review evidence artifact. It is written here and never read back by any boundary command. */
export const REVIEW_EVIDENCE_ARTIFACT = 'production-migration-review-evidence'
export const REVIEW_EVIDENCE_FILE = 'production-migration-review-evidence.json'
export const REVIEW_EVIDENCE_NOTICE = 'Read-only review evidence. NOT an authorization: it cannot authorize a production migration, satisfy the '
  + 'migration gate or deploy anything. Only a reviewed, human-merged entry in supabase/production-reviewed-migrations.json on main authorizes.'

const MIGRATIONS_DIR = 'supabase/migrations'
const MANIFEST_PATH = 'supabase/migration-manifest.json'
const TREE_LINE = /^(\d{6}) (blob|tree|commit) ([0-9a-f]{40})\t(.+)$/s

// ---- git (trusted clone; candidate objects are data) ---------------------------------------------------------------

export function createGit(cwd = process.cwd()) {
  return (args, { binary = false } = {}) => execFileSync('git', ['--no-replace-objects', ...args], {
    cwd, encoding: binary ? 'buffer' : 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 256 * 1024 * 1024,
  })
}

const gitOk = (git, args) => {
  try {
    git(args)
    return true
  } catch {
    return false
  }
}

export function parseLsTree(output) {
  return String(output).split('\0').filter(Boolean).map((line) => {
    const match = line.match(TREE_LINE)
    if (!match) refuse('unexpected git tree listing.')
    return { mode: match[1], type: match[2], oid: match[3], path: match[4] }
  })
}

function treeEntries(git, commit) {
  const dir = parseLsTree(git(['ls-tree', '-z', commit, '--', MIGRATIONS_DIR]))
  if (dir.length !== 1 || dir[0].mode !== '040000' || dir[0].type !== 'tree' || dir[0].path !== MIGRATIONS_DIR) {
    refuse(`${MIGRATIONS_DIR} in ${commit.slice(0, 12)} is not a plain directory.`)
  }
  return parseLsTree(git(['ls-tree', '-z', commit, '--', `${MIGRATIONS_DIR}/`]))
}

/** Exact candidate migration files as data, proven byte-identical to trusted main's copies. */
export function readCandidateMigrations(git, { candidateSha, trustedSha }) {
  if (!isCommit(candidateSha) || !isCommit(trustedSha)) refuse('candidate and trusted SHAs must be full commit SHAs.')
  if (!gitOk(git, ['cat-file', '-e', `${candidateSha}^{commit}`])) refuse(`release candidate ${candidateSha} is not a commit in the trusted clone.`)
  if (!gitOk(git, ['merge-base', '--is-ancestor', candidateSha, trustedSha])) refuse(`release candidate ${candidateSha} is not an ancestor of the trusted control plane.`)
  const treeSha = git(['rev-parse', `${candidateSha}^{tree}`]).trim()
  const trusted = new Map(treeEntries(git, trustedSha).map((entry) => [entry.path, entry]))
  const files = treeEntries(git, candidateSha).map((entry) => {
    const name = entry.path.slice(MIGRATIONS_DIR.length + 1)
    if (!entry.path.startsWith(`${MIGRATIONS_DIR}/`) || name.includes('/') || versionOf(name) === null) {
      refuse(`candidate entry ${JSON.stringify(entry.path.slice(0, 120))} is not a migration file directly under ${MIGRATIONS_DIR}.`)
    }
    if (entry.type !== 'blob' || entry.mode !== '100644') refuse(`candidate ${name} is not a regular non-executable file (mode ${entry.mode}).`)
    const main = trusted.get(entry.path)
    if (!main || main.oid !== entry.oid || main.mode !== entry.mode) refuse(`candidate ${name} is not byte-identical to trusted main's copy.`)
    const bytes = git(['cat-file', 'blob', entry.oid], { binary: true })
    return { filename: name, sha256: sha256Hex(bytes), bytes }
  })
  files.sort((a, b) => (versionOf(a.filename) === versionOf(b.filename) ? (a.filename < b.filename ? -1 : 1) : versionOf(a.filename) < versionOf(b.filename) ? -1 : 1))
  return { treeSha, files }
}

/** Write the candidate files (exclusive create) into a fresh directory outside the checkout and re-hash them. */
export function materializeMigrations(files, root) {
  mkdirSync(root, { recursive: true })
  const dir = mkdtempSync(join(root, 'production-candidate-migrations-'))
  for (const file of files) {
    const path = join(dir, file.filename)
    writeFileSync(path, file.bytes, { flag: 'wx', mode: 0o644 })
    if (sha256Hex(readFileSync(path)) !== file.sha256) refuse(`${file.filename} changed while it was materialized.`)
  }
  return dir
}

function trustedBytes(git, commit, path) {
  const entries = parseLsTree(git(['ls-tree', '-z', commit, '--', path]))
  if (entries.length === 0) return null
  if (entries.length !== 1 || entries[0].path !== path || entries[0].type !== 'blob' || entries[0].mode !== '100644') refuse(`${path} on trusted main is not a regular file.`)
  return git(['cat-file', 'blob', entries[0].oid], { binary: true })
}

function trustedBlob(git, commit, path) {
  const bytes = trustedBytes(git, commit, path)
  return bytes === null ? null : bytes.toString('utf8')
}

// ---- GitHub (read-only GETs with the job token) ----------------------------------------------------------------------

export function createGitHub({ repo, token }) {
  const api = (endpoint) => JSON.parse(execFileSync('gh', ['api', endpoint], {
    encoding: 'utf8', env: { ...process.env, GH_TOKEN: token }, stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 16 * 1024 * 1024,
  }))
  return {
    mainTip: () => api(`repos/${repo}/branches/main`).commit?.sha ?? '',
    environment: (name) => {
      const env = api(`repos/${repo}/environments/${name}`)
      return {
        name: env.name ?? null,
        can_admins_bypass: env.can_admins_bypass ?? null,
        deployment_branch_policy: env.deployment_branch_policy ?? null,
        protection_rules: (env.protection_rules ?? []).map((rule) => ({ type: rule.type, prevent_self_review: rule.prevent_self_review === true, reviewers: (rule.reviewers ?? []).map((item) => (item.type === 'User' ? item.reviewer?.login ?? '' : `team:${item.reviewer?.slug ?? ''}`)) })),
      }
    },
    branchPolicies: (name) => (api(`repos/${repo}/environments/${name}/deployment-branch-policies?per_page=100`).branch_policies ?? [])
      .map((policy) => ({ name: policy.name, type: policy.type })),
    runApprovals: (runId) => api(`repos/${repo}/actions/runs/${runId}/approvals`)
      .map((item) => ({ state: item.state, user: { login: item.user?.login ?? '' }, environments: (item.environments ?? []).map((env) => ({ name: env.name })) })),
    // F1: durable schema-verification records (read-only; the job token's actions: read and checks: read). Candidates come only
    // from completed Production Release runs on main dispatched by workflow_dispatch in the record window (never from the
    // repository-wide artifact listing, which anyone's pull-request runs can flood); listing metadata is still filtered before
    // anything is fetched, and the record is downloaded by artifact id (never by name) and checked against its digest.
    schemaRecords: () => ({
      repositoryId: () => api(`repos/${repo}`).id,
      listArtifacts: () => {
        const since = Date.now() - (MAX_SCHEMA_VERIFICATION_AGE_DAYS + 1) * 86_400_000
        const runs = (api(`repos/${repo}/actions/workflows/production-release.yml/runs?branch=main&event=workflow_dispatch&status=completed&per_page=100`).workflow_runs ?? [])
          .filter((run) => Date.parse(run.created_at ?? '') >= since)
        return runs.flatMap((run) => api(`repos/${repo}/actions/runs/${run.id}/artifacts?name=${SCHEMA_VERIFICATION_ARTIFACT}&per_page=100`).artifacts ?? [])
      },
      getRun: (runId) => api(`repos/${repo}/actions/runs/${runId}/attempts/1`),
      listJobs: (runId) => api(`repos/${repo}/actions/runs/${runId}/attempts/1/jobs?per_page=100`).jobs ?? [],
      // Every page (review NEW-1), together with the check run's own annotation count so a partial read is detected.
      listAnnotations: (jobId) => ({
        count: api(`repos/${repo}/check-runs/${jobId}`).output?.annotations_count,
        annotations: execFileSync('gh', ['api', '--paginate', `repos/${repo}/check-runs/${jobId}/annotations?per_page=100`, '--jq', '.[] | @json'], {
          encoding: 'utf8', env: { ...process.env, GH_TOKEN: token }, stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 4 * 1024 * 1024,
        }).split('\n').filter(Boolean).map((line) => JSON.parse(line)),
      }),
      download: (artifact) => execFileSync('gh', ['api', `repos/${repo}/actions/artifacts/${artifact.id}/zip`], {
        encoding: 'buffer', env: { ...process.env, GH_TOKEN: token }, stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 1024 * 1024,
      }),
    }),
  }
}

// ---- psql (fixed read-only queries) ---------------------------------------------------------------------------------

export function runPsqlJson(databaseUrl, query) {
  let output
  try {
    output = execFileSync('psql', ['--no-psqlrc', '--quiet', '--set', 'ON_ERROR_STOP=1', databaseUrl, '--tuples-only', '--no-align', '--command', query],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
  } catch (error) {
    refuse(`unable to run a read-only verification query with psql (${classifyPsqlFailure(error)}).`)
  }
  const lines = output.split('\n').map((line) => line.trim()).filter(Boolean)
  if (lines.length !== 1) refuse('a read-only verification query returned an unexpected result.')
  return JSON.parse(lines[0])
}

/** Verify the evidence role (required set) and log the unenforced platform assumptions it reports (F5). */
function evidenceRole(ctx, deps) {
  const observed = assertEvidenceRole(deps.psqlJson(ctx.databaseUrl, EVIDENCE_ROLE_QUERY))
  deps.log(describeObserved(observed))
}

// ---- shared evaluation ----------------------------------------------------------------------------------------------

function liveFacts(live, candidateFiles) {
  const { evaluation, knownHistory } = live
  if (evaluation.unknownOnRemote.length) refuse(`production has migrations the candidate does not contain (${evaluation.unknownOnRemote.join(', ')}).`)
  // The same strict proof the apply path uses (exact attestation ids, unresolved rows, duplicate coverage, unapplied repairs).
  try {
    assertTrustedProductionEvidence({ evaluation, knownHistory }, 'Production evidence')
  } catch (error) {
    refuse(error.message)
  }
  const byName = new Map(candidateFiles.map((file) => [file.filename, file]))
  const pendingFiles = selectPendingMigrationFiles(evaluation.missingOnRemote, live.migrations).map((file) => {
    const candidate = byName.get(file.filename)
    if (!candidate) refuse('a pending migration is not a verified candidate file.')
    // The single digest contract for everything that can be authorized and applied.
    return { filename: file.filename, sha256: assertMigrationBlob(file.filename, candidate.bytes) }
  })
  return { status: evaluation.status, pendingFiles, historyFingerprint: historyFingerprint(live.remoteRows) }
}

function context(env) {
  const ctx = {
    repo: env.GITHUB_REPOSITORY ?? '', token: env.GH_TOKEN ?? '', ref: env.GITHUB_REF ?? '', controlPlaneSha: env.GITHUB_SHA ?? '',
    runId: env.GITHUB_RUN_ID ?? '', runAttempt: env.GITHUB_RUN_ATTEMPT ?? '', targetSha: env.TARGET_SHA ?? '',
    prNumber: env.RELEASE_PR_NUMBER ?? '', automated: env.AUTOMATED === 'true', databaseUrl: env.PRODUCTION_SUPABASE_DB_URL ?? '',
    dispatcher: env.GITHUB_TRIGGERING_ACTOR ?? '', owner: env.GITHUB_REPOSITORY_OWNER ?? '',
    root: env.RUNNER_TEMP || tmpdir(),
  }
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(ctx.repo) || !/^[1-9][0-9]*$/.test(ctx.runId) || !/^[1-9][0-9]*$/.test(ctx.runAttempt)) refuse('the run identity is unavailable.')
  if (!ctx.databaseUrl) refuse('the production database credential for this job is missing; it is never printed.')
  return ctx
}

function assertTrustedRun(ctx, git) {
  if (ctx.ref !== 'refs/heads/main') refuse(`production database steps run only from refs/heads/main (got ${JSON.stringify(ctx.ref.slice(0, 80))}).`)
  if (!isCommit(ctx.controlPlaneSha) || git(['rev-parse', 'HEAD']).trim() !== ctx.controlPlaneSha) refuse('the trusted checkout is not the run\'s own commit.')
  if (git(['status', '--porcelain', '--untracked-files=no']).trim() !== '') refuse('the trusted checkout is modified.')
}

function targetGuard(ctx, env) {
  assertProductionTarget({
    databaseUrl: ctx.databaseUrl, supabaseUrl: env.PRODUCTION_SUPABASE_URL, expectedDatabaseHost: env.PRODUCTION_EXPECTED_DATABASE_HOST,
    expectedSupabaseHost: env.PRODUCTION_EXPECTED_SUPABASE_HOST, stagingDatabaseHost: env.STAGING_DATABASE_HOST ?? '', stagingSupabaseHost: env.STAGING_SUPABASE_HOST ?? '',
  })
}

function loadCandidate(ctx, deps, sha) {
  const candidate = readCandidateMigrations(deps.git, { candidateSha: sha, trustedSha: ctx.controlPlaneSha })
  const dir = materializeMigrations(candidate.files, ctx.root)
  const manifestText = trustedBlob(deps.git, ctx.controlPlaneSha, MANIFEST_PATH)
  if (manifestText === null) refuse(`${MANIFEST_PATH} is missing on trusted main.`)
  const { violations } = checkMigrations({ migrations: loadMigrations(dir), releasedMigrations: JSON.parse(manifestText).migrations })
  if (violations.length) refuse(`candidate migration integrity failed: ${violations.slice(0, 3).join('; ')}.`)
  return { ...candidate, dir }
}

function authorize(ctx, deps, candidate, facts) {
  if (deps.github.mainTip() !== ctx.controlPlaneSha) refuse('main advanced since this run started; the trusted control plane is no longer main\'s tip. Dispatch a new release.')
  const text = trustedBlob(deps.git, ctx.controlPlaneSha, AUTHORIZATION_REGISTRY_PATH)
  if (text === null) refuse(`no reviewed authorization registry (${AUTHORIZATION_REGISTRY_PATH}) exists on trusted main; pending production migrations stay blocked.`)
  const entry = selectAuthorization(parseAuthorizationRegistry(text), { repository: ctx.repo, releaseSha: ctx.targetSha, now: deps.now() })
  // The record's window starts inside the review: not before the reviewed control-plane commit exists, and not after the main
  // commit that first introduced the entry (a post-dated record cannot become valid later through registry-only commits).
  const approvedAt = Date.parse(entry.approved_at)
  const introduced = deps.git(['log', '--reverse', '--format=%ct', `-S"${entry.id}"`, ctx.controlPlaneSha, '--', AUTHORIZATION_REGISTRY_PATH]).trim().split('\n')[0]
  const reviewedTooling = gitOk(deps.git, ['cat-file', '-e', `${entry.control_plane_sha}^{commit}`]) ? deps.git(['log', '-1', '--format=%ct', entry.control_plane_sha]).trim() : ''
  if (!/^\d+$/.test(introduced) || approvedAt > Number(introduced) * 1000 + 300_000) refuse(`authorization ${entry.id} is dated after the main commit that introduced it.`)
  if (/^\d+$/.test(reviewedTooling) && approvedAt < Number(reviewedTooling) * 1000 - 300_000) refuse(`authorization ${entry.id} predates its reviewed control-plane commit.`)
  const same = entry.control_plane_sha === ctx.controlPlaneSha
  const descendant = same || (gitOk(deps.git, ['cat-file', '-e', `${entry.control_plane_sha}^{commit}`]) && gitOk(deps.git, ['merge-base', '--is-ancestor', entry.control_plane_sha, ctx.controlPlaneSha]))
  const changedPaths = same || !descendant ? null : deps.git(['diff', '--no-renames', '--name-only', '-z', entry.control_plane_sha, ctx.controlPlaneSha]).split('\0').filter(Boolean)
  assertAuthorizationBinding(entry, {
    releaseSha: ctx.targetSha, releaseTreeSha: candidate.treeSha, prNumber: ctx.prNumber, controlPlaneSha: ctx.controlPlaneSha,
    controlPlaneIsDescendant: descendant, changedPaths, pendingFiles: facts.pendingFiles, historyFingerprint: facts.historyFingerprint,
  })
  return entry
}

function protection(deps, name, requireReviewers, dispatcher = '') {
  const environment = deps.github.environment(name)
  assertEnvironmentProtection(environment, deps.github.branchPolicies(name), { name, requireReviewers })
  const rules = (environment.protection_rules ?? []).filter((rule) => rule?.type === 'required_reviewers')
  const reviewers = rules.flatMap((rule) => rule.reviewers ?? []).filter(Boolean)
  // With "prevent self-review" on, a dispatcher who is the only reviewer can never approve: refuse before the wait, not after.
  if (requireReviewers && dispatcher && rules.some((rule) => rule.prevent_self_review === true) && reviewers.every((login) => login === dispatcher)) {
    refuse(`${name} prevents self-review and its only reviewer dispatched this run; nobody can approve it.`)
  }
  return environment
}

const evaluate = (ctx, deps, dir, allowPending) => deps.evaluateLive({ environment: 'production', databaseUrl: ctx.databaseUrl, allowPending, migrationsDirectory: dir })
const isoNow = (deps) => new Date(deps.now()).toISOString().replace(/\.\d{3}Z$/, 'Z')

/** F1: the database this job's credential reaches (system identifier and name as the database reports them, plus guarded hosts). */
function identityOf(ctx, deps, env) {
  return databaseIdentity(deps.psqlJson(ctx.databaseUrl, DATABASE_IDENTITY_QUERY), {
    expectedDatabaseHost: env.PRODUCTION_EXPECTED_DATABASE_HOST, expectedSupabaseHost: env.PRODUCTION_EXPECTED_SUPABASE_HOST,
  })
}

/** F1: raw-byte digest of trusted main's schema contracts, the only contracts a verification ever runs. */
function contractsDigest(ctx, deps) {
  const bytes = trustedBytes(deps.git, ctx.controlPlaneSha, SCHEMA_CONTRACTS_PATH)
  if (bytes === null) refuse(`${SCHEMA_CONTRACTS_PATH} is missing on trusted main.`)
  return sha256Hex(bytes)
}

/** F1 (review A-3): records are accepted only from runs whose producer code is byte-identical to what trusted main runs now. */
// The release workflow plus the boundary's complete transitive import closure (pinned against the real closure by a test).
// Consequence, by design: every change to any of these files costs one fresh, approval-gated schema verification.
export const SCHEMA_PRODUCER_PATHS = Object.freeze([
  '.github/workflows/production-release.yml', 'scripts/check-db-drift.mjs', 'scripts/check-migrations.mjs', 'scripts/migration-statement-fingerprint.mjs',
  'scripts/production-evidence-role.mjs', 'scripts/production-migration-apply-workspace.mjs', 'scripts/production-migration-authorization.mjs',
  'scripts/production-migration-boundary.mjs', 'scripts/production-migration-gate.mjs', 'scripts/production-schema-verification.mjs', 'scripts/production-target-guard.mjs',
])
const blobId = (git, sha, path) => { try { return git(['rev-parse', '--verify', '--quiet', `${sha}:${path}`]).trim() } catch { return null } }

/** F1: the newest durable record that is authenticated and current for exactly these facts ({ record } or { record: null, error }). */
function currentRecord(ctx, deps, current) {
  const source = deps.github.schemaRecords()
  let repositoryId
  try {
    repositoryId = source.repositoryId()
  } catch (error) {
    return { record: null, error: `reading the repository id failed: ${String(error.message).split('\n')[0].slice(0, 160)}` }
  }
  const result = findTrustedSchemaRecord(source, {
    repository: ctx.repo, repositoryId, owner: ctx.owner, current,
    onTrustedMain: (sha) => isCommit(sha) && gitOk(deps.git, ['cat-file', '-e', `${sha}^{commit}`]) && gitOk(deps.git, ['merge-base', '--is-ancestor', sha, ctx.controlPlaneSha]),
    sameProducer: (sha) => SCHEMA_PRODUCER_PATHS.every((path) => { const id = blobId(deps.git, sha, path); return id !== null && id === blobId(deps.git, ctx.controlPlaneSha, path) }),
  })
  if (result.record) deps.log(`Current durable schema verification: run ${result.record.run_id} (${result.record.mode}), verified ${result.record.verified_at}.`)
  else for (const reason of [...(result.error ? [result.error] : []), ...result.reasons].slice(0, 6)) deps.log(`No current durable schema verification: ${reason}`)
  return result
}

// ---- commands -------------------------------------------------------------------------------------------------------

export function preflight(env, deps) {
  const ctx = context(env)
  assertTrustedRun(ctx, deps.git)
  if (!/^[1-9][0-9]*$/.test(ctx.prNumber)) refuse('the release PR number is unavailable.')
  protection(deps, EVIDENCE_ENVIRONMENT, false)
  targetGuard(ctx, env)
  evidenceRole(ctx, deps)
  const identity = identityOf(ctx, deps, env)
  const candidate = loadCandidate(ctx, deps, ctx.targetSha)
  const facts = liveFacts(evaluate(ctx, deps, candidate.dir, true), candidate.files)
  let entry = null
  let schema = 'apply'
  if (facts.pendingFiles.length) {
    if (ctx.automated) refuse('automated recovery releases never apply production migrations; a human release with a reviewed authorization is required.')
    entry = authorize(ctx, deps, candidate, facts)
    protection(deps, APPROVAL_ENVIRONMENT, true, ctx.dispatcher)
  } else if (facts.status !== 'CLEAN') {
    refuse(`production migration status is ${facts.status}.`)
  } else {
    // F1: nothing pending is not enough; the schema contracts must be proven for this database, history and contracts digest.
    const { record, error } = currentRecord(ctx, deps, { databaseIdentity: identity, historyFingerprint: facts.historyFingerprint, contractsSha256: contractsDigest(ctx, deps), now: deps.now() })
    // A GitHub outage is not "no record": fail so the release can be retried, instead of asking for an approval it does not need.
    if (!record && error) refuse(`the schema-verification record lookup failed (${error}); retry the release.`)
    schema = record ? 'verified' : 'missing'
    if (!record) {
      if (ctx.automated) refuse('no current trusted schema verification exists for production; an automated recovery release cannot run the owner-approved verification. A human release is required.')
      protection(deps, APPROVAL_ENVIRONMENT, true, ctx.dispatcher)
    }
  }
  const pending = facts.pendingFiles.length > 0
  deps.output({
    pending: String(pending), state: pending ? 'pending' : 'none_pending', history_fingerprint: facts.historyFingerprint,
    pending_fingerprint: pending ? filesFingerprint(facts.pendingFiles) : '', pending_files: facts.pendingFiles.map((file) => file.filename).join(','),
    authorization_id: entry?.id ?? '', evaluated_at: isoNow(deps), run_attempt: ctx.runAttempt,
    control_plane_sha: ctx.controlPlaneSha, release_sha: ctx.targetSha, release_tree_sha: candidate.treeSha,
    schema_verification: schema, database_identity: identity,
  })
  const deadline = new Date(deps.now() + (MAX_APPROVAL_WAIT_MINUTES - 15) * 60_000).toISOString()
  // What the approver reviews before approving production-migration-approval (job summary of this run).
  deps.summary?.([
    `### Production migration preflight: ${pending ? `${facts.pendingFiles.length} pending migration(s), authorization \`${entry.id}\`` : 'nothing pending'}`,
    '', `Release \`${ctx.targetSha}\` (tree \`${candidate.treeSha}\`), control plane \`${ctx.controlPlaneSha}\`, history fingerprint \`${facts.historyFingerprint}\`, database identity \`${identity}\`.`,
    ...(pending ? ['', '| # | File | SHA-256 (raw blob) |', '|---|---|---|', ...facts.pendingFiles.map((file, index) => `| ${index + 1} | \`${file.filename}\` | \`${file.sha256}\` |`),
      '', `Approve only if this matches the reviewed record, and before ${deadline} (the apply refuses evidence older than ${MAX_APPROVAL_WAIT_MINUTES} minutes; 15 minutes are kept for job start-up).`] : []),
    ...(schema === 'missing' ? ['', `No current trusted schema verification exists. Approving production-migration-approval for this run applies NO migration: it runs trusted main's schema contracts in a READ ONLY transaction and records the result. Approve before ${deadline}.`] : []),
    ...(schema === 'verified' ? ['', 'A current, authenticated schema verification exists; the approval-gated job does not run.'] : []),
  ].join('\n'))
  deps.log(`Production migration preflight: ${pending ? `${facts.pendingFiles.length} pending, authorized by ${entry.id}` : `nothing pending, schema verification ${schema}`}; history ${facts.historyFingerprint}.`)
  if (pending || schema === 'missing') deps.log(`Approve production-migration-approval for THIS run only after reviewing the summary, and before ${deadline}; a later approval is refused. While this run waits it holds the production-deploy lock: reject the approval (or cancel the run) before any emergency rollback.`)
  for (const file of facts.pendingFiles) deps.log(`  ${file.filename} sha256=${file.sha256}`)
}

/**
 * F2: the final mandatory verification, run by runApply after the second dry run and immediately before `db push`. Every fact the
 * approval relied on is re-proven at a fresh clock: approval-evidence age, the environment and this run's approval, the target,
 * live history and pending set, main's tip and the authorization (expiry, revocation by a newer main commit, binding), and the
 * exact bytes and order of the files in the workspace the CLI is about to apply. Any refusal leaves the database untouched.
 */
function finalPreMutationCheck({ ctx, deps, env, p, candidate, workspace }) {
  assertEvidenceAge(p.evaluatedAt, deps.now(), MAX_APPROVAL_WAIT_MINUTES, 'the preflight evidence behind this approval')
  const environment = protection(deps, APPROVAL_ENVIRONMENT, true)
  assertRunApproved(deps.github.runApprovals(ctx.runId), environment)
  targetGuard(ctx, env)
  if (identityOf(ctx, deps, env) !== p.databaseIdentity) refuse('immediately before the mutation, the credential reaches another database than the one the preflight verified.')
  const live = evaluate(ctx, deps, candidate.dir, true)
  const facts = liveFacts(live, candidate.files)
  const entry = authorize(ctx, deps, candidate, facts)
  if (entry.id !== p.authorizationId || filesFingerprint(facts.pendingFiles) !== p.pendingFingerprint || facts.historyFingerprint !== p.historyFingerprint) {
    refuse('immediately before the mutation, the authorization, pending set or production history differs from what the approver saw.')
  }
  assertExactFiles(entry.files, workspacePendingFiles(workspace, live.remoteRows), 'files the CLI is about to apply')
  deps.log('Final pre-mutation verification passed; the verified workspace goes to the CLI now.')
}

export function apply(env, deps) {
  const ctx = context(env)
  assertTrustedRun(ctx, deps.git)
  if (ctx.runAttempt !== '1') refuse('the approval-gated apply runs only in the first attempt of a run; dispatch a new release.')
  if (ctx.automated) refuse('automated recovery releases never apply production migrations.')
  const p = { state: env.PREFLIGHT_STATE, runAttempt: env.PREFLIGHT_RUN_ATTEMPT, controlPlaneSha: env.PREFLIGHT_CONTROL_PLANE_SHA, releaseSha: env.PREFLIGHT_RELEASE_SHA,
    historyFingerprint: env.PREFLIGHT_HISTORY_FINGERPRINT, pendingFingerprint: env.PREFLIGHT_PENDING_FINGERPRINT, authorizationId: env.PREFLIGHT_AUTHORIZATION_ID, evaluatedAt: env.PREFLIGHT_EVALUATED_AT,
    schemaVerification: env.PREFLIGHT_SCHEMA_VERIFICATION, databaseIdentity: env.PREFLIGHT_DATABASE_IDENTITY }
  const mode = p.state === 'pending' && p.schemaVerification === 'apply' ? 'apply' : p.state === 'none_pending' && p.schemaVerification === 'missing' ? 'verify-schema' : null
  if (!mode || p.runAttempt !== ctx.runAttempt || p.controlPlaneSha !== ctx.controlPlaneSha || p.releaseSha !== ctx.targetSha
    || !isSha256(p.historyFingerprint) || !isSha256(p.databaseIdentity) || isSha256(p.pendingFingerprint) !== (mode === 'apply')) refuse('the preflight evidence for this apply is missing, malformed or from another run.')
  assertEvidenceAge(p.evaluatedAt, deps.now(), MAX_APPROVAL_WAIT_MINUTES, 'the preflight evidence behind this approval')
  const environment = protection(deps, APPROVAL_ENVIRONMENT, true)
  const approvers = assertRunApproved(deps.github.runApprovals(ctx.runId), environment)
  targetGuard(ctx, env)
  if (identityOf(ctx, deps, env) !== p.databaseIdentity) refuse('the approval-gated credential reaches another database than the one the preflight verified.')
  const candidate = loadCandidate(ctx, deps, ctx.targetSha)
  const facts = liveFacts(evaluate(ctx, deps, candidate.dir, true), candidate.files)
  if (mode === 'verify-schema') {
    // Nothing is mutated in this mode: the next step runs trusted main's contracts in a READ ONLY transaction.
    if (deps.github.mainTip() !== ctx.controlPlaneSha) refuse('main advanced since this run started; the trusted control plane is no longer main\'s tip. Dispatch a new release.')
    if (facts.pendingFiles.length || facts.status !== 'CLEAN' || facts.historyFingerprint !== p.historyFingerprint) refuse('production migration history changed since the preflight; dispatch a new release.')
    deps.output({ state: 'schema_check_ready', mode, history_fingerprint: facts.historyFingerprint, run_attempt: ctx.runAttempt, approvers: approvers.join(',') })
    deps.log(`Schema verification approved by ${approvers.join(', ')}; nothing is pending and nothing will be applied.`)
    return
  }
  if (facts.pendingFiles.length === 0) refuse('nothing is pending any more; production history changed since the preflight.')
  const entry = authorize(ctx, deps, candidate, facts)
  if (entry.id !== p.authorizationId || filesFingerprint(facts.pendingFiles) !== p.pendingFingerprint || facts.historyFingerprint !== p.historyFingerprint) {
    refuse('the authorization, pending set or production history differs from what the preflight showed the approver.')
  }
  const options = {
    databaseUrl: ctx.databaseUrl, runnerTemp: ctx.root, migrationsDirectory: candidate.dir, configPath: resolve('supabase/config.toml'),
    aliasRegistryPath: 'supabase/production-migration-aliases.json', knownHistoryPath: 'supabase/production-known-history.json',
    forwardRepairPath: 'supabase/production-duplicate-forward-repairs.json',
    target: { databaseUrl: ctx.databaseUrl, supabaseUrl: env.PRODUCTION_SUPABASE_URL, expectedDatabaseHost: env.PRODUCTION_EXPECTED_DATABASE_HOST,
      expectedSupabaseHost: env.PRODUCTION_EXPECTED_SUPABASE_HOST, stagingDatabaseHost: env.STAGING_DATABASE_HOST ?? '', stagingSupabaseHost: env.STAGING_SUPABASE_HOST ?? '' },
    allowance: { id: entry.id, files: entry.files }, expectedHistoryFingerprint: facts.historyFingerprint,
    beforeMutation: ({ workspace }) => finalPreMutationCheck({ ctx, deps, env, p, candidate, workspace }),
  }
  const { applied } = deps.runApply(options)
  if (JSON.stringify(applied) !== JSON.stringify(entry.files.map((file) => file.filename))) refuse('the CLI applied a different ordered set than the authorization.')
  deps.verifyApplied(options)
  const post = evaluate(ctx, deps, candidate.dir, false)
  const postFacts = liveFacts(post, candidate.files)
  if (postFacts.status !== 'CLEAN' || postFacts.pendingFiles.length) refuse('production is not CLEAN after the apply.')
  assertExactFiles(entry.files, entry.files.filter((file) => post.remoteRows.some((row) => BigInt(row.version) === versionOf(file.filename))), 'recorded production migrations')
  deps.output({
    state: 'applied_verified', mode, applied_fingerprint: filesFingerprint(entry.files), post_history_fingerprint: postFacts.historyFingerprint,
    history_fingerprint: postFacts.historyFingerprint, run_attempt: ctx.runAttempt, authorization_id: entry.id, approvers: approvers.join(','),
  })
  deps.log(`Applied and verified ${applied.length} authorized migration(s) under ${entry.id}; approved by ${approvers.join(', ')}.`)
}

/**
 * F1: write the durable schema-verification record. Runs in the approval-gated job only after trusted main's schema contracts
 * passed (READ ONLY transaction) in the same job, and only if production still has exactly the history that job verified.
 */
export function schemaRecord(env, deps) {
  const ctx = context(env)
  assertTrustedRun(ctx, deps.git)
  if (ctx.runAttempt !== '1' || ctx.automated) refuse('schema verification records come only from the owner-dispatched first attempt of a release.')
  const mode = env.SCHEMA_MODE
  if (!['apply', 'verify-schema'].includes(mode) || !isSha256(env.SCHEMA_EXPECTED_HISTORY_FINGERPRINT) || !isSha256(env.PREFLIGHT_DATABASE_IDENTITY)) refuse('the verified job state behind this record is missing or malformed.')
  if (env.SCHEMA_CONTRACTS_OUTCOME !== 'success') refuse('the schema contracts did not pass in this job; no record is written.')
  targetGuard(ctx, env)
  const identity = identityOf(ctx, deps, env)
  if (identity !== env.PREFLIGHT_DATABASE_IDENTITY) refuse('the credential reaches another database than the one the preflight verified.')
  const candidate = loadCandidate(ctx, deps, ctx.targetSha)
  const facts = liveFacts(evaluate(ctx, deps, candidate.dir, true), candidate.files)
  if (facts.status !== 'CLEAN' || facts.pendingFiles.length || facts.historyFingerprint !== env.SCHEMA_EXPECTED_HISTORY_FINGERPRINT) {
    refuse('production migration history changed while the schema contracts ran; no record is written.')
  }
  const contracts = contractsDigest(ctx, deps)
  if (sha256Hex(readFileSync(join(deps.git(['rev-parse', '--show-toplevel']).trim(), SCHEMA_CONTRACTS_PATH))) !== contracts) refuse('the schema contracts file psql ran differs from trusted main\'s copy; no record is written.')
  const record = buildSchemaRecord({
    mode, repository: ctx.repo, runId: ctx.runId, runAttempt: ctx.runAttempt, controlPlaneSha: ctx.controlPlaneSha, releaseSha: ctx.targetSha,
    databaseIdentity: identity, historyFingerprint: facts.historyFingerprint, contractsSha256: contracts, verifiedAt: deps.now(),
  })
  deps.writeRecord(SCHEMA_VERIFICATION_ARTIFACT, SCHEMA_RECORD_FILE, `${JSON.stringify(record, null, 2)}\n`)
  deps.output({
    schema_state: 'verified', schema_history_fingerprint: record.history_fingerprint, schema_contracts_sha256: record.contracts_sha256,
    schema_database_identity: record.database_identity, schema_verified_at: record.verified_at, schema_run_attempt: record.run_attempt,
  })
  deps.log(`Schema contracts verified (${mode}) for history ${record.history_fingerprint}; durable record written for upload.`)
}

export function gate(env, deps) {
  const ctx = context(env)
  assertTrustedRun(ctx, deps.git)
  targetGuard(ctx, env)
  evidenceRole(ctx, deps)
  const identity = identityOf(ctx, deps, env)
  const contracts = contractsDigest(ctx, deps)
  const candidate = loadCandidate(ctx, deps, ctx.targetSha)
  const live = evaluate(ctx, deps, candidate.dir, true)
  const fresh = {
    status: live.evaluation.status, pendingCount: live.evaluation.missingOnRemote.length,
    unknownCount: live.evaluation.unknownOnRemote.length + live.evaluation.unresolvedRemoteRows.length, historyFingerprint: historyFingerprint(live.remoteRows),
  }
  // A durable record is looked up again with the fresh facts: one that vanished, went stale or no longer matches refuses.
  const priorRecord = env.PREFLIGHT_SCHEMA_VERIFICATION === 'verified' && fresh.status === 'CLEAN' && fresh.pendingCount === 0
    ? currentRecord(ctx, deps, { databaseIdentity: identity, historyFingerprint: fresh.historyFingerprint, contractsSha256: contracts, now: deps.now() }).record : null
  const pick = (prefix, keys) => Object.fromEntries(keys.map((key) => [key, env[`${prefix}_${key.toUpperCase()}`] ?? '']))
  const decision = decideMigrationGate({
    runAttempt: ctx.runAttempt, controlPlaneSha: ctx.controlPlaneSha, targetSha: ctx.targetSha, fresh,
    preflight: { result: env.PREFLIGHT_RESULT, outputs: pick('PREFLIGHT', ['state', 'pending', 'history_fingerprint', 'pending_fingerprint', 'run_attempt', 'control_plane_sha', 'release_sha', 'schema_verification', 'database_identity']) },
    migrate: { result: env.MIGRATE_RESULT, outputs: pick('MIGRATE', ['state', 'applied_fingerprint', 'post_history_fingerprint', 'run_attempt', 'schema_state', 'schema_history_fingerprint', 'schema_contracts_sha256', 'schema_database_identity', 'schema_run_attempt']) },
    schema: { databaseIdentity: identity, contractsSha256: contracts, priorRecord },
  })
  deps.output({ state: decision.state, schema_source: decision.schemaSource, run_attempt: ctx.runAttempt, evaluated_at: isoNow(deps), history_fingerprint: fresh.historyFingerprint })
  deps.log(`Production migration gate: ${decision.state} (schema verification: ${decision.schemaSource}).`)
}

export function rollbackCompatibility(env, deps) {
  const ctx = context(env)
  assertTrustedRun(ctx, deps.git)
  targetGuard(ctx, env)
  evidenceRole(ctx, deps)
  const candidate = loadCandidate(ctx, deps, ctx.targetSha)
  const facts = liveFacts(evaluate(ctx, deps, candidate.dir, true), candidate.files)
  if (facts.pendingFiles.length) refuse(`the rollback target needs migration(s) production never applied (${facts.pendingFiles.map((file) => file.filename).join(', ')}); a rollback never applies migrations.`)
  if (facts.status !== 'CLEAN') refuse(`production migration status against the rollback target is ${facts.status}.`)
  deps.output({ verdict: 'clean', target_sha: ctx.targetSha })
  deps.log('Rollback database compatibility verified CLEAN with the read-only evidence role.')
}

export function evidenceRoleCheck(env, deps) {
  const ctx = context(env)
  assertTrustedRun(ctx, deps.git)
  protection(deps, EVIDENCE_ENVIRONMENT, false)
  targetGuard(ctx, env)
  evidenceRole(ctx, deps)
  // Review A-4: every release needs the database identity through this role; prove it is readable here, before any release.
  const identity = identityOf(ctx, deps, env)
  deps.output({ verdict: 'verified', database_identity: identity })
  deps.log('Evidence credential verified as the least-privilege read-only role.')
}

/**
 * F4: independently trusted, read-only review evidence for writing an authorization record (trusted main's code, the evidence
 * role, the evidence environment). It never selects or checks an authorization, and its artifact is never read back by this
 * boundary: it cannot authorize a migration or satisfy the deploy gate.
 */
export function reviewEvidence(env, deps) {
  const ctx = context(env)
  assertTrustedRun(ctx, deps.git)
  if (ctx.prNumber !== '' && !/^[1-9][0-9]{0,9}$/.test(ctx.prNumber)) refuse('the release PR number must be a positive integer when given.')
  protection(deps, EVIDENCE_ENVIRONMENT, false)
  targetGuard(ctx, env)
  evidenceRole(ctx, deps)
  const identity = identityOf(ctx, deps, env)
  const candidate = loadCandidate(ctx, deps, ctx.targetSha)
  const facts = liveFacts(evaluate(ctx, deps, candidate.dir, true), candidate.files)
  if (!facts.pendingFiles.length && facts.status !== 'CLEAN') refuse(`production migration status is ${facts.status}.`)
  const evidence = {
    schema: 'patelrep.production-migration-review-evidence.v1', authorizes: false, notice: REVIEW_EVIDENCE_NOTICE, repository: ctx.repo,
    candidate: { commit: ctx.targetSha, tree: candidate.treeSha, pr_number: ctx.prNumber ? Number(ctx.prNumber) : null }, control_plane_sha: ctx.controlPlaneSha,
    production: { status: facts.status, history_fingerprint: facts.historyFingerprint, database_identity: identity },
    pending_files: facts.pendingFiles, pending_fingerprint: facts.pendingFiles.length ? filesFingerprint(facts.pendingFiles) : null,
    digest_contract: DIGEST_CONTRACT, evaluated_at: isoNow(deps),
    run: { id: ctx.runId, attempt: ctx.runAttempt, workflow_ref: env.GITHUB_WORKFLOW_REF ?? '', ref: ctx.ref },
  }
  deps.writeRecord(REVIEW_EVIDENCE_ARTIFACT, REVIEW_EVIDENCE_FILE, `${JSON.stringify(evidence, null, 2)}\n`)
  deps.output({ verdict: 'review_evidence_only', pending_count: String(facts.pendingFiles.length), history_fingerprint: facts.historyFingerprint })
  deps.summary?.([
    `### Production migration review evidence (NOT an authorization)`, '', REVIEW_EVIDENCE_NOTICE, '',
    `Candidate \`${ctx.targetSha}\` (tree \`${candidate.treeSha}\`), control plane \`${ctx.controlPlaneSha}\`, history fingerprint \`${facts.historyFingerprint}\`.`,
    ...(facts.pendingFiles.length ? ['', '| # | File | SHA-256 (raw blob) |', '|---|---|---|', ...facts.pendingFiles.map((file, index) => `| ${index + 1} | \`${file.filename}\` | \`${file.sha256}\` |`)] : ['', 'Nothing is pending.']),
  ].join('\n'))
  deps.log(`Review evidence only (not an authorization): ${facts.pendingFiles.length} pending; history ${facts.historyFingerprint}.`)
}

export const COMMANDS = Object.freeze({
  preflight, apply, 'schema-record': schemaRecord, gate, 'rollback-compatibility': rollbackCompatibility, 'evidence-role-check': evidenceRoleCheck,
  'review-evidence': reviewEvidence,
})

export function realDeps(env = process.env) {
  const outputFile = env.GITHUB_OUTPUT
  return {
    git: createGit(process.cwd()),
    github: createGitHub({ repo: env.GITHUB_REPOSITORY, token: env.GH_TOKEN }),
    psqlJson: runPsqlJson,
    evaluateLive: (options) => evaluateLiveMigrationDrift(options),
    runApply: (options) => runApply(options),
    verifyApplied: (options) => verifyApplied(options),
    now: () => Date.now(),
    log: (line) => console.log(line),
    summary: (markdown) => { if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, `${markdown}\n`) },
    // Exclusive create in a fresh directory under the runner temp; the workflow uploads exactly that directory.
    writeRecord: (directory, file, text) => {
      const dir = join(env.RUNNER_TEMP || refuse('RUNNER_TEMP is unavailable.'), directory)
      mkdirSync(dir)
      writeFileSync(join(dir, file), text, { flag: 'wx', mode: 0o644 })
    },
    output: (values) => {
      if (!outputFile) refuse('GITHUB_OUTPUT is unavailable.')
      for (const [key, value] of Object.entries(values)) {
        if (/[\r\n]/.test(String(value))) refuse(`output ${key} is not a single line.`)
        appendFileSync(outputFile, `${key}=${value}\n`)
      }
    },
  }
}

function main() {
  const command = COMMANDS[process.argv[2]]
  if (!command || process.argv.length !== 3) {
    console.error(`Usage: production-migration-boundary.mjs ${Object.keys(COMMANDS).join('|')}`)
    process.exitCode = 1
    return
  }
  const secret = process.env.PRODUCTION_SUPABASE_DB_URL ?? ''
  const clean = (text) => (secret ? String(text).split(secret).join('<redacted>') : String(text)).replace(/postgres(?:ql)?:\/\/\S+/gi, 'postgres://<redacted>')
  try {
    command(process.env, realDeps(process.env))
  } catch (error) {
    console.error(`::error::${clean(error.message).split('\n')[0]}`)
    process.exitCode = 1
  }
}

if (import.meta.url === new URL(`file://${process.argv[1]}`).href) main()
