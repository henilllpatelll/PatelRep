// Phase 0.2 Phase E (PR-A v5, F1): durable schema-verification records. Authentication (only the approval-gated producer job of
// an owner-dispatched Production Release on main), freshness and invalidation, lookup, and the boundary flows that depend on them.
// Synthetic fixtures only; nothing here connects to a database, GitHub or the network.
import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { join, posix } from 'node:path'
import { deflateRawSync } from 'node:zlib'
import test from 'node:test'

import { historyFingerprint } from './production-migration-authorization.mjs'
import { COMMANDS, SCHEMA_PRODUCER_PATHS } from './production-migration-boundary.mjs'
import {
  AFTER_C, BASE, CONTRACTS_SHA, LIVE, IDENTITY, IDENTITY_RESULT, NOW, REPO, REPOSITORY_ID, applyEnv, approvalJob, deps, env, fixture, gateEnv, preflight, recordEnv, recordIo, refuses,
  trustedRecordSet, zipOf,
} from './production-migration-boundary-fixtures.mjs'
import {
  MAX_SCHEMA_VERIFICATION_AGE_DAYS, SCHEMA_PRODUCER_JOB, SCHEMA_RECORD_FILE, assertRecordCurrent, assertRecordProvenance, buildSchemaRecord, databaseIdentity,
  findTrustedSchemaRecord, isCandidateArtifact, parseSchemaRecord, readSingleFileZip, validateSchemaRecord,
} from './production-schema-verification.mjs'

const H = historyFingerprint(AFTER_C)
const current = { databaseIdentity: IDENTITY, historyFingerprint: H, contractsSha256: CONTRACTS_SHA, now: NOW }
const lookup = (fx, io, overrides = {}) => findTrustedSchemaRecord(io, { repository: REPO, repositoryId: REPOSITORY_ID, owner: 'owner', onTrustedMain: (sha) => sha === fx.M || sha === fx.C, sameProducer: () => true, current, ...overrides })

// ---- authentication -------------------------------------------------------------------------------------------------------

test('POSITIVE (F1): a record from the approval-gated job of an owner-dispatched release on main is authenticated and current', () => {
  const fx = fixture({ entries: null })
  const found = lookup(fx, recordIo(fx))
  assert.equal(found.record?.run_id, '900')
  assert.equal(found.artifactId, '5001')
})

test('REFUSE (F1): candidate-controlled or otherwise untrusted producers cannot substitute a record', () => {
  const fx = fixture({ entries: null })
  const job = (overrides) => [{ id: 7001, name: SCHEMA_PRODUCER_JOB, run_attempt: 1, status: 'completed', conclusion: 'success', started_at: '2026-12-03T10:00:00Z', completed_at: '2026-12-03T10:02:00Z', ...overrides }]
  for (const [label, io, reason] of [
    ['pull request run', recordIo(fx, { run: { event: 'pull_request' } }), /not produced by a Production Release dispatched on main/],
    ['push run', recordIo(fx, { run: { event: 'push' } }), /dispatched on main/],
    ['another workflow file', recordIo(fx, { run: { path: '.github/workflows/ci.yml' } }), /dispatched on main/],
    ['another branch (run)', recordIo(fx, { run: { head_branch: 'claude/recovery-1' } }), /dispatched on main/],
    ['a fork (run)', recordIo(fx, { run: { head_repository: { full_name: 'mallory/PatelRep' } } }), /another repository or a fork/],
    ['another repository (run)', recordIo(fx, { run: { repository: { full_name: 'mallory/PatelRep' } } }), /another repository or a fork/],
    ['record names another repository', recordIo(fx, { record: { repository: 'mallory/PatelRep' } }), /does not belong to the run that uploaded it/],
    ['not dispatched by the owner', recordIo(fx, { run: { triggering_actor: { login: 'patelrep-release-engineer[bot]' } } }), /not dispatched by the repository owner/],
    ['started by someone else', recordIo(fx, { run: { actor: { login: 'mallory' } } }), /not dispatched by the repository owner/],
    ['attempt object is not attempt 1', recordIo(fx, { run: { run_attempt: 2 } }), /not the first attempt/],
    ['control plane not on trusted main', recordIo(fx, { run: { head_sha: 'e'.repeat(40) } }), /control plane that is not on trusted main/],
    ['record names another control plane than its run', recordIo(fx, { record: { control_plane_sha: fx.C } }), /names another control plane than its run/],
    ['record names another run', recordIo(fx, { record: { run_id: '901' } }), /does not belong to the run that uploaded it/],
    ['a re-run attempt produced it (record)', recordIo(fx, { record: { run_attempt: '2' } }), /first attempt of a run/],
    ['a re-run attempt produced it (job)', recordIo(fx, { jobs: job({ run_attempt: 2 }) }), /did not succeed in the first attempt/],
    ['producer job failed', recordIo(fx, { jobs: job({ conclusion: 'failure' }) }), /did not succeed in the first attempt/],
    ['producer job still running', recordIo(fx, { jobs: job({ status: 'in_progress', conclusion: null, completed_at: null }) }), /did not succeed/],
    ['producer job has no id', recordIo(fx, { jobs: job({ id: undefined }) }), /did not succeed/],
    ['no producer job in the run', recordIo(fx, { jobs: job({ name: 'Deploy exact API release' }) }), /no single approval-gated producer job/],
    ['two producer jobs', recordIo(fx, { jobs: [...job(), ...job({ id: 7002 })] }), /no single approval-gated producer job/],
    ['artifact uploaded after the producer job ended', recordIo(fx, { artifact: { created_at: '2026-12-03T10:04:00Z' } }), /not uploaded by the producer job/],
    ['artifact uploaded before the producer job started', recordIo(fx, { artifact: { created_at: '2026-12-03T09:58:00Z' } }), /not uploaded by the producer job/],
    ['record timestamp before the producer job', recordIo(fx, { record: { verified_at: '2026-12-03T09:00:00Z' } }), /timestamp lies outside the producer job/],
    ['record timestamp after the producer job', recordIo(fx, { record: { verified_at: '2026-12-03T10:05:00Z' } }), /timestamp lies outside the producer job/],
    ['no producer annotation', recordIo(fx, { annotations: [] }), /did not bind this artifact/],
    ['annotation names another artifact', recordIo(fx, { annotations: [{ title: 'production-schema-verification', annotation_level: 'notice', message: 'artifact=1 digest=sha256:' + 'a'.repeat(64) }] }), /did not bind this artifact/],
    ['annotation is a warning, not a notice', recordIo(fx, { annotations: [{ title: 'production-schema-verification', annotation_level: 'warning', message: 'x' }] }), /did not bind this artifact/],
    ['two annotations', (() => { const s = trustedRecordSet(fx); return recordIo(fx, { annotations: [...s.annotations, ...s.annotations] }) })(), /did not bind this artifact/],
    ['extra files in the artifact', recordIo(fx, { files: [SCHEMA_RECORD_FILE, 'payload.sh'] }), /exactly one file/],
    ['the file has another name', recordIo(fx, { files: ['other.json'] }), /exactly the record file/],
  ]) {
    const found = lookup(fx, io)
    assert.equal(found.record, null, label)
    assert.equal(found.error, null, `${label}: a refusal is not a lookup error`)
    assert.match(found.reasons.join('\n'), reason, label)
  }
  assert.equal(lookup(fx, recordIo(fx), { owner: '' }).record, null, 'an unknown owner never authenticates anything')
  assert.equal(lookup(fx, recordIo(fx), { sameProducer: () => false }).record, null, 'records from different producer code are refused')
  assert.match(lookup(fx, recordIo(fx), { sameProducer: () => false }).reasons[0], /different producer code/)
})

test('REFUSE (F1, review M-1): a same-named artifact uploaded by another job of the producing run is refused (annotation + digest binding)', () => {
  const fx = fixture({ entries: null })
  const genuine = trustedRecordSet(fx)
  // Another job of run 900 deletes the genuine artifact and uploads a forged record (claiming a future history) inside the
  // producer job's window. It cannot annotate the producer job, so the producer's annotation still names the genuine id/digest.
  const forgedRecord = { ...genuine.record, history_fingerprint: 'f'.repeat(64) }
  const io = recordIo(fx, { record: forgedRecord, artifact: { id: 5002, created_at: '2026-12-03T10:01:30Z' }, annotations: genuine.annotations })
  const found = lookup(fx, io, { current: { ...current, historyFingerprint: 'f'.repeat(64) } })
  assert.equal(found.record, null)
  assert.match(found.reasons[0], /did not bind this artifact/)
  assert.equal(io.calls.download, 0, 'nothing is downloaded before the producer binding holds')
  // Bytes swapped behind an unchanged listing entry (digest mismatch) are refused after download.
  const swapped = recordIo(fx, { zip: zipOf([[SCHEMA_RECORD_FILE, JSON.stringify(forgedRecord)]]), artifact: { digest: genuine.artifact.digest, size_in_bytes: genuine.artifact.size_in_bytes } })
  const bound = trustedRecordSet(fx, { zip: zipOf([[SCHEMA_RECORD_FILE, JSON.stringify(forgedRecord)]]), artifact: { digest: genuine.artifact.digest, size_in_bytes: genuine.artifact.size_in_bytes } })
  swapped.listAnnotations = () => ({ count: bound.annotations.length, annotations: bound.annotations })
  assert.match(lookup(fx, swapped).reasons.join('\n'), /does not match the artifact digest/)
})

test('F1 (review M-2): untrusted uploads are discarded on listing metadata, before any API call or download, and cannot evict the real record', () => {
  const fx = fixture({ entries: null })
  const junk = Array.from({ length: 120 }, (_, i) => trustedRecordSet(fx, {
    run: { id: 2000 + i, event: 'pull_request', head_branch: `feature/${i}` },
    artifact: { id: 9000 + i, created_at: '2026-12-03T11:30:00Z', workflow_run: { id: 2000 + i, repository_id: REPOSITORY_ID, head_repository_id: REPOSITORY_ID, head_branch: `feature/${i}` } },
  }))
  const forks = Array.from({ length: 10 }, (_, i) => trustedRecordSet(fx, { run: { id: 3000 + i }, artifact: { id: 9500 + i, created_at: '2026-12-03T11:40:00Z', workflow_run: { id: 3000 + i, repository_id: REPOSITORY_ID, head_repository_id: 777, head_branch: 'main' } } }))
  const huge = trustedRecordSet(fx, { run: { id: 4000 }, artifact: { id: 9900, created_at: '2026-12-03T11:50:00Z', size_in_bytes: 50 * 1024 * 1024, workflow_run: { id: 4000, repository_id: REPOSITORY_ID, head_repository_id: REPOSITORY_ID, head_branch: 'main' } } })
  const io = recordIo(fx, { extra: [...junk, ...forks, huge] })
  const found = lookup(fx, io)
  assert.equal(found.record?.run_id, '900', 'the genuine record is still found')
  assert.equal(io.calls.getRun, 1, 'only the genuine candidate reached the API')
  assert.equal(io.calls.download, 1, 'only the genuine candidate was downloaded')
})

test('F1 (review A-5): a GitHub failure is a lookup error (retry), never "no record" and never "verified"', () => {
  const fx = fixture({ entries: null })
  const failing = (patch) => Object.assign(recordIo(fx), patch)
  for (const [label, patch, pattern] of [
    ['listing', { listArtifacts: () => { throw new Error('HTTP 502') } }, /artifact listing failed: HTTP 502/],
    ['listing shape', { listArtifacts: () => ({ message: 'not a list' }) }, /artifact listing failed/],
    ['run', { getRun: () => { throw new Error('HTTP 502') } }, /reading the record run failed: HTTP 502/],
    ['jobs', { listJobs: () => { throw new Error('HTTP 500') } }, /reading the record jobs failed/],
    ['annotations', { listAnnotations: () => { throw new Error('HTTP 403') } }, /reading the producer annotations failed/],
    ['download', { download: () => { throw new Error('HTTP 503') } }, /downloading the record failed: HTTP 503/],
  ]) {
    const found = lookup(fx, failing(patch))
    assert.equal(found.record, null, label)
    assert.match(found.error, pattern, label)
  }
  // At the boundary: the preflight fails (retry) instead of asking for an approval it does not need.
  const outage = failing({ getRun: () => { throw new Error('HTTP 502') } })
  refuses(() => preflight(fx, { deps: { remote: AFTER_C, records: outage } }), /schema-verification record lookup failed \(reading the record run failed: HTTP 502\); retry the release/)
  refuses(() => preflight(fx, { deps: { remote: AFTER_C, records: { ...outage, repositoryId: () => { throw new Error('HTTP 401') } } } }), /reading the repository id failed: HTTP 401/)
})

test('F1 (review M3): the boundary\'s own trusted-main and producer-code checks refuse records from a side branch or older producer code', () => {
  const fx = fixture({ entries: null })
  // A commit that is NOT an ancestor of trusted main (side branch from A) but carries the SAME producer code, so only the
  // trusted-main ancestry check can refuse it (round 2: isolated from sameProducer).
  const side = fx.repo.commit({ ...BASE, ...LIVE, 'scripts/tool.mjs': 'side\n' }, fx.A)
  const fromSide = recordIo(fx, { run: { head_sha: side } })
  const sideRun = deps(fx, { remote: AFTER_C, records: fromSide })
  COMMANDS.preflight(env(fx), sideRun.d)
  assert.equal(sideRun.calls.outputs[0].schema_verification, 'missing')
  assert.match(sideRun.calls.logs.join('\n'), /control plane that is not on trusted main/)
  // An ancestor of main (C) that ran different producer code: C has the same stand-in files as M in this fixture, so build one
  // where the boundary differs, then main restores it (records from the older producer must be re-verified).
  const older = fixture({ entries: null, between: { 'scripts/production-migration-boundary.mjs': 'export const boundary = 0\n' }, extraM: { 'scripts/production-migration-boundary.mjs': 'export const boundary = 1\n' } })
  const olderRun = recordIo(older, { run: { head_sha: older.mid } })
  assert.equal(preflight(older, { deps: { remote: AFTER_C, records: olderRun } }).schema_verification, 'missing')
  const same = recordIo(older, { run: { head_sha: older.M } })
  assert.equal(preflight(older, { deps: { remote: AFTER_C, records: same } }).schema_verification, 'verified', 'positive control: same producer code')
})


test('REFUSE (F1): malformed records (shape, schema, mode, digests, timestamps) are rejected', () => {
  const fx = fixture({ entries: null })
  for (const record of [{ schema: 'v0' }, { mode: 'manual' }, { history_fingerprint: 'x' }, { contracts_sha256: '' }, { database_identity: 'A'.repeat(64) }, { verified_at: '2026-12-03 10:00:30' }, { release_sha: 'abc' }, { run_id: '0' }]) {
    assert.equal(lookup(fx, recordIo(fx, { record })).record, null, JSON.stringify(record))
  }
  refuses(() => validateSchemaRecord({ ...lookup(fx, recordIo(fx)).record, extra: 1 }), /malformed/)
  refuses(() => parseSchemaRecord('{not json'), /not valid JSON/)
})

// ---- freshness and invalidation --------------------------------------------------------------------------------------------

test('REFUSE (F1): the lookup itself refuses an authenticated record that is not current (database, history, contracts)', () => {
  const fx = fixture({ entries: null })
  for (const [label, patch, reason] of [
    ['another database', { databaseIdentity: 'f'.repeat(64) }, /about another database/],
    ['another history', { historyFingerprint: 'f'.repeat(64) }, /history changed since the record was verified/],
    ['other contracts', { contractsSha256: 'f'.repeat(64) }, /schema contracts changed/],
  ]) {
    const found = lookup(fx, recordIo(fx), { current: { ...current, ...patch } })
    assert.equal(found.record, null, label)
    assert.match(found.reasons.join('\n'), reason, label)
  }
  // Through the boundary: a record for another history never makes the preflight skip the verification.
  assert.equal(preflight(fx, { deps: { remote: AFTER_C, records: recordIo(fx) } }).schema_verification, 'verified', 'positive control: same history')
  assert.equal(preflight(fx, { deps: { remote: [...AFTER_C.slice(0, 2), { version: '003', name: 'renamed' }], records: recordIo(fx) } }).schema_verification, 'missing')
})

test('REFUSE (F1): a record is invalidated by another database, a history change, a contracts change, age or a future timestamp', () => {
  const fx = fixture({ entries: null })
  const record = lookup(fx, recordIo(fx)).record
  assert.equal(assertRecordCurrent(record, current), record)
  refuses(() => assertRecordCurrent(record, { ...current, databaseIdentity: 'f'.repeat(64) }), /about another database/)
  refuses(() => assertRecordCurrent(record, { ...current, historyFingerprint: 'f'.repeat(64) }), /history changed since the record was verified/)
  refuses(() => assertRecordCurrent(record, { ...current, contractsSha256: 'f'.repeat(64) }), /schema contracts changed/)
  const verified = Date.parse(record.verified_at)
  assert.equal(assertRecordCurrent(record, { ...current, now: verified + MAX_SCHEMA_VERIFICATION_AGE_DAYS * 86_400_000 }), record, 'valid up to the age limit')
  refuses(() => assertRecordCurrent(record, { ...current, now: verified + MAX_SCHEMA_VERIFICATION_AGE_DAYS * 86_400_000 + 1000 }), new RegExp(`older than ${MAX_SCHEMA_VERIFICATION_AGE_DAYS} days`))
  refuses(() => assertRecordCurrent(record, { ...current, now: verified - 120_000 }), /timestamped in the future/)
  refuses(() => assertRecordCurrent(record, { ...current, now: NaN }), /current time is unavailable/)
})

test('F1: the database identity binds the system identifier, the database name and both guarded hosts', () => {
  const hosts = { expectedDatabaseHost: 'db.prod.example', expectedSupabaseHost: 'prod.example' }
  assert.equal(databaseIdentity(IDENTITY_RESULT, hosts), IDENTITY)
  assert.equal(databaseIdentity(IDENTITY_RESULT, { expectedDatabaseHost: 'DB.Prod.Example ', expectedSupabaseHost: 'prod.example' }), IDENTITY, 'host case and whitespace are canonical')
  for (const changed of [{ ...IDENTITY_RESULT, system_identifier: '7000000000000000002' }, { ...IDENTITY_RESULT, database: 'other' }]) assert.notEqual(databaseIdentity(changed, hosts), IDENTITY)
  assert.notEqual(databaseIdentity(IDENTITY_RESULT, { ...hosts, expectedDatabaseHost: 'db.staging.example' }), IDENTITY)
  assert.notEqual(databaseIdentity(IDENTITY_RESULT, { ...hosts, expectedSupabaseHost: 'staging.example' }), IDENTITY)
  for (const bad of [{}, { system_identifier: '', database: 'postgres' }, { system_identifier: '1', database: 'x y' }, { ...IDENTITY_RESULT, extra: 1 }]) refuses(() => databaseIdentity(bad, hosts), /identity|system identifier|database name/)
  refuses(() => databaseIdentity(IDENTITY_RESULT, { expectedDatabaseHost: '', expectedSupabaseHost: 'x.example' }), /expected production hosts are unavailable/)
})

// ---- lookup ---------------------------------------------------------------------------------------------------------------

test('F1: the lookup takes the newest valid record, skips invalid ones, and stops at the first record that is too old', () => {
  const fx = fixture({ entries: null })
  // A newer forged record from a pull-request run sits on top of an older valid one: it is discarded on metadata; the valid one wins.
  const forged = trustedRecordSet(fx, { run: { id: 950, event: 'pull_request', head_branch: 'feature/x' }, artifact: { id: 6001, created_at: '2026-12-03T11:01:00Z', workflow_run: { id: 950, repository_id: REPOSITORY_ID, head_repository_id: REPOSITORY_ID, head_branch: 'feature/x' } } })
  const found = lookup(fx, recordIo(fx, { extra: [forged] }))
  assert.equal(found.record?.run_id, '900')
  // A newer trusted record that is stale for age ends the scan: the older one behind it is never examined.
  const stale = trustedRecordSet(fx, { run: { id: 960 }, record: { verified_at: '2026-11-01T10:00:30Z' }, artifact: { id: 6100, created_at: '2026-11-01T10:01:00Z' },
    jobs: [{ id: 7100, name: SCHEMA_PRODUCER_JOB, run_attempt: 1, status: 'completed', conclusion: 'success', started_at: '2026-11-01T10:00:00Z', completed_at: '2026-11-01T10:02:00Z' }] })
  const io = Object.assign(recordIo(fx, { extra: [stale] }), {})
  const newest = lookup(fx, io, { current: { ...current, now: Date.parse('2026-12-03T12:00:00Z') } })
  assert.equal(newest.record?.run_id, '900', 'the newer valid record is chosen first')
  const onlyStaleFirst = recordIo(fx, { run: { id: 960 }, record: { verified_at: '2026-11-01T10:00:30Z' }, artifact: { id: 6100, created_at: '2026-11-01T10:01:00Z' },
    jobs: [{ id: 7100, name: SCHEMA_PRODUCER_JOB, run_attempt: 1, status: 'completed', conclusion: 'success', started_at: '2026-11-01T10:00:00Z', completed_at: '2026-11-01T10:02:00Z' }] })
  const result = lookup(fx, onlyStaleFirst)
  assert.equal(result.record, null)
  assert.match(result.reasons.join('\n'), /older than 14 days \(older records are not examined\)/)
})

test('F1: a record written by schema-record round-trips through authentication (producer and consumer agree)', () => {
  const fx = fixture({ entries: null })
  const p = preflight(fx, { deps: { remote: AFTER_C } })
  assert.equal(p.schema_verification, 'missing')
  const job = approvalJob(fx, p, { remote: AFTER_C })
  const written = parseSchemaRecord(job.calls.writes[0].text)
  assert.equal(job.calls.writes[0].directory, 'production-schema-verification')
  assert.equal(job.calls.writes[0].file, SCHEMA_RECORD_FILE)
  assert.deepEqual(written, buildSchemaRecord({ mode: 'verify-schema', repository: REPO, runId: '1001', runAttempt: '1', controlPlaneSha: fx.M, releaseSha: fx.C, databaseIdentity: IDENTITY, historyFingerprint: H, contractsSha256: CONTRACTS_SHA, verifiedAt: NOW }))
  // The producer job of run 1001 spans the record; its artifact was uploaded inside that job and annotated by it.
  const consumed = recordIo(fx, {
    record: written, zip: zipOf([[SCHEMA_RECORD_FILE, job.calls.writes[0].text]]), run: { id: 1001 }, artifact: { created_at: '2026-12-03T12:01:00Z' },
    jobs: [{ id: 7201, name: SCHEMA_PRODUCER_JOB, run_attempt: 1, status: 'completed', conclusion: 'success', started_at: '2026-12-03T11:59:00Z', completed_at: '2026-12-03T12:02:00Z' }],
  })
  assert.equal(lookup(fx, consumed).record?.run_id, '1001')
  // The same bytes through the boundary: the next release with nothing pending reuses it and the job does not run.
  assert.equal(preflight(fx, { deps: { remote: AFTER_C, records: consumed } }).schema_verification, 'verified')
})


test('F1 boundary: nothing pending without a current record routes to the approval-gated verification (read-only)', () => {
  const fx = fixture({ entries: null })
  const { d, calls } = deps(fx, { remote: AFTER_C })
  COMMANDS.preflight(env(fx), d)
  const p = calls.outputs[0]
  assert.equal(p.state, 'none_pending')
  assert.equal(p.schema_verification, 'missing')
  assert.match(calls.summary.join('\n'), /applies NO migration: it runs trusted main's schema contracts in a READ ONLY transaction/)
  assert.match(calls.logs.join('\n'), /No current durable schema verification: no unexpired production-schema-verification artifact from a trusted run on main exists/)
  // The approval environment must really gate before anyone is asked to approve a verification.
  refuses(() => preflight(fx, { deps: { remote: AFTER_C, environment: (name) => ({ name, can_admins_bypass: true }) } }), /must not allow administrators/)
  // An automated recovery release cannot run the owner-approved verification: it stops at the preflight.
  refuses(() => preflight(fx, { env: { AUTOMATED: 'true' }, deps: { remote: AFTER_C } }), /automated recovery release cannot run the owner-approved verification/)
  // With a current record, an automated recovery release proceeds and the approval-gated job does not run.
  assert.equal(preflight(fx, { env: { AUTOMATED: 'true' }, deps: { remote: AFTER_C, records: recordIo(fx) } }).schema_verification, 'verified')
})

test('F1 boundary: verify-schema mode applies nothing, re-proves the run, and the gate then deploys from THIS run only', () => {
  const fx = fixture({ entries: null })
  const p = preflight(fx, { deps: { remote: AFTER_C } })
  const job = approvalJob(fx, p, { remote: AFTER_C })
  assert.equal(job.calls.runApply.length, 0, 'verify-schema never reaches the CLI apply')
  assert.equal(job.outputs.state, 'schema_check_ready')
  assert.equal(job.outputs.mode, 'verify-schema')
  assert.equal(job.outputs.schema_state, 'verified')
  const gate = deps(fx, { remote: AFTER_C })
  COMMANDS.gate(env(fx, gateEnv(p, { result: 'success', ...job.outputs })), gate.d)
  assert.equal(gate.calls.outputs[0].state, 'none_pending_verified')
  assert.equal(gate.calls.outputs[0].schema_source, 'this_run')
  // verify-schema refuses when history changed or main advanced since the preflight, or on a later attempt.
  refuses(() => COMMANDS.apply(applyEnv(fx, p), deps(fx, { remote: [...AFTER_C, { version: '004', name: 'd' }] }).d), /production has migrations the candidate does not contain/)
  refuses(() => COMMANDS.apply(applyEnv(fx, p), deps(fx, { remote: AFTER_C, mainTip: fx.C }).d), /main advanced since this run started/)
  refuses(() => COMMANDS.apply(applyEnv(fx, p, { GITHUB_RUN_ATTEMPT: '2' }), deps(fx, { remote: AFTER_C }).d), /only in the first attempt/)
  refuses(() => COMMANDS.apply(applyEnv(fx, p), deps(fx, { remote: AFTER_C, approvals: [] }).d), /no approval of production-migration-approval/)
  refuses(() => COMMANDS.apply(applyEnv(fx, p), deps(fx, { remote: AFTER_C, identity: { ...IDENTITY_RESULT, system_identifier: '42' } }).d), /reaches another database than the one the preflight verified/)
  refuses(() => COMMANDS.apply(applyEnv(fx, { ...p, schema_verification: 'verified' }), deps(fx, { remote: AFTER_C }).d), /missing, malformed or from another run/)
  refuses(() => COMMANDS.apply(applyEnv(fx, { ...p, pending_fingerprint: 'a'.repeat(64) }), deps(fx, { remote: AFTER_C }).d), /missing, malformed or from another run/)
})

test('F1 boundary: schema-record writes nothing unless the contracts passed and production still has the verified history', () => {
  const fx = fixture({ entries: null })
  const p = preflight(fx, { deps: { remote: AFTER_C } })
  const job = deps(fx, { remote: AFTER_C })
  COMMANDS.apply(applyEnv(fx, p), job.d)
  const b = job.calls.outputs[0]
  for (const [overrides, depOverrides, pattern] of [
    [{ SCHEMA_CONTRACTS_OUTCOME: 'failure' }, {}, /schema contracts did not pass in this job/],
    [{ SCHEMA_CONTRACTS_OUTCOME: '' }, {}, /schema contracts did not pass/],
    [{ SCHEMA_MODE: '' }, {}, /missing or malformed/],
    [{ SCHEMA_EXPECTED_HISTORY_FINGERPRINT: 'f'.repeat(64) }, {}, /history changed while the schema contracts ran/],
    [{}, { remote: [...AFTER_C, { version: '004', name: 'd' }] }, /production has migrations the candidate does not contain/],
    [{}, { identity: { ...IDENTITY_RESULT, database: 'other' } }, /reaches another database/],
    [{ GITHUB_RUN_ATTEMPT: '2' }, {}, /owner-dispatched first attempt/],
    [{ AUTOMATED: 'true' }, {}, /owner-dispatched first attempt/],
    [{ GITHUB_REF: 'refs/heads/feature' }, {}, /only from refs\/heads\/main/],
  ]) {
    const run = deps(fx, { remote: AFTER_C, ...depOverrides })
    refuses(() => COMMANDS['schema-record'](recordEnv(fx, p, b, overrides), run.d), pattern)
    assert.deepEqual(run.calls.writes, [], 'no record is written')
    assert.deepEqual(run.calls.outputs, [], 'no verified output is published')
  }
})

test('F1 adversarial: run A applies but its contracts fail; run B sees CLEAN with nothing pending and cannot deploy until a verification records', () => {
  const fx = fixture()
  // Run A: preflight pending -> apply succeeds -> contracts FAIL -> schema-record refuses (no record, job fails).
  const pA = preflight(fx)
  const a = deps(fx)
  COMMANDS.apply(applyEnv(fx, pA), a.d)
  refuses(() => COMMANDS['schema-record'](recordEnv(fx, pA, a.calls.outputs[0], { SCHEMA_CONTRACTS_OUTCOME: 'failure' }), a.d), /did not pass/)
  assert.deepEqual(a.calls.writes, [])
  const gateA = deps(fx, { remote: AFTER_C })
  refuses(() => COMMANDS.gate(env(fx, gateEnv(pA, { result: 'failure', ...a.calls.outputs[0] })), gateA.d), /migration job failure/)
  // Run B: production is CLEAN with nothing pending; no durable record exists.
  const pB = preflight(fx, { deps: { remote: AFTER_C } })
  assert.equal(pB.state, 'none_pending')
  assert.equal(pB.schema_verification, 'missing')
  for (const migrate of [{ result: 'skipped' }, { result: 'failure' }, { result: 'cancelled' }]) {
    refuses(() => COMMANDS.gate(env(fx, gateEnv(pB, migrate)), deps(fx, { remote: AFTER_C }).d), /schema was not verified in this run/)
  }
  // Someone uploads a convincing record from a pull-request run: still missing.
  const forgedIo = recordIo(fx, { run: { event: 'pull_request', head_branch: 'feature/forged' } })
  assert.equal(preflight(fx, { deps: { remote: AFTER_C, records: forgedIo } }).schema_verification, 'missing')
  refuses(() => COMMANDS.gate(env(fx, gateEnv({ ...pB, schema_verification: 'verified' }, { result: 'skipped' })), deps(fx, { remote: AFTER_C, records: forgedIo }).d), /no authenticated, current schema-verification record/)
  // Run B's approval-gated verification passes: only now does the gate deploy.
  const job = approvalJob(fx, pB, { remote: AFTER_C })
  const gateB = deps(fx, { remote: AFTER_C })
  COMMANDS.gate(env(fx, gateEnv(pB, { result: 'success', ...job.outputs })), gateB.d)
  assert.equal(gateB.calls.outputs[0].state, 'none_pending_verified')
})

test('F1 boundary: the gate re-authenticates a durable record with fresh facts (vanished, stale or drifted after the preflight)', () => {
  const fx = fixture({ entries: null })
  const records = recordIo(fx)
  const p = preflight(fx, { deps: { remote: AFTER_C, records } })
  assert.equal(p.schema_verification, 'verified')
  const skipped = { result: 'skipped' }
  refuses(() => COMMANDS.gate(env(fx, gateEnv(p, skipped)), deps(fx, { remote: AFTER_C, records: recordIo(fx, { artifact: { expired: true } }) }).d), /no authenticated, current schema-verification record/)
  refuses(() => COMMANDS.gate(env(fx, gateEnv(p, skipped)), deps(fx, { remote: AFTER_C, records, now: Date.parse('2026-12-17T10:01:00Z') }).d), /no authenticated, current schema-verification record/)
  refuses(() => COMMANDS.gate(env(fx, gateEnv(p, skipped)), deps(fx, { remote: AFTER_C, records, identity: { ...IDENTITY_RESULT, system_identifier: '9' } }).d), /preflight verified another database/)
  refuses(() => COMMANDS.gate(env(fx, gateEnv(p, skipped)), deps(fx, { remote: [...AFTER_C.slice(0, 2), { version: '003', name: 'renamed' }], records }).d), /history changed since the preflight/)
  // The record is still current at gate time: the deploy is allowed.
  const ok = deps(fx, { remote: AFTER_C, records })
  COMMANDS.gate(env(fx, gateEnv(p, skipped)), ok.d)
  assert.equal(ok.calls.outputs[0].state, 'none_pending_verified')
})

test('F1 provenance helpers refuse directly when called with inconsistent inputs (defence in depth); the zip reader is strict', () => {
  const fx = fixture({ entries: null })
  const set = trustedRecordSet(fx)
  const base = { record: set.record, artifact: set.artifact, run: set.run, jobs: set.jobs, annotations: set.annotations, repository: REPO, owner: 'owner', onTrustedMain: () => true }
  assert.deepEqual(assertRecordProvenance(base), set.record)
  refuses(() => assertRecordProvenance({ ...base, jobs: [...base.jobs, ...base.jobs] }), /no single approval-gated producer job/)
  refuses(() => assertRecordProvenance({ ...base, onTrustedMain: () => false }), /not on trusted main/)
  refuses(() => assertRecordProvenance({ ...base, artifact: { ...set.artifact, name: 'production-migration-review-evidence' } }), /missing or expired/)
  refuses(() => assertRecordProvenance({ ...base, record: { ...set.record, control_plane_sha: 'zz' } }), /control_plane_sha is invalid/)
  refuses(() => readSingleFileZip(Buffer.from('not a zip'), SCHEMA_RECORD_FILE), /not a zip archive/)
  refuses(() => readSingleFileZip(zipOf([[SCHEMA_RECORD_FILE, 'x'.repeat(200_000)]]), SCHEMA_RECORD_FILE), /oversized/)
  assert.equal(readSingleFileZip(zipOf([[SCHEMA_RECORD_FILE, '{"a":1}']]), SCHEMA_RECORD_FILE), '{"a":1}')
  assert.equal(isCandidateArtifact(set.artifact, REPOSITORY_ID), true)
  for (const patch of [{ digest: 'sha1:x' }, { size_in_bytes: 0 }, { expired: true }, { workflow_run: { ...set.artifact.workflow_run, head_branch: 'feature' } }, { workflow_run: { ...set.artifact.workflow_run, head_repository_id: 1 } }]) {
    assert.equal(isCandidateArtifact({ ...set.artifact, ...patch }, REPOSITORY_ID), false, JSON.stringify(patch))
  }
  assert.equal(isCandidateArtifact(set.artifact, undefined), false, 'an unknown repository id admits nothing')
  assert.equal(isCandidateArtifact({ ...set.artifact, workflow_run: { ...set.artifact.workflow_run, repository_id: 1 } }, REPOSITORY_ID), false, 'another repository id')
  refuses(() => assertRecordProvenance({ ...base, artifact: { ...set.artifact, workflow_run: { ...set.artifact.workflow_run, id: 777 } } }), /does not belong to the run that was inspected/)
  // A real upload-artifact zip is deflated and uses data descriptors (sizes 0 in the local header, bit 3 set): read via the
  // central directory. Encrypted entries, unsupported methods and size mismatches refuse.
  const text = '{"real":"deflate"}'
  const deflated = deflateRawSync(Buffer.from(text))
  const name = Buffer.from(SCHEMA_RECORD_FILE)
  const local = Buffer.alloc(30)
  local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(0x08, 6); local.writeUInt16LE(8, 8); local.writeUInt16LE(name.length, 26)
  const descriptor = Buffer.alloc(16)
  descriptor.writeUInt32LE(0x08074b50, 0); descriptor.writeUInt32LE(deflated.length, 8); descriptor.writeUInt32LE(text.length, 12)
  const central = (flags, method, size) => {
    const c = Buffer.alloc(46)
    c.writeUInt32LE(0x02014b50, 0); c.writeUInt16LE(20, 4); c.writeUInt16LE(20, 6); c.writeUInt16LE(flags, 8); c.writeUInt16LE(method, 10)
    c.writeUInt32LE(deflated.length, 20); c.writeUInt32LE(size, 24); c.writeUInt16LE(name.length, 28); c.writeUInt32LE(0, 42)
    return c
  }
  const zip = (flags = 0x08, method = 8, size = text.length) => {
    const body = Buffer.concat([local, name, deflated, descriptor])
    const cd = Buffer.concat([central(flags, method, size), name])
    const end = Buffer.alloc(22)
    end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(1, 8); end.writeUInt16LE(1, 10); end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(body.length, 16)
    return Buffer.concat([body, cd, end])
  }
  assert.equal(readSingleFileZip(zip(), SCHEMA_RECORD_FILE), text)
  refuses(() => readSingleFileZip(zip(0x09), SCHEMA_RECORD_FILE), /encrypted, oversized or uses an unsupported method/)
  refuses(() => readSingleFileZip(zip(0x08, 12), SCHEMA_RECORD_FILE), /unsupported method/)
  refuses(() => readSingleFileZip(zip(0x08, 8, text.length + 1), SCHEMA_RECORD_FILE), /size does not match/)
})

test('F1 (review A-3, round 2 A): the producer-code binding covers the release workflow and the boundary\'s full import closure', () => {
  const seen = new Set()
  const walk = (file) => {
    if (seen.has(file)) return
    seen.add(file)
    for (const match of readFileSync(file, 'utf8').matchAll(/\b(?:from|import)\s+'(\.\/[^']+)'/g)) walk(posix.join(posix.dirname(file), match[1]))
  }
  walk('scripts/production-migration-boundary.mjs')
  assert.deepEqual([...SCHEMA_PRODUCER_PATHS].sort(), ['.github/workflows/production-release.yml', ...seen].sort())
})

test('F1 (review A-2, L-1): the record step hashes the contracts file psql ran; record runs are read from attempt 1', () => {
  const boundary = readFileSync('scripts/production-migration-boundary.mjs', 'utf8')
  assert.match(boundary, /readFileSync\(join\(deps\.git\(\['rev-parse', '--show-toplevel'\]\)\.trim\(\), SCHEMA_CONTRACTS_PATH\)\)\) !== contracts\) refuse\(/)
  assert.match(boundary, /getRun: \(runId\) => api\(`repos\/\$\{repo\}\/actions\/runs\/\$\{runId\}\/attempts\/1`\)/)
  assert.match(boundary, /download: \(artifact\) => execFileSync\('gh', \['api', `repos\/\$\{repo\}\/actions\/artifacts\/\$\{artifact\.id\}\/zip`\]/, 'downloaded by artifact id, never by name')
  assert.doesNotMatch(boundary, /gh', \['run', 'download'/)
  const fx = fixture({ entries: null })
  const p = preflight(fx, { deps: { remote: AFTER_C } })
  const job = deps(fx, { remote: AFTER_C })
  COMMANDS.apply(applyEnv(fx, p), job.d)
  // The working-tree contracts file differs from trusted main's blob while git status is blinded (assume-unchanged), so ONLY the
  // executed-file digest check can refuse (round 2: isolated from the clean-checkout check).
  fx.repo.g(['update-index', '--assume-unchanged', 'scripts/schema-contracts.sql'])
  writeFileSync(join(fx.repo.dir, 'scripts', 'schema-contracts.sql'), 'DO $$ BEGIN PERFORM 2; END $$;\n')
  assert.equal(fx.repo.g(['status', '--porcelain', '--untracked-files=no']), '', 'git status does not see the change')
  const run = deps(fx, { remote: AFTER_C })
  refuses(() => COMMANDS['schema-record'](recordEnv(fx, p, job.calls.outputs[0]), run.d), /psql ran differs from trusted main's copy/)
  assert.deepEqual(run.calls.writes, [])
})

test('F1 (round 2 NEW-1, B): the producer annotations must be read completely; a permanent 404 refuses the candidate instead of blocking with "retry"', () => {
  const fx = fixture({ entries: null })
  const set = trustedRecordSet(fx)
  const junk = Array.from({ length: 120 }, (_, i) => ({ title: 'noise', annotation_level: 'warning', message: `n${i}` }))
  for (const [label, listing] of [
    ['partial read (count differs)', { count: set.annotations.length + 5, annotations: set.annotations }],
    ['count missing', { annotations: set.annotations }],
    ['more than the cap (genuine notice buried)', { count: junk.length + 1, annotations: [...junk, ...set.annotations] }],
    ['not a list', { count: 1, annotations: 'x' }],
  ]) {
    const io = Object.assign(recordIo(fx), { listAnnotations: () => listing })
    const found = lookup(fx, io)
    assert.equal(found.record, null, label)
    assert.match(found.reasons.join('\n'), /annotations could not be read completely/, label)
    assert.equal(io.calls.download, 0, `${label}: nothing downloaded`)
  }
  // A forged matching notice next to the genuine one is two matches: refused.
  assert.match(lookup(fx, Object.assign(recordIo(fx), { listAnnotations: () => ({ count: 2, annotations: [...set.annotations, ...set.annotations] }) })).reasons[0], /did not bind this artifact/)
  // HTTP 404/410/422 about a candidate refuse that candidate (error stays null), while 5xx stays a retryable lookup error.
  for (const status of ['404', '410', '422']) {
    const found = lookup(fx, Object.assign(recordIo(fx), { listJobs: () => { throw new Error(`HTTP ${status}: Not Found`) } }))
    assert.equal(found.error, null, status)
    assert.match(found.reasons[0], new RegExp(`GitHub reports the candidate as unavailable \\(HTTP ${status}`))
  }
  assert.equal(preflight(fx, { deps: { remote: AFTER_C, records: Object.assign(recordIo(fx), { getRun: () => { throw new Error('HTTP 404') } }) } }).schema_verification, 'missing', 'the owner can still verify')
})

test('F1 (round 2): producer-code binding includes the release workflow file itself', () => {
  const older = fixture({ entries: null, between: { '.github/workflows/production-release.yml': 'name: older\n' }, extraM: { '.github/workflows/production-release.yml': 'name: release\n' } })
  assert.equal(preflight(older, { deps: { remote: AFTER_C, records: recordIo(older, { run: { head_sha: older.mid } }) } }).schema_verification, 'missing')
  assert.equal(preflight(older, { deps: { remote: AFTER_C, records: recordIo(older, { run: { head_sha: older.M } }) } }).schema_verification, 'verified')
})
