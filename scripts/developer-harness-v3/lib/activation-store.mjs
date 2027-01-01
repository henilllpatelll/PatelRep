// Developer Harness V3 (Milestone 1 package 1, doc 94 D4) — WHERE THE ACTIVATION RECORD LIES and which one is the newest. The only module that reads the record file; it judges the PLACE and the ORDER, never the content
// (signature, deployment and window: orchestrator/live/activation-record.mjs, which gets this store as a branded object).
//   * place: %ProgramFiles%\PatelRep\dh3-trust\activation\<milestone>.json, beside owner-root.json and under the same rules as authority/trust-root.mjs readInstalledTrustRoot: Windows only, one fixed local path that no
//     caller chooses, no reparse point, file and every directory up to PatelRep owned by an administrative principal with no write-capable right for anyone else, one bounded read;
//   * age: a text is served for at most STORE_MAX_AGE_MS (30 s), then place and content are checked again, so a deleted record stops every consumer within that time (a service whose read hangs: at most 10 s more, see below). A refusal is kept for the same time (each check starts
//     PowerShell for the rights, about 0.8 s on the owner's PC). The age is measured on the monotonic clock AND the wall clock: turning the wall clock back never keeps a text alive;
//   * an account SERVICE must not stop its event loop for that check, so its store reads in a worker thread (activation-read-thread.mjs): refresh() starts the next read once a text is STORE_REFRESH_MS (20 s) old, and
//     read() itself never reads, it refuses (ACTIVATION.NOT_READ) without a text younger than 30 s. A slow or hanging check therefore ends in "not active", never in an old text. Nobody waits for a read longer than
//     STORE_READ_LIMIT_MS (10 s): then (after one more turn of the event loop, in which an answer that is already there still counts) the read counts as ACTIVATION.UNREADABLE and its thread is told to end;
//   * order: the highest sequence this account accepted, per root fingerprint and milestone, in the account's own state file. A lower sequence is refused, the same sequence with another content too. Only a record that
//     passed the full verification reaches accept(), so an unsigned file can never raise the number. A missing state is a first start; an unreadable or corrupt one refuses.
// Residual (stated, doc 94 D4): an administrator can put an old file back where no consumer has seen a newer one; administrators are trusted throughout V3.
import { closeSync, fstatSync, openSync, readSync, realpathSync } from 'node:fs'
import path from 'node:path'
import { Worker } from 'node:worker_threads'
import { DRIVE_PATH, aclProblems, collectAcl, installedTrustRootPath } from '../authority/trust-root.mjs'
import { ACTIVATION_STORE_BRAND } from '../orchestrator/effects/brands.mjs'
import { MILESTONES } from '../orchestrator/milestones.mjs'
import { acquireLock, atomicWriteJson, readJsonState, releaseLock } from './atomic.mjs'

export const STORE_MAX_AGE_MS = 30_000
export const STORE_REFRESH_MS = 20_000 // a service reads again from this age on, so an unchanged record is never missing
export const STORE_READ_LIMIT_MS = 10_000 // a service waits at most this long for ONE read; then the read counts as unreadable
const MAX_BYTES = 32 * 1024 // the record module refuses the same size again (a test compares the two)
const MAX_ENTRIES = 64
const HEX64 = /^[0-9a-f]{64}$/
const WALL = Date.now
const MONO = performance.now.bind(performance)
const no = (code) => Object.freeze({ ok: false, code })
const UNJUDGED = Object.freeze(['ACTIVATION.ACL_UNREADABLE', 'ACTIVATION.UNREADABLE']) // the read itself failed: nothing is known about the file

/** Where the owner installs the record of `milestone`; null for anything but a milestone. */
export const activationRecordPath = (milestone) => (MILESTONES.includes(milestone) ? path.win32.join(path.win32.dirname(installedTrustRootPath()), 'activation', `${milestone}.json`) : null)

/** The text of one administrator-only file, or a fixed refusal. Its chain = the file and three directories (activation, dh3-trust, PatelRep). ONLY the store below and its thread call it; the tests hand in their own rights reader. */
export function readRecordFile(file, collect = collectAcl) {
  if (process.platform !== 'win32') return no('ACTIVATION.UNSUPPORTED_PLATFORM')
  if (typeof file !== 'string' || !DRIVE_PATH.test(file) || file.split('\\').some((s) => s === '.' || s === '..')) return no('ACTIVATION.PATH_INVALID')
  const up = (n) => { let p = file; for (let i = 0; i < n; i += 1) p = path.win32.dirname(p); return p }
  let real; try { real = realpathSync.native(file) } catch (e) { return no(e?.code === 'ENOENT' ? 'ACTIVATION.NOT_INSTALLED' : 'ACTIVATION.UNREADABLE') }
  if (real.toLowerCase() !== path.win32.resolve(file).toLowerCase()) return no('ACTIVATION.REPARSE_POINT')
  const acl = collect([file, up(1), up(2), up(3)]); if (acl === null) return no('ACTIVATION.ACL_UNREADABLE')
  const problems = aclProblems(acl.items); if (problems.length) return no(`ACTIVATION.ACL:${problems[0]}`.slice(0, 200))
  let fd; try { fd = openSync(file, 'r') } catch (e) { return no(e?.code === 'ENOENT' ? 'ACTIVATION.NOT_INSTALLED' : 'ACTIVATION.UNREADABLE') }
  try {
    if (!fstatSync(fd).isFile()) return no('ACTIVATION.NOT_A_FILE')
    const buf = Buffer.alloc(MAX_BYTES + 1); let n = 0
    for (;;) { const k = readSync(fd, buf, n, buf.length - n, n); if (k === 0) break; n += k; if (n > MAX_BYTES) return no('ACTIVATION.TOO_LARGE') }
    return Object.freeze({ ok: true, text: buf.subarray(0, n).toString('utf8') })
  } catch { return no('ACTIVATION.UNREADABLE') } finally { closeSync(fd) }
}

const entryShape = (e) => e !== null && typeof e === 'object' && Object.keys(e).sort().join() === 'accepted_at,digest,milestone,root_fingerprint,sequence' && HEX64.test(e.digest) && HEX64.test(e.root_fingerprint) &&
  MILESTONES.includes(e.milestone) && Number.isSafeInteger(e.sequence) && e.sequence >= 1 && Number.isSafeInteger(e.accepted_at)
const keyOf = (e) => `${e.root_fingerprint}:${e.milestone}`
const stateShape = (s) => s !== null && typeof s === 'object' && Object.keys(s).sort().join() === 'entries,version' && s.version === 1 && Array.isArray(s.entries) && s.entries.length <= MAX_ENTRIES && s.entries.every(entryShape) &&
  new Set(s.entries.map(keyOf)).size === s.entries.length
/** @returns {{ok:true, entries:object[]}|{ok:false, code:string}} no file = a first start; anything else that cannot be read as the exact shape refuses */
function readEntries(stateFile) {
  const st = readJsonState(stateFile, stateShape, { strict: true })
  if (st.ok) return { ok: true, entries: st.value.entries }
  return st.code === 'STATE.ABSENT' ? { ok: true, entries: [] } : no(st.code === 'STATE.UNREADABLE' ? 'ACTIVATION.STATE_UNREADABLE' : 'ACTIVATION.STATE_CORRUPT')
}
/** `next` against the stored entry: null = it is newer and must be stored, otherwise the answer. */
function orderAnswer(stored, next) {
  if (stored === undefined || next.sequence > stored.sequence) return null
  if (next.sequence < stored.sequence) return no('ACTIVATION.SEQUENCE_ROLLBACK')
  return next.digest === stored.digest ? Object.freeze({ ok: true }) : no('ACTIVATION.SEQUENCE_REUSED')
}
const holderAlive = (rec) => { if (!Number.isSafeInteger(rec?.pid)) return null; try { process.kill(rec.pid, 0); return true } catch (e) { return e?.code === 'ESRCH' ? false : null } } // unknown liveness never breaks a lock

/** Store `next` as the newest accepted record of its root and milestone: decided again under the lock, never a lower or changed sequence. */
function commit(stateFile, next) {
  const lockFile = `${stateFile}.lock`; let lock
  try { lock = acquireLock(lockFile, { execution_id: 'activation-state', acquired_at: new Date(WALL()).toISOString() }, { isHolderAlive: holderAlive, strict: true }) } catch { return no('ACTIVATION.STATE_UNWRITABLE') }
  if (!lock.ok) return no(lock.code === 'LOCK.HELD' ? 'ACTIVATION.STATE_BUSY' : lock.code === 'LOCK.IO_ERROR' ? 'ACTIVATION.STATE_UNWRITABLE' : 'ACTIVATION.STATE_LOCK_STALE')
  try {
    const st = readEntries(stateFile); if (!st.ok) return st
    const answer = orderAnswer(st.entries.find((e) => keyOf(e) === keyOf(next)), next); if (answer) return answer
    const entries = [...st.entries.filter((e) => keyOf(e) !== keyOf(next)), { ...next, accepted_at: WALL() }]; if (entries.length > MAX_ENTRIES) return no('ACTIVATION.STATE_FULL')
    atomicWriteJson(stateFile, { version: 1, entries }); return Object.freeze({ ok: true })
  } catch { return no('ACTIVATION.STATE_UNWRITABLE') } finally { try { releaseLock(lockFile, { execution_id: 'activation-state', nonce: lock.nonce }) } catch { /* a leftover lock names this process; the next start takes it over once it is gone */ } }
}

/** The store over any reader. ONLY the two open functions at the end (the installed place) and the tests call it: a static test refuses any other caller. The clocks exist for the tests alone. `later`: readText answers with
 * a promise, only refresh() starts a read, and read() serves what refresh() brought. */
export function activationStoreOver(stateFile, readText, { mono = MONO, wall = WALL, later = false, readLimitMs = STORE_READ_LIMIT_MS } = {}) {
  if (typeof stateFile !== 'string' || !path.isAbsolute(stateFile)) throw Object.assign(new Error('ACTIVATION.STATE_NOT_CONFIGURED'), { code: 'ACTIVATION.STATE_NOT_CONFIGURED' })
  const younger = (x, ms) => { if (x === undefined) return false; const m = mono() - x.mono; const w = wall() - x.wall; return m >= 0 && m < ms && w >= 0 && w < ms }
  const fresh = (x) => younger(x, STORE_MAX_AGE_MS)
  const stamp = () => ({ mono: mono(), wall: wall() })
  const texts = new Map(); const accepted = new Map(); const reading = new Map()
  /**
   * One read per milestone at a time, and a new one only when the old one is really over. A read that failed by itself never replaces a text that is still young: that text runs out on its own, and until then the next
   * refresh() tries again. The wait for one read is bounded by `readLimitMs`: at the limit the read counts as unreadable and `readText` is told to end through its signal. The limit bounds the WAIT, not the work: a thread
   * blocked in a synchronous call ends only when that call returns, so the entry in `reading` stays until the read has really ended. An answer that arrives after the limit is discarded.
   * When the event loop was blocked at the limit, the timer runs before the message of the reading thread is taken: so the limit gives the loop ONE turn (setImmediate) before it rules the read unreadable, and an answer that already lies
   * there counts (its age still counts from before the read); a read that was answered meanwhile is left alone (its signal is not aborted, nothing is settled twice).
   */
  const start = (milestone) => {
    const at = stamp(); const ac = new AbortController(); const settle = (result) => { if (!(UNJUDGED.includes(result?.code) && fresh(texts.get(milestone)))) texts.set(milestone, { ...at, result }) }
    let answered = false // 5h B-3 (R5-1): the read has an answer (the message of its thread was taken)
    const job = (async () => readText(milestone, { signal: ac.signal }))().catch(() => no('ACTIVATION.UNREADABLE')).then((result) => { answered = true; reading.delete(milestone); return result })
    let limit; const bound = new Promise((end) => { limit = setTimeout(() => { setImmediate(() => { if (!answered) { ac.abort(); end(no('ACTIVATION.UNREADABLE')) } }) }, readLimitMs) }) // not unref'd on purpose: it holds the process while an issuer waits for its first read before READY (the thread itself is unref'd); a stopped service may therefore end up to 10 s later
    const answer = Promise.race([job, bound]).then((result) => { clearTimeout(limit); settle(result) })
    reading.set(milestone, answer); return answer
  }
  const store = Object.freeze({
    /** The installed text, at most 30 s old: the age counts from BEFORE the read. */
    read(milestone) {
      if (!MILESTONES.includes(milestone)) return no('ACTIVATION.MILESTONE_UNKNOWN')
      const known = texts.get(milestone); if (fresh(known)) return known.result
      if (later) return no('ACTIVATION.NOT_READ')
      const at = stamp(); let result; try { result = readText(milestone) } catch { result = no('ACTIVATION.UNREADABLE') }
      texts.set(milestone, { ...at, result }); return result
    },
    /** Awaited before read() in a service: nothing while the text is young, a read beside the running work from 20 s on, a read to wait for when there is no text to serve (one more when that read's text is already older than 30 s). Never throws. The blocking store needs none. */
    async refresh(milestone) {
      if (!later || !MILESTONES.includes(milestone)) return
      const known = texts.get(milestone); if (younger(known, STORE_REFRESH_MS)) return
      const job = reading.get(milestone) ?? start(milestone); if (fresh(known)) return
      await job
      // 5h B-3 (R5-7): a loop that was blocked for more than STORE_MAX_AGE_MS makes the text of that read older than 30 s when it is taken (its age counts from before the read), and read() would not serve it. Then ONE more read is
      // waited for (the running one or a new one), never more than one. A read that hangs is unreadable and young (10 s old), so it is not waited for a second time.
      if (!fresh(texts.get(milestone))) await (reading.get(milestone) ?? start(milestone))
    },
    /** May this VERIFIED record count, given everything this account accepted before? Records it when it is the newest. */
    accept({ root_fingerprint, milestone, sequence, digest } = {}) {
      const next = { root_fingerprint, milestone, sequence, digest }; if (!entryShape({ ...next, accepted_at: 0 })) return no('ACTIVATION.ORDER_MALFORMED')
      const known = accepted.get(keyOf(next)); if (fresh(known) && known.sequence === sequence && known.digest === digest) return known.result
      const at = stamp(); const st = readEntries(stateFile); if (!st.ok) return st
      const result = orderAnswer(st.entries.find((e) => keyOf(e) === keyOf(next)), next) ?? commit(stateFile, next)
      if (result.ok) accepted.set(keyOf(next), { ...at, sequence, digest, result }); return result
    },
  })
  ACTIVATION_STORE_BRAND.add(store); return store
}

/** The store of one consumer: the installed records, and this account's own state file (an absolute path from its owner-controlled configuration, like the policy state). */
export const openActivationStore = ({ stateFile } = {}) => activationStoreOver(stateFile, (milestone) => readRecordFile(activationRecordPath(milestone)))

/** readRecordFile for the installed place, in a thread of its own: the rights check blocks that thread only. An error, or an end without an answer, is an unreadable record. The signal of the store ends the thread; a thread
 * that is blocked in the rights check (a synchronous call) is ended only when that call returns, and only then does this promise settle. */
const readInThread = (milestone, { signal } = {}) => new Promise((resolve) => {
  const w = new Worker(new URL('./activation-read-thread.mjs', import.meta.url), { workerData: { milestone } }); w.unref() // it never keeps a stopped service alive
  const failed = () => resolve(no('ACTIVATION.UNREADABLE')); w.once('error', failed); w.once('exit', failed)
  signal?.addEventListener('abort', () => { w.terminate().catch(() => {}) }, { once: true })
  w.once('message', (m) => { if (m?.ok === true && typeof m.text === 'string') resolve(Object.freeze({ ok: true, text: m.text })); else if (typeof m?.code === 'string') resolve(no(m.code)); else failed() })
})
/** The store of an account SERVICE: the same installed place and rules, read without stopping its event loop. Its consumer awaits refresh() before every question (transports/activation-guard.mjs). */
export const openServiceActivationStore = ({ stateFile } = {}) => activationStoreOver(stateFile, readInThread, { later: true })
