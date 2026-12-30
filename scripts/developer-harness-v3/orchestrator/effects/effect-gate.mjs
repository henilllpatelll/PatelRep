// Developer Harness V3 (D3.9-R A1, review SEC-01 / TRU-4 / TRU-12) — the MANDATORY EFFECT GATE. Every effect-capable dispatch path (publication, PR create / update / ready, CI rerun, staging dispatch, merge,
// production release, production recovery) passes it:
//   1. at the TICK (ensure): containment recorded, restore seal verified with the reader, exclusion verified;
//   2. AFTER the asynchronous reauthorization (admit): nothing awaited since may still hold, so everything is checked again;
//   3. AT THE TRANSPORT (gatedCall): synchronously, in the same JavaScript turn as the adapter call — the ADMISSION LINEARIZATION POINT for new dispatch.
// Members (all mandatory — a missing one is a refusal, never an implicit success): the containment switch (a containment.mjs instance), the restore seal gate (a RestoreSealGate instance), the controller's exclusion
// (minted by trusted-exclusion.mjs; a fencing kind must carry its issuer-signed generation token, which is what the broker verifies). Action authorization is the evaluator's reauthorization (delivery/authorize.mjs),
// which every dispatch path runs before step 2.
// Doc 94 §7 test 5: a gate that is NOT simulated has a fourth member, the milestone activation source. The tick asks for the start milestone, every admission for the milestone of ITS action, so an activation record that
// ends between two checks is a proven non-dispatch, and an action above the ceiling is refused whatever a record says. A simulated gate reaches no remote and asks nothing.
// A refusal at step 2 or 3 is PROVEN not sent (the adapter was never invoked in this process): the intent returns to `intended` (intents.mjs revertUnsentDispatch) and nothing is recorded as sent.
// NOT claimed: that a local check is atomic against another OS PROCESS changing the switch or the generation after step 3 — a request admitted at step 3 is an ACCEPTED external request and is reconciled; containment
// never reverses an external effect. Independent enforcement at the remote needs the BROKER to check the switch and the generation itself (brokerGuardedAdapter below is that contract, fixture-only; the live broker
// is B-INFRA).
import { checkExclusion } from '../exclusion/trusted-exclusion.mjs'
import { isContainment } from '../containment/containment.mjs'
import { RestoreSealGate } from '../restore/restore-seal.mjs'
import { START_MILESTONE, milestoneState } from '../milestone-state.mjs'
import { classOf } from '../milestones.mjs'

import { ACTIVATION_SOURCE_BRAND, EFFECT_GATE_BRAND as GATES } from './brands.mjs'
/**
 * D3.9-R2 (N-5 / M4): "provably never sent" is decided by WHERE the error came from, never by its class. Anyone (an adapter, a transport) can construct an EffectRefused; only refuseBeforeTransport() — called by this
 * module's gatedCall and by the dispatch closures BEFORE they set their `invoked` flag — registers an error as a pre-transport refusal (`notSent: true`). A dispatch reverts an intent only when its own `invoked` flag
 * is still false AND the error is registered here; anything thrown once the adapter MAY have run is uncertain.
 */
export class EffectRefused extends Error { constructor(code) { super(code); this.code = code; this.notSent = false } }
const PRE_TRANSPORT = new WeakSet()
export const refuseBeforeTransport = (code) => { const e = new EffectRefused(code); e.notSent = true; PRE_TRANSPORT.add(e); return e }
export const isPreTransportRefusal = (e) => typeof e === 'object' && e !== null && PRE_TRANSPORT.has(e)

/**
 * @param {{containment:object, sealGate:RestoreSealGate, exclusion:()=>object, activation?:object, simulated?:boolean}} o  `exclusion` is a GETTER (the controller's current exclusion object); `activation` is mandatory unless simulated
 * @returns {Readonly<{simulated:boolean, activation:object|null, problems:string[], ensure:()=>Promise<{ok:boolean, code?:string}>, admit:(action:string)=>{ok:true, generation:object|null}|{ok:false, code:string}}>}
 */
export function createEffectGate({ containment = null, sealGate = null, exclusion = null, activation = null, simulated = false } = {}) {
  const problems = []
  if (!isContainment(containment)) problems.push('EFFECT_GATE.CONTAINMENT_NOT_CONFIGURED')
  if (!(sealGate instanceof RestoreSealGate)) problems.push('EFFECT_GATE.RESTORE_SEAL_NOT_CONFIGURED')
  if (typeof exclusion !== 'function') problems.push('EFFECT_GATE.EXCLUSION_NOT_CONFIGURED')
  const sim = simulated === true
  if (!sim && !(typeof activation === 'object' && ACTIVATION_SOURCE_BRAND.has(activation))) problems.push('EFFECT_GATE.ACTIVATION_NOT_CONFIGURED')
  const activeFor = (milestone) => {
    if (sim) return { ok: true }
    if (milestone === null) return { ok: false, code: 'EFFECT_GATE.ACTION_UNKNOWN' }
    let s; try { s = milestoneState(milestone, activation) } catch { s = null }
    return s?.active === true ? { ok: true } : { ok: false, code: s?.problems.includes('MILESTONE.ABOVE_CEILING') ? 'MILESTONE.ABOVE_CEILING' : 'ACTIVATION.NOT_ACTIVE' }
  }
  const exclusionNow = () => {
    let x; try { x = exclusion() } catch { return { ok: false, code: 'EFFECT_GATE.EXCLUSION_UNAVAILABLE' } }
    const c = checkExclusion(x, { simulated: sim, prefix: 'EFFECT_GATE' }); if (!c.ok) return c
    if (c.kind !== 'simulated' && !(x.generationToken && typeof x.generationToken === 'object')) return { ok: false, code: 'EFFECT_GATE.GENERATION_UNAUTHENTICATED' }
    return { ok: true, generation: c.kind === 'simulated' ? null : x.generationToken }
  }
  const gate = Object.freeze({
    simulated: sim,
    activation: sim ? null : activation, // the assembly compares it with its own source
    problems: Object.freeze(problems),
    async ensure() {
      if (problems.length) return { ok: false, code: problems[0] }
      const c = await containment.ensure(); if (!c.ok) return { ok: false, code: c.code }
      const m = activeFor(START_MILESTONE); if (!m.ok) return m // before the seal: nothing is asked of the reader while nothing is active
      const s = await sealGate.ensure(); if (!s.ok) return { ok: false, code: s.code }
      const x = exclusionNow(); return x.ok ? { ok: true } : { ok: false, code: x.code }
    },
    admit(action) {
      if (problems.length) return { ok: false, code: problems[0] }
      let c; try { c = containment.guard() } catch { c = { ok: false, code: 'CONTAINMENT.ENGAGED' } } if (!c?.ok) return { ok: false, code: c?.code ?? 'CONTAINMENT.ENGAGED' }
      const m = activeFor(classOf('action', action)); if (!m.ok) return m
      let s; try { s = sealGate.guard() } catch { s = { ok: false, code: 'RESTORE.SEAL_NOT_VERIFIED' } } if (!s?.ok) return { ok: false, code: s?.code ?? 'RESTORE.SEAL_NOT_VERIFIED' }
      return exclusionNow()
    },
  })
  GATES.add(gate); return gate
}
/** Only a gate built by createEffectGate counts (a look-alike `{admit:()=>({ok:true})}` is not a gate). */
export const isEffectGate = (g) => GATES.has(g)
/** @returns {{ok:true, generation:object|null}|{ok:false, code:string}} */
export const admitEffect = (gate, action) => (isEffectGate(gate) ? gate.admit(action) : { ok: false, code: 'EFFECT_GATE.NOT_CONFIGURED' })
/** THE TRANSPORT BOUNDARY: admit synchronously, then call — no await in between. A refusal throws EffectRefused (notSent: the adapter was never invoked). */
export function gatedCall(gate, action, call) { const a = admitEffect(gate, action); if (!a.ok) throw refuseBeforeTransport(a.code); return call(a) }
/** The tick: a missing gate blocks the tick (never an implicit pass). */
export const ensureEffectGate = async (gate) => (isEffectGate(gate) ? gate.ensure() : { ok: false, code: 'EFFECT_GATE.NOT_CONFIGURED' })

/**
 * The BROKER-SIDE contract (fixture): a broker in front of the real transport checks the containment switch ITSELF (its own EmergencyContainment instance on the owner-controlled file) and the generation token against
 * ITS OWN fence before forwarding anything. This is what makes containment and fencing meaningful against a controller that is wrong about its own state. Live broker accounts / installation: B-INFRA.
 */
export function brokerGuardedAdapter(adapter, { containment, fence }) {
  if (!isContainment(containment) || !fence || typeof fence.admit !== 'function') throw Object.assign(new Error('BROKER.NOT_CONFIGURED'), { code: 'BROKER.NOT_CONFIGURED' })
  return Object.freeze({ call: async (op, args, opts = {}) => {
    const c = containment.guard(); if (!c.ok) throw Object.assign(new Error('BROKER.CONTAINMENT_ENGAGED'), { code: 'BROKER.CONTAINMENT_ENGAGED', rejectedBeforeEffect: true })
    const a = fence.admit(opts.generation); if (!a.ok) throw Object.assign(new Error(a.code), { code: a.code, rejectedBeforeEffect: true })
    return adapter.call(op, args, opts)
  } })
}
