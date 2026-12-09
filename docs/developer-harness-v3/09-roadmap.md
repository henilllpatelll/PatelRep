# Developer Harness V3 — 09 Roadmap

D3.2 does not implement any later phase. Boundaries below are those in the brief; the only refinements are noted with their repository evidence.

| Phase | Scope | Status |
|---|---|---|
| **D3.1** | Architecture and repository audit | folded into this PR's register (01) because the prior audit was a ChatGPT-side artifact; no separate code |
| **D3.2** | Autonomous authority, deterministic safety and trust bootstrap | **this PR** |
| **D3.3** | Local infrastructure, secure isolation, Resource Governor and Subscription Governor (provisioning, measurement, the isolation suite, calibration, empirical CLI behavior tests) | next, only on owner instruction |
| **D3.4** | Persistent orchestration, model routing, independent reviews, **context management with automatic session renewal at a configurable 70 % default threshold** (durable checkpoint first, graceful stop at a safe boundary, fresh session from optimized context packs, original requirements and remaining work restored, automatic continuation, official telemetry only with a conservative supported fallback, no blind `/clear`; see 08 §2a), issuer processes and key custody, durable ledger | |
| **D3.5** | Self-healing recovery and resource-aware parallel development | implemented, SIMULATED, INACTIVE (24-30); operational default stays one reasoning session |
| **D3.6** | Automatic PR, CI and staging management (reusing the existing publisher, CI Gate, Staging Gate) | |
| **D3.7** | Automatic merging, production releases and recovery (reusing Release Engineer and production workflows; activation is an owner ceremony) | |
| **D3.8** | Telegram bot, local dashboard, autonomous maintenance | |
| **D3.9** | End-to-end validation, security audit and trusted activation (the first time Bypass Permissions may be enabled, only inside the proven VM) | |

## Refinements justified by repository evidence

1. **CI wiring of the V3 test suite is a mandatory control-plane follow-up before activation (target D3.4/D3.6).** V2's CI runner discovers only `scripts/developer-harness-v2/**`, and `.github/workflows/ci.yml` is pinned by a hash in a V2 guard.
   Adding V3 suites requires a human-approved control-plane PR that updates that pin; D3.2 does not touch workflows.
2. **Key custody and issuer processes belong to D3.4**, not D3.3: they depend on the orchestrator's process model.
3. **The Subscription Governor's empirical CLI tests are D3.3 prerequisites** (headless limit behavior is undocumented).
4. **V2 defects found here (R-06) are not patched in D3.2**: V2 stays authoritative and unchanged; V3 supersedes the classification and a separate human-approved V2 fix is optional.

## Mandatory activation prerequisite: V3 in CI

Wiring the V3 test suite into CI is a **mandatory protected control-plane follow-up before V3 activation**. V2's CI runner discovers only `scripts/developer-harness-v2/**` and `.github/workflows/ci.yml` is pinned by a V2 guard, so this needs a human-approved control-plane PR that updates the pin and adds the suite to the protected job. It is recorded in the contract as
`activation_prerequisites` and is **not** done in D3.2 (workflows are out of scope).

## Gates between phases

Each phase ends with an owner review. No phase activates a safeguarded action until D3.9 proves the system end to end; until then V2 plus the existing gates and rulesets remain in force.

**D3.6 status (2026-11-26):** delivery architecture implemented and tested in SIMULATION to `merge_eligible` (docs 31-34, 40); protected integration prepared as ONE owner package (doc 39: P1v2, P6v2, P7, P2). V3 is NOT yet in protected CI and the Linux run has NOT happened, so D3.6 is not complete as a phase. Nothing is active; no merge or release path exists.

**D3.6 Workstream B (2026-11-26):** the owner-controlled integration is PR #258 (`control-plane/dh3-d36-integration`): P1v2, P6v3, P7, P2 applied byte-for-byte, corrections
C1 (exact delivery-target bindings) and C2 (exact-head staging dispatch, R-25), V3 wired into the Release Workflow Contract job (its PR CI is the first Linux execution), Linux
fail-closed handling of the Windows-only recovery paths; the `dh3-d33` pins are refreshed by the OWNER from the independently reviewed commit (doc 40 §7 records whether and
from which sha). Evidence: doc 40 §7. D3.6 completes only when #258 is merged
by the owner and the post-merge verification in doc 40 §7 is recorded; the activation gates it advances stay `prepared` until then. D3.7 has not started.

**D3.7 status (2026-11-27):** merge, release planning, trusted production release, production verification, bounded recovery and production ownership implemented OFFLINE in a sanitized workspace, SIMULATED and INACTIVE (docs 42-48). Protected changes are an OWNER package only: P8 (authority), P9 (lifecycle) digest-pinned and NOT applied; P10 (production workflow V3 mode) design only. Credential containment was NO-GO: nothing was pushed, published, dispatched, merged or deployed. No activation gate closed (41 gates: 30 open, 11 prepared). D3.8 not started.

**D3.8 status (2026-12-08):** operations interface (shared read-only projection, durable notification delivery, authenticated loopback dashboard, Telegram bot over an injectable transport, authenticated owner decisions through an independent signer, autonomous maintenance) implemented and tested in SIMULATION, INACTIVE (docs 49-53). Ledger V6 additive; protected proposal P11 (owner identity) prepared, NOT applied. Gates: 43, none closed (+G-OWNER-SIGNER-IDENTITY, +G-TELEGRAM-LIVE). Not formally accepted; D3.7 acceptance is separate.
