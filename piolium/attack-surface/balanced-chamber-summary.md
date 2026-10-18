# Balanced Chamber Summary — SMS Relay

**Generated**: 2026-10-18T16:00:00Z
**Scope**: 22 drafts (12 p4-* + 10 l4-*)
**Phase**: L5 Balanced Review Chamber

## Chamber Summary Table

| ID | Slug | Severity | Verdict | P8 Draft |
|---|---|---|---|---|
| p4-001 / l4-001 | rate-limit-bypass-header-spoofing | MEDIUM | VALID | p8-001 |
| p4-002 / l4-004 | ssrf-webhook-channel-url | HIGH | VALID | p8-002 |
| p4-003 / l4-006 | dns-rebinding-lan-host-bypass | MEDIUM | VALID | p8-003 |
| p4-004 | ssrf-ntfy-server-url | MEDIUM | VALID | p8-004 |
| p4-005 / l4-010 | pyjwt-ssrf-jwks | MEDIUM | VALID | p8-005 |
| p4-006 | channel-test-immediate-ssrf | HIGH | VALID | p8-006 |
| p4-007 / l4-002 | service-token-dashboard-check | LOW | VALID | p8-007 |
| p4-008 | settings-reinit-data-loss | MEDIUM | REJECTED-FP | — |
| p4-009 / l4-005 | unencrypted-settings-file | LOW | REJECTED-FP | — |
| p4-010 / l4-003 | regex-redos-routing | LOW | VALID | p8-008 |
| p4-011 | email-header-injection-mitigated | LOW | REJECTED-FP | — |
| p4-012 | device-count-limit | LOW | REJECTED-FP | — |
| l4-007 | sms-body-exfiltration | MEDIUM | VALID | p8-009 |
| l4-008 | session-no-ip-binding | LOW | VALID | p8-010 |
| l4-009 | bulk-delete-sender | MEDIUM | VALID | p8-011 |

## Findings by Severity

### HIGH (2 findings)
- **p8-002**: SSRF via admin-supplied webhook URL — internal network access
- **p8-006**: Immediate SSRF via channel test endpoint — no persistence required

### MEDIUM (6 findings)
- **p8-001**: Rate limit bypass via header spoofing — accelerated brute-force
- **p8-003**: DNS rebinding bypasses LAN host validation
- **p8-004**: SSRF via ntfy server URL — constrained URL construction
- **p8-005**: PyJWT SSRF via admin-supplied JWKS domain
- **p8-009**: SMS body exfiltration via plaintext webhook URLs
- **p8-011**: Bulk delete with no row limit

### LOW (1 finding)
- **p8-007**: Service token dashboard check — depends on PyJWT dependency CVE
- **p8-010**: Session cookie not bound to IP (LAN-only)

### REJECTED-FP (4 drafts)
- **p4-008**: Settings reinit data loss — single-process asyncio makes race impossible
- **p4-009**: Plaintext secrets — architectural decision, documented accepted risk
- **p4-011**: Email header injection — effectively mitigated by _header_safe()
- **p4-012**: Device count limit race — negligible race window in single process

## Summary Statistics

| Metric | Count |
|---|---|
| Total drafts reviewed | 22 |
| Valid findings (p8) | 11 |
| Rejected as false positive | 4 |
| Drafts from p4-* | 12 |
| Drafts from l4-* | 10 |
| Duplicates merged | 8 pairs resolved to 4 unique findings |
| HIGH severity | 2 |
| MEDIUM severity | 6 |
| LOW severity | 2 |

## Duplicate Resolution

| Primary Finding | Duplicates | Resolution |
|---|---|---|
| p8-001 (rate limit) | l4-001 | Used p4-001 as primary (more complete) |
| p8-002 (webhook SSRF) | l4-004 | Used p4-002 as primary (more complete) |
| p8-003 (DNS rebinding) | l4-006 | Used p4-003 as primary (more detailed attack scenario) |
| p8-004 (ntfy SSRF) | (subset of p8-002) | Kept as separate finding — constrained URL structure |
| p8-005 (PyJWT SSRF) | l4-010 | Used p4-005 as primary (better evidence table) |
| p8-007 (service token) | l4-002 | Used p4-007 as primary (better severity analysis) |
| p4-009 (plaintext secrets) | l4-005 | Both rejected as FP (architectural decision) |
| p8-008 (ReDoS) | l4-003 | Used p4-010 as primary (more detailed) |

## Key Observations

1. **SSRF is the dominant vulnerability class** — 4 of 11 findings (p8-002, p8-004, p8-005, p8-006) are all SSRF variants stemming from the same root cause: `_http()` passes URLs to `urllib.request.urlopen()` with no IP filtering. Fixing `_http()` would resolve all 4.

2. **Dependency risk is present but low** — p8-007 (service token) and p8-005 (PyJWT SSRF) both depend on PyJWT dependency vulnerabilities. The application code is correct; the risk is in the dependency layer.

3. **Admin-only findings are common** — 7 of 11 valid findings require admin dashboard access. This is typical for a self-hosted application where the admin is expected to be trusted.

4. **False positive rate** — 4 of 22 drafts (18%) were rejected as false positives, mostly race conditions (p4-008, p4-012) and mitigated issues (p4-011). One was a documented architectural decision (p4-009).

5. **Capacity** — All 11 valid findings promoted to p8-* series. No remaining p8 capacity used.

Chamber closed: 2026-10-18T16:00:00Z
