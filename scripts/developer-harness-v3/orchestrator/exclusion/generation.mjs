// Developer Harness V3 (D3.9-C, remediated D3.9-R A2) — GENERATION FENCING with AUTHENTICATED generations. Every acquisition of the single-controller exclusion starts a new, strictly increasing GENERATION; a process
// whose generation is no longer the newest can write nothing authoritative and cause no effect, even while it still runs.
//
// Who decides a generation (review SEC-03 / TRU-8: the number used to be computed by the controller and any integer was admitted):
//   issuer        GenerationIssuer (issuer/generation-issuer.mjs: controller code never imports a signing primitive) — the INDEPENDENT generation authority. It alone chooses the number (its own durable high-water + 1) and SIGNS a token
//                 { ledger_identity, generation, holder, issued_at } with its key. A caller never supplies a generation number. FIXTURE here: an in-process object with an ed25519 key and its own state file;
//                 LIVE: a separate account / broker service (G-CONTROLLER-EXCLUSION, G-ISSUER-ACCOUNTS) and the issuer public key pinned in the signed policy (inert proposal, doc 69).
//   ledger side   the token is appended to the APPEND-ONLY `recovery_history` (kind `controller_generation`) through Ledger.appendGeneration (validated at the write lock, strictly increasing, issuer pinned by the FIRST
//                 record); the ledger's write boundary (Ledger façade + SQLite authorizer) compares the holder's token with the newest record INSIDE every write transaction.
//   broker side   BrokerFence is the broker's OWN durable state (a file it alone writes, explicitly initialized with the issuer authority and the ledger identity): it verifies the token signature and remembers the
//                 highest generation it has served. Missing, uninitialized, corrupt or unauthenticated state REFUSES (never "0").
// NOT established here (kept explicit): the issuer's independence (same process and account in fixtures), the broker's independence (no live broker exists, G-LIVE-ADAPTER), and protection against a PRIVILEGED writer of the
// ledger file — that needs the account / ACL boundary (dh3-controller vs other accounts), not application code.
import { createHash, createPublicKey, verify as edVerify } from 'node:crypto'
import { readFileSync, renameSync, writeFileSync } from 'node:fs'
import { canonicalize } from '../../lib/canonical.mjs'

export const GENERATION_KIND = 'controller_generation'
export const GENERATION_DOMAIN = 'patelrep-developer-harness-v3-controller-generation\n'
export const FENCE_SCHEMA = 'patelrep.developer-harness-v3.broker-fence'
const MAX_LOG_ROWS = 100_000
const fail = (code) => Object.assign(new Error(code), { code })
const sha = (s) => createHash('sha256').update(s).digest('hex')

/** The fingerprint of an issuer authority ({key_id, public_key}): what a ledger or a broker pins. */
export const authorityFingerprint = (a) => (a && typeof a.key_id === 'string' && typeof a.public_key === 'string' ? sha(`${a.key_id}\n${a.public_key}`) : null)
/** The identity of a token = the digest of its signed document. */
export const tokenDigest = (token) => sha(canonicalize(token.doc))

/**
 * Verify a generation token against a PINNED issuer authority. Total: never throws; every malformed input is a fixed code.
 * @returns {{ok:true, generation:number, digest:string, holder:string}|{ok:false, code:string}}
 */
export function verifyGenerationToken(token, authority, { ledgerIdentity } = {}) {
  try {
    if (typeof token === 'number' || typeof token === 'string') return { ok: false, code: 'GENERATION.UNAUTHENTICATED' } // a bare number is never a generation (TRU-8)
    if (!token || typeof token !== 'object' || !token.doc || typeof token.doc !== 'object' || !token.signature || typeof token.signature !== 'object') return { ok: false, code: 'GENERATION.MISSING' }
    const d = token.doc; const s = token.signature
    if (Object.keys(d).sort().join(',') !== 'generation,holder,issued_at,key_id,ledger_identity') return { ok: false, code: 'GENERATION.MALFORMED' }
    if (!Number.isSafeInteger(d.generation) || d.generation < 1 || typeof d.holder !== 'string' || d.holder.length > 80 || !Number.isSafeInteger(d.issued_at) || typeof d.ledger_identity !== 'string' || !d.ledger_identity) return { ok: false, code: 'GENERATION.MALFORMED' }
    if (!authority || authorityFingerprint(authority) === null) return { ok: false, code: 'GENERATION.AUTHORITY_NOT_CONFIGURED' }
    if (d.key_id !== authority.key_id || s.key_id !== authority.key_id || s.alg !== 'ed25519' || typeof s.value !== 'string') return { ok: false, code: 'GENERATION.WRONG_ISSUER' }
    const pub = createPublicKey({ key: Buffer.from(authority.public_key, 'base64'), format: 'der', type: 'spki' })
    if (!edVerify(null, Buffer.from(`${GENERATION_DOMAIN}${canonicalize(d)}`, 'utf8'), pub, Buffer.from(s.value, 'base64'))) return { ok: false, code: 'GENERATION.SIGNATURE_INVALID' }
    if (ledgerIdentity !== undefined && d.ledger_identity !== ledgerIdentity) return { ok: false, code: 'GENERATION.WRONG_LEDGER' }
    return { ok: true, generation: d.generation, digest: tokenDigest(token), holder: d.holder }
  } catch { return { ok: false, code: 'GENERATION.MALFORMED' } }
}

/**
 * STRICT read of the generation log of a ledger (append-only rows). Every row must parse, carry a token whose document repeats its generation, the generations must be strictly increasing and every row must name the
 * SAME issuer as the first one (the first record pins the issuer). @returns {{state:'uninitialized'}|{state:'ok', generation:number, digest:string, row_id:number, authority:string, rows:number}|{state:'corrupt', code:string}}
 */
export function readGenerationLog(db) {
  let rows; try { rows = db.prepare('SELECT recovery_id, detail_json FROM recovery_history WHERE kind=? AND task_id IS NULL ORDER BY recovery_id LIMIT ?').all(GENERATION_KIND, MAX_LOG_ROWS + 1) } catch { return { state: 'corrupt', code: 'GENERATION.LOG_UNREADABLE' } }
  if (rows.length === 0) return { state: 'uninitialized' }
  if (rows.length > MAX_LOG_ROWS) return { state: 'corrupt', code: 'GENERATION.LOG_TOO_LONG' }
  let prev = 0; let pinned = null; let last = null
  for (const r of rows) {
    let d; try { d = JSON.parse(r.detail_json) } catch { return { state: 'corrupt', code: 'GENERATION.LOG_MALFORMED' } }
    const t = d?.token
    if (!t || !t.doc || !Number.isSafeInteger(d.generation) || t.doc.generation !== d.generation || typeof d.authority !== 'string' || !/^[0-9a-f]{64}$/.test(d.authority)) return { state: 'corrupt', code: 'GENERATION.LOG_MALFORMED' }
    if (d.generation <= prev) return { state: 'corrupt', code: 'GENERATION.LOG_NOT_INCREASING' }
    pinned ??= d.authority; if (d.authority !== pinned) return { state: 'corrupt', code: 'GENERATION.LOG_ISSUER_CHANGED' }
    prev = d.generation; last = { generation: d.generation, digest: tokenDigest(t), row_id: r.recovery_id }
  }
  return { state: 'ok', ...last, authority: pinned, rows: rows.length }
}
/** The newest generation recorded in the ledger (0 = none). THROWS `GENERATION.LOG_CORRUPT` for a malformed / non-increasing / re-issued log — never reads corruption as 0 (TRU-8). */
export function currentGeneration(L) {
  const g = readGenerationLog(L.db); if (g.state === 'corrupt') throw fail('GENERATION.LOG_CORRUPT'); return g.state === 'ok' ? g.generation : 0
}
/** @returns {{ok:true}|{ok:false, code:string}} — `GENERATION.STALE` also for a corrupt log (fail closed). */
export const assertCurrentGeneration = (L, gen) => { let c; try { c = currentGeneration(L) } catch { return { ok: false, code: 'GENERATION.STALE' } } return Number.isSafeInteger(gen) && gen === c ? { ok: true } : { ok: false, code: 'GENERATION.STALE' } }

/**
 * Record a successor generation on `L` (what a takeover does) — ONLY with an issuer: the issuer chooses and signs the number, the ledger verifies it at the write lock. A caller-chosen number is impossible.
 * @returns {number} the new generation
 */
export function nextGeneration(L, holder, { issuer } = {}) {
  if (!issuer || typeof issuer.issue !== 'function' || !issuer.authority) throw fail('GENERATION.ISSUER_REQUIRED')
  const token = issuer.issue({ ledgerIdentity: L.meta('ledger_id'), holder, at: L.now() })
  const r = L.appendGeneration(token, issuer.authority); if (!r.ok) throw fail(r.code); return r.generation
}

export class BrokerFence {
  #state
  /**
   * @param {string|null} file  the broker's OWN durable store, created by BrokerFence.initialize(); null = memory only (pure-rule tests: still needs an authority)
   * @param {{authority?:object, ledgerIdentity?:string}} o  for a memory fence; a file fence reads both from its initialized store
   */
  constructor(file = null, { authority = null, ledgerIdentity = undefined } = {}) {
    this.file = file
    if (!file) { this.#state = authority ? { kind: 'ok', highest: 0, authority, ledgerIdentity } : { kind: 'uninitialized' }; return }
    let j; try { j = JSON.parse(readFileSync(file, 'utf8')) } catch (e) { this.#state = { kind: e?.code === 'ENOENT' ? 'uninitialized' : 'corrupt' }; return }
    const ok = j && j.schema === FENCE_SCHEMA && Number.isSafeInteger(j.highest) && j.highest >= 0 && j.authority && authorityFingerprint(j.authority) !== null && (j.ledger_identity === null || typeof j.ledger_identity === 'string')
    this.#state = ok ? { kind: 'ok', highest: j.highest, authority: j.authority, ledgerIdentity: j.ledger_identity ?? undefined } : { kind: 'corrupt' }
  }
  /** Explicit trusted initialization of the broker's store (never overwrites). */
  static initialize(file, { authority, ledgerIdentity = null }) {
    if (authorityFingerprint(authority) === null) throw fail('GENERATION.AUTHORITY_NOT_CONFIGURED')
    writeFileSync(file, JSON.stringify({ schema: FENCE_SCHEMA, highest: 0, authority: { key_id: authority.key_id, public_key: authority.public_key }, ledger_identity: ledgerIdentity }), { flag: 'wx' }); return new BrokerFence(file)
  }
  /** The highest generation served, or null when the state is not usable. */
  get highest() { return this.#state.kind === 'ok' ? this.#state.highest : null }
  get state() { return this.#state.kind }
  /** Admit a request carrying a generation TOKEN; remember the highest. Missing / unauthenticated / malformed / older / wrong-ledger tokens and an unusable store are refused and never lower the memory. */
  admit(token) {
    const s = this.#state
    if (s.kind === 'uninitialized') return { ok: false, code: 'GENERATION.FENCE_UNINITIALIZED' }
    if (s.kind !== 'ok') return { ok: false, code: 'GENERATION.FENCE_STATE_CORRUPT' }
    const v = verifyGenerationToken(token, s.authority, { ledgerIdentity: s.ledgerIdentity }); if (!v.ok) return v
    if (v.generation < s.highest) return { ok: false, code: 'GENERATION.STALE', highest: s.highest }
    if (v.generation > s.highest) {
      if (this.file) { try { writeFileSync(`${this.file}.tmp`, JSON.stringify({ schema: FENCE_SCHEMA, highest: v.generation, authority: s.authority, ledger_identity: s.ledgerIdentity ?? null })); renameSync(`${this.file}.tmp`, this.file) } catch { return { ok: false, code: 'GENERATION.FENCE_UNWRITABLE' } } }
      s.highest = v.generation
    }
    return { ok: true, generation: v.generation }
  }
}
/** A broker adapter that refuses every call whose generation token the broker's fence does not admit — BEFORE the underlying adapter sees anything. */
export const fencedAdapter = (adapter, fence) => Object.freeze({ call: async (op, args, opts = {}) => { const a = fence.admit(opts.generation); if (!a.ok) throw Object.assign(new Error(a.code), { code: a.code }); return adapter.call(op, args, opts) } })
