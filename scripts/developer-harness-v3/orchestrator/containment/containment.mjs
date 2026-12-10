// Developer Harness V3 (D3.9-E) — EMERGENCY CONTAINMENT: a kill switch every controller reads at EVERY tick and at the dispatch boundary. SIMULATED / fixture-tested; no daemon is installed.
// The switch is a FILE the OWNER (an administrator) creates and the controller account can only read (live ACL, doc 63 §10); engaging it:
//   * stops every new piece of work (all three controller ticks return `blocked: CONTAINMENT.ENGAGED`) and every effect at the dispatch boundary (ReleaseEffects `guard`),
//   * RETAINS the single-controller exclusion and every unresolved effect (containment never releases production ownership and never cancels or "tidies" anything),
//   * is reported truthfully (status() -> the dashboard / health projection) and recorded once per engagement in the append-only history.
// FAIL CLOSED: the file existing in ANY readable or unreadable form engages it; a read error other than "does not exist" engages it; a missing directory is NOT an engagement (the switch simply is not set).
// Releasing it is the removal of the file by its owner — the controller can neither create nor remove it in the live design (a test fixture here can, to exercise both directions).
import { existsSync, readFileSync } from 'node:fs'

export class EmergencyContainment {
  #last = null
  constructor({ file, ledger = null, now = () => Date.now() }) { Object.assign(this, { file, L: ledger, now }) }
  /** @returns {{engaged:boolean, reason?:string, since?:number|null, unreadable?:boolean}} */
  engaged() {
    try {
      if (!existsSync(this.file)) return { engaged: false }
      let reason = 'CONTAINMENT.SWITCH_PRESENT'; let since = null; let raw
      try { raw = readFileSync(this.file, 'utf8') } catch { return { engaged: true, reason: 'CONTAINMENT.SWITCH_UNREADABLE', unreadable: true, since: null } } // present but unreadable (a directory, a permission): engaged
      try { const j = JSON.parse(raw); if (typeof j?.reason === 'string') reason = j.reason.replace(/[^ -~]/g, '?').slice(0, 120); if (Number.isSafeInteger(j?.at)) since = j.at } catch { /* present but not JSON: still engaged */ }
      return { engaged: true, reason, since }
    } catch { return { engaged: true, reason: 'CONTAINMENT.SWITCH_UNREADABLE', unreadable: true, since: null } }
  }
  /** The synchronous check used at the DISPATCH boundary (no await between the check and the call). */
  guard() { const e = this.engaged(); return e.engaged ? { ok: false, code: 'CONTAINMENT.ENGAGED' } : { ok: true } }
  /** The tick gate (same shape as RestoreSealGate.ensure). Records an engagement / release ONCE each. */
  async ensure() {
    const e = this.engaged()
    if (this.L) {
      const was = this.L.meta('containment_state')
      if (e.engaged && was !== 'engaged') { this.L.setMeta('containment_state', 'engaged'); this.L.recordRecovery(null, 'containment_engaged', { reason: e.reason, since: e.since }) }
      else if (!e.engaged && was === 'engaged') { this.L.setMeta('containment_state', 'released'); this.L.recordRecovery(null, 'containment_released', {}) }
    }
    this.#last = e; return e.engaged ? { ok: false, code: 'CONTAINMENT.ENGAGED' } : { ok: true }
  }
  /** Truthful status for the health projection: `unknown` until the first check has run (never a claimed "clear"). */
  status() { const e = this.#last; return e === null ? { state: 'unknown' } : e.engaged ? { state: 'engaged', reason: e.reason, since: e.since } : { state: 'clear' } }
}

/** Compose tick gates: every member must pass, in order; the first refusal is returned. `guard()` composes the members' synchronous dispatch-boundary guards. */
export const composeGates = (...gates) => { const g = gates.filter(Boolean); return Object.freeze({ ensure: async () => { for (const x of g) { const r = await x.ensure(); if (!r.ok) return r } return { ok: true } }, guard: () => { for (const x of g) { const r = typeof x.guard === 'function' ? x.guard() : { ok: true }; if (!r.ok) return r } return { ok: true } }, members: g }) }
