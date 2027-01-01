// Developer Harness V3 (V3 activation WP-E2) — the READER-SIDE ASSEMBLY (the dh3-reader process; G-REMOTE-READER, G-ISSUER-INDEPENDENT-FACTS, G-LEDGER-FRESHNESS-WITNESS). It composes, in the reader's OWN account:
//   * the read-only App token provider (role delivery_verifier) and the GitHub client of THIS repository;
//   * the reader handlers (reader-handlers.mjs) served to the controller through createAccountService(role delivery_verifier) — the controller only ever receives reader-normalized answers;
//   * the SAME handlers read in-process by a remote-state reader (live/remote-state.mjs: repository, job facts, monotonic, staleness) whose snapshot is the ONLY input of the reader fact source
//     (reader/reader-facts.mjs) — so every view the issuer signs is reader-minted, never controller-supplied;
//   * the durable checkpoint store (issuer/checkpoint-signer.mjs; it must already be initialized by the owner: a missing store is refused, never re-started), and
//   * `createIssuer(deps)`: the ONLY way to obtain the reader's DeliveryIssuer (issuer/independent-issuer.mjs), bound to the pinned policy revision.
// Fail closed: any missing or malformed owner input is reported (all of them at once, like composeLive) and nothing is composed.
import { statSync } from 'node:fs'
import path from 'node:path'
import { secretMaterialProblems } from '../../orchestrator/live/custody.mjs'
import { liveAuthorityFromPolicy } from '../../orchestrator/live/policy-authority.mjs'
import { createRemoteStateReader } from '../../orchestrator/live/remote-state.mjs'
import { createReaderFactSource, isReaderGitFacts } from '../../orchestrator/reader/reader-facts.mjs'
import { CheckpointStore, isAccountKeyHandle } from '../../orchestrator/issuer/checkpoint-signer.mjs'
import { createIndependentDeliveryIssuer } from '../../orchestrator/issuer/independent-issuer.mjs'
import { policyBoundWitnessRead } from '../../orchestrator/restore/witness.mjs'
import { createAccountService } from '../account-service.mjs'
import { expiryGuard } from '../expiry-guard.mjs'
import { REPO, createGitHubClient } from '../github/github-client.mjs'
import { createInstallationTokenProvider } from '../github/app-token.mjs'
import { createReaderHandlers } from '../github/reader-handlers.mjs'
import { createProductionModel, fileHealthStore } from '../github/production-view.mjs'

export const READER_CONFIG_KEYS = Object.freeze(['repository', 'appId', 'installationId', 'privateKeyFile', 'policyPin', 'account', 'runtimeEndpoints', 'windowMs', 'maxViewAgeMs'])
const fail = (code) => Object.assign(new Error(code), { code })
const plain = (x) => x !== null && typeof x === 'object' && !Array.isArray(x) && Object.getPrototypeOf(x) === Object.prototype
const isFile = (f) => { try { return statSync(f).isFile() } catch { return false } }
const isDir = (f) => { try { return statSync(f).isDirectory() } catch { return false } }

/** @returns {string[]} every reason the reader cannot be assembled (empty = assemble) */
export function readerAssemblyProblems({ config, keyHandle, stateDir, clientVerifier, admission, fetchImpl }) {
  const p = []
  if (!plain(config)) return ['READER.CONFIG_MISSING']
  for (const k of Object.keys(config)) if (!READER_CONFIG_KEYS.includes(k)) p.push(`READER.UNKNOWN_CONFIG:${String(k).slice(0, 40)}`)
  if (secretMaterialProblems(config).length) p.push('READER.SECRET_IN_CONFIG') // keys are FILES of this account, never inline values
  if (typeof config.repository !== 'string' || !REPO.test(config.repository)) p.push('READER.REPOSITORY_INVALID')
  if (!/^[1-9][0-9]{0,15}$/.test(String(config.appId ?? '')) || !Number.isSafeInteger(config.installationId) || config.installationId < 1) p.push('READER.INSTALLATION_NOT_CONFIGURED')
  if (typeof config.privateKeyFile !== 'string' || !path.isAbsolute(config.privateKeyFile) || !isFile(config.privateKeyFile)) p.push('READER.APP_KEY_FILE_MISSING')
  if (typeof config.policyPin !== 'string' || !/^[0-9a-f]{64}$/.test(config.policyPin)) p.push('READER.POLICY_PIN_MISSING')
  if (config.account !== 'dh3-reader') p.push('READER.ACCOUNT_NOT_THE_READER')
  if (!isAccountKeyHandle(keyHandle)) p.push('READER.KEY_HANDLE_MISSING')
  if (typeof stateDir !== 'string' || !path.isAbsolute(stateDir) || !isDir(stateDir)) p.push('READER.STATE_DIR_INVALID')
  else { try { new CheckpointStore(stateDir).latest() } catch (e) { p.push(`READER.CHECKPOINT_STORE:${String(e?.code ?? 'UNREADABLE').replace(/^WITNESS\./, '').slice(0, 40)}`) } }
  if (!clientVerifier || typeof clientVerifier.verify !== 'function') p.push('READER.CLIENT_VERIFIER_MISSING')
  if (!admission || typeof admission.check !== 'function') p.push('READER.ADMISSION_MISSING')
  if (typeof fetchImpl !== 'function') p.push('READER.FETCH_MISSING')
  return p
}

/**
 * @param {{config:object, keyHandle:object, fetchImpl?:Function, stateDir:string, clientVerifier:{verify:Function}, admission:{check:Function}, clock?:()=>number, notAfter?:number|null}} o  admission: asked for every served operation; notAfter: the served operations refuse from then on (`handlers` is the unguarded set the reader itself uses)
 * @returns {{ok:false, problems:string[]}|{ok:true, service:object, refresh:Function, readerSource:object, checkpointStore:CheckpointStore, createIssuer:(deps:object)=>object, handlers:object}}
 */
export function assembleReader({ config, keyHandle, fetchImpl = globalThis.fetch, stateDir, clientVerifier, admission, clock = Date.now, notAfter = null }) {
  const problems = readerAssemblyProblems({ config, keyHandle, stateDir, clientVerifier, admission, fetchImpl })
  if (problems.length) return { ok: false, problems: [...new Set(problems)] }
  const repository = config.repository
  const tokens = createInstallationTokenProvider({ role: 'delivery_verifier', appId: config.appId, installationId: config.installationId, privateKeyFile: config.privateKeyFile, repository, fetchImpl, clock })
  const client = createGitHubClient({ repository, token: tokens.get, fetchImpl, clock })
  const retained = { requestIds: () => [] } // Gamma C-4: the request ids whose claim refs the reader looks up EXACTLY (its own retained admissions), bound to the issuer below
  // Gamma E-2: the full production model only when the owner configured the three public identity endpoints (api / ready / web); otherwise production stays unreachable (fail closed). Health reads are the
  // reader's own, retained in its own state directory.
  const named = new Set((Array.isArray(config.runtimeEndpoints) ? config.runtimeEndpoints : []).map((e) => e?.name))
  let productionModel = null
  if (['api', 'ready', 'web'].every((n) => named.has(n))) { try { productionModel = createProductionModel({ client, fetchImpl, endpoints: config.runtimeEndpoints, healthStore: fileHealthStore(path.join(stateDir, 'production-health.jsonl')), clock }) } catch (e) { return { ok: false, problems: [String(e?.code ?? 'PRODUCTION.MODEL_INVALID')] } } }
  const reader = createReaderHandlers({ client, clock, fetchImpl, ...(config.windowMs ? { windowMs: config.windowMs } : {}), runtimeEndpoints: config.runtimeEndpoints ?? [], claimRequestIds: () => retained.requestIds(), productionModel })
  const service = createAccountService({ role: 'delivery_verifier', account: 'dh3-reader', handlers: expiryGuard({ fence: null, handlers: reader.handlers, notAfter, clock }).handlers, clientVerifier, admission, clock })
  // the issuer's remote state: the reader's own handlers, read in-process (no controller, no IPC), through remote-state's validation
  const localPort = Object.freeze({ call: async (op, args) => { const h = reader.handlers.remote_reader?.[op]; if (typeof h !== 'function') throw fail('READER.OPERATION_NOT_ALLOWED'); return h(args, {}) } })
  const own = Object.freeze({ credentialFor: (role) => { if (role !== 'delivery_verifier') throw fail('READER.ROLE_REFUSED'); return Object.freeze({ scope: 'delivery_verifier' }) } })
  const remote = createRemoteStateReader({ port: localPort, custody: own, clock, repository, ...(config.maxViewAgeMs ? { maxAgeMs: config.maxViewAgeMs } : {}) })
  const readerSource = createReaderFactSource({ read: () => remote.view(), jobLog: (r, a) => remote.jobLog(r, a), repository, provenance: 'live' }) // Gamma C-3: the reader's own remote reads are declared LIVE
  const checkpointStore = new CheckpointStore(stateDir)
  return Object.freeze({
    ok: true, service, handlers: reader.handlers, readerSource, checkpointStore,
    /** the repository merge settings + rulesets as THIS reader reads them (Gamma E-13: the acceptance-only read of G-MERGE-STRATEGY-VERIFIED, served only by reader-service.mjs's acceptance surface) */
    mergeSettings: reader.mergeSettings,
    /** the reader loop: refresh the view (and the logs the issuer will need) BEFORE serving an issuer request */
    async refresh({ logs = [] } = {}) { const r = await remote.refresh(); if (!r.ok) return r; for (const [run, attempt] of logs) { const l = await remote.loadJobLog(run, attempt); if (!l.ok) return l } return r },
    /** the reader's DeliveryIssuer: independent facts only, the pinned policy only, this account's key handle only */
    createIssuer(deps) {
      if (!plain(deps)) throw fail('READER.ISSUER_DEPS_MISSING')
      if (deps.policy?.revision !== config.policyPin) throw fail('READER.POLICY_NOT_PINNED')
      if (!isReaderGitFacts(deps.gitFacts)) throw fail('READER.GIT_FACTS_NOT_INDEPENDENT')
      if (deps.keyId !== undefined && deps.keyId !== keyHandle.keyId) throw fail('READER.KEY_NOT_THIS_ACCOUNT')
      // Gamma E-3 (AC-4, P12.3 / P12.4): the restore admission authority and the reader's signing key id come from the SIGNED policy only; a caller-chosen restore authority is constructor authority
      if (Object.hasOwn(deps, 'restoreAuthorities')) throw fail('READER.CONSTRUCTOR_AUTHORITY_REFUSED:restoreAuthorities')
      const la = liveAuthorityFromPolicy(deps.policy, { roles: ['delivery_verifier'] }); if (!la.ok) throw fail(`READER.LIVE_AUTHORITY_REFUSED:${la.problems[0]}`)
      if (la.authority.issuerKeyIds.delivery_verifier !== keyHandle.keyId) throw fail('READER.KEY_NOT_THE_POLICY_KEY')
      if (la.authority.provisioning.roles.delivery_verifier?.account !== 'dh3-reader') throw fail('READER.ACCOUNT_NOT_THE_POLICY_READER')
      // Gamma E-3 (AC-4, P12.1): the revocation witness every restore seal records is the EXTERNAL RevocationWitness pinned to the SIGNED policy's revocation authority, re-checked on every read; a caller's read
      // function, a look-alike or a witness pinned to another key set is refused (no seal could otherwise record a head of an authority the policy never named)
      const revocationWitness = policyBoundWitnessRead(deps.revocationWitness, la.authority.revocationAuthority); if (!revocationWitness) throw fail('READER.REVOCATION_WITNESS_NOT_POLICY_BOUND')
      const { gitFacts, revocationWitness: _supplied, ...rest } = deps
      const issuer = createIndependentDeliveryIssuer({ ...rest, revocationWitness, restoreAuthorities: la.authority.restoreAuthorities, identity: 'delivery_verifier', keyId: keyHandle.keyId, readerSource, gitFacts, checkpointStore })
      if (typeof issuer?.retainedRequestIds === 'function') retained.requestIds = () => issuer.retainedRequestIds() // Gamma C-4: claim refs are looked up for exactly the requests this reader admitted
      return issuer
    },
  })
}
