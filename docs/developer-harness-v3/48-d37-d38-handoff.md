# Developer Harness V3 — 48 D3.8 handoff (dashboard and Telegram consume these; D3.8 is NOT built)

All events leave through the durable `outbox` (at-least-once, `dedupe_key` unique; D3.8 connects it). Payloads carry `simulated: true` until activation and never a credential-shaped string (redacted by `safeCode` / `scanContent`).

| Information | Outbox `kind` / `milestone` | Key fields | Source of truth |
|---|---|---|---|
| task status / current phase | (lifecycle) | `tasks.state`, `lifecycle.resume_to`, `blocker_reason` | ledger |
| merge eligibility | `delivery_status` / `merge_eligible`, `merge_eligibility_withdrawn`, `merge_eligibility_restored` | `pr_number`, `package_digest`, `candidate_sha` | D3.6 package + `currentEligibility` |
| merge completion | `delivery_status` / `merged` | `merge_commit_sha`, `method`, `independent_actor`, `receipt_digest` | `merge_receipts` |
| release progress | `delivery_status` / `release_decision`, `release_planned`, `release_requested`, `released` | `decision`, `release_id`, `target_sha`, `request_id`, `tasks[]`, `version`, `receipt_digest` | `releases`, `release_tasks` |
| production health | `delivery_status` / `production_verified_healthy`; `production_incident` | `release_id`, `code`, `tasks[]` | `releases.state`, reader documents |
| recovery attempts | `delivery_status` / `recovery_decision`, `rollback_requested`, `recovered`, `forward_fix_created` | `failure_class`, `strategy`, `code`, `reasoning_used:false`, `restored_version`, `corrective_task` | `production_recoveries` |
| technical suspension | `technical_suspension` | `disposition`, `automatic_resume_at`, `diagnostics`, `how_to_resume` | `suspensions` |
| genuine owner blocker | `genuine_blocker` | `OWNER_DECISION_REQUIRED:<code>` | engine `blockerPackage` |
| unresolved effect | `delivery_status` / `effect_unresolved` | `intent_id`, `action`, `retry: NEVER until proven` | `meta unresolved_effect:*` |
| terminal completion | `completion` | `outcome` (`released_and_verified_healthy` / `merged_no_release_required`), `release_id`, `version`, `verification_digest` | DB trigger `no_false_completion` |
| resource / reasoning budgets | (query) | `executions` count, `retry_budgets`, `suspension_gen`, host samples | ledger |

D3.8 must: render from the ledger and outbox only (never from a model's summary), authenticate owner actions as `owner_decision` evidence (G-OWNER-ACTION-EVIDENCE), and never offer a "merge / release now" button that bypasses the controllers.
