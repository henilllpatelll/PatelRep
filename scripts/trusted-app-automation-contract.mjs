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
//   * a manual production release/rollback requires the repository owner in the first, unprivileged job;
//   * the operator-only workflows are started and re-run by the repository owner alone; the Dependency Orchestrator additionally keeps its
//     event-driven continuations (first attempt of an upstream completion or a scheduled tick), checked again in every one of its jobs.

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
/** Operator-only workflows outside INITIATOR_GUARDED: file -> ALL of its jobs, each with the owner-only guard as its first step. */
export const OWNER_ONLY_FIRST_STEP = Object.freeze({
  'production-incident-reentry.yml': ['authorize'],
  'claude-feature-orchestrator.yml': ['dispatch'],
  'staging-db-migrate.yml': ['migrate-staging'],
})
/** Workflows a person starts and events continue: file -> ALL of its jobs -> the position of the guard (1 = right after the trusted proof). */
export const CONTINUATION_GUARDED = Object.freeze({ 'dependency-orchestrator.yml': { resolve: 0, research: 0, execute: 1, merge: 1 } })

/** Credential-bearing environments: a job binding one of these (or a computed environment) must start with an initiator guard. */
const CREDENTIAL_ENVIRONMENTS = new Set(['production', 'release-recording'])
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
/**
 * Proposal P10 (D3.7 requirement 8): the V3-capable automated guard of the two production workflows. In V3 mode (any `v3-` request id;
 * GitHub's startsWith is case-insensitive, the first job's verifier then refuses every malformed id) ONLY that workflow's V3 App may start
 * the first attempt and the Release Engineer App is never admitted; outside V3 mode the Release Engineer line is the one above, unchanged.
 */
export const v3AutomatedGuard = (app) => guardStep('Require an authorized initiator for this attempt', [
  '          TRIGGERING_ACTOR: ${{ github.triggering_actor }}',
  '          OWNER: ${{ github.repository_owner }}',
  "          AUTOMATED: ${{ inputs.automation_source_run_id != '' }}",
  '          RUN_ATTEMPT: ${{ github.run_attempt }}',
  "          V3_MODE: ${{ startsWith(inputs.automation_source_run_id, 'v3-') }}",
  '        run: |',
  '          test -n "$OWNER"',
  // V3 activation INT-02: a V3 request runs once. A single-job re-run reuses the first job's verification and claim, so in V3 mode no later attempt (not even the owner's) runs a production job.
  '          if [ "$V3_MODE" = true ] && [ "$RUN_ATTEMPT" != 1 ]; then echo "::error::A V3 request runs once: no re-run of any of its jobs, not even by the owner (every attempt needs a fresh reader admission and claim). Use a new manual dispatch instead."; exit 1; fi',
  '          if [ "$TRIGGERING_ACTOR" = "$OWNER" ]; then exit 0; fi',
  '          if [ "$AUTOMATED" = true ] && [ "$V3_MODE" != true ] && [ "$TRIGGERING_ACTOR" = "patelrep-release-engineer[bot]" ] && [ "$RUN_ATTEMPT" = 1 ]; then exit 0; fi',
  `          if [ "$AUTOMATED" = true ] && [ "$V3_MODE" = true ] && [ "$TRIGGERING_ACTOR" = "${app}" ] && [ "$RUN_ATTEMPT" = 1 ]; then exit 0; fi`,
  '          echo "::error::Only the repository owner (or, in automated mode, the Release Engineer App or this workflow\'s V3 App) may start or re-run this production job."',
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
/** Owner for a manual start and for every re-run; the first attempt of a listed event continues without one. Unknown events are refused. */
const CONTINUATION_GUARD = guardStep('Require the repository owner for a manual start or a re-run', [
  '          EVENT_NAME: ${{ github.event_name }}',
  '          RUN_ATTEMPT: ${{ github.run_attempt }}',
  '          TRIGGERING_ACTOR: ${{ github.triggering_actor }}',
  '          OWNER: ${{ github.repository_owner }}',
  '        run: |',
  '          test -n "$OWNER"',
  '          if [ "$TRIGGERING_ACTOR" = "$OWNER" ]; then exit 0; fi',
  '          case "$EVENT_NAME" in',
  '            workflow_run|schedule) if [ "$RUN_ATTEMPT" = 1 ]; then exit 0; fi ;;',
  '          esac',
  '          echo "::error::Only the repository owner may start this workflow by hand or re-run any of its jobs."',
  '          exit 1',
].join('\n'))
/** The only step of the operator workflows below that may run after a failed step: it stores the checkpoint folder, which is empty (and then ignored) when the guard refused. */
const RUNS_AFTER_FAILURE = [
  '      - uses: actions/upload-artifact@v7',
  '        if: always()',
  '        with:',
  '          name: dependency-orchestrator-state',
  '          path: ${{ runner.temp }}/orchestrator-state',
  '          retention-days: 14',
  '          if-no-files-found: ignore',
].join('\n')
/** file -> number of credential-bearing jobs (reviewed inventory) and whether the automated-capable guard is allowed there. */
export const INITIATOR_GUARDED = Object.freeze({
  'production-release.yml': { jobs: 8, automated: true, v3App: 'patelrep-v3-releaser[bot]' },
  'production-rollback.yml': { jobs: 5, automated: true, v3App: 'patelrep-v3-recovery[bot]' },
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
      const g = INITIATOR_GUARDED[file]
      const allowed = g?.automated ? [g.v3App ? v3AutomatedGuard(g.v3App) : AUTOMATED_GUARD, OWNER_ONLY_GUARD] : [OWNER_ONLY_GUARD] // P10: the production workflows accept ONLY their V3-capable guard
      if (!allowed.includes(first)) add(`INITIATOR_GUARD:${file}/${job.name}`)
      // A job-level shell default could neutralize the guard's `exit 1` (review round 2, N3).
      if (jobField(job.body, 'defaults') !== null) add(`INITIATOR_GUARD_DEFAULTS:${file}/${job.name}`)
    }
    if (guarded > 0 && /^defaults\s*:/m.test(raw(text))) add(`INITIATOR_GUARD_DEFAULTS:${file}`)
    if (guarded !== (INITIATOR_GUARDED[file]?.jobs ?? 0)) add(`INITIATOR_GUARD_INVENTORY:${file}`)
  }
  const guardedWorkflows = [
    ...Object.entries(OWNER_ONLY_FIRST_STEP).map(([file, names]) => [file, Object.fromEntries(names.map((n) => [n, 0])), OWNER_ONLY_GUARD]),
    ...Object.entries(CONTINUATION_GUARDED).map(([file, positions]) => [file, positions, CONTINUATION_GUARD]),
  ]
  for (const [file, positions, guard] of guardedWorkflows) {
    const text = workflows[file] ?? ''
    const jobs = splitJobs(text)
    // A new job in one of these workflows needs the guard too, so the job list is exact.
    if (JSON.stringify(jobs.map((j) => j.name).sort()) !== JSON.stringify(Object.keys(positions).sort())) add(`INITIATOR_GUARD_INVENTORY:${file}`)
    if (/^defaults\s*:/m.test(raw(text))) add(`INITIATOR_GUARD_DEFAULTS:${file}`)
    // What the guard's shell loads or finds first is not configurable in these files.
    if (/\b(BASH_ENV|GITHUB_ENV|GITHUB_PATH)\b|^\s+["']?PATH["']?\s*:/m.test(raw(text))) add(`INITIATOR_GUARD_ENVIRONMENT:${file}`)
    for (const [jobName, position] of Object.entries(positions)) {
      const job = jobs.find((j) => j.name === jobName)
      if (!job || splitSteps(job.body)[position] !== guard) add(`INITIATOR_GUARD:${file}/${jobName}`)
      if (job && jobField(job.body, 'defaults') !== null) add(`INITIATOR_GUARD_DEFAULTS:${file}/${jobName}`)
      if (job && jobField(job.body, 'container') !== null) add(`INITIATOR_GUARD_ENVIRONMENT:${file}/${jobName}`)
      // A status function makes a step run although the guard refused. It is searched in the whole step text, so no spelling of `if` hides it.
      if (job && splitSteps(job.body).some((step) => /\b(always|failure|cancelled)\s*\(/i.test(step) && step.trimEnd() !== RUNS_AFTER_FAILURE)) add(`INITIATOR_GUARD_BYPASS:${file}/${jobName}`)
      // A job that may fail without failing the run would let its dependents continue after a refusal.
      if (job && jobField(job.body, 'continue-on-error') !== null) add(`INITIATOR_GUARD:${file}/${jobName}`)
    }
  }

  return [...problems].sort()
}
