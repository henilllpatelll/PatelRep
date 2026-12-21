// Gamma Session 8 (independent review A1, A2, D1, D2, D3; A3 is covered by d34-issuer's issuer-main refusals) — signed-policy rollback protection through the consumer's own durable high-water state, mandatory
// policy-bound recovery authority, and the release reader's CI Gate provenance, busy state and production run identity. Synthetic policies and views only; nothing here is live.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { commitAcceptedPolicy, loadAcceptedSignedPolicy, policyLockProblem, verifyAcceptedSignedPolicy, LOCK_MAX_AGE_MS } from '../lib/policy-revision-store.mjs'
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
  assert.deepEqual(load(fork.envelope).problems, ['POLICY.SIGNED_EQUIVOCATION'], 'a fork at the same sequence is refused as equivocation (P15, L-5: two different statements signed at one sequence)')
  writeFileSync(file, '{"revision":"x"}'); assert.deepEqual(load(s2.envelope).problems, ['POLICY.STATE_CORRUPT'])
  assert.deepEqual(loadAcceptedSignedPolicy(s1.envelope, { trustRoot: tr }).problems, ['POLICY.STATE_NOT_CONFIGURED'])
})

test('Track 1 policy store, strict read: ONLY ENOENT means absent — a directory in the way, an unreadable path or a symlink at the state path is POLICY.STATE_UNREADABLE, never the bootstrap fallback, and nothing is written', (t) => {
  const s1 = makeSignedPolicy(); const tr = s1.trustRoot; const boot = { revision: s1.revision, sequence: 1 }; const dir = tmp()
  const verify = (file) => verifyAcceptedSignedPolicy(s1.envelope, { trustRoot: tr, stateFile: file, bootstrap: boot, now: NOW })
  const absent = path.join(dir, 'absent.json'); assert.equal(verify(absent).ok, true, 'ENOENT: the owner-pinned first revision'); assert.equal(existsSync(absent), false, 'verify never writes')
  const asDir = path.join(dir, 'state-is-a-directory.json'); mkdirSync(asDir); assert.deepEqual(verify(asDir).problems, ['POLICY.STATE_UNREADABLE'], 'a directory at the state path')
  assert.deepEqual(loadAcceptedSignedPolicy(s1.envelope, { trustRoot: tr, stateFile: asDir, bootstrap: boot, now: NOW }).problems, ['POLICY.STATE_UNREADABLE'])
  const invalid = `${path.join(dir, 'x')}\u0000y.json`; assert.deepEqual(verify(invalid).problems, ['POLICY.STATE_UNREADABLE'], 'a path the file system cannot stat (not ENOENT)')
  const real = path.join(dir, 'real.json'); assert.equal(loadAcceptedSignedPolicy(s1.envelope, { trustRoot: tr, stateFile: real, bootstrap: boot, now: NOW }).ok, true)
  const link = path.join(dir, 'link.json'); let linked = true; try { symlinkSync(real, link, 'file') } catch (e) { if (!['EPERM', 'EACCES', 'ENOSYS'].includes(e.code)) throw e; linked = false }
  if (linked) assert.deepEqual(verify(link).problems, ['POLICY.STATE_UNREADABLE'], 'a symlink at the state path (even to a valid state)')
  else t.diagnostic('SYMLINK_CASE_NOT_EXERCISED: creating a file symlink needs a privilege this host account lacks (EPERM / EACCES); the junction and directory cases below still ran')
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

test('Track 1 policy store, lock failure codes: a live concurrent start is POLICY.STATE_BUSY, an unwritable state directory is POLICY.STATE_UNWRITABLE, and every stale or ambiguous lock (unreadable lock, leftover takeover mutex, ambiguous takeover) is the distinct POLICY.STATE_LOCK_STALE; a dead holder is taken over', () => {
  const fresh0 = { acquired_at: new Date().toISOString() }; for (const [code, want, holder] of [['LOCK.HELD', 'POLICY.STATE_BUSY', fresh0], ['LOCK.HELD', 'POLICY.STATE_LOCK_STALE', null], ['LOCK.HELD', 'POLICY.STATE_LOCK_STALE', { acquired_at: 'not a time' }], ['LOCK.HELD', 'POLICY.STATE_LOCK_STALE', { acquired_at: new Date(Date.now() + 3600_000).toISOString() }], ['LOCK.IO_ERROR', 'POLICY.STATE_UNWRITABLE'], ['LOCK.HELD_UNREADABLE', 'POLICY.STATE_LOCK_STALE'], ['LOCK.TAKEOVER_BUSY', 'POLICY.STATE_LOCK_STALE'], ['LOCK.AMBIGUOUS', 'POLICY.STATE_LOCK_STALE'], ['LOCK.SOMETHING_ELSE', 'POLICY.STATE_LOCK_STALE']]) assert.equal(policyLockProblem(code, holder), want, `${code} ${JSON.stringify(holder ?? null)}`)
  const s1 = makeSignedPolicy(); const tr = s1.trustRoot; const boot = { revision: s1.revision, sequence: 1 }; const dir = tmp(); const dead = 2147483646 /* above every platform's PID range (Windows, Linux pid_max 4194304, macOS 99999): kill(pid, 0) reports ESRCH and no process can reuse it */; assert.throws(() => process.kill(dead, 0), (e) => e.code === 'ESRCH', 'the dead PID is dead')
  const fresh = (name) => { const file = path.join(dir, name); const v = verifyAcceptedSignedPolicy(s1.envelope, { trustRoot: tr, stateFile: file, bootstrap: boot, now: NOW }); assert.equal(v.ok, true); return { file, v } }
  const record = (pid, at = new Date().toISOString()) => JSON.stringify({ pid, nonce: 'n'.repeat(24), execution_id: 'policy-state', acquired_at: at })
  { const { file, v } = fresh('garbage.json'); writeFileSync(`${file}.lock`, '{not json'); assert.deepEqual(commitAcceptedPolicy(v).problems, ['POLICY.STATE_LOCK_STALE'], 'an unreadable lock file'); assert.equal(existsSync(file), false, 'nothing was written') }
  { const { file, v } = fresh('mutex.json'); writeFileSync(`${file}.lock`, record(dead)); writeFileSync(`${file}.lock.takeover`, record(dead)); assert.deepEqual(commitAcceptedPolicy(v).problems, ['POLICY.STATE_LOCK_STALE'], 'a dead holder AND a leftover takeover mutex: never broken automatically'); assert.equal(existsSync(file), false) }
  { const { file, v } = fresh('dead.json'); writeFileSync(`${file}.lock`, record(dead)); assert.deepEqual(commitAcceptedPolicy(v), { ok: true, written: true }, 'a lock whose holder is verifiably gone is taken over'); assert.equal(existsSync(`${file}.lock`), false) }
  { const { file, v } = fresh('live.json'); writeFileSync(`${file}.lock`, record(process.pid)); assert.deepEqual(commitAcceptedPolicy(v).problems, ['POLICY.STATE_BUSY'], 'a live holder with a fresh acquisition time'); assert.equal(existsSync(file), false) }
  for (const [name, at] of [['old', new Date(Date.now() - LOCK_MAX_AGE_MS - 60_000).toISOString()], ['unreadable', 'sometime']]) { const { file, v } = fresh(`reused-${name}.json`); writeFileSync(`${file}.lock`, record(process.pid, at)); assert.deepEqual(commitAcceptedPolicy(v).problems, ['POLICY.STATE_LOCK_STALE'], `a live PID with an ${name} acquisition time is a reused PID, not a concurrent start`); assert.equal(existsSync(file), false); assert.equal(existsSync(`${file}.lock`), true, 'the lock is never broken automatically') }
  { const blocker = path.join(dir, 'a-file'); writeFileSync(blocker, 'x'); const file = path.join(blocker, 'state.json'); const v = verifyAcceptedSignedPolicy(s1.envelope, { trustRoot: tr, stateFile: file, bootstrap: boot, now: NOW })
    if (v.ok) assert.deepEqual(commitAcceptedPolicy(v).problems, ['POLICY.STATE_UNWRITABLE'], 'a state directory that cannot be created') // Windows reports ENOENT for a path below a file
    else assert.deepEqual(v.problems, ['POLICY.STATE_UNREADABLE'], 'POSIX reports ENOTDIR: refused already at verify (still never the bootstrap)') }
})

test('Track 1 policy store, concurrent and failing commits: the same statement verified by two starts is a no-op success for the second; a failing lock release after the write is a warning on an ok result (never an exception or a refusal); the verified statement is a frozen snapshot', () => {
  const s1 = makeSignedPolicy(); const tr = s1.trustRoot; const boot = { revision: s1.revision, sequence: 1 }; const dir = tmp(); const o = (file) => ({ trustRoot: tr, stateFile: file, bootstrap: boot, now: NOW })
  { const file = path.join(dir, 'two.json'); const a = verifyAcceptedSignedPolicy(s1.envelope, o(file)); const b = verifyAcceptedSignedPolicy(s1.envelope, o(file)); assert.deepEqual(commitAcceptedPolicy(a), { ok: true, written: true }); const before = readFileSync(file, 'utf8')
    assert.deepEqual(commitAcceptedPolicy(b), { ok: true, written: false }, 'the second concurrent start verified exactly what is stored'); assert.equal(readFileSync(file, 'utf8'), before) }
  // the hook fires right before the release: it either throws (what a Windows EPERM / EBUSY looks like to the caller) or replaces the lock under another nonce (the REAL releaseLock then refuses it with LOCK.NOT_HOLDER)
  for (const [name, mk] of [['throws', () => () => { throw Object.assign(new Error('EPERM'), { code: 'EPERM' }) }], ['refuses', (file) => () => writeFileSync(`${file}.lock`, JSON.stringify({ pid: process.pid, nonce: 'x'.repeat(24), execution_id: 'policy-state' }))]]) {
    const file = path.join(dir, `release-${name}.json`); const v = verifyAcceptedSignedPolicy(s1.envelope, o(file)); let r; assert.doesNotThrow(() => { r = commitAcceptedPolicy(v, { hook: (n) => { if (n === 'release') mk(file)() } }) }, name)
    assert.deepEqual(r, { ok: true, written: true, release_warning: 'POLICY.STATE_LOCK_RELEASE_FAILED' }, name); assert.equal(JSON.parse(readFileSync(file, 'utf8')).revision, s1.revision, 'the write happened'); rmSync(`${file}.lock`, { force: true })
  }
  { const file = path.join(dir, 'snap.json'); const v = verifyAcceptedSignedPolicy(s1.envelope, o(file)); assert.ok(v.ok); v.policy = { revision: 'f'.repeat(64), signed: { sequence: 9 } } // a caller swapping the policy after verification changes nothing
    assert.equal(commitAcceptedPolicy(v).ok, true); const st = JSON.parse(readFileSync(file, 'utf8')); assert.deepEqual({ r: st.revision, s: st.sequence }, { r: s1.revision, s: 1 }, 'the commit used the statement verified, not the result as it is now') }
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

test('P14 policy store, root fingerprint (review H2): the stored state records the root that signed it; a different root is POLICY.ROOT_CHANGED unless the owner\'s bootstrap names exactly {revision, sequence, root_fingerprint} of a NEW statement; a legacy state reads as an unknown root; bootstrap shapes are exact', () => {
  const a = makeSignedPolicy(); const b = makeSignedPolicy({ keys: a.keys }); const fpA = a.trustRoot.fingerprint; const fpB = b.trustRoot.fingerprint; assert.notEqual(fpA, fpB)
  const a2 = makeSignedPolicy({ root: a.root, keys: a.keys, parent: a.revision, sequence: 2 }); const b2 = makeSignedPolicy({ root: b.root, keys: a.keys, parent: a.revision, sequence: 2 }); assert.ok(a2.policy && b2.policy)
  const dir = tmp(); const stateOf = (file) => JSON.parse(readFileSync(file, 'utf8'))
  const load = (file, s, bootstrap = null, trustRoot = s.trustRoot) => loadAcceptedSignedPolicy(s.envelope, { trustRoot, stateFile: file, bootstrap, now: NOW })
  // first start: the bootstrap may name the root fingerprint; it must then match; any other shape is invalid
  { const f = path.join(dir, 'first.json')
    assert.deepEqual(load(f, a).problems, ['POLICY.STATE_MISSING'], 'no state and no bootstrap')
    assert.deepEqual(load(f, a, { revision: a.revision, sequence: 1, root_fingerprint: fpB }).problems, ['POLICY.BOOTSTRAP_MISMATCH'], 'the bootstrap names another root')
    for (const bad of [{ revision: a.revision, sequence: 1, extra: 1 }, { revision: a.revision, sequence: 1, root_fingerprint: 'xyz' }, { revision: a.revision, sequence: 1, root_fingerprint: fpA.toUpperCase() }, { revision: a.revision }, { sequence: 1 }, 'x', 7, []])
      assert.deepEqual(load(f, a, bad).problems, ['POLICY.BOOTSTRAP_INVALID'], JSON.stringify(bad))
    assert.equal(existsSync(f), false, 'nothing was written by a refusal')
    assert.equal(load(f, a, { revision: a.revision, sequence: 1, root_fingerprint: fpA }).ok, true); assert.deepEqual(Object.keys(stateOf(f)).sort(), ['accepted_at', 'revision', 'root_fingerprint', 'sequence']); assert.equal(stateOf(f).root_fingerprint, fpA, 'commit writes the fingerprint') }
  // root change: refused without the exact bootstrap, accepted with it (and only for the NEW statement)
  { const f = path.join(dir, 'rot.json'); assert.equal(load(f, a, { revision: a.revision, sequence: 1 }).ok, true); assert.equal(stateOf(f).root_fingerprint, fpA, 'a {revision, sequence} bootstrap still records the signing root')
    assert.deepEqual(load(f, b2).problems, ['POLICY.ROOT_CHANGED'], 'no bootstrap')
    assert.deepEqual(load(f, b2, { revision: b2.revision, sequence: 2 }).problems, ['POLICY.ROOT_CHANGED'], 'a bootstrap that does not name the fingerprint')
    assert.deepEqual(load(f, b2, { revision: b2.revision, sequence: 2, root_fingerprint: fpA }).problems, ['POLICY.ROOT_CHANGED'], 'the wrong fingerprint')
    assert.deepEqual(load(f, b2, { revision: a2.revision, sequence: 2, root_fingerprint: fpB }).problems, ['POLICY.ROOT_CHANGED'], 'another revision')
    assert.deepEqual(load(f, b2, { revision: b2.revision, sequence: 3, root_fingerprint: fpB }).problems, ['POLICY.ROOT_CHANGED'], 'another sequence')
    assert.deepEqual(verifyAcceptedSignedPolicy(b2.envelope, { trustRoot: b2.trustRoot, stateFile: f, bootstrap: { revision: b2.revision, sequence: 2, root_fingerprint: fpB }, now: NOW }).ok, true, 'the exact bootstrap verifies')
    assert.equal(stateOf(f).sequence, 1, 'verify wrote nothing'); assert.equal(stateOf(f).root_fingerprint, fpA)
    assert.equal(load(f, b2, { revision: b2.revision, sequence: 2, root_fingerprint: fpB }).ok, true); assert.deepEqual({ r: stateOf(f).revision, s: stateOf(f).sequence, f: stateOf(f).root_fingerprint }, { r: b2.revision, s: 2, f: fpB }, 'the stored fingerprint is the new root')
    assert.equal(load(f, b2).ok, true, 'a restart on the new root needs no bootstrap'); assert.deepEqual(load(f, a2).problems, ['POLICY.SIGNED_EQUIVOCATION'], 'the old root cannot sign the next statement of the old chain any more (same sequence as the stored one, a different revision: equivocation, P15 L-5)')
    assert.deepEqual(load(f, a).problems, ['POLICY.SIGNED_ROLLBACK']) }
  // the same root with the same bootstrap shape never counts as a rotation (nothing changes, nothing extra is needed)
  { const f = path.join(dir, 'same.json'); assert.equal(load(f, a, { revision: a.revision, sequence: 1 }).ok, true); assert.equal(load(f, a2).ok, true, 'the same root, the next statement'); assert.equal(stateOf(f).root_fingerprint, fpA) }
  // a LEGACY state ({revision, sequence, accepted_at}: no fingerprint) is still read, as an unknown root: ROOT_CHANGED without the exact bootstrap, never for the stored statement itself
  { const f = path.join(dir, 'legacy.json'); const legacy = () => writeFileSync(f, JSON.stringify({ revision: a.revision, sequence: 1, accepted_at: NOW }))
    legacy(); assert.deepEqual(load(f, a).problems, ['POLICY.ROOT_CHANGED'], 'the stored statement itself: root unknown'); assert.deepEqual(load(f, a, { revision: a.revision, sequence: 1, root_fingerprint: fpA }).problems, ['POLICY.ROOT_CHANGED'], 'even with a bootstrap: it is not a NEW statement')
    assert.deepEqual(load(f, a2).problems, ['POLICY.ROOT_CHANGED'], 'the next statement without a bootstrap'); assert.deepEqual(load(f, a2, { revision: a2.revision, sequence: 2 }).problems, ['POLICY.ROOT_CHANGED'])
    assert.equal(load(f, a2, { revision: a2.revision, sequence: 2, root_fingerprint: fpA }).ok, true, 'the owner names the fingerprint of the next statement'); assert.equal(stateOf(f).root_fingerprint, fpA, 'the state is upgraded') }
  // corrupt shapes stay corrupt
  { const f = path.join(dir, 'corrupt.json')
    for (const bad of [{ revision: a.revision, sequence: 1, accepted_at: NOW, root_fingerprint: 'xyz' }, { revision: a.revision, sequence: 1, accepted_at: NOW, root_fingerprint: null }, { revision: a.revision, sequence: 1, accepted_at: NOW, extra: 1 }, { revision: a.revision, sequence: 1, root_fingerprint: fpA }]) {
      writeFileSync(f, JSON.stringify(bad)); assert.deepEqual(load(f, a2).problems, ['POLICY.STATE_CORRUPT'], JSON.stringify(bad)) } }
  // commit: STATE_MOVED when only the stored fingerprint moved between verify and commit (and for the same statement stored under another root)
  { const f = path.join(dir, 'moved.json'); assert.equal(load(f, a, { revision: a.revision, sequence: 1 }).ok, true)
    const v = verifyAcceptedSignedPolicy(a2.envelope, { trustRoot: a2.trustRoot, stateFile: f, now: NOW }); assert.equal(v.ok, true)
    writeFileSync(f, JSON.stringify({ revision: a.revision, sequence: 1, root_fingerprint: fpB, accepted_at: NOW })); assert.deepEqual(commitAcceptedPolicy(v).problems, ['POLICY.STATE_MOVED'], 'only the stored fingerprint moved'); assert.equal(stateOf(f).root_fingerprint, fpB, 'nothing was written')
    writeFileSync(f, JSON.stringify({ revision: a.revision, sequence: 1, accepted_at: NOW })); assert.deepEqual(commitAcceptedPolicy(v).problems, ['POLICY.STATE_MOVED'], 'the stored state became a legacy one')
    writeFileSync(f, JSON.stringify({ revision: a.revision, sequence: 1, root_fingerprint: fpA, accepted_at: NOW })); assert.deepEqual(commitAcceptedPolicy(v), { ok: true, written: true }, 'unchanged: written'); assert.equal(stateOf(f).root_fingerprint, fpA)
    const v2 = verifyAcceptedSignedPolicy(a2.envelope, { trustRoot: a2.trustRoot, stateFile: f, now: NOW }); writeFileSync(f, JSON.stringify({ revision: a2.revision, sequence: 2, root_fingerprint: fpB, accepted_at: NOW }))
    assert.deepEqual(commitAcceptedPolicy(v2).problems, ['POLICY.STATE_MOVED'], 'the same statement stored under another root is not a no-op'); writeFileSync(f, JSON.stringify({ revision: a2.revision, sequence: 2, root_fingerprint: fpA, accepted_at: NOW }))
    assert.deepEqual(commitAcceptedPolicy(v2), { ok: true, written: false }, 'the same statement under the same root: a no-op') }
})
