# Developer Harness V3 — 80 Batch A gate closure record: G-D33-FOLLOWUPS, G-CLI-EFFORT and G-NEIGHBOR-TEST

**Status.** Owner-agreed closure plan (2026-12-20), pending review and protected landing of the register change it justifies
(`scripts/developer-harness-v3/orchestrator/activation-gates.mjs`). It takes effect only when the reviewed implementation commit has landed on trusted `main`
through the protected procedure (§8), the owner has re-pinned the dh3 closure through a protected-transition entry (PT-0014) and the post-merge evidence has
been recorded. It activates nothing: V2 and DH-01 remain authoritative, V3 remains **inactive**, `activation.active_actions` stays `[]`, and live execution
stays refused by the 33 gates that remain unclosed. After the change the register holds **43 gates: 27 open, 6 prepared, 10 closed**. Historical documents
(docs 13, 15, 16, 17, 63, 77, 78, 79) are not rewritten; this record supersedes nothing in them.

## 1. Scope and sources
This record closes the three gates the batch A implementation (PR #316) and one full `verify-isolation` run as `dh3-worker` with Docker Desktop running answer:
`G-D33-FOLLOWUPS` (the D3.3 follow-ups of doc 17 §2: login relay N1/N2, the lock-claim residual, no proxy back-pressure test, no QEMU hash pin),
`G-CLI-EFFORT` (the `--effort` / `--model` behaviour on the pinned guest binary) and `G-NEIGHBOR-TEST` (isolation with an active neighbour network).
Sources: docs 13, 15, 16 (§3 lock takeover file), 17 (§1, §2), 20, 63, 77 and 79 (precedent and format), 78; `infra/artifacts.json`, `infra/setup.mjs`,
`runtime/vm-controller.mjs`, `runtime/login-relay.mjs`, `lib/atomic.mjs`, `isolation/acceptance.mjs`, `isolation/acceptance-rules.mjs`, `orchestrator/routing.mjs`
and `tests/d33-*.test.mjs` at trusted `main`.

## 2. Baseline (read 2026-12-20)
| Item | Value |
|---|---|
| Trusted `main` | `16dd6c7dd55541042f7442fd1f5e3dc755db41f4` (merge of PR #317, re-pin of batch A) |
| Implementation | PR #316 (merge `76b7bd5a`): QEMU binary pin, guest `claude --help` capture, login relay hardening, strict lock takeover with nonce-checked release |
| `dh3-d33` / `dh3-cli` pin | `reviewed_source.ref` `5beb779150825549851085ce89362ff0fbae2743`, 249 files, closure digest `b3353f9bebd30e8ed416419ae4c8b5dbc8fad88b113a49163f4f25c43d8dec38` (re-pin PR #317, PT-0013) |
| Worker code copy | `%ProgramFiles%\PatelRep\dh3-code\5beb779150825549851085ce89362ff0fbae2743`; runtime Node 24.24.0 (doc 78 step 1) |
| Host | WHPX, `dh3-worker` account, Docker Desktop running during the run |
| QEMU | 11.1.3; `qemu-system-x86_64.exe` sha256 `d0343ee35fc78d25c1207780acfc15fe12d893134347ddc36082cd1aaa605f9d`, `qemu-img.exe` sha256 `fcd97ab14862887d3a0718f8b8ef18f2c63107d7f1e290f5849356ede319b5b2`, both pinned in `infra/artifacts.json` |

## 3. Evidence classes (kept separate)
*Owner-run, owner-reported:* the console output of `dh3 setup`, `dh3 doctor` and `dh3 verify-isolation`, run by the owner as `dh3-worker` from the pinned copy and the
pinned Node on 2026-12-20 between 14:36:42Z and 14:38:59Z. *Owner-run, independently read:* the evidence file that run wrote, `isolation-acceptance.json` (sha256
`7eaa7f1e3311f3c5e8d5a48a88b009be2d9b6c74cee44cbc08248c25cc573b09`): verdict PASS, scenarios 1-13 PASS, no limitations, `ram_mb` 1536; its closure (249 files,
digest `b3353f9b…`) was compared with the pin on trusted `main` file by file by the review session, read-only. *Protected CI:* the CI and Staging of PR #316 and PR #317,
and this change's own CI (§8, recorded once observed). *Runtime activation:* **none**. This is an AI-run automated acceptance on the owner's host and an independent
AI review in a separate context (§7), not an external security audit; the caveats doc 15 records for guest-reported facts apply unchanged.

## 4. Gate dispositions
Closing a gate here means: its recorded requirement is met by reviewed code and verified evidence. It never means a residual is closed, a live component exists,
or anything is active.

### §4.1 G-D33-FOLLOWUPS
Requirement: the D3.3 follow-up findings had no independent re-review (doc 17 §2): the login relay N1 and N2 findings, the lock-claim residual, no proxy
back-pressure test, and no QEMU hash pin (doc 79 §5 recorded that nothing re-hashed the binary at launch).
Implementation (PR #316, merge `76b7bd5a`; pin `5beb7791`): the QEMU executables are pinned by sha256 and size in `infra/artifacts.json` and verified before they are
ever run, by `setup`, `doctor` (`RUNTIME.QEMU_DIGEST`), `startVm`, every `qemu-img` call and the supervisor `vm-backend`; the login relay checks every URL start
(inside URLs, after word characters, across wrapped rows) against a carried trailing token of a join view, strips format characters and lone carriage returns, and
keeps the line bounds and abort-is-final; `acquireLock` is strict (a leftover takeover mutex is never broken) in the reasoning-session, controller, ledger-recovery,
broker fence and reader checkpoint callers and `releaseLock` requires the holder nonce; the proxy back-pressure behaviour has tests (`d33-egress`) and the mutations M377
and M378 are detected 2 of 2.
Evidence: the owner run of §3: `doctor` `RUNTIME.QEMU_DIGEST` ok, `setup` ok, `identity.runtime` qemu digests equal the pins, verdict PASS 13/13. An independent AI review
in a separate context ran five rounds (§7) and ended in GO on `5beb7791`. The full V3 suite passed on that commit.
**Residuals kept open:** `R-QEMU-DLL-CLOSURE`, `R-QEMU-TOCTOU`, `R-QEMU-PIN-PROVENANCE`, `R-LOGIN-SCHEMELESS`, `R-LOGIN-CONSOLE-HOST`, `R-LOGIN-ORPHAN-SSH`, `R-LOGIN-REGEX-COST`, `R-LOGIN-FALSE-ABORT`, `R-LOGIN-JOIN-MODEL-ASSUMPTION`, `R-LOCK-MANUAL-RECOVERY`, `R-LOCK-PID-LIVENESS`, `R-LOCK-POINT-IN-TIME`, `R-PROXY-CLOSE-TRUNCATION`.
The first is owner-accepted (2026-12-20). Meanings, from the final independent review of PR #316:
- R-QEMU-DLL-CLOSURE: only the two QEMU executables are pinned; about 150 DLLs (libslirp included) and the firmware are not pinned or recorded and partly come from the live MSYS2 repository at install time.
- R-QEMU-TOCTOU: the binary is hashed and then launched (seconds later for startVm); whoever can swap it already runs as dh3-worker or the owner.
- R-QEMU-PIN-PROVENANCE: the pinned digests were extracted from the sha256-pinned packages by the owner session; no test re-extracts them.
- R-LOGIN-SCHEMELESS: bare domains and schemes without `//` (data:, javascript:, mailto:) are not checked by the relay.
- R-LOGIN-CONSOLE-HOST: platform.claude.com is an allowed host with no path restriction; refusing the API-key flow relies on `create_api_key` in the query.
- R-LOGIN-ORPHAN-SSH: the login ssh is not tied to the lifetime of the dh3 process (no Job Object or exit hook).
- R-LOGIN-REGEX-COST: checking is bounded by the 8 KiB run cap and the 64 KiB chunk, but roughly quadratic within a run (about 0.3 to 1 s of CPU per 64 KiB of hostile output; never shows unchecked text).
- R-LOGIN-FALSE-ABORT: availability only, kept strict by owner choice; e.g. a row ending in a letter followed directly by a URL row (`Use the url below` + newline + URL) aborts; the real CLI login layout is unobserved because login waits on G-PROVIDER-AUTH.
- R-LOGIN-JOIN-MODEL-ASSUMPTION: the trailing-token model is sound only if the terminal never links across whitespace and its link characters are a subset of the relay URL characters; not verified on the owner's terminal version.
- R-LOCK-MANUAL-RECOVERY: a leftover `.takeover` file needs manual removal (doc 16 section 3); an empty `.lock` left by a crash between create and write has no documented recovery.
- R-LOCK-PID-LIVENESS: holder liveness is pid-only in the launcher, recovery and the broker fence; a reused pid blocks takeover, and errors other than EPERM read as dead there.
- R-LOCK-POINT-IN-TIME: only the resumable runner re-checks `holdsLock`, and the check is point in time.
- R-PROXY-CLOSE-TRUNCATION: when one side of a tunnel closes, `finish()` destroys the other socket and may drop data still queued for it.
R-ACCEPT-LATEST-ORDER (§4.2): an acceptance record over 4 MiB makes the latest-record write fail after the run file is written, so the previous latest record stays in place; the CLI part of the record is now bounded.

**Disposition: CLOSED**

### §4.2 G-CLI-EFFORT
Requirement: `--effort` and `--model` behaviour verified on the PINNED guest binary 2.1.331, not only on the host binary 2.1.332 (`orchestrator/routing.mjs` `CLI_EVIDENCE`
caveat); owner step: run `parseCliHelp` over `claude --help` inside the guest.
Implementation (PR #316): `verify-isolation` captures `claude --help` inside the guest before the egress channel exists, as the unprivileged worker with a
throwaway HOME, under `timeout -k 5 60`, with the output capped at 256 KiB and the digest line required first; `cliHelpEvidence` records it as `identity.claude_cli`
and `parseCliHelp` accepts an effort list wrapped across lines and bounds it. It changes no scenario verdict.
Evidence (`identity.claude_cli` of the run of §3): exit 0; `binary_matches_provisioned` true (sha512 `2a8d02df…` equals the provisioned digest); `help_sha256`
`b296ad20ed563e8c57033bd8570724d63a508dd5a7c1de126e95edcbc73461f3`; efforts low, medium, high, xhigh, max; `--model` present; `routes_supported` true, on the pinned
guest binary 2.1.331.
**Residuals kept open:** `R-CLI-HELP-GUEST-REPORTED` (the help text is guest-reported, bound to the provisioned binary digest), `R-CLI-EFFORT-RUNTIME-UNOBSERVED` (the help proves the flags exist; runtime application of --effort needs a real session, which waits on the owner authentication gate), `R-CLI-PIN-CURRENCY` (the evidence is for 2.1.331; a pin bump needs a new capture, enforced by a currency test) and `R-ACCEPT-LATEST-ORDER`.
**Disposition: CLOSED**

### §4.3 G-NEIGHBOR-TEST
Requirement: isolation tested with WSL or Docker neighbours ACTIVE (doc 17 §1); doc 79 §4.2 carried it because scenario 6 of the full-size run had no neighbour running.
Implementation: unchanged scenario 6 (`evalS6`); the run was made with Docker Desktop running.
Evidence (scenario 6 of the run of §3): PASS; `host_docker_desktop_running` true; `active_neighbors_exercised` true; every neighbour address unreachable (ENETUNREACH,
EHOSTUNREACH or timeout); no limitation recorded.
**Residuals kept open:** `R-NEIGHBOR-WSL-UNDETECTED` (the dh3-worker check sees only its own WSL distributions, so the owner's WSL distributions are not detected; the active neighbour exercised was the network of Docker Desktop).
**Disposition: CLOSED**

## 5. Gates this record does not close
| Gate | Status | Why it stays |
|---|---|---|
| `G-WORKER-ACCOUNT` | open | stage 2 (doc 78 §3.5): the supervisor launched by a scheduled task as `dh3-worker` waits for the owner root-of-trust ceremony (`G-ISSUER-KEYS`) |
| `G-PROVIDER-AUTH` | open | no independent decision that the unattended subscription-backed architecture is permitted; owner consent is not provider authorization (doc 20) |
| `G-ATTESTATION` | prepared | needs issuer keys, `G-WORKER-ACCOUNT` and a current acceptance run (§6) |
| `G-CRED-ISOLATION` | open | no login exists inside the worker; scenario 13 ran without a real credential |
| `G-OWNER-AUTH` | open | `dh3 login` is deferred until `G-PROVIDER-AUTH` is decided |

## 6. Acceptance currency after this change
The acceptance run binds the closure `b3353f9b…`. This change edits `orchestrator/activation-gates.mjs`, which is inside the `dh3-cli` closure, so after the owner
re-pin the recorded acceptance is `STALE` (`doctor`: trusted code changed) until `verify-isolation` runs again from a copy of the new pin. A stale acceptance does
not reopen these gates: each closure is bound to the run above and to trusted `main` `16dd6c7d`. It does mean that doc 17 §3 item 1 (re-run after any trusted-code
change) and `G-ATTESTATION`'s current-run requirement are unmet until the re-run, which is part of the procedure (§8).

## 7. Independent review record
An independent AI review in a separate context (not an external audit) examined batch A in five rounds. Part 1 (QEMU pin and the guest CLI help) was GO from the first
round; the proxy back-pressure part was GO. The lock part was NO-GO while acquisition could be non-strict; after the owner decision (strict takeover and nonce-checked
release) it was GO. The login relay needed several rounds: bypasses P2-1 to P2-4, the wrapped-row join P2-9, the long open run P2-9b and the fragment join were each fixed,
and the final trailing-token model was GO on `5beb7791`.

## 8. Publication procedure and post-merge record
Order (as for doc 79): the implementation PR (this record, the register, the closure fixture and the tests; exactly one `dh3-cli` closure file changes,
`orchestrator/activation-gates.mjs`) → CI Gate and Staging Gate on its exact head → owner merge with an ordinary merge commit → a re-pin PR
(`bypass-pins.mjs --scope dh3-d33 --write --from-ref <reviewed implementation commit>`, then the `enforcement-set.mjs` digest of `bypass-scopes.json`) whose
Staging refuses exactly those two unauthorized protected changes → a register-only PR adding PT-0014 with their exact from/to digests → owner merges PT-0014 →
ordinary merge of `origin/main` into the re-pin PR → fresh CI Gate and Staging Gate → owner merge → owner DH-01 re-pin from trusted `main` → doc 78 step 2
re-install of the new pin → full-size `verify-isolation` as `dh3-worker` (a current acceptance again).
Recorded only once observed (UNOBSERVED at writing): the implementation PR and commit, its CI and Staging runs, its merge commit, the re-pin PR, PT-0014 and its
from/to digests, the re-pin merge, the DH-01 reconciliation, the re-installed copy and the post-merge acceptance run.
