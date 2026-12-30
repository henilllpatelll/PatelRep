// V3 G-WORKER-ACCOUNT stage 2 — transports/service-entry.mjs (the supervisor services' live entry) and supervisor/supervisor-main.mjs: the strict configuration, the fixed refusal order with ONE code per stage, the
// accepted policy revision committed only after serving, initialization that never overwrites, the measure facts, and the two composed refusals (session planning, attestation facts: gate G-LIVE-ADAPTER).
// Synthetic signed policies, a stub of the native pipe helper and a disposable worker only: no account, key, task, pipe helper binary, VM or installed root is involved.
// The scenarios that serve run in a CHILD process of this very file (argv[2] === 'v3z-child') with a minimal environment and no node options: the signed runtime pin names exactly that process (the runner's
// own node options and a developer's environment are not part of it), so the real runtime validation runs unchanged.
import { OPEN, admissionOf } from './support/open-admission.mjs'
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import { linkSync as require_link } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { layout } from '../infra/layout.mjs'
import { acquireLock, releaseLock } from '../lib/atomic.mjs'
import { accountEndpoint } from '../transports/ipc-client.mjs'
import { createSupervisorHandlers } from '../transports/supervisor/supervisor-handlers.mjs'
import { BASE_ENV_ALLOW, VALUE_PINNED_ENV, closureDigest } from '../orchestrator/live/trusted-runtime.mjs'
import { FULL_CONTROL, SYSTEM_SID, GROUP_SIDS } from '../infra/accounts.mjs'
import net from 'node:net'
import { createAccountService } from '../transports/account-service.mjs'
import { FrameDecoder, MAX_REQUEST_FRAME_BYTES, MAX_RESPONSE_FRAME_BYTES, FRAME_VERSION, encodeFrame } from '../transports/frame.mjs'
import { createPipeConnector } from '../transports/pipe-helper.mjs'
import { expiryGuard } from '../transports/expiry-guard.mjs'
import { LIMITS, composedAttestationFacts, composedPlan, composeBackend, initCustody, initFences, loadServicePolicy, measureRuntime, rootProblem, runMain, serviceConfigProblem, servicePaths, policyBoundGolden, startService, verifyConfigFile, verifyServiceRoot, writeStatus } from '../transports/service-entry.mjs'
import { inertWorker } from './support/inert-worker.mjs'
import { kernelPipeStub } from './support/pipe-stub.mjs'
import { M1_ACCOUNTS, M1_ROLE_NAMES, makeSignedPolicy, sid } from './support/signed-policy.mjs'

const V3 = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const CHILD = process.argv[2] === 'v3z-child'
const dirs = []; const cleanup = () => { for (const d of dirs) try { rmSync(d, { recursive: true, force: true }) } catch { /* best effort */ } }
if (CHILD) process.on('exit', cleanup); else after(cleanup)
const tmpdir = () => { const d = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'v3z-svc-'))); dirs.push(d); return d }
const read = (f) => JSON.parse(readFileSync(f, 'utf8'))

const RUNTIME = () => {
  const names = Object.keys(process.env)
  return { node_version: process.version, exec_path: process.execPath, exec_sha256: createHash('sha256').update(readFileSync(process.execPath)).digest('hex'), exec_argv: [...process.execArgv],
    env_allow: names.filter((n) => !BASE_ENV_ALLOW.includes(n.toUpperCase())).map((n) => n.toUpperCase()), env_values: Object.fromEntries(names.filter((n) => VALUE_PINNED_ENV.includes(n.toUpperCase())).map((n) => [n.toUpperCase(), process.env[n]])),
    closure: { paths: ['orchestrator/live'], digest: closureDigest(V3, ['orchestrator/live']) } }
}
const RUN = sid(7); const ace = (s2) => ({ sid: s2, allow: true, rights: FULL_CONTROL, inherit_only: false })
/** M2 test double: the running account, its profile and a compliant protected DACL (a real host is read by infra/accounts.mjs hostCollectors) */
const ADM = GROUP_SIDS.administrators; const pfDir = (profile) => path.join(profile, 'Program Files')
const svc = (tmp, name, text) => { const d = path.join(pfDir(tmp), 'PatelRep', 'dh3-service'); mkdirSync(d, { recursive: true }); const p = path.join(d, name); if (text !== undefined) writeFileSync(p, text); return p }
const fakeCollect = (profile, o = {}) => ({ programFiles: () => ('pf' in o ? o.pf : pfDir(profile)), running: () => ('running' in o ? o.running : { sid: RUN, profile_path: profile }), exists: (p) => existsSync(p),
  chainOk: (ps) => !(o.badChain && ps.some((p) => o.badChain(p))), acl: (paths) => ('acl' in o ? o.acl : { user_sid: RUN, items: paths.map((p) => (p.startsWith(pfDir(profile)) ? { path: p, reparse: false, owner: ADM, aces: o.cfgAces ?? [ace(ADM), ace(SYSTEM_SID)] } : { path: p, reparse: false, owner: ADM, aces: o.pathAces?.(p) ?? o.aces ?? [ace(RUN), ace(SYSTEM_SID)] })) }),
  rootFacts: () => ('facts' in o ? o.facts : { protected: true, reparse_below: [], real_path_ok: true }) })
/** everything a start needs, in a temp account root: the signed policy under the owner root, the stub pipe helper, a config */
const sha256 = (b) => createHash('sha256').update(b).digest('hex')
/** image: {policy: bytes whose sha256 the signed policy names, file: bytes of the golden image on disk, sealed: sha256 in the sealed file} */
function fixture({ init = true, bootstrap = true, image = null, accounts = undefined, drop = null } = {}) {
  const tmp = tmpdir(); const root = path.join(tmp, 'AppData', 'Local', 'PatelRep', 'dh3'); mkdirSync(path.join(root, 'service'), { recursive: true })
  const rnd = randomBytes(3).toString('hex'); const WS = `ws-${rnd}`; const RS = `rs-${rnd}`
  const pin = kernelPipeStub(tmp, { sids: { [WS]: sid(2), [RS]: sid(2) }, controllerSid: sid(1) })
  const signed = makeSignedPolicy({ issuedAt: Date.now() - 60_000, ...(accounts ? { fixture: { accounts } } : {}), edit: (la) => { la.runtime = RUNTIME(); la.native_helpers.pipe = { ...pin }
    if (image) la.worker = { ...la.worker, image_sha256: sha256(image.policy) }
    if (drop) delete la.accounts.roles[drop] // a role removed from the policy stays removed: the handle edits below only touch roles that exist
    if (la.accounts.roles.worker_supervisor) la.accounts.roles.worker_supervisor = { ...la.accounts.roles.worker_supervisor, handle_id: WS }; if (la.accounts.roles.review_supervisor) la.accounts.roles.review_supervisor = { ...la.accounts.roles.review_supervisor, handle_id: RS } } })
  assert.ok(signed.policy, `fixture policy: ${signed.problems}`)
  const config = { schema: 'patelrep.developer-harness-v3.supervisor-service', version: 1, root, worker_id: 'w1', vm: { ram_mb: 2048, cpus: 2, accel: 'tcg' }, policy_pin: signed.revision,
    unit_plan: { units: { u: { argv: ['/usr/bin/true'], cwd: '.', timeout_ms: 60_000 } } }, ...(bootstrap ? { policy_bootstrap: { revision: signed.revision, sequence: 1 } } : {}) }
  const P = servicePaths(root); writeFileSync(P.policy, JSON.stringify(signed.envelope))
  const goldenFile = layout(root).worker('w1').golden
  if (image) { mkdirSync(path.dirname(goldenFile), { recursive: true }); writeFileSync(goldenFile, image.file); chmodSync(goldenFile, 0o444); writeFileSync(P.sealed, JSON.stringify({ sha256: image.sealed })) }
  const deps = { admission: OPEN, collect: fakeCollect(tmp), backend: {}, launcher: process.execPath, endpointFor: (h) => accountEndpoint(h, { baseDir: tmp }) }
  if (init) { assert.equal(initFences({ config, trustRoot: signed.trustRoot, deps }).ok, true); assert.equal(initCustody({ config, deps }).ok, true) }
  return { tmp, root, config, P, signed, deps, trustRoot: signed.trustRoot, profile: tmp, goldenFile }
}
const start = (f, o = {}) => startService({ config: o.config ?? f.config, trustRoot: o.trustRoot ?? f.trustRoot, deps: o.deps ?? f.deps })

if (!CHILD)
  test('config: exactly the schema; a test option, an unknown or retired key, a missing or ill-typed value and a root outside PatelRep/dh3 each refuse with their own code', () => {
  const base = { schema: 'patelrep.developer-harness-v3.supervisor-service', version: 1, root: 'C:\\Users\\dh3-worker\\AppData\\Local\\PatelRep\\dh3', worker_id: 'w1', vm: { ram_mb: 6144, cpus: 2, accel: 'whpx' }, policy_pin: 'a'.repeat(64), unit_plan: { units: {} } }
  const p = (over, platform = 'win32') => serviceConfigProblem({ ...base, ...over }, { platform })
  assert.equal(p({}), null); assert.equal(p({ policy_bootstrap: { revision: 'b'.repeat(64), sequence: 2, root_fingerprint: 'c'.repeat(64) } }), null); assert.equal(p({ measure_closure_paths: ['orchestrator', 'transports'] }), null)
  for (const k of ['allow_test_keys', 'test_trust_root', 'helper_launcher', 'endpoint_dir', 'launcher', 'endpointFor', 'backend', 'clock', 'test_plan', 'allow_anything']) assert.equal(p({ [k]: true }), `SERVICE.CONFIG_TEST_OPTION:${k}`, k)
  for (const k of ['trust_root', 'ipc_secret_file', 'policy_bundle_file', 'state_dir', 'acceptance', 'reader', 'extra']) assert.equal(p({ [k]: 1 }), `SERVICE.CONFIG_UNKNOWN_KEY:${k}`, k)
  assert.equal(p({ 'a b': 1 }), 'SERVICE.CONFIG_UNKNOWN_KEY:?', 'an odd key name is never echoed')
  for (const k of ['schema', 'version', 'root', 'worker_id', 'vm', 'policy_pin', 'unit_plan']) { const { [k]: _gone, ...rest } = base; assert.equal(serviceConfigProblem(rest, { platform: 'win32' }), `SERVICE.CONFIG_MISSING:${k}`, k) }
  assert.equal(serviceConfigProblem(null), 'SERVICE.CONFIG_NOT_OBJECT'); assert.equal(serviceConfigProblem([]), 'SERVICE.CONFIG_NOT_OBJECT'); assert.equal(serviceConfigProblem('x'), 'SERVICE.CONFIG_NOT_OBJECT')
  const bad = (over, k) => assert.equal(p(over), `SERVICE.CONFIG_INVALID:${k}`, JSON.stringify(over))
  bad({ schema: 'other' }, 'schema'); bad({ version: 2 }, 'version'); bad({ worker_id: '../w' }, 'worker_id'); bad({ worker_id: 'W1' }, 'worker_id'); bad({ policy_pin: 'main' }, 'policy_pin'); bad({ policy_pin: 'A'.repeat(64) }, 'policy_pin')
  bad({ vm: { ram_mb: 6144, cpus: 2 } }, 'vm'); bad({ vm: { ram_mb: 6144, cpus: 2, accel: 'kvm' } }, 'vm'); bad({ vm: { ram_mb: 10, cpus: 2, accel: 'tcg' } }, 'vm'); bad({ vm: { ram_mb: 6144, cpus: 2, accel: 'tcg', extra: 1 } }, 'vm')
  bad({ unit_plan: [] }, 'unit_plan'); bad({ unit_plan: { units: [] } }, 'unit_plan'); bad({ policy_bootstrap: null }, 'policy_bootstrap'); bad({ policy_bootstrap: { revision: 'b'.repeat(64) } }, 'policy_bootstrap')
  bad({ policy_bootstrap: { revision: 'b'.repeat(64), sequence: 0 } }, 'policy_bootstrap'); bad({ policy_bootstrap: { revision: 'b'.repeat(64), sequence: 1, extra: 1 } }, 'policy_bootstrap')
  bad({ measure_closure_paths: [] }, 'measure_closure_paths'); bad({ measure_closure_paths: ['/abs'] }, 'measure_closure_paths'); bad({ measure_closure_paths: ['a/../b'] }, 'measure_closure_paths'); bad({ measure_closure_paths: ['a\\b'] }, 'measure_closure_paths')
  for (const r of ['relative\\PatelRep\\dh3', 'C:\\Users\\x\\dh3', 'C:\\Users\\x\\PatelRep\\dh3\\', 'C:\\Users\\x\\PatelRep\\dh3\\..\\PatelRep\\dh3', '\\\\server\\share\\PatelRep\\dh3', 'C:\\Users\\x\\PatelRep\\dh3-other', 'C:/Users/x/PatelRep/dh3']) bad({ root: r }, 'root')
  assert.equal(rootProblem('/home/u/PatelRep/dh3', 'linux'), false); assert.equal(rootProblem('/home/u/PatelRep/dh3/', 'linux'), true); assert.equal(rootProblem('C:\\a\\PatelRep\\dh3', 'linux'), true)
  assert.equal(rootProblem('/home/u/PatelRep/dh3', 'win32'), true, 'a POSIX path is not a Windows root')
  const P = servicePaths('C:\\Users\\w\\AppData\\Local\\PatelRep\\dh3', 'win32'); assert.equal(P.status, 'C:\\Users\\w\\AppData\\Local\\PatelRep\\dh3\\service\\status.json')
  for (const f of [P.policy, P.policyState, P.custody, P.status, P.measure, P.sealed, ...Object.values(P.fences), ...P.hostDirs]) assert.ok(f.startsWith(`${P.dir}\\`), `every path lives under service\\: ${f}`)
})

const SCENARIOS = {}
SCENARIOS.order = async () => {
  // start: the refusal ORDER, one fixed code per stage, the stored revision committed only after serving, nothing left behind by a refusal
  const f = fixture({ init: false }); const { P } = f
  const code = async (o) => { const r = await start(f, o); assert.equal(r.ok, false, JSON.stringify(r)); return r.code }
  const noState = () => assert.equal(existsSync(P.policyState), false, 'a refused start never advances the stored revision')
  const status = () => read(P.status)
  // every later stage is ALSO broken here (no fences, no custody, a dirty environment): the earliest stage must win
  process.env.NODE_OPTIONS = '--no-warnings'
  assert.equal(await code({ trustRoot: { key_id: 'x', public_key: 'y' } }), 'SERVICE.TRUST_ROOT_REFUSED'); assert.deepEqual([status().state, status().code], ['refused', 'SERVICE.TRUST_ROOT_REFUSED'])
  const env = readFileSync(P.policy, 'utf8'); rmSync(P.policy); assert.equal(await code({}), 'SERVICE.POLICY_UNREADABLE')
  writeFileSync(P.policy, `{"a":1,"a":2}`); assert.equal(await code({}), 'SERVICE.POLICY_UNREADABLE:JSON.DUPLICATE_KEY', 'a policy the loader and a reviewer could read differently')
  const tampered = JSON.parse(env); tampered.signature.value = `${tampered.signature.value[0] === 'A' ? 'B' : 'A'}${tampered.signature.value.slice(1)}`; writeFileSync(P.policy, JSON.stringify(tampered))
  assert.match(await code({ config: { ...f.config, policy_pin: 'f'.repeat(64) } }), /^SERVICE\.POLICY_REJECTED:POLICY\./, 'verification precedes the pin check')
  writeFileSync(P.policy, env)
  assert.equal(await code({ config: { ...f.config, policy_pin: 'f'.repeat(64) } }), 'SERVICE.POLICY_PIN_MISMATCH')
  delete f.config.policy_bootstrap; assert.equal(await code({}), 'SERVICE.POLICY_REJECTED:POLICY.STATE_MISSING'); f.config.policy_bootstrap = { revision: f.signed.revision, sequence: 1 }
  assert.equal(await code({}), 'SERVICE.RUNTIME_REFUSED:RUNTIME.ENV_REFUSED', 'L3: the code carries no environment-variable name; the runtime is validated before any store is opened'); assert.equal(existsSync(P.fences.worker_supervisor), false)
  delete process.env.NODE_OPTIONS
  assert.equal(await code({}), 'SERVICE.FENCE_REFUSED:GENERATION.FENCE_UNINITIALIZED')
  assert.equal(initFences({ config: f.config, trustRoot: f.trustRoot, deps: f.deps }).ok, true)
  assert.equal(await code({}), 'SERVICE.CUSTODY_REFUSED:CUSTODY.NOT_INITIALIZED')
  assert.equal(initCustody({ config: f.config, deps: f.deps }).ok, true)
  assert.match(await code({ deps: { ...f.deps, launcher: null } }), /^SERVICE\.SERVE_REFUSED:\S+/, 'the pinned pipe helper cannot be started: nothing is served'); noState()
  // serving works, and ONLY NOW the revision is stored
  const lock = acquireLock(`${P.policyState}.lock`, { execution_id: 'policy-state', acquired_at: new Date().toISOString() }, { isHolderAlive: () => true, strict: true }); assert.equal(lock.ok, true)
  assert.equal(await code({}), 'SERVICE.POLICY_COMMIT_REFUSED:POLICY.STATE_BUSY', 'serving succeeded but the revision could not be stored: everything is closed again'); noState()
  assert.deepEqual([status().state, status().code], ['refused', 'SERVICE.POLICY_COMMIT_REFUSED:POLICY.STATE_BUSY'])
  releaseLock(`${P.policyState}.lock`, { execution_id: 'policy-state', nonce: lock.nonce })
  const s = await start(f); assert.equal(s.ok, true, JSON.stringify(s)); assert.equal(s.revision, f.signed.revision)
  const st = read(P.policyState); assert.deepEqual([st.revision, st.sequence], [f.signed.revision, 1]); assert.equal(st.root_fingerprint, f.trustRoot.fingerprint)
  assert.deepEqual([status().state, status().code, status().revision, status().pid], ['serving', null, f.signed.revision, process.pid]); assert.equal(status().schema, 'patelrep.developer-harness-v3.supervisor-status')
  assert.ok(s.handlers.worker_supervisor && s.handlers.review_supervisor, 'both services are served')
  await s.close(); assert.equal(status().state, 'stopped')
  const s2 = await start(f); assert.equal(s2.ok, true, 'the endpoints were released: the same statement starts again'); await s2.close()
}

const UPPER_ROLES = ['merge', 'production_release', 'production_recovery']
SCENARIOS.m1 = async () => {
  // doc 94 D6 (step 5f A1): the supervisors start under the policy of M1 (the 15 roles, none of the three above the ceiling), serve both roles and release the endpoints again
  const f = fixture({ accounts: M1_ACCOUNTS }); const roles = Object.keys(f.signed.policy.contract.live_authority.accounts.roles).sort()
  assert.deepEqual(roles, [...M1_ROLE_NAMES], 'the policy used has exactly the 15 roles of M1'); for (const r of UPPER_ROLES) assert.equal(roles.includes(r), false, r)
  const s = await start(f); assert.equal(s.ok, true, JSON.stringify(s)); assert.ok(s.handlers.worker_supervisor && s.handlers.review_supervisor, 'both services are served')
  assert.deepEqual([read(f.P.status).state, read(f.P.status).revision], ['serving', f.signed.revision]); await s.close()
  const again = await start(f); assert.equal(again.ok, true, 'the endpoints were released'); await again.close()
}
SCENARIOS.m1missing = async () => {
  // step 5f A2: a role WITHIN M1 that the policy does not provision: not the ceiling but the missing account refuses, with the code that exists for it, and nothing is stored
  for (const role of ['worker_supervisor', 'review_supervisor']) {
    const f = fixture({ init: false, accounts: M1_ACCOUNTS, drop: role }); const roles = Object.keys(f.signed.policy.contract.live_authority.accounts.roles)
    assert.equal(roles.length, 14); assert.equal(roles.includes(role), false); for (const r of UPPER_ROLES) assert.equal(roles.includes(r), false, r)
    const want = `SERVICE.LIVE_AUTHORITY_REFUSED:CUSTODY.ROLE_NOT_PROVISIONED:${role}`
    assert.deepEqual(await start(f), { ok: false, code: want }, role); assert.deepEqual([read(f.P.status).state, read(f.P.status).code], ['refused', want]); assert.equal(existsSync(f.P.policyState), false, 'nothing stored')
    assert.deepEqual(initFences({ config: f.config, trustRoot: f.trustRoot, deps: f.deps }), { ok: false, code: want }, 'the initialisation asks the same question')
  }
}
SCENARIOS.unprepared = async () => {
  // start: a root that was never prepared creates nothing, a refused start writes a status only where service\\ already exists, the status code is always fixed
  const f = fixture({ init: false }); rmSync(f.P.dir, { recursive: true, force: true })
  const before = readdirSync(f.root).length
  const r = await start(f); assert.deepEqual([r.ok, r.code], [false, 'SERVICE.POLICY_UNREADABLE']); assert.equal(readdirSync(f.root).length, before, 'no directory, no status file')
  assert.equal(writeStatus(f.P, 'refused', 'x', null), false)
  mkdirSync(f.P.dir); assert.equal(writeStatus(f.P, 'refused', 'with a space and ../ and \\ and "quotes"', null), true); assert.match(read(f.P.status).code, /^[A-Za-z0-9._:-]{1,120}$/)
  assert.equal(writeStatus(f.P, 'refused', 7, null), true); assert.equal(read(f.P.status).code, 'SERVICE.UNEXPECTED'); assert.equal(writeStatus(f.P, 'refused', 'ab '.repeat(200), null), true); assert.equal(read(f.P.status).code.length, 120); writeStatus(f.P, 'refused', `SERVICE.X:${['ghp', 'A'.repeat(30)].join('_')}`, null); assert.equal(read(f.P.status).code, 'SERVICE.X:REDACTED', 'L3: a credential-shaped token never reaches a code')
  assert.deepEqual((await startService({ config: { ...f.config, test_plan: 1 }, trustRoot: f.trustRoot, deps: f.deps })).code, 'SERVICE.CONFIG_TEST_OPTION:test_plan')
  assert.equal((await startService({ config: f.config, trustRoot: f.trustRoot, deps: { ...f.deps, trustRoot: 1 } })).code, 'SERVICE.DEPS_UNKNOWN')
  assert.equal((await startService({ config: f.config, trustRoot: f.trustRoot, deps: { ...f.deps, platform: 'win32' } })).code, 'SERVICE.DEPS_UNKNOWN')
}

SCENARIOS.compose = async () => {
  // start (production composition): without a test backend the real VM backend is composed; missing host directories refuse; planning and attestation facts refuse (G-LIVE-ADAPTER)
  const f = fixture({ init: false }); assert.equal(initFences({ config: f.config, trustRoot: f.trustRoot, deps: f.deps }).ok, true)
  const { backend: _b, ...noBackend } = f.deps
  assert.equal((await start(f, { deps: noBackend })).code, 'SERVICE.HOST_DIR_MISSING', 'checked after the fences, before anything is served')
  assert.equal(initCustody({ config: f.config, deps: f.deps }).ok, true); assert.ok(f.P.hostDirs.every((d) => existsSync(d)))
  assert.equal((await start(f, { deps: noBackend })).code, 'SERVICE.GOLDEN_NOT_POLICY_IMAGE', 'no image sealed to the policy digest: nothing is served')
  const b = composeBackend({ authority: loadServicePolicy({ config: f.config, trustRoot: f.trustRoot, P: f.P }).authority, config: f.config, P: f.P })
  assert.deepEqual(await b.plan({}), { ok: false, code: 'SUPERVISOR.PLAN_NOT_COMPOSED' }); assert.equal(await b.attestationFacts(), null)
  assert.deepEqual(await composedPlan(), { ok: false, code: 'SUPERVISOR.PLAN_NOT_COMPOSED' }); assert.equal(await composedAttestationFacts(), null)
}

SCENARIOS.init = async () => {
  // init: custody and fences are created once and never overwritten; a half-existing store refuses; a missing root is never created
  const f = fixture({ init: false }); const { P } = f
  const c = initCustody({ config: f.config, deps: f.deps }); assert.equal(c.ok, true); assert.ok(c.created.includes(P.custody)); const bytes = readFileSync(P.custody, 'utf8')
  assert.deepEqual(initCustody({ config: f.config, deps: f.deps }), { ok: false, code: 'SERVICE.CUSTODY_ALREADY_INITIALIZED' }); assert.equal(readFileSync(P.custody, 'utf8'), bytes, 'untouched')
  writeFileSync(`${P.fences.review_supervisor}.journal`, 'x\n')
  assert.deepEqual(initFences({ config: f.config, trustRoot: f.trustRoot, deps: f.deps }), { ok: false, code: 'SERVICE.FENCE_ALREADY_INITIALIZED' }); assert.equal(existsSync(P.fences.worker_supervisor), false, 'all or none')
  rmSync(`${P.fences.review_supervisor}.journal`)
  const r = initFences({ config: f.config, trustRoot: f.trustRoot, deps: f.deps }); assert.equal(r.ok, true); const fb = readFileSync(P.fences.worker_supervisor, 'utf8'); const jb = readFileSync(`${P.fences.worker_supervisor}.journal`, 'utf8')
  assert.deepEqual(initFences({ config: f.config, trustRoot: f.trustRoot, deps: f.deps }), { ok: false, code: 'SERVICE.FENCE_ALREADY_INITIALIZED' }); assert.equal(readFileSync(P.fences.worker_supervisor, 'utf8'), fb); assert.equal(readFileSync(`${P.fences.worker_supervisor}.journal`, 'utf8'), jb)
  assert.equal(existsSync(P.policyState), false, 'initialization commits no policy revision')
  assert.deepEqual(initFences({ config: f.config, trustRoot: {}, deps: f.deps }), { ok: false, code: 'SERVICE.TRUST_ROOT_REFUSED' }, 'the fences are bound to a SIGNED policy')
  const g = fixture({ init: false }); const real = path.join(g.tmp, 'elsewhere'); mkdirSync(real); writeFileSync(path.join(real, 'policy.json'), readFileSync(g.P.policy)); rmSync(g.P.dir, { recursive: true }); symlinkSync(real, g.P.dir, 'junction')
  assert.deepEqual(initFences({ config: g.config, trustRoot: g.trustRoot, deps: g.deps }), { ok: false, code: 'SERVICE.SERVICE_DIR_MISSING' }, 'a service directory that is a link is not one'); assert.equal(writeStatus(g.P, 'refused', 'x', null), false); assert.deepEqual(readdirSync(real), ['policy.json'])
  rmSync(g.P.dir, { recursive: true })
  rmSync(g.root, { recursive: true }); assert.deepEqual(initCustody({ config: g.config, deps: g.deps }), { ok: false, code: 'SERVICE.ROOT_MISSING' }); assert.equal(existsSync(g.root), false, 'a wrong root is never made')
}

SCENARIOS.measure = async () => {
  // measure: names, the five value-pinned values, the executable and the closure digest, nothing else from the environment
  const f = fixture({ init: false }); process.env.DH3_V3Z_SENTINEL = 'sentinel-secret-value'; process.env.Path = process.env.PATH
  assert.deepEqual(measureRuntime({ config: f.config, deps: f.deps }), { ok: false, code: 'SERVICE.MEASURE_NEEDS_CLOSURE_PATHS' })
  const config = { ...f.config, measure_closure_paths: ['orchestrator/live'] }; const r = measureRuntime({ config, deps: f.deps }); assert.equal(r.ok, true)
  const m = r.report; assert.equal(m.node_version, process.version); assert.equal(m.exec_path, process.execPath); assert.equal(m.exec_sha256, createHash('sha256').update(readFileSync(process.execPath)).digest('hex'))
  assert.deepEqual(m.closure, { paths: ['orchestrator/live'], digest: closureDigest(V3, ['orchestrator/live']), hazards: [] })
  assert.ok(m.env_names.includes('DH3_V3Z_SENTINEL') && m.env_allow_candidate.includes('DH3_V3Z_SENTINEL'), 'the NAME is reported')
  assert.ok(!JSON.stringify(m).includes('sentinel-secret-value'), 'never a value outside the five'); assert.deepEqual(Object.keys(m.env_values).sort(), Object.keys(m.env_values).filter((k) => VALUE_PINNED_ENV.includes(k)).sort())
  assert.ok(m.env_allow_candidate.every((n) => !BASE_ENV_ALLOW.includes(n)))
  assert.deepEqual(read(f.P.measure), m, 'also written to service\\measure.json: Task Scheduler has no console'); assert.ok(JSON.stringify(m).length < 8192)
  const hz = measureRuntime({ deps: f.deps, config: { ...config, measure_closure_paths: ['does/not/exist'] } }); assert.deepEqual(hz.report.closure.hazards, ['MISSING:does/not/exist'])
  assert.equal(measureRuntime({ deps: f.deps, config: { ...config, test_plan: 1 } }).code, 'SERVICE.CONFIG_TEST_OPTION:test_plan')
  const tokenName = ['ghp', 'A'.repeat(30)].join('_') // a credential-shaped NAME (some tools export one) is never printed
  const t = measureRuntime({ config, deps: f.deps, env: { PATH: process.env.PATH, [tokenName]: 'x', DH3_V3Z_OTHER: 'y' } }).report
  assert.ok(!JSON.stringify(t).toUpperCase().includes(tokenName.toUpperCase()) && t.secret_shaped_names_omitted === 1 && t.env_names.includes('DH3_V3Z_OTHER') && t.env_names.includes('PATH'))
}

SCENARIOS.runmain = async () => {
  // runMain: usage, unreadable or invalid config, trust root read AFTER the config and recorded, modes dispatch; supervisor-main.mjs refuses cleanly with no installed root
  const f = fixture({ init: false }); const cfgFile = svc(f.tmp, 'config.json', JSON.stringify(f.config)); const reads = []
  const readTrustRoot = () => { reads.push(1); return { ok: true, root: f.trustRoot } }
  for (const argv of [[], [cfgFile, 'serve', 'x'], [cfgFile, 'bogus'], [cfgFile, 'toString']]) assert.deepEqual(await runMain(argv, { readTrustRoot }), { exit: 2, code: 'SERVICE.USAGE' }, JSON.stringify(argv))
  assert.deepEqual(await runMain([svc(f.tmp, 'missing.json')], { deps: f.deps, readTrustRoot }), { exit: 2, code: 'SERVICE.CONFIG_ACL_UNREADABLE' }, 'a file that is not there')
  writeFileSync(svc(f.tmp, 'dup.json'), '{"a":1,"a":2}'); assert.deepEqual(await runMain([svc(f.tmp, 'dup.json')], { deps: f.deps, readTrustRoot }), { exit: 2, code: 'SERVICE.CONFIG_UNREADABLE:JSON.DUPLICATE_KEY' })
  writeFileSync(svc(f.tmp, 'big.json'), `{"x":"${'a'.repeat(LIMITS.configBytes)}"}`); assert.deepEqual(await runMain([svc(f.tmp, 'big.json')], { deps: f.deps, readTrustRoot }), { exit: 2, code: 'SERVICE.CONFIG_UNREADABLE' })
  writeFileSync(svc(f.tmp, 'bad.json'), JSON.stringify({ ...f.config, allow_test_keys: true })); assert.deepEqual(await runMain([svc(f.tmp, 'bad.json')], { deps: f.deps, readTrustRoot }), { exit: 2, code: 'SERVICE.CONFIG_TEST_OPTION:allow_test_keys' })
  assert.equal(reads.length, 0, 'the owner root is not even read for a refused configuration')
  const nr = await runMain([cfgFile], { deps: f.deps, readTrustRoot: () => ({ ok: false, code: 'TRUST_ROOT.NOT_INSTALLED' }) }); assert.deepEqual(nr, { exit: 2, code: 'SERVICE.TRUST_ROOT_REFUSED:TRUST_ROOT.NOT_INSTALLED' }); assert.equal(read(f.P.status).code, nr.code)
  assert.deepEqual(await runMain([cfgFile], { deps: f.deps }), { exit: 2, code: 'SERVICE.TRUST_ROOT_REFUSED:NO_READER' }, 'no reader, no root')
  assert.equal(existsSync(f.P.policyState), false)
  const ic = await runMain([cfgFile, 'init-custody'], { deps: f.deps, readTrustRoot }); assert.equal(ic.exit, 0); assert.equal(reads.length, 0, 'init-custody needs no root')
  const m = await runMain([cfgFile, 'measure'], { deps: f.deps, readTrustRoot }); assert.deepEqual([m.exit, m.code], [2, 'SERVICE.MEASURE_NEEDS_CLOSURE_PATHS'])
  const iff = await runMain([cfgFile, 'init-fences'], { deps: f.deps, readTrustRoot }); assert.equal(iff.exit, 0); assert.equal(reads.length, 1)
  const again = await runMain([cfgFile, 'init-fences'], { deps: f.deps, readTrustRoot }); assert.deepEqual([again.exit, again.code], [2, 'SERVICE.FENCE_ALREADY_INITIALIZED'])
  const s = await runMain([cfgFile], { readTrustRoot, deps: f.deps }); assert.equal(s.exit, 0, JSON.stringify(s)); assert.equal(typeof s.service.close, 'function'); await s.service.close()
  // the real wrapper, as a child with an empty-ish environment: with no owner root installed it refuses at the trust root (or, on a host that has one installed, at the missing policy) and creates nothing else
  rmSync(f.P.status); rmSync(f.P.policy)
  const env = Object.fromEntries(['SystemRoot', 'windir', 'TEMP', 'TMP'].filter((k) => typeof process.env[k] === 'string').map((k) => [k, process.env[k]]))
  const before = readdirSync(f.P.dir).sort()
  const c = spawnSync(process.execPath, [path.join(V3, 'transports', 'supervisor', 'supervisor-main.mjs'), cfgFile], { env, encoding: 'utf8', windowsHide: true, timeout: 60_000 })
  assert.equal(c.status, 2, c.stderr); assert.match(c.stderr, /^SERVICE\.CONFIG_(NOT_IN_SERVICE_DIR|UNSUPPORTED_PLATFORM|PROGRAM_FILES_UNRELIABLE)\n$/, 'the real wrapper refuses at the config gate: this file is not under Program Files\\PatelRep\\dh3-service'); assert.equal(c.stdout, '')
  assert.deepEqual(readdirSync(f.P.dir).sort(), before, 'nothing at all was written under the root (no status file either)')
  const bad = spawnSync(process.execPath, [path.join(V3, 'transports', 'supervisor', 'supervisor-main.mjs')], { env, encoding: 'utf8', windowsHide: true, timeout: 60_000 }); assert.deepEqual([bad.status, bad.stderr], [2, 'SERVICE.USAGE\n'])
}

if (!CHILD)
  test('composed refusals (G-LIVE-ADAPTER): the supervisor handlers treat session planning and attestation facts that no production code provides as CERTAIN refusals, before anything runs', async () => {
  const w = inertWorker(); const g = (port, op) => ({ signal: new AbortController().signal, generation: 1, port, op })
  try {
    const h = createSupervisorHandlers({ authority: w.authority, backend: { ...w.backend, plan: composedPlan, attestationFacts: composedAttestationFacts }, testPlan: { units: { u: { argv: ['/usr/bin/true'], cwd: '.', timeout_ms: 60_000 } } }, custody: w.custody() }).worker_supervisor
    assert.deepEqual((await h.worker_lifecycle.ensure_worker({ task_id: 't1' }, g('worker_lifecycle', 'ensure_worker'))).body, { ok: true })
    await h.worker_git.prepare_worktree({ task_id: 't1', snapshot_ref: null, readonly: false }, g('worker_git', 'prepare_worktree'))
    await assert.rejects(h.worker_lifecycle.worker_attestation({ task_id: 't1' }, g('worker_lifecycle', 'worker_attestation')), (e) => e.code === 'WORKER.ATTESTATION_FACTS_UNAVAILABLE' && e.certain === true)
    const unit = { task_id: 't1', execution_id: 'x1', stage: 'implementing', model: 'claude-test', effort: null, prompt: 'p', resume: false, readonly: false, max_turns: null, timeout_ms: null }
    await assert.rejects(h.session_execution.run_unit(unit, g('session_execution', 'run_unit')), (e) => e.code === 'SUPERVISOR.PLAN_NOT_COMPOSED' && e.certain === true, 'no session is planned, so none can start')
  } finally { w.close() }
})

SCENARIOS.expiry = async () => {
  // M1: the signed policy's expiry is enforced while serving, by a short interval and by a clock that refuses every operation after it
  const f = fixture(); let now = Date.now(); const expiresAt = f.signed.policy.signed.expires_at
  const deps = { ...f.deps, clock: () => now, checkIntervalMs: 20 }
  const s = await start(f, { deps }); assert.equal(s.ok, true, JSON.stringify(s)); assert.equal(read(f.P.status).state, 'serving')
  now = expiresAt - 1; await new Promise((r) => setTimeout(r, 120)); assert.equal(read(f.P.status).state, 'serving', 'one millisecond before the expiry it still serves')
  now = expiresAt + 1; now = expiresAt + 5 * 24 * 3600_000 // a host that slept past it, or a clock that jumped
  const e = await Promise.race([s.expired, new Promise((r) => setTimeout(() => r('TIMEOUT'), 3000))]); assert.deepEqual(e, { code: 'SERVICE.POLICY_EXPIRED' })
  assert.deepEqual([read(f.P.status).state, read(f.P.status).code], ['refused', 'SERVICE.POLICY_EXPIRED']); await s.close() // idempotent
  now = Date.now(); const again = await start(f, { deps: { ...f.deps } }); assert.equal(again.ok, true, 'the endpoints were released by the expiry shutdown'); await again.close()
}
SCENARIOS.expirylive = async () => {
  // C-M1 through the REAL served pipe: after the policy expired a request with deadline_at = MAX_SAFE_INTEGER reaches neither the write fence nor a handler (the interval is long: only the guard acts)
  const f = fixture(); let now = Date.now(); const expiresAt = f.signed.policy.signed.expires_at
  const s = await start(f, { deps: { ...f.deps, clock: () => now, checkIntervalMs: 600_000 } }); assert.equal(s.ok, true, JSON.stringify(s))
  const A = loadServicePolicy({ config: f.config, trustRoot: f.trustRoot, P: f.P }).authority; const ep = f.deps.endpointFor(A.provisioning.roles.worker_supervisor.handle_id)
  const conn = createPipeConnector({ authority: A, launcher: process.execPath, timeoutMs: 5000 })
  const call = (req) => new Promise((resolve) => { const sock = conn.connect(ep, { expectedSid: sid(2) }); const dec = new FrameDecoder(MAX_RESPONSE_FRAME_BYTES); sock.on('error', () => resolve(null))
    sock.on('connect', () => sock.write(encodeFrame({ v: FRAME_VERSION, type: 'request', id: randomBytes(16).toString('hex'), role: 'worker_supervisor', args: {}, ...req }, MAX_REQUEST_FRAME_BYTES)))
    sock.on('data', (d) => { for (const fr of dec.push(d)) { resolve(fr); sock.destroy() } }); setTimeout(() => resolve('TIMEOUT'), 8000) })
  const read = { port: 'worker_lifecycle', op: 'worker_liveness', deadline_at: Number.MAX_SAFE_INTEGER }; const write = { port: 'worker_lifecycle', op: 'ensure_worker', args: { task_id: 't1' }, deadline_at: Number.MAX_SAFE_INTEGER, generation: { n: 1 } }
  const live = await call({ ...read, deadline_at: Date.now() + 60_000 }); assert.equal(live?.type, 'error', JSON.stringify(live)); assert.notEqual(live.code, 'SERVICE.EXPIRED', 'before the expiry the request reaches the handler: ' + live.code)
  now = expiresAt + 1
  const r = await call(read); assert.deepEqual([r?.type, r?.code], ['error', 'SERVICE.EXPIRED'], JSON.stringify(r)); const w = await call(write); assert.deepEqual([w?.refused, w?.code], [true, 'SERVICE.REFUSED.FENCE:SERVICE.EXPIRED'], JSON.stringify(w))
  await s.close()
}
SCENARIOS.golden = async () => {
  // C-M2: the image that boots is the image the signed policy names: sealed digest AND the file on disk, at start and again before every boot (ensure_worker re-hashes the file)
  const A = Buffer.from(`golden image A ${randomBytes(8).toString('hex')}`); const B = Buffer.from(`golden image B ${randomBytes(8).toString('hex')}`); const shaA = sha256(A); const shaB = sha256(B)
  const noBackend = (f) => { const { backend: _b, ...d } = f.deps; return d }
  const ctx = { signal: new AbortController().signal, generation: 1, port: 'worker_lifecycle', op: 'ensure_worker' }
  const f1 = fixture({ image: { policy: A, file: A, sealed: shaA } }); const s1 = await start(f1, { deps: noBackend(f1) }); assert.equal(s1.ok, true, 'all three match: the start passes this stage ' + JSON.stringify(s1))
  const boot = () => s1.handlers.worker_supervisor.worker_lifecycle.ensure_worker({ task_id: 't1' }, ctx)
  const before = (await boot()).body; assert.equal(before.ok, false); assert.notEqual(before.code, 'WORKER.GOLDEN_UNVERIFIED', 'the image is accepted; the boot then stops at the missing QEMU: ' + before.code)
  chmodSync(f1.goldenFile, 0o666); writeFileSync(f1.goldenFile, B); chmodSync(f1.goldenFile, 0o444) // the image changes after the start
  const after = (await boot()).body; assert.deepEqual([after.ok, after.code], [false, 'WORKER.GOLDEN_UNVERIFIED'], 'the boot request re-hashes the file and refuses'); await s1.close()
  const f2 = fixture({ image: { policy: A, file: B, sealed: shaA } }); assert.equal((await start(f2, { deps: noBackend(f2) })).code, 'SERVICE.GOLDEN_NOT_POLICY_IMAGE', 'sealed equals the policy but the file differs')
  const f3 = fixture({ image: { policy: A, file: A, sealed: shaB } }); assert.equal((await start(f3, { deps: noBackend(f3) })).code, 'SERVICE.GOLDEN_NOT_POLICY_IMAGE', 'the file equals the policy but the sealed digest differs')
  const f4 = fixture({ image: { policy: A, file: B, sealed: shaB } }); assert.equal((await start(f4, { deps: noBackend(f4) })).code, 'SERVICE.GOLDEN_NOT_POLICY_IMAGE', 'sealed and file agree with each other but not with the policy')
}
SCENARIOS.exception = async () => {
  // L6: an exception while starting is a refusal with a status, never a stack trace; init-fences validates the runtime before writing
  const f = fixture({ init: false }); assert.equal(initFences({ config: f.config, trustRoot: f.trustRoot, deps: f.deps }).ok, true); assert.equal(initCustody({ config: f.config, deps: f.deps }).ok, true)
  const r = await start(f, { deps: { ...f.deps, endpointFor: () => { throw new Error('boom') } } }); assert.deepEqual([r.ok, r.code], [false, 'SERVICE.UNEXPECTED']); assert.equal(read(f.P.status).code, 'SERVICE.UNEXPECTED')
  const g = fixture({ init: false }); process.env.NODE_OPTIONS = '--no-warnings'
  assert.deepEqual(initFences({ config: g.config, trustRoot: g.trustRoot, deps: g.deps }), { ok: false, code: 'SERVICE.RUNTIME_REFUSED:RUNTIME.ENV_REFUSED' }); assert.equal(existsSync(g.P.fences.worker_supervisor), false, 'nothing was written')
}

SCENARIOS.watch = async () => {
  // 5h B-2: the activation watch as production wires it (`acceptance: null`, so no acceptance block is entered): with an account that gets no "active" answer the watch stops the held VM after 150 seconds, and the status file
  // follows it (a code while the stop is not proven, none afterwards); close() ends the timer first and nothing is written after "stopped". The interval and the monotonic clock are replaced for the time of this scenario only
  // (it runs in its own child process); every other interval goes to the real function.
  const f = fixture(); const w = inertWorker(); const deps = { ...f.deps, admission: admissionOf(async () => 'ACTIVATION.NOT_ACTIVE'), backend: w.backend }
  const realSI = globalThis.setInterval; const realCI = globalThis.clearInterval; const own = Object.getOwnPropertyDescriptor(performance, 'now'); const realNow = performance.now.bind(performance)
  let frozen = false; let T = 0; const caught = []
  globalThis.setInterval = (fn, ms, ...a) => { if (ms === 5000) { const h = { fn, ms, unrefd: false, cleared: false, unref() { h.unrefd = true; return h } }; caught.push(h); return h } return realSI(fn, ms, ...a) }
  globalThis.clearInterval = (h) => { if (caught.includes(h)) { h.cleared = true; return undefined } return realCI(h) }
  Object.defineProperty(performance, 'now', { value: () => (frozen ? T : realNow()), configurable: true, writable: true })
  try {
    const s = await startService({ config: f.config, trustRoot: f.trustRoot, deps }); assert.equal(s.ok, true, JSON.stringify(s))
    assert.equal(caught.length, 1, 'exactly one interval of 5 seconds was started while serving, and none was started in an acceptance block (acceptance is null here)'); const timer = caught[0]; assert.equal(timer.unrefd, true, 'it does not keep the process alive')
    const status = () => read(f.P.status); assert.deepEqual([status().state, status().code, status().revision], ['serving', null, f.signed.revision])
    assert.equal((await w.backend.vm.start({ instanceId: 'i-watch' })).ok, true); assert.notEqual(await w.backend.vm.record(), null, 'a VM is held')
    frozen = true; T = realNow(); const t0 = T; let at = 0; const to = async (sec) => { for (let x = at + 5; x <= sec; x += 5) { T = t0 + x * 1000; at = x; await timer.fn() } }
    await to(150); assert.notEqual(await w.backend.vm.record(), null, 'refused for 145 seconds: the VM runs'); assert.equal(status().code, null)
    w.knobs.vmStopUnproven = true
    await to(155); assert.notEqual(await w.backend.vm.record(), null, 'the stop did not prove the end of the VM: the record stays')
    assert.deepEqual([status().state, status().code, status().revision], ['serving', 'SUPERVISOR.STOP_UNPROVEN', f.signed.revision], 'the watch writes the code with the revision of the policy')
    w.knobs.vmStopUnproven = false; await to(160); assert.deepEqual([status().state, status().code, status().revision], ['serving', null, f.signed.revision], 'measured gone at the next try: no code')
    await s.close(); assert.equal(timer.cleared, true, 'close ends the timer'); const last = status(); assert.deepEqual([last.state, last.code], ['stopped', null])
    assert.equal((await w.backend.vm.start({ instanceId: 'i-late' })).ok, true); const held = await w.backend.vm.record(); assert.notEqual(held, null)
    await to(400); assert.deepEqual(status(), last, 'nothing is written after "stopped"'); assert.equal(await w.backend.vm.record(), held, 'a closed watch stops nothing, however long a VM is refused')
  } finally {
    globalThis.setInterval = realSI; globalThis.clearInterval = realCI; if (own) Object.defineProperty(performance, 'now', own); else delete performance.now
  }
}

if (CHILD) {
  try { await SCENARIOS[process.argv[3]](); process.stdout.write('CHILD_OK\n'); process.exit(0) } catch (e) { process.stderr.write(`${e?.stack ?? e}\n`); process.exit(1) }
}
const runChild = (name) => {
  const env = Object.fromEntries(['SystemRoot', 'windir', 'TEMP', 'TMP', 'TMPDIR'].filter((k) => typeof process.env[k] === 'string').map((k) => [k, process.env[k]])); env.PATH = path.dirname(process.execPath) // an absolute, single-entry PATH
  const r = spawnSync(process.execPath, [fileURLToPath(import.meta.url), 'v3z-child', name], { env, encoding: 'utf8', windowsHide: true, timeout: 150_000 })
  assert.equal(r.status, 0, `scenario ${name}: ${r.stderr.slice(0, 3000)}`); assert.equal(r.stdout, 'CHILD_OK\n')
}
test('start: the refusal ORDER, one fixed code per stage, the stored revision committed only after serving, nothing left behind by a refusal', () => runChild('order'))
test('start under the policy of M1 (15 roles, none above the ceiling): the supervisors serve; a role within M1 that the policy does not provision refuses with its own code (doc 94 D6)', () => { runChild('m1'); runChild('m1missing') })
test('start: a root that was never prepared creates nothing, a refused start writes a status only where service\\ already exists, the status code is always fixed', () => runChild('unprepared'))
test('start (production composition): the real VM backend is composed; missing host directories refuse; planning and attestation facts refuse (G-LIVE-ADAPTER)', () => runChild('compose'))
test('5h B-2 the watch as production wires it (acceptance null): an account without an active answer has its held VM stopped after 150 seconds, the status file shows the unproven stop and its end, close ends the timer first', () => runChild('watch'))
test('init: custody and fences are created once and never overwritten; a half-existing store refuses; a missing root is never created', () => runChild('init'))
test('measure: names, the five value-pinned values, the executable and the closure digest, nothing else from the environment', () => runChild('measure'))
test('runMain: usage, unreadable or invalid config, trust root read AFTER the config and recorded, modes dispatch; supervisor-main.mjs refuses cleanly with no installed root', () => runChild('runmain'))

test('expiry while serving (M1) and exceptions (L6), in a child with the pinned runtime', () => { runChild('expiry'); runChild('exception') })
test('golden image, real files (C-M2): matches at start, a differing file or sealed digest is refused, a changed image is refused at the boot request', () => runChild('golden'))
test('expiry through the served pipe (C-M1): a MAX deadline reaches neither the fence nor a handler', () => runChild('expirylive'))

test('root gate (M2): the root must be exactly the running account\'s profile root, behind a protected DACL, in every mode, before anything is read or written', async () => {
  const tmp = tmpdir(); const root = path.join(tmp, 'AppData', 'Local', 'PatelRep', 'dh3'); mkdirSync(path.join(root, 'service'), { recursive: true })
  const cfg = (o = {}) => ({ schema: 'patelrep.developer-harness-v3.supervisor-service', version: 1, root, worker_id: 'w1', vm: { ram_mb: 2048, cpus: 2, accel: 'tcg' }, policy_pin: 'a'.repeat(64), unit_plan: { units: {} }, ...o })
  const gate = (o = {}, c = {}) => verifyServiceRoot(cfg(c), { collect: fakeCollect(tmp, o) }) // a new object each time: no cached answer
  assert.equal(gate(), null)
  assert.equal(gate({ running: null }), 'SERVICE.ROOT_ACCOUNT_UNKNOWN'); assert.equal(gate({ running: { sid: 'dh3-worker', profile_path: tmp } }), 'SERVICE.ROOT_ACCOUNT_UNKNOWN', 'a name is not an identity')
  assert.equal(verifyServiceRoot(cfg(), { collect: { ...fakeCollect(tmp), running: () => ({ sid: RUN, profile_path: path.join(tmp, 'other') }) } }), 'SERVICE.ROOT_NOT_PROFILE_ROOT', 'inside ANOTHER profile is not the running account\'s own')
  assert.equal(verifyServiceRoot(cfg({ root: path.join(tmp, 'AppData', 'Local', 'PatelRep', 'dh3') }), { collect: fakeCollect(path.join(tmp, 'AppData')) }), 'SERVICE.ROOT_NOT_PROFILE_ROOT')
  const missing = path.join(tmp, 'x', 'AppData', 'Local', 'PatelRep', 'dh3'); assert.equal(verifyServiceRoot(cfg({ root: missing }), { collect: fakeCollect(path.join(tmp, 'x')) }), 'SERVICE.ROOT_MISSING')
  assert.equal(gate({ acl: null }), 'SERVICE.ROOT_UNREADABLE'); assert.equal(gate({ facts: null }), 'SERVICE.ROOT_UNREADABLE')
  assert.equal(gate({ acl: { user_sid: sid(8), items: [] } }), 'SERVICE.ROOT_ACCOUNT_MISMATCH', 'the two sources of the running SID must agree')
  assert.equal(gate({ facts: { protected: false, reparse_below: [], real_path_ok: true } }), 'SERVICE.ROOT_UNSAFE:ROOT.DACL_NOT_PROTECTED'); assert.equal(gate({ facts: { protected: true, reparse_below: [], real_path_ok: false } }), 'SERVICE.ROOT_UNSAFE:ROOT.PATH_THROUGH_REPARSE_POINT')
  assert.equal(gate({ aces: [ace(RUN), ace(SYSTEM_SID), ace(GROUP_SIDS.users)] }), 'SERVICE.ROOT_GRANTS_OTHER_PRINCIPAL'); assert.match(gate({ aces: [ace(RUN)] }), /^SERVICE\.ROOT_UNSAFE:ROOT\.NO_FULL_CONTROL:root:S-1-5-18$/, 'the account and SYSTEM are required')
  assert.equal(gate({ aces: [ace(RUN), ace(SYSTEM_SID), ace(sid(9))] }), 'SERVICE.ROOT_GRANTS_OTHER_PRINCIPAL', 'C-M2: the owner\'s own entry (doc 78 today) is refused until `accounts.mjs worker-root-plan` removes it')
  assert.equal(gate({ aces: [ace(RUN), ace(SYSTEM_SID), ace(GROUP_SIDS.administrators)] }), null, 'Administrators are allowed, not required')
  assert.equal(verifyServiceRoot(cfg(), { collect: undefined, platform: 'linux' }), 'SERVICE.ROOT_UNSUPPORTED_PLATFORM', 'production collectors exist for Windows only')
  assert.equal(serviceConfigProblem({ ...cfg(), owner_sid: sid(9) }, { platform: process.platform }), 'SERVICE.CONFIG_UNKNOWN_KEY:owner_sid', 'C-M2: there is no owner_sid')
  // every mode refuses before it reads or writes under the root (no status file either)
  const bad = { ...fakeCollect(tmp), running: () => ({ sid: RUN, profile_path: path.join(tmp, 'other') }) }; const file = svc(tmp, 'config.json', JSON.stringify(cfg()))
  const before = readdirSync(path.join(root, 'service'))
  for (const mode of ['serve', 'measure', 'init-custody', 'init-fences']) assert.deepEqual(await runMain([file, mode], { readTrustRoot: () => assert.fail('no root read'), deps: { collect: bad } }), { exit: 2, code: 'SERVICE.ROOT_NOT_PROFILE_ROOT' }, mode)
  assert.deepEqual(readdirSync(path.join(root, 'service')), before, 'nothing written'); assert.deepEqual(initCustody({ config: cfg(), deps: { collect: bad } }), { ok: false, code: 'SERVICE.ROOT_NOT_PROFILE_ROOT' })
  assert.deepEqual(await startService({ config: cfg(), trustRoot: {}, deps: { collect: bad } }), { ok: false, code: 'SERVICE.ROOT_NOT_PROFILE_ROOT' }); assert.equal(existsSync(path.join(root, 'service', 'status.json')), false)
})

test('production wiring (L4) and codes (L3): only supervisor-main.mjs imports the service entry and it passes no seam; the entry holds no long expiry timer', () => {
  const importers = []; const walk = (d) => { for (const e of readdirSync(d, { withFileTypes: true })) { const p = path.join(d, e.name); if (e.isDirectory()) { if (e.name !== 'tests' && e.name !== 'node_modules') walk(p) } else if (e.name.endsWith('.mjs') && /service-entry\.mjs'/.test(readFileSync(p, 'utf8'))) importers.push(path.relative(V3, p).replace(/\\/g, '/')) } }; walk(V3)
  assert.deepEqual(importers, ['transports/supervisor/supervisor-main.mjs'])
  const main = readFileSync(path.join(V3, 'transports', 'supervisor', 'supervisor-main.mjs'), 'utf8').replace(/\/\/[^\n]*/g, '')
  assert.ok(main.includes('runMain(process.argv.slice(2), { readTrustRoot: readInstalledTrustRoot })') && !/deps|testTrustRoot|collect|clock|launcher|endpoint/i.test(main), 'no test seam reaches the production wrapper')
  const code = (f) => readFileSync(path.join(V3, 'transports', f), 'utf8').replace(/\/\/[^\n]*/g, ''); const common = code('service-common.mjs'); const both = code('service-entry.mjs') + common
  assert.ok(/setInterval\(/.test(common) && !/setTimeout\(/.test(both), 'a short interval, never one long timer (setTimeout overflows above 24.8 days)'); assert.ok(!/testTrustRoot/.test(both) && !/MAX_SAFE_INTEGER/.test(both), 'F7: the real clock only: no MAX timestamp is made by the entry')
  const tokenName = ['ghp', 'A'.repeat(30)].join('_'); assert.equal(serviceConfigProblem({ [tokenName]: 1 }, { platform: 'win32' }), 'SERVICE.CONFIG_UNKNOWN_KEY:?', 'a credential-shaped key is never echoed')
})

test('config file gate (C-M2): only Program Files\\PatelRep\\dh3-service\\<name>.json, administrator-only for the whole chain, one link, checked before it is parsed', async () => {
  const tmp = tmpdir(); const file = svc(tmp, 'w1.json', '{}'); const g = (o = {}, p = file) => verifyConfigFile(p, { collect: fakeCollect(tmp, o), platform: process.platform })
  assert.equal(g(), null)
  assert.equal(g({ pf: null }), 'SERVICE.CONFIG_PROGRAM_FILES_UNRELIABLE'); assert.equal(g({}, path.join(tmp, 'w1.json')), 'SERVICE.CONFIG_NOT_IN_SERVICE_DIR'); assert.equal(g({}, svc(tmp, 'W1.JSON.txt', '{}')), 'SERVICE.CONFIG_NOT_IN_SERVICE_DIR')
  assert.equal(g({ cfgAces: [ace(ADM), ace(SYSTEM_SID), ace(RUN)] }), 'SERVICE.CONFIG_ACL:ACL.NON_ADMIN_WRITE:' + RUN, 'writable by the service account itself: refused'); assert.match(g({ acl: null }), /^SERVICE\.CONFIG_ACL_UNREADABLE$/)
  assert.equal(g({ acl: { user_sid: RUN, items: [{ path: file, reparse: false, owner: RUN, aces: [ace(ADM)] }, { path: 'x', reparse: false, owner: ADM, aces: [] }, { path: 'y', reparse: false, owner: ADM, aces: [] }] } }).startsWith('SERVICE.CONFIG_ACL:ACL.OWNER_NOT_ADMIN'), true)
  const link = path.join(path.dirname(file), 'l.json'); try { writeFileSync(path.join(tmp, 't.txt'), '{}'); require_link(path.join(tmp, 't.txt'), link); assert.equal(g({}, link), 'SERVICE.CONFIG_NOT_A_SINGLE_REGULAR_FILE', 'a hard link') } catch (e) { if (e instanceof assert.AssertionError) throw e }
  assert.equal(verifyConfigFile(file, { platform: 'linux' }), 'SERVICE.CONFIG_UNSUPPORTED_PLATFORM')
  assert.deepEqual(await runMain([file], { deps: { collect: fakeCollect(tmp, { cfgAces: [ace(ADM), ace(RUN)] }) } }), { exit: 2, code: 'SERVICE.CONFIG_ACL:ACL.NON_ADMIN_WRITE:' + RUN }, 'in every mode, before the file is parsed (its content is not even valid)')
  for (const m of ['measure', 'init-custody', 'init-fences']) assert.equal((await runMain([file, m], { deps: { collect: fakeCollect(tmp, { cfgAces: [ace(ADM), ace(RUN)] }) } })).exit, 2, m)
})

test('golden image (C-M2): the sealed digest and the image that boots must equal the signed policy\'s worker.image_sha256', async () => {
  const sealedOk = 'a'.repeat(64); const vm = { golden: async () => ({ path: 'g', sealed_sha256: sealedOk, read_only: true }), other: 1 }
  assert.equal((await policyBoundGolden(vm, { image_sha256: sealedOk }).golden()).sealed_sha256, sealedOk)
  assert.equal((await policyBoundGolden(vm, { image_sha256: 'b'.repeat(64) }).golden()).sealed_sha256, null, 'a sealed image the policy does not name is withheld: the handlers then refuse every boot'); assert.equal(policyBoundGolden(vm, {}).other, 1)
  assert.equal((await policyBoundGolden({ golden: async () => null }, { image_sha256: sealedOk }).golden()).sealed_sha256, null)
})

test('expiry guard (C-M1): after the policy expires a request carrying deadline_at = MAX_SAFE_INTEGER is refused before the fence and before any handler; a request in flight is aborted at expiry', async () => {
  const calls = { fence: 0, handler: 0 }; const notAfter = Date.now() + 1200
  const fence = { admit: () => { calls.fence += 1; return { ok: true, generation: 1 } } }
  const handlers = { worker_lifecycle: { worker_liveness: async (a, ctx) => { calls.handler += 1; if (a.hang) await new Promise((r) => ctx.signal.addEventListener('abort', r, { once: true })); return { status: 200, body: { ok: true } } }, ensure_worker: async () => { calls.handler += 1; return { status: 200, body: { ok: true } } } } }
  const g = expiryGuard({ fence, handlers, notAfter }); const svcX = createAccountService({ admission: OPEN, role: 'worker_supervisor', account: 'dh3-worker', handlers: g.handlers, fence: g.fence, clientVerifier: { verify: async () => ({ ok: true }) } })
  const endpoint = process.platform === 'win32' ? `\\\\.\\pipe\\v3z-expiry-${randomBytes(4).toString('hex')}` : path.join(tmpdir(), 'expiry.sock'); await svcX.listen(endpoint)
  const call = (req) => new Promise((resolve) => { const sock = net.connect(endpoint); const dec = new FrameDecoder(MAX_RESPONSE_FRAME_BYTES); sock.on('connect', () => sock.write(encodeFrame({ v: FRAME_VERSION, type: 'request', id: randomBytes(16).toString('hex'), role: 'worker_supervisor', args: {}, ...req }, MAX_REQUEST_FRAME_BYTES))); sock.on('data', (d) => { for (const f of dec.push(d)) { resolve(f); sock.destroy() } }); sock.on('error', () => resolve(null)) })
  try {
    const read = { port: 'worker_lifecycle', op: 'worker_liveness', deadline_at: Number.MAX_SAFE_INTEGER }
    const t0 = Date.now(); const inflight = call({ ...read, deadline_at: Date.now() + 60_000, args: { hang: true } }); await new Promise((r) => setTimeout(r, 300)); assert.equal(calls.handler, 1, 'running: ' + JSON.stringify(calls))
    const e = await inflight; assert.equal(e?.type, 'error'); assert.equal(e.code, 'SERVICE.EXPIRED', 'aborted at the expiry'); assert.ok(Date.now() - t0 >= 900 && Date.now() - t0 < 4000, 'bounded by the expiry, not by its own deadline')
    const before = { ...calls }
    const r = await call(read); assert.deepEqual([r.type, r.code, r.refused], ['error', 'SERVICE.EXPIRED', true], 'a read with the MAX deadline'); assert.deepEqual(calls, before)
    const w = await call({ port: 'worker_lifecycle', op: 'ensure_worker', deadline_at: Number.MAX_SAFE_INTEGER, generation: { n: 1 } }); assert.equal(w.refused, true); assert.equal(w.code, 'SERVICE.REFUSED.FENCE:SERVICE.EXPIRED', 'refused before fence admission'); assert.deepEqual(calls, before, 'neither the fence nor a handler ran')
  } finally { await svcX.close({ graceMs: 50 }) }
})

test('expiry guard (timer race): a handler ended by the expiry timer is refused even when the clock still reads just before the expiry', async () => {
  const now = 1_000_000; const g = expiryGuard({ fence: null, notAfter: now + 20, clock: () => now, handlers: { p: {
    hang: async (a, ctx) => { await new Promise((r) => { ctx.signal.addEventListener('abort', r, { once: true }); setTimeout(r, 1000) }); return { status: 200 } }, quick: async () => ({ status: 200 }) } } })
  await assert.rejects(g.handlers.p.hang({}), (e) => e.code === 'SERVICE.EXPIRED' && !('certain' in e), 'the handler ran: never "certainly nothing happened"')
  assert.deepEqual(await g.handlers.p.quick({}), { status: 200 }, 'an answer given before the timer fires is kept')
})

test('expiry guard: a write that was carried out while the policy expired is answered as uncertain; only a handler that was never entered is a certain refusal', async () => {
  let effects = 0; let now = 1000; const g = expiryGuard({ fence: null, notAfter: 5000, clock: () => now, handlers: { p: { write: async () => { effects += 1; now = 5000; return { status: 200, body: {} } }, own: async () => { throw Object.assign(new Error('x'), { code: 'HANDLER.REFUSED', certain: true }) } } } })
  await assert.rejects(g.handlers.p.own({}), (e) => e.code === 'HANDLER.REFUSED' && e.certain === true, 'a refusal of the handler itself keeps its own mark')
  await assert.rejects(g.handlers.p.write({}), (e) => e.code === 'SERVICE.EXPIRED' && !('certain' in e)); assert.equal(effects, 1)
  await assert.rejects(g.handlers.p.write({}), (e) => e.code === 'SERVICE.EXPIRED' && e.certain === true); assert.equal(effects, 1, 'after the expiry the handler is not entered')
})

test('everything the service executes or trusts (F3) and the acceptance surface (F6): the gate checks QEMU, its DLL directory, the image and the seal; the acceptance handlers expire too', async () => {
  const tmp = tmpdir(); const root = path.join(tmp, 'AppData', 'Local', 'PatelRep', 'dh3'); const L = layout(root); mkdirSync(path.join(root, 'service'), { recursive: true }); mkdirSync(path.dirname(L.qemu), { recursive: true }); mkdirSync(path.dirname(L.worker('w1').golden), { recursive: true })
  writeFileSync(L.qemu, 'q'); writeFileSync(L.qemuImg, 'i'); writeFileSync(L.worker('w1').golden, 'g'); writeFileSync(path.join(root, 'service', 'golden-sealed.json'), '{}')
  const cfg = () => ({ schema: 'patelrep.developer-harness-v3.supervisor-service', version: 1, root, worker_id: 'w1', vm: { ram_mb: 2048, cpus: 2, accel: 'tcg' }, policy_pin: 'a'.repeat(64), unit_plan: { units: {} } })
  const gate = (o = {}) => verifyServiceRoot(cfg(), { collect: fakeCollect(tmp, o) })
  assert.equal(gate(), null)
  for (const [name, p] of [['qemu directory', path.dirname(L.qemu)], ['qemu', L.qemu], ['qemu-img', L.qemuImg], ['golden image', L.worker('w1').golden], ['seal', path.join(root, 'service', 'golden-sealed.json')], ['service', path.join(root, 'service')]]) {
    assert.equal(gate({ pathAces: (x) => (x === p ? [ace(RUN), ace(SYSTEM_SID), ace(sid(9))] : undefined) }), 'SERVICE.ROOT_GRANTS_OTHER_PRINCIPAL', name + ': another principal on it')
    assert.equal(gate({ pathAces: (x) => (x === p ? [ace(RUN)] : undefined) }).startsWith('SERVICE.ROOT_UNSAFE:ROOT.NO_FULL_CONTROL'), true, name + ': missing the SYSTEM entry')
    assert.equal(gate({ badChain: (x) => x === p }), 'SERVICE.ROOT_UNSAFE:ROOT.PATH_THROUGH_REPARSE_POINT', name + ': reached through a link')
  }
  { const c = fakeCollect(tmp); delete c.chainOk; assert.equal(verifyServiceRoot(cfg(), { collect: c }), 'SERVICE.ROOT_UNSAFE:ROOT.PATH_THROUGH_REPARSE_POINT', 'D5: a collector without a link check is a refusal, not a skip') }
  // F6: the acceptance surface's handlers (no fence) expire too
  const calls = { n: 0 }; let now = 1000; const g = expiryGuard({ fence: null, handlers: { worker_lifecycle: { worker_liveness: async () => { calls.n += 1; return { status: 200, body: {} } } } }, notAfter: 5000, clock: () => now })
  assert.equal(g.fence, null); assert.equal((await g.handlers.worker_lifecycle.worker_liveness({}, {})).status, 200); now = 5000
  await assert.rejects(g.handlers.worker_lifecycle.worker_liveness({}, {}), (e) => e.code === 'SERVICE.EXPIRED' && e.certain === true); assert.equal(calls.n, 1)
  assert.ok(/handlers: expiryGuard\(\{ fence: null, handlers: handlers\.worker_supervisor, notAfter, clock \}\)\.handlers/.test(readFileSync(path.join(V3, 'transports', 'supervisor', 'supervisor-service.mjs'), 'utf8')), 'the acceptance surface is served through the guard')
})
