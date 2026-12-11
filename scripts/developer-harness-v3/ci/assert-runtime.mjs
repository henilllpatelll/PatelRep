// Developer Harness V3 (D3.9 CI compatibility) — runtime identity and capability gate for the V3 regression step.
//
//   node scripts/developer-harness-v3/ci/assert-runtime.mjs                     general supported-runtime capability (local development, any Node >= 24.10.0)
//   node scripts/developer-harness-v3/ci/assert-runtime.mjs --exact 24.24.0     exact protected-CI certification: the RESOLVED runtime must be exactly this version
// THREE DIFFERENT REQUIREMENTS, deliberately not conflated:
//   1. general supported-runtime capability (this gate with no argument, and the ledger's own refusal LEDGER.RUNTIME_UNSUPPORTED): Node >= 24.10.0 with a working SQLite authorizer. No fallback, emulation or skip.
//   2. exact protected-CI runtime certification (`--exact X.Y.Z`): the version is supplied by the PINNED workflow step (scripts/developer-harness-v2-ci-workflow.test.mjs pins the step, the argument and THIS FILE's digest),
//      never by this file, so neither can change without a protected review.
//   3. future live runtime identity / execution closure (a pinned binary identity for a production controller): NOT provided here and not claimed. This gate attests the CI runtime only.
// The authorizer check is FUNCTIONAL and covers every capability the ledger's write fence uses (not one convenient statement): every SQLITE_* constant the ledger references exists; for EACH write class a real authorizer
// denying exactly that class refuses a statement of that class and the same statement runs once the authorizer is cleared (so the refusal came from the authorizer); the callback receives (code, arg1, arg2, database name)
// with the pragma-assignment distinction the ledger relies on. It prints one JSON identity record and exits non-zero on any problem; it never turns an unsupported runtime into a pass.
// SELF-CONTAINED ON PURPOSE (imports only node: built-ins): the same bytes must be valid on any base of this repository, whatever the ledger there looks like.
import path from 'node:path'
import { fileURLToPath } from 'node:url'

// loaded dynamically so a runtime WITHOUT node:sqlite is named (RUNTIME.SQLITE_UNAVAILABLE) rather than crashing at import
const sqlite = await import('node:sqlite').catch(() => null)
const DatabaseSync = sqlite?.DatabaseSync; const SQL = sqlite?.constants
export const MIN_NODE = '24.10.0'
/** Every SQLITE_* constant the ledger's authorizer uses (a ledger-side test pins this list to the ledger source and to LEDGER_REQUIRED_CONSTANTS). */
export const REQUIRED_CONSTANTS = Object.freeze(['SQLITE_ALTER_TABLE', 'SQLITE_ANALYZE', 'SQLITE_ATTACH', 'SQLITE_CREATE_INDEX', 'SQLITE_CREATE_TABLE', 'SQLITE_CREATE_TEMP_INDEX', 'SQLITE_CREATE_TEMP_TABLE', 'SQLITE_CREATE_TEMP_TRIGGER',
  'SQLITE_CREATE_TEMP_VIEW', 'SQLITE_CREATE_TRIGGER', 'SQLITE_CREATE_VIEW', 'SQLITE_CREATE_VTABLE', 'SQLITE_DELETE', 'SQLITE_DENY', 'SQLITE_DETACH', 'SQLITE_DROP_INDEX', 'SQLITE_DROP_TABLE', 'SQLITE_DROP_TEMP_INDEX', 'SQLITE_DROP_TEMP_TABLE',
  'SQLITE_DROP_TEMP_TRIGGER', 'SQLITE_DROP_TEMP_VIEW', 'SQLITE_DROP_TRIGGER', 'SQLITE_DROP_VIEW', 'SQLITE_DROP_VTABLE', 'SQLITE_INSERT', 'SQLITE_OK', 'SQLITE_PRAGMA', 'SQLITE_REINDEX', 'SQLITE_UPDATE'])
const SETUP = "CREATE TABLE t (x INTEGER); CREATE TABLE u0 (y INTEGER); CREATE INDEX i1 ON t(x); CREATE VIEW v1 AS SELECT x FROM t; CREATE TRIGGER tr1 AFTER INSERT ON t BEGIN SELECT 1; END; CREATE TEMP TABLE tt0 (z INTEGER); CREATE INDEX temp.ti0 ON tt0(z); CREATE TEMP VIEW tv0 AS SELECT 1; CREATE TEMP TRIGGER ttr0 AFTER INSERT ON tt0 BEGIN SELECT 1; END; ATTACH DATABASE ':memory:' AS aux2;"
/** [constant, a statement of that class]. Each class is probed on its own fresh in-memory database. */
export const CLASSES = Object.freeze([
  ['SQLITE_INSERT', 'INSERT INTO t VALUES (9)'], ['SQLITE_UPDATE', 'UPDATE t SET x = 2'], ['SQLITE_DELETE', 'DELETE FROM t'],
  ['SQLITE_CREATE_TABLE', 'CREATE TABLE n1 (a)'], ['SQLITE_CREATE_INDEX', 'CREATE INDEX i2 ON t(x)'], ['SQLITE_CREATE_VIEW', 'CREATE VIEW v2 AS SELECT 1'], ['SQLITE_CREATE_TRIGGER', 'CREATE TRIGGER tr2 AFTER DELETE ON t BEGIN SELECT 1; END'],
  ['SQLITE_CREATE_TEMP_TABLE', 'CREATE TEMP TABLE tt1 (z)'], ['SQLITE_CREATE_TEMP_INDEX', 'CREATE INDEX temp.ti2 ON tt0(z)'], ['SQLITE_CREATE_TEMP_VIEW', 'CREATE TEMP VIEW tv1 AS SELECT 1'], ['SQLITE_CREATE_TEMP_TRIGGER', 'CREATE TEMP TRIGGER ttr2 AFTER DELETE ON tt0 BEGIN SELECT 1; END'],
  ['SQLITE_DROP_TABLE', 'DROP TABLE u0'], ['SQLITE_DROP_INDEX', 'DROP INDEX i1'], ['SQLITE_DROP_VIEW', 'DROP VIEW v1'], ['SQLITE_DROP_TRIGGER', 'DROP TRIGGER tr1'],
  ['SQLITE_DROP_TEMP_TABLE', 'DROP TABLE temp.tt0'], ['SQLITE_DROP_TEMP_INDEX', 'DROP INDEX temp.ti0'], ['SQLITE_DROP_TEMP_VIEW', 'DROP VIEW temp.tv0'], ['SQLITE_DROP_TEMP_TRIGGER', 'DROP TRIGGER temp.ttr0'],
  ['SQLITE_ALTER_TABLE', 'ALTER TABLE u0 ADD COLUMN w'], ['SQLITE_REINDEX', 'REINDEX'], ['SQLITE_ANALYZE', 'ANALYZE'],
  ['SQLITE_ATTACH', "ATTACH DATABASE ':memory:' AS aux1"], ['SQLITE_DETACH', 'DETACH DATABASE aux2'], ['SQLITE_PRAGMA', 'PRAGMA user_version = 7']])
/** Virtual tables need an optional SQLite module; probed functionally only where the build has one, otherwise the constants are required but only existence-checked (reported as `constant_only`). */
const VTABLE = Object.freeze([['SQLITE_CREATE_VTABLE', 'CREATE VIRTUAL TABLE vt1 USING fts5(a)'], ['SQLITE_DROP_VTABLE', 'DROP TABLE vt0']])

const parse = (s) => String(s).split('.').map((x) => (/^\d+$/.test(x) ? Number.parseInt(x, 10) : NaN))
export const atLeast = (have, need) => { const a = parse(have); const b = parse(need); if (a.length !== 3 || b.length !== 3 || [...a, ...b].some((n) => !Number.isInteger(n))) return false; for (let i = 0; i < 3; i += 1) { if (a[i] !== b[i]) return a[i] > b[i] } return true }

function probe(Db, C, constant, stmt, setup = SETUP) {
  const db = new Db(':memory:')
  try {
    db.exec(setup)
    db.setAuthorizer((code) => (code === C[constant] ? C.SQLITE_DENY : C.SQLITE_OK))
    let refused = false; try { db.exec(stmt) } catch { refused = true }
    db.setAuthorizer(null)
    let runs = true; try { db.exec(stmt) } catch { runs = false } // authorizer cleared: the same statement must now run, so the refusal above came from the authorizer
    return { refused, runs }
  } finally { try { db.close() } catch { /* nothing to close */ } }
}

/** The callback receives (code, arg1, arg2, database name); a pragma ASSIGNMENT carries a non-null arg2 and a plain read does not (the ledger's pragma rule depends on it). */
function shape(Db, C) {
  const db = new Db(':memory:'); const seen = []
  try {
    db.exec('CREATE TABLE t (x INTEGER)')
    db.setAuthorizer((code, a1, a2, dbName) => { seen.push([code, a1, a2, dbName]); return C.SQLITE_OK })
    db.exec('INSERT INTO t VALUES (1)'); db.exec('PRAGMA user_version = 3'); db.exec('PRAGMA user_version')
    db.setAuthorizer(null)
    const ins = seen.find((c) => c[0] === C.SQLITE_INSERT && c[1] === 't'); const prag = seen.filter((c) => c[0] === C.SQLITE_PRAGMA && c[1] === 'user_version')
    const assign = prag.find((c) => c[2] !== null && c[2] !== undefined); const read = prag.find((c) => c[2] === null || c[2] === undefined)
    return { insert_database: ins?.[3] === 'main', pragma_assignment: !!assign, pragma_read: !!read }
  } finally { try { db.close() } catch { /* nothing to close */ } }
}

/** `version`, `Db`, `constants` are injectable for tests only; the CLI always uses the real runtime. `exact` (a version string) turns on the exact-certification requirement. */
export function checkRuntime({ version = process.versions.node, Db = DatabaseSync, constants = SQL, exact = null } = {}) {
  const problems = []
  if (!atLeast(version, MIN_NODE)) problems.push(`RUNTIME.NODE_TOO_OLD:${version}<${MIN_NODE}`)
  if (exact !== null) {
    if (!/^\d+\.\d+\.\d+$/.test(String(exact)) || !atLeast(exact, MIN_NODE)) problems.push(`RUNTIME.EXACT_INVALID:${exact}`)
    else if (version !== exact) problems.push(`RUNTIME.EXACT_VERSION_MISMATCH:${version}!=${exact}`)
  }
  if (!Db) problems.push('RUNTIME.SQLITE_UNAVAILABLE')
  if (typeof Db?.prototype?.setAuthorizer !== 'function') problems.push('RUNTIME.SETAUTHORIZER_UNAVAILABLE')
  for (const k of REQUIRED_CONSTANTS) if (!Number.isInteger(constants?.[k])) problems.push(`RUNTIME.CONSTANT_UNAVAILABLE:${k}`)
  let probed = 0; let vtable = 'constant_only'
  if (!problems.length) {
    try {
      for (const [k, stmt] of CLASSES) {
        const r = probe(Db, constants, k, stmt); probed += 1
        if (!r.refused) problems.push(`RUNTIME.AUTHORIZER_NOT_ENFORCING:${k}`) // first: an unenforced class RAN the statement, so the second run could fail for that reason alone
        else if (!r.runs) problems.push(`RUNTIME.PROBE_BASELINE_FAILED:${k}`)
      }
      let vt = true
      try { const d = new Db(':memory:'); try { d.exec('CREATE VIRTUAL TABLE vt0 USING fts5(a)') } finally { d.close() } } catch { vt = false }
      if (vt) {
        vtable = 'enforcing'
        for (const [k, stmt] of VTABLE) {
          const r = probe(Db, constants, k, stmt, `${SETUP} CREATE VIRTUAL TABLE vt0 USING fts5(a);`); probed += 1
          if (!r.refused) problems.push(`RUNTIME.AUTHORIZER_NOT_ENFORCING:${k}`)
          else if (!r.runs) problems.push(`RUNTIME.PROBE_BASELINE_FAILED:${k}`)
        }
      }
      const s = shape(Db, constants)
      if (!s.insert_database) problems.push('RUNTIME.CALLBACK_SHAPE:database_name')
      if (!s.pragma_assignment || !s.pragma_read) problems.push('RUNTIME.CALLBACK_SHAPE:pragma_argument')
    } catch (e) { problems.push(`RUNTIME.AUTHORIZER_PROBE_FAILED:${String(e?.message ?? e).slice(0, 80)}`) }
  }
  return { ok: problems.length === 0, node: version, exact, min_node: MIN_NODE, platform: process.platform, arch: process.arch, sqlite_authorizer: probed > 0 && !problems.length ? 'enforcing' : 'unavailable', classes_probed: probed, virtual_tables: vtable, problems }
}

/** [] -> general capability; ['--exact', 'X.Y.Z'] -> exact certification; anything else is refused (null). */
export const parseArgs = (argv) => (argv.length === 0 ? { exact: null } : argv.length === 2 && argv[0] === '--exact' && /^\d+\.\d+\.\d+$/.test(argv[1]) ? { exact: argv[1] } : null)

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const a = parseArgs(process.argv.slice(2))
  const r = a ? checkRuntime({ exact: a.exact }) : { ok: false, node: process.versions.node, problems: ['RUNTIME.BAD_ARGUMENTS'] }
  process.stdout.write(`${JSON.stringify(r)}\n`)
  process.exit(r.ok ? 0 : 1)
}
