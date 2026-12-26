# Developer Harness V3 — 16 Owner Setup, Operation and Recovery Guide (D3.3)

**V3 is inactive.** Nothing below starts autonomous work, and nothing enables Bypass Permissions. All commands run from a PatelRep checkout:

```
node scripts/developer-harness-v3/bin/dh3.mjs <command>
```

Everything D3.3 installs lives in **one folder**: `%LOCALAPPDATA%\PatelRep\dh3` (QEMU, images, the worker VM, controller state, evidence).
No administrator rights, driver, service, network adapter, PATH change or host-wide setting is created by the scripts. Your WSL distros, Docker
Desktop, `.wslconfig`, pagefile, Hyper-V/VBS/Memory Integrity, Defender and firewall are never touched.

## 1. Everyday commands

| You want to… | Command | What happens |
|---|---|---|
| Check everything | `doctor` | one line per check with a reason code and, where needed, the exact fix |
| Install / repair the free VM runtime | `setup` (`--dry-run` to preview) | user-scope QEMU (official MSYS2 package, GPG/pacman-signature verified), Debian 13 image (sha512 pinned), Claude Linux binary (npm integrity pinned) |
| Build the worker image (once) | `provision --wait-minutes 45` | waits for memory headroom, boots once with cloud-init, installs git/ripgrep and the pinned Claude, makes the golden image read-only |
| Start / stop the worker | `start` · `stop` | start waits for memory headroom automatically; stop is graceful → forced → verified |
| Wipe the task disk | `reset` | discards the task overlay; golden image and your login are kept |
| See health | `status` · `monitor --samples 20 --interval 15` | VM liveness from host facts; host memory/commit/paging/CPU/disk and the admission decision |
| Prove isolation | `verify-isolation` | runs the 13-scenario adversarial suite against the real VM, writes `evidence\isolation-acceptance.json`. It refuses to run while the worker holds a real login: set the login disk aside before `provision` and put it back after this run (82 §4) |
| Prove that the login is the only credential, with the login in place | `stop`, then `verify-login-residue` | works on a throw-away copy layer and only reads the login disk; writes `evidence\login-residue.json` (15, last section). After a new install the order is: `stop`, login disk set aside, `provision`, `verify-isolation`, login disk back, `verify-login-residue`, then O-3 |
| Remove all D3.3 infrastructure | `remove --dry-run`, then `remove` | stops the VM, deletes only the paths recorded in the setup manifest (all inside the one folder) |

The governor **waits instead of asking you** when memory is short. If it keeps waiting while you work, that is expected on this 16 GB laptop: the
worker needs about **5.5 GB available** (3 GB VM + 0.5 GB QEMU + 2 GB left for you). You never have to free memory; if you *want* it to start sooner,
closing large apps (browser tabs, Docker Desktop) is your choice.

## 2. Owner-only one-time actions (the harness never does these)

| # | Action | Why | Exactly how |
|---|---|---|---|
| O-1 (**done** 2026-11-25: `RUNTIME.WHPX ok`, acceptance run 5 PASS 13/13 under WHPX on the current closure) | **Enable Windows Hypervisor Platform** (admin + reboot) | lets QEMU use the hardware hypervisor (WHPX) instead of slow software emulation (TCG). It does **not** disable VBS, Memory Integrity or WSL — they keep running. | Start → "Turn Windows features on or off" → tick **Windows Hypervisor Platform** → OK → reboot. Or elevated PowerShell: `Enable-WindowsOptionalFeature -Online -FeatureName HypervisorPlatform` then reboot. Afterwards `doctor` shows `RUNTIME.WHPX ok`; re-run `provision` and `verify-isolation` (the isolation evidence is accelerator-specific). |
| O-2 | **Log in to Claude inside the worker** | the only credential the worker ever holds | `start`, then `login` (it first resets the worker to a fresh task disk); open the printed URL in your browser, approve, paste the code back. The harness relays your terminal to the VM and never reads the bytes. Then `auth-check` must show `verified: true, plan: claude_max_5x`. |
| O-3 (done once on 2026-12-25, doc 86 §5.2; the fact lasts 6 h, so repeat it right before activation) | **Attest that usage credits (extra usage) are OFF** | the CLI exposes the provider's overage status only inside a request; one minimal probe is needed to read it | confirm in claude.ai → Settings → Usage that usage credits are off, then `attest-extra-usage-off`, then `probe-subscription` (one Haiku request, no tools). `doctor` → `SUBSCRIPTION.EXTRA_USAGE_VERIFIED_OFF ok` only if the CLI stream (relayed from the VM) reports overage disabled, and only for 6 h. The attestation is one-shot and expires after 24 h. This is a corroborating check; the binding control is your account setting. |
| O-4 | Decide the **Consumer Terms** question (see 17 §4) | Anthropic's terms restrict automated access with a subscription except where explicitly permitted | owner decision; V3 stays inactive until it is made |
| O-5 | Keep "sleep when plugged in" = **Never** (already measured: Never) | a sleeping host stops the worker | Settings → System → Power |
| O-6 (recommended before activation) | Outbound firewall rule for QEMU (admin) | defence in depth if QEMU's user-mode network were ever bypassed | elevated PowerShell: `New-NetFirewallRule -DisplayName "DH3 QEMU loopback only" -Direction Outbound -Program "$env:LOCALAPPDATA\PatelRep\dh3\runtime\msys64\ucrt64\bin\qemu-system-x86_64.exe" -RemoteAddress Internet,Intranet -Action Block` |
| O-7 (recommended before activation) | Run QEMU as a dedicated low-privilege Windows account (admin to create) | a QEMU escape would otherwise run as you | design in 17 §3; not implemented in D3.3 |

## 3. Recovery

| Symptom (`doctor` / `status` code) | Meaning | What to do |
|---|---|---|
| `RESOURCE.*_HEADROOM_INSUFFICIENT`, `waiting_resources` | not enough free memory now | nothing; it resumes by itself. Optional: close apps |
| `ISOLATION.ACCEPTANCE` status `FAIL` with scenario 9 `S9.HOST_CPU_CONTENDED` | a host-CPU sample during the burn could not be measured even after the bounded retries (15, "Run 5" and defect D-3, resolved by `62f6a40f`). The run's `host_cpu_sampling` evidence names the `SAMPLER.*` or `COUNTER.*` error of every attempt | nothing is damaged and V3 stays inactive. Read the attempts in the run file first. A re-run on an unchanged closure is allowed (`verify-isolation`, about 3 minutes), but do not treat a pass obtained by repetition as a fix: every run is kept in `evidence/` and a repeated failure needs your review |
| `ISOLATION.ACCEPTANCE` status `STALE` (`TRUSTED_CODE_CHANGED`, `GOLDEN_IMAGE_CHANGED`, `PROBE_VERSION`) | the last PASS was recorded for different trusted code, image or probe | `verify-isolation` again (after `provision` if the image changed) |
| `RESOURCE.MEMORY_CRITICAL` | host < 1 GB available | new work stops; running VM keeps its fixed RAM. If the desktop is sluggish: `stop` |
| `VM.ALREADY_RUNNING_OR_UNKNOWN` | a VM record exists and liveness could not be disproved | `status`; if both pids are gone, `stop` clears it |
| `RECOVERY.PID_REUSED` / `RECOVERY.LIVENESS_UNKNOWN` | the recorded pid now belongs to something else, or liveness can't be read | the harness refuses to act (fail closed); run `status`, then `stop` |
| VM will not boot / SSH timeout | broken task overlay | `reset`, then `start` |
| Golden image damaged | provisioning interrupted | `provision` again (rebuilds golden; your login on the separate home disk is kept) |
| `AUTH.LOGIN_EXPIRED` / `OWNER_AUTH_EXPIRED` | your Claude login in the VM ended | O-2 again |
| `SUBSCRIPTION.STATE:exhausted` | five-hour/weekly allowance used up | nothing; waits for the provider's reset time (or 15 → 60 min backoff when none is reported) and resumes |
| `AUTH.EXTRA_USAGE_ENABLED` / `unauthorized_billing` | the provider reported usage credits on/in use, or an API key was active | turn usage credits off in claude.ai Settings → Usage; then O-3 again |
| Worker never becomes reachable after boot (SSH refused) | the home sanitizer failed and sshd refuses to start (fail closed) | delete the worker's `auth.qcow2` (or `provision` again), then log in again (O-2) |
| `status` shows `login_copy: PRESENT`, or `PROBE.WORKER_RUNS_ON_A_LOGIN_COPY` / `VM.LOGIN_COPY_HAS_NO_EGRESS` | `verify-login-residue` is running, or it was interrupted and left its copy of the login behind | if it is not running: `reset` (stops the VM and deletes the copy; your login disk is untouched) |
| `LOCK.TAKEOVER_BUSY` (also shown as `lock_code` next to `LAUNCH.REASONING_SESSION_ACTIVE`, `GENERATION.FENCE_BUSY` or `WITNESS.CHECKPOINT_STORE_BUSY`), or a `LOCK.AMBIGUOUS` | a leftover **lock takeover file** `<lock file>.takeover` (for example `state\reasoning-session.lock.takeover`, `controller.lock.takeover`, `<fence file>.lock.takeover`): a process that was replacing a dead holder's lock crashed or was killed inside that moment. The safety-relevant locks (reasoning session, controller, ledger recovery, broker generation fence, reader checkpoint store, host test runner) never break such a file automatically, so they refuse until you remove it | 1. confirm that **no dh3 process is running**: `dh3 status` shows no VM, and Task Manager shows no `node.exe` started from `scripts\developer-harness-v3` (or the dh3 worker account), 2. read the file named in the message: if its `pid` belongs to a running process, wait for it, 3. delete only that `*.takeover` file (never the `.lock` file itself), 4. run the command again. A real holder's `.lock` file is never removed by hand; if the dead holder's lock is still there it is taken over automatically on the next start |
| Controller/laptop restarted | a supervised VM may still be running | `status` shows it from host facts; `stop` or `reset` ends it. (Lease re-issue on reattach is a D3.4 orchestrator step; the primitive exists in `worker-lifecycle.mjs`.) |

Emergency stop: `node scripts/developer-harness-v3/bin/dh3.mjs stop` (graceful guest poweroff over SSH → kill of the identity-verified task-owned supervisor, whose Job Object makes
Windows kill QEMU). It never touches any other process.

## 4. What is and is not proven

See 15 (isolation acceptance matrix), 13 (calibration) and 17 (GO/NO-GO). A green PR does not establish runtime isolation.
