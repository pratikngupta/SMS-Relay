"""Pin the in-process rows of the docs/security.md regression checklist.

Tunnel-shaped rows carry a CF-Ray header; dashboard/Host/rate-limit rows rely
on the pinned peer of the client/remote_client fixtures (TestClient defaults
are untrusted and would 403 for the wrong reason). SSRF refusal rows run
WITHOUT channel_recorder — the refusal must happen before any connect.
"""
import pytest

import main
from app import access

CSRF = {"x-sms-relay": "1"}
TUNNEL = {"CF-Ray": "tunnel123"}
SMS_BODY = {"sender": "+15551234567", "message": "hi", "timestamp": 1710000000000}
HB_BODY = {"type": "heartbeat", "device_name": "P", "battery_level": 90, "latency_ms": 1,
           "timestamp": 1710000000000}


def test_no_auth_401(client):
    assert client.post("/api/sms", json=SMS_BODY).status_code == 401
    assert client.post("/api/heartbeat", json=HB_BODY).status_code == 401


def test_no_auth_fail_closed_without_tokens(client, monkeypatch):
    # Ingestion is fail-closed: with no token configured, even a Bearer is refused.
    monkeypatch.setattr(main.settings, "api_token", "")
    response = client.post("/api/sms", json=SMS_BODY, headers={"Authorization": "Bearer tokA"})
    assert response.status_code == 401


def test_wrong_token_403(client):
    response = client.post("/api/sms", json=SMS_BODY, headers={"Authorization": "Bearer wrong"})
    assert response.status_code == 403


def test_multiple_tokens(client):
    response = client.post("/api/sms", json={**SMS_BODY, "sender": "+15550001111"},
                           headers={"Authorization": "Bearer tokB"})
    assert response.status_code == 201


def test_cf_service_token_201(client, monkeypatch):
    monkeypatch.setattr(main.settings, "cf_access_client_id", "cid")
    monkeypatch.setattr(main.settings, "cf_access_client_secret", "csec")
    response = client.post("/api/sms", json=SMS_BODY,
                           headers={"cf-access-client-id": "cid", "cf-access-client-secret": "csec"})
    assert response.status_code == 201


def test_garbage_jwt_401(client):
    response = client.post("/api/sms", json=SMS_BODY,
                           headers={access.ACCESS_JWT_HEADER: "garbage.token.value"})
    assert response.status_code == 401


def test_ingestion_with_cf_headers_201(client):
    headers = {"Authorization": "Bearer tokA", **TUNNEL, "cf-connecting-ip": "203.0.113.7"}
    assert client.post("/api/sms", json=SMS_BODY, headers=headers).status_code == 201
    hb = {**HB_BODY, "device_name": "Tunneled"}
    assert client.post("/api/sms", json=hb, headers=headers).status_code == 201


def test_phone_token_dashboard_403(client, monkeypatch):
    headers = {"Authorization": "Bearer tokA", **TUNNEL}
    # Tunnel dashboard off by default → blocked before any token is considered.
    assert client.get("/dashboard/api/messages", headers=headers).status_code == 403
    # Even with the tunnel dashboard enabled, a phone token is never a dashboard credential.
    monkeypatch.setattr(main.settings, "allow_tunnel_dashboard", True)
    assert client.get("/dashboard/api/messages", headers=headers).status_code == 401


def test_dashboard_write_requires_header(client):
    assert client.put("/dashboard/api/settings", json={}).status_code == 403
    assert client.post("/dashboard/api/watch-rules",
                       json={"name": "r", "metric": "battery"}).status_code == 403


@pytest.mark.parametrize("host", ["attacker.example", "not-my-machine.local"])
def test_untrusted_host_403(client, host):
    response = client.get("/dashboard/api/messages", headers={"Host": host})
    assert response.status_code == 403
    assert "Untrusted Host" in response.json()["detail"]


def test_localhost_host_200(client):
    # Docker healthcheck shape: Host localhost must work on the public health route.
    assert client.get("/api/health", headers={"Host": "localhost:8000"}).status_code == 200


def test_health_tunnel_no_telemetry(client):
    response = client.get("/api/health", headers=TUNNEL)
    assert response.status_code == 200
    # Tunnel callers without dashboard access learn only whether the gateway is up.
    assert set(response.json()) == {"status"}


def test_tunnel_dashboard_blocked(client):
    assert client.get("/dashboard/api/messages", headers=TUNNEL).status_code == 403


def test_rate_limit_429(remote_client):
    limit = main.settings.rate_limit_per_minute
    codes = [remote_client.post("/api/sms", json=SMS_BODY,
                                headers={"Authorization": "Bearer wrong"}).status_code
             for _ in range(limit + 1)]
    assert codes[:limit] == [403] * limit
    assert codes[limit] == 429
    # Rotating X-Forwarded-For cannot reset the limit: keyed on the real TCP peer.
    again = remote_client.post("/api/sms", json=SMS_BODY,
                               headers={"Authorization": "Bearer wrong", "X-Forwarded-For": "8.8.8.8"})
    assert again.status_code == 429


def test_admin_login_flow(client, monkeypatch):
    assert client.post("/dashboard/api/login", json={"token": "nope"}, headers=CSRF).status_code == 401
    ok = client.post("/dashboard/api/login", json={"token": "admtest"}, headers=CSRF)
    assert ok.status_code == 200
    assert ok.json()["ok"] is True
    assert access.SESSION_COOKIE in client.cookies
    # The cookie signs the caller in over the tunnel without sending any token header.
    monkeypatch.setattr(main.settings, "allow_tunnel_dashboard", True)
    assert client.get("/dashboard/api/me", headers=TUNNEL).status_code == 200


def test_category_param_sql_injection_422(client):
    response = client.get("/dashboard/api/messages", params={"category": "spam' OR 1=1--"})
    assert response.status_code == 422


def test_channel_http_url_422(client):
    response = client.post("/dashboard/api/channels",
                           json={"name": "evil", "type": "webhook",
                                 "config": {"url": "http://example.com/hook"}},
                           headers=CSRF)
    assert response.status_code == 422


def test_channel_test_ssrf_metadata_blocked(client):
    # No channel_recorder: the refusal must happen before any connect.
    response = client.post("/dashboard/api/channels/test",
                           json={"name": "evil", "type": "webhook",
                                 "config": {"url": "https://169.254.169.254/latest/meta-data/"}},
                           headers=CSRF)
    assert response.status_code == 400
    assert "Blocked" in response.json()["message"]


def test_channel_test_loopback_blocked_even_with_lan(client, monkeypatch):
    monkeypatch.setattr(main.settings, "allow_lan_outbound", True)
    response = client.post("/dashboard/api/channels/test",
                           json={"name": "local", "type": "webhook",
                                 "config": {"url": "https://127.0.0.1/h"}},
                           headers=CSRF)
    assert response.status_code == 400
    assert "Blocked" in response.json()["message"]


def test_watch_rule_limit_409(client):
    for i in range(main.MAX_WATCH_RULES):
        response = client.post("/dashboard/api/watch-rules",
                               json={"name": f"r{i}", "metric": "battery", "threshold": 20},
                               headers=CSRF)
        assert response.status_code == 201
    response = client.post("/dashboard/api/watch-rules",
                           json={"name": "overflow", "metric": "battery", "threshold": 20},
                           headers=CSRF)
    assert response.status_code == 409


@pytest.mark.parametrize("raw", [
    b'{"name":"r","metric":"battery","threshold":Infinity}',
    b'{"name":"r","metric":"battery","threshold":150}',
    b'{"name":"r","metric":"battery","threshold":-5}',
])
def test_watch_rule_threshold_422(client, raw):
    response = client.post("/dashboard/api/watch-rules", content=raw,
                           headers={**CSRF, "Content-Type": "application/json"})
    assert response.status_code == 422
