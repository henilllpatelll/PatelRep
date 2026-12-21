// Developer Harness V3 (Track 1 PR-2, protected proposal P14; security review H2) — the installed OWNER ROOT OF TRUST (authority/trust-root.mjs) and its consumers. Synthetic roots only; the host's real
// installed root (if any) is only ever READ and only asserted to be branded and never a test- id. Nothing here installs, writes or changes an ACL.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { generateKeyPairSync } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { loadSignedPolicy } from '../authority/contract.mjs'
import { ADMIN_SIDS, DRIVE_PATH, TRUST_ROOT_MAX_BYTES, TRUST_ROOT_SCHEMA, WRITE_MASK, aclProblems, aclRecordProblem, canonicalTrustRootText, collectAcl, installedTrustRootPath, isInstalledTrustRoot, isTestTrustRoot, isTrustRoot, noReparsePoint, parseTrustRootText, readInstalledTrustRoot, testTrustRoot, trustRootFingerprint } from '../authority/trust-root.mjs'
import { keyPair, makeSignedPolicy } from './support/signed-policy.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url)); const V3 = path.join(HERE, '..'); const REPO = path.resolve(V3, '..', '..')
const tmp = () => mkdtempSync(path.join(os.tmpdir(), 'v3y-root-'))
const SPKI = keyPair().spki
const good = (over = {}) => canonicalTrustRootText({ key_id: 'owner-root-2026', public_key: SPKI, ...over })
const codeOf = (text) => { const r = parseTrustRootText(text); return r.ok ? 'OK' : r.code }

test('P14 parseTrustRootText: exactly the canonical descriptor (LF or CRLF) is accepted — a duplicate key, BOM, trailing data, reordering, other whitespace, a missing or extra key, a wrong schema, version or algorithm, a test- key id, an invalid key id and a non-canonical or non-Ed25519 key are each refused with their own code', () => {
  const text = good(); const r = parseTrustRootText(text); assert.equal(r.ok, true); assert.deepEqual({ key_id: r.key_id, public_key: r.public_key }, { key_id: 'owner-root-2026', public_key: SPKI })
  assert.equal(codeOf(text.replace(/\n/g, '\r\n')), 'OK', 'CRLF line ends'); assert.equal(codeOf(text.replace(/\n/g, '\r\n').replace(/\r\n$/, '\n')), 'TRUST_ROOT.NOT_CANONICAL', 'mixed line ends')
  const o = JSON.parse(text)
  assert.equal(codeOf(text.replace('"alg": "ed25519",', '"alg": "ed25519",\n  "key_id": "other-root-9",')), 'TRUST_ROOT.NOT_CANONICAL', 'a duplicate key (the parser keeps the last) never matches the canonical text')
  assert.equal(codeOf(`\uFEFF${text}`), 'TRUST_ROOT.MALFORMED', 'a BOM'); assert.equal(codeOf(`${text}x`), 'TRUST_ROOT.MALFORMED', 'trailing data'); assert.equal(codeOf(`${text}{}`), 'TRUST_ROOT.MALFORMED', 'a second document')
  assert.equal(codeOf(`${text}\n`), 'TRUST_ROOT.NOT_CANONICAL', 'an extra newline'); assert.equal(codeOf(text.trimEnd()), 'TRUST_ROOT.NOT_CANONICAL', 'no final newline'); assert.equal(codeOf(` ${text}`), 'TRUST_ROOT.NOT_CANONICAL', 'leading whitespace')
  const reordered = `${JSON.stringify({ version: 1, schema: o.schema, key_id: o.key_id, alg: o.alg, public_key: o.public_key }, null, 2)}\n`; assert.equal(codeOf(reordered), 'TRUST_ROOT.NOT_CANONICAL', 'reordered keys')
  assert.equal(codeOf(`${JSON.stringify(o)}\n`), 'TRUST_ROOT.NOT_CANONICAL', 'compact'); assert.equal(codeOf(`${JSON.stringify(o, null, '\t')}\n`), 'TRUST_ROOT.NOT_CANONICAL', 'tab indentation'); assert.equal(codeOf(`${JSON.stringify(o, null, 4)}\n`), 'TRUST_ROOT.NOT_CANONICAL', 'four spaces')
  const withExtra = `${JSON.stringify({ ...o, extra: 1 }, null, 2)}\n`; assert.equal(codeOf(withExtra), 'TRUST_ROOT.MALFORMED', 'an extra key'); const { alg: _a, ...missing } = o; assert.equal(codeOf(`${JSON.stringify(missing, null, 2)}\n`), 'TRUST_ROOT.MALFORMED', 'a missing key')
  const enc = (x) => `${JSON.stringify(x, null, 2)}\n`
  assert.equal(codeOf(enc({ ...o, schema: 'other' })), 'TRUST_ROOT.MALFORMED', 'wrong schema'); assert.equal(codeOf(enc({ ...o, version: 2 })), 'TRUST_ROOT.MALFORMED', 'wrong version'); assert.equal(codeOf(enc({ ...o, version: '1' })), 'TRUST_ROOT.MALFORMED', 'version as a string')
  assert.equal(codeOf(enc({ ...o, alg: 'rsa' })), 'TRUST_ROOT.MALFORMED', 'wrong algorithm'); assert.equal(codeOf(enc({ ...o, key_id: 7 })), 'TRUST_ROOT.MALFORMED', 'key id not a string')
  assert.equal(codeOf(good({ key_id: 'test-owner-root-1' })), 'TRUST_ROOT.TEST_KEY_ID', 'a test- key id'); assert.equal(codeOf(good({ key_id: 'test-' })), 'TRUST_ROOT.TEST_KEY_ID')
  for (const bad of ['Owner Root', 'ab', '1root-key', 'root/../x', 'root\\x', 'x'.repeat(65), '']) assert.equal(codeOf(good({ key_id: bad })), 'TRUST_ROOT.KEY_ID_INVALID', JSON.stringify(bad))
  assert.equal(codeOf(good({ public_key: SPKI.replace(/=+$/, '') })), 'TRUST_ROOT.KEY_INVALID', 'an unpadded spelling'); assert.ok(SPKI.endsWith('='), 'a 44-byte Ed25519 SPKI is always spelled with one padding character'); assert.equal(codeOf(good({ public_key: `${SPKI}\n` })), 'TRUST_ROOT.KEY_INVALID', 'whitespace in the key')
  assert.equal(codeOf(good({ public_key: 'AAAA' })), 'TRUST_ROOT.KEY_INVALID', 'not a key'); assert.equal(codeOf(good({ public_key: '' })), 'TRUST_ROOT.KEY_INVALID')
  const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 }).publicKey.export({ type: 'spki', format: 'der' }).toString('base64'); assert.equal(codeOf(good({ public_key: rsa })), 'TRUST_ROOT.KEY_INVALID', 'an RSA key')
  const x25519 = generateKeyPairSync('x25519').publicKey.export({ type: 'spki', format: 'der' }).toString('base64'); assert.equal(codeOf(good({ public_key: x25519 })), 'TRUST_ROOT.KEY_INVALID', 'another curve')
  const der = Buffer.from(SPKI, 'base64'); assert.equal(codeOf(good({ public_key: Buffer.concat([der, Buffer.from([0])]).toString('base64') })), 'TRUST_ROOT.KEY_INVALID', 'trailing bytes after the SPKI')
  assert.equal(codeOf(good({ public_key: 'A'.repeat(600) })), 'TRUST_ROOT.KEY_INVALID'); assert.equal(codeOf('x'.repeat(TRUST_ROOT_MAX_BYTES + 1)), 'TRUST_ROOT.MALFORMED', 'above the size limit'); for (const bad of [null, undefined, 7, {}, [], 'null', '[]', '"x"', '']) assert.equal(codeOf(bad), 'TRUST_ROOT.MALFORMED', String(bad))
  assert.equal(TRUST_ROOT_SCHEMA, 'patelrep.developer-harness-v3.owner-root'); assert.equal(trustRootFingerprint(SPKI), trustRootFingerprint(SPKI)); assert.match(trustRootFingerprint(SPKI), /^[0-9a-f]{64}$/); assert.equal(trustRootFingerprint(SPKI.replace(/=+$/, '')), null, 'an unpadded spelling has no fingerprint')
  assert.equal(trustRootFingerprint('AAAA'), null); assert.equal(trustRootFingerprint(null), null); assert.notEqual(trustRootFingerprint(SPKI), trustRootFingerprint(keyPair().spki))
})

test('P14 aclProblems: a non-administrative owner and a non-administrative write-capable allow entry are refused; inherit-only and deny entries are ignored; a reparse point is flagged; read rights are fine; no items is a refusal', () => {
  const ADMIN = ADMIN_SIDS[0]; const USER = 'S-1-5-21-1000-2000-3000-1001'; const READ = 0x120089; const MODIFY = 0x1301bf
  const item = (over = {}) => ({ path: 'C:\\Program Files\\PatelRep\\dh3-trust\\owner-root.json', owner: ADMIN, reparse: false, aces: [{ sid: ADMIN, allow: true, rights: 0x1f01ff, inherit_only: false }, { sid: USER, allow: true, rights: READ, inherit_only: false }], ...over })
  assert.deepEqual(aclProblems([item()]), [], 'owned by Administrators, everyone else read-only'); for (const sid of ADMIN_SIDS) assert.deepEqual(aclProblems([item({ owner: sid })]), [], `owner ${sid}`)
  assert.match(aclProblems([item({ owner: USER })])[0], /^ACL\.OWNER_NOT_ADMIN:/, 'a non-administrative owner'); assert.match(aclProblems([item({ owner: undefined })])[0], /^ACL\.MALFORMED_RECORD:/, 'no owner: a malformed record, never skipped')
  assert.match(aclProblems([item({ aces: [{ sid: USER, allow: true, rights: MODIFY, inherit_only: false }] })])[0], new RegExp(`^ACL\\.NON_ADMIN_WRITE:${USER}:`), 'a non-administrative MODIFY')
  for (const [name, rights] of [['WriteData', 0x2], ['AppendData', 0x4], ['WriteEA', 0x10], ['DeleteChild', 0x40], ['WriteAttributes', 0x100], ['Delete', 0x10000], ['ChangePermissions', 0x40000], ['TakeOwnership', 0x80000], ['GENERIC_ALL', 0x10000000], ['GENERIC_WRITE', 0x40000000]])
    assert.match(aclProblems([item({ aces: [{ sid: USER, allow: true, rights, inherit_only: false }] })])[0] ?? '', /^ACL\.NON_ADMIN_WRITE:/, name)
  assert.equal(WRITE_MASK & READ, 0, 'the read mask carries no write bit')
  assert.deepEqual(aclProblems([item({ aces: [{ sid: USER, allow: true, rights: MODIFY, inherit_only: true }] })]), [], 'an inherit-only entry applies to children (items of their own)')
  assert.deepEqual(aclProblems([item({ aces: [{ sid: USER, allow: false, rights: MODIFY, inherit_only: false }] })]), [], 'a deny entry never widens access')
  assert.deepEqual(aclProblems([item({ aces: [{ sid: ADMIN_SIDS[1], allow: true, rights: 0x1f01ff, inherit_only: false }] })]), [], 'SYSTEM may write')
  assert.match(aclProblems([item({ reparse: true })])[0], /^ACL\.REPARSE_POINT:/, 'a reparse point'); assert.match(aclProblems([item({ reparse: undefined })])[0], /^ACL\.MALFORMED_RECORD:/, 'a record without the reparse fact is refused')
  const chain = [item(), item({ path: 'C:\\Program Files\\PatelRep\\dh3-trust', owner: USER })]; assert.match(aclProblems(chain)[0], /OWNER_NOT_ADMIN:C:\\Program Files\\PatelRep\\dh3-trust$/, 'every directory of the chain counts')
  assert.deepEqual(aclProblems([]), ['ACL.NO_ITEMS']); assert.deepEqual(aclProblems(null), ['ACL.NO_ITEMS']); assert.deepEqual(aclProblems(undefined), ['ACL.NO_ITEMS'])
  assert.ok(aclProblems([item({ owner: USER, reparse: true, aces: [{ sid: USER, allow: true, rights: MODIFY, inherit_only: false }] })]).length >= 3, 'every problem is reported')
})

test('P14 readInstalledTrustRoot takes no argument and reads one fixed place: off Windows it is UNSUPPORTED_PLATFORM; on Windows without the file NOT_INSTALLED; an installed file yields a frozen installed-brand root, never a test- id', () => {
  assert.equal(readInstalledTrustRoot.length, 0, 'there is nothing a caller can choose'); const r = readInstalledTrustRoot()
  if (process.platform !== 'win32') { assert.deepEqual(r, { ok: false, code: 'TRUST_ROOT.UNSUPPORTED_PLATFORM' }); return }
  assert.match(installedTrustRootPath(), /\\PatelRep\\dh3-trust\\owner-root\.json$/); assert.equal(path.win32.isAbsolute(installedTrustRootPath()), true)
  if (!existsSync(installedTrustRootPath())) { assert.deepEqual(r, { ok: false, code: 'TRUST_ROOT.NOT_INSTALLED' }); return }
  if (!r.ok) { assert.match(r.code, /^TRUST_ROOT\.(ACL|ACL_UNREADABLE|REPARSE_POINT|UNREADABLE|TOO_LARGE|NOT_A_FILE|MALFORMED|NOT_CANONICAL|KEY_ID_INVALID|KEY_INVALID|TEST_KEY_ID)/, 'an installed file that does not pass is refused with a fixed code'); return }
  assert.equal(isInstalledTrustRoot(r.root), true); assert.equal(isTestTrustRoot(r.root), false); assert.equal(isTrustRoot(r.root), true); assert.ok(Object.isFrozen(r.root)); assert.doesNotMatch(r.root.key_id, /^test-/)
  assert.deepEqual(Object.keys(r.root).sort(), ['fingerprint', 'key_id', 'public_key']); assert.equal(r.root.fingerprint, trustRootFingerprint(r.root.public_key)); assert.equal(readFileSync(installedTrustRootPath(), 'utf8').replace(/\r\n/g, '\n'), canonicalTrustRootText(r.root))
})

test('P14 noReparsePoint: a plain directory resolves to itself; a junction or symlink, and any path below one, does not', (t) => {
  const base = realpathSync.native(tmp()); try {
    const real = path.join(base, 'real'); mkdirSync(path.join(real, 'sub'), { recursive: true }); assert.equal(noReparsePoint(real), true, 'plain'); assert.equal(noReparsePoint(path.join(real, 'sub')), true, 'plain child')
    assert.equal(noReparsePoint(path.join(base, 'absent')), false, 'a path that does not exist is not proven plain')
    const link = path.join(base, 'link'); try { symlinkSync(real, link, process.platform === 'win32' ? 'junction' : 'dir') } catch (e) { if (['EPERM', 'EACCES', 'ENOSYS'].includes(e?.code)) { t.diagnostic('LINK_CASE_NOT_EXERCISED: the account may not create a link'); return } throw e }
    assert.equal(noReparsePoint(link), false, 'the link itself'); assert.equal(noReparsePoint(path.join(link, 'sub')), false, 'a path below the link (an ancestor is a reparse point)')
  } finally { rmSync(base, { recursive: true, force: true }) }
})

test('P14 synthetic test roots (the test brand): only a test- key id and a canonical Ed25519 key; the result is frozen and carries the TEST brand, never the installed one', () => {
  const k = keyPair(); const root = testTrustRoot({ key_id: 'test-root-1', public_key: k.spki })
  assert.ok(Object.isFrozen(root)); assert.equal(isTestTrustRoot(root), true); assert.equal(isInstalledTrustRoot(root), false); assert.equal(isTrustRoot(root), true); assert.equal(root.fingerprint, trustRootFingerprint(k.spki))
  for (const id of ['owner-root-1', 'Test-root', 'test', 'test-', 'test-A', 'xtest-root', '', null, undefined, 7]) assert.throws(() => testTrustRoot({ key_id: id, public_key: k.spki }), { code: 'TRUST_ROOT.TEST_ROOT_NEEDS_TEST_KEY_ID' }, String(id))
  for (const key of ['AAAA', k.spki.replace(/=+$/, ''), null, undefined]) assert.throws(() => testTrustRoot({ key_id: 'test-root-1', public_key: key }), { code: 'TRUST_ROOT.KEY_INVALID' })
  assert.throws(() => testTrustRoot(), { code: 'TRUST_ROOT.TEST_ROOT_NEEDS_TEST_KEY_ID' }); assert.notEqual(testTrustRoot({ key_id: 'test-root-1', public_key: k.spki }), root, 'each call mints its own object')
  for (const plain of [{ key_id: 'test-root-1', public_key: k.spki }, null, undefined, 'x', 7]) { assert.equal(isTrustRoot(plain), false); assert.equal(isInstalledTrustRoot(plain), false); assert.equal(isTestTrustRoot(plain), false) }
})

test('P14 loadSignedPolicy accepts only a BRANDED root: a plain object, a spread copy, a structuredClone and an Object.create of a branded root are all POLICY.TRUST_ROOT_NOT_INSTALLED; the branded one loads; and contract.mjs no longer claims a DH-01 pin', () => {
  const s = makeSignedPolicy(); assert.ok(s.policy, String(s.problems)); const branded = s.trustRoot; const NO = ['POLICY.TRUST_ROOT_NOT_INSTALLED']
  const forms = { plain: { key_id: branded.key_id, public_key: branded.public_key }, plainWithFingerprint: { key_id: branded.key_id, public_key: branded.public_key, fingerprint: branded.fingerprint }, spread: { ...branded }, cloned: structuredClone(branded), inherited: Object.create(branded), json: JSON.parse(JSON.stringify(branded)), frozenCopy: Object.freeze({ ...branded }), empty: {}, nil: null, undef: undefined, str: 'x' }
  for (const [name, root] of Object.entries(forms)) assert.deepEqual(loadSignedPolicy(s.envelope, { trustRoot: root, now: s.envelope.statement.issued_at + 1000 }).problems, NO, name)
  assert.deepEqual(loadSignedPolicy(s.envelope, { now: s.envelope.statement.issued_at + 1000 }).problems, NO, 'no root at all')
  assert.equal(loadSignedPolicy(s.envelope, { trustRoot: branded, now: s.envelope.statement.issued_at + 1000 }).ok, true, 'the branded root')
  const contractText = readFileSync(path.join(V3, 'authority', 'contract.mjs'), 'utf8'); assert.doesNotMatch(contractText, /DH-01/, 'no pin claim that no code reads'); assert.match(contractText, /readInstalledTrustRoot/, 'it names where the root really comes from')
})

// ---- static guard: who may mint or import roots
const walk = (dir, out = []) => { for (const e of readdirSync(dir, { withFileTypes: true })) { if (['node_modules', '.git', '.venv'].includes(e.name)) continue; const p = path.join(dir, e.name); if (e.isDirectory()) walk(p, out); else if (/\.(mjs|js|cjs)$/.test(e.name)) out.push(p) } return out }
/** The code of a source file without comments (line and block); a `//` inside a string is kept as code so nothing can hide behind one. */
function stripComments(text) {
  let out = ''; let i = 0; let q = null
  while (i < text.length) {
    const c = text[i]; const n = text[i + 1]
    if (q) { out += c; if (c === '\\') { out += n ?? ''; i += 2; continue } if (c === q) q = null; i++; continue }
    if (c === "'" || c === '"' || c === '`') { q = c; out += c; i++; continue }
    if (c === '/' && n === '/') { while (i < text.length && text[i] !== '\n') i++; continue }
    if (c === '/' && n === '*') { i += 2; while (i < text.length && !(text[i] === '*' && text[i + 1] === '/')) i++; i += 2; continue }
    out += c; i++
  }
  return out
}
const rel = (p) => path.relative(REPO, p).split(path.sep).join('/')
const TEST_TREE = 'scripts/developer-harness-v3/tests/'
const ROOT_MINTERS = new Set(['scripts/developer-harness-v3/authority/trust-root.mjs', 'scripts/developer-harness-v3/orchestrator/issuer/issuer-main.mjs', 'scripts/developer-harness-v3/orchestrator/sim/controller-main.mjs'])
const sources = () => ['scripts', '.claude', '.github', '.githooks'].map((d) => path.join(REPO, d)).filter((d) => existsSync(d) && statSync(d).isDirectory()).flatMap((d) => walk(d))
  .concat(readdirSync(REPO).filter((n) => /\.(mjs|js|cjs)$/.test(n)).map((n) => path.join(REPO, n))).map((p) => ({ file: rel(p), code: stripComments(readFileSync(p, 'utf8')) })).filter((f) => !f.file.startsWith(TEST_TREE))

test('P14 STATIC: the identifier testTrustRoot appears in code only in authority/trust-root.mjs and the two reviewed exact-path exemptions (the issuer entry, with its compensating test- key check, and the simulation controller); no namespace import, dynamic import, require or re-export reaches trust-root.mjs outside the tests', () => {
  const all = sources(); assert.ok(all.length > 100, `scanned ${all.length} source files`); const found = all.filter((f) => /\btestTrustRoot\b/.test(f.code)).map((f) => f.file).sort()
  assert.deepEqual(found, [...ROOT_MINTERS].sort(), 'only the minting module and the two exact-path exemptions name it in code')
  for (const f of all) {
    if (f.file === 'scripts/developer-harness-v3/authority/trust-root.mjs') continue
    assert.doesNotMatch(f.code, /import\s*\*\s*as\s+\w+\s+from\s*['"][^'"]*trust-root(\.mjs)?['"]/, `${f.file}: a namespace import of trust-root.mjs`)
    assert.doesNotMatch(f.code, /\bimport\s*\([^)]*trust-root/, `${f.file}: a dynamic import of trust-root.mjs`); assert.doesNotMatch(f.code, /\brequire\s*\([^)]*trust-root/, `${f.file}: a require of trust-root.mjs`)
    assert.doesNotMatch(f.code, /\bexport\s*(\*|\{[^}]*\})\s*(as\s+\w+\s*)?from\s*['"][^'"]*trust-root/, `${f.file}: a re-export of trust-root.mjs`); assert.doesNotMatch(f.code, /\bnew\s+Function\b|\beval\s*\(/, `${f.file}: no dynamic code can import it`)
  }
  // compensating check 1: issuer-main uses it once, inside the allow_test_keys branch that also demands a test- ISSUER key id; without the flag the only root is the owner-installed one
  const issuer = all.find((f) => f.file === 'scripts/developer-harness-v3/orchestrator/issuer/issuer-main.mjs').code; assert.equal((issuer.match(/\btestTrustRoot\b/g) ?? []).length, 2, 'the import and exactly one call')
  assert.match(issuer, /if \(cfg\.allow_test_keys === true\) \{\s*if \(!\/\^test-\/\.test\(cfg\.key_id\)\) fail\('ISSUER\.TEST_OPTION_REQUIRES_TEST_KEY'\)\s*try \{ trustRoot = testTrustRoot\(cfg\.test_trust_root\) \} catch \{ fail\('ISSUER\.TEST_ROOT_REFUSED'\) \}\s*\} else \{ const installed = readInstalledTrustRoot\(\); if \(!installed\.ok\) fail\(`ISSUER\.TRUST_ROOT_REFUSED:\$\{installed\.code\}`\); trustRoot = installed\.root \}/)
  assert.match(issuer, /Object\.hasOwn\(cfg, 'test_trust_root'\)\) && cfg\.allow_test_keys !== true\) fail\('ISSUER\.TEST_OPTION_REFUSED'\)/, 'a test root without the flag is refused before anything is read'); assert.match(issuer, /'trust_root'\]\) if \(Object\.hasOwn\(cfg, k\)\) fail\(`ISSUER\.CONFIG_RETIRED:\$\{k\}`\)/, 'trust_root is retired')
  assert.equal((issuer.match(/trustRoot/g) ?? []).length >= 3, true); assert.doesNotMatch(issuer, /cfg\.trust_root/, 'no configured root is read')
  // compensating check 2: the simulated controller is a simulation entry (orchestrator/sim) started only by tests; nothing outside the test tree and the sim directory refers to it
  const sim = all.find((f) => f.file === 'scripts/developer-harness-v3/orchestrator/sim/controller-main.mjs').code; assert.equal((sim.match(/\btestTrustRoot\b/g) ?? []).length, 2, 'the import and exactly one call'); assert.match(sim, /testTrustRoot\(cfg\.issuer\.test_trust_root\)/)
  assert.deepEqual(all.filter((f) => /controller-main/.test(f.code) && !f.file.startsWith('scripts/developer-harness-v3/orchestrator/sim/')).map((f) => f.file), [], 'no production file launches the simulated controller')
  // every other importer takes read-only helpers or the live reader
  const importers = all.filter((f) => /trust-root\.mjs/.test(f.code)).map((f) => f.file).sort(); assert.ok(importers.includes('scripts/developer-harness-v3/authority/contract.mjs')); assert.ok(importers.includes('scripts/developer-harness-v3/orchestrator/issuer/issuer-main.mjs'))
})

test('P14 malformed ACL records and ACEs are refused, never skipped (review L-2): wrong types, a missing field, a malformed SID, a non-boolean flag, a non-integer right', () => {
  const ADMIN = ADMIN_SIDS[0]; const USER = 'S-1-5-21-1000-2000-3000-1001'; const ace = (over = {}) => ({ sid: USER, allow: true, rights: 0x120089, inherit_only: false, ...over })
  const rec = (over = {}) => ({ path: 'C:\\Program Files\\PatelRep', reparse: false, owner: ADMIN, aces: [ace()], ...over })
  assert.equal(aclRecordProblem(rec()), null)
  for (const [name, r] of [['null', null], ['string', 'x'], ['no path', rec({ path: undefined })], ['numeric path', rec({ path: 7 })], ['string reparse', rec({ reparse: 'false' })], ['no reparse', rec({ reparse: undefined })], ['no owner', rec({ owner: undefined })], ['owner not a SID', rec({ owner: 'Administrators' })],
    ['owner a SID with junk', rec({ owner: 'S-1-5-32-544 x' })], ['aces not an array', rec({ aces: {} })], ['aces missing', rec({ aces: undefined })]]) {
    assert.match(aclRecordProblem(r), /^ACL\.MALFORMED_RECORD:/, name); assert.match(aclProblems([rec(), r])[0] ?? aclProblems([rec(), r]).join(), /MALFORMED_RECORD/, `aclProblems: ${name}`) }
  for (const [name, a] of [['null ace', null], ['no sid', ace({ sid: undefined })], ['name instead of SID', ace({ sid: 'Everyone' })], ['allow as a string', ace({ allow: 'true' })], ['allow missing', ace({ allow: undefined })], ['rights float', ace({ rights: 1.5 })], ['rights string', ace({ rights: '2' })],
    ['rights missing', ace({ rights: undefined })], ['inherit_only as a number', ace({ inherit_only: 0 })], ['inherit_only missing', ace({ inherit_only: undefined })]]) {
    assert.match(aclRecordProblem(rec({ aces: [ace(), a] })), /^ACL\.MALFORMED_ACE:/, name); assert.ok(aclProblems([rec({ aces: [ace(), a] })]).some((p) => p.startsWith('ACL.MALFORMED_ACE:')), `aclProblems: ${name}`) }
  assert.deepEqual(aclProblems([rec({ aces: [] })]), [], 'no ACEs at all is well formed (and grants nothing)')
})

test('P14 DRIVE_PATH and collectAcl: only a local drive-letter path is ever read; a UNC, device, relative or traversal path is refused (collectAcl returns null before anything runs)', () => {
  for (const ok of ['C:\\ok', 'C:\\', 'D:\\a b\\c.d', 'c:\\Program Files\\PatelRep\\dh3-trust\\owner-root.json']) assert.equal(DRIVE_PATH.test(ok), true, ok)
  for (const bad of ['\\\\host\\share', '\\\\host\\share\\x', '\\\\?\\C:\\x', '\\\\.\\C:\\x', 'relative\\x', 'C:x', 'C:/x', '\\x', '/x', 'C:\\a\\\\b', 'C:\\a\\b\\', 'C:\\a|b', 'C:\\a"b', 'C:\\a*', 'C:\\a<b', 'C:\\a:b', 'C:\\a\u0001', '', 'CC:\\x', '1:\\x']) assert.equal(DRIVE_PATH.test(bad), false, JSON.stringify(bad))
  // collectAcl refuses before anything is spawned. Only LOCAL forms are passed (an existing local directory in device-namespace spelling, relative paths): nothing here may ever reach a network name, even under a mutation.
  const here = realpathSync.native(os.tmpdir()); for (const bad of [`\\\\?\\${here}`, `\\\\.\\${here}`, 'relative', 'C:x', `${here}\\`, `${here}|${here}`]) assert.equal(collectAcl([bad]), null, `collectAcl ${bad}`)
  assert.equal(collectAcl([`\\\\?\\${here}`, here]), null, 'one device-namespace path among good ones refuses the whole call'); assert.equal(collectAcl([]), null); assert.equal(collectAcl(here), null)
})
