"""
Online billing kill switch (Phase E, NF-1). Billing is DISABLED unless ONLINE_BILLING_ENABLED=true (core.config),
whatever Stripe values are present.

Founder decision 2026-11-30: no Stripe payment processing until commercial readiness. Internal usage accounting and
budget protections stay. While billing is disabled the API must:

1. refuse every Stripe webhook with 503 before reading, verifying or processing it, with no database access;
2. refuse checkout and portal with 503 and return an empty invoice list, with no Stripe request and no database access;
3. create hotels without a Stripe customer;
4. skip the monthly true-up before any ledger read, preparation, finalization or submission -- from the HTTP cron
   endpoint, the in-process scheduler, a direct call or an injected processor -- and record the skip visibly as an
   intentional skip (never as a success), so every ended period is still billed once billing is enabled;
5. refuse the outbox processor factory, the webhook event handler and the H4 true-up CLI commands directly.

Each disabled-mode test runs across every credential state (absent, whitespace, containment values, partial, complete)
with forbidden-call fixtures on the Stripe SDK resources, the SDK HTTP transport and both outbox transports, so a
Stripe request or a database write fails the test. Enabled-mode tests opt in by name (tests/billing_support.py).
"""

import hashlib
import hmac
import json
import time
import uuid
from types import SimpleNamespace

import jwt
import pytest
import stripe
from fastapi import HTTPException
from fastapi.testclient import TestClient

from core import scheduler as core_scheduler
from core.config import settings
from main import app
from middleware.auth import CurrentUser
from models.requests import CreateHotelRequest
from routers import billing as billing_router
from routers import hotels as hotels_router
from routers import internal as internal_router
from routers import webhooks as webhooks_router
from services import billing_trueup
from services.agent_billing import __main__ as agent_billing_cli
from services.agent_billing import stripe_transport as agent_stripe_transport
from tests.billing_support import online_billing_enabled  # noqa: F401  (explicit opt-in fixture)
from tests.smoke.fake_supabase import FakeDB
from tests.smoke.test_webhooks_and_transitions import FakeRequest, stripe_event

HOTEL = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"
GM = CurrentUser(user_id="user-gm", hotel_id=HOTEL, role="gm", email="gm@x.test")
DISABLED_SKIP_ERROR = "skipped: online billing is disabled (intentional; ONLINE_BILLING_ENABLED is not true)"

SYNTH_KEY = "sk_test_synthetic_kill_switch_0001"
SYNTH_WHSEC = "whsec_synthetic_kill_switch_0001"
CONTAINMENT = "synthetic-containment-placeholder-not-a-credential"

# Every runtime state in which billing must be off. The last one cannot pass startup validation (fails closed there);
# it is kept as a defense-in-depth runtime state.
DISABLED_STATES = [
    pytest.param((False, "", ""), id="absent"),
    pytest.param((False, "   ", "\t"), id="whitespace"),
    pytest.param((False, CONTAINMENT, CONTAINMENT), id="containment-values"),
    pytest.param((False, SYNTH_KEY, ""), id="api-only"),
    pytest.param((False, "", SYNTH_WHSEC), id="webhook-only"),
    pytest.param((False, SYNTH_KEY, SYNTH_WHSEC), id="both-present-flag-off"),
    pytest.param((True, "", ""), id="flag-on-credentials-blank"),
]


def _forbidden(*_args, **_kwargs):
    raise AssertionError("no Stripe call may be made while online billing is disabled")


def _recording_forbidden(calls: list, name: str):
    """Fails the call AND records it: callers that swallow exceptions (hotel creation does) cannot hide a call."""
    def _call(*_args, **_kwargs):
        calls.append(name)
        raise AssertionError(f"no Stripe call ({name}) may be made while online billing is disabled")
    return _call


class ForbiddenDB:
    """Any database access fails the test: proves a refusal happens before the first query."""

    def table(self, name):
        raise AssertionError(f"database access to {name!r} while online billing is disabled")

    def rpc(self, name, *_a, **_k):
        raise AssertionError(f"database RPC {name!r} while online billing is disabled")


class _ForbiddenBody(FakeRequest):
    async def body(self):
        raise AssertionError("the webhook body must not be read while billing webhooks are not enabled")


def _forbid_stripe(monkeypatch) -> list:
    calls: list = []
    for target, name in [
        (stripe.checkout.Session, "create"),
        (stripe.billing_portal.Session, "create"),
        (stripe.Invoice, "list"),
        (stripe.Customer, "create"),
        (stripe.InvoiceItem, "create"),
        (stripe.Webhook, "construct_event"),
        (stripe.WebhookSignature, "verify_header"),
        # The SDK transport itself: nothing may reach the network, whichever API surface is used.
        (stripe.HTTPClient, "request_with_retries"),
        (stripe.HTTPClient, "request_with_retries_async"),
        (stripe.HTTPClient, "request_stream_with_retries"),
        (stripe.HTTPClient, "request_stream_with_retries_async"),
        # Both outbox transports: not even constructed.
        (billing_trueup.StripeTrueUpTransport, "__init__"),
        (agent_stripe_transport.StripeSdkTransport, "__init__"),
    ]:
        monkeypatch.setattr(target, name, _recording_forbidden(calls, f"{target.__name__}.{name}"))
    return calls


@pytest.fixture(params=DISABLED_STATES)
def billing_disabled(request, monkeypatch):
    flag, key, whsec = request.param
    monkeypatch.setattr(settings, "online_billing_enabled", flag)
    monkeypatch.setattr(settings, "stripe_secret_key", key)
    monkeypatch.setattr(settings, "stripe_webhook_secret", whsec)
    assert not settings.stripe_api_configured and not settings.stripe_webhook_configured
    calls = _forbid_stripe(monkeypatch)
    yield request.param
    assert calls == [], f"Stripe was called while online billing is disabled: {calls}"


@pytest.fixture
def client():
    return TestClient(app, raise_server_exceptions=False)


def _headers(role="gm", hotel_id=HOTEL) -> dict:
    claims = {"sub": str(uuid.uuid4()), "role": "authenticated", "user_role": role, "aud": "authenticated",
              "email": "gm@x.test"}
    if hotel_id:
        claims["hotel_id"] = hotel_id
    token = jwt.encode(claims, settings.supabase_jwt_secret, algorithm="HS256")
    ip = ".".join(str(b) for b in uuid.uuid4().bytes[:3])  # own rate-limit bucket per request
    return {"Authorization": f"Bearer {token}", "X-Forwarded-For": f"10.{ip}"}


def _sign(payload: bytes, secret: str, timestamp: int | None = None) -> str:
    ts = int(time.time()) if timestamp is None else timestamp
    digest = hmac.new(secret.encode(), f"{ts}.".encode() + payload, hashlib.sha256).hexdigest()
    return f"t={ts},v1={digest}"


def _no_writes(db: FakeDB) -> bool:
    return db.inserts == [] and db.updates == [] and db.deletes == []


# ---------------------------------------------------------------------------
# webhook
# ---------------------------------------------------------------------------

def test_disabled_webhook_http_returns_503_without_database_or_verification(monkeypatch, billing_disabled, client):
    monkeypatch.setattr(webhooks_router, "supabase", ForbiddenDB())
    payload = json.dumps({"id": "evt_x", "type": "checkout.session.completed"}).encode()

    response = client.post("/v1/webhooks/stripe", content=payload,
                           headers={"stripe-signature": _sign(payload, SYNTH_WHSEC), "X-Forwarded-For": "10.9.9.1"})

    assert response.status_code == 503
    assert response.json()["detail"] == "Billing webhooks are not enabled"


@pytest.mark.asyncio
async def test_disabled_webhook_refuses_before_reading_the_body(monkeypatch, billing_disabled):
    monkeypatch.setattr(webhooks_router, "supabase", ForbiddenDB())

    with pytest.raises(HTTPException) as exc:
        await webhooks_router.stripe_webhook(_ForbiddenBody(headers={"stripe-signature": "t=1,v1=00"}))

    assert exc.value.status_code == 503


@pytest.mark.parametrize("event_type,obj", [
    ("customer.subscription.deleted", SimpleNamespace(metadata={"hotel_id": HOTEL})),
    ("customer.subscription.updated", SimpleNamespace(metadata={"hotel_id": HOTEL}, status="active", id="sub_1")),
    ("checkout.session.completed", SimpleNamespace(metadata={"hotel_id": HOTEL}, subscription="sub_1")),
    ("invoice.paid", {"id": "in_1", "customer": "cus_1", "status": "paid", "lines": {"data": []}}),
])
def test_disabled_event_handler_refuses_a_direct_call_with_no_mutation(monkeypatch, billing_disabled, event_type, obj):
    monkeypatch.setattr(webhooks_router, "supabase", ForbiddenDB())

    with pytest.raises(RuntimeError, match="online billing is disabled"):
        webhooks_router._handle_stripe_event(stripe_event(event_type, obj, event_id="evt_direct"))


@pytest.mark.usefixtures("online_billing_enabled")
def test_enabled_webhook_with_an_invalid_signature_makes_no_database_access(monkeypatch, client):
    db = FakeDB({"stripe_webhook_events": [], "subscriptions": [{"tenant_id": HOTEL, "plan_status": "trialing"}]})
    monkeypatch.setattr(webhooks_router, "supabase", db)
    payload = json.dumps({"id": "evt_forged", "object": "event", "type": "checkout.session.completed",
                          "data": {"object": {"metadata": {"hotel_id": HOTEL}, "subscription": "sub_x"}}}).encode()

    for signature in ("", "t=1,v1=00", _sign(payload, "whsec_wrong_secret"), _sign(payload, settings.stripe_webhook_secret,
                                                                                    timestamp=1)):
        response = client.post("/v1/webhooks/stripe", content=payload,
                               headers={"stripe-signature": signature, "X-Forwarded-For": "10.9.9.2"})
        assert response.status_code == 400

    assert db.select_calls == [] and _no_writes(db)
    assert db.rows["subscriptions"][0]["plan_status"] == "trialing"


@pytest.mark.usefixtures("online_billing_enabled")
def test_enabled_webhook_with_a_valid_synthetic_signature_is_processed_and_tenant_scoped(monkeypatch, client):
    other = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb"
    db = FakeDB({"stripe_webhook_events": [], "subscriptions": [
        {"tenant_id": HOTEL, "plan_status": "trialing"}, {"tenant_id": other, "plan_status": "trialing"}]})
    monkeypatch.setattr(webhooks_router, "supabase", db)
    payload = json.dumps({"id": "evt_synthetic_ok", "object": "event", "type": "checkout.session.completed",
                          "data": {"object": {"object": "checkout.session", "metadata": {"hotel_id": HOTEL},
                                              "subscription": "sub_synthetic"}}}).encode()

    response = client.post("/v1/webhooks/stripe", content=payload,
                           headers={"stripe-signature": _sign(payload, settings.stripe_webhook_secret),
                                    "X-Forwarded-For": "10.9.9.3"})

    assert response.status_code == 200 and response.json() == {"status": "ok"}
    by_tenant = {row["tenant_id"]: row for row in db.rows["subscriptions"]}
    assert by_tenant[HOTEL]["plan_status"] == "active"
    assert by_tenant[other]["plan_status"] == "trialing"
    assert [e["event_id"] for e in db.rows["stripe_webhook_events"]] == ["evt_synthetic_ok"]


@pytest.mark.usefixtures("online_billing_enabled")
def test_enabled_real_subscription_event_reads_metadata_from_a_stripe_object(monkeypatch, client):
    # stripe-python 16 objects are not dicts: metadata.get() raised on every real event before this fix.
    db = FakeDB({"stripe_webhook_events": [], "subscriptions": [{"tenant_id": HOTEL, "plan_status": "trialing"}]})
    monkeypatch.setattr(webhooks_router, "supabase", db)
    payload = json.dumps({"id": "evt_sub_ok", "object": "event", "type": "customer.subscription.updated",
                          "data": {"object": {"object": "subscription", "id": "sub_synthetic", "status": "active",
                                              "metadata": {"hotel_id": HOTEL}}}}).encode()

    response = client.post("/v1/webhooks/stripe", content=payload,
                           headers={"stripe-signature": _sign(payload, settings.stripe_webhook_secret),
                                    "X-Forwarded-For": "10.9.9.6"})

    assert response.status_code == 200
    row = db.rows["subscriptions"][0]
    assert row["plan_status"] == "active" and row["stripe_subscription_id"] == "sub_synthetic"


# ---------------------------------------------------------------------------
# checkout, portal, invoices (HTTP, with RBAC)
# ---------------------------------------------------------------------------

@pytest.mark.parametrize("path", ["/v1/billing/checkout", "/v1/billing/portal"])
def test_disabled_checkout_and_portal_return_503_without_database_access(monkeypatch, billing_disabled, client, path):
    monkeypatch.setattr(billing_router, "supabase", ForbiddenDB())

    response = client.post(path, headers=_headers("gm"))

    assert response.status_code == 503
    assert response.json()["detail"] == "Online billing is not enabled yet."


def test_disabled_invoice_list_is_safe_and_empty(monkeypatch, billing_disabled, client):
    monkeypatch.setattr(billing_router, "supabase", ForbiddenDB())

    response = client.get("/v1/billing/invoices", headers=_headers("gm"))

    assert response.status_code == 200 and response.json() == {"data": []}


@pytest.mark.parametrize("method,path", [("post", "/v1/billing/checkout"), ("post", "/v1/billing/portal"),
                                         ("get", "/v1/billing/invoices")])
@pytest.mark.parametrize("enabled", [False, True])
def test_rbac_is_unchanged_by_the_kill_switch(monkeypatch, client, method, path, enabled):
    monkeypatch.setattr(settings, "online_billing_enabled", enabled)
    calls = _forbid_stripe(monkeypatch)
    monkeypatch.setattr(billing_router, "supabase", ForbiddenDB())

    assert getattr(client, method)(path, headers={"X-Forwarded-For": "10.9.9.4"}).status_code == 401
    for role in ("housekeeper", "engineer", "housekeeping_supervisor", "chief_engineer", "front_desk"):
        assert getattr(client, method)(path, headers=_headers(role)).status_code == 403
    assert calls == []


@pytest.mark.asyncio
@pytest.mark.usefixtures("online_billing_enabled")
async def test_enabled_checkout_authentication_failure_mutates_nothing(monkeypatch):
    db = FakeDB({"subscriptions": [{"tenant_id": HOTEL, "stripe_customer_id": "cus_1"}]})
    monkeypatch.setattr(billing_router, "supabase", db)

    def _auth_failure(**_kwargs):
        raise stripe.AuthenticationError("Invalid API Key provided (synthetic)")

    monkeypatch.setattr(stripe.checkout.Session, "create", _auth_failure)
    with pytest.raises(stripe.AuthenticationError):
        await billing_router.create_checkout_session(current_user=GM)
    assert _no_writes(db)


# ---------------------------------------------------------------------------
# hotel creation
# ---------------------------------------------------------------------------

def test_disabled_hotel_creation_http_works_without_a_stripe_customer(monkeypatch, billing_disabled, client):
    db = FakeDB({"tenants": [], "departments": [], "user_roles": [], "subscriptions": []})
    monkeypatch.setattr(hotels_router, "supabase", db)

    response = client.post("/v1/hotels", headers=_headers("gm", hotel_id=None),
                           json={"name": "Synthetic Inn", "room_count": 80, "timezone": "America/Chicago"})

    assert response.status_code == 200
    assert response.json()["data"]["subscription"]["plan_status"] == "trialing"
    (subscription,) = db.rows["subscriptions"]
    assert subscription["stripe_customer_id"] == ""
    assert not any(table == "subscriptions" for table, *_ in db.updates)


@pytest.mark.asyncio
@pytest.mark.usefixtures("online_billing_enabled")
async def test_enabled_hotel_creation_creates_one_stripe_customer(monkeypatch):
    db = FakeDB({"tenants": [], "departments": [], "user_roles": [], "subscriptions": []})
    monkeypatch.setattr(hotels_router, "supabase", db)
    calls = []
    monkeypatch.setattr(stripe.Customer, "create",
                        lambda **kw: calls.append(kw) or SimpleNamespace(id="cus_synthetic_1"))

    await hotels_router.create_hotel(body=CreateHotelRequest(name="Synthetic Inn", room_count=80,
                                                             timezone="America/Chicago"), current_user=GM)

    assert len(calls) == 1 and calls[0]["metadata"]["room_count"] == "80"
    assert db.rows["subscriptions"][0]["stripe_customer_id"] == "cus_synthetic_1"


@pytest.mark.asyncio
@pytest.mark.usefixtures("online_billing_enabled")
async def test_enabled_hotel_creation_survives_a_stripe_authentication_failure(monkeypatch):
    db = FakeDB({"tenants": [], "departments": [], "user_roles": [], "subscriptions": []})
    monkeypatch.setattr(hotels_router, "supabase", db)

    def _auth_failure(**_kwargs):
        raise stripe.AuthenticationError("Invalid API Key provided (synthetic)")

    monkeypatch.setattr(stripe.Customer, "create", _auth_failure)
    result = await hotels_router.create_hotel(body=CreateHotelRequest(name="Synthetic Inn", room_count=80,
                                                                      timezone="America/Chicago"), current_user=GM)

    assert result["data"]["subscription"]["plan_status"] == "trialing"
    assert db.rows["subscriptions"][0]["stripe_customer_id"] == ""


# ---------------------------------------------------------------------------
# monthly true-up: cron endpoint, scheduler, direct calls, injected processors
# ---------------------------------------------------------------------------

class _ForbiddenProcessor:
    def run_period(self, *_a, **_k):
        raise AssertionError("the true-up processor must not run while online billing is disabled")

    run_due = run_period


def test_disabled_true_up_skips_before_any_ledger_read(monkeypatch, billing_disabled):
    monkeypatch.setattr(internal_router, "supabase", ForbiddenDB())

    for kwargs in ({}, {"processor": _ForbiddenProcessor()}):
        result = internal_router.run_monthly_trueup(**kwargs)
        assert result["status"] == "skipped" and result["reason"] == "online_billing_disabled"
        assert (result["invoiced"], result["errors"], result["skipped"]) == (0, 0, 0)


def test_disabled_true_up_cron_http_records_an_intentional_skip(monkeypatch, billing_disabled, client):
    recorded = []
    monkeypatch.setattr(internal_router, "supabase", ForbiddenDB())
    monkeypatch.setattr(internal_router, "_record_cron_run", lambda job, *, error=None: recorded.append((job, error)))

    response = client.post("/v1/internal/billing/monthly-trueup",
                           headers={"X-Cron-Secret": settings.cron_secret, "X-Forwarded-For": "10.9.9.5"})

    assert response.status_code == 200 and response.json()["reason"] == "online_billing_disabled"
    assert recorded == [("billing.monthly-trueup", DISABLED_SKIP_ERROR)]


@pytest.mark.asyncio
async def test_disabled_scheduler_job_skips_before_any_billing_state_mutation(monkeypatch, billing_disabled):
    recorded = []
    ledger_db = ForbiddenDB()
    monkeypatch.setattr(internal_router, "supabase", ledger_db)
    monkeypatch.setattr(internal_router, "_record_cron_run", lambda job, *, error=None: recorded.append((job, error)))
    job = core_scheduler._make_job("billing.monthly-trueup", core_scheduler._job_handlers()["billing.monthly-trueup"])

    await job()

    assert recorded == [("billing.monthly-trueup", DISABLED_SKIP_ERROR)]


@pytest.mark.parametrize("source", ["period_end", "cancellation"])
def test_disabled_direct_true_up_tenant_prepares_nothing(billing_disabled, source):
    from datetime import date

    for processor in (None, _ForbiddenProcessor()):
        result = billing_router.true_up_tenant(HOTEL, date(2026, 11, 1), source=source, processor=processor)
        assert result == {"status": "skipped", "reason": "online_billing_disabled"}


def test_disabled_outbox_processor_factory_is_refused(billing_disabled):
    with pytest.raises(billing_trueup.OnlineBillingDisabled):
        billing_trueup.default_processor()


@pytest.mark.usefixtures("online_billing_enabled")
def test_enabled_true_up_runs_through_the_outbox(monkeypatch):
    worker = SimpleNamespace(run_due=lambda **_k: {}, run_period=_forbidden)
    monkeypatch.setattr(billing_trueup, "default_processor", lambda: worker)
    monkeypatch.setattr(internal_router, "supabase", FakeDB({"credit_ledger": []}))

    assert internal_router.run_monthly_trueup() == {"invoiced": 0, "errors": 0, "skipped": 0, "reconciled": {}}


# ---------------------------------------------------------------------------
# H4 agent-billing true-up CLI (separate customer-agent billing; never enabled here)
# ---------------------------------------------------------------------------

class _ForbiddenStore:
    def __getattr__(self, name):
        raise AssertionError(f"billing store {name!r} used while the true-up must be refused")


@pytest.mark.parametrize("command", ["trueup-prepare", "trueup-run"])
def test_disabled_agent_billing_cli_true_up_is_refused_even_with_its_own_gate_on(monkeypatch, billing_disabled,
                                                                                 command, capsys):
    # The H4 process gate alone would allow this in APP_ENV=test with a test-mode key: the kill switch is independent.
    monkeypatch.setenv("AGENT_BILLING_STRIPE_TRUEUP_ENABLED", "true")
    monkeypatch.setattr(agent_billing_cli, "_store", lambda: _ForbiddenStore())

    assert agent_billing_cli.main([command]) == 2
    assert "online billing is disabled" in capsys.readouterr().err


@pytest.mark.parametrize("command", ["trueup-prepare", "trueup-run"])
@pytest.mark.usefixtures("online_billing_enabled")
def test_enabled_agent_billing_cli_keeps_the_h4_production_and_process_gates(monkeypatch, command, capsys):
    _forbid_stripe(monkeypatch)
    monkeypatch.setattr(agent_billing_cli, "_store", lambda: _ForbiddenStore())

    monkeypatch.delenv("AGENT_BILLING_STRIPE_TRUEUP_ENABLED", raising=False)
    assert agent_billing_cli.main([command]) == 2  # H4 process gate off by default

    monkeypatch.setenv("AGENT_BILLING_STRIPE_TRUEUP_ENABLED", "true")
    monkeypatch.setattr(settings, "app_env", "production")
    assert agent_billing_cli.main([command]) == 2  # production prohibition preserved
    assert "Stripe true-up is disabled" in capsys.readouterr().err


# ---------------------------------------------------------------------------
# internal usage accounting stays operational
# ---------------------------------------------------------------------------

@pytest.mark.asyncio
async def test_disabled_billing_keeps_internal_usage_accounting(monkeypatch, billing_disabled):
    from middleware import credits

    ledger = {"period_start": "2026-12-01", "period_end": "2026-12-31", "credits_used": 1200,
              "credits_included": 5000, "overage_cost_cents": 0}
    monkeypatch.setattr(credits, "get_or_create_current_period_ledger", lambda hotel_id: ledger)
    monkeypatch.setattr(billing_router, "supabase", FakeDB({"subscriptions": [
        {"tenant_id": HOTEL, "cap_cents": 20000, "base_fee_cents": 9900}]}))

    data = (await billing_router.get_credits(current_user=GM))["data"]

    assert data["credits_used"] == 1200 and data["credits_remaining"] == 3800 and data["cap_cents"] == 20000
