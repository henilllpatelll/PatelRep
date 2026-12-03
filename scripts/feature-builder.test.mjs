import assert from 'node:assert/strict'
import { copyFileSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { pathToFileURL } from 'node:url'
import { buildCommitMessage, buildPrBody, nameStatusFromZ, validateChangedPaths, validateInputs } from './publish-feature-builder-change.mjs'
import { featureSlug, resolveFeatureContext } from './feature-builder-context.mjs'

const SHA = 'a'.repeat(40)

test('feature context produces one deterministic builder branch from the exact base', () => {
  const result = resolveFeatureContext({
    repo: 'henilllpatelll/PatelRep',
    runId: '123456789',
    baseSha: SHA,
    featureName: 'Preventive Maintenance Calendar',
    requirements: 'Build monthly and weekly views with recurring schedules.',
  })
  assert.equal(result.branch, 'feature/ai-123456789-preventive-maintenance-calendar')
  assert.equal(result.base_sha, SHA)
  assert.ok(Object.isFrozen(result))
})

test('feature slug is safe and bounded', () => {
  assert.equal(featureSlug('  Hôtel PM / Calendar!!! '), 'hotel-pm-calendar')
  assert.ok(featureSlug('x'.repeat(100)).length <= 60)
})

test('feature context rejects malformed or underspecified requests', () => {
  assert.throws(() => resolveFeatureContext({ repo: 'bad', runId: '1', baseSha: SHA, featureName: 'abc', requirements: 'long enough req' }), /repository/)
  assert.throws(() => resolveFeatureContext({ repo: 'a/b', runId: 'x', baseSha: SHA, featureName: 'abc', requirements: 'long enough req' }), /run id/)
  assert.throws(() => resolveFeatureContext({ repo: 'a/b', runId: '1', baseSha: 'bad', featureName: 'abc', requirements: 'long enough req' }), /base SHA/)
  assert.throws(() => resolveFeatureContext({ repo: 'a/b', runId: '1', baseSha: SHA, featureName: 'x', requirements: 'long enough req' }), /feature name/)
  assert.throws(() => resolveFeatureContext({ repo: 'a/b', runId: '1', baseSha: SHA, featureName: 'abc', requirements: 'short' }), /requirements/)
})

test('publisher only accepts a branch owned by the exact builder run', () => {
  const common = { repo: 'henilllpatelll/PatelRep', baseSha: SHA, runId: '123', featureName: 'A feature', patchFile: import.meta.filename }
  assert.doesNotThrow(() => validateInputs({ ...common, branch: 'feature/ai-123-a-feature' }))
  assert.throws(() => validateInputs({ ...common, branch: 'feature/ai-999-a-feature' }), /does not belong/)
  assert.throws(() => validateInputs({ ...common, branch: 'main' }), /branch is invalid/)
})

test('publisher blocks release control plane edits', () => {
  for (const file of [
    '.github/workflows/production-release.yml',
    '.github/workflows/ci.yml',
    'scripts/production-rollback-evidence.mjs',
    'scripts/release-resilience-drill.mjs',
    'scripts/claude-release-engineer-workflow.test.mjs',
    'scripts/staging-target-guard.mjs',
    'docs/PRODUCTION_RUNBOOK.md',
    'scripts/feature-orchestrator-policy.mjs',
    'scripts/dispatch-feature-builder.mjs',
    'scripts/resolve-feature-orchestrator-status.mjs',
    'scripts/publish-feature-builder-change.mjs',
    'scripts/feature-orchestrator-workflow.test.mjs',
    'docs/CLAUDE_FEATURE_ORCHESTRATOR.md',
  ]) {
    assert.throws(() => validateChangedPaths(`M\t${file}`), /protected control-plane path/)
  }
})

test('new migrations are allowed but existing migration history is immutable', () => {
  assert.doesNotThrow(() => validateChangedPaths('A\tsupabase/migrations/999_new_feature.sql'))
  assert.throws(() => validateChangedPaths('M\tsupabase/migrations/058_existing.sql'), /immutable/)
  assert.throws(() => validateChangedPaths('D\tsupabase/migrations/058_existing.sql'), /immutable/)
})

test('ordinary product files are publishable', () => {
  assert.doesNotThrow(() => validateChangedPaths([
    'M\tapps/web/components/engineering/Calendar.tsx',
    'A\tapps/api/routers/preventive_maintenance.py',
    'A\tapps/api/tests/test_preventive_maintenance.py',
  ].join('\n')))
})

// ---- Phase 0.2 Phase E (PR-B) -----------------------------------------------------------------------------------------------
const PRB_REFUSED = ['supabase/production-reviewed-migrations.json', 'supabase/production-recovery-floor.json', 'supabase/production-evidence/f1.json',
  'supabase/production-migration-aliases.json', 'supabase/config.toml', 'supabase/staging-reviewed-migrations.json', 'docs/staging-previews/p.md',
  'docs/production-reviews/r.md', 'docs/developer-harness-v2/protected-transitions.json', 'docs/developer-harness-v3/a.md',
  'scripts/developer-harness-v2/policy-engine.mjs', '.claude/settings.json', '.claude/hooks/policy-hook.mjs', 'AGENTS.md', 'apps/web/CLAUDE.md',
  '.githooks/pre-push', '.gitattributes', '.wolf/cerebrum.md', '.mcp.json', '.github/dependency-orchestrator.policy.json', '.github/CODEOWNERS',
  'SUPABASE/Production-Recovery-Floor.JSON', 'docs/developer-harness-v2./protected-transitions.json', 'supabase/production​-reviewed-migrations.json',
  'apps/../supabase/config.toml']

test('PR-B: the feature builder can never publish an authorization record, enforcement file or .github file, in any alias or rename side', () => {
  for (const file of PRB_REFUSED) {
    assert.throws(() => validateChangedPaths(`M\t${file}`), /protected control-plane path/, file)
    assert.throws(() => validateChangedPaths(`A\t${file}`), /protected control-plane path/, file)
    assert.throws(() => validateChangedPaths(`R100\tapps/web/ok.json\t${file}`), /protected control-plane path/, `${file} as rename target`)
    assert.throws(() => validateChangedPaths(`R100\t${file}\tapps/web/ok.json`), /protected control-plane path/, `${file} as rename source`)
  }
})

test('PR-B: changed paths are read NUL-separated (never quoted), and control characters fail closed', () => {
  assert.equal(nameStatusFromZ('M\0apps/web/a.ts\0R087\0old.ts\0new.ts\0A\0supabase/production​-recovery-floor.json\0'),
    'M\tapps/web/a.ts\nR087\told.ts\tnew.ts\nA\tsupabase/production​-recovery-floor.json')
  assert.throws(() => validateChangedPaths(nameStatusFromZ('A\0supabase/production​-recovery-floor.json\0')), /protected control-plane path/)
  assert.throws(() => nameStatusFromZ('M\0apps/web/a\tb.ts\0'), /control character/)
  assert.throws(() => nameStatusFromZ('M\0apps/web/a\nAGENTS.md\0'), /control character/)
  assert.throws(() => nameStatusFromZ('R100\0only-one-path\0'), /could not parse/)
  assert.throws(() => nameStatusFromZ('bogus\0x\0'), /could not parse/)
  const source = readFileSync('scripts/publish-feature-builder-change.mjs', 'utf8')
  assert.match(source, /\['diff', '--cached', '--name-status', '-z', '-M', baseSha\]/)
  assert.match(source, /validateChangedPaths\(nameStatusFromZ\(nameStatusZ\)\)/)
  assert.match(source, /run\('git', \['push', 'origin', `HEAD:refs\/heads\/\$\{branch\}`\], \{ env: gitHubPushEnv\(token\) \}\)/)
  assert.equal((source.match(/gitHubPushEnv\(/g) ?? []).length, 1, 'only the push receives the credential')
  assert.match(source, /if \(!token\) fail\('GH_TOKEN/)
})

async function importMutant(rel, from, to, dependencies) {
  const dir = mkdtempSync(path.join(tmpdir(), 'prb-mutant-'))
  for (const dep of dependencies) copyFileSync(path.join('scripts', dep), path.join(dir, dep))
  const source = readFileSync(path.join('scripts', rel), 'utf8')
  assert.equal(source.split(from).length - 1, 1, `mutation anchor is unique in ${rel}`)
  writeFileSync(path.join(dir, rel), source.replace(from, to))
  return import(pathToFileURL(path.join(dir, rel)).href)
}

for (const [name, from, to, probe] of [
  ['shared human-only refusal removed', 'if (REFUSED_CATEGORIES.includes(category)) {', 'if (false) {', (m) => m.validateChangedPaths('M\tdocs/developer-harness-v2/protected-transitions.json')],
  ['.github refusal dropped from the refused set', "[...AUTHORIZATION_CATEGORIES, 'github-automation']", '[...AUTHORIZATION_CATEGORIES]', (m) => m.validateChangedPaths('M\t.github/dependency-orchestrator.policy.json')],
  ['control-character check removed', "if (paths.some((p) => /[\\u0000-\\u001f\\u007f]/.test(p))) fail('a changed path contains a control character')", '', (m) => m.nameStatusFromZ('M\0apps/web/a\tb.ts\0')],
]) {
  test(`PR-B mutation is detected (feature builder publisher): ${name}`, async () => {
    const real = await import('./publish-feature-builder-change.mjs')
    assert.throws(() => probe(real), 'the real publisher refuses')
    const mutant = await importMutant('publish-feature-builder-change.mjs', from, to, ['automation-path-policy.mjs', 'publisher-git-auth.mjs'])
    assert.doesNotThrow(() => probe(mutant), 'the mutant accepts, so the refusal test is load-bearing')
  })
}

test('commit and PR copy preserve provenance and human merge boundary', () => {
  const msg = buildCommitMessage({ featureName: 'PM calendar', runId: '123', baseSha: SHA })
  assert.match(msg, /PatelRep-Feature-Builder-Run: 123/)
  assert.match(msg, new RegExp(`PatelRep-Feature-Base-SHA: ${SHA}`))
  const body = buildPrBody({ runId: '123', baseSha: SHA, summary: '<!-- unsafe -->\nTests passed.' })
  assert.match(body, /human review and merge are still required/)
  assert.match(body, /Production authority: \*\*none\*\*/)
  assert.doesNotMatch(body, /<!-- unsafe -->/)
})
