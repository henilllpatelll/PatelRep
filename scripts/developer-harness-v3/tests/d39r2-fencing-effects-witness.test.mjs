// D3.9-R2 R2 — fencing, effect classification and witness integrity (N-3, N-4 / M6, N-5 / M4, N-6 / M7, M10, OPS-4 and the Low items), SIMULATED. Each refusal below was REPRODUCED on 55391422 (probe-a, doc 71 §3.2).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { existsSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { Ledger } from '../orchestrator/ledger/ledger.mjs'
import { GenerationIssuer } from '../orchestrator/issuer/generation-issuer.mjs'
import { BrokerFence, GENERATION_KIND, currentGeneration, nextGeneration, readGenerationLog } from '../orchestrator/exclusion/generation.mjs'
import { acquireFixtureExclusion } from '../orchestrator/exclusion/trusted-exclusion.mjs'
import { EffectRefused, isPreTransportRefusal, refuseBeforeTransport } from '../orchestrator/effects/effect-gate.mjs'
import { RevocationWitness } from '../orchestrator/restore/witness.mjs'
import { RevocationAuthority } from '../orchestrator/issuer/revocation-authority.mjs'
import { EmergencyContainment } from '../orchestrator/containment/containment.mjs'
import { rh, api, tmp } from './d37-helpers.mjs'

const fresh = (p = 'dh3r2-f-') => { const d = tmp(p); return { d, file: path.join(d, 'l.sqlite') } }
const lockName = (s) => `dh3-fixture-r2-${s}-${process.pid}-${Date.now()}`
const forgeRow = (L, generation, extra = {}) => L.db.prepare('INSERT INTO recovery_history(task_id,kind,detail_json,at) VALUES (NULL,?,?,?)').run(GENERATION_KIND, JSON.stringify({ generation, holder: 'x', token: { doc: { generation }, signature: { value: 'not-a-signature' } }, authority: 'f'.repeat(64), ...extra }), L.now())

test('N-3 (reproduced: written-by-closed-handle): the façade has NO backup exception — VACUUM INTO / ATTACH through a closed handle write nothing; backups go through a separate read-only connection', () => {
  const { d, file } = fresh(); const L1 = Ledger.openFixture(file); const iss = GenerationIssuer.create({ file: path.join(d, 'i.json') })
  assert.equal(L1.appendGeneration(iss.issue({ ledgerIdentity: L1.meta('ledger_id'), holder: 'A' }), iss.authority).ok, true)
  const L2 = Ledger.openFixture(file); assert.equal(L2.fenceState().state, 'closed')
  const fwd = file.replace(/\\/g, '/'); const v = path.join(d, 'v.db').replace(/\\/g, '/')
  assert.throws(() => L2.db.exec(`VACUUM INTO '${v}'; ATTACH '${fwd}' AS vacuum_ab; INSERT OR REPLACE INTO vacuum_ab.meta(key,value) VALUES('probe','written-by-closed-handle'); DETACH vacuum_ab`))
  assert.throws(() => L2.db.exec(`ATTACH '${fwd}' AS vacuum_cd`), /WRITE_FENCE_CLOSED|not authorized/)
  const R = Ledger.openReadOnly(file); assert.equal(R.meta('probe'), null, 'nothing reached the ledger'); R.close()
  L2.backupInto(path.join(d, 'backup.sqlite')); assert.ok(statSync(path.join(d, 'backup.sqlite')).size > 0, 'a backup (a READ) works through the separate read-only connection')
  assert.throws(() => L2.backupInto(''), /BACKUP\.BAD_TARGET/); L1.close(); L2.close()
})

test('N-4 / M6 (reproduced: an unsigned row pinned an attacker issuer and fenced the legitimate one out): unsigned / foreign generation rows authenticate NOTHING; the CONFIGURED authority decides; nothing is pinned from a row', () => {
  const { d, file } = fresh(); const iss = GenerationIssuer.create({ file: path.join(d, 'i.json') })
  const L = Ledger.openFixture(file)
  assert.throws(() => L.recordRecovery(null, GENERATION_KIND, { generation: 9 }), /GENERATION\.APPEND_ONLY_THROUGH_ISSUER/, 'the ordinary API never writes a generation row')
  forgeRow(L, Number.MAX_SAFE_INTEGER) // the probe's forged row, written by raw SQL through an OPEN handle of a never-fenced ledger
  const g = readGenerationLog(L.db, { authority: iss.authority, ledgerIdentity: L.meta('ledger_id') }); assert.deepEqual([g.state, g.ignored], ['uninitialized', 1], 'the forged row counts for nothing')
  assert.throws(() => currentGeneration(Ledger.openReadOnly(file)), /GENERATION\.AUTHORITY_NOT_CONFIGURED/, 'no generation is read without an authority')
  assert.equal(L.appendGeneration(iss.issue({ ledgerIdentity: L.meta('ledger_id'), holder: 'A' }), iss.authority).code, 'GENERATION.AUTHORITY_MISMATCH', 'an UNCONFIGURED handle cannot tell a forged row from another issuer: it never takes over (fail closed)')
  L.close()
  const C = Ledger.openFixture(file, { generationAuthority: iss.authority }) // the AUTHORIZED configuration (live: the P12 pin)
  const a = C.appendGeneration(iss.issue({ ledgerIdentity: C.meta('ledger_id'), holder: 'A' }), iss.authority); assert.equal(a.ok, true, a.code); assert.equal(currentGeneration(C), a.generation, 'the legitimate issuer is NOT fenced out by the forged 2^53-1 row')
  const rogue = new GenerationIssuer({ keyId: 'rogue' }); assert.equal(C.appendGeneration(rogue.issue({ ledgerIdentity: C.meta('ledger_id'), holder: 'R' }), rogue.authority).code, 'GENERATION.AUTHORITY_MISMATCH', 'another issuer is refused by the configuration')
  C.close()
})

test('N-4: an ARMED holder is displaced only by a newer generation ITS authority signed — a forged newer row fences nobody out; a genuine takeover still does (and announces the loss atomically, M10)', async () => {
  const h = await rh(); const iss = new GenerationIssuer(); const a = await acquireFixtureExclusion(h.ledger, lockName('armed'), { issuer: iss }); assert.equal(a.ok, true, a.code)
  try {
    forgeRow(h.ledger, a.generation + 5); assert.equal(a.exclusion.verify(), true, 'still the holder'); h.ledger.setMeta('probe_after_forged', '1'); assert.equal(h.ledger.meta('probe_after_forged'), '1', 'the holder still writes')
    const before = h.ledger.db.prepare("SELECT COUNT(*) n FROM outbox WHERE dedupe_key LIKE 'exclusion_lost:%'").get().n
    assert.equal(nextGeneration(h.ledger, 'takeover', { issuer: iss }), a.generation + 1)
    assert.equal(h.ledger.db.prepare("SELECT COUNT(*) n FROM outbox WHERE dedupe_key=?").get(`exclusion_lost:${a.generation}`).n, 1, 'the loss is announced in the SAME transaction as the successor generation'); assert.ok(h.ledger.db.prepare("SELECT COUNT(*) n FROM outbox WHERE dedupe_key LIKE 'exclusion_lost:%'").get().n > before)
    assert.equal(a.exclusion.verify(), false); assert.throws(() => h.ledger.setMeta('probe_after_takeover', '1'), /STALE_GENERATION|WRITE_FENCE_CLOSED/, 'a genuine takeover fences the old holder')
  } finally { await a.release(); h.close() }
})

test('Low: a broker fence is always bound to a ledger identity; a missing identity is an unusable configuration', () => {
  const iss = new GenerationIssuer(); const d = tmp('dh3r2-bf-')
  assert.equal(new BrokerFence(null, { authority: iss.authority }).admit(iss.issue({ ledgerIdentity: 'L', holder: 'a' })).code, 'GENERATION.FENCE_UNINITIALIZED')
  assert.throws(() => BrokerFence.initialize(path.join(d, 'f.json'), { authority: iss.authority }), /FENCE_LEDGER_IDENTITY_REQUIRED/)
  const f = BrokerFence.initialize(path.join(d, 'g.json'), { authority: iss.authority, ledgerIdentity: 'L' }); assert.equal(f.admit(iss.issue({ ledgerIdentity: 'M', holder: 'a' })).code, 'GENERATION.WRONG_LEDGER'); assert.equal(f.admit(iss.issue({ ledgerIdentity: 'L', holder: 'a' })).ok, true)
})

test('N-5 / M4 (reproduced: an EffectRefused thrown by the INVOKED adapter was "not sent"): classification is by ORIGIN — an adapter-raised refusal leaves the intent uncertain; the gate\'s own transport refusal is still a proven non-dispatch', async () => {
  assert.equal(isPreTransportRefusal(new EffectRefused('X')), false, 'anyone can construct the class; only the gate registers'); const r = refuseBeforeTransport('Y'); assert.equal(isPreTransportRefusal(r), true); assert.equal(r.notSent, true); assert.equal(new EffectRefused('Z').notSent, false)
  const h = await rh(); api(h); const real = h.github.call.bind(h.github); let thrown = 0
  h.delivery.publisher = { call: async (op, ...rest) => { if (op === 'push_ref' && thrown === 0) { thrown += 1; await real(op, ...rest); throw new EffectRefused('REMOTE.SAYS_NOT_SENT') } return real(op, ...rest) } }
  await h.drive({ until: () => thrown > 0 && !!h.ledger.db.prepare("SELECT 1 x FROM action_intents WHERE action='publish_candidate_branch' AND status IN ('uncertain','reconciled_succeeded','succeeded')").get(), maxRounds: 600 })
  const i = h.ledger.db.prepare("SELECT * FROM action_intents WHERE action='publish_candidate_branch' ORDER BY created_at LIMIT 1").get()
  assert.notEqual(i.status, 'intended', 'an invoked transport is never reverted to intended'); assert.equal(h.ledger.db.prepare("SELECT COUNT(*) n FROM recovery_history WHERE kind='effect_refused_before_transport'").get().n, 0, 'nothing recorded as refused-before-transport'); h.close()
})

test('N-6 / M7 / OWN-1 (reproduced: a second instance lowered the head 2 -> 1): the witness re-reads under an exclusive lock, never lowers across instances, writes durably, and refuses busy / corrupt / missing state', () => {
  const d = tmp('dh3r2-w-'); const f = path.join(d, 'w.json'); const now = Date.now(); const ra = new RevocationAuthority({ ledgerIdentity: 'led-1' })
  RevocationWitness.initialize(f, { ledgerIdentity: 'led-1', revocationKeys: ra.publicKeys }); const w1 = new RevocationWitness(f); const w2 = new RevocationWitness(f) // w2 constructed BEFORE w1 advances (the stale-snapshot case)
  ra.revoke('owner-k1', { at: now }); const L1 = ra.list(now); ra.revoke('owner-k2', { at: now }); const L2 = ra.list(now); const o = { now, maxAgeMs: 3_600_000, decisionKeys: ['owner-k1', 'owner-k2'] }
  assert.deepEqual(w1.advance(L2, o), { ok: true, advanced: true }); assert.equal(w2.read('led-1').head.count, 2, 'no constructor snapshot: the second instance sees the durable head')
  assert.equal(w2.advance(L1, o).code, 'REVOCATION.ROLLED_BACK', 'a lower head is refused, never written'); assert.equal(new RevocationWitness(f).read('led-1').head.count, 2, 'never lowered')
  writeFileSync(`${f}.lock`, '{}'); assert.equal(w1.advance(L2, o).code, 'REVOCATION.WITNESS_BUSY', 'a held lock: bounded wait, then refused')
  const old = new Date(Date.now() - 120_000); utimesSync(`${f}.lock`, old, old); assert.deepEqual(w1.advance(L2, o), { ok: true, advanced: false }, 'a stale (crashed) holder\'s lock is broken after its bound'); assert.equal(existsSync(`${f}.lock`), false)
  writeFileSync(`${f}.tmp`, 'an interrupted update'); assert.equal(w1.read('led-1').head.count, 2, 'an interrupted temporary file is never read')
  writeFileSync(f, '{broken'); assert.equal(w1.read('led-1').code, 'REVOCATION.WITNESS_CORRUPT'); assert.equal(w1.advance(L2, o).code, 'REVOCATION.WITNESS_CORRUPT'); rmSync(f); assert.equal(w2.read('led-1').code, 'REVOCATION.WITNESS_UNINITIALIZED')
})

test('Low: Ledger.open closes its connection on EVERY failure (here: a fenced fixture ledger opened operationally) — the file is not left locked', () => {
  const { d, file } = fresh(); const L = Ledger.openFixture(file); const iss = GenerationIssuer.create({ file: path.join(d, 'i.json') }); assert.equal(L.appendGeneration(iss.issue({ ledgerIdentity: L.meta('ledger_id'), holder: 'A' }), iss.authority).ok, true); L.close()
  assert.throws(() => Ledger.open(file), /WRITE_FENCE_CLOSED/); rmSync(file); for (const s of ['-wal', '-shm']) rmSync(file + s, { force: true }); assert.equal(existsSync(file), false, 'no connection kept the file open')
})

test('Low: an UNFENCED handle whose append-only log goes backwards is closed (not only an armed one)', () => {
  const { file } = fresh(); const A = Ledger.openFixture(file); A.recordRecovery(null, 'probe', { n: 1 }); A.setMeta('x', '1') // cursor advanced
  const B = Ledger.openFixture(file); for (const r of B.db.prepare("SELECT name FROM sqlite_master WHERE type='trigger' AND tbl_name='recovery_history'").all()) B.db.exec(`DROP TRIGGER ${r.name}`); B.db.exec('DELETE FROM recovery_history'); B.close()
  assert.throws(() => A.setMeta('x', '2'), /GENERATION_LOG_ROLLED_BACK/); assert.equal(A.fenceState().state, 'closed'); A.close()
})

test('Low + OPS-4: containment records only transitions (no write transaction for an unchanged state), and the projection never lets a rewritten mirror hide a recorded engagement', async () => {
  const h = await rh(); const c = h.trust.containment
  const tx0 = h.ledger.db.prepare("SELECT COUNT(*) n FROM recovery_history WHERE kind LIKE 'containment_%'").get().n
  for (let k = 0; k < 3; k += 1) assert.deepEqual(await c.ensure(), { ok: true }); assert.equal(h.ledger.db.prepare("SELECT COUNT(*) n FROM recovery_history WHERE kind LIKE 'containment_%'").get().n, tx0)
  writeFileSync(h.trust.containmentFile, JSON.stringify({ reason: 'owner stop', at: h.clock.now() })); assert.equal((await c.ensure()).code, 'CONTAINMENT.ENGAGED')
  const { containmentOf } = await import('../ops/projection/trust.mjs'); h.ledger.setMeta('containment_state', 'released') // a writer rewrites the mutable mirror
  assert.equal(containmentOf(h.ledger, h.clock.now()).value, 'engaged', 'the append-only history still says engaged'); rmSync(h.trust.containmentFile); h.close()
  assert.ok(EmergencyContainment)
})
