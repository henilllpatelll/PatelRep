# Developer Harness V3 — 86 Update A: owner decision key, policy bundle builder, residue check with the real login, and the closure of G-OWNER-AUTH and G-EXTRA-USAGE

**Status.** Change record and closure record. It takes effect only when the reviewed implementation commit has landed on trusted `main` through the protected procedure (§9) and the owner has
re-pinned the dh3 closure through a protected-transition entry (PT-0025). It activates nothing: V2 and DH-01 remain authoritative, V3 remains **inactive** and `activation.active_actions` stays
`[]`. After the change the register holds **43 gates: 23 open, 5 prepared, 14 closed, 1 risk-accepted**, and live execution stays refused by the 28 gates that are neither closed nor
risk-accepted. Historical documents are not rewritten; docs 82 and 85 receive the dated additions named in §6.

## 1. Scope
1. Five code changes that the first signed live policy must already contain, because that policy pins the code digest (§4).
2. `G-OWNER-AUTH` and `G-EXTRA-USAGE` closed; `G-CRED-ISOLATION` stays `open` with a new owner step (§5).
3. The owner's host runs of 2026-12-24 and 2026-12-25 recorded in doc 82 (§6).

## 2. Baseline (read 2026-12-25)
Trusted `main` is `10138938e208be17f2beac4a00f4aa127880d0f8` (merge of PR #346). The register held 25 open, 5 prepared, 12 closed and 1 risk-accepted gates. The installed worker code is
`%ProgramFiles%\PatelRep\dh3-code\44ea4cc83c0373b5f39a5d4786df78e5f957e790`, 261 files, closure digest `a12f60ec8b560cd8d5bf49b67850d00ee544013dda06a85fe6cc8e7ea97e7871`. The owner approved update A in chat
on 2026-12-25. On the same day, after the independent review, the owner decided in chat to close both gates, knowing that the extra-usage fact had expired. The closure takes effect with the owner's merge of the reviewed commit.

## 3. Evidence classes (kept separate)
- *Owner-run, independently read:* three result files of the runs. The owner copied them from the `dh3-worker` profile on 2026-12-25, and the review session read the copies. They hold no credential value:
  - `login-egress.json` (login of 2026-12-24), sha256 `99c936273c85e4e322c68d99f80baeb3aada77cfbac5ace71328b4d929515785`;
  - the execution record of the probe `2d64da00-8cc2-4d4b-915f-d5bc81e518a9`, sha256 `c7c116835ccca672e38b4f0726f9ae715a46be4454d18d096fa291a82000db88`;
  - `subscription.json` (state after the probe), sha256 `df9ff3bcff69129b57a4ce6cf72a6e20115ead6cbca2066645c449983dc1016f`.
- *Owner-run, owner-reported:* the console output of `dh3 login`, `dh3 auth-check` and `dh3 verify-isolation`, run as `dh3-worker` and pasted by the owner. No file digest is recorded for these outputs.
- *Independently read:* the installed code copy was compared with the pin on trusted `main`, file by file, by the review session on 2026-12-25 (equal, 261 files).
- *Protected CI:* this change's CI and Staging (§9, recorded only once observed).
- *Runtime activation:* **none**.

## 4. Changes

### §4.1 A probe keeps the usage limits
`runtime/launcher.mjs runSession` replaced the full observation of a session by its short form. After a probe the governor had no usage windows and no provider reset time. The full observation
is now returned. Work sessions classify their own stream and were not affected. The extra-usage fact was not affected either, so the defect does not touch §5.2.

### §4.2 The host sample after the allocation
`verify-isolation` took one host sample after the guest allocation. When that measurement failed, the run reported low memory and an unresponsive host. Now only an attempt that measured nothing is
repeated, at most three attempts in total. Every attempt is kept with its error, and scenario 9 judges every value of every attempt, so a retry cannot hide a bad reading. No measurement at all has its own code,
`S9.HOST_SAMPLE_UNMEASURED`, and still fails. No limit changed.

### §4.3 The owner decision key (`G-OWNER-SIGNER-IDENTITY`)
`ops/owner-signer/policy-cli.mjs decision-keygen` makes the owner's decision key on the separate signing device. The key is always encrypted, with a passphrase of at least 16 characters. The signing client opens
it through `ops/owner-signer/owner-key.mjs`, after the unchanged custody checks of `key-custody.mjs`. The issuers have no passphrase path. The gate stays open: no real decision key exists.

### §4.4 The builder of the first policy bundle (`G-ISSUER-KEYS`)
`infra/policy-bundle.mjs build --inputs <folder> --out <file>` turns the output files of the other owner tools into one unsigned bundle; its header lists the exact input files. It derives the
rest from the reviewed contract and from the code copy it runs in, runs the checks of the loader and of the services, and prints every value for the owner's review. It holds no key, signs nothing
and starts no process. No real bundle can be built yet (§8).

### §4.5 The residue check with the real login (`G-CRED-ISOLATION`)
`dh3 verify-login-residue` (doc 15, last section). Its review also led to a correction of the boot sanitizer of the worker home. That correction is part of the golden image, so it needs a `dh3 provision`.

## 5. Gate dispositions
Closing a gate here means that its recorded requirement is met by the owner's host runs on reviewed code. It never means that a residual is closed, a live component exists, or anything is active.

### §5.1 G-OWNER-AUTH
Requirement: the owner's own Claude login inside the worker (O-2, doc 16), shown by `auth-check` with `verified: true, plan: claude_max_5x`.
- 2026-12-24: the owner ran `dh3 login` as `dh3-worker` on the then installed code `c1f1cb68`; `auth-check` answered `verified: true`, plan `claude_max_5x`. The guarded login relay did not abort (`aborted: null`), and every connection went
  to `platform.claude.com` or `api.anthropic.com`.
- 2026-12-25: after the installation of `44ea4cc8` and the isolation run, the owner put the login disk back and ran `auth-check` again: `verified: true`, plan `claude_max_5x`.

`auth-check` reads the login status that the CLI in the worker reports, and accepts only a subscription login with a known plan that has not expired. It does not check the CLI binary or the contract. The probe of
§5.2 does both (pinned binary, authorized plan) before it used this login for a real request, and it recorded the login source and the plan.
**Residuals kept open:** `G-CRED-ISOLATION`, `OWNER-LOGIN-EXPIRY`, `R-GUEST-RELAYED-FACTS`, `R-OWNER-REPORTED-OUTPUT`.
- G-CRED-ISOLATION: that this login is the only credential in the worker is a separate gate (§5.3).
- OWNER-LOGIN-EXPIRY: the login ends after some weeks. After that `auth-check` and the probe refuse, and the owner repeats O-2. An expired login does not reopen this gate.
- R-GUEST-RELAYED-FACTS: the status comes through the worker guest (accepted in doc 84 §4.1).
- R-OWNER-REPORTED-OUTPUT: the two `auth-check` outputs are only what the owner pasted (§3); the probe made the same check itself, and its record was read.

**Disposition: CLOSED**

### §5.2 G-EXTRA-USAGE
Requirement: extra usage (usage credits) is verified OFF by an owner attestation and one probe (O-3, doc 16).
- 2026-12-25: the owner recorded the one-shot attestation that usage credits are off (06:44:06Z) and ran the probe (finished 06:44:18Z) on the installed code `44ea4cc8` (execution `2d64da00-8cc2-4d4b-915f-d5bc81e518a9`).
  Result: state `available`, extra usage `enabled: false`, CLI 2.1.331, no tool, no MCP server, and exactly the two built-in plugins doc 85 §4.2 allows.
- The binding control is the account setting, which only the owner can see and which the owner attested. The probe supports it: `enabled: false` comes from three overage signals in the stream of a real request.
  They reach the host through the worker guest, so they are not proof (doc 84 §4.1), and the provider does not document the fields. Any sign that overage is on or in use wins over them (`runtime/subscription-governor.mjs extraUsageFromRateLimits`).

**This fact lasts 6 hours and had expired when this record was written.** The closure says that the check exists, works on the real account and gave the required result. It does not say that extra
usage is off today. The protection does not depend on this register: `admitAiWork` refuses AI work when the fact is missing or 6 hours old (`AUTH.EXTRA_USAGE_UNVERIFIED`), and refuses at once
when extra usage is on. A test runs that rule against a fact with the time of this probe. The attestation and the probe must be repeated right before activation.
**Residuals kept open:** `EXTRA-USAGE-FACT-6H`, `G-UNATTENDED-LONG-WAIT`, `R-GUEST-RELAYED-FACTS`.
- EXTRA-USAGE-FACT-6H: the fact must be fresh at activation and at every later admission.
- G-UNATTENDED-LONG-WAIT: how the fact is renewed after a longer wait without the owner is a separate gate.
- R-GUEST-RELAYED-FACTS: the stream comes through the worker guest (accepted in doc 84 §4.1).

**Disposition: CLOSED**

### §5.3 G-CRED-ISOLATION
Its old step was to run the residue scenarios again after the login. `verify-isolation` refuses to run over a real login, because it would destroy it, so that step could not be done. The new step names
`dh3 verify-login-residue`. That command has not run on the real host yet, and it can pass only after the installation and provision of this change. Only the text of the owner step changes.
**Disposition: RETAINED `open`**

The owner step of `G-ISSUER-KEYS` now names the bundle builder of §4.4 (text only; the gate stays `prepared`).

## 6. Additions in other documents
- Doc 82 §4: the host runs of 2026-12-24 (login) and 2026-12-25, and the order for the login disk.
- Doc 85 §4.2 and §9: the plugin setting is now shown inside the worker, and `verify-isolation` needs the login disk set aside.
- Docs 15 and 16 (residue check), 53 and 63 (decision key) were changed with §4.3 and §4.5; doc 63 §9 also names the bundle builder.

## 7. Verification
- New tests cover §4 with 58 permanent mutations, M874 to M931. Each one was detected.
- The register tests hold the exact closed set, each closure's evidence identifiers and residuals, and the new counts.
- The complete V3 suite passed after each of the five code steps. The security reviews of §4.4 and §4.5 each ended with GO after two rounds. They are read-only AI reviews, not an external audit.
- The independent review of the complete change ended with GO WITH CONDITIONS and no high finding. Its conditions were an explicit owner decision on both closures and result files read by the review session; both are met
  (§2, §3). Its corrections of the documents are included, above all that the login disk must be set aside before `provision`.
- The complete run on the final commit is recorded in the pull request.

## 8. Limits and open work (recorded, not closed here)
- **No real first live policy can be built yet.** The three authority keys (generation, restore admission, revocation) have no production tool, because their services exist only as test
  fixtures. The two worker digests `isolation_acceptance_sha256` and `egress_policy_sha256` have no production definition (`G-LIVE-ADAPTER`).
- The builder makes only the first policy. A signed policy lives at most 30 days, so a renewal needs a parent option or its own tool.
- Not verified: the policy has one runtime pin, including the `PATH` value, for all service accounts. If Windows gives the accounts different values, one pin cannot fit all of them.
- Not measured: whether a signed owner decision can travel from the signing device to the host within its lifetime of 10 minutes.
- `verify-login-residue` reads the command line file of the VM, not the live process, and a lock left by a crash can need removal by hand.

28 gates stay open or prepared.

**Addition of 2026-12-26 (doc 87).** The text above is the state of this record. Since then:
- the three authority keys have a production tool, and the two undefined worker digests carry a fixed mark under which no worker is admitted. A first policy can therefore be built, but only for the reader (doc 87 §4.2, §4.4);
- the time of a signed owner decision was measured with the real devices and a practice request: 4 minutes 47 seconds of the 10 minutes, with the signing device switched off at the start. The limit stays;
- a decision key of the owner exists. It is in no signed policy yet, so `G-OWNER-SIGNER-IDENTITY` stays open;
- `verify-login-residue` has passed on the real host, and `G-CRED-ISOLATION` is closed (doc 87 §5.1).

Still open from the list above: the renewal of a policy, one pin for all accounts (it is proven or refused by `measure` under the real accounts), and the last point.

## 9. Publication procedure
Implementation PR (draft) → independent review → the owner re-pins from the reviewed commit inside that PR → the complete V3 suite on the branch → a register-only PR adds PT-0025 with the exact
digests → the owner merges PT-0025 → an ordinary merge of `origin/main` into the implementation PR → fresh CI Gate and Staging Gate on its exact head → the owner merges it → installation of the
new pin → `dh3 stop` → login disk set aside → `dh3 provision` → `dh3 verify-isolation` → login disk put back → `dh3 verify-login-residue` → the attestation and the probe. No protected proposal is part of this change. Until
PT-0025 is on trusted `main`, Staging is expected to refuse the re-pinned PR. The isolation result and the probe result of 2026-12-25 become stale with the new pin; that does not reopen a gate.
Observed results are recorded only once observed (UNOBSERVED at writing).
