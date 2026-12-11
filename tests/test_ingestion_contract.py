"""Pin the companion-app ingestion contract (docs/companion_app_protocol.md).

The Android app is deployed separately and must never break: these tests
assert the exact request/response shapes, the validation limits, and the
forgery defenses the protocol doc promises. Payloads are copied verbatim
from the protocol doc.
"""
import asyncio

import pytest

import main
from app import database as db

AUTH = {"Authorization": "Bearer tokA"}


def _sms_payload(sender="+15551234567", message="Hello, this is the text of the incoming SMS message.", timestamp=1710000000000, **extra):
    payload = {"sender": sender, "message": message, "timestamp": timestamp}
    payload.update(extra)
    return payload


def _heartbeat_payload(**extra):
    payload = {"type": "heartbeat", "device_name": "Test Pixel", "device_type": "Android",
               "android_version": "Android 14 (API 34)", "battery_level": 92, "is_charging": True,
               "charge_type": "AC Wall Charger", "battery_temp_c": 31.5,
               "network_connection_mode": "Wi-Fi", "signal_status": "Connected",
               "ip_address": "192.168.1.145", "uptime_hours": 48.2, "free_storage_gb": 34.5,
               "service_enabled": True, "total_received": 142, "total_forwarded": 140,
               "total_failed": 2, "latency_ms": 38, "timestamp": 1710000000000,
               "sent_at_ms": 1710000000000}
    payload.update(extra)
    return payload


def test_sms_exact_payload(client, seed_sms):
    # Verbatim SMS payload from docs/companion_app_protocol.md.
    response = seed_sms(message="Hello, this is the text of the incoming SMS message.")
    assert response.status_code == 201
    body = response.json()
    assert body["status"] == "success"
    assert isinstance(body["id"], int)
    with db.connect(main.settings) as conn:
        row = conn.execute(
            "SELECT sender, message, device_name FROM messages WHERE id = ?", (body["id"],)
        ).fetchone()
    assert row["sender"] == "+15551234567"
    assert row["message"] == "Hello, this is the text of the incoming SMS message."
    # SMS rows from the app have device_name = NULL unless a device header is sent.
    assert row["device_name"] is None


def test_heartbeat_to_api_sms(client, seed_heartbeat):
    response = seed_heartbeat(url="/api/sms")
    assert response.status_code == 201
    assert response.json() == {"status": "success"}
    devices = db.list_devices(main.settings)
    assert len(devices) == 1
    assert devices[0]["name"] == "Test Pixel"


def test_heartbeat_to_api_heartbeat(client, seed_heartbeat):
    response = seed_heartbeat(url="/api/heartbeat")
    assert response.status_code == 200
    assert response.json() == {"status": "success"}
    assert len(db.list_devices(main.settings)) == 1


def test_unknown_extra_fields_ignored(client, seed_sms, seed_heartbeat):
    # The app can add fields safely: unknown keys never fail validation.
    assert seed_sms(future_field=1).status_code == 201
    assert seed_heartbeat(future_field=1, url="/api/sms").status_code == 201
    assert seed_heartbeat(future_field=1, url="/api/heartbeat").status_code == 200


@pytest.mark.parametrize("override", [
    {"sender": "x" * 65},
    {"sender": ""},
    {"message": "y" * 20001},
    {"message": ""},
    {"timestamp": 0},
    {"timestamp": -5},
])
def test_sms_validation_limits_422(client, override):
    response = client.post("/api/sms", json=_sms_payload(**override), headers=AUTH)
    assert response.status_code == 422


@pytest.mark.parametrize("override", [
    {"battery_level": 101},
    {"battery_level": -1},
    {"battery_temp_c": 201},
    {"battery_temp_c": -101},
    {"latency_ms": -1},
    {"timestamp": 0},
    {"device_name": ""},
    # Collapses to blank after _one_line → the validator refuses, not min_length.
    {"device_name": "\n"},
])
def test_heartbeat_validation_limits_422(client, override):
    response = client.post("/api/heartbeat", json=_heartbeat_payload(**override), headers=AUTH)
    assert response.status_code == 422


def test_nan_battery_temp_422_without_echo(client):
    # MEMORY.md lesson: NaN is not JSON-serializable; the custom 422 handler
    # must not echo the input or FastAPI's default handler would crash with a 500.
    raw = (b'{"type":"heartbeat","device_name":"P","battery_level":90,'
           b'"battery_temp_c":NaN,"latency_ms":1,"timestamp":1}')
    response = client.post(
        "/api/heartbeat", content=raw, headers={**AUTH, "Content-Type": "application/json"}
    )
    assert response.status_code == 422
    assert "NaN" not in response.text


def test_content_length_over_limit_413(client):
    limit = main.settings.max_payload_bytes
    response = client.post(
        "/api/sms", content=b"x" * (limit + 1),
        headers={**AUTH, "Content-Type": "application/json"},
    )
    assert response.status_code == 413


def test_chunked_over_limit_413_unit():
    """The streaming path (no Content-Length) via a direct middleware call."""
    from main import BodySizeLimitMiddleware

    limit = main.settings.max_payload_bytes
    sent = []

    async def inner(scope, receive, send):
        await receive()  # one oversized chunk trips the streaming guard

    async def send(message):
        sent.append(message)

    async def receive():
        return {"type": "http.request", "body": b"x" * (limit + 1), "more_body": False}

    scope = {"type": "http", "headers": []}  # no content-length → chunked path
    asyncio.run(BodySizeLimitMiddleware(inner)(scope, receive, send))
    assert sent and sent[0]["type"] == "http.response.start"
    assert sent[0]["status"] == 413


def test_device_name_newlines_collapsed(client, seed_heartbeat):
    response = seed_heartbeat(device_name="Pixel\nEVIL\r\nName", url="/api/heartbeat")
    assert response.status_code == 200
    devices = db.list_devices(main.settings)
    assert devices[0]["name"] == "Pixel EVIL Name"


def test_too_many_devices_409(client, seed_heartbeat):
    for i in range(main.MAX_TRACKED_DEVICES):
        response = seed_heartbeat(device_name=f"Phone-{i}", url="/api/heartbeat")
        assert response.status_code == 200
    response = seed_heartbeat(device_name="Phone-Overflow", url="/api/heartbeat")
    assert response.status_code == 409
    assert "Too many devices" in response.json()["detail"]
