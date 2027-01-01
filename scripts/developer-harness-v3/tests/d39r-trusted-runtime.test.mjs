// D3.9-R A5 (review SEC-05, SEC-15, TRU-5, TRU-9, TRU-10) — positive runtime allowlists, raw-byte integrity, assembly that establishes its facts itself, and port contracts that match their callers. SIMULATED: pure
// checks on synthetic inputs; nothing is executed with the refused options. VERIFIED AT CHECK TIME only — enforcement of the file actually executed is OS work (B-INFRA) and is not claimed.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { linkSync, mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { BASE_ENV_ALLOW, closureDigest, closureHazards, executableDigest, validateRuntime } from '../orchestrator/live/trusted-runtime.mjs'
import { GATES } from '../orchestrator/activation-gates.mjs'
import { LIVE_PORTS, PortRuntime, assembleTrusted, createLivePort, isLivePort } from '../orchestrator/live/adapter-ports.mjs'
import { portsWithinCeiling } from '../orchestrator/milestones.mjs'
import { RegisterBoundPortRuntime, createInertTestPort } from './support/inert-live-assembly.mjs'
import { EmergencyContainment, containmentIdentity } from '../orchestrator/containment/containment.mjs'
import { BrokerFence } from '../orchestrator/exclusion/generation.mjs'
import { GenerationIssuer } from '../orchestrator/issuer/generation-issuer.mjs'
import { rh } from './d37-helpers.mjs'

const tmp = () => mkdtempSync(path.join(os.tmpdir(), 'dh39r-a5-'))
const SAFE_PATH = process.platform === 'win32' ? 'C:\\Windows\\System32' : '/usr/bin'
function fixture() {
  const root = tmp(); mkdirSync(path.join(root, 'code')); writeFileSync(path.join(root, 'code', 'a.mjs'), 'export const a = 1\n'); const paths = ['code']
  // D3.9-R2 (N-8, intentional): PATH's VALUE is pinned (env_values) and must be absolute entries — the former unpinned relative `PATH: 'x'` is now refused
  const pin = { node_version: process.version, exec_path: process.execPath, exec_sha256: executableDigest(process.execPath), exec_argv: [], env_allow: [], env_values: { PATH: SAFE_PATH }, closure: { paths, digest: closureDigest(root, paths) } }
  const base = { pin, root, env: { PATH: SAFE_PATH }, execArgv: [], version: process.version, execPath: process.execPath, platform: process.platform }
  return { root, pin, base, bad: (o) => validateRuntime({ ...base, ...o }).problems }
}

test('A5 TRU-5 reproduction (fixed): every bypass of the former deny-lists is refused — -r, --env-file, --snapshot-blob, -e, --expose-internals, OPENSSL_CONF, a proxy, NODE_ICU_DATA, SSL_CERT_FILE (they all used to pass)', () => {
  const f = fixture(); assert.equal(validateRuntime(f.base).ok, true, 'control')
  for (const argv of [['-r', 'C:/evil.cjs'], ['--env-file=C:/x.env'], ['--snapshot-blob', 'C:/x.blob'], ['-e', 'evil()'], ['--expose-internals'], ['-p', '1'], ['--import=x'], ['--no-warnings']]) assert.ok(f.bad({ execArgv: argv }).some((p) => p.startsWith('RUNTIME.OPTION_REFUSED:')), argv.join(' '))
  for (const env of [{ OPENSSL_CONF: 'C:/evil.cnf' }, { NODE_USE_ENV_PROXY: '1', HTTPS_PROXY: 'http://x' }, { NODE_ICU_DATA: 'C:/x' }, { SSL_CERT_FILE: 'C:/ca.pem' }, { SOMETHING_NEW: '1' }, { npm_config_x: '1' }]) assert.ok(f.bad({ env }).some((p) => p.startsWith('RUNTIME.ENV_REFUSED:')), Object.keys(env).join(','))
})

test('A5: the allowlists are POSITIVE — the exact pinned option list (order included) and pinned environment names pass; anything else, and a pinned forbidden name, is refused; an unknown pin field refuses', () => {
  const f = fixture(); const pin = { ...f.pin, exec_argv: ['--max-old-space-size=512'], env_allow: ['DH3_ROLE', 'NODE_OPTIONS'] }
  assert.equal(validateRuntime({ ...f.base, pin, execArgv: ['--max-old-space-size=512'], env: { PATH: SAFE_PATH, DH3_ROLE: 'controller' } }).ok, true)
  assert.deepEqual(validateRuntime({ ...f.base, pin, execArgv: [] }).problems, ['RUNTIME.OPTION_REFUSED:<not-the-pinned-list>'], 'a missing pinned option')
  assert.deepEqual(validateRuntime({ ...f.base, pin, execArgv: ['--max-old-space-size=512', '--max-old-space-size=512'] }).problems, ['RUNTIME.OPTION_REFUSED:<not-the-pinned-list>'], 'a repeated option')
  assert.deepEqual(validateRuntime({ ...f.base, pin, execArgv: ['--max-old-space-size=512'], env: { NODE_OPTIONS: '--require x' } }).problems, ['RUNTIME.ENV_REFUSED:NODE_OPTIONS'], 'pinning a forbidden name does not allow it')
  assert.ok(BASE_ENV_ALLOW.includes('PATH')); assert.deepEqual(f.bad({ pin: { ...f.pin, surprise: true } }), ['RUNTIME.PIN_UNKNOWN_FIELD']); assert.deepEqual(f.bad({ pin: { ...f.pin, exec_argv: 'none' } }), ['RUNTIME.PIN_MISSING'])
  assert.deepEqual(f.bad({ pin: { ...f.pin, closure: { ...f.pin.closure, paths: ['../outside'] } } }), ['RUNTIME.PIN_MISSING'], 'a closure path outside the root is not a pin')
})

test('A5: raw bytes, identity and links — a symlink / junction, a hard link or a missing path inside the closure is a hazard (refused); a linked executable is not a regular file', () => {
  const f = fixture(); writeFileSync(path.join(f.root, 'code', 'a.mjs'), 'export const a = 1\r\n'); assert.deepEqual(f.bad({}), ['RUNTIME.CLOSURE_DIGEST_MISMATCH'], 'CRLF is a change')
  writeFileSync(path.join(f.root, 'code', 'a.mjs'), 'export const a = 1\n'); assert.equal(validateRuntime(f.base).ok, true)
  const other = tmp(); writeFileSync(path.join(other, 'evil.mjs'), 'x'); let linked = false; try { symlinkSync(other, path.join(f.root, 'code', 'j'), 'junction'); linked = true } catch { linked = false }
  if (linked) { assert.ok(closureHazards(f.root, ['code']).includes('LINK:code/j')); assert.ok(f.bad({}).includes('RUNTIME.CLOSURE_HAZARD:LINK:code/j')) }
  const g = fixture(); let hard = false; try { linkSync(path.join(g.root, 'code', 'a.mjs'), path.join(tmp(), 'alias.mjs')); hard = true } catch { hard = false }
  if (hard) assert.ok(g.bad({}).includes('RUNTIME.CLOSURE_HAZARD:HARDLINK:code/a.mjs'), 'a hard-linked closure file can be changed through another name')
  assert.ok(closureHazards(g.root, ['missing']).includes('MISSING:missing')); assert.equal(executableDigest(path.join(tmp(), 'nope.exe')), null)
})

test('A5 TRU-9 / SEC-15 reproduction (fixed): the trusted assembly establishes its facts ITSELF — a caller-authored `{ok:true}` runtime, a self-declared live port and a simulated or look-alike effect gate are refused against the real environment', async () => {
  const ports = Object.fromEntries(Object.keys(LIVE_PORTS).map((k) => [k, { kind: 'live', label: 'live' }]))
  const r = assembleTrusted({ runtime: { ok: true }, ports, effectGate: { simulated: false, problems: [], admit: () => ({ ok: true }) } }); assert.equal(r.ok, false)
  assert.ok(r.problems.includes('RUNTIME.NOT_VALIDATED'), 'a self-attested runtime result is not a validation'); assert.ok(r.problems.includes('ASSEMBLY.EFFECT_GATE_NOT_TRUSTED')); assert.ok(r.problems.includes('ASSEMBLY.PORT_NOT_MINTED:session_execution')); assert.ok(r.problems.includes('ASSEMBLY.PORT_ABOVE_CEILING:merger'), 'a port above the ceiling is refused by name, not as "not minted"'); assert.ok(!r.problems.includes('ASSEMBLY.PORT_NOT_MINTED:merger'))
  const h = await rh(); const r2 = assembleTrusted({ ports: Object.fromEntries(portsWithinCeiling().map((k) => [k, createLivePort(k)])), effectGate: h.merge.effectGate }); assert.ok(r2.problems.includes('ASSEMBLY.EFFECT_GATE_NOT_TRUSTED'), 'a SIMULATED gate is never a live gate')
  assert.ok(!r2.problems.some((p) => p.startsWith('ASSEMBLY.PORT_NOT_MINTED')), 'minted ports pass the minted check'); assert.equal(isLivePort({ ...createLivePort('publisher') }), false); assert.throws(() => createLivePort('merger'), (e) => e.code === 'MILESTONE.ABOVE_CEILING'); assert.equal(r2.ok, false, 'and the assembly still refuses (gates, exclusion, runtime)'); h.close()
})

test('A5 TRU-10: each write port accepts exactly the credential scope its CALLERS present (they used to disagree); writes need the generation fence AND read the containment switch themselves; transport errors are sanitized and in-flight aborts are explicit', async () => {
  const h = await rh(); assert.equal(LIVE_PORTS.publisher.role, h.credential.scope); assert.equal(LIVE_PORTS.merger.role, h.credentials.merge.scope); assert.equal(LIVE_PORTS.releaser.role, h.credentials.production_release.scope); assert.equal(LIVE_PORTS.recovery.role, h.credentials.production_recovery.scope); h.close()
  const closed = GATES.map((g) => ({ ...g, status: 'closed' })); const iss = new GenerationIssuer(); const tok = iss.issue({ ledgerIdentity: 'led-1', holder: 'x' }); const fence = new BrokerFence(null, { authority: iss.authority, ledgerIdentity: 'led-1' })
  const d = tmp(); const cid = containmentIdentity(d, { ledgerIdentity: 'led-1', authority: 'a'.repeat(64) }); EmergencyContainment.initialize(d, cid); const C = new EmergencyContainment({ file: path.join(d, 'kill-switch'), expected: cid }); const calls = [] // D3.9-R2 (N-9, intentional): bound to its intended identity
  const rt = (o = {}) => new RegisterBoundPortRuntime('merger', { transport: async (op) => { calls.push(op); return { status: 200 } }, gates: closed, fence, containment: C, ...o })
  assert.equal((await rt().call('merge_pull', {}, { credential: { scope: 'merge' }, generation: tok })).status, 200)
  await assert.rejects(() => rt({ containment: { guard: () => ({ ok: true }) } }).call('merge_pull', {}, { credential: { scope: 'merge' }, generation: tok }), (e) => e.code === 'ADAPTER.NO_CONTAINMENT', 'a look-alike switch')
  writeFileSync(path.join(d, 'kill-switch'), '{}'); await assert.rejects(() => rt().call('merge_pull', {}, { credential: { scope: 'merge' }, generation: tok }), (e) => e.code === 'ADAPTER.CONTAINMENT_ENGAGED'); assert.equal(calls.length, 1, 'refused before the transport')
  const ro = new RegisterBoundPortRuntime('production_reader', { transport: async () => ({ status: 200 }), gates: closed }); assert.equal((await ro.call('read_runs', {}, { credential: { scope: 'delivery_verifier' } })).status, 200, 'a READ needs neither fence nor switch')
  const leaky = new RegisterBoundPortRuntime('production_reader', { transport: async () => { throw Object.assign(new Error('token ghp_SECRET leaked in a message'), { reset_at: 123 }) }, gates: closed })
  await assert.rejects(() => leaky.call('read_runs', {}, { credential: { scope: 'delivery_verifier' } }), (e) => e.code === 'ADAPTER.TRANSPORT_FAILED' && !/SECRET/.test(e.message) && e.reset_at === 123)
  const ac = new AbortController(); const slow = new RegisterBoundPortRuntime('production_reader', { transport: async () => { ac.abort(); throw new Error('aborted') }, gates: closed })
  await assert.rejects(() => slow.call('read_runs', {}, { credential: { scope: 'delivery_verifier' }, signal: ac.signal }), (e) => e.code === 'ADAPTER.ABORTED_IN_FLIGHT')
})
