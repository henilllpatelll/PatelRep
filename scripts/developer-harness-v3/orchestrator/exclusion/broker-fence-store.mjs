// Developer Harness V3 (V3 activation, operational engineering) — DURABLE BROKER GENERATION FENCE (SEC-01…04 residual). The in-memory / single-file BrokerFence (generation.mjs) remembers the highest generation a
// broker has served, but its file was read once at construction, written without fsync through a shared temp name, and never re-read: two fence objects on one store (two broker processes, or a restarted one
// beside a lingering one) could LOWER the stored value, and a restored older file was indistinguishable from the current one. This module is the broker account's OWN durable fence:
//   * STATE      `<file>` = { schema, version, authority, ledger_identity, highest, seq, chain }, bounded (4 KiB), written write-temp (unique name) + fsync + rename (+ directory fsync where the OS allows it);
//   * JOURNAL    `<file>.journal` = one JSON row per raise { seq, highest, prev, hash }, a hash chain anchored at a genesis bound to the issuer authority and the ledger identity; appended and fsynced BEFORE the
//                state is replaced, bounded (10,000 rows / 2 MiB: generations rise only on controller takeovers; a full journal fails closed);
//   * EVERY admit re-reads state and journal UNDER the broker's exclusive lock file (lib/atomic.mjs acquireLock; a live holder is never broken): the value can only rise, whichever fence object writes, and a
//     concurrent writer that already raised it makes an older token STALE here;
//   * ROLLBACK   a state file older than the journal tail by two or more, a journal older than the state, or a value lower than one this fence object has already seen is refused (GENERATION.FENCE_ROLLBACK);
//                a state exactly one raise behind a valid journal row is the crash window between the two writes and is ROLLED FORWARD (never down);
//   * FOREIGN    a store initialized for another issuer authority or another ledger identity is refused (GENERATION.FENCE_FOREIGN_STATE): the broker's expected authority and ledger come from its trusted
//                configuration, never from the file;
//   * CORRUPT    unparsable, oversized, mis-shaped, chain-broken or non-increasing state refuses (GENERATION.FENCE_STATE_CORRUPT), never "0".
// NOT established here (explicit): a writer with the broker account's own rights that replaces BOTH files with a consistent older pair is detected only by a fence object that has already seen the newer value; a
// fresh process cannot tell. That is the account / ACL boundary (one broker account per role, G-ISSUER-ACCOUNTS and the B7 credential gates), not application code.
import { closeSync, existsSync, fsyncSync, openSync, readFileSync, renameSync, rmSync, statSync, writeSync } from 'node:fs'
import { createHash, randomBytes } from 'node:crypto'
import path from 'node:path'
import { acquireLock, releaseLock } from '../../lib/atomic.mjs'
import { authorityFingerprint, verifyGenerationToken } from './generation.mjs'

export const DURABLE_FENCE_SCHEMA = 'patelrep.developer-harness-v3.broker-fence-durable'
export const DURABLE_FENCE_LIMITS = Object.freeze({ maxStateBytes: 4096, maxJournalBytes: 2 * 1024 * 1024, maxJournalRows: 10_000, lockAttempts: 50, lockWaitMs: 2 })
const STATE_KEYS = Object.freeze(['authority', 'chain', 'highest', 'ledger_identity', 'schema', 'seq', 'version'])
const ROW_KEYS = Object.freeze(['hash', 'highest', 'prev', 'seq'])
const sha = (s) => createHash('sha256').update(s).digest('hex')
const fail = (code) => Object.assign(new Error(code), { code })
const plain = (x) => x !== null && typeof x === 'object' && !Array.isArray(x) && Object.getPrototypeOf(x) === Object.prototype
const exactKeys = (o, keys) => plain(o) && Object.keys(o).sort().join(',') === keys.join(',')
const HEX64 = /^[0-9a-f]{64}$/
const genesis = (fp, ledgerIdentity) => sha(`${DURABLE_FENCE_SCHEMA}\n${fp}\n${ledgerIdentity}`)
const link = (prev, seq, highest) => sha(`${prev}\n${seq}\n${highest}`)
const pidAlive = (pid) => { if (!Number.isSafeInteger(pid) || pid <= 0) return true; try { process.kill(pid, 0); return true } catch (e) { return e?.code !== 'ESRCH' } } // L1 (B1): false only for ESRCH; a pid that is no safe whole number above 0 is not proven gone
const sleepSync = (ms) => { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms) }

function writeDurable(file, text) {
  const dir = path.dirname(file)
  const tmp = path.join(dir, `.${path.basename(file)}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`)
  const fd = openSync(tmp, 'wx', 0o600)
  try { writeSync(fd, text); fsyncSync(fd) } finally { closeSync(fd) }
  try { renameSync(tmp, file) } catch (e) { rmSync(tmp, { force: true }); throw e }
  fsyncDir(dir)
}
function appendDurable(file, line) { const fd = openSync(file, 'a', 0o600); try { writeSync(fd, line); fsyncSync(fd) } finally { closeSync(fd) } }
// a directory fsync makes the rename itself durable on POSIX; Windows has no directory handle to flush (NTFS journals the rename), so its refusal is expected there and only there
function fsyncDir(dir) { if (process.platform === 'win32') return; const fd = openSync(dir, 'r'); try { fsyncSync(fd) } finally { closeSync(fd) } }
const stateText = (s) => `${JSON.stringify({ schema: DURABLE_FENCE_SCHEMA, version: 1, authority: s.authority, ledger_identity: s.ledgerIdentity, highest: s.highest, seq: s.seq, chain: s.chain })}\n`

/**
 * Pure read + verification of a durable fence store against the broker's EXPECTED authority and ledger identity.
 * @returns {{ok:true, highest:number, seq:number, chain:string, rows:number, rollForward:boolean}|{ok:false, code:string}}
 */
export function readDurableFence(file, { authority, ledgerIdentity }) {
  const fp = authorityFingerprint(authority); if (fp === null || typeof ledgerIdentity !== 'string' || !ledgerIdentity) return { ok: false, code: 'GENERATION.FENCE_NOT_CONFIGURED' }
  const jf = `${file}.journal`
  if (!existsSync(file) && !existsSync(jf)) return { ok: false, code: 'GENERATION.FENCE_UNINITIALIZED' }
  let s; let rows
  try {
    if (!existsSync(file) || !existsSync(jf)) return { ok: false, code: 'GENERATION.FENCE_STATE_CORRUPT' } // one half of the store is missing: never re-created silently
    if (statSync(file).size > DURABLE_FENCE_LIMITS.maxStateBytes || statSync(jf).size > DURABLE_FENCE_LIMITS.maxJournalBytes) return { ok: false, code: 'GENERATION.FENCE_STATE_CORRUPT' }
    s = JSON.parse(readFileSync(file, 'utf8'))
    // a row is complete only with its terminating newline: a torn append (crash mid-row) is never guessed complete, even when its bytes happen to parse
    const lines = readFileSync(jf, 'utf8').split('\n'); if (lines.pop() !== '') return { ok: false, code: 'GENERATION.FENCE_STATE_CORRUPT' }
    rows = lines.map((l) => JSON.parse(l))
  } catch { return { ok: false, code: 'GENERATION.FENCE_STATE_CORRUPT' } }
  if (!exactKeys(s, STATE_KEYS) || s.schema !== DURABLE_FENCE_SCHEMA || s.version !== 1 || !exactKeys(s.authority, ['key_id', 'public_key']) || typeof s.ledger_identity !== 'string'
    || !Number.isSafeInteger(s.highest) || s.highest < 0 || !Number.isSafeInteger(s.seq) || s.seq < 0 || typeof s.chain !== 'string' || !HEX64.test(s.chain)) return { ok: false, code: 'GENERATION.FENCE_STATE_CORRUPT' }
  if (authorityFingerprint(s.authority) !== fp || s.ledger_identity !== ledgerIdentity) return { ok: false, code: 'GENERATION.FENCE_FOREIGN_STATE' }
  if (rows.length === 0 || rows.length > DURABLE_FENCE_LIMITS.maxJournalRows) return { ok: false, code: 'GENERATION.FENCE_STATE_CORRUPT' }
  let prev = genesis(fp, ledgerIdentity); let last = null
  for (let i = 0; i < rows.length; i += 1) {
    const r = rows[i]
    if (!exactKeys(r, ROW_KEYS) || r.seq !== i || !Number.isSafeInteger(r.highest) || r.highest < 0 || r.prev !== prev || r.hash !== link(prev, r.seq, r.highest)) return { ok: false, code: 'GENERATION.FENCE_STATE_CORRUPT' }
    if (i === 0 ? r.highest !== 0 : r.highest <= last.highest) return { ok: false, code: 'GENERATION.FENCE_STATE_CORRUPT' } // only RAISES are journalled
    prev = r.hash; last = r
  }
  if (s.seq > last.seq) return { ok: false, code: 'GENERATION.FENCE_ROLLBACK' } // the journal is older than the state: truncated or replaced
  const mine = rows[s.seq]
  if (mine.highest !== s.highest || mine.hash !== s.chain) return { ok: false, code: s.seq === last.seq ? 'GENERATION.FENCE_STATE_CORRUPT' : 'GENERATION.FENCE_ROLLBACK' }
  if (last.seq - s.seq >= 2) return { ok: false, code: 'GENERATION.FENCE_ROLLBACK' } // the state is older than the journal by more than one interrupted raise: an older state file was put back
  return { ok: true, highest: last.highest, seq: last.seq, chain: last.hash, rows: rows.length, rollForward: last.seq === s.seq + 1 }
}

export class DurableBrokerFence {
  #seen = 0
  /** @param {string} file  the broker account's store (created by DurableBrokerFence.initialize)  @param {{authority:object, ledgerIdentity:string, lockFile?:string}} o  the broker's TRUSTED configuration */
  constructor(file, { authority, ledgerIdentity, lockFile = `${file}.lock` } = {}) {
    if (typeof file !== 'string' || !path.isAbsolute(file)) throw fail('GENERATION.FENCE_FILE_REQUIRED')
    if (authorityFingerprint(authority) === null) throw fail('GENERATION.AUTHORITY_NOT_CONFIGURED')
    if (typeof ledgerIdentity !== 'string' || !ledgerIdentity) throw fail('GENERATION.FENCE_LEDGER_IDENTITY_REQUIRED')
    Object.assign(this, { file, lockFile, authority: Object.freeze({ key_id: authority.key_id, public_key: authority.public_key }), ledgerIdentity })
  }
  /** Explicit trusted initialization (never overwrites either half of a store). */
  static initialize(file, { authority, ledgerIdentity, lockFile } = {}) {
    const f = new DurableBrokerFence(file, { authority, ledgerIdentity, lockFile })
    if (existsSync(file) || existsSync(`${file}.journal`)) throw fail('GENERATION.FENCE_ALREADY_INITIALIZED')
    const g = genesis(authorityFingerprint(authority), ledgerIdentity); const row0 = { seq: 0, highest: 0, prev: g, hash: link(g, 0, 0) }
    const fd = openSync(`${file}.journal`, 'wx', 0o600); try { writeSync(fd, `${JSON.stringify(row0)}\n`); fsyncSync(fd) } finally { closeSync(fd) }
    writeDurable(file, stateText({ authority: f.authority, ledgerIdentity, highest: 0, seq: 0, chain: row0.hash }))
    return f
  }
  /** The verified stored highest generation (re-read now), or null when the store is unusable. */
  get highest() { const r = readDurableFence(this.file, this); return r.ok ? r.highest : null }
  get state() { const r = readDurableFence(this.file, this); return r.ok ? 'ok' : r.code === 'GENERATION.FENCE_UNINITIALIZED' ? 'uninitialized' : 'corrupt' }
  #lock() {
    let last = { ok: false, code: 'LOCK.HELD' }
    for (let i = 0; i < DURABLE_FENCE_LIMITS.lockAttempts; i += 1) {
      // strict: a leftover takeover mutex is never broken automatically; the bounded wait below only covers a live holder or a live breaker, and the LAST lock code is surfaced (never turned into a success)
      const l = acquireLock(this.lockFile, { execution_id: 'broker-fence', acquired_at: new Date().toISOString() }, { isHolderAlive: (h) => (Number.isInteger(h.pid) ? (h.pid === process.pid ? true : pidAlive(h.pid)) : null), strict: true })
      if (l.ok) return l
      if (l.code !== 'LOCK.HELD' && l.code !== 'LOCK.TAKEOVER_BUSY') return l
      last = l; sleepSync(DURABLE_FENCE_LIMITS.lockWaitMs)
    }
    return { ok: false, code: last.code }
  }
  /**
   * Admit a request carrying a generation TOKEN (same contract as BrokerFence.admit, so PortRuntime / fencedAdapter use it unchanged). Every refusal is a fixed code and never lowers anything.
   * @returns {{ok:true, generation:number}|{ok:false, code:string, highest?:number}}
   */
  admit(token) {
    const v = verifyGenerationToken(token, this.authority, { ledgerIdentity: this.ledgerIdentity }); if (!v.ok) return v // authentication first: no I/O for a forged or foreign token
    const lock = this.#lock(); if (!lock.ok) return { ok: false, code: 'GENERATION.FENCE_BUSY', lock_code: lock.code ?? null }
    try {
      const r = readDurableFence(this.file, this); if (!r.ok) return { ok: false, code: r.code }
      if (r.highest < this.#seen) return { ok: false, code: 'GENERATION.FENCE_ROLLBACK' } // this object already served a higher generation: the store was put back
      this.#seen = r.highest
      if (r.rollForward) writeDurable(this.file, stateText({ authority: this.authority, ledgerIdentity: this.ledgerIdentity, highest: r.highest, seq: r.seq, chain: r.chain })) // finish an interrupted raise (upward only)
      if (v.generation < r.highest) return { ok: false, code: 'GENERATION.STALE', highest: r.highest }
      if (v.generation > r.highest) {
        if (r.rows >= DURABLE_FENCE_LIMITS.maxJournalRows) return { ok: false, code: 'GENERATION.FENCE_JOURNAL_FULL' }
        const row = { seq: r.seq + 1, highest: v.generation, prev: r.chain, hash: link(r.chain, r.seq + 1, v.generation) }
        try {
          appendDurable(`${this.file}.journal`, `${JSON.stringify(row)}\n`) // the journal first: a crash after it is rolled forward, a crash before it changed nothing
          writeDurable(this.file, stateText({ authority: this.authority, ledgerIdentity: this.ledgerIdentity, highest: v.generation, seq: row.seq, chain: row.hash }))
        } catch { return { ok: false, code: 'GENERATION.FENCE_UNWRITABLE' } }
        this.#seen = v.generation
      }
      return { ok: true, generation: v.generation }
    } finally { releaseLock(this.lockFile, { execution_id: 'broker-fence', nonce: lock.nonce }) }
  }
}
