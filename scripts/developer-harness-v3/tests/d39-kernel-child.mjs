// D3.9 test helper (NOT a test file): a child process that acquires (or tries to acquire) a FIXTURE kernel lock, reports through a marker file, and (mode hold) keeps the lock until it is killed.
import { writeFileSync } from 'node:fs'
import { acquireKernelLock } from '../orchestrator/exclusion/kernel-lock.mjs'
const [name, marker, mode] = process.argv.slice(2)
const r = await acquireKernelLock(name)
writeFileSync(marker, r.ok ? 'ACQUIRED' : r.code)
if (mode === 'hold' && r.ok) setInterval(() => {}, 1000) // hold until killed; the server handle is unref'd, this interval keeps the process alive
else process.exit(0)
