# Architecture

## Components

```
                   ┌──────────────────────────── main.py (FastAPI) ─────────────────────────────┐
 Phone ──POST────▶ │ BodySizeLimitMiddleware → rate limit → verify_ingestion_auth → receive_sms │
                   │        │ insert_message / upsert_device (app/database.py → SQLite WAL)     │
                   │        │ broker.publish("message"/"device")  (app/events.py)               │
                   │        ├─ categorize (app/routing.py → app/categorize.py) → stored category│
                   │        └─ BackgroundTasks: dispatch_message (app/routing.py)               │
                   │                 └─ resolve_destinations → channels.send (app/channels.py)  │
                   │                       └─ record_delivery + publish("delivery")             │
                   │     heartbeat ─▶ BackgroundTasks: check_watch_rules (app/watch.py)        │
                   │                 └─ tripped rule → fire_watch_alert → channels.send        │
 Browser ◀─SSE──── │ /dashboard/api/events  ◀── broker queues                                   │
 Browser ─fetch──▶ │ require_dashboard (LAN Host check | Access JWT | admin token/session)      │
                   │ monitor_loop (asyncio task): check_offline_devices, purge_old_data         │
                   └────────────────────────────────────────────────────────────────────────────┘
```

## Request flow: incoming SMS

1. `BodySizeLimitMiddleware` rejects >64 KB (Content-Length or streamed/chunked) with 413.
2. `enforce_ingestion_rate_limit` (per client IP), then `verify_ingestion_auth`.
3. `IngestPayload` is a discriminated union on `type`: `"heartbeat"` → `HeartbeatPayload`,
   anything else → `SmsPayload`.
4. SMS: insert row → log → publish `message` → schedule `dispatch_message` → respond 201.
5. After the response: `resolve_destinations` walks enabled rules by position; first match
   wins (`forward` → its channels, `drop` → nothing). No match → built-in email (if configured)
   plus channels with `is_default`. Each send records a delivery and publishes `delivery`.

## Heartbeats & offline detection

- `process_heartbeat` upserts `devices` (latest payload) and appends to `heartbeats`.
  `upsert_device` returns whether the device had been flagged offline → "back online" alert.
- `monitor_loop` runs every 60 s: `check_offline_devices` flags devices where
  `now - max(last_seen, SERVER_STARTED_AT) > offline_after_minutes`, alerts once
  (`offline_alerted=1`), and publishes `device`. Hourly it runs `purge_old_data`.
- Alerts go through `send_alert`: built-in email (if `notify_device_offline`) plus every
  enabled channel with `alerts=1`.

## Message sorting (`app/categorize.py`, `app/routing.py:categorize`)

Every message gets a category (`important`, `bank`, `spam`, `low`, `other`) when it arrives, and
routing rules can match on it. Precedence, highest first:

1. a category set by hand in the dashboard (`category_source = 'manual'`),
2. the first enabled `category_rules` row whose sender/body pattern matches,
3. the built-in patterns in `app/categorize.py`, checked spam → bank → important → low.

The built-in list is deliberately conservative (a false "spam" is worse than "Unsorted"), and
the keys are stable: they are stored in SQLite and referenced by routing rules, so never rename
one — add to it instead.

## Phone watch (`app/watch.py`)

A watch rule is a condition on one heartbeat metric, evaluated in a background task after the
phone has its response (so a slow channel can never make the app retry and duplicate a
heartbeat). `check_watch_rules` loads all rules and their `watch_state` rows in one query,
resolves each rule's channels once, and writes the new tripped states in a single transaction.

An alert fires on the transition into the tripped state, repeats every `repeat_minutes` while
it stays tripped (0 = once), and reports recovery when it clears if `notify_recovery` is set.
Flag metrics (signal, forwarding, charging) have no threshold. Rule count is capped
(`MAX_WATCH_RULES` in `main.py`) because every rule is checked on every heartbeat.

## Live updates (SSE)

- `EventBroker` keeps one `asyncio.Queue` (max 200) per connected dashboard. `publish()` is
  called from threadpool code and hops onto the loop via `call_soon_threadsafe`.
- Slow consumers are dropped (the stream ends; `EventSource` reconnects after `retry: 5000`).
- Keepalive comment every 20 s (Cloudflare drops idle connections at ~100 s).
- Single-process only: multiple workers would each have their own broker and rate limiter.
- Uvicorn runs with `--timeout-graceful-shutdown 5` so open SSE streams don't block restarts.

## Dashboard auth

`authenticate_dashboard()` in `main.py`:
1. Not a tunnel request → allow if Host is trusted (`is_trusted_lan_host`).
2. Tunnel and `allow_tunnel_dashboard` off → 403.
3. Valid Cloudflare Access JWT → identity = email (or service-token common name).
4. Admin token header, or valid `sms_relay_session` cookie → identity = admin.
5. Otherwise 401 with hints, or 403 if no sign-in method is configured.
`require_dashboard` adds the CSRF header check for non-GET methods.

JWT verification (`app/access.py`): `PyJWKClient` fetches
`https://<team>/cdn-cgi/access/certs` (cached 1 h; 60 s backoff after a fetch failure),
then `jwt.decode` with RS256, `aud` ∈ configured AUDs, `iss` = team URL, `exp` required.

## Settings lifecycle

`Settings()` reads env/`.env` at import. At startup, `load_persisted_settings` overlays
`.sms-relay-settings.json` (UI-saved values win over env for editable fields).
`PUT /settings` validates `SettingsUpdate`, keeps blank secrets, writes the JSON file,
mutates the live `settings` object, and re-runs `init_db` (in case `db_path` changed; the
running process keeps using the new path for new connections).

## Frontend

- `index.html`: top bar, SVG icon sprite, five views (`#inbox`, `#phone`, `#rules`,
  `#activity`, `#settings`; old `#phones`/`#forwarding`/`#routing`/`#alerts`/`#watch` hashes
  still resolve), `<dialog>` for modals, sign-in overlay.
- `app.js` is the entry point only: boot, hash routing, theme, global listeners, service
  worker registration. Everything else is split by data domain:
  - `static/lib/` — shared domains: `state`, `dom`, `format`, `util`, `http` (`api`, `toast`),
    `modal`, `auth`, `stats`, `devices` (incl. `renderPhoneStrip`), `channels`, `categories`,
    `alerts` (watch + sorting rules, incl. `renderWatch`/`renderSortRules`), `events` (SSE).
  - `static/views/` — screen markup and its interaction handlers: `inbox`, `code-hero`,
    `phone`, `routing` (`renderRoutingFlow`, `drawWires`, `highlightRoute`), `watch`,
    `activity`, `settings`.
  - A module owns its domain's `loadX()`/`renderX()` even when the painted node sits in
    another view. Only `app.js` and `lib/events.js` may import view modules; views never
    import each other except `views/settings.js → views/routing.js` (re-load forwarding after
    a settings save) and `views/code-hero.js → views/inbox.js` (`refreshCounts`, `renderThread`).
    The graph is acyclic.
- `charts.js`: `barChart`, `lineChart`, `sparkline` (SVG, ResizeObserver, tooltip, "View data" table).
- `sw.js`: network-first cache for the shell; never caches `/api/` or `/dashboard/api/`.
