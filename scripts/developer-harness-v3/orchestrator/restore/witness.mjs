// Developer Harness V3 (D3.9-C/D) — INDEPENDENT FRESHNESS WITNESS and REVOCATION-CHAIN VERIFICATION (doc 63 §4). SIMULATED / fixture-tested: the witness account, its store location and the owner's separate signing device
// are NOT provisioned (G-LEDGER-FRESHNESS-WITNESS, G-OWNER-SIGNER-IDENTITY, G-ISSUER-ACCOUNTS).
//
// WITNESS. The reader periodically signs a checkpoint of the ledger it reads through its own read-only handle: { ledger_identity, authority_seq, tail_digest, checkpoint_seq, at }. It keeps them in ITS store with a
//   strictly increasing checkpoint_seq and REFUSES to sign a ledger whose authority position went BACKWARDS (a rolled-back file). A restore is admitted only from a backup whose authority position is at least the newest
//   checkpoint's (a backup older than the witness is a rollback).
// REVOCATION CHAIN. Owner-key revocations are entries { seq, key_id, at, prev_digest } signed by an owner key, hash-chained, and a separately signed HEAD { count, head_digest }: a source that omits, reorders or truncates an
//   entry cannot satisfy the head, a gap in `seq` is visible, and a forged entry has no valid signature. Completeness is relative to the head the owner signed, which is why the owner (separate device) must keep it current.
import { createHash, createPublicKey, verify as edVerify } from 'node:crypto'
import { canonicalize, digestOf } from '../../lib/canonical.mjs'
import { verifyRemoteObservation } from '../delivery/observation.mjs'

export const CHECKPOINT_SUBJECT = 'ledger_checkpoint:main'
export const REVOCATION_DOMAIN = 'patelrep-developer-harness-v3-owner-revocation\n'
export const REVOCATION_HEAD_DOMAIN = 'patelrep-developer-harness-v3-owner-revocation-head\n'

/** What the reader signs, from ITS read-only handle. `previous` = the newest checkpoint it already holds ({authority_seq, checkpoint_seq}) or null. */
export function buildCheckpoint(L, previous, at) {
  const id = L.meta('ledger_id'); if (typeof id !== 'string' || !id) return { ok: false, code: 'WITNESS.LEDGER_IDENTITY_MISSING' }
  const authority_seq = L.db.prepare('SELECT COALESCE(MAX(seq),0) s FROM authority_log').get().s
  if (previous && authority_seq < previous.authority_seq) return { ok: false, code: 'WITNESS.LEDGER_ROLLED_BACK' } // the reader never signs a rewound ledger
  if (previous && previous.ledger_identity !== id) return { ok: false, code: 'WITNESS.LEDGER_IDENTITY_CHANGED' }
  const tail = L.db.prepare('SELECT seq, kind, ref FROM authority_log ORDER BY seq DESC LIMIT 20').all()
  return { ok: true, details: { ledger_identity: id, authority_seq, tail_digest: digestOf(tail), checkpoint_seq: (previous?.checkpoint_seq ?? 0) + 1, at } }
}
/** Verify a checkpoint envelope (reader signature, the subject, bounded age optional) and return its details. */
export function verifyCheckpoint(envelope, { policy, now, maxAgeMs = Number.MAX_SAFE_INTEGER }) {
  const v = verifyRemoteObservation(envelope, { policy, now, expect: { task_id: 'repository', subject: CHECKPOINT_SUBJECT }, maxAgeMs }); return v.ok ? { ok: true, details: v.observation.details } : { ok: false, code: 'WITNESS.CHECKPOINT_INVALID', problems: v.problems.slice(0, 3) }
}
/**
 * A restore is admitted only from a backup NOT older than the newest witnessed checkpoint of THIS ledger identity. `manifest` = { authority_seq, ledger_identity? }. Without a witness the decision is `witness_unavailable`
 * (never a pass): the owner decides with the evidence of what is missing.
 */
export function restoreAdmission(manifest, checkpoint) {
  if (!checkpoint) return { ok: false, code: 'RESTORE.WITNESS_UNAVAILABLE' }
  if (manifest.ledger_identity && manifest.ledger_identity !== checkpoint.ledger_identity) return { ok: false, code: 'RESTORE.BACKUP_OF_ANOTHER_LEDGER' }
  if (!Number.isSafeInteger(manifest.authority_seq) || manifest.authority_seq < checkpoint.authority_seq) return { ok: false, code: 'RESTORE.BACKUP_OLDER_THAN_WITNESS' }
  return { ok: true }
}

const keyOf = (keys, id) => (Object.hasOwn(keys, id) ? keys[id] : null)
const sigOk = (domain, doc, sig, keys) => { try { const k = keyOf(keys, sig?.key_id); if (!k || sig.alg !== 'ed25519') return false; return edVerify(null, Buffer.from(`${domain}${canonicalize(doc)}`, 'utf8'), createPublicKey({ key: Buffer.from(k.public_key, 'base64'), format: 'der', type: 'spki' }), Buffer.from(sig.value, 'base64')) } catch { return false } }
export const entryDigest = (e) => createHash('sha256').update(canonicalize({ seq: e.seq, key_id: e.key_id, at: e.at, prev_digest: e.prev_digest })).digest('hex')
/**
 * Verify a revocation list against its signed head. @param {{entries:object[], head:{doc:{count:number, head_digest:string}, signature:object}}} list  @param {Record<string,{public_key:string}>} ownerKeys
 * @returns {{ok:true, revoked:string[], count:number}|{ok:false, code:string}}
 */
export function verifyRevocationChain(list, ownerKeys) { try { return verifyRevocationChainUnsafe(list, ownerKeys) } catch { return { ok: false, code: 'REVOCATION.MALFORMED' } } } // D3.9-R A3 (OWN-2): total — never throws
function verifyRevocationChainUnsafe(list, ownerKeys) {
  if (!list || !Array.isArray(list.entries) || !list.head?.doc) return { ok: false, code: 'REVOCATION.MALFORMED' }
  if (!sigOk(REVOCATION_HEAD_DOMAIN, list.head.doc, list.head.signature, ownerKeys)) return { ok: false, code: 'REVOCATION.HEAD_NOT_SIGNED_BY_OWNER' }
  let prev = '0'.repeat(64); const revoked = []
  for (let i = 0; i < list.entries.length; i += 1) {
    const e = list.entries[i]; if (!isPlain(e)) return { ok: false, code: 'REVOCATION.MALFORMED' }; const doc = { seq: e.seq, key_id: e.key_id, at: e.at, prev_digest: e.prev_digest }
    if (e.seq !== i + 1) return { ok: false, code: 'REVOCATION.SEQUENCE_GAP' }
    if (e.prev_digest !== prev) return { ok: false, code: 'REVOCATION.CHAIN_BROKEN' }
    if (!sigOk(REVOCATION_DOMAIN, doc, e.signature, ownerKeys)) return { ok: false, code: 'REVOCATION.ENTRY_NOT_SIGNED_BY_OWNER' }
    revoked.push(e.key_id); prev = entryDigest(e)
  }
  if (list.head.doc.count !== list.entries.length) return { ok: false, code: list.entries.length < list.head.doc.count ? 'REVOCATION.TRUNCATED' : 'REVOCATION.EXTRA_ENTRIES' }
  if (list.head.doc.head_digest !== prev) return { ok: false, code: 'REVOCATION.HEAD_MISMATCH' }
  return { ok: true, revoked, count: list.entries.length }
}

/**
 * D3.9 (OwnerDecisions integration): verify a revocation chain AND bind it to the ledger it is used for. verifyRevocationChain() proves the chain is internally consistent and signed by a pinned owner key; this adds the
 * properties a consumer needs before it may rely on the chain:
 *   * IDENTITY  the owner-signed head names THIS ledger (`ledger_identity`): a chain (or head) made for another ledger, or an unbound one, is refused;
 *   * FRESHNESS the owner-signed head carries `as_of`; a head from the future or older than `maxAgeMs` is refused (a stale chain cannot show the latest revocation);
 *   * SIGNER    the head signer and every entry signer must not already be revoked: a revoked key cannot extend or re-sign the list that revokes it.
 * What it cannot establish (kept explicit): an OLDER owner-signed head that omits later revocations is only detected against memory the consumer keeps (OwnerDecisions remembers the highest head it has seen).
 * @returns {{ok:true, revoked:string[], count:number, as_of:number, head_digest:string, head_signer:string}|{ok:false, code:string}}
 */
export function verifyBoundRevocationChain(list, ownerKeys, { ledgerIdentity, now, maxAgeMs }) { try { return verifyBoundUnsafe(list, ownerKeys, { ledgerIdentity, now, maxAgeMs }) } catch { return { ok: false, code: 'REVOCATION.MALFORMED' } } }
function verifyBoundUnsafe(list, ownerKeys, { ledgerIdentity, now, maxAgeMs }) {
  const r = verifyRevocationChain(list, ownerKeys); if (!r.ok) return r
  const doc = list.head.doc
  if (typeof ledgerIdentity !== 'string' || !ledgerIdentity || doc.ledger_identity !== ledgerIdentity) return { ok: false, code: 'REVOCATION.WRONG_CHAIN_IDENTITY' }
  if (!Number.isSafeInteger(doc.as_of) || doc.as_of > now + 60_000) return { ok: false, code: 'REVOCATION.HEAD_TIME_INVALID' }
  if (!(now - doc.as_of <= maxAgeMs)) return { ok: false, code: 'REVOCATION.HEAD_STALE' }
  if (r.revoked.includes(list.head.signature.key_id)) return { ok: false, code: 'REVOCATION.HEAD_SIGNER_REVOKED' }
  const seen = new Set(); for (const e of list.entries) { if (seen.has(e.signature.key_id)) return { ok: false, code: 'REVOCATION.ENTRY_SIGNED_AFTER_REVOCATION' }; seen.add(e.key_id) }
  return { ok: true, revoked: r.revoked, count: r.count, as_of: doc.as_of, head_digest: doc.head_digest, head_signer: list.head.signature.key_id }
}

// ================================================================================================ D3.9-R A3 (review SEC-02, SEC-12, OWN-1..OWN-4)
// INDEPENDENT REVOCATION AUTHORITY. The chain above let ANY pinned owner key sign the head, so a revoked decision key could sign a fresh EMPTY head that omits its own revocation (SEC-02), and the anti-rollback memory lived in
// the restorable ledger (OWN-1). The trust contract now is:
//   * ROLES ARE DISJOINT. Revocation entries and heads are signed ONLY by REVOCATION-AUTHORITY keys; owner DECISION keys can never sign revocation material, and a configuration in which the two roles share a key id or a
//     public key is refused (REVOCATION.AUTHORITY_ROLE_OVERLAP). A decision key therefore can never establish its own continued non-revocation.
//   * TOTAL, BOUNDED VERIFICATION. Every field is type-checked before use; at most MAX_REVOCATION_ENTRIES entries; every failure is one fixed code; the verifier never throws (OWN-2).
//   * AUTHENTICATED MONOTONICITY. The highest accepted head is held by a WITNESS OUTSIDE the restorable ledger (RevocationWitness: its own store, explicitly initialized with the ledger identity and the pinned authority
//     keys). A new chain must EXTEND the witnessed head: the digest of its first `witness.count` entries must equal the witnessed head digest (continuity), a shorter chain is a rollback, an equal-length different chain
//     or a non-extending longer chain is a fork. The witness re-verifies a chain ITSELF before it advances and never goes down.
//   * FRESHNESS stays a separate requirement: a fresh head is necessary but NOT a substitute for continuity (a fresh head that omits a known revocation is a fork against the witness, not "new information").
//   * AVAILABILITY: heads are re-attested by the revocation authority's AUTOMATED signer within `maxAgeMs` (issuer/revocation-authority.mjs fixture); the owner signs nothing hourly. While no fresh head is readable,
//     owner decisions are refused (fail closed) — they are never accepted on a stale or unverifiable chain.
// NOT established (B-INFRA / OWNER): the revocation authority's separate account and device, the witness account, real keys, the owner's signing algorithm. Fixture keys only.
import { closeSync as closeSyncW, fsyncSync as fsyncSyncW, openSync as openSyncW, readFileSync as readFileSyncW, renameSync as renameSyncW, statSync as statSyncW, unlinkSync as unlinkSyncW, writeFileSync as writeFileSyncW, writeSync as writeSyncW } from 'node:fs'
import { dirname as pathDirname } from 'node:path'
export const MAX_REVOCATION_ENTRIES = 10_000
const ZERO = '0'.repeat(64)
const isPlain = (x) => x !== null && typeof x === 'object' && !Array.isArray(x) && Object.getPrototypeOf(x) === Object.prototype
const exactKeys = (o, keys) => isPlain(o) && Object.keys(o).sort().join(',') === [...keys].sort().join(',')
const okSig = (s) => exactKeys(s, ['alg', 'key_id', 'value']) && s.alg === 'ed25519' && typeof s.key_id === 'string' && s.key_id.length > 0 && s.key_id.length <= 128 && typeof s.value === 'string' && s.value.length <= 512
const okKeySet = (k) => isPlain(k) && Object.keys(k).length > 0 && Object.keys(k).length <= 64 && Object.values(k).every((x) => isPlain(x) && typeof x.public_key === 'string' && x.public_key.length > 0 && x.public_key.length <= 512)
/** The pinned identity of a revocation-authority key set (what a witness and an OwnerDecisions instance must agree on). */
export const revocationAuthorityFingerprint = (keys) => (okKeySet(keys) ? createHash('sha256').update(canonicalize(Object.fromEntries(Object.entries(keys).map(([id, k]) => [id, k.public_key])))).digest('hex') : null)

/** Role separation: no key id and no public key may serve both roles. `decisionKeys` = { key_id: { public_key? } } or an array of ids. @returns {string|null} */
export function revocationRoleProblem(revocationKeys, decisionKeys) {
  if (!okKeySet(revocationKeys)) return 'REVOCATION.AUTHORITY_NOT_CONFIGURED'
  const dIds = Array.isArray(decisionKeys) ? decisionKeys : isPlain(decisionKeys) ? Object.keys(decisionKeys) : []
  const dPubs = isPlain(decisionKeys) ? Object.values(decisionKeys).map((x) => x?.public_key).filter((x) => typeof x === 'string') : []
  for (const [id, k] of Object.entries(revocationKeys)) if (dIds.includes(id) || dPubs.includes(k.public_key)) return 'REVOCATION.AUTHORITY_ROLE_OVERLAP'
  return null
}

/**
 * @param {unknown} list  @param {{revocationKeys:object, decisionKeys:object|string[], ledgerIdentity:string, now:number, maxAgeMs:number}} o
 * @returns {{ok:true, revoked:string[], count:number, as_of:number, head_digest:string, head_signer:string, prefix:string[]}|{ok:false, code:string}}  `prefix[n]` = the chain digest after n entries
 */
export function verifyRevocationAuthorityChain(list, { revocationKeys, decisionKeys = [], ledgerIdentity, now, maxAgeMs }) {
  try {
    const role = revocationRoleProblem(revocationKeys, decisionKeys); if (role) return { ok: false, code: role }
    if (!isPlain(list) || !Array.isArray(list.entries) || !isPlain(list.head)) return { ok: false, code: 'REVOCATION.MALFORMED' }
    if (list.entries.length > MAX_REVOCATION_ENTRIES) return { ok: false, code: 'REVOCATION.TOO_LONG' }
    const doc = list.head.doc
    if (isPlain(doc) && typeof doc.ledger_identity !== 'string') return { ok: false, code: 'REVOCATION.WRONG_CHAIN_IDENTITY' } // an UNBOUND head (no / non-string identity) is about no ledger
    if (!exactKeys(list.head, ['doc', 'signature']) || !exactKeys(doc, ['count', 'head_digest', 'ledger_identity', 'as_of']) || !okSig(list.head.signature)) return { ok: false, code: 'REVOCATION.MALFORMED' }
    if (!Number.isSafeInteger(doc.count) || doc.count < 0 || typeof doc.head_digest !== 'string' || !/^[0-9a-f]{64}$/.test(doc.head_digest) || typeof doc.ledger_identity !== 'string' || !Number.isSafeInteger(doc.as_of)) return { ok: false, code: 'REVOCATION.MALFORMED' }
    const dIds = Array.isArray(decisionKeys) ? decisionKeys : Object.keys(decisionKeys ?? {})
    if (!Object.hasOwn(revocationKeys, list.head.signature.key_id)) return { ok: false, code: dIds.includes(list.head.signature.key_id) ? 'REVOCATION.SIGNER_NOT_REVOCATION_AUTHORITY' : 'REVOCATION.HEAD_NOT_SIGNED_BY_AUTHORITY' }
    if (!sigOk(REVOCATION_HEAD_DOMAIN, doc, list.head.signature, revocationKeys)) return { ok: false, code: 'REVOCATION.HEAD_NOT_SIGNED_BY_AUTHORITY' }
    let prev = ZERO; const revoked = []; const prefix = [ZERO]; const revokedSigners = new Set()
    for (let i = 0; i < list.entries.length; i += 1) {
      const e = list.entries[i]
      if (!exactKeys(e, ['seq', 'key_id', 'at', 'prev_digest', 'signature']) || !okSig(e.signature) || !Number.isSafeInteger(e.seq) || typeof e.key_id !== 'string' || e.key_id.length === 0 || e.key_id.length > 128 || !Number.isSafeInteger(e.at) || typeof e.prev_digest !== 'string') return { ok: false, code: 'REVOCATION.MALFORMED' }
      if (e.seq !== i + 1) return { ok: false, code: 'REVOCATION.SEQUENCE_GAP' }
      if (e.prev_digest !== prev) return { ok: false, code: 'REVOCATION.CHAIN_BROKEN' }
      if (!Object.hasOwn(revocationKeys, e.signature.key_id)) return { ok: false, code: dIds.includes(e.signature.key_id) ? 'REVOCATION.SIGNER_NOT_REVOCATION_AUTHORITY' : 'REVOCATION.ENTRY_NOT_SIGNED_BY_AUTHORITY' }
      if (revokedSigners.has(e.signature.key_id)) return { ok: false, code: 'REVOCATION.ENTRY_SIGNED_AFTER_REVOCATION' }
      if (!sigOk(REVOCATION_DOMAIN, { seq: e.seq, key_id: e.key_id, at: e.at, prev_digest: e.prev_digest }, e.signature, revocationKeys)) return { ok: false, code: 'REVOCATION.ENTRY_NOT_SIGNED_BY_AUTHORITY' }
      revoked.push(e.key_id); revokedSigners.add(e.key_id); prev = entryDigest(e); prefix.push(prev)
    }
    if (doc.count !== list.entries.length) return { ok: false, code: list.entries.length < doc.count ? 'REVOCATION.TRUNCATED' : 'REVOCATION.EXTRA_ENTRIES' }
    if (doc.head_digest !== prev) return { ok: false, code: 'REVOCATION.HEAD_MISMATCH' }
    if (doc.ledger_identity !== ledgerIdentity || typeof ledgerIdentity !== 'string' || ledgerIdentity.length === 0) return { ok: false, code: 'REVOCATION.WRONG_CHAIN_IDENTITY' }
    if (!Number.isSafeInteger(now) || doc.as_of > now + 60_000) return { ok: false, code: 'REVOCATION.HEAD_TIME_INVALID' }
    if (!(Number.isSafeInteger(maxAgeMs) && maxAgeMs > 0 && now - doc.as_of <= maxAgeMs)) return { ok: false, code: 'REVOCATION.HEAD_STALE' }
    if (revokedSigners.has(list.head.signature.key_id)) return { ok: false, code: 'REVOCATION.HEAD_SIGNER_REVOKED' }
    return { ok: true, revoked, count: list.entries.length, as_of: doc.as_of, head_digest: doc.head_digest, head_signer: list.head.signature.key_id, prefix }
  } catch { return { ok: false, code: 'REVOCATION.MALFORMED' } }
}

/** Continuity of a VERIFIED chain against a witnessed head {count, head_digest}. @returns {{ok:true}|{ok:false, code:string}} */
export function revocationContinuity(v, head) {
  if (!head) return { ok: true }
  if (v.count < head.count) return { ok: false, code: 'REVOCATION.ROLLED_BACK' }
  if (v.prefix[head.count] !== head.head_digest) return { ok: false, code: v.count === head.count ? 'REVOCATION.FORK' : 'REVOCATION.DISCONTINUOUS' }
  return { ok: true }
}

const WITNESS_SCHEMA = 'patelrep.developer-harness-v3.revocation-witness'
/**
 * FIXTURE of the INDEPENDENT MONOTONIC WITNESS of revocation heads. Its store is NOT the ledger (a restore of the ledger cannot rewind it); it is explicitly initialized for ONE ledger identity and ONE pinned
 * revocation-authority key set, re-verifies every chain itself before advancing, and never lowers its head. Missing / corrupt state refuses. LIVE: a separate account and store (G-LEDGER-FRESHNESS-WITNESS, B-INFRA).
 */
/**
 * D3.9-R2 (N-6 / M7 / OWN-1): the witness is MONOTONIC ACROSS INSTANCES. Nothing is cached from the constructor: every read() re-reads the durable store, and every advance() runs under an EXCLUSIVE lock file
 * (`<store>.lock`, created with O_EXCL; bounded wait, then refused), RE-READS the store under the lock, re-verifies the chain and its continuity against THAT head (a lower / conflicting chain is refused —
 * REVOCATION.ROLLED_BACK / FORK / DISCONTINUOUS — never written), and writes with an fsync'd temporary file + atomic rename. An interrupted update leaves the previous store intact (the temporary file is never read).
 * Durability guarantee (exact): crash-consistent on the local file system for cooperating processes of the same host that use this class. NOT independent custody: a privileged writer of the file, another account
 * or a restore of the witness store itself are outside it (B-INFRA, G-LEDGER-FRESHNESS-WITNESS).
 */
const LOCK_WAIT_MS = 2000; const LOCK_STALE_MS = 30_000
/**
 * D3.9-R2 (OWN-4). The revocation read STAYS SYNCHRONOUS on purpose: it is the linearization point of the owner decision (read again inside the consuming transaction, so a revocation published between admission and
 * consumption refuses the decision). An asynchronous read or a cached / prefetched snapshot would open exactly that authorization race, so it is NOT introduced. What is resolved is the unbounded part of the I/O:
 * the witness store and a file chain source are size-checked BEFORE they are read and parsed (a larger file refuses, fail closed), and the chain itself is bounded (MAX_REVOCATION_ENTRIES).
 */
export const WITNESS_MAX_BYTES = 64 * 1024
export const CHAIN_SOURCE_MAX_BYTES = 8 * 1024 * 1024 // > MAX_REVOCATION_ENTRIES x the largest well-formed entry
/** A bounded, synchronous FILE source of the revocation-authority chain ({entries, head} JSON). `read()` throws (=> OWNER.REVOCATION_SOURCE_UNREADABLE) when the file is missing, oversized or malformed. */
export function boundedChainSource(file, { maxBytes = CHAIN_SOURCE_MAX_BYTES } = {}) {
  return Object.freeze({ read: () => { const st = statSyncW(file); if (!st.isFile() || st.size > maxBytes) throw Object.assign(new Error('REVOCATION.SOURCE_TOO_LARGE'), { code: 'REVOCATION.SOURCE_TOO_LARGE' }); return JSON.parse(readFileSyncW(file, 'utf8')) } })
}
const pause = (ms) => { try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms) } catch { /* no wait available: spin once */ } }
export class RevocationWitness {
  constructor(file) { this.file = file; this.#load() } // validates once for early configuration errors; every operation re-reads
  #load() {
    let j; try { if (statSyncW(this.file).size > WITNESS_MAX_BYTES) return { kind: 'corrupt' }; j = JSON.parse(readFileSyncW(this.file, 'utf8')) } catch (e) { return { kind: e?.code === 'ENOENT' ? 'uninitialized' : 'corrupt' } } // D3.9-R2 (OWN-4): bounded before it is read
    const ok = isPlain(j) && j.schema === WITNESS_SCHEMA && typeof j.ledger_identity === 'string' && okKeySet(j.revocation_keys) && revocationAuthorityFingerprint(j.revocation_keys) === j.authority && (j.head === null || (isPlain(j.head) && Number.isSafeInteger(j.head.count) && j.head.count >= 0 && /^[0-9a-f]{64}$/.test(String(j.head.head_digest))))
    return ok ? { kind: 'ok', ...j } : { kind: 'corrupt' }
  }
  /** @returns {(() => void)|null} the release function, or null when the lock could not be taken within the bound */
  #lock() {
    const lf = `${this.file}.lock`; const until = Date.now() + LOCK_WAIT_MS
    for (;;) {
      try { const fd = openSyncW(lf, 'wx'); try { writeSyncW(fd, JSON.stringify({ pid: process.pid, at: Date.now() })) } finally { closeSyncW(fd) } return () => { try { unlinkSyncW(lf) } catch { /* gone */ } } } catch (e) { if (e?.code !== 'EEXIST') return null }
      try { if (Date.now() - statSyncW(lf).mtimeMs > LOCK_STALE_MS) { unlinkSyncW(lf); continue } } catch { continue } // a crashed holder's lock: bounded staleness, then broken (recorded limit)
      if (Date.now() >= until) return null
      pause(10)
    }
  }
  #writeDurably(next) {
    const tmp = `${this.file}.tmp`; const fd = openSyncW(tmp, 'w')
    try { writeSyncW(fd, JSON.stringify(next)); fsyncSyncW(fd) } finally { closeSyncW(fd) }
    renameSyncW(tmp, this.file)
    try { const d = openSyncW(pathDirname(this.file), 'r'); try { fsyncSyncW(d) } finally { closeSyncW(d) } } catch { /* directory fsync is not available on every platform (Windows): the rename itself is atomic */ }
  }
  static initialize(file, { ledgerIdentity, revocationKeys }) {
    const authority = revocationAuthorityFingerprint(revocationKeys); if (!authority || typeof ledgerIdentity !== 'string' || !ledgerIdentity) throw Object.assign(new Error('REVOCATION.WITNESS_CONFIG_INVALID'), { code: 'REVOCATION.WITNESS_CONFIG_INVALID' })
    writeFileSyncW(file, JSON.stringify({ schema: WITNESS_SCHEMA, ledger_identity: ledgerIdentity, authority, revocation_keys: revocationKeys, head: null }), { flag: 'wx' }); return new RevocationWitness(file)
  }
  /** @returns {{ok:true, head:{count:number, head_digest:string}|null, authority:string}|{ok:false, code:string}} */
  read(ledgerIdentity) {
    const s = this.#load(); if (s.kind === 'uninitialized') return { ok: false, code: 'REVOCATION.WITNESS_UNINITIALIZED' }; if (s.kind !== 'ok') return { ok: false, code: 'REVOCATION.WITNESS_CORRUPT' }
    if (s.ledger_identity !== ledgerIdentity) return { ok: false, code: 'REVOCATION.WITNESS_WRONG_LEDGER' }
    return { ok: true, head: s.head ? { count: s.head.count, head_digest: s.head.head_digest } : null, authority: s.authority }
  }
  /** Gamma E-3: the revocation authority the durable store is pinned to, re-read now (any ledger). @returns {{ok:true, authority:string}|{ok:false, code:string}} */
  pinnedAuthority() { const s = this.#load(); return s.kind === 'ok' ? { ok: true, authority: s.authority } : { ok: false, code: s.kind === 'uninitialized' ? 'REVOCATION.WITNESS_UNINITIALIZED' : 'REVOCATION.WITNESS_CORRUPT' } }
  /** Verify `list` ITSELF (its own pinned keys) and advance to its head if it extends the witnessed one — under the lock, against the head RE-READ under the lock. Never lowers. @returns {{ok:true, advanced:boolean}|{ok:false, code:string}} */
  advance(list, { now, maxAgeMs, decisionKeys = [] }) {
    const release = this.#lock(); if (!release) return { ok: false, code: 'REVOCATION.WITNESS_BUSY' }
    try {
      const s = this.#load(); if (s.kind !== 'ok') return { ok: false, code: s.kind === 'uninitialized' ? 'REVOCATION.WITNESS_UNINITIALIZED' : 'REVOCATION.WITNESS_CORRUPT' }
      const v = verifyRevocationAuthorityChain(list, { revocationKeys: s.revocation_keys, decisionKeys, ledgerIdentity: s.ledger_identity, now, maxAgeMs }); if (!v.ok) return v
      const c = revocationContinuity(v, s.head); if (!c.ok) return c
      if (s.head && v.count === s.head.count) return { ok: true, advanced: false }
      const next = { ...s, head: { count: v.count, head_digest: v.head_digest, as_of: v.as_of } }; delete next.kind
      try { this.#writeDurably(next) } catch { return { ok: false, code: 'REVOCATION.WITNESS_UNWRITABLE' } }
      return { ok: true, advanced: true }
    } finally { release() }
  }
}

/**
 * Gamma E-3 (AC-4, P12.1): a READ of the external revocation witness BOUND to the revocation authority of the AUTHENTICATED policy (policy-authority.mjs `revocationAuthority`, the fingerprint of the signed
 * policy's revocation keys). Only a RevocationWitness is accepted — never a look-alike object or a caller's read function — and EVERY read re-checks that the durable store is pinned to exactly that authority (the
 * store is re-read on each call, so a store re-initialized for another key set is refused at its next read, never trusted from construction).
 * @param {RevocationWitness} witness  @param {string} authority  a revocationAuthorityFingerprint
 * @returns {((ledgerIdentity:string) => ({ok:true, head:{count:number, head_digest:string}|null, authority:string}|{ok:false, code:string}))|null}  null = unusable witness or authority (the caller refuses)
 */
export function policyBoundWitnessRead(witness, authority) {
  if (!(witness instanceof RevocationWitness) || typeof authority !== 'string' || !/^[0-9a-f]{64}$/.test(authority)) return null
  if (witness.pinnedAuthority().authority !== authority) return null // pinned to another key set (or unreadable) at binding time: refused at once, not only at the first read
  return Object.freeze((ledgerIdentity) => { const r = witness.read(ledgerIdentity); if (!r.ok) return r; return r.authority === authority ? r : { ok: false, code: 'REVOCATION.WITNESS_NOT_POLICY_AUTHORITY' } })
}
