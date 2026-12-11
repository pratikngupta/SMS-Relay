"""Pin phone watch: evaluate() per metric and check_watch_rules()' alert state
machine. evaluate() is a pure function; check_watch_rules() needs the DB (a
fresh per-test database via ``client``) and the opt-in ``channel_recorder`` so
alert sends are recorded, never delivered.

Contract pinned from the design inventory: numeric thresholds, the battery
charging exemption, flag metrics, fire-on-transition, repeat throttling by
repeat_minutes, recovery alerts, no re-fire while tripped, and state persisted
in watch_state.
"""
import pytest

import main
from app import database as db
from app import watch

DEVICE = "Pixel"


def _watch_rule(name="battery low", metric="battery", operator="below", threshold=20,
                device=None, channels=None, repeat_minutes=0, notify_recovery=True,
                require_not_charging=False, enabled=True):
    return db.save_watch_rule(main.settings, {
        "name": name, "device": device, "metric": metric, "operator": operator,
        "threshold": threshold, "require_not_charging": require_not_charging,
        "channels": channels or [], "repeat_minutes": repeat_minutes,
        "notify_recovery": notify_recovery, "enabled": enabled,
    })


def _alert_channel():
    return db.save_channel(main.settings, {
        "name": "alerts", "type": "webhook", "config": {"url": "https://alerts.example/hook"},
        "enabled": True, "is_default": False, "alerts": True,
    })


def _heartbeat(battery_level=50, is_charging=False, battery_temp_c=30.0,
               free_storage_gb=10.0, latency_ms=100, total_failed=0, uptime_hours=10.0,
               signal_status="Connected", service_enabled=True):
    return {"battery_level": battery_level, "is_charging": is_charging,
            "battery_temp_c": battery_temp_c, "free_storage_gb": free_storage_gb,
            "latency_ms": latency_ms, "total_failed": total_failed,
            "uptime_hours": uptime_hours, "signal_status": signal_status,
            "service_enabled": service_enabled}


def _watch_state(rule_id, device=DEVICE):
    with db.connect(main.settings) as conn:
        row = conn.execute(
            "SELECT tripped, value, last_fired_ts FROM watch_state WHERE rule_id = ? AND device = ?",
            (rule_id, device)).fetchone()
    return dict(row) if row else None


# ---------------------------------------------------------------- evaluate (pure)

@pytest.mark.parametrize("metric,operator,threshold,payload,expected", [
    ("battery", "below", 20, {"battery_level": 15}, (True, 15.0)),
    ("battery", "below", 20, {"battery_level": 25}, (False, 25.0)),
    ("battery_temp", "above", 42, {"battery_temp_c": 45}, (True, 45.0)),
    ("battery_temp", "above", 42, {"battery_temp_c": 40}, (False, 40.0)),
    ("free_storage", "below", 2, {"free_storage_gb": 1}, (True, 1.0)),
    ("latency", "above", 1000, {"latency_ms": 1500}, (True, 1500.0)),
    ("failed", "above", 5, {"total_failed": 9}, (True, 9.0)),
])
def test_evaluate_numeric(metric, operator, threshold, payload, expected):
    rule = {"metric": metric, "operator": operator, "threshold": threshold}
    assert watch.evaluate(rule, payload) == expected


def test_evaluate_missing_value_is_not_tripped():
    rule = {"metric": "battery", "operator": "below", "threshold": 20}
    assert watch.evaluate(rule, {}) == (False, None)


def test_evaluate_battery_charging_exemption():
    rule = {"metric": "battery", "operator": "below", "threshold": 20, "require_not_charging": True}
    # Charging exempts a low battery; not charging trips it.
    assert watch.evaluate(rule, {"battery_level": 15, "is_charging": True}) == (False, 15.0)
    assert watch.evaluate(rule, {"battery_level": 15, "is_charging": False}) == (True, 15.0)


@pytest.mark.parametrize("metric,payload,tripped", [
    ("signal", {"signal_status": "No signal"}, True),
    ("signal", {"signal_status": "Connected"}, False),
    ("forwarding", {"service_enabled": False}, True),
    ("forwarding", {"service_enabled": True}, False),
    ("charging", {"is_charging": False}, True),
    ("charging", {"is_charging": True}, False),
])
def test_evaluate_flag_metrics(metric, payload, tripped):
    rule = {"metric": metric, "operator": "below", "threshold": 0}
    assert watch.evaluate(rule, payload)[0] == tripped


# ---------------------------------------------------------------- check_watch_rules (state machine)

def test_fires_on_transition(client, channel_recorder):
    ch = _alert_channel()
    rid = _watch_rule(channels=[str(ch)])
    fired = watch.check_watch_rules(main.settings, DEVICE, _heartbeat(battery_level=15))
    assert len(fired) == 1
    assert fired[0]["name"] == "battery low"
    assert len(channel_recorder) == 1  # the alert was sent
    state = _watch_state(rid)
    assert state is not None
    assert state["tripped"] == 1
    assert state["value"] == 15.0
    assert state["last_fired_ts"] is not None


def test_no_refire_while_tripped_without_repeat(client, channel_recorder):
    ch = _alert_channel()
    _watch_rule(channels=[str(ch)], repeat_minutes=0)
    hb = _heartbeat(battery_level=15)
    assert len(watch.check_watch_rules(main.settings, DEVICE, hb)) == 1
    assert watch.check_watch_rules(main.settings, DEVICE, hb) == []  # already tripped → silent
    assert len(channel_recorder) == 1


def test_repeat_throttled_by_repeat_minutes(client, channel_recorder):
    ch = _alert_channel()
    rid = _watch_rule(channels=[str(ch)], repeat_minutes=60)
    hb = _heartbeat(battery_level=15)
    assert len(watch.check_watch_rules(main.settings, DEVICE, hb)) == 1
    # Within the 60-minute repeat window → throttled.
    assert watch.check_watch_rules(main.settings, DEVICE, hb) == []
    assert len(channel_recorder) == 1
    # Age the last fire past the window → the next check fires again.
    with db.connect(main.settings) as conn:
        conn.execute("UPDATE watch_state SET last_fired_ts = last_fired_ts - 7200 WHERE rule_id = ?", (rid,))
    assert len(watch.check_watch_rules(main.settings, DEVICE, hb)) == 1
    assert len(channel_recorder) == 2


def test_recovery_alert_when_notify_recovery(client, channel_recorder):
    ch = _alert_channel()
    rid = _watch_rule(channels=[str(ch)], notify_recovery=True)
    watch.check_watch_rules(main.settings, DEVICE, _heartbeat(battery_level=15))  # trip
    assert len(channel_recorder) == 1
    cleared = watch.check_watch_rules(main.settings, DEVICE, _heartbeat(battery_level=50))
    assert cleared == []  # a recovery is not a new "fired" trip
    assert len(channel_recorder) == 2  # but the recovery alert was sent
    state = _watch_state(rid)
    assert state is not None
    assert state["tripped"] == 0


def test_no_recovery_alert_when_disabled(client, channel_recorder):
    ch = _alert_channel()
    rid = _watch_rule(channels=[str(ch)], notify_recovery=False)
    watch.check_watch_rules(main.settings, DEVICE, _heartbeat(battery_level=15))
    assert len(channel_recorder) == 1
    watch.check_watch_rules(main.settings, DEVICE, _heartbeat(battery_level=50))
    assert len(channel_recorder) == 1  # no recovery alert
    state = _watch_state(rid)
    assert state is not None
    assert state["tripped"] == 0  # state still cleared


def test_device_filter(client, channel_recorder):
    ch = _alert_channel()
    _watch_rule(channels=[str(ch)], device="Pixel")
    # A rule bound to "Pixel" does not fire for another phone.
    assert watch.check_watch_rules(main.settings, "Galaxy", _heartbeat(battery_level=15)) == []
    assert len(channel_recorder) == 0
    assert len(watch.check_watch_rules(main.settings, "Pixel", _heartbeat(battery_level=15))) == 1
