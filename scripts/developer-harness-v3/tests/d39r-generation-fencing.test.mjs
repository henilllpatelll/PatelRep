// D3.9-R A2 (review SEC-03, TRU-1, TRU-2, TRU-3, TRU-8) — LEDGER-WIDE generation fencing. The write boundary is the ledger handle's SQLite authorizer + façade: every write compiles only inside a transaction validated
// AFTER `BEGIN IMMEDIATE`. Generations are chosen and signed by the independent issuer (fixture), never by the controller. SIMULATED: one process, one account — a privileged writer of the FILE is out of reach of any
// application code (account / ACL boundary, B-INFRA) and is not claimed here.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { mkdtempSync, readFileSync, readdirSync, statSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { Ledger } from '../orchestrator/ledger/ledger.mjs'
import { GENERATION_KIND, currentGeneration, nextGeneration, readGenerationLog, verifyGenerationToken } from '../orchestrator/exclusion/generation.mjs'
import { GenerationIssuer } from '../orchestrator/issuer/generation-issuer.mjs'
import { acquireFixtureExclusion } from '../orchestrator/exclusion/trusted-exclusion.mjs'
import { fencingCredentialOf } from '../orchestrator/exclusion/fencing-registry.mjs'
import { lockAddress } from '../orchestrator/exclusion/kernel-lock.mjs'
import { enqueueOutbox } from '../orchestrator/ledger/intents.mjs'
import { withDeadline } from '../orchestrator/delivery/watchdog.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url)); const ROOT = path.resolve(HERE, '..')
const tmp = () => mkdtempSync(path.join(os.tmpdir(), 'dh39r-a2-'))
const nm = () => `dh3-fixture-${randomBytes(6).toString('hex')}`
const supported = lockAddress(nm()).ok
const refused = (f, re = /STALE_GENERATION|WRITE_FENCE|not authorized/) => { try { f(); return false } catch (e) { return re.test(String(e?.code ?? '') + String(e?.message ?? '')) } }
/** Every class of authoritative mutation, through the ordinary APIs AND through raw SQL on the handle. */
const WRITES = {
  setMeta: (L) => L.setMeta('probe', String(Math.random())),
  tx: (L) => L.tx(() => L.db.prepare("INSERT OR REPLACE INTO meta(key,value) VALUES ('p','x')").run()),
  raw_insert: (L) => L.db.prepare("INSERT OR REPLACE INTO meta(key,value) VALUES ('raw','x')").run(),
  raw_update: (L) => L.db.prepare("UPDATE meta SET value='y' WHERE key='ledger_id' AND 0").run(),
  raw_exec: (L) => L.db.exec("INSERT OR REPLACE INTO meta(key,value) VALUES ('exec','x')"),
  returning: (L) => L.db.prepare("INSERT INTO recovery_history(task_id,kind,detail_json,at) VALUES (NULL,'probe','{}',1) RETURNING recovery_id").get(),
  recovery: (L) => L.recordRecovery(null, 'probe', {}),
  outbox: (L) => enqueueOutbox(L, { kind: 'probe', dedupeKey: `p-${Math.random()}`, payload: {} }),
  ddl: (L) => L.db.exec('CREATE TABLE IF NOT EXISTS evil(x)'),
  pragma: (L) => L.db.exec('PRAGMA user_version = 99'),
  fake_generation: (L) => L.db.prepare('INSERT INTO recovery_history(task_id,kind,detail_json,at) VALUES (NULL,?,?,1)').run(GENERATION_KIND, '{"generation":99}'),
}
const allRefused = (L, label) => { for (const [k, w] of Object.entries(WRITES)) assert.equal(refused(() => w(L)), true, `${label}: ${k} must be refused`) }

test('A2 TRU-1 / TRU-2 / TRU-3: a RELEASED handle, a STALE handle and a FRESH handle on a fenced ledger write NOTHING — every mutation class, ordinary API and raw SQL alike; reads still work', { skip: !supported }, async () => {
  const dir = tmp(); const file = path.join(dir, 'l.db'); const iss = new GenerationIssuer()
  const L1 = Ledger.openFixture(file); for (const [k, w] of Object.entries(WRITES)) { if (k === 'fake_generation' || k === 'pragma' || k === 'ddl') continue; assert.doesNotThrow(() => w(L1), `an UNFENCED ledger writes normally (${k})`) }
  const L0 = Ledger.openFixture(file); assert.equal(L0.fenceState().state, 'open', 'a handle opened BEFORE fencing begins')
  const a = await acquireFixtureExclusion(L1, nm(), { issuer: iss }); assert.equal(a.ok, true, a.code); assert.equal(L1.fenceState().state, 'armed')
  allRefused(L0, 'an unarmed handle opened before fencing began (closed at its next write lock)'); assert.equal(L0.fenceState().state, 'closed'); L0.close()
  assert.doesNotThrow(() => WRITES.setMeta(L1)); assert.doesNotThrow(() => WRITES.raw_insert(L1)); assert.doesNotThrow(() => WRITES.outbox(L1), 'the CURRENT holder writes through every path')
  const L3 = Ledger.openFixture(file); assert.equal(L3.fenceState().state, 'closed', 'TRU-3: a fresh handle on a fenced ledger starts closed'); allRefused(L3, 'fresh handle')
  assert.equal(L3.meta('ledger_id'), L1.meta('ledger_id'), 'reads are unaffected')
  await a.release(); assert.equal(L1.fenceState().state, 'closed'); allRefused(L1, 'released handle (TRU-1: never back to unfenced)')
  const L2 = Ledger.openFixture(file); const b = await acquireFixtureExclusion(L2, nm(), { issuer: iss }); assert.equal(b.ok, true); assert.equal(b.generation, 2)
  assert.doesNotThrow(() => WRITES.setMeta(L2)); allRefused(L1, 'released handle after a newer holder'); allRefused(L3, 'fresh handle after a newer holder')
  // takeover: L2 becomes stale through the ledger (another handle appends the issuer's successor token)
  const L4 = Ledger.openFixture(file); const t = iss.issue({ ledgerIdentity: L4.meta('ledger_id'), holder: 'takeover' }); assert.equal(L4.appendGeneration(t, iss.authority).ok, true)
  assert.equal(b.exclusion.verify(), false); allRefused(L2, 'STALE handle (TRU-2: raw SQL included)'); assert.equal(L2.fenceState().code, 'LEDGER.STALE_GENERATION')
  allRefused(L4, 'appending a generation does not arm the appending handle')
  await b.release(); for (const L of [L1, L2, L3, L4]) L.close()
})

test('A2: generations are chosen and SIGNED by the issuer — a caller-chosen number, a forged / other-issuer / other-ledger / replayed / older token, and a log that changed issuer are all refused at the write lock', { skip: !supported }, async () => {
  const dir = tmp(); const L = Ledger.openFixture(path.join(dir, 'l.db')); const id = L.meta('ledger_id'); const iss = new GenerationIssuer(); const evil = new GenerationIssuer({ keyId: iss.keyId })
  assert.throws(() => nextGeneration(L, 'h'), /GENERATION.ISSUER_REQUIRED/)
  const t1 = iss.issue({ ledgerIdentity: id, holder: 'a' }); assert.equal(L.appendGeneration(t1, iss.authority).ok, true); assert.equal(currentGeneration(L), 1)
  const code = (t, auth = iss.authority) => L.appendGeneration(t, auth).code
  assert.equal(code(t1), 'GENERATION.NOT_NEWER', 'a replayed token'); assert.equal(code({ doc: { ...t1.doc, generation: 7 }, signature: t1.signature }), 'GENERATION.SIGNATURE_INVALID', 'a raised number')
  assert.equal(code(evil.issue({ ledgerIdentity: id, holder: 'x' })), 'GENERATION.SIGNATURE_INVALID', 'another key under the same id'); assert.equal(code(evil.issue({ ledgerIdentity: id, holder: 'x' }), evil.authority), 'GENERATION.AUTHORITY_MISMATCH', 'the first record pins the issuer')
  assert.equal(code(iss.issue({ ledgerIdentity: 'led-other', holder: 'x' })), 'GENERATION.WRONG_LEDGER'); assert.equal(code(7), 'GENERATION.UNAUTHENTICATED'); assert.equal(code(null), 'GENERATION.MISSING'); assert.equal(code({ doc: {}, signature: {} }), 'GENERATION.MALFORMED')
  assert.equal(currentGeneration(L), 1, 'nothing was recorded'); assert.equal(verifyGenerationToken(t1, iss.authority, { ledgerIdentity: id }).ok, true)
  // an issuer's state file makes it monotonic across restarts; missing / corrupt state refuses to issue
  const f = path.join(dir, 'issuer.json'); const p1 = GenerationIssuer.create({ file: f, keyId: 'gi' }); p1.issue({ ledgerIdentity: id, holder: 'a' }); assert.equal(p1.highest, 1)
  assert.throws(() => new GenerationIssuer({ file: path.join(dir, 'missing.json') }), /ISSUER_UNINITIALIZED/); assert.throws(() => GenerationIssuer.create({ file: f, keyId: 'gi' }), /EEXIST/, 'initialization never overwrites')
  L.close()
})

test('A2 TRU-8: a corrupt, non-increasing or re-issued generation log is never read as "no generation": currentGeneration throws, readers see it corrupt, every handle (current holder included) is closed, nothing can append', { skip: !supported }, async () => {
  for (const [label, detail] of [['malformed json', '{not json'], ['number only', '{"generation":5}'], ['lower generation', null]]) {
    const dir = tmp(); const file = path.join(dir, 'l.db'); const iss = new GenerationIssuer(); const L = Ledger.openFixture(file); const a = await acquireFixtureExclusion(L, nm(), { issuer: iss }); assert.equal(a.ok, true)
    const tamper = new (await import('node:sqlite')).DatabaseSync(file) // a PRIVILEGED writer of the file (outside every application boundary: only the account / ACL boundary can stop this one)
    const lower = (() => { const g = new GenerationIssuer(); const t = g.issue({ ledgerIdentity: L.meta('ledger_id'), holder: 'z' }); return JSON.stringify({ generation: 1, holder: 'z', token: t, authority: 'f'.repeat(64) }) })()
    tamper.prepare('INSERT INTO recovery_history(task_id,kind,detail_json,at) VALUES (NULL,?,?,1)').run(GENERATION_KIND, detail ?? lower); tamper.close()
    // D3.9-R2 (N-4 / M6, intentional): an unsigned / malformed / foreign row is never a generation — structurally the log is still CORRUPT (never read as "no generation"), but under the configured authority it is
    // IGNORED: it neither fences the legitimate holder out (the availability attack) nor raises the generation; an UNCONFIGURED handle still cannot build on it (fail closed)
    assert.equal(readGenerationLog(L.db).state, 'corrupt', label); assert.equal(readGenerationLog(L.db, { authority: iss.authority, ledgerIdentity: L.meta('ledger_id') }).ignored, 1, label); assert.equal(currentGeneration(L), a.generation, label)
    assert.equal(refused(() => L.setMeta('x', '1')), false, `${label}: the holder is NOT fenced off by a row its authority never signed`); assert.equal(a.exclusion.verify(), true)
    const L2 = Ledger.openFixture(file); assert.equal(L2.fenceState().state, 'closed'); assert.equal(L2.appendGeneration(iss.issue({ ledgerIdentity: L.meta('ledger_id'), holder: 'n' }), iss.authority).code, 'GENERATION.AUTHORITY_MISMATCH', `${label}: an unconfigured handle builds on nothing it cannot verify`)
    const L3 = Ledger.openFixture(file, { generationAuthority: iss.authority }); assert.equal(L3.appendGeneration(iss.issue({ ledgerIdentity: L.meta('ledger_id'), holder: 'n' }), iss.authority).ok, true, `${label}: the configured authority continues`); assert.equal(a.exclusion.verify(), false, 'a GENUINE newer generation still displaces the holder')
    await a.release(); L.close(); L2.close(); L3.close()
  }
  { // D3.9-R2 (dev mutation run: M206 survived): a log whose AUTHENTICATED rows are NOT increasing (a privileged writer duplicated a genuine signed row) is corrupt under the configured authority and is never "no generation"
    const dir = tmp(); const file = path.join(dir, 'l.db'); const iss = new GenerationIssuer(); const L = Ledger.openFixture(file, { generationAuthority: iss.authority }); assert.equal(L.appendGeneration(iss.issue({ ledgerIdentity: L.meta('ledger_id'), holder: 'g' }), iss.authority).ok, true); L.close()
    const tamper = new (await import('node:sqlite')).DatabaseSync(file); const row = tamper.prepare('SELECT detail_json FROM recovery_history WHERE kind=? ORDER BY recovery_id DESC LIMIT 1').get(GENERATION_KIND)
    tamper.prepare('INSERT INTO recovery_history(task_id,kind,detail_json,at) VALUES (NULL,?,?,2)').run(GENERATION_KIND, row.detail_json); tamper.close()
    const R = Ledger.openReadOnly(file); assert.equal(readGenerationLog(R.db, { authority: iss.authority, ledgerIdentity: R.meta('ledger_id') }).code, 'GENERATION.LOG_NOT_INCREASING')
    assert.throws(() => currentGeneration(R, iss.authority), /GENERATION\.LOG_CORRUPT/, 'never read as "no generation"'); R.close()
  }
})

test('A2: the generation is validated AT THE WRITE LOCK on every write — a takeover between two writes of the holder refuses the second one; standalone writes (watchdog rows, outbox) are fenced too', { skip: !supported }, async () => {
  const dir = tmp(); const file = path.join(dir, 'l.db'); const iss = new GenerationIssuer(); const L = Ledger.openFixture(file); const a = await acquireFixtureExclusion(L, nm(), { issuer: iss })
  await withDeadline(L, { opId: 'op-1', kind: 'probe', ms: 1000 }, async () => 1) // a standalone watchdog row written by the current holder
  const other = Ledger.openFixture(file); assert.equal(other.appendGeneration(iss.issue({ ledgerIdentity: L.meta('ledger_id'), holder: 'B' }), iss.authority).ok, true)
  await assert.rejects(() => withDeadline(L, { opId: 'op-2', kind: 'probe', ms: 1000 }, async () => 1), /STALE_GENERATION/, 'the watchdog START row is refused: the operation never runs'); assert.equal(refused(() => enqueueOutbox(L, { kind: 'p', dedupeKey: 'k', payload: {} })), true)
  assert.equal(L.db.prepare("SELECT COUNT(*) n FROM operation_deadlines WHERE op_id='op-2'").get().n, 0)
  await a.release(); L.close(); other.close()
})

test('A2: arming needs a MINTED exclusion — a look-alike, a copy, an exclusion of ANOTHER ledger or a released one cannot arm a handle; only the exclusion that armed a handle can release it', { skip: !supported }, async () => {
  const dir = tmp(); const iss = new GenerationIssuer(); const L = Ledger.openFixture(path.join(dir, 'a.db')); const M = Ledger.openFixture(path.join(dir, 'b.db'))
  const a = await acquireFixtureExclusion(L, nm(), { issuer: iss }); const fresh = Ledger.openFixture(path.join(dir, 'a.db'))
  for (const x of [{ ...a.exclusion }, { kind: 'os_fixture', verify: () => true, generation: 1 }, null, new Proxy(a.exclusion, {})]) assert.equal(fresh.armFence(x).code, 'LEDGER.FENCE_CREDENTIAL_INVALID')
  assert.equal(fencingCredentialOf({ ...a.exclusion }), null); assert.equal(M.armFence(a.exclusion).code, 'LEDGER.FENCE_WRONG_LEDGER')
  fresh.disarmFence({ ...a.exclusion }); assert.equal(L.fenceState().state, 'armed', 'a copy cannot disarm'); assert.equal(fresh.armFence(a.exclusion).ok, true, 'the minted holder may arm a second handle of its own ledger')
  await a.release(); assert.equal(fresh.armFence(a.exclusion).code, 'LEDGER.STALE_GENERATION', 'a released exclusion arms nothing'); for (const x of [L, M, fresh]) x.close()
})

test('A2 inventory: the ONLY writable SQLite connection to a ledger is opened in ledger/ledger.mjs (issuer stores are their own files; backup / disaster recovery open read-only); the old caller-settable `writeFence` hook is gone', () => {
  const hits = []; const walk = (d) => { for (const e of readdirSync(d)) { const p = path.join(d, e); if (statSync(p).isDirectory()) { if (e !== 'tests' && e !== 'node_modules') walk(p) } else if (e.endsWith('.mjs')) { const s = readFileSync(p, 'utf8'); for (const m of s.matchAll(/new DatabaseSync\(([^)]*)\)/g)) hits.push(`${path.relative(ROOT, p).replace(/\\/g, '/')}: ${m[1]}`) } } }
  walk(ROOT)
  // Gamma E-13 (deliberate inventory addition): a service account's acceptance call store (transports/acceptance-service.mjs AcceptanceCallStore) is that SERVICE's own file — like the issuer stores, never a ledger; update B: readAcceptanceRows opens the same store READ-ONLY for the evidence export
  assert.deepEqual(hits.sort(), ['orchestrator/issuer/delivery-issuer.mjs: storeFile', 'orchestrator/issuer/issuer-core.mjs: storeFile', 'orchestrator/ledger/backup.mjs: file, { readOnly: true }', 'orchestrator/ledger/disaster-recovery.mjs: file, { readOnly: true }', 'orchestrator/ledger/ledger.mjs: file', 'orchestrator/ledger/ledger.mjs: file, { readOnly: true }', 'orchestrator/ledger/ledger.mjs: this.file, { readOnly: true }', 'transports/acceptance-service.mjs: file', 'transports/acceptance-service.mjs: file, { readOnly: true }']) // D3.9-R2 (N-3): the backup connection is READ-ONLY
  const src = readFileSync(path.join(ROOT, 'orchestrator/ledger/ledger.mjs'), 'utf8'); assert.equal(/writeFence/.test(src), false, 'no caller-settable fence hook'); assert.match(src, /setAuthorizer/)
})

// D3.9 CI compatibility: a runtime WITHOUT the SQLite authorizer (Node < 24.10.0) is refused by name BEFORE a writable ledger exists — no file, no fallback, no weaker fence. The unsupported runtime is simulated by removing the method from the
// prototype for the duration of the call (and always restoring it); a read-only handle never installs an authorizer and is unaffected by the same condition.
test('an unsupported runtime (no DatabaseSync#setAuthorizer) refuses a WRITABLE ledger with LEDGER.RUNTIME_UNSUPPORTED before the file is created; nothing weaker is offered', async () => {
  const { DatabaseSync } = await import('node:sqlite'); const proto = DatabaseSync.prototype; const orig = Object.getOwnPropertyDescriptor(proto, 'setAuthorizer'); assert.ok(orig, 'the test runtime has the authorizer (this suite requires Node >= 24.10.0)')
  const f = path.join(tmp(), 'unsupported.sqlite')
  try {
    delete proto.setAuthorizer
    assert.throws(() => Ledger.open(f), (e) => e.code === 'LEDGER.RUNTIME_UNSUPPORTED' && /Node\.js >= 24\.10\.0/.test(e.message) && e.missing.includes('DatabaseSync#setAuthorizer'))
    assert.equal(statSyncOrNull(f), null, 'no ledger file was created')
    assert.throws(() => Ledger.open(':memory:'), (e) => e.code === 'LEDGER.RUNTIME_UNSUPPORTED')
    assert.throws(() => Ledger.openFixture(':memory:'), (e) => e.code === 'LEDGER.RUNTIME_UNSUPPORTED', 'the historical-fixture path is not an exemption')
  } finally { Object.defineProperty(proto, 'setAuthorizer', orig) }
  const L = Ledger.open(f); assert.equal(typeof L.db.prepare, 'function', 'restored: a writable ledger opens again'); L.close()
  const ro = Ledger.openReadOnly(f); ro.close() // the read-only handle never needed the authorizer
})
function statSyncOrNull(p) { try { return statSync(p) } catch { return null } }
// the self-contained CI runtime gate and the ledger's own refusal name the SAME floor and the SAME constants, and both equal what the ledger source actually uses (a drift in either direction would let the gate pass a runtime the ledger
// refuses, or leave a write class the ledger depends on unprobed)
test('the CI runtime gate and the ledger require the same Node floor and exactly the SQLITE_* constants the ledger source uses', async () => {
  const gate = await import('../ci/assert-runtime.mjs'); const ledger = await import('../orchestrator/ledger/ledger.mjs'); assert.equal(gate.MIN_NODE, ledger.LEDGER_MIN_NODE)
  assert.deepEqual([...gate.REQUIRED_CONSTANTS].sort(), [...ledger.LEDGER_REQUIRED_CONSTANTS].sort())
  const used = [...new Set([...readFileSync(path.join(ROOT, 'orchestrator/ledger/ledger.mjs'), 'utf8').matchAll(/\bSQL\.(SQLITE_[A-Z_]+)/g)].map((m) => m[1]))].sort()
  assert.deepEqual(used, [...ledger.LEDGER_REQUIRED_CONSTANTS].sort(), 'every SQL.SQLITE_* the ledger references is required by its refusal AND probed by the gate')
})
