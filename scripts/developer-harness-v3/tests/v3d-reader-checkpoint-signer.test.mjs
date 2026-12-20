// V3 activation WP-D — G-LEDGER-FRESHNESS-WITNESS, the SIGNER side: the reader account checkpoints EVERY backup (equality rule of automatic restore) with ONE durable, monotonic sequence in its own state directory,
// through a key handle that never exposes key material; the existing verifier side (checkpoint-witness.mjs bridge, freshnessDecision) accepts exactly its output and refuses replay, rollback, gaps and foreign keys.
// Synthetic keys and temporary ledgers only.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { generateKeyPairSync, sign } from 'node:crypto'
import { Ledger } from '../orchestrator/ledger/ledger.mjs'
import { createBackup, freshnessDecision } from '../orchestrator/ledger/disaster-recovery.mjs'
import { buildPolicyBundle, loadContractFile, loadPolicy, policyRevision } from '../authority/contract.mjs'
import { generateIssuerKey } from '../orchestrator/issuer/key-custody.mjs'
import { observationMessage } from '../orchestrator/delivery/observation.mjs'
import { checkpointWitness } from '../orchestrator/restore/checkpoint-witness.mjs'
import { CHECKPOINT_STATE_FILE, CheckpointStore, accountKeyHandle, checkpointSource, createBackupCheckpointSigner, isAccountKeyHandle } from '../orchestrator/issuer/checkpoint-signer.mjs'
import { rh, api, st, tmp } from './d37-helpers.mjs'
import { createReaderFactSource, createReaderGitFacts } from '../orchestrator/reader/reader-facts.mjs'
import { createIndependentDeliveryIssuer } from '../orchestrator/issuer/independent-issuer.mjs'

const NB = '2020-01-01T00:00:00.000Z'; const NA = '2099-01-01T00:00:00.000Z'; const REPO = 'henilllpatelll/PatelRep'
function setup() {
  const d = tmp('v3d-ckpt-'); const keyDir = path.join(d, 'keys')
  const k = generateIssuerKey({ identity: 'delivery_verifier', keyId: 'test-reader-1', keyDir, notBefore: NB, notAfter: NA, test: true }); assert.equal(k.ok, true, k.code)
  const { key_id, ...entry } = k.entry
  const bundle = buildPolicyBundle({ contract: loadContractFile(), trusted_keys: { [key_id]: entry }, parent_revision: null }); const lp = loadPolicy(bundle, policyRevision(bundle)); assert.equal(lp.ok, true, lp.problems?.join())
  const L = Ledger.openFixture(path.join(d, 'live.sqlite')); let now = Date.parse('2030-01-01T00:00:00Z'); const clock = () => now
  const bump = (n = 1) => { for (let i = 0; i < n; i += 1) L.db.prepare("INSERT INTO authority_log(kind,ref,at) VALUES ('probe',?,?)").run(`p${Math.random()}`, now) }
  const backup = () => { const b = createBackup(L, path.join(d, 'b'), { freeMb: () => 1e9, retain: 10 }); assert.equal(b.ok, true, b.code); return b.manifest }
  const store = CheckpointStore.initialize(path.join(d, 'reader-state'), { ledgerIdentity: L.meta('ledger_id') })
  const handle = accountKeyHandle({ keyDir, keyId: key_id })
  const signer = createBackupCheckpointSigner({ store, keyHandle: handle, policy: lp.policy, repository: REPO, clock })
  return { d, keyDir, keyId: key_id, policy: lp.policy, L, clock, tick: (ms) => { now += ms }, bump, backup, store, handle, signer, backupDir: path.join(d, 'b') }
}
const bridge = (s, o = {}) => checkpointWitness({ source: checkpointSource(s.store), policy: s.policy, now: s.clock, maxAgeMs: 3600_000, ...o })

test('WP-D: one checkpoint per backup — the bridge accepts exactly the signer output and freshnessDecision admits the newest backup by EQUALITY (and refuses an older one as a rollback)', () => {
  const s = setup()
  try {
    s.bump(3); const m1 = s.backup(); const r1 = s.signer.checkpointBackup({ backupDir: s.backupDir, manifest: m1 }); assert.equal(r1.ok, true, r1.code)
    assert.equal(r1.details.authority_seq, m1.authority_seq); assert.equal(r1.details.backup_sha256, m1.sha256); assert.equal(r1.details.checkpoint_seq, 1)
    const w = bridge(s).read(); assert.equal(w.trusted, true, w.code); assert.equal(w.authority_seq, m1.authority_seq)
    assert.deepEqual(freshnessDecision(m1, w), { ok: true }, 'equality: the newest backup is admissible automatically')
    s.tick(1000); s.bump(2); const m2 = s.backup(); const r2 = s.signer.checkpointBackup({ backupDir: s.backupDir, manifest: m2 }); assert.equal(r2.ok, true, r2.code); assert.equal(r2.details.checkpoint_seq, 2)
    const w2 = bridge(s).read(); assert.equal(w2.authority_seq, m2.authority_seq); assert.equal(freshnessDecision(m1, w2).code, 'RESTORE.STALE_BACKUP', 'the older backup is a rollback now')
    assert.equal(s.signer.checkpointBackup({ backupDir: s.backupDir, manifest: m1 }).code, 'WITNESS.LEDGER_ROLLED_BACK', 'an older backup is never checkpointed after a newer one')
    assert.equal(s.store.latest().checkpoint_seq, 2, 'the refused attempt changed nothing')
  } finally { s.L.close() }
})

test('WP-D: the sequence is STRICT and durable — replay, gaps, rollback, another ledger, a mismatched envelope, a lost or corrupt state all refuse; the bridge refuses a replayed older envelope', () => {
  const s = setup()
  try {
    s.bump(); const m1 = s.backup(); const r1 = s.signer.checkpointBackup({ backupDir: s.backupDir, manifest: m1 }); assert.equal(r1.ok, true)
    const old = structuredClone(r1.envelope); const b = bridge(s); assert.equal(b.read().trusted, true)
    s.bump(); const m2 = s.backup(); const r2 = s.signer.checkpointBackup({ backupDir: s.backupDir, manifest: m2 }); assert.equal(r2.ok, true); assert.equal(b.read().checkpoint_seq, 2)
    assert.equal(checkpointWitness({ source: () => old, policy: s.policy, now: s.clock, maxAgeMs: 3600_000, minCheckpointSeq: 2 }).read().code, 'WITNESS.CHECKPOINT_REPLAYED', 'a replayed older checkpoint is refused')
    assert.equal(s.store.put(r1.details, r1.envelope).code, 'WITNESS.CHECKPOINT_REPLAYED')
    assert.equal(s.store.put({ ...r2.details, checkpoint_seq: 5 }, { ...r2.envelope, payload: { ...r2.envelope.payload, details: { ...r2.details, checkpoint_seq: 5 } } }).code, 'WITNESS.CHECKPOINT_SEQUENCE_GAP')
    const back = { ...r2.details, checkpoint_seq: 3, authority_seq: 0 }; assert.equal(s.store.put(back, { ...r2.envelope, payload: { ...r2.envelope.payload, details: back } }).code, 'WITNESS.LEDGER_ROLLED_BACK')
    const foreign = { ...r2.details, checkpoint_seq: 3, ledger_identity: 'another-ledger' }; assert.equal(s.store.put(foreign, { ...r2.envelope, payload: { ...r2.envelope.payload, details: foreign } }).code, 'WITNESS.LEDGER_IDENTITY_CHANGED')
    assert.equal(s.store.put({ ...r2.details, checkpoint_seq: 3 }, r2.envelope).code, 'WITNESS.CHECKPOINT_ENVELOPE_MISMATCH', 'the stored envelope must sign exactly the stored details')
    const file = path.join(s.d, 'reader-state', CHECKPOINT_STATE_FILE); const saved = readFileSync(file, 'utf8')
    writeFileSync(file, saved.replace('"checkpoint_seq": 2', '"checkpoint_seq": 1')); assert.throws(() => s.store.latest(), (e) => e.code === 'WITNESS.CHECKPOINT_STORE_UNREADABLE', 'an edited head no longer matches its envelope digest')
    writeFileSync(file, saved); rmSync(file); assert.throws(() => s.store.latest(), (e) => e.code === 'WITNESS.CHECKPOINT_STORE_UNINITIALIZED', 'a LOST state is never "no checkpoint yet"')
    assert.equal(s.signer.checkpointBackup({ backupDir: s.backupDir, manifest: m2 }).code, 'WITNESS.CHECKPOINT_STORE_UNINITIALIZED', 'and the signer refuses rather than restarting at 1')
    writeFileSync(file, saved); assert.equal(s.store.latest().checkpoint_seq, 2)
    assert.throws(() => CheckpointStore.initialize(path.join(s.d, 'reader-state'), { ledgerIdentity: 'x' }), (e) => e.code === 'WITNESS.CHECKPOINT_STORE_EXISTS', 'initialization is explicit and one-time')
    writeFileSync(path.join(s.backupDir, m2.file), Buffer.concat([readFileSync(path.join(s.backupDir, m2.file)), Buffer.from('x')])); assert.equal(s.signer.checkpointBackup({ backupDir: s.backupDir, manifest: m2 }).code, 'BACKUP.DIGEST_MISMATCH', 'the reader re-verifies the backup itself')
  } finally { s.L.close() }
})

test('WP-D: key custody — only an account key handle signs, it never exposes key material, an unpinned key never yields a stored checkpoint, and a foreign-signed envelope is never trusted', () => {
  const s = setup()
  try {
    assert.ok(isAccountKeyHandle(s.handle)); assert.deepEqual(Object.keys(s.handle).sort(), ['keyId', 'sign']); assert.equal(JSON.stringify(s.handle).includes('PRIVATE'), false)
    assert.throws(() => createBackupCheckpointSigner({ store: s.store, keyHandle: { keyId: s.keyId, sign: () => ({ ok: true, value: 'x' }) }, policy: s.policy, repository: REPO, clock: s.clock }), (e) => e.code === 'WITNESS.SIGNER_NOT_CONFIGURED', 'a look-alike handle is refused')
    assert.throws(() => accountKeyHandle({ keyDir: 'relative/dir', keyId: s.keyId }), (e) => e.code === 'WITNESS.KEY_HANDLE_NOT_CONFIGURED')
    const g = generateIssuerKey({ identity: 'delivery_verifier', keyId: 'test-unpinned', keyDir: s.keyDir, notBefore: NB, notAfter: NA, test: true }); assert.equal(g.ok, true)
    const rogue = createBackupCheckpointSigner({ store: s.store, keyHandle: accountKeyHandle({ keyDir: s.keyDir, keyId: 'test-unpinned' }), policy: s.policy, repository: REPO, clock: s.clock })
    s.bump(); const m = s.backup(); assert.equal(rogue.checkpointBackup({ backupDir: s.backupDir, manifest: m }).code, 'WITNESS.SIGNER_KEY_NOT_PINNED'); assert.equal(s.store.latest(), null, 'nothing stored')
    assert.equal(accountKeyHandle({ keyDir: s.keyDir, keyId: 'test-missing' }).sign(Buffer.from('x')).code, 'KEY.NOT_FOUND')
    const r = s.signer.checkpointBackup({ backupDir: s.backupDir, manifest: m }); assert.equal(r.ok, true)
    const kp = generateKeyPairSync('ed25519'); const forged = structuredClone(r.envelope); forged.signature.value = sign(null, observationMessage(forged.payload), kp.privateKey).toString('base64')
    assert.equal(checkpointWitness({ source: () => forged, policy: s.policy, now: s.clock, maxAgeMs: 3600_000 }).read().trusted, false, 'a foreign-key envelope is never a trusted witness')
  } finally { s.L.close() }
})

test('WP-D: ONE sequence for live and backup checkpoints — the independent issuer\'s observe_ledger_checkpoint advances the same durable store the backup signer uses', async () => {
  const h = await rh(); const id = api(h); await h.drive({ until: () => !!h.ledger.delivery(id)?.pr_number || ['completed', 'blocked'].includes(st(h, id)), maxRounds: 400 })
  const v = h.issuers.delivery_verifier; const d = tmp('v3d-ckpt-iss-')
  try {
    const store = CheckpointStore.initialize(path.join(d, 'state'), { ledgerIdentity: h.ledger.meta('ledger_id') })
    const iss = createIndependentDeliveryIssuer({ identity: 'delivery_verifier', keyId: v.keyId, keyDir: v.keyDir, ledger: v.ledger, policy: v.policy, clock: v.clock, storeFile: path.join(d, 's.sqlite'), extensions: v.extensions,
      readerSource: createReaderFactSource({ read: () => v.reader.view(), repository: v.reader.view().repository }), gitFacts: createReaderGitFacts(v.facts), checkpointStore: store })
    try {
      const r = await iss.handle('observe_ledger_checkpoint', {}); assert.equal(r.ok, true, r.code); assert.equal(store.latest().checkpoint_seq, 1)
      const r2 = await iss.handle('observe_ledger_checkpoint', {}); assert.equal(r2.ok, true, r2.code); assert.equal(store.latest().checkpoint_seq, 2)
      const w = checkpointWitness({ source: checkpointSource(store), policy: v.policy, now: v.clock, maxAgeMs: 3600_000 }).read(); assert.equal(w.trusted, true, w.code); assert.equal(w.checkpoint_seq, 2)
      rmSync(path.join(d, 'state', CHECKPOINT_STATE_FILE)); const r3 = await iss.handle('observe_ledger_checkpoint', {}); assert.equal(r3.ok, false); assert.match(String(r3.code), /WITNESS\.CHECKPOINT_STORE_UNREADABLE|WITNESS\.CHECKPOINT_STORE_UNINITIALIZED/, 'a lost store refuses, never restarts the sequence')
    } finally { iss.close() }
  } finally { h.close() }
})

test('WP-D: the checkpoint store lock takeover is STRICT — a dead holder behind a leftover takeover mutex is not broken (the refusal surfaces LOCK.TAKEOVER_BUSY); after the operator removes it the checkpoint is stored and the lock released by its nonce', () => {
  const s = setup(); const lock = `${s.store.file}.lock`
  try {
    s.bump(); const m1 = s.backup(); const r1 = s.signer.checkpointBackup({ backupDir: s.backupDir, manifest: m1 }); assert.equal(r1.ok, true); assert.equal(existsSync(lock), false, 'a normal put releases its lock by nonce')
    writeFileSync(lock, JSON.stringify({ execution_id: 'reader-checkpoint', pid: 999999, nonce: 'deadnonce', acquired_at: 'x' })); writeFileSync(`${lock}.takeover`, '{"pid":999999,"nonce":"m"}')
    s.bump(); const m2 = s.backup(); const refused = s.signer.checkpointBackup({ backupDir: s.backupDir, manifest: m2 })
    assert.equal(refused.ok, false); assert.equal(refused.code, 'WITNESS.CHECKPOINT_STORE_BUSY'); assert.equal(refused.lock_code, 'LOCK.TAKEOVER_BUSY'); assert.equal(JSON.parse(readFileSync(lock, 'utf8')).nonce, 'deadnonce'); assert.equal(bridge(s).read().checkpoint_seq, 1, 'nothing was stored')
    rmSync(`${lock}.takeover`); const ok = s.signer.checkpointBackup({ backupDir: s.backupDir, manifest: m2 }); assert.equal(ok.ok, true, JSON.stringify(ok)); assert.equal(existsSync(lock), false)
  } finally { s.L.close() }
})
