// Developer Harness V3 (G-WORKER-ACCOUNT stage 1, doc 78) — OWNER-RUN installation of the PINNED dh3 code for the `dh3-worker` account.
//
// The worker account must run exactly the code the owner pinned, and must be unable to change it or to read the owner's repository (profile, untracked
// secrets). This tool therefore installs a read-only COPY of the pinned dh3 closure outside every user profile:
//   * the pin is read from a FULL commit sha (`--pins-ref`, trusted main) as a git object (`docs/developer-harness-v2/bypass-scopes.json`, execution
//     `dh3-cli`), never from the working tree; its closure definition must be exactly the one below, its `reviewed_source.ref` a full sha;
//   * the files come from that reviewed commit as git objects (hardened git, authority/trusted-git.mjs; replace refs ignored), regular blobs only; the
//     file set must EQUAL the pinned set and every LF-normalized sha256 must equal the pin BEFORE anything is written;
//   * the target is `<base>\<reviewed sha>` (default base `%ProgramFiles%\PatelRep\dh3-code`, where non-administrators cannot create anything); it must
//     not exist yet, and the base and the target must pass the ACL check (owner and every write-capable ACE are Administrators, SYSTEM or
//     TrustedInstaller) before a file is written;
//   * after writing, the copy is re-verified with isolation/acceptance.mjs closureIdentity — the same identity `verify-isolation` records — and the ACL
//     check is repeated over every item; any failure removes the target. A manifest records the pins commit, the reviewed commit and the closure digest.
// Writing under Program Files needs an elevated owner shell; nothing here elevates, creates accounts or changes an ACL. `verify` re-checks an installed copy.
//
//   node scripts/developer-harness-v3/infra/worker-code.mjs install --pins-ref <40-hex> [--base <absolute dir>] [--dry-run]
//   node scripts/developer-harness-v3/infra/worker-code.mjs verify  --pins-ref <40-hex> [--base <absolute dir>]
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { resolveGit, trustedGit } from '../authority/trusted-git.mjs'
import { closureIdentity } from '../isolation/acceptance.mjs'

export const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..')
export const PIN_FILE = 'docs/developer-harness-v2/bypass-scopes.json'
export const EXECUTION_ID = 'dh3-cli'
export const CLOSURE = Object.freeze({ include: Object.freeze(['scripts/developer-harness-v3/', 'docs/developer-harness-v3/authority-contract.json', 'docs/developer-harness-v3/task-lifecycle.json']), exclude: Object.freeze(['scripts/developer-harness-v3/tests/']) })
export const MANIFEST = 'dh3-worker-code.json'
export const ADMIN_SIDS = Object.freeze(['S-1-5-32-544', 'S-1-5-18', 'S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464']) // Administrators, SYSTEM, TrustedInstaller
// WriteData/CreateFiles, AppendData/CreateDirectories, WriteExtendedAttributes, DeleteSubdirectoriesAndFiles, WriteAttributes, Delete, ChangePermissions, TakeOwnership, GENERIC_ALL, GENERIC_WRITE
export const WRITE_MASK = 0x2 | 0x4 | 0x10 | 0x40 | 0x100 | 0x10000 | 0x40000 | 0x80000 | 0x10000000 | 0x40000000
const FULL_SHA = /^[0-9a-f]{40}$/
const HEX64 = /^[0-9a-f]{64}$/

export class InstallError extends Error { constructor(code) { super(code); this.code = code } }
const refuse = (code) => { throw new InstallError(code) }
export const lfDigest = (buf) => createHash('sha256').update(Buffer.from(Buffer.from(buf).toString('latin1').replace(/\r\n/g, '\n'), 'latin1')).digest('hex')

/** A pinned path must be a plain repo-relative path inside the closure: no absolute path, drive, stream, backslash, empty, `.` or `..` segment. */
export function safeRelPath(p) {
  if (typeof p !== 'string' || !p || p.length > 400 || /[\\:*?"<>|\0]/.test(p) || p.startsWith('/')) return false
  if (p.split('/').some((s) => !s || s === '.' || s === '..' || /[. ]$/.test(s))) return false
  return CLOSURE.include.some((i) => (i.endsWith('/') ? p.startsWith(i) : p === i)) && !CLOSURE.exclude.some((x) => p.startsWith(x))
}

/** Hardened git bound to one repository; replace refs are ignored so a planted refs/replace entry cannot change what a sha reads as. */
export function gitReader(repo = REPO, { resolve = resolveGit } = {}) {
  const g = resolve({})
  if (!g.ok) refuse(`INSTALL.${g.code}`)
  return (args) => trustedGit(g.exe, repo, ['--no-replace-objects', ...args], { expectSha256: g.sha256 })
}

const commitExists = (git, sha) => { try { return git(['cat-file', '-t', sha]).toString('utf8').trim() === 'commit' } catch { return false } }

/** The `dh3-cli` pin as recorded in `PIN_FILE` at commit `pinsRef`. */
export function readPin(git, pinsRef) {
  if (!FULL_SHA.test(String(pinsRef))) refuse('INSTALL.PINS_REF_NOT_FULL_SHA')
  if (!commitExists(git, pinsRef)) refuse('INSTALL.PINS_REF_NOT_A_COMMIT')
  let doc
  try { doc = JSON.parse(git(['cat-file', 'blob', `${pinsRef}:${PIN_FILE}`]).toString('utf8')) } catch { refuse('INSTALL.PIN_FILE_UNREADABLE') }
  const found = (Array.isArray(doc?.scopes) ? doc.scopes : []).flatMap((s) => (Array.isArray(s?.trusted_executions) ? s.trusted_executions : [])).filter((e) => e?.id === EXECUTION_ID)
  if (found.length !== 1) refuse('INSTALL.PIN_EXECUTION_NOT_UNIQUE')
  const e = found[0]
  if (JSON.stringify({ include: e.closure?.include, exclude: e.closure?.exclude }) !== JSON.stringify(CLOSURE)) refuse('INSTALL.PIN_CLOSURE_DEFINITION_CHANGED')
  const ref = e.reviewed_source?.ref
  if (!FULL_SHA.test(String(ref))) refuse('INSTALL.REVIEWED_REF_NOT_FULL_SHA')
  const digests = e.digests && typeof e.digests === 'object' ? e.digests : {}
  const entries = Object.entries(digests)
  if (!entries.length || entries.some(([p, d]) => !safeRelPath(p) || !HEX64.test(String(d)))) refuse('INSTALL.PIN_DIGESTS_INVALID')
  return { pins_ref: pinsRef, reviewed_ref: ref, digests: Object.fromEntries(entries.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) }
}

/** Exactly the pinned files of the reviewed commit, verified against the pin before anything is written. */
export function exportPinnedFiles(git, pin) {
  if (!commitExists(git, pin.reviewed_ref)) refuse('INSTALL.REVIEWED_REF_NOT_A_COMMIT')
  const out = git(['ls-tree', '-r', '-z', '--full-tree', pin.reviewed_ref, '--', ...CLOSURE.include.map((i) => i.replace(/\/$/, ''))])
  const files = []
  for (const rec of out.toString('utf8').split('\0').filter(Boolean)) {
    const m = /^(\d{6}) (\w+) ([0-9a-f]{40})\t(.+)$/s.exec(rec)
    if (!m) refuse('INSTALL.TREE_UNPARSEABLE')
    const [, mode, type, oid, p] = m
    if (CLOSURE.exclude.some((x) => p.startsWith(x))) continue
    if (type !== 'blob' || (mode !== '100644' && mode !== '100755')) refuse(`INSTALL.NON_REGULAR_ENTRY:${p.slice(0, 160)}`)
    if (!safeRelPath(p)) refuse(`INSTALL.UNSAFE_PATH:${p.slice(0, 160)}`)
    if (!Object.hasOwn(pin.digests, p)) refuse(`INSTALL.UNPINNED_FILE:${p.slice(0, 160)}`)
    const bytes = git(['cat-file', 'blob', oid])
    if (lfDigest(bytes) !== pin.digests[p]) refuse(`INSTALL.DIGEST_MISMATCH:${p.slice(0, 160)}`)
    files.push({ path: p, bytes })
  }
  const have = new Set(files.map((f) => f.path))
  const missing = Object.keys(pin.digests).filter((p) => !have.has(p))
  if (missing.length) refuse(`INSTALL.MISSING_FILE:${missing[0].slice(0, 160)}`)
  return files
}

/**
 * Pure ACL evaluation of collected items [{path, owner, aces:[{sid, allow, rights, inherit_only}]}]: the owner must be an admin principal and no ACE that
 * applies to the item may grant a write-capable right to anyone else. Deny ACEs never widen access; inherit-only ACEs apply to children, which are items too.
 */
export function aclProblems(items, admins = ADMIN_SIDS) {
  const problems = []
  if (!Array.isArray(items) || !items.length) return ['ACL.NO_ITEMS']
  for (const it of items) {
    if (!admins.includes(it?.owner)) problems.push(`ACL.OWNER_NOT_ADMIN:${String(it?.path).slice(-120)}`)
    for (const a of Array.isArray(it?.aces) ? it.aces : []) {
      if (a?.allow !== true || a?.inherit_only === true) continue
      if ((Number(a.rights) & WRITE_MASK) !== 0 && !admins.includes(a.sid)) problems.push(`ACL.NON_ADMIN_WRITE:${a.sid}:${String(it.path).slice(-120)}`)
    }
  }
  return problems
}

/** Windows ACL facts of `dir` and (recursive) every item below it, by SID. The path travels in the environment, never inside the command text. */
export function collectAcl(dir, { recursive = false } = {}) {
  const script = "$ErrorActionPreference='Stop'; $sid=[System.Security.Principal.SecurityIdentifier]; $t=$env:DH3_ACL_TARGET; " +
    "$items=@(Get-Item -LiteralPath $t -Force); if ($env:DH3_ACL_RECURSE -eq '1') { $items += @(Get-ChildItem -LiteralPath $t -Recurse -Force) }; " +
    "@($items | ForEach-Object { $a=Get-Acl -LiteralPath $_.FullName; [pscustomobject]@{ path=$_.FullName; owner=$a.GetOwner($sid).Value; " +
    "aces=@($a.GetAccessRules($true,$true,$sid) | ForEach-Object { [pscustomobject]@{ sid=$_.IdentityReference.Value; allow=($_.AccessControlType -eq 'Allow'); rights=[int64]$_.FileSystemRights; inherit_only=(($_.PropagationFlags -band 2) -ne 0) } }) } }) | ConvertTo-Json -Depth 4 -Compress"
  const ps = path.join(process.env.SYSTEMROOT ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  const r = spawnSync(ps, ['-NoProfile', '-NonInteractive', '-Command', script], { encoding: 'utf8', windowsHide: true, timeout: 120000, maxBuffer: 32 * 1024 * 1024,
    env: { SYSTEMROOT: process.env.SYSTEMROOT, DH3_ACL_TARGET: dir, DH3_ACL_RECURSE: recursive ? '1' : '0' } })
  if (r.status !== 0) return null
  try { const j = JSON.parse(r.stdout.trim() || '[]'); return Array.isArray(j) ? j : [j] } catch { return null }
}
export const checkAcl = (dir, opts) => { const items = collectAcl(dir, opts); return items === null ? ['ACL.UNREADABLE'] : aclProblems(items) }

/** The installed copy equals the pin exactly (same identity function verify-isolation records). */
export function verifyCopy(target, pin) {
  const id = closureIdentity(target)
  if (!id.files) return { ok: false, problems: [`COPY.UNREADABLE:${id.error ?? 'unknown'}`] }
  const problems = []
  for (const [p, d] of Object.entries(id.files)) {
    if (d === 'MISSING') continue // closureIdentity's marker for an absent contract file: reported once, below
    if (!Object.hasOwn(pin.digests, p)) problems.push(`COPY.UNPINNED_FILE:${p.slice(0, 160)}`)
    else if (pin.digests[p] !== d) problems.push(`COPY.${d === 'SYMLINK' ? 'NOT_A_REGULAR_FILE' : 'DIGEST_MISMATCH'}:${p.slice(0, 160)}`)
  }
  for (const p of Object.keys(pin.digests)) if (!Object.hasOwn(id.files, p) || id.files[p] === 'MISSING') problems.push(`COPY.MISSING_FILE:${p.slice(0, 160)}`)
  return { ok: problems.length === 0, problems, closure_digest: id.digest, file_count: id.file_count }
}

export const defaultBase = (env = process.env) => path.join(env.ProgramFiles ?? 'C:\\Program Files', 'PatelRep', 'dh3-code')
export const targetFor = (base, pin) => path.join(base, pin.reviewed_ref)

/** Install the verified files into a NEW `<base>/<reviewed sha>`. `acl(dir, {recursive})` returns problems ([] = acceptable). */
export function install(pin, files, { base, acl = checkAcl, now = () => new Date().toISOString(), dryRun = false } = {}) {
  if (!base || !path.isAbsolute(base)) refuse('INSTALL.BASE_NOT_ABSOLUTE')
  const target = targetFor(base, pin)
  if (existsSync(target)) refuse('INSTALL.TARGET_EXISTS')
  if (dryRun) return { dry_run: true, target, file_count: files.length, pins_ref: pin.pins_ref, reviewed_ref: pin.reviewed_ref }
  mkdirSync(base, { recursive: true })
  const baseProblems = acl(base, { recursive: false })
  if (baseProblems.length) refuse(`INSTALL.BASE_ACL:${baseProblems[0]}`)
  mkdirSync(target) // not recursive: a target created meanwhile by anyone else is a failure, never reused
  try {
    const targetProblems = acl(target, { recursive: false })
    if (targetProblems.length) refuse(`INSTALL.TARGET_ACL:${targetProblems[0]}`)
    for (const f of files) {
      const out = path.join(target, ...f.path.split('/'))
      mkdirSync(path.dirname(out), { recursive: true })
      writeFileSync(out, f.bytes, { flag: 'wx' })
    }
    const v = verifyCopy(target, pin)
    if (!v.ok) refuse(`INSTALL.POST_WRITE:${v.problems[0]}`)
    const manifest = { kind: 'dh3-worker-code', version: 1, pins_ref: pin.pins_ref, reviewed_ref: pin.reviewed_ref, file_count: v.file_count, closure_digest: v.closure_digest, installed_at: now() }
    writeFileSync(path.join(target, MANIFEST), `${JSON.stringify(manifest, null, 2)}\n`, { flag: 'wx' })
    const after = acl(target, { recursive: true })
    if (after.length) refuse(`INSTALL.INSTALLED_ACL:${after[0]}`)
    return { dry_run: false, target, ...manifest }
  } catch (e) { rmSync(target, { recursive: true, force: true }); throw e }
}

/** Re-check an installed copy: pin, exact files, manifest binding and ACL. */
export function verifyInstalled(pin, { base, acl = checkAcl } = {}) {
  const target = targetFor(base, pin)
  if (!existsSync(target)) return { ok: false, target, problems: ['VERIFY.NOT_INSTALLED'] }
  const v = verifyCopy(target, pin)
  const problems = [...v.problems, ...acl(target, { recursive: true })]
  return { ok: problems.length === 0, target, closure_digest: v.closure_digest, file_count: v.file_count, problems }
}

function argValue(argv, name) { const i = argv.indexOf(name); return i >= 0 && i + 1 < argv.length && !argv[i + 1].startsWith('--') ? argv[i + 1] : null }

export function main(argv, { log = console.log } = {}) {
  const cmd = argv[0]
  if (cmd !== 'install' && cmd !== 'verify') { log('usage: worker-code.mjs install|verify --pins-ref <40-hex> [--base <absolute dir>] [--dry-run]'); return 2 }
  const dryRun = argv.includes('--dry-run')
  if (process.platform !== 'win32' && !dryRun) { log(JSON.stringify({ ok: false, code: 'INSTALL.WINDOWS_ONLY' })); return 2 }
  try {
    const base = argValue(argv, '--base') ?? defaultBase()
    const git = gitReader()
    const pin = readPin(git, argValue(argv, '--pins-ref'))
    if (cmd === 'verify') { const r = verifyInstalled(pin, { base }); log(JSON.stringify(r, null, 2)); return r.ok ? 0 : 1 }
    const r = install(pin, exportPinnedFiles(git, pin), { base, dryRun })
    log(JSON.stringify({ ok: true, ...r }, null, 2))
    return 0
  } catch (e) { log(JSON.stringify({ ok: false, code: e instanceof InstallError ? e.code : 'INSTALL.UNEXPECTED_ERROR' })); return 1 }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = main(process.argv.slice(2))
