// Developer Harness V3 (Gamma E-13 closeout) — the LIVE ENTRY of the READER service (the dh3-reader account; the counterpart of transports/supervisor/supervisor-service.mjs serveSupervisors). Fail closed, in order:
//   * the authority is a SIGNED-policy authority (orchestrator/live/policy-authority.mjs); accounts, pins and SIDs come from it, never from the caller;
//   * this process runs exactly the pinned runtime and closure (orchestrator/live/trusted-runtime.mjs validateRuntime against the policy's runtime pin);
//   * the reader is composed ONLY by transports/reader/reader-assembly.mjs (the account's own App key file, key handle and checkpoint store; every owner-input problem reported, nothing composed);
//   * its controller-facing service is served through the policy-pinned native pipe helper (transports/pipe-helper.mjs servePipe): only the policy's controller account is admitted, and the helper's own account
//     must be the reader's provisioned account. Every reader operation is a READ, so the service has no generation fence (account-service.mjs refuses any write without one).
// ONLY when the owner configures `acceptance` (C-19), the reader ALSO serves its separate acceptance surface (transports/acceptance-service.mjs) at `<handle>-acceptance`: its own read ports plus the
// acceptance-only reads (transports/reader/reader-acceptance.mjs). `observe_main` needs the reader's OWN DeliveryIssuer, created here from the owner's `issuerDeps` through reader-assembly `createIssuer` (pinned
// policy, this account's key); without them it is refused (READER.ISSUER_NOT_CONFIGURED), never answered unsigned. Configured but not servable = nothing is served. Not configured = no acceptance surface exists.
// Stated scope: this entry does not add the issuer's controller-facing channel (not needed by any E-13 scenario).
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { isPolicyAuthority } from '../../orchestrator/live/policy-authority.mjs'
import { validateRuntime } from '../../orchestrator/live/trusted-runtime.mjs'
import { serveAcceptance } from '../acceptance-service.mjs'
import { expiryGuard } from '../expiry-guard.mjs'
import { accountEndpoint } from '../ipc-client.mjs'
import { pipeClientVerifier, servePipe } from '../pipe-helper.mjs'
import { assembleReader } from './reader-assembly.mjs'
import { createReaderAcceptanceHandlers } from './reader-acceptance.mjs'

const V3_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const ROLE = 'delivery_verifier'

/**
 * @param {{authority:object, admission:{check:Function}, config:object, keyHandle:object, stateDir:string, fetchImpl?:Function, clock?:()=>number, launcher?:string|null, endpointFor?:(handle:string)=>string, issuerDeps?:object|null,
 *   acceptance?:{policy:object, storeFile:string, baseline:string}|null, notAfter?:number|null}} o  notAfter: the signed policy's expiry; from then on every operation of BOTH surfaces refuses (expiry-guard.mjs)
 * @returns {Promise<{ok:true, close:()=>Promise<void>, assembly:object, acceptance:object|null}|{ok:false, code:string, problems?:string[]}>}
 */
export async function serveReader({ authority, admission, config, keyHandle, stateDir, fetchImpl = globalThis.fetch, clock = Date.now, launcher = null, endpointFor = (handle) => accountEndpoint(handle), issuerDeps = null, acceptance = null, notAfter = null } = {}) {
  if (!isPolicyAuthority(authority)) return { ok: false, code: 'READER.AUTHORITY_NOT_POLICY' }
  const rt = validateRuntime({ pin: authority.runtimePin, root: V3_ROOT }); if (!rt.ok) return { ok: false, code: 'RUNTIME.NOT_VALIDATED', problems: rt.problems.slice(0, 20) }
  const r = authority.provisioning.roles[ROLE]; if (!r || r.account !== config?.account) return { ok: false, code: 'READER.ACCOUNT_NOT_PROVISIONED' } // the owner's reader account, as the signed policy provisions it
  const asm = assembleReader({ config, keyHandle, fetchImpl, stateDir, clientVerifier: pipeClientVerifier(authority), admission, clock, notAfter }); if (!asm.ok) return { ok: false, code: 'READER.ASSEMBLY_REFUSED', problems: asm.problems }
  let issuer = null
  if (issuerDeps !== null) { try { issuer = asm.createIssuer(issuerDeps) } catch (e) { return { ok: false, code: String(e?.code ?? 'READER.ISSUER_REFUSED') } } }
  const served = []
  const s = await servePipe({ authority, role: ROLE, endpoint: endpointFor(r.handle_id), onConnection: (c) => asm.service.handleConnection(c), launcher }); if (!s.ok) { issuer?.close?.(); return s }
  served.push({ close: async () => { await asm.service.close(); await s.close() } })
  let acc = null
  if (acceptance !== null) {
    const refused = Object.freeze({ handle: async () => ({ ok: false, code: 'READER.ISSUER_NOT_CONFIGURED' }) })
    let extra; try { extra = createReaderAcceptanceHandlers({ reader: asm, refresh: () => asm.refresh(), issuer: issuer ?? refused }) } catch (e) { for (const x of served) await x.close(); issuer?.close?.(); return { ok: false, code: String(e?.code ?? 'READER.ACCEPTANCE_NOT_CONFIGURED') } }
    const guard = (handlers) => expiryGuard({ fence: null, handlers, notAfter, clock }).handlers
    acc = await serveAcceptance({ authority, policy: acceptance?.policy, role: ROLE, handlers: guard(asm.handlers), extraHandlers: guard({ acceptance_reader: extra }).acceptance_reader, storeFile: acceptance?.storeFile, baseline: acceptance?.baseline, clock, launcher, endpointFor })
    if (!acc.ok) { for (const x of served) await x.close(); issuer?.close?.(); return acc }
    served.push(acc)
  }
  return Object.freeze({ ok: true, assembly: asm, acceptance: acc, close: async () => { for (const x of served) await x.close(); issuer?.close?.() } })
}
