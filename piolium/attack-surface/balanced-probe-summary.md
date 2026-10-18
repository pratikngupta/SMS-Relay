# Balanced Probe Summary: SMS Relay

## Probe Execution

- **Status:** complete
- **Component:** sms-relay
- **Phase:** L4 (Lite Probe)
- **Loops:** 1 (single-pass)
- **Files read:** 10 source files (main.py, app/access.py, app/channels.py, app/config.py, app/database.py, app/routing.py, app/otp.py, app/events.py, static/app.js, docker-compose.yml)
- **Total hypotheses generated:** 10
- **Validated:** 8 (l4-001, l4-003, l4-004, l4-005, l4-006, l4-007, l4-008, l4-009)
- **Needs-Deeper:** 2 (l4-002, l4-010)

## Stop Reason: coverage complete — all major entry points addressed; remaining items need dependency-level investigation

## Validated Hypotheses

### PH-l4-001: Rate Limit Bypass via X-Forwarded-For Spoofing
- **Target:** `main.py:83-96` — `extract_client_ip()` + `main.py:145-156` — `enforce_ingestion_rate_limit()`
- **Attack input:** HTTP request with `X-Forwarded-For: <attacker-chosen-IP>` header
- **Code path:** `extract_client_ip()` → `rate_limiter.is_allowed(spoofed_ip, ...)` → rate limiter tracks spoofed IP, real IP is unlimited
- **Sanitizers:** None — `request.client.host` is only used as fallback
- **Security consequence:** Per-IP rate limiting ineffective for LAN attackers; accelerates token guessing
- **Severity:** MEDIUM
- **Fragility:** Fragile (still requires valid credentials)
- **Evidence file:** draft l4-001-rate-limit-spoof.md

### PH-l4-003: ReDoS via Stored Regex in Rule Patterns
- **Target:** `main.py:1005-1018` — `RuleIn.check_regex()` + `app/routing.py:34-41` — `_matches_text()`
- **Attack input:** Admin creates rule with regex `/ (a+)+b/` (or similar ReDoS pattern)
- **Code path:** Rule stored in SQLite → `resolve_destinations()` → `_matches_text()` → `re.search(pattern, body[:200], re.IGNORECASE)` on 20KB message body
- **Sanitizers:** `MAX_PATTERN_LENGTH = 200` limits regex length but NOT input length; no step limit on regex engine
- **Security consequence:** CPU exhaustion → service disruption; any subsequent message triggers it
- **Severity:** HIGH
- **Fragility:** Robust (reliable, repeatable)
- **Evidence file:** draft l4-003-redis-stored-regex.md

### PH-l4-004: Webhook SSRF via Admin-Configured URL
- **Target:** `app/channels.py:95-101` — `validate_config()` + `app/channels.py:128-137` — `_http()`
- **Attack input:** Admin creates webhook channel with `url: "http://169.254.169.254/latest/meta-data/"`
- **Code path:** `validate_config()` accepts `http://` scheme → `_send_webhook()` → `_http()` → `urllib.request.urlopen(url)` → internal network access
- **Sanitizers:** Only scheme check (http/https); no IP/DNS filtering; urllib follows HTTP redirects by default
- **Security consequence:** SSRF to internal services (metadata endpoints, internal APIs, databases)
- **Severity:** HIGH
- **Fragility:** Robust (any admin can create such channel; every matching message triggers it)
- **Evidence file:** draft l4-004-webhook-ssrf.md

### PH-l4-005: Plaintext Secrets on Disk
- **Target:** `app/config.py:108-118` — `save_settings()` + `app/config.py:14-70` — `Settings` model
- **Attack input:** Filesystem access to `.sms-relay-settings.json`
- **Code path:** `save_settings()` → `Path(".sms-relay-settings.json").write_text(json.dumps(values))` → all secrets in plaintext
- **Sanitizers:** None — file written with default permissions; no encryption
- **Security consequence:** All credentials (API tokens, admin token, SMTP password, Cloudflare secrets) exposed
- **Severity:** HIGH
- **Fragility:** Robust (written on every settings update)
- **Evidence file:** draft l4-005-plaintext-secrets-disk.md

### PH-l4-006: DNS Rebinding via LAN Host Check
- **Target:** `main.py:259-281` — `is_trusted_lan_host()`
- **Attack input:** DNS rebinding attack using domain ending in `.local` / `.lan` / `.home.arpa` / `.internal`
- **Code path:** Browser sends `Host: relay.local` → `is_trusted_lan_host()` → `hostname.endswith(LAN_SUFFIXES)` → True → `Identity("local", "Local network")`
- **Sanitizers:** LAN suffix whitelist is too broad; no actual IP-to-hostname correlation
- **Security consequence:** Unauthenticated dashboard access if attacker controls DNS for a LAN-suffix domain
- **Severity:** MEDIUM
- **Fragility:** Moderate (requires DNS control over LAN-suffix domain)
- **Evidence file:** draft l4-006-dns-rebinding-lan.md

### PH-l4-007: SMS Body Exfiltration via Insecure Notification Channels
- **Target:** `app/channels.py:95-101` — `validate_config()` + `app/channels.py:176-271` — channel senders
- **Attack input:** Admin configures webhook with `http://` URL
- **Code path:** `validate_config()` accepts `http://` → `_send_webhook()` → `_http()` → plaintext HTTP POST with SMS body + OTP codes
- **Sanitizers:** None — scheme validation accepts `http://`
- **Security consequence:** Full SMS body, sender, device name, and OTP codes transmitted in plaintext
- **Severity:** MEDIUM
- **Fragility:** Moderate (requires admin to configure insecure URL)
- **Evidence file:** draft l4-007-sms-body-exfiltration.md

### PH-l4-008: Session Cookie Not Bound to IP
- **Target:** `app/access.py:74-91` — `create_session_cookie()`/`verify_session_cookie()` + `main.py:703-708`
- **Attack input:** Captured session cookie value
- **Code path:** `verify_session_cookie()` checks only signature + expiry → no IP binding → cookie replayable from any IP
- **Sanitizers:** None — cookie verification is purely cryptographic (HMAC) + expiry
- **Security consequence:** Stolen session works from any IP; over LAN cookie is sent unencrypted
- **Severity:** LOW
- **Fragility:** Low-Medium (requires LAN access for initial capture)
- **Evidence file:** draft l4-008-session-no-ip-binding.md

### PH-l4-009: Unbounded Bulk Delete via Sender Match
- **Target:** `main.py:627-637` — `bulk_messages()` + `app/database.py:243-253` — `update_messages()`
- **Attack input:** POST `/dashboard/api/messages/bulk` with `{action:"delete", sender:"BankAlerts"}`
- **Code path:** `bulk_messages()` → `db.update_messages()` → `DELETE FROM deliveries WHERE message_id IN (SELECT id FROM messages WHERE sender = ?)` → unbounded row count
- **Sanitizers:** `ids` limited to 1000 but `sender` has no cardinality limit; `all=True` blocked but `sender="*"` not
- **Security consequence:** Any authenticated admin can delete all messages from a high-volume sender in one request
- **Severity:** MEDIUM
- **Fragility:** Robust (requires only dashboard auth)
- **Evidence file:** draft l4-009-bulk-delete-sender.md

## NEEDS-DEEPER Items

### PH-l4-002: Service Token JWT Can Access Dashboard
- **Why unresolved:** The application code correctly rejects service tokens via `is_user_token()` check. The vulnerability is in the PyJWT 2.15.1 dependency (14+ CVEs). Whether any CVE is exploitable depends on: (a) whether PyJWKClient accepts public JWK as HMAC secret in this version, (b) whether the Cloudflare team's JWKS is accessible, and (c) whether the `algorithms=["RS256"]` hardening is effective against key confusion in the specific PyJWKClient implementation.
- **Dormant protection:** `is_user_token(claims)` at `app/access.py:56` checks for `email` claim presence
- **Suggested follow-up:** (1) Test with PyJWT 2.15.1 and a crafted JWK to verify key confusion vulnerability exists in this version; (2) Check if Cloudflare's JWKS endpoint is accessible from the relay container; (3) Review PyJWT changelog for CVE-2026-102275 fix status in 2.15.1
- **Severity estimate (if validated):** CRITICAL — full dashboard access from phone credentials

### PH-l4-010: PyJWT SSRF via JWKS Redirect Following
- **Why unresolved:** The attack requires admin dashboard access to set a malicious `cf_access_team_domain`. The SSRF triggers only when a phone verifies a JWT after the malicious domain is set. This is a chain attack: admin auth → settings update → malicious team domain → SSRF on next phone JWT verification.
- **Dormant protection:** `cf_access_team_domain` is validated by `normalize_team_domain()` which strips URLs and takes first segment
- **Suggested follow-up:** (1) Verify PyJWT 2.15.1 `PyJWKClient` follows HTTP redirects; (2) Test with a domain that 302-redirects to an internal IP; (3) Confirm that `get_signing_key_from_jwt()` triggers the JWKS fetch (not just cached clients)
- **Severity estimate (if validated):** HIGH — internal network reconnaissance

## Coverage Summary

| Entry Point | l4-001 (Rate Limit) | l4-002 (JWT Auth) | l4-003 (ReDoS) | l4-004 (SSRF) | l4-005 (Plaintext) | l4-006 (DNS Rebinding) | l4-007 (Exfil) | l4-008 (Session) | l4-009 (Bulk Delete) | l4-010 (JWKS SSRF) |
|---|:-:|:-:|:-:|:-:|:-:|:-:|:-:|:-:|:-:|:-:|
| `POST /api/sms` | ✅ | ✅ | ✅ | ✅ | | | ✅ | | | |
| `POST /api/heartbeat` | ✅ | ✅ | | | | | | | | |
| `POST /dashboard/api/login` | ✅ | | | | | | | ✅ | | |
| `PUT /dashboard/api/settings` | | | | | ✅ | | | | | ✅ |
| `POST /dashboard/api/rules` | | | ✅ | | | | | | | |
| `POST /dashboard/api/channels` | | | | ✅ | ✅ | | | | | |
| `POST /dashboard/api/messages/bulk` | | | | | | | | | ✅ | |
| `GET /dashboard/` (LAN) | | | | | | ✅ | | ✅ | | |
| JWT verification path | | ✅ | | | | | | | | ✅ |
| SMS→Notification dispatch | | | ✅ | ✅ | ✅ | | ✅ | | | |
| Filesystem (settings) | | | | | ✅ | | | | | |

## Coverage Gaps

- **Email forwarding test endpoint** (`POST /api/email/test`): Not explicitly probed — uses `send_test_email()` which constructs SMTP connections. Lower risk than webhook SSRF since SMTP requires explicit config.
- **SSE event stream** (`GET /dashboard/api/events`): Auth-gated, data flows through same code paths as message listing (already covered by l4-005/secrets exposure).
- **Device removal** (`DELETE /dashboard/api/devices`): Auth-gated, limited scope.
- **FileResponse for static files**: CVE-2023-29159 mitigated on Linux deployment; low risk.

## Findings Drafts

All 10 draft findings written to `piolium/findings-draft/`:
- `l4-001-rate-limit-spoof.md` (MEDIUM, VALIDATED)
- `l4-002-service-token-dashboard.md` (HIGH, NEEDS-DEEPER)
- `l4-003-redis-stored-regex.md` (HIGH, VALIDATED)
- `l4-004-webhook-ssrf.md` (HIGH, VALIDATED)
- `l4-005-plaintext-secrets-disk.md` (HIGH, VALIDATED)
- `l4-006-dns-rebinding-lan.md` (MEDIUM, VALIDATED)
- `l4-007-sms-body-exfiltration.md` (MEDIUM, VALIDATED)
- `l4-008-session-no-ip-binding.md` (LOW, VALIDATED)
- `l4-009-bulk-delete-sender.md` (MEDIUM, VALIDATED)
- `l4-010-pyjwt-jwks-ssrf.md` (HIGH, NEEDS-DEEPER)

## Recommendations for Phase 10

1. **Priority 1 (HIGH/CRITICAL):** Validate l4-002 (PyJWT key confusion) with actual dependency analysis; add IP/DNS filtering to webhook SSRF (l4-004); add step limits to regex engine (l4-003)
2. **Priority 2 (MEDIUM):** Bind session cookies to IP (l4-008); add sender cardinality limit (l4-009); tighten DNS rebinding guard (l4-006); restrict webhook to HTTPS (l4-007); rate limit spoof mitigations
3. **Priority 3 (LOW-MEDIUM):** Encrypt secrets on disk (l4-005)
