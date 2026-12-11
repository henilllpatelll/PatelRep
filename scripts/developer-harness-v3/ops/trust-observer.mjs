// Developer Harness V3 (D3.9-E) — the controller-side observer for the TRUST CONTROLS (emergency containment, restore seal, single-controller exclusion): it persists what each control REPORTED, and WHEN it was last
// actually checked, into the append-only `controller_observations` log so the read-only operations projection can show it with honest freshness (ops/projection/trust.mjs).
//
// SIMULATED / fixture-tested. This is a controller SELF-REPORT: nothing here is independently verified, and nothing here proves the real kill switch location, the reader / witness accounts or an OS-enforced
// exclusion exist (G-ISSUER-ACCOUNTS, G-LEDGER-FRESHNESS-WITNESS, G-CONTROLLER-EXCLUSION stay open). The rules this file enforces:
//   * an observer pass NEVER performs a check on a control's behalf that has an effect (no seal request, no containment record, no acquisition): it reports the control's OWN last result;
//   * the observation time is the time the control was last CHECKED (`checked_at`), not the time of the observer pass — a controller that stopped ticking cannot keep its last result "current" by being observed again;
//   * a control that cannot be read, has never been checked, is not configured, or reports without a check time is recorded as such (unavailable / unknown) and is never recorded as healthy.
import { closeSync, fsyncSync, openSync, readFileSync, statSync, writeSync } from 'node:fs'
import { recordObservation } from './observer.mjs'
import { describeExclusion } from '../orchestrator/exclusion/trusted-exclusion.mjs'
import { restoreHistory } from '../orchestrator/restore/restore-seal.mjs'

// The ledger's `controller_observations.kind` is a CHECK-constrained set (a new kind needs a schema version bump), so the trust reports are `controller_heartbeat` observations under their OWN subjects. The controller health
// projection reads only the subjects engine / maintenance / observers, so these never affect it.
export const TRUST_KIND = 'controller_heartbeat'
export const TRUST_SUBJECTS = Object.freeze({ containment: 'trust:containment', restore_seal: 'trust:restore_seal', exclusion: 'trust:exclusion' })
export const TRUST_FRESH_MS = 3 * 60_000 // the same bound the controller heartbeat uses: every control is re-checked at every controller tick

/** Wrap an EmergencyContainment so its status() also reports WHEN its last tick check ran. The wrapper changes no behaviour of the gate it wraps. */
export function trackContainment(containment, { now = () => Date.now() } = {}) {
  let at = null
  return Object.freeze({
    ensure: async () => { const r = await containment.ensure(); at = now(); return r },
    guard: () => containment.guard(),
    status: () => { const s = containment.status(); return { ...s, checked_at: s?.state === 'unknown' ? null : at } },
  })
}

/** Wrap a RestoreSealGate so its last tick result (and when it was produced) can be reported. The gate itself is untouched; a throw is recorded as unavailable and then re-thrown unchanged. */
export function trackSealGate(gate, ledger, { now = () => Date.now() } = {}) {
  let last = null
  return Object.freeze({
    ensure: async () => {
      let r
      try { r = await gate.ensure() } catch (e) { last = { ok: false, code: 'RESTORE.SEAL_READER_UNAVAILABLE', restored: restoreHistory(ledger).restored, epoch: restoreHistory(ledger).epoch, checked_at: now() }; throw e }
      const rs = restoreHistory(ledger)
      last = { ok: r?.ok === true, code: r?.ok === true ? null : String(r?.code ?? 'RESTORE.SEAL_UNKNOWN').slice(0, 60), restored: rs.restored, epoch: rs.epoch, checked_at: now() }
      return r
    },
    status: () => last ?? { state: 'unknown' },
  })
}

const NOT_CONFIGURED = { state: 'unavailable', code: 'TRUST.NOT_CONFIGURED' }
const code = (x) => String(x ?? '').replace(/[^A-Za-z0-9_.:-]/g, '_').slice(0, 60)
const epochOf = (x) => String(x ?? '').replace(/[^A-Za-z0-9_.:-]/g, '_').slice(0, 80) // the restore epoch is `r<n>:<64 hex>`: it must survive whole, or the projection could not compare it with the ledger's own
const text = (x) => String(x ?? '').replace(/[^ -~]/g, '?').slice(0, 120) // the same display rule the containment switch applies to its reason

function containmentPayload(c) {
  if (!c) return { payload: NOT_CONFIGURED, at: null }
  let s; try { s = c.status(); if (s && !Number.isFinite(s.checked_at) && typeof c.lastCheckedAt === 'function') s = { ...s, checked_at: c.lastCheckedAt() } } catch { return { payload: { state: 'unavailable', code: 'TRUST.STATUS_UNREADABLE' }, at: null } } // D3.9-R A7: the gate's own containment reports its check time
  if (s?.state === 'unknown') return { payload: { state: 'unknown' }, at: null }
  if ((s?.state !== 'engaged' && s?.state !== 'clear') || !Number.isFinite(s.checked_at)) return { payload: { state: 'unavailable', code: Number.isFinite(s?.checked_at) ? 'TRUST.STATUS_UNREADABLE' : 'TRUST.CHECK_TIME_UNKNOWN' }, at: null }
  return { payload: { state: s.state, reason: s.state === 'engaged' ? text(s.reason) : null, since: Number.isFinite(s.since) ? s.since : null, checked_at: s.checked_at }, at: s.checked_at }
}
function sealPayload(g) {
  if (!g) return { payload: NOT_CONFIGURED, at: null }
  let s; try { s = g.status() } catch { return { payload: { state: 'unavailable', code: 'TRUST.STATUS_UNREADABLE' }, at: null } }
  if (s?.state === 'unknown') return { payload: { state: 'unknown' }, at: null }
  if (typeof s?.ok !== 'boolean' || typeof s.restored !== 'boolean' || !Number.isFinite(s.checked_at) || typeof s.epoch !== 'string') return { payload: { state: 'unavailable', code: 'TRUST.STATUS_UNREADABLE' }, at: null }
  const state = s.ok ? (s.restored ? 'verified' : 'unrestored') : s.code === 'RESTORE.SEAL_READER_UNAVAILABLE' ? 'unavailable' : 'refused'
  return { payload: { state, code: s.ok ? null : code(s.code), restored: s.restored, epoch: epochOf(s.epoch), checked_at: s.checked_at }, at: s.checked_at }
}
function exclusionPayload(x, now) {
  const d = describeExclusion(x) // a live read of the holder's own verify(); no effect
  if (!d.configured) return { payload: { state: 'none', kind: 'none', generation: null, checked_at: now }, at: now }
  return { payload: { state: d.kind === 'untrusted' ? 'untrusted' : d.held ? 'held' : 'lost', kind: d.kind, generation: d.generation, checked_at: now }, at: now }
}

/**
 * One observation pass over the trust controls. `trust` = { containment?, restoreSeal?, exclusion? } (the tracked wrappers above and the controller's exclusion object). Returns per-control `{ok, skipped?}`; never throws.
 * Without a `trust` object nothing is recorded: the projection then shows every control UNKNOWN (a missing report is never a healthy one).
 */
export function observeTrustControls(L, trust, { now = L.now(), freshMs = TRUST_FRESH_MS } = {}) {
  if (!trust || typeof trust !== 'object') return { ok: true, skipped: true }
  const out = {}
  const one = (name, build) => {
    try {
      const { payload, at } = build(); const observedAt = Number.isFinite(at) ? at : now
      out[name] = recordObservation(L, { kind: TRUST_KIND, subject: TRUST_SUBJECTS[name], observedAt, freshUntil: Number.isFinite(at) ? at + freshMs : null, minIntervalMs: 30_000, payload: { ...payload, source: 'controller_report', mode: 'simulated' } })
    } catch { out[name] = { ok: false, code: 'TRUST.OBSERVER_THREW' } }
  }
  one('containment', () => containmentPayload(trust.containment))
  one('restore_seal', () => sealPayload(trust.restoreSeal))
  one('exclusion', () => exclusionPayload(trust.exclusion ?? null, now))
  // D3.9-R2 (OPS-3): an exclusion LOST without a successor takeover closes the holder's handle (fencing: it can write nothing, not even this report). The loss is then recorded in the append-only SIDECAR next to the
  // ledger — restrictive only (it can never grant anything), explicitly unverified, and never termination evidence; the read-only projection surfaces it (exclusionOf). Nothing about fencing is relaxed.
  const d = describeExclusion(trust.exclusion ?? null)
  if (d.configured && d.held === false && out.exclusion?.ok === false && typeof trust.exclusionLossFile === 'string') out.exclusion = { ...out.exclusion, sidecar: recordExclusionLoss(trust.exclusionLossFile, { generation: d.generation, kind: d.kind, at: now }) }
  return { ...out, ok: Object.values(out).every((x) => x?.ok !== false) }
}
export const LOSS_SIDECAR_MAX_BYTES = 64 * 1024
/** Append ONE loss record per generation (O_APPEND, fsync). @returns {{ok:boolean, duplicate?:boolean, code?:string}} — a failure is reported, never thrown */
export function recordExclusionLoss(file, { generation, kind, at }) {
  try {
    const prior = readExclusionLosses(file); if (prior.some((r) => r.generation === generation && r.kind === kind)) return { ok: true, duplicate: true }
    if (prior.bytes > LOSS_SIDECAR_MAX_BYTES) return { ok: false, code: 'TRUST.LOSS_SIDECAR_FULL' }
    const line = `${JSON.stringify({ schema: 'patelrep.dh3.exclusion-loss', at, generation: Number.isSafeInteger(generation) ? generation : null, kind: code(kind), basis: 'holder verify() false; no successor generation recorded', verified: false, termination_evidence: false })}\n`
    const fd = openSync(file, 'a'); try { writeSync(fd, line); fsyncSync(fd) } finally { closeSync(fd) }
    return { ok: true }
  } catch (e) { return { ok: false, code: `TRUST.LOSS_SIDECAR_UNWRITABLE:${code(e?.code)}`.slice(0, 60) } }
}
/** Read the sidecar (bounded; malformed lines prove nothing and are skipped). @returns {Array<{at:number, generation:number|null, kind:string}> & {bytes:number}} */
export function readExclusionLosses(file) {
  let txt = ''; try { const st = statSync(file); if (st.size > LOSS_SIDECAR_MAX_BYTES * 2) { const out = []; out.bytes = st.size; out.overflow = true; return out } txt = readFileSync(file, 'utf8') } catch { const out = []; out.bytes = 0; return out }
  const out = []; for (const l of txt.split('\n')) { try { const r = JSON.parse(l); if (r?.schema === 'patelrep.dh3.exclusion-loss' && Number.isFinite(r.at)) out.push({ at: r.at, generation: Number.isSafeInteger(r.generation) ? r.generation : null, kind: String(r.kind) }) } catch { /* skipped */ } }
  out.bytes = txt.length; return out
}
