# HANDOVER

Session baton: where things stand and what to do next. Update this at the end of every session.

**Last session:** 2026-12-14. **Branch:** `main` (the email-groups work landed on `main`; the
`feat/email-groups-multi-role` merge question below is resolved).

## Where we left off

**2026-12-14 — email groups: destination cards in the rules flow (`main`, committed)**

- A rule that puts a contact group on **To** (with an enabled email channel) now gets its own
  destination card in the Channels column — channel name, group name, and the members' addresses —
  and that rule's wire runs to the card instead of the generic Email channel. Cc/Bcc stay as the
  rule card's note (they add recipients on top of the defaults instead of replacing them). Cards
  are deduped across rules and only drawn when the group resolves to at least one address, mirroring
  `email_channel_with_groups`. Preview highlight lights the group cards a firing rule really
  delivers to (`static/views/routing.js`: `ruleEmailGroups` / `emailGroupDestinations`, `drawWires`,
  `highlightRoute`); `.channel-members` CSS wraps instead of eliding, mobile included. Assets bumped
  to `?v=16` / `sms-relay-v16`.
- Harness: new case `rule-email-group-gets-a-channel-card` (card present, wire runs to it, no wire
  to the generic email channel); `tools/seed.sh` gains a 4th rule ("Paytm alerts") pinned to the
  Family group on To.
- **Verification**: 149 pytest passing; `node --check` clean on every JS file; full UI harness
  **68/68 passed** (4 skipped by the device-count fixture). Two caveats from this session: (1) the
  first full-suite run failed ~12 cases with *no console errors*, then Chrome stopped answering CDP
  mid-run — an isolated re-run of the same cases and a fresh full run were fully green, so it reads
  as transient-load flakiness (every case is a fresh document load with a fixed 2.5 s window), not a
  code regression; re-run before bisecting. (2) a relay left behind by a crashed run was holding
  port 8765, which makes `ui-check.sh` refuse to start — check `lsof -nP -iTCP:8765 -sTCP:LISTEN`
  and kill stray `main.py` processes first.

**2026-12-12 — email groups: multiple groups per To/Cc/Bcc role, Contacts screen, rule-editor pickers (on `feat/email-groups-multi-role`)**

- **Rules can now send to several contact groups per email role.** `rules` gained
  `email_to_group_ids` / `email_cc_group_ids` / `email_bcc_group_ids` (JSON lists, same shape as
  `channel_ids`); a startup migration backfilled the old single-group `email_*_group_id` INTEGER
  columns into one-element lists and dropped them (`app/database.py:init_db`). Dispatch
  (`app/routing.py:email_channel_with_groups`) unions each role's groups' members into the email's
  To/Cc/Bcc, deduping addresses; a group deleted under a rule is cleared from it (falls back to the
  channel's own recipients), and a stale hand-crafted group id 422s on save but is skipped at dispatch.
- **New Contacts screen** (`#contacts`, `static/views/contacts.js`): CRUD for contacts and groups,
  reached from the nav (now 6 tabs). The rule editor (`static/views/routing.js:ruleModal`) gained
  To/Cc/Bcc group checklists (hidden for `drop` rules, collected on save) and rule cards show a faint
  "· Cc: Family" tag. Mobile bottom nav widened to 6 columns to fit the new tab.
- **Docs updated**: `docs/api_endpoints.md` (rules payload + a new contacts & groups section),
  `docs/database_schema.md` (rules group columns + contacts / contact_groups / contact_group_members).
- **Verification**: 146 pytest passing; full UI harness green (one pre-existing flake,
  `attempt-history-opens`, passes in isolation); headless-Chrome screenshots desktop 1440×1000 +
  mobile 390×844, light + dark, console clean.
- **Known issues (report-only, not fixed here)**: (1) a brand-new DB keeps three inert single-group
  INTEGER columns — the migration's `rule_columns` snapshot is stale by the time the list-block guard
  runs, so the drop is skipped on fresh installs; purely cosmetic (`_rule_row` pops them), fixable by
  re-snapshotting after the legacy add if it's ever worth a migration change. (2) Address dedup is
  case-sensitive (`app/routing.py`, `app/channels.py:send_email`) — "Ada@X.com" and "ada@x.com" in two
  groups would get two copies; pre-existing, not a regression.
- **Next step**: integration decision — merge `feat/email-groups-multi-role` into `main` or `dev`
  (both currently at `b9a4840`), or push + PR. Not merged yet.

**2026-10-24 — security scan fixes, modal close fix, Alerts + Routing merged into "Rules" (uncommitted, on `dev`)**

- **Claude Security scan → fixes applied directly in the working tree** (not as patch files):
  ingestion is now fail-closed when no credential is configured (`main.py:verify_ingestion_auth`);
  the regex ReDoS guard uses a bounded subprocess probe anchored with a non-matching input
  (`app/routing.py:pattern_is_too_slow`) instead of a heuristic that accepted `(a|a{2})+`;
  CSV export streams rows from a generator (`app/database.py:iter_messages_for_export`) rather than
  loading the whole archive into memory; `db_path` set from the dashboard is confined to the
  directory the relay runs from (`app/config.py:validate_db_path`); an SMTP test against a
  different host is refused unless it brings its own password, and plaintext SMTP login with a
  stored password is refused (`app/email_forwarder.py`).
  Behaviour changes to be aware of: a phone with no token now gets 401 instead of being accepted;
  rules saved before this change are not retro-probed, only new/edited ones.
- **Modal close bug fixed**: every modal's submit handler called `preventDefault()` unconditionally,
  which swallowed the `<dialog>`'s built-in dismissal, so X, Cancel and Escape did nothing. Handlers
  now return early when the submitter is a `formmethod="dialog"` button, and `#modal` closes itself
  on Escape. Verified in headless Chrome (X click, Cancel click, Escape, confirm-dialog cancel).
- **Alerts and Routing are now one tab, "Rules"**: the wire diagram is the hero, one "Try a message"
  tester reports both the route and the sorting decision (the separate sort tester is gone), and
  phone watch + message sorting sit below as sibling blocks. `.alert-block` → `.rule-block`, mobile
  bottom nav is 5 columns, asset versions bumped to `?v=10` / `sms-relay-v10`.
  Verified with headless Chrome at 1440×1000 and 390×844, light and dark, console clean.

## Where we left off (older)

**2026-10-24 — phone watch + message sorting (uncommitted, on `dev`)**

Two new features, both additive: the ingestion contract, existing endpoints and the auth model
are unchanged.

- **Phone watch** (`app/watch.py`): rules on heartbeat metrics (battery, battery temp, free
  storage, latency, failed forwards, uptime, signal, forwarding, charging), one per phone or for
  all phones, sent to the channels you pick. Fires on the transition into the tripped state,
  repeats every `repeat_minutes` while tripped, and reports recovery. Six presets in the UI.
  New endpoints `/dashboard/api/watch-metrics`, `/dashboard/api/watch-rules[/{id}]`,
  `/dashboard/api/watch-rules/preview`; new tables `watch_rules` / `watch_state`.
- **Message sorting** (`app/categorize.py`): every SMS is classified as Important / Bank / Spam /
  Not important / Unsorted as it arrives, with owner rules (`/dashboard/api/category-rules`)
  overriding the built-in patterns and a hand-set category overriding everything. Inbox has
  category chips, each letter carries a stamp, routing rules can match on category
  (`match_category`), and CSV export/filtering accept `?category=`.
- **Security pass**: heartbeat/SMS text fields collapse newlines (`_one_line`) so a phone can't
  forge lines in logs, email headers or alert bodies; rule regexes are compiled and length-capped
  at save time (previously they were silently truncated at match time); watch rules and sorting
  rules are capped at 40 each; `check_watch_rules` now resolves channels once and writes all
  tripped states in one transaction instead of opening a connection per rule; the built-in
  category backfill uses `executemany`; `insert_message` records the real `category_source`
  (`rule`, not just `auto`); `channel_by_id` was replaced by `resolve_channels`.

Verified with curl against a temp copy (ingestion contract, auth matrix, 422/403/409/413 paths,
ReDoS refusal, watch transition/clear/repeat, flag metrics, SSRF-blocked watch alert to
`https://127.0.0.1:9`, backfill on a DB with no `category` column) and headless Chrome on
desktop/mobile, light/dark — console clean, preset buttons add rules, chips/stamps render.

## Where we left off (older)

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

- Watch alerts were only exercised against the failure path (a webhook pointed at a closed local
  port) — real Telegram/ntfy/email delivery of a watch alert is unverified, same as the other
  channels.
- A watch rule can only name a phone that is already registered; you can't pre-author a phone
  that hasn't checked in yet (use "Any phone" instead).
- Watch alerts have no quiet hours: with 40 rules × up to 20 channels a heartbeat can produce a
  lot of outbound sends. The caps bound it, but per-rule quiet hours are still a good idea.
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

1. Verify the "Not verified" table above on the real deployment.
2. Optional trusted-proxy setting: only honor forwarding headers from loopback / configured IPs.
3. Consider: per-rule quiet hours, digest emails, message pinning, multi-select bulk actions.

## Useful context

- Real deployment: phone app → `https://<domain>/api/sms` via Cloudflare Tunnel; LAN dashboard at
  `http://10.0.0.228:8000`. Owner plans to put the dashboard behind Cloudflare Access.
- Companion app sends heartbeats to the **same** URL as SMS, every 4 hours, timestamps in **ms**.
- The local `.sms-relay-settings.json` has real Gmail SMTP credentials: never run tests in place.
- **Automated tests exist:** `tests/` (pytest, deps in `requirements-dev.txt`) — run
  `.venv/bin/python -m pytest tests/ -q`. `tests/conftest.py` enforces the temp-workspace
  isolation and network blocking above automatically, so the suite can't touch real data.
