// V3 native helpers (stage 2, Part B) — HERMETIC checks of the pure parts of native/acceptance-pipe-windows.mjs: strict argument parsing, the frame codec, the DACL evaluator and the result evaluators for
// Phase A and Phase B. The acceptance itself runs the compiled Windows binary and is a local owner/reviewer ceremony, never a CI suite; nothing of that part starts a process or opens a pipe. The last test runs the three roles of
// tests/support/acceptance-pipe-accounts-windows.mjs over the pipe STUB (this Node executable).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { ARG_CASES, HEADER, MAX_PAYLOAD, XFER_DOWN, XFER_UP, daclProblems, evaluatePhaseA, evaluatePhaseB, frameBuf, parseArgs, parseFrames, pattern, peerAclCommands, peerCopyProblems, refusalFrame, workDirCommands, workDirProblems } from '../native/acceptance-pipe-windows.mjs'
import { parsePeerArgs } from '../native/acceptance-pipe-peer-windows.mjs'
import * as accounts3 from './support/acceptance-pipe-accounts-windows.mjs'
import { accountEndpoint } from '../transports/ipc-client.mjs'
import { kernelPipeStub } from './support/pipe-stub.mjs'

const SHA = 'a'.repeat(64); const OWN = 'S-1-5-21-1-2-3-1001'; const FAKE = 'S-1-5-21-1-2-3-9999'; const PEER = 'S-1-5-21-1-2-3-1002'
const OWNER = ['--helper', 'C:\\x\\h.exe', '--sha', SHA, '--work', 'C:\\x\\w', '--out', 'C:\\x\\o.json']
const line = (c) => `{"error":"${c}"}\n`

test('pipe acceptance: arguments are strict (pairs, known flags, absolute paths, exact digests and SIDs, no duplicates, bounded wait)', () => {
  const ok = parseArgs(OWNER); assert.equal(ok.ok, true); assert.equal(ok.peerSid, null); assert.equal(ok.waitS, 300)
  assert.equal(parseArgs([...OWNER, '--peer-sid', PEER, '--wait-s', '60']).waitS, 60)
  const bad = (a, code) => assert.deepEqual(parseArgs(a), { ok: false, code })
  bad([...OWNER, '--x'], 'ARGS.PAIRS_REQUIRED'); bad([...OWNER, '--bogus', '1'], 'ARGS.UNKNOWN_FLAG'); bad([...OWNER, '--helper', 'C:\\y.exe'], 'ARGS.DUPLICATE_FLAG')
  bad(['--helper', '--sha'], 'ARGS.VALUE_MISSING'); bad(OWNER.map((v) => (v === 'C:\\x\\h.exe' ? 'h.exe' : v)), 'ARGS.HELPER_INVALID'); bad(OWNER.map((v) => (v === SHA ? 'A'.repeat(64) : v)), 'ARGS.SHA_INVALID')
  bad(OWNER.map((v) => (v === 'C:\\x\\w' ? 'C:\\x\\..\\w' : v)), 'ARGS.WORK_INVALID'); bad(OWNER.map((v) => (v === 'C:\\x\\o.json' ? 'C:\\x\\o.txt' : v)), 'ARGS.OUT_INVALID')
  bad([...OWNER, '--peer-sid', 'S-1-5-18'], 'ARGS.PEER_SID_INVALID'); bad([...OWNER, '--peer-sid', PEER, '--wait-s', '5'], 'ARGS.WAIT_INVALID'); bad([...OWNER, '--wait-s', '60'], 'ARGS.WAIT_NEEDS_PEER_SID')
  bad([...OWNER, '--role', 'peer'], 'ARGS.UNKNOWN_FLAG'); bad([...OWNER, '--session', '0123abcd'], 'ARGS.UNKNOWN_FLAG')
  // the peer side has its own file and its own strict parser
  const peer = ['--helper', 'C:\\x\\h.exe', '--sha', SHA, '--session', '0123abcd', '--owner-sid', OWN]; const pbad = (a, code) => assert.deepEqual(parsePeerArgs(a), { ok: false, code })
  assert.deepEqual(parsePeerArgs(peer), { ok: true, helper: 'C:\\x\\h.exe', sha: SHA, session: '0123abcd', ownerSid: OWN }); pbad([...peer, '--work', 'C:\\w'], 'ARGS.UNKNOWN_FLAG'); pbad(['--role', 'peer', ...peer], 'ARGS.UNKNOWN_FLAG'); pbad([...peer, '--sha', SHA], 'ARGS.DUPLICATE_FLAG')
  pbad(peer.map((v) => (v === '0123abcd' ? 'xyz' : v)), 'ARGS.SESSION_INVALID'); pbad(peer.map((v) => (v === OWN ? 'S-1-1-0' : v)), 'ARGS.OWNER_SID_INVALID'); pbad(peer.map((v) => (v === 'C:\\x\\h.exe' ? 'h.exe' : v)), 'ARGS.HELPER_INVALID'); pbad(peer.slice(1), 'ARGS.PAIRS_REQUIRED')
})

test('pipe acceptance: the frame codec round-trips, refuses an oversized length and does not mistake a startup refusal line for a frame', () => {
  const a = frameBuf('D', 7, Buffer.from('hello')); const b = frameBuf('C', 7)
  const r = parseFrames(Buffer.concat([a, b, a.subarray(0, 10)])); assert.equal(r.bad, false); assert.deepEqual(r.frames.map((f) => [f.type, f.id, f.payload.toString()]), [['D', 7, 'hello'], ['C', 7, '']]); assert.equal(r.rest.length, 10)
  assert.equal(parseFrames(frameBuf('D', 1, Buffer.alloc(0), MAX_PAYLOAD + 1)).bad, true); assert.equal(parseFrames(frameBuf('Z', 1)).bad, true)
  assert.equal(frameBuf('D', 1).length, HEADER)
  // a serve-mode startup refusal is ONE X frame on conn 0 (the shape Fatal writes), which the production driver's `starting` state maps to the code itself (v3h-pipe-peer-authentication: the `fatal` stub)
  const x = parseFrames(Buffer.from(refusalFrame('PIPE.NAME_SQUATTED_OR_INVALID'), 'latin1')); assert.equal(x.bad, false); assert.equal(x.rest.length, 0)
  assert.deepEqual(x.frames.map((f) => [f.type, f.id, f.payload.toString()]), [['X', 0, '{"error":"PIPE.NAME_SQUATTED_OR_INVALID"}']])
  // the former behaviour, a JSON text line, read as a frame header is oversized: the driver would have reported PIPE.MUX_FRAME_TOO_LARGE instead of the code
  assert.equal(parseFrames(Buffer.from(line('PIPE.NAME_SQUATTED_OR_INVALID'))).bad, true)
})

test('pipe acceptance: the native source reports serve refusals as an X frame and connect or unknown-mode refusals as the JSON line', () => {
  const cs = readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '../native/dh3-pipe-helper.cs'), 'utf8').replace(/\/\/.*$/gm, '')
  assert.ok(cs.includes('catch (Refusal r) { Refuse(args, r.Code); return 2; }') && cs.includes('catch (Exception) { Refuse(args, "NATIVE.HELPER_INTERNAL"); return 2; }'), 'both Main catch blocks go through Refuse')
  const refuse = /static void Refuse\(string\[\] args, string code\)\s*\{([\s\S]*?)\n    \}/.exec(cs)?.[1] ?? ''
  assert.ok(/if \(args\.Length > 0 && args\[0\] == "serve"\) Frame\('X', 0, Encoding\.ASCII\.GetBytes\(json\)\); else Line\(json\);/.test(refuse), 'Refuse writes an X frame for serve and the line otherwise')
  assert.ok(!/catch \(Refusal[^)]*\) \{ Line\(/.test(cs) && !/Main[\s\S]{0,900}catch \(Exception\) \{ Line\(/.test(cs), 'no Main catch block writes the line directly')
  assert.ok(cs.includes('static void Fatal(string code) { Frame(\'X\', 0,'), 'the fatal path uses the same X frame shape')
})

test('pipe acceptance: the printed ACL grant for the peer folder always comes with its exact undo, and the main flow prints that undo at the end', () => {
  const c = peerAclCommands('C:\\w\\peer', PEER)
  assert.equal(c.grant, `icacls "C:\\w\\peer" /grant "*${PEER}:(OI)(CI)RX"`); assert.equal(c.revoke, `icacls "C:\\w\\peer" /remove:g "*${PEER}"`)
  const src = readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '../native/acceptance-pipe-windows.mjs'), 'utf8').replace(/^\s*\/\/.*$/gm, '')
  assert.ok(/peerAclCommands\(peerDir, p\.peerSid\); revoke = acl\.revoke/.test(src) && /finally \{[\s\S]*if \(revoke\) console\.log\(`CLEANUP:/.test(src), 'the revoke is printed from the finally block, after Phase B ends or fails')
  assert.ok(/\$\{acl\.grant\}/.test(src) && /\$\{acl\.revoke\}/.test(src), 'both commands are in the Phase B instructions')
})

const SRC = () => readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '../native/acceptance-pipe-windows.mjs'), 'utf8').replace(/^\s*\/\/.*$/gm, '')
const WD = (aces = [], over = {}) => ({ path: 'C:\\w', reparse: false, owner: OWN, aces: [{ sid: OWN, allow: true, rights: 0x1f01ff, inherit_only: false }, { sid: 'S-1-5-18', allow: true, rights: 0x1f01ff, inherit_only: false }, { sid: 'S-1-5-32-544', allow: true, rights: 0x1f01ff, inherit_only: false }, ...aces], ...over })
test('pipe acceptance: Phase B refuses a work directory that anyone but this account, SYSTEM and Administrators can change', () => {
  const P = 'O:BAG:BAD:PAI(A;OICI;FA;;;SY)'
  assert.deepEqual(workDirProblems(WD(), P, OWN), []); assert.deepEqual(workDirProblems(WD([{ sid: PEER, allow: true, rights: 0x1200a9, inherit_only: false }]), P, OWN), [], 'read and execute for the peer is fine')
  assert.deepEqual(workDirProblems(WD([{ sid: 'S-1-5-11', allow: true, rights: 0x1301bf, inherit_only: false }]), P, OWN), ['WORKDIR_WRITE_FOR_OTHERS:S-1-5-11'], 'Modify for Authenticated Users (what a folder made under C:\\ inherits)')
  for (const rights of [0x2, 0x4, 0x40, 0x10000, 0x40000, 0x80000, 0x40000000, 0x10000000]) assert.equal(workDirProblems(WD([{ sid: PEER, allow: true, rights, inherit_only: false }]), P, OWN).length, 1, `right 0x${rights.toString(16)} counts as write`)
  assert.deepEqual(workDirProblems(WD([{ sid: 'S-1-5-11', allow: true, rights: 0x1301bf, inherit_only: true }]), P, OWN), [], 'an inherit-only ACE applies to children, which are checked as items of their own')
  assert.deepEqual(workDirProblems(WD([{ sid: 'S-1-5-11', allow: false, rights: 0x1301bf, inherit_only: false }]), P, OWN), [], 'a deny never widens access')
  assert.deepEqual(workDirProblems(WD(), 'O:BAG:BAD:AI(A;OICI;FA;;;SY)', OWN), ['WORKDIR_DACL_NOT_PROTECTED']); assert.deepEqual(workDirProblems(WD(), null, OWN), ['WORKDIR_DACL_NOT_PROTECTED'])
  assert.deepEqual(workDirProblems(WD([], { owner: PEER }), P, OWN), ['WORKDIR_OWNER_NOT_ACCOUNT_SYSTEM_OR_ADMINISTRATORS']); assert.deepEqual(workDirProblems(WD([], { reparse: true }), P, OWN), ['WORKDIR_REPARSE_POINT'])
  assert.deepEqual(workDirProblems(WD([{ sid: 'x' }]), P, OWN), ['WORKDIR_ACE_MALFORMED']); assert.deepEqual(workDirProblems(null, P, OWN), ['WORKDIR_ACL_UNREADABLE']); assert.deepEqual(workDirProblems(WD(), P, 'S-1-5-18'), ['WORKDIR_ACL_UNREADABLE'])
  const cmds = workDirCommands('D:\\acc', OWN); assert.deepEqual(cmds, ['icacls "D:\\acc" /inheritance:r', `icacls "D:\\acc" /grant:r "*${OWN}:(OI)(CI)F" "*S-1-5-18:(OI)(CI)F" "*S-1-5-32-544:(OI)(CI)F"`])
  const s = SRC(); assert.ok(/if \(p\.peerSid\) \{[\s\S]*workDirProblems\(acl\?\.items\?\.\[0\], dirSddl\(p\.work\), acl\?\.user_sid\)[\s\S]*if \(problems\.length\) \{ console\.error\(`ACCEPT\.WORK_DIR_NOT_PROTECTED[\s\S]*return 2/.test(s.slice(s.indexOf('async function main'), s.indexOf('const obsA'))), 'the work directory is checked and refused before Phase A runs anything')
  assert.ok(/^import \{ collectAcl \} from '\.\.\/authority\/trust-root\.mjs'$/m.test(s) && !/\bimport\(/.test(s) && !/testTrustRoot/.test(s), 'collectAcl is a static named import (never a dynamic import, never testTrustRoot)')
  const peerSrc = readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '../native/acceptance-pipe-peer-windows.mjs'), 'utf8').replace(/^\s*\/\/.*$/gm, '')
  const froms = [...peerSrc.matchAll(/^import .* from '([^']+)'$/gm)].map((m) => m[1]); assert.ok(froms.length >= 4 && froms.every((f) => f.startsWith('node:')), `the peer file imports node builtins only, so its copy runs outside the repository: ${froms}`)
  assert.ok(!/\bimport\(|require\(/.test(peerSrc), 'and has no dynamic import')
  assert.ok(/peerSource = fileURLToPath\(new URL\('\.\/acceptance-pipe-peer-windows\.mjs', import\.meta\.url\)\)/.test(s) && /copyFileSync\(peerSource, peerScript\)/.test(s) && /sha256\(readFileSync\(peerSource\)\)/.test(s), 'the owner copies and hashes the peer file, not itself')
})

test('pipe acceptance: the peer copies are re-hashed right before the owner is told to start the peer', () => {
  const H = 'a'.repeat(64); const ok = [{ path: 'C:\\w\\peer\\h.exe', expected: H, actual: H }, { path: 'C:\\w\\peer\\s.mjs', expected: 'b'.repeat(64), actual: 'b'.repeat(64) }]
  assert.deepEqual(peerCopyProblems(ok), []); assert.deepEqual(peerCopyProblems([ok[0], { ...ok[1], actual: 'c'.repeat(64) }]), ['PEER_COPY_CHANGED:s.mjs']); assert.deepEqual(peerCopyProblems([{ ...ok[0], actual: null }, ok[1]]), ['PEER_COPY_CHANGED:h.exe'])
  assert.deepEqual(peerCopyProblems([{ path: 'x', expected: 'short', actual: 'short' }]), ['PEER_COPY_CHANGED:x'], 'an expected value that is not a digest never matches'); assert.deepEqual(peerCopyProblems([]), ['PEER_COPIES_NONE']); assert.deepEqual(peerCopyProblems(undefined), ['PEER_COPIES_NONE'])
  const s = SRC(); const i = s.indexOf('ctx.verifyCopies?.()'); assert.ok(i > 0 && i < s.indexOf('say(ctx.instructions)'), 'the verification runs before the instructions are printed')
  assert.ok(/if \(b\.peer_copies\.ok !== true\) return b\n\s*say\(ctx\.instructions\)/.test(s), 'a changed copy ends Phase B before the owner is told anything')
  assert.ok(/peerCopyProblems\(\[\{ path: peerExe, expected: p\.sha, actual: fileSha\(peerExe\) \}, \{ path: peerScript, expected: scriptSha, actual: fileSha\(peerScript\) \}\]\)/.test(s), 'both the helper copy and the script copy are checked against digests taken before copying')
})

test('pipe acceptance: the result file is created exclusively and never overwrites', () => {
  const s = SRC(); assert.ok(/writeFileSync\(p\.out, `\$\{JSON\.stringify\(out, null, 2\)\}\\n`, \{ flag: 'wx' \}\)/.test(s), "the out file uses flag 'wx'")
  assert.equal((s.match(/writeFileSync\(p\.out/g) ?? []).length, 1, 'the out file is written in exactly one place')
})

test('pipe acceptance: transfer patterns are deterministic, seed-separated and prefix-stable', () => {
  assert.deepEqual(pattern(0, 100), pattern(0, 100)); assert.notDeepEqual(pattern(0, 100), pattern(1, 100)); assert.deepEqual(pattern(0, 70).subarray(0, 33), pattern(0, 33))
  assert.equal(pattern(0, XFER_UP).length, XFER_UP); assert.ok(XFER_UP > MAX_PAYLOAD && XFER_DOWN > MAX_PAYLOAD && XFER_UP !== XFER_DOWN)
})

const SDDL = `O:${OWN}G:${OWN}D:P(A;;FA;;;SY)(A;;0x12008b;;;${FAKE})(A;;FA;;;${OWN})`
test('pipe acceptance: the DACL evaluator demands a protected DACL with exactly SYSTEM, the service account and the allowed client (data access only)', () => {
  assert.deepEqual(daclProblems(SDDL, OWN, FAKE), []); assert.deepEqual(daclProblems(`O:${OWN}G:${OWN}D:P(A;;0x12008b;;;${FAKE})(A;;FA;;;${OWN})(A;;FA;;;SY)`, OWN, FAKE), [])
  assert.deepEqual(daclProblems(null, OWN, FAKE), ['SDDL_UNREADABLE']); assert.deepEqual(daclProblems('junk', OWN, FAKE), ['SDDL_UNPARSEABLE'])
  assert.deepEqual(daclProblems(SDDL.replace('D:P', 'D:'), OWN, FAKE), ['DACL_NOT_PROTECTED']); assert.deepEqual(daclProblems(SDDL.replace('0x12008b', '0x1201bf'), OWN, FAKE), ['ACES_NOT_EXACT'])
  assert.deepEqual(daclProblems(`${SDDL}(A;;FA;;;WD)`, OWN, FAKE), ['ACES_NOT_EXACT']); assert.deepEqual(daclProblems(`${SDDL}S:(AU;;FA;;;WD)`, OWN, FAKE), ['ACES_NOT_EXACT'])
  assert.deepEqual(daclProblems(SDDL.replace(`O:${OWN}`, 'O:BA'), OWN, FAKE), ['OWNER_NOT_SERVICE_ACCOUNT'])
})

/** a complete, passing observation set for Phase A (shape documented by observePhaseA) */
function goodA() {
  const argc = ARG_CASES.map(([id, expected, mode]) => ({ id, expected, mode, exit: 2, stdout: mode === 'frame' ? refusalFrame(expected) : line(expected), timed_out: false, stderr_bytes: 0 }))
  const refused = (c) => ({ exit: 2, stdout: line(c), timed_out: false, stderr_bytes: 0 }); const framed = (c) => ({ ...refused(c), stdout: refusalFrame(c) })
  return { own_sid: OWN, fake_sid: FAKE, pipes: { main: '\\\\.\\pipe\\patelrep-dh3-accept-0123abcd-main' }, stderr_total: 0, args: argc, pipe_sddl: SDDL,
    unreachable: refused('PIPE.UNREACHABLE'), in_client_account: framed('PIPE.SERVICE_IN_CLIENT_ACCOUNT'), squat_helper: framed('PIPE.NAME_SQUATTED_OR_INVALID'), squat_node: framed('PIPE.NAME_SQUATTED_OR_INVALID'),
    listening: { frame_id: 0, serve_pid: 4242, json: { event: 'listening', helper_sha256: SHA, pipe: '\\\\.\\pipe\\patelrep-dh3-accept-0123abcd-main', self_sid: OWN } },
    own_server_sid: { ...refused('PIPE.SERVICE_IN_CLIENT_ACCOUNT'), audits_after: 0 }, not_allowed: { connected: true, bytes: 0, closed: true }, wrong_server_sid: refused('PIPE.SERVER_NOT_EXPECTED_ACCOUNT'),
    silent: { elapsed_ms: 5040 }, bad_hello: { elapsed_ms: 40 }, alive_after_unknown_frames: true, other_frames: 0, frames_bad: false,
    audits: ['PIPE.CLIENT_NOT_ALLOWED', 'PIPE.CLIENT_NO_HELLO', 'PIPE.CLIENT_NO_HELLO', 'PIPE.CLIENT_NO_HELLO', 'PIPE.CLIENT_NOT_ALLOWED'], stdin_end: { exit: 3 }, after_exit: refused('PIPE.UNREACHABLE'),
    cap_full: refused('PIPE.UNREACHABLE'), cap_reuse: { connected: true, bytes: 0, closed: true, audits: ['PIPE.CLIENT_NO_HELLO', 'PIPE.CLIENT_NOT_ALLOWED'] }, oversize: { x_error: 'PIPE.DOWNLINK_FRAME_TOO_LARGE', exit: 2 } }
}
const failing = (r) => r.checks.filter((c) => !c.ok).map((c) => c.id)
const A_CTX = { sha: SHA }

test('pipe acceptance: Phase A passes only a complete good observation set and each defect fails its own check', () => {
  const good = evaluatePhaseA(goodA(), A_CTX); assert.deepEqual(failing(good), []); assert.equal(good.ok, true)
  const mut = (f) => { const o = goodA(); f(o); return failing(evaluatePhaseA(o, A_CTX)) }
  assert.deepEqual(mut((o) => { o.listening.json.helper_sha256 = 'b'.repeat(64) }), ['listening.report'])
  assert.deepEqual(mut((o) => { o.listening.json.self_sid = FAKE }), ['listening.report'])
  assert.deepEqual(mut((o) => { o.args[0].stdout = line('PIPE.SID_INVALID') }), ['args.no_args'])
  const idx = (id) => ARG_CASES.findIndex((c) => c[0] === id)
  assert.deepEqual(mut((o) => { o.args[idx('connect_sid_not_domain_sid')].exit = 0 }), ['args.connect_sid_not_domain_sid'])
  assert.deepEqual(mut((o) => { o.args[idx('serve_sid_invalid')].stdout = line('PIPE.SID_INVALID') }), ['args.serve_sid_invalid'], 'a serve refusal as a text line is a regression')
  assert.deepEqual(mut((o) => { o.args[0].stdout = refusalFrame('NATIVE.BAD_ARGUMENTS') }), ['args.no_args'], 'a connect or no-mode refusal stays a line')
  // the EXACT case set (L-4): the table, not the observation, decides what must have run
  const ALL = ARG_CASES.map((c) => c[0]); assert.equal(new Set(ALL).size, ALL.length); assert.ok(ALL.length >= 15)
  const SET = 'args.case_set_is_exactly_the_expected_set'
  assert.deepEqual(mut((o) => { o.args.splice(idx('unknown_verb'), 1) }), [SET, 'args.unknown_verb'], 'a missing case fails')
  assert.deepEqual(mut((o) => { o.args.push({ ...o.args[0], id: 'extra_case' }) }), [SET], 'an extra case fails')
  assert.deepEqual(mut((o) => { o.args.push({ ...o.args[0] }) }), [SET, 'args.no_args'], 'a duplicated case fails the set and its own check')
  assert.deepEqual(mut((o) => { o.args[idx('serve_name_invalid')].id = 'renamed' }), [SET, 'args.serve_name_invalid'], 'a renamed case fails')
  assert.deepEqual(mut((o) => { [o.args[0], o.args[1]] = [o.args[1], o.args[0]] }), [SET], 'a reordered run fails')
  assert.equal(mut((o) => { o.args = [] }).length, ALL.length + 1, 'no cases at all fails every case and the set')
  assert.equal(mut((o) => { o.args = undefined }).length, ALL.length + 1)
  assert.deepEqual(mut((o) => { o.args[idx('serve_sid_invalid')].expected = 'PIPE.NAME_INVALID'; o.args[idx('serve_sid_invalid')].stdout = refusalFrame('PIPE.NAME_INVALID') }), ['args.serve_sid_invalid'], 'the observation cannot redefine its own expectation')
  assert.deepEqual(failing(evaluatePhaseA({ ...goodA(), unreachable: undefined, cap_full: undefined, after_exit: undefined }, A_CTX)).sort(), ['cap.full_instance_set_refuses', 'connect.pipe_absent_is_unreachable', 'serve.pipe_is_gone_after_exit'], 'a missing observation fails its check without throwing')
  assert.deepEqual(evaluatePhaseA(goodA(), A_CTX).checks.map((c) => c.id), evaluatePhaseA({ ...goodA(), args: [] }, A_CTX).checks.map((c) => c.id), 'the list of checks never depends on what was observed')
  assert.deepEqual(mut((o) => { o.in_client_account.stdout = line('PIPE.SERVICE_IN_CLIENT_ACCOUNT') }), ['serve.refused_in_client_account'])
  assert.deepEqual(mut((o) => { o.squat_node = { ...o.squat_node, exit: 0, stdout: '' } }), ['name.held_by_node_listener_is_refused'])
  assert.deepEqual(mut((o) => { o.not_allowed.bytes = 1 }), ['client.not_allowed_receives_no_byte']); assert.deepEqual(mut((o) => { o.not_allowed.closed = false }), ['client.not_allowed_receives_no_byte'])
  const OWN_FIRST = ['client.own_account_as_server_is_refused_before_opening']
  assert.deepEqual(mut((o) => { o.own_server_sid.audits_after = 1 }), OWN_FIRST, 'the pipe was opened first'); assert.deepEqual(mut((o) => { o.own_server_sid.stdout = line('PIPE.SERVER_DACL_NOT_EXPECTED') }), OWN_FIRST)
  assert.deepEqual(mut((o) => { o.cap_reuse.bytes = 1 }), ['cap.slot_is_reused_after_cut']); assert.deepEqual(mut((o) => { o.cap_reuse.connected = false }), ['cap.slot_is_reused_after_cut'])
  assert.deepEqual(mut((o) => { o.not_allowed.connected = false }), ['client.not_allowed_receives_no_byte'], 'a client that never connected proves nothing')
  assert.deepEqual(mut((o) => { o.audits[0] = 'PIPE.CLIENT_NO_HELLO' }), ['client.not_allowed_is_audited'])
  assert.deepEqual(mut((o) => { o.audits[1] = 'PIPE.CLIENT_NOT_ALLOWED' }), ['client.wrong_expected_server_sid_wrote_nothing'])
  assert.deepEqual(mut((o) => { o.silent.elapsed_ms = 400 }), ['client.silent_is_cut_after_hello_deadline'])
  assert.deepEqual(mut((o) => { o.other_frames = 1 }), ['frames.no_connection_was_ever_admitted'])
  assert.deepEqual(mut((o) => { o.stdin_end.exit = 0 }), ['serve.stdin_end_exits_3'])
  assert.deepEqual(mut((o) => { o.cap_full.stdout = '' }), ['cap.full_instance_set_refuses'])
  assert.deepEqual(mut((o) => { o.oversize.x_error = null }), ['frames.oversized_downlink_is_fatal'])
  assert.deepEqual(mut((o) => { o.stderr_total = 3 }), ['stderr.silent'])
  assert.deepEqual(mut((o) => { o.pipe_sddl = null }), ['dacl.protected_exact_and_owned_by_service_account'])
  assert.deepEqual(mut((o) => { o.own_sid = 'S-1-5-18' }).includes('identity.account_sid_is_domain_sid'), true)
})

/** a complete, passing observation set for Phase B */
function goodB() {
  const tags = ['dacl', 'xfer', 'limit', 'slow']; const down = pattern(1, XFER_DOWN)
  return { pipes: Object.fromEntries(tags.map((t) => [t, `\\\\.\\pipe\\patelrep-dh3-accept-0123abcd-${t}`])), listening: Object.fromEntries(tags.map((t) => [t, { event: 'listening', helper_sha256: SHA, pipe: `\\\\.\\pipe\\patelrep-dh3-accept-0123abcd-${t}`, self_sid: OWN }])),
    peer_copies: { ok: true, problems: [] }, dacl: { frames_after_listening: 0 }, bad: false, refusals: { dacl: [], xfer: [], limit: [], slow: [] },
    xfer: { admitted: true, open: { client_sid: PEER, client_pid: 777 }, serve_pid: 1, up_received: true, up_ok: true, up_ms: 50, total_ms: 120, closed: true, down_expected_sha256: 'd'.repeat(64),
      result: { down_sha256: 'd'.repeat(64), down_bytes: down.length, report: { event: 'connected', helper_sha256: SHA, server_pid: 1, server_proof: 'pipe-owner-and-access-list', server_sid: OWN }, dacl: { error: 'PIPE.SERVER_ACCESS_DENIED' } } },
    limit: { admitted_two: true, opens_while_full: 2, peer_report: { third: { code: 'PIPE.UNREACHABLE' } }, reused: true }, slow: { admitted: true, cut: true, frames_sent_at_cut: 72, helper_alive: true } }
}
const B_CTX = { sha: SHA, own: OWN, peer: PEER }

test('pipe acceptance: Phase B passes only a complete good observation set and each defect fails its own check', () => {
  assert.deepEqual(failing(evaluatePhaseB(goodB(), B_CTX)), [])
  const mut = (f) => { const b = goodB(); f(b); return failing(evaluatePhaseB(b, B_CTX)) }
  assert.deepEqual(mut((b) => { b.peer_copies = { ok: false, problems: ['PEER_COPY_CHANGED:h.exe'] } }), ['peer.copies_verified_before_the_peer_was_started'])
  assert.deepEqual(mut((b) => { delete b.peer_copies }), ['peer.copies_verified_before_the_peer_was_started'])
  assert.deepEqual(mut((b) => { b.peer_copies = { ok: true, problems: ['x'] } }), ['peer.copies_verified_before_the_peer_was_started'])
  assert.deepEqual(mut((b) => { b.xfer.open.client_sid = OWN }), ['admission.allowed_sid_admitted'])
  assert.deepEqual(mut((b) => { b.xfer.admitted = false }), ['admission.allowed_sid_admitted'])
  assert.deepEqual(mut((b) => { b.xfer.up_ok = false }), ['peer_to_owner.1mib_digest'])
  assert.deepEqual(mut((b) => { b.xfer.result.down_sha256 = 'e'.repeat(64) }), ['owner_to_peer.1mib_digest'])
  for (const f of [(r) => { r.server_sid = PEER }, (r) => { r.server_pid = 2 }, (r) => { r.server_proof = 'process-token' }, (r) => { delete r.server_proof }, (r) => { r.extra = 1 }]) assert.deepEqual(mut((b) => f(b.xfer.result.report)), ['peer.report_names_digest_pid_proof_and_owner_sid'])
  assert.deepEqual(mut((b) => { b.xfer.result.dacl = { connected: true } }), ['dacl.account_not_in_dacl_cannot_open'])
  assert.deepEqual(mut((b) => { b.dacl.frames_after_listening = 1 }), ['dacl.account_not_in_dacl_cannot_open'])
  assert.deepEqual(mut((b) => { b.limit.opens_while_full = 3 }), ['limit.third_connection_refused'])
  assert.deepEqual(mut((b) => { b.limit.reused = false }), ['limit.slot_reused_after_close'])
  assert.deepEqual(mut((b) => { b.slow.cut = false }), ['queue.nonreading_client_is_cut'])
  assert.deepEqual(mut((b) => { b.slow.frames_sent_at_cut = 600 }), ['queue.nonreading_client_is_cut'])
  assert.deepEqual(mut((b) => { b.slow.helper_alive = false }), ['queue.helper_survives_the_cut'])
  assert.deepEqual(mut((b) => { b.refusals.xfer = ['PIPE.CLIENT_NOT_ALLOWED'] }), ['frames.well_formed_and_no_refusals_for_allowed_peer'])
  assert.deepEqual(mut((b) => { b.listening.slow.self_sid = PEER }), ['listening.all_four_pipes'])
  assert.deepEqual(failing(evaluatePhaseB({ pipes: {}, listening: {} }, B_CTX)).includes('listening.all_four_pipes'), true) // a Phase B that never got going passes nothing
})

// ------------------------------------------------------------------ acceptance-pipe-accounts-windows.mjs: three accounts. The course of the roles runs over a SIMULATED kernel (state files stand for pipes); no account and no real helper is involved.
const ACC3 = { server: 'S-1-5-21-7-7-7-3001', client: 'S-1-5-21-7-7-7-3002', stranger: 'S-1-5-21-7-7-7-3003' }
const DENY = (code) => `{"error":"${code}"}\n`
function simulated(dir) {
  const session = randomBytes(4).toString('hex'); const st = (ep) => path.join(dir, ep.replace(/[^a-z0-9-]/gi, '_'))
  const base = kernelPipeStub(dir, { sids: Object.fromEntries(['ctl', 'raw', 'name', 'acc'].map((h) => [`pt-${session}-${h}`, ACC3.server])), controllerSid: ACC3.client })
  // the stub plus: a name somebody else holds (.held = the refusal the real helper gives, empty = accepted), a live name (.live), and an answer that is written out before the stub ends
  const src = readFileSync(base.path, 'utf8').replace("const a = process.argv.slice(2);", () => `const a = process.argv.slice(2); const st = require('path').join(${JSON.stringify(dir)}, a[2].replace(/[^a-z0-9-]/gi, '_'));
if (fs.existsSync(st + '.held')) { const code = fs.readFileSync(st + '.held', 'utf8')
  if (a[0] === 'serve') { const p = Buffer.from('{"error":"PIPE.NAME_SQUATTED_OR_INVALID"}'); const h = Buffer.alloc(9); h.write('X', 0, 'latin1'); h.writeUInt32BE(p.length, 5); fs.writeSync(1, Buffer.concat([h, p])); process.exit(2) }
  fs.writeFileSync(st + '.seen', code ? '0' : '1'); if (code) { fs.writeSync(1, JSON.stringify({ error: code }) + '\\n'); process.exit(2) }
  fs.writeSync(1, JSON.stringify({ event: 'connected', helper_sha256: self, server_pid: 1, server_proof: 'pipe-owner-and-access-list', server_sid: a[4] }) + '\\n'); setTimeout(() => process.exit(0), 5000); return }
if (a[0] === 'serve') { fs.writeFileSync(st + '.live', ''); process.on('exit', () => fs.unlinkSync(st + '.live')) }`).replace("sock.on('close', () => process.exit(0))", "sock.on('close', () => process.stdout.write('', () => process.exit(0)))")
    .replace("sock.once('data', (d) => {", "let said = false; sock.once('close', () => { if (!said) frame('A', id, J({ refused: 'PIPE.CLIENT_NO_HELLO' })) }); sock.once('data', (d) => { said = true") // a client that leaves without a hello
  const helper = { path: path.join(dir, 'helper.cjs'), sha256: createHash('sha256').update(src).digest('hex') }; writeFileSync(helper.path, src)
  for (const r of ['server', 'client', 'stranger']) mkdirSync(path.join(dir, r))
  const C = { session, dir, accounts: ACC3, helper, old_helper: { path: path.join(dir, 'old.exe'), sha256: 'f'.repeat(64) } }; writeFileSync(path.join(dir, 'config.json'), JSON.stringify(C))
  const objects = () => { const ids = {}; const make = (q) => { const s = st(q.name); const own = /^O:([^D]+)D:/.exec(q.sddl)[1]; writeFileSync(`${s}.held`, own !== ACC3.server ? 'PIPE.SERVER_NOT_EXPECTED_ACCOUNT' : q.sddl === accounts3.genuineSddl(ACC3.server, ACC3.client) ? '' : 'PIPE.SERVER_DACL_NOT_EXPECTED'); ids[q.id] = s; return { error: 0, sddl: q.sddl } }
    return { close: () => {}, ask: async (q) => {
      if (q.op === 'make') return make(q)
      if (q.op === 'tries') return { made: 0, errors: { [q.name.endsWith('-f') ? 1307 : 5]: q.count } }
      if (q.op === 'until') { let tries = 0; while (existsSync(`${st(q.name)}.live`)) { tries += 1; await new Promise((r) => setTimeout(r, 10)) } return { ...make(q), tries, errors: { 5: tries } } }
      if (q.op === 'bytes') return { connected: existsSync(`${ids[q.id]}.seen`), bytes: Number(readFileSync(`${ids[q.id]}.seen`, 'utf8')), ended: true }
      unlinkSync(`${ids[q.id]}.held`); unlinkSync(`${ids[q.id]}.seen`); return { dropped: true } } } }
  const W = (role) => ({ objects, launcher: process.execPath, endpointFor: (h) => accountEndpoint(h, { baseDir: dir }), helper: async (p, args) => { if (p !== C.old_helper) return { exit: 2, stdout: DENY('PIPE.SERVER_ACCESS_DENIED') }
      await new Promise((r) => { const s = net.connect(args[2]); s.once('connect', () => s.destroy()); s.once('close', r) }); return { exit: 2, stdout: DENY('PIPE.SERVER_NOT_QUERYABLE') } }, // the old helper opened the pipe, then gave up

    facts: () => ({ sid: ACC3[role], logon: `S-1-5-5-0-${Object.keys(ACC3).indexOf(role) + 10}`, groups: ['S-1-1-0', 'S-1-5-32-545', role === 'client' ? 'S-1-5-4' : 'S-1-5-3'], privileges: ['SeChangeNotifyPrivilege'] }) })
  return { C, W }
}
const HOST = () => ({ privileges: { SeImpersonatePrivilege: ['S-1-5-19', 'S-1-5-20', 'S-1-5-32-544', 'S-1-5-6'], SeRestorePrivilege: ['S-1-5-32-544', 'S-1-5-32-551'], SeDebugPrivilege: ['S-1-5-32-544'], SeTakeOwnershipPrivilege: ['S-1-5-32-544'], SeAssignPrimaryTokenPrivilege: ['S-1-5-19', 'S-1-5-20'] },
  accounts: accounts3.REAL_ACCOUNTS.map((name, i) => ({ name, sid: `S-1-5-21-7-7-7-${1010 + i}`, policy_sid: `S-1-5-21-7-7-7-${1010 + i}`, user: true })), groups: { 'S-1-5-32-544': ['S-1-5-21-7-7-7-500'], 'S-1-5-32-545': accounts3.REAL_ACCOUNTS.map((_, i) => `S-1-5-21-7-7-7-${1010 + i}`), 'S-1-5-32-551': [] }, services: Array.from({ length: 30 }, (_, i) => ({ name: `svc${i}`, sid: 'S-1-5-18' })) })

test('pipe accounts: the three roles run to their end over a stub that applies NO Windows rule, and each broken observation fails its own check', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'v3z-acc3-'))
  try {
    const { C, W } = simulated(dir); await Promise.all(['server', 'stranger', 'client'].map((r) => accounts3.ROLES[r](C, W(r)).catch((e) => { accounts3.put(C, r, 'failed', { code: String(e?.code ?? e) }) })))
    writeFileSync(path.join(dir, 'host.json'), JSON.stringify(HOST())); const good = accounts3.collect(dir); const bad = (x) => accounts3.judge(x).checks.filter((c) => !c.ok).map((c) => c.id)
    assert.deepEqual(bad(good), []); assert.equal(accounts3.judge(good).ok, true)
    const mut = (f) => { const x = structuredClone(good); f(x); return bad(x) }; const R = (x) => x.client.result; const S = (x) => x.server.result; const NOBODY = { server_sid: ACC3.stranger, server_pid: 1, server_proof: 'pipe-owner-and-access-list' }
    for (const [id, f] of [
      ['signin.accounts', (x) => { x.server.facts.sid = ACC3.stranger }], ['signin.three_different_sign_ins', (x) => { x.client.facts.logon = x.server.facts.logon }], ['signin.server_and_stranger_are_tasks', (x) => { x.server.facts.groups = ['S-1-5-4'] }],
      ['signin.client_was_started_with_a_password', (x) => { x.client.facts.groups = ['S-1-5-3'] }], ['signin.none_is_service_or_administrator', (x) => { x.stranger.facts.groups.push('S-1-5-6') }], ['signin.none_is_service_or_administrator', (x) => { x.client.facts.groups.push('S-1-5-32-544') }],
      ...accounts3.FORBIDDEN_PRIVILEGES.map((p) => ['signin.no_forbidden_privilege', (x) => { x.server.facts.privileges.push(p) }]), ['signin.no_forbidden_privilege', (x) => { x.client.facts.privileges = [] }],
      ['control.old_helper_may_not_query_the_service', (x) => { R(x).old_helper.stdout = DENY('PIPE.UNREACHABLE') }], ['request.large_answer_from_the_proven_service', (x) => { R(x).request.server = NOBODY }], ['request.large_answer_from_the_proven_service', (x) => { R(x).request.body_sha256 = 'a'.repeat(64) }],
      ['request.only_the_two_requests_reached_the_handler', (x) => { S(x).ctl_calls = 3 }], ['request.answered_again_after_the_old_helper', (x) => { R(x).request_after.ok = false }], ['raw.several_frames_and_a_clean_end', (x) => { R(x).raw.code = 'PIPE.X' }], ['raw.several_frames_and_a_clean_end', (x) => { R(x).raw.sha256 = 'a'.repeat(64) }],
      ['raw.service_measured_the_client', (x) => { S(x).raw_received = 3 }], ['acceptance.complete_and_bound_to_the_service', (x) => { R(x).acceptance.service.measured_sid = ACC3.stranger }], ['acceptance.complete_and_bound_to_the_service', (x) => { R(x).acceptance.body_sha256 = null }], ['raw.several_frames_and_a_clean_end', (x) => { R(x).raw.bytes -= 1 }], ['raw.several_frames_and_a_clean_end', (x) => { R(x).raw.exit = null }], ['raw.service_measured_the_client', (x) => { S(x).raw_clients[0].client_sid = ACC3.stranger }],
      ['acceptance.complete_and_bound_to_the_service', (x) => { R(x).acceptance.calls[0].served_by = ACC3.stranger }], ['acceptance.complete_and_bound_to_the_service', (x) => { R(x).acceptance.service.measured_by = null }], ['acceptance.the_service_recorded_it', (x) => { S(x).evidence[0].outcome = 'unknown' }],
      ['wrong_account.refused', (x) => { R(x).wrong_account.authenticated = true }], ['wrong_account.request_is_never_sent', (x) => { R(x).wrong_account_request.code = 'TRANSPORT.TIMEOUT' }], ['service.refusals_are_exactly_the_clients_without_hello', (x) => { S(x).refusals.ctl.push('PIPE.CLIENT_NOT_ALLOWED') }],
      ['service.still_alive_at_the_end', (x) => { S(x).alive.ctl = false }], ...accounts3.LIST_CASES.map(([k]) => [`list.${k}`, (x) => { const a = R(x).lists.find((l) => l.id === k); a.authenticated = !a.authenticated }]),
      ...accounts3.LIST_CASES.map(([k]) => [`list.${k}`, (x) => { x.server['lists-got'].got.find((l) => l.id === k).bytes += 1 }]), ...accounts3.LIST_CASES.map(([k]) => [`list.${k}`, (x) => { const m = x.server['lists-made'].made.find((l) => l.id === k); m.sddl = `${m.sddl}(A;;FR;;;BU)` }]), ['squat.before_the_start_the_service_refuses', (x) => { x.stranger['took-1'].sddl = x.stranger['took-1'].sddl.replace(`O:${ACC3.stranger}`, `O:${ACC3.server}`) }], ['squat.in_a_restart_the_stranger_waits_for_the_name', (x) => { x.stranger['took-2'].errors = {} }],
      ['list.no_list', (x) => { x.server['lists-got'].got.find((l) => l.id === 'no_list').connected = false }],
      ['stranger.cannot_name_the_service_as_owner', (x) => { x.stranger.ready.forged_owner.made = 1 }], ['squat.before_the_start_the_service_refuses', (x) => { x.server['started-1'] = { ok: true, code: null } }], ['squat.before_the_start_the_client_refuses', (x) => { x.stranger['dropped-1'].bytes = 1 }],
      ['squat.afterwards_the_service_works', (x) => { x.server['started-2'].ok = false }], ['stranger.cannot_add_an_instance', (x) => { x.stranger.joined.instances = { made: 1, errors: { 5: 19 } } }], ['stranger.cannot_open_the_pipe', (x) => { x.stranger.joined.entered.exit = 0 }],
      ['stranger.the_service_answers_on', (x) => { S(x).name_calls = 1 }], ['squat.in_a_restart_the_stranger_waits_for_the_name', (x) => { x.stranger['took-2'].tries = 0 }], ['squat.in_a_restart_the_service_refuses', (x) => { x.server['started-3'].code = 'PIPE.HELPER_EXITED' }],
      ['squat.in_a_restart_the_client_refuses', (x) => { R(x).name_taken_in_restart.code = 'PIPE.UNREACHABLE' }], ['roles.none_failed', (x) => { x.stranger.failed = { code: 'X' } }],
      ['host.every_real_account_was_looked_at', (x) => { x.host.accounts.pop() }], ['host.every_real_account_was_looked_at', (x) => { x.host.accounts[0].policy_sid = ACC3.server }], ['host.every_real_account_was_looked_at', (x) => { x.host.accounts[5].user = false }], ['host.no_real_account_holds_a_forbidden_privilege', (x) => { x.host.privileges.SeTcbPrivilege = [x.host.accounts[3].sid] }],
      ['host.no_real_account_holds_a_forbidden_privilege', (x) => { x.host.privileges.SeImpersonatePrivilege.push('S-1-5-3') }], ['host.no_real_account_holds_a_forbidden_privilege', (x) => { x.host.privileges.SeDebugPrivilege.push('Henil') }], ['host.no_real_account_holds_a_forbidden_privilege', (x) => { x.host.groups['S-1-5-32-551'].push(x.host.accounts[2].sid) }],
      ['host.no_windows_service_runs_as_a_real_account', (x) => { x.host.services[4].sid = x.host.accounts[1].sid }], ['host.no_windows_service_runs_as_a_real_account', (x) => { x.host.services[4].sid = 'unknown' }], ['host.no_windows_service_runs_as_a_real_account', (x) => { x.host.services = [] }],
    ]) assert.deepEqual(mut(f), [id])
    assert.ok(mut((x) => { x.host.privileges = {} }).includes('host.user_rights_were_readable')); assert.ok(mut((x) => { x.host.groups['S-1-5-32-544'].push(x.host.accounts[0].sid) }).includes('host.no_real_account_is_an_administrator')); assert.ok(mut((x) => { x.host.groups = {} }).includes('host.groups_were_readable')); assert.ok(mut((x) => { x.host.groups['S-1-5-32-544'] = [] }).includes('host.groups_were_readable'))
    assert.deepEqual(mut((x) => { x.client.result.acceptance = { complete: true } }), ['reports.malformed'])
    const none = accounts3.judge({ config: C, host: null, server: {}, client: {}, stranger: {} }); assert.equal(none.ok, false); assert.deepEqual(none.checks.filter((c) => c.ok).map((c) => c.id), ['roles.none_failed'], 'a run that never happened proves nothing')
    for (const f of [(c) => { c.session = 'X' }, (c) => { c.accounts.client = c.accounts.server }, (c) => { c.accounts.client = 'S-1-5-18' }, (c) => { c.old_helper = c.helper }, (c) => { c.extra = 1 }, (c) => { c.dir = 'relative' }]) { const c = structuredClone(C); f(c); assert.equal(accounts3.configProblems(c).length > 0, true); assert.equal(accounts3.judge({ ...good, config: c }).ok, false) }
  } finally { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }) }
})
