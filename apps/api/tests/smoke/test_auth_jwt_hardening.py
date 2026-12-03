"""Phase E JWT hardening: HTTP-level production-mode auth, ambiguous JWKS kids, JWKS transport, ES256 role
allowlist, refresh recovery and production startup without the legacy shared secret.

Synthetic signing material only (fresh P-256 keys per test); the JWKS network fetch is replaced in every test,
so nothing here reaches Supabase.
"""
import asyncio
import json
import time
import uuid

import httpx
import jwt
import pytest
from cryptography.hazmat.primitives.asymmetric import ec
from fastapi.testclient import TestClient
from pydantic import ValidationError

import routers.auth as auth_router
from core.config import Settings, settings
from main import app
from middleware import auth
from tests.smoke.fake_supabase import FakeDB

OPERA_KEY = "k" * 43 + "="


@pytest.fixture(autouse=True)
def _fresh_jwks_cache():
    auth._reset_jwks_cache()
    yield
    auth._reset_jwks_cache()


def _claims(**overrides):
    now = int(time.time())
    claims = {"sub": "user-1", "hotel_id": "hotel-a", "user_role": "gm", "role": "authenticated",
              "aud": "authenticated", "iss": settings.supabase_jwt_issuer_expected, "iat": now, "exp": now + 300}
    claims.update(overrides)
    return {k: v for k, v in claims.items() if v is not None}


def _ec_jwk(kid="key-1"):
    private = ec.generate_private_key(ec.SECP256R1())
    jwk = json.loads(jwt.algorithms.ECAlgorithm.to_jwk(private.public_key()))
    jwk.update({"kid": kid, "alg": "ES256", "use": "sig"})
    return private, jwk


def _es256(private, kid="key-1", **claims):
    return jwt.encode(_claims(**claims), private, algorithm="ES256", headers={"kid": kid})


def _serve(monkeypatch, jwks, calls=None):
    async def fake_fetch_jwks():
        if calls is not None:
            calls.append(1)
        value = jwks() if callable(jwks) else jwks
        if isinstance(value, Exception):
            raise value
        return value

    monkeypatch.setattr(auth, "_fetch_jwks", fake_fetch_jwks)


def _advance_clock(monkeypatch, seconds):
    monkeypatch.setattr(auth, "_now", lambda: time.monotonic() + seconds)


async def _rejected(token):
    with pytest.raises(Exception) as exc:
        await auth._decode_token(token)
    return getattr(exc.value, "status_code", None) == 401


# --- HTTP level, production mode ------------------------------------------------------------------

@pytest.fixture
def production(monkeypatch):
    """The shared settings as a production process without SUPABASE_JWT_SECRET (scheduler kill-switch off)."""
    monkeypatch.setattr(settings, "app_env", "production")
    monkeypatch.setattr(settings, "supabase_jwt_secret", "")
    monkeypatch.setattr(settings, "opera_credential_encryption_key", OPERA_KEY)
    monkeypatch.setattr(settings, "cron_scheduler_enabled", False)
    db = FakeDB({
        "user_profiles": [{"id": "user-1", "tenant_id": "hotel-a", "full_name": "A GM"},
                          {"id": "user-1", "tenant_id": "hotel-b", "full_name": "Other hotel"}],
        "tenants": [{"id": "hotel-a", "name": "Hotel A"}, {"id": "hotel-b", "name": "Hotel B"}],
        "subscriptions": [],
    })
    monkeypatch.setattr(auth_router, "supabase", db)
    monkeypatch.setattr(auth_router, "is_feature_enabled", lambda *_args: False)
    private, jwk = _ec_jwk()
    _serve(monkeypatch, {"keys": [jwk]})
    with TestClient(app) as client:  # runs the real lifespan: production startup without the legacy secret
        yield client, private


def _headers(token):
    ip = ".".join(str(b) for b in uuid.uuid4().bytes[1:4])
    return {"Authorization": f"Bearer {token}", "X-Forwarded-For": f"10.{ip}"}


def test_production_http_accepts_a_valid_es256_token_and_scopes_to_its_hotel(production):
    client, private = production
    response = client.get("/v1/auth/me", headers=_headers(_es256(private)))
    assert response.status_code == 200, response.text
    body = response.json()
    assert body["user"]["role"] == "gm" and body["hotel"]["name"] == "Hotel A"
    assert body["user"]["full_name"] == "A GM"


def test_production_http_preserves_role_authorization(production):
    client, private = production
    response = client.get("/v1/billing/subscription", headers=_headers(_es256(private, user_role="housekeeper")))
    assert response.status_code == 403


def test_production_http_requires_a_hotel(production):
    client, private = production
    assert client.get("/v1/auth/me", headers=_headers(_es256(private, hotel_id=None))).status_code == 403


@pytest.mark.parametrize("case", ["hs256", "hs256_kid", "no_kid", "wrong_issuer", "anonymous", "role_missing",
                                  "role_app", "role_service", "role_anon", "unknown_kid", "expired", "no_token"])
def test_production_http_refuses_unacceptable_tokens(production, case):
    client, private = production
    tokens = {
        "hs256": lambda: jwt.encode(_claims(), "test-jwt-secret-minimum-32-characters-long!!", algorithm="HS256"),
        "hs256_kid": lambda: jwt.encode(_claims(), "x" * 64, algorithm="HS256", headers={"kid": "key-1"}),
        "no_kid": lambda: jwt.encode(_claims(), private, algorithm="ES256"),
        "wrong_issuer": lambda: _es256(private, iss="https://other-project.supabase.co/auth/v1"),
        "anonymous": lambda: _es256(private, is_anonymous=True),
        "role_missing": lambda: _es256(private, role=None),
        "role_app": lambda: _es256(private, role="gm", user_role=None),
        "role_service": lambda: _es256(private, role="service_role"),
        "role_anon": lambda: _es256(private, role="anon"),
        "unknown_kid": lambda: _es256(private, kid="other"),
        "expired": lambda: _es256(private, exp=int(time.time()) - 60),
    }
    headers = _headers(tokens[case]()) if case != "no_token" else {"X-Forwarded-For": "10.9.9.9"}
    response = client.get("/v1/auth/me", headers=headers)
    assert response.status_code == 401, (case, response.text)


def test_production_http_refuses_hs256_while_the_temporary_secret_is_still_set(production, monkeypatch):
    """Production keeps SUPABASE_JWT_SECRET only for rollback safety: it must never verify a token."""
    client, _ = production
    secret = "synthetic-fixture-standin-for-the-temporary-secret"
    monkeypatch.setattr(settings, "supabase_jwt_secret", secret)
    token = jwt.encode(_claims(), secret, algorithm="HS256")
    assert client.get("/v1/auth/me", headers=_headers(token)).status_code == 401


def test_production_settings_and_app_start_without_the_legacy_jwt_secret(monkeypatch):
    monkeypatch.delenv("SUPABASE_JWT_SECRET", raising=False)
    production_settings = Settings(
        _env_file=None, supabase_url="https://prod-project.supabase.co", supabase_service_role_key="k",
        cron_secret="c", app_env="production", opera_credential_encryption_key=OPERA_KEY,
    )
    assert production_settings.supabase_jwt_secret == ""
    monkeypatch.setattr(settings, "app_env", "production")
    monkeypatch.setattr(settings, "supabase_jwt_secret", "")
    monkeypatch.setattr(settings, "opera_credential_encryption_key", OPERA_KEY)
    from services.opera import crypto
    assert crypto.decrypt_secret(crypto.encrypt_secret("opera-value")) == "opera-value"  # OPERA key intact


# --- ambiguous key identifiers --------------------------------------------------------------------

def test_duplicate_kids_are_dropped_and_other_keys_stay_usable():
    _, first = _ec_jwk("dup")
    _, second = _ec_jwk("dup")
    _, other = _ec_jwk("other")
    oct_twin = {"kty": "oct", "kid": "mixed", "k": "c2VjcmV0"}
    _, mixed = _ec_jwk("mixed")
    assert set(auth._parse_jwks({"keys": [first, second, other, oct_twin, mixed]})) == {"other"}


@pytest.mark.asyncio
async def test_token_naming_an_ambiguous_kid_is_rejected_whichever_key_signed_it(monkeypatch):
    trusted, trusted_jwk = _ec_jwk("dup")
    attacker, attacker_jwk = _ec_jwk("dup")
    _serve(monkeypatch, {"keys": [trusted_jwk, attacker_jwk]})
    assert await _rejected(_es256(trusted, kid="dup"))
    assert await _rejected(_es256(attacker, kid="dup"))


@pytest.mark.asyncio
async def test_a_refresh_introducing_a_duplicate_kid_revokes_that_kid(monkeypatch):
    private, jwk = _ec_jwk("key-1")
    _, twin = _ec_jwk("key-1")
    _, spare = _ec_jwk("spare")
    published = {"value": {"keys": [jwk]}}
    _serve(monkeypatch, lambda: published["value"])
    assert (await auth._decode_token(_es256(private)))["sub"] == "user-1"
    published["value"] = {"keys": [jwk, twin, spare]}
    _advance_clock(monkeypatch, auth._JWKS_TTL_SECONDS + 1)
    await auth._decode_token(_es256(private))  # served from cache while the refresh runs
    await auth._jwks_inflight
    assert await _rejected(_es256(private))


# --- ES256 database-role allowlist ----------------------------------------------------------------

@pytest.mark.asyncio
@pytest.mark.parametrize("role", [None, "", "gm", "housekeeper", "anon", "service_role", "supabase_admin",
                                  "postgres", "agent_worker", "dashboard_user", "supabase_auth_admin",
                                  "Authenticated", 1, ["authenticated"]])
async def test_es256_requires_exactly_the_authenticated_database_role(monkeypatch, role):
    private, jwk = _ec_jwk()
    _serve(monkeypatch, {"keys": [jwk]})
    assert await _rejected(_es256(private, role=role))  # role=None drops the claim


@pytest.mark.asyncio
async def test_non_production_hs256_fixtures_with_app_role_claims_still_work(monkeypatch):
    _serve(monkeypatch, {"keys": []})
    token = jwt.encode({"sub": "u", "role": "gm", "hotel_id": "h", "aud": "authenticated"},
                       settings.supabase_jwt_secret, algorithm="HS256")
    assert (await auth._decode_token(token))["role"] == "gm"


# --- JWKS transport -------------------------------------------------------------------------------

@pytest.mark.parametrize("app_env, explicit, production_host, url, allowed", [
    ("test", True, "", "http://127.0.0.1:54321", True),
    ("development", True, "", "http://localhost:54321", True),
    ("test", True, "", "https://test.supabase.co", True),
    ("production", True, "", "https://prod.supabase.co", True),
    ("production", True, "", "http://prod.supabase.co", False),
    ("staging", True, "", "http://staging.supabase.co", False),
    ("development", False, "", "http://127.0.0.1:54321", False),  # APP_ENV missing
    ("test", True, "prod.supabase.co", "http://prod.supabase.co", False),  # production target, wrong APP_ENV
    ("test", True, "", "ftp://test.supabase.co", False),
    ("test", True, "", "file:///etc", False),
])
def test_jwks_url_transport_policy(monkeypatch, app_env, explicit, production_host, url, allowed):
    monkeypatch.setattr(settings, "app_env", app_env)
    monkeypatch.setattr(type(settings), "app_env_explicit", property(lambda _self: explicit))
    monkeypatch.setattr(settings, "production_supabase_host", production_host)
    monkeypatch.setattr(settings, "supabase_url", url)
    if allowed:
        assert auth._jwks_url().startswith(url)
    else:
        with pytest.raises(ValueError):
            auth._jwks_url()


@pytest.mark.asyncio
async def test_non_https_jwks_is_refused_before_any_network_access(monkeypatch):
    constructed = []

    class NoNetwork:
        def __init__(self, *args, **kwargs):
            constructed.append(1)
            raise AssertionError("no HTTP client may be built for a refused JWKS URL")

    private, _ = _ec_jwk()
    monkeypatch.setattr(httpx, "AsyncClient", NoNetwork)
    monkeypatch.setattr(settings, "app_env", "production")
    monkeypatch.setattr(settings, "supabase_url", "http://prod.supabase.co")
    assert await _rejected(_es256(private, iss="http://prod.supabase.co/auth/v1"))
    assert constructed == [] and auth._jwks_keys == {}


@pytest.mark.asyncio
async def test_jwks_fetch_never_follows_redirects(monkeypatch):
    """An https URL redirecting to http (or anywhere else) must not be followed past the transport check."""
    seen = {}

    class Recorder:
        def __init__(self, *args, **kwargs):
            seen.update(kwargs)

        async def __aenter__(self):
            return self

        async def __aexit__(self, *exc):
            return False

        async def get(self, url):
            seen["url"] = url
            return httpx.Response(302, headers={"location": "http://evil.example/jwks.json"},
                                  request=httpx.Request("GET", url))

    monkeypatch.setattr(httpx, "AsyncClient", Recorder)
    with pytest.raises(httpx.HTTPStatusError):
        await auth._fetch_jwks()
    assert seen["follow_redirects"] is False and seen["url"].startswith("https://")


@pytest.mark.asyncio
async def test_a_refresh_with_only_ambiguous_kids_keeps_the_last_good_set_until_the_stale_limit(monkeypatch):
    """Documented trade-off: an answer with no usable key counts as a failed refresh, bounded by the stale limit."""
    private, jwk = _ec_jwk("key-1")
    _, twin = _ec_jwk("key-1")
    published = {"value": {"keys": [jwk]}}
    _serve(monkeypatch, lambda: published["value"])
    assert (await auth._decode_token(_es256(private)))["sub"] == "user-1"
    published["value"] = {"keys": [jwk, twin]}
    _advance_clock(monkeypatch, auth._JWKS_TTL_SECONDS + 1)
    await auth._decode_token(_es256(private))
    await auth._jwks_inflight
    assert (await auth._decode_token(_es256(private)))["sub"] == "user-1"
    _advance_clock(monkeypatch, auth._JWKS_MAX_STALE_SECONDS + 1)
    assert await _rejected(_es256(private))


def test_production_process_starts_with_the_legacy_secret_empty(tmp_path):
    """A real interpreter: production Settings validation plus the app lifespan, SUPABASE_JWT_SECRET empty."""
    import os
    import subprocess
    import sys
    from pathlib import Path

    api_dir = Path(__file__).resolve().parents[2]
    env = {k: v for k, v in os.environ.items() if not k.startswith(("SUPABASE_", "APP_ENV", "OPERA_"))}
    env.update({
        "SUPABASE_URL": "https://prod-project.supabase.co", "SUPABASE_SERVICE_ROLE_KEY": "synthetic",
        "SUPABASE_JWT_SECRET": "",  # explicitly empty, so a local apps/api/.env cannot supply one
        "APP_ENV": "production", "CRON_SECRET": "synthetic", "CRON_SCHEDULER_ENABLED": "false",
        "OPERA_CREDENTIAL_ENCRYPTION_KEY": OPERA_KEY, "PYTHONPATH": str(api_dir),
    })
    script = (
        "from fastapi.testclient import TestClient\n"
        "from core.config import settings\n"
        "from main import app\n"
        "from middleware import auth\n"
        "assert settings.app_env == 'production' and settings.supabase_jwt_secret == ''\n"
        "assert auth._legacy_hs256_enabled() is False and auth._jwks_requires_https() is True\n"
        "with TestClient(app):\n"
        "    pass\n"
        "print('STARTED')\n"
    )
    run = subprocess.run([sys.executable, "-c", script], cwd=tmp_path, env=env, capture_output=True, text=True,
                         timeout=120)
    assert run.returncode == 0 and "STARTED" in run.stdout, run.stderr[-2000:]


@pytest.mark.parametrize("value", ["prod", "Production", "live", ""])
def test_misconfigured_app_env_fails_startup(value):
    with pytest.raises(ValidationError):
        Settings(_env_file=None, supabase_url="https://p.supabase.co", supabase_service_role_key="k",
                 cron_secret="c", app_env=value, opera_credential_encryption_key=OPERA_KEY)


def test_missing_app_env_is_not_explicit_so_https_and_no_hs256_apply(monkeypatch):
    monkeypatch.delenv("APP_ENV", raising=False)
    defaulted = Settings(_env_file=None, supabase_url="http://127.0.0.1:54321", supabase_service_role_key="k",
                         cron_secret="c", supabase_jwt_secret="s" * 40)
    assert defaulted.app_env == "development" and defaulted.app_env_explicit is False
    monkeypatch.setattr(auth, "settings", defaulted)
    assert auth._jwks_requires_https() is True and auth._legacy_hs256_enabled() is False


# --- refresh coordination and recovery ------------------------------------------------------------

@pytest.mark.asyncio
async def test_unknown_kid_during_a_background_refresh_joins_it_and_verifies(monkeypatch):
    old, old_jwk = _ec_jwk("old")
    new, new_jwk = _ec_jwk("new")
    gate = asyncio.Event()
    calls = []

    async def fetch():
        calls.append(1)
        if len(calls) == 1:
            return {"keys": [old_jwk]}
        await gate.wait()
        return {"keys": [old_jwk, new_jwk]}

    monkeypatch.setattr(auth, "_fetch_jwks", fetch)
    assert (await auth._decode_token(_es256(old, kid="old")))["sub"] == "user-1"
    _advance_clock(monkeypatch, auth._JWKS_TTL_SECONDS + 1)
    await auth._decode_token(_es256(old, kid="old"))  # starts the background refresh, served from cache
    waiting = [asyncio.ensure_future(auth._decode_token(_es256(new, kid="new"))) for _ in range(3)]
    await asyncio.sleep(0.01)
    assert not any(task.done() for task in waiting)  # unknown kid waits for the in-flight refresh
    assert (await auth._decode_token(_es256(old, kid="old")))["sub"] == "user-1"  # known kid is not blocked
    gate.set()
    results = await asyncio.wait_for(asyncio.gather(*waiting), timeout=2)
    assert [r["sub"] for r in results] == ["user-1"] * 3
    assert len(calls) == 2  # one shared refresh


@pytest.mark.asyncio
async def test_unknown_kid_recovers_after_the_refresh_throttle(monkeypatch):
    old, old_jwk = _ec_jwk("old")
    new, new_jwk = _ec_jwk("new")
    published = {"value": {"keys": [old_jwk]}}
    calls = []
    _serve(monkeypatch, lambda: published["value"], calls)
    assert (await auth._decode_token(_es256(old, kid="old")))["sub"] == "user-1"
    _advance_clock(monkeypatch, auth._JWKS_MIN_REFETCH_SECONDS + 1)
    assert await _rejected(_es256(new, kid="new"))  # refetch happens, the key is not published yet
    assert len(calls) == 2
    published["value"] = {"keys": [old_jwk, new_jwk]}
    assert await _rejected(_es256(new, kid="new"))  # still inside the throttle: no request to Supabase
    assert len(calls) == 2
    _advance_clock(monkeypatch, 2 * auth._JWKS_MIN_REFETCH_SECONDS + 2)
    assert (await auth._decode_token(_es256(new, kid="new")))["sub"] == "user-1"
    assert len(calls) == 3


@pytest.mark.asyncio
async def test_verification_recovers_after_the_maximum_stale_window(monkeypatch):
    private, jwk = _ec_jwk()
    published = {"value": {"keys": [jwk]}}
    _serve(monkeypatch, lambda: published["value"])
    assert (await auth._decode_token(_es256(private)))["sub"] == "user-1"
    published["value"] = RuntimeError("JWKS endpoint down")
    _advance_clock(monkeypatch, auth._JWKS_MAX_STALE_SECONDS + 1)
    assert await _rejected(_es256(private))  # stale keys are no longer trusted
    published["value"] = {"keys": [jwk]}
    _advance_clock(monkeypatch, auth._JWKS_MAX_STALE_SECONDS + 1 + auth._JWKS_EMPTY_RETRY_SECONDS + 0.5)
    assert (await auth._decode_token(_es256(private)))["sub"] == "user-1"


def test_cache_policy_constants_are_unchanged():
    assert (auth._JWKS_TTL_SECONDS, auth._JWKS_MAX_STALE_SECONDS) == (600, 3600)
    assert auth._JWKS_MIN_REFETCH_SECONDS == 10 and auth._JWKS_FETCH_DEADLINE_SECONDS == 5.0
