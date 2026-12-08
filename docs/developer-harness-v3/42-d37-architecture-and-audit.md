# Developer Harness V3 — 42 D3.7 architecture, audit and workspace isolation

**Status: implemented OFFLINE, SIMULATED and INACTIVE (2026-11-27).** Credential containment was NO-GO for the whole session: no credential, GitHub write, workflow dispatch, push, PR, merge, deployment or provider session was used. D3.6 remains conditionally accepted (its closure needs credential containment, R-43 review and the owner gate-accounting change).

## 1. Baseline and workspace isolation (evidence)
* Baseline: `main` = `62298d1677de48c034f66bc39b71c97bddd65921` (confirmed equal to `origin/main` and to the remote `refs/heads/main` by a credential-free `ls-remote`).
* Workspace: `C:\Users\Henil\projects\PatelRep-d37` — a NEW directory (not a worktree, no remote, no credential helper), created by `git archive` of an ALLOWLIST of baseline paths: `scripts/ docs/ .github/ .claude/ .githooks/ supabase/ apps/api/services/ apps/api/routers/` and root `AGENTS.md CLAUDE.md package*.json .gitignore .npmrc tsconfig.json railway.toml vercel.json`. Excluded: the leaked `notes`, all 563 `.playwright-cli/` files, root screenshots/PDFs/zip, `apps/web apps/mobile`, `.wolf/`, `graphify-out/`, `.planning/`, design hand-offs, every `.env*`. **No git history** (one baseline commit `280da656`; branch `feat/developer-harness-v3-d37-release-recovery`).
* Equality proof: the snapshot's git tree ids of `scripts docs .github .claude .githooks supabase apps/api/services apps/api/routers` equal the baseline commit's tree ids byte for byte.
* Secret scan of the snapshot (JWT, `sk_live_/sk-ant-/sk-proj-/ghp_/github_pat_/xox*/AKIA/PRIVATE KEY/sbp_/rk_live_/whsec_/sk_test_` patterns; values masked, never printed): 21 hits, ALL synthetic redaction fixtures in V2/V3 tests or the public `ref: placeholder` anon key in `ci.yml`; 0 in the added `apps/api` code.
* Test processes: every run used a REBUILT environment (`env -i`): only `PATH` (node, Git, System32), `SYSTEMROOT/WINDIR`, a private `TEMP/TMP` and a FAKE `HOME/USERPROFILE` under `%TEMP%\dh3-d37-*`, `LANG`. The session environment held `GITHUB_PERSONAL_ACCESS_TOKEN`, `STAGING_SUPABASE_ANON_KEY`, `TEST_PASSWORD`, `CLAUDE_CODE_MESSAGING_TOKEN`, askpass variables — none reached a test process (verified by printing the child's variable NAMES). The V3 runners rebuild an even smaller environment per file (`minimalEnv`).
* **Not an OS boundary:** test processes run as the same Windows user, so a hostile test COULD open the contaminated checkout by absolute path; isolation here is "no credential in the workspace or the environment", not OS enforcement (G-WORKER-ACCOUNT / G-CRED-ISOLATION stay open). The session was launched in the main checkout whose branch lacks the V2 policy hook (doc 14-v2, memory `session-hooks-come-from-launch-checkout`): V2 L2 enforcement was therefore ABSENT and was complied with voluntarily — no protected or never-authorizable path (V3 `authority/**`, `docs/developer-harness-v3/*.json`, `lifecycle/lifecycle.mjs`, `.github/**`, `.claude/**`, V2 policy, trusted pins) was modified.

## 2. Audit of the existing release architecture (reused, never duplicated)
| Existing component | Facts that bind D3.7 | D3.7 use |
|---|---|---|
| `production-release.yml` | `workflow_dispatch` {`release_sha`, `version_bump`, `automation_source_run_id`, `reentry_source_run_id`}; concurrency `production-deploy` (no cancel); eligibility = on main, merged PR, `tree(release)==tree(PR head)`, CI Gate on the sha, Staging Gate on the PR head; DB preflight/migrate, API → verified `/health` `/ready` → web → strict smoke → recorder tag+Release; evidence `production-release-evidence.v1` (`disposition`, `mutations`) | the ONLY release path; V3 release = a dispatch of it (P10 mode); the reader verifies its evidence + runtime identity |
| `production-release-request-policy.mjs` | automated dispatch accepted ONLY from the Release Engineer bot for Deploy-Health recovery | a V3 request is REFUSED today (simulated faithfully) → P10 |
| `production` environment | no required reviewer (`ENVIRONMENTS.md`); `release-recording` main-only | unchanged; any change to human approval is a separate ceremony |
| `production-release-stabilization.yml` | 3 probes / 60 s; 2 consecutive failures = `post_release_regression`; incident artifacts | the stabilization verdict the production verifier requires |
| `production-auto-rollback-request.yml` + `production-rollback.yml` | automatic rollback only when enabled, rollback-class, `mutations.database == no_change`; rollback target = a completed Release on main; compatibility CLEAN; never a reverse migration; circuit breaker + incident re-entry | V3 OBSERVES the existing automatic rollback first; a V3 rollback only through `production-rollback.yml` (P10 mode) after a reader admission |
| Release Engineer auto-merge policy | merges the exact sha; merge commit parents `[base_main, candidate]` | the trusted merge FORM: `merge` (strict up-to-date) |
| `production-runtime-identity.mjs`, `public-smoke.mjs`, Deploy Health, Release Audit, Recovery Readiness, Watchdog | API `/health` `/ready`, web meta sha/version; 15-min health cron | the runtime identity + spaced health reads of production verification |

## 3. Capability map (D3.7 requirement → existing component → D3.7 addition)
| Requirement | Reused | Added (ordinary, Workstream A) |
|---|---|---|
| merge eligibility | `DeliveryController.currentEligibility`, signed package, `deliveryEligibility` | `MergeController` (release/merge-controller.mjs): live eligibility at creation AND dispatch, held-evidence rule |
| durable effect | `authorizeIntent`/`reauthorize`/`recordOutcome`/`reconcileIntent`, watchdog | `ReleaseEffects` (same protocol, role adapter + credential); `RELEASE_ACTION_IDENTITY` (separate frozen map) |
| authenticated reads | `DeliveryIssuer`, observations, absence rule | reader extension (`issuer/release-reader.mjs`): merge receipt, release decision, admissions, receipts, production verification; `NO_TIME_ABSENCE_ACTIONS` |
| ledger | V1–V4 | V5: `merge_receipts`, `releases`, `release_tasks`, `release_reservations`, `release_decisions`, `production_recoveries`, `no_false_completion` |
| dependencies | `openDependencies` (`requires:'merged'`) | base alignment of code dependents on the verified merge |
| recovery | suspension, retry budgets, Release Engineer (pre-merge) | `recovery-policy.mjs` + `release-recovery.mjs` |
| authority | evaluator, P7 delivery_target | proposal P8 (doc 46) |

## 4. Strategy Fit Record
* **Outcome served:** the owner submits one request and the harness delivers it to verified-healthy production, so effort goes to what PatelRep becomes (Master Strategy 04/13/14: autonomous delivery under deterministic, evidence-based authority; security and tenant isolation non-negotiable).
* **Fit:** deterministic controllers, no new deployment path, no weakened gate, every external fact signed by a separate reader, every milestone evidence-bound; human release approval unchanged; nothing active.
* **Not in scope / deferred:** D3.8 (dashboard, Telegram), activation (D3.9), live readers/credentials, protected workflow changes (P10 design only).
* **Risk accepted for now:** simulation-only verification; residuals in doc 47 §6.
