# 75 — D3.9 final reintegration after the P13 runtime transition (record)

Status: ordinary merge of trusted main into the preserved D3.9 branch, exact-candidate binding verification, local evidence. **Nothing pushed.** PR #288 stays an open draft at `c49418e7`; remote main stays `b8960e69`; no protected proposal applied; no workflow dispatched or rerun; no deployment, merge or runtime install; V3 inactive; all 43 activation gates unclosed. Docs 61–74 and the original P13 / P13r1 artifacts are historical and are **not rewritten**.

## 1. Landed P13 and preflight (2026-12-11)

| Item | Value |
|---|---|
| PR #290 | merged `48375b1a41b1fc233d5407705a65ef400ad31c41` (2026-12-11T18:08:50Z): the register-only PT-0003 transition |
| PR #289 | merged `b8960e69c7cd8bc71dddc853cf1cfc9dee5a98fe` (2026-12-11T18:55:36Z); PR head H `eccb45bb2f6ae4c4161f4eda37acd7067b022b9a` |
| trusted main / tree | `b8960e69…` (parent `48375b1a`) / `c3b174cc04cc297fee587d44127576f89022312c` = the tree of H (the authorized content-bound carry-forward); reviewed implementation X = `ad8072ad…`, tree `4c663915…` |
| PT-0003 register blob | `bd3292216be0b03ef683983ddc163cab44227e96` on main and on H; entry names PR 289, head `ad8072ad…`, window 2026-12-11..2026-12-18, exactly two changes (workflow test, enforcement-set). PT-0003 authorizes nothing in D3.9 and is not used by it |
| P13r1 patch | sha256 `f24478e7677db0c0162c00f3a05f2824379d83489c8f68f43353a87cb7553dfd`, 19 531 bytes (unchanged); original P13 patch `3e5c16f8…70ea` (unchanged) |
| landed files = P13r1 "to" digests | `ci.yml` `15a26663…a243`, workflow test `096dc1a7…e89a`, enforcement-set `f77c226d…7da6`, gate `aa0ce3d8…d92e`: all four equal the proposal |
| ruleset 17358515 | active, zero bypass actors; required checks `CI Gate` and `Staging Gate` (integration 15368), strict policy; PR review thread resolution required; no deletion, no non-fast-forward |
| PR #288 | open, draft, head `c49418e7a10f582b60f6b6ec4e98a40cffad5c08` |
| start HEAD / tree | `a9424d3dc25ac92aeadb329ec8b0f107f4946216` / `87c995e7ae620fa33829dfcbb527558d6a769906`; worktree clean; origin `https://github.com/henilllpatelll/PatelRep.git` |
| runtime | `C:\Program Files\nodejs\node.exe` v24.19.0 only (sha256 `3602f2bb…0237`); the protected workflow establishes exact v24.24.0 for V3 on Linux; no other runtime installed or executed |
| DH-01 / V2 | SessionStart reported "launch checkout verified (V2 policy hook present and pinned); session recorded", and the V2 policy hook enforced denials throughout (§9). The owner's own post-merge DH-01 verification is an owner action that this session cannot inspect (launch-guard pins are owner-only) and is recorded as the owner's statement |

## 2. The merge

Before merging, `scripts/developer-harness-v3/ci/assert-runtime.mjs` (blob `632b70576bd3da68ef772c57d6634e9b92d62554`) and `scripts/developer-harness-v3/tests/d34-ci-runner.test.mjs` (blob `5eacea6d6f858529635147ff64cbee0b7b50dbd9`) were byte-identical on the accepted compatibility candidate `8d533598`, on the preserved HEAD and on main. A trial `git merge-tree --write-tree` was clean. Then an ordinary `git merge origin/main` (no rebase, no custom strategy, no force):

| | |
|---|---|
| merge commit / tested code candidate | `8f4a99e74ff46347472e57db9f7dc349402cee50` |
| parents | `a9424d3dc25ac92aeadb329ec8b0f107f4946216` (D3.9), `b8960e69c7cd8bc71dddc853cf1cfc9dee5a98fe` (main) |
| tree | `4e548999c773898e317751ab6956d9f8237d4fc5` (equals the pre-merge trial) |
| scope trees | `scripts/developer-harness-v3` `dab80d2bb7ef…`, `docs/developer-harness-v3` `a4417df7e13d…` |

Diff against the first parent is exactly main's four non-overlapping files (`.github/workflows/ci.yml`, `docs/developer-harness-v2/protected-transitions.json`, `scripts/developer-harness-v2-ci-workflow.test.mjs`, `scripts/developer-harness-v2/context/enforcement-set.mjs`); the gate and the d34 test were already identical. All six P13 files are byte-identical to main.

## 3. Protected control-plane preservation

* Diff against trusted main over `.github`, `scripts/developer-harness-v2`, the V2 workflow test, `docs/developer-harness-v2`, `scripts/secret-scan`, `.claude`, `.githooks`, `supabase`, `.wolf`, `CLAUDE.md`, `.gitattributes`, the V3 `authority/**`, `authority-contract.json` and `task-lifecycle.json`: **empty**. Every path that differs from main is under `scripts/developer-harness-v3` or `docs/developer-harness-v3`. (Against the old baseline `83b263db` only the four inherited P13 files differ.)
* **Inventory with main's own definition** (`enforcement-set.mjs` from a pristine export of main, applied to that export and to the candidate): 82 set members + 2 root files; set differences **none**, root differences **none**, PINS identical. The D3.9 PR therefore needs **no** protected-transition authorization.
* The secret-scanner sources and exceptions file are blob-identical to main.

## 4. Binding verification (system Node v24.19.0, win32 x64; local; NOT the protected Linux v24.24.0 run)

Artifacts in `C:\Users\Henil\PatelRep-private\d3.9\d39r2\reintegration\` (outside the repository). Every run: `EXACT_CANDIDATE`, start = end, clean tree, ignored set empty.

| Run | Result | Artifact sha256 |
|---|---|---|
| full sequential regression (`evidence-run.mjs`) | **PASS: 133 files, 1262 / 1262 tests, 0 failures, 0 skips** (the previously reproduced figure; the count was executed, not assumed) | `86180a223720762e46ac6748356be3713acf871cca3b31e527b318de39c447c1` (json) |
| full strict mutation run (`mutation-check.mjs`), 19:13–19:55 UTC | **318 registered; 317 DETECTED, 1 SURVIVED (M126)**; 0 interrupted, invalid, baseline-red, incidental, unsigned, unrelated or ambiguous; 192 exact + 125 unique-prefix matches; 21 detections with collateral failures; amended detected 29 | `9f010295e5329ce911cdaca5618f2c6a3ce6720dd77ab25f05b728317a5c6abb` |
| P8v2 admission-bound, A4 + A9 scope | 11 suites, 113 / 113 | `c581069d678540af12eb03ec9e57581786164c1e1f95d0c4679c8b3d64192885` |
| integrated chain P8v2→P9→P11→R31r1 applied only in a verified git-archive export (4701 files verified, disposable tree = source tree), every suite on that export's own authority | 134 suites, 1271 tests, 1255 pass, **16 fail** in 10 files (§6) | `aa620706ba64e21b1e9af5065578e9c1e1304caa4219525122ce9d93d0e5998d` |

**Mutation honesty.** The historical result of the previous accepted candidate (318 registered, 316 detected, M126 survived, M290 interrupted and independently detected in an isolated run) is preserved unchanged and is not restated as 318/318. In this run M290 was DETECTED in the full run (unique-prefix, no collateral), so no isolated rerun was needed; M131 (unique-prefix) and M15 / M22 / M117 (exact) are DETECTED by assertion. **M126** is the accepted redundant-defence survivor (doc 72 §3: the seal's usable-evidence check and the mandatory inventory evidence rule refuse the same revived row; both kept). No mutation, signature or test was altered to obtain a result. The two optional virtual-table test mutations remain acknowledged test-coverage limitations: not run here and not claimed detected. The separately verified runtime-gate mutation results (doc 74 §4–5: 18/18 ad hoc, outside the pinned registry) are retained as recorded.

## 5. Runtime capability and scanner

* **Gate, general mode** (`assert-runtime.mjs`): `ok`, node 24.19.0, authorizer `enforcing`, 27 classes probed, virtual tables `enforcing`, no problems.
* **Exact-version refusal** on this runtime: `--exact 24.24.0` → exit 1, `RUNTIME.EXACT_VERSION_MISMATCH:24.19.0!=24.24.0`; `--exact` without a value → `RUNTIME.BAD_ARGUMENTS`, exit 1. Unsupported-runtime refusal, the ledger's `LEDGER.RUNTIME_UNSUPPORTED` and the pinned constant lists are covered by the registered suites (`d34-ci-runner` 12 / 12, `d39r-generation-fencing`, `d39r2-restore-authority`) that passed in §4.
* **Secret scanner** (unchanged; ruleset v1, exceptions digest `3a2137810954d8fc`, 13 reviewed): unit test 21 tests, 20 pass, 1 skip (symlink privilege on Windows; runs on Linux CI), 0 fail; scan of the exact merge commit: PASS, 4701 tracked files, 4 excepted findings, no unexcepted privileged credential (the scan of the final documentation HEAD is in the final report).

## 6. Proposals: integrity, applicability, disposition

* `proposals/manifest.json`: 14 entries, 14 digests match (0 mismatches). P8v2 `33ef7d99…`, P9 `05017f43…`, P11 `1f91a967…`, R31r1 `f20e4278…` unchanged and applied in order only inside the disposable export (state `post_integration`, recognized by digest). P8 (original), P12 / P12r1 / P12r2 designs, C1–C3, original P13 and P13r1 (patch, proposal json) are preserved byte-for-byte as history; none of them was applied to an authoritative file.
* **P13 disposition:** P13r1 *landed* on trusted main through the separate owner-authorized control-plane transition (PR #290 register, PR #289 implementation, PT-0003). It is **not** a pending proposal and was not applied again; the original P13 stays history superseded by P13r1.
* Integrated-state failures (unchanged inventory, **not** newly accepted or resolved): **14 pre-integration state assertions** (d34-proposals 2, d36-proposals 3, d37-authority 2, d38-proposal 1, d38-rem-p11 2, d39-p8v2-admission-binding 1 [the R-51 artifact test], d39-r31-proposal 1, d39r-post-integration-harness 2) and **2 obsolete pre-P9 assertions** (d37-release 1, d37-rem-f3-decision-atomicity 1) = 16; 0 environmental, 0 mutation-anchor failures. These are an obligation of the separately authorized protected integration. `d34-ci-runner` passes 12 / 12 under the integrated export.
* **PR #288 mandatory conditions, preserved unchanged:** (1) the obsolete step-2 assertion in `d37-rem-f3-decision-atomicity` masks the integrated step-3 production-required merge restriction — protected integration must repair and verify that path (it is one of the two obsolete pre-P9 failures above); (2) the staging seal `held → released` path is backed by a signed reader observation and atomic journal state but does not independently enforce the absence of unresolved staging intent or the latest dispatch binding; its precise limitation stays deferred.

## 7. Railway / Windows safety

`staging-trusted-execution.test.mjs` and the full release-contract command were **not** run on this Windows host (the fixture can resolve the real `npx.cmd` / Railway CLI). The real Railway CLI was not executed; no Railway credential or deployment state was inspected. The Windows test-isolation correction remains a separate safety follow-up; authoritative release-contract verification is the protected Linux run.

## 8. Explicit limitations that remain (none closed here)

Protected Linux execution on exact Node v24.24.0 of the V3 registry, the 18 Linux failures of doc 73 §5 still classified only by the protected run, the Supabase CLI Apply Contract apt-source failure (doc 73 §6, a runner-image matter), the 14 + 2 integration repair set, P10 / P12 and F-1, real keys and the 43 activation gates, the two optional virtual-table mutation gaps, and the digest-pinning-is-a-tripwire residual (doc 74 §2). The local run is binding evidence under the authorized local runtime only and does not substitute for the protected Linux result.

## 9. Enforcement denials this session

1. **V2 policy hook, `shell.powershell_computed_call`**: a PowerShell call through a variable (`& $n …`) was forbidden. Not retried by another route; the same commands were run with the literal executable path, which the policy permits.
No other denial occurred; no protected resource was touched.

## 10. Remaining requirements before publication

Separate authorization to push the merge commit and this record to the existing PR #288 branch (ordinary fast-forward, no force); then the protected CI Gate, the protected Linux Node v24.24.0 result, and the Staging Gate only if separately authorized; owner review of the integrated-state repair obligations at protected integration. This record changes no code: the tested code candidate (§2) and the publication-ready HEAD differ only by this file.
