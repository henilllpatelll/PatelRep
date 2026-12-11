# 74 — D3.9 P13r1: exact Node 24.24.0 runtime transition, prepared for ONE narrow independent review

Status: inert proposal + ordinary corrections, committed locally, nothing pushed, nothing protected applied. PR #288 stays a draft at `c49418e7`; main stays `83b263db`; all 43 activation gates stay open/prepared (none closed); V3 inactive. Doc 73 and the original floating-"24" P13 patch/proposal are preserved byte-for-byte as history; P13r1 supersedes P13 **for runtime selection only**.

## 1. Identities

| | full id |
|---|---|
| starting HEAD (doc 73 checkpoint) | `b93e3a0b0f13adcaf119e0e4acbcd9c39ccfa887`, tree `a7f9cb765ef737ac37164326536ceba63fbf2416` |
| previous code candidate | `4e86679cd87b82fcef8ab1d2a592b90681cfddd4`, tree `54aceac475aef9cee6680b265351cf04c673d4a5` |
| NEW code candidate (this work's last code commit) | `8d533598b0bbe562f3393b0f02406c9638142196`, tree `b66a6da0117900dbad883b3eb2df8592ca0036a9` |
| final HEAD | the commit that adds this record (its hash is given in the final report; it changes no code) |
| published PR head / main | `c49418e7a10f582b60f6b6ec4e98a40cffad5c08` (draft, unchanged) / `83b263db7b58b5f6030ea2d86a8f9ee78e386a92` (unchanged) |
| runtime used locally | `C:\Program Files\nodejs\node.exe` v24.19.0 only; no other runtime installed or executed |

## 2. Runtime design

Selected runtime for the protected V3 step: **exactly Node v24.24.0** (release notes dated 2026-12-09, Krypton LTS, security release; the release index shows 2026-12-07 — recorded, not resolved). Floating `"24"` is rejected for certification (a named mutation proves it is refused). Node 22 is untouched for everything before the V3 steps.

Three requirements are kept distinct (header of `assert-runtime.mjs`, proposal JSON):
1. **General supported-runtime capability** — Node ≥ 24.10.0 with a working SQLite authorizer; enforced by the ledger (`LEDGER.RUNTIME_UNSUPPORTED`, before any writable file exists) and by the gate with no argument. Works on the authorized local 24.19.0. Never optional.
2. **Exact protected-CI certification** — the gate run as `--exact 24.24.0`; the version is supplied by the pinned workflow step, never by the gate file.
3. **Future live runtime identity / execution closure** — not provided, not claimed.

**Does the gate check the complete capabilities? Before this work: no** (it exercised one INSERT). Now: all 29 `SQLITE_*` constants the ledger references; for each of 27 write classes (25 always, plus the 2 virtual-table classes where the build has fts5, otherwise existence-only and reported `constant_only`) a real authorizer denying exactly that class must refuse a statement of that class and the same statement must run once the authorizer is cleared; and the callback must deliver `(code, arg1, arg2, database name)` with the pragma-assignment/read distinction the ledger relies on. A test pins the gate's constant list, the ledger's exported list and the `SQL.SQLITE_*` tokens actually present in `ledger.mjs` to each other; the ledger now refuses on any missing one. The ledger architecture is not reopened.

**Binding the gate against later change.** Mechanism A (chosen): the gate file's LF sha256 is a literal in `scripts/developer-harness-v2-ci-workflow.test.mjs` (itself a member of the enforcement set), which also pins the Node step (exact version), the gate step (command, `--exact 24.24.0`, timeout) and their order, so changing any of them is a protected change. Mechanism B (the gate becoming a set member) was evaluated and demonstrated against the verifier's actual behaviour: the trusted verifier computes the candidate set with **main's** definition, so a member a candidate adds is invisible in that same PR (observed changes stay the same 2 paths) and visible only under the candidate's own definition, which authenticates nothing; B protects only after merge. It can be a later separate transition. Residual: digest pinning is a tripwire plus the protected-change requirement on the guard, not a signature.

## 3. Revised proposal and inventory

`proposals/P13r1-…patch` sha256 `f24478e7677db0c0162c00f3a05f2824379d83489c8f68f43353a87cb7553dfd` (19531 bytes) and `P13r1-….proposal.json` (all digests and blob ids). Applies cleanly to a pristine archive export of main and to the D3.9 tree; the original P13 patch also applies cleanly to main.

| path | LF sha256 from → to | git blob from → to |
|---|---|---|
| `.github/workflows/ci.yml` | `d137a7fc…55cd` → `15a26663…a243` | `3dd3cbee…` → `faa8e098…` |
| `scripts/developer-harness-v2-ci-workflow.test.mjs` | `f0d04e23…69f0` → `096dc1a7…e89a` | `42b6ff85…` → `770b8d5e…` |
| `scripts/developer-harness-v2/context/enforcement-set.mjs` | `d2a243e6…ecd9f` → `f77c226d…7da6` | `f63a6ae6…` → `e33999fe…` |
| release job block pin | `59024bf6…c8e2` → `2cc079f8…7250` | — |
| gate `scripts/developer-harness-v3/ci/assert-runtime.mjs` (new on main) | — → `aa0ce3d8…d92e` | — → `632b7057…2554` |

**Observed protected-change inventory** (main's own definition over a pristine main export and the patched tree): exactly **2** members changed out of 84 — the workflow test and `enforcement-set.mjs`. Five files change in PR-T; the register entry lists the two observed ones, not all five. `ci.yml`, the gate and the d34 test are outside the set.

**PR-T (from current main) contains only:** implementation commit = `ci.yml`, the workflow test, the gate, the d34-ci-runner test (D3.9's version, blob `5eacea6d…`, main's `efaecaf6…`; the delta is the gate's tests appended); a **separate re-pin commit** = the one PINS value in `enforcement-set.mjs`. Excluded: ledger.mjs, d39r tests, scanner fixture, docs, proposals, manifest.json, everything else of D3.9. No new test file (registry untouched). **No divergent gate:** it is the same 112-line file on both sides, an identical add when main is merged into #288; byte-compare both files before that merge.

## 4. Verification

Everything on v24.19.0 / Windows in disposable git-archive exports (no clone, no hook override). **v24.24.0 was never executed; the first Linux v24.24.0 run is a separate required verification.**

* **Main's existing V3 registry** (export of `83b263db`): 102 files, 1013 tests. 3 failing files, 1 test each, all environmental: `security.test.mjs` "sec #2" runs `git ls-files` and an archive export has no `.git`; `d35-lifecycle-proposal` and `d35-review-remediation` (CR-7) use `path.join(ROOT, …)` as the "non-temporary" path and the export sat under the OS temp directory — re-run with the process temp directory pointed at a sibling folder they pass 9/9 and 7/7 (no test changed). Not "fully green": 1012/1013 effective, one needs a real git checkout (`security.test.mjs` is byte-identical on the D3.9 branch, where it passes). Main's registry therefore works on the Node 24 line on this host.
* **Patched main** (the P13r1 overlay on that export): revised workflow test 8/8 (19 new mutations, the gate-digest test, order and "moved after" assertions); enforcement-integrity 6 pass, 1 skip (symlink privilege); d34-ci-runner 12/12; the CI release-contract command: 68 files, **1376 tests, 1369 pass, 1 fail, 6 skipped — not a fully passing registry.** The failure is `staging-trusted-execution` "deploy jobs execute only trusted main's wrapper": on this Windows host the test's child (shell option) reaches the host's real `railway` CLI ("Project not found. Run `railway link`", no project linked, no effect); it fails identically on unpatched main files. The 6 skips are all symlink-privilege skips on Windows. Neither is changed or excused by editing a test; Linux CI is where they run (steps 1–6 of the failed protected job, including this contract step, succeeded on Linux Node 22).
* **Gate on this runtime:** passes in general mode (27 classes enforcing); `--exact 24.24.0` is refused with `RUNTIME.EXACT_VERSION_MISMATCH:24.19.0!=24.24.0` (exit 1); bad arguments, a runtime without `node:sqlite` and every injected weakening are refused by name (tests).

## 5. Ordinary-correction review delta (`c49418e7` → code candidate; the only ordinary code since the published head)

Files (5 + new gate): `orchestrator/ledger/ledger.mjs` (`assertLedgerRuntime`, `LEDGER_MIN_NODE`, `LEDGER_REQUIRED_CONSTANTS`; called at the start of `Ledger.open` and in the constructor; read-only handles unaffected), `ci/assert-runtime.mjs` (new), `tests/d34-ci-runner.test.mjs`, `tests/d39r-generation-fencing.test.mjs`, `tests/d39r2-restore-authority.test.mjs` (scanner fixture only: `fencing_token = fencing_token - 1`, semantics identical). `git diff c49418e7..<code candidate> -- scripts` is the whole delta (docs and proposals excluded).

Evidence (v24.19.0): full V3 regression of the new code candidate `8d533598` on v24.19.0: **133/133 files, 1262/1262 tests passed, zero failures, zero skips** (previous candidate `4e86679c`: 1259/1259). The **full local regression means 133/133 files, 1259/1259 tests passed on the previous candidate; the runner judges a file bad on any failure, cancellation or skip, so zero failures and zero skips**; the current candidate's own result is in the line above. Registered mutations on the touched suites (M202–M206, M265–M270, M273–M276, M314–M318, 20): **20/20 DETECTED**, baselines green, re-run on the new candidate (also 20/20 on the previous one). Gate mutation checks (ad hoc, outside the pinned registry): 18/18 detected; the earlier 10/11 with one equivalent survivor was superseded when the single-INSERT denial became a per-class check. Scanner: the unchanged secret scanner (ruleset v1, exceptions digest `3a2137810954d8fc`) is run on the final HEAD and its result is stated in the final report.

The 18 Linux failures stay **unclassified pending compatible Linux execution** (doc 73 §5); this work does not reclassify them.

## 6. Reconciliation with `13-phase-8-ci-integration.md` §9 and `protected-transitions.json`

Facts: PT-0001 (PR 273, expired 2026-12-09) and PT-0002 (PR 276, expired 2026-12-10) exist, both expired; the verifier reads only trusted main's register, requires content-bound carry-forward, a window ≤ 31 days, an entry whose change list equals the **observed** differences exactly, a lower PR number than the register PR, and that PR-T's register equals main's.

## 7. Exact protected-authorization procedure (owner-gated; none of it done)

0. Independent review of this record; owner decides and separately authorizes each step below.
1. **PR-T** (implementation PR) from current `origin/main`: implementation commit, then the separate re-pin commit (inventory in §3). Open it **before** the register PR. Do not merge. Its Staging Gate will fail `PROV.UNAUTHORIZED_PROTECTED_CHANGE` for exactly the two enforcement paths and list both digests.
2. Independent review of the **exact PR-T head X** (confirm the two digests equal the proposal's, and that nothing else is in the PR).
3. A **later-numbered register-only PR** (only on the owner's explicit request) adds `PT-0003`: PR-T's number, X, a window ≤ 31 days, exactly the two changes (`from` re-derived from main at that time; it may also prune expired PT-0001/PT-0002, a reviewed register-only edit). Its own Staging Gate must see PR-T exist and be older. **Explicit owner approval, then manual merge of the register PR.**
4. Merge `origin/main` into PR-T with a plain merge commit (git defaults); **no other commit, nothing else pushed**.
5. CI and Staging Candidate on H prove content-bound carry-forward (H = merge(X, main); register inherited; trusted commit = main's tip). PR-T's CI also runs main's existing V3 registry on Linux v24.24.0 for the first time — a separate result to read, not assumed green. Staging is separately authorized.
6. **Owner merge-time freshness and expiry check** (the published check persists past `expires_on`; a main commit after the gate makes the PR BEHIND and forces a new head). Owner merges PR-T by hand.
7. **Owner pins:** check the DH-01 launch-guard pins (not inspectable here) and re-pin by hand if they cover `enforcement-set.mjs` or the workflow test; run `bypass-pins.mjs --print` only if the owner wants it (no reference by path was found).
8. Merge the new `origin/main` into PR #288 (gate and d34 test identical; compare bytes first), then exact-candidate verification and the protected CI/Staging run on #288. #288 stays draft and unmerged throughout.

## 8. Enforcement denials

1. `DH01.SELF_PROTECTION` — a grep naming the launch-guard script (doc 73 §7). Not retried by another route; DH-01 pin dependence stays an owner check.
2. `shell.unparseable (redirect_without_target)` — an inline background-redirect command (doc 73 §7); run as a plain scratch-runner command instead.
No new denial occurred in this stage.

## 9. Recommendation: ONE narrow independent review

Scope exactly: (a) `ci/assert-runtime.mjs` (does it cover the capability set the fence needs; limits stated: fts5-dependent virtual-table probes, no live-runtime identity); (b) the `ledger.mjs` diagnostic delta; (c) the P13r1 patch against the observed 2-path inventory and the carry-forward procedure above; (d) that PR-T's file set carries no D3.9 content and the gate is identical on both sides. Not in scope: the accepted ledger architecture, the 18 unclassified Linux failures, activation. Proceed to protected publication only after that review and the owner's separate authorizations.
