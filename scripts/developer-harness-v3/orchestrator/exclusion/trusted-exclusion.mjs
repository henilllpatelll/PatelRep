// Developer Harness V3 (D3.9-C, residuals R-56 / F-6 and R-61 / F-5) — the ONLY source of single-controller exclusion objects the merge and release controllers accept.
//
// Before D3.9 a controller accepted any object `{kind, verify}` from its configuration: `{kind:'os_lock', verify:()=>true}` passed start() outside simulation, and the merge controller checked no exclusion at
// all. Now an exclusion is valid only when it was MINTED here (a module-private registry: an object literal, a copy, a proxy or a frozen look-alike is never in it), and its `kind` is set by this module, not by
// the caller. Two kinds exist:
//   simulated  minted by mintSimulatedExclusion() for the labelled simulation harness only; accepted solely by a controller configured `simulated: true`; NOT OS-enforced.
//   os_lock    Gamma E-3 (AC-4, P12.2; G-CONTROLLER-EXCLUSION, doc 30 R-23): minted ONLY by armHeldExclusion() from a lock that acquirePolicyExclusionLock() obtained through the reviewed native exclusion helper
//              (native-helper-driver.mjs: share-mode-0 lock file whose handle lives in THIS process, the named kernel mutex, the predecessor proven gone) under the SIGNED POLICY's helper pin, held by the policy's
//              controller account, with a generation signed by the policy's generation authority. acquireOsExclusion() only RETURNS that exclusion while it still verifies (never acquires one): without the
//              owner-built, owner-pinned helper and a signed policy (C-5 / C-12 ceremony) nothing can mint an os_lock, so live start stays impossible. Nothing in this file fabricates one.
//   os_fixture minted by acquireFixtureExclusion() from a REAL kernel-lifetime lock (exclusion/kernel-lock.mjs) in a fixture name space, with a generation. It has the OS semantics (one holder, released by the kernel when
//              the holder dies) but is NOT account-bound and its name space is not the live one, so it is accepted ONLY by a simulated / fixture configuration and refused by every live path.
import path from 'node:path'
import { acquireKernelLock } from './kernel-lock.mjs'
import { assertCurrentGeneration } from './generation.mjs'
import { claimRegistrar } from './fencing-registry.mjs'
import { acquireNativeExclusion } from './native-helper-driver.mjs'
import { isPolicyAuthority, nativeHelperPin } from '../live/policy-authority.mjs'
const MINTED = new WeakMap() // exclusion object -> { kind }
const register = claimRegistrar() // D3.9-R A2: this module alone registers fencing credentials for the ledger write boundary
const POLICY_LOCKS = new WeakMap() // Gamma E-3: native lock object -> { authority } (only acquirePolicyExclusionLock adds to it)
let CURRENT = null // Gamma E-3: the os_lock exclusion THIS process holds (set only by armHeldExclusion; cleared on loss or disarm, never re-armed)
let LOST = false // Gamma E-3: sticky — once the held os_lock failed a check, this process reports it LOST until a NEW os_lock is armed (a restart)

/**
 * Gamma E-3 (AC-4, P12.2; G-CONTROLLER-EXCLUSION) — the controller's process-lifetime exclusion LOCK, from the reviewed native exclusion helper and the SIGNED POLICY only:
 *   * the helper runs only under the policy's `native_helpers.exclusion` pin (re-hashed before every spawn; the running image must report the pinned digest), never a caller-chosen pin;
 *   * the lock is the AC-8 controller lock (`<root>\controller\controller.lock`, canonical absolute);
 *   * the MEASURED holder (this process: pid, creation time, token-user SID) must run as the policy's CONTROLLER account — any other account is refused and the lock released at once;
 *   * the result is a LOCK, not an exclusion: armHeldExclusion() turns it into an `os_lock` only with the policy's generation issuer.
 * `restartReconciliationRequired` (an abandoned mutex or a predecessor proven gone) is carried to the exclusion: start-up reconciliation (recovery.mjs recoverOnStart) runs before any effect.
 * @param {{authority:object, lockPath:string, launcher?:string|null, timeoutMs?:number, now?:()=>number}} o
 * @returns {Promise<{ok:true, lock:{ok:true, held:()=>boolean, release:()=>Promise<void>, restartReconciliationRequired:boolean, policy_revision:string}}|{ok:false, code:string}>}
 */
export async function acquirePolicyExclusionLock({ authority, lockPath, launcher = null, timeoutMs = 10_000, now = Date.now } = {}) {
  if (!isPolicyAuthority(authority)) return { ok: false, code: 'EXCLUSION.AUTHORITY_NOT_POLICY' }
  if (typeof lockPath !== 'string' || path.basename(lockPath) !== 'controller.lock' || path.basename(path.dirname(lockPath)) !== 'controller') return { ok: false, code: 'EXCLUSION.LOCK_PATH_NOT_CONTROLLER_LOCK' }
  const n = await acquireNativeExclusion({ pin: nativeHelperPin(authority, 'exclusion'), lockPath, launcher, timeoutMs, now }); if (!n.ok) return n
  if (n.result?.holder?.sid !== authority.provisioning.controller_sid) { await n.release(); return { ok: false, code: 'EXCLUSION.HOLDER_NOT_POLICY_CONTROLLER' } }
  const lock = Object.freeze({ ok: true, held: () => n.held(), release: () => n.release(), restartReconciliationRequired: n.restartReconciliationRequired === true, policy_revision: authority.revision })
  POLICY_LOCKS.set(lock, Object.freeze({ authority })); return { ok: true, lock }
}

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
  // Gamma E-3: a native lock acquired under the signed policy mints the LIVE kind, and only with the policy's own generation authority (never a caller-chosen issuer)
  const pl = (lock !== null && typeof lock === 'object' && POLICY_LOCKS.get(lock)) || null
  if (pl && (issuer.authority?.key_id !== pl.authority.generationAuthority.key_id || issuer.authority?.public_key !== pl.authority.generationAuthority.public_key)) return { ok: false, code: 'EXCLUSION.GENERATION_ISSUER_NOT_POLICY' }
  let heldNow = false; try { heldNow = lock?.ok === true && lock.held() === true } catch { heldNow = false }
  if (!heldNow) return { ok: false, code: 'EXCLUSION.KERNEL_LOCK_NOT_HELD' }
  let token; let rec
  try { token = issuer.issue({ ledgerIdentity: L.meta('ledger_id'), holder, at: L.now() }); rec = L.appendGeneration(token, issuer.authority) } catch (e) { rec = { ok: false, code: String(e?.code ?? 'ERROR') } }
  if (!rec.ok) return { ok: false, code: `EXCLUSION.GENERATION_FAILED:${String(rec.code).slice(0, 40)}` }
  const generation = rec.generation
  const live = pl ? { policy_revision: pl.authority.revision, restartReconciliationRequired: lock.restartReconciliationRequired === true } : {}
  const x = Object.freeze({ kind: pl ? 'os_lock' : 'os_fixture', label: pl ? 'process-lifetime NATIVE exclusion under the signed policy (owner-pinned helper, controller account, policy generation authority)' : 'kernel-lifetime FIXTURE exclusion (one holder, released by the kernel on death; NOT account-bound; never live)', generation, generationToken: token, ...live, verify: () => lock.held() && assertCurrentGeneration(L, generation, issuer.authority).ok })
  if (pl) MINTED.set(x, Object.freeze({ kind: 'os_lock' })); else MINTED.set(x, Object.freeze({ kind: 'os_fixture' })); register(x, { ledgerIdentity: L.meta('ledger_id'), rowId: rec.row_id, digest: rec.digest, held: () => lock.held(), authority: issuer.authority }) // D3.9-R2 (N-4): the holder is displaced only by a generation THIS authority signed
  const armed = L.armFence(x); if (!armed.ok) return { ok: false, code: `EXCLUSION.ARM_FAILED:${armed.code}` }
  // D3.9-R A7 / D3.9-R2 (M10): the takeover's `exclusion_lost` announcement is written by Ledger.appendGeneration IN THE SAME TRANSACTION as the successor generation (atomic; nothing to do here)
  if (pl) { CURRENT = x; LOST = false }
  return { ok: true, exclusion: x, generation, disarm: () => { L.disarmFence(x); if (CURRENT === x) CURRENT = null } }
}

/**
 * The live OS-enforced exclusion of THIS process (Gamma E-3). It never ACQUIRES anything: it returns the os_lock that armHeldExclusion minted from a policy native lock, and only while it still verifies NOW
 * (helper alive, kernel handle held, this holder's generation still the newest). A lost exclusion is CONTINUOUSLY refused: it is forgotten at the first failed check and never comes back (a restart re-acquires).
 * @returns {{ok:true, exclusion:object}|{ok:false, code:'EXCLUSION.OS_LOCK_NOT_HELD'|'EXCLUSION.OS_LOCK_LOST'}}
 */
export function acquireOsExclusion() {
  if (LOST) return { ok: false, code: 'EXCLUSION.OS_LOCK_LOST' }
  if (CURRENT === null) return { ok: false, code: 'EXCLUSION.OS_LOCK_NOT_HELD' }
  let ok = false; try { ok = CURRENT.verify() === true } catch { ok = false }
  if (!ok) { CURRENT = null; LOST = true; return { ok: false, code: 'EXCLUSION.OS_LOCK_LOST' } }
  return { ok: true, exclusion: CURRENT }
}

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
