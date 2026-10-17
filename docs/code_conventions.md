# Code conventions

The short version is in `CLAUDE.md`. This file explains the patterns with examples.

## Layout

| File | Owns |
|---|---|
| `main.py` | FastAPI app, middleware, auth dependencies, Pydantic request models, all routes, background monitor |
| `app/config.py` | `Settings` (env, `SMS_` prefix), `SettingsUpdate` (UI-editable), persistence to `.sms-relay-settings.json` |
| `app/database.py` | Schema, migrations, every SQL query |
| `app/access.py` | Cloudflare Access JWT verification, admin session cookies |
| `app/channels.py` | Channel type specs, config validation/masking, senders |
| `app/routing.py` | Rule matching, destination resolution, dispatch, alerts |
| `app/events.py` | SSE broker (`broker.publish`) |
| `app/otp.py` | Verification-code detection |
| `static/` | Vanilla JS dashboard (`app.js`, `charts.js`), CSS, PWA files |

Keep SQL in `database.py` and HTTP concerns in `main.py`. Modules under `app/` don't import `main`.

## Python

- Python 3.12-compatible syntax. Type hints everywhere; `str | None` over `Optional` in new
  code (`Optional` remains in older FastAPI signatures; either is fine there).
- FastAPI dependencies via `Annotated`:
  ```python
  DashboardUser = Annotated[Identity, Depends(require_dashboard)]

  @app.delete("/dashboard/api/rules/{rule_id}")
  def remove_rule(rule_id: int, identity: DashboardUser): ...
  ```
- Every user-controlled field gets bounds: `Field(..., min_length=1, max_length=80)`,
  `Query(..., ge=1, le=200)`. Floats from phones use `allow_inf_nan=False`.
- Endpoints are sync `def` unless they stream (SSE). Sync code calls `broker.publish`, which
  is thread-safe.
- Raise `HTTPException(status_code=..., detail="Human sentence")`. For 401 on dashboard routes,
  `detail` is a dict (`message`, `access_sso`, `admin_login`).
- One broken integration must never break ingestion: senders return `(ok, error)` and
  `channels.send` catches broadly (`# noqa: BLE001` with a reason).

## Database

```python
with connect(settings) as conn:            # commits on success, always closes
    conn.execute("UPDATE messages SET is_read = ? WHERE sender = ?", (1, sender))
```
- Parameterized queries only. Dynamic `IN (...)` uses `",".join("?" * len(ids))`.
- New columns: add in `init_db()` behind a `PRAGMA table_info` check, and backfill if needed.
- Return plain `dict`s; convert SQLite ints to `bool` at the boundary (`_channel_row`, etc.).

## Security patterns (don't regress)

- Secrets are write-only: API responses blank them; blank input means "keep".
- Compare secrets with `secrets.compare_digest` / `hmac.compare_digest`.
- Untrusted text going into email/HTTP headers goes through `_header_safe()` (collapses CR/LF).
- Activity log entries for config changes end with `by {actor(identity)}`.
- See `docs/security.md` for the full list.

## Frontend

- No build step, no frameworks, no CDN. ES modules; `app.js` imports `./charts.js?v=N`.
- **CSP `default-src 'self'`**: no inline scripts, no `style=""` attributes in HTML strings.
  Dynamic sizes: SVG attributes (`width="42"`) or `element.style.left = ...` from JS.
- Render with template strings and **always** `escapeHtml()` interpolated data. Icons:
  `icon("name")` → `<svg><use href="#i-name"/></svg>` from the sprite in `index.html`.
- Event delegation on containers (`$("#thread").addEventListener("click", ...)` with
  `closest("[data-action]")`) instead of per-item listeners.
- State lives in the single `state` object; `loadX()` fetches, `renderX()` paints.
- All requests through `api(path, {method, body})`; it throws `AuthRequired` on 401 (already
  handled: don't toast it) and `Error` with a readable message otherwise. Use `toastError`.
- Debounce refetches triggered by live events (`refreshCounts`, `loadStatsSoon`).
- `localStorage` only for per-browser conveniences (theme, notification opt-in), always
  wrapped in try/catch via `storage()`.

## CSS

- Design tokens on `:root`; dark values duplicated under
  `@media (prefers-color-scheme: dark) { :root:not([data-theme="light"]) }` and `:root[data-theme="dark"]`.
- Chart colors: `--series-1` (one series per chart), `--grid`, text tokens for labels.
- Status colors `--good/--warning/--critical` are reserved for status and always paired
  with a label or icon.
- Mobile breakpoint 760 px (bottom tab bar); 900/1100 px for grid reflows.

## Copy & naming

- UI text: sentence case, plain words ("Archive only (don't forward)", "Needs attention").
- Log events: short noun phrases ("Channel added", "Phone offline"); details carry specifics.
- Commits: `feat: ...`, `fix: ...`, `docs: ...`, imperative, with a body when non-trivial.
