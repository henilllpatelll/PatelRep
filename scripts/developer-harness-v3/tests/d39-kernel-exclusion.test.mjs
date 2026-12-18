// D3.9-C — OS-BACKED single-controller exclusion engineering (portable primitive, FIXTURE level): a real kernel-lifetime lock (named pipe / abstract socket), a minted `os_fixture` exclusion that live paths refuse,
// generation fencing at the ledger-write and broker boundaries, and process identity with VERIFIED termination. A factory or a marker is NOT evidence of a lock: the first tests below use a second PROCESS.
// NOT claimed: account binding (DACL / SID), a live `os_lock`, the Windows Job Object, the live brokers — G-CONTROLLER-EXCLUSION, G-LIVE-RECOVERY-ADAPTERS stay open (doc 63 §2-§3).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { FIXTURE_LOCK_NAME, acquireKernelLock, lockAddress, probeKernelLock } from '../orchestrator/exclusion/kernel-lock.mjs'
import { BrokerFence, assertCurrentGeneration, currentGeneration, fencedAdapter, nextGeneration } from '../orchestrator/exclusion/generation.mjs'
import { GenerationIssuer } from '../orchestrator/issuer/generation-issuer.mjs'
import { ProcessSupervisor, verifyTerminationProof } from '../orchestrator/exclusion/process-supervisor.mjs'
import { acquireFixtureExclusion, acquireOsExclusion, checkExclusion } from '../orchestrator/exclusion/trusted-exclusion.mjs'
import { composeLive } from '../orchestrator/live/live-launcher.mjs'
import { rh, api, st } from './d37-helpers.mjs'

const CHILD = path.join(path.dirname(fileURLToPath(import.meta.url)), 'd39-kernel-child.mjs')
const name = () => `dh3-fixture-${randomBytes(6).toString('hex')}`
const tmp = () => mkdtempSync(path.join(os.tmpdir(), 'dh39-kernel-'))
const waitFor = async (f, ms = 8000) => { const end = Date.now() + ms; while (Date.now() < end) { const v = f(); if (v) return v; await new Promise((r) => setTimeout(r, 25)) } return null }
const supported = lockAddress(name()).ok
const issuer = new GenerationIssuer() // D3.9-R A2: the independent generation authority (fixture); a caller never chooses a generation number

test('kernel lock names: only the FIXTURE name space is reachable (the live name, path tricks and bad names are refused); an unsupported platform fails closed', () => {
  assert.equal(FIXTURE_LOCK_NAME.test('dh3-fixture-abc123'), true)
  for (const bad of ['Global\\PatelRep-dh3-controller', 'dh3-controller', '..\\x', 'dh3-fixture-', 'dh3-fixture-A', 'dh3-fixture-' + 'a'.repeat(80), '', null, 7]) assert.equal(lockAddress(bad).code, 'EXCLUSION.BAD_NAME', String(bad))
  assert.equal(lockAddress('dh3-fixture-abcd', 'darwin').code, 'EXCLUSION.PLATFORM_UNSUPPORTED'); assert.equal(lockAddress('dh3-fixture-abcd', 'win32').address, '\\\\.\\pipe\\dh3-fixture-abcd'); assert.equal(lockAddress('dh3-fixture-abcd', 'linux').address, '\0dh3-fixture-abcd')
})

test('kernel lock: one holder at a time; a second acquisition (same process) is refused; release frees it', { skip: !supported }, async () => {
  const n = name(); const a = await acquireKernelLock(n); assert.equal(a.ok, true); assert.equal(a.held(), true); assert.equal((await probeKernelLock(n)).held, true)
  const b = await acquireKernelLock(n); assert.deepEqual(b, { ok: false, code: 'EXCLUSION.HELD_BY_ANOTHER' }); await a.release(); assert.equal(a.held(), false)
  const c = await acquireKernelLock(n); assert.equal(c.ok, true, 'free after release'); await c.release()
})

test('kernel lock ACROSS PROCESSES: a child holds it; the parent cannot acquire; a HARD KILL of the child (no cleanup of any kind) frees it — the kernel, not a file or a heartbeat, is the authority', { skip: !supported }, async (tc) => {
  const n = name(); const dir = tmp(); const marker = path.join(dir, 'm1'); const sup = new ProcessSupervisor(); tc.after(() => sup.killAllNow()) // a failing assertion must not leave a lock-holding child behind
  const s = sup.spawn({ command: process.execPath, args: [CHILD, n, marker, 'hold'], id: 'holder', env: { SystemRoot: process.env.SystemRoot ?? '', PATH: process.env.PATH ?? '' } }); assert.equal(s.ok, true)
  assert.ok(await waitFor(() => existsSync(marker) && readFileSync(marker, 'utf8') === 'ACQUIRED'), 'the child acquired the lock'); assert.equal(sup.alive('holder'), true)
  assert.deepEqual(await acquireKernelLock(n), { ok: false, code: 'EXCLUSION.HELD_BY_ANOTHER' }, 'the parent is excluded while the child lives'); assert.equal((await probeKernelLock(n)).held, true)
  const t = await sup.terminate('holder'); assert.equal(t.ok, true, JSON.stringify(t)); assert.equal(verifyTerminationProof(t.proof), true)
  let after = null; for (let i = 0; i < 80 && !after?.ok; i += 1) { after = await acquireKernelLock(n); if (!after.ok) await new Promise((r) => setTimeout(r, 50)) } assert.equal(after.ok, true, 'the kernel released the name when the holder died'); await after.release()
  // and the reverse: the parent holds, a child cannot acquire
  const held = await acquireKernelLock(n); assert.equal(held.ok, true); const m2 = path.join(dir, 'm2'); const s2 = sup.spawn({ command: process.execPath, args: [CHILD, n, m2, 'try'], id: 'trier', env: { SystemRoot: process.env.SystemRoot ?? '', PATH: process.env.PATH ?? '' } }); assert.equal(s2.ok, true)
  assert.equal(await waitFor(() => existsSync(m2) && readFileSync(m2, 'utf8')), 'EXCLUSION.HELD_BY_ANOTHER'); await held.release(); await sup.terminate('trier').catch(() => {})
})

test('minted fixture exclusion: accepted only by a simulated / fixture configuration, refused by every live check; a look-alike is never an exclusion; acquireOsExclusion() and composeLive() STAY fail-closed (no live os_lock without account / ACL evidence)', { skip: !supported }, async () => {
  const h = await rh(); const n = name(); const a = await acquireFixtureExclusion(h.ledger, n, { issuer }); assert.equal(a.ok, true, a.code); const x = a.exclusion
  assert.deepEqual(checkExclusion(x, { simulated: true }), { ok: true, kind: 'os_fixture' }); assert.equal(checkExclusion(x, { simulated: false, prefix: 'RELEASE' }).code, 'RELEASE.SIMULATED_EXCLUSION_OUTSIDE_SIMULATION', 'never live')
  assert.equal(checkExclusion({ kind: 'os_fixture', verify: () => true }, { simulated: true, prefix: 'X' }).code, 'X.EXCLUSION_NOT_TRUSTED', 'a self-declared object'); assert.equal(checkExclusion({ ...x }, { simulated: true, prefix: 'X' }).code, 'X.EXCLUSION_NOT_TRUSTED', 'a copy')
  assert.deepEqual(acquireOsExclusion(), { ok: false, code: 'EXCLUSION.OS_LOCK_NOT_HELD' }, 'a fixture exclusion never becomes the process os_lock'); assert.ok(composeLive({ mode: 'live' }).problems.includes('EXCLUSION.OS_LOCK_NOT_HELD'))
  assert.deepEqual(await acquireFixtureExclusion(h.ledger, n, { issuer }), { ok: false, code: 'EXCLUSION.HELD_BY_ANOTHER' }, 'one holder'); assert.equal((await acquireFixtureExclusion(h.ledger, 'Global\\live', { issuer })).code, 'EXCLUSION.BAD_NAME')
  assert.deepEqual(await acquireFixtureExclusion(h.ledger, name()), { ok: false, code: 'EXCLUSION.GENERATION_ISSUER_REQUIRED' }, 'no exclusion without the generation authority')
  await a.release(); assert.equal(x.verify(), false, 'released'); h.close()
})

test('generation fencing: every acquisition starts a strictly newer generation; a TAKEOVER makes the old holder stale at once — its exclusion no longer verifies and the ledger refuses its authoritative writes (LEDGER.STALE_GENERATION)', { skip: !supported }, async () => {
  const h = await rh(); const n = name(); const iss = new GenerationIssuer(); const a = await acquireFixtureExclusion(h.ledger, n, { issuer: iss }); assert.equal(a.generation, 1); assert.equal(currentGeneration(h.ledger), 1); assert.equal(a.exclusion.verify(), true); assert.equal(assertCurrentGeneration(h.ledger, 1).ok, true)
  h.ledger.setMeta('probe', 'ok-while-current') // a write through the current holder
  assert.throws(() => nextGeneration(h.ledger, 'no-issuer'), /GENERATION.ISSUER_REQUIRED/, 'a successor generation is never computed by the controller')
  assert.equal(nextGeneration(h.ledger, 'takeover-after-proven-termination', { issuer: iss }), 2) // a successor generation is recorded (what a takeover does)
  assert.equal(a.exclusion.verify(), false, 'the old holder is stale although its kernel handle is still held'); assert.deepEqual(assertCurrentGeneration(h.ledger, 1), { ok: false, code: 'GENERATION.STALE' })
  assert.throws(() => h.ledger.setMeta('probe', 'stale-write'), (e) => e.code === 'LEDGER.STALE_GENERATION' || /STALE_GENERATION/.test(String(e.message)))
  assert.throws(() => h.ledger.tx(() => 1), /STALE_GENERATION/); assert.equal(checkExclusion(a.exclusion, { simulated: true, prefix: 'REL' }).code, 'REL.CONTROLLER_EXCLUSION_UNVERIFIED'); await a.release(); h.close()
})

test('broker fence: the broker remembers the highest generation it served — older, missing and malformed generations are refused BEFORE the adapter sees anything; the memory never goes down and survives a broker restart', () => {
  const dir = tmp(); const file = path.join(dir, 'fence.json'); const iss = new GenerationIssuer(); const tok = (g) => { let t; while (!t || t.doc.generation < g) t = iss.issue({ ledgerIdentity: 'led-1', holder: 'h' }); return t }
  const t3 = tok(3); const t4 = tok(4); const t1 = new GenerationIssuer({ keyId: iss.keyId }).issue({ ledgerIdentity: 'led-1', holder: 'h' })
  assert.equal(new BrokerFence(file).admit(t3).code, 'GENERATION.FENCE_UNINITIALIZED', 'a missing store is not "highest 0"'); const f = BrokerFence.initialize(file, { authority: iss.authority, ledgerIdentity: 'led-1' }); const seen = []; const adapter = { call: async (op) => { seen.push(op); return 'ok' } }; const b = fencedAdapter(adapter, f)
  return (async () => {
    assert.equal(await b.call('x', {}, { generation: t3 }), 'ok'); assert.equal(await b.call('x', {}, { generation: t3 }), 'ok', 'the same generation again'); assert.equal(await b.call('x', {}, { generation: t4 }), 'ok')
    const forged = { doc: { ...t4.doc, generation: 99 }, signature: t4.signature }; const other = { ...iss.issue({ ledgerIdentity: 'led-OTHER', holder: 'h' }) }
    for (const g of [t3, 3, 4, 2 ** 40, 0, -1, undefined, '4', 4.5, null, {}, forged, t1, other]) await assert.rejects(() => b.call('y', {}, { generation: g }), (e) => /^GENERATION\.(STALE|MISSING|UNAUTHENTICATED|MALFORMED|SIGNATURE_INVALID|WRONG_LEDGER)$/.test(e.code), JSON.stringify(g)?.slice(0, 60)); assert.deepEqual(seen, ['x', 'x', 'x'], 'refused calls never reached the adapter (a bare number, a forged or another issuer\'s token, another ledger\'s token)')
    const restarted = fencedAdapter(adapter, new BrokerFence(file)); await assert.rejects(() => restarted.call('y', {}, { generation: t3 }), (e) => e.code === 'GENERATION.STALE'); assert.equal(new BrokerFence(file).highest, t4.doc.generation)
    assert.equal(new BrokerFence(path.join(dir, 'does-not-exist.json')).highest, null, 'missing state is unusable, never 0'); assert.throws(() => BrokerFence.initialize(file, { authority: iss.authority, ledgerIdentity: 'led-1' }), /EEXIST/, 'initialization never overwrites'); assert.throws(() => BrokerFence.initialize(path.join(dir, 'no-ledger.json'), { authority: iss.authority }), /FENCE_LEDGER_IDENTITY_REQUIRED/, 'D3.9-R2: a fence is always bound to a ledger identity')
    const { writeFileSync: wf } = await import('node:fs'); wf(file, '{corrupt'); const c = new BrokerFence(file); assert.equal(c.highest, null); assert.equal(c.admit(tok(9)).code, 'GENERATION.FENCE_STATE_CORRUPT', 'corrupt broker state refuses everything (TRU-8)')
  })()
})

test('release controller with a REAL kernel fixture exclusion + a fenced broker: the golden path completes and every effect carries the holder\'s generation; after a takeover the stale controller reaches NOTHING (its dispatch is refused at the validator, its ledger writes at the write fence, and the broker would refuse its generation anyway)', { skip: !supported }, async () => {
  const probe = await rh(); const n = name(); const iss = new GenerationIssuer(); const ex = await acquireFixtureExclusion(probe.ledger, n, { issuer: iss }); assert.equal(ex.ok, true); const x = ex.exclusion
  const h = probe; const fence = new BrokerFence(null, { authority: iss.authority, ledgerIdentity: h.ledger.meta('ledger_id') }); const real = h.github; const calls = []; const wrapped = fencedAdapter({ call: (op, args, o) => { calls.push(o.generation); return real.call(op, args, o) } }, fence)
  h.release.effects.adapter = wrapped; h.release.exclusion = x; h.merge.exclusion = x; h.merge.effects.adapter = wrapped; h.merge.effects.generation = () => x.generationToken; h.release.effects.generation = () => x.generationToken
  const a = api(h); const r = await h.drive({ until: () => st(h, a) === 'completed' || !!h.ledger.getSuspension(a), maxRounds: 2500 }); assert.ok(r.done && st(h, a) === 'completed', `${st(h, a)} ${h.ledger.getSuspension(a)?.cause ?? ''}`)
  assert.ok(calls.length >= 2 && calls.every((g) => g?.doc?.generation === 1), `every merge / release effect carried the signed generation-1 token (${calls.map((g) => g?.doc?.generation).join(',')})`); assert.equal(fence.highest, 1)
  const successor = iss.issue({ ledgerIdentity: h.ledger.meta('ledger_id'), holder: 'takeover' }); assert.equal(h.ledger.appendGeneration(successor, iss.authority).ok, true); assert.equal(x.verify(), false)
  assert.equal(fence.admit(successor).ok, true); await assert.rejects(() => wrapped.call('dispatch_workflow', {}, { generation: x.generationToken }), (e) => e.code === 'GENERATION.STALE', 'once the broker has served the successor, the stale generation is refused at the broker as well')
  await ex.release(); h.close()
})

test('process supervisor: identity is more than a pid; termination is PROVEN only by the supervisor\'s own exit event + a pid re-query — a claim, a copy of a proof, an unknown id and a kill request that did not end the process are all unproven', async (tc) => {
  const sup = new ProcessSupervisor(); tc.after(() => sup.killAllNow()); const s = sup.spawn({ command: process.execPath, args: ['-e', 'setInterval(()=>{},1000)'], id: 'w1', env: { SystemRoot: process.env.SystemRoot ?? '', PATH: process.env.PATH ?? '' } }); assert.equal(s.ok, true)
  const id = s.identity; assert.ok(Number.isSafeInteger(id.pid) && id.started_at > 0 && id.image === process.execPath && /^[0-9a-f]{64}$/.test(id.args_digest) && id.id === 'w1'); assert.equal(sup.alive('w1'), true)
  assert.deepEqual(sup.spawn({ command: process.execPath, args: [], id: 'w1' }), { ok: false, code: 'PROCESS.BAD_OR_DUPLICATE_ID' }); assert.deepEqual(sup.spawn({ command: process.execPath, args: [], id: '../x' }), { ok: false, code: 'PROCESS.BAD_OR_DUPLICATE_ID' })
  assert.deepEqual(await sup.terminate('nope'), { ok: false, code: 'PROCESS.UNKNOWN' })
  const noop = await sup.terminate('w1', { waitMs: 300, kill: async () => {} }); assert.deepEqual(noop, { ok: false, code: 'PROCESS.TERMINATION_UNPROVEN', detail: { exit_event_seen: false, pid_gone: false } }, 'a kill REQUEST that did not end the process is not termination'); assert.equal(sup.alive('w1'), true)
  const t = await sup.terminate('w1'); assert.equal(t.ok, true); assert.equal(sup.alive('w1'), false); assert.equal(verifyTerminationProof(t.proof), true); assert.equal(t.proof.observed_by, 'supervisor_child_handle')
  assert.equal(verifyTerminationProof({ ...t.proof }), false, 'a copy of a proof'); assert.equal(verifyTerminationProof({ identity: id, exit: { code: 0 }, pid_gone: true }), false, 'a claim of exit'); assert.equal(verifyTerminationProof(null), false)
  const again = await sup.terminate('w1'); assert.equal(again.ok, true, 'idempotent: an already-ended process still yields a proof from the handle')
})
