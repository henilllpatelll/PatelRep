// V3 update B, part 5 — transports/reader/reader-entry.mjs (the reader service's live entry) and reader-main.mjs: the strict configuration, the fixed refusal order with ONE code per stage, the state made once by `init`
// and never made by `serve`, the custody rule of the signing key, observe_main ANSWERED and signed by the reader's own key, and the policy's expiry on both surfaces.
// Synthetic signed policies, a stub of the native pipe helper and a GitHub double only: no account, credential, pipe helper binary, network or installed root is involved, and no gate is closed by this file.
// The scenarios that serve run in a CHILD process of this very file (argv[2] === 'v3z-child') with a minimal environment: the signed runtime pin names exactly that process, so the real runtime validation runs unchanged.
import { OPEN } from './support/open-admission.mjs'
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { generateKeyPairSync, randomBytes, sign } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import { SYSTEM_SID } from '../infra/accounts.mjs'
import { acquireLock, releaseLock } from '../lib/atomic.mjs'
import { runAcceptance } from '../ops/acceptance/acceptance-client.mjs'
import { verifyRemoteObservation } from '../orchestrator/delivery/observation.mjs'
import { CheckpointStore, accountKeyHandle } from '../orchestrator/issuer/checkpoint-signer.mjs'
import { deactivationMarker, privatePath } from '../orchestrator/issuer/key-custody.mjs'
import { createReaderGitFacts } from '../orchestrator/reader/reader-facts.mjs'
import { RevocationWitness } from '../orchestrator/restore/witness.mjs'
import { grantMessage } from '../transports/acceptance-scope.mjs'
import { readAcceptanceRows } from '../transports/acceptance-service.mjs'
import { FRAME_VERSION, FrameDecoder, MAX_REQUEST_FRAME_BYTES, MAX_RESPONSE_FRAME_BYTES, encodeFrame } from '../transports/frame.mjs'
import { createPipeConnector, serverIdentityOf } from '../transports/pipe-helper.mjs'
import { assembleReader } from '../transports/reader/reader-assembly.mjs'
import { exportEvidence, initReader, measureReader, readerConfigProblem, readerKeyDir, readerPaths, runReader, startReader, unreadableLedger, verifyReaderRoot } from '../transports/reader/reader-entry.mjs'
import { loadPolicyForRoles } from '../transports/service-common.mjs'
import { prepareAcceptanceGrant } from './support/acceptance-grant.mjs'
import { ADM, BASE, CONFIG, KEY_ID, MAIN, REPO, RUN, URLS, ace, fakeCollect, github, pfDir, readerFixture } from './support/reader-fixture.mjs'
import { M1_ACCOUNTS, M1_ROLE_NAMES, sid } from './support/signed-policy.mjs'

const V3 = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const CHILD = process.argv[2] === 'v3z-child'
const dirs = []; const cleanup = () => { for (const d of dirs) try { rmSync(d, { recursive: true, force: true }) } catch { /* best effort */ } }
if (CHILD) process.on('exit', cleanup); else after(cleanup)
const tmpdir = () => { const d = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'v3z-rd-'))); dirs.push(d); return d }
const read = (f) => JSON.parse(readFileSync(f, 'utf8'))
const fixture = (o) => readerFixture(tmpdir(), o)
const start = (f, o = {}) => startReader({ config: o.config ?? { ...f.config }, trustRoot: o.trustRoot ?? f.trustRoot, deps: { ...f.deps, ...o.deps } })
const initIt = (f, o = {}) => initReader({ config: { ...f.config }, trustRoot: o.trustRoot ?? f.trustRoot, deps: { ...f.deps, ...o.deps } })
const authority = (f) => loadPolicyForRoles({ config: f.config, trustRoot: f.trustRoot, P: f.P, roles: ['delivery_verifier'] }).authority
const call = (op, args = {}) => ({ port: 'acceptance_reader', op, args })
/** one owner-signed grant, run by the real acceptance client against the reader's acceptance surface */
const grantFor = (f, gate, calls) => { const g = prepareAcceptanceGrant({ gate, calls, baseline: BASE, authority: authority(f), notBefore: Date.now() - 60_000, notAfter: Date.now() + 600_000 }); return { grant: g, signature: { alg: 'ed25519', key_id: f.signed.trustRoot.key_id, value: sign(null, grantMessage(g), f.signed.root.privateKey).toString('base64') } } }
async function accept(f, envelope, calls, handle = `${f.RD}-acceptance`) {
  const conn = createPipeConnector({ authority: authority(f), launcher: process.execPath, timeoutMs: 5000 })
  const r = await runAcceptance({ envelope, calls, connect: (e, o) => { const x = conn.connect(e, o); x.on('error', () => {}); return x }, identityOf: serverIdentityOf, endpoint: f.deps.endpointFor(handle), expectedSid: RUN, timeoutMs: 20_000 })
  return { complete: r.record.complete, sid: r.record.service?.measured_sid ?? null, calls: r.record.calls.map((c) => [c.op, c.outcome, c.code ?? null]), bodies: r.bodies }
}
/** one controller request on the controller-facing endpoint */
const ask = (f, req) => new Promise((resolve) => { const sock = createPipeConnector({ authority: authority(f), launcher: process.execPath, timeoutMs: 5000 }).connect(f.deps.endpointFor(f.RD), { expectedSid: RUN }); const dec = new FrameDecoder(MAX_RESPONSE_FRAME_BYTES); sock.on('error', () => resolve(null))
  sock.on('connect', () => sock.write(encodeFrame({ v: FRAME_VERSION, type: 'request', id: randomBytes(16).toString('hex'), role: 'delivery_verifier', args: {}, deadline_at: Number.MAX_SAFE_INTEGER, ...req }, MAX_REQUEST_FRAME_BYTES))); sock.on('data', (d) => { for (const x of dec.push(d)) { resolve(x); sock.destroy() } }); setTimeout(() => resolve('TIMEOUT'), 15_000).unref() })

if (!CHILD)
  test('reader config: exactly the schema; a test option, an unknown or path-choosing key, a missing or ill-typed value each refuse with their own code', () => {
  const base = { ...CONFIG, root: 'C:\\Users\\dh3-reader\\AppData\\Local\\PatelRep\\dh3', policy_pin: 'a'.repeat(64) }; const p = (over) => readerConfigProblem({ ...base, ...over }, { platform: 'win32' })
  assert.equal(p({}), null); assert.equal(p({ acceptance_baseline: BASE, measure_closure_paths: ['orchestrator'], policy_bootstrap: { revision: 'b'.repeat(64), sequence: 1 } }), null)
  for (const k of ['allow_test_keys', 'launcher', 'runtime_endpoints', 'clock']) assert.equal(p({ [k]: 1 }), `SERVICE.CONFIG_TEST_OPTION:${k}`, k)
  for (const k of ['key_dir', 'state_dir', 'app_key_file', 'repository', 'trust_root', 'account', 'ledger', 'worker_id', 'acceptance']) assert.equal(p({ [k]: 1 }), `SERVICE.CONFIG_UNKNOWN_KEY:${k}`, k)
  for (const k of ['app_id', 'installation_id', 'policy_pin', 'production_urls', 'root', 'schema', 'version']) { const { [k]: _gone, ...rest } = base; assert.equal(readerConfigProblem(rest, { platform: 'win32' }), `SERVICE.CONFIG_MISSING:${k}`, k) }
  const bad = (over, k) => assert.equal(p(over), `SERVICE.CONFIG_INVALID:${k}`, JSON.stringify(over))
  for (const v of [0, -1, 1.5, '123', null]) { bad({ app_id: v }, 'app_id'); bad({ installation_id: v }, 'installation_id') }
  for (const v of [null, {}, { api: URLS.api, ready: URLS.ready }, { ...URLS, extra: URLS.api }, { ...URLS, web: 'http://web.example.test/' }, { ...URLS, web: 'https://user@web.example.test/' }, { ...URLS, web: 'https://:pw@web.example.test/' }, { ...URLS, web: 'x' }, { ...URLS, web: 7 }, { ...URLS, web: `https://x.test/${'a'.repeat(300)}` }]) bad({ production_urls: v }, 'production_urls')
  for (const v of ['main', 'A'.repeat(40), 'a'.repeat(39), null, `${BASE}\n`]) bad({ acceptance_baseline: v }, 'acceptance_baseline')
  bad({ schema: 'patelrep.developer-harness-v3.supervisor-service' }, 'schema'); bad({ policy_pin: 'main' }, 'policy_pin'); bad({ root: 'C:\\x' }, 'root')
  const P = readerPaths(base.root, 'win32'); for (const x of [P.policy, P.policyState, P.status, P.measure, P.appKey, P.stateDir, ...Object.values(P.state)]) assert.ok(x.startsWith(`${base.root}\\service\\`), x)
  for (const x of Object.values(P.state)) assert.ok(x.startsWith(`${P.stateDir}\\`), x); assert.equal(readerKeyDir('C:\\Program Files', 'win32'), 'C:\\Program Files\\PatelRep\\dh3-keys\\dh3-reader')
})

if (!CHILD)
  test('reader root gate: only dh3-reader of this machine, on its own protected root; the state folder and the App key are held to the same rule', () => {
  const tmp = tmpdir(); const root = path.join(tmp, 'AppData', 'Local', 'PatelRep', 'dh3'); const P = readerPaths(root); mkdirSync(P.stateDir, { recursive: true }); writeFileSync(P.appKey, 'k')
  const gate = (o = {}) => verifyReaderRoot({ ...CONFIG, root, policy_pin: 'a'.repeat(64) }, { collect: fakeCollect(tmp, o) })
  assert.equal(gate(), null)
  for (const name of ['TESTPC\\dh3-worker', 'TESTPC\\dh3-controller', 'OTHER\\dh3-reader', 'dh3-reader']) assert.equal(gate({ who: { sid: RUN, name, machine: 'TESTPC' } }), 'SERVICE.NOT_THE_ACCOUNT_OF_THIS_ROLE', name)
  for (const who of [null, { sid: sid(9), name: 'TESTPC\\dh3-reader', machine: 'TESTPC' }, { sid: RUN, name: 'TESTPC\\dh3-reader', machine: '' }]) assert.equal(gate({ who }), 'SERVICE.ACCOUNT_UNKNOWN')
  assert.equal(verifyReaderRoot({ ...CONFIG, root, policy_pin: 'a'.repeat(64) }, { collect: { ...fakeCollect(tmp), who: () => { throw new Error('x') } } }), 'SERVICE.ACCOUNT_UNKNOWN')
  assert.equal(gate({ running: { sid: RUN, profile_path: path.join(tmp, 'other') } }), 'SERVICE.ROOT_NOT_PROFILE_ROOT')
  for (const x of [P.dir, P.stateDir, P.appKey]) { assert.equal(gate({ pathAces: (p) => (p === x ? [ace(RUN), ace(SYSTEM_SID), ace(sid(9))] : undefined) }), 'SERVICE.ROOT_GRANTS_OTHER_PRINCIPAL', x); assert.equal(gate({ badChain: (p) => p === x }), 'SERVICE.ROOT_UNSAFE:ROOT.PATH_THROUGH_REPARSE_POINT', x) }
})

if (!CHILD)
  test('the ledger this reader does not have: every kind of use throws LEDGER.NOT_READABLE, also after a failed one', () => {
  const L = unreadableLedger(); const no = (f) => assert.throws(f, (e) => e.code === 'LEDGER.NOT_READABLE')
  for (const f of [() => L.db, () => L.getTask('t'), () => L.meta, () => 'db' in L, () => { L.x = 1 }, () => Object.keys(L), () => { delete L.db }, () => Object.defineProperty(L, 'x', { value: 1 }), () => ({ ...L }), () => L[Symbol.toPrimitive], () => L.db]) no(f)
})

const SCENARIOS = {}
SCENARIOS.order = async () => {
  // start: the refusal ORDER, one fixed code per stage, nothing made by a refused start, the stored revision only after serving
  const f = fixture({ init: false }); const { P } = f; const code = async (o) => { const r = await start(f, o); assert.equal(r.ok, false, JSON.stringify(r)); assert.equal(existsSync(P.policyState), false, 'a refused start never advances the stored revision'); return r.code }
  const status = () => read(P.status); const key = privatePath(f.keyDir, KEY_ID); const keyText = readFileSync(key)
  assert.equal(await code({ config: { ...f.config, state_dir: 'x' } }), 'SERVICE.CONFIG_UNKNOWN_KEY:state_dir'); assert.equal(await code({ deps: { trustRoot: 1 } }), 'SERVICE.DEPS_UNKNOWN')
  assert.equal(await code({ deps: { collect: fakeCollect(f.tmp, { who: { sid: RUN, name: 'TESTPC\\dh3-worker', machine: 'TESTPC' } }) } }), 'SERVICE.NOT_THE_ACCOUNT_OF_THIS_ROLE'); assert.equal(existsSync(P.status), false, 'another account writes nothing, the status file included')
  // every later stage is ALSO broken from here (a dirty environment, no state, no key): the earliest stage must win
  process.env.NODE_OPTIONS = '--no-warnings'; rmSync(key)
  assert.equal(await code({ trustRoot: {} }), 'SERVICE.TRUST_ROOT_REFUSED'); assert.deepEqual([status().schema, status().state, status().code], ['patelrep.developer-harness-v3.reader-status', 'refused', 'SERVICE.TRUST_ROOT_REFUSED'])
  assert.equal(await code({ config: { ...f.config, policy_pin: 'f'.repeat(64) } }), 'SERVICE.POLICY_PIN_MISMATCH')
  assert.equal(await code({}), 'SERVICE.RUNTIME_REFUSED:RUNTIME.ENV_REFUSED'); assert.deepEqual(initIt(f), { ok: false, code: 'SERVICE.RUNTIME_REFUSED:RUNTIME.ENV_REFUSED' }); delete process.env.NODE_OPTIONS
  assert.equal(await code({}), 'SERVICE.READER_NOT_INITIALIZED:checkpoints'); assert.equal(existsSync(P.stateDir), false, 'serve never makes the state')
  assert.equal(initIt(f).ok, true)
  // each lost state file refuses and is NOT made again: an empty acceptance store would make a used grant usable again
  for (const [name, file] of Object.entries(P.state)) { const b = readFileSync(file); rmSync(file); assert.equal(await code({}), `SERVICE.READER_NOT_INITIALIZED:${name}`); assert.equal(existsSync(file), false, `${name} is not made by serve`); mkdirSync(file); assert.equal(await code({}), `SERVICE.READER_NOT_INITIALIZED:${name}`, 'a folder is not the file'); rmSync(file, { recursive: true }); writeFileSync(file, b) }
  const swap = async (file, make, expected) => { const b = readFileSync(file); rmSync(file); make(); assert.equal(await code({}), expected); rmSync(file); writeFileSync(file, b) }
  await swap(P.state.checkpoints, () => CheckpointStore.initialize(P.stateDir, { ledgerIdentity: 'another-ledger' }), 'SERVICE.CHECKPOINTS_REFUSED:WITNESS.LEDGER_IDENTITY_CHANGED')
  await swap(P.state.checkpoints, () => writeFileSync(P.state.checkpoints, '{}'), 'SERVICE.CHECKPOINTS_REFUSED:WITNESS.CHECKPOINT_STORE_UNREADABLE')
  await swap(P.state.witness, () => RevocationWitness.initialize(P.state.witness, { ledgerIdentity: 'another-ledger', revocationKeys: authority(f).revocationKeys }), 'SERVICE.WITNESS_REFUSED:REVOCATION.WITNESS_WRONG_LEDGER')
  // the signing key directory: the custody rule is read again at every start, then the key itself
  const kd = (o) => code({ deps: { collect: fakeCollect(f.tmp, o) } }); const up = path.dirname(f.keyDir); const item = (p, aces, owner = ADM) => ({ path: p, reparse: false, owner, aces }); const chain = (first, second = [ace(ADM)]) => ({ user_sid: RUN, items: [first, item(up, second), item(path.dirname(up), [ace(ADM)])] })
  rmSync(f.keyDir, { recursive: true }); assert.equal(await code({}), 'SERVICE.KEY_DIR_MISSING'); mkdirSync(f.keyDir)
  assert.equal(await kd({ badChain: (p) => p === f.keyDir }), 'SERVICE.KEY_DIR_REPARSE_POINT')
  for (const keyAcl of [null, { user_sid: RUN, items: [] }, { user_sid: RUN, items: chain(item(f.keyDir, [ace(RUN)])).items.slice(0, 2) }]) assert.equal(await kd({ keyAcl }), 'SERVICE.KEY_DIR_ACL_UNREADABLE')
  assert.equal(await kd({ keyAcl: chain(item(f.keyDir, [ace(RUN), ace(sid(1))])) }), `SERVICE.KEY_DIR_ACL:ACL.FOREIGN_ACCESS:${sid(1)}`, 'the controller can read the key: refused')
  assert.match(await kd({ keyAcl: chain(item(f.keyDir, [ace(RUN)], RUN)) }), /^SERVICE\.KEY_DIR_ACL:ACL\.OWNER_NOT_ADMIN/); assert.match(await kd({ keyAcl: chain(item(f.keyDir, [ace(RUN)]), [ace(ADM), ace(RUN)]) }), /^SERVICE\.KEY_DIR_ACL:ANCESTOR\.ACL\.NON_ADMIN_WRITE/, 'the account may not replace its own key directory')
  assert.equal(await code({}), 'SERVICE.SIGNING_KEY_REFUSED:KEY.NOT_FOUND')
  writeFileSync(key, generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' })); assert.equal(await code({}), 'SERVICE.SIGNING_KEY_REFUSED:KEY.NOT_THE_POLICY_KEY')
  writeFileSync(key, keyText); writeFileSync(deactivationMarker(f.keyDir, KEY_ID), '{}'); assert.equal(await code({}), 'SERVICE.SIGNING_KEY_REFUSED:KEY.DEACTIVATED'); rmSync(deactivationMarker(f.keyDir, KEY_ID))
  const app = readFileSync(P.appKey); rmSync(P.appKey); assert.equal(await code({}), 'SERVICE.SERVE_REFUSED:READER.ASSEMBLY_REFUSED:READER.APP_KEY_FILE_MISSING'); writeFileSync(P.appKey, app)
  assert.match(await code({ deps: { launcher: null } }), /^SERVICE\.SERVE_REFUSED:\S+/, 'the pinned pipe helper cannot be started')
  assert.equal(await code({ deps: { endpointFor: () => { throw new Error('boom') } } }), 'SERVICE.UNEXPECTED'); assert.equal(status().code, 'SERVICE.UNEXPECTED')
  // serving works, and ONLY NOW the revision is stored
  const lock = acquireLock(`${P.policyState}.lock`, { execution_id: 'policy-state', acquired_at: new Date().toISOString() }, { isHolderAlive: () => true, strict: true }); assert.equal(lock.ok, true)
  assert.equal(await code({}), 'SERVICE.POLICY_COMMIT_REFUSED:POLICY.STATE_BUSY'); releaseLock(`${P.policyState}.lock`, { execution_id: 'policy-state', nonce: lock.nonce })
  const s = await start(f); assert.equal(s.ok, true, JSON.stringify(s)); assert.equal(read(P.policyState).revision, f.signed.revision); assert.deepEqual([status().state, status().revision, status().pid], ['serving', f.signed.revision, process.pid])
  await s.close(); assert.equal(status().state, 'stopped'); const s2 = await start(f); assert.equal(s2.ok, true, 'the endpoints and stores were released'); await s2.close()
}

SCENARIOS.init = async () => {
  // init: once, all or none, from the signed policy only
  const f = fixture({ init: false }); const { P } = f; const r = initIt(f); assert.equal(r.ok, true); const ledger = authority(f).containment.ledger_identity
  assert.deepEqual(r, { ok: true, created: [P.stateDir, ...Object.values(P.state)], ledger_identity: ledger }); assert.deepEqual(readdirSync(P.stateDir).filter((x) => !/-(wal|shm)$/.test(x)).sort(), Object.values(P.state).map((x) => path.basename(x)).sort())
  assert.equal(new CheckpointStore(P.stateDir).ledgerIdentity(), ledger); assert.equal(new CheckpointStore(P.stateDir).latest(), null); const w = new RevocationWitness(P.state.witness).read(ledger); assert.deepEqual([w.ok, w.head], [true, null])
  assert.equal(existsSync(P.policyState), false, 'initialization commits no policy revision')
  const bytes = Object.values(P.state).map((x) => readFileSync(x).toString('base64')); assert.deepEqual(initIt(f), { ok: false, code: 'SERVICE.READER_ALREADY_INITIALIZED' }); assert.deepEqual(Object.values(P.state).map((x) => readFileSync(x).toString('base64')), bytes, 'untouched')
  rmSync(P.state.acceptance); assert.deepEqual(initIt(f), { ok: false, code: 'SERVICE.READER_ALREADY_INITIALIZED' }, 'an incomplete state is never completed'); assert.equal(existsSync(P.state.acceptance), false)
  const g = fixture({ init: false }); assert.deepEqual(initIt(g, { trustRoot: {} }), { ok: false, code: 'SERVICE.TRUST_ROOT_REFUSED' }); assert.deepEqual(initIt(g, { deps: { collect: fakeCollect(g.tmp, { who: { sid: RUN, name: 'TESTPC\\dh3-worker', machine: 'TESTPC' } }) } }), { ok: false, code: 'SERVICE.NOT_THE_ACCOUNT_OF_THIS_ROLE' }); assert.equal(existsSync(g.P.stateDir), false)
  const real = RevocationWitness.initialize; RevocationWitness.initialize = () => { throw new Error('disk') }; try { assert.deepEqual(initIt(g), { ok: false, code: 'SERVICE.INIT_FAILED' }) } finally { RevocationWitness.initialize = real }
  assert.equal(existsSync(g.P.stateDir), false, 'the half-made folder of THIS call is gone'); assert.deepEqual(readdirSync(g.P.dir).sort(), ['github-app-key', 'policy.json'], 'and nothing else'); assert.equal(initIt(g).ok, true)
  // the acceptance store fails after its file is open: the handle is closed, so nothing is left, and the marker (made last) did not exist at that moment
  const k = fixture({ init: false }); const { exec, close } = DatabaseSync.prototype; let closed = 0; let marked = null
  DatabaseSync.prototype.exec = function (sql) { if (!sql.includes('acceptance_calls')) return exec.call(this, sql); marked = existsSync(k.P.state.initialized); throw new Error('disk') }; DatabaseSync.prototype.close = function () { closed += 1; return close.call(this) }
  try { assert.deepEqual(initIt(k), { ok: false, code: 'SERVICE.INIT_FAILED' }) } finally { Object.assign(DatabaseSync.prototype, { exec, close }) }
  assert.deepEqual([marked, closed, existsSync(k.P.stateDir)], [false, 1, false]); assert.equal(initIt(k).ok, true); assert.equal(readFileSync(k.P.state.initialized, 'utf8'), '')
  const h = fixture({ init: false }); const elsewhere = path.join(h.tmp, 'elsewhere'); mkdirSync(elsewhere); symlinkSync(elsewhere, h.P.stateDir, 'junction'); assert.deepEqual(initIt(h), { ok: false, code: 'SERVICE.READER_ALREADY_INITIALIZED' }, 'a link in its place'); assert.deepEqual(readdirSync(elsewhere), [])
}

SCENARIOS.answers = async () => {
  // the acceptance surface, end to end: observe_main ANSWERED and signed by this reader's key, the merge strategy, a used grant stays used across a restart and is not freed by a lost store
  const f = fixture(); let s = await start(f); assert.equal(s.ok, true, JSON.stringify(s)); assert.notEqual(s.acceptance, null)
  const calls = [call('observe_main')]; const g = grantFor(f, 'G-INTENT-EVALUATOR', calls); const o = await accept(f, g, calls); assert.deepEqual([o.complete, o.sid, o.calls], [true, RUN, [['observe_main', 'answered', null]]], JSON.stringify(o.calls))
  const v = verifyRemoteObservation(o.bodies[0].observation, { policy: f.signed.policy, now: Date.now() }); assert.equal(v.ok, true, JSON.stringify(v.problems)); assert.equal(o.bodies[0].observation.signature.key_id, KEY_ID)
  const p = o.bodies[0].observation.payload; assert.deepEqual([p.subject, p.state, p.details.sha, p.policy_revision, p.reader_identity], ['ref:main', 'present', MAIN, f.signed.revision, 'delivery_verifier']); assert.ok(f.seen.includes(`GET /repos/${REPO}/git/ref/heads/main`), 'read by the reader itself')
  const mc = [call('read_merge_strategy')]; const m = await accept(f, grantFor(f, 'G-MERGE-STRATEGY-VERIFIED', mc), mc); assert.deepEqual(m.calls, [['read_merge_strategy', 'refused', 'MILESTONE.ABOVE_CEILING']], 'a gate of a later milestone')
  assert.equal((await accept(f, grantFor(f, 'G-INTENT-EVALUATOR', calls), calls, f.RD)).complete, false, 'the controller-facing endpoint never admits the acceptance principal')
  await s.close(); s = await start(f); assert.equal(s.ok, true); assert.deepEqual((await accept(f, g, calls)).calls, [['observe_main', 'refused', 'ACCEPTANCE.CALL_REPLAYED']], 'used before the restart'); await s.close()
  for (const x of ['', '-wal', '-shm']) rmSync(`${f.P.state.acceptance}${x}`, { force: true }); assert.equal((await start(f)).code, 'SERVICE.READER_NOT_INITIALIZED:acceptance', 'a lost store never makes a used grant usable again')
  // without the owner's baseline there is no acceptance surface at all
  const n = fixture({ baseline: false }); const t = await start(n); assert.equal(t.ok, true, JSON.stringify(t)); assert.equal(t.acceptance, null); assert.equal((await accept(n, grantFor(n, 'G-INTENT-EVALUATOR', calls), calls)).complete, false); await t.close()
}

const m1Policy = (without = null) => ({ fixture: { accounts: { controller_sid: M1_ACCOUNTS.controller_sid, roles: Object.fromEntries(Object.entries(M1_ACCOUNTS.roles).filter(([r]) => r !== without)) } } })
const policyRoles = (f) => Object.keys(f.signed.policy.contract.live_authority.accounts.roles).sort()
SCENARIOS.m1 = async () => {
  // doc 94 D6 (step 5f A1): the reader initialises, starts and ANSWERS under the policy of M1 (the 15 roles, none of the three above the ceiling)
  const f = fixture({ policy: m1Policy() }); const roles = policyRoles(f); assert.deepEqual(roles, [...M1_ROLE_NAMES], 'the policy used has exactly the 15 roles of M1'); for (const r of ['merge', 'production_release', 'production_recovery']) assert.equal(roles.includes(r), false, r)
  const s = await start(f); assert.equal(s.ok, true, JSON.stringify(s)); assert.notEqual(s.acceptance, null)
  const calls = [call('observe_main')]; const o = await accept(f, grantFor(f, 'G-INTENT-EVALUATOR', calls), calls); assert.deepEqual([o.complete, o.sid, o.calls], [true, RUN, [['observe_main', 'answered', null]]], JSON.stringify(o.calls)); await s.close()
}
SCENARIOS.m1missing = async () => {
  // step 5f A2: the reader's own account (within M1) is not provisioned: not the ceiling but the missing account refuses, at the start AND at the initialisation, and nothing is made or stored
  const f = fixture({ init: false, policy: m1Policy('delivery_verifier') }); const roles = policyRoles(f); assert.equal(roles.length, 14); assert.equal(roles.includes('delivery_verifier'), false)
  const want = 'SERVICE.LIVE_AUTHORITY_REFUSED:CUSTODY.ROLE_NOT_PROVISIONED:delivery_verifier'
  assert.deepEqual(await start(f), { ok: false, code: want }); assert.equal(existsSync(f.P.policyState), false, 'nothing stored'); assert.equal(existsSync(f.P.stateDir), false, 'no state made')
  assert.deepEqual(initIt(f), { ok: false, code: want }); assert.equal(existsSync(f.P.stateDir), false, 'no state made by the initialisation either')
}
SCENARIOS.evidence = async () => {
  // evidence: the service's own rows in one file, also while it serves; it needs no policy and no owner root, changes nothing, and never makes a store
  const f = fixture({ init: false }); const { P } = f; const d = path.join(pfDir(f.tmp), 'PatelRep', 'dh3-service'); mkdirSync(d); const cfg = path.join(d, 'reader.json'); writeFileSync(cfg, JSON.stringify(f.config))
  const out = () => runReader([cfg, 'evidence'], { readTrustRoot: () => { throw new Error('not read') }, deps: f.deps }); const missing = { exit: 2, code: 'SERVICE.READER_NOT_INITIALIZED:acceptance' }
  assert.deepEqual(await out(), missing); assert.deepEqual([existsSync(P.stateDir), existsSync(P.evidence)], [false, false], 'nothing was made')
  assert.equal(initIt(f).ok, true); const none = await out(); assert.deepEqual([none.exit, none.out.rows], [0, []])
  const s = await start(f); assert.equal(s.ok, true, JSON.stringify(s)); const calls = [call('observe_main')]; const g = grantFor(f, 'G-INTENT-EVALUATOR', calls); const m = grantFor(f, 'G-INTENT-EVALUATOR', calls)
  assert.equal((await accept(f, g, calls)).complete, true); assert.equal((await accept(f, m, calls)).complete, true); const e = await out(); assert.equal(e.exit, 0, JSON.stringify(e)); assert.deepEqual(read(P.evidence), e.out)
  assert.deepEqual([e.out.schema, e.out.version, e.out.account], ['patelrep.developer-harness-v3.reader-acceptance-rows', 1, 'dh3-reader']); assert.deepEqual(e.out.rows.map((r) => [r.grant_id, r.call_index, r.outcome]), [g, m].map((x) => [x.grant.grant_id, 0, 'answered']).sort((a, b) => (a[0] < b[0] ? -1 : 1)), 'the rows of every grant')
  assert.ok(!readFileSync(P.evidence, 'utf8').includes(MAIN), 'digests and codes only, never an answer')
  assert.equal(read(P.status).state, 'serving', 'the export leaves the status of the serving process alone'); assert.deepEqual((await accept(f, g, calls)).calls, [['observe_main', 'refused', 'ACCEPTANCE.CALL_REPLAYED']], 'the service goes on, and a used call stays used')
  await s.close(); const later = await out(); assert.equal(later.exit, 0, JSON.stringify(later)); assert.deepEqual(later.out.rows, e.out.rows, 'the same rows from a stopped service')
  assert.deepEqual(exportEvidence({ config: { ...f.config }, deps: { collect: fakeCollect(f.tmp, { who: { sid: RUN, name: 'TESTPC\\dh3-acceptance', machine: 'TESTPC' } }) } }), { ok: false, code: 'SERVICE.NOT_THE_ACCOUNT_OF_THIS_ROLE' })
  for (const x of ['', '-wal', '-shm']) rmSync(`${P.state.acceptance}${x}`, { force: true }); const before = readFileSync(P.evidence, 'utf8'); assert.deepEqual(await out(), missing); assert.throws(() => readAcceptanceRows(P.state.acceptance)); assert.equal(existsSync(P.state.acceptance), false, 'a lost store is not made again'); assert.equal(readFileSync(P.evidence, 'utf8'), before)
  writeFileSync(P.state.acceptance, 'this is no database at all, and longer than one header '.repeat(4)); assert.deepEqual(await out(), { exit: 2, code: 'SERVICE.EVIDENCE_UNREADABLE' }); writeFileSync(P.state.acceptance, ''); assert.deepEqual(await out(), { exit: 2, code: 'SERVICE.EVIDENCE_UNREADABLE' }, 'an empty file has no rows to show: not an empty list')
}

SCENARIOS.noledger = async () => {
  // the reader's issuer over the object that is no ledger: an operation that needs the ledger refuses (never an answer, never an exception), and a git fact is not composed either
  const f = fixture(); const git = createReaderGitFacts({ candidate: () => ({ ok: false, code: 'FACTS.NOT_COMPOSED' }) })
  const asm = assembleReader({ admission: OPEN, config: { repository: REPO, appId: 123, installationId: 77, privateKeyFile: f.P.appKey, policyPin: f.signed.revision, account: 'dh3-reader' }, keyHandle: accountKeyHandle({ keyDir: f.keyDir, keyId: KEY_ID }), stateDir: f.P.stateDir, clientVerifier: { verify: async () => ({ ok: true }) }, fetchImpl: github([]) }); assert.equal(asm.ok, true, JSON.stringify(asm.problems))
  assert.equal((await asm.mergeSettings({})).default_branch, 'main', 'the merge settings as THIS assembly reads them (their acceptance gate is above the ceiling)')
  const issuer = asm.createIssuer({ policy: f.signed.policy, keyDir: f.keyDir, ledger: unreadableLedger(), storeFile: f.P.state.issuer, gitFacts: git, revocationWitness: new RevocationWitness(f.P.state.witness) })
  try {
    assert.equal((await asm.refresh()).ok, true); assert.equal((await issuer.handle('observe_main', {})).ok, true)
    for (const [op, params] of [['observe_intent', { intent_id: 'i-1' }], ['observe_delivery', { task_id: 'task-1' }], ['issue_ci_gate', { task_id: 'task-1' }]]) { const r = await issuer.handle(op, params); assert.equal(r.ok, false, op); assert.ok(JSON.stringify(r).includes('LEDGER.NOT_READABLE'), `${op}: ${JSON.stringify(r)}`) }
    assert.equal((await issuer.handle('observe_ledger_checkpoint', {})).code, 'ISSUER.OPERATION_NOT_PERMITTED_FOR_IDENTITY', 'the release extension is not composed: this reader signs no ledger checkpoint'); assert.equal(new CheckpointStore(f.P.stateDir).latest(), null)
  } finally { issuer.close() }
}

SCENARIOS.expiry = async () => {
  // the policy expires while serving (the close interval is long, so only the guard acts): BOTH surfaces refuse at once, although the grant and the request deadline are still current
  const policy = { expiresAt: Date.now() + 120_000 }; const args = { port: 'release_range', op: 'read_main' }; const calls = [call('observe_main')]
  for (const client of [sid(15), null]) {
    const f = fixture({ client, policy }); let now = null; const s = await start(f, { deps: { clock: () => now ?? Date.now(), checkIntervalMs: 600_000 } }); assert.equal(s.ok, true, JSON.stringify(s)); const g = client ? grantFor(f, 'G-INTENT-EVALUATOR', calls) : null
    if (!client) { const r = await ask(f, { ...args, deadline_at: Date.now() + 60_000 }); assert.equal(r?.type, 'response', JSON.stringify(r)) }
    now = policy.expiresAt; const before = f.seen.length
    if (client) assert.deepEqual((await accept(f, g, calls)).calls, [['observe_main', 'refused', 'SERVICE.EXPIRED']]); else { const r = await ask(f, args); assert.deepEqual([r?.type, r?.code], ['error', 'SERVICE.EXPIRED'], JSON.stringify(r)) }
    assert.equal(f.seen.length, before, 'no handler ran'); await s.close()
  }
  // the acceptance surface's port reads (the reader's own handlers) are guarded too, not only its acceptance-only reads
  { const f = fixture({ policy }); let now = null; const s = await start(f, { deps: { clock: () => now ?? Date.now(), checkIntervalMs: 600_000 } }); assert.equal(s.ok, true); const c = [{ port: 'release_range', op: 'read_main', args: {} }]; const g = grantFor(f, 'G-REMOTE-READER', c); now = policy.expiresAt; assert.deepEqual((await accept(f, g, c)).calls, [['read_main', 'refused', 'SERVICE.EXPIRED']]); await s.close() }
  // and the short interval closes the service and says so
  const f = fixture({ policy }); let now = Date.now(); const s = await start(f, { deps: { clock: () => now, checkIntervalMs: 20 } }); assert.equal(s.ok, true); now = policy.expiresAt + 1
  assert.deepEqual(await Promise.race([s.expired, new Promise((r) => setTimeout(() => r('TIMEOUT'), 5000))]), { code: 'SERVICE.POLICY_EXPIRED' }); assert.deepEqual([read(f.P.status).state, read(f.P.status).code], ['refused', 'SERVICE.POLICY_EXPIRED'])
}

SCENARIOS.program = async () => {
  // runReader: the modes; measure writes the file policy-bundle reads; the real program refuses at the configuration gate and writes nothing
  const f = fixture({ init: false }); const d = path.join(pfDir(f.tmp), 'PatelRep', 'dh3-service'); mkdirSync(d); const put = (name, c) => { writeFileSync(path.join(d, name), JSON.stringify(c)); return path.join(d, name) }; const cfg = put('reader.json', f.config)
  let reads = 0; const readTrustRoot = () => { reads += 1; return { ok: true, root: f.trustRoot } }; const run = (argv) => runReader(argv, { readTrustRoot, deps: f.deps })
  for (const argv of [[], [cfg, 'init-custody'], [cfg, 'init', 'x'], [cfg, 'toString']]) assert.deepEqual(await run(argv), { exit: 2, code: 'SERVICE.USAGE' }, JSON.stringify(argv))
  assert.deepEqual(await run([put('bad.json', { ...f.config, key_dir: 'x' })]), { exit: 2, code: 'SERVICE.CONFIG_UNKNOWN_KEY:key_dir' }); assert.deepEqual(await run([cfg, 'measure']), { exit: 2, code: 'SERVICE.MEASURE_NEEDS_CLOSURE_PATHS' })
  const m = await run([put('measure.json', { ...f.config, measure_closure_paths: ['orchestrator/live'] }), 'measure']); assert.equal(m.exit, 0); assert.deepEqual(m.out, read(f.P.measure)); assert.equal(m.out.schema, 'patelrep.developer-harness-v3.supervisor-measure', 'the one schema infra/policy-bundle.mjs reads'); assert.equal(reads, 0, 'measure needs no owner root: it runs before the first policy exists')
  assert.equal(measureReader({ config: { ...f.config, measure_closure_paths: ['orchestrator/live'] }, deps: { collect: fakeCollect(f.tmp, { who: null }) } }).code, 'SERVICE.ACCOUNT_UNKNOWN')
  assert.deepEqual(await runReader([cfg], { deps: f.deps, readTrustRoot: () => ({ ok: false, code: 'TRUST_ROOT.NOT_INSTALLED' }) }), { exit: 2, code: 'SERVICE.TRUST_ROOT_REFUSED:TRUST_ROOT.NOT_INSTALLED' }); assert.equal(read(f.P.status).schema, 'patelrep.developer-harness-v3.reader-status')
  const i = await run([cfg, 'init']); assert.equal(i.exit, 0, JSON.stringify(i)); assert.equal(i.out.ledger_identity, authority(f).containment.ledger_identity); assert.deepEqual(await run([cfg, 'init']), { exit: 2, code: 'SERVICE.READER_ALREADY_INITIALIZED' })
  const s = await run([cfg]); assert.equal(s.exit, 0, JSON.stringify(s)); await s.service.close()
  const env = Object.fromEntries(['SystemRoot', 'windir', 'TEMP', 'TMP'].filter((k) => typeof process.env[k] === 'string').map((k) => [k, process.env[k]])); const before = readdirSync(f.P.dir).sort(); const at = statSync(f.P.status).mtimeMs
  const main = (...a) => { const c = spawnSync(process.execPath, [path.join(V3, 'transports', 'reader', 'reader-main.mjs'), ...a], { env, encoding: 'utf8', windowsHide: true, timeout: 60_000 }); return [c.status, c.stdout, c.stderr] }
  const [st, out, err] = main(cfg); assert.deepEqual([st, out], [2, '']); assert.match(err, /^SERVICE\.CONFIG_(NOT_IN_SERVICE_DIR|UNSUPPORTED_PLATFORM|PROGRAM_FILES_UNRELIABLE)\n$/); assert.deepEqual(main(), [2, '', 'SERVICE.USAGE\n'])
  assert.deepEqual(readdirSync(f.P.dir).sort(), before); assert.equal(statSync(f.P.status).mtimeMs, at, 'nothing was written under the root')
}

if (CHILD) {
  try { await SCENARIOS[process.argv[3]](); process.stdout.write('CHILD_OK\n'); process.exit(0) } catch (e) { process.stderr.write(`${e?.stack ?? e}\n`); process.exit(1) }
}
const runChild = (name) => {
  const env = Object.fromEntries(['SystemRoot', 'windir', 'TEMP', 'TMP', 'TMPDIR'].filter((k) => typeof process.env[k] === 'string').map((k) => [k, process.env[k]])); env.PATH = path.dirname(process.execPath)
  const r = spawnSync(process.execPath, [fileURLToPath(import.meta.url), 'v3z-child', name], { env, encoding: 'utf8', windowsHide: true, timeout: 150_000 })
  assert.equal(r.status, 0, `scenario ${name}: ${r.stderr.slice(0, 3000)}`); assert.equal(r.stdout, 'CHILD_OK\n')
}
test('reader start: the refusal ORDER, one fixed code per stage, no state made by serve, the revision stored only after serving', () => runChild('order'))
test('reader init: the state is made once, all or none, from the signed policy; nothing existing is completed or replaced', () => runChild('init'))
test('reader answers: observe_main answered and signed by the reader\'s own key; a used grant stays used after a restart and after a lost store', () => runChild('answers'))
test('reader under the policy of M1 (15 roles, none above the ceiling): initialises, starts and answers; without its own account (within M1) start and init refuse with that code (doc 94 D6)', () => { runChild('m1'); runChild('m1missing') })
test('reader evidence: the service\'s own rows of every grant, while serving and after; no store is made and none is changed', () => runChild('evidence'))
test('reader without a ledger: every issuer operation that needs one refuses, observe_main does not', () => runChild('noledger'))
test('reader expiry: both surfaces refuse from the policy\'s expiry on, and the service closes', () => runChild('expiry'))
test('reader program: modes, measure, init, serve; the real program refuses at the configuration gate', () => runChild('program'))

test('reader wiring: only reader-main.mjs imports the entry and it passes no seam; nothing the program reaches is a test, simulation or fixture module', () => {
  const importers = []; const walk = (d) => { for (const e of readdirSync(d, { withFileTypes: true })) { const p = path.join(d, e.name); if (e.isDirectory()) { if (e.name !== 'tests' && e.name !== 'node_modules') walk(p) } else if (e.name.endsWith('.mjs') && /reader-entry\.mjs'/.test(readFileSync(p, 'utf8'))) importers.push(path.relative(V3, p).replace(/\\/g, '/')) } }; walk(V3)
  assert.deepEqual(importers, ['transports/reader/reader-main.mjs'])
  const main = path.join(V3, 'transports', 'reader', 'reader-main.mjs'); const text = readFileSync(main, 'utf8').replace(/^\/\/[^\n]*/gm, '')
  assert.ok(text.includes('runReader(process.argv.slice(2), { readTrustRoot: readInstalledTrustRoot })') && !/deps|testTrustRoot|collect|clock|launcher|endpoint|fetchImpl/i.test(text), 'no test seam reaches the program')
  const reached = new Set(); const queue = [main]; while (queue.length) { const p = queue.pop(); if (reached.has(p)) continue; reached.add(p); const t = readFileSync(p, 'utf8'); assert.ok(!/\bimport\(\s*[^'"\s)]/.test(t), `${p}: a computed import cannot be followed`); for (const m of t.matchAll(/(?:from|import|import\()\s*['"](\.[^'"]+)['"]/g)) queue.push(path.resolve(path.dirname(p), m[1])) }
  const names = [...reached].map((p) => path.relative(V3, p).replace(/\\/g, '/')); assert.ok(names.length > 50 && names.includes('orchestrator/issuer/delivery-issuer.mjs') && names.includes('transports/service-common.mjs'), `the walk found ${names.length} modules`)
  assert.deepEqual(names.filter((n) => /(^|\/)(tests?|sim|fixtures?|support)\/|fixture|\.test\.mjs$/.test(n) || n.startsWith('..')), [])
})
