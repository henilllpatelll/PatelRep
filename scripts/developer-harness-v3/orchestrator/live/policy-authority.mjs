// Developer Harness V3 (Gamma E-3, AC-4) — LIVE AUTHORITY FROM THE SIGNED POLICY. Every live consumer takes its authority (generation, restore admission, revocation, runtime, worker, transports, native
// helpers, containment, accounts, issuer key ids, derived-task authority, reservation disposition) from ONE place: the `live_authority` of a policy that authority/contract.mjs loadSignedPolicy accepted under the
// out-of-band pinned owner root (chain entry P12r3). Constructor-selected authority is refused by the live entry points (live-launcher.mjs composeLive, live-assembly.mjs assembleLive, transports/registry.mjs,
// transports/reader/reader-assembly.mjs, ops/live-recovery-transport.mjs, recovery.mjs openLedgerForStart, release-controller.mjs).
//   * fail closed: an unsigned policy (POLICY.NOT_SIGNED), a policy without a live authority (POLICY.LIVE_AUTHORITY_MISSING) or one whose fields fail a CONSUMER's own validator (defence in depth: the protected
//     loader validated the shape, each consumer re-validates what it relies on) yields nothing;
//   * a policy of a real root that provisions a role, enables an action or turns on forward fixes above the milestone ceiling yields nothing (doc 94 D6, milestones.mjs policyCeilingProblems), whatever roles the consumer asks for;
//   * the result is frozen and branded: `isPolicyAuthority(a)` is true only for an object derived here, and `a.revision` names the signed policy it came from (consumers bind their outputs to it).
// Pure: no file, network or process module. Values are owner data; tests use synthetic roots only (tests/support/signed-policy.mjs).
import { isSignedPolicy } from '../../authority/contract.mjs'
import { containmentIdentity } from '../containment/containment.mjs'
import { policyCeilingProblems, portsWithinCeiling } from '../milestones.mjs'
import { revocationAuthorityFingerprint } from '../restore/witness.mjs'
import { LIVE_PORTS } from './adapter-ports.mjs'
import { provisioningProblems } from './custody.mjs'
import { SHARED_TRANSPORT_MODULES, transportPinProblem } from './reviewed-transports.mjs'
import { runtimePinProblem } from './trusted-runtime.mjs'
import { workerPinProblem } from './worker-admission.mjs'

const AUTHORITIES = new WeakSet()
// Review M4 (native helper launch check): the digest of every native helper pinned by a policy whose root is NOT a test root. verifyPinnedHelper (native-helper-driver.mjs) runs its INSTALL check on exactly the
// pins whose sha256 is in here. The mark is by VALUE (the digest), not by object identity: a pin copied or spread out of nativeHelperPin (`{ ...pin }`, structuredClone, JSON) keeps the mark, and so does the same
// helper binary pinned at another path, so dropping the mark by copying is not a way around the check. It only ever grows, only liveAuthorityFromPolicy adds to it, and no export removes from it.
// ASSUMPTIONS: (1) a policy accepted under the owner-installed root has a key id that does not start with `test-` (readInstalledTrustRoot refuses a test- key id) and a policy accepted under a synthetic test root has
// one that does (the test-root constructor accepts nothing else); (2) a digest the registry holds is a program a real policy pinned in THIS process; a hand-made pin for a DIFFERENT program is not
// marked (it is not a real-policy pin; the drivers still hash it, and no live consumer takes a pin from anywhere but nativeHelperPin). (3) The mark can only make a pin stricter, so a caller that forges one gains nothing.
const REAL_HELPER_DIGESTS = new Set()
/** Does a policy signed by the root `keyId` need its helpers installed? Only a `test-` root does not; anything else (including a missing or non-string id) does (fail closed). The same answer decides whether the milestone ceiling is enforced. */
export const rootRequiresInstalledHelpers = (keyId) => !(typeof keyId === 'string' && keyId.startsWith('test-'))
/** Is `pin` a helper pin that came from a real (non-test-root) policy in this process, so that it may run only from the owner-installed location? */
export const isInstallRequiredPin = (pin) => typeof pin === 'object' && pin !== null && typeof pin.sha256 === 'string' && REAL_HELPER_DIGESTS.has(pin.sha256)
/** the roles of the ports within the milestone ceiling (the same set live-assembly.mjs ASSEMBLY_ROLES derives) */
export const PORT_ROLES = Object.freeze([...new Set(portsWithinCeiling().map((id) => LIVE_PORTS[id].role))])
const deepFreeze = (o) => { if (o && typeof o === 'object' && !Object.isFrozen(o)) { Object.freeze(o); for (const x of Object.values(o)) deepFreeze(x) } return o }
const keyOf = (k) => ({ key_id: k.key_id, public_key: k.spki })

/**
 * @param {object} policy  a policy from loadSignedPolicy  @param {{roles?:string[], requireInstalledHelpers?:boolean, enforceCeiling?:boolean}} [o]  the roles the consumer needs provisioned (default: every role of a port within the ceiling);
 *   `requireInstalledHelpers: true` marks the helper pins install-required even under a test root (it can only tighten: the mark is otherwise decided by the signing root's key id, never by the caller);
 *   `enforceCeiling: true` refuses a policy above the milestone ceiling even under a test root (it too can only tighten: under every other root this is always refused)
 * @returns {{ok:true, authority:object}|{ok:false, problems:string[]}}
 */
export function liveAuthorityFromPolicy(policy, { roles = PORT_ROLES, requireInstalledHelpers = false, enforceCeiling = false } = {}) {
  if (!isSignedPolicy(policy)) return { ok: false, problems: ['POLICY.NOT_SIGNED'] }
  const la = policy.contract.live_authority
  if (!la || typeof la !== 'object') return { ok: false, problems: ['POLICY.LIVE_AUTHORITY_MISSING'] }
  const problems = []
  if (rootRequiresInstalledHelpers(policy.signed.key_id) || enforceCeiling === true) problems.push(...policyCeilingProblems(policy.contract)) // doc 94 D6: what the POLICY grants, never what the caller asks for; first, so a service names it
  const rp = runtimePinProblem(la.runtime); if (rp) problems.push(rp)
  const wp = workerPinProblem({ ...la.worker }); if (wp) problems.push(wp)
  for (const id of Object.keys(LIVE_PORTS)) { const pp = transportPinProblem(id, la.transports.ports[id] ? { ...la.transports.ports[id] } : undefined); if (pp) problems.push(pp) }
  for (const id of Object.keys(la.transports.ports)) if (!Object.hasOwn(LIVE_PORTS, id)) problems.push(`TRANSPORT.PIN_UNKNOWN_PORT:${id}`)
  if (Object.keys(la.transports.shared).sort().join() !== [...SHARED_TRANSPORT_MODULES].sort().join()) problems.push('TRANSPORT.SHARED_PINS_NOT_EXACT')
  const accounts = { controller_sid: la.accounts.controller_sid, roles: Object.fromEntries(Object.entries(la.accounts.roles).map(([r, x]) => [r, { ...x }])) }
  problems.push(...provisioningProblems(accounts, roles))
  let containment = null
  try { containment = containmentIdentity(la.containment.location, { ledgerIdentity: la.containment.ledger_identity, authority: la.containment.switch_authority }) } catch { problems.push('CONTAINMENT.IDENTITY_INVALID') }
  const revocationKeys = Object.fromEntries(la.revocation_authority.keys.map((k) => [k.key_id, { public_key: k.spki }]))
  const revocationAuthority = revocationAuthorityFingerprint(revocationKeys); if (!revocationAuthority) problems.push('REVOCATION.AUTHORITY_NOT_CONFIGURED')
  if (problems.length) return { ok: false, problems: [...new Set(problems)] }
  const authority = deepFreeze({
    revision: policy.revision, sequence: policy.signed.sequence, rootFingerprint: policy.signed.root_fingerprint, // P14: the fingerprint of the trust root that signed this policy (consumers record it in their durable state)
    generationAuthority: keyOf(la.generation_authority),
    restoreAuthorities: [keyOf(la.restore_admission_authority)],
    revocationKeys, revocationAuthority, // P12.1: the witness and the owner-decision chain must name exactly this fingerprint (witness.mjs policyBoundWitnessRead, decision.mjs)
    runtimePin: structuredClone(la.runtime), workerPin: { ...la.worker }, transportPins: { ports: structuredClone(la.transports.ports), shared: { ...la.transports.shared } },
    nativeHelpers: structuredClone(la.native_helpers), provisioning: accounts, containment: { ...containment }, issuerKeyIds: { ...la.issuer_keys },
    derivedTasks: { ...la.derived_tasks }, reservationDisposition: policy.contract.owner_actions?.release_reservation_disposition?.issuer === 'owner',
  })
  if (requireInstalledHelpers === true || rootRequiresInstalledHelpers(policy.signed.key_id)) for (const h of Object.values(la.native_helpers)) REAL_HELPER_DIGESTS.add(h.sha256)
  AUTHORITIES.add(authority)
  return { ok: true, authority }
}
/** Is `a` a live authority derived from a signed policy (by this module)? */
export const isPolicyAuthority = (a) => typeof a === 'object' && a !== null && AUTHORITIES.has(a)
/** The pin of one native helper ({path, sha256}: the shape native-helper-driver.mjs verifyPinnedHelper requires); null for anything but a policy authority and a known helper. */
export const nativeHelperPin = (a, which) => (isPolicyAuthority(a) && ['job', 'exclusion', 'pipe'].includes(which) ? Object.freeze({ ...a.nativeHelpers[which] }) : null)
/**
 * R-55 (G-DERIVED-TASK-AUTHORITY): the release controller's derived-task authority, from policy only. Forward fixes are authorized only when the owner enabled them with a depth and a per-incident bound of 1.
 * @returns {{forwardFix:{derivedTasks:boolean}, cfg:{maxDerivedTaskDepth:number, maxForwardFixesPerIncident:number}}|null}
 */
export function releaseAuthority(a) {
  if (!isPolicyAuthority(a)) return null
  const d = a.derivedTasks; const on = d.enabled === true && d.max_depth >= 1 && d.max_per_incident >= 1 && d.scope === 'root_original_exact'
  return Object.freeze({ forwardFix: Object.freeze({ derivedTasks: on }), cfg: Object.freeze({ maxDerivedTaskDepth: on ? d.max_depth : 0, maxForwardFixesPerIncident: on ? d.max_per_incident : 0 }) })
}
/** Are two restore-authority lists the same keys (order-insensitive)? */
export const sameAuthorities = (a, b) => Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((x) => b.some((y) => y?.key_id === x.key_id && y?.public_key === x.public_key))
