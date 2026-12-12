// Phase 0.2 Phase E (PR-B): repository-wide contract for the PatelRep Release Engineer GitHub App credential.
// Pure and offline: it reads workflow TEXT and returns stable problem codes (empty = the contract holds). The tests feed it the
// real .github/workflows/* and mutated copies, so every boundary below has a mutation that must be detected.
//
// Boundaries:
//   * the App key lives only in the main-only `trusted-app-automation` environment, under ONE name (RELEASE_ENGINEER_APP_PRIVATE_KEY);
//     the retired repository-level name is never referenced again (no fallback);
//   * the consumer inventory is exact (file -> job -> number of token steps);
//   * every consumer job binds exactly that environment and its FIRST step proves the exact repository, refs/heads/main, the exact
//     workflow file ref on main and the expected event, before any checkout or credential;
//   * the key is used only as the private-key input of actions/create-github-app-token@v3, never with continue-on-error, and each
//     token is narrowed to the exact expected permissions;
//   * no checkout in a consumer job persists credentials or receives a token; non-candidate checkouts use a trusted ref; candidate
//     worktrees are data only (only the trusted publisher runs there) and no package manager runs in a consumer job;
//   * nothing else binds `trusted-app-automation`; the Release Recorder credential stays exactly where it is (untouched);
//   * a manual production release/rollback requires the repository owner in the first, unprivileged job.
//
// Phase 0.2 Phase E (PR-A) adds checkProductionDatabaseCredentials (same parser, separate entry point): the production migration
// mutation credential is referenced only by the one approval-gated migrate job, the read-only evidence credential only by the
// reviewed evidence jobs in their own environment, the legacy write-capable name only by emptiness probes, and every job in those
// environments runs trusted main's checkout only (no candidate checkout, package manager, local action or other directory).

export const TRUSTED_APP_ENVIRONMENT = 'trusted-app-automation'
export const APP_KEY_SECRET = 'RELEASE_ENGINEER_APP_PRIVATE_KEY'
export const RETIRED_SECRETS = Object.freeze(['PATELREP_APP_PRIVATE_KEY'])
export const RECORDER_SECRET = 'RELEASE_RECORDER_APP_PRIVATE_KEY'
const REPOSITORY = 'henilllpatelll/PatelRep'

const CW = ['contents', 'pull-requests']
/** file -> job -> the exact permission set of each token step, in order. */
export const EXPECTED_CONSUMERS = Object.freeze({
  'autonomous-feature-builder.yml': { publish: [CW] },
  // F3 (owner decision 2026-12-03): no token may carry `workflows`; workflow changes are owner-applied only.
  'claude-release-engineer.yml': { publish: [CW] },
  'claude-release-engineer-auto-merge.yml': { merge: [CW] },
  'claude-release-engineer-production-request.yml': { 'request-release': [['actions']] },
  'dependency-orchestrator.yml': { execute: [CW, ['actions']], merge: [CW] },
  'production-auto-rollback-request.yml': { 'request-rollback': [['actions']] },
})
/** file -> the exact event check line of the proof step. */
export const EXPECTED_EVENT_CHECK = Object.freeze({
  'autonomous-feature-builder.yml': 'test "$GITHUB_EVENT_NAME" = workflow_dispatch',
  'claude-release-engineer.yml': 'case "$GITHUB_EVENT_NAME" in workflow_run|workflow_dispatch) ;; *)',
  'claude-release-engineer-auto-merge.yml': 'test "$GITHUB_EVENT_NAME" = workflow_run',
  'claude-release-engineer-production-request.yml': 'test "$GITHUB_EVENT_NAME" = workflow_run',
  'dependency-orchestrator.yml': 'case "$GITHUB_EVENT_NAME" in workflow_dispatch|workflow_run|schedule) ;; *)',
  'production-auto-rollback-request.yml': 'test "$GITHUB_EVENT_NAME" = workflow_run',
})
const TRUSTED_REFS = new Set(['${{ needs.resolve.outputs.trusted_control_plane_sha }}', '${{ needs.resolve.outputs.trusted_sha }}', '${{ needs.resolve.outputs.base_sha }}'])
const CANDIDATE_WORKTREES = Object.freeze({ 'repair-worktree': '${{ needs.resolve.outputs.repair_sha }}', 'feature-worktree': '${{ needs.resolve.outputs.base_sha }}' })
/** Release Recorder: file -> number of references (all inside `environment: release-recording` jobs). Never changed by PR-B. */
const RECORDER_REFERENCES = Object.freeze({ 'production-release.yml': 2, 'production-release-record.yml': 1 })
/** Manual production dispatch guard: file -> the first, unprivileged job every production-environment job depends on. */
export const OWNER_GUARDED = Object.freeze({ 'production-release.yml': 'verify-production-reentry', 'production-rollback.yml': 'verify-automation-provenance' })
const PROOF_STEP = '- name: Prove trusted main workflow before credential use'
const OWNER_GUARD_STEP = '- name: Require the repository owner for a manual production dispatch'

/** Executable lines only (full-line comments removed), LF line endings. Used for presence checks, never for secret counting. */
export const codeOf = (text) => String(text).replace(/\r\n/g, '\n').split('\n').filter((line) => !/^\s*#/.test(line)).join('\n')
const raw = (text) => String(text).replace(/\r\n/g, '\n')

/**
 * Top-level jobs of a workflow: [{name, body}] (body includes the header line). Bodies are RAW text: a `#` line inside a
 * `run: |` block is still expanded by GitHub, so secret references are counted on raw text. Column-0 comments are skipped.
 */
export function splitJobs(text) {
  const lines = raw(text).split('\n')
  const start = lines.findIndex((line) => line === 'jobs:')
  if (start < 0) return []
  const jobs = []
  let unparseable = false
  for (let i = start + 1; i < lines.length; i += 1) {
    // A job header may carry a trailing comment (review round 3); any other 2-space-indented content is not understood.
    const header = /^ {2}([A-Za-z0-9_-]+)\s*:\s*(?:#.*)?$/.exec(lines[i])
    if (header) jobs.push({ name: header[1], lines: [lines[i]] })
    else if (/^#/.test(lines[i])) continue
    else if (/^\S/.test(lines[i])) break
    else {
      if (/^ {2}[^\s#]/.test(lines[i]) || (!jobs.length && /\S/.test(lines[i]) && !/^\s*#/.test(lines[i]))) unparseable = true
      if (jobs.length) jobs.at(-1).lines.push(lines[i])
    }
  }
  // Job keys must sit at exactly 4 spaces (review round 4): a body with no 4-space key, any 3-space line, or a YAML merge key /
  // anchor / alias at job level could hide `environment`, `defaults` or `steps` from this parser, so it is never accepted.
  for (const job of jobs) {
    const content = job.lines.slice(1).filter((l) => /\S/.test(l) && !/^\s*#/.test(l))
    if (!content.some((l) => /^ {4}\S/.test(l)) || content.some((l) => /^ {3}\S/.test(l)) ||
        content.some((l) => /^ {4}(<<\s*:|[^#\s][^#]*:\s*[&*])/.test(l))) unparseable = true
  }
  const result = jobs.map((job) => ({ name: job.name, body: job.lines.join('\n') }))
  result.unparseable = unparseable
  return result
}

/** Steps of a job body: array of step texts (each starts with `      - `); full-line comments between steps are dropped. */
export function splitSteps(jobBody) {
  const lines = jobBody.split('\n')
  const at = lines.findIndex((line) => line === '    steps:')
  if (at < 0) return []
  const steps = []
  for (const line of lines.slice(at + 1)) {
    if (/^ {6}- /.test(line)) steps.push([line])
    else if (/^ {6}#/.test(line)) continue
    else if (/^ {0,4}\S/.test(line)) break
    else if (steps.length) steps.at(-1).push(line)
  }
  return steps.map((s) => s.join('\n'))
}

const field = (step, key) => {
  const m = new RegExp(`^ {6}(?:- | {2})${key}: (.*)$`, 'm').exec(step) ?? new RegExp(`^ {10}${key}: (.*)$`, 'm').exec(step)
  return m ? m[1].trim() : null
}
const jobField = (body, key) => {
  const m = new RegExp(`^ {4}${key}\\s*:(.*)$`, 'mi').exec(body)
  return m ? m[1].trim() : null
}
/** Marker for an environment value this parser cannot interpret: always treated as credential-bearing (fail closed). */
const UNPARSEABLE = '<unparseable>'
/**
 * Environment a job binds (lower-case, unquoted): the string form, the block mapping's `name:` (any child position), the flow
 * mapping's `name:`, or UNPARSEABLE (block scalars and anything else); null when the job binds none. GitHub environment
 * names are case-insensitive and YAML may quote them (review rounds 2 and 3).
 */
const environmentOf = (body) => {
  const value = jobField(body, 'environment')
  if (value === null) return null
  // Trailing comments are stripped; anything that is then not a bare name or a `${{ }}` expression is UNPARSEABLE.
  const norm = (v) => {
    const n = v.replace(/\s+#.*$/, '').trim().replace(/^(['"])(.*)\1$/, '$2').trim().toLowerCase()
    return /^[a-z0-9_.\-/ ]+$/.test(n) || /^\$\{\{[^}]*\}\}$/.test(n) ? n : UNPARSEABLE
  }
  if (value.startsWith('{')) {
    const m = /^\{(?:.*[,{]\s*)?name\s*:\s*(['"]?[^,}'"]+['"]?)\s*[,}]/i.exec(value)
    return m ? norm(m[1]) : UNPARSEABLE
  }
  if (/^[|>]/.test(value)) return UNPARSEABLE
  if (value !== '') return norm(value)
  const lines = body.split('\n')
  const at = lines.findIndex((l) => /^ {4}environment\s*:\s*$/i.test(l))
  for (const line of lines.slice(at + 1)) {
    if (!/^ {6}\S/.test(line)) break
    const m = /^ {6}name\s*:\s*(\S.*)$/i.exec(line)
    if (m) return /^[|>]/.test(m[1]) ? UNPARSEABLE : norm(m[1])
  }
  return UNPARSEABLE
}
// GitHub resolves secret names and expression functions case-insensitively.
const secretRefs = (text, name) => (raw(text).match(new RegExp(`secrets\\s*\\.\\s*${name}\\b`, 'gi')) ?? []).length
const DYNAMIC_SECRETS = /secrets\s*\[|tojson\(\s*secrets\s*\)/i
/** Jobs without a credential environment that still create a human authorization record: owner-only first step. */
export const OWNER_ONLY_FIRST_STEP = Object.freeze({ 'production-incident-reentry.yml': ['authorize'] })

/** Credential-bearing environments: a job binding one of these (or a computed environment) must start with an initiator guard. */
const CREDENTIAL_ENVIRONMENTS = new Set(['production', 'release-recording', 'production-migration-approval', 'production-migration-evidence'])
const guardStep = (name, body) => `      - name: ${name}\n        env:\n${body}`
/** Automated-capable initiator guard: only where the automated Release Engineer request path dispatches. */
const AUTOMATED_GUARD = guardStep('Require an authorized initiator for this attempt', [
  '          TRIGGERING_ACTOR: ${{ github.triggering_actor }}',
  '          OWNER: ${{ github.repository_owner }}',
  "          AUTOMATED: ${{ inputs.automation_source_run_id != '' }}",
  // The App may only start the FIRST attempt: a re-run (whole or single job) is an owner action, so a single-job re-run of an old
  // automated run can never skip the automated provenance revalidation (review round 2, N1).
  '          RUN_ATTEMPT: ${{ github.run_attempt }}',
  '        run: |',
  '          test -n "$OWNER"',
  '          if [ "$TRIGGERING_ACTOR" = "$OWNER" ]; then exit 0; fi',
  '          if [ "$AUTOMATED" = true ] && [ "$TRIGGERING_ACTOR" = "patelrep-release-engineer[bot]" ] && [ "$RUN_ATTEMPT" = 1 ]; then exit 0; fi',
  '          echo "::error::Only the repository owner (or, in automated mode, the Release Engineer App) may start or re-run this production job."',
  '          exit 1',
].join('\n'))
/** Owner-only initiator guard: every other credential-bearing job. */
const OWNER_ONLY_GUARD = guardStep('Require the repository owner for this attempt', [
  '          TRIGGERING_ACTOR: ${{ github.triggering_actor }}',
  '          OWNER: ${{ github.repository_owner }}',
  '        run: |',
  '          test -n "$OWNER"',
  '          if [ "$TRIGGERING_ACTOR" != "$OWNER" ]; then',
  '            echo "::error::Only the repository owner may start or re-run this workflow."',
  '            exit 1',
  '          fi',
].join('\n'))
/** file -> number of credential-bearing jobs (reviewed inventory) and whether the automated-capable guard is allowed there. */
export const INITIATOR_GUARDED = Object.freeze({
  'production-release.yml': { jobs: 9, automated: true },
  'production-rollback.yml': { jobs: 5, automated: true },
  'production-release-record.yml': { jobs: 1, automated: false },
  'production-migration-evidence.yml': { jobs: 1, automated: false },
  'feature-rollout.yml': { jobs: 1, automated: false },
})

/**
 * @param {Record<string, string>} workflows  file name -> workflow text, for EVERY file in .github/workflows
 * @returns {string[]} problem codes (sorted, unique); empty means the contract holds
 */
export function checkTrustedAppAutomation(workflows) {
  const problems = new Set()
  const add = (code) => problems.add(code)
  const consumers = {}

  for (const [file, text] of Object.entries(workflows)) {
    for (const retired of RETIRED_SECRETS) if (new RegExp(`\\b${retired}\\b`, 'i').test(raw(text))) add(`RETIRED_NAME_USED:${file}`)
    // A jobs section this parser cannot split (for example a workflow indented by 4 spaces) is never treated as empty.
    if (/^\s*jobs\s*:/m.test(raw(text)) && (splitJobs(text).length === 0 || splitJobs(text).unparseable)) add(`UNPARSEABLE_WORKFLOW:${file}`)
    if (/^\s*pull_request_target\s*:/m.test(codeOf(text)) && secretRefs(text, APP_KEY_SECRET) > 0) add(`TRIGGER:${file}`)
    // Dynamic access (secrets['NAME'], toJSON(secrets)) would hide a key use from every count below.
    if (DYNAMIC_SECRETS.test(raw(text))) add(`DYNAMIC_SECRETS_ACCESS:${file}`)
    for (const job of splitJobs(text)) {
      const refs = secretRefs(job.body, APP_KEY_SECRET)
      const binds = job.body.toLowerCase().includes(TRUSTED_APP_ENVIRONMENT)
      if (refs > 0) (consumers[file] ??= {})[job.name] = refs
      if (binds && !EXPECTED_CONSUMERS[file]?.[job.name]) add(`ENVIRONMENT_SPREAD:${file}/${job.name}`)
    }
    // Any reference outside a job (workflow-level env, for example) is outside the inventory.
    const inJobs = splitJobs(text).reduce((n, job) => n + secretRefs(job.body, APP_KEY_SECRET), 0)
    if (secretRefs(text, APP_KEY_SECRET) !== inJobs) add(`CONSUMER_INVENTORY:${file}`)
  }

  const expectedShape = Object.fromEntries(Object.entries(EXPECTED_CONSUMERS).map(([f, jobs]) => [f, Object.fromEntries(Object.entries(jobs).map(([j, sets]) => [j, sets.length]))]))
  const sortDeep = (o) => JSON.stringify(Object.keys(o).sort().map((k) => [k, Object.keys(o[k]).sort().map((j) => [j, o[k][j]])]))
  if (sortDeep(consumers) !== sortDeep(expectedShape)) add('CONSUMER_INVENTORY')

  for (const [file, jobs] of Object.entries(EXPECTED_CONSUMERS)) {
    const text = workflows[file]
    if (text == null) { add(`MISSING_WORKFLOW:${file}`); continue }
    const byName = Object.fromEntries(splitJobs(text).map((job) => [job.name, job.body]))
    for (const [jobName, permissionSets] of Object.entries(jobs)) {
      const body = byName[jobName]
      const where = `${file}/${jobName}`
      if (body == null) { add(`MISSING_JOB:${where}`); continue }
      if (jobField(body, 'environment') !== TRUSTED_APP_ENVIRONMENT) add(`ENVIRONMENT:${where}`)

      const steps = splitSteps(body)
      const proof = steps[0] ?? ''
      const proofOk = proof.startsWith(`      ${PROOF_STEP}`) &&
        proof.includes(`EXPECTED_WORKFLOW_REF: ${REPOSITORY}/.github/workflows/${file}@refs/heads/main\n`) &&
        proof.includes(`test "$GITHUB_REPOSITORY" = ${REPOSITORY}\n`) &&
        proof.includes('test "$GITHUB_REF" = refs/heads/main\n') &&
        proof.includes('test "$GITHUB_WORKFLOW_REF" = "$EXPECTED_WORKFLOW_REF"\n') &&
        proof.includes(EXPECTED_EVENT_CHECK[file]) &&
        !/\$\{\{|continue-on-error|\|\| true|set \+e/.test(proof.replace(/^ {10}EXPECTED_WORKFLOW_REF: .*$/m, '')) &&
        // An `if:` can skip the proof; a `shell:` override (or a workflow/job `defaults:` block) can neutralize `test` failures.
        !/^ {8}(if|shell|working-directory)\s*:/m.test(proof) && !/^defaults\s*:/m.test(raw(text)) && jobField(body, 'defaults') === null
      if (!proofOk) add(`TRUSTED_PROOF_FIRST:${where}`)

      const tokenSteps = steps.filter((step) => secretRefs(step, APP_KEY_SECRET) > 0)
      tokenSteps.forEach((step, index) => {
        if (field(step, 'uses') !== 'actions/create-github-app-token@v3' || field(step, 'private-key') !== `\${{ secrets.${APP_KEY_SECRET} }}` ||
            /continue-on-error/.test(step) || secretRefs(step, APP_KEY_SECRET) !== 1 ||
            // The token is minted for this repository only: no owner/repositories/app-id overrides.
            /^\s+(owner|repositories|app-id)\s*:/m.test(step) ||
            // A missing environment credential must fail the job: the step may never be conditioned on secrets or env.
            /^ {8}if\s*:.*\b(secrets|env|vars)\b/m.test(step)) add(`KEY_USE:${where}`)
        const granted = [...step.matchAll(/^\s+permission-([a-z-]+)\s*:\s*(\S+)\s*$/gm)].map((m) => `${m[1]}=${m[2]}`).sort()
        const expected = (permissionSets[index] ?? []).map((p) => `${p}=write`).sort()
        if (JSON.stringify(granted) !== JSON.stringify(expected)) add(`MINTED_SCOPE:${where}`)
      })
      if (tokenSteps.length !== permissionSets.length) add(`KEY_USE:${where}`)

      for (const step of steps) {
        if (/^ {6}- uses: \.\/|^ {8}uses: \.\//m.test(step)) add(`CANDIDATE_EXECUTION:${where}`)
        if (/\b(npm (ci|install|i|run|exec)|npx|yarn|pnpm|pip3? install|setup-python)\b/.test(step)) add(`TOOLCHAIN:${where}`)
        if (field(step, 'uses')?.startsWith('actions/checkout@')) {
          if (field(step, 'persist-credentials') !== 'false' || field(step, 'token') !== null) add(`CHECKOUT_KEEPS_AUTH:${where}`)
          const path = field(step, 'path')
          const ref = field(step, 'ref')
          if (path && path in CANDIDATE_WORKTREES) { if (ref !== CANDIDATE_WORKTREES[path]) add(`UNTRUSTED_CHECKOUT:${where}`) } else if (!TRUSTED_REFS.has(ref)) add(`UNTRUSTED_CHECKOUT:${where}`)
        }
        const wd = field(step, 'working-directory')
        const run = field(step, 'run')
        if (wd !== null && (!(wd in CANDIDATE_WORKTREES) || !/^node "\$GITHUB_WORKSPACE\/trusted-publisher\/scripts\/[a-z0-9-]+\.mjs"$/.test(run ?? ''))) add(`CANDIDATE_EXECUTION:${where}`)
        if (wd === null && /(repair|feature)-worktree\//.test(step.replace(/^ {6}- uses: actions\/checkout@.*$/m, ''))) add(`CANDIDATE_EXECUTION:${where}`)
      }
    }
  }

  // The Release Recorder credential is out of scope and must stay exactly where it is.
  for (const [file, text] of Object.entries(workflows)) {
    const total = secretRefs(text, RECORDER_SECRET)
    if (total !== (RECORDER_REFERENCES[file] ?? 0)) add(`RECORDER_UNTOUCHED:${file}`)
    for (const job of splitJobs(text)) {
      if (secretRefs(job.body, RECORDER_SECRET) > 0 && jobField(job.body, 'environment') !== 'release-recording') add(`RECORDER_UNTOUCHED:${file}/${job.name}`)
    }
  }

  for (const [file, jobName] of Object.entries(OWNER_GUARDED)) {
    const job = splitJobs(workflows[file] ?? '').find((j) => j.name === jobName)
    const guard = job && splitSteps(job.body).find((step) => step.startsWith(`      ${OWNER_GUARD_STEP}`))
    const ok = guard && jobField(job.body, 'environment') === null &&
      /^ {8}if: inputs\.automation_source_run_id == ''$/m.test(guard) &&
      guard.includes('ACTOR: ${{ github.actor }}\n') && guard.includes('TRIGGERING_ACTOR: ${{ github.triggering_actor }}\n') &&
      guard.includes('OWNER: ${{ github.repository_owner }}\n') && guard.includes('test -n "$OWNER"\n') &&
      guard.includes('if [ "$ACTOR" != "$OWNER" ] || [ "$TRIGGERING_ACTOR" != "$OWNER" ]; then\n') && /\n {12}exit 1\n/.test(`${guard}\n`) &&
      !/continue-on-error/.test(guard)
    if (!ok) add(`MANUAL_DISPATCH_OWNER_GUARD:${file}`)
  }

  // Every job that binds a credential-bearing environment (or a computed one) starts with an exact initiator guard: GitHub's
  // "re-run failed jobs" / single-job re-run reuses upstream results, so a guard in an earlier job is not enough.
  for (const [file, text] of Object.entries(workflows)) {
    let guarded = 0
    for (const job of splitJobs(text)) {
      const env = environmentOf(job.body)
      if (env === null || env === TRUSTED_APP_ENVIRONMENT || !(CREDENTIAL_ENVIRONMENTS.has(env) || env.includes('${{') || env === UNPARSEABLE)) continue
      guarded += 1
      const first = splitSteps(job.body)[0] ?? ''
      const allowed = INITIATOR_GUARDED[file]?.automated ? [AUTOMATED_GUARD, OWNER_ONLY_GUARD] : [OWNER_ONLY_GUARD]
      if (!allowed.includes(first)) add(`INITIATOR_GUARD:${file}/${job.name}`)
      // A job-level shell default could neutralize the guard's `exit 1` (review round 2, N3).
      if (jobField(job.body, 'defaults') !== null) add(`INITIATOR_GUARD_DEFAULTS:${file}/${job.name}`)
    }
    if (guarded > 0 && /^defaults\s*:/m.test(raw(text))) add(`INITIATOR_GUARD_DEFAULTS:${file}`)
    if (guarded !== (INITIATOR_GUARDED[file]?.jobs ?? 0)) add(`INITIATOR_GUARD_INVENTORY:${file}`)
  }
  for (const [file, jobNames] of Object.entries(OWNER_ONLY_FIRST_STEP)) {
    for (const jobName of jobNames) {
      const job = splitJobs(workflows[file] ?? '').find((j) => j.name === jobName)
      if (!job || splitSteps(job.body)[0] !== OWNER_ONLY_GUARD) add(`INITIATOR_GUARD:${file}/${jobName}`)
    }
  }

  return [...problems].sort()
}

// ---- Phase 0.2 Phase E (PR-A): production database credential isolation -------------------------------------------------

export const MIGRATION_SECRET = 'PRODUCTION_MIGRATION_DATABASE_URL'
export const EVIDENCE_SECRET = 'PRODUCTION_EVIDENCE_DATABASE_URL'
export const LEGACY_DB_SECRET = 'PRODUCTION_SUPABASE_DB_URL'
export const MIGRATION_APPROVAL_ENVIRONMENT = 'production-migration-approval'
export const MIGRATION_EVIDENCE_ENVIRONMENT = 'production-migration-evidence'
/** file -> job -> number of references to the mutation credential (all inside the approval environment). */
export const MIGRATION_CREDENTIAL_CONSUMERS = Object.freeze({ 'production-release.yml': { 'production-db-migrate': 3 } })
/** file -> job -> number of references to the read-only evidence credential (all inside the evidence environment). */
export const EVIDENCE_CREDENTIAL_CONSUMERS = Object.freeze({
  'production-release.yml': { 'production-db-preflight': 1, 'production-migration-gate': 1 },
  'production-rollback.yml': { 'compatibility-check': 1 },
  'production-migration-evidence.yml': { audit: 3 },
})
const PROBE_SECRETS = Object.freeze({ MUTATION: MIGRATION_SECRET, EVIDENCE: EVIDENCE_SECRET, LEGACY: LEGACY_DB_SECRET })
/**
 * `production`-bound jobs that run on every release / rollback and must prove that NO database credential is visible there
 * (review HIGH-2): the legacy write-capable name has no consumer after PR-A and must be deleted from the environment.
 */
export const PRODUCTION_PROBE_JOBS = Object.freeze({ 'production-release.yml': ['resolve-and-verify-eligibility'], 'production-rollback.yml': ['resolve-and-verify-target'] })
const PROBE_ENV = /^ {10}(MUTATION|EVIDENCE|LEGACY)_CREDENTIAL_PROBE: \$\{\{ secrets\.([A-Z_]+) \}\}$/
const PROBE_RUN = /^ {6,10}(?:run: )?test -z "\$(MUTATION|EVIDENCE|LEGACY)_CREDENTIAL_PROBE" \|\| \{ echo "::error::[^"$`\\]*"; exit 1; \}$/
/**
 * An emptiness probe: a plain run step whose env holds only *_CREDENTIAL_PROBE secrets (mutation name -> MUTATION, legacy name ->
 * LEGACY) and whose script only fails when one is non-empty. It proves a credential is NOT visible where it must not be.
 */
const isProbeStep = (step) => {
  const lines = step.split('\n')
  const env = lines.filter((l) => /^ {10}[A-Z_]+:/.test(l))
  if (!lines[0].startsWith('      - name: ') || env.length === 0 || /^ {8}(uses|if|shell|working-directory|continue-on-error)\s*:/m.test(step)) return false
  for (const line of env) {
    const m = PROBE_ENV.exec(line)
    if (!m || PROBE_SECRETS[m[1]] !== m[2]) return false
  }
  const body = lines.filter((l) => !/^ {6}- name: /.test(l) && !/^ {8}(env|run):\s*\|?\s*$/.test(l) && !/^ {10}[A-Z_]+:/.test(l))
  return body.length > 0 && body.every((l) => PROBE_RUN.test(l))
}

/**
 * @param {Record<string, string>} workflows  file name -> workflow text, for EVERY file in .github/workflows
 * @returns {string[]} problem codes (sorted, unique); empty means the contract holds
 */
export function checkProductionDatabaseCredentials(workflows) {
  const problems = new Set()
  const add = (code) => problems.add(code)
  const seen = { migration: {}, evidence: {}, approvalJobs: [] }
  for (const [file, text] of Object.entries(workflows)) {
    const jobs = splitJobs(text)
    // Every reference must sit inside a job step the parser understands (no workflow-level env, no anchors).
    for (const name of [MIGRATION_SECRET, EVIDENCE_SECRET, LEGACY_DB_SECRET]) {
      const inSteps = jobs.reduce((n, job) => n + splitSteps(job.body).reduce((m, step) => m + secretRefs(step, name), 0), 0)
      if (secretRefs(text, name) !== inSteps) add(`DB_CREDENTIAL_OUTSIDE_STEPS:${file}`)
    }
    for (const job of jobs) {
      const where = `${file}/${job.name}`
      const env = environmentOf(job.body)
      const steps = splitSteps(job.body)
      let migration = 0
      let evidence = 0
      for (const step of steps) {
        if (isProbeStep(step)) continue
        migration += secretRefs(step, MIGRATION_SECRET)
        evidence += secretRefs(step, EVIDENCE_SECRET)
        if (secretRefs(step, LEGACY_DB_SECRET) > 0) add(`LEGACY_DB_CREDENTIAL:${where}`)
      }
      if (migration > 0) (seen.migration[file] ??= {})[job.name] = migration
      if (evidence > 0) (seen.evidence[file] ??= {})[job.name] = evidence
      if (migration > 0 && env !== MIGRATION_APPROVAL_ENVIRONMENT) add(`MIGRATION_CREDENTIAL_ENVIRONMENT:${where}`)
      if (evidence > 0 && env !== MIGRATION_EVIDENCE_ENVIRONMENT) add(`EVIDENCE_CREDENTIAL_ENVIRONMENT:${where}`)
      const isApproval = env === MIGRATION_APPROVAL_ENVIRONMENT
      const isEvidence = env === MIGRATION_EVIDENCE_ENVIRONMENT
      if (isApproval) seen.approvalJobs.push(where)
      if (isEvidence && !EVIDENCE_CREDENTIAL_CONSUMERS[file]?.[job.name]) add(`EVIDENCE_ENVIRONMENT_SPREAD:${where}`)
      if (!isApproval && !isEvidence) continue
      // Trusted main only: the release candidate is data, never a checkout, a package, a local action or a working directory.
      for (const step of steps) {
        const uses = field(step, 'uses')
        if (uses?.startsWith('actions/checkout@') && (field(step, 'ref') !== '${{ github.sha }}' || field(step, 'persist-credentials') !== 'false' || field(step, 'path') !== null || field(step, 'token') !== null)) add(`DB_JOB_UNTRUSTED_CHECKOUT:${where}`)
        if (uses?.startsWith('./') || /^ {8}working-directory\s*:/m.test(step)) add(`DB_JOB_CANDIDATE_EXECUTION:${where}`)
        if (/\b(npm|npx|yarn|pnpm|pip3?|corepack|bun)\b/.test(step.replace(/^ {6}- name: .*$/m, ''))) add(`DB_JOB_TOOLCHAIN:${where}`)
        if (uses?.startsWith('actions/setup-node@') && field(step, 'package-manager-cache') !== 'false') add(`DB_JOB_TOOLCHAIN:${where}`)
        for (const m of step.matchAll(/\bnode\s+(\S+)/g)) if (!/^scripts\/[a-z0-9-]+\.mjs$/.test(m[1])) add(`DB_JOB_CANDIDATE_EXECUTION:${where}`)
        // Other ways to materialize or run candidate content (review LOW-3): only trusted main's schema contracts may be fed to psql.
        const script = step.replace(/^ {6}- name: .*$/m, '')
        if (/\bgit\s+(checkout|switch|worktree|restore|show|archive|read-tree|cat-file|apply)\b|\b(bash|sh|zsh|python3?|perl|ruby|deno|source)\s+[^\s-]|(^|\s)\.\s+\S/m.test(script)) add(`DB_JOB_CANDIDATE_EXECUTION:${where}`)
        for (const m of script.matchAll(/\bpsql\b[^\n]*?(?:--file[= ]|-f\s+)(\S+)/g)) if (m[1] !== 'scripts/schema-contracts.sql') add(`DB_JOB_CANDIDATE_EXECUTION:${where}`)
      }
      if (/continue-on-error/.test(job.body) || jobField(job.body, 'defaults') !== null) add(`DB_JOB_SOFT_FAILURE:${where}`)
      if (isApproval) {
        if ((steps[0] ?? '') !== OWNER_ONLY_GUARD) add(`MIGRATION_JOB_NOT_OWNER_ONLY:${where}`)
        if (!/^ {10}test "\$GITHUB_RUN_ATTEMPT" = 1 \|\| \{ echo "::error::[^"]*"; exit 1; \}$/m.test(job.body)) add(`MIGRATION_JOB_REUSABLE:${where}`)
      }
    }
  }
  for (const [file, jobs] of Object.entries(PRODUCTION_PROBE_JOBS)) {
    for (const name of jobs) {
      const target = splitJobs(workflows[file] ?? '').find((j) => j.name === name)
      const probe = target && splitSteps(target.body).find((step) => isProbeStep(step) && ['MUTATION', 'EVIDENCE', 'LEGACY'].every((kind) => step.includes(`          ${kind}_CREDENTIAL_PROBE: `) && step.includes(`test -z "$${kind}_CREDENTIAL_PROBE"`)))
      if (!probe || environmentOf(target.body) !== 'production') add(`LEGACY_PROBE_MISSING:${file}/${name}`)
    }
  }
  const shape = (o) => JSON.stringify(Object.keys(o).sort().map((f) => [f, Object.keys(o[f]).sort().map((j) => [j, o[f][j]])]))
  if (shape(seen.migration) !== shape(MIGRATION_CREDENTIAL_CONSUMERS)) add('MIGRATION_CREDENTIAL_INVENTORY')
  if (shape(seen.evidence) !== shape(EVIDENCE_CREDENTIAL_CONSUMERS)) add('EVIDENCE_CREDENTIAL_INVENTORY')
  const expectedApproval = Object.entries(MIGRATION_CREDENTIAL_CONSUMERS).flatMap(([f, jobs]) => Object.keys(jobs).map((j) => `${f}/${j}`)).sort()
  if (JSON.stringify(seen.approvalJobs.sort()) !== JSON.stringify(expectedApproval)) add('APPROVAL_ENVIRONMENT_SPREAD')
  return [...problems].sort()
}
