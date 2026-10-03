import logging
import secrets
from contextlib import asynccontextmanager
from typing import Annotated, Literal, Optional

from fastapi import Depends, FastAPI, Header, HTTPException, Query, status
from fastapi.responses import FileResponse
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


@asynccontextmanager
async def lifespan(app: FastAPI):
    load_persisted_settings(settings, settings.db_path)
    init_db(settings)
    logging.getLogger("sms_gateway").setLevel(settings.log_level)
    yield


app = FastAPI(title="SMS Ingestion Gateway", lifespan=lifespan)
app.mount("/static", StaticFiles(directory="static"), name="static")


def verify_bearer_token(authorization: Annotated[Optional[str], Header()] = None):
    if not settings.api_token:
        return
    if not authorization or not authorization.startswith("Bearer "):
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Missing Authorization header",
            headers={"WWW-Authenticate": "Bearer"},
        )
    token = authorization.removeprefix("Bearer ").strip()
    if not secrets.compare_digest(token, settings.api_token):
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="Forbidden")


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


@app.post("/api/sms", status_code=status.HTTP_201_CREATED)
def receive_sms(payload: SmsPayload | HeartbeatPayload, _: Annotated[None, Depends(verify_bearer_token)]):
    global latest_heartbeat
    if isinstance(payload, HeartbeatPayload):
        latest_heartbeat = payload
        record_log(
            settings,
            "INFO",
            "Heartbeat received",
            f"Battery level: {payload.battery_level}%",
        )
        logger.info("Received heartbeat with %s%% battery", payload.battery_level)
        return {"status": "success"}

    record_id = insert_message(settings, payload.sender, payload.message, payload.timestamp)
    forwarded = forward_sms(settings, payload.sender, payload.message)
    record_log(settings, "INFO", "SMS received", f"Message #{record_id} from {payload.sender}")
    if settings.forwarding_email and settings.smtp_host:
        level = "INFO" if forwarded else "ERROR"
        record_log(settings, level, "Email forwarding", f"Forwarding to {settings.forwarding_email}")
    logger.info("Received SMS #%s from %s", record_id, payload.sender)
    return {"status": "success", "id": record_id}


@app.get("/api/health")
def get_health():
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
        }
    status_value = "healthy" if latest_heartbeat.signal_status == "Connected" else "degraded"
    return {"status": status_value, **latest_heartbeat.model_dump()}


@app.get("/api/messages")
def get_messages(
    q: Optional[str] = Query(None, description="Search query"),
    limit: int = Query(50, ge=1, le=200),
):
    return find_messages(settings, q, limit)


@app.get("/api/logs")
def get_logs(limit: int = Query(100, ge=1, le=500)):
    return find_logs(settings, limit)


@app.get("/api/settings")
def get_settings():
    return public_settings(settings)


@app.put("/api/settings")
def update_settings(update: SettingsUpdate):
    if not update.api_token:
        update.api_token = settings.api_token
    if not update.smtp_password:
        update.smtp_password = settings.smtp_password
    save_settings(settings, update)
    init_db(settings)
    record_log(settings, "INFO", "Configuration updated", "Settings changed from the web UI")
    return public_settings(settings)


@app.get("/", response_class=FileResponse)
def index():
    return FileResponse("static/index.html")


if __name__ == "__main__":
    import uvicorn

    uvicorn.run("main:app", host=settings.host, port=settings.port, reload=False)
