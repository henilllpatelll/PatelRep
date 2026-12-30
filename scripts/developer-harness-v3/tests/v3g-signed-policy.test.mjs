// Gamma E-3 (AC-4; chain entry P12r3, protected; plus the ordinary consumers): AUTHENTICATED POLICY LOADING and the SIGNED LIVE AUTHORITY. Every live consumer takes its authority from a policy that the owner root
// (pinned out of band) signed; a missing field, an unknown member, a role overlap, a rollback or constructor-selected authority refuses. Synthetic trust roots, keys and pins only.
import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { MAX_POLICY_TTL_MS, POLICY_SIGNATURE_DOMAIN, RESTORE_TRANSITION_DOMAIN, checkSignedPolicyDocument, ed25519KeyIdentity, validateContract, LIVE_AUTHORITY_FIELDS, LIVE_AUTHORITY_ISSUER_ROLES, LIVE_AUTHORITY_PORTS, LIVE_AUTHORITY_SHARED_MODULES, LIVE_AUTHORITY_WORKER_FIELDS, isLoadedPolicy, isSignedPolicy, loadContractFile, loadSignedPolicy } from '../authority/contract.mjs'
import { LIVE_PORTS } from '../orchestrator/live/adapter-ports.mjs'
import { SHARED_TRANSPORT_MODULES, reviewedTransportIdentity } from '../orchestrator/live/reviewed-transports.mjs'
import { portsWithinCeiling } from '../orchestrator/milestones.mjs'
import { WORKER_PIN_FIELDS } from '../orchestrator/live/worker-admission.mjs'
import { isPolicyAuthority, liveAuthorityFromPolicy, nativeHelperPin, releaseAuthority } from '../orchestrator/live/policy-authority.mjs'
import { assembleLive } from '../orchestrator/live/live-assembly.mjs'
import { EmergencyContainment } from '../orchestrator/containment/containment.mjs'
import { openLedgerForStart } from '../orchestrator/recovery.mjs'
import { createLedgerRecoveryOperations } from '../ops/live-recovery-transport.mjs'
import { accountEndpoint } from '../transports/ipc-client.mjs'
import { V3_ROOT, mintReviewedTransports } from '../transports/registry.mjs'
import { acquireOsExclusion, acquirePolicyExclusionLock, armHeldExclusion, checkExclusion } from '../orchestrator/exclusion/trusted-exclusion.mjs'
import { NATIVE_EXCLUSION_CONTRACT } from '../orchestrator/exclusion/native-exclusion-contract.mjs'
import { GenerationIssuer } from '../orchestrator/issuer/generation-issuer.mjs'
import { RevocationAuthority } from '../orchestrator/issuer/revocation-authority.mjs'
import { Ledger } from '../orchestrator/ledger/ledger.mjs'
import { RevocationWitness } from '../orchestrator/restore/witness.mjs'
import { OwnerDecisions } from '../ops/owner/decision.mjs'
import { createBackup, listBackups } from '../orchestrator/ledger/disaster-recovery.mjs'
import { RestoreAdmissionAuthority } from '../orchestrator/issuer/restore-admission-authority.mjs'
import { ReleaseController } from '../orchestrator/release/release-controller.mjs'
import { buildPolicy, makeKeys } from './helpers.mjs'
import { TEST_ROOT_KEY_ID, keyPair, liveAuthorityFixture, makeSignedPolicy, sid, signStatement } from './support/signed-policy.mjs'
import { testTrustRoot, trustRootFingerprint } from '../authority/trust-root.mjs'
import { canonicalize } from '../lib/canonical.mjs'
import { sign as edSign } from 'node:crypto'

const sha = (b) => createHash('sha256').update(b).digest('hex')
const problemsOf = (s) => (s.policy ? [] : s.problems.join(' | '))
const OK = Object.freeze({ verify: async () => ({ ok: true }) })

test('E-3 static: the protected loader\'s exact lists equal the consumers\' (18 ports, 3 shared modules, the worker pin fields, the six issuer roles)', () => {
  assert.deepEqual([...LIVE_AUTHORITY_PORTS].sort(), Object.keys(LIVE_PORTS).sort())
  assert.deepEqual([...LIVE_AUTHORITY_SHARED_MODULES].sort(), [...SHARED_TRANSPORT_MODULES].sort())
  assert.deepEqual([...LIVE_AUTHORITY_WORKER_FIELDS].sort(), [...WORKER_PIN_FIELDS].sort())
  const issuers = [...new Set(Object.values(loadContractFile().evidence_types).flatMap((e) => e.issuers))].filter((i) => i !== 'owner')
  assert.deepEqual([...LIVE_AUTHORITY_ISSUER_ROLES].sort(), issuers.sort(), 'every evidence-issuing identity except the owner (its own device, the root) names a key id')
  assert.equal(LIVE_AUTHORITY_PORTS.length, 18); assert.equal(LIVE_AUTHORITY_SHARED_MODULES.length, 3)
})

test('E-3 authenticated loading: only the out-of-band pinned root signs; the bundle must name that root; revision and parent are bound; no rollback, skip or fork against the last accepted policy', () => {
  const s = makeSignedPolicy(); assert.ok(s.policy, problemsOf(s)); assert.ok(isSignedPolicy(s.policy) && isLoadedPolicy(s.policy)); assert.equal(s.policy.signed.sequence, 1); assert.ok(Object.isFrozen(s.policy.contract.live_authority))
  assert.equal(isSignedPolicy(buildPolicy().policy), false, 'loadPolicy alone (a merely pinned revision) is never a signed policy')
  const other = keyPair()
  assert.deepEqual(s.load({ trustRoot: testTrustRoot({ key_id: 'test-owner-root-1', public_key: other.spki }) }).problems, ['POLICY.SIGNATURE_INVALID'], 'another root (same key id) does not verify')
  assert.deepEqual(s.load({ trustRoot: testTrustRoot({ key_id: 'test-owner-root-2', public_key: s.trustRoot.public_key }) }).problems, ['POLICY.SIGNER_NOT_TRUST_ROOT'])
  assert.throws(() => testTrustRoot({ key_id: 'test-owner-root-1', public_key: s.trustRoot.public_key.replace(/=+$/, '') }), /TRUST_ROOT\.KEY_INVALID/, 'a non-canonical trust root is no root (it cannot even be branded)')
  assert.deepEqual(s.load({ trustRoot: { key_id: 'test-owner-root-1', public_key: s.trustRoot.public_key.replace(/=+$/, '') } }).problems, ['POLICY.TRUST_ROOT_NOT_INSTALLED'], 'and a plain object is no root whatever it holds')
  const tamper = (f) => { const e = structuredClone(s.envelope); f(e); return loadSignedPolicy(e, { trustRoot: s.trustRoot, now: Date.parse('2026-12-02T00:00:00Z') }) }
  assert.deepEqual(tamper((e) => { e.statement.sequence = 2 }).problems, ['POLICY.SIGNATURE_INVALID'], 'the statement is signed')
  assert.deepEqual(tamper((e) => { e.bundle.contract.limits.max_changed_paths += 1 }).problems, ['POLICY.REVISION_MISMATCH'], 'the bundle is bound by its revision')
  assert.deepEqual(tamper((e) => { e.bundle.parent_revision = 'a'.repeat(64) }).problems, ['POLICY.SIGNED_PARENT_MISMATCH'])
  assert.deepEqual(tamper((e) => { e.extra = 1 }).problems, ['POLICY.SIGNED_MALFORMED'])
  assert.deepEqual(tamper((e) => { e.signature.value = e.signature.value.replace(/==$/, '=') }).problems, ['POLICY.SIGNED_MALFORMED'])
  // a policy that names ANOTHER root, even correctly signed by the pinned one, cannot introduce its own root
  const r2 = keyPair(); const foreign = makeSignedPolicy({ root: r2, edit: (la, c) => { c.owner_root_of_trust.public_key = keyPair().spki } }); assert.deepEqual(foreign.problems, ['POLICY.ROOT_NOT_PINNED'])
  assert.deepEqual(s.load({ now: Date.parse('2026-11-30T00:00:00Z') }).problems, ['POLICY.SIGNED_FROM_FUTURE'])
  // revision chain against the last ACCEPTED signed policy
  const prev = { revision: s.revision, sequence: 1 }
  assert.equal(s.load({ previous: prev }).ok, true, 'the same statement again (a restart) is accepted')
  const next = makeSignedPolicy({ root: s.root, keys: s.keys, parent: s.revision, sequence: 2 }); assert.equal(next.load({ previous: prev }).ok, true, 'exactly the next revision')
  assert.deepEqual(s.load({ previous: { revision: next.revision, sequence: 2 } }).problems, ['POLICY.SIGNED_ROLLBACK'], 'a validly signed but superseded policy is refused')
  const skip = makeSignedPolicy({ root: s.root, keys: s.keys, parent: s.revision, sequence: 3 }); assert.deepEqual(skip.load({ previous: prev }).problems, ['POLICY.SIGNED_CHAIN_BREAK'])
  const fork = makeSignedPolicy({ root: s.root, keys: s.keys, parent: 'b'.repeat(64), sequence: 2 }); assert.deepEqual(fork.load({ previous: prev }).problems, ['POLICY.SIGNED_CHAIN_BREAK'], 'a sibling of the accepted revision is refused')
  assert.deepEqual(s.load({ previous: { revision: 'x', sequence: 1 } }).problems, ['POLICY.PREVIOUS_INVALID'])
  // the signature helper signs exactly the statement (sanity: a re-signed statement with another time still verifies only as that statement)
  const st = { ...s.envelope.statement, issued_at: s.envelope.statement.issued_at - 1, expires_at: s.envelope.statement.expires_at - 1 }; const e2 = { ...structuredClone(s.envelope), statement: st, signature: signStatement(st, s.root) }
  assert.equal(loadSignedPolicy(e2, { trustRoot: s.trustRoot, now: Date.parse('2026-12-02T00:00:00Z') }).ok, true)
})

test('E-3 strict schema: every live-authority field is required and exact; unknown members, ill-typed pins and inconsistent pins refuse at load', () => {
  for (const f of LIVE_AUTHORITY_FIELDS) { const s = makeSignedPolicy({ edit: (la) => { delete la[f] } }); assert.ok(s.problems?.join().includes('a missing field refuses'), `missing ${f}`) }
  const bad = (edit, re, label) => { const s = makeSignedPolicy({ edit }); assert.equal(s.policy, null, label); assert.match(s.problems.join(' | '), re, label) }
  bad((la) => { la.extra = 1 }, /a missing field refuses/, 'unknown member')
  bad((la) => { la.generation_authority.spki = la.generation_authority.spki.replace(/=+$/, '') }, /generation_authority/, 'non-canonical generation key')
  bad((la) => { la.revocation_authority.keys = [] }, /revocation_authority/, 'no revocation key')
  bad((la) => { la.revocation_authority.keys.push({ ...la.revocation_authority.keys[0], spki: keyPair().spki }) }, /distinct key ids/, 'duplicate revocation key id')
  bad((la) => { la.runtime.exec_path = 'node.exe' }, /runtime/, 'relative executable')
  bad((la) => { la.runtime.env_values.NODE_OPTIONS = '--x' }, /runtime/, 'a non-resolution env value')
  bad((la) => { la.runtime.closure.paths = ['../outside'] }, /runtime/, 'closure escapes')
  bad((la) => { la.native_helpers.pipe.path = la.native_helpers.job.path }, /native_helpers/, 'two helpers at one path')
  bad((la) => { delete la.transports.ports.merger }, /18 live ports/, 'a missing port pin')
  bad((la) => { la.transports.ports.extra_port = { module: 'transports/x.mjs', sha256: 'f'.repeat(64) } }, /18 live ports/, 'an unknown port pin')
  bad((la) => { delete la.transports.shared['transports/frame.mjs'] }, /3 shared modules/, 'a missing shared pin')
  bad((la) => { la.transports.ports.merger.module = '../x.mjs' }, /transports\.ports\.merger/, 'module outside the tree')
  bad((la) => { la.worker.native_job_helper_sha256 = 'e'.repeat(64) }, /native_helpers\.job\.sha256/, 'worker pin names another job helper')
  bad((la) => { la.worker.setting_sources = 'user' }, /isolated worker pin/, 'the isolation contract is not pinnable away')
  bad((la) => { la.accounts.roles.publisher.sid = la.accounts.controller_sid }, /not separated/, 'a broker in the controller account')
  bad((la) => { la.accounts.roles.merge.sid = la.accounts.roles.publisher.sid }, /two account classes share one account/, 'two brokers in one account')
  bad((la) => { la.accounts.roles.worker_supervisor.sid = 'S-1-5-21-1-2-3-99' }, /worker account/, 'the worker account is the pinned worker SID')
  bad((la) => { la.derived_tasks.max_depth = 2 }, /derived_tasks/, 'R-55: a fix never spawns a fix automatically')
  bad((la) => { la.derived_tasks.scope = 'wider' }, /derived_tasks/, 'R-55: never wider than the root original')
  bad((la, c) => { c.owner_actions.release_reservation_disposition.single_use = false }, /owner_actions/, 'P12.5 is single use')
  bad((la, c) => { delete c.owner_actions }, /requires a valid contract\.owner_root_of_trust and contract\.owner_actions/, 'a live authority needs the owner action')
  assert.ok(makeSignedPolicy({ withLiveAuthority: false }).policy, 'the live authority is optional as a whole (absent = every live path refused)')
})

test('E-3 role separation: authority keys are disjoint from each other, the owner root, the reader and every issuer key; each issuer role names a key of exactly that identity', () => {
  const bad = (edit, re, label) => { const s = makeSignedPolicy({ edit }); assert.equal(s.policy, null, label); assert.match(s.problems.join(' | '), re, label) }
  bad((la) => { la.restore_admission_authority.spki = la.generation_authority.spki }, /AUTHORITY\.ROLE_OVERLAP/, 'restore = generation')
  bad((la) => { la.revocation_authority.keys[0].spki = la.generation_authority.spki }, /AUTHORITY\.ROLE_OVERLAP/, 'revocation = generation')
  bad((la, c) => { la.generation_authority.spki = c.owner_root_of_trust.public_key }, /AUTHORITY\.ROLE_OVERLAP/, 'generation = owner root')
  const keys = makeKeys(); const issuerSpki = keys.trusted_keys['k-merger']?.public_key ?? Object.values(keys.trusted_keys)[0].public_key
  const s = makeSignedPolicy({ keys, edit: (la) => { la.revocation_authority.keys[0].spki = issuerSpki } }); assert.match(s.problems.join(), /AUTHORITY\.ROLE_OVERLAP/, 'revocation = an issuer key')
  bad((la) => { la.issuer_keys.delivery_verifier = la.issuer_keys.security_reviewer; la.issuer_keys.security_reviewer = 'k-unknown' }, /issuer_keys/, 'an issuer role names another identity\'s key')
  bad((la) => { const r = la.issuer_keys.delivery_verifier; la.issuer_keys.delivery_verifier = la.issuer_keys.security_reviewer; la.issuer_keys.security_reviewer = r }, /issuer_keys\.(delivery_verifier|security_reviewer): not a trusted key of identity/, 'two EXISTING keys swapped between roles (P12.4: the key id must be of exactly that identity)')
})

test('E-3 consumers: only a SIGNED policy with a live authority yields one; the derived authority is frozen, branded and complete; derived-task authority is policy', () => {
  assert.deepEqual(liveAuthorityFromPolicy(buildPolicy().policy).problems, ['POLICY.NOT_SIGNED'])
  assert.deepEqual(liveAuthorityFromPolicy(makeSignedPolicy({ withLiveAuthority: false }).policy).problems, ['POLICY.LIVE_AUTHORITY_MISSING'])
  const s = makeSignedPolicy(); const a = liveAuthorityFromPolicy(s.policy); assert.equal(a.ok, true, a.problems?.join()); const A = a.authority
  assert.ok(isPolicyAuthority(A) && Object.isFrozen(A) && Object.isFrozen(A.transportPins.ports)); assert.equal(isPolicyAuthority({ ...A }), false, 'a copy is not an authority')
  assert.equal(A.revision, s.revision); assert.equal(A.generationAuthority.public_key, s.envelope.bundle.contract.live_authority.generation_authority.spki); assert.equal(A.restoreAuthorities.length, 1)
  assert.deepEqual(Object.keys(A.transportPins.ports).sort(), Object.keys(LIVE_PORTS).sort()); assert.equal(A.reservationDisposition, true)
  assert.deepEqual(nativeHelperPin(A, 'pipe'), s.envelope.bundle.contract.live_authority.native_helpers.pipe); assert.equal(nativeHelperPin({ ...A }, 'pipe'), null); assert.equal(nativeHelperPin(A, 'other'), null)
  assert.deepEqual(releaseAuthority(A), { forwardFix: { derivedTasks: false }, cfg: { maxDerivedTaskDepth: 0, maxForwardFixesPerIncident: 0 } }, 'disabled by the owner: no forward fix')
  const on = liveAuthorityFromPolicy(makeSignedPolicy({ edit: (la) => { la.derived_tasks.enabled = true } }).policy).authority
  assert.deepEqual(releaseAuthority(on), { forwardFix: { derivedTasks: true }, cfg: { maxDerivedTaskDepth: 1, maxForwardFixesPerIncident: 1 } })
  assert.equal(releaseAuthority({ derivedTasks: { enabled: true, max_depth: 1, max_per_incident: 1, scope: 'root_original_exact' } }), null, 'a look-alike grants nothing')
})

test('E-3 wiring: start-up generation authority, recovery restore authority and the assembly take authority from the policy and refuse constructor-selected authority', () => {
  const A = liveAuthorityFromPolicy(makeSignedPolicy().policy).authority
  assert.deepEqual(openLedgerForStart(':memory:', { lock: null, issuer: null, authority: { ...A } }), { ok: false, code: 'START.AUTHORITY_NOT_POLICY' })
  assert.deepEqual(openLedgerForStart(':memory:', { lock: null, issuer: null, authority: A, generationAuthority: A.generationAuthority }), { ok: false, code: 'START.CONSTRUCTOR_AUTHORITY_REFUSED' })
  assert.deepEqual(openLedgerForStart(':memory:', { lock: null, issuer: { authority: { key_id: 'other', public_key: 'x' } }, authority: A }), { ok: false, code: 'START.GENERATION_ISSUER_NOT_POLICY' }, 'the generation issuer must sign under exactly the policy key')
  const witness = { read: () => null, highest: () => null }
  assert.throws(() => createLedgerRecoveryOperations({ witness, authority: A, restoreAuthority: { admit: () => null, authorities: [{ key_id: 'other', public_key: 'x' }] } }), /RECOVERY\.RESTORE_AUTHORITY_NOT_POLICY/)
  assert.throws(() => createLedgerRecoveryOperations({ witness, authority: { ...A } }), /RECOVERY\.AUTHORITY_NOT_POLICY/)
  assert.equal(typeof createLedgerRecoveryOperations({ witness, authority: A, restoreAuthority: { admit: () => null, authorities: A.restoreAuthorities.map((x) => ({ ...x })) } }), 'function', 'exactly the policy keys')
})

const FIXTURE = [
  "export const createPortTransport = ({ portId, ipc, timeoutMs }) => { if (!ipc || typeof ipc.request !== 'function' || !Number.isSafeInteger(timeoutMs)) throw new Error('fixture'); return async () => ({ status: 200, body: { port: portId } }) }",
  "export const createLedgerRecoveryTransport = () => async () => ({ status: 200, body: { local: true } })",
  "export const createMaintenanceShutdownTransport = () => async () => ({ status: 200, body: { local: true } })", ''].join('\n')
test('E-3 transports: the registry mints from the POLICY\'s pins and accounts and records its revision; the REAL assembly accepts only policy-bound transports and a policy-bound containment', async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'dh3g-root-')); mkdirSync(path.join(root, 'transports')); writeFileSync(path.join(root, 'transports/fixture-port.mjs'), FIXTURE)
  const digest = sha(readFileSync(path.join(root, 'transports/fixture-port.mjs')))
  const transportPins = { ports: Object.fromEntries(Object.keys(LIVE_PORTS).map((id) => [id, { module: 'transports/fixture-port.mjs', sha256: digest }])), shared: Object.fromEntries(SHARED_TRANSPORT_MODULES.map((f) => [f, sha(readFileSync(path.join(V3_ROOT, f)))])) }
  const s = makeSignedPolicy({ fixture: { transportPins } }); assert.ok(s.policy, problemsOf(s)); const A = liveAuthorityFromPolicy(s.policy).authority
  const base = { moduleRoot: root, endpointFor: (h) => accountEndpoint(h, { platform: 'win32' }), localDeps: { backup_restore: {}, maintenance_shutdown: {} } }; const common = { ...base, peerVerifier: OK }
  const refused = await mintReviewedTransports({ ...base, policy: s.policy, transportPins }); assert.ok(refused.problems.includes('TRANSPORT.CONSTRUCTOR_AUTHORITY_REFUSED'))
  assert.ok((await mintReviewedTransports({ ...common, policy: s.policy })).problems.includes('TRANSPORT.CONSTRUCTOR_AUTHORITY_REFUSED:peerVerifier'), 'E-4: under a policy the peer verifier is the policy-pinned pipe helper, never the caller\'s')
  const unsigned = await mintReviewedTransports({ ...base, policy: buildPolicy().policy }); assert.ok(unsigned.problems.includes('POLICY.NOT_SIGNED'))
  const r = await mintReviewedTransports({ ...base, policy: s.policy }); assert.equal(r.ok, true, JSON.stringify(r.problems))
  assert.deepEqual(Object.keys(r.transports), portsWithinCeiling(), 'doc 94 D6: nothing is minted for a port above the ceiling'); for (const id of portsWithinCeiling()) assert.equal(reviewedTransportIdentity(r.transports[id]).policy_revision, s.revision, id)
  const ctor = await mintReviewedTransports({ ...common, transportPins, provisioning: A.provisioning }); assert.equal(ctor.ok, true); assert.equal(reviewedTransportIdentity(ctor.transports.publisher).policy_revision, null, 'caller pins bind no policy'); assert.equal(Object.hasOwn(ctor.transports, 'merger'), false)
  const cdir = mkdtempSync(path.join(os.tmpdir(), 'dh3g-ct-')); const sw = new EmergencyContainment({ file: path.join(cdir, 'STOP'), expected: A.containment })
  const live = (transports, containment = sw, extra = {}) => assembleLive({ mode: 'live', ledgerFile: path.resolve('C:/dh3/ledger.sqlite'), policy: s.policy, transports, containment, ...extra }).problems
  const pb = live(r.transports); assert.ok(!pb.some((p) => p.startsWith('LIVE.TRANSPORT_')), pb.join()); assert.ok(!pb.includes('ASSEMBLY.CONTAINMENT_NOT_POLICY_BOUND')); assert.ok(pb.includes('ACTIVATION.GATES_OPEN:17'), 'and it STILL refuses on every real condition')
  const cb = live(ctor.transports); assert.deepEqual(cb.filter((p) => p.startsWith('LIVE.TRANSPORT_')), portsWithinCeiling().map((id) => `LIVE.TRANSPORT_NOT_POLICY_BOUND:${id}`))
  // the merger, supplied with a minted transport that no policy bound: refused for its place above the ceiling, whatever its binding
  assert.deepEqual(live({ ...r.transports, merger: ctor.transports.publisher }).filter((p) => p.startsWith('LIVE.TRANSPORT_')), ['LIVE.TRANSPORT_ABOVE_CEILING:merger'])
  const other = makeSignedPolicy({ fixture: { transportPins } }); const ob = assembleLive({ mode: 'live', ledgerFile: path.resolve('C:/dh3/ledger.sqlite'), policy: other.policy, transports: r.transports, containment: sw }).problems
  assert.ok(ob.includes('LIVE.TRANSPORT_NOT_POLICY_BOUND:publisher'), 'transports of ANOTHER signed policy (same pins) are not bound to this one')
  assert.ok(live(r.transports, new EmergencyContainment({ file: path.join(cdir, 'STOP') })).includes('ASSEMBLY.CONTAINMENT_NOT_POLICY_BOUND'), 'an unbound switch')
  assert.ok(live(r.transports, new EmergencyContainment({ file: path.join(cdir, 'STOP'), expected: { ...A.containment, authority: 'f'.repeat(64) } })).includes('ASSEMBLY.CONTAINMENT_NOT_POLICY_BOUND'), 'a switch bound to another authority')
  assert.ok(live(r.transports, sw, { transportPins }).includes('ASSEMBLY.CONSTRUCTOR_AUTHORITY_REFUSED:transportPins'))
})

// ---- Gamma E-3 (P12.2, G-CONTROLLER-EXCLUSION): the controller exclusion under the SIGNED policy. The helper is a STUB script run through this Node executable (the driver's test-only launcher), so the policy pin
// still binds the exact bytes that run; the real native helper's acceptance is the owner's C-5 ceremony (native/acceptance-windows.mjs), not claimed here.
const XDIR = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'dh3g-x-')))
function exclusionStub({ holderSid, die = false }) {
  const src = ["'use strict'", `const SID = ${JSON.stringify(holderSid)}; const DIE = ${die === true}`,
    "const self = require('crypto').createHash('sha256').update(require('fs').readFileSync(process.argv[1])).digest('hex')",
    "const a = process.argv.slice(2); const out = (o) => process.stdout.write(JSON.stringify(o) + '\\n')",
    "if (a[0] === 'describe') { out({ pid: Number(a[2]), creation_time: 1234, sid: SID }); process.exit(0) }",
    `out({ schema: ${JSON.stringify(NATIVE_EXCLUSION_CONTRACT.schema)}, version: 1, helper_sha256: self, lock_path: a[2], share_mode: 0, delete_on_close: true, mutex_name: ${JSON.stringify(NATIVE_EXCLUSION_CONTRACT.mutex_name)}, mutex_state: 'acquired', holder: { pid: Number(a[4]), creation_time: 1234, sid: SID }, predecessor: null, acquired_at: Date.now() })`,
    'if (DIE) setTimeout(() => process.exit(9), 50)',
    "let b = ''; process.stdin.setEncoding('utf8'); process.stdin.on('data', (d) => { b += d; if (b.includes('release')) process.exit(0) }); process.stdin.on('end', () => process.exit(3))", ''].join('\n')
  const f = path.join(XDIR, `x-${randomBytes(4).toString('hex')}.cjs`); writeFileSync(f, src); return { path: f, sha256: sha(readFileSync(f)) }
}
const pinned = (stub) => { const s = makeSignedPolicy({ edit: (la) => { la.native_helpers.exclusion = { ...stub } } }); assert.ok(s.policy, problemsOf(s)); return { s, A: liveAuthorityFromPolicy(s.policy).authority } }
const LOCK = path.join(XDIR, 'controller', 'controller.lock')
const HELD = [] // every lock a test obtained is released after the file, even when an assertion failed (a held stub helper would otherwise keep the test process alive)
after(async () => { for (const l of HELD.splice(0)) { try { await l.release() } catch { /* already gone */ } } })
const acq = async (A, o = {}) => { const r = await acquirePolicyExclusionLock({ authority: A, lockPath: LOCK, launcher: process.execPath, timeoutMs: 5_000, ...o }); if (r.ok) HELD.push(r.lock); return r }
const freshLedgerFile = () => path.join(realpathSync(mkdtempSync(path.join(os.tmpdir(), 'dh3g-led-'))), 'ledger.sqlite')

test('E-3 controller exclusion: the native helper runs ONLY under the policy pin, for the policy controller account, and the os_lock is minted only with the policy generation authority; the assembly accepts only an os_lock of THIS policy', async () => {
  const { s, A } = pinned(exclusionStub({ holderSid: sid(1) })) // sid(1) = the synthetic policy controller account
  assert.deepEqual(await acq({ ...A }), { ok: false, code: 'EXCLUSION.AUTHORITY_NOT_POLICY' }, 'a copy of the authority is constructor authority')
  assert.deepEqual(await acq(A, { lockPath: path.join(XDIR, 'other.lock') }), { ok: false, code: 'EXCLUSION.LOCK_PATH_NOT_CONTROLLER_LOCK' }, 'only the AC-8 controller lock')
  assert.deepEqual(await acq(pinned(exclusionStub({ holderSid: sid(4) })).A), { ok: false, code: 'EXCLUSION.HOLDER_NOT_POLICY_CONTROLLER' }, 'a helper measuring another account than the policy controller (lock released at once)')
  const moved = exclusionStub({ holderSid: sid(1) }); const pm = pinned(moved); writeFileSync(moved.path, '// changed after the owner pinned it\n', { flag: 'a' })
  assert.equal((await acq(pm.A)).code, 'NATIVE.HELPER_DIGEST_MISMATCH', 'the helper must be exactly the bytes the signed policy pins')
  const got = await acq(A); assert.equal(got.ok, true, got.code); assert.equal(got.lock.policy_revision, s.revision); assert.equal(got.lock.restartReconciliationRequired, false)
  const gen = new GenerationIssuer({ keyId: A.generationAuthority.key_id, privateKey: s.authorityKeys.generation.privateKey }); assert.deepEqual(gen.authority, A.generationAuthority)
  assert.deepEqual(openLedgerForStart(freshLedgerFile(), { lock: got.lock, issuer: new GenerationIssuer(), authority: A }), { ok: false, code: 'START.GENERATION_ISSUER_NOT_POLICY' })
  const bare = Ledger.open(freshLedgerFile()); assert.deepEqual(armHeldExclusion(bare, got.lock, { issuer: new GenerationIssuer() }), { ok: false, code: 'EXCLUSION.GENERATION_ISSUER_NOT_POLICY' }, 'the arm itself refuses any other generation authority'); bare.close()
  const st = openLedgerForStart(freshLedgerFile(), { lock: got.lock, issuer: gen, authority: A }); assert.equal(st.ok, true, st.code)
  assert.equal(st.exclusion.kind, 'os_lock'); assert.equal(st.exclusion.policy_revision, s.revision); assert.deepEqual(checkExclusion(st.exclusion, { simulated: false, prefix: 'RELEASE' }), { ok: true, kind: 'os_lock' })
  assert.equal(acquireOsExclusion().exclusion, st.exclusion, 'the process os_lock is exactly the one armed under the policy')
  const ledgerFile = path.resolve('C:/dh3/ledger.sqlite')
  const pb = assembleLive({ mode: 'live', ledgerFile, policy: s.policy, exclusion: st.exclusion }).problems
  assert.ok(!pb.some((p) => p.startsWith('EXCLUSION.') || p.startsWith('ASSEMBLY.EXCLUSION')), pb.join()); assert.ok(pb.includes('ACTIVATION.GATES_OPEN:17'), 'and it STILL refuses on every other real condition')
  assert.ok(assembleLive({ mode: 'live', ledgerFile, policy: pinned(exclusionStub({ holderSid: sid(1) })).s.policy, exclusion: st.exclusion }).problems.includes('ASSEMBLY.EXCLUSION_NOT_POLICY_BOUND'), 'an os_lock of ANOTHER signed policy')
  st.ledger.setMeta('probe', '1'); assert.equal(st.ledger.meta('probe'), '1', 'the armed handle writes while the exclusion holds')
  // CONTINUOUS refusal: the helper ends -> the exclusion is LOST for good (sticky), every check and the ledger write boundary refuse
  await got.lock.release(); assert.equal(st.exclusion.verify(), false)
  assert.deepEqual(acquireOsExclusion(), { ok: false, code: 'EXCLUSION.OS_LOCK_LOST' }); assert.deepEqual(acquireOsExclusion(), { ok: false, code: 'EXCLUSION.OS_LOCK_LOST' }, 'sticky: a lost lock never reads as merely "not held"')
  assert.equal(checkExclusion(st.exclusion, { simulated: false, prefix: 'RELEASE' }).code, 'RELEASE.CONTROLLER_EXCLUSION_UNVERIFIED')
  assert.throws(() => st.ledger.setMeta('probe', '2'), (e) => /FENCE|GENERATION|STALE/.test(String(e?.code ?? e?.message)), 'the ledger write boundary refuses once the exclusion is lost')
  // a helper that DIES after acquiring: the lock is not held, nothing can be armed from it
  const dying = pinned(exclusionStub({ holderSid: sid(1), die: true })); const d = await acq(dying.A); assert.equal(d.ok, true, d.code); await new Promise((r) => setTimeout(r, 400))
  assert.equal(d.lock.held(), false); assert.deepEqual(armHeldExclusion(Ledger.open(freshLedgerFile()), d.lock, { issuer: new GenerationIssuer({ keyId: dying.A.generationAuthority.key_id, privateKey: dying.s.authorityKeys.generation.privateKey }) }), { ok: false, code: 'EXCLUSION.KERNEL_LOCK_NOT_HELD' })
})

// ---- Gamma E-3 (R-55, G-DERIVED-TASK-AUTHORITY): the release controller's derived-task authority is policy; a LIVE controller never keeps a constructor grant
test('E-3 release authority: derived-task authority comes only from the signed policy; a look-alike authority or a constructor grant next to it refuses; a live effect gate drops a constructor grant', () => {
  const base = { delivery: { L: null, ctx: () => ({}), evalFacts: () => ({}), observe: () => null }, adapter: {}, credentials: {} }
  const on = liveAuthorityFromPolicy(makeSignedPolicy({ edit: (la) => { la.derived_tasks.enabled = true } }).policy).authority
  assert.throws(() => new ReleaseController({ ...base, authority: { ...on } }), /RELEASE\.AUTHORITY_NOT_POLICY/)
  assert.throws(() => new ReleaseController({ ...base, authority: on, forwardFix: { derivedTasks: true } }), /RELEASE\.CONSTRUCTOR_AUTHORITY_REFUSED/)
  const rc = new ReleaseController({ ...base, authority: on }); assert.equal(rc.forwardFix.derivedTasks, true); assert.equal(rc.cfg.maxDerivedTaskDepth, 1); assert.equal(rc.cfg.maxForwardFixesPerIncident, 1)
  const off = new ReleaseController({ ...base, authority: liveAuthorityFromPolicy(makeSignedPolicy().policy).authority }); assert.equal(off.forwardFix.derivedTasks, false, 'disabled by the owner')
  assert.equal(new ReleaseController({ ...base, forwardFix: { derivedTasks: true }, effectGate: { simulated: false } }).forwardFix.derivedTasks, false, 'a live controller never holds a constructor grant')
  assert.equal(new ReleaseController({ ...base, forwardFix: { derivedTasks: true }, effectGate: { simulated: true } }).forwardFix.derivedTasks, true, 'the labelled simulation keeps its configuration')
})

// ---- Gamma E-3 (P12.3): the controller-local restore under the signed policy requires a LIVE admission; the same fixture admission still restores outside it (requireLive is derived from the policy, not chosen)
test('E-3 restore admission: with the policy authority a simulated admission signed by the POLICY restore key never restores (quarantined); without a policy authority the same path restores', async () => {
  const s = makeSignedPolicy(); const A = liveAuthorityFromPolicy(s.policy).authority
  const world = () => {
    const d = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'dh3g-rs-'))); const live = path.join(d, 'ledger.sqlite'); const L = Ledger.openFixture(live)
    assert.equal(createBackup(L, path.join(d, 'b'), { freeMb: () => 1e9 }).ok, true); const id = L.meta('ledger_id'); const seq = listBackups(path.join(d, 'b')).manifests[0].authority_seq; L.close(); writeFileSync(live, 'corrupt')
    const ra = RestoreAdmissionAuthority.create({ file: path.join(d, 'ra.json'), keyId: A.restoreAuthorities[0].key_id, privateKey: s.authorityKeys.restore.privateKey }); assert.deepEqual(ra.authority, A.restoreAuthorities[0])
    const witness = { read: () => ({ trusted: true, source: 'reader_signed_checkpoint', ledger_id: id, authority_seq: seq }), highest: () => seq } // the bridge's ANSWER shape (its own verification is v3c-witness-recovery-reader)
    return { L: null, liveFile: live, backupDir: path.join(d, 'b'), candidateDir: path.join(d, 'c'), quarantineDir: path.join(d, 'q'), lockFile: path.join(d, 'recover.lock'), witness, isHolderAlive: () => false,
      restoreAuthority: { admit: (x) => ra.admit(x), authorities: [ra.authority] } }
  }
  assert.deepEqual(await createLedgerRecoveryOperations({ ...world(), authority: A })('restore_backup', {}), { status: 200, body: { outcome: 'quarantined', code: 'RESTORE.ADMISSION_SIMULATED' } })
  const plain = await createLedgerRecoveryOperations({ ...world(), simulated: true })('restore_backup', {}); assert.equal(plain.body.outcome, 'restored', JSON.stringify(plain.body))
})

// ---- Gamma E-3 (P12.1): the OWNER-DECISIONS authority boundary under a signed live policy (verified here as an ordinary registered test)
test('E-3 owner decisions: under a SIGNED live policy the revocation authority is the policy\'s — no chain, the self-asserted source, another key set, a legacy owner-keyed chain or a witness pinned elsewhere refuse; exactly the policy keys with a policy-pinned witness reconcile', () => {
  const L = Ledger.open(freshLedgerFile()); const id = L.meta('ledger_id'); const wdir = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'dh3g-w-')))
  const ra = new RevocationAuthority({ ledgerIdentity: id }); const other = new RevocationAuthority({ ledgerIdentity: id }) // `other` uses the SAME key ids with different keys
  const s = makeSignedPolicy({ edit: (la) => { la.revocation_authority.keys = Object.entries(ra.publicKeys).map(([key_id, k]) => ({ key_id, spki: k.public_key })) } }); assert.ok(s.policy, problemsOf(s))
  const witnessOf = (keys, n) => RevocationWitness.initialize(path.join(wdir, `w-${n}.json`), { ledgerIdentity: id, revocationKeys: keys })
  const chain = (auth, w) => ({ read: () => auth.list(L.now()), revocationKeys: auth.publicKeys, witness: w })
  const od = (o) => new OwnerDecisions({ ledger: L, policy: s.policy, ownerKeyIds: ['owner-key-1'], ...o })
  const why = (r) => [r.code, ...(r.more ?? [])]
  assert.deepEqual(why(od({}).reconcileRevocations()), ['OWNER.REVOCATION_CHAIN_MISCONFIGURED', 'POLICY_REQUIRES_REVOCATION_CHAIN'])
  assert.deepEqual(why(od({ revocationSource: { trusted: true, read: () => ({ trusted: true, revoked_key_ids: [], as_of: L.now(), ledger_id: id }) } }).reconcileRevocations()), ['OWNER.REVOCATION_CHAIN_MISCONFIGURED', 'POLICY_REQUIRES_REVOCATION_CHAIN'], 'the self-asserted source is never consulted under a signed live policy')
  assert.ok(why(od({ revocationChain: chain(other, witnessOf(other.publicKeys, 'other')) }).reconcileRevocations()).includes('NOT_THE_POLICY_REVOCATION_AUTHORITY'), 'a self-consistent chain + witness of ANOTHER key set')
  assert.ok(why(od({ revocationChain: chain(ra, witnessOf(other.publicKeys, 'elsewhere')) }).reconcileRevocations()).includes('WITNESS_PINS_OTHER_AUTHORITY'), 'the policy keys but a witness pinned elsewhere')
  assert.ok(why(od({ revocationChain: { ...chain(ra, witnessOf(ra.publicKeys, 'legacy')), ownerKeys: ra.publicKeys } }).reconcileRevocations()).includes('LEGACY_OWNER_KEYED_CHAIN'))
  const good = od({ revocationChain: chain(ra, witnessOf(ra.publicKeys, 'good')) }); ra.revoke('owner-key-1', { at: L.now() })
  const r = good.reconcileRevocations(); assert.equal(r.ok, true, why(r).join()); assert.equal(r.merged, 1, 'the policy authority\'s revocation is merged')
  L.close()
})

test('P14 signed policy expiry (owner decision 2026-12-20: 30 days): version 2 only, expires_at is signed, checked on EVERY load (a restart after expiry refuses), never above 30 days, and the root fingerprint is recorded', () => {
  const s = makeSignedPolicy(); assert.ok(s.policy, problemsOf(s)); const st = s.envelope.statement; const at = (t) => ({ now: t })
  assert.equal(s.envelope.version, 2); assert.equal(s.policy.signed.expires_at, st.expires_at); assert.equal(st.expires_at - st.issued_at, MAX_POLICY_TTL_MS)
  assert.equal(s.load(at(st.expires_at)).ok, true, 'valid up to and including expires_at'); assert.deepEqual(s.load(at(st.expires_at + 1)).problems, ['POLICY.SIGNED_EXPIRED'], 'one millisecond later it is expired')
  assert.deepEqual(s.load({ now: st.expires_at + 1, previous: { revision: s.revision, sequence: 1 } }).problems, ['POLICY.SIGNED_EXPIRED'], 'a RESTART (the same statement, loaded against the stored previous) after expiry refuses again')
  const short = makeSignedPolicy({ expiresAt: Date.parse('2026-12-01T00:00:00Z') + 60_000 }); assert.ok(short.policy); assert.deepEqual(short.load({ now: Date.parse('2026-12-01T00:02:00Z') }).problems, ['POLICY.SIGNED_EXPIRED'])
  const issued = Date.parse('2026-12-01T00:00:00Z'); assert.ok(makeSignedPolicy({ expiresAt: issued + MAX_POLICY_TTL_MS }).policy, 'exactly 30 days is accepted')
  assert.deepEqual(makeSignedPolicy({ expiresAt: issued + MAX_POLICY_TTL_MS + 1 }).problems, ['POLICY.SIGNED_TTL_TOO_LONG'], 'above 30 days is refused')
  const tamper = (f) => { const e = structuredClone(s.envelope); f(e); return loadSignedPolicy(e, { trustRoot: s.trustRoot, now: st.issued_at + 1000 }) }
  assert.deepEqual(tamper((e) => { e.statement.expires_at = e.statement.issued_at }).problems, ['POLICY.SIGNED_MALFORMED'], 'expires_at equal to issued_at')
  assert.deepEqual(tamper((e) => { e.statement.expires_at = e.statement.issued_at - 1 }).problems, ['POLICY.SIGNED_MALFORMED'], 'expires_at before issued_at')
  assert.deepEqual(tamper((e) => { delete e.statement.expires_at }).problems, ['POLICY.SIGNED_MALFORMED'], 'a statement without expires_at')
  { const e = structuredClone(short.envelope); e.statement.expires_at += 1; assert.deepEqual(loadSignedPolicy(e, { trustRoot: short.trustRoot, now: issued + 1000 }).problems, ['POLICY.SIGNATURE_INVALID'], 'expires_at is signed: extending it invalidates the signature') }
  assert.deepEqual(tamper((e) => { e.version = 1 }).problems, ['POLICY.SIGNED_VERSION_UNSUPPORTED'], 'envelope version 1 (no expiry) is refused')
  assert.deepEqual(tamper((e) => { e.version = 3 }).problems, ['POLICY.SIGNED_VERSION_UNSUPPORTED'])
  // a signature over the OLD v1 message (domain + statement without expires_at) never verifies
  const v1msg = Buffer.from(`${POLICY_SIGNATURE_DOMAIN}${canonicalize({ revision: st.revision, parent_revision: st.parent_revision, sequence: st.sequence, issued_at: st.issued_at })}`, 'utf8')
  assert.deepEqual(tamper((e) => { e.signature.value = edSign(null, v1msg, s.root.privateKey).toString('base64') }).problems, ['POLICY.SIGNATURE_INVALID'], 'a v1-message signature is refused')
  // the fingerprint of the root that signed it is recorded in the loaded policy
  assert.equal(s.policy.signed.root_fingerprint, trustRootFingerprint(s.trustRoot.public_key)); assert.equal(s.policy.signed.root_fingerprint, s.trustRoot.fingerprint); assert.match(s.policy.signed.root_fingerprint, /^[0-9a-f]{64}$/)
  assert.equal(makeSignedPolicy().policy.signed.root_fingerprint === s.policy.signed.root_fingerprint, false, 'another root, another fingerprint')
  // an unbranded root is refused whatever it holds
  assert.deepEqual(s.load({ trustRoot: s.plainRoot }).problems, ['POLICY.TRUST_ROOT_NOT_INSTALLED'])
})

// ---- P15 (independent review of P12r3 + R57T2; chain entry P15, protected contract.mjs). Synthetic keys, roots and pins only.
const P15_PARENT = 'a'.repeat(64)
/** an owner-signed restore policy transition (routine) naming `predSpki` as the predecessor reader key; `over` members are signed too (so only the shape or the roles can refuse it) */
const p15Transition = (root, predSpki, over = {}) => {
  const t = { mode: 'routine', from_revision: P15_PARENT, from_policy_sha256: 'b'.repeat(64), ledger_identity: 'ledger-p15', restore_seq: 2,
    continuation: { enumeration_digest: 'c'.repeat(64), entry_count: 2, merkle_root: 'd'.repeat(64), authority_log_seq: 9, witness_head: { count: 1, head_digest: 'e'.repeat(64) } },
    predecessor_reader_key: { key_id: 'reader-old', spki: predSpki }, valid_until: 2_000_000_000_000, ...over }
  return { ...t, owner_signature: { alg: 'ed25519', key_id: TEST_ROOT_KEY_ID, value: edSign(null, Buffer.from(`${RESTORE_TRANSITION_DOMAIN}${canonicalize(t)}`, 'utf8'), root.privateKey).toString('base64') } }
}
const p15Bad = (edit, re, label, o = {}) => { const s = makeSignedPolicy({ ...o, edit }); assert.equal(s.policy, null, label); assert.match(s.problems.join(' | '), re, label) }

test('P15 M-1: one key listed under two revocation key ids is refused as AUTHORITY.ROLE_OVERLAP (revocation is by key id); two different keys pass', () => {
  const k = keyPair()
  p15Bad((la) => { la.revocation_authority.keys = [{ key_id: 'revocation-1', spki: k.spki }, { key_id: 'revocation-2', spki: k.spki }] }, /revocation_authority lists one key under two key ids \(AUTHORITY\.ROLE_OVERLAP\)/, 'one key, two ids')
  p15Bad((la) => { la.revocation_authority.keys = [{ key_id: 'revocation-1', spki: keyPair().spki }, { key_id: 'revocation-2', spki: k.spki }, { key_id: 'revocation-3', spki: k.spki }] }, /revocation_authority lists one key under two key ids/, 'the duplicate need not be the first key')
  const ok = makeSignedPolicy({ edit: (la) => { la.revocation_authority.keys = [{ key_id: 'revocation-1', spki: keyPair().spki }, { key_id: 'revocation-2', spki: keyPair().spki }] } }); assert.ok(ok.policy, problemsOf(ok))
})

test('P15 L-1: the three native helpers pin three different programs (distinct sha256), whatever spelling their paths have', () => {
  const x = 'c'.repeat(64)
  p15Bad((la) => { la.native_helpers.exclusion.sha256 = la.native_helpers.job.sha256 }, /three different programs \(distinct sha256\)/, 'exclusion = job digest (different paths)')
  p15Bad((la) => { la.native_helpers.pipe.sha256 = la.native_helpers.exclusion.sha256 }, /three different programs \(distinct sha256\)/, 'pipe = exclusion digest (different paths)')
  p15Bad((la) => { la.native_helpers.exclusion = { path: 'C:/x/h.exe', sha256: x }; la.native_helpers.pipe = { path: 'C:\\x\\h.exe', sha256: x } }, /three different programs \(distinct sha256\)/, 'two spellings of one path, one digest (the path check alone does not see them as equal)')
  const ok = makeSignedPolicy({ edit: (la) => { la.native_helpers.exclusion = { path: 'C:/x/h.exe', sha256: x }; la.native_helpers.pipe = { path: 'C:\\x\\h2.exe', sha256: 'd'.repeat(64) } } }); assert.ok(ok.policy, problemsOf(ok))
})

test('P15 L-3: the evidence clock skew is at most 300 s, and a signed policy issued more than that into the future is refused', () => {
  p15Bad((la, c) => { c.limits.evidence_clock_skew_seconds = 301 }, /evidence_clock_skew_seconds: at most 300/, 'skew 301')
  p15Bad((la, c) => { c.limits.evidence_clock_skew_seconds = 86_400 }, /evidence_clock_skew_seconds: at most 300/, 'a day of skew would make the 30-day policy lifetime a fiction')
  const s = makeSignedPolicy({ edit: (la, c) => { c.limits.evidence_clock_skew_seconds = 300 } }); assert.ok(s.policy, `300 is accepted: ${problemsOf(s)}`)
  const issued = s.envelope.statement.issued_at
  assert.equal(s.load({ now: issued - 300_000 }).ok, true, 'issued exactly 300 s ahead of now: accepted'); assert.deepEqual(s.load({ now: issued - 300_001 }).problems, ['POLICY.SIGNED_FROM_FUTURE'], 'one millisecond more: refused')
})

test('P15 L-5: two different policies signed at ONE sequence are POLICY.SIGNED_EQUIVOCATION; the same statement still loads, an older sequence is still a rollback and a skip a chain break', () => {
  const s = makeSignedPolicy(); const prev = { revision: s.revision, sequence: 1 }
  const twin = makeSignedPolicy({ root: s.root, keys: s.keys, sequence: 1 }); assert.notEqual(twin.revision, s.revision, 'a different policy at the same sequence')
  assert.deepEqual(twin.load({ previous: prev }).problems, ['POLICY.SIGNED_EQUIVOCATION'], 'same sequence, different revision (same parent)')
  const next = makeSignedPolicy({ root: s.root, keys: s.keys, parent: s.revision, sequence: 2 }); const nextTwin = makeSignedPolicy({ root: s.root, keys: s.keys, parent: s.revision, sequence: 2 })
  assert.deepEqual(nextTwin.load({ previous: { revision: next.revision, sequence: 2 } }).problems, ['POLICY.SIGNED_EQUIVOCATION'], 'also beyond the first sequence')
  assert.deepEqual(makeSignedPolicy({ root: s.root, keys: s.keys, parent: 'b'.repeat(64), sequence: 1 }).load({ previous: prev }).problems, ['POLICY.SIGNED_EQUIVOCATION'], 'a different parent at the same sequence is equivocation too')
  assert.equal(s.load({ previous: prev }).ok, true, 'the same statement again (a restart) still loads'); assert.equal(next.load({ previous: prev }).ok, true, 'exactly the next one still loads')
  assert.deepEqual(s.load({ previous: { revision: next.revision, sequence: 2 } }).problems, ['POLICY.SIGNED_ROLLBACK'], 'an older sequence stays a rollback')
  assert.deepEqual(makeSignedPolicy({ root: s.root, keys: s.keys, parent: s.revision, sequence: 3 }).load({ previous: prev }).problems, ['POLICY.SIGNED_CHAIN_BREAK'], 'a skip stays a chain break')
})

// ---- P15 review gaps: tests for ALREADY integrated contract.mjs code that an independent reviewer found unexercised
test('P15 review gap: a live authority key (generation, restore admission, revocation) equal to the predecessor reader key is AUTHORITY.ROLE_OVERLAP, with both the transition and the live authority present', () => {
  const root = keyPair(); const pred = keyPair()
  const mk = (editLa = () => {}, over = {}) => makeSignedPolicy({ root, parent: P15_PARENT, edit: (la, c) => { c.restore_policy_transition = p15Transition(root, pred.spki, over); editLa(la, c) } })
  const control = mk(); assert.ok(control.policy, `control (a transition whose reader key is rotated out): ${problemsOf(control)}`)
  for (const [role, set] of [['generation_authority', (la) => { la.generation_authority.spki = pred.spki }], ['restore_admission_authority', (la) => { la.restore_admission_authority.spki = pred.spki }], ['revocation_authority', (la) => { la.revocation_authority.keys[0].spki = pred.spki }]]) {
    const r = mk(set); assert.equal(r.policy, null, role); assert.match(r.problems.join(' | '), new RegExp(`contract\\.live_authority: ${role} key is also an owner, reader or issuer key \\(AUTHORITY\\.ROLE_OVERLAP\\)`), role)
  }
})

test('P15 review gap: predecessor_reader_key_retained is exactly boolean true — false, "true" and 1 are refused as a wrong member set (the transition is owner-signed with them)', () => {
  const root = keyPair(); const pred = keyPair(); const mk = (over) => makeSignedPolicy({ root, parent: P15_PARENT, edit: (la, c) => { c.restore_policy_transition = p15Transition(root, pred.spki, over) } })
  for (const v of [false, 'true', 1, null]) { const r = mk({ predecessor_reader_key_retained: v }); assert.equal(r.policy, null, String(v)); assert.match(r.problems.join(' | '), /restore_policy_transition: wrong members/, String(v)) }
})

test('P15 review gap: a DER with trailing bytes or a non-minimal length has NO key identity (the re-export check), and such a key is refused wherever a key is used; so is an SPKI with NULL algorithm parameters', () => {
  const k = keyPair(); const der = Buffer.from(k.spki, 'base64')
  const variants = { trailing: Buffer.concat([der, Buffer.from([0])]), trailing_five: Buffer.concat([der, Buffer.from([5])]), long_length: Buffer.concat([Buffer.from([0x30, 0x81, 0x2a]), der.subarray(2)]),
    long_length_2: Buffer.concat([Buffer.from([0x30, 0x82, 0x00, 0x2a]), der.subarray(2)]), null_params: Buffer.concat([Buffer.from('302c300706032b65700500032100', 'hex'), der.subarray(12)]) }
  assert.match(ed25519KeyIdentity(k.spki), /^[0-9a-f]{64}$/, 'control: the canonical key has an identity')
  for (const [name, v] of Object.entries(variants)) {
    const b64 = v.toString('base64'); assert.equal(Buffer.from(b64, 'base64').equals(v), true, `${name}: a canonical BASE64 of a non-canonical DER (only the DER re-export can tell)`)
    assert.equal(ed25519KeyIdentity(b64), null, `${name}: no identity`)
    p15Bad((la) => { la.generation_authority.spki = b64 }, /generation_authority/, `${name}: an authority key`)
    p15Bad((la, c) => { c.owner_root_of_trust.public_key = b64 }, /owner_root_of_trust|ROOT_NOT_PINNED/, `${name}: the owner root`)
    assert.throws(() => testTrustRoot({ key_id: 'test-owner-root-1', public_key: b64 }), /TRUST_ROOT\.KEY_INVALID/, `${name}: a trust root`)
    const keys = makeKeys(); const id = Object.keys(keys.trusted_keys)[0]; keys.trusted_keys[id] = { ...keys.trusted_keys[id], public_key: b64 }
    const s = makeSignedPolicy({ keys }); assert.equal(s.policy, null, `${name}: a trusted issuer key`)
  }
})

test('P15 review gap: the bundle must name the pinned root under the SAME key id — the same key under another key id is POLICY.ROOT_NOT_PINNED', () => {
  const root = keyPair(); const s = makeSignedPolicy({ root, edit: (la, c) => { c.owner_root_of_trust.key_id = 'test-owner-root-9' } })
  assert.deepEqual(s.problems, ['POLICY.ROOT_NOT_PINNED'], 'same public key, other key id'); assert.ok(makeSignedPolicy({ root }).policy, 'control: the same key under the pinned id')
})

test('P15 review gap: every live-authority sub-object is exact — an extra or a missing member refuses (containment, issuer_keys, owner_actions, worker, accounts)', () => {
  p15Bad((la) => { la.containment.extra = 1 }, /containment must be exactly/, 'containment: extra member'); p15Bad((la) => { delete la.containment.switch_authority }, /containment must be exactly/, 'containment: missing member')
  p15Bad((la) => { delete la.issuer_keys.orchestrator }, /issuer_keys must name one distinct key id for each issuer role/, 'issuer_keys: missing role'); p15Bad((la) => { la.issuer_keys.extra_role = 'k-extra' }, /issuer_keys must name one distinct key id for each issuer role/, 'issuer_keys: extra role')
  p15Bad((la, c) => { c.owner_actions.extra = 1 }, /owner_actions: must be exactly/, 'owner_actions: extra member'); p15Bad((la, c) => { c.owner_actions.release_reservation_disposition.extra = 1 }, /owner_actions: must be exactly/, 'owner_actions: extra disposition member')
  p15Bad((la, c) => { delete c.owner_actions.release_reservation_disposition.single_use }, /owner_actions: must be exactly/, 'owner_actions: missing disposition member')
  p15Bad((la) => { la.worker.extra = 1 }, /worker must be exactly the isolated worker pin/, 'worker: extra field'); p15Bad((la) => { delete la.worker.cli_version }, /worker must be exactly the isolated worker pin/, 'worker: missing field')
  p15Bad((la) => { la.accounts.extra = 1 }, /accounts: must be exactly/, 'accounts: extra field'); p15Bad((la) => { delete la.accounts.controller_sid }, /accounts: must be exactly/, 'accounts: missing field')
  p15Bad((la) => { la.accounts.roles.controller.extra = 1 }, /accounts: role controller malformed/, 'accounts: extra role member')
})

test('P15 review gap: a live authority needs a VALID owner root of trust and the owner action (validateContract, which the signed loader reaches only after the root is pinned)', () => {
  const mk = () => { const c = structuredClone(loadContractFile()); c.owner_root_of_trust = { key_id: 'test-owner-root-1', alg: 'ed25519', public_key: keyPair().spki }; c.owner_actions = { release_reservation_disposition: { issuer: 'owner', single_use: true } }
    c.live_authority = liveAuthorityFixture({ trusted_keys: makeKeys().trusted_keys }).liveAuthority; return c }
  assert.deepEqual(validateContract(mk()), [], 'control')
  const REQ = /requires a valid contract\.owner_root_of_trust and contract\.owner_actions/
  { const c = mk(); delete c.owner_root_of_trust; assert.match(validateContract(c).join(' | '), REQ, 'absent root') }
  for (const edit of [(r) => { r.alg = 'rsa' }, (r) => { r.public_key = r.public_key.replace(/=+$/, '') }, (r) => { r.extra = 1 }, (r) => { delete r.key_id }]) { const c = mk(); edit(c.owner_root_of_trust); assert.match(validateContract(c).join(' | '), REQ, 'invalid root') }
  { const c = mk(); delete c.owner_actions; assert.match(validateContract(c).join(' | '), REQ, 'absent owner action') }
})

test('P15 L-5 order: POLICY.SIGNED_EQUIVOCATION is reported only AFTER the signature, signer and root checks — a same-sequence, different-revision statement that is badly signed, signed under another key id or bound to another root gets THAT code', () => {
  const s = makeSignedPolicy(); const prev = { revision: s.revision, sequence: 1 }; const issued = s.envelope.statement.issued_at
  const twin = makeSignedPolicy({ root: s.root, keys: s.keys, sequence: 1 }); assert.notEqual(twin.revision, s.revision); assert.equal(twin.envelope.statement.sequence, prev.sequence)
  const both = (env, label, codes) => {
    assert.deepEqual(loadSignedPolicy(env, { trustRoot: s.trustRoot, previous: prev, now: issued + 1000 }).problems, codes, `${label}: loadSignedPolicy`)
    assert.deepEqual(checkSignedPolicyDocument(env, { root: s.plainRoot, previous: prev, now: issued + 1000 }).problems, codes, `${label}: checkSignedPolicyDocument`)
  }
  both(twin.envelope, 'control: validly signed, pinned root', ['POLICY.SIGNED_EQUIVOCATION'])
  const badSig = structuredClone(twin.envelope); badSig.signature = signStatement(badSig.statement, keyPair()); both(badSig, '(a) a signature by another key', ['POLICY.SIGNATURE_INVALID'])
  const otherId = structuredClone(twin.envelope); otherId.signature = signStatement(otherId.statement, s.root, 'test-owner-root-2'); both(otherId, '(b) another signer key id', ['POLICY.SIGNER_NOT_TRUST_ROOT'])
  const foreign = makeSignedPolicy({ root: s.root, keys: s.keys, sequence: 1, edit: (la, c) => { c.owner_root_of_trust.public_key = keyPair().spki } }); assert.notEqual(foreign.revision, s.revision)
  both(foreign.envelope, '(c) correctly signed, the bundle names another root', ['POLICY.ROOT_NOT_PINNED'])
  const otherKeyId = makeSignedPolicy({ root: s.root, keys: s.keys, sequence: 1, edit: (la, c) => { c.owner_root_of_trust.key_id = 'test-owner-root-9' } }); assert.notEqual(otherKeyId.revision, s.revision)
  both(otherKeyId.envelope, '(c) correctly signed, the bundle names the same key under another key id', ['POLICY.ROOT_NOT_PINNED'])
})
