// Developer Harness V3 (update B, part 7) — the ACCEPTANCE PROGRAM the owner runs AS `dh3-acceptance`: it writes the requests the owner signs, and later runs the signed grants against the services.
//
//   node acceptance-main.mjs <config.json> prepare    writes service\acceptance\request-<gate>.json, one per gate of GATE_CALLS
//   node acceptance-main.mjs <config.json> run        runs every service\acceptance\grant-<gate>.json that is there and was not run yet
//
// Between the two the owner signs each request on the separate signing device and puts the grants into the same folder as grant-<gate>.json.
//   * The configuration is the administrator's file in Program Files\PatelRep\dh3-service, checked like that of a service (transports/service-common.mjs). It names the root, the policy pin, the baseline commit and the
//     production runs whose artifacts are read. A request is made from it, the signed policy and GATE_CALLS only, so `run` makes the request AGAIN and never reads one: a grant for other calls refuses before anything is sent.
//   * This program is the WEAK side: it holds no key and no credential, its record is unsigned, and the services check everything themselves. So it does not measure its own runtime, and it stores no accepted policy
//     revision: the pin in the configuration decides, and `policy_bootstrap` is always needed.
//   * Every run has its own folder run-<gate>-<first 16 hex of the grant's digest>, made BEFORE the first call. An existing one means this grant was started before: it is never run again, whatever became of it.
//     In it: request.json, grant.json, record.json, bodies.json. The reviewer compares them with the service's own rows (reader-main.mjs `evidence`; acceptance-evidence.mjs).
// Exit 0 = done, and for `run` every grant this call ran is complete; 2 = refused, one fixed code; 3 = a grant was refused or is incomplete (the printed results, also in last-run.json, say which).
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { readInstalledTrustRoot } from '../../authority/trust-root.mjs'
import { hostCollectors } from '../../infra/accounts.mjs'
import { atomicWriteJson } from '../../lib/atomic.mjs'
import { digestOf } from '../../lib/canonical.mjs'
import { ROLE_ACCOUNTS } from '../../orchestrator/live/custody.mjs'
import { ceilingAllows } from '../../orchestrator/milestones.mjs'
import { ACCEPTANCE_FRAME_BYTES, ACCEPTANCE_GATES, ACCEPTANCE_REQUEST_SCHEMA, ACCEPTANCE_ROLE, acceptanceRequestProblem, verifyAcceptanceGrant } from '../../transports/acceptance-scope.mjs'
import { accountEndpoint } from '../../transports/ipc-client.mjs'
import { createPipeConnector, serverIdentityOf } from '../../transports/pipe-helper.mjs'
import { fixedCode, loadPolicyForRoles, readStrictJsonFile, realDir, runServiceMain, strictConfigProblem, verifyRoleRoot, writeServiceStatus } from '../../transports/service-common.mjs'
import { callsAreTheGrants, runAcceptance } from './acceptance-client.mjs'

export const ACCEPTANCE_CLIENT_SCHEMA = 'patelrep.developer-harness-v3.acceptance-client'
const STATUS_SCHEMA = 'patelrep.developer-harness-v3.acceptance-status'
const REQUIRED = Object.freeze(['acceptance_baseline', 'policy_bootstrap', 'policy_pin', 'production_run_ids', 'root', 'schema', 'version'])
const read = (port, op, args = {}) => ({ port, op, args })
/** gate -> its calls, in order. Only the reader's four gates: no other service has a program with an acceptance surface yet. */
export const GATE_CALLS = Object.freeze({
  'G-REMOTE-READER': (c) => [read('release_range', 'read_main'), read('remote_reader', 'read_view'), read('ci_observer', 'read_checks', { head_sha: c.acceptance_baseline })],
  'G-PRODUCTION-READER': (c) => [read('production_reader', 'read_runs'), read('production_reader', 'read_runtime'), ...c.production_run_ids.map((run_id) => read('production_reader', 'read_artifacts', { run_id })), read('remote_reader', 'read_view')],
  'G-MERGE-STRATEGY-VERIFIED': () => [read('acceptance_reader', 'read_merge_strategy')],
  'G-INTENT-EVALUATOR': () => [read('acceptance_reader', 'observe_main')],
})
const ROLES = Object.freeze([ACCEPTANCE_ROLE, ...new Set(Object.keys(GATE_CALLS).map((g) => ACCEPTANCE_GATES[g].role))])

/** Strict configuration check. @returns {string|null} the fixed refusal code. production_run_ids: 1 to 10 different run ids (the bound of read_artifacts) */
export const acceptanceConfigProblem = (config, { platform = process.platform } = {}) => strictConfigProblem(config, { schema: ACCEPTANCE_CLIENT_SCHEMA, required: REQUIRED, optional: [], platform, own: (c) => {
  if (typeof c.acceptance_baseline !== 'string' || !/^[0-9a-f]{40}$/.test(c.acceptance_baseline)) return 'acceptance_baseline'
  const ids = c.production_run_ids; return Array.isArray(ids) && ids.length >= 1 && ids.length <= 10 && ids.every((n) => Number.isSafeInteger(n) && n >= 1) && new Set(ids).size === ids.length ? null : 'production_run_ids'
} })
/** Every path below the root this program touches */
export function acceptancePaths(root, platform = process.platform) {
  const J = platform === 'win32' ? path.win32.join : path.posix.join; const dir = J(root, 'service'); const folder = J(dir, 'acceptance')
  return Object.freeze({ root, dir, folder, policy: J(dir, 'policy.json'), policyState: J(dir, 'policy-state.json'), status: J(dir, 'status.json'), lastRun: J(folder, 'last-run.json'),
    request: (gate) => J(folder, `request-${gate}.json`), grant: (gate) => J(folder, `grant-${gate}.json`), run: (gate, digest) => J(folder, `run-${gate}-${digest.slice(0, 16)}`) })
}
const things = (config) => { const P = acceptancePaths(config.root); return [['service', P.dir], ['acceptance', P.folder]] }
export const verifyAcceptanceRoot = (config, { collect, platform } = {}) => verifyRoleRoot(config, { things, account: ROLE_ACCOUNTS[ACCEPTANCE_ROLE], collect, platform })

/** What both modes need: configuration, root and account, signed policy; and this account is the principal that policy names. */
function open({ config, trustRoot, deps }) {
  const no = (code) => ({ ok: false, code: fixedCode(code) })
  const bad = acceptanceConfigProblem(config); if (bad) return no(bad)
  const collect = deps.collect ?? hostCollectors; const gate = verifyAcceptanceRoot(config, { collect }); if (gate) return no(gate)
  const P = acceptancePaths(config.root); const L = loadPolicyForRoles({ config, trustRoot, P, roles: ROLES }); if (!L.ok) return L
  if (collect.running()?.sid !== L.authority.provisioning.roles[ACCEPTANCE_ROLE].sid) return no('ACCEPTANCE.ACCOUNT_NOT_THE_PRINCIPAL')
  return { ok: true, P, policy: L.loaded.policy, authority: L.authority }
}
const requestFor = (gate, config, revision) => ({ schema: ACCEPTANCE_REQUEST_SCHEMA, version: 1, gate, baseline: config.acceptance_baseline, policy_revision: revision, calls: GATE_CALLS[gate](config) })

/** `prepare`: the requests of the gates at or below the milestone ceiling, checked with the rule the signing device applies. Written again on every call (they hold nothing but the inputs above). */
export function prepareRequests({ config, trustRoot, deps = {} }) {
  const O = open({ config, trustRoot, deps }); if (!O.ok) return O
  const requests = Object.keys(GATE_CALLS).filter((gate) => ceilingAllows('gate', gate)).map((gate) => requestFor(gate, config, O.authority.revision)) // the owner is never asked for a grant every service refuses
  for (const r of requests) { const p = acceptanceRequestProblem(r); if (p) return { ok: false, code: `ACCEPTANCE.REQUEST_REFUSED:${r.gate}:${p}` } }
  try { mkdirSync(O.P.folder) } catch (e) { if (e?.code !== 'EEXIST') return { ok: false, code: 'ACCEPTANCE.FOLDER_NOT_MADE' } }
  if (!realDir(O.P.folder)) return { ok: false, code: 'ACCEPTANCE.FOLDER_NOT_MADE' }
  try { for (const r of requests) atomicWriteJson(O.P.request(r.gate), r) } catch { return { ok: false, code: 'ACCEPTANCE.REQUEST_NOT_WRITTEN' } }
  return { ok: true, policy_revision: O.authority.revision, baseline: config.acceptance_baseline, requests: requests.map((r) => ({ gate: r.gate, calls: r.calls.length, file: O.P.request(r.gate) })) }
}

/** One grant file. outcome: complete | incomplete (stopped at a call) | refused (nothing was sent) | already_run | failed @returns {Promise<{outcome:string, code?:string, folder?:string, grant_id?:string, record_digest?:string}>} */
async function runGate({ gate, config, O, connector, clock, endpointFor }) {
  const refused = (code) => ({ outcome: 'refused', code: fixedCode(code) }); const { P, authority, policy } = O
  const j = readStrictJsonFile(P.grant(gate), { maxBytes: ACCEPTANCE_FRAME_BYTES, unreadable: 'ACCEPTANCE.GRANT_UNREADABLE' }); if (!j.ok) return refused(j.code)
  const envelope = j.value; const folder = P.run(gate, digestOf(envelope)); if (existsSync(folder)) return { outcome: 'already_run', folder } // before the time check: an old grant is not an error
  const role = ACCEPTANCE_GATES[gate].role; const g = verifyAcceptanceGrant(envelope, { policy, authority, role, baseline: config.acceptance_baseline, now: clock() }); if (!g.ok) return refused(g.code)
  const request = requestFor(gate, config, authority.revision)
  if (g.grant.gate !== gate || !callsAreTheGrants(g.grant, request.calls)) return refused('ACCEPTANCE.GRANT_FOR_ANOTHER_REQUEST')
  const put = (name, value) => writeFileSync(path.join(folder, name), `${JSON.stringify(value, null, 2)}\n`, { flag: 'wx' }); const out = { folder, grant_id: g.grant.grant_id }
  try { mkdirSync(folder); put('request.json', request); put('grant.json', envelope) } catch { return { outcome: 'failed', code: 'ACCEPTANCE.EVIDENCE_NOT_WRITTEN', ...out } }
  const service = authority.provisioning.roles[role]
  let r; try { r = await runAcceptance({ envelope, calls: request.calls, connect: connector.connect, identityOf: serverIdentityOf, endpoint: endpointFor(`${service.handle_id}-acceptance`), expectedSid: service.sid, clock }) } catch (e) { return { outcome: 'failed', code: fixedCode(e?.code), ...out } }
  try { put('record.json', r.record); put('bodies.json', r.bodies) } catch { return { outcome: 'failed', code: 'ACCEPTANCE.EVIDENCE_NOT_WRITTEN', ...out } }
  return { outcome: r.record.complete ? 'complete' : 'incomplete', ...(r.record.complete ? {} : { code: fixedCode(r.record.calls.at(-1)?.code) }), ...out, record_digest: r.digest }
}
/** `run`: every grant that is there, one after another; one that fails does not stop the next, because each is its own acceptance. */
export async function runGrants({ config, trustRoot, deps = {} }) {
  const O = open({ config, trustRoot, deps }); if (!O.ok) return O
  let connector; try { connector = createPipeConnector({ authority: O.authority, launcher: deps.launcher ?? null }) } catch (e) { return { ok: false, code: fixedCode(e?.code) } }
  const results = []
  for (const gate of Object.keys(GATE_CALLS)) if (existsSync(O.P.grant(gate))) results.push({ gate, ...(await runGate({ gate, config, O, connector, clock: deps.clock ?? Date.now, endpointFor: deps.endpointFor ?? ((h) => accountEndpoint(h)) })) })
  const now = results.filter((r) => r.outcome !== 'already_run'); if (!now.length) return { ok: false, code: results.length ? 'ACCEPTANCE.EVERY_GRANT_ALREADY_RUN' : 'ACCEPTANCE.NO_GRANT' }
  const out = { ok: true, complete: now.every((r) => r.outcome === 'complete'), results }
  try { atomicWriteJson(O.P.lastRun, { ...out, at: new Date().toISOString() }) } catch { /* printed anyway */ }
  return out
}

const ENTRY = Object.freeze({ modes: Object.freeze(['prepare', 'run']), configProblem: acceptanceConfigProblem, verifyRoot: verifyAcceptanceRoot, paths: acceptancePaths, status: (P, ...a) => writeServiceStatus(STATUS_SCHEMA, P, ...a),
  offline: Object.freeze({}), signed: Object.freeze({ prepare: prepareRequests, run: runGrants }) })
/** The whole process behaviour (service-common.mjs runServiceMain), with the trust-root reader injected. `deps` is for tests only. */
export async function runProgram(argv, { readTrustRoot, deps = {} } = {}) { const r = await runServiceMain(argv, { readTrustRoot, deps }, ENTRY); return r.exit === 0 && r.out.complete === false ? { ...r, exit: 3 } : r }

// Run only when executed as a program, so importing this module (for tests) has no effect.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const r = await runProgram(process.argv.slice(2), { readTrustRoot: readInstalledTrustRoot }).catch(() => ({ exit: 2, code: 'SERVICE.UNEXPECTED' }))
  if (r.out) process.stdout.write(`${JSON.stringify(r.out)}\n`); else process.stderr.write(`${r.code}\n`)
  process.exitCode = r.exit
}
