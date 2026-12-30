// Gamma E-4 (AC-1) — NATIVE PEER AUTHENTICATION of the account-service connections through the policy-pinned pipe helper (transports/pipe-helper.mjs, native/dh3-pipe-helper.cs). HERMETIC: the helper is a
// STUB script (both modes, behaviour fixed in its bytes, so each scenario has its own pinned digest) run through this Node executable over a real local pipe / unix socket. The stub REPORTS what the native
// helper would measure; the kernel measurement itself (owner and access list of the pipe, first instance, impersonation) is the owner's C-5 acceptance of the built binary, not claimed here.
import { OPEN } from './support/open-admission.mjs'
import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { liveAuthorityFromPolicy } from '../orchestrator/live/policy-authority.mjs'
import { createAccountService } from '../transports/account-service.mjs'
import { accountEndpoint, createIpcClient } from '../transports/ipc-client.mjs'
import { SERVER_PROOF, clientIdentityOf, createPipeConnector, endpointOk, pipeClientVerifier, serverIdentityOf, servePipe, servePipeAccountService } from '../transports/pipe-helper.mjs'
import { makeSignedPolicy, sid, SYNTH_ACCOUNTS } from './support/signed-policy.mjs'
import { LIVE_AUTHORITY_ISSUER_ROLES } from '../authority/contract.mjs'
import { ISSUER_CUSTODY_ROLES, ISSUER_ROLE_OF_IDENTITY, ROLE_ACCOUNTS, provisioningProblems, secretMaterialProblems } from '../orchestrator/live/custody.mjs'
import { assembleLive } from '../orchestrator/live/live-assembly.mjs'

const DIR = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'v3h-pipe-')))
process.on('exit', () => { try { rmSync(DIR, { recursive: true, force: true }) } catch { /* best effort */ } })
const L = process.execPath
const sha = (b) => createHash('sha256').update(b).digest('hex')
const CONTROLLER = sid(1); const READER = sid(3) // the synthetic policy's controller and dh3-reader accounts
const endpointFor = (h) => accountEndpoint(`${h}-${randomBytes(4).toString('hex')}`, { baseDir: DIR })
const CLEANUP = [] // every served helper and client socket is ended after the file, even when an assertion failed
after(async () => { for (const f of CLEANUP.splice(0)) { try { await f() } catch { /* already gone */ } } })
const track = (s) => { if (s?.ok && typeof s.close === 'function') CLEANUP.push(() => s.close()); return s }

/** ONE stub for both modes (the real helper is one binary). `S` = { client: {...}, server: {...} } */
function stub(S = {}) {
  const src = `'use strict'
const S = ${JSON.stringify(S)}; const net = require('net'); const fs = require('fs')
const self = require('crypto').createHash('sha256').update(fs.readFileSync(process.argv[1])).digest('hex')
const a = process.argv.slice(2); const line = (o) => process.stdout.write(JSON.stringify(o) + '\\n')
if (a[0] === 'connect') {
  const C = S.client || {}; const ep = a[2]; const expect = a[4]
  if (C.refuse) { line({ error: C.refuse }); process.exit(2) }
  let relaying = false; const sock = net.connect(ep); sock.on('error', () => { if (relaying) process.exit(0); line({ error: 'PIPE.UNREACHABLE' }); process.exit(2) }) // like the native relay: after the report, a broken pipe just ends the relay
  let early = 0; const onEarly = (d) => { early += d.length }; process.stdin.on('data', onEarly)
  sock.on('connect', () => {
    const measured = C.serverSid || expect
    if (measured !== expect && !C.lie) { line({ error: 'PIPE.SERVER_NOT_EXPECTED_ACCOUNT' }); process.exit(2) }
    setTimeout(() => {
      process.stdin.off('data', onEarly); if (C.earlyFile) fs.writeFileSync(C.earlyFile, String(early))
      if (C.hang) return
      sock.write(Buffer.from([1]))
      if (C.reportRaw !== undefined) { process.stdout.write(C.reportRaw); return }
      const rep = Object.assign({ event: 'connected', helper_sha256: self, server_pid: 4321, server_proof: 'pipe-owner-and-access-list', server_sid: measured }, C.report || {}); if (C.omit) delete rep[C.omit]; line(rep); relaying = true
      process.stdin.on('data', (d) => sock.write(d)); sock.on('data', (d) => process.stdout.write(d)); sock.on('close', () => process.exit(0))
    }, C.delayMs || 0)
  })
} else {
  const V = S.server || {}; const ep = a[2]; const allow = a[4]
  const frame = (t, id, p) => { const h = Buffer.alloc(9); h.write(t, 0, 'latin1'); h.writeUInt32BE(id, 1); h.writeUInt32BE(p.length, 5); process.stdout.write(Buffer.concat([h, p])) }
  const J = (o) => Buffer.from(JSON.stringify(o))
  if (V.fatal) { frame('X', 0, J({ error: V.fatal })); process.exit(2) }
  if (process.platform !== 'win32') { try { fs.unlinkSync(ep) } catch (e) {} }
  const conns = new Map(); let next = 1
  const srv = net.createServer((sock) => {
    const id = next++; sock.on('error', () => {})
    sock.once('data', (d) => {
      if (d[0] !== 1) { frame('A', id, J({ refused: 'PIPE.CLIENT_NO_HELLO' })); return sock.destroy() }
      const measured = V.clientSid || allow
      if (measured !== allow && !V.admitAnyone) { frame('A', id, J({ refused: 'PIPE.CLIENT_NOT_ALLOWED' })); return sock.destroy() }
      conns.set(id, sock); frame('O', id, J({ client_sid: measured, client_pid: 999 }))
      if (d.length > 1) frame('D', id, d.subarray(1))
      sock.on('data', (x) => frame('D', id, x)); sock.on('close', () => { if (conns.delete(id)) frame('C', id, Buffer.alloc(0)) })
    })
  })
  srv.listen(ep, () => {
    if (V.oversize) { const h = Buffer.alloc(9); h.write('L', 0, 'latin1'); h.writeUInt32BE(0, 1); h.writeUInt32BE(70000, 5); process.stdout.write(h); return }
    frame('L', 0, J(Object.assign({ event: 'listening', helper_sha256: self, pipe: ep, self_sid: V.selfSid || ${JSON.stringify(READER)} }, V.listening || {})))
    if (V.dieAfterMs) setTimeout(() => process.exit(9), V.dieAfterMs)
  })
  let buf = Buffer.alloc(0)
  process.stdin.on('data', (d) => { buf = Buffer.concat([buf, d]); while (buf.length >= 9) { const t = String.fromCharCode(buf[0]); const id = buf.readUInt32BE(1); const n = buf.readUInt32BE(5); if (buf.length < 9 + n) break; const p = buf.subarray(9, 9 + n); buf = buf.subarray(9 + n); const s = conns.get(id); if (!s) continue; if (t === 'D') s.write(p); else if (t === 'E') s.end(); else if (t === 'K') { conns.delete(id); s.destroy() } } })
  process.stdin.on('end', () => process.exit(3))
}
`
  const f = path.join(DIR, `pipe-${randomBytes(4).toString('hex')}.cjs`); writeFileSync(f, src); return { path: f, sha256: sha(readFileSync(f)) }
}
const policyFor = (pin) => { const s = makeSignedPolicy({ edit: (la) => { la.native_helpers.pipe = { ...pin } } }); assert.ok(s.policy, s.problems?.join()); return liveAuthorityFromPolicy(s.policy).authority }
const VIEW = Object.freeze({ status: 200, body: { view: { repository: 'acme/widgets' }, observed_at: 1 } })

/** a reader account service served through the policy-pinned stub, and the controller-side IPC client through the SAME pin */
async function served(S = {}, { handler = async () => VIEW } = {}) {
  const pin = stub(S); const A = policyFor(pin); const calls = []; const ep = endpointFor('reader'); const sockets = []
  const s = track(await servePipeAccountService({ admission: OPEN, authority: A, role: 'delivery_verifier', handlers: { remote_reader: { read_view: async (args, ctx) => { calls.push(args); return handler(args, ctx) } } }, launcher: L, endpointFor: () => ep }))
  const pipe = createPipeConnector({ authority: A, launcher: L, timeoutMs: 2_000 })
  const ipc = createIpcClient({ endpoint: ep, role: 'delivery_verifier', expectedSid: READER, peerVerifier: pipe.peerVerifier, connect: (e) => { const so = pipe.connect(e, { expectedSid: READER }); sockets.push(so); CLEANUP.push(() => so.destroy()); return so } })
  return { pin, A, calls, served: s, ep, ipc, sockets }
}
const settle = async (f, ms = 2_000) => { const until = Date.now() + ms; while (!f() && Date.now() < until) await new Promise((r) => setTimeout(r, 25)) }
const rejectsCode = (p, code) => assert.rejects(p, (e) => { assert.equal(e.code, code, `expected ${code}, got ${e.code}`); return true })

test('E-4 end to end: controller IPC client -> policy-pinned helper (both ends) -> account service; the identities come from the signed policy; no application byte precedes authentication', async () => {
  const early = path.join(DIR, `early-${randomBytes(3).toString('hex')}`)
  const w = await served({ client: { earlyFile: early, delayMs: 150 } }); assert.equal(w.served.ok, true, w.served.code)
  const r = await w.ipc.request({ port: 'remote_reader', op: 'read_view', args: { q: 1 }, timeoutMs: 4_000 }); assert.deepEqual(r, VIEW)
  assert.equal(w.calls.length, 1, 'exactly one request reached the handler'); assert.equal(readFileSync(early, 'utf8'), '0', 'the controller wrote NOTHING before the helper reported the authenticated server')
  assert.deepEqual(serverIdentityOf(w.sockets[0]), { server_sid: READER, server_pid: 4321, server_proof: SERVER_PROOF }, 'the controller side holds the measured server identity and what it rests on')
  assert.equal(endpointOk(w.ep), true); assert.equal(endpointOk('\\\\.\\pipe\\someone-else', 'win32'), false); assert.equal(endpointOk('/tmp/../x.sock', 'linux'), false)
  await w.served.close()
})

test('E-4 client side: a server measured as another account, a report naming another account or helper digest, an oversized or malformed report, a helper refusal or a hang never reach the service', async () => {
  for (const [S, code, why] of [
    [{ client: { serverSid: sid(6) } }, 'TRANSPORT.PEER_NOT_VERIFIED', 'the helper measured the releaser account behind the reader pipe (it refuses before writing)'],
    [{ client: { serverSid: sid(6), lie: true } }, 'TRANSPORT.PEER_NOT_VERIFIED', 'a report naming another account is refused by the driver itself'],
    [{ client: { report: { helper_sha256: 'e'.repeat(64) } } }, 'TRANSPORT.PEER_NOT_VERIFIED', 'the running image must report the pinned digest'],
    [{ client: { report: { server_proof: 'process-token' } } }, 'TRANSPORT.PEER_NOT_VERIFIED', 'a report that rests on another proof than the reviewed one'],
    [{ client: { omit: 'server_proof' } }, 'TRANSPORT.PEER_NOT_VERIFIED', 'a report that does not say what it rests on (the helper before doc 92)'],
    ...['PIPE.SERVER_DACL_NOT_EXPECTED', 'PIPE.SERVER_ACCESS_DENIED', 'PIPE.SID_UNREADABLE', 'PIPE.SERVER_SECURITY_UNREADABLE', 'PIPE.SERVICE_IN_CLIENT_ACCOUNT', 'PIPE.TOKEN_UNREADABLE', 'PIPE.SERVER_PID_UNREADABLE'].map((c) => [{ client: { refuse: c } }, 'TRANSPORT.PEER_NOT_VERIFIED', `${c} is an identity refusal`]),
    [{ client: { reportRaw: 'x'.repeat(2000) } }, 'TRANSPORT.PEER_NOT_VERIFIED', 'an oversized report without a line end'],
    [{ client: { reportRaw: '{"event":"connected"}\n' } }, 'TRANSPORT.PEER_NOT_VERIFIED', 'a malformed report'],
    [{ client: { refuse: 'PIPE.BUSY' } }, 'TRANSPORT.UNREACHABLE', 'a helper refusal before connecting'],
    [{ client: { hang: true } }, 'TRANSPORT.TIMEOUT', 'no report within the deadline'],
  ]) {
    const w = await served(S); assert.equal(w.served.ok, true, w.served.code)
    await rejectsCode(w.ipc.request({ port: 'remote_reader', op: 'read_view', args: {}, timeoutMs: 1_500 }), code)
    assert.equal(w.calls.length, 0, `${why}: the service handler never ran`); await w.served.close()
  }
})

test('E-4 server side: only the policy CONTROLLER account is admitted; the service runs only in its provisioned account; a fatal helper, a foreign report or an oversized frame stop it', async () => {
  const w = await served({ server: { clientSid: sid(4) } }); assert.equal(w.served.ok, true)
  await assert.rejects(w.ipc.request({ port: 'remote_reader', op: 'read_view', args: {}, timeoutMs: 1_500 }), (e) => ['TRANSPORT.CONNECTION_LOST', 'TRANSPORT.UNREACHABLE', 'TRANSPORT.TIMEOUT'].includes(e.code))
  await settle(() => w.served.server.refusals().length > 0)
  assert.equal(w.calls.length, 0, 'a client measured as the publisher account reaches nothing'); assert.deepEqual(w.served.server.refusals(), ['PIPE.CLIENT_NOT_ALLOWED']); await w.served.close()
  const pin = (S) => { const p = stub(S); return { p, A: policyFor(p) } }
  const at = async (S) => { const { A } = pin(S); return track(await servePipe({ authority: A, role: 'delivery_verifier', endpoint: endpointFor('reader'), onConnection: () => {}, launcher: L, readyTimeoutMs: 3_000 })) }
  assert.equal((await at({ server: { selfSid: sid(5) } })).code, 'PIPE.SERVICE_NOT_PROVISIONED_ACCOUNT', 'a reader service running in the merger account')
  assert.equal((await at({ server: { fatal: 'PIPE.NAME_SQUATTED_OR_INVALID' } })).code, 'PIPE.NAME_SQUATTED_OR_INVALID', 'a squatted name is never joined')
  assert.equal((await at({ server: { listening: { helper_sha256: 'f'.repeat(64) } } })).code, 'PROCESS.NATIVE_HELPER_NOT_PINNED_IDENTITY')
  assert.equal((await at({ server: { oversize: true } })).code, 'PIPE.MUX_FRAME_TOO_LARGE', 'refused on the frame header, the payload is never buffered')
  const { A } = pin({}); assert.equal((await servePipe({ authority: A, role: 'controller', endpoint: endpointFor('c'), onConnection: () => {}, launcher: L })).code, 'PIPE.ROLE_NOT_PROVISIONED', 'a service never runs as the controller')
  const any = await served({ server: { clientSid: sid(4), admitAnyone: true } }); assert.equal(any.served.ok, true)
  await assert.rejects(any.ipc.request({ port: 'remote_reader', op: 'read_view', args: {}, timeoutMs: 1_500 }), (e) => /^TRANSPORT\./.test(e.code))
  assert.equal(any.calls.length, 0, 'a helper report admitting a non-controller client is never trusted'); assert.equal(any.served.server.alive(), false, 'and the server is stopped')
})

test('E-4 verifiers trust only helper-authenticated sockets: a Node-owned listener can never satisfy a live service; a look-alike socket never satisfies the controller side', async () => {
  const A = policyFor(stub({})); const calls = []
  const svc = createAccountService({ admission: OPEN, role: 'delivery_verifier', account: 'dh3-reader', handlers: { remote_reader: { read_view: async () => { calls.push(1); return VIEW } } }, clientVerifier: pipeClientVerifier(A) })
  const ep = endpointFor('reader'); await svc.listen(ep); CLEANUP.push(() => svc.close())
  const ok = { verify: async () => ({ ok: true }) }
  await assert.rejects(createIpcClient({ endpoint: ep, role: 'delivery_verifier', expectedSid: READER, peerVerifier: ok }).request({ port: 'remote_reader', op: 'read_view', args: {}, timeoutMs: 1_500 }), (e) => /^TRANSPORT\./.test(e.code))
  assert.equal(calls.length, 0, 'a plain socket on a Node-owned listener is never the controller'); await svc.close()
  const pipe = createPipeConnector({ authority: A, launcher: L })
  assert.deepEqual(await pipe.peerVerifier.verify({ socket: new EventEmitter(), expectedSid: READER }), { ok: false }); assert.equal(serverIdentityOf({}), null); assert.equal(clientIdentityOf({}), null)
  assert.deepEqual(await pipeClientVerifier(A).verify({ socket: new EventEmitter() }), { ok: false })
})

test('E-4 cancellation, deadlines and termination: an aborted request ends the connection and the service handler sees the abort; a dead server helper ends the service', async () => {
  let aborted = null
  const w = await served({}, { handler: (args, { signal }) => new Promise((resolve) => { signal.addEventListener('abort', () => { aborted = true; resolve(VIEW) }, { once: true }) }) })
  const ac = new AbortController(); setTimeout(() => ac.abort(), 300)
  await rejectsCode(w.ipc.request({ port: 'remote_reader', op: 'read_view', args: {}, signal: ac.signal, timeoutMs: 4_000 }), 'TRANSPORT.CANCELLED')
  await settle(() => aborted === true, 3_000)
  assert.equal(aborted, true, 'the service handler was aborted when the controller cancelled'); await w.served.close()
  const d = await served({ server: { dieAfterMs: 200 } }); assert.equal(d.served.ok, true); await new Promise((r) => setTimeout(r, 600))
  assert.equal(d.served.server.alive(), false, 'the helper died: the service is down'); await rejectsCode(d.ipc.request({ port: 'remote_reader', op: 'read_view', args: {}, timeoutMs: 1_500 }), 'TRANSPORT.UNREACHABLE')
})

test('E-4 pin and authority: only a SIGNED policy authority supplies the helper; a changed helper file or another launcher refuses before anything runs', async () => {
  const p = stub({}); const A = policyFor(p)
  assert.throws(() => createPipeConnector({ authority: { ...A }, launcher: L }), /PIPE\.AUTHORITY_NOT_POLICY/); assert.throws(() => pipeClientVerifier({ ...A }), /PIPE\.AUTHORITY_NOT_POLICY/)
  assert.throws(() => createPipeConnector({ authority: A, launcher: path.join(DIR, 'node') }), /NATIVE\.LAUNCHER_REFUSED/)
  assert.equal((await servePipeAccountService({ authority: { ...A }, role: 'delivery_verifier', handlers: {} })).code, 'PIPE.AUTHORITY_NOT_POLICY')
  writeFileSync(p.path, '// changed after the owner pinned it\n', { flag: 'a' })
  const s = createPipeConnector({ authority: A, launcher: L }).connect(endpointFor('reader'), { expectedSid: READER }); s.on('error', () => {})
  await new Promise((r) => s.once('close', r)); assert.equal(s.code, 'NATIVE.HELPER_DIGEST_MISMATCH', 'the helper file is re-hashed before every spawn')
  assert.equal((await servePipe({ authority: A, role: 'delivery_verifier', endpoint: endpointFor('reader'), onConnection: () => {}, launcher: L })).code, 'NATIVE.HELPER_DIGEST_MISMATCH')
})

// ---- Gamma E-5 (AC-2 / AC-3): independent issuer custody and a secret-free controller
test('E-5 custody classes (AC-2): eight independent issuer classes (Track 1: task_ingress and trusted_publisher have their own), each a distinct account that is never the controller nor shared with another class; delivery verification stays with dh3-reader; the live assembly refuses a record without them', () => {
  assert.deepEqual([...ISSUER_CUSTODY_ROLES].sort(), ['issuer_generation', 'issuer_independent_review', 'issuer_restore_admission', 'issuer_revocation', 'issuer_security_review', 'issuer_task_ingress', 'issuer_tests', 'issuer_trusted_publisher'])
  assert.equal(new Set(ISSUER_CUSTODY_ROLES.map((r) => ROLE_ACCOUNTS[r])).size, 8, 'eight account classes'); assert.equal(ROLE_ACCOUNTS.delivery_verifier, 'dh3-reader'); assert.equal(ISSUER_ROLE_OF_IDENTITY.delivery_verifier, 'delivery_verifier')
  assert.deepEqual(provisioningProblems(SYNTH_ACCOUNTS, ISSUER_CUSTODY_ROLES), [])
  const rec0 = (f) => { const r = structuredClone(SYNTH_ACCOUNTS); f(r.roles, r); return provisioningProblems(r, [...ISSUER_CUSTODY_ROLES, 'publisher']) }
  // Track 1 (owner decision): every evidence identity the signed policy names an issuer key for has its own custody role and account; task_ingress and trusted_publisher are NOT in the publisher broker account
  for (const id of LIVE_AUTHORITY_ISSUER_ROLES) { const role = ISSUER_ROLE_OF_IDENTITY[id]; assert.ok(typeof role === 'string' && Object.hasOwn(ROLE_ACCOUNTS, role), `${id} has a custody role`) }
  assert.deepEqual([ISSUER_ROLE_OF_IDENTITY.task_ingress, ISSUER_ROLE_OF_IDENTITY.trusted_publisher], ['issuer_task_ingress', 'issuer_trusted_publisher']); assert.deepEqual([ROLE_ACCOUNTS.issuer_task_ingress, ROLE_ACCOUNTS.issuer_trusted_publisher], ['dh3-iss-ingress', 'dh3-iss-publication'])
  assert.ok(![ROLE_ACCOUNTS.issuer_task_ingress, ROLE_ACCOUNTS.issuer_trusted_publisher].includes(ROLE_ACCOUNTS.publisher), 'not the publisher broker account')
  assert.ok(rec0((R) => { delete R.issuer_task_ingress }).includes('CUSTODY.ROLE_NOT_PROVISIONED:issuer_task_ingress')); assert.ok(rec0((R) => { delete R.issuer_trusted_publisher }).includes('CUSTODY.ROLE_NOT_PROVISIONED:issuer_trusted_publisher'))
  assert.ok(rec0((R) => { R.issuer_trusted_publisher.sid = R.publisher.sid }).some((p) => p.startsWith('CUSTODY.ACCOUNT_SHARED')), 'the trusted_publisher issuer in the publisher broker account'); assert.ok(rec0((R) => { R.issuer_trusted_publisher.account = 'dh3-publisher' }).includes('CUSTODY.ROLE_WRONG_ACCOUNT:issuer_trusted_publisher'))
  const rec = (f) => { const r = structuredClone(SYNTH_ACCOUNTS); f(r.roles, r); return provisioningProblems(r, ISSUER_CUSTODY_ROLES) }
  assert.ok(rec((R) => { R.issuer_security_review.sid = R.issuer_independent_review.sid }).some((p) => p.startsWith('CUSTODY.ACCOUNT_SHARED')), 'the review and security-review issuers in one account')
  assert.ok(rec((R, r) => { R.issuer_revocation.sid = r.controller_sid }).includes('CUSTODY.ROLE_IN_CONTROLLER_ACCOUNT:issuer_revocation'), 'an issuer in the controller account')
  assert.ok(rec((R) => { R.issuer_generation.account = 'dh3-iss-restore' }).includes('CUSTODY.ROLE_WRONG_ACCOUNT:issuer_generation'))
  assert.ok(rec((R) => { delete R.issuer_restore_admission }).includes('CUSTODY.ROLE_NOT_PROVISIONED:issuer_restore_admission'))
  const s = makeSignedPolicy({ edit: (la) => { delete la.accounts.roles.issuer_tests } }); assert.ok(s.policy, s.problems?.join())
  assert.ok(assembleLive({ mode: 'live', ledgerFile: path.resolve('C:/dh3/ledger.sqlite'), policy: s.policy }).problems.includes('CUSTODY.ROLE_NOT_PROVISIONED:issuer_tests'), 'a live record without the issuer custody classes is refused')
  for (const role of ['issuer_task_ingress', 'issuer_trusted_publisher']) { const t = makeSignedPolicy({ edit: (la) => { delete la.accounts.roles[role] } }); assert.ok(t.policy, t.problems?.join()); assert.ok(assembleLive({ mode: 'live', ledgerFile: path.resolve('C:/dh3/ledger.sqlite'), policy: t.policy }).problems.includes(`CUSTODY.ROLE_NOT_PROVISIONED:${role}`), `a live record without ${role} is refused`) }
})

test('E-5 controller secret isolation (AC-3): the controller-side issuer client, issuer IPC and pipe driver read no secret file and hold no secret; the policy-derived live configuration carries no secret material', () => {
  const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..'); const code = (f) => readFileSync(path.join(root, f), 'utf8').replace(/\/\/.*$/gm, '')
  for (const f of ['orchestrator/issuer/issuer-client.mjs', 'orchestrator/issuer/ipc.mjs', 'transports/pipe-helper.mjs', 'transports/ipc-client.mjs']) assert.ok(!/createHmac|timingSafeEqual|secretFile|secret_file|readFileSync/.test(code(f)), `${f}: no shared secret and no file read`)
  const A = liveAuthorityFromPolicy(makeSignedPolicy().policy).authority
  assert.deepEqual(secretMaterialProblems({ provisioning: A.provisioning, runtime: A.runtimePin, workerPin: A.workerPin, transports: A.transportPins, helpers: A.nativeHelpers, issuers: A.issuerKeyIds }), [])
})

test('E-4 static: the native source implements the reviewed protocol (identification-only client, server proven by owner + exact access list of the pipe, first instance + protected DACL without create-instance, impersonation with unconditional revert, bounded frames)', () => {
  const cs = readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '../native/dh3-pipe-helper.cs'), 'utf8')
  for (const needle of ['FILE_FLAG_OVERLAPPED | SECURITY_SQOS_PRESENT | SECURITY_IDENTIFICATION', 'CLIENT_ACCESS = 0x0012008B',
    'FILE_FLAG_FIRST_PIPE_INSTANCE', 'D:P(A;;0x0012008B;;;', 'PIPE_REJECT_REMOTE_CLIENTS', 'ImpersonateNamedPipeClient(h)', 'if (!RevertToSelf()) Environment.FailFast',
    'PIPE.CLIENT_NOT_ALLOWED', 'PIPE.SERVICE_IN_CLIENT_ACCOUNT', 'len > MaxPayload', 'new BlockingCollection<byte[]>(QueueFrames)']) assert.ok(cs.includes(needle), needle)
  assert.ok(!/HMAC|secret/i.test(cs.replace(/\/\/.*$/gm, '')), 'no shared secret anywhere in the helper')
})

test('doc 92 static: the client proves the server by the pipe object alone: own account refused first, owner, protection and every entry compared with the ONE list serve sets, nothing written before', () => {
  const cs = readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '../native/dh3-pipe-helper.cs'), 'utf8').replace(/^\s*\/\/.*$/gm, '')
  assert.ok(!/OpenProcess\b|GetExitCodeProcess|SERVER_NOT_QUERYABLE/.test(cs), 'the process of the server is never opened: Windows refuses that between two ordinary accounts')
  const body = (sig) => { const i = cs.indexOf(sig); assert.ok(i >= 0, sig); return cs.slice(i, cs.indexOf('\n    }', i)) }
  const inOrder = (text, needles) => { let at = -1; for (const n of needles) { const i = text.indexOf(n, at + 1); assert.ok(i > at, `in this order: ${n}`); at = i } }
  inOrder(body('static int Connect('), ['if (string.Equals(selfSid, expectSid, StringComparison.Ordinal)) throw new Refusal("PIPE.SERVICE_IN_CLIENT_ACCOUNT")', 'WaitNamedPipeW(', 'CreateFileW(', 'e == ERROR_ACCESS_DENIED ? "PIPE.SERVER_ACCESS_DENIED"', 'ownerSid = ProvenServerSid(h, expectSid, selfSid); } catch (Refusal) { throw; } catch (Exception) { throw new Refusal("PIPE.SERVER_SECURITY_UNREADABLE"); }', 'stream.Write(new byte[] { 0x01 }', '\\"server_sid\\":" + Str(ownerSid)'])
  assert.ok(!/\b(Write|Flush|Line|Frame)\(/.test(body('static int Connect(').split('ProvenServerSid(')[0]), 'nothing is written or printed before the proof')
  inOrder(body('static string ProvenServerSid('), ['GetSecurityInfo(pipe, 6, 1 | 4,', '!string.Equals(actual.Owner.Value, expectSid, StringComparison.Ordinal)) throw new Refusal("PIPE.SERVER_NOT_EXPECTED_ACCOUNT")',
    '(actual.ControlFlags & ControlFlags.DiscretionaryAclProtected) == 0 || actual.DiscretionaryAcl == null) throw new Refusal("PIPE.SERVER_DACL_NOT_EXPECTED")', 'Entries(new RawSecurityDescriptor(PipeSddl(expectSid, selfSid)).DiscretionaryAcl)',
    'if (found.Count != want.Count) throw new Refusal("PIPE.SERVER_DACL_NOT_EXPECTED")', 'if (!string.Equals(found[i], want[i], StringComparison.Ordinal)) throw new Refusal("PIPE.SERVER_DACL_NOT_EXPECTED")', 'return actual.Owner.Value;'])
  assert.ok(body('static List<string> Entries(').includes('ace.GetBinaryForm(b, 0); all.Add(Convert.ToBase64String(b));'), 'an entry is compared as its exact bytes: kind, flags, rights and account')
  assert.ok(body('static int Serve(').includes('ConvertStringSecurityDescriptorToSecurityDescriptorW(PipeSddl(selfSid, allowSid), 1,'), 'serve sets the list connect demands'); assert.equal(cs.split('D:P(').length, 2, 'the list is written down once')
  assert.ok(cs.includes('return "O:" + serviceSid + "D:P(A;;0x0012008B;;;" + allowSid + ")(A;;FA;;;SY)(A;;FA;;;" + serviceSid + ")";'))
  assert.ok(cs.includes(`\\"server_proof\\":\\"${SERVER_PROOF}\\"`), 'the helper names the proof the driver demands')
})
