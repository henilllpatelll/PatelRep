// Developer Harness V3 (D3.9-C) — a KERNEL-LIFETIME mutual-exclusion primitive that Node can provide portably, for CONTROLLED FIXTURES.
//
// What it is. A listening endpoint in a kernel namespace that exactly ONE process can own at a time and that the kernel releases the instant the owning process dies (clean exit, crash, SIGKILL / TerminateProcess):
//   win32   a named pipe  `\\.\pipe\<name>`   — libuv creates the first instance with FILE_FLAG_FIRST_PIPE_INSTANCE, so a second server on the same name fails; the name vanishes when the last handle closes;
//   linux   an abstract-namespace Unix socket `\0<name>` — no file on disk, no stale file after a crash, one binder at a time.
//   other   unsupported -> fail closed (macOS has no abstract sockets; a path socket cannot prove a dead holder without a racy probe).
// The owner does not need a PID file, a heartbeat or a lease: ownership IS the live kernel handle. Acquisition succeeding proves no other process owns the name at that instant, which is the only property a
// controller-exclusion needs from the OS.
//
// What it is NOT (kept explicit — G-CONTROLLER-EXCLUSION stays OPEN):
//   * it is not bound to an ACCOUNT. Any local process may bind the name first (denial of service, fail closed) and a hostile process of the same account can bind it deliberately; the live design (doc 63 §2) needs a
//     name in the `Global\` namespace with a DACL naming only `dh3-controller`, created by a reviewed native helper, plus the SID evidence of the holder. Node cannot set a DACL or read the peer SID.
//   * a live `os_lock` is therefore NEVER minted from this primitive (trusted-exclusion.mjs mints only `os_fixture`, accepted by simulated / fixture configurations and refused by every live path).
import net from 'node:net'

export const FIXTURE_LOCK_NAME = /^dh3-fixture-[a-z0-9][a-z0-9-]{3,59}$/
/** @returns {{ok:true, address:string}|{ok:false, code:string}} */
export function lockAddress(name, platform = process.platform) {
  if (typeof name !== 'string' || !FIXTURE_LOCK_NAME.test(name)) return { ok: false, code: 'EXCLUSION.BAD_NAME' } // the live name space is NOT reachable from here
  if (platform === 'win32') return { ok: true, address: `\\\\.\\pipe\\${name}` }
  if (platform === 'linux') return { ok: true, address: `\0${name}` }
  return { ok: false, code: 'EXCLUSION.PLATFORM_UNSUPPORTED' }
}

/**
 * Acquire the named kernel lock. @returns {Promise<{ok:true, held:()=>boolean, release:()=>Promise<void>, address:string}|{ok:false, code:string}>}
 * The returned handle keeps the listener open for the life of the process (unref'd: it never keeps the process alive by itself).
 */
export function acquireKernelLock(name, { platform = process.platform } = {}) {
  const a = lockAddress(name, platform); if (!a.ok) return Promise.resolve(a)
  return new Promise((resolve) => {
    const server = net.createServer((sock) => { sock.on('error', () => {}); sock.end() }) // a probe connects and is dismissed: the endpoint carries no data
    let settled = false
    server.once('error', (e) => { if (settled) return; settled = true; resolve({ ok: false, code: e?.code === 'EADDRINUSE' || e?.code === 'EACCES' ? 'EXCLUSION.HELD_BY_ANOTHER' : `EXCLUSION.ACQUIRE_FAILED:${String(e?.code ?? 'ERROR').slice(0, 30)}` }) })
    server.listen(a.address, () => {
      if (settled) { server.close(); return } settled = true; server.unref()
      resolve({ ok: true, address: a.address, held: () => server.listening, release: () => new Promise((done) => { if (!server.listening) return done(); server.close(() => done()) }) })
    })
  })
}

/** Is the name currently owned by SOME process? (a connect probe; the lock itself is the authority, this is for diagnostics and tests). */
export function probeKernelLock(name, { platform = process.platform, timeoutMs = 1500 } = {}) {
  const a = lockAddress(name, platform); if (!a.ok) return Promise.resolve(a)
  return new Promise((resolve) => {
    const s = net.connect(a.address); const done = (v) => { s.destroy(); resolve(v) }
    s.setTimeout(timeoutMs, () => done({ ok: true, held: 'unknown' })); s.once('connect', () => done({ ok: true, held: true })); s.once('error', (e) => done({ ok: true, held: e?.code === 'ENOENT' || e?.code === 'ECONNREFUSED' ? false : 'unknown' }))
  })
}
