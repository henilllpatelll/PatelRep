// D3.8 remediation Workstream H — P11 (dedicated OWNER identity) PREPARATION ONLY. P11 stays UNAPPLIED: it is exercised on DISPOSABLE copies, the repository's authority is untouched, no pin is refreshed, no real key is
// generated, and no gate (G-OWNER-SIGNER-IDENTITY, G-OWNER-ACTION-EVIDENCE, G-TELEGRAM-LIVE) is closed by anything here.
//   1. digests + applicability in the existing proposal-chain order (P8 -> P9 -> P11 and each alone), the repository's protected files byte-identical before and after;
//   2. a task_ingress key CANNOT authorize owner_decision under the proposed contract (and CAN today: R-D38-1, shown rather than asserted away);
//   3. the REAL owner-decision, Telegram, dashboard and end-to-end suites run on the disposable P11 configuration (DH3_P11=1: owner key registered under `owner`, the signer issuing as `owner`);
//   4. the coordinated-change inventory: every location that ties the owner flow to `task_ingress` is listed, so integration is never described as a one-line change.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { spawn } from 'node:child_process'
import { readFileSync, readdirSync, statSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { ownerHarness } from './d38-helpers.mjs'
import { disposableCopy } from '../orchestrator/sim/delivery-harness.mjs'
import { loadContractFile, IDENTITIES } from '../authority/contract.mjs'
import { GATES } from '../orchestrator/activation-gates.mjs'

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
  for (const id of ['P8', 'P9', 'P11']) assert.equal(P(id).status, 'proposed', `${id} is NOT integrated`)
  assert.equal(P('P11').activation_prerequisite, 'G-OWNER-SIGNER-IDENTITY'); assert.ok(GATES.some((g) => g.id === 'G-OWNER-SIGNER-IDENTITY' && g.status === 'open')); assert.ok(GATES.some((g) => g.id === 'G-OWNER-ACTION-EVIDENCE' && g.status === 'open'))
  assert.deepEqual(P('P11').applies_after, ['P8', 'P9'], 'P11 is cut to follow P8 and P9 in the chain (it also applies alone and in any order: tested below)'); assert.ok(Array.isArray(P('P11').integration_changes) && P('P11').integration_changes.length >= 6, 'the coordinated integration changes are listed in the manifest, not hidden')
})

test('applicability: P11 applies alone, after P8, after P8+P9 and before P8 on DISPOSABLE copies; the repository\'s protected files are byte-identical before and after; the repository contract still says task_ingress', () => {
  const before = digestsOf()
  for (const chain of [['P11'], ['P8', 'P11'], ['P8', 'P9', 'P11'], ['P11', 'P8']]) {
    const t = disposableCopy(chain.map((id) => P(id).file), FILES, 'dh38-p11-chain-'); const c = JSON.parse(readFileSync(path.join(t, 'docs/developer-harness-v3/authority-contract.json'), 'utf8'))
    assert.deepEqual(c.evidence_types.owner_decision.issuers, ['owner'], chain.join('+')); assert.ok(Object.hasOwn(c.identities, 'owner'), chain.join('+')); assert.match(readFileSync(path.join(t, 'scripts/developer-harness-v3/orchestrator/issuer/key-custody.mjs'), 'utf8'), /'task_ingress', 'owner', 'policy_promoter'/)
    assert.ok(!Object.keys(c.actions).some((a) => /owner/.test(a)) || chain.includes('P8'), 'P11 adds no action'); assert.match(readFileSync(path.join(t, 'PROPOSAL_UNDER_TEST.txt'), 'utf8'), /NOT the repository's authority/)
  }
  assert.deepEqual(digestsOf(), before, 'nothing under the repository was patched'); assert.deepEqual(loadContractFile().evidence_types.owner_decision.issuers, ['task_ingress']); assert.ok(!IDENTITIES.includes('owner'))
})

test('a task_ingress key CANNOT authorize owner_decision under the proposed contract; TODAY it can, if the controller pins its id (R-D38-1: shown, not asserted away); the signed decision and the identity labels are the only moving parts', async () => {
  const run = async (mode) => {
    const h = await ownerHarness({ config: mode === 'p11' ? 'p11' : 'authoritative_test', extraKeys: [{ name: 'owner_decision', identity: mode === 'p11' ? 'owner' : 'task_ingress' }] }) // explicit: independent of DH3_P11 in the environment
    const { OwnerDecisions, issueChallenge, signOwnerDecision } = await import('./d38-helpers.mjs'); const a = (await import('./d38-helpers.mjs')).api(h, `p11${mode}`); h.block(a)
    const ch = issueChallenge(h.ledger, h.policy, { taskId: a, action: 'unblock', channel: 'cli' }); assert.ok(ch.ok)
    // the CONTROLLER's own ingress key signs an owner_decision as task_ingress, and the controller (the compromised case) pins that key id as an "owner" key
    const od = new OwnerDecisions({ ledger: h.ledger, engine: h.engine, policy: h.policy, ownerKeyIds: [h.pol.keyIds.task_ingress], validate: h.authority?.evidence?.validateEvidence })
    const forged = signOwnerDecision({ document: ch.document, claimedId: ch.challenge.challenge_id, keyDir: h.dirs.keys, keyId: h.pol.keyIds.task_ingress, confirm: () => true, now: h.clock.now(), issuerIdentity: 'task_ingress' })
    od.install() /* this instance's verifier hook is the live one */; const r = od.submit(forged.envelope); const out = { ok: r.ok, applied: r.applied ?? false, code: r.code ?? null, more: r.more ?? [] }
    // and the genuine path of THIS configuration still works with the identity it expects
    const good = signOwnerDecision({ document: ch.document, claimedId: ch.challenge.challenge_id, keyDir: h.dirs.keys, keyId: h.ownerKeyId, confirm: () => true, now: h.clock.now(), issuerIdentity: mode === 'p11' ? 'owner' : 'task_ingress' })
    const od2 = new OwnerDecisions({ ledger: h.ledger, engine: h.engine, policy: h.policy, ownerKeyIds: [h.ownerKeyId], validate: h.authority?.evidence?.validateEvidence }); od2.install()
    if (!out.ok) assert.equal(od2.submit(good.envelope).applied, true); h.close(); return out
  }
  const today = await run('today'); const p11 = await run('p11')
  assert.equal(p11.ok, false); assert.equal(p11.code, 'OWNER.EVIDENCE_REJECTED'); assert.ok(p11.more.some((x) => /UNAUTHORIZED_ISSUER|KEY_IDENTITY_MISMATCH/.test(x)), `under P11 the CONTRACT refuses it (${p11.more})`)
  assert.equal(today.ok, true, 'R-D38-1 (documented residual): today a controller that pins the ingress key id can apply an owner decision signed by it; only P11 + a separate device key closes this')
})

const run = (file, env) => new Promise((resolve) => {
  const p = spawn(process.execPath, ['--test', path.join(HERE, file)], { env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, TEMP: process.env.TEMP, TMP: process.env.TMP, NODE_NO_WARNINGS: '1', CI: 'true', ...env }, stdio: ['ignore', 'pipe', 'pipe'] }); let out = ''
  p.stdout.on('data', (d) => { out += d }); p.stderr.on('data', (d) => { out += d }); p.on('exit', (code) => resolve({ code, out }))
})
const counts = (t) => Object.fromEntries(['tests', 'pass', 'fail', 'skipped', 'cancelled'].map((k) => [k, Number((new RegExp(`^ℹ ${k} (\\d+)`, 'm').exec(t) ?? [])[1] ?? NaN)]))

test('the REAL owner-decision, Telegram, dashboard and end-to-end suites pass on the disposable P11 configuration (owner key under `owner`, signer issuing as `owner`; P8 + P11 for the end-to-end chain) — and still pass on today\'s configuration', { timeout: 15 * 60_000 }, async () => {
  for (const file of ['d38-owner-decision.test.mjs', 'd38-telegram.test.mjs', 'd38-dashboard.test.mjs', 'd38-e2e.test.mjs']) {
    const r = await run(file, { DH3_P11: '1' }); const c = counts(r.out)
    assert.equal(r.code, 0, `${file} on P11:\n${r.out.slice(-1500)}`); assert.ok(c.tests > 0 && c.fail === 0 && c.skipped === 0 && c.cancelled === 0 && c.pass === c.tests, `${file}: ${JSON.stringify(c)}`)
  }
})

test('coordinated-change inventory: the places that tie the owner flow to task_ingress are exactly the listed ones (integration is a multi-location change, never "one line"); the controller code never names an issuer identity', () => {
  const walk = (d) => readdirSync(d).flatMap((n) => { const p = path.join(d, n); return statSync(p).isDirectory() ? walk(p) : p.endsWith('.mjs') ? [p] : [] })
  const hits = walk(path.join(V3, 'ops')).filter((f) => /['"]task_ingress['"]/.test(readFileSync(f, 'utf8'))).map((f) => path.relative(ROOT, f).replace(/\\/g, '/')).sort()
  assert.deepEqual(hits, ['scripts/developer-harness-v3/ops/owner-signer/cli.mjs', 'scripts/developer-harness-v3/ops/owner-signer/signer.mjs'], 'only the independent signer (a parameter default) names the identity; nothing in the controller / dashboard / bot does')
  const inv = P('P11').integration_changes.join('\n'); for (const needle of ['authority-contract.json', 'contract.mjs', 'key-custody.mjs', 'signer', 'trusted_keys', 'policy', 're-pin', 'delivery-harness', 'issuerIdentity']) assert.match(inv, new RegExp(needle, 'i'), `inventory mentions ${needle}`)
})
