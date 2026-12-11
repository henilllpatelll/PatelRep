// Developer Harness V3 (D3.9-E, remediated D3.9-R A1) — EMERGENCY CONTAINMENT: a kill switch every controller reads at EVERY tick and that the mandatory effect gate (effects/effect-gate.mjs) reads again at the
// transport boundary. SIMULATED / fixture-tested; no daemon is installed.
// The switch is a FILE the OWNER (an administrator) creates in a CONTAINMENT DIRECTORY that was explicitly INITIALIZED (EmergencyContainment.initialize writes a marker) and that the controller account can only read
// (live ACL, doc 63 §10). Engaging it:
//   * stops every new piece of work (controller ticks return `blocked: CONTAINMENT.ENGAGED`) and every new effect at the transport boundary (the effect gate),
//   * RETAINS the single-controller exclusion and every unresolved effect (containment never releases production ownership and never cancels or "tidies" anything; it does not reverse an effect already admitted
//     by a remote — that is reconciled, never assumed undone),
//   * is reported truthfully (status() -> health projection) and recorded once per engagement, ATOMICALLY with the durable state (one transaction).
// FAIL CLOSED (review SEC-01 / TRU-4): ONLY a positively established ABSENT switch (lstat -> ENOENT) inside a VALID INITIALIZED directory is "clear". Engaged: the switch present in any form (file, directory, link);
// a malformed / relative / NUL-bearing / unconfigured path; a missing, non-directory, linked (junction / symlink) or uninitialized directory; a corrupt marker; ANY other filesystem error.
// Releasing it is the removal of the file by its owner — the controller can neither create nor remove it in the live design (a test fixture here can, to exercise both directions).
// Linearization: a check is a statement about ONE instant. Another OS process can engage the switch right after it; the transport-boundary check is therefore the admission linearization point for NEW dispatch, and
// a request admitted before it is an accepted external request that is reconciled. Independent enforcement needs the broker to read the switch itself (effect-gate.mjs brokerGuardedAdapter; live broker = B-INFRA).
import { lstatSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'

export const CONTAINMENT_MARKER = '.dh3-containment-initialized'
const MARKER_SCHEMA = 'patelrep.developer-harness-v3.containment-directory'
import { CONTAINMENT_BRAND as BRAND } from '../effects/brands.mjs'
import { enqueueOutbox } from '../ledger/intents.mjs'

/** Static configuration check (no filesystem access). @returns {string|null} the problem code */
export function containmentPathProblem(file) {
  if (typeof file !== 'string' || file.length === 0 || file.length > 400) return 'CONTAINMENT.NOT_CONFIGURED'
  if (file.includes('\0') || !path.isAbsolute(file) || file.split(/[\\/]+/).some((s) => s === '..' || s === '.') || path.resolve(file) !== path.normalize(file) || /[*?"<>|]/.test(file.slice(process.platform === 'win32' ? 2 : 0))) return 'CONTAINMENT.PATH_INVALID'
  return null
}

/**
 * D3.9-R2 (N-9): the INTENDED containment identity — the canonical directory LOCATION, the ledger it contains and the owner-switch AUTHORITY (an opaque fingerprint of who administers the switch). Live: the pinned value
 * comes from the protected configuration (P12 `containment_identity`, inert); the ACL and the independent owner-switch custody that make it real stay B-INFRA (not provisioned here).
 */
export const containmentLocation = (dir) => { const r = path.resolve(String(dir)); return process.platform === 'win32' ? r.toLowerCase().replace(/\//g, '\\') : r }
export function containmentIdentity(dir, { ledgerIdentity, authority }) {
  if (typeof ledgerIdentity !== 'string' || !ledgerIdentity || typeof authority !== 'string' || !/^[0-9a-f]{64}$/.test(authority)) throw Object.assign(new Error('CONTAINMENT.IDENTITY_INVALID'), { code: 'CONTAINMENT.IDENTITY_INVALID' })
  return Object.freeze({ location: containmentLocation(dir), ledger_identity: ledgerIdentity, authority })
}
const sameIdentity = (a, b) => !!a && !!b && a.location === b.location && a.ledger_identity === b.ledger_identity && a.authority === b.authority

export class EmergencyContainment {
  #last = null; #checkedAt = null
  /** `expected` (D3.9-R2 N-9) = containmentIdentity(...) of the INTENDED directory: the marker must name exactly it AND the directory must really be there (a copied / relocated / foreign directory is engaged). */
  constructor({ file, ledger = null, now = () => Date.now(), expected = null }) { this.file = file; this.L = ledger; this.now = now; this.expected = expected ? Object.freeze({ ...expected }) : null; this.configProblem = containmentPathProblem(file); BRAND.add(this) }
  /** D3.9-R2 (N-9): true only when this switch is bound to an intended identity (every LIVE write port requires it). */
  get identityBound() { return this.expected !== null }
  /** Explicit trusted initialization of a containment directory (live: by the owner / administrator at provisioning). Refuses an existing marker. `identity` (N-9): the intended identity recorded in the marker. */
  static initialize(dir, identity = null) {
    if (containmentPathProblem(path.join(String(dir), 'x'))) throw Object.assign(new Error('CONTAINMENT.PATH_INVALID'), { code: 'CONTAINMENT.PATH_INVALID' })
    if (identity !== null && identity.location !== containmentLocation(dir)) throw Object.assign(new Error('CONTAINMENT.IDENTITY_INVALID'), { code: 'CONTAINMENT.IDENTITY_INVALID' })
    writeFileSync(path.join(dir, CONTAINMENT_MARKER), JSON.stringify({ schema: MARKER_SCHEMA, version: 1, ...(identity ? { identity } : {}) }), { flag: 'wx' })
  }
  /** @returns {{engaged:boolean, reason?:string, since?:number|null, unreadable?:boolean}} */
  engaged() {
    if (this.configProblem) return { engaged: true, reason: this.configProblem, since: null, unreadable: true }
    try {
      const dir = path.dirname(this.file)
      let d; try { d = lstatSync(dir) } catch { return { engaged: true, reason: 'CONTAINMENT.DIRECTORY_UNAVAILABLE', since: null, unreadable: true } }
      if (!d.isDirectory() || d.isSymbolicLink()) return { engaged: true, reason: 'CONTAINMENT.DIRECTORY_INVALID', since: null, unreadable: true }
      let m; try { const ms = lstatSync(path.join(dir, CONTAINMENT_MARKER)); if (!ms.isFile()) throw new Error('x'); m = JSON.parse(readFileSync(path.join(dir, CONTAINMENT_MARKER), 'utf8')) } catch { return { engaged: true, reason: 'CONTAINMENT.NOT_INITIALIZED', since: null, unreadable: true } }
      if (m?.schema !== MARKER_SCHEMA || m.version !== 1) return { engaged: true, reason: 'CONTAINMENT.NOT_INITIALIZED', since: null, unreadable: true }
      if (this.expected && (!sameIdentity(m.identity, this.expected) || containmentLocation(dir) !== this.expected.location)) return { engaged: true, reason: 'CONTAINMENT.IDENTITY_MISMATCH', since: null, unreadable: true } // D3.9-R2 (N-9)
      try { lstatSync(this.file) } catch (e) { return e?.code === 'ENOENT' ? { engaged: false } : { engaged: true, reason: 'CONTAINMENT.SWITCH_UNREADABLE', since: null, unreadable: true } } // ONLY a positive absence is clear
      let reason = 'CONTAINMENT.SWITCH_PRESENT'; let since = null; let raw
      try { raw = readFileSync(this.file, 'utf8') } catch { return { engaged: true, reason: 'CONTAINMENT.SWITCH_UNREADABLE', unreadable: true, since: null } } // present but unreadable (a directory, a permission): engaged
      try { const j = JSON.parse(raw); if (typeof j?.reason === 'string') reason = j.reason.replace(/[^ -~]/g, '?').slice(0, 120); if (Number.isSafeInteger(j?.at)) since = j.at } catch { /* present but not JSON: still engaged */ }
      return { engaged: true, reason, since }
    } catch { return { engaged: true, reason: 'CONTAINMENT.SWITCH_UNREADABLE', unreadable: true, since: null } }
  }
  /** The synchronous check used at the transport boundary (no await between the check and the call). */
  guard() { const e = this.engaged(); return e.engaged ? { ok: false, code: 'CONTAINMENT.ENGAGED', reason: e.reason } : { ok: true } }
  /** The tick gate. Records an engagement / release ONCE each, atomically (state + history in one transaction). A failure to record is itself a refusal. */
  async ensure() {
    const e = this.engaged()
    // D3.9-R2 (Low): the write transaction (BEGIN IMMEDIATE) is taken only when a transition must be recorded — an unchanged state is a read; the decision is re-checked under the lock
    let was = null; let readable = true; if (this.L) { try { was = this.L.meta('containment_state') } catch { readable = false } }
    if (this.L && (!readable || (e.engaged && was !== 'engaged') || (!e.engaged && was === 'engaged'))) {
      try {
        this.L.tx(() => {
          const was = this.L.meta('containment_state')
          if (e.engaged && was !== 'engaged') { this.L.setMeta('containment_state', 'engaged'); this.L.recordRecovery(null, 'containment_engaged', { reason: e.reason, since: e.since }); const n = this.L.db.prepare("SELECT COUNT(*) n FROM recovery_history WHERE kind='containment_engaged' AND task_id IS NULL").get().n; enqueueOutbox(this.L, { taskId: null, kind: 'delivery_status', dedupeKey: `containment_engaged:${n}`, payload: { milestone: 'containment_engaged', reason: e.reason, simulated: true } }) } // the engagement, its history and its owner notification in ONE transaction (D3.9-R A7)
          else if (!e.engaged && was === 'engaged') { this.L.setMeta('containment_state', 'released'); this.L.recordRecovery(null, 'containment_released', { provenance: 'switch_absent_in_initialized_directory' }) }
        })
      } catch (x) { this.#last = { engaged: true, reason: 'CONTAINMENT.STATE_UNRECORDED', since: null }; return { ok: false, code: 'CONTAINMENT.STATE_UNRECORDED', detail: String(x?.code ?? 'ERROR').slice(0, 60) } }
    }
    this.#last = e; this.#checkedAt = this.now(); return e.engaged ? { ok: false, code: 'CONTAINMENT.ENGAGED' } : { ok: true }
  }
  /** D3.9-R A7: when the last TICK check (ensure) completed — what the health observer reports as the check time (null until the first check). */
  lastCheckedAt() { return this.#checkedAt }
  /** Truthful status for the health projection: `unknown` until the first check has run (never a claimed "clear"). */
  status() { const e = this.#last; return e === null ? { state: 'unknown' } : e.engaged ? { state: 'engaged', reason: e.reason, since: e.since } : { state: 'clear' } }
}
/** Only an instance constructed by this module is a containment switch (a look-alike `{guard:()=>({ok:true})}` is not). */
export const isContainment = (c) => BRAND.has(c)

/** Compose tick gates: every member must pass, in order; the first refusal is returned. `guard()` composes the members' synchronous dispatch-boundary guards. */
export const composeGates = (...gates) => { const g = gates.filter(Boolean); return Object.freeze({ ensure: async () => { for (const x of g) { const r = await x.ensure(); if (!r.ok) return r } return { ok: true } }, guard: () => { for (const x of g) { const r = typeof x.guard === 'function' ? x.guard() : { ok: true }; if (!r.ok) return r } return { ok: true } }, members: g }) }
