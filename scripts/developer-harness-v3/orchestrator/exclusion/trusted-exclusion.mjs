// Developer Harness V3 (D3.9-C, residuals R-56 / F-6 and R-61 / F-5) — the ONLY source of single-controller exclusion objects the merge and release controllers accept.
//
// Before D3.9 a controller accepted any object `{kind, verify}` from its configuration: `{kind:'os_lock', verify:()=>true}` passed start() outside simulation, and the merge controller checked no exclusion at
// all. Now an exclusion is valid only when it was MINTED here (a module-private registry: an object literal, a copy, a proxy or a frozen look-alike is never in it), and its `kind` is set by this module, not by
// the caller. Two kinds exist:
//   simulated  minted by mintSimulatedExclusion() for the labelled simulation harness only; accepted solely by a controller configured `simulated: true`; NOT OS-enforced.
//   os_lock    would be minted by acquireOsExclusion() from a kernel-lifetime exclusive handle with proof that the previous holder is gone (G-CONTROLLER-EXCLUSION, doc 30 R-23). No such reviewed mechanism exists
//              in this repository yet (Node has no portable kernel-lifetime exclusive handle; the D3.9-C host procedure in docs/developer-harness-v3/63 describes the required one), so acquireOsExclusion()
//              FAILS CLOSED and live start is impossible. Nothing in this file fabricates an os_lock.
const MINTED = new WeakMap() // exclusion object -> { kind }

/** A SIMULATED exclusion for the labelled simulation harness (never OS-enforced). `verify` reports whether the simulated holder still holds it. */
export function mintSimulatedExclusion({ label = 'SIMULATED single-controller exclusion (NOT OS-enforced, R-32 / R-44 / R-56 remain)', held = () => true } = {}) {
  const x = Object.freeze({ kind: 'simulated', label, verify: () => held() === true })
  MINTED.set(x, Object.freeze({ kind: 'simulated' })); return x
}

/** The live OS-enforced exclusion. FAIL CLOSED until a reviewed kernel-lifetime mechanism exists (G-CONTROLLER-EXCLUSION). @returns {{ok:false, code:string}} */
export function acquireOsExclusion() { return { ok: false, code: 'EXCLUSION.OS_LOCK_NOT_IMPLEMENTED' } }

/**
 * @param {unknown} x  the exclusion a controller was given  @param {{simulated:boolean, prefix?:string}} o
 * @returns {{ok:true, kind:string}|{ok:false, code:string}}  codes keep the established names: <prefix>.CONTROLLER_EXCLUSION_UNVERIFIED, <prefix>.SIMULATED_EXCLUSION_OUTSIDE_SIMULATION, plus <prefix>.EXCLUSION_NOT_TRUSTED
 */
export function checkExclusion(x, { simulated, prefix = 'CONTROLLER' }) {
  let verified = false; try { verified = !!x && typeof x.verify === 'function' && x.verify() === true } catch { verified = false }
  if (!verified) return { ok: false, code: `${prefix}.CONTROLLER_EXCLUSION_UNVERIFIED` }
  const m = MINTED.get(x)
  if (simulated !== true && m?.kind !== 'os_lock') return { ok: false, code: m || x.kind !== 'os_lock' ? `${prefix}.SIMULATED_EXCLUSION_OUTSIDE_SIMULATION` : `${prefix}.EXCLUSION_NOT_TRUSTED` }
  if (!m) return { ok: false, code: `${prefix}.EXCLUSION_NOT_TRUSTED` } // a self-declared object (any kind) is never an exclusion
  return { ok: true, kind: m.kind }
}
