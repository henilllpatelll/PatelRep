# Developer Harness V3 — 88 Update B2: the scheduled task of the reader

**Status.** Change record. It takes effect only when the reviewed implementation commit has landed on trusted `main` through the protected procedure (§7) and the owner has re-pinned the dh3 closure through a
protected-transition entry (PT-0027). It activates nothing and closes no gate: V2 and DH-01 remain authoritative, V3 remains **inactive**, and the register keeps the numbers of doc 87 (22 open, 5 prepared,
15 closed, 1 risk-accepted). Historical documents are not rewritten; doc 82 §1 has a dated addition.

## 1. Why
Doc 87 §9 recorded that `infra/service-task.mjs` makes and checks the scheduled task of `dh3-worker` only. The first real run (doc 87 §7) needs one for `dh3-reader`: its `measure`, `init` and `serve` must all start
in the same way, because the runtime check compares the environment of the process with the signed policy, and another logon type can give another environment.

## 2. Change
`infra/service-task.mjs` has a fixed table `SERVICES`. A row holds the account, the program, the task name and the modes. `--service worker|reader` chooses a row and is required, so a forgotten option cannot plan the
task of another service; no argument changes a row.

| Service | Account | Program | Tasks |
|---|---|---|---|
| `worker` | `dh3-worker` | `transports/supervisor/supervisor-main.mjs` | `dh3-worker-supervisor`, `…-measure` (both unchanged), `…-init-custody`, `…-init-fences` |
| `reader` | `dh3-reader` | `transports/reader/reader-main.mjs` | `dh3-reader-service`, `…-measure`, `…-init`, `…-evidence` |

- The printed plan names the account of the row, and the live check resolves the SID of that account on the host. The rules for the exported task are unchanged and are the same for both services: S4U logon, least
  privilege, the pinned `node.exe` started directly, no trigger, no time limit, no automatic restart, every setting explicit. (Corrected by doc 93 §4: Windows leaves two defaults out of an export, and the plan needs a
  password for the registration.)
- Every mode of a program has a task, because `init-fences` of the supervisor and `init` of the reader check the runtime like `serve` does.
- The option for the offline check of a saved export is now `--account-sid` (was `--worker-sid`). As before, a live check refuses it. Two codes have a new name: `TASK.ACCOUNT_SID_INVALID` and
  `TASK.ACCOUNT_NOT_RESOLVED`. The result names the account, a repeated or unknown option is refused, and a configuration file name that the service itself refuses gets no task (one rule, `CONFIG_NAME` in
  `transports/service-common.mjs`).

## 3. Programs without a task
The key tools, `init-ledger.mjs` and the acceptance program run once or on demand, print their result, and do not measure their own runtime. The owner starts them from a sign-in of `dh3-admin` or as a scheduled task of their account, never with
`runas` on the desktop of another user (programs on one desktop can reach each other). So they have no row.

## 4. Order of installation
The tool belongs to the pinned closure, so this change needs a new pin, a new installation and a new isolation run, and host runs on update B alone would become stale with it. The owner decided in chat on 2026-12-26
that update B (merged as PR #350) is not installed by itself: the installation and the host runs of doc 87 §10 happen once, on the pin of this change. Until then the installed code stays `169fd8ab…`.

## 5. Verification
- One new test covers the table: accounts against the custody map, modes against the modes of the programs, the four plans of the reader, the strict check of each, and the refusals. Eight permanent mutations, M1014 to
  M1021, and the older ones of the changed source files were each detected.
- An independent read-only AI security review of the first version ended with GO WITH CHANGES: no critical or high finding, one medium (§6, first point) and six low. The low ones are corrected or recorded in §6. It is not
  an external audit.
- Synthetic exports only. The results of the complete suite and of the review are recorded in the pull request.

## 6. Limits
- Who may start or end a task is neither set by the plan nor checked: the tool leaves the security descriptor that Windows gives a new task. It is not known on this host whether another account, or the service account
  itself, may start or end it without a password. The program and its arguments stay fixed, so nobody gains a right, but `serve` could be ended or `evidence` started at another moment than the owner chose. The owner
  reads the descriptor of the first registered task before starting it: `$s = New-Object -ComObject Schedule.Service`, `$s.Connect()`, then `$s.GetFolder('\PatelRep').GetTask('<task name>').GetSecurityDescriptor(4)`
  (the call was tried on another task of this host on 2026-12-26 and prints the access list as SDDL text). If it is too wide, a later update sets and checks it.
- A task has no console. A refused `measure`, `init` or `evidence` leaves the exit code 2 and usually no reason. A refused `serve` writes `status.json`, but no
  mode does so before the checks of the configuration, the root and the account have passed: an older `status.json` can still be there, so look at its time first. For a refusal that does not depend on the logon, the same command in a window
  of the account shows the code; for the environment, `measure.json` of the measure task shows it.
- (Overtaken by doc 93 §4: the tasks of `dh3-reader` were registered and started, and the account needs the right "Log on as a batch job". Still open is only the environment of the process.) As written on 2026-12-26: no task has been registered or started. It is still unverified on this host that an S4U logon needs no extra right for a standard account, that the export names the account by its SID, and which environment the process
  gets (doc 78 §3.5).
- A task of one mode is a registered definition that stays until the owner removes it. `init` refuses a second run as long as the state folder exists; after the owner deletes that folder (doc 87 §9) the task would
  make a new one.
- The check does not read the configuration file. A task with the configuration of another service passes it, and the program then refuses at its start.
- The other service accounts of the live topology have no row yet. Each gets one with the update that adds its program.

## 7. Publication procedure
As doc 87 §10, with PT-0027: implementation PR (draft) → independent review → the owner re-pins → the complete suite → a register-only PR → an ordinary merge of `origin/main` → fresh CI Gate and Staging Gate on the
exact head → the owner merges → installation and the host runs. Observed results are recorded only once observed.
