/**
 * Durable production schema-verification records (Phase 0.2 Phase E, PR-A v5, finding F1).
 *
 * Problem: the schema contracts used to run only inside the approval-gated migrate job. If an apply succeeded and the
 * contracts then failed, the next release saw CLEAN history with nothing pending and deployed as none_pending_verified,
 * without anyone ever proving that the schema satisfied the contracts.
 *
 * Contract: the API deploy needs proof that trusted main's schema contracts passed against THIS database at THIS migration
 * history. Proof is either
 *   - this run: the approval-gated job (production-db-migrate, in apply or verify-schema mode) ran the contracts in a READ ONLY
 *     transaction and recorded the verification (job outputs of this attempt), or
 *   - a durable record: the `production-schema-verification` artifact that such a job uploaded in an EARLIER run, accepted only
 *     when it is independently authenticated (see assertRecordProvenance) and still current (see assertRecordCurrent).
 *
 * What a record proves, and what it does not: it proves that at `verified_at` the contracts with digest `contracts_sha256`
 * passed against the database `database_identity` whose migration history had fingerprint `history_fingerprint`. It does NOT
 * prove that the schema has not drifted since: changes made outside migration history (dashboard, SQL editor, platform
 * maintenance, a restore) leave the fingerprint unchanged. Freshness therefore has a hard age limit, and any change of the
 * database identity, history fingerprint or contracts digest invalidates every earlier record. Missing, failed, stale or
 * unverifiable evidence never deploys; the release instead routes through a fresh approval-gated verification.
 *
 * Pure checks plus one lookup function with injected I/O; nothing here reads the network, the database or the disk itself.
 */
import { inflateRawSync } from 'node:zlib'

import { refuse, sha256Hex } from './production-migration-authorization.mjs'

export const SCHEMA_VERIFICATION_ARTIFACT = 'production-schema-verification'
export const SCHEMA_RECORD_FILE = 'production-schema-verification.json'
export const SCHEMA_CONTRACTS_PATH = 'scripts/schema-contracts.sql'
export const RELEASE_WORKFLOW_PATH = '.github/workflows/production-release.yml'
/** The display name of the only job that may produce a record (jobs API reports names, not ids; pinned by a contract test). */
export const SCHEMA_PRODUCER_JOB = 'Apply production migrations or verify the production schema'
/** A durable record older than this is stale and never deploys (out-of-band drift is invisible to the fingerprint). */
export const MAX_SCHEMA_VERIFICATION_AGE_DAYS = 14
/** How many of the newest records the lookup examines before reporting "missing" (bounded work, newest first). */
export const MAX_RECORDS_EXAMINED = 50
export const SCHEMA_RECORD_VERSION = 'patelrep.production-schema-verification.v1'
/** Producer modes: an apply (contracts after the authorized migrations) or a verification of an unchanged history. */
export const SCHEMA_RECORD_MODES = Object.freeze(['apply', 'verify-schema'])

/**
 * Database identity facts, read through the job's own credential. pg_control_system() is executable by PUBLIC in stock
 * PostgreSQL 17 (verified in the isolated tests); on Supabase this is a staging-validation item (if it is not readable the query
 * fails and every step that needs the identity refuses).
 */
export const DATABASE_IDENTITY_QUERY = "select json_build_object('system_identifier', (select system_identifier::text from pg_control_system()), 'database', current_database())::text"

const COMMIT = /^[0-9a-f]{40}$/
const SHA256 = /^[0-9a-f]{64}$/
const TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/
const RUN_ID = /^[1-9][0-9]{0,19}$/
const RECORD_KEYS = ['contracts_sha256', 'control_plane_sha', 'database_identity', 'history_fingerprint', 'mode', 'release_sha', 'repository',
  'run_attempt', 'run_id', 'schema', 'verified_at']

const exactKeys = (value, keys) => value && typeof value === 'object' && !Array.isArray(value)
  && JSON.stringify(Object.keys(value).sort()) === JSON.stringify([...keys].sort())
const isoSeconds = (ms) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z')

/**
 * Canonical identity of the database a record is about: the cluster's system identifier and database name as the database
 * itself reports them, plus the guarded production hosts the job was configured (and target-guarded) to reach.
 */
export function databaseIdentity(result, { expectedDatabaseHost, expectedSupabaseHost }) {
  if (!exactKeys(result, ['database', 'system_identifier'])) refuse('the database identity query returned an unexpected shape.')
  if (!/^[1-9][0-9]{0,19}$/.test(String(result.system_identifier ?? ''))) refuse('the database system identifier is unavailable.')
  if (typeof result.database !== 'string' || !/^[A-Za-z0-9_.-]{1,63}$/.test(result.database)) refuse('the database name is unavailable.')
  const hosts = [expectedDatabaseHost, expectedSupabaseHost].map((host) => String(host ?? '').trim().toLowerCase())
  if (hosts.some((host) => !/^[a-z0-9.-]{3,253}$/.test(host))) refuse('the expected production hosts are unavailable.')
  return sha256Hex(JSON.stringify({ schema: 'patelrep.production-database-identity.v1', system_identifier: String(result.system_identifier), database: result.database, database_host: hosts[0], supabase_host: hosts[1] }))
}

export function buildSchemaRecord({ mode, repository, runId, runAttempt, controlPlaneSha, releaseSha, databaseIdentity: identity, historyFingerprint, contractsSha256, verifiedAt }) {
  return validateSchemaRecord({
    schema: SCHEMA_RECORD_VERSION, mode, repository, run_id: String(runId), run_attempt: String(runAttempt), control_plane_sha: controlPlaneSha,
    release_sha: releaseSha, database_identity: identity, history_fingerprint: historyFingerprint, contracts_sha256: contractsSha256,
    verified_at: isoSeconds(verifiedAt),
  })
}

export function validateSchemaRecord(record) {
  if (!exactKeys(record, RECORD_KEYS) || record.schema !== SCHEMA_RECORD_VERSION) refuse('the schema-verification record is malformed.')
  if (!SCHEMA_RECORD_MODES.includes(record.mode)) refuse('the schema-verification record mode is invalid.')
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(record.repository)) refuse('the schema-verification record repository is invalid.')
  if (!RUN_ID.test(record.run_id) || record.run_attempt !== '1') refuse('the schema-verification record must come from the first attempt of a run.')
  for (const key of ['control_plane_sha', 'release_sha']) if (!COMMIT.test(record[key] ?? '')) refuse(`the schema-verification record ${key} is invalid.`)
  for (const key of ['database_identity', 'history_fingerprint', 'contracts_sha256']) if (!SHA256.test(record[key] ?? '')) refuse(`the schema-verification record ${key} is invalid.`)
  if (typeof record.verified_at !== 'string' || !TIMESTAMP.test(record.verified_at) || Number.isNaN(Date.parse(record.verified_at))) refuse('the schema-verification record timestamp is invalid.')
  return record
}

export function parseSchemaRecord(text) {
  let record
  try {
    record = JSON.parse(String(text))
  } catch {
    refuse('the schema-verification record is not valid JSON.')
  }
  return validateSchemaRecord(record)
}


// ---- authentication ---------------------------------------------------------------------------------------------------

/** GitHub timestamps (artifact, job) and the runner clock that writes verified_at are separate clocks; allow this much skew. */
export const CLOCK_TOLERANCE_MS = 60_000
/** A record artifact is one small JSON file; anything larger is never downloaded. */
export const MAX_RECORD_ARTIFACT_BYTES = 16 * 1024
/** The notice the producer job writes about its own upload (only that job can annotate its own check run). */
export const PRODUCER_ANNOTATION_TITLE = 'production-schema-verification'
export const producerAnnotationMessage = (artifact) => `artifact=${artifact.id} digest=${artifact.digest}`

/** An I/O failure (GitHub API, download) as opposed to a provenance refusal: it must never be reported as "no record". */
export class SchemaLookupError extends Error {}
function fetching(label, fn) {
  try {
    return fn()
  } catch (error) {
    const detail = String(error.message).split('\n')[0].slice(0, 160)
    // A permanent answer about this candidate (gone, never existed, unprocessable) refuses that candidate; it is not an outage.
    // Otherwise one pruned run could block every release with "retry" forever (review round 2, B).
    if (/HTTP (404|410|422)\b/.test(String(error.message))) refuse(`${label}: GitHub reports the candidate as unavailable (${detail}).`)
    throw new SchemaLookupError(`${label} failed: ${detail}`)
  }
}

/**
 * Listing metadata only (no API call, no download): an unexpired, small artifact with an API digest, uploaded by a run on main
 * of this repository itself (not a fork). Pull-request and fork uploads are discarded here, before anything is fetched.
 */
export function isCandidateArtifact(artifact, repositoryId) {
  const run = artifact?.workflow_run ?? {}
  return artifact?.name === SCHEMA_VERIFICATION_ARTIFACT && artifact.expired === false && RUN_ID.test(String(run.id ?? ''))
    && run.head_branch === 'main' && repositoryId !== undefined && String(run.repository_id ?? '') === String(repositoryId)
    && String(run.head_repository_id ?? '') === String(repositoryId)
    && Number.isInteger(artifact.size_in_bytes) && artifact.size_in_bytes > 0 && artifact.size_in_bytes <= MAX_RECORD_ARTIFACT_BYTES
    && /^sha256:[0-9a-f]{64}$/.test(artifact.digest ?? '')
}

/**
 * Run-level provenance, checked BEFORE anything is downloaded: the artifact's run is an owner-dispatched Production Release on
 * main of this repository (attempt 1 as GitHub records it), its commit is on trusted main and ran the same producer code, and it
 * has exactly one approval-gated producer job that succeeded in attempt 1 and uploaded this artifact (created inside the job).
 *
 * @param {object} input
 * @param {object} input.artifact     the artifact listing entry
 * @param {object} input.run          GET actions/runs/{id}/attempts/1
 * @param {object[]} input.jobs       GET actions/runs/{id}/attempts/1/jobs (jobs[])
 * @param {string} input.repository   this repository (owner/name)
 * @param {string} input.owner        the repository owner login
 * @param {(sha: string) => boolean} input.onTrustedMain  the run's commit is an ancestor of (or equal to) trusted main
 * @param {(sha: string) => boolean} input.sameProducer   the run's commit has the same producer code as trusted main now
 * @returns {object} the producer job
 */
export function assertRunProvenance({ artifact, run, jobs, repository, owner, onTrustedMain, sameProducer }) {
  if (artifact?.name !== SCHEMA_VERIFICATION_ARTIFACT || artifact.expired !== false) refuse('the record artifact is missing or expired.')
  if (String(artifact.workflow_run?.id ?? '') !== String(run?.id ?? '') || !RUN_ID.test(String(run?.id ?? ''))) refuse('the artifact does not belong to the run that was inspected.')
  if (run.repository?.full_name !== repository || run.head_repository?.full_name !== repository) refuse('the record comes from another repository or a fork.')
  if (run.path !== RELEASE_WORKFLOW_PATH || run.event !== 'workflow_dispatch' || run.head_branch !== 'main') refuse('the record was not produced by a Production Release dispatched on main.')
  if (String(run.run_attempt ?? '') !== '1') refuse('the record run attempt is not the first attempt.')
  if (!owner || run.triggering_actor?.login !== owner || run.actor?.login !== owner) refuse('the record run was not dispatched by the repository owner.')
  if (!COMMIT.test(run.head_sha ?? '') || !onTrustedMain(run.head_sha)) refuse('the record was produced by a control plane that is not on trusted main.')
  if (!sameProducer(run.head_sha)) refuse('the record was produced by different producer code than trusted main runs now; verify again.')
  const producers = (jobs ?? []).filter((job) => job?.name === SCHEMA_PRODUCER_JOB)
  if (producers.length !== 1) refuse('the record run has no single approval-gated producer job.')
  const [producer] = producers
  if (String(producer.run_attempt ?? '') !== '1' || producer.status !== 'completed' || producer.conclusion !== 'success' || !RUN_ID.test(String(producer.id ?? ''))) {
    refuse('the record producer job did not succeed in the first attempt.')
  }
  const created = Date.parse(artifact.created_at ?? '')
  const started = Date.parse(producer.started_at ?? '')
  const completed = Date.parse(producer.completed_at ?? '')
  if (![created, started, completed].every(Number.isFinite) || created < started - CLOCK_TOLERANCE_MS || created > completed + CLOCK_TOLERANCE_MS) {
    refuse('the record artifact was not uploaded by the producer job.')
  }
  return producer
}

/**
 * The producer job's own check-run annotation names exactly this artifact id and digest. Another job of the same run cannot
 * annotate the producer's check run, so a same-named artifact uploaded (or re-uploaded after a delete) by any other job fails here.
 */
export const MAX_PRODUCER_ANNOTATIONS = 50
export function assertProducerAnnotation(listing, artifact) {
  // The complete list (review NEW-1): every page read, equal to the check run's own count, and small (the producer emits a few).
  const annotations = listing?.annotations
  if (!Array.isArray(annotations) || !Number.isInteger(listing.count) || listing.count !== annotations.length || annotations.length > MAX_PRODUCER_ANNOTATIONS) {
    refuse('the producer job annotations could not be read completely.')
  }
  const mine = annotations.filter((item) => item?.title === PRODUCER_ANNOTATION_TITLE)
  if (mine.length !== 1 || mine[0].annotation_level !== 'notice' || String(mine[0].message ?? '').trim() !== producerAnnotationMessage(artifact)) {
    refuse('the producer job did not bind this artifact (id and digest) to itself.')
  }
}

/** The record's own claims must match the run and the producer job it was authenticated through. */
export function assertRecordMatchesRun(record, { run, producer, repository }) {
  validateSchemaRecord(record)
  if (record.run_id !== String(run.id) || record.repository !== repository) refuse('the record does not belong to the run that uploaded it.')
  if (record.control_plane_sha !== run.head_sha) refuse('the record names another control plane than its run.')
  const verified = Date.parse(record.verified_at)
  if (verified < Date.parse(producer.started_at) - CLOCK_TOLERANCE_MS || verified > Date.parse(producer.completed_at) + CLOCK_TOLERANCE_MS) refuse('the record timestamp lies outside the producer job.')
  return record
}

/** Composition used by direct callers and tests: run provenance, producer binding, then the record's own claims. */
export function assertRecordProvenance({ record, artifact, run, jobs, annotations, repository, owner, onTrustedMain, sameProducer = () => true }) {
  const producer = assertRunProvenance({ artifact, run, jobs, repository, owner, onTrustedMain, sameProducer })
  assertProducerAnnotation(Array.isArray(annotations) ? { count: annotations.length, annotations } : annotations, artifact)
  return assertRecordMatchesRun(record, { run, producer, repository })
}

/** A record is current only for the same database, history and contracts, and only while it is younger than the age limit. */
export function assertRecordCurrent(record, { databaseIdentity: identity, historyFingerprint, contractsSha256, now }) {
  if (!Number.isFinite(now)) refuse('the current time is unavailable.')
  if (record.database_identity !== identity) refuse('the record is about another database.')
  if (record.history_fingerprint !== historyFingerprint) refuse('production migration history changed since the record was verified.')
  if (record.contracts_sha256 !== contractsSha256) refuse('the schema contracts changed since the record was verified.')
  const at = Date.parse(record.verified_at)
  if (at > now + 60_000) refuse('the record is timestamped in the future.')
  if (now - at > MAX_SCHEMA_VERIFICATION_AGE_DAYS * 86_400_000) refuse(`the record is older than ${MAX_SCHEMA_VERIFICATION_AGE_DAYS} days.`)
  return record
}

/**
 * Exactly one regular file named `name` from a small zip (stored or deflated), read without any dependency. Anything else
 * (more entries, other names, directories, encryption, data descriptors that disagree, oversize) refuses.
 */
export function readSingleFileZip(buffer, name, maxBytes = MAX_RECORD_ARTIFACT_BYTES * 4) {
  const buf = Buffer.isBuffer(buffer) ? buffer : refuse('the record artifact is not binary data.')
  const eocd = buf.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]))
  if (eocd < 0 || buf.length - eocd < 22) refuse('the record artifact is not a zip archive.')
  if (buf.readUInt16LE(eocd + 10) !== 1) refuse('the record artifact does not contain exactly one file.')
  const cd = buf.readUInt32LE(eocd + 16)
  if (cd + 46 > buf.length || buf.readUInt32LE(cd) !== 0x02014b50) refuse('the record artifact has a malformed directory.')
  const flags = buf.readUInt16LE(cd + 8)
  const method = buf.readUInt16LE(cd + 10)
  const compressed = buf.readUInt32LE(cd + 20)
  const size = buf.readUInt32LE(cd + 24)
  const nameLength = buf.readUInt16LE(cd + 28)
  const local = buf.readUInt32LE(cd + 42)
  const entry = buf.subarray(cd + 46, cd + 46 + nameLength).toString('utf8')
  if (entry !== name) refuse('the record artifact does not contain exactly the record file.')
  if (flags & 0x1 || ![0, 8].includes(method) || size > maxBytes || compressed > maxBytes) refuse('the record artifact entry is encrypted, oversized or uses an unsupported method.')
  if (local + 30 > buf.length || buf.readUInt32LE(local) !== 0x04034b50) refuse('the record artifact has a malformed entry.')
  const start = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28)
  const data = buf.subarray(start, start + compressed)
  const bytes = method === 0 ? data : inflateRawSync(data, { maxOutputLength: maxBytes })
  if (bytes.length !== size) refuse('the record artifact entry size does not match its directory.')
  return bytes.toString('utf8')
}

/**
 * The newest authenticated, current record. Returns { record, artifactId } on success, or { record: null, error, reasons }: `error`
 * is set when GitHub could not be read (listing, run, jobs, annotations or download failed) for a candidate that was not
 * already refused, so callers fail and retry instead of treating an outage as "no record". Order of work per candidate: listing
 * metadata (no I/O) -> run + jobs provenance -> producer annotation -> download by artifact id -> zip digest -> record claims ->
 * freshness. Candidates are newest first; the first one refused only for age ends the scan (every older one is older still).
 *
 * @param {object} io  { listArtifacts(), getRun(runId) (attempt 1), listJobs(runId) (attempt 1), listAnnotations(jobId), download(artifact): Buffer }
 */
export function findTrustedSchemaRecord(source, { repository, repositoryId, owner, onTrustedMain, sameProducer, current }) {
  const reasons = []
  let artifacts
  try {
    artifacts = source.listArtifacts()
    if (!Array.isArray(artifacts)) throw new Error('the artifact listing is not a list')
  } catch (error) {
    return { record: null, error: `artifact listing failed: ${String(error.message).split('\n')[0].slice(0, 160)}`, reasons }
  }
  const candidates = artifacts.filter((artifact) => isCandidateArtifact(artifact, repositoryId))
    .sort((a, b) => Date.parse(b.created_at ?? '') - Date.parse(a.created_at ?? '') || Number(b.id) - Number(a.id))
    .slice(0, MAX_RECORDS_EXAMINED)
  let error = null
  for (const artifact of candidates) {
    try {
      const runId = String(artifact.workflow_run.id)
      const run = fetching('reading the record run', () => source.getRun(runId))
      const jobs = fetching('reading the record jobs', () => source.listJobs(runId))
      const producer = assertRunProvenance({ artifact, run, jobs, repository, owner, onTrustedMain, sameProducer })
      assertProducerAnnotation(fetching('reading the producer annotations', () => source.listAnnotations(String(producer.id))), artifact)
      const zip = fetching('downloading the record', () => source.download(artifact))
      if (!Buffer.isBuffer(zip) || `sha256:${sha256Hex(zip)}` !== artifact.digest) refuse('the downloaded record does not match the artifact digest.')
      const record = assertRecordMatchesRun(parseSchemaRecord(readSingleFileZip(zip, SCHEMA_RECORD_FILE)), { run, producer, repository })
      if (current.now - Date.parse(record.verified_at) > MAX_SCHEMA_VERIFICATION_AGE_DAYS * 86_400_000) {
        reasons.push(`artifact ${artifact.id}: the record is older than ${MAX_SCHEMA_VERIFICATION_AGE_DAYS} days (older records are not examined).`)
        break
      }
      assertRecordCurrent(record, current)
      return { record, artifactId: String(artifact.id), error: null, reasons }
    } catch (caught) {
      if (caught instanceof SchemaLookupError) error ??= caught.message
      reasons.push(`artifact ${String(artifact.id).slice(0, 20)}: ${String(caught.message).replace(/^Production migration authorization: /, '').split('\n')[0].slice(0, 200)}`)
    }
  }
  if (!candidates.length) reasons.push('no unexpired production-schema-verification artifact from a trusted run on main exists.')
  return { record: null, error, reasons }
}
