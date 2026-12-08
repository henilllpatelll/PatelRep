# Developer Harness V3 — 52 D3.8 security analysis, residuals, protected proposals, gate tracking

## 1. Recorded evidence about D3.7 (NOT formal acceptance)
PR #286 head `137f08031a768fc9e269da1d867a86dcba14ca7d` was merged as `77ed536370a6c7e5cd080bfb80b1ab094acc6fc1` on 2026-12-08T10:21:37Z; its protected Linux CI checks, read live from GitHub in this session (`gh pr view 286`), all concluded SUCCESS, including `Release Workflow Contract` (the job that runs the V3 suites), `CI Gate` and `Staging Gate`. This is evidence for the D3.7 candidate. **Formal D3.7 acceptance is NOT declared here**: its outstanding regression, credential-containment, independent-review and R-45…R-63 / L-1, L-2, N-1…N-4, T-1, S-1 dispositions remain as recorded in docs 46-47 and are untouched.

## 2. Trust boundaries added or relied on
| Boundary | Mechanism | Test |
|---|---|---|
| Worker ↔ operations interface | dashboard binds loopback only (non-loopback bind refused before a socket exists); no `hostfwd` of its port is admitted by the exact VM argv allow-list; neither `runtime/` nor `orchestrator/` references the dashboard; the dashboard imports no worker-side code | `d38-dashboard` #1 |
| Controller ↔ owner key | the owner signer holds the key and shares only the pure `owner/document.mjs`; controller code cannot import key custody or a signing primitive (static); controller gets only key IDS | `d38-owner-decision` last |
| Chat ↔ authority | numeric id + private chat; chat is a carrier; callbacks navigate only; static command table; no execution; no task creation | `d38-telegram` |
| Viewer ↔ effects | projection read-only (SQLite refuses writes on the handle), no probes, no adapters, no outbox consumption | `d38-projection`, `d38-notify` |
| Browser ↔ dashboard | Host / Origin / Fetch-Metadata, token + session + CSRF, bounded requests, CSP `script-src 'none'`, escaped rendering | `d38-dashboard` |

## 3. Defects found by the new tests and fixed during D3.8
(1) the delivery worker kept sending the rest of a batch after a 429 / 401; (2) the notification label ignored the classifier; (3) an unrelated job error message could reach `maintenance_jobs.last_code` (a credential could ride in an exception text); (4) the dashboard `requestTimeout` was never enforced because Node checks it every 30 s by default. Each is covered by a test, and `ops/sim/mutation-check.mjs` re-introduces the defects of the controls above one at a time to show the corresponding test fails (evidence: private `mutation-check-SIMULATED.json`).

## 4. New residuals (none closes a gate)
* **R-D38-1 owner identity is controller configuration, not contract.** `owner_decision` is still issued by `task_ingress`; the controller pins owner KEY IDS. A compromised controller could register a different key id it controls. Mitigation: P11 (below); until then the owner key must live on a separate device and the policy entry for it must be created in the root-of-trust ceremony.
* **R-D38-2 a compromised controller can flip the enforcement flag at install time or bypass `OwnerDecisions` entirely** (it owns the ledger). The DB trigger protects against other processes / code paths, not against Z2 itself (G-ISSUER-ACCOUNTS / controller exclusion remain the control).
* **R-D38-3 Telegram is a third party and sees what we send.** Remote sensitivity strips requirement text, scope and diagnostics, but task ids, states and milestone codes leave the machine. Plain text only; no secrets by construction (whitelist + redaction + last-line guard) but not provably leak-free.
* **R-D38-4 ambiguous delivery is real**: a duplicate (with notice) or a possibly-delivered message can occur; the dashboard shows both.
* **R-D38-5 dashboard login token is shown once on the controller console**; local software running as the owner can read process memory or the console. Loopback is not a user boundary (G-WORKER-ACCOUNT).
* **R-D38-6 freshness of governor facts depends on the observer running**; if maintenance stops, facts go STALE (shown), never silently current.
* **R-D38-7 `Ledger.openReadOnly` was used for the projection handle in tests; production wiring of one controller process holding both handles is not exercised live** (no live adapters, G-LIVE-ADAPTER).
* **R-D38-8 the controller-start order is tested only against the simulated exclusion lock** (G-CONTROLLER-EXCLUSION OS enforcement still open).

## 5. Protected proposal (separately identified; NOT applied)
**P11** `docs/developer-harness-v3/proposals/P11-d38-owner-identity.patch` (sha256 `1f91a9678315295457b29539cb33f26259f86ac04fef719eccd48ab01ede22d2`, LF-only; `touches`: authority contract JSON, `authority/contract.mjs`, `orchestrator/issuer/key-custody.mjs`): adds identity `owner`, makes it the sole issuer of `owner_decision`, allows generating its key. Activation prerequisite: gate `G-OWNER-SIGNER-IDENTITY`. After integration D3.8's test policy must register the owner key under `owner` instead of `task_ingress` (a one-line change in `sim/delivery-harness` extra-key identity and `signer.mjs` `issuer_identity`). Tested only on a disposable copy (`d38-proposal`).

## 6. Gate tracking
Total 43 (41 + `G-OWNER-SIGNER-IDENTITY`, `G-TELEGRAM-LIVE`, both open); closed 0. `G-OWNER-ACTION-EVIDENCE` stays OPEN with a `d38` note (simulated mechanism complete; real key, protected identity and live channel missing). `G-LEDGER-FRESHNESS-WITNESS` unchanged (maintenance reports a rollback against a witness, never restores). Every other gate and R-45…R-63 / F-1/R-58 / F-4/R-49 / controller exclusion / issuer independence / live readers / credential prerequisites are unchanged.

## 7. Preserved outstanding work (not touched)
H1/H2 collector engineering and Phase 0.2 closure; D3.6 formal closure and protected `dh3` re-pin; P8 / P9 (R-51) and P10 integration; formal D3.7 acceptance; Linux CI of THIS candidate (needs a push, an owner decision).
