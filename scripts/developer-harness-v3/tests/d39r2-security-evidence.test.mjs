// D3.9-R2 R5 — security and evidence (R-D38-8 start-up exclusion, EVD-7 execution evidence, OWN-4, N-8 trusted runtime, N-9 containment identity, N-10 mutation matching), SIMULATED.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync, rmSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { resolveGit, trustedGit } from '../authority/trusted-git.mjs'
import { exportCommit, gitBlobId, listCommitFiles, materializeRepository, systemTar, verifyExtraction } from '../ops/sim/disposable-export.mjs'
import { Ledger } from '../orchestrator/ledger/ledger.mjs'
import { GenerationIssuer } from '../orchestrator/issuer/generation-issuer.mjs'
import { acquireKernelLock } from '../orchestrator/exclusion/kernel-lock.mjs'
import { armHeldExclusion, mintSimulatedExclusion } from '../orchestrator/exclusion/trusted-exclusion.mjs'
import { EmergencyContainment } from '../orchestrator/containment/containment.mjs'
import { RestoreSealGate } from '../orchestrator/restore/restore-seal.mjs'
import { openLedgerForStart, startupExclusionCheck } from '../orchestrator/recovery.mjs'
import { startOps } from '../ops/controller-start.mjs'
import { tmp } from './d37-helpers.mjs'

import { generateKeyPairSync } from 'node:crypto'
import { candidateIdentity, captureProvenance, sealArtifact, attestExecution, verifyExecutionAttestation, VERIFICATION_SCOPE } from '../ops/sim/provenance.mjs'
import { RevocationWitness, boundedChainSource, verifyRevocationAuthorityChain } from '../orchestrator/restore/witness.mjs'
import { RevocationAuthority } from '../orchestrator/issuer/revocation-authority.mjs'
import { validateRuntime, executableDigest, closureDigest, unsafeSearchPath } from '../orchestrator/live/trusted-runtime.mjs'
import { containmentIdentity } from '../orchestrator/containment/containment.mjs'
import { PortRuntime } from '../orchestrator/live/adapter-ports.mjs'
import { RegisterBoundPortRuntime, createInertTestPort } from './support/inert-live-assembly.mjs'
import { GATES } from '../orchestrator/activation-gates.mjs'
import { BrokerFence } from '../orchestrator/exclusion/generation.mjs'
import { classifyMutation, failureCauses, titlesOf } from '../ops/sim/mutation-check.mjs'

const lockName = (s) => `dh3-fixture-r2-start-${s}-${process.pid}-${Date.now()}`
const controls = (L, dir, { exclusion, seal = null }) => {
  const cdir = path.join(dir, `c-${Math.random().toString(16).slice(2)}`); mkdirSync(cdir, { recursive: true }); EmergencyContainment.initialize(cdir)
  const containment = new EmergencyContainment({ file: path.join(cdir, 'kill-switch'), ledger: L, now: () => L.now() })
  const sealGate = seal ?? new RestoreSealGate({ ledger: L, policy: null, fetchSeal: async () => ({ ok: false, code: 'RESTORE.NOT_RESTORED' }), now: () => L.now() })
  return { exclusion, containment, sealGate, simulated: true }
}
const engineOf = (L) => ({ ledger: L, cfg: {}, hook() {} })
const writes = (L) => ({ tick: L.meta('last_tick_at'), log: L.db.prepare('SELECT COUNT(*) n FROM authority_log').get().n })

test('R-D38-8: start-up writes NOTHING before the exclusion, containment and restore checks — a brand-new ledger, the first start of an UNFENCED one, and the reopening of a FENCED one, through openLedgerForStart + startOps', async () => {
  assert.equal(startupExclusionCheck({ file: path.join(path.parse(process.cwd()).root, 'dh3-not-temp', 'ledger.sqlite') }, null).code, 'START.TRUST_CONTROLS_REQUIRED', 'a non-temporary ledger never starts without the trust controls')
  const d = tmp('dh3r2-start-'); const iss = GenerationIssuer.create({ file: path.join(d, 'g.json') })
  // (1) BRAND-NEW ledger: fenced right after its schema exists, before its first authority write
  { const lock = await acquireKernelLock(lockName('new')); try { const o = openLedgerForStart(path.join(d, 'new.sqlite'), { lock, issuer: iss, simulated: true }); assert.equal(o.ok, true, o.code); assert.equal(o.ledger.fenceState().state, 'armed'); assert.equal(o.ledger.meta('ops:owner_decision_enforced'), '1'); o.disarm(); o.ledger.close() } finally { await lock.release() } }
  // (2) FIRST start of an existing, never-fenced ledger
  const f = path.join(d, 'l.sqlite'); let L = Ledger.open(f); const before = writes(L)
  for (const exclusion of [null, mintSimulatedExclusion({ held: () => false }), { kind: 'os_fixture', verify: () => true }]) {
    const r = await startOps({ engine: engineOf(L), lockFile: path.join(d, 'a.lock'), startup: controls(L, d, { exclusion }) }); assert.equal(r.ok, false); assert.match(r.code, /^START\./)
  }
  const sim = mintSimulatedExclusion(); assert.equal((await startOps({ engine: engineOf(L), lockFile: path.join(d, 'a.lock'), startup: controls(L, d, { exclusion: sim }) })).code, 'START.LEDGER_NOT_ARMED', 'a verifying exclusion that never ARMED this handle is not enough')
  assert.deepEqual(writes(L), before, 'nothing was written by any refused start'); L.close()
  let lock = await acquireKernelLock(lockName('first')); let o = openLedgerForStart(f, { lock, issuer: iss, simulated: true }); assert.equal(o.ok, true, o.code); L = o.ledger
  let s = await startOps({ engine: engineOf(L), lockFile: path.join(d, 'a.lock'), startup: controls(L, d, { exclusion: o.exclusion }) }); assert.equal(s.ok, true, s.code); assert.notEqual(L.meta('last_tick_at'), null); s.release(); o.disarm(); L.close(); await lock.release()
  // (3) REOPEN of the now FENCED ledger: refused without authorization; containment engaged / restore not verified refuse BEFORE any start-up mutation
  { const U = Ledger.open(f); assert.equal(U.fenceState().state, 'closed', 'an unauthorized open of the fenced ledger writes nothing and starts CLOSED'); assert.equal((await startOps({ engine: engineOf(U), lockFile: path.join(d, 'u.lock'), startup: controls(U, d, { exclusion: mintSimulatedExclusion() }) })).code, 'START.LEDGER_NOT_ARMED'); U.close() }
  lock = await acquireKernelLock(lockName('reopen')); o = openLedgerForStart(f, { lock, issuer: iss, simulated: true }); assert.equal(o.ok, true, o.code); L = o.ledger
  try {
    const c = controls(L, d, { exclusion: o.exclusion }); writeFileSync(c.containment.file, JSON.stringify({ reason: 'owner stop' })); const tick0 = L.meta('last_tick_at')
    assert.equal((await startOps({ engine: engineOf(L), lockFile: path.join(d, 'b.lock'), startup: c })).code, 'CONTAINMENT.ENGAGED'); assert.equal(L.meta('last_tick_at'), tick0, 'no start-up mutation under an engaged switch'); rmSync(c.containment.file)
    assert.equal((await startOps({ engine: engineOf(L), lockFile: path.join(d, 'b.lock'), startup: controls(L, d, { exclusion: o.exclusion, seal: { ensure: async () => ({ ok: false, code: 'RESTORE.SEAL_MISSING' }) } }) })).code, 'RESTORE.SEAL_MISSING'); assert.equal(L.meta('last_tick_at'), tick0)
    s = await startOps({ engine: engineOf(L), lockFile: path.join(d, 'b.lock'), startup: controls(L, d, { exclusion: o.exclusion }) }); assert.equal(s.ok, true, s.code); s.release()
  } finally { o.disarm(); L.close(); await lock.release() }
})

test('EVD-7 (reviewer: clean flag only at start, ignored files invisible, no end-of-run re-check, no signed artifacts): identity at BOTH ends incl. scope trees, the ignored set INSIDE the verification scope and the runtime digest; a change during execution is classified, never exact', () => {
  const id = candidateIdentity(); if (id.ok) { assert.ok(VERIFICATION_SCOPE.every((p) => Object.hasOwn(id.scope_trees, p))); assert.match(id.ignored_digest, /^[0-9a-f]{64}$/); assert.ok(id.ignored_in_scope.every((p) => VERIFICATION_SCOPE.some((s) => p.startsWith(`${s}/`) || p === s)), 'ignored files OUTSIDE the scope are never listed') }
  const start = { ok: true, head: 'a'.repeat(40), tree: 'b'.repeat(40), branch: null, clean: true, dirty_paths: [], scope_trees: { x: 'c' }, ignored_in_scope: [], ignored_count: 0, ignored_digest: 'd'.repeat(64) }
  const p = captureProvenance({ command: ['node', 'x'], kind: 'full_regression', identity: start }); assert.match(p.runtime.exec_sha256, /^[0-9a-f]{64}$/); assert.equal(p.runtime.exec_path, process.execPath)
  const exact = sealArtifact(p, { ok: true }, { end: start }); assert.equal(exact.provenance.execution.classification, 'EXACT_CANDIDATE'); assert.equal(exact.provenance.candidate.exact_candidate, true)
  for (const [end, change] of [[{ ...start, head: 'e'.repeat(40) }, 'head'], [{ ...start, clean: false, dirty_paths: ['x'] }, 'clean'], [{ ...start, ignored_digest: 'f'.repeat(64) }, 'ignored_digest'], [{ ...start, scope_trees: { x: 'z' } }, 'scope_trees']]) {
    const s = sealArtifact(captureProvenance({ command: ['node', 'x'], kind: 'full_regression', identity: start }), { ok: true }, { end }); assert.equal(s.provenance.candidate.exact_candidate, false, change); assert.equal(s.provenance.execution.classification, 'CANDIDATE_CHANGED_DURING_EXECUTION', change); assert.ok(s.provenance.execution.changes.includes(change), change)
  }
  assert.ok(!('_start_identity' in exact.provenance), 'internal start state is not written into the artifact')
  const { publicKey, privateKey } = generateKeyPairSync('ed25519'); const keys = { 'syn-1': publicKey.export({ format: 'der', type: 'spki' }).toString('base64') }
  const att = attestExecution(exact, { keyId: 'syn-1', privateKey }); assert.deepEqual(verifyExecutionAttestation(att, exact, { keys }), { ok: true, simulated: true }); assert.match(att.doc.custody, /SYNTHETIC/)
  assert.equal(verifyExecutionAttestation(att, { ...exact, result_sha256: '0'.repeat(64) }, { keys }).code, 'ATTESTATION.ARTIFACT_MISMATCH'); assert.equal(verifyExecutionAttestation(att, exact, { keys: {} }).code, 'ATTESTATION.UNKNOWN_KEY')
  assert.equal(verifyExecutionAttestation({ ...att, doc: { ...att.doc, simulated: false } }, exact, { keys }).code, 'ATTESTATION.BAD_SIGNATURE'); assert.equal(verifyExecutionAttestation(att, exact, { keys, requireIndependent: true }).code, 'ATTESTATION.NOT_INDEPENDENT', 'a synthetic attestation is never independent custody')
  for (const bad of [null, {}, { doc: {} }, 'x']) assert.equal(verifyExecutionAttestation(bad, exact, { keys }).ok, false)
})

test('OWN-4: the revocation read STAYS synchronous (the decision\'s linearization point — no asynchronous authorization race is introduced) and its I/O is BOUNDED before reading: an oversized chain source or witness store refuses', () => {
  const d = tmp('dh3r2-own4-'); const now = Date.now(); const ra = new RevocationAuthority({ ledgerIdentity: 'led-1' }); ra.revoke('owner-k1', { at: now })
  const file = path.join(d, 'chain.json'); writeFileSync(file, JSON.stringify(ra.list(now))); const src = boundedChainSource(file)
  assert.equal(verifyRevocationAuthorityChain(src.read(), { revocationKeys: ra.publicKeys, ledgerIdentity: 'led-1', now, maxAgeMs: 3_600_000 }).ok, true, 'control: a bounded read of a valid chain')
  assert.throws(() => boundedChainSource(file, { maxBytes: 16 }).read(), (e) => e.code === 'REVOCATION.SOURCE_TOO_LARGE', 'oversized: refused BEFORE it is read'); assert.throws(() => boundedChainSource(path.join(d, 'missing.json')).read())
  const wf = path.join(d, 'w.json'); RevocationWitness.initialize(wf, { ledgerIdentity: 'led-1', revocationKeys: ra.publicKeys }); const w = new RevocationWitness(wf); assert.equal(w.read('led-1').ok, true)
  writeFileSync(wf, readFileSync(wf, 'utf8') + ' '.repeat(70 * 1024)); assert.equal(w.read('led-1').code, 'REVOCATION.WITNESS_CORRUPT', 'an oversized (otherwise VALID) witness store is never parsed')
})

test('N-8 (reviewer: names pinned, not values; LD_PRELOAD / LD_AUDIT / DYLD_* not refused when pinned): executable-resolution VALUES are pinned, PATH is absolute-only, loader-injection names are refused unconditionally; the executable pin is absolute', () => {
  const root = tmp('dh3r2-n8-'); mkdirSync(path.join(root, 'code')); writeFileSync(path.join(root, 'code', 'a.mjs'), 'x\n'); const SAFE = process.platform === 'win32' ? 'C:\\Windows\\System32' : '/usr/bin'
  const pin = { node_version: process.version, exec_path: process.execPath, exec_sha256: executableDigest(process.execPath), exec_argv: [], env_allow: ['LD_PRELOAD', 'LD_AUDIT', 'DYLD_INSERT_LIBRARIES', 'LD_LIBRARY_PATH'], env_values: { PATH: SAFE }, closure: { paths: ['code'], digest: closureDigest(root, ['code']) } }
  const v = (env, p = pin) => validateRuntime({ pin: p, root, env, execArgv: [], version: process.version, execPath: process.execPath, platform: process.platform }).problems
  assert.deepEqual(v({ PATH: SAFE }), [], 'control')
  for (const k of ['LD_PRELOAD', 'LD_AUDIT', 'DYLD_INSERT_LIBRARIES', 'LD_LIBRARY_PATH', 'ld_preload', 'BASH_ENV']) assert.ok(v({ PATH: SAFE, [k]: '/tmp/evil.so' }).includes(`RUNTIME.ENV_REFUSED:${k}`), `${k}: refused even though pinned`)
  assert.deepEqual(v({ PATH: `${SAFE}x` }), ['RUNTIME.ENV_VALUE_MISMATCH:PATH']); assert.deepEqual(v({ PATH: SAFE, COMSPEC: 'C:\\evil\\cmd.exe' }), ['RUNTIME.ENV_VALUE_UNPINNED:COMSPEC'], 'a value-pinned name without a pinned value')
  const rel = process.platform === 'win32' ? `.;${SAFE}` : `.:${SAFE}`; assert.deepEqual(v({ PATH: rel }, { ...pin, env_values: { PATH: rel } }), ['RUNTIME.ENV_PATH_UNSAFE'], 'a pinned relative / current-directory search path is still unsafe')
  assert.equal(unsafeSearchPath('C:\\a;;C:\\b', 'win32'), true); assert.equal(unsafeSearchPath('C:\\a\\..\\b', 'win32'), true); assert.equal(unsafeSearchPath('/usr/bin:/bin', 'linux'), false)
  assert.deepEqual(validateRuntime({ pin: { ...pin, exec_path: 'node.exe' }, root, env: {}, execArgv: [], version: process.version, execPath: process.execPath, platform: process.platform }).problems, ['RUNTIME.EXECUTABLE_PIN_NOT_ABSOLUTE'])
  assert.deepEqual(validateRuntime({ pin: { ...pin, env_values: { NODE_OPTIONS: 'x' } }, root, env: {} }).problems, ['RUNTIME.PIN_MISSING'], 'only executable-resolution names can carry pinned values')
})

test('N-9: the containment switch is bound to its INTENDED identity (location, ledger, switch authority): a relocated / copied / foreign directory is ENGAGED; a live write port refuses an unbound switch; the ACL and owner-switch custody stay B-INFRA', async () => {
  const d = tmp('dh3r2-n9-'); const A = 'a'.repeat(64); const id = containmentIdentity(d, { ledgerIdentity: 'led-1', authority: A }); EmergencyContainment.initialize(d, id)
  const C = new EmergencyContainment({ file: path.join(d, 'kill-switch'), expected: id }); assert.equal(C.identityBound, true); assert.equal(C.engaged().engaged, false, 'control: the intended directory, switch absent')
  assert.equal(new EmergencyContainment({ file: path.join(d, 'kill-switch'), expected: { ...id, ledger_identity: 'led-2' } }).engaged().reason, 'CONTAINMENT.IDENTITY_MISMATCH', 'another ledger')
  assert.equal(new EmergencyContainment({ file: path.join(d, 'kill-switch'), expected: { ...id, authority: 'b'.repeat(64) } }).engaged().reason, 'CONTAINMENT.IDENTITY_MISMATCH', 'another switch authority')
  const moved = tmp('dh3r2-n9m-'); writeFileSync(path.join(moved, '.dh3-containment-initialized'), JSON.stringify({ schema: 'patelrep.developer-harness-v3.containment-directory', version: 1, identity: id }))
  assert.equal(new EmergencyContainment({ file: path.join(moved, 'kill-switch'), expected: id }).engaged().reason, 'CONTAINMENT.IDENTITY_MISMATCH', 'a copied marker in another location')
  const plain = tmp('dh3r2-n9p-'); EmergencyContainment.initialize(plain); assert.equal(new EmergencyContainment({ file: path.join(plain, 'kill-switch'), expected: id }).engaged().reason, 'CONTAINMENT.IDENTITY_MISMATCH', 'a marker without identity')
  assert.throws(() => EmergencyContainment.initialize(tmp('dh3r2-n9x-'), id), /IDENTITY_INVALID/, 'an identity of another location is never written'); assert.throws(() => containmentIdentity(d, { ledgerIdentity: 'led-1', authority: 'short' }), /IDENTITY_INVALID/)
  const unbound = new EmergencyContainment({ file: path.join(plain, 'kill-switch') }); assert.equal(unbound.identityBound, false)
  const closed = GATES.map((g) => ({ ...g, status: 'closed' })); const iss = new GenerationIssuer(); const tok = iss.issue({ ledgerIdentity: 'led-1', holder: 'x' }); const fence = new BrokerFence(null, { authority: iss.authority, ledgerIdentity: 'led-1' }); let sent = 0
  const port = (c) => new RegisterBoundPortRuntime('merger', { transport: async () => { sent += 1; return { status: 200 } }, gates: closed, fence, containment: c })
  await assert.rejects(() => port(unbound).call('merge_pull', {}, { credential: { scope: 'merge' }, generation: tok }), (e) => e.code === 'ADAPTER.CONTAINMENT_IDENTITY_UNBOUND'); assert.equal(sent, 0)
  assert.equal((await port(C).call('merge_pull', {}, { credential: { scope: 'merge' }, generation: tok })).status, 200, 'control: the bound switch'); assert.equal(sent, 1)
})

test('N-10 (reviewer: 70 prefix-only detections, 15 collateral failures; no distinction of incidental errors): DETECTED needs the intended test (exact, or a prefix naming exactly ONE title) failing BY AN ASSERTION; TypeErrors / timeouts are INCIDENTAL; a shared prefix is AMBIGUOUS', () => {
  const out = ['✔ alpha test one (1ms)', '✖ alpha test two (2ms)', '  AssertionError [ERR_ASSERTION]: expected', '✖ beta crash (3ms)', '  TypeError: Cannot read properties of undefined', '✖ gamma slow (4ms)', "  Error [ERR_TEST_FAILURE]: test timed out after 90000ms", '✖ delta domain (5ms)', '  Error: LEDGER.SOMETHING'].join('\n')
  const titles = titlesOf(out); const causes = failureCauses(out); assert.deepEqual(titles, ['alpha test one', 'alpha test two', 'beta crash', 'gamma slow', 'delta domain'])
  assert.deepEqual([...causes.entries()], [['alpha test two', 'assertion'], ['beta crash', 'incidental'], ['gamma slow', 'incidental'], ['delta domain', 'error']])
  const K = (expected, failing) => classifyMutation({ baseline: { status: 0 }, mutated: { status: 1 }, expected, failing, stdout: out, titles, causes })
  assert.equal(K(['alpha test two'], ['alpha test two', 'beta crash']), 'DETECTED', 'exact title, by an assertion (one collateral failure beside it)')
  assert.equal(K(['alpha test'], ['alpha test two']), 'AMBIGUOUS_SIGNATURE', 'the prefix names TWO tests'); assert.equal(K(['alpha'], ['alpha test two']), 'AMBIGUOUS_SIGNATURE')
  assert.equal(K(['alpha test t'], ['alpha test two']), 'DETECTED', 'a prefix naming exactly one test')
  for (const n of ['beta crash', 'gamma slow', 'delta domain']) assert.equal(K([n], [n]), 'INCIDENTAL_FAILURE', `${n}: not an assertion`)
  assert.equal(K(['alpha test two plus more'], ['alpha test two']), 'UNRELATED_FAILURE', 'the former reverse match (a failing name that prefixes the signature) is gone')
})

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------- D3.9-R2 closeout, C1 (doc 72 §2)
const SIM_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '../ops/sim')
/** Source of an evidence tool without its comments (a `//` preceded by whitespace; URLs such as `file:///` are untouched). */
const code = (s) => s.split('\n').map((l) => (/^\s*\/\//.test(l) ? '' : l.replace(/\s\/\/\s.*$/, ''))).join('\n')
/** What the evidence tooling may NOT do (the unratified mechanism of the first R4 tool, and its relatives). @returns {string[]} problems */
export function evidenceToolProblems(text) {
  const c = code(text); const p = []
  if (/['"]clone['"]/.test(c)) p.push('git clone')
  if (/hooksPath/.test(c)) p.push('core.hooksPath override')
  if (/protocol\.(file\.)?allow/.test(c)) p.push('protocol override')
  if (/--no-verify|--no-gpg-sign/.test(c)) p.push('hook / signing bypass')
  if (/(?<![.\w])(execFileSync|execSync|execFile|exec)\s*\(/.test(c) || /import\s*\{[^}]*\b(execFileSync|execSync|execFile|exec)\b[^}]*\}\s*from\s*'node:child_process'/.test(c)) p.push('child_process exec* (git must run through trustedGit)')
  for (const m of c.matchAll(/\b(spawnSync|spawn)\(\s*([^,]+?)\s*,/g)) if (!['process.execPath', 'systemTar()', 'tar'].includes(m[2].trim())) p.push(`${m[1]}(${m[2].trim()}) — only the Node runtime and the absolute system tar may be spawned`)
  return p
}

test('C1 (security acceptance condition): the evidence tooling NEVER clones, overrides core.hooksPath / protocol settings, bypasses hooks or runs a bare git process — Git runs only through trustedGit; the original unratified line is detected', () => {
  const files = readdirSync(SIM_DIR).filter((f) => f.endsWith('.mjs')); assert.ok(files.includes('authority-configs.mjs') && files.includes('disposable-export.mjs') && files.includes('repro-capture.mjs'))
  for (const f of files) assert.deepEqual(evidenceToolProblems(readFileSync(path.join(SIM_DIR, f), 'utf8')), [], `${f}: no prohibited mechanism`)
  // the guard really detects each form (the original mechanism, verbatim, and its relatives)
  const original = "execFileSync(g.exe, ['-c', 'core.hooksPath=', '-c', 'core.autocrlf=false', '-c', 'credential.helper=', 'clone', '--quiet', '--no-hardlinks', '--no-checkout', ROOT, dir], { stdio: ['ignore', 'ignore', 'ignore'], windowsHide: true, shell: false })"
  const hits = evidenceToolProblems(original); assert.ok(hits.includes('git clone') && hits.includes('core.hooksPath override') && hits.some((x) => /child_process exec/.test(x)), JSON.stringify(hits))
  assert.ok(evidenceToolProblems("spawnSync(g.exe, ['archive'])").length === 1, 'a bare git process'); assert.ok(evidenceToolProblems("spawnSync('tar', ['-xf'])").length === 1, 'a bare (PATH-resolved) tar')
  assert.ok(evidenceToolProblems("git('-c', 'protocol.file.allow=always', 'fetch')").includes('protocol override')); assert.ok(evidenceToolProblems("git('commit', '--no-verify')").includes('hook / signing bypass'))
  assert.deepEqual(evidenceToolProblems("// clone, hooksPath: mentioned in a comment only\nconst x = spawnSync(process.execPath, [])\nconst y = spawnSync(systemTar(), [])"), [], 'comments and the two permitted spawns are fine')
  // and trusted-git's own hardening (hooks stay disabled, no protocol) is untouched
  const tg = readFileSync(path.join(SIM_DIR, '../../authority/trusted-git.mjs'), 'utf8'); assert.ok(tg.includes("'core.hooksPath='") && tg.includes("'protocol.allow=never'") && tg.includes("'protocol.file.allow=never'"))
})

/** A tiny SOURCE repository built only with trustedGit plumbing (no clone, no hook). */
function sourceRepo() {
  const g = resolveGit({ forbiddenRoots: [] }); assert.equal(g.ok, true, g.code); const dir = tmp('dh3r2-src-'); const run = (...a) => trustedGit(g.exe, dir, a).toString()
  mkdirSync(path.join(dir, 'sub/deep'), { recursive: true }); writeFileSync(path.join(dir, 'a.txt'), 'alpha\n'); writeFileSync(path.join(dir, 'sub/b.txt'), 'bravo\r\nwith crlf kept\r\n'); writeFileSync(path.join(dir, 'sub/deep/c.bin'), Buffer.from([0, 1, 2, 255, 254]))
  run('init', '--quiet'); run('-c', 'core.autocrlf=false', 'add', '-A', '--force'); const tree = run('write-tree').trim()
  const head = run('-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit-tree', tree, '-m', 'source').trim(); run('update-ref', 'HEAD', head)
  return { g, dir, head, tree }
}

test('C1 replacement: the archive export is the EXACT commit (every blob id verified), lives in an owned directory whose TEMP / HOME sit beside — never around — the repository, becomes a repository with the SAME tree id, and is removed afterwards', () => {
  const s = sourceRepo(); const ex = exportCommit({ root: s.dir, commit: s.head, prefix: 'dh3r2-cfgtest-', git: s.g })
  try {
    assert.equal(ex.source.head, s.head); assert.equal(ex.source.tree, s.tree); assert.equal(ex.verification.ok, true); assert.equal(ex.verification.files, 3); assert.match(ex.archive.sha256, /^[0-9a-f]{64}$/); assert.equal(path.basename(ex.tar).toLowerCase(), process.platform === 'win32' ? 'tar.exe' : 'tar'); assert.equal(ex.tar, systemTar())
    for (const d of [ex.dir, ex.tmp, ex.home]) assert.equal(path.dirname(d), ex.work, 'every directory the suites touch is inside the one owned directory')
    assert.ok(!ex.dir.startsWith(`${ex.tmp}${path.sep}`) && !ex.tmp.startsWith(`${ex.dir}${path.sep}`), 'the repository is NOT inside the suites\' TEMP (the CR-7 "outside temp" assertions of d35-review-remediation / d35-lifecycle-proposal depend on this)')
    assert.equal(readFileSync(path.join(ex.dir, 'sub/b.txt'), 'utf8'), 'bravo\r\nwith crlf kept\r\n', 'bytes exactly as committed (no eol conversion)')
    const repo = materializeRepository(ex); assert.equal(repo.tree, s.tree, 'the disposable repository has the source tree id'); assert.notEqual(repo.head, s.head, 'and its own single commit')
    assert.equal(trustedGit(s.g.exe, ex.dir, ['status', '--porcelain', '--untracked-files=all']).toString().trim(), '', 'clean'); assert.equal(trustedGit(s.g.exe, ex.dir, ['rev-list', '--count', 'HEAD']).toString().trim(), '1')
    assert.equal(existsSync(path.join(ex.dir, '.git/hooks/pre-commit')), false, 'no active hook exists in the fresh repository (none was disabled)')
  } finally { ex.dispose() }
  assert.equal(existsSync(ex.work), false, 'the owned directory is removed')
})

test('C1 replacement: a missing, extra or altered file in the export is REFUSED (EXPORT.NOT_THE_COMMIT) — identity and completeness are verified against the commit, not assumed', () => {
  const s = sourceRepo(); const entries = listCommitFiles(s.g, s.dir, s.head); assert.deepEqual(entries.map((e) => e.path).sort(), ['a.txt', 'sub/b.txt', 'sub/deep/c.bin'])
  assert.equal(entries.find((e) => e.path === 'a.txt').sha, gitBlobId(Buffer.from('alpha\n')), 'the blob id is git\'s own (hash-object)')
  const ex = exportCommit({ root: s.dir, commit: s.head, prefix: 'dh3r2-cfgtest2-', git: s.g })
  try {
    assert.equal(verifyExtraction(ex.dir, entries).ok, true, 'control')
    writeFileSync(path.join(ex.dir, 'a.txt'), 'alpha!\n'); assert.deepEqual(verifyExtraction(ex.dir, entries).different, ['a.txt'])
    writeFileSync(path.join(ex.dir, 'a.txt'), 'alpha\n'); writeFileSync(path.join(ex.dir, 'extra.txt'), 'x'); assert.deepEqual(verifyExtraction(ex.dir, entries).extra, ['extra.txt'])
    rmSync(path.join(ex.dir, 'extra.txt')); rmSync(path.join(ex.dir, 'sub/deep/c.bin')); assert.deepEqual(verifyExtraction(ex.dir, entries).missing, ['sub/deep/c.bin'])
    writeFileSync(path.join(ex.dir, 'sub/deep/c.bin'), Buffer.from([0, 1, 2, 255, 254])); assert.equal(verifyExtraction(ex.dir, entries).ok, true, 'restored')
    assert.throws(() => exportCommit({ root: s.dir, commit: '0'.repeat(40), git: s.g }), /GIT\.COMMAND_FAILED/, 'an unknown commit exports nothing')
  } finally { ex.dispose() }
})
