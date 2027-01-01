// Developer Harness V3 (update B) — the owner grant tool (ops/owner-signer/grant-cli.mjs) and the acceptance request it reads (transports/acceptance-scope.mjs acceptanceRequestProblem).
// Synthetic signed policies and disposable keys in a temp directory; no network and no service. The judge of every signed grant is the check the services use, with the authority object the services derive.
import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { PassThrough } from 'node:stream'
import { fileURLToPath } from 'node:url'
import { trustRootFingerprint } from '../authority/trust-root.mjs'
import { digestOf } from '../lib/canonical.mjs'
import { MAX_REQUEST_BYTES, run } from '../ops/owner-signer/grant-cli.mjs'
import { liveAuthorityFromPolicy } from '../orchestrator/live/policy-authority.mjs'
import { ACCEPTANCE_GATES, ACCEPTANCE_NOTICE, ACCEPTANCE_REQUEST_SCHEMA, acceptanceRequestProblem, deploymentIdentity, grantMessage, verifyAcceptanceGrant } from '../transports/acceptance-scope.mjs'
import { keyPair, makeSignedPolicy, sid } from './support/signed-policy.mjs'

const V3 = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const tmp = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'v3z-grant-'))); after(() => rmSync(tmp, { recursive: true, force: true }))
let counter = 0; const fresh = (name) => path.join(tmp, `${counter++}-${name}`)
const put = (name, content) => { const f = fresh(name); writeFileSync(f, typeof content === 'string' ? content : `${JSON.stringify(content, null, 2)}\n`); return f }
const sha256 = (b) => createHash('sha256').update(b).digest('hex')
const MIN = 60_000; const NOW = Date.parse('2026-12-02T00:00:00Z'); const BASE = 'c'.repeat(40); const ACC = sid(15)
const S = makeSignedPolicy(); const A = liveAuthorityFromPolicy(S.policy).authority; const EXPIRES = S.envelope.statement.expires_at
const pem = (k, o = {}) => k.privateKey.export({ type: 'pkcs8', format: 'pem', ...o })
const call = (port, op, args = {}) => ({ port, op, args })
const VIEW = call('remote_reader', 'read_view')
const request = (over = {}) => ({ schema: ACCEPTANCE_REQUEST_SCHEMA, version: 1, gate: 'G-REMOTE-READER', baseline: BASE, policy_revision: S.revision, calls: [VIEW], ...over })

/** Runs the tool. `reply(phrase)` is the line typed after the display (null = the input is closed, undefined = nobody answers); `first` are the lines sent before it. */
async function tool({ policy = S.envelope, req = request(), key = pem(S.root), minutes = 60, out = fresh('grant.json'), argv = null, first = [], reply = (p) => p, nowMs = NOW, timeoutMs = 20_000 } = {}) {
  const err = []; const stdin = new PassThrough(); for (const l of first) stdin.write(`${l}\n`)
  const write = (s) => { err.push(String(s)); const m = /^To sign, type exactly: {2}(.*)\n$/.exec(String(s)); if (!m) return
    const line = reply(m[1]); if (line === null) stdin.end(); else if (line !== undefined) stdin.write(`${line}\n`) }
  const code = await run({ argv: argv ?? ['--policy', put('policy.json', policy), '--request', put('request.json', req), '--key', put('key.pem', key), '--valid-minutes', String(minutes), '--out', out], stdin, stderr: { write }, nowMs, timeoutMs })
  return { code, err: err.join(''), out, envelope: existsSync(out) ? JSON.parse(readFileSync(out, 'utf8')) : null }
}
/** the services' own judgement of a signed grant */
const judge = (envelope, now = NOW + 5 * MIN) => verifyAcceptanceGrant(envelope, { policy: S.policy, authority: A, role: ACCEPTANCE_GATES[envelope.grant.gate].role, baseline: BASE, now })
/** refused before anything was shown, asked or written */
async function refusedUnasked(o, exit, code, detail = '') {
  const r = await tool(o); const lines = r.err.split('\n'); const at = lines.findIndex((l) => l.startsWith('REFUSED')); assert.equal(lines[at], `REFUSED GRANT_CLI.${code}`, r.err.slice(0, 300)); assert.equal(r.code, exit, r.err)
  assert.ok(lines.slice(0, at).every((l) => l.startsWith('Type the passphrase of the root key')), 'nothing but the question for the passphrase comes before the refusal')
  assert.ok(r.err.includes(detail), r.err); assert.doesNotMatch(r.err, /To sign/); assert.equal(r.envelope, null); return r
}

const T = 'dh3-acceptance-0123abcd'
const CALLS = {
  'G-REMOTE-READER': [VIEW, call('release_range', 'read_main'), call('ci_observer', 'read_checks', { sha: 'a'.repeat(40) })],
  'G-PRODUCTION-READER': [call('production_reader', 'read_runs'), call('production_reader', 'read_runtime'), call('production_reader', 'read_artifacts', { run_id: 7 }), VIEW],
  'G-MERGE-STRATEGY-VERIFIED': [call('acceptance_reader', 'read_merge_strategy')],
  'G-INTENT-EVALUATOR': [call('acceptance_reader', 'observe_main')],
  'G-TELEGRAM-LIVE': [call('owner_notifier', 'send_notice', { text: ACCEPTANCE_NOTICE.text, dedupe_key: 'acceptance-0123456789abcdef' })],
  'G-LIVE-ADAPTER': [call('worker_lifecycle', 'ensure_worker', { task_id: T }), call('worker_lifecycle', 'worker_liveness'), call('session_execution', 'run_unit', { task_id: T, execution_id: `${T}-x1`, stage: 'implementing' })],
  'G-LIVE-RECOVERY-ADAPTERS': [call('worker_lifecycle', 'stop_worker')],
}
/** the gates of later milestones: no grant under the ceiling M1 */
const ABOVE = ['G-PRODUCTION-READER', 'G-MERGE-STRATEGY-VERIFIED']

test('grant tool: for every gate, the signed grant is the one the owner was shown and the one the service accepts; every fact but the calls and the baseline comes from the signed policy', async () => {
  assert.deepEqual(Object.keys(CALLS).sort(), Object.keys(ACCEPTANCE_GATES).sort(), 'every gate is covered')
  const ids = new Set()
  for (const [gate, calls] of Object.entries(CALLS)) {
    if (ABOVE.includes(gate)) { await refusedUnasked({ req: request({ gate, calls }) }, 3, 'REQUEST_INVALID', 'MILESTONE.ABOVE_CEILING'); continue } // the owner is never asked for it
    const r = await tool({ req: request({ gate, calls }) }); assert.equal(r.code, 0, `${gate}: ${r.err}`)
    const g = r.envelope.grant; const v = judge(r.envelope); assert.deepEqual([v.ok, v.principal], [true, ACC], `${gate}: ${v.code}`); ids.add(g.grant_id)
    assert.deepEqual({ ...deploymentIdentity(A) }, { policy_revision: g.policy_revision, runtime_closure: g.runtime_closure, transport_pins_digest: g.transport_pins_digest, helper_pins_digest: g.helper_pins_digest })
    assert.deepEqual([g.gate, g.baseline, g.principal_sid, g.not_before, g.not_after], [gate, BASE, ACC, NOW, NOW + 60 * MIN]); assert.equal(g.role, ACCEPTANCE_GATES[gate].role)
    assert.deepEqual(g.calls, calls.map((c) => ({ port: c.port, op: c.op, call_digest: digestOf({ port: c.port, op: c.op, args: c.args }) })))
    assert.ok(r.err.includes(`SIGNED BYTES SHA256: ${sha256(grantMessage(g))}\n`), 'the digest shown is the digest of the signed bytes'); assert.ok(r.err.includes(`  ${grantMessage(g).toString('utf8').split('\n')[1]}\n`), 'the signed text was shown')
    assert.ok(r.err.includes(`type exactly:  SIGN GRANT ${sha256(grantMessage(g)).slice(0, 16)} ${gate}\n`)); assert.ok(r.err.includes(`SIGNED GRANT ${g.grant_id}\n`))
  }
  assert.equal(ids.size, Object.keys(CALLS).length - ABOVE.length, 'every grant has its own id')
})

test('grant tool display: accounts, window, root key and every call with its COMPLETE arguments; text from the request cannot move or hide anything; an operation that changes something says so', async () => {
  const long = 'x'.repeat(5000); const r = await tool({ req: request({ calls: [call('remote_reader', 'read_view', { note: `${long}END`, trick: '\u202egnp.exe\u001b[2J\nVALID UNTIL never' })] }) }); assert.equal(r.code, 0, r.err)
  assert.ok(r.err.includes(`${long}END`), 'a long argument is shown to its end'); assert.ok(r.err.includes('\\u202egnp.exe\\u001b[2J\\nVALID UNTIL never')); assert.doesNotMatch(r.err, /[\u202e\u001b]/); assert.equal(r.err.split('\n').filter((l) => l.startsWith('VALID UNTIL')).length, 1)
  assert.ok(r.err.includes(`WHO MAY ASK      dh3-acceptance  (${ACC})`)); assert.ok(r.err.includes(`dh3-reader, role delivery_verifier  (${sid(3)})`)); assert.ok(r.err.includes(`BASELINE         commit ${BASE}`))
  assert.match(r.err, /\nTIME +from this device's clock: compare it with the host's before you sign\nVALID FROM/); assert.ok(r.err.includes('VALID FROM       2026-12-02T00:00:00.000Z')); assert.ok(r.err.includes('VALID UNTIL      2026-12-02T01:00:00.000Z')); assert.ok(r.err.includes('(60 minutes)')); assert.ok(r.err.includes(trustRootFingerprint(S.root.spki)))
  const w = await tool({ req: request({ gate: 'G-LIVE-ADAPTER', calls: CALLS['G-LIVE-ADAPTER'] }) })
  assert.match(w.err, /1\. CHANGES {2}worker_lifecycle\.ensure_worker/); assert.match(w.err, /2\. reads {4}worker_lifecycle\.worker_liveness/); assert.match(w.err, /3\. CHANGES {2}session_execution\.run_unit/)
})

test('grant tool: the owner must TYPE the exact phrase; "y", an empty line, another gate or case, closed input and a timeout sign nothing', async () => {
  for (const reply of [() => 'y', () => '', (p) => p.toLowerCase(), (p) => ` ${p}`, (p) => p.replace('G-REMOTE-READER', 'G-LIVE-ADAPTER'), (p) => p.split(' ').slice(0, 3).join(' '), () => null]) {
    const r = await tool({ reply }); assert.equal(r.code, 5, r.err); assert.match(r.err, /REFUSED GRANT_CLI\.NOT_CONFIRMED\n$/); assert.equal(r.envelope, null); assert.doesNotMatch(r.err, /SIGNED GRANT/)
  }
  const t = await tool({ reply: () => undefined, timeoutMs: 60 }); assert.equal(t.code, 5); assert.equal(t.envelope, null)
  assert.equal((await tool({ reply: (p) => `${p}\r` })).code, 0, 'a Windows line ending is not part of the phrase')
})

test('grant tool key: only the key of the policy owner root signs, and a wrong key is refused before the owner is asked; the passphrase of an encrypted key is the first line', async () => {
  await refusedUnasked({ key: pem(keyPair()) }, 6, 'ROOT_KEY_MISMATCH'); await refusedUnasked({ key: 'not a key' }, 6, 'KEY_UNREADABLE')
  const key = pem(S.root, { cipher: 'aes-256-cbc', passphrase: 'five random words here' })
  await refusedUnasked({ key, first: ['another passphrase'] }, 6, 'KEY_UNREADABLE')
  const r = await tool({ key, first: ['five random words here'] }); assert.equal(r.code, 0, r.err); assert.equal(judge(r.envelope).ok, true); assert.doesNotMatch(r.err, /five random|PRIVATE KEY|NOT encrypted/); assert.match(r.err, /^Type the passphrase of the root key, then Enter/)
  assert.match((await tool()).err, /\nWARNING +the root key file is NOT encrypted[^\n]*\nTo sign, type exactly/, 'a key without a passphrase is a warning just above the phrase')
  // a policy that is consistent in itself, under a root of somebody else: only the key check can tell
  const foreign = makeSignedPolicy(); await refusedUnasked({ policy: foreign.envelope, req: request({ policy_revision: foreign.revision }) }, 6, 'ROOT_KEY_MISMATCH')
})

test('grant tool policy: it must be signed by the root it names, unchanged and valid now; it must be a live policy that names the acceptance account', async () => {
  await refusedUnasked({ nowMs: EXPIRES + 1 }, 3, 'POLICY_INVALID', 'POLICY.SIGNED_EXPIRED'); await refusedUnasked({ nowMs: S.envelope.statement.issued_at - 60 * MIN }, 3, 'POLICY_INVALID', 'POLICY.SIGNED_FROM_FUTURE')
  const changed = structuredClone(S.envelope); changed.bundle.contract.live_authority.accounts.roles.acceptance_client.sid = sid(99); await refusedUnasked({ policy: changed }, 3, 'POLICY_INVALID')
  const forged = structuredClone(S.envelope); forged.statement.expires_at -= 1; await refusedUnasked({ policy: forged }, 3, 'POLICY_INVALID', 'POLICY.SIGNATURE_INVALID')
  for (const bad of ['', '[]', '7', 'null', '{"a":1,"a":2}', '{"bundle":null}', '{"bundle":{"contract":{}}}']) await refusedUnasked({ policy: bad }, 3, 'POLICY_INVALID')
  const plain = makeSignedPolicy({ withLiveAuthority: false, root: S.root }); await refusedUnasked({ policy: plain.envelope, req: request({ policy_revision: plain.revision }) }, 3, 'POLICY_NOT_LIVE')
  const nobody = makeSignedPolicy({ root: S.root, edit: (la) => { delete la.accounts.roles.acceptance_client } }); assert.ok(nobody.policy); await refusedUnasked({ policy: nobody.envelope, req: request({ policy_revision: nobody.revision }) }, 3, 'ACCOUNT_NOT_PROVISIONED', 'acceptance_client')
  await refusedUnasked({ req: request({ policy_revision: 'e'.repeat(64) }) }, 3, 'REQUEST_FOR_ANOTHER_POLICY')
})

test('acceptance request: exact shape, a known gate, and only calls that gate allows, as often and with such arguments as it allows; the tool refuses every other request before the owner is asked', async () => {
  for (const [gate, calls] of Object.entries(CALLS)) assert.equal(acceptanceRequestProblem(request({ gate, calls })), ABOVE.includes(gate) ? 'MILESTONE.ABOVE_CEILING' : null, gate)
  const M = 'ACCEPTANCE.REQUEST_MALFORMED'; const bad = (over, code = M) => [request(over), code]
  const cases = [bad({ schema: 'x' }), bad({ version: 2 }), bad({ principal_sid: ACC }), bad({ not_after: NOW }), bad({ baseline: 'main' }), bad({ baseline: [BASE] }), bad({ policy_revision: [S.revision] }), bad({ gate: ['G-REMOTE-READER'] }), bad({ calls: [] }), bad({ calls: {} }),
    bad({ calls: [{ ...VIEW, args: [] }] }), bad({ calls: [{ ...VIEW, port: ['remote_reader'] }] }), bad({ calls: [{ ...VIEW, call_digest: 'a'.repeat(64) }] }), bad({ calls: [{ port: 'remote_reader', op: 'read_view' }] }), bad({ calls: Array(33).fill(VIEW) }), bad({ calls: [call('remote_reader', 'read_view', { n: -0 })] }),
    bad({ gate: 'G-UNKNOWN' }, 'ACCEPTANCE.GATE_UNKNOWN'), bad({ gate: 'toString' }, 'ACCEPTANCE.GATE_UNKNOWN'), bad({ calls: [call('production_reader', 'read_runs')] }, 'ACCEPTANCE.OP_NOT_IN_GATE'), bad({ calls: [call('publisher', 'push_branch')] }, 'ACCEPTANCE.OP_NOT_IN_GATE'),
    bad({ calls: Array(4).fill(VIEW) }, 'ACCEPTANCE.CALL_BOUND_EXCEEDED'), bad({ gate: 'G-LIVE-ADAPTER', calls: [call('worker_lifecycle', 'ensure_worker', { task_id: 'task-prod-1' })] }, 'ACCEPTANCE.RESOURCE_OUT_OF_SCOPE'),
    bad({ gate: 'G-TELEGRAM-LIVE', calls: [call('owner_notifier', 'send_notice', { text: 'free text', dedupe_key: 'acceptance-0123456789abcdef' })] }, 'ACCEPTANCE.RESOURCE_OUT_OF_SCOPE')]
  for (const [req, code] of cases) { assert.equal(acceptanceRequestProblem(req), code, JSON.stringify(req).slice(0, 300)); if (!JSON.stringify(req).includes('"n":0')) await refusedUnasked({ req }, 3, 'REQUEST_INVALID', code) }
  assert.equal(acceptanceRequestProblem(null), M); assert.equal(acceptanceRequestProblem([]), M); assert.equal(acceptanceRequestProblem(request({ calls: Array(3).fill(VIEW) })), null, 'the bound itself is allowed')
  for (const [text, code] of [['{"gate":1,"gate":2}', 'JSON.DUPLICATE_KEY'], ['x', 'JSON.SYNTAX'], [JSON.stringify(request({ calls: [call('remote_reader', 'read_view', { note: 'x'.repeat(MAX_REQUEST_BYTES) })] })), 'JSON.TOO_LARGE']]) await refusedUnasked({ req: text }, 3, 'REQUEST_INVALID', code)
})

test('grant tool window: from now for 1 to 120 minutes, and never beyond the policy', async () => {
  for (const minutes of [0, 121, 999, '01', '1.5', '-5', 'x', '1e2']) await refusedUnasked({ minutes }, 2, 'USAGE')
  for (const minutes of [1, 120]) { const r = await tool({ minutes }); assert.equal(r.code, 0, r.err); assert.equal(r.envelope.grant.not_after - r.envelope.grant.not_before, minutes * MIN); assert.equal(judge(r.envelope, NOW + minutes * MIN - 1).ok, true); assert.equal(judge(r.envelope, NOW + minutes * MIN).code, 'ACCEPTANCE.GRANT_NOT_CURRENT') }
  assert.equal((await tool({ nowMs: EXPIRES - 60 * MIN })).code, 0, 'ending with the policy is allowed'); await refusedUnasked({ nowMs: EXPIRES - 60 * MIN + 1 }, 3, 'WINDOW_BEYOND_POLICY')
})

test('grant tool self-check: a grant the services would refuse is not written, even after the owner confirmed it', async () => {
  // the loader accepts a second role on the acceptance account; the services' grant check does not
  const P = makeSignedPolicy({ root: S.root, edit: (la) => { la.accounts.roles.notifier = { ...la.accounts.roles.acceptance_client, handle_id: 'notifier' } } }); assert.ok(P.policy, P.problems?.join())
  const r = await tool({ policy: P.envelope, req: request({ policy_revision: P.revision }) }); assert.equal(r.code, 8, r.err); assert.match(r.err, /REFUSED GRANT_CLI\.SELF_CHECK_FAILED\n {2}ACCEPTANCE\.PRINCIPAL_MISMATCH\n$/); assert.equal(r.envelope, null)
})

test('grant tool: arguments are strict, and an existing output is never overwritten', async () => {
  const full = () => ['--policy', put('p.json', S.envelope), '--request', put('r.json', request()), '--key', put('k.pem', pem(S.root)), '--valid-minutes', '60', '--out', fresh('g.json')]
  for (const i of [0, 2, 4, 6, 8]) await refusedUnasked({ argv: full().toSpliced(i, 2) }, 2, 'USAGE')
  for (const extra of [['--now', '1'], ['--yes'], ['--out', 'twice.json'], ['positional']]) await refusedUnasked({ argv: [...full(), ...extra] }, 2, 'USAGE')
  await refusedUnasked({ argv: [] }, 2, 'USAGE')
  const out = put('exists.json', 'kept'); const argv = full().with(9, out); const r = await tool({ argv }); assert.equal(r.code, 7); assert.match(r.err, /^REFUSED GRANT_CLI\.OUTPUT_NOT_WRITTEN/); assert.equal(readFileSync(out, 'utf8'), 'kept')
  const late = fresh('late.json'); const l = await tool({ argv: full().with(9, late), reply: (p) => { writeFileSync(late, 'kept'); return p } }); assert.equal(l.code, 7); assert.equal(readFileSync(late, 'utf8'), 'kept', 'also when the file appears while the owner reads')
})

test('grant tool as a program: one full round over real pipes and the real clock; stdout stays empty', async () => {
  const P = makeSignedPolicy({ issuedAt: Date.now() - MIN }); const out = fresh('grant.json')
  const start = (argv) => { const p = spawn(process.execPath, [path.join(V3, 'ops/owner-signer/grant-cli.mjs'), ...argv], { stdio: 'pipe', windowsHide: true }); let err = ''; let std = ''; let asked = false
    p.stdout.on('data', (d) => { std += d }); p.stderr.on('data', (d) => { err += d; const m = /To sign, type exactly: {2}(.*)\r?\n/.exec(err); if (m && !asked) { asked = true; p.stdin.write(`${m[1]}\n`) } })
    return new Promise((resolve, reject) => { p.on('error', reject); p.on('close', (code) => resolve({ code, err, std })) }) }
  const r = await start(['--policy', put('policy.json', P.envelope), '--request', put('request.json', request({ policy_revision: P.revision })), '--key', put('key.pem', pem(P.root)), '--valid-minutes', '10', '--out', out])
  assert.deepEqual([r.code, r.std], [0, ''], r.err); const envelope = JSON.parse(readFileSync(out, 'utf8'))
  assert.equal(verifyAcceptanceGrant(envelope, { policy: P.policy, authority: liveAuthorityFromPolicy(P.policy).authority, role: 'delivery_verifier', baseline: BASE, now: Date.now() }).ok, true)
  const u = await start([]); assert.deepEqual([u.code, u.std], [2, '']); assert.match(u.err, /^REFUSED GRANT_CLI\.USAGE/)
})

test('grant tool imports: the policy signer does not load the acceptance code; the grant tool loads the policy signer and the services\' grant check, and no service, transport, ledger, issuer or acceptance client', () => {
  const closure = (entry) => { const seen = new Set(); const stack = [entry]
    while (stack.length) { const f = stack.pop(); if (seen.has(f)) continue; seen.add(f); const text = readFileSync(path.join(V3, f), 'utf8'); assert.doesNotMatch(text, /\bimport\s*\(/, `${f}: no dynamic import`)
      for (const m of text.matchAll(/^(?:import|export)\s[^\n]*?from\s*['"](\.[^'"]+)['"]|^import\s*['"](\.[^'"]+)['"]/gm)) stack.push(path.posix.join(path.posix.dirname(f), m[1] ?? m[2])) }
    return [...seen].sort() }
  const signer = closure('ops/owner-signer/policy-cli.mjs')
  assert.deepEqual(signer, ['authority/contract.mjs', 'authority/policy-version.mjs', 'authority/trust-root.mjs', 'lib/canonical.mjs', 'lib/paths.mjs', 'lib/policy-summary.mjs', 'lib/strict-json.mjs', 'lib/worker-not-attested.mjs', 'ops/owner-signer/policy-cli.mjs', 'orchestrator/milestones.mjs'])
  assert.deepEqual(closure('ops/owner-signer/grant-cli.mjs').filter((f) => !signer.includes(f)), ['ops/owner-signer/grant-cli.mjs', 'orchestrator/activation-gates.mjs', 'orchestrator/effects/brands.mjs', 'orchestrator/live/adapter-ports.mjs', 'orchestrator/live/custody.mjs', 'orchestrator/live/escalation.mjs', 'orchestrator/live/trusted-runtime.mjs', 'orchestrator/milestone-state.mjs', 'transports/acceptance-scope.mjs'],
    'a new file here must also go into the signing kit')
})
