# Developer Harness V3 — 53 D3.8 consolidated owner actions, review scope, D3.9 handoff

## 1. Genuine owner actions (consolidated; none is needed for the simulated candidate to be reviewed)
1. **Review and decide on P11** (owner identity) — doc 52 §5; integrate through the owner control-plane procedure and re-pin; then create the owner signing key on a SEPARATE device in the root-of-trust ceremony (gate `G-OWNER-SIGNER-IDENTITY`).
2. **Telegram go-live (gate `G-TELEGRAM-LIVE`)**: create the bot, give the token ONLY to the controller account (never the repository, worker or this session), record your NUMERIC Telegram user id, approve outbound HTTPS to `api.telegram.org` only, then request a live acceptance run. D3.8 did none of this.
3. **Publication of this candidate** for protected Linux CI (a push + PR) and **independent reviews** in separate top-level sessions (§2). Nothing was pushed, merged or dispatched.
4. Carried: D3.6 closure / `dh3` re-pin, P8 / P9 / P10 integration, formal D3.7 acceptance, credentials and accounts (O-1…O-7), provider authorization.

## 2. Recommended independent review scope (separate sessions; the implementer does not approve itself)
* **Security review**: `ops/owner/*` + `ops/owner-signer/*` (binding, single use, rollback, restore), `schema-v6` triggers, `ops/telegram/{bot,transport}`, `ops/dashboard/{server,auth,pages}` (CSRF / Host / Origin / CSP / escaping / bounds), `ops/redact.mjs`, `ops/notify/*` (storm, ambiguity), static-boundary tests.
* **Correctness review**: projection truthfulness (`tasks.mjs`, `delivery.mjs`, `system.mjs`), delivery state machine crash windows, maintenance budgets / circuits, startup order, the four intentional expectation changes (schema V6 pins, gate counts).
* Re-run `ops/sim/mutation-check.mjs` and the full sequential regression on a clean checkout; confirm no file under `authority/**`, `lifecycle/lifecycle.mjs`, `.github/**`, `.claude/**` changed.

## 3. How to run it (simulation only)
`node scripts/developer-harness-v3/ci/run-v3-suites.mjs` (registry-pinned, sequential, hermetic) · `node scripts/developer-harness-v3/ops/sim/mutation-check.mjs [out.json]` · focused: `node --test scripts/developer-harness-v3/tests/d38-*.test.mjs`.

## 4. D3.9 handoff (end-to-end validation, security audit, trusted activation)
D3.9 must: run the interface against LIVE read-only adapters (observer inputs, remote reader) with a real owner key and a real bot under G-OWNER-SIGNER-IDENTITY / G-TELEGRAM-LIVE; prove the dashboard is unreachable from the worker VM on the real host (neighbour test, G-NEIGHBOR-TEST); decide where the controller console token is delivered; exercise ambiguous Telegram delivery against the real API; prove restore + owner-decision resurrection safety with a trusted freshness witness; wire the maintenance scheduler and bot / delivery loops into the one controller process (this phase provides the parts and `startOps`, not a daemon); keep D3.9's first activation inside the proven VM only.
