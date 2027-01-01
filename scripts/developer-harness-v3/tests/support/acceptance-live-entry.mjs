// Gamma E-13 test support (run as a CHILD process by tests/v3l-acceptance-client.test.mjs; never imported by production code). It runs the worker supervisors' REAL live entry (supervisor-service.mjs
// serveSupervisors) with the owner's acceptance configuration under a SYNTHETIC signed policy whose runtime pin is exactly THIS process (Node version, executable digest, no options, the inherited environment
// names, the orchestrator/live closure), the stub pipe-helper kernel and the inert worker — so runtime validation, the durable generation fences, both pipe services and the acceptance surface with its worker
// guard all run unchanged, with no seam. Modes: serve | none (no acceptance configured) | no-principal (the signed policy provisions no acceptance principal). It prints ONE JSON line.
import { OPEN } from './open-admission.mjs'
import { createHash, randomBytes, sign } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { BASE_ENV_ALLOW, VALUE_PINNED_ENV, closureDigest } from '../../orchestrator/live/trusted-runtime.mjs'
import { DurableBrokerFence } from '../../orchestrator/exclusion/broker-fence-store.mjs'
import { serveSupervisors } from '../../transports/supervisor/supervisor-service.mjs'
import { createPipeConnector, serverIdentityOf } from '../../transports/pipe-helper.mjs'
import { accountEndpoint } from '../../transports/ipc-client.mjs'
import { grantMessage } from '../../transports/acceptance-scope.mjs'
import { runAcceptance } from '../../ops/acceptance/acceptance-client.mjs'
import { prepareAcceptanceGrant } from './acceptance-grant.mjs'
import { inertWorker } from './inert-worker.mjs'
import { kernelPipeStub } from './pipe-stub.mjs'
import { sid } from './signed-policy.mjs'

const V3 = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const mode = process.argv[2]; const BASE = 'c'.repeat(40)
const dir = mkdtempSync(path.join(os.tmpdir(), 'v3l-entry-')); const rnd = randomBytes(3).toString('hex'); const WS = `ws-${rnd}`; const RS = `rs-${rnd}`
const pin = kernelPipeStub(dir, { sids: { [WS]: sid(2), [RS]: sid(2) }, controllerSid: sid(1), clientSid: sid(15) })
// the pin names exactly this process's environment (on Windows the platform adds its required names to any child environment): every name allowed, every value-pinned name fixed to its value
const names = Object.keys(process.env)
const runtime = { node_version: process.version, exec_path: process.execPath, exec_sha256: createHash('sha256').update(readFileSync(process.execPath)).digest('hex'), exec_argv: [],
  env_allow: names.filter((n) => !BASE_ENV_ALLOW.includes(n.toUpperCase())).map((n) => n.toUpperCase()), env_values: Object.fromEntries(names.filter((n) => VALUE_PINNED_ENV.includes(n.toUpperCase())).map((n) => [n.toUpperCase(), process.env[n]])),
  closure: { paths: ['orchestrator/live'], digest: closureDigest(V3, ['orchestrator/live']) } }
const f = inertWorker({ edit: (la) => {
  la.runtime = runtime; la.native_helpers.pipe = { ...pin }
  la.accounts.roles.worker_supervisor = { ...la.accounts.roles.worker_supervisor, handle_id: WS }; la.accounts.roles.review_supervisor = { ...la.accounts.roles.review_supervisor, handle_id: RS }
  if (mode === 'no-principal') delete la.accounts.roles.acceptance_client
} })
const A = f.authority; const fenceFiles = {}
for (const role of ['worker_supervisor', 'review_supervisor']) { fenceFiles[role] = path.join(dir, `${role}.fence`); DurableBrokerFence.initialize(fenceFiles[role], { authority: A.generationAuthority, ledgerIdentity: A.containment.ledger_identity }) }
const endpointFor = (h) => accountEndpoint(h, { baseDir: dir })
const out = { mode }
const r = await serveSupervisors({ admission: OPEN, authority: A, backend: f.backend, testPlan: { units: { u: { argv: [process.execPath, '--version'], cwd: '.', timeout_ms: 60_000 } } }, fenceFiles, custodyFile: f.custodyFile, launcher: process.execPath, endpointFor,
  acceptance: mode === 'none' ? null : { policy: f.policy, storeFile: path.join(dir, 'acceptance.sqlite'), baseline: BASE } })
Object.assign(out, { ok: r.ok, code: r.code ?? null, problems: r.problems ?? null, acceptance: r.ok ? r.acceptance !== null : null })
if (r.ok) {
  try {
    const T = `dh3-acceptance-${randomBytes(4).toString('hex')}`; const calls = [{ port: 'worker_lifecycle', op: 'ensure_worker', args: { task_id: T } }, { port: 'worker_lifecycle', op: 'worker_attestation', args: { task_id: T } }]
    const g = prepareAcceptanceGrant({ gate: 'G-LIVE-ADAPTER', calls, baseline: BASE, authority: A, notBefore: Date.now() - 60_000, notAfter: Date.now() + 600_000 })
    const envelope = { grant: g, signature: { alg: 'ed25519', key_id: f.rootKeyId, value: sign(null, grantMessage(g), f.root.privateKey).toString('base64') } }
    const conn = createPipeConnector({ authority: A, launcher: process.execPath, timeoutMs: 3_000 })
    const run = await runAcceptance({ envelope, calls, connect: (e, o) => { const x = conn.connect(e, o); x.on('error', () => {}); return x }, identityOf: serverIdentityOf, endpoint: endpointFor(`${WS}-acceptance`), expectedSid: sid(2), timeoutMs: 20_000 })
    out.run = { complete: run.record.complete, measured: run.record.service.measured_sid, calls: run.record.calls.map((c) => [c.op, c.outcome, c.code ?? null]), attested_sid: run.bodies[1]?.attestation?.worker_account_sid ?? null }
    if (r.acceptance) {
      out.rows = r.acceptance.evidence(g.grant_id).map((x) => x.outcome)
      // the live entry's worker guard: while the SAME handlers host a production session (opened at generation 3), an acceptance worker write is refused
      await r.handlers.worker_supervisor.session_execution.run_unit({ task_id: 'task-prod-1', execution_id: 'prod-x1', stage: 'implementing', model: 'claude-test', effort: null, prompt: 'p', resume: false, readonly: false, max_turns: null, timeout_ms: null }, { signal: new AbortController().signal, generation: 3 })
      const c2 = [{ port: 'worker_lifecycle', op: 'cleanup_guest', args: {} }]
      const g2 = prepareAcceptanceGrant({ gate: 'G-LIVE-RECOVERY-ADAPTERS', calls: c2, baseline: BASE, authority: A, notBefore: Date.now() - 60_000, notAfter: Date.now() + 600_000 })
      const env2 = { grant: g2, signature: { alg: 'ed25519', key_id: f.rootKeyId, value: sign(null, grantMessage(g2), f.root.privateKey).toString('base64') } }
      const guarded = await runAcceptance({ envelope: env2, calls: c2, connect: (e, o) => { const x = conn.connect(e, o); x.on('error', () => {}); return x }, identityOf: serverIdentityOf, endpoint: endpointFor(`${WS}-acceptance`), expectedSid: sid(2), timeoutMs: 20_000 })
      out.guarded = guarded.record.calls.map((c) => [c.op, c.outcome, c.code ?? null])
    }
  } finally { await r.close() }
}
f.close(); try { rmSync(dir, { recursive: true, force: true }) } catch { /* best effort */ }
process.stdout.write(`${JSON.stringify(out)}\n`)
process.exit(0)
