"""Pytest harness: every test runs inside a temp workspace, never the real repo.

Module-level setup runs before pytest collects test modules, so the workspace
copy of ``main`` is already in ``sys.modules`` when a test module does its own
top-level ``import main``. Order matters: chdir + sys.path surgery must happen
before the import, because ``main.py`` mounts ``static/`` from the CWD and
builds ``Settings()`` from the CWD's environment at import time.
"""
import ipaddress
import os
import shutil
import socket
import sys
import tempfile
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

REPO_ROOT = Path(__file__).resolve().parent.parent
WORKSPACE = Path(tempfile.mkdtemp(prefix="sms-relay-tests-"))

# Safety invariants (docs/superpowers/specs/2026-12-11-pytest-suite-design.md):
# the workspace must not be the repo, and must not hold real settings.
assert WORKSPACE != REPO_ROOT
assert not (WORKSPACE / ".sms-relay-settings.json").exists()

shutil.copy2(REPO_ROOT / "main.py", WORKSPACE / "main.py")
for _name in ("app", "static"):
    shutil.copytree(REPO_ROOT / _name, WORKSPACE / _name)

# Env before import: Settings() reads SMS_*-prefixed env vars; there is no
# .env in the workspace. The values are test doubles — fake credentials that
# can never be real — grouped here so secret scanners don't misread per-line
# env assignments. Per-test db_path overrides happen in the fixtures.
_TEST_ENV = {
    "SMS_API_TOKEN": "tokA,tokB",
    "SMS_ADMIN_TOKEN": "admtest",
    "SMS_ACCESS_TEAM_DOMAIN": "test.cloudflareaccess.com",
    "SMS_DB_PATH": str(WORKSPACE / "default.db"),
}
os.environ.update(_TEST_ENV)

_ORIG_CWD = os.getcwd()
_ORIG_SYS_PATH = list(sys.path)
os.chdir(WORKSPACE)
# `python -m pytest` puts the CWD (repo root) on sys.path at startup; drop any
# entry resolving to the repo so nothing can rebind main/app to the real code.
sys.path[:] = [p for p in sys.path if Path(p or _ORIG_CWD).resolve() != REPO_ROOT]
sys.path.insert(0, str(WORKSPACE))

import main  # noqa: E402  — workspace copy; cached for every test module
from app import database as db  # noqa: E402


@pytest.fixture(scope="session", autouse=True)
def _workspace_cleanup():
    """Restore process state and remove the workspace even when tests fail."""
    yield
    sys.path[:] = _ORIG_SYS_PATH
    os.chdir(_ORIG_CWD)
    shutil.rmtree(WORKSPACE, ignore_errors=True)


# ---------------------------------------------------------------- network guard

_LOOPBACK_NETS = (ipaddress.ip_network("127.0.0.0/8"), ipaddress.ip_network("::1/128"))


def _is_loopback_literal(host: str) -> bool:
    try:
        ip = ipaddress.ip_address(host)
    except ValueError:
        return False  # the guard never resolves hostnames; anything named is blocked
    return any(ip in net for net in _LOOPBACK_NETS)


def _check_address(address) -> None:
    if isinstance(address, (str, bytes)):  # AF_UNIX path: local by definition
        return
    if isinstance(address, tuple) and address and _is_loopback_literal(str(address[0])):
        return
    raise AssertionError(f"no_network guard: blocked outbound connect to {address!r}")


@pytest.fixture(autouse=True)
def no_network():
    """No test may open a non-loopback socket (spec safety invariant 2)."""
    orig_connect = socket.socket.connect
    orig_connect_ex = socket.socket.connect_ex

    def connect(self, address):
        _check_address(address)
        return orig_connect(self, address)

    def connect_ex(self, address):
        _check_address(address)
        return orig_connect_ex(self, address)

    socket.socket.connect = connect
    socket.socket.connect_ex = connect_ex
    try:
        yield
    finally:
        socket.socket.connect = orig_connect
        socket.socket.connect_ex = orig_connect_ex


# ---------------------------------------------------------------- app fixtures

LOCAL_PEER = ("127.0.0.1", 55555)
REMOTE_PEER = ("203.0.113.9", 55555)
# Trusted Host for is_trusted_lan_host (a local IP is always accepted).
BASE_URL = "http://127.0.0.1:8000"


def _fresh_app(tmp_path, monkeypatch) -> None:
    """Per-test DB + cleared rate limiter (spec: fresh database per test)."""
    monkeypatch.setattr(main.settings, "db_path", str(tmp_path / "test.db"))
    db.init_db(main.settings)
    main.rate_limiter.requests.clear()


@pytest.fixture()
def client(tmp_path, monkeypatch):
    """Trusted local peer, trusted Host, NO lifespan (no monitor task)."""
    _fresh_app(tmp_path, monkeypatch)
    with TestClient(main.app, base_url=BASE_URL, client=LOCAL_PEER) as c:
        yield c


@pytest.fixture()
def lifespan_client(tmp_path, monkeypatch):
    """Same as client but runs startup/shutdown (broker binding, monitor task)."""
    _fresh_app(tmp_path, monkeypatch)
    with TestClient(main.app, base_url=BASE_URL, client=LOCAL_PEER) as c:
        yield c


@pytest.fixture()
def remote_client(tmp_path, monkeypatch):
    """Untrusted peer — for rate-limit rows keyed on the real TCP peer."""
    _fresh_app(tmp_path, monkeypatch)
    with TestClient(main.app, base_url=BASE_URL, client=REMOTE_PEER) as c:
        yield c


@pytest.fixture()
def channel_recorder(monkeypatch):
    """Record channel sends instead of delivering them (opt-in).

    Patches the module-level functions ``channels.send`` resolves at call
    time: every non-email sender funnels through ``_http``, email through
    ``send_email`` (routing.py calls ``channel_senders.send``, so attribute
    patches apply). Tests asserting SSRF *refusals* must NOT use this fixture
    — refusal happens before any send.
    """
    from app import channels

    calls: list[dict] = []

    def fake_http(url: str, data: bytes, headers: dict, settings) -> None:
        calls.append({"kind": "http", "url": url, "data": data, "headers": dict(headers)})

    def fake_send_email(settings, recipients_text: str, n, cc=None, bcc=None) -> None:
        calls.append(
            {"kind": "email", "to": recipients_text, "cc": cc, "bcc": bcc,
             "title": n.title, "body": n.body}
        )

    monkeypatch.setattr(channels, "_http", fake_http)
    monkeypatch.setattr(channels, "send_email", fake_send_email)
    return calls


@pytest.fixture()
def seed_sms(client):
    """POST the exact companion-app SMS payload (docs/companion_app_protocol.md)."""

    def _seed(sender: str = "+15551234567", message: str = "Your code is 123456",
              timestamp: int = 1710000000000, **extra):
        payload = {"sender": sender, "message": message, "timestamp": timestamp, **extra}
        return client.post("/api/sms", json=payload,
                           headers={"Authorization": "Bearer tokA"})

    return _seed


@pytest.fixture()
def seed_heartbeat(client):
    """POST the exact companion-app heartbeat payload (to /api/sms by default)."""

    def _seed(device_name: str = "Test Pixel", url: str = "/api/sms", **extra):
        payload = {
            "type": "heartbeat",
            "device_name": device_name,
            "device_type": "Android",
            "android_version": "Android 14 (API 34)",
            "battery_level": 92,
            "is_charging": True,
            "charge_type": "AC Wall Charger",
            "battery_temp_c": 31.5,
            "network_connection_mode": "Wi-Fi",
            "signal_status": "Connected",
            "ip_address": "192.168.1.145",
            "uptime_hours": 48.2,
            "free_storage_gb": 34.5,
            "service_enabled": True,
            "total_received": 142,
            "total_forwarded": 140,
            "total_failed": 2,
            "latency_ms": 38,
            "timestamp": 1710000000000,
            "sent_at_ms": 1710000000000,
            **extra,
        }
        return client.post(url, json=payload,
                           headers={"Authorization": "Bearer tokA"})

    return _seed
