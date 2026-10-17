# HANDOVER

Session baton: where things stand and what to do next. Update this at the end of every session.

**Last session:** 2026-10-16. **Branch:** `main`.

## Where we left off

The v2 dashboard rework is complete and committed (see SPEC.md §7):

- Cloudflare Access SSO for the remote dashboard (JWT verified against team JWKS + AUD),
  admin-token sign-in as fallback (HttpOnly session cookie).
- Live inbox over SSE: conversations, OTP detection/copy, unread, search, filters, CSV export,
  resend/delete, per-channel delivery badges.
- Phone monitoring persisted in SQLite, offline/back-online alerts, battery/latency charts.
- Forwarding channels (Email, Telegram, Discord, Slack, ntfy, Pushover, webhook) and
  first-match-wins rules with a routing preview.
- New UI: sidebar/bottom tabs, dark mode, PWA, activity log with audit actor.
- Security hardening from the earlier session (body limits incl. chunked, NaN-safe 422s, rate
  limit before auth, header-injection-safe email, CSRF header, DNS-rebinding Host check).

Everything was verified manually (curl, unit-level Python calls, headless-Chrome screenshots on
desktop/mobile in light/dark). See `docs/security.md` for the regression checklist used.

### Dashboard redesign ("Airmail", 2026-10-16, same session)

Full frontend redesign built around a single phone: top bar instead of sidebar, phone strip +
"Latest code" airmail card on the inbox, postmarked letters, Phone page (big status + charts),
Routing as a phones → rules → channels flow diagram with path highlighting, Activity timeline
grouped by day, Settings as one column with a section index. Self-hosted fonts in
`static/fonts/`. Backend change: `app/otp.py` now also joins 4+4 split codes ("7316 0528").
Verified with headless Chrome on desktop/mobile, light/dark, reduced motion, keyboard focus,
live SMS arrival, two-phone switcher, tunnel sign-in, rule/channel/settings edits.

## Not verified / possibly broken

| Item | Why it's unverified | How to verify |
|---|---|---|
| Real Cloudflare Access sign-in | Only tested with self-signed JWTs and a stubbed JWKS client | Configure team domain + AUD, open the dashboard via the tunnel; sidebar should show your email |
| Telegram / Discord / Slack / Pushover senders | Never hit the real APIs (deliberately) | Add each channel → **Send test** |
| ntfy against a real server | Only the failure path was exercised (closed local port) | Add an ntfy channel with your topic → Send test |
| Desktop notifications | Headless browser can't grant permission | Settings → This browser → Enable, background the tab, ingest an SMS |
| SSE through Cloudflare | Tested locally only; Cloudflare may buffer | Watch the "Live" dot over the tunnel; UI falls back to 15 s polling if SSE fails |
| PWA install | Manifest/SW served, install not exercised | Chrome → Install app; behind Access the manifest needs `crossorigin="use-credentials"` (already set) |

## Known issues / limitations

- **No automated tests.** Highest-priority gap.
- `X-Forwarded-For` / `CF-Connecting-IP` are trusted from any client, so a LAN device can spoof
  them to dodge the per-IP rate limit (it still needs a valid token to do anything).
- Rate limiter and SSE broker are in-memory: single process only (don't run multiple workers).
- Admin sessions are signed with the admin token; there is no server-side revocation other
  than rotating the token.
- Old deliveries keep the channel *name* at send time; renamed/deleted channels show old names.
- Routing diagram with **several phones**: all wires start at the first phone node (rules
  don't distinguish phones visually unless they match on phone). Fine for the 1-phone case.
- The 10-minute countdown on the code card is a heuristic (most codes expire within 10 min).
- `.txt` in the repo root (untracked, now gitignored) contains real API/CF tokens: delete it
  and consider rotating those tokens since they were in a plain file.

## Next steps (in order)

1. **Add a pytest suite** (`tests/`), using FastAPI `TestClient` (needs `httpx`) with a temp DB:
   ingestion contract (from `docs/companion_app_protocol.md`), auth matrix (`docs/security.md`),
   routing (`app/routing.py`), OTP extraction cases, migrations from a v1 DB, retention.
2. Verify the "Not verified" table above on the real deployment.
3. Optional trusted-proxy setting: only honor forwarding headers from loopback / configured IPs.
4. Consider: per-rule quiet hours, digest emails, message pinning, multi-select bulk actions.

## Useful context

- Real deployment: phone app → `https://<domain>/api/sms` via Cloudflare Tunnel; LAN dashboard at
  `http://10.0.0.228:8000`. Owner plans to put the dashboard behind Cloudflare Access.
- Companion app sends heartbeats to the **same** URL as SMS, every 4 hours, timestamps in **ms**.
- The local `.sms-relay-settings.json` has real Gmail SMTP credentials: never run tests in place.
