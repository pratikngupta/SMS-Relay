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
| GET | `/dashboard/api/events` | SSE stream. Events: `hello`, `message` (serialized message), `delivery` `{message_id, channel, status, error}`, `device` (device view), `device_removed`, `messages_changed`, `log`, `watch_alert` `{rule_id, rule, device_name, value, detail}`, `watch_cleared` `{rule_id, rule, device_name}`, `category_changed` `{message_id, category}`. Keepalive comment every 20 s. |

## Dashboard: messages

| Method | Path | Notes |
|---|---|---|
| GET | `/dashboard/api/messages` (also `/api/messages`) | `?q&device&sender&unread=true&before_id&limit≤200&category` → list of messages with `otp_code`, `is_read`, `category`, `category_source` (auto/rule/manual), `deliveries[]` |
| GET | `/dashboard/api/conversations` | `?device&q` → `[{sender, count, unread, last_id, last_message, last_received_ts, last_device, last_otp}]` |
| POST | `/dashboard/api/messages/bulk` | `{action: read\|unread\|delete\|category, ids?, sender?, all?, category?}` → `{updated}`. Delete+all is rejected; `category` needs one of the five category keys |
| POST | `/dashboard/api/messages/{id}/resend` | Re-runs routing in the background |
| POST | `/dashboard/api/messages/{id}/category` | `{category}` — sets it by hand; a hand-set category is never overwritten by a rule |
| GET | `/dashboard/api/messages/export.csv` | `?q&device&sender&category`; formula-injection-safe CSV |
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
| POST / PUT / DELETE | `/dashboard/api/rules[/{id}]` | `{name, enabled, match_sender, match_body, match_device, match_category, otp_only, action: forward\|drop, channel_ids[], email_to_group_ids[], email_cc_group_ids[], email_bcc_group_ids[]}`; forward requires ≥1 known channel; each `email_*_group_ids[]` holds ≤50 existing contact-group ids (a stale id → 422 naming it) and unions that role's members into the email's To/Cc/Bcc; regexes are compiled to validate and capped at 200 characters |
| POST | `/dashboard/api/rules/reorder` | `{ids:[...]}` → new ordered list |
| POST | `/dashboard/api/rules/preview` | `{sender, message, device_name?}` → `{rule, channel_ids, channels, otp, category, category_source, category_label}` (nothing is sent) |

## Dashboard: contacts & groups

Email contacts and the groups a rule can send them to. A rule's `email_*_group_ids` reference
these; deleting a group clears its id from every rule (the rule falls back to the channel's own
recipients), and deleting a contact removes it from every group.

| Method | Path | Notes |
|---|---|---|
| GET | `/dashboard/api/contacts` | All contacts |
| POST | `/dashboard/api/contacts` | `{name, email}` → 201, returns the contact |
| PUT | `/dashboard/api/contacts/{id}` | `{name, email}`; 404 on unknown id; returns the contact |
| DELETE | `/dashboard/api/contacts/{id}` | 404 on unknown id; also removes it from every group |
| GET | `/dashboard/api/contact-groups` | Groups with `member_count` (no member list) |
| GET | `/dashboard/api/contact-groups/{id}` | One group with `members[]` (`{id, name, email}`); 404 on unknown id |
| POST | `/dashboard/api/contact-groups` | `{name, member_ids[]}` → 201; member ids must exist (422 otherwise); returns the group |
| PUT | `/dashboard/api/contact-groups/{id}` | `{name, member_ids[]}`; 404 on unknown id; returns the group |
| DELETE | `/dashboard/api/contact-groups/{id}` | 404 on unknown id; also clears the id from every rule's `email_*_group_ids` |

## Dashboard: alerts (phone watch) and message sorting

| Method | Path | Notes |
|---|---|---|
| GET | `/dashboard/api/watch-metrics` | `{metrics, presets}` — the metrics a heartbeat can be watched and the quick-add presets |
| GET | `/dashboard/api/watch-rules` | Rules with `readings[]` (current value + tripped flag per phone) and a plain-language `sentence` |
| POST / PUT / DELETE | `/dashboard/api/watch-rules[/{id}]` | `{name, device?, metric, operator: below\|above, threshold, require_not_charging, channels[], repeat_minutes≤1440, notify_recovery, enabled}`. Flag metrics (signal, forwarding, charging) have no threshold. Max 40 rules; unknown metrics/channels/phones → 422 |
| POST | `/dashboard/api/watch-rules/preview` | Same body; checks it against each matching phone's last heartbeat and returns `{sentence, readings, channels_sent}` — nothing is sent |
| GET | `/dashboard/api/categories` | `[{key, label, count}]` for the five categories |
| GET | `/dashboard/api/category-rules` | Sorting rules, ordered by position |
| POST / PUT / DELETE | `/dashboard/api/category-rules[/{id}]` | `{name, enabled, match_sender, match_body, category}`; regexes compiled and capped; max 40 rules |

Watch alerts are evaluated in a background task after the phone gets its response, so a slow
channel can never make the app retry and duplicate a heartbeat.

## Dashboard: activity & settings

| Method | Path | Notes |
|---|---|---|
| GET | `/dashboard/api/logs` (also `/api/logs`) | `?limit≤500&level&q` |
| GET | `/dashboard/api/settings` (also `/api/settings`) | Secrets blanked; `has_*` flags; `cf_access_sso_enabled` |
| PUT | `/dashboard/api/settings` (also `/api/settings`) | Full `SettingsUpdate`; blank secrets keep current values |
| POST | `/dashboard/api/email/test` (also `/api/email/test`) | Test SMTP with unsaved form overrides |

The `/api/*` duplicates of dashboard routes exist for backward compatibility and follow the
same dashboard auth (including the CSRF header for non-GET).
