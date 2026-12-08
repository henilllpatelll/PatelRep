# Developer Harness V3 — 47 D3.7 verification evidence, reviews, residuals (honest record)

Everything below ran OFFLINE in the sanitized workspace (doc 42 §1), in rebuilt environments, against the simulated GitHub/production world. Nothing here is live evidence; no activation gate is closed by it.

## 1. Regression runs (Windows)
| Run | Code | Result |
|---|---|---|
| Baseline, Node 24.19.0 | snapshot of `62298d16` | 64/65 files passed; `security` `sec #2` failed only because the first allowlist omitted `apps/api/{services,routers}` (it lists the real agent files); after adding them (tree-identical to main) `security` 17/17 → baseline **719/719** |
| Full, Node 24.19.0 | `16843b4` (pre-review) | **745 tests, 69/71 files passed**; 2 failures were un-updated pre-D3.7 expectations (`d34-proposals`: proposals must be integrated/superseded, not-a-patch list; `d35-boundaries`: "31 gates" engine message) — updated transparently in `fd4af5f` (§3), both files then pass (7/7, 4/4) |
| Targeted, Node 24.19.0 | `fd4af5f` (final) | every D3.7 file passes: d37-merge 6/6, d37-release 6/6, d37-recovery 6/6, d37-authority 5/5, d37-boundaries 4/4, d37-e2e 1/1; and the touched existing files: d34-ledger 11/11, d34-proposals 7/7, d35-slots 14/14, d35-boundaries 4/4, d36-authority 11/11, d36-ci-staging 15/15, d36-e2e 1/1, d36-lifecycle 7/7, d36-proposals 5/5, d36-reconcile 14/14, d36-rem-latest-run 12/12, d36-rem-outcomes 13/13, d36-rem-stale-eligibility 16/16, d36-watchdog 5/5, d34-rem-f3-intents 15/15, d34-issuer 19/19 |
| **Full, Node 24 + Node 22** | `fd4af5f` (final) | **NOT COMPLETED.** Stopped by the Claude Code low-memory reaper after 5/71 files (all passed); free memory fell to ≈1.7 GB, below the 3 GB admission floor. Not restarted (no bypass of the reaper). Resume with the resumable runner (state kept per file) when ≥ 3 GB is free; Node 22 has not run at all on D3.7 code |
| Linux protected CI | — | **not run** (containment forbids publishing); D3.6 Linux results do NOT cover D3.7 |
Registry: `run-v3-suites.mjs` pins 71 files (+6 D3.7), `checkRegistry()` = `[]`; the runners refuse skips. Root-level workflow contract tests (`scripts/*.test.mjs`) were NOT run: several shell out to `gh`/network in non-test paths and the D3.7 change touches no workflow; the protected workflows are byte-identical to `main`. V2 suites were not re-run (no V2 file changed).

## 2. Proposal verification (disposable copies only)
P8, P8+P9: evaluator 28/28, foundation 11/11, promotion 8/8, hardening 20/20, final-review 7/7, d36-authority 11/11, lifecycle 13/13, git-facts 8/8, subscription 12/12, security 16/17 (`sec #2` needs tracked files; runs in place at integration). Digests: `proposals/manifest.json`.

## 3. Intentional expectation changes (each STRONGER or a recorded count)
`d35-slots` schema 5 (V4 now digest-pinned; V5 drops only the D3.6 "no merged" placeholder) · `d36-lifecycle` merged milestone needs a verified receipt (`MERGED_REQUIRES_VERIFIED_MERGE_RECEIPT`) · `d36-rem-outcomes` a merge without its target is `SUBJECT.UNDERIVABLE` (was `null`) · `d35-boundaries` 41 gates (+10, none closed) · `d34-proposals` P8/P9 `proposed`, P10 design-only. P8 carries its own D3.2 updates (helpers: explicit `security_review_required:false`, merge requests with exact targets, imposter key, release admission self-attestation) — doc 46 §1.

## 4. Simulated end-to-end acceptance (`d37-e2e`, labelled `P8_PROPOSAL_TEST_ACTIVATION+P9_PROPOSAL_LIFECYCLE+P10_WORKFLOW_MODE_SIMULATED`)
One request + a code dependent; failing first test run; transient CI failure re-run; lost merge response reconciled; receipts; dependent unlocked on the merge; controller crash right after the production dispatch + restart; competing owner release; post-release regression; existing automatic rollback observed + recovery receipt; derived forward fix through the full pipeline; re-entry release verified healthy; all three tasks completed. Asserted: 0 owner interventions, 0 genuine blockers, merges = receipts, V3 release dispatches = release identities, no V3 rollback, every completion backed by a verified-healthy release containing the task, every merge of the exact final candidate, ≤ 30 reasoning sessions, recovery decisions `reasoning_used:false`. Impossible-recovery scenario (`d37-recovery`): a migration-carrying regression → no rollback of any kind, genuine owner blocker `ROLLBACK_UNSAFE_NO_FORWARD_FIX_AUTHORITY`.

## 5. Independent reviews (read-only contexts inside the sanitized workspace)
| Reviewer | Code | Verdict | Disposition |
|---|---|---|---|
| Sonnet (high), code | `16843b4` | NO-GO: M1 retry observed under the old request id; M2 forward fix re-stating a final release / crash window; M3 exhausted/conflict only waited; M4 held tasks of a verified release stranded; O1–O6 | M1–M4, O1–O4 fixed in `fd4af5f` (+ M1 regression test) |
| Opus (high), security | `16843b4` | GO with M1: externally merged changes in the range deployed on V3 authority; O1–O9 | M1 fixed (owner decision `EXTERNAL_CHANGE_NOT_AUTHORIZED` + test); O6/O9 fixed; others → §6 |
| Sonnet (high), re-verification | `16843b4..fd4af5f` | **GO** — all mandatory FIXED; O2 partial; 5 new low/medium hardening gaps | §6 |

## 6. D3.7 residual register (activation prerequisites; nothing closed)
| Id | Risk | Gate |
|---|---|---|
| R-45 | `retry_release` row is written before the transaction that resets the release (crash window → one wasted attempt, never a duplicate release) | G-MERGE-RELEASE-AUTHORITY follow-up |
| R-46 | recovery conflict path (end row / state / owner block) not one transaction; per-release step exception backs off without escalation; reconcile/sweep/forward-fix loops not individually contained | G-CONTROLLER-EXCLUSION follow-up |
| R-47 | `RELEASE_EVIDENCE_PENDING` (successful run, no artifact) has no timeout | follow-up |
| R-48 | M4 sweep has no dedicated test | follow-up |
| R-49 | a production dispatch rejected outright stays uncertain (no rejection state for these actions) and holds production until the owner resolves it | P10 (server-side dedupe/rejection signal) |
| R-50 | document re-issue after a crash between accept and record mismatches the evidence link until the evidence expires (fails safe, ≤ 1 h stall) | follow-up |
| R-51 | P8 binds an admission by `subject_sha` (not request id / digest); two unconsumed admissions for one sha are interchangeable | P8 revision before integration |
| R-52 | the issuer extension capability can emit any policy evidence type / sign any observation subject (no per-op allowlist) | G-ISSUER-ACCOUNTS / P8 follow-up |
| R-53 | ledger gaps: no trigger ties `merged` lifecycle events or `release_tasks` rows to the task's own receipt | follow-up |
| R-54 | planner orders receipts by recording time, not merge order; an out-of-order receipt ends in an owner block (`RELEASE_TASK_NOT_IN_RANGE`) | follow-up |
| R-55 | forward-fix chains have no depth limit across releases; derived-task authority is a constructor flag, not policy | G-DERIVED-TASK-AUTHORITY |
| R-56 | injectable verifier / evaluator / simulated exclusion are accepted by configuration; the activation launcher must refuse them | G-CONTROLLER-EXCLUSION / D3.9 |
| R-57 | R-40 (P8) applies the default-required security review to EVERY candidate-bound safeguarded action, not only merge/release | recorded in P8; owner acceptance |
| carried | credential containment; R-23/R-24, R-26, R-29, R-31 (publish/mark-ready), R-32, R-33, R-35, R-38…R-44; provider authorization; credential isolation; authenticated owner actions; live remote + production reader; independent issuer facts; ledger freshness witness; OS containment; live recovery; parallel reasoning; publisher/merger/releaser/recovery credentials; P10 | existing gates (41: 30 open, 11 prepared, 0 closed) |
