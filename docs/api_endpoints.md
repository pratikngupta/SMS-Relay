# API endpoints

All routes are in `main.py`. Validation errors return
`422 {"detail":[{"loc":[...],"msg":"...","type":"..."}]}` (input is never echoed back).

## Auth levels

| Level | Who passes |
|---|---|
| **Ingestion** | Valid Cloudflare Access JWT (`Cf-Access-Jwt-Assertion`), **or** matching `CF-Access-Client-Id` + `CF-Access-Client-Secret`, **or** an API token via `Authorization: Bearer <t>` / `Authorization: <t>` / `X-API-Token`. With nothing configured, LAN requests are open and tunnel requests get 401. Rate limit (per IP, `rate_limit_per_minute`) runs **before** auth. |
| **Dashboard** | LAN request with a trusted Host header; or via tunnel with `allow_tunnel_dashboard=true` **and** one of: valid Access JWT for a **user** (has an `email` claim; service-token JWTs are rejected) from the header or `CF_Authorization` cookie, admin token (`X-Admin-Token` / `Authorization`), or `sms_relay_session` cookie. Non-GET requests also need `X-SMS-Relay: 1`. |
| **Public** | Anyone |

"Tunnel request" = has a `CF-Connecting-IP` or `CF-Ray` header. Dashboard 401 bodies are
`{"detail":{"message":"...","access_sso":bool,"admin_login":bool}}` so the UI can pick a sign-in method.

## Ingestion (contract with the Android app: do not change)

| Method | Path | Body | Response |
|---|---|---|---|
| POST | `/api/sms` | SMS `{sender, message, timestamp, device_name?}` | `201 {"status":"success","id":N}` |
| POST | `/api/sms` | Heartbeat `{"type":"heartbeat", ...}` | `201 {"status":"success"}` |
| POST | `/api/heartbeat` | Heartbeat | `200 {"status":"success"}` |

Errors: 401 (missing token), 403 (wrong token), 409 (>50 phones), 413 (>64 KB), 422, 429.
Payload fields: `docs/companion_app_protocol.md`.

## Public

| Method | Path | Notes |
|---|---|---|
| GET | `/api/health`, `/dashboard/api/health` | Without dashboard access: `{"status":"healthy\|degraded\|unknown"}` only. With access: full telemetry of the selected device (`?device=`) plus `devices` map. Docker healthcheck uses this. |
| GET | `/` | 307 → `/dashboard/` |
| GET | `/dashboard` | 307 → `/dashboard/` |
| GET | `/dashboard/`, `/dashboard/manifest.webmanifest`, `/dashboard/sw.js` | Page assets. Blocked over the tunnel unless enabled; LAN requires a trusted Host. |
| GET | `/static/*` | Static files (no auth) |
| POST | `/dashboard/api/login` | `{token}` → sets `sms_relay_session` (HttpOnly, SameSite=Strict, path `/dashboard`, 7 days). Needs `X-SMS-Relay: 1`. Limited to 10 attempts/min per IP. |

## Dashboard: session & live updates

| Method | Path | Notes |
|---|---|---|
| GET | `/dashboard/api/me` | `{method, user, access_sso, admin_login, can_logout, logout_url}`; method ∈ local, cloudflare-access, admin-token, admin-session |
| POST | `/dashboard/api/logout` | Clears session cookie; returns Access logout URL when applicable |
| GET | `/dashboard/api/events` | SSE stream. Events: `hello`, `message` (serialized message), `delivery` `{message_id, channel, status, error}`, `device` (device view), `device_removed`, `messages_changed`, `log`. Keepalive comment every 20 s. |

## Dashboard: messages

| Method | Path | Notes |
|---|---|---|
| GET | `/dashboard/api/messages` (also `/api/messages`) | `?q&device&sender&unread=true&before_id&limit≤200` → list of messages with `otp_code`, `is_read`, `deliveries[]` |
| GET | `/dashboard/api/conversations` | `?device&q` → `[{sender, count, unread, last_id, last_message, last_received_ts, last_device, last_otp}]` |
| POST | `/dashboard/api/messages/bulk` | `{action: read\|unread\|delete, ids?, sender?, all?}` → `{updated}`. Delete+all is rejected. |
| POST | `/dashboard/api/messages/{id}/resend` | Re-runs routing in the background |
| GET | `/dashboard/api/messages/export.csv` | `?q&device&sender`; formula-injection-safe CSV |
| GET | `/dashboard/api/stats` | `?tz_offset=<minutes east of UTC>` → totals, unread, today, failed deliveries today, `per_day[14]`, `per_device`, device status counts |

## Dashboard: phones

| Method | Path | Notes |
|---|---|---|
| GET | `/dashboard/api/devices` (also `/api/devices`) | Device views: heartbeat fields + `status`, `last_seen`, `first_seen`, `client_ip` |
| GET | `/dashboard/api/device-history` | `?device=<name>&hours=1..720` → heartbeat rows |
| DELETE | `/dashboard/api/devices` | `?device=<name>`: removes device + history (messages kept) |

## Dashboard: forwarding

| Method | Path | Notes |
|---|---|---|
| GET | `/dashboard/api/channel-types` | Field specs per type (drives the channel form) |
| GET | `/dashboard/api/channels` | Built-in `email` first, then rows; secrets blanked, `config._set` lists which are stored |
| POST | `/dashboard/api/channels` | `{name, type, config, enabled, is_default, alerts}` → 201 |
| PUT | `/dashboard/api/channels/{id}` | Blank secret fields keep stored values |
| DELETE | `/dashboard/api/channels/{id}` | Also strips the id from rules |
| POST | `/dashboard/api/channels/test` | Channel body + optional `id` (to reuse stored secrets); sends a test notification |
| POST | `/dashboard/api/channels/email/test` | Test the built-in email channel with saved settings |
| GET | `/dashboard/api/rules` | Ordered by position |
| POST / PUT / DELETE | `/dashboard/api/rules[/{id}]` | `{name, enabled, match_sender, match_body, match_device, otp_only, action: forward\|drop, channel_ids[]}`; forward requires ≥1 known channel; regexes are compiled to validate |
| POST | `/dashboard/api/rules/reorder` | `{ids:[...]}` → new ordered list |
| POST | `/dashboard/api/rules/preview` | `{sender, message, device_name?}` → `{rule, channel_ids, channels, otp}` (nothing is sent) |

## Dashboard: activity & settings

| Method | Path | Notes |
|---|---|---|
| GET | `/dashboard/api/logs` (also `/api/logs`) | `?limit≤500&level&q` |
| GET | `/dashboard/api/settings` (also `/api/settings`) | Secrets blanked; `has_*` flags; `cf_access_sso_enabled` |
| PUT | `/dashboard/api/settings` (also `/api/settings`) | Full `SettingsUpdate`; blank secrets keep current values |
| POST | `/dashboard/api/email/test` (also `/api/email/test`) | Test SMTP with unsaved form overrides |

The `/api/*` duplicates of dashboard routes exist for backward compatibility and follow the
same dashboard auth (including the CSRF header for non-GET).
