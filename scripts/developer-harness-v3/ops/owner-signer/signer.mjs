// Developer Harness V3 (D3.8) — the INDEPENDENT OWNER SIGNER. In production this runs on a device / account the controller, the dashboard, Telegram and every worker CANNOT reach (the owner's own key,
// a separate process). This module is the code that process would run; D3.8 only ever runs it with isolated TEST keys in disposable fixtures.
//
// There is deliberately NO "sign this payload" operation. The only input is a CHALLENGE DOCUMENT; it is validated strictly, its id is recomputed as a commitment to its digest, the human-readable
// text is regenerated FROM THE DOCUMENT (never taken from the sender), a human confirmation callback must return exactly `true` for that text, and the ONLY thing ever signed is an
// `owner_decision` payload derived field-by-field from the document. A blank confirm, an expired or malformed document, an unknown action or an id that does not commit to the document is
// refused. The signer cannot see ledger state: it vouches for "the owner read THIS request and accepts it"; whether it is still applicable is re-checked by the controller at application time.
import { randomBytes, sign as edSign } from 'node:crypto'
import { signingMessage } from '../../authority/evidence.mjs'
import { digestOf } from '../../lib/canonical.mjs'
import { checkChallengeDoc, challengeIdOf, renderChallenge } from '../owner/document.mjs'
import { loadOwnerKey } from './owner-key.mjs'
export { encodeEnvelope } from '../owner/document.mjs'

export const OWNER_EVIDENCE_TTL_MS = 10 * 60_000
const iso = (ms) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z')
const refuse = (code, ...more) => ({ ok: false, code, more })

/**
 * `issuerIdentity` is the identity the evidence is issued under. The default is `owner` (authority-contract.json owner_decision issuers are ["owner"]; Track 1). The pre-P11 controller pinned the owner key under
 * `task_ingress` (R-D38-1): such a controller needs the explicit parameter (CLI: --issuer task_ingress). It is a plain, validated label, never taken from the document (the requester cannot choose it).
 * `passphrase` opens an encrypted key and nothing else: it is never a confirmation.
 * @param {{document:object, claimedId?:string, keyDir:string, keyId:string, passphrase?:string|null, confirm:(text:string)=>boolean, now?:number, issuerIdentity?:string}} i
 * @returns {{ok:true, envelope:object, owner_action_id:string}|{ok:false, code:string}}
 */
export function signOwnerDecision({ document, claimedId = null, keyDir, keyId, passphrase = null, confirm, now = Date.now(), issuerIdentity = 'owner' }) {
  if (typeof confirm !== 'function') return refuse('SIGNER.NO_HUMAN_CONFIRMATION_CHANNEL') // unattended signing does not exist
  if (typeof issuerIdentity !== 'string' || !/^[a-z][a-z_]{2,39}$/.test(issuerIdentity)) return refuse('SIGNER.BAD_ISSUER_IDENTITY')
  const bad = checkChallengeDoc(document); if (bad.length) return refuse('SIGNER.CHALLENGE_INVALID', ...bad)
  const id = challengeIdOf(document)
  if (claimedId !== null && claimedId !== id) return refuse('SIGNER.ID_DOES_NOT_COMMIT_TO_DOCUMENT') // the id the sender names must be the digest of the document shown
  if (now >= document.expires_at) return refuse('SIGNER.CHALLENGE_EXPIRED')
  if (document.issued_at > now + 60_000) return refuse('SIGNER.CHALLENGE_FROM_THE_FUTURE')
  const text = renderChallenge(document, null) // regenerated here: what the owner reads is derived from the document, not supplied by the requester
  let ok = false; try { ok = confirm(text) === true } catch { ok = false }
  if (!ok) return refuse('SIGNER.OWNER_DID_NOT_CONFIRM')
  const k = loadOwnerKey(keyDir, keyId, passphrase); if (!k.ok) return refuse(k.code)
  const stamp = digestOf({ id, now })
  const payload = {
    evidence_id: `ev-owner_decision-${stamp.slice(0, 24)}`, evidence_type: 'owner_decision', issuer_identity: issuerIdentity, task_id: document.task_id, repository: document.repository, policy_revision: document.policy_revision,
    issued_at: iso(now), expires_at: iso(Math.min(now + OWNER_EVIDENCE_TTL_MS, document.expires_at)), nonce: `n-${randomBytes(16).toString('hex')}`, idempotency_id: `i-${digestOf({ id }).slice(0, 32)}`,
    fencing_token: document.fencing_token, verdict: 'pass', decision: { action: document.action, owner_action_id: id },
  }
  const envelope = { schema: 'patelrep.developer-harness-v3.evidence', version: 1, payload, signature: { alg: 'ed25519', key_id: keyId, value: edSign(null, signingMessage(payload), k.key).toString('base64') } }
  return { ok: true, envelope, owner_action_id: id }
}
