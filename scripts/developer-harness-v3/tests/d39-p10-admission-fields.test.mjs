// Proposal P10 companion (frozen candidate): the reader's admission fields under the P10 contract. Without P10 nothing is added (today's workflows have no such inputs);
// with P10 the admission carries valid_until (R-49) and the workflow blob the READER sees at main, only when the OWNER pinned it (R-62). Inert, pure.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { p10AdmissionFields } from '../orchestrator/issuer/release-reader.mjs'
import { FENCE_DEFAULTS, REPOSITORY_RELEASE_CONTRACT } from '../orchestrator/release/release-contract.mjs'

const cap = { clock: () => 1_000_000 }
const pinned = 'a1'.repeat(20); const other = 'b2'.repeat(20); const pinnedRb = 'c3'.repeat(20)
const P10 = Object.freeze({ ...REPOSITORY_RELEASE_CONTRACT, p10: Object.freeze({ request_expiry_input: true, workflow_blobs: Object.freeze([pinned, pinnedRb]) }) }) // [release, rollback] (W8 order)
const view = (release, rollback = release) => ({ workflow_fence: { release: { request_expiry: true, blob_sha: release }, rollback: { request_expiry: true, blob_sha: rollback } } })

// W8: the repository contract now carries the OWNER PIN (request expiry on, the two workflow blobs). The pre-W8 contract (P10 not integrated) is modelled explicitly.
test('P10 companion: a contract WITHOUT P10 (the pre-W8 repository contract) adds nothing to an admission; the W8 repository contract admits only an owner-pinned workflow blob', () => {
  const PRE_W8 = Object.freeze({ ...REPOSITORY_RELEASE_CONTRACT, p10: Object.freeze({ request_expiry_input: false, workflow_blobs: Object.freeze([]) }) })
  assert.deepEqual(p10AdmissionFields(cap, PRE_W8, view(pinned), 'release'), { ok: true, fields: {} })
  assert.deepEqual(p10AdmissionFields(cap, PRE_W8, {}, 'rollback'), { ok: true, fields: {} })
  const [rel, rb] = REPOSITORY_RELEASE_CONTRACT.p10.workflow_blobs
  assert.deepEqual(p10AdmissionFields(cap, REPOSITORY_RELEASE_CONTRACT, view(rel, rb), 'release'), { ok: true, fields: { valid_until: 1_000_000 + FENCE_DEFAULTS.requestValidityMs, workflow_blob_sha: rel } })
  assert.equal(p10AdmissionFields(cap, REPOSITORY_RELEASE_CONTRACT, view(rel, rb), 'rollback').fields.workflow_blob_sha, rb)
  assert.equal(p10AdmissionFields(cap, REPOSITORY_RELEASE_CONTRACT, view(pinned), 'release').code, 'ISSUER.P10_WORKFLOW_BLOB_NOT_PINNED', 'a blob the owner did not pin is never admitted')
  assert.equal(p10AdmissionFields(cap, REPOSITORY_RELEASE_CONTRACT, {}, 'rollback').code, 'ISSUER.P10_WORKFLOW_BLOB_NOT_PINNED', 'no fence observed, no admission')
})
test('P10 companion: under P10 an admission names valid_until and the OWNER-PINNED workflow blob the reader observed', () => {
  assert.deepEqual(p10AdmissionFields(cap, P10, view(pinned), 'release'), { ok: true, fields: { valid_until: 1_000_000 + FENCE_DEFAULTS.requestValidityMs, workflow_blob_sha: pinned } })
  assert.deepEqual(p10AdmissionFields(cap, P10, view(other, pinnedRb), 'rollback').fields.workflow_blob_sha, pinnedRb, 'each workflow is bound to its own blob')
})
test('Gamma R-G-4: the admission binds the blob pinned for THIS workflow — the other workflow\'s pinned blob (cross-workflow substitution) or a pin that is not one blob per workflow admits nothing', () => {
  assert.equal(p10AdmissionFields(cap, P10, view(pinnedRb), 'release').code, 'ISSUER.P10_WORKFLOW_BLOB_OTHER_WORKFLOW', 'the rollback workflow\'s blob observed for a release')
  assert.equal(p10AdmissionFields(cap, P10, view(pinned, pinned), 'rollback').code, 'ISSUER.P10_WORKFLOW_BLOB_OTHER_WORKFLOW', 'the release workflow\'s blob observed for a rollback')
  const [rel, rb] = REPOSITORY_RELEASE_CONTRACT.p10.workflow_blobs; assert.equal(p10AdmissionFields(cap, REPOSITORY_RELEASE_CONTRACT, view(rb, rel), 'release').code, 'ISSUER.P10_WORKFLOW_BLOB_OTHER_WORKFLOW', 'the repository (W8) pins swapped')
  const ONE = Object.freeze({ ...REPOSITORY_RELEASE_CONTRACT, p10: Object.freeze({ request_expiry_input: true, workflow_blobs: Object.freeze([pinned]) }) })
  assert.equal(p10AdmissionFields(cap, ONE, view(pinned), 'release').code, 'ISSUER.P10_WORKFLOW_BLOB_OTHER_WORKFLOW', 'one blob for both workflows is not a per-workflow pin')
})
test('P10 companion: an unpinned or unobserved workflow blob is never admitted (the workflow that would run is not the reviewed one)', () => {
  assert.equal(p10AdmissionFields(cap, P10, view(other), 'release').code, 'ISSUER.P10_WORKFLOW_BLOB_NOT_PINNED')
  assert.equal(p10AdmissionFields(cap, P10, {}, 'release').code, 'ISSUER.P10_WORKFLOW_BLOB_NOT_PINNED')
  assert.equal(p10AdmissionFields(cap, { ...P10, p10: { request_expiry_input: true, workflow_blobs: [] } }, view(pinned), 'release').code, 'ISSUER.P10_WORKFLOW_BLOB_NOT_PINNED', 'no pin, no admission')
})
