#!/usr/bin/env node

function hostname(value, label) {
  if (!value) throw new Error(`${label} is required.`)
  try {
    return new URL(value).hostname.toLowerCase()
  } catch {
    throw new Error(`${label} must be a valid URL.`)
  }
}

function requiredHost(value, label) {
  const host = value?.trim().toLowerCase()
  if (!host) throw new Error(`${label} is required.`)
  return host
}

/** Supabase API host `<ref>.supabase.co`: the project reference, else null. */
const API_HOST = /^([a-z0-9][a-z0-9-]*)\.supabase\.co$/
/** Direct database host (port 5432) and dedicated pooler (same host, port 6543): `db.<ref>.supabase.co`. */
const DIRECT_HOST = /^db\.([a-z0-9][a-z0-9-]*)\.supabase\.co$/
/** Shared pooler (Supavisor): `aws-<n>-<region>.pooler.supabase.com`, port 5432 (session) or 6543 (transaction); user `<role>.<ref>`. */
const SHARED_POOLER_HOST = /^aws-\d+-[a-z0-9-]+\.pooler\.supabase\.com$/
/**
 * URI query parameters that change the target, the login, the routing or the source of any of them; never accepted in a staging URL.
 * Hardening G-1 adds `options` (startup options: a shared pooler can read a project reference from them, e.g. `reference=<ref>`, which
 * would route to that project while the user names staging) and `replication` (a walsender session instead of a normal one).
 * `servicefile` is not a libpq 17/18 URI keyword but pgx (the Supabase CLI) accepts it.
 */
const TARGET_OVERRIDES = ['host', 'hostaddr', 'port', 'user', 'dbname', 'service', 'servicefile', 'passfile', 'target_session_attrs', 'load_balance_hosts', 'options', 'replication']
/**
 * Every other parameter must be one of these exact libpq keywords (hardening G-1). The list is the libpq 17.6 and 18.1 URI keyword
 * set (derived from the installed clients: the identifiers compiled into libpq, each confirmed by psql's own URI parser) minus the
 * target overrides above and minus `requiressl`, a legacy alias of `sslmode` (ambiguous). They cover TLS, authentication, timeouts,
 * keepalives and client identification, none of which selects the server, database, user or project. Anything else is refused:
 * libpq rejects unknown keywords, but pgx forwards them to the server or pooler as startup parameters.
 */
const NON_ROUTING_PARAMETERS = ['application_name', 'channel_binding', 'client_encoding', 'connect_timeout', 'fallback_application_name', 'gssdelegation', 'gssencmode',
  'gsslib', 'keepalives', 'keepalives_count', 'keepalives_idle', 'keepalives_interval', 'krbsrvname', 'max_protocol_version', 'min_protocol_version', 'oauth_client_id',
  'oauth_client_secret', 'oauth_issuer', 'oauth_scope', 'password', 'require_auth', 'requirepeer', 'scram_client_key', 'scram_server_key', 'ssl_max_protocol_version',
  'ssl_min_protocol_version', 'sslcert', 'sslcertmode', 'sslcompression', 'sslcrl', 'sslcrldir', 'sslkey', 'sslkeylogfile', 'sslmode', 'sslnegotiation', 'sslpassword',
  'sslrootcert', 'sslsni', 'tcp_user_timeout']
/**
 * Environment variables that libpq (or pgx) reads for a parameter the URL leaves unset, so the database client could reach another
 * target while this URL check passes (hardening G-2): PGHOSTADDR redirects the connection while the URL's host name stays (TLS and
 * psql's prompt still show it); PGSERVICE with PGSERVICEFILE or PGSYSCONFDIR pulls host, hostaddr, port, user or dbname from a service
 * file (no service file is read unless a service is named); PGPORT applies when the URL omits the port; PGOPTIONS carries startup
 * options a pooler can route by; PGHOST, PGUSER and PGDATABASE apply when the URL omits them; PGTARGETSESSIONATTRS and
 * PGLOADBALANCEHOSTS change host selection. Derived from the PG* names compiled into libpq 17.6 and 18.1; credentials (PGPASSWORD,
 * PGPASSFILE), TLS and timeout variables do not change the target and are not refused. A variable that is present counts, even empty.
 */
const ENVIRONMENT_OVERRIDES = ['PGHOST', 'PGHOSTADDR', 'PGPORT', 'PGDATABASE', 'PGUSER', 'PGSERVICE', 'PGSERVICEFILE', 'PGSYSCONFDIR', 'PGOPTIONS', 'PGTARGETSESSIONATTRS', 'PGLOADBALANCEHOSTS']

/** Hardening G-2: fail closed when the environment could redirect the database client away from the verified URL target. */
export function assertNoConnectionEnvironmentOverrides(env = process.env) {
  const present = Object.keys(env).filter((name) => ENVIRONMENT_OVERRIDES.includes(name.toUpperCase()))
  if (present.length) throw new Error(`Refusing database action: environment variables that can redirect the database connection are set (${present.sort().join(', ')}).`)
}

export const projectRefOfApiHost = (host) => (API_HOST.exec(host) || [])[1] ?? null

/**
 * The Supabase project a database URL connects to, from the connection form alone (no network). Fails closed on any form it does
 * not recognise, on multiple hosts, and on query parameters that would override the host, port or login.
 */
export function databaseProjectIdentity(databaseUrl, label = 'STAGING_SUPABASE_DB_URL') {
  if (!databaseUrl) throw new Error(`${label} is required.`)
  let url
  try { url = new URL(databaseUrl) } catch { throw new Error(`${label} must be a valid URL.`) }
  if (!['postgresql:', 'postgres:'].includes(url.protocol)) throw new Error(`Refusing database action: ${label} is not a PostgreSQL URL.`)
  const host = url.hostname.toLowerCase()
  if (!host || host.includes(',') || /,/.test(url.host)) throw new Error(`Refusing database action: ${label} names more than one host.`)
  const overrides = [...url.searchParams.keys()].map((key) => key.toLowerCase()).filter((key) => TARGET_OVERRIDES.includes(key))
  if (overrides.length) throw new Error(`Refusing database action: ${label} overrides the connection target (${[...new Set(overrides)].join(', ')}).`)
  // Hardening G-1: only exact, non-routing libpq keywords, each at most once (libpq keeps the last value, pgx the first), and no fragment.
  const keys = [...url.searchParams.keys()]
  const unrecognised = keys.filter((key) => !NON_ROUTING_PARAMETERS.includes(key))
  if (unrecognised.length) throw new Error(`Refusing database action: ${label} uses connection parameters that are not recognised as non-routing (${[...new Set(unrecognised)].join(', ')}).`)
  const repeated = keys.filter((key, index) => keys.indexOf(key) !== index)
  if (repeated.length) throw new Error(`Refusing database action: ${label} repeats connection parameters (${[...new Set(repeated)].join(', ')}).`)
  if (url.hash) throw new Error(`Refusing database action: ${label} has a fragment, which database clients parse differently.`)
  const port = url.port || '5432'
  let user
  try { user = decodeURIComponent(url.username) } catch { throw new Error(`Refusing database action: ${label} has a malformed user name.`) }
  if (!user) throw new Error(`Refusing database action: ${label} names no user.`)
  const direct = DIRECT_HOST.exec(host)
  if (direct) {
    if (!['5432', '6543'].includes(port)) throw new Error(`Refusing database action: ${label} uses an unexpected port for the project host.`)
    // A project-qualified user on the project host must name the same project.
    const dot = user.lastIndexOf('.')
    if (dot >= 0 && user.slice(dot + 1) !== direct[1]) throw new Error(`Refusing database action: ${label} user names another project.`)
    return { form: port === '5432' ? 'direct' : 'dedicated-pooler', projectRef: direct[1], host, port }
  }
  if (SHARED_POOLER_HOST.test(host)) {
    if (!['5432', '6543'].includes(port)) throw new Error(`Refusing database action: ${label} uses an unexpected shared pooler port.`)
    const dot = user.lastIndexOf('.')
    const role = dot > 0 ? user.slice(0, dot) : ''
    const projectRef = dot > 0 ? user.slice(dot + 1) : ''
    if (!role || !/^[a-z0-9][a-z0-9-]*$/.test(projectRef)) throw new Error(`Refusing database action: ${label} does not name a project in its shared pooler user (<role>.<project-ref>).`)
    return { form: port === '5432' ? 'shared-session-pooler' : 'shared-transaction-pooler', projectRef, host, port }
  }
  throw new Error(`Refusing database action: ${label} is not a recognised Supabase connection form (direct, dedicated pooler or shared pooler).`)
}

/**
 * Hard stop before any command that mutates the persistent shared staging database. Staging is never wiped;
 * only forward migrations and idempotent synthetic fixtures may follow this guard.
 * Hostnames are non-secret GitHub Environment variables; credentials never print.
 *
 * Project binding (amendment, 2026-12): the host check alone cannot bind a project on a SHARED pooler, whose regional host serves
 * every project in the region. The database URL's project reference (from the project host, or from the shared pooler user
 * `<role>.<ref>`) must therefore equal the reference of the independently configured STAGING_EXPECTED_SUPABASE_HOST, and must
 * differ from the production project's reference. A connection to another project on the same shared pooler is refused here,
 * before any migration, grant, seed or deployment step.
 *
 * Hardening (G-1, G-2): the URL may carry only exact non-routing libpq keywords, once each, and no fragment; and no environment
 * variable that could redirect the database client (`env`, default process.env) may be present, so the verified URL is the target
 * the client actually reaches. The scripts that import this guard and then start the CLI or psql pass their own environment on.
 */
export function assertStagingTarget({
  databaseUrl,
  supabaseUrl,
  expectedDatabaseHost,
  expectedSupabaseHost,
  productionDatabaseHost = '',
  productionSupabaseHost = '',
  env = process.env,
}) {
  const databaseHost = hostname(databaseUrl, 'STAGING_SUPABASE_DB_URL')
  const apiHost = hostname(supabaseUrl, 'STAGING_SUPABASE_URL')
  const expectedDb = requiredHost(expectedDatabaseHost, 'STAGING_EXPECTED_DATABASE_HOST')
  const expectedApi = requiredHost(expectedSupabaseHost, 'STAGING_EXPECTED_SUPABASE_HOST')
  const productionDb = productionDatabaseHost.trim().toLowerCase()
  const productionApi = productionSupabaseHost.trim().toLowerCase()

  // The original host checks are kept unchanged; the project binding below only adds refusals.
  if (databaseHost !== expectedDb || (productionDb && databaseHost === productionDb)) {
    throw new Error('Refusing database action: database URL is not the expected staging database host.')
  }
  if (apiHost !== expectedApi || (productionApi && apiHost === productionApi)) {
    throw new Error('Refusing database action: Supabase URL is not the expected staging Supabase host.')
  }
  if (expectedDb === productionDb || expectedApi === productionApi) {
    throw new Error('Refusing database action: staging and production host allowlists overlap.')
  }
  const expectedRef = projectRefOfApiHost(expectedApi)
  if (!expectedRef) throw new Error('Refusing database action: STAGING_EXPECTED_SUPABASE_HOST is not a Supabase project host (<ref>.supabase.co).')
  const productionRef = productionApi ? projectRefOfApiHost(productionApi) : null
  const identity = databaseProjectIdentity(databaseUrl)
  assertNoConnectionEnvironmentOverrides(env)
  if (identity.projectRef !== expectedRef) throw new Error('Refusing database action: database URL belongs to another Supabase project than STAGING_EXPECTED_SUPABASE_HOST.')
  if (productionRef && identity.projectRef === productionRef) throw new Error('Refusing database action: database URL belongs to the production project.')
  return identity
}

if (import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  const identity = assertStagingTarget({
    databaseUrl: process.env.STAGING_SUPABASE_DB_URL,
    supabaseUrl: process.env.STAGING_SUPABASE_URL,
    expectedDatabaseHost: process.env.STAGING_EXPECTED_DATABASE_HOST,
    expectedSupabaseHost: process.env.STAGING_EXPECTED_SUPABASE_HOST,
    productionDatabaseHost: process.env.PRODUCTION_DATABASE_HOST,
    productionSupabaseHost: process.env.PRODUCTION_SUPABASE_HOST,
  })
  console.log(`Staging target identity validated (${identity.form}, project bound to STAGING_EXPECTED_SUPABASE_HOST); only non-destructive actions (forward migrations, idempotent fixtures) may run against it.`)
}
