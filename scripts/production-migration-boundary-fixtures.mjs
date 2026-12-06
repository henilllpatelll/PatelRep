// Phase 0.2 Phase E (PR-A): shared synthetic fixtures for the production migration boundary suites. Real temporary git
// repositories (candidate commits as data), the real drift evaluator on synthetic history, and fake GitHub / psql / CLI.
// Nothing here connects to a database, GitHub or the network. Not a test file itself (imported by the boundary suites).
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { buildLocalMigrationInventory, evaluateMigrationDrift } from './check-db-drift.mjs'
import { loadMigrations } from './check-migrations.mjs'
import { OBSERVED_FIELDS, REQUIRED_FIELDS } from './production-evidence-role.mjs'
import { APPROVAL_ENVIRONMENT, historyFingerprint, sha256Hex } from './production-migration-authorization.mjs'
import { COMMANDS, EVIDENCE_ROLE_QUERY, SCHEMA_PRODUCER_PATHS, createGit } from './production-migration-boundary.mjs'
import {
  DATABASE_IDENTITY_QUERY, PRODUCER_ANNOTATION_TITLE, RELEASE_WORKFLOW_PATH, SCHEMA_PRODUCER_JOB, SCHEMA_RECORD_FILE, SCHEMA_RECORD_VERSION, SCHEMA_VERIFICATION_ARTIFACT, databaseIdentity,
  producerAnnotationMessage,
} from './production-schema-verification.mjs'

// ---- synthetic git repository --------------------------------------------------------------------------------------------

const roots = []
process.on('exit', () => { for (const root of roots) rmSync(root, { recursive: true, force: true }) })
export const tempDir = (prefix) => { const dir = mkdtempSync(join(tmpdir(), prefix)); roots.push(dir); return dir }

export function repository() {
  const dir = tempDir('pr-a-boundary-')
  // Fixed commit dates keep the "approval is not dated after the carrying commit" check deterministic.
  const dated = { ...process.env, GIT_COMMITTER_DATE: '2026-12-03T00:00:00Z', GIT_AUTHOR_DATE: '2026-12-03T00:00:00Z' }
  const g = (args, input) => execFileSync('git', ['-c', 'core.autocrlf=false', '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], { cwd: dir, encoding: 'utf8', input, env: dated, stdio: ['pipe', 'pipe', 'pipe'] }).trim()
  g(['init', '-q'])
  const blob = (content) => g(['hash-object', '-w', '--stdin'], content)
  // files: { 'a/b.sql': 'text' | { mode, content } } -> commit id (trees built with mktree, so modes and links are exact)
  const commit = (files, parent) => {
    const build = (prefix) => {
      const here = new Map()
      for (const [path, spec] of Object.entries(files)) {
        if (!path.startsWith(prefix)) continue
        const [head, ...tail] = path.slice(prefix.length).split('/')
        if (tail.length) here.set(head, { tree: true })
        else here.set(head, typeof spec === 'string' ? { mode: '100644', content: spec } : spec)
      }
      const lines = [...here].map(([name, entry]) => (entry.tree ? `040000 tree ${build(`${prefix}${name}/`)}\t${name}` : `${entry.mode} blob ${blob(entry.content)}\t${name}`))
      return g(['mktree'], `${lines.join('\n')}\n`)
    }
    return g(['commit-tree', build(''), ...(parent ? ['-p', parent] : []), '-m', 'c'])
  }
  const checkout = (sha) => { g(['update-ref', 'refs/heads/main', sha]); g(['checkout', '-q', '-f', 'main']) }
  return { dir, g, commit, checkout, tree: (sha) => g(['rev-parse', `${sha}^{tree}`]) }
}

export const REPO = 'henilllpatelll/PatelRep'
export const SQL = { '001_a.sql': 'create table a (id int);\n', '002_b.sql': 'create table b (id int);\n', '003_c.sql': 'create table c (id int);\n', '004_d.sql': 'create table d (id int);\n' }
export const digest = (name) => sha256Hex(Buffer.from(SQL[name]))
export const migrations = (...names) => Object.fromEntries(names.map((name) => [`supabase/migrations/${name}`, SQL[name]]))
export const CONTRACTS = 'DO $$ BEGIN PERFORM 1; END $$;\n'
export const CONTRACTS_SHA = sha256Hex(Buffer.from(CONTRACTS))
export const BASE = {
  'supabase/config.toml': 'project_id = "x"\n',
  'supabase/migration-manifest.json': JSON.stringify({ schema_version: 1, migrations: { '001_a.sql': digest('001_a.sql') } }),
  'scripts/tool.mjs': 'export const v = 1\n',
  'scripts/schema-contracts.sql': CONTRACTS,
  // The producer code a durable record is bound to (SCHEMA_PRODUCER_PATHS): synthetic stand-ins.
  ...Object.fromEntries(SCHEMA_PRODUCER_PATHS.map((path) => [path, `// stand-in for ${path}\n`])),
  '.github/workflows/production-release.yml': 'name: release\n',
  'scripts/production-migration-boundary.mjs': 'export const boundary = 1\n',
  'scripts/production-schema-verification.mjs': 'export const producer = 1\n',
}
export const LIVE = migrations('001_a.sql', '002_b.sql')
export const WITH_C = migrations('001_a.sql', '002_b.sql', '003_c.sql')
export const REMOTE = [{ version: '001', name: 'a' }, { version: '002', name: 'b' }]
export const AFTER_C = [...REMOTE, { version: '003', name: 'c' }]
export const NOW = Date.parse('2026-12-03T12:00:00Z')
export const registry = (entries) => JSON.stringify({ schema_version: 1, environment: 'production', description: 'test', entries })

export function entryFor(fx, overrides = {}) {
  return {
    id: 'prod-003-r1', repository: REPO, release_sha: fx.C, release_tree_sha: fx.repo.tree(fx.C), pr_number: 42,
    control_plane_sha: fx.C, base_history_fingerprint: historyFingerprint(REMOTE), files: [{ filename: '003_c.sql', sha256: digest('003_c.sql') }],
    approved_at: '2026-12-03T00:00:00Z', expires_at: '2026-12-08T00:00:00Z', revoked_at: null, review_document: 'docs/production-reviews/prod-003-r1.md',
    ...overrides,
  }
}

/**
 * A = live (001, 002), C = the reviewed candidate (A + 003 unless overridden), optional `between` commit, M = trusted main tip that
 * adds the authorization records (entries computed from this fixture's own commits; `entries: null` = no registry at all).
 */
export function fixture({ entries = (f) => [entryFor(f)], candidateFiles, between, extraM = {} } = {}) {
  const repo = repository()
  const A = repo.commit({ ...BASE, ...LIVE })
  const C = repo.commit(candidateFiles ?? { ...BASE, ...WITH_C }, A)
  const fx = { repo, A, C }
  const mid = between ? repo.commit({ ...BASE, ...WITH_C, ...between }, C) : C
  fx.mid = mid
  const records = entries === null ? {} : { 'supabase/production-reviewed-migrations.json': registry(entries(fx)), 'docs/production-reviews/prod-003-r1.md': '# review\n' }
  fx.M = repo.commit({ ...BASE, ...WITH_C, ...(between ?? {}), ...extraM, ...records }, mid)
  repo.checkout(fx.M)
  return fx
}

export const protectedEnvironment = (name) => ({
  name, can_admins_bypass: false, deployment_branch_policy: { protected_branches: false, custom_branch_policies: true },
  protection_rules: name === APPROVAL_ENVIRONMENT ? [{ type: 'required_reviewers', reviewers: ['owner'] }] : [],
})
export const REQUIRED_KEYS = Object.keys(REQUIRED_FIELDS)
export const ROLE_OK = {
  required: Object.fromEntries(REQUIRED_KEYS.map((key) => [key, true])),
  observed: { temp_on_current_database: true, connectable_databases: 1, callable_invoker_routines: 0, callable_c_language_routines: 0, read_only_role_setting: true, database_identity_readable: true, enabled_event_triggers: 0, unnameable_relation_grants: 0 },
}
assert.deepEqual(Object.keys(ROLE_OK.observed).sort(), Object.keys(OBSERVED_FIELDS).sort())
export const withRole = (patch) => ({ required: { ...ROLE_OK.required, ...patch }, observed: ROLE_OK.observed })
export const APPROVED = [{ state: 'approved', user: { login: 'owner' }, environments: [{ name: APPROVAL_ENVIRONMENT }] }]
export const IDENTITY_RESULT = { system_identifier: '7000000000000000001', database: 'postgres' }
export const IDENTITY = databaseIdentity(IDENTITY_RESULT, { expectedDatabaseHost: 'db.prod.example', expectedSupabaseHost: 'prod.example' })

/** A minimal stored (uncompressed) zip with the given entries, as upload-artifact would serve it (CRC is not checked by the reader). */
export function zipOf(entries) {
  const locals = []
  const centrals = []
  let offset = 0
  for (const [name, text] of entries) {
    const data = Buffer.from(text)
    const nameBytes = Buffer.from(name)
    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt32LE(data.length, 18); local.writeUInt32LE(data.length, 22); local.writeUInt16LE(nameBytes.length, 26)
    const central = Buffer.alloc(46)
    central.writeUInt32LE(0x02014b50, 0); central.writeUInt16LE(20, 4); central.writeUInt16LE(20, 6); central.writeUInt32LE(data.length, 20); central.writeUInt32LE(data.length, 24)
    central.writeUInt16LE(nameBytes.length, 28); central.writeUInt32LE(offset, 42)
    locals.push(local, nameBytes, data)
    centrals.push(central, nameBytes)
    offset += 30 + nameBytes.length + data.length
  }
  const cd = Buffer.concat(centrals)
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(entries.length, 8); end.writeUInt16LE(entries.length, 10); end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(offset, 16)
  return Buffer.concat([...locals, cd, end])
}

export const REPOSITORY_ID = 424242

/**
 * One trusted record set (artifact listing entry, attempt-1 run, producer job, producer annotation, zip) exactly as an earlier
 * trusted release would have left it. `zip` overrides the downloaded bytes; `annotations` overrides the producer's annotations.
 */
export function trustedRecordSet(fx, { record = {}, artifact = {}, run = {}, jobs, annotations, files, zip } = {}) {
  const runId = run.id ?? 900
  const rec = {
    schema: SCHEMA_RECORD_VERSION, mode: 'apply', repository: REPO, run_id: String(runId), run_attempt: '1', control_plane_sha: run.head_sha ?? fx.M, release_sha: fx.C,
    database_identity: IDENTITY, history_fingerprint: historyFingerprint(AFTER_C), contracts_sha256: CONTRACTS_SHA, verified_at: '2026-12-03T10:00:30Z', ...record,
  }
  const bytes = zip ?? zipOf((files ?? [SCHEMA_RECORD_FILE]).map((name) => [name, `${JSON.stringify(rec, null, 2)}\n`]))
  const art = {
    id: 5001, name: SCHEMA_VERIFICATION_ARTIFACT, expired: false, created_at: '2026-12-03T10:01:00Z', size_in_bytes: bytes.length, digest: `sha256:${sha256Hex(bytes)}`,
    workflow_run: { id: runId, repository_id: REPOSITORY_ID, head_repository_id: REPOSITORY_ID, head_branch: 'main', head_sha: rec.control_plane_sha }, ...artifact,
  }
  const r = {
    id: runId, run_attempt: 1, path: RELEASE_WORKFLOW_PATH, event: 'workflow_dispatch', head_branch: 'main', head_sha: fx.M, repository: { full_name: REPO },
    head_repository: { full_name: REPO }, triggering_actor: { login: 'owner' }, actor: { login: 'owner' }, ...run,
  }
  const j = jobs ?? [{ id: 7001, name: SCHEMA_PRODUCER_JOB, run_attempt: 1, status: 'completed', conclusion: 'success', started_at: '2026-12-03T10:00:00Z', completed_at: '2026-12-03T10:02:00Z' }]
  const notes = annotations ?? [{ title: PRODUCER_ANNOTATION_TITLE, annotation_level: 'notice', message: producerAnnotationMessage(art) }]
  return { record: rec, artifact: art, run: r, jobs: j, annotations: notes, zip: bytes }
}

/** The lookup's GitHub I/O over one or more record sets (first = `options`, then `extra` sets built with trustedRecordSet). */
export function recordIo(fx, options = {}) {
  const sets = [trustedRecordSet(fx, options), ...(options.extra ?? [])]
  const io = {
    calls: { download: 0, getRun: 0 },
    repositoryId: () => REPOSITORY_ID,
    listArtifacts: () => sets.map((set) => set.artifact),
    getRun: (id) => { io.calls.getRun += 1; return sets.find((set) => String(set.run.id) === String(id))?.run ?? assert.fail(`run ${id}`) },
    listJobs: (id) => sets.find((set) => String(set.run.id) === String(id))?.jobs ?? [],
    listAnnotations: (jobId) => { const notes = sets.find((set) => set.jobs.some((job) => String(job.id) === String(jobId)))?.annotations ?? []; return { count: notes.length, annotations: notes } },
    download: (artifact) => { io.calls.download += 1; return sets.find((set) => set.artifact === artifact)?.zip ?? assert.fail('unknown artifact') },
  }
  return io
}
export const NO_RECORDS = () => ({
  calls: { download: 0, getRun: 0 }, repositoryId: () => REPOSITORY_ID, listArtifacts: () => [], getRun: () => assert.fail('no run'), listJobs: () => [],
  listAnnotations: () => ({ count: 0, annotations: [] }), download: () => assert.fail('no download'),
})

const valueOf = (value, fallback) => (typeof value === 'function' ? value() : value ?? fallback)

export function deps(fx, overrides = {}) {
  const calls = { outputs: [], runApply: [], verifyApplied: 0, logs: [], summary: [], writes: [], beforeMutation: 0 }
  let remote = overrides.remote ?? REMOTE
  const records = overrides.records ?? NO_RECORDS()
  const d = {
    git: createGit(fx.repo.dir),
    github: {
      mainTip: () => valueOf(overrides.mainTip, fx.M),
      environment: (name) => (overrides.environment ? overrides.environment(name) : protectedEnvironment(name)),
      branchPolicies: () => overrides.branchPolicies ?? [{ name: 'main', type: 'branch' }],
      runApprovals: () => valueOf(overrides.approvals, APPROVED),
      schemaRecords: () => records,
    },
    psqlJson: (url, query) => {
      if (query === EVIDENCE_ROLE_QUERY) return overrides.role ?? ROLE_OK
      if (query === DATABASE_IDENTITY_QUERY) return valueOf(overrides.identity, IDENTITY_RESULT)
      return assert.fail('unexpected query')
    },
    // The REAL drift evaluator, on synthetic history (no psql).
    evaluateLive: ({ migrationsDirectory, allowPending }) => {
      const local = loadMigrations(migrationsDirectory)
      const rows = valueOf(overrides.remoteNow, remote)
      const evaluation = evaluateMigrationDrift({ environment: 'production', remoteRows: rows, localInventory: buildLocalMigrationInventory(local), allowPending })
      const live = { remoteRows: rows, migrations: local, knownHistory: { rows: [] }, forwardRepairs: { repairs: [] }, evaluation }
      return overrides.live ? overrides.live(live) : live
    },
    // Fake CLI apply that behaves like runApply's contract: build a workspace (mirror + authorized files), let `duringBuild`
    // simulate concurrent changes, call the mandatory beforeMutation, and only then "push" (record the versions).
    runApply: (options) => {
      calls.runApply.push(options)
      if (overrides.runApply) return overrides.runApply(options)
      const workspace = tempDir('pr-a-ws-')
      const dir = join(workspace, 'supabase', 'migrations')
      mkdirSync(dir, { recursive: true })
      for (const row of remote) writeFileSync(join(dir, `${row.version}_${row.name}.sql`), '-- mirror\n')
      for (const file of options.allowance.files) copyFileSync(join(options.migrationsDirectory, file.filename), join(dir, file.filename))
      overrides.duringBuild?.({ workspace, dir, options })
      if (typeof options.beforeMutation !== 'function') assert.fail('runApply was called without the mandatory beforeMutation')
      options.beforeMutation({ workspace, pendingFiles: options.allowance.files.map((file) => file.filename) })
      calls.beforeMutation += 1
      remote = [...remote, ...options.allowance.files.map((file) => ({ version: file.filename.slice(0, 3), name: file.filename.slice(4, -4) }))]
      return { applied: options.allowance.files.map((file) => file.filename) }
    },
    verifyApplied: () => { calls.verifyApplied += 1; if (overrides.verifyApplied) overrides.verifyApplied() },
    now: () => valueOf(overrides.now, NOW),
    log: (line) => calls.logs.push(line),
    summary: (markdown) => calls.summary.push(markdown),
    output: (values) => calls.outputs.push(values),
    writeRecord: (directory, file, text) => calls.writes.push({ directory, file, text }),
  }
  return { d, calls }
}

export function env(fx, overrides = {}) {
  return {
    GITHUB_REPOSITORY: REPO, GITHUB_REPOSITORY_OWNER: 'owner', GH_TOKEN: 'ghs_test', GITHUB_REF: 'refs/heads/main', GITHUB_SHA: fx.M, GITHUB_RUN_ID: '1001',
    GITHUB_RUN_ATTEMPT: '1', TARGET_SHA: fx.C, RELEASE_PR_NUMBER: '42', AUTOMATED: 'false', RUNNER_TEMP: tempDir('pr-a-runner-'),
    PRODUCTION_SUPABASE_DB_URL: 'postgresql://evidence:secret@db.prod.example:5432/postgres', PRODUCTION_SUPABASE_URL: 'https://prod.example',
    PRODUCTION_EXPECTED_DATABASE_HOST: 'db.prod.example', PRODUCTION_EXPECTED_SUPABASE_HOST: 'prod.example', STAGING_DATABASE_HOST: 'db.staging.example', STAGING_SUPABASE_HOST: 'staging.example',
    ...overrides,
  }
}

export const preflight = (fx, extra = {}) => {
  const { d, calls } = deps(fx, extra.deps)
  COMMANDS.preflight(env(fx, extra.env), d)
  return calls.outputs[0]
}
export const applyEnv = (fx, p, overrides = {}) => env(fx, {
  PRODUCTION_SUPABASE_DB_URL: 'postgresql://migrator:secret@db.prod.example:5432/postgres',
  PREFLIGHT_STATE: p.state, PREFLIGHT_RUN_ATTEMPT: p.run_attempt, PREFLIGHT_CONTROL_PLANE_SHA: p.control_plane_sha, PREFLIGHT_RELEASE_SHA: p.release_sha,
  PREFLIGHT_HISTORY_FINGERPRINT: p.history_fingerprint, PREFLIGHT_PENDING_FINGERPRINT: p.pending_fingerprint, PREFLIGHT_AUTHORIZATION_ID: p.authorization_id,
  PREFLIGHT_EVALUATED_AT: p.evaluated_at, PREFLIGHT_SCHEMA_VERIFICATION: p.schema_verification, PREFLIGHT_DATABASE_IDENTITY: p.database_identity, ...overrides,
})
/** The schema-record step after the contracts step of the approval-gated job (b = the boundary step's outputs). */
export const recordEnv = (fx, p, b, overrides = {}) => env(fx, {
  PRODUCTION_SUPABASE_DB_URL: 'postgresql://migrator:secret@db.prod.example:5432/postgres',
  SCHEMA_MODE: b.mode, SCHEMA_EXPECTED_HISTORY_FINGERPRINT: b.history_fingerprint, SCHEMA_CONTRACTS_OUTCOME: 'success', PREFLIGHT_DATABASE_IDENTITY: p.database_identity, ...overrides,
})
/** The gate's inputs: preflight outputs p, migrate job result + outputs m (boundary and schema-record step outputs merged). */
export const gateEnv = (p, m) => ({
  PREFLIGHT_RESULT: 'success', PREFLIGHT_STATE: p.state, PREFLIGHT_PENDING: p.pending, PREFLIGHT_HISTORY_FINGERPRINT: p.history_fingerprint,
  PREFLIGHT_PENDING_FINGERPRINT: p.pending_fingerprint, PREFLIGHT_RUN_ATTEMPT: p.run_attempt, PREFLIGHT_CONTROL_PLANE_SHA: p.control_plane_sha, PREFLIGHT_RELEASE_SHA: p.release_sha,
  PREFLIGHT_SCHEMA_VERIFICATION: p.schema_verification ?? '', PREFLIGHT_DATABASE_IDENTITY: p.database_identity ?? '',
  MIGRATE_RESULT: m.result, MIGRATE_STATE: m.state ?? '', MIGRATE_APPLIED_FINGERPRINT: m.applied_fingerprint ?? '', MIGRATE_POST_HISTORY_FINGERPRINT: m.post_history_fingerprint ?? '', MIGRATE_RUN_ATTEMPT: m.run_attempt ?? '',
  MIGRATE_SCHEMA_STATE: m.schema_state ?? '', MIGRATE_SCHEMA_HISTORY_FINGERPRINT: m.schema_history_fingerprint ?? '', MIGRATE_SCHEMA_CONTRACTS_SHA256: m.schema_contracts_sha256 ?? '',
  MIGRATE_SCHEMA_DATABASE_IDENTITY: m.schema_database_identity ?? '', MIGRATE_SCHEMA_RUN_ATTEMPT: m.schema_run_attempt ?? '',
})
export const refuses = (fn, pattern) => assert.throws(fn, (error) => { assert.match(error.message, pattern); return true })

/** The whole approval-gated job (boundary apply in either mode, then schema-record) as one call; returns merged outputs. */
export function approvalJob(fx, p, overrides = {}) {
  const job = deps(fx, overrides)
  COMMANDS.apply(applyEnv(fx, p), job.d)
  const boundary = job.calls.outputs[0]
  COMMANDS['schema-record'](recordEnv(fx, p, boundary), job.d)
  return { outputs: { ...boundary, ...job.calls.outputs[1] }, calls: job.calls, d: job.d }
}
