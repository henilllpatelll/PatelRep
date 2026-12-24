// Developer Harness V3 (D3.9-R A10: SEC-09, EVD-1, EVD-2) — which AUTHORITY STATE does this checkout hold, recognized by digest, never assumed.
//
// The protected chain P8v2 -> P9 -> P11 -> R31r1 is prepared, not integrated. Once the owner integrates it, the test harness used to RE-APPLY the historical proposals onto authority files that already contain them
// ("proposal P8 does not apply", "integrated C1 does not reverse-apply") — 220 tests in 49 files turned red, and with them every D3.9 security suite. Two states are recognized EXACTLY (sha256 of every authority-state file):
//   pre_integration   the repository authority as it is on this branch (the base the chain was cut against)
//   post_integration  the same authority with exactly the chain applied (P8v2, P9, P11 and R31's protected hunks)
// Anything else — a partially applied chain, an edited authority file, an unknown future state — is REFUSED (fail closed): no test configuration is built on an authority state nobody reviewed.
// In the post-integration state a disposable proposal copy first REVERSES the chain on the copy (digest-verified back to the pinned pre-integration bytes) and only then applies the requested historical proposals: a
// historical proposal test runs against exactly the bytes it was written for, and nothing is ever applied twice. No authoritative file is read for writing or changed.
import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'

/** The chain, in application order (reversed last-first). Files live in docs/developer-harness-v3/proposals; digests are pinned in the manifest. */
export const D39_CHAIN = Object.freeze([
  Object.freeze({ id: 'P8v2', file: 'P8v2-d39-merge-release-recovery-authority-admission-binding.patch' }),
  Object.freeze({ id: 'P9', file: 'P9-d37-no-release-completion-lifecycle.patch' }),
  Object.freeze({ id: 'P11', file: 'P11-d38-owner-identity.patch' }),
  Object.freeze({ id: 'R31r1', file: 'R31r1-d39-publish-ready-delivery-target-after-chain-rebased.patch' }),
  // V3 activation final: R-42 / R-43 (reviewed patch 9dce2f12, byte-for-byte) changes authority/git-facts.mjs, a root-of-trust file the D3.6 correction C1 also touched. It is APPENDED here so every reconstruction reverses it first.
  Object.freeze({ id: 'R42R43', file: 'R42R43-d39-own-keys-and-git-digest-recheck.patch' }),
  // V3 activation PR-gamma: R-57 T1 (frozen track-b patch d57b5222, byte-for-byte) removes the evaluator's security-review waiver in authority/evaluator.mjs. APPENDED, so every reconstruction reverses it first.
  Object.freeze({ id: 'R57T1', file: 'R57T1-d39-evaluator-no-security-review-waiver.patch' }),
  Object.freeze({ id: 'P12r2c', file: 'P12r2c-d39-restore-policy-transition-contract.patch' }), // V3 activation WP-D: the P12r2 restore policy-transition loader fields (proposal, owner-reviewed); re-cut r2: APPENDED after R57T1, so every reconstruction reverses it first
  // V3 activation PR-gamma: the reviewed R-57 T1 test-expectation changes (506e4c32) in tests that P8v2 / R31r1 edit or create; no authority-state file. APPENDED, so every reconstruction reverses it first.
  Object.freeze({ id: 'R57T1t', file: 'R57T1t-d39-security-review-test-expectations.patch' }),
  // Gamma consolidated engineering (independent review C-1): canonical Ed25519 key identity for P12r2c role separation (contract.mjs). APPENDED, so every reconstruction reverses it first.
  Object.freeze({ id: 'P12r2c1', file: 'P12r2c1-d39-canonical-key-separation.patch' }),
  // Gamma consolidated engineering (independent review C-7 / D-9): the lifecycle half of R-57 fail closed — no security-review waiver path in lifecycle.mjs. APPENDED, so every reconstruction reverses it first.
  Object.freeze({ id: 'R57T2', file: 'R57T2-d39-lifecycle-no-security-review-waiver.patch' }),
  // Gamma E-3 (AC-4, P12.1-P12.6, R-55) + the owner's P12r2c1 retention decision: the signed live authority, authenticated policy loading and explicit reader-key retention (contract.mjs). APPENDED, so every
  // reconstruction reverses it first.
  Object.freeze({ id: 'P12r3', file: 'P12r3-d39-signed-live-authority.patch' }),
  // Track 1 PR-2 (security review H2, M1, M3 / L3): the owner-installed trust root (new authority/trust-root.mjs), signed-policy expiry (envelope version 2) and the prepared / sealed issuer key directory
  // (contract.mjs, key-custody.mjs). APPENDED, so every reconstruction reverses it first.
  Object.freeze({ id: 'P14', file: 'P14-d39-installed-trust-root-expiry-key-custody.patch' }),
  // Independent review of P12r2c1 / P12r3 / R57T2 (2026-12-21): duplicate revocation key, distinct native helper programs, bounded clock skew, signed-policy equivocation (contract.mjs) and the
  // security-review flag on a resume (lifecycle.mjs). APPENDED, so every reconstruction reverses it first.
  Object.freeze({ id: 'P15', file: 'P15-d39-review-remediation-p12r3-r57t2.patch' }),
  // Reviews of the R-57 coverage and of R31r1 (2026-12-24, doc 85): the credential action needs the security review, and the loader requires the review binding and the delivery-target check (authority-contract.json,
  // contract.mjs, policy-version.mjs). APPENDED, so every reconstruction reverses it first.
  Object.freeze({ id: 'P16', file: 'P16-d39-review-remediation-r57-r31r1.patch' }),
])
/** Historical proposals superseded by, or contained in, the chain: requesting them on a post-integration checkout means "on the pre-integration base", never "on top of the integrated chain". */
export const D39_CHAIN_OR_SUPERSEDED = Object.freeze(['P8-d37-merge-release-recovery-authority.patch', ...D39_CHAIN.map((c) => c.file), 'R31-d39-publish-ready-delivery-target-after-chain.patch'])
export const AUTHORITY_STATE_PINS = Object.freeze({
  pre_integration: Object.freeze({
    'scripts/developer-harness-v3/authority/contract.mjs': '9c461d4aef50ee45591b07d92e498655dbc1a237aefaf33204dd8e7d88e8b70f',
    'scripts/developer-harness-v3/authority/evaluator.mjs': '162edb62bea6c2813f2b299d583b75a76297091af53a2089de07412120032766',
    'scripts/developer-harness-v3/authority/evidence.mjs': '2b2fb59e00d7474fa32c4be5f8ce220cb5df625136a4d37e32ff39553fa7663d',
    'scripts/developer-harness-v3/lifecycle/lifecycle.mjs': 'efff03ad26a2e02de1a0da9262db27768e7ce56b4560d27305463e5d52e431d3',
    'docs/developer-harness-v3/authority-contract.json': '9de91ee11e48c3c62328afebced92c8aac632912e1d0d482f06b4e16eaebd903',
    'docs/developer-harness-v3/task-lifecycle.json': '5e6b82a04b9753a7187aea65a5483c7fb28e77f5bdf727b31ca2c5d8dd02e549',
    'scripts/developer-harness-v3/orchestrator/issuer/key-custody.mjs': '51384ff5549dc57d3456df0daecc8f74c31e4181b297969b70e6c16e74b495d0',
    'scripts/developer-harness-v3/authority/policy-version.mjs': '61b7a9f2bd4c9eca3d130892e79b8862f3afda97cbd8cf5c045cf7bb602a4805', // unchanged until P16
    'scripts/developer-harness-v3/authority/git-facts.mjs': 'af64c854d28597cb77b5d552f8339d927c57535373df755c0490efadc342d9a4', // = its D3.6 post-chain digest (the layers join)
  }),
  post_integration: Object.freeze({
    'scripts/developer-harness-v3/authority/contract.mjs': 'cb43c6ad1280535131395f115c08faafb2da1b17a87bb920d5e458d81fe472b0', // P16 applied (was 4b3476a3... after P15, ba830492... after P14, 67bccdbe... after P12r3, 8c51487d... after P12r2c1, 9cd90c80... after P12r2c, f37e5ba8... before P12r2c)
    'scripts/developer-harness-v3/authority/evaluator.mjs': 'c4947bc52390e2468fb6434501d049e3f028d81f9ac6589fa12d9a1aee6edca3', // R57T1 applied (was 89db7ba0... after R31r1)
    'scripts/developer-harness-v3/authority/evidence.mjs': '39bb7f0e352472f79f21926a37417826b98386d1ca1af7909734e8d59a798800',
    'scripts/developer-harness-v3/lifecycle/lifecycle.mjs': 'ccaf4bf9f1a99f6df716b67132ea0a987f8f7e3f9fde6157f6b85b5eaa016332', // P15 applied (was 8d829a03... after R57T2, 0c4935c0... after P9)
    'docs/developer-harness-v3/authority-contract.json': '9ce9a99b91be7f6e5e6ac2a92588d855b8ab1ae6450a5286e379461d830909b1', // P16 applied (was 11e57f11... after R31r1)
    'docs/developer-harness-v3/task-lifecycle.json': 'f9772831e7b1110623dd477c812c4ca34d276e0141be14722bd5acc33eecc9ac',
    'scripts/developer-harness-v3/orchestrator/issuer/key-custody.mjs': '1cbde5483459f65fdd6581e9ebcaea5da40f0fcd66af3a68675a5b31bf18da80', // P14 applied (was acc6d8a3... after P11)
    'scripts/developer-harness-v3/authority/policy-version.mjs': 'a7dc2fc6b73073d0a73cf481eb1a1700e6d3ae7113e749fa0eef45e313a47bb7', // P16 applied
    'scripts/developer-harness-v3/authority/git-facts.mjs': '0184cf9e6821fc406ace064b7d7f656fb2f3708ff6a0dfdf88cdf5b2f49cabed', // R42R43 applied
  }),
})
export const AUTHORITY_STATE_FILES = Object.freeze(Object.keys(AUTHORITY_STATE_PINS.pre_integration))
/** LF-normalized bytes (the pins are of the LF checkout; a CRLF checkout is recognized as the same state — EVD-5). */
const fileDigest = (root, f) => { const p = path.join(root, f); if (!existsSync(p)) return null; return createHash('sha256').update(readFileSync(p, 'utf8').replace(/\r\n/g, '\n'), 'utf8').digest('hex') }

/**
 * @returns {{state:'pre_integration'|'post_integration'}|{state:'partial'|'unknown', code:string, files:string[]}} — partial: every file is in one of the two pinned states but they are MIXED (a half-applied chain);
 * unknown: at least one file matches neither (an edited or unreviewed authority).
 */
export function authorityState(root, { files = AUTHORITY_STATE_FILES } = {}) {
  const got = Object.fromEntries(files.map((f) => [f, fileDigest(root, f)]))
  const pre = files.filter((f) => got[f] === AUTHORITY_STATE_PINS.pre_integration[f]); const post = files.filter((f) => got[f] === AUTHORITY_STATE_PINS.post_integration[f])
  if (pre.length === files.length) return { state: 'pre_integration' }
  if (post.length === files.length) return { state: 'post_integration' }
  const neither = files.filter((f) => !pre.includes(f) && !post.includes(f))
  return neither.length ? { state: 'unknown', code: 'AUTHORITY_STATE.UNKNOWN', files: neither } : { state: 'partial', code: 'AUTHORITY_STATE.PARTIALLY_INTEGRATED', files: post }
}
/** The recognized state or a thrown, fixed refusal. */
export function requireKnownAuthorityState(root, o) {
  const s = authorityState(root, o); if (s.state === 'pre_integration' || s.state === 'post_integration') return s.state
  throw Object.assign(new Error(`${s.code}:${s.files.slice(0, 3).join(',')}`), { code: s.code })
}

/**
 * D3.9-F1 (doc 76 §7): the AUTHORITY CONFIGURATION a V3 test run uses is EXPLICIT, VALIDATED and BOUND TO THE RECOGNIZED STATE — never an inherited default.
 *   integrated  this checkout's OWN authority; valid only when it is recognized BY DIGEST as post_integration (nothing is reconstructed)
 *   p8 / p8v2   labelled HISTORICAL reconstructions on a disposable copy; valid on either recognized state
 * `requested` is the value of DH3_AUTHORITY_CONFIG (undefined = absent). Absent resolves FROM THE DIGEST-RECOGNIZED STATE (post_integration -> integrated, pre_integration -> p8), so a bare run on an integrated
 * checkout can never silently become a historical P8 run. A partially integrated or unknown authority, an unknown or empty value, and `integrated` on a state that is not post_integration are all REFUSED (fail closed).
 * @returns {{ok:true, state:string, config:string, source:'explicit'|'digest'}|{ok:false, code:string}}
 */
export const AUTHORITY_CONFIGS = Object.freeze(['integrated', 'p8', 'p8v2'])
export function resolveAuthorityConfig({ root, requested } = {}) {
  const s = authorityState(root)
  if (s.state !== 'pre_integration' && s.state !== 'post_integration') return { ok: false, code: s.code }
  if (requested === undefined) return { ok: true, state: s.state, config: s.state === 'post_integration' ? 'integrated' : 'p8', source: 'digest' }
  if (typeof requested !== 'string' || !AUTHORITY_CONFIGS.includes(requested)) return { ok: false, code: `AUTHORITY_CONFIG.UNKNOWN:${String(requested).slice(0, 20)}` }
  if (requested === 'integrated' && s.state !== 'post_integration') return { ok: false, code: 'AUTHORITY_CONFIG.INTEGRATED_REQUIRES_POST_INTEGRATION_CHECKOUT' }
  return { ok: true, state: s.state, config: requested, source: 'explicit' }
}
