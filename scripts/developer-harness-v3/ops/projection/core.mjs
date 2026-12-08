// Developer Harness V3 (D3.8) — projection core: consistent read snapshots, typed facts with freshness, bounded keyset pagination.
//
// The projection NEVER takes SQL from a caller and never writes. It holds a ledger handle (a READ-ONLY handle in production: Ledger.openReadOnly) and answers a FIXED set of questions,
// each inside one deferred read transaction, so every number in one answer comes from the same ledger snapshot (WAL gives snapshot isolation to a reader).
import { digestOf } from '../../lib/canonical.mjs'
import { safeValue } from '../redact.mjs'

export const PROJECTION_SCHEMA = 'patelrep.developer-harness-v3.ops-projection'
export const PROJECTION_VERSION = 1
export const PAGE = Object.freeze({ default: 25, max: 100 })
export const STATES = Object.freeze(['submitted', 'queued', 'planning', 'implementing', 'testing', 'independent_review', 'security_review', 'publishing', 'ci_running', 'staging_verification', 'merge_eligible', 'merged', 'production_release', 'production_verification', 'completed', 'cancelled',
  'waiting_resources', 'waiting_subscription', 'waiting_external', 'remediation', 'context_recovery', 'worker_recovery', 'dependency_waiting', 'technical_suspension', 'paused', 'blocked', 'production_incident'])
export const DEFAULTS = Object.freeze({
  governorFreshMs: 15 * 60_000, // an observation older than this is shown STALE unless the observer gave its own, shorter or longer, fresh_until
  heartbeatFreshMs: 3 * 60_000,
  backupFreshMs: 26 * 3600_000,
  remoteFreshMs: 20 * 60_000,
  contextFreshMs: 5 * 60_000, // the same bound the renewal decision itself applies to telemetry (RENEWAL_DEFAULTS.telemetryMaxAgeMs)
})

/** A time-dependent fact. `status` is exactly one of: current | stale | unknown. A stale or unknown fact is NEVER rendered as current, and its value is kept only as "last known". */
export function fact(value, { asOf = null, freshUntil = null, now, basis = null } = {}) {
  if (value === null || value === undefined) return { status: 'unknown', value: null, as_of: null, basis }
  if (!Number.isFinite(asOf)) return { status: 'unknown', value: safeValue(value), as_of: null, basis, note: 'no observation time recorded' }
  if (asOf > now + 60_000) return { status: 'unknown', value: safeValue(value), as_of: asOf, basis, note: 'observation time is in the future' } // a fact from the future is not a fact
  const limit = Number.isFinite(freshUntil) ? freshUntil : null
  const status = limit === null ? 'unknown' : now < limit ? 'current' : 'stale'
  return { status, value: safeValue(value), as_of: asOf, fresh_until: limit, age_ms: Math.max(0, now - asOf), basis }
}

export function clampLimit(n) { const x = Number(n); return Number.isInteger(x) && x >= 1 ? Math.min(x, PAGE.max) : PAGE.default }
const CURSOR = /^[0-9]{1,16}:[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/
/** Cursors are opaque to callers and strictly validated here; a malformed one is refused, never interpolated into SQL (queries are parameterized anyway). */
export const encodeCursor = (createdAt, id) => `${createdAt}:${id}`
export function decodeCursor(c) { if (c == null || c === '') return { ok: true, at: -1, id: '' }; if (typeof c !== 'string' || !CURSOR.test(c)) return { ok: false, code: 'PROJECTION.BAD_CURSOR' }; const i = c.indexOf(':'); return { ok: true, at: Number(c.slice(0, i)), id: c.slice(i + 1) } }

export class Snapshotter {
  #depth = 0
  constructor(ledger, clock) { this.ledger = ledger; this.clock = clock }
  get L() { return this.ledger }
  /** Run `fn` inside ONE deferred read transaction (re-entrant). The snapshot header (ledger id, schema, authority sequence) is read inside it, so it describes exactly the data returned. */
  read(fn) {
    const db = this.ledger.db
    if (this.#depth > 0) { this.#depth += 1; try { return fn() } finally { this.#depth -= 1 } }
    let own = true
    try { db.exec('BEGIN') } catch { own = false } // already inside the caller's transaction (an in-process test): read within it, never nest or commit it
    this.#depth = 1
    try { const header = this.header(); const body = fn(); return { schema: PROJECTION_SCHEMA, version: PROJECTION_VERSION, generated_at: this.clock(), snapshot: header, ...body } } finally { this.#depth = 0; if (own) { try { db.exec('COMMIT') } catch { /* nothing to commit */ } } }
  }
  header() {
    const db = this.ledger.db
    return { ledger_id: this.ledger.meta('ledger_id'), schema_version: db.prepare('PRAGMA user_version').get().user_version, authority_seq: db.prepare('SELECT COALESCE(MAX(seq),0) s FROM authority_log').get().s,
      restore_epoch: this.ledger.meta('restored_from') ?? 'none' }
  }
}

/** The most recent controller observation of a kind (and subject), or null. */
export function latestObservation(L, kind, subject = '') {
  const r = L.db.prepare('SELECT * FROM controller_observations WHERE kind=? AND subject=? ORDER BY obs_id DESC LIMIT 1').get(kind, subject)
  if (!r) return null
  let payload = null; try { payload = JSON.parse(r.payload_json) } catch { payload = null }
  return { obs_id: r.obs_id, observed_at: r.observed_at, fresh_until: r.fresh_until, recorded_at: r.recorded_at, payload, digest: r.payload_digest }
}

/** Stable digest of a projection body (used by tests and by the dashboard ETag; NOT an authenticity claim). */
export const digestOfView = (v) => { try { const { generated_at, ...rest } = v; return digestOf(rest) } catch { return null } }
