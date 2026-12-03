# Developer Harness V2 — 13 Phase 8: Protected CI Integration

Status: implemented on branch `feat/developer-harness-v2-ci-integration` (PR B), based on main `eb597d55`. This is
control-plane work that only adds checks. It authorizes nothing, deploys nothing and changes no ruleset, environment, secret,
production or staging workflow, migration, hook, policy rule, `contract.json` or customer Agent Harness behaviour.

## 1. What runs in CI now

The existing `Release Workflow Contract` job in `.github/workflows/ci.yml` (a CI Gate dependency at baseline) gained one step:

```
- name: Run Developer Harness V2 contract and security regression suites
  timeout-minutes: 30
  run: node scripts/developer-harness-v2/ci/run-ci-suites.mjs
```

and its existing `node --test` list gained `scripts/developer-harness-v2-ci-workflow.test.mjs` at the end. Nothing was removed
or reordered. Any failure fails the job, and CI Gate requires it to succeed. CI Gate's `needs`, result wiring and required checks
are unchanged, and so is the required-status set on `main` (`CI Gate`, `Staging Gate`).

Option B (a separate job wired into CI Gate) was rejected. It would have edited CI Gate itself, plus the catalog job mapping and the
gate test fixtures, with no safety benefit.

## 2. The runner (`scripts/developer-harness-v2/ci/run-ci-suites.mjs`)

* **Coverage.** It takes the suites from the Phase 6 catalog and checks each one with `validateSuite`. The `harness.*` set must
  equal `rules.HARNESS_ALL` and contain the seven baseline suites. Every `*.test.mjs` under `scripts/developer-harness-v2/` must
  belong to exactly one suite, and any other test-like file fails the run.
* **Execution.** Commands come only from `testing/runner.resolveSuite` and are checked to be exactly
  `<node> --test --test-concurrency=1 <catalog files>`. The runner adds only fixed reporter flags. Suites run one at a time, with
  the catalog `node` profile (`--max-old-space-size=2048`), the allowlisted child environment (no tokens, no `GITHUB_*`) and each
  suite's catalog timeout. It uses argv arrays only; it has no shell, installs nothing and makes no network or model call.
* **Results** come from structured node:test events written by the module itself acting as a reporter, not from scraped
  text. The run fails on any of the following:
  * a non-zero exit, a signal, a timeout or a spawn error;
  * missing, truncated or unparseable results;
  * a file without its own summary (crash, top-level throw, no tests), or a file with no passing test;
  * any failed test, a todo, or a per-file vs global count mismatch;
  * any skip not in the allowlist below.
* **Reporting.** Each suite prints passed, failed, cancelled, allowed-skip and unexpected-skip counts. The report goes to the job
  log and the step summary. Allowed skips are listed as **NOT EXECUTED** and are never counted as passed.
* **Usage.** The runner accepts no arguments, so there is nothing to narrow or weaken.

## 3. Expected-skip allowlist (exact; human-approved)

PR #247 was **squash-merged** into main as `eb597d55`. Its Phase 2 / Phase 3 source commit,
`8cccb11b944ef77b1f29897d0d7575f519f54e90`, is therefore not an ancestor of main and is absent from the CI checkout.
`fetch-depth: 0` was rejected because it would make CI depend on a mutable branch that may be deleted.

**DH-03 (Phase 0.2, Phase C): that history is now REQUIRED evidence.** Until DH-03 the five provenance tests that compare against
it were allowlisted skips, so CI never executed the Phase 2 byte-identity pins. Now:

* `docs/developer-harness-v2/historical-provenance.json` records the reviewed lineage: `8cccb11b` → PR #247 head `509197b2` (tree
  `43776a13`) == squash commit `eb597d55` (the same tree) → main. It also holds SHA-256 digests of the content of both trees and
  the Phase 3 transition (205 deleted paths, with a path-list digest).
* The trusted preparation step (`ci/fetch-pinned-provenance.mjs` → `ci/historical-provenance.mjs`) fetches exactly those commit ids
  from the fixed public repository URL, never from a configured remote:
  * https only, with fsck of the received objects;
  * system and global git configuration ignored;
  * refused when an `insteadOf` rewrite applies to that URL, or when the repository config (including included files and
    `config.worktree`) names the URL as a remote or sets a proxy, an askpass program or a credential helper.

  In a shallow clone it deepens HEAD, within a bound, until HEAD reaches the landed commit; a full clone is never made shallow.
  It then verifies availability, literal byte identity of the historical objects (tree id, and a SHA-256 over every RAW blob of the
  tree), ancestry and approval (landed tree == reviewed tree), each reported separately. Any failure fails the step.
* Object redirection is refused before anything is read: any `refs/replace/*`, an `info/grafts` file or an `objects/info/alternates`
  file fails closed (`HIST.OBJECT_REDIRECTION`). Grafts are also disabled through a private `GIT_GRAFT_FILE`, and commit-graph
  files are ignored, so ancestry is computed from the commit objects.
* That 509197b2 was the head the owner reviewed is a fact of the owner-reviewed record. Git cannot prove it offline; the checks
  prove that what landed has exactly its tree object (raw byte identity of the tree, not a normalized comparison).
* Residual: ancestry trusts the local object store. Git does not re-hash objects on read, so a forged loose or packed commit
  object with the right name could claim other parents. Tree and blob contents are covered by the SHA-256 digests, and fetched
  objects are fsck-checked. Re-hashing the commit objects on the lineage path is a follow-up.
* The five historical skips were **removed** from the allowlist. A historical skip is now an unexpected skip and fails the run,
  and so does the known partial diagnostic below. `context/archive.test.mjs` fails, rather than skips, without the evidence.
* `context/enforcement-integrity.test.mjs` pins the LF-normalized SHA-256 of the V2 policy enforcement set, without history. This is
  **normalized working-tree integrity** (CRLF and LF checkouts of the same content agree), not literal byte identity. Since the Phase C
  follow-up the set and its pins are defined once in `context/enforcement-set.mjs`, shared with the trusted Staging Candidate verifier
  (section 9). The set covers:
  * hooks, contract, scopes and every top-level V2 module;
  * `AGENTS.md` and `.claude/settings.json`;
  * the provenance record, module and tests;
  * the full relative-import closure of the CI runner, the trusted preparation, the trusted Staging Candidate verifier and both hooks
    (`testing/*`, `coordination/*`, `routing/router.mjs`, context helpers). `context/enforcement-set.mjs` (it holds the pins) and the
    integrity test are ROOT_FILES: they cannot pin themselves, so the trusted verifier compares them with trusted main's copies.

  Import forms the closure walk cannot follow fail closed: a computed dynamic import (other than the three reviewed ones in
  `policy-hook.mjs`, which load pinned top-level modules), `require`, `createRequire`, and package or URL specifiers. The test
  requires exact set equality and reads every file once, refusing links, junctions on any path component and a file swapped
  between check and read. Not pinned, because they are owner-maintained and change often: `CLAUDE.md`, `.claude/rules/*`,
  `.wolf/OPENWOLF.md` and `.mcp.json`.
* Phase C follow-up (D2, done): `context/openwolf-hooks.test.mjs` and `context/memory-curate.test.mjs` no longer read history with
  plain `git show`. They read the Phase 2 baseline only through `historical-provenance.verifiedTreeContents`: hardened git, object
  redirection refused, the recorded tree id, and the recorded SHA-256 recomputed from exactly the bytes they then use. Missing or
  unverifiable evidence fails them; neither test can skip (pinned by `ci/ci-integration.test.mjs`).

The only remaining entry has a **different cause** (added after the first Linux CI run of PR #250). It is not a squash-merge
skip: the external Phase 3 archive is optional, local-only evidence kept outside the repository on a developer machine, so it is
never available in CI. When the archive is present locally, the test runs and verifies it byte for byte, and the runner reports it
as an allowed skip that now passes. The skip reason is a fixed string.

| File | Test name | Skip reason |
|---|---|---|
| `context/archive.test.mjs` | external archive verifies byte-for-byte against the manifest (when the archive is present locally) | `external Phase 3 archive not available in this environment (optional local-only evidence)` |

Matching is exact on file, full name, nesting level 0 and full reason (`===`, with no patterns). The list has at most one entry
(`MAX_ALLOWED_SKIPS = 1`) and is pinned by `scripts/developer-harness-v2-ci-workflow.test.mjs`. An allowed skip is listed as
**NOT EXECUTED** and never counted as passed. The entry must be observed exactly once per run (as a skip or a pass), so a renamed
or deleted test fails the run. Any change to the list needs human approval.

`context/openwolf-hooks.test.mjs` used to emit the diagnostic `SKIPPED deep-equal vs Phase 2: commit not in local history (shallow
clone)` when its historical comparison could not execute. Since DH-03 the runner treats that diagnostic as a **failure**
(`RESULT.REQUIRED_ASSERTION_SKIPPED`); since the Phase C follow-up the test no longer emits it at all (it fails instead). The runner
keeps the entry as a defence.

## 4. Workflow-contract guard (`scripts/developer-harness-v2-ci-workflow.test.mjs`)

The guard runs in the **existing** step, not in the step it guards. It is a **tripwire against accidental or unnoticed
weakening, not a security boundary**: under `pull_request` a PR's own `ci.yml` and guard both run, so one PR could edit both.
Human review of `.github/**` and `scripts/**` remains the backstop.

It compares `ci.yml` against baselines from `eb597d55`:
* the preamble and top-level keys (no workflow-wide `defaults:` or `env:`; since #267 the only workflow-wide `permissions:` allowed
  is the read-only `permissions: contents: read` default between `concurrency:` and `jobs:`), and the triggers and concurrency;
* the 20 jobs and their names;
* the 67-file release list, pinned by sha256 as an **ordered prefix**, so nothing can be removed or reordered;
* the **entire CI Gate job, byte for byte** (sha256), together with its 18 `needs` and 17 always-required checks and the
  Room-Board Dependabot rule;
* permissions per job, and secrets as an **allowlist** with no expression parsing. Every occurrence of the word `secrets` in
  the raw file, in any letter case, must be exactly `secrets.<one of the six baseline names>`, except one baseline prose comment
  that is pinned verbatim and must appear exactly once. That rejects `SECRETS.X`, `secrets[...]`, `toJSON(secrets)`,
  `join(secrets.*, ',')`, any new name, references on `#`-looking lines inside `run: |` blocks, `}}` inside string literals and
  multi-line `if:` values, because GitHub expressions are case-insensitive. Because the scan reads raw text before YAML
  decoding, any backslash escape or unterminated value in a YAML double-quoted scalar is also rejected (the baseline has
  none), so `\x73ecrets` or an escaped line join cannot hide the word, even behind a YAML anchor or tag. Any YAML anchor,
  alias or tag is rejected outright, since the baseline uses none. Also the absence of environments.

It also executes the real CI Gate script, with `CI`/`GITHUB_ACTIONS` set as on a runner. The script must accept all-green and
reject a failed, cancelled, skipped or empty `Release Workflow Contract`, and every other failed baseline check. In addition,
99 disposable in-memory mutations of `ci.yml` must each be rejected (the guard also pins the entire approved `ci.yml`, the
Release Workflow Contract job block, exact job ids and names, and canonical YAML key spellings), among them:

* removing, duplicating or moving the step, or adding `if`, `continue-on-error`, `shell` or `|| true` / `; exit 0`;
* a narrowing argument, or removing the timeout;
* dropping the guard or a baseline file;
* job-level `if` or `continue-on-error`, broadened or top-level permissions, a secret, an environment, a Node version change or a
  new trigger;
* unwiring or dropping a CI Gate requirement, forcing the gate's exit status, accepting skipped results, or widening the
  Dependabot exception;
* the independent review's probes: `if: false` or a `shell:` override on the gate step, a gate that exits early only when
  `GITHUB_ACTIONS` is set, workflow-wide `defaults:` or `env:` before `on:` or after the last job, and `secrets[...]`,
  `toJSON(secrets)`, the `secrets.*` object filter, a baseline name used as a prefix, any upper- or mixed-case `SECRETS` /
  `Secrets` spelling, an expression on a `#`-looking line inside a `run: |` block, a secret in a bare or multi-line `if:`
  expression, `}}` inside a string literal, a duplicate of the pinned prose line, and YAML double-quoted escapes (`\x73ecrets`,
  `secrets`, an escaped line join, a flow-sequence item).

## 5. Fail-closed evidence (fixtures only)

`scripts/developer-harness-v2/ci/ci-integration.test.mjs` runs real `node --test` children against disposable temp fixtures, or
a stub executor. Each of these fails the run:

* a failing test, a crash, a top-level throw, an empty file, a skip-only file, a todo or a hang (killed at the timeout);
* an unexpected skip, a different reason, name, file or nesting level, or an extra skip with an allowed reason;
* a stale or failing allowlist entry;
* for the local-only archive entry: the old path-based reason, any other reason, a sibling test that skips with the same reason,
  a duplicated skip event, a deleted test or a failing verification (an archive that is present and passes is reported, not failed);
* missing, truncated or unparseable results, a masked exit status, a signal or an interruption, a count mismatch, or an
  unexpected file;
* a tampered allowlist (wildcard, regex, extra key, nesting, unregistered file, duplicate, too many);
* registry drift (an unregistered, missing, duplicated or unsupported test file, a removed suite, a `HARNESS_ALL` mismatch, a
  blocked suite or an extra step);
* CLI arguments.

Live CI was never broken deliberately. The optional canary PR was not approved and was not created.

## 6. End-to-end verification and benchmark labelling

The real GitHub task is the Phase 8 PR itself: PR → CI Gate → Staging Gate → human review, on an exactly verified head SHA. The
doc 06 correction in this phase is the B-08-style documentation task. The Phase 7 benchmark scenarios (B-01…B-12, A-01…) run
inside `harness.evaluation` as **fixture simulations**. They are not real-agent task completions, and a passing simulation is not
evidence of production reliability.

## 7. Limitations

* A single PR that deletes the step, the guard test and its catalog entry together would pass every test. Only human review of
  `.github/**` catches that, and the repository has no CODEOWNERS file.
* **Resolved by DH-03:** with full history, two `context/archive.test.mjs` tests used to fail. One asserted that `8cccb11b` is
  an ancestor of HEAD, which the squash merge made false. The other compared deletions against the current index, so the later,
  reviewed #260 cleanup looked like an unapproved untracking. "No history rewrite" is now proven along the reviewed lineage, and
  the untracking is judged on the reviewed transition `8cccb11b` → `eb597d55`, pinned by count and digest. Neither assertion was
  removed.
* Coverage is pinned per file and per suite, not per test. Deleting single tests inside a registered file, or a test that returns
  early without `t.skip()`, is not detected.
* The `Release Workflow Contract` job has no job `permissions:` block. Since the CI/Staging least-privilege change (#267), ci.yml
  declares a workflow-wide read-only default (`permissions: contents: read`). Checkout still persists credentials into the
  repository's git configuration, readable by every test in the job. Adding `persist-credentials: false` is a recommended
  follow-up control-plane change and would need a matching guard update. The DH-03 preparation does not depend on that credential:
  the repository is public.
* `ci/ci-integration.test.mjs` runs twice per CI run: once in `harness.contract`, and again inside the Phase 6
  `runner.test.mjs` end-to-end test, which executes `harness.contract` for real. It spawns many short `node --test` children.
  That is slow on Windows (minutes) and fast on Linux, and it stays within the catalog timeouts and the 30-minute step timeout.
* Locally on Windows the runner reports a FAIL because of one platform skip (`path-resolution.test.mjs` directory-symlink
  privilege). That is correct fail-closed behaviour: the skip is not allowlisted, and Linux runners allow symlinks.
* Since DH-03 the provenance checks and the openwolf comparison execute in CI on the evidence the trusted preparation fetched.
  That step runs after this job's `Verify release workflow contracts` step, and in a pull_request run the whole job is the
  candidate's code. These CI checks therefore make weakening a visible, reviewed diff to pinned, protected files; they are not a
  boundary against a change authorized to edit them. The check the candidate cannot alter is the trusted Staging Candidate job
  `trusted-provenance` added by the Phase C follow-up (section 9). The evidence relies on GitHub keeping `refs/pull/247/head`. If it
  is ever gone, both the CI preparation and the trusted job fail closed, and `enforcement-integrity.test.mjs` still pins the current
  enforcement set without history.
* Results come from node:test reporter events (verified on Node 22.23 and 24.19). A future Node change to the event schema
  fails the run closed instead of passing.
* Opening the PR deploys its head to the shared staging environment through the existing Staging Candidate workflow.
* **First Linux CI run of PR #250 (head `2afbde22`).** Phase 1–7 suites had never run on Linux before, and three failures, plus
  the archive skip above, were found and fixed:
  * Phase 5 `saveCheckpoint` and Phase 6 `writeRunRecord` asked `git check-ignore` before inspecting the store path. Linux git
    refuses a path beyond a symbolic link, so a symlinked store was reported as `NOT_GIT_IGNORED` instead of as a link (Windows
    git does not treat a junction as a link, so this passed locally). Both now inspect the existing components first, with
    `lstat`, following no link and creating nothing, and then run the unchanged git-ignore check and the unchanged creating
    walk. A platform-independent regression test uses a non-ignored repository, where the old order returns `NOT_GIT_IGNORED`.
  * The FINAL-E head/tail test wrote `TAIL` to stderr after a large stdout write. The two pipes have no guaranteed relative
    order, so `TAIL` could arrive early and fall out of the retained tail window. The head/tail retention test now uses one
    ordered stream. Stderr redaction has its own test. `sanitizeOutput` and `assembleOutput` are unchanged.
  * The Phase 5 store-ordering fix has no permanent ordering test in `coordination.test.mjs`, because that file was outside the
    approved scope. It is covered on Linux by the existing N-9 assertions, and it was reproduced locally against disposable
    copies of the code before and after the fix.

## 8. Rollback

Revert PR B. The change is additive (one step, one appended test file, two catalog lines, new files), so CI returns to its
`eb597d55` behaviour.

## 9. Trusted Staging Candidate provenance and authorized protected changes (Phase C follow-up, D1)

**What runs.** Staging Candidate (whose definition GitHub always takes from `main`) has a job `trusted-provenance`. It checks out only
trusted main at the workflow commit and runs `scripts/developer-harness-v2/ci/trusted-provenance.mjs --candidate <sha> --pull-request
<n> --trusted-sha <github.sha>`. The candidate is never checked out: the verifier creates a fresh private bare repository, fetches
exactly the candidate commit by id from the fixed public repository URL (https only, fsck, system/global git config ignored), and
reads it as git objects. No candidate file, hook, script, test, pin or dependency is executed or trusted. The job has no environment,
no secret, a read-only token and a 15-minute timeout. `prepare-staging-database` needs it, and `Report Staging Gate` fails unless its
result is exactly `success` (failure, cancellation, timeout, skip or a missing result all fail the gate) and its fixed-form evidence
passes the publication-time revalidation described below. The result is reported in the check text and the PR comment, outside the
four-row stage table that release evidence parses. The trusted secret scan keeps its own, independent gate.

**What it checks** (each failure has its own code; nothing is skipped):

1. Trusted base: the checkout is the workflow commit and clean; main's own enforcement set equals main's PINS; main's authorization
   register and evidence record are valid (`PROV.TRUSTED_*`, `PROV.AUTHORIZATION_REGISTER_INVALID`, `PROV.EVIDENCE_INVALID`).
2. Protected enforcement integrity: the candidate's set (main's definition, computed from its objects), its ROOT_FILES, and every
   `.gitattributes` that could apply to them (the repository root's and each ancestor directory's: attributes such as
   `working-tree-encoding` or `ident` change the bytes a checkout writes) equal main's PINS and main's copies. These make the set
   unverifiable (`PROV.CANDIDATE_SET_UNVERIFIABLE`, never authorizable): a link, submodule or linked directory; an oversized file; an
   unfollowable import; a changed file of any extension beyond the walk bounds (256 KiB; a quote/semicolon-free run over 8,192
   characters; an `import(` not closed within 8,192 characters; more than 2 MiB of changed files in total); a path that differs from a
   member or member directory only by case (including Unicode case mappings such as `ſ` and `ı`) or ignorable code points, which would
   replace it on a case-insensitive checkout; and any Windows 8.3 short-name component anywhere in the tree (`CLAUDE~1`), which an NTFS
   volume with short names can resolve to a member's long path. Every other difference is a protected change.
3. The candidate's own register, its future main copy: it must be present and valid (a malformed register merged to main would block
   every candidate). Every entry it adds, changes or removes is reported in the summary, the check and the PR comment
   (`PT-0003+`, `~`, `-`). An entry it adds or changes must name a pull request numbered lower than the candidate's own
   (`PROV.REGISTER_ENTRY_FOR_FUTURE_PR`), so no PR can pre-authorize a future PR number. A lower number is not proof that the pull
   request exists: the verifier reports the named numbers (`register_pull_requests`) and the publication job looks each one up through
   the GitHub API, failing the gate unless it is an existing pull request of this repository, older than the candidate.
4. Required historical provenance (main's evidence record) along the candidate's own history (`HIST.*`).

**Authorized protected changes: content-bound carry-forward (Option A).** Main's ruleset requires a branch to be up to date before it
merges (`strict_required_status_checks_policy: true`, no bypass actors). So an authorization can never name the head that merges: that
head must contain main, and main contains the authorization (a hash cycle; binding to the exact head looped forever). Instead an entry in
trusted main's `docs/developer-harness-v2/protected-transitions.json` names the pull request and its ORIGINALLY REVIEWED commit X
(`head_sha`), is valid on the run's UTC date (`approved_on <= date <= expires_on`, window at most 31 days) and lists exactly the observed
protected changes (path, `from` = main's LF-normalized SHA-256 or null, `to` = the candidate's or null). A protected change in candidate
H passes only when all of these hold (`ci/carry-forward.mjs`):

1. the entry names H's pull request, is valid today and its change list equals the observed changes exactly (a subset, a superset,
   other content or a stale `from` never matches; a protected file changed on main since the approval changes `from`, so it needs a
   renewed entry) (`PROV.AUTHORIZATION_NOT_VALID_TODAY`, `PROV.AUTHORIZATION_MISMATCH`);
2. H's register equals trusted main's register, so an authorized change never carries register edits
   (`PROV.AUTHORIZED_CANDIDATE_REGISTER_NOT_INHERITED`);
3. trusted main T and X are both ancestors of H: the update is a merge of main INTO the branch. X itself, a rebase or a branch that no
   longer contains X is refused (`PROV.CARRY_FORWARD_NOT_CURRENT_WITH_MAIN`, `PROV.CARRY_FORWARD_REVIEWED_NOT_ANCESTOR`). The history is
   bound as well as the content: the first-parent path from H back to X must consist only of two-parent merges whose second parent is
   main history (at most 32 updates). An extra commit is refused even when it leaves the tree unchanged (an empty commit, a commit and
   its revert, an octopus merge with a discarded parent, a non-main branch merged with `-s ours`)
   (`PROV.CARRY_FORWARD_NOT_AN_UPDATE_MERGE`). Every intermediate update merge M must itself have exactly the tree merge(X, M's main
   parent), computed the same way, so content added in one update and dropped in a later one is refused too (`..._TREE_MISMATCH`). No
   unreviewed commit or content reaches main's history;
4. X and T have exactly one merge base B, proved exact under a bounded history. Candidate and main are fetched by id from the fixed URL
   with `--depth` 64, then 256, then 1024, and every shallow boundary commit must be an ancestor of B, so no hidden commit can be a
   better or second base. Otherwise the proof deepens, and at the last depth it refuses (`PROV.CARRY_FORWARD_MERGE_BASE_UNPROVEN`,
   `..._AMBIGUOUS_MERGE_BASE` for a criss-cross history, `..._NO_MERGE_BASE`);
5. H's COMPLETE tree (every path, mode and byte) equals `git merge-tree --write-tree --merge-base=B X T`. It is computed in a fresh
   private bare repository with an empty attribute source (`--attr-source` and `attr.tree` set to the empty tree; the system
   attributes file ignored; `core.attributesFile` pointed at a path that never exists, so the user's global
   `$XDG_CONFIG_HOME/git/attributes` is ignored too; system/global configuration ignored). So no merge driver, `merge=union`, text or
   other attribute from the candidate, X, main or the runner's configuration can shape the expected result (git 2.42 or newer, otherwise
   `..._GIT_UNSUPPORTED`). A conflict refuses (`..._CONFLICT`), even one a developer checkout resolved silently through an attribute. Any
   content change beyond merge(X, T), including an evil merge, refuses (`..._TREE_MISMATCH`);
6. the trusted commit is still main's tip when the job runs (`PROV.AUTHORIZATION_REGISTER_STALE`).

Nothing is checked out and no candidate code runs; any git failure or missing object refuses. The candidate's own register, pins, tests
and verifier approve nothing. The register is deliberately unpinned (adding an authorization must not itself need one). It takes effect
only once merged to main, and only a human may merge a change to it (see "Automated merges and self-authorization" below).
`approved_by` is a label for the reader: the authority is the owner's human merge of the entry.

Procedure for an owner-approved protected change:

1. Open the implementation PR (implementation commit plus a separate re-pin commit). Its Staging Gate fails with
   `PROV.UNAUTHORIZED_PROTECTED_CHANGE:<path>` for each changed path, and the job summary lists every change with both digests. The
   owner reviews the exact commit X (the PR head at review time) and the digests.
2. A separate register-only PR adds one entry for that pull request and X with exactly those changes (written only on the owner's
   explicit request). Its own Staging Gate validates the register, reports `PT-NNNN+`, and fails unless the named pull request exists and
   is older. The owner merges it by hand.
3. Update the implementation PR by merging `origin/main` into its branch (a plain merge commit, with git's default merge settings) and
   push nothing else. CI and Staging Candidate run for the new head H, or the owner dispatches Staging Candidate with `pr_number` and
   `head_sha` = H.
4. The trusted job proves H = merge(X, main) and passes with `PT-NNNN`, and the publication job revalidates it (below). H's Staging Gate
   is then green while H is up to date with main, so the strict rule allows a normal human merge.
5. If main moves before the merge, merge `origin/main` again and let Staging Candidate verify the new head: the same entry applies while
   it is valid and the observed transition is unchanged. If main changed a protected file meanwhile, `from` no longer matches and a
   renewed entry is required. Any other push, even one outside protected files or one that leaves the tree unchanged, is refused (rule 3
   or 5) and needs a new review and a new entry for the new reviewed commit.
6. Immediately before the manual merge, the owner performs the merge-time freshness check below.
7. Consumption: after the merge, main's PINS equal the entry's `to` digests, so its `from` matches nothing again. A revert or any other
   PR does not match it (other pull request, other transition). Prune expired entries in a later reviewed register-only change: the
   register holds at most 32 entries, and a full or malformed register fails every candidate (fail closed).

**Freshness, revocation and expiry: what is enforced where.**

| Stage | What is checked | Enforced by |
| --- | --- | --- |
| Trusted verification (`trusted-provenance`) | entry on trusted main, valid on the run's date, exact transition, content-bound carry-forward, register inherited, trusted commit = main's tip | the verifier |
| Staging preparation and deployment | nothing further: they run after the trusted job succeeded. "Re-run failed jobs" of a preparation or deploy job reuses that success | (none; see below) |
| Gate publication (`finalize-staging-gate`, re-run whenever any job it needs re-runs) | evidence bound to this candidate, PR and trusted commit; register-named PRs exist and are older; for a used authorization: main's tip still equals the trusted commit, the PR is open with this exact head, and today is inside the window | the publication job, through the GitHub API (read-only `contents` for main's ref and register) |
| Human merge | main must be contained in the head: any main commit after the gate, including a revocation, makes the PR BEHIND and forces a new head and a new Staging Gate | the GitHub ruleset |
| Expiry after publication | NOT enforced: a successful check persists after `expires_on` while main does not move | the owner (manual check below) |

What catches a removed or altered entry at publication is the main-tip check: any register change is a new main commit. The publication
job also reads the register at the trusted commit (`ref` = the workflow commit, which never changes for a run) and compares the entry's
canonical digest (PR, reviewed commit, window, transition) with the verifier's outputs. That comparison binds the published verdict to
the exact entry the verifier used, but it is not a second revocation check.

No additional freshness check was added before privileged staging preparation. The protected files are developer tooling, not staging
runtime, so staging a candidate whose authorization lapsed after verification grants nothing that any other candidate's staging run does
not. The verdict is gated at publication, which always re-runs. Revocation means removing the entry in a reviewed register change merged
to main. It takes effect at the next verification and at publication (main moved), and the strict rule forces a new head and gate
before any merge. It does not stop a deployment already in progress.

**Manual merge-time freshness check (owner; required until a separately verified merge-time mechanism exists).** Immediately before
merging a PR whose Staging Gate names a protected-change authorization `PT-NNNN`, confirm that:

1. the PR is not BEHIND main and its head is the commit the gate reports;
2. the gate text says `Publication-time revalidation: ✅ PT-NNNN still on trusted main…`;
3. the entry is still on current main, unchanged;
4. today's UTC date is inside its window.

If any check fails, re-dispatch Staging Candidate or renew the entry. Machine-enforced merge-time freshness is mandatory before any V3
automated merge authority that could apply to protected changes is activated.

**Automated merges and self-authorization.** The register and the V2 enforcement files are human-only in every enabled automated merge
path:

- **Release Engineer auto-merge:** its risk classifier treats `docs/developer-harness-v2/**` (the register included),
  `docs/developer-harness-v3/**`, any `AGENTS.md`, `graphify-out/**` and `.wolf/**` as `developer-harness-enforcement`, in every path
  alias and in both rename directions, beside the existing `scripts/**` and `.claude/**` rules.
- **Dependency orchestrator:** merges only exact manifest paths, and now checks a rename's previous name too.

No other enabled workflow merges. Before V3 activation, the V3 publisher must be unable to write the register or any enforcement file
and must never create, approve or merge a protected-transition authorization, and every automated merge path must keep the register
human-only, asserted by tests.

Removing a FIXED member or an entry point cannot be authorized in one step: main's definition treats a missing member as
unverifiable. First change the definition in `context/enforcement-set.mjs` (an authorized root-file change), then remove the file.

**Bootstrap and staleness.** Staging Candidate runs main's definition, so a PR that introduces or changes this job cannot run its own
version; it is exercised live only by the next candidate after merge. A branch whose V2 enforcement set differs from main's only
because main moved on (for example, a branch created before this change) fails with protected changes until it merges `origin/main`.

**Operational consequences (fail closed).** A stale branch whose register still holds an entry since pruned on main reports it as
added and fails with `PROV.REGISTER_ENTRY_FOR_FUTURE_PR` when that entry's PR is not older than the branch's own, until the branch merges
`origin/main`. Any edit to the root `.gitattributes` (or one in a directory holding a member) is a protected change needing an
authorization. A legitimately changed member over 256 KiB is unverifiable (the largest pinned file today is 86 KB). The walk bounds
apply to every changed file, including ones the walk never scans (for example an AGENTS.md edit with more than 8,192 characters
without a quote or semicolon, or a register over 256 KiB); such a change cannot be authorized until the bound is changed in a
reviewed root-file change. Any file anywhere in the tree with a Windows 8.3-shaped name component (for example `notes~1.txt`) fails
every candidate; main has none today. Paths whose Unicode case folding expands (`ß`, ligatures) can be refused as collisions.

**Re-run behaviour.** A re-run uses the run's original trusted commit (`github.sha`).

- **"Re-run all jobs"** re-runs the verifier. If main moved (a revocation or anything else), it fails with
  `PROV.AUTHORIZATION_REGISTER_STALE`; if the entry has expired, with `PROV.AUTHORIZATION_NOT_VALID_TODAY`.
- **"Re-run failed jobs"** does NOT re-run a `trusted-provenance` job that already succeeded: its success and outputs are reused.
  The publication job, which re-runs with any failed job, then revalidates the authorization. The gate fails if main moved (which is
  how a removed or changed entry shows), if the window has passed, or if the PR head changed.

A gate already published stays as it is until the next run (see the manual merge-time check).

**Git versions.** The R1 regression test observes automatic maintenance through `maintenance.incremental-repack` (git 2.29 or newer;
CI runs 2.56.1). On an older git its control assertion fails, never passes falsely.

**Limitations (unchanged pre-activation requirements).** Ancestry still trusts git's object store for commit objects (re-hashing the
commit objects along the reviewed lineage is required before V3 activation). Retrieval still depends on GitHub retaining the historical
PR objects (a durable, verified retrieval strategy is required before V3 activation; loss stays fail-closed). The checked set is the V2
enforcement set; workflow files are protected by being taken from main, not by this check.

**Carry-forward limitations and added pre-activation requirements (Option A).**

- A pull request whose merge base with main lies deeper than the last proof depth (1,024 commits from either tip, counting side
  branches) cannot be carried forward. It fails closed until it merges main or the depth is changed in a reviewed root-file change.
- The expected tree comes from the runner's git (merge-ort, git 2.42 or newer). An update merge produced by another git version or
  non-default merge settings that yields a different tree is refused, and is never accepted silently. GitHub's "Update branch" uses
  GitHub's own git: its result is accepted only when it is byte-identical.
- The provenance job's live acceptance on main is still pending. Staging Candidate runs main's definition, so the first live exercise
  happens on the next candidate after this PR merges.
- Before V3 activation:
  - machine-enforced merge-time authorization freshness for any automated merge authority;
  - a V3 publisher that cannot create, approve or merge protected-transition authorizations or write the register or the enforcement
    set;
  - tests proving every automated merge path keeps the register human-only.
