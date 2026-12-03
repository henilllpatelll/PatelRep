import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { parseTrailers } from './recovery-lineage.mjs'
import { buildCommitMessage, publishRepair, renderPrBody } from './publish-release-engineer-repair.mjs'

const REPO = 'acme/patelrep'
const REPAIR_SHA = 'b'.repeat(40)
const NEW_SHA = 'e'.repeat(40)
const ROOT = '37170000001'

const openPr = (overrides = {}) => ({
  number: 40,
  state: 'open',
  base: { ref: 'main' },
  head: { ref: `claude/recovery-${ROOT}`, sha: REPAIR_SHA, repo: { full_name: REPO } },
  body: 'Original description',
  changed_files: 1,
  ...overrides,
})

const baseInput = (overrides = {}) => ({
  repo: REPO,
  repairSha: REPAIR_SHA,
  repairBranch: `claude/recovery-${ROOT}`,
  repairPrNumber: '40',
  root: ROOT,
  attempt: 2,
  failedRunId: '37170000002',
  upstreamWorkflow: 'CI',
  manual: false,
  summary: '### Root cause\nA bug.',
  ...overrides,
})

function makeDeps({ head = REPAIR_SHA, staged = true, ahead = 1, prs = [openPr()], remoteBranch = null, openForBranch = [[]],
  stagedPaths = ['apps/web/components/RoomCard.tsx'], prFiles = [{ filename: 'apps/web/components/RoomCard.tsx' }], stagedLinks = [], onMain = true } = {}) {
  const calls = []
  let prReads = 0
  let branchLookups = 0
  let openLookups = 0
  let message = ''
  return {
    calls,
    headSha: async () => head,
    applyPatch: async () => { calls.push('apply') },
    hasStagedChanges: async () => staged,
    stagedPaths: async () => stagedPaths,
    stagedLinks: async () => stagedLinks,
    isOnMain: async () => onMain,
    listPrFiles: async () => prFiles,
    commit: async (m) => { calls.push('commit'); message = m; return NEW_SHA },
    commitMessage: async () => message,
    commitsAhead: async () => ahead,
    push: async (branch) => { calls.push(`push:${branch}`) },
    getPr: async () => prs[Math.min(prReads++, prs.length - 1)],
    findOpenPrs: async () => openForBranch[Math.min(openLookups++, openForBranch.length - 1)],
    remoteBranchSha: async () => (Array.isArray(remoteBranch) ? remoteBranch[Math.min(branchLookups++, remoteBranch.length - 1)] : remoteBranch),
    createPr: async (args) => { calls.push(`createPr:${args.head}`); return 77 },
    updatePrBody: async (number, body) => { calls.push(`updateBody:${number}`); calls.body = body },
  }
}

test('an existing PR is updated in place: one stamped commit, normal push, no new PR', async () => {
  const deps = makeDeps()
  const result = await publishRepair(baseInput(), deps)
  assert.deepEqual(result, { action: 'updated', prNumber: 40, commitSha: NEW_SHA })
  assert.deepEqual(deps.calls.filter((c) => !c.startsWith('updateBody')), ['apply', 'commit', `push:claude/recovery-${ROOT}`])
  assert.ok(!deps.calls.some((c) => c.startsWith('createPr')))
  assert.match(deps.calls.body, /Autonomous attempt: 2\/3/)
  assert.match(deps.calls.body, /^Original description/)
})

test('a new recovery root creates exactly one PR on claude/recovery-<root>', async () => {
  const deps = makeDeps({ prs: [], openForBranch: [[]] })
  const result = await publishRepair(baseInput({ repairPrNumber: '', attempt: 1, failedRunId: ROOT }), deps)
  assert.deepEqual(result, { action: 'created', prNumber: 77, commitSha: NEW_SHA })
  assert.equal(deps.calls.filter((c) => c.startsWith('createPr')).length, 1)
  assert.ok(deps.calls.includes(`push:claude/recovery-${ROOT}`))
})

test('the commit carries strict trailers for the exact root, attempt and source run', () => {
  const message = buildCommitMessage({ upstreamWorkflow: 'CI', failedRunId: '37170000002', root: ROOT, attempt: 2 })
  assert.deepEqual(parseTrailers(message), { root: ROOT, attempt: 2, sourceRun: '37170000002' })
  assert.match(message, /attempt 2\/3/)
})

test('a duplicate PR is never created when another run opened it first', async () => {
  const deps = makeDeps({ prs: [], openForBranch: [[], [openPr({ body: '' })]] })
  const result = await publishRepair(baseInput({ repairPrNumber: '', attempt: 1, failedRunId: ROOT }), deps)
  assert.equal(result.action, 'updated')
  assert.ok(!deps.calls.some((c) => c.startsWith('createPr')))
})

test('an existing recovery branch or open PR for a new root is refused, never overwritten', async () => {
  const input = baseInput({ repairPrNumber: '', attempt: 1, failedRunId: ROOT })
  const existing = makeDeps({ prs: [], remoteBranch: 'f'.repeat(40) })
  await assert.rejects(publishRepair(input, existing), /already exists/)
  assert.ok(!existing.calls.includes('commit'))
  const appeared = makeDeps({ prs: [], remoteBranch: [null, 'f'.repeat(40)] })
  await assert.rejects(publishRepair(input, appeared), /appeared during the repair/)
  assert.ok(!appeared.calls.some((c) => c.startsWith('push')))
  await assert.rejects(publishRepair(input, makeDeps({ prs: [], openForBranch: [[openPr()]] })), /open PR already exists/)
})

test('a PR head that moved before publishing (human or bot update) fails closed without a commit', async () => {
  const deps = makeDeps({ prs: [openPr({ head: { ref: `claude/recovery-${ROOT}`, sha: 'c'.repeat(40), repo: { full_name: REPO } } })] })
  await assert.rejects(publishRepair(baseInput(), deps), /refusing to overwrite/)
  assert.deepEqual(deps.calls, [])
})

test('a PR head that moves between the commit and the push is not overwritten', async () => {
  const moved = openPr({ head: { ref: `claude/recovery-${ROOT}`, sha: 'c'.repeat(40), repo: { full_name: REPO } } })
  const deps = makeDeps({ prs: [openPr(), moved] })
  await assert.rejects(publishRepair(baseInput(), deps), /refusing to overwrite/)
  assert.ok(!deps.calls.some((c) => c.startsWith('push')))
})

test('closed, fork, wrong-base, and renamed-branch PRs fail closed', async () => {
  const cases = [
    [openPr({ state: 'closed' }), /no longer open/],
    [openPr({ base: { ref: 'develop' } }), /does not target main/],
    [openPr({ head: { ref: `claude/recovery-${ROOT}`, sha: REPAIR_SHA, repo: { full_name: 'evil/fork' } } }), /not from this repository/],
    [openPr({ head: { ref: 'other', sha: REPAIR_SHA, repo: { full_name: REPO } } }), /head branch changed/],
  ]
  for (const [pr, pattern] of cases) await assert.rejects(publishRepair(baseInput(), makeDeps({ prs: [pr] })), pattern)
})

test('changed history, empty repairs, and multi-commit results fail closed', async () => {
  await assert.rejects(publishRepair(baseInput(), makeDeps({ head: 'c'.repeat(40) })), /must not change history/)
  await assert.rejects(publishRepair(baseInput(), makeDeps({ staged: false })), /no changes/)
  await assert.rejects(publishRepair(baseInput(), makeDeps({ ahead: 2 })), /exactly one repair commit/)
})

test('the automatic cap is enforced at publish time but manual runs may exceed it', async () => {
  await assert.rejects(publishRepair(baseInput({ attempt: 4 }), makeDeps()), /limit exceeded/)
  const manual = await publishRepair(baseInput({ attempt: 4, manual: true }), makeDeps())
  assert.equal(manual.action, 'updated')
})

test('invalid targets (main, bad branch, wrong recovery branch) are refused', async () => {
  await assert.rejects(publishRepair(baseInput({ repairBranch: 'main' }), makeDeps()), /branch is invalid/)
  await assert.rejects(publishRepair(baseInput({ repairBranch: 'bad branch' }), makeDeps()), /branch is invalid/)
  await assert.rejects(publishRepair(baseInput({ repairPrNumber: '', repairBranch: 'claude/recovery-1' }), makeDeps({ prs: [] })), /claude\/recovery-<root>/)
})

test('PR body keeps prior recovery history, replaces its own section, and neutralizes marker injection', () => {
  const entry = { root: ROOT, failedRunId: '37170000002', upstreamWorkflow: 'CI', commitSha: NEW_SHA, summary: 'x <!-- patelrep-recovery:end --> y', manual: false }
  const first = renderPrBody({ ...entry, attempt: 1, existingBody: 'Human text' })
  const second = renderPrBody({ ...entry, attempt: 2, failedRunId: '37170000009', existingBody: first })
  assert.match(second, /^Human text/)
  assert.equal(second.match(/<!-- patelrep-recovery:start -->/g).length, 1)
  assert.equal(second.match(/<!-- patelrep-recovery:end -->/g).length, 1)
  assert.match(second, /- attempt 1: CI run 37170000002/)
  assert.match(second, /- attempt 2: CI run 37170000009/)
  assert.match(second, /Autonomous attempt: 2\/3/)
})

// ---- Phase 0.2 Phase E (PR-B): authorization records are never published, and authorization PRs are never appended to ----------
const AUTH_PATHS = ['supabase/production-reviewed-migrations.json', 'supabase/production-recovery-floor.json', 'supabase/production-evidence/f1-core.json',
  'supabase/production-known-history.json', 'supabase/config.toml', 'supabase/staging-reviewed-migrations.json', 'docs/staging-previews/x.md',
  'docs/developer-harness-v2/protected-transitions.json', 'docs/developer-harness-v2/contract.json', 'scripts/developer-harness-v2/policy-engine.mjs',
  '.claude/settings.json', 'AGENTS.md', 'apps/web/CLAUDE.md', '.gitattributes', 'docs/production-reviews/r1.md']
const AUTH_ALIASES = ['SUPABASE/Production-Recovery-Floor.JSON', 'supabase\\production-reviewed-migrations.json', 'docs/developer-harness-v2./protected-transitions.json',
  'supabase/production​-recovery-floor.json', 'supa​base/production-recovery-floor.json', 'docs/developer­-harness-v2/protected-transitions.json',
  'supabase/./production-evidence/a.json', 'apps/../supabase/production-recovery-floor.json']

test('PR-B: a repair that changes any authorization record (or alias) is refused before commit and push', async () => {
  for (const file of [...AUTH_PATHS, ...AUTH_ALIASES]) {
    const deps = makeDeps({ stagedPaths: ['apps/web/components/RoomCard.tsx', file] })
    await assert.rejects(publishRepair(baseInput(), deps), /human-only .* path; the release engineer never publishes it/, file)
    assert.deepEqual(deps.calls, ['apply'], `${file}: nothing committed or pushed`)
  }
})

test('PR-B: the release engineer never appends to a PR that already changes an authorization record, in either rename direction', async () => {
  for (const files of [[{ filename: 'docs/developer-harness-v2/protected-transitions.json' }], [{ filename: 'supabase/production-recovery-floor.json' }],
    [{ filename: 'apps/web/ok.json', previous_filename: 'supabase/production-reviewed-migrations.json' }],
    [{ filename: 'supabase/production-reviewed-migrations.json', previous_filename: 'apps/web/ok.json' }]]) {
    const deps = makeDeps({ prs: [openPr({ changed_files: files.length })], prFiles: files })
    await assert.rejects(publishRepair(baseInput(), deps), /PR #40 already changes .* human-only/)
    assert.deepEqual(deps.calls, [], 'refused before the patch is even applied')
  }
})

test('PR-B: an unprovable target PR file list (truncated or malformed) fails closed', async () => {
  for (const [changed, files] of [[2, [{ filename: 'apps/web/ok.ts' }]], [undefined, [{ filename: 'apps/web/ok.ts' }]], [1, null]]) {
    const deps = makeDeps({ prs: [openPr({ changed_files: changed })], prFiles: files })
    await assert.rejects(publishRepair(baseInput(), deps), /changed-file list could not be proven complete/)
  }
})

test('PR-B: ordinary repairs and PRs are unaffected', async () => {
  const deps = makeDeps({ stagedPaths: ['apps/api/routers/tasks.py', 'scripts/check-thing.mjs', 'docs/github-notes.md'] })
  assert.equal((await publishRepair(baseInput(), deps)).action, 'updated')
})

// ---- F3 (owner decision 2026-12-03): workflow and other .github changes are owner-applied, never published -------------------
const WORKFLOW_PATHS = ['.github/workflows/ci.yml', '.github/workflows/new.yml', '.GitHub/Workflows/CI.YML', '.github\\workflows\\ci.yml',
  '.github/workflows./ci.yml', '.git​hub/workflows/ci.yml', './.github//workflows/ci.yml', '.github/dependabot.yml', '.github/CODEOWNERS',
  '.github/dependency-orchestrator.policy.json', '.github/actions/x/action.yml']

test('F3: a repair that creates, modifies, renames or deletes anything under .github is an owner-required result: no commit, no push', async () => {
  for (const file of WORKFLOW_PATHS) {
    // --no-renames lists both sides, so a rename into or out of .github always shows the .github side.
    for (const staged of [[file], ['apps/web/a.ts', file], [file, 'apps/web/renamed-away.yml']]) {
      const deps = makeDeps({ stagedPaths: staged })
      const result = await publishRepair(baseInput(), deps)
      assert.equal(result.action, 'owner_required', file)
      assert.deepEqual(result.paths, [file])
      assert.deepEqual(deps.calls, ['apply'], `${file}: nothing committed or pushed`)
    }
  }
})

test('F3: an existing repair PR that already changes .github is never appended to (either rename side), before any patch is applied', async () => {
  for (const files of [[{ filename: '.github/workflows/ci.yml' }], [{ filename: 'apps/x.yml', previous_filename: '.github/workflows/ci.yml' }],
    [{ filename: '.GitHub/workflows/x.yml', previous_filename: 'apps/x.yml' }], [{ filename: 'apps/a.ts' }, { filename: '.github/CODEOWNERS' }]]) {
    const deps = makeDeps({ prs: [openPr({ changed_files: files.length })], prFiles: files })
    const result = await publishRepair(baseInput(), deps)
    assert.equal(result.action, 'owner_required')
    assert.deepEqual(deps.calls, [], 'refused before the patch is applied')
  }
  // An incomplete inventory of such a PR fails closed rather than being treated as clean.
  await assert.rejects(publishRepair(baseInput(), makeDeps({ prs: [openPr({ changed_files: 2 })], prFiles: [{ filename: 'apps/a.ts' }] })), /could not be proven complete/)
})

test('F3: symbolic links and submodules are owner-required; unreadable change or link lists fail closed', async () => {
  const deps = makeDeps({ stagedLinks: ['apps/web/link-to-workflows'] })
  const result = await publishRepair(baseInput(), deps)
  assert.equal(result.action, 'owner_required')
  assert.deepEqual(deps.calls, ['apply'])
  for (const bad of [[], null, 'apps/a.ts']) await assert.rejects(publishRepair(baseInput(), makeDeps({ stagedPaths: bad })), /staged change list could not be read/)
  await assert.rejects(publishRepair(baseInput(), makeDeps({ stagedLinks: null })), /staged link list could not be read/)
  // Authorization records still fail hard, even beside a workflow change.
  await assert.rejects(publishRepair(baseInput(), makeDeps({ stagedPaths: ['.github/workflows/ci.yml', 'supabase/production-recovery-floor.json'] })), /human-only/)
})

test('F3: the owner-required summary is actionable and says no retry follows', async () => {
  const { renderOwnerRequired } = await import('./publish-release-engineer-repair.mjs')
  const text = renderOwnerRequired({ reason: 'the repair changes .github/workflows/ci.yml', paths: ['.github/workflows/ci.yml', 'x`y\nz'], root: ROOT, failedRunId: '1', upstreamWorkflow: 'CI' })
  assert.match(text, /^## Owner action required \(release engineer\)/)
  assert.match(text, /`repair-output` artifact/)
  assert.match(text, /later automatic runs for the same workflow and exact code are skipped/)
  assert.match(text, /a manual dispatch of the release engineer is never skipped/)
  assert.match(text, /Nothing was committed or pushed/)
  assert.match(text, /- `x\?y\?z`/, 'path text cannot break out of its code span')
})

test('review round 3 F1: a NEW recovery branch must start from a main commit; an existing PR target is unaffected', async () => {
  const deps = makeDeps({ prs: [], openForBranch: [[]], onMain: false })
  await assert.rejects(publishRepair(baseInput({ repairPrNumber: '', attempt: 1, failedRunId: ROOT }), deps), /is not on main; a new recovery branch must start from main/)
  assert.deepEqual(deps.calls, [], 'refused before applying the patch')
  for (const bad of [undefined, 'true', 1]) await assert.rejects(publishRepair(baseInput({ repairPrNumber: '', attempt: 1, failedRunId: ROOT }), { ...makeDeps({ prs: [], openForBranch: [[]] }), isOnMain: async () => bad }), /not on main/)
  assert.equal((await publishRepair(baseInput(), makeDeps({ onMain: false }))).action, 'updated', 'an open PR target is covered by its own file list')
  const mutant = await importMutant('publish-release-engineer-repair.mjs', "if ((await deps.isOnMain(repairSha)) !== true)", 'if (false)', PUBLISHER_DEPS)
  assert.equal((await mutant.publishRepair(baseInput({ repairPrNumber: '', attempt: 1, failedRunId: ROOT }), makeDeps({ prs: [], openForBranch: [[]], onMain: false }))).action, 'created', 'mutation detected')
})

test('review round 3 F1 real git: isOnMain is true only for commits reachable from origin/main and false when the ref is missing', async () => {
  const { execFileSync } = await import('node:child_process')
  const { mkdtempSync, writeFileSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const path = await import('node:path')
  const { realDeps } = await import('./publish-release-engineer-repair.mjs')
  const work = mkdtempSync(path.join(tmpdir(), 'publisher-onmain-'))
  const git = (...args) => execFileSync('git', args, { cwd: work, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
  git('init')
  git('config', 'user.email', 'dev@example.com')
  git('config', 'user.name', 'dev')
  writeFileSync(path.join(work, 'a.txt'), '1\n'); git('add', '.'); git('commit', '-m', 'one')
  const one = git('rev-parse', 'HEAD')
  writeFileSync(path.join(work, 'a.txt'), '2\n'); git('commit', '-am', 'two')
  const two = git('rev-parse', 'HEAD')
  const cwd = process.cwd()
  process.chdir(work)
  try {
    const deps = realDeps({ repo: REPO, patchFile: path.join(work, 'none') })
    assert.equal(await deps.isOnMain(one), false, 'no origin/main ref: fail closed')
    git('update-ref', 'refs/remotes/origin/main', one)
    assert.equal(await deps.isOnMain(one), true)
    assert.equal(await deps.isOnMain(two), false, 'a commit beyond main is not on main')
  } finally {
    process.chdir(cwd)
  }
})

test('review round 3 F3/F5: owner-required marker name is exact, and PR file names with control characters fail closed', async () => {
  const { ownerRequiredMarkerName } = await import('./recovery-lineage.mjs')
  assert.equal(ownerRequiredMarkerName('Deploy Health Check', 'a'.repeat(40)), `release-engineer-owner-required-deploy-health-check-${'a'.repeat(40)}`)
  for (const [wf, sha] of [['CI', 'abc'], ['', 'a'.repeat(40)], ['!!!', 'a'.repeat(40)]]) assert.throws(() => ownerRequiredMarkerName(wf, sha))
  await assert.rejects(publishRepair(baseInput(), makeDeps({ prFiles: [{ filename: 'apps/a\n::error::x.ts' }] })), /control character/)
})

test('F3: the raw-diff link parser reads modes exactly and fails closed', async () => {
  const { linkPathsFromRawZ } = await import('./automation-path-policy.mjs')
  const z = (...records) => records.map(([meta, p]) => `${meta}\0${p}\0`).join('')
  assert.deepEqual(linkPathsFromRawZ(z([':000000 100644 0000000 abcdef1 A', 'a.ts'], [':000000 120000 0000000 abcdef1 A', 'l'], [':100644 160000 abcdef1 abcdef2 T', 's'], [':120000 000000 abcdef1 0000000 D', 'gone'])), ['l', 's'])
  assert.deepEqual(linkPathsFromRawZ(''), [])
  for (const bad of ['garbage\0x\0', ':000000 120000 0000000 abcdef1 A\0', ':000000 12000 0000000 abcdef1 A\0x\0']) assert.throws(() => linkPathsFromRawZ(bad), /unparseable/)
})

test('PR-B: the push credential is per-command, scoped to github.com, and never persisted', async () => {
  const { gitHubPushEnv } = await import('./publisher-git-auth.mjs')
  const env = gitHubPushEnv('ghs_' + 'a'.repeat(36), { PATH: 'p', GIT_CONFIG_COUNT: '3', GIT_CONFIG_KEY_0: 'core.hooksPath', GIT_CONFIG_VALUE_0: '/tmp/x', GIT_CONFIG_PARAMETERS: "'a=b'" })
  assert.deepEqual(Object.keys(env).sort(), ['GIT_CONFIG_COUNT', 'GIT_CONFIG_KEY_0', 'GIT_CONFIG_VALUE_0', 'PATH'])
  assert.equal(env.GIT_CONFIG_COUNT, '1')
  assert.equal(env.GIT_CONFIG_KEY_0, 'http.https://github.com/.extraheader')
  assert.equal(env.GIT_CONFIG_VALUE_0, `AUTHORIZATION: basic ${Buffer.from(`x-access-token:ghs_${'a'.repeat(36)}`).toString('base64')}`)
  assert.deepEqual(gitHubPushEnv('', { PATH: 'p', GIT_CONFIG_COUNT: '1' }), { PATH: 'p' }, 'no token: no header and no inherited injection')
  assert.throws(() => gitHubPushEnv('bad token\nx', {}), /unexpected form/)
  const source = readFileSync('scripts/publish-release-engineer-repair.mjs', 'utf8')
  assert.match(source, /run\('git', \['push', 'origin', `HEAD:refs\/heads\/\$\{branch\}`\], \{ env: gitHubPushEnv\(process\.env\.GH_TOKEN\) \}\)/)
  assert.equal((source.match(/gitHubPushEnv\(/g) ?? []).length, 1, 'only the push receives the credential')
  assert.doesNotMatch(source, /git', \['config'|extraheader|credential\.helper/)
})

/** Imports a copy of a script with one textual mutation, next to copies of its dependencies (never the real file). */
async function importMutant(rel, from, to, dependencies) {
  const { copyFileSync, mkdtempSync, writeFileSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const path = await import('node:path')
  const { pathToFileURL } = await import('node:url')
  const dir = mkdtempSync(path.join(tmpdir(), 'prb-mutant-'))
  for (const dep of dependencies) copyFileSync(path.join('scripts', dep), path.join(dir, dep))
  const source = readFileSync(path.join('scripts', rel), 'utf8')
  assert.equal(source.split(from).length - 1, 1, `mutation anchor is unique in ${rel}`)
  writeFileSync(path.join(dir, rel), source.replace(from, to))
  return import(pathToFileURL(path.join(dir, rel)).href)
}

const PUBLISHER_DEPS = ['recovery-lineage.mjs', 'automation-path-policy.mjs', 'publisher-git-auth.mjs']
const PUBLISHER_MUTATIONS = [
  ['staged-path refusal removed', "  requireNoAuthorizationPaths(staged, 'the repair changes')\n", '',
    () => makeDeps({ stagedPaths: ['supabase/production-recovery-floor.json'] })],
  ['target-PR refusal removed', '    const prPaths = await requireTargetPrHasNoAuthorizationPaths(deps, target)\n', '    const prPaths = []\n',
    () => makeDeps({ prFiles: [{ filename: 'docs/developer-harness-v2/protected-transitions.json' }] })],
  ['file-list completeness check removed', 'files.length !== pr.changed_files', 'false',
    () => makeDeps({ prs: [openPr({ changed_files: 2 })], prFiles: [{ filename: 'apps/web/ok.ts' }] })],
  ['previous filename ignored', '[f.filename, f.previous_filename || null]', '[f.filename]',
    () => makeDeps({ prFiles: [{ filename: 'apps/web/ok.json', previous_filename: 'supabase/production-reviewed-migrations.json' }] })],
]
// F3 mutations: each removes one owner-required refusal; the real publisher returns owner_required, the mutant publishes.
for (const [name, from, to, scenario] of [
  ['workflow publication prohibition removed', '  if (workflow) return ownerRequired(', '  if (false) return ownerRequired(', () => makeDeps({ stagedPaths: ['.github/workflows/ci.yml'] })],
  ['.github category dropped from the owner-applied set', "Object.freeze(['github-automation'])", 'Object.freeze([])', () => makeDeps({ stagedPaths: ['.GitHub/Workflows/x.yml'] })],
  ['existing workflow PR appended to', '    if (prWorkflow) return ownerRequired(', '    if (false) return ownerRequired(', () => makeDeps({ prFiles: [{ filename: 'apps/x.yml', previous_filename: '.github/workflows/ci.yml' }] })],
  ['symlink and submodule refusal removed', '  if (links.length > 0) return ownerRequired(', '  if (false) return ownerRequired(', () => makeDeps({ stagedLinks: ['apps/web/link'] })],
]) {
  test(`F3 mutation is detected (publisher): ${name}`, async () => {
    assert.equal((await publishRepair(baseInput(), scenario())).action, 'owner_required', 'the real publisher refuses to publish')
    const mutant = await importMutant('publish-release-engineer-repair.mjs', from, to, PUBLISHER_DEPS)
    assert.equal((await mutant.publishRepair(baseInput(), scenario())).action, 'updated', 'the mutant publishes, so the refusal is load-bearing')
  })
}

for (const [name, from, to, scenario] of PUBLISHER_MUTATIONS) {
  test(`PR-B mutation is detected (publisher): ${name}`, async () => {
    await assert.rejects(publishRepair(baseInput(), scenario()), /human-only|could not be proven complete/, 'the real publisher refuses')
    const mutant = await importMutant('publish-release-engineer-repair.mjs', from, to, PUBLISHER_DEPS)
    const result = await mutant.publishRepair(baseInput(), scenario())
    assert.equal(result.action, 'updated', 'the mutant publishes, so the refusal test above is load-bearing')
  })
}

// ---- Phase 0.2 Phase E (PR-B): the shared automation path policy (scripts/automation-path-policy.mjs) ------------------------
test('PR-B shared policy: categories, aliases, ordinary paths and fail-closed inputs', async () => {
  const { AUTHORIZATION_CATEGORIES, findHumanOnlyPath, humanOnlyCategory } = await import('./automation-path-policy.mjs')
  const expected = {
    'production-authorization': ['supabase/production-reviewed-migrations.json', 'supabase/production-recovery-floor.json', 'supabase/production-evidence/a/b.json',
      'supabase/production-duplicate-forward-repairs.json', 'supabase/config.toml', 'docs/production-reviews/r.md'],
    'approval-record': ['supabase/staging-reviewed-migrations.json', 'docs/staging-previews/x/y.md', 'supabase/staging-duplicate-coverage.json', 'supabase/migration-manifest.json'],
    'developer-harness-enforcement': ['docs/developer-harness-v2/protected-transitions.json', 'docs/developer-harness-v3/x.md', 'scripts/developer-harness-v2/ci/carry-forward.mjs',
      'scripts/developer-harness-v2-ci-workflow.test.mjs', '.claude/settings.json', '.githooks/pre-push', '.husky/x', '.vscode/settings.json', '.wolf/cerebrum.md',
      'graphify-out/auto_update.py', '.mcp.json', 'AGENTS.md', 'apps/mobile/CLAUDE.md', 'apps/web/.gitattributes'],
    'github-automation': ['.github/workflows/ci.yml', '.github/CODEOWNERS', '.github/dependency-orchestrator.policy.json'],
    'unresolvable-path': ['a/../b', '.', './', '​'],
  }
  for (const [category, paths] of Object.entries(expected)) for (const p of paths) assert.equal(humanOnlyCategory(p), category, p)
  for (const p of AUTH_ALIASES) assert.ok(AUTHORIZATION_CATEGORIES.includes(humanOnlyCategory(p)), p)
  for (const p of ['apps/web/components/RoomCard.tsx', 'supabase/migrations/999_new.sql', 'supabase/seed.sql', 'README.md', 'docs/USER_GUIDE.md', 'scripts/check-db-drift.mjs', 'docs/production.md'])
    assert.equal(humanOnlyCategory(p), null, p)
  for (const bad of ['', null, undefined, 7]) assert.throws(() => humanOnlyCategory(bad), /non-empty string/)
  assert.equal(findHumanOnlyPath(['apps/a.ts', null, undefined, '.github/x.yml']), null, 'github-automation is not an authorization category')
  assert.deepEqual(findHumanOnlyPath(['apps/a.ts', '.github/x.yml'], ['github-automation']), { path: '.github/x.yml', category: 'github-automation' })
  assert.deepEqual(findHumanOnlyPath([null, 'supabase/config.toml']), { path: 'supabase/config.toml', category: 'production-authorization' })
})

for (const [name, from, to, probe] of [
  ['production-authorization rule disabled', "(p) => p.startsWith('supabase/production') ||", "(p) => (false && p.startsWith('supabase/production')) ||", 'supabase/production-reviewed-migrations.json'],
  ['approval-record rule disabled', "p === 'supabase/staging-reviewed-migrations.json' ||", '', 'supabase/staging-reviewed-migrations.json'],
  ['register directory rule disabled', "under(p, 'docs/developer-harness-v2') || ", '', 'docs/developer-harness-v2/protected-transitions.json'],
  ['unresolvable-path rule removed', "if (p === '' || p.split('/').includes('..')) return 'unresolvable-path'", '', 'apps/../supabase/production-recovery-floor.json'],
  ['case folding removed', ".join('/').toUpperCase().toLowerCase()", ".join('/')", 'SUPABASE/Production-Recovery-Floor.JSON'],
  ['ignorable code points kept', ".replace(IGNORABLE, '')", '', 'supa​base/production-recovery-floor.json'],
  ['trailing dots kept', "s.replace(/[. ]+$/, '')", 's', 'docs/developer-harness-v2./protected-transitions.json'],
]) {
  test(`PR-B mutation is detected (shared policy): ${name}`, async () => {
    const real = await import('./automation-path-policy.mjs')
    assert.ok(real.AUTHORIZATION_CATEGORIES.includes(real.humanOnlyCategory(probe)), 'the real policy refuses it')
    const mutant = await importMutant('automation-path-policy.mjs', from, to, [])
    assert.ok(!mutant.AUTHORIZATION_CATEGORIES.includes(mutant.humanOnlyCategory(probe)), 'the mutant lets it through, so the assertion is load-bearing')
  })
}

test('the publisher source never force-pushes, merges, or touches production', () => {
  const source = readFileSync('scripts/publish-release-engineer-repair.mjs', 'utf8')
  assert.doesNotMatch(source, /--force|force-with-lease|pulls\/\$\{[^}]+\}\/merge|merge_pull|gh pr merge|gh workflow run|supabase|railway|psql|PRODUCTION_/i)
  assert.match(source, /'push', 'origin', `HEAD:refs\/heads\/\$\{branch\}`/)
})

test('real git operations: one stamped commit, plain push to a bare remote, trailers round-trip', async () => {
  const { execFileSync } = await import('node:child_process')
  const { mkdtempSync, writeFileSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const path = await import('node:path')
  const { realDeps } = await import('./publish-release-engineer-repair.mjs')
  const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
  const root = mkdtempSync(path.join(tmpdir(), 'publisher-'))
  const remote = path.join(root, 'remote.git')
  const work = path.join(root, 'work')
  git(root, 'init', '--bare', '--initial-branch=main', remote)
  git(root, 'clone', remote, work)
  git(work, 'config', 'user.email', 'dev@example.com')
  git(work, 'config', 'user.name', 'dev')
  writeFileSync(path.join(work, 'a.txt'), 'one\n')
  git(work, 'add', '.')
  git(work, 'commit', '-m', 'init')
  git(work, 'push', 'origin', 'HEAD:main')
  const base = git(work, 'rev-parse', 'HEAD')
  writeFileSync(path.join(work, 'a.txt'), 'two\n')
  const patchFile = path.join(root, 'repair.patch')
  writeFileSync(patchFile, `${execFileSync('git', ['diff', '--binary'], { cwd: work, encoding: 'utf8' })}`)
  git(work, 'checkout', '--', 'a.txt')

  const cwd = process.cwd()
  process.chdir(work)
  try {
    const deps = { ...realDeps({ repo: REPO, patchFile }), getPr: async () => null, findOpenPrs: async () => [], createPr: async () => 5, updatePrBody: async () => {} }
    const result = await publishRepair(
      { repo: REPO, repairSha: base, repairBranch: `claude/recovery-${ROOT}`, repairPrNumber: '', root: ROOT, attempt: 1, failedRunId: ROOT, upstreamWorkflow: 'CI', summary: 'ok' },
      deps,
    )
    assert.equal(result.action, 'created')
    assert.equal(git(remote, 'rev-list', '--count', `${base}..claude/recovery-${ROOT}`), '1')
    const message = git(remote, 'log', '-1', '--format=%B', `claude/recovery-${ROOT}`)
    assert.deepEqual(parseTrailers(message), { root: ROOT, attempt: 1, sourceRun: ROOT })
    assert.equal(git(remote, 'log', '-1', '--format=%ae', `claude/recovery-${ROOT}`), 'patelrep-release-engineer[bot]@users.noreply.github.com')
    assert.equal(git(remote, 'show', `claude/recovery-${ROOT}:a.txt`), 'two')
  } finally {
    process.chdir(cwd)
  }
})

test('F3 real git: a workflow file, a rename into .github, or a symlink is owner-required and nothing is committed or pushed', async () => {
  const { execFileSync } = await import('node:child_process')
  const { mkdirSync, mkdtempSync, writeFileSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const path = await import('node:path')
  const { realDeps } = await import('./publish-release-engineer-repair.mjs')
  const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
  for (const [label, prepare] of [
    ['new workflow file', (work) => { mkdirSync(path.join(work, '.github/workflows'), { recursive: true }); writeFileSync(path.join(work, '.github/workflows/x.yml'), 'on: push\n') }],
    ['case-variant workflow path', (work) => { mkdirSync(path.join(work, '.GitHub/Workflows'), { recursive: true }); writeFileSync(path.join(work, '.GitHub/Workflows/x.yml'), 'on: push\n') }],
    ['rename into .github', (work) => { mkdirSync(path.join(work, '.github/workflows'), { recursive: true }); git(work, 'mv', 'a.txt', '.github/workflows/a.yml') }],
    ['symlink entry', (work) => {
      const blob = execFileSync('git', ['hash-object', '-w', '--stdin'], { cwd: work, input: '.github/workflows/ci.yml', encoding: 'utf8' }).trim()
      git(work, 'update-index', '--add', '--cacheinfo', `120000,${blob},apps-link`)
      return 'staged'
    }],
  ]) {
    const root = mkdtempSync(path.join(tmpdir(), 'publisher-f3-'))
    const remote = path.join(root, 'remote.git')
    const work = path.join(root, 'work')
    git(root, 'init', '--bare', remote)
    git(root, 'init', work)
    git(work, 'remote', 'add', 'origin', remote)
    git(work, 'config', 'user.email', 'dev@example.com')
    git(work, 'config', 'user.name', 'dev')
    writeFileSync(path.join(work, 'a.txt'), 'one\n')
    git(work, 'add', '.')
    git(work, 'commit', '-m', 'init')
    // The base is on main: record the remote-tracking ref locally (no push; the remote stays empty).
    git(work, 'update-ref', 'refs/remotes/origin/main', 'HEAD')
    const base = git(work, 'rev-parse', 'HEAD')
    // An index-only symlink entry must not be re-staged from the working tree (Windows checkouts have no symlink file).
    if (prepare(work) !== 'staged') git(work, 'add', '-A')
    const patchFile = path.join(root, 'repair.patch')
    writeFileSync(patchFile, execFileSync('git', ['diff', '--cached', '--binary', '-M'], { cwd: work, encoding: 'utf8' }))
    assert.ok(readFileSync(patchFile, 'utf8').startsWith('diff --git'), `${label}: the fixture patch is not empty`)
    git(work, 'reset', '--hard', 'HEAD')
    git(work, 'clean', '-fdq')
    const cwd = process.cwd()
    process.chdir(work)
    try {
      const deps = { ...realDeps({ repo: REPO, patchFile }), getPr: async () => null, findOpenPrs: async () => [], createPr: async () => 5, updatePrBody: async () => {} }
      const result = await publishRepair({ repo: REPO, repairSha: base, repairBranch: `claude/recovery-${ROOT}`, repairPrNumber: '', root: ROOT, attempt: 1, failedRunId: ROOT, upstreamWorkflow: 'CI', summary: 'x' }, deps)
      assert.equal(result.action, 'owner_required', label)
      assert.equal(git(work, 'rev-parse', 'HEAD'), base, `${label}: no commit`)
      assert.equal(git(remote, 'for-each-ref'), '', `${label}: nothing pushed`)
    } finally {
      process.chdir(cwd)
    }
  }
})

test('PR-B real git: a staged authorization record (NUL-listed, renamed or zero-width aliased) is refused and nothing is pushed', async () => {
  const { execFileSync } = await import('node:child_process')
  const { mkdirSync, mkdtempSync, writeFileSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const path = await import('node:path')
  const { realDeps } = await import('./publish-release-engineer-repair.mjs')
  const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
  for (const [label, prepare] of [
    ['register edit', (work) => { mkdirSync(path.join(work, 'docs/developer-harness-v2'), { recursive: true }); writeFileSync(path.join(work, 'docs/developer-harness-v2/protected-transitions.json'), '{"x":1}\n') }],
    ['zero-width alias', (work) => { writeFileSync(path.join(work, 'supabase/production​-recovery-floor.json'), '{}\n') }],
    ['rename away from a floor record', (work) => { git(work, 'mv', 'supabase/production-recovery-floor.json', 'apps-ok.json') }],
  ]) {
    // The remote stays EMPTY: the refusal must happen before any push, so the setup never needs one.
    const root = mkdtempSync(path.join(tmpdir(), 'publisher-auth-'))
    const remote = path.join(root, 'remote.git')
    const work = path.join(root, 'work')
    git(root, 'init', '--bare', remote)
    git(root, 'init', work)
    git(work, 'remote', 'add', 'origin', remote)
    git(work, 'config', 'user.email', 'dev@example.com')
    git(work, 'config', 'user.name', 'dev')
    mkdirSync(path.join(work, 'supabase'), { recursive: true })
    writeFileSync(path.join(work, 'supabase/production-recovery-floor.json'), '{"floor":"a"}\n')
    writeFileSync(path.join(work, 'a.txt'), 'one\n')
    git(work, 'add', '.')
    git(work, 'commit', '-m', 'init')
    // The base is on main: record the remote-tracking ref locally (no push; the remote stays empty).
    git(work, 'update-ref', 'refs/remotes/origin/main', 'HEAD')
    const base = git(work, 'rev-parse', 'HEAD')
    prepare(work)
    git(work, 'add', '-A')
    const patchFile = path.join(root, 'repair.patch')
    writeFileSync(patchFile, execFileSync('git', ['diff', '--cached', '--binary', '-M'], { cwd: work, encoding: 'utf8' }))
    git(work, 'reset', '--hard', 'HEAD')
    git(work, 'clean', '-fdq')
    const cwd = process.cwd()
    process.chdir(work)
    try {
      const deps = { ...realDeps({ repo: REPO, patchFile }), getPr: async () => null, findOpenPrs: async () => [], createPr: async () => 5, updatePrBody: async () => {} }
      await assert.rejects(publishRepair({ repo: REPO, repairSha: base, repairBranch: `claude/recovery-${ROOT}`, repairPrNumber: '', root: ROOT, attempt: 1, failedRunId: ROOT, upstreamWorkflow: 'CI', summary: 'x' }, deps),
        /human-only .* path/, label)
      assert.equal(git(work, 'rev-parse', 'HEAD'), base, `${label}: no commit`)
      assert.equal(git(remote, 'for-each-ref'), '', `${label}: nothing pushed`)
    } finally {
      process.chdir(cwd)
    }
  }
})
