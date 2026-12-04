#!/usr/bin/env node
/**
 * Phase 0.2 Phase E (PR-A v5, F6 r1, R1 + R3): credential-free rehearsal of the production schema-record lookup.
 *
 * Runs the exact read-only GitHub API sequence of the PR-A v5 lookup (scripts/production-schema-verification.mjs
 * findTrustedSchemaRecord, wired by createGitHub().schemaRecords() in scripts/production-migration-boundary.mjs) against the
 * harmless synthetic records of the Production Approval Rehearsal workflow, with the same per-candidate checks in the same
 * order and the same constants. Production differences, all deliberate: workflow path, artifact name, producer job name and
 * annotation title are the rehearsal's; the synthetic record carries no database identity, history or contracts digest (only
 * its age is checked); and every candidate is evaluated (production stops at the first accepted one) so that each verdict is
 * evidence. `production_selection` reports what production would have chosen.
 *
 * Expected evidence (fails the job otherwise): the positive control (an `approve` run's record is accepted), the negative control
 * (a `sibling` run's sibling record passes every check before the binding and is refused AT the binding, while the same run's
 * producer record is accepted and the sibling's forged notice is visible on the sibling's own check run), no record accepted from
 * a run that never ran the producer, at most one accepted record per run, the current run absent from discovery, and no GitHub
 * read failure. GET requests only; no write, no secret.
 */
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { appendFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { inflateRawSync } from 'node:zlib'

export const REHEARSAL_WORKFLOW_FILE = 'production-approval-rehearsal.yml'
export const REHEARSAL_WORKFLOW_PATH = `.github/workflows/${REHEARSAL_WORKFLOW_FILE}`
export const RECORD_ARTIFACT = 'production-approval-rehearsal-record'
export const SIBLING_ARTIFACT = 'production-approval-rehearsal-sibling-record'
export const RECORD_FILE = 'rehearsal-record.json'
export const RECORD_SCHEMA = 'patelrep.production-approval-rehearsal-record.v1'
export const PRODUCER_JOB = 'Rehearsal approval gate'
export const SIBLING_JOB = 'Sibling job (negative control)'
export const ANNOTATION_TITLE = 'production-approval-rehearsal'
export const PRODUCER_PATHS = Object.freeze([REHEARSAL_WORKFLOW_PATH])
export const RUN_TITLE_PREFIX = 'Production Approval Rehearsal: '
// Identical to production-schema-verification.mjs.
export const MAX_AGE_DAYS = 14
export const MAX_RECORDS_EXAMINED = 50
export const CLOCK_TOLERANCE_MS = 60_000
export const MAX_RECORD_ARTIFACT_BYTES = 16 * 1024
export const MAX_PRODUCER_ANNOTATIONS = 50
/** The production per-candidate stages, in production order. A refusal names the stage it happened in. */
export const STAGES = Object.freeze(['run', 'jobs', 'provenance', 'annotations', 'binding', 'download', 'digest', 'zip', 'record', 'freshness'])
/** Scenarios whose runs never reach the producer upload; any accepted record from them is a violation. */
const NO_PRODUCER = new Set(['observe', 'reject', 'cancel', 'timeout', 'queue', 'verify'])

const RUN_ID = /^[1-9][0-9]{0,19}$/
const COMMIT = /^[0-9a-f]{40}$/
const TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/
const sha256Hex = (bytes) => createHash('sha256').update(bytes).digest('hex')

export class Refusal extends Error {
  constructor(stage, message) { super(message); this.stage = stage }
}
/** A GitHub read failure, never reported as "no record" (production: SchemaLookupError). */
export class LookupError extends Error {
  constructor(stage, message) { super(message); this.stage = stage }
}
const refuse = (stage, message) => { throw new Refusal(stage, message) }
function fetching(stage, label, fn) {
  try {
    return fn()
  } catch (error) {
    const detail = String(error.message).split('\n')[0].slice(0, 160)
    if (/HTTP (404|410|422)\b/.test(String(error.message))) refuse(stage, `${label}: GitHub reports the candidate as unavailable (${detail}).`)
    throw new LookupError(stage, `${label} failed: ${detail}`)
  }
}

/** Listing metadata only, no I/O (production isCandidateArtifact, with the artifact name as a parameter). */
export function isCandidateArtifact(artifact, repositoryId, name = RECORD_ARTIFACT) {
  const run = artifact?.workflow_run ?? {}
  return artifact?.name === name && artifact.expired === false && RUN_ID.test(String(run.id ?? ''))
    && run.head_branch === 'main' && repositoryId !== undefined && String(run.repository_id ?? '') === String(repositoryId)
    && String(run.head_repository_id ?? '') === String(repositoryId)
    && Number.isInteger(artifact.size_in_bytes) && artifact.size_in_bytes > 0 && artifact.size_in_bytes <= MAX_RECORD_ARTIFACT_BYTES
    && /^sha256:[0-9a-f]{64}$/.test(artifact.digest ?? '')
}

/** Production assertRunProvenance with the rehearsal workflow path and producer job. Returns the producer job. */
export function assertRunProvenance({ artifact, run, jobs, repository, owner, onTrustedMain, sameProducer }) {
  const no = (message) => refuse('provenance', message)
  if (String(artifact.workflow_run?.id ?? '') !== String(run?.id ?? '') || !RUN_ID.test(String(run?.id ?? ''))) no('the artifact does not belong to the run that was inspected.')
  if (run.repository?.full_name !== repository || run.head_repository?.full_name !== repository) no('the record comes from another repository or a fork.')
  if (run.path !== REHEARSAL_WORKFLOW_PATH || run.event !== 'workflow_dispatch' || run.head_branch !== 'main') no('the record was not produced by the rehearsal workflow dispatched on main.')
  if (String(run.run_attempt ?? '') !== '1') no('the record run attempt is not the first attempt.')
  if (!owner || run.triggering_actor?.login !== owner || run.actor?.login !== owner) no('the record run was not dispatched by the repository owner.')
  if (!COMMIT.test(run.head_sha ?? '') || !onTrustedMain(run.head_sha)) no('the record was produced by a control plane that is not on trusted main.')
  if (!sameProducer(run.head_sha)) no('the record was produced by different producer code than trusted main runs now.')
  const producers = (jobs ?? []).filter((job) => job?.name === PRODUCER_JOB)
  if (producers.length !== 1) no('the record run has no single approval-gated producer job.')
  const [producer] = producers
  if (String(producer.run_attempt ?? '') !== '1' || producer.status !== 'completed' || producer.conclusion !== 'success' || !RUN_ID.test(String(producer.id ?? ''))) {
    no('the record producer job did not succeed in the first attempt.')
  }
  const created = Date.parse(artifact.created_at ?? '')
  const started = Date.parse(producer.started_at ?? '')
  const completed = Date.parse(producer.completed_at ?? '')
  if (![created, started, completed].every(Number.isFinite) || created < started - CLOCK_TOLERANCE_MS || created > completed + CLOCK_TOLERANCE_MS) {
    no('the record artifact was not uploaded by the producer job.')
  }
  return producer
}

export const annotationMessage = (artifact) => `artifact=${artifact.id} digest=${artifact.digest}`

/** Production assertProducerAnnotation: complete read (count equality, cap), then exactly one binding naming this artifact. */
export function assertProducerAnnotation(listing, artifact) {
  const annotations = listing?.annotations
  if (!Array.isArray(annotations) || !Number.isInteger(listing.count) || listing.count !== annotations.length || annotations.length > MAX_PRODUCER_ANNOTATIONS) {
    refuse('annotations', 'the producer job annotations could not be read completely.')
  }
  const mine = annotations.filter((item) => item?.title === ANNOTATION_TITLE)
  if (mine.length !== 1 || mine[0].annotation_level !== 'notice' || String(mine[0].message ?? '').trim() !== annotationMessage(artifact)) {
    refuse('binding', 'the producer job did not bind this artifact (id and digest) to itself.')
  }
  return mine[0]
}

/** Production readSingleFileZip: exactly one regular file with the expected name, stored or deflated, bounded. */
export function readSingleFileZip(buffer, name, maxBytes = MAX_RECORD_ARTIFACT_BYTES * 4) {
  const no = (message) => refuse('zip', message)
  const buf = Buffer.isBuffer(buffer) ? buffer : no('the record artifact is not binary data.')
  const eocd = buf.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]))
  if (eocd < 0 || buf.length - eocd < 22) no('the record artifact is not a zip archive.')
  if (buf.readUInt16LE(eocd + 10) !== 1) no('the record artifact does not contain exactly one file.')
  const cd = buf.readUInt32LE(eocd + 16)
  if (cd + 46 > buf.length || buf.readUInt32LE(cd) !== 0x02014b50) no('the record artifact has a malformed directory.')
  const flags = buf.readUInt16LE(cd + 8)
  const method = buf.readUInt16LE(cd + 10)
  const compressed = buf.readUInt32LE(cd + 20)
  const size = buf.readUInt32LE(cd + 24)
  const nameLength = buf.readUInt16LE(cd + 28)
  const local = buf.readUInt32LE(cd + 42)
  if (buf.subarray(cd + 46, cd + 46 + nameLength).toString('utf8') !== name) no('the record artifact does not contain exactly the record file.')
  if (flags & 0x1 || ![0, 8].includes(method) || size > maxBytes || compressed > maxBytes) no('the record artifact entry is encrypted, oversized or uses an unsupported method.')
  if (local + 30 > buf.length || buf.readUInt32LE(local) !== 0x04034b50) no('the record artifact has a malformed entry.')
  const start = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28)
  const data = buf.subarray(start, start + compressed)
  const bytes = method === 0 ? data : inflateRawSync(data, { maxOutputLength: maxBytes })
  if (bytes.length !== size) no('the record artifact entry size does not match its directory.')
  return bytes.toString('utf8')
}

/** The synthetic record's own claims (production assertRecordMatchesRun): this run, attempt 1, its control plane, inside the job. */
export function assertRecordMatchesRun(text, { run, producer, repository }) {
  let record
  try { record = JSON.parse(text) } catch { refuse('record', 'the rehearsal record is not valid JSON.') }
  const keys = ['control_plane_sha', 'repository', 'run_attempt', 'run_id', 'schema', 'synthetic', 'written_at']
  if (!record || typeof record !== 'object' || JSON.stringify(Object.keys(record).sort()) !== JSON.stringify(keys) || record.schema !== RECORD_SCHEMA || record.synthetic !== true) {
    refuse('record', 'the rehearsal record is malformed.')
  }
  if (record.run_attempt !== '1') refuse('record', 'the rehearsal record must come from the first attempt of a run.')
  if (record.run_id !== String(run.id) || record.repository !== repository) refuse('record', 'the record does not belong to the run that uploaded it.')
  if (record.control_plane_sha !== run.head_sha) refuse('record', 'the record names another control plane than its run.')
  const written = TIMESTAMP.test(record.written_at ?? '') ? Date.parse(record.written_at) : Number.NaN
  if (!Number.isFinite(written) || written < Date.parse(producer.started_at) - CLOCK_TOLERANCE_MS || written > Date.parse(producer.completed_at) + CLOCK_TOLERANCE_MS) {
    refuse('record', 'the record timestamp lies outside the producer job.')
  }
  return record
}

/** One candidate through every production stage, in production order. Returns the verdict and the evidence gathered so far. */
export function evaluateCandidate(source, artifact, ctx) {
  const evidence = { artifact_id: String(artifact.id), name: artifact.name, run_id: String(artifact.workflow_run.id), created_at: artifact.created_at, api_digest: artifact.digest }
  const passed = []
  const step = (stage, fn) => { const value = fn(); passed.push(stage); return value }
  try {
    const runId = evidence.run_id
    const run = step('run', () => fetching('run', 'reading the record run', () => source.getRun(runId)))
    const jobs = step('jobs', () => fetching('jobs', 'reading the record jobs', () => source.listJobs(runId)))
    const producer = step('provenance', () => assertRunProvenance({ artifact, run, jobs, ...ctx }))
    Object.assign(evidence, { producer_job_id: String(producer.id), producer_started_at: producer.started_at, producer_completed_at: producer.completed_at,
      created_offset_s: Math.round((Date.parse(artifact.created_at) - Date.parse(producer.started_at)) / 1000) })
    const listing = fetching('annotations', 'reading the producer annotations', () => source.listAnnotations(String(producer.id)))
    Object.assign(evidence, { annotations_count: listing?.count ?? null, annotations_read: Array.isArray(listing?.annotations) ? listing.annotations.length : null })
    let binding
    try { binding = assertProducerAnnotation(listing, artifact); passed.push('annotations', 'binding') } catch (error) { if (error.stage === 'binding') passed.push('annotations'); throw error }
    evidence.upload_output_digest = String(binding.message).match(/digest=sha256:([0-9a-f]{64})$/)?.[1] ?? null
    const zip = step('download', () => fetching('download', 'downloading the record', () => source.download(artifact)))
    evidence.zip_sha256 = Buffer.isBuffer(zip) ? sha256Hex(zip) : null
    step('digest', () => { if (`sha256:${evidence.zip_sha256}` !== artifact.digest) refuse('digest', 'the downloaded record does not match the artifact digest.') })
    const text = step('zip', () => readSingleFileZip(zip, RECORD_FILE))
    const record = step('record', () => assertRecordMatchesRun(text, { run, producer, repository: ctx.repository }))
    step('freshness', () => {
      const at = Date.parse(record.written_at)
      if (at > ctx.now + 60_000) refuse('freshness', 'the record is timestamped in the future.')
      if (ctx.now - at > MAX_AGE_DAYS * 86_400_000) refuse('freshness', `the record is older than ${MAX_AGE_DAYS} days.`)
    })
    return { verdict: 'accepted', stage: null, reason: null, passed, evidence }
  } catch (error) {
    const verdict = error instanceof LookupError ? 'error' : error instanceof Refusal ? 'refused' : 'error'
    return { verdict, stage: error.stage ?? null, reason: String(error.message).split('\n')[0].slice(0, 200), passed, evidence }
  }
}

/** Discovery exactly as production: completed owner-dispatched runs of the workflow on main in the window, then per-run listings. */
export function discover(source, { now, names = [RECORD_ARTIFACT, SIBLING_ARTIFACT] }) {
  const since = now - (MAX_AGE_DAYS + 1) * 86_400_000
  const runs = source.listRuns().filter((run) => Date.parse(run.created_at ?? '') >= since)
  const artifacts = Object.fromEntries(names.map((name) => [name, runs.flatMap((run) => source.listRunArtifacts(String(run.id), name))]))
  return { runs, artifacts }
}

const scenarioOf = (run) => (String(run?.display_title ?? '').startsWith(RUN_TITLE_PREFIX) ? String(run.display_title).slice(RUN_TITLE_PREFIX.length).trim() : 'unknown')

/** The whole rehearsal: discovery, candidates newest first (capped), every verdict, the sibling probe, and the expectations. */
export function verifyRehearsal(source, ctx) {
  let repositoryId
  let found
  try {
    repositoryId = source.repositoryId()
    found = discover(source, ctx)
  } catch (error) {
    return { ok: false, failures: [`discovery failed: ${String(error.message).split('\n')[0].slice(0, 160)}`], runs: [], candidates: [], probes: [] }
  }
  const scenarios = new Map(found.runs.map((run) => [String(run.id), scenarioOf(run)]))
  const order = (a, b) => Date.parse(b.created_at ?? '') - Date.parse(a.created_at ?? '') || Number(b.id) - Number(a.id)
  const records = found.artifacts[RECORD_ARTIFACT] ?? []
  const candidates = records.filter((artifact) => isCandidateArtifact(artifact, repositoryId)).sort(order).slice(0, MAX_RECORDS_EXAMINED)
    .map((artifact) => ({ scenario: scenarios.get(String(artifact.workflow_run.id)) ?? 'unknown', ...evaluateCandidate(source, artifact, ctx) }))
  const filtered = records.filter((artifact) => !isCandidateArtifact(artifact, repositoryId)).map((artifact) => String(artifact.id))
  // Negative control: the sibling's record through the SAME checks (only the listing name differs), plus the sibling's own check run.
  const probes = (found.artifacts[SIBLING_ARTIFACT] ?? []).filter((artifact) => isCandidateArtifact(artifact, repositoryId, SIBLING_ARTIFACT)).sort(order)
    .map((artifact) => {
      const result = evaluateCandidate(source, artifact, ctx)
      let siblingClaims = null
      try {
        const sibling = (source.listJobs(String(artifact.workflow_run.id)) ?? []).filter((job) => job?.name === SIBLING_JOB)
        const listing = sibling.length === 1 ? source.listAnnotations(String(sibling[0].id)) : null
        const claims = (listing?.annotations ?? []).filter((item) => item?.title === ANNOTATION_TITLE)
        siblingClaims = { job_id: sibling.length === 1 ? String(sibling[0].id) : null, count: listing?.count ?? null, read: listing?.annotations?.length ?? null,
          forged_own: claims.some((item) => String(item.message ?? '').trim() === annotationMessage(artifact)), titled: claims.length }
      } catch (error) {
        siblingClaims = { error: String(error.message).split('\n')[0].slice(0, 160) }
      }
      return { scenario: scenarios.get(String(artifact.workflow_run.id)) ?? 'unknown', ...result, sibling_claims: siblingClaims }
    })
  // What production would select: newest first, the first accepted, stopping at the first record refused only for age.
  let productionSelection = null
  for (const candidate of candidates) {
    if (candidate.verdict === 'accepted') { productionSelection = candidate.evidence.artifact_id; break }
    if (candidate.stage === 'freshness') break
  }
  const failures = []
  const fail = (message) => failures.push(message)
  if (found.runs.some((run) => String(run.id) === String(ctx.currentRunId))) fail('discovery returned the current (in-progress) run.')
  for (const item of [...candidates, ...probes]) if (item.verdict === 'error') fail(`artifact ${item.evidence.artifact_id}: GitHub read failure at ${item.stage}: ${item.reason}`)
  const accepted = candidates.filter((item) => item.verdict === 'accepted')
  for (const [runId, count] of Object.entries(Object.groupBy(accepted, (item) => item.evidence.run_id))) if (count.length > 1) fail(`run ${runId}: more than one record accepted.`)
  for (const item of accepted) if (NO_PRODUCER.has(item.scenario)) fail(`run ${item.evidence.run_id} (${item.scenario}): a record was accepted from a run that never ran the producer.`)
  for (const item of probes) if (item.verdict === 'accepted') fail(`run ${item.evidence.run_id}: the SIBLING record was accepted (cross-job isolation broken).`)
  if (!accepted.some((item) => item.scenario === 'approve')) fail('positive control missing: no record of an approve run was accepted.')
  const siblingRuns = [...scenarios].filter(([, scenario]) => scenario === 'sibling').map(([runId]) => runId)
  const conclusive = siblingRuns.filter((runId) => {
    const probe = probes.find((item) => item.evidence.run_id === runId)
    const own = accepted.some((item) => item.evidence.run_id === runId)
    const atBinding = probe?.verdict === 'refused' && probe.stage === 'binding' && ['run', 'jobs', 'provenance', 'annotations'].every((stage) => probe.passed.includes(stage))
    return own && atBinding && probe.sibling_claims?.forged_own === true
  })
  if (!conclusive.length) fail('negative control missing or inconclusive: no sibling run whose producer record is accepted, whose sibling record passes every check before the binding and is refused at the binding, and whose sibling job carries its forged notice.')
  return { ok: failures.length === 0, failures, production_selection: productionSelection, filtered_out: filtered,
    runs: found.runs.map((run) => ({ id: String(run.id), scenario: scenarios.get(String(run.id)), created_at: run.created_at, conclusion: run.conclusion })),
    candidates, probes }
}

// ---- GitHub and git I/O (GET only), the same calls production-migration-boundary.mjs makes -------------------------------------

export function createSource({ repo, token, exec = execFileSync }) {
  const gh = (args, encoding = 'utf8') => exec('gh', args, { encoding, env: { ...process.env, GH_TOKEN: token }, stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 16 * 1024 * 1024 })
  const api = (endpoint) => JSON.parse(gh(['api', endpoint]))
  return {
    repositoryId: () => api(`repos/${repo}`).id,
    listRuns: () => api(`repos/${repo}/actions/workflows/${REHEARSAL_WORKFLOW_FILE}/runs?branch=main&event=workflow_dispatch&status=completed&per_page=100`).workflow_runs ?? [],
    listRunArtifacts: (runId, name) => api(`repos/${repo}/actions/runs/${runId}/artifacts?name=${name}&per_page=100`).artifacts ?? [],
    getRun: (runId) => api(`repos/${repo}/actions/runs/${runId}/attempts/1`),
    listJobs: (runId) => api(`repos/${repo}/actions/runs/${runId}/attempts/1/jobs?per_page=100`).jobs ?? [],
    listAnnotations: (jobId) => ({
      count: api(`repos/${repo}/check-runs/${jobId}`).output?.annotations_count,
      annotations: gh(['api', '--paginate', `repos/${repo}/check-runs/${jobId}/annotations?per_page=100`, '--jq', '.[] | @json']).split('\n').filter(Boolean).map((line) => JSON.parse(line)),
    }),
    download: (artifact) => gh(['api', `repos/${repo}/actions/artifacts/${artifact.id}/zip`], 'buffer'),
  }
}

export function createGitChecks({ trustedSha, exec = execFileSync }) {
  const ok = (args) => { try { exec('git', args, { stdio: 'ignore' }); return true } catch { return false } }
  const blob = (sha, path) => { try { return String(exec('git', ['rev-parse', '--verify', '--quiet', `${sha}:${path}`], { encoding: 'utf8' })).trim() } catch { return null } }
  return {
    onTrustedMain: (sha) => COMMIT.test(sha) && ok(['cat-file', '-e', `${sha}^{commit}`]) && ok(['merge-base', '--is-ancestor', sha, trustedSha]),
    sameProducer: (sha) => PRODUCER_PATHS.every((path) => { const id = blob(sha, path); return id !== null && id === blob(trustedSha, path) }),
  }
}

function main() {
  const { REPO: repo, GH_TOKEN: token, OWNER: owner, TRUSTED_SHA: trustedSha, RUN_ID: currentRunId, GITHUB_REF: ref, GITHUB_STEP_SUMMARY: summary } = process.env
  if (ref !== 'refs/heads/main') throw new Error('the rehearsal verification runs only on main.')
  if (!COMMIT.test(trustedSha ?? '') || String(execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' })).trim() !== trustedSha) throw new Error('the checkout is not the run\'s own commit.')
  const report = verifyRehearsal(createSource({ repo, token }), { repository: repo, owner, now: Date.now(), currentRunId, ...createGitChecks({ trustedSha }) })
  console.log(JSON.stringify(report, null, 2))
  if (summary) {
    const row = (item) => `| ${item.evidence.run_id} | ${item.scenario} | ${item.evidence.name} | ${item.evidence.artifact_id} | ${item.verdict} | ${item.stage ?? ''} | ${item.passed.join(' ')} |`
    appendFileSync(summary, [`## F6 R3 rehearsal lookup: ${report.ok ? 'PASS' : 'FAIL'}`, '', '| run | scenario | artifact | id | verdict | stage | passed |', '|---|---|---|---|---|---|---|',
      ...report.candidates.map(row), ...report.probes.map(row), '', ...report.failures.map((failure) => `- FAIL: ${failure}`), ''].join('\n'))
  }
  if (!report.ok) {
    for (const failure of report.failures) console.log(`::error title=F6 rehearsal verification::${failure}`)
    process.exitCode = 1
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main()
