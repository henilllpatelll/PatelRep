// Developer Harness V3 (Gamma E-3, AC-4) — LIVE AUTHORITY FROM THE SIGNED POLICY. Every live consumer takes its authority (generation, restore admission, revocation, runtime, worker, transports, native
// helpers, containment, accounts, issuer key ids, derived-task authority, reservation disposition) from ONE place: the `live_authority` of a policy that authority/contract.mjs loadSignedPolicy accepted under the
// out-of-band pinned owner root (chain entry P12r3). Constructor-selected authority is refused by the live entry points (live-launcher.mjs composeLive, live-assembly.mjs assembleLive, transports/registry.mjs,
// transports/reader/reader-assembly.mjs, ops/live-recovery-transport.mjs, recovery.mjs openLedgerForStart, release-controller.mjs).
//   * fail closed: an unsigned policy (POLICY.NOT_SIGNED), a policy without a live authority (POLICY.LIVE_AUTHORITY_MISSING) or one whose fields fail a CONSUMER's own validator (defence in depth: the protected
//     loader validated the shape, each consumer re-validates what it relies on) yields nothing;
//   * the result is frozen and branded: `isPolicyAuthority(a)` is true only for an object derived here, and `a.revision` names the signed policy it came from (consumers bind their outputs to it).
// Pure: no file, network or process module. Values are owner data; tests use synthetic roots only (tests/support/signed-policy.mjs).
import { isSignedPolicy } from '../../authority/contract.mjs'
import { containmentIdentity } from '../containment/containment.mjs'
import { revocationAuthorityFingerprint } from '../restore/witness.mjs'
import { LIVE_PORTS } from './adapter-ports.mjs'
import { provisioningProblems } from './custody.mjs'
import { SHARED_TRANSPORT_MODULES, transportPinProblem } from './reviewed-transports.mjs'
import { runtimePinProblem } from './trusted-runtime.mjs'
import { workerPinProblem } from './worker-admission.mjs'

const AUTHORITIES = new WeakSet()
/** the roles the live port set uses (the same set live-assembly.mjs ASSEMBLY_ROLES derives) */
export const PORT_ROLES = Object.freeze([...new Set(Object.values(LIVE_PORTS).map((p) => p.role))])
const deepFreeze = (o) => { if (o && typeof o === 'object' && !Object.isFrozen(o)) { Object.freeze(o); for (const x of Object.values(o)) deepFreeze(x) } return o }
const keyOf = (k) => ({ key_id: k.key_id, public_key: k.spki })

/**
 * @param {object} policy  a policy from loadSignedPolicy  @param {{roles?:string[]}} [o]  the roles the consumer needs provisioned (default: every live port role)
 * @returns {{ok:true, authority:object}|{ok:false, problems:string[]}}
 */
export function liveAuthorityFromPolicy(policy, { roles = PORT_ROLES } = {}) {
  if (!isSignedPolicy(policy)) return { ok: false, problems: ['POLICY.NOT_SIGNED'] }
  const la = policy.contract.live_authority
  if (!la || typeof la !== 'object') return { ok: false, problems: ['POLICY.LIVE_AUTHORITY_MISSING'] }
  const problems = []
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
