// Developer Harness V3 (D3.4) — issuer key custody: generation, ACL plan, registration / rotation / revocation PROPOSALS, emergency deactivation.
//
// Ground rules (each enforced and tested):
//  * Private keys are generated into a key directory that is OUTSIDE every repository / candidate / worker path, created exclusively (wx) with owner-only mode.
//    On Windows, mode bits mean nothing, so the real control is the ACL PLAN below, applied by the owner ceremony to dedicated per-role accounts
//    (gate G-ISSUER-ACCOUNTS). Separate directories or role prompts under ONE OS account are NOT credential isolation and are never claimed to be.
//  * This module PROPOSES policy changes (new trusted_keys entries); it can never activate one. Key changes are root-of-trust: D3.2's diffPolicy classifies
//    them `root_of_trust` and automated promotion is impossible — the owner ceremony is the only path.
//  * Only the issuer process loads a private key (loadSigningKey). The orchestrator imports issuer-client.mjs only; a static test enforces that.
//  * No development key is ever registered as a real one: generated test keys carry a `test-` key_id prefix and `not_after` in the past of any real policy.
//  * P14 (Track 1 PR-2, security review M3 / L3): a key id is validated wherever it names a file (privatePath, deactivationMarker, loadSigningKey; never a Windows device name). A REAL
//    key is written only into a key directory the owner ceremony already PREPARED (aclPlan phase `prepare`, run elevated): it must exist (never created here), be EMPTY (one key per
//    directory), resolve through no reparse point (junction, link) on any ancestor, and its ACL and every ancestor's ACL are verified BEFORE the key is written — the directory owned by
//    an administrative principal and accessible to nobody but administrators and the account generating the key, every ancestor writable (renamable) by administrators only. After
//    generation the ceremony SEALS it (phase `seal`): Administrators own the directory and the key file and the issuer keeps READ only, so it can neither delete the owner's deactivation
//    marker nor undo an emergency deactivation. Every icacls command acts on links themselves (/L) with no wildcard and no recursion, and the owner verifies the directory's exact
//    contents mid-seal (review H-1). The plan grants the controller nothing (an IPC directory grant is refused: issuers serve through the policy-pinned pipe helper).
import { createPrivateKey, generateKeyPairSync, randomBytes } from 'node:crypto'
import { closeSync, existsSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, realpathSync, renameSync, writeSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { IDENTITIES } from '../../authority/contract.mjs'
import { validateTrustedKeys } from '../../authority/contract.mjs'
import { diffPolicy } from '../../authority/policy-version.mjs'
import { ADMIN_SIDS, aclProblems, aclRecordProblem, collectAcl, noReparsePoint } from '../../authority/trust-root.mjs'

export const ISSUING_IDENTITIES = Object.freeze(['orchestrator', 'independent_reviewer', 'security_reviewer', 'delivery_verifier', 'trusted_publisher', 'merger', 'production_releaser', 'recovery', 'task_ingress', 'owner', 'policy_promoter'])
const KEY_ID = /^[a-z][a-z0-9._-]{2,63}$/
/** Review L-4: Windows reserved device names (`con`, `nul`, `com1`, `lpt9`, also with an extension: `con.x`) never name a key file. */
const RESERVED_DEVICE = /^(?:con|prn|aux|nul|com\d|lpt\d)$/
export const keyIdOk = (k) => typeof k === 'string' && KEY_ID.test(k) && !RESERVED_DEVICE.test(k.split('.')[0])
const badKeyId = () => Object.assign(new TypeError('KEY.BAD_KEY_ID'), { code: 'KEY.BAD_KEY_ID' })

const real = (p) => { try { return realpathSync(p) } catch { return path.resolve(p) } }
/** A key directory must not be, contain, or live under any forbidden root (repo, worktrees, worker area). */
export function assertOutside(dir, forbiddenRoots) {
  const d = real(dir).toLowerCase()
  for (const r of forbiddenRoots) {
    const x = real(r).toLowerCase()
    if (d === x || d.startsWith(x + path.sep) || x.startsWith(d + path.sep)) return { ok: false, code: 'KEY.DIRECTORY_INSIDE_FORBIDDEN_ROOT', root: r }
  }
  return { ok: true }
}

/** L3: the key id is validated before it names a file (no separator, no traversal, no other spelling); an invalid id throws KEY.BAD_KEY_ID. */
export const privatePath = (keyDir, keyId) => { if (!keyIdOk(keyId)) throw badKeyId(); return path.join(keyDir, `${keyId}.pem`) }
export const deactivationMarker = (keyDir, keyId) => { if (!keyIdOk(keyId)) throw badKeyId(); return path.join(keyDir, `${keyId}.deactivated`) }

/**
 * M3 (+ review M-1): pure evaluation of a PREPARED real-key directory's ACL facts ([{path, reparse, owner, aces:[{sid, allow, rights, inherit_only}]}]): items[0] is the key directory, the
 * rest are its ANCESTORS up to (not including) the volume root. The key directory: no reparse point, owned by an administrative principal, and every allow ACE — inherit-only ones
 * included, they reach the key file — names an administrative principal or `issuerSid` (the account generating the key). Every ancestor: the trust-root rule (aclProblems: owner admin, no
 * non-admin write-capable right, which includes delete and change-permission rights), so no non-administrator can rename or replace any directory on the path while the key is written.
 * Deny ACEs (the controller deny) never widen access. A record of the wrong shape is refused. @returns {string[]} problems (empty = acceptable)
 */
export function keyDirAclProblems(items, issuerSid, admins = ADMIN_SIDS) {
  if (!Array.isArray(items) || !items.length) return ['ACL.NO_ITEMS']
  if (typeof issuerSid !== 'string' || !/^S-1-5-21-\d{1,10}-\d{1,10}-\d{1,10}-\d{1,10}$/.test(issuerSid)) return ['ACL.NO_ISSUER_SID']
  const problems = []
  const [dir, ...ancestors] = items
  for (const it of [dir]) {
    const malformed = aclRecordProblem(it); if (malformed !== null) { problems.push(malformed); continue }
    if (it?.reparse !== false) problems.push(`ACL.REPARSE_POINT:${String(it?.path).slice(-120)}`)
    if (!admins.includes(it?.owner)) problems.push(`ACL.OWNER_NOT_ADMIN:${String(it?.path).slice(-120)}`)
    for (const a of Array.isArray(it?.aces) ? it.aces : []) if (a?.allow === true && !admins.includes(a.sid) && a.sid !== issuerSid) problems.push(`ACL.FOREIGN_ACCESS:${a.sid}:${String(it.path).slice(-120)}`)
  }
  if (ancestors.length) problems.push(...aclProblems(ancestors, admins).map((p) => `ANCESTOR.${p}`))
  return problems
}
/** The key directory and its ancestors up to (not including) the volume root, in that order. */
export function keyDirChain(keyDir) {
  const out = [path.win32.resolve(keyDir)]
  for (let up = path.win32.dirname(out[0]); up !== path.win32.dirname(up); up = path.win32.dirname(up)) out.push(up)
  return out
}
/** The ACL facts of a key directory and its ancestors (Windows). */
export const collectKeyDirAcl = (keyDir) => collectAcl(keyDirChain(keyDir))
/** Review M-1 / H-1: the key directory is a plain directory (not a link, junction or other reparse point, none on any ancestor either) and EMPTY. @returns {string|null} */
function plainEmptyDirProblem(keyDir) {
  let st; try { st = lstatSync(keyDir) } catch { return 'KEY.DIRECTORY_NOT_PREPARED' } // never created here: the ceremony prepares it (aclPlan phase prepare)
  if (st.isSymbolicLink() || !st.isDirectory()) return 'KEY.DIRECTORY_NOT_A_DIRECTORY'
  if (!noReparsePoint(keyDir)) return 'KEY.DIRECTORY_REPARSE_POINT'
  let entries; try { entries = readdirSync(keyDir) } catch { return 'KEY.DIRECTORY_UNREADABLE' }
  return entries.length ? 'KEY.DIRECTORY_NOT_EMPTY' : null
}
/**
 * Review H-1: the owner runs this (elevated) IMMEDIATELY BEFORE the prepare commands of aclPlan: a plain, empty directory reached through no reparse point. @returns {string[]} problems
 */
export const prepareCheckProblems = (keyDir) => { const p = plainEmptyDirProblem(keyDir); return p === null ? [] : [p] }
/**
 * Review H-1: the owner runs this (elevated) in the MIDDLE of the seal — after the issuer was made read-only and Administrators own the directory and the key file, before the key file's
 * ACL is reset: the directory (no reparse point on its path) holds exactly ONE entry, `<keyId>.pem`, a regular file (never a link, junction or other reparse point) with exactly one hard
 * link. Anything else (a planted junction or link, a second file, a hard link to another key) stops the seal for the owner to investigate. @returns {string[]} problems
 */
export function sealCheckProblems(keyDir, keyId) {
  if (!keyIdOk(keyId)) return ['KEY.BAD_KEY_ID']
  let st; try { st = lstatSync(keyDir) } catch { return ['KEY.DIRECTORY_MISSING'] }
  if (st.isSymbolicLink() || !st.isDirectory() || !noReparsePoint(keyDir)) return ['KEY.DIRECTORY_REPARSE_POINT']
  let entries; try { entries = readdirSync(keyDir) } catch { return ['KEY.DIRECTORY_UNREADABLE'] }
  if (entries.length !== 1 || entries[0] !== `${keyId}.pem`) return [`KEY.SEAL_UNEXPECTED_ENTRIES:${entries.slice(0, 5).join(',').slice(0, 160)}`]
  const f = path.join(keyDir, `${keyId}.pem`); let fs; try { fs = lstatSync(f) } catch { return ['KEY.SEAL_KEY_MISSING'] }
  if (fs.isSymbolicLink() || !fs.isFile() || !noReparsePoint(f)) return ['KEY.SEAL_KEY_NOT_A_REGULAR_FILE']
  return fs.nlink === 1 ? [] : ['KEY.SEAL_KEY_HARD_LINKED']
}
/** M3: the refusal code for a real-key directory that is not exactly a prepared one, or null. Nothing is created or changed. */
function realKeyDirProblem(keyDir, keyDirAcl) {
  const plain = plainEmptyDirProblem(keyDir); if (plain !== null) return plain // a plain, EMPTY directory, no reparse point on its path (the canonical real path covers every ancestor)
  let facts; try { facts = keyDirAcl(keyDir) } catch { facts = null }
  if (facts === null || typeof facts !== 'object') return 'KEY.DIRECTORY_ACL_UNREADABLE'
  const p = keyDirAclProblems(facts.items, facts.user_sid); return p.length ? `KEY.DIRECTORY_ACL:${p[0]}`.slice(0, 200) : null
}

/**
 * @returns {{ok:true, entry:{key_id:string, identity:string, alg:'ed25519', public_key:string, not_before:string, not_after:string}}|{ok:false, code:string}}
 * The entry is the PUBLIC half only: it is what the owner ceremony adds to the policy bundle. The private half never leaves `keyDir`. A TEST key (test- id) may create its directory; a
 * REAL key needs a prepared directory whose ACL passes BEFORE anything is written (Windows only; `keyDirAcl` reads the facts, injected by tests only).
 */
export function generateIssuerKey({ identity, keyId, keyDir, forbiddenRoots = [], notBefore, notAfter, test = false, platform = process.platform, keyDirAcl = collectKeyDirAcl }) {
  if (!ISSUING_IDENTITIES.includes(identity) || !IDENTITIES.includes(identity)) return { ok: false, code: 'KEY.IDENTITY_NOT_AN_ISSUER' }
  if (identity === 'implementer') return { ok: false, code: 'KEY.IMPLEMENTER_MAY_NOT_HOLD_A_KEY' }
  if (!keyIdOk(keyId) || (test && !keyId.startsWith('test-')) || (!test && keyId.startsWith('test-'))) return { ok: false, code: 'KEY.BAD_KEY_ID_OR_TEST_PREFIX' }
  if (!(Date.parse(notAfter) > Date.parse(notBefore))) return { ok: false, code: 'KEY.BAD_VALIDITY_WINDOW' }
  const out = assertOutside(keyDir, forbiddenRoots)
  if (!out.ok) return out
  if (test) mkdirSync(keyDir, { recursive: true, mode: 0o700 })
  else {
    if (platform !== 'win32') return { ok: false, code: 'KEY.REAL_KEY_REQUIRES_WINDOWS' }
    const bad = realKeyDirProblem(keyDir, keyDirAcl); if (bad !== null) return { ok: false, code: bad } // M3: verified BEFORE the key is written
  }
  const file = privatePath(keyDir, keyId)
  if (existsSync(file) || existsSync(`${file}.revoked`)) return { ok: false, code: 'KEY.ALREADY_EXISTS' }
  const { publicKey, privateKey } = generateKeyPairSync('ed25519')
  const fd = openSync(file, 'wx', 0o600)
  try { writeSync(fd, privateKey.export({ type: 'pkcs8', format: 'pem' })); fsyncSync(fd) } finally { closeSync(fd) }
  return { ok: true, entry: { key_id: keyId, identity, alg: 'ed25519', public_key: publicKey.export({ type: 'spki', format: 'der' }).toString('base64'), not_before: notBefore, not_after: notAfter } }
}

/** ISSUER PROCESS ONLY. Refuses when the key was deactivated (checked on EVERY call, not once at start-up). */
export function loadSigningKey(keyDir, keyId) {
  if (!keyIdOk(keyId)) return { ok: false, code: 'KEY.BAD_KEY_ID' } // L3: before the id names any file
  if (existsSync(deactivationMarker(keyDir, keyId))) return { ok: false, code: 'KEY.DEACTIVATED' }
  const file = privatePath(keyDir, keyId)
  if (!existsSync(file)) return { ok: false, code: 'KEY.NOT_FOUND' }
  try { return { ok: true, key: createPrivateKey(readFileSync(file)) } } catch { return { ok: false, code: 'KEY.UNREADABLE' } }
}

/** Emergency deactivation: marker first (stops signing immediately, even in a running issuer), then the key file is renamed out of the loadable name. Idempotent. */
export function emergencyDeactivate(keyDir, keyId, { reason = 'unspecified', now = Date.now() } = {}) {
  if (!KEY_ID.test(keyId ?? '')) return { ok: false, code: 'KEY.BAD_KEY_ID' }
  try {
    writeFileSync(deactivationMarker(keyDir, keyId), JSON.stringify({ key_id: keyId, reason: String(reason).slice(0, 200), at: new Date(now).toISOString() }), { mode: 0o600 })
    const file = privatePath(keyDir, keyId)
    if (existsSync(file)) renameSync(file, `${file}.revoked.${randomBytes(4).toString('hex')}`)
    return { ok: true }
  } catch (e) { return { ok: false, code: `KEY.DEACTIVATION_FAILED:${e.code ?? 'ERR'}` } } // e.g. EACCES when the ACL excludes the caller: reported, never thrown
}

// ---------------------------------------------------------------- policy proposals (root-of-trust: owner ceremony only)
const withKeys = (bundle, keys) => ({ ...bundle, trusted_keys: keys, parent_revision: null })
function propose(active, nextKeys) {
  const proposed = withKeys(active, nextKeys)
  const problems = validateTrustedKeys(nextKeys, active.contract)
  const diff = problems.length ? null : diffPolicy({ contract: active.contract, trusted_keys: active.trusted_keys }, { contract: proposed.contract, trusted_keys: proposed.trusted_keys })
  return { ok: problems.length === 0, problems, proposed_bundle: proposed, diff, automated_promotion_possible: false, requires: 'owner root-of-trust ceremony (04-policy-bootstrap-and-promotion.md)' }
}
export function proposeKeyRegistration(activeBundle, entry) {
  if (activeBundle.trusted_keys[entry.key_id]) return { ok: false, problems: ['KEY.ID_ALREADY_REGISTERED'], automated_promotion_possible: false }
  const { key_id, ...rest } = entry
  return propose(activeBundle, { ...activeBundle.trusted_keys, [key_id]: rest })
}
/** Rotation = register the new key with an overlapping window and shorten the old key's `not_after` to the cut-over. Evidence signed after the cut-over by the old key stops verifying. */
export function proposeKeyRotation(activeBundle, { oldKeyId, newEntry, cutoverIso }) {
  const old = activeBundle.trusted_keys[oldKeyId]
  if (!old) return { ok: false, problems: ['KEY.OLD_KEY_UNKNOWN'], automated_promotion_possible: false }
  if (old.identity !== newEntry.identity) return { ok: false, problems: ['KEY.IDENTITY_MISMATCH'], automated_promotion_possible: false }
  const keys = { ...activeBundle.trusted_keys, [oldKeyId]: { ...old, not_after: cutoverIso } }
  const { key_id, ...rest } = newEntry
  keys[key_id] = rest
  return propose(activeBundle, keys)
}
/** Revocation removes the entry: nothing signed by it verifies afterwards, including evidence issued earlier (the conservative choice). */
export function proposeKeyRevocation(activeBundle, keyId) {
  if (!activeBundle.trusted_keys[keyId]) return { ok: false, problems: ['KEY.UNKNOWN'], automated_promotion_possible: false }
  const keys = { ...activeBundle.trusted_keys }; delete keys[keyId]
  return propose(activeBundle, keys)
}

/**
 * The ACL plan the owner ceremony applies to ONE issuer key (one key per directory), in two phases (P14, review M3), from an elevated prompt, as ordered STEPS: `{run: argv}` is an icacls
 * command, `{verify}` is a check the owner runs at exactly that point (prepareCheckProblems / sealCheckProblems, e.g. through ops/custody/issuer-keygen.mjs) and stops on any problem.
 *   prepare  (the owner creates the EMPTY directory itself under an administrator-only parent chain, e.g. %ProgramFiles%\PatelRep\dh3-keys\<account>) verify: a plain, empty directory;
 *            Administrators own it; inheritance removed; SYSTEM and Administrators full control; the issuer account MODIFY (it generates its own key there, running as itself); the
 *            controller account DENIED read, write and execute. generateIssuerKey verifies this state (and every ancestor) before it writes.
 *   seal     (after the key exists; NO process of the issuer account may be running: an open handle keeps the access it was opened with) the issuer keeps READ only, so it can add nothing;
 *            Administrators own the directory and then the key file; verify: exactly `<keyId>.pem`, a regular file with one hard link, nothing else; the key file's ACL is reset to
 *            inherit (removing anything the issuer added while it owned the file); the controller deny is re-asserted. Afterwards the issuer can load its key but can no longer delete or
 *            rename anything, so the owner's deactivation marker (emergencyDeactivate, run by the owner) stays.
 * Review H-1: every command carries /L (it acts on a link itself, never on its target), and no command uses a wildcard or /T: a junction the issuer planted in its own directory can never
 * redirect the elevated owner's commands to another directory. The controller gets no grant at all: an IPC directory is refused (ACL.IPC_DIR_RETIRED; issuers serve only through the
 * policy-pinned native pipe helper). Groups are named by SID (`*S-1-5-32-544` Administrators, `*S-1-5-18` SYSTEM), never by a localized name. The directory is a plain local drive path
 * of letters, digits, space and `._()-` only (review L-5: nothing a shell could expand). This module returns steps; it never runs them. Tests prove the plan's shape, NOT that Windows
 * enforced it (gate G-ISSUER-ACCOUNTS).
 */
export const ACL_PHASES = Object.freeze(['prepare', 'seal'])
const KEY_DIR = /^[A-Za-z]:\\(?:[A-Za-z0-9 ._()-]+\\)*[A-Za-z0-9 ._()-]+$/
export function aclPlan({ keyDir, keyId, issuerAccount, controllerAccount, phase, ...rest } = {}) {
  if (Object.hasOwn(rest, 'ipcDir')) return { ok: false, code: 'ACL.IPC_DIR_RETIRED' }
  if (Object.keys(rest).length) return { ok: false, code: 'ACL.UNKNOWN_OPTION' }
  if (!ACL_PHASES.includes(phase)) return { ok: false, code: 'ACL.PHASE_REQUIRED' }
  if (typeof keyDir !== 'string' || keyDir.length > 240 || !KEY_DIR.test(keyDir) || keyDir.slice(3).split('\\').some((s) => s === '.' || s === '..' || /[. ]$/.test(s))) return { ok: false, code: 'ACL.BAD_DIRECTORY' }
  if (!keyIdOk(keyId)) return { ok: false, code: 'ACL.BAD_KEY_ID' }
  for (const a of [issuerAccount, controllerAccount]) if (!/^[A-Za-z0-9._\\-]{1,64}$/.test(a ?? '')) return { ok: false, code: 'ACL.BAD_ACCOUNT' }
  if (issuerAccount.toLowerCase() === controllerAccount.toLowerCase()) return { ok: false, code: 'ACL.ISSUER_AND_CONTROLLER_MUST_DIFFER' }
  const q = (s) => `"${s}"`; const keyFile = path.win32.join(keyDir, `${keyId}.pem`)
  const deny = { run: ['icacls', q(keyDir), '/deny', `${controllerAccount}:(OI)(CI)(R,W,X)`, '/L'] }
  if (phase === 'prepare') {
    return { ok: true, phase, steps: [
      { verify: 'prepare', key_dir: keyDir },
      { run: ['icacls', q(keyDir), '/setowner', '*S-1-5-32-544', '/L'] },
      { run: ['icacls', q(keyDir), '/inheritance:r', '/L'] },
      { run: ['icacls', q(keyDir), '/grant:r', '*S-1-5-18:(OI)(CI)F', '*S-1-5-32-544:(OI)(CI)F', `${issuerAccount}:(OI)(CI)M`, '/L'] },
      deny,
    ], note: 'PREPARE: create the empty directory yourself (elevated) under an administrator-only parent chain, run the verify step, then the commands; then generate the key AS the issuer account (ops/custody/issuer-keygen.mjs); then the SEAL phase. Check each phase with `icacls <dir>`; the harness cannot prove Windows enforced it.' }
  }
  return { ok: true, phase, steps: [
    { run: ['icacls', q(keyDir), '/grant:r', `${issuerAccount}:(OI)(CI)R`, '/L'] },
    { run: ['icacls', q(keyDir), '/setowner', '*S-1-5-32-544', '/L'] },
    { run: ['icacls', q(keyFile), '/setowner', '*S-1-5-32-544', '/L'] },
    { verify: 'seal', key_dir: keyDir, key_id: keyId },
    { run: ['icacls', q(keyFile), '/reset', '/L'] },
    deny,
  ], note: 'SEAL: stop every process of the issuer account first; run the steps in order, elevated, and stop at a failed verify step. Afterwards the issuer reads its key and cannot delete or rename anything in the directory. Check with `icacls <dir>` and `icacls <key file>`; the harness cannot prove Windows enforced it.' }
}
