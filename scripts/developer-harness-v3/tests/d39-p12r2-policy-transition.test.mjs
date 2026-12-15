// Developer Harness V3 — P12r2 continuation verifier (inert ordinary code; the protected contract/loader field and its use by the seal are NOT applied). Covers the design's `tests_when_implemented`:
// a back-dated predecessor-signed basis outside the enumeration is refused; an enumerated basis verifies and a one-byte change does not; compromise mode honours no predecessor-signed basis; truncated /
// reordered / padded enumerations are refused; an older witness head is refused; every refusal is RESTORE.SEAL_POLICY_ROTATED (never an acceptance). Test keys only.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash, generateKeyPairSync, sign } from 'node:crypto'
import { readFileSync, readdirSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { canonicalize } from '../lib/canonical.mjs'
import { CONTINUATION_DOMAIN, TRANSITION_DOMAIN, enumerationDigest, honoured, merkleProof, merkleRoot, verifyMerkleProof, verifyPolicyTransition } from '../orchestrator/restore/policy-transition.mjs'

const key = () => { const k = generateKeyPairSync('ed25519'); return { priv: k.privateKey, spki: k.publicKey.export({ type: 'spki', format: 'der' }).toString('base64') } }
const OWNER = key(); const OLD_READER = key(); const NOW = 1_800_000_000_000
const h = (s) => createHash('sha256').update(s).digest('hex')
const LIST = ['seal-envelope', 'sealed-inventory', 'sealed_transition:a', 'evidence:e1', 'meta-doc:x'].map(h).sort()
const CURRENT = { from_revision: 'r'.repeat(64), from_policy_sha256: 'p'.repeat(64).replace(/p/g, 'a'), ledger_identity: 'ledger-1', restore_seq: 3, witness_head: { count: 12, head_digest: h('w12') } }
const sigOf = (domain, body, k, key_id) => ({ alg: 'ed25519', key_id, value: sign(null, Buffer.from(`${domain}${canonicalize(body)}`, 'utf8'), k.priv).toString('base64') })
function transition(over = {}, list = LIST) {
  const t = { mode: 'routine', from_revision: CURRENT.from_revision, from_policy_sha256: CURRENT.from_policy_sha256, ledger_identity: CURRENT.ledger_identity, restore_seq: CURRENT.restore_seq,
    continuation: { enumeration_digest: enumerationDigest(list), entry_count: list.length, merkle_root: merkleRoot(list), authority_log_seq: 400, witness_head: { count: 12, head_digest: h('w12') } },
    predecessor_reader_key: { key_id: 'reader-old', spki: OLD_READER.spki }, valid_until: NOW + 3600_000, ...over }
  return { ...t, owner_signature: sigOf(TRANSITION_DOMAIN, t, OWNER, 'owner-root') }
}
const readerStmt = (t, over = {}) => { const s = { enumeration_digest: t.continuation.enumeration_digest, merkle_root: t.continuation.merkle_root, entry_count: t.continuation.entry_count, authority_log_seq: t.continuation.authority_log_seq, witness_head: t.continuation.witness_head, ledger_identity: t.ledger_identity, ...over }; return { statement: s, signature: sigOf(CONTINUATION_DOMAIN, s, OLD_READER, 'reader-old') } }
const V = (t, o = {}) => verifyPolicyTransition({ transition: t, ownerRoot: { key_id: 'owner-root', spki: OWNER.spki }, current: CURRENT, enumeration: LIST, readerContinuation: readerStmt(t), now: NOW, ...o })

test('P12r2: a routine continuation verifies; an ENUMERATED predecessor-signed basis is honoured, the same basis with one byte changed is not; a back-dated basis outside the set is refused', () => {
  const v = V(transition()); assert.equal(v.ok, true, v.detail)
  assert.deepEqual(honoured(v, LIST[2], { signedBy: 'predecessor' }), { ok: true })
  const flipped = LIST[2].slice(0, -1) + (LIST[2].endsWith('0') ? '1' : '0'); assert.equal(honoured(v, flipped, { signedBy: 'predecessor' }).ok, false)
  assert.equal(honoured(v, h('a basis signed AFTER the ceremony with a back-dated observed_at'), { signedBy: 'predecessor' }).code, 'RESTORE.SEAL_TRANSITION_UNAUTHENTICATED', 'membership, never time')
  for (const d of LIST) assert.ok(verifyMerkleProof(v.ok && merkleRoot(LIST), d, merkleProof(LIST, d)), 'every member has a bounded membership proof')
  assert.equal(verifyMerkleProof(merkleRoot(LIST), flipped, merkleProof(LIST, LIST[2])), false); assert.equal(merkleProof(LIST, flipped), null)
})

test('P12r2: compromise mode never honours a predecessor-signed basis, enumerated or not (re-issue under the new policy only)', () => {
  const t = transition({ mode: 'compromise' }); const v = V(t, { readerContinuation: null }); assert.equal(v.ok, true, v.detail)
  for (const d of LIST) assert.equal(honoured(v, d, { signedBy: 'predecessor' }).ok, false)
})

test('P12r2: truncated, reordered, padded, duplicated or over-bound enumerations, and a missing one, are refused as RESTORE.SEAL_POLICY_ROTATED', () => {
  const t = transition()
  const cases = { truncated: LIST.slice(1), reordered: [LIST[1], LIST[0], ...LIST.slice(2)], padded: [...LIST, 'f'.repeat(64)], duplicated: [LIST[0], ...LIST], notDigest: [...LIST.slice(0, -1), 'zz'] }
  for (const [name, e] of Object.entries(cases)) { const r = V(t, { enumeration: e }); assert.equal(r.ok, false, name); assert.equal(r.code, 'RESTORE.SEAL_POLICY_ROTATED', name) }
  for (const name of ['reordered', 'duplicated', 'notDigest']) assert.equal(V(t, { enumeration: cases[name] }).detail, 'ENUMERATION_NOT_CANONICAL', `${name}: refused for its form, before any commitment comparison`)
  assert.equal(V(t, { enumeration: null }).detail, 'ENUMERATION_UNAVAILABLE')
  const over = transition({}, LIST); assert.equal(verifyPolicyTransition({ transition: over, ownerRoot: { key_id: 'owner-root', spki: OWNER.spki }, current: CURRENT, enumeration: { length: 1e9 }, now: NOW }).ok, false)
})

// WP-A (mutations P12r2 M1 / M5). Neither check is redundant for OWNER-SIGNED inputs: the owner signature authenticates a commitment, it does not prove the commitment is well formed. A ceremony tool fault (or a
// compromised one the owner signs) can commit to an INCONSISTENT triple (enumeration digest of one list, Merkle root and count of another) or to a NON-CANONICAL list (unsorted / duplicated). For a
// CONSISTENT commitment over a canonical list the digest check is implied by root + count + canonical form (collision resistance), which is why the earlier suite could not tell; these inputs can.
const committed = (list, { digestOf = list } = {}) => transition({ continuation: { enumeration_digest: enumerationDigest(digestOf), entry_count: list.length, merkle_root: merkleRoot(list), authority_log_seq: 400, witness_head: { count: 12, head_digest: h('w12') } } }, list)
test('P12r2 (M1): an owner-signed commitment whose enumeration digest names ANOTHER list than its Merkle root and count is refused — every one of the three must match the presented enumeration', () => {
  const other = [...LIST.slice(0, -1), h('substituted member')].sort()
  const t = committed(LIST, { digestOf: other }) // root + count of LIST, digest of a different list of the same length
  for (const reader of [readerStmt(t), null]) {
    const r = V(t, { enumeration: LIST, readerContinuation: reader }); assert.equal(r.ok, false); assert.equal(r.code, 'RESTORE.SEAL_POLICY_ROTATED')
    if (reader) assert.equal(r.detail, 'ENUMERATION_MISMATCH', 'routine: even with a reader statement agreeing with the (inconsistent) commitment')
  }
  const c2 = transition({ mode: 'compromise', continuation: t.continuation }, LIST)
  assert.equal(V(c2, { enumeration: LIST, readerContinuation: null }).detail, 'ENUMERATION_MISMATCH', 'compromise mode: the enumeration also bounds what may be re-examined')
  assert.equal(V(committed(LIST), { enumeration: LIST, readerContinuation: readerStmt(committed(LIST)) }).ok, true, 'control: the consistent commitment verifies')
})
test('P12r2 (M5): an owner-signed commitment over a NON-CANONICAL list (unsorted or duplicated) is refused even though digest, root and count all match it', () => {
  const unsorted = [LIST[1], LIST[0], ...LIST.slice(2)]; const duplicated = [LIST[0], LIST[0], ...LIST.slice(1)]
  for (const [name, list] of [['unsorted', unsorted], ['duplicated', duplicated]]) {
    const t = committed(list); const r = V(t, { enumeration: list, readerContinuation: readerStmt(t) })
    assert.equal(r.ok, false, name); assert.equal(r.detail, 'ENUMERATION_NOT_CANONICAL', name) // one set, one commitment: a reordered or padded form would give a second, different commitment for the same set
  }
})

test('P12r2: the witness only moves forward; an older or forked witness head, an expired field, a binding mismatch, a bad owner signature or no root of trust all refuse', () => {
  const t = transition()
  assert.equal(V(t, { current: { ...CURRENT, witness_head: { count: 11, head_digest: h('w11') } } }).detail, 'WITNESS_BEHIND')
  assert.equal(V(t, { current: { ...CURRENT, witness_head: { count: 12, head_digest: h('fork') } } }).detail, 'WITNESS_FORKED')
  assert.equal(V(t, { current: { ...CURRENT, witness_head: { count: 30, head_digest: h('w30') } } }).ok, true, 'a newer witness is fine')
  assert.equal(V(t, { now: t.valid_until + 1 }).detail, 'EXPIRED')
  for (const k of ['from_revision', 'from_policy_sha256', 'ledger_identity']) assert.equal(V(t, { current: { ...CURRENT, [k]: 'x' } }).detail, 'BINDING_MISMATCH', k)
  assert.equal(V(t, { current: { ...CURRENT, restore_seq: 4 } }).detail, 'BINDING_MISMATCH')
  assert.equal(V({ ...t, valid_until: t.valid_until + 1 }).detail, 'OWNER_SIGNATURE_INVALID', 'any edit after the owner signed')
  assert.equal(V(t, { ownerRoot: null }).detail, 'OWNER_ROOT_UNAVAILABLE'); assert.equal(verifyPolicyTransition({ transition: null, ownerRoot: { key_id: 'owner-root', spki: OWNER.spki }, current: CURRENT, enumeration: LIST, now: NOW }).detail, 'FIELD_ABSENT')
  const other = key(); assert.equal(V(t, { ownerRoot: { key_id: 'owner-root', spki: other.spki } }).detail, 'OWNER_SIGNATURE_INVALID')
})

test('P12r2 routine: the reader continuation must be signed by the predecessor key and agree with the owner commitment exactly', () => {
  const t = transition()
  assert.equal(V(t, { readerContinuation: null }).detail, 'READER_CONTINUATION_INVALID')
  assert.equal(V(t, { readerContinuation: readerStmt(t, { authority_log_seq: 401 }) }).detail, 'READER_CONTINUATION_DISAGREES')
  const forged = readerStmt(t); forged.signature = sigOf(CONTINUATION_DOMAIN, forged.statement, key(), 'reader-old'); assert.equal(V(t, { readerContinuation: forged }).detail, 'READER_CONTINUATION_INVALID')
})

test('P12r2 stays fenced: ONLY the disabled-by-default seal wiring (restore/policy-transition-seal.mjs) imports the continuation verifier, and only restore-seal.mjs imports that wiring (V3 activation WP-D)', () => {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
  const walk = (d) => readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? (e.name === 'tests' ? [] : walk(path.join(d, e.name))) : e.name.endsWith('.mjs') ? [path.join(d, e.name)] : []))
  // a reference = the file name inside ANY quoted string literal (a static or dynamic import specifier, a path string); prose in comments does not quote it
  const rel = (f) => path.relative(root, f).split(path.sep).join('/'); const quoted = (name) => new RegExp(`['"\`][^'"\`\\n]*${name.replace(/[.-]/g, (c) => `\\${c}`)}['"\`]`)
  const users = walk(root).filter((f) => !f.endsWith(`${path.sep}policy-transition.mjs`) && quoted('policy-transition.mjs').test(readFileSync(f, 'utf8'))).map(rel)
  assert.deepEqual(users, ['orchestrator/restore/policy-transition-seal.mjs'], 'the verifier is reachable only through the wiring, which refuses unless the loaded policy carries the protected P12r2c fields')
  const wiringUsers = walk(root).filter((f) => !f.endsWith('policy-transition-seal.mjs') && quoted('policy-transition-seal.mjs').test(readFileSync(f, 'utf8'))).map(rel)
  assert.deepEqual(wiringUsers, ['orchestrator/restore/restore-seal.mjs'])
})
