# 94. Milestone activation controls (package 1 of Milestone 1)

Status: code and tests on this branch; NOT installed, NOT pinned. No activation record exists and no gate waits for acceptance, so no milestone is active. V2 and DH-01 remain authoritative and V3 stays **INACTIVE**.
This document activates nothing, closes no gate and authorizes no action. The ceiling (section 3, D2) is raised only by a reviewed change of pinned code, and a milestone becomes active only with the owner's signed record as well.
The result of the independent security review belongs in the pull request. Paths are below `scripts/developer-harness-v3/`.

## 1. Problem
- V3 is built in three milestones. Milestone 1 (M1) goes from a prompt to a verified staging preview and a Telegram message. Milestone 2 (M2) merges after the owner accepted the result. Milestone 3 (M3) releases to
  production after the owner authorized it.
- Until now live execution needed ALL gates of the register closed. So M1 could not be activated alone.
- That one rule also kept merge, release and rollback off. Once M1 can be active, they need refusals of their own.
- Only the controller side asked the register. The services in the other accounts did not ask it at all.
- No gate named the two owner checkpoints (acceptance before a merge, authorization before production).

## 2. The table
`orchestrator/milestones.mjs` is a pure module without imports. `MILESTONES` = M1, M2, M3; `MILESTONE_CEILING = 'M1'`. Every item has exactly one class. An item without a class, a class without an item, or a double entry
refuses everything.

**Gates.** The register had 43 gates and has 47 now. The four new ones are `open`. No existing gate changed its status: 16 are satisfied (15 closed, 1 risk-accepted), 31 are not (26 open, 5 prepared).

| Class | Gates |
|---|---|
| M1 (33) | the 16 satisfied ones; G-WORKER-ACCOUNT, G-ISSUER-KEYS, G-ISSUER-ACCOUNTS, G-ISSUER-INDEPENDENT-FACTS, G-ATTESTATION, G-INTENT-EVALUATOR, G-LIVE-ADAPTER, G-LIVE-RECOVERY-ADAPTERS, G-DELIVERY-AUTHORITY, G-REMOTE-READER, G-PUBLISHER-CREDENTIAL, G-CONTROLLER-EXCLUSION, G-OWNER-SIGNER-IDENTITY, G-TELEGRAM-LIVE, G-BYPASS-ACTIVATION, G-OWNER-ACTION-EVIDENCE, **G-RESTORE-SEAL-BOUNDARY (new)** |
| M2 (4) | G-MERGER-CREDENTIAL, G-MERGE-STRATEGY-VERIFIED, G-MERGE-RELEASE-AUTHORITY, **G-OWNER-ACCEPTANCE-CHECKPOINT (new)** |
| M3 (7) | G-RELEASE-WORKFLOW-V3-MODE, G-RELEASER-CREDENTIAL, G-RECOVERY-CREDENTIAL, G-PRODUCTION-READER, G-DERIVED-TASK-AUTHORITY, **G-RELEASE-RECOVERY-AUTHORITY (new)**, **G-PRODUCTION-AUTHORIZATION-CHECKPOINT (new)** |
| capability (3) | G-UNATTENDED-LONG-WAIT, G-LEDGER-FRESHNESS-WITNESS, G-PARALLEL-REASONING |

A capability gate never holds up a milestone. Its capability stays refused by a check of its own while the gate is open. Today:
- G-LEDGER-FRESHNESS-WITNESS: `restore_backup` is refused by its own gate check (see the relaxation below).
- G-PARALLEL-REASONING: the resource governor admits one reasoning session at a time (`runtime/resource-governor.mjs`), whatever the number of slots in the ledger.
- G-UNATTENDED-LONG-WAIT: no live adapter offers a new billing fact, and the engine takes one only from a simulated adapter (`orchestrator/engine.mjs`, `reverifyBilling`), so with a live adapter a stale billing fact stays a wait until the owner supplies a new one.
- A test that ties these limits to the two gates is planned.

**Everything else**

| Kind | M1 | M2 | M3 |
|---|---|---|---|
| Roles (18) | the supervisors of worker and review, delivery_verifier, publisher, notifier, controller, acceptance_client, the eight issuer roles | merge | production_release, production_recovery |
| Contract actions | every `allowed` action, start_bypass_permissions_session, publish_candidate_branch, open_draft_pull_request, update_pull_request_metadata, mark_pull_request_ready, rerun_ci_jobs, dispatch_staging_candidate, verify_delivery_eligibility | merge_pull_request | production_release, production_recovery |
| `access_credential`, by identity (enforced through the role table and `policyCeilingProblems`) | trusted_publisher, delivery_verifier | merger | production_releaser, recovery |
| Evidence types | all others | merge_receipt | release_decision, release_admission, release_receipt, recovery_admission, recovery_receipt, production_verification |
| Signed documents | none | merge receipt | the six of release and recovery |
| Issuer operations | all others | issue_merge_receipt, observe_merge_strategy | issue_release_decision, issue_release_admission, issue_release_receipt, issue_production_verification, issue_recovery_admission, issue_recovery_receipt, observe_production, observe_merge_order |
| Ports (18) | 14 ports | merger | releaser, recovery, production_reader |

- `promote_policy` and the evidence type policy_promotion_approval belong to the owner only. This code refuses them under every ceiling. `prohibited` actions stay prohibited and have no class.
- `release_range` is an M1 port. Its operation read_main is M1; read_commits is M3 and is refused when it is called.
- An operation is never below the milestone of its port's gates or of its port's role. A test checks this.
- The releaser and recovery ports need both G-MERGE-RELEASE-AUTHORITY and G-RELEASE-RECOVERY-AUTHORITY.
- **One deliberate relaxation:** `backup_restore` has gates per operation now. create_backup and verify_backup need G-CONTROLLER-EXCLUSION. restore_backup also needs G-LEDGER-FRESHNESS-WITNESS, which the whole port needed
  before. A backup that nobody may restore gives no power.

## 3. Decisions
**D1. Milestones build on each other.** M2 also needs a current M1 record. M3 needs all three.

**D2. The ceiling.** Code with the ceiling M1 refuses everything classed above it, whatever the register, the policy or a record says. Raising it is a reviewed change of pinned code: owner re-pin, register entry, new signed
policy. No option, configuration or record raises it.

**D3. One place decides.** `orchestrator/milestone-state.mjs` joins the register, the table and the record.
- `gateSatisfiedUnder(gate, source)`: `closed` and `risk_accepted` count as before. The new status `awaiting_acceptance` counts only while a current record of the gate's own milestone names the gate. `open` and `prepared` never count.
- `milestoneActive(milestone, source)` is true only when the milestone is at or below the ceiling, it and every milestone below it have a current record, and all their gates are satisfied.
- The record must name EXACTLY the gates of its milestone that wait for acceptance. One missing or one extra refuses.
- The enforcing callers and the displays use this module. `liveExecutionAllowed` keeps its old meaning (every gate) for existing tests and decides nothing any more.

**D4. The activation record.** The owner root signs it (Ed25519) in a signing domain of its own. It is one canonical text of at most 32 KiB with exactly these keys:
`schema, version, record_id, sequence, effect, milestone, root_fingerprint, policy_revision, policy_sequence, runtime_closure, transport_pins_digest, helper_pins_digest, gates, not_before, not_after`.
- `effect` is `activate` or `deactivate`. A deactivation names no gates. A record for a milestone above the ceiling is refused.
- The record is void with another root, policy, closure or pin set. `not_after` is at most the end of the policy.
- Each entry of `gates` has `gate, evidence_kind, evidence_digest, review_digest`. `evidence_kind` is `acceptance_run` exactly for the gates that have an acceptance scope, else `owner_ceremony` or `review`.
- At run time the two digests are checked for their form only. They are pointers for an audit. The planned signing tool must refuse unless both files exist, match and say pass.
- A record is a bridge. At the next re-pin the gate becomes `closed` with its closure binding.
- **Place:** beside the installed owner root, one file per milestone, under the same rules: a fixed path that no caller chooses, no reparse point, owner and rights of the whole chain for administrators only, one bounded read.
- **Age:** `lib/activation-store.mjs` serves a text for at most 30 seconds, measured on the monotonic clock and the wall clock. Then the place and the content are checked again. `not_after` is judged by the clock on every question.
- **Services** read in a worker thread (`lib/activation-read-thread.mjs`), so the check does not stop their event loop. They read again from 20 seconds on. Without a young text the answer is "not active". Nobody waits longer than 10 seconds for one read: then, after one more turn of the event loop, the read counts as unreadable and its thread is told to end. When the event loop was blocked at the 10 seconds, an answer that is already there still counts (its age counts from before the read), and a read that was answered in the meantime is left alone. The 10 seconds hold while the event loop runs: a blocked loop adds the length of the block, and a question can wait for a second read, once, when the text of the first read is already older than 30 seconds when it is taken (the age of a text counts from the start of its read: a block of more than 30 seconds can cause this, and a block of just over 20 seconds when the read itself was slow, nearly 10 seconds; a text older than 30 seconds is never served). A thread that is busy with the rights check ends only when that check returns, so a new read starts only when the old one is over, and an answer that arrives after the 10 seconds is discarded.
- A read that failed by itself does not replace a text that is still young. A definite answer (no file, wrong rights) counts at once.
- **Order:** every account keeps the highest sequence it accepted, per root and milestone, in its own state file. A lower sequence is refused, and so is the same sequence with another content. Only a fully verified record
  can raise it. A missing state file is a first start; a corrupt one refuses.
- **Turning off:** the way to withdraw is a `deactivate` record with a higher sequence. Deleting the file stops the milestone only for the moment: a copy of the record that is put back stays valid until `not_after`.
- **Residual:** an administrator can put an old file back where no consumer has seen a newer one. Administrators are trusted throughout V3.

**D5. A branded object, not an option.** `orchestrator/live/activation-record.mjs` verifies the text against the signed policy and the trust root and gives out a branded SOURCE. The source asks the store, the verification and
the clock again on every call. The clock is taken when the module is loaded and is never handed in. A source under a test root is never an installed one, so a test record never gives a real port admission.

**D6. Refusals that do not trust each other.** As built:

| Place | Process | Refuses |
|---|---|---|
| `orchestrator/live/adapter-ports.mjs` | controller | every call whose milestone is not active; making a port above the ceiling; an assembly that has a port above it or misses one within it |
| `orchestrator/live/live-assembly.mjs`, `reviewed-transports.mjs`, `transports/registry.mjs` | controller | ports, roles, custody and transports come from one list, the ports within the ceiling. A transport above it is refused by name. The module of such a port is hashed against its pin but never loaded |
| `orchestrator/live/effect-transport.mjs` | controller | a route above the ceiling, before any port is touched. The refusal does not claim "not sent", so the intent stays uncertain |
| `orchestrator/effects/effect-gate.mjs` | controller | an effect whose milestone is not active, and an action above the ceiling, which it names (`MILESTONE.ABOVE_CEILING`). This refusal is a proven non-dispatch |
| `orchestrator/engine.mjs`, `orchestrator/scheduler.mjs`, `orchestrator/live/live-launcher.mjs` | controller | a start without an active M1. The engine asks again before every tick and admission, the scheduler before every round, and both ask again before a failure is charged |
| `transports/service-common.mjs` | supervisors, reader, acceptance program | a role above the ceiling, before the policy is read. The notifier and the issuer processes do not ask for their role by themselves: all their roles belong to M1. Every account service and every issuer process has its own guard (the next two rows); the acceptance surface has the owner-signed grants instead (see below) |
| `transports/activation-guard.mjs`, `transports/account-service.mjs` | each service account | every request while the milestone is not active, from its own read of the record (see below). A service takes only an admission made by the guard |
| `orchestrator/issuer/issuer-main.mjs`, `orchestrator/issuer/ipc.mjs` | each issuer account | every signing operation (not `status`, which signs nothing) while the milestone of the operation is not active, and every operation above the ceiling, an unknown name included. The issuer reads the record itself, under the policy it just accepted, with an order state file of its own (`activation_state_file`, never the policy state file). Nothing is signed or stored on a refusal |
| `transports/acceptance-scope.mjs` | acceptance service, its client, grant signing tool | a grant or request for a gate above the ceiling. No call is used up |
| `transports/github/broker-handlers.mjs` | service account | building handlers for a role above the ceiling or an unknown one. No service serves these handlers yet |
| `transports/github/app-token.mjs` | service account | making a token provider for a role above the ceiling (`MILESTONE.ABOVE_CEILING`, certain), before the key file, the installation or the network is looked at. An unknown role keeps its own refusal. The table of permissions per role keeps all five entries: it is the reviewed list of what a later milestone may ask for |
| `orchestrator/issuer/delivery-issuer.mjs` | the delivery issuer (the reader's issuer) | four separate questions: the operation (also one that only signs an observation), the evidence type, the document, and the action of an observed intent |
| `orchestrator/live/policy-authority.mjs`, `infra/policy-bundle.mjs`, `ops/owner-signer/policy-cli.mjs` | every consumer, bundle builder, signing device | a policy that provisions a role above the ceiling, enables an action above it, or turns derived tasks on. The consumer applies this to every policy that is not under a test root, and to a test root only when asked |

- **A service** asks the ceiling first, without reading, and then the milestone. It asks before the generation fence and again every 5 seconds while a handler runs. Refused before the start is certain: nothing ran and nothing
  was stored. When the record ends during the work, the handler is aborted and its answer is replaced by an error that is not certain. Stop operations have no exception.
- A service starts without a record and then refuses every operation of the controller. An issuer does the same: it reads the record once before it reports ready, whatever the answer, and then refuses every signing operation while answering `status`. If it cannot decide in time (the first read takes seconds) it answers `ACTIVATION.UNAVAILABLE`, nothing is signed, and the controller asks once more for that answer and no other. Before it serves, an issuer also checks its own runtime (Node, executable, options, environment and code closure) against the runtime pin of the policy, like the services, and refuses with `ISSUER.RUNTIME_REFUSED` otherwise.
- **The acceptance surface** needs no activation record, because it runs under its own owner-signed grants. The ceiling holds there too: today only grants for M1 gates are possible.
- **A stopped test run** is reported as aborted, never as passed or failed.
- **When a record ends during a task**, the task waits with the reason `ACTIVATION.NOT_ACTIVE`. The end itself charges and judges nothing and hands nothing to the owner. The worker VM is stopped by the supervisor's own watch (section 8). The task goes on when the milestone is active again only if its work was saved; work that was not saved waits for the owner's release. Each stop costs one of the starts of the task at this supervisor (3 for each task as long as the process runs), and nothing refunds it. When they are used up, the start is refused with `WORKER.START_BUDGET_EXHAUSTED`, and the controller treats that like any other failure of a worker.
- The simulation still exercises merge, release and recovery. It brings its own ceiling (`orchestrator/sim/sim-issuer.mjs`); a static test refuses any other user of it. That test leaves out the tests and the simulation programs (`ops/sim`).
- Only `app-token.mjs` makes an installation token request or names the App JWT function, and only the reader's assembly calls the provider, for a role within the ceiling. A static test checks this, with the same exclusions.

**D7.** This decision concerns the publisher's rights on GitHub. It is kept outside this public copy and changes none of the refusals above.

**D8. The good end of M1 (planned, not built).** A task whose candidate passed staging waits as `READY_FOR_OWNER`: no failure, no suspension, no repeated question. The owner merges by hand. An observation of that merge ends the task.

## 4. Where the contract sets limits
1. The protected contract requires pins for exactly all 18 ports. So an M1 policy still pins the transports of merge and production. A pin is only the digest of a module and gives no permission. Provisioning those roles is refused.
2. The contract names the issuers of M2 and M3 evidence in every policy. So the issuer refuses by type, whatever the policy says.
3. What a contract only declares (actions, evidence types, pins) is allowed. What it provisions or enables is judged.

## 5. Needed before M1 can be activated, not in this package
- **P-1.** No signed policy can enable an M1 action today: `activation.active_actions` is empty in the committed contract, and the signing tool accepts no difference there. The committed contract stays empty. Package 6 is
  planned to let the owner sign exactly the fixed list of M1 actions, shown before the signature, and nothing else.
- The tool that signs an activation record does not exist yet (package 6).
- An acceptance scope exists for seven gates, five of them M1: G-REMOTE-READER, G-LIVE-ADAPTER, G-LIVE-RECOVERY-ADAPTERS, G-TELEGRAM-LIVE and G-INTENT-EVALUATOR. Package 6 must say for every other M1 gate which evidence closes it.
- A record is bound to its policy and ends with it. When earlier evidence may be used again for an unchanged closure is not decided.
- Before the re-pin that precedes the signature, every M1 gate must be `closed`, `risk_accepted` or `awaiting_acceptance`. Several of them still need code of later packages.
- The repository settings that keep merge and production behind the owner are read live at the activation and recorded as evidence.
- No service serves the delivery handlers yet, so no delivery action has a transport today. For M1 the owner repeats by hand a staging run that is missing or displaced, and a CI run that failed for a reason outside the code. A later package tells the owner the reason and the action. The first CI run starts with the pull request, and the first staging run starts after CI through the repository's own workflow (`.github/workflows/staging-candidate.yml`, trigger `workflow_run`).

## 6. Unchanged
The checks of each port (gates, credential role, generation fence, containment, single-use admission), the operating system lock, the runtime pin, the evaluator, the six-hour rule for billing facts and the contract. `authority/**` and
`key-custody.mjs` are not edited by this package.

## 7. Tests
New suites: `v4a-milestones`, `v4b-activation-record`, `v4c-milestone-callers`, `v4d-ended-activation`, `v4e-service-admission`, `v4f-supervisor-watch`. All keys, policies, registers and transports in them are synthetic. The result of the complete suite
belongs in the pull request, not here.

1. **Table** (v4a): every gate, role, action, credential identity, evidence type, document, issuer operation and port operation has exactly one class. An unclassified one fails the suite and refuses at run time.
2. **Ceiling** (v4a, v4c): every combination of ceiling and records. With the real ceiling nothing above M1 is allowed, also with all gates closed and records for M2 and M3.
3. **Each place of D6** (v4c, v4e, v3e, v3e2, v3l, v3y): the refusals are tested place by place, the services without the controller, the four questions of the issuer one by one. For the token provider (v3e2, v4e) the three roles above the
   ceiling are refused with a wrong App id, a relative key path and a bad repository, while the key reader and the network are never called; an unknown role keeps its own code; the permission table is compared whole; two callers at once cause
   one request; and a static test names the only file that may make the request and the only caller.
4. **Record** (v4b): another key, root, domain, policy, closure, pin set or milestone; the time window; the order; missing or extra gates; the canonical text; the place and its rights; a test root is never an installed one.
5. **The record ends during a task** (v4d): the end falls inside one adapter call, for eleven calls, under the engine and the scheduler. Nothing is charged or judged, the task waits and completes later. In the cases after a finished
   session no session is bought twice. The delivery of a branch and the owner notices have cases of their own.
6. **Assembly and issuer** (v4c, v4e): an M1 assembly has no port, role or custody for merge or production, and no route to them is served. The issuer refuses M2 and M3 types and documents.
7. **Acceptance surface** (v3l, v3z suites): it works for M1 gates without a record and refuses correct grants for G-PRODUCTION-READER and G-MERGE-STRATEGY-VERIFIED.
8. **Policy and backup** (v4a, v4c): `derived_tasks.enabled = true` is refused. restore_backup stays refused while create and verify follow their own gate.
9. **Displays** (v4c, v3e): the dashboard, the chat and the notices take their words from the decision, never from a fixed text.
10. **Today** (v4a, v4b, v4c, v4e): with the real register no milestone is active, and every live path that is asked refuses.
11. **Services under a policy of M1** (v3z service entry, v3z reader entry, v3n, d34 issuer): the supervisors, the reader, the notifier and the issuer processes start under a policy that has exactly the 15 roles of M1, none of the three above the
    ceiling. The reader, the notifier and an issuer also answer a real request. The opposite: a role within M1 that the policy does not provision refuses the start with the code that exists for it, so that the missing account, not the ceiling, is
    what refuses; the same pair of policies, one with the account and one without, is built the same way. A source under a test root is never an installed one, so these start tests bring a stand-in for the admission, which only a test can make. The
    issuer process refuses a stand-in outside a test (without the test flag, or with a real key id). The opposite case starts an issuer without the stand-in, through the real admission up to ready, and checks that every signing operation is refused, `status` answers and nothing is stored.
12. **The watch of the supervisor** (v4f, with v3i and v3v): on stand-ins with an injected clock and timers, each rule with its opposite (149 and 151 seconds, two refusals only, a break by an active answer, a throw, a hung question, nothing held, a
    record that cannot be read, an acceptance window open or closed without a write, an acceptance write that ran between two ticks, during a long window or during the last question, a gap of 9, 10 and 11 seconds between two calls of the timer, a refusal that arrives after a block in either order of the timers, another VM, a boot in progress, a stop that is verified, not verified, measured gone, not measurable or thrown,
    a pending stop when the record is active again, the times of the new tries, the status written only on a change, a close during a question and during a stop); the production factory with its fixed times; the same rules on the real handlers
    over the inert worker (the custody journal says `ACTIVATION_ENDED`, work that was not saved holds the next boot and saved work does not, a stop joined with the controller's stop, a stop that is not proven and then measured gone, an acceptance
    window and an acceptance write, a replayed call that counts nothing, through the real acceptance surface in v3l); the watch as production wires it, in a child process of v3z with the interval and the clock replaced (the held VM is stopped after 150
    seconds, the status file shows the unproven stop and its end, `close()` ends the timer and nothing is written after `stopped`); the pure judgement of the QEMU process with its second answer; and text checks of the wiring.

**Not tested**
- "Active, therefore served" of a real service and of a real issuer: the real register has 31 unsatisfied gates, so the guard cannot say yes. Only the stand-in of the tests shows it.
- Stopping a test job in a real virtual machine. The function that ends the job is tested by its behaviour, the backend around it only by a check of its source.
- A real activation record, an installed one, or a deletion on the installed host.
- The watch on a real virtual machine: whether helper and QEMU really end after a terminate that is not proven, after the helper's input was closed, and when the process ends; how long the measurement of the QEMU process (up to 60 seconds) and the
  poweroff over ssh (up to 30 seconds) block the process; whether a full volume makes the journal write fail; and whether work that was not saved survives a hard end of the VM on its overlay disk. The last one belongs into the acceptance run.
- The acceptance surface of the supervisors under a policy of M1, and any broker service: no broker has a start path yet, so only its handlers are tested.

## 8. Operating notes and limits
- **Replace, never delete and copy.** A new record is moved over the old file in one step. A short absence is a definite answer and aborts running work. A deleted file is no withdrawal (see D4, "Turning off"): withdraw with a `deactivate` record of a higher sequence.
- **Up to about 40 seconds apart.** A text is at most 30 seconds old. A service starts its next read at 20 seconds or at the next question after that, and waits for a read at most 10 seconds (an answer that is already there when the event loop gets its turn after the 10 seconds still counts; these bounds hold while the event loop runs, a blocked loop adds the length of the block); a running handler is asked again every 5 seconds. So a record that ends is noticed by a running handler about 35 seconds after the last read that saw it began when reads answer quickly, and at the latest about 40 seconds when a read hangs (the read may begin just before the text runs out). After a deletion the controller and a service can notice at different moments. In between, the controller may charge a task with one failure. What is refused in that time, or in a gap that begins and ends inside one step, is judged like any other refusal: one failure is charged, a test unit is repeated and counted as an interruption (repeated often enough, that suspends the task), and a check of the golden image that gets no answer goes to the owner. A test unit whose result stayed unknown because the activation could not be shown to be active (the record ended, or it could not be read, or it was stale) is different: it is repeated without being counted, for at most ten starts of the unit. A kill that is proven as a resource kill is always counted. The end of the time window is judged by the clock, so there
  both notice at once. The handlers of the supervisor ask the service's `young()` before every step they take (a guest call, a reservation, a mark; the service only offers it) when the request comes through the service. Calls to the handlers that do not come through the service (the acceptance surface, direct calls, timers) do not ask `young()`. For a request through the service, a new step of a running handler starts less than 35 seconds after the start of the last read that saw the record active, and less than 5 seconds after the end of its time window, also when the loop is blocked: a step starts only on an answer whose question was asked less than 5 seconds before, and that question is answered from a text that is at most 30 seconds old, counted from the start of its read, and judges the time window by the clock. Once its last text is older than 30 seconds, a service or issuer refuses everything until a hanging rights check returns, except that an issuer still answers `status`; the check is ended after at most 120 seconds.
- **The installed folder must stay administrator-only all the time**, not only at the start: the small file of the reading thread is loaded for each read. This is the same trust in administrators as in D4.
- **The reader's M1 view also reads the status of production and the production runs.** It gives no way to act on them. If that part cannot be read, the whole view is refused.
- The controller's own read of the record blocks its event loop for the time of the rights check.
- **An operation of the worker supervisor that runs when the record ends** is told at its next question: every 5 seconds, and the installed text may be up to 30 seconds old. It starts no further backend call after that. Every guest call gives the event loop one turn first
  and is refused when the operation was aborted, the worker is being stopped or its VM changed; a refusal that the handler itself swallowed is thrown at the end of the operation. The backend call that is running is finished: a guest command takes up to 120 seconds, git with
  binary output up to 300 seconds, and a bundle up to five guest commands. Some calls on the host block the event loop too (the measurement of the QEMU process, the termination, the poweroff). No sum of these is stated. The calls that stop the worker, end a job or measure the guest's
  processes are never refused, and a stop of the worker never takes the abort of the request that asked for it. An operation counts as certainly refused only while it has marked no worktree; after a mark the controller reconciles. Operations of the acceptance surface end with their own abort.
  A service asks again about a refusal that came while its own event loop was blocked for more than 3 seconds (a blocked loop makes a good answer of the store look refused), at most twice more; the third refusal counts. A handler waits for the question of its own operation before it starts a guest call
  when that question is open or its last answer is 5 seconds old or older, and it starts the call only when that answer is younger than 5 seconds at that very moment. The age of an answer counts from the moment its question was asked (from its last asking, also for the question at the entry of the request), not from the moment the answer was noticed. A unit, a test run and the mark of a worktree start only after the same check, made directly before the step that reserves or marks;
  the check counts only when the answer, counted from the moment its question was asked, is younger than 5 seconds at the step itself, and when another operation blocked in the meantime, or the blocking fell into the question itself, it is made again. The boot of the worker and the building of a new overlay follow the same rule before their mark. A cancel, the deadline or the expiry of the policy that falls into a blocking call, of another operation or of the operation's own call, is seen only when that call ends, so the step after it can still start if its answer is younger than 5 seconds. An operation can therefore wait behind the blocking calls of other operations until its own deadline, a cancel or the end of the record
  refuses it before that step. The calls that start a job or a session command are not refused themselves, the check directly before their reservation counts. A second preparation of a task whose worktree is being changed is refused before anything is marked; a restoration is refused beside any change of a worktree. When the record has ended, an answer a handler still returns is replaced by SERVICE.ACTIVATION_ENDED and an error it throws keeps its own code; neither is marked as refused.
- **The watch of the worker supervisor** (`transports/supervisor/activation-watch.mjs`). A record that ended does not stop a VM that is already running, and the acceptance surface needs no record, so the supervisor watches for itself.
  Every 5 seconds, while it holds a VM (or a boot is in its critical section), it asks its own admission whether the stop of the worker may be served now. When no answer "active" came for 150 seconds without a break, from at least 3 refusals, it stops the
  worker completely through the same stop the controller uses, with the reason `ACTIVATION_ENDED` in the custody journal. A stop of the controller that is already running is joined and keeps its own reason, `STOPPED`. A refusal is every answer but null, a throw,
  and no answer after 15 seconds. The 150 seconds are the rule, not the whole bound. To them come up to 40 seconds (the last text read of the record counts as young for 30 seconds, and a read is waited for at most 10 seconds), the question that is running (15 seconds),
  the backend call of an operation that still runs (see above), and the stop itself (a boot it waits for, the poweroff and the termination of the VM). No sum of these is stated, because none was measured. The count belongs to one VM; another VM starts it anew.
  A stall, that is more than 10 seconds between two calls of the timer (a long pause of the process or a blocked event loop), forgets the refusals, and a refusal that arrives in a stall is not counted. Granted acceptance operations can delay the stop in the same way; a grant limits their number.
  An open acceptance window means: nothing is asked and nothing is done, and the window alone forgets nothing. An acceptance write that has run since the last tick (counted where the handler of a granted write is entered, never for a read or for a call that is refused before its handler is entered) means:
  nothing is asked in that tick and the refusals are forgotten (the acceptance surface runs under its own owner-signed grant). An acceptance operation that hangs gets its abort after 35 minutes; the window closes, and the watch
  goes on, when its handler has ended.
  A stop that is not verified is pending for its VM: the status file says `serving` with the code `SUPERVISOR.STOP_UNPROVEN`, a new try follows after 5, 10, 20 and 40 seconds and then every 60 seconds, each time after a measurement of the VM (helper and QEMU
  both exactly gone), and it goes on also when the record is active again, because the custody of that VM has ended and it can never be admitted again. When the measurement shows both gone, the code is removed. The QEMU process is judged by its pid, image name,
  command line and start time, and the measurement asks for this process too as a positive control: an answer without it proves nothing, and nothing counts as gone or as ours that was not proven. A process that is missing from the answer counts as gone only when the
  operating system confirms in a second answer that no process has the pid. A process that cannot be identified keeps the measurement unknown: no boot and the code `SUPERVISOR.STOP_UNPROVEN` until it ends.
  `serving` without a code says that the watch has nothing pending, not that no stop anywhere is unproven; `stopped` replaces an earlier code.
  Work that was not saved is held: the end of the instance goes into the custody journal like every stop, work of the task that was not saved stays in the journal, and the next boot is refused (`WORKER_HELD`) until the owner releases it. Work of an acceptance task is
  disposable and holds nothing. Closing the service ends the watch at once and does not stop the VM.
- For later packages: one request is one task with at most 50 ordered steps, one branch, one pull request and one staging candidate. Mobile changes have no preview in M1; their CI checks stay required.
