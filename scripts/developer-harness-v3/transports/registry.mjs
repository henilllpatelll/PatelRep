// Developer Harness V3 (V3 activation WP-E1) — the REVIEWED-TRANSPORT REGISTRY: the only producer of transports the REAL assembly accepts (live-assembly.mjs REAL_ENV -> reviewed-transports.mjs
// reviewedTransportProblems). Fail closed, everything checked before anything is minted:
//   * owner pins `{ports: {portId: {module, sha256}}, shared: {path: sha256}}` (owner data; absent today, so every port stays LIVE.TRANSPORT_NOT_REVIEWED);
//   * the SHARED infrastructure (SHARED_TRANSPORT_MODULES) is digested from THIS registry's own tree — the code actually loaded — and must equal its pins;
//   * each port module is a regular file (no link) inside the module root, hashed, imported, then hashed again (a file changed during the load is refused); it must export the factory the table names;
//   * account ports get the reviewed IPC client of their provisioned account (endpoint from the provisioning handle, SID from the record, the owner's peer verifier); the two controller-local ports get their
//     factory over controller-local dependencies;
//   * the pure orchestrator/live/reviewed-transports.mjs re-hashes the bytes and brands each transport for its ONE port; that transport refuses any call without a real-port admission.
// Residuals (stated): the peer verifier and the controller start script that calls this registry must themselves be reviewed and inside the pinned runtime closure; a module swapped and restored between the two
// hashes cannot be distinguished from an unchanged one (the controller install directory's ACL, not this code, excludes other writers).
import { lstatSync, readFileSync, realpathSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { LIVE_PORTS } from '../orchestrator/live/adapter-ports.mjs'
import { provisioningProblems } from '../orchestrator/live/custody.mjs'
import { SHARED_TRANSPORT_MODULES, mintReviewedTransport, sha256Of, transportPinProblem } from '../orchestrator/live/reviewed-transports.mjs'
import { PORT_TRANSPORT_TABLE } from './port-table.mjs'
import { accountEndpoint, createIpcClient, isIpcClient } from './ipc-client.mjs'

export const V3_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const HEX = /^[0-9a-f]{64}$/
const plain = (x) => x !== null && typeof x === 'object' && !Array.isArray(x) && Object.getPrototypeOf(x) === Object.prototype
const notReviewed = () => Object.keys(LIVE_PORTS).map((id) => `LIVE.TRANSPORT_NOT_REVIEWED:${id}`)

/** Read a module file that must be a regular, unlinked file strictly inside `root`. @returns {{ok:true, abs:string, bytes:Buffer}|{ok:false, code:string}} */
function readModule(root, rel, tag) {
  const abs = path.resolve(root, rel)
  let st; try { st = lstatSync(abs) } catch { return { ok: false, code: `TRANSPORT.MODULE_MISSING:${tag}` } }
  if (!st.isFile() || st.isSymbolicLink() || st.nlink > 1) return { ok: false, code: `TRANSPORT.MODULE_NOT_REGULAR:${tag}` }
  let real; try { real = realpathSync.native(abs); const r = realpathSync.native(root); if (path.relative(r, real).startsWith('..') || path.isAbsolute(path.relative(r, real))) return { ok: false, code: `TRANSPORT.MODULE_OUTSIDE_ROOT:${tag}` } } catch { return { ok: false, code: `TRANSPORT.MODULE_MISSING:${tag}` } }
  return { ok: true, abs: real, bytes: readFileSync(real) }
}

/**
 * @param {{transportPins:object, provisioning:object, peerVerifier:{verify:Function}, moduleRoot?:string, ipcFactory?:Function, endpointFor?:(handleId:string)=>string, localDeps?:Record<string,object>}} o
 * @returns {Promise<{ok:true, transports:Record<string,Function>}|{ok:false, problems:string[]}>}
 */
export async function mintReviewedTransports({ transportPins, provisioning, peerVerifier, moduleRoot = V3_ROOT, ipcFactory = createIpcClient, endpointFor = (h) => accountEndpoint(h), localDeps = {} } = {}) {
  if (!plain(transportPins)) return { ok: false, problems: ['TRANSPORT.PINS_MISSING', ...notReviewed()] }
  const problems = []
  for (const k of Object.keys(transportPins)) if (k !== 'ports' && k !== 'shared') problems.push(`TRANSPORT.PINS_UNKNOWN_KEY:${String(k).slice(0, 30)}`)
  const ports = plain(transportPins.ports) ? transportPins.ports : {}; const shared = plain(transportPins.shared) ? transportPins.shared : {}
  // (1) the shared code actually loaded (this registry's own tree) equals its pins
  for (const rel of SHARED_TRANSPORT_MODULES) {
    if (!HEX.test(shared[rel] ?? '')) { problems.push(`TRANSPORT.SHARED_PIN_MISSING:${rel}`); continue }
    const m = readModule(V3_ROOT, rel, rel); if (!m.ok) { problems.push(m.code); continue }
    if (sha256Of(m.bytes) !== shared[rel]) problems.push(`TRANSPORT.SHARED_PIN_MISMATCH:${rel}`)
  }
  for (const rel of Object.keys(shared)) if (!SHARED_TRANSPORT_MODULES.includes(rel)) problems.push(`TRANSPORT.SHARED_PIN_UNKNOWN:${String(rel).slice(0, 60)}`)
  // (2) one well-formed pin per port, nothing else
  for (const id of Object.keys(ports)) if (!Object.hasOwn(LIVE_PORTS, id)) problems.push(`TRANSPORT.PIN_UNKNOWN_PORT:${String(id).slice(0, 40)}`)
  for (const id of Object.keys(LIVE_PORTS)) { if (!Object.hasOwn(ports, id)) { problems.push(`TRANSPORT.PIN_MISSING:${id}`); continue } const pp = transportPinProblem(id, ports[id]); if (pp) problems.push(pp) }
  // (3) the accounts and the peer verifier the account ports need
  const roles = [...new Set(Object.values(PORT_TRANSPORT_TABLE).filter((t) => t.kind === 'ipc').map((t) => t.role))]
  problems.push(...provisioningProblems(provisioning, roles))
  if (!peerVerifier || typeof peerVerifier.verify !== 'function') problems.push('TRANSPORT.PEER_VERIFIER_MISSING')
  for (const [id, t] of Object.entries(PORT_TRANSPORT_TABLE)) if (t.kind === 'local' && !plain(localDeps[id])) problems.push(`TRANSPORT.LOCAL_DEPS_MISSING:${id}`)
  if (problems.length) return { ok: false, problems: [...new Set([...problems, ...notReviewed()])] }

  // (4) build and mint, port by port; any failure refuses the whole set
  const transports = {}
  for (const [id, t] of Object.entries(PORT_TRANSPORT_TABLE)) {
    const pin = ports[id]; const m = readModule(moduleRoot, pin.module, id); if (!m.ok) { problems.push(m.code); continue }
    if (sha256Of(m.bytes) !== pin.sha256) { problems.push(`TRANSPORT.PIN_MISMATCH:${id}`); continue }
    let mod; try { mod = await import(`${pathToFileURL(m.abs).href}?sha256=${pin.sha256}`) } catch { problems.push(`TRANSPORT.MODULE_LOAD_FAILED:${id}`); continue }
    const again = readModule(moduleRoot, pin.module, id); if (!again.ok || sha256Of(again.bytes) !== pin.sha256) { problems.push(`TRANSPORT.MODULE_CHANGED_DURING_LOAD:${id}`); continue }
    const factory = t.export && typeof mod[t.export] === 'function' ? mod[t.export] : null; if (!factory) { problems.push(`TRANSPORT.MODULE_EXPORT_MISSING:${id}`); continue }
    let impl
    try {
      if (t.kind === 'ipc') {
        const r = provisioning.roles[t.role]
        const ipc = ipcFactory({ endpoint: endpointFor(r.handle_id), role: t.role, expectedSid: r.sid, peerVerifier })
        if (!isIpcClient(ipc)) { problems.push(`TRANSPORT.IPC_CLIENT_NOT_REVIEWED:${id}`); continue }
        impl = factory({ portId: id, ipc, timeoutMs: t.timeoutMs })
      } else impl = factory(localDeps[id])
    } catch (e) { problems.push(`TRANSPORT.BUILD_FAILED:${id}:${typeof e?.code === 'string' ? e.code.slice(0, 40) : 'ERROR'}`); continue }
    const r = mintReviewedTransport({ portId: id, pin, source: m.bytes, implementation: impl }); if (!r.ok) { problems.push(r.code); continue }
    transports[id] = r.transport
  }
  return problems.length ? { ok: false, problems: [...new Set(problems)] } : { ok: true, transports: Object.freeze(transports) }
}
