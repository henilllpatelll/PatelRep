// Developer Harness V3 (update B, part 5) — the process entry of the reader service, run as `dh3-reader`.
//
//   node reader-main.mjs <config.json>            serve
//   node reader-main.mjs <config.json> measure    the runtime pin candidate of THIS process (writes service\measure.json)
//   node reader-main.mjs <config.json> init       the reader's state, from the signed policy (once; never overwrites)
//   node reader-main.mjs <config.json> evidence   the rows of every acceptance call this service consumed (writes service\acceptance-rows.json; also while it serves)
// The owner root is ALWAYS the installed file (authority/trust-root.mjs readInstalledTrustRoot): this wrapper has no option, environment name or configuration key that changes that, and passes no test seam.
// Refusals print one fixed code on stderr and exit 2. After the configuration, root and account checks a refused `serve` also records it in service\status.json (reader-entry.mjs documents the order); before them no
// mode writes that file. A scheduled task has no console: see doc 88 §6.
import { readInstalledTrustRoot } from '../../authority/trust-root.mjs'
import { runReader } from './reader-entry.mjs'

const r = await runReader(process.argv.slice(2), { readTrustRoot: readInstalledTrustRoot }).catch(() => ({ exit: 2, code: 'SERVICE.UNEXPECTED' })) // never a stack trace: a fixed code
if (r.exit !== 0) { process.stderr.write(`${r.code}\n`); process.exit(r.exit) }
if (!r.service) { process.stdout.write(`${JSON.stringify(r.out)}\n`); process.exit(0) }
if (r.service.release_warning) process.stderr.write(`${r.service.release_warning}\n`)
process.stdout.write('READY dh3-reader\n')
const stop = async () => { try { await r.service.close() } finally { process.exit(0) } }
process.on('SIGTERM', stop); process.on('SIGINT', stop)
r.service.expired.then((e) => { process.stderr.write(`${e.code}\n`); process.exit(2) }) // the signed policy expired while serving: the service is closed, the status says so, exit 2
