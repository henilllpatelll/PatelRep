# Developer Harness V3 — 62 D3.9 residual disposition register and trust-boundary changes

**SIMULATED and INACTIVE.** "Corrected" below means: ordinary code changed, the original defect reproduced or asserted by a focused test, and a permanent mutation shown DETECTED on the working candidate. It does **not** mean independently reviewed, accepted or closed. No activation gate was closed or edited.

## 1. D3.7 findings (doc 47 §6 / §8)
| Id | D3.9 disposition | Where | Proof |
|---|---|---|---|
| R-45 | **Corrected.** The `retry_release` recovery row (the reservation `currentRequestId()` turns into the new request id) is now created INSIDE the transaction that resets the release; a crash between them leaves neither. | `release/release-recovery.mjs` | `d39-release-residuals` R-45 (crash injected inside the transaction, restart, exactly one retry dispatched with the reserved id); M83 |
| R-46 | **Corrected.** Every terminal recovery / refusal path (end row + release state + owner block / suspension, incident notice) is one transaction; each per-item loop of the release tick (reconcile, step, M4 sweep, forward-fix monitor, ownership check) is contained by `contain()`: recorded, backed off, and after `maxStepFailures` (5) an observable technical suspension. Containment never changes a release state, so production ownership is never released by it. | `release/release-controller.mjs`, `release-recovery.mjs` | R-46 tests (throwing step bounded, release stays `requested`, reservation `held`; conflict path rolls back atomically); M86, M87 |
| R-47 | **Corrected.** A successful run without its evidence artifact keeps the release `requested` (production OWNED), keeps polling, and after `releaseEvidenceMaxMs` (6 h) escalates once, atomically (record + status + owner block `RELEASE_EVIDENCE_MISSING`). Never concluded by time; proceeds when the artifact appears. | `release-controller.mjs` (`evidencePending`) | R-47 test (simulated `no_artifact` fault + late upload); M84, M85 |
| R-48 | **Corrected (coverage).** Dedicated test of the review-M4 completion sweep. | tests | R-48 test; M88 |
| R-49 / F-4 | **Open, activation-blocking.** Design of the authenticated owner-resolution path and its P10 dependency: doc 63 §6. | — | — |
| R-50 | **Partial** (release decision fixed in D3.7). Admission / receipt / recovery / verification documents still re-issue after a crash; fails safe (≤ evidence TTL stall). Next ordinary-code item. | — | — |
| R-51 / F-7 | **Prepared: P8v2** (doc 64 §1). The reader side (admission evidence names `request_id` + `admission_digest` only under a contract declaring `admission_binding`) is ordinary code. | proposal + `issuer/release-reader.mjs` | `d39-p8v2-admission-binding` (gap reproduced under P8, refused under P8v2); M98 |
| R-52 / F-8 | **Corrected (allowlist).** The issuer owns `EXTENSION_GRANTS`: each extension op may emit only its evidence type, sign only its document domain, observe only if granted; an op without a grant never runs. **Owner:** the concentration of every release document in the one reader key, and running the reader as its own account (G-ISSUER-ACCOUNTS). | `issuer/delivery-issuer.mjs` | R-52 test (hostile extension); M97 |
| R-53 | Open (next): a trigger tying `merged` events and `release_tasks` rows to the task's own receipt. R-58's fix removed its blocking consequence (rows are no longer the trust basis for admission). | — | — |
| R-54 | Open (next): the planner should order receipts by the reader's first-parent order, not recording time. Still bounded to the observable `RELEASE_TASK_NOT_IN_RANGE` owner block. | — | — |
| R-55 | **Corrected (depth).** Automatic forward fixes stop at derivation depth `maxDerivedTaskDepth` = 1 across releases (a fix never spawns another fix automatically → owner block `FORWARD_FIX_DEPTH_EXCEEDED`); a broken / cyclic chain fails closed; the corrective task always carries the ROOT original's scope and acceptance. **Owner:** derived-task authority as contract policy (G-DERIVED-TASK-AUTHORITY, doc 64 §5). | `release-recovery.mjs` (`derivationRoot`) | R-55 test; M96 |
| R-56 / F-6 | **Corrected.** Controllers accept only exclusions minted by `orchestrator/exclusion/trusted-exclusion.mjs` (module-private registry: literals, copies, proxies refused); the caller can no longer declare `os_lock`. `acquireOsExclusion()` fails closed (no reviewed OS mechanism yet). `orchestrator/live/live-launcher.mjs` refuses open gates, every injection point (even present-but-undefined keys), fixture paths, simulated mode / adapters, the missing OS lock — and never assembles a live controller. | new modules + both controllers | R-56 tests; M93, M95 |
| R-57 | Owner decision (doc 64 §6). Unchanged semantics. | — | — |
| R-58 / historical F-1 | **Corrected.** The reader authenticates every range commit itself: (A) its OWN issuer store holds the merge receipt it issued for that exact task/candidate/merge (envelope signature re-verified under the active policy key), (B) fresh re-derivation from its own read (merged publisher PR from that candidate into main; merge lineage of the remote commit against its first parent and the TRUSTED candidate tree; on main), (C) the decision re-derived from the trusted change set — a disagreeing row fails closed. Rows are an index only. Residual: the issuer store shares the controller account until G-ISSUER-ACCOUNTS; a live reader (G-REMOTE-READER) is required. | `issuer/release-reader.mjs`, `delivery-issuer.mjs` (`#ownIssued`) | 4 adversarial tests (forged rows relabelling a gated human merge; forged store entry; non-re-derivable PR; forged decision by a trigger-dropping privileged writer); M89–M92 |
| R-59 / R-60 | Preserved (D3.7 remediation unchanged; its suites green). Residual variants as recorded in doc 47 §7. | — | D3.7 suites |
| R-61 / F-5 | **Corrected.** The merge controller requires the same trusted exclusion before any work and again at the dispatch boundary. | `release/merge-controller.mjs` | R-61 test (no merge reaches GitHub without it); M94 |
| R-62 / F-10 | Prepared in the P10 design (workflow blob binding, doc 64 §3). | — | — |
| R-63 / F-12 | Owner decision (doc 64 §6). | — | — |

## 2. D3.8 residuals (doc 52 §4) and closeout items
| Id | D3.9 disposition |
|---|---|
| R-D38-1 | Unchanged; closes only with P11 + real owner key + G-OWNER-ACTION-EVIDENCE + G-TELEGRAM-LIVE. P11 re-verified on top of P8v2 → P9 (doc 64 §2). |
| R-D38-2, R-D38-11 | Unchanged boundary (a hostile controller owns its ledger). D3.9 removed one consequence of it for releases: R-58 no longer trusts ledger rows for range authority. |
| R-D38-3, -4, -12, -16 | Unchanged (Telegram is a third-party carrier; at-least-once with labelled ambiguity; an unreachable owner keeps obligations in the ledger / dashboard). Procedures in doc 63 §8. |
| R-D38-5, -9 | Unchanged; live dashboard stays disabled pending real-browser origin isolation and G-NEIGHBOR-TEST (doc 63 §8). |
| R-D38-6, -7 | Unchanged (freshness depends on the observer; projection wiring not exercised live). |
| R-D38-8, -14 | Partially addressed: exclusion objects are now trusted-minted (R-56); real OS exclusion, process-tree termination and generation fencing remain (doc 63 §2–§3). |
| R-D38-10, -13 | Unchanged; revocation source custody design in doc 63 §4. |
| R-D38-15 | Unchanged (fixture opt-out is a code boundary); the live launcher adds a second code boundary refusing fixture paths and `historicalFixture`. |
| **F-1** (doc 59 §6) | **Open, activation-blocking.** Not "corrected" by another controller-writable marker. Trust-boundary design (restore seal verified against an issuer-signed, controller-unwritable seal record) in doc 63 §5; implementation requires the issuer-account separation and is the next design-review item. |
| **H3** (doc 60 §3) | **Corrected.** An open incident read from a legacy record (no `alerted_classes`) — in place or from a pre-upgrade restore — moves once into the `u1` alert-key namespace, which no legacy key can equal; the enqueue + bookkeeping transaction is unchanged; current-format keys are byte-identical. `d39-h3-legacy-incident` (5 tests); M81. |

## 3. Trust boundaries added or narrowed in D3.9
| Boundary | Before | After | Still missing |
|---|---|---|---|
| Release range ↔ ledger rows | rows were the trust basis | reader's own store + own read + trusted facts; rows index only | separate issuer account; live reader |
| Extension op ↔ signing key | any policy type / any extension domain | per-op grant owned by the issuer | separate reader process/account |
| Controller ↔ exclusion | caller-declared `{kind, verify}` | module-minted only; live lock fails closed | kernel-lifetime OS lock, proof of predecessor exit |
| Merge path ↔ exclusion | none | same trusted exclusion at tick and dispatch | as above |
| Fixture ↔ live startup | labelling checks | `composeLive()` refuses fixtures, injection, simulated adapters, open gates; never assembles | live adapters (G-LIVE-ADAPTER) |
| Admission ↔ request (P8v2) | target sha only + controller-vs-controller equality | presented signed admission must name the request id + document digest + link | owner integration of P8v2 |
| Evidence integrity of mutation runs | timeout counted as DETECTED | `classifyOutcome()`: DETECTED / SURVIVED / INTERRUPTED / BASELINE_RED / BASELINE_INTERRUPTED | — |
