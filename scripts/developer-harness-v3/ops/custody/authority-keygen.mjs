// Developer Harness V3 (update B, part 2; review M-6): KEY GENERATION FOR THE THREE LIVE AUTHORITIES (generation, restore admission, revocation). AUTHORITY CODE: it is pinned with the closure and reviewed like
// orchestrator/issuer/key-custody.mjs, whose checks it uses. That module generates keys for evidence ISSUERS only (an identity of the contract); an authority is not an issuer and has no trusted_keys entry.
//
//   node authority-keygen.mjs generate --role generation|restore_admission|revocation --key-id <id> --key-dir <dir>
//
// WHERE IT RUNS: on the host, AS THE ACCOUNT OF THAT ROLE (custody.mjs ROLE_ACCOUNTS: dh3-iss-generation, dh3-iss-restore, dh3-iss-revocation), in a key directory the owner prepared. The ceremony around it is the
// one of the issuer keys, with the same commands, which work for any key directory: issuer-keygen.mjs `plan --phase prepare`, `check-prepare`, this tool, then `plan --phase seal` and `check-seal`.
//
// WHAT IT REFUSES, all BEFORE a key exists: any other role; a test- or invalid key id; a directory inside a git repository or this code tree; another platform than Windows; a directory that is missing, not empty or
// reached through a link; a directory whose ACL is not the prepared one; an account that is not the role's own local account (from the process token, never from the environment). No option replaces or skips a check.
//
// WHAT IT PRINTS: on STDOUT the public half only, as the fragment of the policy's live_authority for that role: one file of the input folder `authority-keys\` of infra/policy-bundle.mjs. On stderr the fingerprint and
// the next steps. The private key is written only into the key directory. It registers nothing: a key takes effect only in a policy the owner signs.
//
// NOT SUPPORTED: rotation. A new authority key needs a new directory and a new signed policy, and for the generation and restore authorities also a decision about what the old key attested.
import { generateKeyPairSync } from 'node:crypto'
import { closeSync, fsyncSync, openSync, writeSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { trustRootFingerprint } from '../../authority/trust-root.mjs'
import { runPowerShell } from '../../infra/accounts.mjs'
import { assertOutside, collectKeyDirAcl, keyDirAclProblems, keyIdOk, prepareCheckProblems, privatePath } from '../../orchestrator/issuer/key-custody.mjs'
import { ROLE_ACCOUNTS } from '../../orchestrator/live/custody.mjs'
import { gitRepositoryRoot, parseArgs } from './issuer-keygen.mjs'

/** Fixed exit codes. 0 is the ONLY success. */
export const EXIT = Object.freeze({ OK: 0, USAGE: 2, REFUSED: 3, IO: 7 })
/** role -> the one account that may hold its key, and the shape the contract gives that key in live_authority */
export const AUTHORITY_ROLES = Object.freeze({
  generation: { account: ROLE_ACCOUNTS.issuer_generation, fragment: (key) => ({ generation_authority: key }) },
  restore_admission: { account: ROLE_ACCOUNTS.issuer_restore_admission, fragment: (key) => ({ restore_admission_authority: key }) },
  revocation: { account: ROLE_ACCOUNTS.issuer_revocation, fragment: (key) => ({ revocation_authority: { keys: [key] } }) },
})
const V3_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const WHO_SCRIPT = "$ErrorActionPreference='Stop'; $u=[System.Security.Principal.WindowsIdentity]::GetCurrent().User; " +
  '[pscustomobject]@{ sid=$u.Value; name=$u.Translate([System.Security.Principal.NTAccount]).Value; machine=[Environment]::MachineName } | ConvertTo-Json -Compress'
/** The account of this process, from its token: {sid, name: 'MACHINE\\account', machine}, or null. */
export function runningAccount() { const t = runPowerShell(WHO_SCRIPT, {}); return t === null ? null : JSON.parse(t) }

const attempt = (f) => { try { return f() ?? null } catch { return null } }

/**
 * @param {{role:string, keyId:string, keyDir:string, forbiddenRoots?:string[], platform?:string, account?:Function, keyDirAcl?:Function}} o  platform, account and keyDirAcl are test seams
 * @returns {{ok:true, fragment:object, spki:string}|{ok:false, code:string}} the public half only
 */
export function generateAuthorityKey({ role, keyId, keyDir, forbiddenRoots = [], platform = process.platform, account = runningAccount, keyDirAcl = collectKeyDirAcl }) {
  const no = (code) => ({ ok: false, code: code.slice(0, 200) })
  if (!Object.hasOwn(AUTHORITY_ROLES, role)) return no('KEY.ROLE_NOT_AN_AUTHORITY')
  if (!keyIdOk(keyId) || keyId.startsWith('test-')) return no('KEY.BAD_KEY_ID_OR_TEST_PREFIX')
  const outside = assertOutside(keyDir, forbiddenRoots); if (!outside.ok) return no(outside.code)
  if (platform !== 'win32') return no('KEY.REAL_KEY_REQUIRES_WINDOWS')
  const notPrepared = prepareCheckProblems(keyDir); if (notPrepared.length) return no(notPrepared[0])
  const facts = attempt(() => keyDirAcl(keyDir)); if (facts === null) return no('KEY.DIRECTORY_ACL_UNREADABLE')
  const acl = keyDirAclProblems(facts.items, facts.user_sid); if (acl.length) return no(`KEY.DIRECTORY_ACL:${acl[0]}`)
  // the ACL facts name the running account by SID; the name must belong to the SAME SID and be the role's account on THIS machine
  const who = attempt(account); if (who === null || who.sid !== facts.user_sid || typeof who.name !== 'string' || typeof who.machine !== 'string' || who.machine === '') return no('KEY.ACCOUNT_UNKNOWN')
  if (who.name.toLowerCase() !== `${who.machine}\\${AUTHORITY_ROLES[role].account}`.toLowerCase()) return no('KEY.NOT_THE_ACCOUNT_OF_THIS_ROLE')

  const { publicKey, privateKey } = generateKeyPairSync('ed25519')
  try {
    const fd = openSync(privatePath(keyDir, keyId), 'wx', 0o600)
    try { writeSync(fd, privateKey.export({ type: 'pkcs8', format: 'pem' })); fsyncSync(fd) } finally { closeSync(fd) }
  } catch (e) { return no(`KEY.WRITE_FAILED:${e.code ?? 'ERR'}`) } // an incomplete file stays: the directory is then not empty and every later run refuses until the owner looks
  const spki = publicKey.export({ type: 'spki', format: 'der' }).toString('base64')
  return { ok: true, fragment: AUTHORITY_ROLES[role].fragment({ key_id: keyId, spki }), spki }
}

/**
 * @param {{argv:string[], stdout:{write:Function}, stderr:{write:Function}}} io
 * @param {object} seams  tests only: the program passes none and no argument reaches it
 * @returns {number} the exit code
 */
export function run({ argv, stdout, stderr }, seams = {}) {
  const say = (s) => stderr.write(`${s}\n`)
  const refuse = (code, exit) => { say(`REFUSED AUTHORITY_KEYGEN.${code}`); return exit }
  const o = Array.isArray(argv) && argv[0] === 'generate' ? parseArgs(argv.slice(1), ['--role', '--key-id', '--key-dir']) : null
  if (o === null || o['--key-dir'].includes('\0') || !path.isAbsolute(o['--key-dir'])) return refuse('USAGE', EXIT.USAGE)
  const [role, keyId, keyDir] = [o['--role'], o['--key-id'], o['--key-dir']]
  if (gitRepositoryRoot(keyDir) !== null) return refuse('KEY_DIR_IN_REPOSITORY', EXIT.REFUSED) // a private key never lives in a repository
  const r = generateAuthorityKey({ role, keyId, keyDir, forbiddenRoots: [gitRepositoryRoot(V3_ROOT) ?? V3_ROOT], ...seams })
  if (!r.ok) return refuse(r.code, EXIT.REFUSED)
  stdout.write(`${JSON.stringify(r.fragment, null, 2)}\n`)
  say(`KEY FINGERPRINT ${trustRootFingerprint(r.spki) ?? 'unknown'} (sha256 of the DER public key)`)
  say(`GENERATED ${keyId} for the ${role} authority (${AUTHORITY_ROLES[role].account})`)
  say('NEXT 1: from an elevated shell run the SEAL plan (issuer-keygen.mjs `plan --phase seal ...`) for this key directory, with no process of this account running.')
  say(`NEXT 2: save the entry above as authority-keys\\${role}.json in the input folder of policy-bundle.mjs (in Windows PowerShell: | Out-File -Encoding utf8).`)
  say('It takes effect only in a policy the owner signs and installs; this tool registers nothing.')
  return EXIT.OK
}

// Run only when executed as a program, so importing this module (for tests of `run`) has no effect.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try { process.exitCode = run({ argv: process.argv.slice(2), stdout: process.stdout, stderr: process.stderr }) } catch { process.stderr.write('REFUSED AUTHORITY_KEYGEN.INTERNAL\n'); process.exitCode = EXIT.IO }
}
