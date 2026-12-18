// Developer Harness V3 (D3.7) — the TRUSTED repository facts the merge, release and recovery controllers bind to. Fixed by trusted code; never chosen by a requester or a worker.
//
// Derived from the EXISTING repository control plane (audited in doc 42 §2), not invented:
//   * merge strategy — the Release Engineer auto-merge policy (scripts/release-engineer-auto-merge-policy.mjs) merges the exact sha and requires the merge commit's parents to be
//     [base_main, candidate]; production-release.yml eligibility requires tree(release_sha) == tree(PR head). Together: a MERGE COMMIT ('merge') on a strict, up-to-date branch.
//     'squash' is understood by the lineage verifier (merge-lineage.mjs) but NOT allowed by this contract; 'rebase' is never supported (no single verifiable commit).
//   * release — production-release.yml (workflow_dispatch: release_sha, version_bump, automation_source_run_id, reentry_source_run_id; concurrency production-deploy; API before web;
//     run-name embeds the sha). Automated dispatch is accepted today ONLY from the Release Engineer bot (production-release-request-policy.mjs): a V3 release request is REFUSED by
//     the current workflow. Proposal P10 (design) adds a V3 mode; until then the simulated workflow refuses V3 provenance exactly like the real one.
//   * recovery — production-rollback.yml (target_version; automated mode only with a verified automation source) and the existing automatic path
//     production-auto-rollback-request.yml (workflow_run on stabilization). V3 PREFERS observing the existing automatic rollback over dispatching anything.
//   * stabilization — production-release-stabilization.yml (3 probes, 60 s apart; 2 consecutive failures = post_release_regression).
export const RELEASE_ACTION_IDENTITY = Object.freeze({ merge_pull_request: 'merger', production_release: 'production_releaser', production_recovery: 'recovery' })
export const RELEASE_ACTIONS = Object.freeze(Object.keys(RELEASE_ACTION_IDENTITY))

export const WORKFLOWS = Object.freeze({ release: '.github/workflows/production-release.yml', rollback: '.github/workflows/production-rollback.yml', stabilization: '.github/workflows/production-release-stabilization.yml',
  auto_rollback_request: '.github/workflows/production-auto-rollback-request.yml', deploy_health: '.github/workflows/deploy-check.yml' })

export const REPOSITORY_RELEASE_CONTRACT = Object.freeze({
  repository: 'henilllpatelll/PatelRep',
  allowed_merge_methods: Object.freeze(['merge']),
  strict_up_to_date: true,
  // D3.9 R-49 / F-4 + R-62: the production workflows' V3 request-expiry mode (proposal P10). `request_expiry_input:false` = TODAY's workflows (no such input exists; the dispatch inputs are unchanged and an unresolved dispatch can never be
  // proven absent). `workflow_blobs` = the OWNER-PINNED git blob ids of the P10 workflow definitions; only a workflow the reader sees at a pinned blob counts as an enforced fence. Both stay empty / false until the owner integrates P10.
  // W8 (owner pin, step 2 of W8-OWNER-PIN-PROPOSAL): the blobs of production-release.yml and production-rollback.yml, in that order, as `git rev-parse <main>:<workflow>` reports them on the main that carries the P10
  // workflows (main 1d0646ee; the same blobs as at X_beta 8ef7a295). Any later edit of either workflow changes its blob and the reader refuses admissions (ISSUER.P10_WORKFLOW_BLOB_NOT_PINNED) until the owner re-pins (R-62).
  p10: Object.freeze({ request_expiry_input: true, workflow_blobs: Object.freeze(['5e3e30b26a4088415680770f4e61ecaa07b840dc', '124a732ab3b3a984d684317104fb7fe03dac742a']) }),
  automated_version_bump: 'patch', // the only bump any automation dispatches today; minor/major is an owner decision
  // Paths whose change requires a production release (API + web are deployed by production-release.yml; migrations are applied by it).
  deployable_globs: Object.freeze(['apps/api/**', 'apps/web/**', 'supabase/migrations/**', 'railway.toml', 'vercel.json', 'package.json', 'package-lock.json']),
  // Shipped by EAS, not by production-release.yml: V3 has no mobile distribution authority (an owner decision, never a silent "done").
  mobile_globs: Object.freeze(['apps/mobile/**']),
  // Paths that are NEVER part of a production runtime. Anything matching neither list is treated as deployable (fail safe: release rather than miss one).
  non_deployable_globs: Object.freeze(['docs/**', '*.md', 'scripts/developer-harness-v3/**', 'scripts/developer-harness-v2/**', '.wolf/**', 'design_handoff_frontend_rework/**', 'design_handoff_gm_dashboard/**', 'design_handoff_mobile/**', 'figmaDesigns/**', 'e2e/**', 'spec/**']),
})

/**
 * Gamma review C-4: the WORKFLOW-SPECIFIC P10 pin. W8 pins the two blobs IN ORDER (production-release.yml, then production-rollback.yml; the literal above is unchanged); a fence or an admission is valid only at the
 * pinned blob of ITS OWN workflow — a rollback definition found at the release blob (or the reverse) is no fence. A list that is not exactly two distinct blobs names no workflow-specific pin (null).
 */
export const p10BlobFor = (contract, mode) => { const b = contract?.p10?.workflow_blobs; if (!Array.isArray(b) || b.length !== 2 || b[0] === b[1]) return null; return mode === 'release' ? b[0] : mode === 'rollback' ? b[1] : null }
/** The GitHub App actor of each V3 delivery role (one App per role; G-PUBLISHER-CREDENTIAL / G-MERGER-CREDENTIAL / G-RELEASER-CREDENTIAL). A merge by any other actor is "independent". */
export const V3_APP_ACTORS = Object.freeze({ merger: 'patelrep-v3-merger[bot]', production_releaser: 'patelrep-v3-releaser[bot]', recovery: 'patelrep-v3-recovery[bot]' })
/** The public production API URL the web build must point at (CLAUDE.md infrastructure table; deploy-check.yml drift job). */
export const EXPECTED_API_URL = 'https://noble-cooperation-production.up.railway.app'
/** Signed release documents (merge receipt, admissions, receipts): document <-> evidence link = `<prefix>-<first 48 hex of the document digest>` in the evidence idempotency_id. */
export const DOCUMENT_PREFIX = Object.freeze({ merge_receipt: 'mrc', release_decision: 'rdc', release_admission: 'rad', release_receipt: 'rrc', production_verification: 'pvf', recovery_admission: 'cad', recovery_receipt: 'crc' })
export const DOCUMENT_DOMAIN = Object.freeze(Object.fromEntries(Object.keys(DOCUMENT_PREFIX).map((k) => [k, `patelrep-developer-harness-v3-${k.replace(/_/g, '-')}\n`])))

/** D3.9 R-49: a request admitted under the P10 expiry fence is valid for `requestValidityMs`; a late run is refused by the WORKFLOW itself (first step) after `valid_until`, so absence is provable `graceMs` later from `minReads` spaced reads. */
export const FENCE_DEFAULTS = Object.freeze({ requestValidityMs: 30 * 60_000, graceMs: 5 * 60_000, minReads: 2, gapMs: 60_000 })
export const RELEASE_DEFAULTS = Object.freeze({
  pollBaseMs: 60_000, pollMaxMs: 15 * 60_000,
  stabilizationWindowMs: 15 * 60_000, // after the release receipt: the existing stabilization workflow (≈2.5 min) plus at least one Deploy Health cycle (15 min cron)
  minHealthReads: 2, healthReadGapMs: 5 * 60_000, // never "healthy" from one request: two independent runtime reads, spaced
  maxReleaseRequestsPerTarget: 2, maxRecoveryAttemptsPerRelease: 2, maxRollbacksPerTargetPerDay: 1, maxForwardFixesPerIncident: 1,
  releaseRunMaxMs: 3 * 3600_000, unresolvedEffectAfterMs: 6 * 3600_000, providerWaitMaxMs: 6 * 3600_000,
  releaseStallEscalationMs: 24 * 3600_000, maxPlanAmendments: 2, maxFollowUpFailures: 5, // F-2/F-3: a planner wait longer than a day, a plan that stays incomplete after 2 amendments, a decision follow-up that fails 5 times in a row -> an OBSERVABLE owner block / suspension
  // D3.9 R-47: a successful release run whose evidence artifact is still missing after this bound is escalated ONCE (owner block RELEASE_EVIDENCE_MISSING) while the release keeps waiting and keeps PRODUCTION OWNED.
  // D3.9 R-46: consecutive exceptions of one release step / reconcile / sweep / forward-fix / ownership check before that item becomes an observable technical suspension (ownership is never released by it).
  releaseEvidenceMaxMs: 6 * 3600_000, maxStepFailures: 5,
  // D3.9 R-55: derivation depth at which an automatic forward fix stops (1 = a corrective task never spawns another one automatically). Derived-task AUTHORITY itself stays an owner policy (G-DERIVED-TASK-AUTHORITY).
  maxDerivedTaskDepth: 1,
  // D3.9-R A9: a release whose dispatch keeps being refused before the transport is suspended after this bound (REL-1); the reader's merge order is read in at most this many signed pages (REL-2)
  dispatchRefusedMaxMs: 6 * 3600_000, maxMergeOrderPages: 8,
})
/** D3.9-R2: two refused dispatch attempts further apart than this are NOT consecutive (the release was not trying to dispatch in between): a new refusal streak starts. */
export const DISPATCH_REFUSED_GAP_MS = 3600_000
/**
 * D3.9-R2 (REL-1 timer): the CONSECUTIVE refusal streak after one more refused attempt at `now`. `stored` = the meta value (JSON {since,last,count}; a legacy bare number is a streak of one). Pure.
 * @returns {{since:number, last:number, count:number}}
 */
export function refusalStreak(stored, now, gapMs = DISPATCH_REFUSED_GAP_MS) {
  let s = null; try { const v = JSON.parse(String(stored ?? 'null')); s = typeof v === 'number' ? { since: v, last: v, count: 1 } : v } catch { s = null }
  if (!s || !Number.isSafeInteger(s.since) || !Number.isSafeInteger(s.last) || !Number.isSafeInteger(s.count) || s.last > now || s.since > s.last || now - s.last > gapMs) return { since: now, last: now, count: 1 }
  return { since: s.since, last: now, count: s.count + 1 }
}
/** D3.9-R A9 (REL-2): a merge-order page holds at most this many ranked receipts (≈76 canonical bytes each, well inside the 32 KB observation-details cap); more unordered entries than the cap is a loud refusal. */
export const MERGE_ORDER_LIMITS = Object.freeze({ page: 250, unordered: 100, details_bytes: 30_000 }) // D3.9-R2 (M8): details_bytes = the reader's own margin below the 32 KB observation cap
