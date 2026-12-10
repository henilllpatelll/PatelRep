# Developer Harness V3 — 64 D3.9 protected proposal inventory, P10 design and owner decisions

**Nothing here is applied.** The authoritative `authority/**`, lifecycle contract and reducer, authority contract, workflows, hooks, V2, DH-01, rulesets and pins are byte-identical to `83b263db` (verify: `git diff 83b263db -- scripts/developer-harness-v3/authority scripts/developer-harness-v3/lifecycle docs/developer-harness-v3/authority-contract.json docs/developer-harness-v3/task-lifecycle.json .github .claude docs/developer-harness-v2` is empty). Proposals are inert files tested only on disposable copies.

## 1. P8v2 (new; supersedes P8 — R-51 / F-7)
| | |
|---|---|
| File | `proposals/P8v2-d39-merge-release-recovery-authority-admission-binding.patch` |
| sha256 | `33ef7d99a1e952b5042de1d539466c499da184a5392c83e2230f98010c0c1477` (LF-only, 38 280 bytes) |
| Original kept | `P8-d37-merge-release-recovery-authority.patch` `a87f9802d9fe40d860a35bf9da9f7ec8ffe9a2cd58ebf4b652bf87f817830e49`, byte-for-byte; manifest `status: superseded`, `superseded_by: P8v2` |
| Touches | exactly P8's seven files (authority contract JSON, `contract.mjs`, `evaluator.mjs`, `evidence.mjs`, and P8's transparent D3.2 test-expectation updates in `tests/helpers.mjs`, `evaluator.test.mjs`, `security.test.mjs`) |
| Generated | in a scratch repository: the seven pre-P8 files (LF) committed, P8 applied with `git apply -p1`, the R-51 delta added, `git diff --cached <base>`. Delta vs P8: 4 files, +17 / −2 |
| Delta | (1) contract marker `admission_binding: 1` (+ comment), validated by `contract.mjs`; (2) evidence payload fields `request_id`, `admission_digest`; (3) evaluator: the `release_target` subject carries the REQUEST's `request_id` and `admission_digest`; an admission satisfies `production_release` / `production_recovery` only when its signed `subject_sha`, `request_id`, `admission_digest` and document link (`idempotency_id` = `rad-`/`cad-` + 48 hex of the digest) all match. Absent fields never match |
| Ordinary-code companion | `issuer/release-reader.mjs` names `request_id` + `admission_digest` in admission evidence only when the active contract declares `admission_binding === 1` (P8 / authoritative payloads unchanged) |
| Verification (disposable copies, Node 24.19.0, Windows) | `d39-p8v2-admission-binding` 4/4: artifact pins; chain P8v2 → P9 → P11 applies and yields a valid contract (owner identity + admission binding); P8 + P8v2 together refuse to apply; the modelled compromised-controller substitution (forged request id + digest given consistently to params and trusted facts) is **authorized and dispatched under P8** and **refused under P8v2** (`EVIDENCE.MISSING/NOT_PASSING:release_admission`, nothing dispatched); golden release and a retry under P8v2 complete with one admission per request id. D3.2 suites on a full disposable copy with P8v2 applied (`evaluator`, `foundation`, `promotion`, `hardening`, `final-review`, `lifecycle`, `git-facts`, `subscription`): 98/100; the 2 failures (`foundation` V2-superset test, `git-facts`) fail identically on an **unpatched** control copy of the same location (no V2 contract, no git history in the copy) — location-dependent, not caused by P8v2, and to be re-run in place at integration (as P8's `security` sec #2) |
| Integration (owner, D3.9-F) | apply P8v2 INSTEAD of P8, then P9, then P11; re-run the D3.2 suites in place (incl. `security` sec #2, `foundation`, `git-facts`); re-pin the policy bootstrap and the dh3 closure digests; activation is a separate ceremony |

## 2. P9 and P11 (unchanged)
P9 `05017f43…` and P11 `1f91a967…` are unchanged. P11's manifest `applies_after: ["P8","P9"]` is historical; the chain was re-verified with P8v2 in place of P8 (§1).

## 3. P10 (design only — G-RELEASE-WORKFLOW-V3-MODE; R-49, R-62)
Workflow-side changes to `production-release.yml` / `production-rollback.yml`, for a human-reviewed control-plane PR with workflow contract tests:
1. **App and operation identity:** accept a V3 request only when `github.triggering_actor` is the role's V3 App (`patelrep-v3-releaser[bot]` / `patelrep-v3-recovery[bot]`) AND the request id matches `^v3-(rel|rec)-[0-9a-f]{24}$`; never from the publisher or merger App.
2. **Request and admission binding:** a required input `admission_artifact` (the reader-signed admission document + envelope, ≤ 8 KB, base64) verified in the workflow's first job against the reader public key pinned in the workflow repository variables (owner-set): signature, domain, `release_sha` / `target_version`, `request_id` equal to the dispatch inputs, unexpired.
3. **Workflow-definition binding (R-62):** the admission names `workflow_blob_sha` (the git blob id of the workflow file at the admitted `main` commit); the workflow's first step compares it with `git rev-parse HEAD:.github/workflows/<file>` of its own checkout and refuses on mismatch; the reader computes it from its own read.
4. **Durable request deduplication:** a concurrency group per request id plus a first-step check against the repository's deduplication record (an artifact or a deployment environment record keyed by request id, readable by the reader); a second run of the same request id ends `REQUEST_ALREADY_SEEN` before any production access.
5. **Safe uncertain-effect reconciliation:** the dedupe record makes "absent" provable for the reader (doc 63 §6); nothing is concluded from time.
6. **Existing safeguards unchanged:** environment approvals, production target guards, SHA/tree provenance, API-before-web order, stabilization, rollback restrictions (no reverse migration), and the existing automated rollback path; P10 adds a mode, it never relaxes an existing check.

## 4. R-31 (publish / mark-ready delivery_target) — proposal outline
A separate reviewed proposal adding `delivery_target` with required fields (`publish_candidate_branch`: repository + branch + head_sha; `mark_pull_request_ready`: pr_number + head_sha) and the independent-review requirement for publish into the contract and evaluator, with the ~36 D3.2 evaluator assertions updated transparently in the same patch (as P8 did). Not cut in D3.9 (it changes the representative action of the D3.2 tests and needs its own review); dependency: none beyond P7 (integrated).

## 5. Other protected-change designs
* **Key custody (R-52):** one reader key per document family is possible (`delivery_verifier` for observations; a separate `release_reader` identity for merge receipts / release documents) — a protected identity addition like P11. Recommended only together with the reader account split; owner decision.
* **Derived-task authority (R-55, G-DERIVED-TASK-AUTHORITY):** contract policy `derived_tasks: { enabled, max_depth: 1, max_per_incident: 1, scope: "root_original_exact" }` read by the release controller instead of the constructor flag; protected (authority contract).
* **OS exclusion helper (G-CONTROLLER-EXCLUSION):** a reviewed native helper binary pinned by sha256 in the policy, invoked only by `acquireOsExclusion()` (doc 63 §2).

## 6. Owner decisions (consolidated; none taken here)
| Id | Decision |
|---|---|
| R-57 | keep the P8/P8v2 default-required security review for EVERY candidate-bound safeguarded action, or narrow it to merge / release (recommendation: keep — fail closed) |
| R-63 | whether an independently merged exact verified V3 candidate counts as V3-authored for release (`independent_actor: true`) under `EXTERNAL_CHANGE_NOT_AUTHORIZED` |
| R-52 | reader key concentration vs a second reader identity (§5) |
| D3.8 F-1 | accept the doc 63 §5 design for implementation after G-ISSUER-ACCOUNTS, or keep the residual open (it stays activation-blocking either way until implemented and reviewed) |
| D3.8 H3 | review the D3.9 correction (no longer a residual if accepted) |
| G-PARALLEL-REASONING | measured concurrency vs a reviewed single-session clarification (doc 63 §11) |
| owner signing algorithm | doc 63 §9 options (a)/(b)/(c) |
| G-PROVIDER-AUTH | an independent provider-authorization decision; owner consent is not provider authorization |
