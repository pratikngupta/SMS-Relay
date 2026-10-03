# SMS Ingestion Gateway & Relay

A secure, deployment-ready SMS ingestion gateway and forwarding server built with **FastAPI** and **SQLite**. It receives SMS payloads and device telemetry from Android forwarder devices (over local network or public **Cloudflare Tunnel**), stores them in a local SQLite database, forwards incoming messages via SMTP email, and provides a web dashboard for live monitoring and configuration.

---

## Key Features & Security Architecture

- **Cloudflare Tunnel Ready**:
  - Automatically captures real sender IP via `CF-Connecting-IP` / `True-Client-IP`.
  - Records Cloudflare Ray IDs (`CF-Ray`) in logs and database for end-to-end request tracing.
- **Built-in Route Isolation**:
  - The public webhook `/api/sms` can be exposed to the internet via Cloudflare Tunnel.
  - Sensitive endpoints (`/`, `/api/messages`, `/api/settings`, `/api/logs`) are **automatically blocked (403 Forbidden)** when accessed via Cloudflare Tunnel unless explicitly permitted (`SMS_ALLOW_TUNNEL_DASHBOARD=true`) with an Admin Token.
- **DDoS & Spam Defense**:
  - In-memory sliding-window rate limiting (configurable requests/minute per client IP).
  - Maximum request body size enforcement (default 64 KB) to prevent memory exhaustion attacks.
  - Security response headers (`X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy`).
- **Flexible Authentication & Multi-Mobile Fleet Support**:
  - Supports multiple mobile phones forwarding simultaneously.
  - Configure one shared API token or multiple individual tokens (`SMS_API_TOKEN=token_phone1, token_phone2`).
  - Supports both standard `Authorization: Bearer <token>` and `X-API-Token: <token>` headers.
  - Enforces mandatory token authentication on all requests arriving via external tunnels.
  - Incoming SMS messages are attributed to their origin device (`device_name`) across the database, dashboard, and email notifications.
  - Multi-device telemetry tracking: track battery, signal, storage, uptime, and latency per phone independently with a live device switcher.
- **SQLite Archive with WAL Mode**:
  - Fast, concurrent message and audit log persistence with client IP attribution.
- **Automated Email Forwarding**:
  - Automatically dispatches incoming SMS messages to recipient email addresses via SMTP (with STARTTLS support).

---

## Project Structure

```text
.
├── app/
│   ├── __init__.py
│   ├── config.py                   # Pydantic configuration & security schemas
│   ├── database.py                 # SQLite database schema, WAL mode, migrations
│   └── email_forwarder.py          # SMTP email forwarding logic
├── static/
│   ├── app.js                      # Web dashboard logic (IP display, live polling)
│   ├── index.html                  # Dashboard interface
│   └── styles.css                  # UI styling
├── cloudflared.config.yml.example  # Example Cloudflare Tunnel ingress configuration
├── docker-compose.yml              # Production Docker Compose stack
├── Dockerfile                      # Production container build (non-root appuser)
├── .env.example                    # Environment variable template
├── main.py                         # FastAPI application routes, rate limiter, middleware
├── requirements.txt                # Python dependencies
└── README.md
```

---

## Deployment Options

### Option A: Docker Compose with Cloudflare Tunnel (Recommended)

1. **Copy the environment template**:
   ```bash
   cp .env.example .env
   ```
   Edit `.env` and set `SMS_API_TOKEN` and your SMTP details.

2. **Start the application**:
   ```bash
   docker compose up -d --build
   ```
   The dashboard binds to `127.0.0.1:8000` (accessible on the local machine or via LAN/VPN).

---

### Option B: Cloudflare Tunnel Setup (`cloudflared`)

To expose `/api/sms` safely to your Android phone without exposing your inbox or control panel:

1. **Install `cloudflared`** on your host/server:
   ```bash
   # macOS
   brew install cloudflared

   # Debian/Ubuntu
   sudo apt-get install cloudflared
   ```

2. **Authenticate and create a tunnel**:
   ```bash
   cloudflared tunnel login
   cloudflared tunnel create sms-relay
   ```

3. **Configure ingress rules** using [`cloudflared.config.yml.example`](file:///Users/pratik/Developer/sms%20relay/cloudflared.config.yml.example):
   ```yaml
   tunnel: <YOUR-TUNNEL-UUID>
   credentials-file: /etc/cloudflared/<YOUR-TUNNEL-UUID>.json

   ingress:
     # 1. Route the SMS ingestion & heartbeat endpoints
     - hostname: sms.yourdomain.com
       path: ^/api/(sms|heartbeat)$
       service: http://127.0.0.1:8000

     # 2. Route the health check endpoint
     - hostname: sms.yourdomain.com
       path: ^/api/health$
       service: http://127.0.0.1:8000

     # 3. Block all other paths (dashboard, messages, settings) from public internet
     - hostname: sms.yourdomain.com
       service: http_status:404

     - service: http_status:404
   ```

4. **Add DNS route and start the tunnel**:
   ```bash
   cloudflared tunnel route dns sms-relay sms.yourdomain.com
   cloudflared tunnel run sms-relay
   ```

Now, your webhook URL is:
```text
https://sms.yourdomain.com/api/sms
```

---

### Option C: Bare-Metal / Systemd

1. **Install Python virtual environment**:
   ```bash
   python3 -m venv .venv
   source .venv/bin/activate
   pip install -r requirements.txt
   ```

2. **Run with Uvicorn**:
   ```bash
   python main.py
   # or
   uvicorn main:app --host 0.0.0.0 --port 8000
   ```

---

## Configuration Reference

Variables can be placed in `.env` or set as environment variables with the `SMS_` prefix:

| Variable | Default | Description |
|---|---|---|
| `SMS_API_TOKEN` | `""` | Secret token(s) for `/api/sms` & `/api/heartbeat` (comma-separated for multiple phones) |
| `SMS_ADMIN_TOKEN` | `""` | Secret token for remote dashboard access |
| `SMS_CF_ACCESS_CLIENT_ID` | `""` | Optional Cloudflare Access Service Token Client ID |
| `SMS_CF_ACCESS_CLIENT_SECRET` | `""` | Optional Cloudflare Access Service Token Client Secret |
| `SMS_ALLOW_TUNNEL_DASHBOARD` | `false` | When `false`, blocks dashboard access via Cloudflare Tunnel |
| `SMS_RATE_LIMIT_PER_MINUTE` | `60` | Max requests/min per IP on `/api/sms` (`0` disables) |
| `SMS_MAX_PAYLOAD_BYTES` | `65536` | Max POST body size (64 KB) |
| `SMS_HOST` | `0.0.0.0` | Server bind IP |
| `SMS_PORT` | `8000` | Server listen port |
| `SMS_LOG_LEVEL` | `INFO` | `DEBUG`, `INFO`, `WARNING`, `ERROR`, `CRITICAL` |
| `SMS_DB_PATH` | `sms_archive.db` | Path to SQLite database file |
| `SMS_FORWARDING_EMAIL` | `null` | Comma-separated email forwarding recipients |
| `SMS_SMTP_HOST` | `""` | SMTP server host (e.g. `smtp.gmail.com`) |
| `SMS_SMTP_PORT` | `587` | SMTP server port |
| `SMS_SMTP_USERNAME` | `""` | SMTP login username |
| `SMS_SMTP_PASSWORD` | `""` | SMTP login password / app password |
| `SMS_SMTP_FROM` | `null` | From email header address |
| `SMS_SMTP_USE_TLS` | `true` | Enable STARTTLS encryption |

---

## API Reference

### 1. Ingest SMS Message

- **Endpoint**: `POST /api/sms`
- **Headers**:
  - `Content-Type: application/json`
  - `Authorization: Bearer <API_TOKEN>` or `X-API-Token: <API_TOKEN>`
  - `X-Device-Name: <phone-name>` (optional header alternative to `device_name` in body)

**Request Body**:
```json
{
  "sender": "+15551234567",
  "message": "Your verification code is 482910",
  "timestamp": 1711972800000,
  "device_name": "Google Pixel 7"
}
```

**Response** (`201 Created`):
```json
{
  "status": "success",
  "id": 1
}
```

---

### 2. Device Heartbeat & Telemetry

- **Method**: `POST`
- **Endpoints**: `POST /api/heartbeat` or `POST /api/sms`
- **Headers**:
  - `Content-Type: application/json; charset=utf-8`
  - `Authorization: Bearer <your-token>` (if configured) or `X-API-Token: <your-token>`
  - `CF-Access-Client-Id: <client-id>` (if using Cloudflare Access service tokens)
  - `CF-Access-Client-Secret: <client-secret>` (if using Cloudflare Access service tokens)

**JSON Request Body**:
```json
{
  "type": "heartbeat",
  "device_name": "Google Pixel 7",
  "device_type": "Android",
  "android_version": "Android 14 (API 34)",
  "battery_level": 92,
  "is_charging": true,
  "charge_type": "AC Wall Charger",
  "battery_temp_c": 31.5,
  "network_connection_mode": "Wi-Fi",
  "signal_status": "Connected",
  "uptime_hours": 48.2,
  "free_storage_gb": 34.5,
  "service_enabled": true,
  "total_received": 142,
  "total_forwarded": 140,
  "total_failed": 2,
  "latency_ms": 38,
  "timestamp": 1710000000000
}
```

#### Field Types & Descriptions

| Field Name | Type | Description |
|---|---|---|
| `type` | string | Always `"heartbeat"` for health pings. |
| `device_name` | string | Device manufacturer & model (e.g. `"Google Pixel 7"`). |
| `device_type` | string | Always `"Android"`. |
| `android_version` | string | OS version and API level (e.g. `"Android 14 (API 34)"`). |
| `battery_level` | integer | Battery percentage (`0`–`100`). |
| `is_charging` | boolean | `true` if plugged into power, `false` otherwise. |
| `charge_type` | string | `"AC Wall Charger"`, `"USB"`, `"Wireless"`, or `"Unplugged"`. |
| `battery_temp_c` | float | Battery temperature in Celsius (e.g. `31.5`). |
| `network_connection_mode` | string | `"Wi-Fi"`, `"Cellular"`, `"Ethernet"`, or `"Disconnected"`. |
| `signal_status` | string | `"Connected"` or `"No Signal"`. |
| `uptime_hours` | float | Hours phone has been running since last reboot. |
| `free_storage_gb` | float | Available internal storage space in GB. |
| `service_enabled` | boolean | `true` if forwarding toggle is ON, `false` if PAUSED. |
| `total_received` | integer | Total SMS messages received by the app. |
| `total_forwarded` | integer | Total SMS messages successfully delivered to server. |
| `total_failed` | integer | Total failed SMS forwarding attempts. |
| `latency_ms` | integer | Measured round-trip response time to your server in ms. |
| `timestamp` | integer | Epoch time in milliseconds when the payload was created. |

**Success Response** (`200 OK` or `201 Created`):
```json
{
  "status": "success"
}
```

---

### 3. Health & Telemetry Query

- **Endpoints**:
  - `GET /api/health`: Overall system health and multi-device telemetry overview
  - `GET /api/health?device=<device_name>`: Telemetry specifically for a named device
  - `GET /api/devices`: List of all registered mobile devices and their latest status

- **Response** (`200 OK`):
```json
{
  "status": "healthy",
  "devices_count": 2,
  "devices": {
    "Google Pixel 7": {
      "status": "healthy",
      "battery_level": 92,
      "is_charging": true,
      "charge_type": "AC Wall Charger",
      "battery_temp_c": 31.5,
      "network_connection_mode": "Wi-Fi",
      "signal_status": "Connected",
      "uptime_hours": 48.2,
      "free_storage_gb": 34.5,
      "service_enabled": true,
      "latency_ms": 38
    },
    "Samsung Galaxy S23": {
      "status": "healthy",
      "battery_level": 78,
      "is_charging": false,
      "charge_type": "Unplugged",
      "battery_temp_c": 29.8,
      "network_connection_mode": "Cellular",
      "signal_status": "Connected",
      "uptime_hours": 120.5,
      "free_storage_gb": 58.2,
      "service_enabled": true,
      "latency_ms": 52
    }
  },
  "selected_device": "Google Pixel 7",
  "device_name": "Google Pixel 7",
  "battery_level": 92,
  "is_charging": true,
  "timestamp": 1710000000000
}
```

---

## License

MIT
