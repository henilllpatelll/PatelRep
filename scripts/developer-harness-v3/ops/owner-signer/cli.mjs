// Developer Harness V3 (D3.8 remediation, C-L9 / S-L5) — the INDEPENDENT OWNER SIGNING CLIENT: a command line run as its OWN PROCESS, on the owner's device, never imported by the controller.
//
//   node cli.mjs --challenge <file|-> --key-dir <dir> --key-id <id> [--expect-id <oa-...>] [--out <file>] [--issuer <identity>] [--now <ms>]
//
// What it does, in this order, refusing with a FIXED exit code and a fixed `REFUSED <CODE>` line on any failure (no exception text ever leaves this process):
//   1. reads the challenge DOCUMENT (JSON, or the base64url form the dashboard / Telegram carry) from a file or from the first line of stdin (`-`);
//   2. validates it strictly (`checkChallengeDoc`), checks that it has not expired and is not from the future, and (when given) that it commits to the id the controller displayed (`--expect-id`);
//   3. confirms the signing key exists, is not deactivated and OPENS before the owner is shown the request. An encrypted key reads its passphrase as the next stdin line (after the document line, when
//      there is one), as a plain line with no terminal masking: pipe it in when the screen is observed. The passphrase is never printed and never counts as the confirmation;
//   4. PRINTS the full human text REGENERATED FROM THE DOCUMENT (`renderChallenge`: task, action, repository, the actual blocker reason and codes, state, consequences, binding, expiry): a bare hash
//      is never a confirmation;
//   5. requires the owner to TYPE an exact phrase derived from the document, `SIGN <ACTION> <task_id>`. Anything else (a bare `y`, an empty line, a wrong phrase, end-of-input, a timeout) is a refusal.
//      Unattended signing does not exist: there is no flag, environment variable or file that answers for the owner;
//   6. signs ONLY through `signOwnerDecision` (which re-derives the text again and signs only the text that was shown), and writes the signed envelope (base64url wire form) to stdout or `--out`.
// Human text goes to STDERR so that stdout is exactly the envelope and can be redirected.
//
// Key custody: the private key is read only here, from `--key-dir`, in this process. Neither it nor its passphrase is ever accepted on the command line, printed or written anywhere. The owner's real key
// is made on the owner's device by `policy-cli.mjs decision-keygen` (always encrypted); the tests use disposable throw-away keys.
// Imports are deliberately minimal: the document module, the signer, the owner key loader and Node built-ins; NOTHING from the controller, the ledger, the dashboard or Telegram.
import { createInterface } from 'node:readline'
import { closeSync, openSync, readFileSync, writeSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { checkChallengeDoc, challengeIdOf, decodeEnvelope, renderChallenge } from '../owner/document.mjs'
import { signOwnerDecision, encodeEnvelope } from './signer.mjs'
import { loadOwnerKey } from './owner-key.mjs'

/** Fixed exit codes. 0 is the ONLY success. */
export const EXIT = Object.freeze({ SIGNED: 0, USAGE: 2, CHALLENGE: 3, EXPIRED: 4, NOT_CONFIRMED: 5, KEY: 6, IO: 7 })
const MAX_INPUT = 16 * 1024
const OPTS = new Set(['--challenge', '--key-dir', '--key-id', '--expect-id', '--out', '--issuer', '--now', '--timeout-ms'])
export const confirmationPhrase = (doc) => `SIGN ${doc.action.toUpperCase()} ${doc.task_id}`

function parseArgs(argv) {
  const o = {}
  for (let i = 0; i < argv.length; i += 2) { const k = argv[i]; const v = argv[i + 1]; if (!OPTS.has(k) || typeof v !== 'string' || (v.startsWith('--') && k !== '--challenge') || Object.hasOwn(o, k)) return null; o[k] = v }
  return o
}
const parseDoc = (text) => {
  const t = String(text).trim(); if (!t || t.length > MAX_INPUT) return null
  if (t.startsWith('{')) { try { const j = JSON.parse(t); return j && typeof j === 'object' ? j : null } catch { return null } }
  const d = decodeEnvelope(t, { maxBytes: MAX_INPUT }); return d.ok ? d.envelope : null
}

/**
 * @param {{argv:string[], stdin:NodeJS.ReadableStream, stderr:{write:Function}, stdout:{write:Function}, nowMs?:number}} io
 * @returns {Promise<number>} the exit code
 */
export async function run({ argv, stdin, stdout, stderr, nowMs = Date.now() }) {
  const say = (s) => stderr.write(`${s}\n`)
  const refuse = (code, exit) => { say(`REFUSED ${code}`); return exit }
  const o = parseArgs(argv); if (!o || !o['--challenge'] || !o['--key-dir'] || !o['--key-id']) return refuse('SIGNER_CLI.USAGE', EXIT.USAGE)
  let now = nowMs; if (o['--now'] !== undefined) { if (!/^\d{10,16}$/.test(o['--now'])) return refuse('SIGNER_CLI.USAGE', EXIT.USAGE); now = Number(o['--now']); say('NOTE: SIMULATED CLOCK in use (--now); never use this for a real decision.') }
  if (o['--expect-id'] !== undefined && !/^oa-[0-9a-f]{40}$/.test(o['--expect-id'])) return refuse('SIGNER_CLI.USAGE', EXIT.USAGE)
  const issuer = o['--issuer'] ?? 'owner'

  // one line reader serves both the (optional) document line and the confirmation line, so `-` and an interactive confirmation can share stdin
  const rl = createInterface({ input: stdin, crlfDelay: Infinity }); const lines = []; let ended = false; let wake = null
  rl.on('line', (l) => { if (lines.length < 4) lines.push(l); wake?.() }); rl.on('close', () => { ended = true; wake?.() })
  const nextLine = (ms) => new Promise((resolve) => {
    const done = () => { clearTimeout(t); wake = null; resolve(lines.length ? lines.shift() : null) }
    const t = setTimeout(() => { wake = null; resolve(null) }, ms); if (lines.length || ended) return done(); wake = done
  })

  let raw
  try {
    if (o['--challenge'] === '-') { raw = await nextLine(30_000); if (raw === null) { rl.close(); return refuse('SIGNER_CLI.NO_CHALLENGE_ON_STDIN', EXIT.CHALLENGE) } } else raw = readFileSync(o['--challenge'], 'utf8')
  } catch { rl.close(); return refuse('SIGNER_CLI.CHALLENGE_UNREADABLE', EXIT.CHALLENGE) }
  const doc = parseDoc(raw); if (!doc) { rl.close(); return refuse('SIGNER_CLI.CHALLENGE_MALFORMED', EXIT.CHALLENGE) }
  const bad = checkChallengeDoc(doc); if (bad.length) { rl.close(); return refuse(bad[0], EXIT.CHALLENGE) }
  if (now >= doc.expires_at) { rl.close(); return refuse('SIGNER.CHALLENGE_EXPIRED', EXIT.EXPIRED) }
  if (doc.issued_at > now + 60_000) { rl.close(); return refuse('SIGNER.CHALLENGE_FROM_THE_FUTURE', EXIT.EXPIRED) }
  if (o['--expect-id'] !== undefined && o['--expect-id'] !== challengeIdOf(doc)) { rl.close(); return refuse('SIGNER.ID_DOES_NOT_COMMIT_TO_DOCUMENT', EXIT.CHALLENGE) }
  const deadline = Date.now() + Math.max(1000, Math.min(o['--timeout-ms'] ? Number(o['--timeout-ms']) || 0 : 600_000, doc.expires_at - now, 600_000)) // one limit for the passphrase and the phrase together, bounded by the request's own expiry
  let passphrase = null; let k = loadOwnerKey(o['--key-dir'], o['--key-id'])
  if (k.code === 'KEY.PASSPHRASE_REQUIRED') {
    say('The signing key is encrypted. Type its passphrase (what you type is visible here).')
    passphrase = (await nextLine(Math.min(120_000, deadline - Date.now())))?.replace(/\r$/, '') ?? null
    k = loadOwnerKey(o['--key-dir'], o['--key-id'], passphrase)
  }
  if (!k.ok) { rl.close(); return refuse(k.code, EXIT.KEY) } // before the owner is shown a request that cannot be signed

  const text = renderChallenge(doc); const phrase = confirmationPhrase(doc)
  say('================ OWNER DECISION — READ BEFORE SIGNING ================'); say(text); say('======================================================================')
  say(`To sign, type exactly:  ${phrase}`); say('Anything else (including "y", an empty line, or closing input) cancels. Nothing has been signed.')
  const typed = await nextLine(Math.max(1000, deadline - Date.now())); rl.close()
  if (typed === null) return refuse('SIGNER.OWNER_DID_NOT_CONFIRM', EXIT.NOT_CONFIRMED)
  if (typed.replace(/\r$/, '') !== phrase) return refuse('SIGNER.OWNER_DID_NOT_CONFIRM', EXIT.NOT_CONFIRMED)

  // the signer regenerates the text itself; the confirmation only counts if it is EXACTLY the text the owner was shown
  const r = signOwnerDecision({ document: doc, claimedId: o['--expect-id'] ?? null, keyDir: o['--key-dir'], keyId: o['--key-id'], passphrase, confirm: (t) => t === text, now, issuerIdentity: issuer })
  if (!r.ok) return refuse(r.code, r.code.startsWith('KEY.') ? EXIT.KEY : EXIT.CHALLENGE)
  const wire = encodeEnvelope(r.envelope)
  if (o['--out'] !== undefined) {
    try { const fd = openSync(o['--out'], 'wx', 0o600); try { writeSync(fd, `${wire}\n`) } finally { closeSync(fd) } } catch { return refuse('SIGNER_CLI.OUTPUT_NOT_WRITTEN', EXIT.IO) } // never overwrites an existing file
    say(`SIGNED ${r.owner_action_id} -> ${o['--out']}`)
  } else { stdout.write(`${wire}\n`); say(`SIGNED ${r.owner_action_id}`) }
  return EXIT.SIGNED
}

// Run only when executed as a program, so importing this module (for tests of `run`) has no effect.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  run({ argv: process.argv.slice(2), stdin: process.stdin, stdout: process.stdout, stderr: process.stderr }).then((code) => { process.exitCode = code; process.stderr.write('', () => process.stdout.write('', () => process.exit(code))) /* flush both pipes, then leave: never truncate the envelope */ }, () => { process.stderr.write('REFUSED SIGNER_CLI.INTERNAL\n'); process.exit(EXIT.IO) })
}
