"""Authentication helpers for the dashboard: Cloudflare Access JWTs and admin session cookies."""
import hashlib
import hmac
import logging
import threading
import time

import jwt
from jwt import PyJWKClient

from .config import Settings

logger = logging.getLogger("sms_gateway")

ACCESS_JWT_HEADER = "cf-access-jwt-assertion"
ACCESS_JWT_COOKIE = "CF_Authorization"
SESSION_COOKIE = "sms_relay_session"
SESSION_TTL_SECONDS = 7 * 24 * 3600

_jwk_clients: dict[str, PyJWKClient] = {}
_jwk_lock = threading.Lock()
_jwks_unavailable_until: dict[str, float] = {}
JWKS_FAILURE_BACKOFF_SECONDS = 60


def access_sso_configured(settings: Settings) -> bool:
    return bool(settings.cf_access_team_domain and settings.cf_access_aud)


def _issuer(settings: Settings) -> str:
    return f"https://{settings.cf_access_team_domain}"


def _jwk_client(issuer: str) -> PyJWKClient:
    with _jwk_lock:
        client = _jwk_clients.get(issuer)
        if client is None:
            client = PyJWKClient(f"{issuer}/cdn-cgi/access/certs", cache_keys=True, lifespan=3600, timeout=5)
            _jwk_clients[issuer] = client
        return client


def verify_access_jwt(settings: Settings, token: str | None) -> dict | None:
    """
    Validate a Cloudflare Access JWT: signature against the team's published keys, issuer,
    audience (AUD tag) and expiry. Returns the claims, or None if invalid or not configured.
    """
    if not token or not access_sso_configured(settings):
        return None
    issuer = _issuer(settings)
    if _jwks_unavailable_until.get(issuer, 0) > time.time():
        return None
    audiences = [a.strip() for a in settings.cf_access_aud.split(",") if a.strip()]
    try:
        try:
            signing_key = _jwk_client(issuer).get_signing_key_from_jwt(token)
        except jwt.PyJWKClientConnectionError:
            _jwks_unavailable_until[issuer] = time.time() + JWKS_FAILURE_BACKOFF_SECONDS
            raise
        return jwt.decode(
            token,
            signing_key.key,
            algorithms=["RS256"],
            audience=audiences,
            issuer=issuer,
            leeway=30,
            options={"require": ["exp", "iss", "aud"]},
        )
    except (jwt.PyJWTError, jwt.PyJWKClientError) as error:
        logger.warning("Rejected Cloudflare Access token: %s", error)
        return None


def is_user_token(claims: dict) -> bool:
    """User sign-ins carry an email; service tokens (machines, e.g. the phone) carry only common_name."""
    return bool(claims.get("email"))


def access_identity(claims: dict) -> str:
    # Users carry "email"; service tokens carry "common_name" (the client ID)
    return claims.get("email") or claims.get("common_name") or claims.get("sub") or "cloudflare-access"


def _session_signature(admin_token: str, expires: int) -> str:
    return hmac.new(admin_token.encode(), f"sms-relay-session:{expires}".encode(), hashlib.sha256).hexdigest()


def create_session_cookie(admin_token: str) -> tuple[str, int]:
    expires = int(time.time()) + SESSION_TTL_SECONDS
    return f"{expires}.{_session_signature(admin_token, expires)}", SESSION_TTL_SECONDS


def verify_session_cookie(admin_token: str, value: str | None) -> bool:
    """Sessions are signed with the admin token, so rotating the token signs everyone out."""
    if not admin_token or not value or "." not in value:
        return False
    expires_text, signature = value.split(".", 1)
    if not expires_text.isdigit() or int(expires_text) < time.time():
        return False
    return hmac.compare_digest(signature, _session_signature(admin_token, int(expires_text)))
