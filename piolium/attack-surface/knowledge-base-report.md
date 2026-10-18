# SMS Relay — Knowledge Base Report (Phase L2)

## Project Classification

- **Web app** — FastAPI (ASGI) dashboard + ingestion API
- **API gateway** — SMS ingestion endpoint (phone → server), notification dispatch (server → email/Telegram/Discord/Slack/ntfy/Pushover/webhook)
- **Worker** — Background tasks for message forwarding, device health monitoring, retention cleanup
- **Containerised** — Docker (python:3.12-slim), single-process

## Architecture Model

### Component Topology

```
┌──────────────┐     HTTPS      ┌──────────────────────────────────────┐
│ Android      │ ────────────▶ │     SMS Relay (main.py)              │
│ Phone(s)     │               │                                      │
└──────────────┘               │  FastAPI 0.141.1 + Starlette 1.6.0   │
                               │  • BodySizeLimitMiddleware           │
┌──────────────┐               │  • InMemoryRateLimiter (per-IP)      │
│ Owner Browser│ ─ ─ ─ ─ ─ ─ ─▶│  • verify_ingestion_auth             │
│ (LAN / Tunnel)│             │  • receive_sms / receive_heartbeat    │
└──────────────┘               │  • require_dashboard (auth + CSRF)   │
                               │  • receive_sms → dispatch_message()  │
                               │  monitor_loop (offline alerts)       │
                               │      │                               │
                               └──────┼───────────────────────────────┘
                                      │ channels.send()
                               ┌──────▼───────────────────────────────┐
                               │  External Notification Services      │
                               │  • SMTP (STARTTLS)                   │
                               │  • Telegram Bot API                  │
                               │  • Discord Webhook                   │
                               │  • Slack Webhook                     │
                               │  • ntfy.sh / self-hosted ntfy        │
                               │  • Pushover API                      │
                               │  • Custom webhook (admin-supplied URL) │
                               └──────────────────────────────────────┘
                               
Datastore:
  • SQLite (WAL mode, sms_archive.db) — messages, heartbeats, devices,
    channels, rules, deliveries, logs
  • .sms-relay-settings.json — persisted settings (on disk)
```

### Execution Environment

| Aspect | Detail |
|---|---|
| Runtime | Python 3.12, asyncio single-process |
| Server | uvicorn 0.52.4 |
| Container | `python:3.12-slim` Docker image, non-root `appuser:1000` |
| Database | SQLite 3.x, WAL journal mode |
| Deployment | Cloudflare Tunnel (public) or LAN-only (local network) |
| TLS termination | Cloudflare (tunnel) or direct HTTPS (rare, manual) |
| Processes | Single process only — rate limiter, broker, monitor loop are in-process |

### Transports

| Transport | Direction | Auth |
|---|---|---|
| HTTPS (Cloudflare Tunnel) | Phone → relay, Browser → relay | Cloudflare Access JWT / API tokens |
| HTTP (LAN) | Browser → relay | Trusted Host header (DNS rebinding guard) |
| SMTP STARTTLS | Relay → email provider | username/password + TLS |
| HTTPS | Relay → Telegram / Discord / Slack / ntfy / Pushover / webhook | API keys / webhooks / tokens (in config) |
| SQLite | In-process | File permissions on `sms_archive.db` |
| SSE (text/event-stream) | Relay → Browser | Dashboard auth (same as REST) |

### Trust Zones

| Zone | Boundary | Who/what crosses it |
|---|---|---|
| Z0: Untrusted Internet | Cloudflare edge → Tunnel | Any HTTP request through tunnel |
| Z1: Tunnel-authenticated | Cloudflare Access → Relay | Requests with valid JWT or service-token headers |
| Z2: LAN-trusted (no login) | Trusted Host check | LAN browser without auth |
| Z3: Admin-privileged | Dashboard auth | Admin token / Access user JWT / session cookie |
| Z4: Outbound network | Relay → notification services | Server-initiated HTTP(S) + SMTP |
| Z5: Persistent storage | Memory → SQLite / .json file | All in-process writes |

## DFD Slices

### Slice 1: SMS Ingestion → Notification Dispatch (highest risk)

```mermaid
graph LR
    A[Android Phone\nattacker-controlled input] -->|POST /api/sms\n{sender, message, timestamp}| B[BodySizeLimitMiddleware\n64 KB limit]
    B --> C[InMemoryRateLimiter\nper-IP rate limit]
    C --> D{verify_ingestion_auth}
    D -->|JWT / service token / API token| E[SQLite: insert_message]
    D -->|missing token| Z[401/403]
    E --> F[broker.publish("message")]
    E -->|BackgroundTask| G[dispatch_message]
    G --> H[resolve_destinations\nrules + default channels]
    H --> I[channels.send()\nSMTP / Telegram / Discord\nSlack / ntfy / Pushover\nwebhook]
    I --> J[External services\nSSRF target for webhook]
    H --> K[record_delivery\nSQLite]
```

**Attacker input**: `sender` (64 chars), `message` (20 KB), `device_name` (120 chars via header or body). All fed into regex matching (rules), notification payloads (Telegram 4 KB, Discord 1.9 KB, Slack 3.5 KB), and CSV export.

### Slice 2: Dashboard Auth & Data Access

```mermaid
graph LR
    A[Browser / Attacker] --> B{is_tunnel_request?}
    B -->|no (LAN)| C[is_trusted_lan_host\nHost header check]
    B -->|yes (tunnel)| D[allow_tunnel_dashboard?]
    C -->|pass| Z2[Local network identity\nno login]
    C -->|fail| Z4[403 Untrusted Host]
    D -->|no| Z5[403 Tunnel blocked]
    D -->|yes| E[verify_access_jwt\nAccess user JWT]
    E -->|valid + email claim| Z1[Cloudflare Access identity]
    E -->|service token (no email)| Z6[401 Rejected]
    E -->|fail| F[admin token / session cookie?]
    F -->|valid| Z3[Admin identity]
    F -->|fail| Z7[401 Sign-in required]
    Z2 --> G[Dashboard API\nmessages, settings, devices]
    Z1 --> G
    Z3 --> G
```

### Slice 3: Settings Update → Outbound Configuration Change

```mermaid
graph LR
    A[Authenticated User\nadmin/Cloudflare] --> B[PUT /api/settings]
    B --> C[SettingsUpdate validation]
    C --> D[save_settings\nwrites .sms-relay-settings.json]
    C --> E[mutate live settings object]
    E --> F[init_db\nre-initialises SQLite]
    D --> G[New SMTP/forwarding config\nnew webhook URLs]
    E --> G
    G --> H[Next message triggers\nSMTP/webhook dispatch\nSSRF possible]
```

### Slice 4: Heartbeat → Device Telemetry → Alerts

```mermaid
graph LR
    A[Android Phone\nheartbeats] --> B[POST /api/heartbeat\nor type=heartbeat on /api/sms]
    B --> C[verify_ingestion_auth]
    C --> D[upsert_device + heartbeat record]
    D --> E[broker.publish("device")]
    D --> F[SSE → Browser]\nlive status]
    E --> G[monitor_loop (60s)]
    G --> H{device_is_offline?}
    H -->|yes| I[mark_device_offline_alerted]
    I --> J[send_alert → channels]
```

## Control-Flow Slices (CFD)

### CFD 1: Dashboard Authentication Decision Tree

```mermaid
flowchart TD
    A[Request arrives] --> B{is_tunnel_request?}
    B -->|no| C{is_trusted_lan_host?}
    C -->|yes| D[Identity: local\nmethod=local]
    C -->|no| E[403: Untrusted Host]
    B -->|yes| F{allow_tunnel_dashboard?}
    F -->|no| G[403: Tunnel blocked]
    F -->|yes| H{Access JWT present?}
    H -->|yes| I{is_user_token?}
    I -->|has email| J[Identity: cloudflare-access\nfrom JWT claims]
    I -->|no email = service token| K[401: Service token rejected]
    H -->|no| L{admin_token configured?}
    L -->|yes| M{x-admin-token / Authorization valid?}
    M -->|yes| N[Identity: admin-token]
    M -->|no| O{session cookie valid?}
    O -->|yes| P[Identity: admin-session]
    O -->|no| Q[401: Sign-in required]
    L -->|no| R{Access SSO configured?}
    R -->|yes| S[403: No auth method]
    R -->|no| T[403: No remote access method]
```

**Security-critical path**: Service-token JWT → dashboard must be rejected (line: `is_user_token(claims)`). If a PyJWT vulnerability allows algorithm confusion or key confusion, a phone's service token could impersonate an admin user.

### CFD 2: Rate Limit → Auth → Ingestion

```mermaid
flowchart LR
    A[Request] --> B[BodySizeLimitMiddleware]
    B --> C[extract_client_ip]
    C --> D{rate limit check}
    D -->|exceeded| E[429 Too Many Requests]
    D -->|pass| F[verify_ingestion_auth]
    F --> G{Cloudflare JWT valid?}
    G -->|yes| H[accept]
    G -->|no| I{CF Access service token\nheaders match?}
    I -->|yes| H
    I -->|no| J{API token matches?}
    J -->|yes| H
    J -->|no| K[401/403]
```

**Critical**: Rate limit is checked *before* auth, but `extract_client_ip` trusts `cf-connecting-ip`, `true-client-ip`, and `x-forwarded-for` headers. A LAN attacker can spoof these to bypass per-IP rate limiting (requires valid token still).

## Framework Contracts and Hidden Control Channels

### 1. Proxy / CDN Header Trust

| Header | Used By | Trust Assumption | Risk |
|---|---|---|---|
| `cf-connecting-ip` | `extract_client_ip` → rate limiter | Cloudflare sets this; trusted for IP extraction | Attacker on LAN can spoof → rate limit bypass |
| `cf-ray` | `extract_cf_ray` → request tracing | Cloudflare sets this | No security impact |
| `x-forwarded-for` | `extract_client_ip` | Trusted as first IP | Same as above — spoofable on LAN |
| `true-client-ip` | `extract_client_ip` | Trusted | Same — spoofable on LAN |
| `host` | `is_trusted_lan_host` → DNS rebinding guard | Must match allowlist | Trusted, but only in LAN mode; tunnel mode bypasses via `is_tunnel_request` check |

### 2. Method / Path Override

| Mechanism | Impact |
|---|---|
| FastAPI routes are defined statically; no dynamic route generation. No `HTTPMethod` override. | Low |
| Pydantic `Discriminator` on `IngestPayload` — the `"type"` field determines payload schema. | Attacker can post `{"type":"heartbeat"}` to `/api/sms` to bypass SMS schema. This is by-design but means heartbeat schema is reachable on the SMS endpoint. |
| `extra="ignore"` on both payload models — unknown fields are silently dropped. | No security impact |

### 3. Middleware Contracts

| Middleware | Order | Security Role |
|---|---|---|
| `BodySizeLimitMiddleware` | 1st (custom) | Reject >64 KB bodies (including chunked) |
| `security_headers_middleware` | last (wraps all) | Sets X-Content-Type-Options, X-Frame-Options, Referrer-Policy on every response |
| FastAPI dependency injection | `Depends(enforce_ingestion_rate_limit)`, `Depends(verify_ingestion_auth)` | Runs per-route, before handler body |
| `StaticFiles` mount | `/static/*` | Serves static assets — Starlette CVE-2023-29159 (path traversal) applies but mitigated on Linux |

### 4. CSRF Protection Contract

- Custom header `X-SMS-Relay: 1` required for all non-GET dashboard endpoints.
- The header name cannot be sent cross-site by a browser without CORS preflight.
- The server **never** approves CORS preflights → browsers cannot forge cross-site requests.
- **Gap**: The cookie-auth path (`/dashboard/api/login`) uses the same CSRF header, but the cookie itself (`sms_relay_session`) is only set on login. No CSRF token rotation or binding to session ID.

### 5. Content Security Policy

- `DASHBOARD_CSP`: `default-src 'self'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; form-action 'self'`
- Applied only to the `FileResponse` for `/dashboard/` — API responses do not carry CSP.
- CSP is delivered via response headers on the HTML page; the JS app fetches APIs from the same origin.

### 6. Runtime-Mode Differences

| Mode | Behavior |
|---|---|
| Cloudflare Tunnel (`CF-Connecting-IP` present) | Dashboard blocked unless `allow_tunnel_dashboard=true`; health endpoint returns minimal data; rate limit uses `cf-connecting-ip` |
| LAN (no tunnel headers) | Dashboard open with Host check; health returns full data |
| `SMS_API_TOKEN` empty | Ingestion auth fails (401) for tunnel requests; LAN requests also fail 401 (the code path checks `is_external_tunnel` first, but since auth is required, it rejects regardless) |
| Both CF Access and API token empty | All requests get 401/403 — the app effectively shuts down ingestion |

### 7. Internal / Reserved Headers

| Header | Purpose | Security Relevance |
|---|---|---|
| `cf-connecting-ip` | Tunnel client IP → rate limiting | Spoofable → rate limit evasion |
| `cf-ray` | Request tracing | No security role |
| `cf-access-jwt-assertion` | Cloudflare Access user JWT | Verified by PyJWT against team JWKS |
| `cf-access-client-id` / `cf-access-client-secret` | Cloudflare Access service tokens | Constant-time comparison |
| `x-api-token` | Phone API token | Multiple comma-separated tokens supported |
| `authorization` | Bearer token fallback | Checked after Access JWT |
| `x-admin-token` | Admin token for dashboard | Constant-time comparison |
| `x-sms-relay` | CSRF header | Required for non-GET dashboard |

## Threat Model

### Threat Actors

| Actor | Capability | Motivation | Access |
|---|---|---|---|
| **A1: Unauthenticated Internet Attacker** | Can send HTTP requests through Cloudflare Tunnel. No valid session or token. | Spam, DoS, reconnaissance | Public tunnel endpoint |
| **A2: Authenticated Phone App (Compromised)** | Holds a valid API token or Cloudflare service token. Can post SMS/heartbeats. | Data exfiltration, alert flooding, configuration abuse | Valid ingestion credentials |
| **A3: Malicious Dashboard User** | Has dashboard access via admin token, session cookie, or Cloudflare Access user JWT. | Full admin access: read all SMS, change forwarding rules, export data | Valid dashboard credentials |
| **A4: LAN Network Attacker** | On the same LAN as the relay. Can spoof headers. | Token guessing, rate limit bypass, DNS rebinding | Local network access |
| **A5: Supply Chain Attacker** | Compromises a dependency (PyJWT, Starlette, cryptography). | Algorithm bypass, SSRF, DoS, memory corruption | Indirect via dependency |

### Assets

| Asset | Sensitivity | Storage |
|---|---|---|
| SMS messages (sender, body, OTP codes) | HIGH — personal communication, authentication codes | SQLite `sms_archive.db` |
| Device telemetry (battery, location IP, signal) | MEDIUM | SQLite `devices`, `heartbeats` |
| API tokens (phone) | HIGH — grants SMS ingestion | `.sms-relay-settings.json` (in memory at runtime, on disk in JSON) |
| Admin token | HIGH — grants dashboard admin | Same as above |
| SMTP password | HIGH — email account access | Same as above |
| Cloudflare Access secrets (client ID/secret) | HIGH | Same as above |
| Channel config (webhook URLs, bot tokens, passwords) | HIGH | SQLite `channels` table, JSON `config` column |
| Settings file (`.sms-relay-settings.json`) | HIGH — contains all secrets in plaintext | Local filesystem |

### Attack Scenarios

| # | Scenario | Actor | Precondition | Impact |
|---|---|---|---|---|
| T1 | PyJWT key confusion → phone service token impersonates admin on dashboard | A5 (supply chain) | CVE-2026-102275 / CVE-2017-11424 exploitable | Full dashboard access |
| T2 | PyJWKClient SSRF → internal network scan via JWKS redirect following | A1 (unauthenticated) | CVE-2026-102267 + valid JWT present | Internal network reconnaissance |
| T3 | Rate limit bypass via X-Forwarded-For spoofing → token guessing flood | A4 (LAN attacker) | Can set X-Forwarded-For header | Auth bypass via brute force |
| T4 | Webhook channel config → server-side SSRF | A3 (malicious admin) | Admin access to channel config | Internal network SSRF |
| T5 | Rule regex injection → DoS via ReDoS | A2 (phone app) | Can create rules via dashboard (admin) | Server DoS |
| T6 | PyJWT recursion DoS → 503 on ingestion | A1 (unauthenticated) | CVE-2026-101918 + large JWT | Service disruption |
| T7 | Settings update → SMTP config change → email abuse / SPF spoofing | A3 (malicious admin) | Admin dashboard access | Email reputation damage |
| T8 | SMS body → notification payload injection | A2 (phone app) | Valid API token | Information disclosure across channels |
| T9 | DNS rebinding → unauthorized dashboard access on LAN | A4 (LAN attacker) | No Host validation bypass | Full inbox access without auth |
| T10 | SQLite secrets file compromise | A4 (LAN) or OS attacker | File system access | All credentials exposed |

## Domain Attack Research

### Mode B: Library-as-Consumer (Security-Sensitive Dependencies)

#### PyJWT 2.15.1 — JWT / Authentication (CRITICAL)

The project's most critical security dependency. Used in `app/access.py` for Cloudflare Access JWT verification via `PyJWKClient.get_signing_key_from_jwt()`.

| Attack Class | CVE / Advisory | Mechanism | Impact | Mitigating Factor |
|---|---|---|---|---|
| Key confusion: public key as HMAC secret | CVE-2017-11424, CVE-2026-102275, CVE-2026-102269, CVE-2026-102273, CVE-2026-102271, CVE-2026-102268 | PyJWK accepts public JWK containers, BOM bytes, DER keys as HMAC secrets → forge tokens | Full auth bypass | Project hardcodes `algorithms=["RS256"]` — prevents alg switching. Key confusion via PyJWKClient may still allow accepting wrong key type. |
| Algorithm bypass via options mutation | CVE-2026-103001 | Options-dict mutation during decode → claim verification skipped | Auth bypass | Project uses explicit `options={"require": ["exp","iss","aud"]}` |
| SSRF via redirect following | CVE-2026-102267 | PyJWKClient follows HTTP redirects when fetching JWKS endpoint | Internal network SSRF | JWKS URL is Cloudflare's `/cdn-cgi/access/certs` — trusted domain |
| DoS via deep recursion | CVE-2026-101918, CVE-2026-102265 | Deeply nested JWT headers / payload → RecursionError | Service disruption (503) | Single-process → affects all requests while process is alive |
| ReDoS in PEM detection | CVE-2026-102270 | `is_pem_format()` vulnerability | Slowdown on JWT verification | Low practical risk |
| Revocation bypass | CVE-2026-102269 | Non-canonical signature encoding → verification still passes | Token accepted when it should be rejected | Low practical risk |
| JWK Set abort on malformed entry | CVE-2026-102274 | Malformed RSA JWK in JWKS → entire set parsing fails → JWKS unavailable for 60s | DoS of JWT verification | 60s backoff limits blast radius |

**Custom SAST targets**:
- `app/access.py:45` — `_jwk_client()` creates `PyJWKClient` with `cache_keys=True, lifespan=3600, timeout=5`
- `app/access.py:56` — `get_signing_key_from_jwt(token)` called from `verify_access_jwt`
- `app/access.py:60` — `jwt.decode(token, signing_key.key, algorithms=["RS256"], ...)`
- All 14+ PyJWT CVEs map to this code path

#### cryptography 50.0.2 — TLS / Crypto (HIGH)

Transitive dependency via pydantic[email]. Underpins SMTP STARTTLS in `app/channels.py`.

| Attack Class | CVE / Advisory | Mechanism | Impact |
|---|---|---|---|
| Bleichenbacher timing oracle | CVE-2023-50782 | PKCS#1 v1.5 padding oracle via timing | RSA key recovery |
| Wildcard DNS escape | CVE-2026-69248 | permittedSubtrees bypass in DNS SAN validation | MITM via wildcard |
| Duplicate self-signed intermediates | CVE-2026-69249 | Exponential certificate path building | DoS |

**Mitigation**: SMTP STARTTLS uses `smtplib.SMTP` which relies on system OpenSSL via `ssl` module. Project does not use `cryptography` directly.

#### Starlette 1.6.0 — Web Framework (HIGH)

| Attack Class | CVE / Advisory | Mechanism | Impact |
|---|---|---|---|
| Path traversal in StaticFiles | CVE-2023-29159 | `..` in URL path | Static file disclosure |
| SSRF via UNC paths | CVE-2026-48818 | Windows UNC path in file path | Internal file read |
| O(n²) DoS via Range header | CVE-2025-62727 | FileResponse Range parsing | CPU DoS |
| DoS via multipart/form-data | CVE-2024-47874 | Large multipart parsing | Memory DoS |
| Missing Host header validation | CVE-2026-48710 | Host header not validated | Host header poisoning |

**Mitigations in place**: Static files served from `static/` directory only; Linux deployment (no UNC); custom `BodySizeLimitMiddleware` handles body size; custom `security_headers_middleware` adds security headers.

#### FastAPI 0.141.1

| Attack Class | CVE / Advisory | Mechanism | Impact |
|---|---|---|---|
| DoS via python-multipart | CVE-2024-24762 | Multipart parsing DoS | Service disruption |
| CSRF — missing SameSite default | CVE-2021-32677 | Cookie SameSite default | CSRF vulnerability |

**Mitigations in place**: Custom `BodySizeLimitMiddleware` intercepts large bodies; custom CSRF via `X-SMS-Relay` header (no browser-accepted CORS); project uses `secure=True` cookie flag for tunnel requests.

#### Pydantic 2.13.5 — Input Validation (MEDIUM)

| Attack Class | CVE / Advisory | Mechanism | Impact |
|---|---|---|---|
| ReDoS in regex validation | CVE-2024-3772 | Regex validation on untrusted input | Slowdown |
| Infinity → infinite loop | CVE-2021-29510 | `float('inf')` in datetime parsing | DoS |

**Mitigations in place**: `allow_inf_nan=False` on `HeartbeatPayload`; message length limited to 20 KB; `max_length` constraints on all fields.

### Mode C: Domain-Specific Attack Research

#### JWT / Authentication Domain
- 14+ PyJWT advisories in last 12 months, all targeting the exact code path used in `app/access.py`
- Key confusion attacks are the highest-risk: if PyJWKClient accepts a key in the wrong format, the phone's service token could be used to forge an admin JWT
- SSRF via JWKS redirect following is relevant if `cf_access_team_domain` is misconfigured

#### SSRF / Outbound Request Domain
- Webhook channel accepts any admin-supplied URL (`http` or `https`)
- Uses `urllib.request.urlopen()` with a 10-second timeout — no IP allowlist, no DNS pre-resolution
- ntfpy server field also accepts arbitrary URLs
- This is **accepted risk** for admin-only functionality (documented in known gaps)

#### Deserialization Domain
- SQLite stores JSON blobs (device payloads, channel configs, rule configs)
- All JSON parsing uses `json.loads()` — no `yaml`, `pickle`, or `marshal`
- Low risk

#### Template / Rendering Domain
- No template engine used — static HTML served directly
- CSP applied to HTML page
- XSS mitigated by CSP + HTML escaping in JS
- Low risk

#### SMTP / Email Domain
- SMTP password stored in plaintext
- Email headers use `_header_safe()` to collapse whitespace/CRLF (prevents header injection)
- Email recipients parsed from comma/semicolon/newline-separated list
- Low risk for injection; medium risk for credential exposure

### Domain Attack Summary

| Domain | Risk Level | Primary Vulnerability Class | CVEs Relevant |
|---|---|---|---|
| JWT / Authentication | **CRITICAL** | Key confusion, algorithm bypass, SSRF via JWKS | 14+ PyJWT advisories |
| SSRF | MEDIUM (accepted risk) | Admin-supplied webhook URLs → internal network | None directly |
| DoS | MEDIUM | RecursionError in PyJWT, Starlette multipart, FileResponse Range | 5+ across PyJWT + Starlette |
| Path Traversal | LOW | StaticFiles on Linux | 1 (CVE-2023-29159, mitigated) |
| ReDoS | LOW | Pydantic regex, PyJWT PEM detection | 2 |
| Deserialization | LOW | JSON only | None |
| SMTP / Email | MEDIUM | Credential storage, header injection (mitigated) | None |

## Key Dependencies

| Package | Version | Category | Security-Relevant | CVEs (24mo) | Reachability |
|---|---|---|---|---|---|
| **PyJWT** | 2.15.1 | crypto/auth | **YES** — JWT verification for Cloudflare Access | 18 (14+ HIGH) | Direct, `app/access.py` — **critical auth path** |
| **Starlette** | 1.6.0 | web-framework | **YES** — ASGI routing, StaticFiles, FileResponse | 9 (3 HIGH) | Direct, `main.py` mounts |
| **cryptography** | 50.0.2 | crypto | **YES** — transitive, underpins SMTP STARTTLS | 10 (5 HIGH) | Transitive via pydantic[email] |
| **FastAPI** | 0.141.1 | web-framework | Partially | 2 (2 HIGH) | Direct, `main.py` |
| **pydantic** | 2.13.5 | validation | **YES** — input validation, ReDoS surface | 2 (1 MEDIUM) | Direct, all payload models |
| **uvicorn** | 0.52.4 | server | Partially | 2 (pre-2022, likely patched) | Direct, entry point |
| **anyio** | 4.15.1 | async | No (transitive) | 3 (out of scope) | Transitive via uvicorn |
| dnspython | 2.8.0 | network | No (transitive) | 1 (eventlet-only) | Transitive via email-validator |
| python-dotenv | 1.2.3 | config | No (API not used) | 1 (set_key not used) | Direct, not called |

## Phase 4 CodeQL Extraction Targets

### DFD Slice 1: JWT Verification (`app/access.py`)
| Source | Sink | Notes |
|---|---|---|
| `request.headers.get("cf-access-jwt-assertion")` | PyJWT `decode()` | RemoteFlowSource for untrusted JWT input → cryptographic verification |
| `PyJWKClient.get_signing_key_from_jwt(token)` | `jwt.decode(...)` | RemoteFlowSource for JWKS fetch → key type confusion |

### DFD Slice 2: SMS Ingestion → Notification Dispatch (`main.py` → `app/routing.py` → `app/channels.py`)
| Source | Sink | Notes |
|---|---|---|
| `payload.sender`, `payload.message` | `_http()` → `urllib.request.urlopen()` | LocalUserInput → HTTP request dispatch (SSRF for webhooks) |
| `config["url"]` (webhook) | `_http()` → `urllib.request.urlopen()` | LocalUserInput (admin-supplied) → HTTP request (SSRF) |
| `config["server"]` (ntfy) | `_http()` → `urllib.request.urlopen()` | LocalUserInput (admin-supplied) → HTTP request (SSRF) |

### DFD Slice 3: Rate Limit IP Extraction (`main.py`)
| Source | Sink | Notes |
|---|---|---|
| `request.headers.get("cf-connecting-ip")`, `x-forwarded-for`, `true-client-ip` | `rate_limiter.is_allowed()` | LocalUserInput → rate limiter key (header spoofing) |

### DFD Slice 4: SQLite Queries (`app/database.py`)
| Source | Sink | Notes |
|---|---|---|
| All query parameters | `conn.execute(...)` with `?` placeholders | LocalUserInput → SQL execution (parameterized, LOW risk) |

## Spec Gap Candidates

The project implements a specific SMS relay protocol documented in `SPEC.md` and `docs/companion_app_protocol.md`. The following spec commitments may have implementation gaps:

| Spec Requirement | Implementation | Gap? |
|---|---|---|
| R1: POST /api/sms accepts SMS → 201 | Implemented in `receive_sms` | None |
| R2: POST /api/sms accepts heartbeats → 201; POST /api/heartbeat → 200 | Implemented with discriminated union | None |
| R3: Multiple auth methods (JWT, service token, API token) | Implemented in `verify_ingestion_auth` | None |
| R4: Respond before slow forwarding | BackgroundTasks used | None |
| R5: Reject oversized/malformed with 413/422 | BodySizeLimitMiddleware + Pydantic validation | None |
| R17: Channels include generic webhook with HMAC-SHA256 | Implemented in `_send_webhook` | None |
| R19: Rules first-match-wins, top-down by position | Implemented in `resolve_destinations` | None |
| R25: LAN dashboard with Host allowlist | Implemented in `is_trusted_lan_host` | None |
| R26: Tunnel dashboard with Access JWT or admin token | Implemented in `authenticate_dashboard` | None |
| R28: CSRF via X-SMS-Relay header | Implemented in `require_dashboard` | None |
| R29: Per-IP rate limit before auth | Implemented via `dependencies=[Depends(enforce_ingestion_rate_limit)]` | None |

## Known False-Positive Sources

| Pattern | Reason | Location |
|---|---|---|
| `secrets.compare_digest` usage | Constant-time comparison — not timing-vulnerable | `verify_ingestion_auth`, `authenticate_dashboard`, `login` |
| Rate limit before auth | Deliberate design to throttle token guessing | `main.py` dependencies on `/api/sms` and `/api/heartbeat` |
| `X-Forwarded-For` trusted | Accepted: phone behind Cloudflare; documented gap for LAN spoofing | `extract_client_ip` |
| Webhook URL accepted from admin | Accepted risk: admin-only configuration; documented in known gaps | `app/channels.py` webhook config |
| `allow_inf_nan=False` on HeartbeatPayload | Deliberate — prevents NaN/Infinity from causing 500 errors | `main.py` HeartbeatPayload model |
| `extra="ignore"` on payload models | Deliberate — unknown fields silently dropped to maintain forward compatibility | `main.py` SmsPayload, HeartbeatPayload |
| Single-process architecture | Deliberate — documented constraint; no worker coordination needed for a single-owner relay | Docker deployment |
| Plaintext settings in `.sms-relay-settings.json` | Documented known gap — acceptable for single-owner self-hosted deployment | `app/config.py` save_settings |
| Plaintext secrets in SQLite | Documented known gap — acceptable if DB file is protected | `app/database.py` channels table |

## Out-of-Scope Paths

| Path | Reason |
|---|---|
| `docs/` | Documentation only — not executable |
| `static/fonts/` | Font files — no executable code |
| `.venv/` | Virtual environment — vendor code, not project code |
| `HANDOVER.md` | Project handover notes — not executable |
| `CLAUDE.md`, `MEMORY.md` | AI assistant context files — not executable |
| `sms_archive.db` (pre-existing) | Runtime database — not source code |
| `.sms-relay-settings.json` (if exists) | Runtime configuration file — not source code |
