// D3.4 protected-change proposals and their D3.6 owner integration: every patch is exact (digest-pinned); the integrated chain (P1v2, P6v3, P7, P2 + the separately reviewed
// corrections C1, C2, then the Phase 0.2 Phase E correction C3) is applied EXACTLY — reversing it on a disposable copy gives the pre-integration base and replaying it reproduces
// the repository byte-for-byte; superseded proposals are historical (kept byte-for-byte, coherent with that base, never applied). Nothing here changes the repository.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { GATES } from '../orchestrator/activation-gates.mjs'
import { AUTHORITY_STATE_PINS, D39_CHAIN, authorityState } from '../orchestrator/sim/authority-state.mjs'
import { disposableCopy, inReconstructionScope, integratedChain, reverseD39Chain } from '../orchestrator/sim/delivery-harness.mjs'
import { applyEvent, createTask, loadLifecycle } from '../lifecycle/lifecycle.mjs'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..'); const DIR = path.join(ROOT, 'docs/developer-harness-v3/proposals')
const manifest = JSON.parse(readFileSync(path.join(DIR, 'manifest.json'), 'utf8'))
const sha = (b) => createHash('sha256').update(b).digest('hex')
// Review M1: exactness is asserted for the V3 ROOT-OF-TRUST files (authority, lifecycle reducer, V3 contracts), which change only through owner proposals appended to the chain;
// the control-plane files of P2/C2 are pinned by the V2 workflow guard and the staging workflow tests, so later ordinary edits there never break this test.
// P14 (Track 1 PR-2): a file a D3.9 chain patch CREATES ("new file mode") in authority/ is not a D3.6-pinned file; it is accepted only when the creating patch's bytes equal its manifest digest, and it is ABSENT after the chain is reversed on a copy.
const createdByD39Chain = () => { const out = new Set(); for (const c of D39_CHAIN) { const p = manifest.proposals.find((x) => x.id === c.id); const buf = readFileSync(path.join(DIR, c.file)); if (!p || p.file !== c.file || sha(buf) !== p.sha256) continue; for (const m of buf.toString('utf8').matchAll(/^diff --git a\/(\S+) b\/\S+\nnew file mode /gm)) if (m[1].startsWith('scripts/developer-harness-v3/authority/')) out.add(m[1]) } return out }
const SUPERSEDED = { P1: 'P1v2', P5: 'P6', P6: 'P6v2', P6v2: 'P6v3' }
// The complete applied chain, in order. Phase 0.2 Phase E appended C3; nothing before it moved.
const CHAIN = ['P1v2', 'P6v3', 'P7', 'P2', 'C1', 'C2', 'C3']
// Phase 0.2 Phase E correction C3, pinned HERE independently of the manifest (a manifest edit alone cannot re-point it): the reviewed patch bytes, the contract digest it starts
// from (the D3.6 post-chain digest, unchanged history) and the one it produces, and the exact six V2 Phase E protected paths it appends.
const CONTRACT = 'docs/developer-harness-v3/authority-contract.json'
const C3_SHA256 = '82e2844dea85ae759397700d31b907787205d614a022f7cb6a321c8c49f8a923'
const C3_FROM = 'a21b25fb18361fc5ee3161d8081b7d43d2c7a50619e0caaa5549fd52f38d3767'
const C3_TO = '9de91ee11e48c3c62328afebced92c8aac632912e1d0d482f06b4e16eaebd903'
const PHASE_E_PATHS = ['supabase/staging-duplicate-coverage.json', 'supabase/migration-manifest.json', 'supabase/config.toml', 'supabase/production*', 'supabase/production*/**', 'docs/production-reviews/**']

test('every proposal and correction patch matches its pinned digest, has LF endings and no BOM, and names only its declared files', () => {
  assert.equal(manifest.base_main_sha, '5ced4d309cf3532a490a48dbd06c575994822eac'); assert.ok(manifest.proposals.length >= 2)
  for (const p of [...manifest.proposals, ...manifest.integration.corrections]) {
    const buf = readFileSync(path.join(DIR, p.file)); assert.equal(sha(buf), p.sha256, p.id); assert.ok(!buf.toString('utf8').includes('\r'), `${p.id} LF only`); assert.notEqual(buf[0], 0xef, `${p.id} no BOM`)
    const touched = [...buf.toString('utf8').matchAll(/^diff --git a\/(\S+) b\//gm)].map((m) => m[1]).sort()
    assert.deepEqual(touched, p.touches.map((t) => t.replace(/ \(new\)$/, '')).sort(), `${p.id} touches exactly what the manifest says`)
  }
})

test('D3.6 integration status is exact: four proposals integrated in order, the rest superseded (never both a proposal and its replacement), corrections C1 and C2 apply after P2, the Phase E correction C3 after C2', () => {
  const by = Object.fromEntries(manifest.proposals.map((p) => [p.id, p]))
  assert.deepEqual(manifest.integration.integrated_chain, ['P1v2', 'P6v3', 'P7', 'P2']); assert.equal(manifest.integration.base_main_sha, 'c557c5b05d480f0e2f29a2a2a1701842300b58aa')
  for (const [i, id] of manifest.integration.integrated_chain.entries()) { assert.equal(by[id].status, 'integrated', id); assert.equal(by[id].integration_order, i + 1, id); assert.equal(by[id].superseded_by, undefined, `${id} is not superseded`) }
  for (const [old, next] of Object.entries(SUPERSEDED)) { assert.equal(by[old].status, 'superseded', old); assert.equal(by[old].superseded_by, next, old); assert.equal(by[old].integration_order, undefined, `${old} was never integrated`) }
  assert.deepEqual(manifest.proposals.map((p) => p.id).sort(), [...Object.keys(SUPERSEDED), 'P8', 'R31', ...manifest.integration.integrated_chain, ...manifest.proposals.filter((p) => p.status === 'proposed').map((p) => p.id)].sort(), 'every proposal is integrated, superseded or (D3.7) proposed and NOT applied')
  // D3.7: P8, P9 (doc 47 §3); D3.8: P11 (doc 52 §5); D3.9: P8 superseded by P8v2 (R-51, doc 64) — intentional expectation changes. The D3.9 supersession is a PROPOSAL-level one (P8 was never integrated).
  assert.deepEqual(manifest.proposals.filter((p) => p.status === 'proposed').map((p) => p.id), ['P8v2', 'P9', 'P11', 'R31r1', 'R42R43', 'R57T1', 'P12r2c', 'R57T1t', 'P12r2c1', 'R57T2', 'P12r3', 'P14', 'P15', 'P16']) // P16 (reviews of the R-57 coverage and of R31r1, doc 85: the credential action needs the security review; the loader requires the review binding and the delivery-target check; authority-contract.json + contract.mjs + policy-version.mjs; integration proven by digest): appended after P15 // P15 (independent review of P12r3 + R57T2: revocation-key role separation, distinct helper digests, bounded evidence clock skew, signed-policy equivocation, waiver cleared on every entry into security_review; contract.mjs + lifecycle.mjs only; integration proven by digest): appended after P14 // P14 (Track 1 PR-2: installed trust root, signed-policy expiry, key-custody; contract.mjs + key-custody.mjs + the NEW authority/trust-root.mjs): appended after P12r3; P12r3 (Gamma E-3, AC-4: signed live authority + authenticated policy loading + explicit reader-key retention): appended after R57T2 (contract.mjs only; integration proven by digest) // P12r2c1 + R57T2 (Gamma consolidated engineering, independent review C-1 and C-7 / D-9): appended after R57T1t (contract.mjs and lifecycle.mjs only; integration proven by digest) // R57T1t (V3 activation PR-gamma): the R-57 T1 test-expectation changes, appended after P12r2c (tests only; keeps the whole-tree chain reversal exact) // P12r2c (V3 activation WP-D, re-cut r2): the eighth D3.9 chain entry, appended after R57T1 (contract.mjs only; its integration is proven by digest) // V3 activation PR-gamma: the frozen R-57 T1 patch is appended to the D3.9 chain (evaluator.mjs only; its integration is proven by digest) // V3 activation final: the reviewed R-42/R-43 patch is appended to the D3.9 chain (its integration is proven by digest, as for the rest of the chain) // D3.9 pass 2: R-31 is a proposed (inert) patch that applies AFTER the chain; D3.9-R cp3: its pure re-base R31r1 supersedes it (R31 kept byte-for-byte)
  assert.equal(by.R31.status, 'superseded'); assert.equal(by.R31.superseded_by, 'R31r1'); assert.equal(by.R31r1.supersedes, 'R31'); assert.equal(by.R31.sha256, 'b5b75796e1ce939e2f2c66cb017d6006309eed48bdc020c5c969b809168ce58f')
  assert.equal(by.P8.status, 'superseded'); assert.equal(by.P8.superseded_by, 'P8v2'); assert.equal(by.P8.integration_order, undefined); assert.equal(by.P8v2.supersedes, 'P8')
  assert.deepEqual(manifest.integration.corrections.map((c) => c.id), ['C1', 'C2', 'C3']); for (const c of manifest.integration.corrections) assert.equal(c.status, 'integrated_correction')
  assert.deepEqual(Object.fromEntries(manifest.integration.corrections.map((c) => [c.id, c.applies_after])), { C1: 'P2', C2: 'P2', C3: 'C2' }, 'C1 and C2 apply after P2 (D3.6); C3 after C2 (Phase E)')
  assert.deepEqual(integratedChain().map((c) => c.id), CHAIN, 'the applied chain, in order: no member removed, reordered or added')
})

// D3.9-F1 (integrated-state repair; doc 76 §4): the repository is now the D3.9 POST-INTEGRATION authority (P8v2 -> P9 -> P11 -> R31r1 applied on top of the D3.6 chain). The previous invariant — "every pinned D3.6 post-chain file
// equals the repository" — described the PRE-D3.9 state and is split into two layers that JOIN without a gap: (A) the D3.6 post-chain digests (manifest, pinned independently here) are exactly what the D3.6 chain replayed on the
// pre-D3.6 base produces AND exactly what reversing the D3.9 chain on a copy of the repository produces; (B) the repository's own bytes equal the reviewed D3.9 post-integration pins (authority-state.mjs), file for file.
test('the integrated chains are applied EXACTLY to the V3 root of trust: (A) the D3.6 chain replayed on the reconstructed base reproduces the pinned D3.6 post-chain state, and reversing the D3.9 chain on a copy of the repository yields that same state; (B) the repository IS the pinned D3.9 post-integration state', () => {
  const chain = integratedChain(); const files = [...new Set(chain.flatMap((c) => c.touches))].filter(inReconstructionScope)
  assert.ok(files.includes('scripts/developer-harness-v3/authority/evaluator.mjs') && files.includes('docs/developer-harness-v3/task-lifecycle.json') && files.includes('scripts/developer-harness-v3/authority/trusted-git.mjs'), 'the scope covers the root of trust')
  assert.ok(!files.some((f) => /^\.github\/|developer-harness-v2|\/tests\/|\/orchestrator\/issuer\//.test(f)), 'review M1: no control-plane, V2, test or development-scope file is ever reverse-applied (later ordinary edits there cannot break the reconstruction)')
  // review O1: base + chain == repository is circular on its own (the base is derived FROM the repository); the post-chain bytes are therefore ALSO pinned independently
  const post = manifest.integration.post_chain_sha256; assert.ok(Object.keys(post).length >= 11)
  assert.equal(post[CONTRACT], C3_TO, 'the contract post-chain digest is the one the reviewed C3 produces (pinned in this test, not only in the manifest)')
  const lf = (f) => sha(Buffer.from(readFileSync(path.join(ROOT, f), 'utf8').replace(/\r\n/g, '\n')))
  // (B) the repository: a file the D3.9 chain changed equals its reviewed post-integration pin AND its D3.6 post-chain digest is exactly its pre-integration pin; every other file still equals its D3.6 pin
  assert.deepEqual(authorityState(ROOT), { state: 'post_integration' }, 'the checkout is the D3.9 post-integration authority, recognized by digest (never assumed)')
  const changedByD39 = []
  for (const [f, d] of Object.entries(post)) {
    if (Object.hasOwn(AUTHORITY_STATE_PINS.post_integration, f)) { changedByD39.push(f); assert.equal(AUTHORITY_STATE_PINS.pre_integration[f], d, `${f}: the D3.6 post-chain digest is the D3.9 pre-integration pin (the layers join)`); assert.equal(lf(f), AUTHORITY_STATE_PINS.post_integration[f], `${f} equals its pinned D3.9 post-integration digest`) } else assert.equal(lf(f), d, `${f} equals its pinned post-integration digest (the D3.9 chain does not touch it)`)
  }
  assert.deepEqual(changedByD39.sort(), ['docs/developer-harness-v3/authority-contract.json', 'docs/developer-harness-v3/task-lifecycle.json', 'scripts/developer-harness-v3/authority/contract.mjs', 'scripts/developer-harness-v3/authority/evaluator.mjs', 'scripts/developer-harness-v3/authority/evidence.mjs', 'scripts/developer-harness-v3/authority/git-facts.mjs', 'scripts/developer-harness-v3/authority/policy-version.mjs', 'scripts/developer-harness-v3/lifecycle/lifecycle.mjs'], 'exactly the eight D3.6-pinned files the D3.9 chain changes (git-facts.mjs by R42R43, policy-version.mjs by P16; the ninth authority-state file, key-custody.mjs, is outside the D3.6 reconstruction scope)')
  const created = createdByD39Chain(); assert.deepEqual([...created].sort(), ['scripts/developer-harness-v3/authority/trust-root.mjs'], 'exactly one file is created by the D3.9 chain: the P14 trust root')
  for (const n of readdirSync(path.join(ROOT, 'scripts/developer-harness-v3/authority'))) { const f = `scripts/developer-harness-v3/authority/${n}`; assert.ok(Object.hasOwn(post, f) || created.has(f), `authority/${n} is pinned or created by a digest-verified D3.9 chain patch`) }
  const withCreated = disposableCopy([], [...Object.keys(post), ...created], 'dh34-d39-created-'); for (const f of created) assert.ok(existsSync(path.join(withCreated, f)), `${f} is in the copy before the chain is reversed`)
  reverseD39Chain(withCreated); for (const f of created) assert.equal(existsSync(path.join(withCreated, f)), false, `${f}: absent after the D3.9 chain is reversed (the chain created it)`)
  // (A1) reversing ONLY the D3.9 chain on a copy of the repository reproduces the D3.6 post-chain digests (digest-verified inside reverseD39Chain, and again here against the independent manifest pins)
  const d39base = disposableCopy([], Object.keys(post), 'dh34-d39-base-'); reverseD39Chain(d39base)
  for (const [f, d] of Object.entries(post)) assert.equal(sha(readFileSync(path.join(d39base, f))), d, `${f}: repository - D3.9 chain == the pinned D3.6 post-chain state`)
  // (A2) the D3.6 chain replayed on the fully reconstructed pre-D3.6 base reproduces the same pinned state
  const base = disposableCopy([], [], 'dh34-integration-base-', { preIntegration: true }) // throws unless EVERY reverse step (the D3.9 chain, then the D3.6 chain) applies
  const replay = disposableCopy([], [], 'dh34-integration-replay-', { preIntegration: true })
  for (const c of chain) { const inc = c.touches.filter(inReconstructionScope); if (!inc.length) continue; const r = spawnSync('git', ['-c', 'core.autocrlf=false', 'apply', '-p1', ...inc.map((f) => `--include=${f}`), path.join(DIR, c.file)], { cwd: replay, encoding: 'utf8' }); assert.equal(r.status, 0, `${c.id} replays on the base: ${r.stderr}`) }
  for (const f of files) {
    const want = Object.hasOwn(post, f) ? post[f] : (existsSync(path.join(ROOT, f)) ? lf(f) : null); const again = existsSync(path.join(replay, f)) ? sha(readFileSync(path.join(replay, f))) : null
    assert.equal(again, want, `${f}: pre-D3.6 base + D3.6 chain == the pinned D3.6 post-chain state`)
  }
  // P1v2's move: the old location exists only in the base, the new one only in the repository
  assert.ok(existsSync(path.join(base, 'scripts/developer-harness-v3/orchestrator/trusted-git.mjs')) && !existsSync(path.join(ROOT, 'scripts/developer-harness-v3/orchestrator/trusted-git.mjs')))
  assert.ok(!existsSync(path.join(base, 'scripts/developer-harness-v3/authority/trusted-git.mjs')) && existsSync(path.join(ROOT, 'scripts/developer-harness-v3/authority/trusted-git.mjs')))
})

test('Phase E correction C3 is exact: digest-pinned, last in the chain, one file, and it ONLY appends the six V2 Phase E protected paths to the V3 authority contract', () => {
  const c3 = manifest.integration.corrections.at(-1)
  assert.deepEqual({ id: c3.id, file: c3.file, sha256: c3.sha256, touches: c3.touches, from: c3.from_sha256, to: c3.to_sha256 },
    { id: 'C3', file: 'C3-phase-e-production-authorization-paths.patch', sha256: C3_SHA256, touches: [CONTRACT], from: C3_FROM, to: C3_TO })
  const buf = readFileSync(path.join(DIR, c3.file)); assert.equal(sha(buf), C3_SHA256, 'C3 is byte-for-byte the reviewed patch')
  // the patch text: ONE removed line, which returns unchanged plus a trailing comma, and two added lines; nothing else is removed
  const lines = buf.toString('utf8').split('\n'); const removed = lines.filter((l) => l.startsWith('-') && !l.startsWith('---')); const added = lines.filter((l) => l.startsWith('+') && !l.startsWith('+++'))
  assert.equal(removed.length, 1, removed.join('\n')); assert.equal(added.length, 3, added.join('\n')); assert.equal(added[0], `+${removed[0].slice(1)},`, 'the only removed line comes back byte-identical except for its new trailing comma')
  // semantics: reverse ONLY C3 on a disposable copy of the D3.6-integrated contract. D3.9-F1: the repository contract is the D3.9 post-integration one, so the copy is FIRST taken back through the D3.9 chain
  // (reverseD39Chain verifies the result against the pinned pre-integration digest, which is exactly C3's `to`); the repository's own contract must then keep C3's six paths, in place, unchanged.
  const t = disposableCopy([], [CONTRACT], 'dh3-phase-e-c3-'); reverseD39Chain(t)
  assert.equal(sha(readFileSync(path.join(t, CONTRACT))), C3_TO, 'the repository contract minus the D3.9 chain is exactly the post-C3 bytes')
  const after = JSON.parse(readFileSync(path.join(t, CONTRACT), 'utf8')); const live = JSON.parse(readFileSync(path.join(ROOT, CONTRACT), 'utf8'))
  const r = spawnSync('git', ['-c', 'core.autocrlf=false', 'apply', '--reverse', '-p1', path.join(DIR, c3.file)], { cwd: t, encoding: 'utf8' }); assert.equal(r.status, 0, `C3 reverse-applies: ${r.stderr}`)
  assert.equal(sha(readFileSync(path.join(t, CONTRACT))), C3_FROM, 'reversing C3 alone gives back the D3.6 post-chain contract byte-for-byte')
  const before = JSON.parse(readFileSync(path.join(t, CONTRACT), 'utf8'))
  assert.ok(PHASE_E_PATHS.every((p) => !before.protected_paths.includes(p)), 'none of the six was protected before C3')
  assert.deepEqual(after.protected_paths, [...before.protected_paths, ...PHASE_E_PATHS], 'C3 appends exactly the six paths, in order, after every existing protected path')
  assert.deepEqual({ ...after, protected_paths: null }, { ...before, protected_paths: null }, 'nothing else in the contract changed: actions, evidence, root of trust, migrations, limits, credentials, activation')
  assert.deepEqual(live.protected_paths, after.protected_paths, 'D3.9 integrated: the D3.9 chain neither removes, reorders nor adds a protected path — C3\'s six stay appended last, in place')
  assert.deepEqual(live.activation.active_actions, [], 'V3 stays inactive: no action is active (integrated contract)'); assert.deepEqual(after.activation.active_actions, [], 'and none was active before the D3.9 chain')
  const v2 = JSON.parse(readFileSync(path.join(ROOT, 'docs/developer-harness-v2/contract.json'), 'utf8'))
  assert.deepEqual(v2.phase_e_production_authorization.added_protected_paths, PHASE_E_PATHS, 'the same six paths, in the same order, as the V2 Phase E transition')
  assert.deepEqual(v2.protected_paths.slice(-PHASE_E_PATHS.length), PHASE_E_PATHS, 'V2 appended them last as well (the V3-covers-V2 superset itself is tests/foundation.test.mjs)')
})

test('superseded proposals are HISTORICAL: byte-for-byte as reviewed, coherent with the pre-integration base they were cut against, and NOT what the repository contains', () => {
  const by = Object.fromEntries(manifest.proposals.map((p) => [p.id, p]))
  for (const id of Object.keys(SUPERSEDED)) {
    const p = by[id]; const t = disposableCopy([p.file], p.touches.map((x) => x.replace(/ \(new\)$/, '')), `dh34-hist-${id}-`, { preIntegration: true }) // throws unless it applies to the base
    const differs = p.touches.map((x) => x.replace(/ \(new\)$/, '')).filter(inReconstructionScope).some((f) => !existsSync(path.join(ROOT, f)) || sha(readFileSync(path.join(t, f))) !== sha(readFileSync(path.join(ROOT, f))))
    assert.ok(differs, `${id} is not the applied state (its replacement ${SUPERSEDED[id]} is)`)
  }
})

test('proposal content: P1 removes every bare `git` call from authority/git-facts.mjs (and so does the integrated repository); P2 moves the network fetch out of the test and wires V3 without deleting any guard rule', () => {
  const p1 = readFileSync(path.join(DIR, manifest.proposals.find((p) => p.id === 'P1').file), 'utf8'); assert.ok(p1.includes("+import { resolveGit, trustedGit } from '../orchestrator/trusted-git.mjs'") && p1.includes("-import { execFileSync } from 'node:child_process'") && !/^\+.*execFileSync\('git'/m.test(p1))
  const gf = readFileSync(path.join(ROOT, 'scripts/developer-harness-v3/authority/git-facts.mjs'), 'utf8')
  assert.ok(gf.includes("import { resolveGit, trustedGit } from './trusted-git.mjs'") && !/execFileSync|spawnSync|child_process/.test(gf), 'integrated: authority git runs only through the hardened, in-authority runner')
  const p2 = readFileSync(path.join(DIR, manifest.proposals.find((p) => p.id === 'P2').file), 'utf8')
  assert.ok(p2.includes('-    const r = verifyPinProvenance(REPO, e, { fetchIfShallow: true })') && p2.includes('fetch-pinned-provenance.mjs') && p2.includes('run-v3-suites.mjs') && p2.includes("+  if (st.length !== 6) p.push('RELEASE_STEP_COUNT')"))
  // the guard keeps every existing rule: only count/index/pin lines are changed, none of its mutation tests or structural rules is deleted
  const removed = p2.split('\n').filter((l) => l.startsWith('-') && !l.startsWith('---')); assert.ok(removed.length <= 10, `P2 removes ${removed.length} lines`); assert.ok(removed.every((l) => /BASELINE_(WORKFLOW|RELEASE_BLOCK)_SHA256|RELEASE_STEP_COUNT|const h = st\[3\]|fetchIfShallow|db6027a28a34/.test(l)), removed.join('\n'))
  // the corrections only ADD checks: C1 removes no evaluator line other than the two comments it rewords
  const c1 = readFileSync(path.join(DIR, 'C1-authority-integration-corrections.patch'), 'utf8')
  const c1Removed = c1.split('\n').filter((l) => l.startsWith('-') && !l.startsWith('---')); assert.ok(c1Removed.every((l) => /^-\s*\/\//.test(l)), `C1 removes only comments: ${c1Removed.join('\n')}`)
})

test('classification: nothing here is mandatory for D3.4 completion; every proposal maps to a registered activation gate; the not-a-patch items are declared', () => {
  const ids = new Set(GATES.map((g) => g.id))
  for (const p of manifest.proposals) { assert.equal(p.mandatory_for_d34_completion, false); for (const g of p.activation_prerequisite.split(/ and /)) assert.ok(ids.has(`G-${g.replace(/^G-/, '')}`), g) }
  assert.deepEqual(manifest.not_patches.map((n) => n.id), ['P3', 'P4', 'P10']) /* D3.7: P10 is design only */; assert.ok(existsSync(path.join(ROOT, 'docs/developer-harness-v3/21-d34-protected-changes.md')))
})

test('P5 (historical) still applies to the pre-integration contract; its technical_suspension safety properties now hold in the AUTHORITATIVE (P6v3) lifecycle', () => {
  const base = disposableCopy([], ['docs/developer-harness-v3/task-lifecycle.json'], 'dh34-p5-base-', { preIntegration: true })
  assert.equal(Object.hasOwn(loadLifecycle(path.join(base, 'docs/developer-harness-v3/task-lifecycle.json')).recoverable_states, 'technical_suspension'), false, 'the pre-integration contract had no technical_suspension')
  const p5 = disposableCopy(['P5-lifecycle-technical-suspension.patch'], ['docs/developer-harness-v3/task-lifecycle.json'], 'dh34-p5-', { preIntegration: true })
  assert.ok(Object.hasOwn(loadLifecycle(path.join(p5, 'docs/developer-harness-v3/task-lifecycle.json')).recoverable_states, 'technical_suspension'), 'P5 applies to its base')
  const lc = loadLifecycle(); assert.ok(Object.hasOwn(lc.recoverable_states, 'technical_suspension'), 'D3.6 integration: the authoritative contract declares it')
  for (const r of ['RETRY_BUDGET_EXHAUSTED', 'SESSION_BUDGET_EXHAUSTED', 'REVIEW_BUDGET_EXHAUSTED', 'REMEDIATION_BUDGET_EXHAUSTED', 'HANDOFF_EVIDENCE_UNOBTAINABLE']) assert.ok(lc.recoverable_states.technical_suspension.reasons.includes(r), `P5 reason ${r} kept`)
  let n = 0; const ev = (t, kind, f = {}) => ({ event_id: `e${++n}`, idempotency_id: `i${n}`, task_id: 't1', kind, expected_revision: t.state_revision, fencing_token: t.fencing_token, ...f })
  const step = (t, to, f = {}) => applyEvent(lc, t, ev(t, 'transition', { to, ...f }))
  for (const from of ['implementing', 'testing', 'independent_review', 'security_review', 'publishing']) {
    let t = createTask({ task_id: 't1' }); for (const s of ['queued', 'planning', 'implementing', 'testing', 'independent_review', 'security_review', 'publishing']) { t = step(t, s).task; if (s === from) break }
    const into = step(t, 'technical_suspension', { reason_code: 'RETRY_BUDGET_EXHAUSTED' }); assert.ok(into.ok, `${from}: ${into.problems}`); assert.equal(into.task.resume_to, from)
    assert.equal(step(into.task, 'blocked', { reason_code: 'OWNER_DECISION_REQUIRED' }).ok, true, 'the owner may still raise a genuine blocker from it'); assert.equal(step(into.task, from === 'testing' ? 'implementing' : 'testing', {}).ok, false, 'the only exit is the recorded resume target')
    assert.ok(step(into.task, from).ok, `${from}: resumes to the recorded state with NO owner action`); assert.equal(step(into.task, 'technical_suspension', { reason_code: 'NOT_A_REASON' }).ok, false)
  }
  let t = createTask({ task_id: 't1' }); for (const s of ['queued', 'planning', 'implementing', 'testing']) t = step(t, s).task
  const rem = step(t, 'remediation', { reason_code: 'TEST_FAILED' }); const sus = step(rem.task, 'technical_suspension', { reason_code: 'REMEDIATION_BUDGET_EXHAUSTED' }); assert.ok(sus.ok); assert.ok(step(sus.task, 'implementing').ok, 'a wait that began as remediation resumes to implementing')
  assert.equal(step(sus.task, 'blocked', { reason_code: 'TEST_FAILED' }).ok, false, 'never_blocked_reasons still apply')
})
