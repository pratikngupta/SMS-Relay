# Unauthenticated Attack Surface

Reachable by an anonymous attacker — no valid session, token, or API key.

**Coverage**: 7 entry points | 3 by-design public | 3 middleware-gap | 1 missing-guard candidate
**Auth model**: Cloudflare Access JWT for tunnel dashboard; Cloudflare Access service-token headers + API tokens for ingestion; admin token + HttpOnly session cookie for LAN+admin auth. No session, token, or API key = anonymous.
**Coverage gaps**: Dynamically generated routes via reflection are not present; FastAPI static routing means all entry points should be captured.

## Pre-Auth HTTP / API Routes

| # | Method | Path | Handler (file:line) | Why pre-auth | Notable inputs / sinks | Blast radius |
|---|--------|------|---------------------|--------------|------------------------|--------------|
| 1 | GET | `/api/health` | `main.py:350` | **by-design** — public uptime check; returns minimal `{"status"}` over tunnel, full data on LAN | `device=` query param | Low: only health status over tunnel; full device telemetry on LAN without auth |
| 2 | GET | `/dashboard/api/health` | `main.py:350` | **by-design** — same handler, dual route | Same as #1 | Same as #1 |
| 3 | POST | `/api/sms` | `main.py:435` | **middleware-gap** — rate limit runs first (trusted XFF!), then auth; unauthenticated requests hit rate limiter and return 401/429 | `sender` (64), `message` (20KB), `timestamp`, `device_name` header | Medium: payload parsed, inserted into SQLite (rejected row), rate limited; message body reaches `dispatch_message` only if auth passes |
| 4 | POST | `/api/heartbeat` | `main.py:444` | **middleware-gap** — same as #3 but with HeartbeatPayload schema | `device_name`, `battery_level`, `ip_address`, `latency_ms`, etc. | Medium: same path; malformed heartbeats cause 422 (safe) |
| 5 | POST | `/dashboard/api/login` | `main.py:375` | **by-design** — intentionally public login endpoint for admin token exchange | `{token}` body; `X-SMS-Relay` CSRF header | High: 10 attempts/min rate limit; password-guessing attack surface |
| 6 | GET | `/dashboard/` | `main.py:583` | **missing-guard** — requires `require_dashboard_page` (Host check or tunnel allow) but no auth; serves the HTML login page | None (HTML file) | Low: serves login page; requires credentials for any data access |
| 7 | GET | `/static/*` | `main.py:237` (StaticFiles mount) | **by-design** — static assets (CSS, JS, fonts, manifest, SW) served without auth | File path via URL | Low: potential path traversal via CVE-2023-29159 (mitigated on Linux); no sensitive data in static/ |

## Other Unauthenticated Entry Points

Non-route surface reachable without auth — entry points not on the HTTP route table.

| Kind | Entry point (file:line) | Why pre-auth | Notes |
|------|-------------------------|--------------|-------|
| Root redirect | `main.py:577` — `GET /` → 307 to `/dashboard/` | by-design | Redirects to login page |
| Dashboard redirect | `main.py:580` — `GET /dashboard` → 307 to `/dashboard/` | by-design | Same |
| FileResponse fallback | `main.py:583` — `GET /dashboard/manifest.webmanifest` | by-design | PWA manifest — no auth needed for discovery |
| Service Worker | `main.py:589` — `GET /dashboard/sw.js` | by-design | PWA service worker — no auth needed for caching setup |
| Error pages | Starlette default error handler | by-design | 404/500 pages served without auth |

## Analysis Summary

### Highest-Risk Unauthenticated Entry Points

1. **`POST /api/sms` and `POST /api/heartbeat`** (Routes #3, #4)
   - **Why middleware-gap**: Rate limiter trusts `cf-connecting-ip`, `true-client-ip`, and `x-forwarded-for` headers. A LAN attacker can spoof these to bypass per-IP rate limiting. Auth still blocks unauthenticated requests, but token-guessing rate limiting is evadable on LAN.
   - **Inputs**: Full SMS body and heartbeats are parsed by Pydantic. Malformed payloads get 422 (safe). Valid-format payloads get 401/403 after auth fails.
   - **PyJWT attack surface**: If an attacker crafts a JWT token and sends it to these endpoints, PyJWT verification runs. The 14+ PyJWT CVEs (key confusion, SSRF, DoS) target exactly this code path. An unauthenticated attacker can attempt to exploit PyJWT vulnerabilities to bypass auth.

2. **`POST /dashboard/api/login`** (Route #5)
   - **Why by-design**: Login is intentionally public. 10 attempts/min rate limit provides some protection.
   - **Blast radius**: If admin token is weak/guessable, full dashboard access is achieved.
   - **Mitigations**: Constant-time comparison, rate limit per IP, CSRF header required.

3. **`GET /api/health` / `/dashboard/api/health`** (Routes #1, #2)
   - **Why by-design**: Public health check is intentional. Over tunnel, only `{"status"}` is returned.
   - **LAN gap**: On LAN (no tunnel), health returns full device telemetry without auth. This is a documented design decision but technically an info leak to any LAN user.

### Unauthenticated Input Processing Chain

```
Unauthenticated request → BodySizeLimitMiddleware (64 KB) → extract_client_ip (XFF trusting) 
    → rate_limiter.is_allowed() → verify_ingestion_auth → 401/403 (no handler body reached)
```

For `/dashboard/api/login`:
```
POST /dashboard/api/login → CSRF check (X-SMS-Relay) → rate limiter (10/min per IP) 
    → token comparison → 401/403 or session cookie set
```

For static files:
```
GET /static/* → StaticFiles → file path resolution → serve file (Linux: no path traversal)
```
