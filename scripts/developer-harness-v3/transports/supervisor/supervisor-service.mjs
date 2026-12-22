// Developer Harness V3 (Gamma E-6, AC-6) — the LIVE ENTRY of the worker and review supervisor services (one process in the dh3-worker account, two endpoints). Fail closed, in this order:
//   * the authority is a SIGNED-policy authority (orchestrator/live/policy-authority.mjs); accounts, pins and the generation authority come from it, never from the caller;
//   * this process runs exactly the pinned runtime and closure (orchestrator/live/trusted-runtime.mjs validateRuntime against the policy's runtime pin);
//   * each service has its OWN durable generation fence (orchestrator/exclusion/broker-fence-store.mjs), initialized beforehand in the account's own store and bound to the policy's generation authority and
//     the containment ledger identity: every write is admitted by it before a handler runs (account-service.mjs);
//   * each service is served through the policy-pinned native pipe helper (transports/pipe-helper.mjs servePipeAccountService): only the policy's controller account is admitted, and the helper's own account
//     must be the role's provisioned account.
// The handlers are transports/supervisor/supervisor-handlers.mjs over a backend (transports/supervisor/vm-backend.mjs for the real VM).
// Gamma E-13: ONLY when the owner configures `acceptance` (C-19), the worker_supervisor ALSO serves its separate acceptance surface (transports/acceptance-service.mjs) at `<handle>-acceptance`: the same handlers,
// admitting only the provisioned acceptance principal under an owner-signed grant, every worker write guarded by the worker's own state (hostsOnly: nothing but acceptance tasks). Configured but not servable =
// nothing is served (fail closed). Not configured = no acceptance surface exists.
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { DurableBrokerFence } from '../../orchestrator/exclusion/broker-fence-store.mjs'
import { isPolicyAuthority } from '../../orchestrator/live/policy-authority.mjs'
import { validateRuntime } from '../../orchestrator/live/trusted-runtime.mjs'
import { isAcceptanceTask } from '../acceptance-scope.mjs'
import { serveAcceptance } from '../acceptance-service.mjs'
import { servePipeAccountService } from '../pipe-helper.mjs'
import { createSupervisorHandlers } from './supervisor-handlers.mjs'
import { WorkerCustody } from './worker-custody.mjs'

const V3_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
export const SUPERVISOR_ROLES = Object.freeze(['worker_supervisor', 'review_supervisor'])

/**
 * Policy EXPIRY, enforced here and not by clock arithmetic (account-service.mjs refuses only when clock() > the request's own deadline_at, and a frame may carry deadline_at = MAX_SAFE_INTEGER): once clock() >= notAfter
 *   * a WRITE is refused BEFORE the generation fence admits it (the fence wrapper answers {ok:false, code:'SERVICE.EXPIRED'}, which account-service turns into a certain refusal; nothing is raised or stored);
 *   * every handler (reads too) throws a certain refusal `SERVICE.EXPIRED` before it runs;
 *   * a handler already running gets an AbortSignal that fires at notAfter (bounded by 2^31-1 ms, the setTimeout limit) and its answer, if it still returns one, is replaced by that refusal.
 * @returns {{fence:object, handlers:object}} the wrapped pair; with notAfter === null both are returned unchanged
 */
export function expiryGuard({ fence, handlers, notAfter, clock = Date.now }) {
  if (notAfter === null || notAfter === undefined) return { fence, handlers }
  const expired = () => clock() >= notAfter
  const refuse = () => Object.assign(new Error('SERVICE.EXPIRED'), { code: 'SERVICE.EXPIRED', certain: true })
  const wrapFence = fence ? { admit: (token) => (expired() ? { ok: false, code: 'SERVICE.EXPIRED' } : fence.admit(token)) } : fence // the acceptance surface has no fence
  const wrapped = {}
  for (const [port, ops] of Object.entries(handlers)) {
    wrapped[port] = {}
    for (const [op, h] of Object.entries(ops)) {
      wrapped[port][op] = async (args, ctx = {}) => {
        if (expired()) throw refuse()
        const ac = new AbortController(); const upstream = ctx.signal
        if (upstream?.aborted) ac.abort(); else upstream?.addEventListener('abort', () => ac.abort(), { once: true })
        // the timer may fire just before clock() reads notAfter: its firing IS the expiry (unless the delay was cut to the setTimeout limit)
        const left = Math.max(0, notAfter - clock()); let cut = false
        const timer = setTimeout(() => { cut = left <= 2 ** 31 - 1; ac.abort() }, Math.min(left, 2 ** 31 - 1)); timer.unref?.()
        try { const r = await h(args, { ...ctx, signal: ac.signal }); if (cut || expired()) throw refuse(); return r } finally { clearTimeout(timer) }
      }
    }
  }
  return { fence: wrapFence, handlers: wrapped }
}

/**
 * @param {{authority:object, backend:object, testPlan:object, fenceFiles:{worker_supervisor:string, review_supervisor:string}, clock?:()=>number, launcher?:string|null, endpointFor?:Function, config?:object,
 *   acceptance?:{policy:object, storeFile:string, baseline:string}|null}} o  acceptance: the owner's C-19 configuration (the signed policy object, this account's acceptance store, M*)
 * @returns {Promise<{ok:true, close:()=>Promise<void>, handlers:object, acceptance:object|null}|{ok:false, code:string, problems?:string[]}>}
 */
export async function serveSupervisors({ authority, backend, testPlan, fenceFiles, custodyFile, clock = Date.now, launcher = null, endpointFor = undefined, config = {}, acceptance = null, notAfter = null } = {}) {
  if (!isPolicyAuthority(authority)) return { ok: false, code: 'SUPERVISOR.AUTHORITY_NOT_POLICY' }
  const rt = validateRuntime({ pin: authority.runtimePin, root: V3_ROOT }); if (!rt.ok) return { ok: false, code: 'RUNTIME.NOT_VALIDATED', problems: rt.problems.slice(0, 20) }
  const fences = {}
  for (const role of SUPERVISOR_ROLES) {
    try { fences[role] = new DurableBrokerFence(fenceFiles?.[role], { authority: authority.generationAuthority, ledgerIdentity: authority.containment.ledger_identity }) } catch (e) { return { ok: false, code: String(e?.code ?? 'GENERATION.FENCE_INVALID') } }
  }
  // Gamma S8 (R1/C1): the worker account's OWN custody journal, initialized by the owner's provisioning (WorkerCustody.initialize); missing or corrupt = nothing is served
  let custody; try { custody = new WorkerCustody(custodyFile, { clock }) } catch (e) { return { ok: false, code: String(e?.code ?? 'CUSTODY.INVALID') } }
  let handlers; try { handlers = createSupervisorHandlers({ authority, backend, clock, testPlan, config, custody }) } catch (e) { return { ok: false, code: String(e?.code ?? 'SUPERVISOR.INVALID') } }
  const served = []
  for (const role of SUPERVISOR_ROLES) {
    const g = expiryGuard({ fence: fences[role], handlers: handlers[role], notAfter, clock })
    const s = await servePipeAccountService({ authority, role, handlers: g.handlers, fence: g.fence, clock, launcher, ...(endpointFor ? { endpointFor } : {}) })
    if (!s.ok) { for (const x of served) await x.close(); return s }
    served.push(s)
  }
  let acc = null
  if (acceptance !== null) {
    acc = await serveAcceptance({ authority, policy: acceptance?.policy, role: 'worker_supervisor', handlers: expiryGuard({ fence: null, handlers: handlers.worker_supervisor, notAfter, clock }).handlers, storeFile: acceptance?.storeFile, baseline: acceptance?.baseline, clock, launcher, ...(endpointFor ? { endpointFor } : {}),
      resourceGuard: () => handlers.acceptanceWindow(isAcceptanceTask) })
    if (!acc.ok) { for (const x of served) await x.close(); return acc }
    served.push(acc)
  }
  return Object.freeze({ ok: true, handlers, acceptance: acc, close: async () => { for (const x of served) await x.close() } })
}
