// V3 activation — operational adapters (WP-F): the DURABLE broker generation fence (SEC-01…04 residual), PROMPT ARTIFACT transfer for prompts over 48 KB (R-C1), the controller-local MAINTENANCE / SHUTDOWN transport
// (R-C2) and the worker `reprovision_overlay` mapping. Inert fixtures only: synthetic generation keys made at runtime, temp directories, test ports (tests/support) and simulated transports. No network, model, VM,
// GitHub, credential or production effect exists anywhere in this file.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, appendFileSync, rmSync, writeFileSync } from 'node:fs'
import { createHash, randomBytes } from 'node:crypto'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { GATES } from '../orchestrator/activation-gates.mjs'
import { createHarness } from '../orchestrator/sim/harness.mjs'
import { Engine } from '../orchestrator/engine.mjs'
import { LIVE_PORTS, createLivePort } from '../orchestrator/live/adapter-ports.mjs'
import { CredentialCustody, ROLE_ACCOUNTS } from '../orchestrator/live/custody.mjs'
import { createLiveEngineAdapters } from '../orchestrator/live/engine-adapters.mjs'
import { validateResponse } from '../orchestrator/live/live-schemas.mjs'
import { PROMPT_ARTIFACT, PromptArtifactAssembler, splitPrompt, validArtifactDescriptor } from '../orchestrator/live/prompt-artifact.mjs'
import { NATIVE_JOB_CONTRACT } from '../orchestrator/exclusion/native-job-contract.mjs'
import { acquireFixtureExclusion, describeExclusion } from '../orchestrator/exclusion/trusted-exclusion.mjs'
import { lockAddress } from '../orchestrator/exclusion/kernel-lock.mjs'
import { BrokerFence } from '../orchestrator/exclusion/generation.mjs'
import { DURABLE_FENCE_LIMITS, DurableBrokerFence, readDurableFence } from '../orchestrator/exclusion/broker-fence-store.mjs'
import { GenerationIssuer } from '../orchestrator/issuer/generation-issuer.mjs'
import { EmergencyContainment, containmentIdentity } from '../orchestrator/containment/containment.mjs'
import { createEffectGate } from '../orchestrator/effects/effect-gate.mjs'
import { RestoreSealGate } from '../orchestrator/restore/restore-seal.mjs'
import { Maintenance, standardJobs } from '../ops/maintenance.mjs'
import { createMaintenanceShutdownTransport, maintenanceShutdownHandlers } from '../ops/live-maintenance-transport.mjs'
import { InertAssemblyEngine, RegisterBoundPortRuntime, assembleInert, createInertTestEnv, createInertTestPort } from './support/inert-live-assembly.mjs'
import { simPrepareWorktree } from './support/sim-in-place-restore.mjs'

const V3 = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const tmp = (p = 'v3f-') => mkdtempSync(path.join(os.tmpdir(), p))
const CLOSED = GATES.map((g) => ({ ...g, status: 'closed' }))
const supported = lockAddress(`dh3-fixture-${randomBytes(6).toString('hex')}`).ok
const sha256 = (b) => createHash('sha256').update(b).digest('hex')
// a provisioning record DERIVED from the account classes custody enforces (one SID per class), so it follows any reviewed change of ROLE_ACCOUNTS
const CLASSES = [...new Set(Object.values(ROLE_ACCOUNTS))]
const sidOf = (cls) => `S-1-5-21-1111111111-2222222222-3333333333-${1000 + CLASSES.indexOf(cls) + 1}`
const PROVISIONING = Object.freeze({ controller_sid: sidOf('dh3-controller'), roles: Object.freeze(Object.fromEntries(Object.entries(ROLE_ACCOUNTS).map(([role, cls]) => [role, { account: cls, sid: sidOf(cls), handle_id: role.replace(/_/g, '-') }]))) })
const HELPER = 'c'.repeat(64)
const WORKER_PIN = Object.freeze({ worker_account_sid: sidOf('dh3-worker'), image_sha256: '1'.repeat(64), isolation_acceptance_sha256: '2'.repeat(64), egress_policy_sha256: '3'.repeat(64), managed_settings_sha256: '4'.repeat(64), native_job_helper_sha256: HELPER, cli_version: '2.1.331', setting_sources: '', strict_mcp_config: true })
const jobProof = (jobId) => ({ schema: NATIVE_JOB_CONTRACT.schema, version: 1, helper_sha256: HELPER, job_id: jobId, root_pid: 4242, limits: [...NATIVE_JOB_CONTRACT.required_limits], terminated_at: 1, active_processes_after: 0, total_processes_seen: 3, wait_completed: true })

// ---------------------------------------------------------------- 1. DURABLE BROKER GENERATION FENCE
function fenceFixture() {
  const dir = tmp('v3f-fence-'); const issuer = new GenerationIssuer(); const ledgerIdentity = 'ledger-v3f'
  const tokens = [null, ...Array.from({ length: 6 }, () => issuer.issue({ ledgerIdentity, holder: 'controller', at: 1 }))] // tokens[g] carries generation g
  const file = path.join(dir, 'broker-fence.json')
  return { dir, issuer, ledgerIdentity, tokens, file, cfg: { authority: issuer.authority, ledgerIdentity } }
}

test('durable fence: restart never re-admits a stale generation; equal is admitted; the value only rises; token authentication comes first', () => {
  const f = fenceFixture(); DurableBrokerFence.initialize(f.file, f.cfg)
  assert.throws(() => DurableBrokerFence.initialize(f.file, f.cfg), /FENCE_ALREADY_INITIALIZED/, 'never overwrites a store')
  const a = new DurableBrokerFence(f.file, f.cfg)
  assert.equal(a.highest, 0); assert.deepEqual(a.admit(f.tokens[2]), { ok: true, generation: 2 }); assert.equal(a.highest, 2)
  const b = new DurableBrokerFence(f.file, f.cfg) // a restarted broker
  assert.equal(b.admit(f.tokens[1]).code, 'GENERATION.STALE', 'the restarted broker remembers the highest generation it served')
  assert.equal(b.admit(f.tokens[2]).ok, true, 'the current generation is admitted again'); assert.equal(b.admit(f.tokens[3]).ok, true); assert.equal(new DurableBrokerFence(f.file, f.cfg).highest, 3)
  assert.equal(b.admit(5).code, 'GENERATION.UNAUTHENTICATED', 'a bare number is never a generation'); assert.equal(b.admit(undefined).code, 'GENERATION.MISSING')
  const other = new GenerationIssuer({ keyId: 'another-issuer' }); assert.equal(b.admit(other.issue({ ledgerIdentity: f.ledgerIdentity, holder: 'x' })).code, 'GENERATION.WRONG_ISSUER'); assert.equal(b.admit(new GenerationIssuer().issue({ ledgerIdentity: f.ledgerIdentity, holder: 'x' })).code, 'GENERATION.SIGNATURE_INVALID', 'same key id, another key')
  assert.equal(b.admit(f.issuer.issue({ ledgerIdentity: 'another-ledger', holder: 'x' })).code, 'GENERATION.WRONG_LEDGER')
  assert.equal(readDurableFence(f.file, f.cfg).rows, 3, 'journal: the initial row plus one row per RAISE (2, 3), none for a repeat')
})

test('durable fence: two fences on ONE store never lower it (every admit re-reads under the lock); a held lock fails closed', () => {
  const f = fenceFixture(); DurableBrokerFence.initialize(f.file, f.cfg)
  const x = new DurableBrokerFence(f.file, f.cfg); const y = new DurableBrokerFence(f.file, f.cfg)
  assert.equal(x.admit(f.tokens[4]).ok, true)
  assert.equal(y.admit(f.tokens[3]).code, 'GENERATION.STALE', 'y has never served anything, yet the store it re-reads says 4')
  assert.equal(y.admit(f.tokens[5]).ok, true)
  assert.equal(x.admit(f.tokens[4]).code, 'GENERATION.STALE', 'x last wrote 4 itself; it re-reads 5 and refuses its own older generation')
  assert.equal(new DurableBrokerFence(f.file, f.cfg).highest, 5)
  // another live holder of the broker lock (here: this very process under another holder record): the admit refuses after the bounded wait, nothing is written
  writeFileSync(`${f.file}.lock`, JSON.stringify({ execution_id: 'another-broker-process', pid: process.pid, nonce: 'n', acquired_at: new Date().toISOString() }))
  const t0 = Date.now(); assert.equal(x.admit(f.tokens[6]).code, 'GENERATION.FENCE_BUSY'); assert.ok(Date.now() - t0 < 5_000); assert.equal(readDurableFence(f.file, f.cfg).highest, 5)
  rmSync(`${f.file}.lock`); assert.equal(x.admit(f.tokens[6]).ok, true)
  assert.ok(DURABLE_FENCE_LIMITS.lockAttempts * DURABLE_FENCE_LIMITS.lockWaitMs <= 1000, 'the wait is bounded')
})

test('L1 B1: the durable fence takes over the lock of a holder only when the system says ESRCH for its pid; EPERM, any other error and success keep the lock (the admit is refused, nothing is written)', () => {
  const f = fenceFixture(); DurableBrokerFence.initialize(f.file, f.cfg); const x = new DurableBrokerFence(f.file, f.cfg); const real = process.kill
  const holder = () => writeFileSync(`${f.file}.lock`, JSON.stringify({ execution_id: 'other-broker-process', pid: 4242424, nonce: 'n', acquired_at: new Date().toISOString() }))
  const answer = (err) => { process.kill = () => { if (err === null) return true; throw Object.assign(new Error(String(err)), { code: err }) } }
  try {
    for (const err of ['EPERM', 'EINVAL', 'EIO', 'ERR_OUT_OF_RANGE', null]) { holder(); answer(err); assert.equal(x.admit(f.tokens[1]).code, 'GENERATION.FENCE_BUSY', String(err)); assert.equal(readDurableFence(f.file, f.cfg).highest, 0, `${err}: nothing written`) }
    holder(); answer('ESRCH'); assert.equal(x.admit(f.tokens[1]).ok, true, 'ESRCH: the holder is proven gone'); assert.equal(readDurableFence(f.file, f.cfg).highest, 1)
  } finally { process.kill = real }
})

test('durable fence: foreign, uninitialized, corrupt and oversized stores refuse; never read as 0', () => {
  const f = fenceFixture()
  assert.equal(new DurableBrokerFence(f.file, f.cfg).admit(f.tokens[1]).code, 'GENERATION.FENCE_UNINITIALIZED')
  DurableBrokerFence.initialize(f.file, f.cfg); new DurableBrokerFence(f.file, f.cfg).admit(f.tokens[2])
  assert.equal(new DurableBrokerFence(f.file, { ...f.cfg, ledgerIdentity: 'another-ledger' }).admit(f.issuer.issue({ ledgerIdentity: 'another-ledger', holder: 'c' })).code, 'GENERATION.FENCE_FOREIGN_STATE', 'a store of another ledger')
  const other = new GenerationIssuer(); assert.equal(new DurableBrokerFence(f.file, { ...f.cfg, authority: other.authority }).admit(other.issue({ ledgerIdentity: f.ledgerIdentity, holder: 'c' })).code, 'GENERATION.FENCE_FOREIGN_STATE', 'a store of another issuer')
  assert.throws(() => new DurableBrokerFence('relative.json', f.cfg), /FENCE_FILE_REQUIRED/); assert.throws(() => new DurableBrokerFence(f.file, { ...f.cfg, ledgerIdentity: '' }), /LEDGER_IDENTITY_REQUIRED/)
  const state = readFileSync(f.file); const journal = readFileSync(`${f.file}.journal`)
  const corrupt = (mut, note) => { mut(); assert.equal(new DurableBrokerFence(f.file, f.cfg).admit(f.tokens[3]).code, 'GENERATION.FENCE_STATE_CORRUPT', note); writeFileSync(f.file, state); writeFileSync(`${f.file}.journal`, journal) }
  corrupt(() => writeFileSync(f.file, state.subarray(0, 20)), 'a truncated state file')
  corrupt(() => writeFileSync(`${f.file}.journal`, journal.toString().replace('"highest":2', '"highest":9')), 'an edited journal row breaks the chain')
  corrupt(() => writeFileSync(`${f.file}.journal`, journal.subarray(0, journal.length - 1)), 'a torn last journal row')
  corrupt(() => writeFileSync(f.file, `${state.toString().trimEnd()}${' '.repeat(DURABLE_FENCE_LIMITS.maxStateBytes)}`), 'an oversized state file')
  corrupt(() => rmSync(`${f.file}.journal`), 'a missing journal (never re-created silently)')
  corrupt(() => writeFileSync(f.file, JSON.stringify({ ...JSON.parse(state), highest: 7 })), 'a state that disagrees with its journal row')
  assert.equal(new DurableBrokerFence(f.file, f.cfg).admit(f.tokens[3]).ok, true, 'the restored fixture is usable again (control)')
})

test('durable fence: rollback of either half is refused; a fence object never accepts a value below one it served; the crash window rolls FORWARD only', () => {
  const f = fenceFixture(); DurableBrokerFence.initialize(f.file, f.cfg); const live = new DurableBrokerFence(f.file, f.cfg)
  live.admit(f.tokens[3]); const old = { s: readFileSync(f.file), j: readFileSync(`${f.file}.journal`) }
  live.admit(f.tokens[4]); live.admit(f.tokens[5]); const cur = { s: readFileSync(f.file), j: readFileSync(`${f.file}.journal`) }
  const put = (s, j) => { writeFileSync(f.file, s); writeFileSync(`${f.file}.journal`, j) }
  put(old.s, cur.j); assert.equal(new DurableBrokerFence(f.file, f.cfg).admit(f.tokens[4]).code, 'GENERATION.FENCE_ROLLBACK', 'an older STATE file put back (two raises behind its journal)')
  put(cur.s, old.j); assert.equal(new DurableBrokerFence(f.file, f.cfg).admit(f.tokens[4]).code, 'GENERATION.FENCE_ROLLBACK', 'an older JOURNAL put back (behind the state)')
  put(old.s, old.j); assert.equal(live.admit(f.tokens[4]).code, 'GENERATION.FENCE_ROLLBACK', 'a consistent older pair: the fence object that served 5 refuses it')
  // RESIDUAL (stated in broker-fence-store.mjs): a FRESH process cannot tell a consistent older pair from the current one; that is the broker account boundary, not code
  assert.equal(new DurableBrokerFence(f.file, f.cfg).highest, 3)
  put(cur.s, cur.j)
  // the crash window: the journal row for 6 was written and fsynced, the state replacement was not -> the next admit rolls the state FORWARD to 6
  const r = readDurableFence(f.file, f.cfg); const row = { seq: r.seq + 1, highest: 6, prev: r.chain, hash: sha256(`${r.chain}\n${r.seq + 1}\n6`) }
  appendFileSync(`${f.file}.journal`, `${JSON.stringify(row)}\n`)
  const after = new DurableBrokerFence(f.file, f.cfg); assert.equal(after.highest, 6, 'the interrupted raise counts'); assert.equal(after.admit(f.tokens[5]).code, 'GENERATION.STALE')
  assert.equal(JSON.parse(readFileSync(f.file, 'utf8')).highest, 6, 'the state file was rolled forward (never down)'); assert.equal(readDurableFence(f.file, f.cfg).rollForward, false)
})

test('durable fence: drop-in for the port fence (PortRuntime write ops) and BrokerFence keeps its in-memory contract', async () => {
  const f = fenceFixture(); DurableBrokerFence.initialize(f.file, f.cfg)
  const cdir = tmp('v3f-cont-'); const cid = containmentIdentity(cdir, { ledgerIdentity: f.ledgerIdentity, authority: 'a'.repeat(64) }); EmergencyContainment.initialize(cdir, cid)
  const containment = new EmergencyContainment({ file: path.join(cdir, 'kill-switch'), expected: cid })
  let sent = 0; const rt = () => new RegisterBoundPortRuntime('merger', { transport: async () => { sent += 1; return { status: 200, body: {} } }, gates: CLOSED, fence: new DurableBrokerFence(f.file, f.cfg), containment })
  assert.equal((await rt().call('merge_pull', {}, { credential: { scope: 'merge' }, generation: f.tokens[4] })).status, 200)
  await assert.rejects(() => rt().call('merge_pull', {}, { credential: { scope: 'merge' }, generation: f.tokens[3] }), (e) => e.code === 'GENERATION.STALE', 'a fresh port runtime (restart) refuses the older generation')
  assert.equal(sent, 1)
  const mem = new BrokerFence(null, { authority: f.issuer.authority, ledgerIdentity: f.ledgerIdentity }); assert.equal(mem.admit(f.tokens[2]).ok, true); assert.equal(mem.admit(f.tokens[1]).code, 'GENERATION.STALE')
})

// ---------------------------------------------------------------- 2. PROMPT ARTIFACT TRANSFER (R-C1)
const bigPrompt = (bytes) => { const unit = 'Prompt bytes: ünïcödé 漢字 → '; let s = ''; while (Buffer.byteLength(s) < bytes) s += unit; return s }
test('prompt artifact codec: bounded chunks, content address, single-use assembly; every defect has its own code and nothing is truncated', () => {
  const p = bigPrompt(200 * 1024); const s = splitPrompt(p); assert.equal(s.ok, true); assert.equal(s.bytes, Buffer.byteLength(p)); assert.equal(s.chunks.length, Math.ceil(s.bytes / PROMPT_ARTIFACT.chunkBytes))
  for (const c of s.chunks) assert.ok(Buffer.byteLength(JSON.stringify({ task_id: 't', execution_id: 'e', artifact_sha256: s.sha256, index: 999, total: 999, chunk_b64: c })) < 64 * 1024, 'every chunk call fits the 64 KB port bound')
  assert.equal(splitPrompt('x'.repeat(PROMPT_ARTIFACT.maxBytes + 1)).code, 'LIVE.PROMPT_TOO_LARGE', 'the hard cap refuses; it never truncates'); assert.equal(splitPrompt(42).code, 'LIVE.PROMPT_MALFORMED')
  const d = { sha256: s.sha256, bytes: s.bytes, chunks: s.chunks.length }; assert.ok(validArtifactDescriptor(d)); assert.ok(!validArtifactDescriptor({ ...d, chunks: d.chunks + 1 })); assert.ok(!validArtifactDescriptor({ ...d, bytes: 10 }))
  const put = (A, i, o = {}) => A.put({ task_id: 't1', execution_id: 'e1', artifact_sha256: s.sha256, index: i, total: s.chunks.length, chunk_b64: s.chunks[i], ...o })
  const A = new PromptArtifactAssembler(); for (let i = s.chunks.length - 1; i >= 0; i -= 1) assert.equal(put(A, i).ok, true, 'chunks may arrive in any order')
  assert.equal(put(A, 0).ok, true, 'an identical resend is idempotent'); assert.equal(put(A, 0, { chunk_b64: s.chunks[1] }).code, 'PROMPT_ARTIFACT.CHUNK_CONFLICT', 'different bytes never replace a chunk')
  const t = A.take('e1', d); assert.equal(t.ok, true); assert.equal(t.prompt, p); assert.equal(t.sha256, s.sha256)
  assert.equal(A.take('e1', d).code, 'PROMPT_ARTIFACT.UNKNOWN', 'single use')
  const B = new PromptArtifactAssembler(); for (let i = 1; i < s.chunks.length; i += 1) put(B, i); assert.equal(B.take('e1', d).code, 'PROMPT_ARTIFACT.INCOMPLETE')
  const C = new PromptArtifactAssembler(); for (let i = 0; i < s.chunks.length; i += 1) put(C, i); assert.equal(C.take('e2', d).code, 'PROMPT_ARTIFACT.UNKNOWN', 'bound to its execution')
  const D = new PromptArtifactAssembler(); const other = splitPrompt(p.replace(/漢/g, '字')); assert.equal(other.bytes, s.bytes); assert.notEqual(other.sha256, s.sha256); for (let i = 0; i < other.chunks.length; i += 1) D.put({ task_id: 't1', execution_id: 'e1', artifact_sha256: s.sha256, index: i, total: other.chunks.length, chunk_b64: other.chunks[i] })
  assert.equal(D.take('e1', { ...d, chunks: other.chunks.length, bytes: other.bytes }).code, 'PROMPT_ARTIFACT.DIGEST_MISMATCH', 'bytes that are not the addressed content')
  assert.equal(put(new PromptArtifactAssembler(), s.chunks.length).code, 'PROMPT_ARTIFACT.CHUNK_OUT_OF_RANGE'); assert.equal(put(new PromptArtifactAssembler(), 0, { chunk_b64: 'not base64!' }).code, 'PROMPT_ARTIFACT.MALFORMED')
  assert.equal(put(new PromptArtifactAssembler(), 0, { extra: 1 }).code, 'PROMPT_ARTIFACT.MALFORMED'); assert.equal(put(new PromptArtifactAssembler({ maxOpen: 0 }), 0).code, 'PROMPT_ARTIFACT.TOO_MANY_OPEN')
})

/** Inert session / review transports on the far side: a supervisor that assembles artifacts with the codec and reports what it RAN. `mode` injects supervisor defects. */
function supervisorTransport({ ran, mode = 'honest', chunkLog = [] }) {
  const A = new PromptArtifactAssembler()
  return async (op, args) => {
    if (op === 'put_prompt_chunk') { chunkLog.push(Buffer.byteLength(JSON.stringify(args))); const r = A.put(args); if (!r.ok) throw Object.assign(new Error(r.code), { code: r.code }); return { status: 200, body: { received: true, artifact_sha256: mode === 'bad_echo' ? '0'.repeat(64) : r.artifact_sha256, index: r.index } } }
    let prompt = args.prompt; if (args.prompt_artifact) { const t = A.take(args.execution_id, args.prompt_artifact); if (!t.ok) throw Object.assign(new Error(t.code), { code: t.code }); prompt = t.prompt }
    ran.push(prompt)
    const digest = mode === 'wrong_digest' ? 'f'.repeat(64) : sha256(Buffer.from(prompt, 'utf8'))
    return { status: 200, body: { unit_status: 'unit_limit', lines: [], exit: { code: 0 }, turns: 1, ...(mode === 'silent' ? {} : { prompt_sha256: digest }), session: { execution_id: args.execution_id, context_id: `ctx-${args.execution_id}`, fresh: true, readonly: args.readonly } } }
  }
}
function unitAdapters({ transports }) {
  const issuer = new GenerationIssuer(); const ledgerIdentity = 'ledger-unit'; const token = issuer.issue({ ledgerIdentity, holder: 'controller' })
  const cdir = tmp('v3f-cont-'); const cid = containmentIdentity(cdir, { ledgerIdentity, authority: 'a'.repeat(64) }); EmergencyContainment.initialize(cdir, cid)
  const containment = new EmergencyContainment({ file: path.join(cdir, 'kill-switch'), expected: cid }); const fence = new BrokerFence(null, { authority: issuer.authority, ledgerIdentity })
  const ports = Object.fromEntries(Object.keys(LIVE_PORTS).map((id) => [id, createInertTestPort(id, { transport: transports[id] ?? (async () => ({ status: 200, body: {} })), gates: CLOSED, fence, containment })]))
  const custody = new CredentialCustody({ record: PROVISIONING, needed: Object.keys(ROLE_ACCOUNTS) })
  return createLiveEngineAdapters({ ports, custody, generation: () => token, workerPin: WORKER_PIN, clock: () => 1, hostSampler: () => ({}), subscriptionStore: { load: () => ({}), save: () => {} }, contextPack: async () => '', notifier: { send: async () => ({}) } })
}
const unitArgs = (prompt, stage = 'implementing') => ({ task: { task_id: 'task-1' }, lease: { execution_id: `exec-${stage}` }, route: { model: 'm', effort: 'high' }, prompt, resume: false, readonly: stage !== 'implementing', limits: {}, stage })

test('live session adapter: a 200 KB prompt is transferred through the unit\'s OWN port in bounded chunks and runs only when the supervisor confirms its digest', async () => {
  const ran = []; const chunkLog = []; const reviewRan = []
  const A = unitAdapters({ transports: { session_execution: supervisorTransport({ ran, chunkLog }), review_execution: supervisorTransport({ ran: reviewRan }) } })
  const p = bigPrompt(200 * 1024)
  const r = await A.session.runUnit(unitArgs(p)); assert.equal(r.status, 'unit_limit', JSON.stringify(r)); assert.equal(ran.length, 1); assert.equal(ran[0], p, 'the supervisor ran exactly the prompt, byte for byte')
  assert.equal(chunkLog.length, Math.ceil(Buffer.byteLength(p) / PROMPT_ARTIFACT.chunkBytes)); assert.ok(chunkLog.every((n) => n < 64 * 1024))
  assert.deepEqual(A.trace().filter((c) => c.startsWith('session_execution.')).at(-1), 'session_execution.run_unit')
  const rv = await A.session.runUnit(unitArgs(p, 'independent_review')); assert.equal(rv.status, 'unit_limit'); assert.equal(reviewRan[0], p, 'a review prompt travels through the REVIEW port only')
  assert.ok(A.trace().includes('review_execution.put_prompt_chunk')); assert.equal(ran.length, 1, 'nothing of the review reached the implementing session port')
  const small = await A.session.runUnit(unitArgs('short prompt')); assert.equal(small.status, 'unit_limit'); assert.equal(ran.at(-1), 'short prompt', 'an inline prompt stays inline')
})

test('live session adapter: artifact refusal paths are unit failures with their own codes (never a truncation, never a pass)', async () => {
  const p = bigPrompt(120 * 1024)
  const run = async (mode, prompt = p) => { const ran = []; const A = unitAdapters({ transports: { session_execution: supervisorTransport({ ran, mode }) } }); return { r: await A.session.runUnit(unitArgs(prompt)), ran, A } }
  assert.equal((await run('wrong_digest')).r.code, 'LIVE.PROMPT_ARTIFACT_NOT_CONFIRMED', 'the supervisor ran something else')
  assert.equal((await run('silent')).r.code, 'LIVE.PROMPT_ARTIFACT_NOT_CONFIRMED', 'an artifact run must be confirmed')
  assert.equal((await run('bad_echo')).r.code, 'LIVE.PROMPT_ARTIFACT_ECHO_MISMATCH')
  assert.equal((await run('wrong_digest', 'inline')).r.code, 'LIVE.PROMPT_ARTIFACT_NOT_CONFIRMED', 'a reported digest of an inline prompt is checked too')
  assert.equal((await run('silent', 'inline')).r.status, 'unit_limit', 'an inline prompt without a reported digest keeps the earlier contract')
  const huge = await run('honest', 'x'.repeat(PROMPT_ARTIFACT.maxBytes + 1)); assert.equal(huge.r.code, 'LIVE.PROMPT_TOO_LARGE'); assert.equal(huge.ran.length, 0); assert.ok(!huge.A.trace().some((c) => c.includes('put_prompt_chunk')), 'over the hard cap nothing is sent')
  const failing = unitAdapters({ transports: { session_execution: async (op) => { if (op === 'put_prompt_chunk') throw Object.assign(new Error('x'), { code: 'X' }); return { status: 200, body: {} } } } })
  assert.equal((await failing.session.runUnit(unitArgs(p))).code, 'ADAPTER.TRANSPORT_FAILED', 'a failed chunk stops the unit before it runs')
  assert.equal((await unitAdapters({ transports: {} }).session.runUnit({ ...unitArgs(p), prompt: 7 })).code, 'LIVE.PROMPT_MALFORMED')
  for (const bad of [{ received: true, artifact_sha256: 'x', index: 0 }, { received: false, artifact_sha256: '0'.repeat(64), index: 0 }, { received: true, artifact_sha256: '0'.repeat(64), index: -1 }, { received: true, artifact_sha256: '0'.repeat(64), index: 0, extra: 1 }])
    assert.equal(validateResponse('session_execution', 'put_prompt_chunk', { status: 200, body: bad }).ok, false)
  assert.equal(validateResponse('session_execution', 'run_unit', { status: 200, body: { unit_status: 'unit_limit', lines: [], exit: { code: 0 }, turns: 1, prompt_sha256: 'nothex', session: { execution_id: 'e', context_id: 'c', fresh: true, readonly: false } } }).ok, false)
})

// the assembled LIVE engine (test support) with a context pack of multi-byte text: the composed session prompt is ~170 KB (the engine caps a composed prompt at 60,000 UTF-16 units, context-renewal.mjs)
async function inertAssembly(h, { contextPack, mode = 'honest', ran, chunkPorts }) {
  const ledgerId = h.ledger.meta('ledger_id'); const issuer = (h.generationIssuer ??= new GenerationIssuer())
  const x = await acquireFixtureExclusion(h.ledger, `dh3-fixture-${randomBytes(6).toString('hex')}`, { issuer }); assert.equal(x.ok, true, x.code)
  const cdir = tmp('v3f-cont-'); const cid = containmentIdentity(cdir, { ledgerIdentity: ledgerId, authority: 'a'.repeat(64) }); EmergencyContainment.initialize(cdir, cid)
  const containment = new EmergencyContainment({ file: path.join(cdir, 'kill-switch'), expected: cid }); const fence = new BrokerFence(null, { authority: issuer.authority, ledgerIdentity: ledgerId })
  const effectGate = createEffectGate({ containment, sealGate: new RestoreSealGate({ ledger: h.ledger, policy: h.policy, fetchSeal: async () => null, now: h.clock.now }), exclusion: () => x.exclusion, simulated: true })
  const env = createInertTestEnv({ register: CLOSED, makePort: (id, o) => createInertTestPort(id, { ...o, gates: CLOSED }), exclusionCheck: (ex) => { const d = describeExclusion(ex); return d.kind === 'os_fixture' && d.held ? { ok: true } : { ok: false, code: 'EXCLUSION.NOT_A_KERNEL_FIXTURE_LOCK' } } })
  const exec = process.execPath; const pin = { node_version: process.version, exec_path: exec, exec_sha256: sha256(readFileSync(exec)), exec_argv: [], env_allow: [], closure: { paths: ['orchestrator/live'], digest: (await import('../orchestrator/live/trusted-runtime.mjs')).closureDigest(V3, ['orchestrator/live']) } }
  const S = h.adapters; const L = h.ledger; const lease = (e) => L.liveLeaseOfExecution(e); const fresh = new Map(); const asm = new PromptArtifactAssembler({ maxOpen: 32 })
  const okb = (body) => ({ status: 200, body })
  const unit = async (args) => {
    let prompt = args.prompt; if (args.prompt_artifact) { const t = asm.take(args.execution_id, args.prompt_artifact); if (!t.ok) throw Object.assign(new Error(t.code), { code: t.code }); prompt = t.prompt }
    ran.push(Buffer.byteLength(prompt))
    const r = await S.session.runUnit({ task: L.getTask(args.task_id), lease: lease(args.execution_id), route: { model: args.model, effort: args.effort }, prompt, resume: args.resume, readonly: args.readonly, stage: args.stage })
    const first = !fresh.has(args.execution_id); if (first) fresh.set(args.execution_id, `ctx-${randomBytes(6).toString('hex')}`)
    return { unit_status: r.status, lines: r.lines ?? [], exit: { code: r.exit?.code ?? null }, turns: r.turns ?? 0, ...(r.work ? { work: r.work } : {}), ...(r.code ? { code: r.code } : {}), ...(r.fingerprint ? { fingerprint: String(r.fingerprint) } : {}),
      prompt_sha256: mode === 'wrong_digest' ? 'f'.repeat(64) : sha256(Buffer.from(prompt, 'utf8')), session: { execution_id: args.execution_id, context_id: fresh.get(args.execution_id), fresh: first, readonly: args.readonly === true } }
  }
  const chunk = (port) => async (a) => { chunkPorts.push(port); const r = asm.put(a); if (!r.ok) throw Object.assign(new Error(r.code), { code: r.code }); return { received: true, artifact_sha256: r.artifact_sha256, index: r.index } }
  const handlers = {
    session_execution: { run_unit: unit, session_notes: async () => ({ notes: await S.session.notes() }), put_prompt_chunk: chunk('session_execution') },
    review_execution: { run_review_unit: unit, terminate_review: async () => ({ verified: true }), put_prompt_chunk: chunk('review_execution') },
    worker_lifecycle: {
      ensure_worker: async (a) => ({ ok: (await S.worker.ensure(L.getTask(a.task_id))).ok === true }), worker_attestation: async () => ({ attestation: { ...WORKER_PIN, vm_instance_id: 'vm-instance-0001', attested_at: h.clock.now() } }),
      worker_liveness: async () => S.worker.liveness(),
      terminate_session: async (a) => { const r = await S.worker.terminateSession(lease(a.execution_id) ?? { execution_id: a.execution_id }); return { verified: r.verified === true, ...(r.verified ? { job_result: jobProof(`dh3-exec-${a.execution_id}`) } : {}) } },
      cleanup_guest: async () => ({ verified: (await S.worker.cleanupGuest()).verified === true }), verify_no_worker_processes: async () => ({ verified: (await S.worker.verifyNoWorkerProcesses()).verified === true }),
      stop_worker: async () => ({ verified: (await S.worker.stopWorker()).verified === true, job_result: jobProof('dh3-worker-vm') }),
      verify_golden: async () => ({ read_only: true, sha256: '5'.repeat(64), sealed_sha256: '5'.repeat(64) }), rebuild_golden_candidate: async () => ({ ok: false, candidate_sha256: null, inputs_verified: false }), reprovision_overlay: async () => ({ ok: true }),
    },
    worker_git: {
      prepare_worktree: async (a) => simPrepareWorktree({ adapters: S, ledger: L, worldDir: h.dirs.world }, a), // Gamma recovery continuity: a checkpoint reference is restored in place (tests/support)
      worktree_state: async (a) => ({ state: await S.git.worktreeState(L.getTask(a.task_id)) }), worker_head: async (a) => ({ head_sha: (await S.git.workerHead(L.getTask(a.task_id))).head_sha }),
      capture_snapshot: async (a) => ({ files: (await S.git.captureSnapshot(L.getTask(a.task_id))).map((f) => ({ path: f.path, mode: f.mode, content_b64: Buffer.from(f.content).toString('base64') })) }),
      derive_candidate: async (a) => S.git.deriveCandidate(L.getTask(a.task_id)), tree_digest_after_review: async (a) => ({ tree_digest: await S.git.treeDigestAfterReview(L.getTask(a.task_id)) }),
    },
    worker_tests: { run_tests: async (a) => { const r = await S.tests.run({ task: L.getTask(a.task_id) }); return { passed: r.passed, results: r.results, fingerprint: r.fingerprint ?? null, summary: r.summary ?? '' } }, verify_tests_stopped: async () => ({ verified: true }), test_units: async () => ({ units: ['unit-a', 'unit-b'] }), run_test_unit: async () => ({ status: 0, counts: { tests: 2, pass: 2, fail: 0 } }) },
    owner_notifier: { send_notice: async () => ({ delivered: true }) },
  }
  const transports = Object.fromEntries(Object.keys(LIVE_PORTS).map((id) => [id, async (op, args) => { const fn = handlers[id]?.[op]; return okb(fn ? await fn(args) : {}) }]))
  const all = { mode: 'live', ledgerFile: h.ledger.file, exclusion: x.exclusion, runtime: pin, effectGate, transports, fence, containment, provisioning: PROVISIONING, workerPin: WORKER_PIN,
    services: { hostSampler: () => S.resources.sample(), subscriptionStore: { load: () => S.subscription.load(), save: (g) => S.subscription.save(g) }, contextPack, issuer: S.issuer, clock: h.clock.now } }
  return assembleInert(all, env)
}
async function drive(h, engine, { rounds = 80, bounded = false } = {}) {
  for (let i = 0; i < rounds; i += 1) { const last = await engine.runUntilIdle({ maxTicks: 400 }); if (!last.next_wakeup) return last; h.clock.advance(Math.max(1000, last.next_wakeup - h.clock.now() + 1)) }
  if (!bounded) throw new Error('drive: still waking')
}
const PACK = `${'漢'.repeat(55_000)}` // 165,000 bytes of UTF-8 in 55,000 UTF-16 units

test('ENGINE level (inert assembly): composed session prompts over 48 KB run end to end through artifact transfer on both session ports, to a verified handoff', { skip: !supported }, async () => {
  const h = createHarness({ root: tmp() }); const ran = []; const chunkPorts = []
  try {
    const r = await inertAssembly(h, { contextPack: async () => PACK, ran, chunkPorts }); assert.equal(r.ok, true, JSON.stringify(r.problems))
    const engine = new InertAssemblyEngine({ ledger: h.ledger, policy: h.policy, adapters: r.assembly.adapters, rng: () => 0.5, snapshotRoot: h.dirs.snapshots, mode: 'live' }); h.engine = engine
    const id = h.submit(); await drive(h, engine)
    assert.equal(h.ledger.getTask(id).handoff_ready, 1, `state ${h.ledger.getTask(id).state}`)
    assert.ok(ran.some((b) => b > 160 * 1024), `a composed prompt over 160 KB ran (max ${Math.max(...ran)} bytes)`)
    assert.ok(chunkPorts.includes('session_execution') && chunkPorts.includes('review_execution'), 'implementing and review prompts each travelled through their own port')
    assert.throws(() => new Engine({ ledger: h.ledger, policy: h.policy, adapters: r.assembly.adapters, mode: 'live', snapshotRoot: h.dirs.snapshots }), /LIVE_EXECUTION_DISABLED:ACTIVATION\.GATES_OPEN:17/, 'the production engine still refuses (INT-03)')
  } finally { h.close() }
})

test('ENGINE level (inert assembly): a supervisor that ran something other than the transferred prompt never reaches handoff; the refusal is recorded with its own code', { skip: !supported }, async () => {
  const h = createHarness({ root: tmp() }); const ran = []; const chunkPorts = []
  try {
    const r = await inertAssembly(h, { contextPack: async () => PACK, mode: 'wrong_digest', ran, chunkPorts }); assert.equal(r.ok, true)
    const engine = new InertAssemblyEngine({ ledger: h.ledger, policy: h.policy, adapters: r.assembly.adapters, rng: () => 0.5, snapshotRoot: h.dirs.snapshots, mode: 'live' }); h.engine = engine
    const id = h.submit(); await drive(h, engine, { rounds: 30, bounded: true })
    assert.equal(h.ledger.getTask(id).handoff_ready, 0)
    assert.ok(h.ledger.db.prepare("SELECT COUNT(*) c FROM recovery_history WHERE task_id=? AND detail_json LIKE '%LIVE.PROMPT_ARTIFACT_NOT_CONFIRMED%'").get(id).c > 0, 'recorded with its own code')
  } finally { h.close() }
})

// ---------------------------------------------------------------- 3. MAINTENANCE / SHUTDOWN TRANSPORT (R-C2)
test('maintenance transport: drives the EXISTING persisted maintenance scheduler; single-flight; stopped after a shutdown request; sanitized job names', async () => {
  const h = createHarness({ root: tmp() })
  try {
    const jobs = standardJobs({ ledger: h.ledger, adapters: h.adapters }).filter((j) => ['ledger_integrity', 'wal_checkpoint'].includes(j.name))
    const m = new Maintenance({ ledger: h.ledger, jobs }); const hd = maintenanceShutdownHandlers({ maintenance: m, driver: { shutdown: async () => ({ stopped: true, exclusion_retained: false, hung_after_grace: [] }) } })
    const r = await hd.maintenance_tick({}); assert.equal(r.status, 200); assert.equal(r.body.ran, true); assert.deepEqual([...r.body.jobs].sort(), ['ledger_integrity', 'wal_checkpoint'])
    assert.ok(validateResponse('maintenance_shutdown', 'maintenance_tick', r).ok, 'the answer satisfies the live schema')
    assert.equal(h.ledger.db.prepare("SELECT last_outcome FROM maintenance_jobs WHERE job='wal_checkpoint'").get().last_outcome, 'ok', 'recorded on the persisted maintenance row (budgets / circuits unchanged)')
    assert.deepEqual((await hd.maintenance_tick({})).body, { ran: true, jobs: [] }, 'nothing due: an empty pass (the persisted schedule decides)')
    await assert.rejects(() => hd.maintenance_tick({ force: true }), /MAINTENANCE.BAD_ARGUMENTS/)
    // the FIRST pass hangs until released; any later pass would answer at once (so a missing single-flight guard fails this test instead of hanging it)
    let release; let passes = 0
    const slow = maintenanceShutdownHandlers({ maintenance: { tick: () => { passes += 1; return passes === 1 ? new Promise((res) => { release = () => res({ ran: [{ job: 'observe' }, { job: 'Not A Job!' }] }) }) : Promise.resolve({ ran: [{ job: 'second_pass' }] }) } }, driver: { shutdown: async () => ({ stopped: true, exclusion_retained: false }) } })
    const first = slow.maintenance_tick({}); assert.deepEqual((await slow.maintenance_tick({})).body, { ran: false, jobs: [] }, 'a pass that has not returned is never started beside itself')
    release(); assert.deepEqual((await first).body, { ran: true, jobs: ['observe'] }, 'only well-formed job names are reported')
    assert.equal((await slow.shutdown({ reason: 'OWNER_STOP' })).body.verified, true); assert.deepEqual((await slow.maintenance_tick({})).body, { ran: false, jobs: [] }, 'no pass starts after a stop request')
  } finally { h.close() }
})

test('shutdown transport: verified only when stopped AND exclusion released; a retained exclusion is not verified and is re-evaluated idempotently; a failing driver is not verified', async () => {
  const answers = [{ stopped: true, hung_after_grace: ['engine'], exclusion_retained: true }, { already: true, exclusion_retained: true, hung_after_grace: ['engine'] }, { already: true, exclusion_retained: false }]; let calls = 0
  const hd = maintenanceShutdownHandlers({ maintenance: { tick: async () => ({ ran: [] }) }, driver: { shutdown: async () => answers[Math.min(calls++, answers.length - 1)] } })
  assert.deepEqual((await hd.shutdown({})).body, { verified: false }, 'hung work: the exclusion is retained (fail closed), so the stop is not verified')
  assert.deepEqual((await hd.shutdown({ reason: 'OWNER_STOP' })).body, { verified: false }); assert.deepEqual((await hd.shutdown({})).body, { verified: true }, 'once the last call returned, the driver released the exclusion')
  assert.equal(calls, 3, 'each request re-asks the driver (idempotent; the first stop is never started twice)')
  await assert.rejects(() => hd.shutdown({ reason: 'bad reason' }), /BAD_ARGUMENTS/); await assert.rejects(() => hd.shutdown({ other: 1 }), /BAD_ARGUMENTS/)
  const broken = maintenanceShutdownHandlers({ maintenance: { tick: async () => ({ ran: [] }) }, driver: { shutdown: async () => { throw new Error('driver failed') } } })
  assert.deepEqual((await broken.shutdown({})).body, { verified: false }); assert.deepEqual((await broken.shutdown({})).body, { verified: false })
  assert.throws(() => maintenanceShutdownHandlers({ maintenance: null, driver: { shutdown() {} } }), /MAINTENANCE.NOT_CONFIGURED/); assert.throws(() => maintenanceShutdownHandlers({ maintenance: { tick() {} } }), /DRIVER_NOT_CONFIGURED/)
})

test('maintenance transport requires the REAL-port admission: a direct call, a forged admission and a test-register port are all refused; the real register never reaches it', async () => {
  let ticks = 0; let stops = 0
  const t = createMaintenanceShutdownTransport({ maintenance: { tick: async () => { ticks += 1; return { ran: [] } } }, driver: { shutdown: async () => { stops += 1; return { stopped: true, exclusion_retained: false } } } })
  await assert.rejects(() => t('maintenance_tick', {}), /REAL_PORT_ADMISSION_REQUIRED/); await assert.rejects(() => t('shutdown', {}, { admission: { kind: 'real_port_admission' } }), /REAL_PORT_ADMISSION_REQUIRED/)
  await assert.rejects(() => t('format_disk', {}), /OPERATION_UNKNOWN/)
  const issuer = new GenerationIssuer(); const token = issuer.issue({ ledgerIdentity: 'l', holder: 'c' })
  const cdir = tmp('v3f-cont-'); const cid = containmentIdentity(cdir, { ledgerIdentity: 'l', authority: 'a'.repeat(64) }); EmergencyContainment.initialize(cdir, cid); const containment = new EmergencyContainment({ file: path.join(cdir, 'kill-switch'), expected: cid })
  const testPort = new RegisterBoundPortRuntime('maintenance_shutdown', { transport: t, gates: CLOSED, fence: new BrokerFence(null, { authority: issuer.authority, ledgerIdentity: 'l' }), containment })
  await assert.rejects(() => testPort.call('maintenance_tick', {}, { credential: { scope: 'controller' }, generation: token }), (e) => e.code === 'ADAPTER.TRANSPORT_FAILED', 'test authority cannot drive the reviewed transport')
  await assert.rejects(() => createLivePort('maintenance_shutdown', { transport: t }).call('shutdown', {}, { credential: { scope: 'controller' }, generation: token }), (e) => e.code === 'ADAPTER.INACTIVE')
  assert.equal(ticks + stops, 0, 'the maintenance scheduler and the driver were never reached')
})

test('engine adapters: maintenance tick / shutdown and worker reprovision_overlay map onto their ports with schema-checked answers', async () => {
  const hd = maintenanceShutdownHandlers({ maintenance: { tick: async () => ({ ran: [{ job: 'observe' }] }) }, driver: { shutdown: async () => ({ stopped: true, exclusion_retained: false }) } })
  const seen = []
  const A = unitAdapters({ transports: {
    maintenance_shutdown: async (op, args) => hd[op](args), // the handlers behind an INERT test port (the reviewed transport itself refuses test authority, see above)
    worker_lifecycle: async (op, args) => { seen.push([op, args]); if (op !== 'reprovision_overlay') return { status: 200, body: {} }; return { status: 200, body: args.task_id === 'bad-body' ? { ok: true, extra: 1 } : args.task_id === 'refuse' ? { ok: false, code: 'GOLDEN.OVERLAY_BUSY' } : { ok: true } } },
  } })
  assert.deepEqual(await A.maintenance.tick(), { ok: true, ran: true, jobs: ['observe'] }); assert.deepEqual(await A.maintenance.shutdown({ reason: 'OWNER_STOP' }), { verified: true })
  const G = '5'.repeat(64)
  assert.deepEqual(await A.worker.reprovisionOverlay({ taskId: 'task-1', golden_sha256: G }), { ok: true }); assert.deepEqual(seen.at(-1), ['reprovision_overlay', { task_id: 'task-1', golden_sha256: G }])
  assert.deepEqual(await A.worker.reprovisionOverlay({ taskId: 'refuse', golden_sha256: G }), { ok: false, code: 'GOLDEN.OVERLAY_BUSY' })
  assert.deepEqual(await A.worker.reprovisionOverlay({ taskId: 'bad-body', golden_sha256: G }), { ok: false, code: 'LIVE.RESPONSE_SCHEMA:worker_lifecycle.reprovision_overlay' })
  const n = seen.length; assert.deepEqual(await A.worker.reprovisionOverlay({ taskId: 'task-1', golden_sha256: 'nope' }), { ok: false, code: 'LIVE.GOLDEN_DIGEST_MALFORMED' }); assert.equal(seen.length, n, 'a malformed golden digest is never sent')
  assert.equal(LIVE_PORTS.worker_lifecycle.ops.reprovision_overlay.effect, 'write'); assert.equal(LIVE_PORTS.session_execution.ops.put_prompt_chunk.effect, 'write'); assert.equal(LIVE_PORTS.review_execution.ops.put_prompt_chunk.effect, 'write')
  assert.equal(existsSync(path.join(V3, 'orchestrator/live/prompt-artifact.mjs')), true)
  for (const f of ['prompt-artifact.mjs', 'engine-adapters.mjs', 'live-schemas.mjs']) assert.doesNotMatch(readFileSync(path.join(V3, 'orchestrator/live', f), 'utf8'), /from '(node:)?(fs|fs\/promises|http|https|net|tls|child_process)'/, `${f} stays I/O-free`)
})

test('durable fence: the broker lock takeover is STRICT — a dead holder behind a leftover takeover mutex is not broken; the admit refuses with the lock code surfaced and nothing is written', () => {
  const f = fenceFixture(); DurableBrokerFence.initialize(f.file, f.cfg)
  const x = new DurableBrokerFence(f.file, f.cfg); assert.equal(x.admit(f.tokens[2]).ok, true)
  writeFileSync(`${f.file}.lock`, JSON.stringify({ execution_id: 'broker-fence', pid: 999999, nonce: 'deadnonce', acquired_at: new Date().toISOString() })); writeFileSync(`${f.file}.lock.takeover`, '{"pid":999999,"nonce":"m"}')
  const t0 = Date.now(); const r = x.admit(f.tokens[3]); assert.equal(r.code, 'GENERATION.FENCE_BUSY'); assert.equal(r.lock_code, 'LOCK.TAKEOVER_BUSY'); assert.ok(Date.now() - t0 < 5_000)
  assert.equal(readDurableFence(f.file, f.cfg).highest, 2, 'nothing was written'); assert.ok(existsSync(`${f.file}.lock.takeover`))
  rmSync(`${f.file}.lock.takeover`); assert.equal(x.admit(f.tokens[3]).ok, true, 'after the operator removed the leftover the dead holder is taken over'); assert.equal(existsSync(`${f.file}.lock`), false, 'released with the acquire nonce')
})
