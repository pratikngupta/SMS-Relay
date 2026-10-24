"""Phone watch: notifications driven by the heartbeat ("health") a phone reports.

A watch rule is a plain-language condition on one heartbeat field, checked every time that
phone checks in. Alerts fire when a condition changes from OK to tripped, optionally repeat
while it stays tripped, and can report a recovery when it clears.
"""

import logging
import time

from .config import Settings
from .database import list_channels, list_watch_rules, record_log, set_watch_states
from .events import broker
from .routing import resolve_channels, send_to_channel
from . import channels as channel_senders

logger = logging.getLogger("sms_gateway")


def list_join(items: list[str]) -> str:
    if len(items) <= 1:
        return items[0] if items else ""
    return f"{', '.join(items[:-1])} and {items[-1]}"


def number_text(value) -> str:
    """20.0 reads as 20; 45.5 stays 45.5."""
    number = float(value)
    return str(int(number)) if number.is_integer() else f"{number:g}"


WATCH_METRICS = {
    "battery": {"label": "Battery level", "unit": "%", "numeric": True, "min": 0, "max": 100, "allow_charging_option": True},
    "battery_temp": {"label": "Battery temperature", "unit": "°C", "numeric": True, "min": -20, "max": 90},
    "free_storage": {"label": "Free storage on the phone", "unit": "GB", "numeric": True, "min": 0, "max": 512},
    "latency": {"label": "Time to reach the relay", "unit": "ms", "numeric": True, "min": 0, "max": 60000},
    "failed": {"label": "Messages the app could not forward", "unit": "", "numeric": True, "min": 0, "max": 10000},
    "uptime": {"label": "How long the phone has been running", "unit": "hours", "numeric": True, "min": 0, "max": 10000},
    "signal": {"label": "Network signal", "numeric": False, "flag": "No signal", "flag_key": "signal_status", "good": "Connected"},
    "forwarding": {"label": "Forwarding in the app", "numeric": False, "flag": "Paused in the app", "flag_key": "service_enabled", "good": True},
    "charging": {"label": "Charging", "numeric": False, "flag": "Not charging", "flag_key": "is_charging", "good": True},
}

PRESETS = [
    {"name": "Battery low", "metric": "battery", "operator": "below", "threshold": 20, "require_not_charging": True},
    {"name": "Battery hot", "metric": "battery_temp", "operator": "above", "threshold": 42},
    {"name": "Storage running out", "metric": "free_storage", "operator": "below", "threshold": 2},
    {"name": "Forwarding paused", "metric": "forwarding", "operator": "below", "threshold": 0},
    {"name": "No signal", "metric": "signal", "operator": "below", "threshold": 0},
    {"name": "Slow to reach the relay", "metric": "latency", "operator": "above", "threshold": 1000},
]

VALUE_KEYS = {
    "battery": "battery_level",
    "battery_temp": "battery_temp_c",
    "free_storage": "free_storage_gb",
    "latency": "latency_ms",
    "failed": "total_failed",
    "uptime": "uptime_hours",
}


def evaluate(rule: dict, payload: dict) -> tuple[bool, float | None]:
    """Is this rule tripped by this heartbeat? Returns (tripped, current value)."""
    metric = rule["metric"]
    if metric in VALUE_KEYS:
        value = payload.get(VALUE_KEYS[metric])
        if value is None:
            return False, None
        tripped = value < rule["threshold"] if rule["operator"] == "below" else value > rule["threshold"]
        # A low battery is only worth hearing about when nothing is charging it
        if metric == "battery" and rule.get("require_not_charging") and payload.get("is_charging"):
            tripped = False
        return tripped, float(value)

    spec = WATCH_METRICS[metric]
    current = payload.get(spec["flag_key"])
    good = spec["good"]
    if metric == "signal":
        return str(current or "").lower() != str(good).lower(), current
    return bool(current) != bool(good), current


def describe_rule(rule: dict, settings: Settings | None = None, channels: list[dict] | None = None) -> str:
    """A sentence a person can read and trust: what triggers it, and who gets told."""
    spec = WATCH_METRICS[rule["metric"]]
    phone = rule["device"] or "any phone"
    if rule["metric"] in VALUE_KEYS:
        word = "drops below" if rule["operator"] == "below" else "goes above"
        unit = spec["unit"]
        condition = f"{spec['label']} {word} {number_text(rule['threshold'])}{unit}"
        if rule["metric"] == "battery" and rule.get("require_not_charging"):
            condition += " while it is not charging"
    else:
        condition = spec["flag"]
    if not rule["channels"]:
        target = "only the activity log"
    elif settings is None:
        target = ", ".join(rule["channels"])
    else:
        names = [channel["name"] for channel in resolve_channels(settings, rule["channels"], channels)]
        target = list_join(names) if names else "only the activity log"
    return f"When {condition} on {phone}, tell {target}."


def current_value(rule: dict, device: dict | None) -> tuple[float | None, bool]:
    """(current value, tripped now) using the phone's latest heartbeat."""
    if not device:
        return None, False
    return evaluate(rule, device)


def fire_watch_alert(settings: Settings, channels: list[dict], device_name: str, title: str, body: str, level: str) -> None:
    record_log(settings, level, title, body)
    notification = channel_senders.Notification(
        title=title, body=body, sender="SMS Relay watch", device=device_name, kind="alert",
    )
    for channel in channels:
        ok, error = send_to_channel(settings, channel, notification)
        record_log(
            settings, "INFO" if ok else "ERROR",
            "Watch alert sent" if ok else "Watch alert failed",
            f"{title} → {channel['name']}" + (f": {error}" if error else ""),
        )


def display_value(rule: dict, value) -> str:
    """How a reading reads in a sentence: "12%" or "No signal"."""
    spec = WATCH_METRICS[rule["metric"]]
    if spec.get("numeric"):
        return f"{number_text(value)}{spec.get('unit', '')}" if value is not None else "no reading yet"
    return spec["flag"]


def check_watch_rules(settings: Settings, device_name: str, payload: dict) -> list[dict]:
    """Run every watch rule for this phone after a heartbeat. Returns the alerts that fired."""
    rules = [r for r in list_watch_rules(settings) if r["enabled"] and (not r["device"] or r["device"] == device_name)]
    if not rules:
        return []

    fired: list[dict] = []
    now = time.time()
    channels = list_channels(settings)  # one fetch shared by every rule checked here
    state_updates: list[tuple[int, str, bool, float | None, float | None]] = []

    for rule in rules:
        # One broken rule must not stop the rest from being checked.
        try:
            tripped, value = evaluate(rule, payload)
            state = next((s for s in rule["states"] if s["device"] == device_name),
                         {"tripped": 0, "last_fired_ts": None})
            was_tripped = bool(state["tripped"])
            targets = resolve_channels(settings, rule["channels"], channels)

            if tripped:
                repeat_after = rule.get("repeat_minutes") or 0
                should_fire = not was_tripped or (repeat_after > 0 and now - (state["last_fired_ts"] or 0) >= repeat_after * 60)
                if should_fire:
                    detail = f"{rule['name']}: {describe_rule(rule, settings, channels)} — now {display_value(rule, value)} on {device_name}"
                    fire_watch_alert(settings, targets, device_name, f"Watch: {rule['name']}", detail, "WARNING")
                    broker.publish("watch_alert", {"rule_id": rule["id"], "rule": rule["name"], "device_name": device_name, "value": value, "detail": detail})
                    fired.append({"rule_id": rule["id"], "name": rule["name"], "device_name": device_name, "value": value})
                state_updates.append((rule["id"], device_name, True, value, now if should_fire else state["last_fired_ts"]))
            elif was_tripped and rule.get("notify_recovery", True):
                fire_watch_alert(settings, targets, device_name, f"Watch cleared: {rule['name']}",
                                 f"{rule['name']} is back to normal on {device_name}.", "INFO")
                broker.publish("watch_cleared", {"rule_id": rule["id"], "rule": rule["name"], "device_name": device_name})
                state_updates.append((rule["id"], device_name, False, value, now))
            else:
                state_updates.append((rule["id"], device_name, False, value, state["last_fired_ts"]))
        except Exception:
            logger.exception("Watch rule %r failed while checking %s", rule["name"], device_name)

    set_watch_states(settings, state_updates)
    return fired
