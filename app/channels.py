"""Notification channels SMS can be forwarded to, besides the built-in SMTP email."""
import hashlib
import hmac
import json
import logging
import smtplib
import urllib.error
import urllib.parse
import urllib.request
from dataclasses import dataclass
from email.message import EmailMessage

from .config import Settings

logger = logging.getLogger("sms_gateway")

HTTP_TIMEOUT_SECONDS = 10
USER_AGENT = "sms-relay/1.0"


@dataclass
class Notification:
    title: str
    body: str
    sender: str | None = None
    device: str | None = None
    otp: str | None = None
    message_id: int | None = None
    kind: str = "sms"  # "sms", "alert" or "test"


# Field definitions drive both validation and the dashboard's channel form
CHANNEL_TYPES: dict[str, dict] = {
    "email": {
        "label": "Email",
        "help": "Sends through the SMTP server configured in Settings.",
        "fields": [
            {"key": "to", "label": "Recipients", "placeholder": "you@example.com, team@example.com", "required": True},
        ],
    },
    "telegram": {
        "label": "Telegram",
        "help": "Create a bot with @BotFather, send it a message, then use your chat ID (e.g. from @userinfobot).",
        "fields": [
            {"key": "bot_token", "label": "Bot token", "secret": True, "required": True, "placeholder": "123456:ABC-DEF…"},
            {"key": "chat_id", "label": "Chat ID", "required": True, "placeholder": "123456789"},
        ],
    },
    "discord": {
        "label": "Discord",
        "help": "Channel settings → Integrations → Webhooks → New Webhook → Copy URL.",
        "fields": [
            {"key": "webhook_url", "label": "Webhook URL", "secret": True, "required": True,
             "placeholder": "https://discord.com/api/webhooks/…"},
        ],
    },
    "slack": {
        "label": "Slack",
        "help": "Create an Incoming Webhook for a channel in your Slack app settings.",
        "fields": [
            {"key": "webhook_url", "label": "Webhook URL", "secret": True, "required": True,
             "placeholder": "https://hooks.slack.com/services/…"},
        ],
    },
    "ntfy": {
        "label": "ntfy",
        "help": "Push notifications via ntfy.sh or your self-hosted ntfy server. Use a hard-to-guess topic.",
        "fields": [
            {"key": "server", "label": "Server URL", "placeholder": "https://ntfy.sh"},
            {"key": "topic", "label": "Topic", "required": True, "placeholder": "sms-relay-8f3k2"},
            {"key": "token", "label": "Access token (optional)", "secret": True},
        ],
    },
    "pushover": {
        "label": "Pushover",
        "help": "Use your Pushover user key and an application API token.",
        "fields": [
            {"key": "user_key", "label": "User key", "secret": True, "required": True},
            {"key": "app_token", "label": "Application token", "secret": True, "required": True},
        ],
    },
    "webhook": {
        "label": "Webhook",
        "help": "POSTs JSON to any URL. With a signing secret, requests carry X-SMS-Relay-Signature: sha256=<HMAC of body>.",
        "fields": [
            {"key": "url", "label": "URL", "secret": True, "required": True, "placeholder": "https://example.com/hooks/sms"},
            {"key": "secret", "label": "Signing secret (optional)", "secret": True},
        ],
    },
}


def secret_keys(channel_type: str) -> set[str]:
    return {f["key"] for f in CHANNEL_TYPES.get(channel_type, {}).get("fields", []) if f.get("secret")}


def validate_config(channel_type: str, config: dict) -> dict:
    spec = CHANNEL_TYPES.get(channel_type)
    if not spec:
        raise ValueError(f"Unknown channel type: {channel_type}")
    clean = {}
    for field in spec["fields"]:
        value = str(config.get(field["key"]) or "").strip()
        if len(value) > 2000:
            raise ValueError(f"{field['label']} is too long")
        if field.get("required") and not value:
            raise ValueError(f"{field['label']} is required")
        clean[field["key"]] = value
    for key in ("webhook_url", "url", "server"):
        value = clean.get(key)
        if value and urllib.parse.urlparse(value).scheme not in ("http", "https"):
            raise ValueError(f"{key} must be an http(s) URL")
    return clean


def masked_config(channel_type: str, config: dict) -> dict:
    """Never send stored secrets back to the browser; report which ones are set instead."""
    secrets_ = secret_keys(channel_type)
    masked = {k: ("" if k in secrets_ else v) for k, v in config.items()}
    masked["_set"] = sorted(k for k in secrets_ if config.get(k))
    return masked


# ---------------------------------------------------------------- senders

def _http(url: str, data: bytes, headers: dict[str, str]) -> None:
    request = urllib.request.Request(url, data=data, headers={"User-Agent": USER_AGENT, **headers}, method="POST")
    try:
        with urllib.request.urlopen(request, timeout=HTTP_TIMEOUT_SECONDS) as response:
            response.read(2048)
    except urllib.error.HTTPError as error:
        detail = error.read(300).decode(errors="replace").strip()
        raise RuntimeError(f"HTTP {error.code}: {detail or error.reason}") from error
    except urllib.error.URLError as error:
        raise RuntimeError(f"Connection failed: {error.reason}") from error


def _post_json(url: str, payload: dict, extra_headers: dict[str, str] | None = None) -> None:
    _http(url, json.dumps(payload).encode(), {"Content-Type": "application/json", **(extra_headers or {})})


def _text(n: Notification, limit: int) -> str:
    lines = [n.title]
    if n.otp:
        lines.append(f"Code: {n.otp}")
    lines += ["", n.body]
    text = "\n".join(lines)
    return text if len(text) <= limit else text[: limit - 1] + "…"


def _header_safe(value: str, max_length: int = 150) -> str:
    """Collapse whitespace (incl. CR/LF) so untrusted values can't break or inject headers."""
    return " ".join(value.split())[:max_length]


def send_email(settings: Settings, recipients_text: str, n: Notification) -> None:
    if not settings.smtp_host:
        raise RuntimeError("SMTP host is not configured in Settings")
    recipients = [a.strip() for a in recipients_text.replace("\n", ",").replace(";", ",").split(",") if a.strip()]
    if not recipients:
        raise RuntimeError("No email recipients configured")
    email = EmailMessage()
    email["From"] = settings.smtp_from or settings.smtp_username or "sms-relay@localhost"
    email["To"] = ", ".join(recipients)
    email["Subject"] = _header_safe(n.title)
    parts = []
    if n.device:
        parts.append(f"Device: {n.device}")
    if n.sender:
        parts.append(f"Sender: {n.sender}")
    if n.otp:
        parts.append(f"Code: {n.otp}")
    email.set_content(("\n".join(parts) + "\n\n" if parts else "") + n.body)
    try:
        with smtplib.SMTP(settings.smtp_host, settings.smtp_port, timeout=HTTP_TIMEOUT_SECONDS) as smtp:
            if settings.smtp_use_tls:
                smtp.starttls()
            if settings.smtp_username:
                smtp.login(settings.smtp_username, settings.smtp_password)
            smtp.send_message(email)
    except smtplib.SMTPAuthenticationError as error:
        raise RuntimeError("SMTP authentication failed") from error
    except (OSError, ValueError, smtplib.SMTPException) as error:
        raise RuntimeError(f"SMTP delivery failed: {error}") from error


def _send_telegram(config: dict, n: Notification) -> None:
    text = _text(n, 4000)
    url = f"https://api.telegram.org/bot{urllib.parse.quote(config['bot_token'], safe=':')}/sendMessage"
    _post_json(url, {"chat_id": config["chat_id"], "text": text, "disable_web_page_preview": True})


def _send_discord(config: dict, n: Notification) -> None:
    _post_json(config["webhook_url"], {"content": _text(n, 1900), "allowed_mentions": {"parse": []}})


def _send_slack(config: dict, n: Notification) -> None:
    _post_json(config["webhook_url"], {"text": _text(n, 3500)})


def _send_ntfy(config: dict, n: Notification) -> None:
    server = (config.get("server") or "https://ntfy.sh").rstrip("/")
    headers = {
        "Title": _header_safe(n.title).encode("ascii", "replace").decode(),
        "Tags": "warning" if n.kind == "alert" else "speech_balloon",
        "Priority": "high" if n.otp or n.kind == "alert" else "default",
    }
    if config.get("token"):
        headers["Authorization"] = f"Bearer {config['token']}"
    body = (f"Code: {n.otp}\n\n" if n.otp else "") + n.body
    _http(f"{server}/{urllib.parse.quote(config['topic'], safe='')}", body[:4000].encode(), headers)


def _send_pushover(config: dict, n: Notification) -> None:
    body = (f"Code: {n.otp}\n\n" if n.otp else "") + n.body
    data = urllib.parse.urlencode({
        "token": config["app_token"],
        "user": config["user_key"],
        "title": n.title[:250],
        "message": body[:1024] or "(empty)",
        "priority": 1 if n.kind == "alert" else 0,
    }).encode()
    _http("https://api.pushover.net/1/messages.json", data, {"Content-Type": "application/x-www-form-urlencoded"})


def _send_webhook(config: dict, n: Notification) -> None:
    payload = {
        "event": n.kind,
        "title": n.title,
        "message": n.body,
        "sender": n.sender,
        "device_name": n.device,
        "otp": n.otp,
        "message_id": n.message_id,
    }
    body = json.dumps(payload).encode()
    headers = {"Content-Type": "application/json"}
    if config.get("secret"):
        signature = hmac.new(config["secret"].encode(), body, hashlib.sha256).hexdigest()
        headers["X-SMS-Relay-Signature"] = f"sha256={signature}"
    _http(config["url"], body, headers)


_SENDERS = {
    "telegram": _send_telegram,
    "discord": _send_discord,
    "slack": _send_slack,
    "ntfy": _send_ntfy,
    "pushover": _send_pushover,
    "webhook": _send_webhook,
}


def send(settings: Settings, channel_type: str, config: dict, n: Notification) -> tuple[bool, str | None]:
    """Deliver a notification. Returns (ok, error message)."""
    try:
        if channel_type == "email":
            send_email(settings, config.get("to", ""), n)
        else:
            _SENDERS[channel_type](config, n)
        return True, None
    except Exception as error:  # noqa: BLE001 - one broken channel must never break ingestion
        message = str(error) or error.__class__.__name__
        # Bot tokens are embedded in Telegram URLs; keep them out of logs
        if config.get("bot_token"):
            message = message.replace(config["bot_token"], "***")
        return False, message[:300]
