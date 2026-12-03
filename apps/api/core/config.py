from functools import lru_cache
import json
from pathlib import Path
import re
from typing import Literal
from urllib.parse import urlparse

from pydantic import field_validator, model_validator
from pydantic_settings import BaseSettings, SettingsConfigDict


RELEASE_SHA_PATTERN = re.compile(r"^[a-f0-9]{7,64}$", re.IGNORECASE)
RELEASE_VERSION_PATTERN = re.compile(r"^[a-z0-9][a-z0-9.+_-]{0,31}$", re.IGNORECASE)


def read_packaged_release_identity(path: Path) -> dict[str, str]:
    """Read only validated, public release metadata shipped with a build."""
    try:
        raw_identity = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return {}

    if not isinstance(raw_identity, dict):
        return {}

    identity: dict[str, str] = {}
    release_sha = raw_identity.get("release_sha")
    if isinstance(release_sha, str) and RELEASE_SHA_PATTERN.fullmatch(release_sha):
        identity["release_sha"] = release_sha.lower()

    release_version = raw_identity.get("release_version")
    if isinstance(release_version, str) and RELEASE_VERSION_PATTERN.fullmatch(release_version):
        identity["release_version"] = release_version

    return identity


class Settings(BaseSettings):
    model_config = SettingsConfigDict(
        env_file=str(Path(__file__).parent.parent / ".env"),
        # A configuration error must never echo the settings it was given (credentials included) into logs.
        hide_input_in_errors=True,
    )

    # Supabase
    supabase_url: str
    supabase_service_role_key: str
    # Legacy shared secret. Never used to verify tokens in production (ES256 via JWKS only);
    # elsewhere it enables the HS256 fixture path and the non-production OPERA key fallback.
    supabase_jwt_secret: str = ""
    # Expected `iss` of Supabase access tokens. Empty = "<SUPABASE_URL project root>/auth/v1".
    supabase_jwt_issuer: str = ""

    # AI
    ai_provider: str = "hosted"
    openai_api_key: str = ""
    anthropic_api_key: str = ""
    ollama_base_url: str = "http://127.0.0.1:11434"
    ollama_model: str = "qwen3.8:latest"
    ollama_embedding_model: str = "nomic-embed-text"
    ollama_disable_thinking: bool = True

    # Stripe (online billing). OFF unless ONLINE_BILLING_ENABLED=true, whatever Stripe values are present: no Stripe
    # request, webhook, customer, checkout, portal or true-up happens while it is off. Turning it on is a separate
    # commercial-readiness decision and an authorized configuration change, and then requires both Stripe values.
    online_billing_enabled: bool = False
    stripe_secret_key: str = ""
    stripe_webhook_secret: str = ""

    # Opera Cloud
    opera_oauth_client_id: str = ""
    opera_oauth_client_secret: str = ""
    opera_oauth_redirect_uri: str = ""
    opera_oauth_base_url: str = "https://api.oracle.com"
    opera_app_key: str = ""  # x-app-key header (UUID from Developer Portal)
    opera_enterprise_id: str = ""  # enterpriseId header (OCIM client_credentials only)
    opera_credential_encryption_key: str = ""

    # Twilio (SMS)
    twilio_account_sid: str = ""
    twilio_auth_token: str = ""
    twilio_phone_number: str = ""
    twilio_status_callback_url: str = ""

    # Transactional email for scheduled reports (Resend). Both must be set for delivery;
    # otherwise scheduled sends are recorded as 'not_configured' (never simulated).
    resend_api_key: str = ""
    report_email_from: str = ""  # e.g. "PatelRep Reports <reports@your-verified-domain.com>"

    # Billing
    base_plan_price_cents: int = 9900  # $99.00/month base fee

    # Internal
    cron_secret: str
    # In-process cron scheduler. Starts only in production (see core.scheduler);
    # this is an emergency kill-switch to disable it there without a code change.
    cron_scheduler_enabled: bool = True
    app_env: Literal["development", "test", "staging", "production"] = "development"
    app_url: str = "http://localhost:3000"
    api_url: str = "http://localhost:8000"
    # Public build identity, injected by the release-candidate workflow.
    release_sha: str = "unknown"
    release_version: str = "unknown"
    # A staging process must be explicitly bound to its own Supabase host.
    # These hostnames are configuration, never credentials. Keeping them out of
    # source avoids coupling the release guard to a particular Supabase project.
    staging_expected_supabase_host: str = ""
    production_supabase_host: str = ""
    staging_external_integrations_enabled: bool = False
    api_rate_limit_enabled: bool = True
    api_rate_limit_default_per_minute: int = 180
    api_rate_limit_anonymous_per_minute: int = 60
    api_rate_limit_authenticated_ip_per_minute: int = 600
    api_rate_limit_ai_per_minute: int = 20
    api_rate_limit_auth_per_minute: int = 10
    api_rate_limit_webhook_per_minute: int = 120
    api_rate_limit_health_per_minute: int = 60
    supabase_http_timeout_seconds: float = 30.0
    supabase_storage_timeout_seconds: float = 30.0
    feedback_webhook_url: str = ""

    @property
    def supabase_project_url(self) -> str:
        """Supabase project root URL, even if env accidentally includes /rest/v1."""
        url = self.supabase_url.rstrip("/")
        if url.endswith("/rest/v1"):
            return url[: -len("/rest/v1")]
        return url

    @property
    def supabase_jwt_issuer_expected(self) -> str:
        """The only `iss` accepted on Supabase access tokens."""
        configured = self.supabase_jwt_issuer.strip().rstrip("/")
        return configured or f"{self.supabase_project_url}/auth/v1"

    @property
    def app_env_explicit(self) -> bool:
        """True when APP_ENV came from the environment or an argument, not from the default."""
        return "app_env" in self.model_fields_set

    @property
    def targets_production_supabase(self) -> bool:
        """True when SUPABASE_URL is the configured production Supabase host."""
        production_host = self.production_supabase_host.strip().lower()
        configured_host = (urlparse(self.supabase_project_url).hostname or "").lower()
        return bool(production_host) and configured_host == production_host

    @property
    def stripe_api_configured(self) -> bool:
        """Stripe is called only when online billing is explicitly enabled AND a secret key is set; otherwise no Stripe
        request is sent. A present key alone never enables billing."""
        return self.online_billing_enabled and bool(self.stripe_secret_key.strip())

    @property
    def stripe_webhook_configured(self) -> bool:
        """Stripe webhooks are accepted only when online billing is explicitly enabled AND a signing secret is set;
        otherwise they are refused. A present signing secret alone never enables billing."""
        return self.online_billing_enabled and bool(self.stripe_webhook_secret.strip())

    @field_validator("online_billing_enabled", mode="before")
    @classmethod
    def _blank_online_billing_means_disabled(cls, value):
        """An empty ONLINE_BILLING_ENABLED is "off", not a startup failure; anything else uses standard boolean parsing."""
        if isinstance(value, str) and not value.strip():
            return False
        return value

    @model_validator(mode="after")
    def validate_online_billing(self) -> "Settings":
        """Fail closed at startup if online billing is explicitly enabled without both Stripe values. Names the missing
        variables only, never a value. Presence is all this proves: it is not evidence that a value is valid."""
        if not self.online_billing_enabled:
            return self
        missing = [
            name
            for name, value in (
                ("STRIPE_SECRET_KEY", self.stripe_secret_key),
                ("STRIPE_WEBHOOK_SECRET", self.stripe_webhook_secret),
            )
            if not value.strip()
        ]
        if missing:
            raise ValueError("ONLINE_BILLING_ENABLED=true requires " + " and ".join(missing))
        return self

    @model_validator(mode="after")
    def validate_environment_isolation(self) -> "Settings":
        """Fail closed if a staging API is not pointed at its staged database."""
        packaged_identity = read_packaged_release_identity(
            Path(__file__).parent / "release_identity.json"
        )
        self.release_sha = packaged_identity.get("release_sha", self.release_sha)
        self.release_version = packaged_identity.get("release_version", self.release_version)

        if (
            self.app_env in ("development", "test", "staging")
            and not self.opera_credential_encryption_key.strip()
            and not self.supabase_jwt_secret.strip()
        ):
            # services.opera.crypto would otherwise derive its non-production key from an empty value.
            raise ValueError(f"APP_ENV={self.app_env} requires an OPERA credential encryption key")

        if self.app_env != "staging":
            return self

        expected_host = self.staging_expected_supabase_host.strip().lower()
        if not expected_host:
            raise ValueError(
                "STAGING_EXPECTED_SUPABASE_HOST is required when APP_ENV=staging"
            )

        configured_host = (urlparse(self.supabase_project_url).hostname or "").lower()
        production_host = self.production_supabase_host.strip().lower()
        if configured_host != expected_host or (
            production_host and configured_host == production_host
        ):
            raise ValueError(
                "APP_ENV=staging requires SUPABASE_URL to use the configured staging "
                "Supabase host"
            )
        if self.stripe_secret_key and not self.stripe_secret_key.startswith("sk_test_"):
            raise ValueError("APP_ENV=staging requires a Stripe test-mode secret key")
        return self


@lru_cache()
def get_settings() -> Settings:
    return Settings()


settings = get_settings()
