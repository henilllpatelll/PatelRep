// Gate batch (doc 84 §5) — the merger and the publisher verify signed approval THEMSELVES: exact evidence types, authentic, fresh, passing, bound to the pull request, head, tree, base and reader-signed package.
// Hermetic: synthetic keys and policy, a fake GitHub, no network.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { APPROVAL_EVIDENCE, MAX_EFFECT_ARGS_BYTES, PACKAGE_DOMAIN, buildEffectArgs, collectApproval, createApprovalVerifier, isApprovalVerifier } from '../orchestrator/delivery/approval.mjs'
import { PACKAGE_DOMAIN as ISSUER_DOMAIN } from '../orchestrator/issuer/delivery-issuer.mjs'
import { secretMaterialProblems } from '../orchestrator/live/custody.mjs'
import { createBrokerHandlers } from '../transports/github/broker-handlers.mjs'
import { createGitHubClient } from '../transports/github/github-client.mjs'
import { buildPolicy, makeKeys, iso } from './helpers.mjs'
import { AT, approvalWorld } from './support/approval-fixture.mjs'
import { rh, api, toMergeEligible, ghOps, intentsOf, st } from './d37-helpers.mjs'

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
async function run(op, w, a, f = F, o = {}) { const g = github(f, o); const [role, port, args] = OPS[op]; const h = createBrokerHandlers({ role, client: g.client, approvals: w.verifier }); try { return { r: await h[port][op](args(a), {}), writes: g.writes } } catch (e) { return { e, writes: g.writes } } }
async function refused(op, w, a, code, f, o) { const x = await run(op, w, a, f, o); assert.equal(x.e?.code, `BROKER.REFUSED:${op.toUpperCase()}.${code}`.slice(0, 80), code); assert.equal(x.e.certain, true, 'a certain refusal'); assert.deepEqual(x.writes, [], `${code}: nothing was written`) }

test('BROKER APPROVAL: a complete signed approval of the exact head is accepted by both brokers; without a verifier under a SIGNED policy neither broker is built', async () => {
  const w = approvalWorld(F)
  const m = await run('merge_pull', w, w.approval('merge_pull')); assert.equal(m.e, undefined, m.e?.code); assert.equal(m.r.body.merged, true); assert.deepEqual(m.writes, ['PUT /pulls/7/merge'])
  const r = await run('mark_ready', w, w.approval('mark_ready')); assert.equal(r.e, undefined, r.e?.code); assert.deepEqual(r.r.body, { number: 7 }); assert.deepEqual(r.writes, ['POST /graphql'])
  // mark_ready is judged against the package's base, not live main: main may have moved since (a merge may not)
  const moved = { ...F, main_sha: SHA('f') }; assert.equal((await run('mark_ready', w, w.approval('mark_ready'), moved)).e, undefined); await refused('merge_pull', w, w.approval('merge_pull'), 'APPROVAL.MAIN_MOVED', moved)
  const { client } = github()
  for (const role of ['merge', 'publisher']) for (const approvals of [undefined, null, {}, { verify: () => ({ ok: true }) }, { ...w.verifier }]) assert.throws(() => createBrokerHandlers({ role, client, approvals }), (e) => e.code === 'BROKER.NO_APPROVAL_VERIFIER' && e.certain === true)
  assert.equal(isApprovalVerifier(w.verifier), true); assert.throws(() => createApprovalVerifier({ policy: buildPolicy().policy }), /APPROVAL\.POLICY_NOT_SIGNED/, 'a merely loaded policy'); assert.throws(() => createApprovalVerifier({ policy: { ...w.policy } }), /APPROVAL\.POLICY_NOT_SIGNED/, 'a copy'); assert.throws(() => createApprovalVerifier(), /APPROVAL\.POLICY_NOT_SIGNED/)
  assert.ok(createBrokerHandlers({ role: 'production_release', client }).releaser, 'the dispatch brokers send nothing and need none')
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
  assert.deepEqual(APPROVAL_EVIDENCE, { merge_pull: ['delivery_verification', 'independent_review', 'security_review', 'ci_gate', 'staging_gate'], mark_ready: ['independent_review', 'security_review', 'ci_gate'] })
  const none = await run('merge_pull', w, w.approval('merge_pull')); assert.equal(none.e, undefined)
  const g = github(); const h = createBrokerHandlers({ role: 'merge', client: g.client, approvals: w.verifier }); await assert.rejects(h.merger.merge_pull({ number: 7, sha: F.head_sha, merge_method: 'merge' }, {}), /MERGE_PULL\.ARGS/)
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
  assert.deepEqual(w.verifier.verify('merge_pull', w.approval('merge_pull'), { ...F, main_sha: null }), { ok: false, code: 'FACTS' }); assert.deepEqual(w.verifier.verify('push_ref', {}, F), { ok: false, code: 'OPERATION' })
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
  // a held package that disappears before the merge: refused before the linearization point, the intent is never dispatched and nothing is sent
  const g = await rh(); const b = api(g, 'b'); await toMergeEligible(g, b); const real = g.merge.effects.api
  g.merge.effects.api = { merge_pull_request: { ...real.merge_pull_request, args: () => ({ big: 'x'.repeat(MAX_EFFECT_ARGS_BYTES) }) } }
  await g.drive({ until: () => intentsOf(g, 'merge_pull_request').length > 0, maxRounds: 400 }); await g.drive({ until: () => ghOps(g, 'merge_pull').length > 0, maxRounds: 20 })
  assert.equal(ghOps(g, 'merge_pull').length, 0); assert.ok(intentsOf(g, 'merge_pull_request').every((i) => i.status === 'intended' && i.dispatched_at === null), 'a certain refusal, never uncertain'); assert.equal(st(g, b), 'merge_eligible'); g.close()

  assert.deepEqual(buildEffectArgs(() => ({ a: 1 })), { ok: true, args: { a: 1 } }); assert.deepEqual(buildEffectArgs(() => ({ a: 'x'.repeat(MAX_EFFECT_ARGS_BYTES) })), { ok: false, code: 'DELIVERY.EFFECT_ARGS_TOO_LARGE' })
  assert.deepEqual(buildEffectArgs(() => collectApproval(null, 'merge_pull', 'a', null)), { ok: false, code: 'DELIVERY.APPROVAL_PACKAGE_MISSING' })
  const empty = { db: { prepare: () => ({ all: () => [], get: () => undefined }) } }; assert.throws(() => collectApproval(empty, 'mark_ready', 'a', { package: { evidence: [] }, package_digest: 'x', signature: {} }), /DELIVERY\.APPROVAL_EVIDENCE_MISSING:independent_review/)
  assert.equal(PACKAGE_DOMAIN, ISSUER_DOMAIN, 'one signing domain')
  for (const f of ['../orchestrator/live/adapter-ports.mjs', '../transports/account-service.mjs']) assert.match(readFileSync(new URL(f, import.meta.url), 'utf8'), /MAX_ARGS_BYTES = 64 \* 1024/, `${f}: the same bound`)
})
