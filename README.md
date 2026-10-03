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
- **Flexible Authentication**:
  - Supports both standard `Authorization: Bearer <token>` and `X-API-Token: <token>` headers (ideal for Android webhook apps).
  - Enforces mandatory token authentication on all requests arriving via external tunnels.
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
     # 1. Route the SMS ingestion endpoint
     - hostname: sms.yourdomain.com
       path: ^/api/sms$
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
| `SMS_API_TOKEN` | `""` | Secret token required for `/api/sms` ingestion |
| `SMS_ADMIN_TOKEN` | `""` | Secret token for remote dashboard access |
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

**Request Body**:
```json
{
  "sender": "+15551234567",
  "message": "Your verification code is 482910",
  "timestamp": 1711972800000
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

- **Endpoint**: `POST /api/sms`
- **Headers**:
  - `Content-Type: application/json`
  - `Authorization: Bearer <API_TOKEN>` or `X-API-Token: <API_TOKEN>`

**Request Body**:
```json
{
  "type": "heartbeat",
  "device_name": "Pixel 7 Pro",
  "device_type": "Android",
  "battery_level": 88,
  "signal_status": "Connected",
  "network_connection_mode": "Wi-Fi",
  "latency_ms": 42,
  "timestamp": 1711972800000
}
```

---

### 3. Health & Telemetry Query

- **Endpoint**: `GET /api/health`
- **Response** (`200 OK`):
```json
{
  "status": "healthy",
  "client_ip": "198.51.100.42",
  "device_name": "Pixel 7 Pro",
  "device_type": "Android",
  "battery_level": 88,
  "signal_status": "Connected",
  "network_connection_mode": "Wi-Fi",
  "latency_ms": 42,
  "timestamp": 1711972800000
}
```

---

## License

MIT
