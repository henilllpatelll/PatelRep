// Developer Harness V3 (Gamma E-4, AC-1) — LOCAL WINDOWS ACCEPTANCE of the native PIPE helper (native/dh3-pipe-helper.cs). NOT a registered CI suite (CI is Linux; this needs the compiled Windows
// binary). Phase B reads the work directory ACL with `collectAcl` (authority/trust-root.mjs, imported by name) and takes the peer side from acceptance-pipe-peer-windows.mjs, which imports node builtins only so that its copy can run outside the repository. It compiles nothing: the owner builds the helper, computes its sha256 and passes both here. It spawns the helper binary DIRECTLY (the production
// driver, transports/pipe-helper.mjs, accepts only a signed-policy authority), starts, measures and stops ONLY processes it created itself, and touches only the work directory it is given plus the
// session-scoped pipe names `patelrep-dh3-accept-<session>-*`. It never changes an ACL, never creates an account and never asks for or handles a password.
//   node acceptance-pipe-windows.mjs --helper <abs exe> --sha <hex> --work <empty dir> --out <new file.json> [--peer-sid <SID> [--wait-s <30..1800>]]
// PHASE A (one account, always): the helper serves with an allowed-client SID that is NOT this account, so no client of this account is ever admitted. Measured: the helper digest and account SID in
//   the listening report; every argument refusal; PIPE.UNREACHABLE; PIPE.SERVICE_IN_CLIENT_ACCOUNT on both sides (`connect` refuses its own account as server before it opens anything); a name already held (by a second helper and by a Node listener) is refused, never joined; a client
//   whose SID is not allowed is refused with an audit record and receives no byte; a wrong expected-server SID refuses and writes NOTHING (the server sees a hello-less close, not a hello); a silent
//   client and a client with a wrong hello are cut (PIPE.CLIENT_NO_HELLO); frames for unknown connections are ignored; an oversized downlink frame is fatal; the instance cap; stdin end exits 3.
// PHASE B (`--peer-sid`, needs a SECOND account): serves for that account, prints the `runas` command the owner runs for the peer side and measures both directions: the DACL (an account that is not
//   allowed cannot open the pipe), admission of exactly the allowed SID, a 1 MiB transfer each way with digests, the instance cap and slot reuse, and the BOUNDED write queue (a client that does not
//   read is disconnected, never buffered without limit). The peer side is native/acceptance-pipe-peer-windows.mjs (node builtins only), copied to <work>\peer and run as the peer account.
// One account can never be a genuine client (doc 92), so the server's refusals are measured with raw clients that send the hello byte; the accepted `connect` exists only between two accounts: Phase B. The real kinds of
//   sign-in (a scheduled task serves) and PIPE.SERVER_DACL_NOT_EXPECTED are PLANNED for a program of their own (doc 92 par. 5) and not covered by any program here.
// Not covered by either phase (UNVERIFIED here): PIPE.SERVER_PID_UNREADABLE, PIPE.SERVER_SECURITY_UNREADABLE, PIPE.SERVER_DACL_NOT_EXPECTED, PIPE.IMPERSONATION_FAILED, PIPE.CLIENT_TOKEN_UNREADABLE, PIPE.INSTANCE_FAILED,
//   and PIPE.DOWNLINK_FRAME_UNKNOWN (needs an admitted connection: Phase B cannot reach it either).
import { spawn, spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import net from 'node:net'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { collectAcl } from '../authority/trust-root.mjs'
import { HEX64, SID_RE, XFER_DOWN, XFER_UP, helperEnv, pattern, pipeOf, safeJson, sha256, sleep, until } from './acceptance-pipe-peer-windows.mjs'

export { XFER_DOWN, XFER_UP, pattern }
export const MAX_PAYLOAD = 65536
export const HEADER = 9
export const HELLO_TIMEOUT_MS = 5000
const fileSha = (f) => { try { return sha256(readFileSync(f)) } catch { return null } }
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b)

// ------------------------------------------------------------------ arguments
const OWNER_FLAGS = ['--helper', '--sha', '--work', '--out', '--peer-sid', '--wait-s']
export function parseArgs(argv) {
  const bad = (code) => ({ ok: false, code })
  if (!Array.isArray(argv) || argv.length % 2 !== 0) return bad('ARGS.PAIRS_REQUIRED')
  const m = new Map()
  for (let i = 0; i < argv.length; i += 2) {
    const [k, v] = [argv[i], argv[i + 1]]
    if (typeof k !== 'string' || !k.startsWith('--') || typeof v !== 'string' || v.startsWith('--') || v === '') return bad('ARGS.VALUE_MISSING')
    if (m.has(k)) return bad('ARGS.DUPLICATE_FLAG')
    m.set(k, v)
  }
  for (const k of m.keys()) if (!OWNER_FLAGS.includes(k)) return bad('ARGS.UNKNOWN_FLAG')
  const abs = (p) => typeof p === 'string' && path.win32.isAbsolute(p) && !p.includes('\0') && !p.split(/[\\/]/).includes('..')
  if (!abs(m.get('--helper'))) return bad('ARGS.HELPER_INVALID')
  if (!HEX64.test(m.get('--sha') ?? '')) return bad('ARGS.SHA_INVALID')
  if (!abs(m.get('--work'))) return bad('ARGS.WORK_INVALID')
  if (!abs(m.get('--out')) || !m.get('--out').toLowerCase().endsWith('.json')) return bad('ARGS.OUT_INVALID')
  if (m.has('--peer-sid') && !SID_RE.test(m.get('--peer-sid'))) return bad('ARGS.PEER_SID_INVALID')
  if (m.has('--wait-s') && !(/^[1-9]\d{1,3}$/.test(m.get('--wait-s')) && Number(m.get('--wait-s')) >= 30 && Number(m.get('--wait-s')) <= 1800)) return bad('ARGS.WAIT_INVALID')
  if (m.has('--wait-s') && !m.has('--peer-sid')) return bad('ARGS.WAIT_NEEDS_PEER_SID')
  return { ok: true, helper: m.get('--helper'), sha: m.get('--sha'), work: m.get('--work'), out: m.get('--out'), peerSid: m.get('--peer-sid') ?? null, waitS: Number(m.get('--wait-s') ?? 300) }
}

// ------------------------------------------------------------------ frames (serve mode: [type u8][conn u32 BE][len u32 BE][payload <= 65536])
export function frameBuf(type, id, payload = Buffer.alloc(0), declaredLen = payload.length) {
  const h = Buffer.alloc(HEADER); h.write(type, 0, 'latin1'); h.writeUInt32BE(id >>> 0, 1); h.writeUInt32BE(declaredLen >>> 0, 5); return Buffer.concat([h, payload])
}
export function parseFrames(buf) {
  const frames = []; let o = 0
  while (buf.length - o >= HEADER) {
    const type = String.fromCharCode(buf[o]); const id = buf.readUInt32BE(o + 1); const len = buf.readUInt32BE(o + 5)
    if (!'LODCAX'.includes(type) || len > MAX_PAYLOAD) return { frames, rest: buf.subarray(o), bad: true }
    if (buf.length - o < HEADER + len) break
    frames.push({ type, id, payload: Buffer.from(buf.subarray(o + HEADER, o + HEADER + len)) }); o += HEADER + len
  }
  return { frames, rest: buf.subarray(o), bad: false }
}

// ------------------------------------------------------------------ processes
function startHelper(exe, args, started, framed = false) {
  const child = spawn(exe, args, { shell: false, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'], env: helperEnv() }); started.push(child)
  const h = { child, raw: Buffer.alloc(0), pend: Buffer.alloc(0), frames: [], bad: false, line_refusal: false, stderr: 0, exit: null, data: new Map(), listening: null }
  child.stdin.on('error', () => {}); child.on('error', () => { h.exit ??= { code: null } })
  child.stderr.on('data', (d) => { h.stderr += d.length })
  child.stdout.on('data', (d) => {
    if (!framed || h.line_refusal) { h.raw = Buffer.concat([h.raw, d]); return }
    h.pend = Buffer.concat([h.pend, d])
    if (!h.frames.length && h.pend[0] === 0x7b) { h.line_refusal = true; h.raw = h.pend; h.pend = Buffer.alloc(0); return } // a startup refusal is a JSON LINE, not a frame
    if (h.bad) return
    const p = parseFrames(h.pend); h.pend = p.rest; h.bad = p.bad
    for (const f of p.frames) { h.frames.push(f); if (f.type === 'D') { const e = h.data.get(f.id) ?? { chunks: [], bytes: 0 }; e.chunks.push(f.payload); e.bytes += f.payload.length; h.data.set(f.id, e) } }
  })
  h.done = new Promise((r) => child.on('close', (code, signal) => { h.exit = { code, signal }; r(h.exit) }))
  return h
}
const dataOf = (h, id) => Buffer.concat(h.data.get(id)?.chunks ?? [])
const audits = (h) => h.frames.filter((f) => f.type === 'A').map((f) => safeJson(f.payload)?.refused ?? null)
async function runToExit(exe, args, ms, started) {
  const h = startHelper(exe, args, started); await Promise.race([h.done, sleep(ms)])
  const timedOut = h.exit === null; if (timedOut) { try { h.child.kill() } catch { /* gone */ } }
  return { exit: h.exit?.code ?? null, stdout: h.raw.toString('latin1'), timed_out: timedOut, stderr_bytes: h.stderr }
}
async function serveOn(exe, pipe, allow, max, started) {
  const h = startHelper(exe, ['serve', '--pipe', pipe, '--allow-sid', allow, '--max-instances', String(max)], started, true)
  await until(() => h.frames.length > 0 || h.line_refusal || h.exit !== null, 10_000)
  const f = h.frames[0]; h.listening = f?.type === 'L' ? { frame_id: f.id, json: safeJson(f.payload) } : null; return h
}
const send = (h, type, id, payload) => { try { h.child.stdin.write(frameBuf(type, id, payload)) } catch { /* helper gone */ } }
function whoamiSid() {
  const root = process.env.SystemRoot; if (!root) return null
  const r = spawnSync(path.join(root, 'System32', 'whoami.exe'), ['/user', '/fo', 'csv', '/nh'], { encoding: 'utf8', windowsHide: true, shell: false, timeout: 10_000 })
  return /"(S-1-[0-9-]+)"\s*$/.exec((r.stdout ?? '').trim())?.[1] ?? null
}
/** The kernel security descriptor of a pipe this tool's own helper created (read only; the pipe name is built here, never taken from input). null when it cannot be read. */
function pipeSddl(pipe) {
  const root = process.env.SystemRoot; if (!root || !/^\\\\\.\\pipe\\patelrep-dh3-accept-[0-9a-f]{8}-[a-z]+$/.test(pipe)) return null
  const r = spawnSync(path.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'), ['-NoProfile', '-NonInteractive', '-Command', `[System.IO.File]::GetAccessControl('${pipe}').Sddl`], { encoding: 'utf8', windowsHide: true, shell: false, timeout: 30_000 })
  return r.status === 0 ? (r.stdout ?? '').trim() || null : null
}
/** The DACL the helper must set: PROTECTED, exactly SYSTEM and the service account full, the allowed client read/write DATA only (0x12008b: no FILE_CREATE_PIPE_INSTANCE), nobody else. */
export function daclProblems(sddl, own, allowed) {
  if (typeof sddl !== 'string') return ['SDDL_UNREADABLE']
  const m = /^O:([^G]+)G:[^D]*D:(P?)(.*)$/.exec(sddl); if (!m) return ['SDDL_UNPARSEABLE']
  const aces = [...m[3].matchAll(/\(([^)]*)\)/g)].map((x) => x[1]).sort(); const want = [`A;;FA;;;${own}`, `A;;FA;;;SY`, `A;;0x12008b;;;${allowed}`].sort()
  const p = []; if (m[1] !== own) p.push('OWNER_NOT_SERVICE_ACCOUNT'); if (m[2] !== 'P') p.push('DACL_NOT_PROTECTED'); if (!same(aces, want) || m[3].replace(/\([^)]*\)/g, '') !== '') p.push('ACES_NOT_EXACT'); return p
}
// ---- the Phase B work directory: the peer account runs files from it, so only this account, SYSTEM and Administrators may be able to change it (a folder made under C:\ inherits Modify for Authenticated Users)
const WORK_WRITERS = ['S-1-5-18', 'S-1-5-32-544']
const WRITE_RIGHTS = 0x2 | 0x4 | 0x10 | 0x40 | 0x100 | 0x10000 | 0x40000 | 0x80000 | 0x10000000 | 0x40000000 // data, append, EA, delete child, attributes, delete, change permissions, take ownership, generic all / write
/** Pure. `item` is one collectAcl item ({path, reparse, owner, aces:[{sid, allow, rights, inherit_only}]}) for the directory, `sddl` its SDDL text, `userSid` the running account. Returns the list of problems (empty = acceptable). */
export function workDirProblems(item, sddl, userSid) {
  if (!SID_RE.test(userSid ?? '') || item === null || typeof item !== 'object' || !Array.isArray(item.aces)) return ['WORKDIR_ACL_UNREADABLE']
  const allowed = [userSid, ...WORK_WRITERS]; const p = []
  if (item.reparse === true) p.push('WORKDIR_REPARSE_POINT')
  if (!allowed.includes(item.owner)) p.push('WORKDIR_OWNER_NOT_ACCOUNT_SYSTEM_OR_ADMINISTRATORS')
  if (typeof sddl !== 'string' || !/D:P/.test(sddl)) p.push('WORKDIR_DACL_NOT_PROTECTED')
  for (const a of item.aces) {
    if (a === null || typeof a !== 'object' || typeof a.sid !== 'string' || typeof a.allow !== 'boolean' || !Number.isFinite(Number(a.rights))) { p.push('WORKDIR_ACE_MALFORMED'); continue }
    if (a.allow === true && a.inherit_only !== true && (Number(a.rights) & WRITE_RIGHTS) !== 0 && !allowed.includes(a.sid)) p.push(`WORKDIR_WRITE_FOR_OTHERS:${a.sid}`)
  }
  return p
}
/** Pure. The exact owner-run commands that make `dir` acceptable: inheritance removed, full control only for this account, SYSTEM and Administrators (the peer's read grant comes later and is printed separately). */
export function workDirCommands(dir, ownerSid) {
  return [`icacls "${dir}" /inheritance:r`, `icacls "${dir}" /grant:r "*${ownerSid}:(OI)(CI)F" "*S-1-5-18:(OI)(CI)F" "*S-1-5-32-544:(OI)(CI)F"`]
}
/** Pure. Copies re-hashed: [{path, expected, actual}]; every actual must equal its expected digest. */
export function peerCopyProblems(copies) {
  if (!Array.isArray(copies) || copies.length === 0) return ['PEER_COPIES_NONE']
  return copies.flatMap((c) => (typeof c?.expected === 'string' && HEX64.test(c.expected) && c.actual === c.expected ? [] : [`PEER_COPY_CHANGED:${path.win32.basename(String(c?.path))}`]))
}
/** Impure: the SDDL of a directory (read only; null when unreadable). */
function dirSddl(dir) {
  const root = process.env.SystemRoot; if (!root || !path.win32.isAbsolute(dir) || dir.includes('\0') || dir.includes("'")) return null
  const psHome = path.join(root, 'System32', 'WindowsPowerShell', 'v1.0')
  const r = spawnSync(path.join(psHome, 'powershell.exe'), ['-NoProfile', '-NonInteractive', '-Command', '(Get-Acl -LiteralPath $env:DH3_ACCEPT_DIR).Sddl'], { encoding: 'utf8', windowsHide: true, shell: false, timeout: 30_000, env: { SystemRoot: root, PSModulePath: path.join(psHome, 'Modules'), DH3_ACCEPT_DIR: dir } })
  return r.status === 0 ? (r.stdout ?? '').trim() || null : null
}
const otherSid = (sid) => { const p = sid.split('-'); p[p.length - 1] = p[p.length - 1] === '9999' ? '9998' : '9999'; return p.join('-') }
const refusalLine = (code) => `{"error":"${code}"}\n` // connect and an unknown mode: one JSON text line
export const refusalFrame = (code) => frameBuf('X', 0, Buffer.from(`{"error":"${code}"}`)).toString('latin1') // serve: an X frame (conn 0), the stream its driver reads
const refusalOut = (mode, code) => (mode === 'frame' ? refusalFrame(code) : refusalLine(code))

/** The EXACT argument-refusal cases of Phase A, in run order: [id, expected code, stdout mode]. The evaluator judges the observation against THIS table, never against what the observation says about itself. */
export const ARG_CASES = Object.freeze([['no_args', 'NATIVE.BAD_ARGUMENTS', 'line'], ['unknown_verb', 'NATIVE.BAD_ARGUMENTS', 'line'], ['connect_extra_argument', 'NATIVE.BAD_ARGUMENTS', 'line'],
  ['connect_name_other_prefix', 'PIPE.NAME_INVALID', 'line'], ['connect_name_uppercase', 'PIPE.NAME_INVALID', 'line'], ['connect_name_too_short', 'PIPE.NAME_INVALID', 'line'], ['connect_sid_not_domain_sid', 'PIPE.SID_INVALID', 'line'],
  ['connect_timeout_below_min', 'NATIVE.BAD_ARGUMENTS', 'line'], ['connect_timeout_above_max', 'NATIVE.BAD_ARGUMENTS', 'line'], ['connect_timeout_leading_zero', 'NATIVE.BAD_ARGUMENTS', 'line'],
  ['serve_name_invalid', 'PIPE.NAME_INVALID', 'frame'], ['serve_sid_invalid', 'PIPE.SID_INVALID', 'frame'], ['serve_max_instances_zero', 'NATIVE.BAD_ARGUMENTS', 'frame'], ['serve_max_instances_17', 'NATIVE.BAD_ARGUMENTS', 'frame'],
  ['serve_missing_arguments', 'NATIVE.BAD_ARGUMENTS', 'frame']].map((c) => Object.freeze(c)))

// ------------------------------------------------------------------ PHASE A (observations, then a pure evaluation)
async function observePhaseA(exe, ctx, started) {
  const o = { own_sid: ctx.own, fake_sid: otherSid(ctx.own), pipes: {}, stderr_total: 0 }
  const P = (tag) => (o.pipes[tag] = pipeOf(ctx.session, tag)); const own = ctx.own; const fake = o.fake_sid
  const conn = (p, expect, ms) => ['connect', '--pipe', p, '--expect-sid', expect, '--timeout-ms', String(ms)]
  const serveArgs = (p, sid, n) => ['serve', '--pipe', p, '--allow-sid', sid, '--max-instances', n]
  const pa = P('args'); const argv = { no_args: [], unknown_verb: ['frobnicate'], connect_extra_argument: [...conn(pa, own, 1000), 'x'],
    connect_name_other_prefix: conn('\\\\.\\pipe\\other', own, 1000), connect_name_uppercase: conn('\\\\.\\pipe\\patelrep-dh3-ABC', own, 1000), connect_name_too_short: conn('\\\\.\\pipe\\patelrep-dh3-ab', own, 1000),
    connect_sid_not_domain_sid: conn(pa, 'S-1-5-18', 1000), connect_timeout_below_min: conn(pa, own, 99), connect_timeout_above_max: conn(pa, own, 120001), connect_timeout_leading_zero: conn(pa, own, '0100'),
    serve_name_invalid: serveArgs('\\\\.\\pipe\\x', fake, '1'), serve_sid_invalid: serveArgs(pa, 'S-1-5-18', '1'), serve_max_instances_zero: serveArgs(pa, fake, '0'), serve_max_instances_17: serveArgs(pa, fake, '17'),
    serve_missing_arguments: ['serve', '--pipe', pa] }
  o.args = []; for (const [id, expected, mode] of ARG_CASES) o.args.push({ id, expected, mode, ...(await runToExit(exe, argv[id], 10_000, started)) })
  o.unreachable = await runToExit(exe, conn(P('absent'), fake, 100), 10_000, started)
  o.in_client_account = await runToExit(exe, serveArgs(P('self'), own, '1'), 10_000, started)

  const p1 = P('main'); const s1 = await serveOn(exe, p1, fake, 4, started)
  o.listening = s1.listening ? { ...s1.listening, serve_pid: s1.child.pid } : null
  const sd = await serveOn(exe, P('sddl'), fake, 2, started); o.pipe_sddl = sd.listening ? pipeSddl(o.pipes.sddl) : null; sd.child.kill() // reading the descriptor opens the pipe: a SEPARATE helper keeps the main pipe's audit sequence exact
  o.squat_helper = await runToExit(exe, serveArgs(p1, fake, '4'), 10_000, started)
  const p4 = P('node'); const holder = net.createServer(); await new Promise((r, j) => { holder.once('error', j); holder.listen(p4, r) }).catch(() => {})
  o.squat_node = await runToExit(exe, serveArgs(p4, fake, '4'), 10_000, started); holder.close()
  const raws = []; const raw = (onConnect, p = p1) => { const s = net.connect(p); s.on('error', () => {}); s.on('connect', () => onConnect?.(s)); raws.push(s); return s }
  // a raw client of this account with the right hello: the server measures its token and must refuse it without one byte
  const hello = async (p, h, n) => { const r = { connected: false, bytes: 0, closed: false }; const s = raw((x) => { r.connected = true; x.write(Buffer.from([0x01])) }, p); s.on('data', (d) => { r.bytes += d.length }); s.on('close', () => { r.closed = true }); await until(() => r.closed && audits(h).length >= n, 10_000); return r }
  o.own_server_sid = { ...(await runToExit(exe, conn(p1, own, 3000), 10_000, started)), audits_after: audits(s1).length }
  o.not_allowed = await hello(p1, s1, 1)
  o.wrong_server_sid = await runToExit(exe, conn(p1, fake, 3000), 10_000, started); await until(() => audits(s1).length >= 2, 3000)
  let t0 = Date.now(); raw(); await until(() => audits(s1).length >= 3, 12_000); o.silent = { elapsed_ms: Date.now() - t0 }
  t0 = Date.now(); raw((s) => s.write(Buffer.from([0x02]))); await until(() => audits(s1).length >= 4, 12_000); o.bad_hello = { elapsed_ms: Date.now() - t0 }
  send(s1, 'D', 99, Buffer.from('x')); send(s1, 'K', 77); send(s1, 'E', 5)
  await hello(p1, s1, 5)
  o.audits = audits(s1); o.alive_after_unknown_frames = s1.exit === null
  o.other_frames = s1.frames.filter((f) => f.type !== 'L' && f.type !== 'A').length; o.frames_bad = s1.bad
  try { s1.child.stdin.end() } catch { /* gone */ } await Promise.race([s1.done, sleep(5000)]); o.stdin_end = { exit: s1.exit?.code ?? null }
  o.after_exit = await runToExit(exe, conn(p1, fake, 100), 10_000, started)

  const p2 = P('cap'); const s2 = await serveOn(exe, p2, fake, 1, started)
  const holdCap = net.connect(p2); holdCap.on('error', () => {}); await sleep(300)
  o.cap_full = await runToExit(exe, conn(p2, fake, 300), 10_000, started)
  await until(() => audits(s2).length >= 1, 12_000); holdCap.destroy()
  const again = await hello(p2, s2, 2); o.cap_reuse = { ...again, audits: audits(s2) }
  s2.child.kill(); for (const s of raws) s.destroy()

  const s3 = await serveOn(exe, P('fatal'), fake, 1, started); s3.child.stdin.write(frameBuf('D', 1, Buffer.alloc(0), MAX_PAYLOAD + 1))
  await Promise.race([s3.done, sleep(5000)]); const x = s3.frames.find((f) => f.type === 'X'); o.oversize = { x_error: x ? safeJson(x.payload)?.error ?? null : null, exit: s3.exit?.code ?? null }
  o.stderr_total = [...o.args, o.unreachable, o.in_client_account, o.squat_helper, o.squat_node, o.own_server_sid, o.wrong_server_sid, o.after_exit, o.cap_full].reduce((n, r) => n + r.stderr_bytes, 0) + [s1, s2, s3].reduce((n, h) => n + h.stderr, 0)
  return o
}

export function evaluatePhaseA(o, ctx) {
  const checks = []; const add = (id, ok, observed) => checks.push({ id, ok: ok === true, observed: observed ?? null })
  o = { ...o }; for (const k of ['unreachable', 'in_client_account', 'squat_helper', 'squat_node', 'own_server_sid', 'wrong_server_sid', 'after_exit', 'cap_full']) o[k] ??= {} // a missing observation fails its check, it never throws
  const L = o.listening?.json; const a = o.audits ?? []
  add('identity.account_sid_is_domain_sid', SID_RE.test(o.own_sid ?? ''), o.own_sid)
  add('dacl.protected_exact_and_owned_by_service_account', daclProblems(o.pipe_sddl, o.own_sid, o.fake_sid).length === 0, { sddl: o.pipe_sddl, problems: daclProblems(o.pipe_sddl, o.own_sid, o.fake_sid) })
  add('listening.report', o.listening?.frame_id === 0 && same(Object.keys(L ?? {}).sort(), ['event', 'helper_sha256', 'pipe', 'self_sid']) && L.event === 'listening' && L.helper_sha256 === ctx.sha && L.pipe === o.pipes?.main && L.self_sid === o.own_sid, L)
  const seen = Array.isArray(o.args) ? o.args : []
  add('args.case_set_is_exactly_the_expected_set', same(seen.map((r) => r?.id), ARG_CASES.map((c) => c[0])), seen.map((r) => r?.id)) // a dropped, renamed, duplicated, extra or reordered case fails here
  for (const [id, code, mode] of ARG_CASES) { const rs = seen.filter((r) => r?.id === id); const r = rs[0]; add(`args.${id}`, rs.length === 1 && !r.timed_out && r.exit === 2 && r.stdout === refusalOut(mode, code), r ? { exit: r.exit, mode, stdout: r.stdout, observations: rs.length } : { observations: 0 }) }
  add('connect.pipe_absent_is_unreachable', !o.unreachable.timed_out && o.unreachable.exit === 2 && o.unreachable.stdout === refusalLine('PIPE.UNREACHABLE'), o.unreachable)
  add('serve.refused_in_client_account', o.in_client_account.exit === 2 && o.in_client_account.stdout === refusalFrame('PIPE.SERVICE_IN_CLIENT_ACCOUNT'), o.in_client_account)
  add('name.held_by_second_helper_is_refused', o.squat_helper.exit === 2 && o.squat_helper.stdout === refusalFrame('PIPE.NAME_SQUATTED_OR_INVALID'), o.squat_helper)
  add('name.held_by_node_listener_is_refused', o.squat_node.exit === 2 && o.squat_node.stdout === refusalFrame('PIPE.NAME_SQUATTED_OR_INVALID'), o.squat_node)
  const n = o.not_allowed
  add('client.own_account_as_server_is_refused_before_opening', o.own_server_sid.exit === 2 && o.own_server_sid.stdout === refusalLine('PIPE.SERVICE_IN_CLIENT_ACCOUNT') && o.own_server_sid.audits_after === 0, o.own_server_sid)
  add('client.not_allowed_receives_no_byte', n?.connected === true && n.closed === true && n.bytes === 0, n)
  add('client.not_allowed_is_audited', a[0] === 'PIPE.CLIENT_NOT_ALLOWED', a[0])
  add('client.wrong_expected_server_sid_refuses', o.wrong_server_sid.exit === 2 && o.wrong_server_sid.stdout === refusalLine('PIPE.SERVER_NOT_EXPECTED_ACCOUNT'), o.wrong_server_sid)
  add('client.wrong_expected_server_sid_wrote_nothing', a[1] === 'PIPE.CLIENT_NO_HELLO', a[1])
  add('client.silent_is_cut_after_hello_deadline', a[2] === 'PIPE.CLIENT_NO_HELLO' && o.silent?.elapsed_ms >= HELLO_TIMEOUT_MS - 1000 && o.silent.elapsed_ms <= HELLO_TIMEOUT_MS + 4000, o.silent)
  add('client.wrong_hello_byte_is_refused', a[3] === 'PIPE.CLIENT_NO_HELLO' && o.bad_hello?.elapsed_ms < HELLO_TIMEOUT_MS - 1000, o.bad_hello)
  add('frames.unknown_connection_ids_are_ignored', o.alive_after_unknown_frames === true && a[4] === 'PIPE.CLIENT_NOT_ALLOWED' && a.length === 5, { alive: o.alive_after_unknown_frames, audits: a })
  add('frames.no_connection_was_ever_admitted', o.other_frames === 0 && o.frames_bad === false, { other_frames: o.other_frames, bad: o.frames_bad })
  add('serve.stdin_end_exits_3', o.stdin_end?.exit === 3, o.stdin_end)
  add('serve.pipe_is_gone_after_exit', o.after_exit.exit === 2 && o.after_exit.stdout === refusalLine('PIPE.UNREACHABLE'), o.after_exit)
  add('cap.full_instance_set_refuses', o.cap_full.exit === 2 && ['{"error":"PIPE.UNREACHABLE"}\n', '{"error":"PIPE.BUSY"}\n'].includes(o.cap_full.stdout), o.cap_full)
  add('cap.slot_is_reused_after_cut', o.cap_reuse?.connected === true && o.cap_reuse.closed === true && o.cap_reuse.bytes === 0 && o.cap_reuse.audits?.[0] === 'PIPE.CLIENT_NO_HELLO' && o.cap_reuse.audits?.[1] === 'PIPE.CLIENT_NOT_ALLOWED', o.cap_reuse)
  add('frames.oversized_downlink_is_fatal', o.oversize?.x_error === 'PIPE.DOWNLINK_FRAME_TOO_LARGE' && o.oversize.exit === 2, o.oversize)
  add('stderr.silent', o.stderr_total === 0, o.stderr_total)
  return { ok: checks.every((c) => c.ok), checks }
}

// ------------------------------------------------------------------ PHASE B, owner side
const total = (h, id) => h.data.get(id)?.bytes ?? 0
const opens = (h) => h.frames.filter((f) => f.type === 'O')
const closes = (h) => h.frames.filter((f) => f.type === 'C')
async function observePhaseB(exe, ctx, started, say) {
  const { own, peer, session } = ctx; const b = { pipes: {} }; const P = (t) => (b.pipes[t] = pipeOf(session, t)); const fake = otherSid(own)
  const sv = { dacl: await serveOn(exe, P('dacl'), fake, 1, started), xfer: await serveOn(exe, P('xfer'), peer, 4, started), limit: await serveOn(exe, P('limit'), peer, 2, started), slow: await serveOn(exe, P('slow'), peer, 2, started) }
  b.listening = Object.fromEntries(Object.entries(sv).map(([k, h]) => [k, h.listening?.json ?? null]))
  if (Object.values(sv).some((h) => !h.listening)) return b
  b.peer_copies = ctx.verifyCopies?.() ?? { ok: false, problems: ['PEER_COPIES_NO_VERIFIER'] } // re-hashed right before the owner is told to start the peer; a changed copy ends Phase B here
  if (b.peer_copies.ok !== true) return b
  say(ctx.instructions)
  const wait = ctx.waitS * 1000
  // xfer: admission, then 1 MiB each way
  b.xfer = { admitted: await until(() => opens(sv.xfer).length > 0, wait, 100), serve_pid: sv.xfer.child.pid }
  b.dacl = { frames_after_listening: sv.dacl.frames.length - 1 }
  if (b.xfer.admitted) {
    const x = sv.xfer; const id = opens(x)[0].id; const t0 = Date.now(); b.xfer.open = safeJson(opens(x)[0].payload)
    b.xfer.up_received = await until(() => total(x, id) >= XFER_UP, 60_000); const up = dataOf(x, id)
    b.xfer.up_ok = up.length >= XFER_UP && sha256(up.subarray(0, XFER_UP)) === sha256(pattern(0, XFER_UP)); b.xfer.up_ms = Date.now() - t0
    const down = pattern(1, XFER_DOWN); for (let o = 0; o < down.length; o += MAX_PAYLOAD) send(x, 'D', id, down.subarray(o, o + MAX_PAYLOAD))
    await until(() => dataOf(x, id).subarray(XFER_UP).includes(0x0a), 60_000); b.xfer.result = safeJson(dataOf(x, id).subarray(XFER_UP).toString('utf8').split('\n')[0]); b.xfer.down_expected_sha256 = sha256(down); b.xfer.total_ms = Date.now() - t0
    send(x, 'E', id); b.xfer.closed = await until(() => closes(x).length > 0, 10_000)
  }
  // limit: two connections hold, a third is refused, then a slot is reused
  const l = sv.limit; b.limit = { admitted_two: await until(() => opens(l).length >= 2, wait, 100) }
  if (b.limit.admitted_two) {
    await sleep(4000); b.limit.opens_while_full = opens(l).length; const first = opens(l)[0].id
    await until(() => dataOf(l, first).includes(0x0a), 15_000); b.limit.peer_report = safeJson(dataOf(l, first).toString('utf8').split('\n')[0])
    for (const f of opens(l)) send(l, 'E', f.id); await until(() => closes(l).length >= 2, 10_000)
    b.limit.reused = await until(() => opens(l).length >= 3, 30_000); if (b.limit.reused) { send(l, 'E', opens(l)[2].id); await until(() => closes(l).length >= 3, 10_000) }
  }
  // slow: a client that does not read must be cut (bounded queue 64 frames), never buffered without limit
  const s = sv.slow; b.slow = { admitted: await until(() => opens(s).length > 0, 90_000, 100) }
  if (b.slow.admitted) {
    const id = opens(s)[0].id; const chunk = Buffer.alloc(MAX_PAYLOAD, 0x61); let sent = 0
    while (sent < 600 && closes(s).length === 0) { for (let i = 0; i < 4; i++, sent++) send(s, 'D', id, chunk); await sleep(20) }
    b.slow.frames_sent_at_cut = sent; b.slow.cut = await until(() => closes(s).length > 0, 15_000); b.slow.helper_alive = s.exit === null
  }
  b.refusals = Object.fromEntries(Object.entries(sv).map(([k, h]) => [k, audits(h)])); b.bad = Object.values(sv).some((h) => h.bad)
  return b
}

export function evaluatePhaseB(b, ctx) {
  const checks = []; const add = (id, ok, observed) => checks.push({ id, ok: ok === true, observed: observed ?? null })
  const names = ['dacl', 'xfer', 'limit', 'slow']
  add('peer.copies_verified_before_the_peer_was_started', b.peer_copies?.ok === true && Array.isArray(b.peer_copies.problems) && b.peer_copies.problems.length === 0, b.peer_copies)
  add('listening.all_four_pipes', names.every((k) => b.listening?.[k]?.helper_sha256 === ctx.sha && b.listening[k].self_sid === ctx.own && b.listening[k].pipe === b.pipes?.[k]), b.listening)
  const r = b.xfer?.result
  add('dacl.account_not_in_dacl_cannot_open', b.dacl?.frames_after_listening === 0 && r?.dacl?.error === 'PIPE.SERVER_ACCESS_DENIED', { frames: b.dacl?.frames_after_listening, peer: r?.dacl })
  add('admission.allowed_sid_admitted', b.xfer?.admitted === true && b.xfer.open?.client_sid === ctx.peer && Number.isSafeInteger(b.xfer.open.client_pid) && b.xfer.open.client_pid > 0, b.xfer?.open)
  add('peer_to_owner.1mib_digest', b.xfer?.up_received === true && b.xfer.up_ok === true, { ms: b.xfer?.up_ms })
  add('owner_to_peer.1mib_digest', r?.down_sha256 === b.xfer?.down_expected_sha256 && r?.down_bytes === XFER_DOWN, { ms: b.xfer?.total_ms })
  add('peer.report_names_digest_pid_proof_and_owner_sid', same(Object.keys(r?.report ?? {}).sort(), ['event', 'helper_sha256', 'server_pid', 'server_proof', 'server_sid']) && r.report.helper_sha256 === ctx.sha && r.report.server_pid === b.xfer?.serve_pid
    && r.report.server_proof === 'pipe-owner-and-access-list' && r.report.server_sid === ctx.own, r?.report)
  add('end_frame_closes_connection', b.xfer?.closed === true, null)
  add('limit.third_connection_refused', b.limit?.admitted_two === true && b.limit.opens_while_full === 2 && ['PIPE.UNREACHABLE', 'PIPE.BUSY'].includes(b.limit.peer_report?.third?.code), b.limit)
  add('limit.slot_reused_after_close', b.limit?.reused === true, null)
  add('queue.nonreading_client_is_cut', b.slow?.admitted === true && b.slow.cut === true && b.slow.frames_sent_at_cut <= 160, b.slow)
  add('queue.helper_survives_the_cut', b.slow?.helper_alive === true, null)
  add('frames.well_formed_and_no_refusals_for_allowed_peer', b.bad === false && (b.refusals?.xfer?.length ?? 1) === 0 && (b.refusals?.limit?.length ?? 1) === 0 && (b.refusals?.slow?.length ?? 1) === 0, b.refusals)
  return { ok: checks.every((c) => c.ok), checks }
}

/** The owner-run ACL commands for the peer folder: a grant and its exact undo (removes only the ACEs this grant added for that SID). Printed, never run. */
export function peerAclCommands(dir, sid) {
  return { grant: `icacls "${dir}" /grant "*${sid}:(OI)(CI)RX"`, revoke: `icacls "${dir}" /remove:g "*${sid}"` }
}

// ------------------------------------------------------------------ main
async function main() {
  const p = parseArgs(process.argv.slice(2)); if (!p.ok) { console.error(`usage: see header (${p.code})`); return 2 }
  if (process.platform !== 'win32') { console.error('ACCEPT.WINDOWS_ONLY'); return 2 }
  if (existsSync(p.out)) { console.error('ACCEPT.OUT_EXISTS'); return 2 }
  if (!existsSync(p.helper) || sha256(readFileSync(p.helper)) !== p.sha) { console.error('ACCEPT.HELPER_SHA_MISMATCH'); return 2 }
  mkdirSync(p.work, { recursive: true }); if (readdirSync(p.work).length) { console.error('ACCEPT.WORK_NOT_EMPTY'); return 2 }
  const own = whoamiSid(); if (!own || !SID_RE.test(own)) { console.error('ACCEPT.ACCOUNT_SID_UNSUITABLE'); return 2 }
  if (p.peerSid === own) { console.error('ACCEPT.PEER_IS_OWNER'); return 2 }
  if (p.peerSid) { // Phase B runs files from the work directory as ANOTHER account: refuse unless only this account, SYSTEM and Administrators can change it
    const acl = collectAcl([p.work]); const problems = workDirProblems(acl?.items?.[0], dirSddl(p.work), acl?.user_sid)
    if (acl?.user_sid !== own) problems.push('WORKDIR_ACL_ACCOUNT_MISMATCH')
    if (problems.length) { console.error(`ACCEPT.WORK_DIR_NOT_PROTECTED ${problems.join(' ')}\nMake the (empty) work directory writable only by this account, SYSTEM and Administrators, then run again (owner-run commands):\n  ${workDirCommands(p.work, own).join('\n  ')}`); return 2 }
  }
  const session = randomBytes(4).toString('hex'); const ctx = { sha: p.sha, own, session }; const started = []; let revoke = null
  const out = { measured_at: new Date().toISOString(), node: process.version, helper_sha256: p.sha, session, phase_a: null, phase_b: 'NOT_RUN' }
  try {
    const obsA = await observePhaseA(p.helper, ctx, started); out.phase_a = { ...evaluatePhaseA(obsA, ctx), observed: obsA }
    if (p.peerSid) {
      const peerDir = path.join(p.work, 'peer'); mkdirSync(peerDir); const peerExe = path.join(peerDir, 'dh3-pipe-helper.exe'); const peerScript = path.join(peerDir, 'acceptance-pipe-peer-windows.mjs'); const peerSource = fileURLToPath(new URL('./acceptance-pipe-peer-windows.mjs', import.meta.url))
      const scriptSha = sha256(readFileSync(peerSource)); copyFileSync(p.helper, peerExe); copyFileSync(peerSource, peerScript)
      const verifyCopies = () => { const problems = peerCopyProblems([{ path: peerExe, expected: p.sha, actual: fileSha(peerExe) }, { path: peerScript, expected: scriptSha, actual: fileSha(peerScript) }]); return { ok: problems.length === 0, problems } }
      const cmd = `"${process.execPath}" "${peerScript}" --helper "${peerExe}" --sha ${p.sha} --session ${session} --owner-sid ${own}`
      const acl = peerAclCommands(peerDir, p.peerSid); revoke = acl.revoke
      const instructions = ['PHASE B: the peer account needs read and execute on the folder below (this tool changes no ACL; the work folder must be reachable by that account, so not under another profile):', `  ${peerDir}`,
        `  suggested, run by the owner:  ${acl.grant}`, `  when finished, undo it (printed again at the end):  ${acl.revoke}`, 'Run this in a normal prompt and type the peer account password into the runas prompt yourself (this tool never sees it):',
        `  runas /user:<MACHINE\\peer-account> "${cmd.replaceAll('"', '\\"')}"`, `  (peer account name for the SID:  powershell -NoProfile -Command "([Security.Principal.SecurityIdentifier]'${p.peerSid}').Translate([Security.Principal.NTAccount]).Value")`,
        `Waiting up to ${p.waitS} s for the peer to connect.`].join('\n')
      const b = await observePhaseB(p.helper, { ...ctx, peer: p.peerSid, waitS: p.waitS, instructions, verifyCopies }, started, (t) => console.log(t))
      out.phase_b = { ...evaluatePhaseB(b, { ...ctx, peer: p.peerSid }), observed: b }
    }
  } finally {
    await sleep(300); for (const c of started) if (c.exitCode === null && c.signalCode === null) { try { c.kill() } catch { /* gone */ } }
    if (revoke) console.log(`CLEANUP: remove the peer account's access to the work folder again (run by the owner):\n  ${revoke}`)
  }
  const failed = [...(out.phase_a?.checks ?? []), ...(out.phase_b?.checks ?? [])].filter((c) => !c.ok).map((c) => c.id)
  out.verdict = { phase_a: out.phase_a?.ok ? 'PASS' : 'FAIL', phase_b: out.phase_b === 'NOT_RUN' ? 'NOT_RUN' : out.phase_b.ok ? 'PASS' : 'FAIL', failed }
  console.log(JSON.stringify(out.verdict))
  try { writeFileSync(p.out, `${JSON.stringify(out, null, 2)}\n`, { flag: 'wx' }) } catch { console.error('ACCEPT.OUT_NOT_WRITTEN (exclusive create failed; nothing was overwritten)'); return 2 } // never overwrites, never follows a file somebody created meanwhile
  return failed.length === 0 && out.phase_a?.ok ? 0 : 1
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exitCode = await main()
