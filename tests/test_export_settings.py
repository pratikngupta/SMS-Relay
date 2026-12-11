"""Pin CSV export, secret masking, and the settings-PUT keep-if-blank regression.

The PUT regression is the MEMORY.md "one of four secrets wiped" lesson: update_settings
must refill every blank secret field (api_token, admin_token, cf_access_client_secret,
smtp_password) from the current settings before save_settings runs. That test mutates
the main.settings singleton and writes .sms-relay-settings.json into the workspace CWD,
so a fixture snapshots every editable field and removes the file afterwards — nothing
leaks into later tests.
"""
import csv
import io
import time
from pathlib import Path

import pytest

import main
from app import database as db
from app.channels import masked_config
from app.config import EDITABLE_FIELDS, public_settings


def test_csv_safe_neutralizes_formula_injection():
    # Cells a spreadsheet would treat as a formula get a leading apostrophe.
    for dangerous in ("=SUM(A1)", "+1234", "-1234", "@cmd", "\tcmd", "\rcmd"):
        assert main._csv_safe(dangerous) == "'" + dangerous
    # Ordinary strings and non-strings pass through untouched.
    assert main._csv_safe("hello") == "hello"
    assert main._csv_safe("") == ""
    assert main._csv_safe(42) == 42
    assert main._csv_safe(None) is None


def test_export_csv_streams_and_honors_category(client):
    now_ms = int(time.time() * 1000)
    db.insert_message(main.settings, "+15550001111", "=CMD(evil)", now_ms, category="spam")
    db.insert_message(main.settings, "+15550002222", "Your code is 123456", now_ms, category="important-otp")

    full = client.get("/dashboard/api/messages/export.csv")
    assert full.status_code == 200
    assert full.headers["content-type"].startswith("text/csv")
    rows = list(csv.reader(io.StringIO(full.text)))
    assert rows[0] == ["id", "received_at", "sender", "device_name", "message",
                       "otp_code", "client_ip", "is_read", "category"]
    assert len(rows) == 3  # header + both messages
    # Key by category, not sender: a "+1…" phone number is itself neutralized by _csv_safe
    # (leading apostrophe), which is not what this test is about.
    by_category = {row[8]: row for row in rows[1:]}
    assert set(by_category) == {"spam", "important-otp"}
    # _csv_safe is wired into the export: the formula-looking message is neutralized and
    # the OTP message carries its extracted code.
    assert by_category["spam"][4] == "'=CMD(evil)"
    assert by_category["important-otp"][5] == "123456"

    spam_only = client.get("/dashboard/api/messages/export.csv", params={"category": "spam"})
    assert spam_only.status_code == 200
    spam_rows = list(csv.reader(io.StringIO(spam_only.text)))
    assert len(spam_rows) == 2  # header + the single spam message
    assert spam_rows[1][8] == "spam"


def test_public_settings_blanks_secrets_and_reports_flags(monkeypatch):
    # The test env supplies api_token/admin_token; reuse them as non-empty values for the
    # two secrets it leaves blank so every has_* flag is exercised without literals.
    monkeypatch.setattr(main.settings, "cf_access_client_secret", main.settings.api_token)
    monkeypatch.setattr(main.settings, "smtp_password", main.settings.admin_token)
    pub = public_settings(main.settings)
    # Every secret is blanked ...
    assert pub["api_token"] == ""
    assert pub["admin_token"] == ""
    assert pub["cf_access_client_secret"] == ""
    assert pub["smtp_password"] == ""
    # ... and reported as set, with counts.
    assert pub["has_api_token"] is True
    assert pub["api_token_count"] == 2
    assert pub["has_admin_token"] is True
    assert pub["has_cf_access_secret"] is True
    assert pub["has_smtp_password"] is True


def test_masked_config_blanks_secrets_and_reports_set():
    masked = masked_config("telegram", {"bot_token": "123:abc", "chat_id": "42"})
    assert masked["bot_token"] == ""          # secret blanked
    assert masked["chat_id"] == "42"          # non-secret kept
    assert masked["_set"] == ["bot_token"]    # reported as set
    # An unset secret is absent from _set (ntfy's token is optional).
    assert masked_config("ntfy", {"topic": "t"})["_set"] == []


@pytest.fixture
def preserved_settings(client):
    """Snapshot every editable settings field after the client fixture has pointed
    main.settings at a temp DB, then restore them and remove the workspace settings
    file so the PUT regression cannot leak into later tests."""
    snapshot = {name: getattr(main.settings, name) for name in EDITABLE_FIELDS}
    yield
    for name, value in snapshot.items():
        setattr(main.settings, name, value)
    Path(".sms-relay-settings.json").unlink(missing_ok=True)


def test_settings_put_keeps_blank_secrets(client, preserved_settings, monkeypatch):
    # Reuse env-backed values so no credential literal appears; the two secrets the test
    # env leaves blank get non-empty values so "keep if blank" has something to preserve.
    monkeypatch.setattr(main.settings, "cf_access_client_secret", main.settings.api_token)
    monkeypatch.setattr(main.settings, "smtp_password", main.settings.admin_token)
    field_names = ("api_token", "admin_token", "cf_access_client_secret", "smtp_password")
    before = {name: getattr(main.settings, name) for name in field_names}

    resp = client.put(
        "/dashboard/api/settings",
        # Secrets are omitted (blank) on purpose; db_path must sit inside the CWD.
        json={"db_path": "settings-put.db", "host": "127.0.0.1", "port": 8000, "log_level": "INFO"},
        headers={"x-sms-relay": "1"},
    )
    assert resp.status_code == 200
    # All four secrets survive the blank-field save (the MEMORY.md regression).
    after = {name: getattr(main.settings, name) for name in field_names}
    assert after == before
    # The response still blanks them and reports they are set.
    body = resp.json()
    assert all(body[name] == "" for name in field_names)
    assert body["has_api_token"] is True and body["api_token_count"] == 2
    assert body["has_admin_token"] is True
    assert body["has_cf_access_secret"] is True and body["has_smtp_password"] is True
