// Developer Harness V3 (Gamma E-13) — the OWNER-RUN ACCEPTANCE CLIENT (C-19 tooling; run by the owner, as the provisioned `dh3-acceptance` account, against the deployed services). It is deliberately weak:
//   * it holds NO key, credential or trust root and signs nothing: the grant it sends is built and signed on the owner's device (ops/owner-signer/grant-cli.mjs, from the request of acceptance-main.mjs), the evidence record it produces is an
//     UNSIGNED record the owner attests and an independent reviewer judges (correction 3);
//   * it reaches the services ONLY through the reviewed transport (`connect` = transports/pipe-helper.mjs createPipeConnector: the server's account is measured by the pinned helper, from owner and access list of the pipe, before any byte is sent,
//     and the record keeps that measurement and what it rests on), at their acceptance surfaces; it never uses PortRuntime, the engine, the launcher, a broker or the controller's ledger (a boundary test enforces the imports);
//   * it can ask only what the owner granted, call by call, with exactly the granted arguments; every refusal is recorded and ends the run (the record is then `complete: false`).
// Correction 6: actual live acceptance (C-19) is an owner ceremony with the real helper and accounts; this module and its tests use disposable fixtures only.
import { randomBytes } from 'node:crypto'
import { digestOf } from '../../lib/canonical.mjs'
import { ACCEPTANCE_FRAME_BYTES, callDigest } from '../../transports/acceptance-scope.mjs'
import { FRAME_VERSION, FrameDecoder, encodeFrame } from '../../transports/frame.mjs'

export const ACCEPTANCE_EVIDENCE_SCHEMA = 'patelrep.developer-harness-v3.acceptance-evidence'
export const ACCEPTANCE_EVIDENCE_VERSION = 2 // 2: service.measured_by names what measured_sid rests on (doc 92); a refused or failed connection keeps the transport's own code
const TRANSPORT_CODE = /^(PIPE|NATIVE|PROCESS)\.[A-Z0-9_]{1,60}$/
const fail = (code) => Object.assign(new Error(code), { code })

/** Are these exactly the calls the grant lists: as many, in its order, with its arguments? */
export const callsAreTheGrants = (grant, calls) => Array.isArray(grant?.calls) && Array.isArray(calls) && calls.length === grant.calls.length
  && calls.every((c, i) => c.port === grant.calls[i].port && c.op === grant.calls[i].op && callDigest(c.port, c.op, c.args) === grant.calls[i].call_digest)

/** one request over one authenticated connection; resolves the decoded answer frame or rejects with a fixed code */
function exchange(sock, frame, { timeoutMs }) {
  return new Promise((resolve, reject) => {
    const dec = new FrameDecoder(4 * 1024 * 1024); let settled = false
    const end = (fn, v) => { if (settled) return; settled = true; clearTimeout(t); try { sock.destroy?.() } catch { /* gone */ } fn(v) }
    const t = setTimeout(() => end(reject, fail('ACCEPTANCE.TIMEOUT')), timeoutMs); t.unref?.()
    sock.on('data', (d) => { let fs; try { fs = dec.push(d) } catch { return end(reject, fail('ACCEPTANCE.ANSWER_MALFORMED')) } if (fs.length) end(resolve, fs[0]) })
    sock.on('error', () => end(reject, fail('ACCEPTANCE.TRANSPORT_FAILED'))); sock.on('close', () => end(reject, fail('ACCEPTANCE.CONNECTION_CLOSED')))
    sock.write(encodeFrame(frame, ACCEPTANCE_FRAME_BYTES))
  })
}

/**
 * Run ONE granted acceptance. @param {{envelope:{grant:object, signature:object}, calls:{port:string, op:string, args:object}[], connect:(endpoint:string, o:{expectedSid:string})=>object, identityOf:(socket:object)=>({server_sid:string, server_proof?:string}|null),
 *   endpoint:string, expectedSid:string, clock?:()=>number, timeoutMs?:number}} o
 * @returns {Promise<{record:object, digest:string}>}  the UNSIGNED evidence record (complete only when every granted call was answered and receipted by the measured service)
 */
export async function runAcceptance({ envelope, calls, connect, identityOf, endpoint, expectedSid, clock = Date.now, timeoutMs = 40 * 60_000 }) {
  const g = envelope?.grant; if (!callsAreTheGrants(g, calls)) throw fail('ACCEPTANCE.CALLS_NOT_THE_GRANT')
  const record = { schema: ACCEPTANCE_EVIDENCE_SCHEMA, version: ACCEPTANCE_EVIDENCE_VERSION, gate: g.gate, baseline: g.baseline, policy_revision: g.policy_revision, runtime_closure: g.runtime_closure, transport_pins_digest: g.transport_pins_digest,
    helper_pins_digest: g.helper_pins_digest, grant_id: g.grant_id, grant_digest: digestOf(envelope), principal_sid: g.principal_sid, service: { role: g.role, expected_sid: expectedSid, measured_sid: null, measured_by: null }, calls: [], complete: false, started_at: clock(), finished_at: null }
  for (let i = 0; i < calls.length; i += 1) {
    const c = calls[i]; const row = { index: i, port: c.port, op: c.op, call_digest: g.calls[i].call_digest }; record.calls.push(row)
    const sock = connect(endpoint, { expectedSid })
    const connected = await new Promise((resolve) => { sock.once('connect', () => resolve(true)); sock.once('error', () => resolve(false)); sock.once('close', () => resolve(false)) })
    const who = connected ? identityOf(sock) : null
    if (!who || who.server_sid !== expectedSid) { row.outcome = 'refused'; row.code = 'ACCEPTANCE.SERVER_NOT_AUTHENTICATED'; if (typeof sock.code === 'string' && TRANSPORT_CODE.test(sock.code)) row.transport_code = sock.code; try { sock.destroy?.() } catch { /* gone */ } break } // nothing was sent
    record.service.measured_sid = who.server_sid; record.service.measured_by = who.server_proof ?? null
    let a; try { a = await exchange(sock, { v: FRAME_VERSION, type: 'acceptance_request', id: `a${i}-${randomBytes(4).toString('hex')}`, gate: g.gate, port: c.port, op: c.op, args: c.args, call_index: i, grant: envelope }, { timeoutMs }) }
    catch (e) { row.outcome = 'failed'; row.code = e.code; break }
    if (a.type === 'error') { row.outcome = a.refused === true ? 'refused' : 'failed'; row.code = String(a.code).slice(0, 80); break }
    const r = a.receipt
    const bound = a.type === 'acceptance_response' && r && r.grant_digest && r.call_index === i && r.call_digest === row.call_digest && r.served_by?.sid === who.server_sid && r.policy_revision === g.policy_revision && r.baseline === g.baseline && r.body_digest === digestOf(a.body)
    if (!bound) { row.outcome = 'failed'; row.code = 'ACCEPTANCE.RECEIPT_NOT_BOUND'; break }
    Object.assign(row, { outcome: 'answered', status: a.status, body_digest: r.body_digest, receipt: r, ...(a.body?.view?.acquisition ? { acquisition: a.body.view.acquisition } : {}), ...(a.body?.observation?.payload?.read_id ? { acquisition: { id: a.body.observation.payload.read_id, acquired_at: a.body.observation.payload.observed_at } } : {}) })
    row.body = a.body
  }
  record.complete = record.calls.length === calls.length && record.calls.every((x) => x.outcome === 'answered')
  record.finished_at = clock()
  const bodies = record.calls.map((x) => x.body); for (const x of record.calls) delete x.body // the bodies travel beside the record (digest-bound by each receipt), never inside it
  return { record, digest: digestOf(record), bodies }
}
