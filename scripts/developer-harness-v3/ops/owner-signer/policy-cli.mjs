// Developer Harness V3 (Track 1 PR-2, P14; review item L5) — the OWNER POLICY TOOLS: sign a policy statement, and create the owner's two keys (the root key and the decision key). One command line, run as its OWN PROCESS.
//
//   node policy-cli.mjs sign-policy --bundle <file> --key <PKCS#8 PEM file> --key-id <id> --sequence <n> [--parent <signed envelope file>] --expires-in-days <1..30> --out <file> [--now <ms>] [--timeout-ms <ms>]
//   node policy-cli.mjs root-keygen --key-id <id> --out-dir <dir> [--passphrase]
//   node policy-cli.mjs decision-keygen --key-id <id> --out-dir <dir> --not-before <iso> --not-after <iso>
//
// WHERE IT RUNS: on the owner's SEPARATE SIGNING DEVICE (never on the host that runs the controller, never inside a worker or candidate environment). It is an ordinary file, NOT a dh3 subcommand: no
// dh3 process, controller, ledger, dashboard or Telegram code is imported. The only authority modules it reads are the loader's own pure checks (authority/contract.mjs), the trust-root text rules
// (authority/trust-root.mjs) and the policy classifier (authority/policy-version.mjs). From the controller's code it reads only the milestone table (orchestrator/milestones.mjs: data and pure rules, no import).
//
// sign-policy, in this order (it refuses with a FIXED exit code and a fixed `REFUSED POLICY_CLI.<CODE>` line at the FIRST failure; nothing is signed and nothing is written on any refusal):
//   1. strict arguments (unknown, duplicate or missing -> USAGE); --expires-in-days an integer 1..30; --out must not exist yet;
//   2. the bundle is read with the strict JSON reader (no duplicate key at any depth, no `__proto__`, no BOM, no trailing data, <= 8 MiB), has exactly {contract, trusted_keys, parent_revision}, and
//      the loader's own loadPolicy accepts it under its recomputed revision;
//   3. --parent (the currently accepted signed envelope) passes the loader's checks (checkSignedPolicyDocument) under ITS OWN bundle's owner root, evaluated at its own issued_at (it may have expired by
//      now: that is normal at renewal); the new bundle names it as its parent and --sequence is its sequence + 1 (else CHAIN_BREAK). Without --parent the bundle must have parent_revision null and
//      --sequence 1 (else PARENT_REQUIRED). A first policy, and a policy whose parent stands under ANOTHER owner root, must be the reviewed authority-contract.json shipped with this tool plus only the owner's own
//      fields (CEREMONY_FIELDS): no parent signed by this owner shows what changed, so any other difference is refused (CONTRACT_NOT_REVIEWED). EVERY policy with a worker pin,
//      a renewal too, must carry both "not attested" marks of lib/worker-not-attested.mjs: a digest that has no definition yet cannot be reviewed by anyone (WORKER_DIGESTS_UNDEFINED), and none may pin a Node option (NODE_OPTIONS_PINNED).
//      No policy, under any root, may provision a role, enable an action or turn on forward fixes above the milestone ceiling (ABOVE_CEILING, doc 94 D6). Only the NEW bundle is asked: a parent may hold them, so a renewal can drop them. A change of owner root prints a prominent ROOT CHANGE notice: consumers accept it only through an owner bootstrap naming {revision, sequence, root_fingerprint};
//   4. the private key is read (an ENCRYPTED PKCS#8 key reads its passphrase as the FIRST stdin line, before anything else); the key it derives must be the bundle's contract.owner_root_of_trust (by
//      key identity) and --key-id must be that root's key id (else ROOT_KEY_MISMATCH). This happens BEFORE the owner is asked to confirm anything;
//   5. the statement {revision, parent_revision, sequence, issued_at: now, expires_at: now + days} is built and the owner is SHOWN (stderr) the revision, parent, sequence, both times, the root key id and
//      fingerprint, the trusted-key table (key id, identity, validity window, sha256 of the DER key), the classification of the change against the parent bundle and each value of live_authority that differs from it, EVERY value of live_authority (lib/policy-summary.mjs: the host that built the bundle
//      is not trusted to show it; it includes the notice of a policy that admits no worker), and the EXACT BYTES that will be signed (as text, as hex and their sha256). A key file that is not encrypted gives a warning, not a refusal;
//   6. the owner must TYPE exactly `SIGN POLICY <first 16 hex of the revision> SEQUENCE <n>`. A bare `y`, an empty line, a wrong phrase, end-of-input or a timeout is a refusal (NOT_CONFIRMED).
//      Unattended signing does not exist: there is no flag, environment variable or file that answers for the owner;
//   7. the SAME byte buffer that was displayed is signed (Ed25519); the envelope is serialised, read back with the strict reader and re-verified with the loader's checks (same revision and sequence,
//      else SELF_CHECK_FAILED); only then is --out written with the exclusive flag (never overwrites an existing file) and `SIGNED <revision>` printed.
//
// root-keygen: creates the owner root key pair on the signing device. --key-id matches /^[a-z][a-z0-9._-]{2,63}$/ and never starts with `test-` and is never a Windows device name (con, prn, aux, nul, com0-9, lpt0-9, with or without an extension); --out-dir must exist, be absolute and NOT be inside any git
// repository (any ancestor holding a .git entry refuses). --passphrase reads a passphrase twice from stdin (must match, non-empty) and stores the key as PKCS#8 encrypted with aes-256-cbc. It writes
// <id>.root-private.pem (exclusive, 0600) and <id>.owner-root.json (the canonical owner-root descriptor), prints the owner_root_of_trust JSON on STDOUT, and prints the fingerprint and the install step
// on stderr. The install step is the owner's alone: create %ProgramFiles%\PatelRep\dh3-trust as administrator, copy <id>.owner-root.json there as owner-root.json, run `icacls <that file> /setowner *S-1-5-32-544 /L`, then on the host run `node ops/custody/issuer-keygen.mjs installed-root` and confirm its fingerprint equals the one root-keygen printed.
//
// decision-keygen: creates the owner DECISION key (identity `owner`: it signs owner_decision evidence through cli.mjs, never a policy; the loader refuses one key in both roles). The --key-id and --out-dir rules are
// root-keygen's. It is ALWAYS stored encrypted: the passphrase is read twice from stdin and must have at least 16 characters; there is no option for an unencrypted key. It writes only <id>.pem (exclusive,
// 0600; the name cli.mjs loads) and prints on STDOUT the trusted_keys entry `{<id>: {identity, alg, public_key, not_before, not_after}}`, in the same form as `issuer-keygen.mjs generate` and accepted by the
// loader's own check BEFORE anything is written. The entry takes effect only in a policy the owner signs. issuer-keygen keeps refusing any device but the Windows host, whose key-directory ACL it checks.
//
// What it NEVER does: print, log or transmit private material or the passphrase; accept a private key or passphrase on the command line; sign without the typed phrase; sign a bundle the loader would
// refuse; sign under a key that is not the bundle's own owner root; overwrite a file; use the network; read or write anything but the files named on its command line. Human text goes to STDERR; stdout
// stays empty for sign-policy and carries only the public half for root-keygen and decision-keygen. The passphrase is read from stdin as a plain line (no terminal masking): pipe it in if the screen is observed.
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign as edSign } from 'node:crypto'
import { closeSync, existsSync, openSync, readFileSync, realpathSync, statSync, writeSync } from 'node:fs'
import path from 'node:path'
import { createInterface } from 'node:readline'
import { pathToFileURL } from 'node:url'
import { CONTRACT_PATH, MAX_POLICY_TTL_MS, SIGNED_POLICY_SCHEMA, SIGNED_POLICY_VERSION, checkSignedPolicyDocument, ed25519KeyIdentity, loadContractFile, loadPolicy, policyRevision, policySigningMessage, validateTrustedKeys } from '../../authority/contract.mjs'
import { diffPolicy } from '../../authority/policy-version.mjs'
import { canonicalTrustRootText, trustRootFingerprint } from '../../authority/trust-root.mjs'
import { digestOf, isPlainObject, v as valid } from '../../lib/canonical.mjs'
import { liveAuthorityChanges, liveAuthorityLines } from '../../lib/policy-summary.mjs'
import { parseStrictJson } from '../../lib/strict-json.mjs'
import { ATTESTED_LATER_FIELDS, bothNotAttested } from '../../lib/worker-not-attested.mjs'
import { MILESTONE_CEILING, policyCeilingProblems } from '../../orchestrator/milestones.mjs'

/** Fixed exit codes. 0 is the ONLY success. */
export const EXIT = Object.freeze({ SIGNED: 0, USAGE: 2, INPUT: 3, CHAIN: 4, NOT_CONFIRMED: 5, KEY: 6, IO: 7, SELF_CHECK: 8 })
export const MAX_BUNDLE_BYTES = 8 * 1024 * 1024
const MAX_KEY_BYTES = 8 * 1024
const DAY_MS = 86_400_000
const ROOT_KEY_ID = /^[a-z][a-z0-9._-]{2,63}$/
/** Windows reserved device names (con, prn, aux, nul, com0-9, lpt0-9), also with an extension (con.x): never a key id (it would name a file). Local copy: the owner device does not import host custody code. */
const RESERVED_DEVICE = /^(?:con|prn|aux|nul|com\d|lpt\d)$/
const SIGN_OPTS = new Set(['--bundle', '--key', '--key-id', '--sequence', '--parent', '--expires-in-days', '--out', '--now', '--timeout-ms'])
const KEYGEN_OPTS = new Set(['--key-id', '--out-dir'])
const KEYGEN_FLAGS = new Set(['--passphrase'])
const DECISION_KEYGEN_OPTS = new Set(['--key-id', '--out-dir', '--not-before', '--not-after'])
const MIN_PASSPHRASE = 16
/** The only contract fields the owner ceremony adds to the reviewed contract. */
export const CEREMONY_FIELDS = Object.freeze(['owner_root_of_trust', 'owner_actions', 'live_authority'])
/** The top-level fields in which a contract differs from the reviewed one, apart from the added ceremony fields. */
const notReviewed = (reviewed, contract) => [...new Set([...Object.keys(reviewed), ...Object.keys(contract)])].filter((k) => {
  if (!Object.hasOwn(reviewed, k)) return !CEREMONY_FIELDS.includes(k)
  return !Object.hasOwn(contract, k) || digestOf(reviewed[k]) !== digestOf(contract[k])
})
export const confirmationPhrase = (revision, sequence) => `SIGN POLICY ${revision.slice(0, 16)} SEQUENCE ${sequence}`

/** Strict option parsing: every option exactly once at most, a value for each, no positional. @returns {object|null} */
export function parseArgs(argv, valued, flags = new Set()) {
  const o = {}
  for (let i = 0; i < argv.length; i += 1) {
    const k = argv[i]
    if (typeof k !== 'string' || Object.hasOwn(o, k)) return null
    if (flags.has(k)) { o[k] = true; continue }
    const v = argv[i + 1]
    if (!valued.has(k) || typeof v !== 'string' || v.startsWith('--')) return null
    o[k] = v; i += 1
  }
  return o
}
/** JSON text with every other character than printable ASCII escaped: no control or bidirectional character can move or hide text on a terminal. */
export const printable = (json) => json.replace(/[^\x20-\x7e]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`)
/** A string taken from a document, made safe to print on a terminal, at most 200 characters. */
export const safe = (s) => printable(JSON.stringify(String(s)).slice(1, -1)).slice(0, 200)
/** A JSON document named on the command line: a plain file of at most `maxBytes`, checked BEFORE it is read (a device, a pipe or a huge file never fills the memory), under the strict reader. */
export function readDocument(file, maxBytes) {
  let text
  try { const st = statSync(file); if (!st.isFile()) throw new Error('kind'); if (st.size > maxBytes) return { ok: false, code: 'JSON.TOO_LARGE' }; text = readFileSync(file, 'utf8') } catch { return { ok: false, unreadable: true, code: 'the file is unreadable or not a plain file' } }
  return parseStrictJson(text, { maxBytes })
}
/** Shown just above the phrase when the root key file has no passphrase. */
export const KEY_NOT_ENCRYPTED = 'WARNING          the root key file is NOT encrypted: whoever can read that file can sign as the owner. root-keygen --passphrase makes an encrypted key.'
const sha256 = (buf) => createHash('sha256').update(buf).digest('hex')
const exactKeys = (o, keys) => isPlainObject(o) && Object.keys(o).length === keys.length && keys.every((k) => Object.hasOwn(o, k))

/** True when `dir` (an existing directory, or the nearest existing ancestor of a path) sits inside a git repository: any ancestor of its real path holds a .git entry. */
export function insideGitRepository(dir) {
  let cur; try { cur = realpathSync(dir) } catch { return true } // unresolvable: refuse (fail closed)
  for (;;) {
    if (existsSync(path.join(cur, '.git'))) return true
    const up = path.dirname(cur); if (up === cur) return false
    cur = up
  }
}

/** One stdin line source: lines are queued as they arrive; nextLine resolves null on end-of-input or timeout. */
export function lineSource(stdin) {
  const rl = createInterface({ input: stdin, crlfDelay: Infinity }); const lines = []; let ended = false; let wake = null
  rl.on('line', (l) => { if (lines.length < 8) lines.push(l); wake?.() }); rl.on('close', () => { ended = true; wake?.() })
  const nextLine = (ms) => new Promise((resolve) => {
    const done = () => { clearTimeout(t); wake = null; resolve(lines.length ? lines.shift() : null) }
    const t = setTimeout(() => { wake = null; resolve(null) }, ms); if (lines.length || ended) return done(); wake = done
  })
  return { nextLine, close: () => rl.close() }
}

/**
 * The owner's private root key from its PEM file (an encrypted key takes its passphrase from the next stdin line). It must be the private half of `root`, the policy's owner_root_of_trust.
 * `say` prints the question for the passphrase, so that a waiting tool does not look like a stopped one.
 * @returns {Promise<{privateKey:object, encrypted:boolean}|{code:string, detail:string|null}>}
 */
export async function openRootKey({ file, root, input, timeoutMs, say }) {
  const no = (code, detail = null) => ({ code, detail })
  let pem; try { const st = statSync(file); if (!st.isFile() || st.size > MAX_KEY_BYTES) throw new Error('size'); pem = readFileSync(file, 'utf8') } catch { return no('KEY_UNREADABLE') }
  if (!/^-----BEGIN (ENCRYPTED )?PRIVATE KEY-----/.test(pem.trimStart())) return no('KEY_UNREADABLE', 'a PKCS#8 PEM private key is required')
  const encrypted = /^-----BEGIN ENCRYPTED PRIVATE KEY-----/.test(pem.trimStart())
  let privateKey
  try {
    let passphrase
    if (encrypted) {
      say('Type the passphrase of the root key, then Enter (the screen shows what you type):')
      const line = await input.nextLine(Math.min(timeoutMs, 60_000))
      if (line === null || line.replace(/\r$/, '') === '') return no('KEY_UNREADABLE', 'the key is encrypted: its passphrase is the first stdin line')
      passphrase = line.replace(/\r$/, '')
    }
    privateKey = createPrivateKey({ key: pem, format: 'pem', ...(passphrase === undefined ? {} : { passphrase }) })
  } catch { return no('KEY_UNREADABLE') }
  if (privateKey.asymmetricKeyType !== 'ed25519') return no('KEY_UNREADABLE', 'an Ed25519 key is required')
  const derivedPublic = createPublicKey(privateKey).export({ type: 'spki', format: 'der' }).toString('base64')
  if (ed25519KeyIdentity(derivedPublic) === null || ed25519KeyIdentity(derivedPublic) !== ed25519KeyIdentity(root.public_key)) return no('ROOT_KEY_MISMATCH', 'the private key is not the key of the policy owner_root_of_trust')
  return { privateKey, encrypted }
}

/**
 * @param {{argv:string[], stdin:NodeJS.ReadableStream, stderr:{write:Function}, stdout:{write:Function}, nowMs?:number}} io  argv[0] is the subcommand
 * @returns {Promise<number>} the exit code
 */
export async function run({ argv, stdin, stdout, stderr, nowMs = Date.now() }) {
  const say = (s) => stderr.write(`${s}\n`)
  const refuse = (code, exit, detail = null) => { say(`REFUSED POLICY_CLI.${code}`); if (detail !== null) say(`  ${detail}`); return exit }
  if (!Array.isArray(argv) || argv.some((a) => typeof a !== 'string')) return refuse('USAGE', EXIT.USAGE)
  const [sub, ...rest] = argv
  if (sub === 'sign-policy') return signPolicy(rest, { stdin, stdout, say, refuse, nowMs })
  if (sub === 'root-keygen') return rootKeygen(rest, { stdin, stdout, say, refuse })
  if (sub === 'decision-keygen') return decisionKeygen(rest, { stdin, stdout, say, refuse })
  return refuse('USAGE', EXIT.USAGE, 'subcommand must be sign-policy, root-keygen or decision-keygen')
}

async function signPolicy(args, { stdin, say, refuse, nowMs }) {
  // 1. arguments
  const o = parseArgs(args, SIGN_OPTS); if (!o || !['--bundle', '--key', '--key-id', '--sequence', '--expires-in-days', '--out'].every((k) => Object.hasOwn(o, k))) return refuse('USAGE', EXIT.USAGE)
  if (!/^[1-9]\d{0,8}$/.test(o['--sequence'])) return refuse('USAGE', EXIT.USAGE, '--sequence must be a positive integer')
  const sequence = Number(o['--sequence'])
  if (!/^\d{1,2}$/.test(o['--expires-in-days']) || Number(o['--expires-in-days']) < 1 || Number(o['--expires-in-days']) > 30) return refuse('USAGE', EXIT.USAGE, '--expires-in-days must be an integer from 1 to 30')
  const days = Number(o['--expires-in-days'])
  let now = nowMs
  if (o['--now'] !== undefined) { if (!/^\d{10,16}$/.test(o['--now'])) return refuse('USAGE', EXIT.USAGE); now = Number(o['--now']); say('NOTE: SIMULATED CLOCK in use (--now); never use this for a real decision.') }
  if (!Number.isSafeInteger(now) || now <= 0) return refuse('USAGE', EXIT.USAGE)
  let timeoutMs = 600_000
  if (o['--timeout-ms'] !== undefined) { if (!/^\d{1,7}$/.test(o['--timeout-ms'])) return refuse('USAGE', EXIT.USAGE); timeoutMs = Math.max(1, Math.min(Number(o['--timeout-ms']), 600_000)) }
  if (o['--out'].includes('\0')) return refuse('USAGE', EXIT.USAGE)
  if (existsSync(o['--out'])) return refuse('OUTPUT_NOT_WRITTEN', EXIT.IO, 'the output file already exists; this tool never overwrites')

  // 2. the bundle
  const pb = readDocument(o['--bundle'], MAX_BUNDLE_BYTES); if (!pb.ok) return refuse(pb.unreadable ? 'BUNDLE_UNREADABLE' : 'BUNDLE_INVALID', EXIT.INPUT, pb.code)
  const bundle = pb.value
  if (!exactKeys(bundle, ['contract', 'trusted_keys', 'parent_revision'])) return refuse('BUNDLE_INVALID', EXIT.INPUT, 'a bundle is exactly {contract, trusted_keys, parent_revision}')
  let revision
  try { revision = policyRevision(bundle) } catch { return refuse('BUNDLE_INVALID', EXIT.INPUT, 'the bundle cannot be canonicalised') }
  const loaded = loadPolicy(bundle, revision)
  if (!loaded.ok) return refuse('BUNDLE_INVALID', EXIT.INPUT, loaded.problems.slice(0, 3).map(safe).join(' | '))
  const root = bundle.contract.owner_root_of_trust
  if (!isPlainObject(root) || typeof root.key_id !== 'string' || ed25519KeyIdentity(root.public_key) === null) return refuse('BUNDLE_INVALID', EXIT.INPUT, 'the bundle has no valid contract.owner_root_of_trust')

  // 3. the parent and the chain
  let parent = null; let parentBundle = null; let rootChanged = false
  if (o['--parent'] === undefined) {
    if (bundle.parent_revision !== null || sequence !== 1) return refuse('PARENT_REQUIRED', EXIT.CHAIN, 'only a first policy has no parent: it needs parent_revision null and --sequence 1')
  } else {
    const pp = readDocument(o['--parent'], MAX_BUNDLE_BYTES + 4096); if (!pp.ok) return refuse('PARENT_INVALID', EXIT.INPUT, pp.code)
    const penv = pp.value
    const proot = isPlainObject(penv) && isPlainObject(penv.bundle) && isPlainObject(penv.bundle.contract) ? penv.bundle.contract.owner_root_of_trust : null
    const issued = isPlainObject(penv) && isPlainObject(penv.statement) ? penv.statement.issued_at : null
    if (!isPlainObject(proot) || !Number.isSafeInteger(issued)) return refuse('PARENT_INVALID', EXIT.INPUT, 'the parent is not a signed policy envelope')
    const pc = checkSignedPolicyDocument(penv, { root: { key_id: proot.key_id, public_key: proot.public_key }, previous: null, now: issued })
    if (!pc.ok) return refuse('PARENT_INVALID', EXIT.INPUT, pc.problems.slice(0, 3).map(safe).join(' | '))
    if (bundle.parent_revision !== pc.revision || sequence !== pc.sequence + 1) return refuse('CHAIN_BREAK', EXIT.CHAIN, `the parent is revision ${pc.revision.slice(0, 16)} sequence ${pc.sequence}: the new policy must name it as parent_revision and use --sequence ${pc.sequence + 1}`)
    parent = pc; parentBundle = penv.bundle
    rootChanged = proot.key_id !== root.key_id || ed25519KeyIdentity(proot.public_key) !== ed25519KeyIdentity(root.public_key)
  }
  let reviewedSha = null
  if (parentBundle === null || rootChanged) {
    let differs; try { const bytes = readFileSync(CONTRACT_PATH); reviewedSha = sha256(bytes); differs = notReviewed(parseStrictJson(bytes.toString('utf8'), { maxBytes: MAX_BUNDLE_BYTES }).value, bundle.contract) } catch { return refuse('REVIEWED_CONTRACT_UNREADABLE', EXIT.INPUT) }
    if (differs.length) return refuse('CONTRACT_NOT_REVIEWED', EXIT.INPUT, `a first policy, or one under a new owner root, must be the reviewed contract plus only ${CEREMONY_FIELDS.join(', ')}; it differs in: ${differs.slice(0, 10).map(safe).join(', ')}`)
  }
  const la = bundle.contract.live_authority
  if (la !== undefined && !bothNotAttested(la.worker)) return refuse('WORKER_DIGESTS_UNDEFINED', EXIT.INPUT, `${ATTESTED_LATER_FIELDS.join(' and ')} have no definition yet: every policy, a renewal too, must carry the "not attested" mark in both`)
  if (la !== undefined && la.runtime.exec_argv.length) return refuse('NODE_OPTIONS_PINNED', EXIT.INPUT, 'every V3 service starts without a Node option')
  const above = policyCeilingProblems(bundle.contract); if (above.length) return refuse('ABOVE_CEILING', EXIT.INPUT, `this code runs milestone ${MILESTONE_CEILING} at most: ${above.slice(0, 10).map(safe).join(' | ')}`)

  // 4. the private key (a passphrase, when needed, is the FIRST stdin line)
  if (o['--key-id'] !== root.key_id) return refuse('ROOT_KEY_MISMATCH', EXIT.KEY, '--key-id is not the bundle owner_root_of_trust key id')
  const input = lineSource(stdin)
  const done = (code) => { input.close(); return code }
  const opened = await openRootKey({ file: o['--key'], root, input, timeoutMs, say }); if (!opened.privateKey) return done(refuse(opened.code, EXIT.KEY, opened.detail))
  const { privateKey } = opened

  // 5. the statement and the display
  const statement = { revision, parent_revision: bundle.parent_revision, sequence, issued_at: now, expires_at: now + days * DAY_MS }
  if (statement.expires_at - statement.issued_at > MAX_POLICY_TTL_MS) return done(refuse('USAGE', EXIT.USAGE))
  let msg; try { msg = policySigningMessage(statement) } catch { return done(refuse('BUNDLE_INVALID', EXIT.INPUT, 'the statement is malformed')) }
  const fp = trustRootFingerprint(root.public_key)
  const phrase = confirmationPhrase(revision, sequence)
  say('================ OWNER POLICY SIGNING — READ BEFORE SIGNING ================')
  say(`REVISION        ${revision}`)
  say(`PARENT          ${statement.parent_revision ?? '(none: first policy)'}`)
  say(`SEQUENCE        ${sequence}`)
  say(`ISSUED AT       ${new Date(statement.issued_at).toISOString()}  (${statement.issued_at} ms; this device's clock: compare it with the host's before you sign)`)
  say(`EXPIRES AT      ${new Date(statement.expires_at).toISOString()}  (${statement.expires_at} ms, ${days} day${days === 1 ? '' : 's'})`)
  say(`ROOT KEY ID     ${safe(root.key_id)}`)
  say(`ROOT FINGERPRINT ${fp}`)
  if (reviewedSha !== null) say(`REVIEWED CONTRACT SHA256 ${reviewedSha}  (authority-contract.json shipped with this tool: compare it with the merged commit)`)
  if (rootChanged) {
    say('!!!!!!!! ROOT CHANGE !!!!!!!!')
    say(`The parent policy was signed under another owner root (${safe(parentBundle.contract.owner_root_of_trust.key_id)}, fingerprint ${trustRootFingerprint(parentBundle.contract.owner_root_of_trust.public_key) ?? 'unknown'}).`)
    say('Consumers accept this root change only through an owner bootstrap naming {revision, sequence, root_fingerprint} (and the new root installed on the host). Without it they refuse this policy.')
    say(`Bootstrap values: revision ${revision} sequence ${sequence} root_fingerprint ${fp}`)
  }
  say('TRUSTED KEYS (key_id | identity | not_before | not_after | sha256 of the DER key)')
  const entries = Object.entries(bundle.trusted_keys)
  if (!entries.length) say('  (none)')
  for (const [id, k] of entries) say(`  ${safe(id)} | ${safe(k.identity)} | ${safe(k.not_before)} | ${safe(k.not_after)} | ${typeof k.public_key === 'string' ? sha256(Buffer.from(k.public_key, 'base64')) : 'n/a'}`)
  if (parentBundle === null) say(`CHANGE          first policy: the reviewed contract, plus ${CEREMONY_FIELDS.filter((k) => Object.hasOwn(bundle.contract, k)).join(', ')}`)
  else {
    try {
      const d = diffPolicy({ contract: parentBundle.contract, trusted_keys: parentBundle.trusted_keys }, { contract: bundle.contract, trusted_keys: bundle.trusted_keys })
      say(`CHANGE          ${d.changes.length} change(s) against the parent; weakening: ${d.weakening ? 'YES' : 'no'}; root of trust: ${d.rootOfTrust ? 'YES' : 'no'}`)
      for (const c of d.changes.slice(0, 60)) say(`  ${safe(c.severity)} ${safe(c.code)} ${safe(c.ref)}`)
      if (d.changes.length > 60) say(`  ... ${d.changes.length - 60} more`)
    } catch { say('CHANGE          the classification could not be computed (treat as a full review)') }
    const moved = liveAuthorityChanges(parentBundle.contract.live_authority, la)
    say(`CHANGED VALUES OF LIVE AUTHORITY against the parent${moved.length ? '' : ': none'}`); for (const l of moved) say(l)
  }
  for (const l of liveAuthorityLines(la)) say(l)
  say('EXACT BYTES THAT WILL BE SIGNED (the domain line, then the canonical statement)')
  for (const l of msg.toString('utf8').split('\n')) say(`  ${l}`)
  say(`SIGNED BYTES HEX: ${msg.toString('hex')}`)
  say(`SIGNED BYTES SHA256: ${sha256(msg)}`)
  say('============================================================================')
  if (!opened.encrypted) say(KEY_NOT_ENCRYPTED)
  say(`To sign, type exactly:  ${phrase}`)
  say('Anything else (including "y", an empty line, or closing input) cancels. Nothing has been signed.')

  // 6. the typed confirmation
  const typed = await input.nextLine(timeoutMs); input.close()
  if (typed === null || typed.replace(/\r$/, '') !== phrase) return refuse('NOT_CONFIRMED', EXIT.NOT_CONFIRMED)

  // 7. sign the SAME buffer that was shown; verify the serialised result as a consumer would
  const signature = edSign(null, msg, privateKey).toString('base64')
  const envelope = { schema: SIGNED_POLICY_SCHEMA, version: SIGNED_POLICY_VERSION, bundle, statement, signature: { alg: 'ed25519', key_id: root.key_id, value: signature } }
  const text = `${JSON.stringify(envelope, null, 2)}\n`
  const rt = parseStrictJson(text, { maxBytes: MAX_BUNDLE_BYTES + 4096 })
  const check = rt.ok ? checkSignedPolicyDocument(rt.value, { root: { key_id: root.key_id, public_key: root.public_key }, previous: parent === null ? null : { revision: parent.revision, sequence: parent.sequence }, now }) : { ok: false }
  if (!check.ok || check.revision !== revision || check.sequence !== sequence) return refuse('SELF_CHECK_FAILED', EXIT.SELF_CHECK)
  try { const fd = openSync(o['--out'], 'wx'); try { writeSync(fd, text) } finally { closeSync(fd) } } catch { return refuse('OUTPUT_NOT_WRITTEN', EXIT.IO) } // never overwrites
  say(`SIGNED ${revision}`)
  say(`Written to ${o['--out']}. Move it to the host as the candidate signed policy; the consumer verifies it under the installed owner root.`)
  return EXIT.SIGNED
}

/** The key id and output directory rules of both key generators. @returns {number|null} the exit code of a refusal */
function keyPlaceRefused(keyId, dir, refuse) {
  if (!ROOT_KEY_ID.test(keyId) || keyId.startsWith('test-') || RESERVED_DEVICE.test(keyId.split('.')[0])) return refuse('KEY_ID_INVALID', EXIT.USAGE, 'key id: /^[a-z][a-z0-9._-]{2,63}$/, never test-, never a Windows device name (con, nul, com1, ...)')
  if (!path.isAbsolute(dir) || dir.includes('\0')) return refuse('OUT_DIR_INVALID', EXIT.USAGE, '--out-dir must be an absolute path')
  try { if (!statSync(dir).isDirectory()) throw new Error('not a directory') } catch { return refuse('OUT_DIR_INVALID', EXIT.USAGE, '--out-dir must be an existing directory') }
  if (insideGitRepository(dir)) return refuse('OUT_DIR_IN_REPOSITORY', EXIT.INPUT, 'a private key must never be created inside a git repository')
  return null
}
/** A new passphrase: two identical, non-empty stdin lines. @returns {Promise<string|null>} */
async function newPassphrase(stdin) {
  const input = lineSource(stdin)
  const a = await input.nextLine(120_000); const b = await input.nextLine(120_000); input.close()
  const p1 = a?.replace(/\r$/, ''); const p2 = b?.replace(/\r$/, '')
  return p1 && p1 === p2 ? p1 : null
}
const PASSPHRASE_RULE = 'the passphrase must be given twice on stdin, identical and non-empty'

async function rootKeygen(args, { stdin, stdout, say, refuse }) {
  const o = parseArgs(args, KEYGEN_OPTS, KEYGEN_FLAGS); if (!o || !Object.hasOwn(o, '--key-id') || !Object.hasOwn(o, '--out-dir')) return refuse('USAGE', EXIT.USAGE)
  const keyId = o['--key-id']; const dir = o['--out-dir']
  const refused = keyPlaceRefused(keyId, dir, refuse); if (refused !== null) return refused
  const privFile = path.join(dir, `${keyId}.root-private.pem`); const pubFile = path.join(dir, `${keyId}.owner-root.json`)
  if (existsSync(privFile) || existsSync(pubFile)) return refuse('OUTPUT_NOT_WRITTEN', EXIT.IO, 'an output file already exists; this tool never overwrites')
  let passphrase
  if (o['--passphrase'] === true) {
    passphrase = await newPassphrase(stdin)
    if (passphrase === null) return refuse('PASSPHRASE_INVALID', EXIT.KEY, PASSPHRASE_RULE)
  }
  const { publicKey, privateKey } = generateKeyPairSync('ed25519')
  const publicB64 = publicKey.export({ type: 'spki', format: 'der' }).toString('base64')
  const pem = passphrase === undefined ? privateKey.export({ type: 'pkcs8', format: 'pem' }) : privateKey.export({ type: 'pkcs8', format: 'pem', cipher: 'aes-256-cbc', passphrase })
  try {
    let fd = openSync(privFile, 'wx', 0o600); try { writeSync(fd, pem) } finally { closeSync(fd) }
    fd = openSync(pubFile, 'wx'); try { writeSync(fd, canonicalTrustRootText({ key_id: keyId, public_key: publicB64 })) } finally { closeSync(fd) }
  } catch { return refuse('OUTPUT_NOT_WRITTEN', EXIT.IO) }
  const fp = trustRootFingerprint(publicB64)
  stdout.write(`${JSON.stringify({ key_id: keyId, alg: 'ed25519', public_key: publicB64 }, null, 2)}\n`)
  say(`ROOT FINGERPRINT ${fp}`)
  say(`Private key (keep it ONLY on this signing device): ${privFile}`)
  say(`Public descriptor: ${pubFile}`)
  if (passphrase === undefined) say('WARNING: the private key is NOT encrypted; protect the directory, or re-run with --passphrase.')
  say('Put the owner_root_of_trust JSON above into the policy contract.')
  say('INSTALL (owner, on the host, from an ELEVATED shell):')
  say('  1. create %ProgramFiles%\\PatelRep\\dh3-trust as administrator (administrator-only ACL; never a link or junction);')
  say(`  2. copy ${keyId}.owner-root.json there as owner-root.json;`)
  say('  3. run: icacls "%ProgramFiles%\\PatelRep\\dh3-trust\\owner-root.json" /setowner *S-1-5-32-544 /L')
  say('  4. then, on the host, run: node ops/custody/issuer-keygen.mjs installed-root')
  say(`     and confirm the fingerprint it prints equals ${fp}.`)
  return EXIT.SIGNED
}

async function decisionKeygen(args, { stdin, stdout, say, refuse }) {
  const o = parseArgs(args, DECISION_KEYGEN_OPTS); if (!o || ![...DECISION_KEYGEN_OPTS].every((k) => Object.hasOwn(o, k))) return refuse('USAGE', EXIT.USAGE)
  const keyId = o['--key-id']; const dir = o['--out-dir']; const notBefore = o['--not-before']; const notAfter = o['--not-after']
  const refused = keyPlaceRefused(keyId, dir, refuse); if (refused !== null) return refused
  if (!valid.iso(notBefore) || !valid.iso(notAfter) || Date.parse(notAfter) <= Date.parse(notBefore)) return refuse('VALIDITY_INVALID', EXIT.USAGE, '--not-before and --not-after are ISO times such as 2027-01-31T00:00:00Z, the second one later')
  const file = path.join(dir, `${keyId}.pem`)
  if (existsSync(file)) return refuse('OUTPUT_NOT_WRITTEN', EXIT.IO, 'the key file already exists; this tool never overwrites')
  const passphrase = await newPassphrase(stdin)
  if (passphrase === null) return refuse('PASSPHRASE_INVALID', EXIT.KEY, PASSPHRASE_RULE)
  if (passphrase.length < MIN_PASSPHRASE) return refuse('PASSPHRASE_TOO_SHORT', EXIT.KEY, `the passphrase needs at least ${MIN_PASSPHRASE} characters`)
  const { publicKey, privateKey } = generateKeyPairSync('ed25519')
  const entry = { identity: 'owner', alg: 'ed25519', public_key: publicKey.export({ type: 'spki', format: 'der' }).toString('base64'), not_before: notBefore, not_after: notAfter }
  let problems; try { problems = validateTrustedKeys({ [keyId]: entry }, loadContractFile()) } catch { return refuse('REVIEWED_CONTRACT_UNREADABLE', EXIT.INPUT) }
  if (problems.length) return refuse('ENTRY_NOT_ACCEPTED', EXIT.SELF_CHECK, problems.slice(0, 3).map(safe).join(' | '))
  const encryptedPem = privateKey.export({ type: 'pkcs8', format: 'pem', cipher: 'aes-256-cbc', passphrase })
  try { const fd = openSync(file, 'wx', 0o600); try { writeSync(fd, encryptedPem) } finally { closeSync(fd) } } catch { return refuse('OUTPUT_NOT_WRITTEN', EXIT.IO) }
  stdout.write(`${JSON.stringify({ [keyId]: entry }, null, 2)}\n`)
  say(`KEY FINGERPRINT ${trustRootFingerprint(entry.public_key)} (sha256 of the DER public key)`)
  say(`Private key, encrypted (keep it ONLY on this signing device): ${file}`)
  say('Put the trusted_keys entry above into the next policy. It takes effect only in a policy you sign (sign-policy); this tool registers nothing.')
  return EXIT.SIGNED
}

// Run only when executed as a program, so importing this module (for tests of `run`) has no effect.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  run({ argv: process.argv.slice(2), stdin: process.stdin, stdout: process.stdout, stderr: process.stderr }).then((code) => { process.exitCode = code; process.stderr.write('', () => process.stdout.write('', () => process.exit(code))) }, () => { process.stderr.write('REFUSED POLICY_CLI.INTERNAL\n'); process.exit(EXIT.IO) })
}
