# Developer Harness V3 — 82 Native helpers, controller account and the worker service entry (G-WORKER-ACCOUNT stage 2 preparation)

**Status.** Implementation and owner procedure (2026-12-22). It closes no gate and activates nothing: V3 stays **inactive**, and no real key, policy, account or task
exists because of it. Owner decisions 2026-12-21: the scheduled task uses an S4U logon (no stored password); one reviewed change for the whole batch.

## 1. What it adds
| Part | Files | Purpose |
|---|---|---|
| Native helpers | `infra/native-helpers.mjs` (`build`, `plan`, `install`, `verify`, `pins`) | a repeatable build of `native/dh3-{job,exclusion,pipe}-helper.cs` and an elevated install to `%ProgramFiles%\PatelRep\dh3-native\<reviewed sha>\` |
| Launch check (M4) | `native-helper-driver.mjs`, `policy-authority.mjs` | a helper pinned by a real (non-test) signed policy runs only from that directory, and only while the file and its directories are administrator-only |
| Pipe acceptance | `native/acceptance-pipe-windows.mjs`, `native/acceptance-pipe-peer-windows.mjs` | local Windows acceptance of the pipe helper; phase B needs a second account |
| Accounts | `infra/accounts.mjs` (`plan`, `worker-root-plan`, `check`) | owner commands for `dh3-controller`, the worker root change of doc 78, and a strict read-only check |
| Service entry | `transports/service-entry.mjs`, `transports/supervisor/supervisor-main.mjs` | the production start of the worker supervisor |
| Scheduled task | `infra/service-task.mjs` (`plan`, `check`) | the S4U task for `dh3-worker` and a strict check of its exported definition (2026-12-26: also for `dh3-reader`, doc 88) |

## 2. Helper build and trust
The Roslyn compiler with `/deterministic` gives byte-identical output; the legacy Framework compiler does not and is not used. A build in the owner's account proves
that the result is repeatable, not that nobody tampered with it. The elevated `install` therefore runs only from the administrator-only `dh3-code` copy, checks that
copy against the closure digest the owner takes from the merged pull request, rebuilds the helpers in an administrator-only staging directory and refuses unless the
result equals the recorded digests.

## 3. Service entry
Fixed refusal order: configuration (an administrator-only file under `%ProgramFiles%\PatelRep\dh3-service\`), account root, trust root, signed policy and its pin, live
authority, runtime, fences and custody, VM image. Before the key ceremony it always refuses. The accepted policy revision is stored only after serving succeeds. While
serving, an expired policy refuses every request, ends running ones and stops the service. The VM image must equal the signed policy's `worker.image_sha256` at start and
before every boot; previously nothing compared the two before the boot. Session planning and attestation facts stay explicit refusals (G-LIVE-ADAPTER).

## 4. Owner procedure (after merge and re-pin; one step at a time)
1. Re-install the pinned code (doc 78 step 2) and compare its closure digest with the pull request.
2. `native-helpers.mjs build`, review the record, then the block printed by `native-helpers.mjs plan`; then `verify`.
3. The block printed by `accounts.mjs plan`; then `accounts.mjs check` (elevated).
4. The Windows acceptance runs, phase B with `dh3-controller`.
5. Only before going live: `worker-root-plan`, re-provision and `verify-isolation`, then the scheduled task.

Elevated steps started from the owner's everyday account inherit that session's environment, so they do not resist malware already running there. A separate
administrator account used only for these steps avoids that. The commands start from `powershell.exe -NoProfile`.

Host run of 2026-12-22 (code `58d88221`): steps 1-4 were done. Step 3 found three defects in `infra/accounts.mjs`, fixed afterwards: the plan overwrote the tool path, so
its final check could not start; `New-LocalUser` left "password required" off (corrected by hand on the host); and `check` could not parse the user rights, so it always
answered `ACCOUNT.RIGHTS_UNREADABLE`. On the host it also needed `PATHEXT` and `TMP` in its reduced environment, because `secedit` could not run without them.

Host run of 2026-12-24 (code `bde16994`, closure `4ceab1f8…`, 260 files; owner-run): with those fixes merged, re-pinned and re-installed, the elevated `accounts.mjs check`
answered `ok: true` with no problems. `verify-isolation` as `dh3-worker` then gave PASS in all 13 scenarios (16:04:24Z to 16:06:48Z, WHPX, VM 3840 MB, above the 3072 MB
full-size floor). No WSL distribution or Docker Desktop was running, so this run did not exercise an active neighbour network. The native helpers are still the ones built
from `58d88221`.

Second host run of 2026-12-24 (code `c1f1cb68`, closure `799942bf…`, 261 files; owner-run after PR #344): the code was installed again and `accounts.mjs check` answered `ok: true`.
`verify-isolation` as `dh3-worker` gave PASS in all 13 scenarios (20:12:14Z to 20:14:37Z, WHPX, VM 3072 MB, exactly the full-size floor; evidence sha256 `0e510bd5…`). Again no WSL distribution or
Docker Desktop was running. After it, on the same day and code, the owner logged in to Claude inside the worker (`dh3 login`); `auth-check` answered `verified: true`. The first subscription probe was refused, because
the pinned CLI lists built-in plugins the check did not know (doc 85 §4.2).

Host runs of 2026-12-25 (code `44ea4cc8`, closure `a12f60ec…`, 261 files; owner-run after PR #346, times in UTC). The code was installed, `accounts.mjs check` answered `ok: true`, and the worker was provisioned. `verify-isolation` ran three times; all three records are kept:
1. 06:14: INCOMPLETE. No scenario ran, because the worker held the real login. The refusal is correct: scenario 13 would destroy the login.
2. 06:25 to 06:27: FAIL, only in scenario 9; the other 12 passed. The login disk had been set aside and the worker provisioned again. One host sample after the guest allocation had no value, and that counted
   as low memory and as an unresponsive host. The other samples had at least 3045 MB free. A failed measurement is the likely cause; its error was not stored, so this is not proven. Doc 86 §4.2 changes the sample.
3. 06:32:22 to 06:34:45: PASS in all 13 scenarios, same code and same golden image `0d188528…` (WHPX, VM 5120 MB, at least 2716 MB free on the host).

Then the owner put the login disk back; `auth-check` answered `verified: true` and the isolation result stayed current. The subscription probe passed at 06:44:18 (doc 86 §5.2).

Host runs of 2026-12-26 (code `169fd8ab`, closure `8ac40454…`, 264 files; owner-run after PR #348, times in UTC). The code was installed and the worker provisioned (golden image `2a2ac33e…`). `verify-isolation` gave PASS in all 13
scenarios (03:31:38 to 03:34:30, WHPX, VM 4352 MB) with the login disk set aside. The login disk was put back, `verify-login-residue` gave PASS (03:38:25 to 03:38:55), and the subscription probe passed at 03:49 with extra usage off. This time the state kept both usage
windows, so the correction of doc 86 §4.1 works on the real account. The gate record is doc 87 §5.1.

**Order for the login disk, for every later run:** stop the worker, set the login disk aside, `provision`, `verify-isolation`, put the login disk back, then the checks that need the login. The disk must be set aside before
`provision`: only `provision` makes the empty login disk that `verify-isolation` boots with. Keep the disk, which holds the login, in the worker folder of `dh3-worker` as `auth-login-kept.qcow2`. No command uses that name; `reset` and `provision` delete or replace the other disks there. Never keep it in another account's folder, a synced folder or a USB drive. A provision after the PASS makes a new golden image, and the
PASS is then stale. Doc 16 §1 has the full order with `verify-login-residue`.

## 5. Reviews
Independent, read-only AI reviews of the uncommitted batch, not an external audit. Round 1: NO-GO (build tampering) for the helpers, GO WITH CONDITIONS for accounts and
service entry. Round 2: conditions. Round 3: helpers and pipe acceptance GO; the accounts part not fit for owner use until the worker-root command was hardened. Every
finding was fixed or is recorded in §6; the review of the last fixes is recorded in the pull request.

## 6. Not proven yet, and residuals
- **Not run:** the runtime launch check on the installed helpers; the block printed by `worker-root-plan`; S4U behaviour (batch logon right, profile, WHPX, `Global\`
  objects); a real task export.
- Installing `dh3-code` itself still runs from the owner's checkout (doc 78). Administrators can replace installed files. The .NET runtime is not pinned.
- The VM image is hashed and then opened by QEMU: the worker account itself could swap it in between.
- Any local account can create the controller's mutex name first; this blocks the controller but cannot take it over.
- An ACL read can stall its process for up to 120 s; it then refuses.
- Reader, notifier and controller entries are not included.

## 7. Gates
None closes. `G-WORKER-ACCOUNT` still needs the signed policy, initialized fences and a scheduled-task run with an admitted controller. `G-CONTROLLER-EXCLUSION` still needs a
policy-pinned helper, the generation authority and a live acquire, kill and reconcile run as `dh3-controller`.
