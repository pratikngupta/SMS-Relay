import logging
import re
import secrets
import time
from collections import defaultdict
from contextlib import asynccontextmanager
from typing import Annotated, Literal, Optional

from fastapi import Depends, FastAPI, Header, HTTPException, Query, Request, status
from fastapi.responses import FileResponse, JSONResponse, RedirectResponse
from pydantic import BaseModel, Field
from starlette.staticfiles import StaticFiles

from app.config import Settings, SettingsUpdate, get_api_tokens, load_persisted_settings, public_settings, save_settings
from app.database import find_logs, find_messages, init_db, insert_message, record_log
from app.email_forwarder import forward_sms, send_test_email


settings = Settings()
logging.basicConfig(
    level=settings.log_level,
    format="%(asctime)s [%(levelname)s] %(name)s: %(message)s",
)
logger = logging.getLogger("sms_gateway")


class InMemoryRateLimiter:
    """Sliding-window in-memory rate limiter per IP address."""
    def __init__(self):
        self.requests: dict[str, list[float]] = defaultdict(list)

    def is_allowed(self, key: str, max_requests: int, window_seconds: int = 60) -> bool:
        if max_requests <= 0:
            return True
        now = time.time()
        window_start = now - window_seconds
        valid_requests = [ts for ts in self.requests[key] if ts > window_start]
        if len(valid_requests) >= max_requests:
            self.requests[key] = valid_requests
            return False
        valid_requests.append(now)
        self.requests[key] = valid_requests
        return True


rate_limiter = InMemoryRateLimiter()


def extract_client_ip(request: Request) -> str:
    """Extract real client IP prioritizing Cloudflare headers."""
    cf_ip = request.headers.get("cf-connecting-ip")
    if cf_ip:
        return cf_ip.strip()
    true_client_ip = request.headers.get("true-client-ip")
    if true_client_ip:
        return true_client_ip.strip()
    xff = request.headers.get("x-forwarded-for")
    if xff:
        return xff.split(",")[0].strip()
    if request.client:
        return request.client.host
    return "127.0.0.1"


def extract_cf_ray(request: Request) -> str:
    """Extract Cloudflare Ray ID for request tracing."""
    return request.headers.get("cf-ray", "direct")


@asynccontextmanager
async def lifespan(app: FastAPI):
    load_persisted_settings(settings, settings.db_path)
    init_db(settings)
    logging.getLogger("sms_gateway").setLevel(settings.log_level)

    if not settings.api_token:
        logger.warning(
            "SECURITY WARNING: SMS_API_TOKEN is empty! /api/sms is open to anyone on the internet. "
            "Please configure an API token in .env or Settings."
        )
    logger.info(
        "Gateway ready. Public Tunnel Dashboard Access: %s",
        "ENABLED" if settings.allow_tunnel_dashboard else "DISABLED (protected from public tunnel)",
    )
    yield


app = FastAPI(title="SMS Ingestion Gateway", lifespan=lifespan)


@app.middleware("http")
async def security_and_limit_middleware(request: Request, call_next):
    # Enforce request payload size limit for POST requests
    if request.method == "POST":
        content_length = request.headers.get("content-length")
        if content_length and int(content_length) > settings.max_payload_bytes:
            return JSONResponse(
                status_code=status.HTTP_413_REQUEST_ENTITY_TOO_LARGE,
                content={"detail": f"Payload exceeds maximum allowed size of {settings.max_payload_bytes} bytes."},
            )

    response = await call_next(request)
    response.headers["X-Content-Type-Options"] = "nosniff"
    response.headers["X-Frame-Options"] = "DENY"
    response.headers["Referrer-Policy"] = "strict-origin-when-cross-origin"
    return response


app.mount("/static", StaticFiles(directory="static"), name="static")


def verify_ingestion_auth(
    request: Request,
    authorization: Annotated[Optional[str], Header()] = None,
    x_api_token: Annotated[Optional[str], Header()] = None,
    cf_access_client_id: Annotated[Optional[str], Header(alias="cf-access-client-id")] = None,
    cf_access_client_secret: Annotated[Optional[str], Header(alias="cf-access-client-secret")] = None,
):
    """
    Authenticate incoming webhook payloads via:
    1. Cloudflare Access Service Token headers (if configured)
    2. Bearer token or X-API-Token header (if SMS_API_TOKEN configured)
    """
    is_external_tunnel = bool(request.headers.get("cf-connecting-ip") or request.headers.get("cf-ray"))

    # 1. Cloudflare Access Service Token verification
    if settings.cf_access_client_id and settings.cf_access_client_secret:
        if (
            cf_access_client_id
            and cf_access_client_secret
            and secrets.compare_digest(cf_access_client_id, settings.cf_access_client_id)
            and secrets.compare_digest(cf_access_client_secret, settings.cf_access_client_secret)
        ):
            return

    # 2. API Token verification (supports single or multiple comma/newline-separated mobile tokens)
    valid_tokens = [t.strip() for t in re.split(r"[,;\n]+", settings.api_token) if t.strip()]
    if valid_tokens:
        token = None
        if authorization:
            auth_val = authorization.strip()
            if auth_val.lower().startswith("bearer "):
                token = auth_val[7:].strip()
            else:
                token = auth_val
        elif x_api_token:
            token = x_api_token.strip()

        if token and any(secrets.compare_digest(token, vt) for vt in valid_tokens):
            return

        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED if not token else status.HTTP_403_FORBIDDEN,
            detail="Missing or invalid authentication token (Bearer token, X-API-Token, or Cloudflare Access credentials)",
            headers={"WWW-Authenticate": "Bearer"},
        )

    # 3. If neither CF Access nor API token is configured on server:
    if is_external_tunnel:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Authentication required: SMS_API_TOKEN or Cloudflare Access credentials must be configured to receive requests over Cloudflare Tunnel.",
        )


def verify_dashboard_access(
    request: Request,
    authorization: Annotated[Optional[str], Header()] = None,
    x_admin_token: Annotated[Optional[str], Header()] = None,
):
    """
    Safeguard dashboard data and settings from public tunnel access.
    If the request originated via Cloudflare Tunnel (CF-Connecting-IP present),
    block access unless allow_tunnel_dashboard is True and admin_token matches.
    """
    is_external_tunnel = bool(request.headers.get("cf-connecting-ip") or request.headers.get("cf-ray"))

    if is_external_tunnel and not settings.allow_tunnel_dashboard:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Dashboard and administrative APIs are blocked via public Cloudflare Tunnel. Access locally or set SMS_ALLOW_TUNNEL_DASHBOARD=true.",
        )

    if is_external_tunnel and settings.admin_token:
        token = None
        if authorization:
            auth_val = authorization.strip()
            if auth_val.lower().startswith("bearer "):
                token = auth_val[7:].strip()
            else:
                token = auth_val
        elif x_admin_token:
            token = x_admin_token.strip()

        valid_tokens = [t.strip() for t in re.split(r"[,;\n]+", settings.api_token) if t.strip()]
        token_match = token and (
            secrets.compare_digest(token, settings.admin_token)
            or any(secrets.compare_digest(token, vt) for vt in valid_tokens)
        )
        if not token_match:
            raise HTTPException(
                status_code=status.HTTP_401_UNAUTHORIZED,
                detail="Unauthorized: Admin token required for external dashboard access",
            )


class SmsPayload(BaseModel):
    sender: str = Field(..., min_length=1, max_length=64)
    message: str = Field(..., min_length=1)
    timestamp: int = Field(..., gt=0)
    device_name: Optional[str] = Field(None, max_length=120)


class HeartbeatPayload(BaseModel):
    type: Literal["heartbeat"] = "heartbeat"
    device_name: str = Field(..., min_length=1, max_length=120)
    device_type: Literal["Android"] = "Android"
    android_version: str = Field(default="Unknown", min_length=1, max_length=120)
    battery_level: int = Field(..., ge=0, le=100)
    is_charging: bool = False
    charge_type: Literal["AC Wall Charger", "USB", "Wireless", "Unplugged"] | str = "Unplugged"
    battery_temp_c: float = 0.0
    network_connection_mode: Literal["Wi-Fi", "Cellular", "Ethernet", "Disconnected"] | str = "Wi-Fi"
    signal_status: Literal["Connected", "No Signal"] | str = "Connected"
    uptime_hours: float = Field(default=0.0, ge=0)
    free_storage_gb: float = Field(default=0.0, ge=0)
    service_enabled: bool = True
    total_received: int = Field(default=0, ge=0)
    total_forwarded: int = Field(default=0, ge=0)
    total_failed: int = Field(default=0, ge=0)
    latency_ms: int = Field(..., ge=0)
    timestamp: int = Field(..., gt=0)


# Multi-device heartbeat registry: device_name -> {payload, client_ip, cf_ray, last_seen}
devices_heartbeats: dict[str, dict] = {}


def process_heartbeat(payload: HeartbeatPayload, request: Request) -> dict[str, str]:
    client_ip = extract_client_ip(request)
    cf_ray = extract_cf_ray(request)

    devices_heartbeats[payload.device_name] = {
        "payload": payload,
        "client_ip": client_ip,
        "cf_ray": cf_ray,
        "last_seen": time.time(),
    }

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
    record_log(settings, "INFO", "Heartbeat received", log_detail)
    logger.info(
        "Received heartbeat from %s [%s] (%s, Ray: %s) with %s%% battery (%s, %s°C, %sms)",
        payload.device_name,
        payload.android_version,
        client_ip,
        cf_ray,
        payload.battery_level,
        payload.charge_type,
        payload.battery_temp_c,
        payload.latency_ms,
    )
    return {"status": "success"}


@app.post("/api/sms", status_code=status.HTTP_201_CREATED)
def receive_sms(
    payload: HeartbeatPayload | SmsPayload,
    request: Request,
    _: Annotated[None, Depends(verify_ingestion_auth)],
):
    client_ip = extract_client_ip(request)
    cf_ray = extract_cf_ray(request)

    # Per-IP rate limiting
    if not rate_limiter.is_allowed(client_ip, settings.rate_limit_per_minute):
        record_log(settings, "WARNING", "Rate limit exceeded", f"IP {client_ip} exceeded {settings.rate_limit_per_minute} req/min")
        logger.warning("Rate limit exceeded for IP %s on /api/sms", client_ip)
        raise HTTPException(
            status_code=status.HTTP_429_TOO_MANY_REQUESTS,
            detail="Rate limit exceeded. Please throttle your requests.",
        )

    if isinstance(payload, HeartbeatPayload):
        return process_heartbeat(payload, request)

    device_name = payload.device_name or request.headers.get("x-device-name") or request.headers.get("device-name")
    if device_name:
        device_name = device_name.strip()

    record_id = insert_message(
        settings,
        payload.sender,
        payload.message,
        payload.timestamp,
        client_ip=client_ip,
        device_name=device_name,
    )
    forwarded = forward_sms(settings, payload.sender, payload.message, device_name=device_name)
    origin_desc = f" on {device_name}" if device_name else ""
    record_log(settings, "INFO", "SMS received", f"Message #{record_id} from {payload.sender}{origin_desc} via {client_ip} (Ray: {cf_ray})")
    if settings.forwarding_email and settings.smtp_host:
        level = "INFO" if forwarded else "ERROR"
        record_log(settings, level, "Email forwarding", f"Forwarding to {settings.forwarding_email}")
    logger.info("Received SMS #%s from %s%s via IP %s (Ray: %s)", record_id, payload.sender, origin_desc, client_ip, cf_ray)
    return {"status": "success", "id": record_id}


@app.post("/api/heartbeat", status_code=status.HTTP_200_OK)
def receive_heartbeat_post(
    payload: HeartbeatPayload,
    request: Request,
    _: Annotated[None, Depends(verify_ingestion_auth)],
):
    client_ip = extract_client_ip(request)
    if not rate_limiter.is_allowed(client_ip, settings.rate_limit_per_minute):
        record_log(settings, "WARNING", "Rate limit exceeded", f"IP {client_ip} exceeded {settings.rate_limit_per_minute} req/min")
        logger.warning("Rate limit exceeded for IP %s on /api/heartbeat", client_ip)
        raise HTTPException(
            status_code=status.HTTP_429_TOO_MANY_REQUESTS,
            detail="Rate limit exceeded. Please throttle your requests.",
        )
    return process_heartbeat(payload, request)


@app.get("/api/health")
@app.get("/dashboard/api/health")
def get_health(request: Request, device: Optional[str] = Query(None, description="Specific device name")):
    if not devices_heartbeats:
        return {
            "status": "unknown",
            "devices_count": 0,
            "devices": {},
            "device_name": None,
            "device_type": None,
            "android_version": None,
            "battery_level": None,
            "is_charging": None,
            "charge_type": None,
            "battery_temp_c": None,
            "network_connection_mode": None,
            "signal_status": None,
            "uptime_hours": None,
            "free_storage_gb": None,
            "service_enabled": None,
            "total_received": None,
            "total_forwarded": None,
            "total_failed": None,
            "latency_ms": None,
            "timestamp": None,
            "client_ip": None,
        }

    all_devices = {}
    any_healthy = False
    all_healthy = True

    for name, data in devices_heartbeats.items():
        dev_p = data["payload"]
        is_healthy = (dev_p.signal_status == "Connected" and dev_p.service_enabled)
        if is_healthy:
            any_healthy = True
        else:
            all_healthy = False

        all_devices[name] = {
            "status": "healthy" if is_healthy else "degraded",
            "client_ip": data["client_ip"],
            "cf_ray": data["cf_ray"],
            "last_seen_seconds_ago": round(time.time() - data["last_seen"], 1),
            **dev_p.model_dump(),
        }

    overall_status = "healthy" if all_healthy else ("degraded" if any_healthy else "degraded")

    # Select requested device or the most recently seen device
    selected_name = device if (device and device in devices_heartbeats) else max(
        devices_heartbeats.keys(), key=lambda k: devices_heartbeats[k]["last_seen"]
    )
    selected_data = devices_heartbeats[selected_name]
    selected_payload = selected_data["payload"]

    return {
        "status": overall_status,
        "devices_count": len(devices_heartbeats),
        "devices": all_devices,
        "selected_device": selected_name,
        "client_ip": selected_data["client_ip"],
        **selected_payload.model_dump(),
    }


@app.get("/api/devices")
@app.get("/dashboard/api/devices")
def get_devices():
    """Return all registered mobile devices and their latest status."""
    devices_list = []
    for name, data in devices_heartbeats.items():
        dev_p = data["payload"]
        is_healthy = (dev_p.signal_status == "Connected" and dev_p.service_enabled)
        devices_list.append({
            "device_name": name,
            "status": "healthy" if is_healthy else "degraded",
            "client_ip": data["client_ip"],
            "last_seen_seconds_ago": round(time.time() - data["last_seen"], 1),
            **dev_p.model_dump(),
        })
    return devices_list


@app.get("/api/messages")
@app.get("/dashboard/api/messages")
def get_messages(
    _: Annotated[None, Depends(verify_dashboard_access)],
    q: Optional[str] = Query(None, description="Search query"),
    limit: int = Query(50, ge=1, le=200),
):
    return find_messages(settings, q, limit)


@app.get("/api/logs")
@app.get("/dashboard/api/logs")
def get_logs(
    _: Annotated[None, Depends(verify_dashboard_access)],
    limit: int = Query(100, ge=1, le=500),
):
    return find_logs(settings, limit)


@app.get("/api/settings")
@app.get("/dashboard/api/settings")
def get_settings(_: Annotated[None, Depends(verify_dashboard_access)]):
    return public_settings(settings)


@app.put("/api/settings")
@app.put("/dashboard/api/settings")
def update_settings(
    update: SettingsUpdate,
    _: Annotated[None, Depends(verify_dashboard_access)],
):
    if not update.api_token:
        update.api_token = settings.api_token
    if not update.admin_token:
        update.admin_token = settings.admin_token
    if not update.smtp_password:
        update.smtp_password = settings.smtp_password
    save_settings(settings, update)
    init_db(settings)
    record_log(settings, "INFO", "Configuration updated", "Settings changed from the web UI")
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
def test_email(
    payload: EmailTestPayload,
    _: Annotated[None, Depends(verify_dashboard_access)],
):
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
    record_log(settings, level, "Email test attempt", message)
    if not success:
        return JSONResponse(status_code=400, content={"success": False, "message": message})
    return {"success": True, "message": message}



@app.get("/")
def index(request: Request):
    return RedirectResponse(url="/dashboard", status_code=307)


@app.get("/dashboard", response_class=FileResponse)
@app.get("/dashboard/", response_class=FileResponse)
def dashboard_view(request: Request):
    is_external_tunnel = bool(request.headers.get("cf-connecting-ip") or request.headers.get("cf-ray"))
    if is_external_tunnel and not settings.allow_tunnel_dashboard:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Dashboard is restricted to local network access. To enable via tunnel, set SMS_ALLOW_TUNNEL_DASHBOARD=true.",
        )
    return FileResponse(
        "static/index.html",
        headers={"Cache-Control": "no-cache, no-store, must-revalidate", "Pragma": "no-cache", "Expires": "0"},
    )



if __name__ == "__main__":
    import uvicorn

    uvicorn.run("main:app", host=settings.host, port=settings.port, reload=False)
