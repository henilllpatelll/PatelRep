# Developer Harness V3 — 87 Update B: the tools for the first signed policy and the reader acceptance, and the closure of G-CRED-ISOLATION

**Status.** Change record and closure record. It takes effect only when the reviewed implementation commit has landed on trusted `main` through the protected procedure (§10) and the owner has
re-pinned the dh3 closure through a protected-transition entry (PT-0026). It activates nothing: V2 and DH-01 remain authoritative, V3 remains **inactive** and `activation.active_actions` stays
`[]`. After the change the register holds **43 gates: 22 open, 5 prepared, 15 closed, 1 risk-accepted**, and live execution stays refused by the 27 gates that are neither closed nor
risk-accepted. Historical documents are not rewritten; the dated additions are named in §6.

## 1. Scope
1. The programs that were missing before a first policy can be signed: the keys of the three live authorities, the ledger, the policy builder's inputs, the reader service and the acceptance client (§4).
2. `G-CRED-ISOLATION` closed on the owner's host runs of 2026-12-26 (§5).
3. The order of the first real run (§7).

Not in this change: the services of the three authorities, the reader's access to the ledger, the issuer channel for the controller, any admitted worker, and the renewal of a policy. `G-REMOTE-READER`,
`G-PRODUCTION-READER`, `G-INTENT-EVALUATOR` and `G-MERGE-STRATEGY-VERIFIED` stay open: this change makes their acceptance run possible, it does not perform it.

## 2. Baseline (read 2026-12-26)
Trusted `main` is `3d4a14295c525f66363df727da69eedee53a9543` (merge of PR #348). The register held 23 open, 5 prepared, 14 closed and 1 risk-accepted gates. The installed worker code is
`%ProgramFiles%\PatelRep\dh3-code\169fd8abc7c82fa71d42494e7ad526d2bb4dff53`, 264 files, closure digest `8ac404540bbd18db69313e3705e2c6ebb424ffcfd27cb86f5705f28a87c795c1`. The owner approved the scope of
update B in chat on 2026-12-25, together with the closure of `G-CRED-ISOLATION` in it.

## 3. Evidence classes (kept separate)
- *Owner-run, independently read:* four result files of the runs of 2026-12-26. The owner copied them from the `dh3-worker` profile, and the review session read the copies. They hold no credential value:
  - `isolation-acceptance.json`, sha256 `ab7fb433107c3d01441bef99d425fae7e99233f596de32d31280af1ade178bcd`;
  - `login-residue.json`, sha256 `ee448cb3e85d0be0705d0e3c1c18b42524c30ea189971d9e74ac7db493784a40`;
  - the execution record of the probe `d4d4b61f-8cad-4ebc-a3f7-cf11d09ad429`, sha256 `d6c451b04408de1c7a319fdb4186fe00a4a653481e62704e8c3db62c26f0f478`;
  - `subscription.json` (state after the probe), sha256 `1b27423a965efa3ec1234d8ec972ceae3d19c802d702b001e1cf1726ca17c950`.
- *Independently read:* the installed code copy was compared with the pin on trusted `main`, file by file, by the review session on 2026-12-25 (equal, 264 files).
- *Synthetic tests:* everything in §4. No program of §4 has run under its real account, with a real key, or against GitHub.
- *Protected CI:* this change's CI and Staging (§10, recorded only once observed).
- *Runtime activation:* **none**.

## 4. Changes

### §4.1 Shared start-up code of the services
`transports/service-common.mjs` now holds the start-up checks, the end of a start and the process frame that `transports/service-entry.mjs` had alone. The supervisors, the reader and the acceptance program use the same code,
so a check cannot exist in one and be missing in another. `transports/expiry-guard.mjs` holds the rule that a service refuses every request once the signed policy has expired; the reader now uses it on both surfaces.

### §4.2 Keys of the three live authorities
`ops/custody/authority-keygen.mjs generate --role <generation|restore_admission|revocation>` makes one key as the account that owns it, in the directory prepared by the custody plan of doc 63 §9. It refuses every other
role, a wrong account, an existing key and a directory whose rights are not the prepared ones, and prints only the public entry for the policy builder. It is authority code: changes get the same review as `key-custody.mjs`.
Rotation is not supported.

### §4.3 The controller's ledger
`infra/init-ledger.mjs create`, run as `dh3-controller`, makes the one ledger file at its fixed place and prints its identity, which goes into the policy. It refuses an existing file and has no path option. Exit code 4 means
that an incomplete file remained: the owner looks at it and deletes it.

### §4.4 The policy builder's inputs
`infra/policy-bundle.mjs` takes the output files of the other tools unchanged (its header lists them), so nobody merges files by hand. The measurements of several accounts must agree on Node, the code closure and every
pinned value. Two of the five worker digests that the contract demands have no definition yet (`isolation_acceptance_sha256`, `egress_policy_sha256`, gate `G-LIVE-ADAPTER`). `--worker-not-attested` writes a fixed mark into
both. Worker admission refuses every worker under that mark (`WORKER.PIN_NOT_ATTESTED`), and the builder and the signing tool both print `THIS POLICY ADMITS NO WORKER`. The signing tool refuses every policy with
a live authority, a renewal too, unless both fields carry their own mark (`WORKER_DIGESTS_UNDEFINED`): nobody can review a digest that has no definition. The update that defines the two digests changes this rule. The tool also refuses a policy that
pins a Node option (`NODE_OPTIONS_PINNED`).

The host that builds a policy may be manipulated, so its screen proves nothing. `lib/policy-summary.mjs` therefore makes one text for both tools, and the signing device shows **every** value of `live_authority` itself, for a
first policy and for a renewal: the authority keys, the accounts with their SIDs, the runtime pin, the helpers, the worker, the containment and the transports. The owner compares them there with what the key, account and
measuring tools printed when the values were made. For a renewal it also lists each value that differs from the parent, old and new.

The runtime pin now allows the names `ProgramFiles(x86)` and `CommonProgramFiles(x86)`. Windows sets both in every 64-bit process; without them no measured account could have passed. The runtime check refuses every name that
starts with `NODE_`, `OPENSSL`, `SSL`, `UV_` or `ICU_` and every name that ends in `_PROXY`, in any letter case, also when the signed pin allows it. A list of known names had missed `NODE_COMPILE_CACHE`, which Node 24 obeys. The builder
prints which accounts measured each extra name.

### §4.5 The reader service
`transports/reader/reader-main.mjs`, run as `dh3-reader`, has the modes `init`, `serve`, `measure` and `evidence`. `init` makes the state once, for the ledger that the signed policy names, and refuses existing state. `serve`
refuses when a state file is missing, because an empty acceptance store would make a used grant usable again. The last act of `init` is an empty marker file, `initialized`; without it `serve` refuses, so an `init` that was cut off is
never served. The reader has **no ledger and no candidate repository** in this update: both are objects that refuse every use.
`evidence` writes the service's own acceptance rows (digests and codes only) to a file for the reviewer. It writes no row, but opening the store can leave SQLite's `-wal` and `-shm` files beside it.

The operation `read_runtime` gives the address of every endpoint it asked, reachable or not. The addresses come from the unsigned configuration, so the reviewer of the evidence for `G-PRODUCTION-READER` must compare them with the
real production addresses.

### §4.6 Signing an acceptance grant
`ops/owner-signer/grant-cli.mjs` runs on the signing device. The request file names only the gate, the baseline commit, the policy revision and the calls. The tool takes accounts and pins from the signed policy, builds the
grant itself, shows every call with its arguments, and signs after a typed phrase. A grant lives at most 2 hours and never longer than the policy.

This tool and `policy-cli.mjs` share three rules. A document is checked for kind and size before it is read. The time shown is named as this device's clock, to be compared with the host's before signing. A root key file without a
passphrase gives a warning just above the phrase, not a refusal.

### §4.7 The acceptance client
`ops/acceptance/acceptance-main.mjs`, run as `dh3-acceptance`, writes one request per gate (`prepare`) and runs the signed grants (`run`). It is the weak side by design: it holds no key, and the services check everything
themselves. A grant is started at most once, whatever became of the run.

## 5. Gate dispositions
Closing a gate here means that its recorded requirement is met by the owner's host runs on reviewed code. It never means that a residual is closed, a live component exists, or anything is active.

### §5.1 G-CRED-ISOLATION
Requirement: the Claude login is the only credential in the worker, and the sanitizer and the residue checks are proven under the real account (docs 15 and 16; owner step of doc 86 §5.3). All runs are from 2026-12-26, as
`dh3-worker`, on the installed code of §2 and the golden image `2a2ac33e89dd5adc0a3a06283cc0d7ff187a32939ee1b15e395b7fb7e80f93c8`:
- `verify-isolation` with the login disk set aside: PASS in all 13 scenarios (03:31:38Z to 03:34:30Z, WHPX).
- `verify-login-residue` with the real login in place: PASS (03:38:25Z to 03:38:55Z). All 13 plants were there before the discard and none after it. The scan found all 3 planted credentials. The login disk did not change,
  the throw-away copy was removed, and the CLI still accepted the login afterwards.
- The login is the only credential the worker user can read. The scan also found the SSH host key of the guest and copies of it in the cloud-init folder; only root of the guest can read them.
- The probe at 03:49Z then used the same login for a real request.

**Residuals kept open:** `R-GUEST-RELAYED-FACTS`, `RESIDUE-SCAN-SCOPE`, `RESIDUE-KEPT-VALUES`, `RESIDUE-RUN-CURRENCY`.
- R-GUEST-RELAYED-FACTS: the survey runs inside the worker guest and its result comes through it (accepted in doc 84 §4.1). The host itself checks the hash of the login disk, the attached drive and the golden image.
- RESIDUE-SCAN-SCOPE: installed packages and the pinned Claude binary under `/usr` and `/opt` are not scanned (`/usr/local` is), and a compressed or encoded credential is not found.
- RESIDUE-KEPT-VALUES: the sanitizer keeps some keys of `.claude.json` and extra fields beside the login by design, so a value there survives the discard.
- RESIDUE-RUN-CURRENCY: both results are for one code closure and one golden image. The next pin or provision makes them stale. That does not reopen this gate, but both runs are repeated before activation.

**Disposition: CLOSED**

## 6. Additions in other documents
- Doc 15, last section: the residue check has run on the real host.
- Doc 82 §4: the host runs of 2026-12-26.
- Doc 86 §8: which of its open points this change answers, and the measured time of a signed owner decision.
- Doc 63 §9 and §13: the authority keys, the grant tool and the new inputs of the policy builder.

## 7. Order of the first real run (owner; nothing here has been done)
Before the first key:
1. The real authority keys are made only after the everyday account is a standard user and `dh3-admin` does the administrator steps (owner decision 2026-12-25).
2. Every account of `custody.mjs ROLE_ACCOUNTS` exists. The user `PATH` value of each service account is removed: Windows may give each account a different default, and one policy pins one value for all.
3. No machine-wide environment name that the runtime check always refuses: a name that starts with `NODE_`, `OPENSSL`, `SSL`, `UV_` or `ICU_`, or ends in `_PROXY`. On this host `OPENSSL_CONF` is one. Every folder in the machine `PATH` is writable for administrators only.
4. The owner creates the read-only GitHub App for the reader.

Then:

| Step | Account | Program |
|---|---|---|
| 1 | each authority and issuer account | `authority-keygen.mjs generate`, `issuer-keygen.mjs generate`, with the prepare and seal phases of doc 63 §9 |
| 2 | `dh3-controller` | `init-ledger.mjs create` |
| 3 | each service account of this run | `measure` of its own program |
| 4 | owner, from the installed code | `policy-bundle.mjs build --worker-not-attested` |
| 5 | signing device | `policy-cli.mjs sign-policy`, after comparing the revision |
| 6 | owner | the signed policy into the service folder of `dh3-reader` **and** of `dh3-acceptance`; its revision as `policy_pin` into both configurations |
| 7 | `dh3-reader` | `reader-main.mjs init` once, then `serve` |
| 8 | `dh3-acceptance` | `acceptance-main.mjs prepare` |
| 9 | signing device | `grant-cli.mjs`, one signature per request |
| 10 | `dh3-acceptance` | `acceptance-main.mjs run` |
| 11 | `dh3-reader` | `reader-main.mjs evidence` |
| 12 | review session | `checkAcceptanceEvidence` over the run folders and the exported rows |

- The signing kit is built from the commit whose code closure the policy pins, and its folder name holds that commit. Nothing checks this by itself: a kit from another commit can name a call wrongly on the screen.
- The terminal of the signing device needs a scroll-back buffer, and the owner reads from the line `OWNER POLICY SIGNING` down. A long `PATH` can move the keys and accounts above it off the screen.
- `measure`, `init` and `serve` of one account are all started in the same way. Another logon type can give the process another environment, and the runtime check then refuses. A scheduled task for `serve` needs its time limit
  switched off: the default of Windows ends a task after 72 hours.
- The service accounts need read access to the configuration folder and to its rights. The PowerShell collectors have never run under these accounts.
- The key file of the GitHub App is **copied** into the service folder, never moved: a moved file keeps its old rights and is refused.
- `production_run_ids` in the configuration of the acceptance program is an owner input: the artifacts to read must be fixed before the owner signs.
- The time window of a grant starts at the clock of the signing device. If that clock is ahead of the host, the service refuses with `ACCEPTANCE.GRANT_NOT_CURRENT` until the host reaches it.
- The four gates that this run can close need their own record and an owner decision.

## 8. Verification
- New tests cover §4 with 82 permanent mutations, M932 to M1013. Each one was detected. Older mutations whose text moved were changed with the code and detected again; `M153` belongs to a pinned list and has a recorded amendment.
- The complete V3 suite passed on Windows on `0a74147d`, the commit with the corrections of the first two reviews: 1854 of 1854, none skipped (1805 on the baseline). The changed suites also passed on Linux.
- Two independent security reviews read the complete change: the owner and key tools, and the services. Both ended with GO WITH CHANGES and no blocker. The one high finding was that the signing device did not show
  `live_authority`; §4.4 describes the correction. Every other finding is corrected in the code or recorded in §7 and §9. They are read-only AI reviews, not an external audit.
- A third security review read the corrections. It confirmed all of them and ended with GO WITH CHANGES: a renewal could still drop the two marks. That is now refused, and its smaller points on the display, the Node options and the
  `ICU_` names are corrected too. Two points are left to the owner and not checked by code: a long `PATH` (§7), and test or expired keys, which the key table on the signing device shows. These last corrections are covered by tests and by M1008 to M1013; the result of their own review is recorded in the pull request.
- The complete run on the final commit is recorded in the pull request.

## 9. Limits and open work (recorded, not closed here)
- Nothing in §4 has run under its real account. The tests use a synthetic policy, a stand-in for the pipe helper and a GitHub double.
- A later update changes the code. It then needs a new policy signature, re-pin, installation and isolation run. A gate closed on this update stays closed by its record.
- A signed policy lives at most 30 days, and the builder still makes only the first one.
- Before any controller starts, the sources of the generation epoch and of the revocation chain must be configured. They belong to the update that adds the authority services.
- The builder takes the image digest and the CLI version from the provisioning record and computes the settings digest from its own code. It does not prove that the image holds those settings. This has no effect while the policy
  admits no worker.
- The signing device shows the digests of the code closure and of the transports, but the owner has no independent value to compare them with: they come from the host that built the policy.
- A running service checks only the expiry of its policy again. A new policy, or the removal of an account or a key, takes effect when every service has been stopped and started.
- The revocation witness of the reader is written without a forced write to the disk. After a power loss `init` and `serve` can both refuse. The owner then deletes the state folder and runs `init` again. This is allowed only before the
  first grant was used, because a new acceptance store has forgotten the used grants.
- An emptied `acceptance.sqlite` makes used grants usable again until they expire. Only the `dh3-reader` account itself or an administrator can do that.
- `infra/service-task.mjs` makes and checks the scheduled task of `dh3-worker` only. The reader and the other service accounts have no such tool yet, and no start of a service under a scheduled task has been tried.
- Task Scheduler ends a task without a signal, so `status.json` can still say `serving` after the service has stopped.
- The "not attested" mark is enforced where the controller admits a worker. The supervisor does not look at it when it takes an acceptance request. No supervisor starts in this update; the update that starts one must refuse session
  writes under a marked pin.
- `authority-keygen.mjs` can be stopped after it wrote the key and before it printed the public half. The directory is then not empty and every later run refuses. No policy names that key: the owner deletes the directory and starts
  again with a new one. Before the seal phase the account of the role can replace its own key. `check-seal` does not compare the key, because an administrator would have to read the private file for that. The reader refuses at its
  start a key that is not the one in the policy; the services of the three authorities must do the same.

27 gates stay open or prepared.

## 10. Publication procedure
Implementation PR (draft) → independent review → the owner re-pins from the reviewed commit inside that PR → the complete V3 suite on the branch → a register-only PR adds PT-0026 with the exact
digests → the owner merges PT-0026 → an ordinary merge of `origin/main` into the implementation PR → fresh CI Gate and Staging Gate on its exact head → the owner merges it → installation of the
new pin → `dh3 stop` → login disk set aside → `dh3 provision` → `dh3 verify-isolation` → login disk put back → `dh3 verify-login-residue` → the attestation and the probe. No protected proposal is part of this change. Until
PT-0026 is on trusted `main`, Staging is expected to refuse the re-pinned PR. The results of 2026-12-26 become stale with the new pin; that does not reopen a gate.
Observed results are recorded only once observed (UNOBSERVED at writing).
