# Developer Harness V3 — 79 Worker-gate closure record: G-EGRESS-FIREWALL and G-FULL-WORKER

**Status.** Owner-agreed closure plan (2026-12-19), pending review and protected landing of the register change it justifies
(`scripts/developer-harness-v3/orchestrator/activation-gates.mjs`). It takes effect only when the reviewed implementation commit has landed on trusted `main`
through the protected procedure (§8), the owner has re-pinned the dh3 closure through a protected-transition entry (PT-0012) and the post-merge evidence has
been recorded. It activates nothing: V2 and DH-01 remain authoritative, V3 remains **inactive**, `activation.active_actions` stays `[]`, and live execution
stays refused by the 36 gates that remain unclosed. After the change the register holds **43 gates: 30 open, 6 prepared, 7 closed**. Historical documents
(docs 13, 15, 16, 17, 63, 77, 78) are not rewritten; this record supersedes nothing in them.

## 1. Scope and sources
This record answers doc 78 §6 for two of its three gates: `G-EGRESS-FIREWALL` (the O-6 outbound rule plus a `verify-isolation` run under that configuration)
and `G-FULL-WORKER` (the full-size run as `dh3-worker`). The third, `G-WORKER-ACCOUNT`, needs the stage 2 scheduled-task launch and stays open (§5).
Sources: docs 13, 15, 16 (§2 O-6, O-7), 17 (§1, §3), 63 (§1 and its evidence-regeneration list), 77 (precedent), 78; `isolation/acceptance.mjs`,
`isolation/acceptance-rules.mjs`, `runtime/resource-governor.mjs`, `runtime/vm-controller.mjs`, `infra/layout.mjs` and `infra/worker-code.mjs` at trusted `main`.

## 2. Baseline (read 2026-12-20)
| Item | Value |
|---|---|
| Trusted `main` | `79b141124998fa0c3754300a895586379ddfcc14` (merge of PR #311, 2026-12-19), equal to `origin/main` when read |
| `dh3-d33` / `dh3-cli` pin | `reviewed_source.ref` `e87d1767aff8f7626e00d5b784a711ebba466d82`, pinned 2026-12-19, 249 files, closure digest `a1b3d44ee8a25760afe5e5cbc277fd517119963385b8a15727f4bed5c4463310` (re-pin PR #311, PT-0011 through register PR #312) |
| Worker code copy | `%ProgramFiles%\PatelRep\dh3-code\e87d1767aff8f7626e00d5b784a711ebba466d82`, 249 files, closure digest `a1b3d44e…`; `worker-code.mjs verify` ok elevated and as a standard user; only administrators can write (owner-run, 2026-12-19, doc 78 step 2) |
| Worker runtime | `%ProgramFiles%\PatelRep\node-v24.24.0-win-x64\node.exe` (official zip, sha256 checked against `SHASUMS256.txt`, doc 78 step 1) |
| Account | `dh3-worker`: standard local user, member of `Users` only; `Administrators` holds the built-in Administrator and the owner only (doc 78 step 4) |
| Worker root | `C:\Users\dh3-worker\AppData\Local\PatelRep\dh3`: inheritance removed; full control for `dh3-worker`, `SYSTEM` and the owner only |
| QEMU | 11.1.3 from MSYS2 package files pinned by sha256 in `infra/artifacts.json` (PRs #307, #310), at the `infra/layout.mjs` path `<root>\runtime\msys64\ucrt64\bin\qemu-system-x86_64.exe`; observed file sha256 `d0343ee35fc78d25c1207780acfc15fe12d893134347ddc36082cd1aaa605f9d` (observation only, not a pin) |
| Owner-profile install | removed 2026-12-19 with its interim firewall rule (doc 78 step 5); no QEMU remains in the owner's profile |

## 3. Evidence classes (kept separate)
*Owner-run, owner-reported:* the console output of `dh3 provision` and `dh3 verify-isolation`, run by the owner as `dh3-worker` from the pinned copy and the
pinned Node (a `runas` console guarded by `whoami`) on 2026-12-20 after a restart to free memory. The admission line `full-size admission: True available:
8585 MB` exists only in that output. *Owner-run, independently read:* the evidence file that run wrote,
`C:\Users\dh3-worker\AppData\Local\PatelRep\dh3\evidence\isolation-acceptance.json` (56,215 bytes, sha256
`1795a92fb91d92a14e55bfa5c300dfe14e94bfbebdc6ced96b9677679c301bdf`, owner `HenillSpectre\dh3-worker`, byte-identical to
`runs\isolation-acceptance-20261220T002725Z.json`), read by the review session without executing anything from the `dh3-worker` root; its closure files were
compared with the pin on trusted `main` file by file. *Host configuration, independently read:* the firewall rule and profiles, read by the review session with
`Get-NetFirewallRule` on 2026-12-20. *Protected CI:* this change's CI and Staging (§8, recorded once observed). *Runtime activation:* **none**.
This is an AI-run automated acceptance on the owner's host, not an external security audit; the caveats doc 15 records for guest-reported facts apply unchanged.

## 4. Gate dispositions
Closing a gate here means: its recorded requirement is met by reviewed code, the owner's host configuration and verified evidence. It never means a residual
is closed, a live component exists, or anything is active.

### §4.1 G-EGRESS-FIREWALL
Requirement: a Windows Defender Firewall outbound rule for the QEMU binary as defence in depth if QEMU's user-mode network were ever bypassed (doc 16 O-6,
doc 17 §3 item 3); doc 78 §6: the rule plus a `verify-isolation` run under this configuration; doc 63: isolation evidence is regenerated for the firewall change.
Implementation (owner host configuration, doc 78 §2 step 3): rule `DH3 QEMU loopback only` for the QEMU binary of the `dh3-worker` root, the only QEMU on the
host since doc 78 step 5. Evidence, read 2026-12-20:

| Property | Value |
|---|---|
| Enabled / direction / action | True / Outbound / Block |
| Profile | Any; the Domain, Private and Public profiles are all enabled |
| Remote address / local address / protocol | Internet, Intranet / Any / Any (loopback stays allowed) |
| Program | `C:\Users\dh3-worker\AppData\Local\PatelRep\dh3\runtime\msys64\ucrt64\bin\qemu-system-x86_64.exe` (the `infra/layout.mjs` QEMU path of the `dh3-worker` root) |
| Primary status | OK |

The full-size `verify-isolation` of §4.2 ran as `dh3-worker` with QEMU at that path and this rule in place: verdict PASS, scenarios 1–13 PASS. Scenario 3:
every host port on the user-mode gateway refused, LAN addresses unreachable, user-mode DNS timed out. Scenario 4: the controller and SSH-forward ports refused
from the guest; the proxy denies loopback and host targets. Scenario 5: no resolver, public DNS and direct port 443 unreachable, the proxy denies every target
except `api.anthropic.com:443` (positive control). Scenario 6: every neighbour address unreachable. The host proxy decision log matches the guest's claims
(9 denials; 1 allow, `api.anthropic.com`). Provisioning egress was `deb.debian.org` only (2 decisions). The rule does not touch the runtime path the worker
needs: QEMU's only host connection is the loopback SSH forward, and the guest reaches the host egress proxy through an SSH reverse tunnel
(`runtime/vm-controller.mjs`), so the outbound connection to the allowed host is made by the proxy, a separate host program with its own logged allowlist.
**Residuals kept open:** `FW-PROGRAM-SCOPE` (the rule matches one program path inside the worker root, which the worker account itself can write; another program started by code that escaped into that account is not covered, and account-wide outbound control is not provided because the host proxy must reach the allowed host) and `FW-LAYER-UNISOLATED` (the run proves the combined boundary of the restricted user-mode network, the proxy and the rule; no probe bypasses the user-mode network, so the rule's own blocking is configuration evidence, not an observed block).
**Disposition: CLOSED**

### §4.2 G-FULL-WORKER
Requirement: a full 3 GB worker admitted and validated on this host (doc 17 §1: the D3.3 runs used a 768 MB probe VM; doc 13: the full worker did not fit next
to the owner's normal workload); owner step: close memory-heavy applications, run `dh3 provision` + `verify-isolation` at the full size; doc 63 and doc 78 §6:
the full-size run as `dh3-worker`. Implementation: the unchanged D3.3 governor (`runtime/resource-governor.mjs`): full floor `vm_ram_floor_full_mb` 3072 MB,
so admission needs at least 3072 + 384 (QEMU overhead) + 2048 (host headroom) = 5504 MB available; the VM is the largest size up to 6144 MB that keeps the
headroom. Evidence:

| Item | Value |
|---|---|
| Provision (owner-reported output) | full-size admission at 8585 MB available; VM under WHPX, 5888 MB, 2 vCPU; Claude 2.1.331 `root:root -r-xr-xr-x`, sha512 `2a8d02df…` (host-computed from the npm-integrity-verified package; the guest report matched); golden sha256 `9218a57f…`; guest hardening v1 (vsock and binfmt disabled); 48 s |
| Acceptance run (evidence file) | 2026-12-20T00:27:25.686Z to 00:29:48.178Z; verdict PASS, no reason, no probe error; `probe_version` 3; scenarios 1–13 PASS with no problems; the only limitation is scenario 6 (no WSL or Docker neighbour running) |
| Size | `identity.runtime.ram_mb` 6144 (QEMU `-m 6144M`), above the 3072 MB full floor; 2 vCPU; Job Object memory limit 6656 MB; CPU caps 40 % normal, 5 % binding; QEMU 11.1.3; golden recorded = golden now |
| Scenario 9 at full size | guest allocation OOM-killed (137) with QEMU alive and a 6154 MB working set inside the 6656 MB job limit; host responsive in 7 of 7 samples (minimum 2769 MB available); work per guest CPU-second ratio 0.517 under the cap (expected 0.5, maximum 0.75); capped QEMU host CPU 4.7 % (maximum 6.25 %) |
| Scenario 8 | home fill ends in ENOSPC; guest root 25.1 GB of the 25.8 GB task disk |
| Identity | closure 249 files, digest `a1b3d44e…` (recomputed from the listed files: equal to the recorded digest), equal to the pin `e87d1767…` on trusted `main` `79b14112`, no file missing, extra or different; `git_head` null (a copy without `.git`, doc 78 §3.1) |
| Account | the evidence files are owned by `HenillSpectre\dh3-worker`; the stage-1 probe run (doc 78 step 4) showed the QEMU process owned by `dh3-worker` and an access-denied read of the owner's profile |

**Residuals kept open:** `G-NEIGHBOR-TEST` (scenario 6 ran with no WSL distribution or Docker Desktop running; an active neighbour network was not exercised) and `FULL-WORKER-HEADROOM` (the full-size worker is admitted only with at least 5504 MB available; under the owner's normal workload (doc 13) the governor keeps it waiting, which fails closed but delays work; this run was admitted after a restart).
**Disposition: CLOSED**

## 5. Gates this record does not close
| Gate | Status | Why it stays |
|---|---|---|
| `G-WORKER-ACCOUNT` | open | stage 2 (doc 78 §3.5): the supervisor service launched by a scheduled task as `dh3-worker` needs the signed policy, the trusted-runtime pin, the policy-pinned native pipe helper and the controller account, which wait for the owner root-of-trust ceremony (`G-ISSUER-KEYS`) |
| `G-PROVIDER-AUTH` | open | no independent decision that the unattended subscription-backed architecture is permitted; owner consent is not provider authorization (doc 20) |
| `G-NEIGHBOR-TEST` | open | carried as a residual of §4.2 |
| `G-ATTESTATION` | prepared | needs issuer keys, `G-WORKER-ACCOUNT` and a current acceptance run (§6) |

`G-CRED-ISOLATION`, `G-OWNER-AUTH` and `G-EXTRA-USAGE` also stay open: no login exists inside the worker (doc 78 §4 step 3 defers `login`, `auth-check`,
`attest-extra-usage-off` and `probe-subscription` until `G-PROVIDER-AUTH` is decided), so scenario 13's residue checks ran without a real credential.
`G-D33-FOLLOWUPS` keeps "no QEMU hash pin": the binary comes from sha256-pinned packages at setup, but nothing re-hashes it at launch.

## 6. Acceptance currency after this change
The acceptance run binds the closure `a1b3d44e…`. This change edits `orchestrator/activation-gates.mjs`, which is inside the `dh3-cli` closure, so after the
owner re-pin the recorded acceptance is `STALE` (`doctor`: trusted code changed) until `verify-isolation` runs again from a copy of the new pin. A stale
acceptance does not reopen these gates: each closure is bound to the run above and to trusted `main` `79b14112`. It does mean that doc 17 §3 item 1 (re-run
after any trusted-code change) and `G-ATTESTATION`'s current-run requirement are unmet until the re-run. The owner's post-merge re-install and full-size
re-run are part of the procedure (§8).

## 7. Obligations preserved (none closed by this record)
Every residual and obligation recorded in doc 77 §4 and §7; the gates of §5; `G-RESIDUALS` (Host-header/ECH fronting through the allowed host, same-account
forgery of guest-relayed facts); live worker supervision, credential custody and the owner signer; and the 36 unclosed gates. Nothing here grants production,
activation or delivery authority.

## 8. Publication procedure and post-merge record
Order (as for PR #310, then #311 and #312): the implementation PR (this record, the register, the closure fixture and the tests; exactly one `dh3-cli` closure
file changes, `orchestrator/activation-gates.mjs`; no protected V2 file changes, so it needs no protected-transition entry) → CI Gate and Staging Gate on its
exact head → owner merge with an ordinary merge commit → a re-pin PR (`bypass-pins.mjs --scope dh3-d33 --write --from-ref <reviewed implementation commit>`,
then only `PINS['docs/developer-harness-v2/bypass-scopes.json']` in `enforcement-set.mjs`) whose Staging refuses exactly those two unauthorized protected
changes → a register-only PR adding PT-0012 with their exact from/to digests → owner merges PT-0012 → ordinary merge of `origin/main` into the re-pin PR →
fresh CI Gate and Staging Gate → owner merge → owner DH-01 re-pin from trusted `main` → doc 78 step 2 re-install of the new pin (a new versioned folder) →
full-size `verify-isolation` as `dh3-worker` (a current acceptance again).
Recorded only once observed (UNOBSERVED at writing): the implementation PR and commit, its CI and Staging runs, its merge commit, the re-pin PR, PT-0012 and its
from/to digests, the re-pin merge, the DH-01 reconciliation, the re-installed copy and the post-merge acceptance run.
