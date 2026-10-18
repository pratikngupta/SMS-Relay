# Advisory Intelligence — SMS Relay

## Repository Identity

| Field | Value |
|---|---|
| **Resolved identity** | pratikngupta/SMS-Relay |
| **Resolution method** | git remote succeeded → https://github.com/pratikngupta/SMS-Relay.git → pratikngupta/SMS-Relay |
| **Git history available** | true (local .git present, 30 commits) |
| **Primary language** | Python 3.12 (FastAPI web app) |
| **Containerised** | Yes — Docker + Docker Compose (python:3.12-slim) |
| **Deployment** | Cloudflare Tunnel or LAN-only; optional Cloudflare Access SSO |

---

## Recent Advisories (last 24 months)

Advisories sourced from OSV API (all PyPI dependencies queried individually). No CVEs found for the project itself via NVD (keyword sms-relay returned 0 results).

### PyJWT (18 advisories) — CRITICAL

PyJWT is the project's only JWT library. The project uses PyJWT==2.15.1 with PyJWKClient to validate Cloudflare Access JWTs in app/access.py.

| ID | Published | Severity | Summary |
|---|---|---|---|
| GHSA-x33g-cr3x-6449 / CVE-2026-102275 | 2026-10 | 6.1 HIGH | OKP x/d JWK identity confusion |
| GHSA-gvp8-978c-rx2q / CVE-2026-103001 | 2026-09 | 6.1 HIGH | Options-dict mutation -> claim-verification bypass |
| GHSA-42vr-xj54-vc7v / CVE-2026-101918 | 2026-09 | 5.3 MEDIUM | Unauthenticated RecursionError DoS in payload parse |
| GHSA-9j54-fg26-wv3r / CVE-2026-102266 | 2026-09 | 6.1 HIGH | PyJWK accepts empty HMAC keys |
| GHSA-8wjv-2p76-3863 / CVE-2026-102265 | 2026-09 | 5.3 MEDIUM | RecursionError on deeply nested headers |
| GHSA-jwrc-g2q2-pq5p / CVE-2026-102270 | 2026-09 | 5.9 MEDIUM | ReDoS in is_pem_format |
| GHSA-hxm8-2xgr-2p9m / CVE-2026-102269 | 2026-09 | 5.3 MEDIUM | Non-canonical signatures -> revocation bypass |
| GHSA-ffc3-869f-jxw9 / CVE-2026-102268 | 2026-09 | 6.1 HIGH | Asymmetric-PEM detection bypass |
| GHSA-w2cx-738m-mc7w / CVE-2026-102273 | 2026-09 | 6.1 HIGH | Public JWK containers accepted as HMAC secrets |
| GHSA-9v7f-9g4p-ffgj / CVE-2026-102267 | 2026-09 | 6.1 HIGH | PyJWKClient follows redirects (SSRF) |
| GHSA-p4g4-x82p-q773 / CVE-2026-102271 | 2026-09 | 6.1 HIGH | DER public keys as HMAC secrets |
| GHSA-r6x4-923q-g947 / CVE-2026-102272 | 2026-09 | 6.1 HIGH | BOM bypass |
| GHSA-2gx3-rcp4-g85q / CVE-2026-101917 | 2026-09 | 5.3 MEDIUM | Amplification on unknown kid values |
| GHSA-w6j9-cwv2-h6wq / CVE-2026-102274 | 2026-09 | 5.9 MEDIUM | Malformed RSA JWK aborts entire JWK Set |
| GHSA-752w-5fwx-jx9f / CVE-2026-32597 | 2026-03 | 5.3 MEDIUM | Accepts unknown crit header extensions |
| GHSA-75c5-xw7c-p5pm / CVE-2024-53861 | 2024-12 | 2.7 LOW | Issuer field partial matches |
| GHSA-ffqj-6fqr-9h24 / CVE-2022-29217 | 2022-05 | 6.1 HIGH | Key confusion via public key formats |
| GHSA-r9jw-mwhq-wp62 / CVE-2017-11424 | 2022-05 | 7.5 HIGH | Key confusion (algorithm switch) |

### cryptography (10 advisories)

| ID | Published | Severity | Summary |
|---|---|---|---|
| GHSA-m2h6-j472-rp4c / CVE-2026-69248 | 2026-08 | 6.5 HIGH (v4) | Wildcard DNS names escape permittedSubtrees |
| GHSA-jwv3-5hgf-82ww / CVE-2026-69249 | 2026-08 | 6.9 HIGH (v4) | Duplicate self-signed intermediates -> exponential path-building |
| GHSA-g6cj-pr64-35w5 / CVE-2026-69247 | 2026-08 | 5.8 HIGH (v4) | PKCS#7 Bleichenbacher oracle |
| GHSA-3ww4-gg4f-jr7f / CVE-2023-50782 | 2024-02 | 7.4 HIGH | Bleichenbacher timing oracle |
| GHSA-9v9h-cgj8-h64p / CVE-2024-0727 | 2024-01 | 5.5 MEDIUM | Null pointer deref in PKCS12 parsing |
| GHSA-cf7p-gm2m-833m / CVE-2023-38325 | 2023-07 | 7.5 HIGH | SSH certificate mishandling |
| GHSA-w7pp-m8wf-vj6r / CVE-2023-23931 | 2023-02 | 5.3 MEDIUM | Cipher.update_into memory corruption |
| GHSA-79v4-65xg-pq4g / CVE-2024-12797 | 2025-02 | 3.7 LOW | Vulnerable OpenSSL in wheels |
| GHSA-x4qr-2fvf-3mr5 / CVE-2023-0286 | 2023-02 | 7.4 HIGH | OpenSSL NULL deref |
| GHSA-jfhm-5ghh-2f97 / CVE-2023-49083 | 2023-11 | 5.9 MEDIUM | PKCS7 NULL dereference |

**SMS Relay impact:** cryptography is a transitive dep (via pydantic[email]). Directly underpins SMTP STARTTLS in app/channels.py.

### Starlette (9 advisories)

| ID | Published | Severity | Summary |
|---|---|---|---|
| GHSA-wqp7-x3pw-xc5r / CVE-2026-48818 | 2026-06 | 7.5 HIGH | SSRF + NTLM theft via UNC paths (Windows) |
| GHSA-82w8-qh3p-5jfq / CVE-2026-54283 | 2026-06 | 7.5 HIGH | Form limits silently ignored - DoS |
| GHSA-7f5h-v6xp-fcq8 / CVE-2025-62727 | 2025-10 | 7.5 HIGH | O(n^2) DoS via Range header in FileResponse |
| GHSA-f96h-pmfr-66vw / CVE-2024-47874 | 2024-10 | 5.3 MEDIUM | DoS via multipart/form-data |
| GHSA-2c2j-9gv5-cj73 / CVE-2025-54121 | 2025-07 | 5.3 MEDIUM | DoS via large file parsing in multipart |
| GHSA-86qp-5c8j-p5mr / CVE-2026-48710 | 2026-06 | 5.3 MEDIUM | Missing Host header validation |
| GHSA-x746-7m8f-x49c / CVE-2026-48817 | 2026-06 | 5.3 MEDIUM | Arbitrary HTTP method via getattr |
| GHSA-jp82-jpqv-5vv3 / CVE-2026-54282 | 2026-06 | 5.3 MEDIUM | Unvalidated path -> hostname poisoning |
| GHSA-v5gw-mw7f-84px / CVE-2023-29159 | 2023-05 | 4.3 MEDIUM | Path traversal in StaticFiles |

### FastAPI (2 advisories)

| ID | Published | Severity | Summary |
|---|---|---|---|
| GHSA-2jv5-9r88-3w3p / CVE-2024-24762 | 2024-02 | 7.5 HIGH | DoS via python-multipart |
| GHSA-8h2j-cgx8-6xv7 / CVE-2021-32677 | 2021-06 | 7.5 HIGH | CSRF - missing SameSite cookie default |

### Pydantic (2 advisories)

| ID | Published | Severity | Summary |
|---|---|---|---|
| GHSA-mr82-8j83-vxmv / CVE-2024-3772 | 2024-04 | 5.3 MEDIUM | ReDoS in regex validation |
| GHSA-5jqp-qgf6-3pvh / CVE-2021-29510 | 2021-05 | 2.6 LOW | Infinity -> infinite loop in datetime |

### Other packages

| Package | Advisories | Details |
|---|---|---|
| dnspython | 1 | GHSA-3rq5-2g8h-59hc CVE-2023-29483: DoS via Tudoor (eventlet only) |
| python-dotenv | 1 | GHSA-mf9w-mj56-hr94 CVE-2026-28684: Symlink following in set_key (not used) |
| anyio | 3 | CVE-2026-63374/63349/64847: Transitive via uvicorn, out of direct scope |
| uvicorn | 2 | CVE-2020-7694/7695: Pre-2022, likely patched in 0.52.4 |
| email-validator | 0 | Clean |
| click | 0 | Clean |
| typing_extensions/inspection/h11/idna | 0 | Clean |

---

## Dependency Intelligence

### Summary: All Direct Dependencies by Security Risk

| Package | Pinned | Advisories (24mo) | Direct CVE Risk? |
|---|---|---|---|
| PyJWT | 2.15.1 | 18 | YES - PyJWKClient used directly in JWT verification |
| cryptography | 50.0.2 | 10 | Transitive - underpins SMTP STARTTLS |
| starlette | 1.6.0 | 9 | YES - core ASGI, StaticFiles, FileResponse |
| fastapi | 0.141.1 | 2 | Partially mitigated by project middleware |
| pydantic | 2.13.5 | 2 | YES - input validation, ReDoS risk |
| anyio | 4.15.1 | 3 | Transitive via uvicorn - out of direct scope |
| uvicorn | 0.52.4 | 2 | Pre-2022, likely patched |
| dnspython | 2.8.0 | 1 | Via email_validator; eventlet DoS only |
| python-dotenv | 1.2.3 | 1 | set_key not used by project |
| email-validator | 2.3.0 | 0 | Clean |
| click | 8.5.0 | 0 | Clean |

### Pattern Analysis: Recurring Bug Classes

| Bug Class | CVEs Found | Affected Components | Severity |
|---|---|---|---|
| JWT / auth bypass | 14+ across PyJWT | PyJWT (direct), Starlette (alg bypass) | HIGH |
| DoS / resource exhaustion | 10+ across Starlette, cryptography, pydantic | Starlette, cryptography, pydantic | HIGH |
| SSRF / redirect following | 3 across PyJWT | PyJWT PyJWKClient | HIGH |
| Path traversal | 1 Starlette CVE-2023-29159 | Starlette StaticFiles | MEDIUM |
| Memory corruption / NULL deref | 4 across cryptography | cryptography | MEDIUM-HIGH |
| Crypto/TLS weaknesses | 5 across cryptography | cryptography (Bleichenbacher) | HIGH |
| ReDoS | 2 (pydantic, PyJWT) | pydantic, PyJWT | MEDIUM |

### Highest-Risk Flows for Phase 3/5

1. Cloudflare Access JWT verification (app/access.py): PyJWT PyJWKClient.get_signing_key_from_jwt() called from user-facing endpoints. ~14 PyJWT CVEs target this exact code path - key confusion, algorithm bypass, SSRF via redirect following, DoS via recursion.

2. Static file serving (main.py -> StaticFiles): Path traversal (CVE-2023-29159) and Windows UNC SSRF (CVE-2026-48818) - Linux deployment mitigates UNC risk.

3. FileResponse for exports (main.py): O(n^2) DoS via Range header (CVE-2025-62727).

4. SMTP STARTTLS (app/channels.py -> smtplib.SMTP): cryptography underpins TLS; Bleichenbacher oracle (CVE-2023-50782) is relevant.

5. Webhook dispatch (app/channels.py -> urllib.request): Admin-supplied URLs - accepted SSRF for admin-only settings.



## Architecture Hints

### Component Topology

Phone -> FastAPI -> channels.send() -> External Services
    (SMTP, Telegram, Discord, Slack, ntfy, Pushover, Webhooks)

### Transports
- HTTP/HTTPS: Cloudflare Tunnel or LAN
- SMTP: STARTTLS to email providers
- Webhooks: POST to notification services
- SQLite: Local file-based persistence (WAL mode)
- SSE: Server-Sent Events for live dashboard

### Trust Boundaries
1. Internet-facing - Cloudflare Tunnel
2. LAN/localhost - Dashboard when tunnel disabled
3. Tunnel dashboard - Requires Cloudflare Access SSO
4. Admin-configured - Webhook URLs are admin-supplied

### Execution Environment
- Docker (python:3.12-slim), non-root user appuser:1000
- Single-process
- Single-process only

---

## Coverage Gaps

| Source | Status | Reason |
|---|---|---|
| NVD API | 0 results | No CVEs indexed |
| GitHub GHSA | Not queried | gh unavailable |
| Web search | Skipped |
| Project CVEs | 0 found |
| Patch diff | Skipped L2 only |
| Transitive deps | Partial |

### Known Mitigations
- Token guessing: constant-time + rate limiting
- CSRF: X-SMS-Relay header
- DNS rebinding: Host validation
- XSS: Strict CSP
- Memory DoS: 64 KB limit
- Header injection: whitespace collapsing
- CSV injection: prefix cells
- OTP leakage: token redaction
- Infinity/NaN: allow_inf_nan=False

### Known Gaps
- X-Forwarded-For trusted (rate limit evasion)
- Secrets in plaintext SQLite
- Admin sessions: no individual revoke
- Webhook URLs: SSRF accepted
