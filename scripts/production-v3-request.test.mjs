// Proposal P10 (frozen candidate) contract tests for scripts/production-v3-request.mjs. Inert: in-process keys, no network, no GitHub.
import test from 'node:test'
import assert from 'node:assert/strict'
import { generateKeyPairSync, sign } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { canonicalize, digestOf } from './developer-harness-v3/lib/canonical.mjs'
import { DOCUMENT_DOMAIN } from './developer-harness-v3/orchestrator/release/release-contract.mjs'
import { CLAIM_TAG_PREFIX, MAX_ADMISSION_ARTIFACT_BYTES, MAX_ADMISSION_VALIDITY_MS, RUN_NAME_REQUEST, SKEW_MS, V3_PRODUCTION_MODES, claimDocument, claimRefFor, claimV3Request, decideDedupe, decodeAdmissionArtifact, isV3RequestId, listRunsSince, verifyResolvedTarget, verifyV3ProductionRequest } from './production-v3-request.mjs'

const T0 = 1_800_000_000_000; const VALID = 30 * 60_000
const SHA = 'a'.repeat(40); const SHA0 = 'b'.repeat(40); const BLOB = 'c'.repeat(40)
const REL = 'v3-rel-0123456789abcdef01234567'; const REC = 'v3-rec-0123456789abcdef01234567'; const REL2 = 'v3-rel-ffffffffffffffffffffffff'
const k1 = generateKeyPairSync('ed25519'); const k2 = generateKeyPairSync('ed25519')
const spki = (k) => k.publicKey.export({ type: 'spki', format: 'der' }).toString('base64')
const KEYS = Object.freeze({ 'reader-1': spki(k1) })
const iso = (ms) => new Date(ms).toISOString()
const relTitle = (id = REL, sha = SHA) => `Production Release ${sha} (automated request from run ${id})`
const recTitle = (id = REC) => `Production Rollback v1.0.0 (automated request from run ${id})`
const run = (id, title, created = T0 + 1000) => ({ id, display_title: title, created_at: iso(created) })
const releaseDoc = (o = {}) => ({ schema: 'patelrep.developer-harness-v3.release-admission', version: 1, simulated: false, kind: 'release_admission', task_id: 't-1', repository: 'owner/repo', policy_revision: 'r1', observed_at: T0,
  release_id: 'rel-1', request_id: REL, target_sha: SHA, workflow: '.github/workflows/production-release.yml', version_bump: 'patch', tasks: [], external: [], range: [SHA], production_before: { sha: SHA0, version: 'v1.0.0' },
  previous_release: null, reentry_source_run_id: null, valid_until: T0 + VALID, workflow_blob_sha: BLOB, ...o })
const recoveryDoc = (o = {}) => ({ schema: 'patelrep.developer-harness-v3.recovery-admission', version: 1, simulated: false, kind: 'recovery_admission', task_id: 't-1', repository: 'owner/repo', policy_revision: 'r1', observed_at: T0,
  release_id: 'rel-1', recovery_id: 'rec-1', request_id: REC, workflow: '.github/workflows/production-rollback.yml', target_version: 'v1.0.0', target_sha: SHA0, failed_sha: SHA, incident_id: 'inc-1', valid_until: T0 + VALID, workflow_blob_sha: BLOB, ...o })
const artifact = (doc, { key = k1, keyId = 'reader-1', domain = DOCUMENT_DOMAIN[doc.kind] ?? DOCUMENT_DOMAIN.release_admission, extra = {} } = {}) =>
  Buffer.from(JSON.stringify({ document: doc, document_signature: { alg: 'ed25519', key_id: keyId, value: sign(null, Buffer.from(`${domain}${canonicalize(doc)}`, 'utf8'), key.privateKey).toString('base64') }, ...extra })).toString('base64')
const relInputs = (o = {}) => ({ automation_source_run_id: REL, release_sha: SHA, version_bump: 'patch', reentry_source_run_id: '', admission_valid_until: String(T0 + VALID), ...o })
const req = (o = {}) => ({ mode: 'release', inputs: relInputs(), actor: 'patelrep-v3-releaser[bot]', triggeringActor: 'patelrep-v3-releaser[bot]', runAttempt: '1', runId: '9001', artifact: artifact(releaseDoc()),
  readerKeys: KEYS, now: T0 + 1000, workflowBlobSha: BLOB, priorRuns: [run(9001, relTitle())], listingComplete: true, ...o })
const recReq = (o = {}, doc = {}, i = {}) => req({ mode: 'rollback', inputs: { automation_source_run_id: REC, target_version: 'v1.0.0', admission_valid_until: String(T0 + VALID), ...i }, actor: 'patelrep-v3-recovery[bot]', triggeringActor: 'patelrep-v3-recovery[bot]', artifact: artifact(recoveryDoc(doc)), priorRuns: [run(9001, recTitle())], ...o })
const code = (r) => (r.ok ? 'OK' : r.code)
const without = (o, k) => { const c = { ...o }; delete c[k]; return c } // the V3 canonicalizer refuses undefined, so an absent field is deleted

test('P10 golden: a reader-signed, unexpired, bound release admission from the releaser App is accepted with its digest and target', () => {
  const r = verifyV3ProductionRequest(req()); assert.equal(r.ok, true); assert.equal(r.request_id, REL); assert.equal(r.admission_digest, digestOf(releaseDoc())); assert.equal(r.valid_until, T0 + VALID); assert.equal(r.target_sha, SHA)
  assert.equal(code(verifyV3ProductionRequest(req({ now: T0 + VALID }))), 'OK', 'valid through valid_until inclusive')
})
test('P10 golden: a recovery admission from the recovery App is accepted for the rollback workflow and emits the admitted target commit', () => {
  const r = verifyV3ProductionRequest(recReq()); assert.equal(code(r), 'OK'); assert.equal(r.target_sha, SHA0)
})
test('P10 identity: request id form, App identity, explicit publisher/merger refusal, no re-run; identity is checked before the artifact', () => {
  for (const id of ['12345678901', 'v3-rel-XYZ', REC, `${REL}0`, '']) assert.equal(code(verifyV3ProductionRequest(req({ inputs: relInputs({ automation_source_run_id: id }) }))), 'P10.REQUEST_ID_INVALID', id)
  assert.equal(code(verifyV3ProductionRequest(req({ mode: 'rollback', inputs: { automation_source_run_id: REL, target_version: 'v1.0.0' } }))), 'P10.REQUEST_ID_INVALID')
  for (const a of ['patelrep-v3-publisher[bot]', 'patelrep-v3-merger[bot]']) assert.equal(code(verifyV3ProductionRequest(req({ actor: a, triggeringActor: a }))), 'P10.REFUSED_APP')
  for (const [a, t] of [['henilllpatelll', 'henilllpatelll'], ['patelrep-release-engineer[bot]', 'patelrep-release-engineer[bot]'], ['patelrep-v3-releaser[bot]', 'henilllpatelll'], ['patelrep-v3-recovery[bot]', 'patelrep-v3-recovery[bot]']])
    assert.equal(code(verifyV3ProductionRequest(req({ actor: a, triggeringActor: t }))), 'P10.ACTOR_NOT_V3_APP', `${a}/${t}`)
  assert.equal(code(verifyV3ProductionRequest(req({ runAttempt: '2' }))), 'P10.RERUN_REFUSED')
  assert.equal(code(verifyV3ProductionRequest(req({ actor: 'x', triggeringActor: 'x', artifact: '' }))), 'P10.ACTOR_NOT_V3_APP', 'identity refusal precedes any artifact parsing')
  assert.equal(code(verifyV3ProductionRequest(req({ mode: 'toString' }))), 'P10.MODE_UNKNOWN'); assert.equal(isV3RequestId(REL) && isV3RequestId(REC) && !isV3RequestId('v3-rel-'), true)
})
test('P10 artifact: missing, non-canonical base64, oversize, wrong JSON shape are refused before any signature work', () => {
  assert.equal(code(verifyV3ProductionRequest(req({ artifact: '' }))), 'P10.ADMISSION_ARTIFACT_MISSING')
  const good = artifact(releaseDoc())
  // A padded artifact (one extra byte) so the "padding stripped" case is a real deviation, plus a non-canonical final symbol.
  const padded = artifact(releaseDoc({ task_id: 't-12' })); assert.ok(padded.endsWith('='), 'fixture: needs padding')
  const nonCanonical = `${padded.slice(0, padded.indexOf('=') - 1)}${padded[padded.indexOf('=') - 1] === 'A' ? 'B' : String.fromCharCode(padded.charCodeAt(padded.indexOf('=') - 1) ^ 1)}${padded.slice(padded.indexOf('='))}`
  for (const bad of [`${good.slice(0, 8)} ${good.slice(8)}`, `${good}=`, padded.replace(/=+$/, ''), `${padded}=`, '!!!!']) assert.equal(code(verifyV3ProductionRequest(req({ artifact: bad }))), 'P10.ADMISSION_ARTIFACT_MALFORMED', bad.slice(-12))
  const nc = code(verifyV3ProductionRequest(req({ artifact: nonCanonical }))); assert.ok(['P10.ADMISSION_ARTIFACT_MALFORMED', 'P10.ADMISSION_ARTIFACT_SHAPE'].includes(nc), `non-canonical base64 refused (${nc})`)
  const big = artifact(releaseDoc({ tasks: [{ pad: 'x'.repeat(MAX_ADMISSION_ARTIFACT_BYTES) }] })); assert.equal(code(verifyV3ProductionRequest(req({ artifact: big }))), 'P10.ADMISSION_ARTIFACT_MALFORMED')
  assert.equal(code(verifyV3ProductionRequest(req({ artifact: artifact(releaseDoc(), { extra: { envelope: {} } }) }))), 'P10.ADMISSION_ARTIFACT_SHAPE')
  assert.equal(code(verifyV3ProductionRequest(req({ artifact: Buffer.from('[1]').toString('base64') }))), 'P10.ADMISSION_ARTIFACT_SHAPE')
  assert.equal(decodeAdmissionArtifact(Buffer.from([0xff, 0xfe, 0xfd]).toString('base64')).code, 'P10.ADMISSION_ARTIFACT_MALFORMED', 'invalid UTF-8')
})
test('P10 signature: owner-pinned key only; any change to the signed document, another key, or another document domain is refused', () => {
  const doc = releaseDoc(); const a = JSON.parse(Buffer.from(artifact(doc), 'base64').toString('utf8')); a.document.target_sha = SHA0
  assert.equal(code(verifyV3ProductionRequest(req({ artifact: Buffer.from(JSON.stringify(a)).toString('base64'), inputs: relInputs({ release_sha: SHA0 }) }))), 'P10.SIGNATURE_INVALID', 'tampered after signing')
  assert.equal(code(verifyV3ProductionRequest(req({ artifact: artifact(doc, { key: k2, keyId: 'reader-9' }) }))), 'P10.SIGNATURE_KEY_NOT_PINNED')
  assert.equal(code(verifyV3ProductionRequest(req({ artifact: artifact(doc, { key: k2 }) }))), 'P10.SIGNATURE_INVALID', 'another key claiming the pinned id')
  assert.equal(code(verifyV3ProductionRequest(req({ artifact: artifact(doc, { domain: DOCUMENT_DOMAIN.recovery_admission }) }))), 'P10.SIGNATURE_INVALID', 'domain separation')
  assert.equal(code(verifyV3ProductionRequest(req({ artifact: artifact(doc, { domain: DOCUMENT_DOMAIN.release_receipt }) }))), 'P10.SIGNATURE_INVALID', 'a receipt signature is not an admission')
  assert.equal(code(verifyV3ProductionRequest(req({ readerKeys: {} }))), 'P10.READER_KEYS_NOT_PINNED'); assert.equal(code(verifyV3ProductionRequest(req({ readerKeys: null }))), 'P10.READER_KEYS_NOT_PINNED')
  assert.equal(code(verifyV3ProductionRequest(req({ readerKeys: { 'reader-1': spki(k2) } }))), 'P10.SIGNATURE_INVALID', 'pinned key differs from the signer')
})
test('P10 binding: kind, simulation flag, request id, workflow and every dispatch input must equal the signed admission', () => {
  const rel = (o, i = {}) => code(verifyV3ProductionRequest(req({ artifact: artifact(releaseDoc(o)), inputs: relInputs(i) })))
  assert.equal(code(verifyV3ProductionRequest(req({ artifact: artifact(releaseDoc({ kind: 'recovery_admission', schema: 'patelrep.developer-harness-v3.recovery-admission' }), { domain: DOCUMENT_DOMAIN.release_admission }) }))), 'P10.ADMISSION_KIND_MISMATCH')
  assert.equal(rel({ simulated: true }), 'P10.SIMULATED_ADMISSION_REFUSED', "today's simulated reader documents can never start production"); assert.equal(code(verifyV3ProductionRequest(req({ artifact: artifact(without(releaseDoc(), 'simulated')) }))), 'P10.SIMULATED_ADMISSION_REFUSED')
  for (const v of ['false', 0, null]) assert.equal(rel({ simulated: v }), 'P10.SIMULATED_ADMISSION_REFUSED', `simulated must be exactly false (${JSON.stringify(v)})`)
  assert.equal(rel({ request_id: REL2 }), 'P10.REQUEST_MISMATCH'); assert.equal(rel({ workflow: '.github/workflows/production-rollback.yml' }), 'P10.WORKFLOW_MISMATCH')
  assert.equal(rel({}, { release_sha: '' }), 'P10.RELEASE_SHA_REQUIRED', 'V3 mode never releases "main tip"'); assert.equal(rel({ target_sha: SHA0 }), 'P10.TARGET_MISMATCH')
  assert.equal(rel({ version_bump: 'major' }), 'P10.VERSION_BUMP_MISMATCH'); assert.equal(rel({ reentry_source_run_id: '777' }), 'P10.REENTRY_MISMATCH'); assert.equal(rel({ reentry_source_run_id: '777' }, { reentry_source_run_id: '777' }), 'OK')
  assert.equal(code(verifyV3ProductionRequest(recReq({}, {}, { target_version: 'v0.9.0' }))), 'P10.TARGET_MISMATCH'); assert.equal(code(verifyV3ProductionRequest(recReq({}, { target_sha: null }))), 'P10.TARGET_SHA_MISSING')
})
test('P10 ordering: the simulation flag is the LAST check, so every other refusal (binding, expiry, blob, dedupe) wins over it', () => {
  const sim = (o, i = {}, extra = {}) => code(verifyV3ProductionRequest(req({ artifact: artifact(releaseDoc({ simulated: true, ...o })), inputs: relInputs(i), ...extra })))
  assert.equal(sim({ target_sha: SHA0 }), 'P10.TARGET_MISMATCH'); assert.equal(sim({}, {}, { now: T0 + VALID + 1 }), 'P10.ADMISSION_EXPIRED')
  assert.equal(sim({}, {}, { workflowBlobSha: 'd'.repeat(40) }), 'P10.WORKFLOW_BLOB_MISMATCH'); assert.equal(sim({}, {}, { priorRuns: [run(9000, relTitle()), run(9001, relTitle())] }), 'P10.REQUEST_ALREADY_SEEN')
  assert.equal(sim({}), 'P10.SIMULATED_ADMISSION_REFUSED', 'all else passing, a simulated admission is still refused')
})
test('P10 R-49 expiry fence: valid_until is mandatory, bounded, bound to the input and enforced by the workflow itself', () => {
  assert.equal(code(verifyV3ProductionRequest(req({ artifact: artifact(without(releaseDoc(), 'valid_until')) }))), 'P10.EXPIRY_MISSING')
  assert.equal(code(verifyV3ProductionRequest(req({ artifact: artifact(releaseDoc({ valid_until: T0 })) }))), 'P10.EXPIRY_MISSING', 'not after observed_at')
  assert.equal(code(verifyV3ProductionRequest(req({ inputs: relInputs({ admission_valid_until: String(T0 + VALID + 60_000) }) }))), 'P10.VALIDITY_INPUT_MISMATCH', 'an unsigned input can never extend the signed validity')
  assert.equal(code(verifyV3ProductionRequest(req({ inputs: relInputs({ admission_valid_until: '' }) }))), 'P10.VALIDITY_INPUT_MISMATCH')
  assert.equal(code(verifyV3ProductionRequest(req({ now: T0 + VALID + 1 }))), 'P10.ADMISSION_EXPIRED'); assert.equal(code(verifyV3ProductionRequest(req({ now: Number.NaN }))), 'P10.ADMISSION_EXPIRED')
  const long = T0 + MAX_ADMISSION_VALIDITY_MS + 1
  assert.equal(code(verifyV3ProductionRequest(req({ artifact: artifact(releaseDoc({ valid_until: long })), inputs: relInputs({ admission_valid_until: String(long) }) }))), 'P10.VALIDITY_WINDOW_TOO_LONG', 'a reader can never admit an hours-long replay window')
  const max = T0 + MAX_ADMISSION_VALIDITY_MS
  assert.equal(code(verifyV3ProductionRequest(req({ artifact: artifact(releaseDoc({ valid_until: max })), inputs: relInputs({ admission_valid_until: String(max) }) }))), 'OK', 'exactly the maximum window is accepted')
  assert.equal(code(verifyV3ProductionRequest(req({ now: T0 - SKEW_MS - 1 }))), 'P10.CLOCK_INCONSISTENT', 'a runner clock long before the observation is not trusted')
  assert.equal(code(verifyV3ProductionRequest(req({ now: T0 - SKEW_MS }))), 'OK', 'within the tolerated skew')
})
test('P10 R-62 workflow-definition binding: the admitted blob must be this checkout\'s workflow blob', () => {
  assert.equal(code(verifyV3ProductionRequest(req({ artifact: artifact(without(releaseDoc(), 'workflow_blob_sha')) }))), 'P10.WORKFLOW_BLOB_MISSING')
  assert.equal(code(verifyV3ProductionRequest(req({ workflowBlobSha: 'd'.repeat(40) }))), 'P10.WORKFLOW_BLOB_MISMATCH')
})
test('P10-IR-01 deduplication: incomplete or self-contradicting listings fail closed', () => {
  assert.equal(code(verifyV3ProductionRequest(req({ listingComplete: false }))), 'P10.DEDUPE_LISTING_INCOMPLETE'); assert.equal(code(verifyV3ProductionRequest(req({ priorRuns: null }))), 'P10.DEDUPE_LISTING_INCOMPLETE')
  assert.equal(code(verifyV3ProductionRequest(req({ listingInconsistent: true }))), 'P10.DEDUPE_LISTING_INCONSISTENT', 'an inconsistent listing is never treated as complete')
  const bad = (runs) => code(verifyV3ProductionRequest(req({ priorRuns: runs })))
  assert.equal(bad([run(9001, relTitle()), run(9001, relTitle())]), 'P10.DEDUPE_LISTING_INCONSISTENT', 'a run id listed twice (shifted page)')
  assert.equal(bad([run(9001, relTitle()), run(0, 'x')]), 'P10.DEDUPE_LISTING_INCONSISTENT', 'non-positive run id')
  assert.equal(bad([run(9001, relTitle()), run(-5, 'x')]), 'P10.DEDUPE_LISTING_INCONSISTENT', 'negative run id')
  assert.equal(bad([run(9001, relTitle()), { id: 9002, display_title: 'x' }]), 'P10.DEDUPE_LISTING_INCONSISTENT', 'missing created_at')
  assert.equal(bad([run(9001, relTitle()), { id: 9002, display_title: null, created_at: iso(T0) }]), 'P10.DEDUPE_LISTING_INCONSISTENT', 'missing title')
  assert.equal(bad([run(9001, relTitle()), { id: 9002, display_title: 'x', created_at: 'yesterday' }]), 'P10.DEDUPE_LISTING_INCONSISTENT', 'malformed timestamp')
  assert.equal(bad([run(9001, relTitle()), [9002]]), 'P10.DEDUPE_LISTING_INCONSISTENT', 'malformed entry')
  assert.equal(bad([run(9001, relTitle()), run(9002, `Production Release main-tip ${REL} (automated request from run ${REL2})`)]), 'P10.DEDUPE_LISTING_INCONSISTENT', 'names the request id without binding it exactly')
  assert.equal(code(verifyV3ProductionRequest(req({ runId: 'abc' }))), 'P10.DEDUPE_LISTING_INCONSISTENT', 'own run id malformed')
})
test('P10-IR-01 deduplication: the current run must be visible, name-bound and created inside the admission window', () => {
  const r = (runs, o = {}) => code(verifyV3ProductionRequest(req({ priorRuns: runs, ...o })))
  assert.equal(r([]), 'P10.DEDUPE_CURRENT_RUN_NOT_VISIBLE', 'a listing that does not show this run proves nothing')
  assert.equal(r([run(9002, relTitle(REL2))]), 'P10.DEDUPE_CURRENT_RUN_NOT_VISIBLE')
  assert.equal(r([run(9001, 'Production Release main-tip')]), 'P10.DEDUPE_RUN_NAME_UNBOUND', 'the run name must carry the request id')
  assert.equal(r([run(9001, relTitle(REL2))]), 'P10.DEDUPE_RUN_NAME_UNBOUND', 'the run name carries ANOTHER request id')
  assert.equal(r([run(9001, `${REL}`)]), 'P10.DEDUPE_LISTING_INCONSISTENT', 'the id present but not in the exact run-name form')
  assert.equal(r([run(9001, `${relTitle()} `)]), 'P10.DEDUPE_LISTING_INCONSISTENT', 'trailing text after the exact suffix')
  assert.equal(r([run(9001, relTitle(), T0 + VALID + 1)]), 'P10.RUN_CREATED_OUTSIDE_ADMISSION', 'delayed: GitHub created the run after expiry')
  assert.equal(r([run(9001, relTitle(), T0 - SKEW_MS - 1)]), 'P10.RUN_CREATED_OUTSIDE_ADMISSION', 'created before the admission existed (beyond skew)')
  assert.equal(r([run(9001, relTitle(), T0 - SKEW_MS)]), 'OK', 'reader clock ahead of GitHub within the skew')
  assert.equal(r([run(9001, relTitle(), T0 + VALID)]), 'OK', 'created exactly at valid_until')
  assert.equal(r([{ id: '9001', display_title: relTitle(), created_at: iso(T0 + 1000) }]), 'OK', 'string and number ids are the same identity')
})
test('P10-IR-01 deduplication: concurrent and replayed duplicates of the same request all fail closed, other requests do not interfere', () => {
  const r = (runs) => code(verifyV3ProductionRequest(req({ priorRuns: runs })))
  assert.equal(r([run(9000, relTitle()), run(9001, relTitle())]), 'P10.REQUEST_ALREADY_SEEN', 'a replay sees the earlier run')
  assert.equal(r([run(9001, relTitle()), run(9002, relTitle())]), 'P10.REQUEST_DUPLICATE_PENDING', 'the earlier of two concurrent duplicates also refuses')
  assert.equal(r([run(8999, relTitle()), run(9001, relTitle()), run(9002, relTitle())]), 'P10.REQUEST_ALREADY_SEEN')
  assert.equal(r([run(9000, relTitle(REL2)), run(9001, relTitle()), run(9002, 'Production Release main-tip'), run(9003, recTitle())]), 'OK', 'other requests, manual runs and other kinds are not duplicates')
  assert.equal(r([run(9000, relTitle(), T0 - 2 * SKEW_MS), run(9001, relTitle())]), 'P10.REQUEST_ALREADY_SEEN', 'a duplicate is a duplicate whenever it was created')
  assert.equal(r([run(90010, relTitle()), run(9001, relTitle())]), 'P10.REQUEST_DUPLICATE_PENDING', 'numeric (not lexical) run-id order')
  assert.equal(decideDedupe({ requestId: REL, runId: '9001', runs: [run(9001, relTitle())], observedAt: T0, validUntil: T0 + VALID }).ok, true)
  assert.equal(decideDedupe({ requestId: 'v3-rel-x', runId: '9001', runs: [run(9001, relTitle())], observedAt: T0, validUntil: T0 + VALID }).code, 'P10.DEDUPE_LISTING_INCONSISTENT')
  assert.equal(decideDedupe({ requestId: REL, runId: '9001', runs: 'x', observedAt: T0, validUntil: T0 + VALID }).code, 'P10.DEDUPE_LISTING_INCOMPLETE')
  assert.match(relTitle(), RUN_NAME_REQUEST); assert.match(recTitle(), RUN_NAME_REQUEST)
})
test('P10 run listing: paginated to the end within the admission window, otherwise explicitly incomplete or inconsistent', async () => {
  const seen = []; const pages = { 1: Array.from({ length: 100 }, (_, i) => run(i + 1, `t${i}`)), 2: [run(500, REL)] }
  const fake = (p2 = pages, totals = {}) => async (url) => { seen.push(url); const p = Number(new URL(url).searchParams.get('page')); return { ok: true, json: async () => ({ total_count: totals[p] ?? 101, workflow_runs: p2[p] ?? [] }) } }
  const r = await listRunsSince({ repo: 'o/r', workflowFile: V3_PRODUCTION_MODES.release.workflow, sinceMs: T0, token: 't', fetchImpl: fake() })
  assert.equal(r.complete, true); assert.equal(r.inconsistent, false); assert.equal(r.runs.length, 101); assert.deepEqual(r.runs[100], run(500, REL))
  assert.match(decodeURIComponent(seen[0]), /production-release\.yml\/runs\?per_page=100&page=1&exclude_pull_requests=true&created=>=2027-01-15T08:00:00\.000Z/)
  assert.equal((await listRunsSince({ repo: 'o/r', workflowFile: 'x.yml', sinceMs: T0, token: 't', fetchImpl: async () => ({ ok: false }) })).complete, false)
  assert.equal((await listRunsSince({ repo: 'o/r', workflowFile: 'x.yml', sinceMs: T0, token: 't', fetchImpl: async () => { throw new Error('net') } })).complete, false, 'a transport error is incomplete')
  const trunc = await listRunsSince({ repo: 'o/r', workflowFile: 'x.yml', sinceMs: T0, token: 't', maxPages: 1, fetchImpl: fake() }); assert.equal(trunc.complete, false, 'truncation is never complete'); assert.equal(trunc.inconsistent, false)
  assert.equal((await listRunsSince({ repo: 'o/r', workflowFile: 'x.yml', sinceMs: T0, token: 't', fetchImpl: async () => ({ ok: true, json: async () => ({ workflow_runs: [] }) }) })).complete, false, 'no total_count')
  // a run created between page 1 and page 2: the newest-first pages shift, page 2 repeats page 1's last run, and the total grew
  const shifted = await listRunsSince({ repo: 'o/r', workflowFile: 'x.yml', sinceMs: T0, token: 't', fetchImpl: fake({ 1: pages[1], 2: [run(100, 't99'), run(500, REL)] }, { 2: 102 }) })
  assert.equal(shifted.complete, false); assert.equal(shifted.inconsistent, true, 'total changed between pages')
  const dup = await listRunsSince({ repo: 'o/r', workflowFile: 'x.yml', sinceMs: T0, token: 't', fetchImpl: fake({ 1: pages[1], 2: [run(100, 't99')] }) })
  assert.equal(dup.inconsistent, true, 'same total but a repeated run id')
  const drifted = await listRunsSince({ repo: 'o/r', workflowFile: 'x.yml', sinceMs: T0, token: 't', fetchImpl: fake({ 1: pages[1], 2: [run(500, REL)] }, { 1: 101, 2: 100 }) })
  assert.equal(drifted.inconsistent, true, 'the total changed between pages even though the counts happen to add up')
  const deleted = await listRunsSince({ repo: 'o/r', workflowFile: 'x.yml', sinceMs: T0, token: 't', fetchImpl: fake({ 1: pages[1], 2: [] }, { 1: 101, 2: 101 }) })
  assert.equal(deleted.complete, false); assert.equal(deleted.inconsistent, true, 'fewer runs than the total (a deletion skipped a run)')
  const over = await listRunsSince({ repo: 'o/r', workflowFile: 'x.yml', sinceMs: T0, token: 't', fetchImpl: fake({ 1: [run(1, 'a'), run(2, 'b')] }, { 1: 1 }) })
  assert.equal(over.inconsistent, true, 'more runs than the total')
  const malformed = await listRunsSince({ repo: 'o/r', workflowFile: 'x.yml', sinceMs: T0, token: 't', fetchImpl: fake({ 1: [run(1, 'a'), null] }, { 1: 2 }) })
  assert.equal(malformed.inconsistent, true, 'a malformed entry')
  assert.equal((await listRunsSince({ repo: 'o/r', workflowFile: 'x.yml', sinceMs: Number.NaN, token: 't', fetchImpl: fake() })).complete, false, 'no window, no listing')
})
test('P10-IR-02 target binding: the commit the workflow resolved must be the admitted, signed target', () => {
  assert.equal(code(verifyResolvedTarget({ mode: 'rollback', admittedTargetSha: SHA0, resolvedSha: SHA0 })), 'OK')
  assert.equal(code(verifyResolvedTarget({ mode: 'rollback', admittedTargetSha: SHA0, resolvedSha: SHA })), 'P10.RESOLVED_TARGET_MISMATCH', 'a moved tag resolves to another commit')
  assert.equal(code(verifyResolvedTarget({ mode: 'release', admittedTargetSha: SHA, resolvedSha: SHA0 })), 'P10.RESOLVED_TARGET_MISMATCH')
  for (const x of ['', undefined, SHA.toUpperCase(), SHA.slice(1), `${SHA}\n`]) assert.equal(code(verifyResolvedTarget({ mode: 'rollback', admittedTargetSha: x, resolvedSha: SHA })), 'P10.ADMITTED_TARGET_MISSING', String(x))
  for (const x of ['', undefined, 'v1.0.0', SHA.slice(1)]) assert.equal(code(verifyResolvedTarget({ mode: 'rollback', admittedTargetSha: SHA, resolvedSha: x })), 'P10.RESOLVED_TARGET_MISSING', String(x))
  assert.equal(code(verifyResolvedTarget({ mode: 'deploy', admittedTargetSha: SHA, resolvedSha: SHA })), 'P10.MODE_UNKNOWN'); assert.equal(code(verifyResolvedTarget({ mode: 'constructor', admittedTargetSha: SHA, resolvedSha: SHA })), 'P10.MODE_UNKNOWN')
})
test('P10 interop pin: the verifier message is exactly the V3 issuer\'s signDocument message (domain + canonical document)', () => {
  const issuer = readFileSync(fileURLToPath(new URL('./developer-harness-v3/orchestrator/issuer/delivery-issuer.mjs', import.meta.url)), 'utf8')
  assert.ok(issuer.includes('this.#sign(Buffer.from(`${domain}${canonicalize(doc)}`, \'utf8\'))'), 'issuer signing message changed: re-review P10')
  const reader = readFileSync(fileURLToPath(new URL('./developer-harness-v3/orchestrator/issuer/release-reader.mjs', import.meta.url)), 'utf8')
  assert.ok(reader.includes('cap.signDocument(DOCUMENT_DOMAIN[kind], doc)'), 'reader signing call changed: re-review P10')
  assert.equal(DOCUMENT_DOMAIN.release_admission, 'patelrep-developer-harness-v3-release-admission\n'); assert.equal(DOCUMENT_DOMAIN.recovery_admission, 'patelrep-developer-harness-v3-recovery-admission\n')
})
const CLI = fileURLToPath(new URL('./production-v3-request.mjs', import.meta.url))
const cli = (args, env = {}) => spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8', env: { PATH: process.env.PATH ?? '', ...env } })
test('P10 CLI: an unknown mode fails closed with a workflow error annotation', () => {
  for (const m of [['deploy'], ['toString'], []]) { const r = cli(m); assert.equal(r.status, 1, String(m)); assert.match(r.stderr, /::error::P10\.MODE_UNKNOWN/) }
})
test('P10-IR-02 CLI: bind-target refuses a mismatch or a missing value and passes only on equality', () => {
  assert.equal(cli(['bind-target', 'rollback'], { V3_ADMITTED_TARGET_SHA: SHA0, RESOLVED_TARGET_SHA: SHA0 }).status, 0)
  const mm = cli(['bind-target', 'rollback'], { V3_ADMITTED_TARGET_SHA: SHA0, RESOLVED_TARGET_SHA: SHA }); assert.equal(mm.status, 1); assert.match(mm.stderr, /::error::V3 production target refused: P10\.RESOLVED_TARGET_MISMATCH/)
  assert.match(cli(['bind-target', 'release'], { RESOLVED_TARGET_SHA: SHA }).stderr, /P10\.ADMITTED_TARGET_MISSING/, 'the verify job output is missing (it did not run)')
  assert.match(cli(['bind-target', 'release'], { V3_ADMITTED_TARGET_SHA: SHA }).stderr, /P10\.RESOLVED_TARGET_MISSING/)
  assert.match(cli(['bind-target', 'deploy'], { V3_ADMITTED_TARGET_SHA: SHA, RESOLVED_TARGET_SHA: SHA }).stderr, /P10\.MODE_UNKNOWN/)
})
test('P10 CLI: a refused request writes no step outputs', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'p10-out-')); const out = path.join(dir, 'out'); writeFileSync(out, '')
  try {
    const r = cli(['release'], { GITHUB_OUTPUT: out, AUTOMATION_SOURCE_RUN_ID: REL, ACTOR: 'someone', TRIGGERING_ACTOR: 'someone', RUN_ATTEMPT: '1', RUN_ID: '9001', ADMISSION_ARTIFACT: '', V3_READER_PUBLIC_KEYS: JSON.stringify(KEYS) })
    assert.equal(r.status, 1); assert.match(r.stderr, /refused: P10\.(ACTOR_NOT_V3_APP|ADMISSION_ARTIFACT_MISSING)/); assert.equal(readFileSync(out, 'utf8'), '')
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

// ---- V3 activation INT-01: the atomic, durable request claim (create-only tag ref), against an in-process GitHub git-data double ----
function fakeGitHub({ refs = new Map(), failAt = null, refStatus = null, refBody = null, latencyMs = 0 } = {}) {
  const calls = []; let n = 0; const sha = () => (++n).toString(16).padStart(40, '0')
  const fetchImpl = async (url, o) => {
    const at = new URL(url).pathname.replace(/^\/repos\/[^/]+\/[^/]+\//, ''); const body = JSON.parse(o.body); calls.push({ at, method: o.method, redirect: o.redirect, body })
    if (failAt === at) throw new Error('network')
    if (latencyMs) await new Promise((r) => setTimeout(r, latencyMs))
    const reply = (status, json) => ({ status, ok: status < 300, json: async () => json })
    if (at === 'git/trees') return reply(201, { sha: sha() })
    if (at === 'git/commits') return reply(201, { sha: sha() })
    if (at === 'git/refs') {
      if (refStatus) return reply(refStatus, refBody ?? {})
      if (refs.has(body.ref)) return reply(422, { message: 'Reference already exists' }) // GitHub's create-only answer: exactly one creator wins
      refs.set(body.ref, body.sha); return reply(201, refBody ?? { ref: body.ref, object: { sha: body.sha, type: 'commit' } })
    }
    return reply(404, {})
  }
  return { fetchImpl, calls, refs }
}
const CLAIM_ID = 'v3-rel-0123456789abcdef01234567'
const claimArgs = (o = {}) => ({ mode: 'release', repo: 'owner/repo', requestId: CLAIM_ID, verifiedRequestId: CLAIM_ID, targetSha: 'a'.repeat(40), admissionDigest: 'd'.repeat(64), runId: '987654321', runAttempt: '1', token: 'token-value', ...o })

test('INT-01: the claim creates exactly refs/tags/p10-claim/<id> at a one-file orphan claim commit (no workflow file), never following a redirect', async () => {
  const gh = fakeGitHub(); const r = await claimV3Request({ ...claimArgs(), fetchImpl: gh.fetchImpl })
  assert.equal(r.ok, true, r.code); assert.equal(r.ref, `refs/tags/${CLAIM_TAG_PREFIX}${CLAIM_ID}`); assert.equal(claimRefFor(CLAIM_ID), r.ref)
  assert.deepEqual(gh.calls.map((c) => c.at), ['git/trees', 'git/commits', 'git/refs']); assert.ok(gh.calls.every((c) => c.method === 'POST' && c.redirect === 'error'))
  const tree = gh.calls[0].body.tree; assert.equal(tree.length, 1); assert.equal(tree[0].path, 'claim.json'); assert.ok(tree.every((t) => !t.path.includes('/') && !t.path.startsWith('.')), 'one top-level file, no workflow path: the workflow token may create it')
  assert.equal(tree[0].content, claimDocument({ mode: 'release', requestId: CLAIM_ID, targetSha: 'a'.repeat(40), admissionDigest: 'd'.repeat(64), runId: '987654321' }), 'the claim content binds the request, the signed target, the admission digest and the run')
  assert.deepEqual(gh.calls[1].body.parents, [], 'an orphan commit: nothing of the repository history is referenced')
  assert.ok(!/^v\d/.test(`${CLAIM_TAG_PREFIX}${CLAIM_ID}`), 'the tag name can never parse as a release version')
})

test('INT-01: a second claim of the same request id is refused (REQUEST_ALREADY_CLAIMED), also when two runs race; the listing plays no part in it', async () => {
  const refs = new Map(); const a = fakeGitHub({ refs, latencyMs: 5 }); const b = fakeGitHub({ refs, latencyMs: 5 })
  const [x, y] = await Promise.all([claimV3Request({ ...claimArgs({ runId: '1001' }), fetchImpl: a.fetchImpl }), claimV3Request({ ...claimArgs({ runId: '1002' }), fetchImpl: b.fetchImpl })])
  assert.equal([x, y].filter((r) => r.ok).length, 1, 'exactly one concurrent run wins the claim'); assert.equal([x, y].find((r) => !r.ok).code, 'P10.REQUEST_ALREADY_CLAIMED')
  const later = await claimV3Request({ ...claimArgs({ runId: '1003' }), fetchImpl: fakeGitHub({ refs }).fetchImpl }); assert.equal(later.code, 'P10.REQUEST_ALREADY_CLAIMED', 'a delayed replay after the first run finished')
  assert.equal((await claimV3Request({ ...claimArgs({ requestId: 'v3-rel-ffffffffffffffffffffffff', verifiedRequestId: 'v3-rel-ffffffffffffffffffffffff' }), fetchImpl: fakeGitHub({ refs }).fetchImpl })).ok, true, 'another request id is independent')
})

test('INT-01: every answer that is not a proven creation of THIS ref fails closed; refusals before any call never touch GitHub', async () => {
  for (const [name, gh, code] of [
    ['network failure creating the ref (outcome unknown)', fakeGitHub({ failAt: 'git/refs' }), 'P10.CLAIM_UNCERTAIN'],
    ['network failure creating the tree', fakeGitHub({ failAt: 'git/trees' }), 'P10.CLAIM_UNCERTAIN'],
    ['server error', fakeGitHub({ refStatus: 500 }), 'P10.CLAIM_UNCERTAIN'],
    ['forbidden (e.g. a tag ruleset)', fakeGitHub({ refStatus: 403 }), 'P10.CLAIM_UNCERTAIN'],
    ['other validation error', fakeGitHub({ refStatus: 422, refBody: { message: 'Object does not exist' } }), 'P10.CLAIM_REFUSED'],
    ['created, but for another ref', fakeGitHub({ refBody: { ref: 'refs/tags/p10-claim/other', object: { sha: '1'.repeat(40) } } }), 'P10.CLAIM_UNCERTAIN'],
    ['created, but at another object', fakeGitHub({ refBody: { ref: claimRefFor(CLAIM_ID), object: { sha: 'f'.repeat(40) } } }), 'P10.CLAIM_UNCERTAIN'],
  ]) assert.equal((await claimV3Request({ ...claimArgs(), fetchImpl: gh.fetchImpl })).code, code, name)
  for (const [name, o, code] of [
    ['a re-run attempt', { runAttempt: '2' }, 'P10.RERUN_REFUSED'],
    ['a request the first job did not verify', { verifiedRequestId: '' }, 'P10.CLAIM_NOT_VERIFIED'],
    ['a different verified id', { verifiedRequestId: 'v3-rel-ffffffffffffffffffffffff' }, 'P10.CLAIM_NOT_VERIFIED'],
    ['the other mode id', { requestId: 'v3-rec-0123456789abcdef01234567', verifiedRequestId: 'v3-rec-0123456789abcdef01234567' }, 'P10.REQUEST_ID_INVALID'],
    ['no admitted target', { targetSha: '' }, 'P10.ADMITTED_TARGET_MISSING'],
    ['no admission digest', { admissionDigest: 'x' }, 'P10.CLAIM_NOT_VERIFIED'],
    ['a malformed repository', { repo: 'owner/repo/../x' }, 'P10.CLAIM_CONFIGURATION_INVALID'],
    ['no token', { token: '' }, 'P10.CLAIM_CONFIGURATION_INVALID'],
    ['unknown mode', { mode: 'deploy' }, 'P10.MODE_UNKNOWN'],
  ]) { const gh = fakeGitHub(); assert.equal((await claimV3Request({ ...claimArgs(o), fetchImpl: gh.fetchImpl })).code, code, name); assert.equal(gh.calls.length, 0, `${name}: nothing sent`) }
})
