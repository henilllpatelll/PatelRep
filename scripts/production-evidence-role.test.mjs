// Phase 0.2 Phase E (PR-A v5, F5): the expanded evidence-role contract (pure checks). The same query is executed against real
// PostgreSQL by the CI real-database test and by the owner's isolated local check (production-evidence-role-scenarios.mjs).
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

import { EVIDENCE_ROLE_QUERY, OBSERVED_FIELDS, REQUIRED_FIELDS, assertEvidenceRole, describeObserved } from './production-evidence-role.mjs'
import { EVIDENCE_ROLE_SCENARIOS } from './production-evidence-role-scenarios.mjs'

const required = () => Object.fromEntries(Object.keys(REQUIRED_FIELDS).map((key) => [key, true]))
const observed = () => ({ temp_on_current_database: true, connectable_databases: 2, callable_invoker_routines: 0, callable_c_language_routines: 0, read_only_role_setting: true, database_identity_readable: true, enabled_event_triggers: 0, unnameable_relation_grants: 0 })

test('F5: one fixed, read-only SELECT with a required group and an observed group', () => {
  assert.match(EVIDENCE_ROLE_QUERY, /^select json_build_object\('required', json_build_object\(/)
  assert.match(EVIDENCE_ROLE_QUERY, /'observed', json_build_object\(/)
  assert.match(EVIDENCE_ROLE_QUERY, /\)::pg_catalog\.text from pg_catalog\.pg_roles r where r\.rolname = current_user$/)
  assert.doesNotMatch(EVIDENCE_ROLE_QUERY, /;|\b(insert\s+into|update\s+\w+\s+set|delete\s+from|create\s|alter\s|drop\s|grant\s|revoke\s|set_config|lo_create|pg_sleep)/i)
  for (const [field, sql] of Object.entries(REQUIRED_FIELDS)) {
    if (['no_large_object_grants', 'no_parameter_grants'].includes(field)) assert.ok(/aclexplode\(o\.(lomacl|paracl)\) a where a\.grantee in \(r\.oid, 0\)/.test(sql), `${field}: explicit ACL for the role or PUBLIC`)
    else assert.doesNotMatch(sql, /aclexplode/, `${field}: effective privileges (PUBLIC, inherited and default ACLs), never explicit grants only`)
  }
  for (const sql of Object.values(OBSERVED_FIELDS)) assert.doesNotMatch(sql, /aclexplode/)
})

test('F5: the required set covers ownership of every object kind, sequences, routines, foreign data and databases', () => {
  for (const catalog of ['pg_class', 'pg_namespace', 'pg_proc', 'pg_type', 'pg_largeobject_metadata', 'pg_event_trigger', 'pg_foreign_server', 'pg_foreign_data_wrapper',
    'pg_publication', 'pg_subscription', 'pg_database', 'pg_tablespace', 'pg_extension', 'pg_language', 'pg_collation', 'pg_conversion', 'pg_operator', 'pg_opfamily',
    'pg_opclass', 'pg_ts_config', 'pg_ts_dict', 'pg_statistic_ext', 'pg_default_acl']) assert.ok(REQUIRED_FIELDS.owns_nothing.includes(`pg_catalog.${catalog} o`), catalog)
  assert.match(REQUIRED_FIELDS.no_sequence_use, /has_sequence_privilege\(c\.oid, 'UPDATE'\) or has_sequence_privilege\(c\.oid, 'USAGE'\)/)
  assert.match(REQUIRED_FIELDS.no_definer_execute, /p\.prosecdef/)
  assert.match(REQUIRED_FIELDS.no_definer_execute, /has_function_privilege\(p\.oid, 'EXECUTE'\) and has_schema_privilege\(n\.oid, 'USAGE'\)/, 'callable = EXECUTE plus schema USAGE')
  assert.doesNotMatch(REQUIRED_FIELDS.no_definer_execute, /'pg_catalog\.trigger'::/, 'v5.2 (review F-1): definer trigger functions are not excluded')
  assert.match(REQUIRED_FIELDS.no_foreign_data_usage, /has_foreign_data_wrapper_privilege\(w\.oid, 'USAGE'\)[\s\S]*has_server_privilege\(s\.oid, 'USAGE'\)/)
  assert.match(REQUIRED_FIELDS.no_database_create, /from pg_catalog\.pg_database d where has_database_privilege\(d\.oid, 'CREATE'\)/, 'every database, not only the current one')
  assert.ok(REQUIRED_FIELDS.owns_nothing.includes("pg_catalog.pg_shdepend d where d.refclassid = 'pg_catalog.pg_authid'::pg_catalog.regclass and d.refobjid = r.oid and d.deptype = 'o'"), 'cluster-wide ownership (review L-2)')
  assert.ok(REQUIRED_FIELDS.no_table_write.includes("case when current_setting('server_version_num')::pg_catalog.int4 >= 170000 then has_table_privilege(c.oid, 'MAINTAIN') else false end"), 'PostgreSQL 17 MAINTAIN, version-gated')
  assert.ok(OBSERVED_FIELDS.enabled_event_triggers.includes("from pg_catalog.pg_event_trigger e where e.evtenabled <> 'D'"))
  assert.match(REQUIRED_FIELDS.history_readable, /has_table_privilege\('supabase_migrations\.schema_migrations', 'SELECT'\)/, 'whole-row reads need table-level SELECT')
  for (const privilege of ['INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER']) assert.ok(REQUIRED_FIELDS.no_table_write.includes(`has_table_privilege(c.oid, '${privilege}')`), privilege)
  for (const privilege of ['INSERT', 'UPDATE', 'REFERENCES']) assert.ok(REQUIRED_FIELDS.no_table_write.includes(`has_any_column_privilege(c.oid, '${privilege}')`), privilege)
})

test('F5 v5.1 (F-1 / NEW-2): relation reads and writes count where reachable; sequences and MAINTAIN never depend on schema USAGE', () => {
  const nameable = "has_schema_privilege(n.oid, 'USAGE')"
  const stats = "(c.relkind in ('r','p','m','f') and not (c.relrowsecurity and row_security_active(c.oid)))"
  const routes = ["d.refclassid = 'pg_catalog.pg_class'::pg_catalog.regclass and d.refobjid = c.oid", "d.classid = 'pg_catalog.pg_proc'::pg_catalog.regclass",
    "y.polrelid <> c.oid", "w.ev_class <> c.oid", "split_part(o, '=', 1) = 'security_invoker'"]
  // Reads: reachable by name, through planner statistics, or through a stored reference evaluated with the caller's privileges.
  assert.ok(REQUIRED_FIELDS.no_extra_reads.includes(`(${nameable} or ${stats} or exists (select 1 from pg_catalog.pg_depend d where `), 'read routes')
  for (const route of routes) assert.ok(REQUIRED_FIELDS.no_extra_reads.includes(route), route)
  // Writes: reachable by name or through a stored reference; planner statistics expose no write route.
  assert.ok(REQUIRED_FIELDS.no_table_write.includes(`) and (${nameable} or exists (select 1 from pg_catalog.pg_depend d where `), 'write routes')
  for (const route of routes) assert.ok(REQUIRED_FIELDS.no_table_write.includes(route), route)
  assert.ok(!REQUIRED_FIELDS.no_table_write.includes('row_security_active'), 'statistics are not a write route')
  // MAINTAIN is OR-ed outside the reachability condition (database-wide VACUUM/ANALYZE name no relation).
  assert.ok(REQUIRED_FIELDS.no_table_write.endsWith("))) or case when current_setting('server_version_num')::pg_catalog.int4 >= 170000 then has_table_privilege(c.oid, 'MAINTAIN') else false end))"))
  // Sequences (nextval/currval/setval/pg_sequence_last_value accept an OID) stay independent of schema USAGE.
  assert.doesNotMatch(REQUIRED_FIELDS.no_sequence_use, /has_schema_privilege|pg_depend|row_security_active/)
  // Unrelated predicates gain no relation route (no_definer_execute has its own pg_depend route, tested below).
  for (const field of Object.keys(REQUIRED_FIELDS).filter((key) => !['no_table_write', 'no_extra_reads', 'no_definer_execute'].includes(key))) assert.doesNotMatch(REQUIRED_FIELDS[field], /pg_depend|row_security_active/, field)
  // Unreachable grants stay visible (reported, not enforced).
  assert.match(OBSERVED_FIELDS.unnameable_relation_grants, /and not has_schema_privilege\(n\.oid, 'USAGE'\)\)$/)
})

test('F5 v5.2 (review F-1 / F-2): every reachable SECURITY DEFINER routine counts, in any schema, by any route', () => {
  const sql = REQUIRED_FIELDS.no_definer_execute
  assert.ok(sql.startsWith('not exists (select 1 from pg_catalog.pg_proc p join pg_catalog.pg_namespace n on n.oid = p.pronamespace where p.prosecdef and ('), 'every schema: no user-schema filter')
  assert.doesNotMatch(sql, /nspname/, 'no schema-name exemption')
  // Route 1: by name (EXECUTE + USAGE), trigger functions included, event-trigger functions excluded (the role cannot attach them).
  assert.ok(sql.includes("(has_function_privilege(p.oid, 'EXECUTE') and has_schema_privilege(n.oid, 'USAGE') and p.prorettype <> 'pg_catalog.event_trigger'::pg_catalog.regtype)"))
  // Route 2: stored references (triggers and event triggers excluded). Caller-checked classes need EXECUTE; every other class counts
  // whatever the EXECUTE privilege (the same reference test, negated, so an unclassified class can never escape).
  const ref = "exists (select 1 from pg_catalog.pg_depend d where d.refclassid = 'pg_catalog.pg_proc'::pg_catalog.regclass and d.refobjid = p.oid and d.deptype <> 'p'"
    + " and d.classid not in ('pg_catalog.pg_trigger'::pg_catalog.regclass, 'pg_catalog.pg_event_trigger'::pg_catalog.regclass) and "
  const checked = "(d.classid in ('pg_catalog.pg_policy'::pg_catalog.regclass, 'pg_catalog.pg_rewrite'::pg_catalog.regclass, 'pg_catalog.pg_attrdef'::pg_catalog.regclass, "
    + "'pg_catalog.pg_constraint'::pg_catalog.regclass, 'pg_catalog.pg_class'::pg_catalog.regclass, 'pg_catalog.pg_cast'::pg_catalog.regclass)"
  // The caller-checked set is exactly the stored-expression classes plus routine bodies (planner support and aggregate support excluded).
  const callerChecked = `${checked} or (d.classid = 'pg_catalog.pg_proc'::pg_catalog.regclass and not exists (select 1 from pg_catalog.pg_proc x where x.oid = d.objid and (x.prosupport = p.oid or x.prokind = 'a'))))`
  assert.ok(sql.includes(` or (has_function_privilege(p.oid, 'EXECUTE') and ${ref}${callerChecked}))`), 'caller-checked references need EXECUTE')
  assert.ok(sql.includes(` or ${ref}not ${callerChecked})`), 'every other reference counts without EXECUTE')
  // v5.3 (review N-1): no operator reference is caller-checked. Planner selectivity estimation and type-cache equality run an operator's
  // implementation without the caller's EXECUTE, so every pg_operator reference to a definer routine counts whatever the privilege.
  assert.doesNotMatch(sql, /pg_operator|oprcode|oprrest|oprjoin/, 'operator references are never caller-checked')
  // Route 3: enabled event triggers (any event), regardless of EXECUTE.
  assert.ok(sql.endsWith(" or exists (select 1 from pg_catalog.pg_event_trigger e where e.evtfoid = p.oid and e.evtenabled <> 'D')))"))
})

test('F5 v5.2 (review F-3): every catalog relation and type in the query is schema-qualified', () => {
  const code = EVIDENCE_ROLE_QUERY.replace(/'[^']*'/g, "''")
  assert.doesNotMatch(code, /\b(from|join)\s+(?!pg_catalog\.)pg_\w+/i, 'no unqualified catalog relation')
  assert.doesNotMatch(code, /,\s*pg_(?!catalog\.)\w+\s+\w+\s+where/i, 'no unqualified relation in a comma join')
  assert.doesNotMatch(code, /::(?!pg_catalog\.)\w+/, 'every cast names pg_catalog')
})

test('F5: observed facts are reported as platform assumptions and never decide the verdict', () => {
  assert.deepEqual(Object.keys(OBSERVED_FIELDS).sort(), Object.keys(observed()).sort())
  const facts = assertEvidenceRole({ required: required(), observed: { ...observed(), temp_on_current_database: true, callable_c_language_routines: 12 } })
  assert.equal(facts.callable_c_language_routines, 12)
  assert.match(describeObserved(facts), /^Evidence role platform assumptions \(reported, not enforced\): temp_on_current_database=true, /)
  for (const bad of [{ ...observed(), connectable_databases: -1 }, { ...observed(), connectable_databases: '2' }, { ...observed(), temp_on_current_database: 'yes' }, { ...observed(), extra: true }, (() => { const o = observed(); delete o.read_only_role_setting; return o })()]) {
    assert.throws(() => assertEvidenceRole({ required: required(), observed: bad }), /unexpected shape/)
  }
  assert.throws(() => assertEvidenceRole({ required: required() }), /unexpected shape/)
  assert.throws(() => assertEvidenceRole(null), /unexpected shape/)
  for (const key of Object.keys(REQUIRED_FIELDS)) {
    assert.throws(() => assertEvidenceRole({ required: { ...required(), [key]: false }, observed: observed() }), new RegExp(`\\(${key}\\)`))
    assert.throws(() => assertEvidenceRole({ required: { ...required(), [key]: null }, observed: observed() }), new RegExp(`\\(${key}\\)`), 'only true passes')
  }
})

test('F5: the real-database scenarios cover every required field and include negative controls', () => {
  const fields = new Set(EVIDENCE_ROLE_SCENARIOS.flatMap((scenario) => (scenario.fails === null ? [] : [].concat(scenario.fails))))
  for (const field of fields) assert.ok(Object.hasOwn(REQUIRED_FIELDS, field), `${field} is a required field`)
  // can_login cannot be widened into a passing query (a role that cannot log in cannot run it); it is covered by the unit test above.
  assert.deepEqual(Object.keys(REQUIRED_FIELDS).filter((field) => !fields.has(field)), ['can_login'])
  assert.ok(EVIDENCE_ROLE_SCENARIOS.filter((scenario) => scenario.fails === null && /negative control/.test(scenario.name)).length >= 2)
  assert.ok(EVIDENCE_ROLE_SCENARIOS.filter((scenario) => scenario.observed).length >= 3)
  assert.equal(new Set(EVIDENCE_ROLE_SCENARIOS.map((scenario) => scenario.name)).size, EVIDENCE_ROLE_SCENARIOS.length)
  // v5.3 (review N-1): every operator scenario refuses on exactly no_definer_execute; none is a negative control. The three paths
  // PostgreSQL takes without the caller's EXECUTE are demonstrated as the role before the evidence query (roleSql).
  const operatorScenarios = EVIDENCE_ROLE_SCENARIOS.filter((scenario) => scenario.setup('r').some((sql) => /^create operator /.test(sql)))
  assert.ok(operatorScenarios.length >= 5)
  for (const scenario of operatorScenarios) assert.equal(scenario.fails, 'no_definer_execute', scenario.name)
  const paths = EVIDENCE_ROLE_SCENARIOS.filter((scenario) => /^N-1 path: /.test(scenario.name))
  assert.equal(paths.length, 3)
  for (const scenario of paths) {
    assert.ok(scenario.roleSql.some((sql) => /pg_advisory_lock|pg_locks/.test(sql)) && scenario.roleSql.some((sql) => /default_transaction_read_only.*pg_my_temp_schema/.test(sql)), scenario.name)
    assert.ok(scenario.setup('r').some((sql) => /^revoke execute on function pr_a_priv\./.test(sql)), `${scenario.name}: EXECUTE revoked`)
    assert.ok(!scenario.roleSql.some((sql) => /\b(create|set default_transaction_read_only)\b/i.test(sql.replace(/'[^']*'/g, ''))), `${scenario.name}: no temporary object, read-only default kept`)
  }
  assert.equal(paths.filter((scenario) => scenario.roleSql.some((sql) => /^explain select 1 from supabase_migrations\.schema_migrations /.test(sql))).length, 2, 'plain EXPLAIN on the allowlisted history')
  assert.equal(paths.filter((scenario) => scenario.roleSql.includes('select array[point(1,1)] = array[point(1,1)]')).length, 1, 'array_eq through the type cache')
  // The CI real-database test runs exactly these scenarios over the role's own login.
  const cli = readFileSync('scripts/production-migration-apply-cli-contract.test.mjs', 'utf8')
  assert.ok(cli.includes("runEvidenceRoleScenarios({ role, superuser: psql, asRole, check: assertEvidenceRole, serverVersion: Number(psql('show server_version_num')) })"))
  assert.match(cli, /assert\.deepEqual\(results\.filter\(\(result\) => !result\.ok\), \[\]/)
})

test('F5/F1 (review I-1): the schema contracts stay safe to run inside ONE read-only transaction', () => {
  // psql --single-transaction runs every -c/-f inside one BEGIN ... COMMIT; a top-level transaction-control statement, a
  // characteristics change or a psql meta-command in the file would silently end or bypass the READ ONLY scope.
  const sql = readFileSync('scripts/schema-contracts.sql', 'utf8')
  const code = sql.replace(/--[^\n]*/g, '').replace(/\$\$[\s\S]*?\$\$/g, () => '$$body$$')
  assert.doesNotMatch(code, /^\s*(begin|commit|rollback|end|abort|start\s+transaction|savepoint|release|prepare\s+transaction|set\s+transaction|set\s+session\s+characteristics|reset\s+all)\b/im)
  assert.doesNotMatch(sql, /^\s*\\/m, 'no psql meta-commands')
  // Checked on the comment-stripped text INCLUDING the DO body (where a set_config(...) could otherwise hide).
  assert.doesNotMatch(sql.replace(/--[^\n]*/g, ''), /transaction_read_only|transaction_isolation|set_config\s*\(/i)
  assert.match(code, /^DO \$\$body\$\$;?\s*$/m, 'one anonymous block (its body cannot COMMIT inside a transaction block)')
})
