# Security model

## Threats considered

| Threat | Mitigation | Where |
|---|---|---|
| Anyone on the internet posting fake SMS | API tokens / CF service token / Access JWT required over the tunnel | `verify_ingestion_auth` |
| Token guessing | Per-IP rate limit before auth, keyed on the real TCP peer — the Cloudflare client-IP header is honored only from a Cloudflare/loopback peer and `X-Forwarded-For` is never read; constant-time compares | `enforce_ingestion_rate_limit`, `extract_client_ip` |
| SSRF via admin channel URLs | https-only; host resolved and connection pinned to a validated public IP (private/loopback/169.254.169.254 blocked, opt-in `allow_lan_outbound` for LAN); redirects not followed | `channels._http`, `channels._safe_addresses` |
| Stolen phone token reads inbox or changes SMTP | Phone API tokens never accepted for dashboard | `authenticate_dashboard` |
| Phone's Cloudflare service token used on the dashboard (bypasses 2FA) | Separate Access apps for `/dashboard` and `/api`; server only accepts **user** JWTs (with `email`) for the dashboard, service-token JWTs (`common_name`) only for ingestion | `access.is_user_token` |
| Remote dashboard exposure | Off by default; when on, needs Access JWT or admin token/session | `authenticate_dashboard` |
| Forged `Cf-Access-Jwt-Assertion` header | Signature (team JWKS), `aud`, `iss`, `exp` verified | `app/access.py` |
| CSRF via cookie auth | Non-GET needs `X-SMS-Relay: 1` (forces CORS preflight; none approved) | `require_dashboard`, `/login` |
| DNS rebinding against the no-login LAN dashboard | The connection must come from a **local address** and the Host must be this machine's own name/IP or an explicit `dashboard_hosts` entry (no blanket `.local`/`.lan`/single-label trust) | `is_trusted_lan_host` |
| XSS | Strict CSP `default-src 'self'`; all rendered data escaped | `DASHBOARD_CSP`, `escapeHtml` |
| Memory DoS via huge or chunked bodies | 64 KB limit counting streamed bytes | `BodySizeLimitMiddleware` |
| Crash via NaN/Infinity | `allow_inf_nan=False`; custom 422 handler never echoes input | `HeartbeatPayload`, `validation_error_handler` |
| Email header injection via sender | Whitespace/CRLF collapsed in headers | `_header_safe` |
| CSV formula injection | Cells starting with `= + - @` prefixed with `'` | `_csv_safe` |
| Secrets leaking to browser/logs | Write-only secrets; Telegram token redacted from errors; outbound channel logs name only the host, never the path (bot tokens and webhook URLs live in the path) | `public_settings`, `masked_config`, `channels.send`, `channels._http` |
| Phone telemetry leak via public health | Tunnel callers without dashboard access get only `{"status"}` | `get_health` |
| Duplicate SMS from app retries | Forwarding runs after the response | `BackgroundTasks` |
| Hang via a catastrophic rule regex | Patterns are compiled and length-capped when saved; a quantified group written inside a repeated group is refused outright, and any pattern that cannot match a worst-case input within 2 s (probed in a killable subprocess) is refused too. Matching skips patterns the heuristic flags | `validate_match_patterns`, `is_catastrophic_pattern`, `pattern_is_too_slow`, `matches_text` |
| Unconfigured relay accepts SMS | Ingestion is fail-closed: with no `SMS_API_TOKEN` and no CF Access service-token pair, every `/api/sms` and `/api/heartbeat` request gets 401 rather than being waved through | `verify_ingestion_auth` |
| Settings write to an arbitrary file | `db_path` must resolve inside the directory the relay runs from, so the dashboard cannot point SQLite at a path outside it | `validate_db_path` |
| SMTP test leaks the stored password | Testing a host other than the saved one requires that host's own password; plaintext login with a password is refused; the target passes the same SSRF address check as notification channels | `send_test_email`, `channels.target_is_allowed` |
| Alert flood from watch rules | Rule count capped (40), channels per rule capped (20), repeats throttled by `repeat_minutes`, alerts only fire on state transitions | `MAX_WATCH_RULES`, `WatchRuleIn`, `check_watch_rules` |
| Forged log/email lines from a compromised phone | Heartbeat and SMS text fields (device name, signal status, charge type, sender) have newlines/control characters collapsed to spaces | `_one_line` in `main.py`, `_header_safe` in `app/channels.py` |

## Known gaps

- Channel secrets are stored in plaintext in SQLite; protect the DB file.
- Admin sessions can't be revoked individually (rotate `admin_token` to sign everyone out).
- With `allow_lan_outbound` set, a malicious *admin* can point channels at any private/LAN
  address the flag permits (loopback and 169.254.169.254 stay blocked) — the dashboard is
  trusted admin territory, so this is an accepted trade-off for self-hosted LAN channels.
- The Cloudflare anycast ranges in `CLOUDFLARE_IP_RANGES` should be kept current; if they go
  stale, tunnel traffic degrades to a shared per-peer rate-limit bucket (slower to throttle,
  not an auth bypass).

## Regression checklist

Run against a temp copy (see CLAUDE.md) started with
`SMS_API_TOKEN=phoneTokA,phoneTokB SMS_ADMIN_TOKEN=adminSecret SMS_CF_ACCESS_CLIENT_ID=cid SMS_CF_ACCESS_CLIENT_SECRET=csec SMS_RATE_LIMIT_PER_MINUTE=12`.

| Request | Expected |
|---|---|
| App SMS with Bearer + CF headers | 201 |
| App heartbeat to `/api/sms` via tunnel headers (`CF-Ray`) | 201 |
| Heartbeat to `/api/heartbeat` | 200 |
| CF service-token headers only | 201 |
| No auth | 401 |
| Wrong token | 403 |
| Garbage `Cf-Access-Jwt-Assertion`, no token | 401 |
| Heartbeat with `"battery_temp_c": NaN` | 422 |
| 100 KB chunked body | 413 |
| `GET /api/health` with `CF-Ray` | 200 `{"status": ...}` only |
| `GET /dashboard/` with `CF-Ray`, tunnel dashboard disabled | 403 |
| Dashboard API with `CF-Ray` + phone token | 403 (or 401 when enabled) |
| `PUT /api/settings` without `X-SMS-Relay` | 403 |
| Any dashboard route with `Host: attacker.example` | 403 |
| `GET /api/health` with `Host: localhost:8000` (Docker healthcheck) | 200 |
| 13th bad-token request from one IP within a minute | 429 |
| Admin login wrong token / right token, then reload with cookie | 401 / 200 / still signed in |
| Service-token JWT (claims `common_name`, no `email`) → `/api/sms` / `/dashboard/api/me` | 201 / 401 |
| Channel create with an `http://` URL | 422 (https required) |
| Channel test → `https://169.254.169.254/latest/meta-data/` | 400 "Blocked ... internal" (even with `allow_lan_outbound`) |
| Channel test → `https://127.0.0.1/h` with `allow_lan_outbound=true` | 400 "Blocked" (loopback always) |
| Bad-token burst from one peer with rotating `X-Forwarded-For` | 429 (keyed on real peer; XFF ignored) |
| Dashboard route, local peer, `Host: not-my-machine.local` (not in allowlist) | 403 |
| `POST /dashboard/api/watch-rules` without `X-SMS-Relay` | 403 |
| Watch rule with `"threshold": Infinity` or a threshold outside the metric's range | 422 |
| 41st watch rule | 409 |
| Sorting rule with `match_body: "/(a+)+$/"` | 422 |
| Heartbeat with `device_name` containing `\n` | 200, name stored as one line |
| Watch alert whose channel is `https://127.0.0.1:9` | logged "Blocked ... internal", never sent |
| `GET /dashboard/api/messages?category=spam' OR 1=1--` | 422 (Literal, not SQL) |

JWT unit test: sign tokens with a local RSA key, stub `access._jwk_clients[issuer]` with an
object whose `get_signing_key_from_jwt` returns the public key, and check valid → accept;
other key / expired / wrong `aud` / wrong `iss` / garbage → reject.
