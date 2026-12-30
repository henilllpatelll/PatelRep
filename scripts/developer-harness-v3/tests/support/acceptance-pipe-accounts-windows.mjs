// Developer Harness V3 (doc 92 par. 5) — LOCAL WINDOWS ACCEPTANCE of the native pipe helper between REAL SIGN-INS OF DIFFERENT ACCOUNTS: the case the first acceptance run showed to be broken and that one account, or
// `runas` inside one sign-in, cannot show. Run by the owner's block, which makes three THROWAWAY accounts and removes them again; an unmerged helper never runs as an account that holds a real key. LOCAL ONLY, not a
// CI suite (CI tests the judge and the course of the three roles over a simulated kernel: tests/v3z-pipe-acceptance.test.mjs).
//   node acceptance-pipe-accounts-windows.mjs <server|client|stranger> <abs config.json>      one role, in the sign-in of its account
//   node acceptance-pipe-accounts-windows.mjs judge <abs folder>                              judges the saved reports again (reads only)
// THREE ROLES, each a process of its own account: `server` = the account service, a SCHEDULED TASK (as the real services run); `client` = started with a password by the block (as the real acceptance client is);
//   `stranger` = a third account, a scheduled task. They speak only through files: each writes in its own folder (<dir>\<role>) and reads the others'. The client leads.
// The production code is used on both ends: transports/pipe-helper.mjs, ipc-client.mjs, account-service.mjs, acceptance-service.mjs, ops/acceptance/acceptance-client.mjs, under a SYNTHETIC signed policy (its root key is made
//   by the server role and forgotten; nothing here is or can stand for the owner's policy). Pipes with a wrong access list come from acceptance-pipe-objects-windows.ps1.
// It lives with the test tooling because it signs its own synthetic policy: no production folder may hold that (INT-03, P14).
// It creates no account, changes no right, reads no secret and never sees a password. The judge is pure and judges against the tables below, never against what an observation says about itself.
import { OPEN } from './open-admission.mjs'
import { spawn, spawnSync } from 'node:child_process'
import { randomBytes, sign } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { loadSignedPolicy } from '../../authority/contract.mjs'
import { testTrustRoot } from '../../authority/trust-root.mjs'
import { runAcceptance } from '../../ops/acceptance/acceptance-client.mjs'
import { liveAuthorityFromPolicy } from '../../orchestrator/live/policy-authority.mjs'
import { prepareAcceptanceGrant } from './acceptance-grant.mjs'
import { makeSignedPolicy, sid as synthSid } from './signed-policy.mjs'
import { grantMessage } from '../../transports/acceptance-scope.mjs'
import { serveAcceptance } from '../../transports/acceptance-service.mjs'
import { accountEndpoint, createIpcClient } from '../../transports/ipc-client.mjs'
import { SERVER_PROOF, clientIdentityOf, createPipeConnector, servePipe, servePipeAccountService, serverIdentityOf } from '../../transports/pipe-helper.mjs'
import { HEX64, SID_RE, helperEnv, sha256, sleep } from '../../native/acceptance-pipe-peer-windows.mjs'

const ROLE = 'delivery_verifier'; const BASELINE = 'c'.repeat(40); const GATE = 'G-MERGE-STRATEGY-VERIFIED'
const CALLS = Object.freeze([{ port: 'acceptance_reader', op: 'read_merge_strategy', args: {} }])
const plain = (x) => x !== null && typeof x === 'object' && !Array.isArray(x)
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b)
const fail = (code, tool) => Object.assign(new Error(code), { code, tool })
export const REPLY_LINES = 1000 // about 300 KB: several frames of 64 KiB (a service refuses an answer of more than 5000 values)
/** The large answer: plain words, the same on both sides, never derived from a request. */
export const reply = (tag) => ({ tag, lines: Array.from({ length: REPLY_LINES }, (_, i) => `line ${i} of the large answer of ${tag} `.repeat(8)) })
const bodySha = (b) => sha256(Buffer.from(JSON.stringify(b)))
export const RAW_BYTES = 5 * 65536 + 11
const rawAnswer = () => Buffer.alloc(RAW_BYTES, 0x64)

// ------------------------------------------------------------------ what is expected (tables; the judge knows nothing else)
/** The privileges that let an account name a foreign owner or act as another account (doc 92 par. 3). */
export const FORBIDDEN_PRIVILEGES = Object.freeze(['SeRestorePrivilege', 'SeTakeOwnershipPrivilege', 'SeImpersonatePrivilege', 'SeAssignPrimaryTokenPrivilege', 'SeDebugPrivilege', 'SeTcbPrivilege', 'SeCreateTokenPrivilege'])
const BATCH = 'S-1-5-3'; const INTERACTIVE = 'S-1-5-4'; const SERVICE = 'S-1-5-6'; const ADMINS = 'S-1-5-32-544'
/** Groups every ordinary sign-in is in without being a listed member: Everyone, LOCAL, CONSOLE LOGON, NETWORK, BATCH, INTERACTIVE, Authenticated Users, This Organization, local account, NTLM, Users. */
const EVERY_SIGN_IN = Object.freeze(['S-1-1-0', 'S-1-2-0', 'S-1-2-1', 'S-1-5-2', BATCH, INTERACTIVE, 'S-1-5-11', 'S-1-5-15', 'S-1-5-113', 'S-1-5-64-10', 'S-1-5-32-545'])
/** The accounts of doc 82 that hold, or will hold, a key or a role. */
export const REAL_ACCOUNTS = Object.freeze(['dh3-acceptance', 'dh3-controller', 'dh3-iss-generation', 'dh3-iss-ingress', 'dh3-iss-publication', 'dh3-iss-restore', 'dh3-iss-review', 'dh3-iss-revocation', 'dh3-iss-security', 'dh3-iss-tests', 'dh3-merger',
  'dh3-notifier', 'dh3-publisher', 'dh3-reader', 'dh3-recovery', 'dh3-releaser', 'dh3-worker'])
/** The owner and access list `serve` sets, written down here a second time on purpose: the judge must not learn it from the code it judges. */
export const genuineSddl = (service, client) => `O:${service}D:P(A;;0x12008b;;;${client})(A;;FA;;;SY)(A;;FA;;;${service})`
const D = 'PIPE.SERVER_DACL_NOT_EXPECTED'
/** Pipes the SERVICE account makes itself: [id, access list, code the client must answer (null = accepted), bytes the pipe must have received]. */
export const LIST_CASES = Object.freeze([
  ['genuine', (s, c) => genuineSddl(s, c), null, 1],
  ['extra_entry_everyone', (s, c) => `${genuineSddl(s, c)}(A;;FR;;;WD)`, D, 0],
  ['extra_entry_third_account', (s, c, x) => `${genuineSddl(s, c)}(A;;0x12008b;;;${x})`, D, 0],
  ['not_protected', (s, c) => genuineSddl(s, c).replace('D:P(', 'D:('), D, 0],
  ['no_list', (s) => `O:${s}D:NO_ACCESS_CONTROL`, D, 0],
  ['client_may_add_instances', (s, c) => genuineSddl(s, c).replace('0x12008b', '0x12019f'), D, 0],
  ['everyone_instead_of_client', (s) => genuineSddl(s, 'WD'), D, 0],
].map((x) => Object.freeze(x)))

// ------------------------------------------------------------------ arguments and configuration
const absWin = (p) => typeof p === 'string' && path.isAbsolute(p) && !p.includes('\0') && !p.split(/[\\/]/).includes('..')
const pin = (x) => plain(x) && same(Object.keys(x).sort(), ['path', 'sha256']) && absWin(x.path) && HEX64.test(String(x.sha256))
/** @returns {string[]} problems of a configuration (empty = usable) */
export function configProblems(c) {
  if (!plain(c) || !same(Object.keys(c).sort(), ['accounts', 'dir', 'helper', 'old_helper', 'session'])) return ['CONFIG.KEYS']
  const p = []; const a = c.accounts
  if (!/^[0-9a-f]{8}$/.test(String(c.session))) p.push('CONFIG.SESSION')
  if (!absWin(c.dir)) p.push('CONFIG.DIR')
  if (!plain(a) || !same(Object.keys(a).sort(), ['client', 'server', 'stranger']) || !Object.values(a).every((s) => SID_RE.test(String(s))) || new Set(Object.values(a)).size !== 3) p.push('CONFIG.ACCOUNTS')
  if (!pin(c.helper) || !pin(c.old_helper) || c.helper.sha256 === c.old_helper.sha256) p.push('CONFIG.HELPERS')
  return p
}

// ------------------------------------------------------------------ files between the roles
/** A virus scanner may hold a new file for a moment, and Windows then refuses to rename it: tried again for two seconds at most. */
function settle(from, to) { for (let i = 0; ; i++) { try { return renameSync(from, to) } catch (e) { if (i >= 40 || !['EPERM', 'EBUSY', 'EACCES'].includes(e?.code)) throw e; Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50) } } }
const put = (C, role, name, value) => { const f = path.join(C.dir, role, `${name}.json`); writeFileSync(`${f}.tmp`, JSON.stringify(value), { flag: 'wx' }); settle(`${f}.tmp`, f); return value }
/** Waits for a file of another role; ends at once when a role has failed. */
async function take(C, role, name, ms = 90_000) {
  const end = Date.now() + ms; const f = path.join(C.dir, role, `${name}.json`)
  for (;;) {
    if (existsSync(f)) return JSON.parse(readFileSync(f, 'utf8'))
    for (const r of ['server', 'client', 'stranger']) if (existsSync(path.join(C.dir, r, 'failed.json'))) throw fail(`ACCOUNTS.${r.toUpperCase()}_FAILED`)
    if (Date.now() > end) throw fail(`ACCOUNTS.NO_${role.toUpperCase()}_${name.toUpperCase().replaceAll('-', '_')}`)
    await sleep(25)
  }
}

// ------------------------------------------------------------------ what the running system is (replaced by the CI test)
const sys = (f) => path.join(process.env.SystemRoot, 'System32', f)
/** Who this process is: account, groups, privileges and sign-in, as Windows says it. Names of privileges and numbers of groups are the same in every language. */
function windowsFacts() {
  const who = (...a) => { const r = spawnSync(sys('whoami.exe'), a, { encoding: 'latin1', windowsHide: true, shell: false, timeout: 20_000 }); if (r.status !== 0) throw fail('ACCOUNTS.WHOAMI'); return r.stdout }
  return { sid: /"(S-1-[0-9-]+)"\s*$/.exec(who('/user', '/fo', 'csv', '/nh').trim())?.[1] ?? null, logon: /S-1-5-5-\d+-\d+/.exec(who('/logonid'))?.[0] ?? null,
    groups: [...who('/groups', '/fo', 'csv', '/nh').matchAll(/"(S-1-[0-9-]+)"/g)].map((m) => m[1]), privileges: [...who('/priv', '/fo', 'csv', '/nh').matchAll(/^"(Se[A-Za-z]+)"/gm)].map((m) => m[1]) }
}
/** The pipe tool as one running child: ask({op, ..}) resolves its one answer. It compiles a little C#, and a task may be given the temp folder of Windows, where an ordinary account cannot do that: so it always gets one of its own below `dir`. */
function windowsObjects(dir) {
  const tmp = path.join(dir, 'tmp'); mkdirSync(tmp, { recursive: true })
  const home = sys(path.join('WindowsPowerShell', 'v1.0')); const script = fileURLToPath(new URL('./acceptance-pipe-objects-windows.ps1', import.meta.url))
  const env = { ...helperEnv(), PSModulePath: path.join(home, 'Modules'), TEMP: tmp, TMP: tmp }
  const child = spawn(path.join(home, 'powershell.exe'), ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script], { shell: false, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'], env })
  let buf = ''; let next = null; let dead = false; let err = ''
  child.stdin.on('error', () => {}); child.stderr.on('data', (d) => { err = (err + d.toString('latin1')).slice(0, 4000) }); child.on('error', () => { dead = true; next?.(null) }); child.on('close', () => { dead = true; next?.(null) })
  child.stdout.on('data', (d) => { buf += d.toString('utf8'); const i = buf.indexOf('\n'); if (i >= 0) { const l = buf.slice(0, i); buf = buf.slice(i + 1); next?.(l) } })
  const ask = async (q, ms = 90_000) => {
    if (dead) throw fail('ACCOUNTS.PIPE_TOOL_GONE', err)
    const line = await new Promise((r) => { const t = setTimeout(() => r(null), ms); next = (l) => { clearTimeout(t); next = null; r(l) }; child.stdin.write(`${JSON.stringify(q)}\n`) })
    let a = null; try { a = JSON.parse(line) } catch { /* refused below */ }
    if (!plain(a) || 'failed' in a) throw fail('ACCOUNTS.PIPE_TOOL_FAILED', plain(a) ? a.failed : err)
    return a
  }
  return { ask, close: () => { try { child.stdin.end() } catch { /* gone */ } try { child.kill() } catch { /* gone */ } } }
}
/** One helper run to its end: its exit code and the one line it printed. */
function windowsHelper(p, args) {
  if (sha256(readFileSync(p.path)) !== p.sha256) throw fail('ACCOUNTS.HELPER_DIGEST')
  const r = spawnSync(p.path, args, { encoding: 'latin1', windowsHide: true, shell: false, timeout: 20_000, env: helperEnv(), input: '' }); return { exit: r.status, stdout: r.stdout }
}
const LIVE = Object.freeze({ facts: windowsFacts, objects: windowsObjects, helper: windowsHelper, launcher: null, endpointFor: (h) => accountEndpoint(h) })
const names = (C, W) => ({ ctl: W.endpointFor(`pt-${C.session}-ctl`), raw: W.endpointFor(`pt-${C.session}-raw`), name: W.endpointFor(`pt-${C.session}-name`), acc: W.endpointFor(`pt-${C.session}-acc-acceptance`), list: (id) => W.endpointFor(`pt-${C.session}-l-${id.replaceAll('_', '-')}`) })

// ------------------------------------------------------------------ the server role (the service account, a scheduled task)
export async function runServer(C, W = LIVE) {
  const A = C.accounts; const N = names(C, W); const open = []
  const facts = put(C, 'server', 'facts', W.facts()); if (facts.sid !== A.server) throw fail('ACCOUNTS.WRONG_ACCOUNT')
  await take(C, 'client', 'facts', 240_000) // the client starts last, and its first sign-in makes a profile
  // two policies, because the client account may not be controller and acceptance principal of one policy
  const policy = (handle, controller, acceptance) => {
    const s = makeSignedPolicy({ issuedAt: Date.now() - 60_000, edit: (la) => { la.native_helpers.pipe = { ...C.helper }; la.accounts.controller_sid = controller; la.accounts.roles.controller = { ...la.accounts.roles.controller, sid: controller }
      la.accounts.roles[ROLE] = { ...la.accounts.roles[ROLE], sid: A.server, handle_id: handle }; la.accounts.roles.acceptance_client = { ...la.accounts.roles.acceptance_client, sid: acceptance } } })
    const a = s.policy ? liveAuthorityFromPolicy(s.policy) : null; if (!a?.ok) throw fail('ACCOUNTS.POLICY'); return { s, authority: a.authority }
  }
  const K = policy(`pt-${C.session}-ctl`, A.client, synthSid(15)); const Q = policy(`pt-${C.session}-acc`, synthSid(1), A.client)
  const g = prepareAcceptanceGrant({ gate: GATE, calls: CALLS, baseline: BASELINE, authority: Q.authority, notBefore: Date.now() - 60_000, notAfter: Date.now() + 900_000 })
  const grant = { grant: g, signature: { alg: 'ed25519', key_id: Q.s.trustRoot.key_id, value: sign(null, grantMessage(g), Q.s.root.privateKey).toString('base64') } }
  const seen = { ctl_calls: 0, name_calls: 0, acceptance_calls: 0, raw_clients: [], raw_received: 0 }
  const service = (endpoint, tag) => servePipeAccountService({ admission: OPEN, authority: K.authority, role: ROLE, handlers: { remote_reader: { read_view: async () => { seen[`${tag}_calls`] += 1; return { status: 200, body: reply(tag) } } } }, launcher: W.launcher, endpointFor: () => endpoint })
  const must = (r, what) => { if (!r.ok) throw fail(`ACCOUNTS.${what}_${String(r.code).replaceAll('.', '_')}`); return r }
  let tool = null
  try {
    const ctl = must(await service(N.ctl, 'ctl'), 'CTL'); open.push(ctl)
    const raw = must(await servePipe({ authority: K.authority, role: ROLE, endpoint: N.raw, launcher: W.launcher, onConnection: (c) => { seen.raw_clients.push(clientIdentityOf(c)); c.on('data', (d) => { seen.raw_received += d.length; c.end(rawAnswer()) }) } }), 'RAW'); open.push(raw)
    const acc = must(await serveAcceptance({ authority: Q.authority, policy: Q.s.policy, role: ROLE, handlers: {}, extraHandlers: { read_merge_strategy: async () => { seen.acceptance_calls += 1; return { status: 200, body: reply('acceptance') } } },
      storeFile: path.join(C.dir, 'server', 'acceptance.sqlite'), baseline: BASELINE, launcher: W.launcher, endpointFor: () => N.acc }), 'ACC'); open.push(acc)
    put(C, 'server', 'ready', { controller: { envelope: K.s.envelope, root: K.s.plainRoot }, acceptance: { envelope: Q.s.envelope, root: Q.s.plainRoot }, grant })

    await take(C, 'client', 'lists'); tool = W.objects(path.join(C.dir, 'server')); const made = []
    for (const [id, list] of LIST_CASES) made.push({ id, ...(await tool.ask({ op: 'make', id, name: N.list(id), sddl: list(A.server, A.client, A.stranger) })) })
    put(C, 'server', 'lists-made', { made }); await take(C, 'client', 'lists-asked'); const got = []
    for (const [id] of LIST_CASES) got.push({ id, ...(await tool.ask({ op: 'bytes', id, ms: 5000 })) })
    put(C, 'server', 'lists-got', { got })

    // the name: taken by a stranger before the start; served; taken by the stranger during a restart
    const start = async () => { const r = await service(N.name, 'name'); return { r, said: { ok: r.ok, code: r.ok ? null : r.code } } }
    await take(C, 'client', 'start-1'); const one = await start(); put(C, 'server', 'started-1', one.said); if (one.r.ok) await one.r.close()
    await take(C, 'client', 'start-2'); const two = await start(); put(C, 'server', 'started-2', two.said); if (!two.r.ok) throw fail('ACCOUNTS.NAME_NOT_SERVED')
    await take(C, 'client', 'restart'); await sleep(500); await two.r.close(); await take(C, 'stranger', 'took-2')
    const three = await start(); put(C, 'server', 'started-3', three.said); if (three.r.ok) await three.r.close()

    await take(C, 'client', 'end')
    put(C, 'server', 'result', { ...seen, refusals: { ctl: ctl.server.refusals(), raw: raw.refusals(), acc: acc.server.refusals(), name: two.r.server.refusals() }, alive: { ctl: ctl.server.alive(), raw: raw.alive(), acc: acc.server.alive() }, evidence: acc.evidence(g.grant_id) })
  } finally { tool?.close(); for (const s of open.reverse()) { try { await s.close() } catch { /* closing anyway */ } } }
}

// ------------------------------------------------------------------ the stranger role (a third account, a scheduled task)
export async function runStranger(C, W = LIVE) {
  const A = C.accounts; const N = names(C, W); const copied = genuineSddl(A.server, A.client).replace(`O:${A.server}`, `O:${A.stranger}`) // the genuine list, copied exactly; the owner cannot be copied
  const facts = put(C, 'stranger', 'facts', W.facts()); if (facts.sid !== A.stranger) throw fail('ACCOUNTS.WRONG_ACCOUNT')
  await take(C, 'client', 'facts', 240_000)
  const tool = W.objects(path.join(C.dir, 'stranger'))
  try {
    // Windows must refuse a foreign owner to an ordinary account: this is what the whole proof rests on
    const forged = await tool.ask({ op: 'tries', name: `${N.name}-f`, sddl: genuineSddl(A.server, A.client), count: 3 })
    put(C, 'stranger', 'ready', { forged_owner: forged })
    await take(C, 'client', 'take-1', 120_000); put(C, 'stranger', 'took-1', await tool.ask({ op: 'make', id: 'one', name: N.name, sddl: copied }))
    await take(C, 'client', 'drop-1'); const got1 = await tool.ask({ op: 'bytes', id: 'one', ms: 5000 }); await tool.ask({ op: 'drop', id: 'one' }); put(C, 'stranger', 'dropped-1', got1)
    await take(C, 'client', 'join')
    const joined = await tool.ask({ op: 'tries', name: N.name, sddl: copied, count: 20 }); const entered = await W.helper(C.helper, ['connect', '--pipe', N.name, '--expect-sid', A.server, '--timeout-ms', '3000'])
    put(C, 'stranger', 'joined', { instances: joined, entered })
    await take(C, 'client', 'take-2'); const took = tool.ask({ op: 'until', id: 'two', name: N.name, sddl: copied, ms: 60_000 }); put(C, 'stranger', 'trying', {}); put(C, 'stranger', 'took-2', await took)
    await take(C, 'client', 'drop-2'); const got2 = await tool.ask({ op: 'bytes', id: 'two', ms: 5000 }); await tool.ask({ op: 'drop', id: 'two' }); put(C, 'stranger', 'dropped-2', got2)
    await take(C, 'client', 'end')
  } finally { tool.close() }
}

// ------------------------------------------------------------------ the client role (started with a password; it leads)
export async function runClient(C, W = LIVE) {
  const A = C.accounts; const N = names(C, W); const go = (name) => put(C, 'client', name, {})
  const facts = put(C, 'client', 'facts', W.facts()); if (facts.sid !== A.client) throw fail('ACCOUNTS.WRONG_ACCOUNT')
  const ready = await take(C, 'server', 'ready', 120_000); await take(C, 'stranger', 'ready', 120_000)
  const load = (x) => { const r = loadSignedPolicy(x.envelope, { trustRoot: testTrustRoot(x.root) }); const a = r.ok ? liveAuthorityFromPolicy(r.policy) : null; if (!a?.ok) throw fail('ACCOUNTS.POLICY'); return createPipeConnector({ authority: a.authority, launcher: W.launcher, timeoutMs: 8000 }) }
  const K = load(ready.controller); const Q = load(ready.acceptance); const out = {}
  /** one request the way the controller makes it, over one endpoint */
  const request = async (endpoint, expectedSid) => {
    let who = null; const ipc = createIpcClient({ endpoint, role: ROLE, expectedSid, peerVerifier: K.peerVerifier, connect: (e) => { const s = K.connect(e, { expectedSid }); s.once('connect', () => { who = serverIdentityOf(s) }); return s } })
    try { const r = await ipc.request({ port: 'remote_reader', op: 'read_view', args: {}, timeoutMs: 20_000 }); return { ok: true, status: r.status, body_sha256: bodySha(r.body), bytes: JSON.stringify(r.body).length, server: who } } catch (e) { return { ok: false, code: String(e?.code ?? 'UNKNOWN'), server: who } }
  }
  /** only the connection: what the driver says about the server */
  const attempt = async (endpoint, expectedSid) => { const s = K.connect(endpoint, { expectedSid }); s.on('error', () => {}); await new Promise((r) => { s.once('connect', r); s.once('close', r) }); const who = serverIdentityOf(s); const code = s.code; s.destroy(); return { authenticated: who !== null, code } }

  out.request = await request(N.ctl, A.server)
  out.wrong_account = await attempt(N.ctl, A.stranger)
  out.wrong_account_request = await request(N.ctl, A.stranger)
  out.old_helper = await W.helper(C.old_helper, ['connect', '--pipe', N.ctl, '--expect-sid', A.server, '--timeout-ms', '3000'])
  out.request_after = await request(N.ctl, A.server)
  // the same pipe answers with several frames and ends: everything arrives and the helper ends by itself with 0
  out.raw = await new Promise((resolve) => {
    const s = K.connect(N.raw, { expectedSid: A.server }); const got = []; let who = null; const t = setTimeout(() => resolve({ timed_out: true }), 20_000)
    s.on('error', () => {}); s.on('data', (d) => got.push(d)); s.once('connect', () => { who = serverIdentityOf(s); s.write(Buffer.from('go')) })
    s.once('close', () => { clearTimeout(t); const b = Buffer.concat(got); resolve({ server: who, bytes: b.length, sha256: sha256(b), exit: s.child?.exitCode ?? null, code: s.code }) })
  })
  const r = await runAcceptance({ envelope: ready.grant, calls: CALLS, connect: (e, o) => { const s = Q.connect(e, o); s.on('error', () => {}); return s }, identityOf: serverIdentityOf, endpoint: N.acc, expectedSid: A.server, timeoutMs: 20_000 })
  out.acceptance = { complete: r.record.complete, service: r.record.service, calls: r.record.calls.map((c) => ({ outcome: c.outcome, code: c.code ?? null, transport_code: c.transport_code ?? null, served_by: c.receipt?.served_by?.sid ?? null })), body_sha256: r.bodies[0] ? bodySha(r.bodies[0]) : null }

  go('lists'); await take(C, 'server', 'lists-made'); out.lists = []
  for (const [id] of LIST_CASES) out.lists.push({ id, ...(await attempt(N.list(id), A.server)) })
  go('lists-asked'); await take(C, 'server', 'lists-got')

  go('take-1'); await take(C, 'stranger', 'took-1'); go('start-1'); await take(C, 'server', 'started-1'); out.name_taken_before = await attempt(N.name, A.server)
  go('drop-1'); await take(C, 'stranger', 'dropped-1'); go('start-2'); await take(C, 'server', 'started-2'); out.name_served = await request(N.name, A.server)
  go('join'); await take(C, 'stranger', 'joined'); out.name_still_served = await request(N.name, A.server)
  go('take-2'); await take(C, 'stranger', 'trying'); go('restart'); await take(C, 'server', 'started-3', 90_000); out.name_taken_in_restart = await attempt(N.name, A.server)
  go('drop-2'); await take(C, 'stranger', 'dropped-2')
  put(C, 'client', 'result', out); go('end'); await take(C, 'server', 'result')
}

// ------------------------------------------------------------------ the judge (pure)
/** Everything the three roles and the block saved below `dir`: {config, host, server, client, stranger}. The policies are left out: they decide nothing. */
export function collect(dir) {
  const all = { config: JSON.parse(readFileSync(path.join(dir, 'config.json'), 'utf8')), host: existsSync(path.join(dir, 'host.json')) ? JSON.parse(readFileSync(path.join(dir, 'host.json'), 'utf8').replace(/^\uFEFF/, '')) : null }
  for (const role of ['server', 'client', 'stranger']) all[role] = Object.fromEntries(readdirSync(path.join(dir, role)).filter((f) => /^[a-z0-9-]+\.json$/.test(f) && f !== 'ready.json').map((f) => [f.slice(0, -5), JSON.parse(readFileSync(path.join(dir, role, f), 'utf8'))]))
  const s = path.join(dir, 'stranger', 'ready.json'); if (existsSync(s)) all.stranger.ready = JSON.parse(readFileSync(s, 'utf8'))
  return all
}
/** Owner, protection and sorted entries of an access list in text form; a pipe without a list has none of them (Windows then reports the owner only). */
const shape = (t) => { const m = /^O:(S-1-[0-9-]+)(?:D:(P?)(.*))?$/.exec(String(t).replace('D:NO_ACCESS_CONTROL', '')); return m ? [m[1], m[2] ?? null, [...(m[3] ?? '').toLowerCase().matchAll(/\([^)]*\)/g)].map((x) => x[0]).sort()] : null }
const sameList = (a, b) => shape(a) !== null && same(shape(a), shape(b))
const line = (code) => `{"error":"${code}"}\n`
const count = (h) => (plain(h) ? Object.values(h).reduce((n, v) => n + v, 0) : 0)
/** The host part (H-1): `host` = {privileges:{<name>:[<sid>..]}, accounts:[{name, sid, policy_sid, user}], groups:{<sid of a local group>:[<sid of a member>..]}, services:[{name, sid}]}; policy_sid = the account's SID in the
 *  owner's REAL signed policy, user = Windows lists it as a local user. Returns [id, ok, observed] rows. */
export function hostChecks(host, throwaway) {
  const h = plain(host) ? host : {}; const G = plain(h.groups) ? h.groups : {}; const members = (g) => (Array.isArray(G[g]) ? G[g] : [])
  const accounts = (Array.isArray(h.accounts) ? h.accounts : []).map((a) => ({ ...a, groups: Object.keys(G).filter((g) => members(g).includes(a?.sid)) })); const P = plain(h.privileges) ? h.privileges : {}; const services = Array.isArray(h.services) ? h.services : []
  const wellFormed = accounts.every((a) => SID_RE.test(String(a.sid)) && a.sid === a.policy_sid && a.user === true)
  const groupsRead = members(ADMINS).length > 0 && Object.hasOwn(G, 'S-1-5-32-545') && Object.entries(G).every(([g, m]) => /^S-1-[0-9-]+$/.test(g) && Array.isArray(m) && m.every((x) => /^S-1-[0-9-]+$/.test(String(x)))) // somebody is always an administrator: an empty reading is a failed one
  const held = []; for (const p of FORBIDDEN_PRIVILEGES) for (const s of Array.isArray(P[p]) ? P[p] : []) { if (!/^S-1-[0-9-]+$/.test(String(s))) { held.push(`${p}: ${s} is no number`); continue } if (EVERY_SIGN_IN.includes(s)) held.push(`${p}: ${s}`); for (const a of accounts) if (a?.sid === s || a?.groups?.includes?.(s)) held.push(`${p}: ${a.name}`) }
  // SeImpersonatePrivilege and SeRestorePrivilege are never empty on a real Windows: an empty reading is a failed reading
  const read = ['SeImpersonatePrivilege', 'SeRestorePrivilege', 'SeDebugPrivilege'].every((p) => Array.isArray(P[p]) && P[p].includes(ADMINS)) && FORBIDDEN_PRIVILEGES.every((p) => P[p] === undefined || Array.isArray(P[p]))
  const sids = accounts.map((a) => a?.sid); const asService = services.filter((s) => sids.includes(s?.sid) || !/^S-1-[0-9-]+$/.test(String(s?.sid))).map((s) => String(s?.name))
  return [['host.every_real_account_was_looked_at', wellFormed && same(accounts.map((a) => a?.name).sort(), [...REAL_ACCOUNTS]) && new Set(sids).size === REAL_ACCOUNTS.length && !sids.some((s) => throwaway.includes(s)), accounts.map((a) => a?.name)],
    ['host.groups_were_readable', groupsRead, { groups: Object.keys(G).length, administrators: members(ADMINS).length }],
    ['host.user_rights_were_readable', read, Object.fromEntries(FORBIDDEN_PRIVILEGES.map((p) => [p, P[p] ?? null]))],
    ['host.no_real_account_holds_a_forbidden_privilege', read && groupsRead && accounts.length > 0 && held.length === 0, held],
    ['host.no_real_account_is_an_administrator', groupsRead && accounts.length > 0 && accounts.every((a) => !a.groups.includes(ADMINS)), accounts.filter((a) => a?.groups?.includes?.(ADMINS)).map((a) => a.name)],
    ['host.no_windows_service_runs_as_a_real_account', accounts.length > 0 && services.length >= 20 && asService.length === 0, { services: services.length, bad: asService }]]
}
/** @returns {{ok:boolean, checks:{id:string, ok:boolean, observed:any}[]}} */
export function judge(all) { try { return judged(all) } catch { return { ok: false, checks: [{ id: 'reports.malformed', ok: false, observed: null }] } } }
function judged(all) {
  const checks = []; const add = (id, ok, observed) => checks.push({ id, ok: ok === true, observed: observed ?? null })
  const C = all?.config; if (configProblems(C).length) return { ok: false, checks: [{ id: 'config', ok: false, observed: configProblems(C) }] }
  const A = C.accounts; const S = plain(all.server) ? all.server : {}; const X = plain(all.stranger) ? all.stranger : {}; const c = plain(all.client?.result) ? all.client.result : {}; const s = plain(S.result) ? S.result : {}
  const genuine = (w) => plain(w) && w.server_sid === A.server && w.server_proof === SERVER_PROOF
  const F = { server: S.facts, client: all.client?.facts, stranger: X.facts }
  // the sign-ins: three accounts, three sign-ins, of the real kinds, all of them ordinary
  add('signin.accounts', Object.keys(A).every((k) => F[k]?.sid === A[k]), Object.fromEntries(Object.entries(F).map(([k, f]) => [k, f?.sid])))
  add('signin.three_different_sign_ins', Object.values(F).every((f) => /^S-1-5-5-\d+-\d+$/.test(String(f?.logon))) && new Set(Object.values(F).map((f) => f?.logon)).size === 3, Object.values(F).map((f) => f?.logon))
  const inG = (f, g) => Array.isArray(f?.groups) && f.groups.includes(g)
  add('signin.server_and_stranger_are_tasks', [F.server, F.stranger].every((f) => inG(f, BATCH) && !inG(f, INTERACTIVE)), [F.server?.groups, F.stranger?.groups])
  add('signin.client_was_started_with_a_password', inG(F.client, INTERACTIVE) && !inG(F.client, BATCH), F.client?.groups)
  add('signin.none_is_service_or_administrator', Object.values(F).every((f) => Array.isArray(f?.groups) && !inG(f, SERVICE) && !inG(f, ADMINS)), null)
  add('signin.no_forbidden_privilege', Object.values(F).every((f) => Array.isArray(f?.privileges) && f.privileges.includes('SeChangeNotifyPrivilege') && !f.privileges.some((p) => FORBIDDEN_PRIVILEGES.includes(p))), Object.values(F).map((f) => f?.privileges))
  // the control: the helper before doc 92 fails here, on the same pipe the new one uses
  add('control.old_helper_may_not_query_the_service', c.old_helper?.exit === 2 && c.old_helper.stdout === line('PIPE.SERVER_NOT_QUERYABLE'), c.old_helper)
  // the genuine service
  const answered = (r, tag) => r?.ok === true && r.status === 200 && r.body_sha256 === bodySha(reply(tag)) && r.bytes > 65536 && genuine(r.server)
  add('request.large_answer_from_the_proven_service', answered(c.request, 'ctl'), c.request)
  add('request.answered_again_after_the_old_helper', answered(c.request_after, 'ctl'), c.request_after)
  add('request.only_the_two_requests_reached_the_handler', s.ctl_calls === 2, s.ctl_calls)
  add('raw.several_frames_and_a_clean_end', genuine(c.raw?.server) && c.raw.bytes === RAW_BYTES && c.raw.sha256 === sha256(rawAnswer()) && c.raw.exit === 0 && c.raw.code === null, c.raw)
  add('raw.service_measured_the_client', Array.isArray(s.raw_clients) && s.raw_clients.length === 1 && s.raw_clients[0]?.client_sid === A.client && s.raw_received === 2, { clients: s.raw_clients, received: s.raw_received })
  const row = c.acceptance?.calls?.[0]
  add('acceptance.complete_and_bound_to_the_service', c.acceptance?.complete === true && c.acceptance.calls.length === 1 && row.outcome === 'answered' && row.served_by === A.server && c.acceptance.service?.measured_sid === A.server && c.acceptance.service.expected_sid === A.server
    && c.acceptance.service.measured_by === SERVER_PROOF && c.acceptance.body_sha256 === bodySha(reply('acceptance')), c.acceptance)
  add('acceptance.the_service_recorded_it', s.acceptance_calls === 1 && Array.isArray(s.evidence) && s.evidence.length === 1 && s.evidence[0]?.outcome === 'answered', s.evidence)
  // a wrong expected account: refused, and the service saw a client that never said hello (the old helper did the same)
  const NAMED = 'PIPE.SERVER_NOT_EXPECTED_ACCOUNT'; const refused = (a, code) => a?.authenticated === false && a.code === code
  add('wrong_account.refused', refused(c.wrong_account, NAMED), c.wrong_account)
  add('wrong_account.request_is_never_sent', c.wrong_account_request?.ok === false && c.wrong_account_request.code === 'TRANSPORT.PEER_NOT_VERIFIED' && c.wrong_account_request.server === null, c.wrong_account_request)
  add('service.refusals_are_exactly_the_clients_without_hello', same(s.refusals, { ctl: Array(3).fill('PIPE.CLIENT_NO_HELLO'), raw: [], acc: [], name: [] }), s.refusals)
  add('service.still_alive_at_the_end', same(s.alive, { ctl: true, raw: true, acc: true }), s.alive)
  // pipes of the right account with another list
  const by = (l, id) => { const r = Array.isArray(l) ? l.filter((x) => x?.id === id) : []; return r.length === 1 ? r[0] : null }
  for (const [id, list, code, bytes] of LIST_CASES) { const m = by(S['lists-made']?.made, id); const a = by(c.lists, id); const g = by(S['lists-got']?.got, id); add(`list.${id}`, m?.error === 0 && sameList(m.sddl, list(A.server, A.client, A.stranger)) && (code === null ? a?.authenticated === true && a.code === null : refused(a, code)) && g?.connected === true && g.ended === true && g.bytes === bytes, { made: m, asked: a, got: g }) }
  // the third account
  const denied = (t, n) => t?.made === 0 && count(t.errors) === n
  add('stranger.cannot_name_the_service_as_owner', denied(X.ready?.forged_owner, 3) && same(X.ready.forged_owner.errors, { 1307: 3 }), X.ready?.forged_owner) // 1307 = ERROR_INVALID_OWNER
  const owns = (t) => t?.error === 0 && sameList(t.sddl, genuineSddl(A.server, A.client).replace(`O:${A.server}`, `O:${A.stranger}`))
  add('squat.before_the_start_the_service_refuses', owns(X['took-1']) && S['started-1']?.ok === false && S['started-1'].code === 'PIPE.NAME_SQUATTED_OR_INVALID', { took: X['took-1'], service: S['started-1'] })
  add('squat.before_the_start_the_client_refuses', refused(c.name_taken_before, NAMED) && same(X['dropped-1'], { connected: true, bytes: 0, ended: true }), { client: c.name_taken_before, stranger: X['dropped-1'] })
  add('squat.afterwards_the_service_works', S['started-2']?.ok === true && answered(c.name_served, 'name'), c.name_served)
  add('stranger.cannot_add_an_instance', denied(X.joined?.instances, 20) && same(X.joined.instances.errors, { 5: 20 }), X.joined?.instances) // 5 = ERROR_ACCESS_DENIED
  add('stranger.cannot_open_the_pipe', X.joined?.entered?.exit === 2 && X.joined.entered.stdout === line('PIPE.SERVER_ACCESS_DENIED'), X.joined?.entered)
  add('stranger.the_service_answers_on', answered(c.name_still_served, 'name') && s.name_calls === 2, { client: c.name_still_served, calls: s.name_calls })
  add('squat.in_a_restart_the_stranger_waits_for_the_name', owns(X['took-2']) && X['took-2'].tries > 0 && count(X['took-2'].errors) === X['took-2'].tries && Object.keys(X['took-2'].errors ?? {}).every((e) => ['5', '231'].includes(e)), X['took-2'])
  add('squat.in_a_restart_the_service_refuses', S['started-3']?.ok === false && S['started-3'].code === 'PIPE.NAME_SQUATTED_OR_INVALID', S['started-3'])
  add('squat.in_a_restart_the_client_refuses', refused(c.name_taken_in_restart, NAMED) && same(X['dropped-2'], { connected: true, bytes: 0, ended: true }), { client: c.name_taken_in_restart, stranger: X['dropped-2'] })
  add('roles.none_failed', [S, X, all.client].every((r) => plain(r) && !('failed' in r)), { server: S.failed, client: all.client?.failed, stranger: X.failed })
  for (const [id, ok, observed] of hostChecks(all.host, Object.values(A))) add(id, ok, observed)
  return { ok: checks.every((x) => x.ok), checks }
}

// ------------------------------------------------------------------ main
const ROLES = Object.freeze({ server: runServer, client: runClient, stranger: runStranger })
const verdict = (dir) => { const all = collect(dir); const r = judge(all); console.log(JSON.stringify({ verdict: r.ok ? 'PASS' : 'FAIL', helper_sha256: all.config?.helper?.sha256 ?? null, checks: r.checks.length, failed: r.checks.filter((c) => !c.ok).map((c) => c.id) })); return r }
async function main([mode, file, ...rest]) {
  if (rest.length || !absWin(file) || !(mode === 'judge' || Object.hasOwn(ROLES, mode))) { console.error('usage: see header'); return 2 }
  if (mode === 'judge') return verdict(file).ok ? 0 : 1
  if (process.platform !== 'win32') { console.error('ACCOUNTS.WINDOWS_ONLY'); return 2 }
  const C = JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, '')); const p = configProblems(C); if (p.length) { console.error(p.join(' ')); return 2 }
  const said = (e) => { const code = typeof e?.code === 'string' && /^[A-Z][A-Z0-9_.]{2,80}$/.test(e.code) ? e.code : 'ACCOUNTS.INTERNAL'; try { put(C, mode, 'failed', { code, at: String(e?.stack ?? '').split('\n')[1]?.trim().slice(0, 200) ?? null, tool: e?.tool ? String(e.tool).replace(/\s+/g, ' ').replace(/[^\x20-\x7e]/g, '?').slice(0, 600) : null }) } catch { /* the others end by their own limits */ } return code }
  const limit = setTimeout(() => { said(fail('ACCOUNTS.TOOK_TOO_LONG')); process.exit(4) }, mode === 'client' ? 280_000 : 540_000); limit.unref()
  try { await ROLES[mode](C) } catch (e) { const code = said(e); if (mode !== 'client') { console.error(code); return 3 } }
  if (mode !== 'client') return 0
  await sleep(1500); const r = verdict(C.dir); put(C, 'client', 'judged', r); return r.ok ? 0 : 1 // a little time for the other roles to write their last file
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) { const code = await main(process.argv.slice(2)); process.exit(code) }
export { ROLES, put, randomBytes }
