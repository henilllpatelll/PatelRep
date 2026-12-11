// D3.9-D — OwnerDecisions consumes the OWNER-SIGNED, hash-chained, ledger-bound revocation chain (orchestrator/restore/witness.mjs verifyBoundRevocationChain) at BOTH boundaries: admission (every submission starts from a fresh
// verified read) and consumption (the chain is read again inside the decision transaction and again at the enforcement hook). SIMULATED: controlled fixtures, generated TEST keys, no real owner key, no enrollment.
// NOT established: the owner's separate signing device, the independent custodian of the chain, the witness account — a chain an attacker with a still-trusted owner key signs afresh (omitting a revocation this ledger never
// learned of) is detected only against the highest head this ledger accepted before (kept here) and the head's freshness bound. A controller-authored "trusted" assertion is never a substitute (see the test).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { copyFileSync, mkdtempSync } from 'node:fs'
import { generateKeyPairSync, sign } from 'node:crypto'
import os from 'node:os'
import path from 'node:path'
import { ownerHarness, api, Ledger, OwnerDecisions, issueChallenge, signOwnerDecision, restoreUnderSeal } from './d38-helpers.mjs'
import { createBackup, listBackups, sealAfterRestore } from '../orchestrator/ledger/disaster-recovery.mjs'
import { REVOCATION_DOMAIN, REVOCATION_HEAD_DOMAIN, RevocationWitness, entryDigest, verifyBoundRevocationChain } from '../orchestrator/restore/witness.mjs'
import { canonicalize } from '../lib/canonical.mjs'

const MIN = 60_000; const HOUR = 60 * MIN
const keypair = () => { const { privateKey, publicKey } = generateKeyPairSync('ed25519'); return { privateKey, public_key: publicKey.export({ type: 'spki', format: 'der' }).toString('base64') } }
const sig = (domain, doc, k, keyId) => ({ alg: 'ed25519', key_id: keyId, value: sign(null, Buffer.from(`${domain}${canonicalize(doc)}`, 'utf8'), k.privateKey).toString('base64') })
const REV1 = keypair(); const REV2 = keypair(); const STRANGER = keypair()
const KEYS = { 'rev-1': { public_key: REV1.public_key }, 'rev-2': { public_key: REV2.public_key } }
const PAIR = { 'rev-1': REV1, 'rev-2': REV2 }
/** An owner-signed revocation chain. `revoked` = key ids in order (or { key, by } to name the signer of an entry); `head` overrides fields of the signed head doc. */
function chainFor(ledgerId, now, revoked = [], { by = 'rev-1', head = {}, headBy = by, asOf = now } = {}) {
  const entries = []; let prev = '0'.repeat(64)
  revoked.forEach((r, i) => { const key = typeof r === 'string' ? r : r.key; const who = typeof r === 'string' ? by : r.by; const e = { seq: i + 1, key_id: key, at: now - 1000 + i, prev_digest: prev }; e.signature = sig(REVOCATION_DOMAIN, { seq: e.seq, key_id: e.key_id, at: e.at, prev_digest: e.prev_digest }, PAIR[who], who); entries.push(e); prev = entryDigest(e) })
  const doc = { count: entries.length, head_digest: prev, ledger_identity: ledgerId, as_of: asOf, ...head }; for (const k of Object.keys(doc)) if (doc[k] === undefined) delete doc[k] // `head: { field: undefined }` = the field is ABSENT from the signed head
  return { entries, head: { doc, signature: sig(REVOCATION_HEAD_DOMAIN, doc, PAIR[headBy], headBy) } }
}
const tmpd = () => mkdtempSync(path.join(os.tmpdir(), 'dh39-rc-'))
/** D3.9-R A3: EXTEND an accepted chain (append-only history) with more revocations and a fresh head — what a real revocation authority publishes. */
function extend(base, ledgerId, now, more, by = 'rev-1') {
  const entries = base.entries.map((e) => ({ ...e })); let prev = entries.length ? entryDigest(entries.at(-1)) : '0'.repeat(64)
  for (const k of more) { const e = { seq: entries.length + 1, key_id: k, at: now, prev_digest: prev }; e.signature = sig(REVOCATION_DOMAIN, { seq: e.seq, key_id: e.key_id, at: e.at, prev_digest: e.prev_digest }, PAIR[by], by); entries.push(e); prev = entryDigest(e) }
  const doc = { count: entries.length, head_digest: prev, ledger_identity: ledgerId, as_of: now }; return { entries, head: { doc, signature: sig(REVOCATION_HEAD_DOMAIN, doc, PAIR[by], by) } }
}
const cancelled = (h, a) => h.ledger.getTask(a).cancelled

/** The owner harness + a blocked task + a signed `cancel` decision (needs no engine, so "accepted" is directly observable as a cancelled task) + a controllable chain source. */
async function scenario({ chainOpts = {} } = {}) {
  const h = await ownerHarness(); const a = api(h, 'rc'); h.block(a); const ch = h.ask(a, 'cancel'); assert.ok(ch.ok, JSON.stringify(ch)); const env = h.sign(ch).envelope
  const state = { list: null, reads: 0, down: false, script: null }
  const id = () => h.ledger.meta('ledger_id')
  state.list = chainFor(id(), h.clock.now(), [])
  const source = { read() { state.reads += 1; if (state.down) throw new Error('unreadable'); if (state.script) return state.script(state.reads); return state.list } }
  // D3.9-R A3: the chain is signed by the REVOCATION AUTHORITY keys (rev-1 / rev-2, disjoint from the owner's decision key) and its highest head is held by an EXTERNAL witness (outside the restorable ledger)
  const witness = RevocationWitness.initialize(path.join(tmpd(), 'revocation-witness.json'), { ledgerIdentity: id(), revocationKeys: KEYS })
  const make = (over = {}) => { const od = new OwnerDecisions({ ledger: h.ledger, engine: h.engine, policy: h.policy, ownerKeyIds: [h.ownerKeyId], validate: h.authority?.evidence?.validateEvidence, revocationChain: { read: () => source.read(), revocationKeys: KEYS, witness, ...chainOpts }, ...over }); od.install(); return od }
  const set = (revoked, o = {}) => { state.list = chainFor(id(), h.clock.now(), revoked, o); return state.list }
  return { h, a, env, state, make, set, id, witness, od: make(), close: () => h.close() }
}
async function restored() {
  const h = await ownerHarness(); const a = api(h, 'rr'); h.block(a); const dir = tmpd(); assert.ok(createBackup(h.ledger, dir, { freeMb: () => 1e9, minFreeMb: 0 }).ok); const m = listBackups(dir).manifests[0]
  const file = path.join(dir, 'restored.sqlite'); copyFileSync(path.join(dir, m.file), file); const R = Ledger.open(file, { clock: h.clock.now }); const sg = await restoreUnderSeal(h, R, file, m) // D3.9-R2 (H1 + doc 63 §5, intentional)
  const ch = issueChallenge(R, h.policy, { taskId: a, action: 'cancel', channel: 'dashboard' }); assert.ok(ch.ok, JSON.stringify(ch))
  const env = signOwnerDecision({ document: ch.document, claimedId: ch.challenge.challenge_id, keyDir: h.dirs.keys, keyId: h.ownerKeyId, confirm: () => true, now: h.clock.now(), issuerIdentity: h.ownerIdentity }).envelope
  const state = { list: chainFor(R.meta('ledger_id'), h.clock.now(), []) }
  const witness = RevocationWitness.initialize(path.join(tmpd(), 'revocation-witness.json'), { ledgerIdentity: R.meta('ledger_id'), revocationKeys: KEYS })
  const make = () => { const od = new OwnerDecisions({ ledger: R, engine: null, policy: h.policy, ownerKeyIds: [h.ownerKeyId], validate: h.authority?.evidence?.validateEvidence, revocationChain: { read: () => state.list, revocationKeys: KEYS, witness }, sealGate: sg.sealGate }); od.install(); return od }
  return { h, R, a, env, state, make, close: () => { sg.close(); R.close(); h.close() } }
}
const refuse = (od, env, code) => { const r = od.submit(env); assert.deepEqual([r.ok, r.code], [false, code], JSON.stringify(r)); return r }

test('positive: a fresh, ledger-bound, owner-signed chain that does not revoke the key admits the decision; it is applied ONCE (a replay is a historical acknowledgement); the assurance label says SIMULATED custody', async () => {
  const x = await scenario(); const rec = x.od.reconcileRevocations(); assert.deepEqual([rec.ok, rec.merged, rec.count, rec.source_assurance], [true, 0, 0, 'OWNER_SIGNED_CHAIN_VERIFIED_SIMULATED_CUSTODY'])
  const r = x.od.submit(x.env); assert.deepEqual([r.ok, r.applied], [true, true]); assert.equal(cancelled(x.h, x.a), 1)
  const again = x.od.submit(x.env); assert.deepEqual([again.ok, again.applied, again.duplicate], [true, false, true]); x.close()
})

test('a key revoked in the chain is refused at ADMISSION (OWNER.KEY_REVOKED), the revocation is merged STICKILY and tagged as chain-authenticated, and nothing is applied', async () => {
  const x = await scenario(); x.set([x.h.ownerKeyId]); refuse(x.od, x.env, 'OWNER.KEY_REVOKED'); assert.equal(cancelled(x.h, x.a), 0)
  assert.match(x.h.ledger.meta(`ops:owner_key_revoked:${x.h.ownerKeyId}`), /:CHAIN$/); x.state.list = chainFor(x.id(), x.h.clock.now(), []) // the source later "forgets" (an older, shorter chain): refused — the revocation stays and the head never goes backwards
  refuse(x.od, x.env, 'OWNER.REVOCATION_CHAIN_ROLLED_BACK'); assert.equal(cancelled(x.h, x.a), 0); x.close()
})

test('RESTORE boundary: a ledger restored from a backup taken BEFORE the revocation learns it from the chain; without a readable chain, or with a STALE one, the owner-decision path stays closed', async () => {
  const x = await restored(); const od = x.make()
  x.state.list = chainFor(x.R.meta('ledger_id'), x.h.clock.now(), [x.h.ownerKeyId]); refuse(od, x.env, 'OWNER.KEY_REVOKED'); assert.equal(x.R.getTask(x.a).cancelled, 0)
  const y = await restored(); const od2 = y.make(); y.state.list = null; refuse(od2, y.env, 'OWNER.REVOCATION_SOURCE_UNREADABLE')
  y.state.list = chainFor(y.R.meta('ledger_id'), y.h.clock.now() - 2 * HOUR, [], { asOf: y.h.clock.now() - 2 * HOUR }); refuse(od2, y.env, 'OWNER.REVOCATION_STATE_STALE'); assert.equal(y.R.getTask(y.a).cancelled, 0, 'an old chain that lacks the newest revocation cannot admit')
  y.state.list = chainFor(y.R.meta('ledger_id'), y.h.clock.now(), []); assert.equal(od2.submit(y.env).ok, true, 'a fresh chain on the restored ledger admits'); x.close(); y.close()
})

test('the chain must be about THIS ledger: a chain / head made for another ledger, or an UNBOUND head (no identity), is refused (OWNER.REVOCATION_CHAIN_WRONG_IDENTITY) even though every signature is genuine', async () => {
  const x = await scenario(); const now = x.h.clock.now()
  for (const [name, list] of [['another ledger', chainFor('led-someone-else', now, [])], ['unbound head', chainFor(x.id(), now, [], { head: { ledger_identity: undefined } })], ['identity null', chainFor(x.id(), now, [], { head: { ledger_identity: null } })]]) { x.state.list = list; refuse(x.od, x.env, 'OWNER.REVOCATION_CHAIN_WRONG_IDENTITY'); assert.equal(cancelled(x.h, x.a), 0, name) }
  x.set([]); assert.equal(x.od.submit(x.env).ok, true); x.close()
})

test('FAIL CLOSED on every missing / incomplete / stale / forged piece of evidence: unreadable, malformed, stale, future, wrong signer, forged entry, truncated, gap — each refused with a fixed code and nothing applied', async () => {
  const x = await scenario(); const now = x.h.clock.now(); const G = x.id()
  const cases = [
    ['source throws', () => { x.state.down = true }, 'OWNER.REVOCATION_SOURCE_UNREADABLE'], ['source returns nothing', () => { x.state.down = false; x.state.list = undefined }, 'OWNER.REVOCATION_SOURCE_UNREADABLE'],
    ['malformed', () => { x.state.list = { entries: 'x' } }, 'OWNER.REVOCATION_CHAIN_INVALID'], ['stale head (2 h)', () => { x.state.list = chainFor(G, now, [], { asOf: now - 2 * HOUR }) }, 'OWNER.REVOCATION_STATE_STALE'],
    ['head from the future', () => { x.state.list = chainFor(G, now, [], { asOf: now + 10 * MIN }) }, 'OWNER.REVOCATION_STATE_STALE'], ['head signed by a stranger', () => { const c = chainFor(G, now, []); c.head.signature = sig(REVOCATION_HEAD_DOMAIN, c.head.doc, STRANGER, 'rev-1'); x.state.list = c }, 'OWNER.REVOCATION_CHAIN_INVALID'],
    ['head signer not pinned', () => { const c = chainFor(G, now, []); c.head.signature = { ...c.head.signature, key_id: 'rev-9' }; x.state.list = c }, 'OWNER.REVOCATION_CHAIN_INVALID'],
    ['forged entry', () => { const c = chainFor(G, now, ['k-a', 'k-b']); c.entries[1].key_id = 'k-x'; x.state.list = c }, 'OWNER.REVOCATION_CHAIN_INVALID'],
    ['truncated tail', () => { const c = chainFor(G, now, ['k-a', 'k-b']); c.entries.pop(); x.state.list = c }, 'OWNER.REVOCATION_CHAIN_INVALID'], ['gap', () => { const c = chainFor(G, now, ['k-a', 'k-b', 'k-c']); c.entries.splice(1, 1); x.state.list = c }, 'OWNER.REVOCATION_CHAIN_INVALID'],
    ['head signer revoked in the same chain', () => { x.state.list = chainFor(G, now, ['rev-1'], { by: 'rev-2', headBy: 'rev-1' }) }, 'OWNER.REVOCATION_CHAIN_INVALID'],
    ['an entry signed by a key already revoked', () => { x.state.list = chainFor(G, now, [{ key: 'rev-2', by: 'rev-1' }, { key: 'k-z', by: 'rev-2' }], { headBy: 'rev-1' }) }, 'OWNER.REVOCATION_CHAIN_INVALID'],
  ]
  for (const [name, mk, code] of cases) { mk(); const r = x.od.submit(x.env); assert.deepEqual([name, r.ok, r.code], [name, false, code]); assert.equal(cancelled(x.h, x.a), 0, name) }
  x.state.down = false; x.set([]); assert.equal(x.od.submit(x.env).ok, true, 'a good chain afterwards admits'); x.close()
})

test('the specific verifier codes: wrong identity, stale, future, revoked head signer, entry signed after its signer was revoked, and the legacy checks (gap / truncation / forgery) still apply', () => {
  const G = 'led-1'; const now = 1_000_000; const v = (c) => verifyBoundRevocationChain(c, KEYS, { ledgerIdentity: G, now, maxAgeMs: HOUR }).code
  assert.equal(v(chainFor('led-2', now, [])), 'REVOCATION.WRONG_CHAIN_IDENTITY'); assert.equal(v(chainFor(G, now, [], { asOf: now - 2 * HOUR })), 'REVOCATION.HEAD_STALE'); assert.equal(v(chainFor(G, now, [], { asOf: now + 10 * MIN })), 'REVOCATION.HEAD_TIME_INVALID')
  assert.equal(v(chainFor(G, now, [], { asOf: 'x' })), 'REVOCATION.HEAD_TIME_INVALID'); assert.equal(v(chainFor(G, now, ['rev-1'], { by: 'rev-2', headBy: 'rev-1' })), 'REVOCATION.HEAD_SIGNER_REVOKED')
  assert.equal(v(chainFor(G, now, [{ key: 'rev-2', by: 'rev-1' }, { key: 'k', by: 'rev-2' }], { headBy: 'rev-1' })), 'REVOCATION.ENTRY_SIGNED_AFTER_REVOCATION')
  const ok = verifyBoundRevocationChain(chainFor(G, now, ['k-a', 'k-b']), KEYS, { ledgerIdentity: G, now, maxAgeMs: HOUR }); assert.deepEqual([ok.ok, ok.revoked, ok.count, ok.head_signer], [true, ['k-a', 'k-b'], 2, 'rev-1'])
  const c = chainFor(G, now, ['k-a', 'k-b']); c.entries.pop(); assert.equal(v(c), 'REVOCATION.TRUNCATED'); assert.equal(verifyBoundRevocationChain(chainFor(G, now, []), KEYS, { ledgerIdentity: '', now, maxAgeMs: HOUR }).code, 'REVOCATION.WRONG_CHAIN_IDENTITY')
})

test('REPLAY / ROLLBACK / CONFLICT: an older (shorter) owner-signed chain, the same count with a different head, and a longer chain that DROPS a revocation this ledger already took from a chain are all refused; the highest head is remembered DURABLY (a new instance still refuses)', async () => {
  const x = await scenario(); const first = x.set(['k-1', 'k-2']); assert.equal(x.od.reconcileRevocations().ok, true)
  x.set(['k-1']); let r = x.od.reconcileRevocations(); assert.deepEqual([r.ok, r.code], [false, 'OWNER.REVOCATION_CHAIN_ROLLED_BACK'])
  x.h.clock.advance(1000); x.set(['k-1', 'k-2']); r = x.od.reconcileRevocations(); assert.deepEqual([r.ok, r.code, r.more], [false, 'OWNER.REVOCATION_CHAIN_CONFLICT', ['REVOCATION.FORK']], 'the SAME revocations, the same count, a different signed head (a re-signed fork) — decided by the EXTERNAL witness (D3.9-R A3; was SAME_COUNT_DIFFERENT_HEAD from the ledger memory)')
  x.set(['k-1', 'k-3']); r = x.od.reconcileRevocations(); assert.equal(r.ok, false); assert.equal(r.code, 'OWNER.REVOCATION_CHAIN_CONFLICT', 'same count, different content (a fork)')
  x.set(['k-1', 'k-9', 'k-10']); r = x.od.reconcileRevocations(); assert.deepEqual([r.ok, r.code, r.more], [false, 'OWNER.REVOCATION_CHAIN_CONFLICT', ['REVOCATION.DISCONTINUOUS']], 'longer, but k-2 is gone — it does not EXTEND the witnessed head (D3.9-R A3; was DROPS_A_KNOWN_REVOCATION)')
  x.state.list = first; const fresh = x.make(); assert.equal(fresh.reconcileRevocations().ok, true, 'the identical chain again is fine'); x.set(['k-1']); assert.equal(x.make().reconcileRevocations().code, 'OWNER.REVOCATION_CHAIN_ROLLED_BACK', 'a NEW instance (restart) still remembers the highest head')
  x.state.list = extend(first, x.id(), x.h.clock.now(), ['k-3']); const g = x.od.reconcileRevocations(); assert.deepEqual([g.ok, g.merged], [true, 1], JSON.stringify(g)); assert.match(x.h.ledger.meta('ops:owner_key_revoked:k-3'), /:CHAIN$/) // D3.9-R A3: growth = an EXTENSION of the witnessed history
  x.od.install() // the ledger's enforcement hook belongs to the LAST installed instance: make this one the active one again
  const fin = x.od.submit(x.env); assert.equal(fin.ok, true, `a growing chain that includes everything known is accepted: ${JSON.stringify(fin)}`); x.close()
})

test('CONSUMPTION boundary (the race): a revocation published AFTER admission but BEFORE the decision is consumed refuses the decision inside the transaction; one published at the enforcement hook (the last moment) refuses the effect; either way nothing is half-applied and the challenge stays open', async () => {
  const x = await scenario(); const G = x.id(); const rev = () => chainFor(G, x.h.clock.now(), [x.h.ownerKeyId]); const clean = () => chainFor(G, x.h.clock.now(), [])
  const open = () => x.h.ledger.db.prepare('SELECT status FROM owner_challenges WHERE task_id=?').all(x.a).map((r) => r.status)
  x.state.script = (n) => (n <= 1 ? clean() : rev()); const r = x.od.submit(x.env); assert.deepEqual([r.ok, r.code], [false, 'OWNER.KEY_REVOKED'], JSON.stringify(r)); assert.equal(cancelled(x.h, x.a), 0); assert.deepEqual(open(), ['open'], 'the challenge was not consumed')
  // D3.9-R A3 (OWN-1): a published revocation can never be UN-published — the external witness refuses the older clean chain (it used to be accepted again here)
  x.state.script = null; x.set([]); refuse(x.od, x.env, 'OWNER.REVOCATION_CHAIN_ROLLED_BACK'); assert.equal(cancelled(x.h, x.a), 0); x.close()
  const y = await scenario(); const Gy = y.id(); const openY = () => y.h.ledger.db.prepare('SELECT status FROM owner_challenges WHERE task_id=?').all(y.a).map((r) => r.status)
  y.state.reads = 0; y.state.script = (n) => (n <= 2 ? chainFor(Gy, y.h.clock.now(), []) : chainFor(Gy, y.h.clock.now(), [y.h.ownerKeyId])) // admission read, in-transaction read, then the ENFORCEMENT HOOK read
  const r2 = y.od.submit(y.env); assert.equal(r2.ok, false); assert.equal(r2.code, 'OWNER.APPLY_REFUSED'); assert.equal(cancelled(y.h, y.a), 0); assert.deepEqual(openY(), ['open'], 'the whole transaction rolled back (evidence not consumed, challenge not consumed)'); y.close()
  const z = await scenario(); z.set([]); const r3 = z.od.submit(z.env); assert.equal(r3.ok, true, JSON.stringify(r3)); assert.equal(cancelled(z.h, z.a), 1, 'with no revocation ever published the same decision is applied'); z.close()
})

test('ATOMIC single use is preserved: one decision, one effect — a duplicate is a historical acknowledgement and never a second effect; an outage of the chain refuses even the acknowledgement (fail closed), and a different envelope for the same challenge is refused', async () => {
  const x = await scenario(); x.set([]); assert.equal(x.od.submit(x.env).applied, true)
  x.state.down = true; refuse(x.od, x.env, 'OWNER.REVOCATION_SOURCE_UNREADABLE'); x.state.down = false; x.set([]); const dup = x.od.submit(x.env); assert.deepEqual([dup.ok, dup.applied, dup.duplicate, dup.historical], [true, false, true, true])
  const ch2 = x.h.ask(x.a, 'cancel'); assert.equal(ch2.ok, false, 'the task is already cancelled: no second challenge exists'); assert.equal(x.h.ledger.db.prepare("SELECT COUNT(*) n FROM owner_challenges WHERE status='applied'").get().n, 1)
  assert.equal(x.h.ledger.db.prepare("SELECT COUNT(*) n FROM task_events WHERE json_extract(event_json,'$.owner_action_id') IS NOT NULL").get().n, 1, 'exactly one lifecycle event carries the owner action'); x.close()
})

test('a controller-authored assertion is NOT a substitute: with a chain configured the self-asserted `revocationSource.trusted` flag (and its ids) are ignored; an untrusted legacy source does not block a good chain; local controller revocation still only ADDS restrictions', async () => {
  const x = await scenario(); const liar = { trusted: true, read: () => ({ ledger_id: x.id(), revoked_key_ids: [], as_of: x.h.clock.now(), trusted: true }), record() {} }
  x.set([x.h.ownerKeyId]); const od = x.make({ revocationSource: liar }); refuse(od, x.env, 'OWNER.KEY_REVOKED'); assert.equal(cancelled(x.h, x.a), 0)
  x.close(); const y = await scenario(); const untrusted = { trusted: false, read: () => { throw new Error('nope') } }; const od2 = y.make({ revocationSource: untrusted }); assert.equal(od2.reconcileRevocations().ok, true, 'the chain, not the legacy source, decides')
  od2.revokeOwnerKey(y.h.ownerKeyId, 'COMPROMISED'); refuse(od2, y.env, 'OWNER.KEY_REVOKED'); assert.equal(cancelled(y.h, y.a), 0); y.close()
})

test('a MISCONFIGURED chain fails closed (every decision refused), never open: no read function, no owner keys, a key entry without a public key, wrong shapes; the configuration is private and cannot be reassigned', async () => {
  const x = await scenario()
  const W = x.witness; const ownerPub = x.h.policy.trusted_keys[x.h.ownerKeyId].public_key
  for (const [name, cfg] of [['legacy owner-keyed chain (D3.9-R A3: refused)', { read: () => x.state.list, ownerKeys: KEYS, witness: W }], ['no witness', { read: () => x.state.list, revocationKeys: KEYS }], ['a look-alike witness', { read: () => x.state.list, revocationKeys: KEYS, witness: { read: () => ({ ok: true, head: null }), advance: () => ({ ok: true }) } }],
    ['revocation key id = the owner decision key id', { read: () => x.state.list, revocationKeys: { [x.h.ownerKeyId]: { public_key: REV1.public_key } }, witness: W }], ['revocation key = the owner decision PUBLIC key', { read: () => x.state.list, revocationKeys: { 'rev-x': { public_key: ownerPub } }, witness: W }],
    ['no read', { revocationKeys: KEYS, witness: W }], ['no keys', { read: () => x.state.list, ownerKeys: {} }], ['array keys', { read: () => x.state.list, ownerKeys: [KEYS['rev-1']] }], ['key without public_key', { read: () => x.state.list, ownerKeys: { 'rev-1': {} } }], ['null keys', { read: () => x.state.list, ownerKeys: null }]]) {
    const od = new OwnerDecisions({ ledger: x.h.ledger, engine: x.h.engine, policy: x.h.policy, ownerKeyIds: [x.h.ownerKeyId], validate: x.h.authority?.evidence?.validateEvidence, revocationChain: cfg }); const ins = od.install()
    assert.equal(ins.revocation, 'reconciliation_required', name); const r = od.submit(x.env); assert.deepEqual([name, r.ok, r.code], [name, false, 'OWNER.REVOCATION_CHAIN_MISCONFIGURED']); assert.equal(cancelled(x.h, x.a), 0)
  }
  for (const k of Object.getOwnPropertyNames(x.od)) assert.ok(!/chain|recon|revocationSource/i.test(k), `no settable chain / reconciliation property (${k})`)
  x.od.revocationChain = { read: () => chainFor(x.id(), x.h.clock.now(), []), revocationKeys: KEYS, witness: x.witness }; x.state.list = chainFor(x.id(), x.h.clock.now(), [x.h.ownerKeyId]); refuse(x.od, x.env, 'OWNER.KEY_REVOKED'); x.close()
})

test('the chain is consulted on EVERY submission (not once): a revocation published after a successful reconcile is honoured by the very next decision; with no chain configured the legacy behaviour is unchanged (installing without a source still requires reconciliation only for restored ledgers)', async () => {
  const x = await scenario(); assert.equal(x.od.reconcileRevocations().ok, true); x.set([x.h.ownerKeyId]); refuse(x.od, x.env, 'OWNER.KEY_REVOKED')
  const h2 = await ownerHarness(); const a2 = api(h2, 'legacy'); h2.block(a2); const c2 = h2.ask(a2, 'cancel'); const e2 = h2.sign(c2).envelope; assert.equal(h2.od.submit(e2).ok, true, 'no chain, no source, unrestored ledger: unchanged'); h2.close(); x.close()
})

test('D3.9-R A3 defense in depth: when the external witness is REPLACED by a fresh one, the ledger-side head memory still refuses a rollback, a re-signed fork and a chain that drops a known revocation', async () => {
  const x = await scenario(); x.set(['k-1', 'k-2']); assert.equal(x.od.reconcileRevocations().ok, true)
  const withFreshWitness = () => x.make({ revocationChain: { read: () => x.state.list, revocationKeys: KEYS, witness: RevocationWitness.initialize(path.join(tmpd(), 'replaced-witness.json'), { ledgerIdentity: x.id(), revocationKeys: KEYS }) } })
  x.set(['k-1']); let r = withFreshWitness().reconcileRevocations(); assert.deepEqual([r.ok, r.code], [false, 'OWNER.REVOCATION_CHAIN_ROLLED_BACK'])
  x.h.clock.advance(1000); x.set(['k-1', 'k-2']); r = withFreshWitness().reconcileRevocations(); assert.deepEqual([r.ok, r.code, r.more], [false, 'OWNER.REVOCATION_CHAIN_CONFLICT', ['SAME_COUNT_DIFFERENT_HEAD']])
  x.set(['k-1', 'k-9', 'k-10']); r = withFreshWitness().reconcileRevocations(); assert.deepEqual([r.ok, r.code, r.more], [false, 'OWNER.REVOCATION_CHAIN_CONFLICT', ['DROPS_A_KNOWN_REVOCATION']]); x.close()
})
