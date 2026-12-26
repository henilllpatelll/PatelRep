# Developer Harness V3 — 85 Pre-signing batch: review results, signed approval for publishing, built-in plugins, P16 and the closure of G-LIFECYCLE-P9

**Status.** Review record, change record and closure record. It takes effect only when the reviewed implementation commit has landed on trusted `main` through the protected procedure (§9),
the owner has applied protected proposal P16, and the owner has re-pinned the dh3 closure through a protected-transition entry (PT-0024). It activates nothing: V2 and DH-01 remain
authoritative, V3 remains **inactive** and `activation.active_actions` stays `[]`. After the change the register holds **43 gates: 25 open, 5 prepared, 12 closed, 1 risk-accepted**, and
live execution stays refused by the 30 gates that are neither closed nor risk-accepted. Historical documents are not rewritten; doc 14 and doc 82 receive the corrections named in §6.

## 1. Scope
1. The results of two reviews that doc 77 §4.6 requires before `G-DELIVERY-AUTHORITY` can close (§3).
2. The changes those reviews asked for: signed approval for publishing (§4.1), protected proposal P16 (§4.3) and isolated tests (§7), and the signing-tool check of §4.4.
3. The built-in plugins of the pinned CLI (§4.2).
4. `G-LIFECYCLE-P9` closed; `G-DELIVERY-AUTHORITY` stays `prepared` (§5).

## 2. Baseline (read 2026-12-24)
Trusted `main` is `0563319950c89ae4aba997e5907f26e4879f9ff3` (merge of PR #344). The register held 25 open, 6 prepared, 11 closed and 1 risk-accepted gates. The owner approved the plan of
this batch, including the closure of `G-LIFECYCLE-P9`, in chat on 2026-12-24 before any code was written.

## 3. Review results
Both are read-only AI reviews in separate contexts at `05633199`. They ran no tests and are not an external audit.

### §3.1 R-57: a security review for every candidate-bound safeguarded action (doc 77 §4.6 item 2)
Result: **COMPLETE WITH CONDITIONS.** At `05633199` ten actions are candidate-bound. For each of them the evaluator adds the security review, and the review found no path around it.
Conditions, all met by this change:
- the credential action and the contract loader follow the same rule (P16, §4.3);
- the rule in the evaluator and the rule in the lifecycle each have an isolated test and a permanent mutation (§7).

Limit: the review did not establish by itself that two list checks in `orchestrator/delivery/eligibility.mjs` are covered by tests. They are a second check behind the evaluator.

### §3.2 R31r1: the semantic security review (doc 77 §4.6 item 3)
Result: **PASS WITH CONDITIONS.** No high or medium finding in R31r1. Nothing was loosened, and no bypass was found. Conditions:
1. This record states what the check compares. **The repository, branch and pull request in `delivery_target` are compared with facts the controller wrote.** `G-ISSUER-INDEPENDENT-FACTS`
   stays open for that reason. The independent anchors are the signed evidence bound to the exact commit and tree, and the brokers' own check of that evidence (doc 84 §5 and §4.1 here).
2. Four rules that already held get isolated tests: the head comparison in the validator, the repository clause of the candidate, a repository name that differs only in case, and a
   mark-ready intent whose candidate moved. Done (§7).
3. A signed contract without the `delivery_target` check must not load. Done by P16 (§4.3), so the policy-bootstrap ceremony cannot pin such a contract.

## 4. Changes

### §4.1 Signed approval for publishing
Before this change the publisher broker verified signed approval only for marking a pull request ready (doc 84 §5). Now it also verifies it before it creates or moves a `dh3/*` branch:
- it needs exactly one envelope each of test results, independent review and security review, passing and current under the broker's own signed policy;
- the three must agree on one task, fencing token, base, commit, tree and patch, and the branch must be the one that belongs to the signed task;
- "current" means not expired and signed under the policy revision the broker holds; the limits of this are in §8;
- the branch name of a task is one-to-one with its id, so an approval signed for one task fits only that task's branch;
- the broker reads the commit and its tree from GitHub itself; a commit GitHub does not hold is refused before any write;
- the two reviews must come from different sessions.

Pull requests are opened as drafts only, at the broker and in the controller. Reconciliation of a mark-ready effect also compares the approved head: another head is a conflict, neither success nor absence.

### §4.2 Built-in plugins of the pinned CLI
Observed on 2026-12-24: in the worker, the pinned CLI 2.1.331 lists five built-in plugins in its init event although none is installed. The subscription probe expected none and refused
the session (fail closed). What each one does was read from the pinned package; the package was not run for this.
| Built-in plugin | Purpose | Decision |
|---|---|---|
| `cc-plugin-sec-default` | keeps installed plugins away from managed policy | allowed |
| `cc-plugin-privacy` | refuses to send the account email as an identity | allowed |
| `cc-plugin-agents-md` | loads `AGENTS.md` as instructions | off |
| `cc-plugin-telemetry` | lets plugins log events to the provider | off |
| `cc-plugin-plugin-authoring` | a help skill | off |

- The root-owned managed settings turn the last three off (`runtime/launcher.mjs MANAGED_SETTINGS`).
- One exact allowlist per CLI version (`runtime/session-telemetry.mjs CLI_BUILTIN_PLUGINS`) holds the two guards. Name and source must match, and no entry may repeat. A version without a row
  allows no plugin, so a CLI upgrade needs a review of this table first.
- The probe and every work or review session use the same check, and no caller can leave it out. Any other plugin ends the session.
- **Not proven yet:** that the setting takes effect inside the worker. The next probe proves it; if it does not, the session is refused.
  *Added 2026-12-25:* the probe of that day (doc 86 §5.2) listed exactly the two allowed plugins, so the setting takes effect inside the worker.
- A real session may list another built-in plugin than the probe did. That is refused too and needs a review of the row.

### §4.3 Protected proposal P16
`proposals/P16-d39-review-remediation-r57-r31r1.patch`, sha256 `b8e94337cb266b47e0fb51dcd8f06bf202f40852ccb2a9ecfd38215b52e7e408`. It touches `authority-contract.json`,
`authority/contract.mjs` and `authority/policy-version.mjs`. Only the owner applies it, byte for byte. It only tightens:
- `access_credential` is candidate-bound, so every credential scope needs the security review of the exact candidate. A security review is valid for at most 24 hours, so a credential for an
  older candidate needs a fresh one; production recovery already had this rule. The V2 rollback does not use this contract and is not affected;
- a safeguarded action loads only when it is candidate-bound or names the security review. One action is exempt by name, `start_bypass_permissions_session`, because no candidate exists yet;
  it must keep its isolation check and its isolation attestation;
- each of the seven delivery actions the evaluator defines target fields for must check its `delivery_target`. This is wider than the approved plan, which named only publishing and marking ready;
- the thirteen actions that are safeguarded today may be prohibited but never declared `allowed`. An allowed action takes no evidence, so the rules above would not reach it, and a first policy
  has no parent that would show the change. The independent review asked for this rule; the patch was cut again before anyone applied it;
- a new safeguarded action that is not candidate-bound counts as a weakening of the policy, so it needs the owner ceremony.

`authority/policy-version.mjs` joins the pinned authority-state files. Until P16 is applied the V3 suites refuse to run on this change.

### §4.4 The first signed policy is the reviewed contract
The owner's signing tool (`ops/owner-signer/policy-cli.mjs`) compares a first policy with the reviewed `authority-contract.json` that ships with it. The two must be equal in every field; only the
owner's own fields may be added (`owner_root_of_trust`, `owner_actions`, `live_authority`). Any other difference is refused before the private key is read. The same rule holds when the owner root
changes, so anything the owner approved only in a signed policy must reach the merged contract before a root change. Under the same root a later policy is compared with its parent, as before.
The tool shows the sha256 of the reviewed contract it used. The content of the owner's own fields and the
trusted keys is checked for form only; the owner reviews it. A signing kit must be rebuilt from the merged commit.

## 5. Gate dispositions
Closing a gate here means that its recorded requirement is met by reviewed code and verified evidence. It never means that a residual is closed, a live component exists, or anything is active.

### §5.1 G-LIFECYCLE-P9
Requirement: a verified completion edge for a merged change that needs no production release, integrated in the protected lifecycle and re-pinned.
Verified on trusted `main` `05633199` by reading the code, which this change does not touch:
- `task-lifecycle.json` declares one edge, only from `merged`, only to `completed`, only with the reason `NO_RELEASE_REQUIRED`.
- `lifecycle/lifecycle.mjs` refuses to complete a production-required task directly from `merged` in any other way, and refuses that reason anywhere else.
- `orchestrator/release/release-controller.mjs` takes the edge only on a verified no-release decision for the merged commit. A decision that a release is required never completes a
  production-required task.
- The ledger trigger `no_false_completion` refuses the event when no such decision is recorded.
- Tests: the no-release outcomes in `d37-release`, the authority boundaries (1), (2) and (3) in `d37-rem-f3-decision-atomicity`, and the P9 invariant in `d39r2-release-operations`. They run in
  the Release Workflow Contract job of CI run 51657745197 on `05633199` (success).

P9 was integrated by PR #291 (doc 76, PT-0004) with the owner re-pin. The owner decided the closure in chat on 2026-12-24.
**Residuals kept open:** `G-REMOTE-READER`, `P9-TRIGGER-ROW-ONLY`.
- G-REMOTE-READER: no live reader signs the release decision yet; every decision so far comes from the simulated reader.
- P9-TRIGGER-ROW-ONLY: the ledger trigger checks that a no-release decision is recorded for the task. It checks neither the signature nor that the decision names the merged commit. The controller
  checks both.

**Disposition: CLOSED**

### §5.2 G-DELIVERY-AUTHORITY
Items 2 and 3 of doc 77 §4.6 are done (§3) once P16 is applied and re-pinned. Item 1 is not: the policy-bootstrap pin exists only after the owner root-of-trust ceremony (`G-ISSUER-KEYS`).
Only the text of the owner step changes. No delivery action is active.
**Disposition: RETAINED `prepared`**

## 6. Corrections in other documents
- Doc 14: the row on plugins in init, decision 4 and decision 6 now name the built-in plugins and point here.
- Doc 82 §4: the owner's host run on `c1f1cb68` of 2026-12-24 is added.

## 7. Verification
- New isolated tests cover the rules of §3 and §4, with 35 permanent mutations, M839 to M873. Each one was detected.
- The complete V3 suite passed on `69927bcc`, before P16 was added: 1770 of 1770.
- With P16, the suite can run on this branch only after the owner has applied the patch. It was therefore run in a disposable clone with P16 and this record applied: 1776 of 1779 passed. The three
  failures belong to that setting: the owner re-pin is still missing (`d37-authority`), and two tests refuse a ledger outside the temporary directory, while the clone itself lies inside it. The complete
  run on the branch after the owner steps (§9) replaces this result.
- One test runs the publisher's real verifier on the envelopes the controller really sends, under one signed test policy. Under the next signed policy, with the same contract and keys, the
  same envelopes are refused.
- The first independent review asked for three changes and some corrections of this record; all are made. The second one confirmed them and asked for the check of §4.4, which is made too. The
  review of the complete change is recorded in the pull request.

## 8. Limits and open work (recorded, not closed here)
- At the publisher broker, the environment id, the base and the fencing token are signed values that the broker cannot check independently.
- The limits of doc 84 §7 also hold for publishing: an approval is not single-use, and the broker does not see a negative review that is issued later. An approval ends when its envelopes expire, at
  most 24 hours after they were issued.
- The broker checks that the two reviews differ, not that a reviewer is independent of the author (`G-ISSUER-INDEPENDENT-FACTS`).
- Opening a draft, updating its metadata and re-running failed jobs carry no signed approval at the broker. The controller authorizes them.
- **Open work before publishing can be activated:** nothing uploads the Git objects of a candidate to GitHub. The broker only points a branch at a commit GitHub already holds, and refuses otherwise.
- The limits of doc 84 §7 stay as they are.

30 gates stay open or prepared, together with the root-of-trust ceremony, the GitHub Apps, the issuer accounts and the owner login.

## 9. Publication procedure
The order of doc 84 §9, with two additions: implementation PR (draft) → independent review → **the owner applies P16** and re-pins from the reviewed commit inside that PR → the complete V3 suite
on the branch → a register-only PR adds PT-0024 with the exact digests → the owner merges PT-0024 → an ordinary merge of `origin/main` into the implementation PR → fresh CI Gate and Staging Gate
on its exact head → the owner merges it → installation of the new pin → **`dh3 provision`** → one `verify-isolation` run → the owner's extra-usage attestation and the subscription probe.
The provision step is new because the managed settings changed: until then the worker holds the old ones and the preflight refuses. The provision keeps the login disk. *Added 2026-12-25:* `verify-isolation` refuses to run while
the worker holds a real login, so the login disk is set aside before the provision and put back after the isolation run (doc 82 §4). Until PT-0024 is on trusted
`main`, Staging is expected to refuse the re-pinned PR. Observed results are recorded only once observed (UNOBSERVED at writing).
