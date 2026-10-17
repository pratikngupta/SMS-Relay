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
.venv/bin/python main.py                       # binds SMS_HOST:SMS_PORT (default 0.0.0.0:8000)
.venv/bin/uvicorn main:app --port 8000 --timeout-graceful-shutdown 5

# Docker
docker compose up -d --build                   # healthcheck hits /api/health on localhost

# Quick sanity checks
.venv/bin/python -c "import main"              # import/route registration
node --check static/app.js static/charts.js    # JS syntax
```

Dependencies are pinned in `requirements.txt` (`pip freeze` style). After adding a package,
pin it there too. The Dockerfile uses Python 3.12; the local venv is 3.14, so avoid
syntax newer than 3.12.

## Testing

There is **no automated test suite** yet (see HANDOVER.md). Verify changes like this:

1. **Never test against the real working directory.** `.sms-relay-settings.json` there holds
   real SMTP credentials and `sms_archive.db` is real data; ingesting a test SMS would send a
   real email. Copy the code to a temp dir and run there:
   ```bash
   T=$(mktemp -d); cp -R main.py app static "$T"/; cd "$T"
   SMS_API_TOKEN=tokA SMS_ADMIN_TOKEN=adm SMS_PORT=8765 ../path/.venv/bin/python main.py
   ```
   To test migrations on real data, copy the DB with `sqlite3`'s backup API (read-only source).
2. **Never point test channels at real services** (ntfy.sh, api.telegram.org, …). Use a local
   HTTP receiver for webhook tests, or a closed local port (`http://127.0.0.1:9`) to test failures.
3. Exercise the companion app's exact payloads from `docs/companion_app_protocol.md` with curl
   (SMS → 201, heartbeat to `/api/sms` → 201, `/api/heartbeat` → 200).
4. Re-run the security regression list in `docs/security.md` after touching auth, middleware,
   or ingestion.
5. For UI changes, drive headless Chrome (`/Applications/Google Chrome.app/...` with
   `--headless=new`, DevTools protocol via Node's built-in `WebSocket`) to screenshot desktop
   (1440×1000) and mobile (390×844) in light and dark, and check the console for errors. Hash
   navigation (`#phones`) doesn't reload the page; navigate to a different path to force a reload.
6. Unit-level checks: import `main`, point `main.settings.db_path` at a temp file, call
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
  `source.addEventListener` in `static/app.js`.
- **Slow I/O** (SMTP, webhooks, alerts) runs in `BackgroundTasks`, after the phone gets its
  response, so slow channels never cause app retries and duplicate SMS.
- **Frontend**: vanilla ES modules, no build step, no CDN. The CSP is `default-src 'self'`, so:
  no inline `<script>`, no `style="..."` attributes (set `el.style.x` from JS, or use SVG
  attributes/classes). Escape every interpolated value with `escapeHtml()`. All API calls go
  through `api()` (adds `X-SMS-Relay: 1`, handles 401 → sign-in screen).
- **CSS**: tokens in `:root`, dark mode both via `prefers-color-scheme` and `[data-theme]`.
  Status colors (good/warning/critical) always come with an icon or label.
- Comments explain *why*, not what. Match the surrounding density.
- Bump `?v=N` on `styles.css`/`app.js`/`charts.js` in `index.html` and the import in
  `app.js`, plus `CACHE` in `static/sw.js`, when shipping frontend changes.

## Hard rules

- Do not change the ingestion contract (`/api/sms`, `/api/heartbeat` request/response shape,
  auth headers). The Android app is deployed separately.
- Phone API tokens must never grant dashboard access.
- Do not commit `.env`, `.sms-relay-settings.json`, `sms_archive.db*`, or `.txt` (holds real tokens).
- Commit messages: conventional style (`feat:`, `fix:`, `docs:`), imperative mood.
