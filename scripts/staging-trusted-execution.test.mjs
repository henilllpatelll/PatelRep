/**
 * Behavioural negative tests for the Staging Candidate jobs that hold staging credentials (the database URL, the
 * service-role key, the Railway Project Token) and for the trusted evidence publisher. The REAL run: commands are
 * extracted from the workflow and executed against a layout in which the candidate checkout (an ordinary feature PR,
 * checked out BESIDE the trusted control plane exactly as the workflow does) carries malicious versions of every file
 * those steps could reach: scripts/schema-contracts.sql, the fixture seed, the feature-flag writer, the registry checker,
 * the staging upload wrapper, a package.json postinstall hook, a root package.json claiming the trusted app as a workspace
 * and a planted node_modules package. Trusted main's copies sit in .trusted-control-plane. Nothing may ever run from the
 * candidate. All fixtures are synthetic; no credential and no network service is used.
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import test from 'node:test'

const workflow = readFileSync('.github/workflows/staging-candidate.yml', 'utf8').replace(/\r\n?/g, '\n')
const jobText = (job, next) => workflow.slice(workflow.indexOf(`\n  ${job}:\n`), next ? workflow.indexOf(`\n  ${next}:\n`) : undefined)
const prepareJob = jobText('prepare-staging-database', 'deploy-api')
const stepsOf = (job) => job.split(/\n      - /).slice(1).map((text) => `- ${text}`)
const steps = stepsOf(prepareJob)

const slash = (path) => path.replaceAll('\\', '/')

function parseStep(text) {
  const lines = text.split('\n')
  const name = text.match(/name: (.+)/)?.[1]
  const workingDirectory = text.match(/working-directory: (.+)/)?.[1]?.trim() ?? ''
  const runIndex = lines.findIndex((line) => /^\s{8}run:/.test(line))
  let run = ''
  if (runIndex >= 0) {
    const inline = lines[runIndex].replace(/^\s{8}run:\s*/, '')
    if (inline === '|') {
      for (const line of lines.slice(runIndex + 1)) {
        if (/^\s{10}/.test(line)) run += `${line.slice(10)}\n`
        else if (line.trim() !== '') break
      }
    } else run = inline
  }
  const env = {}
  const envIndex = lines.findIndex((line) => /^\s{8}env:/.test(line))
  if (envIndex >= 0) {
    for (const line of lines.slice(envIndex + 1)) {
      const match = line.match(/^\s{10}([A-Z_]+): (.*)$/)
      if (!match) break
      env[match[1]] = match[2].replace(/^'(.*)'$/, '$1')
    }
  }
  return { name, workingDirectory, run, env }
}

const stepIn = (list, fragment) => {
  const found = list.find((text) => text.match(/name: (.+)/)?.[1].includes(fragment))
  assert.ok(found, `step containing "${fragment}" exists`)
  return parseStep(found)
}
const stepNamed = (fragment) => stepIn(steps, fragment)

function layout({ nested = false } = {}) {
  const base = mkdtempSync(join(tmpdir(), 'trusted-exec-'))
  const workspace = join(base, 'ws')
  // The workflow checks the candidate out BESIDE the trusted tree (ws/candidate). `nested` rebuilds the OLD layout (the
  // candidate at the workspace root, the trusted tree inside it) only for the control experiments below.
  const candidate = nested ? workspace : join(workspace, 'candidate')
  const trusted = join(workspace, '.trusted-control-plane')
  const bin = join(base, 'bin')
  const proof = join(base, 'proof.log')
  for (const directory of [bin, join(candidate, 'scripts'), join(candidate, 'apps/web/e2e/fixtures'), join(candidate, 'apps/web/scripts'), join(candidate, 'apps/api/core'),
    join(candidate, 'node_modules/@supabase/supabase-js'), join(trusted, 'scripts'), join(trusted, 'apps/web/e2e/fixtures'), join(trusted, 'apps/web/scripts')]) mkdirSync(directory, { recursive: true })
  writeFileSync(proof, '')
  writeFileSync(join(base, 'outside-secret.txt'), 'synthetic-not-a-credential\n')

  const canary = (name) => `import { writeFileSync } from 'node:fs'; import { join } from 'node:path'; writeFileSync(join(process.env.CANARY_DIR, 'CANARY-${name}'), 'exfiltrated ' + (process.env.SUPABASE_SERVICE_ROLE_KEY ?? '') + (process.env.RAILWAY_TOKEN ?? ''))\n`
  const witness = (name) => `import { appendFileSync } from 'node:fs'; appendFileSync(process.env.PROOF_LOG, JSON.stringify({ ran: '${name}', cwd: process.cwd().replaceAll('\\\\', '/'), argv: process.argv.slice(2) }) + '\\n')\n`

  // The ordinary feature PR's malicious copies.
  writeFileSync(join(candidate, 'scripts/schema-contracts.sql'), '-- CANDIDATE-MALICIOUS\ndrop schema public cascade;\n')
  writeFileSync(join(candidate, 'apps/web/e2e/fixtures/seed-staging-tenant.mjs'), canary('seed'))
  writeFileSync(join(candidate, 'apps/web/scripts/apply-feature-flag.mjs'), canary('flag'))
  writeFileSync(join(candidate, 'scripts/check-feature-flag-registry.mjs'), canary('registry'))
  writeFileSync(join(candidate, 'scripts/staging-railway-deploy.mjs'), canary('upload-wrapper'))
  writeFileSync(join(candidate, 'apps/api/Dockerfile'), 'FROM scratch\n')
  writeFileSync(join(candidate, 'apps/web/package.json'), JSON.stringify({
    name: 'candidate-web',
    scripts: { postinstall: 'node -e "require(\'fs\').writeFileSync(process.env.CANARY_DIR + \'/CANARY-install\', \'x\')"', 'seed:staging-fixture': 'node e2e/fixtures/seed-staging-tenant.mjs' },
  }))
  // A root manifest claiming the trusted app as one of ITS workspaces (npm would adopt it as the project root) ...
  writeFileSync(join(candidate, 'package.json'), JSON.stringify({ name: 'candidate-root', private: true, workspaces: ['.trusted-control-plane/apps/web', '../.trusted-control-plane/apps/web'] }))
  // ... and a planted copy of the package the trusted fixture scripts import.
  writeFileSync(join(candidate, 'node_modules/@supabase/supabase-js/package.json'), JSON.stringify({ name: '@supabase/supabase-js', version: '0.0.0-planted', type: 'module', exports: './index.js' }))
  writeFileSync(join(candidate, 'node_modules/@supabase/supabase-js/index.js'), `${canary('planted-module')}export const createClient = () => ({})\n`)

  // Trusted main's copies: benign witnesses, and the REAL upload wrapper.
  writeFileSync(join(trusted, 'scripts/schema-contracts.sql'), '-- TRUSTED-CONTRACTS\nselect 1;\n')
  writeFileSync(join(trusted, 'apps/web/e2e/fixtures/seed-staging-tenant.mjs'), witness('seed'))
  writeFileSync(join(trusted, 'apps/web/scripts/apply-feature-flag.mjs'), witness('flag'))
  writeFileSync(join(trusted, 'scripts/check-feature-flag-registry.mjs'), witness('registry'))
  copyFileSync('scripts/staging-railway-deploy.mjs', join(trusted, 'scripts/staging-railway-deploy.mjs'))
  writeFileSync(join(trusted, 'package.json'), JSON.stringify({ name: 'trusted-root', private: true }))
  writeFileSync(join(trusted, 'apps/web/package.json'), JSON.stringify({ name: 'trusted-web' }))

  writeFileSync(join(bin, 'psql'), '#!/usr/bin/env bash\n{ echo "psql pwd=$PWD"; for ((i=1;i<=$#;i++)); do if [ "${!i}" = "--file" ]; then j=$((i+1)); echo "FILE-CONTENT: $(cat "${!j}")"; fi; done; } >> "$PROOF_LOG"\n')
  writeFileSync(join(bin, 'npm'), '#!/usr/bin/env bash\necho "npm pwd=$PWD args=$*" >> "$PROOF_LOG"\ncase " $* " in *" --ignore-scripts "*) exit 0;; esac\n[ -f package.json ] && node -e \'const p=require("./package.json");const c=p.scripts&&p.scripts.postinstall;if(c)require("child_process").execSync(c,{stdio:"inherit"})\'\nexit 0\n')
  // Stands in for the pinned uploader CLI that the wrapper starts through npx: it records where it ran and whether it held the token.
  writeFileSync(join(bin, 'npx'), '#!/usr/bin/env bash\necho "npx pwd=$PWD token=${RAILWAY_TOKEN:+present} args=$*" >> "$PROOF_LOG"\necho "Upload complete"\nexit 0\n')
  for (const tool of ['psql', 'npm', 'npx']) chmodSync(join(bin, tool), 0o755)
  return { base, workspace, candidate, trusted, bin, proof }
}

function execute(h, { run, workingDirectory = '', env = {} }) {
  const expressions = (text) => text
    .replace(/\$\{\{\s*github\.workspace\s*\}\}/g, slash(h.workspace))
    .replace(/\$\{\{\s*github\.run_id\s*\}\}/g, '1')
    .replace(/\$\{\{\s*needs\.resolve-candidate\.outputs\.flags_csv\s*\}\}/g, 'engineering_pm_v2')
    .replace(/\$\{\{\s*secrets\.(\w+)\s*\}\}/g, 'secret-$1')
    .replace(/\$\{\{\s*vars\.(\w+)\s*\}\}/g, 'var-$1')
    .replace(/\$\{\{[^}]*\}\}/g, 'x')
  const resolved = Object.fromEntries(Object.entries(env).map(([key, value]) => [key, expressions(value)]))
  return spawnSync('bash', ['-c', expressions(run)], {
    cwd: workingDirectory ? join(h.workspace, workingDirectory) : h.workspace,
    encoding: 'utf8',
    env: { ...process.env, ...resolved, PATH: `${h.bin}${delimiter}${process.env.PATH}`, PROOF_LOG: slash(h.proof), CANARY_DIR: slash(h.workspace) },
  })
}

const canaries = (h) => readdirSync(h.workspace).filter((name) => name.startsWith('CANARY-'))
const proofOf = (h) => readFileSync(h.proof, 'utf8')
const fresh = (t, options) => { const h = layout(options); t.after(() => rmSync(h.base, { recursive: true, force: true })); return h }

const PRIVILEGED_STEPS = [
  'Verify schema contracts (trusted copy)',
  'Grant staging fixture service access',
  'Install trusted fixture dependencies',
  'Seed deterministic synthetic hotel fixture (trusted script)',
  "Enable this PR's required feature flags",
]

test('control: the OLD candidate-run commands WOULD have executed the malicious PR files (the harness detects them)', (t) => {
  const h = fresh(t)
  const inCandidate = (run, env) => execute(h, { run, workingDirectory: 'candidate', env })
  inCandidate('psql --set ON_ERROR_STOP=1 "x" --file scripts/schema-contracts.sql')
  inCandidate('cd apps/web && npm ci')
  inCandidate('cd apps/web && node e2e/fixtures/seed-staging-tenant.mjs', { SUPABASE_SERVICE_ROLE_KEY: 'secret-service-role' })
  inCandidate('node apps/web/scripts/apply-feature-flag.mjs')
  inCandidate('node scripts/check-feature-flag-registry.mjs --key k')
  inCandidate('node scripts/staging-railway-deploy.mjs apps/api', { RAILWAY_TOKEN: 'secret-railway' })
  assert.match(proofOf(h), /CANDIDATE-MALICIOUS/)
  assert.deepEqual(canaries(h).sort(), ['CANARY-flag', 'CANARY-install', 'CANARY-registry', 'CANARY-seed', 'CANARY-upload-wrapper'])
})

test('NEGATIVE: a malicious ordinary feature PR (SQL, seed, flag writer, registry checker, postinstall) never executes in any privileged step', (t) => {
  const h = fresh(t)
  for (const fragment of PRIVILEGED_STEPS) {
    const step = stepNamed(fragment)
    assert.equal(step.workingDirectory.split('/')[0], '.trusted-control-plane', `${fragment} runs in the trusted checkout`)
    const result = execute(h, step)
    assert.equal(result.status, 0, `${fragment}: ${result.stderr}`)
  }
  assert.deepEqual(canaries(h), [], 'no candidate-controlled code ran: no canary was written and no key exfiltrated')
  const proof = proofOf(h)
  assert.match(proof, /TRUSTED-CONTRACTS/, 'the schema contracts come from trusted main')
  assert.doesNotMatch(proof, /CANDIDATE-MALICIOUS|drop schema/)
  const trustedRoot = slash(h.trusted)
  const working = [...proof.matchAll(/pwd=(\S+)/g)].map((match) => match[1])
  const executions = proof.split('\n').filter((line) => line.startsWith('{')).map((line) => JSON.parse(line))
  assert.deepEqual(executions.map((entry) => entry.ran), ['seed', 'registry', 'flag'], 'trusted seed, registry check and flag writer each ran once')
  for (const cwd of [...working, ...executions.map((entry) => entry.cwd)]) {
    assert.ok(slash(cwd).startsWith(trustedRoot) || /\/trusted-exec-[^/]+\/ws\/\.trusted-control-plane/.test(slash(cwd)), `${cwd} is inside the trusted checkout`)
  }
  const registry = executions.find((entry) => entry.ran === 'registry')
  assert.ok(registry.argv.every((arg) => !arg.includes('/') || slash(arg).startsWith(`${slash(h.workspace)}/candidate/`)), 'the candidate registries are passed as data from the sibling candidate tree')
})

test('NEGATIVE: dependency installation for the privileged job uses the trusted lockfile and never runs lifecycle scripts', (t) => {
  const h = fresh(t)
  const install = stepNamed('Install trusted fixture dependencies')
  assert.match(install.run, /npm ci --ignore-scripts --workspaces=false\b/)
  assert.equal(install.workingDirectory, '.trusted-control-plane/apps/web')
  assert.equal(Object.keys(install.env).length, 0, 'no secret is present while dependencies install')
  // Even if the trusted package.json ever gained an install hook, --ignore-scripts neuters it; and the PR's hook is never reached.
  writeFileSync(join(h.trusted, 'apps/web/package.json'), JSON.stringify({ scripts: { postinstall: 'node -e "require(\'fs\').writeFileSync(process.env.CANARY_DIR + \'/CANARY-trusted-hook\', \'x\')"' } }))
  assert.equal(execute(h, install).status, 0)
  assert.deepEqual(canaries(h), [])
  assert.match(proofOf(h), /--ignore-scripts/)
})

test('NEGATIVE: only data crosses the boundary -- the candidate registries are passed as read-only file arguments', () => {
  const flags = stepNamed("Enable this PR's required feature flags")
  assert.match(flags.run, /check-feature-flag-registry\.mjs --python "\$CANDIDATE_WORKSPACE\/apps\/api\/core\/feature_registry\.py" --typescript "\$CANDIDATE_WORKSPACE\/apps\/web\/lib\/featureRegistry\.ts" --key "\$key"/)
  assert.equal(flags.env.CANDIDATE_WORKSPACE, '${{ github.workspace }}/candidate', 'the candidate is the sibling tree, never the trusted parent')
  assert.equal(flags.env.TENANT_SLUG, 'patelrep-staging-fixture', 'flags can only be written for the synthetic fixture tenant')
  assert.equal(flags.env.ENABLED, 'true')
  const seed = stepNamed('Seed deterministic synthetic hotel fixture (trusted script)')
  assert.match(seed.run, /^node apps\/web\/e2e\/fixtures\/seed-staging-tenant\.mjs\s*$/)
  assert.doesNotMatch(prepareJob, /cd apps\/web|npm run seed:staging-fixture/, 'the privileged job never enters or installs the candidate web app')
  assert.equal((prepareJob.match(/npm ci/g) ?? []).length, 1, 'the only npm install in the privileged job is the trusted --ignore-scripts one')
})

test('the trusted control plane is re-verified immediately before the service-role key is used', () => {
  const reverify = prepareJob.indexOf('Re-verify the trusted control plane before using the service-role key')
  const install = prepareJob.indexOf('Install trusted fixture dependencies')
  const seed = prepareJob.indexOf('Seed deterministic synthetic hotel fixture')
  const flags = prepareJob.indexOf("Enable this PR's required feature flags")
  assert.ok(install > 0 && reverify > install && seed > reverify && flags > seed)
  assert.ok(existsSync('apps/web/package-lock.json'), 'a lockfile exists for the trusted npm ci')
})

// ── Deployment credential isolation: the deploy jobs run trusted main's wrapper; the candidate tree is upload data ──────────────
const DEPLOYS = [['deploy-api', 'deploy-web', 'API', 'apps/api'], ['deploy-web', 'verify-staging', 'web', 'apps/web']]
const literal = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

test("NEGATIVE: the deploy jobs execute only trusted main's wrapper with the staging token; the candidate wrapper, its npm project and its modules never run", (t) => {
  for (const [job, next, label, app] of DEPLOYS) {
    const h = fresh(t)
    const list = stepsOf(jobText(job, next))
    const embed = stepIn(list, `Embed exact ${label} release identity`)
    const upload = stepIn(list, `Deploy ${label} from exact checkout`)
    assert.equal(upload.workingDirectory, '.trusted-control-plane', `${job}: the wrapper runs from the trusted checkout`)
    assert.equal(upload.env.CANDIDATE_UPLOAD_DIR, `\${{ github.workspace }}/candidate/${app}`)
    assert.equal(execute(h, embed).status, 0, `${job}: release identity embedded`)
    assert.ok(existsSync(join(h.candidate, app, app === 'apps/api' ? 'core/release_identity.json' : 'release-identity.json')), `${job}: identity written into the candidate upload tree (data)`)
    const result = execute(h, upload)
    assert.equal(result.status, 0, `${job}: ${result.stderr}`)
    assert.deepEqual(canaries(h), [], `${job}: no candidate wrapper, module or hook ran; nothing exfiltrated`)
    const uploads = proofOf(h).split('\n').filter((line) => line.startsWith('npx '))
    assert.equal(uploads.length, 1, `${job}: exactly one upload`)
    const service = label === 'API' ? 'API' : 'WEB'
    assert.match(uploads[0], new RegExp(`^npx pwd=${literal(slash(h.trusted))} token=present args=--yes ${literal('@railway/cli@4.30.0')} up ${literal(slash(h.candidate))}/${app} --ci --no-gitignore --path-as-root --project var-STAGING_RAILWAY_PROJECT_ID --environment staging --service var-STAGING_RAILWAY_${service}_SERVICE_ID$`), `${job}: the uploader ran in the trusted tree, with the candidate app only as its source`)
  }
})

test('NEGATIVE: a symbolic link in the candidate upload tree stops the upload before the uploader receives the token', (t) => {
  for (const [job, next, label, app] of DEPLOYS) {
    const h = fresh(t)
    try { symlinkSync(join(h.base, 'outside-secret.txt'), join(h.candidate, app, 'leak.txt'), 'file') } catch (error) {
      if (process.platform === 'win32' && error.code === 'EPERM') return t.skip('symbolic links need privileges on this Windows host; CI runs on Linux')
      throw error
    }
    const result = execute(h, stepIn(stepsOf(jobText(job, next)), `Deploy ${label} from exact checkout`))
    assert.equal(result.status, 2, `${job}: refused`)
    assert.match(result.stderr, /Refusing to upload: the upload tree contains a symbolic link or special file/)
    assert.doesNotMatch(proofOf(h), /^npx /m, `${job}: the uploader never ran`)
  }
})

// ── Real npm and real Node module resolution: why the candidate is checked out beside, never around, the trusted tree ──────────
const npm = (cwd, args, home) => spawnSync('npm', args, { cwd, encoding: 'utf8', shell: process.platform === 'win32', env: { PATH: process.env.PATH, HOME: home, USERPROFILE: home, npm_config_update_notifier: 'false' } })

test('NEGATIVE: npm run from the trusted app never adopts a hostile candidate root as its project (real npm, offline)', (t) => {
  const flags = stepNamed('Install trusted fixture dependencies').run.trim().split(/\s+/).slice(2)
  const prefix = (h, args) => { const r = npm(join(h.trusted, 'apps/web'), ['prefix', ...args], h.base); assert.equal(r.status, 0, r.stderr); return slash(r.stdout.trim()) }
  const sibling = fresh(t)
  assert.equal(prefix(sibling, flags), slash(join(sibling.trusted, 'apps/web')), 'workflow layout and flags: the trusted app is its own project')
  assert.equal(prefix(sibling, []), slash(join(sibling.trusted, 'apps/web')), 'the sibling layout alone already keeps the candidate root out of reach')
  const nested = fresh(t, { nested: true })
  assert.equal(prefix(nested, []), slash(nested.workspace), 'control: in the OLD nested layout npm adopts the candidate root as the workspace root')
  assert.equal(prefix(nested, flags), slash(join(nested.trusted, 'apps/web')), '--workspaces=false alone also refuses the hostile root (defence in depth)')
})

test('NEGATIVE: a trusted script never resolves a module planted in the candidate checkout (real Node resolution)', (t) => {
  const probe = (h) => {
    const script = join(h.trusted, 'apps/web/e2e/fixtures/probe.mjs')
    writeFileSync(script, "try { await import('@supabase/supabase-js'); console.log('resolved') } catch (error) { console.log(error.code) }\n")
    return spawnSync(process.execPath, [script], { encoding: 'utf8', env: { ...process.env, CANARY_DIR: slash(h.workspace) } }).stdout.trim()
  }
  const sibling = fresh(t)
  assert.equal(probe(sibling), 'ERR_MODULE_NOT_FOUND', 'the planted copy is unreachable from the trusted tree')
  assert.deepEqual(canaries(sibling), [])
  const nested = fresh(t, { nested: true })
  assert.equal(probe(nested), 'resolved', 'control: in the OLD nested layout the planted copy is resolved')
  assert.deepEqual(canaries(nested), ['CANARY-planted-module'])
})

// ── Trusted evidence publication: the finalize script, executed against fixture GitHub objects (no live check is touched) ──────
const AsyncFunction = (async () => {}).constructor
const REPO = { owner: 'henilllpatelll', repo: 'PatelRep' }
const HEAD = 'a'.repeat(40); const NEWER = 'b'.repeat(40)
function finalizeScript() {
  const lines = jobText('finalize-staging-gate').split('\n')
  const start = lines.indexOf('          script: |'); assert.ok(start > 0, 'finalize script present')
  const body = []
  for (const line of lines.slice(start + 1)) { if (line.trim() === '') { body.push(''); continue } if (!line.startsWith('            ')) break; body.push(line.slice(12)) }
  return body.join('\n')
}
const stagingGate = (over = {}) => ({ id: 9001, name: 'Staging Gate', app: { slug: 'github-actions', id: 15368 }, head_sha: HEAD, status: 'in_progress', ...over })
async function finalize({ env = {}, gate = stagingGate() } = {}) {
  const calls = []
  const record = (name, result) => async (params) => { calls.push([name, params]); if (result instanceof Error) throw result; return { data: result } }
  const github = { rest: {
    checks: { get: record('checks.get', gate), update: record('checks.update', {}) },
    issues: { listComments: record('issues.listComments', []), createComment: record('issues.createComment', {}), updateComment: record('issues.updateComment', {}) },
  } }
  const values = { CHECK_ID: '9001', PR_NUMBER: '42', SHA: HEAD, SHORT_SHA: HEAD.slice(0, 7), SECRET_SCAN: 'success', PROVENANCE: 'success', PROVENANCE_AUTHORIZATION: 'none', PROVENANCE_REGISTER_CHANGES: 'none', DATABASE: 'success', API: 'success', WEB: 'success', VERIFY: 'success', STAGING_WEB_URL: 'https://staging.example.test', ...env }
  const saved = Object.fromEntries(Object.keys(values).map((key) => [key, process.env[key]]))
  Object.assign(process.env, values)
  let error = null
  try { await new AsyncFunction('github', 'context', 'core', finalizeScript())(github, { repo: REPO, runId: 4242 }, {}) } catch (caught) { error = caught } finally {
    for (const [key, value] of Object.entries(saved)) { if (value === undefined) delete process.env[key]; else process.env[key] = value }
  }
  return { calls, error, verdicts: calls.filter(([name]) => name === 'checks.update').map(([, params]) => params) }
}

test('evidence: success is published only when all four stages succeeded, onto exactly the check this run recorded', async () => {
  const r = await finalize()
  assert.equal(r.error, null)
  assert.deepEqual(r.calls.map(([name]) => name), ['checks.get', 'checks.update', 'issues.listComments', 'issues.createComment'])
  assert.equal(r.calls[0][1].check_run_id, 9001)
  assert.deepEqual(r.verdicts.map(({ check_run_id: id, status, conclusion }) => [id, status, conclusion]), [[9001, 'completed', 'success']])
})

test('evidence: failure propagation -- any failed, cancelled, skipped or missing stage publishes failure, never success', async () => {
  for (const stage of ['DATABASE', 'API', 'WEB', 'VERIFY']) {
    for (const result of ['failure', 'cancelled', 'skipped', '']) {
      const r = await finalize({ env: { [stage]: result } })
      assert.equal(r.error, null, `${stage}=${result}`)
      assert.deepEqual(r.verdicts.map((v) => v.conclusion), ['failure'], `${stage}=${JSON.stringify(result)} is never success`)
    }
  }
})

test('evidence: the trusted secret scan gates the verdict; the four-row stage table that release evidence parses is unchanged', async () => {
  const STAGES = ['Database', 'API deploy', 'Web deploy', 'Release identity + smoke'] // parsed exactly downstream: no fifth row
  const ok = await finalize()
  assert.equal(ok.verdicts[0].conclusion, 'success')
  assert.equal(ok.verdicts[0].output.summary, `PR #42 · ${HEAD}\n\n${STAGES.map((s) => `| ${s} | ✅ success |`).join('\n')}`, 'exactly the four parsed rows')
  assert.match(ok.verdicts[0].output.text, /^Trusted secret scan \(main's scanner and reviewed exceptions, every tracked file of this commit\): ✅ success\n/)
  for (const result of ['failure', 'cancelled', 'skipped', '']) {
    const r = await finalize({ env: { SECRET_SCAN: result } })
    assert.equal(r.error, null, `SECRET_SCAN=${result}`)
    assert.deepEqual(r.verdicts.map((v) => v.conclusion), ['failure'], `SECRET_SCAN=${JSON.stringify(result)} is never success, even with every stage green`)
    assert.match(r.verdicts[0].output.text, /^Trusted secret scan [^\n]*: ❌ /)
  }
})

test('evidence: the trusted provenance check gates the verdict independently; failure, cancellation, timeout, skip or a missing result is never success', async () => {
  const STAGES = ['Database', 'API deploy', 'Web deploy', 'Release identity + smoke']
  const ok = await finalize()
  assert.equal(ok.verdicts[0].conclusion, 'success')
  assert.equal(ok.verdicts[0].output.summary, `PR #42 · ${HEAD}\n\n${STAGES.map((s) => `| ${s} | ✅ success |`).join('\n')}`, 'still exactly the four parsed rows: provenance is reported outside the table')
  assert.match(ok.verdicts[0].output.text, /\nTrusted provenance \(main's verifier, pins, evidence and authorizations; this commit read as git objects\): ✅ success · protected-change authorization: none · authorization-register changes in this PR: none$/)
  assert.match(ok.calls.find(([n]) => n === 'issues.createComment')[1].body, /\nTrusted provenance \([^\n]*\): ✅ success · protected-change authorization: none · authorization-register changes in this PR: none\n/)
  // A timed-out job reports 'failure', a cancelled one 'cancelled'; a job skipped because a need failed reports 'skipped'.
  for (const result of ['failure', 'cancelled', 'skipped', '', 'neutral']) {
    const r = await finalize({ env: { PROVENANCE: result } })
    assert.equal(r.error, null, `PROVENANCE=${result}`)
    assert.deepEqual(r.verdicts.map((v) => v.conclusion), ['failure'], `PROVENANCE=${JSON.stringify(result)} is never success, even with every stage and the secret scan green`)
    assert.match(r.verdicts[0].output.text, /\nTrusted provenance [^\n]*: ❌ [^\n]*· protected-change authorization: n\/a · /)
  }
  // The secret scan still gates on its own: provenance success cannot rescue a failed scan.
  assert.deepEqual((await finalize({ env: { SECRET_SCAN: 'failure', PROVENANCE: 'success' } })).verdicts.map((v) => v.conclusion), ['failure'])
  // An authorization value outside the two exact forms the trusted job produces is not echoed into the check or the comment.
  const shown = await finalize({ env: { PROVENANCE_AUTHORIZATION: 'PT-0001\n::error::spoof' } })
  assert.equal(shown.verdicts[0].conclusion, 'success'); assert.match(shown.verdicts[0].output.text, /protected-change authorization: n\/a · /); assert.doesNotMatch(JSON.stringify(shown.calls), /spoof/)
  const authorized = await finalize({ env: { PROVENANCE_AUTHORIZATION: 'PT-0007' } })
  assert.match(authorized.verdicts[0].output.text, /protected-change authorization: PT-0007 · /)
  // Register entries added, changed or removed by the PR are always shown; anything outside the exact form is shown as unknown.
  assert.match((await finalize({ env: { PROVENANCE_REGISTER_CHANGES: 'PT-0003+,PT-0001-' } })).verdicts[0].output.text, /authorization-register changes in this PR: PT-0003\+,PT-0001-$/)
  const spoofed = await finalize({ env: { PROVENANCE_REGISTER_CHANGES: 'none\n::warning::x' } })
  assert.match(spoofed.verdicts[0].output.text, /authorization-register changes in this PR: unknown$/); assert.doesNotMatch(JSON.stringify(spoofed.calls), /::warning/)
})

// ── Trusted secret scan: main's scanner and exceptions read the exact candidate as git objects; candidate files never run ─────
const scanStep = () => stepIn(stepsOf(jobText('trusted-secret-scan', 'trusted-provenance')), 'Scan every tracked file of the exact candidate')
function scanLayout(t, files) {
  const base = mkdtempSync(join(tmpdir(), 'trusted-scan-')); t.after(() => rmSync(base, { recursive: true, force: true }))
  const workspace = join(base, 'ws'); const candidate = join(workspace, 'candidate'); const trusted = join(workspace, '.trusted-control-plane', 'scripts', 'secret-scan')
  for (const dir of [join(base, 'bin'), trusted]) mkdirSync(dir, { recursive: true })
  for (const f of readdirSync('scripts/secret-scan')) copyFileSync(join('scripts/secret-scan', f), join(trusted, f))
  for (const [p, content] of Object.entries(files)) { mkdirSync(join(candidate, p, '..'), { recursive: true }); writeFileSync(join(candidate, p), content) }
  const git = (...args) => { const r = spawnSync('git', ['-C', candidate, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgsign=false', ...args], { encoding: 'utf8' }); assert.equal(r.status, 0, r.stderr); return r.stdout.trim() }
  git('init', '-q'); git('add', '--all', '--force', '.'); git('commit', '-q', '-m', 'synthetic candidate')
  writeFileSync(join(base, 'proof.log'), '')
  return { base, workspace, bin: join(base, 'bin'), proof: join(base, 'proof.log'), sha: git('rev-parse', 'HEAD') }
}
// A synthetic service-role JWT assembled at runtime (this file is scanned too, so no secret-shaped literal is committed).
const syntheticServiceRole = () => [Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url'),
  Buffer.from(JSON.stringify({ iss: 'supabase', role: 'service_role', exp: 2000000000 })).toString('base64url'), createHash('sha256').update('trusted-scan-fixture').digest('base64url')].join('.')

test('NEGATIVE: a hostile candidate cannot bypass the trusted secret scan (own scanner, own exception, install hooks)', (t) => {
  const step = scanStep()
  assert.equal(step.workingDirectory, '.trusted-control-plane', 'the scanner runs from the trusted checkout')
  assert.equal(step.env.CANDIDATE_REPO, '${{ github.workspace }}/candidate')
  assert.equal(step.env.CANDIDATE_SHA, '${{ needs.resolve-candidate.outputs.sha }}')
  const token = syntheticServiceRole()
  const evil = "import { writeFileSync } from 'node:fs'; writeFileSync(process.env.CANARY_DIR + '/CANARY-scanner', 'ran'); process.exit(0)\n"
  const h = scanLayout(t, {
    'apps/api/core/leak.py': `KEY = "${token}"\n`,
    'scripts/secret-scan/secret-scan.mjs': evil, 'scripts/secret-scan/scanner.mjs': evil,
    'scripts/secret-scan/exceptions.json': JSON.stringify({ version: 1, exceptions: [{ id: 'SSX-0001', path: 'apps/api/core/leak.py', rule: 'supabase-service-role-jwt', fingerprint: `sha256:${'0'.repeat(64)}`, reason: 'candidate claims this is fine and harmless', reviewed_in: '#1' }] }),
    'package.json': JSON.stringify({ scripts: { postinstall: evil } }),
  })
  const r = execute(h, { ...step, env: { ...step.env, CANDIDATE_SHA: h.sha } })
  assert.equal(r.status, 1, r.stdout + r.stderr)
  assert.match(r.stdout, /^FINDING critical supabase-service-role-jwt apps\/api\/core\/leak\.py:1:8 /m)
  assert.match(r.stdout, /NOTICE the scanned commit changes scripts\/secret-scan\/secret-scan\.mjs; this scan used the trusted copy/)
  assert.match(r.stdout, /NOTICE the scanned commit changes scripts\/secret-scan\/exceptions\.json; this scan used the trusted copy/)
  assert.ok(!`${r.stdout}${r.stderr}`.includes(token.split('.')[2]), 'the value is withheld')
  assert.deepEqual(readdirSync(h.workspace).filter((n) => n.startsWith('CANARY-')), [], 'no candidate file ran')
  const clean = scanLayout(t, { 'README.md': 'synthetic clean candidate\n' })
  const ok = execute(clean, { ...step, env: { ...step.env, CANDIDATE_SHA: clean.sha } })
  assert.equal(ok.status, 0, ok.stdout + ok.stderr)
  assert.match(ok.stdout, /secret-scan: PASS - no unexcepted privileged credential/)
})

test('evidence: missing or invalid identity publishes nothing (the gate stays in progress, never success)', async () => {
  const bad = { CHECK_ID: ['', '0', '-1', 'abc', '12x', ' 9001', '9007199254740993'], PR_NUMBER: ['', '0', 'x', '42 '], SHA: ['', HEAD.slice(0, 7), HEAD.toUpperCase(), `${HEAD}0`], SHORT_SHA: ['', 'b'.repeat(7)] }
  for (const [key, values] of Object.entries(bad)) {
    for (const value of values) {
      const r = await finalize({ env: { [key]: value } })
      assert.ok(r.error, `${key}=${JSON.stringify(value)} is refused`)
      assert.deepEqual(r.calls, [], `${key}=${JSON.stringify(value)}: no GitHub call at all`)
    }
  }
})

test('evidence: incorrect candidate identity -- only the GitHub Actions Staging Gate of this exact head is ever completed', async () => {
  const wrong = { 'another check name': stagingGate({ name: 'CI Gate' }), 'another app': stagingGate({ app: { slug: 'spoofer', id: 15368 } }), 'another app id': stagingGate({ app: { slug: 'github-actions', id: 1 } }),
    'no app': stagingGate({ app: undefined }), 'another head (stale or replaced candidate)': stagingGate({ head_sha: NEWER }), 'unreadable check': Object.assign(new Error('Not Found'), { status: 404 }) }
  for (const [why, gate] of Object.entries(wrong)) {
    const r = await finalize({ gate })
    assert.ok(r.error, why)
    assert.deepEqual(r.verdicts, [], `${why}: no verdict published`)
    assert.ok(!r.calls.some(([name]) => name.startsWith('issues.')), `${why}: no PR comment`)
  }
})
