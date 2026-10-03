import logging
import secrets
import time
from collections import defaultdict
from contextlib import asynccontextmanager
from typing import Annotated, Literal, Optional

from fastapi import Depends, FastAPI, Header, HTTPException, Query, Request, status
from fastapi.responses import FileResponse, JSONResponse
from pydantic import BaseModel, Field
from starlette.staticfiles import StaticFiles

from app.config import Settings, SettingsUpdate, load_persisted_settings, public_settings, save_settings
from app.database import find_logs, find_messages, init_db, insert_message, record_log
from app.email_forwarder import forward_sms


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
):
    """Authenticate incoming webhook payloads via Bearer token or X-API-Token header."""
    is_external_tunnel = bool(request.headers.get("cf-connecting-ip") or request.headers.get("cf-ray"))

    if not settings.api_token:
        if is_external_tunnel:
            raise HTTPException(
                status_code=status.HTTP_401_UNAUTHORIZED,
                detail="Authentication required: SMS_API_TOKEN must be configured to receive requests over Cloudflare Tunnel.",
            )
        return

    token = None
    if authorization and authorization.startswith("Bearer "):
        token = authorization.removeprefix("Bearer ").strip()
    elif x_api_token:
        token = x_api_token.strip()

    if not token:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Missing Authorization header or X-API-Token",
            headers={"WWW-Authenticate": "Bearer"},
        )
    if not secrets.compare_digest(token, settings.api_token):
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="Forbidden: Invalid token")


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
        if authorization and authorization.startswith("Bearer "):
            token = authorization.removeprefix("Bearer ").strip()
        elif x_admin_token:
            token = x_admin_token.strip()

        if not token or not (secrets.compare_digest(token, settings.admin_token) or secrets.compare_digest(token, settings.api_token)):
            raise HTTPException(
                status_code=status.HTTP_401_UNAUTHORIZED,
                detail="Unauthorized: Admin token required for external dashboard access",
            )


class SmsPayload(BaseModel):
    sender: str = Field(..., min_length=1, max_length=64)
    message: str = Field(..., min_length=1)
    timestamp: int = Field(..., gt=0)


class HeartbeatPayload(BaseModel):
    type: str = Field("heartbeat", pattern="^heartbeat$")
    device_name: str = Field(..., min_length=1, max_length=120)
    device_type: Literal["Android"]
    battery_level: int = Field(..., ge=0, le=100)
    signal_status: Literal["Connected", "No Signal"]
    network_connection_mode: Literal["Wi-Fi", "Cellular", "Ethernet", "Disconnected"]
    latency_ms: int = Field(..., ge=0)
    timestamp: int = Field(..., gt=0)


latest_heartbeat: HeartbeatPayload | None = None
latest_heartbeat_ip: str | None = None


@app.post("/api/sms", status_code=status.HTTP_201_CREATED)
def receive_sms(
    payload: SmsPayload | HeartbeatPayload,
    request: Request,
    _: Annotated[None, Depends(verify_ingestion_auth)],
):
    global latest_heartbeat, latest_heartbeat_ip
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
        latest_heartbeat = payload
        latest_heartbeat_ip = client_ip
        record_log(
            settings,
            "INFO",
            "Heartbeat received",
            f"Device: {payload.device_name} ({client_ip}, Ray: {cf_ray}) | Battery: {payload.battery_level}%",
        )
        logger.info("Received heartbeat from %s (%s, Ray: %s) with %s%% battery", payload.device_name, client_ip, cf_ray, payload.battery_level)
        return {"status": "success"}

    record_id = insert_message(settings, payload.sender, payload.message, payload.timestamp, client_ip=client_ip)
    forwarded = forward_sms(settings, payload.sender, payload.message)
    record_log(settings, "INFO", "SMS received", f"Message #{record_id} from {payload.sender} via {client_ip} (Ray: {cf_ray})")
    if settings.forwarding_email and settings.smtp_host:
        level = "INFO" if forwarded else "ERROR"
        record_log(settings, level, "Email forwarding", f"Forwarding to {settings.forwarding_email}")
    logger.info("Received SMS #%s from %s via IP %s (Ray: %s)", record_id, payload.sender, client_ip, cf_ray)
    return {"status": "success", "id": record_id}


@app.get("/api/health")
def get_health(request: Request):
    if latest_heartbeat is None:
        return {
            "status": "unknown",
            "device_name": None,
            "device_type": None,
            "battery_level": None,
            "signal_status": None,
            "network_connection_mode": None,
            "latency_ms": None,
            "timestamp": None,
            "client_ip": None,
        }
    status_value = "healthy" if latest_heartbeat.signal_status == "Connected" else "degraded"
    return {
        "status": status_value,
        "client_ip": latest_heartbeat_ip,
        **latest_heartbeat.model_dump(),
    }


@app.get("/api/messages")
def get_messages(
    _: Annotated[None, Depends(verify_dashboard_access)],
    q: Optional[str] = Query(None, description="Search query"),
    limit: int = Query(50, ge=1, le=200),
):
    return find_messages(settings, q, limit)


@app.get("/api/logs")
def get_logs(
    _: Annotated[None, Depends(verify_dashboard_access)],
    limit: int = Query(100, ge=1, le=500),
):
    return find_logs(settings, limit)


@app.get("/api/settings")
def get_settings(_: Annotated[None, Depends(verify_dashboard_access)]):
    return public_settings(settings)


@app.put("/api/settings")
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


@app.get("/", response_class=FileResponse)
def index(request: Request):
    is_external_tunnel = bool(request.headers.get("cf-connecting-ip") or request.headers.get("cf-ray"))
    if is_external_tunnel and not settings.allow_tunnel_dashboard:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Dashboard is restricted to local network access. To enable via tunnel, set SMS_ALLOW_TUNNEL_DASHBOARD=true.",
        )
    return FileResponse("static/index.html")


if __name__ == "__main__":
    import uvicorn

    uvicorn.run("main:app", host=settings.host, port=settings.port, reload=False)
