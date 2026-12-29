// V3 update B, part 7 — ops/acceptance/acceptance-main.mjs, the program the owner runs as dh3-acceptance: the strict configuration, `prepare`, and `run` end to end for the reader's four gates: the request is signed by the
// real owner grant tool, answered by the real reader entry through the stub of the native pipe helper, and judged by the reviewer's check beside the service's own exported rows.
// Synthetic signed policies, disposable keys and a GitHub double only (support/reader-fixture.mjs): no account, credential, pipe helper binary or network is involved, and no gate is closed by this file.
// The scenarios run in a CHILD process of this very file (argv[2] === 'v3z-child') with a minimal environment, because the policy's runtime pin names exactly that process.
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { sign } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { PassThrough } from 'node:stream'
import { fileURLToPath } from 'node:url'
import { SYSTEM_SID } from '../infra/accounts.mjs'
import { digestOf } from '../lib/canonical.mjs'
import { checkAcceptanceEvidence } from '../ops/acceptance/acceptance-evidence.mjs'
import { ACCEPTANCE_CLIENT_SCHEMA, GATE_CALLS, acceptanceConfigProblem, acceptancePaths, runProgram, verifyAcceptanceRoot } from '../ops/acceptance/acceptance-main.mjs'
import { run as signGrant } from '../ops/owner-signer/grant-cli.mjs'
import { liveAuthorityFromPolicy } from '../orchestrator/live/policy-authority.mjs'
import { ACCEPTANCE_FRAME_BYTES, ACCEPTANCE_GATES, acceptanceRequestProblem, grantMessage } from '../transports/acceptance-scope.mjs'
import { exportEvidence, startReader } from '../transports/reader/reader-entry.mjs'
import { prepareAcceptanceGrant } from './support/acceptance-grant.mjs'
import { BASE, MAIN, REPO, RUN, ace, fakeCollect, pfDir, readerFixture } from './support/reader-fixture.mjs'
import { keyPair, sid } from './support/signed-policy.mjs'

const V3 = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const CHILD = process.argv[2] === 'v3z-child'
const dirs = []; const cleanup = () => { for (const d of dirs) try { rmSync(d, { recursive: true, force: true }) } catch { /* best effort */ } }
if (CHILD) process.on('exit', cleanup); else after(cleanup)
const tmpdir = () => { const d = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'v3z-am-'))); dirs.push(d); return d }
const read = (f) => JSON.parse(readFileSync(f, 'utf8'))
const ACC = sid(15); const ACCOUNT = 'dh3-acceptance'; const GATES = ['G-REMOTE-READER', 'G-PRODUCTION-READER', 'G-MERGE-STRATEGY-VERIFIED', 'G-INTENT-EVALUATOR']
const call = (port, op, args = {}) => ({ port, op, args })
const EXPECTED = {
  'G-REMOTE-READER': [call('release_range', 'read_main'), call('remote_reader', 'read_view'), call('ci_observer', 'read_checks', { head_sha: BASE })],
  'G-PRODUCTION-READER': [call('production_reader', 'read_runs'), call('production_reader', 'read_runtime'), call('production_reader', 'read_artifacts', { run_id: 7 }), call('production_reader', 'read_artifacts', { run_id: 8 }), call('remote_reader', 'read_view')],
  'G-MERGE-STRATEGY-VERIFIED': [call('acceptance_reader', 'read_merge_strategy')], 'G-INTENT-EVALUATOR': [call('acceptance_reader', 'observe_main')] }

/** the machine of reader-fixture.mjs plus the second account: its own profile, root and copy of the policy, and its configuration file */
function bench(o = {}) {
  const f = readerFixture(tmpdir(), o); const profile = path.join(f.tmp, 'acc'); const root = path.join(profile, 'AppData', 'Local', 'PatelRep', 'dh3'); mkdirSync(path.join(root, 'service'), { recursive: true })
  const P = acceptancePaths(root); writeFileSync(P.policy, JSON.stringify(f.signed.envelope)); const dir = path.join(pfDir(f.tmp), 'PatelRep', 'dh3-service'); mkdirSync(dir)
  const config = { schema: ACCEPTANCE_CLIENT_SCHEMA, version: 1, root, policy_pin: f.signed.revision, policy_bootstrap: { revision: f.signed.revision, sequence: 1 }, acceptance_baseline: BASE, production_run_ids: [7, 8] }
  const b = { f, P, config, profile, dir, sent: 0 }
  b.deps = { collect: fakeCollect(profile, { sid: ACC, account: ACCOUNT, pf: pfDir(f.tmp) }), launcher: process.execPath, endpointFor: (h) => { b.sent += 1; return f.deps.endpointFor(h) } } // an endpoint is asked for only when a run starts
  b.program = (mode, { over = {}, deps = {}, trust = { ok: true, root: f.trustRoot } } = {}) => { const file = path.join(dir, 'acceptance.json'); writeFileSync(file, JSON.stringify({ ...config, ...over })); return runProgram([file, mode], { readTrustRoot: () => trust, deps: { ...b.deps, ...deps } }) }
  b.reader = async () => { const s = await startReader({ config: { ...f.config }, trustRoot: f.trustRoot, deps: f.deps }); assert.equal(s.ok, true, JSON.stringify(s)); return s }
  b.rows = () => { const e = exportEvidence({ config: { ...f.config }, deps: f.deps }); assert.equal(e.ok, true, e.code); return e.report.rows }
  b.runs = () => (existsSync(P.folder) ? readdirSync(P.folder).filter((x) => x.startsWith('run-')) : [])
  b.authority = liveAuthorityFromPolicy(f.signed.policy).authority; return b
}
/** the OWNER's step, with the real tool of the signing device: the request file of `prepare` in, the grant file of `run` out */
async function ownerSigns(b, gate) {
  const policy = path.join(b.f.tmp, 'usb-policy.json'); const key = path.join(b.f.tmp, 'usb-key.pem'); writeFileSync(policy, JSON.stringify(b.f.signed.envelope)); writeFileSync(key, b.f.signed.root.privateKey.export({ type: 'pkcs8', format: 'pem' }))
  const stdin = new PassThrough(); let err = ''; const write = (s) => { err += s; const m = /^To sign, type exactly: {2}(.*)\n$/.exec(s); if (m) stdin.write(`${m[1]}\n`) }
  const code = await signGrant({ argv: ['--policy', policy, '--request', b.P.request(gate), '--key', key, '--valid-minutes', '30', '--out', b.P.grant(gate)], stdin, stderr: { write } }); assert.equal(code, 0, err)
}
/** a grant made by hand (for the grants the tool would never sign) */
const grantFile = (b, slot, { gate = slot, calls = EXPECTED[gate], root = b.f.signed.root, from = -60_000, to = 600_000, over = {} } = {}) => {
  const g = { ...prepareAcceptanceGrant({ gate, calls, baseline: BASE, authority: b.authority, notBefore: Date.now() + from, notAfter: Date.now() + to }), ...over }
  const envelope = { grant: g, signature: { alg: 'ed25519', key_id: b.f.signed.trustRoot.key_id, value: sign(null, grantMessage(g), root.privateKey).toString('base64') } }; writeFileSync(b.P.grant(slot), JSON.stringify(envelope)); return envelope
}

if (!CHILD)
  test('acceptance config: exactly the schema; every key is required; a test option, an unknown key and an ill-typed value each refuse with their own code', () => {
  const base = { schema: ACCEPTANCE_CLIENT_SCHEMA, version: 1, root: 'C:\\Users\\dh3-acceptance\\AppData\\Local\\PatelRep\\dh3', policy_pin: 'a'.repeat(64), policy_bootstrap: { revision: 'b'.repeat(64), sequence: 1 }, acceptance_baseline: BASE, production_run_ids: [7] }
  const p = (over) => acceptanceConfigProblem({ ...base, ...over }, { platform: 'win32' }); assert.equal(p({}), null); assert.equal(p({ production_run_ids: [1, 2, 3, 4, 5, 6, 7, 8, 9, Number.MAX_SAFE_INTEGER] }), null, 'ten')
  for (const k of ['launcher', 'pipe_endpoint', 'allow_expired', 'clock']) assert.equal(p({ [k]: 1 }), `SERVICE.CONFIG_TEST_OPTION:${k}`, k)
  for (const k of ['gate', 'calls', 'folder', 'grant', 'measure_closure_paths', 'account', 'trust_root']) assert.equal(p({ [k]: 1 }), `SERVICE.CONFIG_UNKNOWN_KEY:${k}`, k)
  assert.equal(Object.keys(base).length, 7); for (const k of Object.keys(base)) { const { [k]: _gone, ...rest } = base; assert.equal(acceptanceConfigProblem(rest, { platform: 'win32' }), `SERVICE.CONFIG_MISSING:${k}`, k) }
  const bad = (over, k) => assert.equal(p(over), `SERVICE.CONFIG_INVALID:${k}`, JSON.stringify(over))
  for (const v of ['main', 'A'.repeat(40), 'a'.repeat(39), `${BASE}\n`, null, [BASE]]) bad({ acceptance_baseline: v }, 'acceptance_baseline')
  for (const v of [null, 7, '7', {}, [], [0], [-1], [1.5], ['7'], [7, 7], [2 ** 53], [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]]) bad({ production_run_ids: v }, 'production_run_ids')
  bad({ schema: 'patelrep.developer-harness-v3.reader-service' }, 'schema'); bad({ policy_pin: 'main' }, 'policy_pin'); bad({ policy_bootstrap: {} }, 'policy_bootstrap'); bad({ root: 'C:\\x' }, 'root')
  const P = acceptancePaths(base.root, 'win32'); const D = `${base.root}\\service\\acceptance`; assert.deepEqual([P.folder, P.lastRun, P.request('G-X'), P.grant('G-X'), P.run('G-X', 'e'.repeat(64))], [D, `${D}\\last-run.json`, `${D}\\request-G-X.json`, `${D}\\grant-G-X.json`, `${D}\\run-G-X-${'e'.repeat(16)}`])
  for (const x of [P.policy, P.policyState, P.status]) assert.ok(x.startsWith(`${base.root}\\service\\`), x)
})

if (!CHILD)
  test('acceptance calls: exactly these calls for exactly the reader\'s four gates; each request is one the signing device accepts, up to the bound of the run ids', () => {
  assert.deepEqual(Object.keys(GATE_CALLS), GATES); const c = { acceptance_baseline: BASE, production_run_ids: [7, 8] }
  for (const gate of GATES) { assert.deepEqual(GATE_CALLS[gate](c), EXPECTED[gate], gate); assert.equal(ACCEPTANCE_GATES[gate].role, 'delivery_verifier') }
  const request = (gate, n) => ({ schema: 'patelrep.developer-harness-v3.acceptance-request', version: 1, gate, baseline: BASE, policy_revision: 'a'.repeat(64), calls: GATE_CALLS[gate]({ ...c, production_run_ids: Array.from({ length: n }, (_, i) => i + 1) }) })
  for (const gate of GATES) assert.equal(acceptanceRequestProblem(request(gate, 10)), null, gate); assert.equal(acceptanceRequestProblem(request('G-PRODUCTION-READER', 11)), 'ACCEPTANCE.CALL_BOUND_EXCEEDED', 'the bound of the configuration is the bound of the gate')
})

if (!CHILD)
  test('acceptance root gate: only dh3-acceptance of this machine, on its own protected root; the folder of the grants is held to the same rule', () => {
  const tmp = tmpdir(); const root = path.join(tmp, 'AppData', 'Local', 'PatelRep', 'dh3'); const P = acceptancePaths(root); mkdirSync(P.folder, { recursive: true })
  const gate = (o = {}) => verifyAcceptanceRoot({ root }, { collect: fakeCollect(tmp, { sid: ACC, account: ACCOUNT, ...o }) }); assert.equal(gate(), null)
  for (const account of ['dh3-reader', 'dh3-controller', 'henil']) assert.equal(gate({ account }), 'SERVICE.NOT_THE_ACCOUNT_OF_THIS_ROLE', account)
  assert.equal(gate({ who: null }), 'SERVICE.ACCOUNT_UNKNOWN'); assert.equal(gate({ running: { sid: ACC, profile_path: path.join(tmp, 'other') } }), 'SERVICE.ROOT_NOT_PROFILE_ROOT')
  for (const x of [P.dir, P.folder]) { assert.equal(gate({ pathAces: (p) => (p === x ? [ace(ACC), ace(SYSTEM_SID), ace(RUN)] : undefined) }), 'SERVICE.ROOT_GRANTS_OTHER_PRINCIPAL', x); assert.equal(gate({ badChain: (p) => p === x }), 'SERVICE.ROOT_UNSAFE:ROOT.PATH_THROUGH_REPARSE_POINT', x) }
})

const SCENARIOS = {}
SCENARIOS.prepare = async () => {
  const b = bench(); const { P } = b; const no = async (code, o) => { assert.deepEqual(await b.program('prepare', o), { exit: 2, code }); assert.equal(existsSync(P.folder), false, `${code}: nothing was made`) }
  await no('SERVICE.CONFIG_INVALID:production_run_ids', { over: { production_run_ids: [] } }); await no('SERVICE.NOT_THE_ACCOUNT_OF_THIS_ROLE', { deps: { collect: fakeCollect(b.profile, { sid: ACC, account: 'dh3-reader', pf: pfDir(b.f.tmp) }) } }); assert.equal(existsSync(P.status), false, 'another account writes nothing')
  await no('SERVICE.TRUST_ROOT_REFUSED:TRUST_ROOT.NOT_INSTALLED', { trust: { ok: false, code: 'TRUST_ROOT.NOT_INSTALLED' } }); assert.deepEqual([read(P.status).schema, read(P.status).state], ['patelrep.developer-harness-v3.acceptance-status', 'refused'])
  await no('SERVICE.POLICY_PIN_MISMATCH', { over: { policy_pin: 'f'.repeat(64) } }); await no('ACCEPTANCE.ACCOUNT_NOT_THE_PRINCIPAL', { deps: { collect: fakeCollect(b.profile, { sid: sid(9), account: ACCOUNT, pf: pfDir(b.f.tmp) }) } })
  const policy = readFileSync(P.policy); rmSync(P.policy); await no('SERVICE.POLICY_UNREADABLE'); writeFileSync(P.policy, policy)
  // the four requests; written again after a change of the configuration
  const check = (over = {}) => { for (const gate of GATES) { const r = read(P.request(gate)); assert.equal(acceptanceRequestProblem(r), null, gate); assert.deepEqual([r.gate, r.policy_revision, r.baseline, r.calls], [gate, b.f.signed.revision, over.acceptance_baseline ?? BASE, GATE_CALLS[gate]({ ...b.config, ...over })]) } }
  const r = await b.program('prepare'); assert.equal(r.exit, 0, JSON.stringify(r)); assert.deepEqual(r.out, { ok: true, policy_revision: b.f.signed.revision, baseline: BASE, requests: GATES.map((gate) => ({ gate, calls: EXPECTED[gate].length, file: P.request(gate) })) }); check(); assert.deepEqual(readdirSync(P.folder).sort(), GATES.map((g) => `request-${g}.json`).sort())
  const over = { acceptance_baseline: 'e'.repeat(40), production_run_ids: [9] }; assert.equal((await b.program('prepare', { over })).exit, 0); check(over); assert.equal(b.sent, 0); assert.equal(existsSync(P.policyState), false, 'this program stores no accepted revision')
  // the folder must be a real folder of this root
  rmSync(P.folder, { recursive: true }); writeFileSync(P.folder, 'x'); assert.deepEqual(await b.program('prepare'), { exit: 2, code: 'ACCEPTANCE.FOLDER_NOT_MADE' }); rmSync(P.folder); const elsewhere = path.join(b.f.tmp, 'elsewhere'); mkdirSync(elsewhere)
  symlinkSync(elsewhere, P.folder, 'junction'); assert.deepEqual(await b.program('prepare'), { exit: 2, code: 'ACCEPTANCE.FOLDER_NOT_MADE' }); assert.deepEqual(readdirSync(elsewhere), [])
}

SCENARIOS.run = async () => {
  // the whole way for the four gates: prepare, the owner signs with the real tool, run, the service's own rows, the reviewer's check
  const b = bench(); const { P, f } = b; assert.deepEqual(await b.program('run'), { exit: 2, code: 'ACCEPTANCE.NO_GRANT' }, 'before prepare'); assert.equal((await b.program('prepare')).exit, 0); assert.deepEqual(await b.program('run'), { exit: 2, code: 'ACCEPTANCE.NO_GRANT' })
  for (const gate of GATES) await ownerSigns(b, gate); const s = await b.reader()
  for (const gate of GATES) rmSync(P.request(gate)) // `run` never reads a request file
  const r = await b.program('run'); assert.equal(r.exit, 0, JSON.stringify(r)); assert.equal(r.out.complete, true); assert.deepEqual(r.out.results.map((x) => [x.gate, x.outcome]), GATES.map((g) => [g, 'complete'])); const { at, ...last } = read(P.lastRun); assert.deepEqual(last, r.out); assert.ok(Number.isFinite(Date.parse(at)))
  const rows = b.rows(); const all = {}
  for (const x of r.out.results) {
    const envelope = read(P.grant(x.gate)); assert.equal(x.folder, P.run(x.gate, digestOf(envelope))); assert.deepEqual(readdirSync(x.folder).sort(), ['bodies.json', 'grant.json', 'record.json', 'request.json'])
    const [grant, record, bodies, request] = ['grant', 'record', 'bodies', 'request'].map((n) => read(path.join(x.folder, `${n}.json`))); assert.deepEqual(grant, envelope); assert.equal(digestOf(record), x.record_digest); assert.deepEqual(request.calls, EXPECTED[x.gate]); assert.equal(acceptanceRequestProblem(request), null)
    assert.equal(record.service.measured_sid, RUN); const own = rows.filter((y) => y.grant_id === x.grant_id); const c = (o) => checkAcceptanceEvidence({ envelope: grant, record, bodies, serviceRows: own, trustRoot: f.signed.plainRoot, serviceSid: RUN, ...o })
    assert.deepEqual([c().ok, c().status, c().closes_gate], [true, 'SERVICE_EVIDENCE_CONSISTENT', false], `${x.gate}: ${c().code}`); assert.equal(c({ serviceRows: rows.filter((y) => y.grant_id !== x.grant_id) }).ok, false, 'the rows of the other grants are not its rows'); all[x.gate] = bodies
  }
  assert.deepEqual(all['G-PRODUCTION-READER'][1].identities, Object.fromEntries(['api', 'ready', 'web'].map((n) => [n, { url: f.config.production_urls[n], reachable: false, status: 404 }])), 'each answer names the address it came from')
  assert.equal(rows.length, Object.values(EXPECTED).flat().length, 'one row for each call, and none else'); assert.equal(all['G-REMOTE-READER'][0].main, MAIN); assert.equal(all['G-INTENT-EVALUATOR'][0].observation.payload.details.sha, MAIN); assert.equal(all['G-MERGE-STRATEGY-VERIFIED'][0].settings.default_branch, 'main')
  for (const id of [7, 8]) assert.ok(f.seen.includes(`GET /repos/${REPO}/actions/runs/${id}/artifacts`), `run ${id}`); assert.ok(f.seen.includes(`GET /repos/${REPO}/commits/${BASE}/check-runs`)); assert.ok(f.seen.includes('GET /health'), 'the public identity address was read by the reader')
  // a second call runs nothing again, and an old grant does not hide a new one
  const seen = f.seen.length; const sent = b.sent; const bytes = readFileSync(P.lastRun, 'utf8'); assert.deepEqual(await b.program('run'), { exit: 2, code: 'ACCEPTANCE.EVERY_GRANT_ALREADY_RUN' }); assert.deepEqual([f.seen.length, b.sent, readFileSync(P.lastRun, 'utf8')], [seen, sent, bytes])
  const later = { deps: { clock: () => Date.now() + 3 * 3600_000 } }; assert.equal((await b.program('run', later)).code, 'ACCEPTANCE.EVERY_GRANT_ALREADY_RUN', 'a grant that was run and has expired since is no error')
  assert.equal((await b.program('prepare')).exit, 0); rmSync(P.grant('G-INTENT-EVALUATOR')); await ownerSigns(b, 'G-INTENT-EVALUATOR'); const n = await b.program('run'); assert.deepEqual([n.exit, n.out.complete, n.out.results.map((x) => x.outcome)], [0, true, ['already_run', 'already_run', 'already_run', 'complete']]); assert.equal(b.runs().length, 5)
  assert.equal(existsSync(P.policyState), false); await s.close()
}

SCENARIOS.refused = async () => {
  // a grant this program refuses: one fixed code, NOTHING sent, no folder, exit 3
  const b = bench(); const { P, f } = b; assert.equal((await b.program('prepare')).exit, 0); const s = await b.reader(); const I = 'G-INTENT-EVALUATOR'; const seen = f.seen.length
  const refused = async (slot, make, code, o) => { make(); const r = await b.program('run', o); assert.deepEqual([r.exit, r.out?.complete, r.out?.results], [3, false, [{ gate: slot, outcome: 'refused', code }]], JSON.stringify(r)); assert.deepEqual([b.sent, f.seen.length, b.runs(), b.rows()], [0, seen, [], []], code); rmSync(P.grant(slot)) }
  await refused(I, () => grantFile(b, I, { from: -600_000, to: -1 }), 'ACCEPTANCE.GRANT_NOT_CURRENT'); await refused(I, () => grantFile(b, I, { from: 300_000, to: 600_000 }), 'ACCEPTANCE.GRANT_NOT_CURRENT')
  await refused(I, () => grantFile(b, I, { root: keyPair() }), 'ACCEPTANCE.GRANT_SIGNATURE_INVALID'); await refused(I, () => { const e = grantFile(b, I); e.grant.not_after += 1; writeFileSync(P.grant(I), JSON.stringify(e)) }, 'ACCEPTANCE.GRANT_SIGNATURE_INVALID')
  await refused(I, () => grantFile(b, I, { over: { baseline: 'e'.repeat(40) } }), 'ACCEPTANCE.BASELINE_MISMATCH'); await refused(I, () => grantFile(b, I, { over: { policy_revision: 'e'.repeat(64) } }), 'ACCEPTANCE.POLICY_REVISION_MISMATCH'); await refused(I, () => grantFile(b, I, { over: { principal_sid: sid(1) } }), 'ACCEPTANCE.PRINCIPAL_MISMATCH')
  await refused(I, () => grantFile(b, I, { gate: 'G-MERGE-STRATEGY-VERIFIED' }), 'ACCEPTANCE.GRANT_FOR_ANOTHER_REQUEST'); await refused(I, () => grantFile(b, I, { gate: 'G-TELEGRAM-LIVE', calls: [call('owner_notifier', 'send_notice')] }), 'ACCEPTANCE.GATE_NOT_THIS_SERVICE')
  // a correctly signed grant for other calls than this configuration makes: fewer, more, another order, other arguments
  const [main, view, checks] = EXPECTED['G-REMOTE-READER']; const other = call('ci_observer', 'read_checks', { head_sha: MAIN })
  for (const calls of [[view], [main, view], [main, view, checks, main], [view, main, checks], [main, view, other]]) await refused('G-REMOTE-READER', () => grantFile(b, 'G-REMOTE-READER', { calls }), 'ACCEPTANCE.GRANT_FOR_ANOTHER_REQUEST')
  await refused('G-PRODUCTION-READER', () => grantFile(b, 'G-PRODUCTION-READER'), 'ACCEPTANCE.GRANT_FOR_ANOTHER_REQUEST', { over: { production_run_ids: [7, 9] } })
  // no JSON, a key twice, too large, a folder in its place
  await refused(I, () => writeFileSync(P.grant(I), 'x'), 'ACCEPTANCE.GRANT_UNREADABLE:JSON.SYNTAX'); await refused(I, () => writeFileSync(P.grant(I), '{"grant":1,"grant":2}'), 'ACCEPTANCE.GRANT_UNREADABLE:JSON.DUPLICATE_KEY'); await refused(I, () => writeFileSync(P.grant(I), `"${'x'.repeat(ACCEPTANCE_FRAME_BYTES)}"`), 'ACCEPTANCE.GRANT_UNREADABLE'); await refused(I, () => writeFileSync(P.grant(I), '{}'), 'ACCEPTANCE.GRANT_MALFORMED')
  mkdirSync(P.grant(I)); assert.deepEqual((await b.program('run')).out.results, [{ gate: I, outcome: 'refused', code: 'ACCEPTANCE.GRANT_UNREADABLE' }]); rmSync(P.grant(I), { recursive: true })
  // the place of its evidence is taken by a link that leads nowhere: the run fails before the first call
  const e = grantFile(b, I); const link = P.run(I, digestOf(e)); symlinkSync(path.join(f.tmp, 'nowhere'), link, 'junction'); const w = await b.program('run'); assert.deepEqual([w.exit, w.out.results.map((x) => [x.outcome, x.code])], [3, [['failed', 'ACCEPTANCE.EVIDENCE_NOT_WRITTEN']]], JSON.stringify(w)); assert.deepEqual([b.sent, f.seen.length, b.rows()], [0, seen, []]); rmSync(link, { force: true })
  // one refused grant does not stop the next one
  grantFile(b, 'G-REMOTE-READER', { from: -600_000, to: -1 }); const m = await b.program('run'); assert.deepEqual([m.exit, m.out.complete, m.out.results.map((x) => [x.gate, x.outcome])], [3, false, [['G-REMOTE-READER', 'refused'], [I, 'complete']]], JSON.stringify(m)); assert.equal(b.rows().length, 1); await s.close()
}

SCENARIOS.down = async () => {
  // no service answers: the run is recorded as incomplete, exit 3, and this grant is never run again, also not when the service is back
  const b = bench(); const { P } = b; assert.equal((await b.program('prepare')).exit, 0); const I = 'G-INTENT-EVALUATOR'; grantFile(b, I); grantFile(b, 'G-REMOTE-READER'); const r = await b.program('run')
  assert.deepEqual([r.exit, r.out.complete, r.out.results.map((x) => [x.gate, x.outcome, x.code])], [3, false, [['G-REMOTE-READER', 'incomplete', 'ACCEPTANCE.SERVER_NOT_AUTHENTICATED'], [I, 'incomplete', 'ACCEPTANCE.SERVER_NOT_AUTHENTICATED']]], JSON.stringify(r))
  const { folder } = r.out.results[1]; const record = read(path.join(folder, 'record.json')); assert.deepEqual([record.complete, record.service.measured_sid, record.calls.length], [false, null, 1]); assert.equal(digestOf(record), r.out.results[1].record_digest); assert.deepEqual(read(P.lastRun).results, r.out.results)
  const s = await b.reader(); assert.deepEqual(await b.program('run'), { exit: 2, code: 'ACCEPTANCE.EVERY_GRANT_ALREADY_RUN' }); assert.deepEqual(b.rows(), [])
  // a service that stops after the first of three calls: incomplete, with the calls so far
  grantFile(b, 'G-REMOTE-READER'); let n = 0; const real = b.f.deps.fetchImpl; b.f.deps.fetchImpl = (u, o) => { if (String(u).includes('/pulls')) n += 1; return n ? Promise.resolve(new Response('{}', { status: 500 })) : real(u, o) }; await s.close(); const t = await b.reader()
  const h = await b.program('run'); const x = h.out.results.find((y) => y.gate === 'G-REMOTE-READER'); assert.deepEqual([h.exit, x.outcome], [3, 'incomplete'], JSON.stringify(h)); assert.deepEqual(read(path.join(x.folder, 'record.json')).calls.map((c) => c.op), ['read_main', 'read_view'], 'it stops at the first call that is not answered'); assert.equal(x.code, read(path.join(x.folder, 'record.json')).calls[1].code); await t.close()
}

SCENARIOS.program = async () => {
  // the modes; and the real program: it refuses at the configuration gate and writes nothing
  const b = bench(); const file = path.join(b.dir, 'acceptance.json'); writeFileSync(file, JSON.stringify(b.config)); const go = (argv) => runProgram(argv, { readTrustRoot: () => ({ ok: true, root: b.f.trustRoot }), deps: b.deps })
  for (const argv of [[], [file], [file, 'serve'], [file, 'evidence'], [file, 'run', 'x'], [file, 'toString']]) assert.deepEqual(await go(argv), { exit: 2, code: 'SERVICE.USAGE' }, JSON.stringify(argv))
  writeFileSync(path.join(b.f.tmp, 'acceptance.json'), JSON.stringify(b.config)); assert.deepEqual(await go([path.join(b.f.tmp, 'acceptance.json'), 'prepare']), { exit: 2, code: 'SERVICE.CONFIG_NOT_IN_SERVICE_DIR' })
  const env = Object.fromEntries(['SystemRoot', 'windir', 'TEMP', 'TMP'].filter((k) => typeof process.env[k] === 'string').map((k) => [k, process.env[k]])); const before = readdirSync(b.P.dir)
  const main = (...a) => { const c = spawnSync(process.execPath, [path.join(V3, 'ops', 'acceptance', 'acceptance-main.mjs'), ...a], { env, encoding: 'utf8', windowsHide: true, timeout: 60_000 }); return [c.status, c.stdout, c.stderr] }
  for (const mode of ['prepare', 'run']) { const [st, out, err] = main(file, mode); assert.deepEqual([st, out], [2, '']); assert.match(err, /^SERVICE\.CONFIG_(NOT_IN_SERVICE_DIR|UNSUPPORTED_PLATFORM|PROGRAM_FILES_UNRELIABLE)\n$/) }
  assert.deepEqual(main(), [2, '', 'SERVICE.USAGE\n']); assert.deepEqual(readdirSync(b.P.dir), before, 'nothing was written under the root')
}

if (CHILD) {
  try { await SCENARIOS[process.argv[3]](); process.stdout.write('CHILD_OK\n'); process.exit(0) } catch (e) { process.stderr.write(`${e?.stack ?? e}\n`); process.exit(1) }
}
const runChild = (name) => {
  const env = Object.fromEntries(['SystemRoot', 'windir', 'TEMP', 'TMP', 'TMPDIR'].filter((k) => typeof process.env[k] === 'string').map((k) => [k, process.env[k]])); env.PATH = path.dirname(process.execPath)
  const r = spawnSync(process.execPath, [fileURLToPath(import.meta.url), 'v3z-child', name], { env, encoding: 'utf8', windowsHide: true, timeout: 150_000 })
  assert.equal(r.status, 0, `scenario ${name}: ${r.stderr.slice(0, 3000)}`); assert.equal(r.stdout, 'CHILD_OK\n')
}
test('acceptance prepare: one request for each gate, from the configuration and the signed policy only; every refusal leaves nothing behind', () => runChild('prepare'))
test('acceptance run: prepare, the owner\'s real grant tool, run, the service\'s own rows and the reviewer\'s check agree for the four gates; nothing is run twice', () => runChild('run'))
test('acceptance refusals: a grant that is not exactly for these calls, now, by the owner, sends nothing and leaves no folder; it does not stop the next grant', () => runChild('refused'))
test('acceptance without an answer: the run is recorded as incomplete, the program says so, and the grant is spent', () => runChild('down'))
test('acceptance program: two modes, no other; the real program refuses at the configuration gate', () => runChild('program'))
