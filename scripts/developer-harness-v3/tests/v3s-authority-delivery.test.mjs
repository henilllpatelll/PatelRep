// Gamma Session 8 (independent review A1, A2, D1, D2, D3; A3 is covered by d34-issuer's issuer-main refusals) — signed-policy rollback protection through the consumer's own durable high-water state, mandatory
// policy-bound recovery authority, and the release reader's CI Gate provenance, busy state and production run identity. Synthetic policies and views only; nothing here is live.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { commitAcceptedPolicy, loadAcceptedSignedPolicy, verifyAcceptedSignedPolicy } from '../lib/policy-revision-store.mjs'
import { acquireLock, releaseLock } from '../lib/atomic.mjs'
import { openLedgerForStart } from '../orchestrator/recovery.mjs'
import { createLedgerRecoveryOperations } from '../ops/live-recovery-transport.mjs'
import { V3_ROOT, mintReviewedTransports } from '../transports/registry.mjs'
import { LIVE_PORTS } from '../orchestrator/live/adapter-ports.mjs'
import { SHARED_TRANSPORT_MODULES } from '../orchestrator/live/reviewed-transports.mjs'
import { isPolicyAuthority, liveAuthorityFromPolicy } from '../orchestrator/live/policy-authority.mjs'
import { accountEndpoint } from '../transports/ipc-client.mjs'
import { checkState, WORKFLOWS as CHECK_WORKFLOWS } from '../orchestrator/delivery/required-checks.mjs'
import { makeSignedPolicy } from './support/signed-policy.mjs'
import { inertWorker } from './support/inert-worker.mjs'

const tmp = () => mkdtempSync(path.join(os.tmpdir(), 'v3s-'))
const NOW = Date.parse('2026-12-16T00:00:00Z')

test('A1 signed-policy rollback: the consumer\'s own last accepted revision gates every load — restart and replay pass, the next revision advances it, an older (key-restoring) or forked revision is refused; missing state needs the owner\'s exact bootstrap pin; corrupt state is refused', () => {
  const s1 = makeSignedPolicy(); const s2 = makeSignedPolicy({ root: s1.root, parent: s1.revision, sequence: 2 }); const fork = makeSignedPolicy({ root: s1.root, parent: s1.revision, sequence: 2 })
  assert.ok(s1.envelope && s2.envelope && s1.revision !== s2.revision); const tr = s1.trustRoot; const file = path.join(tmp(), 'policy-state.json')
  const load = (env, bootstrap = null) => loadAcceptedSignedPolicy(env, { trustRoot: tr, stateFile: file, bootstrap, now: NOW })
  assert.deepEqual(load(s1.envelope).problems, ['POLICY.STATE_MISSING'], 'no state, no owner pin: nothing is accepted (no new bootstrap authority)')
  assert.deepEqual(load(s1.envelope, { revision: s2.revision, sequence: 2 }).problems, ['POLICY.BOOTSTRAP_MISMATCH'])
  assert.equal(load(s1.envelope, { revision: s1.revision, sequence: 1 }).ok, true, 'the owner-pinned first revision')
  assert.equal(load(s1.envelope).ok, true, 'a restart / replay of the same statement'); assert.equal(load(s2.envelope).ok, true, 'exactly the next revision')
  assert.deepEqual(load(s1.envelope).problems, ['POLICY.SIGNED_ROLLBACK'], 'the older revision (whose keys s2 may have removed or revoked) never loads again')
  assert.deepEqual(verifyAcceptedSignedPolicy(s1.envelope, { trustRoot: tr, stateFile: file, now: NOW }).problems, ['POLICY.SIGNED_ROLLBACK'], 'verification ALONE refuses it (the commit step is only a second line of defence)')
  assert.deepEqual(load(s1.envelope, { revision: s1.revision, sequence: 1 }).problems, ['POLICY.SIGNED_ROLLBACK'], 'a bootstrap pin never overrides the stored state')
  assert.deepEqual(load(fork.envelope).problems, ['POLICY.SIGNED_ROLLBACK'], 'a fork at the same sequence is refused')
  writeFileSync(file, '{"revision":"x"}'); assert.deepEqual(load(s2.envelope).problems, ['POLICY.STATE_CORRUPT'])
  assert.deepEqual(loadAcceptedSignedPolicy(s1.envelope, { trustRoot: tr }).problems, ['POLICY.STATE_NOT_CONFIGURED'])
})

test('Track 1 policy store, strict read: ONLY ENOENT means absent — a directory in the way, an unreadable path or a symlink at the state path is POLICY.STATE_UNREADABLE, never the bootstrap fallback, and nothing is written', () => {
  const s1 = makeSignedPolicy(); const tr = s1.trustRoot; const boot = { revision: s1.revision, sequence: 1 }; const dir = tmp()
  const verify = (file) => verifyAcceptedSignedPolicy(s1.envelope, { trustRoot: tr, stateFile: file, bootstrap: boot, now: NOW })
  const absent = path.join(dir, 'absent.json'); assert.equal(verify(absent).ok, true, 'ENOENT: the owner-pinned first revision'); assert.equal(existsSync(absent), false, 'verify never writes')
  const asDir = path.join(dir, 'state-is-a-directory.json'); mkdirSync(asDir); assert.deepEqual(verify(asDir).problems, ['POLICY.STATE_UNREADABLE'], 'a directory at the state path')
  assert.deepEqual(loadAcceptedSignedPolicy(s1.envelope, { trustRoot: tr, stateFile: asDir, bootstrap: boot, now: NOW }).problems, ['POLICY.STATE_UNREADABLE'])
  const invalid = `${path.join(dir, 'x')}\u0000y.json`; assert.deepEqual(verify(invalid).problems, ['POLICY.STATE_UNREADABLE'], 'a path the file system cannot stat (not ENOENT)')
  const real = path.join(dir, 'real.json'); assert.equal(loadAcceptedSignedPolicy(s1.envelope, { trustRoot: tr, stateFile: real, bootstrap: boot, now: NOW }).ok, true)
  const link = path.join(dir, 'link.json'); let linked = true; try { symlinkSync(real, link, 'file') } catch (e) { if (!['EPERM', 'EACCES', 'ENOSYS'].includes(e.code)) throw e; linked = false }
  if (linked) assert.deepEqual(verify(link).problems, ['POLICY.STATE_UNREADABLE'], 'a symlink at the state path (even to a valid state)')
  const jdir = path.join(dir, 'junction-target'); mkdirSync(jdir); const j = path.join(dir, 'junction.json'); symlinkSync(jdir, j, 'junction'); assert.deepEqual(verify(j).problems, ['POLICY.STATE_UNREADABLE'], 'a junction / directory reparse point at the state path')
})

test('Track 1 policy store, verify / commit split: verify writes NOTHING (not even for the bootstrap), commit advances the state exactly once under the strict lock, a stale writer never lowers the stored sequence, the same revision is a no-op and a held lock is refused', () => {
  const s1 = makeSignedPolicy(); const s2 = makeSignedPolicy({ root: s1.root, parent: s1.revision, sequence: 2 }); const s3 = makeSignedPolicy({ root: s1.root, parent: s2.revision, sequence: 3 }); const tr = s1.trustRoot; const boot = { revision: s1.revision, sequence: 1 }
  const file = path.join(tmp(), 'policy-state.json'); const o = (extra = {}) => ({ trustRoot: tr, stateFile: file, bootstrap: boot, now: NOW, ...extra }); const stored = () => (existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : null)
  const v1 = verifyAcceptedSignedPolicy(s1.envelope, o()); assert.equal(v1.ok, true); assert.equal(stored(), null, 'verify wrote nothing'); assert.deepEqual(verifyAcceptedSignedPolicy(s2.envelope, o()).problems, ['POLICY.BOOTSTRAP_MISMATCH'], 'the bootstrap rule is part of verify')
  assert.equal(stored(), null)
  assert.deepEqual(commitAcceptedPolicy({ ok: true, policy: v1.policy }).problems, ['POLICY.NOT_VERIFIED'], 'only a result the store verified can be committed')
  const stale = verifyAcceptedSignedPolicy(s1.envelope, o()) // a second process verified the same first revision against the SAME (absent) state
  assert.deepEqual(commitAcceptedPolicy(v1), { ok: true, written: true }); assert.deepEqual({ r: stored().revision, s: stored().sequence }, { r: s1.revision, s: 1 })
  const v2 = verifyAcceptedSignedPolicy(s2.envelope, o()); assert.equal(v2.ok, true); assert.equal(stored().sequence, 1, 'verifying the next revision does not advance the state')
  assert.deepEqual(commitAcceptedPolicy(v2), { ok: true, written: true }); assert.equal(stored().sequence, 2)
  const before = readFileSync(file, 'utf8'); assert.deepEqual(commitAcceptedPolicy(stale).problems, ['POLICY.STATE_MOVED'], 'the stale writer (verified against the absent state) is refused'); assert.equal(readFileSync(file, 'utf8'), before, 'the stored sequence was not lowered')
  const v2again = verifyAcceptedSignedPolicy(s2.envelope, o({ now: NOW + 5000 })); assert.deepEqual(commitAcceptedPolicy(v2again), { ok: true, written: false }); assert.equal(readFileSync(file, 'utf8'), before, 'the same revision again rewrites nothing')
  const v3 = verifyAcceptedSignedPolicy(s3.envelope, o()); const v2b = verifyAcceptedSignedPolicy(s2.envelope, o()); assert.equal(commitAcceptedPolicy(v3).ok, true); assert.equal(stored().sequence, 3)
  assert.deepEqual(commitAcceptedPolicy(v2b).problems, ['POLICY.STATE_MOVED'], 'a writer that verified revision 2 before revision 3 was committed cannot lower the state'); assert.equal(stored().sequence, 3)
  const v4 = verifyAcceptedSignedPolicy(s3.envelope, o()); const lockFile = `${file}.lock`; const held = acquireLock(lockFile, { execution_id: 'other', acquired_at: new Date().toISOString() }, { isHolderAlive: () => true, strict: true }); assert.equal(held.ok, true)
  try { assert.deepEqual(commitAcceptedPolicy(v4).problems, ['POLICY.STATE_BUSY'], 'a live holder of the strict lock is never broken') } finally { releaseLock(lockFile, { execution_id: 'other', nonce: held.nonce }) }
  assert.equal(existsSync(lockFile), false, 'no lock is left behind after a commit'); assert.deepEqual(commitAcceptedPolicy(v4), { ok: true, written: false })
  assert.equal(existsSync(lockFile), false, 'the commit released its own lock (nonce-checked)')
})

test('A2 policy-bound recovery authority: a live start and a live ledger recovery exist only with the verified policy\'s authority; simulation is explicit; the registry injects the policy authority and refuses a caller\'s', async () => {
  assert.deepEqual(openLedgerForStart(path.join(tmp(), 'l.sqlite'), { lock: null, issuer: null }), { ok: false, code: 'START.AUTHORITY_REQUIRED' })
  const witness = { read: () => null, highest: () => null }
  assert.throws(() => createLedgerRecoveryOperations({ witness }), /RECOVERY\.AUTHORITY_REQUIRED/, 'no policy authority, not simulated: refused')
  const f = inertWorker(); try {
    assert.throws(() => createLedgerRecoveryOperations({ witness, authority: f.authority, simulated: true }), /RECOVERY\.SIMULATION_WITH_AUTHORITY/)
    for (const extra of [{ authority: f.authority }, { simulated: true }]) {
      const r = await mintReviewedTransports({ policy: f.policy, localDeps: { backup_restore: { witness, ...extra } } })
      assert.equal(r.ok, false); assert.ok(r.problems.includes('TRANSPORT.CONSTRUCTOR_AUTHORITY_REFUSED:backup_restore'), JSON.stringify(r.problems).slice(0, 200))
    }
  } finally { f.close() }
})

test('A2 registry injection: under a signed policy the backup_restore transport is built with exactly the VERIFIED policy authority (never simulated, never without it) and the real recovery operations accept it; start-up takes the policy authority even beside a simulation flag', async () => {
  // the pinned backup_restore module is a thin wrapper that RECORDS the argument the registry builds it with and hands it to the REAL createLedgerRecoveryTransport (so the real constructor judges it)
  const root = mkdtempSync(path.join(os.tmpdir(), 'v3s-a2-')); mkdirSync(path.join(root, 'transports')); mkdirSync(path.join(root, 'ops'))
  writeFileSync(path.join(root, 'transports/fixture-port.mjs'), ["export const createPortTransport = () => async () => ({ status: 200, body: {} })", "export const createMaintenanceShutdownTransport = () => async () => ({ status: 200, body: {} })", ''].join('\n'))
  writeFileSync(path.join(root, 'ops/a2-recovery.mjs'), [`import { createLedgerRecoveryTransport as real } from ${JSON.stringify(pathToFileURL(path.join(V3_ROOT, 'ops/live-recovery-transport.mjs')).href)}`,
    'export const createLedgerRecoveryTransport = (o) => { globalThis.__dh3s9A2 = o; return real(o) }', ''].join('\n'))
  const sha = (f) => createHash('sha256').update(readFileSync(f)).digest('hex'); const pin = (rel) => ({ module: rel, sha256: sha(path.join(root, rel)) })
  const transportPins = { ports: Object.fromEntries(Object.keys(LIVE_PORTS).map((id) => [id, pin(id === 'backup_restore' ? 'ops/a2-recovery.mjs' : 'transports/fixture-port.mjs')])), shared: Object.fromEntries(SHARED_TRANSPORT_MODULES.map((f) => [f, sha(path.join(V3_ROOT, f))])) }
  const s = makeSignedPolicy({ fixture: { transportPins } }); assert.ok(s.policy, String(s.problems)); const A = liveAuthorityFromPolicy(s.policy).authority
  const witness = { read: () => null, highest: () => null }; delete globalThis.__dh3s9A2
  const r = await mintReviewedTransports({ moduleRoot: root, endpointFor: (h) => accountEndpoint(h, { platform: 'win32' }), policy: s.policy, localDeps: { backup_restore: { witness }, maintenance_shutdown: {} } })
  assert.equal(r.ok, true, String(JSON.stringify(r.problems ?? null)).slice(0, 300))
  const got = globalThis.__dh3s9A2; assert.ok(got, 'the pinned backup_restore module was built by the registry')
  assert.equal(Object.hasOwn(got, 'simulated'), false, 'never a simulated construction'); assert.equal(isPolicyAuthority(got.authority), true, 'the VERIFIED policy authority (a branded policy authority, not a lookalike)')
  assert.equal(got.authority.revision, A.revision); assert.deepEqual(got.authority.restoreAuthorities, A.restoreAuthorities); assert.equal(got.authority.generationAuthority.key_id, A.generationAuthority.key_id)
  assert.equal(typeof createLedgerRecoveryOperations({ ...got, restoreAuthority: { admit: () => null, authorities: A.restoreAuthorities.map((x) => ({ ...x })) } }), 'function', 'the real operations accept it with exactly the policy restore keys')
  assert.deepEqual(openLedgerForStart(path.join(tmp(), 'l.sqlite'), { lock: null, issuer: null, authority: A, simulated: true }), { ok: false, code: 'START.GENERATION_ISSUER_NOT_POLICY' }, 'start-up: the policy authority governs; a simulation flag beside it changes nothing')
  delete globalThis.__dh3s9A2
})

// a reader view with ONE main push run of ci.yml for `sha`, its complete job listing and the job's own CI Gate check run
function view({ sha = 'a'.repeat(40), app = 15368, bound = true, workflow = CHECK_WORKFLOWS.ci, blob = 'b'.repeat(40), trustedBlob = 'b'.repeat(40), event = 'push', branch = 'main' } = {}) {
  const run = { id: 9, workflow, event, head_sha: sha, head_branch: branch, pr_number: null, attempt: 1, status: 'completed', conclusion: 'success', created_at: NOW - 1000, check_suite_id: 77, workflow_blob_sha: blob }
  const check = { id: 501, name: 'CI Gate', head_sha: sha, app_id: app, status: 'completed', conclusion: 'success', check_suite_id: 77, details_url: null, run_id: bound ? 9 : null, attempt: bound ? 1 : null }
  const jobs = bound ? [{ id: 31, run_id: 9, run_attempt: 1, check_run_id: 501, name: 'CI Gate', status: 'completed', conclusion: 'success', head_sha: sha }] : []
  return { at: NOW, runs: [run], checks: [check], jobs, job_listings: [{ run_id: 9, run_attempt: 1, complete: true, total_count: jobs.length }], trusted_workflow_blobs: { [CHECK_WORKFLOWS.ci]: trustedBlob } }
}
const ciGate = (v) => checkState(v, { name: 'CI Gate', workflow: CHECK_WORKFLOWS.ci, head_sha: 'a'.repeat(40), head_branch: 'main', events: ['push'] }).state

test('D1 release CI Gate provenance: only the job\'s own check run of a push run of the TRUSTED ci.yml on main for the exact target counts — an unattached (API-created) check, another app, another workflow or definition, another branch never do', () => {
  assert.equal(ciGate(view()), 'success', 'the control: a real CI Gate of the target')
  assert.notEqual(ciGate(view({ bound: false })), 'success', 'a check run bound to no job (checks: write forgery)')
  assert.notEqual(ciGate(view({ app: 1 })), 'success', 'another app'); assert.notEqual(ciGate(view({ workflow: '.github/workflows/other.yml' })), 'success', 'another workflow')
  assert.notEqual(ciGate(view({ blob: 'c'.repeat(40) })), 'success', 'a definition that is not trusted main\'s'); assert.notEqual(ciGate(view({ branch: 'dh3/x', event: 'pull_request' })), 'success', 'not a push on main')
})

test('D2/D3 production busy state and run identity: every nonterminal state is busy; release, stabilization and incident evidence comes only from runs with the C-3 identity (source-level contract of the production model and the release reader)', async () => {
  const { readFileSync } = await import('node:fs')
  const rr = readFileSync(new URL('../orchestrator/issuer/release-reader.mjs', import.meta.url), 'utf8'); const pv = readFileSync(new URL('../transports/github/production-view.mjs', import.meta.url), 'utf8')
  assert.match(rr, /const busyOf = \(p\) => p\.runs\.some\(\(r\) => \[WORKFLOWS\.release, WORKFLOWS\.rollback\]\.includes\(r\.workflow\) && r\.status !== 'completed'\)/, 'D2: waiting, pending, requested and any new state are busy')
  for (const fn of ['releaseRunOf', 'stabilizationOf']) assert.match(rr, new RegExp(`const ${fn} = [^\\n]*evidenceRuns\\(p\\)`), `D3: ${fn} reads only identity-checked runs`)
  assert.match(pv, /const trusted = r\.event === 'workflow_dispatch' && r\.head_branch === 'main'/); assert.match(pv, /if \(s\.event !== 'workflow_run' \|\| s\.head_branch !== 'main' \|\| s\.path !== WORKFLOWS\.stabilization \|\| s\.head_repository\?\.full_name !== R\) continue/)
  assert.match(pv, /y\.trusted === true\)\) continue \/\/ D3: an incident of no trusted release run admits nothing/)
})

test('D1 the release reader applies that rule: its CI Gate admission is checkState on the trusted ci.yml push run of main (source-level contract; the behaviour is the D1 test above)', async () => {
  const { readFileSync } = await import('node:fs'); const rr = readFileSync(new URL('../orchestrator/issuer/release-reader.mjs', import.meta.url), 'utf8')
  assert.match(rr, /if \(checkState\(r\.view, \{ name: 'CI Gate', workflow: CHECK_WORKFLOWS\.ci, head_sha: rel\.target_sha, head_branch: 'main', events: \['push'\] \}\)\.state !== 'success'\) return refuse\('ISSUER\.TARGET_CI_NOT_GREEN'\)/)
  assert.ok(!/k\.name === 'CI Gate' && k\.head_sha === rel\.target_sha/.test(rr), 'no admission by check name and sha')
})
