"""Pin Cloudflare Access JWT verification with a local RSA keypair, per the
MEMORY.md pattern: mint real RS256 tokens and stub ONLY the JWKS key fetch
(`access._jwk_clients[issuer]`), so signature, audience, issuer and expiry checks
all run for real. No network — the stub replaces PyJWKClient entirely.

Covers the user-vs-service-token split that lets a phone's service token ingest
(ingestion accepts any valid JWT) but keeps it off the dashboard (which requires
`is_user_token`), plus wrong key / expired / wrong aud / wrong iss / garbage /
unconfigured-SSO rejection.
"""
import time
from types import SimpleNamespace
from typing import cast

import jwt
import pytest
from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric import rsa
from jwt import PyJWKClient

from app import access
from app.config import Settings

_TEAM_DOMAIN = "test.cloudflareaccess.com"
_ISSUER = f"https://{_TEAM_DOMAIN}"
_AUD = "test-aud"


def _keypair() -> tuple[bytes, bytes]:
    key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    private_pem = key.private_bytes(
        serialization.Encoding.PEM, serialization.PrivateFormat.PKCS8, serialization.NoEncryption()
    )
    public_pem = key.public_key().public_bytes(
        serialization.Encoding.PEM, serialization.PublicFormat.SubjectPublicKeyInfo
    )
    return private_pem, public_pem


class _StubSigningKey:
    def __init__(self, key):
        self.key = key


class _StubJWKClient:
    """Stands in for PyJWKClient: hands back the public key regardless of the token,
    so verification is what's under test, not key discovery."""

    def __init__(self, public_key):
        self._public_key = public_key

    def get_signing_key_from_jwt(self, token):
        return _StubSigningKey(self._public_key)


def _sign(private_key, *, aud=_AUD, iss=_ISSUER, exp=None, **extra) -> str:
    claims = {"iss": iss, "aud": aud, "exp": exp if exp is not None else int(time.time()) + 3600, "sub": "svc|1"}
    claims.update(extra)
    return jwt.encode(claims, private_key, algorithm="RS256")


@pytest.fixture(autouse=True)
def _clean_jwks_state():
    # verify_access_jwt caches JWKS clients and a failure backoff at module level;
    # clear both so no test can observe or poison another's state.
    access._jwk_clients.clear()
    access._jwks_unavailable_until.clear()
    yield
    access._jwk_clients.clear()
    access._jwks_unavailable_until.clear()


@pytest.fixture
def env():
    """SSO-configured settings, a local keypair (plus a 'wrong' key), and a stub
    JWKS client installed for the primary public key."""
    priv, pub = _keypair()
    wrong_priv, _ = _keypair()
    settings = Settings(cf_access_team_domain=_TEAM_DOMAIN, cf_access_aud=_AUD)
    access._jwk_clients[_ISSUER] = cast(PyJWKClient, _StubJWKClient(pub))
    return SimpleNamespace(settings=settings, priv=priv, wrong_priv=wrong_priv)


def test_valid_user_token_accepted(env):
    claims = access.verify_access_jwt(env.settings, _sign(env.priv, email="user@example.com"))
    assert claims is not None
    assert access.is_user_token(claims) is True
    assert access.access_identity(claims) == "user@example.com"


def test_service_token_ingests_but_is_rejected_for_dashboard(env):
    claims = access.verify_access_jwt(env.settings, _sign(env.priv, common_name="phone-service"))
    assert claims is not None                     # ingestion accepts any valid JWT
    assert access.is_user_token(claims) is False  # the dashboard requires an email claim
    assert access.access_identity(claims) == "phone-service"


def test_wrong_key_rejected(env):
    # Signed with a different key than the stubbed public key -> signature fails.
    token = _sign(env.wrong_priv, email="user@example.com")
    assert access.verify_access_jwt(env.settings, token) is None


def test_expired_token_rejected(env):
    token = _sign(env.priv, exp=int(time.time()) - 3600, email="user@example.com")
    assert access.verify_access_jwt(env.settings, token) is None


def test_wrong_audience_rejected(env):
    token = _sign(env.priv, aud="some-other-aud", email="user@example.com")
    assert access.verify_access_jwt(env.settings, token) is None


def test_wrong_issuer_rejected(env):
    token = _sign(env.priv, iss="https://evil.example", email="user@example.com")
    assert access.verify_access_jwt(env.settings, token) is None


def test_garbage_token_rejected(env):
    assert access.verify_access_jwt(env.settings, "not.a.jwt") is None


def test_unconfigured_sso_rejects_any_token(env):
    # Without an AUD tag, access_sso_configured is False and no token is accepted.
    unconfigured = Settings(cf_access_team_domain=_TEAM_DOMAIN, cf_access_aud="")
    token = _sign(env.priv, email="user@example.com")
    assert access.verify_access_jwt(unconfigured, token) is None
