// Test support: ONE simulated machine in a temp folder on which the reader service (account dh3-reader) can start, shared by v3z-reader-entry and v3z-acceptance-main. Synthetic signed policy, a stub of the native pipe
// helper, a GitHub double, and the account facts a real host is asked for by infra/accounts.mjs hostCollectors. No account, credential, helper binary, network or installed root is involved.
// The policy's runtime pin names exactly the calling process (RUNTIME), so call it from a child process with a minimal environment: the real runtime validation then runs unchanged.
import { OPEN } from './open-admission.mjs'
import assert from 'node:assert/strict'
import { createHash, generateKeyPairSync, randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { FULL_CONTROL, GROUP_SIDS, SYSTEM_SID } from '../../infra/accounts.mjs'
import { privatePath } from '../../orchestrator/issuer/key-custody.mjs'
import { BASE_ENV_ALLOW, VALUE_PINNED_ENV, closureDigest } from '../../orchestrator/live/trusted-runtime.mjs'
import { ROLE_TOKEN_PERMISSIONS } from '../../transports/github/app-token.mjs'
import { accountEndpoint } from '../../transports/ipc-client.mjs'
import { initReader, readerKeyDir, readerPaths } from '../../transports/reader/reader-entry.mjs'
import { kernelPipeStub } from './pipe-stub.mjs'
import { makeSignedPolicy, sid } from './signed-policy.mjs'

const V3 = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
export const REPO = 'henilllpatelll/PatelRep'; export const BASE = 'c'.repeat(40); export const MAIN = 'a'.repeat(40); export const KEY_ID = 'k-delivery_verifier'
export const RUN = sid(3); export const ADM = GROUP_SIDS.administrators; export const ace = (s) => ({ sid: s, allow: true, rights: FULL_CONTROL, inherit_only: false })
/** the machine's Program Files: one per machine folder */
export const pfDir = (machine) => path.join(machine, 'Program Files')

const RUNTIME = () => {
  const names = Object.keys(process.env)
  return { node_version: process.version, exec_path: process.execPath, exec_sha256: createHash('sha256').update(readFileSync(process.execPath)).digest('hex'), exec_argv: [...process.execArgv],
    env_allow: names.filter((n) => !BASE_ENV_ALLOW.includes(n.toUpperCase())).map((n) => n.toUpperCase()), env_values: Object.fromEntries(names.filter((n) => VALUE_PINNED_ENV.includes(n.toUpperCase())).map((n) => [n.toUpperCase(), process.env[n]])),
    closure: { paths: ['orchestrator/live'], digest: closureDigest(V3, ['orchestrator/live']) } }
}
/** the running account (dh3-reader unless `sid` / `account` say otherwise), its profile, a protected root and an administrator-only Program Files chain (`pf`) with the reader's sealed key directory */
export const fakeCollect = (profile, o = {}) => { const pf = o.pf ?? pfDir(profile); const run = o.sid ?? RUN; const keyDir = readerKeyDir(pf); return {
  programFiles: () => pf, running: () => ('running' in o ? o.running : { sid: run, profile_path: profile }), who: () => ('who' in o ? o.who : { sid: run, name: `TESTPC\\${o.account ?? 'dh3-reader'}`, machine: 'TESTPC' }), exists: (p) => existsSync(p),
  chainOk: (ps) => !(o.badChain && ps.some((p) => o.badChain(p))), rootFacts: () => ({ protected: true, reparse_below: [], real_path_ok: true }),
  acl: (paths) => (paths[0] === keyDir && 'keyAcl' in o ? o.keyAcl : { user_sid: run, items: paths.map((p) => ({ path: p, reparse: false, owner: ADM, aces: o.pathAces?.(p) ?? (p === keyDir || !p.startsWith(pf) ? [ace(run), ace(ADM), ace(SYSTEM_SID)] : [ace(ADM), ace(SYSTEM_SID)]) })) }) } }
const reply = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
/** the minimal GitHub double: token mint, repository, rulesets, main, no task branches, no PRs, no runs, no checks, no artifacts; every request is recorded */
export const github = (seen) => async (url, o = {}) => { const u = new URL(url); seen.push(`${o.method ?? 'GET'} ${u.pathname}`); const q = u.pathname.replace(`/repos/${REPO}/`, '')
  if (u.pathname === '/app/installations/77/access_tokens') return reply(201, { token: `ghs_77_${'R'.repeat(48)}.${'R'.repeat(280)}.${'R'.repeat(170)}`, expires_at: new Date(Date.now() + 3600_000).toISOString(), permissions: { ...ROLE_TOKEN_PERMISSIONS.delivery_verifier }, repositories: [{ full_name: REPO }] })
  if (u.pathname === `/repos/${REPO}`) return reply(200, { full_name: REPO, default_branch: 'main', allow_merge_commit: true, allow_squash_merge: false, allow_rebase_merge: false })
  if (q === 'rulesets') return reply(200, [{ id: 11 }])
  if (q === 'rulesets/11') return reply(200, { id: 11, enforcement: 'active', target: 'branch', conditions: { ref_name: { include: ['~DEFAULT_BRANCH'], exclude: [] } }, bypass_actors: [], rules: [{ type: 'pull_request', parameters: { allowed_merge_methods: ['merge'] } }] })
  if (q === 'git/ref/heads/main') return reply(200, { object: { sha: MAIN } })
  if (q === 'git/matching-refs/heads/dh3' || q === 'git/matching-refs/tags/p10-claim' || q === 'pulls') return reply(200, [])
  if (q === 'commits') return reply(200, [{ sha: MAIN, parents: [], commit: { tree: { sha: 'd'.repeat(40) } } }])
  if (q.endsWith('/check-runs')) return reply(200, { total_count: 0, check_runs: [] })
  if (q.endsWith('/artifacts')) return reply(200, { total_count: 0, artifacts: [] })
  if (q.endsWith('/runs')) return reply(200, { total_count: 0, workflow_runs: [] })
  if (q.startsWith('contents/.github/workflows/')) return reply(200, { type: 'file', sha: 'f'.repeat(40) })
  return reply(404, { message: 'Not Found' }) }

export const URLS = { api: 'https://api.example.test/health', ready: 'https://api.example.test/ready', web: 'https://web.example.test/' }
export const CONFIG = { schema: 'patelrep.developer-harness-v3.reader-service', version: 1, app_id: 123, installation_id: 77, production_urls: URLS }
/** everything a start needs, in the account root below `tmp` (the reader's profile). client: the SID every pipe client "is" (the acceptance principal, or null = the controller); baseline: the acceptance surface is configured */
export function readerFixture(tmp, { init = true, client = sid(15), baseline = true, policy = {} } = {}) {
  const root = path.join(tmp, 'AppData', 'Local', 'PatelRep', 'dh3'); mkdirSync(path.join(root, 'service'), { recursive: true }); const RD = `rd-${randomBytes(3).toString('hex')}`
  const pin = kernelPipeStub(tmp, { sids: { [RD]: RUN }, controllerSid: sid(1), clientSid: client })
  const signed = makeSignedPolicy({ issuedAt: Date.now() - 60_000, ...policy, edit: (la) => { la.runtime = RUNTIME(); la.native_helpers.pipe = { ...pin }; if (la.accounts.roles.delivery_verifier) la.accounts.roles.delivery_verifier = { ...la.accounts.roles.delivery_verifier, handle_id: RD } } }) // a policy without the reader's account stays without it (a missing account, not a malformed one)
  assert.ok(signed.policy, `fixture policy: ${signed.problems}`)
  const config = { ...CONFIG, root, policy_pin: signed.revision, policy_bootstrap: { revision: signed.revision, sequence: 1 }, ...(baseline ? { acceptance_baseline: BASE } : {}) }
  const P = readerPaths(root); writeFileSync(P.policy, JSON.stringify(signed.envelope)); writeFileSync(P.appKey, generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' }))
  const keyDir = readerKeyDir(pfDir(tmp)); mkdirSync(keyDir, { recursive: true }); writeFileSync(privatePath(keyDir, KEY_ID), signed.keys.privateKeys[KEY_ID].export({ type: 'pkcs8', format: 'pem' }))
  const seen = []; const deps = { admission: OPEN, collect: fakeCollect(tmp), launcher: process.execPath, endpointFor: (h) => accountEndpoint(h, { baseDir: tmp }), fetchImpl: github(seen) }
  const f = { tmp, root, config, P, signed, deps, keyDir, seen, RD, trustRoot: signed.trustRoot }
  if (init) assert.equal(initReader({ config, trustRoot: f.trustRoot, deps }).ok, true); return f
}
