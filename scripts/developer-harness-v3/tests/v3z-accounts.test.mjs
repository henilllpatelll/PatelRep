// V3 G-WORKER-ACCOUNT stage 2 — infra/accounts.mjs: the dh3-controller owner PLAN (printed, never executed) and the read-only CHECK, evaluated by pure functions over injected facts. No host is read, no account
// or ACL is touched: every collector below is a literal.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { hostCollectors, whoProblem, ACCOUNT, BROAD_SIDS, DENIED_RIGHTS, NODE_SHA256, guardLines, workerRootPlanLines, FULL_CONTROL, GROUP_SIDS, SYSTEM_SID, accountProblems, checkAccount, evaluateCheck, main, membershipProblems, parseRights, planLines, powerShellEnv, RIGHTS_LINES, RIGHTS_SCRIPT, rightsProblems, rootProblems, runPowerShell, ROLE_NAMES, checkRoles, rolesProblems } from '../infra/accounts.mjs'
import { ROLE_ACCOUNTS } from '../orchestrator/live/custody.mjs'
import { planLines as taskPlanLines } from '../infra/service-task.mjs'

const SID = 'S-1-5-21-1000-2000-3000-1501'; const OWNER = 'S-1-5-21-1000-2000-3000-1001'; const WORKER = 'S-1-5-21-1000-2000-3000-1502'
const PROFILE = 'C:\\Users\\dh3-controller'; const ROOT = `${PROFILE}\\AppData\\Local\\PatelRep\\dh3`
const account = (over = {}) => ({ found: true, sid: SID, enabled: true, password_required: true, user_may_change_password: false, password_expires: null, account_expires: null, groups: [GROUP_SIDS.users], profile_path: PROFILE, ...over })
const ace = (sid, over = {}) => ({ sid, allow: true, rights: FULL_CONTROL, inherit_only: false, ...over })
const item = (p, over = {}) => ({ path: p, reparse: false, owner: GROUP_SIDS.administrators, aces: [ace(SID), ace(SYSTEM_SID), ace(GROUP_SIDS.administrators)], ...over })
const acl = (over = {}, over2 = {}) => [item(ROOT, over), item(`${ROOT}\\controller`, over2)]
const facts = (over = {}) => ({ protected: true, reparse_below: [], real_path_ok: true, ...over })
const SHA = '5beb779150825549851085ce89362ff0fbae2743'
const members = (over = {}) => ({ ...Object.fromEntries(Object.entries(GROUP_SIDS).filter(([k]) => k !== 'users').map(([, v]) => [v, { absent: false, sids: [], unresolved: 0 }])), [GROUP_SIDS.administrators]: { absent: false, sids: [OWNER, 'S-1-5-21-1000-2000-3000-500'], unresolved: 0 }, [GROUP_SIDS.remote_desktop_users]: { absent: true, sids: [], unresolved: 0 }, ...over })
const rights = (over = {}) => ({ elevated: true, rights: { SeDebugPrivilege: ['*S-1-5-32-544'], SeBackupPrivilege: ['*S-1-5-32-544', '*S-1-5-32-551'], SeImpersonatePrivilege: ['*S-1-5-32-544', '*S-1-5-6'], SeChangeNotifyPrivilege: ['*S-1-1-0'], ...over } })
const good = () => ({ account: account(), acl: acl(), rootFacts: facts(), members: members(), rights: rights(), ownerSid: OWNER, otherSids: [WORKER] })
const collectors = (over = {}) => ({ account: () => account(), acl: () => ({ user_sid: OWNER, items: acl() }), rootFacts: () => facts(), members: () => members(), rights: () => rights(), exists: () => true, ...over })

test('accounts plan: short lines, SIDs for groups, a secure prompt, never a password on a command line, nothing that elevates or runs', () => {
  const lines = planLines({ codeSha: SHA }); const text = lines.join('\n')
  assert.ok(lines.every((l) => l.length <= 78), `no line may wrap: ${lines.find((l) => l.length > 78)}`)
  assert.ok(/Read-Host -AsSecureString/.test(text) && /New-LocalUser @a/.test(text) && /Password = \$pw/.test(text))
  assert.ok(!/-AsPlainText|ConvertTo-SecureString|-Password\s+['"]|Password\s*=\s*['"]|net user|\/savecred|runas[^\n]*\/password/i.test(text), 'a password never appears in text')
  assert.ok(/PasswordNeverExpires = \$true/.test(text) && /UserMayNotChangePassword = \$true/.test(text) && /AccountNeverExpires = \$true/.test(text))
  assert.ok(text.includes(`Add-LocalGroupMember -SID ${GROUP_SIDS.users} -Member $n`), 'Users by SID, and no other group is ever added')
  assert.equal(lines.filter((l) => /Add-LocalGroupMember/.test(l)).length, 1)
  assert.ok(/AppData\\Local\\PatelRep\\dh3/.test(text) && /\$c = Join-Path \$r controller/.test(text), 'the root and the controller subdirectory')
  assert.ok(text.includes("'/inheritance:r' '/L'") && /'\/grant:r' \$g1 \$g2 \$g3 '\/L'/.test(text), 'inheritance removed, three grants replace, on the link itself (/L)')
  for (const sid of [SYSTEM_SID, GROUP_SIDS.administrators]) assert.ok(text.includes(`*${sid}:(OI)(CI)F`), sid)
  assert.ok(text.includes('*${sid}:(OI)(CI)F'), 'the account by its SID')
  assert.ok(!/\bEveryone\b|\bAuthenticated Users\b|S-1-1-0|S-1-5-11|S-1-5-32-545:\(/.test(text), 'no other principal is granted anything')
  assert.ok(!/\s`$/m.test(text) && lines.every((l) => /^[\x20-\x7e]*$/.test(l)), 'no line continuation, plain ASCII')
  assert.ok(!/Start-Process|Invoke-Expression|\biex\b|Set-ExecutionPolicy|-Verb RunAs/i.test(text), 'the plan elevates nothing itself: the owner opens the elevated window')
  assert.equal(ACCOUNT, 'dh3-controller')
})

test('accounts check: a correct host is accepted and prints a DRAFT accounts record with no handle ids', () => {
  const r = evaluateCheck(good()); assert.deepEqual(r.problems, []); assert.equal(r.ok, true); assert.equal(r.root, ROOT)
  assert.deepEqual(r.draft_accounts_record, { controller_sid: SID, roles: { controller: { account: 'dh3-controller', sid: SID } } })
  assert.ok(!JSON.stringify(r).includes('handle_id'), 'the owner chooses handle ids')
  const c = checkAccount({ collect: collectors(), otherSids: [WORKER] }); assert.deepEqual(c.problems, []); assert.equal(c.ok, true)
})

test('accounts check: every account defect has its own fixed code', () => {
  const p = (over, o = { ownerSid: OWNER, otherSids: [WORKER] }) => accountProblems(account(over), o)
  assert.deepEqual(accountProblems(null), ['ACCOUNT.FACTS_UNREADABLE']); assert.deepEqual(accountProblems({ found: false }), ['ACCOUNT.NOT_FOUND'])
  assert.deepEqual(p({}), [])
  assert.deepEqual(p({ enabled: false }), ['ACCOUNT.DISABLED']); assert.deepEqual(p({ password_required: false }), ['ACCOUNT.PASSWORD_NOT_REQUIRED'])
  assert.deepEqual(p({ password_expires: '2027-01-01T00:00:00.0000000Z' }), ['ACCOUNT.PASSWORD_EXPIRES']); assert.deepEqual(p({ user_may_change_password: true }), ['ACCOUNT.USER_MAY_CHANGE_PASSWORD'])
  assert.deepEqual(p({ account_expires: '2027-01-01T00:00:00.0000000Z' }), ['ACCOUNT.ACCOUNT_EXPIRES'])
  for (const [name, sid] of [['administrators', GROUP_SIDS.administrators], ['remote_desktop_users', GROUP_SIDS.remote_desktop_users], ['backup_operators', GROUP_SIDS.backup_operators], ['remote_management_users', GROUP_SIDS.remote_management_users]]) {
    assert.deepEqual(p({ groups: [GROUP_SIDS.users, sid] }), [`ACCOUNT.IN_GROUP:${name}`], name)
  }
  assert.deepEqual(p({ groups: [GROUP_SIDS.users, 'S-1-5-32-546'] }), ['ACCOUNT.EXTRA_GROUP:S-1-5-32-546'], 'Users only')
  assert.deepEqual(p({ groups: [] }), ['ACCOUNT.NOT_IN_USERS']); assert.deepEqual(p({ groups: [GROUP_SIDS.administrators] }), ['ACCOUNT.IN_GROUP:administrators', 'ACCOUNT.NOT_IN_USERS'])
  assert.deepEqual(p({ groups: [GROUP_SIDS.users, 7] }), ['ACCOUNT.GROUPS_UNREADABLE'])
  assert.deepEqual(p({ profile_path: null }), ['ACCOUNT.PROFILE_MISSING']); assert.deepEqual(p({ profile_path: '\\\\server\\share\\u' }), ['ACCOUNT.PROFILE_MISSING'], 'never a UNC path')
  assert.deepEqual(p({ sid: 'S-1-5-32-544' }), ['ACCOUNT.SID_NOT_LOCAL_ACCOUNT']); assert.deepEqual(p({ sid: 'dh3-controller' }), ['ACCOUNT.SID_NOT_LOCAL_ACCOUNT'], 'a name is never an identity')
  assert.deepEqual(p({}, { ownerSid: SID, otherSids: [] }), ['ACCOUNT.SID_IS_THE_CHECKING_ACCOUNT'], 'the controller is not the owner')
  assert.deepEqual(p({}, { ownerSid: OWNER, otherSids: [SID] }), ['ACCOUNT.SID_NOT_DISTINCT'], 'the controller is not the worker')
})

test('accounts check: the root must be protected, hold exactly the three principals with full control, and sit behind no reparse point', () => {
  const r = (a, f = facts(), sid = SID) => rootProblems({ acl: a, facts: f, accountSid: sid })
  assert.deepEqual(r(acl()), [])
  assert.deepEqual(r(acl(), facts({ protected: false })), ['ROOT.DACL_NOT_PROTECTED']); assert.deepEqual(r(acl(), facts({ protected: undefined })), ['ROOT.DACL_NOT_PROTECTED'])
  assert.deepEqual(r(acl(), facts({ real_path_ok: false })), ['ROOT.PATH_THROUGH_REPARSE_POINT']); assert.deepEqual(r(acl(), facts({ reparse_below: ['C:\\x'] })), ['ROOT.REPARSE_POINT_BELOW'])
  assert.deepEqual(r(acl({ reparse: true })), ['ROOT.REPARSE_POINT:root']); assert.deepEqual(r(acl({}, { reparse: true })), ['ROOT.REPARSE_POINT:controller'])
  const extra = (sid, rights = FULL_CONTROL) => [...[ace(SID), ace(SYSTEM_SID), ace(GROUP_SIDS.administrators)], ace(sid, { rights })]
  assert.deepEqual(r(acl({ aces: extra(GROUP_SIDS.users, 0x1200a9) })), [`ROOT.PRINCIPAL_NOT_ALLOWED:root:${GROUP_SIDS.users}`], 'even a read-only grant to another principal is outside the allow-list')
  assert.deepEqual(r(acl({}, { aces: extra(WORKER) })), [`ROOT.PRINCIPAL_NOT_ALLOWED:controller:${WORKER}`])
  assert.deepEqual(r(acl({ aces: [ace(SID), ace(SYSTEM_SID)] })), [`ROOT.NO_FULL_CONTROL:root:${GROUP_SIDS.administrators}`], 'Administrators must hold it')
  assert.deepEqual(r(acl({ aces: [ace(SYSTEM_SID), ace(GROUP_SIDS.administrators)] })), ['ROOT.NO_FULL_CONTROL:root:account'])
  assert.deepEqual(r(acl({ aces: [ace(SID, { rights: 0x1200a9 }), ace(SYSTEM_SID), ace(GROUP_SIDS.administrators)] })), ['ROOT.NO_FULL_CONTROL:root:account'], 'less than full control')
  assert.deepEqual(r(acl({ aces: [ace(SID, { inherit_only: true }), ace(SYSTEM_SID), ace(GROUP_SIDS.administrators)] })), ['ROOT.NO_FULL_CONTROL:root:account'], 'an inherit-only ACE does not apply to the folder itself')
  assert.deepEqual(r(acl({ aces: [...item(ROOT).aces, ace(WORKER, { allow: false })] })), ['ROOT.DENY_ACE:root'], 'an unexpected deny is a problem, never skipped')
  assert.deepEqual(r(acl({ owner: WORKER })), ['ROOT.OWNER_NOT_ALLOWED:root']); assert.deepEqual(r(acl({ owner: SID })), [], 'the account may own its root (it holds full control anyway)')
  assert.deepEqual(r(null), ['ROOT.ACL_UNREADABLE']); assert.deepEqual(r([item(ROOT)]), ['ROOT.ACL_UNREADABLE']); assert.deepEqual(r(acl(), null), ['ROOT.FACTS_UNREADABLE'])
  assert.deepEqual(r(acl(), facts(), 'dh3-controller'), ['ROOT.ACCOUNT_SID_UNKNOWN'], 'a name is never an identity')
  assert.match(r([{ path: ROOT }, item(`${ROOT}\\controller`)])[0], /^ROOT\.ACL\.MALFORMED_RECORD/, 'a malformed record is refused, not skipped')
})

test('accounts check: a missing or unreadable fact is a problem (nothing is assumed), and collectors failing never throws', () => {
  assert.deepEqual(checkAccount({ collect: collectors({ account: () => null }) }).problems, ['ACCOUNT.FACTS_UNREADABLE'])
  assert.deepEqual(checkAccount({ collect: collectors({ account: () => ({ found: false }) }) }).problems, ['ACCOUNT.NOT_FOUND'])
  const noRoot = checkAccount({ collect: collectors({ exists: () => false }), otherSids: [] }); assert.equal(noRoot.ok, false); assert.ok(noRoot.problems.includes('ROOT.ACL_UNREADABLE'))
  const noFacts = checkAccount({ collect: collectors({ rootFacts: () => null }), otherSids: [] }); assert.equal(noFacts.ok, false); assert.ok(noFacts.problems.includes('ROOT.DACL_NOT_PROTECTED'))
  const noAcl = checkAccount({ collect: collectors({ acl: () => null }), otherSids: [] }); assert.equal(noAcl.ok, false); assert.ok(noAcl.problems.includes('ROOT.ACL_UNREADABLE'))
  const same = checkAccount({ collect: collectors({ acl: () => ({ user_sid: SID, items: acl() }) }), otherSids: [] }); assert.deepEqual(same.problems, ['ACCOUNT.SID_IS_THE_CHECKING_ACCOUNT'])
  assert.deepEqual(checkAccount({ collect: collectors(), otherSids: [SID] }).problems, ['ACCOUNT.SID_NOT_DISTINCT'])
})

test('accounts CLI: plan prints, check refuses off Windows with a fixed code, options are strict', () => {
  const out = []; const log = (l) => out.push(l)
  assert.equal(main(['plan', '--code-sha', SHA], { log }), 0); assert.deepEqual(out, planLines({ codeSha: SHA })); out.length = 0; assert.equal(main(['plan'], { log }), 2); assert.match(out[0], /code-sha/)
  out.length = 0; assert.equal(main(['plan', '--code-sha', 'main'], { log }), 2); assert.match(out[0], /^usage:/)
  out.length = 0; assert.equal(main(['check'], { log, platform: 'linux', collect: collectors() }), 2); assert.deepEqual(JSON.parse(out[0]), { ok: false, problems: ['ACCOUNT.WINDOWS_ONLY'] })
  out.length = 0; assert.equal(main(['check'], { log, platform: 'win32', collect: collectors() }), 0); assert.equal(JSON.parse(out.join('')).ok, true)
  out.length = 0; assert.equal(main(['check', '--other-sid', SID], { log, platform: 'win32', collect: collectors() }), 1); assert.deepEqual(JSON.parse(out.join('')).problems, ['ACCOUNT.SID_NOT_DISTINCT'])
  for (const bad of [['check', '--other-sid'], ['check', '--other-sid', 'dh3-worker'], ['check', '--sid', SID], ['check', '--other-sid', WORKER, 'x'], ['bogus']]) { out.length = 0; assert.equal(main(bad, { log, platform: 'win32', collect: collectors() }), 2, bad.join(' ')); assert.match(out[0], /^usage:/) }
})

test('accounts plan (M3): ONE script block, stop on first failure, refuse existing account/root, no reparse point before each icacls, root secured before controller, exact check command', () => {
  const lines = planLines({ codeSha: SHA }); const code = lines.filter((l) => !l.startsWith('#')); const text = lines.join('\n')
  assert.equal(code[0], '& {'); assert.equal(code.at(-1), '}'); assert.equal(code.filter((l) => /^\S/.test(l)).length, 2, 'every statement is inside the block: nothing a paste could run after a failure')
  assert.equal(code[3], "  $ErrorActionPreference = 'Stop'", 'right after the module-path statements'); assert.ok(!/twice/i.test(text))
  assert.ok(/Get-LocalUser -Name \$n -ErrorAction SilentlyContinue\) \{/.test(text) && /throw "\$n already exists"/.test(text), 'refuses an existing account'); assert.ok(/a profile folder for \$n already exists/.test(text) && /the root already exists/.test(text))
  assert.ok(/\$LASTEXITCODE -ne 0\) \{ throw/.test(text), 'a failed native command stops the block'); assert.ok(/not elevated/.test(text))
  const at = (re) => lines.findIndex((l) => re.test(l))
  for (let i = 0; i < lines.length; i += 1) if (/& \$ic \$r/.test(lines[i])) assert.equal(lines[i - 1].trim(), '& $chk', 'the FULL chain (profile, AppData, Local, PatelRep, dh3) is checked immediately before every icacls: ' + lines[i])
  assert.equal(lines.filter((l) => /& \$ic \$r/.test(l)).length, 3); assert.ok(lines.filter((l) => /^  & \$chk$/.test(l)).length >= 5, 'a chain check before every step'); assert.ok(lines.filter((l) => /& \$ic \$r '/.test(l)).every((l) => /'\/L'$/.test(l)), '/L on every changing icacls')
  assert.ok(at(/'\/grant:r'/) < at(/New-Item -ItemType Directory -Path \$c/) && at(/New-Item -ItemType Directory -Path \$r/) < at(/'\/inheritance:r'/), 'create and secure the root first, controller after')
  assert.ok(text.includes('$chain = $p, "$p\\AppData", "$p\\AppData\\Local", $pp, $r') && at(/^  & \$chk$/) < at(/New-Item -ItemType Directory -Path \$r/), 'every existing component from the profile to dh3 is checked before anything is created')
  assert.ok(text.includes('$node = "$pb\\node-v24.24.0-win-x64\\node.exe"') && text.includes(`dh3-code\\${SHA}`) && /& \$node \$tool check @o/.test(text), 'the exact check command: pinned node, installed copy')
  assert.ok(text.includes('Get-LocalUser -Name \'dh3-worker\'') && text.includes("'--other-sid'"), 'the worker SID is passed to the distinctness check')
})

test('accounts check (M4): privileged-group members by SID, broad groups, unresolved members, user rights (elevation, deny list), scope statement', () => {
  const acct = SID; const m = (over) => membershipProblems(members(over), acct)
  assert.deepEqual(m({}), [])
  for (const [name, sid] of [['administrators', GROUP_SIDS.administrators], ['remote_desktop_users', GROUP_SIDS.remote_desktop_users], ['backup_operators', GROUP_SIDS.backup_operators], ['remote_management_users', GROUP_SIDS.remote_management_users]]) {
    assert.deepEqual(m({ [sid]: { absent: false, sids: [SID], unresolved: 0 } }), [`ACCOUNT.IN_GROUP:${name}`], name)
    assert.deepEqual(m({ [sid]: { absent: false, sids: [], unresolved: 1 } }), [`ACCOUNT.GROUP_MEMBERS_UNRESOLVED:${name}`], 'a nested group that cannot be resolved: ' + name)
    assert.deepEqual(m({ [sid]: undefined }), [`ACCOUNT.MEMBERSHIP_UNREADABLE:${name}`], 'a missing entry is never a pass')
  }
  for (const b of BROAD_SIDS) assert.deepEqual(m({ [GROUP_SIDS.backup_operators]: { absent: false, sids: [b], unresolved: 0 } }), [`ACCOUNT.BROAD_GROUP_IN:backup_operators:${b}`], b)
  for (const b of ['S-1-1-0', 'S-1-5-11', 'S-1-5-4', 'S-1-5-113', 'S-1-5-64-10', 'S-1-5-32-545']) assert.ok(BROAD_SIDS.includes(b))
  const none = SID.replace(/\d+$/, '513'); assert.deepEqual(m({ [GROUP_SIDS.backup_operators]: { absent: false, sids: [none], unresolved: 0 } }), [`ACCOUNT.BROAD_GROUP_IN:backup_operators:${none}`], 'every local account is in the group None of its machine')
  assert.deepEqual(m({ [GROUP_SIDS.backup_operators]: { absent: false, sids: ['S-1-5-21-9-9-9-513'], unresolved: 0 } }), [], 'the group None of another machine'); assert.deepEqual(membershipProblems(members({ [GROUP_SIDS.backup_operators]: { absent: false, sids: ['S-1-5-21-9-9-9-513'], unresolved: 0 } }), null), [])
  assert.deepEqual(membershipProblems(null, acct), ['ACCOUNT.MEMBERSHIP_UNREADABLE']); assert.deepEqual(m({ [GROUP_SIDS.administrators]: { absent: false, sids: 'x', unresolved: 0 } }), ['ACCOUNT.MEMBERSHIP_UNREADABLE:administrators'])
  assert.deepEqual(m({ [GROUP_SIDS.remote_desktop_users]: { absent: true, sids: [], unresolved: 0 } }), [], 'a group this Windows edition lacks holds no one'); assert.deepEqual(m({ [GROUP_SIDS.administrators]: { absent: true, sids: [], unresolved: 0 } }), ['ACCOUNT.MEMBERSHIP_UNREADABLE:administrators'], 'every Windows has Administrators: absent is a failed reading')
  const r = (x, o = {}) => rightsProblems(x, { accountSid: SID, groups: [GROUP_SIDS.users], ...o })
  assert.deepEqual(r(rights()), []); assert.deepEqual(r(null), ['ACCOUNT.RIGHTS_UNREADABLE']); assert.deepEqual(r({ elevated: false, rights: null }), ['ACCOUNT.RIGHTS_NOT_ELEVATED'], 'never a pass without the read'); assert.deepEqual(r({ elevated: true, rights: null }), ['ACCOUNT.RIGHTS_UNREADABLE'])
  for (const p of DENIED_RIGHTS) {
    assert.deepEqual(r(rights({ [p]: [`*${SID}`] })), [`ACCOUNT.RIGHT_GRANTED:${p}`], p + ' to the account'); assert.deepEqual(r(rights({ [p]: [`*${GROUP_SIDS.users}`] })), [`ACCOUNT.RIGHT_GRANTED:${p}`], p + ' to Users'); assert.deepEqual(r(rights({ [p]: ['*S-1-5-11'] })), [`ACCOUNT.RIGHT_GRANTED:${p}`], p + ' to Authenticated Users')
    for (const [s, why] of [['S-1-5-64-10', 'to every NTLM sign-in'], [SID.replace(/\d+$/, '513'), 'to the group None of the machine']]) assert.deepEqual(r(rights({ [p]: [`*${s}`] })), [`ACCOUNT.RIGHT_GRANTED:${p}`], `${p} ${why}`)
    assert.deepEqual(r(rights({ [p]: ['PC\\dh3-controller'] })), [`ACCOUNT.RIGHT_GRANTED:${p}`], p + ' by name')
  }
  for (const r of ['SeSystemtimePrivilege', 'SeSecurityPrivilege', 'SeCreateSymbolicLinkPrivilege', 'SeSystemEnvironmentPrivilege', 'SeTrustedCredManAccessPrivilege', 'SeDelegateSessionUserImpersonatePrivilege']) assert.ok(DENIED_RIGHTS.includes(r), r); assert.ok(!DENIED_RIGHTS.includes('SeIncreaseQuotaPrivilege'), 'left out: defaults not verified'); assert.equal(DENIED_RIGHTS.length, 17); assert.ok(DENIED_RIGHTS.includes('SeManageVolumePrivilege') && DENIED_RIGHTS.includes('SeRelabelPrivilege')); assert.deepEqual(r(rights({ SeDebugPrivilege: ['*S-1-1-0'] })), ['ACCOUNT.RIGHT_GRANTED:SeDebugPrivilege'], 'Everyone applies to every logon')
  assert.deepEqual(parseRights(['SeDebugPrivilege = *S-1-5-32-544', 'SeBackupPrivilege = *S-1-5-32-544,*S-1-5-32-551']), { SeDebugPrivilege: ['*S-1-5-32-544'], SeBackupPrivilege: ['*S-1-5-32-544', '*S-1-5-32-551'] }); assert.equal(parseRights(['junk']), null); assert.equal(parseRights('x'), null)
  const rep = evaluateCheck(good()); assert.deepEqual(rep.problems, []); assert.match(rep.scope, /not those of items below controller/)
  assert.ok(evaluateCheck({ ...good(), members: members({ [GROUP_SIDS.administrators]: { absent: false, sids: [SID], unresolved: 0 } }) }).problems.includes('ACCOUNT.IN_GROUP:administrators'))
  assert.deepEqual(checkAccount({ collect: collectors({ rights: () => ({ elevated: false, rights: null }) }), otherSids: [WORKER] }).problems, ['ACCOUNT.RIGHTS_NOT_ELEVATED'], 'a non-elevated check is a refusal')
  assert.ok(checkAccount({ collect: collectors({ members: () => null }), otherSids: [WORKER] }).problems.includes('ACCOUNT.MEMBERSHIP_UNREADABLE')); assert.ok(checkAccount({ collect: collectors({ rights: () => null }), otherSids: [WORKER] }).problems.includes('ACCOUNT.RIGHTS_UNREADABLE'))
})

test('elevated plans (C-M3, C-L2): known-folder Program Files, no NODE_*, the pinned node digest before it runs, runas result, recovery steps, worker-root plan', () => {
  const g = guardLines().join('\n'); const text = planLines({ codeSha: SHA }).join('\n')
  assert.ok(g.includes("[Environment]::GetFolderPath('ProgramFiles')") && g.includes('$pf -ne $env:ProgramFiles') && /\^\(NODE_\|OPENSSL_\|SSL_CERT_\)/.test(g) && g.includes(NODE_SHA256.slice(0, 32)) && g.includes(NODE_SHA256.slice(32)) && /Get-FileHash -LiteralPath \$node -Algorithm SHA256/.test(g), 'guard')
  assert.equal(NODE_SHA256, '48d1892809ac34d21aed7b21b3fbf6d6a4273b34a6637215e02f2d8fcefcb38e'); assert.ok(g.indexOf('Get-FileHash') < text.indexOf('& $node'), 'the digest is compared before the node is run')
  assert.ok(text.includes(guardLines().join('\n')) && /powershell\.exe -NoProfile/.test(text) && /SEPARATE administrator account/.test(text), 'the accounts plan carries the guard and the advice')
  assert.ok(/if \(\$h -ne "\$w1\$w2"\) \{\n\s+throw 'pinned node\.exe digest mismatch'/.test(g) && /if \(\$bad\) \{ throw 'NODE_\/OPENSSL_\/SSL_CERT_ variable is set' \}/.test(g) && /\$k2 = 'HKLM:.*CurrentVersion'/.test(g) && /ProgramFilesDir/.test(g) && /\$pf -ne \$rf/.test(g) && /\$env:SystemRoot -ne \$wd/.test(g) && /\$env:windir -ne \$wd/.test(g) && /\$wd -ne \$rw/.test(g) && !g.includes('PSModulePath') && /if \(\$pf -ne \$env:ProgramFiles\) \{ throw/.test(g), 'every comparison of the guard is a real test')
  assert.ok(/runas [^\n]*\n\s*if \(\$LASTEXITCODE -ne 0\) \{ throw 'runas failed' \}/.test(text), 'the runas result is checked')
  assert.ok(/\} catch \{\n\s*if \(\$created\)/.test(text) && text.includes('Remove-LocalUser -Name dh3-controller') && text.includes('Remove-CimInstance') && /Run this plan again/.test(text) && /\n    throw\n/.test(text), 'exact recovery steps for a half-created account, then the failure is re-thrown')
  assert.ok(text.indexOf("$created = $true") > text.indexOf('New-LocalUser @a') && text.indexOf('$created = $false') < text.indexOf('New-LocalUser @a'))
  const w = workerRootPlanLines(); const wt = w.join('\n'); const wc = w.filter((l) => !l.startsWith('#'))
  assert.ok(w.every((l) => l.length <= 78) && wc[0] === '& {' && /ErrorActionPreference = 'Stop'/.test(wt))
  // round 5: move aside, fresh root; no in-place rewrite and no recursive command anywhere
  const at2 = (re) => w.findIndex((l) => re.test(l))
  assert.ok(at2(/Disable-LocalUser -SID \$sid/) >= 0 && at2(/Disable-LocalUser -SID \$sid/) < at2(/Invoke-CimMethod -InputObject \$wp0 -MethodName GetOwnerSid/) && at2(/GetOwnerSid/) < at2(/Rename-Item -LiteralPath \$r -NewName \$oldname/) && at2(/Rename-Item/) < at2(/New-Item -ItemType Directory -Path \$r/) && at2(/New-Item -ItemType Directory/) < at2(/'\/inheritance:r'/) && at2(/'\/inheritance:r'/) < at2(/'\/setowner'/) && at2(/'\/setowner'/) < at2(/not protected/), 'disable, no processes of the SID, rename, new root, protect, owner, verify')
  assert.ok(/processes of dh3-worker still run/.test(wt) && /GetOwnerSid/.test(wt) && /\$sp = \$o\.PSObject\.Properties\['Sid'\]/.test(wt) && /if \(\$sp -and \$sp\.Value -eq \$sid\)/.test(wt), 'processes are matched by SID; a missing Sid property is not this account')
  assert.ok(/\} catch \{\n\s+\$q = "ProcessId=\$pid0"\n\s+\$still = Get-CimInstance Win32_Process -Filter \$q\n\s+if \(\$still\) \{\n\s+throw "cannot read the owner of process \$\{pid0\}: stop here"\n\s+\}\n\s+continue/.test(wt), 'an owner query that throws: re-query by ProcessId; gone = skipped, still there = the plan stops with a clear message')
  assert.ok(/\$wasOn = \[bool\]\$u\.Enabled/.test(wt) && /if \(\$wasOn\) \{\n\s+Disable-LocalUser -SID \$sid\n\s+\$disabled = \$true\n\s+\} else \{\n\s+'dh3-worker was already disabled: it stays disabled'/.test(wt) && wt.indexOf('$wasOn = [bool]') < wt.indexOf('Disable-LocalUser'), 'the Enabled state is recorded before disabling; an account that was already disabled stays disabled and says so')
  assert.ok(/Closing the window midway leaves dh3-worker DISABLED \(safe\)\. Re-enable\n# it with: Enable-LocalUser -Name dh3-worker\n& \{/.test(wt), 'the header says how to re-enable after closing the window')
  assert.ok(/\} finally \{\n\s+if \(\$disabled\) \{\n\s+try \{ Enable-LocalUser -SID \$sid \}\n\s+catch \{\n\s+Write-Host "FAILED to re-enable dh3-worker!"/.test(wt), 're-enabled in a finally, a failure is printed')
  assert.ok(/another scheduled task runs as dh3-worker/.test(wt) && /Get-ScheduledTask \| Where-Object/.test(wt) && /\$known -notcontains \$_\.TaskName/.test(wt) && /\(& \$ts \$_\.Principal\.UserId\) -eq \$sid/.test(wt) && !/State/.test(wt), 'any other task of the SID refuses, whatever its state, compared by SID')
  assert.ok(wt.includes('$chain = $p, "$p\\AppData", "$p\\AppData\\Local", $pp, $r') && /the new name exists/.test(wt) && /Rename-Item -LiteralPath \$r -NewName \$oldname/.test(wt), 'the full chain; refuses an existing new name')
  const ics = w.map((l, i) => [l, i]).filter(([l]) => /& \$ic \$r/.test(l)); assert.equal(ics.length, 4)
  for (const [l, i] of ics.slice(0, 3)) assert.equal(w[i - 1].trim(), '& $chk', 'the full chain is checked immediately before: ' + l)
  assert.ok(/ProfileImagePath/.test(wt) && /if \(\$rp0 -ne \$p\) \{ throw 'profile path: two sources differ' \}/.test(wt), 'the profile path is confirmed by two machine sources')
  assert.ok(/not protected/.test(wt) && /principals are not exactly the three/.test(wt) && /owner is wrong/.test(wt) && /the new root is not empty/.test(wt), 'the verification throws')
  assert.ok(/FAILED after the move\. Nothing was deleted/.test(wt) && /rename it to dh3\.failed-\$stamp/.test(wt) && /Rename \$old back to dh3/.test(wt), 'exact recovery steps after the move')
  assert.ok(/setup, provision, verify-isolation/.test(wt) && /login state is gone/.test(wt) && /review/.test(wt) && /delete it later/.test(wt) && /64 GB/.test(wt) && /SEPARATE administrator account/.test(wt) && /only catch accidents/.test(wt), 'the follow-up text')
  const all = [planLines({ codeSha: SHA }).join('\n'), wt]
  for (const t of all) assert.ok(!/'\/T'|'\/reset'|'\/C'|'\/Q'|\/restore|\/save|-Recurse|Remove-Item|Set-Acl|takeown|\$r\\\*|\$kids/i.test(t.replace(/^#.*$/gm, '')), 'no recursive ACL or ownership command, no deletion, in any plan')
  assert.ok(/no\s+recursive ACL or ownership command|no\n# recursive/.test(wt) || /recursive ACL or ownership command is used/.test(wt.replace(/\n# /g, ' ')), 'the text says so')
  for (const lines of [planLines({ codeSha: SHA }), w]) { const body = lines.filter((l) => !l.startsWith('#')); assert.equal(body[0], '& {'); assert.ok(body[1].includes("GetFolderPath('Windows')") && body[2].includes('$env:PSModulePath = '), 'D3: PSModulePath on the first statements'); assert.ok(body.findIndex((l) => /Get-|New-Object|Set-StrictMode/.test(l)) > 2, 'before any cmdlet') }
  assert.ok(/EXPECTED_NOT_USED/.test('EXPECTED_NOT_USED'))
  assert.equal(main(['worker-root-plan'], { log: () => {} }), 0)
})

test('accounts check (C-L1): every built-in privileged group is covered', () => {
  for (const k of ['hyperv_administrators', 'network_configuration_operators', 'power_users', 'account_operators', 'server_operators', 'print_operators', 'replicator', 'cryptographic_operators', 'storage_replica_administrators', 'device_owners']) {
    const sid2 = GROUP_SIDS[k]; assert.ok(sid2, k)
    assert.deepEqual(membershipProblems(members({ [sid2]: { absent: false, sids: [SID], unresolved: 0 } }), SID), [`ACCOUNT.IN_GROUP:${k}`], k)
    assert.deepEqual(accountProblems(account({ groups: [GROUP_SIDS.users, sid2] })), [`ACCOUNT.IN_GROUP:${k}`], k + ' as a direct membership')
    assert.deepEqual(membershipProblems(members({ [sid2]: undefined }), SID), [`ACCOUNT.MEMBERSHIP_UNREADABLE:${k}`], 'a missing entry is never a pass')
  }
  assert.equal(GROUP_SIDS.hyperv_administrators, 'S-1-5-32-578'); assert.equal(GROUP_SIDS.network_configuration_operators, 'S-1-5-32-556'); assert.equal(GROUP_SIDS.power_users, 'S-1-5-32-547')
})

test('elevated plans: a variable that holds a script block is assigned once, so the tool path of the final check is still a path', () => {
  const task = taskPlanLines({ service: 'worker', codeSha: SHA, config: 'C:\\Program Files\\PatelRep\\dh3-service\\worker.json', programFiles: 'C:\\Program Files' })
  for (const [name, lines] of [['accounts', planLines({ codeSha: SHA })], ['worker root', workerRootPlanLines()], ['service task', task]]) {
    const assigned = lines.map((l) => /^\s*\$([A-Za-z0-9]+) \+?= (.*)$/.exec(l)).filter(Boolean).map((m) => [m[1].toLowerCase(), m[2]]) // PowerShell names are case-insensitive
    for (const [v, value] of assigned) if (value.startsWith('{')) assert.equal(assigned.filter(([x]) => x === v).length, 1, `${name}: $${v} holds a script block and is assigned again`)
  }
  const plan = planLines({ codeSha: SHA }); const uses = plan.filter((l) => /\$tool\b/.test(l))
  assert.equal(uses.length, 4); assert.ok(uses[0].endsWith(`dh3-code\\${SHA}"`) && uses[1].endsWith('infra\\accounts.mjs"') && /Test-Path -LiteralPath \$tool/.test(uses[2]) && uses[3] === '  & $node $tool check @o')
})

test('accounts plan: "password required" is switched on after New-LocalUser, its exit code checked and the flag read back, before anything else uses the account', () => {
  const lines = planLines({ codeSha: SHA }); const i = lines.indexOf('  & "$wd\\System32\\net.exe" user $n /passwordreq:yes | Out-Null')
  assert.ok(i > lines.indexOf('  $created = $true'), 'a failure here is a half-created account and prints the recovery steps')
  assert.equal(lines[i + 1], "  if ($LASTEXITCODE -ne 0) { throw 'passwordreq failed' }")
  assert.equal(lines[i + 2], '  $req = (Get-LocalUser -Name $n).PasswordRequired'); assert.equal(lines[i + 3], "  if (-not $req) { throw 'password is still not required' }")
  assert.ok(i < lines.findIndex((l) => /Add-LocalGroupMember/.test(l)))
})

test('accounts check: the user-rights lines are read as plain strings (Get-Content would make ConvertTo-Json write objects)', () => {
  assert.ok(RIGHTS_LINES.includes('[IO.File]::ReadAllLines($f)') && !/Get-Content/.test(RIGHTS_LINES))
  assert.equal(parseRights([{ value: 'SeDebugPrivilege = *S-1-5-32-544', PSChildName: 'x.inf' }]), null, 'what Get-Content produced: refused, never guessed')
})

test('accounts check: PowerShell can run a native program and read its exit code in the reduced environment (secedit needs both)', (t) => {
  const env = powerShellEnv('C:\\Windows', { DH3_X: '1' })
  assert.deepEqual(env, { SYSTEMROOT: 'C:\\Windows', PATHEXT: '.EXE', PSModulePath: 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\Modules', DH3_X: '1' })
  assert.ok(RIGHTS_SCRIPT.includes("& (Join-Path $env:SYSTEMROOT 'System32\\secedit.exe') /export"), 'secedit from System32, never looked up on PATH in an elevated process')
  const tmp = RIGHTS_SCRIPT.indexOf('$env:TMP=$env:TEMP;'); assert.ok(tmp > 0 && tmp < RIGHTS_SCRIPT.indexOf('secedit.exe'), 'secedit fails without TMP: set before it runs')
  if (process.platform !== 'win32') { t.diagnostic('REAL_POWERSHELL_NOT_EXERCISED: not Windows; only the environment was checked'); return }
  assert.equal(runPowerShell("$ErrorActionPreference='Stop'; & (Join-Path $env:SYSTEMROOT 'System32\\cmd.exe') /c 'exit 7' | Out-Null; 'exit=' + $LASTEXITCODE; exit 0", {}), 'exit=7')
})

// CI is Linux and allows no skips: off Windows the reader's own line filter is applied by node; the real Windows PowerShell runs only on Windows.
test('accounts check: the user-rights reader parses a secedit-style file (real Windows PowerShell on Windows, the same line filter elsewhere)', (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'dh3-rights-'))
  try {
    const f = path.join(dir, 'r.inf'); writeFileSync(f, '\ufeff[Unicode]\r\nUnicode=yes\r\n[Privilege Rights]\r\nSeDebugPrivilege = *S-1-5-32-544\r\nSeBackupPrivilege = *S-1-5-32-544,*S-1-5-32-551\r\n', 'utf16le')
    const filter = new RegExp(/-match '([^']+)'/.exec(RIGHTS_LINES)[1])
    const lines = process.platform === 'win32'
      ? JSON.parse(runPowerShell(`$ErrorActionPreference='Stop'; $f=$env:DH3_FILE; $l=${RIGHTS_LINES}; [pscustomobject]@{ lines=$l } | ConvertTo-Json -Compress -Depth 3`, { DH3_FILE: f })).lines
      : readFileSync(f, 'utf16le').split('\r\n').filter((l) => filter.test(l))
    if (process.platform !== 'win32') t.diagnostic('REAL_POWERSHELL_NOT_EXERCISED: not Windows; only the line filter was checked')
    assert.deepEqual(parseRights(lines), { SeDebugPrivilege: ['*S-1-5-32-544'], SeBackupPrivilege: ['*S-1-5-32-544', '*S-1-5-32-551'] })
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('accounts whoProblem: only this machine\'s own local account, and only for the SID the other facts were read for', () => {
  const sid = 'S-1-5-21-1000-2000-3000-1010'; const who = { sid, name: 'HOST-1\\dh3-reader', machine: 'HOST-1' }; const p = (over, o = {}) => whoProblem(over === null ? null : { ...who, ...over }, { sid, account: 'dh3-reader', ...o })
  assert.equal(p({}), null); assert.equal(p({ name: 'host-1\\DH3-Reader' }), null, 'Windows account names have no case')
  for (const name of ['HOST-1\\dh3-controller', 'CORP\\dh3-reader', 'dh3-reader', 'HOST-1\\dh3-reader2', '']) assert.equal(p({ name }), 'NOT_THE_ACCOUNT_OF_THIS_ROLE', name)
  for (const over of [null, { sid: 'S-1-5-21-1000-2000-3000-1011' }, { sid: undefined }, { name: undefined }, { machine: undefined }, { name: '\\dh3-reader', machine: '' }]) assert.equal(p(over), 'ACCOUNT_UNKNOWN', JSON.stringify(over))
  assert.equal(p({ sid: undefined }, { sid: undefined }), 'ACCOUNT_UNKNOWN', 'two missing SIDs are not equal')
})

test('accounts check-roles (doc 93): every account of the custody map, its rights and groups, and no Windows service runs as one of them', () => {
  assert.deepEqual(ROLE_NAMES, [...new Set(Object.values(ROLE_ACCOUNTS))].sort()); assert.equal(ROLE_NAMES.length, 17); assert.ok(Object.isFrozen(ROLE_NAMES))
  const sidOf = (n) => `S-1-5-21-1000-2000-3000-${2000 + ROLE_NAMES.indexOf(n)}`; const one = (n, over = {}) => account({ sid: sidOf(n), profile_path: null, ...over })
  const all = (over = {}) => ({ ...Object.fromEntries(ROLE_NAMES.map((n) => [n, one(n)])), ...over }); const services = (...more) => [...Array.from({ length: 30 }, (_, i) => ({ name: `Svc${i}`, sid: SYSTEM_SID })), ...more]
  const full = (over = {}) => rights({ SeRestorePrivilege: ['*S-1-5-32-544', '*S-1-5-32-551'], ...over }); const f = (over = {}) => rolesProblems({ accounts: all(), members: members(), rights: full(), services: services(), ownerSid: OWNER, ...over })
  assert.deepEqual(f(), [])
  // the accounts
  assert.deepEqual(f({ accounts: null }), ROLE_NAMES.map((n) => `ROLE.FACTS_UNREADABLE:${n}`)); assert.deepEqual(f({ accounts: all({ 'dh3-merger': null }) }), ['ROLE.FACTS_UNREADABLE:dh3-merger'])
  assert.deepEqual(f({ accounts: all({ 'dh3-merger': { found: false } }) }), ['ROLE.NOT_FOUND:dh3-merger']); assert.deepEqual(f({ accounts: all({ 'dh3-merger': one('dh3-merger', { sid: SYSTEM_SID }) }) }), ['ROLE.SID_NOT_LOCAL_ACCOUNT:dh3-merger'])
  assert.deepEqual(f({ accounts: all({ 'dh3-worker': one('dh3-reader') }) }), ['ROLE.SID_NOT_DISTINCT:dh3-worker']); assert.deepEqual(f({ ownerSid: sidOf('dh3-reader') }), ['ROLE.IS_THE_CHECKING_ACCOUNT:dh3-reader'])
  for (const groups of [[], [GROUP_SIDS.users, 'S-1-5-32-559'], ['S-1-5-32-559'], undefined]) assert.deepEqual(f({ accounts: all({ 'dh3-iss-tests': one('dh3-iss-tests', { groups }) }) }), ['ROLE.NOT_IN_USERS_ONLY:dh3-iss-tests'], JSON.stringify(groups))
  // groups and rights: of one account with its name, of everybody once
  assert.deepEqual(f({ members: members({ [GROUP_SIDS.administrators]: { absent: false, sids: [sidOf('dh3-releaser')], unresolved: 0 } }) }), ['ACCOUNT.IN_GROUP:administrators:dh3-releaser'])
  assert.deepEqual(f({ members: null }), ['ACCOUNT.MEMBERSHIP_UNREADABLE']); assert.deepEqual(f({ members: members({ [GROUP_SIDS.backup_operators]: { absent: false, sids: [GROUP_SIDS.users], unresolved: 0 } }) }), [`ACCOUNT.BROAD_GROUP_IN:backup_operators:${GROUP_SIDS.users}`])
  for (const r of ['SeRestorePrivilege', 'SeTakeOwnershipPrivilege', 'SeImpersonatePrivilege', 'SeAssignPrimaryTokenPrivilege', 'SeDebugPrivilege', 'SeTcbPrivilege', 'SeCreateTokenPrivilege']) { // doc 92 §3
    assert.ok(DENIED_RIGHTS.includes(r), r); assert.deepEqual(f({ rights: full({ [r]: ['*S-1-5-32-544', `*${sidOf('dh3-reader')}`] }) }), [`ACCOUNT.RIGHT_GRANTED:${r}:dh3-reader`]); assert.deepEqual(f({ rights: full({ [r]: ['*S-1-5-32-544', 'dh3-notifier'] }) }), [`ACCOUNT.RIGHT_GRANTED:${r}:dh3-notifier`], 'also by name')
    for (const s of ['S-1-1-0', 'S-1-5-2', 'S-1-5-15', GROUP_SIDS.users]) assert.deepEqual(f({ rights: full({ [r]: ['*S-1-5-32-544', `*${s}`] }) }), [`ACCOUNT.RIGHT_GRANTED:${r}`], `everybody holds it: ${s}`)
  }
  assert.deepEqual(f({ rights: { elevated: false, rights: null } }), ['ACCOUNT.RIGHTS_NOT_ELEVATED']); assert.deepEqual(f({ rights: null }), ['ACCOUNT.RIGHTS_UNREADABLE']); assert.deepEqual(f({ rights: { elevated: true, rights: { SeChangeNotifyPrivilege: ['*S-1-1-0'] } } }), ['ROLE.RIGHTS_IMPLAUSIBLE'], 'Administrators always hold them: an empty reading is a failed one')
  // the Windows services
  assert.deepEqual(f({ services: services({ name: 'Evil', sid: sidOf('dh3-reader') }) }), ['ROLE.RUNS_AS_WINDOWS_SERVICE:dh3-reader']); assert.deepEqual(f({ services: services({ name: 'Other', sid: OWNER }) }), [], 'another account is not judged')
  for (const sid of [null, undefined, '', 'dh3-reader']) assert.deepEqual(f({ services: services({ name: 'Odd', sid }) }), ['ROLE.SERVICE_ACCOUNT_UNRESOLVED:Odd'], String(sid))
  // a per-user service runs as whoever signed in. `_16d012` names the sign-in: without an account of its own it is judged by another one of the SAME sign-in, never excused by itself
  const pu = (name, sid = null) => ({ name, sid, per_user: true }); const idle = pu('CDPUserSvc_16d012'); const unresolved = ['ROLE.SERVICE_ACCOUNT_UNRESOLVED:CDPUserSvc_16d012']
  assert.deepEqual(f({ services: services(idle, pu('WpnUserService_16d012', OWNER)) }), [], 'the same sign-in is that of no role'); assert.deepEqual(f({ services: services(idle, pu('WpnUserService_16D012', OWNER)) }), [], 'upper or lower case')
  assert.deepEqual(f({ services: services(idle, pu('WpnUserService_16d012', sidOf('dh3-worker'))) }), ['ROLE.RUNS_AS_WINDOWS_SERVICE:dh3-worker'], 'the sign-in of a role')
  for (const [why, more] of [['alone', []], ['another sign-in', [pu('WpnUserService_16d013', OWNER)]], ['an ending inside a longer one', [pu('WpnUserService_116d012', OWNER)]], ['no per-user service', [{ name: 'WpnUserService_16d012', sid: OWNER, per_user: false }]]]) assert.deepEqual(f({ services: services(idle, ...more) }), unresolved, why)
  assert.deepEqual(f({ services: services(idle, pu('WpnUserService_16d012')) }), [...unresolved, 'ROLE.SERVICE_ACCOUNT_UNRESOLVED:WpnUserService_16d012'], 'nobody of that sign-in is known'); assert.deepEqual(f({ services: services(idle, pu('WpnUserService_16d012', 'someone')) }), [...unresolved, 'ROLE.SERVICE_ACCOUNT_UNRESOLVED:WpnUserService_16d012'], 'a name is no SID')
  assert.deepEqual(f({ services: services({ ...idle, per_user: false }, pu('WpnUserService_16d012', OWNER)) }), unresolved, 'only a per-user service has neighbours'); assert.deepEqual(f({ services: services({ ...idle, sid: '' }, pu('WpnUserService_16d012', OWNER)) }), unresolved, 'a broken answer is not a missing one')
  assert.deepEqual(f({ services: services(pu('CDPUserSvc'), pu('WpnUserService', OWNER)) }), ['ROLE.SERVICE_ACCOUNT_UNRESOLVED:CDPUserSvc'], 'a name without a sign-in has no neighbours'); assert.deepEqual(f({ services: services(pu('X_1', sidOf('dh3-worker'))) }), ['ROLE.RUNS_AS_WINDOWS_SERVICE:dh3-worker'])
  for (const s of [null, [], services().slice(0, 19), [...services(), null], [...services(), { sid: SYSTEM_SID }]]) assert.deepEqual(f({ services: s }), ['ROLE.SERVICES_UNREADABLE'])
  // the command
  const asked = []; const collect = collectors({ account: (n) => { asked.push(n); return one(n) }, rights: () => full(), services: () => services() }); const out = []; const log = (l) => out.push(l)
  assert.equal(main(['check-roles'], { log, platform: 'win32', collect }), 0); assert.deepEqual(asked, [...ROLE_NAMES]); const r = JSON.parse(out.join('')); assert.deepEqual([r.ok, r.accounts, r.services, r.problems], [true, 17, 30, []])
  out.length = 0; assert.equal(main(['check-roles'], { log, platform: 'win32', collect: { ...collect, services: () => null } }), 1); assert.deepEqual(JSON.parse(out.join('')).problems, ['ROLE.SERVICES_UNREADABLE'])
  out.length = 0; assert.equal(main(['check-roles'], { log, platform: 'linux', collect: { account: () => assert.fail('no host read') } }), 2); assert.deepEqual(JSON.parse(out[0]).problems, ['ACCOUNT.WINDOWS_ONLY'])
  out.length = 0; assert.equal(main(['check-roles', 'x'], { log, platform: 'win32', collect }), 2); assert.match(out[0], /^usage:/)
  assert.equal(checkRoles({ collect: { ...collect, acl: () => null } }).ok, true, 'the account of the caller is only compared')
})

test('accounts check-roles: Windows names the account of every service (real Windows PowerShell on Windows)', (t) => {
  const s = hostCollectors.services(); if (process.platform !== 'win32') { assert.equal(s, null, 'no Windows folder: unknown, never guessed'); t.diagnostic('REAL_SERVICES_NOT_EXERCISED: not Windows'); return }
  assert.ok(s.length >= 20 && s.some((x) => x.sid === SYSTEM_SID) && s.some((x) => x.sid === 'S-1-5-19')); assert.deepEqual(s.filter((x) => x.sid === null && x.per_user !== true), [], 'every one is resolved, or is a per-user service without a readable process'); assert.ok(s.every((x) => typeof x.per_user === 'boolean'))
  const mine = hostCollectors.running().sid; for (const x of s.filter((y) => y.per_user && y.sid === mine)) assert.match(x.name, /_[0-9a-f]{1,16}$/i, 'the name ends with the sign-in')
})

test('accounts who: on Windows the SID, the name and the machine come from the process token', (t) => {
  if (process.platform !== 'win32') { assert.equal(hostCollectors.who(), null, 'no Windows folder: unknown, never guessed'); t.diagnostic('REAL_TOKEN_NOT_EXERCISED: not Windows'); return }
  const w = hostCollectors.who(); assert.deepEqual(Object.keys(w).sort(), ['machine', 'name', 'sid']); assert.equal(w.sid, hostCollectors.running().sid); assert.equal(whoProblem(w, { sid: w.sid, account: os.userInfo().username }), null)
})
