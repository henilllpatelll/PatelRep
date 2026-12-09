# Developer Harness V3 — 56 D3.8 remediation: verification evidence and execution provenance

> **Correction (doc 57, NF-6).** The scope paragraph below counted files for the code candidate only and the candidate-scope wording did not distinguish the code commit from the documentation commits. Both are stated exactly in §"Scope and boundaries". The retained results and conclusions below are historical and unchanged; this candidate was independently reviewed and the delta review's findings are answered in doc 57.

**SIMULATED and INACTIVE.** Local Windows 11, Node 24.19.0 — NOT the protected Linux Node 22 CI (outstanding). No self-approval: independent focused re-verification is required (doc 55 "Stage R").

## Exact candidate
Base `77ed536370a6c7e5cd080bfb80b1ab094acc6fc1`; reviewed starting HEAD `f22fde35b521c004fb708a2f8ccb56962f042b2f` (preserved as an ancestor); **final code HEAD `c3dfd815d10f8819598d8a009d013395cffaeb73`** (tree `279fb93b32e1254a9e32c1e888ff7e6009f90c70`, working tree clean when both artifacts below were produced). The documentation HEAD is the commit that adds this file (no code change after `c3dfd815`).

## Artifacts (private evidence `C:\Users\Henil\PatelRep-private\d3.8`, each sealed with its provenance: candidate identity, runtime, command, minimal-environment variable names, timestamps, result digest)
| Artifact | Kind | Result |
|---|---|---|
| `remediation-full-regression-windows-node24-SIMULATED.{txt,json}` | ONE full sequential registry regression of the final code candidate (`ci/run-v3-suites.mjs`, rebuilt minimal env) | **PASS: 917 tests / 91 files, 0 failures, 0 skips** |
| `remediation-mutation-check-full-SIMULATED.json` | FULL mutation run (every mutation, one at a time, named suite must fail) | **34 / 34 DETECTED** (20 original M01–M20, retargeted where code moved: M14; 14 new M21–M34 for the remediation controls) |
| `remediation-repro-prefix-SIMULATED.txt` | pre-fix reproduction on `f22fde35`: direct `engine.resumeSuspended` cleared a terminal suspension and reset budgets with enforcement on; an alternate handle did the same; start-up without a verifier reported `enforced:false` | prior-candidate defect evidence |

Prior-candidate evidence (NOT evidence for this candidate): doc 51 (834 tests on `f22fde35`), the earlier `mutation-check*-SIMULATED.json` files, and the security reviewer's independent 20/20 run on `f22fde35`. Results of different commits are never merged; the mutation artifact states it is a FULL run.

## Informal runs (not evidence)
During development the 73 pre-D3.8 test files passed 763/763 on an intermediate commit; focused suites were run per workstream (including `DH3_P11=1` runs of the owner-decision, Telegram, dashboard and end-to-end suites, which `d38-rem-p11` also spawns).

## Scope and boundaries
`git diff f22fde35..HEAD` touches only `scripts/developer-harness-v3/**` and `docs/developer-harness-v3/**` (70 files at `c3dfd815`, 71 at the documentation commit `cfcda0bd`); of these 62 are under `scripts/developer-harness-v3` and 8 / 9 under `docs/developer-harness-v3`, the only difference being this document; `authority/**`, `lifecycle/lifecycle.mjs`, `authority-contract.json`, `task-lifecycle.json`, `.github/**`, `.claude/**`, V2, infra / isolation code, pins and the preserved D3.7 worktrees are byte-identical. `git diff --check` is clean. P11 is unapplied (only the manifest entry gained `applies_after` / `integration_changes`; the patch digest is unchanged). Nothing was pushed, published, merged or dispatched; no real key, token or network call was involved; no gate was closed (43 open).

## Deliberate expectation changes in existing tests (each annotated in the test)
`d35-slots` / `d38-projection` (schema version 7, V6 / V7 pins); `d38-maintenance` (circuits never terminal; `wal_checkpoint` job; controller health is the engine component's report); `d38-projection` (engine heartbeat); `d38-notify` (parked instead of failed; task-scoped consolidation; health row instead of meta pause flags); `d38-telegram` (strangers are counted, not stored); `d38-dashboard` (canonical `.localhost` origin; no lockout; corrected isolation reasoning); `d35-boundaries` / `d37-authority` (stale gate-count titles); `d38-owner-decision` / `d38-e2e` (P11-mode parameters). `d38-helpers` gained `OWNER_IDENTITY` / `P11_MODE`.
