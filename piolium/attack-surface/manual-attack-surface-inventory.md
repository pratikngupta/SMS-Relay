# Manual Attack Surface Inventory: SMS Relay

Generated: 2026-01-18T12:00:00Z
Scope: All executable Python sources + static frontend + Docker config

## Entry Points (Public)

### Ingestion Endpoints (POST)
| Route | Auth | Attacker Source |
|---|---|---|
| `POST /api/sms` | Cloudflare JWT / service token / API token | Android phone, any client |
| `POST /api/heartbeat` | Same as /api/sms | Android phone |
| `GET /api/health` | Optional (returns minimal without auth) | Any internet user |
| `GET /dashboard/api/health` | Optional (returns full without auth) | Any internet user |

### Dashboard Endpoints (GET/POST/PUT/DELETE)
| Route | Auth | Attacker Source |
|---|---|---|
| All `/dashboard/api/*` | Cloudflare Access JWT (user) / admin token / session cookie / LAN host check | Admin user, LAN browser |
| `POST /dashboard/api/login` | Admin token | Admin user |
| `GET /dashboard/` | Same auth | Admin user |

### Static Assets
| Route | Auth | Attacker Source |
|---|---|---|
| `GET /static/*` | None | Any |
| `GET /dashboard/sw.js` | Dashboard auth | Admin user |
| `GET /dashboard/manifest.webmanifest` | Dashboard auth | Admin user |

## Attacker-Controllable Input Sources

| Source | Field(s) | Max Length | Sink Paths |
|---|---|---|---|
| SMS sender | `SmsPayload.sender` | 64 chars | SQLite, notifications (Telegram/Discord/Slack/ntfy/webhook/email), CSV export |
| SMS body | `SmsPayload.message` | 20,000 chars | SQLite, notifications, CSV export, rule matching (regex) |
| Device name (body) | `SmsPayload.device_name` | 120 chars | Same as SMS |
| Device name (header) | `x-device-name` / `device-name` | 120 chars | Same as SMS |
| Device name (heartbeat) | `HeartbeatPayload.device_name` | 120 chars | SQLite, SSE stream, log records |
| IP headers | `cf-connecting-ip`, `true-client-ip`, `x-forwarded-for` | Unlimited | Rate limiter key |
| JWT token | `cf-access-jwt-assertion` / cookie | Unlimited | PyJWT decode path |
| Admin token (login) | `LoginPayload.token` | 500 chars | `secrets.compare_digest` |
| Rule patterns | `RuleIn.match_sender`, `match_body`, `match_device` | 500 chars each | `re.compile()` / `re.search()` |
| Preview input | `PreviewPayload.sender`, `PreviewPayload.message` | 64 / 5,000 chars | `resolve_destinations()` |
| Channel config | Admin-supplied URL, bot tokens, etc. | Field-limited | `urllib.request.urlopen()` (SSRF), SMTP |
| Settings update | Any `SettingsUpdate` field | Varies | File write to `.sms-relay-settings.json`, reinit DB |
| Query params | `GET /dashboard/api/messages` q, device, sender | 200/120/64 | SQLite LIKE queries |

## Sinks

| Sink | Location | Input Source | Risk Class |
|---|---|---|---|
| SQLite INSERT | `app/database.py:129` — `insert_message()` | sender, message, device_name | Storage (parameterized, low SQLi risk) |
| SQLite SELECT (LIKE) | `app/database.py:164` — `find_messages()` | query q | SQL LIKE injection (parameterized, low risk) |
| HTTP POST (SSRF) | `app/channels.py:128` — `_http()` + webhook URL | admin-supplied URL + SMS data | SSRF |
| HTTP POST (SSRF) | `app/channels.py:135` — `_post_json()` | Telegram/Discord/Slack URLs | Outbound to third-party (accepted) |
| SMTP send | `app/channels.py:150` — `send_email()` | SMTP config + message body | Email injection (mitigated by `_header_safe`) |
| PyJWT decode | `app/access.py:60` — `jwt.decode()` | Cloudflare JWT | Auth bypass (14+ CVEs) |
| File write | `app/config.py:116` — `Path.write_text()` | SettingsUpdate | Plaintext secrets on disk |
| CSV export | `main.py:874` — `csv.writer()` | All SMS messages | CSV injection (mitigated by `_csv_safe`) |
| SSE stream | `main.py:670` — `StreamingResponse` | All stored messages | Real-time data exfiltration (auth-gated) |
| `re.compile()` | `main.py:1017` — `RuleIn.check_regex()` | Rule pattern fields | ReDoS |
| `re.search()` | `app/routing.py:38` — `_matches_text()` | Stored rule patterns + SMS body | ReDoS (user-controlled regex stored in DB) |

## Trust Boundary Crossings

1. **Internet → Relay** (Cloudflare Tunnel): Unauthenticated HTTP → rate-limited, then authenticated via JWT/service token/API token
2. **Tunnel → Dashboard**: Tunnel-authenticated → Access JWT verification → admin identity
3. **LAN → Dashboard** (no tunnel): Host header check → identity "local" (no login required)
4. **In-memory settings → Disk**: `.sms-relay-settings.json` written with plaintext secrets
5. **Ingestion → Notification Outbound**: Internal message data → HTTP(S)/SMTP to external services
6. **Admin config → Runtime**: Settings update → live `Settings` object mutation → `init_db()` reinit

## Hidden Control Channels

| Channel | Header/Context | Used By | Trust Assumption |
|---|---|---|---|
| `cf-connecting-ip` | `main.py:85` | Rate limiter, device IP, request logging | Cloudflare sets this; spoofable on LAN |
| `true-client-ip` | `main.py:88` | Rate limiter | Same spoof risk |
| `x-forwarded-for` | `main.py:91` | Rate limiter (first IP only) | Same spoof risk |
| `host` | `main.py:264` | `is_trusted_lan_host()` | DNS rebinding guard for LAN mode |
| `cf-ray` | `main.py:101` | Request tracing | No security role, but used in logs |
| `x-device-name` / `device-name` | `main.py:566` | Device name override (SMS body name takes priority) | Attacker can override device identification |
| CSRF token | `main.py:423`, `main.py:646` | Dashboard write protection | Custom header `X-SMS-Relay: 1` |

## Key Files

| File | Role | Security Surface |
|---|---|---|
| `main.py` | App entry, routes, middleware, auth, payloads | Rate limit IP extraction, CSRF, auth paths, CSV export, rules |
| `app/access.py` | JWT verification, session management | PyJWT decode, key confusion, session signing |
| `app/channels.py` | Notification dispatch (SMTP, Telegram, Discord, Slack, ntfy, Pushover, webhook) | SSRF via webhook URL, email injection, header injection |
| `app/config.py` | Settings model, persistence | Plaintext secrets on disk, settings mutation |
| `app/database.py` | SQLite operations | Parameterized queries (LOW SQLi risk), JSON deserialization |
| `app/routing.py` | Rule resolution, message dispatch | ReDoS via stored regex, rule chain logic |
| `app/otp.py` | OTP extraction regex | Regex-based pattern matching |
| `app/events.py` | SSE broker | Auth-gated real-time data |
| `static/app.js` | Dashboard frontend | XSS (mitigated by CSP + escapeHtml), fetch API |

## Layer Trust Chain

| Layer | Trust Assumption | Weakness |
|---|---|---|
| BodySizeLimitMiddleware → Ingest handler | Body < 64 KB | Chunked bypass possible? (checked inline, looks solid) |
| Rate limiter → Auth | IP is accurate | Spoofable via X-Forwarded-For on LAN |
| verify_ingestion_auth → handler | Token is valid | PyJWT key confusion if dependency compromised |
| authenticate_dashboard → admin API | User has admin rights | Service token JWT must be rejected (checked via `is_user_token`) |
| `is_trusted_lan_host` → dashboard | Host header is honest | DNS rebinding via `.local` suffix acceptance |
| Rule regex validation → dispatch | Regex won't DoS | Stored regex matched against user SMS body (ReDoS double-exposure) |
| Webhook URL validation → `_http()` | URL is HTTPS/HTTP only | No IP/DNS allowlist; arbitrary internal URLs reachable |
