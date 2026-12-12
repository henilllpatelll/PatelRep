import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import {
  PINNED_SUPABASE_CLI_VERSION,
  buildVerifiedApplyWorkspace,
  cliEnvironment,
  optionsFromEnvironment,
  parseAppliedMigrations,
  parseDryRunOutput,
  runApply,
  runPlan,
  selectPendingMigrationFiles,
  verifyApplied,
  verifyFetchedMirror,
} from './production-migration-apply-workspace.mjs'
import { historyFingerprint, sha256Hex } from './production-migration-authorization.mjs'
// Phase 0.2 Phase E (PR-A): the authorization-boundary suites run inside this file, which both required runners already execute
// (Release Workflow Contract in ci.yml and `npm run db:test`). Listing them in ci.yml directly would change the byte-pinned
// release-workflow-contract block (scripts/developer-harness-v2-ci-workflow.test.mjs, a V2 enforcement-set file), which needs a
// separate owner-approved protected transition. The last test below fails if any of these imports is removed.
import './production-migration-authorization.test.mjs'
import './production-migration-registry.test.mjs'
import './production-migration-gate.test.mjs'
import './production-migration-approval-workflow.test.mjs'
// Phase 0.2 Phase E (PR-A v5): F1 schema verification, F2 final check + F4 review evidence, F5 evidence role, F3 queue simulation.
import './production-schema-verification.test.mjs'
import './production-migration-final-check.test.mjs'
import './production-evidence-role.test.mjs'
import './production-concurrency-queue-simulation.test.mjs'

const read = (file) => readFileSync(file, 'utf8').replace(/\r\n/g, '\n')
const script = read('scripts/production-migration-apply-workspace.mjs')
const workflow = read('.github/workflows/production-release.yml')

// ---- CLI output parsing ------------------------------------------------------------------------------------------

test('dry-run output is parsed strictly: only the pushed-migration list or "up to date" is accepted', () => {
  const noise = 'DRY RUN: migrations will *not* be pushed to the database.\nConnecting to remote database...\n'
  assert.deepEqual(parseDryRunOutput(`${noise}Would push these migrations:\n • 004_a.sql\n • 204_b.sql\nFinished supabase db push.\n`), ['004_a.sql', '204_b.sql'])
  assert.deepEqual(parseDryRunOutput(`${noise}Remote database is up to date.\nA new version of Supabase CLI is available: v9.9.9 (currently installed v2.112.0)\n`), [])
  for (const bad of [
    `${noise}Remote migration versions not found in local migrations directory.\n`,
    `${noise}Found local migration files to be inserted before the last migration on remote database.\n`,
    `${noise}Would push these migrations:\n • 004_a.sql\nsupabase migration repair --status reverted 1\n`,
    `${noise}Would push these migrations:\n`,
    `${noise}Would push these migrations:\n • not-a-migration.txt\n`,
    '',
  ]) assert.throws(() => parseDryRunOutput(bad), /Supabase CLI dry run/)
})

test('applied migrations are read from the CLI progress lines in order', () => {
  assert.deepEqual(parseAppliedMigrations('Connecting...\nApplying migration 004_a.sql...\nApplying migration 204_b.sql...\nFinished supabase db push.\n'), ['004_a.sql', '204_b.sql'])
})

// ---- pending file selection --------------------------------------------------------------------------------------

const MIGRATIONS = [
  { filename: '042_one.sql', version: '042' }, { filename: '042_two.sql', version: '042' },
  { filename: '204_repair.sql', version: '204' }, { filename: '0301_zero_padded.sql', version: '0301' },
]

test('every pending version must name exactly one repository file; duplicate source files are never selected', () => {
  assert.deepEqual(selectPendingMigrationFiles(['204', '301'], MIGRATIONS), [
    { version: '204', filename: '204_repair.sql' }, { version: '301', filename: '0301_zero_padded.sql' },
  ])
  assert.throws(() => selectPendingMigrationFiles(['42'], MIGRATIONS), /exactly one repository migration file; found 2/)
  assert.throws(() => selectPendingMigrationFiles(['999'], MIGRATIONS), /exactly one repository migration file; found 0/)
})

// ---- fetched mirror verification ---------------------------------------------------------------------------------

function mirrorDirectory(files) {
  const directory = mkdtempSync(join(tmpdir(), 'mirror-test-'))
  for (const file of files) writeFileSync(join(directory, file), '-- mirror\n')
  return directory
}
const REMOTE = [{ version: '001', name: 'a' }, { version: '20260517181733', name: 'x' }]

test('the fetched mirror must equal the live remote version set exactly', () => {
  const ok = mirrorDirectory(['001_a.sql', '20260517181733_x.sql'])
  assert.equal(verifyFetchedMirror(ok, REMOTE).length, 2)
  assert.throws(() => verifyFetchedMirror(mirrorDirectory(['001_a.sql']), REMOTE), /missing: 20260517181733/)
  assert.throws(() => verifyFetchedMirror(mirrorDirectory(['001_a.sql', '20260517181733_x.sql', '002_b.sql']), REMOTE), /extra: 002/)
  assert.throws(() => verifyFetchedMirror(mirrorDirectory(['001_a.sql', '001_b.sql', '20260517181733_x.sql']), REMOTE), /duplicate versions/)
  assert.throws(() => verifyFetchedMirror(mirrorDirectory(['001_a.sql', '20260517181733_x.sql', 'notes.txt']), REMOTE), /unexpected entry/)
  assert.throws(() => verifyFetchedMirror(ok, [...REMOTE, { version: '001', name: 'dup' }]), /duplicate versions/)
})

// ---- workspace build with fakes ----------------------------------------------------------------------------------

function harness(overrides = {}) {
  const root = mkdtempSync(join(tmpdir(), 'apply-unit-'))
  const migrationsDirectory = join(root, 'repo-migrations')
  mkdirSync(migrationsDirectory)
  writeFileSync(join(migrationsDirectory, '001_a.sql'), 'select 1;\n')
  writeFileSync(join(migrationsDirectory, '004_new.sql'), 'select 4;\n')
  for (const [name, content] of Object.entries(overrides.files ?? {})) writeFileSync(join(migrationsDirectory, name), content)
  writeFileSync(join(root, 'config.toml'), 'project_id = "x"\n')
  const runnerTemp = join(root, 'runner')
  mkdirSync(runnerTemp)
  // Phase 0.2 Phase E (PR-A): a mutating apply needs the authorization allowance (exact files, raw-byte digests, history).
  const options = {
    databaseUrl: 'postgresql://user:secret@db.example:5432/postgres',
    runnerTemp, migrationsDirectory, configPath: join(root, 'config.toml'),
    allowance: { id: 'prod-004-r1', files: [{ filename: '004_new.sql', sha256: sha256Hex(Buffer.from('select 4;\n')) }] },
    expectedHistoryFingerprint: historyFingerprint(REMOTE),
    // Phase E PR-A v5 (F2): the boundary's mandatory final check; recorded so call order proves it runs right before the push.
    beforeMutation: (context) => { calls.push('beforeMutation'); finalChecks.push(context) },
    ...(overrides.options ?? {}),
  }
  const calls = []
  const finalChecks = []
  const live = () => ({
    remoteRows: REMOTE,
    migrations: [{ filename: '001_a.sql', version: '001' }, { filename: '004_new.sql', version: '004' }],
    knownHistory: { rows: [{ remoteId: '20260517181733' }] },
    forwardRepairs: { repairs: [] },
    evaluation: {
      status: 'PENDING', missingOnRemote: ['4'], unknownOnRemote: [], unresolvedRemoteRows: [],
      attestedRows: [{ remoteId: '20260517181733' }], duplicateCoverage: { incompleteGroups: [], groups: [] },
    },
  })
  const deps = {
    log: () => {},
    assertTarget: () => calls.push('guard'),
    evaluateLive: () => { calls.push('evaluate'); return (overrides.live ?? live)(calls) },
    runSupabase: (args, { cwd }) => {
      calls.push(args.slice(0, 2).join(' ') + (args.includes('--dry-run') ? ' --dry-run' : ''))
      if (overrides.runSupabase) {
        const handled = overrides.runSupabase(args, { cwd })
        if (handled) return handled
      }
      if (args[0] === '--version') return { status: 0, stdout: `${PINNED_SUPABASE_CLI_VERSION}\n`, stderr: '' }
      if (args[1] === 'fetch') {
        mkdirSync(join(cwd, 'supabase', 'migrations'), { recursive: true })
        for (const file of ['001_a.sql', '20260517181733_x.sql']) writeFileSync(join(cwd, 'supabase', 'migrations', file), '-- production SQL\n')
        return { status: 0, stdout: 'Connecting to remote database...\n', stderr: '' }
      }
      if (args.includes('--dry-run')) return { status: 0, stdout: '', stderr: 'Would push these migrations:\n • 004_new.sql\n' }
      return { status: 0, stdout: '', stderr: 'Applying migration 004_new.sql...\n' }
    },
  }
  return { root, runnerTemp, options, calls, deps, finalChecks }
}
const leftovers = (h) => readdirSync(h.runnerTemp)

test('a verified workspace mirrors history, overlays exactly the pending file, and is removed on cleanup', () => {
  const h = harness()
  const built = buildVerifiedApplyWorkspace(h.options, h.deps)
  assert.deepEqual(readdirSync(join(built.workspace, 'supabase', 'migrations')).sort(), ['001_a.sql', '004_new.sql', '20260517181733_x.sql'])
  assert.equal(readFileSync(join(built.workspace, 'supabase', 'migrations', '004_new.sql'), 'utf8'), 'select 4;\n')
  assert.ok(existsSync(join(built.workspace, 'supabase', 'config.toml')))
  assert.deepEqual(h.calls, ['guard', '--version', 'evaluate', 'migration fetch', 'evaluate', 'db push --dry-run'])
  built.cleanup()
  assert.deepEqual(leftovers(h), [])
})

const failing = (name, overrides, pattern, expectedCalls) => test(`HARD FAIL before mutation: ${name}`, () => {
  const h = harness(overrides)
  assert.throws(() => runApply(h.options, h.deps), pattern)
  assert.deepEqual(leftovers(h), [], 'no workspace (and no production SQL) is left behind')
  assert.ok(!h.calls.includes('db push'), 'the mutating push never runs')
  if (expectedCalls) assert.deepEqual(h.calls, expectedCalls)
})

test('the guard runs before any CLI or database access', () => {
  const h = harness()
  h.deps.assertTarget = () => { h.calls.push('guard'); throw new Error('Refusing production action: nope') }
  assert.throws(() => runApply(h.options, h.deps), /Refusing production action/)
  assert.deepEqual(h.calls, ['guard'])
})
failing('wrong Supabase CLI version', { runSupabase: (args) => (args[0] === '--version' ? { status: 0, stdout: '2.119.0\n', stderr: '' } : null) }, /must be exactly 2\.112\.0/)
failing('unknown production migrations', { live: () => mutate({ unknownOnRemote: ['999'] }) }, /unknown production migrations/)
failing('unresolved production rows', { live: () => mutate({ unresolvedRemoteRows: [{ version: '20260101000000', name: 'x' }] }) }, /unresolved production migration row/)
failing('a known-history attestation is not verified', { live: () => mutate({ attestedRows: [] }) }, /attestations are not all verified/)
failing('duplicate coverage is incomplete', { live: () => mutate({ duplicateCoverage: { incompleteGroups: [{ version: '042' }], groups: [] } }) }, /duplicate migration coverage is incomplete/)
failing('a forward repair is neither applied nor pending', {
  live: () => mutate({ duplicateCoverage: { incompleteGroups: [], groups: [{ forwardRepairs: [{ repairFile: '204_x.sql', status: 'unapplied' }] }] } }),
}, /neither applied nor pending/)
failing('a pending version has no unique repository file', {
  live: () => ({ ...base(), evaluation: { ...base().evaluation, missingOnRemote: ['9'] } }),
}, /exactly one repository migration file; found 0/)
failing('the CLI cannot fetch history', { runSupabase: (args) => (args[1] === 'fetch' ? { status: 1, stdout: '', stderr: 'boom postgresql://user:secret@db.example:5432/postgres' } : null) }, (error) => {
  assert.match(error.message, /migration fetch failed/)
  assert.doesNotMatch(error.message, /secret/)
  return true
})
failing('the fetched mirror disagrees with the live history', {
  runSupabase: (args, { cwd }) => {
    if (args[1] !== 'fetch') return null
    mkdirSync(join(cwd, 'supabase', 'migrations'), { recursive: true })
    writeFileSync(join(cwd, 'supabase', 'migrations', '001_a.sql'), '-- x\n')
    return { status: 0, stdout: '', stderr: '' }
  },
}, /disagrees with live production history/)
failing('production history changes while the workspace is being built', {
  live: (calls) => (calls.filter((call) => call === 'evaluate').length > 1
    ? { ...base(), remoteRows: [...REMOTE, { version: '002', name: 'raced' }] }
    : base()),
}, /changed while the apply workspace was being built/)
failing('the CLI proposes an extra migration', { runSupabase: (args) => (args.includes('--dry-run') ? { status: 0, stdout: '', stderr: 'Would push these migrations:\n • 004_new.sql\n • 001_a.sql\n' } : null) }, /proposes/)
failing('the CLI proposes an omission', { runSupabase: (args) => (args.includes('--dry-run') ? { status: 0, stdout: '', stderr: 'Remote database is up to date.\n' } : null) }, /proposes/)
failing('the CLI proposes a duplicate', { runSupabase: (args) => (args.includes('--dry-run') ? { status: 0, stdout: '', stderr: 'Would push these migrations:\n • 004_new.sql\n • 004_new.sql\n' } : null) }, /proposes/)
failing('the CLI reports remote migrations missing locally', { runSupabase: (args) => (args.includes('--dry-run') ? { status: 0, stdout: '', stderr: 'Remote migration versions not found in local migrations directory.\nsupabase migration repair --status reverted 1\n' } : null) }, /unexpected output/)
failing('the CLI dry run itself fails', { runSupabase: (args) => (args.includes('--dry-run') ? { status: 1, stdout: '', stderr: 'nope' } : null) }, /db push --dry-run failed/)

function base() {
  return {
    remoteRows: REMOTE,
    migrations: [{ filename: '001_a.sql', version: '001' }, { filename: '004_new.sql', version: '004' }],
    knownHistory: { rows: [{ remoteId: '20260517181733' }] },
    forwardRepairs: { repairs: [] },
    evaluation: {
      status: 'PENDING', missingOnRemote: ['4'], unknownOnRemote: [], unresolvedRemoteRows: [],
      attestedRows: [{ remoteId: '20260517181733' }], duplicateCoverage: { incompleteGroups: [], groups: [] },
    },
  }
}
function mutate(evaluationOverrides) {
  const value = base()
  return { ...value, evaluation: { ...value.evaluation, ...evaluationOverrides } }
}

test('remote history holding both 020 and 0201 is handed to the real CLI dry run (no pre-CLI ordering guard)', () => {
  const rows = [...REMOTE, { version: '020', name: 'fix_credits_decimal' }, { version: '0201', name: 'logbook_expires' }]
  const h = harness({
    options: { expectedHistoryFingerprint: historyFingerprint(rows) },
    live: () => ({ ...base(), remoteRows: rows }),
    runSupabase: (args, { cwd }) => {
      if (args[1] !== 'fetch') return null
      mkdirSync(join(cwd, 'supabase', 'migrations'), { recursive: true })
      for (const file of ['001_a.sql', '20260517181733_x.sql', '020_fix_credits_decimal.sql', '0201_logbook_expires.sql']) writeFileSync(join(cwd, 'supabase', 'migrations', file), '-- x\n')
      return { status: 0, stdout: '', stderr: '' }
    },
  })
  const built = buildVerifiedApplyWorkspace(h.options, h.deps)
  assert.deepEqual(h.calls, ['guard', '--version', 'evaluate', 'migration fetch', 'evaluate', 'db push --dry-run'])
  built.cleanup()
})

test('plan never performs a mutating CLI call', () => {
  const h = harness()
  assert.deepEqual(runPlan(h.options, h.deps), { pending: ['004_new.sql'], mirrorCount: 2 })
  assert.ok(h.calls.every((call) => call !== 'db push'))
  assert.deepEqual(leftovers(h), [])
})

test('apply rebuilds from scratch, re-verifies, and only then pushes once', () => {
  const h = harness()
  const workspaces = []
  const inner = h.deps.runSupabase
  h.deps.runSupabase = (args, context) => {
    if (args[1] === 'fetch') workspaces.push(context.cwd)
    return inner(args, context)
  }
  assert.deepEqual(runApply(h.options, h.deps), { applied: ['004_new.sql'] })
  assert.equal(new Set(workspaces).size, 2, 'two independent workspaces')
  assert.deepEqual(h.calls, [
    'guard', '--version', 'evaluate', 'migration fetch', 'evaluate', 'db push --dry-run',
    'guard', '--version', 'evaluate', 'migration fetch', 'evaluate', 'db push --dry-run',
    'beforeMutation',
    'db push',
  ])
  // The final check receives the exact second (verified) workspace, which still exists at that moment.
  assert.equal(h.finalChecks.length, 1)
  assert.equal(h.finalChecks[0].workspace, workspaces[1])
  assert.deepEqual(h.finalChecks[0].pendingFiles, ['004_new.sql'])
  assert.deepEqual(leftovers(h), [])
})

test('apply refuses when the CLI applied something other than the verified plan', () => {
  const h = harness({ runSupabase: (args) => (!args.includes('--dry-run') && args[0] === 'db' ? { status: 0, stdout: 'Applying migration 004_new.sql...\nApplying migration 777_surprise.sql...\n', stderr: '' } : null) })
  assert.throws(() => runApply(h.options, h.deps), /differs from the verified plan/)
  assert.deepEqual(leftovers(h), [])
})

// Phase 0.2 Phase E (PR-A): an allowance always names files, so "nothing pending" now means the authorization no longer matches.
test('apply refuses (and never pushes) when nothing is pending but the authorization names files', () => {
  const h = harness({
    live: () => mutate({ missingOnRemote: [], status: 'CLEAN' }),
    runSupabase: (args) => (args.includes('--dry-run') ? { status: 0, stdout: '', stderr: 'Remote database is up to date.\n' } : null),
  })
  assert.throws(() => runApply(h.options, h.deps), /omit authorized file\(s\): 004_new\.sql/)
  assert.ok(!h.calls.includes('db push'))
  assert.deepEqual(leftovers(h), [])
})

// ---- Phase 0.2 Phase E (PR-A): the authorization allowance is re-proven in every build pass ----------------------------

test('apply without the final pre-mutation verification (F2) refuses before any target, CLI or database access', () => {
  for (const beforeMutation of [undefined, null, 'yes', {}]) {
    const h = harness({ options: { beforeMutation } })
    assert.throws(() => runApply(h.options, h.deps), /requires the final pre-mutation verification/)
    assert.deepEqual(h.calls, [], 'nothing runs')
  }
})

test('apply without an authorization allowance refuses before any target, CLI or database access', () => {
  for (const options of [{ allowance: undefined }, { allowance: { id: 'x', files: [] } }, { expectedHistoryFingerprint: '' }, { expectedHistoryFingerprint: 'f'.repeat(63) }]) {
    const h = harness({ options })
    assert.throws(() => runApply(h.options, h.deps), /requires a verified authorization allowance/)
    assert.deepEqual(h.calls, [], 'nothing runs')
  }
})
failing('the pending file differs from its authorized digest', { options: { allowance: { id: 'x', files: [{ filename: '004_new.sql', sha256: 'a'.repeat(64) }] } } }, /004_new\.sql differs from its authorized digest/, ['guard', '--version', 'evaluate'])
failing('an extra pending migration is not authorized', {
  files: { '005_more.sql': 'select 5;\n' },
  live: () => ({ ...base(), migrations: [...base().migrations, { filename: '005_more.sql', version: '005' }], evaluation: { ...base().evaluation, missingOnRemote: ['4', '5'] } }),
}, /include unauthorized file\(s\): 005_more\.sql/, ['guard', '--version', 'evaluate'])
failing('the CLI plans the authorized files in a different order (refused before any push)', {
  files: { '005_more.sql': 'select 5;\n' },
  options: { allowance: { id: 'x', files: [{ filename: '004_new.sql', sha256: sha256Hex(Buffer.from('select 4;\n')) }, { filename: '005_more.sql', sha256: sha256Hex(Buffer.from('select 5;\n')) }] } },
  live: () => ({ ...base(), migrations: [...base().migrations, { filename: '005_more.sql', version: '005' }], evaluation: { ...base().evaluation, missingOnRemote: ['4', '5'] } }),
  runSupabase: (args) => (args.includes('--dry-run') ? { status: 0, stdout: '', stderr: 'Would push these migrations:\n • 005_more.sql\n • 004_new.sql\n' } : null),
}, /not the authorized order/)
test('the Supabase CLI never receives a GitHub credential', () => {
  const env = cliEnvironment({ PATH: '/bin', GH_TOKEN: 'ghs_x', GITHUB_TOKEN: 'ghs_y', ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'z', PRODUCTION_SUPABASE_DB_URL: 'postgresql://x' })
  assert.deepEqual(Object.keys(env).sort(), ['PATH', 'PRODUCTION_SUPABASE_DB_URL'])
  assert.match(script, /env: cliEnvironment\(\), maxBuffer/)
})
failing('an authorized migration is no longer pending (omitted)', { options: { allowance: { id: 'x', files: [{ filename: '004_new.sql', sha256: sha256Hex(Buffer.from('select 4;\n')) }, { filename: '005_more.sql', sha256: 'b'.repeat(64) }] } } }, /omit authorized file\(s\): 005_more\.sql/)
failing('production history differs from the authorized history', { options: { expectedHistoryFingerprint: 'c'.repeat(64) } }, /differs from the authorized history/, ['guard', '--version', 'evaluate'])
test('HARD FAIL before mutation: the pending file is substituted after the first check (re-hashed after the copy)', () => {
  const h = harness()
  let evaluations = 0
  const inner = h.deps.evaluateLive
  h.deps.evaluateLive = (allowPending) => {
    evaluations += 1
    if (evaluations === 2) writeFileSync(join(h.options.migrationsDirectory, '004_new.sql'), 'drop table tenants;\n')
    return inner(allowPending)
  }
  assert.throws(() => runApply(h.options, h.deps), /004_new\.sql differs from its authorized digest/)
  assert.ok(!h.calls.includes('db push'))
  assert.deepEqual(leftovers(h), [])
})
test('the PR-A boundary suites stay registered in this required test file', () => {
  const self = read('scripts/production-migration-apply-workspace.test.mjs')
  for (const suite of ['production-migration-authorization', 'production-migration-registry', 'production-migration-gate', 'production-migration-approval-workflow',
    'production-schema-verification', 'production-migration-final-check', 'production-evidence-role', 'production-concurrency-queue-simulation']) {
    assert.match(self, new RegExp(`^import '\./${suite}\.test\.mjs'$`, 'm'), suite)
  }
  const ci = read('.github/workflows/ci.yml')
  assert.match(ci, /node --test [^\n]*scripts\/production-migration-apply-workspace\.test\.mjs/)
  assert.match(read('package.json'), /"db:test": "node --test [^"]*scripts\/production-migration-apply-workspace\.test\.mjs/)
})

test('HARD FAIL before mutation: the pending file is substituted between the last check and the copy into the workspace', () => {
  // Evaluation 4 is the second build pass's post-fetch read: the initial re-check already passed, so only the post-copy
  // re-hash (Workspace) can catch bytes swapped right before the copy (mutation-proof for that check).
  const h = harness()
  let evaluations = 0
  const inner = h.deps.evaluateLive
  h.deps.evaluateLive = (allowPending) => {
    evaluations += 1
    if (evaluations === 4) writeFileSync(join(h.options.migrationsDirectory, '004_new.sql'), 'drop table tenants;\n')
    return inner(allowPending)
  }
  assert.throws(() => runApply(h.options, h.deps), /Workspace pending production migrations[\s\S]*004_new\.sql differs from its authorized digest|004_new\.sql differs from its authorized digest/)
  assert.ok(!h.calls.includes('db push'), 'the mutating push never runs')
  assert.deepEqual(leftovers(h), [])
})

test('the CLI entry point no longer offers apply (only plan and verify-applied)', () => {
  assert.match(script, /const commands = \{ plan: runPlan, 'verify-applied': verifyApplied \};/)
  assert.doesNotMatch(script, /apply: runApply/)
})

test('apply passes --yes only to the verified real push and never to fetch or dry runs', () => {
  const h = harness()
  const seen = []
  const inner = h.deps.runSupabase
  h.deps.runSupabase = (args, context) => { seen.push(args); return inner(args, context) }
  runApply(h.options, h.deps)
  for (const args of seen) {
    if (args.includes('--yes')) assert.ok(args[0] === 'db' && !args.includes('--dry-run'))
    assert.ok(!args.includes('repair') && !args.includes('pull') && !args.includes('reset'))
  }
  assert.equal(seen.filter((args) => args.includes('--yes')).length, 1)
})

test('verify-applied requires CLEAN, exact attestations and recorded forward repairs', () => {
  const clean = () => ({
    ...base(),
    forwardRepairs: { repairs: [{ repairFile: '204_x.sql', repairVersion: '204' }] },
    remoteRows: [...REMOTE, { version: '204', name: 'x' }],
    evaluation: { ...base().evaluation, status: 'CLEAN', missingOnRemote: [] },
  })
  const h = harness({ live: clean })
  assert.deepEqual(verifyApplied(h.options, h.deps), { status: 'CLEAN' })
  for (const bad of [
    { ...clean(), evaluation: { ...clean().evaluation, status: 'PENDING' } },
    { ...clean(), remoteRows: REMOTE },
    { ...clean(), evaluation: { ...clean().evaluation, attestedRows: [] } },
  ]) assert.throws(() => verifyApplied(h.options, { ...h.deps, evaluateLive: () => bad }))
})

test('options come only from the environment and never from arguments', () => {
  assert.throws(() => optionsFromEnvironment({}), /PRODUCTION_SUPABASE_DB_URL is required/)
  const options = optionsFromEnvironment({ PRODUCTION_SUPABASE_DB_URL: 'postgresql://x', RUNNER_TEMP: '/tmp/r' })
  assert.equal(options.runnerTemp, '/tmp/r')
  assert.equal(options.aliasRegistryPath, 'supabase/production-migration-aliases.json')
})

// ---- static safety contracts -------------------------------------------------------------------------------------

test('the apply script never repairs, pulls, resets or writes migration history, and never shells out to psql itself', () => {
  assert.doesNotMatch(script, /migration repair|\bdb pull\b|\bdb reset\b|['"]repair['"]|['"]pull['"]/i)
  assert.doesNotMatch(script, /(insert\s+into|update|delete\s+from|truncate|alter\s+table)\s+supabase_migrations/i)
  assert.doesNotMatch(script, /schema_migrations/)
  assert.doesNotMatch(script, /\bpsql\b/, 'history is read only through the shared read-only drift queries')
  assert.match(script, /'migration', 'fetch'/)
  assert.match(script, /'db', 'push'/)
  assert.doesNotMatch(script, /console\.log\([^)]*(databaseUrl|statements)/)
})

test('the production registries stay attestations, never aliases', () => {
  assert.deepEqual(JSON.parse(read('supabase/production-migration-aliases.json')).aliases, [])
  const known = JSON.parse(read('supabase/production-known-history.json')).rows.map((row) => row.remote_id)
  assert.deepEqual(known, ['20260517181733', '20260604070643', '20260724140005'])
})

// ---- production-release.yml contract -----------------------------------------------------------------------------

const job = (name) => {
  const start = workflow.indexOf(`\n  ${name}:`)
  assert.ok(start >= 0, `${name} job exists`)
  const rest = workflow.slice(start + 1)
  const next = rest.slice(1).search(/\n {2}[a-z0-9-]+:\n/)
  return next < 0 ? rest : rest.slice(0, next + 1)
}
const stepIndex = (text, needle) => {
  const index = text.indexOf(needle)
  assert.ok(index >= 0, `${needle} present`)
  return index
}

test('production no longer applies migrations from the normal repository workspace', () => {
  assert.doesNotMatch(workflow, /supabase\s+db\s+push/)
  assert.doesNotMatch(workflow, /supabase\s+migration/)
  assert.doesNotMatch(workflow, /migration repair|db pull/)
  assert.doesNotMatch(workflow, /supabase_migrations|schema_migrations/)
  assert.doesNotMatch(workflow, /continue-on-error/)
})

// Phase 0.2 Phase E (PR-A): the apply runs trusted main's boundary (which calls runApply with the authorization allowance and then
// verifyApplied) inside the approval environment; target guard, drift and post-apply proof run inside that one trusted step.
test('the migrate job applies through the trusted boundary under the approval-gated environment', () => {
  const migrate = job('production-db-migrate')
  assert.match(migrate, /\n {4}environment: production-migration-approval\n/)
  assert.match(migrate, new RegExp(`version: ${PINNED_SUPABASE_CLI_VERSION.replaceAll('.', '\\.')}`))
  const attempt = stepIndex(migrate, 'test "$GITHUB_RUN_ATTEMPT" = 1')
  const checkout = stepIndex(migrate, 'ref: ${{ github.sha }}')
  const apply = stepIndex(migrate, 'node scripts/production-migration-boundary.mjs apply')
  const contracts = stepIndex(migrate, '--file scripts/schema-contracts.sql')
  assert.ok(attempt < checkout && checkout < apply && apply < contracts, 'first attempt, trusted checkout, authorized apply, schema contracts — in order')
  assert.ok(stepIndex(migrate, 'postgresql-client') < apply, 'psql is installed before the boundary reads history')
  assert.doesNotMatch(migrate, /production-migration-apply-workspace\.mjs|target_sha \}\}\n {10}fetch-depth|git checkout --detach/)
  const applyStep = migrate.slice(apply, contracts)
  for (const variable of ['PRODUCTION_SUPABASE_DB_URL: ${{ secrets.PRODUCTION_MIGRATION_DATABASE_URL }}', 'PRODUCTION_SUPABASE_URL', 'PRODUCTION_EXPECTED_DATABASE_HOST', 'PRODUCTION_EXPECTED_SUPABASE_HOST', 'PREFLIGHT_PENDING_FINGERPRINT', 'PREFLIGHT_HISTORY_FINGERPRINT', 'PREFLIGHT_EVALUATED_AT']) {
    assert.ok(applyStep.includes(variable), `${variable} reaches the apply step`)
  }
  const boundary = read('scripts/production-migration-boundary.mjs')
  const fn = boundary.slice(boundary.indexOf('export function apply('), boundary.indexOf('export function gate('))
  for (const [a, b] of [['assertRunApproved', 'deps.runApply'], ['authorize(ctx, deps, candidate, facts)', 'deps.runApply'], ['deps.runApply', 'deps.verifyApplied'], ['deps.verifyApplied', "state: 'applied_verified'"]]) {
    assert.ok(fn.indexOf(a) > 0 && fn.indexOf(a) < fn.indexOf(b), `${a} precedes ${b}`)
  }
  assert.match(fn, /allowance: \{ id: entry\.id, files: entry\.files \}, expectedHistoryFingerprint: facts\.historyFingerprint/)
})

test('the preflight is read-only and never runs the CLI or the apply workspace; the dry run runs twice inside the approved apply', () => {
  const preflight = job('production-db-preflight')
  assert.match(preflight, /\n {4}environment: production-migration-evidence\n/)
  assert.match(preflight, /run: node scripts\/production-migration-boundary\.mjs preflight/)
  assert.doesNotMatch(preflight, /setup-cli|migration-apply-workspace\.mjs|secrets\.PRODUCTION_MIGRATION_DATABASE_URL \}\}\n {8}run: node/)
  assert.match(script, /const first = buildVerifiedApplyWorkspace\(options, deps\);\n {2}first\.cleanup\(\);\n {2}const second = buildVerifiedApplyWorkspace\(options, deps\);/)
})

test('deployment waits for the migration gate, which waits for the migration job', () => {
  assert.match(job('deploy-api'), /needs: \[[^\]]*production-migration-gate[^\]]*\]/)
  assert.match(job('production-migration-gate'), /needs: \[resolve-and-verify-eligibility, production-db-preflight, production-db-migrate\]/)
})

// ---- required CI execution of the real-CLI contract --------------------------------------------------------------

test('CI executes the real pinned-CLI apply contract and the CI Gate requires it', () => {
  const ci = read('.github/workflows/ci.yml')
  const start = ci.indexOf('\n  supabase-cli-apply-contract:')
  assert.ok(start >= 0, 'supabase-cli-apply-contract job exists')
  const section = ci.slice(start, ci.indexOf('\n  ci-gate:'))
  assert.match(section, new RegExp(`version: ${PINNED_SUPABASE_CLI_VERSION.replaceAll('.', '\.')}`))
  assert.match(section, /node --test scripts\/production-migration-apply-cli-contract\.test\.mjs/)
  assert.match(section, /REQUIRE_SUPABASE_CLI_APPLY_CONTRACT: "1"/)
  assert.match(section, /postgresql-client/)
  assert.doesNotMatch(section, /continue-on-error/)
  const gate = ci.slice(ci.indexOf('\n  ci-gate:'), ci.indexOf('\n  pr-comment:'))
  assert.match(gate, /- supabase-cli-apply-contract\n/)
  assert.match(gate, /SUPABASE_CLI_APPLY_CONTRACT: \$\{\{ needs\.supabase-cli-apply-contract\.result \}\}/)
  assert.match(gate, /"Supabase CLI Apply Contract:\$SUPABASE_CLI_APPLY_CONTRACT"/)
})

test('the real-CLI contract fails (never skips) in CI when a prerequisite is missing', () => {
  const contract = read('scripts/production-migration-apply-cli-contract.test.mjs')
  assert.match(contract, /REQUIRE_SUPABASE_CLI_APPLY_CONTRACT === '1'/)
  assert.match(contract, /missing\.length > 0 && REQUIRED/)
})
