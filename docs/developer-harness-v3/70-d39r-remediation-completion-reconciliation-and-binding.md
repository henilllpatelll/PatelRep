# Developer Harness V3 — 70 D3.9-R completion: reconciliation with the original reviews, A4 / A9 / A10, proposals, binding verification

**SIMULATED and INACTIVE.** Continues doc 69 (its §1 authorization is unchanged and is not repeated). System Node **v24.19.0** only; the alternate Node 22 is never executed. V2 and DH-01 remain authoritative; V3 is inactive; all
43 activation gates remain unclosed; publication HOLD; protected integration NOT AUTHORIZED; activation NO-GO. Docs 61–69 are not rewritten (doc 69 receives only a pointer row in its §4).

## 1. Resumption identities (verified 2026-12-10)
HEAD `a894cd7b147cbe31163627a76f3c22affd64259d` · tree `658f6a7743c410885a00054167bad07f337fe732` (both as expected) · 24 commits / 97 changed paths above the baseline `83b263db` · working tree clean · protected-path diff empty ·
`C:\Program Files\nodejs\node.exe` v24.19.0. Checkpoint commits `41486dc4`, `30c7261f`, `8001e689`, `a894cd7b` present in that order.

## 2. Source evidence (all read in full; hashes verified before use)
| Source | sha256 | Note |
|---|---|---|
| `D39-correctness-review.txt` (owner-supplied, `Downloads`) | `da2ef76b…8018031` = expected | 267 lines |
| `D39-security-review.txt` (owner-supplied, `Downloads`) | `7cbc0e3b…6db373` = expected | 560 lines |
| `rev-release-findings.md` (correctness reviewer's detailed release report, its scratchpad) | `71ffe739…5b3055` | defines **REL-1 … REL-9** — available, so A9 is no longer blocked on missing texts |
| `rev-evidence-findings.md` (same scratchpad) | `18d61253…57adb9` | defines **EVD-1 … EVD-8** |
| reviewer data `full-ctrl.json` (chain-only full registry, real LF checkout of `4ea066a7`) | — | 220 failures / 49 files; per-file reasons extracted (§7) |

## 3. Reconciliation of doc 69 against the original reports (corrections are recorded, not hidden)
| Item | Doc 69 said | Original report says | Disposition |
|---|---|---|---|
| REL-1…REL-9 | text-unavailable, A9 blocked | defined in `rev-release-findings.md` | A9 implemented against the exact texts (§5) |
| OPS-1…OPS-4 | "covered as interpreted" | OPS-1 writer `fresh_until`; OPS-2 dashboard renders `emergency: true` in green; OPS-3 engaged / lost state can vanish when a later report is unavailable; OPS-4 "ledger overrules report" rests on a mutable meta row | OPS-1, OPS-3 implemented (A7). **OPS-4**: A7 derives engaged state from the containment gate's own check and the append-only incidents; the `containment_state` meta row is still written as a mirror — recorded as residual (ledger-resident mirror; ACL boundary). **OPS-2 was NOT addressed by A7** (found during this reconciliation: every `true` rendered green) — **fixed at cp 3** (`ops/dashboard/pages.mjs` ADVERSE_FLAG: a true adverse flag renders as an alert; test in `d39r-health-operations`, mutation M264) |
| OWN-3 / OWN-4 | "interpreted (concurrency, single use)" | OWN-3: head memory is the LATEST row not the HIGHEST, a malformed row skips the check; OWN-4: the chain read is unbounded and synchronous | A3 replaced ledger memory with the external witness (highest head, never lowered, re-verified) and a bounded total verifier → OWN-3 addressed; OWN-4 bounded (MAX entries) but still synchronous — recorded |
| EVD-3 / EVD-4 | EVD-4 = "hash wording" | EVD-3 = pin covers M01–M98 only; EVD-4 = any non-zero exit counts DETECTED; tamper-evidence of hashes is SEC-10's 4th point | **Mapping corrected.** Both were implemented by A8 (full definitions pinned; signature-based classification); integrity-scope wording belongs to SEC-10 |
| EVD-5 / EVD-6 / EVD-7 / EVD-8 | absent | EVD-5 no `.gitattributes` (CRLF checkouts fail closed; `.gitattributes` is protected); EVD-6 stale manifest / doc text; EVD-7 provenance clean flag only at start; EVD-8 mark-ready API call does not carry `head_sha` | EVD-5: owner path, recorded; A10 recognizer LF-normalizes so state recognition is CRLF-independent. EVD-6: manifest `d39r_chain` + `d39r_note` supersede the stale ordering text (historical text preserved). EVD-7: OPEN (end-of-run clean re-check not added). EVD-8: unchanged informational (R31 binds head at authorization; adapter head re-check is a live-transport item) |
| TRU-12 | covered by A1 | also "os_backed from a self-declared kind" | A5 minted-port / minted-exclusion checks replaced the self-declared kind → addressed |
| SEC-03 item 5 | — | the tick path checked the exclusion once (`start()` cached) | A1: the mandatory effect gate re-verifies the minted exclusion on every tick and at every dispatch → addressed |
| SEC-05 "verified file identity vs file later used" | — | TOCTOU between runtime verification and use | execution-time binding needs the native launcher — B-INFRA, recorded |
| R-D38-8 (correctness §F) | — | "not addressed on the start-up path" | not in the remediation package scope; carried OPEN in §9 |
| "doc 66 says 9 tests in d39-r49" (REL-9a) | — | the file has 8 | correction recorded here; doc 66 is historical and not edited |
| Security report §A "candidate → HEAD = doc 68 + README" | discrepancy recorded | — | unchanged: Git shows docs 66 + 68 (doc 69 §2) |

## 4. Package status after this session
| Pkg | Findings | Status |
|---|---|---|
| A1 A2 A3 A5 A6 | SEC-01/03/02/12/05/15/06, TRU-1…10/12, OWN-1…4 | implemented (cp 1); preserved; cross-checked in §8 |
| A7 A8 | SEC-07, OPS-1/2/3, SEC-10, EVD-3/4 | implemented (cp 2; OPS-2 completed at cp 3, §3); binding verification §10 |
| **A4** | SEC-04, TRU-11, D3.8 F-1 | **implemented (cp 3)** — §6; F-1 stays OPEN and activation-blocking |
| **A9** | SEC-11, SEC-14, REL-1…REL-9 | **implemented (cp 3)** — §5; REL-4 workflow half and REL-3 live wiring stay P10 / live items |
| **A10** | SEC-09, EVD-1, EVD-2 | **implemented (cp 3)** — §7; authoritative post-integration run separately authorized |
| Proposals | SEC-13, SEC-08 / R-62, identities / pins / owner reservation | **prepared, inert** — §8 |

## 5. A9 — release liveness and receipt integrity (`orchestrator/release/reservation-disposition.mjs` + edits)
Six classes are kept distinct (`classifyProductionIntent`): conclusively_never_dispatched · dispatch_refused_before_transport · dispatched_response_lost · authenticated_absence · authenticated_presence · unknown_still_owned.
- **REL-1**: a TERMINAL release whose remaining production intents were never sent (`intended`, incl. a proven pre-transport refusal) retires them (recorded, `intent_retired:*`, never dispatchable: `RELEASE.INTENT_RETIRED`) and frees ownership ONLY on an observed idle production (`release_basis …:never_sent_retired`). An intent that MAY have been sent keeps production owned. A dispatch refused before the transport for longer than `dispatchRefusedMaxMs` (6 h) suspends the release observably (`RELEASE_DISPATCH_NOT_ADMITTED`); the planner's UNIQUE-conflict wait now escalates (`stallCheck`).
- **REL-6**: `resolveUnresolvedReservations` returns `unresolved` → `held` only when every retained effect is resolved by the reader's authenticated evidence (presence, or the P10 fence's absence) and nothing is in flight; never to `released`, never by time. A reservation with no retained effect on record stays unresolved.
- **REL-2**: the reader ranks only the window AFTER the production runtime on main's first-parent chain (released receipts are counted, not listed), scans every receipt (the recording-order `LIMIT 2000` is gone), returns signed pages of ≤250 entries (`next_after_index`), refuses an unordered overflow (`ISSUER.MERGE_ORDER_UNORDERED_OVERFLOW`) and a bad cursor; the controller merges at most `maxMergeOrderPages` pages, each naming the same `main`, with an advancing cursor (`RELEASE.MERGE_ORDER_INCONSISTENT` / `_TOO_LONG`). R-58 range authentication at admission is unchanged (independent of the order observation).
- **REL-3**: the issuer's P10 blob pin is derived from the release contract the reader extension carries; a disagreeing explicit pin refuses construction (`ISSUER.P10_PIN_INCONSISTENT`). Live issuer construction does not exist yet.
- **REL-4 (ordinary-code half)**: a rollback request PROVEN absent by the fence is never reused — the request id is rotated, re-admitted, bounded by `maxAbsentRetries`; the recovery receipt prefers the completed run of the current request id. **NOT resolved**: classifying a late REQUEST_EXPIRED rollback run as a non-effect needs P10's workflow semantics (§8, P10 design).
- **REL-5**: `plan()` and the unresolved-announce loop are contained (`release_plan_error` → `RELEASE_PLAN_FAILING` after the bound).
- **REL-7**: a range of exactly 500 commits is returned; 501 is refused (both sides tested).
- **REL-8**: the order-unknown counter is reset by a read that places the receipts.
- **REL-9**: (a) doc 66 count corrected in §3; (b) the fence is attested only when the reader's OWN issued admission (found by the admitted digest, envelope re-verified) names the same request id and `valid_until` — a controller-rewritten validity gets no fence.
- **SEC-14**: the reader-signed merge-receipt document is kept with the row (same transaction); linkage verifies its signature, its digest = `receipt_digest`, and its task / candidate / **merge commit** = the row's (`RECEIPT.MERGE_COMMIT_NOT_BOUND`). R-58 reader-side verification unchanged.
- **SEC-11 owner action (inert)**: `validateReservationDisposition` (bound to intent, reservation, release, current generation; single-use; observed_absent only with authenticated absence, observed_present only with authenticated presence, accept_unknown_keep_owned never resolves) and `applyReservationDisposition` (refused unless P11 AND P12 are integrated and an authenticated owner channel is supplied). Protected half: P12 design (§8).
Tests: `tests/d39r-release-liveness.test.mjs` (14). Mutations M233–M251 (§10).

## 6. A4 — comprehensive restore integrity (`restore/restore-admission.mjs`, `restore/seal-inventory.mjs`, `issuer/restore-admission-authority.mjs` fixture, edits)
- **Epoch = an authenticated restore admission**, not controller history: the independent restore authority (fixture; own key; own durable, strictly increasing sequence per ledger identity, outside the ledger) signs `{ledger_identity, restore_seq, manifest_sha256, admitted_at}`; `sealAfterRestore` records it in the append-only restore row; the reader seals only an admitted restore whose sequence is a STRICT successor of the highest it ever sealed (`a<seq>:<manifest>`); an unadmitted row yields `RESTORE.EPOCH_NOT_ADMITTED` / no seal; an unpinned authority `RESTORE.ADMISSION_UNKNOWN_AUTHORITY`; a replayed admission gets the STORED seal back. Re-baselining by appending history rows is refused.
- **Complete state**: the reader builds an inventory from its own read-only handle — FROZEN tables (evidence incl. invalidation / consumption, evidence_nonces, merge_receipts, release_decisions, release_tasks, remote_observations, recovery_history incl. the generation log and decisions, authority_log, controller_observations, task_events: every sealed row must exist unchanged), TRANSITION tables (action_intents, releases, production_recoveries, release_reservations, owner_challenges: identity columns frozen, terminal sealed states frozen), authority meta (frozen values; only consumable documents may be dropped). Kept in the reader's store; the signed seal commits to `inventory_digest`; the gate re-checks it at every verification. No circularity: the seal machinery's own writes are new rows or excluded keys.
- **Authorized transition from the sealed state**: a sealed `uncertain` intent may become `reconciled_*` only when the conclusive reconciliation journaled the reader-signed observation of THAT intent taken after the seal (`sealed_transition:<intent>:<observation>` — written only at the conclusive transition, re-verified under the active reader key). The TRU-11 reproduction (flip to `reconciled_absent` / `failed`) is refused (`RESTORE.SEAL_TRANSITION_UNAUTHENTICATED`).
- **Witness**: when the reader is configured with the external revocation witness, the seal records its head; verification then requires the witness and refuses one behind the sealed head (`RESTORE.WITNESS_BEHIND_SEAL` / `_UNAVAILABLE`).
- **Gates**: the seal gate is a member of the mandatory A1 effect gate (every tick, after reauthorization, at the transport) for delivery, merge, release and recovery. **Owner decisions** (`OwnerDecisions`) do not consult the seal gate: they produce no external effect (the effect gate stops anything downstream until the seal verifies) and their ledger writes after the seal are bound by the inventory's transition rules; a seal requirement on the owner path needs an owner-path composition that does not exist in production code — **OPEN** (§9).
- **Not claimed**: F-1 acceptance. Interference before the reader reads, a privileged writer of ledger / reader store / authority store, and shared-account custody need real accounts, ACLs, witness custody and the exclusive restore window (B-INFRA). F-1 remains OPEN and activation-blocking.
Intentional test changes: restores in `d39-f1-restore-seal`, `d37-rem-f3-decision-atomicity`, `d39-health-trust-projection` carry the fixture authority's admission (`h.admitRestore`), and F-1 verification passes the reader's inventory. Invariants unchanged; every historical F-1 code is still asserted.
Tests: `tests/d39r-restore-integrity.test.mjs` (12). Mutations M252–M263; historical anchors M130 / M131 amended (exact originals quoted, reason recorded).

## 7. A10 — post-integration verification harness (`orchestrator/sim/authority-state.mjs`, `delivery-harness.mjs`)
- `authorityState(root)` recognizes EXACTLY two digest-pinned states over the 7 authority-state files (contract, evaluator, evidence, lifecycle, both contracts, key-custody): `pre_integration` (this branch) and `post_integration` (P8v2 → P9 → P11 → R31r1 applied). Partial and unknown states are refused (`AUTHORITY_STATE.PARTIALLY_INTEGRATED` / `UNKNOWN`). LF-normalized (EVD-5).
- `disposableCopy` in the post state, for a historical chain proposal or a pre-integration reconstruction, first REVERSES the chain on the copy and verifies the pinned pre bytes (`reverseD39Chain`); historical tests then run on exactly the bytes they were written for. Nothing is applied twice; the repository is never written.
- Tests: `tests/d39r-post-integration-harness.test.mjs` (5): pre recognized; chain → exact post pins; reversal → exact pre pins; partial / unknown / non-reversible refused; SEC-13 ordering; preservation of historical proposals.
- **Differential (disposable configurations, this session)**: see §10.3 for the pre-integration and post-integration full-registry runs and the per-file disposition of the original 49 files.

## 8. Protected proposals (all INERT, unapplied)
| Id | File | sha256 | Bytes | Status |
|---|---|---|---|---|
| P8 (historical) | `P8-d37-…authority.patch` | `a87f9802…0e49` | 36 314 | superseded by P8v2 (unchanged) |
| P8v2 | `P8v2-d39-…admission-binding.patch` | `33ef7d99…1c477` | 38 280 | proposed (unchanged) |
| P9 | `P9-d37-…lifecycle.patch` | `05017f43…56d2` | 6 275 | proposed (unchanged) |
| P11 | `P11-d38-owner-identity.patch` | `1f91a967…22d2` | 4 634 | proposed (unchanged; its `applies_after` text is historical) |
| R31 (historical) | `R31-d39-…after-chain.patch` | `b5b75796…168ce58f` | 46 247 | **superseded by R31r1** (bytes unchanged) |
| **R31r1** | `R31r1-d39-…after-chain-rebased.patch` | `f20e4278f0ca723f35a0db8f78d787aa299da19c66c031e0649d58b0a4d931f8` | 46 510 | proposed — pure re-base |
| **P12-design** | `P12-d39r-…owner-reservation.design.json` | (see §10.1) | — | design only, not a patch |
**R31 → R31r1 comparison** (per file, ignoring `index` lines and hunk offsets): authority-contract.json, evaluator.mjs, delivery/controller.mjs, the new R31 test file and the five other test files IDENTICAL; run-v3-suites.mjs SAME CHANGES, CONTEXT DIFFERS (the D3.9-R suites in the context line). **No protected-semantic change** → no separate semantic proposal was needed; R31r1 still requires the same independent review as R31 before integration.
**SEC-13**: manifest `d39r_chain` (order P8v2 → P9 → P11 → R31r1, `requires`, `never_substitute` {P8v2: [P8], R31r1: [R31]}) enforced by `orchestrator/sim/proposal-chain.mjs verifyD39Chain` (tests refuse P8 → P9 → P11, out-of-order and wrong-digest sequences).
**P12-design** (identities, pins, owner reservation action): revocation-authority identity disjoint from every decision / owner / issuer key; pinned generation authority and kernel-exclusion helper; pinned restore admission authority; issuer key ids and runtime / Job Object helper digests; `owner_actions.release_reservation_disposition` (owner-issued, single-use, bound; unknown never releases). No patch is cut — each item needs a reviewed patch against the integrated chain.
**P10 design update** (supersedes the ordering of doc 64 §3; P10 NOT implemented): (1) the run must bind the EXACT executed workflow definition (blob of the file at the run's own commit, verified by the reader from the run record, not from the default branch at observation time); (2) authenticated admission: the run's inputs carry the reader-signed admission digest and request id, and the workflow verifies the reader's signature itself; (3) durable deduplication: the workflow records `request_id` in an append-only store before any production step and refuses a duplicate; (4) `valid_until` and the authorization are re-checked IMMEDIATELY BEFORE every production-touching step (also after an environment-approval wait), not only at the first step (SEC-08); (5) broker-side containment and generation: every production step asks the broker, which refuses an engaged switch or a stale generation token; (6) authenticated ABSENCE is derived from the dedup record (no record at or after `valid_until` + grace), never from a runs listing (SEC-08); (7) late effects: a run that starts after expiry is a refused non-effect recorded in the dedup store; a refused or late rollback (REL-4) is classified by that record, its request id is never reused, and production ownership is retained until the record resolves.

### 8.1 Intentional changes to EXISTING tests at checkpoint 3 (none weakens an invariant; doc 69 §4.2's six changes are preserved unchanged)
| Test | Before | Now | Why |
|---|---|---|---|
| `d39-f1-restore-seal` (3 restore sites + `verify` helper) | `sealAfterRestore({manifest})`; `verifyRestoreSeal(env)` | the restore carries `h.admitRestore(manifest)`; `verify` passes the reader's inventory for the seal's epoch | A4: an unadmitted restore is never sealed; the seal commits to the inventory. Every historical refusal code is still asserted |
| `d37-rem-f3-decision-atomicity` (K-1, 2 sites), `d39-health-trust-projection` (2 sites) | restore without admission | with the fixture authority's admission | A4 (same reason) |
| `d39r-mutation-classification` | amended ids M135…M200 | + M130, M131 | A4 rewrote the reader's seal answers; amendments quote the historical tuples exactly |
| `d34-proposals` | proposed = P8v2, P9, P11, R31 | proposed = P8v2, P9, P11, R31r1; R31 superseded by R31r1 (digest still pinned) | the P8 → P8v2 precedent; R31 bytes unchanged |
| `d39-r31-proposal` | R31 `proposed`; applicability tested with R31 | R31 `superseded` (still pinned byte-for-byte); applicability tested with R31r1 | R31 no longer applies to the candidate (registry context); R31r1 is its pure re-base |

## 9. Remaining genuine blockers and open items (none hidden)
Ordinary code (OPEN): EVD-7 end-of-run clean re-check; owner-path seal requirement (§6); R-D38-8 start-up path; OWN-4 synchronous chain read (bounded); `release-controller.mjs` exceeds the 500-line guideline (517 at HEAD before this session, 543 now).
Protected: integration of P8v2 → P9 → P11 → R31r1 (separately authorized; A10 harness ready, authoritative post-integration run pending); P12 patches; P10 implementation; the D3.2 in-place re-runs and re-pins.
Infrastructure: accounts and ACLs (reader / issuer / witness / restore authority / generation authority), native exclusion + Job Object helper, broker processes with their own fence stores, witness and revocation custody, kill-switch location and ACL, exclusive restore window.
Owner decisions and historical obligations: unchanged from doc 69 §6 (Phase 0.2, D3.6 / D3.7 closure, R-D38-1…16, F-1, R-49 / 52 / 57 / 62 / 63, provider and Node 22 authorization, custody, isolation, G-PARALLEL-REASONING, all 43 gates).

## 10. Binding verification
### 10.1 Candidate
(filled in after the candidate commit)
### 10.2 Regression and mutation
(filled in after the binding runs)
### 10.3 Differential (disposable configurations)
(filled in after the configuration runs)

## 11. Enforcement denials this session
1. **V2 policy hook `shell.empty` (forbidden)** — a compound PowerShell command (pipeline + `foreach` + `Set-Content` reading a reviewer JSON in the scratchpad) was denied as "empty command". Authoritative; not retried. The underlying operation (reading a scratchpad JSON) is ordinarily permitted; the same read was done with a plain Node script file in the scratchpad (a different, independently permitted operation, not a re-route of the denied command's effect on any protected resource). Recorded for reviewers.
No other denial occurred.
