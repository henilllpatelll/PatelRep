# Developer Harness V3 — 45 D3.7 recovery, release ownership, concurrency and efficiency

## 1. Deterministic classification (before any reasoning) — `release/recovery-policy.mjs`
Classes: temporary_infrastructure, rate_limited, provider_outage, credentials_invalid, ci_failure, staging_failure, merge_conflict, release_workflow_refused, deployment_failure, database_incompatibility, runtime_version_mismatch, smoke_failure, post_release_regression, security_incident, unknown_remote_state — from refusal codes and the reader-signed `observe_production` (release evidence `disposition`/`mutations`/`refusal`, stabilization, incident, rollback, runtime).

## 2. Strategy (lowest-cost SAFE first) — `release/release-recovery.mjs`
| Strategy | When | Bound |
|---|---|---|
| reobserve / wait_provider | rate limit, unknown state, provider outage, CI/staging not green | 6 (3) then suspension |
| retry_release | failed BEFORE any production access (`api: not_started`) | `maxReleaseRequestsPerTarget-1`; a NEW request id (never a retry of an uncertain dispatch) |
| observe_existing_rollback | the existing auto-rollback already acts (`incident.rollback_run_id`) | the rollback's own run; receipt-verified |
| dispatch_rollback | rollback-class, `mutations.database == no_change`, no rollback yet, production idle; reader `recovery_admission` (known-good = previous completed Release on main, circuit: one rollback per target per day) | once per release |
| forward_fix | rollback unsafe or already used, or after a successful rollback (the change is not delivered) — ONLY with derived-task authority (off by default) | 1 per incident; a normal corrective task (full pipeline); monitored to completion |
| owner_blocker | security incident, invalid credentials, unsafe rollback without forward-fix authority, failed rollback, mobile distribution, unverified range | immediate, genuine (`OWNER_DECISION_REQUIRED:*`) |
| suspend | budgets exhausted, workflow refused (no P10) | technical suspension (terminal where retrying cannot help) |
Hard ceiling: `maxRecoveryAttemptsPerRelease + 2` attempts across all strategies. Never: reverse a schema change, repair migration history, invent a migration, roll back while another production run is active, or roll back twice to the same target in a day. After a rollback the tasks stay in `production_incident` (their change is not in production) until a release that contains them is verified healthy.

## 3. Release ownership and concurrency (D3.7-G)
* One production owner (`release_reservations`, DB-unique `held|unresolved`), acquired with the plan, released only when the release is terminal, no production intent is unresolved AND production is OBSERVED idle — never by a timeout, heartbeat or inferred process death. A retained production effect turns it `unresolved`.
* Multiple tasks develop concurrently as before (D3.5 scheduler unchanged); releases never overlap; a competing (foreign) production run makes V3 wait; unrelated workflows are never cancelled.
* **R-32:** `ReleaseController.start()` and every dispatch require a verified exclusion; a SIMULATED exclusion is refused outside simulation. Simulated exclusivity is NOT OS-enforced (G-CONTROLLER-EXCLUSION); R-44 (open-time busy retry) stays a live multi-process prerequisite.

## 4. Token and resource efficiency (D3.7-H)
Controllers are deterministic; polling is persisted (`delivery_polls`, exponential backoff, no model); classification and strategy are pure functions; the reader returns compact, bounded documents (no logs); identical failures reuse fingerprints and persisted budgets; the only reasoning in recovery is the corrective task's normal implementation/review sessions (recorded `reasoning_used: false` for every recovery decision). One reasoning session at a time by default; 3 GB admission floor and 1 GB test heap unchanged; no paid fallback; nothing terminates any process.
