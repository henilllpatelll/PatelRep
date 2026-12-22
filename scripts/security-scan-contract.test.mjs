// Contract for the CI "Security Scan" job: a dependency finding must fail the job, never pass silently.
// Before this contract both audit steps used continue-on-error and an unexplained --ignore-vuln, so the job
// reported success even while pip-audit / npm audit reported vulnerabilities.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'

const ROOT = path.join(import.meta.dirname, '..')
const ci = fs.readFileSync(path.join(ROOT, '.github', 'workflows', 'ci.yml'), 'utf8')

function securityJob() {
  const start = ci.indexOf('\n  security:\n')
  assert.notEqual(start, -1, 'ci.yml must define the security job')
  const rest = ci.slice(start + 1)
  const next = rest.slice(1).search(/\n  [A-Za-z0-9_-]+:\s*\n/)
  return next === -1 ? rest : rest.slice(0, next + 1)
}

test('Security Scan job keeps its name and both dependency audits', () => {
  const job = securityJob()
  assert.match(job, /name: Security Scan/)
  assert.match(job, /pip-audit -r requirements\.txt/)
  assert.match(job, /npm audit --audit-level=high/)
})

test('Security Scan audits cannot be masked by continue-on-error', () => {
  assert.doesNotMatch(securityJob(), /continue-on-error/)
})

// The ONLY permitted exception (owner decision 2026-12-22): one advisory, with a fixed end date. Another id, a later date or a second
// exception needs a reviewed change here. Once Pillow 13.1.0 is released, delete the workflow block and this constant.
const PILLOW_EXCEPTION = '          if [ "$(date -u +%Y%m%d)" -le 20270105 ]; then exception=(--ignore-vuln CVE-2026-137940); fi\n'

test('Security Scan carries no vulnerability ignore exception except the single dated Pillow one', () => {
  const job = securityJob().replace(/\r\n/g, '\n')
  assert.equal(job.split(PILLOW_EXCEPTION).length, 2, 'exactly the reviewed line, once')
  const rest = job.replace(PILLOW_EXCEPTION, '')
  assert.doesNotMatch(rest, /--ignore-vuln|--ignore\b/)
  assert.doesNotMatch(rest, /audit-level=(critical|none)/)
  assert.deepEqual(job.match(/\bexception\+?=/g), ['exception=', 'exception='], 'the list starts empty and is set only by that line')
})

test('the Pillow exception ends by itself, ignores only its own advisory and never hides an audit failure', () => {
  const job = securityJob().replace(/\r\n/g, '\n')
  const from = job.indexOf('          pip install pip-audit\n')
  const script = job.slice(from, job.indexOf('      - name: Install web deps')).split('\n').map((l) => l.replace(/^ {10}/, '')).join('\n')
  const audit = (day, status = 0) => {
    const stubs = `pip() { :; }; cd() { :; }; date() { echo ${day}; }; pip-audit() { echo "AUDIT $*"; return ${status}; }\n`
    const run = spawnSync('bash', ['-e', '-c', stubs + script], { env: { PATH: process.env.PATH }, encoding: 'utf8' })
    return { status: run.status, out: run.stdout.trim() }
  }
  for (const day of ['20261222', '20270105']) assert.deepEqual(audit(day), { status: 0, out: 'AUDIT -r requirements.txt --strict --ignore-vuln CVE-2026-137940' }, day)
  for (const day of ['20270106', '20280101']) assert.deepEqual(audit(day), { status: 0, out: 'AUDIT -r requirements.txt --strict' }, day)
  assert.equal(audit('20261222', 1).status, 1, 'any other finding still fails the job')
})

test('PatelRep does not call the feature the Pillow exception is about (ImageMath)', () => {
  const hits = []
  const walk = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      if (e.name === '.venv' || e.name === '__pycache__') continue
      const p = path.join(dir, e.name)
      if (e.isDirectory()) walk(p)
      else if (e.name.endsWith('.py') && fs.readFileSync(p, 'utf8').includes('ImageMath')) hits.push(p)
    }
  }
  walk(path.join(ROOT, 'apps', 'api'))
  assert.deepEqual(hits, [])
})

test('pip-audit fails when a dependency cannot be audited', () => {
  assert.match(securityJob(), /pip-audit -r requirements\.txt[^\n]*--strict/)
})

test('python-jose (PYSEC-2026-4298, no patched release) is not a dependency', () => {
  const requirements = fs.readFileSync(path.join(ROOT, 'apps', 'api', 'requirements.txt'), 'utf8')
  assert.doesNotMatch(requirements, /^\s*python-jose/im)
  assert.match(requirements, /^PyJWT\[crypto\]==\d/m)
})

test('sharp override is at or above the librsvg fix (0.35.5)', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'apps', 'web', 'package.json'), 'utf8'))
  const match = String(pkg.overrides?.sharp ?? '').match(/(\d+)\.(\d+)\.(\d+)/)
  assert.ok(match, 'sharp override must be an explicit version range')
  const [major, minor, patch] = match.slice(1).map(Number)
  assert.ok(major > 0 || minor > 35 || (minor === 35 && patch >= 5), `sharp override ${match[0]} < 0.35.5`)
})

// --- CI Gate enforcement: Security Scan must be a required, success-only input of the aggregate gate. ---
const normalized = ci.replace(/\r\n/g, '\n')
const gateJob = normalized.slice(normalized.indexOf('\n  ci-gate:\n'), normalized.indexOf('\n  pr-comment:\n'))
const gateScript = gateJob
  .slice(gateJob.indexOf('        run: |\n') + '        run: |\n'.length)
  .split('\n')
  .map((l) => l.replace(/^ {10}/, ''))
  .join('\n')

const GREEN = {
  LINT_API: 'success', LINT_WEB: 'success', BUILD_WEB: 'success', TEST_WEB_PUBLIC_SMOKE: 'success', TEST_API: 'success', DATABASE_MIGRATION_GATE: 'success',
  SECURITY_SCAN: 'success', TEST_UNIT_WEB: 'success', FEATURE_FLAG_REGISTRY_GATE: 'success', FROZEN_GUARD: 'success', CONTRAST: 'success', I18N_PARITY: 'success',
  ROOM_BOARD_REGRESSION: 'success', ROOM_BOARD_HERMETIC: 'success', RELEASE_WORKFLOW_CONTRACT: 'success', SUPABASE_CLI_APPLY_CONTRACT: 'success',
  ACTIONS_RUNTIME_PRODUCE: 'success', ACTIONS_RUNTIME_CONSUME: 'success', EVENT_NAME: 'pull_request', PR_AUTHOR: 'someone',
}
const runGate = (env) => {
  const run = spawnSync('bash', ['-c', gateScript], { env: { PATH: process.env.PATH, ...GREEN, ...env }, encoding: 'utf8' })
  return { ok: run.status === 0, output: `${run.stdout}${run.stderr}` }
}

test('CI Gate depends on the security job and receives its result', () => {
  const needs = gateJob.slice(gateJob.indexOf('    needs:\n'), gateJob.indexOf('    steps:\n'))
  assert.match(needs, /^\s+- security$/m)
  assert.match(gateJob, /SECURITY_SCAN: \$\{\{ needs\.security\.result \}\}/)
  assert.match(gateScript, /"Security Scan:\$SECURITY_SCAN"/)
})

test('CI Gate fails unless Security Scan is exactly success', () => {
  assert.ok(runGate({}).ok, 'all green passes')
  for (const result of ['failure', 'cancelled', 'skipped', '']) {
    const gate = runGate({ SECURITY_SCAN: result })
    assert.equal(gate.ok, false, `SECURITY_SCAN=${result || '(unset)'}`)
    assert.match(gate.output, /Security Scan completed with/)
  }
})

test('Security Scan is never exempted, including for Dependabot PRs and non-PR events', () => {
  const cases = [
    { PR_AUTHOR: 'dependabot[bot]', ROOM_BOARD_REGRESSION: 'skipped' },
    { EVENT_NAME: 'push', PR_AUTHOR: '' },
    { EVENT_NAME: 'workflow_dispatch', PR_AUTHOR: '' },
  ]
  for (const base of cases) {
    assert.ok(runGate(base).ok, JSON.stringify(base))
    for (const result of ['failure', 'cancelled', 'skipped']) assert.equal(runGate({ ...base, SECURITY_SCAN: result }).ok, false, `${JSON.stringify(base)} ${result}`)
  }
})

test('Security Scan job has no condition that could skip it', () => {
  assert.doesNotMatch(securityJob(), /^\s{4}if:/m)
})

// --- Credential scan: every tracked file of the commit under test, redacted, fail closed, before any dependency install. ---
test('Security Scan runs the credential scanner regression tests and a full tracked-tree scan before installing anything', () => {
  const job = securityJob()
  const tests = job.indexOf('        run: node --test scripts/secret-scan/secret-scan.test.mjs\n')
  const scan = job.indexOf('        run: node scripts/secret-scan/secret-scan.mjs --repo . --rev HEAD\n')
  const installs = ['pip install', 'npm ci'].map((c) => job.indexOf(c))
  assert.ok(tests > 0 && scan > tests, 'regression tests, then the scan')
  assert.ok(installs.every((i) => i > scan), 'the scan runs before any dependency (and its install hooks) is installed')
  assert.doesNotMatch(job, /^\s{8}(?:if|continue-on-error|shell|env):/m, 'no step of the job is conditional, masked, re-shelled or re-configured')
  assert.doesNotMatch(job, /--print-fingerprints|--verbose|--trusted-copy-of/, 'CI never prints fingerprints; the trusted-copy mode belongs to Staging Candidate')
  assert.equal((ci.match(/scripts\/secret-scan\//g) ?? []).length, 2, 'the scanner is invoked only from Security Scan')
})

test('the trusted copy of the scan runs from main in Staging Candidate and gates the Staging Gate', () => {
  const staging = fs.readFileSync(path.join(ROOT, '.github', 'workflows', 'staging-candidate.yml'), 'utf8')
  assert.match(staging, /^ {2}trusted-secret-scan:\n {4}name: Trusted secret scan of the exact candidate\n/m)
  assert.match(staging, /\n {8}working-directory: \.trusted-control-plane\n {8}run: node scripts\/secret-scan\/secret-scan\.mjs --repo "\$CANDIDATE_REPO" --rev "\$CANDIDATE_SHA" --trusted-copy-of scripts\/secret-scan\n/)
  // Staging preparation waits for the trusted secret scan (and, since DH-03, for the trusted provenance check as well).
  assert.match(staging, /\n {2}prepare-staging-database:\n {4}name: [^\n]+\n {4}needs: \[resolve-candidate, trusted-secret-scan, trusted-provenance\]\n/)
  assert.match(staging, /SECRET_SCAN: \$\{\{ needs\.trusted-secret-scan\.result \}\}/)
})

test('release docs no longer describe Security Scan as advisory or outside CI Gate', () => {
  const docs = fs.readFileSync(path.join(ROOT, 'docs', 'RELEASE_PROCESS.md'), 'utf8')
  assert.doesNotMatch(docs, /Security Scan[^\n]*not yet part/i)
  assert.match(docs, /^- `Security Scan`/m)
  assert.doesNotMatch(normalized, /Security scan \(advisory\)/)
})
