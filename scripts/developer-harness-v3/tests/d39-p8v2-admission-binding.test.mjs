// D3.9 — D3.7 residual R-51 / F-7 (blocks P8 integration): P8 bound a production admission by `subject_sha` only, and compared `admission_digest` / `request_id` between two CONTROLLER-SUPPLIED values (the
// request params and the controller's own trusted facts). A controller could dispatch a request id (and claim a digest) the reader never admitted, as long as the target sha matched. The revised proposal P8v2
// (applied INSTEAD of P8; P8 is kept byte-for-byte) makes the evaluator check the PRESENTED, reader-signed admission evidence: subject sha + request id + admitted-document digest + the document link.
// SIMULATED: P8 and P8v2 run only on DISPOSABLE copies (labelled); the repository's authority files are untouched and every merge / release / recovery action stays inactive in the authoritative contract.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { rh, api, st, AUTHORITY_CONFIG } from './d37-helpers.mjs'
import { pathToFileURL } from 'node:url'
import { P8V2, P9, P11 } from '../orchestrator/sim/release-harness.mjs'
import { disposableCopy, reverseD39Chain } from '../orchestrator/sim/delivery-harness.mjs'
import { authorityState } from '../orchestrator/sim/authority-state.mjs'

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..'); const PROP = path.join(REPO, 'docs/developer-harness-v3/proposals')
const sha = (f) => createHash('sha256').update(readFileSync(path.join(PROP, f))).digest('hex')
const manifest = () => JSON.parse(readFileSync(path.join(PROP, 'manifest.json'), 'utf8'))
const FORGED_REQ = `v3-rel-${'e'.repeat(24)}`; const FORGED_DIGEST = 'e'.repeat(64)
const dispatches = (h) => h.production.s.ops.filter((o) => o.op === 'dispatch' && o.workflow.endsWith('production-release.yml'))

/** A COMPROMISED controller (modelled): it names a request id and an admission digest of its own choosing, consistently in the request params AND in the trusted facts it gives the evaluator, and skips its own validator. */
function compromise(h) {
  const facts = h.release.releaseFacts.bind(h.release); h.release.releaseFacts = async (t) => { const f = await facts(t); return f?.ok ? { ...f, facts: { ...f.facts, request_id: FORGED_REQ, admission_digest: FORGED_DIGEST } } : f }
  const effect = h.release.effects.effect.bind(h.release.effects); h.release.effects.effect = (id, action, key, p) => effect(id, action, action === 'production_release' ? `${key}:forged` : key, action === 'production_release' ? { ...p, request_id: FORGED_REQ, admission_digest: FORGED_DIGEST } : p)
  h.release.validator = () => async () => ({ ok: true })
}

// D3.9-F1 (doc 76 §4): the repository IS now the integrated authority, so "NOT applied to the repository" (a pre-integration fact) became its exact inverse. Both halves are kept: the pre-integration base (the D3.9 chain
// reversed on a copy, digest-verified) has neither P8 nor P8v2 — that is the HISTORICAL coverage — and the repository's own evaluator and contract carry P8v2's admission binding.
test('R-51 artifact: P8v2 is digest-pinned, LF-only, recorded in the manifest as superseding P8 (kept byte-for-byte with its digest), touches only P8\'s files, is ABSENT from the reconstructed pre-integration base and PRESENT in the integrated repository', () => {
  assert.equal(sha(P8V2), '33ef7d99a1e952b5042de1d539466c499da184a5392c83e2230f98010c0c1477'); assert.ok(!readFileSync(path.join(PROP, P8V2), 'utf8').includes('\r'))
  assert.equal(sha('P8-d37-merge-release-recovery-authority.patch'), 'a87f9802d9fe40d860a35bf9da9f7ec8ffe9a2cd58ebf4b652bf87f817830e49', 'the original P8 identity is preserved')
  const m = manifest(); const p8 = m.proposals.find((p) => p.id === 'P8'); const v2 = m.proposals.find((p) => p.id === 'P8v2')
  assert.equal(v2.sha256, sha(P8V2)); assert.equal(v2.file, P8V2); assert.equal(v2.status, 'proposed'); assert.equal(p8.sha256, 'a87f9802d9fe40d860a35bf9da9f7ec8ffe9a2cd58ebf4b652bf87f817830e49'); assert.equal(p8.superseded_by, 'P8v2'); assert.equal(p8.status, 'superseded')
  assert.deepEqual([...v2.touches].sort(), [...p8.touches].sort(), 'the same protected files as P8')
  const EV = 'scripts/developer-harness-v3/authority/evaluator.mjs'; const CT = 'docs/developer-harness-v3/authority-contract.json'
  const base = disposableCopy([], [EV, CT], 'dh39-p8v2-base-'); reverseD39Chain(base) // digest-verified back to the pinned pre-integration bytes
  const old = readFileSync(path.join(base, EV), 'utf8'); assert.ok(!old.includes('admissionMatches') && !old.includes('release_target'), 'historical: neither P8 nor P8v2 is in the pre-integration evaluator')
  assert.ok(!JSON.parse(readFileSync(path.join(base, CT), 'utf8')).admission_binding, 'historical: the pre-integration contract has no admission binding')
  const live = readFileSync(path.join(REPO, EV), 'utf8'); assert.ok(live.includes('admissionMatches') && live.includes('release_target'), 'integrated: the authoritative evaluator carries P8v2\'s admission binding')
  assert.equal(JSON.parse(readFileSync(path.join(REPO, CT), 'utf8')).admission_binding, 1, 'integrated: the authoritative contract declares admission_binding 1')
  assert.equal(authorityState(REPO).state, 'post_integration', 'and the checkout is recognized BY DIGEST as the integrated authority — the artifact above is the one that produced it')
})

test('R-51 chain reconciliation: P8v2 -> P9 -> P11 apply in order on a disposable copy and the resulting contract is valid (owner identity + admission binding); P8v2 and P8 are mutually exclusive (same hunks)', async () => {
  const files = ['docs/developer-harness-v3/authority-contract.json', 'docs/developer-harness-v3/task-lifecycle.json', 'scripts/developer-harness-v3/authority/contract.mjs', 'scripts/developer-harness-v3/authority/evaluator.mjs', 'scripts/developer-harness-v3/authority/evidence.mjs',
    'scripts/developer-harness-v3/authority/migration-facts.mjs', 'scripts/developer-harness-v3/authority/policy-version.mjs', 'scripts/developer-harness-v3/authority/spend.mjs', 'scripts/developer-harness-v3/lib/canonical.mjs', 'scripts/developer-harness-v3/lib/paths.mjs',
    'scripts/developer-harness-v3/lifecycle/lifecycle.mjs', 'scripts/developer-harness-v3/orchestrator/issuer/key-custody.mjs', 'scripts/developer-harness-v3/tests/helpers.mjs', 'scripts/developer-harness-v3/tests/evaluator.test.mjs', 'scripts/developer-harness-v3/tests/security.test.mjs']
  const t = disposableCopy([P8V2, P9, P11], files, 'dh39-p8v2-chain-')
  const contract = await import(pathToFileURL(path.join(t, 'scripts/developer-harness-v3/authority/contract.mjs')).href); const c = contract.loadContractFile(path.join(t, 'docs/developer-harness-v3/authority-contract.json'))
  assert.equal(c.admission_binding, 1); assert.deepEqual(c.evidence_types.owner_decision.issuers, ['owner'], 'P11 on top of P8v2'); assert.equal(c.delivery_bindings, 2)
  assert.throws(() => disposableCopy(['P8-d37-merge-release-recovery-authority.patch', P8V2], files, 'dh39-p8-p8v2-'), 'P8 and P8v2 never both')
})

// D3.9-R2 closeout (R-51, doc 72 §5): the historical GAP can only be shown on the reconstructed ORIGINAL P8, i.e. under the default (p8) configuration; under p8v2 / integrated no original-P8 harness exists (rh() returns the
// admission-bound authority), so that half does not apply there — and an obsolete historical P8 assertion must never stop the FIX half from executing on the ACTUAL authority (the integrated one included).
if (AUTHORITY_CONFIG === 'p8') {
  test('R-51 gap (historical P8 reconstruction only): a controller that dispatches a request id / digest the reader never admitted (same target sha) is AUTHORIZED under the original P8', async () => {
    const p8 = await rh({ config: 'p8' }); const a = api(p8); compromise(p8)
    await p8.drive({ until: () => dispatches(p8).length > 0 || !!p8.ledger.getSuspension(a) || st(p8, a) === 'blocked', maxRounds: 1200 })
    assert.equal(dispatches(p8).length, 1, 'original P8: the forged request was authorized and dispatched (the gap)'); assert.equal(dispatches(p8)[0].inputs.automation_source_run_id, FORGED_REQ); p8.close()
  })
}

test('R-51 fix: a controller that dispatches a request id / digest the reader never admitted (same target sha) is REFUSED by the admission-bound authority — P8v2, and under the integrated configuration the checkout\'s OWN integrated authority', async () => {
  const v2 = await rh({ config: 'p8v2' }); const b = api(v2); compromise(v2) // under DH3_AUTHORITY_CONFIG=integrated the harness runs on the integrated authority itself (nothing reconstructed)
  await v2.drive({ until: () => dispatches(v2).length > 0 || !!v2.ledger.getSuspension(b) || st(v2, b) === 'blocked', maxRounds: 1200 })
  assert.equal(dispatches(v2).length, 0, `${AUTHORITY_CONFIG}: nothing reached production`); const s = v2.ledger.getSuspension(b); assert.equal(s?.cause, 'RELEASE_AUTHORITY_DENIED')
  assert.match(JSON.stringify(s), /EVIDENCE\.(MISSING|NOT_PASSING):release_admission/, 'refused because the PRESENTED admission does not name that request / document'); v2.close()
})

test('R-51 honest flows under P8v2: the golden release and a retry under a NEW request id (a second, separately admitted request) both complete; each admission evidence names its own request id and document digest', async () => {
  const h = await rh({ config: 'p8v2' }); const a = api(h)
  assert.ok((await h.drive({ until: () => st(h, a) === 'completed' || !!h.ledger.getSuspension(a), maxRounds: 1200 })).done && st(h, a) === 'completed', `${st(h, a)} ${h.ledger.getSuspension(a)?.cause ?? ''}`)
  const adm = h.ledger.db.prepare("SELECT envelope_json FROM evidence WHERE evidence_type='release_admission'").all().map((r) => JSON.parse(r.envelope_json).payload); assert.equal(adm.length, 1)
  assert.equal(adm[0].request_id, dispatches(h)[0].inputs.automation_source_run_id); assert.match(adm[0].admission_digest, /^[0-9a-f]{64}$/); assert.equal(adm[0].idempotency_id, `rad-${adm[0].admission_digest.slice(0, 48)}`); h.close()
  const r = await rh({ config: 'p8v2', prod: { deployPlan: ['infra_before_production', 'ok'] } }); const b = api(r)
  assert.ok((await r.drive({ until: () => st(r, b) === 'completed' || !!r.ledger.getSuspension(b), maxRounds: 1500 })).done && st(r, b) === 'completed', `${st(r, b)} ${r.ledger.getSuspension(b)?.cause ?? ''}`)
  const d = dispatches(r); assert.equal(d.length, 2); const req = r.ledger.db.prepare("SELECT envelope_json FROM evidence WHERE evidence_type='release_admission' ORDER BY rowid").all().map((x) => JSON.parse(x.envelope_json).payload.request_id)
  assert.deepEqual(req, d.map((x) => x.inputs.automation_source_run_id), 'one admission per request id, each bound to the request it authorized'); r.close()
})
