// Developer Harness V3 (update B, part 4) — THE "NOT ATTESTED" MARK OF A WORKER PIN. The contract demands every worker digest, but no definition of isolation_acceptance_sha256 and egress_policy_sha256 exists yet
// (attestation facts, gate G-LIVE-ADAPTER). A policy signed before they exist carries this mark in both fields. It is the digest of a statement of its own domain, not of any acceptance or egress policy.
//
// One definition for the three places that must agree: infra/policy-bundle.mjs writes it (only when the owner asks for it), ops/owner-signer/policy-cli.mjs shows it before the signature and demands it in a first policy, and
// orchestrator/live/worker-admission.mjs refuses every worker under it, whatever a supervisor reports. Pure: no I/O.
import { digestOf, isPlainObject } from './canonical.mjs'

export const ATTESTED_LATER_FIELDS = Object.freeze(['isolation_acceptance_sha256', 'egress_policy_sha256'])
export const notAttested = (field) => digestOf({ domain: 'patelrep.dh3.worker-not-attested.v1', field })
/** The two members of the worker pin, both marked. */
export const notAttestedPins = () => Object.fromEntries(ATTESTED_LATER_FIELDS.map((f) => [f, notAttested(f)]))
const MARKS = Object.freeze(ATTESTED_LATER_FIELDS.map(notAttested))
/** The fields of a worker pin that hold a mark (either mark, so a mark in the wrong field counts too). One is enough: every pinned field must be attested. */
export const notAttestedFields = (worker) => (isPlainObject(worker) ? ATTESTED_LATER_FIELDS.filter((f) => MARKS.includes(worker[f])) : [])
/** True when each of the two fields holds ITS OWN mark: the only worker pin a first policy may carry while the digests have no definition (ops/owner-signer/policy-cli.mjs). */
export const bothNotAttested = (worker) => isPlainObject(worker) && ATTESTED_LATER_FIELDS.every((f) => worker[f] === notAttested(f))
/** What the owner is told about such a policy, the same words on the host and on the signing device. @returns {string[]} empty when nothing is marked */
export function noWorkerNotice(worker) {
  const fields = notAttestedFields(worker)
  return fields.length ? ['!!!!!!!! THIS POLICY ADMITS NO WORKER !!!!!!!!', `Marked as not attested: ${fields.join(', ')}. No worker session can start under this policy; a later policy must carry the real digests.`] : []
}
