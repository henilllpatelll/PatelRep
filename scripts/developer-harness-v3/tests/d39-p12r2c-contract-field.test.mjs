// P12r2c (frozen T1 proposal, WP-D) — the protected contract/loader half of the P12r2 restore policy transition: both fields are OPTIONAL (absent = every rotation fails closed, as today); when present
// the loader validates the owner root key, the exact transition shape, the owner's signature and the parent binding. Synthetic keys only.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash, generateKeyPairSync, sign } from 'node:crypto'
import { canonicalize } from '../lib/canonical.mjs'
import { RESTORE_TRANSITION_DOMAIN, buildPolicyBundle, loadContractFile, loadPolicy, policyRevision, validateContract } from '../authority/contract.mjs'
import { TRANSITION_DOMAIN, enumerationDigest, merkleRoot } from '../orchestrator/restore/policy-transition.mjs'
import { transitionConfigured } from '../orchestrator/restore/policy-transition-seal.mjs'
import { makeKeys } from './helpers.mjs'

const hx = (s) => createHash('sha256').update(s).digest('hex')
const kp = () => { const k = generateKeyPairSync('ed25519'); return { priv: k.privateKey, spki: k.publicKey.export({ type: 'spki', format: 'der' }).toString('base64') } }
const OWNER = kp(); const READER = kp(); const PARENT = 'a'.repeat(64); const LIST = ['x', 'y'].map(hx).sort()
function fields(over = {}, root = OWNER) {
  const t = { mode: 'routine', from_revision: PARENT, from_policy_sha256: 'b'.repeat(64), ledger_identity: 'ledger-1', restore_seq: 2, continuation: { enumeration_digest: enumerationDigest(LIST), entry_count: LIST.length, merkle_root: merkleRoot(LIST), authority_log_seq: 9, witness_head: { count: 1, head_digest: hx('w') } },
    predecessor_reader_key: { key_id: 'reader-old', spki: READER.spki }, valid_until: 2_000_000_000_000, ...over }
  return { owner_root_of_trust: { key_id: 'owner-root-1', alg: 'ed25519', public_key: root.spki }, restore_policy_transition: { ...t, owner_signature: { alg: 'ed25519', key_id: 'owner-root-1', value: sign(null, Buffer.from(`${RESTORE_TRANSITION_DOMAIN}${canonicalize(t)}`, 'utf8'), root.priv).toString('base64') } } }
}
const load = (extra, parent = PARENT, keys = makeKeys().trusted_keys) => { const b = buildPolicyBundle({ contract: { ...loadContractFile(), ...extra }, trusted_keys: keys, parent_revision: parent }); return loadPolicy(b, policyRevision(b)) }

test('P12r2c: the repository contract carries neither field and loads unchanged; the signing domain is the verifier\'s', () => {
  const c = loadContractFile(); assert.equal(Object.hasOwn(c, 'owner_root_of_trust'), false); assert.equal(Object.hasOwn(c, 'restore_policy_transition'), false); assert.deepEqual(validateContract(c), [])
  assert.equal(RESTORE_TRANSITION_DOMAIN, TRANSITION_DOMAIN)
})

test('P12r2c: a well-formed, owner-signed transition naming the parent loads, and the seal wiring sees it as configured', () => {
  const r = load(fields()); assert.equal(r.ok, true, r.problems?.join()); assert.deepEqual(transitionConfigured(r.policy), { ok: true })
})

test('P12r2c: malformed fields, a transition without the owner root, a bad or foreign owner signature, a wrong parent and an owner root reused as an issuer key are refused AT LOAD', () => {
  const f = fields()
  const cases = {
    root_missing: { restore_policy_transition: f.restore_policy_transition },
    root_bad_alg: { ...f, owner_root_of_trust: { ...f.owner_root_of_trust, alg: 'rsa' } },
    root_extra: { ...f, owner_root_of_trust: { ...f.owner_root_of_trust, extra: 1 } },
    mode: { ...f, restore_policy_transition: { ...f.restore_policy_transition, mode: 'whatever' } },
    edited_after_signing: { ...f, restore_policy_transition: { ...f.restore_policy_transition, restore_seq: 3 } },
    foreign_signer: { ...fields({}, kp()), owner_root_of_trust: f.owner_root_of_trust },
    reader_is_root: fields({ predecessor_reader_key: { key_id: 'reader-old', spki: OWNER.spki } }),
    extra_member: { ...f, restore_policy_transition: { ...f.restore_policy_transition, accepted_before: 1 } },
  }
  for (const [name, extra] of Object.entries(cases)) { const r = load(extra); assert.equal(r.ok, false, name); assert.equal(r.problems[0], 'POLICY.INVALID', name) }
  assert.equal(load(f, 'c'.repeat(64)).ok, false, 'from_revision must equal the bundle parent'); assert.equal(load(f, null).ok, false, 'a transition needs a parent')
  const keys = makeKeys().trusted_keys; const id = Object.keys(keys)[0]; const reused = { ...f, owner_root_of_trust: { ...f.owner_root_of_trust, public_key: keys[id].public_key } }
  assert.match(load(reused, PARENT, keys).problems.join(), /owner_root_of_trust/, 'the owner root is never also an issuer key')
  assert.equal(load({ owner_root_of_trust: f.owner_root_of_trust }).ok, true, 'a pinned root alone (no transition) is valid')
})
