// Developer Harness V3 (D3.4) — CI runner for the V3 test suites. NOT wired into any workflow by this PR (activation gate G-V3-CI): wiring it needs the human-approved
// control-plane change in docs/developer-harness-v3/proposals/ (the protected ci.yml pin). It exists so that change can be a one-line step.
//
//   node scripts/developer-harness-v3/ci/run-v3-suites.mjs
// Every test file runs in its OWN `node --test` process, sequentially (`--test-concurrency=1`), with a bounded heap and a REBUILT minimal environment (no inherited secrets,
// proxies or tokens). Exit status is non-zero when ANY file fails, runs zero tests, skips anything (no skip is allowed), is missing from the pinned list, or is unlisted.
// Network independence: V3 tests are hermetic by construction (temp dirs, loopback-free IPC over named pipes / unix sockets, injected clocks). They must not fetch.
//
// D3.9-F1 (doc 76 §7) AUTHORITY CONFIGURATION BINDING. The suites that build a release harness run on an AUTHORITY CONFIGURATION (tests/d37-helpers.mjs). The rebuilt child environment used to carry none, so a green run on an
// INTEGRATED checkout silently exercised the historical P8 reconstruction. The runner now selects the configuration from the DIGEST-RECOGNIZED authority state (orchestrator/sim/authority-state.mjs; never from an inherited
// variable): a post-integration checkout runs EVERY file on `integrated` (this checkout's own authority, nothing reconstructed) and then, as a SEPARATELY LABELLED pass that is never counted as integrated verification, the
// historical-reconstruction files on `p8`; a pre-integration checkout runs the single historical pass exactly as before. A partially integrated or unknown authority is REFUSED (exit 1, no test is run). The only variable the
// children receive is the validated value; the rebuilt minimal environment is otherwise unchanged. No workflow edit is needed: the protected step already runs this file.
import { spawnSync } from 'node:child_process'
import { readdirSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { AUTHORITY_CONFIGS, resolveAuthorityConfig } from '../orchestrator/sim/authority-state.mjs'

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..')
export const TEST_DIR = 'scripts/developer-harness-v3/tests'
export const HEAP_MB = 1024
export const FILE_TIMEOUT_MS = 15 * 60_000

/** The pinned test-file list. Adding or removing a V3 test file is a deliberate edit here (so a test cannot silently drop out of CI). */
export const EXPECTED_FILES = Object.freeze(['d33-acceptance-review', 'd33-acceptance', 'd33-egress', 'd33-infra', 'd33-launcher', 'd33-lifecycle', 'd33-resource', 'd33-sampler-retry', 'd33-state-readers', 'd33-subscription',
  'd34-ci-runner', 'd34-context', 'd34-crash', 'd34-engine', 'd34-evidence', 'd34-glue', 'd34-issuer', 'd34-ledger', 'd34-proposals', 'd34-rem-f1-readmission', 'd34-rem-f2-crash', 'd34-rem-f2-preserve', 'd34-rem-f3-intents', 'd34-rem-f3b-verdicts', 'd34-rem-f4-completeness', 'd34-rem-f5-autonomy', 'd34-rem-f6-review-persist', 'd34-rem-round2', 'd34-rem-round3',
  // D3.5 (deliberate registry additions)
  'd35-boundaries', 'd35-cleanup', 'd35-disaster-recovery', 'd35-engineering', 'd35-lifecycle-proposal', 'd35-long-wait', 'd35-recovery', 'd35-resource-interruption', 'd35-review-remediation', 'd35-runner', 'd35-scheduler', 'd35-slots',
  // D3.5 independent-verification remediation (F1 concurrency, F2 dependency basis, F3 process ownership / lock)
  'd35-rem2-f1-concurrency', 'd35-rem2-f2-dependency', 'd35-rem2-f3-engine', 'd35-rem2-f3-lock', 'd35-rem2-f3-runner',
  // D3.6 delivery (deliberate registry additions)
  'd36-authority', 'd36-ci-staging', 'd36-e2e', 'd36-lifecycle', 'd36-proposals', 'd36-reconcile', 'd36-rem-latest-run', 'd36-rem-outcomes', 'd36-rem-stale-eligibility', 'd36-watchdog',
  // D3.7 merge / release / recovery (deliberate registry additions)
  'd37-authority', 'd37-boundaries', 'd37-e2e', 'd37-merge', 'd37-recovery', 'd37-release', 'd37-rem-f2-liveness', 'd37-rem-f3-decision-atomicity',
  // D3.8 operations interface (deliberate registry additions)
  'd38-dashboard', 'd38-e2e', 'd38-maintenance', 'd38-notify', 'd38-owner-decision', 'd38-proposal', 'd38-projection', 'd38-telegram',
  // D3.8 consolidated independent-review remediation (deliberate registry additions)
  'd38-rem-dashboard', 'd38-rem-driver', 'd38-rem-maintenance', 'd38-rem-notify', 'd38-rem-owner', 'd38-rem-p11', 'd38-rem-projection', 'd38-rem-schema', 'd38-rem-signer', 'd38-rem-telegram',
  // D3.8 final targeted remediation (deliberate registry additions: NF-1 notification visibility, NF-2/3/4 owner boundary, NF-5/10 Telegram health)
  'd38-final-driver', 'd38-final-evidence', 'd38-final-maintenance', 'd38-final-notify', 'd38-final-owner', 'd38-final-telegram',
  // D3.8 remaining boundary corrections G-1..G-6 (deliberate registry addition)
  'd38-g-boundaries',
  // V3 activation (deliberate registry additions) — placed here, like D3.9-R2 below, so the protected R31r1 registry hunk keeps its exact context and the D3.9 chain still reverses
  'd39-merge-strategy-verified', 'd39-p10-admission-fields', 'd39-p10-c2-controller-artifact', 'd39-p12r2-policy-transition', 'd39-p12r2c-contract-field', 'd39-p12r2c1-key-separation', 'd39-r57t2-lifecycle-and-release-binding', 'd39-pin-retrieval-durability', 'd39-r38-check-job-binding', 'd39-r42-r43-hardening', 'd39-r57-security-review-policy', 'd39-su-staging-dispatch-binding', 'v3c-live-assembly', 'v3c-witness-recovery-reader', 'v3e-transport-infrastructure', 'd39-int05-job-attribution', 'v3d-issuer-independent-facts', 'v3d-p12r2-seal-wiring', 'v3d-reader-checkpoint-signer', 'v3c-native-helper-driver', 'v3f-operational-adapters', 'v3e2-github-services', 'v3e2-reader-notifier-services', 'v3e3-broker-approval', 'v3e4-authority-rules', 'v3g-signed-policy', 'v3h-pipe-peer-authentication', 'v3i-supervisor-handlers', 'v3j-production-model', 'v3k-live-production-reconciliation', 'v3l-acceptance-client', 'v3m-recovery-continuity', 'v3n-service-entries', 'v3o-staging-displacement-bounded', 'v3p-early-termination', 'v3q-replacement-recovery', 'v3r-worker-custody', 'v3s-authority-delivery', 'v3t-custody-s9', 'v3u-unit-reservation-s10', 'v3v-stop-held-lease-s11', 'v3w-held-lease-escalation-s11', 'v3x-worker-code-install', 'v3y-key-custody', 'v3y-policy-tool', 'v3y-trust-root', 'v3z-acceptance-main', 'v3z-accounts', 'v3z-authority-keygen', 'v3z-grant-tool', 'v3z-init-ledger', 'v3z-helper-install-check', 'v3z-native-helpers', 'v3z-pipe-acceptance', 'v3z-reader-entry', 'v3z-service-entry', 'v3z-service-task', 'v4a-milestones', 'v4b-activation-record', 'v4c-milestone-callers', 'v4d-ended-activation', 'v4e-service-admission', 'v4f-supervisor-watch', 'v4g-supervisor-interrupt',
  // D3.9-R2 targeted acceptance remediation (deliberate registry additions; doc 71) — placed here so the protected R31r1 registry hunk keeps its exact context
  'd39r2-fencing-effects-witness', 'd39r2-release-operations', 'd39r2-restore-authority', 'd39r2-security-evidence',
  // D3.8 protected-CI repair (deliberate registry additions: CI-1 awaited-deadline liveness, CI-2 nested runner strictness, CI-3 F-2 reminders, CI-4 mutation-checker selection)
  'd38-ci-liveness', 'd38-ci-mutation-check', 'd38-ci-nested', 'd38-ci-reminders',
  // D3.9 bounded engineering (deliberate registry additions)
  'd39-evidence', 'd39-exclusion-and-derivation', 'd39-f1-restore-seal', 'd39-h3-legacy-incident', 'd39-health-trust-projection', 'd39-kernel-exclusion', 'd39-live-adapter-ports', 'd39-owner-revocation-chain', 'd39-p8v2-admission-binding', 'd39-r31-delivery-target', 'd39-r31-proposal', 'd39-r49-effect-resolution', 'd39-r50-kept-documents', 'd39-r53-receipt-integrity', 'd39-r54-merge-order', 'd39-r58-range-authentication', 'd39-release-residuals', 'd39-trusted-controls',
  // D3.9-R consolidated independent-review remediation (deliberate registry additions; doc 69)
  'd39r-effect-gate', 'd39r-generation-fencing', 'd39r-health-operations', 'd39r-mutation-classification', 'd39r-post-integration-harness', 'd39r-process-supervision', 'd39r-release-liveness', 'd39r-restore-integrity', 'd39r-revocation-authority', 'd39r-trusted-runtime',
  'evaluator', 'final-review', 'foundation', 'git-facts', 'hardening', 'lifecycle', 'promotion', 'security', 'subscription'].map((n) => `${n}.test.mjs`))

export const discover = (root = ROOT) => readdirSync(path.join(root, TEST_DIR)).filter((f) => f.endsWith('.test.mjs')).sort()

/** @returns {string[]} problems; empty when the discovered list equals the pinned list exactly. */
export function checkRegistry(found = discover(), expected = EXPECTED_FILES) {
  const p = []
  for (const f of found) if (!expected.includes(f)) p.push(`REGISTRY.UNLISTED_TEST_FILE:${f}`)
  for (const f of expected) if (!found.includes(f)) p.push(`REGISTRY.MISSING_TEST_FILE:${f}`)
  return p
}

export const parseCounts = (text) => { const n = (k) => Number((new RegExp(`^ℹ ${k} (\\d+)`, 'm').exec(text) ?? [])[1] ?? NaN); return { tests: n('tests'), pass: n('pass'), fail: n('fail'), skipped: n('skipped'), cancelled: n('cancelled') } }
export const judge = (counts, status) => {
  const p = []
  if (![counts.tests, counts.pass, counts.fail, counts.skipped].every(Number.isFinite)) p.push('RESULT.UNPARSEABLE')
  else {
    if (counts.tests === 0) p.push('RESULT.ZERO_TESTS')
    if (counts.fail !== 0 || counts.cancelled > 0) p.push('RESULT.FAILURES')
    if (counts.skipped !== 0) p.push('RESULT.SKIPS_NOT_ALLOWED')
    if (counts.pass !== counts.tests) p.push('RESULT.PASS_COUNT_MISMATCH')
  }
  if (status !== 0) p.push(`RESULT.NONZERO_EXIT:${status}`)
  return p
}

/**
 * The rebuilt minimal child environment (no inherited secrets, proxies or tokens). D3.9-F1: `authorityConfig`, when given, is the ONE variable added — `DH3_AUTHORITY_CONFIG` — and only after validation against the pinned
 * list; an inherited DH3_AUTHORITY_CONFIG is never forwarded (it is not in the keep list), so the configuration of a child is always the runner's explicit, digest-derived choice or (when none is given) the suites' own
 * digest-derived default (tests/d37-helpers.mjs), never a stale parent value.
 */
export function minimalEnv(authorityConfig = undefined) {
  const keep = ['PATH', 'SYSTEMROOT', 'SystemRoot', 'TEMP', 'TMP', 'HOME', 'USERPROFILE', 'LANG']
  const env = { ...Object.fromEntries(keep.filter((k) => process.env[k] !== undefined).map((k) => [k, process.env[k]])), CI: 'true', NODE_NO_WARNINGS: '1', NODE_OPTIONS: `--max-old-space-size=${HEAP_MB}` }
  if (authorityConfig !== undefined) { if (!AUTHORITY_CONFIGS.includes(authorityConfig)) throw new Error(`AUTHORITY_CONFIG.UNKNOWN:${String(authorityConfig).slice(0, 20)}`); env.DH3_AUTHORITY_CONFIG = authorityConfig }
  return env
}

/**
 * The files whose historical-reconstruction coverage a post-integration run keeps as a SEPARATELY LABELLED pass on `p8`: exactly the suites whose TESTS DIFFER between the integrated and the historical configuration (they
 * register tests conditionally on the configuration, tests/d37-helpers.mjs AUTHORITY_CONFIG). Every other release-harness suite asserts the same invariants under either configuration, and the protected run exercises them on the
 * stricter INTEGRATED authority; their full historical-reconstruction result is recorded as separate evidence (doc 76 §9), not added to the protected step's time budget (the workflow pins `timeout-minutes: 45`). The list is
 * pinned here (deliberate edits only; a registry test requires every configuration-conditional suite to be in it), is a subset of EXPECTED_FILES, and is never counted as integrated-authority verification.
 */
export const HISTORICAL_PASS_FILES = Object.freeze(['d37-release', 'd37-rem-f3-decision-atomicity', 'd39-p8v2-admission-binding'].map((n) => `${n}.test.mjs`))
export const HISTORICAL_PASS_CONFIG = 'p8'

/**
 * Which authority-configuration passes a run performs, from the DIGEST-RECOGNIZED state of `root` (never from the environment): { ok, state, passes:[{label, config, source, files|null (= every file), integrated}] } or
 * { ok:false, problems } when the authority is partially integrated or unknown (fail closed: nothing is run).
 */
export function planAuthorityRuns({ root = ROOT } = {}) {
  const r = resolveAuthorityConfig({ root }); if (!r.ok) return { ok: false, problems: [`AUTHORITY.${r.code}`] }
  if (r.state === 'post_integration') return { ok: true, state: r.state, selected_config: r.config, source: r.source, passes: [
    { label: 'INTEGRATED authority (this checkout\'s own authority and lifecycle; nothing reconstructed)', config: r.config, source: r.source, files: null, integrated: true },
    { label: `HISTORICAL reconstruction (${HISTORICAL_PASS_CONFIG}; labelled, NOT integrated-authority verification)`, config: HISTORICAL_PASS_CONFIG, source: 'historical_pass', files: HISTORICAL_PASS_FILES, integrated: false }] }
  return { ok: true, state: r.state, selected_config: r.config, source: r.source, passes: [{ label: `HISTORICAL ${r.config} (pre-integration checkout)`, config: r.config, source: r.source, files: null, integrated: false }] }
}

function runPass({ root, files, spawn, pass, problems, tag }) {
  const results = []
  for (const f of files) {
    const r = spawn(process.execPath, ['--test', '--test-reporter=spec', '--test-concurrency=1', path.join(TEST_DIR, f)], { cwd: root, env: minimalEnv(pass?.config), encoding: 'utf8', timeout: FILE_TIMEOUT_MS, maxBuffer: 64 * 1024 * 1024 })
    const counts = parseCounts(`${r.stdout ?? ''}\n${r.stderr ?? ''}`); const why = judge(counts, r.status ?? -1)
    results.push({ file: f, ...counts, status: r.status, problems: why }); if (why.length) problems.push(...why.map((x) => `${tag}${f}:${x}`))
    process.stdout.write(`${why.length ? 'FAIL' : 'ok  '} ${f} tests=${counts.tests} pass=${counts.pass} fail=${counts.fail} skipped=${counts.skipped}${pass ? ` config=${pass.config}` : ''}\n`)
    // D3.6 integration: a failing file's own output (bounded tail) so a CI failure is diagnosable from the job log. The child env is the rebuilt minimal one (no secrets).
    if (why.length) process.stdout.write(`${`${r.stdout ?? ''}\n${r.stderr ?? ''}`.split('\n').slice(-120).join('\n').slice(-12_000).split('\n').map((l) => `  | ${l}`).join('\n')}\n`)
  }
  return results
}
const sumTests = (results) => results.reduce((s, r) => s + (Number.isFinite(r.tests) ? r.tests : 0), 0)

/**
 * Runs the registry. With a `plan` (planAuthorityRuns) the FIRST pass is the primary one (its `results` / `total` are what the top-level numbers report) and each further pass is a separately labelled supplementary pass; every
 * pass's configuration is printed per file and recorded in the result. Without a plan (the API used by focused tests) one unlabelled pass runs and the suites resolve their own digest-derived default.
 */
export function runAll({ root = ROOT, files = discover(root), spawn = spawnSync, plan = null } = {}) {
  const problems = checkRegistry(files); const passes = plan ? plan.passes : [null]; const done = []
  for (const [i, pass] of passes.entries()) {
    const sel = pass?.files ? files.filter((f) => pass.files.includes(f)) : files
    if (pass) process.stdout.write(`-- ${i === 0 ? 'primary' : 'supplementary'} pass: ${pass.label}; authority state=${plan.state} config=${pass.config} (${pass.source}); ${sel.length} files\n`)
    const results = runPass({ root, files: sel, spawn, pass, problems, tag: i === 0 ? '' : `pass${i + 1}:` })
    done.push({ label: pass?.label ?? null, config: pass?.config ?? null, integrated: pass?.integrated ?? null, files: results.length, total_tests: sumTests(results), results })
  }
  const primary = done[0]
  return { ok: problems.length === 0, problems, results: primary.results, total: primary.total_tests, authority: plan ? { state: plan.state, selected_config: plan.selected_config, source: plan.source, passes: done.map(({ results, ...rest }) => rest) } : null }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const plan = planAuthorityRuns() // D3.9-F1: digest-recognized; a partially integrated / unknown authority runs NOTHING and fails
  if (!plan.ok) { process.stdout.write(`${JSON.stringify({ ok: false, total_tests: 0, files: 0, problems: plan.problems })}\n`); process.exit(1) }
  const r = runAll({ plan })
  process.stdout.write(`${JSON.stringify({ ok: r.ok, total_tests: r.total, files: r.results.length, problems: r.problems, authority: r.authority })}\n`)
  process.exit(r.ok ? 0 : 1)
}
