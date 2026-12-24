# 83. Running V3 on an API key: design and monthly cost estimate

Status: PROPOSAL, document only. Nothing here changes code, the contract or a gate. V3 stays inactive and still refuses API keys.
Prices and limits were read from the official pages in §7 on 2026-12-22. Token volumes are assumptions: no V3 task has run live, so usage is NOT MEASURED.

## 1. Summary
- **Expected cost:** about $8 per average task. That is about $160 a month for 20 tasks, $480 for 60 and $1,190 for 150. Real usage could be twice that or more.
- **Why consider it:** the Consumer Terms exception recorded in doc 20 covers access through an API key. That would remove the open question behind `G-PROVIDER-AUTH`. An owner decision is still needed.
- **Decision (owner, 2026-12-24):** subscription first (doc 20). API mode comes later as a separate build, and only the owner switches between the two, by hand and between tasks. It would start with a one-month pilot: $200 monthly limit, prepaid credit and auto-reload off.
- **The cap is not exact.** The official pages do not say that a spend limit stops at the cent, so prepaid credit is the outer limit (§4).

## 2. What it would cost
### 2.1 Prices (USD per million tokens)
| Model | Input | 1-hour cache write | Cache read | Output |
|---|---|---|---|---|
| Opus 5.6 | 4.00 | 8.00 | 0.20 | 20.00 |
| Sonnet 5.6 | 2.00 | 4.00 | 0.10 | 10.00 |
| Haiku 5.5 (prompts up to 100,000 tokens) | 0.10 | 0.20 | 0.01 | 0.50 |

The estimate prices all new input as 1-hour cache writes, the dearer choice. A 5-minute cache write costs 1.25 times input instead of 2 times.

### 2.2 Assumed tokens per session
Models follow `orchestrator/routing.mjs`. The token columns are assumptions, not measurements.

| Session | Cache read | New input | Output | On Sonnet | On Opus |
|---|---|---|---|---|---|
| Planning | 0.75M | 60k | 12k | $0.43 | $0.87 |
| Implementing | 4.5M | 180k | 50k | $1.67 | $3.34 |
| Independent review | 1.2M | 80k | 15k | $0.59 | not used |
| Security review | 1.75M | 100k | 25k | not used | $1.65 |

Summaries on Haiku cost less than one cent.

### 2.3 Cost per task
| Task | Sessions | Cost |
|---|---|---|
| Simple | one of each | $4.35 |
| Typical | one repair: a second implementation and a second pair of reviews | $8.26 |
| Heavy | Opus plan, 3 Sonnet and 2 Opus implementations, 3 pairs of reviews | $19.28 |

A mix of 50% simple, 35% typical and 15% heavy averages **$7.96**.

### 2.4 Cost per month
| Tasks per month | Estimate | If sessions use twice the tokens |
|---|---|---|
| 20 | $159 | $318 |
| 60 | $477 | $955 |
| 150 | $1,194 | $2,387 |

- **Uncapped worst case:** one session at a time, all day, all month, at two implementation sessions an hour is about $2,440 on Sonnet or $4,880 on Opus. A runaway loop would cost this much, which is why the cap matters.
- **Outside comparison:** the Claude Code cost page gives about $13 per developer per active day and $150 to $250 per developer per month across enterprise deployments. V3 is unattended, so it can go above that.
- **Not included:** tax, web search ($10 per 1,000 searches), GitHub minutes, and the current subscription.

### 2.5 The credit included with a Max plan
Max plans include $100 of API credit a month, claimed by the subscriber. It covers the Claude API and the Agent SDK but **not Claude Code**, and V3 is designed around the Claude Code command line. The estimate therefore counts this credit as zero. Moving the session adapter to the Agent SDK might make it usable; that is a separate design, and coverage should be confirmed first.

## 3. What would have to change
| Area | Today | Needed |
|---|---|---|
| Contract | `max_incremental_usd` is 0; the only accepted source is the subscription login | An owner-approved API mode with a monthly amount. This is a root-of-trust change |
| `authority/spend.mjs` | Refuses every key and all paid usage | A separate API mode with its own ledger. Subscription mode keeps refusing exactly as now |
| `orchestrator/routing.mjs` | Refuses key variables in the environment | Allow one key variable, set only by the trusted launcher, only in API mode |
| Worker | Expects the native login | Receives the key for one session. Never in files, arguments, logs or snapshots |
| Subscription governor | Tracks plan windows | Tracks dollars, 429 responses and spend-limit errors |
| Tests and gates | Prove that keys are refused | Keep those tests for subscription mode; add API-mode tests and mutations |

Rules that stay: one reasoning session at a time, no automatic switch from subscription to API or back, no purchases by the harness, no fast mode, and every merge and release boundary. An unknown mode is refused.

**Key setup.** Use a separate Console organization or, at minimum, a dedicated workspace, with one key scoped to that workspace. Do not use the default workspace: its limit might not count or stop some usage. Keys cannot be created by hand in the automatic "Claude Code" workspace. The owner creates, stores and revokes the key, and sets an expiry.

## 4. The spending cap
Four layers, outermost first:

1. **Prepaid credit, auto-reload off.** With no credit left, API requests stop. Buy only what may be lost in the worst case. Use a Console organization that nothing else depends on.
2. **Organization and workspace monthly limits** in the Console. At a limit you set, requests return HTTP 400 until the next month or until the limit is raised.
3. **Harness ledger.** Before a session starts, reserve its worst-case cost. Refuse the session if spent + reserved + new would pass the monthly or daily limit. Unknown usage keeps its full reservation. The ledger survives restarts.
4. **Per-session stop.** Count usage from the stream and stop the session at its reservation. `--max-budget-usd` can be a second check but not the cap, because it can overshoot (doc 14).

Limits to know:
- The usage tier also caps monthly spend: Start $500, Build $1,000. The 60-task estimate barely fits Start; the 150-task estimate does not fit Build.
- Spend-limit responses must be treated as "stop and tell the owner", never retried. The tier cap returns a 429 without `retry-after`; an owner-set limit returns a 400.
- Costs computed on this computer are list-price estimates. The Console is the authority, so reconcile daily and stop on a mismatch.

**Suggested pilot values:** $200 credit, $200 workspace limit, $180 ledger limit per month, $20 per day, $5 per session. At the estimate that is about 22 average tasks.

## 5. Order of work, if approved
1. Owner decision (§6), recorded in a reviewed PR.
2. Measure first: a few supervised sessions with the key outside V3, to replace the assumptions in §2.2.
3. API mode in the contract, spend guard, router and launcher, with tests, mutations and an independent review.
4. Owner re-pin, register entry and install.
5. One-month pilot. Compare the ledger with the Console every day.

## 6. Owner decisions
1. Answered 2026-12-24: subscription first, API mode later (§1).
2. Monthly amount: $200 for the pilot, or another figure?
3. Is a separate Console organization acceptable?
4. Does an API key close `G-PROVIDER-AUTH` for API mode? This document does not close it.

## 7. Sources
- Prices: https://platform.claude.com/docs/en/about-claude/pricing
- Tiers, spend limits and errors: https://platform.claude.com/docs/en/api/rate-limits
- Workspaces: https://platform.claude.com/docs/en/manage-claude/workspaces
- Included credit: https://platform.claude.com/docs/en/about-claude/api-credits-for-subscribers
- Claude Code costs: https://code.claude.com/docs/en/costs
- Claude Code key handling: https://code.claude.com/docs/en/authentication
- Repository: docs 07, 14 and 20; `authority/spend.mjs`; `orchestrator/routing.mjs`; `authority-contract.json`

## 8. Strategy fit
Developer infrastructure. No product behaviour, customer data or hotel cost changes.
