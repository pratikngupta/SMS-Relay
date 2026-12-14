import asyncio
import csv
import io
import socket
import ipaddress
import logging
import re
import secrets
import time
from collections import defaultdict
from contextlib import asynccontextmanager
from dataclasses import asdict, dataclass
from typing import Annotated, Any, Literal, Optional, Union

from fastapi import BackgroundTasks, Depends, FastAPI, Header, HTTPException, Query, Request, Response, status
from fastapi.exceptions import RequestValidationError
from fastapi.responses import FileResponse, JSONResponse, RedirectResponse, StreamingResponse
from pydantic import BaseModel, ConfigDict, Discriminator, EmailStr, Field, Tag, field_validator, model_validator
from starlette.staticfiles import StaticFiles

from app import access, database as db
from app.categorize import CATEGORY_KEYS, CATEGORY_LABELS, classify, learned_match_body
from app.channels import CHANNEL_TYPES, Notification, masked_config, secret_keys, validate_config
from app.config import Settings, SettingsUpdate, get_api_tokens, load_persisted_settings, public_settings, save_settings
from app.email_forwarder import send_test_email
from app.events import broker
from app.otp import extract_otp
from app.routing import (
    BUILTIN_EMAIL_ID,
    MAX_PATTERN_LENGTH,
    builtin_email_channel,
    categorize,
    dispatch_message,
    is_catastrophic_pattern,
    pattern_is_too_slow,
    resolve_channels,
    resolve_destinations,
    rule_email_recipients,
    send_alert,
    send_to_channel,
)
from app.watch import PRESETS, WATCH_METRICS, check_watch_rules, current_value, describe_rule


settings = Settings()
logging.basicConfig(
    level=settings.log_level,
    format="%(asctime)s [%(levelname)s] %(name)s: %(message)s",
)
logger = logging.getLogger("sms_gateway")

SERVER_STARTED_AT = time.time()
MAX_TRACKED_DEVICES = 50
# Every rule is evaluated on every heartbeat, and one tripped rule can reach every channel it
# names, so the number of rules is capped to keep alert storms off the outbound channels.
MAX_WATCH_RULES = 40
MAX_SORT_RULES = 40
MONITOR_INTERVAL_SECONDS = 60
PURGE_INTERVAL_SECONDS = 3600
MAX_BULK_DELETE_ROWS = 1000
SSE_KEEPALIVE_SECONDS = 20
CSRF_HEADER = "x-sms-relay"
SAFE_METHODS = {"GET", "HEAD", "OPTIONS"}
DASHBOARD_CSP = (
    "default-src 'self'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; form-action 'self'"
)


class InMemoryRateLimiter:
    """Sliding-window in-memory rate limiter per IP address."""
    MAX_TRACKED_KEYS = 10000

    def __init__(self):
        self.requests: dict[str, list[float]] = defaultdict(list)

    def is_allowed(self, key: str, max_requests: int, window_seconds: int = 60) -> bool:
        if max_requests <= 0:
            return True
        now = time.time()
        window_start = now - window_seconds
        if len(self.requests) > self.MAX_TRACKED_KEYS:
            self.requests = defaultdict(list, {
                k: v for k, v in self.requests.items() if v and v[-1] > window_start
            })
        valid_requests = [ts for ts in self.requests[key] if ts > window_start]
        if len(valid_requests) >= max_requests:
            self.requests[key] = valid_requests
            return False
        valid_requests.append(now)
        self.requests[key] = valid_requests
        return True


rate_limiter = InMemoryRateLimiter()


# Cloudflare anycast ranges: the relay's direct TCP peer when traffic arrives via the tunnel.
# Trust the CF client-IP headers only when the connection really came from Cloudflare, so an
# attacker cannot spoof X-Forwarded-For / cf-connecting-ip to reset the per-IP rate limit.
# Keep this list current (see https://www.cloudflare.com/ips/).
CLOUDFLARE_IP_RANGES = [
    ipaddress.ip_network(cidr)
    for cidr in (
        "173.245.48.0/20", "103.21.244.0/22", "103.22.200.0/22", "103.31.4.0/22",
        "141.101.64.0/18", "108.162.192.0/18", "190.93.240.0/20", "188.114.96.0/20",
        "197.234.240.0/22", "198.41.128.0/17", "162.158.0.0/15", "104.16.0.0/13",
        "104.24.0.0/14", "172.64.0.0/13", "131.0.72.0/22",
        "2400:cb00::/32", "2606:4700::/32", "2803:f800::/32", "2405:b500::/32",
        "2405:8100::/32", "2a06:98c0::/29", "2c0f:f248::/32",
    )
]


def _trust_cf_client_ip(peer: str | None) -> bool:
    """The CF client-IP headers are only meaningful when the connection reached the relay through
    Cloudflare (an anycast peer) or a local tunnel sidecar such as cloudflared (a loopback peer).
    A direct LAN/internet client can forge them, so we ignore the header and use the TCP source."""
    if not peer:
        return False
    try:
        address = ipaddress.ip_address(peer)
    except ValueError:
        return False
    return address.is_loopback or any(address in network for network in CLOUDFLARE_IP_RANGES)


def extract_client_ip(request: Request) -> str:
    """Real client IP: Cloudflare's header when the direct peer is Cloudflare or a local tunnel
    sidecar, otherwise the (unspoofable) TCP source address. X-Forwarded-For is never read."""
    peer = request.client.host if request.client else None
    if _trust_cf_client_ip(peer):
        for header in ("cf-connecting-ip", "true-client-ip"):
            value = request.headers.get(header)
            if value:
                return value.split(",")[0].strip()
    return peer or "127.0.0.1"


def extract_cf_ray(request: Request) -> str:
    """Extract Cloudflare Ray ID for request tracing."""
    return request.headers.get("cf-ray", "direct")


# ---------------------------------------------------------------- background monitor

def device_is_offline(device: dict, now: float | None = None) -> bool:
    # Count from server start too, so a restart after downtime doesn't instantly flag every phone
    now = now or time.time()
    return now - max(device["last_seen"], SERVER_STARTED_AT) > settings.offline_after_minutes * 60


def check_offline_devices() -> None:
    for device in db.list_devices(settings):
        if device["offline_alerted"] or not device_is_offline(device):
            continue
        db.mark_device_offline_alerted(settings, device["name"])
        hours = (time.time() - device["last_seen"]) / 3600
        detail = f"No heartbeat from {device['name']} for {hours:.1f} hours"
        db.record_log(settings, "WARNING", "Phone offline", detail)
        broker.publish("device", device_view({**device, "offline_alerted": 1}))
        send_alert(settings, f"Phone offline: {device['name']}", f"{detail}. SMS from this phone may not be reaching the relay.")


async def monitor_loop() -> None:
    last_purge = 0.0
    while True:
        try:
            await asyncio.to_thread(check_offline_devices)
            if time.time() - last_purge > PURGE_INTERVAL_SECONDS:
                removed = await asyncio.to_thread(db.purge_old_data, settings)
                last_purge = time.time()
                if removed["messages"]:
                    db.record_log(settings, "INFO", "Retention cleanup", f"Deleted {removed['messages']} messages older than {settings.retention_days} days")
        except Exception:  # noqa: BLE001 - keep monitoring even if one pass fails
            logger.exception("Background monitor pass failed")
        await asyncio.sleep(MONITOR_INTERVAL_SECONDS)


@asynccontextmanager
async def lifespan(app: FastAPI):
    load_persisted_settings(settings, settings.db_path)
    db.init_db(settings)
    logging.getLogger("sms_gateway").setLevel(settings.log_level)
    broker.bind(asyncio.get_running_loop())

    if not settings.api_token and not (settings.cf_access_client_id and settings.cf_access_client_secret):
        logger.warning(
            "SECURITY WARNING: no ingestion credential is configured, so /api/sms and /api/heartbeat "
            "will reject every request. Set SMS_API_TOKEN or Cloudflare Access credentials in .env or Settings."
        )
    logger.info(
        "Gateway ready. Public Tunnel Dashboard Access: %s%s",
        "ENABLED" if settings.allow_tunnel_dashboard else "DISABLED (protected from public tunnel)",
        " with Cloudflare Access SSO" if access.access_sso_configured(settings) else "",
    )
    monitor = asyncio.create_task(monitor_loop())
    yield
    monitor.cancel()


app = FastAPI(title="SMS Ingestion Gateway", lifespan=lifespan)


class PayloadTooLarge(HTTPException):
    # An HTTPException so FastAPI's body parser re-raises it (as a 413) instead of wrapping it in a 400
    def __init__(self, limit: int):
        super().__init__(
            status_code=status.HTTP_413_REQUEST_ENTITY_TOO_LARGE,
            detail=f"Payload exceeds maximum allowed size of {limit} bytes.",
        )


class BodySizeLimitMiddleware:
    """Reject request bodies over max_payload_bytes, including chunked bodies without Content-Length."""
    def __init__(self, app):
        self.app = app

    async def __call__(self, scope, receive, send):
        if scope["type"] != "http":
            await self.app(scope, receive, send)
            return

        limit = settings.max_payload_bytes
        content_length = dict(scope["headers"]).get(b"content-length")
        if content_length is not None:
            try:
                too_large = int(content_length) > limit
            except ValueError:
                too_large = True
            if too_large:
                await self._reject(send, limit)
                return

        received = 0
        response_started = False

        async def limited_receive():
            nonlocal received
            message = await receive()
            if message["type"] == "http.request":
                received += len(message.get("body", b""))
                if received > limit:
                    raise PayloadTooLarge(limit)
            return message

        async def tracking_send(message):
            nonlocal response_started
            if message["type"] == "http.response.start":
                response_started = True
            await send(message)

        try:
            await self.app(scope, limited_receive, tracking_send)
        except PayloadTooLarge:
            if not response_started:
                await self._reject(send, limit)

    @staticmethod
    async def _reject(send, limit: int):
        response = JSONResponse(
            status_code=status.HTTP_413_REQUEST_ENTITY_TOO_LARGE,
            content={"detail": f"Payload exceeds maximum allowed size of {limit} bytes."},
        )

        async def _noop_receive():
            # Sending a response never reads the request body, but the ASGI signature wants a
            # callable receive; a valid empty message keeps the types honest without None.
            return {"type": "http.request", "body": b"", "more_body": False}

        await response({"type": "http"}, _noop_receive, send)


app.add_middleware(BodySizeLimitMiddleware)


@app.exception_handler(RequestValidationError)
async def validation_error_handler(request: Request, exc: RequestValidationError):
    # Don't echo request input back: it may contain message content, and values like NaN
    # are not JSON-serializable (FastAPI's default handler would crash with a 500).
    errors = [{"loc": list(e.get("loc", ())), "msg": e.get("msg", ""), "type": e.get("type", "")} for e in exc.errors()]
    return JSONResponse(status_code=status.HTTP_422_UNPROCESSABLE_CONTENT, content={"detail": errors})


@app.middleware("http")
async def security_headers_middleware(request: Request, call_next):
    response = await call_next(request)
    response.headers["X-Content-Type-Options"] = "nosniff"
    response.headers["X-Frame-Options"] = "DENY"
    response.headers["Referrer-Policy"] = "strict-origin-when-cross-origin"
    return response


app.mount("/static", StaticFiles(directory="static"), name="static")


# ---------------------------------------------------------------- authentication

def is_tunnel_request(request: Request) -> bool:
    return bool(request.headers.get("cf-connecting-ip") or request.headers.get("cf-ray"))


def _is_local_address(ip: str) -> bool:
    """True for loopback, private (LAN) and link-local addresses — the places a browser on this
    network is allowed to reach the login-free dashboard from."""
    try:
        address = ipaddress.ip_address(ip)
    except ValueError:
        return False
    return address.is_loopback or address.is_private or address.is_link_local


def _local_host_allowlist() -> set[str]:
    """Hostnames that always map to this machine: localhost, the machine's own name (and its
    .local mDNS name) and its local interface IPs. Anything else must be added explicitly.
    Deliberately does NOT trust arbitrary *.local / *.lan / bare hostnames — that is what lets a
    DNS-rebinding attack hand a foreign domain to the dashboard."""
    names = {"localhost", "127.0.0.1", "::1"}
    host = ""
    try:
        host = socket.gethostname().lower()
    except OSError:
        host = ""
    if host:
        names.add(host)
        names.add(f"{host}.local")
        try:
            for family, _type, _proto, _canon, sockaddr in socket.getaddrinfo(host, None):
                if family in (socket.AF_INET, socket.AF_INET6):
                    host_part = sockaddr[0] if isinstance(sockaddr[0], str) else str(sockaddr[0])
                    names.add(host_part.strip("[]"))
        except OSError:
            pass
    return names


_LOCAL_HOST_ALLOWLIST = _local_host_allowlist()


def is_trusted_lan_host(request: Request) -> bool:
    """
    The LAN dashboard needs no login, so guard it against DNS-rebinding and internet access:
    the connection must come from a local address, and the Host must be this machine's own
    name/IP (or an explicitly configured one) — never an arbitrary *.local / *.lan name.
    """
    peer = request.client.host if request.client else None
    if not peer or not _is_local_address(peer):
        return False
    host = (request.headers.get("host") or "").strip().lower()
    hostname = host[1:host.find("]")] if host.startswith("[") else host.rsplit(":", 1)[0]
    if not hostname:
        return False
    try:
        ipaddress.ip_address(hostname)
        return _is_local_address(hostname)  # an IP Host is trusted only if it is itself local
    except ValueError:
        pass
    if hostname in _LOCAL_HOST_ALLOWLIST:
        return True
    extra = [h.strip().lower() for h in re.split(r"[,\s]+", settings.dashboard_hosts) if h.strip()]
    return hostname in extra


def enforce_ingestion_rate_limit(request: Request):
    """Per-IP rate limit, evaluated before authentication so token guessing is throttled as well."""
    client_ip = extract_client_ip(request)
    if not rate_limiter.is_allowed(client_ip, settings.rate_limit_per_minute):
        db.record_log(settings, "WARNING", "Rate limit exceeded", f"IP {client_ip} exceeded {settings.rate_limit_per_minute} req/min on {request.url.path}")
        logger.warning("Rate limit exceeded for IP %s on %s", client_ip, request.url.path)
        raise HTTPException(
            status_code=status.HTTP_429_TOO_MANY_REQUESTS,
            detail="Rate limit exceeded. Please throttle your requests.",
        )


def extract_token(authorization: Optional[str], fallback: Optional[str]) -> Optional[str]:
    """Read a token from 'Authorization: Bearer <t>', a raw 'Authorization: <t>', or a fallback header."""
    if authorization and authorization.strip():
        auth_val = authorization.strip()
        if auth_val.lower().startswith("bearer "):
            return auth_val[7:].strip() or None
        return auth_val
    if fallback and fallback.strip():
        return fallback.strip()
    return None


def verify_ingestion_auth(
    request: Request,
    authorization: Annotated[Optional[str], Header()] = None,
    x_api_token: Annotated[Optional[str], Header()] = None,
    cf_access_client_id: Annotated[Optional[str], Header(alias="cf-access-client-id")] = None,
    cf_access_client_secret: Annotated[Optional[str], Header(alias="cf-access-client-secret")] = None,
):
    """
    Authenticate incoming webhook payloads via:
    1. A Cloudflare Access JWT (added by Cloudflare after it validated the phone's service token)
    2. Cloudflare Access Service Token headers (if configured)
    3. Bearer token or X-API-Token header (if SMS_API_TOKEN configured)
    """
    if access.verify_access_jwt(settings, request.headers.get(access.ACCESS_JWT_HEADER)):
        return

    if settings.cf_access_client_id and settings.cf_access_client_secret:
        if (
            cf_access_client_id
            and cf_access_client_secret
            and secrets.compare_digest(cf_access_client_id, settings.cf_access_client_id)
            and secrets.compare_digest(cf_access_client_secret, settings.cf_access_client_secret)
        ):
            return

    # API Token verification (supports single or multiple comma/newline-separated mobile tokens)
    valid_tokens = get_api_tokens(settings.api_token)
    if valid_tokens:
        token = extract_token(authorization, x_api_token)
        if token and any(secrets.compare_digest(token, vt) for vt in valid_tokens):
            return

        logger.warning("Rejected ingestion request from %s: %s token", extract_client_ip(request), "invalid" if token else "missing")
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED if not token else status.HTTP_403_FORBIDDEN,
            detail="Missing or invalid authentication token (Bearer token, X-API-Token, or Cloudflare Access credentials)",
            headers={"WWW-Authenticate": "Bearer"},
        )

    # CF Access is configured but credentials did not match, and there are no API tokens to fall back on
    if settings.cf_access_client_id and settings.cf_access_client_secret:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Missing or invalid Cloudflare Access credentials",
        )

    # Nothing is configured: fail closed. An unauthenticated POST to /api/sms would archive forged
    # messages and forward them to the owner's channels, so a missing credential is a refusal rather
    # than a pass-through, whether the caller arrived through a tunnel or straight at the port.
    logger.warning(
        "Rejected ingestion request from %s: no ingestion credential is configured",
        extract_client_ip(request),
    )
    raise HTTPException(
        status_code=status.HTTP_401_UNAUTHORIZED,
        detail="Authentication required: set SMS_API_TOKEN or Cloudflare Access credentials before accepting SMS.",
        headers={"WWW-Authenticate": "Bearer"},
    )


@dataclass
class Identity:
    method: Literal["local", "cloudflare-access", "admin-token", "admin-session"]
    user: str


def auth_options() -> dict:
    return {"access_sso": access.access_sso_configured(settings), "admin_login": bool(settings.admin_token)}


def authenticate_dashboard(request: Request, authorization: Optional[str], x_admin_token: Optional[str]) -> Identity:
    """
    LAN requests are trusted (with a Host check). Requests through Cloudflare Tunnel need
    allow_tunnel_dashboard plus one of: a valid Cloudflare Access JWT (single sign-on, no second
    password), the admin token, or an admin session cookie. Phone API tokens are never accepted.
    """
    if not is_tunnel_request(request):
        if not is_trusted_lan_host(request):
            raise HTTPException(
                status_code=status.HTTP_403_FORBIDDEN,
                detail="Untrusted Host header. Use the server's IP address, or add this hostname to SMS_DASHBOARD_HOSTS.",
            )
        return Identity("local", "Local network")

    if not settings.allow_tunnel_dashboard:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Dashboard and administrative APIs are blocked via public Cloudflare Tunnel. Access locally or set SMS_ALLOW_TUNNEL_DASHBOARD=true.",
        )

    jwt_token = request.headers.get(access.ACCESS_JWT_HEADER) or request.cookies.get(access.ACCESS_JWT_COOKIE)
    claims = access.verify_access_jwt(settings, jwt_token)
    if claims and access.is_user_token(claims):
        return Identity("cloudflare-access", access.access_identity(claims))
    if claims:
        # A valid service-token JWT (the phone's credential) must never unlock the dashboard
        logger.warning("Rejected Cloudflare Access service token %s for dashboard access", access.access_identity(claims))

    if settings.admin_token:
        token = extract_token(authorization, x_admin_token)
        if token and secrets.compare_digest(token, settings.admin_token):
            return Identity("admin-token", "admin")
        if access.verify_session_cookie(settings.admin_token, request.cookies.get(access.SESSION_COOKIE)):
            return Identity("admin-session", "admin")

    if not settings.admin_token and not access.access_sso_configured(settings):
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Remote dashboard access requires Cloudflare Access SSO (team domain + AUD) or SMS_ADMIN_TOKEN to be configured.",
        )
    raise HTTPException(
        status_code=status.HTTP_401_UNAUTHORIZED,
        detail={"message": "Sign-in required for remote dashboard access", **auth_options()},
    )


def require_dashboard(
    request: Request,
    authorization: Annotated[Optional[str], Header()] = None,
    x_admin_token: Annotated[Optional[str], Header()] = None,
) -> Identity:
    identity = authenticate_dashboard(request, authorization, x_admin_token)
    # Cookie-based auth (Access / session) needs CSRF protection: a custom header can't be sent
    # cross-site without a CORS preflight, which this server never approves.
    if request.method not in SAFE_METHODS and request.headers.get(CSRF_HEADER) != "1":
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail=f"Missing {CSRF_HEADER} header")
    return identity


def optional_dashboard_identity(request: Request, authorization: Optional[str], x_admin_token: Optional[str]) -> Optional[Identity]:
    try:
        return authenticate_dashboard(request, authorization, x_admin_token)
    except HTTPException:
        return None


DashboardUser = Annotated[Identity, Depends(require_dashboard)]


def actor(identity: Identity) -> str:
    return identity.user if identity.method != "local" else "local network"


# Category keys are defined in app/categorize.py; the Literal keeps the API and the UI in sync.
CategoryKey = Literal["important-otp", "important-bank", "spam", "low", "other"]


# ---------------------------------------------------------------- ingestion payloads

def _one_line(value: str) -> str:
    """Collapse line breaks: these values end up in log lines, email headers and alert bodies,
    where a newline from a phone could forge an extra line in any of them."""
    return " ".join(value.split())


class SmsPayload(BaseModel):
    model_config = ConfigDict(extra="ignore")

    sender: str = Field(..., min_length=1, max_length=64)
    message: str = Field(..., min_length=1, max_length=20000)
    timestamp: int = Field(..., gt=0)
    device_name: Optional[str] = Field(None, max_length=120)

    @field_validator("sender", "device_name")
    @classmethod
    def keep_on_one_line(cls, value: str | None) -> str | None:
        return _one_line(value) if value is not None else None


class HeartbeatPayload(BaseModel):
    model_config = ConfigDict(extra="ignore", allow_inf_nan=False)

    type: Literal["heartbeat"] = "heartbeat"
    device_name: str = Field(..., min_length=1, max_length=120)
    device_type: Literal["Android"] = "Android"
    android_version: str = Field(default="Unknown", min_length=1, max_length=120)
    battery_level: int = Field(..., ge=0, le=100)
    is_charging: bool = False
    charge_type: str = Field(default="Unplugged", max_length=40)
    battery_temp_c: float = Field(default=0.0, ge=-100, le=200)
    network_connection_mode: str = Field(default="Wi-Fi", max_length=40)
    signal_status: str = Field(default="Connected", max_length=40)
    ip_address: str = Field(default="Unknown", max_length=45)
    uptime_hours: float = Field(default=0.0, ge=0)
    free_storage_gb: float = Field(default=0.0, ge=0)
    service_enabled: bool = True
    total_received: int = Field(default=0, ge=0)
    total_forwarded: int = Field(default=0, ge=0)
    total_failed: int = Field(default=0, ge=0)
    latency_ms: int = Field(..., ge=0)
    timestamp: int = Field(..., gt=0)
    sent_at_ms: int = Field(default=0, ge=0)

    @field_validator("device_name", "android_version", "charge_type", "network_connection_mode", "signal_status", "ip_address")
    @classmethod
    def keep_on_one_line(cls, value: str) -> str:
        cleaned = _one_line(value)
        if not cleaned:
            raise ValueError("This field cannot be blank")
        return cleaned


def _ingest_payload_kind(value) -> str:
    kind = value.get("type") if isinstance(value, dict) else getattr(value, "type", None)
    return "heartbeat" if kind == "heartbeat" else "sms"


# The companion app posts both SMS and heartbeats to the same URL; route on "type"
# so validation errors describe the payload that was actually sent.
IngestPayload = Annotated[
    Union[Annotated[HeartbeatPayload, Tag("heartbeat")], Annotated[SmsPayload, Tag("sms")]],
    Discriminator(_ingest_payload_kind),
]


# ---------------------------------------------------------------- devices

def device_view(device: dict) -> dict:
    payload = device["payload"]
    now = time.time()
    if device_is_offline(device, now):
        state = "offline"
    elif payload.get("signal_status") == "Connected" and payload.get("service_enabled", True):
        state = "healthy"
    else:
        state = "degraded"
    return {
        **payload,
        "device_name": device["name"],
        "status": state,
        "client_ip": device["client_ip"],
        "cf_ray": device["cf_ray"],
        "first_seen": device["first_seen"],
        "last_seen": device["last_seen"],
        "last_seen_seconds_ago": round(now - device["last_seen"], 1),
    }


def process_heartbeat(payload: HeartbeatPayload, request: Request, background_tasks: BackgroundTasks) -> dict[str, str]:
    client_ip = extract_client_ip(request)
    cf_ray = extract_cf_ray(request)

    known = {d["name"]: d for d in db.list_devices(settings)}
    if payload.device_name not in known and len(known) >= MAX_TRACKED_DEVICES:
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail="Too many devices registered; remove one in the dashboard.")

    was_offline = db.upsert_device(settings, payload.device_name, payload.model_dump(), client_ip, cf_ray)

    charging_info = f", {payload.charge_type}" if payload.is_charging else " (Unplugged)"
    service_status = "ACTIVE" if payload.service_enabled else "PAUSED"
    log_detail = (
        f"Device: {payload.device_name} [{payload.android_version}] ({client_ip}, Ray: {cf_ray}) | "
        f"Battery: {payload.battery_level}%{charging_info} ({payload.battery_temp_c}°C) | "
        f"Net: {payload.network_connection_mode} ({payload.signal_status}) | "
        f"Service: {service_status} | "
        f"Forwarded: {payload.total_forwarded}/{payload.total_received} (Failed: {payload.total_failed}) | "
        f"Latency: {payload.latency_ms}ms"
    )
    db.record_log(settings, "INFO", "Heartbeat received", log_detail)
    logger.info(
        "Received heartbeat from %s [%s] (%s, Ray: %s) with %s%% battery (%s, %s°C, %sms)",
        payload.device_name, payload.android_version, client_ip, cf_ray,
        payload.battery_level, payload.charge_type, payload.battery_temp_c, payload.latency_ms,
    )

    device = next((d for d in db.list_devices(settings) if d["name"] == payload.device_name), None)
    if device:
        broker.publish("device", device_view(device))
    # Watch conditions are checked after the phone has its response: a slow channel must never
    # make the app retry and duplicate the heartbeat.
    background_tasks.add_task(check_watch_rules, settings, payload.device_name, payload.model_dump())
    if was_offline:
        db.record_log(settings, "INFO", "Phone back online", f"{payload.device_name} is sending heartbeats again")
        background_tasks.add_task(
            send_alert, settings, f"Phone back online: {payload.device_name}",
            f"{payload.device_name} is sending heartbeats again (battery {payload.battery_level}%).",
        )
    return {"status": "success"}


# ---------------------------------------------------------------- ingestion endpoints

@app.post(
    "/api/sms",
    status_code=status.HTTP_201_CREATED,
    dependencies=[Depends(enforce_ingestion_rate_limit), Depends(verify_ingestion_auth)],
)
def receive_sms(payload: IngestPayload, request: Request, background_tasks: BackgroundTasks):
    if isinstance(payload, HeartbeatPayload):
        return process_heartbeat(payload, request, background_tasks)

    client_ip = extract_client_ip(request)
    cf_ray = extract_cf_ray(request)
    device_name = payload.device_name or request.headers.get("x-device-name") or request.headers.get("device-name")
    if device_name:
        device_name = device_name.strip()[:120] or None

    otp = extract_otp(payload.message)
    category, source = categorize(settings, payload.sender, payload.message, otp)
    record_id = db.insert_message(
        settings,
        payload.sender,
        payload.message,
        payload.timestamp,
        client_ip=client_ip,
        device_name=device_name,
        category=category,
        category_source=source,
    )
    origin_desc = f" on {device_name}" if device_name else ""
    db.record_log(settings, "INFO", "SMS received", f"Message #{record_id} from {payload.sender}{origin_desc} via {client_ip} (Ray: {cf_ray}) — sorted as {CATEGORY_LABELS[category]}")
    logger.info("Received SMS #%s from %s%s via IP %s (Ray: %s)", record_id, payload.sender, origin_desc, client_ip, cf_ray)

    message = db.get_message(settings, record_id)
    if message is None:
        raise RuntimeError(f"Message #{record_id} could not be re-read after insert")
    broker.publish("message", serialize_message({**message, "deliveries": []}))
    # Forward after responding so slow SMTP/webhooks never make the phone time out and retry (duplicating the SMS)
    background_tasks.add_task(dispatch_message, settings, message)
    return {"status": "success", "id": record_id}


@app.post(
    "/api/heartbeat",
    status_code=status.HTTP_200_OK,
    dependencies=[Depends(enforce_ingestion_rate_limit), Depends(verify_ingestion_auth)],
)
def receive_heartbeat_post(payload: HeartbeatPayload, request: Request, background_tasks: BackgroundTasks):
    return process_heartbeat(payload, request, background_tasks)


# ---------------------------------------------------------------- health (public + legacy)

@app.get("/api/health")
@app.get("/dashboard/api/health")
def get_health(
    request: Request,
    device: Optional[str] = Query(None, description="Specific device name"),
    authorization: Annotated[Optional[str], Header()] = None,
    x_admin_token: Annotated[Optional[str], Header()] = None,
):
    devices = [device_view(d) for d in db.list_devices(settings)]
    overall = "unknown" if not devices else ("healthy" if all(d["status"] == "healthy" for d in devices) else "degraded")

    if not optional_dashboard_identity(request, authorization, x_admin_token):
        # Public uptime checks over the tunnel only learn whether the gateway is up, not phone telemetry or IPs
        return {"status": overall}

    if not devices:
        return {"status": "unknown", "devices_count": 0, "devices": {}}
    selected = next((d for d in devices if d["device_name"] == device), devices[0])
    return {
        **selected,
        "status": overall,
        "devices_count": len(devices),
        "devices": {d["device_name"]: d for d in devices},
        "selected_device": selected["device_name"],
    }


# ---------------------------------------------------------------- dashboard: session

class LoginPayload(BaseModel):
    token: str = Field(..., min_length=1, max_length=500)


@app.get("/dashboard/api/me")
def get_me(identity: DashboardUser):
    return {
        **asdict(identity),
        **auth_options(),
        "can_logout": identity.method in ("admin-session", "cloudflare-access"),
        "logout_url": "/cdn-cgi/access/logout" if identity.method == "cloudflare-access" else None,
    }


@app.post("/dashboard/api/login")
def login(payload: LoginPayload, request: Request, response: Response):
    """Exchange the admin token for an HttpOnly session cookie (used when Cloudflare Access SSO isn't set up)."""
    if request.headers.get(CSRF_HEADER) != "1":
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail=f"Missing {CSRF_HEADER} header")
    client_ip = extract_client_ip(request)
    if not rate_limiter.is_allowed(f"login:{client_ip}", 10):
        raise HTTPException(status_code=status.HTTP_429_TOO_MANY_REQUESTS, detail="Too many sign-in attempts. Try again in a minute.")
    if not settings.admin_token or not secrets.compare_digest(payload.token.strip(), settings.admin_token):
        db.record_log(settings, "WARNING", "Dashboard sign-in failed", f"Invalid admin token from {client_ip}")
        raise HTTPException(status_code=status.HTTP_401_UNAUTHORIZED, detail={"message": "Invalid admin token", **auth_options()})
    value, max_age = access.create_session_cookie(settings.admin_token)
    response.set_cookie(
        access.SESSION_COOKIE, value, max_age=max_age, httponly=True,
        secure=is_tunnel_request(request), samesite="strict", path="/dashboard",
    )
    db.record_log(settings, "INFO", "Dashboard sign-in", f"Admin signed in from {client_ip}")
    return {"ok": True}


@app.post("/dashboard/api/logout")
def logout(response: Response, identity: DashboardUser):
    response.delete_cookie(access.SESSION_COOKIE, path="/dashboard")
    return {"ok": True, "logout_url": "/cdn-cgi/access/logout" if identity.method == "cloudflare-access" else None}


@app.get("/dashboard/api/events")
async def events(request: Request, identity: DashboardUser):
    """Server-Sent Events stream of new messages, deliveries, device updates and logs."""
    queue = broker.subscribe()

    async def stream():
        try:
            yield "retry: 5000\n\n"
            yield "event: hello\ndata: {}\n\n"
            while broker.is_subscribed(queue):
                if await request.is_disconnected():
                    break
                try:
                    event, payload = await asyncio.wait_for(queue.get(), timeout=SSE_KEEPALIVE_SECONDS)
                    yield f"event: {event}\ndata: {payload}\n\n"
                except asyncio.TimeoutError:
                    # Comment line keeps proxies (Cloudflare closes idle connections at ~100s) from timing out
                    yield ": keepalive\n\n"
        finally:
            broker.unsubscribe(queue)

    return StreamingResponse(
        stream(),
        media_type="text/event-stream",
        headers={"Cache-Control": "no-cache, no-transform", "X-Accel-Buffering": "no"},
    )


# ---------------------------------------------------------------- dashboard: messages

def serialize_message(message: dict) -> dict:
    return {**message, "is_read": bool(message.get("is_read")), "otp_code": extract_otp(message["message"])}


@app.get("/api/messages")
@app.get("/dashboard/api/messages")
def get_messages(
    _: DashboardUser,
    q: Optional[str] = Query(None, max_length=200, description="Search query"),
    device: Optional[str] = Query(None, max_length=120),
    sender: Optional[str] = Query(None, max_length=64),
    unread: bool = False,
    category: Optional[CategoryKey] = Query(None, description="Sort messages into one category"),
    before_id: Optional[int] = Query(None, ge=1),
    limit: int = Query(50, ge=1, le=200),
):
    return [serialize_message(m) for m in db.find_messages(settings, q, limit, device, sender, unread, before_id, category)]


@app.get("/dashboard/api/conversations")
def get_conversations(
    _: DashboardUser,
    device: Optional[str] = Query(None, max_length=120),
    q: Optional[str] = Query(None, max_length=200),
):
    conversations = db.find_conversations(settings, device, q)
    for c in conversations:
        c["last_otp"] = extract_otp(c["last_message"] or "")
    return conversations


class BulkMessageAction(BaseModel):
    action: Literal["read", "unread", "delete", "category"]
    ids: list[int] = Field(default_factory=list, max_length=1000)
    sender: Optional[str] = Field(None, max_length=64)
    all: bool = False
    category: Optional[CategoryKey] = None


@app.post("/dashboard/api/messages/bulk")
def bulk_messages(payload: BulkMessageAction, identity: DashboardUser):
    if not payload.ids and not payload.sender and not payload.all:
        raise HTTPException(status_code=400, detail="Specify ids, sender, or all")
    if payload.action == "delete" and payload.all:
        raise HTTPException(status_code=400, detail="Deleting every message at once is not supported; use retention settings")
    if payload.action == "category" and not payload.category:
        raise HTTPException(status_code=400, detail="Pick a category to sort these messages into")
    if payload.action == "delete":
        # A sender match can span every message from that sender, so cap what one request may delete
        if payload.ids:
            count = db.update_messages(settings, "delete", payload.ids)
        else:
            count = db.update_messages(settings, "delete", None, payload.sender, max_rows=MAX_BULK_DELETE_ROWS)
        target = f"conversation {payload.sender}" if payload.sender else f"{count} message(s)"
        capped = f" (capped at {MAX_BULK_DELETE_ROWS}; the rest remain)" if payload.sender and count >= MAX_BULK_DELETE_ROWS else ""
        db.record_log(settings, "INFO", "Messages deleted", f"Deleted {target} ({count} total){capped} by {actor(identity)}")
    elif payload.action == "category":
        category = payload.category
        if category is None:
            raise HTTPException(status_code=400, detail="Pick a category to sort these messages into")
        count = db.update_messages(settings, "category", payload.ids or None, payload.sender, payload.all, category=category)
        db.record_log(settings, "INFO", "Messages re-sorted", f"{count} message(s) set to {CATEGORY_LABELS[category]} by {actor(identity)}")
    else:
        count = db.update_messages(settings, payload.action, payload.ids or None, payload.sender, payload.all)
    broker.publish("messages_changed", {"action": payload.action, "count": count})
    return {"updated": count}


@app.post("/dashboard/api/messages/{message_id}/resend")
def resend_message(message_id: int, background_tasks: BackgroundTasks, identity: DashboardUser):
    message = db.get_message(settings, message_id)
    if not message:
        raise HTTPException(status_code=404, detail="Message not found")
    db.record_log(settings, "INFO", "Resend requested", f"Message #{message_id} by {actor(identity)}")
    background_tasks.add_task(dispatch_message, settings, message)
    return {"queued": True}


# ---------------------------------------------------------------- dashboard: sorting messages

def validate_match_patterns(value: str) -> str:
    """Patterns are comma-separated substrings or /regex/. Compile them here so a broken
    pattern never reaches matching at request time. The length limit matches the one applied
    when a pattern is actually run, so a stored rule always behaves as written."""
    for pattern in re.split(r"[,\n]+", value):
        pattern = pattern.strip()
        if len(pattern) > 2 and pattern.startswith("/") and pattern.endswith("/"):
            inner = pattern[1:-1]
            if len(inner) > MAX_PATTERN_LENGTH:
                raise ValueError(f"Regular expression {pattern} is too long (max {MAX_PATTERN_LENGTH} characters)")
            if is_catastrophic_pattern(inner):
                raise ValueError(f"Unsafe regular expression {pattern}: a repeated group with a quantifier can hang on long messages")
            try:
                re.compile(inner)
            except re.error as error:
                raise ValueError(f"Invalid regular expression {pattern}: {error}") from error
            # The text heuristic above only catches a quantifier written inside the group; a pattern
            # that still cannot match the probe input in time is refused as well.
            if pattern_is_too_slow(inner):
                raise ValueError(f"Unsafe regular expression {pattern}: matching it takes too long on a long message")
    return value.strip()


class PreviewPayload(BaseModel):
    sender: str = Field(..., min_length=1, max_length=64)
    message: str = Field(..., min_length=1, max_length=5000)
    device_name: Optional[str] = Field(None, max_length=120)


@app.get("/dashboard/api/categories")
def get_categories(_: DashboardUser):
    """How many messages sit in each category."""
    return db.category_counts(settings)


class CategoryPayload(BaseModel):
    category: CategoryKey


@app.post("/dashboard/api/messages/{message_id}/category")
def set_message_category(message_id: int, payload: CategoryPayload, identity: DashboardUser):
    """Set a category by hand. A hand-set category is never overwritten by a rule or the auto-sorter."""
    message = db.get_message(settings, message_id)
    if not message:
        raise HTTPException(status_code=404, detail="Message not found")
    sender, body = message["sender"], message["message"]
    # Baseline before the manual override: what the rules/patterns would have said.
    auto_category, _ = categorize(settings, sender, body, extract_otp(body), stored=None)
    db.update_messages(settings, "category", [message_id], category=payload.category)
    db.record_log(settings, "INFO", "Message re-sorted", f"Message #{message_id} set to {CATEGORY_LABELS[payload.category]} by {actor(identity)}")

    if payload.category != auto_category:
        # The owner corrected the auto-sorter — learn a rule so the same mistake stops happening.
        phrase = learned_match_body(body)
        existing = db.list_category_rules(settings)
        if not any(r["match_sender"] == sender and r["match_body"] == phrase and r["category"] == payload.category
                   for r in existing):
            db.save_category_rule(settings, {
                "name": f"Learned: {sender}",
                "enabled": True,
                "match_sender": sender,
                "match_body": phrase,
                "category": payload.category,
            })
            db.record_log(settings, "INFO", "Sorting rule learned",
                          f"“Learned: {sender}” → {CATEGORY_LABELS[payload.category]} by {actor(identity)}")

    broker.publish("category_changed", {"message_id": message_id, "category": payload.category})
    stored = db.get_message(settings, message_id)
    if stored is None:
        raise RuntimeError(f"Message #{message_id} could not be re-read after update")
    return serialize_message(stored)


class CategoryRuleIn(BaseModel):
    name: str = Field(..., min_length=1, max_length=80)
    enabled: bool = True
    match_sender: str = Field("", max_length=500)
    match_body: str = Field("", max_length=500)
    category: CategoryKey

    @field_validator("match_sender", "match_body")
    @classmethod
    def check_regex(cls, value: str) -> str:
        return validate_match_patterns(value)


@app.get("/dashboard/api/category-rules")
def get_category_rules(_: DashboardUser):
    return db.list_category_rules(settings)


@app.post("/dashboard/api/category-rules", status_code=201)
def create_category_rule(data: CategoryRuleIn, identity: DashboardUser):
    rule_id = db.save_category_rule(settings, data.model_dump())
    db.record_log(settings, "INFO", "Sorting rule added", f"\"{data.name}\" → {CATEGORY_LABELS[data.category]} by {actor(identity)}")
    return next(r for r in db.list_category_rules(settings) if r["id"] == rule_id)


@app.put("/dashboard/api/category-rules/{rule_id}")
def update_category_rule(rule_id: int, data: CategoryRuleIn, identity: DashboardUser):
    if not any(r["id"] == rule_id for r in db.list_category_rules(settings)):
        raise HTTPException(status_code=404, detail="Sorting rule not found")
    db.save_category_rule(settings, data.model_dump(), rule_id)
    db.record_log(settings, "INFO", "Sorting rule updated", f"\"{data.name}\" → {CATEGORY_LABELS[data.category]} by {actor(identity)}")
    return next(r for r in db.list_category_rules(settings) if r["id"] == rule_id)


@app.delete("/dashboard/api/category-rules/{rule_id}")
def remove_category_rule(rule_id: int, identity: DashboardUser):
    if not db.delete_category_rule(settings, rule_id):
        raise HTTPException(status_code=404, detail="Sorting rule not found")
    db.record_log(settings, "INFO", "Sorting rule removed", f"Rule #{rule_id} removed by {actor(identity)}")
    return {"ok": True}


def _csv_safe(value: Any) -> Any:
    # Neutralize spreadsheet formula injection (cells starting with = + - @)
    if isinstance(value, str) and value[:1] in ("=", "+", "-", "@", "\t", "\r"):
        return "'" + value
    return value


@app.get("/dashboard/api/messages/export.csv")
def export_messages(
    identity: DashboardUser,
    q: Optional[str] = Query(None, max_length=200),
    device: Optional[str] = Query(None, max_length=120),
    sender: Optional[str] = Query(None, max_length=64),
    category: Optional[CategoryKey] = Query(None),
):
    rows = db.iter_messages_for_export(settings, q, device, sender, category)
    header = ["id", "received_at", "sender", "device_name", "message", "otp_code", "client_ip", "is_read", "category"]
    exported = 0

    def stream():
        # Chunked so a large archive never sits in memory as one string; the log is written once the
        # last row has actually reached the client.
        nonlocal exported
        buffer = io.StringIO()
        writer = csv.writer(buffer)
        writer.writerow(header)
        pending = 1
        for m in rows:
            writer.writerow([_csv_safe(v) for v in (
                m["id"], m["received_at"], m["sender"], m["device_name"] or "", m["message"],
                extract_otp(m["message"]) or "", m["client_ip"] or "", int(bool(m["is_read"])), m.get("category", "other"),
            )])
            exported += 1
            pending += 1
            if pending >= 200:
                yield buffer.getvalue()
                buffer = io.StringIO()
                writer = csv.writer(buffer)
                pending = 0
        if pending:
            yield buffer.getvalue()
        db.record_log(settings, "INFO", "Messages exported", f"{exported} message(s) exported as CSV by {actor(identity)}")

    filename = f"sms-export-{time.strftime('%Y%m%d-%H%M%S')}.csv"
    return StreamingResponse(
        stream(),
        media_type="text/csv; charset=utf-8",
        headers={"Content-Disposition": f'attachment; filename="{filename}"', "Cache-Control": "no-store"},
    )


@app.get("/dashboard/api/stats")
def get_stats(_: DashboardUser, tz_offset: int = Query(0, ge=-900, le=900, description="Minutes east of UTC")):
    stats = db.message_stats(settings, tz_offset)
    devices = [device_view(d) for d in db.list_devices(settings)]
    stats["devices"] = {
        "total": len(devices),
        "healthy": sum(d["status"] == "healthy" for d in devices),
        "degraded": sum(d["status"] == "degraded" for d in devices),
        "offline": sum(d["status"] == "offline" for d in devices),
    }
    return stats


# ---------------------------------------------------------------- dashboard: devices

@app.get("/api/devices")
@app.get("/dashboard/api/devices")
def get_devices(_: DashboardUser):
    """Return all registered mobile devices and their latest status."""
    return [device_view(d) for d in db.list_devices(settings)]


@app.get("/dashboard/api/device-history")
def get_device_history(
    _: DashboardUser,
    device: str = Query(..., max_length=120),
    hours: int = Query(72, ge=1, le=24 * 30),
):
    return db.device_history(settings, device, hours)


@app.delete("/dashboard/api/devices")
def remove_device(identity: DashboardUser, device: str = Query(..., max_length=120)):
    if not db.delete_device(settings, device):
        raise HTTPException(status_code=404, detail="Device not found")
    db.record_log(settings, "INFO", "Device removed", f"{device} removed by {actor(identity)}")
    broker.publish("device_removed", {"device_name": device})
    return {"ok": True}


# ---------------------------------------------------------------- dashboard: phone watch

class WatchRuleIn(BaseModel):
    model_config = ConfigDict(extra="ignore", allow_inf_nan=False)

    name: str = Field(..., min_length=1, max_length=80)
    device: Optional[str] = Field(None, max_length=120)
    metric: str
    operator: Literal["below", "above"] = "below"
    threshold: float = Field(0.0, ge=0)
    require_not_charging: bool = False
    channels: list[str] = Field(default_factory=list, max_length=20)
    repeat_minutes: int = Field(0, ge=0, le=1440)
    notify_recovery: bool = True
    enabled: bool = True

    @field_validator("metric")
    @classmethod
    def check_metric(cls, value: str) -> str:
        if value not in WATCH_METRICS:
            raise ValueError(f"Unknown metric {value}")
        return value

    @model_validator(mode="after")
    def check_threshold_range(self) -> "WatchRuleIn":
        spec = WATCH_METRICS[self.metric]
        if spec.get("numeric") and not (spec.get("min", 0) <= self.threshold <= spec.get("max", 100)):
            raise ValueError(f"{spec['label']} must be between {spec['min']} and {spec['max']}")
        return self


def validate_watch_rule(data: WatchRuleIn) -> None:
    spec = WATCH_METRICS[data.metric]
    if not spec.get("numeric") and data.operator != "below":
        raise HTTPException(status_code=422, detail=f"{spec['label']} has no threshold to compare against")
    known = {BUILTIN_EMAIL_ID} | {str(c["id"]) for c in db.list_channels(settings)}
    unknown = [c for c in data.channels if c not in known]
    if unknown:
        raise HTTPException(status_code=422, detail=f"Unknown channel(s): {', '.join(unknown)}")
    if data.device:
        names = {d["name"] for d in db.list_devices(settings)}
        if data.device not in names:
            raise HTTPException(status_code=422, detail=f"No phone named {data.device} is registered yet")


def watch_rule_view(rule: dict) -> dict:
    """Attach the current reading for each phone so the dashboard can show the dial live."""
    devices = [device_view(d) for d in db.list_devices(settings)]
    readings = []
    for device in devices:
        if rule["device"] and rule["device"] != device["device_name"]:
            continue
        tripped, value = current_value(rule, device)
        readings.append({"device_name": device["device_name"], "value": value, "tripped": tripped})
    return {**rule, "readings": readings, "sentence": describe_rule(rule, settings)}


@app.get("/dashboard/api/watch-metrics")
def get_watch_metrics(_: DashboardUser):
    return {"metrics": WATCH_METRICS, "presets": PRESETS}


@app.get("/dashboard/api/watch-rules")
def get_watch_rules(_: DashboardUser):
    return [watch_rule_view(r) for r in db.list_watch_rules(settings)]


@app.post("/dashboard/api/watch-rules", status_code=201)
def create_watch_rule(data: WatchRuleIn, identity: DashboardUser):
    if len(db.list_watch_rules(settings)) >= MAX_WATCH_RULES:
        raise HTTPException(status_code=409, detail=f"There are already {MAX_WATCH_RULES} watch alerts. Delete one before adding another.")
    validate_watch_rule(data)
    rule_id = db.save_watch_rule(settings, data.model_dump())
    rule = db.get_watch_rule(settings, rule_id)
    if rule is None:
        raise RuntimeError(f"Watch alert #{rule_id} could not be re-read after insert")
    db.record_log(settings, "INFO", "Watch alert added", f"{describe_rule(rule, settings)} by {actor(identity)}")
    return watch_rule_view(rule)


@app.put("/dashboard/api/watch-rules/{rule_id}")
def update_watch_rule(rule_id: int, data: WatchRuleIn, identity: DashboardUser):
    if not db.get_watch_rule(settings, rule_id):
        raise HTTPException(status_code=404, detail="Watch alert not found")
    validate_watch_rule(data)
    db.save_watch_rule(settings, data.model_dump(), rule_id)
    rule = db.get_watch_rule(settings, rule_id)
    if rule is None:
        raise RuntimeError(f"Watch alert #{rule_id} could not be re-read after update")
    db.record_log(settings, "INFO", "Watch alert updated", f"{describe_rule(rule, settings)} by {actor(identity)}")
    return watch_rule_view(rule)


@app.delete("/dashboard/api/watch-rules/{rule_id}")
def remove_watch_rule(rule_id: int, identity: DashboardUser):
    rule = db.get_watch_rule(settings, rule_id)
    if not rule or not db.delete_watch_rule(settings, rule_id):
        raise HTTPException(status_code=404, detail="Watch alert not found")
    db.record_log(settings, "INFO", "Watch alert removed", f"\"{rule['name']}\" removed by {actor(identity)}")
    return {"ok": True}


@app.post("/dashboard/api/watch-rules/preview")
def preview_watch_rule(data: WatchRuleIn, _: DashboardUser):
    """Check a condition against the latest heartbeat of each matching phone. Nothing is sent."""
    validate_watch_rule(data)
    devices = [device_view(d) for d in db.list_devices(settings)]
    targets = [d for d in devices if not data.device or d["device_name"] == data.device]
    rule = data.model_dump()
    readings = [{"device_name": d["device_name"], "value": current_value(rule, d)[1],
                 "tripped": current_value(rule, d)[0]} for d in targets]
    channels = [channel["name"] for channel in resolve_channels(settings, rule["channels"])]
    return {"sentence": describe_rule(rule, settings), "readings": readings, "channels_sent": channels}


# ---------------------------------------------------------------- dashboard: logs & settings

@app.get("/api/logs")
@app.get("/dashboard/api/logs")
def get_logs(
    _: DashboardUser,
    limit: int = Query(100, ge=1, le=500),
    level: Optional[Literal["DEBUG", "INFO", "WARNING", "ERROR", "CRITICAL"]] = None,
    q: Optional[str] = Query(None, max_length=200),
):
    return db.find_logs(settings, limit, level, q)


@app.get("/api/settings")
@app.get("/dashboard/api/settings")
def get_settings(_: DashboardUser):
    return public_settings(settings)


@app.put("/api/settings")
@app.put("/dashboard/api/settings")
def update_settings(update: SettingsUpdate, identity: DashboardUser):
    if not update.api_token:
        update.api_token = settings.api_token
    if not update.admin_token:
        update.admin_token = settings.admin_token
    if not update.cf_access_client_secret:
        update.cf_access_client_secret = settings.cf_access_client_secret
    if not update.smtp_password:
        update.smtp_password = settings.smtp_password
    save_settings(settings, update)
    db.init_db(settings)
    db.record_log(settings, "INFO", "Configuration updated", f"Settings changed by {actor(identity)}")
    return public_settings(settings)


class EmailTestPayload(BaseModel):
    forwarding_email: Optional[str] = None
    smtp_host: Optional[str] = None
    smtp_port: Optional[int] = None
    smtp_username: Optional[str] = None
    smtp_password: Optional[str] = None
    smtp_from: Optional[str] = None
    smtp_use_tls: Optional[bool] = None


@app.post("/api/email/test")
@app.post("/dashboard/api/email/test")
def test_email(payload: EmailTestPayload, _: DashboardUser):
    success, message = send_test_email(
        settings=settings,
        override_forwarding_email=payload.forwarding_email,
        override_smtp_host=payload.smtp_host,
        override_smtp_port=payload.smtp_port,
        override_smtp_username=payload.smtp_username,
        override_smtp_password=payload.smtp_password,
        override_smtp_from=payload.smtp_from,
        override_smtp_use_tls=payload.smtp_use_tls,
    )
    level = "INFO" if success else "WARNING"
    db.record_log(settings, level, "Email test attempt", message)
    if not success:
        return JSONResponse(status_code=400, content={"success": False, "message": message})
    return {"success": True, "message": message}


# ---------------------------------------------------------------- dashboard: channels

class ChannelIn(BaseModel):
    name: str = Field(..., min_length=1, max_length=80)
    type: str
    config: dict[str, Any] = Field(default_factory=dict)
    enabled: bool = True
    is_default: bool = True
    alerts: bool = True


class ChannelTest(ChannelIn):
    id: Optional[int] = None


def public_channel(channel: dict) -> dict:
    return {**channel, "builtin": False, "config": masked_config(channel["type"], channel["config"])}


def merged_channel_config(data: ChannelIn, existing: Optional[dict]) -> dict:
    config = dict(data.config)
    # Blank secret fields mean "keep the stored value" (secrets are never sent to the browser)
    if existing and existing["type"] == data.type:
        for key in secret_keys(data.type):
            if not str(config.get(key) or "").strip():
                config[key] = existing["config"].get(key, "")
    try:
        return validate_config(data.type, config)
    except ValueError as error:
        raise HTTPException(status_code=422, detail=str(error)) from error


@app.get("/dashboard/api/channel-types")
def get_channel_types(_: DashboardUser):
    return CHANNEL_TYPES


@app.get("/dashboard/api/channels")
def get_channels(_: DashboardUser):
    builtin = builtin_email_channel(settings)
    builtin["configured"] = builtin["enabled"]
    return [builtin] + [public_channel(c) for c in db.list_channels(settings)]


@app.post("/dashboard/api/channels", status_code=201)
def create_channel(data: ChannelIn, identity: DashboardUser):
    config = merged_channel_config(data, None)
    channel_id = db.save_channel(settings, {**data.model_dump(), "config": config})
    db.record_log(settings, "INFO", "Channel added", f"{CHANNEL_TYPES[data.type]['label']} channel \"{data.name}\" added by {actor(identity)}")
    channel = db.get_channel(settings, channel_id)
    if channel is None:
        raise RuntimeError(f"Channel #{channel_id} could not be re-read after insert")
    return public_channel(channel)


@app.put("/dashboard/api/channels/{channel_id}")
def update_channel(channel_id: int, data: ChannelIn, identity: DashboardUser):
    existing = db.get_channel(settings, channel_id)
    if not existing:
        raise HTTPException(status_code=404, detail="Channel not found")
    config = merged_channel_config(data, existing)
    db.save_channel(settings, {**data.model_dump(), "config": config}, channel_id)
    db.record_log(settings, "INFO", "Channel updated", f"Channel \"{data.name}\" updated by {actor(identity)}")
    channel = db.get_channel(settings, channel_id)
    if channel is None:
        raise RuntimeError(f"Channel #{channel_id} could not be re-read after update")
    return public_channel(channel)


@app.delete("/dashboard/api/channels/{channel_id}")
def remove_channel(channel_id: int, identity: DashboardUser):
    existing = db.get_channel(settings, channel_id)
    if not existing or not db.delete_channel(settings, channel_id):
        raise HTTPException(status_code=404, detail="Channel not found")
    db.record_log(settings, "INFO", "Channel removed", f"Channel \"{existing['name']}\" removed by {actor(identity)}")
    return {"ok": True}


@app.post("/dashboard/api/channels/test")
def test_channel(data: ChannelTest, identity: DashboardUser):
    """Send a test notification using the submitted (possibly unsaved) channel settings."""
    existing = db.get_channel(settings, data.id) if data.id else None
    config = merged_channel_config(data, existing)
    notification = Notification(
        title="SMS Relay test notification",
        body="If you can read this, the channel is configured correctly.",
        sender="SMS Relay",
        otp="123456",
        kind="test",
    )
    ok, error = send_to_channel(settings, {"type": data.type, "config": config, "name": data.name}, notification)
    db.record_log(settings, "INFO" if ok else "WARNING", "Channel test", f"\"{data.name}\" ({data.type}): {'sent' if ok else error}")
    if not ok:
        return JSONResponse(status_code=400, content={"success": False, "message": error})
    return {"success": True, "message": f"Test notification sent via {data.name}."}


@app.post("/dashboard/api/channels/email/test")
def test_builtin_email(_: DashboardUser):
    success, message = send_test_email(settings=settings)
    db.record_log(settings, "INFO" if success else "WARNING", "Email test attempt", message)
    if not success:
        return JSONResponse(status_code=400, content={"success": False, "message": message})
    return {"success": True, "message": message}


# ──────────────────────────────────────────────────────────────── dashboard: contacts & groups

class ContactIn(BaseModel):
    name: str = Field(..., min_length=1, max_length=64)
    email: EmailStr


class GroupIn(BaseModel):
    name: str = Field(..., min_length=1, max_length=80)
    member_ids: list[int] = Field(default_factory=list, max_length=200)


def _validate_member_ids(member_ids: list[int]) -> None:
    missing = [cid for cid in member_ids if not db.get_contact(settings, cid)]
    if missing:
        raise HTTPException(status_code=422, detail=f"Unknown contacts: {', '.join(str(cid) for cid in missing)}")


@app.get("/dashboard/api/contacts")
def get_contacts(_: DashboardUser):
    return db.list_contacts(settings)


@app.post("/dashboard/api/contacts", status_code=201)
def create_contact(data: ContactIn, identity: DashboardUser):
    contact_id = db.save_contact(settings, {"name": data.name, "email": str(data.email)})
    db.record_log(settings, "INFO", "Contact added", f"Contact \"{data.name}\" added by {actor(identity)}")
    return db.get_contact(settings, contact_id)


@app.put("/dashboard/api/contacts/{contact_id}")
def update_contact(contact_id: int, data: ContactIn, identity: DashboardUser):
    if not db.get_contact(settings, contact_id):
        raise HTTPException(status_code=404, detail="Contact not found")
    db.save_contact(settings, {"name": data.name, "email": str(data.email)}, contact_id)
    db.record_log(settings, "INFO", "Contact updated", f"Contact \"{data.name}\" updated by {actor(identity)}")
    return db.get_contact(settings, contact_id)


@app.delete("/dashboard/api/contacts/{contact_id}")
def remove_contact(contact_id: int, identity: DashboardUser):
    existing = db.get_contact(settings, contact_id)
    if not existing or not db.delete_contact(settings, contact_id):
        raise HTTPException(status_code=404, detail="Contact not found")
    db.record_log(settings, "INFO", "Contact removed", f"Contact \"{existing['name']}\" removed by {actor(identity)}")
    return {"ok": True}


@app.get("/dashboard/api/contact-groups")
def get_contact_groups(_: DashboardUser):
    return db.list_contact_groups(settings)


@app.get("/dashboard/api/contact-groups/{group_id}")
def get_contact_group(group_id: int, _: DashboardUser):
    group = db.get_contact_group(settings, group_id)
    if not group:
        raise HTTPException(status_code=404, detail="Contact group not found")
    return group


@app.post("/dashboard/api/contact-groups", status_code=201)
def create_contact_group(data: GroupIn, identity: DashboardUser):
    _validate_member_ids(data.member_ids)
    group_id = db.save_contact_group(settings, {"name": data.name, "member_ids": data.member_ids})
    db.record_log(settings, "INFO", "Contact group added", f"Group \"{data.name}\" ({len(data.member_ids)} members) added by {actor(identity)}")
    return db.get_contact_group(settings, group_id)


@app.put("/dashboard/api/contact-groups/{group_id}")
def update_contact_group(group_id: int, data: GroupIn, identity: DashboardUser):
    existing = db.get_contact_group(settings, group_id)
    if not existing:
        raise HTTPException(status_code=404, detail="Contact group not found")
    _validate_member_ids(data.member_ids)
    db.save_contact_group(settings, {"name": data.name, "member_ids": data.member_ids}, group_id)
    db.record_log(settings, "INFO", "Contact group updated", f"Group \"{data.name}\" updated by {actor(identity)}")
    return db.get_contact_group(settings, group_id)


@app.delete("/dashboard/api/contact-groups/{group_id}")
def remove_contact_group(group_id: int, identity: DashboardUser):
    existing = db.get_contact_group(settings, group_id)
    if not existing or not db.delete_contact_group(settings, group_id):
        raise HTTPException(status_code=404, detail="Contact group not found")
    db.record_log(settings, "INFO", "Contact group removed", f"Group \"{existing['name']}\" removed by {actor(identity)}")
    return {"ok": True}


# ---------------------------------------------------------------- dashboard: rules

class RuleIn(BaseModel):
    name: str = Field(..., min_length=1, max_length=80)
    enabled: bool = True
    match_sender: str = Field("", max_length=500)
    match_body: str = Field("", max_length=500)
    match_device: str = Field("", max_length=500)
    match_category: str = Field("", max_length=20)
    otp_only: bool = False
    action: Literal["forward", "drop"] = "forward"
    channel_ids: list[str] = Field(default_factory=list, max_length=20)
    # Each email role takes a list of group ids; dispatch unions the members. Duplicates in a
    # payload are allowed — dedup happens when addresses are assembled.
    email_to_group_ids: list[int] = Field(default_factory=list, max_length=50)
    email_cc_group_ids: list[int] = Field(default_factory=list, max_length=50)
    email_bcc_group_ids: list[int] = Field(default_factory=list, max_length=50)

    @field_validator("match_sender", "match_body", "match_device")
    @classmethod
    def check_regex(cls, value: str) -> str:
        return validate_match_patterns(value)

    @field_validator("match_category")
    @classmethod
    def check_category(cls, value: str) -> str:
        value = value.strip().lower()
        if value and value not in CATEGORY_KEYS:
            raise ValueError(f"Unknown category {value}")
        return value

    @model_validator(mode="after")
    def check_email_groups(self):
        # The model layer can't know about the database, so the referenced groups are checked
        # here against the live store — a stale id would otherwise send to nothing forever.
        from app import database as _db
        referenced = {*self.email_to_group_ids, *self.email_cc_group_ids, *self.email_bcc_group_ids}
        missing = [g for g in sorted(referenced) if not _db.get_contact_group(settings, g)]
        if missing:
            raise ValueError(f"Unknown contact group(s): {', '.join(str(g) for g in missing)}")
        return self


class ReorderPayload(BaseModel):
    ids: list[int] = Field(..., max_length=500)


def validate_rule_channels(data: RuleIn) -> None:
    if data.action == "forward" and not data.channel_ids:
        raise HTTPException(status_code=422, detail="Choose at least one channel, or use the 'archive only' action")
    known = {BUILTIN_EMAIL_ID} | {str(c["id"]) for c in db.list_channels(settings)}
    unknown = [c for c in data.channel_ids if c not in known]
    if unknown:
        raise HTTPException(status_code=422, detail=f"Unknown channel(s): {', '.join(unknown)}")


@app.get("/dashboard/api/rules")
def get_rules(_: DashboardUser):
    return db.list_rules(settings)


@app.post("/dashboard/api/rules", status_code=201)
def create_rule(data: RuleIn, identity: DashboardUser):
    validate_rule_channels(data)
    rule_id = db.save_rule(settings, data.model_dump())
    db.record_log(settings, "INFO", "Rule added", f"Rule \"{data.name}\" added by {actor(identity)}")
    return next(r for r in db.list_rules(settings) if r["id"] == rule_id)


@app.put("/dashboard/api/rules/{rule_id}")
def update_rule(rule_id: int, data: RuleIn, identity: DashboardUser):
    if not any(r["id"] == rule_id for r in db.list_rules(settings)):
        raise HTTPException(status_code=404, detail="Rule not found")
    validate_rule_channels(data)
    db.save_rule(settings, data.model_dump(), rule_id)
    db.record_log(settings, "INFO", "Rule updated", f"Rule \"{data.name}\" updated by {actor(identity)}")
    return next(r for r in db.list_rules(settings) if r["id"] == rule_id)


@app.delete("/dashboard/api/rules/{rule_id}")
def remove_rule(rule_id: int, identity: DashboardUser):
    if not db.delete_rule(settings, rule_id):
        raise HTTPException(status_code=404, detail="Rule not found")
    db.record_log(settings, "INFO", "Rule removed", f"Rule #{rule_id} removed by {actor(identity)}")
    return {"ok": True}


@app.post("/dashboard/api/rules/reorder")
def reorder_rules(payload: ReorderPayload, _: DashboardUser):
    db.reorder_rules(settings, payload.ids)
    return db.list_rules(settings)


@app.post("/dashboard/api/rules/preview")
def preview_rules(payload: PreviewPayload, _: DashboardUser):
    """Show which rule and channels a hypothetical SMS would be routed to, and how it would be sorted."""
    decision = resolve_destinations(settings, payload.sender, payload.message, payload.device_name)
    names = {BUILTIN_EMAIL_ID: builtin_email_channel(settings)["name"]}
    names.update({str(c["id"]): c["name"] for c in db.list_channels(settings)})
    return {
        **decision,
        "channels": [names.get(c, c) for c in decision["channel_ids"]],
        # Who each email channel would actually receive it under the rule's group overrides,
        # so the UI can show the real recipients instead of the channels' defaults.
        "email_recipients": rule_email_recipients(settings, decision),
        "category_label": CATEGORY_LABELS.get(decision.get("category") or "", "Unsorted"),
    }


# ---------------------------------------------------------------- pages

def require_dashboard_page(request: Request) -> None:
    if is_tunnel_request(request):
        if not settings.allow_tunnel_dashboard:
            raise HTTPException(
                status_code=status.HTTP_403_FORBIDDEN,
                detail="Dashboard is restricted to local network access. To enable via tunnel, set SMS_ALLOW_TUNNEL_DASHBOARD=true.",
            )
    elif not is_trusted_lan_host(request):
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Untrusted Host header. Use the server's IP address, or add this hostname to SMS_DASHBOARD_HOSTS.",
        )


@app.get("/")
def index(request: Request):
    return RedirectResponse(url="/dashboard/", status_code=307)


@app.get("/dashboard")
def dashboard_redirect():
    return RedirectResponse(url="/dashboard/", status_code=307)


@app.get("/dashboard/", response_class=FileResponse)
def dashboard_view(request: Request):
    require_dashboard_page(request)
    return FileResponse(
        "static/index.html",
        headers={
            "Cache-Control": "no-cache, no-store, must-revalidate",
            "Pragma": "no-cache",
            "Expires": "0",
            "Content-Security-Policy": DASHBOARD_CSP,
        },
    )


@app.get("/dashboard/manifest.webmanifest")
def manifest(request: Request):
    require_dashboard_page(request)
    return FileResponse("static/manifest.webmanifest", media_type="application/manifest+json")


@app.get("/dashboard/sw.js")
def service_worker(request: Request):
    require_dashboard_page(request)
    return FileResponse(
        "static/sw.js",
        media_type="text/javascript",
        headers={"Cache-Control": "no-cache", "Service-Worker-Allowed": "/dashboard/"},
    )


if __name__ == "__main__":
    import uvicorn

    uvicorn.run("main:app", host=settings.host, port=settings.port, reload=False, timeout_graceful_shutdown=5, proxy_headers=False)
