// Developer Harness V3 (D3.4) — SIMULATED controller process, used by the crash/restart tests. A real OS process running the real Engine and ledger against a
// persistent simulation world; the parent kills it (SIGKILL) at a named boundary and starts it again.
//   node controller-main.mjs <config.json>
// config: { root, scenario, cfg, crash_at?: "<hook point>:<nth occurrence>", issuer?: { signed_policy_file, test_trust_root {key_id (test-...), public_key}, key_ids, helper_launcher?, endpoint_dir? }, max_ticks }
//   `issuer` (Gamma E-5): REAL issuer processes are reached through the issuer client over the policy-pinned pipe helper; the harness then runs on that SAME signed policy (no secret file exists).
// Exit: 0 = idle (result JSON on stdout), 3 = refused to start (another controller / unsafe), killed = crash.
import { readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { loadAcceptedSignedPolicy } from '../../lib/policy-revision-store.mjs'
import { testTrustRoot } from '../../authority/trust-root.mjs' // SIMULATION entry only (reviewed exact-path exemption): the simulated controller runs on synthetic test- roots
import { createIssuerClient } from '../issuer/issuer-client.mjs'
import { issuerEndpoint } from '../issuer/ipc.mjs'
import { liveAuthorityFromPolicy } from '../live/policy-authority.mjs'
import { createHarness } from './harness.mjs'
import { recoverOnStart } from '../recovery.mjs'

const cfg = JSON.parse(readFileSync(process.argv[2], 'utf8'))
const [crashPoint, crashNth] = (cfg.crash_at ?? ':').split(':'); const nth = Number(crashNth || 1); const seen = {}
const hook = (name) => { if (name !== crashPoint) return; seen[name] = (seen[name] ?? 0) + 1; if (seen[name] === nth) { writeFileSync(path.join(cfg.root, 'crashed-at.txt'), `${name}:${nth}`); process.kill(process.pid, 'SIGKILL') } }
let issuerClient = null; let makePolicy = null
if (cfg.issuer) {
  const env = JSON.parse(readFileSync(cfg.issuer.signed_policy_file, 'utf8')); const sp = loadAcceptedSignedPolicy(env, { trustRoot: testTrustRoot(cfg.issuer.test_trust_root), stateFile: cfg.issuer.policy_state_file, bootstrap: cfg.issuer.policy_bootstrap ?? null }) // Gamma S8 (A1)
  if (!sp.ok) { process.stderr.write(`ISSUER.POLICY_REJECTED:${sp.problems[0]}\n`); process.exit(3) }
  const la = liveAuthorityFromPolicy(sp.policy, { roles: ['issuer_tests', 'issuer_independent_review', 'issuer_security_review', 'delivery_verifier'] }); if (!la.ok) { process.stderr.write(`${la.problems[0]}\n`); process.exit(3) }
  issuerClient = createIssuerClient({ authority: la.authority, launcher: cfg.issuer.helper_launcher ?? null, endpointFor: (h) => issuerEndpoint(h, cfg.issuer.endpoint_dir ? { baseDir: cfg.issuer.endpoint_dir } : {}) })
  makePolicy = () => ({ policy: sp.policy, bundle: env.bundle, revision: sp.policy.revision, keyIds: cfg.issuer.key_ids })
}
const h = createHarness({ root: cfg.root, scenario: cfg.scenario ?? {}, cfg: cfg.cfg ?? {}, hook, issuerClient, makePolicy, clock: { now: Date.now, advance() {} } })
const started = await recoverOnStart(h.engine, { lockFile: path.join(cfg.root, 'controller.lock') })
if (!started.ok) { process.stderr.write(`${started.code}\n`); process.exit(3) }
const r = await h.engine.runUntilIdle({ maxTicks: cfg.max_ticks ?? 400 })
started.release()
process.stdout.write(JSON.stringify({ idle: r.idle, ticks: r.ticks, simulated: true, recovery: { uncertain: started.uncertain_intents, slot: started.slot } }))
h.close()
