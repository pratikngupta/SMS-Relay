# SMS Relay — Automated Test Suite (Phase 0) Design

Status: draft for approval. Date: 2026-12-11.
Scope: the whole repo's backend logic. This is HANDOVER.md's #1 next step and the
safety net for the feature roadmap (failure alerts, bulk UI, pin/OTP-expiry,
delivery stats/retry, priority channel, per-phone thresholds, code TTL, routing
diagram, channel names, keyboard shortcuts).

## Intent and why

The relay's highest-value behavior is a contract, not a feature: the Android app
POSTs to `/api/sms` and expects `201 {"status":"success","id":...}` fast, or it
retries and duplicates SMS. The auth model, routing rules, and migrations are
equally load-bearing and equally unverified by automation today. Every feature
in the roadmap touches one of these. A pytest suite is what makes the roadmap
shippable without gambling on the ingestion contract or the security invariants.

There is no test suite today. `tools/ui-check.sh` + `tests/ui/cases.mjs` cover
the dashboard DOM only. This design adds the Python side.

## Goals

1. An automated suite that runs offline, in seconds, with no real credentials
   and no outbound network calls.
2. Cover, in priority order:
   - the ingestion contract (exact payloads from `docs/companion_app_protocol.md`),
   - the auth matrix and security regressions (the checklist in `docs/security.md`),
   - routing (`app/routing.py`), OTP extraction (`app/otp.py`),
   - migrations from a v1 database, retention purge (`purge_old_data`).
3. Fail loudly on any change to the frozen contract or the security invariants.

## Non-goals

- UI/DOM testing — `tools/ui-check.sh` stays the only UI harness.
- Verifying real third-party delivery (Telegram/Discord/Slack/ntfy/Pushover).
  Those stay manual ("Send test" in the dashboard) per HANDOVER's table.
- A coverage percentage target. One good test per risky behavior, not coverage.
- CI infrastructure. The suite runs locally; wiring it to a CI service is out
  of scope (and would need a decision about secrets).
- Testing the frontend JS beyond what the API tests cover.

## Constraints (hard rules the suite must honor)

- **Never touch the real working directory's data.** The repo root holds a real
  `.sms-relay-settings.json` (real SMTP credentials) and a real `sms_archive.db`.
  Tests must never read, write, or point at either. (CLAUDE.md, MEMORY.md.)
- **Never make outbound network calls.** No real SMTP, no real webhook, no real
  ntfy. Blocked-address tests (169.254.169.254, 127.0.0.1) must assert the
  refusal *before* any connection is attempted — `channels._safe_addresses`
  already raises on the resolved address, and literal-IP targets need no DNS.
- **Python 3.12+ syntax only** (Docker image is 3.12; the local venv is 3.14).
- **Dependencies pinned.** Test-only deps go in a separate `requirements-dev.txt`
  so the Docker production image stays lean (the Dockerfile installs only
  `requirements.txt`).
- The suite must not slow the inner loop: full run under ~60 s on a laptop.

## Approach: how tests get isolation

The central problem: `main.py` builds a module-level `settings = Settings()` at
import time (reading `.env` and env vars from the CWD), `app.mount("/static",
StaticFiles(directory="static"))` requires `static/` to exist in the CWD at
import time, and the lifespan calls `load_persisted_settings()` which reads
`.sms-relay-settings.json` from the CWD. Running pytest from the repo root
would import those real files into the test process.

### Option A — session temp workspace + per-test database (chosen)

A `conftest.py` that does all workspace setup at **module level** — conftest is
imported before test collection, so this runs before any test module can import
`main`:

1. Create a temp directory (the "workspace").
2. Copy `main.py`, `app/`, and `static/` into it (copytree; `static/` is small
   and this guarantees no test can ever resolve a path back to the repo).
3. Set the `SMS_*` environment variables the tests need (token(s), admin token,
   rate limit, db path) so `Settings()` picks them up; no `.env` exists in the
   workspace.
4. `os.chdir` into the workspace; remove the repo-root entry from `sys.path`
   (`python -m pytest` puts the CWD there at startup) and insert the workspace
   at position 0; restore both on session exit.
5. `import main` once, inside conftest. No `.sms-relay-settings.json` exists in
   the workspace, so `load_persisted_settings` is a no-op even under lifespan.

Because conftest's module-level code runs first, test modules **may** do a
normal top-level `import main` / `from app import ...` — they bind to the
workspace copy already cached in `sys.modules`. (A session *fixture* would be
too late: pytest imports test modules at collection time, before fixtures run,
and a top-level `import main` there would bind to the repo-root `main.py`.)

A function-scoped fixture per test:

- Point `main.settings.db_path` at a fresh temp SQLite file, call
  `db.init_db(main.settings)` (this is exactly the unit-level pattern CLAUDE.md
  documents).
- Clear `main.rate_limiter.requests` (module-level singleton, leaks across tests).
- Use `TestClient(main.app)` **without** the context manager by default: no
  lifespan, no monitor task, `broker._loop is None` so `publish()` is a safe
  no-op. A separate `client` fixture that *does* enter lifespan
  (`with TestClient(...)`) exists for the few tests that need broker binding or
  startup behavior; its monitor task is cancelled on exit.
- Per-test settings changes go through `monkeypatch.setattr(main.settings, ...)`,
  which restores automatically.

Why it wins: one import, millisecond-level DB reset, zero risk of touching real
data, and it matches the isolation philosophy already proven by `ui-check.sh`.

### Option B — run pytest from the repo root with env overrides (rejected)

`Settings()` would still find no `.env`, but `load_persisted_settings` (lifespan)
reads the **real** `.sms-relay-settings.json` from the CWD — real SMTP
credentials loaded into the test process, one `main.settings` mutation away from
a real send. Also any test that forgets to override `db_path` writes toward the
real archive. The whole point of the suite is that forgetting must be impossible.

### Option C — spawn a real uvicorn server per test module (rejected)

Slow (seconds per module), needs port management and process cleanup, and adds
nothing the in-process TestClient doesn't — `ui-check.sh` already covers the
real-server path for UI cases.

## Test architecture

```text
tests/
  conftest.py                  workspace + fixtures (client, fresh_db, settings helpers)
  test_ingestion_contract.py   the frozen app contract
  test_auth_matrix.py          security.md regression checklist, in-process rows
  test_routing.py              rule matching, destinations, dispatch, ReDoS guards
  test_otp.py                  extract_otp cases
  test_categorize.py           built-in classify + learned_match_body
  test_watch.py                evaluate() + check_watch_rules state machine
  test_migrations.py           v1 DB -> init_db upgrade + backfills
  test_retention.py            purge_old_data cutoffs
  test_jwt_access.py           Cloudflare Access JWT verification (local RSA key)
  test_export_settings.py      CSV safety, settings masking, db_path confinement
```

Helpers in `conftest.py`: a `seed` helper that POSTs exact protocol payloads,
and a **channel-recorder fixture that is opt-in, not autouse**: delivery-path
tests request it and it monkeypatches `channels._http` / `send_email` so they
assert on recorded calls. The security rows that must prove a *refusal*
(`https://169.254.169.254/...`, `https://127.0.0.1/h`) run **unstubbed** —
`channels._safe_addresses` raises on the resolved address before any connect,
and `send_test_email` calls `target_is_allowed` before opening SMTP, so those
rows are safe and meaningful without a recorder. The `send_test_email` success
path (if tested) stubs `smtplib.SMTP`, which the recorder does not cover.

### Module inventory (what each must prove)

**test_ingestion_contract.py** — payloads copied verbatim from
`docs/companion_app_protocol.md`:
- SMS `{sender, message, timestamp(ms)}` with Bearer token → `201`, body
  `{"status":"success","id":<int>}`, row archived with `device_name = NULL`.
- Heartbeat (`"type":"heartbeat"`) to `/api/sms` → `201 {"status":"success"}`.
- Same heartbeat to `/api/heartbeat` → `200`.
- Unknown extra fields in either payload are ignored (app can add fields safely).
- Validation limits: `sender` > 64, `message` > 20000, `battery_level` outside
  0–100, `timestamp` ≤ 0 → 422; `battery_temp_c: NaN` → 422 **and** the error
  body must not echo the input (the NaN-500 lesson in MEMORY.md).
- Body over 64 KB → 413 (Content-Length path in-process; the chunked/streaming
  path via a direct unit call of `BodySizeLimitMiddleware` with a fake
  scope/receive/send — httpx cannot easily produce a chunked request).
- Heartbeat `device_name` containing `\n` → 200, stored as one line (`_one_line`).
- Too many devices (> MAX_TRACKED_DEVICES) → 409.

**test_auth_matrix.py** — every in-process row of the `docs/security.md`
regression checklist:
- No auth → 401 (fail-closed when no credential configured; separate test with
  `api_token=""`). Wrong token → 403. Multiple comma-separated tokens accepted.
- CF service-token headers only → 201.
- Phone API token against a **tunnel-shaped** dashboard request (per the
  security.md row: `CF-Ray` header present) → 403/401, never granted. Note:
  `authenticate_dashboard` trusts a local peer without checking any token, so
  this row must be tunnel-shaped or it proves nothing.
- Every dashboard/Host/rate-limit test pins the peer
  (`TestClient(client=("127.0.0.1", 12345))`) and an explicit `Host` header:
  TestClient's defaults (peer `testclient`, `Host: testserver`) are neither
  local nor trusted, so without pinning those rows 403 for the wrong reason.
- Dashboard write without `X-SMS-Relay: 1` → 403 (settings PUT, watch-rules POST).
- Untrusted `Host: attacker.example` → 403; `Host: localhost:8000` → 200.
- `GET /api/health` with `CF-Ray` over a tunnel-shaped request → only
  `{"status": ...}` (no telemetry leak).
- Dashboard blocked via tunnel when `allow_tunnel_dashboard` is false → 403.
- Rate limit: 13th bad-token request from one IP within a minute → 429; and a
  burst rotating `X-Forwarded-For` from one peer still 429s (keyed on the real
  peer — set `TestClient(client=("1.2.3.4", 12345))` and vary the header).
- Admin login: wrong token → 401; right token → cookie set; subsequent request
  with the cookie → signed in; logout clears it.
- `GET /dashboard/api/messages?category=spam' OR 1=1--` → 422 (Literal type,
  not SQL).

**test_routing.py**:
- First-match-wins: two matching rules, the first decides.
- `drop` action archives without forwarding (assert recorded deliveries empty,
  log says "Forwarding skipped").
- No matching rule → default channels + built-in email when configured.
- `match_category`, `otp_only`, `match_device`, `match_sender`/`match_body`
  (comma alternatives and `/regex/`) each gate correctly.
- `resolve_channels` batches in one pass, includes built-in email when
  configured, skips disabled channels, dedupes ids.
- `dispatch_message` with a recorded sender: delivery rows + log rows + broker
  event shape; one failing channel never stops the others.
- ReDoS guards: `is_catastrophic_pattern` catches `(a+)+`-style;
  `pattern_is_too_slow` refuses a probe-slow pattern; saving a rule with
  `match_body: "/(a+)+$/"` → 422 (endpoint level).
- `validate_db_path` confinement: `../other.db` and absolute-outside paths
  rejected; inside-the-workspace path accepted.

**test_otp.py** — from `app/otp.py` behavior: keyword gate (no keyword → None),
4–8 digit candidates filtered to 4–6, split codes (`7316 0528`, `1234-5678`),
prefixed codes (`G-123456`), year-only candidates rejected, 7–8 digit reference
numbers near "OTP" rejected, non-digit junk ignored.

**test_categorize.py** — `classify` precedence (spam beats OTP beats bank beats
low), each built-in pattern family with one representative string,
`learned_match_body` stopword/length behavior.

**test_watch.py** — `evaluate()` per metric (numeric thresholds, charging
exemption for battery, flag metrics), and the `check_watch_rules` state machine
with a recorded sender: fire on transition, repeat throttled by
`repeat_minutes`, recovery alert when `notify_recovery`, no fire when already
tripped without repeat, state persisted in `watch_state`.

**test_migrations.py** — build a pre-split database by hand and run
`db.init_db`. Scope is **every migration branch in `init_db`**, not just the
messages columns: the one-time `'important'/'bank'` →
`'important-otp'/'important-bank'` category-key remap, `logs.created_ts`,
`rules.match_category`, and the rules email-group columns, in addition to the
messages additions (`category`, `is_read`, `received_ts`, `device_name`,
`client_ip`) and the new tables. Existing rows backfilled (`is_read = 1` so the
archive doesn't turn all-unread, `received_ts` computed from `received_at`);
a second `init_db` run is idempotent. The authoritative expected schema is the
`init_db` code itself — `docs/database_schema.md` is stale on the category keys
(fix the doc when this lands). The pre-split snapshot comes from git history of
`app/database.py`; if no clean v1 commit exists, hand-build the minimal
pre-split schema from the ALTER branches in `init_db`.

**test_retention.py** — `purge_old_data`: messages older than `retention_days`
deleted with their `deliveries` rows; `retention_days = 0` keeps everything;
logs purged at `log_retention_days`; heartbeats purged at 30 days
(`HEARTBEAT_HISTORY_DAYS`); counts returned correctly.

**test_jwt_access.py** — the MEMORY.md pattern: generate a local RSA key,
sign real JWTs, stub `access._jwk_clients[issuer]` with an object whose
`get_signing_key_from_jwt` returns the public key. Assert: valid token accepted
for ingestion; service-token claims (`common_name`, no `email`) accepted for
ingestion but rejected for the dashboard (`is_user_token`); wrong key, expired,
wrong `aud`, wrong `iss`, garbage → rejected.

**test_export_settings.py** — `_csv_safe` prefixes `= + - @` cells; CSV export
streams (generator) and honors `?category=`; `public_settings` blanks every
secret and reports `has_*`/counts; `masked_config` blanks secret fields and
reports `_set`; `PUT /dashboard/api/settings` with blank secret fields keeps
the current secrets (the MEMORY.md "one of four secrets wiped" regression). This
test necessarily runs `save_settings`, which mutates the `main.settings`
singleton and writes `.sms-relay-settings.json` into the workspace CWD: the test
snapshots every editable settings field and deletes the workspace settings file
in teardown, so nothing leaks into later tests (the file is in the temp
workspace, never the repo root).

### What is deliberately not in the suite

- The chunked-body 413 over a real socket (middleware unit test covers the
  counting logic; the live path stays with ui-check/manual).
- Real Cloudflare JWKS fetch (stubbed per the pattern above).
- Real channel delivery (recorded-sender pattern instead).
- SSE stream content (broker is a no-op without lifespan; one test enters
  lifespan to assert the endpoint requires dashboard auth, nothing more).

## Dependencies and runner

- New file `requirements-dev.txt`, pinned: `pytest`, `httpx` (TestClient's
  transport). Installed into the existing `.venv`:
  `.venv/bin/pip install -r requirements-dev.txt`.
- Runner: `.venv/bin/python -m pytest tests/ -q`.
- CLAUDE.md gets a short "Testing" addition documenting the runner and the
  isolation guarantee; HANDOVER.md's known-issues row for "no automated tests"
  gets updated when the suite lands.

## Safety invariants (must hold for every test)

1. No file in the real repo root is read or written by a test. The workspace is
   a temp copy, conftest chdir's into it and removes the repo root from
   `sys.path` before anything imports `main`; the conftest asserts at setup
   that the workspace path is not the repo root.
2. No socket leaves the process except to nothing — TestClient is in-process;
   channel sends are monkeypatched; blocked-address assertions happen before
   connect.
3. No test mutates `main.settings` without monkeypatch (auto-restore) — except
   the settings-PUT regression test, which snapshots and restores explicitly
   and cleans up the workspace settings file.
4. Each test starts from an empty database and a cleared rate limiter.

## Left to the builder

- Exact fixture names and the seed-helper signature.
- Whether to add pytest markers (e.g. `@pytest.mark.slow`) — not needed unless
  the runtime budget is exceeded.
- Splitting `test_auth_matrix.py` further if it grows past ~25 tests.
- The precise v1 schema snapshot for `test_migrations.py` (read it from git
  history of `app/database.py`, do not invent one).

## Success criteria

- `.venv/bin/python -m pytest tests/ -q` passes in under 60 s, offline, twice
  in a row (no state leakage).
- Deleting or breaking any frozen-contract behavior (status codes, response
  shape, auth decisions, routing precedence) makes the suite fail.
- Running the suite from the repo root never opens `.sms-relay-settings.json`
  or `sms_archive.db` (assertable: the workspace conftest can record open
  paths, or simply by inspection of the chdir-before-import order).

## Builder check

A fresh reviewer read this document against the repo before it reached approval
and raised five points; all were builder-level and are resolved above (marked
as my calls, not owner decisions):

1. **conftest timing** — workspace setup must run at conftest *module level*,
   not in a session fixture, or top-level `import main` in test modules binds
   to the repo-root copy. Resolved in Option A.
2. **Channel recorder scope** — opt-in, not autouse; blocked-address refusal
   rows run unstubbed (they raise before connect); `send_test_email` needs its
   own `smtplib.SMTP` stub for the success path. Resolved in Test architecture.
3. **Settings-PUT leak** — `save_settings` mutates the singleton and writes the
   workspace settings file; the test must snapshot/restore and clean up. Resolved
   in test_export_settings + invariant 3.
4. **Phone-token row shape** — must be tunnel-shaped (local peers are trusted
   without a token), and peer/Host must be pinned because TestClient's defaults
   are untrusted. Resolved in test_auth_matrix.
5. **Migration scope** — include every `init_db` branch (category-key remap,
   `logs.created_ts`, `rules.match_category`, email-group columns); the code is
   authoritative because `docs/database_schema.md` is stale on category keys.
   Resolved in test_migrations.

The reviewer also confirmed: TestClient skips lifespan unless entered as a
context manager and accepts `client=(ip, port)`; every symbol the doc names
exists; `static/` is small enough to copytree.