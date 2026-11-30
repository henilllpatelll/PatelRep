"""
Online billing while Stripe is not configured (no secret key and/or no webhook signing secret).

Founder decision 2026-11-30: no Stripe payment processing until commercial readiness. Internal usage accounting and
budget protections stay. With the Stripe variables removed, the API must:

1. refuse every Stripe webhook before reading or verifying it (503), with no database write;
2. send no Stripe request from checkout, portal, invoices or hotel creation (an empty key is not "no key" to the SDK);
3. skip the monthly true-up without preparing, finalizing or submitting anything, and record the skip visibly
   (never as a success), so every ended period is still billed once billing is configured.

Configured behavior is unchanged and stays covered by tests/test_billing_trueup.py and the smoke webhook tests.
"""

from types import SimpleNamespace

import pytest
from fastapi import HTTPException

from core.config import settings
from middleware.auth import CurrentUser
from models.requests import CreateHotelRequest
from routers import billing as billing_router
from routers import hotels as hotels_router
from routers import internal as internal_router
from routers import webhooks as webhooks_router
from services import billing_trueup
from tests.smoke.fake_supabase import FakeDB
from tests.smoke.test_webhooks_and_transitions import FakeRequest

GM = CurrentUser(user_id="user-gm", hotel_id="hotel-a", role="gm", email="gm@x.test")


def _forbidden(*_args, **_kwargs):
    raise AssertionError("no Stripe call may be made while online billing is not configured")


class _ForbiddenBody(FakeRequest):
    async def body(self):
        raise AssertionError("the webhook body must not be read while billing webhooks are not enabled")


@pytest.fixture
def no_stripe(monkeypatch):
    monkeypatch.setattr(settings, "stripe_secret_key", "")
    monkeypatch.setattr(settings, "stripe_webhook_secret", "")
    for target, name in [
        (billing_router.stripe.checkout.Session, "create"),
        (billing_router.stripe.billing_portal.Session, "create"),
        (billing_router.stripe.Invoice, "list"),
        (billing_router.stripe.Customer, "create"),
        (webhooks_router.stripe.Webhook, "construct_event"),
    ]:
        monkeypatch.setattr(target, name, _forbidden)
    monkeypatch.setattr(billing_trueup, "default_processor", _forbidden)


# ---------------------------------------------------------------------------
# webhook
# ---------------------------------------------------------------------------

@pytest.mark.asyncio
@pytest.mark.parametrize("secret", ["", "   "])
async def test_stripe_webhook_is_refused_without_a_signing_secret(monkeypatch, no_stripe, secret):
    monkeypatch.setattr(settings, "stripe_webhook_secret", secret)
    db = FakeDB({"subscriptions": [{"tenant_id": "hotel-a", "plan_status": "trialing"}], "stripe_webhook_events": []})
    monkeypatch.setattr(webhooks_router, "supabase", db)

    with pytest.raises(HTTPException) as exc:
        await webhooks_router.stripe_webhook(_ForbiddenBody(headers={"stripe-signature": "t=1,v1=00"}))

    assert exc.value.status_code == 503
    assert db.rows["stripe_webhook_events"] == []
    assert db.rows["subscriptions"][0]["plan_status"] == "trialing"


@pytest.mark.asyncio
async def test_stripe_webhook_still_verifies_when_a_signing_secret_is_configured(monkeypatch):
    assert settings.stripe_webhook_configured  # the smoke conftest configures a synthetic value
    seen = {}

    def _verify(payload, sig, secret):
        seen["secret"] = secret
        raise ValueError("bad signature")

    monkeypatch.setattr(webhooks_router.stripe.Webhook, "construct_event", _verify)
    with pytest.raises(HTTPException) as exc:
        await webhooks_router.stripe_webhook(FakeRequest(headers={"stripe-signature": "t=1,v1=00"}))

    assert exc.value.status_code == 400
    assert seen["secret"] == settings.stripe_webhook_secret


# ---------------------------------------------------------------------------
# billing endpoints and hotel creation
# ---------------------------------------------------------------------------

@pytest.mark.asyncio
@pytest.mark.parametrize("endpoint", [billing_router.create_checkout_session, billing_router.create_portal_session])
async def test_checkout_and_portal_refuse_without_a_stripe_key(monkeypatch, no_stripe, endpoint):
    monkeypatch.setattr(billing_router, "supabase", FakeDB({"subscriptions": [
        {"tenant_id": "hotel-a", "stripe_customer_id": "cus_1", "stripe_subscription_id": None}]}))

    with pytest.raises(HTTPException) as exc:
        await endpoint(current_user=GM)

    assert exc.value.status_code == 503


@pytest.mark.asyncio
async def test_invoices_are_empty_without_a_stripe_key(monkeypatch, no_stripe):
    monkeypatch.setattr(billing_router, "supabase", FakeDB({"subscriptions": [
        {"tenant_id": "hotel-a", "stripe_customer_id": "cus_1"}]}))

    assert await billing_router.list_invoices(current_user=GM) == {"data": []}


@pytest.mark.asyncio
async def test_hotel_creation_sends_no_stripe_request_without_a_key(monkeypatch, no_stripe):
    db = FakeDB({"tenants": [], "departments": [], "user_roles": [], "subscriptions": []})
    monkeypatch.setattr(hotels_router, "supabase", db)
    body = CreateHotelRequest(name="Synthetic Inn", room_count=80, timezone="America/Chicago")

    result = await hotels_router.create_hotel(body=body, current_user=GM)

    assert result["data"]["subscription"]["plan_status"] == "trialing"
    assert db.rows["subscriptions"][0]["stripe_customer_id"] == ""


# ---------------------------------------------------------------------------
# monthly true-up
# ---------------------------------------------------------------------------

def test_true_up_prepares_and_finalizes_nothing_without_a_stripe_key(monkeypatch, no_stripe):
    db = FakeDB({"credit_ledger": [{"tenant_id": "hotel-a", "period_start": "2026-11-01",
                                    "period_end": "2026-11-30", "is_finalized": False}]})
    monkeypatch.setattr(internal_router, "supabase", db)

    result = internal_router.run_monthly_trueup()

    assert result["status"] == "skipped" and result["reason"] == "billing_provider_not_configured"
    assert db.rows["credit_ledger"][0]["is_finalized"] is False


@pytest.mark.asyncio
async def test_true_up_cron_records_the_skip_as_not_a_success(monkeypatch, no_stripe):
    recorded = []
    monkeypatch.setattr(internal_router, "_record_cron_run",
                        lambda job, *, error=None: recorded.append((job, error)))

    result = await internal_router.monthly_trueup(x_cron_secret=settings.cron_secret)

    assert result["reason"] == "billing_provider_not_configured"
    assert recorded == [("billing.monthly-trueup", "skipped: billing provider is not configured")]


def test_true_up_runs_normally_when_a_stripe_key_is_configured(monkeypatch):
    assert settings.stripe_api_configured  # the smoke conftest configures a synthetic value
    worker = SimpleNamespace(run_due=lambda **_k: {}, run_period=_forbidden)
    monkeypatch.setattr(billing_trueup, "default_processor", lambda: worker)
    monkeypatch.setattr(internal_router, "supabase", FakeDB({"credit_ledger": []}))

    result = internal_router.run_monthly_trueup()

    assert result == {"invoiced": 0, "errors": 0, "skipped": 0, "reconciled": {}}
