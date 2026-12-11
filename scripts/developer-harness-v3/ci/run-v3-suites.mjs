// Developer Harness V3 (D3.4) — CI runner for the V3 test suites. NOT wired into any workflow by this PR (activation gate G-V3-CI): wiring it needs the human-approved
// control-plane change in docs/developer-harness-v3/proposals/ (the protected ci.yml pin). It exists so that change can be a one-line step.
//
//   node scripts/developer-harness-v3/ci/run-v3-suites.mjs
// Every test file runs in its OWN `node --test` process, sequentially (`--test-concurrency=1`), with a bounded heap and a REBUILT minimal environment (no inherited secrets,
// proxies or tokens). Exit status is non-zero when ANY file fails, runs zero tests, skips anything (no skip is allowed), is missing from the pinned list, or is unlisted.
// Network independence: V3 tests are hermetic by construction (temp dirs, loopback-free IPC over named pipes / unix sockets, injected clocks). They must not fetch.
import { spawnSync } from 'node:child_process'
import { readdirSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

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

export function minimalEnv() {
  const keep = ['PATH', 'SYSTEMROOT', 'SystemRoot', 'TEMP', 'TMP', 'HOME', 'USERPROFILE', 'LANG']
  return { ...Object.fromEntries(keep.filter((k) => process.env[k] !== undefined).map((k) => [k, process.env[k]])), CI: 'true', NODE_NO_WARNINGS: '1', NODE_OPTIONS: `--max-old-space-size=${HEAP_MB}` }
}

export function runAll({ root = ROOT, files = discover(root), spawn = spawnSync } = {}) {
  const problems = checkRegistry(files); const results = []
  for (const f of files) {
    const r = spawn(process.execPath, ['--test', '--test-reporter=spec', '--test-concurrency=1', path.join(TEST_DIR, f)], { cwd: root, env: minimalEnv(), encoding: 'utf8', timeout: FILE_TIMEOUT_MS, maxBuffer: 64 * 1024 * 1024 })
    const counts = parseCounts(`${r.stdout ?? ''}\n${r.stderr ?? ''}`); const why = judge(counts, r.status ?? -1)
    results.push({ file: f, ...counts, status: r.status, problems: why }); if (why.length) problems.push(...why.map((x) => `${f}:${x}`))
    process.stdout.write(`${why.length ? 'FAIL' : 'ok  '} ${f} tests=${counts.tests} pass=${counts.pass} fail=${counts.fail} skipped=${counts.skipped}\n`)
    // D3.6 integration: a failing file's own output (bounded tail) so a CI failure is diagnosable from the job log. The child env is the rebuilt minimal one (no secrets).
    if (why.length) process.stdout.write(`${`${r.stdout ?? ''}\n${r.stderr ?? ''}`.split('\n').slice(-120).join('\n').slice(-12_000).split('\n').map((l) => `  | ${l}`).join('\n')}\n`)
  }
  return { ok: problems.length === 0, problems, results, total: results.reduce((s, r) => s + (Number.isFinite(r.tests) ? r.tests : 0), 0) }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const r = runAll()
  process.stdout.write(`${JSON.stringify({ ok: r.ok, total_tests: r.total, files: r.results.length, problems: r.problems })}\n`)
  process.exit(r.ok ? 0 : 1)
}
