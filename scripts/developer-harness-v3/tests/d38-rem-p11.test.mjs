// D3.8 remediation Workstream H — P11 (dedicated OWNER identity) PREPARATION ONLY. P11 stays UNAPPLIED: it is exercised on DISPOSABLE copies, the repository's authority is untouched, no pin is refreshed, no real key is
// generated, and no gate (G-OWNER-SIGNER-IDENTITY, G-OWNER-ACTION-EVIDENCE, G-TELEGRAM-LIVE) is closed by anything here.
//   1. digests + applicability in the existing proposal-chain order (P8 -> P9 -> P11 and each alone), the repository's protected files byte-identical before and after;
//   2. a task_ingress key CANNOT authorize owner_decision under the proposed contract (and CAN today: R-D38-1, shown rather than asserted away);
//   3. the REAL owner-decision, Telegram, dashboard and end-to-end suites run on the disposable P11 configuration (DH3_P11=1: owner key registered under `owner`, the signer issuing as `owner`);
//   4. the coordinated-change inventory: every location that ties the owner flow to `task_ingress` is listed, so integration is never described as a one-line change.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync, readdirSync, statSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { ownerHarness } from './d38-helpers.mjs'
import { runNested } from './d38-nested.mjs'
import { disposableCopy, reverseD39Chain } from '../orchestrator/sim/delivery-harness.mjs'
import { loadContractFile, IDENTITIES } from '../authority/contract.mjs'
import { GATES } from '../orchestrator/activation-gates.mjs'
import { GAMMA_MUTATIONS } from '../ops/sim/mutations-gamma.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url)); const V3 = path.resolve(HERE, '..'); const ROOT = path.resolve(V3, '../..'); const DIR = path.join(ROOT, 'docs/developer-harness-v3/proposals')
const manifest = JSON.parse(readFileSync(path.join(DIR, 'manifest.json'), 'utf8')); const P = (id) => manifest.proposals.find((p) => p.id === id)
const sha = (b) => createHash('sha256').update(b).digest('hex')
const PROTECTED = ['docs/developer-harness-v3/authority-contract.json', 'scripts/developer-harness-v3/authority/contract.mjs', 'scripts/developer-harness-v3/orchestrator/issuer/key-custody.mjs', 'scripts/developer-harness-v3/lifecycle/lifecycle.mjs', 'docs/developer-harness-v3/task-lifecycle.json']
const digestsOf = () => Object.fromEntries(PROTECTED.map((f) => [f, sha(readFileSync(path.join(ROOT, f)))]))
const FILES = ['docs/developer-harness-v3/authority-contract.json', 'docs/developer-harness-v3/task-lifecycle.json', 'scripts/developer-harness-v3/authority/contract.mjs', 'scripts/developer-harness-v3/authority/evaluator.mjs', 'scripts/developer-harness-v3/authority/evidence.mjs', 'scripts/developer-harness-v3/authority/policy-version.mjs',
  'scripts/developer-harness-v3/authority/migration-facts.mjs', 'scripts/developer-harness-v3/authority/spend.mjs', 'scripts/developer-harness-v3/lifecycle/lifecycle.mjs', 'scripts/developer-harness-v3/lib/canonical.mjs', 'scripts/developer-harness-v3/lib/paths.mjs', 'scripts/developer-harness-v3/orchestrator/issuer/key-custody.mjs',
  'scripts/developer-harness-v3/tests/helpers.mjs', 'scripts/developer-harness-v3/tests/evaluator.test.mjs', 'scripts/developer-harness-v3/tests/security.test.mjs']

test('every proposal file still matches its manifest digest (LF-only), P8 / P9 / P11 are proposed and unapplied, and P11 declares its place in the chain and its prerequisite gate', () => {
  for (const p of manifest.proposals) { const buf = readFileSync(path.join(DIR, p.file)); assert.equal(sha(buf), p.sha256, `${p.id} digest`); assert.ok(!buf.includes(13), `${p.id} is LF-only`) }
  for (const id of ['P8v2', 'P9', 'P11']) assert.equal(P(id).status, 'proposed', `${id} is NOT integrated`)
  assert.equal(P('P8').status, 'superseded', 'D3.9 (intentional): P8 is superseded by P8v2 (R-51) and was never integrated'); assert.equal(P('P8').integration_order, undefined)
  assert.equal(P('P11').activation_prerequisite, 'G-OWNER-SIGNER-IDENTITY'); assert.ok(GATES.some((g) => g.id === 'G-OWNER-SIGNER-IDENTITY' && g.status === 'open')); assert.ok(GATES.some((g) => g.id === 'G-OWNER-ACTION-EVIDENCE' && g.status === 'open'))
  assert.deepEqual(P('P11').applies_after, ['P8', 'P9'], 'P11 is cut to follow P8 and P9 in the chain (it also applies alone and in any order: tested below)'); assert.ok(Array.isArray(P('P11').integration_changes) && P('P11').integration_changes.length >= 6, 'the coordinated integration changes are listed in the manifest, not hidden')
})

// D3.9-F1 (doc 76 §4): P11 is part of the integrated repository authority now. "The repository contract still says task_ingress" was a pre-integration fact: it is kept as a HISTORICAL fact about the digest-verified
// reconstruction (the D3.9 chain reversed on a copy), and the integrated repository is asserted to name the dedicated owner identity. The applicability matrix itself (P11 alone / after P8 / after P8+P9 / before P8) is unchanged.
test('applicability: P11 applies alone, after P8, after P8+P9 and before P8 on DISPOSABLE copies; the repository\'s protected files are byte-identical before and after; the reconstructed pre-integration contract says task_ingress, the INTEGRATED repository contract says owner', () => {
  const before = digestsOf()
  for (const chain of [['P11'], ['P8', 'P11'], ['P8', 'P9', 'P11'], ['P11', 'P8']]) {
    const t = disposableCopy(chain.map((id) => P(id).file), FILES, 'dh38-p11-chain-'); const c = JSON.parse(readFileSync(path.join(t, 'docs/developer-harness-v3/authority-contract.json'), 'utf8'))
    assert.deepEqual(c.evidence_types.owner_decision.issuers, ['owner'], chain.join('+')); assert.ok(Object.hasOwn(c.identities, 'owner'), chain.join('+')); assert.match(readFileSync(path.join(t, 'scripts/developer-harness-v3/orchestrator/issuer/key-custody.mjs'), 'utf8'), /'task_ingress', 'owner', 'policy_promoter'/)
    assert.ok(!Object.keys(c.actions).some((a) => /owner/.test(a)) || chain.includes('P8'), 'P11 adds no action'); assert.match(readFileSync(path.join(t, 'PROPOSAL_UNDER_TEST.txt'), 'utf8'), /NOT the repository's authority/)
  }
  assert.deepEqual(digestsOf(), before, 'nothing under the repository was patched')
  const base = disposableCopy([], FILES, 'dh38-p11-pre-'); reverseD39Chain(base); assert.deepEqual(JSON.parse(readFileSync(path.join(base, 'docs/developer-harness-v3/authority-contract.json'), 'utf8')).evidence_types.owner_decision.issuers, ['task_ingress'], 'historical: the pre-integration contract')
  assert.deepEqual(loadContractFile().evidence_types.owner_decision.issuers, ['owner'], 'integrated: the repository contract'); assert.ok(IDENTITIES.includes('owner'))
})

// D3.9-F1: "today" (task_ingress CAN be pinned as an owner key) is the HISTORICAL pre-integration contract and is now explicitly the labelled `pre_integration` reconstruction; `p11` is P11 alone on that base (labelled
// historical); `integrated` is the repository's OWN authority — where the refusal must hold with nothing reconstructed. All three run in every authority configuration.
test('a task_ingress key CANNOT authorize owner_decision under the proposed / INTEGRATED contract; in the HISTORICAL pre-integration contract it could, if the controller pins its id (R-D38-1: shown, not asserted away); the signed decision and the identity labels are the only moving parts', async () => {
  const run = async (mode) => {
    const h = await ownerHarness({ config: ({ today: 'pre_integration', p11: 'p11', integrated: 'authoritative_test' })[mode], extraKeys: [{ name: 'owner_decision', identity: mode === 'today' ? 'task_ingress' : 'owner' }] }) // explicit: independent of DH3_P11 in the environment
    if (mode === 'integrated') { assert.match(h.label, /^AUTHORITATIVE_TEST_ACTIVATION/); assert.equal(h.ledger.proposal, false, 'integrated: the repository authority itself') } else if (mode === 'today') assert.match(h.label, /^PRE_INTEGRATION_TEST_ACTIVATION/)
    const { OwnerDecisions, issueChallenge, signOwnerDecision } = await import('./d38-helpers.mjs'); const a = (await import('./d38-helpers.mjs')).api(h, `p11${mode}`); h.block(a)
    const ch = issueChallenge(h.ledger, h.policy, { taskId: a, action: 'unblock', channel: 'cli' }); assert.ok(ch.ok)
    // the CONTROLLER's own ingress key signs an owner_decision as task_ingress, and the controller (the compromised case) pins that key id as an "owner" key
    const od = new OwnerDecisions({ ledger: h.ledger, engine: h.engine, policy: h.policy, ownerKeyIds: [h.pol.keyIds.task_ingress], validate: h.authority?.evidence?.validateEvidence })
    const forged = signOwnerDecision({ document: ch.document, claimedId: ch.challenge.challenge_id, keyDir: h.dirs.keys, keyId: h.pol.keyIds.task_ingress, confirm: () => true, now: h.clock.now(), issuerIdentity: 'task_ingress' })
    od.install() /* this instance's verifier hook is the live one */; const r = od.submit(forged.envelope); const out = { ok: r.ok, applied: r.applied ?? false, code: r.code ?? null, more: r.more ?? [] }
    // and the genuine path of THIS configuration still works with the identity it expects
    const good = signOwnerDecision({ document: ch.document, claimedId: ch.challenge.challenge_id, keyDir: h.dirs.keys, keyId: h.ownerKeyId, confirm: () => true, now: h.clock.now(), issuerIdentity: mode === 'today' ? 'task_ingress' : 'owner' })
    const od2 = new OwnerDecisions({ ledger: h.ledger, engine: h.engine, policy: h.policy, ownerKeyIds: [h.ownerKeyId], validate: h.authority?.evidence?.validateEvidence }); od2.install()
    if (!out.ok) assert.equal(od2.submit(good.envelope).applied, true); h.close(); return out
  }
  const today = await run('today'); const p11 = await run('p11'); const integrated = await run('integrated')
  for (const [label, r] of [['P11 alone on the pre-integration base', p11], ['the INTEGRATED authority', integrated]]) { assert.equal(r.ok, false, label); assert.equal(r.code, 'OWNER.EVIDENCE_REJECTED', label); assert.ok(r.more.some((x) => /UNAUTHORIZED_ISSUER|KEY_IDENTITY_MISMATCH/.test(x)), `under ${label} the CONTRACT refuses it (${r.more})`) }
  assert.equal(today.ok, true, 'R-D38-1 (documented HISTORICAL residual, pre-integration contract): a controller that pins the ingress key id could apply an owner decision signed by it; only P11 + a separate device key closes this')
})

test('the REAL owner-decision, Telegram, dashboard and end-to-end suites pass on the disposable P11 configuration (owner key under `owner`, signer issuing as `owner`; P8 + P11 for the end-to-end chain) — and still pass on today\'s configuration', { timeout: 15 * 60_000 }, async () => {
  // D3.8 CI-2: judged by the protected runner's strict implementation (explicit spec reporter, evaluated on 'close'; spawn error / timeout / signal / missing totals fail): see d38-nested.mjs and d38-ci-nested.test.mjs
  // per-file floors = each suite's current test count (a shrunk or emptied file fails; a file that registers NO test still reads `tests 1 / pass 1`); d38-e2e is ONE long test, so its title must be reported
  const SUITES = [['d38-owner-decision.test.mjs', { minTests: 14 }], ['d38-telegram.test.mjs', { minTests: 10 }], ['d38-dashboard.test.mjs', { minTests: 8 }], ['d38-e2e.test.mjs', { minTests: 1, mustInclude: ['E2E: progress -> delivery -> genuine owner blocker'] }]]
  for (const [file, floor] of SUITES) {
    const r = await runNested(file, { DH3_P11: '1', DH3_AUTHORITY_CONFIG: 'p8' }, floor) // D3.9-F1: the labelled HISTORICAL P11 reconstruction, stated explicitly — never the digest-derived default (the integrated configuration runs these suites in the primary pass)
    assert.deepEqual(r.problems, [], `${file} on P11: ${JSON.stringify(r.counts)}\n${r.out.slice(-1500)}`)
  }
})

test('coordinated-change inventory: the places that tie the owner flow to task_ingress are exactly the listed ones (integration is a multi-location change, never "one line"); the controller code never names an issuer identity', () => {
  const walk = (d) => readdirSync(d).flatMap((n) => { const p = path.join(d, n); return statSync(p).isDirectory() ? walk(p) : p.endsWith('.mjs') ? [p] : [] })
  // Track 1: the ONE exempt file is the Gamma mutation registry, by EXACT path: a registry must name the value it mutates back (M530/M531 restore the old signer default). Any other file under ops/, and any new registry, still fails.
  const REGISTRY = 'scripts/developer-harness-v3/ops/sim/mutations-gamma.mjs'; const quoted = (text) => /['"]task_ingress['"]/.test(text)
  const offenders = (files, read) => files.filter(([, rel]) => rel !== REGISTRY && quoted(read(rel))).map(([, rel]) => rel).sort()
  assert.deepEqual(offenders([['x', 'scripts/developer-harness-v3/ops/notify/planted.mjs'], ['x', 'scripts/developer-harness-v3/ops/sim/mutations-d39.mjs'], ['x', 'scripts/developer-harness-v3/ops/sim/mutations-gamma2.mjs'], ['x', REGISTRY]], () => "const x = 'task_ingress'"), ['scripts/developer-harness-v3/ops/notify/planted.mjs', 'scripts/developer-harness-v3/ops/sim/mutations-d39.mjs', 'scripts/developer-harness-v3/ops/sim/mutations-gamma2.mjs'], 'a planted literal anywhere else (a new registry included) is caught')
  assert.equal(quoted("const x = 'task_ingress'"), true); assert.equal(quoted('const x = "task_ingress"'), true); assert.equal(quoted('issuer_task_ingress'), false)
  const all = walk(path.join(V3, 'ops')).map((f) => [f, path.relative(ROOT, f).replace(/\\/g, '/')]); const hits = all.filter(([f, rel]) => quoted(readFileSync(f, 'utf8'))).map(([, rel]) => rel).sort()
  assert.deepEqual(offenders(all, (rel) => readFileSync(path.join(ROOT, rel), 'utf8')), [], 'Track 1: the signer default is now owner (a pre-P11 controller passes task_ingress explicitly): no file under ops/ except the mutation registry names the identity as a literal; nothing in the controller / dashboard / bot / signer does')
  assert.deepEqual(hits, [REGISTRY], 'the mutation registry must name the value it mutates back (M530 / M531 restore the old signer default); it is the only file that does')
  { const reg = readFileSync(path.join(ROOT, REGISTRY), 'utf8') /* RAW text (comments included): the registry has no comment that quotes the identity */; const rawCount = (reg.match(/['"]task_ingress['"]/g) ?? []).length
    const inReplacements = GAMMA_MUTATIONS.filter((m) => m[1].startsWith('ops/owner-signer/')).reduce((n, m) => n + (m[3].match(/['"]task_ingress['"]/g) ?? []).length, 0)
    const elsewhere = GAMMA_MUTATIONS.flatMap((m) => m.map((x, i) => [m, i, x])).filter(([m, i, x]) => typeof x === 'string' && quoted(x) && !(i === 3 && m[1].startsWith('ops/owner-signer/'))).length
    assert.ok(inReplacements >= 2 && rawCount === inReplacements && elsewhere === 0, `every quoted task_ingress literal in the registry sits in the replacement of a tuple that targets ops/owner-signer/ (raw ${rawCount}, in such replacements ${inReplacements}, elsewhere ${elsewhere})`) }
  const inv = P('P11').integration_changes.join('\n'); for (const needle of ['authority-contract.json', 'contract.mjs', 'key-custody.mjs', 'signer', 'trusted_keys', 'policy', 're-pin', 'delivery-harness', 'issuerIdentity']) assert.match(inv, new RegExp(needle, 'i'), `inventory mentions ${needle}`)
})
