// Developer Harness V3 (D3.4; Gamma E-5, AC-3) — the ONLY issuer-facing module the orchestrator may import. It can ask; it cannot sign, load a key or read any file: the issuer accounts are authenticated by their
// token-user SID through the policy-pinned pipe helper (ipc.mjs), so the controller holds no issuer secret (the former HMAC secretFile is gone). Endpoints and expected SIDs come from the SIGNED policy's
// provisioning record (custody.mjs ISSUER_ROLE_OF_IDENTITY: each evidence identity -> its own custody account; delivery verification stays with dh3-reader).
// (A static test forbids the engine from importing issuer-core / key-custody / any crypto signing primitive.)
import { ISSUER_ROLE_OF_IDENTITY } from '../live/custody.mjs'
import { createPipeConnector } from '../../transports/pipe-helper.mjs'
import { callIssuer, issuerEndpoint } from './ipc.mjs'

/** Roles → the single operation each issuer exposes. The client mirrors, but does not enforce, the server's allow-list. */
export const ROLE_OPS = Object.freeze({ orchestrator: 'issue_test_results', independent_reviewer: 'issue_review', security_reviewer: 'issue_review', delivery_verifier: 'issue_isolation_attestation' })

/** @param {{authority:object, launcher?:string|null, endpointFor?:(handle:string)=>string, timeoutMs?:number}} o  `authority` = a policy authority (policy-authority.mjs); anything else throws PIPE.AUTHORITY_NOT_POLICY */
export function createIssuerClient({ authority, launcher = null, endpointFor = (h) => issuerEndpoint(h), timeoutMs = 8000 } = {}) {
  const connector = createPipeConnector({ authority, launcher })
  const ask = async (role, op, params) => {
    if (!Object.hasOwn(ROLE_OPS, role) || ROLE_OPS[role] !== op) return { ok: false, code: 'CLIENT.UNKNOWN_ROLE_OR_OPERATION' }
    const acct = authority.provisioning.roles[ISSUER_ROLE_OF_IDENTITY[role]]; if (!acct) return { ok: false, code: 'CLIENT.ISSUER_NOT_PROVISIONED' }
    let endpoint; try { endpoint = endpointFor(acct.handle_id) } catch { return { ok: false, code: 'CLIENT.ISSUER_NOT_PROVISIONED' } }
    const once = () => callIssuer({ connector, endpoint, expectedSid: acct.sid, op, params, timeoutMs })
    // asked once more for exactly one answer: ACTIVATION.UNAVAILABLE means the issuer could not decide in time (the first read of its record), so nothing was signed; an issuer signs at most once per subject anyway
    try { const first = await once(); return first?.ok === false && first.code === 'ACTIVATION.UNAVAILABLE' ? await once() : first } catch (e) { return { ok: false, code: 'CLIENT.ISSUER_UNREACHABLE', detail: String(e?.code ?? 'IPC.FAILED').slice(0, 60) } }
  }
  return Object.freeze({
    testResults: (task_id, run_id) => ask('orchestrator', 'issue_test_results', { task_id, run_id }),
    review: (kind, task_id, review_id) => ask(kind === 'security_review' ? 'security_reviewer' : 'independent_reviewer', 'issue_review', { task_id, review_id }),
    isolationAttestation: (task_id, environment_id) => ask('delivery_verifier', 'issue_isolation_attestation', { task_id, environment_id }),
  })
}
