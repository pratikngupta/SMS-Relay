"""Decide where each SMS goes (rules -> channels) and deliver it."""
import logging
import re
import subprocess
import sys

from . import channels as channel_senders
from .config import Settings
from .categorize import classify
from .database import get_contact_group, list_channels, list_category_rules, list_rules, record_delivery, record_log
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


# The heuristic above only sees a quantifier written inside the group, so it misses families such as
# /(\d|\d{2})+x/ or /((a+)b)+/. Rather than classify pattern text, bound the work: run the pattern in a
# short-lived subprocess and refuse it if it cannot finish. The input is all one character followed by
# a character the pattern cannot match, and the probe anchors it, which is the worst case — an
# unanchored pattern would stop at the first success instead of exploring every split.
_PATTERN_PROBE_TIMEOUT_SECONDS = 2
_PATTERN_PROBE_INPUT = "a" * 40 + "!"


def pattern_is_too_slow(pattern: str) -> bool:
    """True when matching `pattern` takes longer than the probe deadline. The subprocess is killed by
    the deadline, so a backtracking explosion never reaches the request path."""
    probe = "import re, sys; re.search('(?:' + sys.argv[1] + ')$', sys.argv[2], re.IGNORECASE)"
    try:
        subprocess.run(
            [sys.executable, "-I", "-c", probe, pattern, _PATTERN_PROBE_INPUT],
            timeout=_PATTERN_PROBE_TIMEOUT_SECONDS,
            check=False,
        )
        return False
    except (subprocess.TimeoutExpired, OSError):
        return True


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


def matches_text(pattern_text: str, value: str) -> bool:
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


def rule_matches(rule: dict, sender: str, body: str, device: str | None, otp: str | None, category: str | None = None) -> bool:
    if not rule["enabled"]:
        return False
    if rule["match_sender"] and not matches_text(rule["match_sender"], sender):
        return False
    if rule["match_body"] and not matches_text(rule["match_body"], body):
        return False
    if rule["match_device"] and (device or "").lower() not in [d.lower() for d in _patterns(rule["match_device"])]:
        return False
    if rule.get("match_category") and category != rule["match_category"]:
        return False
    if rule["otp_only"] and not otp:
        return False
    return True


def categorize(settings: Settings, sender: str, body: str, otp: str | None, stored: dict | None = None) -> tuple[str, str]:
    """Which bucket does this SMS belong to? A category set by hand always wins, then the
    owner's sorting rules (first match), then the built-in patterns."""
    if stored and stored.get("category_source") == "manual" and stored.get("category"):
        return stored["category"], "manual"
    for rule in list_category_rules(settings):
        if not rule["enabled"]:
            continue
        if rule["match_sender"] and not matches_text(rule["match_sender"], sender):
            continue
        if rule["match_body"] and not matches_text(rule["match_body"], body):
            continue
        return rule["category"], "rule"
    return classify(sender, body, otp), "auto"


def resolve_destinations(settings: Settings, sender: str, body: str, device: str | None, category: str | None = None) -> dict:
    """
    First matching rule wins. "forward" sends to the rule's channels, "drop" archives without forwarding.
    With no matching rule, the message goes to the default destinations.
    """
    otp = extract_otp(body)
    if category is None:
        category, source = categorize(settings, sender, body, otp)
    else:
        # Already stored on the message (possibly set by hand); the preview path never gets here.
        source = "stored"
    for rule in list_rules(settings):
        if rule_matches(rule, sender, body, device, otp, category):
            ids = rule["channel_ids"] if rule["action"] == "forward" else []
            return {"rule": {"id": rule["id"], "name": rule["name"], "action": rule["action"]}, "channel_ids": ids, "otp": otp, "category": category, "category_source": source}
    ids = [BUILTIN_EMAIL_ID] if builtin_email_configured(settings) else []
    ids += [str(c["id"]) for c in list_channels(settings) if c["enabled"] and c["is_default"]]
    return {"rule": None, "channel_ids": ids, "otp": otp, "category": category, "category_source": source}


def resolve_channels(settings: Settings, channel_ids: list[str], channels: list[dict] | None = None) -> list[dict]:
    """Resolve a list of channel ids to the enabled channels they point at, in one query.

    A rule check runs on every heartbeat, so resolving id by id (each with its own connection)
    would open as many connections as a rule has channels.
    """
    if not channel_ids:
        return []
    by_id = {str(c["id"]): c for c in (channels if channels is not None else list_channels(settings)) if c["enabled"]}
    email = builtin_email_channel(settings)
    if email["enabled"]:
        by_id[BUILTIN_EMAIL_ID] = email
    return [by_id[str(cid)] for cid in channel_ids if str(cid) in by_id]


def email_channel_with_groups(settings: Settings, channel: dict, rule: dict | None) -> dict:
    """Resolve a firing rule's per-role email group lists into the channel config.

    Only applies to email channels and only when the rule names groups for a role — every
    other case leaves the channel config (and its configured To) untouched. Within a role the
    groups' members are unioned in list order and deduped; any referenced group that no longer
    exists is skipped silently rather than sending to a stale address list. Cross-role
    duplicates are send_email's dedup job (To wins, then Cc, then Bcc).
    """
    if not rule or channel.get("type") != "email":
        return channel

    merged = {**channel, "config": dict(channel["config"])}

    def emails_for(role_key):
        emails: list[str] = []
        for group_id in rule.get(role_key) or []:
            group = get_contact_group(settings, group_id)
            if not group:
                continue
            for member in group.get("members", []):
                if member["email"] not in emails:
                    emails.append(member["email"])
        return ", ".join(emails) if emails else None

    for role_key, config_key in (("email_to_group_ids", "to"),
                                 ("email_cc_group_ids", "cc"),
                                 ("email_bcc_group_ids", "bcc")):
        addresses = emails_for(role_key)
        if addresses:
            merged["config"][config_key] = addresses
    return merged


def rule_email_recipients(settings: Settings, decision: dict) -> list[dict]:
    """Who actually receives each email channel under a firing rule, per role.

    Reuses email_channel_with_groups so the preview shows exactly what dispatch will send to.
    Empty when no email channel's recipients change: the channels' own recipients stand.
    """
    if not decision.get("rule") or decision["rule"].get("action") != "forward":
        return []
    rule = next((r for r in list_rules(settings) if r["id"] == decision["rule"]["id"]), None)
    if not rule:
        return []
    by_id = {str(c["id"]): c for c in list_channels(settings) if c["enabled"]}
    by_id[BUILTIN_EMAIL_ID] = builtin_email_channel(settings)
    out: list[dict] = []
    for cid in decision["channel_ids"]:
        channel = by_id.get(str(cid))
        if not channel or channel.get("type") != "email":
            continue
        merged = email_channel_with_groups(settings, channel, rule)
        if merged["config"] == channel["config"]:
            continue
        out.append({"channel": channel["name"],
                    "to": merged["config"].get("to"),
                    "cc": merged["config"].get("cc"),
                    "bcc": merged["config"].get("bcc")})
    return out

def send_to_channel(settings: Settings, channel: dict, notification: channel_senders.Notification) -> tuple[bool, str | None]:
    return channel_senders.send(settings, channel["type"], channel["config"], notification)


def dispatch_message(settings: Settings, message: dict) -> None:
    """Forward a stored SMS to its destinations. Runs as a background task after the phone gets its response."""
    sender, body, device = message["sender"], message["message"], message.get("device_name")
    # Route on the category already stored on the message (which may have been set by hand)
    decision = resolve_destinations(settings, sender, body, device, message.get("category"))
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
    full_rule = None
    if decision["rule"]:
        full_rule = next((r for r in list_rules(settings) if r["id"] == decision["rule"]["id"]), None)
    for channel in resolve_channels(settings, list(dict.fromkeys(decision["channel_ids"]))):
        channel = email_channel_with_groups(settings, channel, full_rule)
        ok, error = send_to_channel(settings, channel, notification)
        created_at = record_delivery(settings, message["id"], channel["name"], ok, error)
        level = "INFO" if ok else "ERROR"
        via = f" via rule \"{decision['rule']['name']}\"" if decision["rule"] else ""
        record_log(
            settings, level, "Message forwarded" if ok else "Forwarding failed",
            f"Message #{message['id']} → {channel['name']}{via}" + (f": {error}" if error else ""),
        )
        broker.publish("delivery", {"message_id": message["id"], "channel": channel["name"], "status": "sent" if ok else "failed", "error": error, "created_at": created_at})


def send_alert(settings: Settings, title: str, body: str) -> None:
    """System alerts (e.g. phone offline) go to every enabled channel that has alerts switched on."""
    notification = channel_senders.Notification(title=title, body=body, kind="alert")
    targets = [builtin_email_channel(settings)] if builtin_email_configured(settings) and settings.notify_device_offline else []
    targets += [c for c in list_channels(settings) if c["enabled"] and c["alerts"]]
    for channel in targets:
        ok, error = send_to_channel(settings, channel, notification)
        record_log(settings, "INFO" if ok else "ERROR", "Alert sent" if ok else "Alert failed",
                   f"{title} → {channel['name']}" + (f": {error}" if error else ""))
