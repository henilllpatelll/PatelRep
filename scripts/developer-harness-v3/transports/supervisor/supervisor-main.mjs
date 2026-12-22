// Developer Harness V3 (G-WORKER-ACCOUNT stage 2) — the process entry of the worker and review supervisor services, run as `dh3-worker` by the owner's scheduled task (infra/service-task.mjs).
//
//   node supervisor-main.mjs <config.json>                  serve (the task's action)
//   node supervisor-main.mjs <config.json> measure          the runtime pin candidate of THIS process (writes service\measure.json)
//   node supervisor-main.mjs <config.json> init-custody     the worker custody journal and host directories (once; never overwrites)
//   node supervisor-main.mjs <config.json> init-fences      both durable generation fences from the signed policy (once; never overwrites)
// The owner root is ALWAYS the installed file (authority/trust-root.mjs readInstalledTrustRoot): this wrapper has no option, environment name or configuration key that changes that, and passes no test seam.
// Refusals print one fixed code on stderr and exit 2; the same code is recorded in service\status.json (transports/service-entry.mjs documents the order and the file).
import { readInstalledTrustRoot } from '../../authority/trust-root.mjs'
import { runMain } from '../service-entry.mjs'

const r = await runMain(process.argv.slice(2), { readTrustRoot: readInstalledTrustRoot }).catch(() => ({ exit: 2, code: 'SERVICE.UNEXPECTED' })) // never a stack trace: a fixed code
if (r.exit !== 0) { process.stderr.write(`${r.code}\n`); process.exit(r.exit) }
if (!r.service) { process.stdout.write(`${JSON.stringify(r.out)}\n`); process.exit(0) }
if (r.service.release_warning) process.stderr.write(`${r.service.release_warning}\n`)
process.stdout.write('READY dh3-worker\n')
const stop = async () => { try { await r.service.close() } finally { process.exit(0) } }
process.on('SIGTERM', stop); process.on('SIGINT', stop)
r.service.expired.then((e) => { process.stderr.write(`${e.code}\n`); process.exit(2) }) // M1: the signed policy expired while serving: the services are closed, the status says so, exit 2
