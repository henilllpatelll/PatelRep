// Developer Harness V3 (update B, part 3; review M-3): CREATE THE CONTROLLER'S LEDGER, ONCE, BEFORE THE FIRST POLICY EXISTS. The signed policy names the ledger it is for (live_authority.containment.ledger_identity), so the
// ledger and its identity must exist before the owner signs. A later controller start OPENS this ledger and fences it (orchestrator/recovery.mjs openLedgerForStart); no start creates a live one.
//
//   node init-ledger.mjs create
//
// WHERE IT RUNS: on the host, AS `dh3-controller`. The place is fixed: <the running account's profile>\AppData\Local\PatelRep\dh3\controller\ledger.sqlite, beside the controller lock. There is no path option.
//
// WHAT IT REFUSES, all BEFORE a file exists: another account than this machine's own dh3-controller (from the process token, never from the environment); a root or `controller` folder that is missing, reached through a link,
// or open to anyone but the account, SYSTEM and Administrators (the rule of every service start: transports/service-common.mjs verifyAccountRoot); a place inside the OS temp directory (such a ledger may start without the
// trust controls, as a test fixture); a ledger that is already there, or a journal or restore file of one (SQLite would play a left-over journal into the new file); an unsupported Node.
//
// WHAT IT PRINTS: on STDOUT the identity of the new ledger only (a UUID) for `ledger_identity` in containment.json, an input of infra/policy-bundle.mjs. It never replaces, repairs or deletes a ledger.
import { closeSync, lstatSync, openSync } from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { Ledger, assertLedgerRuntime } from '../orchestrator/ledger/ledger.mjs'
import { fixedCode, realDir, verifyAccountRoot } from '../transports/service-common.mjs'
import { ACCOUNT, ROOT_RELATIVE, hostCollectors, whoProblem } from './accounts.mjs'

/** Fixed exit codes. 0 is the ONLY success. INCOMPLETE = the file was created but the ledger in it was not finished. */
export const EXIT = Object.freeze({ OK: 0, USAGE: 2, REFUSED: 3, INCOMPLETE: 4, IO: 7 })
/** the one live ledger, below the root of dh3-controller */
export const LEDGER_RELATIVE = Object.freeze(['controller', 'ledger.sqlite'])
/** files that belong to a ledger of this name: SQLite's journals and the unfinished restore of orchestrator/ledger/disaster-recovery.mjs */
export const COMPANIONS = Object.freeze(['-wal', '-shm', '-journal', '.restore-journal.json'])

const attempt = (f) => { try { return f() ?? null } catch { return null } }
/** true only when nothing at all has this name (a dangling link, or a name that cannot be read, is something) */
const absent = (p) => { try { lstatSync(p); return false } catch (e) { return e.code === 'ENOENT' } }

/**
 * @param {{collect?:object}} o  the host's collectors; tests inject their own
 * @returns {{ok:true, identity:string, file:string}|{ok:false, code:string, incomplete?:string}} incomplete = the file that stays after a failure in the middle
 */
export function createLedger({ collect = hostCollectors } = {}) {
  const no = (code, more = {}) => ({ ok: false, code: fixedCode(code), ...more })
  const running = attempt(() => collect.running())
  const root = typeof running?.profile_path === 'string' ? path.join(running.profile_path, ...ROOT_RELATIVE) : null
  const unsafe = verifyAccountRoot({ root }, { things: (c) => [['controller', path.join(c.root, LEDGER_RELATIVE[0])]], collect }); if (unsafe !== null) return no(unsafe)
  const stranger = whoProblem(attempt(() => collect.who()), { sid: running.sid, account: ACCOUNT }); if (stranger !== null) return no(`LEDGER.${stranger}`)
  const file = path.join(root, ...LEDGER_RELATIVE)
  if (!realDir(path.dirname(file))) return no('LEDGER.CONTROLLER_FOLDER_MISSING') // verifyAccountRoot checks only what exists
  if (!absent(file)) return no('LEDGER.EXISTS') // first, so a journal of a ledger in use is never called left over
  for (const c of COMPANIONS) if (!absent(file + c)) return no(`LEDGER.LEFTOVER_FILE:${c}`)
  if (Ledger.isTempLedgerPath(file)) return no('LEDGER.PLACE_IS_TEMPORARY')
  try { assertLedgerRuntime() } catch (e) { return no(e.code) }
  // The name is taken with an exclusive create, so of two runs only one goes on and a file that appears after the check is never opened; SQLite treats the empty file as a new database.
  try { closeSync(openSync(file, 'wx', 0o600)) } catch (e) { return no(e.code === 'EEXIST' ? 'LEDGER.EXISTS' : `LEDGER.CREATE_FAILED:${e.code ?? 'ERR'}`) }
  let L = null
  try { L = Ledger.open(file); const identity = L.meta('ledger_id'); L.close(); return { ok: true, identity, file } } catch (e) {
    try { L?.close() } catch { /* the first failure is the one reported */ }
    return no(`LEDGER.CREATE_FAILED:${e?.code ?? e?.message ?? 'ERR'}`, { incomplete: file }) // the file stays: every later run refuses until the owner looks
  }
}

/**
 * @param {{argv:string[], stdout:{write:Function}, stderr:{write:Function}}} io
 * @param {object} seams  tests only: the program passes none and no argument reaches it
 * @returns {number} the exit code
 */
export function run({ argv, stdout, stderr }, seams = {}) {
  const say = (s) => stderr.write(`${s}\n`)
  if (!Array.isArray(argv) || argv.length !== 1 || argv[0] !== 'create') { say('REFUSED INIT_LEDGER.USAGE (node init-ledger.mjs create)'); return EXIT.USAGE }
  const r = createLedger(seams)
  if (!r.ok) {
    say(`REFUSED INIT_LEDGER.${r.code}`)
    if (!r.incomplete) return EXIT.REFUSED
    say(`An incomplete ledger stays at ${r.incomplete}. No identity was printed, so no policy can name it: look at it, delete it and its -wal and -shm files, and run this again.`); return EXIT.INCOMPLETE
  }
  stdout.write(`${r.identity}\n`)
  say(`LEDGER CREATED ${r.file}`)
  say('NEXT: write the identity above as ledger_identity in containment.json, in the input folder of policy-bundle.mjs. The policy the owner signs is then for this ledger only.')
  return EXIT.OK
}

// Run only when executed as a program, so importing this module (for tests of `run`, or for the place of the ledger) has no effect.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try { process.exitCode = run({ argv: process.argv.slice(2), stdout: process.stdout, stderr: process.stderr }) } catch { process.stderr.write('REFUSED INIT_LEDGER.INTERNAL\n'); process.exitCode = EXIT.IO }
}
