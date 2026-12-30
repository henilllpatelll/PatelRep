// Developer Harness V3 (Milestone 1 package 1, doc 94 D6) — MAY THIS ACCOUNT SERVICE SERVE THIS OPERATION NOW? Every account asks for itself, with its own verified policy, its own copy of the owner's activation record and
// its own order state: a controller that says "active" proves nothing here. transports/account-service.mjs asks before the generation fence of every request, and again while a handler runs.
//   * an operation above the milestone ceiling of this code is refused without reading anything;
//   * otherwise the milestone of the operation, and every milestone below it, must be active (orchestrator/milestone-state.mjs) under a current record. No port of a service carries a capability gate of its own (a test
//     compares), so the milestone is the whole question;
//   * there is NO exception for stop operations: an ended record also aborts what is running, so nothing should be left that needs one.
import { openServiceActivationStore } from '../lib/activation-store.mjs'
import { ACTIVATION_SOURCE_BRAND } from '../orchestrator/effects/brands.mjs'
import { createActivationSource } from '../orchestrator/live/activation-record.mjs'
import { milestoneActive } from '../orchestrator/milestone-state.mjs'
import { ceilingAllows, classOf, milestonesUpTo } from '../orchestrator/milestones.mjs'

/**
 * @param {object} source  the account's own activation source (orchestrator/live/activation-record.mjs) over lib/activation-store.mjs openServiceActivationStore
 * @returns {{check:(port:string, op:string)=>Promise<string|null>}} null = serve it, otherwise the refusal code; it never throws
 */
export function serviceAdmission(source) {
  if (typeof source !== 'object' || source === null || !ACTIVATION_SOURCE_BRAND.has(source)) throw Object.assign(new Error('SERVICE.ACTIVATION_SOURCE_NOT_TRUSTED'), { code: 'SERVICE.ACTIVATION_SOURCE_NOT_TRUSTED' })
  return Object.freeze({
    async check(port, op) {
      try {
        if (!ceilingAllows('port', port, op)) return 'MILESTONE.ABOVE_CEILING'
        const milestone = classOf('port', port, op); for (const m of milestonesUpTo(milestone)) await source.refresh(m)
        return milestoneActive(milestone, source) === true ? null : 'ACTIVATION.NOT_ACTIVE'
      } catch { return 'ACTIVATION.UNAVAILABLE' }
    },
  })
}

/**
 * The admission of a live entry (service-entry.mjs, reader/reader-entry.mjs): the installed record, judged under the policy this account just verified, with this account's own order state (`P.activationState`, made at the
 * first accepted record). A service starts without a record and refuses every operation until the owner installs one; what cannot be built at all refuses the start.
 * @returns {{ok:true, admission:object}|{ok:false, code:string}}
 */
export function openAdmission({ loaded, authority, trustRoot, P }) {
  try {
    const s = createActivationSource({ policy: loaded.policy, authority, trustRoot, store: openServiceActivationStore({ stateFile: P.activationState }) })
    return s.ok ? { ok: true, admission: serviceAdmission(s.source) } : { ok: false, code: `SERVICE.ACTIVATION_REFUSED:${s.code}` }
  } catch (e) { return { ok: false, code: `SERVICE.ACTIVATION_REFUSED:${String(e?.code ?? 'UNEXPECTED')}` } }
}
