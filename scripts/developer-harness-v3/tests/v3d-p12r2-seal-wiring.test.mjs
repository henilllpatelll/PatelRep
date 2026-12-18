// V3 activation WP-D — P12r2 SEAL WIRING (prepared, disabled by default). A seal signed under the PREDECESSOR policy continues under a new policy ONLY when the caller opts in with continuation inputs AND the
// LOADED policy carries both protected P12r2c fields (owner_root_of_trust + an owner-signed restore_policy_transition naming its parent revision) AND the seal and its inventory are MEMBERS of the committed
// enumeration — never by a signed time. Today no policy carries the fields, so every rotation still fails closed (RESTORE.SEAL_POLICY_ROTATED). Synthetic owner key, temporary harness, test keys only.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash, generateKeyPairSync, sign } from 'node:crypto'
import { canonicalize, digestOf } from '../lib/canonical.mjs'
import { buildPolicyBundle, loadContractFile, loadPolicy, policyRevision } from '../authority/contract.mjs'
import { loadSigningKey } from '../orchestrator/issuer/key-custody.mjs'
import { sealAfterRestore } from '../orchestrator/ledger/disaster-recovery.mjs'
import { RestoreSealGate, restoreHistory, verifyRestoreSeal } from '../orchestrator/restore/restore-seal.mjs'
import { CONTINUATION_DOMAIN, TRANSITION_DOMAIN, enumerationDigest, merkleRoot } from '../orchestrator/restore/policy-transition.mjs'
import { P12R2_CONTRACT_FIELDS, transitionConfigured, transitionFieldProblem } from '../orchestrator/restore/policy-transition-seal.mjs'
import { rh, api } from './d37-helpers.mjs'

const hx = (s) => createHash('sha256').update(s).digest('hex')
const M = (c = 'a') => ({ sha256: c.repeat(64), file: `simulated-${c}`, authority_seq: 1 })
const OWNER = (() => { const k = generateKeyPairSync('ed25519'); return { priv: k.privateKey, spki: k.publicKey.export({ type: 'spki', format: 'der' }).toString('base64') } })()
const sigOf = (domain, body, priv, key_id) => ({ alg: 'ed25519', key_id, value: sign(null, Buffer.from(`${domain}${canonicalize(body)}`, 'utf8'), priv).toString('base64') })
const HEAD = { count: 12, head_digest: hx('w12') }

async function sealed() {
  const h = await rh(); api(h); await h.drive({ maxRounds: 30 })
  sealAfterRestore(h.ledger, { manifest: M(), admission: h.admitRestore(M()) })
  const raw = await h.delivery.verifier.handle('observe_restore_seal', {}); assert.equal(raw.ok, true, raw.code)
  const v = h.issuers.delivery_verifier; const P0 = h.delivery.policy
  assert.deepEqual(await new RestoreSealGate({ ledger: h.ledger, policy: P0, fetchSeal: async () => raw, now: h.clock.now, reverifyMs: 0 }).ensure(), { ok: true }, 'control: the seal verifies under its own policy')
  return { h, raw, v, P0, rs: restoreHistory(h.ledger), id: h.ledger.meta('ledger_id') }
}
/** A NEW loaded policy whose contract carries the P12r2c fields (synthetic owner root), parent = P0. */
// P12r3 (owner decision on P12r2c1): a routine transition that KEEPS the reader key must say so in the owner-signed field (`retain`, default: exactly when the key is kept in routine mode)
function rotatedPolicy(w, { mode = 'routine', list, over = {}, parent = w.P0.revision, withFields = true, rotateReader = false, retain = !rotateReader && mode === 'routine' } = {}) {
  const reader = w.P0.trusted_keys[w.v.keyId]
  const t = { mode, from_revision: w.P0.revision, from_policy_sha256: digestOf(w.P0.contract), ledger_identity: w.id, restore_seq: w.rs.restore_seq,
    continuation: { enumeration_digest: enumerationDigest(list), entry_count: list.length, merkle_root: merkleRoot(list), authority_log_seq: 400, witness_head: HEAD },
    predecessor_reader_key: { key_id: w.v.keyId, spki: reader.public_key }, valid_until: w.h.clock.now() + 3600_000, ...(retain ? { predecessor_reader_key_retained: true } : {}), ...over }
  const contract = structuredClone(w.P0.contract)
  if (withFields) { contract.owner_root_of_trust = { key_id: 'owner-root-1', alg: 'ed25519', public_key: OWNER.spki }; contract.restore_policy_transition = { ...t, owner_signature: sigOf(TRANSITION_DOMAIN, t, OWNER.priv, 'owner-root-1') } }
  const keys = structuredClone(w.P0.trusted_keys)
  if (rotateReader) { const old = keys[w.v.keyId]; delete keys[w.v.keyId]; keys[`${w.v.keyId}-next`] = { ...old, public_key: generateKeyPairSync('ed25519').publicKey.export({ type: 'spki', format: 'der' }).toString('base64') } } // Gamma C-1: a suspected reader key is rotated OUT of the new policy
  const b = buildPolicyBundle({ contract, trusted_keys: keys, parent_revision: parent }); const lp = loadPolicy(b, policyRevision(b))
  return lp.ok ? { policy: lp.policy, t } : { policy: null, t, loadProblems: lp.problems } // the frozen T1 loader proposal (P12r2c) refuses some of these AT LOAD; today's loader does not
}
/** Refused at EITHER layer: by the seal wiring with `detail`, or — once the P12r2c loader lands — at load (the policy never exists). */
const refusedAt = (w, rp, detail, verify) => { if (rp.policy === null) { assert.equal(rp.loadProblems[0], 'POLICY.INVALID', detail); return } assert.equal(verify(rp).detail, detail) }
const readerContinuation = (w, t) => { const s = { enumeration_digest: t.continuation.enumeration_digest, merkle_root: t.continuation.merkle_root, entry_count: t.continuation.entry_count, authority_log_seq: t.continuation.authority_log_seq, witness_head: t.continuation.witness_head, ledger_identity: t.ledger_identity }; return { statement: s, signature: sigOf(CONTINUATION_DOMAIN, s, loadSigningKey(w.v.keyDir, w.v.keyId).key, w.v.keyId) } }
const members = (w, extra = []) => [digestOf(w.raw.envelope), digestOf(w.raw.inventory), ...extra].sort()
const gate = (w, policy, continuation, witness = () => ({ ok: true, head: HEAD })) => new RestoreSealGate({ ledger: w.h.ledger, policy, fetchSeal: async () => w.raw, now: w.h.clock.now, reverifyMs: 0, witness, continuation })

test('P12r2 wiring is DISABLED today: no opt-in, a plain or field-less policy, or the repository contract itself all keep RESTORE.SEAL_POLICY_ROTATED', async () => {
  const w = await sealed()
  try {
    const list = members(w); const { policy } = rotatedPolicy(w, { list }); const cont = { enumeration: list, readerContinuation: null, fromPolicySha256: digestOf(w.P0.contract) }
    assert.equal((await gate(w, policy, null).ensure()).code, 'RESTORE.SEAL_POLICY_ROTATED', 'without the opt-in nothing changes')
    const plain = { ...w.P0, revision: 'e'.repeat(64) }; const r1 = verifyRestoreSeal(w.h.ledger, plain, w.raw.envelope, { inventory: w.raw.inventory, witness: () => ({ ok: true, head: HEAD }), continuation: cont })
    assert.deepEqual([r1.code, r1.detail], ['RESTORE.SEAL_POLICY_ROTATED', 'POLICY_NOT_LOADED'])
    const bare = rotatedPolicy(w, { list, withFields: false }).policy; const r2 = verifyRestoreSeal(w.h.ledger, bare, w.raw.envelope, { inventory: w.raw.inventory, witness: () => ({ ok: true, head: HEAD }), continuation: cont })
    assert.deepEqual([r2.code, r2.detail], ['RESTORE.SEAL_POLICY_ROTATED', 'FIELD_ABSENT'])
    const repo = loadContractFile(); assert.equal(transitionFieldProblem(repo), 'FIELD_ABSENT', 'the repository authority contract carries neither protected field today'); for (const f of P12R2_CONTRACT_FIELDS) assert.equal(Object.hasOwn(repo, f), false)
    assert.equal(transitionConfigured(w.P0).ok, false)
  } finally { w.h.close() }
})

test('P12r2 wiring ACCEPTS a predecessor seal only with the owner-signed field, the pinned owner root, the parent binding and MEMBERSHIP of both the seal and its inventory', async () => {
  const w = await sealed()
  try {
    const list = members(w, [hx('other-basis')]); const { policy, t } = rotatedPolicy(w, { list })
    const cont = () => ({ enumeration: list, readerContinuation: readerContinuation(w, t), fromPolicySha256: digestOf(w.P0.contract) })
    assert.deepEqual(transitionConfigured(policy), { ok: true })
    const r = await gate(w, policy, cont).ensure(); assert.deepEqual(r, { ok: true }, 'the continued seal passes every ledger-side check unchanged')
    const noInv = verifyRestoreSeal(w.h.ledger, policy, w.raw.envelope, { inventory: null, witness: () => ({ ok: true, head: HEAD }), continuation: cont() }); assert.equal(noInv.detail, 'INVENTORY_ABSENT')
    const onlySeal = [digestOf(w.raw.envelope), hx('x')].sort(); const p2 = rotatedPolicy(w, { list: onlySeal })
    const r2 = verifyRestoreSeal(w.h.ledger, p2.policy, w.raw.envelope, { inventory: w.raw.inventory, witness: () => ({ ok: true, head: HEAD }), continuation: { enumeration: onlySeal, readerContinuation: readerContinuation(w, p2.t), fromPolicySha256: digestOf(w.P0.contract) } })
    assert.deepEqual([r2.code, r2.detail], ['RESTORE.SEAL_TRANSITION_UNAUTHENTICATED', 'INVENTORY_NOT_ENUMERATED'])
  } finally { w.h.close() }
})

test('P12r2 wiring: MEMBERSHIP, never time — a re-signed (back-dated) predecessor seal is not a member; compromise mode honours nothing; a stale witness, a wrong parent, an expired field and a foreign seal policy all refuse', async () => {
  const w = await sealed()
  try {
    const list = members(w); const base = rotatedPolicy(w, { list }); const cont = (t, o = {}) => ({ enumeration: list, readerContinuation: readerContinuation(w, t), fromPolicySha256: digestOf(w.P0.contract), ...o })
    const V = (policy, t, o = {}) => verifyRestoreSeal(w.h.ledger, policy, o.envelope ?? w.raw.envelope, { inventory: w.raw.inventory, witness: o.witness ?? (() => ({ ok: true, head: HEAD })), continuation: cont(t, o.cont) })
    const k = loadSigningKey(w.v.keyDir, w.v.keyId).key; const backdated = structuredClone(w.raw.envelope); backdated.payload.observed_at -= 3600_000
    backdated.signature.value = sign(null, Buffer.from(`patelrep-developer-harness-v3-remote-observation\n${canonicalize(backdated.payload)}`, 'utf8'), k).toString('base64')
    const rb = V(base.policy, base.t, { envelope: backdated }); assert.deepEqual([rb.code, rb.detail], ['RESTORE.SEAL_TRANSITION_UNAUTHENTICATED', 'SEAL_NOT_ENUMERATED'], 'validly predecessor-signed with an EARLIER time, but not a member')
    assert.equal(rotatedPolicy(w, { list, mode: 'compromise' }).policy, null, 'Gamma C-1 (P12r2c1): a compromise transition that keeps the suspected reader key trusted is refused at load')
    assert.equal(rotatedPolicy(w, { list, retain: false }).policy, null, 'P12r3 (owner decision): keeping the reader key without the owner-signed retention statement is refused at load')
    assert.equal(rotatedPolicy(w, { list, rotateReader: true, retain: true }).policy, null, 'P12r3: a retention statement for a rotated key is untrue and refused')
    assert.equal(rotatedPolicy(w, { list, mode: 'compromise', rotateReader: true, retain: true }).policy, null, 'P12r3: a compromise transition never carries a retention statement')
    const cm = rotatedPolicy(w, { list, mode: 'compromise', rotateReader: true }); const rc = verifyRestoreSeal(w.h.ledger, cm.policy, w.raw.envelope, { inventory: w.raw.inventory, witness: () => ({ ok: true, head: HEAD }), continuation: { enumeration: list, readerContinuation: null, fromPolicySha256: digestOf(w.P0.contract) } })
    assert.equal(rc.code, 'RESTORE.SEAL_TRANSITION_UNAUTHENTICATED', 'compromise: an enumerated predecessor-signed seal is still re-issued, never honoured')
    assert.equal(V(base.policy, base.t, { witness: () => ({ ok: true, head: { count: 11, head_digest: hx('w11') } }) }).detail, 'WITNESS_BEHIND')
    assert.equal(V(base.policy, base.t, { witness: () => ({ ok: false }) }).detail, 'WITNESS_UNAVAILABLE'); assert.equal(verifyRestoreSeal(w.h.ledger, base.policy, w.raw.envelope, { inventory: w.raw.inventory, continuation: cont(base.t) }).detail, 'WITNESS_UNAVAILABLE', 'no configured external witness')
    refusedAt(w, rotatedPolicy(w, { list, parent: 'd'.repeat(64) }), 'BINDING_MISMATCH', (rp) => V(rp.policy, rp.t)) // the field must continue exactly the pinned parent
    const expired = rotatedPolicy(w, { list, over: { valid_until: w.h.clock.now() - 1 } }); assert.equal(V(expired.policy, expired.t).detail, 'EXPIRED')
    assert.equal(V(base.policy, base.t, { cont: { fromPolicySha256: 'f'.repeat(64) } }).detail, 'BINDING_MISMATCH')
    const foreign = structuredClone(w.raw.envelope); foreign.payload.policy_revision = 'c'.repeat(64); assert.equal(V(base.policy, base.t, { envelope: foreign }).detail, 'SEAL_NOT_OF_PREDECESSOR')
    const tampered = structuredClone(base.policy.contract.restore_policy_transition); tampered.restore_seq += 1; assert.equal(transitionFieldProblem({ ...base.policy.contract, restore_policy_transition: tampered }), null, 'shape alone is fine ...')
    const forgedRoot = { ...base.policy.contract, owner_root_of_trust: { key_id: 'owner-root-1', alg: 'ed25519', public_key: generateKeyPairSync('ed25519').publicKey.export({ type: 'spki', format: 'der' }).toString('base64') } }
    const fb = buildPolicyBundle({ contract: forgedRoot, trusted_keys: structuredClone(w.P0.trusted_keys), parent_revision: w.P0.revision }); const fr = loadPolicy(fb, policyRevision(fb))
    refusedAt(w, fr.ok ? { policy: fr.policy, t: base.t } : { policy: null, loadProblems: fr.problems }, 'OWNER_SIGNATURE_INVALID', (rp) => V(rp.policy, rp.t)) // ... but the owner signature binds every field to the pinned owner root
  } finally { w.h.close() }
})
