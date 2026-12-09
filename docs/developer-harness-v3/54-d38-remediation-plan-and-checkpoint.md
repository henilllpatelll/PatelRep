# Developer Harness V3 — 54 D3.8 consolidated independent-review remediation: plan and requirements-preserving checkpoint

**Status: COMPLETE (remediation of the independent correctness and security reviews; a later independent delta review produced NF-1 … NF-10, answered in doc 57). SIMULATED and INACTIVE.** Nothing here activates V3, closes a gate, publishes, merges, integrates a protected proposal or formally accepts D3.7. V2 and DH-01 remain authoritative.

This file is the durable copy of the remediation requirements. After any context renewal, re-read it BEFORE continuing; nothing below may be silently dropped. The findings register (doc 55) is the single place that says what became of every finding.

## 1. Identity (verified before the first edit)
| Item | Value |
|---|---|
| Repository / worktree | `henilllpatelll/PatelRep` · `C:\Users\Henil\projects\PatelRep-d38` |
| Branch | `feat/developer-harness-v3-d38` |
| Base | `77ed536370a6c7e5cd080bfb80b1ab094acc6fc1` (ancestor: verified) |
| Original code candidate | `1217bf4a6f02f5da61291a1afcd00c6bf462775e` (ancestor: verified) |
| Independently reviewed HEAD (starting point) | `f22fde35b521c004fb708a2f8ccb56962f042b2f`; working tree clean at start; V2 policy hook present and pinned (launch guard) |
| Private evidence | `C:\Users\Henil\PatelRep-private\d3.8` |
| Runtime | Windows 11, Node 24.19.0 (NOT the protected Linux Node 22 CI) |

History is never rewritten: the reviewed candidate stays an ancestor; every change is a new commit.

## 2. Evidence carried in (prior-candidate evidence only — NOT evidence for the remediated candidate)
Author regression on `f22fde35`: 834 tests / 81 files, 0 failures, 0 skips (Windows Node 24.19). Independent correctness review: 102 focused tests, 10 extra mutations, independent V5->V6 and interrupted-migration probes. Independent security review: 71 D3.8 tests, all 20 original mutations detected on reviewed HEAD. Neither reviewer re-ran the full 834-test regression. Protected Linux CI / Node 22 for ANY D3.8 candidate: outstanding. Findings: correctness 1 High (C-H1) + 6 Medium (C-M1..C-M6) + Low C-L1..C-L10; security 4 Medium (S-M1..S-M4) + Low S-L1..S-L5 + Info S-I1..S-I5. The security report's statement that the correctness review was pending is superseded.

## 3. Workstreams (priority order) and design decisions
| WS | Findings | Decision (summary; details in docs 50/55 after landing) |
|---|---|---|
| A owner authorization | S-M1, S-M2, C-L2/S-L1, S-I4, S-I5 | The effect boundary is fixed, not the route: `suspension.resumeSuspended` requires a verified owner action when enforcement is on; **schema V7 triggers** make the DATABASE refuse clearing a terminal suspension and resetting owner-controlled budgets (`session_offset`, `suspension_gen`, a lowered `epoch`, `epoch_floor`) unless a `consumed` `resume_suspended` challenge of that task exists in the same transaction; a challenge can only be INSERTed `open` and only become `consumed` with real consumed owner_decision evidence. `Ledger.applyLifecycleEvent` refuses an `owner_action_id` when enforcement is on and no verifier is installed. `startOps` always establishes enforcement (or a durable deny-all state) and refuses to start when it cannot. A duplicate acknowledgement requires the EXACT previously authenticated envelope digest and a pinned, non-revoked owner key. |
| B notification reliability | C-H1, C-M1, C-M2/S-M3 | Durable transport health + `parked` delivery state + bounded half-open probes + recovery summaries; classification of confirmed/ambiguous/auth/rate/permanent/transient; per-row safe fallback for a permanent 400; stable per-task/generation consolidation identity; separate persisted routine / attention / incident budgets; critical events are paced, never discarded. |
| C Telegram | C-M3, S-M4 | Per-update containment with durable dispositions and reconciliation of uncertain owner decisions through immutable evidence; unauthorized/malformed input becomes FIXED-CARDINALITY counters (no per-update rows, no per-sender keys); WAL checkpoint in maintenance; proven with synthetic traffic. |
| D maintenance + integrated simulation | C-M4/S-I3, C-M6, C-L4 | Bounded half-open probes for recoverable dependency failures, separate from task engineering budgets; an assembled simulated controller driver (reusing startOps, engine, projection, delivery, bot, owner decisions, maintenance) with per-component deadlines and single-flight; real heartbeat from observed component health. |
| E projection | C-M5, C-L1, C-L4, C-L7 | verdict separated from freshness; release health states; real health; `owner_hold` invariant documented/tested or corrected. |
| F dashboard + signer | C-L3/S-L3, S-L4, S-I2, C-L9/S-L5, S-I4/S-I5 | no global lockout for a 256-bit token; connection/concurrency caps; **random per-start `*.localhost` canonical origin with host-only cookies** (other local ports never receive the credential); corrected isolation test; display text bound INTO the signed challenge document; independent signer CLI exercised as a separate process. |
| G schema / restore / evidence | C-L5, C-L10, C-L6/S-I1 | V1–V6 digests stay pinned; additive **V7**; permanent V5->V6->V7 and interrupted-migration tests; restored-ledger transport tests; exact-candidate provenance manifest for every retained artifact. |
| H P11 preparation | — | P11 stays UNAPPLIED; disposable-copy tests are parameterized over the owner identity; documented multi-location change list; `task_ingress` key cannot authorize `owner_decision` under the P11 contract; P8/P9 order checked. |

Why V7 and not an edit of V6: V6 is byte-pinned by the reviewed candidate's tests and by both independent reviews' databases; editing it would silently invalidate that evidence and leave already-created V6 databases without the new objects. A forward-only additive V7 upgrades both fresh and existing V6 databases through the same path (tested), keeps the V1–V6 digests, and is justified by: new tables (transport health, bounded counters, delivery-state widening by rebuild) and new triggers that cannot exist in a database already at V6.

## 4. Hard boundaries (unchanged)
Do not: push, publish, merge, force-push, rewrite history, dispatch workflows, activate V3; touch `authority/**`, `lifecycle/lifecycle.mjs`, `.github/**`, `.claude/**`, V2 policy/hooks, pins, protected contracts, preserved D3.7 worktrees; apply P11 (or integrate P8/P9/P10); refresh pins; generate real keys; access real credentials; make live Telegram calls; install a daemon or scheduled host task; close any of the 43 activation gates; approve this implementation. A policy denial is final: record it as a blocker, never look for another route.

## 5. Progress ledger (updated as work lands; authoritative state is git history)
| Step | Status |
|---|---|
| 0 identity, plan, checkpoint (this file) | done |
| 1 schema V7 + pins + upgrade tests | done (`git log f22fde35..cfcda0bd`) |
| 2 WS-A owner authorization | done (`git log f22fde35..cfcda0bd`) |
| 3 WS-B notification reliability | done (`git log f22fde35..cfcda0bd`) |
| 4 WS-C Telegram | done (`git log f22fde35..cfcda0bd`) |
| 5 WS-D maintenance + integrated driver | done (`git log f22fde35..cfcda0bd`) |
| 6 WS-E projection | done (`git log f22fde35..cfcda0bd`) |
| 7 WS-F dashboard + signer | done (`git log f22fde35..cfcda0bd`) |
| 8 WS-G restore/evidence | done (`git log f22fde35..cfcda0bd`) |
| 9 WS-H P11 | done (`git log f22fde35..cfcda0bd`) |
| 10 docs 50/52/53 corrections, findings register (doc 55), README, registry | done (`git log f22fde35..cfcda0bd`) |
| 11 ONE full regression + mutation run, provenance manifest | done (`git log f22fde35..cfcda0bd`) |

## 6. Preserved outstanding obligations (never silently closed)
H1/H2 collector engineering and Phase 0.2 closure; D3.6 formal closure and `dh3` re-pin; P8/P9 (R-51) and P10 integration; formal D3.7 acceptance and its regression/credential-containment requirements; R-45…R-63, L-1, L-2, N-1…N-4, T-1, S-1 dispositions; R-D38-1…R-D38-8; F-1/R-58, F-4/R-49; controller exclusion, independent issuer facts, live readers, credential isolation; all 43 activation gates; G-NEIGHBOR-TEST; live daemon installation, OS-enforced isolation, real Telegram, independent owner key custody, trusted activation (D3.9).
