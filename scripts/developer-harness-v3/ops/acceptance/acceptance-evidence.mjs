// Developer Harness V3 (Gamma E-13) — the REVIEWER'S CROSS-CHECK of one acceptance run (C-19 tooling; outside the controller closure, imported by no production module). The client's record is UNSIGNED and
// written by the client: alone it proves nothing. It becomes reviewable evidence only beside (1) the owner-signed grant, verified here under the owner root the REVIEWER pins (not one the record names), and
// (2) the service-side outcome rows the owner exports from the SERVICE account's own store (transports/acceptance-service.mjs readAcceptanceRows; for the reader: reader-main.mjs `evidence`), which the client cannot write. This function only says
// whether the three agree. It never accepts a gate: acceptance stays an owner attestation plus an independent review, and a gate closes only through a register-closure PR and a human merge (C-19).
import { createPublicKey, verify as edVerify } from 'node:crypto'
import { digestOf } from '../../lib/canonical.mjs'
import { grantMessage } from '../../transports/acceptance-scope.mjs'
import { ACCEPTANCE_EVIDENCE_SCHEMA, ACCEPTANCE_EVIDENCE_VERSION } from './acceptance-client.mjs'

export const STILL_REQUIRED = Object.freeze(['owner attestation of the run', 'independent review of the evidence', 'register-closure PR and human merge'])
const MEASURED_BY = 'pipe-owner-and-access-list' // the only proof of the service's account this check knows (doc 92); written here on purpose, not taken from the transport it judges
const RECORD_FIELDS = ['gate', 'baseline', 'policy_revision', 'runtime_closure', 'transport_pins_digest', 'helper_pins_digest', 'grant_id', 'principal_sid']

/**
 * @param {{envelope:{grant:object, signature:object}, record:object, bodies:object[], serviceRows:object[]|null|undefined, trustRoot:{key_id:string, public_key:string}, serviceSid:string}} o  serviceSid = the account of the
 *   service in the SIGNED POLICY of the grant's revision, read there by the reviewer: `expected_sid` of the record is only what the client says it expected
 * @returns {{ok:true, status:'SERVICE_EVIDENCE_CONSISTENT', gate:string, closes_gate:false, still_required:string[]}|{ok:false, code:string}}
 */
export function checkAcceptanceEvidence({ envelope, record, bodies, serviceRows, trustRoot, serviceSid }) {
  const no = (code) => ({ ok: false, code })
  try {
    const g = envelope?.grant; const s = envelope?.signature
    if (!g || !s || s.alg !== 'ed25519' || typeof trustRoot?.public_key !== 'string' || s.key_id !== trustRoot.key_id) return no('ACCEPTANCE_EVIDENCE.GRANT_NOT_OWNER_SIGNED')
    let signed = false; try { signed = edVerify(null, grantMessage(g), createPublicKey({ key: Buffer.from(trustRoot.public_key, 'base64'), format: 'der', type: 'spki' }), Buffer.from(String(s.value), 'base64')) } catch { signed = false }
    if (!signed) return no('ACCEPTANCE_EVIDENCE.GRANT_NOT_OWNER_SIGNED')
    if (record?.schema !== ACCEPTANCE_EVIDENCE_SCHEMA || record.version !== ACCEPTANCE_EVIDENCE_VERSION || RECORD_FIELDS.some((k) => record[k] !== g[k]) || record.grant_digest !== digestOf(envelope)) return no('ACCEPTANCE_EVIDENCE.RECORD_NOT_THE_GRANT')
    if (record.complete !== true || !Array.isArray(record.calls) || record.calls.length !== g.calls.length) return no('ACCEPTANCE_EVIDENCE.INCOMPLETE')
    if (record.service?.measured_by !== MEASURED_BY || typeof record.service.measured_sid !== 'string' || record.service.measured_sid !== record.service.expected_sid || record.service.measured_sid !== serviceSid) return no('ACCEPTANCE_EVIDENCE.SERVICE_NOT_PROVEN')
    // the client's record alone is never enough: the service's own rows are required
    if (!Array.isArray(serviceRows) || serviceRows.length === 0) return no('ACCEPTANCE_EVIDENCE.SERVICE_EVIDENCE_MISSING')
    if (serviceRows.length !== g.calls.length) return no('ACCEPTANCE_EVIDENCE.SERVICE_EVIDENCE_MISMATCH')
    for (let i = 0; i < g.calls.length; i += 1) {
      const c = record.calls[i]; const r = serviceRows[i]
      if (c.index !== i || c.outcome !== 'answered' || c.call_digest !== g.calls[i].call_digest || c.port !== g.calls[i].port || c.op !== g.calls[i].op) return no('ACCEPTANCE_EVIDENCE.INCOMPLETE')
      if (!Array.isArray(bodies) || digestOf(bodies[i]) !== c.body_digest) return no('ACCEPTANCE_EVIDENCE.BODY_NOT_BOUND')
      if (r?.grant_id !== g.grant_id || r.call_index !== i || r.call_digest !== c.call_digest || r.grant_digest !== record.grant_digest || r.outcome !== 'answered' || r.body_digest !== c.body_digest || r.receipt_digest !== digestOf(c.receipt)) return no('ACCEPTANCE_EVIDENCE.SERVICE_EVIDENCE_MISMATCH')
      if (c.receipt?.served_by?.sid !== record.service?.measured_sid) return no('ACCEPTANCE_EVIDENCE.SERVICE_EVIDENCE_MISMATCH')
    }
    return { ok: true, status: 'SERVICE_EVIDENCE_CONSISTENT', gate: g.gate, closes_gate: false, still_required: [...STILL_REQUIRED] }
  } catch { return no('ACCEPTANCE_EVIDENCE.INVALID') }
}
