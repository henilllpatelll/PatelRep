// D3.9-R A3 (review SEC-02, SEC-12, OWN-1..OWN-4) — the INDEPENDENT REVOCATION AUTHORITY and its EXTERNAL MONOTONIC WITNESS. SIMULATED: fixture keys (issuer/revocation-authority.mjs), a witness file in a temp
// directory; no real owner key, no enrollment, no custodian account. The witness being outside the ledger is the property under test; its INDEPENDENT custody (another account) is B-INFRA and not claimed.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { copyFileSync, mkdtempSync, writeFileSync } from 'node:fs'
import { generateKeyPairSync, sign } from 'node:crypto'
import os from 'node:os'
import path from 'node:path'
import { ownerHarness, api, Ledger, OwnerDecisions, issueChallenge, signOwnerDecision, restoreUnderSeal } from './d38-helpers.mjs'
import { createBackup, listBackups, sealAfterRestore } from '../orchestrator/ledger/disaster-recovery.mjs'
import { MAX_REVOCATION_ENTRIES, REVOCATION_HEAD_DOMAIN, RevocationWitness, revocationRoleProblem, verifyRevocationAuthorityChain } from '../orchestrator/restore/witness.mjs'
import { RevocationAuthority } from '../orchestrator/issuer/revocation-authority.mjs'
import { canonicalize } from '../lib/canonical.mjs'

const MIN = 60_000; const HOUR = 60 * MIN
const tmpd = () => mkdtempSync(path.join(os.tmpdir(), 'dh39r-a3-'))
const kp = () => { const { privateKey, publicKey } = generateKeyPairSync('ed25519'); return { privateKey, public_key: publicKey.export({ type: 'spki', format: 'der' }).toString('base64') } }
const sig = (domain, doc, k, keyId) => ({ alg: 'ed25519', key_id: keyId, value: sign(null, Buffer.from(`${domain}${canonicalize(doc)}`, 'utf8'), k.privateKey).toString('base64') })

async function world({ maxAgeMs = HOUR } = {}) {
  const h = await ownerHarness(); const a = api(h, 'ra'); h.block(a); const ch = h.ask(a, 'cancel'); assert.ok(ch.ok); const env = h.sign(ch).envelope
  const id = h.ledger.meta('ledger_id'); const ra = new RevocationAuthority({ ledgerIdentity: id }); const witness = RevocationWitness.initialize(path.join(tmpd(), 'w.json'), { ledgerIdentity: id, revocationKeys: ra.publicKeys })
  const src = { list: null, read() { return this.list ?? ra.list(h.clock.now()) } }
  const make = (L = h.ledger, sealGate = null) => { const od = new OwnerDecisions({ ledger: L, engine: null, policy: h.policy, ownerKeyIds: [h.ownerKeyId], validate: h.authority?.evidence?.validateEvidence, revocationChain: { read: () => src.read(), revocationKeys: ra.publicKeys, witness, maxAgeMs }, sealGate }); od.install(); return od }
  return { h, a, env, id, ra, witness, src, make, od: make() }
}

test('A3 SEC-02 reproduction (fixed): a DECISION key — revoked or not — cannot sign revocation material; a fresh EMPTY head signed by the revoked owner key used to verify, now it is SIGNER_NOT_REVOCATION_AUTHORITY at the verifier and a refusal at OwnerDecisions', async () => {
  const w = await world(); w.ra.revoke(w.h.ownerKeyId, { at: w.h.clock.now() }); assert.equal(w.od.reconcileRevocations().ok, true)
  const owner = { privateKey: null }; void owner // the owner's decision PRIVATE key lives in the harness key dir; the forged head below is signed with a key that has the owner's key id and the owner's ROLE
  const decisionKeys = { [w.h.ownerKeyId]: { public_key: w.h.policy.trusted_keys[w.h.ownerKeyId].public_key } }
  const attacker = kp(); const doc = { count: 0, head_digest: '0'.repeat(64), ledger_identity: w.id, as_of: w.h.clock.now() }
  const forged = { entries: [], head: { doc, signature: sig(REVOCATION_HEAD_DOMAIN, doc, attacker, w.h.ownerKeyId) } }
  assert.equal(verifyRevocationAuthorityChain(forged, { revocationKeys: w.ra.publicKeys, decisionKeys, ledgerIdentity: w.id, now: w.h.clock.now(), maxAgeMs: HOUR }).code, 'REVOCATION.SIGNER_NOT_REVOCATION_AUTHORITY')
  w.src.list = forged; const r = w.od.submit(w.env); assert.equal(r.ok, false); assert.equal(r.code, 'OWNER.REVOCATION_CHAIN_INVALID'); assert.equal(w.h.ledger.getTask(w.a).cancelled, 0); w.h.close()
})

test('A3: role separation is ENFORCED, not conventional — a revocation key sharing an id or a public key with any policy key (decision or issuer) is refused; an empty / malformed key set is refused', () => {
  const A = kp(); const B = kp()
  assert.equal(revocationRoleProblem({ r1: { public_key: A.public_key } }, { d1: { public_key: B.public_key } }), null)
  assert.equal(revocationRoleProblem({ d1: { public_key: A.public_key } }, { d1: { public_key: B.public_key } }), 'REVOCATION.AUTHORITY_ROLE_OVERLAP', 'same id')
  assert.equal(revocationRoleProblem({ r1: { public_key: B.public_key } }, { d1: { public_key: B.public_key } }), 'REVOCATION.AUTHORITY_ROLE_OVERLAP', 'same public key under another id')
  assert.equal(revocationRoleProblem({ d1: { public_key: A.public_key } }, ['d1']), 'REVOCATION.AUTHORITY_ROLE_OVERLAP', 'id list')
  for (const bad of [null, {}, [], { r: {} }, { r: { public_key: '' } }, 'x']) assert.equal(revocationRoleProblem(bad, {}), 'REVOCATION.AUTHORITY_NOT_CONFIGURED', JSON.stringify(bad))
})

test('A3 OWN-2: the verifier is TOTAL and BOUNDED — every malformed, missing, conflicting or oversized input is one fixed code and nothing throws', () => {
  const ra = new RevocationAuthority({ ledgerIdentity: 'led-1' }); ra.revoke('k-a', { at: 1 }); const good = ra.list(1000); const K = ra.publicKeys
  const v = (list) => verifyRevocationAuthorityChain(list, { revocationKeys: K, decisionKeys: {}, ledgerIdentity: 'led-1', now: 1000, maxAgeMs: HOUR })
  assert.equal(v(good).ok, true)
  const mut = (f) => { const x = structuredClone(good); f(x); return x }
  const inputs = [null, undefined, 7, 'x', [], {}, { entries: null, head: good.head }, { entries: [null], head: good.head }, { entries: [7], head: good.head }, { entries: [{ seq: 1 }], head: good.head }, mut((x) => { x.entries[0].seq = '1' }), mut((x) => { x.entries[0].signature = null }),
    mut((x) => { x.entries[0].signature.alg = 'rsa' }), mut((x) => { x.entries[0].extra = 1 }), mut((x) => { x.head.doc.count = -1 }), mut((x) => { x.head.doc.head_digest = 'zz' }), mut((x) => { x.head.doc.as_of = 'now' }), mut((x) => { x.head.signature = {} }), mut((x) => { x.head = [] }),
    mut((x) => { x.head.doc.extra = true }), mut((x) => { x.head.signature.value = 'A'.repeat(600) }), { entries: Array.from({ length: MAX_REVOCATION_ENTRIES + 1 }, () => ({})), head: good.head }, Object.create({ entries: [], head: good.head }),
    Object.defineProperty({ entries: [] }, 'head', { enumerable: true, get() { throw new Error('a hostile getter') } }) /* reaches the backstop: the verifier must still return a fixed code (M222) */]
  for (const x of inputs) { let r; assert.doesNotThrow(() => { r = v(x) }); assert.equal(r.ok, false); assert.match(r.code, /^REVOCATION\.[A-Z_]+$/) }
})

test('A3 OWN-1: a RESTORE forgets the ledger-side memory, but not the EXTERNAL witness — a genuinely signed, still-FRESH head of the older (empty) history is refused on the restored ledger (it used to be accepted within the freshness window, doc 68 §3)', async () => {
  const w = await world(); const dir = tmpd(); assert.ok(createBackup(w.h.ledger, dir, { freeMb: () => 1e9, minFreeMb: 0 }).ok); const m = listBackups(dir).manifests[0] // backup BEFORE the revocation
  const olderButFresh = w.ra.list(w.h.clock.now()) // the authority's genuine head of the EMPTY history, signed now
  w.ra.revoke(w.h.ownerKeyId, { at: w.h.clock.now() }); assert.equal(w.od.reconcileRevocations().ok, true); assert.equal(w.witness.read(w.id).head.count, 1)
  const file = path.join(dir, 'restored.sqlite'); copyFileSync(path.join(dir, m.file), file); const R = Ledger.open(file, { clock: w.h.clock.now }); const sg = await restoreUnderSeal(w.h, R, file, m) // D3.9-R2 (H1 + doc 63 §5, intentional)
  assert.equal(R.db.prepare("SELECT COUNT(*) n FROM controller_observations WHERE subject='owner_revocation_head'").get().n, 0, 'the restored ledger remembers no head')
  const od = w.make(R, sg.sealGate); const ch = issueChallenge(R, w.h.policy, { taskId: w.a, action: 'cancel', channel: 'dashboard' }); assert.ok(ch.ok)
  const env = signOwnerDecision({ document: ch.document, claimedId: ch.challenge.challenge_id, keyDir: w.h.dirs.keys, keyId: w.h.ownerKeyId, confirm: () => true, now: w.h.clock.now(), issuerIdentity: w.h.ownerIdentity }).envelope
  w.src.list = olderButFresh; const r = od.submit(env); assert.deepEqual([r.ok, r.code], [false, 'OWNER.REVOCATION_CHAIN_ROLLED_BACK'], JSON.stringify(r)); assert.equal(R.getTask(w.a).cancelled, 0)
  w.src.list = null; const r2 = od.submit(env); assert.deepEqual([r2.ok, r2.code], [false, 'OWNER.KEY_REVOKED'], 'the restored ledger learns the revocation from the authority'); R.close(); w.h.close()
})

test('A3: the witness is the authority on monotonicity — uninitialized / corrupt / foreign state refuses; it re-verifies chains ITSELF (garbage, wrong keys, a decision-key signature never advance it) and never goes down', async () => {
  const ra = new RevocationAuthority({ ledgerIdentity: 'led-1' }); const dir = tmpd(); const f = path.join(dir, 'w.json')
  assert.equal(new RevocationWitness(f).read('led-1').code, 'REVOCATION.WITNESS_UNINITIALIZED'); const W = RevocationWitness.initialize(f, { ledgerIdentity: 'led-1', revocationKeys: ra.publicKeys })
  assert.equal(W.read('led-2').code, 'REVOCATION.WITNESS_WRONG_LEDGER'); assert.throws(() => RevocationWitness.initialize(f, { ledgerIdentity: 'led-1', revocationKeys: ra.publicKeys }), /EEXIST/)
  const o = { now: 5000, maxAgeMs: HOUR }; ra.revoke('k-1', { at: 1 }); const one = ra.list(5000); assert.deepEqual(W.advance(one, o), { ok: true, advanced: true }); ra.revoke('k-2', { at: 2 }); assert.deepEqual(W.advance(ra.list(5000), o), { ok: true, advanced: true })
  assert.equal(W.advance(one, o).code, 'REVOCATION.ROLLED_BACK', 'never down'); assert.equal(new RevocationWitness(f).read('led-1').head.count, 2, 'durable')
  const other = new RevocationAuthority({ ledgerIdentity: 'led-1' }); other.revoke('k-1', { at: 1 }); other.revoke('k-2', { at: 2 }); other.revoke('k-3', { at: 3 }); assert.equal(W.advance(other.list(5000), o).code, 'REVOCATION.HEAD_NOT_SIGNED_BY_AUTHORITY', 'unpinned keys never advance it')
  assert.equal(W.advance({ entries: 'x' }, o).code, 'REVOCATION.MALFORMED'); writeFileSync(f, '{corrupt'); assert.equal(new RevocationWitness(f).read('led-1').code, 'REVOCATION.WITNESS_CORRUPT')
})

test('A3 availability: the revocation authority RE-ATTESTS heads automatically — decisions keep working across the freshness bound with no owner action; when attestation stops, decisions are refused (STALE), never accepted on an old head', async () => {
  const w = await world({ maxAgeMs: 10 * MIN }); assert.equal(w.od.reconcileRevocations().ok, true)
  w.h.clock.advance(30 * MIN); assert.equal(w.od.reconcileRevocations().ok, true, 'a fresh automated attestation, 30 min later, no owner signature')
  const frozen = w.ra.list(w.h.clock.now()); w.src.list = frozen; w.h.clock.advance(11 * MIN); const r = w.od.submit(w.env); assert.deepEqual([r.ok, r.code], [false, 'OWNER.REVOCATION_STATE_STALE']); assert.equal(w.h.ledger.getTask(w.a).cancelled, 0)
  w.src.list = null; assert.equal(w.od.reconcileRevocations().ok, true, 'attestation resumed: the revocation state is trustworthy again (the old envelope itself has expired meanwhile)'); w.h.close()
})

test('A3 OWN-3 / OWN-4: concurrent instances on one ledger and one witness keep ATOMIC single use — the same signed decision submitted through two instances applies once; the second is a historical acknowledgement', async () => {
  const w = await world(); const od2 = w.make(); const r1 = w.od.submit(w.env); const r2 = od2.submit(w.env)
  const applied = [r1, r2].filter((r) => r.ok && r.applied).length; assert.equal(applied, 1, JSON.stringify([r1, r2])); assert.equal(w.h.ledger.db.prepare("SELECT COUNT(*) n FROM owner_challenges WHERE status='applied'").get().n, 1); w.h.close()
})
