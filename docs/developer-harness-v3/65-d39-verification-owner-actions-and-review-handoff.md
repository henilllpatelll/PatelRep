# Developer Harness V3 — 65 D3.9 verification and mutation evidence, owner actions, deferred workstreams, independent review handoff

**SIMULATED and INACTIVE.** Local evidence on Windows 11 with the authorized system Node **v24.19.0** only. None of it is protected Linux Node 22 CI, live evidence, or an independent review; no gate is closed by it.

## 1. Exact candidates and runtime
| Candidate | Content | Notes |
|---|---|---|
| `3ad45fc7` | every D3.9 correction and P8v2 | first full regression: **1035/1038, FAILED** (§2) — superseded |
| `7f9c4221` | + docs 61–64, README | documentation only |
| **`88cceafd`** (final code candidate, tree `99743c91e60f5a87ff6817bbed8cf8fb488cd6ee`) | + the three corrections the failed run exposed | full regression and full mutation run, clean tree, exact candidate (§2, §3) |
| this document's commit | + doc 65 | documentation only; no test reads it |
Runtime: `C:\Program Files\nodejs\node.exe` v24.19.0. The `pi-node` Node 22 was not executed; its authorization remains unresolved. Private artifacts: `C:\Users\Henil\PatelRep-private\d3.9\`.

## 2. Full sequential regression (registry-pinned, hermetic)
Command: `node scripts/developer-harness-v3/ops/sim/evidence-run.mjs <prefix>` (one `node --test` process per file, sequential, bounded heap, rebuilt minimal environment, no skips allowed).

| Candidate | Result | Artifact (private) |
|---|---|---|
| `3ad45fc7` (clean) | **FAIL: 1035/1038 across 108 files**; 3 files failed, 1 test each | `full-regression-windows-node24-3ad45fc7-SIMULATED.{json,txt}` |
| `88cceafd` (clean, exact) | **PASS: 1038/1038 across 108 files**, 0 fail / 0 skipped / 0 cancelled, registry problems `[]`; started 2026-12-10T01:56:23Z | `full-regression-windows-node24-88cceafd-SIMULATED.{json,txt}` (json sha256 `d9cca63fe8e09aa7d003e9a3ace91b95c56ad33e06cd0f59ee61e02d3808f703`; detects accidental corruption only, not tamper-evident) |

**Diagnosis of the `3ad45fc7` failures (all corrected in `88cceafd`, each re-run before the final regression):**
1. `d38-final-owner` NF-4 static boundary: `orchestrator/live/live-launcher.mjs` named the ledger fixture opt-out in its refusal list; D3.8 confines that name to the ledger and the simulation harness. **Product correction:** the launcher is now deny-by-default (every option outside `LIVE_OPTION_KEYS` is `LIVE.UNKNOWN_OPTION`) and names no opt-out; the D3.8 test is unchanged; `d39-exclusion-and-derivation` gained a deny-by-default assertion.
2. `d38-notify`: the new milestone `release_evidence_missing` (R-47) was not classified. **Product correction:** classified owner / attention like `release_plan_stalled`; the pinned owner-pushed set gained it (intentional, §5). A first attempt of this edit was itself wrong (an inline `//` comment swallowed two table entries) and was caught by the same test before commit.
3. `d39-release-residuals` R-47 latency: the assertion bounded escalation by `pollMaxMs`, ignoring `schedulePoll`'s documented +20 % jitter (`Math.random`) and the harness's 60 s steps, so it failed intermittently (measured 120–960 s over the bound across runs). **Test correction** to the specified bound (`pollMaxMs × 1.2 + 60 s`); controller unchanged.
Focused runs during development had passed all three: the full registry run is what found them.

Total files 108 = 102 (D3.8) + 6 D3.9 suites (`d39-evidence` 2, `d39-exclusion-and-derivation` 4, `d39-h3-legacy-incident` 5, `d39-p8v2-admission-binding` 4, `d39-r58-range-authentication` 5, `d39-release-residuals` 5); 1038 = 1013 + 25 new D3.9 tests (no D3.8 test removed).

## 3. Mutation registry
Command: `node scripts/developer-harness-v3/ops/sim/mutation-check.mjs <out.json>` (no selection = every definition; each suite run unmutated first; outcomes classified by `classifyOutcome()`).

| Candidate | Registry | Result | Artifact (private) |
|---|---|---|---|
| **`88cceafd`** (clean, exact; Node 24.19.0) | **98 definitions**: D3.8 M01–M80 unchanged + D3.9 M81–M98 | **98 DETECTED** · 0 SURVIVED · 0 INTERRUPTED · 0 BASELINE_RED / BASELINE_INTERRUPTED · 0 NOT_APPLIED / AMBIGUOUS_MATCH · 0 unexecuted (`scope: FULL`) | `full-mutation-check-windows-node24-88cceafd-SIMULATED.json` (sha256 `8c853706ada8ef8dd2e3da4f8883a7e2f194b05504a814d2a199974c10a09317`) |

This is the first run of all 80 D3.8 definitions together on one candidate (historically: 79/79 on the earlier CI-repair candidate and M80 alone on the final D3.8 candidate) and it is for `88cceafd` only. D3.9 definitions: M81 H3 · M82 interrupted-run classification · M83 R-45 · M84/M85 R-47 · M86/M87 R-46 · M88 R-48 · M89–M92 R-58 · M93/M95 R-56 · M94 R-61 · M96 R-55 · M97 R-52 · M98 R-51 reader side. P8v2's evaluator change lives in the inert patch and is protected by `d39-p8v2-admission-binding` (gap reproduced under P8, refused under P8v2), not by the registry.

## 4. Focused runs during implementation (working candidates; superseded by §2/§3 for the final candidate)
Each correction was developed with focused runs of its own suite and its neighbours (D3.7 release / recovery / liveness / atomicity / e2e / boundaries / merge / authority, D3.8 suites driving the release harness, registry and evidence tests). Incremental mutation artifacts `wip-*-mutations-SIMULATED.json` (M64, M65, M75–M98 subsets) were all DETECTED; they are working-tree evidence only.

## 5. Intentional expectation changes (each stronger or a recorded count)
`d38-final-evidence`: the D3.8 registry stays exactly M01–M80 in order; the total is 80 + the pinned D3.9 set (contiguous). `d34-proposals`, `d37-authority`, `d38-rem-p11`: P8 is `superseded` by P8v2 (never integrated); the proposed set is P8v2, P9, P11. `d38-notify`: `release_evidence_missing` added to the pinned owner-pushed set. `run-v3-suites` registry: +6 D3.9 files. The `d35-rem2-f3-runner` load sensitivity did not recur in either full run; it stays recorded. No test was deleted, skipped, loosened or given a longer timeout.

## 6. Enforcement denials (respected; none circumvented)
1. A `git commit` whose PowerShell here-string message contained `<noreply@…>` was refused by the V2 policy hook as unparseable (`shell.unparseable`, `powershell_unsupported_redirect`). The same permitted action (a local commit) was re-issued with plain `-m` arguments; no other tool or route was used.
2. A PowerShell `Add-Content` carrying test text with a Unicode dash was refused (`shell.powershell_unicode_syntax`). The file content was written with the Edit tool instead (file edits are the intended tool for content); the shell route was not retried.
No protected-path edit, push, PR, dispatch, network-tool use, credential access or alternate runtime was attempted.

## 7. Owner-action package (consolidated; nothing here was done)
1. **Publication** of this branch for protected Linux Node 22 CI (push + draft PR) — authorizes nothing else; verify CI Gate on the exact pushed head.
2. **Independent reviews** (§9) in separate top-level sessions.
3. **D3.6 closure** and the protected `dh3` re-pin; **formal D3.7 acceptance** items (private ACCEPTANCE-REQUIREMENTS 1–9).
4. **Phase 0.2 closure and credential containment** (REPORT-C GO criteria #2, #5–#8); **H1/H2 collector** runtime collection.
5. **Protected integration (D3.9-F):** P8v2 (instead of P8) → P9 → P11; R-31 proposal; P10 control-plane PR; re-pins.
6. **Infrastructure and ceremonies (D3.9-G):** accounts and ACLs (doc 63 §1), the OS exclusion helper review, firewall rule, full-size worker, real issuer keys, owner key on a separate device (algorithm decision, doc 63 §9), Telegram bot token to the controller account only, revocation source and freshness witness.
7. **Decisions** listed in doc 64 §6.

## 8. Deferred workstream packages
| WS | Scope | Entry criteria | Exit / acceptance |
|---|---|---|---|
| D3.9-F protected integration | P8v2, P9, P11, R-31, P10, re-pins | owner approval of each patch; independent review of P8v2 | patches applied byte-for-byte in order; D3.2 suites in place; pins refreshed; protected CI green |
| D3.9-G infrastructure, keys, credentials, ceremonies | doc 63 §1–§4, §8–§10 | containment verified; F done for the identities used | `icacls` / SID / Job Object evidence; ceremonies recorded |
| D3.9-H independent live and adversarial acceptance | live reader, brokers, Telegram, dashboard isolation, G-NEIGHBOR-TEST, restore with witness, termination proof | F and G complete | independent reports; every gate's closure evidence |
| D3.9-I activation ceremony | G-BYPASS-ACTIVATION and the final gate review | all 43 gates closed with evidence | owner-signed activation record |

## 9. Independent review handoff (recommended: ONE comprehensive correctness review and ONE comprehensive security review of the final candidate, then focused deltas)
* **Scope (diff `83b263db..<final>` under `scripts/developer-harness-v3/` and `docs/developer-harness-v3/`):** `orchestrator/release/{release-controller,release-recovery,merge-controller,release-contract}.mjs`, `orchestrator/issuer/{release-reader,delivery-issuer}.mjs`, `orchestrator/exclusion/trusted-exclusion.mjs`, `orchestrator/live/live-launcher.mjs`, `ops/telegram/inbound-health.mjs`, `ops/sim/{mutation-check,mutations-d39}.mjs`, `orchestrator/sim/{sim-production,release-harness}.mjs`, the seven `d39-*` suites, `proposals/P8v2-*.patch` + manifest.
* **Security focus:** R-58 (can any path admit a range commit the reader did not itself receipt and re-derive?), `#ownIssued` (subject matching, successor keys, signature check), `EXTENSION_GRANTS` completeness, exclusion minting (any way to obtain a minted `os_lock`?), `composeLive()` (any configuration that returns ok), P8v2 `admissionMatches` (absent-field handling, prefix binding), R-47 (ownership never released while evidence is missing).
* **Correctness focus:** transaction boundaries of R-45/R-46 (nested savepoints, suspension inside transactions), `contain()` counters and reset rule, H3 namespace persistence across quiet periods and restore, R-55 depth / root scope, P8v2 retry path.
* **Re-run:** `node scripts/developer-harness-v3/ops/sim/evidence-run.mjs <prefix>` and `node scripts/developer-harness-v3/ops/sim/mutation-check.mjs <out.json>` on a clean checkout; confirm `git diff 83b263db -- scripts/developer-harness-v3/authority scripts/developer-harness-v3/lifecycle docs/developer-harness-v3/authority-contract.json docs/developer-harness-v3/task-lifecycle.json .github .claude docs/developer-harness-v2` is empty.
* A same-context subagent report is not an independent review; none was used as one.

## 10. Final statement
V3 remains SIMULATED and INACTIVE; V2 and DH-01 remain authoritative; P8, P8v2, P9, P11 are unapplied and P10 is design only; all 43 activation gates are unchanged (32 open, 11 prepared, 0 closed); nothing was pushed, dispatched, deployed, enrolled, installed or sent to Telegram; no credential was accessed.
