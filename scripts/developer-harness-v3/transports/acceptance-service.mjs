// Developer Harness V3 (Gamma E-13) — the ACCEPTANCE SURFACE of an account service: a SEPARATE endpoint (`<handle>-acceptance`) of the same account process, served by the same reviewed native pipe helper, that
// answers ONLY the owner-run acceptance principal and ONLY under an owner-signed grant (transports/acceptance-scope.mjs). It never replaces or widens the controller-facing service (account-service.mjs): the
// helper of that service admits only the controller SID, this one only the acceptance SID, and neither verifier trusts the other's connections. One request per connection, deny by default:
//   * the peer is the acceptance principal the signed provisioning record names (measured by the helper; never the controller or a service account) and the SAME principal the grant names;
//   * the grant verifies against the owner root of trust this service's signed policy pins, for THIS service's role, policy revision, baseline, runtime closure and pin sets, inside its window;
//   * the call is the grant's next unused call (durably consumed BEFORE the handler runs: a replay, a skipped or reordered call, or a call after a crash is refused), with exactly the granted arguments, and
//     inside the gate's per-operation resource predicate;
//   * the handler is the service's OWN handler (the same code the controller's port reaches) or the reader's acceptance-only read; a worker write runs under ACCEPTANCE_GENERATION (0), below every production
//     generation (the production fence admits only signed generations >= 1), so it can never act on a production SESSION; the generation number grants nothing by itself: a worker WRITE additionally needs the
//     worker's own state to show it hosts only acceptance work (`resourceGuard`; absent = refused); no broker effect is reachable (acceptance-scope.mjs);
//   * the answer carries a receipt binding the grant, the call, the serving role / account / SID, the policy revision and a digest of the body; a body with secret-shaped material is never sent;
//   * the service keeps its OWN durable outcome of every consumed call (outcome, code, status, body and receipt digests) — the independently held service evidence an owner exports from this account and a
//     reviewer compares with the client's unsigned record (ops/acceptance/acceptance-evidence.mjs). A call consumed without a recorded outcome (crash) stays `unknown`: never answered, never re-run.
import { DatabaseSync } from 'node:sqlite'
import { digestOf } from '../lib/canonical.mjs'
import { secretMaterialProblems } from '../orchestrator/live/custody.mjs'
import { isPolicyAuthority } from '../orchestrator/live/policy-authority.mjs'
import { isSignedPolicy } from '../authority/contract.mjs'
import { ACCEPTANCE_FRAME_BYTES, ACCEPTANCE_GENERATION, ACCEPTANCE_ROLE, acceptanceScope, callDigest, verifyAcceptanceGrant } from './acceptance-scope.mjs'
import { FRAME_VERSION, FrameDecoder, encodeFrame, sanitizeCode } from './frame.mjs'
import { accountEndpoint } from './ipc-client.mjs'
import { clientIdentityOf, servePipe } from './pipe-helper.mjs'

export { ACCEPTANCE_FRAME_BYTES }
const MAX_RESPONSE = 4 * 1024 * 1024
const ID = /^[A-Za-z0-9._:-]{1,64}$/
const plain = (x) => x !== null && typeof x === 'object' && !Array.isArray(x) && Object.getPrototypeOf(x) === Object.prototype
const fail = (code) => Object.assign(new Error(code), { code })

const ROWS = 'SELECT grant_id, call_index, call_digest, grant_digest, consumed_at, outcome, code, status, body_digest, receipt_digest, finished_at FROM acceptance_calls'
const evidenceRow = (r) => ({ ...r, outcome: r.outcome ?? 'unknown' })
/** The durable record of consumed grant calls and their outcomes (this service's own store; one row per (grant, call), written BEFORE the call runs, its outcome after). */
export class AcceptanceCallStore {
  constructor(file) {
    this.db = new DatabaseSync(file)
    try {
      this.db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; CREATE TABLE IF NOT EXISTS acceptance_calls (grant_id TEXT NOT NULL, call_index INTEGER NOT NULL, call_digest TEXT NOT NULL, grant_digest TEXT NOT NULL, consumed_at INTEGER NOT NULL, outcome TEXT, code TEXT, status INTEGER, body_digest TEXT, receipt_digest TEXT, finished_at INTEGER, PRIMARY KEY (grant_id, call_index)) STRICT')
    } catch (e) { this.db.close(); throw e } // an open handle would keep the file, and with it the folder of a failed init, on Windows
  }
  /** @returns {null|string} null = consumed now; otherwise the refusal */
  consume({ grantId, grantDigest, index, digest, at }) {
    try {
      this.db.exec('BEGIN IMMEDIATE') // inside the try: a store that cannot even begin refuses with a fixed code (nothing runs)
      const rows = this.db.prepare('SELECT call_index, grant_digest FROM acceptance_calls WHERE grant_id=? ORDER BY call_index').all(grantId)
      if (rows.some((r) => r.grant_digest !== grantDigest)) { this.db.exec('ROLLBACK'); return 'ACCEPTANCE.GRANT_ID_REUSED' }
      if (rows.some((r) => r.call_index === index)) { this.db.exec('ROLLBACK'); return 'ACCEPTANCE.CALL_REPLAYED' }
      if (index !== rows.length) { this.db.exec('ROLLBACK'); return 'ACCEPTANCE.CALL_OUT_OF_ORDER' }
      this.db.prepare('INSERT INTO acceptance_calls(grant_id,call_index,call_digest,grant_digest,consumed_at) VALUES (?,?,?,?,?)').run(grantId, index, digest, grantDigest, at)
      this.db.exec('COMMIT'); return null
    } catch { try { this.db.exec('ROLLBACK') } catch { /* rolled back */ } return 'ACCEPTANCE.STORE_UNAVAILABLE' }
  }
  /** the outcome of a consumed call, once (a recorded outcome is never rewritten) @returns {boolean} */
  record({ grantId, index, outcome, code = null, status = null, bodyDigest = null, receiptDigest = null, at }) {
    try { return this.db.prepare('UPDATE acceptance_calls SET outcome=?, code=?, status=?, body_digest=?, receipt_digest=?, finished_at=? WHERE grant_id=? AND call_index=? AND outcome IS NULL').run(outcome, code, status, bodyDigest, receiptDigest, at, grantId, index).changes === 1 } catch { return false }
  }
  /** the service-side evidence of one grant (what the owner exports from this account for the reviewer); a consumed call without a recorded outcome reads `unknown` */
  rows(grantId) {
    return this.db.prepare(`${ROWS} WHERE grant_id=? ORDER BY call_index`).all(grantId).map(evidenceRow)
  }
  close() { this.db.close() }
}
/** The rows of EVERY grant in an existing store, read-only (also while the service has it open): digests, codes and times, never a body. The constructor above would create a missing store; this throws. */
export function readAcceptanceRows(file) {
  const db = new DatabaseSync(file, { readOnly: true })
  try { return db.prepare(`${ROWS} ORDER BY grant_id, call_index`).all().map(evidenceRow) } finally { db.close() }
}

/**
 * @param {{authority:object, policy:object, role:string, account?:string, handlers:object, extraHandlers?:object, store:AcceptanceCallStore, baseline:string, identify:(conn:object)=>({client_sid:string}|null), clock?:()=>number, timeoutMs?:number,
 *   resourceGuard?:((call:{gate:string, port:string, op:string, args:object})=>boolean|Promise<boolean>)|null}} o  resourceGuard: the worker's own state check for `exclusive` operations (absent = they are refused)
 * @returns {{handleConnection:(conn:object)=>void, role:string}}
 */
export function createAcceptanceService({ authority, policy, role, handlers, extraHandlers = {}, store, baseline, identify, clock = Date.now, timeoutMs = 35 * 60_000, resourceGuard = null }) {
  if (!isPolicyAuthority(authority) || !isSignedPolicy(policy) || policy.revision !== authority.revision) throw fail('ACCEPTANCE.AUTHORITY_NOT_POLICY')
  const self = authority.provisioning.roles[role]; if (!self || self.sid === authority.provisioning.controller_sid || role === ACCEPTANCE_ROLE) throw fail('ACCEPTANCE.ROLE_NOT_A_SERVICE')
  if (!(store instanceof AcceptanceCallStore) || typeof identify !== 'function' || !plain(handlers) || !plain(extraHandlers) || (resourceGuard !== null && typeof resourceGuard !== 'function')) throw fail('ACCEPTANCE.NOT_CONFIGURED')
  if (!/^[0-9a-f]{40}$/.test(String(baseline))) throw fail('ACCEPTANCE.BASELINE_NOT_CONFIGURED')

  function handleConnection(conn) {
    let done = false; const ac = new AbortController(); const dec = new FrameDecoder(ACCEPTANCE_FRAME_BYTES)
    const send = (obj) => { if (done) return; done = true; let b; try { b = encodeFrame(obj, MAX_RESPONSE) } catch { b = encodeFrame({ v: FRAME_VERSION, type: 'error', id: obj.id, code: 'ACCEPTANCE.RESPONSE_TOO_LARGE', refused: false }, MAX_RESPONSE) } conn.end(b) }
    const refuse = (id, code) => send({ v: FRAME_VERSION, type: 'error', id: typeof id === 'string' && ID.test(id) ? id : 'invalid', code: sanitizeCode(code, 'ACCEPTANCE.REFUSED'), refused: true })
    conn.on('error', () => {}); conn.on('close', () => ac.abort())
    let started = false
    conn.on('data', (chunk) => {
      if (done || started) { if (!done) { done = true; ac.abort(); conn.destroy() } return } // one request per connection, nothing after it
      let frames; try { frames = dec.push(chunk) } catch { done = true; conn.destroy(); return }
      if (!frames.length) return
      if (frames.length !== 1) { done = true; conn.destroy(); return }
      started = true; serve(frames[0]).catch(() => refuse(frames[0]?.id, 'ACCEPTANCE.INTERNAL'))
    })
    async function serve(f) {
      if (!plain(f) || f.v !== FRAME_VERSION || f.type !== 'acceptance_request' || Object.keys(f).sort().join() !== 'args,call_index,gate,grant,id,op,port,type,v' || typeof f.id !== 'string' || !ID.test(f.id) || !plain(f.args)) return refuse(f?.id, 'ACCEPTANCE.REQUEST_MALFORMED')
      // correction 2: the measured peer is the provisioned acceptance principal; the controller and every service account are refused whatever they present
      const peer = identify(conn); const principal = authority.provisioning.roles[ACCEPTANCE_ROLE]?.sid ?? null
      if (!peer || typeof peer.client_sid !== 'string') return refuse(f.id, 'ACCEPTANCE.PEER_UNAUTHENTICATED')
      if (peer.client_sid === authority.provisioning.controller_sid) return refuse(f.id, 'ACCEPTANCE.CONTROLLER_IS_NOT_A_PRINCIPAL')
      if (peer.client_sid !== principal) return refuse(f.id, 'ACCEPTANCE.PEER_NOT_THE_PRINCIPAL')
      const now = clock()
      const g = verifyAcceptanceGrant(f.grant, { policy, authority, role, baseline, now }); if (!g.ok) return refuse(f.id, g.code)
      if (g.principal !== peer.client_sid) return refuse(f.id, 'ACCEPTANCE.PEER_NOT_THE_PRINCIPAL')
      if (f.gate !== g.grant.gate) return refuse(f.id, 'ACCEPTANCE.GATE_MISMATCH')
      const i = f.call_index; const c = Number.isSafeInteger(i) && i >= 0 ? g.grant.calls[i] : undefined
      if (!c || c.port !== f.port || c.op !== f.op) return refuse(f.id, 'ACCEPTANCE.CALL_NOT_GRANTED')
      const digest = callDigest(f.port, f.op, f.args); if (digest !== c.call_digest) return refuse(f.id, 'ACCEPTANCE.ARGS_NOT_GRANTED') // correction 5: exactly the granted input
      const sc = acceptanceScope(g.grant.gate, f.port, f.op); if (!sc || sc.role !== role) return refuse(f.id, 'ACCEPTANCE.OP_NOT_IN_GATE')
      let inScope = false; try { inScope = sc.ok(structuredClone(f.args)) === true } catch { inScope = false }
      if (!inScope) return refuse(f.id, 'ACCEPTANCE.RESOURCE_OUT_OF_SCOPE') // correction 4
      // Gamma S8 (T1): an exclusive worker write runs inside the WINDOW the worker's own guard opens (a release function), held until the handler returns; the worker refuses its controller-facing operations
      // meanwhile and refuses an acceptance write outside a window (supervisor-handlers.mjs acceptanceWindow). A guard that answers only `true` opens nothing: the worker itself then refuses the write.
      let hold = null
      try {
      if (sc.exclusive) { // a worker write: the worker's ACTUAL state must show it hosts nothing but acceptance work (never inferred from the acceptance generation)
        if (typeof resourceGuard !== 'function') return refuse(f.id, 'ACCEPTANCE.RESOURCE_GUARD_MISSING')
        let only = false; try { const w = await resourceGuard({ gate: g.grant.gate, port: f.port, op: f.op, args: structuredClone(f.args) }); if (typeof w === 'function') { hold = w; only = true } else only = w === true } catch { only = false }
        if (!only) return refuse(f.id, 'ACCEPTANCE.RESOURCE_NOT_EXCLUSIVE')
      }
      const h = f.port === 'acceptance_reader' ? extraHandlers[f.op] : handlers[f.port]?.[f.op]
      if (typeof h !== 'function') return refuse(f.id, 'ACCEPTANCE.OPERATION_NOT_SERVED')
      const used = store.consume({ grantId: g.grant.grant_id, grantDigest: g.digest, index: i, digest, at: now }); if (used) return refuse(f.id, used) // durable, BEFORE the handler: never replayed
      const outcome = (o) => store.record({ grantId: g.grant.grant_id, index: i, at: clock(), ...o })
      const timer = setTimeout(() => ac.abort(), timeoutMs); timer.unref?.()
      let r
      try { r = await h(structuredClone(f.args), { signal: ac.signal, generation: ACCEPTANCE_GENERATION, port: f.port, op: f.op, acceptance: Object.freeze({ grant_id: g.grant.grant_id, gate: g.grant.gate }) }) }
      catch (e) { clearTimeout(timer); const code = sanitizeCode(e?.code, 'ACCEPTANCE.HANDLER_FAILED'); outcome({ outcome: e?.certain === true ? 'refused' : 'failed', code }); return send({ v: FRAME_VERSION, type: 'error', id: f.id, code, refused: e?.certain === true }) }
      clearTimeout(timer)
      if (!plain(r) || !Number.isInteger(r.status) || !plain(r.body)) { outcome({ outcome: 'failed', code: 'ACCEPTANCE.RESPONSE_INVALID' }); return send({ v: FRAME_VERSION, type: 'error', id: f.id, code: 'ACCEPTANCE.RESPONSE_INVALID', refused: false }) }
      if (secretMaterialProblems(r.body).length) { outcome({ outcome: 'failed', code: 'ACCEPTANCE.SECRET_IN_RESPONSE' }); return send({ v: FRAME_VERSION, type: 'error', id: f.id, code: 'ACCEPTANCE.SECRET_IN_RESPONSE', refused: false }) }
      const receipt = { grant_id: g.grant.grant_id, grant_digest: g.digest, gate: g.grant.gate, call_index: i, call_digest: digest, served_by: { role, account: self.account, sid: self.sid }, policy_revision: authority.revision, baseline, consumed_at: now, at: clock(), body_digest: digestOf(r.body) }
      outcome({ outcome: 'answered', status: r.status, bodyDigest: receipt.body_digest, receiptDigest: digestOf(receipt) }) // the service's own evidence, BEFORE the answer leaves
      send({ v: FRAME_VERSION, type: 'acceptance_response', id: f.id, status: r.status, body: r.body, receipt })
      } finally { if (typeof hold === 'function') { try { hold() } catch { /* released */ } } } // the window closes only when the whole operation is over
    }
  }
  return Object.freeze({ role, handleConnection })
}

/**
 * THE live entry of a service's acceptance surface: served by the policy-pinned pipe helper at `<handle>-acceptance`, admitting ONLY the provisioned acceptance principal (servePipe allow 'acceptance_client').
 * The process serving it validated its runtime against the signed policy's pin first (supervisor-service.mjs serveSupervisors does); the grant's runtime closure is compared with that same pin.
 * @param {{authority:object, policy:object, role:string, handlers:object, extraHandlers?:object, storeFile:string, baseline:string, clock?:()=>number, launcher?:string|null, endpointFor?:(handle:string)=>string, resourceGuard?:Function|null}} o
 */
export async function serveAcceptance({ authority, policy, role, handlers, extraHandlers = {}, storeFile, baseline, clock = Date.now, launcher = null, endpointFor = (handle) => accountEndpoint(handle), resourceGuard = null } = {}) {
  if (!isPolicyAuthority(authority)) return { ok: false, code: 'ACCEPTANCE.AUTHORITY_NOT_POLICY' }
  const r = authority.provisioning.roles[role]; if (!r) return { ok: false, code: 'ACCEPTANCE.ROLE_NOT_PROVISIONED' }
  if (!authority.provisioning.roles[ACCEPTANCE_ROLE]) return { ok: false, code: 'ACCEPTANCE.PRINCIPAL_NOT_PROVISIONED' } // the owner removes acceptance authority by signing a policy without the principal
  let store; let service
  try { store = new AcceptanceCallStore(storeFile); service = createAcceptanceService({ authority, policy, role, handlers, extraHandlers, store, baseline, identify: (c) => clientIdentityOf(c), clock, resourceGuard }) } catch (e) { try { store?.close() } catch { /* closed */ } return { ok: false, code: String(e?.code ?? 'ACCEPTANCE.INVALID') } }
  const s = await servePipe({ authority, role, endpoint: endpointFor(`${r.handle_id}-acceptance`), onConnection: (c) => service.handleConnection(c), launcher, allow: ACCEPTANCE_ROLE })
  if (!s.ok) { store.close(); return s }
  return Object.freeze({ ok: true, service, server: s, evidence: (grantId) => store.rows(grantId), close: async () => { await s.close(); store.close() } })
}
