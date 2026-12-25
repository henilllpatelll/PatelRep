// Developer Harness V3 (Track 1 PR-2, P14; review L5) — the owner policy tools: lib/strict-json.mjs, ops/owner-signer/policy-cli.mjs (sign-policy, root-keygen), ops/custody/issuer-keygen.mjs.
// Everything runs in a temp directory outside the repository with disposable keys; no network, no dh3 process, nothing written into the worktree.
import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, verify as edVerify } from 'node:crypto'
import { existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { PassThrough } from 'node:stream'
import { fileURLToPath } from 'node:url'
import { CONTRACT_PATH, SIGNED_POLICY_SCHEMA, SIGNED_POLICY_VERSION, buildPolicyBundle, checkSignedPolicyDocument, isSignedPolicy, loadContractFile, loadPolicy, loadSignedPolicy, policyRevision, policySigningMessage, validateTrustedKeys } from '../authority/contract.mjs'
import { parseTrustRootText, testTrustRoot, trustRootFingerprint } from '../authority/trust-root.mjs'
import { MAX_DEPTH, parseStrictJson } from '../lib/strict-json.mjs'
import { run as policyRun } from '../ops/owner-signer/policy-cli.mjs'
import { run as issuerRun } from '../ops/custody/issuer-keygen.mjs'
import { makeKeys } from './helpers.mjs'
import { liveAuthorityFixture, signStatement } from './support/signed-policy.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const V3 = path.resolve(HERE, '..')
const tmp = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), 'dh3-policy-tool-'))) // the canonical path: the seal checks compare real and resolved paths
after(() => rmSync(tmp, { recursive: true, force: true }))
let counter = 0
const fresh = (name) => path.join(tmp, `${counter++}-${name}`)
/** A throw-away repository root in the temp dir: `.git` is a directory (a normal clone) or a FILE (a linked worktree). The suite never depends on the checkout it runs in having a .git entry. */
function fakeRepo(kind) {
  const root = fresh(`repo-${kind}`); mkdirSync(path.join(root, 'sub', 'deeper'), { recursive: true })
  if (kind === 'dir') mkdirSync(path.join(root, '.git')); else writeFileSync(path.join(root, '.git'), 'gitdir: ../elsewhere/.git/worktrees/x\n')
  return root
}
const NOW = Date.parse('2026-12-20T12:00:00Z')
const DAY = 86_400_000
const ROOT_ID = 'test-owner-root-9'

// ------------------------------------------------------------------------------------------------ fixtures
const newRoot = () => { const k = generateKeyPairSync('ed25519'); return { privateKey: k.privateKey, spki: k.publicKey.export({ type: 'spki', format: 'der' }).toString('base64'), pem: k.privateKey.export({ type: 'pkcs8', format: 'pem' }) } }
const KEYS = makeKeys()
const LIVE = liveAuthorityFixture({ trusted_keys: KEYS.trusted_keys }).liveAuthority
function makeBundle({ root, rootKeyId = ROOT_ID, parentRevision = null, edit = null }) {
  const contract = structuredClone(loadContractFile())
  contract.owner_root_of_trust = { key_id: rootKeyId, alg: 'ed25519', public_key: root.spki }
  contract.owner_actions = { release_reservation_disposition: { issuer: 'owner', single_use: true } }
  contract.live_authority = structuredClone(LIVE)
  if (edit) edit(contract)
  return buildPolicyBundle({ contract, trusted_keys: KEYS.trusted_keys, parent_revision: parentRevision })
}
const put = (name, text) => { const f = fresh(name); writeFileSync(f, text); return f }
const putJson = (name, value) => put(name, `${JSON.stringify(value, null, 2)}\n`)
function sinput(lines = [], { open = false } = {}) { const s = new PassThrough(); if (open) { for (const l of lines) s.write(`${l}\n`) } else s.end(lines.map((l) => `${l}\n`).join('')); return s }
async function cli(argv, lines = [], { open = false, nowMs = NOW } = {}) {
  const out = []; const err = []
  const code = await policyRun({ argv, stdin: sinput(lines, { open }), stdout: { write: (s) => out.push(String(s)) }, stderr: { write: (s) => err.push(String(s)) }, nowMs })
  return { code, out: out.join(''), err: err.join('') }
}
const phraseFor = (bundle, sequence) => `SIGN POLICY ${policyRevision(bundle).slice(0, 16)} SEQUENCE ${sequence}`
function signArgs({ bundle, key, keyId = ROOT_ID, sequence = 1, parent = null, days = 7, out }) {
  return ['sign-policy', '--bundle', bundle, '--key', key, '--key-id', keyId, '--sequence', String(sequence), ...(parent ? ['--parent', parent] : []), '--expires-in-days', String(days), '--out', out]
}
/** Sign `bundle` (an object) under `root`, answering the prompt correctly. */
async function signOk({ root, bundle, sequence = 1, parent = null, days = 7, nowMs = NOW, keyId = ROOT_ID }) {
  const out = fresh('signed.json')
  const r = await cli([...signArgs({ bundle: putJson('bundle.json', bundle), key: put('key.pem', root.pem), keyId, sequence, parent, days, out }), '--now', String(nowMs)], [phraseFor(bundle, sequence)])
  assert.equal(r.code, 0, r.err)
  return { ...r, file: out, envelope: JSON.parse(readFileSync(out, 'utf8')) }
}
const hexOf = (err) => /SIGNED BYTES HEX: ([0-9a-f]+)/.exec(err)?.[1]

// ------------------------------------------------------------------------------------------------ strict JSON
test('strict-json: ordinary JSON is accepted, including numbers, escapes, unicode, nesting and whitespace', () => {
  const r = parseStrictJson(' \t\r\n{"a":[1,-2,0,3.5,1e3,-1.5E-2,true,false,null,"x\\n\\t\\"\\\\\\/\\u00e9\\ud83d\\ude00"],"b":{"c":{}},"":"empty key","constructor":1,"toString":2}\n')
  assert.equal(r.ok, true)
  assert.deepEqual(r.value.a.slice(0, 8), [1, -2, 0, 3.5, 1000, -0.015, true, false])
  assert.equal(r.value.a[9], 'x\n\t"\\/\u00e9\u{1f600}')
  assert.equal(r.value.constructor, 1); assert.equal(r.value.toString, 2) // ordinary own keys, not prototype tricks
  assert.equal(Object.getPrototypeOf(r.value), Object.prototype); assert.equal(Object.getPrototypeOf(r.value.b.c), Object.prototype)
  assert.deepEqual(parseStrictJson('"s"'), { ok: true, value: 's' }); assert.deepEqual(parseStrictJson('7'), { ok: true, value: 7 }); assert.deepEqual(parseStrictJson('null'), { ok: true, value: null })
})
test('strict-json: a duplicate key is refused at ANY depth and after escape decoding', () => {
  for (const t of ['{"a":1,"a":2}', '{"x":{"y":[{"k":1,"k":1}]}}', '{"a":1,"\\u0061":2}', '[{"a":{"b":1,"b":2}}]', '{"a":{"a":1},"a":3}']) assert.deepEqual(parseStrictJson(t), { ok: false, code: 'JSON.DUPLICATE_KEY' }, t)
  assert.equal(parseStrictJson('{"a":{"a":1},"b":{"a":2}}').ok, true) // the same key in different objects is fine
})
test('strict-json: a __proto__ key is refused anywhere, including its escaped spelling, and nothing is polluted', () => {
  for (const t of ['{"__proto__":{"polluted":1}}', '{"a":{"b":[{"__proto__":1}]}}', '{"\\u005f_proto__":1}']) assert.deepEqual(parseStrictJson(t), { ok: false, code: 'JSON.PROTO_KEY' }, t)
  assert.equal({}.polluted, undefined)
})
test('strict-json: a BOM, trailing data, an oversized input and a non-string are refused with their own codes', () => {
  assert.deepEqual(parseStrictJson('\ufeff{}'), { ok: false, code: 'JSON.BOM' })
  for (const t of ['{} x', '{}{}', '1 2', '[1]]', 'null,']) assert.deepEqual(parseStrictJson(t), { ok: false, code: 'JSON.TRAILING_DATA' }, t)
  assert.deepEqual(parseStrictJson(`"${'a'.repeat(100)}"`, { maxBytes: 50 }), { ok: false, code: 'JSON.TOO_LARGE' })
  assert.deepEqual(parseStrictJson('"\u00e9\u00e9\u00e9\u00e9"', { maxBytes: 8 }), { ok: false, code: 'JSON.TOO_LARGE' }) // bytes, not characters
  assert.equal(parseStrictJson('"aaaa"', { maxBytes: 6 }).ok, true)
  for (const x of [undefined, null, 5, {}, Buffer.from('{}')]) assert.deepEqual(parseStrictJson(x), { ok: false, code: 'JSON.NOT_A_STRING' })
})
test('strict-json: nesting is bounded without exhausting the stack', () => {
  const nest = (n) => `${'['.repeat(n)}${']'.repeat(n)}`
  assert.equal(parseStrictJson(nest(MAX_DEPTH)).ok, true)
  assert.deepEqual(parseStrictJson(nest(MAX_DEPTH + 1)), { ok: false, code: 'JSON.TOO_DEEP' })
  assert.deepEqual(parseStrictJson(`${'{"a":'.repeat(MAX_DEPTH + 1)}1${'}'.repeat(MAX_DEPTH + 1)}`), { ok: false, code: 'JSON.TOO_DEEP' })
  assert.deepEqual(parseStrictJson('['.repeat(200_000)), { ok: false, code: 'JSON.TOO_DEEP' })
})
test('strict-json: anything that is not RFC 8259 JSON is a syntax refusal', () => {
  for (const t of ['', '   ', '{', '[1,]', '{"a":1,}', '{a:1}', "{'a':1}", '01', '+1', '.5', '1.', '1e', 'NaN', 'Infinity', '-', 'undefined', '"a\tb"', '"a\nb"', '"\\x41"', '"\\u12"', '"\\u12G4"', '"abc', '// c\n1', '/* c */1', '{"a" 1}', '{"a":}', '[1 2]', 'tru', '{"a":1 "b":2}', '1e999', '[,1]']) {
    const r = parseStrictJson(t); assert.equal(r.ok, false, t); assert.equal(r.code, 'JSON.SYNTAX', `${JSON.stringify(t)} -> ${r.code}`)
  }
})

// ------------------------------------------------------------------------------------------------ sign-policy
test('sign-policy: a first policy is shown, confirmed by the typed phrase, signed over the DISPLAYED bytes and loads under the loader', async () => {
  const root = newRoot(); const bundle = makeBundle({ root }); const revision = policyRevision(bundle)
  const { err, out, envelope } = await signOk({ root, bundle, days: 7 })
  assert.equal(out, '', 'stdout stays empty')
  assert.equal(envelope.schema, SIGNED_POLICY_SCHEMA); assert.equal(envelope.version, 2); assert.deepEqual(Object.keys(envelope), ['schema', 'version', 'bundle', 'statement', 'signature'])
  assert.deepEqual(envelope.statement, { revision, parent_revision: null, sequence: 1, issued_at: NOW, expires_at: NOW + 7 * DAY })
  assert.deepEqual(envelope.signature.key_id, ROOT_ID); assert.equal(envelope.signature.alg, 'ed25519')
  // the displayed bytes are exactly the signed bytes
  const msg = policySigningMessage(envelope.statement)
  assert.equal(hexOf(err), msg.toString('hex'))
  assert.match(err, new RegExp(`SIGNED BYTES SHA256: ${createHash('sha256').update(msg).digest('hex')}`))
  assert.equal(edVerify(null, Buffer.from(hexOf(err), 'hex'), createPublicKey({ key: Buffer.from(root.spki, 'base64'), format: 'der', type: 'spki' }), Buffer.from(envelope.signature.value, 'base64')), true)
  // everything the owner needs to read is on the screen
  for (const s of [`REVISION        ${revision}`, 'first policy', 'SEQUENCE        1', new Date(NOW).toISOString(), new Date(NOW + 7 * DAY).toISOString(), String(NOW + 7 * DAY), ROOT_ID, trustRootFingerprint(root.spki), 'k-orchestrator', `To sign, type exactly:  ${phraseFor(bundle, 1)}`, `SIGNED ${revision}`]) assert.ok(err.includes(s), s)
  const k = Object.values(bundle.trusted_keys)[0]; assert.ok(err.includes(createHash('sha256').update(Buffer.from(k.public_key, 'base64')).digest('hex')), 'the DER key hash of a trusted key is shown')
  // the loader accepts it under a test root
  const loaded = loadSignedPolicy(envelope, { trustRoot: testTrustRoot({ key_id: ROOT_ID, public_key: root.spki }), now: NOW + 1000 })
  assert.equal(loaded.ok, true, JSON.stringify(loaded.problems)); assert.equal(isSignedPolicy(loaded.policy), true)
  assert.equal(loaded.policy.signed.expires_at, NOW + 7 * DAY)
  assert.equal(loadPolicy(envelope.bundle, revision).ok, true)
})
test('sign-policy: a renewal chains on the parent (even when the parent has expired), shows the change and loads with previous', async () => {
  const root = newRoot(); const b1 = makeBundle({ root }); const first = await signOk({ root, bundle: b1, days: 30 })
  const b2 = makeBundle({ root, parentRevision: policyRevision(b1), edit: (c) => { c.limits.max_changed_paths -= 1 } })
  const later = NOW + 45 * DAY // the parent expired 15 days ago: normal at renewal
  const second = await signOk({ root, bundle: b2, sequence: 2, parent: first.file, days: 30, nowMs: later })
  assert.deepEqual(second.envelope.statement, { revision: policyRevision(b2), parent_revision: policyRevision(b1), sequence: 2, issued_at: later, expires_at: later + 30 * DAY })
  assert.match(second.err, /CHANGE\s+1 change\(s\) against the parent; weakening: no; root of trust: no/); assert.match(second.err, /strengthening LIMIT_LOWERED limits\.max_changed_paths/)
  assert.ok(!second.err.includes('ROOT CHANGE'))
  const tr = testTrustRoot({ key_id: ROOT_ID, public_key: root.spki })
  assert.equal(loadSignedPolicy(second.envelope, { trustRoot: tr, previous: { revision: policyRevision(b1), sequence: 1 }, now: later + 1000 }).ok, true)
  assert.equal(loadSignedPolicy(first.envelope, { trustRoot: tr, now: later }).problems[0], 'POLICY.SIGNED_EXPIRED', 'the old policy really had expired')
})
test('sign-policy: a change of owner root prints a prominent ROOT CHANGE notice with the bootstrap values', async () => {
  const a = newRoot(); const b = newRoot(); const b1 = makeBundle({ root: a }); const first = await signOk({ root: a, bundle: b1 })
  const b2 = makeBundle({ root: b, rootKeyId: 'test-owner-root-10', parentRevision: policyRevision(b1) })
  const r = await signOk({ root: b, bundle: b2, sequence: 2, parent: first.file, keyId: 'test-owner-root-10' })
  assert.match(r.err, /ROOT CHANGE/); assert.ok(r.err.includes(`root_fingerprint ${trustRootFingerprint(b.spki)}`)); assert.ok(r.err.includes(`revision ${policyRevision(b2)} sequence 2`))
  assert.match(r.err, /owner bootstrap/)
  assert.equal(checkSignedPolicyDocument(r.envelope, { root: { key_id: 'test-owner-root-10', public_key: b.spki }, previous: { revision: policyRevision(b1), sequence: 1 }, now: NOW }).ok, true)
})
test('sign-policy: the owner must TYPE the exact phrase; a wrong phrase, "y", an empty line, end-of-input and a timeout sign nothing', async () => {
  const root = newRoot(); const bundle = makeBundle({ root }); const phrase = phraseFor(bundle, 1)
  const key = put('key.pem', root.pem); const bf = putJson('bundle.json', bundle)
  for (const lines of [['y'], [''], [], [phrase.replace('SEQUENCE 1', 'SEQUENCE 2')], [phrase.toLowerCase()], [` ${phrase}`], [`${phrase} `], ['SIGN POLICY'], ['yes', phrase]]) {
    const out = fresh('signed.json'); const r = await cli(signArgs({ bundle: bf, key, out }), lines)
    assert.equal(r.code, 5, JSON.stringify(lines)); assert.match(r.err, /REFUSED POLICY_CLI\.NOT_CONFIRMED/); assert.equal(existsSync(out), false); assert.equal(r.out, '')
  }
  const out = fresh('signed.json'); const slow = await cli([...signArgs({ bundle: bf, key, out }), '--timeout-ms', '50'], [], { open: true })
  assert.equal(slow.code, 5); assert.equal(existsSync(out), false)
  const ok = await cli(signArgs({ bundle: bf, key, out }), [`${phrase}\r`.replace('\r', '')]); assert.equal(ok.code, 0) // control: the exact phrase signs
})
test('sign-policy: a key that is not the bundle owner root, or a wrong --key-id, is refused BEFORE any confirmation is asked', async () => {
  const root = newRoot(); const other = newRoot(); const bundle = makeBundle({ root }); const bf = putJson('bundle.json', bundle); const phrase = phraseFor(bundle, 1)
  for (const [pem, keyId, code] of [[other.pem, ROOT_ID, 'ROOT_KEY_MISMATCH'], [root.pem, 'test-owner-root-8', 'ROOT_KEY_MISMATCH'], [other.pem, 'test-owner-root-8', 'ROOT_KEY_MISMATCH']]) {
    const out = fresh('signed.json'); const r = await cli(signArgs({ bundle: bf, key: put('k.pem', pem), keyId, out }), [phrase])
    assert.equal(r.code, 6); assert.match(r.err, new RegExp(`REFUSED POLICY_CLI\\.${code}`)); assert.ok(!r.err.includes('To sign, type exactly'), 'no prompt was printed'); assert.ok(!r.err.includes('SIGNED BYTES')); assert.equal(existsSync(out), false)
  }
  const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' })
  const out = fresh('signed.json'); const r = await cli(signArgs({ bundle: bf, key: put('rsa.pem', rsa), out }), [phrase]); assert.equal(r.code, 6); assert.match(r.err, /KEY_UNREADABLE/); assert.equal(existsSync(out), false)
  const junk = await cli(signArgs({ bundle: bf, key: put('junk.pem', 'not a key'), out }), [phrase]); assert.equal(junk.code, 6)
  const missing = await cli(signArgs({ bundle: bf, key: path.join(tmp, 'does-not-exist.pem'), out }), [phrase]); assert.equal(missing.code, 6)
})
test('sign-policy: the chain must continue the parent exactly', async () => {
  const root = newRoot(); const b1 = makeBundle({ root }); const first = await signOk({ root, bundle: b1 }); const key = put('key.pem', root.pem)
  const attempt = async (bundle, sequence, parent, expectCode, expectExit) => {
    const out = fresh('signed.json'); const r = await cli(signArgs({ bundle: putJson('bundle.json', bundle), key, sequence, parent, out }), [phraseFor(bundle, sequence)])
    assert.equal(r.code, expectExit, r.err); assert.match(r.err, new RegExp(`REFUSED POLICY_CLI\\.${expectCode}`)); assert.equal(existsSync(out), false); assert.ok(!r.err.includes('To sign, type exactly'))
  }
  const good = makeBundle({ root, parentRevision: policyRevision(b1) })
  await attempt(makeBundle({ root, parentRevision: 'a'.repeat(64) }), 2, first.file, 'CHAIN_BREAK', 4) // wrong parent revision
  await attempt(makeBundle({ root, parentRevision: null }), 2, first.file, 'CHAIN_BREAK', 4) // parent given but the bundle claims none
  await attempt(good, 3, first.file, 'CHAIN_BREAK', 4) // skipped sequence
  await attempt(good, 1, first.file, 'CHAIN_BREAK', 4) // same sequence again
  await attempt(good, 2, null, 'PARENT_REQUIRED', 4) // sequence 2 without a parent
  await attempt(b1, 2, null, 'PARENT_REQUIRED', 4) // a first policy at sequence 2
  await attempt(good, 1, null, 'PARENT_REQUIRED', 4) // a bundle with a parent revision and no parent file
  // a tampered or foreign parent is not a parent
  const tampered = JSON.parse(readFileSync(first.file, 'utf8')); tampered.statement.sequence = 5
  await attempt(good, 6, putJson('tampered.json', tampered), 'PARENT_INVALID', 3)
  await attempt(good, 2, put('garbage.json', '{"a":1,"a":2}'), 'PARENT_INVALID', 3)
  await attempt(good, 2, path.join(tmp, 'no-such-parent.json'), 'PARENT_INVALID', 3)
  // control
  const r = await cli(signArgs({ bundle: putJson('bundle.json', good), key, sequence: 2, parent: first.file, out: fresh('signed.json') }), [phraseFor(good, 2)]); assert.equal(r.code, 0, r.err)
})
test('sign-policy: a first policy is the reviewed contract plus only the owner fields; any other difference is refused before the key is read, also one the loader accepts', async () => {
  const root = newRoot(); const attempt = async (edit) => {
    const bundle = makeBundle({ root, edit }); assert.equal(loadPolicy(bundle, policyRevision(bundle)).ok, true, 'the loader alone accepts it'); const out = fresh('first.json')
    const r = await cli(signArgs({ bundle: putJson('bundle.json', bundle), key: fresh('no-such-key.pem'), out }), [phraseFor(bundle, 1)]); assert.equal(existsSync(out), false); return r
  }
  const merge = (f) => (c) => f(c.actions.merge_pull_request)
  for (const [field, edit] of [
    ['actions', merge((a) => { a.checks = a.checks.filter((x) => x !== 'migrations') })], ['actions', merge((a) => { a.required_evidence = a.required_evidence.slice(1) })], ['actions', merge((a) => { a.identities = [...a.identities, 'implementer'] })],
    ['actions', (c) => { delete c.actions.merge_pull_request }], ['limits', (c) => { c.limits.max_changed_paths += 1 }], ['limits', (c) => { c.limits.max_changed_paths -= 1 }], ['protected_paths', (c) => { c.protected_paths = c.protected_paths.slice(1) }], ['added_field', (c) => { c.added_field = true }],
  ]) { const r = await attempt(edit); assert.equal(r.code, 3, r.err); assert.match(r.err, /REFUSED POLICY_CLI\.CONTRACT_NOT_REVIEWED/); assert.ok(r.err.includes(`differs in: ${field}`), r.err); assert.ok(!r.err.includes('To sign, type exactly')) }
  for (const edit of [null, (c) => { delete c.live_authority }]) assert.match((await attempt(edit)).err, /REFUSED POLICY_CLI\.KEY_UNREADABLE/, 'the reviewed contract with the owner fields goes on to the key')
})

test('sign-policy: a parent under another owner root never hides a change; the new policy must be the reviewed contract again', async () => {
  const root = newRoot(); const other = newRoot(); const weak = (c) => { c.actions.merge_pull_request.checks = c.actions.merge_pull_request.checks.filter((x) => x !== 'migrations') }
  const parentOf = (by, edit) => { // signed by hand: the tool itself would refuse this first policy
    const bundle = makeBundle({ root: by, edit }); const statement = { revision: policyRevision(bundle), parent_revision: null, sequence: 1, issued_at: NOW - DAY, expires_at: NOW + DAY }
    return { revision: statement.revision, file: putJson('parent.json', { schema: SIGNED_POLICY_SCHEMA, version: SIGNED_POLICY_VERSION, bundle, statement, signature: signStatement(statement, by, ROOT_ID) }) }
  }
  const next = async (parent, edit) => { const bundle = makeBundle({ root, parentRevision: parent.revision, edit }); const out = fresh('next.json'); const r = await cli(signArgs({ bundle: putJson('bundle.json', bundle), key: put('key.pem', root.pem), sequence: 2, parent: parent.file, out }), [phraseFor(bundle, 2)]); assert.equal(existsSync(out), r.code === 0); return r }
  const hidden = await next(parentOf(other, weak), weak); assert.equal(hidden.code, 3, hidden.err); assert.match(hidden.err, /REFUSED POLICY_CLI\.CONTRACT_NOT_REVIEWED/); assert.ok(!hidden.err.includes('To sign, type exactly'))
  const sha = createHash('sha256').update(readFileSync(CONTRACT_PATH)).digest('hex'); const clean = await next(parentOf(other, weak), null); assert.equal(clean.code, 0, clean.err); assert.match(clean.err, /ROOT CHANGE/); assert.ok(clean.err.includes(`REVIEWED CONTRACT SHA256 ${sha}`))
  const own = await next(parentOf(root, null), weak); assert.equal(own.code, 0, own.err); assert.match(own.err, /weakening: YES/); assert.ok(!own.err.includes('REVIEWED CONTRACT'), 'under the same root the parent shows the change')
})

test('sign-policy: a bundle the loader would refuse, or that the strict reader refuses, is never signed', async () => {
  const root = newRoot(); const bundle = makeBundle({ root }); const key = put('key.pem', root.pem)
  const attempt = async (file, expect) => { const out = fresh('signed.json'); const r = await cli(signArgs({ bundle: file, key, out }), [phraseFor(bundle, 1)]); assert.equal(r.code, 3, r.err); assert.match(r.err, /REFUSED POLICY_CLI\.BUNDLE_INVALID/); if (expect) assert.ok(r.err.includes(expect), r.err); assert.equal(existsSync(out), false); assert.ok(!r.err.includes('To sign, type exactly')) }
  const text = JSON.stringify(bundle, null, 2)
  await attempt(put('dup.json', text.replace('"parent_revision": null', '"parent_revision": null,\n  "parent_revision": null')), 'JSON.DUPLICATE_KEY')
  await attempt(put('dup-deep.json', text.replace('"contract": {', '"contract": {\n    "schema": "x",')), 'JSON.DUPLICATE_KEY')
  await attempt(put('proto.json', text.replace('"parent_revision": null', '"parent_revision": null, "__proto__": {}')), 'JSON.PROTO_KEY')
  await attempt(put('bom.json', `\ufeff${text}`), 'JSON.BOM')
  await attempt(put('trail.json', `${text} x`), 'JSON.TRAILING_DATA')
  await attempt(put('extra.json', JSON.stringify({ ...bundle, extra: 1 })), 'exactly')
  await attempt(put('array.json', '[]'), 'exactly')
  await attempt(putJson('bad-contract.json', makeBundle({ root, edit: (c) => { delete c.limits } })), 'POLICY.INVALID')
  await attempt(putJson('bad-key.json', makeBundle({ root, edit: (c) => { c.owner_root_of_trust.public_key = 'AAAA' } })), 'POLICY.INVALID')
  await attempt(putJson('no-root.json', makeBundle({ root, edit: (c) => { delete c.owner_root_of_trust } })), '')
  const missing = await cli(signArgs({ bundle: path.join(tmp, 'nope.json'), key, out: fresh('signed.json') }), []); assert.equal(missing.code, 3); assert.match(missing.err, /BUNDLE_UNREADABLE/)
  const big = put('big.json', `{"x":"${'a'.repeat(8 * 1024 * 1024)}"}`); const bigR = await cli(signArgs({ bundle: big, key, out: fresh('signed.json') }), []); assert.equal(bigR.code, 3); assert.ok(bigR.err.includes('JSON.TOO_LARGE'))
})
test('sign-policy: arguments are strict, --expires-in-days is 1..30 and an existing --out is never overwritten', async () => {
  const root = newRoot(); const bundle = makeBundle({ root }); const phrase = phraseFor(bundle, 1); const key = put('key.pem', root.pem); const bf = putJson('bundle.json', bundle)
  const base = (o = {}) => signArgs({ bundle: bf, key, out: fresh('signed.json'), ...o })
  for (const days of ['31', '0', '1.5', 'abc', '-1', '', '100', '030']) { const a = base(); a[a.indexOf('--expires-in-days') + 1] = days; const r = await cli(a, [phrase]); assert.equal(r.code, 2, `days=${days}`); assert.match(r.err, /REFUSED POLICY_CLI\.USAGE/) }
  for (const days of ['1', '30']) { const r = await cli(base({ days }), [phrase]); assert.equal(r.code, 0, `days=${days} ${r.err}`) }
  for (const [name, a] of [['unknown option', [...base(), '--force', 'yes']], ['duplicate option', [...base(), '--out', fresh('x.json')]], ['missing --key', base().filter((_, i, all) => all[i] !== '--key' && all[i - 1] !== '--key')], ['no subcommand', []], ['bad subcommand', ['sign', ...base().slice(1)]], ['positional', [...base(), 'extra']],
    ['bad sequence', base({ sequence: 0 })], ['bad --now', [...base(), '--now', 'abc']], ['option without value', [...base().slice(0, -1)]]]) { const r = await cli(a, [phrase]); assert.equal(r.code, 2, name); assert.match(r.err, /REFUSED POLICY_CLI\.USAGE/) }
  const out = put('existing.json', 'KEEP'); const r = await cli(signArgs({ bundle: bf, key, out }), [phrase])
  assert.equal(r.code, 7); assert.match(r.err, /REFUSED POLICY_CLI\.OUTPUT_NOT_WRITTEN/); assert.equal(readFileSync(out, 'utf8'), 'KEEP'); assert.ok(!r.err.includes('To sign, type exactly'))
  const noDir = await cli(signArgs({ bundle: bf, key, out: path.join(tmp, 'no-such-dir', 'x.json') }), [phrase]); assert.equal(noDir.code, 7)
})
test('sign-policy: an encrypted PKCS#8 key reads its passphrase as the FIRST stdin line, before anything is shown', async () => {
  const root = newRoot(); const bundle = makeBundle({ root }); const phrase = phraseFor(bundle, 1); const bf = putJson('bundle.json', bundle)
  const enc = put('enc.pem', root.privateKey.export({ type: 'pkcs8', format: 'pem', cipher: 'aes-256-cbc', passphrase: 'correct horse battery' })); assert.match(readFileSync(enc, 'utf8'), /BEGIN ENCRYPTED PRIVATE KEY/)
  const out = fresh('signed.json'); const r = await cli(signArgs({ bundle: bf, key: enc, out }), ['correct horse battery', phrase]); assert.equal(r.code, 0, r.err); assert.equal(existsSync(out), true)
  assert.ok(!r.err.includes('correct horse battery'), 'the passphrase is never printed')
  const bad = fresh('signed.json'); const w = await cli(signArgs({ bundle: bf, key: enc, out: bad }), ['wrong passphrase', phrase]); assert.equal(w.code, 6); assert.match(w.err, /KEY_UNREADABLE/); assert.ok(!w.err.includes('To sign, type exactly')); assert.equal(existsSync(bad), false)
  const none = await cli(signArgs({ bundle: bf, key: enc, out: bad }), []); assert.equal(none.code, 6); assert.equal(existsSync(bad), false)
  const empty = await cli(signArgs({ bundle: bf, key: enc, out: bad }), ['', phrase]); assert.equal(empty.code, 6)
  // the phrase line is NOT taken as the passphrase of an unencrypted key, and a passphrase line is not a confirmation
  const plain = fresh('signed.json'); const p = await cli(signArgs({ bundle: bf, key: put('plain.pem', root.pem), out: plain }), ['some passphrase', phrase]); assert.equal(p.code, 5); assert.equal(existsSync(plain), false)
})
test('sign-policy: the output is exactly what a consumer loads (round trip through the strict reader) and refuses stale parents', async () => {
  const root = newRoot(); const b1 = makeBundle({ root }); const first = await signOk({ root, bundle: b1 }); const text = readFileSync(first.file, 'utf8')
  assert.equal(parseStrictJson(text).ok, true); assert.ok(text.endsWith('\n'))
  const b2 = makeBundle({ root, parentRevision: policyRevision(b1) }); const second = await signOk({ root, bundle: b2, sequence: 2, parent: first.file })
  const tr = testTrustRoot({ key_id: ROOT_ID, public_key: root.spki })
  assert.equal(loadSignedPolicy(first.envelope, { trustRoot: tr, previous: { revision: policyRevision(b2), sequence: 2 }, now: NOW + 1000 }).problems[0], 'POLICY.SIGNED_ROLLBACK')
  assert.equal(loadSignedPolicy(second.envelope, { trustRoot: tr, previous: { revision: policyRevision(b1), sequence: 1 }, now: NOW + 1000 }).ok, true)
})

// ------------------------------------------------------------------------------------------------ root-keygen
test('root-keygen: writes the private key and the canonical owner-root descriptor outside any repository and prints the root JSON and fingerprint', async () => {
  const dir = fresh('keys'); mkdirSync(dir)
  const r = await cli(['root-keygen', '--key-id', 'owner-root-1', '--out-dir', dir]); assert.equal(r.code, 0, r.err)
  const pub = readFileSync(path.join(dir, 'owner-root-1.owner-root.json'), 'utf8'); const parsed = parseTrustRootText(pub)
  assert.equal(parsed.ok, true, JSON.stringify(parsed)); assert.equal(parsed.key_id, 'owner-root-1')
  const printed = JSON.parse(r.out); assert.deepEqual(printed, { key_id: 'owner-root-1', alg: 'ed25519', public_key: parsed.public_key })
  const fp = trustRootFingerprint(parsed.public_key); assert.match(r.err, new RegExp(`ROOT FINGERPRINT ${fp}`))
  assert.match(r.err, /create %ProgramFiles%\\PatelRep\\dh3-trust as administrator/); assert.match(r.err, /copy owner-root-1\.owner-root\.json there as owner-root\.json/)
  assert.match(r.err, /icacls "%ProgramFiles%\\PatelRep\\dh3-trust\\owner-root\.json" \/setowner \*S-1-5-32-544 \/L/); assert.match(r.err, /node ops\/custody\/issuer-keygen\.mjs installed-root/); assert.ok(r.err.includes(`equals ${fp}`))
  assert.match(r.err, /NOT encrypted/)
  const pem = readFileSync(path.join(dir, 'owner-root-1.root-private.pem'), 'utf8'); assert.match(pem, /BEGIN PRIVATE KEY/)
  assert.equal(createPublicKey(createPrivateKey(pem)).export({ type: 'spki', format: 'der' }).toString('base64'), parsed.public_key)
  assert.ok(!r.out.includes('PRIVATE KEY') && !r.err.includes('PRIVATE KEY') && !r.err.includes(pem.split('\n')[1]), 'no private material is printed')
  // never overwrites
  const again = await cli(['root-keygen', '--key-id', 'owner-root-1', '--out-dir', dir]); assert.equal(again.code, 7); assert.equal(readFileSync(path.join(dir, 'owner-root-1.owner-root.json'), 'utf8'), pub)
  // the generated root signs a policy end to end (a production-shaped, non test- id)
  const bundle = makeBundle({ root: { spki: parsed.public_key }, rootKeyId: 'owner-root-1' }); const out = fresh('signed.json')
  const s = await cli(signArgs({ bundle: putJson('bundle.json', bundle), key: path.join(dir, 'owner-root-1.root-private.pem'), keyId: 'owner-root-1', out }), [phraseFor(bundle, 1)]); assert.equal(s.code, 0, s.err)
  assert.equal(checkSignedPolicyDocument(JSON.parse(readFileSync(out, 'utf8')), { root: { key_id: 'owner-root-1', public_key: parsed.public_key }, now: NOW }).ok, true)
})
test('root-keygen: --passphrase reads the passphrase twice from stdin and stores an encrypted PKCS#8 key', async () => {
  const dir = fresh('keys'); mkdirSync(dir)
  const r = await cli(['root-keygen', '--key-id', 'owner-root-2', '--out-dir', dir, '--passphrase'], ['s3cret pass', 's3cret pass']); assert.equal(r.code, 0, r.err)
  const pem = readFileSync(path.join(dir, 'owner-root-2.root-private.pem'), 'utf8'); assert.match(pem, /BEGIN ENCRYPTED PRIVATE KEY/)
  assert.throws(() => createPrivateKey(pem)); assert.equal(createPrivateKey({ key: pem, passphrase: 's3cret pass' }).asymmetricKeyType, 'ed25519'); assert.doesNotMatch(r.err, /NOT encrypted/); assert.ok(!r.err.includes('s3cret pass') && !r.out.includes('s3cret pass'))
  for (const [name, lines] of [['mismatch', ['a', 'b']], ['empty', ['', '']], ['one line', ['only']], ['none', []]]) {
    const d = fresh('keys'); mkdirSync(d); const x = await cli(['root-keygen', '--key-id', 'owner-root-3', '--out-dir', d, '--passphrase'], lines)
    assert.equal(x.code, 6, name); assert.match(x.err, /PASSPHRASE_INVALID/); assert.equal(existsSync(path.join(d, 'owner-root-3.root-private.pem')), false); assert.equal(existsSync(path.join(d, 'owner-root-3.owner-root.json')), false)
  }
})
test('root-keygen: refuses an out dir inside a git repository, a test- or malformed key id, and a relative or missing directory', async () => {
  for (const kind of ['dir', 'file']) {
    const repo = fakeRepo(kind)
    for (const d of [repo, path.join(repo, 'sub'), path.join(repo, 'sub', 'deeper')]) { const x = await cli(['root-keygen', '--key-id', 'owner-root-1', '--out-dir', d]); assert.equal(x.code, 3, `${kind} ${d}`); assert.match(x.err, /REFUSED POLICY_CLI\.OUT_DIR_IN_REPOSITORY/); assert.equal(existsSync(path.join(d, 'owner-root-1.root-private.pem')), false); assert.equal(existsSync(path.join(d, 'owner-root-1.owner-root.json')), false) }
  }
  const outside = fresh('not-a-repo'); mkdirSync(outside); assert.equal((await cli(['root-keygen', '--key-id', 'owner-root-1', '--out-dir', outside])).code, 0, 'control: a directory outside any repository works')
  const ok = fresh('keys'); mkdirSync(ok)
  for (const id of ['con', 'com1.root', 'nul', 'lpt9', 'aux.x', 'prn', 'test-owner', 'test-owner-root-1', 'Owner', 'ab', '1abc', 'a'.repeat(65), 'a/b', '../x', 'a b']) { const x = await cli(['root-keygen', '--key-id', id, '--out-dir', ok]); assert.equal(x.code, 2, id); assert.match(x.err, /KEY_ID_INVALID/) }
  for (const d of ['relative/dir', path.join(tmp, 'does-not-exist'), put('a-file', 'x')]) { const x = await cli(['root-keygen', '--key-id', 'owner-root-1', '--out-dir', d]); assert.equal(x.code, 2, d); assert.match(x.err, /OUT_DIR_INVALID/) }
  const unk = await cli(['root-keygen', '--key-id', 'owner-root-1', '--out-dir', ok, '--bogus']); assert.equal(unk.code, 2)
  const dup = await cli(['root-keygen', '--key-id', 'owner-root-1', '--key-id', 'owner-root-2', '--out-dir', ok]); assert.equal(dup.code, 2)
  const noDir = await cli(['root-keygen', '--key-id', 'owner-root-1']); assert.equal(noDir.code, 2)
  assert.deepEqual(readdirSafe(ok), [], 'nothing was written by any refusal')
})
// ------------------------------------------------------------------------------------------------ decision-keygen
const DPASS = 'five random words go here'
const decisionArgs = (dir, o = {}) => { const a = { id: 'owner-decision-1', nb: '2026-12-20T00:00:00Z', na: '2027-12-20T00:00:00Z', ...o }; return ['decision-keygen', '--key-id', a.id, '--out-dir', dir, '--not-before', a.nb, '--not-after', a.na] }
test('decision-keygen: writes one encrypted key file and prints a trusted_keys entry for the owner that a signed policy accepts', async () => {
  const dir = fresh('decision'); mkdirSync(dir)
  const r = await cli(decisionArgs(dir), [DPASS, DPASS]); assert.equal(r.code, 0, r.err); assert.deepEqual(readdirSync(dir), ['owner-decision-1.pem'], 'only the key file, under the name the signing client loads')
  const pem = readFileSync(path.join(dir, 'owner-decision-1.pem'), 'utf8'); assert.match(pem, /^-----BEGIN ENCRYPTED PRIVATE KEY-----/); assert.throws(() => createPrivateKey(pem))
  const entry = JSON.parse(r.out); const e = entry['owner-decision-1']; assert.deepEqual(Object.keys(entry), ['owner-decision-1'])
  assert.deepEqual(e, { identity: 'owner', alg: 'ed25519', public_key: createPublicKey(createPrivateKey({ key: pem, passphrase: DPASS })).export({ type: 'spki', format: 'der' }).toString('base64'), not_before: '2026-12-20T00:00:00Z', not_after: '2027-12-20T00:00:00Z' })
  assert.deepEqual(validateTrustedKeys({ ...KEYS.trusted_keys, ...entry }, loadContractFile()), []); assert.ok(r.err.includes(`KEY FINGERPRINT ${createHash('sha256').update(Buffer.from(e.public_key, 'base64')).digest('hex')}`))
  for (const secret of [DPASS, 'PRIVATE KEY', pem.split('\n')[1]]) assert.ok(!r.out.includes(secret) && !r.err.includes(secret), 'no private material and no passphrase is printed')
  // the owner's root signs a policy that carries the entry; the same key as root AND decision key is refused by the loader
  const root = newRoot(); const bundle = makeBundle({ root }); bundle.trusted_keys = { ...bundle.trusted_keys, ...entry }; const signed = await signOk({ root, bundle }); assert.match(signed.err, /owner-decision-1 \| owner \| 2026-12-20T00:00:00Z/)
  const both = makeBundle({ root: { ...root, spki: e.public_key } }); both.trusted_keys = { ...both.trusted_keys, ...entry }; assert.equal(loadPolicy(both, policyRevision(both)).ok, false, 'one key never holds both roles')
  const again = await cli(decisionArgs(dir), [DPASS, DPASS]); assert.equal(again.code, 7); assert.equal(readFileSync(path.join(dir, 'owner-decision-1.pem'), 'utf8'), pem, 'never overwritten')
})
test('decision-keygen: a short, missing or mismatched passphrase, a bad window, id or directory and any other option are refused and nothing is written', async () => {
  const dir = fresh('decision'); mkdirSync(dir)
  for (const [name, lines, code] of [['15 characters', ['a'.repeat(15), 'a'.repeat(15)], 'PASSPHRASE_TOO_SHORT'], ['mismatch', [DPASS, `${DPASS}x`], 'PASSPHRASE_INVALID'], ['one line', [DPASS], 'PASSPHRASE_INVALID'], ['empty', ['', ''], 'PASSPHRASE_INVALID'], ['none', [], 'PASSPHRASE_INVALID']]) {
    const x = await cli(decisionArgs(dir), lines); assert.equal(x.code, 6, name); assert.match(x.err, new RegExp(`REFUSED POLICY_CLI\\.${code}`), name); assert.equal(x.out, '', name)
  }
  for (const [name, o] of [['reversed', { nb: '2027-12-20T00:00:00Z', na: '2026-12-20T00:00:00Z' }], ['empty window', { na: '2026-12-20T00:00:00Z' }], ['not a date', { na: 'next year' }], ['no such day', { na: '2027-02-31T00:00:00Z' }]]) { const x = await cli(decisionArgs(dir, o), [DPASS, DPASS]); assert.equal(x.code, 2, name); assert.match(x.err, /VALIDITY_INVALID/, name) }
  for (const id of ['test-owner-1', 'nul', '../x']) assert.match((await cli(decisionArgs(dir, { id }), [DPASS, DPASS])).err, /KEY_ID_INVALID/, id)
  assert.match((await cli(decisionArgs(path.join(fakeRepo('dir'), 'sub')), [DPASS, DPASS])).err, /OUT_DIR_IN_REPOSITORY/); assert.match((await cli(decisionArgs('relative'), [DPASS, DPASS])).err, /OUT_DIR_INVALID/)
  for (const extra of [['--unencrypted'], ['--passphrase'], ['--passphrase', DPASS], ['--identity', 'merger']]) assert.match((await cli([...decisionArgs(dir), ...extra], [DPASS, DPASS])).err, /REFUSED POLICY_CLI\.USAGE/, extra[0])
  assert.match((await cli(decisionArgs(dir).slice(0, -2), [DPASS, DPASS])).err, /REFUSED POLICY_CLI\.USAGE/); assert.deepEqual(readdirSync(dir), [], 'nothing was written by any refusal')
})
function readdirSafe(d) { return existsSync(d) ? readdirSync(d) : [] }

// ------------------------------------------------------------------------------------------------ issuer-keygen
async function issuer(argv) { const out = []; const err = []; const code = await issuerRun({ argv, stdout: { write: (s) => out.push(String(s)) }, stderr: { write: (s) => err.push(String(s)) } }); return { code, out: out.join(''), err: err.join('') } }
const issuerArgs = (o = {}) => { const a = { identity: 'orchestrator', keyId: 'issuer-orch-1', dir: path.join(tmp, 'issuer-keys'), nb: '2026-12-20T00:00:00Z', na: '2027-06-20T00:00:00Z', ...o }; return ['generate', '--identity', a.identity, '--key-id', a.keyId, '--key-dir', a.dir, '--not-before', a.nb, '--not-after', a.na] }
test('issuer-keygen: refuses a test- key id, a key directory inside the repository, and a directory that was not prepared; it never creates the directory', async () => {
  const dir = path.join(tmp, 'issuer-keys')
  const t = await issuer(issuerArgs({ keyId: 'test-orch-1' })); assert.equal(t.code, 3); assert.match(t.err, /REFUSED ISSUER_KEYGEN\.KEY\.BAD_KEY_ID_OR_TEST_PREFIX/); assert.equal(existsSync(dir), false)
  for (const kind of ['dir', 'file']) {
    const repo = fakeRepo(kind)
    for (const d of [repo, path.join(repo, 'keys-must-not-exist'), path.join(repo, 'sub', 'deeper', 'keys')]) { const r = await issuer(issuerArgs({ dir: d })); assert.equal(r.code, 3, `${kind} ${d}`); assert.match(r.err, /REFUSED ISSUER_KEYGEN\.KEY_DIR_IN_REPOSITORY/); assert.equal(r.out, ''); assert.equal(existsSync(path.join(repo, 'keys-must-not-exist')), false); assert.equal(existsSync(path.join(repo, 'sub', 'deeper', 'keys')), false) }
  }
  const missing = await issuer(issuerArgs()); assert.equal(missing.code, 3)
  assert.match(missing.err, process.platform === 'win32' ? /REFUSED ISSUER_KEYGEN\.KEY\.DIRECTORY_NOT_PREPARED/ : /REFUSED ISSUER_KEYGEN\.KEY\.REAL_KEY_REQUIRES_WINDOWS/); assert.equal(missing.out, ''); assert.equal(existsSync(dir), false, 'the directory is never created')
  const id = await issuer(issuerArgs({ identity: 'implementer' })); assert.match(id.err, /KEY\.IDENTITY_NOT_AN_ISSUER/)
  const win = await issuer(issuerArgs({ nb: '2026-12-20T00:00:00Z', na: '2026-12-01T00:00:00Z' })); assert.match(win.err, /KEY\.BAD_VALIDITY_WINDOW/)
})
test('issuer-keygen: arguments are strict', async () => {
  for (const [name, a] of [['none', []], ['old form without a subcommand', issuerArgs().slice(1)], ['unknown subcommand', ['sign', ...issuerArgs().slice(1)]], ['missing --not-after', issuerArgs().slice(0, -2)], ['unknown', [...issuerArgs(), '--test', 'true']], ['duplicate', [...issuerArgs(), '--key-id', 'issuer-orch-2']], ['relative dir', issuerArgs({ dir: 'keys' })], ['bad date', issuerArgs({ nb: 'yesterday' })], ['bad date 2', issuerArgs({ na: '2027-02-31T00:00:00Z' })], ['no value', ['--identity']]]) {
    const r = await issuer(a); assert.equal(r.code, 2, name); assert.match(r.err, /REFUSED ISSUER_KEYGEN\.USAGE/); assert.equal(r.out, '')
  }
})

// ------------------------------------------------------------------------------------------------ issuer-keygen: ceremony subcommands
const ISSUER_TOOL = path.resolve(V3, 'ops/custody/issuer-keygen.mjs')
const KDIR = 'C:\\dh3-keys\\orch'
const planArgs = (o = {}) => { const a = { phase: 'prepare', dir: KDIR, keyId: 'issuer-orch-1', issuer: 'dh3-iss-orch', controller: 'dh3-controller', ...o }; return ['plan', '--phase', a.phase, '--key-dir', a.dir, '--key-id', a.keyId, '--issuer-account', a.issuer, '--controller-account', a.controller] }
test('issuer-keygen plan: prints the prepare steps in order, one copy-pasteable line each, with /L on every icacls line and the check command at the verify position', async () => {
  const r = await issuer(planArgs()); assert.equal(r.code, 0, r.err)
  assert.deepEqual(r.out.trimEnd().split('\n'), [
    `1. node "${ISSUER_TOOL}" check-prepare --key-dir "${KDIR}"`,
    `2. icacls "${KDIR}" /setowner *S-1-5-32-544 /L`,
    `3. icacls "${KDIR}" /inheritance:r /L`,
    `4. icacls "${KDIR}" /grant:r *S-1-5-18:(OI)(CI)F *S-1-5-32-544:(OI)(CI)F dh3-iss-orch:(OI)(CI)M /L`,
    `5. icacls "${KDIR}" /deny dh3-controller:(OI)(CI)(R,W,X) /L`])
  assert.match(r.err, /Nothing here has been run/)
})
test('issuer-keygen plan: prints the seal steps in order, the seal check between the ownership and the reset steps', async () => {
  const r = await issuer(planArgs({ phase: 'seal' })); assert.equal(r.code, 0, r.err)
  const key = `${KDIR}\\issuer-orch-1.pem`
  assert.deepEqual(r.out.trimEnd().split('\n'), [
    `1. icacls "${KDIR}" /grant:r dh3-iss-orch:(OI)(CI)R /L`,
    `2. icacls "${KDIR}" /setowner *S-1-5-32-544 /L`,
    `3. icacls "${key}" /setowner *S-1-5-32-544 /L`,
    `4. node "${ISSUER_TOOL}" check-seal --key-dir "${KDIR}" --key-id issuer-orch-1`,
    `5. icacls "${key}" /reset /L`,
    `6. icacls "${KDIR}" /deny dh3-controller:(OI)(CI)(R,W,X) /L`])
  for (const l of r.out.trimEnd().split('\n').filter((x) => x.includes('icacls'))) assert.ok(l.endsWith(' /L'), l)
  assert.ok(!/\/T|\*\s*"|\\\*/.test(r.out), 'no recursion switch and no wildcard')
})
test('issuer-keygen plan: refuses a bad directory, a missing or device key id, equal accounts, a bad phase or account, and prints nothing on stdout', async () => {
  for (const [name, a, code] of [['percent in dir', planArgs({ dir: 'C:\\keys%PATH%' }), 'ACL.BAD_DIRECTORY'], ['dotdot', planArgs({ dir: 'C:\\keys\\..\\x' }), 'ACL.BAD_DIRECTORY'], ['unc', planArgs({ dir: '\\\\host\\share\\k' }), 'ACL.BAD_DIRECTORY'], ['quote', planArgs({ dir: 'C:\\k"x' }), 'ACL.BAD_DIRECTORY'],
    ['device key id', planArgs({ keyId: 'con' }), 'ACL.BAD_KEY_ID'], ['device key id with extension', planArgs({ keyId: 'com1.x' }), 'ACL.BAD_KEY_ID'], ['same accounts', planArgs({ controller: 'DH3-ISS-ORCH' }), 'ACL.ISSUER_AND_CONTROLLER_MUST_DIFFER'],
    ['bad phase', planArgs({ phase: 'both' }), 'ACL.PHASE_REQUIRED'], ['bad account', planArgs({ issuer: 'a b' }), 'ACL.BAD_ACCOUNT']]) {
    const r = await issuer(a); assert.equal(r.code, 3, name); assert.match(r.err, new RegExp(`REFUSED ISSUER_KEYGEN\\.${code.replace('.', '\\.')}`), name); assert.equal(r.out, '', name)
  }
  const noId = planArgs(); noId.splice(noId.indexOf('--key-id'), 2)
  for (const [name, a] of [['missing key id', noId], ['unknown option', [...planArgs(), '--force', 'x']], ['duplicate', [...planArgs(), '--phase', 'seal']], ['no value', planArgs().slice(0, -1)]]) { const r = await issuer(a); assert.equal(r.code, 2, name); assert.match(r.err, /REFUSED ISSUER_KEYGEN\.USAGE/); assert.equal(r.out, '') }
})
test('issuer-keygen check-prepare: OK on an empty plain directory, STOP on a non-empty one, a missing one or a junction', async () => {
  const empty = fresh('prep'); mkdirSync(empty)
  const ok = await issuer(['check-prepare', '--key-dir', empty]); assert.equal(ok.code, 0, ok.err); assert.equal(ok.out, 'OK\n')
  const full = fresh('prep'); mkdirSync(full); writeFileSync(path.join(full, 'x'), '1')
  const no = await issuer(['check-prepare', '--key-dir', full]); assert.equal(no.code, 3); assert.equal(no.out, ''); assert.match(no.err, /PROBLEM KEY\.DIRECTORY_NOT_EMPTY/); assert.match(no.err, /STOP:/)
  const gone = await issuer(['check-prepare', '--key-dir', fresh('nope')]); assert.equal(gone.code, 3); assert.match(gone.err, /PROBLEM KEY\.DIRECTORY_NOT_PREPARED/); assert.match(gone.err, /STOP:/)
  const target = fresh('target'); mkdirSync(target); const link = fresh('link'); symlinkSync(target, link, process.platform === 'win32' ? 'junction' : 'dir')
  const j = await issuer(['check-prepare', '--key-dir', link]); assert.equal(j.code, 3); assert.match(j.err, /STOP:/); assert.match(j.err, /PROBLEM KEY\.DIRECTORY_/)
  for (const a of [['check-prepare'], ['check-prepare', '--key-dir', 'relative'], ['check-prepare', '--key-dir', empty, '--key-id', 'x'], ['check-prepare', '--key-dir']]) assert.equal((await issuer(a)).code, 2)
})
test('issuer-keygen check-seal: OK with exactly <id>.pem; STOP on an extra entry, a planted junction, a hard-linked key, a missing key or a bad id', async () => {
  const mk = () => { const d = fresh('seal'); mkdirSync(d); writeFileSync(path.join(d, 'issuer-orch-1.pem'), 'KEY'); return d }
  const seal = (d, id = 'issuer-orch-1') => issuer(['check-seal', '--key-dir', d, '--key-id', id])
  const ok = await seal(mk()); assert.equal(ok.code, 0, ok.err); assert.equal(ok.out, 'OK\n')
  const extra = mk(); writeFileSync(path.join(extra, 'other.pem'), 'K2'); const e = await seal(extra); assert.equal(e.code, 3); assert.match(e.err, /PROBLEM KEY\.SEAL_UNEXPECTED_ENTRIES/); assert.match(e.err, /STOP:/); assert.equal(e.out, '')
  const junction = mk(); const elsewhere = fresh('elsewhere'); mkdirSync(elsewhere); symlinkSync(elsewhere, path.join(junction, 'planted'), process.platform === 'win32' ? 'junction' : 'dir')
  const j = await seal(junction); assert.equal(j.code, 3); assert.match(j.err, /KEY\.SEAL_UNEXPECTED_ENTRIES:.*planted/)
  const linked = mk(); linkSync(path.join(linked, 'issuer-orch-1.pem'), fresh('hardlink.pem')); const h = await seal(linked); assert.equal(h.code, 3); assert.match(h.err, /PROBLEM KEY\.SEAL_KEY_HARD_LINKED/); assert.match(h.err, /STOP:/)
  const empty = fresh('seal'); mkdirSync(empty); const m = await seal(empty); assert.equal(m.code, 3); assert.match(m.err, /KEY\.SEAL_UNEXPECTED_ENTRIES/)
  const bad = await seal(mk(), 'con'); assert.equal(bad.code, 3); assert.match(bad.err, /PROBLEM KEY\.BAD_KEY_ID/)
  const nodir = await seal(fresh('missing')); assert.equal(nodir.code, 3); assert.match(nodir.err, /KEY\.DIRECTORY_MISSING/)
  for (const a of [['check-seal', '--key-dir', mk()], ['check-seal', '--key-id', 'issuer-orch-1']]) assert.equal((await issuer(a)).code, 2)
})
test('issuer-keygen installed-root: reports the installed owner root or a fixed refusal code, and takes no argument', async () => {
  const r = await issuer(['installed-root'])
  if (r.code === 0) { assert.match(r.out, /^OK\nkey_id (?!test-)\S+\nfingerprint [0-9a-f]{64}\n$/) } // a real root happens to be installed on this machine
  else { assert.equal(r.code, 3); assert.equal(r.out, ''); assert.match(r.err, process.platform === 'win32' ? /REFUSED ISSUER_KEYGEN\.TRUST_ROOT\.NOT_INSTALLED/ : /REFUSED ISSUER_KEYGEN\.TRUST_ROOT\.UNSUPPORTED_PLATFORM/) }
  for (const a of [['installed-root', '--key-dir', tmp], ['installed-root', 'x'], ['installed-root', '--root', tmp]]) assert.equal((await issuer(a)).code, 2)
})

// ------------------------------------------------------------------------------------------------ static
test('the owner tools do not reference the test trust root, the network, or a child process', () => {
  const files = ['lib/strict-json.mjs', 'ops/owner-signer/policy-cli.mjs', 'ops/custody/issuer-keygen.mjs']
  for (const f of files) {
    const text = readFileSync(path.join(V3, f), 'utf8')
    assert.doesNotMatch(text, /testTrustRoot/, f); assert.doesNotMatch(text, /node:(net|http|https|http2|dgram|tls|dns|child_process|worker_threads)|\bfetch\(|XMLHttpRequest|WebSocket/, f)
    assert.doesNotMatch(text, /process\.env/, f)
  }
})
