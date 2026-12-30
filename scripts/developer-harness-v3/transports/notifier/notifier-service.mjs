// Developer Harness V3 (Gamma E-13 closeout) — the LIVE ENTRY of the OWNER NOTIFIER service (the dh3-notifier account; the counterpart of transports/supervisor/supervisor-service.mjs serveSupervisors). Fail closed:
//   * the authority is a SIGNED-policy authority (orchestrator/live/policy-authority.mjs); accounts, pins and the generation authority come from it, never from the caller;
//   * this process runs exactly the pinned runtime and closure (orchestrator/live/trusted-runtime.mjs validateRuntime against the policy's runtime pin);
//   * `send_notice` is a WRITE: the service has its OWN durable generation fence (orchestrator/exclusion/broker-fence-store.mjs), initialized beforehand in the account's own store and bound to the policy's
//     generation authority and the containment ledger identity; it admits every write before the handler runs (account-service.mjs);
//   * the handler is transports/notifier/telegram-notifier.mjs (the bot token is a FILE of this account, read per send; the owner chat id is this account's configuration, never a request field);
//   * the service is served through the policy-pinned native pipe helper (transports/pipe-helper.mjs servePipeAccountService): only the policy's controller account is admitted, and the helper's own account must be
//     the notifier's provisioned account.
// ONLY when the owner configures `acceptance` (C-19), the notifier ALSO serves its separate acceptance surface (transports/acceptance-service.mjs) at `<handle>-acceptance` (the ONE fixed acceptance notice to the
// enrolled chat: transports/acceptance-scope.mjs). Configured but not servable = nothing is served. Not configured = no acceptance surface exists.
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { DurableBrokerFence } from '../../orchestrator/exclusion/broker-fence-store.mjs'
import { isPolicyAuthority } from '../../orchestrator/live/policy-authority.mjs'
import { validateRuntime } from '../../orchestrator/live/trusted-runtime.mjs'
import { serveAcceptance } from '../acceptance-service.mjs'
import { servePipeAccountService } from '../pipe-helper.mjs'
import { createNotifierHandlers } from './telegram-notifier.mjs'

const V3_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const ROLE = 'notifier'

/**
 * @param {{authority:object, admission:{check:Function}, botTokenFile:string, chatId:number, fenceFile:string, fetchImpl?:Function, clock?:()=>number, launcher?:string|null, endpointFor?:Function,
 *   acceptance?:{policy:object, storeFile:string, baseline:string}|null}} o
 * @returns {Promise<{ok:true, close:()=>Promise<void>, handlers:object, acceptance:object|null}|{ok:false, code:string, problems?:string[]}>}
 */
export async function serveNotifier({ authority, admission, botTokenFile, chatId, fenceFile, fetchImpl = globalThis.fetch, clock = Date.now, launcher = null, endpointFor = undefined, acceptance = null } = {}) {
  if (!isPolicyAuthority(authority)) return { ok: false, code: 'NOTIFIER.AUTHORITY_NOT_POLICY' }
  const rt = validateRuntime({ pin: authority.runtimePin, root: V3_ROOT }); if (!rt.ok) return { ok: false, code: 'RUNTIME.NOT_VALIDATED', problems: rt.problems.slice(0, 20) }
  let fence; try { fence = new DurableBrokerFence(fenceFile, { authority: authority.generationAuthority, ledgerIdentity: authority.containment.ledger_identity }) } catch (e) { return { ok: false, code: String(e?.code ?? 'GENERATION.FENCE_INVALID') } }
  let handlers; try { handlers = createNotifierHandlers({ botTokenFile, chatId, fetchImpl }) } catch (e) { return { ok: false, code: String(e?.code ?? 'NOTIFIER.NOT_CONFIGURED') } }
  const served = []
  const s = await servePipeAccountService({ authority, role: ROLE, admission, handlers, fence, clock, launcher, ...(endpointFor ? { endpointFor } : {}) }); if (!s.ok) return s
  served.push(s)
  let acc = null
  if (acceptance !== null) {
    acc = await serveAcceptance({ authority, policy: acceptance?.policy, role: ROLE, handlers, storeFile: acceptance?.storeFile, baseline: acceptance?.baseline, clock, launcher, ...(endpointFor ? { endpointFor } : {}) })
    if (!acc.ok) { for (const x of served) await x.close(); return acc }
    served.push(acc)
  }
  return Object.freeze({ ok: true, handlers, acceptance: acc, close: async () => { for (const x of served) await x.close() } })
}
