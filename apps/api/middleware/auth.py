import logging
import time
import httpx
from dataclasses import dataclass
from typing import Optional
from fastapi import Depends, HTTPException, Security
from fastapi.security import HTTPBearer, HTTPAuthorizationCredentials
import jwt
from jwt import PyJWTError
from core.config import settings
from core.roles import ALL_ROLES

logger = logging.getLogger(__name__)

security = HTTPBearer(auto_error=False)

_APPLICATION_ROLES = frozenset(ALL_ROLES)
_AUDIENCE = "authenticated"
# Supabase database roles that must never authenticate a PatelRep API request.
_FORBIDDEN_DATABASE_ROLES = frozenset({"anon", "service_role", "supabase_admin", "postgres"})

# JWKS cache. Keys are trusted for at most _JWKS_TTL_SECONDS after a successful fetch; an unknown
# ``kid`` (key rotation) triggers an early refetch. Failed or empty fetches are never cached. When a
# refresh fails, the last good key set stays usable until _JWKS_MAX_STALE_SECONDS, then nothing is.
# Network attempts are spaced by _JWKS_MIN_REFETCH_SECONDS so random ``kid`` values cannot amplify
# requests to Supabase.
_JWKS_TTL_SECONDS = 600
_JWKS_MAX_STALE_SECONDS = 3600
_JWKS_MIN_REFETCH_SECONDS = 10
_jwks_keys: dict[str, jwt.PyJWK] = {}
_jwks_fetched_at: float = 0.0
_jwks_last_attempt: float | None = None
_now = time.monotonic  # cache clock (patched in tests)


def _reset_jwks_cache() -> None:
    """Forget every cached signing key (tests and operational resets)."""
    global _jwks_keys, _jwks_fetched_at, _jwks_last_attempt
    _jwks_keys = {}
    _jwks_fetched_at = 0.0
    _jwks_last_attempt = None


async def _fetch_jwks() -> dict:
    """Fetch the Supabase JWKS document. Raises on any transport, status or format error."""
    async with httpx.AsyncClient(timeout=5.0, follow_redirects=False) as client:
        r = await client.get(f"{settings.supabase_project_url}/auth/v1/.well-known/jwks.json")
    r.raise_for_status()
    document = r.json()
    if not isinstance(document, dict) or not isinstance(document.get("keys"), list):
        raise ValueError("JWKS document has no keys list")
    return document


def _parse_jwks(document: dict) -> dict[str, jwt.PyJWK]:
    """Keep only ES256 signing keys (EC P-256, with a ``kid``); ignore every other key type."""
    keys: dict[str, jwt.PyJWK] = {}
    for entry in document.get("keys") or []:
        if not isinstance(entry, dict):
            continue
        kid = entry.get("kid")
        if (
            entry.get("kty") != "EC"
            or entry.get("crv") != "P-256"
            or entry.get("alg", "ES256") != "ES256"
            or entry.get("use", "sig") != "sig"
            or not isinstance(kid, str)
            or not kid
            or "d" in entry  # never accept private key material as a verification key
        ):
            continue
        try:
            keys[kid] = jwt.PyJWK(entry, algorithm="ES256")
        except (PyJWTError, ValueError, TypeError):
            logger.warning("Ignoring an unusable JWKS key")
    return keys


def _usable_cached_keys(now: float) -> dict[str, jwt.PyJWK]:
    if _jwks_keys and (now - _jwks_fetched_at) < _JWKS_MAX_STALE_SECONDS:
        return _jwks_keys
    return {}


async def _jwks_signing_keys(force_refresh: bool = False) -> dict[str, jwt.PyJWK]:
    """Current ES256 verification keys, refreshed per the cache policy above."""
    global _jwks_keys, _jwks_fetched_at, _jwks_last_attempt
    now = _now()
    if _jwks_keys and not force_refresh and (now - _jwks_fetched_at) < _JWKS_TTL_SECONDS:
        return _jwks_keys
    if _jwks_last_attempt is not None and (now - _jwks_last_attempt) < _JWKS_MIN_REFETCH_SECONDS:
        return _usable_cached_keys(now)
    _jwks_last_attempt = now
    try:
        keys = _parse_jwks(await _fetch_jwks())
    except Exception as e:  # noqa: BLE001 - any failure leaves the cache unchanged
        logger.warning("JWKS refresh failed: %s", type(e).__name__)
        return _usable_cached_keys(now)
    if not keys:
        logger.warning("JWKS refresh returned no usable ES256 keys")
        return _usable_cached_keys(now)
    _jwks_keys = keys
    _jwks_fetched_at = _now()
    return keys


@dataclass
class CurrentUser:
    user_id: str
    hotel_id: str
    role: str
    email: str = ""


def _resolve_application_role(payload: dict, app_metadata: dict | None = None) -> str:
    """Return the first valid PatelRep role without accepting Supabase DB roles."""
    metadata = app_metadata if isinstance(app_metadata, dict) else {}
    for candidate in (payload.get("user_role"), payload.get("role"), metadata.get("role")):
        if isinstance(candidate, str) and candidate in _APPLICATION_ROLES:
            return candidate
    return "none"


def _legacy_hs256_enabled() -> bool:
    """HS256 (shared-secret) tokens are a non-production fixture path only.

    Production verifies Supabase-issued ES256 tokens against the project JWKS and nothing else,
    whatever SUPABASE_JWT_SECRET holds. Elsewhere HS256 stays available only while a secret is
    configured (local development, CI fixtures, and a staging project that still signs HS256).
    """
    return settings.app_env != "production" and bool(settings.supabase_jwt_secret)


def _strict_claim_options() -> dict:
    return {"require": ["exp", "sub", "aud", "iss"]}


async def _decode_es256(token: str, kid: str) -> dict:
    """Verify an ES256 token with the JWKS key named by its ``kid`` (one refetch on rotation)."""
    keys = await _jwks_signing_keys()
    key = keys.get(kid)
    if key is None:
        key = (await _jwks_signing_keys(force_refresh=True)).get(kid)
    if key is None:
        raise PyJWTError("No JWKS key matches the token kid")
    return jwt.decode(
        token,
        key.key,
        algorithms=["ES256"],
        audience=_AUDIENCE,
        issuer=settings.supabase_jwt_issuer_expected,
        leeway=10,
        options=_strict_claim_options(),
    )


def _decode_legacy_hs256(token: str) -> dict:
    if settings.app_env == "staging":
        # A real staging token carries the full Supabase claim set: check it like production.
        return jwt.decode(
            token,
            settings.supabase_jwt_secret,
            algorithms=["HS256"],
            audience=_AUDIENCE,
            issuer=settings.supabase_jwt_issuer_expected,
            leeway=10,
            options=_strict_claim_options(),
        )
    return jwt.decode(token, settings.supabase_jwt_secret, algorithms=["HS256"], audience=_AUDIENCE)


def _check_identity_claims(payload: dict) -> dict:
    subject = payload.get("sub")
    if not isinstance(subject, str) or not subject.strip():
        raise PyJWTError("Token subject is missing")
    if payload.get("role") in _FORBIDDEN_DATABASE_ROLES:
        raise PyJWTError("Token carries a Supabase database role")
    if payload.get("is_anonymous") is True:
        raise PyJWTError("Anonymous sessions cannot use the API")
    return payload


async def _decode_token(token: str) -> dict:
    """Verify a bearer token. The header's ``alg`` selects exactly one verifier, and each verifier
    pins its own algorithm and key source, so no key can be used with another algorithm."""
    try:
        header = jwt.get_unverified_header(token)
        alg = header.get("alg")
        if alg == "ES256":
            kid = header.get("kid")
            if not isinstance(kid, str) or not kid:
                raise PyJWTError("ES256 token has no kid")
            payload = await _decode_es256(token, kid)
        elif alg == "HS256" and _legacy_hs256_enabled():
            payload = _decode_legacy_hs256(token)
        else:
            raise PyJWTError("Token algorithm is not accepted")
        return _check_identity_claims(payload)
    except PyJWTError as e:
        logger.warning("JWT verification failed: %s", type(e).__name__)
        raise HTTPException(status_code=401, detail="Invalid token")


async def get_current_user(
    credentials: Optional[HTTPAuthorizationCredentials] = Security(security)
) -> CurrentUser:
    if credentials is None:
        raise HTTPException(
            status_code=401,
            detail="Authentication required",
            headers={"WWW-Authenticate": "Bearer"},
        )
    payload = await _decode_token(credentials.credentials)
    user_id = payload.get("sub")
    app_metadata = payload.get("app_metadata")
    if not isinstance(app_metadata, dict):
        app_metadata = {}
    hotel_id = payload.get("hotel_id") or app_metadata.get("hotel_id")
    role = _resolve_application_role(payload, app_metadata)

    if not user_id:
        raise HTTPException(status_code=401, detail="Invalid token claims")
    if not hotel_id:
        pending = payload.get("pending_invite", False)
        detail = (
            "Your invitation is pending. Please accept your staff invitation before signing in."
            if pending else
            "No hotel associated with your account. Contact your manager."
        )
        raise HTTPException(status_code=403, detail=detail)

    return CurrentUser(
        user_id=user_id,
        hotel_id=hotel_id,
        role=role,
        email=payload.get("email", "")
    )


async def get_current_user_no_hotel(
    credentials: Optional[HTTPAuthorizationCredentials] = Security(security)
) -> CurrentUser:
    """Auth dependency for endpoints that run before a hotel exists (e.g. POST /hotels)."""
    if credentials is None:
        raise HTTPException(
            status_code=401,
            detail="Authentication required",
            headers={"WWW-Authenticate": "Bearer"},
        )
    payload = await _decode_token(credentials.credentials)
    user_id = payload.get("sub")

    if not user_id:
        raise HTTPException(status_code=401, detail="Invalid token claims")

    return CurrentUser(
        user_id=user_id,
        hotel_id=payload.get("hotel_id", ""),
        role=_resolve_application_role(payload, payload.get("app_metadata")),
        email=payload.get("email", "")
    )


def require_role(*roles: str):
    """Role-based access control dependency."""
    async def check_role(current_user: CurrentUser = Depends(get_current_user)) -> CurrentUser:
        if current_user.role not in roles:
            raise HTTPException(
                status_code=403,
                detail=f"Role '{current_user.role}' is not authorized for this action"
            )
        return current_user
    return check_role
