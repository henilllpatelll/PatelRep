// Phase 0.2 Phase E (PR-A v5, F6 r1): the credential-free rehearsal. Registered from production-release-request-workflow.test.mjs.
// (1) The rehearsal lookup reproduces the production lookup's API sequence and checks, and needs positive AND negative evidence.
// (2) The three rehearsal workflows stay credential-free, dispatch-only, read-only, isolated from production groups/environments.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readdirSync, readFileSync } from 'node:fs'
import test from 'node:test'

import {
  ANNOTATION_TITLE, PRODUCER_JOB, RECORD_ARTIFACT, RECORD_FILE, RECORD_SCHEMA, SIBLING_ARTIFACT, SIBLING_JOB, STAGES,
  createSource, evaluateCandidate, verifyRehearsal,
} from './production-approval-rehearsal-verify.mjs'

const REPO = 'acme/patelrep'
const REPO_ID = 4242
const OWNER = 'owner-login'
const SHA = 'a'.repeat(40)
const NOW = Date.parse('2026-12-10T12:00:00Z')
const iso = (offsetSeconds) => new Date(NOW + offsetSeconds * 1000).toISOString().replace(/\.\d{3}Z$/, 'Z')
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex')

// A stored (method 0) single-entry zip, as upload-artifact may produce for a tiny file.
function zipStored(entries) {
  const locals = []
  const centrals = []
  let offset = 0
  for (const [name, text] of entries) {
    const data = Buffer.from(text)
    const nameBytes = Buffer.from(name)
    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0); local.writeUInt32LE(data.length, 18); local.writeUInt32LE(data.length, 22); local.writeUInt16LE(nameBytes.length, 26)
    const central = Buffer.alloc(46)
    central.writeUInt32LE(0x02014b50, 0); central.writeUInt32LE(data.length, 20); central.writeUInt32LE(data.length, 24); central.writeUInt16LE(nameBytes.length, 28); central.writeUInt32LE(offset, 42)
    locals.push(local, nameBytes, data)
    centrals.push(central, nameBytes)
    offset += 30 + nameBytes.length + data.length
  }
  const cd = Buffer.concat(centrals)
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0); eocd.writeUInt16LE(entries.length, 8); eocd.writeUInt16LE(entries.length, 10); eocd.writeUInt32LE(cd.length, 12); eocd.writeUInt32LE(offset, 16)
  return Buffer.concat([...locals, cd, eocd])
}

const recordText = (runId, overrides = {}) => JSON.stringify({ schema: RECORD_SCHEMA, synthetic: true, repository: REPO, run_id: String(runId), run_attempt: '1', control_plane_sha: SHA, written_at: iso(-3590), ...overrides })

/** A small GitHub: each run has jobs (attempt 1), check-run annotations and artifacts. */
function world() {
  const runs = new Map()
  const jobs = new Map()
  const annotations = new Map()
  const artifacts = []
  const zips = new Map()
  let nextArtifact = 900
  const addRun = (id, scenario, { createdOffset = -3600, overrides = {} } = {}) => {
    runs.set(String(id), { id, display_title: `Production Approval Rehearsal: ${scenario}`, created_at: iso(createdOffset), conclusion: 'success', path: '.github/workflows/production-approval-rehearsal.yml',
      event: 'workflow_dispatch', head_branch: 'main', head_sha: SHA, run_attempt: 1, actor: { login: OWNER }, triggering_actor: { login: OWNER },
      repository: { full_name: REPO }, head_repository: { full_name: REPO }, ...overrides })
    jobs.set(String(id), [])
  }
  const addJob = (runId, job) => { jobs.get(String(runId)).push({ run_attempt: 1, status: 'completed', conclusion: 'success', started_at: iso(-3600), completed_at: iso(-3540), ...job }); annotations.set(String(job.id), []) }
  const addArtifact = (runId, name, text, { createdOffset = -3580, entries } = {}) => {
    const zip = zipStored(entries ?? [[RECORD_FILE, text]])
    const artifact = { id: nextArtifact++, name, expired: false, size_in_bytes: zip.length, digest: `sha256:${sha256(zip)}`, created_at: iso(createdOffset),
      workflow_run: { id: runId, repository_id: REPO_ID, head_repository_id: REPO_ID, head_branch: 'main', head_sha: SHA } }
    artifacts.push(artifact)
    zips.set(String(artifact.id), zip)
    return artifact
  }
  const annotate = (jobId, message, title = ANNOTATION_TITLE, level = 'notice') => annotations.get(String(jobId)).push({ title, annotation_level: level, message })
  const calls = []
  const fail = new Map()
  const source = {
    repositoryId: () => { calls.push('repo'); return REPO_ID },
    listRuns: () => { calls.push('runs'); return [...runs.values()] },
    listRunArtifacts: (runId, name) => { calls.push(`artifacts:${runId}:${name}`); return artifacts.filter((a) => String(a.workflow_run.id) === runId && a.name === name) },
    getRun: (runId) => { calls.push(`run:${runId}`); if (fail.has(`run:${runId}`)) throw new Error(fail.get(`run:${runId}`)); return runs.get(runId) },
    listJobs: (runId) => { calls.push(`jobs:${runId}`); return jobs.get(runId) },
    listAnnotations: (jobId) => { calls.push(`annotations:${jobId}`); const list = annotations.get(jobId) ?? []; return { count: fail.has(`count:${jobId}`) ? list.length + 1 : list.length, annotations: list } },
    download: (artifact) => { calls.push(`zip:${artifact.id}`); return fail.has(`zip:${artifact.id}`) ? Buffer.concat([zips.get(String(artifact.id)), Buffer.from([0])]) : zips.get(String(artifact.id)) },
  }
  return { runs, jobs, annotations, artifacts, addRun, addJob, addArtifact, annotate, source, calls, fail }
}

const ctx = { repository: REPO, owner: OWNER, now: NOW, currentRunId: '999', onTrustedMain: () => true, sameProducer: () => true }

/** approve run 101 (positive), sibling run 102 (negative), reject run 103 (no producer). */
function standardWorld() {
  const w = world()
  w.addRun(101, 'approve')
  w.addJob(101, { id: 5101, name: PRODUCER_JOB })
  const a = w.addArtifact(101, RECORD_ARTIFACT, recordText(101))
  w.annotate(5101, `artifact=${a.id} digest=${a.digest}`)
  w.addRun(102, 'sibling', { createdOffset: -1800 })
  w.addJob(102, { id: 5102, name: PRODUCER_JOB, started_at: iso(-1800), completed_at: iso(-1600) })
  w.addJob(102, { id: 6102, name: SIBLING_JOB, started_at: iso(-1790), completed_at: iso(-1650) })
  const p = w.addArtifact(102, RECORD_ARTIFACT, recordText(102, { written_at: iso(-1795) }), { createdOffset: -1790 })
  w.annotate(5102, `artifact=${p.id} digest=${p.digest}`)
  const s = w.addArtifact(102, SIBLING_ARTIFACT, recordText(102, { written_at: iso(-1700) }), { createdOffset: -1690 })
  w.annotate(6102, `artifact=${s.id} digest=${s.digest}`)
  w.annotate(6102, `artifact=${p.id} digest=${p.digest}`)
  w.addRun(103, 'reject', { createdOffset: -1000 })
  w.addJob(103, { id: 5103, name: PRODUCER_JOB, conclusion: 'failure' })
  return { w, a, p, s }
}

test('R3: the positive and negative controls both hold and every stage of the production order is exercised', () => {
  const { w, a, p, s } = standardWorld()
  const report = verifyRehearsal(w.source, ctx)
  assert.deepEqual(report.failures, [])
  assert.equal(report.ok, true)
  const approve = report.candidates.find((item) => item.evidence.artifact_id === String(a.id))
  assert.equal(approve.verdict, 'accepted')
  assert.deepEqual(approve.passed, [...STAGES])
  assert.equal(approve.evidence.zip_sha256, a.digest.slice(7))
  assert.equal(approve.evidence.upload_output_digest, a.digest.slice(7))
  assert.equal(report.candidates.find((item) => item.evidence.artifact_id === String(p.id)).verdict, 'accepted')
  const [probe] = report.probes
  assert.equal(probe.evidence.artifact_id, String(s.id))
  assert.equal(probe.verdict, 'refused')
  assert.equal(probe.stage, 'binding')
  assert.deepEqual(probe.passed, ['run', 'jobs', 'provenance', 'annotations'])
  assert.equal(probe.sibling_claims.forged_own, true)
  assert.equal(report.production_selection, String(p.id), 'production picks the newest accepted record')
})

test('R3: the per-candidate GitHub reads happen in the production order (run, jobs, annotations, then download)', () => {
  const { w, a } = standardWorld()
  w.calls.length = 0
  evaluateCandidate(w.source, a, ctx)
  assert.deepEqual(w.calls, ['run:101', 'jobs:101', 'annotations:5101', `zip:${a.id}`])
})

test('R3: createSource issues exactly the production GET endpoints, in order, and nothing else', () => {
  const issued = []
  const exec = (cmd, args) => {
    issued.push([cmd, ...args].join(' '))
    const endpoint = args.find((arg) => arg.startsWith('repos/'))
    if (endpoint === `repos/${REPO}`) return JSON.stringify({ id: REPO_ID })
    if (endpoint.includes('/workflows/')) return JSON.stringify({ workflow_runs: [] })
    if (endpoint.includes('/artifacts?')) return JSON.stringify({ artifacts: [] })
    if (endpoint.endsWith('/attempts/1')) return JSON.stringify({ id: 1 })
    if (endpoint.includes('/jobs?')) return JSON.stringify({ jobs: [] })
    if (endpoint.includes('/annotations')) return ''
    if (endpoint.startsWith(`repos/${REPO}/check-runs/`)) return JSON.stringify({ output: { annotations_count: 0 } })
    return Buffer.from('zip')
  }
  const source = createSource({ repo: REPO, token: 't', exec })
  source.repositoryId(); source.listRuns(); source.listRunArtifacts('7', RECORD_ARTIFACT); source.getRun('7'); source.listJobs('7'); source.listAnnotations('8'); source.download({ id: 9 })
  assert.deepEqual(issued, [
    `gh api repos/${REPO}`,
    `gh api repos/${REPO}/actions/workflows/production-approval-rehearsal.yml/runs?branch=main&event=workflow_dispatch&status=completed&per_page=100`,
    `gh api repos/${REPO}/actions/runs/7/artifacts?name=${RECORD_ARTIFACT}&per_page=100`,
    `gh api repos/${REPO}/actions/runs/7/attempts/1`,
    `gh api repos/${REPO}/actions/runs/7/attempts/1/jobs?per_page=100`,
    `gh api repos/${REPO}/check-runs/8`,
    `gh api --paginate repos/${REPO}/check-runs/8/annotations?per_page=100 --jq .[] | @json`,
    `gh api repos/${REPO}/actions/artifacts/9/zip`,
  ])
  const script = readFileSync('scripts/production-approval-rehearsal-verify.mjs', 'utf8')
  assert.doesNotMatch(script, /--method|'-X'|'--input'|'-[fF]'|\b(POST|PUT|PATCH|DELETE)\b|secrets\./, 'GET only, no secret')
})

test('R1: a sibling record that the producer binding names would be accepted, so the negative control is not vacuous', () => {
  const { w, s } = standardWorld()
  w.annotations.get('5102').push({ title: ANNOTATION_TITLE, annotation_level: 'notice', message: `artifact=${s.id} digest=${s.digest}` })
  // Two binding notices on the producer: production refuses as ambiguous, so the sibling probe is refused at the binding ...
  assert.equal(verifyRehearsal(w.source, ctx).probes[0].stage, 'binding')
  // ... and if the sibling's claim had REPLACED the producer's, the sibling record would pass: the verifier reports it as a failure.
  w.annotations.set('5102', [{ title: ANNOTATION_TITLE, annotation_level: 'notice', message: `artifact=${s.id} digest=${s.digest}` }])
  const report = verifyRehearsal(w.source, ctx)
  assert.equal(report.probes[0].verdict, 'accepted')
  assert.ok(report.failures.some((failure) => /SIBLING record was accepted/.test(failure)))
})

test('R1/R3: missing positive or negative evidence fails the verification', () => {
  const noSibling = world()
  noSibling.addRun(101, 'approve')
  noSibling.addJob(101, { id: 5101, name: PRODUCER_JOB })
  const a = noSibling.addArtifact(101, RECORD_ARTIFACT, recordText(101))
  noSibling.annotate(5101, `artifact=${a.id} digest=${a.digest}`)
  assert.ok(verifyRehearsal(noSibling.source, ctx).failures.some((failure) => /negative control missing/.test(failure)))
  const { w } = standardWorld()
  w.runs.get('101').display_title = 'Production Approval Rehearsal: rerun'
  assert.ok(verifyRehearsal(w.source, ctx).failures.some((failure) => /positive control missing/.test(failure)))
  const silent = standardWorld()
  silent.w.annotations.set('6102', [])
  assert.ok(verifyRehearsal(silent.w.source, ctx).failures.some((failure) => /negative control missing or inconclusive/.test(failure)), 'no forged notice on the sibling job: inconclusive')
  const early = standardWorld()
  early.s.created_at = iso(-2000)
  assert.ok(verifyRehearsal(early.w.source, ctx).failures.some((failure) => /inconclusive/.test(failure)), 'a sibling record outside the producer window is refused before the binding: inconclusive')
})

test('R3: every production refusal stage is reachable with harmless synthetic data', () => {
  const cases = [
    ['annotations', ({ w }) => w.fail.set('count:5101', true)],
    ['binding', ({ w, a }) => w.annotate(5101, `artifact=${a.id} digest=${a.digest}`)],
    ['digest', ({ w, a }) => w.fail.set(`zip:${a.id}`, true)],
    ['provenance', ({ a }) => { a.created_at = iso(-3000) }],
    ['provenance', ({ w }) => { w.runs.get('101').head_repository = { full_name: 'fork/patelrep' } }],
    ['provenance', ({ w }) => { w.runs.get('101').triggering_actor = { login: 'someone-else' } }],
    ['provenance', ({ w }) => { w.runs.get('101').path = '.github/workflows/other.yml' }],
    ['provenance', ({ w }) => { w.jobs.get('101')[0].run_attempt = 2 }],
    ['run', ({ w }) => w.fail.set('run:101', 'HTTP 404: Not Found')],
  ]
  for (const [stage, mutate] of cases) {
    const fixture = standardWorld()
    mutate(fixture)
    const result = evaluateCandidate(fixture.w.source, fixture.a, ctx)
    assert.equal(result.verdict, 'refused', stage)
    assert.equal(result.stage, stage)
  }
  const sad = (text, entries) => { const w = world(); w.addRun(101, 'approve'); w.addJob(101, { id: 5101, name: PRODUCER_JOB }); const a = w.addArtifact(101, RECORD_ARTIFACT, text, { entries }); w.annotate(5101, `artifact=${a.id} digest=${a.digest}`); return evaluateCandidate(w.source, a, ctx) }
  assert.equal(sad(recordText(101), [[RECORD_FILE, recordText(101)], ['extra.json', '{}']]).stage, 'zip')
  assert.equal(sad(recordText(101, { run_id: '55' })).stage, 'record')
  assert.equal(sad(recordText(101, { run_attempt: '2' })).stage, 'record')
  assert.equal(evaluateCandidate(standardWorld().w.source, standardWorld().a, { ...ctx, now: NOW + 15 * 86_400_000 }).stage, 'freshness')
})

test('R3: a GitHub outage is an error (never "no record"), and discovery must exclude the current run', () => {
  const { w } = standardWorld()
  w.fail.set('run:101', 'HTTP 502: Bad Gateway')
  assert.ok(verifyRehearsal(w.source, ctx).failures.some((failure) => /GitHub read failure at run/.test(failure)))
  const current = standardWorld()
  assert.ok(verifyRehearsal(current.w.source, { ...ctx, currentRunId: '103' }).failures.some((failure) => /current/.test(failure)))
})

test('R3: a record accepted from a run that never ran the producer, or two accepted records of one run, fail', () => {
  const { w, a } = standardWorld()
  w.runs.get('101').display_title = 'Production Approval Rehearsal: reject'
  assert.ok(verifyRehearsal(w.source, ctx).failures.some((failure) => /never ran the producer/.test(failure)))
  const twice = standardWorld()
  const b = twice.w.addArtifact(101, RECORD_ARTIFACT, recordText(101), { createdOffset: -3570 })
  twice.w.annotations.set('5101', [{ title: ANNOTATION_TITLE, annotation_level: 'notice', message: `artifact=${b.id} digest=${b.digest}` }])
  const report = verifyRehearsal(twice.w.source, ctx)
  assert.equal(report.candidates.filter((item) => item.verdict === 'accepted' && item.evidence.run_id === '101').length, 1, 'the binding admits one record per producer job')
  assert.ok(a)
})

// ---- static contract of the three rehearsal workflows ------------------------------------------------------------------------

const REHEARSAL = ['production-approval-rehearsal.yml', 'production-approval-rehearsal-e7.yml', 'production-approval-rehearsal-e8.yml']
const read = (file) => readFileSync(`.github/workflows/${file}`, 'utf8').replace(/\r\n/g, '\n')
const jobsOf = (text) => text.slice(text.indexOf('\njobs:\n') + 7).split(/\n(?=  [a-z0-9-]+:\n)/).filter((block) => /^  [a-z0-9-]+:\n/.test(block))

test('F6: the rehearsal workflows are owner-dispatched only, credential-free, read-only and isolated from production', () => {
  for (const file of REHEARSAL) {
    const text = read(file)
    const on = text.slice(text.indexOf('\non:\n'), text.search(/\n(concurrency|permissions):\n/))
    assert.doesNotMatch(on, /^  (?!workflow_dispatch:)[a-z_]+:/m, `${file}: workflow_dispatch is the only trigger`)
    const code = text.split('\n').filter((line) => !/^\s*#/.test(line)).join('\n')
    assert.doesNotMatch(code, /:\s*write\b|write-all|secrets\.|id-token|production-deploy|pending_deployments|--method|\s-X\s/, `${file}: no write, secret or production group`)
    for (const [, env] of text.matchAll(/^\s+environment:\s*(\S+)/gm)) assert.equal(env, 'production-migration-approval-rehearsal', `${file}: rehearsal environment only`)
    for (const [, group] of text.matchAll(/^\s+group:\s*(\S+)/gm)) assert.match(group, /^production-approval-rehearsal(-e7|-e8)?$/, `${file}: rehearsal groups only`)
    const jobs = jobsOf(text)
    assert.ok(jobs.length >= 2)
    for (const job of jobs) assert.match(job, /Only the repository owner may start or re-run this workflow\./, `${file}: every job checks the owner for its attempt`)
  }
  const others = readdirSync('.github/workflows').filter((file) => /\.ya?ml$/.test(file) && !REHEARSAL.includes(file)).map(read).join('\n')
  assert.doesNotMatch(others, /production-approval-rehearsal|production-migration-approval-rehearsal/, 'no other workflow shares a rehearsal group or environment')
  assert.doesNotMatch(others, /^\s+queue:/m, 'queue: max exists only in the E8 rehearsal')
})

test('F6 R1: the sibling job has exactly the producer token, no environment, and never uses the producer artifact name', () => {
  const text = read('production-approval-rehearsal.yml')
  assert.match(text, /\npermissions:\n  contents: read\n  actions: read\n  checks: read\n\njobs:\n/)
  const jobs = jobsOf(text)
  for (const job of jobs) assert.doesNotMatch(job, /^    permissions:/m, 'no job widens or narrows the shared token')
  const sibling = jobs.find((job) => job.startsWith('  sibling-claim:'))
  assert.match(sibling, new RegExp(`name: ${SIBLING_JOB.replace(/[()]/g, '\\$&')}`))
  assert.doesNotMatch(sibling, /environment:/)
  assert.match(sibling, new RegExp(`name: ${SIBLING_ARTIFACT}\\n`))
  assert.doesNotMatch(sibling, new RegExp(`name: ${RECORD_ARTIFACT}\\n`))
  const producer = jobs.find((job) => job.startsWith('  wait-for-approval:'))
  assert.match(producer, new RegExp(`name: ${PRODUCER_JOB}\\n`))
  assert.match(producer, new RegExp(`name: ${RECORD_ARTIFACT}\\n`))
  assert.match(producer, /echo "::notice title=production-approval-rehearsal::artifact=\$ARTIFACT_ID digest=sha256:\$ARTIFACT_DIGEST"/)
  for (const value of [RECORD_FILE, RECORD_SCHEMA, ANNOTATION_TITLE]) assert.ok(text.includes(value), value)
  assert.match(text, /run: node scripts\/production-approval-rehearsal-verify\.mjs\n/)
})

test('F6 R2: E7 has only a job-level group (no workflow-level serialization); E8 has only the workflow-level queue', () => {
  const e7 = read('production-approval-rehearsal-e7.yml')
  assert.doesNotMatch(e7, /^concurrency:/m, 'E7: no workflow-level concurrency')
  const e7jobs = jobsOf(e7)
  assert.equal(e7jobs.length, 2)
  for (const job of e7jobs) assert.match(job, /\n    concurrency:\n      group: production-approval-rehearsal-e7\n      cancel-in-progress: false\n/)
  assert.match(e7jobs.find((job) => job.startsWith('  holder:')), /environment: production-migration-approval-rehearsal/)
  assert.doesNotMatch(e7jobs.find((job) => job.startsWith('  follower:')), /environment:/)
  const e8 = read('production-approval-rehearsal-e8.yml')
  assert.match(e8, /\nconcurrency:\n  group: production-approval-rehearsal-e8\n  cancel-in-progress: false\n  queue: max\n/)
  for (const job of jobsOf(e8)) assert.doesNotMatch(job, /concurrency:/, 'E8: no job-level group')
})
