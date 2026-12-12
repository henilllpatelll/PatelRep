import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

const workflow = readFileSync('.github/workflows/staging-candidate.yml', 'utf8')
const productionRelease = readFileSync('.github/workflows/production-release.yml', 'utf8')
const productionRollback = readFileSync('.github/workflows/production-rollback.yml', 'utf8')
const webDockerfile = readFileSync('apps/web/Dockerfile', 'utf8')

test('uses a trusted CI completion trigger and never pull_request_target', () => {
  assert.match(workflow, /workflow_run:/)
  assert.match(workflow, /workflows:\s*\[CI\]/)
  assert.doesNotMatch(workflow, /pull_request_target/)
  assert.doesNotMatch(workflow, /^\s*pull_request:/m, 'staging secrets never run from a PR-supplied workflow definition')
  assert.match(workflow, /head\.repo\.full_name !== context\.repo\.owner \+ '\/' \+ context\.repo\.repo/)
})

test('gate lookups paginate check runs (commits can carry more than 100)', () => {
  for (const source of [workflow, productionRelease]) {
    assert.doesNotMatch(source, /checks\.listForRef\(/)
    assert.match(source, /github\.paginate\(github\.rest\.checks\.listForRef/)
  }
})

test('serializes candidates and deploys one exact SHA through both services', () => {
  assert.match(workflow, /group: staging-release-candidate/)
  assert.match(workflow, /cancel-in-progress: false/)
  assert.match(workflow, /name: 'Staging Gate'/)
  assert.match(workflow, /CANDIDATE_SHA/)
  assert.match(workflow, /git checkout --detach "\$\{\{ needs\.resolve-candidate\.outputs\.sha \}\}"/)
})

test('injects only public candidate identity into the exact staging build artifacts', () => {
  assert.match(workflow, /core\/release_identity\.json/)
  assert.match(workflow, /release-identity\.json/)
  const wrapper = readFileSync('scripts/staging-railway-deploy.mjs', 'utf8')
  assert.ok(
    wrapper.includes("['up', path, '--ci', '--no-gitignore', '--path-as-root', '--project', projectId, '--environment', 'staging', '--service', serviceId]"),
    'uploads must target the explicit staging project, environment, and service',
  )
  assert.ok(wrapper.includes("'@railway/cli@4.30.0'"))
  // Both uploads go through trusted main's recovery wrapper; the candidate's apps/api and apps/web are only its upload source.
  assert.equal((workflow.match(/node scripts\/staging-railway-deploy\.mjs "\$CANDIDATE_UPLOAD_DIR"/g) ?? []).length, 2, 'API and web uploads go through the recovery wrapper')
  assert.ok(workflow.includes('CANDIDATE_UPLOAD_DIR: ${{ github.workspace }}/candidate/apps/api'), 'API upload source is the candidate API tree')
  assert.ok(workflow.includes('CANDIDATE_UPLOAD_DIR: ${{ github.workspace }}/candidate/apps/web'), 'web upload source is the candidate web tree')
  assert.doesNotMatch(workflow, /railway\/cli@4\.30\.0 up /, 'no deploy bypasses the wrapper')
  assert.equal((workflow.match(/TARGET_SERVICE_ID: \$\{\{ vars\.STAGING_RAILWAY_(API|WEB)_SERVICE_ID \}\}/g) ?? []).length, 2)
  assert.doesNotMatch(workflow, /railway\/cli@4\.30\.0 link /, 'a Project Token cannot run `railway link`; every command is explicitly targeted')
  assert.doesNotMatch(workflow, /variables set RELEASE_SHA/)
  assert.doesNotMatch(workflow, /variables set NEXT_PUBLIC_RELEASE_SHA/)
})

test('Railway variables set is not passed --project (unsupported by CLI 4.30.0; the token scopes the project)', () => {
  for (const wf of [productionRelease, productionRollback]) {
    const calls = wf.match(/railway\/cli@4\.30\.0 variables set[\s\S]*?--service "[^"]+"/g) ?? []
    assert.equal(calls.length, 2, 'expected API and web variables set calls')
    for (const call of calls) {
      assert.doesNotMatch(call, /--project/)
      assert.match(call, /--environment production --service/)
    }
  }
})

test('uses one self-contained Web build context in staging, production, and rollback', () => {
  assert.match(webDockerfile, /^COPY package\.json \.\/\s*$/m)
  assert.match(webDockerfile, /^COPY \. \.\/\s*$/m)
  assert.doesNotMatch(webDockerfile, /^COPY apps\/web\//m)

  assert.match(workflow, /CANDIDATE_UPLOAD_DIR: \$\{\{ github\.workspace \}\}\/candidate\/apps\/web/)
  assert.match(readFileSync('scripts/staging-railway-deploy.mjs', 'utf8'), /'--ci', '--no-gitignore', '--path-as-root'/)
  assert.match(productionRelease, /up --ci --project "\$PRODUCTION_RAILWAY_PROJECT_ID"/)
  assert.match(productionRollback, /up --ci --project "\$PRODUCTION_RAILWAY_PROJECT_ID"/)
})

// Phase 0.2 Phase E (PR-A): the preflight no longer pipes the drift CLI through grep; trusted main's boundary script fails the step
// itself (non-zero exit on any refusal, including unknown production rows), so there is no exit status to lose in a pipe.
test('keeps the production migration preflight fail-closed', () => {
  const preflight = productionRelease.slice(
    productionRelease.indexOf('  production-db-preflight:'),
    productionRelease.indexOf('  production-db-migrate:'),
  )
  assert.match(preflight, /run: node scripts\/production-migration-boundary\.mjs preflight\n/)
  assert.doesNotMatch(preflight, /\|\s*tee|set \+e|\|\| true|continue-on-error/)
  const boundary = readFileSync('scripts/production-migration-boundary.mjs', 'utf8')
  assert.match(boundary, /production has migrations the candidate does not contain/)
  assert.match(boundary, /process\.exitCode = 1/)
})

test('uses the staging Environment Project Token and refuses every production Railway target', () => {
  const apiDeploy = workflow.slice(workflow.indexOf('  deploy-api:'), workflow.indexOf('  deploy-web:'))
  const webDeploy = workflow.slice(workflow.indexOf('  deploy-web:'), workflow.indexOf('  verify-staging:'))

  for (const deploy of [apiDeploy, webDeploy]) {
    assert.match(deploy, /RAILWAY_TOKEN: \$\{\{ secrets\.STAGING_RAILWAY_PROJECT_TOKEN \}\}/)
    assert.doesNotMatch(deploy, /RAILWAY_API_TOKEN/)
    assert.doesNotMatch(deploy, /secrets\.PRODUCTION_/)
    assert.match(deploy, /test "\$STAGING_RAILWAY_ENVIRONMENT" = staging/)
    assert.match(deploy, /test -n "\$STAGING_RAILWAY_PROJECT_ID"/)
    assert.match(deploy, /if \[ -n "\$PRODUCTION_RAILWAY_PROJECT_ID" \]; then/)
    assert.match(deploy, /test "\$STAGING_RAILWAY_PROJECT_ID" != "\$PRODUCTION_RAILWAY_PROJECT_ID"/)
  }

  assert.match(apiDeploy, /test -n "\$STAGING_RAILWAY_API_SERVICE_ID"/)
  assert.match(apiDeploy, /test -n "\$PRODUCTION_RAILWAY_API_SERVICE_ID"/)
  assert.match(apiDeploy, /test "\$STAGING_RAILWAY_API_SERVICE_ID" != "\$PRODUCTION_RAILWAY_API_SERVICE_ID"/)
  assert.match(webDeploy, /test -n "\$STAGING_RAILWAY_WEB_SERVICE_ID"/)
  assert.match(webDeploy, /test -n "\$PRODUCTION_RAILWAY_WEB_SERVICE_ID"/)
  assert.match(webDeploy, /test "\$STAGING_RAILWAY_WEB_SERVICE_ID" != "\$PRODUCTION_RAILWAY_WEB_SERVICE_ID"/)
})

test('collects API runtime diagnostics only after a protected staging readiness failure', () => {
  const apiDeploy = workflow.slice(workflow.indexOf('  deploy-api:'), workflow.indexOf('  deploy-web:'))
  const diagnostics = apiDeploy.slice(
    apiDeploy.indexOf('- name: Collect staging API runtime diagnostics'),
    apiDeploy.indexOf('- name: Restore checked-in API release identity'),
  )

  assert.match(diagnostics, /- name: Collect staging API runtime diagnostics\s+if: failure\(\)/)
  assert.match(diagnostics, /railway\/cli@4\.30\.0 logs --latest --lines 100 --filter "@level:error" --environment staging --service "\$STAGING_RAILWAY_API_SERVICE_ID"/)
  assert.doesNotMatch(diagnostics, /railway\/cli@4\.30\.0 link /)
  assert.match(diagnostics, /RAILWAY_TOKEN: \$\{\{ secrets\.STAGING_RAILWAY_PROJECT_TOKEN \}\}/)
  assert.doesNotMatch(diagnostics, /RAILWAY_API_TOKEN/)
})

test('migrates persistent staging forward only, guarded, and proves API/web identity before staging smoke', () => {
  const guard = workflow.indexOf('node scripts/staging-target-guard.mjs')
  const plan = workflow.indexOf('node scripts/staging-migration-apply-workspace.mjs plan')
  const push = workflow.indexOf('node scripts/staging-migration-apply-workspace.mjs apply')
  const postgresClient = workflow.indexOf('apt-get install --yes postgresql-client')
  const driftCheck = workflow.indexOf('node scripts/check-db-drift.mjs --environment staging')
  const fixtureAccess = workflow.indexOf('Grant staging fixture service access')
  const fixtureSeed = workflow.indexOf('node apps/web/e2e/fixtures/seed-staging-tenant.mjs') // trusted copy; see staging-trusted-execution.test.mjs
  assert.ok(guard >= 0 && plan > guard, 'target guard must execute before the read-only plan')
  assert.ok(postgresClient >= 0 && postgresClient < plan, 'psql must be installed before the plan reads migration history')
  assert.ok(push > plan && push < driftCheck, 'forward push happens only after the plan and before the clean-drift proof')
  assert.match(workflow, /if: steps\.plan\.outputs\.has_pending == 'true'/)
  assert.doesNotMatch(workflow, /supabase db push|--include-all/, 'the workflow never pushes the full repository directory; only the verified workspace script does')
  assert.match(workflow, /node scripts\/staging-migration-apply-workspace\.mjs verify-applied/)
  assert.ok(fixtureAccess > driftCheck && fixtureAccess < fixtureSeed, 'fixture service access must be established only after clean drift verification and before seeding')
  assert.match(workflow, /grant all privileges on all tables in schema public to service_role/i)
  assert.match(workflow, /grant all privileges on all tables in schema public to service_role;[^"]*notify pgrst, 'reload schema'/i, 'PostgREST must reload its schema cache after the migrations and grants, before the API serves the smoke')
  assert.match(workflow, /grant all privileges on all tables in schema public to service_role;[^"]*perform public\.agent_audit_privileges_enforce\(\);[^"]*notify pgrst, 'reload schema'/i, 'the blanket grant must be followed, in the same --command transaction, by the agent audit least-privilege re-assertion (#230)')
  assert.match(workflow, /npm run check:staging-health/)
  assert.match(workflow, /npm run test:e2e:staging/)
  assert.match(workflow, /npm run check:deployment-drift/)
})

test('never resets, wipes or replays-from-scratch the persistent staging database', () => {
  assert.doesNotMatch(workflow, /remote-migration-apply/)
  assert.doesNotMatch(workflow, /\bdb\s+reset\b/)
  assert.doesNotMatch(workflow, /migration\s+repair|TRUNCATE|DROP\s+(SCHEMA|DATABASE)/i)
  assert.doesNotMatch(workflow, /Rebuild isolated staging database/)
})

test('web service root directory carries its own Dockerfile Railway config', () => {
  // Production deploys upload the repo root and Railway applies the service Root Directory
  // (apps/web). Config-as-code is read from that directory, so without apps/web/railway.toml
  // Railway falls back to Railpack instead of apps/web/Dockerfile and the deploy fails.
  const config = readFileSync('apps/web/railway.toml', 'utf8')
  assert.match(config, /builder\s*=\s*"DOCKERFILE"/)
  assert.match(config, /dockerfilePath\s*=\s*"Dockerfile"/)
  assert.match(config, /healthcheckPath\s*=\s*"\/login"/)
})

test('staging uses Project Tokens only; the workflow-wide credential split is intact', () => {
  assert.doesNotMatch(workflow, /RAILWAY_API_TOKEN|STAGING_RAILWAY_API_TOKEN|secrets\.PRODUCTION_/)
  assert.equal((workflow.match(/RAILWAY_TOKEN: \$\{\{ secrets\.STAGING_RAILWAY_PROJECT_TOKEN \}\}/g) ?? []).length, 3, 'API deploy, web deploy, and diagnostics')
  assert.equal((workflow.match(/^\s*RAILWAY_TOKEN:/gm) ?? []).length, 3, 'RAILWAY_TOKEN is set only on the three staging Railway steps')
  // Production Release and Rollback use the production-scoped project token only.
  assert.match(productionRelease, /RAILWAY_TOKEN: \$\{\{ secrets\.PRODUCTION_RAILWAY_TOKEN \}\}/)
  assert.doesNotMatch(productionRelease, /RAILWAY_API_TOKEN/)
  assert.match(productionRollback, /RAILWAY_TOKEN: \$\{\{ secrets\.PRODUCTION_RAILWAY_TOKEN \}\}/)
  assert.doesNotMatch(productionRollback, /RAILWAY_API_TOKEN/)
  for (const wf of [productionRelease, productionRollback]) {
    assert.doesNotMatch(wf, /STAGING_RAILWAY/)
  }
})

test('Railway deploy recovery is narrow: no ignored exit codes, no re-upload, wrapper owns the only CLI up call', () => {
  const wrapper = readFileSync('scripts/staging-railway-deploy.mjs', 'utf8')
  for (const step of ['Deploy API from exact checkout', 'Deploy web from exact checkout']) {
    const body = workflow.slice(workflow.indexOf(`- name: ${step}`), workflow.indexOf(`- name: ${step}`) + 600)
    assert.match(body, /working-directory: \.trusted-control-plane\n\s+run: \|\s+node scripts\/staging-railway-deploy\.mjs "\$CANDIDATE_UPLOAD_DIR"\s/)
    assert.doesNotMatch(body, /continue-on-error|\|\| true|set \+e/)
  }
  assert.doesNotMatch(workflow, /continue-on-error/)
  assert.equal((wrapper.match(/\['up'/g) ?? []).length, 1, 'exactly one upload call; recovery never re-uploads')
  assert.doesNotMatch(wrapper, /redeploy|deployment', 'up'|--detach/)
  assert.match(wrapper, /Failed to stream build logs: Failed to retrieve build log/)
  assert.match(workflow, /Require API health, readiness, staging database, and exact SHA/, 'recovered API deploys still pass the exact-SHA health gate')
  assert.match(workflow, /Verify deployed web\/API\/database release identity/, 'recovered web deploys still pass the release-identity check')
})

// ── R-25 (Developer Harness V3 D3.6 integration): exact-head dispatch and exact-source CI selection ─────────────────────────────────────────────────────
// The resolve-candidate github-script is EXECUTED here (its exact text, extracted from the workflow) against fixture GitHub/core/context objects that record every call.
// This verifies the new behaviour BEFORE merge; the trusted definition only runs on GitHub from main after merge (post-merge verification is recorded separately).
const AsyncFunction = (async () => {}).constructor
function resolveScript() {
  const lines = workflow.replace(/\r\n?/g, '\n').split('\n')
  const at = lines.indexOf('      - id: candidate'); assert.ok(at > 0, 'resolve-candidate step present')
  const start = lines.indexOf('          script: |', at); assert.ok(start > at, 'script block present')
  const body = []
  for (let k = start + 1; k < lines.length; k += 1) { const l = lines[k]; if (l.trim() === '') { body.push(''); continue } if (!l.startsWith('            ')) break; body.push(l.slice(12)) }
  return body.join('\n')
}
const REPO = { owner: 'henilllpatelll', repo: 'PatelRep' }; const FULL = 'henilllpatelll/PatelRep'
const HEAD = 'a'.repeat(40); const NEWER = 'b'.repeat(40); const SUITE = 9001
const prFixture = (sha = HEAD, over = {}) => ({ number: 42, state: 'open', body: '', base: { ref: 'main' }, head: { sha, ref: 'feat/x', repo: { full_name: FULL } }, ...over })
const ciRun = (over = {}) => ({ id: 500, run_number: 10, path: '.github/workflows/ci.yml', head_sha: HEAD, head_repository: { full_name: FULL }, status: 'completed', conclusion: 'success', check_suite_id: SUITE, pull_requests: [{ number: 42 }], ...over })
const gate = (over = {}) => ({ id: 700, name: 'CI Gate', app: { slug: 'github-actions' }, check_suite: { id: SUITE }, head_sha: HEAD, status: 'completed', conclusion: 'success', ...over })
async function resolve({ event = 'workflow_dispatch', inputs = { pr_number: '42' }, workflowRun = ciRun(), prs = [prFixture(), prFixture()], runs = [ciRun()], checks = [gate()] } = {}) {
  const calls = []; const outputs = {}; let pullIdx = 0
  const listWorkflowRuns = async (p) => { calls.push(['listWorkflowRuns', p]); return { data: { workflow_runs: runs } } }
  const listForRef = async (p) => { calls.push(['listForRef', p]); return { data: { check_runs: checks } } }
  const github = {
    paginate: async (method, p) => { if (method === listWorkflowRuns) { await method(p); return runs } if (method === listForRef) { await method(p); return checks } throw new Error('unexpected paginate target') },
    rest: {
      pulls: { get: async (p) => { calls.push(['pulls.get', p]); const pr = prs[Math.min(pullIdx, prs.length - 1)]; pullIdx += 1; return { data: pr } } },
      actions: { listWorkflowRuns, listWorkflowRunsForRepo: async (p) => { calls.push(['listWorkflowRunsForRepo', p]); return { data: { workflow_runs: runs } } } },
      checks: { listForRef, create: async (p) => { calls.push(['checks.create', p]); return { data: { id: 1 } } }, update: async (p) => { calls.push(['checks.update', p]); return { data: { id: p.check_run_id } } } },
    },
  }
  const context = { eventName: event, repo: REPO, runId: 1, payload: event === 'workflow_run' ? { workflow_run: workflowRun } : { inputs } }
  const core = { setOutput: (k, v) => { outputs[k] = v }, notice: (m) => calls.push(['notice', m]) }
  await new AsyncFunction('github', 'context', 'core', resolveScript())(github, context, core)
  return { outputs, calls, mutations: calls.filter(([n]) => n === 'checks.create' || n === 'checks.update') }
}

test('R-25: workflow_dispatch has an OPTIONAL head_sha input; pr_number stays required; trigger, permissions and staging concurrency are unchanged', () => {
  const on = workflow.slice(workflow.indexOf('  workflow_dispatch:'), workflow.indexOf('concurrency:'))
  assert.match(on, /\n {6}pr_number:\n {8}description: [^\n]+\n {8}required: true\n {8}type: string\n/)
  assert.match(on, /\n {6}head_sha:\n {8}description: >-\n(?: {10}[^\n]+\n)+ {8}required: false\n {8}type: string\n/)
  // Least privilege (control-plane change): a read-only workflow default; each job declares its own scopes (pinned below).
  assert.match(workflow, /^permissions:\n {2}contents: read\n\n/m, 'workflow default is read-only')
  assert.match(workflow, /concurrency:\n(?: {2}#[^\n]*\n)* {2}group: staging-release-candidate\n {2}cancel-in-progress: false\n/)
})

test('R-25: a dispatch naming the EXACT current PR head resolves that head (and only that head)', async () => {
  const r = await resolve({ inputs: { pr_number: '42', head_sha: HEAD } })
  assert.equal(r.outputs.eligible, 'true'); assert.equal(r.outputs.sha, HEAD); assert.equal(r.outputs.ci_run_id, '500')
  assert.deepEqual(r.mutations.map(([, p]) => p.head_sha), [HEAD], 'the Staging Gate check is created for the requested head')
  const lw = r.calls.find(([n]) => n === 'listWorkflowRuns'); assert.equal(lw[1].workflow_id, 'ci.yml'); assert.equal(lw[1].head_sha, HEAD)
  assert.ok(!r.calls.some(([n]) => n === 'listWorkflowRunsForRepo'), 'never a repository-wide, name-matched run search')
})

test('R-25: a dispatch whose head_sha differs from the PR head is refused BEFORE any check or staging mutation; a newer head is never substituted', async () => {
  const r = await resolve({ inputs: { pr_number: '42', head_sha: HEAD }, prs: [prFixture(NEWER)] })
  assert.equal(r.outputs.eligible, 'false'); assert.equal(r.outputs.sha, undefined, 'no candidate sha is emitted'); assert.deepEqual(r.mutations, [])
  assert.ok(!r.calls.some(([n]) => n === 'listWorkflowRuns' || n === 'listForRef'), 'refused at the first PR read')
  assert.ok(r.calls.some(([n, m]) => n === 'notice' && m.includes(NEWER) && m.includes(HEAD)), 'the refusal names both heads')
})

test('R-25: a malformed head_sha is refused before ANY GitHub call', async () => {
  for (const bad of ['abc', HEAD.slice(0, 7), HEAD.toUpperCase(), `${HEAD}0`, ` ${HEAD}`, `${HEAD.slice(0, 39)}g`, 'refs/heads/main', '--help']) {
    const r = await resolve({ inputs: { pr_number: '42', head_sha: bad } })
    assert.equal(r.outputs.eligible, 'false', bad); assert.deepEqual(r.calls.filter(([n]) => n !== 'notice'), [], `${bad}: no API call at all`)
  }
})

test('R-25: the PR head moving DURING resolution is refused at the existing trusted re-check (no Staging Gate, no staging work)', async () => {
  const r = await resolve({ inputs: { pr_number: '42', head_sha: HEAD }, prs: [prFixture(HEAD), prFixture(NEWER)] })
  assert.equal(r.outputs.eligible, 'false'); assert.deepEqual(r.mutations, []); assert.equal(r.calls.filter(([n]) => n === 'pulls.get').length, 2, 'the fresh re-read happened')
  const legacy = await resolve({ inputs: { pr_number: '42' }, prs: [prFixture(HEAD), prFixture(NEWER)] }); assert.equal(legacy.outputs.eligible, 'false', 'the same re-check protects legacy callers')
})

test('R-25: existing manual callers WITHOUT head_sha keep their behaviour (current PR head)', async () => {
  for (const inputs of [{ pr_number: '42' }, { pr_number: '42', head_sha: '' }, { pr_number: '42', required_flags: 'flag_a' }]) {
    const r = await resolve({ inputs }); assert.equal(r.outputs.eligible, 'true', JSON.stringify(inputs)); assert.equal(r.outputs.sha, HEAD)
  }
  assert.equal((await resolve({ inputs: { pr_number: '42', required_flags: 'flag_a,flag_b' } })).outputs.flags_csv, 'flag_a,flag_b', 'required_flags still wins')
  for (const n of ['0', '-1', 'x', '']) assert.equal((await resolve({ inputs: { pr_number: n } })).outputs.eligible, 'false', `pr_number ${n}`)
})

test('R-25: workflow_run behaviour is unchanged for the real CI workflow, and now refuses a run that is not the repository CI workflow for that head', async () => {
  const ok = await resolve({ event: 'workflow_run' }); assert.equal(ok.outputs.eligible, 'true'); assert.equal(ok.outputs.sha, HEAD); assert.equal(ok.outputs.ci_run_id, '500')
  assert.ok(!ok.calls.some(([n]) => n === 'listWorkflowRuns'), 'workflow_run takes its run from the event, as before')
  for (const [why, workflowRun] of [['failed run', ciRun({ conclusion: 'failure' })], ['no PR', ciRun({ pull_requests: [] })], ['another workflow named CI', ciRun({ path: '.github/workflows/fake-ci.yml' })], ['fork head', ciRun({ head_repository: { full_name: 'evil/PatelRep' } })]]) {
    const r = await resolve({ event: 'workflow_run', workflowRun }); assert.equal(r.outputs.eligible, 'false', why); assert.deepEqual(r.mutations, [], why)
  }
})

test('R-25: CI selection is exact-source — the LATEST ci.yml run for the head must have succeeded; an older success never masks a newer failure', async () => {
  const older = ciRun({ id: 400, run_number: 9 }); const newerFail = ciRun({ id: 501, run_number: 11, conclusion: 'failure' }); const newerPending = ciRun({ id: 502, run_number: 12, status: 'in_progress', conclusion: null })
  assert.equal((await resolve({ runs: [older, newerFail] })).outputs.eligible, 'false', 'newer failure wins')
  assert.equal((await resolve({ runs: [newerFail, older] })).outputs.eligible, 'false', 'order of the listing does not matter')
  assert.equal((await resolve({ runs: [older, newerPending] })).outputs.eligible, 'false', 'a newer run still running is not a success yet')
  assert.equal((await resolve({ runs: [ciRun({ path: '.github/workflows/other.yml', run_number: 99 }), older], checks: [gate({ check_suite: { id: SUITE } })] })).outputs.ci_run_id, '400', 'a run of any other workflow file is ignored')
  assert.equal((await resolve({ runs: [ciRun({ head_repository: { full_name: 'evil/PatelRep' } })] })).outputs.eligible, 'false', 'a fork run never counts')
  // review M2: a run path carrying an '@<ref>' suffix is still the ci.yml workflow (both paths); another file with a suffix is still refused
  assert.equal((await resolve({ runs: [ciRun({ path: '.github/workflows/ci.yml@refs/pull/42/merge' })] })).outputs.eligible, 'true')
  assert.equal((await resolve({ event: 'workflow_run', workflowRun: ciRun({ path: '.github/workflows/ci.yml@refs/heads/feat/x' }) })).outputs.eligible, 'true')
  assert.equal((await resolve({ event: 'workflow_run', workflowRun: ciRun({ path: '.github/workflows/fake.yml@refs/heads/x' }) })).outputs.eligible, 'false')
  assert.equal((await resolve({ event: 'workflow_run', workflowRun: ciRun({ path: undefined }) })).outputs.eligible, 'false', 'no path = not the CI workflow')
  assert.equal((await resolve({ runs: [] })).outputs.eligible, 'false')
})

test('R-25: CI Gate is bound to the selected CI run — the github-actions check in THAT check suite, newest attempt; another app, another suite or another head never counts', async () => {
  const bad = { 'another app': [gate({ app: { slug: 'spoofer' } })], 'another suite': [gate({ check_suite: { id: 1 } })], 'another head': [gate({ head_sha: NEWER })], 'still running': [gate({ status: 'in_progress', conclusion: null })], 'failed': [gate({ conclusion: 'failure' })],
    'newest attempt failed': [gate({ id: 700 }), gate({ id: 701, conclusion: 'failure' })], 'only a foreign success': [gate({ conclusion: 'failure' }), gate({ id: 900, app: { slug: 'spoofer' } })] }
  for (const [why, checks] of Object.entries(bad)) { const r = await resolve({ checks }); assert.equal(r.outputs.eligible, 'false', why); assert.deepEqual(r.mutations, [], why) }
  assert.equal((await resolve({ checks: [gate({ id: 700, conclusion: 'failure' }), gate({ id: 701 })] })).outputs.eligible, 'true', 're-run attempt 2 succeeded (same suite, newer check)')
  const listed = (await resolve()).calls.find(([n]) => n === 'listForRef'); assert.equal(listed[1].filter, 'all', 'every attempt is listed, then the newest is chosen')
})

test('R-25: no staging job can mutate anything unless the candidate resolved eligible', () => {
  const jobs = [...workflow.matchAll(/^ {2}([a-z][a-z-]+):\n/gm)].map((m) => m[1]); assert.deepEqual(jobs, ['resolve-candidate', 'trusted-secret-scan', 'trusted-provenance', 'prepare-staging-database', 'deploy-api', 'deploy-web', 'verify-staging', 'finalize-staging-gate'])
  const block = (j) => { const i = workflow.indexOf(`\n  ${j}:\n`); const n = jobs[jobs.indexOf(j) + 1]; return workflow.slice(i, n ? workflow.indexOf(`\n  ${n}:\n`) : undefined) }
  assert.match(block('trusted-secret-scan'), /\n {4}needs: resolve-candidate\n {4}if: needs\.resolve-candidate\.outputs\.eligible == 'true'\n/)
  assert.match(block('trusted-provenance'), /\n {4}needs: resolve-candidate\n {4}if: needs\.resolve-candidate\.outputs\.eligible == 'true'\n/)
  assert.match(block('prepare-staging-database'), /\n {4}needs: \[resolve-candidate, trusted-secret-scan, trusted-provenance\]\n {4}if: needs\.resolve-candidate\.outputs\.eligible == 'true'\n/)
  for (const j of ['deploy-api', 'deploy-web', 'verify-staging']) { assert.match(block(j), /\n {4}needs: \[resolve-candidate, [a-z-, ]+\]\n/, j); assert.doesNotMatch(block(j), /\n {4}if: [^\n]*always\(\)/, `${j} has no job-level always(): it is skipped when what it needs was skipped`) }
  assert.match(block('deploy-api'), /needs: \[resolve-candidate, prepare-staging-database\]/); assert.match(block('verify-staging'), /prepare-staging-database/)
  assert.match(block('finalize-staging-gate'), /\n {4}if: always\(\) && needs\.resolve-candidate\.outputs\.eligible == 'true'\n/, 'the gate report runs only for an eligible candidate')
})

test('staging API identity check retries inside the polling loop instead of aborting under bash -e', () => {
  const start = workflow.indexOf('- name: Require API health, readiness, staging database, and exact SHA')
  const step = workflow.slice(start, workflow.indexOf('env:', start))
  assert.match(step, /if node -e '[^\n]*r\.release_sha!==process\.env\.CANDIDATE_SHA\) process\.exit\(1\)'; then\s+exit 0\s+fi/)
  assert.doesNotMatch(step, /^\s*node -e /m, 'a bare node check under bash -e aborts on the first stale-container response')
  assert.match(step, /sleep 10/)
})

// ── Least privilege and separated execution ─────────────────────────────────────────────────────────────────────────────────────
// Candidate execution, trusted orchestration and trusted evidence publication never share a job. On a GitHub-hosted runner the JOB is
// the isolation boundary (any step can read the job's token and every secret the job receives; GitHub scrubs only secrets the
// WORKFLOW does not reference), so these rules are about jobs and environments, not steps. Each rule is proven by an in-memory
// mutation of the real workflow below; the behaviour of the trusted steps is executed in staging-trusted-execution.test.mjs.
const APPROVED_PERMISSIONS = { 'resolve-candidate': 'actions: read|checks: write|pull-requests: read', 'trusted-secret-scan': 'contents: read', 'trusted-provenance': 'contents: read', 'prepare-staging-database': 'contents: read', 'deploy-api': 'contents: read',
  'deploy-web': 'contents: read', 'verify-staging': 'contents: read', 'finalize-staging-gate': 'checks: write|contents: read|pull-requests: write' }
/** Fixed-form provenance outputs (beyond authorization and register_changes) the publication job revalidates before it publishes success. */
const PROVENANCE_EVIDENCE = ['result', 'register_pull_requests', 'authorized_head', 'authorization_window', 'authorization_digest', 'candidate', 'candidate_pr', 'trusted_commit']
const CANDIDATE_REF = 'ref: ${{ needs.resolve-candidate.outputs.sha }}'
const TRUSTED_DIR = (wd) => !String(wd).split('/').includes('..') && (wd === '.trusted-control-plane' || String(wd).startsWith('.trusted-control-plane/'))
const FINALIZE_WIRING = { CHECK_ID: '${{ needs.resolve-candidate.outputs.check_id }}', PR_NUMBER: '${{ needs.resolve-candidate.outputs.pr_number }}', SHA: '${{ needs.resolve-candidate.outputs.sha }}',
  SHORT_SHA: '${{ needs.resolve-candidate.outputs.short_sha }}', SECRET_SCAN: '${{ needs.trusted-secret-scan.result }}', PROVENANCE: '${{ needs.trusted-provenance.result }}',
  PROVENANCE_AUTHORIZATION: '${{ needs.trusted-provenance.outputs.authorization }}', PROVENANCE_REGISTER_CHANGES: '${{ needs.trusted-provenance.outputs.register_changes }}',
  ...Object.fromEntries(PROVENANCE_EVIDENCE.map((o) => [`PROVENANCE_${o.toUpperCase()}`, `\${{ needs.trusted-provenance.outputs.${o} }}`])), DATABASE: '${{ needs.prepare-staging-database.result }}', API: '${{ needs.deploy-api.result }}', WEB: '${{ needs.deploy-web.result }}',
  VERIFY: '${{ needs.verify-staging.result }}', STAGING_WEB_URL: '${{ needs.deploy-web.outputs.web_url }}' }
const jobsIn = (text) => { const body = text.slice(text.indexOf('\njobs:\n') + 7); const heads = [...body.matchAll(/^ {2}([a-z0-9-]+):\n/gm)]; return Object.fromEntries(heads.map((m, i) => [m[1], body.slice(m.index, heads[i + 1]?.index ?? body.length)])) }
const permissionsOf = (block) => { const m = /^ {4}permissions:[ \t]*(.*)\n((?: {6}.+\n)*)/m.exec(block); return m ? (m[1].trim() || m[2].trim().split('\n').map((l) => l.trim()).sort().join('|')) : null }
const environmentOf = (block) => /^ {4}environment:[ \t]*(\S+)[ \t]*$/m.exec(block)?.[1] ?? /^ {4}environment:\n {6}name: (\S+)$/m.exec(block)?.[1] ?? null
const mapUnder = (lines, key) => { const out = {}; const at = lines.findIndex((l) => l === `        ${key}:`); if (at < 0) return out
  for (const l of lines.slice(at + 1)) { if (/^ {10}#/.test(l) || /^ {11,}\S/.test(l)) continue; const m = /^ {10}([A-Za-z0-9_-]+):[ \t]*(.*)$/.exec(l); if (!m) break; out[m[1]] = m[2].trim().replace(/^'(.*)'$/, '$1') } return out }
function stepsIn(block) {
  return block.split(/\n {6}- /).slice(1).map((text) => {
    const lines = text.split('\n'); const keys = {}
    lines.forEach((l, i) => { const m = (i === 0 ? /^([a-z-]+):[ \t]*(.*)$/ : /^ {8}([a-z-]+):[ \t]*(.*)$/).exec(l); if (m) keys[m[1]] = m[2].trim() })
    let run = keys.run ?? ''
    if (run === '|') { run = []; for (const l of lines.slice(lines.findIndex((x) => /^(?: {8})?run: \|$/.test(x)) + 1)) { if (l !== '' && !l.startsWith('          ')) break; run.push(l.slice(10)) } run = run.join('\n') }
    run = run.split('\n').filter((l) => !/^\s*#/.test(l)).join('\n') // shell comments are not commands
    return { text, keys, run, with: mapUnder(lines, 'with'), env: mapUnder(lines, 'env'), wd: keys['working-directory'] }
  })
}
const EXECUTES = (run) => /\b(?:npm|npx|yarn|pnpm|bun|python3?|pip3?|bash|sh|make|source)\b/.test(run) || /\bnode\s+(?!-e\b)/.test(run) || /(?:^|[\s;&|(])\.{1,2}\//.test(run)

/** Every violated isolation rule (stable codes); empty means the shipped separation holds. */
function isolationProblems(raw) {
  const p = []
  const text = raw.replace(/\r\n?/g, '\n')
  if ((text.match(/^permissions\b/gm) ?? []).length !== 1 || !/^permissions:\n {2}contents: read\n\n/m.test(text)) p.push('WORKFLOW_PERMISSIONS')
  if (/secrets\s*\[|toJSON\(\s*secrets|secrets\.\*/i.test(text)) p.push('DYNAMIC_SECRET_ACCESS')
  if (/secrets\.PRODUCTION_|environment:\s*(?:name:\s*)?production/i.test(text)) p.push('PRODUCTION_BOUNDARY')
  const jobs = jobsIn(text)
  if (Object.keys(jobs).join() !== Object.keys(APPROVED_PERMISSIONS).join()) p.push('JOB_SET_CHANGED')
  const executing = []
  for (const [id, block] of Object.entries(jobs)) {
    const perms = permissionsOf(block); const env = environmentOf(block); const steps = stepsIn(block)
    const secrets = [...new Set([...block.matchAll(/\bsecrets\.([A-Za-z0-9_]+)/gi)].map((m) => m[1]))]
    const checkouts = steps.filter((s) => /^actions\/checkout@/.test(s.keys.uses ?? ''))
    if (perms !== APPROVED_PERMISSIONS[id]) p.push(`JOB_PERMISSIONS:${id}`)
    if (checkouts.some((s) => s.with['persist-credentials'] !== 'false')) p.push(`CHECKOUT_PERSISTS_CREDENTIALS:${id}`)
    if (steps.some((s) => /^actions\/setup-node@/.test(s.keys.uses ?? '') && s.with['package-manager-cache'] !== 'false')) p.push('CACHE_ENABLED')
    if (checkouts.some((s) => s.text.includes(CANDIDATE_REF) && s.with.path === undefined)) executing.push(id)
    if ((env === 'staging' || /: write\b|write-all/.test(perms ?? '')) && /^ {4}(?:env|defaults|container|services):/m.test(block)) p.push(`JOB_LEVEL_ENV_OR_CONTAINER:${id}`)
    if (/: write\b|write-all/.test(perms ?? '')) { // evidence publication: no repository code, no environment, no secret
      if (checkouts.length || steps.some((s) => s.wd !== undefined || EXECUTES(s.run))) p.push(`PUBLISHER_RUNS_REPOSITORY_CODE:${id}`)
      if (env !== null || secrets.length) p.push(`PUBLISHER_HOLDS_SECRETS:${id}`)
    }
    if (env === 'staging') { // trusted orchestration: only trusted main's code; the candidate beside it, as data
      const candidate = checkouts.find((s) => s.text.includes(CANDIDATE_REF)); const trusted = checkouts.find((s) => s.with.path === '.trusted-control-plane')
      if (!candidate || candidate.with.path !== 'candidate') p.push(`CANDIDATE_NOT_BESIDE_TRUSTED:${id}`)
      if (!trusted || trusted.with.ref !== '${{ github.sha }}') p.push(`TRUSTED_CHECKOUT:${id}`)
      for (const s of steps) {
        if (s.keys.uses && !/^(?:actions\/checkout|actions\/setup-node|actions\/setup-python|supabase\/setup-cli)@v\d+$/.test(s.keys.uses)) p.push(`UNAPPROVED_ACTION_IN_TRUSTED_JOB:${id}`)
        if (/(?:^|[\s;&|(])cd\s/.test(s.run) || (EXECUTES(s.run) && !TRUSTED_DIR(s.wd))) p.push(`CANDIDATE_CODE_IN_TRUSTED_JOB:${id}`)
        if (/\bsecrets\./.test(s.text) && !TRUSTED_DIR(s.wd)) p.push(`SECRET_STEP_OUTSIDE_TRUSTED_TREE:${id}`)
        if (/\bnpm\s+(?:ci|install|i)\b/.test(s.run) && (!/--ignore-scripts\b/.test(s.run) || !/--workspaces=false\b/.test(s.run) || Object.keys(s.env).length)) p.push('TRUSTED_INSTALL_UNSAFE')
      }
      const firstSecret = steps.findIndex((s) => /\bsecrets\./.test(s.text))
      const asserted = steps.findIndex((s) => s.run.trim() === 'node scripts/staging-trusted-control-plane.mjs assert' && s.wd === '.trusted-control-plane' && s.keys.if === undefined)
      if (asserted < 0 || (firstSecret >= 0 && asserted > firstSecret)) p.push(`TRUSTED_ASSERT_MISSING:${id}`)
      if (id.startsWith('deploy-')) { // the upload tree is proven plain data before anything is written into it
        const checked = steps.findIndex((s) => s.run.trim() === 'node scripts/staging-railway-deploy.mjs --check "$CANDIDATE_UPLOAD_DIR"' && s.wd === '.trusted-control-plane' && s.keys.if === undefined)
        const embed = steps.findIndex((s) => /release identity in the staged build artifact/.test(s.keys.name ?? ''))
        if (checked < 0 || embed < 0 || checked > embed || stepsIn(block)[checked].env.CANDIDATE_UPLOAD_DIR !== steps[embed + 1]?.env.CANDIDATE_UPLOAD_DIR) p.push(`UPLOAD_TREE_NOT_CHECKED_FIRST:${id}`)
      }
    } else if (secrets.some((name) => !(env === 'staging-verification' && name === 'STAGING_FIXTURE_PASSWORD'))) p.push(`SECRETS_OUTSIDE_STAGING_JOBS:${id}`)
    for (const s of steps) if (s.env.RAILWAY_TOKEN !== undefined && (env !== 'staging' || s.wd !== '.trusted-control-plane')) p.push('RAILWAY_TOKEN_OUTSIDE_TRUSTED_TREE')
  }
  if (executing.join() !== 'verify-staging') p.push('CANDIDATE_EXECUTION_JOBS')
  const verify = jobs['verify-staging'] ?? ''; const vsteps = stepsIn(verify)
  if (environmentOf(verify) !== 'staging-verification') p.push('CANDIDATE_JOB_ENVIRONMENT')
  if ([...new Set([...verify.matchAll(/\bsecrets\.([A-Za-z0-9_]+)/gi)].map((m) => m[1]))].join() !== 'STAGING_FIXTURE_PASSWORD') p.push('CANDIDATE_JOB_SECRETS')
  if (!vsteps.some((s) => /^cd apps\/web && npm run test:e2e:staging -- --trace off$/.test(s.run.trim()))) p.push('TRACE_NOT_DISABLED')
  const uploads = vsteps.filter((s) => /^actions\/upload-artifact@/.test(s.keys.uses ?? ''))
  if (uploads.length !== 1 || !/\n {10}path: \|\n {12}apps\/web\/test-results\/\*\*\/\*\.png\n {10}if-no-files-found/.test(uploads[0].text)) p.push('ARTIFACT_NOT_SCREENSHOTS_ONLY')
  if (!/^ {4}timeout-minutes: \d+$/m.test(verify)) p.push('CANDIDATE_JOB_UNBOUNDED')
  // The verdict is computed from GitHub's own job results, wired exactly; nothing else feeds the evidence publisher.
  const finalize = jobs['finalize-staging-gate'] ?? ''; const publish = stepsIn(finalize)
  if (!/\n {4}needs: \[resolve-candidate, trusted-secret-scan, trusted-provenance, prepare-staging-database, deploy-api, deploy-web, verify-staging\]\n/.test(finalize) || publish.length !== 1 || JSON.stringify(publish[0]?.env) !== JSON.stringify(FINALIZE_WIRING)) p.push('FINALIZE_WIRING')
  const verdict = /\n {12}const passed = (.*)\n/.exec(finalize)?.[1] ?? ''
  if (!/^secretScan === 'success' && provenance === 'success' && Object\.values\(stages\)\.every\(\(stage\) => stage === 'success'\) && freshness\.length === 0$/.test(verdict)) p.push('FINALIZE_VERDICT')
  // Publication-time revalidation (DH-03 Option A): bound evidence, existing named PRs, and a used authorization re-checked against main.
  if (!/ && freshness\.length === 0$/.test(verdict) || !/\n {12}const freshness = \[\]\n {12}if \(provenance === 'success'\) \{\n/.test(finalize) ||
    !/github\.rest\.git\.getRef\(\{ \.\.\.context\.repo, ref: 'heads\/main' \}\)/.test(finalize) || !/main\?\.object\?\.sha !== context\.sha\) freshness\.push\(/.test(finalize) ||
    !/github\.rest\.repos\.getContent\(\{ \.\.\.context\.repo, path: 'docs\/developer-harness-v2\/protected-transitions\.json', ref: context\.sha \}\)/.test(finalize) ||
    !/if \(!\(validFrom <= today && today <= validTo\)\) freshness\.push\(/.test(finalize) || !/ev\.PROVENANCE_TRUSTED_COMMIT !== context\.sha\)/.test(finalize) ||
    !/if \(!exists \|\| n >= Number\(PR_NUMBER\)\) freshness\.push\(/.test(finalize)) p.push('FINALIZE_IGNORES_FRESHNESS')
  if (!/^secretScan === 'success' && /.test(verdict) || !/\n {12}const secretScan = process\.env\.SECRET_SCAN\n/.test(finalize)) p.push('FINALIZE_IGNORES_SECRET_SCAN')
  if (!/ && provenance === 'success' && /.test(verdict) || !/\n {12}const provenance = process\.env\.PROVENANCE\n/.test(finalize)) p.push('FINALIZE_IGNORES_PROVENANCE')
  // Trusted provenance (DH-03): main's verifier over the exact candidate fetched as git objects; no candidate checkout at all.
  const prov = jobs['trusted-provenance'] ?? ''; const psteps = stepsIn(prov)
  if (environmentOf(prov) !== null) p.push('PROVENANCE_ENVIRONMENT')
  if (!/\n {4}needs: resolve-candidate\n {4}if: needs\.resolve-candidate\.outputs\.eligible == 'true'\n/.test(prov) || !/^ {4}timeout-minutes: \d+$/m.test(prov) || /^ {4}(?:env|defaults|container|services|continue-on-error|strategy):/m.test(prov)) p.push('PROVENANCE_JOB')
  const pCheckouts = psteps.filter((s) => /^actions\/checkout@/.test(s.keys.uses ?? ''))
  if (/needs\.resolve-candidate\.outputs\.sha \}\}\n {10}path:|path: candidate/.test(prov) || prov.includes(CANDIDATE_REF) || pCheckouts.length !== 1 || pCheckouts[0].with.ref !== '${{ github.sha }}' || pCheckouts[0].with.path !== '.trusted-control-plane') p.push('PROVENANCE_LAYOUT')
  for (const s of psteps) {
    if (s.keys.uses && !/^(?:actions\/checkout|actions\/setup-node)@v\d+$/.test(s.keys.uses)) p.push('PROVENANCE_UNAPPROVED_ACTION')
    if (/(?:^|[\s;&|(])cd\s/.test(s.run) || (EXECUTES(s.run) && !TRUSTED_DIR(s.wd))) p.push('PROVENANCE_RUNS_CANDIDATE_CODE')
    if (/\b(?:npm|npx|yarn|pnpm|bun|pip3?)\b/.test(s.run)) p.push('PROVENANCE_INSTALLS')
    if (s.keys.if !== undefined || s.keys['continue-on-error'] !== undefined) p.push('PROVENANCE_STEP_CONDITIONAL')
  }
  const pRef = psteps.findIndex((s) => s.run.trim() === 'test "$GITHUB_REF" = refs/heads/main' && s.keys.if === undefined)
  const pSteps = psteps.map((s, i) => [s, i]).filter(([s]) => /trusted-provenance/.test(s.run))
  if (pRef < 0 || (pSteps.length && pRef > pSteps[0][1])) p.push('PROVENANCE_TRUSTED_REF')
  if (pSteps.length !== 1 || pSteps[0][0].run.trim() !== PROVENANCE_COMMAND || pSteps[0][0].wd !== '.trusted-control-plane' || pSteps[0][0].keys.id !== 'provenance' ||
    JSON.stringify(pSteps[0][0].env) !== JSON.stringify(PROVENANCE_ENV)) p.push('PROVENANCE_COMMAND')
  const outputsBlock = `\n    outputs:\n${['authorization', 'register_changes', ...PROVENANCE_EVIDENCE].map((o) => `      ${o}: \${{ steps.provenance.outputs.${o} }}\n`).join('')}    steps:\n`
  if (!prov.includes(outputsBlock)) p.push('PROVENANCE_OUTPUTS')
  if (!/\n {4}needs: \[resolve-candidate, trusted-secret-scan, trusted-provenance\]\n/.test(jobs['prepare-staging-database'] ?? '')) p.push('PROVENANCE_NOT_GATING_STAGING')
  // Trusted secret scan: main's scanner and exceptions over the exact candidate (data only); it gates staging and the verdict.
  const scan = jobs['trusted-secret-scan'] ?? ''; const ssteps = stepsIn(scan)
  if (environmentOf(scan) !== null) p.push('SECRET_SCAN_ENVIRONMENT')
  if (!/\n {4}needs: resolve-candidate\n {4}if: needs\.resolve-candidate\.outputs\.eligible == 'true'\n/.test(scan) || !/^ {4}timeout-minutes: \d+$/m.test(scan) || /^ {4}(?:env|defaults|container|services|continue-on-error|strategy):/m.test(scan)) p.push('SECRET_SCAN_JOB')
  const sCandidate = ssteps.find((s) => s.text.includes(CANDIDATE_REF)); const sTrusted = ssteps.find((s) => s.with.path === '.trusted-control-plane')
  if (!sCandidate || sCandidate.with.path !== 'candidate' || !sTrusted || sTrusted.with.ref !== '${{ github.sha }}') p.push('SECRET_SCAN_LAYOUT')
  for (const s of ssteps) {
    if (s.keys.uses && !/^(?:actions\/checkout|actions\/setup-node)@v\d+$/.test(s.keys.uses)) p.push('SECRET_SCAN_UNAPPROVED_ACTION')
    if (/(?:^|[\s;&|(])cd\s/.test(s.run) || (EXECUTES(s.run) && !TRUSTED_DIR(s.wd))) p.push('SECRET_SCAN_RUNS_CANDIDATE_CODE')
    if (/\b(?:npm|npx|yarn|pnpm|bun|pip3?)\b/.test(s.run)) p.push('SECRET_SCAN_INSTALLS')
    if (s.keys.if !== undefined || s.keys['continue-on-error'] !== undefined) p.push('SECRET_SCAN_STEP_CONDITIONAL')
  }
  if (!ssteps.some((s) => s.run.trim() === 'test "$GITHUB_REF" = refs/heads/main' && s.keys.if === undefined)) p.push('SECRET_SCAN_TRUSTED_REF')
  const scanSteps = ssteps.filter((s) => /secret-scan/.test(s.run))
  if (scanSteps.length !== 1 || scanSteps[0].run.trim() !== SCAN_COMMAND || scanSteps[0].wd !== '.trusted-control-plane' || JSON.stringify(scanSteps[0].env) !== JSON.stringify(SCAN_ENV)) p.push('SECRET_SCAN_COMMAND')
  if (!/\n {4}needs: \[resolve-candidate, trusted-secret-scan, trusted-provenance\]\n/.test(jobs['prepare-staging-database'] ?? '')) p.push('SECRET_SCAN_NOT_GATING_STAGING')
  return [...new Set(p)]
}
const SCAN_COMMAND = 'node scripts/secret-scan/secret-scan.mjs --repo "$CANDIDATE_REPO" --rev "$CANDIDATE_SHA" --trusted-copy-of scripts/secret-scan'
const SCAN_ENV = { CANDIDATE_REPO: '${{ github.workspace }}/candidate', CANDIDATE_SHA: '${{ needs.resolve-candidate.outputs.sha }}' }
const PROVENANCE_COMMAND = 'node scripts/developer-harness-v2/ci/trusted-provenance.mjs --candidate "$CANDIDATE_SHA" --pull-request "$PR_NUMBER" --trusted-sha "$TRUSTED_SHA"'
const PROVENANCE_ENV = { CANDIDATE_SHA: '${{ needs.resolve-candidate.outputs.sha }}', PR_NUMBER: '${{ needs.resolve-candidate.outputs.pr_number }}', TRUSTED_SHA: '${{ github.sha }}' }

const mutateWorkflow = (from, to) => { assert.equal(workflow.split(from).length, 2, `unique anchor: ${from.slice(0, 50)}`); return workflow.replace(from, () => to) }
const mutateJob = (id, from, to) => { const block = jobsIn(workflow)[id]; assert.ok(block, id); assert.equal(block.split(from).length, 2, `${id}: unique anchor: ${from.slice(0, 50)}`); return workflow.replace(block, () => block.replace(from, () => to)) }
const ISOLATION_MUTATIONS = [
  ['candidate job gains a check-writing token', () => mutateJob('verify-staging', '    permissions:\n      contents: read\n', '    permissions:\n      checks: write\n      contents: read\n'), ['JOB_PERMISSIONS:verify-staging']],
  ['candidate job keeps its token in .git/config', () => mutateJob('verify-staging', '          fetch-depth: 1\n          persist-credentials: false\n', '          fetch-depth: 1\n'), ['CHECKOUT_PERSISTS_CREDENTIALS:verify-staging']],
  ['a deploy job keeps the candidate checkout token', () => mutateJob('deploy-api', '          path: candidate\n          fetch-depth: 1\n          persist-credentials: false\n', '          path: candidate\n          fetch-depth: 1\n'), ['CHECKOUT_PERSISTS_CREDENTIALS:deploy-api']],
  ["deploy runs the candidate's copy of the wrapper", () => mutateJob('deploy-api', '        working-directory: .trusted-control-plane\n        run: |\n          node scripts/staging-railway-deploy.mjs', '        working-directory: candidate\n        run: |\n          node scripts/staging-railway-deploy.mjs'), ['CANDIDATE_CODE_IN_TRUSTED_JOB:deploy-api', 'SECRET_STEP_OUTSIDE_TRUSTED_TREE:deploy-api', 'RAILWAY_TOKEN_OUTSIDE_TRUSTED_TREE']],
  ['deploy enters the candidate tree', () => mutateJob('deploy-web', '          node scripts/staging-railway-deploy.mjs "$CANDIDATE_UPLOAD_DIR"\n', '          cd "$GITHUB_WORKSPACE/candidate" && node scripts/staging-railway-deploy.mjs apps/web\n'), ['CANDIDATE_CODE_IN_TRUSTED_JOB:deploy-web']],
  ['deploy diagnostics run npx inside the candidate tree', () => mutateJob('deploy-api', '        if: failure()\n        working-directory: .trusted-control-plane\n', '        if: failure()\n        working-directory: candidate\n'), ['CANDIDATE_CODE_IN_TRUSTED_JOB:deploy-api', 'RAILWAY_TOKEN_OUTSIDE_TRUSTED_TREE']],
  ['candidate job binds the staging environment', () => mutateJob('verify-staging', '      name: staging-verification\n', '      name: staging\n'), ['CANDIDATE_JOB_ENVIRONMENT']],
  ['candidate job is handed the Railway token', () => mutateJob('verify-staging', '          PLAYWRIGHT_BASE_URL: ${{ needs.deploy-web.outputs.web_url }}\n', '          PLAYWRIGHT_BASE_URL: ${{ needs.deploy-web.outputs.web_url }}\n          RAILWAY_TOKEN: ${{ secrets.STAGING_RAILWAY_PROJECT_TOKEN }}\n'), ['CANDIDATE_JOB_SECRETS', 'RAILWAY_TOKEN_OUTSIDE_TRUSTED_TREE']],
  ['candidate job is handed the service-role key', () => mutateJob('verify-staging', '          DEPLOYMENT_TARGETS: ${{ needs.deploy-web.outputs.web_url }}\n', '          DEPLOYMENT_TARGETS: ${{ needs.deploy-web.outputs.web_url }}\n          KEY: ${{ secrets.STAGING_SUPABASE_SERVICE_ROLE_KEY }}\n'), ['CANDIDATE_JOB_SECRETS', 'SECRETS_OUTSIDE_STAGING_JOBS:verify-staging']],
  ['candidate job reads every secret', () => mutateJob('verify-staging', '          EXPECTED_APP_ENV: staging\n', '          EXPECTED_APP_ENV: staging\n          ALL: ${{ toJSON(secrets) }}\n'), ['DYNAMIC_SECRET_ACCESS']],
  ['workflow default widened', () => mutateWorkflow('\npermissions:\n  contents: read\n\njobs:\n', '\npermissions:\n  contents: read\n  checks: write\n\njobs:\n'), ['WORKFLOW_PERMISSIONS']],
  ['a job relies on the workflow default', () => mutateJob('deploy-web', '    permissions:\n      contents: read\n', ''), ['JOB_PERMISSIONS:deploy-web']],
  ['publisher checks out the repository', () => mutateJob('finalize-staging-gate', '    steps:\n', '    steps:\n      - uses: actions/checkout@v7\n        with:\n          persist-credentials: false\n'), ['PUBLISHER_RUNS_REPOSITORY_CODE:finalize-staging-gate']],
  ['publisher runs repository code', () => mutateJob('resolve-candidate', '          mkdir -p "$RUNNER_TEMP/staging-candidate-context"\n', '          mkdir -p "$RUNNER_TEMP/staging-candidate-context"\n          node scripts/anything.mjs\n'), ['PUBLISHER_RUNS_REPOSITORY_CODE:resolve-candidate']],
  ['publisher binds the staging environment', () => mutateJob('resolve-candidate', '    runs-on: ubuntu-latest\n', '    runs-on: ubuntu-latest\n    environment: staging\n'), ['PUBLISHER_HOLDS_SECRETS:resolve-candidate']],
  ['publisher is handed a secret', () => mutateJob('finalize-staging-gate', '          STAGING_WEB_URL: ${{ needs.deploy-web.outputs.web_url }}\n', '          STAGING_WEB_URL: ${{ needs.deploy-web.outputs.web_url }}\n          TOKEN: ${{ secrets.STAGING_RAILWAY_PROJECT_TOKEN }}\n'), ['PUBLISHER_HOLDS_SECRETS:finalize-staging-gate']],
  ['trusted install re-enables workspace-root discovery', () => mutateJob('prepare-staging-database', ' --workspaces=false', ''), ['TRUSTED_INSTALL_UNSAFE']],
  ['trusted install runs lifecycle scripts', () => mutateJob('prepare-staging-database', 'npm ci --ignore-scripts', 'npm ci'), ['TRUSTED_INSTALL_UNSAFE']],
  ['candidate checked out around the trusted tree again', () => mutateJob('prepare-staging-database', '          path: candidate\n', ''), ['CANDIDATE_NOT_BESIDE_TRUSTED:prepare-staging-database', 'CANDIDATE_EXECUTION_JOBS']],
  ['trusted checkout taken from the candidate ref', () => mutateJob('deploy-api', '          ref: ${{ github.sha }}\n', `          ${CANDIDATE_REF}\n`), ['TRUSTED_CHECKOUT:deploy-api']],
  ['trusted-control-plane assertion removed before the deploy credential', () => mutateJob('deploy-api', '        run: node scripts/staging-trusted-control-plane.mjs assert\n', '        run: echo skipped\n'), ['TRUSTED_ASSERT_MISSING:deploy-api']],
  ['a candidate-supplied action in a trusted job', () => mutateJob('deploy-api', '      - uses: actions/setup-node@v7\n', '      - uses: ./candidate/.github/actions/setup\n      - uses: actions/setup-node@v7\n'), ['UNAPPROVED_ACTION_IN_TRUSTED_JOB:deploy-api']],
  ['smoke records traces again', () => mutateJob('verify-staging', ' -- --trace off', ''), ['TRACE_NOT_DISABLED']],
  ['failure artifact uploads the HTML report and traces', () => mutateJob('verify-staging', '            apps/web/test-results/**/*.png\n', '            apps/web/test-results/\n            apps/web/playwright-report/\n'), ['ARTIFACT_NOT_SCREENSHOTS_ONLY']],
  ["candidate's package.json may configure the Actions cache", () => mutateJob('verify-staging', '          package-manager-cache: false\n', ''), ['CACHE_ENABLED']],
  ['production credential referenced', () => mutateJob('deploy-web', '          TARGET_SERVICE_ID: ${{ vars.STAGING_RAILWAY_WEB_SERVICE_ID }}\n', '          TARGET_SERVICE_ID: ${{ vars.STAGING_RAILWAY_WEB_SERVICE_ID }}\n          P: ${{ secrets.PRODUCTION_RAILWAY_TOKEN }}\n'), ['PRODUCTION_BOUNDARY']],
  ['trusted working directory escapes with ..', () => mutateJob('deploy-api', '        working-directory: .trusted-control-plane\n        run: |\n          node scripts/staging-railway-deploy.mjs', '        working-directory: .trusted-control-plane/../candidate\n        run: |\n          node scripts/staging-railway-deploy.mjs'), ['CANDIDATE_CODE_IN_TRUSTED_JOB:deploy-api', 'RAILWAY_TOKEN_OUTSIDE_TRUSTED_TREE']],
  ['job-level env in a trusted job', () => mutateJob('deploy-api', '    permissions:\n      contents: read\n', '    env:\n      NODE_OPTIONS: --require ./candidate/x.js\n    permissions:\n      contents: read\n'), ['JOB_LEVEL_ENV_OR_CONTAINER:deploy-api']],
  ['a trusted job runs in a container', () => mutateJob('prepare-staging-database', '    permissions:\n      contents: read\n', '    container:\n      image: node:22\n    permissions:\n      contents: read\n'), ['JOB_LEVEL_ENV_OR_CONTAINER:prepare-staging-database']],
  ['trust assertion made conditional', () => mutateJob('deploy-web', '        run: node scripts/staging-trusted-control-plane.mjs assert\n', "        if: github.run_attempt == '1'\n        run: node scripts/staging-trusted-control-plane.mjs assert\n"), ['TRUSTED_ASSERT_MISSING:deploy-web']],
  ['a trusted step sources a candidate file', () => mutateJob('deploy-web', '          test "$STAGING_RAILWAY_ENVIRONMENT" = staging\n', '          source ../candidate/env.sh\n          test "$STAGING_RAILWAY_ENVIRONMENT" = staging\n'), ['CANDIDATE_CODE_IN_TRUSTED_JOB:deploy-web']],
  ['upload tree no longer proven plain before the identity is written into it', () => mutateJob('deploy-api', '        run: node scripts/staging-railway-deploy.mjs --check "$CANDIDATE_UPLOAD_DIR"\n', '        run: echo skipped\n'), ['UPLOAD_TREE_NOT_CHECKED_FIRST:deploy-api']],
  ['candidate job without a timeout', () => mutateJob('verify-staging', '    timeout-minutes: 45\n', ''), ['CANDIDATE_JOB_UNBOUNDED']],
  ['finalize fed a hard-coded stage result', () => mutateJob('finalize-staging-gate', '          VERIFY: ${{ needs.verify-staging.result }}\n', '          VERIFY: success\n'), ['FINALIZE_WIRING']],
  ['finalize no longer waits for verification', () => mutateJob('finalize-staging-gate', ', verify-staging]\n', ']\n'), ['FINALIZE_WIRING']],
  ['a new job runs candidate code with a write token', () => mutateWorkflow('\n  finalize-staging-gate:\n', `\n  extra:\n    name: Extra\n    runs-on: ubuntu-latest\n    permissions:\n      checks: write\n    steps:\n      - uses: actions/checkout@v7\n        with:\n          ${CANDIDATE_REF}\n          persist-credentials: false\n      - run: npm ci\n\n  finalize-staging-gate:\n`),
    ['JOB_SET_CHANGED', 'JOB_PERMISSIONS:extra', 'PUBLISHER_RUNS_REPOSITORY_CODE:extra', 'CANDIDATE_EXECUTION_JOBS']],
  // Trusted secret scan: every weakening that would let a candidate silently bypass it is rejected.
  ["secret scan runs the candidate's own scanner", () => mutateJob('trusted-secret-scan', '        working-directory: .trusted-control-plane\n        run: node scripts/secret-scan', '        working-directory: candidate\n        run: node scripts/secret-scan'), ['SECRET_SCAN_RUNS_CANDIDATE_CODE', 'SECRET_SCAN_COMMAND']],
  ['secret scan made non-blocking', () => mutateJob('trusted-secret-scan', '        run: node scripts/secret-scan/', '        continue-on-error: true\n        run: node scripts/secret-scan/'), ['SECRET_SCAN_STEP_CONDITIONAL']],
  ['secret scan step skipped by a condition', () => mutateJob('trusted-secret-scan', '        run: node scripts/secret-scan/', "        if: github.run_attempt == '1'\n        run: node scripts/secret-scan/"), ['SECRET_SCAN_STEP_CONDITIONAL']],
  ['secret scan no longer refuses a non-main trusted tree', () => mutateJob('trusted-secret-scan', '        run: test "$GITHUB_REF" = refs/heads/main\n', '        run: echo skipped\n'), ['SECRET_SCAN_TRUSTED_REF']],
  ['secret scan pointed at another revision', () => mutateJob('trusted-secret-scan', '--rev "$CANDIDATE_SHA"', '--rev HEAD~1'), ['SECRET_SCAN_COMMAND']],
  ['secret scan loses its trusted-copy check', () => mutateJob('trusted-secret-scan', ' --trusted-copy-of scripts/secret-scan\n', '\n'), ['SECRET_SCAN_COMMAND']],
  ['secret scan reads a candidate path as the repository', () => mutateJob('trusted-secret-scan', '          CANDIDATE_REPO: ${{ github.workspace }}/candidate\n', '          CANDIDATE_REPO: ${{ github.workspace }}/.trusted-control-plane\n'), ['SECRET_SCAN_COMMAND']],
  ['trusted scanner checked out from the candidate ref', () => mutateJob('trusted-secret-scan', '          ref: ${{ github.sha }}\n', `          ${CANDIDATE_REF}\n`), ['SECRET_SCAN_LAYOUT']],
  ['secret scan installs dependencies', () => mutateJob('trusted-secret-scan', '      - name: Scan every tracked file', '      - name: Install\n        working-directory: .trusted-control-plane\n        run: npm ci\n      - name: Scan every tracked file'), ['SECRET_SCAN_INSTALLS']],
  ['secret scan job binds an environment', () => mutateJob('trusted-secret-scan', '    timeout-minutes: 15\n', '    timeout-minutes: 15\n    environment: staging\n'), ['SECRET_SCAN_ENVIRONMENT']],
  ['secret scan job loses its eligibility condition', () => mutateJob('trusted-secret-scan', "    needs: resolve-candidate\n    if: needs.resolve-candidate.outputs.eligible == 'true'\n", '    needs: resolve-candidate\n'), ['SECRET_SCAN_JOB']],
  ['secret scan job gains a write token', () => mutateJob('trusted-secret-scan', '    permissions:\n      contents: read\n', '    permissions:\n      checks: write\n      contents: read\n'), ['JOB_PERMISSIONS:trusted-secret-scan', 'PUBLISHER_RUNS_REPOSITORY_CODE:trusted-secret-scan']],
  ['staging no longer waits for the secret scan', () => mutateJob('prepare-staging-database', '    needs: [resolve-candidate, trusted-secret-scan, trusted-provenance]\n', '    needs: [resolve-candidate, trusted-provenance]\n'), ['SECRET_SCAN_NOT_GATING_STAGING', 'PROVENANCE_NOT_GATING_STAGING']],
  ['finalize fed a hard-coded secret scan result', () => mutateJob('finalize-staging-gate', '          SECRET_SCAN: ${{ needs.trusted-secret-scan.result }}\n', '          SECRET_SCAN: success\n'), ['FINALIZE_WIRING']],
  ['finalize verdict ignores the secret scan', () => mutateJob('finalize-staging-gate', "const passed = secretScan === 'success' && provenance", 'const passed = provenance'), ['FINALIZE_VERDICT', 'FINALIZE_IGNORES_SECRET_SCAN']],
  // Trusted provenance (DH-03): every weakening that would let a candidate bypass it, or let candidate code run in it, is rejected.
  ["provenance runs the candidate's own verifier", () => mutateJob('trusted-provenance', '        working-directory: .trusted-control-plane\n        run: node scripts/developer-harness-v2/ci/trusted-provenance.mjs', '        working-directory: candidate\n        run: node scripts/developer-harness-v2/ci/trusted-provenance.mjs'), ['PROVENANCE_RUNS_CANDIDATE_CODE', 'PROVENANCE_COMMAND']],
  ['provenance checks out the candidate', () => mutateJob('trusted-provenance', '      - name: Check out the trusted control plane', `      - uses: actions/checkout@v7\n        with:\n          ${CANDIDATE_REF}\n          path: candidate\n          persist-credentials: false\n      - name: Check out the trusted control plane`), ['PROVENANCE_LAYOUT']],
  ['provenance verifier taken from the candidate ref', () => mutateJob('trusted-provenance', '          ref: ${{ github.sha }}\n', `          ${CANDIDATE_REF}\n`), ['PROVENANCE_LAYOUT']],
  ['provenance made non-blocking', () => mutateJob('trusted-provenance', '        id: provenance\n', '        id: provenance\n        continue-on-error: true\n'), ['PROVENANCE_STEP_CONDITIONAL']],
  ['provenance step skipped by a condition', () => mutateJob('trusted-provenance', '        id: provenance\n', "        id: provenance\n        if: github.run_attempt == '1'\n"), ['PROVENANCE_STEP_CONDITIONAL']],
  ['provenance job made non-blocking', () => mutateJob('trusted-provenance', '    timeout-minutes: 15\n', '    timeout-minutes: 15\n    continue-on-error: true\n'), ['PROVENANCE_JOB']],
  ['provenance job without a timeout', () => mutateJob('trusted-provenance', '    timeout-minutes: 15\n', ''), ['PROVENANCE_JOB']],
  ['provenance job loses its eligibility condition', () => mutateJob('trusted-provenance', "    needs: resolve-candidate\n    if: needs.resolve-candidate.outputs.eligible == 'true'\n", '    needs: resolve-candidate\n'), ['PROVENANCE_JOB']],
  ['provenance no longer refuses a non-main trusted tree', () => mutateJob('trusted-provenance', '        run: test "$GITHUB_REF" = refs/heads/main\n', '        run: echo skipped\n'), ['PROVENANCE_TRUSTED_REF']],
  ['provenance pointed at another commit', () => mutateJob('trusted-provenance', '          CANDIDATE_SHA: ${{ needs.resolve-candidate.outputs.sha }}\n', '          CANDIDATE_SHA: ${{ github.sha }}\n'), ['PROVENANCE_COMMAND']],
  ['provenance told another pull request', () => mutateJob('trusted-provenance', '--pull-request "$PR_NUMBER"', '--pull-request 1'), ['PROVENANCE_COMMAND']],
  ['provenance installs dependencies', () => mutateJob('trusted-provenance', '      - name: Verify protected enforcement', '      - name: Install\n        working-directory: .trusted-control-plane\n        run: npm ci\n      - name: Verify protected enforcement'), ['PROVENANCE_INSTALLS']],
  ['provenance job binds an environment', () => mutateJob('trusted-provenance', '    timeout-minutes: 15\n', '    timeout-minutes: 15\n    environment: staging\n'), ['PROVENANCE_ENVIRONMENT']],
  ['provenance job gains a write token', () => mutateJob('trusted-provenance', '    permissions:\n      contents: read\n', '    permissions:\n      checks: write\n      contents: read\n'), ['JOB_PERMISSIONS:trusted-provenance', 'PUBLISHER_RUNS_REPOSITORY_CODE:trusted-provenance']],
  ['provenance job runs a candidate-supplied action', () => mutateJob('trusted-provenance', '      - uses: actions/setup-node@v7\n', '      - uses: ./candidate/.github/actions/verify\n      - uses: actions/setup-node@v7\n'), ['PROVENANCE_UNAPPROVED_ACTION']],
  ['staging no longer waits for provenance', () => mutateJob('prepare-staging-database', '    needs: [resolve-candidate, trusted-secret-scan, trusted-provenance]\n', '    needs: [resolve-candidate, trusted-secret-scan]\n'), ['SECRET_SCAN_NOT_GATING_STAGING', 'PROVENANCE_NOT_GATING_STAGING']],
  ['finalize no longer waits for provenance', () => mutateJob('finalize-staging-gate', 'trusted-secret-scan, trusted-provenance, prepare-staging-database', 'trusted-secret-scan, prepare-staging-database'), ['FINALIZE_WIRING']],
  ['finalize fed a hard-coded provenance result', () => mutateJob('finalize-staging-gate', '          PROVENANCE: ${{ needs.trusted-provenance.result }}\n', '          PROVENANCE: success\n'), ['FINALIZE_WIRING']],
  ['finalize verdict ignores provenance', () => mutateJob('finalize-staging-gate', " && provenance === 'success' && Object.values", ' && Object.values'), ['FINALIZE_VERDICT', 'FINALIZE_IGNORES_PROVENANCE']],
  ['finalize accepts a skipped provenance job', () => mutateJob('finalize-staging-gate', "provenance === 'success' && Object", "(provenance === 'success' || provenance === 'skipped') && Object"), ['FINALIZE_VERDICT', 'FINALIZE_IGNORES_PROVENANCE']],
  ['provenance job output re-pointed', () => mutateJob('trusted-provenance', '      authorization: ${{ steps.provenance.outputs.authorization }}\n', "      authorization: 'PT-0001'\n"), ['PROVENANCE_OUTPUTS']],
  ['register changes hidden from the gate', () => mutateJob('trusted-provenance', '      register_changes: ${{ steps.provenance.outputs.register_changes }}\n', "      register_changes: 'none'\n"), ['PROVENANCE_OUTPUTS']],
  ['finalize fed a hard-coded register summary', () => mutateJob('finalize-staging-gate', '          PROVENANCE_REGISTER_CHANGES: ${{ needs.trusted-provenance.outputs.register_changes }}\n', '          PROVENANCE_REGISTER_CHANGES: none\n'), ['FINALIZE_WIRING']],
  // Publication-time revalidation (DH-03 Option A).
  ['finalize verdict ignores revalidation', () => mutateJob('finalize-staging-gate', ' && freshness.length === 0\n', '\n'), ['FINALIZE_VERDICT', 'FINALIZE_IGNORES_FRESHNESS']],
  ['finalize no longer checks that main is unchanged', () => mutateJob('finalize-staging-gate', 'if (main?.object?.sha !== context.sha) freshness.push(', 'if (false) freshness.push('), ['FINALIZE_IGNORES_FRESHNESS']],
  ['finalize no longer checks the validity window', () => mutateJob('finalize-staging-gate', 'if (!(validFrom <= today && today <= validTo)) freshness.push(', 'if (false) freshness.push('), ['FINALIZE_IGNORES_FRESHNESS']],
  ['finalize reads the register from the candidate', () => mutateJob('finalize-staging-gate', "path: 'docs/developer-harness-v2/protected-transitions.json', ref: context.sha })", "path: 'docs/developer-harness-v2/protected-transitions.json', ref: SHA })"), ['FINALIZE_IGNORES_FRESHNESS']],
  ['finalize stops binding evidence to the trusted commit', () => mutateJob('finalize-staging-gate', 'ev.PROVENANCE_TRUSTED_COMMIT !== context.sha)', 'false)'), ['FINALIZE_IGNORES_FRESHNESS']],
  ['finalize trusts register PR numbers without looking them up', () => mutateJob('finalize-staging-gate', 'if (!exists || n >= Number(PR_NUMBER)) freshness.push(', 'if (n >= Number(PR_NUMBER)) freshness.push('), ['FINALIZE_IGNORES_FRESHNESS']],
  ['finalize fed a hard-coded authorization window', () => mutateJob('finalize-staging-gate', '          PROVENANCE_AUTHORIZATION_WINDOW: ${{ needs.trusted-provenance.outputs.authorization_window }}\n', '          PROVENANCE_AUTHORIZATION_WINDOW: 2000-01-01..2999-12-31\n'), ['FINALIZE_WIRING']],
  ['provenance evidence output re-pointed', () => mutateJob('trusted-provenance', '      trusted_commit: ${{ steps.provenance.outputs.trusted_commit }}\n', '      trusted_commit: ${{ github.sha }}\n'), ['PROVENANCE_OUTPUTS']],
  ['publisher gains contents: write', () => mutateJob('finalize-staging-gate', '      contents: read\n      pull-requests: write\n', '      contents: write\n      pull-requests: write\n'), ['JOB_PERMISSIONS:finalize-staging-gate']],
]

test('least privilege: the shipped workflow separates candidate execution, trusted orchestration and evidence publication', () => {
  assert.deepEqual(isolationProblems(workflow), [])
  const jobs = jobsIn(workflow)
  assert.deepEqual(Object.fromEntries(Object.entries(jobs).map(([id, block]) => [id, permissionsOf(block)])), APPROVED_PERMISSIONS, 'every job declares exactly its own scopes')
  assert.deepEqual(Object.keys(jobs).filter((id) => /write/.test(permissionsOf(jobs[id]))), ['resolve-candidate', 'finalize-staging-gate'], 'only the two publishers can write')
  assert.deepEqual(Object.fromEntries(Object.entries(jobs).map(([id, block]) => [id, environmentOf(block)])), { 'resolve-candidate': null, 'trusted-secret-scan': null, 'trusted-provenance': null, 'prepare-staging-database': 'staging', 'deploy-api': 'staging', 'deploy-web': 'staging', 'verify-staging': 'staging-verification', 'finalize-staging-gate': null })
  assert.equal((workflow.match(/^ {10}persist-credentials: false$/gm) ?? []).length, (workflow.match(/^ {6}- (?:name: [^\n]+\n {8})?uses: actions\/checkout@v\d+$/gm) ?? []).length, 'no checkout persists a credential')
  assert.equal((workflow.match(/^ {6}- (?:name: [^\n]+\n {8})?uses: actions\/checkout@v\d+$/gm) ?? []).length, 10, 'secret scan 2, provenance 1 (trusted only), prepare 2, deploy-api 2, deploy-web 2, verify 1')
})

test('least privilege: every isolation rule rejects its weakening (disposable in-memory mutations of the real workflow)', () => {
  for (const [label, build, codes] of ISOLATION_MUTATIONS) {
    const mutated = build(); assert.notEqual(mutated, workflow, label)
    const problems = isolationProblems(mutated)
    for (const code of codes) assert.ok(problems.includes(code), `${label}: expected ${code}, got [${problems.join(', ')}]`)
  }
})

test('evidence binding: the trusted resolve job stamps the Staging Gate with its own run id (external_id) when it creates or claims it', async () => {
  const created = await resolve()
  assert.deepEqual(created.mutations.map(([name, p]) => [name, p.external_id, p.head_sha]), [['checks.create', '1', HEAD]])
  const claimed = await resolve({ checks: [gate(), { id: 800, name: 'Staging Gate', app: { slug: 'github-actions' }, head_sha: HEAD }] })
  assert.deepEqual(claimed.mutations.map(([name, p]) => [name, p.external_id, p.check_run_id]), [['checks.update', '1', 800]])
})

test('stale workflow attempts: a workflow_run event of an older successful CI attempt never resolves once the newest attempt of that suite failed or is still running', async () => {
  for (const [why, checks] of [['attempt 2 failed', [gate({ id: 700 }), gate({ id: 701, conclusion: 'failure' })]], ['attempt 2 still running', [gate({ id: 700 }), gate({ id: 701, status: 'in_progress', conclusion: null })]]]) {
    const r = await resolve({ event: 'workflow_run', checks })
    assert.equal(r.outputs.eligible, 'false', why); assert.deepEqual(r.mutations, [], `${why}: no Staging Gate is created or claimed`)
  }
})
