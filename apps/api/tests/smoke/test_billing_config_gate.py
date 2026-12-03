"""
ONLINE_BILLING_ENABLED configuration gate (Phase E, NF-1 permanent remediation).

Online billing is OFF by default and stays off whatever Stripe values are present: the temporary production containment
values, a stray key, or a complete synthetic configuration. Only an explicit ONLINE_BILLING_ENABLED=true turns it on,
and then startup fails closed unless BOTH Stripe values are set. Errors name the missing variables and never echo a
value. Presence is all the gate checks: no credential prefix is treated as proof of validity (the staging test-mode-key
restriction is a separate refusal and is preserved).

Every value here is synthetic. Settings are built with ``_env_file=None`` so no local .env file is read.
"""

from urllib.parse import urlparse

import pytest
from pydantic import ValidationError

from core.config import Settings, settings

SYNTH_KEY = "sk_test_synthetic_matrix_value_0001"
SYNTH_WHSEC = "whsec_synthetic_matrix_value_0001"
CONTAINMENT = "synthetic-containment-placeholder-not-a-credential"
NON_PREFIXED = "synthetic-opaque-value-without-any-known-prefix"

STRIPE_ENV = ("ONLINE_BILLING_ENABLED", "STRIPE_SECRET_KEY", "STRIPE_WEBHOOK_SECRET")


@pytest.fixture
def clean_env(monkeypatch):
    """Only what each case passes: the smoke conftest's synthetic Stripe values are removed from the environment."""
    for name in STRIPE_ENV:
        monkeypatch.delenv(name, raising=False)
    return monkeypatch


def _build(**overrides) -> Settings:
    return Settings(_env_file=None, **overrides)


# ---------------------------------------------------------------------------
# default
# ---------------------------------------------------------------------------

def test_online_billing_defaults_to_disabled():
    assert Settings.model_fields["online_billing_enabled"].default is False


def test_the_process_configuration_under_test_is_default_off_even_with_synthetic_stripe_values():
    # CI and the smoke conftest set both synthetic Stripe values but never ONLINE_BILLING_ENABLED: the default-off
    # behavior is what every test that does not opt in by name exercises.
    assert settings.stripe_secret_key.strip() and settings.stripe_webhook_secret.strip()
    assert settings.online_billing_enabled is False
    assert settings.stripe_api_configured is False
    assert settings.stripe_webhook_configured is False


# ---------------------------------------------------------------------------
# disabled: every credential combination, flag unset or explicitly false
# ---------------------------------------------------------------------------

CREDENTIAL_STATES = [
    pytest.param({}, id="both-absent"),
    pytest.param({"stripe_secret_key": "   ", "stripe_webhook_secret": "\t \n"}, id="whitespace-only"),
    pytest.param({"stripe_secret_key": CONTAINMENT, "stripe_webhook_secret": CONTAINMENT}, id="containment-values"),
    pytest.param({"stripe_secret_key": SYNTH_KEY}, id="api-only"),
    pytest.param({"stripe_webhook_secret": SYNTH_WHSEC}, id="webhook-only"),
    pytest.param({"stripe_secret_key": SYNTH_KEY, "stripe_webhook_secret": SYNTH_WHSEC}, id="both-present"),
]


@pytest.mark.parametrize("credentials", CREDENTIAL_STATES)
@pytest.mark.parametrize("flag", [pytest.param({}, id="flag-unset"),
                                  pytest.param({"online_billing_enabled": False}, id="flag-false")])
def test_billing_stays_disabled_without_explicit_enablement(clean_env, credentials, flag):
    s = _build(**credentials, **flag)
    assert s.online_billing_enabled is False
    assert s.stripe_api_configured is False
    assert s.stripe_webhook_configured is False


@pytest.mark.parametrize("raw", ["false", "0", "no", "off", "FALSE"])
def test_falsey_environment_values_keep_billing_disabled(clean_env, raw):
    clean_env.setenv("ONLINE_BILLING_ENABLED", raw)
    clean_env.setenv("STRIPE_SECRET_KEY", SYNTH_KEY)
    clean_env.setenv("STRIPE_WEBHOOK_SECRET", SYNTH_WHSEC)
    s = _build()
    assert (s.online_billing_enabled, s.stripe_api_configured, s.stripe_webhook_configured) == (False, False, False)


# ---------------------------------------------------------------------------
# enabled
# ---------------------------------------------------------------------------

@pytest.mark.parametrize("raw", ["true", "1", "TRUE", "yes", "on"])
def test_explicit_enablement_with_complete_synthetic_configuration(clean_env, raw):
    clean_env.setenv("ONLINE_BILLING_ENABLED", raw)
    clean_env.setenv("STRIPE_SECRET_KEY", SYNTH_KEY)
    clean_env.setenv("STRIPE_WEBHOOK_SECRET", SYNTH_WHSEC)
    s = _build()
    assert s.online_billing_enabled is True
    assert s.stripe_api_configured is True
    assert s.stripe_webhook_configured is True


def test_enablement_checks_presence_only_and_infers_nothing_from_a_prefix(clean_env):
    # The gate never treats a prefix as proof a credential is valid or authorized: an opaque value is "present", and
    # Stripe itself decides whether it is accepted (an authentication failure is handled as a failure downstream).
    s = _build(online_billing_enabled=True, stripe_secret_key=NON_PREFIXED, stripe_webhook_secret=NON_PREFIXED)
    assert s.stripe_api_configured is True and s.stripe_webhook_configured is True


@pytest.mark.parametrize("credentials,missing,present", [
    pytest.param({}, ["STRIPE_SECRET_KEY", "STRIPE_WEBHOOK_SECRET"], [], id="both-absent"),
    pytest.param({"stripe_secret_key": " ", "stripe_webhook_secret": "  "},
                 ["STRIPE_SECRET_KEY", "STRIPE_WEBHOOK_SECRET"], [], id="whitespace-only"),
    pytest.param({"stripe_webhook_secret": SYNTH_WHSEC}, ["STRIPE_SECRET_KEY"], ["STRIPE_WEBHOOK_SECRET"],
                 id="api-missing"),
    pytest.param({"stripe_secret_key": SYNTH_KEY}, ["STRIPE_WEBHOOK_SECRET"], ["STRIPE_SECRET_KEY"],
                 id="webhook-missing"),
    pytest.param({"stripe_secret_key": SYNTH_KEY, "stripe_webhook_secret": "   "}, ["STRIPE_WEBHOOK_SECRET"],
                 ["STRIPE_SECRET_KEY"], id="webhook-whitespace"),
])
def test_enablement_with_missing_configuration_fails_closed_at_startup(clean_env, credentials, missing, present):
    with pytest.raises(ValidationError) as exc:
        _build(online_billing_enabled=True, **credentials)

    message = str(exc.value)
    assert "ONLINE_BILLING_ENABLED=true requires" in message
    for name in missing:
        assert name in message
    for name in present:
        assert name not in message
    # Never a credential value, and never the rest of the settings it was given.
    for value in (SYNTH_KEY, SYNTH_WHSEC, settings.supabase_service_role_key, settings.cron_secret):
        assert value not in message


# ---------------------------------------------------------------------------
# invalid configuration, preserved restrictions, no disclosure
# ---------------------------------------------------------------------------

@pytest.mark.parametrize("raw", ["maybe", "enabled-ish", "tru"])
def test_an_unparseable_flag_is_refused_without_echoing_values(clean_env, raw):
    clean_env.setenv("ONLINE_BILLING_ENABLED", raw)
    clean_env.setenv("STRIPE_SECRET_KEY", SYNTH_KEY)
    with pytest.raises(ValidationError) as exc:
        _build()
    message = str(exc.value)
    assert "online_billing_enabled" in message
    assert SYNTH_KEY not in message and raw not in message.replace("online_billing_enabled", "")


def _staging(**overrides) -> Settings:
    host = urlparse(settings.supabase_project_url).hostname
    return _build(app_env="staging", staging_expected_supabase_host=host, **overrides)


@pytest.mark.parametrize("flag", [False, True])
def test_staging_test_mode_key_restriction_is_preserved_whether_or_not_billing_is_enabled(clean_env, flag):
    live_format = "sk_live_synthetic_not_a_real_key_0001"
    with pytest.raises(ValidationError) as exc:
        _staging(online_billing_enabled=flag, stripe_secret_key=live_format, stripe_webhook_secret=SYNTH_WHSEC)
    message = str(exc.value)
    assert "APP_ENV=staging requires a Stripe test-mode secret key" in message
    assert live_format not in message


def test_staging_accepts_enabled_synthetic_test_mode_configuration(clean_env):
    s = _staging(online_billing_enabled=True, stripe_secret_key=SYNTH_KEY, stripe_webhook_secret=SYNTH_WHSEC)
    assert s.stripe_api_configured and s.stripe_webhook_configured


def test_staging_stays_disabled_by_default(clean_env):
    s = _staging(stripe_secret_key=SYNTH_KEY, stripe_webhook_secret=SYNTH_WHSEC)
    assert s.stripe_api_configured is False and s.stripe_webhook_configured is False


def test_existing_environment_isolation_errors_do_not_echo_settings_values(clean_env):
    # Pre-existing validator (staging without its expected host): pydantic used to print every input, credentials
    # included, into the startup error. hide_input_in_errors keeps configuration errors value-free.
    with pytest.raises(ValidationError) as exc:
        _build(app_env="staging", stripe_secret_key=SYNTH_KEY, stripe_webhook_secret=SYNTH_WHSEC)
    message = str(exc.value)
    assert "STAGING_EXPECTED_SUPABASE_HOST is required" in message
    for value in (SYNTH_KEY, SYNTH_WHSEC, settings.supabase_service_role_key, settings.supabase_jwt_secret):
        assert value not in message


@pytest.mark.parametrize("app_env", ["development", "test", "staging"])
def test_enablement_does_not_bypass_the_opera_key_requirement(clean_env, app_env):
    # Billing enablement is evaluated next to, never instead of, the existing environment checks (#262).
    staging_host = urlparse(settings.supabase_project_url).hostname
    extra = {"staging_expected_supabase_host": staging_host} if app_env == "staging" else {}
    with pytest.raises(ValidationError) as exc:
        _build(app_env=app_env, online_billing_enabled=True, stripe_secret_key=SYNTH_KEY,
               stripe_webhook_secret=SYNTH_WHSEC, supabase_jwt_secret="", opera_credential_encryption_key="", **extra)
    assert "requires an OPERA credential encryption key" in str(exc.value)


def test_enablement_does_not_relax_the_staging_supabase_binding(clean_env):
    with pytest.raises(ValidationError) as exc:
        _build(app_env="staging", staging_expected_supabase_host="elsewhere.invalid", online_billing_enabled=True,
               stripe_secret_key=SYNTH_KEY, stripe_webhook_secret=SYNTH_WHSEC)
    assert "APP_ENV=staging requires SUPABASE_URL" in str(exc.value)


@pytest.mark.parametrize("raw", ["", "  "])
def test_a_blank_flag_means_disabled_and_never_blocks_startup(clean_env, raw):
    # Blanking the variable (for example while retiring Stripe values) must not take the API down.
    clean_env.setenv("ONLINE_BILLING_ENABLED", raw)
    clean_env.setenv("STRIPE_SECRET_KEY", SYNTH_KEY)
    clean_env.setenv("STRIPE_WEBHOOK_SECRET", SYNTH_WHSEC)
    s = _build()
    assert (s.online_billing_enabled, s.stripe_api_configured, s.stripe_webhook_configured) == (False, False, False)
