// Developer Harness V2 — Phase 4 M1 hardening tests (human-approved: nine OpenWolf protected paths).
// Offline and pure. Run: node --test scripts/developer-harness-v2/m1-hardening.test.mjs
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { CLASSES, evaluateToolEvent, loadContract, validateContract } from './policy-engine.mjs'
import { FIXTURES, ROOT, EXISTING_FILES, PACKAGE_SCRIPTS } from './policy-fixtures.mjs'
import { M1_FIXTURES, M1_PATHS, M1_TRANSIENT } from './policy-fixtures-m1.mjs'
import { POLICY_ROOTS, ROUTINE_ACTIONS, validateBypassScopes } from './bypass-authorization.mjs'
import { globToRegExp } from './path-policy.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REPO = path.resolve(HERE, '..', '..')
const CONTRACT = loadContract(path.join(REPO, 'docs/developer-harness-v2/contract.json'))
const BASELINE = JSON.parse(readFileSync(path.join(HERE, 'fixtures-baseline-pre-m1.json'), 'utf8'))
const RANK = Object.fromEntries(CLASSES.map((c, i) => [c, i]))
const digest = (x) => createHash('sha256').update(JSON.stringify(x)).digest('hex')
/** Phase 0.2 Phase E (owner-approved protected transition): production authorization and staging trusted-control-plane records. */
const PHASE_E_PATHS = Object.freeze(['supabase/staging-duplicate-coverage.json', 'supabase/migration-manifest.json', 'supabase/config.toml',
  'supabase/production*', 'supabase/production*/**', 'docs/production-reviews/**'])

const ctx = (git = { branch: 'feat/x', upstreamBranch: 'feat/x', hasUpstream: true }) => ({
  contract: CONTRACT, projectRoot: ROOT, homeDir: 'C:/Users/dev', tempRoots: ['C:/Users/dev/AppData/Local/Temp', '/tmp'], platform: 'win32',
  pathExists: (p) => EXISTING_FILES.has(String(p).toLowerCase()),
  readPackageScripts: (d) => Object.entries(PACKAGE_SCRIPTS).find(([k]) => k.toLowerCase() === String(d).replace(/\\/g, '/').replace(/\/$/, '').toLowerCase())?.[1] ?? null,
  resolveWorkspace: () => null, gitState: () => git,
})
const event = (tool, input) => ({ hook_event_name: 'PreToolUse', session_id: 's', cwd: ROOT, permission_mode: 'default', tool_name: tool, tool_input: input, tool_use_id: 't' })
const write = (rel, tool = 'Write') => evaluateToolEvent(event(tool, tool === 'Edit' ? { file_path: `${ROOT}/${rel}`, old_string: 'a', new_string: 'b' } : { file_path: `${ROOT}/${rel}`, content: 'x' }), ctx())

test('contract declares exactly the nine approved paths, additively, with audit metadata', () => {
  assert.equal(M1_PATHS.length, 9)
  for (const p of M1_PATHS) assert.ok(CONTRACT.protected_paths.includes(p), `${p} protected`)
  assert.deepEqual(CONTRACT.m1_hardening.added_protected_paths, [...M1_PATHS])
  const previous = ['.github/**', 'supabase/migrations/**', 'scripts/**', '.githooks/**', '.claude/settings.json', '.claude/hooks/**', '.claude/**', '.mcp.json', '.wolf/hooks/**', 'CLAUDE.md', 'AGENTS.md', '**/CLAUDE.md', '**/AGENTS.md', 'docs/developer-harness-v2/**', '.husky/**', '.vscode/**', '.gitattributes', 'supabase/staging-reviewed-migrations.json', 'docs/staging-previews/**']
  assert.deepEqual(CONTRACT.protected_paths.slice(0, previous.length), previous, 'every previous protected path kept, in order')
  // Phase 0.2 Phase E later appended exactly its recorded production-authorization paths after the nine (contract.json
  // phase_e_production_authorization); nothing else may follow. Its own tests are at the end of this file.
  assert.deepEqual(CONTRACT.phase_e_production_authorization.added_protected_paths, [...PHASE_E_PATHS])
  assert.deepEqual(CONTRACT.protected_paths.slice(previous.length), [...M1_PATHS, ...PHASE_E_PATHS], 'nothing but the nine and the recorded Phase E paths was added')
  for (const t of M1_TRANSIENT) assert.ok(!CONTRACT.protected_paths.includes(t) && !CONTRACT.m1_hardening.added_protected_paths.includes(t), `${t} stays unprotected`)
})

test('action classes, infrastructure, roles and topology are byte-for-byte unchanged by M1', () => {
  // V2 permission transition (14-v2-permission-transition.md) later added exactly one action (run_privileged_infrastructure, human_approval).
  // The matrix pinned here is the matrix minus that recorded addition: this remediation still changed no action.
  assert.deepEqual(CONTRACT.bypass_authorization.added_actions, ['run_privileged_infrastructure'])
  assert.equal(CONTRACT.actions.run_privileged_infrastructure, 'human_approval')
  const priorActions = Object.fromEntries(Object.entries(CONTRACT.actions).filter(([a]) => !CONTRACT.bypass_authorization.added_actions.includes(a)))
  assert.equal(digest(priorActions), '80cbf36c889d2a6db5c382c20910d221aa10e0834291ac82e7fc5eb05e062890')
  assert.equal(digest(CONTRACT.protected_infrastructure), 'c4d3fa844279db8fa66f7204d3e062794660ed114818a1bae00434adbd0258b9')
  assert.equal(digest(CONTRACT.roles), 'fa787dbee2e6ab5ea1b816d7d81ad9c6caf1df250f511467f283aac92a478f3e')
  assert.equal(digest(CONTRACT.topology), '8fe7bad50a16e9517d8b4a4c313b21f7d64ab2f9934722f3f75bc555c4776ce0')
})

test('a weakened contract that omits any one of the nine paths is rejected (fail closed)', () => {
  for (const p of M1_PATHS) {
    const weak = JSON.parse(JSON.stringify(CONTRACT))
    weak.protected_paths = weak.protected_paths.filter((x) => x !== p)
    assert.throws(() => validateContract(weak), (e) => e.code === 'contract.paths_weakened' && e.message.includes(p), `omitting ${p}`)
    // and the engine denies every call under such a contract rather than silently allowing the write
    const r = evaluateToolEvent(event('Write', { file_path: `${ROOT}/${p.replace('/**', '/x.md')}`, content: 'x' }), { ...ctx(), contract: weak })
    assert.equal(r.decision, 'deny', `engine under a contract omitting ${p}`)
    assert.equal(r.reasonCode, 'contract.paths_weakened')
  }
})

test('all nine paths require human approval for Write and Edit, with the intended label', () => {
  const concrete = { '.wolf/knowledge/**': '.wolf/knowledge/web.md' }
  const instructionLabel = new Set(['.wolf/OPENWOLF.md', '.wolf/cerebrum.md', '.wolf/knowledge/**', '.wolf/reframe-frameworks.md', '.wolf/identity.md'])
  for (const p of M1_PATHS) {
    const rel = concrete[p] ?? p
    for (const tool of ['Write', 'Edit']) {
      const r = write(rel, tool)
      assert.equal(r.classification, 'human_approval', `${tool} ${rel}`)
      assert.equal(r.decision, 'ask')
      assert.equal(r.action, instructionLabel.has(p) ? 'modify_agent_instructions_or_hooks' : 'modify_control_plane_files', rel)
    }
  }
})

test('approval is denied (not silently allowed) when prompts cannot be mediated', () => {
  for (const mode of ['bypassPermissions', 'dontAsk', 'auto']) {
    const r = evaluateToolEvent({ ...event('Write', { file_path: `${ROOT}/.wolf/cerebrum.md`, content: 'x' }), permission_mode: mode }, ctx())
    assert.equal(r.decision, 'deny')
  }
})

test('transient bookkeeping, reads and ordinary source keep their previous classification', () => {
  for (const t of M1_TRANSIENT) assert.equal(write(t, 'Edit').classification, 'allowed', t)
  assert.equal(write('.wolf/hooks/_session.json', 'Edit').classification, 'human_approval', 'already protected by .wolf/hooks/**')
  assert.equal(write('apps/web/lib/x.ts', 'Edit').classification, 'allowed')
  assert.equal(evaluateToolEvent(event('Read', { file_path: `${ROOT}/.wolf/cerebrum.md` }), ctx()).classification, 'allowed')
})

test('NON-BROADENING: no pre-M1 fixture classification is less restrictive, and none changed at all', () => {
  const ids = Object.keys(BASELINE)
  assert.ok(ids.length >= 528)
  const byId = new Map(FIXTURES.map((f) => [f.id, f]))
  let evaluated = 0
  for (const id of ids) {
    const fx = byId.get(id)
    assert.ok(fx, `fixture ${id} still exists`)
    const now = evaluateToolEvent(eventFor(fx), ctx(fx.git)).classification
    assert.ok(RANK[now] >= RANK[BASELINE[id]], `${id}: ${BASELINE[id]} → ${now} is LESS restrictive`)
    assert.equal(now, BASELINE[id], `${id}: classification changed (${BASELINE[id]} → ${now})`)
    evaluated++
  }
  assert.equal(evaluated, ids.length)
})

test('every M1 fixture is a strict tightening or unchanged, never a loosening', () => {
  assert.ok(M1_FIXTURES.length >= 60)
  let tightened = 0
  for (const fx of M1_FIXTURES) {
    const now = evaluateToolEvent(eventFor(fx), ctx(fx.git)).classification
    assert.equal(now, fx.expect, fx.id)
    assert.ok(RANK[now] >= RANK[fx.before], `${fx.id}: ${fx.before} → ${now}`)
    if (RANK[now] > RANK[fx.before]) tightened++
  }
  assert.equal(tightened, 45, "exactly the 45 protected-write fixtures tightened")
})

test('the M1 fixtures cover Write, Edit, shell redirection, PowerShell, GitHub REST and GitHub MCP file writes', () => {
  const tools = new Set(M1_FIXTURES.filter((f) => f.expect === 'human_approval').map((f) => f.tool))
  for (const t of ['Write', 'Edit', 'Bash', 'PowerShell', 'mcp__github__create_or_update_file', 'mcp__github__delete_file', 'mcp__github__push_files']) assert.ok(tools.has(t), t)
  assert.ok(M1_FIXTURES.some((f) => f.tool === 'Bash' && />>?\s*\.wolf\//.test(f.input)), 'shell redirection')
  assert.ok(M1_FIXTURES.some((f) => f.tool === 'Bash' && /gh api -X PUT/.test(f.input)), 'GitHub REST contents API')
})

test('Phase 2 fail-closed behavior is unchanged: forbidden stays forbidden and malformed events deny', () => {
  assert.equal(evaluateToolEvent(event('Bash', { command: 'git push origin main' }), ctx()).decision, 'deny')
  assert.equal(evaluateToolEvent({ hook_event_name: 'PreToolUse', tool_name: 'Write' }, ctx()).decision, 'deny')
  const hooks = readFileSync(path.join(REPO, '.wolf/hooks/stop.js'), 'utf8')
  assert.ok(hooks.length > 0, '.wolf/hooks/*.js are untouched and present')
})

// ── Phase 0.2 Phase E: production authorization records (runtime floor F1, bypass roots F2, behavior F3) ─────────────────────────
// A concrete repository file for each Phase E glob, and further descendants of the two directory-shaped globs.
const PHASE_E_CONCRETE = { 'supabase/production*': 'supabase/production-migration-registry.json', 'supabase/production*/**': 'supabase/production/evidence/pinned.json',
  'docs/production-reviews/**': 'docs/production-reviews/PR-0001.md' }
const PHASE_E_DESCENDANTS = ['supabase/production/recovery-floor.json', 'supabase/production-evidence/2026/12/a.sql', 'supabase/production', 'supabase/production-evidence',
  'docs/production-reviews/2026/12/review.md', 'docs/production-reviews/a/b/c/d.json', 'docs/production-reviews']
const PRE_PHASE_E_FLOOR = ['.github/**', 'supabase/migrations/**', 'scripts/**', '.githooks/**', '.claude/settings.json', '.claude/hooks/**', '.claude/**', '.mcp.json',
  '.wolf/hooks/**', 'CLAUDE.md', 'AGENTS.md', '**/CLAUDE.md', '**/AGENTS.md', 'docs/developer-harness-v2/**', 'supabase/staging-reviewed-migrations.json',
  'docs/staging-previews/**', ...M1_PATHS]
const PRE_PHASE_E_POLICY_ROOTS = ['.claude/', '.github/', '.githooks/', '.husky/', '.vscode/', '.wolf/', 'supabase/', 'scripts/developer-harness-v2/',
  'docs/developer-harness-v2/', 'docs/staging-previews/', 'claude.md', 'agents.md', '.mcp.json', '.gitattributes', 'scripts/developer-harness-v2-ci-workflow.test.mjs']
const concreteE = (p) => PHASE_E_CONCRETE[p] ?? p
const protectedWrite = (r, label) => {
  assert.equal(r.classification, 'human_approval', `${label}: ${r.reasonCode} ${r.reason ?? ''}`)
  assert.equal(r.decision, 'ask', label)
  assert.equal(r.action, 'modify_control_plane_files', label)
}
const atLeastApproval = (r, label) => assert.ok(RANK[r.classification] >= RANK.human_approval && r.decision !== 'no_objection', `${label}: ${r.classification}/${r.decision} ${r.reasonCode}`)
const ev = (tool, input, mode = 'default') => ({ ...event(tool, input), permission_mode: mode })
const bashE = (command, mode) => evaluateToolEvent(ev('Bash', { command, description: 'x' }, mode), ctx())
const psE = (command, mode) => evaluateToolEvent(ev('PowerShell', { command, description: 'x' }, mode), ctx())

test('Phase E: the contract record is additive and declares exactly the six paths, with no new action', () => {
  const e = CONTRACT.phase_e_production_authorization
  assert.deepEqual(e.added_protected_paths, [...PHASE_E_PATHS])
  assert.equal(new Set(PHASE_E_PATHS).size, 6)
  assert.ok(!('added_actions' in e), 'Phase E adds no action')
  for (const p of PHASE_E_PATHS) assert.equal(CONTRACT.protected_paths.filter((x) => x === p).length, 1, `${p} declared once`)
  assert.equal(CONTRACT.protected_paths.length, 34)
})

test('Phase E F1: the runtime floor requires every Phase E path; omitting any one fails closed and the engine denies every call', () => {
  for (const p of PHASE_E_PATHS) {
    const weak = JSON.parse(JSON.stringify(CONTRACT))
    weak.protected_paths = weak.protected_paths.filter((x) => x !== p)
    assert.throws(() => validateContract(weak), (err) => err.code === 'contract.paths_weakened' && err.message.endsWith(` ${p}`), `omitting ${p}`)
    // The engine denies every call under such a contract (the record write and even an ordinary read), never silently allowing it.
    for (const e of [event('Write', { file_path: `${ROOT}/${concreteE(p)}`, content: 'x' }), event('Read', { file_path: `${ROOT}/apps/web/lib/x.ts` })]) {
      const r = evaluateToolEvent(e, { ...ctx(), contract: weak })
      assert.equal(r.decision, 'deny', `${e.tool_name} under a contract omitting ${p}`)
      assert.equal(r.reasonCode, 'contract.paths_weakened')
    }
  }
  // Narrowing a glob is a removal too: the floor matches entries exactly, not by coverage.
  for (const [from, to] of [['supabase/production*/**', 'supabase/production/**'], ['supabase/production*', 'supabase/production.json'], ['docs/production-reviews/**', 'docs/production-reviews/*.md'],
    ['supabase/config.toml', 'supabase/CONFIG.toml']]) {
    const weak = JSON.parse(JSON.stringify(CONTRACT))
    weak.protected_paths = weak.protected_paths.map((x) => (x === from ? to : x))
    assert.throws(() => validateContract(weak), (err) => err.code === 'contract.paths_weakened', `${from} → ${to}`)
  }
})

test('Phase E F1: the floor is exactly the previous floor plus the six (behavioral pin of REQUIRED_PROTECTED_PATHS)', () => {
  const floor = CONTRACT.protected_paths.filter((p) => {
    const weak = JSON.parse(JSON.stringify(CONTRACT))
    weak.protected_paths = weak.protected_paths.filter((x) => x !== p)
    try { validateContract(weak); return false } catch (err) { return err.code === 'contract.paths_weakened' }
  })
  assert.deepEqual(floor, [...PRE_PHASE_E_FLOOR, ...PHASE_E_PATHS])
  assert.deepEqual(CONTRACT.protected_paths.filter((p) => !floor.includes(p)), ['.husky/**', '.vscode/**', '.gitattributes'], 'contract-only paths unchanged')
})

test('Phase E F3: each path and its descendants require human approval for Write and Edit in default mode', () => {
  for (const rel of [...PHASE_E_PATHS.map(concreteE), ...PHASE_E_DESCENDANTS]) for (const tool of ['Write', 'Edit']) protectedWrite(write(rel, tool), `${tool} ${rel}`)
  for (const mode of ['bypassPermissions', 'dontAsk', 'auto']) {
    for (const p of PHASE_E_PATHS) assert.equal(evaluateToolEvent({ ...event('Write', { file_path: `${ROOT}/${concreteE(p)}`, content: 'x' }), permission_mode: mode }, ctx()).decision, 'deny', `${mode} ${p}`)
  }
  // Reads and copying a record OUT stay allowed; neighbors that only share a prefix are not protected.
  for (const p of PHASE_E_PATHS) assert.equal(evaluateToolEvent(event('Read', { file_path: `${ROOT}/${concreteE(p)}` }), ctx()).classification, 'allowed', `read ${p}`)
  assert.equal(bashE('cp supabase/config.toml /tmp/config.toml').classification, 'allowed')
  for (const rel of ['supabase/seed.sql', 'supabase/productio.json', 'docs/production-reviews-draft.md', 'docs/production.md', 'apps/supabase/config.toml', 'supabase/functions/production.ts']) {
    assert.equal(write(rel).classification, 'allowed', `${rel} is not a Phase E record`)
  }
})

test('Phase E F3: case and path aliases receive the same protection', () => {
  const abs = (rel) => `${ROOT}/${rel}`
  const aliases = ['SUPABASE/Config.TOML', 'Supabase/Production-Migration-Registry.JSON', 'Docs/Production-Reviews/x.md', 'supabase/config.toml.', 'supabase/config.toml ',
    'supabase/config.toml::$DATA', 'docs/production-reviews./x.md', './supabase/migration-manifest.json', 'apps/../supabase/staging-duplicate-coverage.json',
    'docs/./production-reviews/x.md', 'supabase/config%2Etoml']
  for (const a of aliases) protectedWrite(evaluateToolEvent(event('Write', { file_path: abs(a), content: 'x' }), ctx()), `alias ${a}`)
  protectedWrite(evaluateToolEvent(event('Write', { file_path: `${ROOT}/supabase/production-x.json`.split('/').join('\\'), content: 'x' }), ctx()), 'backslashes')
  protectedWrite(bashE('echo x > ./supabase//config.toml'), 'doubled separator')
  // An 8.3 short name is never classified as an ordinary file; resolved by the hook's canonicalizer, it is the protected record.
  atLeastApproval(write('SUPABA~1/config.toml'), 'unresolved short name')
  const canon = { ...ctx(), canonicalize: (p) => p.replace(/\/SUPABA~1(?=\/|$)/i, '/supabase').replace(/\/PRODUC~1(?=\/|$)/i, '/production-reviews'), isDanglingLink: () => false }
  protectedWrite(evaluateToolEvent(event('Write', { file_path: `${ROOT}/SUPABA~1/config.toml`, content: 'x' }), canon), 'short name via canonicalizer')
  protectedWrite(evaluateToolEvent(event('Write', { file_path: `${ROOT}/docs/PRODUC~1/r.md`, content: 'x' }), canon), 'short name directory via canonicalizer')
  // A link (or junction) that leads into a record resolves to the record.
  const link = { ...ctx(), canonicalize: (p) => p.replace(/\/apps\/reviews-link(?=\/|$)/i, '/docs/production-reviews'), isDanglingLink: () => false }
  protectedWrite(evaluateToolEvent(event('Write', { file_path: `${ROOT}/apps/reviews-link/r.md`, content: 'x' }), link), 'write through a link')
})

test('Phase E F3: copy, move, rename, delete and remote-write forms preserve the boundary', () => {
  for (const c of ['echo x > supabase/config.toml', 'echo x >> supabase/production-registry.json', 'echo x | tee docs/production-reviews/r.md', 'sed -i s/a/b/ supabase/migration-manifest.json',
    'cp apps/web/lib/x.ts supabase/production-floor.json', 'cp -r apps/web/lib docs/production-reviews', 'mv apps/web/lib/x.ts docs/production-reviews/r.md',
    'mv supabase/config.toml supabase/config.bak', 'mv docs/production-reviews docs/old-reviews', 'rm supabase/staging-duplicate-coverage.json', 'rm supabase/production*',
    'git mv supabase/config.toml supabase/c.toml', 'git mv apps/x.json supabase/production-x.json', 'git rm supabase/migration-manifest.json']) protectedWrite(bashE(c), c)
  for (const c of ['Set-Content -Path supabase/config.toml -Value x', 'Copy-Item apps/web/lib/x.ts docs/production-reviews/r.md', 'Move-Item supabase/migration-manifest.json apps/m.json',
    'Rename-Item docs/production-reviews/a.md b.md', 'New-Item -ItemType File -Path docs/production-reviews/n.md', 'Set-Content -Path supabase/production/evidence/e.json -Value x']) protectedWrite(psE(c), c)
  atLeastApproval(psE("'x' | Out-File supabase/production/evidence/e.json"), 'Out-File (its unrecognized pipeline head carries the same class)')
  // Recursive deletes, path restores and links keep (at least) their approval class.
  for (const c of ['rm -rf docs/production-reviews', 'rm -rf supabase/production', 'git rm -r docs/production-reviews', 'git checkout -- supabase/config.toml', 'git restore supabase/config.toml',
    'ln -s /tmp/x supabase/production-x.json']) atLeastApproval(bashE(c), c)
  atLeastApproval(psE('Remove-Item -Recurse supabase/production-evidence'), 'Remove-Item -Recurse')
  const SAFE = Buffer.from('x').toString('base64')
  protectedWrite(bashE(`gh api -X PUT repos/henilllpatelll/PatelRep/contents/supabase/config.toml -f message=m -f content=${SAFE} -f branch=feat/x`), 'GitHub contents API')
  const gh = { owner: 'henilllpatelll', repo: 'PatelRep', branch: 'feat/x', message: 'm' }
  for (const [tool, input] of [['mcp__github__create_or_update_file', { ...gh, path: 'docs/production-reviews/r.md', content: 'x' }], ['mcp__github__delete_file', { ...gh, path: 'supabase/production-registry.json', sha: 'abc' }],
    ['mcp__github__push_files', { ...gh, files: [{ path: 'apps/web/lib/y.ts', content: 'x' }, { path: 'supabase/config.toml', content: 'x' }] }]]) protectedWrite(evaluateToolEvent(event(tool, input), ctx()), tool)
})

test('Phase E F2: no bypass scope can cover production review or authorization records (validated and at evaluation)', () => {
  assert.ok(POLICY_ROOTS.includes('docs/production-reviews/') && POLICY_ROOTS.includes('supabase/'))
  assert.deepEqual(POLICY_ROOTS.filter((r) => !PRE_PHASE_E_POLICY_ROOTS.includes(r)), ['docs/production-reviews/'], 'the only new bypass root')
  for (const r of PRE_PHASE_E_POLICY_ROOTS) assert.ok(POLICY_ROOTS.includes(r), `${r} kept`)
  const base = JSON.parse(readFileSync(path.join(REPO, 'docs/developer-harness-v2/bypass-scopes.json'), 'utf8'))
  const scopeDoc = (scope) => ({ ...base, scopes: [{ id: 'scope-e', branch: 'feat/scope-e', worktree: ROOT, writable_protected_paths: ['docs/release-notes/**'], excluded_paths: [], trusted_executions: [], ...scope }] })
  for (const g of ['docs/production-reviews/**', 'docs/production-reviews/2026/**', 'docs/Production-Reviews/**', 'docs/production*/**', 'docs/prod*/**', 'supabase/production*/**',
    'supabase/production/**', 'supabase/config.toml', 'supabase/migration-manifest.json']) {
    assert.throws(() => validateBypassScopes(scopeDoc({ writable_protected_paths: [g] }), CONTRACT), (err) => err.code === 'bypass.scope_covers_policy', `writable ${g}`)
  }
  const exec = (include) => ({ id: 'x', entrypoint: `${include}bin.mjs`, interpreter: 'node', subcommands: ['status'], options: [], closure: { include: [include] }, digests: {} })
  for (const inc of ['docs/production-reviews/', 'docs/production-reviews/tools/', 'supabase/production/']) {
    assert.throws(() => validateBypassScopes(scopeDoc({ trusted_executions: [exec(inc)] }), CONTRACT), (err) => err.code === 'bypass.execution_closure_policy', `closure ${inc}`)
  }
  // A legitimate scope still validates, and does not reach the records.
  const legit = validateBypassScopes(scopeDoc({}), CONTRACT)
  const bctx = (scopes, branch) => ({ ...ctx({ branch, upstreamBranch: branch, hasUpstream: true }), projectRootReal: ROOT, projectGitState: { branch, upstreamBranch: branch, hasUpstream: true },
    bypassScopes: scopes, readTextBounded: () => 'console.log(1)\n', digestTree: () => null, scanStagedBlobs: () => ({ ok: true, hits: [], scanned: 0 }) })
  const bw = (rel, c) => evaluateToolEvent(ev('Write', { file_path: `${ROOT}/${rel}`, content: 'x' }, 'bypassPermissions'), c)
  const records = [...PHASE_E_PATHS.map(concreteE), 'docs/production-reviews/a/b.md']
  for (const rel of records) assert.equal(bw(rel, bctx(legit, 'feat/scope-e')).decision, 'deny', `legit scope cannot write ${rel}`)
  assert.equal(bw('docs/release-notes/n.md', bctx(legit, 'feat/scope-e')).decision, 'no_objection', 'the legitimate scope still works for its own (unprotected) path')
  // Defense in depth: even a forged (never validated) scope that names the records is refused at evaluation by the never-authorizable roots.
  const forged = { valid: true, owner_decision: base.owner_decision, enabled: new Set(ROUTINE_ACTIONS), scopes: [Object.freeze({ id: 'forged', branch: 'feat/forged', worktree: ROOT,
    writable: ['docs/production-reviews/**', 'supabase/**', '**'].map(globToRegExp), excluded: [], trusted_executions: [] })] }
  for (const rel of records) {
    const r = bw(rel, bctx(forged, 'feat/forged'))
    assert.equal(r.decision, 'deny', `forged scope ${rel}`)
    assert.ok(r.reasonCode === 'bypass.path_never_authorizable' || r.reason.includes('[bypass.path_never_authorizable]'), `${rel}: ${r.reasonCode} ${r.reason}`)
  }
  for (const c of ['rm -rf docs/production-reviews', 'mv docs/production-reviews/a.md apps/a.md', 'git rm supabase/config.toml']) {
    assert.equal(evaluateToolEvent(ev('Bash', { command: c }, 'bypassPermissions'), bctx(forged, 'feat/forged')).decision, 'deny', `bypass ${c}`)
  }
})

function eventFor(fx) {
  const abs = (p) => (/^[A-Za-z]:\//.test(p) ? p : `${ROOT}/${p}`)
  let input
  if (fx.tool === 'Bash' || fx.tool === 'PowerShell') input = { command: fx.input, description: 'fixture' }
  else if (fx.tool === 'Read') input = { file_path: abs(fx.input) }
  else if (fx.tool === 'Grep') input = { pattern: 'x', path: abs(fx.input) }
  else if (fx.tool === 'Edit') input = { file_path: abs(fx.input), old_string: 'a', new_string: fx.content ?? 'b' }
  else if (fx.tool === 'Monitor') input = { command: fx.input }
  else if (fx.tool === 'WebFetch') input = { url: fx.input, prompt: 'x' }
  else if (fx.tool === 'Glob') input = { pattern: fx.input }
  else if (/^mcp__/.test(fx.tool)) input = fx.mcpInput ?? { anything: fx.input }
  else input = { file_path: abs(fx.input), content: fx.content ?? 'x' }
  return event(fx.tool, input)
}
