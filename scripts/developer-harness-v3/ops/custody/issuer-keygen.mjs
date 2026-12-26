// Developer Harness V3 (Track 1 PR-2, P14; review M3, H-1) — the HOST CUSTODY CLI: key-directory ceremony helper and issuer key generation. One file, five subcommands (the first argument is
// required; there is no default and no old unprefixed form):
//
//   node issuer-keygen.mjs plan --phase prepare|seal --key-dir <dir> --key-id <id> --issuer-account <name> --controller-account <name>
//   node issuer-keygen.mjs check-prepare --key-dir <dir>
//   node issuer-keygen.mjs check-seal --key-dir <dir> --key-id <id>
//   node issuer-keygen.mjs generate --identity <id> --key-id <id> --key-dir <dir> --not-before <iso> --not-after <iso>
//   node issuer-keygen.mjs installed-root
//
// WHERE EACH RUNS
//   plan, check-prepare, check-seal   by the OWNER, in an ELEVATED shell on the host, at the points the plan names.
//   generate                          AS THE ISSUER ACCOUNT that will own the key (the account the prepare phase granted MODIFY), from a shell of that account. Never as the controller account,
//                                     never inside a worker or candidate environment, never inside a git repository.
//   installed-root                    on the host, after the owner installed the root (see policy-cli.mjs root-keygen): shows the root the consumers will read, so the owner can compare its
//                                     fingerprint with the one printed on the signing device.
//
// WHAT EACH DOES
//   plan             prints, as numbered lines, the steps aclPlan returns for the phase, in order: every run step as ONE copy-pasteable command line (the argv exactly as returned, the directory
//                    already quoted) and every verify step as the exact `node <this file> check-prepare|check-seal ...` command to run at that point. A refused plan prints a REFUSED line.
//                    It prints nothing it does not compute and runs nothing.
//   check-prepare    prepareCheckProblems: the directory is plain (no link or junction on its path) and EMPTY. `OK` and exit 0 only when there is no problem; otherwise each problem and a STOP line.
//   check-seal       sealCheckProblems: exactly `<id>.pem`, a regular file with one hard link, nothing else. `OK` or each problem and a STOP line.
//   generate         refuses a key directory inside any git repository and passes the repository this tool lives in as a forbidden root; then calls generateIssuerKey({..., test: false}) with its
//                    DEFAULT ACL check (no option, flag or environment value replaces or skips it). generateIssuerKey refuses a test- id, a directory that was not prepared (it never creates one), a
//                    reparse point, a directory whose ACL is not exactly the prepared one, and a non-Windows platform. The private key is written only into that directory. It prints on STDOUT
//                    the trusted_keys entry `{<key_id>: {identity, alg, public_key, not_before, not_after}}` (public half only: what the owner adds to the next policy and signs) and, on stderr,
//                    the key fingerprint and the next steps.
//   installed-root   readInstalledTrustRoot(): prints `OK`, the key id and the fingerprint of the installed owner root, or the refusal code (exit non-zero).
//
// WHAT IT NEVER DOES: run icacls or any other command itself, create a directory, change an ACL, touch the network, accept a private key or passphrase, register or activate a key (that is
// the owner's signed policy), or print private material. Human text goes to STDERR; stdout carries only the data of the subcommand (plan lines, OK, the trusted_keys entry, the root facts).
import { existsSync, realpathSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { v } from '../../lib/canonical.mjs'
import { readInstalledTrustRoot, trustRootFingerprint } from '../../authority/trust-root.mjs'
import { aclPlan, generateIssuerKey, prepareCheckProblems, sealCheckProblems } from '../../orchestrator/issuer/key-custody.mjs'

/** Fixed exit codes. 0 is the ONLY success. */
export const EXIT = Object.freeze({ OK: 0, USAGE: 2, REFUSED: 3, IO: 7 })
const SUBCOMMANDS = Object.freeze({
  plan: ['--phase', '--key-dir', '--key-id', '--issuer-account', '--controller-account'],
  'check-prepare': ['--key-dir'],
  'check-seal': ['--key-dir', '--key-id'],
  generate: ['--identity', '--key-id', '--key-dir', '--not-before', '--not-after'],
  'installed-root': [],
})
const SELF = fileURLToPath(import.meta.url)

/** Every required option exactly once, no other option, no positional, no empty value. @returns {object|null} */
export function parseArgs(argv, required) {
  const o = {}
  for (let i = 0; i < argv.length; i += 2) {
    const k = argv[i]; const val = argv[i + 1]
    if (!required.includes(k) || typeof val !== 'string' || val === '' || val.startsWith('--') || Object.hasOwn(o, k)) return null
    o[k] = val
  }
  return required.every((k) => Object.hasOwn(o, k)) ? o : null
}
/** The root of the git repository holding `start` (the nearest existing ancestor of it), or null. Resolved through symbolic links. */
export function gitRepositoryRoot(start) {
  let cur = path.resolve(start)
  for (;;) { try { cur = realpathSync(cur); break } catch { const up = path.dirname(cur); if (up === cur) return null; cur = up } }
  for (;;) {
    if (existsSync(path.join(cur, '.git'))) return cur
    const up = path.dirname(cur); if (up === cur) return null
    cur = up
  }
}

/**
 * @param {{argv:string[], stdout:{write:Function}, stderr:{write:Function}}} io  argv[0] is the subcommand
 * @returns {Promise<number>} the exit code
 */
export async function run({ argv, stdout, stderr }) {
  const say = (s) => stderr.write(`${s}\n`)
  const data = (s) => stdout.write(`${s}\n`)
  const refuse = (code, exit) => { say(`REFUSED ISSUER_KEYGEN.${code}`); return exit }
  if (!Array.isArray(argv) || argv.some((a) => typeof a !== 'string') || !Object.hasOwn(SUBCOMMANDS, argv[0] ?? '')) return refuse('USAGE', EXIT.USAGE)
  const sub = argv[0]; const o = parseArgs(argv.slice(1), SUBCOMMANDS[sub]); if (o === null) return refuse('USAGE', EXIT.USAGE)
  const dir = o['--key-dir']
  if (dir !== undefined && (dir.includes('\0') || (sub !== 'plan' && !path.isAbsolute(dir)))) return refuse('USAGE', EXIT.USAGE) // plan is pure text: aclPlan itself accepts only a plain local drive path

  if (sub === 'plan') {
    const plan = aclPlan({ keyDir: dir, keyId: o['--key-id'], issuerAccount: o['--issuer-account'], controllerAccount: o['--controller-account'], phase: o['--phase'] })
    if (!plan.ok) return refuse(plan.code, EXIT.REFUSED)
    say(`PLAN ${plan.phase.toUpperCase()}: run the numbered lines IN ORDER, from an elevated shell, and stop at the first failure. Nothing here has been run.`)
    plan.steps.forEach((s, i) => {
      if (Array.isArray(s.run)) data(`${i + 1}. ${s.run.join(' ')}`)
      else if (s.verify === 'prepare') data(`${i + 1}. node "${SELF}" check-prepare --key-dir "${s.key_dir}"`)
      else if (s.verify === 'seal') data(`${i + 1}. node "${SELF}" check-seal --key-dir "${s.key_dir}" --key-id ${s.key_id}`)
      else data(`${i + 1}. (unknown step)`)
    })
    say(plan.note)
    return EXIT.OK
  }
  if (sub === 'check-prepare' || sub === 'check-seal') {
    const problems = sub === 'check-prepare' ? prepareCheckProblems(dir) : sealCheckProblems(dir, o['--key-id'])
    if (!problems.length) { data('OK'); return EXIT.OK }
    for (const p of problems) say(`PROBLEM ${p}`)
    say(`STOP: do not continue the ${sub === 'check-prepare' ? 'prepare' : 'seal'} steps. Investigate the directory first; nothing was changed.`)
    return EXIT.REFUSED
  }
  if (sub === 'installed-root') {
    const r = readInstalledTrustRoot()
    if (!r.ok) return refuse(r.code, EXIT.REFUSED)
    data('OK'); data(`key_id ${r.root.key_id}`); data(`fingerprint ${r.root.fingerprint}`)
    say('Compare this fingerprint with the ROOT FINGERPRINT printed by root-keygen on the signing device.')
    return EXIT.OK
  }

  // generate
  if (!v.iso(o['--not-before']) || !v.iso(o['--not-after'])) return refuse('USAGE', EXIT.USAGE)
  const toolRepo = gitRepositoryRoot(path.dirname(SELF)); const dirRepo = gitRepositoryRoot(dir)
  if (dirRepo !== null) return refuse('KEY_DIR_IN_REPOSITORY', EXIT.REFUSED) // a private key never lives in a repository
  const r = generateIssuerKey({ identity: o['--identity'], keyId: o['--key-id'], keyDir: dir, forbiddenRoots: toolRepo === null ? [] : [toolRepo], notBefore: o['--not-before'], notAfter: o['--not-after'], test: false })
  if (!r.ok) return refuse(r.code, EXIT.REFUSED)
  const { key_id: keyId, ...entry } = r.entry
  data(JSON.stringify({ [keyId]: entry }, null, 2))
  say(`KEY FINGERPRINT ${trustRootFingerprint(entry.public_key) ?? 'unknown'} (sha256 of the DER public key)`)
  say(`GENERATED ${keyId} for identity ${entry.identity}`)
  say('NEXT 1: from an elevated shell run the SEAL plan (`plan --phase seal ...`) for this key directory, with no process of the issuer account running.')
  say('NEXT 2: give the trusted_keys entry above to the owner. It takes effect only in a policy the owner signs (policy-cli.mjs sign-policy) and installs; this tool registers nothing.')
  say('This command must be run AS the issuer account that owns the key; a key generated by any other account is not custody of that issuer.')
  return EXIT.OK
}

// Run only when executed as a program, so importing this module (for tests of `run`) has no effect.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  run({ argv: process.argv.slice(2), stdout: process.stdout, stderr: process.stderr }).then((code) => { process.exitCode = code; process.stderr.write('', () => process.stdout.write('', () => process.exit(code))) }, () => { process.stderr.write('REFUSED ISSUER_KEYGEN.INTERNAL\n'); process.exit(EXIT.IO) })
}
