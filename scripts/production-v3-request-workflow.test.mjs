// Proposal P10 workflow contract (W1–W7 + P10-IR-02): pins every touch point of the V3 request mode in production-release.yml and
// production-rollback.yml, proves each pin is load-bearing by mutation, and executes the real initiator-guard shell for the V3 cases.
// Inert: reads the workflow files only.
import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { checkTrustedAppAutomation, splitJobs, splitSteps, v3AutomatedGuard } from './trusted-app-automation-contract.mjs'

const read = (f) => readFileSync(fileURLToPath(new URL(`../.github/workflows/${f}`, import.meta.url)), 'utf8').replace(/\r\n/g, '\n')
const REL = 'production-release.yml'; const RB = 'production-rollback.yml'
const WF = { [REL]: read(REL), [RB]: read(RB) }
const V3 = "startsWith(inputs.automation_source_run_id, 'v3-')"
const MODES = { [REL]: { mode: 'release', verifyJob: 'verify-production-reentry', resolveJob: 'resolve-and-verify-eligibility', app: 'patelrep-v3-releaser[bot]', inputs: ['AUTOMATION_SOURCE_RUN_ID', 'RELEASE_SHA', 'VERSION_BUMP', 'REENTRY_SOURCE_RUN_ID', 'ADMISSION_VALID_UNTIL', 'ADMISSION_ARTIFACT'], reStep: 'Verify automated request provenance' },
  [RB]: { mode: 'rollback', verifyJob: 'verify-automation-provenance', resolveJob: 'resolve-and-verify-target', app: 'patelrep-v3-recovery[bot]', inputs: ['AUTOMATION_SOURCE_RUN_ID', 'TARGET_VERSION', 'ADMISSION_VALID_UNTIL', 'ADMISSION_ARTIFACT'], reStep: 'Independently revalidate automated rollback before production access' } }
const COMMON_ENV = ['V3_READER_PUBLIC_KEYS: ${{ vars.V3_READER_PUBLIC_KEYS }}', 'ACTOR: ${{ github.actor }}', 'TRIGGERING_ACTOR: ${{ github.triggering_actor }}', 'RUN_ATTEMPT: ${{ github.run_attempt }}', 'RUN_ID: ${{ github.run_id }}', 'REPO: ${{ github.repository }}', 'GH_TOKEN: ${{ github.token }}']
const job = (text, name) => splitJobs(text).find((j) => j.name === name)
const stepNamed = (body, name) => splitSteps(body).find((s) => s.includes(`name: ${name}\n`) || s.endsWith(`name: ${name}`))
const ifOf = (step) => /^ {8}if: (.*)$/m.exec(step ?? '')?.[1] ?? null

/** Every P10 workflow touch point; returns problem codes (empty = the contract holds). */
function checkP10Workflows(files) {
  const problems = new Set(); const add = (c) => problems.add(c)
  for (const [file, m] of Object.entries(MODES)) {
    const text = files[file]
    // W1: the two optional string inputs
    for (const input of ['admission_valid_until', 'admission_artifact']) if (!new RegExp(`\\n {6}${input}:\\n {8}description: "V3 only:[^\\n]*\\n {8}required: false\\n(?: {8}default: ""\\n)? {8}type: string\\n`).test(text)) add(`W1_INPUT:${file}/${input}`)
    // W2 / W5: the verifier step in the FIRST job, emitting the admitted target
    const vj = job(text, m.verifyJob); const first = splitJobs(text)[0]
    if (!vj || first?.name !== m.verifyJob || /^ {4}environment\s*:/m.test(vj.body)) add(`W2_VERIFY_JOB:${file}`)
    const v = vj && stepNamed(vj.body, 'Verify V3 production request (P10)')
    if (!v || !/^ {6}- id: v3$/m.test(v) || ifOf(v) !== V3 || /continue-on-error/.test(v)) add(`W2_VERIFY_STEP:${file}`)
    else {
      if (!v.includes('          test "$GITHUB_REF" = refs/heads/main\n') || !v.includes('          test "$(git rev-parse HEAD)" = "$GITHUB_SHA"\n') || !v.includes(`          node scripts/production-v3-request.mjs ${m.mode}\n`)) add(`W2_VERIFY_RUN:${file}`)
      for (const e of [...m.inputs.map((k) => `${k}: \${{ inputs.${k.toLowerCase()} }}`), ...COMMON_ENV]) if (!v.includes(`          ${e}`)) add(`W2_VERIFY_ENV:${file}`)
      if (/secrets\./i.test(v)) add(`W2_VERIFY_SECRET:${file}`)
    }
    if (!vj || !vj.body.includes('      v3_target_sha: ${{ steps.v3.outputs.target_sha }}\n')) add(`W2_OUTPUT:${file}`)
    // W3 / W5: the Release Engineer provenance never runs for a V3 id
    const re = splitJobs(text).map((j) => stepNamed(j.body, m.reStep)).find(Boolean)
    if (!re || ifOf(re) !== `inputs.automation_source_run_id != '' && !${V3}`) add(`W3_RE_PROVENANCE:${file}`)
    // W4 / W6: every credential-bearing job starts with the V3-capable guard of THIS workflow's App
    const guard = v3AutomatedGuard(m.app)
    for (const j of splitJobs(text)) if (/^ {4}environment\s*:/m.test(j.body) && splitSteps(j.body)[0] !== guard) add(`W4_GUARD:${file}/${j.name}`)
    // P10-IR-02: the resolving job binds what it resolved to the admitted target, before anything consumes it
    const rj = job(text, m.resolveJob); const steps = rj ? splitSteps(rj.body) : []
    const ri = steps.findIndex((s) => /^ {6}- id: resolve$/m.test(s)); const bi = steps.findIndex((s) => s.includes('name: Bind the resolved '))
    const b = steps[bi]
    if (!rj || !new RegExp(`needs: \\[?[^\\n]*\\b${m.verifyJob}\\b`).test(rj.body) || ri < 0 || bi !== ri + 1 + (file === RB ? 1 : 0) || ifOf(b) !== V3 || /continue-on-error/.test(b ?? '') ||
        !(b ?? '').includes(`        run: node scripts/production-v3-request.mjs bind-target ${m.mode}\n`) ||
        !(b ?? '').includes(`          V3_ADMITTED_TARGET_SHA: \${{ needs.${m.verifyJob}.outputs.v3_target_sha }}\n`) || !(b ?? '').includes('          RESOLVED_TARGET_SHA: ${{ steps.resolve.outputs.target_sha }}')) add(`IR02_BIND:${file}`)
    if (file === RB && !(steps[ri + 1] ?? '').startsWith('      - uses: actions/setup-node@v7')) add(`IR02_NODE:${file}`)
    // the shared concurrency lock the dedupe rule relies on (pinned by the R-62 blob)
    if (!/\nconcurrency:\n(?: {2}#[^\n]*\n)* {2}group: production-deploy\n {2}cancel-in-progress: false\n/.test(text)) add(`DEDUPE_CONCURRENCY:${file}`)
    // the run name the dedupe rule parses
    if (!text.includes("inputs.automation_source_run_id && format(' (automated request from run {0})', inputs.automation_source_run_id) || ''")) add(`DEDUPE_RUN_NAME:${file}`)
    // INT-01: the atomic claim job, between the verification and EVERY production job (transitively), the only pre-production job with contents: write
    if (!vj || !vj.body.includes('      v3_request_id: ${{ steps.v3.outputs.request_id }}\n') || !vj.body.includes('      v3_admission_digest: ${{ steps.v3.outputs.admission_digest }}\n')) add(`CLAIM_OUTPUTS:${file}`)
    const cj = job(text, 'claim-v3-request'); const cs = cj ? splitSteps(cj.body) : []
    if (!cj || !new RegExp(`^ {4}needs: ${m.verifyJob}$`, 'm').test(cj.body) || /^ {4}(environment|if)\s*:/m.test(cj.body) || !/\n {4}permissions:\n {6}contents: write\n {4}steps:/.test(cj.body) || /secrets\./i.test(cj.body) || cs.length !== 3) add(`CLAIM_JOB:${file}`)
    else {
      const [co, sn, cl] = cs
      if (!co.startsWith('      - uses: actions/checkout@v7\n') || ifOf(co) !== V3 || !co.includes('          ref: ${{ github.sha }}\n') || !co.includes('          sparse-checkout: scripts\n') || !co.includes('          persist-credentials: false')) add(`CLAIM_STEP:${file}`)
      if (!sn.startsWith('      - uses: actions/setup-node@v7\n') || ifOf(sn) !== V3) add(`CLAIM_STEP:${file}`)
      const env = [`V3_VERIFIED_REQUEST_ID: \${{ needs.${m.verifyJob}.outputs.v3_request_id }}`, `V3_ADMITTED_TARGET_SHA: \${{ needs.${m.verifyJob}.outputs.v3_target_sha }}`, `V3_ADMISSION_DIGEST: \${{ needs.${m.verifyJob}.outputs.v3_admission_digest }}`, 'AUTOMATION_SOURCE_RUN_ID: ${{ inputs.automation_source_run_id }}', 'RUN_ID: ${{ github.run_id }}', 'RUN_ATTEMPT: ${{ github.run_attempt }}', 'REPO: ${{ github.repository }}', 'GH_TOKEN: ${{ github.token }}']
      if (!cl.includes('name: Claim the V3 request id (P10)\n') || ifOf(cl) !== V3 || /continue-on-error/.test(cl) || !cl.includes('          test "$GITHUB_REF" = refs/heads/main\n') || !cl.includes('          test "$(git rev-parse HEAD)" = "$GITHUB_SHA"\n') ||
          !cl.includes(`          node scripts/production-v3-request.mjs claim ${m.mode}\n`) || env.some((e) => !cl.includes(`          ${e}`))) add(`CLAIM_STEP:${file}`)
    }
    const all = splitJobs(text); const needsOf = (body) => { const one = /^ {4}needs: \[([^\]\n]*)\]$/m.exec(body) ?? /^ {4}needs: ([a-z0-9-]+)$/m.exec(body); if (one) return one[1].split(',').map((s) => s.trim()).filter(Boolean); const multi = /^ {4}needs:\n((?: {6}- [a-z0-9-]+\n)+)/m.exec(`${body}\n`); return multi ? [...multi[1].matchAll(/- ([a-z0-9-]+)/g)].map((x) => x[1]) : [] }
    const reaches = (name, seen = new Set()) => { if (seen.has(name)) return false; seen.add(name); const j = all.find((x) => x.name === name); return !!j && needsOf(j.body).some((n) => n === 'claim-v3-request' || reaches(n, seen)) }
    for (const j of all) if (/^ {4}environment\s*:/m.test(j.body) && !reaches(j.name)) add(`CLAIM_ORDER:${file}/${j.name}`)
    for (const j of all) if (/^ {6}contents: write$/m.test(j.body) && !['claim-v3-request', 'tag-and-release'].includes(j.name)) add(`CLAIM_WRITE_SCOPE:${file}/${j.name}`)
  }
  // W7: the Release Engineer circuit breaker never runs for a V3 recovery
  const cb = job(files[RB], 'verify-automated-circuit-breaker')
  if (!cb || !cb.body.includes(`    if: \${{ inputs.automation_source_run_id != '' && needs.verify-rollback.result == 'success' && !${V3} }}`)) add('W7_BREAKER')
  return [...problems].sort()
}

test('P10 workflows: every W1–W7 and IR-02 touch point holds on the candidate workflows', () => {
  assert.deepEqual(checkP10Workflows(WF), [])
})

test('P10 workflows: the trusted App automation contract still holds for the whole workflow set (exact V3-capable initiator guards)', () => {
  const dir = fileURLToPath(new URL('../.github/workflows/', import.meta.url)); const { readdirSync } = process.getBuiltinModule('node:fs')
  const all = Object.fromEntries(readdirSync(dir).filter((f) => /\.ya?ml$/.test(f)).map((f) => [f, readFileSync(dir + f, 'utf8')]))
  assert.deepEqual(checkTrustedAppAutomation(all), [])
  assert.deepEqual(checkTrustedAppAutomation({ ...all, [REL]: all[REL].replace("[ \"$V3_MODE\" != true ] && ", '') }).filter((c) => c.startsWith('INITIATOR_GUARD')).length > 0, true, 'the old Release Engineer guard is no longer accepted in the production workflows')
})

const MUTATIONS = [
  ['W1 artifact input removed', REL, /\n {6}admission_artifact:\n(?: {8}.*\n)+/, '\n', 'W1_INPUT:production-release.yml/admission_artifact'],
  ['W1 validity input removed (rollback)', RB, /\n {6}admission_valid_until:\n(?: {8}.*\n)+/, '\n', 'W1_INPUT:production-rollback.yml/admission_valid_until'],
  ['W2 verifier made conditional on something else', REL, `        if: ${V3}\n        run: |\n          test "$GITHUB_REF"`, "        if: inputs.automation_source_run_id == 'never'\n        run: |\n          test \"$GITHUB_REF\"", 'W2_VERIFY_STEP:production-release.yml'],
  ['W2 verifier made non-fatal', RB, '      - id: v3\n', '      - id: v3\n        continue-on-error: true\n', 'W2_VERIFY_STEP:production-rollback.yml'],
  ['W2 verifier reads the reader keys from the request', REL, 'V3_READER_PUBLIC_KEYS: ${{ vars.V3_READER_PUBLIC_KEYS }}', 'V3_READER_PUBLIC_KEYS: ${{ inputs.admission_artifact }}', 'W2_VERIFY_ENV:production-release.yml'],
  ['W2 verifier runs the wrong mode', RB, 'node scripts/production-v3-request.mjs rollback\n', 'node scripts/production-v3-request.mjs release\n', 'W2_VERIFY_RUN:production-rollback.yml'],
  ['W2 checkout identity proof dropped', REL, '          test "$(git rev-parse HEAD)" = "$GITHUB_SHA"\n          node scripts/production-v3-request.mjs', '          node scripts/production-v3-request.mjs', 'W2_VERIFY_RUN:production-release.yml'],
  ['W2 admitted target not emitted', RB, '      v3_target_sha: ${{ steps.v3.outputs.target_sha }}\n', '', 'W2_OUTPUT:production-rollback.yml'],
  ['W3 Release Engineer provenance runs for V3 ids', REL, `        if: inputs.automation_source_run_id != '' && !${V3}\n        run: |\n          test "$GITHUB_REF" = refs/heads/main\n          node scripts/production-release-request.mjs`, "        if: inputs.automation_source_run_id != ''\n        run: |\n          test \"$GITHUB_REF\" = refs/heads/main\n          node scripts/production-release-request.mjs", 'W3_RE_PROVENANCE:production-release.yml'],
  ['W5 Release Engineer rollback revalidation runs for V3 ids', RB, `        if: inputs.automation_source_run_id != '' && !${V3}\n        run: |\n          test "$GITHUB_REF" = refs/heads/main\n          node scripts/production-auto-rollback-request.mjs`, "        if: inputs.automation_source_run_id != ''\n        run: |\n          test \"$GITHUB_REF\" = refs/heads/main\n          node scripts/production-auto-rollback-request.mjs", 'W3_RE_PROVENANCE:production-rollback.yml'],
  ['W4 the releaser App admitted in the rollback workflow', RB, '[ "$TRIGGERING_ACTOR" = "patelrep-v3-recovery[bot]" ]', '[ "$TRIGGERING_ACTOR" = "patelrep-v3-releaser[bot]" ]', 'W4_GUARD:production-rollback.yml/resolve-and-verify-target'],
  ['W4 the V3 App may re-run', REL, '[ "$TRIGGERING_ACTOR" = "patelrep-v3-releaser[bot]" ] && [ "$RUN_ATTEMPT" = 1 ]', '[ "$TRIGGERING_ACTOR" = "patelrep-v3-releaser[bot]" ]', 'W4_GUARD:production-release.yml/resolve-and-verify-eligibility'],
  ['IR-02 bind step removed (rollback)', RB, /\n {6}- name: Bind the resolved rollback commit to the V3 admission \(P10\)\n(?: {8}.*\n)+/, '\n', 'IR02_BIND:production-rollback.yml'],
  ['IR-02 bind compares against the input, not the signed target', REL, 'V3_ADMITTED_TARGET_SHA: ${{ needs.verify-production-reentry.outputs.v3_target_sha }}\n          RESOLVED_TARGET_SHA', 'V3_ADMITTED_TARGET_SHA: ${{ inputs.release_sha }}\n          RESOLVED_TARGET_SHA', 'IR02_BIND:production-release.yml'],
  ['IR-02 bind made non-fatal', RB, '      - name: Bind the resolved rollback commit to the V3 admission (P10)\n', '      - name: Bind the resolved rollback commit to the V3 admission (P10)\n        continue-on-error: true\n', 'IR02_BIND:production-rollback.yml'],
  ['IR-02 bind against the requested version only', RB, 'RESOLVED_TARGET_SHA: ${{ steps.resolve.outputs.target_sha }}', 'RESOLVED_TARGET_SHA: ${{ inputs.target_version }}', 'IR02_BIND:production-rollback.yml'],
  ['W7 breaker runs for V3 recoveries', RB, ` && !${V3} }}`, ' }}', 'W7_BREAKER'],
  ['shared concurrency lock removed', REL, '  group: production-deploy\n  cancel-in-progress: false\n', '  group: production-release-${{ github.run_id }}\n  cancel-in-progress: false\n', 'DEDUPE_CONCURRENCY:production-release.yml'],
  ['run name no longer carries the request id', RB, "format(' (automated request from run {0})', inputs.automation_source_run_id)", "format(' (automated request)')", 'DEDUPE_RUN_NAME:production-rollback.yml'],
  // V3 activation INT-01 (atomic claim) and INT-02 (no V3 re-run)
  ['INT-01 claim job removed', REL, /\n {2}# V3 activation INT-01[^\n]*\n(?: {2}#[^\n]*\n)* {2}claim-v3-request:\n(?: {4}.*\n| {6}.*\n| {8}.*\n| {10}.*\n)+/, '\n', 'CLAIM_JOB:production-release.yml'],
  ['INT-01 production no longer waits for the claim', REL, 'needs: [verify-production-reentry, claim-v3-request]', 'needs: verify-production-reentry', 'CLAIM_ORDER:production-release.yml/resolve-and-verify-eligibility'],
  ['INT-01 rollback target resolved before the claim', RB, 'needs: [verify-automation-provenance, capture-pre-rollback-runtime, claim-v3-request]', 'needs: [verify-automation-provenance, capture-pre-rollback-runtime]', 'CLAIM_ORDER:production-rollback.yml/resolve-and-verify-target'],
  ['INT-01 claim made non-fatal', RB, '      - name: Claim the V3 request id (P10)\n', '      - name: Claim the V3 request id (P10)\n        continue-on-error: true\n', 'CLAIM_STEP:production-rollback.yml'],
  ['INT-01 claim binds the raw input instead of the verified request', REL, 'V3_VERIFIED_REQUEST_ID: ${{ needs.verify-production-reentry.outputs.v3_request_id }}', 'V3_VERIFIED_REQUEST_ID: ${{ inputs.automation_source_run_id }}', 'CLAIM_STEP:production-release.yml'],
  ['INT-01 claim job given the production environment', RB, '  claim-v3-request:\n    name: Claim the V3 request (P10)\n', '  claim-v3-request:\n    name: Claim the V3 request (P10)\n    environment: production\n', 'CLAIM_JOB:production-rollback.yml'],
  ['INT-01 verified request id no longer emitted', REL, '      v3_request_id: ${{ steps.v3.outputs.request_id }}\n', '', 'CLAIM_OUTPUTS:production-release.yml'],
  ['INT-01 another job gains contents: write', RB, '  capture-pre-rollback-runtime:\n    name: Capture pre-rollback runtime identity\n    needs: verify-automation-provenance\n    runs-on: ubuntu-latest\n    permissions:\n      contents: read\n', '  capture-pre-rollback-runtime:\n    name: Capture pre-rollback runtime identity\n    needs: verify-automation-provenance\n    runs-on: ubuntu-latest\n    permissions:\n      contents: write\n', 'CLAIM_WRITE_SCOPE:production-rollback.yml/capture-pre-rollback-runtime'],
  ['INT-02 V3 re-run refusal removed from one production job', REL, /( {6}- name: Require an authorized initiator for this attempt\n(?: {8}.*\n| {10}.*\n)*? {10}test -n "\$OWNER"\n) {10}if \[ "\$V3_MODE" = true \] && \[ "\$RUN_ATTEMPT" != 1 \][^\n]*\n/, '$1', 'W4_GUARD:production-release.yml/resolve-and-verify-eligibility'],
]
for (const [name, file, from, to, code] of MUTATIONS) {
  test(`P10 workflow mutation is detected: ${name}`, () => {
    const original = WF[file]; const count = typeof from === 'string' ? original.split(from).length - 1 : (original.match(new RegExp(from.source, 'g')) ?? []).length
    assert.ok(count >= 1, `mutation anchor present in ${file}`); const mutated = original.replace(from, to); assert.notEqual(mutated, original)
    const problems = checkP10Workflows({ ...WF, [file]: mutated }); assert.ok(problems.includes(code), `expected ${code}, got ${JSON.stringify(problems)}`)
  })
}

// ---- the real initiator guard shell, executed for the V3 cases (Release Engineer cases: release-engineer-auto-merge-workflow.test.mjs) ----
function guardScript(text) {
  const at = text.indexOf('      - name: Require an authorized initiator for this attempt\n'); assert.ok(at >= 0)
  const lines = text.slice(at).split('\n'); const run = lines.findIndex((l) => l === '        run: |'); const body = []
  for (const line of lines.slice(run + 1)) { if (!line.startsWith('          ')) break; body.push(line.slice(10)) }
  return body.join('\n')
}
const GIT_BASH = 'C:/Program Files/Git/bin/bash.exe'
const BASH = process.platform === 'win32' && existsSync(GIT_BASH) ? GIT_BASH : 'bash'
const runGuard = (script, env) => { const r = spawnSync(BASH, ['-e', '-c', script], { env: { PATH: process.env.PATH, ...env }, encoding: 'utf8' }); assert.equal(r.error, undefined); return r.status }
const OWNER = 'henilllpatelll'; const RE = 'patelrep-release-engineer[bot]'
test('P10 initiator guard (executed): in V3 mode only THIS workflow\'s V3 App on attempt 1 (or the owner); the Release Engineer never; outside V3 mode the V3 App never', () => {
  for (const [file, m] of Object.entries(MODES)) {
    const other = file === REL ? MODES[RB].app : MODES[REL].app; const s = guardScript(WF[file]); const v3 = (o) => ({ OWNER, AUTOMATED: 'true', RUN_ATTEMPT: '1', V3_MODE: 'true', ...o })
    for (const [name, env, status] of [
      ['V3 App, V3 mode, attempt 1', v3({ TRIGGERING_ACTOR: m.app }), 0],
      ['V3 App re-runs', v3({ TRIGGERING_ACTOR: m.app, RUN_ATTEMPT: '2' }), 1],
      ['the other V3 App', v3({ TRIGGERING_ACTOR: other }), 1],
      ['publisher App', v3({ TRIGGERING_ACTOR: 'patelrep-v3-publisher[bot]' }), 1],
      ['Release Engineer in V3 mode', v3({ TRIGGERING_ACTOR: RE }), 1],
      ['V3 App outside V3 mode', v3({ TRIGGERING_ACTOR: m.app, V3_MODE: 'false' }), 1],
      ['V3 App in a manual run', v3({ TRIGGERING_ACTOR: m.app, AUTOMATED: 'false', V3_MODE: 'false' }), 1],
      ['Release Engineer outside V3 mode (unchanged)', v3({ TRIGGERING_ACTOR: RE, V3_MODE: 'false' }), 0],
      ['owner, V3 request, first attempt', v3({ TRIGGERING_ACTOR: OWNER }), 0],
      // INT-02: a single-job re-run of a V3 request reuses the first job's verification and claim, so no later attempt runs, not even the owner's
      ['owner re-runs a V3 request (INT-02)', v3({ TRIGGERING_ACTOR: OWNER, RUN_ATTEMPT: '3' }), 1],
      ['V3 App re-runs one job (INT-02)', v3({ TRIGGERING_ACTOR: m.app, RUN_ATTEMPT: '2' }), 1],
      ['owner re-runs a manual run (unchanged)', v3({ TRIGGERING_ACTOR: OWNER, RUN_ATTEMPT: '3', AUTOMATED: 'false', V3_MODE: 'false' }), 0],
      ['owner re-runs a Release Engineer run (unchanged)', v3({ TRIGGERING_ACTOR: OWNER, RUN_ATTEMPT: '2', V3_MODE: 'false' }), 0],
    ]) assert.equal(runGuard(s, env), status, `${file}: ${name}`)
  }
})
