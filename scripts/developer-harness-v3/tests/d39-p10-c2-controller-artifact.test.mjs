// Proposal P10 controller companion C2: the controller keeps the READER'S signature with each admission and sends the reader-signed admission as the
// workflow input `admission_artifact`; the simulated workflows (scenario p10Verifier) run the REAL scripts/production-v3-request.mjs verifier on it.
// Simulated and labelled: every reader document says `simulated: true`, which the verifier checks LAST, so a run is accepted only when that is its SOLE
// refusal (P10.SIMULATED_ADMISSION_REFUSED) — every other check (App, attempt, signature under the policy's reader keys, binding, expiry, blob, dedupe) ran for real.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { digestOf } from '../lib/canonical.mjs'
import { decodeAdmissionArtifact } from '../../production-v3-request.mjs'
import { MAX_ADMISSION_ARTIFACT_BYTES, artifactMatchesKept, encodeAdmissionArtifact } from '../orchestrator/release/admission-artifact.mjs'
import { artifactBound, p10Artifact } from '../orchestrator/release/release-controller.mjs'
import { rh, api, st, stopped, prodDispatches } from './d37-helpers.mjs'
import { PRE_W8_RELEASE_CONTRACT } from '../orchestrator/sim/release-harness.mjs'

const one = (h, sql, ...a) => h.ledger.db.prepare(sql).get(...a)
const relRuns = (h) => h.production.s.runs.filter((x) => x.workflow.endsWith('production-release.yml'))
const ev = (h, x) => h.production.s.artifacts[x.id]?.['production-release-evidence'] ?? h.production.s.artifacts[x.id]?.['production-rollback-evidence']
const decode = (b64) => JSON.parse(Buffer.from(b64, 'base64').toString('utf8'))

test('P10 C2 release: the dispatch carries the kept reader-signed admission; the REAL workflow verifier passes every check but the (labelled) simulation flag; the release completes', async () => {
  const h = await rh({ p10: true, prod: { p10Verifier: true } }); const a = api(h)
  const r = await h.drive({ until: () => st(h, a) === 'completed' || stopped(h, a), maxRounds: 2500 }); assert.ok(r.done && st(h, a) === 'completed', `${st(h, a)} ${h.ledger.getSuspension(a)?.cause ?? ''}`)
  const d = prodDispatches(h, 'production-release.yml'); assert.equal(d.length, 1)
  const art = d[0].inputs.admission_artifact; assert.equal(typeof art, 'string'); assert.equal(decodeAdmissionArtifact(art).ok, true, 'the verifier\'s own strict decoder accepts it')
  const intent = one(h, "SELECT params_json FROM action_intents WHERE action='production_release' ORDER BY created_at DESC LIMIT 1"); const p = JSON.parse(intent.params_json)
  assert.equal(digestOf(decode(art).document), p.admission_digest, 'the artifact is the admission the evaluator authorized'); assert.equal(d[0].inputs.admission_valid_until, String(decode(art).document.valid_until))
  assert.equal(relRuns(h)[0].p10, 'P10.SIMULATED_ADMISSION_REFUSED', 'the real verifier ran to its LAST check'); assert.equal(one(h, 'SELECT state FROM releases').state, 'verified_healthy')
  const kept = JSON.parse(h.ledger.meta(`release_admission:${one(h, 'SELECT release_id FROM releases').release_id}`) ?? 'null'); assert.ok(kept === null || kept.document_signature, 'a kept admission carries its signature'); h.close()
})

test('P10 C2 rollback: the V3 recovery request carries its reader-signed recovery admission and the real verifier accepts it up to the simulation flag; the release is recovered', async () => {
  const h = await rh({ p10: true, prod: { deployPlan: ['smoke_fail'], autoRollbackEnabled: false, p10Verifier: true } }); const a = api(h); void a
  await h.drive({ until: () => ['recovered', 'suspended'].includes(one(h, 'SELECT state FROM releases')?.state), maxRounds: 4000 })
  assert.equal(one(h, 'SELECT state FROM releases').state, 'recovered')
  const rb = prodDispatches(h, 'production-rollback.yml'); assert.equal(rb.length, 1); const doc = decode(rb[0].inputs.admission_artifact).document
  assert.equal(doc.kind, 'recovery_admission'); assert.equal(doc.request_id, rb[0].inputs.automation_source_run_id); assert.match(doc.target_sha, /^[0-9a-f]{40}$/)
  const run = h.production.s.runs.find((x) => x.workflow.endsWith('production-rollback.yml')); assert.equal(run.p10, 'P10.SIMULATED_ADMISSION_REFUSED'); assert.equal(ev(h, run).disposition, 'restored'); h.close()
})

test('P10 C2 negative: an artifact altered in transit is refused by the real verifier (P10.SIGNATURE_INVALID) before any production access', async () => {
  const h = await rh({ p10: true, prod: { p10Verifier: true } }); const a = api(h); void a; const real = h.production.dispatch.bind(h.production)
  h.production.dispatch = (wf, inputs, o) => { const x = decode(inputs.admission_artifact); x.document.release_id = 'rel-forged'; return real(wf, { ...inputs, admission_artifact: Buffer.from(JSON.stringify(x)).toString('base64') }, o) }
  const before = JSON.stringify(h.production.s.runtime); const releases = h.production.s.releases.length
  await h.drive({ until: () => relRuns(h).some((x) => x.status === 'completed'), maxRounds: 2500 }); h.production.tick()
  const run = relRuns(h).find((x) => x.status === 'completed'); assert.ok(run); assert.equal(run.p10, 'P10.SIGNATURE_INVALID'); assert.equal(ev(h, run).refusal, 'P10.SIGNATURE_INVALID')
  assert.equal(ev(h, run).mutations.api, 'not_started'); assert.equal(JSON.stringify(h.production.s.runtime), before, 'production untouched'); assert.equal(h.production.s.releases.length, releases); h.close()
})

test('P10 C2 negative: a request id dispatched twice is refused by the real verifier\'s deduplication (the later run sees the earlier one)', async () => {
  const h = await rh({ p10: true, prod: { p10Verifier: true } }); const a = api(h); void a; const real = h.production.dispatch.bind(h.production); let twice = false
  h.production.dispatch = (wf, inputs, o) => { const id = real(wf, inputs, o); if (!twice && wf.endsWith('production-release.yml')) { twice = true; real(wf, inputs, o) } return id }
  await h.drive({ until: () => relRuns(h).filter((x) => x.status === 'completed').length >= 2, maxRounds: 2500 }); h.production.tick()
  const [first, second] = relRuns(h); assert.equal(first.p10, 'P10.REQUEST_DUPLICATE_PENDING', 'the earlier run sees the pending duplicate and refuses'); assert.equal(second.p10, 'P10.REQUEST_ALREADY_SEEN', 'the replay sees the earlier run')
  assert.equal(relRuns(h).filter((x) => ev(h, x)?.disposition === 'released').length, 0, 'neither duplicate deploys'); h.close()
})

/** Intercepts the first effect of `action` and runs the controller's own exact-target validator on the real params, a forged artifact and a missing one. */
const probeValidator = (h, action) => {
  const real = h.release.effects.effect.bind(h.release.effects); const seen = { done: false }
  h.release.effects.effect = async (...args) => {
    if (args[1] === action && !seen.done) {
      seen.done = true; const p = args[3]; const t = h.ledger.getTask(args[0]); const v = h.release.validator(action)
      const x = decode(p.admission_artifact); x.document.target_sha = 'f'.repeat(40); const forged = Buffer.from(JSON.stringify(x)).toString('base64'); const { admission_artifact: _drop, ...missing } = p
      Object.assign(seen, { ok: await v(p, t), forged: await v({ ...p, admission_artifact: forged }, t), missing: await v(missing, t), other: await v({ ...p, admission_artifact: Buffer.from(JSON.stringify({ document: x.document, document_signature: decode(p.admission_artifact).document_signature })).toString('base64') }, t) })
    }
    return real(...args)
  }
  return seen
}
test('P10 C2 validator: the authorized intent may carry ONLY the kept reader-signed admission — a forged, substituted or missing artifact is refused at the dispatch boundary', async () => {
  const h = await rh({ p10: true, prod: { p10Verifier: true } }); const a = api(h); const seen = probeValidator(h, 'production_release')
  await h.drive({ until: () => seen.done || stopped(h, a), maxRounds: 2500 }); assert.ok(seen.done)
  assert.equal(seen.ok.ok, true, 'the real params pass'); assert.equal(seen.forged.code, 'RELEASE.ADMISSION_ARTIFACT_MISMATCH'); assert.equal(seen.missing.code, 'RELEASE.ADMISSION_ARTIFACT_MISMATCH'); assert.equal(seen.other.code, 'RELEASE.ADMISSION_ARTIFACT_MISMATCH'); h.close()
  const g = await rh({ p10: true, prod: { deployPlan: ['smoke_fail'], autoRollbackEnabled: false, p10Verifier: true } }); const b = api(g); void b; const s2 = probeValidator(g, 'production_recovery')
  await g.drive({ until: () => s2.done || ['recovered', 'suspended'].includes(one(g, 'SELECT state FROM releases')?.state), maxRounds: 4000 }); assert.ok(s2.done)
  assert.equal(s2.ok.ok, true); assert.equal(s2.forged.code, 'RECOVERY.ADMISSION_ARTIFACT_MISMATCH'); assert.equal(s2.missing.code, 'RECOVERY.ADMISSION_ARTIFACT_MISMATCH'); g.close()
})

test('P10 C2 without the P10 contract: no artifact (today\'s workflows have no such input) and nothing about the dispatch changes', async () => {
  const h = await rh({ contract: PRE_W8_RELEASE_CONTRACT }); const a = api(h) // W8: the repository contract now pins P10; the pre-P10 contract is modelled explicitly
  const r = await h.drive({ until: () => st(h, a) === 'completed' || stopped(h, a), maxRounds: 2500 }); assert.ok(r.done && st(h, a) === 'completed')
  const d = prodDispatches(h, 'production-release.yml'); assert.equal(d.length, 1); assert.equal(Object.hasOwn(d[0].inputs, 'admission_artifact'), false); assert.equal(Object.hasOwn(d[0].inputs, 'admission_valid_until'), false); h.close()
})

test('P10 C2 pure rules: encode/match bind the artifact to exactly the kept admission and its signature; the validator requires it exactly under P10', () => {
  const document = { kind: 'release_admission', valid_until: 5, request_id: 'v3-rel-' + '0'.repeat(24), target_sha: 'a'.repeat(40) }; const sig = { alg: 'ed25519', key_id: 'reader-1', value: 'A'.repeat(86) + '==' }
  const kept = { document, digest: digestOf(document), evidence_id: 'e1', document_signature: sig }
  const art = encodeAdmissionArtifact(kept); assert.equal(typeof art, 'string'); assert.equal(artifactMatchesKept(art, kept), true); assert.deepEqual(decodeAdmissionArtifact(art).document, document)
  assert.equal(encodeAdmissionArtifact({ ...kept, document_signature: undefined }), null, 'no signature kept: nothing to send (re-admit)')
  assert.equal(encodeAdmissionArtifact({ ...kept, digest: 'f'.repeat(64) }), null, 'a kept digest that does not match its document')
  assert.equal(encodeAdmissionArtifact({ ...kept, document: { ...document, pad: 'x'.repeat(MAX_ADMISSION_ARTIFACT_BYTES) } , digest: digestOf({ ...document, pad: 'x'.repeat(MAX_ADMISSION_ARTIFACT_BYTES) }) }), null, 'never larger than the workflow accepts')
  const other = encodeAdmissionArtifact({ ...kept, document: { ...document, target_sha: 'b'.repeat(40) }, digest: digestOf({ ...document, target_sha: 'b'.repeat(40) }) })
  assert.equal(artifactMatchesKept(other, kept), false, 'another document'); assert.equal(artifactMatchesKept(encodeAdmissionArtifact({ ...kept, document_signature: { ...sig, value: 'B'.repeat(86) + '==' } }), kept), false, 'another signature')
  assert.equal(artifactMatchesKept(encodeAdmissionArtifact({ ...kept, document_signature: { ...sig, key_id: 'reader-2' } }), kept), false, 'another key id')
  for (const bad of ['', `${art} `, `${art}=`, `${art.slice(0, -4)}`, Buffer.from('[]').toString('base64'), Buffer.from(JSON.stringify({ document, document_signature: { ...sig, extra: 1 } })).toString('base64')]) assert.equal(artifactMatchesKept(bad, kept), false, bad.slice(-10))
  assert.equal(p10Artifact({ ...kept, document: { ...document, valid_until: undefined } }), undefined, 'not P10: no artifact'); assert.equal(p10Artifact(kept), art)
  assert.equal(artifactBound({ admission_artifact: art }, kept), true); assert.equal(artifactBound({}, kept), false, 'P10 requires the artifact'); assert.equal(artifactBound({ admission_artifact: other }, kept), false)
  const legacy = { ...kept, document: { kind: 'release_admission' } }; assert.equal(artifactBound({}, legacy), true); assert.equal(artifactBound({ admission_artifact: art }, legacy), false, 'never an artifact outside P10')
})
