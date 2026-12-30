// Developer Harness V3 (V3 activation, Track C) — DURABLE INTENT EXECUTION through the live ports. The delivery, merge and release controllers already run the D3.6 durable effect protocol (intent recorded and
// authorized BEFORE the call, re-authorization at the dispatch boundary, the effect gate at the linearization point, an unconfirmed answer is UNCERTAIN, reconciliation only from reader-signed observations). What they
// call is `adapter.call(op, args, {signal, credential, generation})`. This module is that adapter for live: it routes each operation to the ONE broker port allowed to perform it for the credential's role, and
// nothing else. It adds no authority: an operation whose (role, op) pair is not in ROUTES is refused before any port is touched; the port then applies its own gates, allowlist, credential role, generation fence and
// containment switch; the broker on the far side records the request id and generation before it calls GitHub (doc 63 §7 table).
// Doc 94 D6: a route whose port operation is above the milestone ceiling is refused before `ports` is even read; no option names another ceiling. That refusal is a further line behind the effect gate, which refuses the
// ACTION earlier and with certainty. Nothing was sent, but the error carries no mark of that: the controllers judge by origin (effect-gate.mjs, D3.9-R2 N-5), so the intent stays uncertain and is never sent again.
// Reconciliation reads go through the reader (issuer IPC / remote_reader), never through a broker's answer.
import { LIVE_PORTS } from './adapter-ports.mjs'
import { isCustodyToken } from './custody.mjs'
import { ceilingAllows } from '../milestones.mjs'

/** (credential role, controller operation) -> [port id, port operation]. The controllers' operation names are those of their `api` tables (delivery publisher, merge, release). */
export const ROUTES = Object.freeze({
  publisher: Object.freeze({ push_ref: ['publisher', 'push_ref'], create_pull: ['publisher', 'create_pull'], update_pull: ['publisher', 'update_pull'], mark_ready: ['publisher', 'mark_ready'], rerun_failed_jobs: ['publisher', 'rerun_failed_jobs'], dispatch_staging: ['publisher', 'dispatch_staging'] }),
  merge: Object.freeze({ merge_pull: ['merger', 'merge_pull'] }),
  production_release: Object.freeze({ dispatch_workflow: ['releaser', 'dispatch_workflow'] }),
  production_recovery: Object.freeze({ dispatch_workflow: ['recovery', 'dispatch_workflow'] }),
})
const sanitize = (c) => (typeof c === 'string' && /^[A-Z][A-Z0-9_.:-]{0,79}$/.test(c) ? c : 'LIVE.TRANSPORT_FAILED')
const refused = (code) => Object.assign(new Error(code), { code })
const BRAND = new WeakSet()
export const isLiveEffectTransport = (t) => BRAND.has(t)

/** @param {{ports:Record<string,{call:Function}>}} o  @returns {{live:true, call:Function}} */
export function createEffectTransport({ ports }) {
  const t = Object.freeze({
    live: true,
    async call(op, args, { signal, credential, generation } = {}) {
      if (!isCustodyToken(credential)) throw refused('LIVE.CREDENTIAL_NOT_IN_CUSTODY') // a literal `{scope}` never routes, whatever it names
      const route = ROUTES[credential.scope]?.[op]; if (!route) throw refused('LIVE.OPERATION_NOT_ROUTED')
      const [portId, portOp] = route; if (!ceilingAllows('port', portId, portOp)) throw refused('MILESTONE.ABOVE_CEILING')
      const port = ports?.[portId]
      if (!port || typeof port.call !== 'function' || LIVE_PORTS[portId]?.role !== credential.scope) throw refused(`LIVE.PORT_MISSING:${portId}`)
      let r; try { r = await port.call(portOp, args, { signal, credential, generation }) } catch (e) { throw Object.assign(refused(sanitize(e?.code)), { reset_at: Number.isSafeInteger(e?.reset_at) ? e.reset_at : null }) } // sanitized: no message, no secret; UNCERTAIN for the caller unless provably pre-transport
      // V3 activation integration: the controllers' confirmResponse judges the BROKER'S ANSWER BODY (ref / sha / number / merged + parents ...), never the port envelope. A 2xx answers its body (a body-less
      // 2xx is an empty object: never a confirmation); any other status is thrown, sanitized, and stays UNCERTAIN (reconciled from reader observations).
      if (!r || typeof r !== 'object' || !Number.isInteger(r.status)) throw refused('LIVE.EFFECT_RESPONSE_REJECTED')
      if (r.status < 200 || r.status > 299) throw refused(`LIVE.EFFECT_STATUS_${r.status}`)
      return r.body !== null && typeof r.body === 'object' && !Array.isArray(r.body) ? r.body : {}
    },
  })
  BRAND.add(t); return t
}
