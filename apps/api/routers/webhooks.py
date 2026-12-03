import hmac
import hashlib
import json
import logging
from datetime import datetime, timedelta, timezone as tz, date
from fastapi import APIRouter, Request, HTTPException
import stripe
from twilio.request_validator import RequestValidator
from core.database import supabase
from core.config import settings
from services.opera.webhooks import (
    handle_checkout,
    handle_checkin,
    handle_reservation_modified,
    handle_dnd,
    handle_make_up_room,
)

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/webhooks", tags=["webhooks"])

# WR-04: the Twilio sending number is global across tenants, so inbound `To` cannot
# disambiguate the owning hotel. Bound reply matching to a recent window so a stale
# outbound from another tenant months ago can't capture a fresh inbound reply.
INBOUND_MATCH_WINDOW_HOURS = 72


def _verify_twilio_signature(request: Request, params: dict) -> bool:
    """Twilio signs the exact public URL. Railway terminates TLS, so request.url may say http://."""
    signature = request.headers.get("x-twilio-signature", "")
    if not signature or not settings.twilio_auth_token:
        return False
    proto = request.headers.get("x-forwarded-proto", "https")
    host = request.headers.get("host", "")
    url = f"{proto}://{host}{request.url.path}"
    return RequestValidator(settings.twilio_auth_token).validate(url, params, signature)


def _verify_opera_signature(payload: bytes, signature_header: str, webhook_secret: str | None) -> bool:
    """
    Validate HMAC-SHA256 signature from Opera Business Events.

    The key is the per-hotel opera_credentials.webhook_secret (schema-provisioned,
    migration 002), mirroring the correct _verify_twilio_signature pattern above —
    NOT a CRON_SECRET derivation, which Oracle never knows and can never sign with.

    NOTE (06-RESEARCH Open Question 1 / Assumption A1): Oracle OHIP's exact webhook
    signing scheme (header name/algorithm/canonicalization) is unverified against a
    live OHIP sandbox. This uses the per-hotel shared secret from
    opera_credentials.webhook_secret per the schema contract. If a real pilot's
    webhooks fail verification, confirm the header name/algorithm against Oracle
    OHIP's Business Events docs.
    """
    if not signature_header or not webhook_secret:
        return False  # fail closed — missing signature or unprovisioned secret

    expected = hmac.new(webhook_secret.encode(), payload, hashlib.sha256).hexdigest()
    return hmac.compare_digest(f"sha256={expected}", signature_header)


@router.post("/opera")
async def opera_webhook(request: Request):
    """
    Opera Cloud Business Events webhook.
    Handles: RESERVATION.CHECKED_OUT, RESERVATION.CHECKED_IN,
             RESERVATION.MODIFIED, ROOM_STATUS.DO_NOT_DISTURB,
             ROOM_STATUS.MAKE_UP_ROOM
    """
    if settings.app_env == "staging" and not settings.staging_external_integrations_enabled:
        return {"status": "ignored", "reason": "opera_disabled_in_staging"}

    payload = await request.body()

    try:
        event_data = json.loads(payload)
    except json.JSONDecodeError:
        raise HTTPException(status_code=400, detail="Invalid JSON payload")

    opera_hotel_id = event_data.get("hotelId", "")
    event_type = event_data.get("eventType", "")
    event_payload = event_data.get("payload", {})

    # Resolve PatelRep hotel_id from Opera hotel identifier
    creds = supabase.table("opera_credentials")\
        .select("tenant_id, webhook_secret")\
        .eq("hotel_id_opera", opera_hotel_id)\
        .eq("is_connected", True)\
        .maybe_single()\
        .execute()

    if not creds or not creds.data:
        return {"status": "ignored", "reason": "hotel not found or not connected"}

    hotel_id = creds.data["tenant_id"]

    # D-03: webhooks cannot 403 — Oracle isn't redirectable — so a non-pilot hotel
    # is a silent no-op, mirroring the "hotel not found or not connected" ignore
    # above. Same lookup + None-guard as services/opera/sync.py::sync_reservations
    # and routers/integrations.py::_require_opera_pilot.
    tenant = supabase.table("tenants").select("opera_pilot_enabled")\
        .eq("id", hotel_id).maybe_single().execute()
    if not tenant or not tenant.data or not tenant.data.get("opera_pilot_enabled"):
        return {"status": "ignored", "reason": "opera_pilot_not_enabled"}

    # Optional HMAC validation (non-fatal in development)
    signature = request.headers.get("x-oracle-signature", "")
    webhook_secret = creds.data.get("webhook_secret")
    if settings.app_env == "production" and not _verify_opera_signature(payload, signature, webhook_secret):
        raise HTTPException(status_code=401, detail="Invalid webhook signature")

    # Dispatch to handlers
    handlers = {
        "RESERVATION.CHECKED_OUT": handle_checkout,
        "RESERVATION.CHECKED_IN": handle_checkin,
        "RESERVATION.MODIFIED": handle_reservation_modified,
        "ROOM_STATUS.DO_NOT_DISTURB": handle_dnd,
        "ROOM_STATUS.MAKE_UP_ROOM": handle_make_up_room,
    }

    handler = handlers.get(event_type)
    if handler:
        try:
            handler(hotel_id, event_payload)
        except Exception as e:
            # Log but never crash — return 200 so Opera doesn't retry
            logger.error("Opera webhook handler error for %s: %s", event_type, e)

    return {"status": "ok", "event_type": event_type}


@router.post("/stripe")
async def stripe_webhook(request: Request):
    """Stripe billing event webhook handler."""
    if not settings.stripe_webhook_configured:
        # Online billing is disabled (ONLINE_BILLING_ENABLED is not true, or no signing secret): refuse every event
        # before reading, verifying or processing it.
        raise HTTPException(status_code=503, detail="Billing webhooks are not enabled")
    payload = await request.body()
    sig = request.headers.get("stripe-signature", "")

    try:
        event = stripe.Webhook.construct_event(payload, sig, settings.stripe_webhook_secret)
    except Exception:
        raise HTTPException(status_code=400, detail="Invalid Stripe signature")

    # BILLING-09: Stripe explicitly documents that webhook endpoints "might
    # occasionally receive the same event more than once" — dedupe by event.id
    # before any handler runs any side effect. Insert-or-skip, not a DB
    # UNIQUE-constraint race guard — a duplicate delivery landing inside the
    # race window is an accepted, extremely low-probability residual risk
    # (see 16-RESEARCH.md).
    existing_event = supabase.table("stripe_webhook_events")\
        .select("event_id")\
        .eq("event_id", event.id)\
        .maybe_single()\
        .execute()
    if existing_event and existing_event.data:
        return {"status": "duplicate_ignored"}
    supabase.table("stripe_webhook_events").insert({
        "event_id": event.id,
        "event_type": event.type,
    }).execute()

    try:
        _handle_stripe_event(event)
    except Exception:
        # Retry-after-failure: the de-duplication marker must not swallow an event whose handling failed, or Stripe's
        # redelivery is ignored and the outcome is lost. Every handler below is idempotent, so a redelivery is safe.
        logger.error("Stripe event handling failed for type=%s; releasing the de-duplication marker for redelivery",
                     event.type)
        try:
            supabase.table("stripe_webhook_events").delete().eq("event_id", event.id).execute()
        except Exception:  # noqa: BLE001
            logger.error("could not release the de-duplication marker for a failed Stripe event")
        raise HTTPException(status_code=500, detail="Stripe event handling failed; it will be retried")
    return {"status": "ok"}


def _complete_invoice_item_ids(invoice) -> list[str]:
    """Invoice item ids on ALL lines of an invoice. Webhook payloads carry only the first page of lines; when Stripe
    says there are more, the rest is fetched (bounded). If that fetch fails, the first page is used and the legacy and
    H4 reconcilers associate the remainder from the item side (item -> invoice)."""
    from services.agent_billing.webhooks import _get, invoice_item_ids

    ids = invoice_item_ids(invoice)
    if not _get(_get(invoice, "lines"), "has_more"):
        return ids
    try:
        from services.billing_trueup import StripeTrueUpTransport

        complete = StripeTrueUpTransport(settings.stripe_secret_key or "").list_invoice_line_item_ids(_get(invoice, "id"))
    except Exception:  # noqa: BLE001 -- classified transport errors; never fatal for the event
        logger.warning("could not page invoice lines; reconcilers will complete the association")
        return ids
    return list(dict.fromkeys(ids + complete))


def _metadata_hotel_id(obj):
    """``metadata.hotel_id`` of a Stripe object. stripe-python 16 objects are not dicts (``.get`` raises), so a real
    verified event needs item access; plain dicts and test doubles work the same way."""
    from services.agent_billing.webhooks import _get

    hotel_id = _get(_get(obj, "metadata"), "hotel_id")
    return hotel_id if isinstance(hotel_id, str) and hotel_id else None


def _handle_stripe_event(event) -> None:
    if not settings.stripe_webhook_configured:
        # Defense in depth for any caller other than the gated route: no subscription, ledger or outbox change while
        # online billing is disabled.
        raise RuntimeError("online billing is disabled")
    if event.type in ("customer.subscription.created", "customer.subscription.updated"):
        sub = event.data.object
        hotel_id = _metadata_hotel_id(sub)
        if hotel_id:
            def _ts(unix):
                if not unix:
                    return None
                return datetime.fromtimestamp(unix, tz=tz.utc).isoformat()

            supabase.table("subscriptions").update({
                "plan_status": sub.status,
                "stripe_subscription_id": sub.id,
                "trial_end": _ts(getattr(sub, "trial_end", None)),
                "current_period_start": _ts(getattr(sub, "current_period_start", None)),
                "current_period_end": _ts(getattr(sub, "current_period_end", None)),
            }).eq("tenant_id", hotel_id).execute()

    elif event.type == "customer.subscription.deleted":
        sub = event.data.object
        hotel_id = _metadata_hotel_id(sub)
        if hotel_id:
            from routers.billing import true_up_tenant
            today = date.today()
            # Mid-period cancellation billing has no approved commercial policy: the period's overage is recorded in
            # the legacy outbox in manual_intervention ('cancellation_policy_pending') and never sent to Stripe.
            # A failure raises, so the event is redelivered instead of the period being silently skipped.
            true_up_tenant(hotel_id, date(today.year, today.month, 1), source="cancellation")
            supabase.table("subscriptions")\
                .update({"plan_status": "cancelled"})\
                .eq("tenant_id", hotel_id)\
                .execute()

    elif event.type == "checkout.session.completed":
        session = event.data.object
        hotel_id = _metadata_hotel_id(session)
        stripe_sub_id = getattr(session, "subscription", None)
        if hotel_id and stripe_sub_id:
            supabase.table("subscriptions").update({
                "plan_status": "active",
                "stripe_subscription_id": stripe_sub_id,
            }).eq("tenant_id", hotel_id).execute()

    elif event.type == "invoice.payment_failed":
        sub_id = _invoice_subscription_id(event.data.object)
        if sub_id:
            supabase.table("subscriptions")\
                .update({"plan_status": "past_due"})\
                .eq("stripe_subscription_id", sub_id)\
                .execute()

    if not event.type.startswith("invoice."):
        return
    inv = event.data.object
    item_ids = _complete_invoice_item_ids(inv)

    # Legacy true-up outbox (migration 250): associate by invoice item id (or a previously recorded invoice id) with
    # the operation for the month the item was created for -- never by the date the webhook arrives (H4 audit F1).
    # Customer-checked, stale-event tolerant, idempotent. A failure raises so the event is redelivered.
    from services.billing_trueup import TrueUpStore, apply_invoice_event
    apply_invoice_event(event, TrueUpStore(supabase), item_ids)

    invoice_id = getattr(inv, "id", None)
    if event.type == "invoice.paid" and item_ids and invoice_id:
        # Ledgers finalized before the outbox existed carry only the item id: stamp the invoice on exactly those.
        sub_id = _invoice_subscription_id(inv)
        sub_row = None
        if sub_id:
            sub_row = supabase.table("subscriptions")\
                .select("tenant_id")\
                .eq("stripe_subscription_id", sub_id)\
                .maybe_single()\
                .execute()
        if sub_row and sub_row.data:
            supabase.table("credit_ledger")\
                .update({"stripe_invoice_id": invoice_id})\
                .eq("tenant_id", sub_row.data["tenant_id"])\
                .in_("stripe_invoice_item_id", item_ids)\
                .execute()

    # H4 outbox (agent overage). Idempotent, customer-checked, live-mode refusing; a failure here must not undo the
    # legacy handling above, and the H4 reconciler re-derives anything missed from Stripe itself.
    try:
        from services.agent_billing.store import CustomerBillingStore
        from services.agent_billing.webhooks import handle_invoice_event
        handle_invoice_event(event, CustomerBillingStore(supabase), item_ids=item_ids)
    except Exception:  # noqa: BLE001
        logger.error("H4 invoice event handling failed for event type=%s (reconciler will retry from Stripe)",
                     event.type)


def _invoice_subscription_id(invoice) -> str | None:
    """Subscription id of an invoice for both API shapes: ``parent.subscription_details.subscription`` (current
    API versions, where the top-level field was removed) and the older top-level ``subscription``."""
    from services.agent_billing.webhooks import _get, _id

    parent = _get(invoice, "parent")
    sub = _get(_get(parent, "subscription_details"), "subscription") or _get(invoice, "subscription")
    sub = _id(sub)
    return sub if isinstance(sub, str) else None


@router.post("/twilio-sms")
async def twilio_sms_webhook(request: Request):
    """Inbound guest SMS. Reply-only matching (D-02) — never creates a guest request."""
    form = await request.form()
    params = {k: str(v) for k, v in form.items()}
    if settings.app_env == "production" and not _verify_twilio_signature(request, params):
        raise HTTPException(status_code=401, detail="Invalid Twilio signature")

    from_number = params.get("From", "")
    body = params.get("Body", "")
    provider_sid = params.get("MessageSid")
    if not from_number or not body:
        return {"status": "ignored", "reason": "missing_from_or_body"}

    try:
        match_since = (datetime.now(tz.utc) - timedelta(hours=INBOUND_MATCH_WINDOW_HOURS)).isoformat()
        recent = supabase.table("guest_messages").select(
            "guest_request_id, tenant_id"
        ).eq("direction", "outbound").eq("recipient", from_number).gte(
            "created_at", match_since
        ).order("created_at", desc=True).limit(1).execute().data or []
        if not recent:
            # D-02: never auto-create a guest request from a cold inbound text.
            logger.warning("Inbound SMS with no matching outbound thread (from=***%s)", from_number[-4:])
            return {"status": "ignored", "reason": "no_matching_outbound"}

        match = recent[0]
        tenant_id = match["tenant_id"]
        guest_request_id = match["guest_request_id"]
        message = supabase.table("guest_messages").insert({
            "tenant_id": tenant_id,
            "guest_request_id": guest_request_id,
            "direction": "inbound",
            "channel": "sms",
            "body": body,
            "recipient": from_number,
            "delivery_status": "received",
            "provider_message_id": provider_sid,
            "excluded_from_ai": True,
        }).execute().data[0]
        supabase.table("guest_request_events").insert({
            "tenant_id": tenant_id,
            "guest_request_id": guest_request_id,
            "event_type": "guest_contacted",
            "source": "sms",
            "detail": "Guest replied by SMS",
            "metadata": {"message_id": message["id"]},
        }).execute()
    except Exception as exc:  # noqa: BLE001
        # Log but never crash — Twilio retry-storms on non-2xx.
        logger.error("Twilio inbound handler error: %s", exc)
        return {"status": "error_logged"}

    return {"status": "ok"}


TWILIO_STATUS_MAP = {
    "queued": "queued", "accepted": "queued", "sending": "sent", "sent": "sent",
    "delivered": "delivered", "undelivered": "undelivered", "failed": "failed",
}


@router.post("/twilio-status")
async def twilio_status_webhook(request: Request):
    """Delivery status callback. guest_messages is append-only, so status lands in its event table."""
    form = await request.form()
    params = {k: str(v) for k, v in form.items()}
    if settings.app_env == "production" and not _verify_twilio_signature(request, params):
        raise HTTPException(status_code=401, detail="Invalid Twilio signature")

    provider_sid = params.get("MessageSid", "")
    raw_status = params.get("MessageStatus", "")
    error_code = params.get("ErrorCode") or None
    mapped = TWILIO_STATUS_MAP.get(raw_status)
    if not provider_sid or not mapped:
        return {"status": "ignored", "reason": "unknown_status"}

    try:
        prior = supabase.table("guest_message_delivery_events").select(
            "guest_message_id, tenant_id"
        ).eq("provider_message_id", provider_sid).order(
            "created_at", desc=True
        ).limit(1).execute().data or []
        if not prior:
            return {"status": "ignored", "reason": "unknown_message"}
        supabase.table("guest_message_delivery_events").insert({
            "tenant_id": prior[0]["tenant_id"],
            "guest_message_id": prior[0]["guest_message_id"],
            "status": mapped,
            "provider_message_id": provider_sid,
            "error_code": error_code,
            "failure_reason": "provider_callback" if mapped in ("failed", "undelivered") else None,
        }).execute()
    except Exception as exc:  # noqa: BLE001
        logger.error("Twilio status handler error: %s", exc)
        return {"status": "error_logged"}

    return {"status": "ok"}
