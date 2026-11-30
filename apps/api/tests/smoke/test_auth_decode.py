"""JWT verification regression tests (PYSEC-2026-4298 / algorithm confusion, asymmetric-only production).

These use real signatures instead of mocking ``jwt.decode`` so a library swap
cannot silently change which tokens are accepted.
"""
import asyncio
import base64
import hashlib
import hmac
import json
import time

import jwt
import pytest
from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric import ec

from core.config import settings
from middleware import auth

AUD = "authenticated"


@pytest.fixture(autouse=True)
def _fresh_jwks_cache():
    auth._reset_jwks_cache()
    yield
    auth._reset_jwks_cache()


def _claims(**overrides):
    claims = {
        "sub": "user-1",
        "hotel_id": "hotel-1",
        "user_role": "gm",
        "role": "authenticated",
        "aud": AUD,
        "iss": settings.supabase_jwt_issuer_expected,
        "iat": int(time.time()),
        "exp": int(time.time()) + 300,
    }
    claims.update(overrides)
    return {k: v for k, v in claims.items() if v is not None}


def _ec_material(kid="key-1"):
    private = ec.generate_private_key(ec.SECP256R1())
    jwk = json.loads(jwt.algorithms.ECAlgorithm.to_jwk(private.public_key()))
    jwk.update({"kid": kid, "alg": "ES256", "use": "sig"})
    return private, {"keys": [jwk]}


def _es256(private, kid="key-1", **claims):
    return jwt.encode(_claims(**claims), private, algorithm="ES256", headers={"kid": kid})


def _b64(data: dict) -> str:
    return base64.urlsafe_b64encode(json.dumps(data).encode()).rstrip(b"=").decode()


def _patch_jwks(monkeypatch, jwks, calls=None):
    """Serve ``jwks`` (a dict, a callable returning one, or an exception) from the network fetch."""
    async def fake_fetch_jwks():
        if calls is not None:
            calls.append(1)
        value = jwks() if callable(jwks) else jwks
        if isinstance(value, Exception):
            raise value
        return value

    monkeypatch.setattr(auth, "_fetch_jwks", fake_fetch_jwks)


def _advance_clock(monkeypatch, seconds):
    """Move the JWKS cache clock ``seconds`` past the real monotonic clock."""
    monkeypatch.setattr(auth, "_now", lambda: time.monotonic() + seconds)


async def _drain_background_refresh():
    task = auth._jwks_inflight
    if task is not None:
        await task


async def _assert_rejected(token):
    with pytest.raises(Exception) as exc:
        await auth._decode_token(token)
    assert getattr(exc.value, "status_code", None) == 401


# --- legacy HS256 fixture path (non-production only) -------------------------------------------

@pytest.mark.asyncio
async def test_hs256_token_signed_with_project_secret_is_accepted_outside_production(monkeypatch):
    _patch_jwks(monkeypatch, {"keys": []})
    token = jwt.encode(_claims(), settings.supabase_jwt_secret, algorithm="HS256")
    assert (await auth._decode_token(token))["hotel_id"] == "hotel-1"


@pytest.mark.asyncio
async def test_production_rejects_hs256_even_when_signed_with_the_configured_secret(monkeypatch):
    calls = []
    _patch_jwks(monkeypatch, {"keys": []}, calls)
    monkeypatch.setattr(settings, "app_env", "production")
    token = jwt.encode(_claims(), settings.supabase_jwt_secret, algorithm="HS256")
    await _assert_rejected(token)
    assert calls == []  # an HS256 header never reaches any key source in production


@pytest.mark.asyncio
async def test_hs256_is_disabled_everywhere_when_no_secret_is_configured(monkeypatch):
    secret = settings.supabase_jwt_secret
    _patch_jwks(monkeypatch, {"keys": []})
    monkeypatch.setattr(settings, "supabase_jwt_secret", "")
    await _assert_rejected(jwt.encode(_claims(), secret, algorithm="HS256"))


@pytest.mark.asyncio
async def test_hs256_is_refused_when_app_env_is_only_the_default(monkeypatch):
    """A production process started without APP_ENV defaults to "development": no HS256 fallback."""
    calls = []
    _patch_jwks(monkeypatch, {"keys": []}, calls)
    monkeypatch.setattr(type(settings), "app_env_explicit", property(lambda _self: False))
    monkeypatch.setattr(settings, "app_env", "development")
    await _assert_rejected(jwt.encode(_claims(), settings.supabase_jwt_secret, algorithm="HS256"))
    assert calls == []


@pytest.mark.asyncio
async def test_hs256_is_refused_against_the_configured_production_supabase_host(monkeypatch):
    _patch_jwks(monkeypatch, {"keys": []})
    host = (settings.supabase_project_url.split("://", 1)[1]).split("/", 1)[0]
    monkeypatch.setattr(settings, "production_supabase_host", host.upper())
    await _assert_rejected(jwt.encode(_claims(), settings.supabase_jwt_secret, algorithm="HS256"))


@pytest.mark.asyncio
async def test_staging_hs256_requires_the_full_supabase_claim_set(monkeypatch):
    _patch_jwks(monkeypatch, {"keys": []})
    monkeypatch.setattr(settings, "app_env", "staging")
    secret = settings.supabase_jwt_secret
    assert (await auth._decode_token(jwt.encode(_claims(), secret, algorithm="HS256")))["sub"] == "user-1"
    await _assert_rejected(jwt.encode(_claims(exp=None), secret, algorithm="HS256"))
    await _assert_rejected(jwt.encode(_claims(iss=None), secret, algorithm="HS256"))
    await _assert_rejected(jwt.encode(_claims(iss="https://attacker.example/auth/v1"), secret, algorithm="HS256"))


# --- ES256 via JWKS -----------------------------------------------------------------------------

@pytest.mark.asyncio
async def test_es256_token_verifies_against_jwks(monkeypatch):
    private, jwks = _ec_material()
    _patch_jwks(monkeypatch, jwks)
    assert (await auth._decode_token(_es256(private)))["sub"] == "user-1"


@pytest.mark.asyncio
async def test_production_accepts_a_valid_es256_token(monkeypatch):
    private, jwks = _ec_material()
    _patch_jwks(monkeypatch, jwks)
    monkeypatch.setattr(settings, "app_env", "production")
    payload = await auth._decode_token(_es256(private))
    assert payload["hotel_id"] == "hotel-1" and payload["iss"] == settings.supabase_jwt_issuer_expected


@pytest.mark.asyncio
@pytest.mark.parametrize("missing", ["exp", "sub", "aud", "iss"])
async def test_es256_token_missing_a_required_claim_is_rejected(monkeypatch, missing):
    private, jwks = _ec_material()
    _patch_jwks(monkeypatch, jwks)
    await _assert_rejected(_es256(private, **{missing: None}))


@pytest.mark.asyncio
async def test_es256_token_from_another_issuer_is_rejected(monkeypatch):
    private, jwks = _ec_material()
    _patch_jwks(monkeypatch, jwks)
    await _assert_rejected(_es256(private, iss="https://other-project.supabase.co/auth/v1"))


@pytest.mark.asyncio
async def test_es256_expired_or_wrong_audience_is_rejected(monkeypatch):
    private, jwks = _ec_material()
    _patch_jwks(monkeypatch, jwks)
    await _assert_rejected(_es256(private, exp=int(time.time()) - 60))
    await _assert_rejected(_es256(private, aud="anon"))


@pytest.mark.asyncio
@pytest.mark.parametrize("claims", [{"sub": ""}, {"sub": 42}, {"role": "service_role"}, {"role": "anon"},
                                    {"role": "agent_worker"}, {"role": ["gm"]}, {"role": {"r": "gm"}},
                                    {"is_anonymous": True}])
async def test_es256_token_with_unacceptable_identity_claims_is_rejected(monkeypatch, claims):
    private, jwks = _ec_material()
    _patch_jwks(monkeypatch, jwks)
    await _assert_rejected(_es256(private, **claims))


@pytest.mark.asyncio
async def test_es256_token_without_kid_is_rejected(monkeypatch):
    private, jwks = _ec_material()
    _patch_jwks(monkeypatch, jwks)
    await _assert_rejected(jwt.encode(_claims(), private, algorithm="ES256"))


@pytest.mark.asyncio
async def test_es256_token_with_unknown_kid_is_rejected(monkeypatch):
    private, jwks = _ec_material()
    _patch_jwks(monkeypatch, jwks)
    await _assert_rejected(_es256(private, kid="other"))


@pytest.mark.asyncio
async def test_es256_token_signed_by_untrusted_key_is_rejected(monkeypatch):
    _, jwks = _ec_material()
    attacker, _ = _ec_material()
    _patch_jwks(monkeypatch, jwks)
    await _assert_rejected(_es256(attacker))


@pytest.mark.asyncio
@pytest.mark.parametrize("alg", ["RS256", "ES384", "PS256", "EdDSA"])
async def test_other_algorithms_are_rejected(monkeypatch, alg):
    """Refused on the header alone: no key source is consulted, so the signature never matters."""
    private, jwks = _ec_material()
    calls = []
    _patch_jwks(monkeypatch, jwks, calls)
    forged = f"{_b64({'alg': alg, 'typ': 'JWT', 'kid': 'key-1'})}.{_b64(_claims())}.c2ln"
    await _assert_rejected(forged)
    assert calls == []


def test_parse_jwks_keeps_only_es256_p256_public_signing_keys():
    _, good = _ec_material("good")
    p384 = ec.generate_private_key(ec.SECP384R1())
    p384_jwk = json.loads(jwt.algorithms.ECAlgorithm.to_jwk(p384.public_key()))
    p384_jwk.update({"kid": "p384", "use": "sig"})
    private, _ = _ec_material()
    with_private = json.loads(jwt.algorithms.ECAlgorithm.to_jwk(private))
    with_private.update({"kid": "private", "alg": "ES256", "use": "sig"})
    base = good["keys"][0]
    entries = [
        base,
        p384_jwk,
        with_private,
        {**base, "kid": "alg-mismatch", "alg": "ES384"},
        {**base, "kid": "enc", "use": "enc"},
        {**base, "kid": ""},
        {k: v for k, v in base.items() if k != "kid"},
        "not-a-dict",
    ]
    assert set(auth._parse_jwks({"keys": entries})) == {"good"}


@pytest.mark.asyncio
async def test_non_es256_jwks_entries_are_never_used(monkeypatch):
    """An HMAC ("oct") or RSA key published under the token's kid must not verify anything."""
    secret = b"s" * 32
    oct_key = {"kty": "oct", "kid": "key-1", "alg": "HS256", "k": base64.urlsafe_b64encode(secret).rstrip(b"=").decode()}
    _patch_jwks(monkeypatch, {"keys": [oct_key]})
    monkeypatch.setattr(settings, "app_env", "production")
    await _assert_rejected(jwt.encode(_claims(), secret, algorithm="HS256", headers={"kid": "key-1"}))
    assert auth._parse_jwks({"keys": [oct_key, {"kty": "RSA", "kid": "r", "n": "AQAB", "e": "AQAB"}]}) == {}


@pytest.mark.asyncio
async def test_hs256_forged_with_der_public_key_is_rejected(monkeypatch):
    """PYSEC-2026-4298: the public key (DER, no PEM armor) must never act as an HMAC secret."""
    private, jwks = _ec_material()
    _patch_jwks(monkeypatch, jwks)
    der = private.public_key().public_bytes(
        serialization.Encoding.DER, serialization.PublicFormat.SubjectPublicKeyInfo
    )
    pem = private.public_key().public_bytes(
        serialization.Encoding.PEM, serialization.PublicFormat.SubjectPublicKeyInfo
    )
    for env in ("test", "production"):
        monkeypatch.setattr(settings, "app_env", env)
        for secret in (der, pem):
            # PyJWT itself refuses to sign with asymmetric key material; build the forgery by hand.
            signing_input = f"{_b64({'alg': 'HS256', 'typ': 'JWT', 'kid': 'key-1'})}.{_b64(_claims())}"
            sig = hmac.new(secret, signing_input.encode(), hashlib.sha256).digest()
            forged = f"{signing_input}.{base64.urlsafe_b64encode(sig).rstrip(b'=').decode()}"
            await _assert_rejected(forged)


@pytest.mark.asyncio
async def test_hs256_token_cannot_be_verified_via_jwks_path(monkeypatch):
    """A token whose header claims HS256 must not be accepted with a wrong HMAC secret."""
    _, jwks = _ec_material()
    _patch_jwks(monkeypatch, jwks)
    token = jwt.encode(_claims(), "x" * 64, algorithm="HS256", headers={"kid": "key-1"})
    await _assert_rejected(token)


@pytest.mark.asyncio
async def test_alg_none_token_is_rejected(monkeypatch):
    _patch_jwks(monkeypatch, {"keys": []})
    unsigned = f"{_b64({'alg': 'none', 'typ': 'JWT'})}.{_b64(_claims())}."
    await _assert_rejected(unsigned)


@pytest.mark.asyncio
async def test_expired_token_is_rejected(monkeypatch):
    _patch_jwks(monkeypatch, {"keys": []})
    token = jwt.encode(
        _claims(exp=int(time.time()) - 60), settings.supabase_jwt_secret, algorithm="HS256"
    )
    await _assert_rejected(token)


@pytest.mark.asyncio
async def test_wrong_audience_is_rejected(monkeypatch):
    _patch_jwks(monkeypatch, {"keys": []})
    token = jwt.encode(_claims(aud="anon"), settings.supabase_jwt_secret, algorithm="HS256")
    await _assert_rejected(token)


@pytest.mark.asyncio
async def test_malformed_token_returns_401(monkeypatch):
    _patch_jwks(monkeypatch, {"keys": []})
    await _assert_rejected("not-a-jwt")


# --- JWKS cache policy ----------------------------------------------------------------------------

def test_jwks_cache_policy_bounds():
    assert auth._JWKS_TTL_SECONDS <= 600
    assert auth._JWKS_MIN_REFETCH_SECONDS < auth._JWKS_TTL_SECONDS < auth._JWKS_MAX_STALE_SECONDS


@pytest.mark.asyncio
async def test_key_rotation_unknown_kid_triggers_one_refetch(monkeypatch):
    old_private, old_jwks = _ec_material("old")
    new_private, new_jwks = _ec_material("new")
    published = {"value": old_jwks}
    calls = []
    _patch_jwks(monkeypatch, lambda: published["value"], calls)
    assert (await auth._decode_token(_es256(old_private, kid="old")))["sub"] == "user-1"
    published["value"] = {"keys": old_jwks["keys"] + new_jwks["keys"]}
    _advance_clock(monkeypatch, auth._JWKS_MIN_REFETCH_SECONDS + 1)
    assert (await auth._decode_token(_es256(new_private, kid="new")))["sub"] == "user-1"
    assert len(calls) == 2


@pytest.mark.asyncio
async def test_unknown_kid_refetches_are_rate_limited(monkeypatch):
    private, jwks = _ec_material()
    calls = []
    _patch_jwks(monkeypatch, jwks, calls)
    assert (await auth._decode_token(_es256(private)))["sub"] == "user-1"
    for kid in ("a", "b", "c"):
        await _assert_rejected(_es256(private, kid=kid))
    assert len(calls) == 1


@pytest.mark.asyncio
async def test_cached_keys_expire_after_the_ttl(monkeypatch):
    private, jwks = _ec_material()
    published = {"value": jwks}
    calls = []
    _patch_jwks(monkeypatch, lambda: published["value"], calls)
    assert (await auth._decode_token(_es256(private)))["sub"] == "user-1"
    published["value"] = {"keys": []}  # the endpoint now returns nothing usable
    _advance_clock(monkeypatch, auth._JWKS_TTL_SECONDS + 1)
    # Empty refreshes are not cached, but the last good set stays usable until the stale limit.
    assert (await auth._decode_token(_es256(private)))["sub"] == "user-1"
    await _drain_background_refresh()
    assert len(calls) == 2
    assert (await auth._decode_token(_es256(private)))["sub"] == "user-1"
    _advance_clock(monkeypatch, auth._JWKS_MAX_STALE_SECONDS + 1)
    await _assert_rejected(_es256(private))


@pytest.mark.asyncio
async def test_revoked_key_stops_verifying_after_a_successful_refresh(monkeypatch):
    old_private, old_jwks = _ec_material("old")
    _, new_jwks = _ec_material("new")
    published = {"value": old_jwks}
    _patch_jwks(monkeypatch, lambda: published["value"])
    assert (await auth._decode_token(_es256(old_private, kid="old")))["sub"] == "user-1"
    published["value"] = new_jwks
    _advance_clock(monkeypatch, auth._JWKS_TTL_SECONDS + 1)
    # The first request after the TTL is served from the cache while the refresh runs in the background
    # (stale-while-revalidate); once that refresh lands, the removed key no longer verifies.
    await auth._decode_token(_es256(old_private, kid="old"))
    await _drain_background_refresh()
    await _assert_rejected(_es256(old_private, kid="old"))


@pytest.mark.asyncio
async def test_requests_after_the_ttl_do_not_wait_for_a_slow_refresh(monkeypatch):
    private, jwks = _ec_material()
    gate = asyncio.Event()
    calls = []

    async def fetch():
        calls.append(1)
        if len(calls) > 1:
            await gate.wait()  # the refresh hangs until released
        return jwks

    monkeypatch.setattr(auth, "_fetch_jwks", fetch)
    assert (await auth._decode_token(_es256(private)))["sub"] == "user-1"
    _advance_clock(monkeypatch, auth._JWKS_TTL_SECONDS + 1)
    results = await asyncio.wait_for(
        asyncio.gather(*(auth._decode_token(_es256(private)) for _ in range(5))), timeout=1)
    assert [r["sub"] for r in results] == ["user-1"] * 5
    await asyncio.sleep(0)
    assert len(calls) == 2  # one background refresh, shared
    gate.set()
    await _drain_background_refresh()


@pytest.mark.asyncio
async def test_a_hanging_jwks_fetch_is_bounded_by_the_overall_deadline(monkeypatch):
    private, _ = _ec_material()

    async def hang():
        await asyncio.sleep(3600)

    monkeypatch.setattr(auth, "_fetch_jwks", hang)
    monkeypatch.setattr(auth, "_JWKS_FETCH_DEADLINE_SECONDS", 0.05)
    await asyncio.wait_for(_assert_rejected(_es256(private)), timeout=2)


@pytest.mark.asyncio
async def test_failed_fetch_is_not_cached(monkeypatch):
    private, jwks = _ec_material()
    published = {"value": RuntimeError("network down")}
    calls = []
    _patch_jwks(monkeypatch, lambda: published["value"], calls)
    await _assert_rejected(_es256(private))
    published["value"] = jwks
    _advance_clock(monkeypatch, auth._JWKS_MIN_REFETCH_SECONDS + 1)
    assert (await auth._decode_token(_es256(private)))["sub"] == "user-1"
    assert len(calls) == 2


@pytest.mark.asyncio
async def test_cold_start_concurrent_requests_share_one_fetch(monkeypatch):
    """No burst of 401s while the first JWKS fetch is in flight."""
    private, jwks = _ec_material()
    calls = []

    async def slow_fetch():
        calls.append(1)
        await asyncio.sleep(0.05)
        return jwks

    monkeypatch.setattr(auth, "_fetch_jwks", slow_fetch)
    results = await asyncio.gather(*(auth._decode_token(_es256(private)) for _ in range(8)))
    assert [r["sub"] for r in results] == ["user-1"] * 8
    assert len(calls) == 1


@pytest.mark.asyncio
async def test_failed_cold_start_retries_quickly_when_no_keys_are_cached(monkeypatch):
    private, jwks = _ec_material()
    published = {"value": RuntimeError("network down")}
    calls = []
    _patch_jwks(monkeypatch, lambda: published["value"], calls)
    await _assert_rejected(_es256(private))
    published["value"] = jwks
    _advance_clock(monkeypatch, auth._JWKS_EMPTY_RETRY_SECONDS + 0.5)
    assert (await auth._decode_token(_es256(private)))["sub"] == "user-1"
    assert len(calls) == 2


def test_issuer_defaults_to_the_project_auth_url_and_can_be_overridden(monkeypatch):
    assert settings.supabase_jwt_issuer_expected == f"{settings.supabase_project_url}/auth/v1"
    monkeypatch.setattr(settings, "supabase_jwt_issuer", "https://auth.example.com/auth/v1/")
    assert settings.supabase_jwt_issuer_expected == "https://auth.example.com/auth/v1"
