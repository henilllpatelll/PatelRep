// Developer Harness V3 (D3.9 CI compatibility) — runtime identity gate for the V3 regression step.
//
//   node scripts/developer-harness-v3/ci/assert-runtime.mjs
// The V3 ledger's write fence is built on `DatabaseSync#setAuthorizer` (Node.js >= 24.10.0). There is no fallback, emulation or skip: on any other runtime this exits non-zero with a precise code BEFORE
// any suite runs, and prints one JSON record (the resolved runtime identity) either way. It does not make an unsupported runtime pass; it only refuses it by name instead of as hundreds of downstream failures.
// The check is functional, not nominal: it installs a real authorizer on an in-memory database and requires that a denied statement is actually refused and an allowed one actually runs.
// SELF-CONTAINED ON PURPOSE (imports only node: built-ins): the same bytes must be valid on any base of this repository, whatever the ledger there looks like.
import path from 'node:path'
import { fileURLToPath } from 'node:url'

// loaded dynamically so a runtime WITHOUT node:sqlite is named (RUNTIME.SQLITE_UNAVAILABLE) rather than crashing at import
const sqlite = await import('node:sqlite').catch(() => null)
const DatabaseSync = sqlite?.DatabaseSync; const SQL = sqlite?.constants
export const MIN_NODE = '24.10.0'
const parse = (s) => String(s).split('.').map((x) => (/^\d+$/.test(x) ? Number.parseInt(x, 10) : NaN))
export const atLeast = (have, need) => { const a = parse(have); const b = parse(need); if (a.length !== 3 || b.length !== 3 || [...a, ...b].some((n) => !Number.isInteger(n))) return false; for (let i = 0; i < 3; i += 1) { if (a[i] !== b[i]) return a[i] > b[i] } return true }

/** `version`, `Db` and `constants` are injectable for tests only; the CLI below always uses the real runtime. */
export function checkRuntime({ version = process.versions.node, Db = DatabaseSync, constants = SQL } = {}) {
  const problems = []
  if (!atLeast(version, MIN_NODE)) problems.push(`RUNTIME.NODE_TOO_OLD:${version}<${MIN_NODE}`)
  if (!Db) problems.push('RUNTIME.SQLITE_UNAVAILABLE')
  if (typeof Db?.prototype?.setAuthorizer !== 'function') problems.push('RUNTIME.SETAUTHORIZER_UNAVAILABLE')
  for (const k of ['SQLITE_OK', 'SQLITE_DENY', 'SQLITE_INSERT']) if (!Number.isInteger(constants?.[k])) problems.push(`RUNTIME.CONSTANT_UNAVAILABLE:${k}`)
  let enforcing = false
  if (!problems.length) {
    let db
    try {
      db = new Db(':memory:')
      db.exec('CREATE TABLE t (x INTEGER)')
      db.setAuthorizer((code) => (code === constants.SQLITE_INSERT ? constants.SQLITE_DENY : constants.SQLITE_OK))
      let denied = false; try { db.exec('INSERT INTO t VALUES (1)') } catch { denied = true }
      db.setAuthorizer(null)
      db.exec('INSERT INTO t VALUES (2)') // authorizer removed: the same statement now runs, so the denial above came from the authorizer
      enforcing = denied && db.prepare('SELECT COUNT(*) AS n FROM t').get().n === 1
    } catch (e) { problems.push(`RUNTIME.AUTHORIZER_PROBE_FAILED:${String(e?.message ?? e).slice(0, 80)}`) } finally { try { db?.close() } catch { /* nothing to close */ } }
    if (!enforcing && !problems.length) problems.push('RUNTIME.AUTHORIZER_NOT_ENFORCING')
  }
  return { ok: problems.length === 0, node: version, min_node: MIN_NODE, platform: process.platform, arch: process.arch, sqlite_authorizer: enforcing ? 'enforcing' : 'unavailable', problems }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const r = checkRuntime()
  process.stdout.write(`${JSON.stringify(r)}\n`)
  process.exit(r.ok ? 0 : 1)
}
