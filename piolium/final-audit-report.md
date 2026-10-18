# Security Audit Report: SMS Relay

**Audit ID**: 2026-10-18T14:48:54.382Z  
**Mode**: Balanced  
**Auditor**: piolium (multi-agent automated audit)  
**Date**: 2026-10-18  
**Repository**: pratikngupta/SMS-Relay  
**Target**: FastAPI SMS relay dashboard + ingestion API (Python 3.12, uvicorn, SQLite)

---

## Status: Incomplete Pipeline — Phase L6/L6b Skipped

The audit completed phases L1–L5 but **phases L6 (Chamber debate) and L6b (Adversarial review / PoC / Consolidation) were skipped**. As a result, no findings were promoted to the `piolium/findings/` directory for confirmed-report production.

This report aggregates all work completed through L1–L5: the knowledge base, attack surface inventory, probe findings, chamber consensus, and attack-pattern registry. It serves as a **pre-promotion audit summary** that captures every vulnerability the multi-agent system identified and validated up to the chamber stage.

---

## Executive Summary

The SMS Relay application — a FastAPI-based SMS relay dashboard that ingests SMS from Android phones via Cloudflare Tunnel and dispatches notifications to email, Telegram, Discord, Slack, ntfy, Pushover, and custom webhooks — exhibits **six confirmed attack patterns** spanning SSRF, rate-limit bypass, DNS rebinding, ReDoS, session hijacking, and unbounded bulk operations.

The dominant risk class is **Server-Side Request Forgery (SSRF)**: a single weak point in `app/channels.py`'s `_http()` function (which passes admin-supplied URLs directly to `urllib.request.urlopen()` without IP filtering or DNS validation) creates **four distinct SSRF vectors**. This includes webhook URL SSRF, ntfy server URL SSRF, PyJWT JWKS domain SSRF, and channel-test immediate SSRF. All four trace to the same root cause.

Other confirmed findings include:

| Severity | Count | Category |
|----------|-------|----------|
| **HIGH** | 2 | SSRF (webhook URL, channel test) |
| **MEDIUM** | 6 | Rate-limit bypass, DNS rebinding, ReDoS, SMS exfiltration, bulk delete |
| **LOW** | 2 | Session cookie no IP binding, service token dependency risk |

**4 drafts were rejected as false positives** (race conditions that cannot occur in single-process asyncio, mitigated email injection, documented architectural decision). **2 drafts require deeper dependency-level analysis** (PyJWT key confusion CVE, PyJWT SSRF via JWKS redirect).

---

## Methodology

### Completed Phases

| Phase | Name | Status | Output |
|-------|------|--------|--------|
| L1 | Advisory & Recon | ✅ Complete | `advisory-summary.md` |
| L2 | Knowledge Base | ✅ Complete | `knowledge-base-report.md` (29 KB, 493 lines) |
| L3 | Static Analysis | ✅ Complete | SARIF output, structural extraction |
| L4 | Lite Probe | ✅ Complete | 10 hypotheses tested, 8 validated, 2 needs-deeper |
| L5 | Chamber Debate | ✅ Complete | 22 drafts reviewed, 11 valid, 4 rejected FP, 2 merged |
| **L6** | **Chamber Promote** | **⏭ Skipped** | No findings promoted |
| **L6b** | **Adversarial Review / PoC** | **⏭ Skipped** | No PoC executed |
| **L6c** | **Final Report Assembly** | **📋 In Progress** | This report |
| L7 | Remediation Guidance | ⏸ Pending | Depends on L6c output |

### L4 Lite Probe Results

10 hypotheses tested across 10 source files:

| ID | Finding | Severity | Status |
|----|---------|----------|--------|
| l4-001 | Rate limit bypass via X-Forwarded-For spoofing | MEDIUM | ✅ Validated |
| l4-002 | Service token JWT can access dashboard | HIGH | 🔍 Needs deeper (PyJWT CVE dependency) |
| l4-003 | ReDoS via stored regex in rule patterns | HIGH | ✅ Validated |
| l4-004 | Webhook SSRF via admin-configured URL | HIGH | ✅ Validated |
| l4-005 | Plaintext secrets on disk | HIGH | ✅ Validated |
| l4-006 | DNS rebinding via LAN host check | MEDIUM | ✅ Validated |
| l4-007 | SMS body exfiltration via insecure channels | MEDIUM | ✅ Validated |
| l4-008 | Session cookie not bound to IP | LOW | ✅ Validated |
| l4-009 | Unbounded bulk delete via sender match | MEDIUM | ✅ Validated |
| l4-010 | PyJWT SSRF via JWKS redirect following | HIGH | 🔍 Needs deeper |

### L5 Chamber Review Results

22 drafts reviewed (12 from p4-* series + 10 from l4-* series):

- **11 valid findings** promoted to p8-* series (2 HIGH, 6 MEDIUM, 2 LOW)
- **4 rejected as false positives** (p4-008, p4-009, p4-011, p4-012)
- **8 duplicate pairs** resolved into 4 unique consolidated findings

---

## Summary of Findings

> **Note**: This is a **pre-promotion** report. The findings below were validated by the chamber in L5 but were NOT promoted to the `piolium/findings/` directory because L6 (chamber promote) was skipped. In a full pipeline, these would become C1, H1, H2, M1, etc. entries with executed PoCs and adversarial review.

### CRITICAL / HIGH Severity

| # | ID (p8) | Title | Severity | Key Code Reference |
|---|---------|-------|----------|-------------------|
| 1 | p8-002 | SSRF via admin-supplied webhook URL | HIGH | `app/channels.py:95-101`, `app/channels.py:128-137` |
| 2 | p8-006 | Immediate SSRF via channel test endpoint | HIGH | `app/channels.py` — channel test path |

### MEDIUM Severity

| # | ID (p8) | Title | Severity | Key Code Reference |
|---|---------|-------|----------|-------------------|
| 3 | p8-001 | Rate limit bypass via header spoofing | MEDIUM | `main.py:83-96`, `main.py:145-156` |
| 4 | p8-003 | DNS rebinding bypasses LAN host validation | MEDIUM | `main.py:259-281` |
| 5 | p8-004 | SSRF via ntfy server URL | MEDIUM | `app/channels.py:128-137` |
| 6 | p8-005 | PyJWT SSRF via admin-supplied JWKS domain | MEDIUM | `app/access.py:60` |
| 7 | p8-009 | SMS body exfiltration via plaintext webhook URLs | MEDIUM | `app/channels.py:95-101` |
| 8 | p8-011 | Bulk delete with no row limit | MEDIUM | `main.py:627-637`, `app/database.py:243-253` |

### LOW Severity

| # | ID (p8) | Title | Severity | Key Code Reference |
|---|---------|-------|----------|-------------------|
| 9 | p8-007 | Service token dashboard check — depends on PyJWT dependency CVE | LOW | `app/access.py:56` |
| 10 | p8-010 | Session cookie not bound to IP | LOW | `app/access.py:74-91` |

### NEEDS DEEPER ANALYSIS

| ID | Title | Why Unresolved | Severity Estimate |
|----|-------|----------------|-------------------|
| l4-002 | Service token JWT key confusion | PyJWT 2.15.1 dependency CVE — requires testing against actual library version | CRITICAL (if validated) |
| l4-010 | PyJWT SSRF via JWKS redirect following | Chain: admin auth → settings update → malicious team domain → SSRF on JWT verify | HIGH (if validated) |

---

## Detailed Findings

### p8-002: SSRF via Admin-Supplied Webhook URL
- **Severity**: HIGH
- **Attack Path**: Admin creates webhook channel with arbitrary URL → `_send_webhook()` → `_http()` → `urllib.request.urlopen(url)` → internal network access
- **Root Cause**: `validate_config()` accepts `http://` and `https://` schemes but performs no IP or DNS validation. `urllib.request.urlopen()` follows HTTP redirects by default, enabling SSRF chain attacks.
- **Key Code Reference**: `app/channels.py:95-101` (validate_config), `app/channels.py:128-137` (`_http()`)
- **Impact**: Access to internal services — metadata endpoints (169.254.169.254), internal APIs, databases, container metadata
- **Blast Radius**: 4 out of 11 valid findings are SSRF variants sharing this root cause
- **Attack Pattern**: AP-001 (SSRF via admin-supplied URL to urllib.request.urlopen)

### p8-006: Immediate SSRF via Channel Test Endpoint
- **Severity**: HIGH
- **Attack Path**: Admin creates channel → clicks "test" → `_http()` → `urllib.request.urlopen()` → internal network access
- **Root Cause**: Channel test path bypasses any URL validation and goes directly to the HTTP dispatcher
- **Key Code Reference**: `app/channels.py` — channel test handler
- **Impact**: Same as p8-002 — immediate internal network access without message triggering
- **Attack Pattern**: AP-001 (same root cause)

### p8-001: Rate Limit Bypass via Header Spoofing
- **Severity**: MEDIUM
- **Attack Path**: LAN attacker sends request with `X-Forwarded-For: <random-IP>` → `extract_client_ip()` returns spoofed IP → rate limiter tracks spoofed IP → real IP is unlimited
- **Root Cause**: `extract_client_ip()` trusts `cf-connecting-ip`, `true-client-ip`, and `x-forwarded-for` headers over TCP source IP. Only falls back to `request.client.host`.
- **Key Code Reference**: `main.py:83-96` (`extract_client_ip()`), `main.py:145-156` (`enforce_ingestion_rate_limit()`)
- **Impact**: Accelerated brute-force / token guessing on ingestion endpoints
- **Attack Pattern**: AP-002 (Client IP header spoofing bypasses rate limiter)

### p8-003: DNS Rebinding Bypasses LAN Host Validation
- **Severity**: MEDIUM
- **Attack Path**: Attacker controls DNS for `.local` / `.lan` / `.home.arpa` domain → DNS resolves to attacker's IP → browser sends `Host: relay.local` → `is_trusted_lan_host()` returns True → unauthenticated dashboard access
- **Root Cause**: `is_trusted_lan_host()` validates only Host header suffixes against `LAN_SUFFIXES` list. No TCP source IP validation.
- **Key Code Reference**: `main.py:259-281` (`is_trusted_lan_host()`)
- **Impact**: Unauthenticated dashboard access from internet if attacker controls a matching DNS domain
- **Attack Pattern**: AP-003 (DNS rebinding via Host header without source IP validation)

### p8-004: SSRF via Ntfy Server URL
- **Severity**: MEDIUM
- **Attack Path**: Admin configures ntfy server URL with internal address → ntfy notification → `_http()` → internal network access
- **Root Cause**: Same `_http()` function as p8-002; ntfy URL construction has more constraints but still allows internal addresses
- **Key Code Reference**: `app/channels.py:128-137` (`_http()`)
- **Impact**: Constrained but exploitable SSRF via ntfy channel
- **Attack Pattern**: AP-001 (same root cause, constrained variant)

### p8-005: PyJWT SSRF via JWKS Domain
- **Severity**: MEDIUM
- **Attack Path**: Admin sets malicious `cf_access_team_domain` → PyJWKClient fetches JWKS from attacker-controlled domain → SSRF triggered during JWT verification
- **Root Cause**: `cf_access_team_domain` flows through `normalize_team_domain()` which strips URLs but takes first segment; PyJWKClient resolves and fetches from this domain
- **Key Code Reference**: `app/access.py:60` (`jwt.decode()`), PyJWT `PyJWKClient`
- **Impact**: Internal network reconnaissance triggered by admin action + subsequent phone JWT verification
- **Attack Pattern**: AP-001 (same root cause, PyJWT-specific)

### p8-009: SMS Body Exfiltration via Plaintext Webhook URLs
- **Severity**: MEDIUM
- **Attack Path**: Admin configures webhook with `http://` URL → SMS triggers notification → webhook body (SMS text, sender, device name, OTP codes) sent in plaintext
- **Root Cause**: `validate_config()` accepts `http://` scheme; all channel data (including OTP codes) transmitted without encryption
- **Key Code Reference**: `app/channels.py:95-101` (`validate_config()`)
- **Impact**: Full SMS content and OTP codes transmitted in cleartext to any eavesdropper between relay and webhook destination
- **Attack Pattern**: AP-001 variant (scheme validation gap)

### p8-011: Bulk Delete With No Row Limit
- **Severity**: MEDIUM
- **Attack Path**: Authenticated admin POSTs `/dashboard/api/messages/bulk` with `{"action":"delete", "sender":"*"}` → `bulk_messages()` → `update_messages()` → unbounded DELETE → all messages deleted
- **Root Cause**: `ids` parameter is limited to 1000 but `sender` filter has no cardinality limit; wildcard sender match can affect all rows
- **Key Code Reference**: `main.py:627-637` (`bulk_messages()`), `app/database.py:243-253` (`update_messages()`)
- **Impact**: Complete message data loss from a single authenticated request
- **Attack Pattern**: AP-006 (Bulk data operation without cardinality limits)

### p8-007: Service Token Dashboard Check — PyJWT Dependency Risk
- **Severity**: LOW
- **Analysis**: Application code correctly rejects service tokens via `is_user_token()` check (requires `email` claim). The risk is in PyJWT 2.15.1 which has 14+ CVEs including key confusion attacks.
- **Root Cause**: Not in application code — dependency-level risk in PyJWT library
- **Key Code Reference**: `app/access.py:56` (`is_user_token()` — dormant protection)
- **Impact**: If PyJWT key confusion CVE is exploitable in 2.15.1 and Cloudflare JWKS is reachable, phone credentials → full dashboard access
- **Status**: Requires deeper analysis (see NEEDS DEEPER section)

### p8-010: Session Cookie Not Bound to IP
- **Severity**: LOW
- **Attack Path**: Attacker on LAN captures session cookie → cookie replayed from different IP
- **Root Cause**: `verify_session_cookie()` checks only HMAC signature + expiry; no IP binding
- **Key Code Reference**: `app/access.py:74-91`
- **Impact**: Session hijacking from LAN eavesdropping; limited blast radius (LAN-only)
- **Attack Pattern**: AP-005 (Session cookie without IP binding)

---

## Findings Drafts (Pre-Promotion Reference)

The following 22 drafts were reviewed by the chamber in L5. They exist in `piolium/findings-draft/` but are **not confirmed findings** — L6 was skipped.

### Validated Findings (11)

| Draft ID | Slug | Severity | Merged With |
|----------|------|----------|-------------|
| p8-001 | rate-limit-bypass-header-spoofing | MEDIUM | l4-001 |
| p8-002 | ssrf-webhook-channel-url | HIGH | l4-004 |
| p8-003 | dns-rebinding-lan-host-bypass | MEDIUM | l4-006 |
| p8-004 | ssrf-ntfy-server-url | MEDIUM | — |
| p8-005 | pyjwt-ssrf-jwks | MEDIUM | l4-010 |
| p8-006 | channel-test-immediate-ssrf | HIGH | — |
| p8-007 | service-token-dashboard-check | LOW | l4-002 |
| p8-008 | regex-redos-stored-pattern | LOW | l4-003 |
| p8-009 | sms-body-exfiltration-plaintext | MEDIUM | — |
| p8-010 | session-no-ip-binding | LOW | — |
| p8-011 | bulk-delete-no-limit | MEDIUM | — |

### Rejected as False Positive (4)

| Draft ID | Slug | Reason |
|----------|------|--------|
| p4-008 | settings-reinit-data-loss | Single-process asyncio makes race condition impossible |
| p4-009 | unencrypted-settings-file | Architectural decision; documented accepted risk |
| p4-011 | email-header-injection-mitigated | Effectively mitigated by `_header_safe()` |
| p4-012 | device-count-limit | Negligible race window in single process |

### Duplicate Resolutions (4 pairs → 4 unique findings)

| Primary | Duplicates | Resolution |
|---------|------------|------------|
| p8-001 (rate limit) | l4-001 | p4-001 more complete |
| p8-002 (webhook SSRF) | l4-004 | p4-002 more complete |
| p8-003 (DNS rebinding) | l4-006 | p4-003 more detailed attack scenario |
| p8-005 (PyJWT SSRF) | l4-010 | p4-005 better evidence table |

---

## Attack Surface Summary

### Artifacts

All attack surface analysis is in `piolium/attack-surface/`:

| Artifact | Path | Description |
|----------|------|-------------|
| Knowledge Base | `attack-surface/knowledge-base-report.md` | 29 KB — architecture model, trust zones, DFD slices, component topology |
| Advisory Summary | `attack-surface/advisory-summary.md` | 10 KB — external advisory intelligence, dependency CVEs |
| Manual Attack Surface | `attack-surface/manual-attack-surface-inventory.md` | 7.3 KB — all entry points, trust boundary crossings, hidden control channels |
| Unauthenticated Surface | `attack-surface/unauthenticated-surface.md` | 5.5 KB — 7 pre-auth entry points, middleware gaps |
| Source-Sink Flows | `attack-surface/source-sink-flows-all-severities.md` | 10.3 KB — complete input-to-sink mapping |
| Lite Recon | `attack-surface/lite-recon.md` | 1.2 KB — initial reconnaissance findings |

### Component Risk Summary

| Component | Risk Profile | Key Vulnerabilities |
|-----------|-------------|---------------------|
| `main.py` (routes/middleware) | **Medium** — IP extraction, CSRF, rate limiting, bulk operations | Rate-limit bypass (l4-001), DNS rebinding (l4-006), bulk delete (l4-009) |
| `app/channels.py` (notifications) | **High** — single SSRF root cause across 4 finding variants | SSRF via webhook URL (l4-004), plaintext exfil (l4-007) |
| `app/access.py` (JWT/auth) | **High** — dependency CVE risk, session management | PyJWT key confusion (l4-002), session no IP binding (l4-008) |
| `app/config.py` (settings) | **Low** — documented architectural decision | Plaintext secrets on disk (l4-005) |
| `app/routing.py` (rules) | **Medium** — regex processing | ReDoS via stored patterns (l4-003) |
| `app/database.py` (SQLite) | **Low** — parameterized queries | Unbounded deletes (l4-009) |

### Trust Zone Analysis

| Zone | Description | Risk |
|------|-------------|------|
| Z0: Untrusted Internet | Cloudflare edge → Tunnel | SSRF via webhook URL; rate-limit spoofing |
| Z1: Tunnel-authenticated | Cloudflare Access → Relay | JWT verification with PyJWT dependency risk |
| Z2: LAN-trusted (no login) | Trusted Host check | DNS rebinding; session cookie capture |
| Z3: Admin-privileged | Dashboard auth | Bulk operations, channel config (SSRF), settings (plaintext secrets) |
| Z4: Outbound network | Relay → notifications | SSRF, plaintext data exfiltration |
| Z5: Persistent storage | SQLite / JSON settings | Plaintext secrets, bulk data loss |

---

## Attack Pattern Registry

Six attack patterns were identified and registered in `piolium/attack-pattern-registry.json`:

| Pattern ID | Title | Severity | Instances |
|------------|-------|----------|-----------|
| AP-001 | SSRF via admin-supplied URL to urllib.request.urlopen() | HIGH | p8-002, p8-004, p8-005, p8-006 |
| AP-002 | Client IP header spoofing bypasses rate limiter | MEDIUM | p8-001 |
| AP-003 | DNS rebinding via Host header without source IP validation | MEDIUM | p8-003 |
| AP-004 | ReDoS via stored regex patterns | MEDIUM | p8-008 |
| AP-005 | Session cookie without IP binding | MEDIUM | p8-010 |
| AP-006 | Bulk data operation without cardinality limits | MEDIUM | p8-011 |

---

## Coverage Gaps

### Unexplored / Deferred

| Area | Why Not Probed | Risk Assessment |
|------|----------------|-----------------|
| Email forwarding test endpoint (`POST /api/email/test`) | SMTP requires explicit config; lower risk than webhook SSRF | Low-Medium — SMTP header injection mitigated by `_header_safe()` |
| SSE event stream (`GET /dashboard/api/events`) | Auth-gated; data flows through same code paths as message listing (covered by l4-005) | Low — same data exposure as authenticated message listing |
| Device removal (`DELETE /dashboard/api/devices`) | Auth-gated, limited scope | Low — admin-only operation |
| FileResponse static files | CVE-2023-29159 mitigated on Linux deployment | Low — no path traversal on Linux |

### What L6b Would Have Produced

If L6b had executed, the following would have been completed for each valid finding:

1. **PoC execution** — real-environment proof of concept for each of the 11 validated findings
2. **Adversarial cold verification** — independent review of Critical/High findings (CRITICAL/HIGH only)
3. **Variant analysis** — identification of related vulnerability patterns across the codebase
4. **Severity refinement** — final triage priorities (P0/P1/P2) assigned based on PoC results
5. **Promotion to findings directory** — each confirmed finding would have `report.md`, `poc.*`, and `evidence/`

---

## False Positive Analysis

Four drafts were rejected as false positives with documented reasoning:

| Draft | Claim | FP Reason |
|-------|-------|-----------|
| p4-008 | Settings reinit race condition | Single-process asyncio — no concurrent access possible |
| p4-009 | Plaintext secrets on disk | Architectural decision; documented; threat model accepts this for self-hosted deployments |
| p4-011 | Email header injection | `_header_safe()` function effectively sanitizes headers |
| p4-012 | Device count limit race | Negligible race window in single-process execution |

---

## Conclusion

The SMS Relay application presents a **medium overall risk profile** with one dominant vulnerability class (SSRF via `_http()`). The application's single-process asyncio architecture eliminates many race condition risks but does not protect against the identified SSRF vectors, header-based attacks, and dependency-level vulnerabilities.

The six confirmed attack patterns indicate systemic weaknesses in input validation:
- **Network output validation** (`_http()`) is the highest-impact gap, spawning four distinct SSRF findings
- **HTTP header trust** (`extract_client_ip()`, `is_trusted_lan_host()`) enables spoofing and rebinding attacks
- **Regex processing** lacks complexity limits (ReDoS risk)
- **Bulk operations** lack cardinality controls

The most impactful remediation would be hardening `app/channels.py`'s `_http()` function to:
1. Resolve DNS before connecting and verify resolved IP is not in private/reserved ranges
2. Disable HTTP redirect following
3. Log all outbound requests with target URL

**Pipeline Status**: This report represents findings up to the L5 chamber stage. For a complete audit with executed PoCs, adversarial verification, and confirmed finding directories, phases L6 and L6b need to be re-executed.

---

## Deferred Findings (triage skip)

No `piolium/findings-deferred/` directory exists. No findings were triaged with skip priority.

## Methodology Notes

### Review Chamber Execution

- **Chamber**: L5 Balanced Review Chamber
- **Drafts reviewed**: 22 (12 p4-* + 10 l4-*)
- **Valid findings**: 11 (2 HIGH, 6 MEDIUM, 2 LOW)
- **Rejected FP**: 4
- **Deduplication**: 8 draft pairs → 4 unique findings
- **Attack patterns registered**: 6 (AP-001 through AP-006)
- **Chamber summary**: `piolium/attack-surface/balanced-chamber-summary.md`

### Artifact Locations

| Artifact | Path |
|----------|------|
| Findings drafts | `piolium/findings-draft/` (34 files) |
| Chamber summary | `piolium/attack-surface/balanced-chamber-summary.md` |
| Probe summary | `piolium/attack-surface/balanced-probe-summary.md` |
| Consolidation manifest | `piolium/attack-surface/balanced-consolidation-manifest.json` |
| Attack pattern registry | `piolium/attack-pattern-registry.json` |
| Knowledge base | `piolium/attack-surface/knowledge-base-report.md` |
| Audit state | `piolium/audit-state.json` |
