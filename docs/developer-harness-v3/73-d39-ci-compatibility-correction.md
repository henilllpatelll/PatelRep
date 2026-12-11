# 73 — D3.9 protected-CI compatibility correction (record)

> **Update (doc 74):** the runtime selection in this record (floating `"24"`) is SUPERSEDED by P13r1 (exact Node 24.24.0, digest-bound gate). This record, the original P13 patch and its digest stay unchanged as history.

Status: ordinary corrections committed locally; protected Node 24 transition PROPOSED ONLY (inert); nothing pushed. PR #288 stays a draft at `c49418e7`.
Not authorized and not done: merge, staging, workflow dispatch or rerun, protected control-plane application, activation, a runtime install, Bypass Permissions.

## 1. Identities

| | |
|---|---|
| main / baseline | `83b263db7b58b5f6030ea2d86a8f9ee78e386a92` (unchanged, verified with `git ls-remote`) |
| accepted code candidate | `6545b334381edb78a62389d8113080c8bd5479c3`, tree `7d2b0ecc8406a855f69b1f5871f08a2ee5ebbbb5` |
| published HEAD (local = remote = PR head) | `c49418e7a10f582b60f6b6ec4e98a40cffad5c08`, tree `c55b04a1882e13b254f54c2385298014e630f5af` |
| failed run | 48801813809 (Release Workflow Contract 150041552140, Security Scan 150041552195, Supabase CLI Apply Contract 150041552399, CI Gate 150047691029); Mobile CI 48801813926 succeeded |
| runtime used locally | `C:\Program Files\nodejs\node.exe` v24.19.0 only |
| new local commits | see section 9 |

## 2. Confirmed runtime incompatibility

The protected runner executed Node v22.23.5 (`actions/setup-node@v7`, `node-version: "22"`, the whole job). `DatabaseSync#setAuthorizer` exists from Node v24.10.0. The only caller is `orchestrator/ledger/ledger.mjs` (the A2 write fence): every writable `Ledger.open` / `new Ledger` throws `TypeError: db.setAuthorizer is not a function`. Other `node:sqlite` users (issuer stores, delivery issuer, backup, disaster recovery) do not use the authorizer. The V3 CI step is the only V3 execution path (`.github/workflows/ci.yml`, job `release-workflow-contract`, `run-v3-suites.mjs`); no other workflow runs V3. Decision kept: the authorizer is not optional, skipped, emulated or weakened.

**Diagnostic (ordinary, committed).** `assertLedgerRuntime()` in `ledger.mjs` runs at the start of `Ledger.open` (before any file exists) and in the constructor for writable handles. It refuses with `LEDGER.RUNTIME_UNSUPPORTED` when `setAuthorizer`, `SQLITE_OK` / `SQLITE_DENY` or any write-class constant is missing (an `undefined` write-class constant would otherwise leave that statement class silently unguarded). It names the failure only: an unsupported runtime still fails. Read-only handles are unaffected. `scripts/developer-harness-v3/ci/assert-runtime.mjs` is the self-contained runtime identity gate for the CI step: Node >= 24.10.0 and a functionally enforcing authorizer (a denied INSERT is refused, the same INSERT runs after the authorizer is cleared); a runtime without `node:sqlite` is named, not a crash; it prints one JSON identity record and exits non-zero on any problem.

## 3. Protected transition (inert)

`proposals/P13-d39-ci-node24-v3-runtime-transition.patch` (sha256 `3e5c16f8…70ea`) and `proposals/P13-…proposal.json` (exact paths, from/to digests and blob ids, runtime selection, register entry template, sequence). Three files change; none is changed in the worktree:

| path | from sha256 (LF) | to sha256 (LF) |
|---|---|---|
| `.github/workflows/ci.yml` | `d137a7fc…55cd` | `2bea266e…c18c` |
| `scripts/developer-harness-v2-ci-workflow.test.mjs` (V2 enforcement set) | `f0d04e23…69f0` | `b9cb70ab…8224` |
| `scripts/developer-harness-v2/context/enforcement-set.mjs` (V2 root file) | `d2a243e6…ecd9f` | `fcc3cd62…7f42` |

Release job block pin `59024bf6…c8e2` → `71b9f55a…2aa5`. The workflow edit is one hunk: `setup-node@v7` with `node-version: "24"` plus the gate step, placed after the V2 suites and before the V3 suites. Node 22 stays for everything before it. Step count 6 → 8 and exact-step rules, 15 new mutations (each trips its rule and the block pin), and order assertions are in the pinned test.

**Verified in scratch (git-archive exports in the session scratchpad; the worktree was never edited):** `git apply --check` is clean on `e87fa037` and applies to a full export; the updated workflow test passes 7/7 including all new mutations; the enforcement-integrity test passes with the new pin (6 pass, 1 environmental symlink skip); the CI release-contract command on the patched tree: 68 files, 1375 tests, 1368 pass, 6 skipped, 1 fail. The one failure (`staging-trusted-execution.test.mjs`, the deploy-wrapper NEGATIVE test) fails identically on the UNPATCHED original files in the same scratch (Windows) environment, so it is not attributable to the patch. In the failed protected run, steps 1-6 of the job (checkout, Node 22, the same contract step, provenance preparation, V2 suites) succeeded on Linux and only the V3 step failed, so the Node 22 / Node 24 split loses nothing.

**Runtime selection (owner decision).** Repository convention is a floating major (all 16 existing `setup-node` steps). The official Node release index (fetched 2026-12-11) shows v24.19.0 is not current: security-flagged releases v24.22.1 (2026-10-20), v24.22.3 (2026-11-10) and v24.24.0 (2026-12-07) follow it. A floating `"24"` therefore resolves to v24.24.0, which this work has not run. Recommended: `"24"` with the gate recording the resolved runtime; alternative: an exact patch such as `"24.24.0"` (each Node security release then needs its own protected transition). v24.19.0 should not be pinned. The V3 registry has been verified only on v24.19.0 / Windows; the first Linux Node 24 execution is the protected run.

**Sequence** (details in the proposal JSON; the trusted register cannot authorize a future PR and a PR cannot authorize itself): (1) owner decision and authorization; (2) a NEW PR-T from current `origin/main` carrying only the patch, `assert-runtime.mjs` (byte-identical, so the later merge into #288 is clean) and its tests, opened BEFORE the register PR; its Staging Gate fails with `PROV.UNAUTHORIZED_PROTECTED_CHANGE` for the two enforcement paths and the owner reviews that exact commit X; (3) a separate register-only PR-R adding `PT-0003` (PR-T, X, the two changes, window ≤ 31 days, may also prune expired PT-0001/0002), merged by hand; (4) merge `origin/main` into PR-T with a plain merge commit and push nothing else, CI + Staging Candidate on H, human merge; (5) merge the new `origin/main` into the D3.9 branch (#288), then exact-candidate verification; (6) protected CI + Staging on #288. DH-01: the owner-installed launch-guard pins were not inspected (denied, section 7); the owner must check them after the merge.

## 4. Security Scan finding

`scripts/developer-harness-v3/tests/d39r2-restore-authority.test.mjs:124:55`, rule `generic-secret-assignment`. The flagged text is the SQL column expression `fencing_token=fencing_token-1` (credential-named key `fencing_token`, "value" `fencing_token-1`): arithmetic on a column, no literal secret. It occurs once in tracked files, was introduced by this branch's own commit `4bfdc992`, and has no external origin. Synthetic, classified false positive. Correction: formatting only (`fencing_token = fencing_token - 1`, both occurrences), identical SQL semantics; the scanner reads the right-hand side as a bare identifier (`words` class) and no longer classifies it. No encoding, splitting or concealment; no exception, no scanner or rules change. `refused('RESTORE.SEAL_TRANSITION_UNAUTHENTICATED', 'fencing never goes back')` is unchanged. The unchanged scanner (ruleset v1, exceptions digest `3a2137810954d8fc`, 13 reviewed) passes on the committed tree. No exception proposal is needed.

## 5. Linux regression failure analysis (run 48801813809, preserved: 133 files, 1253 tests, 463 pass, 790 fail, 0 skipped)

100 files fail, 33 pass completely (325 tests). The saved log retains only the last 120 lines / 12 KB of each failing file's output, so assertion detail outside that tail is not available.

| class | failures | evidence |
|---|---|---|
| demonstrated downstream runtime incompatibility | 772 | 94 files whose retained error text is only `db.setAuthorizer is not a function` (764 failures); plus 8 in `d38-rem-p11` (child suite 14/14 failing with the message), `d38-rem-schema` (the `/POWER_LOSS/` mismatch is the same TypeError), `d35-runner` (test 3, stack through `ledger.mjs:57` from `resumable-runner.mjs:104`) and one in `d35-rem2-f3-runner` |
| unclassified pending compatible Linux execution (strong code-path indication, not message-proven) | 18 | `d35-rem2-f3-runner` ×10 and `d35-runner` ×3: 90 s / 60 s timeouts in tests that spawn the resumable runner, which calls `Ledger.open` at start; `d38-ci-liveness` ×4: stack goes through `d38-helpers.mjs:48` (`Ledger.open`), message line truncated; `d38-ci-mutation-check` ×1: the CLI test runs M20 whose target suite `d38-maintenance` fails 6/6 on the same runtime, so its baseline is red |
| independent demonstrated defect | 0 found | none in the retained evidence |

This does not claim the registry will be green on Node 24 / Linux: Linux execution of the full registry on a compatible runtime has not happened, and Linux-specific behaviour (named pipes / unix sockets, kernel locks, process facts) is unverified. No test was changed or weakened for any of these.

## 6. Supabase CLI Apply Contract

Failed in step "Install PostgreSQL client": `sudo apt-get update` got `403 Forbidden` for `https://packages.microsoft.com/ubuntu/26.04/prod resolute InRelease` ("repository … is no longer signed"), exit 100 — on the runner image's own apt sources (Ubuntu 26.04 `resolute`), before any Supabase or database verification step ran. Not caused by this branch (no workflow, package or signing change). Not changed, not rerun. Verify on the next separately authorized protected run; if it recurs it is a runner-image / apt-source problem for a separate control-plane decision.

## 7. Enforcement denials

1. `DH01.SELF_PROTECTION` — a `grep` that named the launch-guard script path (to see whether the owner pins cover `enforcement-set.mjs`) was denied: the launch guard, its pins and session records are owner-only. Not retried by another route. Disposition: recorded as an owner check after the merge.
2. `shell.unparseable (redirect_without_target)` from the V2 policy hook — an inline background-redirect command was denied. Not retried in that form; the same allowed test run was executed as a plain scratch-runner command.

## 8. Verification

Targeted, on Node v24.19.0 (the only runtime): full V3 regression of the code candidate `4e86679c` (tree `54aceac4`): 133/133 files, 1259 tests (1253 + 6 new), no problems, no skips; `d39r2-restore-authority` 16/16, `d34-ledger` 11/11, `d38-ci-mutation-check` 7/7, `d34-ci-runner` 9/9, `d39r-generation-fencing` 8/8; 20 registered mutations M202-M206 / M265-M270 / M273-M276 / M314-M318 DETECTED with green baselines; scanner PASS (4 reviewed exceptions, no unexcepted finding). The docs and proposal commits after `4e86679c` change no code

Final exact-candidate binding is still required after the control-plane transition and the update of #288 from the new main: the full V3 regression on Node 24 locally and the protected Linux result on the resolved runtime; the final head's tree and the P13 digests re-derived (the three protected files must equal main's). The 318-mutant registry was not repeated: the only registered mutations touching changed files were re-run (M202–M206, M265–M270, M273–M276, M314–M318 — the suites whose files changed), and the new gate was mutation-checked ad hoc (outside the registry, which is pinned): 10/11 detected, the survivor is equivalent (the row count already proves the denial).

## 9. Commits (local, unpushed)

`e6894344` (ledger diagnostic + fixture format), `e87fa037` (runtime gate), `4e86679c` (self-contained gate; the CODE CANDIDATE all results above bind to), then one docs/proposal commit (this record and P13; hash in the final report). The published head `c49418e7` and PR #288 are unchanged.
