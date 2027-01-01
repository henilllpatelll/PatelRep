// Developer Harness V3 (native helpers, review M4) — the LAUNCH CHECK: a helper pinned by a real policy runs only from the owner-installed location with a clean ACL, on every call; a copy of such a pin is
// recognized by value; a test-root pin keeps the plain checks. Hermetic: the Windows facts (platform, install root, reparse test, ACL reader, clock) are injected; the default verifier is exercised through a real
// policy authority and refuses on any host (no helper is ever started here).
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { ADMIN_SIDS } from '../authority/trust-root.mjs'
import { ACL_PASS_TTL_MS, NATIVE_HELPER_FILES, createPinVerifier, installChain, nativeInstallRoot, verifyPinnedHelper } from '../orchestrator/exclusion/native-helper-driver.mjs'
import { isInstallRequiredPin, liveAuthorityFromPolicy, nativeHelperPin, rootRequiresInstalledHelpers } from '../orchestrator/live/policy-authority.mjs'
import { makeSignedPolicy } from './support/signed-policy.mjs'

const sha = (b) => createHash('sha256').update(b).digest('hex')
const VERSION = 'a'.repeat(40)
const ADMIN = ADMIN_SIDS[0]; const USER = 'S-1-5-21-1000-2000-3000-1001'
const aclItem = (p, over = {}) => ({ path: p, reparse: false, owner: ADMIN, aces: [{ sid: ADMIN, allow: true, rights: 0x1f01ff, inherit_only: false }], ...over })

/** An installed-looking tree under a temp directory, a counting ACL collector, a movable clock and a verifier wired to them. */
function world({ installRequired = () => true, collect = null, platform = 'win32', noReparse = () => true } = {}) {
  const base = mkdtempSync(path.join(os.tmpdir(), 'v3z-launch-')); const root = path.join(base, 'PatelRep', 'dh3-native'); const dir = path.join(root, VERSION); mkdirSync(dir, { recursive: true })
  const file = path.join(dir, NATIVE_HELPER_FILES[2]); const bytes = Buffer.from('helper bytes'); writeFileSync(file, bytes)
  const w = { base, root, dir, file, bytes, pin: { path: file, sha256: sha(bytes) }, collected: [], clock: 1_000_000 }
  const defaultCollect = (paths) => { w.collected.push(paths); return { user_sid: USER, items: paths.map((p) => aclItem(p)) } }
  w.verify = createPinVerifier({ installRequired, host: () => ({ platform, installRoot: root, api: path, local: () => true, noReparse, collect: collect ?? defaultCollect, now: () => w.clock }) })
  w.cleanup = () => rmSync(base, { recursive: true, force: true })
  return w
}

test('launch check layout: exactly <install root>\\<40-hex version>\\<one of the three helper names> (case-insensitive prefix) is accepted and yields the chain up to PatelRep', () => {
  const root = 'C:\\Program Files\\PatelRep\\dh3-native'; const f = (rel) => `${root}\\${rel}`
  assert.deepEqual(installChain(f(`${VERSION}\\dh3-job-helper.exe`), root), [f(`${VERSION}\\dh3-job-helper.exe`), f(VERSION), root, 'C:\\Program Files\\PatelRep'])
  assert.notEqual(installChain(`c:\\PROGRAM FILES\\patelrep\\DH3-NATIVE\\${VERSION}\\DH3-PIPE-HELPER.EXE`, root), null, 'Windows paths are case-insensitive')
  for (const [name, p] of [['another directory', 'C:\\Users\\x\\dh3-native\\' + VERSION + '\\dh3-job-helper.exe'], ['the root itself', root], ['no version directory', f('dh3-job-helper.exe')], ['a nested file', f(`${VERSION}\\sub\\dh3-job-helper.exe`)],
    ['a version that is not a full sha', f('abc\\dh3-job-helper.exe')], ['an upper-case version', f(`${VERSION.toUpperCase()}\\dh3-job-helper.exe`)], ['an unnamed helper', f(`${VERSION}\\other.exe`)], ['a sibling of the root with the same prefix', `${root}-evil\\${VERSION}\\dh3-job-helper.exe`],
    ['a traversal', f(`${VERSION}\\..\\${VERSION}\\dh3-job-helper.exe`)], ['forward slashes', `C:/Program Files/PatelRep/dh3-native/${VERSION}/dh3-job-helper.exe`], ['a UNC path', `\\\\host\\share\\PatelRep\\dh3-native\\${VERSION}\\dh3-job-helper.exe`], ['an empty version', f('\\dh3-job-helper.exe')]]) assert.equal(installChain(p, root), null, name)
  assert.equal(installChain(f(`${VERSION}\\dh3-job-helper.exe`), '\\\\host\\share'), null, 'a root that is not a local drive path'); assert.equal(installChain(undefined, root), null); assert.equal(installChain(f(`${VERSION}\\dh3-job-helper.exe`), undefined), null)
  assert.equal(nativeInstallRoot({ ProgramFiles: 'D:\\Programs' }), 'D:\\Programs\\PatelRep\\dh3-native'); assert.equal(nativeInstallRoot({}), 'C:\\Program Files\\PatelRep\\dh3-native')
})

test('launch check: a marked pin passes only when the platform, layout, link count, reparse test and ACL of the whole chain are right, with a fixed refusal code for each', () => {
  const w = world()
  try {
    assert.deepEqual(w.verify(w.pin), { ok: true, path: w.file, sha256: w.pin.sha256 })
    assert.deepEqual(w.collected, [[w.file, w.dir, w.root, path.dirname(w.root)]], 'the file, the version directory, dh3-native and PatelRep, in that order')
  } finally { w.cleanup() }
  const refused = (name, make, want, detail) => { const w2 = world(make.world ?? {}); try { make.setup?.(w2); const r = w2.verify(make.pin?.(w2) ?? w2.pin); assert.equal(r.ok, false, name); assert.equal(r.code, want, name); if (detail) assert.match(r.detail, detail, name) } finally { w2.cleanup() } }
  refused('not Windows', { world: { platform: 'linux' } }, 'NATIVE.HELPER_INSTALL_PLATFORM')
  refused('outside the install root', { pin: (x) => { const p = path.join(x.base, 'elsewhere.exe'); writeFileSync(p, x.bytes); return { path: p, sha256: x.pin.sha256 } } }, 'NATIVE.HELPER_NOT_INSTALLED')
  refused('a name that is not one of the three', { pin: (x) => { const p = path.join(x.dir, 'dh3-other.exe'); writeFileSync(p, x.bytes); return { path: p, sha256: x.pin.sha256 } } }, 'NATIVE.HELPER_NOT_INSTALLED')
  refused('missing', { setup: (x) => rmSync(x.file) }, 'NATIVE.HELPER_MISSING')
  refused('a directory', { setup: (x) => { rmSync(x.file); mkdirSync(x.file) } }, 'NATIVE.HELPER_NOT_REGULAR_FILE')
  refused('a reparse point on the way', { world: { noReparse: () => false } }, 'NATIVE.HELPER_INSTALL_REPARSE')
  refused('a hard link', { setup: (x) => linkSync(x.file, path.join(x.base, 'other-name')) }, 'NATIVE.HELPER_INSTALL_MULTIPLE_LINKS')
  refused('ACL unreadable', { world: { collect: () => null } }, 'NATIVE.HELPER_INSTALL_ACL_UNREADABLE')
  refused('ACL not an object with items', { world: { collect: () => ({ user_sid: USER }) } }, 'NATIVE.HELPER_INSTALL_ACL_UNREADABLE')
  refused('ACL facts for fewer paths', { world: { collect: (ps) => ({ user_sid: USER, items: ps.slice(1).map((p) => aclItem(p)) }) } }, 'NATIVE.HELPER_INSTALL_ACL_UNREADABLE')
  refused('ACL facts for other paths', { world: { collect: (ps) => ({ user_sid: USER, items: ps.map((p) => aclItem(`${p}-x`)) }) } }, 'NATIVE.HELPER_INSTALL_ACL_UNREADABLE')
  refused('ACL facts in another order', { world: { collect: (ps) => ({ user_sid: USER, items: ps.map((p) => aclItem(p)).reverse() }) } }, 'NATIVE.HELPER_INSTALL_ACL_UNREADABLE')
  refused('a user owns the file', { world: { collect: (ps) => ({ user_sid: USER, items: ps.map((p, i) => aclItem(p, i === 0 ? { owner: USER } : {})) }) } }, 'NATIVE.HELPER_INSTALL_ACL_UNSAFE', /^ACL\.OWNER_NOT_ADMIN:/)
  refused('a user may write PatelRep', { world: { collect: (ps) => ({ user_sid: USER, items: ps.map((p, i) => aclItem(p, i === 3 ? { aces: [{ sid: USER, allow: true, rights: 0x2, inherit_only: false }] } : {})) }) } }, 'NATIVE.HELPER_INSTALL_ACL_UNSAFE', /^ACL\.NON_ADMIN_WRITE:/)
  refused('a reparse point reported by the collector', { world: { collect: (ps) => ({ user_sid: USER, items: ps.map((p, i) => aclItem(p, i === 1 ? { reparse: true } : {})) }) } }, 'NATIVE.HELPER_INSTALL_ACL_UNSAFE', /^ACL\.REPARSE_POINT:/)
  refused('a malformed ACL record', { world: { collect: (ps) => ({ user_sid: USER, items: ps.map((p) => ({ path: p })) }) } }, 'NATIVE.HELPER_INSTALL_ACL_UNSAFE', /^ACL\.MALFORMED_RECORD:/)
  refused('a changed byte', { setup: (x) => writeFileSync(x.file, Buffer.from('helper bytez')) }, 'NATIVE.HELPER_DIGEST_MISMATCH')
})

test('launch check: a passed ACL read is cached per file identity for a bounded time, the digest is checked on every call, and a replaced file or an expired entry is read again', () => {
  const w = world()
  try {
    assert.equal(w.verify(w.pin).ok, true); assert.equal(w.verify(w.pin).ok, true); assert.equal(w.collected.length, 1, 'the second call within the lifetime uses the cached ACL result')
    assert.equal(w.verify({ path: w.file, sha256: 'f'.repeat(64) }).code, 'NATIVE.HELPER_DIGEST_MISMATCH', 'the digest is never cached'); assert.equal(w.collected.length, 1)
    w.clock += ACL_PASS_TTL_MS - 1; assert.equal(w.verify(w.pin).ok, true); assert.equal(w.collected.length, 1)
    w.clock += 2; assert.equal(w.verify(w.pin).ok, true); assert.equal(w.collected.length, 2, 'an expired entry is read again')
    const later = new Date(Date.now() + 5000); writeFileSync(w.file, w.bytes); utimesSync(w.file, later, later); assert.equal(w.verify(w.pin).ok, true); assert.equal(w.collected.length, 3, 'a rewritten file (new mtime/ctime) is read again')
  } finally { w.cleanup() }
  const bad = world({ collect: () => null })
  try { assert.equal(bad.verify(bad.pin).ok, false); assert.equal(bad.verify(bad.pin).ok, false); assert.equal(bad.verify({ ...bad.pin }).code, 'NATIVE.HELPER_INSTALL_ACL_UNREADABLE', 'a failure is never cached') } finally { bad.cleanup() }
})

test('launch check: an unmarked pin keeps exactly the plain checks and never reads an ACL', () => {
  const w = world({ installRequired: () => false, platform: 'linux' })
  try {
    assert.equal(w.verify(w.pin).ok, true); assert.equal(w.collected.length, 0)
    const other = path.join(w.base, 'anywhere.exe'); writeFileSync(other, w.bytes); assert.equal(w.verify({ path: other, sha256: w.pin.sha256 }).ok, true, 'a test pin may live anywhere')
    assert.equal(w.verify({ path: w.file, sha256: 'f'.repeat(64) }).code, 'NATIVE.HELPER_DIGEST_MISMATCH'); assert.equal(w.verify({ path: w.file }).code, 'NATIVE.HELPER_UNPINNED'); assert.equal(w.verify({ path: 'relative', sha256: w.pin.sha256 }).code, 'NATIVE.HELPER_PATH_NOT_ABSOLUTE')
  } finally { w.cleanup() }
  assert.equal(typeof verifyPinnedHelper, 'function'); assert.equal(verifyPinnedHelper.length, 1, 'the signature is unchanged: one pin')
})

test('launch check marks: a policy under a non-test root marks its helper digests, a test root does not unless asked, and a copy of a marked pin stays marked', () => {
  for (const [k, want] of [['owner-root-1', true], ['test-owner-root-1', false], ['Test-root', true], ['', true], [undefined, true], [null, true], [7, true], ['xtest-1', true]]) assert.equal(rootRequiresInstalledHelpers(k), want, String(k))
  const work = mkdtempSync(path.join(os.tmpdir(), 'v3z-marks-'))
  try {
    const mk = (label, over = {}) => { const files = {}; for (const id of ['exclusion', 'pipe']) { const p = path.join(work, `${label}-${id}.exe`); const b = Buffer.from(`${label} ${id}`); writeFileSync(p, b); files[id] = { path: p, sha256: sha(b) } }
      const s = makeSignedPolicy({ edit: (la) => { la.native_helpers.exclusion = { ...files.exclusion }; la.native_helpers.pipe = { ...files.pipe } } }); assert.ok(s.policy, s.problems?.join()); return { files, A: liveAuthorityFromPolicy(s.policy, over) } }
    const plain = mk('plain'); assert.equal(plain.A.ok, true)
    for (const id of ['exclusion', 'pipe']) assert.equal(isInstallRequiredPin(nativeHelperPin(plain.A.authority, id)), false, `a test-root pin is not marked: ${id}`)
    assert.equal(verifyPinnedHelper(nativeHelperPin(plain.A.authority, 'pipe')).ok, true, 'and runs from any path, as before')
    const strict = mk('strict', { requireInstalledHelpers: true }); assert.equal(strict.A.ok, true)
    for (const id of ['job', 'exclusion', 'pipe']) assert.equal(isInstallRequiredPin(nativeHelperPin(strict.A.authority, id)), true, `marked on request: ${id}`)
    const pin = nativeHelperPin(strict.A.authority, 'pipe')
    const copies = { 'a frozen pin': pin, 'a spread copy': { ...pin }, 'a structured clone': structuredClone(pin), 'a JSON round trip': JSON.parse(JSON.stringify(pin)), 'the digest pinned at another path': { path: path.join(work, 'copied.exe'), sha256: pin.sha256 } }
    const expected = process.platform === 'win32' ? 'NATIVE.HELPER_NOT_INSTALLED' : 'NATIVE.HELPER_INSTALL_PLATFORM'
    for (const [name, c] of Object.entries(copies)) { assert.equal(isInstallRequiredPin(c), true, name); const r = verifyPinnedHelper(c); assert.equal(r.ok, false, name); assert.equal(r.code, expected, `${name}: refused by the launch check, not by anything else`) }
    assert.equal(isInstallRequiredPin({ path: pin.path, sha256: 'e'.repeat(64) }), false, 'a pin for a different program is not a real-policy pin'); assert.equal(isInstallRequiredPin(null), false); assert.equal(isInstallRequiredPin('x'), false); assert.equal(isInstallRequiredPin({ sha256: 5 }), false)
    const dflt = makeSignedPolicy({}); assert.equal(liveAuthorityFromPolicy(dflt.policy, { requireInstalledHelpers: false }).ok, true); assert.equal(isInstallRequiredPin({ path: 'x', sha256: '7'.repeat(64) }), false, 'false never loosens: a test root without the request is unmarked')
  } finally { rmSync(work, { recursive: true, force: true }) }
})

// ---- static guards on the source (review M-1, L-5)
const V3_ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '..')
const walk = (dir, out = []) => { for (const e of readdirSync(dir, { withFileTypes: true })) { if (['node_modules', '.git', '.venv'].includes(e.name)) continue; const p = path.join(dir, e.name); if (e.isDirectory()) walk(p, out); else if (/\.(mjs|js|cjs)$/.test(e.name)) out.push(p) } return out }

test('static: the helper digests of a real-root policy are recorded by exactly one statement, after every refusal and before the authority exists, decided by the signing key id', () => {
  const src = readFileSync(path.join(V3_ROOT, 'orchestrator', 'live', 'policy-authority.mjs'), 'utf8')
  const stmt = "if (requireInstalledHelpers === true || rootRequiresInstalledHelpers(policy.signed.key_id)) for (const h of Object.values(la.native_helpers)) REAL_HELPER_DIGESTS.add(h.sha256)"
  assert.equal(src.split(stmt).length - 1, 1, 'the exact production statement, once')
  const at = src.indexOf(stmt); assert.ok(src.indexOf("if (problems.length) return { ok: false, problems: [...new Set(problems)] }") < at, 'after the refusals'); assert.ok(at < src.indexOf('AUTHORITIES.add(authority)'), 'before the authority is published')
  assert.equal((src.match(/REAL_HELPER_DIGESTS\.add\(/g) ?? []).length, 1, 'no other writer of the registry'); assert.equal((src.match(/\brootRequiresInstalledHelpers\b/g) ?? []).length, 3, 'the predicate is defined once and used twice: here and for the milestone ceiling (tests/v4c-milestone-callers.test.mjs)')
  assert.match(src, /export const rootRequiresInstalledHelpers = \(keyId\) => !\(typeof keyId === 'string' && keyId\.startsWith\('test-'\)\)/, 'the exact predicate')
  assert.doesNotMatch(src, /REAL_HELPER_DIGESTS\.(delete|clear)\(/, 'nothing removes a mark')
})

test('static: only the driver itself (and tests) can build a pin verifier, so nothing outside the tests can choose which pins skip the launch check', () => {
  const repoScripts = path.resolve(V3_ROOT, '..'); const testTree = path.join(V3_ROOT, 'tests') + path.sep
  const files = walk(repoScripts).filter((f) => !f.startsWith(testTree) && !/[\\/]ops[\\/]sim[\\/]mutations-[a-z0-9]+\.mjs$/.test(f)); /* mutation tuples are DATA (text that is replaced in a disposable copy), never imported */ assert.ok(files.length > 100, `scanned ${files.length} files`)
  const users = files.filter((f) => /\bcreatePinVerifier\b/.test(readFileSync(f, 'utf8'))).map((f) => path.relative(V3_ROOT, f).split(path.sep).join('/'))
  assert.deepEqual(users, ['orchestrator/exclusion/native-helper-driver.mjs'], 'only the module that defines it names it')
  for (const f of files) { const code = readFileSync(f, 'utf8'); if (f.endsWith(path.join('exclusion', 'native-helper-driver.mjs'))) continue
    assert.doesNotMatch(code, /import\s*\*\s*as\s+\w+\s+from\s*['"][^'"]*native-helper-driver/, `${f}: a namespace import of the driver`); assert.doesNotMatch(code, /\bimport\s*\([^)]*native-helper-driver/, `${f}: a dynamic import of the driver`)
    assert.doesNotMatch(code, /export\s*(\*|\{[^}]*\})\s*(as\s+\w+\s*)?from\s*['"][^'"]*native-helper-driver/, `${f}: a re-export of the driver`) }
})

test('launch check: a planted ProgramFiles value can only cause a refusal, never make another location acceptable', () => {
  const real = `C:\\Program Files\\PatelRep\\dh3-native\\${VERSION}\\dh3-pipe-helper.exe`; const planted = nativeInstallRoot({ ProgramFiles: 'D:\\Planted' })
  assert.equal(planted, 'D:\\Planted\\PatelRep\\dh3-native'); assert.equal(installChain(real, planted), null, 'the policy-named path is not under the planted root: refused')
  assert.equal(installChain(`D:\\Planted\\PatelRep\\dh3-native\\${VERSION}\\dh3-pipe-helper.exe`, nativeInstallRoot({})), null, 'and a file under the planted root is not accepted by the real root')
  const w = world(); try { const r = createPinVerifier({ installRequired: () => true, host: () => ({ platform: 'win32', installRoot: planted, api: path, local: () => true, noReparse: () => true, collect: () => null, now: () => 0 }) })(w.pin); assert.equal(r.code, 'NATIVE.HELPER_NOT_INSTALLED') } finally { w.cleanup() }
})
