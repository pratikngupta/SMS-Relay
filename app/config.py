import json
import logging
import re
from pathlib import Path
from typing import Any

from pydantic import BaseModel, EmailStr, Field, TypeAdapter, field_validator
from pydantic_settings import BaseSettings, SettingsConfigDict


def validate_db_path(value) -> str:
    """The dashboard can set db_path, so keep the archive inside the directory the relay runs from:
    an unvalidated "../other.db" would hand sqlite3.connect an arbitrary writable path and create
    tables there. The value is returned as given; only its location is checked."""
    raw = str(value or "").strip()
    if not raw or "\x00" in raw:
        raise ValueError("Database path is required")
    path = Path(raw)
    root = Path.cwd()
    resolved = (path if path.is_absolute() else root / path).resolve()
    try:
        resolved.relative_to(root)
    except ValueError:
        raise ValueError(f"Database path must be inside the relay's directory ({root})") from None
    return raw


def normalize_team_domain(value) -> str:
    """Accept "team.cloudflareaccess.com", "https://team.cloudflareaccess.com/" etc. Cloudflare
    Access tokens are always issued from <team>.cloudflareaccess.com, so anything else is rejected
    up front — this also stops the JWKS fetch (PyJWKClient) from reaching an attacker domain."""
    value = re.sub(r"^https?://", "", str(value or "").strip(), flags=re.I)
    domain = value.split("/")[0].lower()
    if domain and not (domain == "cloudflareaccess.com" or domain.endswith(".cloudflareaccess.com")):
        raise ValueError("Cloudflare Access team domain must end with cloudflareaccess.com")
    return domain


class Settings(BaseSettings):
    api_token: str = ""
    admin_token: str = ""
    allow_tunnel_dashboard: bool = False
    cf_access_client_id: str = ""
    cf_access_client_secret: str = ""
    rate_limit_per_minute: int = Field(default=60, ge=0, le=1000)
    max_payload_bytes: int = Field(default=65536, ge=1024, le=1048576)
    db_path: str = "sms_archive.db"
    host: str = "0.0.0.0"
    port: int = Field(default=8001, ge=1, le=65535)
    log_level: str = "INFO"
    forwarding_email: str | None = None
    smtp_host: str = ""
    smtp_port: int = Field(default=587, ge=1, le=65535)
    smtp_username: str = ""
    smtp_password: str = ""
    smtp_from: EmailStr | None = None
    smtp_use_tls: bool = True
    # Cloudflare Access single sign-on for the dashboard (team domain, e.g. "myteam.cloudflareaccess.com",
    # and the Application Audience (AUD) tag; several AUD tags may be comma-separated)
    cf_access_team_domain: str = ""
    cf_access_aud: str = ""
    # Extra hostnames allowed for LAN dashboard access (IPs, localhost, *.local etc. are always allowed)
    dashboard_hosts: str = ""
    retention_days: int = Field(default=0, ge=0, le=3650)
    log_retention_days: int = Field(default=30, ge=1, le=3650)
    offline_after_minutes: int = Field(default=300, ge=5, le=10080)
    notify_device_offline: bool = True
    allow_lan_outbound: bool = False

    model_config = SettingsConfigDict(env_file=".env", env_prefix="SMS_", extra="ignore")

    @field_validator("cf_access_team_domain", mode="before")
    @classmethod
    def normalize_team_domain(cls, value):
        return normalize_team_domain(value)


class SettingsUpdate(BaseModel):
    api_token: str = ""
    admin_token: str = ""
    allow_tunnel_dashboard: bool = False
    cf_access_client_id: str = ""
    cf_access_client_secret: str = ""
    rate_limit_per_minute: int = Field(default=60, ge=0, le=1000)
    db_path: str = Field(min_length=1)
    host: str = Field(min_length=1)
    port: int = Field(ge=1, le=65535)
    log_level: str = Field(pattern="^(DEBUG|INFO|WARNING|ERROR|CRITICAL)$")
    forwarding_email: str | None = None
    smtp_host: str = ""
    smtp_port: int = Field(default=587, ge=1, le=65535)
    smtp_username: str = ""
    smtp_password: str = ""
    smtp_from: EmailStr | None = None
    smtp_use_tls: bool = True
    # Cloudflare Access single sign-on for the dashboard (team domain, e.g. "myteam.cloudflareaccess.com",
    # and the Application Audience (AUD) tag; several AUD tags may be comma-separated)
    cf_access_team_domain: str = ""
    cf_access_aud: str = ""
    # Extra hostnames allowed for LAN dashboard access (IPs, localhost, *.local etc. are always allowed)
    dashboard_hosts: str = ""
    retention_days: int = Field(default=0, ge=0, le=3650)
    log_retention_days: int = Field(default=30, ge=1, le=3650)
    offline_after_minutes: int = Field(default=300, ge=5, le=10080)
    notify_device_offline: bool = True
    allow_lan_outbound: bool = False

    @field_validator("db_path")
    @classmethod
    def archive_stays_in_place(cls, value: str) -> str:
        return validate_db_path(value)

    @field_validator("forwarding_email", mode="before")
    @classmethod
    def validate_forwarding_emails(cls, value):
        if not value:
            return None
        addresses = [item.strip() for item in re.split(r"[,;\n]+", str(value)) if item.strip()]
        email_adapter = TypeAdapter(EmailStr)
        try:
            normalized = [str(email_adapter.validate_python(address)) for address in addresses]
        except ValueError as error:
            raise ValueError("Forwarding email addresses must be valid and comma-separated") from error
        return ", ".join(normalized)

    @field_validator("cf_access_team_domain", mode="before")
    @classmethod
    def normalize_team_domain(cls, value):
        return normalize_team_domain(value)

    @field_validator("smtp_from", mode="before")
    @classmethod
    def empty_email_is_disabled(cls, value):
        return value or None


EDITABLE_FIELDS = tuple(SettingsUpdate.model_fields)


def get_api_tokens(token_str: str) -> list[str]:
    if not token_str:
        return []
    return [t.strip() for t in re.split(r"[,;\n]+", token_str) if t.strip()]


def public_settings(settings: Settings) -> dict[str, Any]:
    values = settings.model_dump()
    values["api_token"] = ""
    values["admin_token"] = ""
    values["cf_access_client_secret"] = ""
    values["smtp_password"] = ""
    tokens = get_api_tokens(settings.api_token)
    values["has_api_token"] = bool(tokens)
    values["api_token_count"] = len(tokens)
    values["has_admin_token"] = bool(settings.admin_token)
    values["has_cf_access_secret"] = bool(settings.cf_access_client_secret)
    values["has_smtp_password"] = bool(settings.smtp_password)
    values["cf_access_sso_enabled"] = bool(settings.cf_access_team_domain and settings.cf_access_aud)
    return values


def load_persisted_settings(settings: Settings, db_path: str) -> None:
    config_path = Path(".sms-relay-settings.json")
    if not config_path.is_file():
        return
    values = json.loads(config_path.read_text())
    for name in EDITABLE_FIELDS:
        if name in values:
            setattr(settings, name, values[name])


def save_settings(settings: Settings, update: SettingsUpdate) -> None:
    values = update.model_dump(mode="json")
    Path(".sms-relay-settings.json").write_text(json.dumps(values, indent=2) + "\n")
    for name, value in values.items():
        setattr(settings, name, value)
    logging.getLogger("sms_gateway").setLevel(settings.log_level)
