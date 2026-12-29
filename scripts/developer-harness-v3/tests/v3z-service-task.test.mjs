// V3 G-WORKER-ACCOUNT stage 2 — infra/service-task.mjs: the scheduled task PLAN of dh3-worker and dh3-reader (printed, never executed) and the strict evaluation of an exported task XML. Synthetic exports only: nothing here
// registers, reads or starts a task.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { guardLines } from '../infra/accounts.mjs'
import { ROLE_ACCOUNTS } from '../orchestrator/live/custody.mjs'
import { READER_MODES } from '../transports/reader/reader-entry.mjs'
import { SERVICE_MODES } from '../transports/service-entry.mjs'
import { FOLDER_SDDL, NODE_RELATIVE, SERVICES, TASK_NS, TASK_PATH, expectedTask, main, parseTaskXml, planLines, readXmlFile, taskInputs, taskProblems } from '../infra/service-task.mjs'

const SID = 'S-1-5-21-1000-2000-3000-1502'; const SHA = '5beb779150825549851085ce89362ff0fbae2743'
const IN = { service: 'worker', accountSid: SID, codeSha: SHA, config: 'C:\\Program Files\\PatelRep\\dh3-service\\w1.json', mode: 'serve', programFiles: 'C:\\Program Files' }
const E = expectedTask(IN)
const esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
const SETTINGS = { MultipleInstancesPolicy: 'IgnoreNew', DisallowStartIfOnBatteries: 'false', StopIfGoingOnBatteries: 'false', AllowHardTerminate: 'true', StartWhenAvailable: 'false', RunOnlyIfNetworkAvailable: 'false',
  AllowStartOnDemand: 'true', Enabled: 'true', Hidden: 'false', RunOnlyIfIdle: 'false', WakeToRun: 'false', ExecutionTimeLimit: 'PT0S', Priority: '7' }
/** the shape Export-ScheduledTask writes for the planned task; `over` replaces whole sections */
function xml(over = {}) {
  const settings = over.settings ?? SETTINGS
  const s = Object.entries(settings).map(([k, v]) => `<${k}>${v}</${k}>`).join('')
  return over.all ?? `<?xml version="1.0" encoding="UTF-16"?>\r\n<Task version="1.4" xmlns="${TASK_NS}">\r\n  <RegistrationInfo><URI>${over.uri ?? E.uri}</URI></RegistrationInfo>\r\n  ${over.triggers ?? '<Triggers />'}\r\n`
    + `  ${over.principals ?? `<Principals><Principal id="Author"><UserId>${SID}</UserId><LogonType>S4U</LogonType><RunLevel>LeastPrivilege</RunLevel></Principal></Principals>`}\r\n`
    + `  <Settings>${s}<IdleSettings><StopOnIdleEnd>true</StopOnIdleEnd><RestartOnIdle>false</RestartOnIdle></IdleSettings>${over.settingsExtra ?? ''}</Settings>\r\n`
    + `  ${over.actions ?? `<Actions Context="Author"><Exec><Command>${esc(E.command)}</Command><Arguments>${esc(E.args)}</Arguments></Exec></Actions>`}\r\n</Task>`
}
const probs = (x, e = E) => taskProblems(x, e)

test('task plan: one new S4U task for dh3-worker by SID, least privilege, the pinned node.exe directly, no trigger, no restart, short lines', () => {
  const lines = planLines(IN); const text = lines.join('\n')
  assert.ok(lines.every((l) => l.length <= 78), lines.find((l) => l.length > 78))
  assert.ok(/\$u = Get-LocalUser -Name 'dh3-worker'/.test(text) && /\$sid = \$u\.SID\.Value/.test(text) && !text.includes(SID), 'the SID is resolved on the owner\'s host, never typed')
  assert.ok(/\$d\.Principal\.LogonType = 2\n/.test(text) && /\$d\.Principal\.RunLevel = 0\n/.test(text), '2 = S4U (no stored password), 0 = least privilege')
  assert.ok(text.includes('$ac.Path = $node') && text.includes('$ac.Arguments = $arg') && (text.match(/Actions\.Create\(/g) ?? []).length === 1 && text.includes(`$node = "$pb\\${NODE_RELATIVE}"`), 'the pinned node.exe is the executable')
  assert.ok(!/\bpowershell\.exe|cmd\.exe|cscript|wscript|-Argument[^\n]*\s-e\b/i.test(lines.filter((l) => !l.startsWith('#')).join('\n')), 'no shell is involved: only the comments mention PowerShell')
  assert.ok(text.includes(`$code = "$pb\\dh3-code\\${SHA}"`) && text.includes('$main = "$main\\supervisor\\supervisor-main.mjs"') && text.includes('$arg = \'"{0}" "{1}"\' -f $main, $cfg'))
  for (const s of ["ExecutionTimeLimit = 'PT0S'", 'MultipleInstances = 2', 'DisallowStartIfOnBatteries = $false', 'StopIfGoingOnBatteries = $false', 'Enabled = $true']) assert.ok(text.includes(`$d.Settings.${s}\n`), s)
  assert.ok(!/Trigger(?!\.)|RestartCount|RestartInterval|Highest|RunLevel = 1|-Credential|AsPlainText|Read-Host/i.test(lines.filter((l) => !l.startsWith('#')).join('\n')), 'no trigger, no restart policy, no typed secret, no elevation')
  assert.ok(text.includes(`$tp = '${TASK_PATH}'`) && text.includes(`$tn = '${E.name}'`))
  assert.ok(!/Start-ScheduledTask\s+-|\.Run\(|\.RunEx\(/.test(text), 'the plan registers only; the owner starts it')
  const m = planLines({ ...IN, mode: 'measure' }).join('\n'); assert.ok(m.includes('{1}" measure\'') && m.includes("$tn = 'dh3-worker-supervisor-measure'"), 'the measure task runs the same entry in measure mode')
  assert.equal(expectedTask({ ...IN, mode: 'measure' }).args, `${E.args} measure`)
})

test('task plan inputs: every value that reaches the printed script passes a strict check first', () => {
  const bad = (over, code) => assert.throws(() => taskInputs({ ...IN, ...over }), (e) => e.code === code, JSON.stringify(over))
  bad({ accountSid: 'dh3-worker' }, 'TASK.ACCOUNT_SID_INVALID'); bad({ accountSid: 'S-1-5-32-544' }, 'TASK.ACCOUNT_SID_INVALID')
  bad({ codeSha: 'main' }, 'TASK.CODE_SHA_INVALID'); bad({ codeSha: SHA.toUpperCase() }, 'TASK.CODE_SHA_INVALID'); bad({ codeSha: `${SHA}0` }, 'TASK.CODE_SHA_INVALID')
  bad({ mode: 'serve; calc' }, 'TASK.MODE_INVALID'); bad({ mode: 'toString' }, 'TASK.MODE_INVALID')
  for (const c of ['relative\\w1.json', 'C:\\x\\..\\w1.json', "C:\\x\\a'b.json", 'C:\\x\\a"b.json', 'C:\\x\\$env.json', 'C:\\x\\a%b.json', 'C:\\x\\a`b.json', 'C:\\x\\a;b.json', 'C:\\x\\a&b.json', '\\\\server\\share\\w1.json', 'C:\\x\\dir\\', 'C:\\x\\a.\\b.json', 'C:/x/w1.json', `C:\\${'a'.repeat(300)}`]) bad({ config: c }, 'TASK.CONFIG_PATH_INVALID')
  for (const ch of ["'", '"', '$', '%', '`', ';', '&', '<', '>', '|']) bad({ config: `C:\\Program Files\\PatelRep\\dh3-service\\a${ch}b.json` }, 'TASK.CONFIG_PATH_INVALID') // inside the service directory: only the character rule can refuse it
  bad({ programFiles: 'C:\\Program Files\\' }, 'TASK.PROGRAM_FILES_INVALID'); for (const ch of ["'", '"', '$', '%', '`', ';', '&', '<', '>', '|']) bad({ programFiles: `C:\\P${ch}F` }, 'TASK.PROGRAM_FILES_INVALID')
  for (const n of ['W1.json', 'w 1.json', '(w1).json', 'w1.txt', '.json', `${'a'.repeat(65)}.json`]) bad({ config: `C:\\Program Files\\PatelRep\\dh3-service\\${n}` }, 'TASK.CONFIG_PATH_INVALID') // names the service itself refuses (service-common.mjs CONFIG_NAME)
})

test('task check: the planned task is accepted exactly', () => {
  assert.deepEqual(probs(xml()), []); assert.deepEqual(probs(xml({ uri: undefined, all: undefined })), [])
  assert.deepEqual(probs(xml().replace('<Triggers />', '').replace('<RegistrationInfo>', '<RegistrationInfo><Author>owner</Author><Date>2026-12-21T10:00:00</Date>')), [], 'no Triggers element at all, other registration facts')
  assert.deepEqual(probs(xml().replace('<Principals>', '<Principals>\n    ').replace(/\r\n/g, '\n')), [], 'LF line ends')
  const m = expectedTask({ ...IN, mode: 'measure' }); assert.deepEqual(probs(xml({ uri: m.uri, actions: `<Actions Context="Author"><Exec><Command>${esc(m.command)}</Command><Arguments>${esc(m.args)}</Arguments></Exec></Actions>` }), m), [])
})

test('task check: every deviation has its own fixed code (principal, logon type, run level, action, settings, triggers, restart)', () => {
  const principals = (u, l, r, extra = '') => `<Principals><Principal id="Author"><UserId>${u}</UserId><LogonType>${l}</LogonType><RunLevel>${r}</RunLevel>${extra}</Principal></Principals>`
  assert.deepEqual(probs(xml({ principals: principals('S-1-5-21-1000-2000-3000-1503', 'S4U', 'LeastPrivilege') })), ['TASK.PRINCIPAL_SID_MISMATCH'])
  assert.deepEqual(probs(xml({ principals: principals('PC\\dh3-worker', 'S4U', 'LeastPrivilege') })), ['TASK.PRINCIPAL_SID_MISMATCH'], 'a name form is not the SID: the owner would see it')
  assert.deepEqual(probs(xml({ principals: principals(SID, 'Password', 'LeastPrivilege') })), ['TASK.LOGON_TYPE_NOT_S4U']); assert.deepEqual(probs(xml({ principals: principals(SID, 'InteractiveToken', 'LeastPrivilege') })), ['TASK.LOGON_TYPE_NOT_S4U'])
  assert.deepEqual(probs(xml({ principals: principals(SID, 'S4U', 'HighestAvailable') })), ['TASK.RUN_LEVEL_NOT_LEAST_PRIVILEGE'])
  assert.deepEqual(probs(xml({ principals: principals(SID, 'S4U', 'LeastPrivilege', '<GroupId>S-1-5-32-544</GroupId>') })), ['TASK.PRINCIPAL_UNEXPECTED:GroupId'])
  assert.deepEqual(probs(xml({ principals: `<Principals><Principal id="Author"><UserId>${SID}</UserId><LogonType>S4U</LogonType></Principal></Principals>` })), [], 'Windows leaves the default run level out of an export')
  for (const r of ['<RunLevel />', '<RunLevel></RunLevel>', '<RunLevel>leastprivilege</RunLevel>']) assert.deepEqual(probs(xml({ principals: `<Principals><Principal id="Author"><UserId>${SID}</UserId><LogonType>S4U</LogonType>${r}</Principal></Principals>` })), ['TASK.RUN_LEVEL_NOT_LEAST_PRIVILEGE'], `written out it must be exact: ${r}`)
  const two = `<Principals><Principal id="A"><UserId>${SID}</UserId><LogonType>S4U</LogonType><RunLevel>LeastPrivilege</RunLevel></Principal><Principal id="B"><UserId>S-1-5-18</UserId><LogonType>S4U</LogonType><RunLevel>LeastPrivilege</RunLevel></Principal></Principals>`
  assert.deepEqual(probs(xml({ principals: two })), ['TASK.PRINCIPAL_NOT_EXACTLY_ONE'])
  const act = (c, a, extra = '') => `<Actions Context="Author"><Exec><Command>${esc(c)}</Command><Arguments>${esc(a)}</Arguments>${extra}</Exec></Actions>`
  assert.deepEqual(probs(xml({ actions: act('C:\\Windows\\System32\\cmd.exe', E.args) })), ['TASK.COMMAND_MISMATCH'])
  assert.deepEqual(probs(xml({ actions: act(E.command, `${E.args} --inspect`) })), ['TASK.ARGUMENTS_MISMATCH'], 'an extra node option or argument')
  assert.deepEqual(probs(xml({ actions: act(E.command, E.args.replace(SHA, 'f'.repeat(40))) })), ['TASK.ARGUMENTS_MISMATCH'], 'another installed copy')
  assert.deepEqual(probs(xml({ actions: act(E.command.toLowerCase(), E.args) })), ['TASK.COMMAND_MISMATCH'], 'exact, case included')
  assert.deepEqual(probs(xml({ actions: act(E.command, E.args, '<WorkingDirectory>C:\\x</WorkingDirectory>') })), ['TASK.WORKING_DIRECTORY'])
  assert.deepEqual(probs(xml({ actions: `${act(E.command, E.args).replace('</Actions>', '')}<Exec><Command>calc.exe</Command></Exec></Actions>` })), ['TASK.ACTION_NOT_EXACTLY_ONE_EXEC'])
  assert.deepEqual(probs(xml({ actions: '<Actions Context="Author"><ComHandler><ClassId>{00000000-0000-0000-0000-000000000000}</ClassId></ComHandler></Actions>' })), ['TASK.ACTION_NOT_EXACTLY_ONE_EXEC'])
  assert.deepEqual(probs(xml({ actions: act(E.command, E.args).replace('Context="Author"', 'Context="System"') })), ['TASK.ACTIONS_CONTEXT'])
  assert.deepEqual(probs(xml({ actions: '<Actions Context="Author"></Actions>' })), ['TASK.ACTION_NOT_EXACTLY_ONE_EXEC'])
  assert.deepEqual(probs(xml({ triggers: '<Triggers><BootTrigger><Enabled>true</Enabled></BootTrigger></Triggers>' })), ['TASK.HAS_TRIGGER'], 'on demand only')
  assert.deepEqual(probs(xml({ uri: '\\Other\\dh3-worker-supervisor' })), ['TASK.URI_MISMATCH'])
  const set = (k, v) => ({ settings: { ...SETTINGS, [k]: v } })
  assert.deepEqual(probs(xml(set('ExecutionTimeLimit', 'PT72H'))), ['TASK.SETTING_VALUE:ExecutionTimeLimit']); assert.deepEqual(probs(xml(set('MultipleInstancesPolicy', 'Parallel'))), ['TASK.SETTING_VALUE:MultipleInstancesPolicy'])
  assert.deepEqual(probs(xml(set('MultipleInstancesPolicy', 'StopExisting'))), ['TASK.SETTING_VALUE:MultipleInstancesPolicy'])
  assert.deepEqual(probs(xml(set('DisallowStartIfOnBatteries', 'true'))), ['TASK.SETTING_VALUE:DisallowStartIfOnBatteries']); assert.deepEqual(probs(xml(set('StopIfGoingOnBatteries', 'true'))), ['TASK.SETTING_VALUE:StopIfGoingOnBatteries'])
  assert.deepEqual(probs(xml(set('Enabled', 'false'))), ['TASK.SETTING_VALUE:Enabled']); assert.deepEqual(probs(xml(set('Hidden', 'true'))), ['TASK.SETTING_VALUE:Hidden']); assert.deepEqual(probs(xml(set('WakeToRun', 'true'))), ['TASK.SETTING_VALUE:WakeToRun'])
  assert.deepEqual(probs(xml(set('StartWhenAvailable', 'true'))), ['TASK.SETTING_VALUE:StartWhenAvailable']); assert.deepEqual(probs(xml(set('Priority', '4'))), ['TASK.SETTING_VALUE:Priority'])
  assert.deepEqual(probs(xml({ settingsExtra: '<RestartOnFailure><Interval>PT1M</Interval><Count>3</Count></RestartOnFailure>' })), ['TASK.RESTART_ON_FAILURE'], 'no automatic restart')
  assert.deepEqual(probs(xml({ settingsExtra: '<DeleteExpiredTaskAfter>PT0S</DeleteExpiredTaskAfter>' })), ['TASK.SETTING_UNEXPECTED:DeleteExpiredTaskAfter'])
  assert.deepEqual(probs(xml({ settingsExtra: '<NetworkSettings><Name>x</Name></NetworkSettings>' })), ['TASK.SETTING_UNEXPECTED:NetworkSettings'])
  assert.deepEqual(probs(xml({ settingsExtra: '<MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>' })), ['TASK.SETTING_DUPLICATE:MultipleInstancesPolicy'])
  for (const k of ['MultipleInstancesPolicy', 'DisallowStartIfOnBatteries', 'StopIfGoingOnBatteries', 'ExecutionTimeLimit']) { const { [k]: _gone, ...rest } = SETTINGS; assert.deepEqual(probs(xml({ settings: rest })), [`TASK.SETTING_MISSING:${k}`], `${k} must be explicit`) }
  { const { Enabled: _gone, ...rest } = SETTINGS; assert.deepEqual(probs(xml({ settings: rest })), [], 'Windows leaves the default out of an export'); assert.deepEqual(probs(xml(set('Enabled', ''))), ['TASK.SETTING_VALUE:Enabled']) }
  assert.deepEqual(probs(xml().replace('<Settings>', '<Settings><Unknown>1</Unknown>')), ['TASK.SETTING_UNEXPECTED:Unknown'])
  assert.deepEqual(probs(xml().replace('</Task>', '<Data>x</Data></Task>')), ['TASK.UNEXPECTED_ELEMENT:Data']); assert.deepEqual(probs(xml().replace('<Triggers />', '<Triggers /><Triggers />')), ['TASK.DUPLICATE_ELEMENT:Triggers'])
  assert.deepEqual(probs(xml().replace('<RegistrationInfo>', '<RegistrationInfo><SecurityDescriptor>D:(A;;GA;;;WD)</SecurityDescriptor>')), ['TASK.REGISTRATION_UNEXPECTED:SecurityDescriptor'])
  assert.deepEqual(probs(xml({ all: xml().replace('<Principals>', '<Nope/><Principals>').replace(/<Actions[\s\S]*<\/Actions>/, '') })).sort(), ['TASK.MISSING:Actions', 'TASK.UNEXPECTED_ELEMENT:Nope'])
})

test('task check: the XML reader is strict (no DOCTYPE, comment, CDATA, entity trick, prefix, mixed content, trailing data or oversize text)', () => {
  const code = (s) => taskProblems(s, E)
  assert.deepEqual(code(xml().replace('<Task ', '<!DOCTYPE Task [<!ENTITY x "y">]><Task ')), ['TASK.XML_FORBIDDEN_CONSTRUCT'])
  assert.deepEqual(code(xml().replace('<Triggers />', '<!-- hidden --><Triggers />')), ['TASK.XML_FORBIDDEN_CONSTRUCT']); assert.deepEqual(code(xml().replace('<Triggers />', '<![CDATA[x]]>')), ['TASK.XML_FORBIDDEN_CONSTRUCT'])
  assert.deepEqual(code(xml().replace('<Triggers />', '<?pi x?>')), ['TASK.XML_FORBIDDEN_CONSTRUCT'])
  assert.deepEqual(code(xml().replace('Context="Author"', "Context='Author'")), ['TASK.XML_SYNTAX'], 'single-quoted attribute'); assert.deepEqual(code(xml().replace('Context="Author"', 'Context=Author')), ['TASK.XML_SYNTAX'])
  assert.deepEqual(code(xml().replace('Context="Author"', 'Context="Author" Context="Author"')), ['TASK.XML_DUPLICATE_ATTRIBUTE'])
  assert.deepEqual(code(xml().replace('<Command>', '<Command>&#x41;')), ['TASK.XML_ENTITY']); assert.deepEqual(code(xml().replace('<Command>', '<Command>&bogus;')), ['TASK.XML_ENTITY']); assert.deepEqual(code(xml().replace('<Command>', '<Command>a & b')), ['TASK.XML_ENTITY'])
  assert.deepEqual(code(xml().replace('<Triggers />', 'x<Triggers />')), ['TASK.XML_MIXED_CONTENT']); assert.deepEqual(code(xml().replace('<Triggers />', '<Triggers />x')), ['TASK.XML_MIXED_CONTENT'])
  assert.deepEqual(code(`${xml()}<Task/>`), ['TASK.XML_TRAILING']); assert.deepEqual(code(`${xml()}junk`), ['TASK.XML_SYNTAX'])
  assert.deepEqual(code(xml().replace('</Actions>', '')), ['TASK.XML_SYNTAX']); assert.deepEqual(code(xml().replace('</Task>', '')), ['TASK.XML_SYNTAX']); assert.deepEqual(code(xml().replace('<Triggers />', '</Triggers>')), ['TASK.XML_SYNTAX'])
  assert.deepEqual(code(xml().replace('<Triggers />', '<a:Triggers />')), ['TASK.XML_SYNTAX'], 'no namespace prefix on an element'); assert.deepEqual(code(''), ['TASK.XML_SYNTAX']); assert.deepEqual(code(5), ['TASK.XML_TOO_LARGE'])
  assert.deepEqual(code(`${'<a>'.repeat(9)}`), ['TASK.XML_SYNTAX']); assert.deepEqual(code(`<x>${' '.repeat(70_000)}</x>`), ['TASK.XML_TOO_LARGE'])
  assert.deepEqual(code(xml().replace(`xmlns="${TASK_NS}"`, 'xmlns="http://example.invalid/"')), ['TASK.NOT_A_TASK']); assert.deepEqual(code(xml().replace('<Task ', '<Job ').replace('</Task>', '</Job>')), ['TASK.NOT_A_TASK'])
  assert.deepEqual(code(xml().replace('version="1.4"', 'version="2.0"')), ['TASK.NOT_A_TASK'])
  assert.deepEqual(code(xml().replace('<Task ', '<Task extra="1" ')), ['TASK.NOT_A_TASK'])
  assert.equal(parseTaskXml(xml()).name, 'Task'); assert.equal(parseTaskXml(`\uFEFF${xml()}`).name, 'Task', 'a BOM from a saved export')
})

test('task CLI: plan prints, check evaluates a saved export (UTF-16 or UTF-8) or the injected host export, and refuses strictly', () => {
  const d = mkdtempSync(path.join(os.tmpdir(), 'v3z-task-')); const out = []; const log = (l) => out.push(l)
  try {
    const pa = ['--service', 'worker', '--code-sha', SHA, '--config', IN.config, '--program-files', 'C:\\Program Files']; const a = ['--account-sid', SID, ...pa]
    assert.equal(main(['plan', ...pa], { log }), 0); assert.deepEqual(out, planLines(IN))
    const f16 = path.join(d, 'task16.xml'); writeFileSync(f16, Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(xml(), 'utf16le')])); const f8 = path.join(d, 'task8.xml'); writeFileSync(f8, xml())
    for (const f of [f16, f8]) { out.length = 0; assert.equal(main(['check', ...a, '--xml-file', f], { log }), 0, f); assert.deepEqual(JSON.parse(out.join('')), { ok: true, task: E.uri, account: 'dh3-worker', problems: [] }) }
    writeFileSync(f8, xml({ triggers: '<Triggers><LogonTrigger/></Triggers>' })); out.length = 0; assert.equal(main(['check', ...a, '--xml-file', f8], { log }), 1); assert.deepEqual(JSON.parse(out.join('')).problems, ['TASK.HAS_TRIGGER'])
    out.length = 0; assert.equal(main(['check', ...pa], { log, platform: 'win32', getSid: () => SID, getXml: (name) => { assert.equal(name, E.name); return xml() } }), 0)
    out.length = 0; assert.equal(main(['check', ...pa], { log, platform: 'win32', getSid: () => SID, getXml: () => null }), 1); assert.deepEqual(JSON.parse(out.join('')).problems, ['TASK.NOT_READABLE'])
    out.length = 0; assert.equal(main(['check', ...pa], { log, platform: 'linux', getSid: () => assert.fail('no host read'), getXml: () => assert.fail('no host read') }), 2); assert.equal(JSON.parse(out[0]).code, 'TASK.WINDOWS_ONLY')
    writeFileSync(f8, Buffer.concat([Buffer.from([0xfe, 0xff]), Buffer.from('x')])); assert.throws(() => readXmlFile(f8), (e) => e.code === 'TASK.XML_ENCODING')
    writeFileSync(f8, 'x'.repeat(200_000)); assert.throws(() => readXmlFile(f8), (e) => e.code === 'TASK.XML_TOO_LARGE')
    out.length = 0; assert.equal(main(['check', ...pa], { log, platform: 'win32', getSid: () => null, getXml: () => assert.fail('no export without a resolved account') }), 1); assert.deepEqual(JSON.parse(out.join('')).problems, ['TASK.ACCOUNT_NOT_RESOLVED'], 'L1')
    out.length = 0; assert.equal(main(['check', ...a], { log, platform: 'win32', getSid: () => SID, getXml: () => xml() }), 2, 'L1: a live check never takes the SID from an argument')
    for (const bad of [['plan'], ['plan', ...a, '--xml-file', f8], ['check', '--account-sid'], ['check', ...a, '--bogus', 'x'], ['plan', '--account-sid', SID, '--account-sid', SID], ['x'], ['plan', ...a], ['plan', ...pa, '--program-files', 'D:\\Other'], ['plan', ...pa, '--mode', 'serve', '--mode', 'measure'], ['plan', ...pa, '__proto__', 'x'], ['plan', ...pa, 'toString', 'x'], ['check', '--xml-file', f8, ...pa], ['check', '--service', '--xml-file', '--account-sid', SID, ...pa.slice(2)]]) { out.length = 0; const c = main(bad, { log, platform: 'win32', getXml: () => xml() }); assert.equal(c, 2, bad.join(' ')) }
  } finally { rmSync(d, { recursive: true, force: true }) }
  assert.ok(E.main.endsWith('supervisor-main.mjs') && E.command.endsWith(NODE_RELATIVE))
})

test('service table: the reader has its own account, program and one task per mode; a row is chosen, never changed', () => {
  assert.deepEqual(Object.keys(SERVICES), ['worker', 'reader']); assert.ok(Object.isFrozen(SERVICES) && Object.values(SERVICES).every((s) => Object.isFrozen(s) && Object.isFrozen(s.modes)))
  assert.equal(SERVICES.worker.account, ROLE_ACCOUNTS.worker_supervisor); assert.equal(SERVICES.reader.account, ROLE_ACCOUNTS.delivery_verifier)
  assert.deepEqual([...SERVICES.reader.modes].sort(), [...READER_MODES].sort(), 'every mode of the program has a task, and no other'); assert.deepEqual([...SERVICES.worker.modes].sort(), [...SERVICE_MODES].sort())
  for (const s of Object.values(SERVICES)) assert.ok(existsSync(path.join(import.meta.dirname, '..', '..', '..', ...s.main.split('\\'))), `${s.main} exists`)
  const R = { ...IN, service: 'reader', config: 'C:\\Program Files\\PatelRep\\dh3-service\\reader.json' }; const names = new Set()
  for (const mode of SERVICES.reader.modes) {
    const e = expectedTask({ ...R, mode }); const lines = planLines({ ...R, mode }); const t = lines.join('\n'); const suffix = mode === 'serve' ? '' : ` ${mode}`; names.add(e.name)
    assert.equal(e.name, mode === 'serve' ? 'dh3-reader-service' : `dh3-reader-service-${mode}`)
    assert.equal(e.args, `"C:\\Program Files\\PatelRep\\dh3-code\\${SHA}\\scripts\\developer-harness-v3\\transports\\reader\\reader-main.mjs" "${R.config}"${suffix}`)
    assert.ok(lines.every((l) => l.length <= 78), lines.find((l) => l.length > 78)); assert.ok(!/dh3-worker|supervisor/.test(t), 'nothing of the other service')
    assert.ok(t.includes("$u = Get-LocalUser -Name 'dh3-reader'") && t.includes("if ($u.Name -ne 'dh3-reader') { throw 'not dh3-reader' }") && t.includes(`$tn = '${e.name}'`) && t.includes('$main = "$main\\reader\\reader-main.mjs"') && t.includes(`$arg = '"{0}" "{1}"${suffix}' -f $main, $cfg`))
    const good = xml({ uri: e.uri, actions: `<Actions Context="Author"><Exec><Command>${esc(e.command)}</Command><Arguments>${esc(e.args)}</Arguments></Exec></Actions>` }); assert.deepEqual(probs(good, e), [])
    for (const other of SERVICES.reader.modes.filter((m) => m !== mode)) assert.ok(probs(good, expectedTask({ ...R, mode: other })).includes('TASK.ARGUMENTS_MISMATCH'), `the ${mode} task is not the ${other} task`)
  }
  assert.equal(names.size, 4); assert.ok(probs(xml(), expectedTask(R)).includes('TASK.ARGUMENTS_MISMATCH'), "the worker's task is not the reader's")
  const bad = (over, code) => assert.throws(() => taskInputs({ ...IN, ...over }), (e) => e.code === code, JSON.stringify(over))
  for (const service of [undefined, '', 'dh3-reader', 'Reader', 'toString', '__proto__', null, 5, ['reader']]) bad({ service }, 'TASK.SERVICE_INVALID')
  for (const mode of ['init', 'evidence']) bad({ mode }, 'TASK.MODE_INVALID') // modes of the reader, not of the worker
  // the live check resolves the SID of THIS service's account, and an unknown service reads nothing on the host
  const pa = ['--service', 'reader', '--code-sha', SHA, '--config', R.config, '--program-files', 'C:\\Program Files']; const out = []; const log = (l) => out.push(l); const asked = []; const e = expectedTask(R)
  const getXml = (name) => { assert.equal(name, 'dh3-reader-service'); return xml({ uri: e.uri, actions: `<Actions Context="Author"><Exec><Command>${esc(e.command)}</Command><Arguments>${esc(e.args)}</Arguments></Exec></Actions>` }) }
  assert.equal(main(['check', ...pa], { log, platform: 'win32', getSid: (a) => { asked.push(a); return SID }, getXml }), 0); assert.deepEqual(asked, ['dh3-reader']); assert.deepEqual(JSON.parse(out.join('')), { ok: true, task: e.uri, account: 'dh3-reader', problems: [] })
  out.length = 0; assert.equal(main(['check', ...pa], { log, platform: 'win32', getSid: () => 'S-1-5-21-1-2-3-4', getXml }), 1); assert.deepEqual(JSON.parse(out.join('')).problems, ['TASK.PRINCIPAL_SID_MISMATCH'])
  out.length = 0; assert.equal(main(['plan', ...pa, '--mode', 'init'], { log }), 0); assert.deepEqual(out, planLines({ ...R, mode: 'init' }))
  out.length = 0; assert.equal(main(['plan', ...pa.slice(2)], { log }), 2); assert.equal(JSON.parse(out[0]).code, 'TASK.SERVICE_INVALID', 'a forgotten service plans nothing')
  out.length = 0; assert.equal(main(['check', '--service', 'other', ...pa.slice(2)], { log, platform: 'win32', getSid: () => assert.fail('no host read'), getXml: () => assert.fail('no host read') }), 2); assert.equal(JSON.parse(out[0]).code, 'TASK.SERVICE_INVALID')
})

// The export of the task \PatelRep\dh3-reader-service that Windows made on this host on 2026-12-28 (registered through the same calls as the plan); only the SID is replaced.
const REAL_EXPORT = `<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <RegistrationInfo>
    <URI>\\PatelRep\\dh3-reader-service</URI>
  </RegistrationInfo>
  <Principals>
    <Principal id="Author">
      <UserId>${SID}</UserId>
      <LogonType>S4U</LogonType>
    </Principal>
  </Principals>
  <Settings>
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
    <IdleSettings>
      <Duration>PT10M</Duration>
      <WaitTimeout>PT1H</WaitTimeout>
      <StopOnIdleEnd>true</StopOnIdleEnd>
      <RestartOnIdle>false</RestartOnIdle>
    </IdleSettings>
  </Settings>
  <Triggers />
  <Actions Context="Author">
    <Exec>
      <Command>C:\\Program Files\\PatelRep\\node-v24.24.0-win-x64\\node.exe</Command>
      <Arguments>"C:\\Program Files\\PatelRep\\dh3-code\\02a3ae75bdf80756b997a787b9f8887baaca495b\\scripts\\developer-harness-v3\\transports\\reader\\reader-main.mjs" "C:\\Program Files\\PatelRep\\dh3-service\\reader.json"</Arguments>
    </Exec>
  </Actions>
</Task>`
test('task check on a real export (doc 93): Windows leaves the default run level and Enabled out, nothing else', () => {
  const R = expectedTask({ ...IN, service: 'reader', codeSha: '02a3ae75bdf80756b997a787b9f8887baaca495b', config: 'C:\\Program Files\\PatelRep\\dh3-service\\reader.json' })
  assert.deepEqual(probs(REAL_EXPORT, R), []); assert.ok(!/RunLevel|<Enabled>/.test(REAL_EXPORT))
  assert.deepEqual(probs(REAL_EXPORT.replace('</LogonType>', '</LogonType><RunLevel>HighestAvailable</RunLevel>'), R), ['TASK.RUN_LEVEL_NOT_LEAST_PRIVILEGE'])
  assert.deepEqual(probs(REAL_EXPORT.replace('<IdleSettings>', '<Enabled>false</Enabled><IdleSettings>'), R), ['TASK.SETTING_VALUE:Enabled'])
  assert.deepEqual(probs(REAL_EXPORT.replace('<ExecutionTimeLimit>PT0S</ExecutionTimeLimit>', ''), R), ['TASK.SETTING_MISSING:ExecutionTimeLimit'])
  assert.deepEqual(probs(REAL_EXPORT, expectedTask({ ...IN, service: 'reader', config: 'C:\\Program Files\\PatelRep\\dh3-service\\reader.json' })), ['TASK.ARGUMENTS_MISMATCH'], 'another installed copy')
})

test('task plan (doc 93): the password of the account is random, given to Windows once, and replaced in every case', () => {
  const lines = planLines(IN); const text = lines.join('\n')
  const at = (s) => { assert.equal(text.split(s).length, 2, `exactly once: ${s}`); return text.indexOf(s) }
  const order = [at('  $new = {\n'), at('    $pw = & $new\n'), at('    Set-LocalUser -Name $u.Name -Password $pw\n'), at('    $f.RegisterTaskDefinition($tn, $d, 2, $id,\n      $c.Password, 2) | Out-Null\n'), at("    'the task is registered'\n"), at('  } finally {\n'), at('    Set-LocalUser -Name $u.Name -Password (& $new)\n  }\n'), at("  'done; now run")]
  assert.deepEqual(order, [...order].sort((a, b) => a - b)); assert.equal(text.match(/Set-LocalUser/g).length, 2 + lines.filter((l) => l.startsWith('#') && l.includes('Set-LocalUser')).length)
  assert.ok(/RandomNumberGenerator\]::Create\(\)/.test(text) && /New-Object byte\[\] 36/.test(text), 'from the random source of Windows')
  assert.ok(!/\$(pw|c|z)\b[^\n]*(Out-File|Write-|Set-Content|Export)/.test(text) && !/^\s*\$(pw|c)(\.Password)?\s*$/m.test(text), 'neither password is printed or saved')
  assert.ok(lines.some((l) => l.startsWith('# The password of dh3-worker is replaced')) && planLines({ ...IN, service: 'reader', config: 'C:\\Program Files\\PatelRep\\dh3-service\\reader.json' }).some((l) => l.startsWith('# The password of dh3-reader is replaced')), 'the owner is told first')
  assert.equal(FOLDER_SDDL, 'D:P(A;OICI;FA;;;BA)(A;OICI;FA;;;SY)', 'administrators and SYSTEM only'); assert.ok(text.includes(`$sd = '${FOLDER_SDDL}'`) && at('CreateFolder(') > at('if ($null -eq $f) {'), 'a folder is made only when there is none')
  // the end of the plan, line for line: what is not in this list is not in the plan
  assert.deepEqual(lines.slice(lines.indexOf('  $f = $null')), [
    '  $f = $null',
    "  try { $f = $s.GetFolder($tp.TrimEnd('\\')) } catch { }",
    '  if ($null -eq $f) {',
    "    $sd = 'D:P(A;OICI;FA;;;BA)(A;OICI;FA;;;SY)'",
    "    $f = $s.GetFolder('\\').CreateFolder($tp.Trim('\\'), $sd)",
    '  }',
    '  # Every user may make a folder here, and its owner may change',
    '  # its rights at any time. 5 = owner and rights.',
    '  $sd = $f.GetSecurityDescriptor(5)',
    '  $ok = @(',
    "    'O:BAD:P(A;OICI;FA;;;BA)(A;OICI;FA;;;SY)',",
    "    'O:BAD:PAI(A;OICI;FA;;;BA)(A;OICI;FA;;;SY)')",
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
  ])
})

test('task plan (paste safety) and strict attributes (L2)', () => {
  const lines = planLines(IN); const code = lines.filter((l) => !l.startsWith('#'))
  assert.equal(code[0], '& {'); assert.equal(code.at(-1), '}'); assert.equal(code.filter((l) => /^\S/.test(l)).length, 2, 'every statement is inside one block'); assert.equal(code[3], "  $ErrorActionPreference = 'Stop'"); assert.ok(code[1].includes("GetFolderPath('Windows')") && code[2].includes('$env:PSModulePath = '), 'D3: the module path first')
  const text = lines.join('\n'); assert.ok(/not elevated/.test(text) && /if \(\$old\) \{ throw 'the task already exists' \}/.test(text) && /missing: \$x/.test(text), 'refuses a missing file or an existing task before registering')
  assert.ok(text.indexOf('the task already exists') > 0 && text.indexOf('the task already exists') < text.indexOf('Set-LocalUser') && text.indexOf('Set-LocalUser') < text.indexOf('RegisterTaskDefinition'))
  for (const [where, x] of [['Task', xml().replace('<Task ', '<Task foo="1" ')], ['Settings', xml().replace('<Settings>', '<Settings x="1">')], ['Exec', xml().replace('<Exec>', '<Exec a="b">')], ['Principals', xml().replace('<Principals>', '<Principals a="b">')], ['Triggers', xml().replace('<Triggers />', '<Triggers a="b" />')], ['UserId', xml().replace('<UserId>', '<UserId a="b">')], ['Principal', xml().replace('<Principal id="Author">', '<Principal id="Author" runLevel="x">')]]) {
    assert.ok(probs(x).length > 0, where + ': ' + JSON.stringify(probs(x))) }
  assert.deepEqual(probs(xml().replace('<Command>', '<Command a="b">')), ['TASK.UNEXPECTED_ATTRIBUTE:Command'])
  assert.deepEqual(probs(xml().replace('<Settings>', '<Settings x="1">')), ['TASK.UNEXPECTED_ATTRIBUTE:Settings'])
})

test('task plan guard (C-M3): known-folder Program Files, no NODE_*, pinned node digest before use, -NoProfile advice', () => {
  const t = planLines(IN).join('\n'); const gl = guardLines().join('\n')
  assert.ok(t.includes(gl) && /powershell\.exe -NoProfile/.test(t) && t.indexOf('Get-FileHash') > 0 && t.indexOf('Get-FileHash') < t.indexOf('RegisterTaskDefinition'))
  assert.ok(!/\$want|Program Files\\PatelRep'/.test(t) && t.includes('$cfg = "$pb\\dh3-service\\w1.json"') && /SEPARATE administrator account/.test(t), 'F5: the config path and Program Files are derived at run time from the two machine sources, not embedded at generation time')
  assert.throws(() => planLines({ ...IN, config: 'C:\\Other\\w1.json' }), (e) => e.code === 'TASK.CONFIG_PATH_INVALID', 'the service reads only <Program Files>\\PatelRep\\dh3-service\\<name>.json')
})
