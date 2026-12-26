// Developer Harness V3 (update B, part 2): ops/custody/authority-keygen.mjs, the key generator of the three live authorities. ACL and account facts are injected and every key is disposable, in a temp directory; nothing
// here proves that Windows enforced an ACL or that the accounts exist (gate G-ISSUER-ACCOUNTS).
import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { createPrivateKey, createPublicKey } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { trustRootFingerprint } from '../authority/trust-root.mjs'
import { AUTHORITY_ROLES, generateAuthorityKey, run, runningAccount } from '../ops/custody/authority-keygen.mjs'
import { sealCheckProblems } from '../orchestrator/issuer/key-custody.mjs'

const V3 = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const tmp = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), 'dh3-authority-key-'))); after(() => rmSync(tmp, { recursive: true, force: true }))
let n = 0; const fresh = () => { const d = path.join(tmp, `d${n++}`); mkdirSync(d); return d }
const ADMIN = 'S-1-5-32-544'; const ME = 'S-1-5-21-1000-2000-3000-1010'; const OTHER = 'S-1-5-21-1000-2000-3000-1011'
const ACCOUNT = { generation: 'dh3-iss-generation', restore_admission: 'dh3-iss-restore', revocation: 'dh3-iss-revocation' }
const ace = (sid) => ({ sid, allow: true, rights: 0x1301bf, inherit_only: false })
const facts = (over = {}, dir = {}) => ({ user_sid: ME, items: [{ path: 'K:\\keys\\x', reparse: false, owner: ADMIN, aces: [ace(ADMIN), ace(ME)], ...dir }], ...over })
const who = (role, over = {}) => ({ sid: ME, name: `HOST-1\\${ACCOUNT[role]}`, machine: 'HOST-1', ...over })
const seams = (role, over = {}) => ({ platform: 'win32', keyDirAcl: () => facts(), account: () => who(role), ...over })
const gen = (role, keyDir, over = {}) => generateAuthorityKey({ role, keyId: 'auth-real-1', keyDir, ...seams(role), ...over })
const cli = (argv, s) => { const out = []; const err = []; const code = run({ argv, stdout: { write: (x) => out.push(x) }, stderr: { write: (x) => err.push(x) } }, s); return { code, out: out.join(''), err: err.join('') } }
const args = (role, dir, id = 'auth-real-1') => ['generate', '--role', role, '--key-id', id, '--key-dir', dir]

test('authority-keygen: each role gets one key in the prepared directory and its own fragment of live_authority, public half only', () => {
  const shape = { generation: (k) => ({ generation_authority: k }), restore_admission: (k) => ({ restore_admission_authority: k }), revocation: (k) => ({ revocation_authority: { keys: [k] } }) }
  assert.deepEqual(Object.keys(AUTHORITY_ROLES).sort(), Object.keys(shape).sort()); const seen = new Set()
  for (const role of Object.keys(shape)) {
    const dir = fresh(); const r = cli(args(role, dir), seams(role)); assert.equal(r.code, 0, r.err)
    assert.deepEqual(readdirSync(dir), ['auth-real-1.pem']); assert.deepEqual(sealCheckProblems(dir, 'auth-real-1'), [], 'the seal check of the ceremony accepts the result')
    const pem = readFileSync(path.join(dir, 'auth-real-1.pem'), 'utf8'); const spki = createPublicKey(createPrivateKey(pem)).export({ type: 'spki', format: 'der' }).toString('base64')
    assert.deepEqual(JSON.parse(r.out), shape[role]({ key_id: 'auth-real-1', spki }), `${role}: the printed public half belongs to the written key`); assert.ok(r.err.includes(`KEY FINGERPRINT ${trustRootFingerprint(spki)} `), 'the fingerprint of the same key')
    const secret = pem.split('\n')[1]; assert.ok(secret.length > 40); for (const t of [r.out, r.err]) { assert.ok(!t.includes(secret)); assert.ok(!t.includes('PRIVATE')) }
    seen.add(spki)
  }
  assert.equal(seen.size, 3, 'three different keys')
})

test('authority-keygen: only the role\'s own local account may generate its key; an unknown or contradicting account refuses and nothing is written', () => {
  const cases = [
    ['another authority\'s account', 'generation', { name: 'HOST-1\\dh3-iss-restore' }, 'KEY.NOT_THE_ACCOUNT_OF_THIS_ROLE'], ['restore key as the revocation account', 'restore_admission', { name: 'HOST-1\\dh3-iss-revocation' }, 'KEY.NOT_THE_ACCOUNT_OF_THIS_ROLE'],
    ['the owner', 'revocation', { name: 'HOST-1\\owner' }, 'KEY.NOT_THE_ACCOUNT_OF_THIS_ROLE'], ['an administrator', 'revocation', { name: 'HOST-1\\dh3-admin' }, 'KEY.NOT_THE_ACCOUNT_OF_THIS_ROLE'], ['the controller', 'generation', { name: 'HOST-1\\dh3-controller' }, 'KEY.NOT_THE_ACCOUNT_OF_THIS_ROLE'],
    ['the same name in a domain', 'generation', { name: 'CORP\\dh3-iss-generation' }, 'KEY.NOT_THE_ACCOUNT_OF_THIS_ROLE'], ['a name without a machine', 'generation', { name: 'dh3-iss-generation' }, 'KEY.NOT_THE_ACCOUNT_OF_THIS_ROLE'],
    ['a name read for another SID', 'generation', { sid: OTHER }, 'KEY.ACCOUNT_UNKNOWN'], ['no name', 'generation', { name: undefined }, 'KEY.ACCOUNT_UNKNOWN'], ['no machine', 'generation', { name: '\\dh3-iss-generation', machine: '' }, 'KEY.ACCOUNT_UNKNOWN']]
  for (const [name, role, over, code] of cases) { const d = fresh(); assert.deepEqual(gen(role, d, { account: () => who(role, over) }), { ok: false, code }, name); assert.deepEqual(readdirSync(d), [], `${name}: nothing written`) }
  for (const account of [() => null, () => undefined, () => { throw new Error('boom') }]) { const d = fresh(); assert.deepEqual(gen('generation', d, { account }), { ok: false, code: 'KEY.ACCOUNT_UNKNOWN' }); assert.deepEqual(readdirSync(d), []) }
  assert.equal(gen('generation', fresh(), { account: () => who('generation', { name: 'host-1\\DH3-ISS-Generation' }) }).ok, true, 'Windows account names have no case')
})

test('authority-keygen: every other refusal comes before the key: role, key id, place, platform, a directory that is not empty or not prepared, and its ACL', () => {
  for (const role of ['orchestrator', 'delivery_verifier', 'owner', 'issuer_generation', 'constructor', '', undefined]) { const d = fresh(); assert.deepEqual(gen('generation', d, { role }), { ok: false, code: 'KEY.ROLE_NOT_AN_AUTHORITY' }, String(role)); assert.deepEqual(readdirSync(d), []) }
  for (const keyId of ['test-gen', '../x', 'con', 'A', '', undefined]) { const d = fresh(); assert.deepEqual(gen('generation', d, { keyId }), { ok: false, code: 'KEY.BAD_KEY_ID_OR_TEST_PREFIX' }, String(keyId)); assert.deepEqual(readdirSync(d), []) }
  { const d = fresh(); assert.equal(gen('generation', d, { forbiddenRoots: [tmp] }).code, 'KEY.DIRECTORY_INSIDE_FORBIDDEN_ROOT'); assert.equal(gen('generation', d, { platform: 'linux' }).code, 'KEY.REAL_KEY_REQUIRES_WINDOWS'); assert.deepEqual(readdirSync(d), []) }
  { const gone = path.join(tmp, 'gone'); assert.equal(gen('generation', gone).code, 'KEY.DIRECTORY_NOT_PREPARED'); assert.equal(existsSync(gone), false, 'the directory is never created') }
  { const d = fresh(); writeFileSync(path.join(d, 'other.pem'), 'x'); assert.equal(gen('generation', d).code, 'KEY.DIRECTORY_NOT_EMPTY'); assert.deepEqual(readdirSync(d), ['other.pem']) }
  { const d = fresh(); assert.equal(gen('revocation', d).ok, true); const before = readFileSync(path.join(d, 'auth-real-1.pem'), 'utf8'); for (const keyId of ['auth-real-1', 'auth-real-2']) assert.equal(gen('revocation', d, { keyId }).code, 'KEY.DIRECTORY_NOT_EMPTY', 'one key per directory, never replaced'); assert.equal(readFileSync(path.join(d, 'auth-real-1.pem'), 'utf8'), before) }
  const acl = [['owned by the account itself', facts({}, { owner: ME }), /^KEY\.DIRECTORY_ACL:ACL\.OWNER_NOT_ADMIN:/], ['readable by another account', facts({}, { aces: [ace(ADMIN), ace(ME), ace(OTHER)] }), /^KEY\.DIRECTORY_ACL:ACL\.FOREIGN_ACCESS:/],
    ['an ancestor others can write', facts({ items: [...facts().items, { path: 'K:\\keys', reparse: false, owner: ADMIN, aces: [ace(OTHER)] }] }), /^KEY\.DIRECTORY_ACL:ANCESTOR\.ACL\.NON_ADMIN_WRITE:/], ['no facts', null, /^KEY\.DIRECTORY_ACL_UNREADABLE$/]]
  for (const [name, f, re] of acl) { const d = fresh(); const r = gen('generation', d, { keyDirAcl: () => f }); assert.equal(r.ok, false, name); assert.match(r.code, re, name); assert.deepEqual(readdirSync(d), [], name) }
  { const d = fresh(); assert.equal(gen('generation', d, { keyDirAcl: () => { throw new Error('boom') } }).code, 'KEY.DIRECTORY_ACL_UNREADABLE'); assert.deepEqual(readdirSync(d), []) }
  { const d = fresh(); const r = gen('generation', d, { account: () => { writeFileSync(path.join(d, 'auth-real-1.pem'), 'planted'); return who('generation') } }); assert.deepEqual(r, { ok: false, code: 'KEY.WRITE_FAILED:EEXIST' }, 'a file that appears after the check is never replaced'); assert.equal(readFileSync(path.join(d, 'auth-real-1.pem'), 'utf8'), 'planted') }
})

test('authority-keygen command line: exact options, never inside a repository or this code tree, no option for a test seam, and nothing on stdout when it refuses', () => {
  const d = fresh(); const repo = fresh(); mkdirSync(path.join(repo, '.git')); mkdirSync(path.join(repo, 'keys'))
  const usage = [[], ['generate'], ['plan', ...args('generation', d).slice(1)], args('generation', 'relative'), [...args('generation', d), '--force', 'x'], [...args('generation', d), '--role', 'revocation'], [...args('generation', d), '--platform', 'win32'], args('generation', d).slice(0, -1), args('generation', `${d}\0`)]
  for (const a of usage) { const r = cli(a, seams('generation')); assert.equal(r.code, 2, a.join(' ')); assert.equal(r.err, 'REFUSED AUTHORITY_KEYGEN.USAGE\n'); assert.equal(r.out, '') }
  { const r = cli(args('generation', path.join(repo, 'keys')), seams('generation')); assert.equal(r.code, 3); assert.equal(r.err, 'REFUSED AUTHORITY_KEYGEN.KEY_DIR_IN_REPOSITORY\n'); assert.equal(r.out, ''); assert.deepEqual(readdirSync(path.join(repo, 'keys')), []) }
  { const r = cli(args('generation', path.join(V3, 'ops', 'custody')), seams('generation')); assert.equal(r.code, 3); assert.equal(r.out, ''); assert.match(r.err, /KEY_DIR_IN_REPOSITORY|KEY\.DIRECTORY_INSIDE_FORBIDDEN_ROOT/) }
  // as the program runs it, without seams: this account is not an authority and this directory is not a prepared one
  { const r = cli(args('generation', d)); assert.equal(r.code, 3); assert.equal(r.out, ''); assert.match(r.err, process.platform === 'win32' ? /REFUSED AUTHORITY_KEYGEN\.KEY\.DIRECTORY_ACL/ : /REFUSED AUTHORITY_KEYGEN\.KEY\.REAL_KEY_REQUIRES_WINDOWS/) }
  assert.deepEqual(readdirSync(d), [])
  const text = readFileSync(path.join(V3, 'ops/custody/authority-keygen.mjs'), 'utf8'); assert.equal(text.match(/\brun\(\{[^\n]*/g).at(-1).startsWith('run({ argv: process.argv.slice(2), stdout: process.stdout, stderr: process.stderr }) }'), true, 'the program passes no seam')
})

test('authority-keygen runningAccount: on Windows the name, the machine and the SID come from the process token', { skip: process.platform !== 'win32' && 'Windows only' }, () => {
  const w = runningAccount(); assert.deepEqual(Object.keys(w).sort(), ['machine', 'name', 'sid']); assert.match(w.sid, /^S-1-5-/); assert.equal(w.name.split('\\').at(-1).toLowerCase(), os.userInfo().username.toLowerCase()); assert.ok(w.machine.length > 0)
})
