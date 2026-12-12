/**
 * Real-PostgreSQL scenarios for the evidence-role contract (Phase 0.2 Phase E, PR-A v5, F5). Each scenario widens (or, for the
 * negative controls, deliberately does not widen) a least-privilege read-only role and names the required field that must then
 * fail. Shared by the CI real-database test (production-migration-apply-cli-contract.test.mjs, disposable PostgreSQL container)
 * and by owner-run isolated checks against a local throwaway cluster. Setup and teardown run as a superuser; the query runs as
 * the role over its own login, so role-level settings and PUBLIC grants apply exactly as they would in production. Also usable as
 * an owner tool (not a test file): import it from a throwaway script against a disposable local cluster.
 */
const current = (role, verb) => `do $$ begin execute format('${verb} create on database %I ${verb === 'grant' ? 'to' : 'from'} %I', current_database(), '${role}'); end $$`

/** The baseline role: login, read-only by default, table-level SELECT on migration history only (the evaluator reads whole rows). */
export const baselineRole = (role, password) => [
  `create role ${role} login password '${password}' nosuperuser nocreatedb nocreaterole noreplication nobypassrls noinherit`,
  `alter role ${role} set default_transaction_read_only = on`,
  'create schema if not exists supabase_migrations',
  'create table if not exists supabase_migrations.schema_migrations (version text primary key, name text, statements text[])',
  `grant usage on schema supabase_migrations to ${role}`,
  `grant select on supabase_migrations.schema_migrations to ${role}`,
  'create table if not exists public.pr_a_t (id int)',
  'create sequence if not exists public.pr_a_s',
]
export const dropRole = (role) => [`drop owned by ${role}`, `drop role ${role}`, 'drop table if exists public.pr_a_t', 'drop sequence if exists public.pr_a_s']

/*
 * v5.3 (review N-1) helpers. A SECURITY DEFINER operator implementation that takes a session-level advisory lock (not released when
 * the statement that took it fails), so the role's session can prove afterwards that the definer ran. demonstrate() runs the role's
 * statement first (tolerating the error PostgreSQL raises at executor start, after the planner already ran the definer), then refuses
 * unless the lock is held, the session default is still read-only and the role created no temporary object. A scenario using it fails
 * as a scenario error if the route ever stops running the definer, so the regression keeps proving the path it models.
 */
const definerOperatorFunction = (signature, lockKey, body) => `create function pr_a_priv.${signature} returns boolean language plpgsql security definer as $$ begin perform pg_catalog.pg_advisory_lock(${lockKey}); return ${body}; end $$`
const demonstrate = (statement, lockKey, { statementFails }) => [
  ...(statementFails ? ['\\set ON_ERROR_STOP 0', statement, '\\set ON_ERROR_STOP 1'] : [statement]),
  `do $$ begin if pg_catalog.current_setting('default_transaction_read_only') <> 'on' or pg_catalog.pg_my_temp_schema() <> 0 or not exists (select 1 from pg_catalog.pg_locks l`
    + ` where l.locktype = 'advisory' and l.pid = pg_catalog.pg_backend_pid() and l.objid = ${lockKey}) then raise exception 'pr_a: the SECURITY DEFINER operator implementation did not run as modelled'; end if; end $$`,
]
/** Most common values on migration history (the one user relation the role reads): two repeated names, then ANALYZE. Removed after. */
const HISTORY_STATISTICS = Object.freeze({
  setup: ["insert into supabase_migrations.schema_migrations (version, name) select 'pr_a_op_' || g, 'pr_a_op_name_' || (g % 2) from generate_series(1, 40) g", 'analyze supabase_migrations.schema_migrations'],
  teardown: ["delete from supabase_migrations.schema_migrations where version like 'pr\\_a\\_op\\_%'", 'analyze supabase_migrations.schema_migrations'],
})

/** name, setup / teardown SQL (as superuser), the required field that must fail (null = must still pass), optional observed check. */
export const EVIDENCE_ROLE_SCENARIOS = Object.freeze([
  { name: 'baseline least-privilege read-only role passes', setup: () => [], teardown: () => [], fails: null,
    observed: (o) => o.temp_on_current_database === true && o.read_only_role_setting === true && o.database_identity_readable === true },
  { name: 'column-level UPDATE grant', setup: (r) => [`grant update (id) on public.pr_a_t to ${r}`], teardown: (r) => [`revoke update (id) on public.pr_a_t from ${r}`], fails: 'no_table_write' },
  { name: 'INSERT granted to PUBLIC (effective privilege)', setup: () => ['grant insert on public.pr_a_t to public'], teardown: () => ['revoke insert on public.pr_a_t from public'], fails: 'no_table_write' },
  { name: 'TRUNCATE grant', setup: (r) => [`grant truncate on public.pr_a_t to ${r}`], teardown: (r) => [`revoke truncate on public.pr_a_t from ${r}`], fails: 'no_table_write' },
  { name: 'SELECT outside migration history', setup: (r) => [`grant select on public.pr_a_t to ${r}`], teardown: (r) => [`revoke select on public.pr_a_t from ${r}`], fails: 'no_extra_reads' },
  { name: 'SELECT granted to PUBLIC', setup: () => ['grant select on public.pr_a_t to public'], teardown: () => ['revoke select on public.pr_a_t from public'], fails: 'no_extra_reads' },
  { name: 'sequence USAGE (nextval)', setup: (r) => [`grant usage on sequence public.pr_a_s to ${r}`], teardown: (r) => [`revoke usage on sequence public.pr_a_s from ${r}`], fails: 'no_sequence_use' },
  { name: 'sequence UPDATE (setval)', setup: (r) => [`grant update on sequence public.pr_a_s to ${r}`], teardown: (r) => [`revoke update on sequence public.pr_a_s from ${r}`], fails: 'no_sequence_use' },
  { name: 'SECURITY DEFINER function executable through PUBLIC', setup: () => ["create function public.pr_a_definer() returns int language sql security definer as 'select 1'"], teardown: () => ['drop function public.pr_a_definer()'], fails: 'no_definer_execute' },
  { name: 'SECURITY DEFINER procedure executable through PUBLIC', setup: () => ["create procedure public.pr_a_definer_proc() language sql security definer as 'select 1'"], teardown: () => ['drop procedure public.pr_a_definer_proc()'], fails: 'no_definer_execute' },
  { name: 'negative control: SECURITY DEFINER function in a schema the role cannot use', setup: () => ['create schema pr_a_private', "create function pr_a_private.pr_a_definer() returns int language sql security definer as 'select 1'"],
    teardown: () => ['drop schema pr_a_private cascade'], fails: null },
  // v5.2 (review F-1): a definer trigger function the role can EXECUTE is reachable: the role attaches it to its own TEMP table.
  { name: 'SECURITY DEFINER trigger function executable through PUBLIC (attachable to the role\'s own TEMP table)', setup: () => ["create function public.pr_a_trigger() returns trigger language plpgsql security definer as 'begin return new; end'"],
    teardown: () => ['drop function public.pr_a_trigger()'], fails: 'no_definer_execute' },
  { name: 'negative control: SECURITY DEFINER trigger function with EXECUTE revoked from PUBLIC (legitimate restricted trigger)', setup: () => ['create table public.pr_a_trg_t (id int)',
    "create function public.pr_a_trigger() returns trigger language plpgsql security definer as 'begin return new; end'", 'revoke execute on function public.pr_a_trigger() from public',
    'create trigger pr_a_trg after insert on public.pr_a_trg_t for each row execute function public.pr_a_trigger()'],
  teardown: () => ['drop table public.pr_a_trg_t', 'drop function public.pr_a_trigger()'], fails: null },
  { name: 'membership in pg_read_all_data', setup: (r) => [`grant pg_read_all_data to ${r}`], teardown: (r) => [`revoke pg_read_all_data from ${r}`], fails: 'no_role_memberships' },
  { name: 'CREATEDB attribute', setup: (r) => [`alter role ${r} createdb`], teardown: (r) => [`alter role ${r} nocreatedb`], fails: 'no_elevated_attributes' },
  { name: 'BYPASSRLS attribute', setup: (r) => [`alter role ${r} bypassrls`], teardown: (r) => [`alter role ${r} nobypassrls`], fails: 'no_elevated_attributes' },
  { name: 'CREATE on the database', setup: (r) => [current(r, 'grant')], teardown: (r) => [current(r, 'revoke')], fails: 'no_database_create' },
  { name: 'CREATE on schema public', setup: (r) => [`grant create on schema public to ${r}`], teardown: (r) => [`revoke create on schema public from ${r}`], fails: 'no_schema_create' },
  { name: 'owns a table', setup: (r) => ['create table public.pr_a_owned (id int)', `alter table public.pr_a_owned owner to ${r}`], teardown: () => ['drop table if exists public.pr_a_owned'], fails: ['owns_nothing', 'no_table_write', 'no_extra_reads'] },
  { name: 'owns a type', setup: (r) => ["create type public.pr_a_type as enum ('x')", `alter type public.pr_a_type owner to ${r}`], teardown: () => ['drop type if exists public.pr_a_type'], fails: 'owns_nothing' },
  { name: 'owns a large object', setup: (r) => ['select lo_create(424242)', `alter large object 424242 owner to ${r}`], teardown: () => ['select lo_unlink(424242)'], fails: 'owns_nothing' },
  { name: 'defines default privileges', setup: (r) => [`alter default privileges for role ${r} grant select on tables to public`], teardown: (r) => [`alter default privileges for role ${r} revoke select on tables from public`], fails: 'owns_nothing' },
  { name: 'USAGE on a foreign-data wrapper', setup: (r) => ['create foreign data wrapper pr_a_fdw', `grant usage on foreign data wrapper pr_a_fdw to ${r}`], teardown: () => ['drop foreign data wrapper pr_a_fdw cascade'], fails: 'no_foreign_data_usage' },
  { name: 'USAGE on a foreign server', setup: (r) => ['create foreign data wrapper pr_a_fdw2', 'create server pr_a_srv foreign data wrapper pr_a_fdw2', `grant usage on foreign server pr_a_srv to ${r}`],
    teardown: () => ['drop foreign data wrapper pr_a_fdw2 cascade'], fails: 'no_foreign_data_usage' },
  { name: 'read-only session default removed', setup: (r) => [`alter role ${r} reset default_transaction_read_only`], teardown: (r) => [`alter role ${r} set default_transaction_read_only = on`], fails: 'read_only_default' },
  { name: 'migration history no longer readable', setup: (r) => [`revoke select on supabase_migrations.schema_migrations from ${r}`], teardown: (r) => [`grant select on supabase_migrations.schema_migrations to ${r}`], fails: 'history_readable' },
  { name: 'column-scoped history grant is not enough (the evaluator reads whole rows)', setup: (r) => [`revoke select on supabase_migrations.schema_migrations from ${r}`, `grant select (version, name) on supabase_migrations.schema_migrations to ${r}`],
    teardown: (r) => [`revoke select (version, name) on supabase_migrations.schema_migrations from ${r}`, `grant select on supabase_migrations.schema_migrations to ${r}`], fails: 'history_readable' },
  { name: 'SELECT granted on a large object', setup: (r) => ['select lo_create(424243)', `grant select on large object 424243 to ${r}`], teardown: () => ['select lo_unlink(424243)'], fails: 'no_large_object_grants' },
  { name: 'SET granted on a server parameter', setup: (r) => [`grant set on parameter work_mem to ${r}`], teardown: (r) => [`revoke set on parameter work_mem from ${r}`], fails: 'no_parameter_grants' },
  { name: 'MAINTAIN on a table (PostgreSQL 17+)', minVersion: 170000, setup: (r) => [`grant maintain on public.pr_a_t to ${r}`], teardown: (r) => [`revoke maintain on public.pr_a_t from ${r}`], fails: 'no_table_write' },
  // v5.1 (review F-1 / NEW-2): grants on relations in a schema the role cannot use. New schemas carry no USAGE for PUBLIC.
  // Negative controls reproduce the platform shapes seen on staging (synthetic objects): they must pass and be counted.
  { name: 'negative control (F-1): PUBLIC SELECT on a view in a schema the role cannot use (extension-view shape)',
    setup: () => ['create schema pr_a_ext', 'create view pr_a_ext.v as select 1 as x', 'grant select on pr_a_ext.v to public'],
    teardown: () => ['drop schema pr_a_ext cascade'], fails: null, observed: (o) => o.unnameable_relation_grants === 1 },
  { name: 'negative control (F-1): PUBLIC SELECT on a security_invoker view in a schema the role cannot use',
    setup: () => ['create schema pr_a_ext', 'create view pr_a_ext.v with (security_invoker = true) as select 1 as x', 'grant select on pr_a_ext.v to public'],
    teardown: () => ['drop schema pr_a_ext cascade'], fails: null, observed: (o) => o.unnameable_relation_grants === 1 },
  { name: 'negative control (F-1): PUBLIC SELECT and DELETE on a row-level-security table in a schema the role cannot use (scheduler-table shape)',
    setup: () => ['create schema pr_a_sched', 'create table pr_a_sched.j (id int, username text default current_user, command text)', 'alter table pr_a_sched.j enable row level security',
      'create policy pr_a_own on pr_a_sched.j using (username = current_user)', "insert into pr_a_sched.j (id, command) select g, 'cmd-' || (g % 3) from generate_series(1, 200) g",
      'analyze pr_a_sched.j', 'grant select, delete on pr_a_sched.j to public'],
    teardown: () => ['drop schema pr_a_sched cascade'], fails: null, observed: (o) => o.unnameable_relation_grants === 1 },
  { name: 'negative control (F-1): a view owned by its creator (not security_invoker) over an unusable-schema table',
    setup: () => ['create schema pr_a_sched', 'create table pr_a_sched.j (id int, username text default current_user)', 'alter table pr_a_sched.j enable row level security',
      'create policy pr_a_own on pr_a_sched.j using (username = current_user)', 'grant select on pr_a_sched.j to public', 'create schema pr_a_ext', 'create view pr_a_ext.v as select id from pr_a_sched.j', 'grant select on pr_a_ext.v to public'],
    teardown: () => ['drop schema pr_a_ext cascade', 'drop schema pr_a_sched cascade'], fails: null },
  { name: 'negative control (F-1): a string-body routine over an unusable-schema table (names are resolved, so schema USAGE applies)',
    setup: () => ['create schema pr_a_sched', 'create table pr_a_sched.j (id int, username text default current_user)', 'alter table pr_a_sched.j enable row level security',
      'create policy pr_a_own on pr_a_sched.j using (username = current_user)', 'grant select on pr_a_sched.j to public', "create function public.pr_a_string_read() returns bigint language sql as 'select count(*) from pr_a_sched.j'"],
    teardown: () => ['drop function public.pr_a_string_read()', 'drop schema pr_a_sched cascade'], fails: null },
  // Reachable again: every route turns the same grant into a finding.
  { name: 'unusable-schema view SELECT becomes a finding once USAGE is granted to the role', setup: (r) => ['create schema pr_a_ext', 'create view pr_a_ext.v as select 1 as x', 'grant select on pr_a_ext.v to public', `grant usage on schema pr_a_ext to ${r}`],
    teardown: () => ['drop schema pr_a_ext cascade'], fails: 'no_extra_reads' },
  { name: 'unusable-schema view SELECT becomes a finding once USAGE is granted to PUBLIC', setup: () => ['create schema pr_a_ext', 'create view pr_a_ext.v as select 1 as x', 'grant select on pr_a_ext.v to public', 'grant usage on schema pr_a_ext to public'],
    teardown: () => ['drop schema pr_a_ext cascade'], fails: 'no_extra_reads' },
  { name: 'unusable-schema table DELETE becomes a finding once USAGE is granted', setup: (r) => ['create schema pr_a_sched', 'create table pr_a_sched.j (id int, username text default current_user)', 'alter table pr_a_sched.j enable row level security',
    'create policy pr_a_own on pr_a_sched.j using (username = current_user)', 'grant delete on pr_a_sched.j to public', `grant usage on schema pr_a_sched to ${r}`],
  teardown: () => ['drop schema pr_a_sched cascade'], fails: 'no_table_write' },
  { name: 'unusable-schema table without row-level security: planner statistics expose its sampled values', setup: () => ['create schema pr_a_hidden', 'create table pr_a_hidden.t (id int, secret text)', 'grant select on pr_a_hidden.t to public'],
    teardown: () => ['drop schema pr_a_hidden cascade'], fails: 'no_extra_reads' },
  { name: 'unusable-schema column-level SELECT (planner statistics of that column)', setup: (r) => ['create schema pr_a_hidden', 'create table pr_a_hidden.t (id int, secret text)', `grant select (secret) on pr_a_hidden.t to ${r}`],
    teardown: () => ['drop schema pr_a_hidden cascade'], fails: 'no_extra_reads' },
  { name: 'unusable-schema materialized view SELECT (planner statistics)', setup: () => ['create schema pr_a_hidden', 'create materialized view pr_a_hidden.mv as select 1 as x', 'grant select on pr_a_hidden.mv to public'],
    teardown: () => ['drop schema pr_a_hidden cascade'], fails: 'no_extra_reads' },
  { name: 'unusable-schema partitioned table SELECT (planner statistics)', setup: () => ['create schema pr_a_hidden', 'create table pr_a_hidden.p (id int) partition by range (id)', 'grant select on pr_a_hidden.p to public'],
    teardown: () => ['drop schema pr_a_hidden cascade'], fails: 'no_extra_reads' },
  { name: 'unusable-schema foreign table SELECT (planner statistics; no USAGE on the wrapper or server)',
    setup: () => ['create foreign data wrapper pr_a_fdw3', 'create server pr_a_srv3 foreign data wrapper pr_a_fdw3', 'create schema pr_a_hidden', 'create foreign table pr_a_hidden.ft (id int) server pr_a_srv3', 'grant select on pr_a_hidden.ft to public'],
    teardown: () => ['drop schema pr_a_hidden cascade', 'drop foreign data wrapper pr_a_fdw3 cascade'], fails: 'no_extra_reads' },
  { name: 'unusable-schema table read through a security_invoker view (itself in an unusable schema)',
    setup: () => ['create schema pr_a_sched', 'create table pr_a_sched.j (id int, username text default current_user)', 'alter table pr_a_sched.j enable row level security',
      'create policy pr_a_own on pr_a_sched.j using (username = current_user)', 'grant select on pr_a_sched.j to public', 'create schema pr_a_ext', 'create view pr_a_ext.v with (security_invoker = true) as select id from pr_a_sched.j', 'grant select on pr_a_ext.v to public'],
    teardown: () => ['drop schema pr_a_ext cascade', 'drop schema pr_a_sched cascade'], fails: 'no_extra_reads' },
  { name: 'unusable-schema table read by a SQL-standard routine body (BEGIN ATOMIC stores the reference)',
    setup: () => ['create schema pr_a_sched', 'create table pr_a_sched.j (id int, username text default current_user)', 'alter table pr_a_sched.j enable row level security',
      'create policy pr_a_own on pr_a_sched.j using (username = current_user)', 'grant select on pr_a_sched.j to public', 'create schema pr_a_ext', 'create function pr_a_ext.f() returns bigint language sql begin atomic select count(*) from pr_a_sched.j; end'],
    teardown: () => ['drop schema pr_a_ext cascade', 'drop schema pr_a_sched cascade'], fails: 'no_extra_reads' },
  { name: 'unusable-schema table read by another relation\'s row-level security policy (evaluated with the caller\'s privileges)',
    setup: () => ['create schema pr_a_sched', 'create table pr_a_sched.j (id int, username text default current_user)', 'alter table pr_a_sched.j enable row level security',
      'create policy pr_a_own on pr_a_sched.j using (username = current_user)', 'grant select on pr_a_sched.j to public', 'create schema pr_a_ext', 'create table pr_a_ext.g (id int)', 'alter table pr_a_ext.g enable row level security',
      'create policy pr_a_gate on pr_a_ext.g using (exists (select 1 from pr_a_sched.j where j.id = g.id))'],
    teardown: () => ['drop schema pr_a_ext cascade', 'drop schema pr_a_sched cascade'], fails: 'no_extra_reads' },
  { name: 'unusable-schema table DELETE through a SQL-standard procedure body',
    setup: () => ['create schema pr_a_sched', 'create table pr_a_sched.j (id int, username text default current_user)', 'grant delete on pr_a_sched.j to public', 'create schema pr_a_ext',
      'create procedure pr_a_ext.purge() language sql begin atomic delete from pr_a_sched.j; end'],
    teardown: () => ['drop schema pr_a_ext cascade', 'drop schema pr_a_sched cascade'], fails: 'no_table_write' },
  { name: 'unusable-schema MAINTAIN (database-wide VACUUM and ANALYZE name no relation; PostgreSQL 17+)', minVersion: 170000,
    setup: (r) => ['create schema pr_a_hidden', 'create table pr_a_hidden.t (id int)', `grant maintain on pr_a_hidden.t to ${r}`], teardown: () => ['drop schema pr_a_hidden cascade'], fails: 'no_table_write' },
  { name: 'unusable-schema sequence USAGE (nextval accepts the sequence OID)', setup: (r) => ['create schema pr_a_hidden', 'create sequence pr_a_hidden.s', `grant usage on sequence pr_a_hidden.s to ${r}`],
    teardown: () => ['drop schema pr_a_hidden cascade'], fails: 'no_sequence_use' },
  // v5.2 (review F-2): a definer routine in a schema the role cannot use is still reached without its name through stored references.
  { name: 'unusable-schema SECURITY DEFINER function reached through a SQL-standard invoker body', setup: () => ['create schema pr_a_priv', "create function pr_a_priv.d() returns int language sql security definer as 'select 1'",
    'create function public.pr_a_wrap() returns int language sql begin atomic select pr_a_priv.d(); end'], teardown: () => ['drop function public.pr_a_wrap()', 'drop schema pr_a_priv cascade'], fails: 'no_definer_execute' },
  { name: 'unusable-schema SECURITY DEFINER function reached through an operator', setup: () => ['create schema pr_a_priv', "create function pr_a_priv.eq(int, text) returns boolean language sql security definer as 'select true'",
    'create operator public.=== (leftarg = int, rightarg = text, function = pr_a_priv.eq)'], teardown: () => ['drop schema pr_a_priv cascade'], fails: 'no_definer_execute' },
  { name: 'unusable-schema SECURITY DEFINER function reached through a cast', setup: () => ['create type public.pr_a_t1 as (x int)', 'create type public.pr_a_t2 as (x int)', 'create schema pr_a_priv',
    "create function pr_a_priv.c(public.pr_a_t1) returns public.pr_a_t2 language sql security definer as 'select row(1)::public.pr_a_t2'", 'create cast (public.pr_a_t1 as public.pr_a_t2) with function pr_a_priv.c(public.pr_a_t1)'],
  teardown: () => ['drop cast (public.pr_a_t1 as public.pr_a_t2)', 'drop schema pr_a_priv cascade', 'drop type public.pr_a_t2', 'drop type public.pr_a_t1'], fails: 'no_definer_execute' },
  { name: 'unusable-schema SECURITY DEFINER function reached through a domain constraint', setup: () => ['create schema pr_a_priv', "create function pr_a_priv.chk(int) returns boolean language sql security definer as 'select true'",
    'create domain public.pr_a_dom as int check (pr_a_priv.chk(value))'], teardown: () => ['drop domain public.pr_a_dom', 'drop schema pr_a_priv cascade'], fails: 'no_definer_execute' },
  { name: 'SECURITY DEFINER aggregate support function with EXECUTE revoked (support functions are checked against the aggregate owner)', setup: () => ['create schema pr_a_priv',
    "create function pr_a_priv.sfunc(int, int) returns int language sql security definer as 'select $1 + $2'", 'revoke execute on function pr_a_priv.sfunc(int, int) from public',
    'create aggregate public.pr_a_sum(int) (sfunc = pr_a_priv.sfunc, stype = int)'], teardown: () => ['drop aggregate public.pr_a_sum(int)', 'drop schema pr_a_priv cascade'], fails: 'no_definer_execute' },
  { name: 'unusable-schema SECURITY DEFINER function executable through PUBLIC, referenced by a policy', setup: () => ['create schema pr_a_priv', "create function pr_a_priv.gate() returns boolean language sql security definer as 'select true'",
    'create schema pr_a_ext', 'create table pr_a_ext.g (id int)', 'alter table pr_a_ext.g enable row level security', 'create policy pr_a_gate on pr_a_ext.g using (pr_a_priv.gate())'],
  teardown: () => ['drop schema pr_a_ext cascade', 'drop schema pr_a_priv cascade'], fails: 'no_definer_execute' },
  { name: 'negative control: SECURITY DEFINER policy helper with EXECUTE revoked from PUBLIC (policies check the caller\'s EXECUTE)', setup: () => ['create schema pr_a_priv',
    "create function pr_a_priv.gate() returns boolean language sql security definer as 'select true'", 'revoke execute on function pr_a_priv.gate() from public', 'create schema pr_a_ext',
    'create table pr_a_ext.g (id int)', 'alter table pr_a_ext.g enable row level security', 'create policy pr_a_gate on pr_a_ext.g using (pr_a_priv.gate())'],
  teardown: () => ['drop schema pr_a_ext cascade', 'drop schema pr_a_priv cascade'], fails: null },
  { name: 'negative control: SECURITY DEFINER cast function with EXECUTE revoked from PUBLIC (casts check the caller\'s EXECUTE)', setup: () => ['create type public.pr_a_t1 as (x int)', 'create type public.pr_a_t2 as (x int)',
    'create schema pr_a_priv', "create function pr_a_priv.c(public.pr_a_t1) returns public.pr_a_t2 language sql security definer as 'select row(1)::public.pr_a_t2'", 'revoke execute on function pr_a_priv.c(public.pr_a_t1) from public',
    'create cast (public.pr_a_t1 as public.pr_a_t2) with function pr_a_priv.c(public.pr_a_t1)'],
  teardown: () => ['drop cast (public.pr_a_t1 as public.pr_a_t2)', 'drop schema pr_a_priv cascade', 'drop type public.pr_a_t2', 'drop type public.pr_a_t1'], fails: null },
  // v5.3 (review N-1): this was a "negative control" in v5.2 and was wrong. An operator's implementation is NOT caller-checked.
  { name: 'SECURITY DEFINER operator function with EXECUTE revoked from PUBLIC (an operator implementation is not caller-checked; review N-1)', setup: () => ['create schema pr_a_priv',
    "create function pr_a_priv.eq(int, text) returns boolean language sql security definer as 'select true'", 'revoke execute on function pr_a_priv.eq(int, text) from public',
    'create operator public.=== (leftarg = int, rightarg = text, function = pr_a_priv.eq)'], teardown: () => ['drop schema pr_a_priv cascade'], fails: 'no_definer_execute' },
  // v5.3 (review N-1): the paths PostgreSQL takes WITHOUT the caller's EXECUTE, each demonstrated as the role before the evidence query
  // (see demonstrate() below): planner selectivity estimation on the allowlisted migration history (eqsel and scalarltsel run on its
  // most common values; a plain EXPLAIN in the role's default read-only transaction, which then fails at executor start) and
  // type-cache equality (array_eq through a default operator class). EXECUTE is revoked from PUBLIC in every case.
  { name: 'N-1 path: a plain EXPLAIN on migration history runs a SECURITY DEFINER operator implementation with EXECUTE revoked (eqsel; read-only default; no temporary object)',
    setup: () => ['create schema pr_a_priv', definerOperatorFunction('txt_eq(text, text)', 424201, '$1 operator(pg_catalog.=) $2'), 'revoke execute on function pr_a_priv.txt_eq(text, text) from public',
      'create operator public.=== (leftarg = text, rightarg = text, function = pr_a_priv.txt_eq, restrict = eqsel)', ...HISTORY_STATISTICS.setup],
    teardown: () => [...HISTORY_STATISTICS.teardown, 'drop schema pr_a_priv cascade'],
    roleSql: demonstrate("explain select 1 from supabase_migrations.schema_migrations where name operator(public.===) 'pr_a_op_name_1'", 424201, { statementFails: true }), fails: 'no_definer_execute' },
  { name: 'N-1 path: a plain EXPLAIN on migration history runs a SECURITY DEFINER operator implementation with EXECUTE revoked (scalarltsel; read-only default; no temporary object)',
    setup: () => ['create schema pr_a_priv', definerOperatorFunction('txt_lt(text, text)', 424202, '$1 operator(pg_catalog.<) $2'), 'revoke execute on function pr_a_priv.txt_lt(text, text) from public',
      'create operator public.<<< (leftarg = text, rightarg = text, function = pr_a_priv.txt_lt, restrict = scalarltsel)', ...HISTORY_STATISTICS.setup],
    teardown: () => [...HISTORY_STATISTICS.teardown, 'drop schema pr_a_priv cascade'],
    roleSql: demonstrate("explain select 1 from supabase_migrations.schema_migrations where name operator(public.<<<) 'pr_a_op_name_1'", 424202, { statementFails: true }), fails: 'no_definer_execute' },
  { name: 'N-1 path: array_eq runs a SECURITY DEFINER equality implementation with EXECUTE revoked through a default operator class (type cache; read-only default; no temporary object)',
    setup: () => ['create schema pr_a_priv', definerOperatorFunction('pt_eq(point, point)', 424203, '$1 operator(pg_catalog.~=) $2'), 'revoke execute on function pr_a_priv.pt_eq(point, point) from public',
      'create operator pr_a_priv.= (leftarg = point, rightarg = point, function = pr_a_priv.pt_eq)', "create function pr_a_priv.pt_hash(point) returns integer language sql immutable as 'select 0'",
      'create operator class pr_a_priv.pt_ops default for type point using hash as operator 1 pr_a_priv.= (point, point), function 1 pr_a_priv.pt_hash(point)'],
    teardown: () => ['drop schema pr_a_priv cascade'],
    roleSql: demonstrate('select array[point(1,1)] = array[point(1,1)]', 424203, { statementFails: false }), fails: 'no_definer_execute' },
  { name: 'negative control: SECURITY DEFINER function with EXECUTE revoked, referenced by a SQL-standard invoker body (calls check the caller\'s EXECUTE)', setup: () => ['create schema pr_a_priv',
    "create function pr_a_priv.d() returns int language sql security definer as 'select 1'", 'revoke execute on function pr_a_priv.d() from public',
    'create function public.pr_a_wrap() returns int language sql begin atomic select pr_a_priv.d(); end'], teardown: () => ['drop function public.pr_a_wrap()', 'drop schema pr_a_priv cascade'], fails: null },
  { name: 'negative control: unusable-schema SECURITY DEFINER trigger function attached to a table the role cannot write', setup: () => ['create schema pr_a_priv', 'create table pr_a_priv.w (id int)',
    "create function pr_a_priv.trg() returns trigger language plpgsql security definer as 'begin return new; end'", 'create trigger pr_a_w after insert on pr_a_priv.w for each row execute function pr_a_priv.trg()'],
  teardown: () => ['drop schema pr_a_priv cascade'], fails: null },
  { name: 'SECURITY DEFINER function in pg_catalog executable through PUBLIC (no schema is exempt)', setup: () => ["create function pg_catalog.pr_a_def() returns int language sql security definer as 'select 1'"],
    teardown: () => ['drop function pg_catalog.pr_a_def()'], fails: 'no_definer_execute' },
  // v5.2: event triggers fire on the role's own TEMP DDL (and ddl_command_start before a failing command); definer functions run as owner.
  { name: 'enabled event trigger with a SECURITY DEFINER function', setup: () => ["create function public.pr_a_evt() returns event_trigger language plpgsql security definer as 'begin end'",
    'create event trigger pr_a_evt on ddl_command_end execute function public.pr_a_evt()'], teardown: () => ['drop event trigger pr_a_evt', 'drop function public.pr_a_evt()'], fails: 'no_definer_execute' },
  { name: 'negative control: disabled event trigger with a SECURITY DEFINER function', setup: () => ["create function public.pr_a_evt() returns event_trigger language plpgsql security definer as 'begin end'",
    'create event trigger pr_a_evt on ddl_command_end execute function public.pr_a_evt()', 'alter event trigger pr_a_evt disable'], teardown: () => ['drop event trigger pr_a_evt', 'drop function public.pr_a_evt()'], fails: null },
  { name: 'negative control: enabled event trigger with a SECURITY INVOKER function (runs as the role)', setup: () => ["create function public.pr_a_evt() returns event_trigger language plpgsql as 'begin end'",
    'create event trigger pr_a_evt on ddl_command_end execute function public.pr_a_evt()'], teardown: () => ['drop event trigger pr_a_evt', 'drop function public.pr_a_evt()'], fails: null,
    observed: (o) => o.enabled_event_triggers >= 1 },
  // v5.2 (review F-3): a temporary relation named like a catalog, created earlier in the same session, must not change the verdict.
  { name: 'a pg_temp.pg_class shadow created in the same session does not hide a SELECT grant', setup: (r) => [`grant select on public.pr_a_t to ${r}`], teardown: (r) => [`revoke select on public.pr_a_t from ${r}`],
    roleSql: ['set default_transaction_read_only = off', 'create temp table pg_class (oid oid, relnamespace oid, relkind "char", relname name, relowner oid, relrowsecurity boolean, relacl aclitem[], reloptions text[])',
      'reset default_transaction_read_only'], fails: ['no_extra_reads', 'owns_nothing'] }, // the role owns its shadow (owns_nothing); qualification keeps no_extra_reads honest
  // v5.2 (review F-5): further positive scenarios and precision controls for the v5.1 relation routes.
  { name: 'unusable-schema table DELETE through an auto-updatable security_invoker view', setup: () => ['create schema pr_a_sched', 'create table pr_a_sched.j (id int)', 'grant delete on pr_a_sched.j to public',
    'create schema pr_a_ext', 'create view pr_a_ext.v with (security_invoker = true) as select id from pr_a_sched.j'], teardown: () => ['drop schema pr_a_ext cascade', 'drop schema pr_a_sched cascade'], fails: 'no_table_write' },
  { name: 'negative control: column-level SELECT on a row-level-security table in an unusable schema', setup: (r) => ['create schema pr_a_sched', 'create table pr_a_sched.j (id int, username text default current_user)',
    'alter table pr_a_sched.j enable row level security', 'create policy pr_a_own on pr_a_sched.j using (username = current_user)', `grant select (id) on pr_a_sched.j to ${r}`],
  teardown: () => ['drop schema pr_a_sched cascade'], fails: null, observed: (o) => o.unnameable_relation_grants === 1 },
  { name: 'negative control: a rule on a plain table over an unusable-schema table (rule actions run as the table owner)', setup: () => ['create schema pr_a_sched', 'create table pr_a_sched.j (id int)', 'grant delete on pr_a_sched.j to public',
    'create schema pr_a_ext', 'create table pr_a_ext.g (id int)', 'create rule pr_a_r as on insert to pr_a_ext.g do also delete from pr_a_sched.j'], teardown: () => ['drop schema pr_a_ext cascade', 'drop schema pr_a_sched cascade'], fails: null },
  { name: 'unusable-schema table read by a SECURITY DEFINER SQL-standard body (every routine dependency counts)', setup: () => ['create schema pr_a_sched', 'create table pr_a_sched.j (id int, username text default current_user)',
    'alter table pr_a_sched.j enable row level security', 'create policy pr_a_own on pr_a_sched.j using (username = current_user)', 'grant select on pr_a_sched.j to public', 'create schema pr_a_priv',
    'create function pr_a_priv.f() returns bigint language sql security definer begin atomic select count(*) from pr_a_sched.j; end'], teardown: () => ['drop schema pr_a_priv cascade', 'drop schema pr_a_sched cascade'], fails: 'no_extra_reads' },
  // Observed facts are reported, never enforced: these must still pass while the reported value changes.
  { name: 'observed: TEMP revoked from PUBLIC is reported', setup: () => [`do $$ begin execute format('revoke temp on database %I from public', current_database()); end $$`],
    teardown: () => [`do $$ begin execute format('grant temp on database %I to public', current_database()); end $$`], fails: null, observed: (o) => o.temp_on_current_database === false },
  { name: 'observed: callable invoker and internal-language routines are counted', setup: () => ["create function public.pr_a_invoker() returns int language sql as 'select 1'", "create function public.pr_a_internal(text) returns text language internal immutable strict as 'upper'"],
    teardown: () => ['drop function public.pr_a_invoker()', 'drop function public.pr_a_internal(text)'], fails: null, observed: (o) => o.callable_invoker_routines >= 2 && o.callable_c_language_routines >= 1 },
])

/**
 * Run every scenario. `superuser(sql)` executes as a superuser; `asRole(roleSql)` returns the parsed evidence-role JSON queried over
 * the role's own login, after running `roleSql` (if given) in the SAME session; `check(result)` is assertEvidenceRole. A refusing
 * scenario passes only when the set of false required fields is EXACTLY its `fails` field or list (v5.2, review F-4).
 * Returns [{ name, ok, detail }] (teardown always runs).
 */
export function runEvidenceRoleScenarios({ role, superuser, asRole, check, serverVersion = Infinity }) {
  const results = []
  for (const scenario of EVIDENCE_ROLE_SCENARIOS) {
    if (scenario.minVersion && serverVersion < scenario.minVersion) { results.push({ name: scenario.name, ok: true, detail: `not applicable before ${scenario.minVersion}` }); continue }
    let ok = false
    let detail = ''
    try {
      for (const sql of scenario.setup(role)) superuser(sql)
      const result = asRole(scenario.roleSql)
      let refusal = null
      try {
        check(result)
      } catch (error) {
        refusal = error.message
      }
      const expected = scenario.fails === null ? [] : [].concat(scenario.fails).sort()
      const falseFields = result && result.required && typeof result.required === 'object' ? Object.keys(result.required).filter((key) => result.required[key] !== true).sort() : null
      const observedOk = !scenario.observed || Boolean(result && scenario.observed(result.observed))
      if (expected.length === 0) {
        ok = refusal === null && observedOk
        detail = refusal ?? JSON.stringify(result.observed)
      } else {
        ok = refusal !== null && falseFields !== null && JSON.stringify(falseFields) === JSON.stringify(expected) && observedOk
        detail = refusal === null ? 'accepted (expected a refusal)' : `${refusal} [false: ${falseFields?.join(', ')}; expected: ${expected.join(', ')}]`
      }
    } catch (error) {
      detail = `scenario error: ${String(error.message).split('\n')[0]}`
    } finally {
      for (const sql of scenario.teardown(role)) {
        try { superuser(sql) } catch (error) { detail += ` | teardown: ${String(error.message).split('\n')[0]}`; ok = false }
      }
    }
    results.push({ name: scenario.name, ok, detail })
  }
  return results
}
