# Developer Harness V3 — 51 D3.8 verification evidence and execution provenance

> **Superseded for the remediated candidate.** This document records the verification of the REVIEWED candidate `f22fde35` only (834 tests, Windows Node 24.19; 20/20 mutations). It is prior-candidate evidence and must not be read as evidence for the remediated candidate: see doc 56 (exact-candidate provenance) and doc 55 (findings register).

**SIMULATED. Not formal acceptance. Not independent review.** The implementing session cannot approve itself; independent security and correctness review must run in separate top-level sessions (doc 53 §2).

## 1. Candidate
Base `main` = `77ed536370a6c7e5cd080bfb80b1ab094acc6fc1` (PR #286 merged; reviewed D3.7 candidate `137f08031a768fc9e269da1d867a86dcba14ca7d`). Branch `feat/developer-harness-v3-d38`. The regression below ran on commit **`1217bf4a6f02f5da61291a1afcd00c6bf462775e`** (working tree clean; the head did not change during the run). Doc 51/52/53 text commits after it change no code. Nothing was pushed.

## 2. Full sequential regression (the registry-pinned runner)
`node scripts/developer-harness-v3/ci/run-v3-suites.mjs` — Windows 11, Node 24.19.0, each file in its own process with the rebuilt minimal environment (no inherited secrets). Result: `{"ok":true,"total_tests":834,"files":81,"problems":[]}`, 0 failures, 0 skips. Raw output retained privately (`full-regression-final-windows-node24-SIMULATED.txt`).
* An earlier run of the same runner on `94892698` was 80/81 files: `d34-proposals` failed because it pins the list of `proposed` proposals as `['P8','P9']`; adding P11 is an intentional expectation change, made and re-verified. It is reported here, not hidden.
* **This is NOT the protected Linux CI run.** That needs the branch published (owner decision). Runtime caveat: Node 24 on Windows only; the repository's Linux job and Node 22 behaviours (e.g. `node:sqlite` surface) are unproven for D3.8 code. The known R-44 open-time `database is locked` flake (d35-slots race) appeared once during baseline and passed on rerun; it did not occur in the final run.

## 3. New suites (all registered in `ci/run-v3-suites.mjs`; registry rules unchanged)
| Suite | Tests | Covers |
|---|---|---|
| d38-projection | 13 | snapshot consistency under a concurrent writer; read-only (SQLite refuses writes); no SQL; hostile ids/filters/cursors; pagination; plan progress vs verified; freshness (unknown/stale/future/absent); measured vs fallback context; invalidated / superseded / withdrawn never current; unresolved effects; redaction (scanner and pattern layers) and remote sensitivity; billing package as one item; simulated banner |
| d38-notify | 17 | every doc-48 milestone classified (source scan); local idempotent fan-out; engine never blocked by a hanging transport; 429; connect back-off and exhaustion; ambiguity (resend once, duplicate notice); crash windows; reaping; 401/403 pauses; consolidation and billing package; storm breaker; rate limit; levels; dashboard never consumes; HTTPS mapping with the network OFF |
| d38-telegram | 10 | identity matrix; audit flood cap; every command; remote sensitivity; replay / tamper / stale id / monotonic offset; restart boundaries; poll back-off; callback MAC; decisions as carrier only; structural (no execution, no webhook, no task submission) |
| d38-owner-decision | 14 | bare id fails closed (hook, engine, ledger.cancel, second handle via DB trigger, sticky flag); happy paths; key pinning / controller key refused; tamper + rollback; freshness; exact binding; stale state and conflicting decisions; single use + replay; 5 real OS processes racing (exactly one applies); rollback on refused / thrown application; restore resurrection; signer constraints; issuance bounds; wire form and isolation |
| d38-dashboard | 8 | loopback-only + worker separation; authentication / lockout / expiry; Host / Origin / Fetch-Metadata; CSRF; request bounds incl. slow body; stored XSS + headers; full lifecycle read-only; decision flow |
| d38-maintenance | 6 | persisted schedule; run budget not reset by restart; circuit breaker, one alert per opening, terminal; crash-mid-job; standard jobs reuse existing mechanisms and have no restore / effect / AI path; startup order |
| d38-e2e | 1 | progress → genuine blocker → Telegram → /decide → independent signature → /submit → merge → release → verified completion, exactly one authenticated owner action |
| d38-proposal | 2 | P11 digest-pinned, LF, applies to a disposable copy only; repository contract unchanged |
Existing tests changed (all intentional, each noted in place): `d35-slots` (V6, V5 digest pinned), `d35-boundaries` and `d37-authority` (gates 41→43), `d34-proposals` (proposed list gains P11).

## 4. Do the new security tests detect their failure modes? (`ops/sim/mutation-check.mjs`)
20 single defects were introduced one at a time into a temp copy; the named suite must fail. First run 16/20 detected; the four survivors were investigated and fixed rather than excused: M18 (redaction patterns) exposed a test that never exercised the pattern layer (a new test was added); M09/M10/M11 (dashboard) were only "detected" by hanging because a failing test leaked its server — teardown now closes servers and the criterion is the exit status. Re-runs: M09, M10, M11, M18 now DETECTED with exit status 1 (retained: `mutation-check*-SIMULATED.json`). Final: **20/20 detected**; the other 16 were detected in the first run.

## 5. Simulation scenarios and retained evidence
All evidence is SIMULATED (fixture clocks, temp ledgers, TEST keys, fake Telegram). Retained privately under `C:\Users\Henil\PatelRep-private\d3.8\`: regression outputs, mutation-check JSONs. Scenarios: `d38-e2e` (above), the crash-window and race tests, the restore-resurrection test.

## 6. What this does NOT show
No live Telegram, no real bot token, no real owner key, no real GitHub / provider, no OS-enforced controller exclusion, no neighbour (WSL / Docker) test of the dashboard, no Linux run. Gates: 43, none closed (doc 52 §6).
