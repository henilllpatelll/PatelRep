// Developer Harness V3 (D3.8) — the controller-side OBSERVER: persists normalized governor / heartbeat / backup / transport observations into `controller_observations` (schema V6).
//
// It exists because governor information otherwise lives only in adapter state (files, memory): a projection that asked the adapter on behalf of a viewer would make "looking" an effect and
// would have no honest age to show. The observer runs inside the controller (it holds the write handle), reads the adapter's EXISTING state (`subscription.load()`, `resources.sample()`),
// applies the governors' own pure functions, stores a bounded normalized subset, and states how long each fact may be shown as current. It consumes no AI tokens and starts no session.
import { digestOf } from '../lib/canonical.mjs'
import { D33_THRESHOLDS, pressureState } from '../runtime/resource-governor.mjs'
import { safeValue } from './redact.mjs'
import { observeTrustControls } from './trust-observer.mjs'

const num = (x) => (Number.isFinite(x) ? x : null)

/** Append one observation unless it is identical to the previous one AND recent (the log records changes and heartbeats, not a poll per second). */
export function recordObservation(L, { kind, subject = '', observedAt = L.now(), freshUntil = null, payload, minIntervalMs = 60_000 }) {
  const body = safeValue(payload, { depth: 4, maxKeys: 40 }); const digest = digestOf(body)
  const last = L.db.prepare('SELECT payload_digest, observed_at FROM controller_observations WHERE kind=? AND subject=? ORDER BY obs_id DESC LIMIT 1').get(kind, subject)
  if (last && last.payload_digest === digest && observedAt - last.observed_at < minIntervalMs) return { ok: true, skipped: true }
  L.db.prepare('INSERT INTO controller_observations(kind,subject,observed_at,fresh_until,payload_json,payload_digest,recorded_at) VALUES (?,?,?,?,?,?,?)').run(kind, subject, observedAt, Number.isFinite(freshUntil) ? freshUntil : null, JSON.stringify(body), digest, L.now())
  return { ok: true, skipped: false }
}

export function normalizeSubscription(g) {
  if (!g || typeof g !== 'object') return null
  const w = g.windows && typeof g.windows === 'object' ? Object.fromEntries(Object.entries(g.windows).slice(0, 4).map(([k, v]) => [k, { utilization: num(v?.utilization), resets_at: num(v?.resets_at) }])) : null
  return { state: typeof g.state === 'string' ? g.state : null, reason_codes: Array.isArray(g.reason_codes) ? g.reason_codes.slice(0, 8).map(String) : [], next_eligible_at: num(g.next_eligible_at), resets_at_ms: num(g.resets_at_ms), utilization: num(g.utilization), windows: w,
    extra_usage: g.extra_usage && typeof g.extra_usage === 'object' ? { enabled: [true, false].includes(g.extra_usage.enabled) ? g.extra_usage.enabled : null, basis: String(g.extra_usage.basis ?? '').slice(0, 80), verified_at: num(g.extra_usage.verified_at) } : null,
    owner_attention: g.owner_attention === true, updated_at: num(g.updated_at), lifecycle: g.lifecycle ? { state: String(g.lifecycle.state ?? ''), reason: g.lifecycle.reason ?? null } : null }
}

export async function observeSubscription(L, adapters, { now = L.now(), freshMs = 15 * 60_000 } = {}) {
  let g = null; try { g = adapters.subscription?.load?.() ?? null } catch { g = null }
  const p = normalizeSubscription(g)
  // an unreadable / absent record is itself recorded as "no state": the projection then shows UNKNOWN, never a previous value as current
  return recordObservation(L, { kind: 'subscription_governor', observedAt: now, freshUntil: p && Number.isFinite(p.updated_at) ? p.updated_at + freshMs : null, payload: p ?? { state: null, absent: true } })
}

export async function observeResources(L, adapters, { now = L.now(), freshMs = 15 * 60_000 } = {}) {
  let s = null; try { s = await adapters.resources?.sample?.() ?? null } catch { s = null }
  if (!s?.host) return recordObservation(L, { kind: 'resource_governor', observedAt: now, freshUntil: null, payload: { pressure: null, absent: true } })
  const pr = pressureState([...(s.history ?? []), s.host], s.prevPressure ?? 'clear')
  const pending = L.pendingReservations({}).reduce((n, r) => n + (r.mb ?? 0), 0)
  const h = s.host; const g = s.guest ?? {}
  return recordObservation(L, { kind: 'resource_governor', observedAt: now, freshUntil: now + freshMs, minIntervalMs: 30_000,
    payload: { pressure: pr.state, reasons: pr.reasons.slice(0, 6), host: { available_mb: num(h.available_mb), commit_ratio: num(h.commit_ratio), paging_pages_per_sec: num(h.paging_pages_per_sec), cpu_pct: num(h.cpu_pct), disk_free_gb: num(h.disk_free_gb), host_responsive: h.host_responsive === true },
      guest: { complete: g.complete === true, mem_available_mb: num(g.mem_available_mb), disk_free_gb: num(g.disk_free_gb) }, active: L.activeCounts(), reservations_mb: pending, calibrated: D33_THRESHOLDS.calibrated === true, accel: String(s.accel ?? 'unknown').slice(0, 12) } })
}

/**
 * COMPONENT HEALTH (C-L4). The controller's health is what its components actually reported, never an assumption: each component records its OWN outcome under its own subject —
 * 'engine' (the driver, after each engine tick: progressed / idle / held / error), 'maintenance' (after each maintenance pass: failing jobs, open circuits), 'observers' (after each observation pass:
 * which governor observers failed). A successful observer or maintenance pass says NOTHING about engine progression, and a failed observation never fabricates a successful engine result.
 */
export const COMPONENTS = Object.freeze(['engine', 'maintenance', 'observers'])
export function observeComponent(L, { component, ok, code = null, detail = {}, now = L.now(), freshMs = 3 * 60_000 }) {
  if (!COMPONENTS.includes(component)) throw new Error('OBSERVER.UNKNOWN_COMPONENT')
  return recordObservation(L, { kind: 'controller_heartbeat', subject: component, observedAt: now, freshUntil: now + freshMs, minIntervalMs: 10_000,
    payload: { component, ok: ok === true, code: code ? String(code).replace(/[^A-Za-z0-9_.:-]/g, '_').slice(0, 60) : null, mode: 'simulated', ...detail } })
}
/** The engine reports one tick: progressed | idle | held | busy | error. 'error' is a failure; everything else is a live engine. */
export const observeEngineTick = (L, result, { now = L.now() } = {}) => observeComponent(L, { component: 'engine', ok: result?.error !== true, code: result?.error ? (result.code ?? 'ENGINE.TICK_ERROR') : null, now,
  detail: { outcome: result?.error ? 'error' : result?.held ? 'held' : result?.busy ? 'busy' : result?.progressed ? 'progressed' : 'idle', action: result?.action ? String(result.action).slice(0, 40) : null, next_wakeup: Number.isFinite(result?.next_wakeup) ? result.next_wakeup : null } })
export const observeBackup = (L, result, { now = L.now() } = {}) => recordObservation(L, { kind: 'ledger_backup', observedAt: now, freshUntil: null, minIntervalMs: 0, payload: { ok: result?.ok === true, authority_seq: result?.manifest?.authority_seq ?? null, code: result?.ok === true ? null : String(result?.code ?? 'UNKNOWN').slice(0, 60) } })
export const observeTransport = (L, { ok, code = null, configured = false, now = L.now() }) => recordObservation(L, { kind: 'notification_transport', subject: 'telegram', observedAt: now, freshUntil: null, minIntervalMs: 30_000, payload: { ok: ok === true, code: code ? String(code).slice(0, 60) : null, configured: configured === true } })

/** One observation pass (called by the maintenance scheduler). Never throws: an observer failure must not stop the controller. Records the observers' OWN health (which observer failed), nothing about the engine. */
export async function observeAll(L, adapters, o = {}) {
  const out = {}
  for (const [k, f] of [['subscription', observeSubscription], ['resources', observeResources], ['trust', (l, a, o2) => observeTrustControls(l, a?.trustControls, o2)]]) { try { out[k] = await f(L, adapters, o) } catch (e) { out[k] = { ok: false, code: e?.code ? String(e.code).slice(0, 40) : 'OBSERVER.THREW' } } }
  const failed = Object.entries(out).filter(([, v]) => v?.ok === false).map(([k]) => k)
  try { observeComponent(L, { component: 'observers', ok: failed.length === 0, code: failed.length ? 'OBSERVER_FAILED' : null, now: o.now ?? L.now(), detail: { failed } }) } catch { /* observation must never stop the controller */ }
  return out
}
