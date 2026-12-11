"""Pin rule routing, matchers, dispatch bookkeeping and the ReDoS/DB-path guards.

Routing decisions are exercised both through the API (rule saving, validation
refusals) and directly against app/routing.py (matchers, resolve/dispatch).
Tests that touch the database depend on ``client`` (which points
``main.settings.db_path`` at a fresh per-test DB); tests that would deliver to
a real channel also take the opt-in ``channel_recorder`` so no send reaches the
network. Pure matcher/guard tests need no fixture.
"""
import os
from pathlib import Path

import pytest

import main
from app import channels, routing
from app import database as db
from app.config import validate_db_path

CSRF = {"x-sms-relay": "1"}


def _channel(name="chan", type="webhook", url="https://example.com/hook", enabled=True, is_default=True):
    config = {"url": url} if type == "webhook" else {}
    return db.save_channel(main.settings, {
        "name": name, "type": type, "config": config,
        "enabled": enabled, "is_default": is_default, "alerts": True,
    })


def _rule(name="rule", channel_ids=None, action="forward", **kw):
    data = {"name": name, "enabled": True, "match_sender": "", "match_body": "",
            "match_device": "", "otp_only": False, "action": action,
            "channel_ids": channel_ids or [], **kw}
    return db.save_rule(main.settings, data)


def _message(message_id=1, sender="+15551234567", message="hello there", **kw):
    return {"id": message_id, "sender": sender, "message": message,
            "device_name": None, "category": "other", **kw}


def test_first_match_wins(client):
    c1 = _channel("first", url="https://first.example/hook")
    c2 = _channel("second", url="https://second.example/hook")
    _rule("rule-one", channel_ids=[str(c1)], match_body="code")
    _rule("rule-two", channel_ids=[str(c2)], match_body="code")
    decision = routing.resolve_destinations(main.settings, "+1", "Your code is 1234", None)
    assert decision["rule"]["name"] == "rule-one"
    assert decision["channel_ids"] == [str(c1)]


def test_drop_archives_without_forwarding(client, channel_recorder):
    _channel("should-not-fire")
    _rule("archive", action="drop", match_sender="+15559998888")
    routing.dispatch_message(main.settings, _message(sender="+15559998888"))
    assert channel_recorder == []  # drop archives; nothing is delivered
    with db.connect(main.settings) as conn:
        skipped = conn.execute(
            "SELECT event FROM logs WHERE event = 'Forwarding skipped'").fetchone()
    assert skipped is not None


def test_no_rule_default_destinations(client, monkeypatch):
    c1 = _channel("default-a", is_default=True)
    _channel("non-default", is_default=False)
    _channel("disabled-default", is_default=True, enabled=False)
    decision = routing.resolve_destinations(main.settings, "+1", "hello", None)
    assert decision["rule"] is None
    # Built-in email is absent until configured; disabled and non-default channels skipped.
    assert decision["channel_ids"] == [str(c1)]
    monkeypatch.setattr(main.settings, "forwarding_email", "owner@example.com")
    monkeypatch.setattr(main.settings, "smtp_host", "smtp.example.com")
    decision = routing.resolve_destinations(main.settings, "+1", "hello", None)
    assert decision["channel_ids"] == [routing.BUILTIN_EMAIL_ID, str(c1)]


def test_matches_text_substring_and_regex():
    assert routing.matches_text("bank, alert", "go to your BANK app")
    assert not routing.matches_text("bank", "nothing here")
    assert routing.matches_text("/\\d{6}/", "code 123456 now")
    # A catastrophic pattern is skipped at match time, never run against the body.
    assert not routing.matches_text("/(a+)+$/", "a" * 40 + "!")


def test_rule_matchers():
    base = {"id": 1, "name": "r", "enabled": True, "match_sender": "", "match_body": "",
            "match_device": "", "otp_only": False, "match_category": "",
            "action": "forward", "channel_ids": []}

    def rule(**kw):
        return {**base, **kw}

    # Sender: comma-separated alternatives, case-insensitive, and /regex/.
    assert routing.rule_matches(rule(match_sender="+1111, +2222"), "+2222", "x", None, None)
    assert not routing.rule_matches(rule(match_sender="+1111"), "+3333", "x", None, None)
    assert routing.rule_matches(rule(match_sender="/^\\+44/"), "+441234", "x", None, None)
    # Device: case-insensitive list.
    assert routing.rule_matches(rule(match_device="Pixel, Galaxy"), "+1", "x", "galaxy", None)
    assert not routing.rule_matches(rule(match_device="Pixel"), "+1", "x", "iphone", None)
    # Category: exact match against the stored category.
    assert routing.rule_matches(rule(match_category="important-otp"), "+1", "x", None, None, "important-otp")
    assert not routing.rule_matches(rule(match_category="important-otp"), "+1", "x", None, None, "spam")
    # OTP-only gates on a detected code.
    assert routing.rule_matches(rule(otp_only=True), "+1", "code 1234", None, "1234")
    assert not routing.rule_matches(rule(otp_only=True), "+1", "hello", None, None)
    # A disabled rule never matches.
    assert not routing.rule_matches(rule(enabled=False), "+1", "x", None, None)


def test_resolve_channels_filters_and_builtin(client, monkeypatch):
    c1 = _channel("a")
    disabled = _channel("b", enabled=False)
    monkeypatch.setattr(main.settings, "forwarding_email", "owner@example.com")
    monkeypatch.setattr(main.settings, "smtp_host", "smtp.example.com")
    # Batching + built-in: many ids resolve in one pass; email is appended when configured.
    resolved = routing.resolve_channels(
        main.settings, [str(c1), routing.BUILTIN_EMAIL_ID])
    assert [c["name"] for c in resolved] == ["a", "Email (Settings)"]
    # Disabled-skip: a disabled channel id is filtered out even when explicitly requested.
    resolved = routing.resolve_channels(main.settings, [str(c1), str(disabled)])
    assert [c["name"] for c in resolved] == ["a"]


def test_dispatch_records_deliveries_and_logs(client, channel_recorder, monkeypatch):
    events = []
    monkeypatch.setattr(routing.broker, "publish", lambda event, data=None: events.append((event, data)))
    monkeypatch.setattr(main.settings, "forwarding_email", "owner@example.com")
    monkeypatch.setattr(main.settings, "smtp_host", "smtp.example.com")
    routing.dispatch_message(main.settings, _message(message_id=7))
    # No rules → default destinations → the configured built-in email.
    assert len(channel_recorder) == 1
    assert channel_recorder[0]["kind"] == "email"
    assert channel_recorder[0]["to"] == "owner@example.com"
    with db.connect(main.settings) as conn:
        delivery = conn.execute(
            "SELECT channel, status FROM deliveries WHERE message_id = 7").fetchone()
        log = conn.execute(
            "SELECT event FROM logs WHERE event = 'Message forwarded'").fetchone()
    assert delivery["channel"] == "Email (Settings)"
    assert delivery["status"] == "sent"
    assert log is not None
    # record_log also publishes a "log" event; pick out the delivery one.
    delivery_events = [data for event, data in events if event == "delivery"]
    assert delivery_events and delivery_events[0]["message_id"] == 7
    assert delivery_events[0]["status"] == "sent"


def test_dispatch_failure_isolated(client, monkeypatch):
    # One channel raising must never stop the others: channels.send converts
    # the exception to (False, error) and dispatch keeps going.
    calls = []

    def flaky_http(url, data, headers, settings):
        if "bad.example" in url:
            raise RuntimeError("boom")
        calls.append(url)

    monkeypatch.setattr(channels, "_http", flaky_http)
    bad = _channel("bad", url="https://bad.example/hook")
    good = _channel("good", url="https://good.example/hook")
    _rule("both", channel_ids=[str(bad), str(good)], match_body="hello")
    routing.dispatch_message(main.settings, _message(message_id=9))
    assert calls == ["https://good.example/hook"]
    with db.connect(main.settings) as conn:
        rows = conn.execute(
            "SELECT channel, status FROM deliveries WHERE message_id = 9 ORDER BY id").fetchall()
    statuses = {r["channel"]: r["status"] for r in rows}
    assert statuses == {"bad": "failed", "good": "sent"}


def test_dispatch_dedupes_channel_ids(client, channel_recorder):
    c1 = _channel("once")
    _rule("dup", channel_ids=[str(c1), str(c1)], match_body="hello")
    routing.dispatch_message(main.settings, _message(message_id=11))
    with db.connect(main.settings) as conn:
        deliveries = conn.execute(
            "SELECT COUNT(*) FROM deliveries WHERE message_id = 11").fetchone()[0]
    assert deliveries == 1


def test_catastrophic_pattern_heuristic():
    assert routing.is_catastrophic_pattern("(a+)+")
    assert routing.is_catastrophic_pattern("(a+)+$")
    assert not routing.is_catastrophic_pattern("hello world")
    # The heuristic misses some families — that is what the probe backstop is for.
    assert not routing.is_catastrophic_pattern("(a|aa)+")


def test_pattern_probe_refuses_slow():
    # The probe runs the pattern against a worst-case input in a killable subprocess.
    assert routing.pattern_is_too_slow("(a+)+") is True
    assert routing.pattern_is_too_slow("hello") is False


def test_rule_catastrophic_pattern_422(client):
    response = client.post("/dashboard/api/rules",
                           json={"name": "evil", "match_body": "/(a+)+$/", "action": "drop"},
                           headers=CSRF)
    assert response.status_code == 422


def test_rule_valid_regex_saved(client):
    response = client.post("/dashboard/api/rules",
                           json={"name": "ok", "match_body": "/code \\d{4}/", "action": "drop"},
                           headers=CSRF)
    assert response.status_code == 201


def test_validate_db_path_confinement():
    with pytest.raises(ValueError):
        validate_db_path("../other.db")
    with pytest.raises(ValueError):
        validate_db_path("/etc/evil.db")
    with pytest.raises(ValueError):
        validate_db_path("")
    # Inside the relay's working directory (tests run with CWD = temp workspace): accepted, returned as given.
    assert validate_db_path("inside.db") == "inside.db"
    absolute = str(Path(os.getcwd()) / "sub" / "db.sqlite")
    assert validate_db_path(absolute) == absolute
