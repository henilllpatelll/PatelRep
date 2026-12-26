// Developer Harness V3 (update B, part 3): infra/init-ledger.mjs, the one-time creation of the controller's ledger. The account, profile and ACL facts are injected and every ledger is disposable; nothing here proves that
// Windows enforced an ACL or that dh3-controller exists.
import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { FULL_CONTROL, GROUP_SIDS, ROOT_RELATIVE, SYSTEM_SID } from '../infra/accounts.mjs'
import { COMPANIONS, createLedger, run } from '../infra/init-ledger.mjs'
import { acquireKernelLock } from '../orchestrator/exclusion/kernel-lock.mjs'
import { GenerationIssuer } from '../orchestrator/issuer/generation-issuer.mjs'
import { Ledger, OWNER_ENFORCEMENT_KEY } from '../orchestrator/ledger/ledger.mjs'
import { openLedgerForStart } from '../orchestrator/recovery.mjs'

const V3 = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const tmp = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), 'dh3-init-ledger-'))); after(() => rmSync(tmp, { recursive: true, force: true }))
// The profiles of these tests lie in the real temp directory, where the tool rightly refuses. This process (one per test file) gets its own temp directory beside them, so the tool's real rule runs in every test.
const temp = path.join(tmp, 'os-temp'); mkdirSync(temp); const setTemp = (d) => { for (const k of ['TEMP', 'TMP', 'TMPDIR']) process.env[k] = d }; setTemp(temp)

const ME = 'S-1-5-21-1000-2000-3000-1010'; const OTHER = 'S-1-5-21-1000-2000-3000-1011'; const ADMIN = GROUP_SIDS.administrators
const ace = (sid) => ({ sid, allow: true, rights: FULL_CONTROL, inherit_only: false })
let n = 0
/** a profile with a prepared root: {profile, dir, file} */
const host = ({ controller = true } = {}) => { const profile = path.join(tmp, `p${n++}`); const dir = path.join(profile, ...ROOT_RELATIVE, 'controller'); mkdirSync(controller ? dir : path.dirname(dir), { recursive: true }); return { profile, dir, file: path.join(dir, 'ledger.sqlite') } }
const collect = (h, over = {}) => ({ running: () => ({ sid: ME, profile_path: h.profile }), who: () => ({ sid: ME, name: 'HOST-1\\dh3-controller', machine: 'HOST-1' }), exists: existsSync, chainOk: () => true,
  acl: (paths) => ({ user_sid: ME, items: paths.map((p) => ({ path: p, reparse: false, owner: ADMIN, aces: [ace(ME), ace(SYSTEM_SID), ace(ADMIN)] })) }), rootFacts: () => ({ protected: true, reparse_below: [], real_path_ok: true }), ...over })
const cli = (argv, seams) => { const out = []; const err = []; const code = run({ argv, stdout: { write: (x) => out.push(x) }, stderr: { write: (x) => err.push(x) } }, seams); return { code, out: out.join(''), err: err.join('') } }
const create = (h, over) => createLedger({ collect: collect(h, over) })

test('init-ledger: one new ledger at the fixed place, its identity alone on stdout, and the first controller start fences exactly this ledger', async () => {
  const h = host(); const r = cli(['create'], { collect: collect(h) }); assert.equal(r.code, 0, r.err)
  assert.match(r.out, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\n$/, 'the form policy-bundle.mjs wants for ledger_identity'); const identity = r.out.trim(); assert.ok(r.err.includes(`LEDGER CREATED ${h.file}\n`))
  assert.deepEqual(readdirSync(h.dir), ['ledger.sqlite'], 'closed: no journal stays'); assert.equal(Ledger.isTempLedgerPath(h.file), false, 'not a fixture ledger')
  { const L = Ledger.open(h.file); try { assert.equal(L.meta('ledger_id'), identity); assert.equal(L.meta(OWNER_ENFORCEMENT_KEY), '1', 'owner enforcement is on from the first open'); assert.equal(L.fenceState().state, 'open', 'never fenced'); assert.equal(L.db.prepare('SELECT COUNT(*) c FROM tasks').get().c, 0) } finally { L.close() } }
  const lock = await acquireKernelLock(`dh3-fixture-${randomBytes(6).toString('hex')}`); assert.equal(lock.ok, true, lock.code)
  try { const s = openLedgerForStart(h.file, { lock, issuer: new GenerationIssuer(), simulated: true }); assert.equal(s.ok, true, s.code); assert.equal(s.ledger.meta('ledger_id'), identity, 'the same identity after the first start'); assert.equal(s.ledger.fenceState().state, 'armed'); s.disarm(); s.ledger.close() } finally { await lock.release() }
  const other = host(); const second = create(other); assert.equal(second.ok, true); assert.notEqual(second.identity, identity, 'every ledger has its own identity')
})

test('init-ledger: only dh3-controller of this machine, and only below its own protected root; nothing is written otherwise', () => {
  const who = (over) => ({ who: () => ({ sid: ME, name: 'HOST-1\\dh3-controller', machine: 'HOST-1', ...over }) }); const stranger = 'LEDGER.NOT_THE_ACCOUNT_OF_THIS_ROLE'
  const acl = (aces, over = {}) => ({ acl: (paths) => ({ user_sid: ME, items: paths.map((p) => ({ path: p, reparse: false, owner: ADMIN, aces })), ...over }) })
  const cases = [['the owner', who({ name: 'HOST-1\\owner' }), stranger], ['an administrator', who({ name: 'HOST-1\\dh3-admin' }), stranger], ['the worker', who({ name: 'HOST-1\\dh3-worker' }), stranger], ['the same name in a domain', who({ name: 'CORP\\dh3-controller' }), stranger],
    ['a name read for another SID', who({ sid: OTHER }), 'LEDGER.ACCOUNT_UNKNOWN'], ['no name', { who: () => null }, 'LEDGER.ACCOUNT_UNKNOWN'], ['a reader that fails', { who: () => { throw new Error('boom') } }, 'LEDGER.ACCOUNT_UNKNOWN'],
    ['no profile', { running: () => null }, 'SERVICE.ROOT_ACCOUNT_UNKNOWN'], ['a profile reader that fails', { running: () => { throw new Error('boom') } }, 'SERVICE.ROOT_UNREADABLE'],
    ['a root another account can reach', acl([ace(ME), ace(SYSTEM_SID), ace(OTHER)]), 'SERVICE.ROOT_GRANTS_OTHER_PRINCIPAL'], ['ACL facts of another account', acl([ace(ME), ace(SYSTEM_SID)], { user_sid: OTHER }), 'SERVICE.ROOT_ACCOUNT_MISMATCH'], ['no ACL facts', { acl: () => null }, 'SERVICE.ROOT_UNREADABLE'],
    ['inherited rights', { rootFacts: () => ({ protected: false, reparse_below: [], real_path_ok: true }) }, 'SERVICE.ROOT_UNSAFE:ROOT.DACL_NOT_PROTECTED'], ['a link on the way', { chainOk: () => false }, 'SERVICE.ROOT_UNSAFE:ROOT.PATH_THROUGH_REPARSE_POINT']]
  for (const [name, over, code] of cases) { const h = host(); const r = cli(['create'], { collect: collect(h, over) }); assert.equal(r.err, `REFUSED INIT_LEDGER.${code}\n`, name); assert.equal(r.code, 3, name); assert.equal(r.out, '', name); assert.deepEqual(readdirSync(h.dir), [], `${name}: nothing written`) }
  { const h = { profile: path.join(tmp, 'nobody') }; assert.deepEqual(create(h), { ok: false, code: 'SERVICE.ROOT_MISSING' }); assert.equal(existsSync(h.profile), false, 'the root is never created') }
  // the rule covers the controller folder itself, not only the root above it
  { const h = host(); const c = collect(h); assert.deepEqual(create(h, { acl: (paths) => { const a = c.acl(paths); a.items.at(-1).aces.push(ace(OTHER)); return a } }), { ok: false, code: 'SERVICE.ROOT_GRANTS_OTHER_PRINCIPAL' }); assert.deepEqual(readdirSync(h.dir), []) }
})

test('init-ledger: an existing ledger, a left-over journal, a linked folder or a temporary place refuses and changes nothing', () => {
  { const h = host(); assert.equal(create(h).ok, true); const before = readFileSync(h.file); assert.deepEqual(create(h), { ok: false, code: 'LEDGER.EXISTS' }, 'never a second ledger'); writeFileSync(`${h.file}-wal`, 'x'); assert.deepEqual(create(h), { ok: false, code: 'LEDGER.EXISTS' }, 'the journal of a ledger in use is not called left over'); assert.deepEqual(readFileSync(h.file), before) }
  for (const [name, plant] of [['an empty file', (f) => writeFileSync(f, '')], ['a folder', (f) => mkdirSync(f)], ['a link to nothing', (f) => symlinkSync(path.join(tmp, 'nowhere'), f, 'junction')]]) { const h = host(); plant(h.file); assert.deepEqual(create(h), { ok: false, code: 'LEDGER.EXISTS' }, name); assert.deepEqual(readdirSync(h.dir), ['ledger.sqlite'], name) }
  assert.deepEqual(COMPANIONS, ['-wal', '-shm', '-journal', '.restore-journal.json'])
  for (const c of COMPANIONS) { const h = host(); writeFileSync(h.file + c, 'left over'); assert.deepEqual(create(h), { ok: false, code: `LEDGER.LEFTOVER_FILE:${c}` }); assert.deepEqual(readdirSync(h.dir), [`ledger.sqlite${c}`]) }
  { const h = host({ controller: false }); assert.deepEqual(create(h), { ok: false, code: 'LEDGER.CONTROLLER_FOLDER_MISSING' }); assert.equal(existsSync(h.dir), false, 'the folder is never created') }
  { const h = host({ controller: false }); const target = path.join(tmp, 'elsewhere'); mkdirSync(target); symlinkSync(target, h.dir, 'junction'); assert.deepEqual(create(h), { ok: false, code: 'LEDGER.CONTROLLER_FOLDER_MISSING' }); assert.deepEqual(readdirSync(target), [], 'a link is not followed') }
  { const h = host(); setTemp(h.profile); try { assert.deepEqual(create(h), { ok: false, code: 'LEDGER.PLACE_IS_TEMPORARY' }) } finally { setTemp(temp) } assert.deepEqual(readdirSync(h.dir), []) }
  // a file that appears between the checks and the create: the last check is replaced by one that plants it
  { const h = host(); const real = Ledger.isTempLedgerPath; Ledger.isTempLedgerPath = (f) => { writeFileSync(f, 'planted'); return false }; try { assert.deepEqual(create(h), { ok: false, code: 'LEDGER.EXISTS' }) } finally { Ledger.isTempLedgerPath = real } assert.equal(readFileSync(h.file, 'utf8'), 'planted') }
})

test('init-ledger: a failure in the middle prints no identity, says that a file stays, and every later run refuses', () => {
  const h = host(); const real = Ledger.open; Ledger.open = () => { throw new Error('LEDGER.CORRUPT') }
  let r; try { r = cli(['create'], { collect: collect(h) }) } finally { Ledger.open = real }
  assert.equal(r.code, 4); assert.equal(r.out, ''); assert.match(r.err, /^REFUSED INIT_LEDGER\.LEDGER\.CREATE_FAILED:LEDGER\.CORRUPT\nAn incomplete ledger stays at /); assert.ok(r.err.includes(h.file)); assert.deepEqual(readdirSync(h.dir), ['ledger.sqlite'])
  assert.deepEqual(create(h), { ok: false, code: 'LEDGER.EXISTS' })
})

test('init-ledger command line: exactly `create`, no option for a path or a test seam, and without seams it reads the real host', () => {
  const h = host(); for (const argv of [[], ['init'], ['create', '--file', h.file], ['create', 'create'], ['--root', h.profile], undefined]) { const r = cli(argv, { collect: collect(h) }); assert.equal(r.code, 2); assert.match(r.err, /^REFUSED INIT_LEDGER\.USAGE /); assert.equal(r.out, '') }
  assert.deepEqual(readdirSync(h.dir), [])
  // as the program runs it, without seams; the Windows folder is hidden from this process so that no fact of the real host can be read (nor any real root touched)
  const sysroot = process.env.SYSTEMROOT; delete process.env.SYSTEMROOT; let r; try { r = cli(['create']) } finally { if (sysroot !== undefined) process.env.SYSTEMROOT = sysroot }
  assert.equal(r.code, 3); assert.equal(r.out, ''); assert.equal(r.err, `REFUSED INIT_LEDGER.${process.platform === 'win32' ? 'SERVICE.ROOT_ACCOUNT_UNKNOWN' : 'SERVICE.ROOT_UNSUPPORTED_PLATFORM'}\n`)
  const text = readFileSync(path.join(V3, 'infra/init-ledger.mjs'), 'utf8'); assert.equal(text.match(/\brun\(\{[^\n]*/g).at(-1).startsWith('run({ argv: process.argv.slice(2), stdout: process.stdout, stderr: process.stderr }) }'), true, 'the program passes no seam')
})
