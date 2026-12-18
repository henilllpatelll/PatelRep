// V3 activation Track C — the independent ledger freshness witness BRIDGE (reader-signed checkpoints -> disaster recovery), the controller-local recovery transport behind the backup_restore port, and the
// independent remote-state reader. Everything is local and labelled: a simulated reader signs with a TEST key; no account, network or production state exists.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { rh } from './d37-helpers.mjs'
import { GATES } from '../orchestrator/activation-gates.mjs'
import { checkpointWitness, ownerAdmittedRestore, WITNESS_RULES } from '../orchestrator/restore/checkpoint-witness.mjs'
import { createBackup, fileWitness, freshnessDecision } from '../orchestrator/ledger/disaster-recovery.mjs'
import { createLedgerRecoveryOperations, createLedgerRecoveryTransport } from '../ops/live-recovery-transport.mjs'
import { RegisterBoundPortRuntime, createInertTestPort } from './support/inert-live-assembly.mjs'
import { createRecoveryAdapters } from '../orchestrator/live/recovery-adapters.mjs'
import { CredentialCustody } from '../orchestrator/live/custody.mjs'
import { createRemoteStateReader } from '../orchestrator/live/remote-state.mjs'
import { BrokerFence } from '../orchestrator/exclusion/generation.mjs'
import { GenerationIssuer } from '../orchestrator/issuer/generation-issuer.mjs'
import { EmergencyContainment, containmentIdentity } from '../orchestrator/containment/containment.mjs'

const tmp = () => mkdtempSync(path.join(os.tmpdir(), 'v3c-wit-'))
const CLOSED = GATES.map((g) => ({ ...g, status: 'closed' }))
const sid = (n) => `S-1-5-21-1111111111-2222222222-3333333333-${1000 + n}`
const REC = { controller_sid: sid(1), roles: { controller: { account: 'dh3-controller', sid: sid(1), handle_id: 'controller' }, delivery_verifier: { account: 'dh3-reader', sid: sid(3), handle_id: 'reader' } } }

test('witness bridge: a reader-signed checkpoint is the TRUSTED high-water witness; automatic restore keeps EQUALITY, owner-admitted keeps AT LEAST; replayed, forged, stale and foreign checkpoints are never trusted', async () => {
  const h = await rh(); const pol = h.delivery.policy; const op = async () => (await h.delivery.verifier.handle('observe_ledger_checkpoint', {})).envelope
  const c1 = await op(); let current = c1
  const w = checkpointWitness({ source: () => current, policy: pol, now: h.clock.now, maxAgeMs: 3_600_000 }); const r1 = w.read()
  assert.equal(r1.trusted, true); assert.equal(r1.source, 'reader_signed_checkpoint'); assert.equal(r1.ledger_id, h.ledger.meta('ledger_id')); assert.deepEqual(WITNESS_RULES, { automatic: 'equal', owner_admitted: 'at_least' })
  const m = (seq) => ({ ledger_id: r1.ledger_id, authority_seq: seq })
  assert.deepEqual(freshnessDecision(m(r1.authority_seq), w.read()), { ok: true }, 'a backup EQUAL to the newest signed checkpoint is admitted automatically')
  assert.equal(freshnessDecision(m(r1.authority_seq - 1), w.read()).code, 'RESTORE.STALE_BACKUP', 'a backup behind the checkpoint is a rollback')
  assert.equal(freshnessDecision(m(r1.authority_seq + 1), w.read()).code, 'RESTORE.WITNESS_BEHIND', 'a backup AHEAD of the newest checkpoint is unproven (automatic restore needs a checkpoint per backup)')
  assert.deepEqual(ownerAdmittedRestore(m(r1.authority_seq + 1), w), { ok: true }, 'the owner-admitted path keeps the AT-LEAST rule'); assert.equal(ownerAdmittedRestore(m(r1.authority_seq - 1), w).code, 'RESTORE.BACKUP_OLDER_THAN_WITNESS')
  await h.drive({ maxRounds: 20 }); const c2 = await op(); current = c2; const r2 = w.read(); assert.equal(r2.trusted, true); assert.ok(r2.checkpoint_seq > r1.checkpoint_seq)
  current = c1; assert.deepEqual(w.read(), { trusted: false, code: 'WITNESS.CHECKPOINT_REPLAYED', source: 'reader_checkpoint' }, 'an OLDER checkpoint replayed after a newer one is refused')
  const forged = structuredClone(c2); forged.payload.details.authority_seq += 5; current = forged; assert.equal(w.read().trusted, false, 'an altered checkpoint')
  current = c2; const stale = checkpointWitness({ source: () => c2, policy: pol, now: () => h.clock.now() + 10 * 3_600_000, maxAgeMs: 3_600_000 }); assert.equal(stale.read().trusted, false, 'a stale checkpoint')
  assert.equal(freshnessDecision({ ledger_id: 'another-ledger', authority_seq: r2.authority_seq }, w.read()).code, 'RESTORE.WITNESS_LEDGER_MISMATCH')
  current = null; assert.equal(w.read(), null); assert.equal(freshnessDecision(m(1), null).code, 'RESTORE.FRESHNESS_UNPROVEN', 'no witness: quarantine (unchanged rule)')
  assert.throws(() => checkpointWitness({ source: () => c1, policy: pol, now: h.clock.now }), /WITNESS.BRIDGE_NOT_CONFIGURED/)
})

test('recovery transport behind the backup_restore port: backup and verification round-trip through the port and the live schema; restore refuses a healthy ledger; only the checkpoint bridge is accepted as witness', async () => {
  const h = await rh(); const dir = tmp(); const pol = h.delivery.policy; const env = await h.delivery.verifier.handle('observe_ledger_checkpoint', {})
  const witness = checkpointWitness({ source: () => env.envelope, policy: pol, now: h.clock.now, maxAgeMs: 3_600_000 })
  assert.throws(() => createLedgerRecoveryTransport({ L: h.ledger, liveFile: h.ledger.file, backupDir: dir, candidateDir: dir, quarantineDir: dir, lockFile: path.join(dir, 'l'), witness: fileWitness(path.join(dir, 'w.json'), { simulationTrusted: true }), isHolderAlive: () => false }), /RECOVERY.WITNESS_BRIDGE_REQUIRED/, 'a controller-written witness is never the live witness')
  const opts = { simulated: true, L: h.ledger, liveFile: h.ledger.file, backupDir: path.join(dir, 'b'), candidateDir: path.join(dir, 'c'), quarantineDir: path.join(dir, 'q'), lockFile: path.join(dir, 'recover.lock'), witness, isHolderAlive: () => false, now: h.clock.now }
  // INT-03 (integration): the TRANSPORT needs a real-port admission (never present under a test register or a direct call); the inert test drives the same OPERATIONS through the test port
  const real = createLedgerRecoveryTransport(opts); await assert.rejects(() => real('create_backup', {}, { admission: null }), /TRANSPORT\.REAL_PORT_ADMISSION_REQUIRED/); await assert.rejects(() => real('create_backup', {}, { admission: { kind: 'real_port_admission' } }), /TRANSPORT\.REAL_PORT_ADMISSION_REQUIRED/, 'a look-alike admission')
  const transport = createLedgerRecoveryOperations(opts)
  const ledgerId = h.ledger.meta('ledger_id'); const gi = new GenerationIssuer(); const tok = gi.issue({ ledgerIdentity: ledgerId, holder: 'h1' })
  const cdir = tmp(); const cid = containmentIdentity(cdir, { ledgerIdentity: ledgerId, authority: 'a'.repeat(64) }); EmergencyContainment.initialize(cdir, cid)
  const port = createInertTestPort('backup_restore', { transport, gates: CLOSED, fence: new BrokerFence(null, { authority: gi.authority, ledgerIdentity: ledgerId }), containment: new EmergencyContainment({ file: path.join(cdir, 'kill-switch'), expected: cid }) })
  const rec = createRecoveryAdapters({ ports: { backup_restore: port }, custody: new CredentialCustody({ record: REC, needed: ['controller'] }), generation: () => tok })
  const b = await rec.createBackup(); assert.equal(b.ok, true, b.code); assert.equal(b.manifest.ledger_id, ledgerId); assert.match(b.manifest.sha256, /^[0-9a-f]{64}$/)
  assert.deepEqual(await rec.verifyBackup(b.manifest), { ok: true }); assert.deepEqual(await rec.verifyBackup({ ...b.manifest, sha256: 'f'.repeat(64) }), { ok: false, code: 'BACKUP.NOT_FOUND' })
  assert.deepEqual(await rec.restoreLatest({ reason: 'LEDGER.CORRUPT' }), { outcome: 'refused', code: 'RESTORE.LIVE_LEDGER_HEALTHY' }, 'never restores over a healthy live ledger')
  const noCustody = createRecoveryAdapters({ ports: { backup_restore: port }, custody: new CredentialCustody({ record: REC, needed: ['delivery_verifier'] }), generation: () => tok })
  assert.equal((await noCustody.createBackup()).code, 'CUSTODY.ROLE_NOT_PROVISIONED', 'the reader scope can never back up or restore the controller ledger')
  const open = createRecoveryAdapters({ ports: { backup_restore: createInertTestPort('backup_restore', { transport, gates: GATES }) }, custody: new CredentialCustody({ record: REC, needed: ['controller'] }), generation: () => tok })
  assert.equal((await open.createBackup()).code, 'ADAPTER.INACTIVE', 'the real register keeps the port closed')
  void createBackup
})

test('independent remote-state reader: fresh, monotonic, repository-bound snapshots only; a stale or absent view FAILS CLOSED; job logs only as loaded', async () => {
  let now = 1_000_000; let answer = null; const calls = []
  const port = { call: async (op, args, o) => { calls.push([op, o.credential.scope]); if (answer instanceof Error) throw answer; return typeof answer === 'function' ? answer(op, args) : answer } }
  const custody = new CredentialCustody({ record: REC, needed: ['delivery_verifier'] })
  const R = createRemoteStateReader({ port, custody, clock: () => now, repository: 'henilllpatelll/PatelRep', maxAgeMs: 60_000 })
  assert.throws(() => R.view(), /READER.VIEW_NOT_LOADED/, 'nothing is ever signed before the first read')
  answer = { status: 200, body: { view: { repository: 'henilllpatelll/PatelRep', main: 'a'.repeat(40), prs: [] }, observed_at: now } }
  assert.deepEqual(await R.refresh(), { ok: true, observed_at: now }); assert.equal(R.view().main, 'a'.repeat(40)); assert.deepEqual(calls.at(-1), ['read_view', 'delivery_verifier'])
  answer = { status: 200, body: { view: { repository: 'henilllpatelll/PatelRep', main: 'b'.repeat(40) }, observed_at: now - 1 } }; assert.equal((await R.refresh()).code, 'READER.VIEW_ROLLED_BACK'); assert.equal(R.view().main, 'a'.repeat(40), 'the older answer did not replace the snapshot')
  answer = { status: 200, body: { view: { repository: 'someone/else', main: 'c'.repeat(40) }, observed_at: now } }; assert.equal((await R.refresh()).code, 'READER.VIEW_NOT_THIS_REPOSITORY')
  answer = { status: 200, body: { view: { repository: 'henilllpatelll/PatelRep', main: 'c'.repeat(40) }, observed_at: now + 3_600_000 } }; assert.equal((await R.refresh()).code, 'READER.VIEW_FROM_FUTURE')
  answer = { status: 200, body: { view: { repository: 'henilllpatelll/PatelRep', main: 'c'.repeat(40) }, observed_at: now, extra: 1 } }; assert.equal((await R.refresh()).code, 'READER.VIEW_MALFORMED')
  answer = Object.assign(new Error('x'), { code: 'ADAPTER.INACTIVE' }); assert.equal((await R.refresh()).code, 'ADAPTER.INACTIVE')
  now += 61_000; assert.throws(() => R.view(), /READER.VIEW_STALE/, 'a view older than the bound can never be signed as current')
  assert.throws(() => R.jobLog(7, 1), /READER.JOB_LOG_NOT_LOADED/); answer = { status: 200, body: { log: 'step 1 ok' } }; assert.deepEqual(await R.loadJobLog(7, 1), { ok: true }); assert.equal(R.jobLog(7, 1), 'step 1 ok'); assert.throws(() => R.jobLog(7, 2), /READER.JOB_LOG_NOT_LOADED/)
  assert.equal((await R.loadJobLog(7, 0)).code, 'READER.BAD_REQUEST')
})
