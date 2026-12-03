import logging
from html import escape
from fastapi import APIRouter, Header, HTTPException
from core.config import settings
from core.database import supabase
from services import email_delivery
from services.reporting.delivery import resolve_emails as resolve_report_emails
from routers.evidence import run_evidence_reminders
from services.safety.contracts import calculate_next_training_due_date, should_schedule_training_assignment
from datetime import date, datetime, timedelta, timezone

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/internal", tags=["internal"])


def verify_cron(x_cron_secret: str = Header(None)):
    if x_cron_secret != settings.cron_secret:
        raise HTTPException(status_code=401, detail="Invalid cron secret")


def _record_cron_run(job_name: str, *, error: str | None = None) -> None:
    """Write last success/failure timestamp for health monitoring. Best-effort."""
    try:
        now = datetime.now(timezone.utc).isoformat()
        prior = (
            supabase.table("cron_health").select("run_count")
            .eq("job_name", job_name).maybe_single().execute()
        )
        prior_count = (prior.data or {}).get("run_count", 0) if (prior and prior.data) else 0
        patch: dict = {"updated_at": now, "run_count": (prior_count or 0) + 1}
        if error:
            patch["last_failure_at"] = now
            patch["last_error"] = error[:500]
        else:
            patch["last_success_at"] = now
            patch["last_error"] = None
        supabase.table("cron_health").upsert(
            {"job_name": job_name, **patch}, on_conflict="job_name"
        ).execute()
    except Exception as exc:
        logger.warning("cron_health write failed for %s: %s", job_name, exc)


def _queue_safety_notification(tenant_id: str, user_id: str, notification_type: str, title: str, body: str, data: dict) -> bool:
    """Queue once per action/day; provider delivery is intentionally a later concern."""
    existing = (
        supabase.table("notifications").select("id").eq("tenant_id", tenant_id).eq("user_id", user_id)
        .eq("type", notification_type).contains("data", data).gte("created_at", f"{date.today().isoformat()}T00:00:00+00:00")
        .maybe_single().execute()
    )
    if existing and existing.data:
        return False
    notification = supabase.table("notifications").insert({
        "tenant_id": tenant_id, "user_id": user_id, "type": notification_type,
        "title": title, "body": body, "data": data,
    }).execute().data[0]
    supabase.table("notification_deliveries").insert({
        "tenant_id": tenant_id, "notification_id": notification["id"], "user_id": user_id,
        "channel": "in_app", "status": "queued",
    }).execute()
    return True


def run_safety_training_assignments(*, today: date | None = None) -> dict[str, int]:
    """Create one open training requirement per covered employee and queue due-state notices."""
    current_day = today or date.today()
    courses = supabase.table("safety_training_courses").select("*").eq("is_active", True).execute().data or []
    employees = supabase.table("user_roles").select("user_id, tenant_id, role, created_at").eq("is_active", True).execute().data or []
    assignments = supabase.table("safety_training_assignments").select("*").execute().data or []
    created = reminders = escalations = 0
    for course in courses:
        tenant_employees = [employee for employee in employees if employee["tenant_id"] == course["tenant_id"]]
        for employee in tenant_employees:
            relevant = [item for item in assignments if item["course_id"] == course["id"] and item["employee_id"] == employee["user_id"]]
            open_due = [date.fromisoformat(item["due_date"]) for item in relevant if not item.get("completed_at")]
            completed_dates = [datetime.fromisoformat(item["completed_at"].replace("Z", "+00:00")).date() for item in relevant if item.get("completed_at")]
            last_completed = max(completed_dates) if completed_dates else None
            if should_schedule_training_assignment(employee_role=employee["role"], covered_roles=course["covered_roles"], existing_open_due_dates=open_due, last_completed_on=last_completed, recurrence_months=course["recurrence_months"], today=current_day):
                hired_on = datetime.fromisoformat(employee["created_at"].replace("Z", "+00:00")).date()
                due = calculate_next_training_due_date(last_completed, course["recurrence_months"]) if last_completed else hired_on + timedelta(days=course["new_hire_deadline_days"])
                record = supabase.table("safety_training_assignments").insert({"tenant_id": course["tenant_id"], "course_id": course["id"], "employee_id": employee["user_id"], "due_date": due.isoformat(), "assigned_by": None}).execute().data[0]
                assignments.append(record)
                open_due = [due]
                created += 1
            for due in open_due:
                kind = "safety_training_overdue" if due < current_day else "safety_training_reminder"
                if due > current_day + timedelta(days=14):
                    continue
                if _queue_safety_notification(course["tenant_id"], employee["user_id"], kind, "Safety training due", f"{course['course_name']} is due {due.isoformat()}.", {"assignment_id": next((item["id"] for item in assignments if item["course_id"] == course["id"] and item["employee_id"] == employee["user_id"] and not item.get("completed_at")), None)}):
                    reminders += 1
                if due < current_day:
                    managers = supabase.table("user_roles").select("user_id").eq("tenant_id", course["tenant_id"]).in_("role", ["gm", "housekeeping_supervisor", "chief_engineer"]).eq("is_active", True).execute().data or []
                    for manager in managers:
                        if _queue_safety_notification(course["tenant_id"], manager["user_id"], "safety_training_escalation", "Overdue safety training", f"{course['course_name']} is overdue for a covered employee.", {"employee_id": employee["user_id"], "course_id": course["id"]}):
                            escalations += 1
    return {"assignments_created": created, "reminders_queued": reminders, "escalations_queued": escalations}


@router.post("/safety/training-assignments")
async def schedule_safety_training_assignments(x_cron_secret: str = Header(None)):
    verify_cron(x_cron_secret)
    try:
        result = run_safety_training_assignments()
    except Exception as exc:
        logger.error("Safety training scheduler failed: %s", exc, exc_info=True)
        _record_cron_run("safety.training-assignments", error=str(exc))
        raise HTTPException(status_code=500, detail="Safety training scheduler failed.") from exc
    _record_cron_run("safety.training-assignments")
    return {"status": "ok", **result}


def run_missing_drill_follow_up_escalations(*, now: datetime | None = None) -> int:
    """Escalate a drill lacking documented follow-up evidence after one day."""
    current_time = now or datetime.now(timezone.utc)
    drills = supabase.table("emergency_drills").select("id, tenant_id, drill_type, occurred_at").lt("occurred_at", (current_time - timedelta(days=1)).isoformat()).execute().data or []
    linked = supabase.table("emergency_drill_follow_up_evidence").select("drill_id").execute().data or []
    linked_ids = {item["drill_id"] for item in linked}
    queued = 0
    for drill in drills:
        if drill["id"] in linked_ids:
            continue
        role = "chief_engineer" if drill["drill_type"] in {"fire", "evacuation", "security"} else "housekeeping_supervisor"
        targets = supabase.table("user_roles").select("user_id").eq("tenant_id", drill["tenant_id"]).eq("role", role).eq("is_active", True).execute().data or []
        for target in targets:
            if _queue_safety_notification(drill["tenant_id"], target["user_id"], "safety_drill_follow_up_escalation", "Drill follow-up evidence required", f"{drill['drill_type']} drill needs follow-up evidence.", {"drill_id": drill["id"]}):
                queued += 1
    return queued


@router.post("/safety/drill-follow-up")
async def escalate_missing_drill_follow_up(x_cron_secret: str = Header(None)):
    verify_cron(x_cron_secret)
    try:
        queued = run_missing_drill_follow_up_escalations()
    except Exception as exc:
        logger.error("Safety drill follow-up escalation failed: %s", exc, exc_info=True)
        _record_cron_run("safety.drill-follow-up", error=str(exc))
        raise HTTPException(status_code=500, detail="Safety drill follow-up escalation failed.") from exc
    _record_cron_run("safety.drill-follow-up")
    return {"status": "ok", "escalations_queued": queued}


@router.post("/evidence/reminders")
async def send_evidence_reminders(x_cron_secret: str = Header(None)):
    """Cron: remind staff and GM of due or overdue controlled acknowledgements."""
    verify_cron(x_cron_secret)
    try:
        sent = run_evidence_reminders()
    except Exception as exc:
        logger.error("Evidence reminder cron failed: %s", exc, exc_info=True)
        _record_cron_run("evidence.reminders", error=str(exc))
        raise HTTPException(status_code=500, detail="Evidence reminder cron failed.") from exc
    _record_cron_run("evidence.reminders")
    return {"status": "ok", "reminder_actions": sent}


@router.post("/predictions/run")
async def run_predictions(x_cron_secret: str = Header(None)):
    """Cron job: run room readiness predictions for all hotels."""
    verify_cron(x_cron_secret)
    from services.ai.predictions import run_all_hotel_predictions
    result = run_all_hotel_predictions()
    _record_cron_run("predictions.run")
    return {"status": "ok", **result}


def _system_actor_for_tenant(tenant_id: str) -> str | None:
    """work_orders.created_by is a NOT NULL FK to auth.users, so a
    cron-generated PM work order needs a real user to attribute to — a
    synthetic all-zeros placeholder UUID isn't a valid FK target and made
    every PM work-order insert fail (23503). Prefer the tenant's GM, since PM
    schedules aren't owned by any specific staff member; fall back to any
    active staff record rather than leaving the tenant's PM program silently
    broken."""
    gm = (
        supabase.table("user_roles").select("user_id")
        .eq("tenant_id", tenant_id).eq("role", "gm").eq("is_active", True)
        .limit(1).execute()
    )
    if gm.data:
        return gm.data[0]["user_id"]
    any_staff = (
        supabase.table("user_roles").select("user_id")
        .eq("tenant_id", tenant_id).eq("is_active", True)
        .limit(1).execute()
    )
    return any_staff.data[0]["user_id"] if any_staff.data else None


@router.post("/pm/check-due")
async def check_due_pm(x_cron_secret: str = Header(None)):
    verify_cron(x_cron_secret)
    today = date.today()

    from services.pm_schedules import advance_pm_schedule_on_generate, has_open_pm_work_order

    overdue_pms = supabase.table("pm_schedules")\
        .select("*, assets(tenant_id, name, id)")\
        .eq("is_active", True)\
        .lte("next_due_at", today.isoformat())\
        .execute()

    created_count = 0
    skipped_count = 0
    for pm in (overdue_pms.data or []):
        asset = pm.get("assets", {})
        tenant_id = asset.get("tenant_id")
        # A work order for this cycle is already open — do not regenerate a
        # duplicate. This is the actual duplicate-WO guard; recurrence_basis
        # only controls when next_due_at moves (see advance_pm_schedule_on_generate).
        if has_open_pm_work_order(pm["id"], tenant_id):
            skipped_count += 1
            continue
        actor_id = _system_actor_for_tenant(tenant_id)
        if not actor_id:
            logger.warning(
                "pm.check-due: no active staff found for tenant %s, skipping PM schedule %s",
                tenant_id, pm["id"],
            )
            skipped_count += 1
            continue
        created_wo = supabase.table("work_orders").insert({
            "tenant_id": tenant_id,
            "title": f"PM: {pm['name']}",
            "description": pm.get("description"),
            "category": "general",
            "priority": "normal",
            "asset_id": asset.get("id"),
            "created_by": actor_id,
            "is_pm_generated": True,
            "pm_schedule_id": pm["id"],
            "sla_minutes": 480,
            "due_at": (datetime.now(timezone.utc) + timedelta(hours=8)).isoformat(),
        }).execute()
        advance_pm_schedule_on_generate(pm)
        created_count += 1
        new_wo = (created_wo.data or [{}])[0].get("id")
        if new_wo:
            from services.engineering_notify import notify_managers
            notify_managers(
                tenant_id=tenant_id, event="pm_due", title="Preventive maintenance due", body=f"PM: {pm['name']}",
                subject_key="wo_id", subject_id=str(new_wo), data={"url": f"/(app)/work-orders/{new_wo}", "pm_schedule_id": str(pm["id"])},
            )

    _record_cron_run("pm.check-due")
    return {
        "status": "ok",
        "pm_work_orders_created": created_count,
        "pm_work_orders_skipped": skipped_count,
    }


@router.post("/tasks/generate-recurring")
async def check_due_task_schedules(x_cron_secret: str = Header(None)):
    """Cron: generate the next occurrence for every due, active task_schedules row."""
    verify_cron(x_cron_secret)
    now = datetime.now(timezone.utc)

    from services.task_schedules import generate_task_from_schedule

    due_schedules = (
        supabase.table("task_schedules")
        .select("*")
        .eq("is_active", True)
        .lte("next_due_at", now.isoformat())
        .execute()
    )

    created_count = 0
    skipped_count = 0
    for schedule in (due_schedules.data or []):
        task = generate_task_from_schedule(schedule)
        if task:
            created_count += 1
        else:
            skipped_count += 1

    _record_cron_run("tasks.generate-recurring")
    return {
        "status": "ok",
        "tasks_created": created_count,
        "tasks_skipped": skipped_count,
    }


@router.post("/ai/failure-predictions")
async def run_failure_predictions(x_cron_secret: str = Header(None)):
    """Cron: Run AI failure predictions for all hotels. Runs nightly."""
    verify_cron(x_cron_secret)
    from services.ai import run_all_hotels_failure_predictions
    result = await run_all_hotels_failure_predictions()
    _record_cron_run("ai.failure-predictions")
    return {"data": result, "message": f"Failure predictions complete: {result}"}


def run_monthly_trueup(*, today: date | None = None, processor=None) -> dict:
    from routers.billing import ONLINE_BILLING_DISABLED, true_up_tenant
    from services.billing_trueup import default_processor
    if not settings.stripe_api_configured:
        # Online billing is disabled (ONLINE_BILLING_ENABLED is not true, or no Stripe key), whatever processor is
        # passed: read, prepare, finalize and submit nothing, and send no Stripe request. No period is consumed, so every
        # ended period is picked up once billing is enabled (the query below is self-healing) -- which is why enabling
        # needs a recorded back-billing decision first (apps/api/LAUNCH_CHECKLIST.md, Stripe Setup).
        return {"status": "skipped", "reason": ONLINE_BILLING_DISABLED,
                "invoiced": 0, "errors": 0, "skipped": 0, "reconciled": {}}
    current_day = today or date.today()
    worker = processor or default_processor()

    # Query by period_end, NOT by "this month's period_start": strictly less-than, because period_end is the last
    # (inclusive) day, so on that day the period is still open (H4 audit F3). Self-healing: a previously skipped period
    # is picked up once its period_end has passed. The database re-checks the period end itself (CURRENT_DATE), and
    # each hotel-month can produce at most one Stripe operation, ever (migration 250).
    ledgers = supabase.table("credit_ledger")        .select("tenant_id, period_start")        .eq("is_finalized", False)        .lt("period_end", current_day.isoformat())        .execute()

    invoiced = errors = skipped = 0
    for ledger in (ledgers.data or []):
        tenant_id = ledger.get("tenant_id")
        ledger_period_start = ledger.get("period_start")
        if not tenant_id or not ledger_period_start:
            continue
        try:
            result = true_up_tenant(tenant_id, date.fromisoformat(ledger_period_start), processor=worker)
        except Exception:  # noqa: BLE001 -- one hotel's failure must not stop the others; the outbox makes retry safe
            logger.error("legacy true-up failed for tenant=%s period=%s", tenant_id, ledger_period_start)
            result = {"status": "error"}
        status = result.get("status")
        if status == "invoiced":
            invoiced += 1
        elif status == "error":
            errors += 1
        else:
            skipped += 1

    # Advance operations left in flight by earlier runs: reconcile ambiguous submissions from Stripe's records and
    # refresh invoice status for recorded items (covers invoices whose webhook was missed or paginated).
    try:
        pending = worker.run_due()
    except Exception:  # noqa: BLE001
        logger.error("legacy true-up reconciliation pass failed")
        pending = {"error": 1}
    return {"invoiced": invoiced, "errors": errors, "skipped": skipped, "reconciled": pending}


@router.post("/billing/monthly-trueup")
async def monthly_trueup(x_cron_secret: str = Header(None)):
    verify_cron(x_cron_secret)
    from routers.billing import ONLINE_BILLING_DISABLED

    result = run_monthly_trueup()
    if result.get("reason") == ONLINE_BILLING_DISABLED:
        # Intentional skip, same visible-skip convention as the shift-summary cron: never recorded as a success.
        logger.warning("Monthly true-up skipped: online billing is disabled")
        _record_cron_run("billing.monthly-trueup",
                         error="skipped: online billing is disabled (intentional; ONLINE_BILLING_ENABLED is not true)")
        return result
    _record_cron_run("billing.monthly-trueup")
    return {"status": "ok", **result}


@router.post("/logbook/shift-summary")
async def generate_shift_summaries(x_cron_secret: str = Header(None)):
    """Cron: generate AI handoff summaries for shift occurrences that have finished.

    An occurrence (shift template + tenant-local start date) is eligible only if
    it actually ran that day (published assignment or logbook activity), ended in
    the TENANT's timezone at least 2h ago (DST-safe, overnight shifts end on the
    next local day) and no more than 24h ago. The 24h catch-up window exceeds the
    8h cron cadence + 2h grace, so no finished shift is skipped between runs.

    Generation goes through generate_or_get_shift_summary(), which takes a
    database claim (migration 236) before the model call: overlapping cron ticks,
    other replicas and manual requests cannot trigger a second call or charge.
    A run that finds the claim held by someone else reports it as skipped, not
    failed; real failures keep the honest failed/partial cron_health reporting."""
    verify_cron(x_cron_secret)
    from services.ai.providers import AIProviderConfigurationError, get_anthropic_client
    from services.ai.shift_summary import generate_or_get_shift_summary
    from services.ai.shift_summary_claims import ShiftSummaryClaimLost, ShiftSummaryClaimUnavailable
    from services.ai.shift_summary_due import load_due_occurrences

    # Fail fast and visibly when no AI provider is configured: every summary would
    # fail identically, and recording that as a success hid the outage.
    try:
        get_anthropic_client()
    except AIProviderConfigurationError:
        logger.error("Shift summary cron skipped: AI provider is not configured")
        _record_cron_run("logbook.shift-summary", error="skipped: AI provider is not configured")
        return {"status": "skipped", "reason": "ai_provider_not_configured",
                "summaries_generated": 0, "already_present": 0, "errors": 0}

    try:
        selection = load_due_occurrences(supabase)
    except Exception as exc:
        _record_cron_run("logbook.shift-summary", error=f"failed: shift lookup failed: {exc}")
        raise

    generated = 0
    already_present = selection.already_present
    skipped_in_progress = 0
    skipped_backoff = 0
    errors = len(selection.tenant_errors)
    last_error: str | None = selection.tenant_errors[-1] if selection.tenant_errors else None
    for occ in selection.due:
        try:
            result = await generate_or_get_shift_summary(occ.tenant_id, occ.shift_id, occ.shift_date)
            if result.get("was_generated"):
                generated += 1
            else:
                already_present += 1
        except ShiftSummaryClaimLost:
            skipped_in_progress += 1
        except ShiftSummaryClaimUnavailable as e:
            if e.reason == "in_progress":
                skipped_in_progress += 1  # another worker owns it; not a failure
            elif e.reason == "backoff":
                skipped_backoff += 1  # recent failure; retried on a later run, already counted then
            else:  # retry_exhausted: attempts are spent and nobody will generate it: surface it
                errors += 1
                last_error = f"retry exhausted for shift={occ.shift_id} date={occ.shift_date}: {e.last_error}"
        except Exception as e:
            logger.error("Shift summary failed for tenant=%s shift=%s: %s",
                         occ.tenant_id, occ.shift_id, e, exc_info=True)
            errors += 1
            last_error = str(getattr(e, "detail", None) or e)

    counts = {"summaries_generated": generated, "already_present": already_present, "errors": errors,
              "skipped_in_progress": skipped_in_progress, "skipped_backoff": skipped_backoff,
              "eligible": len(selection.due)}
    if errors:
        # Any failure (partial included) must not refresh last_success_at.
        status = "partial" if (generated or already_present) else "failed"
        _record_cron_run("logbook.shift-summary",
                         error=f"{status}: {errors} shift summary failure(s); last: {last_error}")
        return {"status": status, **counts}

    _record_cron_run("logbook.shift-summary")
    return {"status": "ok", **counts}


@router.post("/reports/daily-summary-email")
async def send_daily_summary_emails(x_cron_secret: str = Header(None)):
    """Cron: Generate and email daily operations summary to all GMs. Runs daily at 6am."""
    verify_cron(x_cron_secret)

    # Get all active hotels
    hotels = supabase.table("tenants")\
        .select("id, name, timezone")\
        .eq("is_active", True)\
        .execute()

    emails_sent = 0
    emails_not_configured = 0
    errors = 0

    for hotel in (hotels.data or []):
        hotel_id = hotel["id"]
        hotel_name = hotel["name"]

        try:
            # Get daily summary data
            today = date.today().isoformat()

            # Room status
            rooms = supabase.table("room_status")\
                .select("status")\
                .eq("tenant_id", hotel_id)\
                .execute()

            status_counts = {}
            for r in (rooms.data or []):
                s = r.get("status", "UNKNOWN")
                status_counts[s] = status_counts.get(s, 0) + 1

            # Tasks completed today
            tasks = supabase.table("tasks")\
                .select("id", count="exact")\
                .eq("tenant_id", hotel_id)\
                .eq("status", "completed")\
                .gte("completed_at", f"{today}T00:00:00")\
                .execute()
            tasks_completed = tasks.count or 0

            # Open work orders
            wos = supabase.table("work_orders")\
                .select("id", count="exact")\
                .eq("tenant_id", hotel_id)\
                .in_("status", ["open", "in_progress"])\
                .execute()
            open_wos = wos.count or 0

            # Get GM email
            gm_roles = supabase.table("user_roles")\
                .select("user_id")\
                .eq("tenant_id", hotel_id)\
                .eq("role", "gm")\
                .eq("is_active", True)\
                .limit(1)\
                .execute()

            if not gm_roles.data:
                continue

            gm_id = gm_roles.data[0]["user_id"]
            gm_profile = supabase.table("user_profiles")\
                .select("full_name")\
                .eq("id", gm_id)\
                .maybe_single()\
                .execute()
            # maybe_single().execute() may return None (not APIResponse) when no row exists
            gm_profile_data = (gm_profile.data if gm_profile else None) or {}
            gm_name = gm_profile_data.get("full_name", "General Manager")

            dirty_count = status_counts.get("DIRTY", 0)
            clean_count = status_counts.get("CLEAN", 0)
            inspected_count = status_counts.get("INSPECTED", 0)
            total_rooms = sum(status_counts.values())

            email_body = f"""Good morning, {gm_name}!

Here's your daily operations summary for {hotel_name} — {today}:

ROOM STATUS ({total_rooms} total):
• Dirty: {dirty_count}
• In Progress: {status_counts.get('IN_PROGRESS', 0)}
• Clean: {clean_count}
• Inspected: {inspected_count}
• OOO: {status_counts.get('OOO', 0)}

OPERATIONS:
• Tasks completed today: {tasks_completed}
• Open work orders: {open_wos}

Have a great day!
— PatelRep AI
"""

            # Deliver through the configured provider. A logged body is NOT a delivery:
            # without credentials nothing is sent and the run says so.
            if not email_delivery.is_configured():
                emails_not_configured += 1
                logger.warning("Daily summary NOT delivered for hotel=%s: email delivery is not configured", hotel_id)
                continue
            gm_email = resolve_report_emails(supabase, [gm_id]).get(gm_id)
            if not gm_email:
                errors += 1
                logger.warning("Daily summary NOT delivered for hotel=%s: GM has no email address", hotel_id)
                continue
            email_delivery.send_email(
                to=[gm_email], subject=f"[{hotel_name}] — Daily operations summary",
                html="<pre style='font-family:Arial,sans-serif'>" + escape(email_body) + "</pre>", text=email_body,
                idempotency_key=f"daily-summary:{hotel_id}:{today}",
            )
            emails_sent += 1

        except Exception as e:
            logger.error("Daily summary email failed for hotel=%s: %s", hotel_id, e, exc_info=True)
            errors += 1

    _record_cron_run("reports.daily-summary-email")
    return {
        "status": "ok",
        "emails_sent": emails_sent,
        "emails_queued": emails_sent,  # legacy key; now means accepted by the email provider
        "emails_not_configured": emails_not_configured,
        "errors": errors,
    }


@router.post("/reports/run-schedules")
async def run_report_schedules(x_cron_secret: str = Header(None)):
    """Cron (every 15 min): claim due report schedules and deliver them (idempotent, multi-replica safe)."""
    verify_cron(x_cron_secret)
    from services.reporting.delivery import run_due

    summary = await run_due(supabase)
    _record_cron_run("reports.run-schedules")
    return {"status": "ok", **summary}


@router.post("/schedule/notifications")
async def process_schedule_notifications(x_cron_secret: str = Header(None)):
    """Cron (every 5 min): deliver due schedule notification intents (idempotent, multi-replica safe, bounded retries)."""
    verify_cron(x_cron_secret)
    from services.coverage_fill import reconcile_open_shift_announcements
    from services.schedule_outbox import process_batch

    # Re-announce open shifts whose post-time announcement was lost, so the same run delivers them.
    reconciled = reconcile_open_shift_announcements()
    summary = await process_batch(limit=100)
    _record_cron_run("schedule.notifications")
    return {"status": "ok", **summary, "open_shift_reconcile": reconciled}


@router.post("/opera/sync-reservations")
async def sync_opera_reservations(x_cron_secret: str = Header(None)):
    """Cron job: sync today's reservations from all connected Opera tenants."""
    verify_cron(x_cron_secret)
    from services.opera import sync_reservations

    # Get all connected Opera tenants
    connected = supabase.table("opera_credentials")\
        .select("tenant_id")\
        .eq("is_connected", True)\
        .execute()

    results = []
    for row in (connected.data or []):
        hotel_id = row["tenant_id"]
        try:
            result = sync_reservations(hotel_id)
            results.append({"hotel_id": hotel_id, **result})
        except Exception as e:
            results.append({"hotel_id": hotel_id, "error": str(e)})

    _record_cron_run("opera.sync-reservations")
    return {"status": "ok", "results": results, "hotels_synced": len(results)}


@router.post("/opera/sftp-sync-reports")
async def sync_opera_report_files(x_cron_secret: str = Header(None)):
    """Cron job: poll SFTP and ingest new scheduled-report files for all sftp_report tenants."""
    verify_cron(x_cron_secret)
    from services.opera import sync_report_files

    connected = supabase.table("opera_credentials")\
        .select("tenant_id")\
        .eq("is_connected", True)\
        .eq("connection_mode", "sftp_report")\
        .execute()

    results = []
    for row in (connected.data or []):
        hotel_id = row["tenant_id"]
        try:
            result = sync_report_files(hotel_id)
            results.append({"hotel_id": hotel_id, **result})
        except Exception as e:
            results.append({"hotel_id": hotel_id, "error": str(e)})

    _record_cron_run("opera.sftp-sync-reports")
    return {"status": "ok", "results": results, "hotels_synced": len(results)}


def _notify_role(hotel_id: str, target_role: str, notif_type: str, title: str, body: str, data: dict) -> None:
    """Insert an in-app notification for every active user of target_role in the hotel."""
    users = supabase.table("user_roles")\
        .select("user_id")\
        .eq("tenant_id", hotel_id)\
        .eq("role", target_role)\
        .eq("is_active", True)\
        .execute()
    for row in (users.data or []):
        notification = supabase.table("notifications").insert({
            "tenant_id": hotel_id,
            "user_id": row["user_id"],
            "type": notif_type,
            "title": title,
            "body": body,
            "data": data,
        }).execute()
        notification_row = (notification.data or [None])[0]
        if notification_row:
            supabase.table("notification_deliveries").insert({
                "tenant_id": hotel_id,
                "notification_id": notification_row["id"],
                "user_id": row["user_id"],
                "channel": "in_app",
                "status": "delivered",
            }).execute()


def _auto_escalate_work_order(work_order_id: str, hotel_id: str) -> None:
    """Escalate through the same atomic status/audit mutation used by staff."""
    supabase.rpc("transition_work_order_with_audit", {
        "p_work_order_id": work_order_id,
        "p_tenant_id": hotel_id,
        "p_new_status": "escalated",
        "p_actor_id": None,
        "p_actor_role": "automation",
        "p_reason_code": "sla_breach",
        "p_reason_note": "Automatically escalated after 150 minutes overdue.",
        "p_source": "automation",
        "p_is_override": False,
    }).execute()
    supabase.table("work_orders") \
        .update({"escalation_level": 3}) \
        .eq("id", work_order_id) \
        .eq("tenant_id", hotel_id) \
        .execute()


@router.post("/escalations/check")
async def check_escalations(x_cron_secret: str = Header(None)):
    """
    Cron: 3-tier escalation ladder for overdue assigned work orders and urgent tasks.
    Tier 1 (30 min overdue)  → notify supervisor, set escalation_level=1
    Tier 2 (90 min overdue)  → notify GM/engineer, set escalation_level=2
    Tier 3 (150 min overdue) → auto-set status=escalated, notify GM, set escalation_level=3
    Level tracking prevents duplicate notifications across cron runs.
    """
    verify_cron(x_cron_secret)

    now = datetime.now(timezone.utc)
    tier1_cut = (now - timedelta(minutes=30)).isoformat()
    tier2_cut = (now - timedelta(minutes=90)).isoformat()
    tier3_cut = (now - timedelta(minutes=150)).isoformat()

    escalated = 0
    notified = 0

    # --- Work Orders ---
    overdue_wos = supabase.table("work_orders")\
        .select("id, tenant_id, title, due_at, escalation_level")\
        .in_("status", ["open", "in_progress"])\
        .not_.is_("assigned_to", "null")\
        .lt("due_at", now.isoformat())\
        .lt("escalation_level", 3)\
        .execute()

    for wo in (overdue_wos.data or []):
        wo_id = wo["id"]
        hotel_id = wo["tenant_id"]
        level = wo.get("escalation_level", 0)
        due = wo["due_at"]

        if due < tier3_cut and level < 3:
            _auto_escalate_work_order(wo_id, hotel_id)
            _notify_role(hotel_id, "gm", "escalation_auto",
                         f"Auto-escalated: {wo['title']}",
                         "Work order was not resolved and has been automatically escalated.",
                         {"work_order_id": wo_id})
            escalated += 1
        elif due < tier2_cut and level < 2:
            supabase.table("work_orders")\
                .update({"escalation_level": 2})\
                .eq("id", wo_id).execute()
            _notify_role(hotel_id, "engineer", "escalation_tier2",
                         f"Urgent: {wo['title']} still unresolved",
                         "Work order is 90+ minutes overdue. Immediate attention required.",
                         {"work_order_id": wo_id})
            _notify_role(hotel_id, "gm", "escalation_tier2",
                         f"Urgent: {wo['title']} still unresolved",
                         "Work order is 90+ minutes overdue.",
                         {"work_order_id": wo_id})
            notified += 1
        elif due < tier1_cut and level < 1:
            supabase.table("work_orders")\
                .update({"escalation_level": 1})\
                .eq("id", wo_id).execute()
            _notify_role(hotel_id, "engineer", "escalation_tier1",
                         f"Overdue: {wo['title']}",
                         "Work order is past SLA and has not been resolved.",
                         {"work_order_id": wo_id})
            notified += 1

    # --- Urgent Tasks ---
    overdue_tasks = supabase.table("tasks")\
        .select("id, tenant_id, title, due_at, task_type, escalation_level")\
        .in_("status", ["open", "in_progress"])\
        .not_.is_("assigned_to", "null")\
        .eq("priority", "urgent")\
        .lt("due_at", now.isoformat())\
        .lt("escalation_level", 3)\
        .execute()

    for task in (overdue_tasks.data or []):
        task_id = task["id"]
        hotel_id = task["tenant_id"]
        level = task.get("escalation_level", 0)
        due = task["due_at"]
        supervisor_role = "housekeeping_supervisor" if task.get("task_type") == "housekeeping" else "engineer"

        if due < tier3_cut and level < 3:
            supabase.table("tasks")\
                .update({"status": "escalated", "escalation_level": 3})\
                .eq("id", task_id).execute()
            _notify_role(hotel_id, "gm", "escalation_auto",
                         f"Auto-escalated: {task['title']}",
                         "Urgent task was not resolved and has been automatically escalated.",
                         {"task_id": task_id})
            escalated += 1
        elif due < tier2_cut and level < 2:
            supabase.table("tasks")\
                .update({"escalation_level": 2})\
                .eq("id", task_id).execute()
            _notify_role(hotel_id, "gm", "escalation_tier2",
                         f"Urgent: {task['title']} still open",
                         "Urgent task is 90+ minutes overdue.",
                         {"task_id": task_id})
            notified += 1
        elif due < tier1_cut and level < 1:
            supabase.table("tasks")\
                .update({"escalation_level": 1})\
                .eq("id", task_id).execute()
            _notify_role(hotel_id, supervisor_role, "escalation_tier1",
                         f"Overdue: {task['title']}",
                         "Urgent task is past SLA and has not been resolved.",
                         {"task_id": task_id})
            notified += 1

    # --- DND welfare escalation: property policy plus one immutable event per DND window ---
    dnd_rooms = supabase.table("room_status")\
        .select("room_id, tenant_id, updated_at, dnd_started_at, rooms(room_number)")\
        .eq("dnd_flag", True)\
        .execute()

    dnd_notified = 0
    for room in (dnd_rooms.data or []):
        hotel_id = room["tenant_id"]
        room_id = room["room_id"]
        room_number = (room.get("rooms") or {}).get("room_number", "unknown")
        # dnd_started_at (migration 123) anchors the true transition; fall
        # back to updated_at for any row set true before that column existed.
        dnd_started_at = room.get("dnd_started_at") or room.get("updated_at")
        if not dnd_started_at:
            continue
        policy = supabase.table("dnd_welfare_policies")\
            .select("threshold_hours, escalation_roles, escalation_instructions")\
            .eq("tenant_id", hotel_id)\
            .maybe_single()\
            .execute()
        policy_data = policy.data or {}
        threshold_hours = policy_data.get("threshold_hours", 8)
        try:
            dnd_started = datetime.fromisoformat(dnd_started_at.replace("Z", "+00:00"))
        except ValueError:
            logger.warning("Invalid DND start timestamp for room %s: %s", room_id, dnd_started_at)
            continue
        if (now - dnd_started).total_seconds() < threshold_hours * 3600:
            continue

        # Skip if a welfare check task already exists for this room today
        today_str = now.date().isoformat()
        existing_task = supabase.table("tasks")\
            .select("id", count="exact")\
            .eq("tenant_id", hotel_id)\
            .eq("room_id", room_id)\
            .eq("task_type", "housekeeping")\
            .ilike("title", "Welfare check%")\
            .gte("created_at", f"{today_str}T00:00:00+00:00")\
            .execute()
        if existing_task.count and existing_task.count > 0:
            continue

        existing_event = supabase.table("dnd_welfare_events")\
            .select("id")\
            .eq("tenant_id", hotel_id)\
            .eq("room_id", room_id)\
            .eq("dnd_started_at", dnd_started_at)\
            .maybe_single()\
            .execute()
        if existing_event.data:
            continue
        escalation_roles = policy_data.get("escalation_roles") or ["housekeeping_supervisor", "front_desk"]
        supabase.table("dnd_welfare_events").insert({
            "tenant_id": hotel_id,
            "room_id": room_id,
            "dnd_started_at": dnd_started_at,
            "threshold_hours": threshold_hours,
            "escalated_to": escalation_roles,
        }).execute()

        _notify_role(hotel_id, "housekeeping_supervisor", "dnd_welfare_check_auto",
                     f"Welfare check needed — Room {room_number}",
                     f"Room {room_number} has had DND active for {threshold_hours}+ hours.",
                     {"room_id": room_id, "room_number": room_number})
        _notify_role(hotel_id, "front_desk", "dnd_welfare_check_auto",
                     f"Welfare check needed — Room {room_number}",
                     f"Room {room_number} has had DND active for {threshold_hours}+ hours.",
                     {"room_id": room_id, "room_number": room_number})
        dnd_notified += 1

    logger.info("Escalation check complete: escalated=%d notified=%d dnd_welfare=%d", escalated, notified, dnd_notified)
    _record_cron_run("escalations.check")
    return {"status": "ok", "escalated": escalated, "notified": notified, "dnd_welfare_notified": dnd_notified}


@router.post("/predictions/escalations/check")
async def check_prediction_escalations(x_cron_secret: str = Header(None)):
    """
    Cron: single-tier GM escalation for HIGH-risk predictions left un-actioned
    past 60 minutes. escalation_level watermark prevents duplicate notifications
    across cron runs (mirrors check_escalations' escalation_level pattern,
    collapsed to one tier per AI-17's deferral to v2).
    """
    verify_cron(x_cron_secret)

    now = datetime.now(timezone.utc)
    cutoff = (now - timedelta(minutes=60)).isoformat()
    escalated = 0

    # --- Room-readiness ---
    overdue_rooms = supabase.table("room_readiness_predictions")\
        .select("room_id, tenant_id, high_risk_since, rooms(room_number)")\
        .eq("risk_level", "HIGH")\
        .eq("is_acknowledged", False)\
        .lt("escalation_level", 1)\
        .lt("high_risk_since", cutoff)\
        .execute()

    for row in (overdue_rooms.data or []):
        if not row.get("high_risk_since"):
            continue
        room_id = row["room_id"]
        hotel_id = row["tenant_id"]
        room_number = (row.get("rooms") or {}).get("room_number", "unknown")
        supabase.table("room_readiness_predictions")\
            .update({"escalation_level": 1})\
            .eq("room_id", room_id).eq("tenant_id", hotel_id).execute()
        _notify_role(hotel_id, "gm", "escalation_auto",
                     f"Room {room_number} needs attention",
                     "HIGH-risk room readiness prediction has gone unactioned for over an hour.",
                     {"room_id": room_id})
        escalated += 1

    # --- Asset-failure: risk_score >= 70, NOT risk_level = 'HIGH' — that column
    # does not exist on failure_predictions (see 29-RESEARCH.md Pitfall 1) ---
    overdue_assets = supabase.table("failure_predictions")\
        .select("id, asset_id, tenant_id, high_risk_since, assets(name)")\
        .gte("risk_score", 70)\
        .eq("is_acknowledged", False)\
        .lt("escalation_level", 1)\
        .lt("high_risk_since", cutoff)\
        .execute()

    for row in (overdue_assets.data or []):
        if not row.get("high_risk_since"):
            continue
        pred_id = row["id"]
        hotel_id = row["tenant_id"]
        asset_name = (row.get("assets") or {}).get("name", "Asset")
        supabase.table("failure_predictions")\
            .update({"escalation_level": 1})\
            .eq("id", pred_id).eq("tenant_id", hotel_id).execute()
        _notify_role(hotel_id, "gm", "escalation_auto_asset",
                     f"{asset_name} needs attention",
                     "HIGH-risk asset-failure prediction has gone unactioned for over an hour.",
                     {"asset_id": row["asset_id"]})
        escalated += 1

    _record_cron_run("predictions.escalation-check")
    return {"status": "ok", "escalated": escalated}


@router.post("/lost-found/retention-check")
async def check_lost_found_retention(x_cron_secret: str = Header(None)):
    """D-11/D-56: flag expired unclaimed items for manager review. Never auto-donates or discards.
    A matched, actively-returning, or voided item must never be wrongly flagged for disposition
    review even if its retention date has technically passed — Phase 4 excludes those explicitly."""
    verify_cron(x_cron_secret)
    now = datetime.now(timezone.utc).isoformat()
    flagged = 0
    try:
        due = supabase.table("lost_found_items").select("id, tenant_id").eq(
            "status", "unclaimed"
        ).lt("retention_due_at", now).is_("disposition_flagged_at", "null").is_(
            "voided_at", "null"
        ).execute().data or []
        if due:
            matched_item_ids = {
                row.get("matched_item_id")
                for row in supabase.table("lost_found_claims").select("matched_item_id").eq(
                    "status", "matched"
                ).execute().data or []
            }
            active_return_item_ids = {
                row.get("item_id")
                for row in supabase.table("lost_found_returns").select("item_id").not_.in_(
                    "status", ["completed", "cancelled"]
                ).execute().data or []
            }
            due = [
                item for item in due
                if item["id"] not in matched_item_ids and item["id"] not in active_return_item_ids
            ]
        for item in due:
            supabase.table("lost_found_items").update(
                {"disposition_flagged_at": now}
            ).eq("id", item["id"]).eq("tenant_id", item["tenant_id"]).execute()
            flagged += 1
    except Exception as exc:  # noqa: BLE001
        logger.error("lost-found retention check failed: %s", exc)
        _record_cron_run("lost-found.retention-check", error=str(exc))
        raise HTTPException(status_code=500, detail="Retention check failed") from exc
    _record_cron_run("lost-found.retention-check")
    return {"status": "ok", "flagged": flagged}


@router.post("/logbook/cleanup-expired")
async def cleanup_expired_logbook_entries(x_cron_secret: str = Header(None)):
    """Archive expired temporary notes, retaining a tenant-safe audit trail."""
    verify_cron(x_cron_secret)
    now = datetime.now(timezone.utc).isoformat()
    result = supabase.table("logbook_entries")\
        .update({"archived_at": now, "archive_reason": "expired", "archived_by": None})\
        .not_.is_("expires_at", "null")\
        .lt("expires_at", now)\
        .is_("archived_at", "null")\
        .execute()
    archived = len(result.data) if result.data else 0
    logger.info(f"Archived {archived} expired logbook entries")
    return {"status": "ok", "archived": archived}
