// Developer Harness V3 (Track 1 PR-2, protected proposal P14; security review H2) — the OWNER ROOT OF TRUST, read from the ONE place the owner installs it.
//
// Before P14 every consumer of the signed policy took the root key that verifies it from its OWN configuration (issuer-main `cfg.trust_root`), and the loader's comment
// claimed a DH-01 pin that no code read. Now a consumer obtains the root only through readInstalledTrustRoot(), which accepts exactly:
//   * the fixed file %ProgramFiles%\PatelRep\dh3-trust\owner-root.json (Windows only), installed by the owner from an elevated shell;
//   * no reparse point (symbolic link, junction, mount point) anywhere on that path: its canonical real path must equal the resolved path;
//   * the file and every directory up to and including PatelRep owned by an administrative principal, with no write-capable right granted to anyone else (the rule
//     infra/worker-code.mjs applies to the installed dh3 code; aclProblems below is that evaluator, exported for the native helper pin check, review M4);
//   * one descriptor, at most 4 KiB, the exact schema in CANONICAL text (so no duplicate key, BOM, comment or trailing data), a canonical Ed25519 SPKI, never a test- key id;
// and returns a FROZEN root {key_id, public_key, fingerprint} carrying a module-private brand. authority/contract.mjs loadSignedPolicy refuses every root without a brand:
// no caller can hand it a root from a writable configuration. testTrustRoot() brands a synthetic root for tests with a SEPARATE brand and accepts only test- key ids; a static
// test refuses every importer outside the test tree and the reviewed exact-path exemptions.
// Rotation: the owner replaces the file as administrator; the next policy is signed by the new root (sequence + 1, parent = the current revision) and each consumer accepts the
// root change only when its owner-controlled bootstrap names {revision, sequence, root_fingerprint} (lib/policy-revision-store.mjs). The fingerprint is the sha256 of the DER SPKI.
// Residual (stated; review L-1): the path is derived from the consumer's ProgramFiles environment value and the ACL reader from its SYSTEMROOT. Both must be drive-letter paths (a UNC
// path, whose server could report any owner and ACL, is refused), and PowerShell runs with its system module path only. A consumer whose environment an attacker controls is already
// compromised (NODE_OPTIONS alone executes code); what still binds the root is the policy revision the owner pins (the bundle must name exactly this root) and the root fingerprint
// each consumer stores (a different root is refused without the owner's bootstrap).
import { spawnSync } from 'node:child_process'
import { createHash, createPublicKey } from 'node:crypto'
import { closeSync, fstatSync, openSync, readSync, realpathSync } from 'node:fs'
import path from 'node:path'

export const TRUST_ROOT_SCHEMA = 'patelrep.developer-harness-v3.owner-root'
export const TRUST_ROOT_MAX_BYTES = 4096
export const TRUST_ROOT_RELATIVE = Object.freeze(['PatelRep', 'dh3-trust', 'owner-root.json'])
/** Administrators, SYSTEM, TrustedInstaller (by SID: names are localized). */
export const ADMIN_SIDS = Object.freeze(['S-1-5-32-544', 'S-1-5-18', 'S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464'])
// WriteData/CreateFiles, AppendData/CreateDirectories, WriteExtendedAttributes, DeleteSubdirectoriesAndFiles, WriteAttributes, Delete, ChangePermissions, TakeOwnership, GENERIC_ALL, GENERIC_WRITE
export const WRITE_MASK = 0x2 | 0x4 | 0x10 | 0x40 | 0x100 | 0x10000 | 0x40000 | 0x80000 | 0x10000000 | 0x40000000
const ROOT_KEY_ID = /^[a-z][a-z0-9._-]{2,63}$/
const TEST_KEY_ID = /^test-[a-z0-9._-]{1,58}$/
/** A local drive-letter path (never UNC, device or relative). */
export const DRIVE_PATH = /^[A-Za-z]:\\(?:[^\\/:*?"<>|\0-\x1f]+(?:\\[^\\/:*?"<>|\0-\x1f]+)*)?$/
const SID = /^S-1-\d{1,3}(?:-\d{1,10}){1,14}$/
/** Review L-2: one collected ACL record has exactly the expected types (a malformed record is refused, never skipped). @returns {string|null} */
export function aclRecordProblem(it) {
  if (it === null || typeof it !== 'object' || typeof it.path !== 'string' || typeof it.reparse !== 'boolean' || typeof it.owner !== 'string' || !SID.test(it.owner) || !Array.isArray(it.aces)) return `ACL.MALFORMED_RECORD:${String(it?.path).slice(-120)}`
  for (const a of it.aces) if (a === null || typeof a !== 'object' || typeof a.sid !== 'string' || !SID.test(a.sid) || typeof a.allow !== 'boolean' || !Number.isSafeInteger(a.rights) || typeof a.inherit_only !== 'boolean') return `ACL.MALFORMED_ACE:${String(it.path).slice(-120)}`
  return null
}

/** The DER SPKI of an Ed25519 public key given in its ONE canonical spelling (padded standard base64 of exactly the DER the parsed key re-exports), else null. */
function canonicalEd25519Der(b64) {
  try {
    if (typeof b64 !== 'string' || b64.length > 512 || !/^[A-Za-z0-9+/]+={0,2}$/.test(b64)) return null
    const der = Buffer.from(b64, 'base64'); if (der.toString('base64') !== b64) return null
    const k = createPublicKey({ key: der, format: 'der', type: 'spki' }); if (k.asymmetricKeyType !== 'ed25519') return null
    return k.export({ type: 'spki', format: 'der' }).equals(der) ? der : null
  } catch { return null }
}
/** sha256 (hex) of the canonical DER SPKI; null for anything that is not a canonical Ed25519 key. */
export function trustRootFingerprint(publicKey) { const der = canonicalEd25519Der(publicKey); return der === null ? null : createHash('sha256').update(der).digest('hex') }

const INSTALLED = new WeakSet()
const TEST = new WeakSet()
export const isInstalledTrustRoot = (r) => typeof r === 'object' && r !== null && INSTALLED.has(r)
export const isTestTrustRoot = (r) => typeof r === 'object' && r !== null && TEST.has(r)
/** A root a signed policy may be verified under: installed by the owner, or a branded synthetic test root (test- key id). */
export const isTrustRoot = (r) => isInstalledTrustRoot(r) || isTestTrustRoot(r)
const branded = (set, keyId, publicKey) => { const r = Object.freeze({ key_id: keyId, public_key: publicKey, fingerprint: trustRootFingerprint(publicKey) }); set.add(r); return r }

/** The exact file text root-keygen writes and readInstalledTrustRoot accepts (LF; the same text with CRLF line ends is accepted too). */
export function canonicalTrustRootText({ key_id, public_key }) {
  return `${JSON.stringify({ schema: TRUST_ROOT_SCHEMA, version: 1, key_id, alg: 'ed25519', public_key }, null, 2)}\n`
}
/** Pure: the root a file text describes. @returns {{ok:true, key_id:string, public_key:string}|{ok:false, code:string}} */
export function parseTrustRootText(text) {
  if (typeof text !== 'string' || text.length > TRUST_ROOT_MAX_BYTES) return { ok: false, code: 'TRUST_ROOT.MALFORMED' }
  let o; try { o = JSON.parse(text) } catch { return { ok: false, code: 'TRUST_ROOT.MALFORMED' } }
  if (o === null || typeof o !== 'object' || Array.isArray(o) || Object.getPrototypeOf(o) !== Object.prototype) return { ok: false, code: 'TRUST_ROOT.MALFORMED' }
  const keys = ['schema', 'version', 'key_id', 'alg', 'public_key']
  if (Object.keys(o).length !== keys.length || !keys.every((k) => Object.hasOwn(o, k)) || o.schema !== TRUST_ROOT_SCHEMA || o.version !== 1 || o.alg !== 'ed25519' || typeof o.key_id !== 'string' || typeof o.public_key !== 'string') return { ok: false, code: 'TRUST_ROOT.MALFORMED' }
  const canonical = canonicalTrustRootText(o)
  if (text !== canonical && text !== canonical.replace(/\n/g, '\r\n')) return { ok: false, code: 'TRUST_ROOT.NOT_CANONICAL' } // a duplicate key, BOM, comment, reordering or trailing data never matches
  if (TEST_KEY_ID.test(o.key_id) || o.key_id.startsWith('test-')) return { ok: false, code: 'TRUST_ROOT.TEST_KEY_ID' }
  if (!ROOT_KEY_ID.test(o.key_id)) return { ok: false, code: 'TRUST_ROOT.KEY_ID_INVALID' }
  if (canonicalEd25519Der(o.public_key) === null) return { ok: false, code: 'TRUST_ROOT.KEY_INVALID' }
  return { ok: true, key_id: o.key_id, public_key: o.public_key }
}

/**
 * Pure ACL evaluation of collected items [{path, owner, aces:[{sid, allow, rights, inherit_only}]}]: the owner must be an admin principal and no ACE that applies to the item may
 * grant a write-capable right to anyone else. Deny ACEs never widen access; inherit-only ACEs apply to children, which are items of their own. Same rule as infra/worker-code.mjs.
 * Review L-2: a record of the wrong shape is a problem (refused), never skipped.
 */
export function aclProblems(items, admins = ADMIN_SIDS) {
  const problems = []
  if (!Array.isArray(items) || !items.length) return ['ACL.NO_ITEMS']
  for (const it of items) {
    const malformed = aclRecordProblem(it); if (malformed !== null) { problems.push(malformed); continue }
    if (it?.reparse === true) problems.push(`ACL.REPARSE_POINT:${String(it?.path).slice(-120)}`)
    if (!admins.includes(it?.owner)) problems.push(`ACL.OWNER_NOT_ADMIN:${String(it?.path).slice(-120)}`)
    for (const a of Array.isArray(it?.aces) ? it.aces : []) {
      if (a?.allow !== true || a?.inherit_only === true) continue
      if ((Number(a.rights) & WRITE_MASK) !== 0 && !admins.includes(a.sid)) problems.push(`ACL.NON_ADMIN_WRITE:${a.sid}:${String(it.path).slice(-120)}`)
    }
  }
  return problems
}

/**
 * Windows ACL facts of each path in `paths` (not recursive), by SID, plus the SID of the account running this process. The paths travel in the environment (joined by `|`, which no
 * Windows path contains), never inside the command text. Review L-1 / L-2: every path and SYSTEMROOT must be a local drive-letter path (never UNC), and PowerShell runs with only its
 * system module directory on PSModulePath (no profile, no user module can replace Get-Acl or ConvertTo-Json). @returns {{user_sid:string, items:object[]}|null}
 */
export function collectAcl(paths) {
  if (!Array.isArray(paths) || !paths.length || paths.some((p) => typeof p !== 'string' || !DRIVE_PATH.test(p) || /[|\0]/.test(p))) return null
  const sysroot = process.env.SYSTEMROOT; if (typeof sysroot !== 'string' || !DRIVE_PATH.test(sysroot)) return null
  const script = "$ErrorActionPreference='Stop'; $sid=[System.Security.Principal.SecurityIdentifier]; " +
    "$items=@($env:DH3_ACL_TARGETS -split '\\|' | ForEach-Object { $i=Get-Item -LiteralPath $_ -Force; $a=Get-Acl -LiteralPath $i.FullName; [pscustomobject]@{ path=$i.FullName; " +
    "reparse=(($i.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -ne 0); owner=$a.GetOwner($sid).Value; " +
    "aces=@($a.GetAccessRules($true,$true,$sid) | ForEach-Object { [pscustomobject]@{ sid=$_.IdentityReference.Value; allow=($_.AccessControlType -eq 'Allow'); rights=[int64]$_.FileSystemRights; inherit_only=(($_.PropagationFlags -band 2) -ne 0) } }) } }); " +
    "[pscustomobject]@{ user_sid=[System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value; items=$items } | ConvertTo-Json -Depth 5 -Compress"
  const psHome = path.win32.join(sysroot, 'System32', 'WindowsPowerShell', 'v1.0')
  const r = spawnSync(path.win32.join(psHome, 'powershell.exe'), ['-NoProfile', '-NonInteractive', '-Command', script], { encoding: 'utf8', windowsHide: true, timeout: 120000, maxBuffer: 8 * 1024 * 1024,
    env: { SYSTEMROOT: sysroot, PSModulePath: path.win32.join(psHome, 'Modules'), DH3_ACL_TARGETS: paths.join('|') } })
  if (r.status !== 0) return null
  try {
    const j = JSON.parse(r.stdout.trim()); const items = Array.isArray(j?.items) ? j.items : j?.items ? [j.items] : []
    return typeof j?.user_sid === 'string' && items.length === paths.length ? { user_sid: j.user_sid, items: items.map((it) => ({ ...it, aces: Array.isArray(it.aces) ? it.aces : it.aces ? [it.aces] : [] })) } : null
  } catch { return null }
}

/** True when `p` resolves through no reparse point: its canonical real path equals the resolved path (case-insensitive on Windows). */
export function noReparsePoint(p) {
  try { const a = path.resolve(p); const b = realpathSync.native(p); return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b } catch { return false }
}

/** Where the owner installs the root (never a parameter: no caller chooses it). */
export const installedTrustRootPath = () => path.win32.join(process.env.ProgramFiles ?? 'C:\\Program Files', ...TRUST_ROOT_RELATIVE)

/** The owner-installed root, branded; or a fixed refusal code. Takes no argument: there is nothing a caller can choose. */
export function readInstalledTrustRoot() {
  const no = (code) => ({ ok: false, code })
  if (process.platform !== 'win32') return no('TRUST_ROOT.UNSUPPORTED_PLATFORM')
  const file = installedTrustRootPath()
  if (!DRIVE_PATH.test(file) || file.split(/[\\/]+/).some((s) => s === '.' || s === '..')) return no('TRUST_ROOT.PATH_INVALID') // review L-1: a local drive-letter path only (never UNC)
  const chain = [file, path.win32.dirname(file), path.win32.dirname(path.win32.dirname(file))] // owner-root.json, dh3-trust, PatelRep
  let st0; try { st0 = realpathSync.native(file) } catch (e) { return no(e?.code === 'ENOENT' ? 'TRUST_ROOT.NOT_INSTALLED' : 'TRUST_ROOT.UNREADABLE') }
  if (st0.toLowerCase() !== path.win32.resolve(file).toLowerCase()) return no('TRUST_ROOT.REPARSE_POINT')
  const acl = collectAcl(chain); if (acl === null) return no('TRUST_ROOT.ACL_UNREADABLE')
  if (!acl.items.every((it) => it?.reparse === false)) return no('TRUST_ROOT.REPARSE_POINT') // the collector's own attribute read, in addition to the real-path comparison
  const problems = aclProblems(acl.items); if (problems.length) return no(`TRUST_ROOT.ACL:${problems[0]}`.slice(0, 200))
  let text
  let fd; try { fd = openSync(file, 'r') } catch { return no('TRUST_ROOT.UNREADABLE') }
  try {
    const st = fstatSync(fd); if (!st.isFile()) return no('TRUST_ROOT.NOT_A_FILE')
    if (st.size > TRUST_ROOT_MAX_BYTES) return no('TRUST_ROOT.TOO_LARGE')
    const buf = Buffer.alloc(TRUST_ROOT_MAX_BYTES + 1); let n = 0
    for (;;) { const k = readSync(fd, buf, n, buf.length - n, n); if (k === 0) break; n += k; if (n > TRUST_ROOT_MAX_BYTES) return no('TRUST_ROOT.TOO_LARGE') }
    text = buf.subarray(0, n).toString('utf8')
  } catch { return no('TRUST_ROOT.UNREADABLE') } finally { closeSync(fd) }
  const p = parseTrustRootText(text); if (!p.ok) return p
  return { ok: true, root: branded(INSTALLED, p.key_id, p.public_key) }
}

/** TESTS ONLY (a static test refuses every other importer): a synthetic root under the separate test brand. Only a test- key id and a canonical Ed25519 key are accepted. */
export function testTrustRoot({ key_id, public_key } = {}) {
  if (typeof key_id !== 'string' || !TEST_KEY_ID.test(key_id)) throw Object.assign(new Error('TRUST_ROOT.TEST_ROOT_NEEDS_TEST_KEY_ID'), { code: 'TRUST_ROOT.TEST_ROOT_NEEDS_TEST_KEY_ID' })
  if (canonicalEd25519Der(public_key) === null) throw Object.assign(new Error('TRUST_ROOT.KEY_INVALID'), { code: 'TRUST_ROOT.KEY_INVALID' })
  return branded(TEST, key_id, public_key)
}
