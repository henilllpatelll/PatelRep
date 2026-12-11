// Developer Harness V3 (D3.9-C, residuals R-56 / F-6 and R-61 / F-5) — the ONLY source of single-controller exclusion objects the merge and release controllers accept.
//
// Before D3.9 a controller accepted any object `{kind, verify}` from its configuration: `{kind:'os_lock', verify:()=>true}` passed start() outside simulation, and the merge controller checked no exclusion at
// all. Now an exclusion is valid only when it was MINTED here (a module-private registry: an object literal, a copy, a proxy or a frozen look-alike is never in it), and its `kind` is set by this module, not by
// the caller. Two kinds exist:
//   simulated  minted by mintSimulatedExclusion() for the labelled simulation harness only; accepted solely by a controller configured `simulated: true`; NOT OS-enforced.
//   os_lock    would be minted by acquireOsExclusion() from a kernel-lifetime exclusive handle with proof that the previous holder is gone (G-CONTROLLER-EXCLUSION, doc 30 R-23). No such reviewed mechanism exists
//              in this repository yet (Node has no portable kernel-lifetime exclusive handle; the D3.9-C host procedure in docs/developer-harness-v3/63 describes the required one), so acquireOsExclusion()
//              FAILS CLOSED and live start is impossible. Nothing in this file fabricates an os_lock.
//   os_fixture minted by acquireFixtureExclusion() from a REAL kernel-lifetime lock (exclusion/kernel-lock.mjs) in a fixture name space, with a generation. It has the OS semantics (one holder, released by the kernel when
//              the holder dies) but is NOT account-bound and its name space is not the live one, so it is accepted ONLY by a simulated / fixture configuration and refused by every live path.
import { acquireKernelLock } from './kernel-lock.mjs'
import { assertCurrentGeneration } from './generation.mjs'
import { claimRegistrar } from './fencing-registry.mjs'
const MINTED = new WeakMap() // exclusion object -> { kind }
const register = claimRegistrar() // D3.9-R A2: this module alone registers fencing credentials for the ledger write boundary

/** A SIMULATED exclusion for the labelled simulation harness (never OS-enforced). `verify` reports whether the simulated holder still holds it. */
export function mintSimulatedExclusion({ label = 'SIMULATED single-controller exclusion (NOT OS-enforced, R-32 / R-44 / R-56 remain)', held = () => true } = {}) {
  const x = Object.freeze({ kind: 'simulated', label, verify: () => held() === true })
  MINTED.set(x, Object.freeze({ kind: 'simulated' })); return x
}

/**
 * A kernel-backed FIXTURE exclusion: the kernel lock (one process at a time, freed on death) + a generation chosen and SIGNED by the independent issuer (generation.mjs GenerationIssuer; never a caller-chosen number),
 * appended to the ledger at the write lock. `verify()` is true only while the kernel handle is held AND this holder's generation is still the newest in the ledger (a takeover makes the old holder fail at once).
 * It ARMS the ledger handle's write boundary (Ledger.armFence); release() CLOSES that handle for good (TRU-1: losing the exclusion never returns the handle to unfenced writing).
 * `generationToken` is what a broker verifies (BrokerFence.admit) — the effect boundary passes the token, never the bare number.
 * @param {{holder?:string, platform?:string, issuer:{issue:Function, authority:object}}} o
 * @returns {Promise<{ok:true, exclusion:object, generation:number, release:()=>Promise<void>}|{ok:false, code:string}>}
 */
export async function acquireFixtureExclusion(L, name, { holder = `pid:${process.pid}`, platform, issuer = null } = {}) {
  if (!issuer || typeof issuer.issue !== 'function' || !issuer.authority) return { ok: false, code: 'EXCLUSION.GENERATION_ISSUER_REQUIRED' } // checked BEFORE the lock: nothing is acquired without an authority
  const lock = await acquireKernelLock(name, platform ? { platform } : {}); if (!lock.ok) return lock
  const a = armHeldExclusion(L, lock, { holder, issuer }); if (!a.ok) { await lock.release(); return a }
  return { ...a, release: async () => { L.disarmFence(a.exclusion); await lock.release() } }
}
/**
 * D3.9-R2 (M5, R-D38-8) — SYNCHRONOUS half of the fixture exclusion: with a kernel lock ALREADY HELD by the caller, obtain a NEW generation from the independent issuer (signed, strictly newer), append it at the write
 * lock and arm THIS handle. This is how an authorized maintenance path (restore, migration, start-up recovery) writes to a FENCED ledger before Ledger.open's migration: `Ledger.open(file, { authorize: (L) => … })`.
 * Never a bypass: the generation, the registry credential and the arm check are exactly acquireFixtureExclusion's. The caller releases the lock; `disarm()` closes the handle for good.
 * @returns {{ok:true, exclusion:object, generation:number, disarm:()=>void}|{ok:false, code:string}}
 */
export function armHeldExclusion(L, lock, { holder = `pid:${process.pid}`, issuer = null } = {}) {
  if (!issuer || typeof issuer.issue !== 'function' || !issuer.authority) return { ok: false, code: 'EXCLUSION.GENERATION_ISSUER_REQUIRED' }
  let heldNow = false; try { heldNow = lock?.ok === true && lock.held() === true } catch { heldNow = false }
  if (!heldNow) return { ok: false, code: 'EXCLUSION.KERNEL_LOCK_NOT_HELD' }
  let token; let rec
  try { token = issuer.issue({ ledgerIdentity: L.meta('ledger_id'), holder, at: L.now() }); rec = L.appendGeneration(token, issuer.authority) } catch (e) { rec = { ok: false, code: String(e?.code ?? 'ERROR') } }
  if (!rec.ok) return { ok: false, code: `EXCLUSION.GENERATION_FAILED:${String(rec.code).slice(0, 40)}` }
  const generation = rec.generation
  const x = Object.freeze({ kind: 'os_fixture', label: 'kernel-lifetime FIXTURE exclusion (one holder, released by the kernel on death; NOT account-bound; never live)', generation, generationToken: token, verify: () => lock.held() && assertCurrentGeneration(L, generation, issuer.authority).ok })
  MINTED.set(x, Object.freeze({ kind: 'os_fixture' })); register(x, { ledgerIdentity: L.meta('ledger_id'), rowId: rec.row_id, digest: rec.digest, held: () => lock.held(), authority: issuer.authority }) // D3.9-R2 (N-4): the holder is displaced only by a generation THIS authority signed
  const armed = L.armFence(x); if (!armed.ok) return { ok: false, code: `EXCLUSION.ARM_FAILED:${armed.code}` }
  // D3.9-R A7 / D3.9-R2 (M10): the takeover's `exclusion_lost` announcement is written by Ledger.appendGeneration IN THE SAME TRANSACTION as the successor generation (atomic; nothing to do here)
  return { ok: true, exclusion: x, generation, disarm: () => L.disarmFence(x) }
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

/**
 * D3.9 (health projection): a READ-ONLY description of an exclusion for the operations health report. It reads the module-private MINTED registry, so `kind` is what THIS module minted (never a self-declared label).
 * Nothing here acquires, releases or verifies anything beyond calling the exclusion's own verify(). A throwing / non-boolean verify() is reported as not held.
 * @returns {{configured:boolean, kind:'simulated'|'os_fixture'|'os_lock'|'untrusted'|'none', held:boolean|null, generation:number|null}}
 */
export function describeExclusion(x) {
  if (x === null || x === undefined) return { configured: false, kind: 'none', held: null, generation: null }
  let held = false; try { held = typeof x.verify === 'function' && x.verify() === true } catch { held = false }
  const m = MINTED.get(x); const generation = m && Number.isSafeInteger(x.generation) ? x.generation : null
  return { configured: true, kind: m ? m.kind : 'untrusted', held, generation }
}
