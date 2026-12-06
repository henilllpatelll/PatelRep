import assert from 'node:assert/strict'
import test from 'node:test'

import { assertStagingTarget } from './staging-target-guard.mjs'

const safeTarget = {
  databaseUrl: 'postgresql://postgres:password@db.staging-project.supabase.co:5432/postgres',
  supabaseUrl: 'https://staging-project.supabase.co',
  expectedDatabaseHost: 'db.staging-project.supabase.co',
  expectedSupabaseHost: 'staging-project.supabase.co',
  productionDatabaseHost: 'db.production-project.supabase.co',
  productionSupabaseHost: 'production-project.supabase.co',
}

test('allows only the explicitly configured staging database and API hosts', () => {
  assert.doesNotThrow(() => assertStagingTarget(safeTarget))
})

test('blocks a destructive reset when a production database host is supplied', () => {
  assert.throws(
    () => assertStagingTarget({ ...safeTarget, databaseUrl: 'postgresql://postgres:password@db.production-project.supabase.co:5432/postgres' }),
    /expected staging database host/,
  )
})

test('blocks a staging fixture wired to the production Supabase API host', () => {
  assert.throws(
    () => assertStagingTarget({ ...safeTarget, supabaseUrl: 'https://production-project.supabase.co' }),
    /expected staging Supabase host/,
  )
})

// ---- Project binding for shared pooler connections (staging target-guard amendment) -------------------------------------
import { databaseProjectIdentity } from './staging-target-guard.mjs'

const POOLER = 'aws-0-us-east-1.pooler.supabase.com'
const pooledTarget = (user, port = 5432, extra = '') => ({
  ...safeTarget,
  databaseUrl: `postgresql://${user}:password@${POOLER}:${port}/postgres${extra}`,
  expectedDatabaseHost: POOLER,
})

test('recognises every Supabase connection form and the project it names', () => {
  assert.deepEqual(databaseProjectIdentity('postgresql://postgres:p@db.staging-project.supabase.co:5432/postgres'), { form: 'direct', projectRef: 'staging-project', host: 'db.staging-project.supabase.co', port: '5432' })
  assert.equal(databaseProjectIdentity('postgresql://postgres:p@db.staging-project.supabase.co:6543/postgres').form, 'dedicated-pooler')
  assert.deepEqual(databaseProjectIdentity(`postgresql://postgres.staging-project:p@${POOLER}:5432/postgres`), { form: 'shared-session-pooler', projectRef: 'staging-project', host: POOLER, port: '5432' })
  assert.equal(databaseProjectIdentity(`postgresql://postgres.staging-project:p@${POOLER}:6543/postgres`).form, 'shared-transaction-pooler')
  assert.equal(databaseProjectIdentity(`postgresql://postgres%2Estaging-project:p@${POOLER}:5432/postgres`).projectRef, 'staging-project', 'percent-encoded dot')
})

test('a shared session or transaction pooler connection to the staging project passes', () => {
  assert.equal(assertStagingTarget(pooledTarget('postgres.staging-project')).form, 'shared-session-pooler')
  assert.equal(assertStagingTarget(pooledTarget('postgres.staging-project', 6543)).form, 'shared-transaction-pooler')
  assert.equal(assertStagingTarget({ ...safeTarget, databaseUrl: 'postgresql://postgres:p@db.staging-project.supabase.co:6543/postgres' }).form, 'dedicated-pooler')
})

test('another project on the same shared pooler is refused before any database action', () => {
  for (const user of ['postgres.other-project', 'postgres.production-project', 'postgres.staging-projectx', 'postgres.stagingproject']) {
    assert.throws(() => assertStagingTarget(pooledTarget(user)), /another Supabase project|production project/, user)
    assert.throws(() => assertStagingTarget(pooledTarget(user, 6543)), /another Supabase project|production project/, user)
  }
  assert.throws(() => assertStagingTarget(pooledTarget('postgres.production-project')), /another Supabase project/, 'production ref is never the expected one')
})

test('a shared pooler user without a project reference is refused', () => {
  for (const user of ['postgres', '.staging-project', 'postgres.', 'postgres.STAGING_PROJECT']) {
    assert.throws(() => assertStagingTarget(pooledTarget(encodeURIComponent(user))), /does not name a project|names no user/, user)
  }
})

test('target overrides, multiple hosts, unknown forms and unexpected ports are refused', () => {
  for (const extra of ['?host=db.production-project.supabase.co', '?hostaddr=10.0.0.1', '?user=postgres.production-project', '?service=prod', '?port=6543', '?dbname=other', '?HOST=x']) {
    assert.throws(() => assertStagingTarget(pooledTarget('postgres.staging-project', 5432, extra)), /overrides the connection target/, extra)
  }
  assert.doesNotThrow(() => assertStagingTarget(pooledTarget('postgres.staging-project', 5432, '?sslmode=require')))
  assert.throws(() => databaseProjectIdentity('postgresql://postgres:p@203.0.113.7:5432/postgres'), /not a recognised Supabase connection form/)
  assert.throws(() => databaseProjectIdentity('postgresql://postgres:p@db.example:5432/postgres'), /not a recognised Supabase connection form/)
  assert.throws(() => databaseProjectIdentity(`postgresql://postgres.staging-project:p@${POOLER}:5433/postgres`), /unexpected shared pooler port/)
  assert.throws(() => databaseProjectIdentity('postgresql://postgres:p@db.staging-project.supabase.co:5433/postgres'), /unexpected port/)
  assert.throws(() => databaseProjectIdentity('mysql://postgres:p@db.staging-project.supabase.co:5432/postgres'), /not a PostgreSQL URL/)
  assert.throws(() => databaseProjectIdentity('postgresql://postgres.other-project:p@db.staging-project.supabase.co:5432/postgres'), /user names another project/)
})

test('a multi-host connection string is refused (libpq would try each host in turn)', () => {
  for (const hosts of [`${POOLER},db.production-project.supabase.co`, `${POOLER}:5432,db.production-project.supabase.co:5432`]) {
    assert.throws(() => assertStagingTarget({ ...pooledTarget('postgres.staging-project'), databaseUrl: `postgresql://postgres.staging-project:password@${hosts}/postgres` }),
      /more than one host|must be a valid URL|expected staging database host/, hosts)
    assert.throws(() => databaseProjectIdentity(`postgresql://postgres.staging-project:password@${hosts}/postgres`), /more than one host|must be a valid URL/, hosts)
  }
})

// ---- Hardening G-1: no routing-relevant or ambiguous connection option (separate from the original guard mutant G2) ---------
test('G-1: startup options are refused, including a pooler project reference that names another project', () => {
  for (const extra of ['?options=reference%3Dproduction-project', '?options=reference%3Dstaging-project', '?options=-c%20search_path%3Dpublic', '?OPTIONS=reference%3Dother-project']) {
    assert.throws(() => assertStagingTarget(pooledTarget('postgres.staging-project', 6543, extra)), /overrides the connection target \(options\)/, extra)
    assert.throws(() => databaseProjectIdentity(`postgresql://postgres:p@db.staging-project.supabase.co:5432/postgres${extra}`), /overrides the connection target \(options\)/, extra)
  }
  assert.throws(() => assertStagingTarget(pooledTarget('postgres.staging-project', 5432, '?replication=database')), /overrides the connection target \(replication\)/)
})

test('G-1: only exact non-routing libpq keywords, once each, and no fragment', () => {
  for (const extra of ['?reference=production-project', '?pgbouncer=true', '?tenant=other-project', '?requiressl=1', '?SSLMODE=require', '?sslMode=require', '?x=1']) {
    assert.throws(() => assertStagingTarget(pooledTarget('postgres.staging-project', 5432, extra)), /not recognised as non-routing/, extra)
  }
  assert.throws(() => assertStagingTarget(pooledTarget('postgres.staging-project', 5432, '?sslmode=require&sslmode=disable')), /repeats connection parameters \(sslmode\)/)
  assert.throws(() => assertStagingTarget(pooledTarget('postgres.staging-project', 5432, '#fragment')), /has a fragment/)
  assert.throws(() => assertStagingTarget(pooledTarget('postgres.staging-project', 5432, '?sslmode=require#x')), /has a fragment/)
  // Compatibility: the existing direct, dedicated-pooler and shared-pooler forms with ordinary non-routing parameters still pass.
  for (const extra of ['', '?sslmode=require', '?sslmode=verify-full&sslrootcert=%2Fetc%2Fssl%2Fsupabase-ca.crt', '?connect_timeout=10&application_name=staging-ci&keepalives=1']) {
    assert.equal(assertStagingTarget(pooledTarget('postgres.staging-project', 6543, extra)).form, 'shared-transaction-pooler', extra)
    assert.equal(assertStagingTarget({ ...safeTarget, databaseUrl: `postgresql://postgres:password@db.staging-project.supabase.co:5432/postgres${extra}` }).form, 'direct', extra)
    assert.equal(assertStagingTarget({ ...safeTarget, databaseUrl: `postgresql://postgres:password@db.staging-project.supabase.co:6543/postgres${extra}` }).form, 'dedicated-pooler', extra)
  }
})

// ---- Hardening G-2: environment overrides that could redirect the database client --------------------------------------
import { assertNoConnectionEnvironmentOverrides } from './staging-target-guard.mjs'
const ROUTING_ENVIRONMENT = ['PGHOST', 'PGHOSTADDR', 'PGPORT', 'PGDATABASE', 'PGUSER', 'PGSERVICE', 'PGSERVICEFILE', 'PGSYSCONFDIR', 'PGOPTIONS', 'PGTARGETSESSIONATTRS', 'PGLOADBALANCEHOSTS']

test('G-2: every environment variable that can redirect the client is refused, even when empty', () => {
  for (const name of ROUTING_ENVIRONMENT) {
    for (const value of ['10.0.0.1', '']) {
      assert.throws(() => assertStagingTarget({ ...safeTarget, env: { [name]: value } }), new RegExp(`environment variables that can redirect the database connection are set \\(${name}\\)`), `${name}=${value}`)
      assert.throws(() => assertStagingTarget({ ...pooledTarget('postgres.staging-project'), env: { [name]: value } }), /can redirect/, `${name}=${value} (shared pooler)`)
    }
  }
  assert.throws(() => assertNoConnectionEnvironmentOverrides({ PGHOSTADDR: '10.0.0.1', PGSERVICE: 'prod' }), /\(PGHOSTADDR, PGSERVICE\)/)
  assert.throws(() => assertNoConnectionEnvironmentOverrides({ pghostaddr: '10.0.0.1' }), /can redirect/, 'a variable in another case is refused too (fail-closed)')
})

test('G-2: credentials, TLS, timeouts and unrelated variables do not block the guard', () => {
  const env = { PGPASSWORD: 'x', PGPASSFILE: '/nonexistent', PGSSLMODE: 'require', PGSSLROOTCERT: '/ca.pem', PGCONNECT_TIMEOUT: '10', PGAPPNAME: 'ci', PATH: '/usr/bin', HOME: '/home/runner', PGDATA: '/var/lib/postgresql' }
  assert.equal(assertStagingTarget({ ...safeTarget, env }).form, 'direct')
  assert.equal(assertStagingTarget({ ...pooledTarget('postgres.staging-project', 6543), env }).form, 'shared-transaction-pooler')
  assert.doesNotThrow(() => assertNoConnectionEnvironmentOverrides({}))
})

test('G-2: the guard checks the process environment by default (as the CLI entry point and the importing scripts do)', () => {
  const saved = process.env.PGHOSTADDR
  process.env.PGHOSTADDR = '192.0.2.10'
  try {
    assert.throws(() => assertStagingTarget(safeTarget), /can redirect the database connection are set \(PGHOSTADDR\)/)
  } finally {
    if (saved === undefined) delete process.env.PGHOSTADDR
    else process.env.PGHOSTADDR = saved
  }
})

test('the expected project comes from the independent Supabase host and must be a project host', () => {
  assert.throws(() => assertStagingTarget({ ...safeTarget, supabaseUrl: 'https://api.example.com', expectedSupabaseHost: 'api.example.com' }), /not a Supabase project host/)
  // The original host checks are unchanged: same host on both environments is still refused.
  assert.throws(() => assertStagingTarget({ ...pooledTarget('postgres.staging-project'), productionDatabaseHost: POOLER }), /expected staging database host/)
})
