# PatelRep — Production Launch Checklist

## Infrastructure
- [ ] Railway service deployed and healthy (`GET /health` returns `{"status": "ok"}`)
- [ ] Vercel project decision recorded — deferred: Railway is production; the stale Vercel API URL and invalid CLI token require a one-time delete-project or repair-auth decision. Do not treat Vercel as production until that decision is made.
- [ ] Supabase project on Pro plan (for row-level security + webhooks)
- [ ] Custom domain configured on Vercel (patelrep.com or app.patelrep.com)
- [ ] SSL/TLS certificate active on all domains

## Environment Variables
### Railway (API)
- [ ] `SUPABASE_URL` — production Supabase URL (`https://`; the API refuses to fetch signing keys over plain HTTP in production, in staging, without an explicit `APP_ENV`, or against `PRODUCTION_SUPABASE_HOST`)
- [ ] `PRODUCTION_SUPABASE_HOST` — the production Supabase hostname, also in any local `.env` pointing at production (no HS256 or plain-HTTP key fetch is ever accepted against it)
- [ ] `SUPABASE_SERVICE_ROLE_KEY` — service role key (never expose publicly)
- [ ] `SUPABASE_JWT_SECRET` — **not needed in production** (tokens are verified as ES256 against the project JWKS, with role `authenticated`; the API never verifies a token with this value there). Releases older than this change still require it at startup, so remove it only once a rollback below this release is no longer intended. Non-production only, for HS256 test tokens
- [ ] `OPENAI_API_KEY` — production key with billing enabled
- [ ] `ANTHROPIC_API_KEY` — production key with billing enabled
- [ ] `ONLINE_BILLING_ENABLED` — **leave unset (online billing OFF)**. Online payments stay disabled until a separate commercial-readiness decision and an authorized configuration change; until then no Stripe request, webhook, customer, checkout, portal or monthly true-up happens, whatever the Stripe values below hold. Internal AI-credit accounting and budget limits keep working. When it is set to `true`, the API refuses to start without both Stripe values
- [ ] `STRIPE_SECRET_KEY` — only when online billing is enabled: production secret key (never inferred valid from its prefix; Stripe decides)
- [ ] `STRIPE_WEBHOOK_SECRET` — only when online billing is enabled: from Stripe dashboard, production webhook
- [ ] `CRON_SECRET` — strong random string (min 32 chars)
- [ ] `APP_ENV` — set to `production`
- [ ] `APP_URL` — production web URL

### Vercel (Web)
- [ ] `NEXT_PUBLIC_SUPABASE_URL` — production Supabase URL
- [ ] `NEXT_PUBLIC_SUPABASE_ANON_KEY` — public anon key
- [ ] `NEXT_PUBLIC_API_URL` — production API URL (Railway)

## Stripe Setup
Only after the commercial-readiness decision authorizes online billing (`ONLINE_BILLING_ENABLED=true`). While billing is off, `POST /v1/webhooks/stripe`, `/v1/billing/checkout` and `/v1/billing/portal` answer 503, `/v1/billing/invoices` returns an empty list, and the monthly true-up cron records an intentional skip in `cron_health` (`last_error` starting `skipped: online billing is disabled`), not a success.
- [ ] **Back-billing decision recorded before enabling.** Ledgers of months that ended while billing was off stay unfinalized, and the first true-up after enablement would bill every one of them for active subscriptions. The commercial-readiness decision must state whether those periods are billed, waived or cut off, and the activation change must implement that decision (no retroactive charge by configuration alone)
- [ ] Stripe product created: "PatelRep Base" at $99/month
- [ ] Stripe webhook endpoint registered for production URL
- [ ] Test payment flow end-to-end (trial → checkout → paid)
- [ ] Billing portal configuration in Stripe Dashboard

## Supabase Setup
- [ ] All migrations applied to production: `supabase db push`
- [ ] RLS policies enabled on all tables (verify in Studio)
- [ ] Custom JWT claims hook configured (hotel_id + role injection)
- [ ] `match_sop_chunks` RPC function deployed
- [ ] `increment_credits_used` RPC function deployed
- [ ] Supabase Auth email templates customized (magic link, invite)
- [ ] Storage buckets created: `sop-documents`, `work-order-photos`
- [ ] Storage RLS policies applied

## Railway Cron Jobs
Configure these cron jobs in Railway dashboard:
- [ ] `POST /internal/predictions/run` — every 30 min: `*/30 * * * *`
- [ ] `POST /internal/pm/check-due` — daily 6am: `0 6 * * *`
- [ ] `POST /internal/ai/failure-predictions` — daily midnight: `0 0 * * *`
- [ ] `POST /internal/billing/monthly-trueup` — last day of month: `0 0 28-31 * *`
- [ ] `POST /internal/logbook/shift-summary` — at shift end times: `0 15,23,7 * * *`
- [ ] `POST /internal/reports/daily-summary-email` — daily 6am: `0 6 * * *`
- [ ] `POST /internal/opera/sync-reservations` — every 30 min: `*/30 * * * *`
- [ ] `POST /internal/evidence/reminders` — every 15 min: `*/15 * * * *` (queues only idempotent in-app reminders; a delivery provider records later `delivered` or `failed` outcomes)
All cron jobs need header: `X-Cron-Secret: <CRON_SECRET>`

## Security Verification
- [ ] CORS origins list only includes production domains (no localhost)
- [ ] API docs disabled in production (`APP_ENV=production`)
- [ ] Security headers present (verify with securityheaders.com)
- [ ] Stripe webhook signature validation active
- [ ] Opera HMAC signature validation active
- [ ] All `.env` files NOT committed to git

## Testing
- [ ] Run smoke tests: `cd apps/api && pytest tests/smoke/ -v`
- [ ] Manual E2E test: Full hotel signup → rooms import → staff invite → task creation
- [ ] Billing test: Trial → checkout → subscription active
- [ ] Opera integration test (if applicable)
- [ ] Mobile app: iOS and Android smoke test

## Monitoring
- [ ] Supabase logs configured (error alerts)
- [ ] Railway auto-scaling configured
- [ ] Uptime monitoring set up (UptimeRobot or similar)
- [ ] Error alerting configured

## Pilot Hotel Setup
- [ ] Pilot hotel account created
- [ ] Trial subscription active
- [ ] Rooms imported
- [ ] Staff invited and onboarded
- [ ] Opera Cloud connected (if applicable)
- [ ] SOPs uploaded
- [ ] Walkthrough call scheduled with GM
