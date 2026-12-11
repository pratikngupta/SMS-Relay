"""Smoke tests: prove the harness isolates tests from the real repo and network.

These pin the safety invariants from
docs/superpowers/specs/2026-12-11-pytest-suite-design.md before any feature
test module builds on the fixtures.
"""
import socket

import pytest

import main
from app import database as db


def test_workspace_isolated(client, tmp_path):
    import conftest

    # `main` must be the workspace copy, and its DB must be the per-test file.
    assert main.__file__.startswith(str(conftest.WORKSPACE))
    assert not str(main.settings.db_path).startswith(str(conftest.REPO_ROOT))
    assert str(main.settings.db_path).startswith(str(tmp_path))


def test_health(client):
    response = client.get("/api/health")
    assert response.status_code == 200
    assert "status" in response.json()


def test_fresh_db_first(client, seed_sms):
    seed_sms(message="alpha")
    with db.connect(main.settings) as conn:
        assert conn.execute("SELECT COUNT(*) FROM messages").fetchone()[0] == 1


def test_fresh_db_second(client, seed_sms):
    seed_sms(message="beta")
    with db.connect(main.settings) as conn:
        assert conn.execute("SELECT COUNT(*) FROM messages").fetchone()[0] == 1


def test_rate_limiter_cleared(client):
    assert dict(main.rate_limiter.requests) == {}


def test_network_guard_fires():
    with pytest.raises(AssertionError):
        socket.create_connection(("1.1.1.1", 443), timeout=1)
