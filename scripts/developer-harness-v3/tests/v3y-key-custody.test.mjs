// Developer Harness V3 (Track 1 PR-2, protected proposal P14; security review M3 / L3 / H-1 / M-1) — issuer key custody: key ids that name files are validated (never a Windows device name), a REAL key is
// written only into a PREPARED, EMPTY directory whose ACL and whose ancestors' ACLs are verified BEFORE anything is written, and the ACL plan is a list of steps (two phases, every command acting on links
// themselves, no wildcard, no recursion, owner checks at exact positions) with no controller grant. Synthetic ACL facts are injected (no ACL is read or changed on this host); nothing here proves that
// Windows enforced the plan (gate G-ISSUER-ACCOUNTS).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { ACL_PHASES, ISSUING_IDENTITIES, aclPlan, deactivationMarker, emergencyDeactivate, generateIssuerKey, keyDirAclProblems, keyDirChain, keyIdOk, loadSigningKey, prepareCheckProblems, privatePath, sealCheckProblems } from '../orchestrator/issuer/key-custody.mjs'

const ADMIN = 'S-1-5-32-544'; const SYSTEM = 'S-1-5-18'; const USERS = 'S-1-5-32-545'; const ISSUER = 'S-1-5-21-1000-2000-3000-1010'; const CONTROLLER = 'S-1-5-21-1000-2000-3000-1001'; const NB = '2026-12-01T00:00:00Z'; const NA = '2027-12-01T00:00:00Z'
const bases = []; const base = () => { const b = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), 'v3y-kc-'))); bases.push(b); return b }
process.on('exit', () => { for (const b of bases) { try { rmSync(b, { recursive: true, force: true }) } catch { /* best effort */ } } })
const ace = (sid, rights = 0x1f01ff, over = {}) => ({ sid, allow: true, rights, inherit_only: false, ...over })
const rec = (p, over = {}) => ({ path: p, reparse: false, owner: ADMIN, aces: [ace(SYSTEM), ace(ADMIN), ace(USERS, 0x1200a9)], ...over })
const ancestors = () => [rec('K:\\keys')]
const facts = (over = {}, dirOver = {}, anc = ancestors()) => ({ user_sid: ISSUER, items: [{ path: 'K:\\keys\\orchestrator', reparse: false, owner: ADMIN, aces: [ace(SYSTEM), ace(ADMIN), ace(ISSUER, 0x1301bf), ace(CONTROLLER, 0x1f01ff, { allow: false })], ...dirOver }, ...anc], ...over })
const gen = (dir, keyDirAcl, over = {}) => generateIssuerKey({ identity: 'orchestrator', keyId: 'orch-real-1', keyDir: dir, notBefore: NB, notAfter: NA, test: false, platform: 'win32', keyDirAcl, ...over })
const link = (target, at) => { try { symlinkSync(target, at, process.platform === 'win32' ? 'junction' : 'dir'); return true } catch (e) { if (['EPERM', 'EACCES', 'ENOSYS'].includes(e?.code)) return false; throw e } }
const DEVICES = ['con', 'prn', 'aux', 'nul', 'com0', 'com1', 'com9', 'lpt0', 'lpt1', 'lpt9', 'con.x', 'nul.pem', 'aux.a.b', 'com1.txt']

test('P14 key ids: privatePath, deactivationMarker and loadSigningKey validate the id before it names a file — traversal, separators, upper case, empty, too short and Windows device names are refused', () => {
  const dir = base(); for (const id of ['../x', '..\\x', 'a/b', 'a\\b', 'A', 'Abc', '', 'ab', 'a', 'x'.repeat(65), '.hidden', '-abc', 'a b', 'abc\0', 'abc.pem/..', null, undefined, 7, {}, ...DEVICES]) {
    assert.equal(keyIdOk(id), false, `keyIdOk ${JSON.stringify(id)}`); assert.throws(() => privatePath(dir, id), { code: 'KEY.BAD_KEY_ID' }, `privatePath ${JSON.stringify(id)}`); assert.throws(() => deactivationMarker(dir, id), { code: 'KEY.BAD_KEY_ID' }, `deactivationMarker ${JSON.stringify(id)}`)
    assert.deepEqual(loadSigningKey(dir, id), { ok: false, code: 'KEY.BAD_KEY_ID' }, `loadSigningKey ${JSON.stringify(id)}`); assert.equal(emergencyDeactivate(dir, id).ok, false, `emergencyDeactivate ${JSON.stringify(id)}`) }
  assert.equal(privatePath(dir, 'test-key-1'), path.join(dir, 'test-key-1.pem')); assert.equal(deactivationMarker(dir, 'abc'), path.join(dir, 'abc.deactivated')); assert.equal(privatePath(dir, 'a.b_c-d'), path.join(dir, 'a.b_c-d.pem'))
  for (const ok of ['console', 'conx', 'com10', 'lpt10', 'auxiliary', 'null', 'test-con', 'my.con', 'orch-nul']) assert.equal(keyIdOk(ok), true, `${ok} is not a device name`)
  assert.deepEqual(readdirSync(dir), [], 'a refused id touched nothing')
  // a device name never names a key through generation or the ACL plan either
  for (const id of DEVICES) { const d = path.join(dir, `gen-${id}`); mkdirSync(d); assert.equal(gen(d, () => facts(), { keyId: id }).code, 'KEY.BAD_KEY_ID_OR_TEST_PREFIX', `real ${id}`); assert.equal(generateIssuerKey({ identity: 'orchestrator', keyId: id, keyDir: d, notBefore: NB, notAfter: NA, test: true }).code, 'KEY.BAD_KEY_ID_OR_TEST_PREFIX', `test ${id}`)
    for (const phase of ACL_PHASES) assert.deepEqual(aclPlan({ keyDir: 'D:\\dh3\\keys\\x', keyId: id, issuerAccount: 'a', controllerAccount: 'b', phase }), { ok: false, code: 'ACL.BAD_KEY_ID' }, `aclPlan ${phase} ${id}`)
    assert.deepEqual(readdirSync(d), [], `${id}: nothing written`) }
})

test('P14 generateIssuerKey, real key: Windows only, an EXISTING prepared EMPTY directory that is never created, no reparse point on any ancestor, and the ACLs verified BEFORE the key is written', () => {
  const root = base()
  { const d = path.join(root, 'linux'); mkdirSync(d); assert.deepEqual(gen(d, () => facts(), { platform: 'linux' }), { ok: false, code: 'KEY.REAL_KEY_REQUIRES_WINDOWS' }); assert.deepEqual(readdirSync(d), []) }
  { const d = path.join(root, 'missing', 'deeper'); let asked = 0; assert.deepEqual(gen(d, () => { asked++; return facts() }), { ok: false, code: 'KEY.DIRECTORY_NOT_PREPARED' }); assert.equal(existsSync(path.join(root, 'missing')), false, 'the directory (and its parent) is still absent'); assert.equal(asked, 0, 'the ACL is not even asked for') }
  { const f = path.join(root, 'a-file'); writeFileSync(f, 'x'); assert.equal(gen(f, () => facts()).code, 'KEY.DIRECTORY_NOT_A_DIRECTORY'); assert.equal(gen(path.join(f, 'x'), () => facts()).code, 'KEY.DIRECTORY_NOT_PREPARED') }
  // a non-empty directory is refused (one key per directory), whatever it holds, and nothing in it is touched
  for (const [name, fill] of [['a file', (d) => writeFileSync(path.join(d, 'other.pem'), 'x')], ['a sub-directory', (d) => mkdirSync(path.join(d, 'sub'))], ['the same key id', (d) => writeFileSync(path.join(d, 'orch-real-1.pem'), 'x')], ['a deactivation marker', (d) => writeFileSync(path.join(d, 'orch-real-1.deactivated'), 'x')]]) {
    const d = path.join(root, `nonempty-${name.replace(/\W+/g, '-')}`); mkdirSync(d); fill(d); const before = readdirSync(d); let asked = 0; assert.deepEqual(gen(d, () => { asked++; return facts() }), { ok: false, code: 'KEY.DIRECTORY_NOT_EMPTY' }, name); assert.deepEqual(readdirSync(d), before, `${name}: untouched`); assert.equal(asked, 0, `${name}: refused before the ACL is read`) }
  { const real = path.join(root, 'real-target'); mkdirSync(path.join(real, 'prepared'), { recursive: true }); const lk = path.join(root, 'link')
    if (link(real, lk)) { assert.equal(gen(path.join(lk, 'prepared'), () => facts()).code, 'KEY.DIRECTORY_REPARSE_POINT', 'an ancestor is a junction'); assert.equal(readdirSync(path.join(real, 'prepared')).length, 0, 'nothing was written through the link')
      assert.ok(['KEY.DIRECTORY_REPARSE_POINT', 'KEY.DIRECTORY_NOT_A_DIRECTORY'].includes(gen(lk, () => facts()).code), 'the directory itself is a link') } }
  const refusals = [
    ['non-admin owner', facts({}, { owner: CONTROLLER }), /^KEY\.DIRECTORY_ACL:ACL\.OWNER_NOT_ADMIN:/], ['the owner is the issuer itself', facts({}, { owner: ISSUER }), /^KEY\.DIRECTORY_ACL:ACL\.OWNER_NOT_ADMIN:/],
    ['Authenticated Users allowed', facts({}, { aces: [ace(ADMIN), ace('S-1-5-11', 0x1200a9)] }), /^KEY\.DIRECTORY_ACL:ACL\.FOREIGN_ACCESS:S-1-5-11:/], ['Everyone allowed', facts({}, { aces: [ace(ADMIN), ace('S-1-1-0', 0x120089)] }), /^KEY\.DIRECTORY_ACL:ACL\.FOREIGN_ACCESS:S-1-1-0:/],
    ['the controller allowed', facts({}, { aces: [ace(ADMIN), ace(CONTROLLER, 0x120089)] }), /^KEY\.DIRECTORY_ACL:ACL\.FOREIGN_ACCESS:/], ['a foreign inherit-only grant (it reaches the key file)', facts({}, { aces: [ace(ADMIN), ace(CONTROLLER, 0x120089, { inherit_only: true })] }), /^KEY\.DIRECTORY_ACL:ACL\.FOREIGN_ACCESS:/],
    ['a reparse point', facts({}, { reparse: true }), /^KEY\.DIRECTORY_ACL:ACL\.REPARSE_POINT:/], ['no reparse fact', facts({}, { reparse: undefined }), /^KEY\.DIRECTORY_ACL:ACL\.MALFORMED_RECORD:/], ['a malformed ACE', facts({}, { aces: [ace(ADMIN), { sid: 'x' }] }), /^KEY\.DIRECTORY_ACL:ACL\.MALFORMED_/],
    ['no items', facts({ items: [] }), /^KEY\.DIRECTORY_ACL:ACL\.NO_ITEMS$/], ['no issuer SID', facts({ user_sid: undefined }), /^KEY\.DIRECTORY_ACL:ACL\.NO_ISSUER_SID$/], ['a non-domain-looking SID', facts({ user_sid: 'S-1-5-32-545' }), /^KEY\.DIRECTORY_ACL:ACL\.NO_ISSUER_SID$/],
    ['an ancestor owned by a non-admin', facts({}, {}, [rec('K:\\keys', { owner: USERS })]), /^KEY\.DIRECTORY_ACL:ANCESTOR\.ACL\.OWNER_NOT_ADMIN:/], ['an ancestor a non-admin can write to', facts({}, {}, [rec('K:\\keys', { aces: [ace(ADMIN), ace(USERS, 0x1301bf)] })]), /^KEY\.DIRECTORY_ACL:ANCESTOR\.ACL\.NON_ADMIN_WRITE:S-1-5-32-545:/],
    ['an ancestor the issuer can delete or rename', facts({}, {}, [rec('K:\\keys', { aces: [ace(ADMIN), ace(ISSUER, 0x10000)] })]), new RegExp(`^KEY\\.DIRECTORY_ACL:ANCESTOR\\.ACL\\.NON_ADMIN_WRITE:${ISSUER}:`)], ['an ancestor that is a reparse point', facts({}, {}, [rec('K:\\keys', { reparse: true })]), /^KEY\.DIRECTORY_ACL:ANCESTOR\.ACL\.REPARSE_POINT:/],
    ['a deeper ancestor writable by users', facts({}, {}, [rec('K:\\keys'), rec('K:\\other', { aces: [ace(ADMIN), ace(USERS, 0x2)] })]), /^KEY\.DIRECTORY_ACL:ANCESTOR\.ACL\.NON_ADMIN_WRITE:/], ['a malformed ancestor record', facts({}, {}, [{ path: 'K:\\keys', owner: ADMIN }]), /^KEY\.DIRECTORY_ACL:ANCESTOR\.ACL\.MALFORMED_RECORD:/],
    ['null facts', null, /^KEY\.DIRECTORY_ACL_UNREADABLE$/], ['a string', 'x', /^KEY\.DIRECTORY_ACL_UNREADABLE$/], ['a throwing collector', () => { throw new Error('boom') }, /^KEY\.DIRECTORY_ACL_UNREADABLE$/]]
  for (const [name, f, re] of refusals) { const d = path.join(root, `refused-${bases.length}-${name.replace(/\W+/g, '-')}`); mkdirSync(d); const r = gen(d, typeof f === 'function' ? f : () => f); assert.equal(r.ok, false, name); assert.match(r.code, re, name); assert.deepEqual(readdirSync(d), [], `${name}: no key file was written`) }
  { const d = path.join(root, 'prepared'); mkdirSync(d); const r = gen(d, () => facts()); assert.equal(r.ok, true, r.code); assert.deepEqual(readdirSync(d), ['orch-real-1.pem']); assert.deepEqual(Object.keys(r.entry).sort(), ['alg', 'identity', 'key_id', 'not_after', 'not_before', 'public_key']); assert.equal(r.entry.identity, 'orchestrator'); assert.equal(r.entry.alg, 'ed25519')
    assert.deepEqual(gen(d, () => facts()), { ok: false, code: 'KEY.DIRECTORY_NOT_EMPTY' }, 'a second key never goes into the same directory'); assert.equal(loadSigningKey(d, 'orch-real-1').ok, true) }
  { const d = path.join(root, 'no-ancestors'); mkdirSync(d); assert.equal(gen(d, () => facts({}, {}, [])).ok, true, 'a directory directly under the volume root has no ancestor to check') }
  { const d = path.join(root, 'ids'); mkdirSync(d); assert.equal(gen(d, () => facts(), { keyId: 'test-orch' }).code, 'KEY.BAD_KEY_ID_OR_TEST_PREFIX', 'a real key never carries a test- id'); assert.equal(gen(d, () => facts(), { identity: 'implementer' }).code, 'KEY.IDENTITY_NOT_AN_ISSUER'); assert.equal(gen(d, () => facts(), { keyId: '../x' }).code, 'KEY.BAD_KEY_ID_OR_TEST_PREFIX')
    assert.equal(gen(d, () => facts(), { forbiddenRoots: [root] }).code, 'KEY.DIRECTORY_INSIDE_FORBIDDEN_ROOT'); assert.equal(gen(d, () => facts(), { notAfter: NB }).code, 'KEY.BAD_VALIDITY_WINDOW'); assert.deepEqual(readdirSync(d), []) }
  { const d = path.join(root, 'test-keys', 'x'); const r = generateIssuerKey({ identity: 'orchestrator', keyId: 'test-orch-1', keyDir: d, notBefore: NB, notAfter: NA, test: true, keyDirAcl: () => { throw new Error('must not be asked') } }); assert.equal(r.ok, true, r.code); assert.ok(existsSync(path.join(d, 'test-orch-1.pem')))
    assert.equal(generateIssuerKey({ identity: 'orchestrator', keyId: 'orch-real-2', keyDir: d, notBefore: NB, notAfter: NA, test: true }).code, 'KEY.BAD_KEY_ID_OR_TEST_PREFIX', 'a test key must carry the test- prefix') }
  assert.ok(ISSUING_IDENTITIES.includes('orchestrator'))
})

test('P14 keyDirAclProblems: the key directory is owned by an administrative principal with no reparse point, every allow entry — inherit-only ones included — names an administrator or the issuer; every ANCESTOR passes the trust-root rule; malformed records are refused; deny entries never widen access', () => {
  const dir = (over = {}) => ({ path: 'K:\\k', reparse: false, owner: ADMIN, aces: [ace(SYSTEM), ace(ADMIN), ace(ISSUER, 0x1301bf)], ...over }); const P = (items) => keyDirAclProblems(items, ISSUER)
  assert.deepEqual(P([dir()]), []); for (const owner of [ADMIN, SYSTEM]) assert.deepEqual(P([dir({ owner })]), [], owner)
  assert.deepEqual(P([dir({ aces: [ace(ADMIN), ace(CONTROLLER, 0x1f01ff, { allow: false })] })]), [], 'the controller deny entry'); assert.match(P([dir({ owner: ISSUER })])[0], /^ACL\.OWNER_NOT_ADMIN:/)
  assert.match(P([dir({ aces: [ace('S-1-5-11', 0x120089)] })])[0], /^ACL\.FOREIGN_ACCESS:S-1-5-11:/); assert.match(P([dir({ aces: [ace(CONTROLLER, 0x120089, { inherit_only: true })] })])[0], /^ACL\.FOREIGN_ACCESS:/, 'inherit-only entries reach the key file')
  assert.deepEqual(P([dir({ aces: [ace(ISSUER, 0x1f01ff, { inherit_only: true })] })]), [], 'the issuer itself may hold any right on its own directory')
  for (const r of [true, undefined, null, 'false', 0]) assert.ok(P([dir({ reparse: r })])[0].startsWith(r === true ? 'ACL.REPARSE_POINT:' : 'ACL.MALFORMED_RECORD:'), String(r))
  assert.deepEqual(P([]), ['ACL.NO_ITEMS']); assert.deepEqual(P(null), ['ACL.NO_ITEMS']); for (const sid of [undefined, null, '', 'S-1-5-18', 'S-1-5-21-1-2-3', 'S-1-5-21-1-2-3-x', 'x']) assert.deepEqual(keyDirAclProblems([dir()], sid), ['ACL.NO_ISSUER_SID'], String(sid))
  // malformed records / ACEs: refused, never skipped
  for (const bad of [dir({ owner: undefined }), dir({ path: undefined }), dir({ aces: undefined }), dir({ aces: [ace(ADMIN), null] }), dir({ aces: [ace(ADMIN, 1.5)] }), dir({ aces: [ace(ADMIN, 0x1, { allow: 'true' })] }), dir({ aces: [ace('Everyone')] })]) assert.match(P([bad])[0], /^ACL\.MALFORMED_(RECORD|ACE):/, JSON.stringify(bad).slice(0, 80))
  // ancestors (items[1..]): the trust-root rule, prefixed ANCESTOR.
  assert.deepEqual(P([dir(), rec('K:\\keys')]), [], 'administrators own it, users may read'); assert.deepEqual(P([dir(), rec('K:\\keys', { aces: [ace(ADMIN), ace(USERS, 0x1301bf, { inherit_only: true })] })]), [], 'an inherit-only entry is not an entry of the ancestor itself')
  assert.deepEqual(P([dir(), rec('K:\\keys', { aces: [ace(ADMIN), ace(USERS, 0x1301bf, { allow: false })] })]), [], 'a deny entry never widens access')
  assert.match(P([dir(), rec('K:\\keys', { owner: USERS })])[0], /^ANCESTOR\.ACL\.OWNER_NOT_ADMIN:/); assert.match(P([dir(), rec('K:\\keys', { aces: [ace(USERS, 0x2)] })])[0], /^ANCESTOR\.ACL\.NON_ADMIN_WRITE:S-1-5-32-545:/)
  for (const [name, rights] of [['delete', 0x10000], ['change permissions', 0x40000], ['take ownership', 0x80000], ['delete child', 0x40], ['generic all', 0x10000000]]) assert.match(P([dir(), rec('K:\\keys', { aces: [ace(ISSUER, rights)] })])[0], new RegExp(`^ANCESTOR\\.ACL\\.NON_ADMIN_WRITE:${ISSUER}:`), `the issuer may not hold ${name} on an ancestor`)
  assert.match(P([dir(), rec('K:\\keys', { reparse: true })])[0], /^ANCESTOR\.ACL\.REPARSE_POINT:/); assert.match(P([dir(), { path: 'K:\\keys' }])[0], /^ANCESTOR\.ACL\.MALFORMED_RECORD:/)
  assert.deepEqual(P([dir({ owner: USERS, aces: [ace('S-1-1-0', 0x120089)] }), rec('K:\\keys', { owner: USERS })]).map((p) => p.split(':')[0]).sort(), ['ACL.FOREIGN_ACCESS', 'ACL.OWNER_NOT_ADMIN', 'ANCESTOR.ACL.OWNER_NOT_ADMIN'], 'every problem is reported')
  assert.deepEqual(keyDirChain('K:\\keys\\orchestrator'), ['K:\\keys\\orchestrator', 'K:\\keys'], 'the directory and its ancestors up to, not including, the volume root'); assert.deepEqual(keyDirChain('K:\\a\\b\\c'), ['K:\\a\\b\\c', 'K:\\a\\b', 'K:\\a']); assert.deepEqual(keyDirChain('K:\\k'), ['K:\\k'])
})

test('P14 prepare and seal checks: prepareCheckProblems accepts only a plain EMPTY directory; sealCheckProblems accepts only a directory holding exactly one regular, singly-linked <keyId>.pem (review H-1)', (t) => {
  const root = base()
  { const d = path.join(root, 'empty'); mkdirSync(d); assert.deepEqual(prepareCheckProblems(d), []) }
  { const d = path.join(root, 'full'); mkdirSync(d); writeFileSync(path.join(d, 'x'), '1'); assert.deepEqual(prepareCheckProblems(d), ['KEY.DIRECTORY_NOT_EMPTY']) }
  { const d = path.join(root, 'sub'); mkdirSync(path.join(d, 'inner'), { recursive: true }); assert.deepEqual(prepareCheckProblems(d), ['KEY.DIRECTORY_NOT_EMPTY']) }
  { const f = path.join(root, 'a-file'); writeFileSync(f, 'x'); assert.deepEqual(prepareCheckProblems(f), ['KEY.DIRECTORY_NOT_A_DIRECTORY']) }
  assert.deepEqual(prepareCheckProblems(path.join(root, 'absent')), ['KEY.DIRECTORY_NOT_PREPARED'])
  const target = path.join(root, 'target'); mkdirSync(target); const lk = path.join(root, 'junction'); const linked = link(target, lk)
  if (linked) { assert.equal(prepareCheckProblems(lk).length, 1, 'a junction or link as the directory'); assert.ok(['KEY.DIRECTORY_NOT_A_DIRECTORY', 'KEY.DIRECTORY_REPARSE_POINT'].includes(prepareCheckProblems(lk)[0])); const below = path.join(lk, 'x'); mkdirSync(below); assert.ok(['KEY.DIRECTORY_REPARSE_POINT', 'KEY.DIRECTORY_NOT_A_DIRECTORY'].includes(prepareCheckProblems(below)[0]), 'a directory below a link') }
  else t.diagnostic('LINK_CASES_NOT_EXERCISED: the account may not create a link')
  // seal
  const K = 'orch-real-1'; const sealed = (name, fill) => { const d = path.join(root, `seal-${name}`); mkdirSync(d); fill?.(d); return d }
  { const d = sealed('good', (x) => writeFileSync(path.join(x, `${K}.pem`), 'k')); assert.deepEqual(sealCheckProblems(d, K), []) }
  { const d = sealed('extra-file', (x) => { writeFileSync(path.join(x, `${K}.pem`), 'k'); writeFileSync(path.join(x, 'other.pem'), 'k') }); assert.match(sealCheckProblems(d, K)[0], /^KEY\.SEAL_UNEXPECTED_ENTRIES:/) }
  { const d = sealed('marker', (x) => { writeFileSync(path.join(x, `${K}.pem`), 'k'); writeFileSync(path.join(x, `${K}.deactivated`), 'k') }); assert.match(sealCheckProblems(d, K)[0], /^KEY\.SEAL_UNEXPECTED_ENTRIES:/) }
  { const d = sealed('wrong-name', (x) => writeFileSync(path.join(x, 'other.pem'), 'k')); assert.match(sealCheckProblems(d, K)[0], /^KEY\.SEAL_UNEXPECTED_ENTRIES:other\.pem/) }
  { const d = sealed('missing'); assert.match(sealCheckProblems(d, K)[0], /^KEY\.SEAL_UNEXPECTED_ENTRIES:/) }
  { const d = sealed('dir-as-key', (x) => mkdirSync(path.join(x, `${K}.pem`))); assert.deepEqual(sealCheckProblems(d, K), ['KEY.SEAL_KEY_NOT_A_REGULAR_FILE']) }
  if (linked) { const d = sealed('planted-junction', (x) => { link(target, path.join(x, 'planted')); writeFileSync(path.join(x, `${K}.pem`), 'k') }); assert.match(sealCheckProblems(d, K)[0], /^KEY\.SEAL_UNEXPECTED_ENTRIES:/, 'a junction planted beside the key')
    const k = sealed('key-as-link', (x) => link(target, path.join(x, `${K}.pem`))); assert.deepEqual(sealCheckProblems(k, K), ['KEY.SEAL_KEY_NOT_A_REGULAR_FILE'], 'the key itself is a link'); assert.deepEqual(sealCheckProblems(lk, K).length, 1, 'the directory itself is a link') }
  { const outside = path.join(root, 'elsewhere.pem'); writeFileSync(outside, 'k'); const d = sealed('hardlink', (x) => linkSync(outside, path.join(x, `${K}.pem`))); assert.deepEqual(sealCheckProblems(d, K), ['KEY.SEAL_KEY_HARD_LINKED'], 'a hard link to another file') }
  assert.deepEqual(sealCheckProblems(path.join(root, 'absent'), K), ['KEY.DIRECTORY_MISSING']); for (const bad of ['../x', 'con', 'A', '', null]) assert.deepEqual(sealCheckProblems(root, bad), ['KEY.BAD_KEY_ID'], String(bad))
})

test('P14 aclPlan: two phases as ordered STEPS with exact commands; every icacls command ends with /L, none uses a wildcard or /T; the verify steps sit at exact positions; the issuer holds MODIFY while it generates and READ once sealed; the controller is denied in both phases and granted nothing; the IPC directory is retired', () => {
  const K = 'D:\\dh3\\keys\\orchestrator'; const q = `"${K}"`; const F = `"${K}\\orch-real-1.pem"`; const plan = (over = {}) => aclPlan({ keyDir: K, keyId: 'orch-real-1', issuerAccount: 'dh3-iss-orch', controllerAccount: 'dh3-controller', phase: 'prepare', ...over })
  const deny = { run: ['icacls', q, '/deny', 'dh3-controller:(OI)(CI)(R,W,X)', '/L'] }
  const prepare = plan(); assert.equal(prepare.ok, true); assert.equal(prepare.phase, 'prepare'); assert.equal(prepare.commands, undefined, 'steps, not bare commands')
  assert.deepEqual(prepare.steps, [{ verify: 'prepare', key_dir: K }, { run: ['icacls', q, '/setowner', '*S-1-5-32-544', '/L'] }, { run: ['icacls', q, '/inheritance:r', '/L'] }, { run: ['icacls', q, '/grant:r', '*S-1-5-18:(OI)(CI)F', '*S-1-5-32-544:(OI)(CI)F', 'dh3-iss-orch:(OI)(CI)M', '/L'] }, deny])
  const seal = plan({ phase: 'seal' }); assert.equal(seal.ok, true); assert.equal(seal.phase, 'seal'); assert.equal(seal.commands, undefined)
  assert.deepEqual(seal.steps, [{ run: ['icacls', q, '/grant:r', 'dh3-iss-orch:(OI)(CI)R', '/L'] }, { run: ['icacls', q, '/setowner', '*S-1-5-32-544', '/L'] }, { run: ['icacls', F, '/setowner', '*S-1-5-32-544', '/L'] }, { verify: 'seal', key_dir: K, key_id: 'orch-real-1' }, { run: ['icacls', F, '/reset', '/L'] }, deny])
  // verify steps: the first step of prepare; in the middle of the seal, AFTER the owner holds the directory and the key file and BEFORE the key file's ACL is reset
  assert.equal(Object.hasOwn(prepare.steps[0], 'verify'), true); assert.equal(prepare.steps.filter((s) => s.verify).length, 1)
  { const at = seal.steps.findIndex((s) => s.verify); const resetAt = seal.steps.findIndex((s) => s.run?.includes('/reset')); const ownerAt = seal.steps.map((s, i) => (s.run?.includes('/setowner') ? i : -1)).filter((i) => i >= 0); assert.equal(seal.steps.filter((s) => s.verify).length, 1); assert.ok(at < resetAt, 'the seal check runs before the reset'); assert.ok(ownerAt.every((i) => i < at), 'every owner change precedes the check'); assert.equal(at, 3); assert.equal(resetAt, 4) }
  for (const p of [prepare, seal]) { const runs = p.steps.filter((s) => s.run); assert.ok(runs.length >= 3)
    for (const { run } of runs) { assert.equal(run[0], 'icacls'); assert.equal(run.at(-1), '/L', `${p.phase}: ${run.join(' ')} acts on a link itself`); assert.equal(run.filter((a) => a === '/L').length, 1)
      for (const a of run.slice(1)) { assert.ok(!(a.includes('*') && !/^\*S-1-5-(18|32-544)(:|$)/.test(a)), `${p.phase}: no wildcard in ${a}`); assert.notEqual(a.toUpperCase(), '/T', `${p.phase}: no recursion`); assert.ok(!/[\\]\*"?$/.test(a), `${p.phase}: no wildcard path`) } }
    assert.equal(p.steps.flatMap((s) => s.run ?? []).some((a) => /\*(?!S-1-5)/.test(a) || /\/reset$/.test(a) && /\*/.test(a)), false) }
  // seal: the only issuer entry is READ; nothing grants MODIFY, FULL or WRITE after the key exists
  assert.equal(seal.steps.flatMap((s) => s.run ?? []).filter((x) => /dh3-iss-orch/.test(x)).join(), 'dh3-iss-orch:(OI)(CI)R', 'the only issuer entry of the seal plan is READ')
  assert.equal(prepare.steps.flatMap((s) => s.run ?? []).filter((x) => /dh3-iss-orch/.test(x)).join(), 'dh3-iss-orch:(OI)(CI)M', 'prepare gives the issuer MODIFY, never full control')
  for (const p of [prepare, seal]) { assert.ok(p.steps.some((s) => s.run && JSON.stringify(s.run) === JSON.stringify(deny.run)), `${p.phase}: the controller deny`); for (const s of p.steps) if (s.run?.some((x) => /^\/grant/.test(x))) assert.ok(!s.run.some((x) => /dh3-controller/.test(x)), `${p.phase}: no grant names the controller`) }
  assert.equal(JSON.stringify([prepare, seal]).match(/ipc/i), null)
  // refusals
  assert.deepEqual(plan({ ipcDir: 'D:\\dh3\\ipc' }), { ok: false, code: 'ACL.IPC_DIR_RETIRED' }); assert.deepEqual(plan({ ipcDir: undefined }), { ok: false, code: 'ACL.IPC_DIR_RETIRED' }, 'the option itself, whatever its value'); assert.deepEqual(plan({ ipcDir: 'x', other: 1 }), { ok: false, code: 'ACL.IPC_DIR_RETIRED' })
  assert.deepEqual(plan({ other: 1 }), { ok: false, code: 'ACL.UNKNOWN_OPTION' }); assert.deepEqual(plan({ extraGrant: 'x' }), { ok: false, code: 'ACL.UNKNOWN_OPTION' })
  for (const phase of [undefined, null, '', 'both', 'Prepare', 'SEAL', 'prepare ', 7]) assert.deepEqual(plan({ phase }), { ok: false, code: 'ACL.PHASE_REQUIRED' }, String(phase)); assert.deepEqual(aclPlan({ keyDir: K, keyId: 'abc', issuerAccount: 'a', controllerAccount: 'b' }), { ok: false, code: 'ACL.PHASE_REQUIRED' }); assert.deepEqual(aclPlan(), { ok: false, code: 'ACL.PHASE_REQUIRED' })
  assert.deepEqual([...ACL_PHASES], ['prepare', 'seal'])
  for (const keyId of [undefined, null, '', 'ab', 'A', '../x', 'a/b', 'a\\b', 'con', 'nul.x', 'x'.repeat(65), 7]) assert.deepEqual(plan({ keyId }), { ok: false, code: 'ACL.BAD_KEY_ID' }, `keyId ${JSON.stringify(keyId)}`)
  assert.deepEqual(aclPlan({ keyDir: K, issuerAccount: 'a', controllerAccount: 'b', phase: 'seal' }), { ok: false, code: 'ACL.BAD_KEY_ID' }, 'the key id is REQUIRED')
  for (const keyDir of ['keys', '.\\keys', 'D:keys', '\\keys', '\\\\host\\share\\k', '\\\\?\\D:\\k', '\\\\.\\D:\\k', 'D:\\', 'D:/a/b', 'D:\\a"b', 'D:\\a;calc', 'D:\\a|b', 'D:\\a*', 'D:\\a?', 'D:\\a<b', 'D:\\a>b', 'D:\\a\\..\\b', 'D:\\a\\.\\b', 'D:\\a:b', 'D:\\a\\\u0001',
    'D:\\%TEMP%\\k', 'D:\\a%b', 'D:\\a$b', 'D:\\$env\\k', 'D:\\a!b', 'D:\\a^b', 'D:\\a&b', "D:\\a'b", 'D:\\a`b', 'D:\\a,b', 'D:\\a[b]', 'D:\\a{b}', 'D:\\a~b@c', 'D:\\a=b', 'D:\\a+b', 'D:\\a\\b.', 'D:\\a\\b ', 'D:\\a.\\b', 'D:\\a \\b', 'D:\\a\\\\b', 'D:\\a\\b\\', 'D:\\é', `D:\\${'x'.repeat(240)}`, '', null, undefined, 7, ['D:\\k']])
    assert.deepEqual(plan({ keyDir }), { ok: false, code: 'ACL.BAD_DIRECTORY' }, JSON.stringify(keyDir))
  for (const keyDir of ['D:\\k', 'd:\\dh3\\keys', 'D:\\Program Files\\PatelRep\\dh3-keys\\acct-1', 'D:\\a (b)\\c.d_e-f']) assert.equal(plan({ keyDir }).ok, true, keyDir)
  for (const bad of ['x"; calc', 'a b', '', 'a;b', 'a&b', 'x'.repeat(65), '*S-1-5-32-544', null, undefined]) { assert.deepEqual(plan({ issuerAccount: bad }), { ok: false, code: 'ACL.BAD_ACCOUNT' }, `issuer ${String(bad)}`); assert.deepEqual(plan({ controllerAccount: bad }), { ok: false, code: 'ACL.BAD_ACCOUNT' }, `controller ${String(bad)}`) }
  assert.deepEqual(plan({ issuerAccount: 'Dh3-Iss', controllerAccount: 'dh3-iss' }), { ok: false, code: 'ACL.ISSUER_AND_CONTROLLER_MUST_DIFFER' }, 'case-insensitive'); assert.deepEqual(plan({ issuerAccount: 'same', controllerAccount: 'same', phase: 'seal' }), { ok: false, code: 'ACL.ISSUER_AND_CONTROLLER_MUST_DIFFER' })
  assert.match(prepare.note, /cannot prove Windows enforced/); assert.match(seal.note, /cannot prove Windows enforced/)
})
