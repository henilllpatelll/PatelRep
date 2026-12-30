// Gate batch (doc 84 §5) — the merger and the publisher verify signed approval THEMSELVES: exact evidence types, authentic, fresh, passing, bound to the pull request, head, tree, base and reader-signed package.
// Hermetic: synthetic keys and policy, a fake GitHub, no network.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { cpSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { APPROVAL_EVIDENCE, MAX_EFFECT_ARGS_BYTES, PACKAGE_DOMAIN, buildEffectArgs, collectApproval, createApprovalVerifier, isApprovalVerifier } from '../orchestrator/delivery/approval.mjs'
import { PACKAGE_DOMAIN as ISSUER_DOMAIN, PUBLISHER_AUTHOR } from '../orchestrator/issuer/delivery-issuer.mjs'
import { secretMaterialProblems } from '../orchestrator/live/custody.mjs'
import { brokerHandlersOfAnyMilestone, createBrokerHandlers } from '../transports/github/broker-handlers.mjs'
import { createGitHubClient } from '../transports/github/github-client.mjs'
import { createPublicKey, verify as verifySignature } from 'node:crypto'
import { canonicalize, digestOf } from '../lib/canonical.mjs'
import { buildPolicy, makeKeys, iso } from './helpers.mjs'
import { evaluate } from '../authority/evaluator.mjs'
import { AT, approvalWorld } from './support/approval-fixture.mjs'
import { observeEffect } from '../orchestrator/delivery/effect-subjects.mjs'
import { DeliveryController } from '../orchestrator/delivery/controller.mjs'
import { rh, api, toMergeEligible, ghOps, intentsOf, st, tmp } from './d37-helpers.mjs'
import { branchFor } from '../orchestrator/delivery/state.mjs'
import { MAX_POLICY_TTL_MS, SIGNED_POLICY_SCHEMA, SIGNED_POLICY_VERSION, buildPolicyBundle, loadSignedPolicy, policyRevision } from '../authority/contract.mjs'
import { testTrustRoot } from '../authority/trust-root.mjs'
import { TEST_ROOT_KEY_ID, keyPair, signStatement } from './support/signed-policy.mjs'

const SHA = (c) => c.repeat(40)
const REPO = 'acme/widgets'
const F = Object.freeze({ repository: REPO, number: 7, branch: 'dh3/task-1', head_sha: SHA('b'), tree_sha: SHA('d'), main_sha: SHA('a') })
const reply = (status, json) => new Response(JSON.stringify(json), { status, headers: { 'content-type': 'application/json' } })
/** fake GitHub showing exactly `f`; `writes` records every effect. */
function github(f = F, { pr = {} } = {}) {
  const writes = []
  const fetchImpl = async (url, o = {}) => {
    const p = new URL(url).pathname.replace(`/repos/${REPO}`, ''); const m = o.method ?? 'GET'
    if (m !== 'GET') writes.push(`${m} ${p}`)
    if (m === 'GET' && p === '/pulls/7') return reply(200, { number: 7, state: 'open', node_id: 'PR_node7', head: { ref: f.branch, sha: f.head_sha, repo: { full_name: REPO } }, base: { ref: 'main', repo: { full_name: REPO } }, ...pr })
    if (p === `/git/commits/${f.head_sha}`) return reply(200, { sha: f.head_sha, tree: { sha: f.tree_sha } })
    if (p === '/git/ref/heads/main') return reply(200, { object: { sha: f.main_sha } })
    if (p === '/pulls/7/merge') return reply(200, { merged: true, sha: SHA('e') })
    if (p === `/git/commits/${SHA('e')}`) return reply(200, { parents: [{ sha: f.main_sha }, { sha: f.head_sha }] })
    if (p === '/graphql') return reply(200, { data: { markPullRequestReadyForReview: { pullRequest: { number: 7, isDraft: false } } } })
    return reply(404, {})
  }
  return { writes, client: createGitHubClient({ repository: REPO, token: async () => `ghs_${'T'.repeat(36)}`, fetchImpl }) }
}
const OPS = { merge_pull: ['merge', 'merger', (a) => ({ number: 7, sha: F.head_sha, merge_method: 'merge', approval: a })], mark_ready: ['publisher', 'publisher', (a) => ({ number: 7, approval: a })] }
async function run(op, w, a, f = F, o = {}) { const g = github(f, o); const [role, port, args] = OPS[op]; const h = (role === 'publisher' ? createBrokerHandlers : brokerHandlersOfAnyMilestone)({ role, client: g.client, approvals: w.verifier }); try { return { r: await h[port][op](args(a), {}), writes: g.writes } } catch (e) { return { e, writes: g.writes } } }
async function refused(op, w, a, code, f, o) { const x = await run(op, w, a, f, o); assert.equal(x.e?.code, `BROKER.REFUSED:${op.toUpperCase()}.${code}`.slice(0, 80), code); assert.equal(x.e.certain, true, 'a certain refusal'); assert.deepEqual(x.writes, [], `${code}: nothing was written`) }

test('BROKER APPROVAL: a complete signed approval of the exact head is accepted by both brokers; without a verifier under a SIGNED policy neither broker is built', async () => {
  const w = approvalWorld(F)
  const m = await run('merge_pull', w, w.approval('merge_pull')); assert.equal(m.e, undefined, m.e?.code); assert.equal(m.r.body.merged, true); assert.deepEqual(m.writes, ['PUT /pulls/7/merge'])
  const r = await run('mark_ready', w, w.approval('mark_ready')); assert.equal(r.e, undefined, r.e?.code); assert.deepEqual(r.r.body, { number: 7 }); assert.deepEqual(r.writes, ['POST /graphql'])
  // mark_ready is judged against the package's base, not live main: main may have moved since (a merge may not)
  const moved = { ...F, main_sha: SHA('f') }; assert.equal((await run('mark_ready', w, w.approval('mark_ready'), moved)).e, undefined); await refused('merge_pull', w, w.approval('merge_pull'), 'APPROVAL.MAIN_MOVED', moved)
  const { client } = github()
  for (const role of ['merge', 'publisher']) for (const approvals of [undefined, null, {}, { verify: () => ({ ok: true }) }, { ...w.verifier }]) assert.throws(() => brokerHandlersOfAnyMilestone({ role, client, approvals }), (e) => e.code === 'BROKER.NO_APPROVAL_VERIFIER' && e.certain === true)
  assert.equal(isApprovalVerifier(w.verifier), true); assert.throws(() => createApprovalVerifier({ policy: buildPolicy().policy }), /APPROVAL\.POLICY_NOT_SIGNED/, 'a merely loaded policy'); assert.throws(() => createApprovalVerifier({ policy: { ...w.policy } }), /APPROVAL\.POLICY_NOT_SIGNED/, 'a copy'); assert.throws(() => createApprovalVerifier(), /APPROVAL\.POLICY_NOT_SIGNED/)
  assert.ok(brokerHandlersOfAnyMilestone({ role: 'production_release', client }).releaser, 'the dispatch brokers send nothing and need none')
})

test('BROKER APPROVAL: exactly the required evidence types, one envelope each — missing, duplicate, extra and unknown refuse with nothing sent', async () => {
  const w = approvalWorld(F)
  for (const op of Object.keys(OPS)) {
    const good = w.approval(op)
    for (const type of APPROVAL_EVIDENCE[op]) {
      await refused(op, w, { ...good, evidence: good.evidence.filter((e) => e.payload.evidence_type !== type) }, `APPROVAL.MISSING_${type.toUpperCase()}`)
      await refused(op, w, { ...good, evidence: [...good.evidence, good.evidence.find((e) => e.payload.evidence_type === type)] }, 'APPROVAL.EVIDENCE_DUPLICATE')
    }
    for (const type of ['test_results', 'publication_receipt', 'task_authority']) await refused(op, w, { ...good, evidence: [...good.evidence, w.env(type)] }, 'APPROVAL.EVIDENCE_UNEXPECTED')
    for (const bad of [undefined, null, {}, 'x', { ...good, extra: 1 }, { ...good, evidence: {} }]) await refused(op, w, bad, 'APPROVAL.MALFORMED')
  }
  assert.deepEqual(APPROVAL_EVIDENCE, { merge_pull: ['delivery_verification', 'independent_review', 'security_review', 'ci_gate', 'staging_gate'], mark_ready: ['independent_review', 'security_review', 'ci_gate'], push_ref: ['test_results', 'independent_review', 'security_review'] })
  const none = await run('merge_pull', w, w.approval('merge_pull')); assert.equal(none.e, undefined)
  const g = github(); const h = brokerHandlersOfAnyMilestone({ role: 'merge', client: g.client, approvals: w.verifier }); await assert.rejects(h.merger.merge_pull({ number: 7, sha: F.head_sha, merge_method: 'merge' }, {}), /MERGE_PULL\.ARGS/)
})

test('BROKER APPROVAL: a validly signed envelope that does not PASS, is stale, forged, from another key, task, fence, base, head or tree refuses; the two reviews must be different sessions', async () => {
  const w = approvalWorld(F); const types = APPROVAL_EVIDENCE.merge_pull
  for (const t of types) {
    const N = t.toUpperCase()
    await refused('merge_pull', w, w.approval('merge_pull', { over: { [t]: { verdict: 'fail' } } }), `APPROVAL.NOT_PASSING_${N}`)
    await refused('merge_pull', w, w.approval('merge_pull', { over: { [t]: { findings: [{ id: 'f-1', severity: 'high', resolved: false }] } } }), `APPROVAL.NOT_PASSING_${N}`)
    for (const over of [{ expires_at: iso(AT - 1) }, { task_id: 'task-2' }, { fencing_token: 6 }, { base_sha: SHA('9') }, { candidate_sha: SHA('9') }, { tree_digest: SHA('9') }, { repository: 'acme/other' }, { policy_revision: 'f'.repeat(64) }]) await refused('merge_pull', w, w.approval('merge_pull', { over: { [t]: over } }), `APPROVAL.INVALID_${N}`)
    const a = w.approval('merge_pull'); const i = a.evidence.findIndex((e) => e.payload.evidence_type === t); a.evidence[i] = { ...a.evidence[i], payload: { ...a.evidence[i].payload, nonce: 'n-forged' } }; await refused('merge_pull', w, a, `APPROVAL.INVALID_${N}`)
  }
  const foreign = approvalWorld(F, { keys: makeKeys() }); await refused('merge_pull', w, foreign.approval('merge_pull'), 'APPROVAL.PACKAGE_SIGNATURE')
  for (const op of Object.keys(OPS)) await refused(op, w, w.approval(op, { over: { security_review: { context_id: 'ctx-same' }, independent_review: { context_id: 'ctx-same' } } }), 'APPROVAL.REVIEWS_SHARE_CONTEXT')
  // an envelope that is valid on its own but is not the one the package names
  const other = w.approval('merge_pull'); other.evidence[1] = w.env('independent_review'); await refused('merge_pull', w, other, 'APPROVAL.NOT_IN_PACKAGE_INDEPENDENT_REVIEW')
  await refused('merge_pull', w, w.approval('merge_pull', { over: { delivery_verification: { idempotency_id: `dvp-${'0'.repeat(48)}` } } }), 'APPROVAL.VERIFICATION_NOT_THIS_PACKAGE')
})

test('BROKER APPROVAL: the package is reader-signed, never simulated, and names THIS pull request, branch, head, tree and base; the facts are the broker\'s own reads', async () => {
  const w = approvalWorld(F)
  for (const op of Object.keys(OPS)) {
    for (const [pkg, code] of [[{ simulated: true }, 'PACKAGE_SIMULATED'], [{ pr_number: 8 }, 'PACKAGE_NOT_THIS_PULL'], [{ branch: 'dh3/task-2' }, 'PACKAGE_NOT_THIS_PULL'], [{ candidate_sha: SHA('9') }, 'PACKAGE_NOT_THIS_PULL'], [{ tree_digest: SHA('9') }, 'PACKAGE_NOT_THIS_PULL'],
      [{ main_at_verification: SHA('9') }, 'PACKAGE_BASE'], [{ repository: 'acme/other' }, 'PACKAGE_POLICY'], [{ policy_revision: 'f'.repeat(64) }, 'PACKAGE_POLICY'], [{ version: 2 }, 'PACKAGE_MALFORMED'], [{ extra: 1 }, 'PACKAGE_MALFORMED']]) await refused(op, w, w.approval(op, { pkg }), `APPROVAL.${code}`)
    const tampered = w.approval(op); tampered.package = { ...tampered.package, verified_at: AT - 1 }; await refused(op, w, tampered, 'APPROVAL.PACKAGE_SIGNATURE')
    await refused(op, w, w.approval(op, { signer: 'k-independent_reviewer' }), 'APPROVAL.PACKAGE_SIGNATURE') // a valid signature of another identity
    await refused(op, w, w.approval(op), 'APPROVAL.PACKAGE_NOT_THIS_PULL', { ...F, tree_sha: SHA('9') })
    await refused(op, w, w.approval(op), 'NOT_A_V3_PULL', F, { pr: { state: 'closed' } })
  }
  await refused('merge_pull', w, w.approval('merge_pull'), 'HEAD_MODIFIED', { ...F, head_sha: SHA('9') }); await refused('mark_ready', w, w.approval('mark_ready'), 'APPROVAL.PACKAGE_NOT_THIS_PULL', { ...F, head_sha: SHA('9') })
  let now = AT; const late = approvalWorld(F, { clock: () => now }); now = late.policy.signed.expires_at + 1; await refused('merge_pull', late, late.approval('merge_pull'), 'APPROVAL.POLICY_EXPIRED')
  assert.deepEqual(w.verifier.verify('merge_pull', w.approval('merge_pull'), { ...F, main_sha: null }), { ok: false, code: 'FACTS' }); assert.deepEqual(w.verifier.verify('create_pull', {}, F), { ok: false, code: 'OPERATION' })
})

test('APPROVAL PLUMBING: the controllers attach the held package and its envelopes in the ARGUMENTS only (never the intent parameters); an unbuildable or oversized request is a proven non-dispatch', async () => {
  const h = await rh(); const a = api(h, 'a'); await toMergeEligible(h, a); const L = h.ledger
  await h.drive({ until: () => ghOps(h, 'merge_pull').length > 0, maxRounds: 400 })
  for (const [op, action] of [['mark_ready', 'mark_pull_request_ready'], ['merge_pull', 'merge_pull_request']]) {
    const sent = ghOps(h, op)[0].args; assert.deepEqual(sent.approval.evidence.map((e) => e.payload.evidence_type), [...APPROVAL_EVIDENCE[op]], op); assert.equal(sent.approval.package.candidate_sha, L.getTask(a).head_sha ?? sent.approval.package.candidate_sha)
    assert.deepEqual(secretMaterialProblems({ args: sent }), [], 'the IPC client does not mistake an approval for a secret'); assert.ok(Buffer.byteLength(JSON.stringify(sent)) < MAX_EFFECT_ARGS_BYTES)
    for (const i of intentsOf(h, action)) assert.ok(!/approval|envelope|signature/.test(i.params_json), 'never in the intent parameters')
  }
  h.close()
  assert.deepEqual(buildEffectArgs(() => ({ a: 1 })), { ok: true, args: { a: 1 } }); assert.deepEqual(buildEffectArgs(() => ({ a: 'x'.repeat(MAX_EFFECT_ARGS_BYTES) })), { ok: false, code: 'DELIVERY.EFFECT_ARGS_TOO_LARGE' })
  assert.deepEqual(buildEffectArgs(() => collectApproval(null, 'merge_pull', 'a', null)), { ok: false, code: 'DELIVERY.APPROVAL_PACKAGE_MISSING' })
  const empty = { db: { prepare: () => ({ all: () => [], get: () => undefined }) } }; assert.throws(() => collectApproval(empty, 'mark_ready', 'a', { package: { evidence: [] }, package_digest: 'x', signature: {} }), /DELIVERY\.APPROVAL_EVIDENCE_MISSING:independent_review/)
  assert.equal(PACKAGE_DOMAIN, ISSUER_DOMAIN, 'one signing domain')
  for (const f of ['../orchestrator/live/adapter-ports.mjs', '../transports/account-service.mjs']) assert.match(readFileSync(new URL(f, import.meta.url), 'utf8'), /MAX_ARGS_BYTES = 64 \* 1024/, `${f}: the same bound`)
})

const HUGE = { big: 'x'.repeat(MAX_EFFECT_ARGS_BYTES) }
const oversizeMerge = (h) => { const real = h.merge.effects.api; h.merge.effects.api = { merge_pull_request: { ...real.merge_pull_request, args: () => HUGE } }; return () => { h.merge.effects.api = real } }
const budget = (h, task, stage) => h.ledger.db.prepare('SELECT attempts, exhausted FROM retry_budgets WHERE task_id=? AND stage=?').all(task, stage).map((r) => ({ ...r }))

test('APPROVAL CONTENT: what the controller really sends has the shape, digests, verification id and package signature the broker checks; only its simulated origin is refused', async () => {
  const h = await rh(); const a = api(h, 'a'); await toMergeEligible(h, a); await h.drive({ until: () => ghOps(h, 'merge_pull').length > 0, maxRounds: 400 })
  const w = approvalWorld(F)
  for (const op of ['mark_ready', 'merge_pull']) {
    const { package: pkg, package_signature: sig, evidence } = ghOps(h, op)[0].args.approval
    for (const e of evidence) {
      if (e.payload.evidence_type === 'delivery_verification') { assert.equal(e.payload.idempotency_id, `dvp-${digestOf(pkg).slice(0, 48)}`); continue }
      const named = pkg.evidence.filter((x) => x.type === e.payload.evidence_type); assert.equal(named.length, 1); assert.equal(named[0].evidence_id, e.payload.evidence_id); assert.equal(named[0].digest, digestOf(e.payload), `${op} ${named[0].type}`)
    }
    const key = h.policy.trusted_keys[sig.key_id]; assert.equal(key.identity, 'delivery_verifier'); assert.equal(sig.alg, 'ed25519')
    assert.ok(verifySignature(null, Buffer.from(`${PACKAGE_DOMAIN}${canonicalize(pkg)}`, 'utf8'), createPublicKey({ key: Buffer.from(key.public_key, 'base64'), format: 'der', type: 'spki' }), Buffer.from(sig.value, 'base64')), 'the reader really signed this package')
    const contexts = evidence.filter((e) => /_review$/.test(e.payload.evidence_type)).map((e) => e.payload.context_id); assert.equal(new Set(contexts).size, 2, 'two review sessions')
    // past the shape checks, refused ONLY for its origin: a live broker never accepts a simulated package
    const facts = { repository: pkg.repository, number: pkg.pr_number, branch: pkg.branch, head_sha: pkg.candidate_sha, tree_sha: pkg.tree_digest, main_sha: pkg.main_at_verification }
    assert.deepEqual(w.verifier.verify(op, { package: pkg, package_signature: sig, evidence }, facts), { ok: false, code: 'PACKAGE_SIMULATED' })
  }
  h.close()
})

test('UNBUILDABLE REQUEST (merge): an oversized request is never sent, never uncertain and BOUNDED — the task is suspended when the retry budget is used up, not polled forever', async () => {
  const h = await rh(); const a = api(h, 'a'); await toMergeEligible(h, a); oversizeMerge(h)
  const r = await h.drive({ until: () => !!h.ledger.getSuspension(a), maxRounds: 400 }); assert.ok(r.done, 'it stops')
  assert.equal(ghOps(h, 'merge_pull').length, 0); assert.ok(intentsOf(h, 'merge_pull_request').every((i) => i.status === 'intended' && i.dispatched_at === null), 'a proven non-dispatch')
  const s = h.ledger.getSuspension(a); assert.equal(s.cause, 'MERGE_REQUEST_UNBUILDABLE'); assert.deepEqual(s.diagnostics.failure_fingerprints, [{ attempts: 3, fingerprint: 'DELIVERY.EFFECT_ARGS_TOO_LARGE', stage: 'merge:request' }], 'after exactly three attempts'); assert.equal(st(h, a), 'technical_suspension'); h.close()
})

test('UNBUILDABLE REQUEST (retry): a proven-absent intent keeps its status, every attempt counts against its budget, and no superseding intent is created', async () => {
  const h = await rh(); const a = api(h, 'a'); await toMergeEligible(h, a); const restore = oversizeMerge(h)
  await h.drive({ until: () => intentsOf(h, 'merge_pull_request').length > 0, maxRounds: 400 }); const id = intentsOf(h, 'merge_pull_request')[0].intent_id
  h.ledger.db.prepare("UPDATE action_intents SET status='reconciled_absent' WHERE intent_id=?").run(id) // test-only: as if an earlier send had been proven absent
  const now = () => intentsOf(h, 'merge_pull_request').find((i) => i.intent_id === id); const max = h.merge.effects.cfg.maxEffectAttempts
  for (let n = 1; n <= max; n += 1) { const r = await h.merge.effects.resume(now()); assert.equal(r.status, 'refused'); assert.equal(r.unbuildable, true); assert.equal(r.code, 'DELIVERY.EFFECT_ARGS_TOO_LARGE'); assert.equal(now().status, 'reconciled_absent', 'never moved back to intended'); assert.equal(Number(h.ledger.meta(`effect_attempts:${id}`)), n) }
  restore(); assert.equal((await h.merge.effects.resume(now())).status, 'exhausted', 'the attempt budget still holds'); assert.equal(intentsOf(h, 'merge_pull_request').length, 1); assert.equal(ghOps(h, 'merge_pull').length, 0); h.close()
})

test('UNBUILDABLE REQUEST (mark ready): refused before sending and counted; a draft whose package went stale gets a FRESH package first and spends no retry budget', async () => {
  const h = await rh(); const a = api(h, 'a'); const D = h.delivery; const real = D.ensureReady; D.ensureReady = async () => null; await toMergeEligible(h, a); D.ensureReady = real; const L = h.ledger
  assert.equal(ghOps(h, 'mark_ready').length, 0, 'still a draft'); const t = L.getTask(a); const key = `delivery_package:${a}:${t.head_sha}`; const held = L.meta(key)
  L.db.prepare('DELETE FROM meta WHERE key=?').run(key); const r = await D.ensureReady(t)
  assert.deepEqual({ status: r.status, code: r.code, unbuildable: r.unbuildable }, { status: 'refused', code: 'DELIVERY.APPROVAL_PACKAGE_MISSING', unbuildable: true }); assert.equal(ghOps(h, 'mark_ready').length, 0)
  assert.ok(intentsOf(h, 'mark_pull_request_ready').every((i) => i.status === 'intended' && i.dispatched_at === null))
  // the ordinary step after the delivery verification expired (1 h): the package is renewed BEFORE the pull request is marked ready
  L.setMeta(key, held); h.clock.advance(61 * 60_000)
  h.merge.tick = async () => ({ progressed: false, steps: [] }); await h.drive({ until: () => ghOps(h, 'mark_ready').length > 0, maxRounds: 400 })
  assert.equal(ghOps(h, 'mark_ready').length, 1); assert.ok(JSON.parse(L.meta(key)).package.verified_at > JSON.parse(held).package.verified_at, 'a fresh package'); assert.equal(digestOf(ghOps(h, 'mark_ready')[0].args.approval.package), JSON.parse(L.meta(key)).package_digest)
  assert.deepEqual(budget(h, a, 'delivery:mark_ready'), []); assert.equal(L.getSuspension(a) ?? null, null); h.close()
})

const PUSH_TYPES = APPROVAL_EVIDENCE.push_ref
/** a fake GitHub that holds the commit (on no ref) unless `commit` says otherwise */
async function push(w, a, { branch = F.branch, commit = { sha: F.head_sha, tree: { sha: F.tree_sha } }, expected_old = null, ref = SHA('1') } = {}) {
  const writes = []
  const fetchImpl = async (url, o = {}) => {
    const p = new URL(url).pathname.replace(`/repos/${REPO}`, ''); const m = o.method ?? 'GET'; if (m !== 'GET') writes.push(`${m} ${p}`)
    if (p === `/git/commits/${F.head_sha}`) return commit ? reply(200, commit) : reply(404, {})
    if (m === 'GET' && p === `/git/ref/heads/${branch}`) return reply(200, { object: { sha: ref } })
    if (m === 'POST' && p === '/git/refs') return reply(201, { ref: `refs/heads/${branch}`, object: { sha: F.head_sha } })
    if (m === 'PATCH') return reply(200, { object: { sha: F.head_sha } })
    return reply(404, {})
  }
  const h = createBrokerHandlers({ role: 'publisher', client: createGitHubClient({ repository: REPO, token: async () => `ghs_${'T'.repeat(36)}`, fetchImpl }), approvals: w.verifier })
  try { return { r: await h.publisher.push_ref({ branch, sha: F.head_sha, expected_old, approval: a }, {}), writes } } catch (e) { return { e, writes } }
}
async function pushRefused(w, a, code, o) { const x = await push(w, a, o); assert.equal(x.e?.code, `BROKER.REFUSED:PUSH_REF.${code}`.slice(0, 80), code); assert.equal(x.e.certain, true); assert.deepEqual(x.writes, [], `${code}: nothing was written`) }

test('PUBLISH APPROVAL: a new or moved dh3 branch needs signed test results and both reviews of exactly that commit and tree, for the task that owns the branch; anything else writes nothing', async () => {
  const w = approvalWorld(F); const all = (o) => Object.fromEntries(PUSH_TYPES.map((t) => [t, o])); const good = () => w.approval('push_ref')
  assert.deepEqual((await push(w, good())).writes, ['POST /git/refs']); assert.deepEqual((await push(w, good(), { expected_old: SHA('1') })).writes, [`PATCH /git/refs/heads/${F.branch}`])
  for (const t of PUSH_TYPES) {
    const N = t.toUpperCase(); const g = good()
    await pushRefused(w, { evidence: g.evidence.filter((e) => e.payload.evidence_type !== t) }, `APPROVAL.MISSING_${N}`)
    await pushRefused(w, { evidence: [...g.evidence, w.env(t)] }, 'APPROVAL.EVIDENCE_DUPLICATE')
    await pushRefused(w, w.approval('push_ref', { over: { [t]: { verdict: 'fail' } } }), `APPROVAL.NOT_PASSING_${N}`)
    await pushRefused(w, w.approval('push_ref', { over: { [t]: { findings: [{ id: 'f-1', severity: 'critical', resolved: false }] } } }), `APPROVAL.NOT_PASSING_${N}`)
    for (const over of [{ expires_at: iso(AT - 1) }, { candidate_sha: SHA('9') }, { tree_digest: SHA('9') }, { repository: 'acme/other' }, { policy_revision: 'f'.repeat(64) }, { patch_digest: undefined }]) await pushRefused(w, w.approval('push_ref', { over: { [t]: over } }), `APPROVAL.INVALID_${N}`)
    const i = g.evidence.findIndex((e) => e.payload.evidence_type === t); g.evidence[i] = { ...g.evidence[i], payload: { ...g.evidence[i].payload, nonce: 'n-forged' } }; await pushRefused(w, g, `APPROVAL.INVALID_${N}`)
  }
  // the three envelopes stand together: one of another task, fence, base or patch never completes the set
  for (const t of ['independent_review', 'security_review']) for (const over of [{ task_id: 'task-2' }, { fencing_token: 6 }, { base_sha: SHA('9') }, { patch_digest: '9'.repeat(64) }]) await pushRefused(w, w.approval('push_ref', { over: { [t]: over } }), `APPROVAL.INVALID_${t.toUpperCase()}`)
  await pushRefused(w, w.approval('push_ref', { over: all({ task_id: 'task-2' }) }), 'APPROVAL.BRANCH_NOT_THIS_TASK'); await pushRefused(w, good(), 'APPROVAL.BRANCH_NOT_THIS_TASK', { branch: 'dh3/task-2' })
  await pushRefused(w, w.approval('push_ref', { over: { security_review: { context_id: 'ctx-same' }, independent_review: { context_id: 'ctx-same' } } }), 'APPROVAL.REVIEWS_SHARE_CONTEXT')
  await pushRefused(w, { evidence: [...good().evidence, w.env('ci_gate')] }, 'APPROVAL.EVIDENCE_UNEXPECTED'); await pushRefused(w, approvalWorld(F, { keys: makeKeys() }).approval('push_ref'), 'APPROVAL.INVALID_TEST_RESULTS')
  for (const bad of [null, {}, 'x', { ...good(), extra: 1 }, { evidence: {} }, w.approval('mark_ready')]) await pushRefused(w, bad, 'APPROVAL.MALFORMED')
  // the commit is what GitHub holds, never what the caller says
  await pushRefused(w, good(), 'COMMIT_NOT_FOUND', { commit: null }); await pushRefused(w, good(), 'COMMIT', { commit: { sha: SHA('9'), tree: { sha: F.tree_sha } } })
  await pushRefused(w, good(), 'APPROVAL.INVALID_TEST_RESULTS', { commit: { sha: F.head_sha, tree: { sha: SHA('9') } } }); await pushRefused(w, good(), 'APPROVAL.FACTS', { commit: { sha: F.head_sha } })
})

test('PUBLISH APPROVAL PLUMBING: the controller sends the three current envelopes of the pushed commit, in the arguments only, and they pass the broker rules under the same task and branch', async () => {
  const h = await rh(); const a = api(h, 'a'); await toMergeEligible(h, a); const sent = ghOps(h, 'push_ref')[0].args
  assert.deepEqual(sent.approval.evidence.map((e) => e.payload.evidence_type), [...PUSH_TYPES]); for (const e of sent.approval.evidence) { assert.equal(e.payload.candidate_sha, sent.sha); assert.equal(e.payload.task_id, a); assert.ok(e.payload.patch_digest) }
  assert.equal(new Set(sent.approval.evidence.slice(1).map((e) => e.payload.context_id)).size, 2); assert.deepEqual(secretMaterialProblems({ args: sent }), [])
  for (const i of intentsOf(h, 'publish_candidate_branch')) assert.ok(!/approval|envelope|signature/.test(i.params_json), 'never in the intent parameters')
  const have = h.delivery.have; h.delivery.have = (t, type) => (type === 'security_review' ? null : have.call(h.delivery, t, type)); const i = intentsOf(h, 'publish_candidate_branch')[0]
  const r = await h.delivery.dispatch(i, 'dispatch'); assert.equal(r.status, 'refused'); assert.equal(ghOps(h, 'push_ref').length, 1, 'without a current review nothing is sent'); h.close()
  // V3 opens drafts only: an intent that says anything else never validates
  const open = (draft) => DeliveryController.prototype.validator.call({ L: { delivery: () => ({ branch: 'dh3/task-1', pr_number: null }) } }, 'open_draft_pull_request')({ repository: REPO, branch: 'dh3/task-1', head: 'dh3/task-1', base: 'main', head_sha: F.head_sha, author: PUBLISHER_AUTHOR, draft }, { task_id: 'task-1', repository: REPO, head_sha: F.head_sha })
  assert.deepEqual(await open(true), { ok: true }); for (const draft of [false, undefined, 'true']) assert.deepEqual(await open(draft), { ok: false, code: 'DELIVERY.PR_TARGET_INVALID' })
})

test('TASK BRANCH: the name is one-to-one, so an approval signed for one task never fits the branch of another whose id only looks alike', async () => {
  for (const id of ['a', 'task-1', '0-x-9', 'x'.repeat(80)]) assert.equal(branchFor(id), `dh3/${id}`)
  const ids = ['fix-login', 'Fix-Login', 'fix.login', 'fix_login', 'fix/login', 'fix:login', 'fix--login', 'fix-login-', 'x'.repeat(80), 'x'.repeat(81), 'x'.repeat(82), `X${'x'.repeat(79)}`, 'A', 'A.']; ids.push(...ids.map((x) => branchFor(x).slice(4)).filter((x) => x.includes('--')))
  const names = ids.map(branchFor); assert.equal(new Set(names).size, new Set(ids).size, 'no two ids share a branch, not even an id spelled like a derived name')
  for (const n of names) assert.match(n, /^dh3\/[a-z0-9-]{1,80}$/, 'every checker accepts the name')
  const w = approvalWorld(F); const of = (task_id) => w.approval('push_ref', { over: Object.fromEntries(PUSH_TYPES.map((t) => [t, { task_id }])) })
  assert.deepEqual((await push(w, of('Task.1'), { branch: branchFor('Task.1') })).writes, ['POST /git/refs']); for (const other of ['Task.1', 'TASK-1', 'task_1']) await pushRefused(w, of(other), 'APPROVAL.BRANCH_NOT_THIS_TASK')
})

/** A simulated world whose test policy ALSO carries a synthetic owner root, so the same bundle can be loaded as a SIGNED policy: the controller's envelopes and the broker then stand under one revision. `successor` = the next signed policy: same contract and keys, another revision. */
async function signedWorld() {
  const seed = await rh(); const saved = JSON.parse(readFileSync(path.join(seed.dirs.root, 'delivery-policy.json'), 'utf8')); const root = tmp(); cpSync(seed.dirs.keys, path.join(root, path.basename(seed.dirs.keys)), { recursive: true }); seed.close()
  const owner = keyPair(); const contract = { ...saved.bundle.contract, owner_root_of_trust: { key_id: TEST_ROOT_KEY_ID, alg: 'ed25519', public_key: owner.spki } }
  const bundle = buildPolicyBundle({ contract, trusted_keys: saved.bundle.trusted_keys, parent_revision: null }); const revision = policyRevision(bundle); writeFileSync(path.join(root, 'delivery-policy.json'), JSON.stringify({ ...saved, bundle, revision }))
  const h = await rh({ root }); const issued_at = h.clock.now(); const trustRoot = testTrustRoot({ key_id: TEST_ROOT_KEY_ID, public_key: owner.spki })
  const load = (b, sequence, previous = null) => {
    const statement = { revision: policyRevision(b), parent_revision: b.parent_revision, sequence, issued_at, expires_at: issued_at + MAX_POLICY_TTL_MS }
    const r = loadSignedPolicy({ schema: SIGNED_POLICY_SCHEMA, version: SIGNED_POLICY_VERSION, bundle: b, statement, signature: signStatement(statement, owner) }, { trustRoot, previous, now: issued_at }); assert.equal(r.ok, true, String(r.problems)); return r.policy
  }
  return { h, policy: load(bundle, 1), successor: load(buildPolicyBundle({ contract, trusted_keys: saved.bundle.trusted_keys, parent_revision: revision }), 2, { revision, sequence: 1 }) }
}

test('PUBLISH APPROVAL END TO END: what the controller really sends passes the real verifier under the same signed policy, only for that commit, tree, branch, task and patch', async () => {
  const { h, policy, successor } = await signedWorld(); const a = api(h, 'a'); const b = api(h, 'b'); await toMergeEligible(h, a); await toMergeEligible(h, b); assert.equal(h.policy.revision, policy.revision)
  const sent = Object.fromEntries([a, b].map((id) => [id, ghOps(h, 'push_ref').find((o) => o.args.branch === branchFor(id)).args])); const at = (id) => Math.max(...sent[id].approval.evidence.map((e) => Date.parse(e.payload.issued_at))) + 1000
  const ask = (id, { approval = sent[id].approval, now = at(id), under = policy, ...facts } = {}) => createApprovalVerifier({ policy: under, clock: () => now }).verify('push_ref', approval, { repository: h.ledger.getTask(id).repository, branch: sent[id].branch, head_sha: sent[id].sha, tree_sha: h.ledger.currentCandidate(id).tree_digest, ...facts })
  for (const id of [a, b]) { assert.equal(sent[id].sha, h.ledger.currentCandidate(id).candidate_sha); assert.deepEqual(ask(id), { ok: true }, 'the real envelopes pass') }
  const no = (o, code) => assert.deepEqual(ask(a, o), { ok: false, code }); const swap = (type, f) => ({ evidence: sent[a].approval.evidence.map((e, i) => (e.payload.evidence_type === type ? f(e, i) : e)) })
  no({ branch: sent[b].branch }, 'BRANCH_NOT_THIS_TASK'); for (const facts of [{ head_sha: SHA('9') }, { tree_sha: SHA('9') }, { repository: 'acme/other' }]) no(facts, 'INVALID_TEST_RESULTS'); no({ approval: sent[b].approval }, 'INVALID_TEST_RESULTS')
  for (const type of ['independent_review', 'security_review']) no({ approval: swap(type, (e, i) => sent[b].approval.evidence[i]) }, `INVALID_${type.toUpperCase()}`)
  for (const field of ['base_sha', 'patch_digest', 'fencing_token', 'task_id']) no({ approval: swap('security_review', (e) => ({ ...e, payload: { ...e.payload, [field]: field === 'fencing_token' ? e.payload.fencing_token + 1 : field === 'task_id' ? b : '9'.repeat(e.payload[field].length) } })) }, 'INVALID_SECURITY_REVIEW') // altered after signing: the signature refuses it; the lines above test the binding with valid signatures
  no({ now: at(a) + 8 * 86_400_000 }, 'INVALID_TEST_RESULTS'); no({ now: policy.signed.expires_at + 1 }, 'POLICY_EXPIRED')
  assert.notEqual(successor.revision, policy.revision); assert.deepEqual(successor.trusted_keys, policy.trusted_keys); no({ under: successor }, 'INVALID_TEST_RESULTS'); h.close() // the same keys, but an approval made under the previous policy
})

test('MARK READY OBSERVATION: only the exact approved head proves the effect or its absence; a moved head is a conflict', () => {
  const see = (pr, p = {}) => observeEffect('mark_pull_request_ready', { number: 7, head_sha: F.head_sha, ...p }, { prs: [{ number: 7, state: 'open', updated_at: 1, head_sha: F.head_sha, ...pr }] }).state
  assert.equal(see({ draft: false }), 'present'); assert.equal(see({ draft: true }), 'absent')
  for (const draft of [true, false]) { assert.equal(see({ draft, head_sha: SHA('9') }), 'conflict'); assert.equal(see({ draft }, { head_sha: undefined }), 'conflict') }
})

test('MARK READY DISPATCH: an intent made for one head is never sent after the candidate moved; the validator compares the head itself', async () => {
  const h = await rh(); const a = api(h, 'a'); const D = h.delivery; const real = D.ensureReady; D.ensureReady = async () => null; await toMergeEligible(h, a); D.ensureReady = real; const L = h.ledger
  const t = L.getTask(a); const key = `delivery_package:${a}:${t.head_sha}`; const held = L.meta(key); L.db.prepare('DELETE FROM meta WHERE key=?').run(key); await D.ensureReady(t); L.setMeta(key, held) // an intent for this head, not sent yet
  const i = intentsOf(h, 'mark_pull_request_ready')[0]; assert.equal(i.status, 'intended'); const p = JSON.parse(i.params_json); assert.deepEqual(await D.validator(i.action)(p, L.getTask(a)), { ok: true })
  assert.deepEqual(await D.validator(i.action)({ ...p, head_sha: SHA('9') }, L.getTask(a)), { ok: false, code: 'DELIVERY.HEAD_NOT_CANDIDATE' })
  L.db.prepare('UPDATE tasks SET head_sha=? WHERE task_id=?').run(SHA('9'), a) // test-only: the candidate moved
  const r = await D.dispatch(i, 'dispatch'); assert.equal(r.status, 'refused'); assert.equal(r.code, 'DELIVERY.HEAD_NOT_CANDIDATE'); assert.equal(ghOps(h, 'mark_ready').length, 0); assert.equal(intentsOf(h, 'mark_pull_request_ready')[0].dispatched_at, null); h.close()
})

test('DELIVERY STRENGTHENING: an evaluator that forgets the security review does not remove it (cited when held, refused when not), and a task without a current one goes back for re-attestation', async () => {
  const h = await rh(); const a = api(h, 'a'); const D = h.delivery; const real = D.ensureReady; D.ensureReady = async () => null; await toMergeEligible(h, a); D.ensureReady = real; const L = h.ledger
  const typeOf = (id) => L.db.prepare('SELECT evidence_type FROM evidence WHERE evidence_id=?').get(id).evidence_type; const own = D.evaluateFn; const forget = (d) => ({ ...d, accepted_evidence: d.accepted_evidence.filter((id) => typeOf(id) !== 'security_review') })
  D.evaluateFn = (x) => forget((own ?? evaluate)(x)); await D.ensureReady(L.getTask(a)); const i = intentsOf(h, 'mark_pull_request_ready')[0]
  assert.ok(JSON.parse(i.evidence_ids_json).map(typeOf).includes('security_review'), 'cited although the decision did not name it')
  L.db.prepare("UPDATE evidence SET invalidated_at=? WHERE task_id=? AND evidence_type='security_review'").run(L.now(), a); D.evaluateFn = () => ({ decision: 'allow', accepted_evidence: [], consumes: [], request_digest: 'a'.repeat(64) })
  L.db.prepare('UPDATE action_intents SET idempotency_key=? WHERE intent_id=?').run('moved-aside', i.intent_id); const r = await D.ensureReady(L.getTask(a)); assert.equal(r.code, 'DELIVERY.REQUIRED_EVIDENCE_MISSING:security_review')
  assert.deepEqual(await D.step(a), { progressed: true, action: 'approvals_reattestation' }); assert.equal(L.getTask(a).handoff_ready, 0); h.close()
})
