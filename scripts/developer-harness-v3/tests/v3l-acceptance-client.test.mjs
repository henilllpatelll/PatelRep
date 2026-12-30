// Gamma E-13 — the INDEPENDENT ACCEPTANCE CLIENT and the services' acceptance surfaces (design brief 8a3f64b2…, six required corrections). Disposable fixtures only: synthetic signed policies with a synthetic
// owner root, the fake GitHub of the simulated world, the inert worker, a fake Telegram, the pipe-helper STUB kernel. No live acceptance (C-19) is performed or claimed. Matrix: the seven gates; negatives: wrong
// peer (controller, service account, unprovisioned), scope (operation / resource / bound / production effects), stale, replayed and mismatched grants and calls, wrong deployment identity and pins, incomplete
// evidence; durable replay refusal across restart, cancellation and failure; the service's own evidence; and, separately, the INACTIVE production layer still refuses.
import { OPEN } from './support/open-admission.mjs'
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { generateKeyPairSync, randomBytes, sign } from 'node:crypto'
import { mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { ACCEPTANCE_FRAME_BYTES, ACCEPTANCE_GATES, ACCEPTANCE_NOTICE, NEVER_ACCEPTED_ROLES, acceptanceScope, deploymentIdentity, grantMessage, grantTemplate, isAcceptanceTask } from '../transports/acceptance-scope.mjs'
import { AcceptanceCallStore, createAcceptanceService, serveAcceptance } from '../transports/acceptance-service.mjs'
import { runAcceptance } from '../ops/acceptance/acceptance-client.mjs'
import { checkAcceptanceEvidence } from '../ops/acceptance/acceptance-evidence.mjs'
import { createReaderAcceptanceHandlers } from '../transports/reader/reader-acceptance.mjs'
import { createNotifierHandlers } from '../transports/notifier/telegram-notifier.mjs'
import { createSupervisorHandlers } from '../transports/supervisor/supervisor-handlers.mjs'
import { liveAuthorityFromPolicy } from '../orchestrator/live/policy-authority.mjs'
import { verifyRemoteObservation } from '../orchestrator/delivery/observation.mjs'
import { observeEffect } from '../orchestrator/delivery/effect-subjects.mjs'
import { LIVE_PORTS, createLivePort } from '../orchestrator/live/adapter-ports.mjs'
import { GATES, liveExecutionAllowed } from '../orchestrator/activation-gates.mjs'
import { composeLive } from '../orchestrator/live/live-launcher.mjs'
import { GENERATION_DOMAIN, verifyGenerationToken } from '../orchestrator/exclusion/generation.mjs'
import { canonicalize, digestOf } from '../lib/canonical.mjs'
import { FRAME_VERSION, FrameDecoder, encodeFrame } from '../transports/frame.mjs'
import { createPipeConnector, pipeClientVerifier, servePipe, servePipeAccountService, serverIdentityOf } from '../transports/pipe-helper.mjs'
import { accountEndpoint } from '../transports/ipc-client.mjs'
import { createGitHubClient } from '../transports/github/github-client.mjs'
import { createReaderHandlers, pullBodyDigest } from '../transports/github/reader-handlers.mjs'
import { bodyForDigest } from '../transports/github/broker-handlers.mjs'
import { prepareAcceptanceGrant } from './support/acceptance-grant.mjs'
import { makeSignedPolicy, sid } from './support/signed-policy.mjs'
import { kernelPipeStub } from './support/pipe-stub.mjs'
import { inertWorker } from './support/inert-worker.mjs'
import { rh, api, st, stopped } from './d37-helpers.mjs'
import { attachLiveReader } from './support/live-release-reader.mjs'
import { MILESTONES, ceilingAllows, classOf, portsWithinCeiling } from '../orchestrator/milestones.mjs'

const V3 = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const tmp = (p) => mkdtempSync(path.join(os.tmpdir(), p)); const BASE = 'c'.repeat(40); const NOW = Date.parse('2026-12-02T00:00:00Z'); const ACC = sid(15); const CTRL = sid(1)
const CLEAN = []; after(async () => { for (const f of CLEAN.reverse()) { try { await f() } catch { /* best effort */ } } })
const signGrant = (grant, root, keyId) => ({ grant, signature: { alg: 'ed25519', key_id: keyId, value: sign(null, grantMessage(grant), root.privateKey).toString('base64') } })
/** an in-process connection pair: the service sees `clientSid` as the measured client, the client sees `serverSid` as the measured server */
function pair(service, { clientSid = ACC, serverSid }) {
  const ids = new WeakMap(); const servers = new WeakMap()
  const connect = () => {
    const c = new EventEmitter(); const s = new EventEmitter(); let open = true
    c.write = (b) => { if (open) setImmediate(() => s.emit('data', Buffer.from(b))); return true }; c.destroy = () => { if (open) { open = false; setImmediate(() => { s.emit('close'); c.emit('close') }) } }
    s.end = (b) => { if (b && open) setImmediate(() => c.emit('data', Buffer.from(b))); setImmediate(() => c.destroy()) }; s.destroy = () => c.destroy()
    ids.set(s, { client_sid: clientSid }); servers.set(c, { server_sid: serverSid, server_proof: 'pipe-owner-and-access-list' }); service.handleConnection(s); setImmediate(() => c.emit('connect')); return c
  }
  return { connect, identify: (s) => ids.get(s) ?? null, identityOf: (c) => servers.get(c) ?? null }
}
/** a service acceptance surface over `handlers` for `role`, under the signed policy `S` (identity measured by the pair) */
function surface({ S, A, role, handlers = {}, extraHandlers = {}, clientSid = ACC, clock = () => NOW, storeFile = path.join(tmp('v3l-store-'), 'calls.sqlite'), resourceGuard = null }) {
  const store = new AcceptanceCallStore(storeFile); CLEAN.push(() => store.close())
  let ident = null; const service = createAcceptanceService({ authority: A, policy: S.policy, role, handlers, extraHandlers, store, baseline: BASE, identify: (c) => ident(c), clock, resourceGuard })
  const p = pair(service, { clientSid, serverSid: A.provisioning.roles[role].sid }); ident = p.identify; return { ...p, store, service, storeFile }
}
const grantFor = ({ S, A, gate, calls, over = {}, now = NOW, signer = null }) => signGrant({ ...prepareAcceptanceGrant({ gate, calls, baseline: BASE, authority: A, notBefore: now - 60_000, notAfter: now + 3_600_000 }), ...over }, signer?.root ?? S.root, signer?.keyId ?? S.trustRoot.key_id)
async function accept({ S, A, gate, calls, surf, over = {}, now = NOW, signer = null }) {
  const env = grantFor({ S, A, gate, calls, over, now, signer })
  const r = await runAcceptance({ envelope: env, calls, connect: surf.connect, identityOf: surf.identityOf, endpoint: 'in-process', expectedSid: A.provisioning.roles[ACCEPTANCE_GATES[gate].role].sid, clock: () => now })
  return { ...r, envelope: env }
}
/** ONE raw request frame straight to the service (the client's own checks bypassed: the SERVICE is what is under test); resolves the answer frame, or null when the connection closed without one */
function raw(surf, frame, { abortAfterMs = null } = {}) {
  const c = surf.connect(); const dec = new FrameDecoder(4 * 1024 * 1024)
  return new Promise((resolve) => {
    c.on('data', (d) => { const fs = dec.push(d); if (fs.length) resolve(fs[0]) }); c.on('close', () => resolve(null))
    c.once('connect', () => { c.write(encodeFrame(frame, ACCEPTANCE_FRAME_BYTES)); if (abortAfterMs !== null) setTimeout(() => c.destroy(), abortAfterMs) })
  })
}
const frame = (env, i, call, over = {}) => ({ v: FRAME_VERSION, type: 'acceptance_request', id: `r${i}-${randomBytes(3).toString('hex')}`, gate: env.grant.gate, port: call.port, op: call.op, args: call.args, call_index: i, grant: env, ...over })
const signed = (o = {}) => { const S = makeSignedPolicy(o); assert.ok(S.policy, S.problems?.join()); return { S, A: liveAuthorityFromPolicy(S.policy).authority } }
const codeOf = (r) => r.record.calls.at(-1).code

test('E-13 scope: seven gates, each bound to its service role; no production effect (publisher, merger, releaser, recovery, controller-local) is reachable from any gate; resources are REQUIRED, never defaulted', () => {
  assert.deepEqual(Object.keys(ACCEPTANCE_GATES).sort(), ['G-INTENT-EVALUATOR', 'G-LIVE-ADAPTER', 'G-LIVE-RECOVERY-ADAPTERS', 'G-MERGE-STRATEGY-VERIFIED', 'G-PRODUCTION-READER', 'G-REMOTE-READER', 'G-TELEGRAM-LIVE'])
  for (const [gate, g] of Object.entries(ACCEPTANCE_GATES)) for (const [port, ops] of Object.entries(g.ops)) for (const op of Object.keys(ops)) {
    const sc = acceptanceScope(gate, port, op); assert.ok(sc, `${gate} ${port}.${op}`); assert.ok(!NEVER_ACCEPTED_ROLES.includes(sc.role))
    if (port !== 'acceptance_reader') { assert.equal(LIVE_PORTS[port].role, g.role); if (sc.effect === 'write') assert.ok(['worker_supervisor', 'notifier'].includes(g.role), `${gate}: writes only on the disposable worker or the one owner notice`) }
    assert.equal(sc.exclusive, g.role === 'worker_supervisor' && sc.effect === 'write', `${gate} ${port}.${op}: every worker write needs the worker's own exclusivity`)
  }
  // doc 94: the service asks the ceiling by GATE, so no gate may hold an operation of a later milestone than its own
  const rank = (c) => MILESTONES.indexOf(c); assert.deepEqual(Object.keys(ACCEPTANCE_GATES).filter((g) => !ceilingAllows('gate', g)).sort(), ['G-MERGE-STRATEGY-VERIFIED', 'G-PRODUCTION-READER'])
  for (const [gate, g] of Object.entries(ACCEPTANCE_GATES)) for (const [port, ops] of Object.entries(g.ops)) for (const op of Object.keys(ops)) if (port !== 'acceptance_reader') assert.ok(rank(classOf('port', port, op)) >= 0 && rank(classOf('port', port, op)) <= rank(classOf('gate', gate)), `${gate} ${port}.${op}`)
  // the same question for the port operation itself: every call of a gate within the ceiling is within it too (so the check can never refuse today), and the check is asked for every call but the acceptance reader's (it has no class)
  for (const [gate, g] of Object.entries(ACCEPTANCE_GATES)) if (ceilingAllows('gate', gate)) for (const [port, ops] of Object.entries(g.ops)) for (const op of Object.keys(ops)) assert.equal(port === 'acceptance_reader' ? classOf('port', port, op) === null : ceilingAllows('port', port, op), true, `${gate} ${port}.${op}`)
  assert.match(readFileSync(new URL('../transports/acceptance-scope.mjs', import.meta.url), 'utf8').replace(/\/\/.*$/gm, ''), /const sc = acceptanceScope\(gate, c\.port, c\.op\); if \(!sc\) return 'ACCEPTANCE\.OP_NOT_IN_GATE'\s+if \(c\.port !== 'acceptance_reader' && !ceilingAllows\('port', c\.port, c\.op\)\) return 'MILESTONE\.ABOVE_CEILING'/, 'every call is asked the ceiling of its port operation')
  for (const [port, p] of Object.entries(LIVE_PORTS)) if (NEVER_ACCEPTED_ROLES.includes(p.role)) for (const op of Object.keys(p.ops)) for (const gate of Object.keys(ACCEPTANCE_GATES)) assert.equal(acceptanceScope(gate, port, op), null, `${gate}: ${port}.${op}`)
  const T = 'dh3-acceptance-0123abcd'; const ok = (gate, port, op, a) => acceptanceScope(gate, port, op).ok(a)
  assert.equal(ok('G-LIVE-ADAPTER', 'session_execution', 'run_unit', { task_id: 'task-prod-1', execution_id: 'x1', stage: 'implementing' }), false, 'a production task is out of scope')
  assert.equal(ok('G-LIVE-ADAPTER', 'worker_lifecycle', 'worker_attestation', {}), false, 'the attestation names the disposable task (a missing task is never in scope)')
  assert.equal(ok('G-LIVE-ADAPTER', 'worker_lifecycle', 'worker_attestation', { task_id: T }), true)
  assert.equal(ok('G-LIVE-ADAPTER', 'session_execution', 'run_unit', { task_id: T, execution_id: 'dh3-acceptance-99999999-x1', stage: 'implementing' }), false, 'an execution of ANOTHER acceptance task')
  assert.equal(ok('G-LIVE-ADAPTER', 'session_execution', 'run_unit', { task_id: T, execution_id: `${T}-x1`, stage: 'implementing' }), true)
  assert.equal(ok('G-LIVE-RECOVERY-ADAPTERS', 'worker_lifecycle', 'stop_worker', { task_id: T }), false, 'a worker-wide operation takes exactly no arguments')
  assert.equal(ok('G-LIVE-RECOVERY-ADAPTERS', 'worker_lifecycle', 'terminate_session', { execution_id: 'prod-x1' }), false)
  assert.equal(isAcceptanceTask('task-prod-1'), false); assert.equal(isAcceptanceTask(T), true)
})

test('E-13 reader gates G-REMOTE-READER, G-PRODUCTION-READER, G-MERGE-STRATEGY-VERIFIED, G-INTENT-EVALUATOR: the reader\'s OWN reads and its own signed observation through the acceptance surface; evidence binds baseline, R1, pins, principal, measured service SID, exact inputs, acquisitions and outcomes; the controller ledger is untouched', async () => {
  const h = await rh({ prod: { v3Mode: true } }); const a = api(h)
  for (let i = 0; i < 1200 && st(h, a) !== 'merged' && !stopped(h, a); i += 1) { const x = await h.engine.tick(); const y = await h.delivery.tick(); const z = await h.merge.tick(); if (!x.progressed && !y.progressed && !z.progressed) h.clock.advance(5 * 60_000) }
  const live = attachLiveReader(h); CLEAN.push(() => h.close())
  const { S, A } = signed(); const extra = createReaderAcceptanceHandlers({ reader: live.reader, refresh: () => live.remote.refresh(), issuer: live.issuer })
  const surf = surface({ S, A, role: 'delivery_verifier', handlers: live.reader.handlers, extraHandlers: extra })
  const intents = () => h.ledger.db.prepare('SELECT COUNT(*) c FROM action_intents').get().c; const before = intents()
  const r1 = await accept({ S, A, gate: 'G-REMOTE-READER', surf, calls: [{ port: 'remote_reader', op: 'read_view', args: {} }, { port: 'release_range', op: 'read_main', args: {} }] })
  assert.equal(r1.record.complete, true, JSON.stringify(r1.record.calls)); assert.equal(r1.record.service.measured_sid, A.provisioning.roles.delivery_verifier.sid); assert.match(r1.record.calls[0].acquisition.id, /^acq-[0-9a-f]{32}$/)
  const id = deploymentIdentity(A); for (const k of Object.keys(id)) assert.equal(r1.record[k], id[k], k); assert.equal(r1.record.baseline, BASE); assert.equal(r1.record.principal_sid, ACC)
  assert.ok(r1.record.calls.every((c) => c.receipt.served_by.sid === A.provisioning.roles.delivery_verifier.sid && c.receipt.policy_revision === A.revision), 'every outcome receipted by the measured service')
  // G-REMOTE-READER correction: the live view carries the PR metadata the delivery rules compare, exactly as the publisher wrote it
  const pr = r1.bodies[0].view.prs.find((x) => x.number === h.github.s.prs[0].number); const simPr = h.github.s.prs[0]
  assert.ok(pr && typeof simPr.title === 'string' && /^[0-9a-f]{64}$/.test(simPr.body_digest)); assert.equal(pr.title, simPr.title); assert.equal(pr.body_digest, simPr.body_digest)
  // gates above the milestone ceiling (doc 94 test 7): a correct owner-signed grant is refused and nothing runs; what these reads answer is asked at the reader's own handlers
  const ctx = { signal: new AbortController().signal }; const PR = live.reader.handlers.production_reader
  for (const [gate, calls] of [['G-PRODUCTION-READER', [{ port: 'production_reader', op: 'read_runs', args: {} }]], ['G-PRODUCTION-READER', [{ port: 'remote_reader', op: 'read_view', args: {} }]], ['G-MERGE-STRATEGY-VERIFIED', [{ port: 'acceptance_reader', op: 'read_merge_strategy', args: {} }]]]) {
    const r = await accept({ S, A, gate, surf, calls }); assert.deepEqual([r.record.complete, codeOf(r)], [false, 'MILESTONE.ABOVE_CEILING'], gate); assert.deepEqual(surf.store.rows(r.envelope.grant.grant_id), [], 'no call was consumed')
  }
  assert.equal((await PR.read_runs({}, ctx)).status, 200); const seen = (await PR.read_runtime({}, ctx)).body.identities.api; assert.deepEqual([seen.url, seen.reachable, seen.identity.environment], ['https://api.sim.invalid/identity', true, 'production'], 'a reachable address is named too')
  assert.equal((await live.reader.handlers.remote_reader.read_view({}, ctx)).body.view.production_unreachable, false, 'the COMPLETE production model was read')
  const strategy = async () => (await extra.read_merge_strategy({}, ctx)).body.verdict; assert.deepEqual(await strategy(), { ok: true, problems: [], ruleset_id: 17358515 })
  live.world.faults.bypassActorsHidden = true; const hidden = await strategy()
  assert.equal(hidden.ok, false, 'a fact the credential cannot see is never defaulted'); assert.ok(hidden.problems.some((p) => /BYPASS_ACTORS/.test(p))); live.world.faults.bypassActorsHidden = false
  const r4 = await accept({ S, A, gate: 'G-INTENT-EVALUATOR', surf, calls: [{ port: 'acceptance_reader', op: 'observe_main', args: {} }] })
  assert.equal(r4.record.complete, true); const env = r4.bodies[0].observation; const v = verifyRemoteObservation(env, { policy: h.policy, now: h.clock.now(), expect: { subject: 'ref:main' } })
  assert.equal(v.ok, true, 'an AUTHENTICATED observation by the reader key'); assert.equal(v.observation.state, 'present'); assert.equal(r4.record.calls[0].acquisition.id, env.payload.read_id)
  assert.equal(intents(), before, 'non-actionable: no intent, no effect on the controller ledger')
  const extraArgs = await raw(surf, frame(grantFor({ S, A, gate: 'G-INTENT-EVALUATOR', calls: [{ port: 'acceptance_reader', op: 'observe_main', args: { subject: 'delivery:x' } }] }), 0, { port: 'acceptance_reader', op: 'observe_main', args: { subject: 'delivery:x' } }))
  assert.equal(extraArgs.code, 'READER.ARGS_REFUSED:OBSERVE_MAIN', 'the reader decides what it observes: no caller-chosen subject')
})

test('E-13 G-REMOTE-READER correction: the live reader reports each PR\'s title and the body digest ONLY for the publisher\'s exact body grammar, so metadata reconciliation reads present / absent / conflict as it does against the simulated reader', async () => {
  const R = 'acme/widgets'; const S40 = (n) => n.toString(16).padStart(40, '0'); const d1 = 'a'.repeat(64); const d0 = 'b'.repeat(64)
  const pulls = [{ number: 7, title: 'V3 delivery: x', body: bodyForDigest(d1) }, { number: 8, title: 'edited', body: `${bodyForDigest(d1)}human note\n` }, { number: 9, title: 'x'.repeat(2000), body: null }]
  const fetchImpl = async (url) => {
    const u = new URL(url); const q = u.pathname.replace(`/repos/${R}/`, ''); const ok = (b) => new Response(JSON.stringify(b), { status: 200, headers: { 'content-type': 'application/json' } })
    if (q === 'git/ref/heads/main') return ok({ object: { sha: S40(1) } }); if (q === 'git/matching-refs/heads/dh3') return ok([])
    if (q === 'pulls') return ok(Number(u.searchParams.get('page') ?? 1) > 1 ? [] : pulls.map((p) => ({ number: p.number, state: 'open', draft: false, title: p.title, body: p.body, head: { ref: `dh3/task-${p.number}`, sha: S40(p.number), repo: { full_name: R } }, base: { ref: 'main', repo: { full_name: R } }, user: { login: 'patelrep-v3-publisher[bot]' }, created_at: '2030-01-01T00:00:00Z', updated_at: '2030-01-01T00:00:00Z' })))
    if (q.endsWith('/runs')) return ok({ total_count: 0, workflow_runs: [] }); if (q.startsWith('contents/')) return ok({ type: 'file', sha: S40(7) })
    if (q === 'commits') return ok([{ sha: S40(1), parents: [], commit: { tree: { sha: S40(2) } } }])
    return new Response(JSON.stringify({ message: 'Not Found' }), { status: 404 })
  }
  const view = (await createReaderHandlers({ client: createGitHubClient({ repository: R, token: async () => 'ghs_x', fetchImpl }), fetchImpl }).buildView()).view
  const by = (n) => view.prs.find((p) => p.number === n)
  assert.deepEqual([by(7).title, by(7).body_digest], ['V3 delivery: x', d1]); assert.equal(by(8).body_digest, null, 'an edited body is never the publisher\'s digest'); assert.equal(by(9).title, null, 'an over-long title is null, never truncated')
  assert.equal(pullBodyDigest(bodyForDigest(d0)), d0); assert.equal(pullBodyDigest(bodyForDigest(d0).replace(/\n/g, '\r\n')), null)
  const meta = (number, title, digest) => observeEffect('update_pull_request_metadata', { number, title, body_digest: digest, from: { title: 'old', body_digest: d0 } }, view).state
  assert.equal(meta(7, 'V3 delivery: x', d1), 'present'); assert.equal(meta(8, 'edited', d1), 'conflict', 'a human-edited body is a conflict, never present'); assert.equal(meta(7, 'other', d1), 'conflict')
})

test('E-13 notifier gate G-TELEGRAM-LIVE: ONE static owner notice to the enrolled numeric private chat the notifier holds; the grant can neither choose the destination nor the text', async () => {
  const { S, A } = signed(); const dir = tmp('v3l-tg-'); const tokenFile = path.join(dir, 'bot.token'); writeFileSync(tokenFile, `123456789:${'A'.repeat(35)}`)
  const sent = []; const tg = async (url, o) => { sent.push({ url, body: JSON.parse(o.body) }); return new Response(JSON.stringify({ ok: true, result: { chat: { id: 4242 }, message_id: 7 } }), { status: 200 }) }
  const tgSurf = surface({ S, A, role: 'notifier', handlers: createNotifierHandlers({ botTokenFile: tokenFile, chatId: 4242, fetchImpl: tg }) })
  const n = { port: 'owner_notifier', op: 'send_notice', args: { text: ACCEPTANCE_NOTICE.text, dedupe_key: `acceptance-${randomBytes(8).toString('hex')}` } }
  const t = await accept({ S, A, gate: 'G-TELEGRAM-LIVE', surf: tgSurf, calls: [n] }); assert.equal(t.record.complete, true); assert.deepEqual(t.bodies[0], { delivered: true })
  assert.equal(sent.length, 1); assert.equal(sent[0].body.chat_id, 4242); assert.equal(sent[0].body.text, ACCEPTANCE_NOTICE.text); assert.ok(!JSON.stringify(t.record).includes('A'.repeat(35)), 'no token in the evidence')
  const two = await accept({ S, A, gate: 'G-TELEGRAM-LIVE', surf: tgSurf, calls: [n, { ...n, args: { ...n.args, dedupe_key: `acceptance-${randomBytes(8).toString('hex')}` } }] }); assert.equal(codeOf(two), 'ACCEPTANCE.CALL_BOUND_EXCEEDED', 'one notice per grant')
  const free = await accept({ S, A, gate: 'G-TELEGRAM-LIVE', surf: tgSurf, calls: [{ ...n, args: { ...n.args, text: 'free text' } }] }); assert.equal(codeOf(free), 'ACCEPTANCE.RESOURCE_OUT_OF_SCOPE')
  const dest = await accept({ S, A, gate: 'G-TELEGRAM-LIVE', surf: tgSurf, calls: [{ ...n, args: { ...n.args, chat_id: 1 } }] }); assert.equal(codeOf(dest), 'ACCEPTANCE.RESOURCE_OUT_OF_SCOPE', 'no caller-chosen destination')
  assert.equal(sent.length, 1, 'nothing else was sent')
})

test('5h B-2 the watch\'s counter of acceptance writes through the real acceptance surface: a granted write that runs counts once; the replay of a used call is refused before its handler and counts nothing, a read counts nothing', async () => {
  const f = inertWorker(); CLEAN.push(() => f.close?.()); const S = { policy: f.policy, root: f.root, trustRoot: { key_id: f.rootKeyId } }; const A = f.authority
  const sup = createSupervisorHandlers({ authority: f.authority, backend: f.backend, testPlan: { units: { 'unit-a': { argv: [process.execPath, '--version'], cwd: '.', timeout_ms: 60_000 } } }, custody: f.custody() })
  const wSurf = surface({ S, A, role: 'worker_supervisor', handlers: sup.worker_supervisor, resourceGuard: () => sup.acceptanceWindow(isAcceptanceTask) }); const T = `dh3-acceptance-${randomBytes(4).toString('hex')}`
  const write = { port: 'worker_lifecycle', op: 'ensure_worker', args: { task_id: T } }; const read = { port: 'worker_lifecycle', op: 'worker_liveness', args: {} }
  const env = grantFor({ S, A, gate: 'G-LIVE-ADAPTER', calls: [write, read] }); assert.equal(sup.lifecycle.acceptanceWrites(), 0)
  const first = await raw(wSurf, frame(env, 0, write)); assert.equal(first.type !== undefined && first.code === undefined, true, JSON.stringify(first).slice(0, 200)); assert.equal(sup.lifecycle.acceptanceWrites(), 1, 'the granted write ran: counted once'); assert.equal(sup.lifecycle.windowOpen(), false)
  for (let i = 0; i < 3; i += 1) { const again = await raw(wSurf, frame(env, 0, write)); assert.equal(typeof again.code, 'string', 'a used call is refused'); assert.equal(sup.lifecycle.acceptanceWrites(), 1, 'a replay never reaches its handler: the counter does not move'); assert.equal(sup.lifecycle.windowOpen(), false, 'and no window stays open') }
  const look = await raw(wSurf, frame(env, 1, read)); assert.equal(look.code, undefined, JSON.stringify(look).slice(0, 200)); assert.equal(sup.lifecycle.acceptanceWrites(), 1, 'a granted read does not count')
})

test('E-13 worker gates G-LIVE-ADAPTER and G-LIVE-RECOVERY-ADAPTERS: one bounded disposable session and every recovery adapter on a worker hosting ONLY acceptance work; the acceptance generation alone never reaches production work', async () => {
  const f = inertWorker(); CLEAN.push(() => f.close?.()); const S = { policy: f.policy, root: f.root, trustRoot: { key_id: f.rootKeyId } }; const A = f.authority
  const sup = createSupervisorHandlers({ authority: f.authority, backend: f.backend, testPlan: { units: { 'unit-a': { argv: [process.execPath, '--version'], cwd: '.', timeout_ms: 60_000 } } }, custody: f.custody() })
  // Gamma S8 (T1): the surface's guard OPENS the worker's exclusive acceptance window (held for the whole operation); `guard()` stays the read-only predicate
  const guard = () => sup.hostsOnly(isAcceptanceTask); const wSurf = surface({ S, A, role: 'worker_supervisor', handlers: sup.worker_supervisor, resourceGuard: () => sup.acceptanceWindow(isAcceptanceTask) })
  const T = `dh3-acceptance-${randomBytes(4).toString('hex')}`; const X = `${T}-x1`
  const unit = { task_id: T, execution_id: X, stage: 'implementing', model: 'claude-test', effort: null, prompt: 'do the work', resume: false, readonly: false, max_turns: null, timeout_ms: null }
  const adapter = [{ port: 'worker_lifecycle', op: 'ensure_worker', args: { task_id: T } }, { port: 'worker_lifecycle', op: 'worker_attestation', args: { task_id: T } }, { port: 'worker_lifecycle', op: 'worker_liveness', args: {} },
    { port: 'worker_git', op: 'prepare_worktree', args: { task_id: T, snapshot_ref: null, readonly: false } }, { port: 'worker_git', op: 'worktree_state', args: { task_id: T } }, { port: 'session_execution', op: 'run_unit', args: unit },
    { port: 'session_execution', op: 'checkpoint', args: { task_id: T, execution_id: X } }, { port: 'session_execution', op: 'stop_session', args: { task_id: T, execution_id: X } }, { port: 'session_execution', op: 'session_notes', args: { execution_id: X } }]
  const w = await accept({ S, A, gate: 'G-LIVE-ADAPTER', surf: wSurf, calls: adapter }); assert.equal(w.record.complete, true, JSON.stringify(w.record.calls.map((c) => [c.op, c.outcome, c.code])))
  const att = w.bodies[1].attestation; assert.equal(att.worker_account_sid, A.provisioning.roles.worker_supervisor.sid); assert.equal(att.native_job_helper_sha256, A.workerPin.native_job_helper_sha256, 'the job helper actually pinned, re-hashed now')
  assert.equal(w.bodies[5].unit_status, 'work_complete', 'one bounded session ran end to end in the disposable worker'); assert.equal(w.bodies[7].verified, true, 'stopped with the job\'s own proof')
  const rec = [{ port: 'worker_lifecycle', op: 'worker_liveness', args: {} }, { port: 'worker_lifecycle', op: 'verify_golden', args: {} }, { port: 'worker_tests', op: 'test_units', args: { task_id: T } }, { port: 'worker_tests', op: 'run_test_unit', args: { task_id: T, unit: 'unit-a' } },
    { port: 'worker_tests', op: 'verify_tests_stopped', args: {} }, { port: 'worker_lifecycle', op: 'terminate_session', args: { execution_id: X } }, { port: 'worker_lifecycle', op: 'cleanup_guest', args: {} }, { port: 'worker_lifecycle', op: 'verify_no_worker_processes', args: {} },
    { port: 'worker_lifecycle', op: 'stop_worker', args: {} }, { port: 'worker_lifecycle', op: 'reprovision_overlay', args: { task_id: T, golden_sha256: f.goldenSha } }, { port: 'worker_lifecycle', op: 'ensure_worker', args: { task_id: T } }]
  const rr = await accept({ S, A, gate: 'G-LIVE-RECOVERY-ADAPTERS', surf: wSurf, calls: rec }); assert.equal(rr.record.complete, true, JSON.stringify(rr.record.calls.map((c) => [c.op, c.outcome, c.code])))
  assert.equal(rr.bodies[1].sha256, rr.bodies[1].sealed_sha256, 'golden verified'); assert.equal(rr.bodies[3].status, 0); assert.equal(rr.bodies[8].verified, true, 'host-proven stop'); assert.deepEqual(rr.bodies[9], { ok: true }); assert.deepEqual(rr.bodies[10], { ok: true })
  // scope: a production task, an unbound execution, an attestation without its task
  const out = await accept({ S, A, gate: 'G-LIVE-ADAPTER', surf: wSurf, calls: [{ port: 'worker_lifecycle', op: 'worker_attestation', args: { task_id: 'task-prod-1' } }] }); assert.equal(codeOf(out), 'ACCEPTANCE.RESOURCE_OUT_OF_SCOPE')
  const unbound = await accept({ S, A, gate: 'G-LIVE-ADAPTER', surf: wSurf, calls: [{ port: 'session_execution', op: 'run_unit', args: { ...unit, execution_id: `dh3-acceptance-${randomBytes(4).toString('hex')}-x1` } }] }); assert.equal(codeOf(unbound), 'ACCEPTANCE.RESOURCE_OUT_OF_SCOPE')
  // a PRODUCTION session (opened at generation 3) on the same worker: generation 0 never acts on it, and no acceptance WRITE runs while it is hosted (the worker's own state, not the generation)
  await sup.worker_supervisor.session_execution.run_unit({ ...unit, task_id: 'task-prod-1', execution_id: 'prod-x1' }, { signal: new AbortController().signal, generation: 3 })
  await assert.rejects(sup.worker_supervisor.session_execution.stop_session({ task_id: 'task-prod-1', execution_id: 'prod-x1' }, { generation: 0 }), /GENERATION\.SESSION_STALE/, 'generation 0 never acts on a production session')
  assert.equal(guard(), false, 'the worker hosts production work')
  for (const c of [{ port: 'worker_lifecycle', op: 'cleanup_guest', args: {} }, { port: 'worker_lifecycle', op: 'stop_worker', args: {} }, { port: 'worker_tests', op: 'run_test_unit', args: { task_id: T, unit: 'unit-a' } }]) {
    const r = await accept({ S, A, gate: 'G-LIVE-RECOVERY-ADAPTERS', surf: wSurf, calls: [c] }); assert.equal(codeOf(r), 'ACCEPTANCE.RESOURCE_NOT_EXCLUSIVE', `${c.op}: a worker-wide write never reaches work it was not granted`)
  }
  assert.equal(sup.state().instance !== null && (await f.backend.vm.record()) !== null, true, 'the production session\'s VM was not stopped')
  const look = await accept({ S, A, gate: 'G-LIVE-RECOVERY-ADAPTERS', surf: wSurf, calls: [{ port: 'worker_lifecycle', op: 'worker_liveness', args: {} }] }); assert.equal(look.record.complete, true, 'reads still answer')
  const noGuard = surface({ S, A, role: 'worker_supervisor', handlers: sup.worker_supervisor }); await sup.worker_supervisor.session_execution.stop_session({ task_id: 'task-prod-1', execution_id: 'prod-x1' }, { generation: 3 })
  assert.equal(guard(), true, 'production work ended'); assert.equal(codeOf(await accept({ S, A, gate: 'G-LIVE-RECOVERY-ADAPTERS', surf: noGuard, calls: [{ port: 'worker_lifecycle', op: 'cleanup_guest', args: {} }] })), 'ACCEPTANCE.RESOURCE_GUARD_MISSING', 'no guard, no worker write')
  // the production fence never admits generation 0 (nor a bare number): the acceptance generation cannot be carried into the controller-facing service
  const k = generateKeyPairSync('ed25519'); const auth = { key_id: 'generation-1', public_key: k.publicKey.export({ type: 'spki', format: 'der' }).toString('base64') }
  const doc = { generation: 0, holder: 'acceptance', issued_at: NOW, key_id: 'generation-1', ledger_identity: 'ledger-synthetic-1' }
  const tok = { doc, signature: { alg: 'ed25519', key_id: 'generation-1', value: sign(null, Buffer.from(`${GENERATION_DOMAIN}${canonicalize(doc)}`, 'utf8'), k.privateKey).toString('base64') } }
  assert.equal(verifyGenerationToken(tok, auth).code, 'GENERATION.MALFORMED'); assert.equal(verifyGenerationToken(0, auth).code, 'GENERATION.UNAUTHENTICATED')
})

test('E-13 grant negatives: wrong peer (controller, service account, unprovisioned), foreign or malformed grants, wrong deployment identity and pins, stale and future windows, calls other than granted, and every production effect — refused by the SERVICE itself', async () => {
  const { S, A } = signed(); let ran = 0; const reads = { remote_reader: { read_view: async () => { ran += 1; return { status: 200, body: { view: { acquisition: { id: `acq-${'1'.repeat(32)}`, acquired_at: NOW } } } } } } }
  const rv = { port: 'remote_reader', op: 'read_view', args: {} }; const ok = surface({ S, A, role: 'delivery_verifier', handlers: reads })
  assert.equal((await accept({ S, A, gate: 'G-REMOTE-READER', surf: ok, calls: [rv] })).record.complete, true, 'control')
  for (const [who, c] of [[CTRL, 'ACCEPTANCE.CONTROLLER_IS_NOT_A_PRINCIPAL'], [sid(3), 'ACCEPTANCE.PEER_NOT_THE_PRINCIPAL'], [sid(99), 'ACCEPTANCE.PEER_NOT_THE_PRINCIPAL']]) {
    assert.equal(codeOf(await accept({ S, A, gate: 'G-REMOTE-READER', surf: surface({ S, A, role: 'delivery_verifier', handlers: reads, clientSid: who }), calls: [rv] })), c, `peer ${who}`)
  }
  const ws = await accept({ S, A, gate: 'G-REMOTE-READER', surf: { ...ok, identityOf: () => ({ server_sid: sid(8) }) }, calls: [rv] }); assert.equal(codeOf(ws), 'ACCEPTANCE.SERVER_NOT_AUTHENTICATED', 'the client never sends to a wrong or unmeasured service')
  const other = makeSignedPolicy(); const B = liveAuthorityFromPolicy(other.policy).authority; const before = ran
  const cases = [[{ gate: 'G-LIVE-ADAPTER' }, 'ACCEPTANCE.GATE_NOT_THIS_SERVICE'], [{ policy_revision: 'f'.repeat(64) }, 'ACCEPTANCE.POLICY_REVISION_MISMATCH'], [{ baseline: 'd'.repeat(40) }, 'ACCEPTANCE.BASELINE_MISMATCH'],
    [{ runtime_closure: 'e'.repeat(64) }, 'ACCEPTANCE.RUNTIME_MISMATCH'], [{ transport_pins_digest: 'e'.repeat(64) }, 'ACCEPTANCE.PINS_MISMATCH'], [{ helper_pins_digest: 'e'.repeat(64) }, 'ACCEPTANCE.PINS_MISMATCH'], [{ principal_sid: CTRL }, 'ACCEPTANCE.PRINCIPAL_MISMATCH'],
    [{ principal_sid: sid(3) }, 'ACCEPTANCE.PRINCIPAL_MISMATCH'], [{ not_after: NOW - 1, not_before: NOW - 60_000 }, 'ACCEPTANCE.GRANT_NOT_CURRENT'], [{ not_before: NOW + 1_000, not_after: NOW + 60_000 }, 'ACCEPTANCE.GRANT_NOT_CURRENT'],
    [{ not_after: NOW + 5 * 3_600_000 }, 'ACCEPTANCE.GRANT_WINDOW_INVALID'], [{ extra: 1 }, 'ACCEPTANCE.GRANT_MALFORMED'], [deploymentIdentity(B), 'ACCEPTANCE.POLICY_REVISION_MISMATCH']]
  for (const [over, c] of cases) assert.equal((await raw(ok, frame(grantFor({ S, A, gate: 'G-REMOTE-READER', calls: [rv], over }), 0, rv))).code, c, JSON.stringify(over).slice(0, 80))
  assert.equal((await raw(ok, frame(grantFor({ S, A, gate: 'G-REMOTE-READER', calls: [rv], signer: { root: other.root, keyId: S.trustRoot.key_id } }), 0, rv))).code, 'ACCEPTANCE.GRANT_SIGNATURE_INVALID', 'only the pinned owner root signs grants')
  assert.equal((await raw(ok, frame(grantFor({ S, A, gate: 'G-REMOTE-READER', calls: [rv], signer: { root: other.root, keyId: 'someone-else' } }), 0, rv))).code, 'ACCEPTANCE.GRANT_NOT_OWNER_SIGNED')
  const env = grantFor({ S, A, gate: 'G-REMOTE-READER', calls: [rv, rv] })
  assert.equal((await raw(ok, frame(env, 0, rv, { gate: 'G-PRODUCTION-READER' }))).code, 'ACCEPTANCE.GATE_MISMATCH')
  assert.equal((await raw(ok, frame(env, 0, { port: 'release_range', op: 'read_main', args: {} }))).code, 'ACCEPTANCE.CALL_NOT_GRANTED')
  assert.equal((await raw(ok, frame(env, 0, { ...rv, args: { since: 1 } }))).code, 'ACCEPTANCE.ARGS_NOT_GRANTED', 'exactly the granted input')
  assert.equal((await raw(ok, frame(env, 5, rv))).code, 'ACCEPTANCE.CALL_NOT_GRANTED'); assert.equal(ran, before, 'nothing ran for any refusal')
  // every production effect, controller-local operation, and any authority surface a grant could name is refused at the service, whatever the client does
  let n = 0
  const tries = [...Object.entries(LIVE_PORTS).filter(([, p]) => NEVER_ACCEPTED_ROLES.includes(p.role)).flatMap(([port, p]) => Object.keys(p.ops).map((op) => ({ port, op, args: {} }))),
    { port: 'issuer', op: 'sign', args: {} }, { port: 'generation', op: 'issue', args: {} }, { port: 'activation', op: 'close_gate', args: {} }, { port: 'acceptance_reader', op: 'observe_main', args: {} }]
  for (const c of tries) { n += 1; assert.equal((await raw(ok, frame(grantFor({ S, A, gate: 'G-REMOTE-READER', calls: [c] }), 0, c))).code, 'ACCEPTANCE.OP_NOT_IN_GATE', `${c.port}.${c.op}`) }
  const tried = new Set(tries.map((c) => `${c.port}.${c.op}`)); assert.equal(n, tries.length)
  for (const x of ['publisher.push_ref', 'publisher.create_pull', 'publisher.dispatch_staging', 'merger.merge_pull', 'releaser.dispatch_workflow', 'recovery.dispatch_workflow', 'backup_restore.restore_backup', 'maintenance_shutdown.shutdown']) assert.ok(tried.has(x), `publish, merge, staging / production dispatch (deploy, migrations), recovery and controller-local operations were all tried: ${x}`)
  assert.equal((await raw(ok, frame(grantFor({ S, A, gate: 'G-REMOTE-READER', calls: [rv, rv, rv, rv] }), 0, rv))).code, 'ACCEPTANCE.CALL_BOUND_EXCEEDED'); assert.equal(ran, before)
  // the principal removed from the signed policy: acceptance authority is gone everywhere
  const gone = signed({ edit: (la) => { delete la.accounts.roles.acceptance_client } }); const g2 = surface({ S: gone.S, A: gone.A, role: 'delivery_verifier', handlers: reads })
  const stale = signGrant(grantTemplate({ grantId: `acc-${randomBytes(8).toString('hex')}`, gate: 'G-REMOTE-READER', baseline: BASE, identity: deploymentIdentity(gone.A), principalSid: ACC, notBefore: NOW - 1, notAfter: NOW + 60_000, calls: [rv] }), gone.S.root, gone.S.trustRoot.key_id)
  assert.equal((await raw(g2, frame(stale, 0, rv))).code, 'ACCEPTANCE.PEER_NOT_THE_PRINCIPAL', 'a grant for a principal the current policy no longer provisions serves nothing')
  assert.equal((await serveAcceptance({ authority: gone.A, policy: gone.S.policy, role: 'delivery_verifier', handlers: reads, storeFile: path.join(tmp('v3l-g-'), 'c.sqlite'), baseline: BASE })).code, 'ACCEPTANCE.PRINCIPAL_NOT_PROVISIONED')
  assert.equal(makeSignedPolicy({ edit: (la) => { la.accounts.roles.acceptance_client = { ...la.accounts.roles.acceptance_client, sid: sid(3) } } }).policy, null, 'the acceptance principal can never share an account with a service')
  assert.throws(() => createAcceptanceService({ authority: { ...A }, policy: S.policy, role: 'delivery_verifier', handlers: reads, store: ok.store, baseline: BASE, identify: () => null }), /ACCEPTANCE\.AUTHORITY_NOT_POLICY/)
  for (const role of ['controller', 'acceptance_client']) assert.throws(() => createAcceptanceService({ authority: A, policy: S.policy, role, handlers: {}, store: ok.store, baseline: BASE, identify: () => null }), /ACCEPTANCE\.ROLE_NOT_A_SERVICE/)
})

test('E-13 replay: every granted call is consumed durably BEFORE it runs — never served twice across a service restart, a cancelled call, a failed call or a crash; out of order, a reused grant id and an unavailable store serve nothing', async () => {
  const { S, A } = signed(); let ran = 0; let release = null
  const handlers = { remote_reader: { read_view: async (a, { signal }) => { ran += 1; if (release === 'hang') { await new Promise((_, rej) => signal.addEventListener('abort', () => rej(Object.assign(new Error('x'), { code: 'READER.CANCELLED' })), { once: true })) } if (release === 'fail') throw Object.assign(new Error('x'), { code: 'READER.VIEW_UNAVAILABLE' }); return { status: 200, body: { n: ran } } } } }
  const rv = { port: 'remote_reader', op: 'read_view', args: {} }; const file = path.join(tmp('v3l-replay-'), 'calls.sqlite')
  const s1 = surface({ S, A, role: 'delivery_verifier', handlers, storeFile: file }); const env = grantFor({ S, A, gate: 'G-REMOTE-READER', calls: [rv, rv, rv] })
  assert.equal((await raw(s1, frame(env, 1, rv))).code, 'ACCEPTANCE.CALL_OUT_OF_ORDER'); assert.equal(ran, 0)
  assert.equal((await raw(s1, frame(env, 0, rv))).type, 'acceptance_response'); assert.equal(ran, 1)
  // restart: a new service process on the same durable store
  s1.store.close(); const s2 = surface({ S, A, role: 'delivery_verifier', handlers, storeFile: file })
  assert.equal((await raw(s2, frame(env, 0, rv))).code, 'ACCEPTANCE.CALL_REPLAYED'); assert.equal(ran, 1, 'not re-run after the restart')
  // cancellation: the client leaves mid-call; the call is consumed, its outcome recorded, never re-run
  release = 'hang'; assert.equal(await raw(s2, frame(env, 1, rv), { abortAfterMs: 30 }), null); await new Promise((r) => setTimeout(r, 50)); assert.equal(ran, 2)
  assert.equal(s2.store.rows(env.grant.grant_id)[1].outcome, 'failed'); assert.equal(s2.store.rows(env.grant.grant_id)[1].code, 'READER.CANCELLED')
  release = null; assert.equal((await raw(s2, frame(env, 1, rv))).code, 'ACCEPTANCE.CALL_REPLAYED'); assert.equal(ran, 2)
  // failure: a failed call is final
  release = 'fail'; assert.equal((await raw(s2, frame(env, 2, rv))).code, 'READER.VIEW_UNAVAILABLE'); release = null; assert.equal((await raw(s2, frame(env, 2, rv))).code, 'ACCEPTANCE.CALL_REPLAYED'); assert.equal(ran, 3)
  assert.deepEqual(s2.store.rows(env.grant.grant_id).map((r) => r.outcome), ['answered', 'failed', 'failed'], 'the service\'s own durable record of every outcome')
  // a crash between consumption and outcome: the call reads `unknown` and is never served
  const env2 = grantFor({ S, A, gate: 'G-REMOTE-READER', calls: [rv] }); const g2 = verifyGrantDigest(env2)
  assert.equal(s2.store.consume({ grantId: env2.grant.grant_id, grantDigest: g2, index: 0, digest: env2.grant.calls[0].call_digest, at: NOW }), null)
  assert.equal(s2.store.rows(env2.grant.grant_id)[0].outcome, 'unknown'); assert.equal((await raw(s2, frame(env2, 0, rv))).code, 'ACCEPTANCE.CALL_REPLAYED'); assert.equal(ran, 3)
  // the same grant id re-signed over other calls
  const reused = grantFor({ S, A, gate: 'G-REMOTE-READER', calls: [rv, rv], over: { grant_id: env.grant.grant_id } }); assert.equal((await raw(s2, frame(reused, 0, rv))).code, 'ACCEPTANCE.GRANT_ID_REUSED')
  // the store cannot record consumption: nothing runs
  const env3 = grantFor({ S, A, gate: 'G-REMOTE-READER', calls: [rv] }); s2.store.db.close(); assert.equal((await raw(s2, frame(env3, 0, rv))).code, 'ACCEPTANCE.STORE_UNAVAILABLE'); assert.equal(ran, 3)
  s2.store.close = () => {}
})
const verifyGrantDigest = (env) => digestOf({ grant: env.grant, signature: env.signature }) // the digest the service binds a consumed grant to

test('E-13 evidence: the client\'s UNSIGNED record establishes nothing alone — only with the owner-signed grant under the reviewer\'s pinned root AND the service\'s own outcome rows; even then no gate closes (owner attestation, independent review and a register-closure PR remain)', async () => {
  const { S, A } = signed(); const reads = { remote_reader: { read_view: async () => ({ status: 200, body: { view: { n: 1 } } }) }, release_range: { read_main: async () => ({ status: 200, body: { main: 'a'.repeat(40) } }) } }
  const surf = surface({ S, A, role: 'delivery_verifier', handlers: reads })
  const r = await accept({ S, A, gate: 'G-REMOTE-READER', surf, calls: [{ port: 'remote_reader', op: 'read_view', args: {} }, { port: 'release_range', op: 'read_main', args: {} }] }); assert.equal(r.record.complete, true)
  const rows = surf.store.rows(r.record.grant_id); const base = { envelope: r.envelope, record: r.record, bodies: r.bodies, serviceRows: rows, trustRoot: S.trustRoot, serviceSid: S.policy.contract.live_authority.accounts.roles.delivery_verifier.sid }
  const okv = checkAcceptanceEvidence(base); assert.equal(okv.ok, true, okv.code); assert.equal(okv.closes_gate, false); assert.ok(okv.still_required.length === 3)
  assert.equal(checkAcceptanceEvidence({ ...base, serviceRows: undefined }).code, 'ACCEPTANCE_EVIDENCE.SERVICE_EVIDENCE_MISSING', 'the unsigned client record alone is never evidence')
  const tamper = (f) => { const x = structuredClone(base); f(x); return checkAcceptanceEvidence(x).code }
  for (const f of [(s) => { s.measured_by = null }, (s) => { delete s.measured_by }, (s) => { s.measured_by = 'process-token' }, (s) => { s.expected_sid = sid(8) }, (s) => { s.measured_sid = null; s.expected_sid = null }]) assert.equal(tamper((x) => f(x.record.service)), 'ACCEPTANCE_EVIDENCE.SERVICE_NOT_PROVEN', 'a record that does not say how the service was proven, or names another one, is no evidence (doc 92)')
  // the client, the service and its receipts may agree on an account: without the one of the signed policy that is nothing (doc 93)
  for (const serviceSid of [undefined, null, sid(8)]) assert.equal(checkAcceptanceEvidence({ ...base, serviceSid }).code, 'ACCEPTANCE_EVIDENCE.SERVICE_NOT_PROVEN', 'the reviewer names the account of the signed policy itself')
  assert.equal(tamper((x) => { x.record.version = 1 }), 'ACCEPTANCE_EVIDENCE.RECORD_NOT_THE_GRANT')
  assert.equal(tamper((x) => { x.serviceRows[1].outcome = 'failed' }), 'ACCEPTANCE_EVIDENCE.SERVICE_EVIDENCE_MISMATCH')
  assert.equal(tamper((x) => { x.serviceRows[0].body_digest = 'f'.repeat(64) }), 'ACCEPTANCE_EVIDENCE.SERVICE_EVIDENCE_MISMATCH')
  assert.equal(tamper((x) => { x.bodies[0] = { view: { n: 2 } } }), 'ACCEPTANCE_EVIDENCE.BODY_NOT_BOUND')
  assert.equal(tamper((x) => { x.record.calls[0].receipt.at += 1 }), 'ACCEPTANCE_EVIDENCE.SERVICE_EVIDENCE_MISMATCH', 'a receipt the service did not issue')
  assert.equal(tamper((x) => { x.record.baseline = 'd'.repeat(40) }), 'ACCEPTANCE_EVIDENCE.RECORD_NOT_THE_GRANT'); assert.equal(tamper((x) => { x.serviceRows.pop() }), 'ACCEPTANCE_EVIDENCE.SERVICE_EVIDENCE_MISMATCH')
  assert.equal(checkAcceptanceEvidence({ ...base, trustRoot: makeSignedPolicy().trustRoot }).code, 'ACCEPTANCE_EVIDENCE.GRANT_NOT_OWNER_SIGNED', 'the reviewer pins the owner root itself')
  const bad = surface({ S, A, role: 'delivery_verifier', handlers: { remote_reader: { read_view: async () => { throw Object.assign(new Error('x'), { code: 'READER.VIEW_UNAVAILABLE' }) } } } })
  const inc = await accept({ S, A, gate: 'G-REMOTE-READER', surf: bad, calls: [{ port: 'remote_reader', op: 'read_view', args: {} }, { port: 'remote_reader', op: 'read_view', args: {} }] })
  assert.equal(inc.record.complete, false); assert.equal(inc.record.calls.length, 1, 'the client stopped at the failure'); assert.equal(codeOf(inc), 'READER.VIEW_UNAVAILABLE')
  assert.equal(checkAcceptanceEvidence({ envelope: inc.envelope, record: inc.record, bodies: inc.bodies, serviceRows: bad.store.rows(inc.record.grant_id), trustRoot: S.trustRoot, serviceSid: base.serviceSid }).code, 'ACCEPTANCE_EVIDENCE.INCOMPLETE')
  assert.equal(liveExecutionAllowed().open.includes('G-REMOTE-READER'), true, 'consistent evidence changed nothing in the register')
})

test('E-13 transport: the acceptance surface served by the pinned pipe helper at `<handle>-acceptance` admits ONLY the acceptance principal (the controller is refused by the helper itself); the controller-facing service and the issuer surfaces never admit the acceptance principal; a wrong endpoint is never sent to', async () => {
  const DIR = tmp('v3l-pipe-'); const H = `reader-${randomBytes(3).toString('hex')}`; const I = `iss-tests-${randomBytes(3).toString('hex')}` // a Windows pipe name is machine-wide: a fixed one fails beside another copy of this suite
  const endpointFor = (h) => accountEndpoint(h, { baseDir: DIR })
  const mk = (clientSid, edit = () => {}) => { const pin = kernelPipeStub(DIR, { sids: { [H]: sid(3), [I]: sid(9) }, controllerSid: CTRL, clientSid }); const S = makeSignedPolicy({ edit: (la) => { la.native_helpers.pipe = { ...pin }; la.accounts.roles.delivery_verifier = { ...la.accounts.roles.delivery_verifier, handle_id: H }; la.accounts.roles.issuer_tests = { ...la.accounts.roles.issuer_tests, handle_id: I }; edit(la) } }); assert.ok(S.policy, S.problems?.join()); return { S, A: liveAuthorityFromPolicy(S.policy).authority } }
  const reads = { remote_reader: { read_view: async () => ({ status: 200, body: { view: { n: 1 } } }) } }; const rv = [{ port: 'remote_reader', op: 'read_view', args: {} }]
  const run = (S, A, expectedSid = sid(3)) => { const conn = createPipeConnector({ authority: A, launcher: process.execPath, timeoutMs: 2_000 }); return runAcceptance({ envelope: grantFor({ S, A, gate: 'G-REMOTE-READER', calls: rv }), calls: rv, connect: (e, o) => { const x = conn.connect(e, o); x.on('error', () => {}); return x }, identityOf: serverIdentityOf, endpoint: endpointFor(`${H}-acceptance`), expectedSid, clock: () => NOW, timeoutMs: 5_000 }) }
  for (const [clientSid, expectOk] of [[ACC, true], [CTRL, false]]) {
    const { S, A } = mk(clientSid)
    const s = await serveAcceptance({ authority: A, policy: S.policy, role: 'delivery_verifier', handlers: reads, storeFile: path.join(tmp('v3l-ps-'), 'c.sqlite'), baseline: BASE, clock: () => NOW, launcher: process.execPath, endpointFor })
    assert.equal(s.ok, true, s.code)
    try {
      const out = await run(S, A); assert.equal(out.record.complete, expectOk, `${clientSid === ACC ? 'acceptance principal' : 'controller'}: ${JSON.stringify(out.record.calls)}`)
      if (expectOk) { assert.equal(out.record.service.measured_sid, sid(3), 'the server SID measured by the pinned helper'); assert.deepEqual([out.record.version, out.record.service.measured_by], [2, 'pipe-owner-and-access-list'], 'the record says what the measurement rests on'); assert.equal(s.evidence(out.record.grant_id)[0].outcome, 'answered') }
      else assert.ok(s.server.refusals().includes('PIPE.CLIENT_NOT_ALLOWED'), 'the helper itself refused the controller')
      if (expectOk) { const wrong = await run(S, A, sid(8)); assert.equal(wrong.record.calls[0].transport_code, 'PIPE.SERVER_NOT_EXPECTED_ACCOUNT', 'the record keeps why the transport refused (doc 92)'); assert.deepEqual([wrong.record.service.measured_sid, wrong.record.service.measured_by], [null, null]); assert.equal(wrong.record.calls[0].code, 'ACCEPTANCE.SERVER_NOT_AUTHENTICATED', 'an endpoint whose measured account is not the expected service is never sent to') }
    } finally { await s.close() }
  }
  // the controller-facing reader service and an issuer surface (both allow: the controller) refuse the acceptance principal at the helper; no verifier trusts an acceptance connection
  const { A } = mk(ACC); let served = 0
  const refusedAt = async (s, endpoint, expectedSid) => {
    assert.equal(s.ok, true, s.code)
    try {
      const c = createPipeConnector({ authority: A, launcher: process.execPath, timeoutMs: 2_000 }).connect(endpoint, { expectedSid }); c.on('error', () => {})
      await new Promise((r) => { c.once('connect', () => { c.write(Buffer.from('x')); setTimeout(r, 300) }); c.once('close', r) }); c.destroy?.()
      return s.server?.refusals?.() ?? s.refusals()
    } finally { await s.close() }
  }
  const prod = await servePipeAccountService({ admission: OPEN, authority: A, role: 'delivery_verifier', handlers: { remote_reader: { read_view: async () => { served += 1; return { status: 200, body: {} } } } }, launcher: process.execPath, endpointFor })
  assert.ok((await refusedAt(prod, endpointFor(H), sid(3))).includes('PIPE.CLIENT_NOT_ALLOWED'), 'the acceptance principal is refused by the controller-facing service\'s helper')
  const iss = await servePipe({ authority: A, role: 'issuer_tests', endpoint: endpointFor(`${I}-issuer`), onConnection: () => { served += 1 }, launcher: process.execPath, readyTimeoutMs: 3_000 })
  assert.ok((await refusedAt(iss, endpointFor(`${I}-issuer`), sid(9))).includes('PIPE.CLIENT_NOT_ALLOWED'), 'an issuer surface never admits the acceptance principal (no production signing authority)')
  assert.equal(served, 0); assert.deepEqual(await pipeClientVerifier(A).verify({ socket: {} }), { ok: false })
  const gone = mk(ACC, (la) => { delete la.accounts.roles.acceptance_client })
  assert.equal((await servePipe({ authority: gone.A, role: 'delivery_verifier', endpoint: endpointFor(`${H}-acceptance`), onConnection: () => {}, launcher: process.execPath, allow: 'acceptance_client' })).code, 'PIPE.CLIENT_NOT_PROVISIONED', 'no principal in the signed policy: no acceptance surface')
})

/** the live-entry child (tests/support/acceptance-live-entry.mjs) with ONLY the environment its runtime pin names */
const liveEntry = (mode) => new Promise((resolve) => {
  const env = { ...Object.fromEntries(['SystemRoot', 'TEMP', 'TMP'].filter((k) => typeof process.env[k] === 'string').map((k) => [k, process.env[k]])), PATH: path.dirname(process.execPath) } // an absolute, single-entry PATH (the pin fixes its value)
  const c = spawn(process.execPath, [path.join(V3, 'tests/support/acceptance-live-entry.mjs'), mode], { env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true }); let o = ''; let e = ''
  c.stdout.on('data', (d) => { o += d }); c.stderr.on('data', (d) => { e += d }); const t = setTimeout(() => c.kill(), 90_000)
  c.on('exit', () => { clearTimeout(t); try { resolve(JSON.parse(o.trim().split('\n').pop())) } catch { resolve({ unreadable: true, stderr: e.slice(0, 1500), stdout: o.slice(0, 300) }) } })
})

test('E-13 live entry: the worker supervisors\' REAL live entry (runtime validated against the signed pin, durable fences, pinned pipe helper) serves the acceptance surface ONLY when the owner configures it, guarded by the worker\'s own state; configured without a provisioned principal it serves nothing', async () => {
  const s = await liveEntry('serve'); assert.equal(s.ok, true, JSON.stringify(s)); assert.equal(s.acceptance, true)
  assert.equal(s.run.complete, true, JSON.stringify(s.run)); assert.equal(s.run.measured, sid(2), 'the worker account, measured by the pinned helper'); assert.equal(s.run.attested_sid, sid(2)); assert.deepEqual(s.rows, ['answered', 'answered'], 'the service\'s own evidence')
  assert.deepEqual(s.guarded, [['cleanup_guest', 'refused', 'ACCEPTANCE.RESOURCE_NOT_EXCLUSIVE']], 'the live entry wires the worker\'s own state as the guard')
  const none = await liveEntry('none'); assert.equal(none.ok, true, JSON.stringify(none)); assert.equal(none.acceptance, false); assert.equal(none.run.complete, false); assert.equal(none.run.calls[0][2], 'ACCEPTANCE.SERVER_NOT_AUTHENTICATED', 'no acceptance surface exists unless configured')
  const np = await liveEntry('no-principal'); assert.deepEqual([np.ok, np.code], [false, 'ACCEPTANCE.PRINCIPAL_NOT_PROVISIONED'], 'configured but not servable: nothing is served (fail closed)')
})

test('E-13 inactive production layer (separately): the register still forbids live execution, every live port refuses before its transport, the live launcher refuses, and acceptance runs change none of it', async () => {
  const snapshot = GATES.map((g) => `${g.id}:${g.status}`).join()
  const g = liveExecutionAllowed(); assert.equal(g.allowed, false, 'correction 1: the register still forbids live execution'); for (const gate of Object.keys(ACCEPTANCE_GATES)) assert.ok(g.open.includes(gate), gate)
  assert.ok(composeLive({ mode: 'live' }).problems.includes('ACTIVATION.GATES_OPEN:17'), 'the live launcher refuses while a gate of the first milestone is open')
  let touched = 0; const refused = []
  for (const [id, p] of Object.entries(LIVE_PORTS)) { const make = () => createLivePort(id, { transport: async () => { touched += 1; return { status: 200 } } }); if (!portsWithinCeiling().includes(id)) { refused.push(id); assert.throws(make, (e) => e.code === 'MILESTONE.ABOVE_CEILING', id); continue } const port = make(); await assert.rejects(async () => port.call(Object.keys(p.ops)[0], {}, {}), (e) => e.code === 'ADAPTER.INACTIVE', id) }
  assert.equal(touched, 0, 'no transport was reached'); assert.deepEqual(refused, ['merger', 'releaser', 'recovery', 'production_reader'], 'above the ceiling: not even minted')
  const { S, A } = signed(); const surf = surface({ S, A, role: 'delivery_verifier', handlers: { remote_reader: { read_view: async () => ({ status: 200, body: { n: 1 } }) } } })
  assert.equal((await accept({ S, A, gate: 'G-REMOTE-READER', surf, calls: [{ port: 'remote_reader', op: 'read_view', args: {} }] })).record.complete, true)
  assert.equal(GATES.map((x) => `${x.id}:${x.status}`).join(), snapshot, 'an acceptance run changes no gate'); assert.equal(Object.isFrozen(GATES), true); assert.equal(liveExecutionAllowed().allowed, false)
})

test('E-13 boundary: no production module imports the acceptance tooling; the client and the evidence check load no engine, launcher, assembly, ledger, issuer, broker, controller, fence, key custody or service module; the controller\'s closures contain no acceptance code', () => {
  const rel = (f) => path.relative(V3, f).replace(/\\/g, '/'); const files = []
  const walk = (d) => { for (const e of readdirSync(d, { withFileTypes: true })) { const p = path.join(d, e.name); if (e.isDirectory()) { if (e.name !== 'tests' && e.name !== 'node_modules') walk(p) } else if (p.endsWith('.mjs')) files.push(p) } }; walk(V3)
  /** the relative module specifiers a file imports: line-start static `import … from` / `export … from` / side-effect `import '…'`, and `import('…')` — resolved; comments and strings elsewhere never count */
  const importsOf = (f) => { const src = readFileSync(f, 'utf8'); const out = []
    for (const m of src.matchAll(/^(?:import|export)\s[^\n]*?from\s*['"]([^'"]+)['"]|^import\s*['"]([^'"]+)['"]/gm)) out.push(m[1] ?? m[2])
    for (const m of src.matchAll(/\bimport\(\s*['"]([^'"]+)['"]\s*\)/g)) out.push(m[1])
    return out.filter((s) => s.startsWith('.')).map((s) => rel(path.resolve(path.dirname(f), s))) }
  const closure = (start) => { const seen = new Set(); const stack = [start]; while (stack.length) { const r = stack.pop(); if (seen.has(r)) continue; seen.add(r); stack.push(...importsOf(path.join(V3, r))) } return seen }
  const tooling = (r) => r.startsWith('ops/acceptance/')
  const importers = files.filter((f) => !tooling(rel(f)) && importsOf(f).some(tooling)).map(rel); assert.deepEqual(importers, [], 'nothing outside ops/acceptance imports the acceptance tooling')
  assert.deepEqual(importsOf(path.join(V3, 'transports/acceptance-scope.mjs')).filter(tooling), [], 'a comment naming the client is not an import')
  const banned = [/^orchestrator\/engine\.mjs$/, /^orchestrator\/live\/live-(launcher|assembly)\.mjs$/, /^orchestrator\/ledger\//, /^orchestrator\/issuer\//, /^transports\/github\/broker-handlers\.mjs$/, /^orchestrator\/(delivery\/controller|release\/(release|merge)-controller)\.mjs$/,
    /^orchestrator\/exclusion\/(generation|broker-fence-store)\.mjs$/, /key-custody\.mjs$/, /^transports\/(account-service|acceptance-service|pipe-helper|ipc-client)\.mjs$/, /^transports\/supervisor\//, /^runtime\//]
  for (const entry of ['ops/acceptance/acceptance-client.mjs', 'ops/acceptance/acceptance-evidence.mjs']) {
    const c = [...closure(entry)]; const hit = c.filter((r) => banned.some((b) => b.test(r))); assert.deepEqual(hit, [], `${entry} loads no authority-bearing module`)
    assert.ok(!importsOf(path.join(V3, entry)).some((r) => /adapter-ports\.mjs$/.test(r)), `${entry} does not import the port layer itself`)
    const code = readFileSync(path.join(V3, entry), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '') // its CODE, not its comments
    assert.ok(!/\b(PortRuntime|createLivePort|composeLive)\b/.test(code), `${entry} names no live port, runtime or launcher`)
  }
  // the program around the client (update B) loads the connector and the start-up checks of the services, so its rule is its own: no service, handler, issuer, ledger, engine or key module, and of transports/ exactly these
  { const main = 'ops/acceptance/acceptance-main.mjs'; const c = [...closure(main)]
    assert.deepEqual(c.filter((r) => r.startsWith('transports/')).sort(), ['acceptance-scope', 'account-service', 'frame', 'ipc-client', 'pipe-helper', 'service-common'].map((x) => `transports/${x}.mjs`))
    const never = [/^orchestrator\/engine\.mjs$/, /^orchestrator\/live\/live-(launcher|assembly)\.mjs$/, /^orchestrator\/ledger\/ledger\.mjs$/, /^orchestrator\/(issuer|reader|sim)\//, /-controller\.mjs$/, /^orchestrator\/delivery\/controller\.mjs$/, /^orchestrator\/exclusion\/(generation|broker-fence-store)\.mjs$/, /key-custody\.mjs$/, /^ops\/(?!acceptance\/)/, /^(runtime|tests)\//]
    assert.deepEqual(c.filter((r) => never.some((b) => b.test(r))), [], `${main} loads no authority-bearing module`); assert.ok(c.includes('ops/acceptance/acceptance-client.mjs') && !c.includes('ops/acceptance/acceptance-evidence.mjs'), 'it runs a grant and does not judge the result')
    const code = readFileSync(path.join(V3, main), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, ''); assert.ok(!/\b(PortRuntime|createLivePort|composeLive|createPrivateKey|sign)\b/.test(code)); const program = code.slice(code.indexOf('if (process.argv[1]'))
    assert.ok(program.includes('runProgram(process.argv.slice(2), { readTrustRoot: readInstalledTrustRoot })') && !/deps|testTrustRoot|collect|clock|launcher|endpoint/i.test(program), 'no test seam reaches the program') }
  for (const entry of ['orchestrator/engine.mjs', 'orchestrator/live/live-assembly.mjs', 'orchestrator/live/live-launcher.mjs', 'transports/account-service.mjs']) {
    const c = [...closure(entry)]; assert.deepEqual(c.filter((r) => /acceptance/.test(r)), [], `${entry}: no acceptance code in the controller-facing closure`)
  }
  const acc = readFileSync(path.join(V3, 'transports/account-service.mjs'), 'utf8'); assert.ok(!acc.includes('acceptance'), 'the controller-facing service has no acceptance path')
})
