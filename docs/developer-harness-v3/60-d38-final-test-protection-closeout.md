# Developer Harness V3 — 60 D3.8 final test protection and documentation closeout (closeout items H1 – H3)

**SIMULATED and INACTIVE.** A small test-protection and documentation pass after the independent CI-repair review. It changes tests, one mutation definition, two test-count pins and documentation only. **No operational file changed** (§6). It is not another D3.8 architecture or security review and not a self-approval. V2 and DH-01 remain authoritative.

**Identifier note.** "H1 – H3" here are this closeout's items. They are **not** the Phase 0.2 / DH H1 and H2 collector-engineering obligations, which are untouched (§8).

## 0. Identity
| | |
|---|---|
| Starting HEAD | `a66977d7694955f262d7e318937148c075e07cbf` (tree `91111d41e69a96133e6aec81e77cb37af24e2109`), clean, descends from the code candidate |
| Independently verified code candidate | `17ea801e9c9c963c26c22fe3783867f021528c2c` — operational files byte-identical to it (§6) |
| PR #287 remote head (not pushed to) | `018cda69f570f7e6887d88ab6f8c2b673e3c78c6` · remote `main` `77ed536370a6c7e5cd080bfb80b1ab094acc6fc1` |
| Runtime used | the authorized system **Node v24.19.0**, Windows 11. No other runtime was executed in this pass (§7). |

## 1. H1 — corrected historical CI figures
The independently recalculated results of the original protected Linux run (CI `48225388286`, job `148035688320` Release Workflow Contract, Node v22.23.5) are:

| | Corrected | Previously recorded (doc 59 §7) |
|---|---|---|
| Files | **98** | 98 |
| Tests | **981** | 981 |
| Passed | **925** | 801 (incorrect) |
| Cancelled | **55** | — |
| Failed | **1** | — |
| Skipped | **0** | — |
| Failing files | **9** | 9 |
| Non-passing tests (55 + 1) | **56** | 180 (incorrect) |

The earlier "801 passing / 180 non-passing" figures were wrong. The Windows Node 22.23.2 pre-fix reproduction (56 non-passing across the same nine files, same messages) therefore **matches the Linux counts per file**; the "unreconciled" gap noted in doc 59 §7 is resolved. The original artifacts and doc 59's text are retained unedited as historical record; doc 59 carries a dated correction note pointing here. **The corrected candidate has not yet run on protected Linux CI.**

## 2. H2 — atomic alert enqueue is now protected
**Gap.** `commit` in `ops/telegram/inbound-health.mjs` wraps the alert enqueue and the bookkeeping write in one `L.tx(both)`. The independent reviewer verified the atomicity but showed that removing the wrapper did not fail any registered `d38-ci-reminders` test (the existing failure tests throw *before* anything is written).

**Added to the existing `d38-ci-reminders` suite (9 → 12 tests; no new file)**, real `inbound-health` code, real `raiseAlert` and fan-out, disposable in-memory ledgers:
* **H2-A** — the enqueue writes the outbox row **and** the delivery rows, then throws. Asserts: `INBOUND.ALERT_ENQUEUE_FAILED`; outbox, delivery and key counts identical to before (nothing partial); `alerts` and `alerted_at` unchanged while the failure itself is recorded; the next successful poll enqueues exactly one alert (outbox +1, deliveries present, key `…:2`); a further poll adds nothing.
* **H2-B** — the enqueue succeeds, then the bookkeeping write (`tg:inbound_health`) fails. Asserts: nothing remains of the enqueue; bookkeeping unchanged; a still-down store surfaces the fault (rather than hiding it) with nothing left behind; the next success is not suppressed and yields exactly one row; a replay is idempotent.
* **Real bot** — `TelegramBot.pollOnce` with a 401 poller, both directions (meta write failing after a real enqueue; the fan-out delivery `INSERT` failing after it ran), each followed by a successful retry with exactly one new alert and an idempotent next poll.

**Mutation M80** (`ops/sim/mutations-final.mjs`): `L.tx(both)` → `both()`. Baseline `d38-ci-reminders` is green (12/12); under M80 **three** tests fail — H2-A, H2-B and the real-bot test — i.e. every new assertion path, and none of the old ones was needed to catch it. `d38-final-evidence` pins the registry at 80 (was 79). No operational code was changed to simplify testing.

## 3. H3 — legacy simulated incident compatibility (documented residual)
An incident record written by the **older** (pre-`17ea801e`) implementation carries no `alerted_classes` and was keyed `incident:state:0`. After an upgrade or ledger restore, such a record can make the new code compute a key that already exists in the outbox. The outbox correctly deduplicates it, but the successful-enqueue bookkeeping still advances, so **one reminder can be delayed by up to 24 hours**. V3 has never been activated, so no live incident is known to use that format.

**Proposed disposition (pending owner acceptance, not accepted):** an explicitly documented **compatibility residual to resolve before live activation**, including upgrade and restored-ledger handling (for example migrating or rejecting pre-`alerted_classes` records, or checking the key against the outbox before advancing). **The defect is not eliminated**, and no operational redesign was made in this pass.

## 4. Evidence (Windows 11, Node v24.19.0, candidate `a66977d7` + this closeout's working tree; none of it is protected Linux CI)
| Run | Result |
|---|---|
| `d38-ci-reminders` | 12 tests, 12 pass (0 fail, 0 cancelled, 0 skipped) |
| Telegram / notify neighbours: `d38-telegram` 10, `d38-rem-telegram` 11, `d38-final-telegram` 8, `d38-g-boundaries` 14, `d38-notify` 17, `d38-final-notify` 10, `d38-rem-notify` 22 | all pass, 0 fail / cancelled / skipped |
| Registry and selection: `d38-final-evidence` 7, `d38-ci-mutation-check` 7 | all pass |
| `mutation-check.mjs <out> M80,M75,M76,M77,M47,M64,M65,M78,M79` | **9 of 9 DETECTED**, each baseline green first; M80 fails the three H2 tests |
Artifacts: `C:\Users\Henil\PatelRep-private\d3.8\h-closeout-mutations-SIMULATED.json` (and `-stdout-`). The previous full regression (102 files · 1010 tests) and 79-mutation artifacts remain evidence **for their original candidates only**. The full suite and the 80-mutation registry were deliberately **not** repeated; the protected Linux run exercises them after publication.
**Expected totals for this candidate:** 102 files (no file added), **1013 tests** (1010 + 3), **80 mutations**.

## 5. Changed files
`tests/d38-ci-reminders.test.mjs` (+3 tests), `ops/sim/mutations-final.mjs` (+M80), `tests/d38-final-evidence.test.mjs` (registry pin 79 → 80), and documentation: this file, doc 59 (dated correction note), doc 55 (register rows), doc 52 (H3 residual), README (pointer).

## 6. Operational code unchanged
`git diff 17ea801e -- scripts` excluding `tests/**` and `ops/sim/mutations-final.mjs` is empty: every operational file (including `ops/telegram/inbound-health.mjs`, `ops/telegram/bot.mjs`, `ops/notify/**`, `orchestrator/**`, `authority/**`, `lifecycle/**`) is byte-identical to the independently verified code candidate. No workflow, hook, pin, migration or proposal changed.

## 7. Runtime authorization
Only the system Node 24.19.0 ran here. `AppData\Local\pi-node\current\node.exe` and any other runtime were **not** executed. A valid OpenJS signature does not by itself establish execution authorization. The earlier Windows **Node 22.23.2** evidence (doc 59 §2, §7) is preserved unchanged, and its **execution authorization remains unresolved** — it is not declared authorized or unauthorized here. Protected Linux Node 22 CI will provide the definitive cross-runtime result.

## 8. Preserved boundaries
F-1 remains an activation-blocking residual under R-D38-11, pending explicit owner acceptance. V1–V8 schema digests, P8–P11 (unapplied), V2, DH-01, hooks, pins, workflows, all 43 activation gates, Phase 0.2 / D3.6 / D3.7 / credential-containment obligations, the controller / issuer / revocation / live-source residuals and the intermittent `d35-rem2-f3-runner` load-sensitivity finding are untouched. No Telegram credential, owner key, daemon or activation. Nothing pushed.

## 9. Recommendation
Ordinary fast-forward push of `feat/developer-harness-v3-d38` to draft PR #287 once the owner authorizes it; PR stays draft; then verify the protected CI Gate on the exact pushed head before any claim. H3 and F-1 need explicit owner decisions before activation.
