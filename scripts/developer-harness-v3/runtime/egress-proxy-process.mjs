// Developer Harness V3 (D3.3) — run the egress proxy in its OWN process.
//
// Root cause found in the real VM run: the controller issues synchronous SSH commands (spawnSync) while the guest uses the proxy; with the proxy in
// the same Node process its event loop was frozen and every CONNECT stalled. A separate process also keeps a proxy fault from taking the
// controller down. Protocol: the child prints `{"port":N}` once, then one sanitized decision per line; a stdin line {"profile":"x"} switches the
// profile (closing open tunnels); stdin EOF shuts it down. The child gets a minimal environment (no owner variables, no secrets).
import { spawn } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { PROFILES } from './egress-policy.mjs'

const SELF = fileURLToPath(import.meta.url)
// E-12 (bounded buffering): a protocol line is a small JSON object; an unterminated longer remainder is a protocol fault and is never buffered without bound.
export const MAX_PROTOCOL_LINE = 4096

/**
 * E-12: append a chunk to `state.buf`, hand every complete line of at most MAX_PROTOCOL_LINE characters to `onLine` (longer lines are dropped), and drop an unterminated
 * remainder longer than the bound. @returns {boolean} false when the remainder overflowed (the caller fails closed).
 */
export function takeLines(state, chunk, onLine) {
  state.buf += chunk
  let i
  while ((i = state.buf.indexOf('\n')) >= 0) { const line = state.buf.slice(0, i); state.buf = state.buf.slice(i + 1); if (line.length <= MAX_PROTOCOL_LINE) onLine(line) }
  if (state.buf.length > MAX_PROTOCOL_LINE) { state.buf = ''; return false }
  return true
}

/** E-12 (termination): stop the child once; the fallback kill timer is cleared on exit, and an already exited child resolves at once. */
export function closeChild(child) {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve()
  return new Promise((r) => {
    const t = setTimeout(() => { child.kill(); r() }, 5000)
    child.once('exit', () => { clearTimeout(t); r() })
    try { child.stdin.end() } catch { child.kill() }
  })
}

export function startEgressProxyProcess({ profile, onDecision = () => {}, limits = {} }) {
  if (!Object.hasOwn(PROFILES, profile)) return Promise.reject(new Error('EGRESS.PROFILE_UNKNOWN'))
  const env = { SYSTEMROOT: process.env.SYSTEMROOT, SYSTEMDRIVE: process.env.SYSTEMDRIVE, PATH: path.dirname(process.execPath) }
  const child = spawn(process.execPath, ['--max-old-space-size=128', SELF, '--serve', profile, JSON.stringify(limits)], { env, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] })
  return new Promise((resolve, reject) => {
    const st = { buf: '' }; let port = null
    const t = setTimeout(() => { child.kill(); reject(new Error('EGRESS.PROXY_START_TIMEOUT')) }, 15000)
    child.on('error', (e) => { clearTimeout(t); reject(e) })
    child.on('exit', () => { if (port === null) { clearTimeout(t); reject(new Error('EGRESS.PROXY_EXITED')) } })
    child.stdout.on('data', (d) => {
      const ok = takeLines(st, d, (line) => {
        let m; try { m = JSON.parse(line) } catch { return }
        if (port === null && Number.isInteger(m?.port)) {
          port = m.port; clearTimeout(t)
          resolve({ port, pid: child.pid, setProfile: (p) => child.stdin.write(`${JSON.stringify({ profile: p })}\n`), close: () => closeChild(child) })
        } else if (m && typeof m === 'object' && 'allow' in m) { try { onDecision(m) } catch { /* logging never affects the proxy */ } }
      })
      if (!ok) { clearTimeout(t); child.kill(); if (port === null) reject(new Error('EGRESS.PROXY_PROTOCOL_LINE_TOO_LONG')) } // fail closed: the proxy is stopped
    })
  })
}

// Child entry point.
if (process.argv[2] === '--serve' && process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const { startEgressProxy } = await import('./egress-proxy.mjs')
  let limits = {}; try { limits = JSON.parse(process.argv[4] ?? '{}') } catch { /* defaults */ }
  const p = await startEgressProxy({ profile: process.argv[3], limits, onDecision: (d) => process.stdout.write(`${JSON.stringify({ allow: d.allow, code: d.code, host: d.host ?? null, port: d.port ?? null, bytes: d.bytes ?? null, profile: d.profile })}\n`) })
  process.stdout.write(`${JSON.stringify({ port: p.port })}\n`)
  const inState = { buf: '' }
  process.stdin.on('data', (d) => { takeLines(inState, d, (l) => { try { const m = JSON.parse(l); if (Object.hasOwn(PROFILES, m.profile)) p.setProfile(m.profile) } catch { /* ignore */ } }) })
  process.stdin.on('end', async () => { await p.close(); process.exit(0) })
}
