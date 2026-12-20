// Developer Harness V3 (V3 activation, WP-D) — the SIGNER side of the independent ledger freshness witness (G-LEDGER-FRESHNESS-WITNESS; doc 63 §4, §7), run by the READER ACCOUNT. The verifier side already exists
// (restore/witness.mjs verifyCheckpoint, restore/checkpoint-witness.mjs checkpointWitness, ledger/disaster-recovery.mjs freshnessDecision); this is what produces exactly the checkpoints it accepts:
//   * ONE COUNTER. `CheckpointStore` is the reader's durable checkpoint state in ITS OWN state directory: the newest checkpoint (sequence, authority position, tail digest, envelope) of ONE ledger identity, explicitly
//     initialized (`initialize`, never implicit: a lost or deleted state file is WITNESS.CHECKPOINT_STORE_UNINITIALIZED, never "start again at 1"), advanced only to the STRICT successor sequence, never to a lower
//     authority position (WITNESS.LEDGER_ROLLED_BACK) or another ledger, under an exclusive lock with the state RE-READ under the lock, written with fsync'd temporary file + atomic rename. It implements the
//     `{latest(), put(details, envelope)}` interface DeliveryIssuer uses for `observe_ledger_checkpoint` (option `checkpointStore`), so live and backup checkpoints share ONE monotonic sequence.
//   * ONE CHECKPOINT PER BACKUP (doc 63 §7, the EQUALITY rule of automatic restore): `createBackupCheckpointSigner().checkpointBackup({backupDir, manifest})` re-verifies the backup ITSELF (digest + facts,
//     disaster-recovery verifyBackup), opens the backup file READ-ONLY, derives the checkpoint from it (witness.mjs buildCheckpoint: identity, authority position, tail digest), binds `backup_sha256`, signs it as a
//     reader observation and stores it. The newest checkpoint then EQUALS the newest backup's authority position, which is exactly what freshnessDecision accepts for an automatic replacement.
//   * KEY HANDLE. The signer never sees key material: `accountKeyHandle({keyDir, keyId})` exposes only `{keyId, sign(message)}` over the reader account's key directory (issuer/key-custody.mjs, re-read for EVERY
//     signature, so an emergency deactivation stops it at once). Every envelope is self-verified under the PINNED policy before it is stored (an unpinned or foreign key never produces a stored checkpoint).
// Durability guarantee (exact, as RevocationWitness): crash-consistent on the local file system for cooperating processes of the reader account. NOT independent custody: a privileged writer of the state file or a
// restore of the reader's own state directory is outside it (B-INFRA: the reader's account boundary and the witness store location are owner provisioning, G-ISSUER-ACCOUNTS).
import { randomBytes, sign as edSign } from 'node:crypto'
import path from 'node:path'
import { atomicWriteJson, acquireLock, readJsonState, releaseLock } from '../../lib/atomic.mjs'
import { canonicalize, digestOf, isPlainObject } from '../../lib/canonical.mjs'
import { OBSERVATION_SCHEMA, observationMessage } from '../delivery/observation.mjs'
import { loadSigningKey } from './key-custody.mjs'
import { verifyBackup } from '../ledger/disaster-recovery.mjs'
import { Ledger } from '../ledger/ledger.mjs'
import { SEAL_REPOSITORY_TASK } from '../restore/restore-seal.mjs'
import { CHECKPOINT_SUBJECT, buildCheckpoint, verifyCheckpoint } from '../restore/witness.mjs'

export const CHECKPOINT_STATE_SCHEMA = 'patelrep.developer-harness-v3.reader-checkpoint-state'
export const CHECKPOINT_STATE_FILE = 'reader-checkpoints.json'
const HEX64 = /^[0-9a-f]{64}$/
const KEY_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/
const fail = (code) => Object.assign(new Error(code), { code })
const refuse = (code) => Object.freeze({ ok: false, code })
const holderAlive = (rec) => { if (!Number.isSafeInteger(rec?.pid)) return null; try { process.kill(rec.pid, 0); return true } catch (e) { return e?.code === 'ESRCH' ? false : null } } // unknown liveness never breaks a lock
const KEY_HANDLES = new WeakSet()
export const isAccountKeyHandle = (h) => typeof h === 'object' && h !== null && KEY_HANDLES.has(h)

/** The reader account's signing handle: the key is loaded from the account's own key directory for EVERY signature and never leaves this closure. */
export function accountKeyHandle({ keyDir, keyId }) {
  if (typeof keyDir !== 'string' || !path.isAbsolute(keyDir) || typeof keyId !== 'string' || !KEY_ID.test(keyId)) throw fail('WITNESS.KEY_HANDLE_NOT_CONFIGURED')
  const h = Object.freeze({ keyId, sign(message) {
    if (!Buffer.isBuffer(message)) return refuse('WITNESS.SIGN_INPUT_INVALID')
    const k = loadSigningKey(keyDir, keyId); if (!k.ok) return refuse(k.code)
    try { return Object.freeze({ ok: true, value: edSign(null, message, k.key).toString('base64') }) } catch { return refuse('WITNESS.SIGN_FAILED') }
  } })
  KEY_HANDLES.add(h); return h
}

const stateValid = (s) => isPlainObject(s) && s.schema === CHECKPOINT_STATE_SCHEMA && s.version === 1 && typeof s.ledger_identity === 'string' && s.ledger_identity.length > 0 && s.ledger_identity.length <= 200
  && (s.head === null || (isPlainObject(s.head) && Number.isSafeInteger(s.head.checkpoint_seq) && s.head.checkpoint_seq >= 1 && Number.isSafeInteger(s.head.authority_seq) && s.head.authority_seq >= 0
    && typeof s.head.tail_digest === 'string' && HEX64.test(s.head.envelope_digest ?? '') && isPlainObject(s.envelope) && digestOf(s.envelope) === s.head.envelope_digest
    && headMatchesEnvelope(s))) // the head is exactly what its stored envelope signed: an edited counter / position never passes as state
function headMatchesEnvelope(s) { const d = s.envelope?.payload?.details; return isPlainObject(d) && d.checkpoint_seq === s.head.checkpoint_seq && d.authority_seq === s.head.authority_seq && d.tail_digest === s.head.tail_digest && d.ledger_identity === s.ledger_identity }

/** The reader's durable, monotonic checkpoint state (ONE ledger identity). */
export class CheckpointStore {
  constructor(stateDir) { if (typeof stateDir !== 'string' || !path.isAbsolute(stateDir)) throw fail('WITNESS.CHECKPOINT_STORE_NOT_CONFIGURED'); this.file = path.join(stateDir, CHECKPOINT_STATE_FILE) }
  /** Explicit, one-time initialization for ONE ledger identity (never implicit: an existing file refuses). */
  static initialize(stateDir, { ledgerIdentity }) {
    if (typeof ledgerIdentity !== 'string' || !ledgerIdentity || ledgerIdentity.length > 200) throw fail('WITNESS.CHECKPOINT_STORE_CONFIG_INVALID')
    const s = new CheckpointStore(stateDir)
    const r = readJsonState(s.file); if (r.code !== 'STATE.ABSENT') throw fail('WITNESS.CHECKPOINT_STORE_EXISTS')
    atomicWriteJson(s.file, { schema: CHECKPOINT_STATE_SCHEMA, version: 1, ledger_identity: ledgerIdentity, head: null, envelope: null }); return s
  }
  #load() {
    const r = readJsonState(this.file, stateValid)
    if (!r.ok) throw fail(r.code === 'STATE.ABSENT' ? 'WITNESS.CHECKPOINT_STORE_UNINITIALIZED' : 'WITNESS.CHECKPOINT_STORE_UNREADABLE') // a lost state is NEVER "no checkpoint yet" (that would restart the sequence)
    return r.value
  }
  /** @returns {{checkpoint_seq:number, authority_seq:number, ledger_identity:string}|null} null ONLY for an initialized store that holds no checkpoint yet; THROWS on a missing / corrupt state */
  latest() { const s = this.#load(); return s.head ? { checkpoint_seq: s.head.checkpoint_seq, authority_seq: s.head.authority_seq, ledger_identity: s.ledger_identity } : null }
  /** The newest signed envelope (the `source` of restore/checkpoint-witness.mjs on the reader side of the IPC / read-only share); null when none. Throws like latest(). */
  latestEnvelope() { const s = this.#load(); return s.envelope ? structuredClone(s.envelope) : null }
  ledgerIdentity() { return this.#load().ledger_identity }
  /**
   * Advance to `details` (the signed checkpoint's details) with its envelope. Under the lock, against the state RE-READ under the lock: same ledger, the STRICT successor sequence, an authority position not below
   * the newest one, and an envelope whose signed details are exactly `details`. @returns {{ok:true}|{ok:false, code:string}}
   */
  put(details, envelope) {
    if (!isPlainObject(details) || !isPlainObject(envelope) || !isPlainObject(envelope.payload)) return refuse('WITNESS.CHECKPOINT_MALFORMED')
    let same = false; try { same = canonicalize(envelope.payload.details) === canonicalize(details) && envelope.payload.subject === CHECKPOINT_SUBJECT } catch { same = false }
    if (!same) return refuse('WITNESS.CHECKPOINT_ENVELOPE_MISMATCH')
    const lockFile = `${this.file}.lock`; const lock = acquireLock(lockFile, { execution_id: 'reader-checkpoint', acquired_at: new Date().toISOString() }, { isHolderAlive: holderAlive, strict: true }) // strict: a leftover takeover mutex is never broken automatically
    if (!lock.ok) return Object.freeze({ ...refuse('WITNESS.CHECKPOINT_STORE_BUSY'), lock_code: lock.code ?? null })
    try {
      let s; try { s = this.#load() } catch (e) { return refuse(e.code) }
      if (details.ledger_identity !== s.ledger_identity) return refuse('WITNESS.LEDGER_IDENTITY_CHANGED')
      const next = (s.head?.checkpoint_seq ?? 0) + 1
      if (details.checkpoint_seq !== next) return refuse(details.checkpoint_seq <= (s.head?.checkpoint_seq ?? 0) ? 'WITNESS.CHECKPOINT_REPLAYED' : 'WITNESS.CHECKPOINT_SEQUENCE_GAP')
      if (!Number.isSafeInteger(details.authority_seq) || details.authority_seq < (s.head?.authority_seq ?? 0)) return refuse('WITNESS.LEDGER_ROLLED_BACK')
      if (typeof details.tail_digest !== 'string') return refuse('WITNESS.CHECKPOINT_MALFORMED')
      const env = structuredClone(envelope)
      try { atomicWriteJson(this.file, { ...s, head: { checkpoint_seq: details.checkpoint_seq, authority_seq: details.authority_seq, tail_digest: details.tail_digest, envelope_digest: digestOf(env) }, envelope: env }) } catch { return refuse('WITNESS.CHECKPOINT_STORE_UNWRITABLE') }
      return Object.freeze({ ok: true })
    } finally { releaseLock(lockFile, { execution_id: 'reader-checkpoint', nonce: lock.nonce }) }
  }
}

/** The reader-side `source` for checkpointWitness (restore/checkpoint-witness.mjs): the newest stored envelope; an unreadable store throws (the bridge reports WITNESS.SOURCE_UNAVAILABLE). */
export const checkpointSource = (store) => () => store.latestEnvelope()

/**
 * @param {{store:CheckpointStore, keyHandle:object, policy:object, repository:string, clock?:()=>number}} o  `keyHandle` must come from accountKeyHandle (the reader account); `policy` = the pinned, loaded policy
 * @returns {{checkpointBackup:(o:{backupDir:string, manifest:object})=>({ok:true, envelope:object, details:object}|{ok:false, code:string})}}
 */
export function createBackupCheckpointSigner({ store, keyHandle, policy, repository, clock = Date.now }) {
  if (!(store instanceof CheckpointStore) || !isAccountKeyHandle(keyHandle) || !policy || typeof policy.revision !== 'string' || typeof repository !== 'string') throw fail('WITNESS.SIGNER_NOT_CONFIGURED')
  return Object.freeze({
    checkpointBackup({ backupDir, manifest }) {
      const vb = verifyBackup(backupDir, manifest); if (!vb.ok) return refuse(vb.code) // the reader re-verifies the backup ITSELF (digest, schema, identity, authority position)
      let prev; try { prev = store.latest() } catch (e) { return refuse(e.code) }
      let L; try { L = Ledger.openReadOnly(path.join(backupDir, manifest.file)) } catch { return refuse('WITNESS.BACKUP_UNREADABLE') }
      let b; try { b = buildCheckpoint(L, prev, clock()) } finally { try { L.close?.() } catch { /* read-only handle */ } }
      if (!b.ok) return refuse(b.code)
      if (b.details.authority_seq !== manifest.authority_seq || b.details.ledger_identity !== manifest.ledger_id) return refuse('WITNESS.BACKUP_FACTS_DISAGREE') // the checkpoint describes exactly this backup
      const details = { ...b.details, backup_sha256: manifest.sha256 }
      const payload = { observation_id: `obs-${randomBytes(12).toString('hex')}`, reader_identity: 'delivery_verifier', repository, task_id: SEAL_REPOSITORY_TASK, subject: CHECKPOINT_SUBJECT, state: 'present',
        observed_at: clock(), read_id: `read-${randomBytes(8).toString('hex')}`, policy_revision: policy.revision, remote_version: String(details.checkpoint_seq), details }
      const s = keyHandle.sign(observationMessage(payload)); if (!s?.ok) return refuse(s?.code ?? 'WITNESS.SIGN_FAILED')
      const envelope = { schema: OBSERVATION_SCHEMA, version: 1, payload, signature: { alg: 'ed25519', key_id: keyHandle.keyId, value: s.value } }
      const v = verifyCheckpoint(envelope, { policy, now: clock() }); if (!v.ok) return refuse('WITNESS.SIGNER_KEY_NOT_PINNED') // never store what the controller's verifier would refuse
      const p = store.put(details, envelope); if (!p.ok) return p
      return Object.freeze({ ok: true, envelope, details })
    },
  })
}
