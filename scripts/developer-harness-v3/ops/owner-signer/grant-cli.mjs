// Developer Harness V3 (update B) — the OWNER GRANT TOOL: signs ONE acceptance grant with the owner's root key. Like policy-cli.mjs it runs on the owner's SEPARATE SIGNING DEVICE, as its own process.
//
//   node grant-cli.mjs --policy <signed policy file> --request <request file> --key <PKCS#8 PEM file of the root key> --valid-minutes <1..120> --out <file>
//
// A grant lets the owner-run acceptance account ask one service for the listed calls: each once, in order, with exactly the listed arguments (transports/acceptance-scope.mjs). It is a program of its own so that the
// process that signs POLICIES keeps its small set of imports. This one loads the gate table and the grant check the SERVICES use, so both sides apply one rule.
//
// In this order; the FIRST failure prints a fixed `REFUSED GRANT_CLI.<CODE>` line, and nothing is signed or written:
//   1. strict arguments, all required; --out must not exist yet;
//   2. the policy passes the loader's checks under the owner root it names, and is valid now. That root is trusted only because of step 5: the private key must be its key;
//   3. the request (strict JSON, at most 64 KiB) names this policy revision, one gate, and only calls that gate allows. It carries the ARGUMENTS, because a grant holds only their digests;
//   4. the grant is BUILT here: accounts and pins from the signed policy, the window from this device's clock and --valid-minutes, a new grant id. A request cannot name any of these. The window ends before the policy;
//   5. the private key is read (the passphrase of an encrypted key is the FIRST stdin line) and must be the policy's owner root key;
//   6. the owner is SHOWN (stderr) the gate, who may ask which service, the window, a warning when the key file is not encrypted, every call with its complete arguments, and the exact bytes, and must TYPE
//      `SIGN GRANT <first 16 hex of the sha256 of those bytes> <gate>`. No flag, environment variable or file answers for the owner;
//   7. the SAME bytes are signed; the result is read back and must pass the services' own check; only then is --out written (exclusive: it never overwrites).
//
// It never prints private material, uses the network, or touches any file but the ones named on its command line. Human text goes to stderr; stdout stays empty.
import { createHash, randomBytes, sign as edSign } from 'node:crypto'
import { closeSync, existsSync, openSync, writeSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { checkSignedPolicyDocument } from '../../authority/contract.mjs'
import { trustRootFingerprint } from '../../authority/trust-root.mjs'
import { canonicalize } from '../../lib/canonical.mjs'
import { parseStrictJson } from '../../lib/strict-json.mjs'
import { provisioningProblems } from '../../orchestrator/live/custody.mjs'
import { ACCEPTANCE_GATES, ACCEPTANCE_ROLE, MAX_GRANT_MS, acceptanceRequestProblem, acceptanceScope, deploymentIdentity, grantMessage, grantTemplate, verifyAcceptanceGrant } from '../../transports/acceptance-scope.mjs'
import { EXIT, KEY_NOT_ENCRYPTED, MAX_BUNDLE_BYTES, lineSource, openRootKey, parseArgs, printable, readDocument, safe } from './policy-cli.mjs'

/** Bounds the request, and with it the text the owner has to read: the arguments are always shown complete. */
export const MAX_REQUEST_BYTES = 64 * 1024
const MAX_MINUTES = MAX_GRANT_MS / 60_000
const OPTS = new Set(['--policy', '--request', '--key', '--valid-minutes', '--out'])
const sha256 = (buf) => createHash('sha256').update(buf).digest('hex')
export const confirmationPhrase = (message, gate) => `SIGN GRANT ${sha256(message).slice(0, 16)} ${gate}`
/** Both forms of a time: UTC, and the local time of this device, which the owner can compare with a clock. */
const when = (ms) => `${new Date(ms).toISOString()}  = ${new Date(ms).toString()}`

/**
 * @param {{argv:string[], stdin:NodeJS.ReadableStream, stderr:{write:Function}, nowMs?:number, timeoutMs?:number}} io
 * @returns {Promise<number>} the exit code (EXIT of policy-cli.mjs)
 */
export async function run({ argv, stdin, stderr, nowMs = Date.now(), timeoutMs = 600_000 }) {
  const say = (s) => stderr.write(`${s}\n`)
  const refuse = (code, exit, detail = null) => { say(`REFUSED GRANT_CLI.${code}`); if (detail !== null) say(`  ${detail}`); return exit }
  // 1. arguments
  const o = parseArgs(argv, OPTS); if (!o || Object.keys(o).length !== OPTS.size) return refuse('USAGE', EXIT.USAGE, `needed, each once: ${[...OPTS].join(' ')}`)
  const minutes = /^[1-9]\d{0,2}$/.test(o['--valid-minutes']) ? Number(o['--valid-minutes']) : Infinity
  if (minutes > MAX_MINUTES) return refuse('USAGE', EXIT.USAGE, `--valid-minutes must be an integer from 1 to ${MAX_MINUTES}`)
  if (existsSync(o['--out'])) return refuse('OUTPUT_NOT_WRITTEN', EXIT.IO, 'the output file already exists; this tool never overwrites')

  // 2. the policy
  const p = readDocument(o['--policy'], MAX_BUNDLE_BYTES + 4096); if (!p.ok) return refuse('POLICY_INVALID', EXIT.INPUT, p.code)
  const contract = p.value?.bundle?.contract; const root = contract?.owner_root_of_trust
  const policy = checkSignedPolicyDocument(p.value, { root: { key_id: root?.key_id, public_key: root?.public_key }, now: nowMs })
  if (!policy.ok) return refuse('POLICY_INVALID', EXIT.INPUT, policy.problems.slice(0, 3).map(safe).join(' | '))
  const la = contract.live_authority; if (!la) return refuse('POLICY_NOT_LIVE', EXIT.INPUT, 'this policy names no accounts and no pins')

  // 3. the request
  const q = readDocument(o['--request'], MAX_REQUEST_BYTES); if (!q.ok) return refuse('REQUEST_INVALID', EXIT.INPUT, q.code)
  const request = q.value; const problem = acceptanceRequestProblem(request); if (problem) return refuse('REQUEST_INVALID', EXIT.INPUT, problem)
  if (request.policy_revision !== policy.revision) return refuse('REQUEST_FOR_ANOTHER_POLICY', EXIT.INPUT, `the request names revision ${request.policy_revision.slice(0, 16)}, the policy file is revision ${policy.revision.slice(0, 16)}`)

  // 4. the grant
  const { role } = ACCEPTANCE_GATES[request.gate]
  const missing = provisioningProblems(la.accounts, [ACCEPTANCE_ROLE, role]); if (missing.length) return refuse('ACCOUNT_NOT_PROVISIONED', EXIT.INPUT, missing.slice(0, 3).map(safe).join(' | '))
  const notAfter = nowMs + minutes * 60_000
  if (notAfter > policy.expires_at) return refuse('WINDOW_BEYOND_POLICY', EXIT.INPUT, `the policy expires at ${when(policy.expires_at)}`)
  // What a grant names of the services' own authority object (orchestrator/live/policy-authority.mjs). Each service compares with ITS object, so a difference here could only be refused there.
  const authority = { revision: policy.revision, runtimePin: la.runtime, transportPins: { ports: la.transports.ports, shared: la.transports.shared }, nativeHelpers: la.native_helpers, provisioning: la.accounts }
  const principal = la.accounts.roles[ACCEPTANCE_ROLE]; const service = la.accounts.roles[role]
  const grant = grantTemplate({ grantId: `acc-${randomBytes(8).toString('hex')}`, gate: request.gate, baseline: request.baseline, identity: deploymentIdentity(authority), principalSid: principal.sid, notBefore: nowMs, notAfter, calls: request.calls })
  const msg = grantMessage(grant)

  // 5. the private key
  const input = lineSource(stdin)
  const opened = await openRootKey({ file: o['--key'], root, input, timeoutMs, say }); if (!opened.privateKey) { input.close(); return refuse(opened.code, EXIT.KEY, opened.detail) }

  // 6. the display and the typed confirmation
  const phrase = confirmationPhrase(msg, grant.gate)
  say('================ OWNER ACCEPTANCE GRANT — READ BEFORE SIGNING ================')
  say(`GATE             ${grant.gate}`)
  say(`WHO MAY ASK      ${principal.account}  (${principal.sid})`)
  say(`WHICH SERVICE    ${service.account}, role ${role}  (${service.sid})`)
  say("TIME             from this device's clock: compare it with the host's before you sign")
  say(`VALID FROM       ${when(grant.not_before)}`)
  say(`VALID UNTIL      ${when(grant.not_after)}  (${minutes} minute${minutes === 1 ? '' : 's'})`)
  say(`BASELINE         commit ${grant.baseline}`)
  say(`POLICY           revision ${policy.revision}, sequence ${policy.sequence}`)
  say(`ROOT KEY         ${safe(root.key_id)}, fingerprint ${trustRootFingerprint(root.public_key)}`)
  say('CALLS (each at most once, in this order, with exactly these arguments)')
  request.calls.forEach((c, i) => say(`  ${i + 1}. ${acceptanceScope(grant.gate, c.port, c.op).effect === 'read' ? 'reads  ' : 'CHANGES'}  ${c.port}.${c.op}  ${printable(canonicalize(c.args))}`))
  say('EXACT BYTES THAT WILL BE SIGNED (the domain line, then the canonical grant)')
  for (const l of msg.toString('utf8').split('\n')) say(`  ${l}`)
  say(`SIGNED BYTES SHA256: ${sha256(msg)}`)
  say('==============================================================================')
  if (!opened.encrypted) say(KEY_NOT_ENCRYPTED)
  say(`To sign, type exactly:  ${phrase}`)
  say('Anything else (including "y", an empty line, or closing input) cancels. Nothing has been signed.')
  const typed = await input.nextLine(timeoutMs); input.close()
  if (typed === null || typed.replace(/\r$/, '') !== phrase) return refuse('NOT_CONFIRMED', EXIT.NOT_CONFIRMED)

  // 7. sign the SAME buffer that was shown; check the written form as the service will
  const text = `${JSON.stringify({ grant, signature: { alg: 'ed25519', key_id: root.key_id, value: edSign(null, msg, opened.privateKey).toString('base64') } }, null, 2)}\n`
  const back = parseStrictJson(text, { maxBytes: MAX_REQUEST_BYTES })
  const check = back.ok ? verifyAcceptanceGrant(back.value, { policy: { revision: policy.revision, contract }, authority, role, baseline: request.baseline, now: nowMs }) : back
  if (!check.ok) return refuse('SELF_CHECK_FAILED', EXIT.SELF_CHECK, check.code)
  try { const fd = openSync(o['--out'], 'wx'); try { writeSync(fd, text) } finally { closeSync(fd) } } catch { return refuse('OUTPUT_NOT_WRITTEN', EXIT.IO) }
  say(`SIGNED GRANT ${grant.grant_id}`)
  say(`Written to ${o['--out']}. Take it to the host; it stops working at ${when(grant.not_after)}`)
  return EXIT.SIGNED
}

// Run only when executed as a program, so importing this module (for tests of `run`) has no effect.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  run({ argv: process.argv.slice(2), stdin: process.stdin, stderr: process.stderr }).then((code) => { process.exitCode = code; process.stderr.write('', () => process.exit(code)) }, () => { process.stderr.write('REFUSED GRANT_CLI.INTERNAL\n'); process.exit(EXIT.IO) })
}
