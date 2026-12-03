"""Explicit online-billing enablement for tests of ENABLED-mode billing behavior.

Never autouse and never set in a conftest: the configuration default is OFF (ONLINE_BILLING_ENABLED unset), and the
default-off behavior is tested as such in tests/smoke/test_billing_not_configured.py. A test that exercises Stripe-backed
behavior must opt in by name (``@pytest.mark.usefixtures("online_billing_enabled")``), so a missing kill switch cannot be
masked by a blanket enablement. Credentials stay the synthetic test values set by the smoke conftest / CI.
"""

import pytest


@pytest.fixture
def online_billing_enabled(monkeypatch):
    import stripe

    from core.config import settings

    monkeypatch.setattr(settings, "online_billing_enabled", True)
    assert settings.stripe_api_configured and settings.stripe_webhook_configured, "synthetic Stripe values missing"
    assert settings.stripe_secret_key.startswith("sk_test_"), "enabled-mode tests use synthetic test-mode values only"
    # routers.billing installs the SDK's global key only when billing was enabled at import time.
    monkeypatch.setattr(stripe, "api_key", settings.stripe_secret_key)
    return settings
