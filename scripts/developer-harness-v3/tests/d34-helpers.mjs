// D3.4 test helpers shared by the multi-process tests (not a test file). Test keys only.
import { spawn, spawnSync } from 'node:child_process'
import { mkdtempSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createHash, randomBytes } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { OPS } from '../orchestrator/issuer/issuer-core.mjs'
import { issuerEndpoint } from '../orchestrator/issuer/ipc.mjs'
import { createIssuerClient } from '../orchestrator/issuer/issuer-client.mjs'
import { generateIssuerKey } from '../orchestrator/issuer/key-custody.mjs'
import { ISSUER_ROLE_OF_IDENTITY } from '../orchestrator/live/custody.mjs'
import { liveAuthorityFromPolicy } from '../orchestrator/live/policy-authority.mjs'
import { BASE_ENV_ALLOW, VALUE_PINNED_ENV, closureDigest } from '../orchestrator/live/trusted-runtime.mjs'
import { MAX_POLICY_TTL_MS, SIGNED_POLICY_SCHEMA, SIGNED_POLICY_VERSION, buildPolicyBundle, loadSignedPolicy, policyRevision } from '../authority/contract.mjs'
import { testTrustRoot } from '../authority/trust-root.mjs'
import { makeTestPolicy } from '../orchestrator/sim/harness.mjs'
import { SYNTH_ACCOUNTS, TEST_ROOT_KEY_ID, keyPair, liveAuthorityFixture, signStatement } from './support/signed-policy.mjs'
import { kernelPipeStub } from './support/pipe-stub.mjs'

export const HERE = path.dirname(fileURLToPath(import.meta.url))
export const ORCH = path.join(HERE, '..', 'orchestrator')
export const tmp = (p = 'dh34-') => mkdtempSync(path.join(os.tmpdir(), p))
// The environment of every child that must pass the runtime check of the signed policy: only names the check allows (no NODE_*), PATH = the folder of this Node program (an absolute search path).
export const CHILD_ENV = { PATH: path.dirname(process.execPath), SYSTEMROOT: process.env.SYSTEMROOT, SystemRoot: process.env.SystemRoot, TEMP: process.env.TEMP, TMP: process.env.TMP }
// The environment of the simulated controllers that the tests start without issuers: CHILD_ENV plus NODE_NO_WARNINGS, so that a warning of the Node version (node:sqlite is experimental in some) never reaches stderr, where a refusal must be exactly LOCK.HELD.
// CHILD_ENV itself stays as it is: the runtime pin of the issuers is measured with it (the multi-process test keeps it).
export const CONTROLLER_ENV = { ...CHILD_ENV, NODE_NO_WARNINGS: '1' }
let pinned = null
/** The runtime pin that fits a child started with CHILD_ENV and this Node program (the way tests/support/reader-fixture.mjs pins its process). The environment is the one the child sees: the system adds names of its own (Windows: USERNAME, WINDIR, ...). */
export const childRuntimePin = () => {
  if (pinned) return structuredClone(pinned); const V3 = path.join(HERE, '..')
  const seen = spawnSync(process.execPath, ['-p', 'JSON.stringify(process.env)'], { env: CHILD_ENV, encoding: 'utf8', timeout: 20_000 }); if (seen.status !== 0) throw new Error('the child environment cannot be measured')
  const env = JSON.parse(seen.stdout); const names = Object.keys(env)
  pinned = { node_version: process.version, exec_path: process.execPath, exec_sha256: createHash('sha256').update(readFileSync(process.execPath)).digest('hex'), exec_argv: [],
    env_allow: names.filter((n) => !BASE_ENV_ALLOW.includes(n.toUpperCase())).map((n) => n.toUpperCase()), env_values: Object.fromEntries(names.filter((n) => VALUE_PINNED_ENV.includes(n.toUpperCase())).map((n) => [n.toUpperCase(), env[n]])),
    closure: { paths: ['orchestrator/live'], digest: closureDigest(V3, ['orchestrator/live']) } }
  return structuredClone(pinned)
}

/**
 * Gamma E-5: the SIGNED test policy of a harness root (created once, reloaded on restart): the D3.4 test issuer keys (plus test keys for the two identities the sim policy lacks), a synthetic owner root, and a
 * live authority whose provisioning record carries every custody class with per-root handles and whose pipe-helper pin is the kernel-simulation stub. Pass `makePolicy` to createHarness.
 */
export function signedTestPolicy(root, { accounts: provisioned = SYNTH_ACCOUNTS, without = [], runtime = childRuntimePin() } = {}) { // `without`: roles left out of the provisioning record (the one difference between a pair of policies in a test); `runtime`: the pin of the policy (default: the issuer child of this helper)
  const keyDir = path.join(root, 'keys-outside-repo'); mkdirSync(keyDir, { recursive: true }); const file = path.join(root, 'signed-policy.json')
  if (!existsSync(file)) {
    const base = makeTestPolicy({ keyDir }); const trusted_keys = structuredClone(base.bundle.trusted_keys); const keyIds = { ...base.keyIds }
    for (const identity of ['task_ingress', 'trusted_publisher']) { const g = generateIssuerKey({ identity, keyId: `test-${identity.replace(/_/g, '-')}`, keyDir, notBefore: '2026-01-01T00:00:00Z', notAfter: '2027-12-31T00:00:00Z', test: true }); if (!g.ok) throw new Error(g.code); const { key_id, ...rest } = g.entry; trusted_keys[key_id] = rest; keyIds[identity] = key_id }
    const tag = randomBytes(3).toString('hex'); const accounts = structuredClone(provisioned); for (const r of Object.values(accounts.roles)) r.handle_id = `${r.handle_id}-${tag}`; for (const r of without) delete accounts.roles[r]
    const stub = kernelPipeStub(root, { sids: Object.fromEntries(Object.values(accounts.roles).map((r) => [r.handle_id, r.sid])), controllerSid: accounts.controller_sid })
    const contract = structuredClone(base.bundle.contract); const ownerRoot = keyPair()
    contract.owner_root_of_trust = { key_id: TEST_ROOT_KEY_ID, alg: 'ed25519', public_key: ownerRoot.spki }; contract.owner_actions = { release_reservation_disposition: { issuer: 'owner', single_use: true } }
    contract.live_authority = liveAuthorityFixture({ trusted_keys, accounts, runtime }).liveAuthority; contract.live_authority.native_helpers.pipe = { ...stub }
    const bundle = buildPolicyBundle({ contract, trusted_keys, parent_revision: null }); const issuedAt = Date.now() - 60_000; const statement = { revision: policyRevision(bundle), parent_revision: null, sequence: 1, issued_at: issuedAt, expires_at: issuedAt + MAX_POLICY_TTL_MS } // from the clock at creation: a fixed date is a time bomb (the issuer loads it with the real clock)
    const envelope = { schema: SIGNED_POLICY_SCHEMA, version: SIGNED_POLICY_VERSION, bundle, statement, signature: signStatement(statement, ownerRoot) }
    writeFileSync(file, JSON.stringify({ envelope, trustRoot: { key_id: TEST_ROOT_KEY_ID, public_key: ownerRoot.spki }, keyIds }))
  }
  const saved = JSON.parse(readFileSync(file, 'utf8')); const testRoot = testTrustRoot(saved.trustRoot); const sp = loadSignedPolicy(saved.envelope, { trustRoot: testRoot }); // the saved JSON lost the brand: re-brand
  if (!sp.ok) throw new Error(`signed test policy: ${sp.problems.join()}`)
  const la = liveAuthorityFromPolicy(sp.policy, { roles: ['issuer_tests', 'issuer_independent_review', 'issuer_security_review', 'delivery_verifier'].filter((r) => !without.includes(r)) }); if (!la.ok) throw new Error(la.problems.join())
  const envelopeFile = path.join(root, 'signed-envelope.json'); writeFileSync(envelopeFile, JSON.stringify(saved.envelope))
  const endpointFor = (h) => issuerEndpoint(h, { baseDir: root })
  return { policy: sp.policy, revision: sp.policy.revision, keyIds: saved.keyIds, trustRoot: saved.trustRoot, envelopeFile, authority: la.authority, endpointFor, launcher: process.execPath, endpointDir: root,
    makePolicy: () => ({ policy: sp.policy, bundle: saved.envelope.bundle, revision: sp.policy.revision, keyIds: saved.keyIds }),
    client: () => createIssuerClient({ authority: la.authority, launcher: process.execPath, endpointFor }),
    controllerConfig: () => ({ signed_policy_file: envelopeFile, policy_state_file: path.join(root, 'controller-policy-state.json'), policy_bootstrap: { revision: sp.policy.revision, sequence: sp.policy.signed.sequence }, test_trust_root: saved.trustRoot, key_ids: saved.keyIds, helper_launcher: process.execPath, endpoint_dir: root }) }
}
/** The issuer-main configuration of one identity for a harness on a signed test policy (no secret: the custody account is authenticated by the pipe helper). */
export const issuerConfig = (h, sp, role, over = {}) => ({ identity: role, key_id: h.pol.keyIds[role], key_dir: h.dirs.keys, ledger_file: h.dirs.ledger, store_file: path.join(h.dirs.issuer, `p-${role}-${randomBytes(2).toString('hex')}.sqlite`), signed_policy_file: sp.envelopeFile, test_trust_root: sp.trustRoot,
  policy_pin: sp.revision, policy_state_file: path.join(h.dirs.issuer, `policy-state-${role}-${randomBytes(3).toString('hex')}.json`), activation_state_file: path.join(h.dirs.issuer, `activation-state-${role}-${randomBytes(3).toString('hex')}.json`), test_admission_module: path.join(HERE, 'support', 'issuer-admission.mjs'), policy_bootstrap: { revision: sp.revision, sequence: sp.policy.signed.sequence }, custody_role: ISSUER_ROLE_OF_IDENTITY[role], allow_test_keys: true, helper_launcher: process.execPath, endpoint_dir: sp.endpointDir, facts_module: path.join(ORCH, 'sim', 'facts-sim.mjs'), sim_world_dir: h.dirs.world, ...over })
/** Start REAL issuer processes (one per identity, own key, own custody account served through the pipe helper) for a harness on `sp` (signedTestPolicy). */
export async function startIssuers(h, sp) {
  const procs = []
  for (const role of Object.keys(OPS)) {
    const cfgFile = path.join(h.dirs.root, `${role}.json`); writeFileSync(cfgFile, JSON.stringify(issuerConfig(h, sp, role)))
    const p = spawn(process.execPath, [path.join(ORCH, 'issuer', 'issuer-main.mjs'), cfgFile], { stdio: ['pipe', 'pipe', 'pipe'], env: CHILD_ENV })
    await new Promise((res, rej) => { const t = setTimeout(() => rej(new Error('issuer start timeout')), 20000); let err = ''; p.stderr.on('data', (d) => { err += d }); p.stdout.on('data', (d) => { if (String(d).includes('READY')) { clearTimeout(t); res() } }); p.on('exit', (c) => rej(new Error(`issuer exited ${c} ${err.trim()}`))) })
    procs.push(p)
  }
  return { client: sp.client(), stop: () => procs.forEach((p) => { try { p.stdin.end() } catch { /* gone */ } p.kill() }) }
}

// PID REUSE (measured under load, 2026-12-31): Windows hands the pid of a process this test has PROVEN dead (its exit was awaited) to a new, often short-lived process (one lived 78 ms, 443 ms after the death).
// A controller started in that moment finds its dead predecessor's pid alive, REFUSES (LOCK.HELD; fail closed, the lock code is right) and the next try goes through. A start that follows a proven death
// therefore goes through startAfterDeath. (The sibling of the same name in d35-rem2-f3-runner.test.mjs is another program with other refusals.)
// L1 (C1): the limit stays at RESTART_TRIES starts for each repeat; there is no further limit per test file (a limit of that kind would fail by load again). Every repeat writes one line "startAfterDeath: repeat" to
// stderr and the main session counts those lines in each full run. What a repeat can hide: that a refusal happened at all (a repeat that succeeds leaves only the counted line), and a reused pid that stays
// alive longer than the starts last ends in the real answer. A refusal that is not exactly LOCK.HELD, or whose lock names a pid that is not in `dead`, is never repeated.
// L1 (C2): what fails closed here is the lock (a refusal is the real answer unless the pid is proven dead and reused). What does not: nothing in these tests judges whether the process table of the host
// (ci/process-facts.mjs) is complete; an incomplete table that is reported as ok is not detected by them (L6).
export const RESTART_TRIES = 5; export const RESTART_PAUSE_MS = 1000
/**
 * Pure decision: is this answer a refusal that the reuse of a pid in `dead` explains? ALL must hold: exit status 3, the error output is exactly LOCK.HELD (trimmed: a surprise on stderr must be seen), the lock file
 * (`lock`: its parsed content or null, read AFTER the refusal; a refused controller changes nothing) names a pid that is in `dead` (pids whose exit the test has awaited). Anything else is the real answer.
 */
export function repeatAfterDeath(answer, lock, dead) {
  if (!answer || answer.status !== 3 || typeof answer.err !== 'string' || answer.err.trim() !== 'LOCK.HELD') return false
  if (!lock || typeof lock !== 'object' || !Number.isInteger(lock.pid) || !Array.isArray(dead)) return false
  return dead.includes(lock.pid)
}
/** The parsed lock file, or null when it is missing or not an object. */
export function readLockFile(lockFile) { try { const v = JSON.parse(readFileSync(lockFile, 'utf8')); return v && typeof v === 'object' ? v : null } catch { return null } }
/**
 * Start (a controller) after a proven death: calls `start()` (a value or a promise of one `{ status, err, ... }`), and starts again, at most RESTART_TRIES starts in all with `pauseMs` between them, ONLY while
 * repeatAfterDeath holds. Every other answer is returned at once; after the last try the last answer is returned, so a controller that really refuses a dead holder still fails the test.
 */
export async function startAfterDeath(start, lockFile, dead, { tries = RESTART_TRIES, pauseMs = RESTART_PAUSE_MS, log = (m) => process.stderr.write(m) } = {}) { // (the options exist for the pure test of the loop)
  for (let n = 1; ; n += 1) {
    const answer = await start()
    if (n >= tries || !repeatAfterDeath(answer, readLockFile(lockFile), dead)) return answer
    log(`startAfterDeath: repeat ${n} of ${tries - 1} (the refusal is explained by a pid reused after its death)\n`); await new Promise((r) => setTimeout(r, pauseMs))
  }
}
