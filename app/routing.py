"""Decide where each SMS goes (rules -> channels) and deliver it."""
import logging
import re

from . import channels as channel_senders
from .config import Settings
from .database import get_channel, list_channels, list_rules, record_delivery, record_log
from .events import broker
from .otp import extract_otp

logger = logging.getLogger("sms_gateway")

BUILTIN_EMAIL_ID = "email"
MAX_PATTERN_LENGTH = 200

# A group that contains an unbounded quantifier and is itself repeated is a classic catastrophic
# backtracking pattern (e.g. (a+)+). SMS bodies are attacker-controlled, so such a stored rule
# pattern is refused instead of allowed to hang the relay.
_CATASTROPHE_PATTERN = re.compile(r"\([^()]*[+*][^()]*\)(?:[+*]|\{\d*,\})")


def is_catastrophic_pattern(pattern: str) -> bool:
    """Heuristic: does this regex contain a nested-quantifier group that can backtrack catastrophically?"""
    return bool(_CATASTROPHE_PATTERN.search(pattern))


def builtin_email_configured(settings: Settings) -> bool:
    return bool(settings.forwarding_email and settings.smtp_host)


def builtin_email_channel(settings: Settings) -> dict:
    return {
        "id": BUILTIN_EMAIL_ID,
        "name": "Email (Settings)",
        "type": "email",
        "builtin": True,
        "enabled": builtin_email_configured(settings),
        "is_default": True,
        "alerts": settings.notify_device_offline,
        "config": {"to": settings.forwarding_email or ""},
    }


def _patterns(text: str) -> list[str]:
    return [p.strip() for p in re.split(r"[,\n]+", text or "") if p.strip()]


def _matches_text(pattern_text: str, value: str) -> bool:
    """Comma-separated substrings (case-insensitive), or a /regex/ for advanced matching."""
    for pattern in _patterns(pattern_text):
        if len(pattern) > 2 and pattern.startswith("/") and pattern.endswith("/"):
            inner = pattern[1:-1][:MAX_PATTERN_LENGTH]
            try:
                if is_catastrophic_pattern(inner):
                    continue  # refuse to run a pattern that could hang on a long SMS body
                if re.search(inner, value, re.IGNORECASE):
                    return True
            except re.error:
                continue
        elif pattern.lower() in value.lower():
            return True
    return False


def rule_matches(rule: dict, sender: str, body: str, device: str | None, otp: str | None) -> bool:
    if not rule["enabled"]:
        return False
    if rule["match_sender"] and not _matches_text(rule["match_sender"], sender):
        return False
    if rule["match_body"] and not _matches_text(rule["match_body"], body):
        return False
    if rule["match_device"] and (device or "").lower() not in [d.lower() for d in _patterns(rule["match_device"])]:
        return False
    if rule["otp_only"] and not otp:
        return False
    return True


def resolve_destinations(settings: Settings, sender: str, body: str, device: str | None) -> dict:
    """
    First matching rule wins. "forward" sends to the rule's channels, "drop" archives without forwarding.
    With no matching rule, the message goes to the default destinations.
    """
    otp = extract_otp(body)
    for rule in list_rules(settings):
        if rule_matches(rule, sender, body, device, otp):
            ids = rule["channel_ids"] if rule["action"] == "forward" else []
            return {"rule": {"id": rule["id"], "name": rule["name"], "action": rule["action"]}, "channel_ids": ids, "otp": otp}
    ids = [BUILTIN_EMAIL_ID] if builtin_email_configured(settings) else []
    ids += [str(c["id"]) for c in list_channels(settings) if c["enabled"] and c["is_default"]]
    return {"rule": None, "channel_ids": ids, "otp": otp}


def _channel_by_id(settings: Settings, channel_id: str) -> dict | None:
    if channel_id == BUILTIN_EMAIL_ID:
        channel = builtin_email_channel(settings)
        return channel if channel["enabled"] else None
    if not str(channel_id).isdigit():
        return None
    channel = get_channel(settings, int(channel_id))
    return channel if channel and channel["enabled"] else None


def send_to_channel(settings: Settings, channel: dict, notification: channel_senders.Notification) -> tuple[bool, str | None]:
    return channel_senders.send(settings, channel["type"], channel["config"], notification)


def dispatch_message(settings: Settings, message: dict) -> None:
    """Forward a stored SMS to its destinations. Runs as a background task after the phone gets its response."""
    sender, body, device = message["sender"], message["message"], message.get("device_name")
    decision = resolve_destinations(settings, sender, body, device)
    if decision["rule"] and decision["rule"]["action"] == "drop":
        record_log(settings, "INFO", "Forwarding skipped", f"Message #{message['id']} matched rule \"{decision['rule']['name']}\" (archive only)")
        return

    notification = channel_senders.Notification(
        title=f"SMS from {sender}" + (f" [{device}]" if device else ""),
        body=body,
        sender=sender,
        device=device,
        otp=decision["otp"],
        message_id=message["id"],
    )
    for channel_id in dict.fromkeys(decision["channel_ids"]):
        channel = _channel_by_id(settings, channel_id)
        if not channel:
            continue
        ok, error = send_to_channel(settings, channel, notification)
        record_delivery(settings, message["id"], channel["name"], ok, error)
        level = "INFO" if ok else "ERROR"
        via = f" via rule \"{decision['rule']['name']}\"" if decision["rule"] else ""
        record_log(
            settings, level, "Message forwarded" if ok else "Forwarding failed",
            f"Message #{message['id']} → {channel['name']}{via}" + (f": {error}" if error else ""),
        )
        broker.publish("delivery", {"message_id": message["id"], "channel": channel["name"], "status": "sent" if ok else "failed", "error": error})


def send_alert(settings: Settings, title: str, body: str) -> None:
    """System alerts (e.g. phone offline) go to every enabled channel that has alerts switched on."""
    notification = channel_senders.Notification(title=title, body=body, kind="alert")
    targets = [builtin_email_channel(settings)] if builtin_email_configured(settings) and settings.notify_device_offline else []
    targets += [c for c in list_channels(settings) if c["enabled"] and c["alerts"]]
    for channel in targets:
        ok, error = send_to_channel(settings, channel, notification)
        record_log(settings, "INFO" if ok else "ERROR", "Alert sent" if ok else "Alert failed",
                   f"{title} → {channel['name']}" + (f": {error}" if error else ""))
