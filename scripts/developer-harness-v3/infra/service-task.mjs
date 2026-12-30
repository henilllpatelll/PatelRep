// Developer Harness V3 (G-WORKER-ACCOUNT stage 2, doc 78 §3.5; the reader: doc 88) — the SCHEDULED TASK that runs a service of the table SERVICES under its own account (the supervisor as `dh3-worker`, the reader as
// `dh3-reader`): an OWNER PLAN and a READ-ONLY CHECK. The account, the program and the modes come from the table only; an argument can choose a row, never change one.
// This tool registers nothing, starts nothing and never elevates.
//   plan    prints the registration for the owner's elevated window (Task Scheduler's own COM interface): principal = the service's account, logon type S4U (no stored password), least privilege, the PINNED node.exe started directly
//           (no shell, no script host, no node option: the runtime pin requires an empty option list), the arguments `"<installed main program>" "<config>"` (+ ` <mode>` for every mode but serve), NO trigger (the
//           owner starts it: Start-ScheduledTask), no execution time limit, a second instance ignored, no automatic restart (a refused or crashed service stays down until the owner looks), battery conditions off.
//           Windows registers an S4U task of ANOTHER account only with that account's password (measured 2026-12-27). So the block gives the account a random password, registers, and replaces it by a second random one in
//           every case: nobody ever sees either, and a copy that Windows might keep is useless. A task folder that does not exist is made with rights for SYSTEM and Administrators only.
//           Lines are short so a terminal does not wrap them; every value that reaches the script passes a strict character check first (nothing is quoted around a hostile value).
//   check   exports the registered task's XML (Export-ScheduledTask) and evaluates it STRICTLY with a pure evaluator: principal SID, logon type, run level, exactly one Exec action with the exact command and arguments,
//           no trigger, every setting. Anything unknown (an extra action, trigger, setting, working directory, restart policy) is a problem, never skipped. `--xml-file` evaluates a saved export instead (offline).
//           Windows leaves two values out of the export of a registered task when they are the default: RunLevel (least privilege) and Settings/Enabled (true). Only these two may be absent; written out they must be exact.
// MEASURED on this host 2026-12-27/28 with the tasks of dh3-reader: a standard account needs the right "Log on as a batch job" for an S4U task, the exported UserId is the SID, and an export looks like the one in the tests.
// Not checked here: that right, and who may start or end the task (doc 88 §6).
//
//   node scripts/developer-harness-v3/infra/service-task.mjs plan  --service worker|reader --code-sha <40 hex> --config <absolute path> [--mode <a mode of the service>] [--program-files <dir>]
//   node scripts/developer-harness-v3/infra/service-task.mjs check --service ... --code-sha ... --config ... [--mode ...] [--program-files ...] [--xml-file <path> --account-sid <S-1-5-21-...>]
import { readFileSync, statSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { DRIVE_PATH } from '../authority/trust-root.mjs'
import { CONFIG_NAME } from '../transports/service-common.mjs'
import { ADMIN_ADVICE, MODULE_LINES, guardLines, runPowerShell } from './accounts.mjs'

export const TASK_PATH = '\\PatelRep\\'
export const NODE_RELATIVE = 'node-v24.24.0-win-x64\\node.exe'
const row = (account, task, main, modes) => Object.freeze({ account, task, main: `scripts\\developer-harness-v3\\transports\\${main}`, modes: Object.freeze(modes) })
/** The services with a task: every mode of the program has one. `task` = the task of `serve`; the task of another mode is `<task>-<mode>`. Every mode has the same logon, so the environment `measure` reports is the one `serve` gets. */
export const SERVICES = Object.freeze({
  worker: row('dh3-worker', 'dh3-worker-supervisor', 'supervisor\\supervisor-main.mjs', ['serve', 'measure', 'init-custody', 'init-fences']),
  reader: row('dh3-reader', 'dh3-reader-service', 'reader\\reader-main.mjs', ['serve', 'measure', 'init', 'evidence']),
})
/** the last argument of the program: nothing for `serve` */
const modeArgument = (mode) => (mode === 'serve' ? '' : ` ${mode}`)
export const TASK_NS = 'http://schemas.microsoft.com/windows/2004/02/mit/task'
export const MAX_XML_BYTES = 64 * 1024
const LOCAL_SID = /^S-1-5-21-\d{1,10}-\d{1,10}-\d{1,10}-\d{1,10}$/
const SAFE_PATH = /^[A-Za-z]:\\[A-Za-z0-9 ._\\()-]{1,230}$/ // no quote, `$`, `%`, `;`, `&`, backtick, `<`, `>` or other shell syntax can reach the printed script or the compared text
const fail = (code) => Object.assign(new Error(code), { code })

/** Validate the inputs of plan and check. The service is always named: a forgotten one must not plan the task of another service. @returns {{service:string, sid:string|null, codeSha:string, config:string, mode:string, programFiles:string}} (throws a fixed code) */
export function taskInputs({ service, accountSid, codeSha, config, mode = 'serve', programFiles }) {
  if (typeof service !== 'string' || !Object.hasOwn(SERVICES, service)) throw fail('TASK.SERVICE_INVALID')
  if (accountSid !== undefined && (typeof accountSid !== 'string' || !LOCAL_SID.test(accountSid))) throw fail('TASK.ACCOUNT_SID_INVALID')
  if (typeof codeSha !== 'string' || !/^[0-9a-f]{40}$/.test(codeSha)) throw fail('TASK.CODE_SHA_INVALID')
  if (!SERVICES[service].modes.includes(mode)) throw fail('TASK.MODE_INVALID')
  const okPath = (p) => typeof p === 'string' && DRIVE_PATH.test(p) && SAFE_PATH.test(p) && !p.endsWith('\\') && !p.split('\\').some((s) => s === '.' || s === '..' || /[. ]$/.test(s))
  if (!okPath(programFiles)) throw fail('TASK.PROGRAM_FILES_INVALID')
  if (!okPath(config) || path.win32.dirname(config).toLowerCase() !== `${programFiles}\\PatelRep\\dh3-service`.toLowerCase() || !CONFIG_NAME.test(path.win32.basename(config))) throw fail('TASK.CONFIG_PATH_INVALID') // the service reads only <Program Files>\\PatelRep\\dh3-service\\<name>.json
  return { service, sid: accountSid ?? null, codeSha, config, mode, programFiles }
}

/** The exact action the task must have. */
export function expectedTask(input) {
  const i = taskInputs(input); const s = SERVICES[i.service]; const base = `${i.programFiles}\\PatelRep`
  const main = `${base}\\dh3-code\\${i.codeSha}\\${s.main}`; const name = i.mode === 'serve' ? s.task : `${s.task}-${i.mode}`
  return Object.freeze({ name, uri: `${TASK_PATH}${name}`, account: s.account, main: s.main, sid: i.sid, command: `${base}\\${NODE_RELATIVE}`, args: `"${main}" "${i.config}"${modeArgument(i.mode)}`,
    base, codeSha: i.codeSha, config: i.config, mode: i.mode })
}

/** The rights of a task folder the plan makes: SYSTEM and Administrators, inherited by the tasks in it (the folder of this host has them since 2026-12-27). */
export const FOLDER_SDDL = 'D:P(A;OICI;FA;;;BA)(A;OICI;FA;;;SY)'
/** the same rights in the words in which Windows gives them back (read from the folder of this host, 2026-12-27) */
const FOLDER_SDDL_READ = FOLDER_SDDL.replace('D:P(', 'D:PAI(')
/** The owner's PowerShell as short lines (<= 78 characters). Nothing here is executed by this tool. */
export function planLines(input) {
  const e = expectedTask(input)
  return [
    `# ${e.name}: owner steps (ELEVATED PowerShell).`,
    '# Paste ALL of it: one block, parsed whole, run once; a failure stops it.',
    ...ADMIN_ADVICE,
    '# On demand only: no trigger. Start it with Start-ScheduledTask.',
    '# The account needs the right "Log on as a batch job" to start.',
    `# The password of ${e.account} is replaced twice by a random one`,
    '# that nobody sees: Windows asks for it to register the task. If you',
    '# open windows of this account, set your own password again after.',
    '& {',
    ...MODULE_LINES,
    "  $ErrorActionPreference = 'Stop'",
    '  Set-StrictMode -Version 2',
    '  $wi = [Security.Principal.WindowsIdentity]::GetCurrent()',
    '  $wp = New-Object Security.Principal.WindowsPrincipal($wi)',
    '  $ra = [Security.Principal.WindowsBuiltInRole]::Administrator',
    "  if (-not $wp.IsInRole($ra)) { throw 'not elevated' }",
    `  $u = Get-LocalUser -Name '${e.account}'`,
    '  $sid = $u.SID.Value',
    `  if ($u.Name -ne '${e.account}') { throw 'not ${e.account}' }`,
    ...guardLines(),
    `  $code = "$pb\\dh3-code\\${e.codeSha}"`,
    `  $main = "$code\\${e.main.split('\\').slice(0, 3).join('\\')}"`,
    `  $main = "$main\\${e.main.split('\\').slice(3).join('\\')}"`,
    `  $cfg = "$pb\\dh3-service\\${e.config.split('\\').at(-1)}"`, // derived at run time from the two Program Files sources
    "  foreach ($x in $node, $main, $cfg) {",
    "    $ok = Test-Path -LiteralPath $x -PathType Leaf",
    '    if (-not $ok) { throw "missing: $x" }',
    '  }',
    `  $tn = '${e.name}'`,
    `  $tp = '${TASK_PATH}'`,
    '  $g = @{ TaskName = $tn; TaskPath = $tp; ErrorAction = "SilentlyContinue" }',
    '  $old = Get-ScheduledTask @g',
    "  if ($old) { throw 'the task already exists' }",
    `  $arg = '"{0}" "{1}"${modeArgument(e.mode)}' -f $main, $cfg`,
    '  $id = "$env:COMPUTERNAME\\$($u.Name)"',
    '  $s = New-Object -ComObject Schedule.Service',
    '  $s.Connect()',
    '  $d = $s.NewTask(0)',
    "  $d.Principal.Id = 'Author'",
    '  $d.Principal.UserId = $id',
    '  # 2 = S4U (no stored password), 0 = least privilege',
    '  $d.Principal.LogonType = 2',
    '  $d.Principal.RunLevel = 0',
    '  $d.Settings.Enabled = $true',
    '  # 2 = a second start is ignored, PT0S = no time limit',
    '  $d.Settings.MultipleInstances = 2',
    "  $d.Settings.ExecutionTimeLimit = 'PT0S'",
    '  $d.Settings.DisallowStartIfOnBatteries = $false',
    '  $d.Settings.StopIfGoingOnBatteries = $false',
    '  $ac = $d.Actions.Create(0)',
    '  $ac.Path = $node',
    '  $ac.Arguments = $arg',
    "  $d.Actions.Context = 'Author'",
    '  $f = $null',
    "  try { $f = $s.GetFolder($tp.TrimEnd('\\')) } catch { }",
    '  if ($null -eq $f) {',
    `    $sd = '${FOLDER_SDDL}'`,
    "    $f = $s.GetFolder('\\').CreateFolder($tp.Trim('\\'), $sd)",
    '  }',
    '  # Every user may make a folder here, and its owner may change',
    '  # its rights at any time. 5 = owner and rights.',
    '  $sd = $f.GetSecurityDescriptor(5)',
    '  $ok = @(',
    `    'O:BA${FOLDER_SDDL}',`,
    `    'O:BA${FOLDER_SDDL_READ}')`,
    '  if ($ok -cnotcontains $sd) { throw "folder of others: $sd" }',
    '  $new = {',
    '    $b = New-Object byte[] 36',
    '    $r = [Security.Cryptography.RandomNumberGenerator]::Create()',
    '    try { $r.GetBytes($b) } finally { $r.Dispose() }',
    '    $z = New-Object Security.SecureString',
    "    $c = [Convert]::ToBase64String($b) + 'aZ7!'",
    '    foreach ($x in $c.ToCharArray()) { $z.AppendChar($x) }',
    '    $z',
    '  }',
    '  try {',
    '    $pw = & $new',
    '    Set-LocalUser -Name $u.Name -Password $pw',
    "    $c = New-Object Net.NetworkCredential('', $pw)",
    '    # 2 = only a new task, never replaces one; 2 = S4U',
    '    $f.RegisterTaskDefinition($tn, $d, 2, $id,',
    '      $c.Password, 2) | Out-Null',
    "    'the task is registered'",
    '  } finally {',
    '    # In every case: a last password that nobody has.',
    '    $pw = $null; $c = $null',
    '    Set-LocalUser -Name $u.Name -Password (& $new)',
    '  }',
    "  'done; now run the read-only check (same arguments, no SID)'",
    '}',
  ]
}

// ---- strict XML (the Task Scheduler export subset): no DOCTYPE, comment, CDATA, processing instruction, numeric entity, single-quoted or unquoted attribute, mixed content or namespace prefix
const NAME = /^[A-Za-z][A-Za-z0-9]{0,40}$/
const ENT = { '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&apos;': "'" }
const decode = (s) => { if (/&(?!(amp|lt|gt|quot|apos);)/.test(s)) throw fail('TASK.XML_ENTITY'); return s.replace(/&(amp|lt|gt|quot|apos);/g, (m) => ENT[m]) }
/** @returns {{name:string, attrs:object, children:object[], text:string}} (throws TASK.XML_* codes) */
export function parseTaskXml(text) {
  if (typeof text !== 'string' || Buffer.byteLength(text) > MAX_XML_BYTES) throw fail('TASK.XML_TOO_LARGE')
  let s = text.replace(/^\uFEFF/, '')
  const decl = /^<\?xml version="1\.0"(?: encoding="[A-Za-z0-9-]{1,20}")?\s*\?>\s*/.exec(s); if (decl) s = s.slice(decl[0].length)
  if (/<[!?]/.test(s)) throw fail('TASK.XML_FORBIDDEN_CONSTRUCT')
  const re = /<(\/?)([A-Za-z][A-Za-z0-9]*)((?:\s+[A-Za-z][A-Za-z0-9:]*="[^"<>]*")*)\s*(\/?)>|([^<]+)/gy
  const stack = []; let root = null; let nodes = 0; let pos = 0; let m
  while (pos < s.length) {
    re.lastIndex = pos; m = re.exec(s); if (!m) throw fail('TASK.XML_SYNTAX')
    pos = re.lastIndex
    if (m[5] !== undefined) { // text
      const top = stack.at(-1); if (!top) { if (m[5].trim()) throw fail('TASK.XML_SYNTAX'); continue }
      if (m[5].trim() === '') continue
      if (top.children.length) throw fail('TASK.XML_MIXED_CONTENT'); top.text += decode(m[5]); continue
    }
    const [, close, name, attrText, selfClose] = m
    if (close) { const top = stack.pop(); if (!top || top.name !== name || selfClose || attrText) throw fail('TASK.XML_SYNTAX'); continue }
    if (!NAME.test(name) || ++nodes > 500 || stack.length >= 8) throw fail('TASK.XML_SYNTAX')
    const attrs = {}; for (const a of attrText.matchAll(/\s+([A-Za-z][A-Za-z0-9:]*)="([^"]*)"/g)) { if (Object.hasOwn(attrs, a[1])) throw fail('TASK.XML_DUPLICATE_ATTRIBUTE'); attrs[a[1]] = decode(a[2]) }
    const node = { name, attrs, children: [], text: '' }
    const parent = stack.at(-1)
    if (parent) { if (parent.text.trim()) throw fail('TASK.XML_MIXED_CONTENT'); parent.children.push(node) } else { if (root) throw fail('TASK.XML_TRAILING'); root = node }
    if (!selfClose) stack.push(node)
  }
  if (stack.length || !root) throw fail('TASK.XML_SYNTAX')
  return root
}

const leaf = (n) => n.children.length === 0
const SETTINGS_REQUIRED = Object.freeze({ MultipleInstancesPolicy: 'IgnoreNew', DisallowStartIfOnBatteries: 'false', StopIfGoingOnBatteries: 'false', ExecutionTimeLimit: 'PT0S' }) // must be written out: for the last three Windows' own default is another value, the first one is asked for in so many words
const SETTINGS_OPTIONAL = Object.freeze({ Enabled: 'true', AllowHardTerminate: 'true', StartWhenAvailable: 'false', RunOnlyIfNetworkAvailable: 'false', AllowStartOnDemand: 'true', Hidden: 'false', RunOnlyIfIdle: 'false', WakeToRun: 'false', Priority: '7',
  DisallowStartOnRemoteAppSession: 'false' })
const SETTINGS_IGNORED = Object.freeze(['IdleSettings', 'UseUnifiedSchedulingEngine']) // values do not change what runs: no idle condition is set (RunOnlyIfIdle must be false above)
const REGISTRATION_LEAVES = Object.freeze(['Author', 'Date', 'URI', 'Description', 'Source', 'Version', 'Documentation'])

/** Pure: the problems of an exported task XML against the expected task. @returns {string[]} fixed codes (empty = the task is exactly the planned one) */
export function taskProblems(xmlText, expected) {
  let root; try { root = parseTaskXml(xmlText) } catch (e) { return [String(e?.code ?? 'TASK.XML_SYNTAX')] }
  const p = []
  if (root.name !== 'Task' || root.attrs.xmlns !== TASK_NS || !/^1\.\d$/.test(root.attrs.version ?? '') || Object.keys(root.attrs).some((k) => k !== 'xmlns' && k !== 'version')) return ['TASK.NOT_A_TASK']
  const top = new Map(); for (const c of root.children) { if (top.has(c.name)) return [`TASK.DUPLICATE_ELEMENT:${c.name}`]; top.set(c.name, c) }
  for (const k of top.keys()) if (!['RegistrationInfo', 'Triggers', 'Principals', 'Settings', 'Actions'].includes(k)) p.push(`TASK.UNEXPECTED_ELEMENT:${k}`)
  for (const k of ['Principals', 'Settings', 'Actions']) if (!top.has(k)) p.push(`TASK.MISSING:${k}`)
  const reg = top.get('RegistrationInfo')
  if (reg) for (const c of reg.children) { if (!REGISTRATION_LEAVES.includes(c.name) || !leaf(c)) p.push(`TASK.REGISTRATION_UNEXPECTED:${c.name}`); else if (c.name === 'URI' && c.text !== expected.uri) p.push('TASK.URI_MISMATCH') }
  const attrOk = (n, allowed) => { for (const k of Object.keys(n.attrs)) if (!allowed.includes(k)) p.push(`TASK.UNEXPECTED_ATTRIBUTE:${n.name}`); for (const c of n.children) attrOk(c, c.name === 'Principal' ? ['id'] : c.name === 'Actions' ? ['Context'] : []) }
  for (const c of root.children) attrOk(c, c.name === 'Actions' ? ['Context'] : [])
  const trig = top.get('Triggers'); if (trig && trig.children.length) p.push('TASK.HAS_TRIGGER')
  const pr = top.get('Principals')
  if (pr) {
    if (pr.children.length !== 1 || pr.children[0].name !== 'Principal' || Object.keys(pr.children[0].attrs).some((k) => k !== 'id')) p.push('TASK.PRINCIPAL_NOT_EXACTLY_ONE')
    else {
      const kids = new Map(); for (const c of pr.children[0].children) { if (kids.has(c.name) || !leaf(c)) p.push(`TASK.PRINCIPAL_UNEXPECTED:${c.name}`); kids.set(c.name, c) }
      for (const k of kids.keys()) if (!['UserId', 'LogonType', 'RunLevel'].includes(k)) p.push(`TASK.PRINCIPAL_UNEXPECTED:${k}`)
      if (kids.get('UserId')?.text.toLowerCase() !== expected.sid.toLowerCase()) p.push('TASK.PRINCIPAL_SID_MISMATCH')
      if (kids.get('LogonType')?.text !== 'S4U') p.push('TASK.LOGON_TYPE_NOT_S4U')
      if (kids.has('RunLevel') && kids.get('RunLevel').text !== 'LeastPrivilege') p.push('TASK.RUN_LEVEL_NOT_LEAST_PRIVILEGE')
    }
  }
  const st = top.get('Settings')
  if (st) {
    const seen = new Set()
    for (const c of st.children) {
      if (seen.has(c.name)) { p.push(`TASK.SETTING_DUPLICATE:${c.name}`); continue } seen.add(c.name)
      if (SETTINGS_IGNORED.includes(c.name)) continue
      const want = Object.hasOwn(SETTINGS_REQUIRED, c.name) ? SETTINGS_REQUIRED[c.name] : Object.hasOwn(SETTINGS_OPTIONAL, c.name) ? SETTINGS_OPTIONAL[c.name] : null
      if (want === null) p.push(c.name === 'RestartOnFailure' ? 'TASK.RESTART_ON_FAILURE' : `TASK.SETTING_UNEXPECTED:${c.name}`)
      else if (!leaf(c) || c.text !== want) p.push(`TASK.SETTING_VALUE:${c.name}`)
    }
    for (const k of Object.keys(SETTINGS_REQUIRED)) if (!seen.has(k)) p.push(`TASK.SETTING_MISSING:${k}`)
  }
  const ac = top.get('Actions')
  if (ac) {
    if (Object.keys(ac.attrs).some((k) => k !== 'Context') || (ac.attrs.Context !== undefined && ac.attrs.Context !== 'Author')) p.push('TASK.ACTIONS_CONTEXT')
    if (ac.children.length !== 1 || ac.children[0].name !== 'Exec') p.push('TASK.ACTION_NOT_EXACTLY_ONE_EXEC')
    else {
      const kids = new Map(); for (const c of ac.children[0].children) { if (kids.has(c.name) || !leaf(c)) p.push(`TASK.EXEC_UNEXPECTED:${c.name}`); kids.set(c.name, c) }
      for (const k of kids.keys()) if (!['Command', 'Arguments'].includes(k)) p.push(k === 'WorkingDirectory' ? 'TASK.WORKING_DIRECTORY' : `TASK.EXEC_UNEXPECTED:${k}`)
      if (kids.get('Command')?.text !== expected.command) p.push('TASK.COMMAND_MISMATCH')
      if (kids.get('Arguments')?.text !== expected.args) p.push('TASK.ARGUMENTS_MISMATCH')
    }
  }
  return [...new Set(p)]
}

/** L1: the SID of the service's local account (a name of the table SERVICES), resolved on the host (never taken from an argument); null when it cannot be. */
export function hostAccountSid(account) { const t = runPowerShell("$ErrorActionPreference='Stop'; (Get-LocalUser -Name $env:DH3_ACCOUNT).SID.Value", { DH3_ACCOUNT: account }); return t !== null && LOCAL_SID.test(t) ? t : null }

/** The registered task's XML from the host (Export-ScheduledTask), as text; null when it cannot be read. The names travel in the environment. */
export function hostTaskXml(name) {
  const t = runPowerShell("$ErrorActionPreference='Stop'; $x=Export-ScheduledTask -TaskName $env:DH3_TASK -TaskPath $env:DH3_TASK_PATH | Out-String; [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($x))", { DH3_TASK: name, DH3_TASK_PATH: TASK_PATH })
  if (t === null || !/^[A-Za-z0-9+/=]*$/.test(t) || t.length > MAX_XML_BYTES * 2) return null
  return Buffer.from(t, 'base64').toString('utf8')
}

/** A saved export (UTF-16 with a BOM from Windows PowerShell, or UTF-8), bounded. */
export function readXmlFile(file) {
  const st = statSync(file); if (!st.isFile() || st.size > MAX_XML_BYTES * 2) throw fail('TASK.XML_TOO_LARGE')
  const b = readFileSync(file)
  if (b[0] === 0xff && b[1] === 0xfe) return b.subarray(2).toString('utf16le')
  if (b[0] === 0xfe && b[1] === 0xff) throw fail('TASK.XML_ENCODING')
  return b.toString('utf8')
}

const OPTS = Object.freeze({ '--service': 'service', '--account-sid': 'accountSid', '--code-sha': 'codeSha', '--config': 'config', '--mode': 'mode', '--program-files': 'programFiles', '--xml-file': 'xmlFile' })
export function main(argv, { log = console.log, env = process.env, getXml = hostTaskXml, getSid = hostAccountSid, platform = process.platform } = {}) {
  const cmd = argv[0]; const usage = () => { log('usage: service-task.mjs plan|check --service worker|reader --code-sha <40 hex> --config <abs path> [--mode <mode>] [--program-files <dir>] [--xml-file <path> --account-sid <sid>]'); return 2 }
  if (cmd !== 'plan' && cmd !== 'check') return usage()
  const o = {}
  for (let i = 1; i < argv.length; i += 2) { const k = Object.hasOwn(OPTS, argv[i]) ? OPTS[argv[i]] : null; if (k === null || typeof argv[i + 1] !== 'string' || Object.hasOwn(o, k) || (k === 'xmlFile' && cmd !== 'check')) return usage(); o[k] = argv[i + 1] }
  if ((o.xmlFile === undefined) !== (o.accountSid === undefined)) return usage() // L1: an argument gives the SID only for a saved export; a live check resolves it on the host
  o.programFiles ??= env.ProgramFiles ?? 'C:\\Program Files'
  let e
  try {
    e = expectedTask(o) // the row of the table first: it names the account whose SID is resolved
    if (cmd === 'check' && o.xmlFile === undefined) { if (platform !== 'win32') { log(JSON.stringify({ ok: false, code: 'TASK.WINDOWS_ONLY' })); return 2 } const sid = getSid(e.account); if (sid === null) { log(JSON.stringify({ ok: false, account: e.account, problems: ['TASK.ACCOUNT_NOT_RESOLVED'] })); return 1 } e = expectedTask({ ...o, accountSid: sid }) }
  } catch (x) { log(JSON.stringify({ ok: false, code: String(x?.code ?? 'TASK.INPUT_INVALID') })); return 2 }
  if (cmd === 'plan') { for (const l of planLines(o)) log(l); return 0 }
  let xml; try { if (o.xmlFile !== undefined) xml = readXmlFile(o.xmlFile); else if (platform !== 'win32') { log(JSON.stringify({ ok: false, code: 'TASK.WINDOWS_ONLY' })); return 2 } else xml = getXml(e.name) } catch (x) { log(JSON.stringify({ ok: false, code: String(x?.code ?? 'TASK.XML_UNREADABLE') })); return 2 }
  if (xml === null) { log(JSON.stringify({ ok: false, task: e.uri, account: e.account, problems: ['TASK.NOT_READABLE'] })); return 1 }
  const problems = taskProblems(xml, e); log(JSON.stringify({ ok: problems.length === 0, task: e.uri, account: e.account, problems }, null, 2)); return problems.length === 0 ? 0 : 1
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = main(process.argv.slice(2))
