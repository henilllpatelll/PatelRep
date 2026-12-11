// Developer Harness V3 (D3.9 CI compatibility) — runtime identity gate for the V3 regression step.
//
//   node scripts/developer-harness-v3/ci/assert-runtime.mjs
// The V3 ledger's write fence is built on `DatabaseSync#setAuthorizer` (Node.js >= 24.10.0). There is no fallback, emulation or skip: on any other runtime this exits non-zero with a precise code BEFORE
// any suite runs, and prints one JSON record (the resolved runtime identity) either way. It does not make an unsupported runtime pass; it only refuses it by name instead of as hundreds of downstream failures.
// The check is functional, not nominal: it installs a real authorizer on an in-memory database and requires that a denied statement is actually refused and an allowed one actually runs.
import { DatabaseSync, constants as SQL } from 'node:sqlite'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { LEDGER_MIN_NODE, assertLedgerRuntime } from '../orchestrator/ledger/ledger.mjs'

const parse = (s) => String(s).split('.').map((x) => Number.parseInt(x, 10))
export const atLeast = (have, need) => { const a = parse(have); const b = parse(need); if (a.length < 3 || b.length < 3 || [...a, ...b].some((n) => !Number.isInteger(n) || n < 0)) return false; for (let i = 0; i < 3; i += 1) { if (a[i] !== b[i]) return a[i] > b[i] } return true }

/** `version`, `Db` and `constants` are injectable for tests only; the CLI below always uses the real runtime. */
export function checkRuntime({ version = process.versions.node, Db = DatabaseSync, constants = SQL } = {}) {
  const problems = []
  if (!atLeast(version, LEDGER_MIN_NODE)) problems.push(`RUNTIME.NODE_TOO_OLD:${version}<${LEDGER_MIN_NODE}`)
  try { assertLedgerRuntime(Db?.prototype, constants) } catch (e) { problems.push(String(e?.code ?? 'RUNTIME.CAPABILITY_UNAVAILABLE')) }
  let enforcing = false
  if (!problems.length) {
    const db = new Db(':memory:')
    try {
      db.exec('CREATE TABLE t (x INTEGER)')
      db.setAuthorizer((code) => (code === constants.SQLITE_INSERT ? constants.SQLITE_DENY : constants.SQLITE_OK))
      let denied = false; try { db.exec('INSERT INTO t VALUES (1)') } catch { denied = true }
      db.setAuthorizer(null)
      db.exec('INSERT INTO t VALUES (2)') // authorizer removed: the same statement now runs, so the denial above came from the authorizer
      enforcing = denied && db.prepare('SELECT COUNT(*) AS n FROM t').get().n === 1
    } catch (e) { problems.push(`RUNTIME.AUTHORIZER_PROBE_FAILED:${String(e?.message ?? e).slice(0, 80)}`) } finally { db.close() }
    if (!enforcing && !problems.length) problems.push('RUNTIME.AUTHORIZER_NOT_ENFORCING')
  }
  return { ok: problems.length === 0, node: version, min_node: LEDGER_MIN_NODE, platform: process.platform, arch: process.arch, sqlite_authorizer: enforcing ? 'enforcing' : 'unavailable', problems }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const r = checkRuntime()
  process.stdout.write(`${JSON.stringify(r)}\n`)
  process.exit(r.ok ? 0 : 1)
}
