import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import test from 'node:test'
import { classifyChangedFile } from './release-engineer-auto-merge-policy.mjs'
import { checkTrustedAppAutomation, codeOf, CONTINUATION_GUARDED, EXPECTED_CONSUMERS, OWNER_ONLY_FIRST_STEP, splitJobs } from './trusted-app-automation-contract.mjs'

const read = (file) => readFileSync(file, 'utf8').replace(/\r\n/g, '\n')
const workflow = read('.github/workflows/claude-release-engineer-auto-merge.yml')
// Header comments name what this workflow must not do; these assertions inspect executable lines only.
const workflowCode = workflow.split('\n').filter((line) => !/^\s*#/.test(line)).join('\n')
const claudeWorkflow = read('.github/workflows/claude-release-engineer.yml')
const doc = read('docs/AUTONOMOUS_RELEASE_ENGINEER.md')
const scripts = {
  policy: read('scripts/release-engineer-auto-merge-policy.mjs'),
  resolver: read('scripts/resolve-release-engineer-auto-merge.mjs'),
  merge: read('scripts/merge-release-engineer-repair.mjs'),
  deps: read('scripts/release-engineer-auto-merge-deps.mjs'),
}

const jobSection = (source, name) => {
  const start = source.indexOf(`\n  ${name}:\n`)
  assert.ok(start >= 0, `job ${name} exists`)
  const next = source.slice(start + 1).search(/\n  [a-z-]+:\n/)
  return next < 0 ? source.slice(start) : source.slice(start, start + 1 + next)
}
const resolveJob = jobSection(workflow, 'resolve')
const mergeJob = jobSection(workflow, 'merge')

test('triggers only on completed Staging Candidate runs and only considers successful same-repository runs', () => {
  assert.match(workflow, /on:\n {2}workflow_run:\n {4}workflows:\n {6}- Staging Candidate\n {4}types: \[completed\]\n/)
  assert.doesNotMatch(workflow, /workflow_dispatch|pull_request|push:|schedule:|cron:|issue_comment|check_suite/)
  assert.match(resolveJob, /github\.event\.workflow_run\.conclusion == 'success'/)
  assert.match(resolveJob, /github\.event\.workflow_run\.head_repository\.full_name == github\.repository/)
})

test('it never polls, sleeps or enables GitHub native auto-merge', () => {
  assert.doesNotMatch(workflow, /sleep|until |while |enable-auto-merge|--auto|autoMerge/i)
  for (const [name, source] of Object.entries(scripts)) {
    assert.doesNotMatch(source, /enableAutoMerge|--auto\b|auto_merge/i, name)
  }
})

test('the resolve job is read-only and holds no App credential', () => {
  assert.doesNotMatch(resolveJob, /PATELREP_APP|create-github-app-token|app-token/)
  assert.doesNotMatch(resolveJob, /secrets\./)
  assert.match(resolveJob, /ref: main/)
  assert.match(resolveJob, /persist-credentials: false/)
  assert.match(resolveJob, /GH_TOKEN: \$\{\{ github\.token \}\}/)
  assert.match(workflow, /^permissions:\n {2}contents: read\n {2}actions: read\n {2}pull-requests: read\n {2}checks: read\n/m)
  assert.doesNotMatch(workflow, /^\s+(contents|actions|pull-requests|checks|issues|statuses|id-token): write$/m)
})

test('trusted control-plane SHA is captured, validated and reused by the merge job', () => {
  assert.match(resolveJob, /rev-parse HEAD/)
  assert.match(resolveJob, /\^\[0-9a-f\]\{40\}\$/)
  assert.match(workflow, /trusted_control_plane_sha: \$\{\{ steps\.trusted-sha\.outputs\.sha \}\}/)
  assert.match(mergeJob, /ref: \$\{\{ needs\.resolve\.outputs\.trusted_control_plane_sha \}\}/)
  assert.doesNotMatch(mergeJob, /ref: main/)
  assert.match(mergeJob, /persist-credentials: false/)
})

test('merge is gated on eligible=true and serialized globally without cancelling in-progress merges', () => {
  assert.match(mergeJob, /needs: resolve\n/)
  assert.match(mergeJob, /if: needs\.resolve\.outputs\.eligible == 'true'/)
  assert.match(mergeJob, /group: patelrep-release-engineer-auto-merge-main\n {6}cancel-in-progress: false/)
  assert.doesNotMatch(workflow, /cancel-in-progress: true/)
  assert.equal(workflow.match(/concurrency:/g).length, 1, 'only the merge job serializes')
})

test('the GitHub App token exists only in the merge job, only as the merge credential', () => {
  assert.equal(workflow.match(/create-github-app-token/g).length, 1)
  assert.equal(workflow.match(/RELEASE_ENGINEER_APP_PRIVATE_KEY/g).length, 1)
  assert.doesNotMatch(workflow, /PATELREP_APP_PRIVATE_KEY/)
  assert.ok(mergeJob.includes('RELEASE_ENGINEER_APP_PRIVATE_KEY'))
  assert.match(mergeJob, /\n {4}environment: trusted-app-automation\n/)
  assert.ok(mergeJob.indexOf('Prove trusted main workflow before credential use') < mergeJob.indexOf('actions/checkout'))
  assert.match(mergeJob, /permission-contents: write/)
  assert.match(mergeJob, /permission-pull-requests: write/)
  assert.doesNotMatch(mergeJob, /permission-(workflows|actions|administration|checks|issues|statuses|environments|secrets)/)
  assert.match(mergeJob, /GH_MERGE_TOKEN: \$\{\{ steps\.app-token\.outputs\.token \}\}/)
  assert.match(mergeJob, /GH_READ_TOKEN: \$\{\{ github\.token \}\}/)
  // The App token is created after the (credential-free) trusted checkout and never used by checkout.
  assert.ok(mergeJob.indexOf('actions/checkout') < mergeJob.indexOf('create-github-app-token'))
  assert.doesNotMatch(mergeJob, /token: \$\{\{ steps\.app-token/)
  assert.doesNotMatch(claudeWorkflow, /patelrep-release-engineer-auto-merge|merge-release-engineer-repair/)
})

test('the merge job runs only trusted merge code and never checks out or executes candidate code', () => {
  assert.equal(mergeJob.match(/actions\/checkout@/g).length, 1)
  assert.match(mergeJob, /path: trusted-merge/)
  assert.match(mergeJob, /sparse-checkout: scripts/)
  assert.doesNotMatch(mergeJob, /ref: \$\{\{ (needs\.resolve\.outputs\.(candidate|repair)|github\.event\.workflow_run\.head)/)
  assert.doesNotMatch(mergeJob, /npm (ci|install|run)|pip install|setup-node|setup-python|download-artifact/)
  assert.match(mergeJob, /run: node trusted-merge\/scripts\/merge-release-engineer-repair\.mjs/)
  // Candidate identity reaches the script only as EXPECTATIONS that it re-validates.
  assert.match(mergeJob, /EXPECTED_SHA: /)
  assert.match(scripts.merge, /expected/)
  assert.match(scripts.merge, /validateAutoMergeCandidate/)
})

test('merge uses the exact-SHA merge API with normal merge commits and no bypass, force or branch updates', () => {
  assert.match(scripts.deps, /merge_method: 'merge'/)
  assert.match(scripts.deps, /JSON\.stringify\(\{ sha, merge_method: 'merge' \}\)/)
  assert.match(scripts.deps, /'PUT', `repos\/\$\{repo\}\/pulls\/\$\{number\}\/merge`/)
  assert.match(scripts.merge, /deps\.merge\(candidate\.prNumber, candidate\.sha\)/)
  for (const source of Object.values(scripts)) {
    assert.doesNotMatch(source, /squash|rebase|update-branch|--force|force-with-lease|git push|git merge|delete.*branch|git\/refs/i)
  }
  assert.match(scripts.merge, /merged !== true/)
  assert.match(scripts.merge, /merged\.head\?\.sha !== candidate\.sha/)
  assert.doesNotMatch(scripts.merge, /deleteBranch|git push/)
})

test('Phase 2C ends at merge: no production credentials, environments or release/rollback dispatch', () => {
  // The only environment is the main-only App-key environment of the merge job (Phase 0.2 Phase E PR-B), never production.
  assert.deepEqual(workflowCode.match(/^\s+environment:.*$/gm), ['    environment: trusted-app-automation'])
  assert.doesNotMatch(resolveJob, /environment:/)
  assert.doesNotMatch(workflow, /PRODUCTION_|SUPABASE|RAILWAY|STRIPE|OPENAI|ANTHROPIC|CLAUDE_CODE_OAUTH/)
  assert.doesNotMatch(workflow, /workflow_dispatch|gh workflow run|actions\/workflows\/.*dispatches|createWorkflowDispatch/)
  assert.doesNotMatch(workflowCode, /production-release|production-rollback|Production Release|Production Rollback|production-migration/i)
  for (const source of Object.values(scripts)) {
    assert.doesNotMatch(source, /workflows\/.*dispatches|createWorkflowDispatch|workflow run|production-release\.yml|production-rollback\.yml|psql|supabase db|railway /i)
  }
})

test('workflow, merge scripts and every control-plane path classify as human-merge only (no self-authorizing merges)', () => {
  for (const file of [
    '.github/workflows/claude-release-engineer-auto-merge.yml',
    '.github/workflows/claude-release-engineer.yml',
    'scripts/release-engineer-auto-merge-policy.mjs',
    'scripts/merge-release-engineer-repair.mjs',
    'scripts/resolve-release-engineer-auto-merge.mjs',
    'scripts/release-engineer-auto-merge-deps.mjs',
    'scripts/publish-release-engineer-repair.mjs',
    'scripts/recovery-lineage.mjs',
  ]) {
    assert.ok(classifyChangedFile(file), `${file} must require a human merge`)
  }
})

test('Claude still cannot merge, push, commit or edit PRs, and the exact bot allowlist is unchanged', () => {
  assert.match(claudeWorkflow, /allowed_bots: dependabot\[bot\],patelrep-release-engineer\[bot\]\n/)
  assert.doesNotMatch(claudeWorkflow, /allowed_bots:[^\n]*\*/)
  assert.match(claudeWorkflow, /github_token: \$\{\{ github\.token \}\}/)
  for (const denied of ['Bash(gh pr merge:*)', 'Bash(git push:*)', 'Bash(git commit:*)', 'Bash(gh pr create:*)', 'Bash(gh pr edit:*)', 'Bash(gh workflow:*)']) {
    assert.ok(claudeWorkflow.includes(denied), `${denied} stays denied`)
  }
  assert.match(claudeWorkflow, /MAX_AUTOMATIC_REPAIR_ATTEMPTS|trusted_control_plane_sha/)
})

test('no other workflow gains merge authority or main-ruleset bypass', () => {
  for (const file of readdirSync('.github/workflows')) {
    if (file === 'claude-release-engineer-auto-merge.yml') continue
    // The Claude deny-list legitimately names the forbidden merge command.
    const source = read(`.github/workflows/${file}`).split('\n').filter((line) => !/disallowedTools/.test(line)).join('\n')
    assert.doesNotMatch(source, /pulls\/\$\{[^}]*\}\/merge|gh pr merge|merge-release-engineer-repair|enable-auto-merge|bypass_actors/, file)
  }
  assert.doesNotMatch(workflowCode, /bypass|rulesets|branches\/main\/protection/i)
})

test('the operating document records the Phase 2C boundaries', () => {
  assert.match(doc, /Phase 2C/)
  assert.match(doc, /claude\/recovery-<numeric-root>/)
  assert.match(doc, /never auto-merge/i)
  assert.match(doc, /Phase 2D/)
})

test('both resolver and merge paths verify the recovery-branch ruleset through the shared policy, read-only', () => {
  assert.match(scripts.policy, /await requirePublisherOnlyRecoveryBranches\(deps\)/)
  assert.match(scripts.policy, /integrationId: 5179664/)
  assert.match(scripts.policy, /'creation', 'update', 'non_fast_forward'/)
  assert.match(scripts.policy, /refs\/heads\/claude\/recovery-\*/)
  assert.match(scripts.policy, /actor\.actor_id === PUBLISHER_APP\.integrationId/)
  const scriptCode = Object.values(scripts).join('\n').split('\n').filter((line) => !/^\s*\/\//.test(line)).join('\n')
  assert.doesNotMatch(scriptCode, /getApp|\bapps\/\$\{|gh api apps\/|\/apps\//, 'no dynamic GET /apps lookup remains')
  assert.doesNotMatch(scripts.policy, /actor_id === \d/)
  assert.match(scripts.resolver, /evaluateAutoMerge/)
  assert.match(scripts.merge, /validateAutoMergeCandidate/)
  assert.match(scripts.deps, /rulesets\?per_page=100/)
  // Rulesets are only ever read: the single mutating API call in all scripts is the exact-SHA merge PUT.
  const mutating = [...Object.values(scripts).join('\n').matchAll(/'--method', '(PUT|POST|PATCH|DELETE)'/g)].map((m) => m[1])
  assert.deepEqual(mutating, ['PUT'])
  assert.doesNotMatch(workflowCode, /administration/i)
})

test('the one-time recovery-branch ruleset setup is documented and the main ruleset stays separate', () => {
  assert.match(doc, /refs\/heads\/claude\/recovery-\*/)
  assert.match(doc, /Restrict creations/)
  assert.match(doc, /Restrict updates/)
  assert.match(doc, /patelrep-release-engineer/)
  assert.match(doc, /Integration/)
  assert.match(doc, /17358515/)
  assert.match(doc, /fail[s-]closed|stays ineligible|remains ineligible/i)
})

test('a no-candidate Staging Candidate run ends in the unprivileged job: eligible=false, merge skipped, no App token', () => {
  assert.match(scripts.resolver, /: \{ eligible: 'false' \}/)
  assert.match(mergeJob, /if: needs\.resolve\.outputs\.eligible == 'true'/)
  assert.ok(!resolveJob.includes('create-github-app-token'))
  // Only a proven-absent artifact is a clean no-op; download/format problems stay hard errors.
  assert.match(scripts.policy, /context === null\) refuse\('Staging Candidate run has no PR candidate context'\)/)
  assert.match(scripts.deps, /if \(matches\.length === 0\) return null/)
  assert.doesNotMatch(scripts.deps, /catch \{\s*return null/)
})

// ---- Phase 0.2 Phase E (PR-B): repository-wide Release Engineer App credential isolation -----------------------------------
const ALL_WORKFLOWS = Object.fromEntries(readdirSync('.github/workflows').filter((f) => /\.ya?ml$/.test(f)).map((f) => [f, read(`.github/workflows/${f}`)]))

test('PR-B: the App credential contract holds for every workflow in the repository', () => {
  assert.deepEqual(checkTrustedAppAutomation(ALL_WORKFLOWS), [])
})

test('PR-B: the consumer inventory is the reviewed 6 workflows, 7 jobs, 8 token-creation steps (no reusable workflows or local actions)', () => {
  const jobs = Object.values(EXPECTED_CONSUMERS).flatMap((j) => Object.values(j))
  assert.equal(Object.keys(EXPECTED_CONSUMERS).length, 6)
  assert.equal(jobs.length, 7)
  assert.equal(jobs.reduce((n, sets) => n + sets.length, 0), 8)
  let steps = 0
  for (const [file, text] of Object.entries(ALL_WORKFLOWS)) {
    assert.doesNotMatch(codeOf(text), /workflow_call:|uses: \.\//, `${file} has no reusable workflow or local action`)
    for (const job of splitJobs(text)) steps += (job.body.match(/secrets\.RELEASE_ENGINEER_APP_PRIVATE_KEY\b/g) ?? []).length
  }
  assert.equal(steps, 8)
})

/** Each mutation removes or weakens one boundary; the contract must report exactly that boundary's code. */
const CONTRACT_MUTATIONS = [
  ['environment removed from the auto-merge job', 'claude-release-engineer-auto-merge.yml', ['    environment: trusted-app-automation\n', ''], 'ENVIRONMENT:claude-release-engineer-auto-merge.yml/merge'],
  ['production environment instead of the App environment', 'claude-release-engineer-production-request.yml', ['    environment: trusted-app-automation\n', '    environment: production\n'], 'ENVIRONMENT:claude-release-engineer-production-request.yml/request-release'],
  ['mapping-form environment', 'claude-release-engineer-auto-merge.yml', ['    environment: trusted-app-automation\n', '    environment:\n      name: trusted-app-automation\n'], 'ENVIRONMENT:claude-release-engineer-auto-merge.yml/merge'],
  ['retired repository-level key name reintroduced', 'production-auto-rollback-request.yml', ['secrets.RELEASE_ENGINEER_APP_PRIVATE_KEY', 'secrets.PATELREP_APP_PRIVATE_KEY'], 'RETIRED_NAME_USED:production-auto-rollback-request.yml'],
  ['proof step deleted', 'claude-release-engineer.yml', [/ {6}- name: Prove trusted main workflow before credential use\n(?: {8,}.*\n)+/, ''], 'TRUSTED_PROOF_FIRST:claude-release-engineer.yml/publish'],
  ['a step runs before the proof', 'claude-release-engineer-auto-merge.yml', ['      - name: Prove trusted main workflow', '      - uses: actions/setup-node@v7\n        with:\n          node-version: "22"\n      - name: Prove trusted main workflow'], 'TRUSTED_PROOF_FIRST:claude-release-engineer-auto-merge.yml/merge'],
  ['workflow ref on another branch', 'autonomous-feature-builder.yml', ['autonomous-feature-builder.yml@refs/heads/main\n', 'autonomous-feature-builder.yml@refs/heads/feature\n'], 'TRUSTED_PROOF_FIRST:autonomous-feature-builder.yml/publish'],
  ['main ref check dropped', 'claude-release-engineer-production-request.yml', ['          test "$GITHUB_REF" = refs/heads/main\n', ''], 'TRUSTED_PROOF_FIRST:claude-release-engineer-production-request.yml/request-release'],
  ['expression smuggled into the proof', 'production-auto-rollback-request.yml', ['test "$GITHUB_WORKFLOW_REF" = "$EXPECTED_WORKFLOW_REF"', 'test "${{ github.workflow_ref }}" = "$EXPECTED_WORKFLOW_REF"'], 'TRUSTED_PROOF_FIRST:production-auto-rollback-request.yml/request-rollback'],
  ['event check widened', 'dependency-orchestrator.yml', ['workflow_dispatch|workflow_run|schedule) ;; *)', 'workflow_dispatch|workflow_run|schedule|push) ;; *)'], 'TRUSTED_PROOF_FIRST:dependency-orchestrator.yml/execute'],
  ['publisher token left unscoped', 'claude-release-engineer.yml', ['          permission-contents: write\n          permission-pull-requests: write\n', ''], 'MINTED_SCOPE:claude-release-engineer.yml/publish'],
  // F3 (owner decision): no App token may carry workflows: write again.
  ['workflows permission reintroduced on the Release Engineer publisher', 'claude-release-engineer.yml', ['          permission-pull-requests: write\n', '          permission-pull-requests: write\n          permission-workflows: write\n'], 'MINTED_SCOPE:claude-release-engineer.yml/publish'],
  ['workflows permission added to the merge token', 'claude-release-engineer-auto-merge.yml', ['          permission-pull-requests: write\n', '          permission-pull-requests: write\n          permission-workflows: write\n'], 'MINTED_SCOPE:claude-release-engineer-auto-merge.yml/merge'],
  // Missing environment credential / repository-level fallback.
  ['repository-level fallback restored', 'claude-release-engineer.yml', ['private-key: ${{ secrets.RELEASE_ENGINEER_APP_PRIVATE_KEY }}', 'private-key: ${{ secrets.RELEASE_ENGINEER_APP_PRIVATE_KEY || secrets.PATELREP_APP_PRIVATE_KEY }}'], 'RETIRED_NAME_USED:claude-release-engineer.yml'],
  ['fallback to another key', 'dependency-orchestrator.yml', ['private-key: ${{ secrets.RELEASE_ENGINEER_APP_PRIVATE_KEY }}\n          permission-contents: write', 'private-key: ${{ secrets.RELEASE_ENGINEER_APP_PRIVATE_KEY || secrets.OTHER_APP_KEY }}\n          permission-contents: write'], 'KEY_USE:dependency-orchestrator.yml/execute'],
  ['missing credential silently skipped', 'claude-release-engineer-auto-merge.yml', ['        uses: actions/create-github-app-token@v3\n', "        if: env.APP_KEY_PRESENT == 'true'\n        uses: actions/create-github-app-token@v3\n"], 'KEY_USE:claude-release-engineer-auto-merge.yml/merge'],
  ['workflows permission added', 'autonomous-feature-builder.yml', ['          permission-pull-requests: write\n', '          permission-pull-requests: write\n          permission-workflows: write\n'], 'MINTED_SCOPE:autonomous-feature-builder.yml/publish'],
  ['dispatch token widened to contents', 'claude-release-engineer-production-request.yml', ['          permission-actions: write\n', '          permission-actions: write\n          permission-contents: write\n'], 'MINTED_SCOPE:claude-release-engineer-production-request.yml/request-release'],
  ['token step made non-fatal', 'dependency-orchestrator.yml', ['        uses: actions/create-github-app-token@v3\n', '        uses: actions/create-github-app-token@v3\n        continue-on-error: true\n'], 'KEY_USE:dependency-orchestrator.yml/execute'],
  ['candidate checkout persists credentials', 'claude-release-engineer.yml', ['          path: repair-worktree\n          persist-credentials: false\n', '          path: repair-worktree\n'], 'CHECKOUT_KEEPS_AUTH:claude-release-engineer.yml/publish'],
  ['App token handed to a checkout', 'autonomous-feature-builder.yml', ['          path: feature-worktree\n          persist-credentials: false\n', '          path: feature-worktree\n          persist-credentials: false\n          token: ${{ steps.app-token.outputs.token }}\n'], 'CHECKOUT_KEEPS_AUTH:autonomous-feature-builder.yml/publish'],
  ['merge code checked out at the candidate', 'claude-release-engineer-auto-merge.yml', ['ref: ${{ needs.resolve.outputs.trusted_control_plane_sha }}\n          path: trusted-merge', 'ref: ${{ needs.resolve.outputs.candidate_sha }}\n          path: trusted-merge'], 'UNTRUSTED_CHECKOUT:claude-release-engineer-auto-merge.yml/merge'],
  ['candidate copy of the publisher executed', 'claude-release-engineer.yml', ['node "$GITHUB_WORKSPACE/trusted-publisher/scripts/publish-release-engineer-repair.mjs"', 'node scripts/publish-release-engineer-repair.mjs'], 'CANDIDATE_EXECUTION:claude-release-engineer.yml/publish'],
  ['package install in a credential job', 'claude-release-engineer-auto-merge.yml', ['      - name: Revalidate and merge the exact candidate SHA\n', '      - run: npm ci\n      - name: Revalidate and merge the exact candidate SHA\n'], 'TOOLCHAIN:claude-release-engineer-auto-merge.yml/merge'],
  ['a new job consumes the key', 'ci.yml', ['\njobs:\n', '\njobs:\n  leak:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo "${{ secrets.RELEASE_ENGINEER_APP_PRIVATE_KEY }}"\n'], 'CONSUMER_INVENTORY'],
  ['an unrelated job binds the App environment', 'ci.yml', ['\njobs:\n', '\njobs:\n  leak:\n    runs-on: ubuntu-latest\n    environment: trusted-app-automation\n    steps:\n      - run: "true"\n'], 'ENVIRONMENT_SPREAD:ci.yml/leak'],
  ['the Release Recorder key is moved', 'production-release-record.yml', ['secrets.RELEASE_RECORDER_APP_PRIVATE_KEY', 'secrets.RELEASE_ENGINEER_APP_PRIVATE_KEY'], 'RECORDER_UNTOUCHED:production-release-record.yml'],
  ['manual release owner guard removed', 'production-release.yml', [/ {6}- name: Require the repository owner for a manual production dispatch\n(?: {8,}.*\n)+/, ''], 'MANUAL_DISPATCH_OWNER_GUARD:production-release.yml'],
  ['manual rollback owner guard checks the actor only', 'production-rollback.yml', ['if [ "$ACTOR" != "$OWNER" ] || [ "$TRIGGERING_ACTOR" != "$OWNER" ]; then', 'if [ "$ACTOR" != "$OWNER" ]; then'], 'MANUAL_DISPATCH_OWNER_GUARD:production-rollback.yml'],
  // Independent security review round 1 (finding 4): further ways to weaken a boundary.
  ['dynamic secrets access', 'ci.yml', ['\njobs:\n', '\njobs:\n  dump:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo "${{ toJSON(secrets) }}"\n'], 'DYNAMIC_SECRETS_ACCESS:ci.yml'],
  ['key referenced from a comment line inside a run block', 'claude-release-engineer-auto-merge.yml', ['      - name: Revalidate and merge the exact candidate SHA\n', '      - name: Leak\n        run: |\n          cat <<EOF\n          # ${{ secrets.RELEASE_ENGINEER_APP_PRIVATE_KEY }}\n          EOF\n      - name: Revalidate and merge the exact candidate SHA\n'], 'CONSUMER_INVENTORY'],
  ['proof step made conditional', 'production-auto-rollback-request.yml', ['      - name: Prove trusted main workflow before credential use\n', "      - name: Prove trusted main workflow before credential use\n        if: github.event_name == 'never'\n"], 'TRUSTED_PROOF_FIRST:production-auto-rollback-request.yml/request-rollback'],
  ['proof step shell override', 'claude-release-engineer-production-request.yml', ['      - name: Prove trusted main workflow before credential use\n', '      - name: Prove trusted main workflow before credential use\n        shell: bash {0}\n'], 'TRUSTED_PROOF_FIRST:claude-release-engineer-production-request.yml/request-release'],
  ['workflow-level shell defaults', 'dependency-orchestrator.yml', ['\njobs:\n', '\ndefaults:\n  run:\n    shell: bash {0}\n\njobs:\n'], 'TRUSTED_PROOF_FIRST:dependency-orchestrator.yml/execute'],
  ['permission spelled with a space before the colon', 'autonomous-feature-builder.yml', ['          permission-pull-requests: write\n', '          permission-pull-requests: write\n          permission-workflows : write\n'], 'MINTED_SCOPE:autonomous-feature-builder.yml/publish'],
  ['token minted for another owner', 'claude-release-engineer-production-request.yml', ['          permission-actions: write\n', '          permission-actions: write\n          owner: someone-else\n'], 'KEY_USE:claude-release-engineer-production-request.yml/request-release'],
  ['initiator guard removed from a production release job', 'production-release.yml', [/ {6}- name: Require an authorized initiator for this attempt\n(?: {8,}.*\n)+/, ''], 'INITIATOR_GUARD:production-release.yml/resolve-and-verify-eligibility'],
  ['owner-only guard neutralized', 'feature-rollout.yml', ['if [ "$TRIGGERING_ACTOR" != "$OWNER" ]; then', 'if false; then'], 'INITIATOR_GUARD:feature-rollout.yml/apply-flag'],
  ['automated guard used where only the owner may start the job', 'production-migration-evidence.yml', [/ {6}- name: Require the repository owner for this attempt\n(?: {8,}.*\n)+/, "      - name: Require an authorized initiator for this attempt\n        env:\n          TRIGGERING_ACTOR: ${{ github.triggering_actor }}\n          OWNER: ${{ github.repository_owner }}\n          AUTOMATED: ${{ inputs.automation_source_run_id != '' }}\n        run: |\n          test -n \"$OWNER\"\n          if [ \"$TRIGGERING_ACTOR\" = \"$OWNER\" ]; then exit 0; fi\n          if [ \"$AUTOMATED\" = true ] && [ \"$TRIGGERING_ACTOR\" = \"patelrep-release-engineer[bot]\" ]; then exit 0; fi\n          echo \"::error::Only the repository owner (or, in automated mode, the Release Engineer App) may start or re-run this production job.\"\n          exit 1\n"], 'INITIATOR_GUARD:production-migration-evidence.yml/audit'],
  ['a new production job without a guard', 'ci.yml', ['\njobs:\n', '\njobs:\n  sneaky:\n    runs-on: ubuntu-latest\n    environment: production\n    steps:\n      - run: "true"\n'], 'INITIATOR_GUARD:ci.yml/sneaky'],
  ['mapping-form production job without a guard', 'ci.yml', ['\njobs:\n', '\njobs:\n  sneaky:\n    runs-on: ubuntu-latest\n    environment:\n      name: production\n    steps:\n      - run: "true"\n'], 'INITIATOR_GUARD_INVENTORY:ci.yml'],
  // Independent security review round 2 (N1-N3).
  ['the App may re-run an old automated run', 'production-rollback.yml', [' && [ "$RUN_ATTEMPT" = 1 ]; then exit 0; fi', '; then exit 0; fi'], 'INITIATOR_GUARD:production-rollback.yml/resolve-and-verify-target'],
  ['capitalized production environment without a guard', 'ci.yml', ['\njobs:\n', '\njobs:\n  sneaky:\n    runs-on: ubuntu-latest\n    environment: "Production"\n    steps:\n      - run: "true"\n'], 'INITIATOR_GUARD:ci.yml/sneaky'],
  ['workflow-level shell defaults around guarded jobs', 'production-rollback.yml', ['\njobs:\n', '\ndefaults:\n  run:\n    shell: bash -c "exit 0" {0}\n\njobs:\n'], 'INITIATOR_GUARD_DEFAULTS:production-rollback.yml'],
  ['job-level shell defaults on a guarded job', 'production-migration-evidence.yml', ['    environment: production\n', '    environment: production\n    defaults:\n      run:\n        shell: bash -c "exit 0" {0}\n'], 'INITIATOR_GUARD_DEFAULTS:production-migration-evidence.yml/audit'],
  // Independent security review round 3 (F2, F4): case-insensitive and fail-closed parsing.
  ['App environment bound in another case', 'ci.yml', ['\njobs:\n', '\njobs:\n  leak:\n    runs-on: ubuntu-latest\n    environment: Trusted-App-Automation\n    steps:\n      - run: "true"\n'], 'ENVIRONMENT_SPREAD:ci.yml/leak'],
  ['lower-case secret name', 'ci.yml', ['\njobs:\n', '\njobs:\n  leak:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo "${{ secrets.release_engineer_app_private_key }}"\n'], 'CONSUMER_INVENTORY'],
  ['toJson(secrets) in another case', 'ci.yml', ['\njobs:\n', '\njobs:\n  dump:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo "${{ toJson(secrets) }}"\n'], 'DYNAMIC_SECRETS_ACCESS:ci.yml'],
  ['production mapping with url before name', 'ci.yml', ['\njobs:\n', '\njobs:\n  sneaky:\n    runs-on: ubuntu-latest\n    environment:\n      url: https://example.invalid\n      name: production\n    steps:\n      - run: "true"\n'], 'INITIATOR_GUARD:ci.yml/sneaky'],
  ['production flow mapping', 'ci.yml', ['\njobs:\n', '\njobs:\n  sneaky:\n    runs-on: ubuntu-latest\n    environment: { name: production }\n    steps:\n      - run: "true"\n'], 'INITIATOR_GUARD:ci.yml/sneaky'],
  ['environment as a block scalar', 'ci.yml', ['\njobs:\n', '\njobs:\n  sneaky:\n    runs-on: ubuntu-latest\n    environment: >-\n      production\n    steps:\n      - run: "true"\n'], 'INITIATOR_GUARD:ci.yml/sneaky'],
  ['jobs section the parser cannot split', 'feature-rollout.yml', ['\njobs:\n', '\n    jobs:\n'], 'UNPARSEABLE_WORKFLOW:feature-rollout.yml'],
  ['production environment with a trailing comment', 'ci.yml', ['\njobs:\n', '\njobs:\n  sneaky:\n    runs-on: ubuntu-latest\n    environment: production # note\n    steps:\n      - run: "true"\n'], 'INITIATOR_GUARD:ci.yml/sneaky'],
  ['job header with a trailing comment hides an unguarded production job', 'production-rollback.yml', ['\n  production-rollback-evidence:\n', '\n  sneaky: # note\n    runs-on: ubuntu-latest\n    environment: production\n    steps:\n      - run: "true"\n\n  production-rollback-evidence:\n'], 'INITIATOR_GUARD:production-rollback.yml/sneaky'],
  ['unrecognized content at job level', 'ci.yml', ['\njobs:\n', '\njobs:\n  "quoted-job":\n    runs-on: ubuntu-latest\n    steps:\n      - run: "true"\n'], 'UNPARSEABLE_WORKFLOW:ci.yml'],
  ['job keys indented 3 spaces', 'ci.yml', ['\njobs:\n', '\njobs:\n  evil:\n   runs-on: ubuntu-latest\n   environment: production\n   steps:\n     - run: "true"\n'], 'UNPARSEABLE_WORKFLOW:ci.yml'],
  ['job keys indented 6 spaces', 'ci.yml', ['\njobs:\n', '\njobs:\n  evil:\n      runs-on: ubuntu-latest\n      environment: production\n      steps:\n        - run: "true"\n'], 'UNPARSEABLE_WORKFLOW:ci.yml'],
  ['YAML merge key at job level', 'ci.yml', ['\njobs:\n', '\njobs:\n  evil:\n    <<: *prod\n    runs-on: ubuntu-latest\n    steps:\n      - run: "true"\n'], 'UNPARSEABLE_WORKFLOW:ci.yml'],
  ['YAML alias for a job-level value', 'ci.yml', ['\njobs:\n', '\njobs:\n  evil:\n    runs-on: ubuntu-latest\n    environment: *prodenv\n    steps:\n      - run: "true"\n'], 'UNPARSEABLE_WORKFLOW:ci.yml'],
  ['re-entry authorization guard removed','production-incident-reentry.yml', [/ {6}- name: Require the repository owner for this attempt\n(?: {8,}.*\n)+/, ''], 'INITIATOR_GUARD:production-incident-reentry.yml/authorize'],
  ['manual release owner guard made non-fatal', 'production-release.yml', ['      - name: Require the repository owner for a manual production dispatch\n', '      - name: Require the repository owner for a manual production dispatch\n        continue-on-error: true\n'], 'MANUAL_DISPATCH_OWNER_GUARD:production-release.yml'],
  // Operator-only workflows and the event-continued Dependency Orchestrator.
  ['feature orchestrator guard removed', 'claude-feature-orchestrator.yml', [/ {6}- name: Require the repository owner for this attempt\n(?: {8,}.*\n)+/, ''], 'INITIATOR_GUARD:claude-feature-orchestrator.yml/dispatch'],
  ['staging migrate guard removed', 'staging-db-migrate.yml', [/ {6}- name: Require the repository owner for this attempt\n(?: {8,}.*\n)+/, ''], 'INITIATOR_GUARD:staging-db-migrate.yml/migrate-staging'],
  ['staging migrate guard compares the original actor only', 'staging-db-migrate.yml', ['TRIGGERING_ACTOR: ${{ github.triggering_actor }}', 'TRIGGERING_ACTOR: ${{ github.actor }}'], 'INITIATOR_GUARD:staging-db-migrate.yml/migrate-staging'],
  ['staging migrate guard made conditional', 'staging-db-migrate.yml', ['      - name: Require the repository owner for this attempt\n', "      - name: Require the repository owner for this attempt\n        if: github.run_attempt == 1\n"], 'INITIATOR_GUARD:staging-db-migrate.yml/migrate-staging'],
  ['a step runs before the staging migrate guard', 'staging-db-migrate.yml', ['      - name: Require the repository owner for this attempt\n', '      - run: "true"\n      - name: Require the repository owner for this attempt\n'], 'INITIATOR_GUARD:staging-db-migrate.yml/migrate-staging'],
  ['staging migrate job allowed to fail', 'staging-db-migrate.yml', ['    environment: staging\n', '    environment: staging\n    continue-on-error: true\n'], 'INITIATOR_GUARD:staging-db-migrate.yml/migrate-staging'],
  ['second, unguarded job in the feature orchestrator', 'claude-feature-orchestrator.yml', ['\njobs:\n', '\njobs:\n  extra:\n    runs-on: ubuntu-latest\n    steps:\n      - run: "true"\n'], 'INITIATOR_GUARD_INVENTORY:claude-feature-orchestrator.yml'],
  ['workflow shell default in the feature orchestrator', 'claude-feature-orchestrator.yml', ['\njobs:\n', '\ndefaults:\n  run:\n    shell: bash {0}\n\njobs:\n'], 'INITIATOR_GUARD_DEFAULTS:claude-feature-orchestrator.yml'],
  ['job shell default in the staging migrate job', 'staging-db-migrate.yml', ['    environment: staging\n', '    environment: staging\n    defaults:\n      run:\n        shell: bash {0}\n'], 'INITIATOR_GUARD_DEFAULTS:staging-db-migrate.yml/migrate-staging'],
  ...['resolve', 'research', 'execute', 'merge'].map((job) => [`dependency orchestrator guard removed from ${job}`, 'dependency-orchestrator.yml', [new RegExp(`(\\n  ${job}:\\n(?:(?!      - name: Require the repository owner).*\\n)*?)      - name: Require the repository owner for a manual start or a re-run\\n(?: {8,}.*\\n)+`), '$1'], `INITIATOR_GUARD:dependency-orchestrator.yml/${job}`]),
  ['staging migrate step runs after a refusal', 'staging-db-migrate.yml', ['      - name: Show pending staging migrations\n', '      - name: Show pending staging migrations\n        if: always()\n'], 'INITIATOR_GUARD_BYPASS:staging-db-migrate.yml/migrate-staging'],
  ['staging migrate step runs after a refusal (folded condition)', 'staging-db-migrate.yml', ['      - name: Show pending staging migrations\n', "      - name: Show pending staging migrations\n        if: >-\n          github.ref != '' &&\n          !cancelled ()\n"], 'INITIATOR_GUARD_BYPASS:staging-db-migrate.yml/migrate-staging'],
  ['feature orchestrator step runs after a refusal', 'claude-feature-orchestrator.yml', ['      - name: Prove dispatch from exact main\n', '      - name: Prove dispatch from exact main\n        if: failure()\n'], 'INITIATOR_GUARD_BYPASS:claude-feature-orchestrator.yml/dispatch'],
  ['dependency orchestrator token step runs after a refusal', 'dependency-orchestrator.yml', ['      - name: Create merge App token\n', "      - name: Create merge App token\n        if: always() && github.ref != ''\n"], 'INITIATOR_GUARD_BYPASS:dependency-orchestrator.yml/merge'],
  ['checkpoint upload widened', 'dependency-orchestrator.yml', ['          path: ${{ runner.temp }}/orchestrator-state\n', '          path: ${{ runner.temp }}\n'], 'INITIATOR_GUARD_BYPASS:dependency-orchestrator.yml/execute'],
  ['shell start file for the guard', 'staging-db-migrate.yml', ['    environment: staging\n', '    environment: staging\n    env:\n      BASH_ENV: ./x\n'], 'INITIATOR_GUARD_ENVIRONMENT:staging-db-migrate.yml'],
  ['search path written before the guard', 'dependency-orchestrator.yml', ['          test "$GITHUB_REPOSITORY" = henilllpatelll/PatelRep\n', '          test "$GITHUB_REPOSITORY" = henilllpatelll/PatelRep\n          echo x >> "$GITHUB_PATH"\n'], 'INITIATOR_GUARD_ENVIRONMENT:dependency-orchestrator.yml'],
  ['guard runs in another container', 'claude-feature-orchestrator.yml', ['    timeout-minutes: 10\n', '    timeout-minutes: 10\n    container: example/image\n'], 'INITIATOR_GUARD_ENVIRONMENT:claude-feature-orchestrator.yml/dispatch'],
  ['dependency orchestrator accepts re-runs of continuations', 'dependency-orchestrator.yml', ['if [ "$RUN_ATTEMPT" = 1 ]; then exit 0; fi', 'exit 0'], 'INITIATOR_GUARD:dependency-orchestrator.yml/resolve'],
  ['dependency orchestrator lets a manual start through', 'dependency-orchestrator.yml', ['workflow_run|schedule) if [', 'workflow_run|schedule|workflow_dispatch) if ['], 'INITIATOR_GUARD:dependency-orchestrator.yml/resolve'],
  ['dependency orchestrator guard made non-fatal', 'dependency-orchestrator.yml', ['      - name: Require the repository owner for a manual start or a re-run\n', '      - name: Require the repository owner for a manual start or a re-run\n        continue-on-error: true\n'], 'INITIATOR_GUARD:dependency-orchestrator.yml/resolve'],
]

for (const [name, file, [from, to], code] of CONTRACT_MUTATIONS) {
  test(`PR-B mutation is detected: ${name}`, () => {
    const original = ALL_WORKFLOWS[file]
    assert.ok(original, `${file} exists`)
    const count = typeof from === 'string' ? original.split(from).length - 1 : (original.match(new RegExp(from.source, 'g')) ?? []).length
    assert.ok(count >= 1, `mutation anchor present in ${file}`)
    const mutated = typeof from === 'string' ? original.replace(from, to) : original.replace(from, to)
    assert.notEqual(mutated, original)
    const problems = checkTrustedAppAutomation({ ...ALL_WORKFLOWS, [file]: mutated })
    assert.ok(problems.includes(code), `expected ${code}, got ${JSON.stringify(problems)}`)
  })
}

// ---- Behavioral proof: the real initiator-guard shell text, executed for every initiator case -------------------------------
/** The `run: |` body of the first step named `stepName` in a workflow, de-indented exactly as GitHub runs it. */
function guardScript(file, stepName) {
  const text = ALL_WORKFLOWS[file]
  const at = text.indexOf(`      - name: ${stepName}\n`)
  assert.ok(at >= 0, `${file} has ${stepName}`)
  const lines = text.slice(at).split('\n')
  const run = lines.findIndex((l) => l === '        run: |')
  const body = []
  assert.ok(run > 0 && !lines.slice(1, run).some((l) => l.startsWith('      - ')), `${file}: ${stepName} has its own run block`)
  for (const line of lines.slice(run + 1)) { if (!line.startsWith('          ')) break; body.push(line.slice(10)) }
  return body.join('\n')
}
// GitHub runs these steps with bash. On Windows, `bash` on PATH is often the WSL launcher, which cannot take this
// environment; Git for Windows' bash is used there when present (Linux CI uses its own bash).
const GIT_BASH = 'C:/Program Files/Git/bin/bash.exe'
const BASH = process.platform === 'win32' && process.getBuiltinModule('node:fs').existsSync(GIT_BASH) ? GIT_BASH : 'bash'
function runGuard(script, env) {
  const { spawnSync } = process.getBuiltinModule('node:child_process')
  const r = spawnSync(BASH, ['-e', '-c', script], { env: { PATH: process.env.PATH, ...env }, encoding: 'utf8' })
  assert.equal(r.error, undefined, 'bash runs')
  return r.status
}
const OWNER = 'henilllpatelll'
const APP = 'patelrep-release-engineer[bot]'
const AUTOMATED_CASES = [
  ['owner, manual, first attempt', { TRIGGERING_ACTOR: OWNER, OWNER, AUTOMATED: 'false', RUN_ATTEMPT: '1' }, 0],
  ['owner re-runs an automated run', { TRIGGERING_ACTOR: OWNER, OWNER, AUTOMATED: 'true', RUN_ATTEMPT: '3' }, 0],
  ['App dispatches a MANUAL run', { TRIGGERING_ACTOR: APP, OWNER, AUTOMATED: 'false', RUN_ATTEMPT: '1' }, 1],
  ['App automated, first attempt', { TRIGGERING_ACTOR: APP, OWNER, AUTOMATED: 'true', RUN_ATTEMPT: '1' }, 0],
  ['App re-runs an automated run (single job or whole)', { TRIGGERING_ACTOR: APP, OWNER, AUTOMATED: 'true', RUN_ATTEMPT: '2' }, 1],
  ['another user, automated', { TRIGGERING_ACTOR: 'someone', OWNER, AUTOMATED: 'true', RUN_ATTEMPT: '1' }, 1],
  ['another bot, automated', { TRIGGERING_ACTOR: 'dependabot[bot]', OWNER, AUTOMATED: 'true', RUN_ATTEMPT: '1' }, 1],
  ['owner identity unavailable', { TRIGGERING_ACTOR: '', OWNER: '', AUTOMATED: 'false', RUN_ATTEMPT: '1' }, 1],
]
const OWNER_ONLY_CASES = [
  ['owner', { TRIGGERING_ACTOR: OWNER, OWNER }, 0],
  ['App', { TRIGGERING_ACTOR: APP, OWNER }, 1],
  ['another user', { TRIGGERING_ACTOR: 'someone', OWNER }, 1],
  ['owner identity unavailable', { TRIGGERING_ACTOR: '', OWNER: '' }, 1],
]

test('initiator guard (release and rollback): exact outcome for every initiator, owner identity and run attempt', () => {
  for (const file of ['production-release.yml', 'production-rollback.yml']) {
    const script = guardScript(file, 'Require an authorized initiator for this attempt')
    for (const [name, env, status] of AUTOMATED_CASES) assert.equal(runGuard(script, env), status, `${file}: ${name}`)
  }
})

test('owner-only guard (every operator-only workflow): only the owner passes', () => {
  for (const file of ['feature-rollout.yml', 'production-migration-evidence.yml', 'production-release-record.yml', 'production-incident-reentry.yml', 'claude-feature-orchestrator.yml', 'staging-db-migrate.yml']) {
    const script = guardScript(file, 'Require the repository owner for this attempt')
    for (const [name, env, status] of OWNER_ONLY_CASES) assert.equal(runGuard(script, env), status, `${file}: ${name}`)
  }
})

test('the reviewed guard tables: every job of the operator workflows and the exact position of the continuation guard', () => {
  assert.deepEqual(OWNER_ONLY_FIRST_STEP, { 'production-incident-reentry.yml': ['authorize'], 'claude-feature-orchestrator.yml': ['dispatch'], 'staging-db-migrate.yml': ['migrate-staging'] })
  assert.deepEqual(CONTINUATION_GUARDED, { 'dependency-orchestrator.yml': { resolve: 0, research: 0, execute: 1, merge: 1 } })
})

const CONTINUATION_STEP = 'Require the repository owner for a manual start or a re-run'
/** Every initiator x event x attempt of the Dependency Orchestrator; continuations must keep working for every actor GitHub reports. */
const CONTINUATION_CASES = [
  ['owner starts a batch', { EVENT_NAME: 'workflow_dispatch', RUN_ATTEMPT: '1', TRIGGERING_ACTOR: OWNER, OWNER }, 0],
  ['owner re-runs a manual run', { EVENT_NAME: 'workflow_dispatch', RUN_ATTEMPT: '2', TRIGGERING_ACTOR: OWNER, OWNER }, 0],
  ['owner re-runs a continuation', { EVENT_NAME: 'workflow_run', RUN_ATTEMPT: '2', TRIGGERING_ACTOR: OWNER, OWNER }, 0],
  ...[OWNER, APP, 'dependabot[bot]', 'github-actions[bot]'].map((actor) => [`continuation after a run of ${actor}`, { EVENT_NAME: 'workflow_run', RUN_ATTEMPT: '1', TRIGGERING_ACTOR: actor, OWNER }, 0]),
  ['scheduled tick', { EVENT_NAME: 'schedule', RUN_ATTEMPT: '1', TRIGGERING_ACTOR: OWNER, OWNER }, 0],
  ['scheduled tick reported for another account', { EVENT_NAME: 'schedule', RUN_ATTEMPT: '1', TRIGGERING_ACTOR: 'github-actions[bot]', OWNER }, 0],
  ...[APP, 'dependabot[bot]', 'github-actions[bot]', 'patelrep-v3-publisher[bot]', 'someone', ''].map((actor) => [`manual start by "${actor}"`, { EVENT_NAME: 'workflow_dispatch', RUN_ATTEMPT: '1', TRIGGERING_ACTOR: actor, OWNER }, 1]),
  ['App re-runs a continuation (single job or whole)', { EVENT_NAME: 'workflow_run', RUN_ATTEMPT: '2', TRIGGERING_ACTOR: APP, OWNER }, 1],
  ['App re-runs a scheduled tick', { EVENT_NAME: 'schedule', RUN_ATTEMPT: '3', TRIGGERING_ACTOR: APP, OWNER }, 1],
  ['App re-runs the owner\'s manual run', { EVENT_NAME: 'workflow_dispatch', RUN_ATTEMPT: '2', TRIGGERING_ACTOR: APP, OWNER }, 1],
  ['event this workflow does not have', { EVENT_NAME: 'repository_dispatch', RUN_ATTEMPT: '1', TRIGGERING_ACTOR: APP, OWNER }, 1],
  ['event name unavailable', { EVENT_NAME: '', RUN_ATTEMPT: '1', TRIGGERING_ACTOR: APP, OWNER }, 1],
  ['attempt unavailable', { EVENT_NAME: 'workflow_run', RUN_ATTEMPT: '', TRIGGERING_ACTOR: APP, OWNER }, 1],
  ['owner identity unavailable', { EVENT_NAME: 'workflow_run', RUN_ATTEMPT: '1', TRIGGERING_ACTOR: '', OWNER: '' }, 1],
]

test('continuation guard (dependency orchestrator): manual starts and re-runs are the owner\'s, first-attempt continuations pass', () => {
  const file = 'dependency-orchestrator.yml'
  const script = guardScript(file, CONTINUATION_STEP)
  for (const [name, env, status] of CONTINUATION_CASES) assert.equal(runGuard(script, env), status, name)
  // The contract compares every job's step with one text; this proves that text is the one executed above, in all four jobs.
  assert.equal(ALL_WORKFLOWS[file].split(`      - name: ${CONTINUATION_STEP}\n`).length - 1, 4)
  assert.equal(splitJobs(ALL_WORKFLOWS[file]).length, 4)
})

test('continuation guard: every event the dependency orchestrator reacts to is either owner-started or listed as a continuation', () => {
  const on = /^on:\n([\s\S]*?)\npermissions:/m.exec(codeOf(ALL_WORKFLOWS['dependency-orchestrator.yml']))[1]
  assert.deepEqual([...on.matchAll(/^ {2}([a-z_]+):/gm)].map((m) => m[1]).sort(), ['schedule', 'workflow_dispatch', 'workflow_run'])
})

for (const [name, from, to, env] of [
  ['attempt limit removed', 'if [ "$RUN_ATTEMPT" = 1 ]; then exit 0; fi', 'exit 0', { EVENT_NAME: 'workflow_run', RUN_ATTEMPT: '2', TRIGGERING_ACTOR: APP, OWNER }],
  ['manual start listed as a continuation', 'workflow_run|schedule)', 'workflow_run|schedule|workflow_dispatch)', { EVENT_NAME: 'workflow_dispatch', RUN_ATTEMPT: '1', TRIGGERING_ACTOR: APP, OWNER }],
  ['owner presence check removed', 'test -n "$OWNER"\n', '', { EVENT_NAME: 'workflow_dispatch', RUN_ATTEMPT: '1', TRIGGERING_ACTOR: '', OWNER: '' }],
]) {
  test(`behavioral mutation is detected (continuation guard): ${name}`, () => {
    const script = guardScript('dependency-orchestrator.yml', CONTINUATION_STEP)
    assert.equal(runGuard(script, env), 1, 'the real guard refuses')
    assert.ok(script.includes(from), 'mutation anchor present')
    assert.equal(runGuard(script.replace(from, () => to), env), 0, 'the mutant admits it, so the case above is load-bearing')
  })
}

test('manual-dispatch guard (first job): an App-initiated manual production dispatch is refused', () => {
  for (const file of ['production-release.yml', 'production-rollback.yml']) {
    const script = guardScript(file, 'Require the repository owner for a manual production dispatch')
    assert.equal(runGuard(script, { ACTOR: OWNER, TRIGGERING_ACTOR: OWNER, OWNER }), 0, file)
    assert.equal(runGuard(script, { ACTOR: APP, TRIGGERING_ACTOR: APP, OWNER }), 1, `${file}: App`)
    assert.equal(runGuard(script, { ACTOR: OWNER, TRIGGERING_ACTOR: APP, OWNER }), 1, `${file}: App re-run`)
    assert.equal(runGuard(script, { ACTOR: '', TRIGGERING_ACTOR: '', OWNER: '' }), 1, `${file}: no owner`)
  }
})

for (const [name, from, to, env] of [
  ['run-attempt limit removed', ' && [ "$RUN_ATTEMPT" = 1 ]; then exit 0; fi', '; then exit 0; fi', { TRIGGERING_ACTOR: APP, OWNER, AUTOMATED: 'true', RUN_ATTEMPT: '2' }],
  ['automated-mode check removed', '[ "$AUTOMATED" = true ] && ', '', { TRIGGERING_ACTOR: APP, OWNER, AUTOMATED: 'false', RUN_ATTEMPT: '1' }],
  ['owner presence check removed', 'test -n "$OWNER"\n', '', { TRIGGERING_ACTOR: '', OWNER: '', AUTOMATED: 'false', RUN_ATTEMPT: '1' }],
]) {
  test(`behavioral mutation is detected (initiator guard): ${name}`, () => {
    const script = guardScript('production-release.yml', 'Require an authorized initiator for this attempt')
    assert.equal(runGuard(script, env), 1, 'the real guard refuses')
    assert.ok(script.includes(from), 'mutation anchor present')
    assert.equal(runGuard(script.replace(from, to), env), 0, 'the mutant admits it, so the case above is load-bearing')
  })
}
