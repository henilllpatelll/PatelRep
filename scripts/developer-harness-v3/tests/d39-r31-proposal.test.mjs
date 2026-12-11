// D3.9 — the R-31 proposal ARTIFACT (publish / mark-ready delivery_target). INERT: digest-pinned in the manifest, applied ONLY to a disposable copy after the chain P8v2 -> P9 -> P11; the authoritative contract and evaluator are untouched.
// (Its own behavioural tests live INSIDE the patch as tests/d39-r31-delivery-target.test.mjs and run only in the integrated tree / the disposable copy.)
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { P8V2, P9, P11 } from '../orchestrator/sim/release-harness.mjs'
import { disposableCopy } from '../orchestrator/sim/delivery-harness.mjs'

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..'); const PROP = path.join(REPO, 'docs/developer-harness-v3/proposals')
const R31 = 'R31-d39-publish-ready-delivery-target-after-chain.patch'; const R31R1 = 'R31r1-d39-publish-ready-delivery-target-after-chain-rebased.patch'
const FILES = ['docs/developer-harness-v3/authority-contract.json', 'docs/developer-harness-v3/task-lifecycle.json', 'scripts/developer-harness-v3/authority/contract.mjs', 'scripts/developer-harness-v3/authority/evaluator.mjs', 'scripts/developer-harness-v3/authority/evidence.mjs',
  'scripts/developer-harness-v3/authority/migration-facts.mjs', 'scripts/developer-harness-v3/authority/policy-version.mjs', 'scripts/developer-harness-v3/authority/spend.mjs', 'scripts/developer-harness-v3/lib/canonical.mjs', 'scripts/developer-harness-v3/lib/paths.mjs',
  'scripts/developer-harness-v3/lifecycle/lifecycle.mjs', 'scripts/developer-harness-v3/orchestrator/issuer/key-custody.mjs', 'scripts/developer-harness-v3/tests/helpers.mjs', 'scripts/developer-harness-v3/tests/evaluator.test.mjs', 'scripts/developer-harness-v3/tests/security.test.mjs',
  'scripts/developer-harness-v3/orchestrator/delivery/controller.mjs', 'scripts/developer-harness-v3/ci/run-v3-suites.mjs', 'scripts/developer-harness-v3/tests/d34-evidence.test.mjs', 'scripts/developer-harness-v3/tests/d34-rem-f3-intents.test.mjs', 'scripts/developer-harness-v3/tests/d34-rem-f3b-verdicts.test.mjs']

test('R-31 artifact: digest-pinned, LF-only, recorded in the manifest as a PROPOSED patch that applies after P8v2 -> P9 -> P11, touches no V2 / workflow / hook path', () => {
  const buf = readFileSync(path.join(PROP, R31)); const sha = createHash('sha256').update(buf).digest('hex'); assert.equal(sha, 'b5b75796e1ce939e2f2c66cb017d6006309eed48bdc020c5c969b809168ce58f'); assert.ok(!buf.includes(13), 'LF only')
  const e = JSON.parse(readFileSync(path.join(PROP, 'manifest.json'), 'utf8')).proposals.find((p) => p.id === 'R31'); assert.equal(e.sha256, sha); assert.equal(e.file, R31); assert.equal(e.status, 'superseded'); assert.equal(e.superseded_by, 'R31r1'); assert.deepEqual(e.applies_after, ['P8v2', 'P9', 'P11']); assert.equal(e.integration_order, undefined, 'never integrated')
  const files = [...buf.toString('utf8').matchAll(/^diff --git a\/(\S+) b\//gm)].map((m) => m[1]); assert.equal(files.length, 10); for (const f of files) assert.doesNotMatch(f, /^(\.github|\.claude|docs\/developer-harness-v2|scripts\/developer-harness-v2)\//, f)
})

test('R-31 on a DISPOSABLE copy: applies in order after the chain and only then; the resulting contract keeps every existing check / evidence requirement and ADDS delivery_target (+ independent_review for publish); the AUTHORITATIVE contract and evaluator are unchanged', async () => {
  const live = JSON.parse(readFileSync(path.join(REPO, 'docs/developer-harness-v3/authority-contract.json'), 'utf8')).actions
  assert.ok(!live.publish_candidate_branch.checks.includes('delivery_target') && !live.mark_pull_request_ready.checks.includes('delivery_target'), 'the repository contract is not patched'); assert.doesNotMatch(readFileSync(path.join(REPO, 'scripts/developer-harness-v3/authority/evaluator.mjs'), 'utf8'), /publish_candidate_branch: Object\.freeze\(\['head_sha'\]\)/)
  // D3.9-R checkpoint 3: the APPLICABLE artifact is R31r1, a pure re-base of R31 onto the candidate (protected hunks byte-identical; manifest d39r_chain). R31 itself stays pinned above, byte for byte.
  assert.throws(() => disposableCopy([R31R1], FILES, 'dh39-r31-alone-'), 'NOT offered without the chain (it would invalidate the digest-pinned proposal-replay tests)')
  const t = disposableCopy([P8V2, P9, P11, R31R1], FILES, 'dh39-r31-chain-'); const c = JSON.parse(readFileSync(path.join(t, 'docs/developer-harness-v3/authority-contract.json'), 'utf8')).actions
  for (const a of ['publish_candidate_branch', 'mark_pull_request_ready']) { assert.ok(c[a].checks.includes('delivery_target')); for (const k of live[a].checks) assert.ok(c[a].checks.includes(k), `${a}: ${k} kept`); for (const k of live[a].required_evidence) assert.ok(c[a].required_evidence.includes(k), `${a}: ${k} kept`); assert.equal(c[a].class, live[a].class); assert.equal(c[a].requires_activation, true) }
  assert.ok(c.publish_candidate_branch.required_evidence.includes('independent_review'))
  const ev = await import(pathToFileURL(path.join(t, 'scripts/developer-harness-v3/authority/evaluator.mjs')).href); assert.equal(typeof ev.evaluate, 'function')
})
