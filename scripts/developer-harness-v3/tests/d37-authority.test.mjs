// D3.7 authority, isolation and activation accounting: the authoritative policy makes merge / release / recovery impossible; P8 semantics on a disposable copy; identity and
// credential separation; protected files untouched; no network / termination / credential read in D3.7 code; nothing activated, no gate closed by D3.7 (SIMULATED; the only closed gates are the reviewed closure sets, doc 77 and doc 79).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync, readdirSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { evaluate as repoEvaluate } from '../authority/evaluator.mjs'
import { loadContractFile } from '../authority/contract.mjs'
import { GATES, liveExecutionAllowed } from '../orchestrator/activation-gates.mjs'
import { APPROVED_CLOSED, P9_CLOSURE_RECORD, closedIds, closureSetOf } from './d36-closure-fixture.mjs'
import { ReleaseController } from '../orchestrator/release/release-controller.mjs'
import { p8Authority } from '../orchestrator/sim/release-harness.mjs'
import { AUTHORITY_STATE_PINS, authorityState } from '../orchestrator/sim/authority-state.mjs'
import { NOW, REPO, evidence, makeKeys, request, trustedFor } from './helpers.mjs'
import { rh, api, st, ghOps, prodDispatches } from './d37-helpers.mjs'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..')
const sha = (rel) => createHash('sha256').update(readFileSync(path.join(ROOT, rel), 'utf8').replace(/\r\n/g, '\n')).digest('hex')
const MAN = JSON.parse(readFileSync(path.join(ROOT, 'docs/developer-harness-v3/proposals/manifest.json'), 'utf8'))

// D3.9-F1 (doc 76 §4): the repository authority is the INTEGRATED one. This test used to assert, on "the authoritative" contract, the PRE-INTEGRATION gap (a merge authorized without its exact target, never recorded because no
// reader-issued receipt authority existed). That gap is exactly what the integrated chain closes, so the assertion is split: the integrated authority is asserted to BIND the merge to its exact target and to record it through the
// reader-issued receipt, and the historical gap is kept, labelled, on the digest-verified pre-integration reconstruction (`pre_integration`).
test('AUTHORITATIVE (integrated): merge, release and recovery are impossible while nothing is active; AUTHORITATIVE_TEST_ACTIVATION on the INTEGRATED authority binds the merge to its exact target and records it through a reader-issued receipt', async () => {
  const h = await rh({ config: 'authoritative' }); const a = api(h)
  await h.drive({ until: () => !!h.ledger.getSuspension(a), maxRounds: 300 }); assert.ok(h.ledger.getSuspension(a)); assert.equal(ghOps(h, 'merge_pull').length + prodDispatches(h).length, 0); h.close()
  const c = loadContractFile(); assert.deepEqual(c.activation.active_actions, []); assert.ok(c.actions.merge_pull_request.checks.includes('delivery_target'), 'integrated: the authoritative merge IS bound to its exact target (R31r1 / P8v2)')
  const g = await rh({ config: 'authoritative_test' }); const b = api(g, 'b'); assert.match(g.label, /^AUTHORITATIVE_TEST_ACTIVATION/); assert.equal(g.ledger.proposal, false, 'the repository authority and lifecycle themselves')
  await g.drive({ until: () => !!g.ledger.getSuspension(b) || st(g, b) === 'merged', maxRounds: 900 })
  assert.equal(g.ledger.getSuspension(b), null); assert.equal(st(g, b), 'merged'); assert.equal(g.ledger.db.prepare('SELECT COUNT(*) c FROM merge_receipts').get().c, 1, 'recorded through exactly one reader-issued receipt'); assert.equal(g.ledger.db.prepare("SELECT issuer_identity FROM evidence WHERE evidence_type='merge_receipt'").get()?.issuer_identity, 'delivery_verifier')
  g.close()
})

test('AUTHORITATIVE_TEST_ACTIVATION [HISTORICAL pre_integration, labelled]: without P8 a merge is authorized WITHOUT its exact target (the gap P8 closes) yet never recorded as merged — no reader-issued receipt exists', async () => {
  const g = await rh({ config: 'pre_integration' }); const b = api(g, 'b'); assert.match(g.label, /^PRE_INTEGRATION_TEST_ACTIVATION/)
  assert.ok(!g.policy.contract.actions.merge_pull_request.checks.includes('delivery_target'), 'historical: the pre-integration merge has NO target binding (R-31-like)')
  await g.drive({ until: () => !!g.ledger.getSuspension(b) || st(g, b) === 'merged', maxRounds: 900 })
  assert.equal(g.ledger.getSuspension(b)?.cause, 'MERGE_RECEIPT_AUTHORITY_MISSING'); assert.notEqual(st(g, b), 'merged'); assert.equal(g.ledger.db.prepare('SELECT COUNT(*) c FROM merge_receipts').get().c, 0)
  assert.equal(prodDispatches(g).length, 0, 'and no release'); g.close()
})

// Independent review F-9: the C3 post-chain contract digest is pinned HERE as a literal (reviewed C3 `to_sha256`; also pinned in d34-proposals), so this test never reads its expectation from the unprotected manifest.
const C3_CONTRACT_SHA256 = '9de91ee11e48c3c62328afebced92c8aac632912e1d0d482f06b4e16eaebd903'
const C3_FROM_SHA256 = 'a21b25fb18361fc5ee3161d8081b7d43d2c7a50619e0caaa5549fd52f38d3767' // C3 `from` (also pinned in d34-proposals): the owner's dh3 contract pin has been at this digest since Phase E

// D3.9-F1 (doc 76 §4): the root of trust is the INTEGRATED authority. A file the D3.9 chain changed must equal its reviewed POST-integration pin (authority-state.mjs, recognized by digest). The owner-installed dh3 bypass-scope pin is
// owner-only and is NOT modified by this work: for those files it is still the reviewed PRE-integration pin (the re-pin is the owner's last step, doc 76 §10) — or, after that re-pin, the post-integration pin. Anything else fails.
test('repository root of trust is the INTEGRATED authority: every file equals its reviewed pin (D3.9 post-integration pin where the chain changed it, the dh3 pin elsewhere); the owner dh3 pin is the reviewed pre- or post-integration digest only; no workflow edited; P8/P9 are digest-pinned, LF-only, recorded, APPLIED (recognized by digest); predecessor proposal digests preserved', () => {
  const pins = JSON.parse(readFileSync(path.join(ROOT, 'docs/developer-harness-v2/bypass-scopes.json'), 'utf8')).scopes.find((s) => s.id === 'dh3-d33').trusted_executions.find((e) => e.id === 'dh3-cli').digests
  const CONTRACT = 'docs/developer-harness-v3/authority-contract.json'; assert.equal(authorityState(ROOT).state, 'post_integration')
  for (const f of [CONTRACT, 'docs/developer-harness-v3/task-lifecycle.json', ...['contract', 'evaluator', 'evidence', 'git-facts', 'migration-facts', 'policy-version', 'spend', 'trusted-git'].map((n) => `scripts/developer-harness-v3/authority/${n}.mjs`), 'scripts/developer-harness-v3/lifecycle/lifecycle.mjs']) {
    if (Object.hasOwn(AUTHORITY_STATE_PINS.post_integration, f)) {
      assert.equal(sha(f), AUTHORITY_STATE_PINS.post_integration[f], `${f} equals its reviewed post-integration pin`)
      // Phase E C3 (reviewed, on main) appended six protected paths to the contract, so the D3.3 bypass-scope pin for the contract has been stale since then (it equals C3's `from`); every other pin is the pre-integration digest
      const owner = [AUTHORITY_STATE_PINS.pre_integration[f], AUTHORITY_STATE_PINS.post_integration[f], ...(f === CONTRACT ? [C3_FROM_SHA256] : [])]
      assert.ok(owner.includes(pins[f]), `${f}: the owner dh3 pin is the reviewed pre-integration (re-pin pending) or post-integration (re-pinned) digest — nothing else`)
    } else assert.equal(sha(f), pins[f], `${f} is byte-identical to the reviewed pin (the D3.9 chain does not touch it)`)
  }
  assert.equal(MAN.integration.post_chain_sha256[CONTRACT], C3_CONTRACT_SHA256, 'the manifest D3.6 post-chain pin agrees with the literal pin'); assert.equal(AUTHORITY_STATE_PINS.pre_integration[CONTRACT], C3_CONTRACT_SHA256, 'and it is exactly the contract\'s pre-integration pin (the layers join)')
  const by = Object.fromEntries(MAN.proposals.map((p) => [p.id, p]))
  for (const [id, d] of [['P1v2', 'd12edfdd6fc56bbaafa920870ae2be718a53dd2026e6090508fdd0ca2c20bac2'], ['P2', 'c42ca081049c5b3e8144634c866ad6a014e568795490183196add56eea6c52ec'], ['P6v3', '57679d68a39291a5a5976d8e3e30a900c195b6d7d7cd32b18f762c002cc1a1cb'], ['P7', 'c0f997a0f8c3ed2f4f0c5881629b031c6590f911c2678aec7f027ab25117a065']]) assert.equal(by[id].sha256, d, `${id} digest preserved`)
  for (const id of ['P8', 'P9']) { const buf = readFileSync(path.join(ROOT, 'docs/developer-harness-v3/proposals', by[id].file)); assert.equal(createHash('sha256').update(buf).digest('hex'), by[id].sha256); assert.ok(!buf.includes(13), `${id} LF only`); assert.equal(by[id].status, id === 'P8' ? 'superseded' : 'proposed'); assert.ok(GATES.some((x) => x.id === by[id].activation_prerequisite)) } // D3.9: P8 superseded by P8v2 (kept byte-for-byte; R-51)
  assert.ok(MAN.not_patches.some((p) => p.id === 'P10' && /DESIGN ONLY/.test(p.status)))
  assert.ok(Object.hasOwn(loadContractFile().evidence_types, 'release_admission'), 'integrated: P8v2 is applied to the repository contract (the P8 original never was)'); assert.equal(loadContractFile().admission_binding, 1)
})

test('P8 semantics (disposable copy): exact release target bound to the admission (subject_sha), trusted workflow only, per-role identities, R-39 fail closed, R-40 default-required review; the repository evaluator refuses the P8 parameters (fail closed)', async () => {
  const A = await p8Authority(); const keys = makeKeys(['task_ingress', 'orchestrator', 'independent_reviewer', 'security_reviewer', 'trusted_publisher', 'delivery_verifier'])
  const contract = structuredClone(A.contract); contract.activation.active_actions = ['production_release', 'production_recovery', 'merge_pull_request', 'mark_pull_request_ready']
  const mk = (c) => { const b = A.buildPolicyBundle({ contract: c, trusted_keys: keys.trusted_keys, parent_revision: null }); const l = A.loadPolicy(b, A.policyRevision(b)); assert.ok(l.ok, l.problems?.join()); return l.policy }
  const policy = mk(contract); const T = 'a'.repeat(40); const DIG = '9'.repeat(64)
  const adm = (subject = T, type = 'release_admission') => evidence(type, { policy, keys, over: { issuer_identity: 'delivery_verifier', subject_sha: subject, expires_at: new Date(NOW + 600_000).toISOString() }, keyId: 'k-delivery_verifier' }) // admissions live <= 15 min
  const rel = { repository: REPO, kind: 'release', target_sha: T, request_id: 'v3-rel-0123456789abcdef01234567', workflow: '.github/workflows/production-release.yml', admission_digest: DIG, version_bump: 'patch' }
  const trusted = (id = 'production_releaser', over = {}) => { const t = trustedFor(id, { release: { repository: REPO, target_sha: T, request_id: rel.request_id, workflow: rel.workflow, admission_digest: DIG, version_bump: 'patch' }, ...over }); t.task.security_review_required = false; return t }
  const run = (req, tr, evd) => A.evaluate({ policy, request: req, trusted: tr, evidence: evd, now: NOW, ledger: new A.evidence.EvidenceLedger() })
  const req = (r = rel, scope = 'production_release') => request('production_release', { params: { credential_scope: scope, release: r } })
  const codes = (d) => d.reason_codes
  assert.equal(run(req(), trusted(), [adm()]).decision, 'allow', JSON.stringify(run(req(), trusted(), [adm()]).reason_codes))
  assert.ok(codes(run(req(), trusted(), [adm('b'.repeat(40))])).some((x) => /^EVIDENCE\.(MISSING|NOT_PASSING):release_admission$/.test(x)), 'an admission for ANOTHER target never authorizes this one')
  assert.ok(codes(run(req({ ...rel, target_sha: 'c'.repeat(40) }), trusted(), [adm()])).includes('RELEASE.TARGET_MISMATCH:target_sha'))
  assert.ok(codes(run(req({ ...rel, workflow: '.github/workflows/deploy-anything.yml' }), trusted(), [adm()])).includes('RELEASE.WORKFLOW_NOT_TRUSTED'), 'never another deployment path')
  assert.ok(codes(run(request('production_release', { params: { credential_scope: 'production_release' } }), trusted(), [adm()])).includes('RELEASE.TARGET_FACTS_MISSING'))
  for (const id of ['trusted_publisher', 'merger', 'implementer', 'recovery']) assert.ok(codes(run(req(), trusted(id), [adm()])).some((x) => /IDENTITY.NOT_PERMITTED|CREDENTIAL.SCOPE_NOT_PERMITTED/.test(x)), `${id} cannot release`)
  const recReq = request('production_recovery', { params: { credential_scope: 'production_recovery', release: { ...rel, kind: 'recovery', target_version: 'v1.8.0', workflow: '.github/workflows/production-rollback.yml', version_bump: undefined } } })
  delete recReq.params.release.version_bump
  const recTrusted = (id) => { const t = trustedFor(id, { recovery: { repository: REPO, target_sha: T, request_id: rel.request_id, workflow: '.github/workflows/production-rollback.yml', admission_digest: DIG, target_version: 'v1.8.0' } }); t.task.security_review_required = false; return t }
  assert.equal(run(recReq, recTrusted('recovery'), [adm(T, 'recovery_admission')]).decision, 'allow'); assert.ok(codes(run(recReq, recTrusted('merger'), [adm(T, 'recovery_admission')])).some((x) => /IDENTITY.NOT_PERMITTED/.test(x)), 'the merger cannot recover production')
  // R-39: an action that declares delivery_target without a required-field definition fails CLOSED
  const c2 = structuredClone(contract); c2.actions.mark_pull_request_ready.checks.push('delivery_target'); const p2 = mk(c2)
  const d39 = A.evaluate({ policy: p2, request: request('mark_pull_request_ready', { params: { delivery: { repository: REPO, branch: 'dh3/task-1', pr_number: 7 } } }), trusted: trustedFor('trusted_publisher', { delivery: { repository: REPO, task_branch: 'dh3/task-1', owned_pr_number: 7 } }), evidence: [], now: NOW })
  assert.ok(d39.reason_codes.includes('DELIVERY.TARGET_REQUIREMENTS_UNDEFINED'))
  // R-40: absent flag = security review required
  const t40 = trusted(); delete t40.task.security_review_required; assert.ok(codes(run(req(), t40, [adm()])).includes('EVIDENCE.MISSING:security_review'))
  // the repository evaluator: P8 parameters are unknown -> malformed (fail closed), never silently ignored
  assert.deepEqual(repoEvaluate({ policy, request: req(), trusted: trusted(), evidence: [], now: NOW }).reason_codes, ['POLICY.NOT_LOADED'], 'a P8-branded policy is not a repository policy')
})

test('isolation boundaries: D3.7 code has no network call, no process termination, no environment or credential-file read; worker paths never see a merge/production credential; the D3.6 publisher map is unchanged', () => {
  const dir = path.join(ROOT, 'scripts/developer-harness-v3/orchestrator/release'); const files = [...readdirSync(dir).map((f) => path.join(dir, f)), path.join(ROOT, 'scripts/developer-harness-v3/orchestrator/issuer/release-reader.mjs')]
  for (const f of files) { const s = readFileSync(f, 'utf8'); for (const re of [/\bfetch\(/, /node:https?/, /child_process/, /process\.env/, /\.kill\(|taskkill|Stop-Process/, /readFileSync|\.env\b/]) assert.ok(!re.test(s), `${path.basename(f)}: ${re}`) }
  for (const f of ['orchestrator/sim/sim-adapters.mjs', 'orchestrator/session-runner.mjs', 'runtime/launcher.mjs', 'orchestrator/stages.mjs']) assert.ok(!/scope: ['"](merge|production_release|production_recovery)['"]|credentials\.(merge|production_release|production_recovery)/.test(readFileSync(path.join(ROOT, 'scripts/developer-harness-v3', f), 'utf8')), `${f} never sees a merge / production credential`)
  const auth = readFileSync(path.join(ROOT, 'scripts/developer-harness-v3/orchestrator/delivery/authorize.mjs'), 'utf8')
  assert.ok(!/merge_pull_request|production_release|production_recovery/.test(auth.split('ACTION_IDENTITY')[1].split('})')[0]), 'the D3.6 publisher identity map still has no merge / release action')
})

test('activation accounting: 47 gates (D3.7 +10, D3.8 +2, doc 94 +4), only the reviewed closure sets closed (of the D3.7 gates only G-LIFECYCLE-P9, doc 85), live execution refused; a SIMULATED controller exclusion is refused outside simulation (R-32); release ownership never released by time', async () => {
  // D3.6 formal closure (doc 77): before, `0 closed`; now exactly the five reviewed D3.6 gates plus the later reviewed sets; of the D3.7 gates only G-LIFECYCLE-P9 is closed (doc 85 §5.1, with its own record), and every other D3.7 gate below is still unclosed
  assert.equal(GATES.length, 47) /* doc 94: +4 (the milestone gates; intentional); D3.8: +2 (G-OWNER-SIGNER-IDENTITY, G-TELEGRAM-LIVE; intentional, doc 52) */; assert.deepEqual(closedIds(GATES), [...APPROVED_CLOSED]); assert.equal(liveExecutionAllowed().allowed, false)
  { const p9 = GATES.find((g) => g.id === 'G-LIFECYCLE-P9'); assert.equal(p9.status, 'closed'); assert.equal(closureSetOf('G-LIFECYCLE-P9').record, P9_CLOSURE_RECORD); assert.ok(p9.closure.record.startsWith(`${P9_CLOSURE_RECORD} §`)) }
  for (const id of ['G-MERGE-RELEASE-AUTHORITY', 'G-RELEASE-WORKFLOW-V3-MODE', 'G-MERGER-CREDENTIAL', 'G-RELEASER-CREDENTIAL', 'G-RECOVERY-CREDENTIAL', 'G-PRODUCTION-READER', 'G-CONTROLLER-EXCLUSION', 'G-DERIVED-TASK-AUTHORITY', 'G-MERGE-STRATEGY-VERIFIED']) assert.ok(GATES.some((g) => g.id === id && g.status !== 'closed'), id)
  const h = await rh()
  const live = new ReleaseController({ delivery: h.delivery, adapter: h.github, credentials: h.credentials, exclusion: { kind: 'simulated', verify: () => true }, cfg: {} })
  assert.throws(() => live.start(), /SIMULATED_EXCLUSION_OUTSIDE_SIMULATION/)
  const none = new ReleaseController({ delivery: h.delivery, adapter: h.github, credentials: h.credentials, exclusion: { kind: 'os_lock', verify: () => false }, cfg: {} })
  assert.throws(() => none.start(), /CONTROLLER_EXCLUSION_UNVERIFIED/); h.close()
})
