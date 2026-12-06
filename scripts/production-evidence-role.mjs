/**
 * Least-privilege contract for the production read-only evidence role (Phase 0.2 Phase E, PR-A; v5 finding F5).
 *
 * One fixed SELECT, run as the evidence credential at the start of every read-only boundary command. It returns two groups:
 *   required  every field must be true, or the command refuses. Each field is an EFFECTIVE-privilege check (has_*_privilege
 *             counts grants to PUBLIC, inherited grants and default ACLs) or a catalog fact about the role itself.
 *   observed  facts that this check reports but does NOT enforce, because PostgreSQL or the platform grants them to every
 *             role and a role-level check cannot remove them. They are logged as platform assumptions, never as guarantees.
 *
 * What the required set establishes (verified against real PostgreSQL by the shared scenarios in
 * production-evidence-role-scenarios.mjs, run by the CI real-database test and the owner's isolated check): the role logs in, has
 * no elevated attribute and no role membership, owns no object in this database's catalogs nor (pg_shdepend) anywhere in the
 * cluster and defines no default privileges, cannot create databases or schemas, holds no (PG17) MAINTAIN privilege on any
 * user-schema relation and no write or structural privilege, and reads no user-schema relation except migration history and
 * storage.buckets, wherever such a privilege is reachable (v5.1: schema USAGE, planner statistics, or a stored reference evaluated
 * with the caller's privileges; grants on relations it cannot name are counted in the observed group), cannot use or advance
 * sequences, can reach no SECURITY DEFINER routine in any schema (v5.2, corrected in v5.3: by a direct call or a trigger it attaches
 * to its own temporary table; through a stored reference, where a reference whose call checks the caller's EXECUTE counts only with
 * EXECUTE and every other reference, every operator reference included, counts without it; or as the function of an enabled event
 * trigger), holds no large-object or
 * parameter grant, cannot use any foreign-data wrapper or server, and its sessions default to read-only transactions.
 *
 * What it does NOT establish (platform assumptions; see docs/RELEASE_PROCESS.md "Evidence role"):
 *   - TEMP on the database is granted to PUBLIC by default: the role can create temporary objects in its own session.
 *   - Large objects can be created by any role (no privilege exists for it); only a read-only transaction blocks it, and
 *     default_transaction_read_only is a session default the role itself can turn off with SET.
 *   - SECURITY INVOKER routines executable through PUBLIC run with the role's own privileges, so they cannot write what the
 *     role cannot write. C-language routines are trusted platform code (only a superuser can create them): they run as the role
 *     but may act outside SQL privileges (for example a function taking a relation OID that checks only the relation privilege).
 *     They are counted, not enforced.
 *   - System catalogs (pg_catalog, information_schema) stay readable: routine sources, view and policy definitions, names.
 *   - Supabase-managed capabilities (platform roles, managed schemas, pooler behaviour, future platform grants) are outside
 *     the repository's control: the staging validation procedure must confirm the result on the real platform, and the check
 *     is a contract evaluated at each run, not a proof that the role can never write.
 *
 * Every catalog relation and type is schema-qualified (v5.2, review F-3): the session's temporary schema is searched before
 * pg_catalog for relation and type names, so an unqualified name could be shadowed by a temporary object on a reused backend.
 */
import { refuse } from './production-migration-authorization.mjs'

const USER_SCHEMAS = "n.nspname not like 'pg\\_%' and n.nspname <> 'information_schema'"
/** The only user-schema relations the evidence role may read (migration history; the audit's storage bucket check). */
const READABLE = "(n.nspname, c.relname) not in (('supabase_migrations', 'schema_migrations'), ('storage', 'buckets'))"
/** A routine the role can call by name: EXECUTE (directly or through PUBLIC) plus USAGE on its schema; trigger functions excluded (observed counts only). */
const CALLABLE = "has_function_privilege(p.oid, 'EXECUTE') and has_schema_privilege(n.oid, 'USAGE') and p.prorettype not in ('pg_catalog.trigger'::pg_catalog.regtype, 'pg_catalog.event_trigger'::pg_catalog.regtype)"
/*
 * Reachable SECURITY DEFINER routine (v5.2, review F-1 / F-2). A definer routine runs as its owner, so it is a finding wherever the
 * role can make it run, in ANY schema:
 *  - by name: EXECUTE plus USAGE on its schema. Trigger functions count: the role can attach one to its own temporary table (TEMP
 *    through PUBLIC; CREATE TRIGGER checks EXECUTE once) and fire it with rows it controls. Event-trigger functions cannot be
 *    attached by the role (superuser only) and are covered by the third route.
 *  - through a stored reference recorded in pg_depend, without the function's name:
 *    (a) references whose call PostgreSQL checks against the CALLER's EXECUTE (verified for casts, policies and SQL-standard bodies on
 *        17.6 and 18.1): a policy, a view or rule, a default or generated column, a domain or table constraint, an index or partition
 *        expression, a cast, and a SQL-standard routine body. They count when the role has EXECUTE;
 *    (b) EVERY other reference counts whatever the role's EXECUTE privilege (fail-closed). This includes every operator reference
 *        (v5.3, review N-1): PostgreSQL checks EXECUTE on an operator's implementation only when the executor initialises an
 *        operator expression, but planner selectivity estimation (on column statistics the role can read, such as migration
 *        history) and type-cache equality (array and record comparison through a default operator class) call it by OID without
 *        that check, so a definer implementation runs as its owner although the role lacks EXECUTE. Also: types (input, output,
 *        receive, send, typmod, analyze, subscript), aggregate support functions (checked against the aggregate's owner), operator
 *        classes and families, selectivity estimators, planner support functions, conversions, language and wrapper handlers,
 *        access methods, text-search parsers and templates, transforms, range support, and any class not classified here.
 *    A trigger (pg_trigger) is excluded: it fires only on a write to its relation, which no_table_write forbids wherever
 *    reachable, CREATE TABLE ... LIKE does not copy triggers, and attaching the function elsewhere needs its name (first route).
 *  - as the function of an enabled event trigger (any event, any tag filter): the role fires ddl_command_* events with its own
 *    temporary DDL (and ddl_command_start before a failing command), and PostgreSQL 17+ login triggers fire at every login.
 */
const PG = (name) => `'pg_catalog.${name}'::pg_catalog.regclass`
const CALLER_CHECKED_CLASSES = ['pg_policy', 'pg_rewrite', 'pg_attrdef', 'pg_constraint', 'pg_class', 'pg_cast'].map(PG).join(', ')
// A pg_proc reference that is NOT a routine body: an aggregate's support function (aggregates are pg_proc rows; verified to run
// without the caller's EXECUTE) or a planner support function.
const SUPPORT_OF = (d) => `exists (select 1 from pg_catalog.pg_proc x where x.oid = ${d}.objid and (x.prosupport = p.oid or x.prokind = 'a'))`
// No pg_operator term (v5.3, review N-1): an operator reference is never caller-checked, so it falls in route (b).
const CALLER_CHECKED = `(d.classid in (${CALLER_CHECKED_CLASSES}) or (d.classid = ${PG('pg_proc')} and not ${SUPPORT_OF('d')}))`
const REFERENCED = `exists (select 1 from pg_catalog.pg_depend d where d.refclassid = ${PG('pg_proc')} and d.refobjid = p.oid and d.deptype <> 'p' and d.classid not in (${PG('pg_trigger')}, ${PG('pg_event_trigger')})`
const DEFINER_REACHABLE = "(has_function_privilege(p.oid, 'EXECUTE') and has_schema_privilege(n.oid, 'USAGE') and p.prorettype <> 'pg_catalog.event_trigger'::pg_catalog.regtype)"
  + ` or (has_function_privilege(p.oid, 'EXECUTE') and ${REFERENCED} and ${CALLER_CHECKED}))`
  + ` or ${REFERENCED} and not ${CALLER_CHECKED})`
  + " or exists (select 1 from pg_catalog.pg_event_trigger e where e.evtfoid = p.oid and e.evtenabled <> 'D')"
const OWNED = [
  ['pg_class', 'relowner'], ['pg_namespace', 'nspowner'], ['pg_proc', 'proowner'], ['pg_type', 'typowner'], ['pg_largeobject_metadata', 'lomowner'],
  ['pg_event_trigger', 'evtowner'], ['pg_foreign_server', 'srvowner'], ['pg_foreign_data_wrapper', 'fdwowner'], ['pg_publication', 'pubowner'],
  ['pg_subscription', 'subowner'], ['pg_database', 'datdba'], ['pg_tablespace', 'spcowner'], ['pg_extension', 'extowner'], ['pg_language', 'lanowner'],
  ['pg_collation', 'collowner'], ['pg_conversion', 'conowner'], ['pg_operator', 'oprowner'], ['pg_opfamily', 'opfowner'], ['pg_opclass', 'opcowner'],
  ['pg_ts_config', 'cfgowner'], ['pg_ts_dict', 'dictowner'], ['pg_statistic_ext', 'stxowner'], ['pg_default_acl', 'defaclrole'],
]
const REL_NAMED_WRITE = ['INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER'].map((p) => `has_table_privilege(c.oid, '${p}')`)
  .concat(['INSERT', 'UPDATE', 'REFERENCES'].map((p) => `has_any_column_privilege(c.oid, '${p}')`)).join(' or ')
// PostgreSQL 17 MAINTAIN (VACUUM, ANALYZE, REINDEX, CLUSTER, REFRESH, LOCK). CASE keeps older servers from parsing the privilege name.
// Never exempted below: a database-wide VACUUM or ANALYZE (no relation named) processes every relation the caller may maintain.
const REL_MAINTAIN = "case when current_setting('server_version_num')::pg_catalog.int4 >= 170000 then has_table_privilege(c.oid, 'MAINTAIN') else false end"
const REL_READ = "(has_table_privilege(c.oid, 'SELECT') or has_any_column_privilege(c.oid, 'SELECT'))"
/*
 * Effective relation access (v5.1, review F-1 / NEW-2). has_table_privilege and has_any_column_privilege ignore schema USAGE, so a
 * grant on a relation in a schema the role cannot use (an upstream extension grant to PUBLIC, for example) is reported although no
 * statement of the role can NAME that relation. Such a grant is still exercised, without naming the relation, through the routes
 * below (each verified on PostgreSQL 17.6 and 18.1 by the shared scenarios), so a relation privilege is a finding when the role can
 * name the relation OR any route applies. Sequences and MAINTAIN are never exempted: nextval, currval, setval and
 * pg_sequence_last_value accept a sequence OID, and database-wide VACUUM and ANALYZE name nothing.
 */
/** Schema USAGE: PostgreSQL checks it whenever a statement names the relation. */
const NAMEABLE = "has_schema_privilege(n.oid, 'USAGE')"
/**
 * Stored references evaluated with the CALLER's privileges (no name lookup at run time), each recorded in pg_depend: a SQL-standard
 * routine body (BEGIN ATOMIC / RETURN; every routine dependency counts), a row-level security policy of another relation, and a
 * rule of a security_invoker view (any value of the option counts; other rules are checked as their relation's owner).
 */
const CALLER_EVALUATED_REFERENCE = "exists (select 1 from pg_catalog.pg_depend d where d.refclassid = 'pg_catalog.pg_class'::pg_catalog.regclass and d.refobjid = c.oid"
  + " and (d.classid = 'pg_catalog.pg_proc'::pg_catalog.regclass"
  + " or (d.classid = 'pg_catalog.pg_policy'::pg_catalog.regclass and exists (select 1 from pg_catalog.pg_policy y where y.oid = d.objid and y.polrelid <> c.oid))"
  + " or (d.classid = 'pg_catalog.pg_rewrite'::pg_catalog.regclass and exists (select 1 from pg_catalog.pg_rewrite w join pg_catalog.pg_class v on v.oid = w.ev_class"
  + " where w.oid = d.objid and w.ev_class <> c.oid and exists (select 1 from unnest(v.reloptions) o where split_part(o, '=', 1) = 'security_invoker')))))"
/**
 * Planner statistics: pg_stats shows sampled column values (most common values, histogram bounds) of every column the caller may
 * SELECT, filtered by has_column_privilege, which ignores schema USAGE; it hides a relation only while row-level security is active
 * for the caller. (pg_stats_ext and pg_stats_ext_exprs additionally require ownership on PostgreSQL 14+, so the same filter covers
 * them with room to spare.) Only relation kinds that ANALYZE samples have statistics.
 */
const STATISTICS_VISIBLE = "(c.relkind in ('r','p','m','f') and not (c.relrowsecurity and row_security_active(c.oid)))"
/** Explicit ACL entries for the role or PUBLIC (grantee 0); used only where PostgreSQL has no has_*_privilege function for the object. */
const ACL_GRANTED = (table, column) => `not exists (select 1 from pg_catalog.${table} o, aclexplode(o.${column}) a where a.grantee in (r.oid, 0))`
const USER_RELATION = `from pg_catalog.pg_class c join pg_catalog.pg_namespace n on n.oid = c.relnamespace where c.relkind in ('r','p','v','m','f') and ${USER_SCHEMAS}`

export const REQUIRED_FIELDS = Object.freeze({
  can_login: 'r.rolcanlogin',
  no_elevated_attributes: 'not (r.rolsuper or r.rolcreaterole or r.rolcreatedb or r.rolreplication or r.rolbypassrls)',
  no_role_memberships: 'not exists (select 1 from pg_catalog.pg_auth_members m where m.member = r.oid)',
  owns_nothing: [...OWNED.map(([table, column]) => `not exists (select 1 from pg_catalog.${table} o where o.${column} = r.oid)`),
    // Cluster-wide: owned objects in OTHER databases are visible only through the shared dependency catalog.
    "not exists (select 1 from pg_catalog.pg_shdepend d where d.refclassid = 'pg_catalog.pg_authid'::pg_catalog.regclass and d.refobjid = r.oid and d.deptype = 'o')"].join(' and '),
  read_only_default: "current_setting('default_transaction_read_only') = 'on'",
  no_database_create: "not exists (select 1 from pg_catalog.pg_database d where has_database_privilege(d.oid, 'CREATE'))",
  no_schema_create: `not exists (select 1 from pg_catalog.pg_namespace n where ${USER_SCHEMAS} and has_schema_privilege(n.oid, 'CREATE'))`,
  no_table_write: `not exists (select 1 ${USER_RELATION} and (((${REL_NAMED_WRITE}) and (${NAMEABLE} or ${CALLER_EVALUATED_REFERENCE})) or ${REL_MAINTAIN}))`,
  no_extra_reads: `not exists (select 1 ${USER_RELATION} and ${READABLE} and ${REL_READ} and (${NAMEABLE} or ${STATISTICS_VISIBLE} or ${CALLER_EVALUATED_REFERENCE}))`,
  no_sequence_use: `not exists (select 1 from pg_catalog.pg_class c join pg_catalog.pg_namespace n on n.oid = c.relnamespace where c.relkind = 'S' and ${USER_SCHEMAS} and (has_sequence_privilege(c.oid, 'UPDATE') or has_sequence_privilege(c.oid, 'USAGE')))`,
  no_definer_execute: `not exists (select 1 from pg_catalog.pg_proc p join pg_catalog.pg_namespace n on n.oid = p.pronamespace where p.prosecdef and (${DEFINER_REACHABLE}))`,
  // Large objects (no has_largeobject_privilege before PostgreSQL 18) and server parameters (GRANT SET / ALTER SYSTEM, PostgreSQL 15+).
  no_large_object_grants: ACL_GRANTED('pg_largeobject_metadata', 'lomacl'),
  no_parameter_grants: ACL_GRANTED('pg_parameter_acl', 'paracl'),
  no_foreign_data_usage: "not exists (select 1 from pg_catalog.pg_foreign_data_wrapper w where has_foreign_data_wrapper_privilege(w.oid, 'USAGE')) and not exists (select 1 from pg_catalog.pg_foreign_server s where has_server_privilege(s.oid, 'USAGE'))",
  history_readable: "has_table_privilege('supabase_migrations.schema_migrations', 'SELECT')",
})

/** Reported, never enforced: grants PostgreSQL or the platform gives every role (see the module comment). */
export const OBSERVED_FIELDS = Object.freeze({
  temp_on_current_database: "has_database_privilege(current_database(), 'TEMP')",
  connectable_databases: "(select count(*) from pg_catalog.pg_database d where d.datallowconn and has_database_privilege(d.oid, 'CONNECT'))",
  callable_invoker_routines: `(select count(*) from pg_catalog.pg_proc p join pg_catalog.pg_namespace n on n.oid = p.pronamespace where not p.prosecdef and ${USER_SCHEMAS} and ${CALLABLE})`,
  callable_c_language_routines: `(select count(*) from pg_catalog.pg_proc p join pg_catalog.pg_namespace n on n.oid = p.pronamespace join pg_catalog.pg_language l on l.oid = p.prolang where l.lanname in ('c', 'internal') and ${USER_SCHEMAS} and ${CALLABLE})`,
  read_only_role_setting: "exists (select 1 from pg_catalog.pg_db_role_setting s where s.setrole = r.oid and 'default_transaction_read_only=on' = any(s.setconfig))",
  database_identity_readable: "has_function_privilege('pg_catalog.pg_control_system()', 'EXECUTE')",
  // Creating TEMP objects (TEMP via PUBLIC; read-only is only a default) fires enabled event triggers. Since v5.2 an enabled event
  // trigger whose function is SECURITY DEFINER is a required-field finding (no_definer_execute); invoker ones run as the role.
  enabled_event_triggers: "(select count(*) from pg_catalog.pg_event_trigger e where e.evtenabled <> 'D')",
  // v5.1 (renamed v5.2, review F-8): user-schema relations with a read or named-write grant in a schema the role cannot use. Some
  // of them are still refused above (planner statistics or a stored reference); MAINTAIN-only grants are always refused.
  unnameable_relation_grants: `(select count(*) ${USER_RELATION} and (${REL_READ} or ${REL_NAMED_WRITE}) and not ${NAMEABLE})`,
})

const object = (fields) => `json_build_object(\n${Object.entries(fields).map(([key, sql]) => `  '${key}', ${sql}`).join(',\n')})`
export const EVIDENCE_ROLE_QUERY = `select json_build_object('required', ${object(REQUIRED_FIELDS)}, 'observed', ${object(OBSERVED_FIELDS)})::pg_catalog.text from pg_catalog.pg_roles r where r.rolname = current_user`

const sameKeys = (value, keys) => value && typeof value === 'object' && !Array.isArray(value)
  && JSON.stringify(Object.keys(value).sort()) === JSON.stringify([...keys].sort())

/** Every required field true; the observed group present with the expected types. Returns the observed facts for logging. */
export function assertEvidenceRole(result) {
  if (!sameKeys(result, ['observed', 'required']) || !sameKeys(result.required, Object.keys(REQUIRED_FIELDS)) || !sameKeys(result.observed, Object.keys(OBSERVED_FIELDS))) {
    refuse('the evidence role check returned an unexpected shape.')
  }
  const failed = Object.keys(REQUIRED_FIELDS).filter((key) => result.required[key] !== true)
  if (failed.length) refuse(`the evidence credential is not the least-privilege read-only role (${failed.join(', ')}).`)
  for (const [key, value] of Object.entries(result.observed)) {
    const counted = ['connectable_databases', 'callable_invoker_routines', 'callable_c_language_routines', 'enabled_event_triggers', 'unnameable_relation_grants'].includes(key)
    if (counted ? !(Number.isInteger(value) && value >= 0) : typeof value !== 'boolean') refuse('the evidence role check returned an unexpected shape.')
  }
  return result.observed
}

/** One log line that labels the observed facts as unenforced platform assumptions. */
export const describeObserved = (observed) => `Evidence role platform assumptions (reported, not enforced): ${Object.entries(observed).map(([key, value]) => `${key}=${value}`).join(', ')}.`
