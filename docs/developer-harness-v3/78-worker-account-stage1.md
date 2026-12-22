# Developer Harness V3 — 78 Worker account, stage 1: running `dh3` as `dh3-worker`

**Status: design, one owner tool and a procedure. Nothing here closes a gate, activates V3, starts autonomous work or changes the V2 policy.** Every step marked
*owner* is performed by the owner in their own shell; no developer-harness session performs it. Gates: `G-WORKER-ACCOUNT`, `G-EGRESS-FIREWALL`, `G-FULL-WORKER`
(`orchestrator/activation-gates.mjs`). Target topology: doc 63 §1 (AC-8). Owner setup baseline: doc 16 §2 (O-6, O-7).

## 1. Why

QEMU still runs as the owner (doc 17 B2 / S9): a QEMU escape would land with the owner's files and credentials. Doc 63 §1 assigns the worker VM supervisor,
QEMU, the overlay and the Claude login inside the guest to a dedicated standard account `dh3-worker`, whose D3.3 root is `%LOCALAPPDATA%\PatelRep\dh3`
resolved in **its own** profile and which owns nothing of another account.

## 2. Host prerequisites (owner)

1. `dh3-worker`: a standard local user (member of `Users` only, never `Administrators`), password required, never expiring, not changeable by the account;
   its profile created once (`runas /user:dh3-worker "cmd /c echo profile created"`).
2. Its root `C:\Users\dh3-worker\AppData\Local\PatelRep\dh3`: inheritance removed; full control for `dh3-worker`, `SYSTEM` and the owner (recovery) only.
3. Outbound firewall (doc 16 O-6) for **`dh3-worker`'s** QEMU binary, `…\dh3-worker\AppData\Local\PatelRep\dh3\runtime\msys64\ucrt64\bin\qemu-system-x86_64.exe`:
   `-Direction Outbound -RemoteAddress Internet,Intranet -Action Block` (loopback stays allowed). While QEMU still runs from the owner's profile, an interim
   rule of the same shape covers that binary; it is deleted in step 5.
4. **No side doors.** A process running as `dh3-worker` can modify every folder that `Users`, `Authenticated Users` or `Everyone` may write. Before QEMU runs as
   `dh3-worker`, no such folder may hold (a) a repository checkout or other code the owner runs, (b) a folder on the owner's `PATH` (program or DLL planting),
   or (c) credentials. Folders created at the root of the system drive inherit `Authenticated Users: Modify`; lock each relevant one down (owner, `SYSTEM`,
   `Administrators`; add `Users:RX` only where other accounts must run its programs) and re-scan until no item is writable by those principals.

## 3. Design (stage 1)

### 3.1 The code: a read-only pinned copy

`dh3-worker` must run exactly the pinned code, must be unable to change it, and must never read the owner's repository (it lives in the owner's profile next to
untracked secrets). `infra/worker-code.mjs` (owner-run, elevated) installs a copy at **`%ProgramFiles%\PatelRep\dh3-code\<reviewed sha>\`**:

* the pin is read from a **full commit sha** (`--pins-ref`, trusted `main`) as a git object — `docs/developer-harness-v2/bypass-scopes.json`, execution `dh3-cli`
  — never from the working tree; its closure definition must be exactly `scripts/developer-harness-v3/` + the two contract JSON files minus `tests/`;
* the files are read from the pin's `reviewed_source.ref` as git objects through the hardened git (`authority/trusted-git.mjs`, replace refs ignored), regular
  blobs only; the file set must **equal** the pinned set and every LF-normalized sha256 must equal the pin **before anything is written**;
* the target must not exist; the base and the empty target must pass the ACL check (owner and every write-capable ACE: `Administrators`, `SYSTEM` or
  `TrustedInstaller`) before a file is written;
* afterwards the copy is re-verified with `isolation/acceptance.mjs closureIdentity` (the identity `verify-isolation` records) and the ACL check repeats over
  every item; any failure removes the target. `dh3-worker-code.json` records the pins commit, the reviewed commit and the closure digest.

`Program Files`, not `ProgramData`: under `ProgramData` any user, `dh3-worker` included, can create a folder and would own it (and an owner can always change its
own ACL), so a hostile process could pre-create the target. Under `Program Files` only administrators create anything. A new pin is a new versioned folder.
A copy without `.git` records `git_head: null` in `verify-isolation` evidence; the closure digest is the identity the acceptance rules use, and it is compared
with the pin by the same rule as `bypass-pins.mjs`.

### 3.2 The runtime: a dedicated pinned Node

`%ProgramFiles%\PatelRep\node-v24.24.0-win-x64\node.exe`, from the official zip, sha256 checked against `SHASUMS256.txt` (optionally its signature). V3 is
certified on exactly Node 24.24.0 in CI (`ci/assert-runtime.mjs`); a shared system Node changes with any installer. Its path and sha256 become the
`trusted-runtime` pin in stage 2.

### 3.3 Running `dh3` as `dh3-worker`

No code change: `bin/dh3.mjs` resolves its root from the running account's `%LOCALAPPDATA%` (`infra/layout.mjs defaultRoot`, AC-8), so a command started as
`dh3-worker` uses `dh3-worker`'s root. Stage 1 commands run in a console opened with `runas /user:dh3-worker`. `dh3 start` hands QEMU to a detached
`job-supervisor.ps1` (`runtime/vm-controller.mjs startVm`, `Start-Process`), so the VM does not depend on that console.

### 3.4 Migration

Fresh `setup` + `provision` as `dh3-worker` (artifacts are downloaded and verified against `infra/artifacts.json` again); nothing is copied from the owner's
root. Only after a passing `verify-isolation` as `dh3-worker` is the owner's root removed (`dh3 remove`, as the owner) and the interim firewall rule deleted.

### 3.5 Stage 2 (not in this document)

The live worker supervisor service (`transports/supervisor/supervisor-service.mjs`) is the long-running process; the `G-WORKER-ACCOUNT` owner step launches it
through a **scheduled task** as `dh3-worker`. It needs the signed policy, the trusted-runtime pin (3.2 + this copy), the native pipe helper and the controller
account. Open checks recorded for stage 2: the task logon type (S4U, no stored password, versus a stored password) and process lifetime under Task Scheduler.

**Amendment (doc 82).** The owner's own entry on the `dh3-worker` root (section 2, item 2) is a stage 1 recovery convenience. Before the live supervisor service starts it is
removed (`infra/accounts.mjs worker-root-plan`): the service refuses a root that grants anyone except the account, `SYSTEM` and Administrators. From then on the owner reads that
root, evidence included, from an elevated window. The `dh3` CLI is unchanged.

## 4. Owner procedure (stage 1)

Each block is for a PowerShell window; lines are short so a terminal does not wrap them.

**Step 1 — Node pin (elevated).**
```powershell
$v = "v24.24.0"; $z = "node-$v-win-x64.zip"; $u = "https://nodejs.org/dist/$v"
Invoke-WebRequest "$u/$z" -OutFile "$env:TEMP\$z"
Invoke-WebRequest "$u/SHASUMS256.txt" -OutFile "$env:TEMP\SHASUMS256-$v.txt"
$want = ((Select-String -Path "$env:TEMP\SHASUMS256-$v.txt" -Pattern " $z$").Line -split ' ')[0]
$have = (Get-FileHash "$env:TEMP\$z" -Algorithm SHA256).Hash.ToLower()
if ($want -ne $have) { throw "node zip sha256 mismatch" }
Expand-Archive "$env:TEMP\$z" -DestinationPath "$env:ProgramFiles\PatelRep"
```

**Step 2 — install the pinned code (elevated, from a clean checkout of trusted `main`).**
```powershell
$m = git rev-parse origin/main
node scripts\developer-harness-v3\infra\worker-code.mjs install --pins-ref $m --dry-run
node scripts\developer-harness-v3\infra\worker-code.mjs install --pins-ref $m
node scripts\developer-harness-v3\infra\worker-code.mjs verify --pins-ref $m
```

**Step 3 — run `dh3` as `dh3-worker`.** Open `runas /user:dh3-worker "powershell -NoProfile"`, then in that window (use the `target` printed by step 2):
```powershell
$node = "$env:ProgramFiles\PatelRep\node-v24.24.0-win-x64\node.exe"
$code = "<target printed by step 2>"
$dh3 = "$code\scripts\developer-harness-v3\bin\dh3.mjs"
& $node $dh3 doctor
& $node $dh3 setup --dry-run
& $node $dh3 setup
& $node $dh3 provision
& $node $dh3 verify-isolation
```
`login`, `auth-check`, `attest-extra-usage-off` and `probe-subscription` wait until `G-PROVIDER-AUTH` is decided (they bind the account's billing path).
The full-size worker (`G-FULL-WORKER`) is a separate run of `provision` + `verify-isolation` at the full size (doc 16).

**Step 4 — evidence (owner shell).** Account facts (`Get-LocalUser`, `Get-LocalGroupMember Administrators`); `icacls` of the worker root and of the code copy;
`worker-code.mjs verify` output; the QEMU process owner while a VM runs:
```powershell
$q = Get-CimInstance Win32_Process -Filter "Name='qemu-system-x86_64.exe'"
$q | Invoke-CimMethod -MethodName GetOwner
```
the `verify-isolation` evidence file from the worker root, its closure digest compared with the pin, and a negative test from the `dh3-worker` window: reading
the owner's profile must fail with access denied.

**Step 5 — retire the owner-profile install (owner, after a passing step 3).** `dh3 remove --dry-run`, then `dh3 remove`, run as the owner from the owner's
checkout; then `Remove-NetFirewallRule` for the interim rule.

**Rollback.** As `dh3-worker`: `dh3 stop`. Elevated: delete `%ProgramFiles%\PatelRep\dh3-code\<sha>`. The owner's install is untouched until step 5.

## 5. Open check (decided during step 3)

**WHPX for a standard user.** Whether QEMU running as `dh3-worker` can use the Windows Hypervisor Platform accelerator is observed at `verify-isolation`
(the accelerator is recorded). If it requires membership of `Hyper-V Administrators`, that is an owner decision (the group controls Hyper-V); without it the
worker runs with TCG emulation.

## 6. Gate closure (separate, reviewed)

Stage 1 produces evidence; it closes nothing. `G-EGRESS-FIREWALL`: the rule plus a `verify-isolation` run under this configuration. `G-WORKER-ACCOUNT`: the
step 4 evidence plus the stage 2 scheduled-task launch. `G-FULL-WORKER`: the full-size run as `dh3-worker`. Each closure is a reviewed change of the gate
register with its evidence binding, an owner re-pin of the dh3 closure and a protected-transition entry. Adding `infra/worker-code.mjs` itself changes the
dh3 closure: after review the owner re-pins it (`bypass-pins.mjs --write --from-ref <reviewed sha>`) as for any closure change.
