// Gamma review C-1 (chain entry P12r2c1, protected; plus the ordinary seal-wiring mirror): authority-role separation compares the PARSED Ed25519 key identity (the raw 32-byte key), never the encoded string,
// and every protected key field must be in its canonical encoding. Before the correction an unpadded / whitespace-padded spelling of the SAME key passed the Ed25519 check but compared unequal as a string,
// so the owner root could double as an issuer key or as the predecessor reader key. Synthetic keys only.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash, generateKeyPairSync, sign } from 'node:crypto'
import { canonicalize } from '../lib/canonical.mjs'
import { RESTORE_TRANSITION_DOMAIN, buildPolicyBundle, ed25519KeyIdentity, loadContractFile, loadPolicy, policyRevision, validateTrustedKeys } from '../authority/contract.mjs'
import { enumerationDigest, merkleRoot } from '../orchestrator/restore/policy-transition.mjs'
import { keyIdentity, roleSeparationProblem, transitionConfigured, transitionFieldProblem } from '../orchestrator/restore/policy-transition-seal.mjs'
import { makeKeys } from './helpers.mjs'

const hx = (s) => createHash('sha256').update(s).digest('hex')
const kp = () => { const k = generateKeyPairSync('ed25519'); return { priv: k.privateKey, spki: k.publicKey.export({ type: 'spki', format: 'der' }).toString('base64') } }
/** Equivalent spellings Node's base64 decoder maps to the SAME DER bytes. */
const spellings = (b64) => [b64.replace(/=+$/, ''), ` ${b64}`, `${b64}\n`, `${b64.slice(0, 20)} ${b64.slice(20)}`]
const OWNER = kp(); const READER = kp(); const PARENT = 'a'.repeat(64); const LIST = ['x', 'y'].map(hx).sort()
function fields({ over = {}, rootSpki = OWNER.spki, readerSpki = READER.spki, mode = 'routine' } = {}) {
  const t = { mode, from_revision: PARENT, from_policy_sha256: 'b'.repeat(64), ledger_identity: 'ledger-1', restore_seq: 2, continuation: { enumeration_digest: enumerationDigest(LIST), entry_count: LIST.length, merkle_root: merkleRoot(LIST), authority_log_seq: 9, witness_head: { count: 1, head_digest: hx('w') } },
    predecessor_reader_key: { key_id: 'reader-old', spki: readerSpki }, valid_until: 2_000_000_000_000, ...over }
  return { owner_root_of_trust: { key_id: 'owner-root-1', alg: 'ed25519', public_key: rootSpki }, restore_policy_transition: { ...t, owner_signature: { alg: 'ed25519', key_id: 'owner-root-1', value: sign(null, Buffer.from(`${RESTORE_TRANSITION_DOMAIN}${canonicalize(t)}`, 'utf8'), OWNER.priv).toString('base64') } } }
}
const load = (extra, keys = makeKeys().trusted_keys) => { const b = buildPolicyBundle({ contract: { ...loadContractFile(), ...extra }, trusted_keys: keys, parent_revision: PARENT }); return loadPolicy(b, policyRevision(b)) }

test('C-1: key identity is the parsed raw key; only the canonical encoding has one (every equivalent spelling, other key types and garbage have none)', () => {
  const k = kp(); const id = ed25519KeyIdentity(k.spki); assert.match(id, /^[0-9a-f]{64}$/); assert.equal(keyIdentity(k.spki), id, 'the ordinary mirror agrees with the protected loader')
  for (const s of spellings(k.spki)) { assert.equal(ed25519KeyIdentity(s), null, JSON.stringify(s.slice(-3))); assert.equal(keyIdentity(s), null) }
  const x = generateKeyPairSync('x25519').publicKey.export({ type: 'spki', format: 'der' }).toString('base64'); assert.equal(ed25519KeyIdentity(x), null, 'an X25519 key is not an Ed25519 identity')
  for (const bad of [null, 1, '', '!!!!', 'A'.repeat(600), Buffer.from('not der').toString('base64')]) assert.equal(ed25519KeyIdentity(bad), null)
  // a key whose canonical base64 has '+' or '/' also has a base64url spelling Node decodes identically
  let k2; do { k2 = kp() } while (!/[+/]/.test(k2.spki))
  assert.equal(ed25519KeyIdentity(k2.spki.replace(/\+/g, '-').replace(/\//g, '_')), null)
})

test('C-1: the owner root of trust cannot double as a trusted issuer key under ANY spelling (string comparison bypass closed)', () => {
  const keys = makeKeys().trusted_keys; const issuer = Object.values(keys)[0].public_key
  assert.match(load(fields({ rootSpki: issuer }), keys).problems.join(), /owner_root_of_trust: must not also be a trusted issuer key/, 'canonical reuse (as before)')
  for (const s of spellings(issuer)) { const r = load({ owner_root_of_trust: { key_id: 'owner-root-1', alg: 'ed25519', public_key: s } }, keys); assert.equal(r.ok, false, `root spelled ${JSON.stringify(s.slice(-3))}`); assert.equal(r.problems[0], 'POLICY.INVALID') }
})

test('C-1: the predecessor reader key cannot equal the owner root under any spelling, and every protected key must be canonical', () => {
  for (const s of spellings(OWNER.spki)) { const r = load(fields({ readerSpki: s })); assert.equal(r.ok, false); assert.match(r.problems.join(), /predecessor_reader_key/) }
  for (const s of spellings(READER.spki)) assert.equal(load(fields({ readerSpki: s })).ok, false, 'a non-canonical predecessor key is refused')
  const keys = makeKeys().trusted_keys; const id = Object.keys(keys)[0]; keys[id] = { ...keys[id], public_key: keys[id].public_key.replace(/=+$/, '') }
  assert.ok(validateTrustedKeys(keys, loadContractFile()).some((p) => /canonical encoding/.test(p)), 'a trusted key must be canonical')
  // the seal-wiring mirror refuses the same spellings
  for (const s of spellings(OWNER.spki)) assert.equal(transitionFieldProblem({ ...fields(), restore_policy_transition: { ...fields().restore_policy_transition, predecessor_reader_key: { key_id: 'reader-old', spki: s } } }), 'FIELD_MALFORMED')
})

test('C-1: the predecessor reader key is never trusted under another identity, and never at all in compromise mode; the routine same-role case (the accepted seal wiring) still loads', () => {
  const keys = makeKeys().trusted_keys; const asReviewer = Object.entries(keys).find(([, k]) => k.identity === 'security_reviewer'); const asReader = Object.entries(keys).find(([, k]) => k.identity === 'delivery_verifier')
  const r1 = load(fields({ readerSpki: asReviewer[1].public_key }), keys); assert.equal(r1.ok, false); assert.match(r1.problems.join(), /must not be trusted under another identity/)
  // P12r3 (owner decision): routine retention of the reader key is permitted ONLY with the owner-signed retention statement — never implied
  const r2 = load(fields({ readerSpki: asReader[1].public_key, over: { predecessor_reader_key_retained: true } }), keys); assert.equal(r2.ok, true, r2.problems?.join()); assert.deepEqual(transitionConfigured(r2.policy), { ok: true })
  const r2n = load(fields({ readerSpki: asReader[1].public_key }), keys); assert.equal(r2n.ok, false); assert.match(r2n.problems.join(), /retention must be explicitly and truthfully authorized/)
  assert.equal(roleSeparationProblem({ contract: fields({ readerSpki: asReader[1].public_key }), trusted_keys: keys }), 'RETENTION_NOT_AUTHORIZED', 'the ordinary mirror refuses an implied retention too')
  assert.equal(load(fields({ over: { predecessor_reader_key_retained: true } }), keys).ok, false, 'a retention statement for a key that is NOT kept is untrue')
  assert.equal(load(fields({ readerSpki: asReader[1].public_key, mode: 'compromise', over: { predecessor_reader_key_retained: true } }), keys).ok, false, 'a compromise transition never retains')
  const r3 = load(fields({ readerSpki: asReader[1].public_key, mode: 'compromise' }), keys); assert.equal(r3.ok, false); assert.match(r3.problems.join(), /compromise mode/)
  assert.equal(load(fields({ mode: 'compromise' }), keys).ok, true, 'compromise mode with a rotated-out (untrusted) predecessor key loads')
  // the ordinary mirror on a loaded-looking object (defence in depth if a future loader regressed)
  const forged = { contract: fields({ readerSpki: asReviewer[1].public_key }), trusted_keys: keys }; assert.equal(roleSeparationProblem(forged), 'ROLE_OVERLAP')
  assert.equal(roleSeparationProblem({ contract: fields({ rootSpki: asReader[1].public_key }), trusted_keys: keys }), 'ROLE_OVERLAP')
  assert.equal(roleSeparationProblem({ contract: fields(), trusted_keys: keys }), null)
})

test('C-1 preserves the P12r2c checks: parent binding, owner signature and exact shape are unchanged', () => {
  assert.equal(load(fields()).ok, true)
  const f = fields(); assert.equal(load({ ...f, restore_policy_transition: { ...f.restore_policy_transition, restore_seq: 3 } }).ok, false, 'edited after signing')
  const b = buildPolicyBundle({ contract: { ...loadContractFile(), ...fields() }, trusted_keys: makeKeys().trusted_keys, parent_revision: 'c'.repeat(64) }); assert.equal(loadPolicy(b, policyRevision(b)).ok, false, 'wrong parent')
})
