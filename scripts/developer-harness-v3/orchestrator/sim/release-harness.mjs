// Developer Harness V3 (D3.7) — SIMULATION harness for merge, release and recovery. Everything is labelled SIMULATED; keys are generated TEST keys under the OS temp directory.
//
// Configurations (never mixed, always labelled in SIMULATED.txt):
//   * AUTHORITATIVE: the repository authority, evaluator and lifecycle, nothing activated -> every merge / release / recovery effect is REFUSED.
//   * AUTHORITATIVE_TEST_ACTIVATION: the repository authority with the delivery + merge/release/recovery actions activated in a temp-only TEST policy. Shows exactly what the
//     integrated contract would and would not allow WITHOUT the D3.7 proposals (e.g. no reader-issued merge receipt, no release admission).
//   * P8_PROPOSAL_TEST_ACTIVATION (default for the D3.7 suites): a DISPOSABLE copy of the authority with proposal P8 applied (and, with `p9`, a labelled PROPOSAL_UNDER_TEST lifecycle
//     reducer with P9) and the same activation. The repository's authority, lifecycle and contracts are never modified; the copy lives only under the OS temp directory.
//   * PRE_INTEGRATION_TEST_ACTIVATION (HISTORICAL, config `pre_integration`, D3.9-F1): the repository authority with the D3.9 chain REVERSED on a disposable copy (digest-verified) and the labelled pre-P9 lifecycle reducer — the
//     state before the owner-authorized integration. Always explicit, never implicit; used ONLY to keep historical refusal coverage (e.g. NO_RELEASE_COMPLETION_REQUIRES_P9, the pre-P8 merge-target gap).
// The simulated production workflows refuse a V3 request exactly like the real ones unless `prod.v3Mode` (= proposal P10, design only, labelled).
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { writeFileSync } from 'node:fs'
import { Ledger } from '../ledger/ledger.mjs'
import { createReleaseReaderExtension } from '../issuer/release-reader.mjs'
import { MergeController } from '../release/merge-controller.mjs'
import { mintSimulatedExclusion } from '../exclusion/trusted-exclusion.mjs'
import { ReleaseController } from '../release/release-controller.mjs'
import { RELEASE_ACTIONS } from '../release/release-contract.mjs'
import { DELIVERY_ACTIONS, ROOT, createDeliveryHarness, disposableCopy, preD39Reducer, proposalReducer, reverseD39Chain, testActivationAuthority } from './delivery-harness.mjs'
import { requireKnownAuthorityState } from './authority-state.mjs'
import { SIM_P10_BLOB, SIM_P10_ROLLBACK_BLOB, SimProduction } from './sim-production.mjs'
import { REPOSITORY_RELEASE_CONTRACT } from '../release/release-contract.mjs'
import { FixtureClock } from './harness.mjs'

export const P8 = 'P8-d37-merge-release-recovery-authority.patch'
export const P9 = 'P9-d37-no-release-completion-lifecycle.patch'
export const P11 = 'P11-d38-owner-identity.patch'
const AUTH_FILES = ['scripts/developer-harness-v3/authority/contract.mjs', 'scripts/developer-harness-v3/authority/evaluator.mjs', 'scripts/developer-harness-v3/authority/evidence.mjs', 'scripts/developer-harness-v3/authority/migration-facts.mjs',
  'scripts/developer-harness-v3/authority/policy-version.mjs', 'scripts/developer-harness-v3/authority/spend.mjs', 'scripts/developer-harness-v3/lib/canonical.mjs', 'scripts/developer-harness-v3/lib/paths.mjs', 'docs/developer-harness-v3/authority-contract.json',
  // P8 also carries its (transparent) D3.2 test-expectation updates; they are copied so the patch applies, and are not imported here
  'scripts/developer-harness-v3/tests/helpers.mjs', 'scripts/developer-harness-v3/tests/evaluator.test.mjs', 'scripts/developer-harness-v3/tests/security.test.mjs']

let P8_AUTH = null
/** The P8 authority from a DISPOSABLE patched copy (labelled). Its loadPolicy brands policies for ITS evaluator only; the repository evaluator refuses them. */
export async function p8Authority() {
  if (P8_AUTH) return P8_AUTH
  const t = disposableCopy([P8], AUTH_FILES, 'dh37-p8-authority-')
  const m = async (rel) => import(pathToFileURL(path.join(t, rel)).href)
  const contract = await m('scripts/developer-harness-v3/authority/contract.mjs'); const evaluator = await m('scripts/developer-harness-v3/authority/evaluator.mjs'); const evidence = await m('scripts/developer-harness-v3/authority/evidence.mjs')
  P8_AUTH = Object.freeze({ label: 'P8_PROPOSAL_TEST_ACTIVATION', root: t, loadPolicy: contract.loadPolicy, buildPolicyBundle: contract.buildPolicyBundle, policyRevision: contract.policyRevision,
    contract: contract.loadContractFile(path.join(t, 'docs/developer-harness-v3/authority-contract.json')), evaluate: evaluator.evaluate, evidence })
  return P8_AUTH
}
// D3.8 remediation (H): the dedicated OWNER identity proposal P11 is exercised ONLY on disposable copies. P11 also touches key-custody.mjs (the issuing-identity list), so the copy's key generator is
// carried with the authority: a harness that registers an owner key under identity `owner` uses THAT generator, never the repository's (which refuses the identity until the owner integrates P11).
const P11_FILES = [...AUTH_FILES, 'scripts/developer-harness-v3/orchestrator/issuer/key-custody.mjs']
const proposalAuthorities = new Map()
async function copyAuthority(patches, label, prefix, { reverse = false } = {}) {
  if (proposalAuthorities.has(label)) return proposalAuthorities.get(label)
  const t = disposableCopy(patches, P11_FILES, prefix)
  if (reverse && requireKnownAuthorityState(ROOT) === 'post_integration') reverseD39Chain(t) // D3.9-F1: back to the digest-verified pre-integration authority (labelled HISTORICAL by the caller)
  const m = async (rel) => import(pathToFileURL(path.join(t, rel)).href)
  const contract = await m('scripts/developer-harness-v3/authority/contract.mjs'); const evaluator = await m('scripts/developer-harness-v3/authority/evaluator.mjs'); const evidence = await m('scripts/developer-harness-v3/authority/evidence.mjs'); const custody = await m('scripts/developer-harness-v3/orchestrator/issuer/key-custody.mjs')
  const a = Object.freeze({ label, root: t, loadPolicy: contract.loadPolicy, buildPolicyBundle: contract.buildPolicyBundle, policyRevision: contract.policyRevision, contract: contract.loadContractFile(path.join(t, 'docs/developer-harness-v3/authority-contract.json')), evaluate: evaluator.evaluate, evidence, generateKey: custody.generateIssuerKey })
  proposalAuthorities.set(label, a); return a
}
/**
 * D3.9-F1 (doc 76 §4): the HISTORICAL pre-integration authority — the repository authority with the D3.9 chain (P8v2 -> P9 -> P11 -> R31r1) REVERSED on a disposable copy, digest-verified back to the pinned pre-integration bytes.
 * Config `pre_integration` is explicit and labelled in every authority mode; it is never selected implicitly and never counted as integrated-authority verification.
 */
export const preIntegrationAuthority = () => copyAuthority([], 'PRE_INTEGRATION_TEST_ACTIVATION', 'dh39f-pre-authority-', { reverse: true })
/** The repository's authority + P11 (owner identity) on a disposable copy. */
export const p11Authority = () => copyAuthority([P11], 'P11_PROPOSAL_TEST_ACTIVATION', 'dh38-p11-authority-')
/** D3.9 R-51: the revised merge / release / recovery authority P8v2 (applied INSTEAD of P8) on a disposable copy. */
export const P8V2 = 'P8v2-d39-merge-release-recovery-authority-admission-binding.patch'
export const p8v2Authority = () => copyAuthority([P8V2], 'P8v2_PROPOSAL_TEST_ACTIVATION', 'dh39-p8v2-authority-')
/** The chain P8 -> P11 (merge / release / recovery authority, then the dedicated owner identity) on a disposable copy. */
export const p8p11Authority = () => copyAuthority([P8, P11], 'P8+P11_PROPOSAL_TEST_ACTIVATION', 'dh38-p8p11-authority-')

let P9_RED = null
export const p9Reducer = async () => (P9_RED ??= await proposalReducer([P9]))
let PRE_D39_RED = null
const preD39ReducerCached = async () => (PRE_D39_RED ??= await preD39Reducer()) // D3.9-F1: the labelled pre-P9 lifecycle (temp-only), only for config `pre_integration`

/**
 * W8 (HISTORICAL, labelled): the repository release contract BEFORE the owner pin of the P10 workflow blobs — no request-expiry input, no pinned blob (the pre-P10 workflows). Never a default: a suite that models the
 * pre-P10 world (today's workflows refusing every V3 request, no fence, an unresolved dispatch that can never be proven absent) passes it explicitly as `contract`.
 */
export const PRE_W8_RELEASE_CONTRACT = Object.freeze({ ...REPOSITORY_RELEASE_CONTRACT, p10: Object.freeze({ request_expiry_input: false, workflow_blobs: Object.freeze([]) }) })

/** R-32: a SIMULATED single-controller exclusion. It is NOT OS-enforced and is accepted only by a controller configured `simulated: true`. */
export const simulatedExclusion = () => mintSimulatedExclusion() // D3.9 R-56: minted by the trusted exclusion module (a look-alike object is refused even in simulation)

/**
 * @param {{root:string, config?:'p8'|'authoritative_test'|'authoritative', p9?:boolean, prod?:object, gh?:object, scenario?:object, facts?:object, dcfg?:object, mcfg?:object, rcfg?:object,
 *   clock?:FixtureClock, forwardFix?:object, exclusion?:object, allowedMergeMethods?:string[]}} o
 */
export async function createReleaseHarness({ root, config = 'p8', p9 = false, prod = {}, gh = {}, scenario = {}, facts = {}, cfg = {}, dcfg = {}, mcfg = {}, rcfg = {}, clock = new FixtureClock(), forwardFix = { derivedTasks: false }, exclusion = simulatedExclusion(), contract: contractIn = undefined, p10 = false, extraKeys = [], ledgerOptions = {} }) {
  // D3.9 R-49: `p10` = the SIMULATED P10 request-expiry mode: the contract declares the input and pins the simulated workflow blob (instead of the owner's W8 pins of the repository contract)
  // W8: ONE source for every P10 pin of the harness — the EFFECTIVE contract (an explicit `contract`, else the REPOSITORY contract with the owner's pins; `p10` replaces only its p10 block by the simulated pin). The reader
  // extension, the issuer's fence pin (DeliveryIssuer refuses two pins that disagree: ISSUER.P10_PIN_INCONSISTENT) and the controllers all receive exactly this contract.
  const base = contractIn ?? REPOSITORY_RELEASE_CONTRACT
  const contract = p10 ? Object.freeze({ ...base, p10: Object.freeze({ request_expiry_input: true, workflow_blobs: Object.freeze([SIM_P10_BLOB, SIM_P10_ROLLBACK_BLOB]) }) }) : base // Gamma C-4: one pin PER workflow (release, rollback)
  const pins = contract.p10?.workflow_blobs ?? []
  // the simulated P10 workflows (v3Mode) are the definitions the effective contract pins, in its (release, rollback) order; one pin covers both; no pin = the labelled simulated id (an unpinned blob, refused under P10)
  const workflowBlobs = Object.freeze({ release: pins[0] ?? SIM_P10_BLOB, rollback: pins[1] ?? pins[0] ?? SIM_P10_BLOB })
  if (config !== 'authoritative' && !Ledger.isTempLedgerPath(path.join(root, 'ledger.sqlite'))) throw new Error('RELEASE_HARNESS.ACTIVATED_POLICY_OUTSIDE_TEMP')
  const authority = config === 'p8' || config === 'p8_pre_p9' ? await p8Authority() : config === 'p8v2' ? await p8v2Authority() : config === 'p11' ? await p11Authority() : config === 'p8p11' ? await p8p11Authority() : config === 'pre_integration' ? await preIntegrationAuthority() : config === 'authoritative_test' ? await testActivationAuthority() : null
  const activate = config === 'authoritative' ? [] : [...DELIVERY_ACTIONS, ...RELEASE_ACTIONS]
  let L = null
  const ancestry = (sha) => { const r = L?.db.prepare('SELECT base_sha, tree_digest FROM candidates WHERE candidate_sha=? ORDER BY candidate_id DESC LIMIT 1').get(sha); return r ? { base: r.base_sha, tree: r.tree_digest } : null }
  const h = await createDeliveryHarness({ root, testActivation: config !== 'authoritative', activate, extraKeys, ...(authority ? { authority } : {}), gh, facts, cfg, dcfg, clock, scenario, ancestry, issuerExtensions: [createReleaseReaderExtension({ contract })], p10WorkflowBlobs: pins,
    ...(p9 ? { proposalLifecycle: await p9Reducer() } : config === 'pre_integration' || config === 'p8_pre_p9' ? { proposalLifecycle: await preD39ReducerCached() } : {}), ledgerOptions })
  L = h.ledger
  // P10 C2: with `prod.p10Verifier` the simulated workflows run the REAL verifier under the reader keys an owner would pin in V3_READER_PUBLIC_KEYS (the delivery_verifier keys of the policy)
  const readerKeys = prod.p10Verifier === true && prod.readerKeys === undefined ? Object.fromEntries(Object.entries(h.delivery.policy.trusted_keys).filter(([, k]) => k.identity === 'delivery_verifier').map(([id, k]) => [id, k.public_key])) : prod.readerKeys
  const production = new SimProduction({ dir: h.dirs.world, clock: clock.now, github: h.github, scenario: { workflowBlobs, ...prod, ...(readerKeys !== undefined ? { readerKeys } : {}) } }); h.github.attachProduction(production)
  const credentials = Object.freeze({ merge: Object.freeze({ scope: 'merge', simulated: true }), production_release: Object.freeze({ scope: 'production_release', simulated: true }), production_recovery: Object.freeze({ scope: 'production_recovery', simulated: true }) })
  const merge = new MergeController({ delivery: h.delivery, merger: h.github, credential: credentials.merge, exclusion, cfg: { simulated: true, ...mcfg }, contract, effectGate: h.trust.gateFor(() => merge.exclusion) })
  const release = new ReleaseController({ delivery: h.delivery, adapter: h.github, credentials, exclusion, cfg: { simulated: true, ...rcfg }, forwardFix, contract, effectGate: h.trust.gateFor(() => release.exclusion) })
  h.delivery.exclusion = exclusion // one controller process, one exclusion (D3.9-R A1: the delivery gate is bound to it)
  /** engine -> delivery -> merge -> release, deterministically; the fixture clock jumps to the next persisted wake-up when nothing is runnable. */
  async function drive({ until = () => false, maxRounds = 600, stepMs = 60_000, onRound = null } = {}) {
    const log = []
    for (let i = 0; i < maxRounds; i += 1) {
      if (until()) return { done: true, rounds: i, log }
      const a = await h.engine.tick(); const b = await h.delivery.tick(); const c = await merge.tick(); const d = await release.tick()
      log.push({ e: a.action ?? null, d: b.steps.filter((s) => s.progressed).map((s) => `${s.task_id}:${s.action}`), m: c.steps?.filter((s) => s.progressed).map((s) => `${s.task_id}:${s.action}`) ?? [], r: d.steps?.filter((s) => s.progressed).map((s) => `${s.task_id}:${s.action}`) ?? [] })
      if (onRound) await onRound(i, { a, b, c, d })
      if (!a.progressed && !b.progressed && !c.progressed && !d.progressed) {
        const next = [h.engine.nextWakeup(), h.delivery.nextWakeup()].filter((x) => Number.isFinite(x) && x > clock.now())
        clock.advance(next.length ? Math.min(Math.min(...next) - clock.now() + 1, 10 * 60_000) : stepMs)
      }
    }
    return { done: until(), rounds: maxRounds, log }
  }
  const label = { p8: `P8_PROPOSAL_TEST_ACTIVATION${p9 ? '+P9_PROPOSAL_LIFECYCLE' : ''}`, p8v2: `P8v2_PROPOSAL_TEST_ACTIVATION${p9 ? '+P9_PROPOSAL_LIFECYCLE' : ''}`, p8_pre_p9: 'P8_PROPOSAL_TEST_ACTIVATION+PRE_P9_LIFECYCLE(HISTORICAL)', pre_integration: `PRE_INTEGRATION_TEST_ACTIVATION(HISTORICAL)${p9 ? '+P9_PROPOSAL_LIFECYCLE' : '+PRE_P9_LIFECYCLE'}`, p11: `P11_PROPOSAL_TEST_ACTIVATION${p9 ? '+P9_PROPOSAL_LIFECYCLE' : ''}`, p8p11: `P8+P11_PROPOSAL_TEST_ACTIVATION${p9 ? '+P9_PROPOSAL_LIFECYCLE' : ''}`, authoritative_test: 'AUTHORITATIVE_TEST_ACTIVATION', authoritative: 'AUTHORITATIVE' }[config] + (prod.v3Mode ? '+P10_WORKFLOW_MODE_SIMULATED' : '')
  writeFileSync(path.join(root, 'SIMULATED.txt'), `Produced by the D3.7 merge/release/recovery simulation (${label}). No network, GitHub, production, model or real key was involved; proposals were applied to disposable temp copies only.\n`)
  return { ...h, production, merge, release, credentials, drive, label }
}
