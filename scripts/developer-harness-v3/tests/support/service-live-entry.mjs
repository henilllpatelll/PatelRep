// Gamma E-13 closeout test support (run as a CHILD process by tests/v3n-service-entries.test.mjs; never imported by production code). It runs the READER and NOTIFIER services' REAL live entries
// (transports/reader/reader-service.mjs serveReader, transports/notifier/notifier-service.mjs serveNotifier) under a SYNTHETIC signed policy whose runtime pin is exactly THIS process (Node version, executable
// digest, no options, the inherited environment names, the orchestrator/live closure), with the stub pipe-helper kernel (every client "is" the provisioned acceptance principal), a GitHub double (token mint +
// repository + rulesets) and a Telegram double — so runtime validation, the reader assembly, the notifier's durable fence, both pipe services and the acceptance surfaces run unchanged, with no seam.
// Modes: reader | reader-none | reader-no-principal | reader-bad-issuer | reader-wrong-account | notifier | notifier-none | notifier-no-principal | notifier-m1 (the policy of M1: the 15 roles) | notifier-m1-missing (that policy without the notifier's own account; the authority is asked for the reader only, so that the service itself refuses). It prints ONE JSON line. Nothing here reaches GitHub, Telegram or any account.
import { OPEN } from './open-admission.mjs'
import { createHash, generateKeyPairSync, randomBytes, sign } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { BASE_ENV_ALLOW, VALUE_PINNED_ENV, closureDigest } from '../../orchestrator/live/trusted-runtime.mjs'
import { liveAuthorityFromPolicy } from '../../orchestrator/live/policy-authority.mjs'
import { DurableBrokerFence } from '../../orchestrator/exclusion/broker-fence-store.mjs'
import { CheckpointStore, accountKeyHandle } from '../../orchestrator/issuer/checkpoint-signer.mjs'
import { ROLE_TOKEN_PERMISSIONS } from '../../transports/github/app-token.mjs'
import { serveReader } from '../../transports/reader/reader-service.mjs'
import { serveNotifier } from '../../transports/notifier/notifier-service.mjs'
import { createPipeConnector, serverIdentityOf } from '../../transports/pipe-helper.mjs'
import { accountEndpoint } from '../../transports/ipc-client.mjs'
import { ACCEPTANCE_NOTICE, grantMessage } from '../../transports/acceptance-scope.mjs'
import { runAcceptance } from '../../ops/acceptance/acceptance-client.mjs'
import { prepareAcceptanceGrant } from './acceptance-grant.mjs'
import { kernelPipeStub } from './pipe-stub.mjs'
import { M1_ACCOUNTS, makeSignedPolicy, sid } from './signed-policy.mjs'

const V3 = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const mode = process.argv[2]; const BASE = 'c'.repeat(40); const REPO = 'henilllpatelll/PatelRep'
const dir = mkdtempSync(path.join(os.tmpdir(), 'v3n-entry-')); const rnd = randomBytes(3).toString('hex'); const RD = `rd-${rnd}`; const NT = `nt-${rnd}`
const names = Object.keys(process.env)
const runtime = { node_version: process.version, exec_path: process.execPath, exec_sha256: createHash('sha256').update(readFileSync(process.execPath)).digest('hex'), exec_argv: [],
  env_allow: names.filter((n) => !BASE_ENV_ALLOW.includes(n.toUpperCase())).map((n) => n.toUpperCase()), env_values: Object.fromEntries(names.filter((n) => VALUE_PINNED_ENV.includes(n.toUpperCase())).map((n) => [n.toUpperCase(), process.env[n]])),
  closure: { paths: ['orchestrator/live'], digest: closureDigest(V3, ['orchestrator/live']) } }
let pinSids = null
const signed = makeSignedPolicy({ ...(/-m1/.test(mode) ? { fixture: { accounts: M1_ACCOUNTS } } : {}), edit: (la) => {
  if (mode === 'notifier-m1-missing') delete la.accounts.roles.notifier // a role removed stays removed: the edits below only touch roles that exist
  la.runtime = runtime; if (la.accounts.roles.delivery_verifier) la.accounts.roles.delivery_verifier = { ...la.accounts.roles.delivery_verifier, handle_id: RD }; if (la.accounts.roles.notifier) la.accounts.roles.notifier = { ...la.accounts.roles.notifier, handle_id: NT }
  pinSids = { [RD]: la.accounts.roles.delivery_verifier.sid, [NT]: la.accounts.roles.notifier?.sid ?? sid(8) }
  la.native_helpers.pipe = { ...kernelPipeStub(dir, { sids: pinSids, controllerSid: sid(1), clientSid: sid(15) }) }
  if (/no-principal/.test(mode)) delete la.accounts.roles.acceptance_client
} })
const out = { mode }; if (/-m1/.test(mode)) out.policy_roles = Object.keys(signed.policy.contract.live_authority.accounts.roles).sort()
const la = liveAuthorityFromPolicy(signed.policy, mode === 'notifier-m1-missing' ? { roles: ['delivery_verifier'] } : undefined); if (!la.ok) { process.stdout.write(`${JSON.stringify({ mode, fixture: la.problems })}\n`); process.exit(0) }
const A = la.authority; const endpointFor = (h) => accountEndpoint(h, { baseDir: dir }); const conn = createPipeConnector({ authority: A, launcher: process.execPath, timeoutMs: 3_000 })
const grant = (gate, calls) => { const g = prepareAcceptanceGrant({ gate, calls, baseline: BASE, authority: A, notBefore: Date.now() - 60_000, notAfter: Date.now() + 600_000 }); return { g, envelope: { grant: g, signature: { alg: 'ed25519', key_id: signed.trustRoot.key_id, value: sign(null, grantMessage(g), signed.root.privateKey).toString('base64') } } } }
const run = async (gate, calls, handle, expectedSid) => { const { g, envelope } = grant(gate, calls); const r = await runAcceptance({ envelope, calls, connect: (e, o) => { const x = conn.connect(e, o); x.on('error', () => {}); return x }, identityOf: serverIdentityOf, endpoint: endpointFor(handle), expectedSid, timeoutMs: 20_000 })
  return { grant_id: g.grant_id, complete: r.record.complete, measured: r.record.service?.measured_sid ?? null, calls: r.record.calls.map((c) => [c.op, c.outcome, c.code ?? null]), bodies: r.bodies } }
const reply = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
let closeIt = async () => {}
try {
  if (mode.startsWith('reader')) {
    const keyFile = path.join(dir, 'app.key'); writeFileSync(keyFile, generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' }))
    const stateDir = mkdtempSync(path.join(dir, 'state-')); CheckpointStore.initialize(stateDir, { ledgerIdentity: A.containment.ledger_identity })
    const gh = []; const fetchImpl = async (url, o = {}) => { const u = new URL(url); gh.push(`${o.method ?? 'GET'} ${u.pathname}`)
      if (u.pathname === '/app/installations/77/access_tokens') return reply(201, { token: `ghs_77_${'R'.repeat(48)}.${'R'.repeat(280)}.${'R'.repeat(170)}`, expires_at: new Date(Date.now() + 3600_000).toISOString(), permissions: { ...ROLE_TOKEN_PERMISSIONS.delivery_verifier }, repositories: [{ full_name: REPO }] })
      if (u.pathname === `/repos/${REPO}`) return reply(200, { full_name: REPO, default_branch: 'main', allow_merge_commit: true, allow_squash_merge: false, allow_rebase_merge: false })
      if (u.pathname === `/repos/${REPO}/rulesets`) return reply(200, [{ id: 11 }])
      if (u.pathname === `/repos/${REPO}/rulesets/11`) return reply(200, { id: 11, enforcement: 'active', target: 'branch', conditions: { ref_name: { include: ['~DEFAULT_BRANCH'], exclude: [] } }, bypass_actors: [], rules: [{ type: 'pull_request', parameters: { allowed_merge_methods: ['merge'] } }] })
      const q = u.pathname.replace(`/repos/${REPO}/`, '') // the minimal view (the same double as tests/v3e2-reader-notifier-services readerGitHub): main, no task branches, no PRs, no runs
      if (q === 'git/ref/heads/main') return reply(200, { object: { sha: 'a'.repeat(40) } })
      if (q === 'git/matching-refs/heads/dh3' || q === 'git/matching-refs/tags/p10-claim' || q === 'pulls') return reply(200, [])
      if (q === 'commits') return reply(200, [{ sha: 'a'.repeat(40), parents: [], commit: { tree: { sha: 'd'.repeat(40) } } }])
      if (q.endsWith('/runs')) return reply(200, { total_count: 0, workflow_runs: [] })
      if (q.startsWith('contents/.github/workflows/')) return reply(200, { type: 'file', sha: 'f'.repeat(40) })
      return reply(404, { message: 'Not Found' }) }
    // reader-wrong-account (Gamma closeout §4, M443): an account the signed policy provisions for ANOTHER role (the notifier's): refused before anything is assembled or served
    const config = { repository: REPO, appId: 123, installationId: 77, privateKeyFile: keyFile, policyPin: signed.policy.revision, account: mode === 'reader-wrong-account' ? A.provisioning.roles.notifier.account : A.provisioning.roles.delivery_verifier.account }
    const r = await serveReader({ admission: OPEN, authority: A, config, keyHandle: accountKeyHandle({ keyDir: mkdtempSync(path.join(dir, 'k-')), keyId: 'reader-key-1' }), stateDir, fetchImpl, launcher: process.execPath, endpointFor,
      issuerDeps: mode === 'reader-bad-issuer' ? { policy: { revision: 'f'.repeat(64) } } : null, acceptance: mode === 'reader-none' ? null : { policy: signed.policy, storeFile: path.join(dir, 'acceptance.sqlite'), baseline: BASE } })
    Object.assign(out, { ok: r.ok, code: r.code ?? null, problems: r.problems ?? null, acceptance: r.ok ? r.acceptance !== null : null }); if (r.ok) closeIt = r.close
    if (r.ok) {
      const rs = A.provisioning.roles.delivery_verifier.sid
      out.reader_sid = rs
      out.main = await run('G-REMOTE-READER', [{ port: 'release_range', op: 'read_main', args: {} }], `${RD}-acceptance`, rs)
      out.merge = await run('G-MERGE-STRATEGY-VERIFIED', [{ port: 'acceptance_reader', op: 'read_merge_strategy', args: {} }], `${RD}-acceptance`, rs)
      out.observe = await run('G-INTENT-EVALUATOR', [{ port: 'acceptance_reader', op: 'observe_main', args: {} }], `${RD}-acceptance`, rs)
      out.controller_surface = await run('G-REMOTE-READER', [{ port: 'release_range', op: 'read_main', args: {} }], RD, rs) // the controller-facing endpoint admits only the controller
      if (r.acceptance) out.rows = r.acceptance.evidence(out.main.grant_id).map((x) => x.outcome)
      out.github = gh
    }
  } else {
    const tokenFile = path.join(dir, 'bot.token'); writeFileSync(tokenFile, `123456789:${'A'.repeat(35)}`); const fenceFile = path.join(dir, 'notifier.fence')
    DurableBrokerFence.initialize(fenceFile, { authority: A.generationAuthority, ledgerIdentity: A.containment.ledger_identity })
    const sent = []; const fetchImpl = async (url, o) => { sent.push({ host: new URL(url).host, chat: JSON.parse(o.body).chat_id }); return reply(200, { ok: true, result: { chat: { id: 4242 }, message_id: 7 } }) }
    const r = await serveNotifier({ admission: OPEN, authority: A, botTokenFile: tokenFile, chatId: 4242, fenceFile, fetchImpl, launcher: process.execPath, endpointFor, acceptance: mode === 'notifier-none' ? null : { policy: signed.policy, storeFile: path.join(dir, 'acceptance.sqlite'), baseline: BASE } })
    Object.assign(out, { ok: r.ok, code: r.code ?? null, acceptance: r.ok ? r.acceptance !== null : null }); if (r.ok) closeIt = r.close
    if (r.ok) {
      const ns = A.provisioning.roles.notifier.sid; const call = { port: 'owner_notifier', op: 'send_notice', args: { text: ACCEPTANCE_NOTICE.text, dedupe_key: `acceptance-${randomBytes(8).toString('hex')}` } }
      out.notice = await run('G-TELEGRAM-LIVE', [call], `${NT}-acceptance`, ns); out.controller_surface = await run('G-TELEGRAM-LIVE', [call], NT, ns)
      if (r.acceptance) out.rows = r.acceptance.evidence(out.notice.grant_id).map((x) => x.outcome)
      out.sent = sent
    }
  }
} catch (e) { out.error = String(e?.code ?? e?.message ?? e).slice(0, 200) } finally { await closeIt() }
try { rmSync(dir, { recursive: true, force: true }) } catch { /* best effort */ }
process.stdout.write(`${JSON.stringify(out)}\n`)
process.exit(0)
