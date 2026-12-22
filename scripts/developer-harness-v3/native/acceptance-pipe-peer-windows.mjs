// Developer Harness V3 (Gamma E-4, AC-1) — the PEER side of the Windows acceptance of the native pipe helper (see acceptance-pipe-windows.mjs). LOCAL ONLY, never a CI suite. This file runs as the OTHER account
// (via `runas`, from the owner's protected work directory) and therefore imports NODE BUILTINS ONLY: it must run from a copy outside the repository. The owner side imports the shared constants and helpers below.
//   node acceptance-pipe-peer-windows.mjs --helper <abs exe> --sha <hex> --session <8 hex> --owner-sid <SID>
// It re-checks the helper digest, then connects (as the helper's `connect` client) to the session's pipes in a fixed order and prints one JSON line with what it saw: dacl (must be unable to open), xfer (1 MiB each way
// with digests, plus its own authenticated-server report), limit (two held connections, a third refused, a slot reused) and slow (does not read, so the helper must cut it). It never asks for or handles a password.
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

export const XFER_UP = 1048576 + 37
export const XFER_DOWN = 1048576 + 91
export const SID_RE = /^S-1-5-21-\d{1,10}-\d{1,10}-\d{1,10}-\d{1,10}$/
export const HEX64 = /^[0-9a-f]{64}$/
export const CODE_RE = /^(PIPE|NATIVE)\.[A-Z0-9_]{1,60}$/
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
export const sha256 = (b) => createHash('sha256').update(b).digest('hex')
export const safeJson = (b) => { try { const x = JSON.parse(Buffer.from(b).toString('utf8')); return x !== null && typeof x === 'object' && !Array.isArray(x) ? x : null } catch { return null } }
export const until = async (pred, ms, step = 25) => { const end = Date.now() + ms; while (Date.now() < end) { if (pred()) return true; await sleep(step) } return pred() }
export const helperEnv = () => Object.fromEntries(['SystemRoot', 'windir'].filter((k) => typeof process.env[k] === 'string').map((k) => [k, process.env[k]]))
export const pipeOf = (session, tag) => `\\\\.\\pipe\\patelrep-dh3-accept-${session}-${tag}`
export function pattern(seed, n) { const out = Buffer.alloc(n); for (let i = 0, o = 0; o < n; i++, o += 32) createHash('sha256').update(`${seed}:${i}`).digest().copy(out, o, 0, Math.min(32, n - o)); return out }

const PEER_FLAGS = ['--helper', '--sha', '--session', '--owner-sid']
export function parsePeerArgs(argv) {
  const bad = (code) => ({ ok: false, code })
  if (!Array.isArray(argv) || argv.length % 2 !== 0) return bad('ARGS.PAIRS_REQUIRED')
  const m = new Map()
  for (let i = 0; i < argv.length; i += 2) {
    const [k, v] = [argv[i], argv[i + 1]]
    if (typeof k !== 'string' || !k.startsWith('--') || typeof v !== 'string' || v.startsWith('--') || v === '') return bad('ARGS.VALUE_MISSING')
    if (m.has(k)) return bad('ARGS.DUPLICATE_FLAG')
    m.set(k, v)
  }
  for (const k of m.keys()) if (!PEER_FLAGS.includes(k)) return bad('ARGS.UNKNOWN_FLAG')
  const h = m.get('--helper'); if (typeof h !== 'string' || !path.win32.isAbsolute(h) || h.includes('\0') || h.split(/[\\/]/).includes('..')) return bad('ARGS.HELPER_INVALID')
  if (!HEX64.test(m.get('--sha') ?? '')) return bad('ARGS.SHA_INVALID')
  if (!/^[0-9a-f]{8}$/.test(m.get('--session') ?? '')) return bad('ARGS.SESSION_INVALID')
  if (!SID_RE.test(m.get('--owner-sid') ?? '')) return bad('ARGS.OWNER_SID_INVALID')
  return { ok: true, helper: h, sha: m.get('--sha'), session: m.get('--session'), ownerSid: m.get('--owner-sid') }
}

function peerConnect(exe, pipe, expectSid, timeoutMs, started) {
  const child = spawn(exe, ['connect', '--pipe', pipe, '--expect-sid', expectSid, '--timeout-ms', String(timeoutMs)], { shell: false, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'], env: helperEnv() }); started.push(child)
  const c = { child, buf: Buffer.alloc(0), total: 0, report: null, error: null, exit: null, head: Buffer.alloc(0) }; child.stdin.on('error', () => {})
  let fin; c.ready = new Promise((r) => { fin = r })
  child.stdout.on('data', (d) => {
    if (c.report || c.error) { c.buf = Buffer.concat([c.buf, d]); c.total += d.length; return }
    c.head = Buffer.concat([c.head, d]); const i = c.head.indexOf(0x0a); if (i < 0) return
    const j = safeJson(c.head.subarray(0, i)); const rest = c.head.subarray(i + 1); c.head = Buffer.alloc(0)
    if (j?.event === 'connected') { c.report = j; fin({ ok: true }) } else { c.error = typeof j?.error === 'string' && CODE_RE.test(j.error) ? j.error : 'PEER.REPORT_INVALID'; fin({ ok: false, code: c.error }) }
    if (rest.length) { c.buf = Buffer.concat([c.buf, rest]); c.total += rest.length }
  })
  c.done = new Promise((r) => child.on('close', (code) => { c.exit = code; fin({ ok: false, code: c.error ?? 'PEER.HELPER_EXITED' }); r(code) })); child.on('error', () => fin({ ok: false, code: 'PEER.SPAWN_FAILED' }))
  return c
}
export async function peerMain(a) {
  if (sha256(readFileSync(a.helper)) !== a.sha) { console.error('ACCEPT.HELPER_SHA_MISMATCH'); return 2 }
  const started = []; const mk = (t) => pipeOf(a.session, t); const res = {}; const oneLine = (o) => `${JSON.stringify(o)}\n`
  try {
    const d = peerConnect(a.helper, mk('dacl'), a.ownerSid, 3000, started); const dr = await d.ready; res.dacl = dr.ok ? { connected: true } : { error: dr.code }; if (dr.ok) d.child.kill()
    const x = peerConnect(a.helper, mk('xfer'), a.ownerSid, 60_000, started); const xr = await x.ready
    if (xr.ok) {
      x.child.stdin.write(pattern(0, XFER_UP)); await until(() => x.total >= XFER_DOWN, 60_000)
      x.child.stdin.write(oneLine({ down_sha256: sha256(x.buf.subarray(0, XFER_DOWN)), down_bytes: x.total, report: x.report, dacl: res.dacl })); x.child.stdin.end(); await Promise.race([x.done, sleep(15_000)])
    } else res.xfer = { error: xr.code }
    const l1 = peerConnect(a.helper, mk('limit'), a.ownerSid, 10_000, started); await l1.ready; const l2 = peerConnect(a.helper, mk('limit'), a.ownerSid, 10_000, started); await l2.ready
    const l3 = peerConnect(a.helper, mk('limit'), a.ownerSid, 1500, started); const r3 = await l3.ready; res.limit_third = r3.ok ? { admitted: true } : { code: r3.code }; if (r3.ok) l3.child.kill()
    l1.child.stdin.write(oneLine({ third: res.limit_third })); await Promise.race([Promise.all([l1.done, l2.done]), sleep(30_000)])
    const l4 = peerConnect(a.helper, mk('limit'), a.ownerSid, 10_000, started); res.limit_reuse = (await l4.ready).ok; await Promise.race([l4.done, sleep(15_000)])
    const s = peerConnect(a.helper, mk('slow'), a.ownerSid, 10_000, started); const sr = await s.ready
    if (sr.ok) { s.child.stdout.pause(); await sleep(12_000); const before = s.total; s.child.stdout.resume(); await Promise.race([s.done, sleep(20_000)]); res.slow = { bytes_before_resume: before, bytes_total: s.total, helper_exited: s.exit !== null } } else res.slow = { error: sr.code }
  } finally { for (const c of started) if (c.exitCode === null && c.signalCode === null) { try { c.kill() } catch { /* gone */ } } }
  console.log(JSON.stringify({ peer_result: res })); return 0
}

async function main() {
  const p = parsePeerArgs(process.argv.slice(2)); if (!p.ok) { console.error(`usage: see header (${p.code})`); return 2 }
  if (process.platform !== 'win32') { console.error('ACCEPT.WINDOWS_ONLY'); return 2 }
  return peerMain(p)
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exitCode = await main()
