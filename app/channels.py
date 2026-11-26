"""Notification channels SMS can be forwarded to, besides the built-in SMTP email."""
import hashlib
import hmac
import http.client
import ipaddress
import json
import logging
import smtplib
import socket
import ssl
import urllib.parse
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
        "help": "POSTs JSON to any https URL. With a signing secret, requests carry X-SMS-Relay-Signature: sha256=<HMAC of body>.",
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
        if value and urllib.parse.urlparse(value).scheme != "https":
            raise ValueError(f"{key} must be an https URL")
    return clean


def masked_config(channel_type: str, config: dict) -> dict:
    """Never send stored secrets back to the browser; report which ones are set instead."""
    secrets_ = secret_keys(channel_type)
    masked = {k: ("" if k in secrets_ else v) for k, v in config.items()}
    masked["_set"] = sorted(k for k in secrets_ if config.get(k))
    return masked


# ---------------------------------------------------------------- senders

def _ip_is_blocked(addr: ipaddress.IPv4Address | ipaddress.IPv6Address, allow_lan: bool) -> bool:
    # Loopback, link-local (incl. 169.254.169.254 cloud metadata), unspecified, multicast and
    # reserved ranges are never valid notification targets, in any mode.
    if addr.is_loopback or addr.is_link_local or addr.is_unspecified or addr.is_multicast or addr.is_reserved:
        return True
    # Default: also block private/LAN and carrier-grade-NAT ranges (SSRF protection).
    return (not allow_lan) and (not addr.is_global)


def _safe_addresses(hostname: str, port: int, allow_lan: bool) -> list[tuple[int, tuple]]:
    """Resolve a host and return only the addresses we are allowed to reach. Resolving here and
    then pinning the connection to that exact address keeps validation and the request atomic, so
    a DNS-rebinding swap between check and connect cannot redirect us to another address."""
    try:
        infos = socket.getaddrinfo(hostname, port, proto=socket.IPPROTO_TCP)
    except socket.gaierror as error:
        raise RuntimeError(f"Could not resolve host {hostname}") from error
    seen: set[tuple[int, tuple]] = set()
    safe: list[tuple[int, tuple]] = []
    for family, _type, proto, _canon, sockaddr in infos:
        if (family, sockaddr) in seen:
            continue
        seen.add((family, sockaddr))
        try:
            addr = ipaddress.ip_address(sockaddr[0])
        except ValueError:
            continue
        if not _ip_is_blocked(addr, allow_lan):
            safe.append((family, sockaddr))
    if not safe:
        hint = " (enable allow LAN outbound in Settings to reach it)" if not allow_lan else ""
        raise RuntimeError(f"Blocked request to internal address {hostname}{hint}")
    return safe


def target_is_allowed(hostname: str, port: int, allow_lan: bool) -> None:
    """The same SSRF guard the notification channels use, exposed for other outbound paths such as
    the SMTP test. Raises RuntimeError when the host resolves only to addresses we must not reach."""
    _safe_addresses(hostname, port, allow_lan)


class _PinnedHTTPSConnection(http.client.HTTPSConnection):
    """HTTPS connection pinned to a specific resolved IP (so SSRF validation and the connection
    stay atomic) while still presenting the original hostname for TLS SNI and certificate checks."""

    def __init__(self, pinned_ip: str, port: int, sni_host: str, timeout: float, context: ssl.SSLContext):
        super().__init__(pinned_ip, port, timeout=timeout, context=context)
        self._sni_host = sni_host
        # Private attrs of HTTPConnection, copied into our own for pyright's benefit and so
        # connect() never touches an attribute it cannot see.
        self._source_address = self.source_address  # type: ignore[attr-defined]
        self._tls_context = context

    def connect(self):
        # TCP to the pinned IP; SNI/Host remain the validated hostname.
        sock = socket.create_connection((self.host, self.port), self.timeout, self._source_address)
        self.sock = self._tls_context.wrap_socket(sock, server_hostname=self._sni_host)


def _http(url: str, data: bytes, headers: dict[str, str], settings: Settings) -> None:
    parsed = urllib.parse.urlparse(url)
    if parsed.scheme != "https":
        raise RuntimeError("Channel URL must use https (plain http would send SMS contents unencrypted)")
    hostname = parsed.hostname
    if not hostname:
        raise RuntimeError("Channel URL is missing a host")
    port = parsed.port or 443
    path = parsed.path or "/"
    if parsed.query:
        path = f"{path}?{parsed.query}"

    allow_lan = bool(getattr(settings, "allow_lan_outbound", False))
    addresses = _safe_addresses(hostname, port, allow_lan)
    # The path is deliberately not logged: for Telegram the bot token sits in it, for Discord and
    # Slack the webhook URL *is* the credential, and a custom webhook can carry a token in the query.
    logger.info("Channel outbound: POST https://%s", hostname)

    last_error: Exception | None = None
    for _family, sockaddr in addresses:
        pinned_ip = sockaddr[0]
        try:
            # Connect to the exact validated IP while presenting the original hostname (Host header
            # + TLS SNI), so we cannot be redirected to a different address than the one validated.
            connection = _PinnedHTTPSConnection(pinned_ip, port, hostname, HTTP_TIMEOUT_SECONDS, ssl.create_default_context())
            try:
                request_headers = {"User-Agent": USER_AGENT, **headers, "Host": hostname}
                connection.request("POST", path, body=data, headers=request_headers)
                response = connection.getresponse()
                body = response.read(300)
                if 200 <= response.status < 300:
                    return
                detail = body.decode(errors="replace").strip()
                raise RuntimeError(f"HTTP {response.status}: {detail or response.reason}")
            finally:
                connection.close()
        except RuntimeError:
            raise
        except (OSError, http.client.HTTPException) as error:
            last_error = error
            continue
    raise RuntimeError(f"Connection failed: {last_error}")


def _post_json(url: str, payload: dict, extra_headers: dict[str, str] | None = None, settings: Settings | None = None) -> None:
    _http(url, json.dumps(payload).encode(), {"Content-Type": "application/json", **(extra_headers or {})}, settings)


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


def _address_list(value: str | None) -> list[str]:
    if not value:
        return []
    return [a.strip() for a in value.replace("\n", ",").replace(";", ",").split(",") if a.strip()]


def send_email(settings: Settings, recipients_text: str, n: Notification, cc: str | None = None, bcc: str | None = None) -> None:
    if not settings.smtp_host:
        raise RuntimeError("SMTP host is not configured in Settings")
    recipients = _address_list(recipients_text)
    if not recipients:
        raise RuntimeError("No email recipients configured")
    # A recipient that appears in both To and Cc/Bcc, or in both Cc and Bcc, would get the
    # message twice — drop those duplicates (To wins, then Cc, then Bcc).
    cc_list = [a for a in _address_list(cc) if a not in recipients]
    bcc_list = [a for a in _address_list(bcc) if a not in recipients and a not in cc_list]
    email = EmailMessage()
    email["From"] = settings.smtp_from or settings.smtp_username or "sms-relay@localhost"
    email["To"] = ", ".join(recipients)
    if cc_list:
        email["Cc"] = ", ".join(cc_list)
    if bcc_list:
        email["Bcc"] = ", ".join(bcc_list)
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


def _send_telegram(settings: Settings, config: dict, n: Notification) -> None:
    text = _text(n, 4000)
    url = f"https://api.telegram.org/bot{urllib.parse.quote(config['bot_token'], safe=':')}/sendMessage"
    _post_json(url, {"chat_id": config["chat_id"], "text": text, "disable_web_page_preview": True}, settings=settings)


def _send_discord(settings: Settings, config: dict, n: Notification) -> None:
    _post_json(config["webhook_url"], {"content": _text(n, 1900), "allowed_mentions": {"parse": []}}, settings=settings)


def _send_slack(settings: Settings, config: dict, n: Notification) -> None:
    _post_json(config["webhook_url"], {"text": _text(n, 3500)}, settings=settings)


def _send_ntfy(settings: Settings, config: dict, n: Notification) -> None:
    server = (config.get("server") or "https://ntfy.sh").rstrip("/")
    headers = {
        "Title": _header_safe(n.title).encode("ascii", "replace").decode(),
        "Tags": "warning" if n.kind == "alert" else "speech_balloon",
        "Priority": "high" if n.otp or n.kind == "alert" else "default",
    }
    if config.get("token"):
        headers["Authorization"] = f"Bearer {config['token']}"
    body = (f"Code: {n.otp}\n\n" if n.otp else "") + n.body
    _http(f"{server}/{urllib.parse.quote(config['topic'], safe='')}", body[:4000].encode(), headers, settings)


def _send_pushover(settings: Settings, config: dict, n: Notification) -> None:
    body = (f"Code: {n.otp}\n\n" if n.otp else "") + n.body
    data = urllib.parse.urlencode({
        "token": config["app_token"],
        "user": config["user_key"],
        "title": n.title[:250],
        "message": body[:1024] or "(empty)",
        "priority": 1 if n.kind == "alert" else 0,
    }).encode()
    _http("https://api.pushover.net/1/messages.json", data, {"Content-Type": "application/x-www-form-urlencoded"}, settings)


def _send_webhook(settings: Settings, config: dict, n: Notification) -> None:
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
    _http(config["url"], body, headers, settings)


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
            send_email(settings, config.get("to", ""), n, cc=config.get("cc"), bcc=config.get("bcc"))
        else:
            _SENDERS[channel_type](settings, config, n)
        return True, None
    except Exception as error:  # noqa: BLE001 - one broken channel must never break ingestion
        message = str(error) or error.__class__.__name__
        # Bot tokens are embedded in Telegram URLs; keep them out of logs
        if config.get("bot_token"):
            message = message.replace(config["bot_token"], "***")
        return False, message[:300]
