# Product

<!-- impeccable:product-schema 1 -->

## Platform

web (installable PWA)

## Users

- **Owner** — Pratik Gupta (the person who owns the phones). Reads the inbox (codes, bank
  updates, family messages), sets up phones and channels, and monitors phone health. Primary
  situation: a spare or secondary phone at home, read from a laptop or another phone.
- **Family members** — household members who use the dashboard with the **same full access**
  as the owner (confirmed in interview, not an inference). No separate roles or accounts.
- **Companion Android app** — a machine client (not a person) that POSTs SMS and heartbeats
  to `/api/sms`. Its protocol is fixed and must not break.

## Product Purpose

SMS arrives from a phone that sits where it sits; the owner needs the important part of it
away from the phone — verification codes to the device in use, bank balance/transaction
updates to the email channel, everything else archived and triaged, and a shout when a
phone stops checking in. The product exists so nothing from those phones is lost, and so
the owner learns about the message that matters before it expires.

**Success:** every SMS is archived even if forwarding fails; codes land in front of the
owner immediately; balance alerts reach email; an offline phone raises an alert once going
offline and once coming back; and the whole thing runs on a single Raspberry Pi with a
SQLite file and no third-party SaaS.

## Positioning

Private, self-hosted, no third-party SaaS. Every message stays on the owner's own
infrastructure (Cloudflare Tunnel in front, local dashboard behind); the dashboard is
SSO'd via Cloudflare Access so there is no second password. No message ever touches a
cloud inbox, and the owner is never the one to re-type a code from a phone to a browser.

## Operating Context

- Phone(s) → `https://<domain>/api/sms` via Cloudflare Tunnel → FastAPI + SQLite (WAL).
- Owner browser → HTTPS + SSE over Cloudflare Access (SSO) → dashboard; or LAN browser →
  plain HTTP with Host-header check, no login.
- Rules and channels decide where SMS goes; a separate phone-watch and sorting system
  flags balance/OTP messages and alerts on heartbeat problems. Every message carries a
  delivery outcome per channel.
- Companion app sends every 4 h, timestamps in ms, and uses the same URL for SMS and
  heartbeats — ingestion must never change shape.
- Real deployment: phone app → tunnel; LAN dashboard at `http://10.0.0.228:8000`. One
  process, one SQLite file, Raspberry Pi footprint, no JS build step, no CDN assets.
- Secrets (SMTP, channel tokens) are write-only and never sent to the browser.

## Capabilities and Constraints

- Archive every incoming SMS, even when forwarding fails. Never lose a message.
- Live inbox over SSE: conversations by sender, OTP detection + one-click copy, unread
  tracking, search, filter by phone, per-channel delivery badges.
- Forward rules (first match wins) route SMS to Email, Telegram, Discord, Slack, ntfy,
  Pushover or any webhook; the owner can hand-override a message's category.
- Message sorting (Important — OTP / Important — Bank update / Spam / Not important /
  Unsorted), with owner rules and hand-set overrides.
- Phone watch: alerts on battery, temperature, storage, latency, signal, failed forwards,
  uptime, charging state.
- Phone monitoring: persisted latest heartbeat, status (healthy / needs attention /
  offline), battery and latency charts, offline/back-online alerts (default 5 h no
  heartbeat; app sends every 4 h).
- Activity log with audit actor (including Cloudflare Access email) and retention.
- Security: per-IP rate limiting before auth, body-size limits, strict CSP, Host-header
  allowlist against DNS rebinding, CSRF header on dashboard writes, fail-closed ingestion
  auth when no credential is configured.
- **Frozen:** the ingestion contract (`docs/companion_app_protocol.md`) — same URL for SMS
  and heartbeats, same payload shape, never break it.
- **Frozen:** phone API tokens never grant dashboard access.
- **Frozen:** single-tenant household — no multi-tenant accounts or roles (audit-only
  "who", not permission). No sending SMS, no MMS/media, no E2E at rest.
- **Footprint frozen:** one Python process + SQLite (WAL), no build step, no CDN, runs
  on a Raspberry Pi.

## Brand Commitments

- Name: **SMS Relay** ("SMS Ingestion Gateway & Relay" in README/SPEC).
- Self-hosted PWA; light/dark themes, self-hosted fonts, icons; the owner's data, the
  owner's look.
- Durable privacy commitment: no telemetry, no third-party services beyond the channels the
  owner explicitly configures (SMTP, Telegram, etc.).
- No explicit logo/wordmark beyond the icon set in `static/icons/`; do not invent one.

## Evidence on Hand

- `SPEC.md` — requirements and non-goals (authoritative product doc).
- `README.md` — features, security architecture, deployment.
- `HANDOVER.md` — current state and open items, including the no-test-suite gap.
- `docs/` — architecture, api_endpoints, database_schema, security, companion_app_protocol,
  code_conventions.
- `MEMORY.md` — lessons learned.
- `sms_archive.db` (real data, gitignored) — do not run tests against it.
- `.sms-relay-settings.json` (real Gmail SMTP credentials, gitignored) — never commit.
- No screenshots, demo videos, testimonials or benchmark numbers are checked in; do not
  fabricate any.

## Product Principles

1. Never lose a message — archive first, forward second; a channel failure never blocks
   ingestion or other channels.
2. The right message reaches the right place fast — codes to the current device, bank
   updates to email, noise archived silently.
3. Private by default — self-hosted, no third-party SaaS, secrets never leave the server.
4. Low maintenance — one process, one SQLite file, no build step, Pi-friendly.
5. Known when the pipeline is broken — an offline phone raises an alert, once going offline
   and once coming back.

## Accessibility & Inclusion

- Responsive: sidebar on desktop, bottom tab bar on mobile (≤ 760 px).
- Light/dark (system default + manual toggle), prefers-reduced-motion honored.
- Charts are single-series thin marks with hover tooltips and a "View data" table (R32).
- Live updates via SSE with a polling fallback; a missed or replaying stream is not a
  silent failure — consumers refetch state on connect.
- Installable PWA; mobile layout tested on 390×844.
