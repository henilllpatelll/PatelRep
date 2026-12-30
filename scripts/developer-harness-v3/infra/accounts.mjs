// Developer Harness V3 (G-WORKER-ACCOUNT stage 2, doc 63 §1) — the `dh3-controller` ACCOUNT: an OWNER PLAN and a READ-ONLY CHECK. This tool creates nothing, changes nothing and never elevates.
//   plan    prints the PowerShell the owner runs in an elevated window, as ONE script block (`& { ... }`) that is parsed completely before anything runs and stops at the first failure ($ErrorActionPreference =
//           'Stop'; every native command's exit code is checked): the account (standard user, member of `Users` only, password required, never expiring, not changeable by the account; the password is typed at a
//           secure prompt, never on a command line), its profile (created once), its root `<profile>\AppData\Local\PatelRep\dh3` with inheritance removed and full control for that account, SYSTEM and Administrators
//           only, and a `controller` subdirectory created only AFTER the root is secured. It refuses if the account, a profile folder or the root already exists, and checks every path component for a reparse point
//           immediately before each icacls call (which also runs with /L). It ends with the exact check command (the pinned node.exe, the installed copy). Groups are named by SID (names are localized).
//   check   reads the host and evaluates it with PURE evaluators over collected facts (the collectors are injected, so tests feed facts and never touch a host): the account's flags; the members of Administrators,
//           Remote Desktop Users, Backup Operators and Remote Management Users, by SID, nested groups expanded (an unresolvable member is a refusal) — none is the account or a broad well-known group that would
//           include it; the account is in `Users` only; the user rights assigned to it (a non-elevated or failed read is its own refusal, never a pass) contain none of SeDebug, SeBackup, SeRestore, SeTakeOwnership,
//           SeImpersonate, SeLoadDriver, SeTcb, SeAssignPrimaryToken, SeCreateToken; the root's DACL is PROTECTED and its principals are the allow-list; no reparse point on the path of the root or below it; the
//           controller SID is local, is not the SID of the account running the check (the owner) and is not any `--other-sid` (e.g. the worker's). It prints a DRAFT `accounts` record (no handle ids). Facts come from
//           PowerShell with a system module path only and the target in the environment, never in the command text (the rule of authority/trust-root.mjs collectAcl, which this reuses for the ACL facts).
//   check-roles  the same facts for EVERY account of the custody map (doc 92 §3: the proof of a pipe's server rests on them): each exists, is an account of its own, is in `Users` only, holds none of the rights above, and no
//           Windows service runs as one of them (a service sign-in brings SeImpersonate). Read-only; needs an elevated window like `check`, because the user rights do. A reading that cannot be true is a refusal.
// SCOPE (stated in the output): the DACLs of the root and of `controller` are checked, not those of items below `controller`; reparse points are enumerated for the whole tree.
// Residuals: a read of facts at one moment (an administrator can change the account afterwards); only what the checking account can read is seen (run `check` elevated: the user-rights read REQUIRES it, and so does
// reading another account's profile); a right granted to a group that CONTAINS one of the account's groups is not followed (direct memberships and the well-known groups every logon gets are).
//
//   node scripts/developer-harness-v3/infra/accounts.mjs plan --code-sha <40 hex>
//   node scripts/developer-harness-v3/infra/accounts.mjs check [--other-sid <S-1-5-21-...>]...
//   node scripts/developer-harness-v3/infra/accounts.mjs check-roles
import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { ADMIN_SIDS, DRIVE_PATH, aclRecordProblem, collectAcl, noReparsePoint } from '../authority/trust-root.mjs'
import { ROLE_ACCOUNTS } from '../orchestrator/live/custody.mjs'

export const ACCOUNT = 'dh3-controller'
export const GROUP_SIDS = Object.freeze({ users: 'S-1-5-32-545', administrators: 'S-1-5-32-544', remote_desktop_users: 'S-1-5-32-555', backup_operators: 'S-1-5-32-551', remote_management_users: 'S-1-5-32-580',
  // C-L1: the other built-in groups that grant privilege a standard account must never have (Hyper-V and network control, legacy write access, the operator groups, key operations)
  hyperv_administrators: 'S-1-5-32-578', network_configuration_operators: 'S-1-5-32-556', power_users: 'S-1-5-32-547', account_operators: 'S-1-5-32-548', server_operators: 'S-1-5-32-549', print_operators: 'S-1-5-32-550',
  replicator: 'S-1-5-32-552', cryptographic_operators: 'S-1-5-32-569', storage_replica_administrators: 'S-1-5-32-582', device_owners: 'S-1-5-32-583' })
export const SYSTEM_SID = 'S-1-5-18'
export const FULL_CONTROL = 0x1f01ff
/** principals that apply to any local logon, or that would include a standard account: a member of one of the four privileged groups is never acceptable */
export const BROAD_SIDS = Object.freeze(['S-1-1-0', 'S-1-5-11', 'S-1-5-4', 'S-1-5-3', 'S-1-5-2', 'S-1-5-15', 'S-1-5-113', 'S-1-5-114', 'S-1-2-0', 'S-1-2-1', 'S-1-5-64-10', 'S-1-5-32-545', 'S-1-5-32-546'])
/** well-known principals every local interactive, batch or S4U logon of a local account carries (user rights granted to them apply to the account) */
export const LOGON_SIDS = Object.freeze(['S-1-1-0', 'S-1-5-11', 'S-1-5-4', 'S-1-5-3', 'S-1-5-113', 'S-1-2-0', 'S-1-2-1', 'S-1-5-64-10'])
export const DENIED_RIGHTS = Object.freeze(['SeDebugPrivilege', 'SeBackupPrivilege', 'SeRestorePrivilege', 'SeTakeOwnershipPrivilege', 'SeImpersonatePrivilege', 'SeLoadDriverPrivilege', 'SeTcbPrivilege', 'SeAssignPrimaryTokenPrivilege', 'SeCreateTokenPrivilege', 'SeManageVolumePrivilege', 'SeRelabelPrivilege',
  'SeSystemtimePrivilege', 'SeSecurityPrivilege', 'SeCreateSymbolicLinkPrivilege', 'SeSystemEnvironmentPrivilege', 'SeTrustedCredManAccessPrivilege', 'SeDelegateSessionUserImpersonatePrivilege'])
// SeIncreaseQuotaPrivilege is deliberately NOT listed: its defaults (Administrators, LOCAL SERVICE, NETWORK SERVICE) could not be read here (secedit needs elevation), so it is left to one elevated export first
const PRIVILEGED = Object.freeze(Object.keys(GROUP_SIDS).filter((k) => k !== 'users'))
const LOCAL_SID = /^S-1-5-21-\d{1,10}-\d{1,10}-\d{1,10}-\d{1,10}$/
const SHA40 = /^[0-9a-f]{40}$/
/** the group every local account of this machine is in (Windows calls it None): the SID of the machine with the last part 513. An account's own list of groups does not name it. */
const machineGroup = (sid) => (typeof sid === 'string' && LOCAL_SID.test(sid) ? sid.replace(/\d+$/, '513') : null)
const plain = (x) => x !== null && typeof x === 'object' && !Array.isArray(x) && Object.getPrototypeOf(x) === Object.prototype
const list = (x) => (Array.isArray(x) ? x : x === undefined || x === null ? [] : [x])
export const ROOT_RELATIVE = Object.freeze(['AppData', 'Local', 'PatelRep', 'dh3'])
export const NODE_RELATIVE = 'node-v24.24.0-win-x64\\node.exe'
export const NODE_SHA256 = '48d1892809ac34d21aed7b21b3fbf6d6a4273b34a6637215e02f2d8fcefcb38e'
/**
 * The guard every elevated plan runs before it starts a program: Program Files and the Windows folder each come from two machine sources that must agree with the environment, no NODE_*, OPENSSL_* or SSL_CERT_*
 * variable exists, and the pinned node.exe must have the pinned digest BEFORE it is run. HONEST SCOPE: these checks catch ACCIDENTS (a stray variable, a redirected folder, a replaced node.exe); a hostile process
 * already running in the administrator's own session can bypass them (it controls the shell). The real protection is running the plan from a SEPARATE administrator account (ADMIN_ADVICE). `$pb` = <Program Files>\\PatelRep.
 */
export function guardLines() {
  return [
    "  $wd = [Environment]::GetFolderPath('Windows')",
    "  $k = 'HKLM:\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion'",
    '  $rw = (Get-ItemProperty -LiteralPath $k).SystemRoot',
    "  if ($wd -ne $rw) { throw 'Windows folder: two sources differ' }",
    "  if ($env:SystemRoot -ne $wd) { throw 'SystemRoot is redirected' }",
    "  if ($env:windir -ne $wd) { throw 'windir is redirected' }",
    '  $bad = Get-ChildItem Env: | Where-Object {',
    "    $_.Name -match '^(NODE_|OPENSSL_|SSL_CERT_)'",
    '  }',
    "  if ($bad) { throw 'NODE_/OPENSSL_/SSL_CERT_ variable is set' }",
    "  $pf = [Environment]::GetFolderPath('ProgramFiles')",
    "  $k2 = 'HKLM:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion'",
    '  $rf = (Get-ItemProperty -LiteralPath $k2).ProgramFilesDir',
    "  if ($pf -ne $rf) { throw 'Program Files: two sources differ' }",
    "  if ($pf -ne $env:ProgramFiles) { throw 'ProgramFiles is redirected' }",
    '  $pb = "$pf\\PatelRep"',
    `  $node = "$pb\\${NODE_RELATIVE}"`,
    '  $ok = Test-Path -LiteralPath $node -PathType Leaf',
    "  if (-not $ok) { throw 'pinned node missing' }",
    '  $h = (Get-FileHash -LiteralPath $node -Algorithm SHA256).Hash.ToLower()',
    `  $w1 = '${NODE_SHA256.slice(0, 32)}'`,
    `  $w2 = '${NODE_SHA256.slice(32)}'`,
    '  if ($h -ne "$w1$w2") {',
    "    throw 'pinned node.exe digest mismatch'",
    '  }',
  ]
}
/** D3: the FIRST statements of every plan, before any cmdlet or New-Object: the module search path is the machine's, so no user module can shadow a cmdlet that runs later. */
export const MODULE_LINES = Object.freeze([
  "  $w0 = [Environment]::GetFolderPath('Windows')",
  '  $env:PSModulePath = "$w0\\System32\\WindowsPowerShell\\v1.0\\Modules"',
])
/** Printed at the top of every elevated plan. */
export const ADMIN_ADVICE = Object.freeze([
  '# Run this from a SEPARATE administrator account if one exists:',
  '# elevation inside your everyday account does not stop malware that',
  '# already runs there (the checks below only catch accidents).',
  '# Start the window as: powershell.exe -NoProfile',
])

/** The owner's PowerShell: ONE script block, as short lines (<= 78 characters). Nothing here is executed by this tool. */
export function planLines({ codeSha } = {}) {
  if (typeof codeSha !== 'string' || !SHA40.test(codeSha)) throw Object.assign(new Error('ACCOUNT.CODE_SHA_INVALID'), { code: 'ACCOUNT.CODE_SHA_INVALID' })
  return [
    '# dh3-controller: owner steps. Run in an ELEVATED PowerShell window.',
    '# Paste ALL of it: it is one block, parsed whole, run once. A failure',
    '# stops it. The password is typed at the prompt, never on a line.',
    ...ADMIN_ADVICE,
    '& {',
    ...MODULE_LINES,
    "  $ErrorActionPreference = 'Stop'",
    '  Set-StrictMode -Version 2',
    `  $n = '${ACCOUNT}'`,
    ...guardLines(),
    `  $tool = "$pb\\dh3-code\\${codeSha}"`,
    '  $tool = "$tool\\scripts\\developer-harness-v3\\infra\\accounts.mjs"',
    "  if (-not (Test-Path -LiteralPath $tool)) { throw 'installed code missing' }",
    '  $wi = [Security.Principal.WindowsIdentity]::GetCurrent()',
    '  $wp = New-Object Security.Principal.WindowsPrincipal($wi)',
    '  $ra = [Security.Principal.WindowsBuiltInRole]::Administrator',
    "  if (-not $wp.IsInRole($ra)) { throw 'not elevated' }",
    '',
    '  $created = $false; $sid = $null',
    '  # Refuse if the account or any profile folder of that name exists.',
    '  if (Get-LocalUser -Name $n -ErrorAction SilentlyContinue) {',
    '    throw "$n already exists"',
    '  }',
    '  $users = Split-Path -Parent $env:USERPROFILE',
    '  if (Get-ChildItem -LiteralPath $users -Force -Filter "$n*") {',
    '    throw "a profile folder for $n already exists"',
    '  }',
    '',
    '  # 1. The account.',
    '  $pw = Read-Host -AsSecureString -Prompt "Password for $n"',
    '  $a = @{',
    '    Name = $n',
    '    Password = $pw',
    '    PasswordNeverExpires = $true',
    '    UserMayNotChangePassword = $true',
    '    AccountNeverExpires = $true',
    "    Description = 'DH3 controller (standard user)'",
    '  }',
    '  try {',
    '  New-LocalUser @a | Out-Null',
    '  $created = $true',
    '  # New-LocalUser leaves "password required" off: set it, then read it back.',
    '  & "$wd\\System32\\net.exe" user $n /passwordreq:yes | Out-Null',
    "  if ($LASTEXITCODE -ne 0) { throw 'passwordreq failed' }",
    '  $req = (Get-LocalUser -Name $n).PasswordRequired',
    "  if (-not $req) { throw 'password is still not required' }",
    '',
    '  # 2. Standard user: member of Users (S-1-5-32-545) and nothing else.',
    `  Add-LocalGroupMember -SID ${GROUP_SIDS.users} -Member $n`,
    '',
    '  # 3. Create the profile once (runas asks for the password itself).',
    '  runas "/user:$env:COMPUTERNAME\\$n" "cmd /c exit"',
    "  if ($LASTEXITCODE -ne 0) { throw 'runas failed' }",
    '  $sid = (Get-LocalUser -Name $n).SID.Value',
    '  $f = "SID=\'$sid\'"',
    '  $up = Get-CimInstance Win32_UserProfile -Filter $f',
    "  if (-not $up) { throw 'the profile was not created' }",
    '  $p = $up.LocalPath',
    "  $r = Join-Path $p 'AppData\\Local\\PatelRep\\dh3'",
    '  $c = Join-Path $r controller',
    "  if (Test-Path -LiteralPath $r) { throw 'the root already exists' }",
    '',
    '  # 4. The root. No reparse point on any component, checked each time.',
    '  $nr = {',
    '    param($x)',
    '    $i = Get-Item -LiteralPath $x -Force',
    '    $rp = [IO.FileAttributes]::ReparsePoint',
    '    if ($i.Attributes -band $rp) { throw "reparse point: $x" }',
    '  }',
    '  $ic = {',
    '    & icacls.exe @args',
    '    if ($LASTEXITCODE -ne 0) { throw "icacls failed: $args" }',
    '  }',
    '  $pp = "$p\\AppData\\Local\\PatelRep"',
    '  $chain = $p, "$p\\AppData", "$p\\AppData\\Local", $pp, $r',
    '  $chk = {',
    '    foreach ($x in $chain) {',
    '      if (Test-Path -LiteralPath $x) { & $nr $x }',
    '    }',
    '  }',
    '  & $chk',
    '  New-Item -ItemType Directory -Path $r | Out-Null',
    '  & $chk',
    "  & $ic $r '/inheritance:r' '/L'",
    '  $g1 = "*${sid}:(OI)(CI)F"',
    `  $g2 = "*${SYSTEM_SID}:(OI)(CI)F"`,
    `  $g3 = "*${GROUP_SIDS.administrators}:(OI)(CI)F"`,
    '  & $chk',
    "  & $ic $r '/grant:r' $g1 $g2 $g3 '/L'",
    '',
    '  # 5. Only now the controller directory (it inherits the root).',
    '  New-Item -ItemType Directory -Path $c | Out-Null',
    '  & $chk',
    '  & $nr $c',
    '  & $chk',
    '  & $ic $r',
    '',
    '  # 6. The read-only check (the pinned node.exe, the installed copy).',
    '  $o = @()',
    "  $w = Get-LocalUser -Name 'dh3-worker' -ErrorAction SilentlyContinue",
    "  if ($w) { $o = '--other-sid', $w.SID.Value }",
    '  & $node $tool check @o',
    '  "check exit code: $LASTEXITCODE"',
    '  } catch {',
    '    if ($created) {',
    "      'Half-created account. Review, then run elevated:'",
    "      '  1. Get-CimInstance Win32_UserProfile |'",
    "      '       Where-Object { $_.LocalPath -like \"*\\dh3-controller*\" } |'",
    "      '       Remove-CimInstance'",
    "      '  2. Remove-LocalUser -Name dh3-controller'",
    "      '  3. Look at, then delete, C:\\Users\\dh3-controller*'",
    "      '  4. Run this plan again.'",
    '    }',
    '    throw',
    '  }',
    '}',
  ]
}

/**
 * The owner command that gives dh3-worker a FRESH, empty, correctly protected root (round 5): the old `dh3` directory is MOVED ASIDE (renamed next to it), a NEW empty `dh3` is created and its owner and protected
 * DACL (dh3-worker, SYSTEM, Administrators) are set NON-RECURSIVELY. Nothing is ever deleted and no recursive ACL or ownership command runs anywhere (a tree the worker controls can hold hard links to administrator
 * files and junctions; an elevated recursive rewrite would follow or change them). Identities are compared by SID. The account is DISABLED first, so no new process or S4U logon can start, and every process of its SID
 * must be gone; it is re-enabled in a finally block (and a failure to re-enable is printed). The chain profile..dh3 is checked for reparse points before each step. The remaining race is only the instant between the
 * last check and the rename/icacls, with the account disabled and no process of it running; the final verification fails the plan if the result is not exactly as intended.
 */
export function workerRootPlanLines() {
  return [
    '# dh3-worker root: MOVE the old one aside, create a fresh empty root',
    '# for dh3-worker + SYSTEM + Administrators. Nothing is deleted; no',
    '# recursive ACL or ownership command is used. ELEVATED.',
    ...ADMIN_ADVICE,
    '# Afterwards, as dh3-worker: setup, provision, verify-isolation. Its',
    '# login state is gone too. Provisioning needs about 64 GB free (the',
    '# resource governor: 40 GB floor + 24 GB VM disk) plus the downloads.',
    '# The old directory (dh3.old-<time>) holds earlier evidence: you review',
    '# it and delete it later, by hand.',
    '# Closing the window midway leaves dh3-worker DISABLED (safe). Re-enable',
    '# it with: Enable-LocalUser -Name dh3-worker',
    '& {',
    ...MODULE_LINES,
    "  $ErrorActionPreference = 'Stop'",
    '  Set-StrictMode -Version 2',
    '  $wi = [Security.Principal.WindowsIdentity]::GetCurrent()',
    '  $wp = New-Object Security.Principal.WindowsPrincipal($wi)',
    '  $ra = [Security.Principal.WindowsBuiltInRole]::Administrator',
    "  if (-not $wp.IsInRole($ra)) { throw 'not elevated' }",
    ...guardLines(),
    '  $t = [Security.Principal.SecurityIdentifier]',
    "  $u = Get-LocalUser -Name 'dh3-worker'",
    '  $sid = $u.SID.Value',
    '  $wasOn = [bool]$u.Enabled',
    "  $adm = 'S-1-5-32-544'",
    '  # Tasks: compare by SID; only the two PatelRep tasks may exist.',
    '  $ts = {',
    '    param($x)',
    "    $mk = 'Security.Principal.NTAccount'",
    '    try { (New-Object $mk $x).Translate($t).Value }',
    '    catch { $x }',
    '  }',
    "  $known = 'dh3-worker-supervisor', 'dh3-worker-supervisor-measure'",
    '  $mine = @(Get-ScheduledTask | Where-Object {',
    '    (& $ts $_.Principal.UserId) -eq $sid })',
    '  $odd = @($mine | Where-Object {',
    "    $_.TaskPath -ne '\\PatelRep\\' -or $known -notcontains $_.TaskName })",
    "  if ($odd.Count) { throw 'another scheduled task runs as dh3-worker' }",
    '  $f = "SID=\'$sid\'"',
    '  $up = Get-CimInstance Win32_UserProfile -Filter $f',
    "  if (-not $up) { throw 'no profile' }",
    '  $p = $up.LocalPath',
    "  $kk = 'HKLM:\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion'",
    '  $kk = "$kk\\ProfileList\\$sid"',
    '  $rp0 = (Get-ItemProperty -LiteralPath $kk).ProfileImagePath',
    "  if ($rp0 -ne $p) { throw 'profile path: two sources differ' }",
    "  $r = Join-Path $p 'AppData\\Local\\PatelRep\\dh3'",
    '  $stamp = Get-Date -Format yyyyMMdd-HHmmss',
    '  $oldname = "dh3.old-$stamp"',
    '  $old = Join-Path (Split-Path -Parent $r) $oldname',
    '  $ok = Test-Path -LiteralPath $r -PathType Container',
    "  if (-not $ok) { throw 'no root' }",
    "  if (Test-Path -LiteralPath $old) { throw 'the new name exists' }",
    '  $nr = {',
    '    param($x)',
    '    $i = Get-Item -LiteralPath $x -Force',
    '    $rp = [IO.FileAttributes]::ReparsePoint',
    '    if ($i.Attributes -band $rp) { throw "reparse point: $x" }',
    '  }',
    '  $pp = "$p\\AppData\\Local\\PatelRep"',
    '  $chain = $p, "$p\\AppData", "$p\\AppData\\Local", $pp, $r',
    '  $chk = { foreach ($x in $chain) { & $nr $x } }',
    '  $ic = {',
    '    & icacls.exe @args',
    '    if ($LASTEXITCODE -ne 0) { throw "icacls failed: $args" }',
    '  }',
    '  $g1 = "*${sid}:(OI)(CI)F"',
    '  $g2 = "*S-1-5-18:(OI)(CI)F"',
    '  $g3 = "*S-1-5-32-544:(OI)(CI)F"',
    '  $keep = $sid, "S-1-5-18", $adm',
    '  $disabled = $false; $moved = $false',
    '  try {',
    '    if ($wasOn) {',
    '      Disable-LocalUser -SID $sid',
    '      $disabled = $true',
    '    } else {',
    "      'dh3-worker was already disabled: it stays disabled'",
    '    }',
    '    $left = @()',
    '    foreach ($wp0 in Get-CimInstance Win32_Process) {',
    '      $pid0 = $wp0.ProcessId',
    '      try {',
    '        $o = Invoke-CimMethod -InputObject $wp0 -MethodName GetOwnerSid',
    '      } catch {',
    '        $q = "ProcessId=$pid0"',
    '        $still = Get-CimInstance Win32_Process -Filter $q',
    '        if ($still) {',
    '          throw "cannot read the owner of process ${pid0}: stop here"',
    '        }',
    '        continue',
    '      }',
    "      $sp = $o.PSObject.Properties['Sid']",
    '      if ($sp -and $sp.Value -eq $sid) { $left += $wp0 }',
    '    }',
    "    if ($left.Count) { throw 'processes of dh3-worker still run' }",
    '    & $chk',
    '    Rename-Item -LiteralPath $r -NewName $oldname',
    '    $moved = $true',
    '    New-Item -ItemType Directory -Path $r | Out-Null',
    '    & $chk',
    "    & $ic $r '/inheritance:r' '/L'",
    '    & $chk',
    "    & $ic $r '/grant:r' $g1 $g2 $g3 '/L'",
    '    & $chk',
    "    & $ic $r '/setowner' \"*$sid\" '/L'",
    '    # Verification: it must pass or the plan fails.',
    '    $a = Get-Acl -LiteralPath $r',
    "    if (-not $a.AreAccessRulesProtected) { throw 'root not protected' }",
    '    $rs = @($a.Access | ForEach-Object {',
    '      $_.IdentityReference.Translate($t).Value',
    '    } | Sort-Object -Unique)',
    '    $d = @(Compare-Object $rs @($keep | Sort-Object -Unique))',
    "    if ($d.Count) { throw 'principals are not exactly the three' }",
    "    if ($a.GetOwner($t).Value -ne $sid) { throw 'owner is wrong' }",
    '    $inside = @(Get-ChildItem -LiteralPath $r -Force)',
    "    if ($inside.Count) { throw 'the new root is not empty' }",
    '    & $nr $r',
    '    & $ic $r',
    "    'fresh root ready; the old one is: ' + $old",
    '  } catch {',
    '    if ($moved) {',
    "      'FAILED after the move. Nothing was deleted. As owner:'",
    '      "  1. If $r exists, rename it to dh3.failed-$stamp"',
    '      "  2. Rename $old back to dh3"',
    '    }',
    '    throw',
    '  } finally {',
    '    if ($disabled) {',
    '      try { Enable-LocalUser -SID $sid }',
    '      catch {',
    '        Write-Host "FAILED to re-enable dh3-worker!"',
    "        Write-Host 'Run: Enable-LocalUser -Name dh3-worker'",
    '      }',
    '    }',
    '  }',
    '}',
  ]
}

/** Pure: problems of the account facts. `f` = {found, sid, enabled, password_required, password_expires, user_may_change_password, account_expires, groups:[sid], profile_path}. */
export function accountProblems(f, { ownerSid = null, otherSids = [] } = {}) {
  if (!plain(f)) return ['ACCOUNT.FACTS_UNREADABLE']
  if (f.found !== true) return ['ACCOUNT.NOT_FOUND']
  const p = []
  if (typeof f.sid !== 'string' || !LOCAL_SID.test(f.sid)) p.push('ACCOUNT.SID_NOT_LOCAL_ACCOUNT')
  if (f.enabled !== true) p.push('ACCOUNT.DISABLED')
  if (f.password_required !== true) p.push('ACCOUNT.PASSWORD_NOT_REQUIRED')
  if (f.password_expires !== null) p.push('ACCOUNT.PASSWORD_EXPIRES')
  if (f.user_may_change_password !== false) p.push('ACCOUNT.USER_MAY_CHANGE_PASSWORD')
  if (f.account_expires !== null) p.push('ACCOUNT.ACCOUNT_EXPIRES')
  const groups = list(f.groups)
  if (!groups.every((g) => typeof g === 'string')) p.push('ACCOUNT.GROUPS_UNREADABLE')
  else {
    const named = Object.entries(GROUP_SIDS).filter(([k]) => k !== 'users')
    for (const [k, sid] of named) if (groups.includes(sid)) p.push(`ACCOUNT.IN_GROUP:${k}`)
    if (!groups.includes(GROUP_SIDS.users)) p.push('ACCOUNT.NOT_IN_USERS')
    for (const g of groups) if (g !== GROUP_SIDS.users && !named.some(([, sid]) => sid === g)) p.push(`ACCOUNT.EXTRA_GROUP:${g.slice(0, 60)}`)
  }
  if (typeof f.profile_path !== 'string' || !DRIVE_PATH.test(f.profile_path)) p.push('ACCOUNT.PROFILE_MISSING')
  if (typeof ownerSid === 'string' && f.sid === ownerSid) p.push('ACCOUNT.SID_IS_THE_CHECKING_ACCOUNT')
  for (const o of otherSids) if (f.sid === o) p.push('ACCOUNT.SID_NOT_DISTINCT')
  return p
}

/**
 * Pure (M4): the members of the four privileged groups. `m` = {<group sid>: {absent?:boolean, sids:[sid...], unresolved:number}} where `sids` are the EFFECTIVE members (nested groups expanded by the collector)
 * and `unresolved` counts members it could not resolve or expand. A group that does not exist on this edition of Windows (absent) holds no one; Administrators exists on every one, so `absent` is a failed
 * reading there. A missing entry is a refusal, never a pass.
 */
export function membershipProblems(m, accountSid) {
  if (!plain(m)) return ['ACCOUNT.MEMBERSHIP_UNREADABLE']
  const p = []; const own = machineGroup(accountSid)
  for (const name of PRIVILEGED) {
    const g = m[GROUP_SIDS[name]]
    if (!plain(g)) { p.push(`ACCOUNT.MEMBERSHIP_UNREADABLE:${name}`); continue }
    if (g.absent === true) { if (name === 'administrators') p.push(`ACCOUNT.MEMBERSHIP_UNREADABLE:${name}`); continue }
    if (!Array.isArray(g.sids) || !g.sids.every((s) => typeof s === 'string') || !Number.isSafeInteger(g.unresolved) || g.unresolved < 0) { p.push(`ACCOUNT.MEMBERSHIP_UNREADABLE:${name}`); continue }
    if (g.unresolved > 0) p.push(`ACCOUNT.GROUP_MEMBERS_UNRESOLVED:${name}`)
    if (g.sids.includes(accountSid)) p.push(`ACCOUNT.IN_GROUP:${name}`)
    for (const s of g.sids) if (BROAD_SIDS.includes(s)) p.push(`ACCOUNT.BROAD_GROUP_IN:${name}:${s}`)
    if (own !== null && g.sids.includes(own)) p.push(`ACCOUNT.BROAD_GROUP_IN:${name}:${own}`)
  }
  return [...new Set(p)]
}

/** Pure: parse the USER_RIGHTS lines of `secedit /export` (`SeXPrivilege = *S-1-5-32-544,*S-1-5-21-...,Name`) into {privilege: [entry...]}; null for anything that is not that. */
export function parseRights(lines) {
  if (!Array.isArray(lines) || lines.length > 400 || !lines.every((l) => typeof l === 'string' && l.length < 4000)) return null
  const out = {}; for (const l of lines) { const m = /^(Se[A-Za-z]+Privilege|Se[A-Za-z]+Right)\s*=\s*(.*)$/.exec(l.trim()); if (m) out[m[1]] = m[2].split(',').map((x) => x.trim()).filter(Boolean) }
  return Object.keys(out).length ? out : null
}
/**
 * Pure (M4): the account's user rights. `r` = {elevated:boolean, rights:{privilege:[entry]}|null}. A read that was not elevated or failed is a refusal with its own code. An entry `*S-...` is a SID; any other
 * entry is an account name (compared with the account's own name, domain prefix ignored).
 */
export function rightsProblems(r, { accountSid, groups = [], name = ACCOUNT }) {
  if (!plain(r)) return ['ACCOUNT.RIGHTS_UNREADABLE']
  if (r.elevated !== true) return ['ACCOUNT.RIGHTS_NOT_ELEVATED']
  if (!plain(r.rights)) return ['ACCOUNT.RIGHTS_UNREADABLE']
  const mine = new Set([accountSid, machineGroup(accountSid), ...list(groups), ...LOGON_SIDS]); const p = []
  for (const priv of DENIED_RIGHTS) {
    const entries = list(r.rights[priv])
    if (entries.some((e) => (e.startsWith('*') ? mine.has(e.slice(1)) : e.split('\\').at(-1).toLowerCase() === name))) p.push(`ACCOUNT.RIGHT_GRANTED:${priv}`)
  }
  return p
}

/**
 * Pure: problems of the root's collected facts. `acl` = collectAcl's items for the paths named by `names` (default [root, controller]); `facts` = {protected, reparse_below:[path], real_path_ok}. Only the
 * principals in `required` + `optional` may hold an allow ACE (each with its own ACE); every `required` one must hold full control; no deny ACE; the DACL is protected; no reparse point anywhere on the path or below.
 */
export function rootProblems({ acl, facts, accountSid, names = ['root', 'controller'], required = null, optional = [], ownerOk = [] }) {
  if (typeof accountSid !== 'string' || !LOCAL_SID.test(accountSid)) return ['ROOT.ACCOUNT_SID_UNKNOWN']
  if (!Array.isArray(acl) || acl.length !== names.length) return ['ROOT.ACL_UNREADABLE']
  if (!plain(facts)) return ['ROOT.FACTS_UNREADABLE']
  const must = required ?? [accountSid, SYSTEM_SID, GROUP_SIDS.administrators]; const allowed = [...must, ...optional]
  const p = []
  acl.forEach((it, i) => {
    const bad = aclRecordProblem(it); if (bad !== null) { p.push(`ROOT.${bad.slice(0, 100)}`); return }
    const n = names[i]
    if (it.reparse === true) p.push(`ROOT.REPARSE_POINT:${n}`)
    if (!allowed.includes(it.owner) && !ADMIN_SIDS.includes(it.owner) && !ownerOk.includes(it.owner)) p.push(`ROOT.OWNER_NOT_ALLOWED:${n}`)
    for (const a of it.aces) {
      if (a.allow !== true) { p.push(`ROOT.DENY_ACE:${n}`); continue }
      if (!allowed.includes(a.sid)) p.push(`ROOT.PRINCIPAL_NOT_ALLOWED:${n}:${a.sid.slice(0, 60)}`)
    }
    for (const sid of must) if (!it.aces.some((a) => a.allow === true && a.sid === sid && a.inherit_only === false && ((a.rights & FULL_CONTROL) === FULL_CONTROL || (a.rights & 0x10000000) !== 0))) p.push(`ROOT.NO_FULL_CONTROL:${n}:${sid === accountSid ? 'account' : sid}`)
  })
  if (facts.protected !== true) p.push('ROOT.DACL_NOT_PROTECTED')
  if (facts.real_path_ok !== true) p.push('ROOT.PATH_THROUGH_REPARSE_POINT')
  if (!Array.isArray(facts.reparse_below)) p.push('ROOT.FACTS_UNREADABLE'); else if (facts.reparse_below.length) p.push('ROOT.REPARSE_POINT_BELOW')
  return [...new Set(p)]
}

/**
 * Pure (M2): is `root` exactly the RUNNING account's own D3.3 root, behind a protected DACL limited to that account, SYSTEM, Administrators and (only when the config names it) the owner's account?
 * `running` = {sid, profile_path} from the machine (the profile registry), never from the environment; `acl` = collectAcl's result for [root] or [root, service]; `facts` = rootFacts(root) without recursion.
 * Account and SYSTEM are REQUIRED, Administrators ALLOWED, anyone else (the owner's own entry doc 78 §2.2 describes included) refused: see `worker-root-plan`. Returns the first problem code or null.
 */
export function runningRootProblem({ root, running, acl, facts, names = null, platform = process.platform }) {
  const P = platform === 'win32' ? path.win32 : path.posix
  if (!plain(running) || typeof running.sid !== 'string' || !LOCAL_SID.test(running.sid) || typeof running.profile_path !== 'string') return 'SERVICE.ROOT_ACCOUNT_UNKNOWN'
  const norm = (x) => (platform === 'win32' ? P.normalize(x).toLowerCase() : P.normalize(x))
  if (typeof root !== 'string' || norm(root) !== norm(P.join(running.profile_path, ...ROOT_RELATIVE))) return 'SERVICE.ROOT_NOT_PROFILE_ROOT'
  if (!plain(acl) || acl.user_sid !== running.sid || !Array.isArray(acl.items)) return 'SERVICE.ROOT_ACCOUNT_MISMATCH'
  const labels = names ?? (acl.items.length === 2 ? ['root', 'service'] : ['root'])
  const q = rootProblems({ acl: acl.items, facts, accountSid: running.sid, names: labels, required: [running.sid, SYSTEM_SID], optional: [GROUP_SIDS.administrators] })
  return q.length ? `SERVICE.ROOT_UNSAFE:${q[0]}` : null
}

/**
 * Pure (update B): is this process the LOCAL account `account` of this machine? `who` = hostCollectors.who() (from the process token, never from the environment); `sid` = the SID the caller's other facts (ACL, profile)
 * were read for, so a name can never vouch for facts of another account. One rule for every program that may run only as one account. @returns {'ACCOUNT_UNKNOWN'|'NOT_THE_ACCOUNT_OF_THIS_ROLE'|null}
 */
export function whoProblem(who, { sid, account }) {
  if (!plain(who) || typeof who.sid !== 'string' || who.sid !== sid || typeof who.name !== 'string' || typeof who.machine !== 'string' || who.machine === '') return 'ACCOUNT_UNKNOWN'
  return who.name.toLowerCase() === `${who.machine}\\${account}`.toLowerCase() ? null : 'NOT_THE_ACCOUNT_OF_THIS_ROLE'
}

/** Pure: the report of one check from collected facts. */
export function evaluateCheck({ account, acl, rootFacts, members, rights, ownerSid = null, otherSids = [] }) {
  const problems = accountProblems(account, { ownerSid, otherSids }); const found = plain(account) && account.found === true
  let root = null
  if (found && typeof account.profile_path === 'string' && DRIVE_PATH.test(account.profile_path)) {
    root = path.win32.join(account.profile_path, ...ROOT_RELATIVE)
    problems.push(...rootProblems({ acl, facts: rootFacts, accountSid: account.sid }))
  }
  const sid = found && typeof account.sid === 'string' && LOCAL_SID.test(account.sid) ? account.sid : null
  if (found && sid !== null) { problems.push(...membershipProblems(members, sid)); problems.push(...rightsProblems(rights, { accountSid: sid, groups: list(account.groups) })) }
  return { ok: problems.length === 0, account: ACCOUNT, sid, root, problems: [...new Set(problems)],
    draft_accounts_record: sid === null ? null : { controller_sid: sid, roles: { controller: { account: ACCOUNT, sid } } }, note: 'draft only: the owner adds handle ids and the other roles in the signed policy',
    scope: 'DACLs of the root and of controller are checked, not those of items below controller; reparse points are enumerated for the whole tree; user rights need an elevated check' }
}

/** Every account of the custody map, once. */
export const ROLE_NAMES = Object.freeze([...new Set(Object.values(ROLE_ACCOUNTS))].sort())
/** rights that Administrators hold on every Windows: a reading without them is a failed one */
const ALWAYS_HELD = Object.freeze(['SeDebugPrivilege', 'SeImpersonatePrivilege', 'SeRestorePrivilege'])
const MIN_SERVICES = 20
const ANY_SID = /^S-1-[0-9-]+$/
/** the end of the name that all per-user services of one sign-in share (`_16d012`), or null */
const signInOf = (s) => (s.per_user === true ? /_[0-9a-f]{1,16}$/i.exec(s.name)?.[0].toLowerCase() ?? null : null)
/**
 * Pure (doc 92 §3, doc 93 §5): the problems of ALL service accounts. `accounts` = {<name>: the facts of accountProblems}, `services` = [{name, sid|null, per_user}] (sid = the account the Windows service runs as, null = not known;
 * per_user = Windows made it for one sign-in: it has no account of its own and runs as whoever signed in. Without a process its account can only be read from another one of the SAME sign-in),
 * `members` and `rights` as in membershipProblems and rightsProblems. A problem of one account ends with its name; one without a name concerns the reading or every account.
 */
export function rolesProblems({ accounts, members, rights, services, ownerSid = null }) {
  const everyone = { accountSid: null, groups: BROAD_SIDS, name: '' }; const p = [...membershipProblems(members, null), ...rightsProblems(rights, everyone)]; const common = new Set(p)
  if (plain(rights) && plain(rights.rights) && !ALWAYS_HELD.every((r) => list(rights.rights[r]).includes(`*${GROUP_SIDS.administrators}`))) p.push('ROLE.RIGHTS_IMPLAUSIBLE')
  const bySid = new Map()
  for (const name of ROLE_NAMES) {
    const f = plain(accounts) ? accounts[name] : null
    if (!plain(f)) { p.push(`ROLE.FACTS_UNREADABLE:${name}`); continue }
    if (f.found !== true) { p.push(`ROLE.NOT_FOUND:${name}`); continue }
    if (typeof f.sid !== 'string' || !LOCAL_SID.test(f.sid)) { p.push(`ROLE.SID_NOT_LOCAL_ACCOUNT:${name}`); continue }
    if (bySid.has(f.sid)) p.push(`ROLE.SID_NOT_DISTINCT:${name}`); else bySid.set(f.sid, name)
    if (f.sid === ownerSid) p.push(`ROLE.IS_THE_CHECKING_ACCOUNT:${name}`)
    const groups = list(f.groups); if (groups.length !== 1 || groups[0] !== GROUP_SIDS.users) p.push(`ROLE.NOT_IN_USERS_ONLY:${name}`)
    for (const x of [...membershipProblems(members, f.sid), ...rightsProblems(rights, { accountSid: f.sid, groups, name })]) if (!common.has(x)) p.push(`${x}:${name}`)
  }
  if (!Array.isArray(services) || services.length < MIN_SERVICES || !services.every((s) => plain(s) && typeof s.name === 'string')) p.push('ROLE.SERVICES_UNREADABLE') // a running Windows has hundreds
  else {
    const isSid = (s) => typeof s.sid === 'string' && ANY_SID.test(s.sid); const judged = new Set(services.filter(isSid).map(signInOf)); judged.delete(null) // the sign-ins whose account is known (and judged below)
    for (const s of services) {
      if (s.sid === null && judged.has(signInOf(s))) continue
      if (!isSid(s)) p.push(`ROLE.SERVICE_ACCOUNT_UNRESOLVED:${s.name.slice(0, 60)}`); else if (bySid.has(s.sid)) p.push(`ROLE.RUNS_AS_WINDOWS_SERVICE:${bySid.get(s.sid)}`)
    }
  }
  return [...new Set(p)]
}

/** The child's whole environment. PATHEXT must name .EXE: without it Windows PowerShell treats a native program as a document ("Cannot run a document in the middle of a pipeline") and reports no exit code. */
export const powerShellEnv = (sysroot, extraEnv) => ({ SYSTEMROOT: sysroot, PATHEXT: '.EXE', PSModulePath: path.win32.join(sysroot, 'System32', 'WindowsPowerShell', 'v1.0', 'Modules'), ...extraEnv })
/** PowerShell with a system module path only and the target in the environment (the hardening of authority/trust-root.mjs collectAcl). @returns {string|null} trimmed stdout */
export function runPowerShell(script, extraEnv) {
  const sysroot = process.env.SYSTEMROOT; if (typeof sysroot !== 'string' || !DRIVE_PATH.test(sysroot)) return null
  const psHome = path.win32.join(sysroot, 'System32', 'WindowsPowerShell', 'v1.0')
  const r = spawnSync(path.win32.join(psHome, 'powershell.exe'), ['-NoProfile', '-NonInteractive', '-Command', script], { encoding: 'utf8', windowsHide: true, timeout: 120000, maxBuffer: 4 * 1024 * 1024,
    env: powerShellEnv(sysroot, extraEnv) })
  return r.status === 0 ? r.stdout.trim() : null
}
function psJson(script, extraEnv) { const t = runPowerShell(script, extraEnv); if (t === null) return null; try { return JSON.parse(t) } catch { return null } }
const ACCOUNT_SCRIPT = "$ErrorActionPreference='Stop'; $n=$env:DH3_ACCOUNT; $u=Get-LocalUser -Name $n -ErrorAction SilentlyContinue; " +
  "if (-not $u) { [pscustomobject]@{ found=$false } | ConvertTo-Json -Compress; exit 0 }; $sid=$u.SID.Value; $adsi=[ADSI]('WinNT://./'+$n+',user'); " +
  "$g=@($adsi.Groups() | ForEach-Object { $b=$_.GetType().InvokeMember('objectSid','GetProperty',$null,$_,$null); (New-Object System.Security.Principal.SecurityIdentifier($b,0)).Value }); " +
  "$pr=Get-CimInstance Win32_UserProfile -Filter (\"SID='\"+$sid+\"'\"); " +
  "[pscustomobject]@{ found=$true; sid=$sid; enabled=[bool]$u.Enabled; password_required=[bool]$u.PasswordRequired; user_may_change_password=[bool]$u.UserMayChangePassword; " +
  "password_expires=$(if ($u.PasswordExpires) { $u.PasswordExpires.ToString('o') } else { $null }); account_expires=$(if ($u.AccountExpires) { $u.AccountExpires.ToString('o') } else { $null }); " +
  "groups=$g; profile_path=$(if ($pr) { $pr.LocalPath } else { $null }) } | ConvertTo-Json -Compress -Depth 3"
// $recurse: the whole tree for the controller account's small root; the worker's root holds a whole MSYS2 runtime, so the service check looks at the path chain and the DACL only
const ROOT_SCRIPT = "$ErrorActionPreference='Stop'; $r=$env:DH3_ROOT; $a=Get-Acl -LiteralPath $r; $rp=@(); " +
  "if ($env:DH3_RECURSE -eq '1') { $rp=@(Get-ChildItem -LiteralPath $r -Recurse -Force -Attributes ReparsePoint | Select-Object -First 20 -ExpandProperty FullName) }; " +
  "[pscustomobject]@{ protected=[bool]$a.AreAccessRulesProtected; reparse_below=$rp } | ConvertTo-Json -Compress -Depth 3"
// the running account: its SID from the process token, its profile from the machine's profile registry (HKLM, administrator-writable only): never from the environment, which an S4U logon may not set
const RUNNING_SCRIPT = "$ErrorActionPreference='Stop'; $sid=[System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value; " +
  "$k=[Microsoft.Win32.Registry]::LocalMachine.OpenSubKey('SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion\\ProfileList\\'+$sid); " +
  "$pp=$null; if ($k) { $pp=[string]$k.GetValue('ProfileImagePath') }; [pscustomobject]@{ sid=$sid; profile_path=$pp } | ConvertTo-Json -Compress"
// the running account's name as Windows resolves it for the SID in the process token ('MACHINE\account'; a domain account has its domain there), and the machine's own name to compare the first part with
const WHO_SCRIPT = "$ErrorActionPreference='Stop'; $u=[System.Security.Principal.WindowsIdentity]::GetCurrent().User; " +
  '[pscustomobject]@{ sid=$u.Value; name=$u.Translate([System.Security.Principal.NTAccount]).Value; machine=[Environment]::MachineName } | ConvertTo-Json -Compress'
// effective members of the four privileged groups: nested groups are expanded (bounded depth); a member that cannot be resolved or expanded is COUNTED, never skipped
const MEMBERS_SCRIPT = "$ErrorActionPreference='Stop'; " +
  "function Sid($o) { $b=$o.GetType().InvokeMember('objectSid','GetProperty',$null,$o,$null); (New-Object System.Security.Principal.SecurityIdentifier($b,0)).Value }; " +
  "function Walk($name,$depth,$seen,$res) { $grp=[ADSI](\"WinNT://./$name,group\"); foreach ($m in $grp.Members()) { try { $s=Sid $m; $c=$m.GetType().InvokeMember('Class','GetProperty',$null,$m,$null); [void]$res.sids.Add($s); " +
  "if ($c -eq 'Group') { if ($depth -ge 3) { $res.unresolved++ } elseif (-not $seen.Contains($s)) { [void]$seen.Add($s); $nn=$m.GetType().InvokeMember('Name','GetProperty',$null,$m,$null); try { Walk $nn ($depth+1) $seen $res } catch { $res.unresolved++ } } } } catch { $res.unresolved++ } } }; " +
  "$out=@{}; foreach ($gs in $env:DH3_GROUPS -split ',') { $name=$null; try { $name=(New-Object System.Security.Principal.SecurityIdentifier($gs)).Translate([System.Security.Principal.NTAccount]).Value.Split('\\')[-1] } catch { }; " +
  "if (-not $name) { $out[$gs]=@{ absent=$true; sids=@(); unresolved=0 }; continue }; $res=@{ sids=(New-Object System.Collections.ArrayList); unresolved=0 }; $seen=New-Object System.Collections.ArrayList; " +
  "try { Walk $name 0 $seen $res } catch { $res.unresolved++ }; $out[$gs]=@{ absent=$false; sids=@($res.sids); unresolved=$res.unresolved } }; $out | ConvertTo-Json -Compress -Depth 5"
// user rights: `secedit /export` needs an ELEVATED token; a non-elevated or failed read says so (its own refusal), and the temporary file is the one this call created, deleted after
// ReadAllLines, not Get-Content: Get-Content adds note properties (PSPath, ...) to every line, and Windows PowerShell's ConvertTo-Json then writes objects instead of strings
export const RIGHTS_LINES = "@([IO.File]::ReadAllLines($f) | Where-Object { $_ -match '^Se[A-Za-z]+ *=' })"
// secedit fails ("An extended error has occurred", exit 1) when TMP is not set, and the reduced environment has only TEMP (host run of 2026-12-24)
export const RIGHTS_SCRIPT = "$ErrorActionPreference='Stop'; $id=[System.Security.Principal.WindowsIdentity]::GetCurrent(); $el=(New-Object System.Security.Principal.WindowsPrincipal($id)).IsInRole([System.Security.Principal.WindowsBuiltInRole]::Administrator); " +
  "if (-not $el) { [pscustomobject]@{ elevated=$false; lines=@() } | ConvertTo-Json -Compress; exit 0 }; $f=Join-Path $env:TEMP ('dh3-rights-'+[guid]::NewGuid().ToString('N')+'.inf'); $env:TMP=$env:TEMP; " +
  "try { & (Join-Path $env:SYSTEMROOT 'System32\\secedit.exe') /export /cfg $f /areas USER_RIGHTS | Out-Null; if ($LASTEXITCODE -ne 0) { [pscustomobject]@{ elevated=$true; lines=@() } | ConvertTo-Json -Compress } else { " +
  "$l=" + RIGHTS_LINES + "; [pscustomobject]@{ elevated=$true; lines=$l } | ConvertTo-Json -Compress -Depth 3 } } finally { Remove-Item -LiteralPath $f -Force -ErrorAction SilentlyContinue }"

// every Windows service with the SID of the account it runs as. No name in Windows' answer has two reasons (measured 2026-12-29): the caller may not read that service (its name is in the registry), or it is a PER-USER
// service (type bit 0x80), which runs as whoever is signed in: then the owner of its process counts. Without a process, or with an owner that cannot be read, it is reported as null and per_user. Never as SYSTEM.
const SERVICES_SCRIPT = "$ErrorActionPreference='Stop'; $known=@{}; $l=@(Get-CimInstance Win32_Service | ForEach-Object { $n=[string]$_.StartName; $s=$null; $pu=$false; $type=0; " +
  "if (-not $n) { $k=[Microsoft.Win32.Registry]::LocalMachine.OpenSubKey('SYSTEM\\CurrentControlSet\\Services\\'+$_.Name); if ($k) { $n=[string]$k.GetValue('ObjectName'); $type=[int]$k.GetValue('Type') } }; " +
  "if ($n) { if (-not $known.ContainsKey($n)) { $q=$n; if ($n -eq 'LocalSystem') { $q='NT AUTHORITY\\SYSTEM' } elseif ($n.StartsWith('.\\')) { $q=[Environment]::MachineName+$n.Substring(1) }; " +
  "$x=$null; try { $x=(New-Object System.Security.Principal.NTAccount($q)).Translate([System.Security.Principal.SecurityIdentifier]).Value } catch { }; $known[$n]=$x }; $s=$known[$n] } " +
  "elseif ($type -band 0x80) { $pu=$true; if ($_.ProcessId) { try { $o=Get-CimInstance Win32_Process -Filter ('ProcessId='+$_.ProcessId) | Invoke-CimMethod -MethodName GetOwnerSid; if ($o.ReturnValue -eq 0) { $s=$o.Sid } } catch { } } }; " +
  "[pscustomobject]@{ name=[string]$_.Name; sid=$s; per_user=$pu } }); [pscustomobject]@{ services=$l } | ConvertTo-Json -Compress -Depth 3"

/** The real collectors (Windows). Each returns facts or null; tests inject their own. */
export const hostCollectors = Object.freeze({
  account(name = ACCOUNT) { const f = psJson(ACCOUNT_SCRIPT, { DH3_ACCOUNT: name }); return f === null ? null : { ...f, groups: list(f.groups) } },
  acl(paths) { return collectAcl(paths) },
  rootFacts(root, { recurse = true } = {}) { const f = psJson(ROOT_SCRIPT, { DH3_ROOT: root, DH3_RECURSE: recurse ? '1' : '0' }); return f === null ? null : { protected: f.protected, reparse_below: list(f.reparse_below), real_path_ok: noReparsePoint(root) } },
  chainOk(paths) { return paths.every((p) => noReparsePoint(p)) },
  running() { const f = psJson(RUNNING_SCRIPT, {}); return f === null || typeof f.profile_path !== 'string' ? null : f },
  /** {sid, name: 'MACHINE\\account', machine} of this process, or null (see whoProblem) */
  who() { return psJson(WHO_SCRIPT, {}) },
  members() {
    const f = psJson(MEMBERS_SCRIPT, { DH3_GROUPS: PRIVILEGED.map((k) => GROUP_SIDS[k]).join(',') }); if (!plain(f)) return null
    return Object.fromEntries(Object.entries(f).map(([k, v]) => [k, plain(v) ? { absent: v.absent === true, sids: list(v.sids), unresolved: v.unresolved } : v]))
  },
  rights() { const f = psJson(RIGHTS_SCRIPT, {}); if (!plain(f)) return null; return { elevated: f.elevated === true, rights: f.elevated === true ? parseRights(list(f.lines)) : null } },
  services() { const f = psJson(SERVICES_SCRIPT, {}); return plain(f) ? list(f.services) : null },
  programFiles() { const t = runPowerShell("[Environment]::GetFolderPath('ProgramFiles')", {}); return t },
  exists: (p) => existsSync(p),
})

/** Run the check over collectors. @returns {object} the report (never throws for a missing fact: a missing fact is a problem) */
export function checkAccount({ collect = hostCollectors, otherSids = [] } = {}) {
  const account = collect.account()
  if (account === null) return { ok: false, account: ACCOUNT, sid: null, root: null, problems: ['ACCOUNT.FACTS_UNREADABLE'], draft_accounts_record: null }
  let acl = null; let rootFacts = null; let ownerSid = null
  if (plain(account) && account.found === true && typeof account.profile_path === 'string' && DRIVE_PATH.test(account.profile_path)) {
    const root = path.win32.join(account.profile_path, ...ROOT_RELATIVE)
    if (collect.exists(root) && collect.exists(path.win32.join(root, 'controller'))) {
      const a = collect.acl([root, path.win32.join(root, 'controller')]); acl = a === null ? null : a.items; ownerSid = a === null ? null : a.user_sid
      rootFacts = collect.rootFacts(root, { recurse: true })
    }
  }
  if (ownerSid === null) { const a = collect.acl([process.env.SYSTEMROOT ?? 'C:\\Windows']); ownerSid = a === null ? null : a.user_sid } // the account running the check, for the distinctness rule
  const found = plain(account) && account.found === true
  return evaluateCheck({ account, acl, rootFacts: rootFacts ?? {}, members: found ? collect.members() : null, rights: found ? collect.rights() : null, ownerSid, otherSids }) // a root that is absent or unreadable is ROOT.ACL_UNREADABLE (a missing fact is a problem, never skipped)
}

/** Run the check of every role account over collectors. */
export function checkRoles({ collect = hostCollectors } = {}) {
  const accounts = Object.fromEntries(ROLE_NAMES.map((n) => [n, collect.account(n)])); const services = collect.services(); const a = collect.acl([process.env.SYSTEMROOT ?? 'C:\\Windows'])
  const problems = rolesProblems({ accounts, services, members: collect.members(), rights: collect.rights(), ownerSid: a === null ? null : a.user_sid })
  return { ok: problems.length === 0, accounts: ROLE_NAMES.length, services: list(services).length, problems, scope: 'one reading at one moment; who holds the password of an account and what its folders allow are not checked' }
}

export function main(argv, { log = console.log, collect = hostCollectors, platform = process.platform } = {}) {
  const cmd = argv[0]
  if (cmd === 'plan') {
    if (argv.length !== 3 || argv[1] !== '--code-sha' || !SHA40.test(argv[2])) { log('usage: accounts.mjs plan --code-sha <40 hex: the installed dh3-code copy>'); return 2 }
    for (const l of planLines({ codeSha: argv[2] })) log(l); return 0
  }
  if (cmd === 'worker-root-plan' && argv.length === 1) { for (const l of workerRootPlanLines()) log(l); return 0 }
  if (cmd === 'check-roles' && argv.length === 1) {
    if (platform !== 'win32') { log(JSON.stringify({ ok: false, problems: ['ACCOUNT.WINDOWS_ONLY'] })); return 2 }
    const r = checkRoles({ collect }); log(JSON.stringify(r, null, 2)); return r.ok ? 0 : 1
  }
  if (cmd !== 'check') { log('usage: accounts.mjs plan --code-sha <40 hex> | worker-root-plan | check [--other-sid <S-1-5-21-...>]... | check-roles'); return 2 }
  const other = []
  for (let i = 1; i < argv.length; i += 2) { if (argv[i] !== '--other-sid' || !LOCAL_SID.test(argv[i + 1] ?? '')) { log('usage: accounts.mjs check [--other-sid <S-1-5-21-...>]...'); return 2 } other.push(argv[i + 1]) }
  if (platform !== 'win32') { log(JSON.stringify({ ok: false, problems: ['ACCOUNT.WINDOWS_ONLY'] })); return 2 }
  const r = checkAccount({ collect, otherSids: other }); log(JSON.stringify(r, null, 2)); return r.ok ? 0 : 1
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = main(process.argv.slice(2))
