// D3.9-C/E — trusted-execution CONTROLS engineered in controlled fixtures: emergency containment (tick gate + dispatch-boundary guard), trusted runtime and closure validation, the independent freshness witness and the
// authenticated revocation chain. SIMULATED: no daemon, no account, no real owner key. Each control states what it does NOT establish (see the module headers and doc 66).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { generateKeyPairSync, sign } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { EmergencyContainment, composeGates } from '../orchestrator/containment/containment.mjs'
import { closureDigest, executableDigest, validateRuntime } from '../orchestrator/live/trusted-runtime.mjs'
import { REVOCATION_DOMAIN, REVOCATION_HEAD_DOMAIN, entryDigest, restoreAdmission, verifyCheckpoint, verifyRevocationChain } from '../orchestrator/restore/witness.mjs'
import { canonicalize } from '../lib/canonical.mjs'
import { rh, api, st, prodDispatches, toMergeEligible } from './d37-helpers.mjs'

const tmp = () => mkdtempSync(path.join(os.tmpdir(), 'dh39-ctl-'))
const ctmp = () => { const d = tmp(); EmergencyContainment.initialize(d); return d } // D3.9-R A1: a containment directory is valid only once INITIALIZED
const one = (h, sql, ...a) => h.ledger.db.prepare(sql).get(...a)

// ------------------------------------------------------------------------------------------------ containment
test('containment: the switch is a FILE; present in any form (JSON, garbage, a directory) engages it; missing does not; status is truthful (unknown until checked); engagement and release are recorded ONCE', async () => {
  const h = await rh(); const dir = ctmp(); const file = path.join(dir, 'kill-switch'); const c = new EmergencyContainment({ file, ledger: h.ledger, now: h.clock.now })
  assert.deepEqual(c.status(), { state: 'unknown' }, 'never a claimed "clear" before the first check'); assert.deepEqual(await c.ensure(), { ok: true }); assert.deepEqual(c.status(), { state: 'clear' })
  writeFileSync(file, JSON.stringify({ reason: 'owner: suspected credential exposure', at: 1234 })); assert.deepEqual(await c.ensure(), { ok: false, code: 'CONTAINMENT.ENGAGED' }); await c.ensure(); assert.deepEqual(c.status(), { state: 'engaged', reason: 'owner: suspected credential exposure', since: 1234 })
  assert.equal(one(h, "SELECT COUNT(*) n FROM recovery_history WHERE kind='containment_engaged'").n, 1, 'recorded once per engagement'); rmSync(file); assert.deepEqual(await c.ensure(), { ok: true }); assert.equal(one(h, "SELECT COUNT(*) n FROM recovery_history WHERE kind='containment_released'").n, 1)
  writeFileSync(file, 'not json at all'); assert.equal((await c.ensure()).ok, false, 'garbage still engages (fail closed)'); rmSync(file); mkdirSync(file); assert.equal((await c.ensure()).ok, false, 'a directory in its place still engages'); assert.deepEqual(c.status(), { state: 'engaged', reason: 'CONTAINMENT.SWITCH_UNREADABLE', since: null }); rmSync(file, { recursive: true })
  // D3.9-R A1 (SEC-01 / TRU-4) — INTENTIONAL, AUTHORIZED SEMANTIC CHANGE: this line used to assert that a missing directory is "not set" (clear). Only a positively established absent switch in a VALID
  // INITIALIZED directory is clear now; a missing directory ENGAGES (fail closed). Recorded in doc 69 §3 (A1).
  assert.deepEqual(new EmergencyContainment({ file: path.join(dir, 'no', 'such', 'dir', 'x') }).guard(), { ok: false, code: 'CONTAINMENT.ENGAGED', reason: 'CONTAINMENT.DIRECTORY_UNAVAILABLE' }, 'a missing directory engages'); h.close()
})

test('containment gate: while engaged the delivery, merge and release ticks make NOTHING progress (CONTAINMENT.ENGAGED), no intent / evidence / task state changes; releasing the switch lets the SAME flow complete', async () => {
  const h = await rh(); const dir = ctmp(); const file = path.join(dir, 'kill-switch'); const c = new EmergencyContainment({ file, ledger: h.ledger, now: h.clock.now }); h.delivery.sealGate = composeGates(c)
  const a = api(h); await h.drive({ until: () => st(h, a) === 'merged', maxRounds: 1500 }); assert.equal(st(h, a), 'merged')
  writeFileSync(file, JSON.stringify({ reason: 'drill', at: h.clock.now() })); const before = [one(h, 'SELECT COUNT(*) n FROM action_intents').n, one(h, 'SELECT COUNT(*) n FROM evidence').n, one(h, 'SELECT COUNT(*) n FROM releases').n, st(h, a)]
  for (let i = 0; i < 5; i += 1) for (const t of [h.delivery, h.merge, h.release]) { const r = await t.tick(); assert.equal(r.progressed, false); assert.equal(r.blocked, 'CONTAINMENT.ENGAGED') }
  assert.deepEqual([one(h, 'SELECT COUNT(*) n FROM action_intents').n, one(h, 'SELECT COUNT(*) n FROM evidence').n, one(h, 'SELECT COUNT(*) n FROM releases').n, st(h, a)], before); assert.equal(prodDispatches(h, 'production-release.yml').length, 0)
  rmSync(file); const r = await h.drive({ until: () => st(h, a) === 'completed', maxRounds: 2500 }); assert.ok(r.done && st(h, a) === 'completed', st(h, a)); h.close()
})

test('containment at the DISPATCH BOUNDARY: a switch engaged AFTER the tick gate passed still stops the effect — nothing is sent, nothing is recorded as sent (the intent stays `intended`, production ownership is retained), and the same effect dispatches once the switch is released', async () => {
  const h = await rh(); const dir = ctmp(); const file = path.join(dir, 'kill-switch'); const c = new EmergencyContainment({ file }); h.delivery.sealGate = { ensure: async () => ({ ok: true }), guard: () => c.guard() } // the tick gate is stale-clear; only the boundary guard sees the switch
  // D3.9-R A1: delivery publications are gated too now (SEC-01: they had no guard), so the switch is engaged only once the task is merge-eligible — the merge intent is the first effect after that
  const a = api(h); await toMergeEligible(h, a); writeFileSync(file, JSON.stringify({ reason: 'late', at: 1 }))
  for (let i = 0; i < 400 && !one(h, "SELECT 1 x FROM action_intents WHERE action='merge_pull_request'"); i += 1) { await h.engine.tick(); await h.delivery.tick(); await h.merge.tick(); h.clock.advance(60_000) }
  for (let i = 0; i < 40; i += 1) { await h.merge.tick(); h.clock.advance(1_000) } // short steps: the merge authorization must not simply EXPIRE while contained
  const mi = h.ledger.db.prepare("SELECT status, dispatched_at FROM action_intents WHERE action='merge_pull_request'").all(); assert.ok(mi.length >= 1, 'a merge intent exists'); assert.ok(mi.every((x) => x.status === 'intended' && x.dispatched_at === null), 'never marked dispatched'); assert.equal(h.github.s.ops.filter((o) => o.op === 'merge_pull').length, 0, 'nothing was sent')
  rmSync(file); const r = await h.drive({ until: () => st(h, a) === 'completed', maxRounds: 2500 }); assert.ok(r.done && st(h, a) === 'completed', st(h, a)); h.close()
})

// ------------------------------------------------------------------------------------------------ runtime + closure
test('trusted runtime: the pinned Node version AND executable (path + raw-byte sha256), EXACTLY the pinned options, only allowed environment names, no fixture / historical mode names, and the EXACT raw-byte closure digest — every deviation is a named refusal; an absent pin refuses', () => {
  const root = tmp(); mkdirSync(path.join(root, 'code', 'sub'), { recursive: true }); writeFileSync(path.join(root, 'code', 'a.mjs'), 'export const a = 1\n'); writeFileSync(path.join(root, 'code', 'sub', 'b.mjs'), 'export const b = 2\n'); writeFileSync(path.join(root, 'contract.json'), '{}\n')
  const paths = ['code', 'contract.json']; const digest = closureDigest(root, paths); assert.match(digest, /^[0-9a-f]{64}$/)
  const execPath = process.execPath; const exec_sha256 = executableDigest(execPath); assert.match(exec_sha256, /^[0-9a-f]{64}$/)
  // D3.9-R2 (N-8, intentional): PATH's VALUE is pinned and absolute (the former unpinned relative `PATH: 'x'` is refused now)
  const WIN_PATH = 'C:\\Windows\\System32'; const pin = { node_version: process.version, exec_path: execPath, exec_sha256, exec_argv: [], env_allow: [], env_values: { PATH: WIN_PATH }, closure: { paths, digest } }; const base = { pin, root, env: { PATH: WIN_PATH }, execArgv: [], version: process.version, execPath: execPath.toUpperCase().replace(/\\/g, '/'), platform: 'win32' }
  if (process.platform !== 'win32') base.execPath = execPath
  assert.deepEqual(validateRuntime(base), { ok: true, problems: [], assurance: 'verified_at_check_time' }, 'the path compare is case / separator-insensitive on win32; the assurance is check-time only')
  const bad = (o) => validateRuntime({ ...base, ...o }).problems
  assert.deepEqual(bad({ pin: null }), ['RUNTIME.PIN_MISSING']); assert.deepEqual(bad({ pin: { ...pin, closure: { paths, digest: 'short' } } }), ['RUNTIME.PIN_MISSING']); assert.deepEqual(bad({ pin: { ...pin, extra: 1 } }), ['RUNTIME.PIN_UNKNOWN_FIELD'])
  assert.deepEqual(bad({ version: 'v22.23.2' }), ['RUNTIME.NODE_VERSION:v22.23.2'], 'the alternate Node 22 is not the authorized runtime'); assert.ok(bad({ execPath: 'C:\\Users\\x\\pi-node\\node.exe' }).includes('RUNTIME.EXECUTABLE_NOT_PINNED')); assert.deepEqual(bad({ pin: { ...pin, exec_path: undefined } }), ['RUNTIME.EXECUTABLE_PIN_MISSING'])
  assert.deepEqual(bad({ pin: { ...pin, exec_sha256: undefined } }), ['RUNTIME.EXECUTABLE_DIGEST_PIN_MISSING']); assert.deepEqual(bad({ pin: { ...pin, exec_sha256: 'f'.repeat(64) } }), ['RUNTIME.EXECUTABLE_DIGEST_MISMATCH'], 'another binary at the pinned path')
  assert.ok(bad({ pin: { ...pin, env_allow: ['NODE_OPTIONS'] }, env: { PATH: WIN_PATH, NODE_OPTIONS: '--require x' } }).some((p) => /NODE_OPTIONS/.test(p)), 'a code-injecting name stays refused EVEN IF someone pins it (D3.9-R binding follow-up: M153 survived without this case)')
  for (const a of ['--require', '--import', '--loader', '--experimental-vm-modules', '--inspect', '--inspect-brk=9229', '--eval', '--conditions=x']) assert.deepEqual(bad({ execArgv: [a] }), [`RUNTIME.OPTION_REFUSED:${a}`], a)
  for (const k of ['NODE_OPTIONS', 'NODE_PATH', 'NODE_EXTRA_CA_CERTS', 'node_options', 'DH3_FIXTURE_MODE', 'HISTORICAL_FIXTURE', 'X_SIMULATED_X']) assert.ok(bad({ env: { [k]: '1' } }).some((p) => p.startsWith('RUNTIME.ENV_REFUSED:')), k)
  // update B (M-2): by prefix, so also a name nobody listed, in any case, and although the pin names it; a harmless name the pin names is accepted
  for (const k of ['NODE_COMPILE_CACHE', 'node_compile_cache', 'SSLKEYLOGFILE', 'SSL_CERT_FILE', 'OPENSSL_CONF', 'OPENSSL_MODULES', 'UV_USE_IO_URING', 'ICU_DATA', 'icu_timezone_files_dir', 'HTTPS_PROXY', 'no_proxy', 'npm_config_https_proxy', 'COR_ENABLE_PROFILING', 'cor_profiler', 'CORECLR_PROFILER_PATH', 'DOTNET_STARTUP_HOOKS', 'dotnet_root', 'COMPlus_Version', 'APPDOMAIN_MANAGER_ASM']) assert.deepEqual(bad({ pin: { ...pin, env_allow: [k] }, env: { PATH: WIN_PATH, [k]: '1' } }), [`RUNTIME.ENV_REFUSED:${k}`], k)
  assert.deepEqual(bad({ pin: { ...pin, env_allow: ['MY_NODE_NAME', 'PROXY_MODE', 'DECOR_X', 'MY_DOTNET_X'] }, env: { PATH: WIN_PATH, MY_NODE_NAME: '1', PROXY_MODE: '1', DECOR_X: '1', MY_DOTNET_X: '1' } }), [])
  // D3.9-R A5 — INTENTIONAL change: the closure digest is over RAW BYTES now (it used to normalize CRLF -> LF); an edited line ending is a change
  writeFileSync(path.join(root, 'code', 'a.mjs'), 'export const a = 1\r\n'); assert.deepEqual(bad({}), ['RUNTIME.CLOSURE_DIGEST_MISMATCH'], 'raw bytes: a CRLF rewrite is detected'); writeFileSync(path.join(root, 'code', 'a.mjs'), 'export const a = 1\n'); assert.equal(validateRuntime(base).ok, true)
  writeFileSync(path.join(root, 'code', 'a.mjs'), 'export const a = 2\n'); assert.deepEqual(bad({}), ['RUNTIME.CLOSURE_DIGEST_MISMATCH'], 'an edited file'); writeFileSync(path.join(root, 'code', 'a.mjs'), 'export const a = 1\n'); assert.equal(validateRuntime(base).ok, true)
  writeFileSync(path.join(root, 'code', 'extra.mjs'), 'x'); assert.deepEqual(bad({}), ['RUNTIME.CLOSURE_DIGEST_MISMATCH'], 'an added file'); rmSync(path.join(root, 'code', 'extra.mjs')); rmSync(path.join(root, 'code', 'sub', 'b.mjs')); assert.deepEqual(bad({}), ['RUNTIME.CLOSURE_DIGEST_MISMATCH'], 'a removed file')
  assert.notEqual(closureDigest(root, ['code']), closureDigest(root, ['code', 'missing']), 'a missing pinned path changes the digest')
})

// ------------------------------------------------------------------------------------------------ witness
test('freshness witness: the reader signs strictly increasing checkpoints of the ledger it reads and REFUSES to sign a rolled-back or re-identified ledger; a restore from a backup older than the newest checkpoint (or of another ledger, or with no witness) is refused', async () => {
  const h = await rh(); const a = api(h); await h.drive({ until: () => st(h, a) === 'merged', maxRounds: 1500 }); const op = () => h.delivery.verifier.handle('observe_ledger_checkpoint', {}); const pol = h.delivery.policy
  const c1 = await op(); assert.equal(c1.ok, true, c1.code); const v1 = verifyCheckpoint(c1.envelope, { policy: pol, now: h.clock.now() }); assert.equal(v1.ok, true); assert.equal(v1.details.checkpoint_seq, 1); assert.equal(v1.details.ledger_identity, h.ledger.meta('ledger_id'))
  await h.drive({ maxRounds: 40 }); const c2 = await op(); const v2 = verifyCheckpoint(c2.envelope, { policy: pol, now: h.clock.now() }); assert.equal(v2.details.checkpoint_seq, 2); assert.ok(v2.details.authority_seq >= v1.details.authority_seq)
  const forged = structuredClone(c2.envelope); forged.payload.details.authority_seq = 0; assert.equal(verifyCheckpoint(forged, { policy: pol, now: h.clock.now() }).ok, false, 'an altered checkpoint has no valid signature'); assert.equal(verifyCheckpoint(null, { policy: pol, now: 1 }).ok, false)
  assert.deepEqual(restoreAdmission({ authority_seq: v2.details.authority_seq }, v2.details), { ok: true }); assert.deepEqual(restoreAdmission({ authority_seq: v2.details.authority_seq - 1 }, v2.details), { ok: false, code: 'RESTORE.BACKUP_OLDER_THAN_WITNESS' })
  assert.equal(restoreAdmission({ authority_seq: 999, ledger_identity: 'led-other' }, v2.details).code, 'RESTORE.BACKUP_OF_ANOTHER_LEDGER'); assert.equal(restoreAdmission({ authority_seq: 'x' }, v2.details).code, 'RESTORE.BACKUP_OLDER_THAN_WITNESS'); assert.equal(restoreAdmission({ authority_seq: 5 }, null).code, 'RESTORE.WITNESS_UNAVAILABLE', 'no witness: never a pass')
  // the reader never signs a rolled-back ledger: rewind the authority log and ask again
  h.ledger.db.exec("DROP TRIGGER IF EXISTS authority_log_append_only_d"); for (const t of h.ledger.db.prepare("SELECT name FROM sqlite_master WHERE type='trigger' AND tbl_name='authority_log'").all()) h.ledger.db.exec(`DROP TRIGGER IF EXISTS ${t.name}`)
  h.ledger.db.prepare('DELETE FROM authority_log WHERE seq=(SELECT MAX(seq) FROM authority_log)').run(); const rolled = await op(); assert.equal(rolled.ok, false); assert.equal(rolled.code, 'WITNESS.LEDGER_ROLLED_BACK')
  h.ledger.setMeta('ledger_id', 'led-impostor'); const re = await op(); assert.equal(re.ok, false); assert.ok(['WITNESS.LEDGER_ROLLED_BACK', 'WITNESS.LEDGER_IDENTITY_CHANGED'].includes(re.code)); h.close()
})

// ------------------------------------------------------------------------------------------------ revocation chain
const keypair = () => { const { privateKey, publicKey } = generateKeyPairSync('ed25519'); return { privateKey, public_key: publicKey.export({ type: 'spki', format: 'der' }).toString('base64') } }
const sig = (domain, doc, k, keyId) => ({ alg: 'ed25519', key_id: keyId, value: sign(null, Buffer.from(`${domain}${canonicalize(doc)}`, 'utf8'), k.privateKey).toString('base64') })
function chain(k, keyId, revoked) {
  const entries = []; let prev = '0'.repeat(64)
  revoked.forEach((rk, i) => { const e = { seq: i + 1, key_id: rk, at: 1000 + i, prev_digest: prev }; e.signature = sig(REVOCATION_DOMAIN, { seq: e.seq, key_id: e.key_id, at: e.at, prev_digest: e.prev_digest }, k, keyId); entries.push(e); prev = entryDigest(e) })
  const doc = { count: entries.length, head_digest: prev }; return { entries, head: { doc, signature: sig(REVOCATION_HEAD_DOMAIN, doc, k, keyId) } }
}
test('revocation chain: hash-chained, owner-signed entries under an owner-signed head — a gap, a reorder, a forged entry, a forged head, a TRUNCATED tail (the latest revocation omitted) and extra entries are all detected', () => {
  const owner = keypair(); const stranger = keypair(); const keys = { 'owner-1': { public_key: owner.public_key } }; const good = chain(owner, 'owner-1', ['k-a', 'k-b', 'k-c'])
  assert.deepEqual(verifyRevocationChain(good, keys), { ok: true, revoked: ['k-a', 'k-b', 'k-c'], count: 3 }); assert.deepEqual(verifyRevocationChain(chain(owner, 'owner-1', []), keys), { ok: true, revoked: [], count: 0 })
  const c = (f) => { const x = structuredClone(good); f(x); return verifyRevocationChain(x, keys).code }
  assert.equal(c((x) => { x.entries.splice(1, 1) }), 'REVOCATION.SEQUENCE_GAP', 'a middle entry omitted'); assert.equal(c((x) => { x.entries.reverse() }), 'REVOCATION.SEQUENCE_GAP', 'reordered')
  assert.equal(c((x) => { x.entries.pop() }), 'REVOCATION.TRUNCATED', 'the LATEST revocation omitted while the signed head still counts it'); assert.equal(c((x) => { x.entries.push({ ...x.entries[0], seq: 4 }) }), 'REVOCATION.CHAIN_BROKEN')
  assert.equal(c((x) => { x.entries[1].key_id = 'k-x' }), 'REVOCATION.ENTRY_NOT_SIGNED_BY_OWNER', 'an entry altered after signing'); assert.equal(c((x) => { x.entries[0].signature = sig(REVOCATION_DOMAIN, { seq: 1, key_id: 'k-a', at: 1000, prev_digest: '0'.repeat(64) }, stranger, 'owner-1') }), 'REVOCATION.ENTRY_NOT_SIGNED_BY_OWNER', 'signed by a key that is not the owner\'s')
  assert.equal(c((x) => { x.head.signature = sig(REVOCATION_HEAD_DOMAIN, x.head.doc, stranger, 'owner-1') }), 'REVOCATION.HEAD_NOT_SIGNED_BY_OWNER'); assert.equal(c((x) => { x.head.signature.key_id = 'unknown' }), 'REVOCATION.HEAD_NOT_SIGNED_BY_OWNER'); assert.equal(c((x) => { x.head.doc.count = 2; x.head.signature = sig(REVOCATION_HEAD_DOMAIN, x.head.doc, owner, 'owner-1') }), 'REVOCATION.EXTRA_ENTRIES')
  assert.equal(c((x) => { x.head.doc.head_digest = 'f'.repeat(64); x.head.signature = sig(REVOCATION_HEAD_DOMAIN, x.head.doc, owner, 'owner-1') }), 'REVOCATION.HEAD_MISMATCH'); assert.equal(verifyRevocationChain(null, keys).code, 'REVOCATION.MALFORMED'); assert.equal(verifyRevocationChain({ entries: [], head: {} }, keys).code, 'REVOCATION.MALFORMED')
  // domain separation: a head signature cannot be replayed as an entry signature (and vice versa)
  const replay = structuredClone(good); replay.entries[0].signature = sig(REVOCATION_HEAD_DOMAIN, { seq: 1, key_id: 'k-a', at: 1000, prev_digest: '0'.repeat(64) }, owner, 'owner-1'); assert.equal(verifyRevocationChain(replay, keys).code, 'REVOCATION.ENTRY_NOT_SIGNED_BY_OWNER')
})
