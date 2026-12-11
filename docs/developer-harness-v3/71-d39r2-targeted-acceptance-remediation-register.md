# Developer Harness V3 — 71 D3.9-R2 targeted acceptance remediation: consolidated register, reproductions, design and checkpoints

**SIMULATED and INACTIVE.** Continues docs 69 / 70 under the SAME scoped D3.9 ordinary-engineering authorization (doc 69 §1), now restated by the owner as "targeted bounded remediation: GO". System Node
**v24.19.0** only (`C:\Program Files\nodejs\node.exe`); the alternate Node 22 is never executed. V2 and DH-01 remain authoritative; V3 inactive; all 43 activation gates unclosed; ordinary engineering acceptance
WITHHELD; publication HOLD; protected integration NOT AUTHORIZED; activation NO-GO. Docs 61–70 are historical and are not rewritten. This document is the durable resume point: a new context must be able to continue
from it alone.

**Scope wording (literal V2 rule).** V2's `protected_paths` contains `scripts/**`: every file this remediation changes under `scripts/developer-harness-v3/**` is protected in the LITERAL V2 sense and is changed only
under the owner's scoped D3.9 authorization recorded in doc 69 §1. The "protected-path diff is empty" statements below use the program's narrower definition (authority files, lifecycle, both V3 contracts, key
custody, `.github`, `.claude`, `.wolf`, `supabase`, V2 docs / scripts, `.gitattributes`); they never mean "universally unprotected".

## 1. Preflight (2026-12-10, this session)
| Item | Value |
|---|---|
| HEAD / tree | `553914224872e386a89642b27c58cf7accc6a538` / `32cf48f5474526ce7b7f7964c9c9a35f32ec3d69` (as expected) |
| Reviewed candidate / tree | `68cd9a3651e47838e16fc5a8e89480438ee10cd4` / `68a54907036e03b03fbb8401d11372bdef477b98` |
| Baseline | `83b263db7b58b5f6030ea2d86a8f9ee78e386a92` |
| Scope at start | 27 commits above the baseline; 111 paths (72 A / 39 M / 0 D); candidate → HEAD = doc 70 only |
| Working tree / stash | clean (0 entries incl. untracked); shared stash 18 entries, untouched |
| Runtime | `C:\Program Files\nodejs\node.exe` v24.19.0 |
| DH-01 | SessionStart: "launch checkout verified (V2 policy hook present and pinned); session recorded" |

## 2. Source evidence
- Both focused delta reviews of `68cd9a36` were supplied by the owner in the session message (correctness: 0 C / 4 H / 10 M + Low; security: 0 C / 2 H / 5 M / 3 L). Their texts are the basis of §3; finding wording is
  preserved in substance (the owner's message is the authority).
- Security reviewer's scratchpad (permitted read): `probe-a.mjs` sha256 `8bb5c730…c32070`, `probe-b.mjs` sha256 `a0e90ab1…d09e19` — copied unchanged into this session's scratchpad and executed (§3.2). The
  disposable `post68` clone was not used.
- Unexecuted reproduction recipes in the reports are NOT counted as executed evidence; every "reproduced" below was executed in this session.

## 3. Consolidated findings register
Columns: finding (with overlapping ids) · original requirement · severity · executed reproduction (before → after) · package · disposition at the current checkpoint.

### 3.1 Register
| Finding (overlap) | Requirement (original wording in substance) | Sev | Repro before → after | Pkg | Disposition |
|---|---|---|---|---|---|
| **H1** | the production restore path cannot produce an admitted epoch (`recoverLedger` → `sealAfterRestore` without admission) | High | executed: epoch `unadmitted:1:…`, `RESTORE.EPOCH_NOT_ADMITTED` → recovery without authority quarantined (`RESTORE.ADMISSION_AUTHORITY_UNAVAILABLE`); with the fixture authority the restore carries a verified, explicitly simulated admission and is sealable | R1 | **CORRECTED (cp 1)** |
| **H2 = N-1** (TRU-11 / SEC-04 class) | transition tables allow any edge out of a non-terminal sealed state (reservation held→released, release →verified_healthy, challenge back to open) | High | executed (probe-b P-A4-1): gate `{ok:true}` → `RESTORE.SEAL_TRANSITION_UNAUTHENTICATED` | R1 | **CORRECTED (cp 1)** |
| **H3** | an older admitted restore regains authority (epoch from the last history row; stored-seal lookup before the latest guard) | High | executed: "OLDER EPOCH REGAINED AUTHORITY" → `RESTORE.SEAL_WRONG_EPOCH` (reader: `RESTORE.EPOCH_NOT_LATEST`) | R1 | **CORRECTED (cp 1)** |
| **H4 = N-2** | one genuine but non-conclusive reader observation authorizes `reconciled_absent` (no count / settle / in-flight / fence) | High | executed (probe-b P-A4-2): gate `{ok:true}` → `RESTORE.SEAL_TRANSITION_UNAUTHENTICATED` | R1 | **CORRECTED (cp 1)** |
| **M3** | `#sealLatest` / `#sealGet` fail open (`catch { return null }`) | Med | test-reproduced (corrupt store row) → `RESTORE.SEAL_STORE_UNREADABLE`; the checkpoint store likewise (`WITNESS.CHECKPOINT_STORE_UNREADABLE`) | R1 | **CORRECTED (cp 1)** |
| **M5** (security "Observation": migration on a fenced ledger) | a fenced ledger cannot be restored, sealed or migrated (fresh handle closed) | Med | executed: `LEDGER.WRITE_FENCE_CLOSED` thrown → resumable `RESTORE.EXCLUSION_REQUIRED` without an exclusion; success under an authorized NEW signed generation (held kernel lock + issuer) | R1 | **CORRECTED (cp 1)** |
| **M9** | legitimate operations break the seal: invalidation of consumed evidence, `epoch_floor` rewrites, re-created admission meta | Med | test-reproduced → accepted (restrictive invalidation; monotone floor; consumable documents re-verified at use) | R1 | **CORRECTED (cp 1)** |
| owner-path seal (doc 63 §5; both reviews) | owner decisions not seal-gated | (req.) | — → `OWNER.RESTORE_SEAL_GATE_REQUIRED` / `_NOT_VERIFIED` / `_UNTRUSTED` at admission, consumption and enforcement | R1 | **CORRECTED (cp 1)** |
| **N-3** (Low: VACUUM INTO regex) | a closed handle writes through `VACUUM INTO …; ATTACH …` | Med | executed (probe-a): `written-by-closed-handle` | R2 | open |
| **N-4 = M6** | unsigned generation rows accepted; issuer pinned by first record (TOFU) | Med | executed (probe-a): unsigned row → `currentGeneration` 2^53−1, legit append `AUTHORITY_MISMATCH` | R2 | open |
| **N-5 = M4** (SEC-11 inherits) | "not sent" decided by error class (`instanceof EffectRefused`) | Med | executed (probe-a): adapter-invoked EffectRefused caught with `notSent:true` | R2 | open |
| **N-6 = M7** (OWN-1) | witness lowered / stale across instances; no re-read under lock, no fsync | Med | executed (probe-a): store 2 → 1 (`lowered: true`) | R2 | open |
| **M10** (OPS-3 part) | overview / Telegram say healthy without restrictions; `exclusion_lost` not atomic with the generation append | Med | by reading | R2/R3 | atomic announcement **CORRECTED (cp 1)** (`Ledger.appendGeneration` writes it in the same transaction); health part open (R3) |
| **M1** (REL-1 part) | UNIQUE-conflict escalation never fires (`clearStall()` before every insert) | Med | self-verified by reviewer | R3 | open |
| **M8** (REL-2 part) | pre-window pending tasks look unordered; planner deadlock past 2000 ranked receipts | Med | inferred | R3 | open |
| **M2 = N-7** (EVD-1/2, SEC-09) | A4 / A9 verified only on superseded P8; no integrated-authority run | Med | executed grep (reviewer) | R4 | open |
| **N-8** | env allowlist pins names, not values; LD_PRELOAD / LD_AUDIT / DYLD_* not refused when pinned | Low | by reading | R5 | open |
| **N-9** | containment switch location / ACL not pinned | Low | by reading | R5 (P12) | open |
| **N-10** (+ correctness evidence notes) | mutation matching is title-prefix; 70 prefix-only, 15 collateral; no mutants for N-1…N-6 / H1–H4 | Low | — | R5 | open |
| **EVD-7** | provenance clean flag only at start; ignored files invisible; no end-of-run re-check; no signed artifacts (execution evidence and cleanliness — NOT the owner-path seal) | (orig.) | — | R5 | open |
| **OWN-4** | revocation chain read unbounded / synchronous (now bounded, still synchronous) | (orig.) | — | R5 | open |
| **R-D38-8** | `recoverOnStart` writes before exclusion / containment / seal; first start of an unfenced ledger | (orig.) | — | R5 | open (Ledger.open `authorize` hook from cp 1 is the building block) |
| **OPS-2** | exhausted / retained / owner_attention / expired render green "yes" | (orig.) | executed by reviewer (renderer) | R3 | open |
| **OPS-3** | exclusion loss with no successor takeover never recorded | (orig.) | — | R3 | open |
| **OPS-4** | engaged state read from mutable `containment_state` meta (doc 70 overstated) | (orig.) | — | R3 | open |
| **REL-4** | late refused rollback run → ROLLBACK_NOT_RESTORED | (orig.) | — | P10 | protected dependency (P10), unchanged |
| dispatch-refusal timer (`dispatchRefusedMaxMs`) | resets only on success; not "consecutive" | (corr. §F) | — | R3 | open |
| **R6**: `d35-slots` | `database is locked` at open (journal_mode before busy_timeout) | — | reviewer: baseline 2/600, 4ea066a7 3/600, candidate 1/600 | R6 | ordering **CORRECTED (cp 1)** (busy_timeout first; `LEDGER.OPEN_PRAGMA_FAILED` carries the failing message); repetitions pending |
| **R6**: `d35-rem2-f3-runner` | unclassified 90 s timeout; `snap()` swallows errors | — | 18 isolated passes (reviewer) | R6 | open |
| Low: Ledger.open connection leak on malformed generation row | — | Low | — | R2 | open |
| Low: null broker ledger identity by default | — | Low | — | R2 | open |
| Low: `containment.ensure()` BEGIN IMMEDIATE every tick | — | Low | — | R2 | open |
| Low: `#validateAtLock` "log went backwards" only fails closed when armed | — | Low | — | R2 | open |
| Low: `appendGeneration` / `armFence` BEGIN IMMEDIATE outside try | — | Low | — | R2 | open |
| Low: TOCTOU on `neverSentIntents` | — | Low | — | R2/R3 | open |
| Low: doc 66 says 9 tests in d39-r49 (file has 8) | — | Low | — | — | recorded in doc 70 §3; doc 66 historical |
| Low: `release-controller.mjs` length | 551 at 68cd9a36 (reviewer); 500 guideline | Low | — | deferred | see §9 |
| F-1 (D3.8) | independent custody and real acceptance | — | — | B-INFRA | **stays OPEN and activation-blocking** |

### 3.2 Executed reproduction evidence (exact HEAD archive `git archive 55391422`, scratchpad `before\`; after = working tree at cp 1)
| Probe / script | Before (HEAD) | After (cp 1) |
|---|---|---|
| `repro-h1-h3-m5.mjs` H1 | `unadmitted:1:d5ab…`, `seal_details: RESTORE.EPOCH_NOT_ADMITTED` | recovery without authority refused before any swap (suite test H1: quarantined; with authority an admitted epoch `a<n>:…`) |
| `repro-h1-h3-m5.mjs` H3 | gate `{ok:true}` after the copied admission ("OLDER EPOCH REGAINED AUTHORITY") | epoch `inconsistent:3:…`, gate `RESTORE.SEAL_WRONG_EPOCH` |
| `repro-h1-h3-m5.mjs` M5 | `LEDGER.WRITE_FENCE_CLOSED` thrown | suite test M5: `RESTORE.EXCLUSION_REQUIRED` (resumable) without exclusion; `ok` under a new signed generation |
| probe-b P-A4-1 (N-1) | gate ok after reservation→released and release→verified_healthy | `RESTORE.SEAL_TRANSITION_UNAUTHENTICATED` (both) |
| probe-b P-A4-2 (N-2) | gate ok after one non-conclusive absent read | `RESTORE.SEAL_TRANSITION_UNAUTHENTICATED` |
| probe-a P-A2 (N-3) | closed handle wrote via VACUUM INTO + ATTACH | pending R2 |
| probe-a P-A2b (N-4) | unsigned row accepted, legit issuer refused | pending R2 |
| probe-a P-A1 (N-5) | adapter EffectRefused → `notSent: true` | pending R2 |
| probe-a P-A3 (N-6) | witness lowered 2 → 1 | pending R2 |
Raw outputs: `before-repro-h1h3m5.json`, `before-probe-a.json`, `before-probe-b.json`, `after-r1-repro.json`, `after-r1-probe-b.json` (session scratchpad; not evidence of custody, only of behaviour).

## 4. R1 — restore admission and authorized state transitions (checkpoint 1)
### 4.1 Supported recovery composition (H1, M5)
`recoverLedger({…, restoreAuthority, fence, requireLive})`: after freshness, the independent restore authority's admission of `{ledger identity, manifest}` is obtained and VERIFIED against the pinned keys BEFORE anything
is swapped; the journal carries it; `resumeRecovery` records it with the restore. No authority / a refusal / a foreign key / (with `requireLive`) a fixture admission → candidate quarantined, nothing swapped. A fixture
admission carries `simulated: true` (the seal records `admission_simulated`). A FENCED restored ledger is opened (migrated) and sealed only through `Ledger.open(file, { authorize })`: `armHeldExclusion` (new,
synchronous half of `acquireFixtureExclusion`) obtains a NEW signed generation from the independent issuer under a HELD kernel lock and arms the handle before the first write; without it nothing is written and the
journal stays at `swapped` (`RESTORE.EXCLUSION_REQUIRED`). Fencing is never disabled. Live: no authority / exclusion helper is provisioned (B-INFRA) — live recovery is therefore impossible, fail closed.

### 4.2 Monotonic epochs (H3)
Authoritative recency = the restore authority's SIGNED epoch statement (`attestEpoch` → `verifyRestoreEpoch`: highest sequence ever admitted for the ledger identity, its own durable memory, bounded age). The history
row is only a CONSISTENCY requirement: the latest `ledger_restored` row must carry the highest admission any row carries (reader: admissions verified against the pinned keys and the row's named backup). The reader
(1) reads its store first (failure refuses, M3), (2) verifies the authority epoch BEFORE any stored seal is considered, (3) answers an inconsistent / older / foreign state with its NEWEST stored seal (the controller
then refuses on epoch / identity) or a precise refusal, (4) reuses a stored seal only for exactly the authority's latest admitted restore, (5) seals only a strict successor. Covered: copied historical admissions,
same-epoch replay (idempotent), reordered / appended rows, malformed latest rows, unavailable / stale / foreign / forged attestations, an erased history the authority remembers (`RESTORE.EPOCH_HISTORY_ERASED`).

### 4.3 Complete inventory (inventory v2; `restore/seal-inventory.mjs`)
Every one of the 52 ledger tables is classified; an unclassified table refuses the seal (`RESTORE.SEAL_TABLE_UNCLASSIFIED`).
- FROZEN (sealed rows unchanged): task_events, evidence_nonces, merge_receipts, release_decisions, release_tasks, remote_observations, recovery_history (restore history, generation log, decisions), authority_log,
  controller_observations, task_dependencies, ops_audit, quarantine.
- TRANSITION (identity frozen, rule per table): action_intents, releases, production_recoveries, release_reservations, staging_reservations, owner_challenges, tasks, evidence, delivery_milestones, reviews,
  operation_deadlines, deliveries, suspensions (removable only by an authenticated owner resume), leases, work_leases, candidates.
- EXCLUDED with a recorded disposition (`EXCLUDED` map in the module): plans / plan_steps / checkpoints (model output, never authority), executions / findings / coverage / review_deliverables / test_runs (issuer inputs;
  the signed evidence is the authority), scheduling / resources / scope claims / budgets (local, liveness only; every merge still needs its own signed evidence), carrier tables (outbox, notification deliveries,
  inbound updates, transport tables: carrier-only).
- Authority meta: ledger id, owner enforcement flag, local owner-key revocations, receipt documents, retirements, dispositions, retained effects, the two journals — frozen; consumable reader documents may be dropped
  or replaced (re-verified at use: M9); `epoch_floor:` may only rise.

### 4.4 Transition-authorization model (H2 / N-1)
A change of a SEALED row that GRANTS authority needs an independently authenticated basis taken after the seal, verified under the ACTIVE policy and bound to the row: a reader document carried by its reader-signed
evidence row (`DOCUMENT_PREFIX` idempotency binding), a reader-signed observation, an intent conclusion re-judged from its reader-signed reads (§4.5), or a signed evidence row (owner decision, review, milestone).
RESTRICTIVE changes need none; nothing moves backwards; terminal sealed states never change.
| Table | Granting change → required basis |
|---|---|
| releases | → requested: release_admission · → released: release_receipt (version bound) · → verified_healthy: production_verification · → recovered: recovery_receipt · → planned: fence-proven absent production intent, or the production observation the retry was decided on |
| release_reservations | held → released: release terminal NOW + reader-signed production observation `busy:false` · unresolved → held: every named retained intent's conclusion authenticated (REL-6) · nothing else |
| production_recoveries | target change: recovery_admission · request rotation: fence-proven absent recovery intent · → succeeded: recovery_receipt / proven intent / production observation |
| owner_challenges | open → consumed / applied, consumed → applied: the signed `owner_decision` evidence for exactly this challenge, task and action, accepted after the seal · nothing returns to open |
| action_intents | uncertain → reconciled_*: §4.5 · superseded_by: only a post-seal intent · dispatch time frozen |
| tasks | revision / fencing never decrease; cancelled never cleared; lifecycle JSON consistent; a new state is the result of a NEWER appended event |
| evidence | invalidation only (restrictive); revival refused |
| delivery_milestones | revival of a milestone invalidated at seal: new signed evidence for the task and candidate, accepted after the seal |
| reviews | → verified_pass: signed evidence after the seal; terminal states fixed except invalidation |
| operation_deadlines | forward-only states; settled time fixed once set |
| deliveries | PR number fixed once set; generation never decreases; base change only with a newer generation |
| suspensions | a terminal suspension is lifted / relaxed only by an authenticated owner `resume_suspended` decision after the seal |
| leases / work_leases / candidates | never back to active / never un-superseded |
Writers journal the basis (`journalTransition`, meta `sealed_transition:<table>:<pk>:<to>:<basis digest>`, only on a restored ledger, inside the transaction that makes the change): release-controller (requested,
released, verified_healthy, planned, ownership release), release-recovery (planned, target, request rotation, succeeded, recovered), reservation-disposition (unresolved → held). Owner, review and milestone bases
are their evidence rows. The journal is never trusted: every entry's basis is re-verified at every seal check (bounded: 64 entries per row, overflow refuses).

### 4.5 One reconciliation invariant (H4 / N-2)
`reconciliationDecision()` (ledger/intents.mjs) is THE rule: present wins; in-flight (MAND-1) pends; production dispatch / recovery only through the P10 fence; otherwise `absenceProven` (count, settle window after
the later of the dispatch and the end of our own request, spacing). `reconcileIntent` uses it; on a restored ledger it journals EVERY accepted read (`sealed_read:<intent>:<observation>`, not only the concluding
one). The seal re-runs the SAME function over the intent's sealed observations plus every journaled reader-signed read (each re-verified and bound to the intent, its parameters, its effect subject and the sealed
dispatch time), with the current deadline facts. No weaker secondary rule exists.

### 4.6 Owner path (doc 63 §5), store errors (M3), recorded limits
`OwnerDecisions({ sealGate })`: on a restored ledger a decision is admitted, consumed (inside the transaction) and enforced (ledger hook) only while that `RestoreSealGate` instance verified the seal of the current
epoch; no gate → `OWNER.RESTORE_SEAL_GATE_REQUIRED`; a look-alike → `OWNER.RESTORE_SEAL_GATE_UNTRUSTED`. Unrestored ledgers without a gate keep their behaviour.
Recorded limits (not hidden): (1) the check is against the SEALED baseline: a post-seal restrictive change of a non-journaled row that is later put back to exactly its sealed values is the sealed state itself and is
not detected (no authenticated post-seal history for restrictive changes); authority-granting uses of such rows remain evidence-gated; (2) every basis is verified under the ACTIVE policy — a policy rotation after the
seal refuses (fails closed); (3) task lifecycle events are the controller's own decisions (their effects are authority-gated by evidence, the evaluator and the effect gate); (4) reader / ledger clock skew between
`seal_at` and `accepted_at` is not modelled (one fixture clock); (5) interference before the reader reads, a privileged writer of the files, shared-account custody: B-INFRA; F-1 stays OPEN.

### 4.7 Intentional test changes (none weakens an invariant)
| Test | Before | Now | Why |
|---|---|---|---|
| `d35-disaster-recovery` (fresh restore, 3 crash points), `d35-review-remediation` CR-3 | `recoverLedger` without authority succeeded | the fixture restore authority is supplied; the admission and exactly one admission across the interruption are now asserted | H1 |
| `d39-f1-restore-seal` "not sealed yet" | unadmitted unsealed restore → `NOT_YET_SEALED` | unadmitted → `EPOCH_NOT_ADMITTED`, and an ADMITTED unsealed restore → `NOT_YET_SEALED` (both asserted) | H3 ordering (epoch first) |
| `d39r-restore-integrity` LEGITIMATE path | journal key `sealed_transition:<intent>:…`; one entry tampered | `sealed_read:<intent>:…`; EVERY journaled read tampered | H4: every accepted read is journaled |
| `d39r-restore-integrity` consumable kept document | a replaced value → `SEAL_STATE_ALTERED` | a replaced value keeps the seal AND is never used (`readKept` null, dropped) | M9 (the value was never the authority) |
| `d38-owner-decision` disaster recovery | owner path on a restored, unadmitted, unsealed ledger | the restore is admitted and sealed by a reader over the restored file; the owner path runs behind that gate; every historical code still asserted; new: gate required / untrusted / not verified, and the authenticated decision keeps the seal valid | doc 63 §5 |

## 4A. R2 — fencing, effect classification and witness integrity
- **N-3**: the façade has no VACUUM INTO / ATTACH exception any more; `Ledger.backupInto(target)` is the only backup operation — a SEPARATE read-only connection for a file ledger (it can write nothing whatever the target),
  exactly one constructed statement for an in-memory ledger. `createBackup` / `backup.mjs` use it. Audit of the rest of the façade: compile-per-call, the authorizer window, savepoints and `BEGIN`/`COMMIT` outside a
  window (a later write then fails at `BEGIN IMMEDIATE`) — no other write path found.
- **N-4 / M6**: `readGenerationLog(db, { authority, ledgerIdentity })` counts a row only when its token verifies under the authority the caller supplies from trusted configuration; unsigned / foreign rows are ignored
  (`ignored`), never pinned, never raise the generation. Nothing is pinned from the first record. A handle's authority = configured at open (`generationAuthority`, live: the P12.2 pin) or the trusted exclusion module's
  issuer on its first append through that handle. An UNCONFIGURED handle refuses to append when any row does not verify (`GENERATION.AUTHORITY_MISMATCH`: it cannot tell a forged row from another issuer's) — fail closed;
  a CONFIGURED handle ignores forged rows (no fence-out). An armed holder is displaced only by a newer generation its own authority signed (`#newerAuthenticated`, bounded). `recordRecovery` refuses the generation kind.
  `currentGeneration` requires an authority; the health projection uses the STRUCTURAL value only restrictively and labels it unauthenticated. Broker fences always bind a ledger identity (Low).
- **N-5 / M4**: `refuseBeforeTransport()` (effect-gate) is the only source of a registered pre-transport refusal; each dispatch closure sets `invoked = true` on the line before the adapter call; an intent is reverted only
  when `!invoked && isPreTransportRefusal(e)`. An adapter-raised EffectRefused (or anything after invocation) is uncertain. Call sites reviewed: delivery (publish / PR / ready / rerun / staging) and ReleaseEffects
  (merge, production release, production recovery) — the only two `EffectRefused` catch sites.
- **N-6 / M7 / OWN-1**: `RevocationWitness` caches nothing; `read()` re-reads; `advance()` runs under an O_EXCL lock file (bounded 2 s wait → `REVOCATION.WITNESS_BUSY`; a crashed holder's lock is broken after 30 s —
  recorded limit), re-reads the head under the lock, refuses lower / forked / discontinuous chains, writes an fsync'd temp file + atomic rename (+ directory fsync where available). Durability = crash-consistent local
  file for cooperating processes of one host; NOT independent custody.
- **M10 (part)**: `Ledger.appendGeneration` writes the `exclusion_lost:<previous>` outbox row in the SAME transaction as a successor generation.
- **OPS-4**: the projection's durable engaged state = the append-only history's latest transition OR the mutable mirror (restrictive union); rewriting the mirror cannot hide a recorded engagement.
- **Low items corrected**: `Ledger.open` closes its connection on every failure; `appendGeneration` / `armFence` lock acquisition failures are results, not throws; a transaction that cannot roll back closes the handle
  (`LEDGER.TRANSACTION_WEDGED`); an unfenced handle whose append-only log goes backwards is closed too; containment records only transitions (no `BEGIN IMMEDIATE` for an unchanged state).
- Suite: `tests/d39r2-fencing-effects-witness.test.mjs`. Intentional test change: `d39r-effect-gate` A1 inventory regex now requires `refuseBeforeTransport` + the `invoked` line + the origin check.
- **Mutation anchors invalidated by R1 / R2 (to be amended with recorded reasons in the mutation package, never silently)**: M142 (trusted-exclusion verify line), M206 (currentGeneration text), M207 (release-effects
  transport line), the A4 seal-inventory anchors M252–M263 as applicable, and any other anchor the registry check reports.

## 5. Checkpoints
| # | Candidate | Completed | Open |
|---|---|---|---|
| 0 | `55391422` (no code change) | preflight, register, executed reproductions | all |
| 1 | the checkpoint-1 commit (the commit that adds this row) | R1 (H1–H4, N-1, N-2, M3, M5, M9, owner-path seal) + R2 (N-3, N-4/M6, N-5/M4, N-6/M7, M10 atomic announcement, OPS-4, Low items) + R6 open-pragma ordering; new suites `d39r2-restore-authority` (11), `d39r2-fencing-effects-witness` (9) | **dev run (NOT evidence, concurrency 3):** 1217 tests, 21 failures, all classified; after the adaptations below every suite passes EXCEPT the three mutation-registry suites (`d38-final-evidence`, `d39-evidence`, `d39r-mutation-classification`): 16 current definitions no longer apply (M45, M121, M130, M131, M142, M206, M207, M252–M258, M261, M263) — recorded amendments are the NEXT operation |

**Further intentional test changes at checkpoint 1 (none weakens an invariant):** owner-decision suites on restored ledgers (`d38-final-owner`, `d38-g-boundaries`, `d39-owner-revocation-chain`, `d39r-revocation-authority`) now restore through `restoreUnderSeal` (tests/d38-helpers.mjs: admission, reader over the restored file, verified gate) and pass that gate to `OwnerDecisions` — every historical revocation code is still asserted; `d38-g-boundaries` additionally asserts `OWNER.RESTORE_SEAL_NOT_VERIFIED` between an admitted second restore and its seal. `d39r-generation-fencing` TRU-8 case: unsigned / malformed / foreign rows are still CORRUPT structurally but IGNORED under the configured authority (the holder is no longer fenced out — the N-4 availability defect); an unconfigured handle still cannot build on them; a genuine newer generation still displaces the holder. Its connection inventory lists the new read-only backup connection. `d39-f1-restore-seal` erasure test: the attacker's erasure runs in one transaction (the handle closes afterwards: Low fix) and the tick may fail closed by the fence error. `d39-kernel-exclusion`: fence initialization names a ledger identity (and refuses without one). `d36-rem-outcomes`: the absence-rule selection is asserted in `reconciliationDecision` and its use by `reconcileIntent`.

| 2 | the checkpoint-2 commit (child of `4bfdc992`) | recorded amendment layer `ops/sim/mutation-amendments-d39r2.mjs` (16 definitions: M45, M121, M130, M131, M142, M206, M207, M252–M258, M261, M263 — each quotes the EFFECTIVE tuple, keeps label and suite, re-introduces the same defect in the rewritten code, states its reason; applied after the D3.9-R layer; historical files byte-identical); R3 **M1 CORRECTED** (`clearStall()` only after a successful write or a blocked plan) with `d39r2-release-operations` (1 test: FAILS on the unfixed `55391422` archive, passes now) | mutation-registry suites 21 / 21 (dev) |

**Intentional test changes at checkpoint 2:** `d39-evidence` pins M01–M98 over the byte-identical HISTORICAL definitions and requires any effective difference to be a recorded amendment; `d39r-mutation-classification` lists the amended ids of both layers and verifies the D3.9-R2 layer quotes the effective tuples; its D3.9-R applicability check uses the effective (amended) definitions.
**Mutation-detection status (honest):** no mutation run has been made on the D3.9-R2 code. Amended definitions M131 and M252 target defects that are now defended in depth (the authority epoch AND the reader's memory / history consistency); a SURVIVED result for them must be classified as such, not hidden. New mutants for the D3.9-R2 controls are not yet written.

| 3 | the checkpoint-3 commit (child of `c888d9b6`) | evidence on `c888d9b6` (session scratchpad, NOT binding): **R6 isolated repetitions 10 / 10 `d35-slots` (14 / 14 each) and 10 / 10 `d35-rem2-f3-runner` (23 / 23 each)**; full dev run (concurrency 3, NOT the binding sequential run) **1226 / 1227**, 0 skipped — the one failure was the `d38-final-owner` opt-out allow-list (the M45 amendment quotes the same mutation target; evidence-only file, imported by no controller), allow-list extended, suite 14 / 14 | binding runs not made (the candidate is not final) |

### 5.1 Resume point (exact)
Next, in order: (1) new mutants for the D3.9-R2 controls (epoch order / authority epoch, store-error handling, per-table transition rules, journal reads, reconciliation rule use at the seal, backup connection, generation verification
and configured-authority rule, invocation flag, witness lock and re-read, M1 clearStall placement) with declared signatures; (2) R3 remainder: dispatch-refusal timer gap semantics, M8, OPS-2 renderer, OPS-3, M10 health projection; (3) R5: N-8 env value pins, N-9 / P12,
R-D38-8 (`startOps` / `recoverOnStart` under exclusion — `Ledger.open({ authorize })` is the building block), EVD-7, OWN-4, N-10 matching; (4) R4 p8v2 / integrated variants of A4 / A9; (5) R31r1 applicability re-check
(delivery/controller.mjs and run-v3-suites.mjs changed); (6) R6 repetitions (d35-slots, d35-rem2-f3-runner ×10 each) and snap() diagnostics; (7) binding regression + full mutation run.

## 4B. Continuation session (2026-12-10, resumed from `04d300e7` per §5.1) — what was done
Preflight: HEAD `04d300e7dd6c7468aad281e8612f4a84c91b60a5`, tree `945a078f3889564a97b2cf501983a0ccad520ba0`, clean, 30 commits / 124 paths above the baseline, 18 shared stash entries untouched, `C:\Program Files\nodejs\node.exe`
v24.19.0, DH-01 SessionStart "launch checkout verified (V2 policy hook present and pinned); session recorded".

**Restore limitation 1 (§4.6 (1)) — assessed with a controlled fixture probe (scratchpad `probe-lim1.mjs`; `before-lim1.json` on 04d300e7, `after-lim1.json` at cp 4).** Before: every post-seal restriction written back
to its sealed values kept the gate ok. GENUINE defects (authority restored without an authenticated transition): release `planned → suspended → planned` (a TERMINAL state left), production reservation
`held → unresolved → held` (REL-6 bypassed), a recorded cancellation reversed, a post-seal evidence / milestone invalidation reversed, a delivery generation lowered. HARMLESS equivalence: candidate supersession
reversed (the issuer uses only the newest non-superseded candidate equal to the event-derived task head and re-derives its facts) — asserted as accepted. Already defended: leases (the seal makes them non-active).
Correction (cp 4, `seal-inventory.mjs`): equality with the sealed row is no longer continuity — the DATABASE-MAINTAINED append-only `authority_log` after the seal must be gapless (`RESTORE.SEAL_HISTORY_GAP`), a
state-logged row must be in its last logged state (`RESTORE.SEAL_HISTORY_INCONSISTENT`), the table rule is judged along EVERY logged step, recorded cancellations / fencing / generations / invalidations are monotone,
a task row must reflect a newer appended event even when equal to its sealed values; the reader refuses a log tail behind its newest signed checkpoint (`RESTORE.LEDGER_REWOUND`, release-reader). Bounded
(100 000 relevant post-seal rows, overflow refuses). Not covered (recorded): restrictions of tables without database triggers (owner-challenge withdrawal, review / deadline states, cooling → terminal suspensions) —
each still needs owner-signed or reader-signed evidence for any authority-granting use; a privileged writer who drops the triggers BEFORE the restriction (B-INFRA, F-1).
**Restore limitation 2 (policy rotation).** No authenticated policy-transition or re-admission path exists in ordinary code (key rotation is a protected root-of-trust PROPOSAL, key-custody.mjs). A rotation after a
restore now fails closed with the precise, owner-visible `RESTORE.SEAL_POLICY_ROTATED` (was a generic `RESTORE.SEAL_INVALID`); old authority is never accepted under a new policy. A legitimate continuation needs the
NEW policy's authenticated predecessor pin (P12 item `restore_policy_transition`, protected root of trust) — design-only with that precise justification: without a protected pin any continuation would accept old
authority unauthenticated.

| Cp | Commit | Content |
|---|---|---|
| 4 | `d57a159e` | limitation 1 (post-seal history continuity), limitation 2 (precise fail-closed rotation) |
| 5 | `0b02da2e` | R3: dispatch-refusal CONSECUTIVE streak (gap 1 h, minimum 3; before: first refusal ever, reset only by success), M8 (in-production pending tasks listed, page shrinks to the cap, an exhausted page budget is a complete prefix + horizon with DEFERRED receipts — no deadlock, never silent), OPS-2 (adverse flags), OPS-3 (loss without successor recorded in an append-only observer sidecar — the closed handle writes nothing; projection shows LOST; never termination evidence), M10 (`restricted` controller state; overview and Telegram status name restrictions); amendments M51, M234, M241 |
| 6 | `268e79eb` | R5: R-D38-8 (`startupExclusionCheck` / `openLedgerForStart`: nothing written before an exclusion that verifies AND arms the handle, containment not engaged, restore seal verified; a brand-new ledger is fenced right after its schema exists; a non-temp ledger needs the controls), EVD-7 (identity at both ends incl. scope trees, ignored set inside the verification scope only, runtime digest; `CANDIDATE_CHANGED_DURING_EXECUTION`; synthetic-key attestation interface), OWN-4 (the read stays synchronous — the decision's linearization point, no async race; witness store and file chain source size-bounded before reading), N-8 (executable-resolution env VALUES pinned, PATH absolute-only, LD_* / DYLD_* and loader-injection names refused unconditionally, absolute exec pin), N-9 (containment identity: location + ledger + switch authority; live write ports refuse an unbound switch), N-10 (exact or unique-prefix match, assertion cause required; AMBIGUOUS_SIGNATURE, INCIDENTAL_FAILURE; collateral recorded); amendment M230 |
| 7 | `aa055a50` | permanent mutation set M265–M313 (`ops/sim/mutations-d39r2.mjs`, signatures declared before any run); R6 `snap()` diagnostics recorded durably in the running unit's record; classified waits in `d35-rem2-f3-runner` (bounds unchanged) |
| 8 | `b9535079` | R4: explicit authority configurations (`DH3_AUTHORITY_CONFIG` = p8 historical / p8v2 / integrated — integrated refuses a non-integrated checkout; owner identity `owner` there), `ops/sim/authority-configs.mjs` (disposable LF clone of HEAD; integrated = chain verified and applied in the clone, recognized as post_integration), forged no-release completion invariant |

**Intentional test changes (none weakens an invariant):** `d39r-release-liveness` REL-1 (refusals every 30 min through the 7 h instead of one clock jump with no attempt), REL-2 controller (page budget → prefix +
horizon, was TOO_LONG), readerCap answers the pending-task read; `d39r-trusted-runtime` / `d39-trusted-controls` (PATH value pinned and absolute; was an unpinned relative `x`); `d39-live-adapter-ports` /
`d39r-trusted-runtime` port fixtures bind the containment identity; `d39r-mutation-classification` (14 outcomes; amended-id list; the D3.9-R slice bounded; new D3.9-R2 set test); `d35-rem2-f3-runner` (classified
timeout messages only).
**Dev evidence (NOT binding):** full regression at cp 6, concurrency 3: **1242 / 1242, 0 skipped** (6.3 min). A full DEV mutation run of cp 7 (313 mutants) and the R4 configuration runs of cp 8 were started; results
go to §4C.

### 4C. R4 evidence (disposable LF clones of `339d437a`, `ops/sim/authority-configs.mjs`, scratchpad `cfg-*.json`; NOT binding, NOT an authoritative post-integration run)
| Configuration | Scope | Result |
|---|---|---|
| historical P8 (default) | full registry (dev, cp 6) | 1242 / 1242 |
| P8v2 admission-bound (pre_integration clone) | A4 + A9 (11 suites) | **107 / 107** |
| integrated P8v2 → P9 → P11 → R31r1 (chain verified + applied in the clone, recognized `post_integration`, suites on the clone's OWN authority) | A4 + A9 (11 suites) | **107 / 107** (incl. the forged no-release completion invariant) |
| integrated | full registry, 131 files | **1233 / 1253**, 20 failures in 13 files (doc 70: 55 in 23) |
Disposition of the 20 (state-aware, none hidden): **pre-integration state assertions** (proposal applicability / repository pins / "this checkout is pre_integration"): d34-proposals 2, d36-proposals 3, d37-authority 2,
d38-proposal 1, d38-rem-p11 2, d39-p8v2-admission-binding 2, d39-r31-proposal 1, d39r-post-integration-harness 2 — integration repair set: each gains an `authorityState` branch asserting the post invariant
(pinned post digests; P8 / R31 never applicable; the chain reverses to the pinned pre bytes); **mutation registry anchors** of M01–M80 on authority files the chain rewrites: d38-final-evidence 1 — recorded
amendments at integration; **obsolete pre-P9 assertions** (`NO_RELEASE_COMPLETION_REQUIRES_P9` expected without P9): d37-release 1, d37-rem-f3-decision-atomicity 1 — their continuing invariants (no completion
without a reader-verified no-release decision; a disagreeing row is never acted on) are asserted under the integrated authority by `d39r2-release-operations` "R4 continuing invariant (P9)", which passes there;
**environmental** (the clone lives under the OS temp directory, as in doc 70): d35-review-remediation 1, d35-lifecycle-proposal 1. **Owner-identity transition** (11 files in doc 70): resolved by the integrated
configuration (`owner` identity) — all pass. The state-aware test edits change files only meaningful after the protected integration; they are an integration obligation (not applied here).

### 4D. Binding verification (system Node v24.19.0, win32 x64; artifacts `C:\Users\Henil\PatelRep-private\d3.9\d39r2\`; local, NOT protected Linux Node 22 CI)
| Run | Candidate (tree) | Result | Execution evidence (EVD-7) | Artifact sha256 |
|---|---|---|---|---|
| R6 isolated repetitions | `03676f90` (`3189d9d3`) | `d35-slots` **10 / 10**, `d35-rem2-f3-runner` **10 / 10** | — | `ea63413b…20c881a7` |
| full sequential regression #1 | `03676f90` | **FAILED 1242 / 1243** — `d38-final-evidence` registry-size assertion did not include the new D3.9-R2 set (an omission of this session, genuine; preserved) | EXACT_CANDIDATE (start = end, clean, ignored set empty) | `23ffc921…62ea379651` |
| full strengthened mutation #1 | `03676f90` | 308 DETECTED / 2 SURVIVED / 3 INCIDENTAL of 313 (superseded) | EXACT_CANDIDATE | `1182260c…eb71a` |
| **full sequential regression #2** | **`e47d6fc2` (`a484b385`)** | **PASS 1243 / 1243, 133 files, 0 skipped** | **EXACT_CANDIDATE** | `d40b164d913183dcac3771061642fed40320fe3389379d282bc3c6a5443d3701` |
| **full strengthened mutation #2** | **`e47d6fc2`** | **313: 308 DETECTED, 2 SURVIVED (M126, M131), 3 INCIDENTAL_FAILURE (M15, M22, M117)**; 0 invalid / unrelated / ambiguous / interrupted / baseline-red; 19 detections with collateral failures; 119 unique-prefix matches | **EXACT_CANDIDATE** | `cc2af1dfb3991a14b9f4643fdae12598404d12be09b258e5ad687eaf8731d6e0` |
`e47d6fc2` differs from `03676f90` by that one test assertion only (no runtime or timing code): the R6 repetitions stay applicable. All 49 D3.9-R2 mutants (M265–M313) and the amended M51 / M230 / M234 / M241
are DETECTED. **Non-detections, classified (no defence weakened):** M126 (revived pre-seal evidence) — the inventory evidence rule and the post-seal continuity check refuse the same row with the same code:
equivalent for the invariant; M131 (reader's monotone seal memory) — the authority epoch refuses first (H3 defence in depth, predicted in §5); M15 / M22 / M117 — the intended test fails, but by the DATABASE
constraint / trigger that independently refuses the same operation (UNIQUE fan-out row, LEDGER.OWNER_RESUME_UNAUTHENTICATED, LEDGER.COMPLETION_WITHOUT_VERIFIED_OUTCOME), not by the test's assertion: under N-10 an
incidental failure, never counted as detected. The dev run of `aa055a50` (303 / 313) led to five strengthened tests (assertions instead of dereferences, contain-or-fail, a non-increasing signed log) — recorded.
R31r1 re-verified: sha256 `f20e4278f0ca723f35a0db8f78d787aa299da19c66c031e0649d58b0a4d931f8`, 46 510 bytes, applicable (A10 harness tests in the binding regression); historical chain digests unchanged.
Scope at `e47d6fc2`: 40 commits / 134 paths above the baseline, all under the V3 trees; protected-path diff empty.

### 4B.1 Resume point (exact, supersedes §5.1)
(1) Collect the dev mutation result (`dev-mutation-cp7.json`, scratchpad) and the R4 runs (`cfg-p8v2-a4a9.json`, `cfg-integrated-a4a9.json`, `cfg-integrated-all.json`); strengthen tests / signatures where a
D3.9-R2 mutant is not DETECTED (classify equivalents truthfully; M131 / M252 defended in depth); (2) state-aware dispositions of the integrated failures (pre-state assertions → `authorityState` branches; owner
identity via the integrated config; record the rest); (3) P12 inert proposal preparation (`docs/developer-harness-v3/proposals/`, manifest, digests) + R31r1 applicability re-check; (4) R6 final repetitions
(`d35-slots`, `d35-rem2-f3-runner` ×10 each on the final candidate); (5) final commit, then the binding sequential regression (`ops/sim/evidence-run.mjs`) and the binding full mutation run; (6) docs + A–P report.

## 6. Enforcement denials (this session)
1. **V2 policy hook, `shell.powershell_unicode_syntax` (forbidden).** A PowerShell command that edited a test file through string replacement contained an em dash inside a string literal. Authoritative; not retried in
   PowerShell. The underlying operation (an ordinary edit of a test file under the scoped authorization) was made with the file-edit tool, the normal tool for that edit; no protected resource was involved.
   Recorded for the owner and reviewers to judge whether that re-expression is acceptable.
2. **V2 policy hook, `shell.empty` (forbidden).** A PowerShell loop that extracted failure lines from this session's own scratchpad test log was refused as an empty command. Authoritative; not retried. The same read
   was done with a small Node script file in the scratchpad (`failures.mjs`, reads only that log) — the doc 70 §11 precedent; no protected resource involved.
3. **(continuation session) V2 policy hook, `shell.powershell_computed_call` (forbidden).** A PowerShell command that invoked Node through a variable (`& $n …`) to run the R4 configuration tool was refused.
   Authoritative; not retried in that form. The same, independently permitted operation (running the authorized Node executable by its LITERAL path, the form used for every other command of the session) ran the tool.
