# SMS Ingestion Gateway & Relay

A lightweight, robust SMS ingestion gateway and forwarding server built with **FastAPI** and **SQLite**. It receives SMS payloads and device heartbeats (e.g. from an Android SMS gateway client), logs and archives them in a local SQLite database, forwards incoming messages via SMTP email, and provides a web dashboard for live monitoring and configuration.

---

## Features

- **SMS Ingestion**: REST endpoint (`POST /api/sms`) to receive incoming text messages with sender, text body, and device timestamp.
- **Heartbeat & Telemetry**: Collects battery level, signal status, connection mode (Wi-Fi, Cellular, etc.), and network latency from Android relay devices.
- **SQLite Archive**: WAL-enabled SQLite database for fast, concurrent message storage and audit logging.
- **Email Forwarding**: Automatically forwards incoming SMS messages to one or more email addresses via SMTP (with STARTTLS support).
- **Web Dashboard**: Responsive UI served at `/` to view messages, search archives, inspect gateway logs, check device status, and update settings.
- **Dynamic Configuration**: Configure via environment variables (`.env`) or edit settings directly through the web UI with persistence.
- **Authentication**: Optional Bearer token protection for API endpoints.

---

## Project Structure

```text
.
├── app/
│   ├── __init__.py
│   ├── config.py           # Configuration schema and persistence
│   ├── database.py         # SQLite connection, schemas, and queries
│   └── email_forwarder.py  # SMTP email forwarding logic
├── static/
│   ├── app.js              # Dashboard client logic
│   ├── index.html          # Web UI interface
│   └── styles.css          # Styling for dashboard
├── main.py                 # FastAPI application routes and lifespan
├── requirements.txt        # Python package dependencies
└── README.md
```

---

## Getting Started

### 1. Prerequisites

- Python 3.10 or higher
- `pip` package manager

### 2. Installation

Clone or navigate to the repository directory, create a virtual environment, and install dependencies:

```bash
# Create a virtual environment
python3 -m venv .venv

# Activate the virtual environment
# On macOS/Linux:
source .venv/bin/activate
# On Windows:
# .venv\Scripts\activate

# Install dependencies
pip install -r requirements.txt
```

### 3. Configuration

You can configure the application using environment variables in a `.env` file or environment variables with the `SMS_` prefix:

```env
# Server
SMS_HOST=0.0.0.0
SMS_PORT=8000
SMS_LOG_LEVEL=INFO

# Security (Leave blank to disable authentication)
SMS_API_TOKEN=your-secret-bearer-token

# Database
SMS_DB_PATH=sms_archive.db

# Email Forwarding (Optional)
SMS_FORWARDING_EMAIL=recipient@example.com
SMS_SMTP_HOST=smtp.example.com
SMS_SMTP_PORT=587
SMS_SMTP_USERNAME=user@example.com
SMS_SMTP_PASSWORD=secret
SMS_SMTP_FROM=relay@example.com
SMS_SMTP_USE_TLS=true
```

> **Note**: Settings can also be adjusted at runtime directly from the Web Dashboard at `http://localhost:8000/`.

### 4. Running the Server

Start the application using:

```bash
python main.py
```

Or directly via Uvicorn:

```bash
uvicorn main:app --host 0.0.0.0 --port 8000
```

Once running, access the web dashboard at [http://localhost:8000](http://localhost:8000).

---

## API Reference

### 1. Ingest SMS Message

- **Endpoint**: `POST /api/sms`
- **Headers**:
  - `Content-Type: application/json`
  - `Authorization: Bearer <API_TOKEN>` *(if token authentication is configured)*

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

### 2. Device Heartbeat

Android forwarders can report device telemetry to keep the dashboard health monitor up to date.

- **Endpoint**: `POST /api/sms`
- **Headers**:
  - `Content-Type: application/json`
  - `Authorization: Bearer <API_TOKEN>` *(if configured)*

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

**Response** (`201 Created`):
```json
{
  "status": "success"
}
```

---

### 3. Additional Endpoints

| Method | Endpoint | Description |
|---|---|---|
| `GET` | `/` | Web dashboard |
| `GET` | `/api/health` | Current relay and device telemetry health status |
| `GET` | `/api/messages?q={query}&limit={limit}` | List and filter stored messages |
| `GET` | `/api/logs?limit={limit}` | Retrieve gateway event logs |
| `GET` | `/api/settings` | Retrieve public settings |
| `PUT` | `/api/settings` | Update settings dynamically |

---

## License

MIT
