# CLAUDE.md

SMS Relay: a FastAPI + SQLite gateway that receives SMS and heartbeats from an Android
companion app, archives them, forwards them to channels by rule, and serves a live dashboard.

Read on demand:
- `SPEC.md`: product requirements (what the app must do and why)
- `HANDOVER.md`: current state, known issues, next steps; **read this first in a new session**
- `docs/architecture.md`: modules, request flow, live updates, background jobs
- `docs/api_endpoints.md`: every HTTP endpoint, auth rules, payloads
- `docs/database_schema.md`: tables, columns, migrations
- `docs/security.md`: auth model, threat model, invariants that must not regress
- `docs/companion_app_protocol.md`: exact requests the Android app sends (do not break)
- `docs/code_conventions.md`: style and patterns in detail
- `MEMORY.md`: lessons learned across sessions

## Commands

```bash
# Setup
python3 -m venv .venv && .venv/bin/pip install -r requirements.txt

# Run locally (reads .env and .sms-relay-settings.json from the CWD)
.venv/bin/python main.py                       # binds SMS_HOST:SMS_PORT (code default 8001; .env.example and Docker set 8000)
.venv/bin/uvicorn main:app --port 8000 --timeout-graceful-shutdown 5

# Docker
docker compose up -d --build                   # healthcheck hits /api/health on localhost

# Quick sanity checks
.venv/bin/python -c "import main"              # import/route registration
node --check static/app.js static/charts.js static/lib/*.js static/views/*.js   # JS syntax
```

Dependencies are pinned in `requirements.txt` (`pip freeze` style). After adding a package,
pin it there too. The Dockerfile uses Python 3.12; the local venv is 3.14, so avoid
syntax newer than 3.12.

## Testing

The backend has a pytest suite in `tests/`; install its deps once with
`pip install -r requirements-dev.txt`, then run `.venv/bin/python -m pytest tests/ -q`.
`tests/conftest.py` copies the code into a throwaway workspace and blocks outbound sockets, so
the suite never touches the real directory or live services — it pins the ingestion contract,
auth matrix, routing, OTP/categorization, watch rules, migrations, retention, JWT verification,
and CSV export/masking + the settings-PUT regression. The UI harness below remains the **only**
frontend verification. Verify changes like this:

1. **Never test against the real working directory.** `.sms-relay-settings.json` there holds
   real SMTP credentials and `sms_archive.db` is real data; ingesting a test SMS would send a
   real email. Copy the code to a temp dir and run there:
   ```bash
   T=$(mktemp -d); cp -R main.py app static "$T"/; cd "$T"
   SMS_API_TOKEN=tokA SMS_ADMIN_TOKEN=adm SMS_PORT=8765 ../path/.venv/bin/python main.py
   ```
   To test migrations on real data, copy the DB with `sqlite3`'s backup API (read-only source).
2. **Never point test channels at real services** (ntfy.sh, api.telegram.org, …). Use a local
   HTTP receiver for webhook tests, or a closed local port (`https://127.0.0.1:9`) to test
   failures — `app/channels.py:114` rejects non-https webhook URLs, so `http://` 422s.
3. Exercise the companion app's exact payloads from `docs/companion_app_protocol.md` with curl
   (SMS → 201, heartbeat to `/api/sms` → 201, `/api/heartbeat` → 200).
4. Re-run the security regression list in `docs/security.md` after touching auth, middleware,
   or ingestion.
5. **UI changes: run the harness.** `tools/ui-check.sh` copies `main.py app static` into a temp
   dir, seeds a known archive with `tools/seed.sh`, drives headless Chrome over the DevTools
   protocol and asserts on the DOM. Cases live in `tests/ui/cases.mjs`; a case passes only if
   its `check` expression is `true` **and** the page logged no console errors. Narrow the run
   with `ONLY=inbox-loads,rules-loads`; `DEVICES` (0/1/2) sets how many phones the seed
   registers — a case that needs a specific count declares `devices: N` and is skipped
   otherwise — and `PORT`/`CDP_PORT`/`CHROME`/`PYTHON` override 8765/9223, the Chrome binary
   and `.venv/bin/python`.
6. For UI changes, drive headless Chrome (`/Applications/Google Chrome.app/...` with
   `--headless=new`, DevTools protocol via Node's built-in `WebSocket`) to screenshot desktop
   (1440×1000) and mobile (390×844) in light and dark, and check the console for errors. Hash
   navigation (`#phones`) doesn't reload the page; navigate to a different path to force a reload.
   To compare two builds pixel-for-pixel, pin the clock with `Page.addScriptToEvaluateOnNewDocument`
   (`Date.now = () => CLOCK`) and `UPDATE` the seeded `heartbeats.ts` / `messages.received_ts` /
   `logs.created_ts` to the same value — sparklines, countdown rings and relative times otherwise
   drift. Use a fresh `--user-data-dir` per run, or the service worker serves stale assets.
7. Unit-level checks: import `main`, point `main.settings.db_path` at a temp file, call
   `db.init_db(settings)`, then call functions directly (e.g. `check_offline_devices`).

## Code style

- **Python**: type hints with `X | None`; `Annotated[..., Depends(...)]` for FastAPI deps;
  Pydantic models with `Field` limits on every user-supplied string/number. Sync `def`
  endpoints (they run in the threadpool) except streaming ones.
- **DB access** only through `app/database.py` helpers using `with connect(settings) as conn:`
  (commits and **closes**). Always parameterized SQL; never f-string user values into SQL.
- **Secrets** are never returned to the browser: blank secret fields mean "keep current".
  Settings secrets go through `public_settings()`; channel secrets through `masked_config()`.
- **Logging to the activity log**: `db.record_log(settings, LEVEL, "Short event", "details")`.
  It also pushes a live `log` event. Config changes include `by {actor(identity)}`.
- **Live updates**: `broker.publish("event", data)` (thread-safe). Add a matching
  `source.addEventListener` in `static/lib/events.js` (the SSE hub).
- **Slow I/O** (SMTP, webhooks, alerts) runs in `BackgroundTasks`, after the phone gets its
  response, so slow channels never cause app retries and duplicate SMS.
- **Frontend**: vanilla ES modules, no build step, no CDN. `static/app.js` is the entry point;
  `static/lib/*` owns data domains (`state`, `http`, `devices`, `alerts`, `events`…),
  `static/views/*` owns screen markup and its listeners. `lib/` never imports a view — only
  `app.js` and `lib/events.js` may import views — and the import graph stays acyclic. The CSP is
  `default-src 'self'`, so: no inline `<script>`, no `style="..."` attributes (set `el.style.x`
  from JS, or use SVG attributes/classes). Escape every interpolated value with `escapeHtml()`.
  All API calls go through `api()` (adds `X-SMS-Relay: 1`, handles 401 → sign-in screen).
- **CSS**: tokens in `:root`, dark mode both via `prefers-color-scheme` and `[data-theme]`.
  Status colors (good/warning/critical) always come with an icon or label.
- Comments explain *why*, not what. Match the surrounding density.
- Bump `?v=N` on `styles.css`/`app.js`/`charts.js`/`theme.js` in `index.html`, on every
  `static/lib/*` and `static/views/*` import, plus `CACHE` in `static/sw.js`, when shipping
  frontend changes.

## Hard rules

- Do not change the ingestion contract (`/api/sms`, `/api/heartbeat` request/response shape,
  auth headers). The Android app is deployed separately.
- Phone API tokens must never grant dashboard access.
- Do not commit `.env`, `.sms-relay-settings.json`, `sms_archive.db*`, or `.txt` (holds real tokens).
- Commit messages: conventional style (`feat:`, `fix:`, `docs:`), imperative mood.

## Gotchas

- **Never add `--proxy-headers`.** `main.py:1495` sets `proxy_headers=False` deliberately — per-IP
  rate limiting and the spoofing fix (`0c0d8c6`) depend on it, and `1383b94` exists because a stray
  `--proxy-headers` value crashed uvicorn startup.
- **Import specifiers must be relative.** `static/app.js` is served at `/static/app.js`, so a bare
  specifier (`from "lib/dom.js"`) throws in the browser even though `node --check` passes — the
  dashboard paints its shell (nav, theme toggle, "Connecting") with no content and no server-side
  error. Confirm frontend changes by loading the page, not by syntax checks.
- **The dashboard rejects unknown Host headers.** `is_trusted_lan_host` (`main.py:331`) accepts only
  a local IP, this machine's own resolved name, or a hostname in `SMS_DASHBOARD_HOSTS`
  (`app/config.py:63`). An arbitrary `*.local` name is rejected by design (DNS-rebinding defense) —
  curl `127.0.0.1`, not the machine name.
- **SSE has no backfill.** `app/events.py:44` drops a subscriber whose queue fills rather than
  buffering it, and reconnects never replay missed events. Anything consuming live updates must
  refetch state on connect.
