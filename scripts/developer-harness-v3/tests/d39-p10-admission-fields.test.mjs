// Proposal P10 companion (frozen candidate): the reader's admission fields under the P10 contract. Without P10 nothing is added (today's workflows have no such inputs);
// with P10 the admission carries valid_until (R-49) and the workflow blob the READER sees at main, only when the OWNER pinned it (R-62). Inert, pure.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { p10AdmissionFields } from '../orchestrator/issuer/release-reader.mjs'
import { FENCE_DEFAULTS, REPOSITORY_RELEASE_CONTRACT } from '../orchestrator/release/release-contract.mjs'

const cap = { clock: () => 1_000_000 }
const pinned = 'a1'.repeat(20); const other = 'b2'.repeat(20)
const P10 = Object.freeze({ ...REPOSITORY_RELEASE_CONTRACT, p10: Object.freeze({ request_expiry_input: true, workflow_blobs: Object.freeze([pinned]) }) })
const view = (release, rollback = release) => ({ workflow_fence: { release: { request_expiry: true, blob_sha: release }, rollback: { request_expiry: true, blob_sha: rollback } } })

test('P10 companion: the authoritative contract (P10 not integrated) adds nothing to an admission', () => {
  assert.deepEqual(p10AdmissionFields(cap, REPOSITORY_RELEASE_CONTRACT, view(pinned), 'release'), { ok: true, fields: {} })
  assert.deepEqual(p10AdmissionFields(cap, REPOSITORY_RELEASE_CONTRACT, {}, 'rollback'), { ok: true, fields: {} })
})
test('P10 companion: under P10 an admission names valid_until and the OWNER-PINNED workflow blob the reader observed', () => {
  assert.deepEqual(p10AdmissionFields(cap, P10, view(pinned), 'release'), { ok: true, fields: { valid_until: 1_000_000 + FENCE_DEFAULTS.requestValidityMs, workflow_blob_sha: pinned } })
  assert.deepEqual(p10AdmissionFields(cap, P10, view(other, pinned), 'rollback').fields.workflow_blob_sha, pinned, 'each workflow is bound to its own blob')
})
test('P10 companion: an unpinned or unobserved workflow blob is never admitted (the workflow that would run is not the reviewed one)', () => {
  assert.equal(p10AdmissionFields(cap, P10, view(other), 'release').code, 'ISSUER.P10_WORKFLOW_BLOB_NOT_PINNED')
  assert.equal(p10AdmissionFields(cap, P10, {}, 'release').code, 'ISSUER.P10_WORKFLOW_BLOB_NOT_PINNED')
  assert.equal(p10AdmissionFields(cap, { ...P10, p10: { request_expiry_input: true, workflow_blobs: [] } }, view(pinned), 'release').code, 'ISSUER.P10_WORKFLOW_BLOB_NOT_PINNED', 'no pin, no admission')
})
