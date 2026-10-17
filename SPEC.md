# SMS Relay: Product Requirements

Status: v2 (dashboard rework). Owner: Pratik Gupta. Last updated: 2026-10-16.

## 1. Problem

SMS still carries things people need away from the phone that receives them: verification
codes, bank alerts, deliveries, family messages. Some numbers live on a spare or second phone
that stays at home. The owner wants every SMS from those phones available from anywhere
(laptop, another phone, chat apps) without exposing their messages to a third-party SaaS.

## 2. Goals

1. **Never lose an SMS.** Every message a phone forwards is archived, even if forwarding fails.
2. **Get the right SMS to the right place quickly.** Codes to the device I'm using now; bank
   alerts to email; noise archived silently.
3. **Know when the pipeline is broken.** A phone that stops checking in must raise an alert.
4. **Private by default.** Self-hosted, secure over the public internet, no second password
   when already behind Cloudflare Access.
5. **Low maintenance.** One process, one SQLite file, no build step, runs on a Raspberry Pi.

### Non-goals

- Sending SMS (two-way messaging).
- Multi-tenant / multi-user accounts with roles. One owner; "who" is only for the audit trail.
- MMS/media, end-to-end encryption at rest, native mobile apps (the PWA covers mobile).

## 3. Users

- **Owner/admin** (primary): sets up phones and channels, reads the inbox, copies codes.
- **Companion Android app**: a machine client that POSTs SMS and heartbeats.
  Its protocol is fixed (see `docs/companion_app_protocol.md`).

## 4. System context

```
Android phone(s) ──HTTPS──▶ Cloudflare edge (Access) ──Tunnel──▶ SMS Relay (FastAPI + SQLite)
                                                                    │
Owner browser ◀──HTTPS + SSE── Cloudflare Access SSO ◀──────────────┤
                                                                    ├──▶ SMTP / Telegram / Discord
LAN browser ◀──HTTP (trusted, Host-checked)─────────────────────────┘     Slack / ntfy / Pushover / webhook
```

## 5. Functional requirements

### 5.1 Ingestion (must not change shape)
- R1 `POST /api/sms` accepts an SMS `{sender, message, timestamp(ms)}` → `201 {"status":"success","id"}`.
- R2 The same URL accepts heartbeats (`"type":"heartbeat"`) → `201 {"status":"success"}`;
  `POST /api/heartbeat` also accepts them → `200`.
- R3 Auth: `Authorization: Bearer <token>` (or raw token, or `X-API-Token`), multiple tokens for
  multiple phones; Cloudflare Access service-token headers; or a Cloudflare Access JWT.
- R4 Respond before slow work: forwarding happens after the response so the app never times out
  and retries (which would duplicate SMS).
- R5 Reject oversized (>64 KB, including chunked) and malformed payloads with 413/422, never 500.

### 5.2 Inbox
- R6 Conversations grouped by sender with unread counts and last-message preview.
- R7 Live updates without polling (Server-Sent Events); toast + optional desktop notification.
- R8 Detect one-time codes; show a large one-click copy button; "Copy code" action in the toast.
- R9 Search, filter by phone, unread-only; pagination ("Load older").
- R10 Mark read/unread, delete message/conversation, resend, CSV export (formula-injection safe).
- R11 Opening a conversation marks it read; the "All messages" view does not.
- R12 Each message shows delivery outcome per channel (sent / failed + error).

### 5.3 Phones
- R13 Persist latest heartbeat per phone (survives restarts) and 30 days of heartbeat history.
- R14 Status: healthy / needs attention (no signal or forwarding paused) / offline.
- R15 Offline = no heartbeat for `offline_after_minutes` (default 300; app sends every 4 h),
  counting from server start too (no false alarms after downtime). Alert once on going offline,
  once on coming back.
- R16 Battery % and latency history charts (24 h / 3 d / 7 d / 30 d). Remove phone.

### 5.4 Forwarding
- R17 Channels: built-in Email (SMTP from Settings) plus user-added Email, Telegram, Discord,
  Slack, ntfy, Pushover, generic webhook (optional HMAC-SHA256 signature).
- R18 Each channel: enabled, default (gets unmatched SMS), alerts (gets offline/online alerts).
- R19 Rules evaluated top-down, **first match wins**. Conditions (AND): sender contains, message
  contains (comma alternatives, `/regex/`), phone, contains-a-code. Action: forward to channels
  or archive only. No match → default channels.
- R20 Rule reorder, enable/disable; "Test routing" preview without sending; per-channel test send.
- R21 A failing channel never blocks other channels or ingestion; failures are logged and shown.

### 5.5 Activity & settings
- R22 Activity log with level filter, search, live updates, retention (default 30 days).
- R23 Message retention (default keep forever).
- R24 Settings editable in the UI; secrets write-only (blank = keep). Audit who changed what.

### 5.6 Access & security
- R25 LAN: no login, but Host-header allowlist against DNS rebinding.
- R26 Tunnel: dashboard blocked unless enabled; then Cloudflare Access JWT (SSO, no second
  password) or admin token → HttpOnly session cookie. Phone tokens never grant dashboard access.
- R27 Public `/api/health` reveals only `{"status"}` via the tunnel.
- R28 CSRF: non-GET dashboard requests require `X-SMS-Relay: 1`. Strict CSP on the dashboard.
- R29 Per-IP rate limit applied **before** auth (throttles token guessing).

### 5.7 UI
- R30 Responsive: sidebar on desktop, bottom tab bar on mobile (≤760 px).
- R31 Light/dark (system default + manual toggle). Installable PWA.
- R32 Charts: single series, thin marks, hover tooltips, "View data" table for accessibility.

## 6. Non-functional requirements

| Area | Requirement |
|---|---|
| Footprint | One Python process, SQLite (WAL). No JS build step, no CDN assets. |
| Performance | Ingestion response < 50 ms locally regardless of channel latency. |
| Reliability | Background monitor survives exceptions; SSE reconnects; UI falls back to polling. |
| Compatibility | Python 3.12+ (Docker), modern evergreen browsers. |
| Privacy | No telemetry; secrets never sent to the browser or written to logs. |

## 7. Milestones

| Version | Scope | State |
|---|---|---|
| v1 | Ingestion, SQLite archive, email forwarding, basic dashboard | Done |
| v1.1 | Security hardening (auth, limits, CSRF, health redaction) | Done |
| v2 | SSO, live inbox, phone monitoring, channels & rules, new UI, PWA | Done (uncommitted → committed 2026-10-16) |
| v2.1 | Automated test suite, real-service channel verification | Next (see HANDOVER.md) |

## 8. Open questions

- Should `/api/health` over the tunnel be removable entirely (Access Bypass vs. 404)?
- Trusted-proxy config so `X-Forwarded-For` isn't spoofable on the LAN?
- Per-rule quiet hours / rate limits for noisy senders?
