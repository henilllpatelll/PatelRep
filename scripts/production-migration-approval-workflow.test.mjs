// Phase 0.2 Phase E (PR-A): workflow contract for the independent production migration approval boundary and the
// repository-wide production database credential isolation (checkProductionDatabaseCredentials). Every boundary has a mutation
// of the real workflow text that must be reported with its exact code.
import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import test from 'node:test'

import { checkProductionDatabaseCredentials, checkTrustedAppAutomation, splitJobs, splitSteps } from './trusted-app-automation-contract.mjs'

const read = (file) => readFileSync(file, 'utf8').replace(/\r\n/g, '\n')
const ALL = Object.fromEntries(readdirSync('.github/workflows').filter((f) => /\.ya?ml$/.test(f)).map((f) => [f, read(`.github/workflows/${f}`)]))
const release = ALL['production-release.yml']
const rollback = ALL['production-rollback.yml']
const job = (text, name) => splitJobs(text).find((j) => j.name === name)?.body ?? assert.fail(`job ${name} exists`)
const jobIf = (text, name) => (job(text, name).match(/\n {4}if: (.+)\n/) ?? [])[1] ?? ''

test('the production database credential contract holds for every workflow (and the App contract still holds)', () => {
  assert.deepEqual(checkProductionDatabaseCredentials(ALL), [])
  assert.deepEqual(checkTrustedAppAutomation(ALL), [])
})

test('the migrate job is the only database mutation path: approval environment, owner only, first attempt, trusted checkout', () => {
  const migrate = job(release, 'production-db-migrate')
  assert.match(migrate, /\n {4}environment: production-migration-approval\n/)
  assert.equal(jobIf(release, 'production-db-migrate'), "(needs.production-db-preflight.outputs.pending == 'true' || needs.production-db-preflight.outputs.schema_verification == 'missing') && needs.release-recording-preflight.result == 'success'")
  const steps = splitSteps(migrate)
  assert.match(steps[0], /^ {6}- name: Require the repository owner for this attempt\n/)
  assert.doesNotMatch(steps[0], /AUTOMATED|patelrep-release-engineer/)
  assert.match(steps[1], /test "\$GITHUB_REF" = refs\/heads\/main\n {10}test "\$GITHUB_RUN_ATTEMPT" = 1 \|\|/)
  assert.match(steps[2], /uses: actions\/checkout@v7\n {8}with:\n {10}ref: \$\{\{ github\.sha \}\}\n {10}fetch-depth: 0\n {10}persist-credentials: false/)
  assert.equal(Object.values(ALL).reduce((n, text) => n + (text.match(/^ {4}environment: production-migration-approval$/gm) ?? []).length, 0), 1, 'exactly one job anywhere binds the approval environment')
  assert.equal((release.match(/secrets\.PRODUCTION_MIGRATION_DATABASE_URL \}\}/g) ?? []).length, 6, 'three uses in the migrate job (boundary, read-only contracts, record); emptiness probes in eligibility, preflight and gate')
})

test('the preflight and the gate are read-only evidence jobs on trusted main; the API deploy depends only on the gate', () => {
  for (const name of ['production-db-preflight', 'production-migration-gate']) {
    const body = job(release, name)
    assert.match(body, /\n {4}environment: production-migration-evidence\n/)
    assert.match(body, /PRODUCTION_SUPABASE_DB_URL: \$\{\{ secrets\.PRODUCTION_EVIDENCE_DATABASE_URL \}\}/)
    assert.ok(body.indexOf('test "$GITHUB_REF" = refs/heads/main') < body.indexOf('uses: actions/checkout@v7'))
    assert.doesNotMatch(body, /target_sha \}\}\n {10}fetch-depth|git checkout --detach|setup-cli|npm |npx /)
  }
  assert.match(job(release, 'production-db-preflight'), /run: node scripts\/production-migration-boundary\.mjs preflight/)
  assert.match(job(release, 'production-migration-gate'), /run: node scripts\/production-migration-boundary\.mjs gate/)
  assert.match(job(release, 'production-migration-gate'), /\n {4}needs: \[resolve-and-verify-eligibility, production-db-preflight, production-db-migrate\]\n/)
  assert.equal(jobIf(release, 'production-migration-gate'), "${{ !cancelled() && needs.resolve-and-verify-eligibility.outputs.eligible == 'true' && needs.production-db-preflight.result == 'success' }}")
  const gate = job(release, 'production-migration-gate')
  for (const name of ['PREFLIGHT_RESULT: ${{ needs.production-db-preflight.result }}', 'MIGRATE_RESULT: ${{ needs.production-db-migrate.result }}', 'MIGRATE_RUN_ATTEMPT', 'PREFLIGHT_RUN_ATTEMPT', 'MIGRATE_POST_HISTORY_FINGERPRINT']) assert.ok(gate.includes(name), name)
  assert.match(job(release, 'deploy-api'), /\n {4}needs: \[resolve-and-verify-eligibility, compute-version, release-recording-preflight, production-migration-gate\]\n/)
})

test('deploy-api requires fresh gate evidence from this attempt before it checks out or deploys anything', () => {
  const api = job(release, 'deploy-api')
  const steps = splitSteps(api)
  assert.match(steps[1], /- name: Require fresh production migration gate evidence from this attempt/)
  assert.match(steps[1], /case "\$GATE_STATE" in applied_verified\|none_pending_verified\) ;; \*\)/)
  assert.match(steps[1], /test "\$GATE_RUN_ATTEMPT" = "\$GITHUB_RUN_ATTEMPT" \|\|/)
  assert.match(steps[1], /if \[ "\$age" -lt -60 \] \|\| \[ "\$age" -gt 1800 \]; then/)
  assert.match(steps[2], /uses: actions\/checkout@v7/)
  assert.doesNotMatch(api, /secrets\.PRODUCTION_(MIGRATION|EVIDENCE|SUPABASE)_DATABASE_URL|secrets\.PRODUCTION_SUPABASE_DB_URL/)
})

test('Web deployment and release recording stay downstream of the verified API deployment', () => {
  assert.match(jobIf(release, 'deploy-web'), /needs\.deploy-api\.result == 'success'/)
  assert.match(jobIf(release, 'verify-production-release'), /needs\.deploy-api\.result == 'success' && needs\.deploy-web\.result == 'success'/)
  assert.match(jobIf(release, 'tag-and-release'), /needs\.verify-production-release\.result == 'success'/)
  for (const name of ['deploy-web', 'verify-production-release', 'tag-and-release']) assert.doesNotMatch(jobIf(release, name), /production-db-|production-migration-gate|'skipped'/)
  assert.ok(job(release, 'production-release-evidence').includes('- production-migration-gate'), 'the ledger waits for the gate')
})

test('the rollback holds no migration-capable credential and no approval environment; compatibility is read-only', () => {
  assert.doesNotMatch(rollback, /environment: production-migration-approval|supabase\/setup-cli|production-migration-apply-workspace|production-migration-boundary\.mjs apply/)
  assert.equal((rollback.match(/secrets\.PRODUCTION_MIGRATION_DATABASE_URL \}\}/g) ?? []).length, 2, 'only the emptiness probes (production job, evidence job) name the mutation credential')
  assert.match(job(rollback, 'compatibility-check'), /\n {4}environment: production-migration-evidence\n/)
  for (const name of ['deploy-api', 'deploy-web', 'verify-rollback']) assert.doesNotMatch(job(rollback, name), /DATABASE_URL|SUPABASE_DB_URL/)
  // A silently skipped boundary (exit 0 without a verdict) cannot pass: the next step requires the exact trusted verdict.
  const compatibility = job(rollback, 'compatibility-check')
  assert.match(compatibility, /- id: compatibility\n {8}name: [^\n]+\n {8}run: node scripts\/production-migration-boundary\.mjs rollback-compatibility/)
  assert.match(compatibility, /VERDICT: \$\{\{ steps\.compatibility\.outputs\.verdict \}\}[\s\S]*run: test "\$VERDICT" = clean && test "\$VERDICT_TARGET" = "\$TARGET_SHA"/)
  const audit = job(ALL['production-migration-evidence.yml'], 'audit')
  assert.ok(audit.indexOf('run: test "$VERDICT" = verified') > audit.indexOf('evidence-role-check') && audit.indexOf('run: test "$VERDICT" = verified') < audit.indexOf('audit-production-migration-evidence.mjs'))
})

test('every production database step runs trusted main\'s boundary or the trusted audit (no other script sees a database URL)', () => {
  for (const [file, text] of Object.entries(ALL)) {
    for (const j of splitJobs(text)) {
      for (const step of splitSteps(j.body)) {
        if (!/^ {10}PRODUCTION_SUPABASE_DB_URL: \$\{\{ secrets\./m.test(step)) continue
        const run = (step.match(/^ {8}run: (.+)$/m) ?? [])[1] ?? ''
        assert.ok(['node scripts/production-migration-boundary.mjs preflight', 'node scripts/production-migration-boundary.mjs apply', 'node scripts/production-migration-boundary.mjs gate',
          'node scripts/production-migration-boundary.mjs rollback-compatibility', 'node scripts/production-migration-boundary.mjs evidence-role-check',
          'node scripts/audit-production-migration-evidence.mjs --report production-migration-evidence-report.json',
          'node scripts/production-migration-boundary.mjs schema-record', 'node scripts/production-migration-boundary.mjs review-evidence',
          'psql --set ON_ERROR_STOP=1 --single-transaction "$PRODUCTION_SUPABASE_DB_URL" --command \'SET TRANSACTION READ ONLY\' --file scripts/schema-contracts.sql'].includes(run), `${file}/${j.name}: ${run}`)
      }
    }
  }
})

// ---- Phase 0.2 Phase E (PR-A v5): F1 durable schema verification, F4 review evidence --------------------------------------

test('F1: the approval-gated job runs the contracts read-only, records only after they pass, and uploads exactly the record', () => {
  const migrate = job(release, 'production-db-migrate')
  assert.match(migrate, /\n {4}name: Apply production migrations or verify the production schema\n/)
  const steps = splitSteps(migrate)
  const index = (pattern) => steps.findIndex((step) => pattern.test(step))
  const boundary = index(/run: node scripts\/production-migration-boundary\.mjs apply/)
  const contracts = index(/- id: contracts\n/)
  const record = index(/run: node scripts\/production-migration-boundary\.mjs schema-record/)
  const upload = index(/uses: actions\/upload-artifact@v7/)
  const bind = index(/- name: Bind the record artifact to this job\n/)
  assert.ok(boundary > 0 && boundary < contracts && contracts < record && record < upload && upload + 1 === bind && bind === steps.length - 1, 'boundary -> contracts -> record -> upload -> bind')
  // Review M-1: the producer annotates its OWN check run with the artifact id and digest of its upload (env-passed, validated).
  assert.match(steps[upload], /^ {6}- id: upload\n/)
  assert.match(steps[bind], /ARTIFACT_ID: \$\{\{ steps\.upload\.outputs\.artifact-id \}\}\n {10}ARTIFACT_DIGEST: \$\{\{ steps\.upload\.outputs\.artifact-digest \}\}/)
  assert.ok(steps[bind].includes('[[ "$ARTIFACT_DIGEST" =~ ^[0-9a-f]{64}$ ]]'), 'the digest is validated before it is written')
  assert.ok(steps[bind].includes('echo "::notice title=production-schema-verification::artifact=$ARTIFACT_ID digest=sha256:$ARTIFACT_DIGEST"'))
  const script = steps[bind].split('\n').filter((line) => /^ {10}\S/.test(line) && !/^ {10}[A-Z_]+: /.test(line))
  assert.ok(script.length >= 2, 'the script lines were found')
  for (const line of script) assert.doesNotMatch(line, /\$\{\{/, 'no expression interpolation in the script (inputs only through env)')
  // Nothing in the release workflow may write check runs (an annotation could otherwise be forged by another job).
  assert.doesNotMatch(release, /^\s+checks:\s*write\s*$|write-all/m)
  assert.match(steps[contracts], /run: psql --set ON_ERROR_STOP=1 --single-transaction "\$PRODUCTION_SUPABASE_DB_URL" --command 'SET TRANSACTION READ ONLY' --file scripts\/schema-contracts\.sql\n/)
  for (const step of [steps[contracts], steps[record], steps[upload]]) assert.doesNotMatch(step, /\n {8}(if|continue-on-error):/, 'no step after the mutation may run on failure or soft-fail')
  assert.match(steps[record], /SCHEMA_CONTRACTS_OUTCOME: \$\{\{ steps\.contracts\.outcome \}\}/)
  assert.match(steps[record], /SCHEMA_MODE: \$\{\{ steps\.boundary\.outputs\.mode \}\}/)
  assert.match(steps[record], /SCHEMA_EXPECTED_HISTORY_FINGERPRINT: \$\{\{ steps\.boundary\.outputs\.history_fingerprint \}\}/)
  assert.match(steps[upload], /name: production-schema-verification\n {10}path: \$\{\{ runner\.temp \}\}\/production-schema-verification\/production-schema-verification\.json\n {10}if-no-files-found: error\n {10}retention-days: 90$/)
  for (const output of ['schema_state', 'schema_history_fingerprint', 'schema_contracts_sha256', 'schema_database_identity', 'schema_run_attempt']) {
    assert.match(migrate, new RegExp(`\\n {6}${output}: \\$\\{\\{ steps\\.record\\.outputs\\.${output} \\}\\}\\n`))
  }
  // Exactly one place uploads the record name; nothing else in any workflow can produce it.
  assert.equal(Object.values(ALL).reduce((n, text) => n + (text.match(/name: production-schema-verification\n/g) ?? []).length, 0), 1)
})

test('F1: the preflight publishes the schema state and database identity; the gate re-reads records with the job token', () => {
  const pre = job(release, 'production-db-preflight')
  assert.match(pre, /\n {6}schema_verification: \$\{\{ steps\.boundary\.outputs\.schema_verification \}\}\n/)
  assert.match(pre, /\n {6}database_identity: \$\{\{ steps\.boundary\.outputs\.database_identity \}\}\n/)
  const gate = job(release, 'production-migration-gate')
  for (const name of ['GH_TOKEN: ${{ github.token }}', 'PREFLIGHT_SCHEMA_VERIFICATION: ${{ needs.production-db-preflight.outputs.schema_verification }}', 'PREFLIGHT_DATABASE_IDENTITY: ${{ needs.production-db-preflight.outputs.database_identity }}',
    'MIGRATE_SCHEMA_STATE: ${{ needs.production-db-migrate.outputs.schema_state }}', 'MIGRATE_SCHEMA_DATABASE_IDENTITY: ${{ needs.production-db-migrate.outputs.schema_database_identity }}',
    'MIGRATE_SCHEMA_CONTRACTS_SHA256: ${{ needs.production-db-migrate.outputs.schema_contracts_sha256 }}', 'MIGRATE_SCHEMA_HISTORY_FINGERPRINT: ${{ needs.production-db-migrate.outputs.schema_history_fingerprint }}',
    'MIGRATE_SCHEMA_RUN_ATTEMPT: ${{ needs.production-db-migrate.outputs.schema_run_attempt }}']) assert.ok(gate.includes(name), name)
  assert.match(release, /\npermissions:\n {2}contents: read\n {2}actions: read\n/, 'artifact lookups need only actions: read')
})

test('F4: review evidence runs trusted main in the evidence environment, passes inputs through env, and is never consumed', () => {
  const evidence = ALL['production-migration-evidence.yml']
  const audit = job(evidence, 'audit')
  const steps = splitSteps(audit)
  const review = steps.find((step) => /review-evidence/.test(step) && /run: /.test(step))
  assert.match(review, /if: inputs\.candidate_sha != ''\n {8}run: node scripts\/production-migration-boundary\.mjs review-evidence\n/)
  assert.match(review, /TARGET_SHA: \$\{\{ inputs\.candidate_sha \}\}/)
  assert.match(review, /PRODUCTION_SUPABASE_DB_URL: \$\{\{ secrets\.PRODUCTION_EVIDENCE_DATABASE_URL \}\}/)
  assert.ok(audit.indexOf('run: test "$VERDICT" = verified') < audit.indexOf('review-evidence'), 'the role is verified first')
  for (const step of steps) assert.doesNotMatch(step.replace(/^ {10}[A-Z_]+: \$\{\{ inputs\.[a-z_]+ \}\}$/gm, ''), /\$\{\{ inputs\./, 'inputs reach scripts only through env')
  // No workflow downloads the review evidence, and nothing but this job uploads it.
  for (const [file, text] of Object.entries(ALL)) {
    assert.doesNotMatch(text, /download-artifact[\s\S]{0,200}production-migration-review-evidence|gh run download[^\n]*production-migration-review-evidence/, file)
  }
  assert.equal(Object.values(ALL).reduce((n, text) => n + (text.match(/name: production-migration-review-evidence\n/g) ?? []).length, 0), 1)
})

// ---- credential contract mutations -----------------------------------------------------------------------------------------

const MIGRATE_GUARD = /( {6}# Phase 0\.2 Phase E \(PR-A\): only the repository owner's own dispatch[^\n]*\n {6}#[^\n]*\n)? {6}- name: Require the repository owner for this attempt\n(?: {8,}.*\n)+/
const AUTO_GUARD_TEXT = `      - name: Require an authorized initiator for this attempt
        env:
          TRIGGERING_ACTOR: \${{ github.triggering_actor }}
          OWNER: \${{ github.repository_owner }}
          AUTOMATED: \${{ inputs.automation_source_run_id != '' }}
          RUN_ATTEMPT: \${{ github.run_attempt }}
        run: |
          test -n "$OWNER"
          if [ "$TRIGGERING_ACTOR" = "$OWNER" ]; then exit 0; fi
          if [ "$AUTOMATED" = true ] && [ "$TRIGGERING_ACTOR" = "patelrep-release-engineer[bot]" ] && [ "$RUN_ATTEMPT" = 1 ]; then exit 0; fi
          echo "::error::Only the repository owner (or, in automated mode, the Release Engineer App) may start or re-run this production job."
          exit 1
`
const inJob = (text, name, from, to) => {
  const body = job(text, name)
  assert.ok(body.includes(from), `${name} contains the mutation anchor`)
  return text.replace(body, body.replace(from, to))
}
const MUTATIONS = [
  ['mutation credential used by the API deploy', (w) => ({ ...w, 'production-release.yml': inJob(w['production-release.yml'], 'deploy-api', '          RAILWAY_TOKEN: ${{ secrets.PRODUCTION_RAILWAY_TOKEN }}\n', '          RAILWAY_TOKEN: ${{ secrets.PRODUCTION_RAILWAY_TOKEN }}\n          DB: ${{ secrets.PRODUCTION_MIGRATION_DATABASE_URL }}\n') }), ['MIGRATION_CREDENTIAL_ENVIRONMENT:production-release.yml/deploy-api', 'MIGRATION_CREDENTIAL_INVENTORY']],
  ['mutation credential in the read-only rollback check', (w) => ({ ...w, 'production-rollback.yml': w['production-rollback.yml'].replace('PRODUCTION_SUPABASE_DB_URL: ${{ secrets.PRODUCTION_EVIDENCE_DATABASE_URL }}', 'PRODUCTION_SUPABASE_DB_URL: ${{ secrets.PRODUCTION_MIGRATION_DATABASE_URL }}') }), ['EVIDENCE_CREDENTIAL_INVENTORY', 'MIGRATION_CREDENTIAL_ENVIRONMENT:production-rollback.yml/compatibility-check', 'MIGRATION_CREDENTIAL_INVENTORY']],
  ['legacy write credential restored in the gate', (w) => ({ ...w, 'production-release.yml': inJob(w['production-release.yml'], 'production-migration-gate', 'PRODUCTION_SUPABASE_DB_URL: ${{ secrets.PRODUCTION_EVIDENCE_DATABASE_URL }}', 'PRODUCTION_SUPABASE_DB_URL: ${{ secrets.PRODUCTION_SUPABASE_DB_URL }}') }), ['EVIDENCE_CREDENTIAL_INVENTORY', 'LEGACY_DB_CREDENTIAL:production-release.yml/production-migration-gate']],
  ['repository-level fallback to the legacy credential', (w) => ({ ...w, 'production-release.yml': inJob(w['production-release.yml'], 'production-db-migrate', 'PRODUCTION_SUPABASE_DB_URL: ${{ secrets.PRODUCTION_MIGRATION_DATABASE_URL }}\n          PRODUCTION_SUPABASE_URL', 'PRODUCTION_SUPABASE_DB_URL: ${{ secrets.PRODUCTION_MIGRATION_DATABASE_URL || secrets.PRODUCTION_SUPABASE_DB_URL }}\n          PRODUCTION_SUPABASE_URL') }), ['LEGACY_DB_CREDENTIAL:production-release.yml/production-db-migrate']],
  ['evidence credential used in the production environment', (w) => ({ ...w, 'production-release.yml': inJob(w['production-release.yml'], 'deploy-web', '          RAILWAY_TOKEN: ${{ secrets.PRODUCTION_RAILWAY_TOKEN }}\n', '          RAILWAY_TOKEN: ${{ secrets.PRODUCTION_RAILWAY_TOKEN }}\n          RO: ${{ secrets.PRODUCTION_EVIDENCE_DATABASE_URL }}\n') }), ['EVIDENCE_CREDENTIAL_ENVIRONMENT:production-release.yml/deploy-web', 'EVIDENCE_CREDENTIAL_INVENTORY']],
  ['a second job binds the approval environment', (w) => ({ ...w, 'ci.yml': w['ci.yml'].replace('\njobs:\n', '\njobs:\n  sneaky:\n    runs-on: ubuntu-latest\n    environment: production-migration-approval\n    steps:\n      - run: "true"\n') }), ['APPROVAL_ENVIRONMENT_SPREAD', 'MIGRATION_JOB_NOT_OWNER_ONLY:ci.yml/sneaky', 'MIGRATION_JOB_REUSABLE:ci.yml/sneaky']],
  ['an unreviewed job binds the evidence environment', (w) => ({ ...w, 'ci.yml': w['ci.yml'].replace('\njobs:\n', '\njobs:\n  sneaky:\n    runs-on: ubuntu-latest\n    environment: production-migration-evidence\n    steps:\n      - run: "true"\n') }), ['EVIDENCE_ENVIRONMENT_SPREAD:ci.yml/sneaky']],
  ['the migrate job checks out the release candidate', (w) => ({ ...w, 'production-release.yml': inJob(w['production-release.yml'], 'production-db-migrate', 'ref: ${{ github.sha }}', 'ref: ${{ needs.resolve-and-verify-eligibility.outputs.target_sha }}') }), ['DB_JOB_UNTRUSTED_CHECKOUT:production-release.yml/production-db-migrate']],
  ['the preflight checkout keeps credentials', (w) => ({ ...w, 'production-release.yml': inJob(w['production-release.yml'], 'production-db-preflight', '          persist-credentials: false\n', '          persist-credentials: true\n') }), ['DB_JOB_UNTRUSTED_CHECKOUT:production-release.yml/production-db-preflight']],
  ['a second checkout path for candidate files', (w) => ({ ...w, 'production-release.yml': inJob(w['production-release.yml'], 'production-migration-gate', '          persist-credentials: false\n', '          persist-credentials: false\n          path: candidate\n') }), ['DB_JOB_UNTRUSTED_CHECKOUT:production-release.yml/production-migration-gate']],
  ['a package install in the migrate job', (w) => ({ ...w, 'production-release.yml': inJob(w['production-release.yml'], 'production-db-migrate', '      - id: boundary\n', '      - run: npm ci\n      - id: boundary\n') }), ['DB_JOB_TOOLCHAIN:production-release.yml/production-db-migrate']],
  ['package-manager caching from the candidate', (w) => ({ ...w, 'production-rollback.yml': inJob(w['production-rollback.yml'], 'compatibility-check', '          package-manager-cache: false\n', '') }), ['DB_JOB_TOOLCHAIN:production-rollback.yml/compatibility-check']],
  ['a candidate script executed in the gate', (w) => ({ ...w, 'production-release.yml': inJob(w['production-release.yml'], 'production-migration-gate', 'run: node scripts/production-migration-boundary.mjs gate', 'run: node candidate/scripts/production-migration-boundary.mjs gate') }), ['DB_JOB_CANDIDATE_EXECUTION:production-release.yml/production-migration-gate']],
  ['a working directory override in the preflight', (w) => ({ ...w, 'production-release.yml': inJob(w['production-release.yml'], 'production-db-preflight', '        run: node scripts/production-migration-boundary.mjs preflight\n', '        working-directory: candidate\n        run: node scripts/production-migration-boundary.mjs preflight\n') }), ['DB_JOB_CANDIDATE_EXECUTION:production-release.yml/production-db-preflight']],
  ['the migrate job admits the App', (w) => ({ ...w, 'production-release.yml': inJob(w['production-release.yml'], 'production-db-migrate', job(w['production-release.yml'], 'production-db-migrate').match(MIGRATE_GUARD)[0], AUTO_GUARD_TEXT) }), ['MIGRATION_JOB_NOT_OWNER_ONLY:production-release.yml/production-db-migrate']],
  ['the first-attempt rule removed', (w) => ({ ...w, 'production-release.yml': inJob(w['production-release.yml'], 'production-db-migrate', '          test "$GITHUB_RUN_ATTEMPT" = 1 || { echo "::error::Production migrations are applied only in the first attempt of a run. Dispatch a new release."; exit 1; }\n', '') }), ['MIGRATION_JOB_REUSABLE:production-release.yml/production-db-migrate']],
  ['a soft failure in the gate', (w) => ({ ...w, 'production-release.yml': inJob(w['production-release.yml'], 'production-migration-gate', '        run: node scripts/production-migration-boundary.mjs gate\n', '        continue-on-error: true\n        run: node scripts/production-migration-boundary.mjs gate\n') }), ['DB_JOB_SOFT_FAILURE:production-release.yml/production-migration-gate']],
  ['a probe that leaks instead of testing emptiness', (w) => ({ ...w, 'production-release.yml': inJob(w['production-release.yml'], 'production-db-preflight', '          test -z "$LEGACY_CREDENTIAL_PROBE" ||', '          echo "$LEGACY_CREDENTIAL_PROBE" ||') }), ['LEGACY_DB_CREDENTIAL:production-release.yml/production-db-preflight', 'MIGRATION_CREDENTIAL_ENVIRONMENT:production-release.yml/production-db-preflight', 'MIGRATION_CREDENTIAL_INVENTORY']],
  ['a probe whose variable names lie about the secret', (w) => ({ ...w, 'production-release.yml': inJob(w['production-release.yml'], 'resolve-and-verify-eligibility', 'MUTATION_CREDENTIAL_PROBE: ${{ secrets.PRODUCTION_MIGRATION_DATABASE_URL }}', 'MUTATION_CREDENTIAL_PROBE: ${{ secrets.PRODUCTION_SUPABASE_DB_URL }}') }), ['EVIDENCE_CREDENTIAL_ENVIRONMENT:production-release.yml/resolve-and-verify-eligibility', 'EVIDENCE_CREDENTIAL_INVENTORY', 'LEGACY_DB_CREDENTIAL:production-release.yml/resolve-and-verify-eligibility', 'LEGACY_PROBE_MISSING:production-release.yml/resolve-and-verify-eligibility']],
  ['the production job stops probing for the legacy credential', (w) => ({ ...w, 'production-release.yml': inJob(w['production-release.yml'], 'resolve-and-verify-eligibility', '          LEGACY_CREDENTIAL_PROBE: ${{ secrets.PRODUCTION_SUPABASE_DB_URL }}\n', '') }), ['LEGACY_PROBE_MISSING:production-release.yml/resolve-and-verify-eligibility']],
  ['a candidate tree materialized with git in a database job', (w) => ({ ...w, 'production-release.yml': inJob(w['production-release.yml'], 'production-migration-gate', '      - id: boundary\n', '      - run: git checkout "$TARGET_SHA" -- scripts\n      - id: boundary\n') }), ['DB_JOB_CANDIDATE_EXECUTION:production-release.yml/production-migration-gate']],
  ['another SQL file fed to psql with the mutation credential', (w) => ({ ...w, 'production-release.yml': inJob(w['production-release.yml'], 'production-db-migrate', '--file scripts/schema-contracts.sql', '--file supabase/migrations/999_x.sql') }), ['DB_JOB_CANDIDATE_EXECUTION:production-release.yml/production-db-migrate']],
  ['a workflow-level env exposes the evidence credential', (w) => ({ ...w, 'production-migration-evidence.yml': w['production-migration-evidence.yml'].replace('\njobs:\n', '\nenv:\n  RO: ${{ secrets.PRODUCTION_EVIDENCE_DATABASE_URL }}\n\njobs:\n') }), ['DB_CREDENTIAL_OUTSIDE_STEPS:production-migration-evidence.yml']],
  ['the evidence audit moved back to the production environment', (w) => ({ ...w, 'production-migration-evidence.yml': w['production-migration-evidence.yml'].replace('    environment: production-migration-evidence\n', '    environment: production\n') }), ['EVIDENCE_CREDENTIAL_ENVIRONMENT:production-migration-evidence.yml/audit']],
]

for (const [name, mutate, expected] of MUTATIONS) {
  test(`PR-A credential mutation is detected: ${name}`, () => {
    assert.deepEqual(checkProductionDatabaseCredentials(mutate(ALL)), [...expected].sort())
  })
}
