# Developer Harness V3 — 84 Owner risk decisions of 2026-12-24 and signed approval at the brokers

**Status.** Decision record and change record. It takes effect only when the reviewed implementation commit has landed on trusted `main` through the protected procedure (§9) and the
owner has re-pinned the dh3 closure through a protected-transition entry (PT-0023). It activates nothing: V2 and DH-01 remain authoritative, V3 remains **inactive** and
`activation.active_actions` stays `[]`. After the change the register holds **43 gates: 25 open, 6 prepared, 11 closed, 1 risk-accepted**, and live execution stays refused by the 31
gates that are neither closed nor risk-accepted. Historical documents are not rewritten; this record replaces one statement (doc 81 §7, first row: `G-RESIDUALS` waits for the provider's reply).

## 1. Scope
1. `G-PROVIDER-AUTH`: the owner's risk acceptance is recorded with a new status (§3).
2. `G-RESIDUALS`: closed by owner acceptance (§4).
3. The merger and publisher brokers verify signed approval themselves (§5).
4. Owner steps that no longer matched the code are corrected, and the doc 81 conditions are attached to gates (§6).

## 2. Baseline (read 2026-12-24)
Trusted `main` is `60f171232fcd45c92020c6cec6e9af997655409e` (merge of PR #336). The register held 27 open, 6 prepared and 10 closed gates. The owner decisions were made in chat on
2026-12-24. The implementation plan was reviewed independently before any code was written (GO WITH CONDITIONS; the conditions are part of §3 to §7).

## 3. Provider authorization

### §3 G-PROVIDER-AUTH
Requirement: an independent decision that the exact architecture is permitted. **It is not met.** The provider was asked and has not answered; the owner no longer waits for the answer.
The exact statement the owner approved:

> The provider has not authorized this use. On 2026-12-24 the owner accepted the risk of proceeding on their own subscription. The acceptance covers one session at a time with the unmodified official program, and is reconsidered if the provider objects or restricts the account.

Implementation: the status `risk_accepted` with a `risk_acceptance` binding that states `provider_authorization: false`. One function, `gateSatisfied` (`orchestrator/activation-gates.mjs`),
decides whether a gate still blocks live execution. It is an allowlist: a gate is satisfied when it is closed, or when it is this one gate with the complete binding. A missing, extra or
changed field leaves the gate open, and no other gate can use the status. The operator views count it separately from closed gates, and the trust projection still accepts only closed gates
as independent verification. The gate's owner step is unchanged. Doc 20 stays the record of the terms and the uncertainty.
Residual carried: V3-T18. The concurrency limits that keep one session at a time stay at 1 (`G-PARALLEL-REASONING` stays open).
**Disposition: RISK ACCEPTED (not closed, not authorized)**

## 4. Residual risks

### §4.1 G-RESIDUALS
Requirement: accept or close each named residual in a reviewed decision. The owner accepted both on 2026-12-24. They are **accepted, not mitigated**: nothing in this change reduces them.
- Same-destination exfiltration (doc 03, V3-T16): allow-listed provider hosts accept uploads, and egress filtering cannot tell a legitimate request from data leaving through the same host.
- Guest-relayed facts (doc 03, doc 17 §2.2 S4): facts that arrive through the worker guest can be false if the worker is compromised.
The controls that remain are the exact host allow-list, port 443 only, SNI equal to the CONNECT host, host-side resolution, `ptrace_scope=2`, short exposure, the owner's ability to revoke the
login, and the rule that guest-relayed facts are defence in depth and never proof. `G-CRED-ISOLATION`, `G-OWNER-AUTH` and `G-ISSUER-INDEPENDENT-FACTS` are separate gates and stay open.
**Residuals kept open:** `V3-T16`, `R-GUEST-RELAYED-FACTS`.
**Disposition: CLOSED**

## 5. Signed approval at the brokers
Before this change the controller checked the evidence for a merge and for marking a pull request ready; the broker accounts checked the request, the pull request and the controller generation.
Now each broker also verifies the signed evidence itself (`orchestrator/delivery/approval.mjs`):
- The publisher and merger handlers are built only with a verifier, and a verifier exists only under a policy loaded and authenticated as the signed live policy. Without it the broker does not start.
- A merge needs exactly one envelope each of delivery verification, independent review, security review, CI gate and staging gate. Marking ready needs independent review, security review and
  CI gate. A missing, duplicate, extra or unknown envelope refuses.
- Every envelope must be authentic, fresh, passing, without an unresolved high or critical finding, and bound to the repository, policy revision, task, fencing token, base, head and tree.
- The delivery package must carry the reader's signature, must not be a simulation, must name this pull request, branch, head and tree, and must name each envelope by id and digest. The
  delivery verification must be the one issued for exactly that package.
- The broker reads the pull request, the head tree and `main` from GitHub itself. For a merge the package base must be the current `main`; for marking ready the package's own base is used.
- The two reviews must come from different sessions.
- At the broker every refusal happens before the effect. The controller does not rely on that: a refusal that reaches it after the dispatch linearization point is recorded as uncertain and
  settled by reconciliation from authenticated reads.
- The controller builds and bounds the arguments (64 KB) before anything is marked dispatched, and again after reauthorization. A request that cannot be built is never sent and never recorded
  as uncertain; it counts against a retry budget, and the task is suspended when the budget is used up.
- Envelopes travel in the arguments only, never in the recorded intent parameters.
No protected authority file changes. No broker process is deployed: the service entry that loads the signed policy for a broker is separate work.

## 6. Owner steps corrected
Text only; no status changes. Each text was compared with trusted `main` first.
| Gate | Correction |
|---|---|
| `G-ISSUER-KEYS` | P14 is integrated; doc 81 C-4 attached |
| `G-ISSUER-ACCOUNTS` | P14 is integrated; doc 81 C-3 attached |
| `G-DELIVERY-AUTHORITY` | P7 and R31r1 are integrated; the three items of doc 77 §4.6 remain, including the semantic review of R31r1 |
| `G-OWNER-ACTION-EVIDENCE` | the evidence type and identity exist; the real key, the channel and the review remain |
| `G-PUBLISHER-CREDENTIAL`, `G-MERGER-CREDENTIAL` | the owner decision of 2026-12-20 (one App per role) |
| `G-RELEASER-CREDENTIAL`, `G-RECOVERY-CREDENTIAL` | the same decision; doc 81 C-1 attached |
| `G-DERIVED-TASK-AUTHORITY` | the owner decision of 2026-12-20 (off for first activation) |
| `G-CONTROLLER-EXCLUSION` | the helper and the policy-bound exclusion exist; doc 82 §7 lists what remains |
| `G-BYPASS-ACTIVATION`, `G-LEDGER-FRESHNESS-WITNESS` | F-1 (doc 81 §4) and doc 81 C-2 attached |

A test requires that closing a gate with an attached condition disposes of that condition by name. The staging and production dispatch transports are deliberately not written: the brokers
refuse those operations, and a human must author and review them.

## 7. Limits of the broker check (recorded, not closed here)
- `main` can move between the broker's read and GitHub's merge. The strict ruleset on `main` is what refuses such a merge.
- GitHub offers no head precondition for marking a pull request ready.
- The broker keeps no record of used approvals. Single use stays with the controller's ledger and the generation fence.
- A negative review issued after the package is not visible to the broker. For a merge that lasts until the delivery verification expires (at most one hour); for marking ready, which needs no
  delivery verification, until the named envelopes expire (reviews at most 24 hours, CI gate at most 12 hours).
- A broker refusal that is reconciled as absent can end in a suspension that needs the owner, for example when evidence expires in between. That is fail closed, not a lost task.
- The early build check runs before the evaluator. If the authority for an intent was withdrawn in the meantime and its request also cannot be built, the task is suspended with the build
  reason instead of the authority reason. Nothing is sent.
- If evidence is invalidated between the two builds of a retry, the intent returns to `intended` and its next send is not counted as a retry. That send is fully reauthorized; for a merge the
  new package has a new intent, and marking ready twice changes nothing.
- The broker does not prove that a reviewer is independent of the author; it checks only that the two reviews differ. That stays with `G-ISSUER-INDEPENDENT-FACTS`.
- The delivery verifier marks every package it issues today as simulated, so a live broker refuses them. The live issuance has to state its real provenance before a live merge is possible
  (`G-REMOTE-READER`).

## 8. What stays open
31 gates, the root-of-trust ceremony, the GitHub Apps, the issuer accounts and the owner login. Closing or accepting a gate here never activates anything.

## 9. Publication procedure
The order used since PR #325 (not the separate re-pin PR of doc 80 §8): implementation PR (draft) → independent review → the owner re-pins from the reviewed commit inside that PR → a
register-only PR adds PT-0023 with the exact digests → the owner merges PT-0023 → an ordinary merge of `origin/main` into the implementation PR → fresh CI Gate and Staging Gate on its exact
head → the owner merges it → installation of the new pin → one `verify-isolation` run. The installation comes before the signing ceremony, because the signed live policy pins the installed
code. Until PT-0023 is on trusted `main`, Staging is expected to refuse the re-pinned PR. Observed results are recorded only once observed (UNOBSERVED at writing).
