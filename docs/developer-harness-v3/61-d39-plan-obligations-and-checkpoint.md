# Developer Harness V3 — 61 D3.9 master plan, preflight, obligation register and dependency graph

**SIMULATED and INACTIVE.** D3.9 is bounded engineering under the owner-approved D3.9 plan. It is **not** an activation authorization. V2 and DH-01 remain authoritative; every activation gate stays open or prepared; P8, P8v2, P9 and P11 are unapplied; P10 is design only. A checkpoint in this document is a progress record, **not** an independent acceptance verdict.

## 0. Launch preflight (verified 2026-12-09, before any engineering)
| Item | Observed |
|---|---|
| Worktree / branch | `C:\Users\Henil\projects\PatelRep-d39` · `feat/developer-harness-v3-d39-validation-activation`, clean |
| Initial HEAD / tree | `83b263db7b58b5f6030ea2d86a8f9ee78e386a92` / `ba14a8927e1ee2f50fcaf18e2b12450fb3f8bb4e` (equal to the authorized baseline) |
| Merged D3.8 candidate | `d2003f0648f3ff40d4fb95de16935e7cb6e81723`; its tree equals the merged tree (`ba14a892…`) |
| Remote | `origin` = `henilllpatelll/PatelRep`; `refs/heads/main` = `83b263db…` (read with `git ls-remote`); the D3.9 branch is not on the remote |
| Protected CI (read-only `gh`) | CI run `48426258675` success on `d2003f06…`; Mobile CI `48426258790` success on `d2003f06…`; Staging Candidate `48428136755` success with run `head_sha` `77ed5363…` — the workflow's trusted execution baseline, **not** the candidate (R-35 preserved) |
| Ruleset `17358515` | `active`, 0 bypass actors, strict required checks `CI Gate` and `Staging Gate`, both `integration_id` 15368 |
| Runtime | the authorized system Node **v24.19.0** (`C:\Program Files\nodejs\node.exe`). The alternate Windows Node 22 (`pi-node`) was **not** executed; its authorization stays unresolved |
| V2 / DH-01 | SessionStart: "launch checkout verified (V2 policy hook present and pinned); session recorded"; every privileged tool call of this session passed the PreToolUse V2 policy hook. No owner-only DH-01 command was run |
| Private evidence | `C:\Users\Henil\PatelRep-private\d3.8` and `…\phase-0.2` readable; `…\d3.9` created for D3.9 artifacts |

**Environment safety decision.** REPORT-C (2026-11-29, private) records credential containment as **PARTIAL, NOT fully contained** (open: session purge + password changes, revocation evidence, unknown-token review, memory-file check). No later private record I could read closes it. D3.9 therefore treats containment as **unverified**. Ordinary hermetic engineering (temp ledgers, fixture clocks, simulated GitHub / production, throwaway test keys, no network, no credential read) does not depend on containment and proceeded; everything that would handle a credential, a real key, a live channel or a live effect stays blocked (it is also unauthorized). This is a scoping decision, not a containment verdict.

## 1. Operating plan (dependency order)
1. D3.9-A reconciliation (this document) → 2. B residual corrections in ordinary code, each with a reproduction, a fix, a focused regression and a mutation → 3. protected proposal preparation (inert, digest-pinned, disposable-copy tests) → 4. C/D/E designs and fail-closed composition code → 5. documentation (61–65) → 6. full sequential regression and the complete mutation registry on the exact final code candidate → 7. report. Bounded retries: an identical failing run was never repeated without a diagnosis; test-construction mistakes were fixed in the test, never by weakening an assertion.

## 2. Obligation register (requirements-preserving)
Status: **open** · **partial** (some engineering done, not closed) · **corrected** (ordinary-code fix + regression + mutation in D3.9; still needs independent review) · **prepared** (inert artifact) · **owner** (decision or ceremony). Workstreams A–I as in the D3.9 plan. "Auth." = authorization required beyond this session.

| ID | Source | Status after D3.9 | Evidence | Missing | Depends on | Auth. | Acceptance | WS |
|---|---|---|---|---|---|---|---|---|
| P02-CLOSE | private Phase 0.2 records (REPORT-C/E, Phase E closeouts) | open | REPORT-C/E, Phase E workstream records | containment GO criteria #2/#5/#6/#7/#8; Phase E items | owner | owner + independent reviewer | independently verified closure record | G |
| H1/H2-COLLECT | private `h2-*` packages (R8 static readiness: "cannot establish complete static H2 readiness, H1, effective configuration…") | open | R8 package + static readiness s01 | Windows runtime collection, H1 evidence, effective configuration, MCP inventory, scope resolution | owner-run collectors | owner | complete reviewed collection | G/H |
| CRED-CONTAIN | REPORT-C §1 | open (PARTIAL) | REPORT-C | see above; "no observed markers" is not containment | P02-CLOSE | owner | verified containment | G |
| D36-CLOSE | docs 39/40, D3.7 acceptance req. 9 | open | P1v2/P6v3/P7/P2 + C1/C2/C3 integrated (manifest `integration`, post-chain digests) | formal closure record; protected `dh3` re-pin | owner | owner control-plane | closure + re-pin | F |
| D37-ACCEPT | private `d3.7/ACCEPTANCE-REQUIREMENTS.md` 1–9 | open | PR #286 protected CI success (doc 52 §1) | items 1, 3–5, 7–9 | P02-CLOSE | owner + reviewers | formal acceptance | H |
| R-23/R-24 | doc 29 | open | — | real process facts / termination | G-LIVE-RECOVERY-ADAPTERS | owner | live adapter acceptance | C/G |
| R-25 | doc 40 | addressed (C1/C2), live verify | doc 40 §7.10 | dispatch-with-head positive path live | — | — | post-merge verification | H |
| R-26, R-28, R-29 | doc 40 | open | — | live reader with deadlines; primitives reachable only through reauthorize | G-REMOTE-READER, G-INTENT-EVALUATOR | owner | live reader review | D |
| R-27, R-30, R-33, R-34, R-36, R-37 | doc 40 | carried (liveness / owner review) | doc 40 | as recorded | — | owner where marked | as recorded | — |
| R-31 | doc 40 §135 | open (design in doc 64 §4) | — | reviewed proposal with updated D3.2 tests | G-DELIVERY-AUTHORITY | owner | proposal applied | F |
| R-32, R-44 | doc 40 | partial | D3.9 trusted exclusion (doc 62 §3) | OS-enforced lock; open-time busy retry | G-CONTROLLER-EXCLUSION | owner | live exclusion proof | C |
| R-35 | doc 40 §137/194 | open (preserved) | live confirmation in doc 40 | live reader binds via check `head_sha` / context artifact | G-REMOTE-READER | owner | live reader | D |
| R-38…R-43 | doc 40 line 148 | R-39/R-40/R-41 in P8/P8v2; R-38/R-42/R-43 open | P8/P8v2 | ci.yml permissions (R-38), `Object.hasOwn` (R-42), git re-hash (R-43) | protected | owner | proposals applied | F |
| R-45 | doc 47 §6 | **corrected** | `d39-release-residuals`, M83 | review | — | reviewer | review | B |
| R-46 | doc 47 §6 | **corrected** | `d39-release-residuals`, M86, M87 | review | — | reviewer | review | B |
| R-47 | doc 47 §6 | **corrected** | `d39-release-residuals`, M84, M85 | review | — | reviewer | review | B |
| R-48 | doc 47 §6 | **corrected** (coverage) | `d39-release-residuals`, M88 | review | — | reviewer | review | B |
| R-49 / F-4 | doc 47 §6 | open (design doc 63 §6) | — | P10 server-side dedupe + authenticated owner resolution | P10, G-OWNER-ACTION-EVIDENCE | owner | live acceptance | D/F |
| R-50 | doc 47 §6 | partial (decision fixed in D3.7) | doc 47 §7 | admission / receipt / recovery / verification kept-document handling | — | — | review | B (next) |
| R-51 / F-7 | doc 47 §6 | **prepared** (P8v2) | `d39-p8v2-admission-binding`, M98 | owner review + integration | G-MERGE-RELEASE-AUTHORITY | owner | P8v2 applied, re-pinned | F |
| R-52 / F-8 | doc 47 §6 | **corrected** (per-op allowlist); custody concentration = owner | `d39-r58-range-authentication` (R-52 test), M97 | per-account issuers; concentration decision | G-ISSUER-ACCOUNTS | owner | review + accounts | B/G |
| R-53 | doc 47 §6 | open | — | receipt→task trigger / FK | — | — | review | B (next) |
| R-54 | doc 47 §6 | open | — | trusted merge order (reader read of first-parent order) | — | — | review | B (next) |
| R-55 | doc 47 §6 | **corrected** (depth bound); authority = owner | `d39-exclusion-and-derivation`, M96 | derived-task authority in contract | G-DERIVED-TASK-AUTHORITY | owner | owner policy | B/F |
| R-56 / F-6 | doc 47 §6 | **corrected** (minted exclusion; fail-closed launcher) | `d39-exclusion-and-derivation`, M93, M95 | real OS lock | G-CONTROLLER-EXCLUSION | owner | live proof | C |
| R-57 | doc 47 §6 | owner | P8/P8v2 R-40 | owner decision | — | owner | recorded decision | E |
| R-58 / F-1 (historical) | doc 47 §6 | **corrected** (reader authenticates the range itself) | `d39-r58-range-authentication`, M89–M92 | live reader, issuer accounts | G-ISSUER-INDEPENDENT-FACTS, G-REMOTE-READER | owner | live reader review | B/D |
| R-59 / R-60 | doc 47 §7 | remediated (D3.7), preserved | D3.7 suites (unchanged, green) | review of residual variants | — | reviewer | review | H |
| R-61 / F-5 | doc 47 §6 | **corrected** (merge path requires the trusted exclusion) | `d39-exclusion-and-derivation`, M94 | real OS lock | G-CONTROLLER-EXCLUSION | owner | live proof | C |
| R-62 / F-10 | doc 47 §6 | prepared (P10 design binds the workflow blob, doc 64 §3) | — | P10 implementation | G-RELEASE-WORKFLOW-V3-MODE | owner | P10 reviewed | F |
| R-63 / F-12 | doc 47 §6 | owner | — | owner confirmation | — | owner | recorded decision | E |
| L-1, L-2, N-1…N-4, T-1, S-1 | named in docs 49/52/54 (D3.7 dispositions; definitions not in the repository documents read) | carried, untouched | — | the D3.7 private review record | — | owner | as recorded | H |
| R-D38-1…R-D38-16 | doc 52 §4 | see doc 62 §2 (each dispositioned) | — | — | — | — | — | B–E |
| D3.8 F-1 | doc 59 §6 / 55 | open, **activation-blocking**; design in doc 63 §5 | — | reviewed trust-boundary implementation | G-LEDGER-FRESHNESS-WITNESS, G-ISSUER-ACCOUNTS | owner | independent review | C/D |
| D3.8 H3 | doc 60 §3 | **corrected** | `d39-h3-legacy-incident`, M81 | review | — | reviewer | review | B |
| PROVIDER-AUTH | gate G-PROVIDER-AUTH, doc 20 | open | doc 20 | independent provider decision; owner consent ≠ provider authorization | — | external | decision | E/I |
| ISSUER/CONTROLLER CUSTODY | gates G-ISSUER-ACCOUNTS, G-ISSUER-KEYS | open / prepared | doc 19 | accounts, ACLs, real keys | — | owner | ceremony | G |
| FRESHNESS / REVOCATION | G-LEDGER-FRESHNESS-WITNESS, R-D38-13 | open | doc 26, 57 | independent witness + revocation source | — | owner | live acceptance | D/G |
| 43 activation gates | `orchestrator/activation-gates.mjs` | 32 open, 11 prepared, 0 closed (unchanged) | — | per gate | — | owner / independent | per gate | I |

## 3. Dependency graph (what blocks what)
```
P02-CLOSE / CRED-CONTAIN ──► D37-ACCEPT ──► H (independent live/adversarial acceptance) ──► I (activation ceremony)
D36-CLOSE + P8v2 + P9 + P11 + R-31 proposal ──► F (protected integration, re-pin) ──► G-MERGE-RELEASE-AUTHORITY, G-LIFECYCLE-P9, G-OWNER-SIGNER-IDENTITY
P10 (R-49, R-62) ──► G-RELEASE-WORKFLOW-V3-MODE ──► live release / recovery
G (accounts, keys, firewall, worker account, Telegram token, owner key on a separate device) ──► G-ISSUER-*, G-WORKER-ACCOUNT, G-EGRESS-FIREWALL, G-TELEGRAM-LIVE, G-OWNER-SIGNER-IDENTITY
OS exclusion mechanism (doc 63 §2) ──► G-CONTROLLER-EXCLUSION ──► composeLive() can stop refusing on that axis
live reader (own credential + account) ──► G-REMOTE-READER, G-PRODUCTION-READER, G-ISSUER-INDEPENDENT-FACTS ──► R-58/R-35/D3.8 F-1 live closure
```

## 4. Checkpoint (code identity in §5; updated at the end of the pass in doc 65)
* **Completed (ordinary code, SIMULATED):** H3 · mutation outcome integrity · R-45, R-46, R-47, R-48 · R-58 · R-52 · R-55 · R-56 · R-61 · R-51 reader side · fail-closed live launcher · trusted exclusion module.
* **Prepared (inert):** P8v2 (`33ef7d99…`), designs in docs 63–64.
* **Unfinished (next safe operations, ordinary code):** R-50 (kept signed documents for admission / receipt / recovery / verification), R-53 (receipt→task integrity), R-54 (trusted merge order), R-49 owner-resolution procedure code behind G-OWNER-ACTION-EVIDENCE, D3.8 F-1 implementation of the doc 63 §5 design.
* **Changed assumptions:** none of the D3.8 baseline facts changed; containment is treated as unverified (§0).
* **Blockers:** every live / protected / credential step (authorization); OS-enforced exclusion needs a reviewed native mechanism (doc 63 §2).

## 5. Commits of this pass (local only; nothing pushed)
`42517eeb` H3 + mutation outcome integrity · `3137ebd0` R-45..R-48 · `fd8a5915` R-58 · `d1b039a3` R-52/R-55/R-56/R-61 · `3ad45fc7` P8v2 (R-51) · `7f9c4221` docs 61–64 · `88cceafd` corrections found by the full registry run (final code candidate; evidence in doc 65: 1038/1038, 98/98 mutations DETECTED) · doc 65 commit.
