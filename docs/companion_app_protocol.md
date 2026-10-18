# Companion app protocol

The Android "SMS Relay" app is deployed separately; the server must keep accepting exactly
this. Both request types go to the **same configured URL** (normally `https://<host>/api/sms`).

## Headers (every request)

```http
Content-Type: application/json; charset=utf-8
Authorization: Bearer <token>              (if a token is set in the app)
CF-Access-Client-Id: <client-id>           (if set in the app)
CF-Access-Client-Secret: <client-secret>   (if set in the app)
```

When the URL is behind a Cloudflare Access application with a Service Auth policy,
Cloudflare validates the CF headers at the edge and adds `Cf-Access-Jwt-Assertion`, which the
server accepts when its AUD is in `SMS_CF_ACCESS_AUD`.

## SMS (on every incoming SMS, and "Test SMS")

```json
{
  "sender": "+1234567890",
  "message": "Hello, this is the text of the incoming SMS message.",
  "timestamp": 1710000000000
}
```

- `timestamp` is epoch **milliseconds**. Multipart SMS arrive already joined.
- No `device_name`: SMS rows from the app have `device_name = NULL` unless an
  `X-Device-Name` header is added later.
- Expected response: `201 {"status":"success","id":<int>}`.

## Heartbeat (every 4 hours via WorkManager, and "Test Heartbeat")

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
  "ip_address": "192.168.1.145",
  "uptime_hours": 48.2,
  "free_storage_gb": 34.5,
  "service_enabled": true,
  "total_received": 142,
  "total_forwarded": 140,
  "total_failed": 2,
  "latency_ms": 38,
  "timestamp": 1710000000000,
  "sent_at_ms": 1710000000000
}
```

| Field | Values |
|---|---|
| `charge_type` | `AC Wall Charger`, `USB`, `Wireless`, `Unplugged` |
| `network_connection_mode` | `Wi-Fi`, `Cellular`, `Ethernet`, `Disconnected` |
| `signal_status` | `Connected`, `No Signal` |
| `service_enabled` | `false` when the forwarding toggle is paused |
| `ip_address` | Local network IPv4 address assigned to the phone (e.g. `192.168.1.145`) |
| `sent_at_ms` | Unix epoch ms when the packet was dispatched (may be absent in older app versions) |

Expected response: `201 {"status":"success"}` on `/api/sms`, `200` on `/api/heartbeat`.

## Server-side validation limits

`sender` ≤64, `message` ≤20000, `device_name` ≤120, string telemetry fields ≤40/120,
`battery_level` 0–100, `battery_temp_c` −100…200 (finite), counters ≥0, `timestamp` >0,
body ≤64 KB. Unknown extra fields are ignored, so the app can add fields safely.

## Compatibility rules

- Never require a new field from the app.
- Never change status codes or the `{"status":"success"}` shape.
- Keep accepting heartbeats on `/api/sms` (dispatch is by `"type"`).
- Keep responses fast: anything slow belongs in a background task. The app measures
  `latency_ms` and may time out and retry, which duplicates SMS.
