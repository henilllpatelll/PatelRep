/**
 * Production migration authorization (Phase 0.2 Phase E, PR-A): pure, fail-closed checks that bind a production migration
 * apply to ONE reviewed, human-merged authorization record. Nothing here reads the network, the database or the disk.
 *
 * Trust model:
 *   - The authorization registry (supabase/production-reviewed-migrations.json) is read ONLY from trusted main (the run's
 *     github.sha, which must still be main's tip). A release candidate never authorizes itself: the record names the
 *     candidate commit, its tree, its PR, the exact ordered pending files with their digests, the production migration
 *     history it was reviewed against (fingerprint), the reviewed control-plane commit and a short validity window.
 *   - PR-A ships the schema and the enforcement only. The registry does not exist until PR-C's owner-controlled process adds
 *     it; until then every pending production migration is refused (there is no fallback, flag or variable).
 *   - Digest contract (single, enforced everywhere in this boundary): sha256 of the EXACT git blob bytes of the candidate file,
 *     which are exactly the bytes materialized for, and applied by, the Supabase CLI. Every authorized file must be non-empty
 *     UTF-8 without a BOM. Line endings are NOT normalized: for an LF-only file the digest also equals the repository's
 *     LF-normalized digest (check-migrations.mjs sha256); a file committed with CRLF (migration 255, still pending in
 *     production) is bound by its raw bytes, so the PR-C record must use the raw-blob digest.
 */
import { createHash } from 'node:crypto'

export const AUTHORIZATION_REGISTRY_PATH = 'supabase/production-reviewed-migrations.json'
export const APPROVAL_ENVIRONMENT = 'production-migration-approval'
export const EVIDENCE_ENVIRONMENT = 'production-migration-evidence'
export const MAX_AUTHORIZATION_WINDOW_DAYS = 7
/** Longest accepted gap between the preflight evidence and the approved apply (bounds a stale environment approval). */
export const MAX_APPROVAL_WAIT_MINUTES = 240
/** Longest accepted gap between the fresh gate evidence and the API deploy that relies on it. */
export const MAX_GATE_AGE_MINUTES = 30
/** The only paths that may differ between an entry's reviewed control-plane commit and the trusted main tip. */
export const AUTHORIZATION_PATHS = Object.freeze([AUTHORIZATION_REGISTRY_PATH, 'docs/production-reviews/'])
export const DIGEST_CONTRACT = 'sha256(raw git blob bytes, no line-ending normalization); non-empty UTF-8 without BOM'

const COMMIT = /^[0-9a-f]{40}$/
const SHA256 = /^[0-9a-f]{64}$/
const ENTRY_ID = /^[a-z0-9][a-z0-9-]{2,63}$/
const REPOSITORY = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/
const TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/
const MIGRATION_FILENAME = /^(\d{3,})_([a-z0-9][a-z0-9_-]*)\.sql$/
const REVIEW_DOCUMENT = /^docs\/production-reviews\/[A-Za-z0-9][A-Za-z0-9._-]*\.md$/
const REGISTRY_KEYS = ['description', 'entries', 'environment', 'schema_version']
const ENTRY_KEYS = ['approved_at', 'base_history_fingerprint', 'control_plane_sha', 'expires_at', 'files', 'id', 'pr_number',
  'release_sha', 'release_tree_sha', 'repository', 'review_document', 'revoked_at']

export class AuthorizationRefusal extends Error {}

export function refuse(message) {
  throw new AuthorizationRefusal(`Production migration authorization: ${message}`)
}

const exactKeys = (value, keys) => value && typeof value === 'object' && !Array.isArray(value)
  && JSON.stringify(Object.keys(value).sort()) === JSON.stringify([...keys].sort())

function timestamp(value, label) {
  const parsed = typeof value === 'string' && TIMESTAMP.test(value) ? Date.parse(value) : NaN
  if (Number.isNaN(parsed)) refuse(`${label} must be an ISO-8601 UTC timestamp (YYYY-MM-DDTHH:MM:SSZ).`)
  return parsed
}

export const sha256Hex = (bytes) => createHash('sha256').update(bytes).digest('hex')

export function versionOf(filename) {
  const match = String(filename).match(MIGRATION_FILENAME)
  return match ? BigInt(match[1]) : null
}

/**
 * One candidate migration blob under the digest contract. Returns its raw-byte digest; refuses anything the contract excludes
 * (a BOM, invalid UTF-8, an empty file or a malformed name). Carriage returns are allowed and are part of the digest.
 */
export function assertMigrationBlob(filename, bytes) {
  if (versionOf(filename) === null) refuse(`${JSON.stringify(String(filename).slice(0, 80))} is not a migration filename.`)
  const buffer = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes ?? '')
  if (buffer.length === 0) refuse(`${filename} is empty.`)
  if (buffer[0] === 0xef && buffer[1] === 0xbb && buffer[2] === 0xbf) refuse(`${filename} starts with a byte-order mark.`)
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(buffer)
  } catch {
    refuse(`${filename} is not valid UTF-8.`)
  }
  return sha256Hex(buffer)
}

/** Canonical fingerprint of live migration history: every (version, name) row, sorted by the raw version string. */
export function historyFingerprint(remoteRows) {
  if (!Array.isArray(remoteRows)) refuse('migration history is unavailable.')
  const rows = remoteRows.map((row) => [String(row?.version ?? ''), String(row?.name ?? '')])
  if (rows.some(([version]) => !/^\d+$/.test(version))) refuse('migration history contains a malformed version.')
  rows.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
  for (let index = 1; index < rows.length; index += 1) if (rows[index][0] === rows[index - 1][0]) refuse('migration history contains a duplicate version.')
  return sha256Hex(JSON.stringify({ schema: 'patelrep.production-migration-history.v1', rows }))
}

/** Canonical fingerprint of an ORDERED file list ([{filename, sha256}]); the order is part of the identity. */
export function filesFingerprint(files) {
  return sha256Hex(JSON.stringify({ schema: 'patelrep.production-migration-files.v1', files: files.map((file) => [file.filename, file.sha256]) }))
}

/** Structural validation of the whole registry. Expired and revoked entries stay valid as the historical record. */
export function validateAuthorizationRegistry(registry) {
  if (!exactKeys(registry, REGISTRY_KEYS) || registry.schema_version !== 1 || registry.environment !== 'production'
    || typeof registry.description !== 'string' || !Array.isArray(registry.entries)) {
    refuse('the registry is malformed (exactly schema_version 1, environment production, description, entries[]).')
  }
  const ids = new Set()
  for (const entry of registry.entries) {
    if (!exactKeys(entry, ENTRY_KEYS)) refuse(`entry ${JSON.stringify(entry?.id ?? '?')} must have exactly the keys ${ENTRY_KEYS.join(', ')}.`)
    if (!ENTRY_ID.test(entry.id) || ids.has(entry.id)) refuse(`entry id ${JSON.stringify(entry.id)} is invalid or duplicated.`)
    ids.add(entry.id)
    if (!REPOSITORY.test(entry.repository)) refuse(`entry ${entry.id} repository is invalid.`)
    for (const key of ['release_sha', 'release_tree_sha', 'control_plane_sha']) {
      if (!COMMIT.test(entry[key])) refuse(`entry ${entry.id} ${key} must be a full 40-hex object id.`)
    }
    if (!Number.isInteger(entry.pr_number) || entry.pr_number < 1) refuse(`entry ${entry.id} pr_number must be a positive integer.`)
    if (!SHA256.test(entry.base_history_fingerprint)) refuse(`entry ${entry.id} base_history_fingerprint must be a lowercase SHA-256.`)
    const approvedAt = timestamp(entry.approved_at, `entry ${entry.id} approved_at`)
    const expiresAt = timestamp(entry.expires_at, `entry ${entry.id} expires_at`)
    if (expiresAt <= approvedAt || expiresAt - approvedAt > MAX_AUTHORIZATION_WINDOW_DAYS * 86_400_000) {
      refuse(`entry ${entry.id} validity window must be positive and at most ${MAX_AUTHORIZATION_WINDOW_DAYS} days.`)
    }
    if (entry.revoked_at !== null && timestamp(entry.revoked_at, `entry ${entry.id} revoked_at`) < approvedAt) {
      refuse(`entry ${entry.id} revoked_at precedes approved_at.`)
    }
    if (typeof entry.review_document !== 'string' || !REVIEW_DOCUMENT.test(entry.review_document) || entry.review_document.includes('..')) {
      refuse(`entry ${entry.id} review_document must be a docs/production-reviews/*.md path.`)
    }
    if (!Array.isArray(entry.files) || entry.files.length === 0) refuse(`entry ${entry.id} must authorize at least one file.`)
    let previous = -1n
    const names = new Set()
    for (const file of entry.files) {
      if (!exactKeys(file, ['filename', 'sha256']) || versionOf(file.filename) === null) refuse(`entry ${entry.id} has a malformed file record.`)
      if (!SHA256.test(file.sha256)) refuse(`entry ${entry.id} ${file.filename} needs a lowercase SHA-256 digest.`)
      const version = versionOf(file.filename)
      if (version <= previous || names.has(file.filename)) refuse(`entry ${entry.id} files must be the strictly ascending pending order.`)
      previous = version
      names.add(file.filename)
    }
  }
  return registry
}

export function parseAuthorizationRegistry(text) {
  let registry
  try {
    registry = JSON.parse(String(text))
  } catch {
    refuse('the registry on trusted main is not valid JSON.')
  }
  return validateAuthorizationRegistry(registry)
}

/**
 * The single live entry for this exact candidate. Zero entries, a revoked entry, an entry outside its window, or more than
 * one live entry (a replacement must revoke what it replaces) all refuse.
 */
export function selectAuthorization(registry, { repository, releaseSha, now }) {
  if (!COMMIT.test(releaseSha ?? '')) refuse('the release candidate SHA is not a full commit SHA.')
  const forRelease = registry.entries.filter((entry) => entry.release_sha === releaseSha)
  if (forRelease.length === 0) refuse(`no reviewed authorization names release ${releaseSha}; pending production migrations stay blocked.`)
  const sameRepository = forRelease.filter((entry) => entry.repository === repository)
  if (sameRepository.length === 0) refuse('the reviewed authorization names another repository.')
  const live = sameRepository.filter((entry) => entry.revoked_at === null)
  if (live.length === 0) refuse(`every authorization for release ${releaseSha} is revoked.`)
  if (live.length > 1) refuse(`more than one live authorization names release ${releaseSha}; a replacement must revoke the entry it replaces.`)
  const [entry] = live
  if (!Number.isFinite(now)) refuse('the current time is unavailable.')
  if (now < Date.parse(entry.approved_at)) refuse(`authorization ${entry.id} is not valid yet.`)
  if (now >= Date.parse(entry.expires_at)) refuse(`authorization ${entry.id} expired at ${entry.expires_at}; a new review is required.`)
  return entry
}

/** Exact comparison of the ordered pending set with the authorized files; the reason names the first difference. */
export function assertExactFiles(authorized, observed, label = 'pending production migrations') {
  const want = new Map(authorized.map((file) => [file.filename, file.sha256]))
  const extra = observed.filter((file) => !want.has(file.filename))
  if (extra.length) refuse(`${label} include unauthorized file(s): ${extra.map((file) => file.filename).join(', ')}.`)
  const seen = new Set(observed.map((file) => file.filename))
  const omitted = authorized.filter((file) => !seen.has(file.filename))
  if (omitted.length) refuse(`${label} omit authorized file(s): ${omitted.map((file) => file.filename).join(', ')}.`)
  if (observed.length !== authorized.length) refuse(`${label} repeat a file.`)
  for (let index = 0; index < authorized.length; index += 1) {
    if (observed[index].filename !== authorized[index].filename) refuse(`${label} are not in the authorized order.`)
  }
  for (const file of observed) {
    if (file.sha256 !== want.get(file.filename)) refuse(`${file.filename} differs from its authorized digest; a new review is required.`)
  }
}

/**
 * Bind the selected entry to the facts this run observed. `changedPaths` are the paths that differ between the entry's
 * reviewed control-plane commit and the trusted main tip (null when they are the same commit).
 */
export function assertAuthorizationBinding(entry, facts) {
  if (facts.releaseSha !== entry.release_sha) refuse('the release candidate is not the authorized commit.')
  if (facts.releaseTreeSha !== entry.release_tree_sha) refuse('the release candidate tree is not the authorized tree.')
  if (String(facts.prNumber) !== String(entry.pr_number)) refuse(`the release PR #${facts.prNumber} is not the authorized PR #${entry.pr_number}.`)
  if (!COMMIT.test(facts.controlPlaneSha ?? '')) refuse('the trusted control-plane SHA is unavailable.')
  if (facts.controlPlaneSha !== entry.control_plane_sha) {
    if (facts.controlPlaneIsDescendant !== true) refuse('the trusted control plane does not descend from the authorized control-plane commit.')
    const changed = facts.changedPaths
    if (!Array.isArray(changed) || changed.length === 0) refuse('the control-plane difference since the authorized commit is unavailable.')
    const outside = changed.filter((path) => !AUTHORIZATION_PATHS.some((allowed) => (allowed.endsWith('/') ? path.startsWith(allowed) : path === allowed)))
    if (outside.length) refuse(`the trusted control plane changed outside the authorization records since the authorized commit (${outside.slice(0, 5).join(', ')}); a new review is required.`)
  }
  assertExactFiles(entry.files, facts.pendingFiles)
  if (facts.historyFingerprint !== entry.base_history_fingerprint) refuse('production migration history differs from the history the authorization was reviewed against.')
}

/** A GitHub environment really gates: exactly the `main` branch, no admin bypass, and (when asked) required reviewers. */
export function assertEnvironmentProtection(environment, branchPolicies, { name, requireReviewers }) {
  if (!environment || environment.name !== name) refuse(`GitHub environment ${name} does not exist or could not be read.`)
  if (environment.can_admins_bypass !== false) refuse(`${name} must not allow administrators to bypass its protection rules.`)
  const policy = environment.deployment_branch_policy
  if (!policy || policy.protected_branches !== false || policy.custom_branch_policies !== true) {
    refuse(`${name} must use a custom deployment branch policy (not "protected branches", not "all branches").`)
  }
  const rules = Array.isArray(branchPolicies) ? branchPolicies : []
  if (rules.length !== 1 || rules[0]?.name !== 'main' || rules[0]?.type !== 'branch') {
    refuse(`${name} must admit exactly the branch main (no other branch pattern, no tag pattern).`)
  }
  if (requireReviewers) {
    const reviewers = (environment.protection_rules ?? []).filter((rule) => rule?.type === 'required_reviewers').flatMap((rule) => rule.reviewers ?? [])
    // Approvals are matched to individual users (assertRunApproved); a team-only reviewer list could never be proven.
    if (reviewers.filter((login) => typeof login === 'string' && login && !login.startsWith('team:')).length === 0) refuse(`${name} must require at least one named reviewer.`)
  }
}

/** This run's recorded approval of the approval environment, by one of its configured reviewers; any rejection refuses. */
export function assertRunApproved(approvals, environment) {
  const reviewers = new Set((environment?.protection_rules ?? []).filter((rule) => rule?.type === 'required_reviewers')
    .flatMap((rule) => rule.reviewers ?? []).filter((login) => typeof login === 'string' && login))
  const forApproval = (approvals ?? []).filter((item) => (item?.environments ?? []).some((target) => target?.name === APPROVAL_ENVIRONMENT))
  if (forApproval.some((item) => item.state === 'rejected')) refuse('this run has a rejected production migration approval.')
  const approvers = forApproval.filter((item) => item.state === 'approved').map((item) => item.user?.login).filter((login) => login && reviewers.has(login))
  if (approvers.length === 0) refuse(`no approval of ${APPROVAL_ENVIRONMENT} by a configured required reviewer is recorded for this run.`)
  return [...new Set(approvers)].sort()
}

/** Evidence produced earlier in this run must be recent enough to rely on. */
export function assertEvidenceAge(evaluatedAt, now, maxMinutes, label) {
  const at = timestamp(evaluatedAt, `${label} evaluated_at`)
  if (!Number.isFinite(now) || now < at - 60_000) refuse(`${label} is timestamped in the future.`)
  if (now - at > maxMinutes * 60_000) refuse(`${label} is older than ${maxMinutes} minutes; dispatch a new release.`)
}

export const isCommit = (value) => COMMIT.test(value ?? '')
export const isSha256 = (value) => SHA256.test(value ?? '')
