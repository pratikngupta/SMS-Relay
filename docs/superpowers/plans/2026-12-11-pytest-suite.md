# pytest Suite Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** An in-process pytest suite that pins the ingestion contract, the security regression checklist, routing, OTP/categorize, watch, migrations, retention, JWT access, and config masking — without ever touching the real repo's settings, DB, or network.

**Architecture:** A `tests/conftest.py` that builds a temp workspace at **module level** (copies `main.py`, `app/`, `static/` there, chdir's in, fixes `sys.path`, sets `SMS_*` env vars, imports `main` once), then per-test fixtures give each test a fresh SQLite file, a cleared rate limiter, and a `TestClient` with a pinned peer/Host. Test modules mirror the project docs one-for-one.

**Tech Stack:** pytest + httpx (dev-only, new `requirements-dev.txt`), starlette `TestClient`, existing `cryptography`/`PyJWT` for JWT tests. No production dependency changes.

**Spec:** `docs/superpowers/specs/2026-12-11-pytest-suite-design.md` (read it alongside this plan; its module inventory lists every test case per module).

## Global Constraints

- **Never read or write a file in the real repo root** from a test (no `.sms-relay-settings.json`, no `sms_archive.db*`). Workspace is a temp copy; conftest chdir's in and removes the repo root from `sys.path` before anything imports `main`.
- **No outbound network.** An autouse socket guard fixture raises on any non-loopback connect. Channel sends are recorded via an **opt-in** `channel_recorder` fixture; SSRF-refusal rows run **unstubbed** (they refuse before connect).
- **Python ≤ 3.12 syntax** (Docker image is 3.12); type hints `X | None` style per code conventions.
- **Do not touch** `main.py` ingestion contract, `requirements.txt`, or any production behavior unless a test reveals a real product bug — then fix it in a separate `fix:` commit and record it in MEMORY.md.
- **Test failures triage:** a red test is either a wrong test (fix the test against actual code behavior) or a real product bug (fix + `fix:` commit + MEMORY.md note). Never delete or skip a test to get green.
- Commits: conventional style, one per task (`test:`, `chore:`, `docs:`). Do not commit `.env`, `.sms-relay-settings.json`, `sms_archive.db*`.
- Runner: `.venv/bin/python -m pytest tests/ -q` from the repo root. Full run must stay under 60 s and pass twice consecutively.

## Review Focus

The spec's silence zones most likely to bite; each is pinned to a task's tests:

1. **conftest binds `main` to the repo root** (pytest imports test modules at collection time; a session *fixture* is too late) → real settings/DB leak into tests. Pinned by `test_smoke.py::test_workspace_isolated` (Task 1).
2. **A forgotten send stub** turns a delivery test into a real SMTP/webhook call. Pinned by the autouse `no_network` socket guard (Task 1), proven by `test_smoke.py::test_network_guard_fires`.
3. **Vacuous security rows**: unpinned TestClient peer/Host 403 for the wrong reason; an autouse recorder would mask SSRF refusals. Pinned by the `client`/`remote_client` fixtures (Task 1) and unstubbed refusal rows (Task 3).
4. **State leaking across tests** (settings singleton mutated by `save_settings`, rate limiter, workspace settings file, broker loop). Pinned by per-test fixtures + explicit cleanup (Task 1, Task 10); the success criterion is two consecutive green runs (Task 11).
5. **Migration tests asserting a stale schema** (`docs/database_schema.md` still lists old `'important'`/`'bank'` keys). Pinned by Task 7: `init_db` code is authoritative; the remap branch gets its own fixture.

---

### Task 1: Test harness (conftest + smoke test + dev requirements)

**Files:**
- Create: `requirements-dev.txt`
- Create: `tests/conftest.py`
- Create: `tests/test_smoke.py`

**Interfaces:**
- Consumes: nothing (first task).
- Produces (all later tasks rely on these exact names):
  - `conftest.WORKSPACE` — `Path` of the temp workspace (module-level).
  - Fixture `client` — `TestClient(main.app, base_url="http://127.0.0.1:8000", client=("127.0.0.1", 55555))`, **no lifespan**; fresh DB per test; rate limiter cleared. Trusted local peer + trusted Host.
  - Fixture `lifespan_client` — same but entered as a context manager (runs startup/shutdown; monitor task cancelled on exit). For broker-binding tests only.
  - Fixture `remote_client` — peer `("203.0.113.9", 55555)`, same trusted base_url. For rate-limit / untrusted-Host rows.
  - Fixture `channel_recorder` — **opt-in**; monkeypatches `app.channels._http` and `app.channels.send_email` (patch the attribute on the module `dispatch`/`send_to_channel` actually resolves — verify `from`-import vs attribute access in `app/routing.py`); returns a list of dicts `{"kind": "http"|"email", ...}`.
  - Fixtures `seed_sms(client)` / `seed_heartbeat(client)` — return callables posting the exact protocol payloads (Task 2 defines shapes) with `Authorization: Bearer tokA`.
  - Autouse fixture `no_network` — patches `socket.socket.connect` to raise `AssertionError` for any address that is not loopback/unix.
  - Env (module level, before `import main`): `SMS_API_TOKEN=tokA,tokB`, `SMS_ADMIN_TOKEN=admtest`, `SMS_ACCESS_TEAM_DOMAIN=test.cloudflareaccess.com`, `SMS_DB_PATH=<workspace>/default.db`; per-test `db_path` overridden via `monkeypatch.setattr(main.settings, "db_path", ...)` + `db.init_db`.

- [ ] **Step 1: Install dev deps and pin them**

Run: `.venv/bin/pip install pytest httpx` then record the top-level pins:
```text
pytest==<installed>
httpx==<installed>
```
into `requirements-dev.txt` (header comment: dev-only, install with `pip install -r requirements-dev.txt`). Do not modify `requirements.txt`.

- [ ] **Step 2: Write the failing smoke test**

`tests/test_smoke.py`:
- `test_workspace_isolated` — `main.__file__` resolves under `conftest.WORKSPACE`; `main.settings.db_path` (after the per-test fixture) is under `tmp_path`; assert the real repo's `.sms-relay-settings.json` was not opened (compare `main.settings` db path only — the chdir/sys.path order is the real guarantee).
- `test_health` — `client.get("/api/health")` → 200 with `"status"` in body.
- `test_fresh_db_per_test` — two tests each seed one SMS and assert exactly 1 message row (proves isolation).
- `test_rate_limiter_cleared` — `main.rate_limiter.requests == {}` at test start.
- `test_network_guard_fires` — inside the guard, `socket.create_connection(("1.1.1.1", 443), timeout=1)` raises `AssertionError`.

- [ ] **Step 3: Run to verify failure** — `.venv/bin/python -m pytest tests/test_smoke.py -q` → collection error / fixture errors (no conftest yet).

- [ ] **Step 4: Implement `tests/conftest.py`**

Module level (runs before collection), in this order:
1. `WORKSPACE = Path(tempfile.mkdtemp(prefix="sms-relay-tests-"))`; copy `main.py`, `app/`, `static/` from `REPO_ROOT = Path(__file__).resolve().parent.parent` (copytree for dirs). Assert `WORKSPACE != REPO_ROOT` and `not (WORKSPACE / ".sms-relay-settings.json").exists()`.
2. Set the env vars listed above (`os.environ[...] = ...`; no `.env` in workspace).
3. `os.chdir(WORKSPACE)`; remove `REPO_ROOT` (and any entry resolving to it) from `sys.path`; `sys.path.insert(0, str(WORKSPACE))`. Register `atexit`/session-finish cleanup: restore `sys.path`, chdir back, `shutil.rmtree(WORKSPACE, ignore_errors=True)` (via a session-scoped autouse fixture or `pytest_unconfigure` hook — builder's choice, must run even on failures).
4. `import main` (caches workspace copy in `sys.modules`; test modules' top-level `import main` binds to it).

Function-scoped fixtures per the Interfaces block. The `client` fixture must: point `main.settings.db_path` at `tmp_path / "test.db"` (monkeypatch), call `db.init_db(main.settings)`, `main.rate_limiter.requests.clear()`, then yield the TestClient. `no_network` is autouse and function-scoped; allow loopback (`127.0.0.0/8`, `::1`) and unix sockets, raise on everything else.

- [ ] **Step 5: Run to verify pass** — `.venv/bin/python -m pytest tests/test_smoke.py -q` → 5 passed. Then run the whole file twice in a row (fresh process each) to confirm no cross-run state.

- [ ] **Step 6: Commit**

```bash
git add requirements-dev.txt tests/conftest.py tests/test_smoke.py
git commit -m "test: add pytest harness with temp-workspace isolation and network guard"
```

---

### Task 2: Ingestion contract (`tests/test_ingestion_contract.py`)

**Files:**
- Create: `tests/test_ingestion_contract.py`

**Interfaces:**
- Consumes: `client`, `seed_sms`, `seed_heartbeat` (Task 1).
- Produces: nothing (leaf module).

Cover every bullet of the spec's **test_ingestion_contract.py** inventory, with payloads copied verbatim from `docs/companion_app_protocol.md` (SMS: `{sender, message, timestamp}` ms; full heartbeat JSON with all telemetry fields). Named tests:
- `test_sms_exact_payload` → 201, body `{"status": "success", "id": <int>}`, row archived with `device_name IS NULL` (query via `db.find_messages`).
- `test_heartbeat_to_api_sms` → 201 `{"status": "success"}`; `test_heartbeat_to_api_heartbeat` → 200; device row upserted.
- `test_unknown_extra_fields_ignored` — add `"future_field": 1` to both payloads → still 201/200.
- `test_validation_limits_422` — parametrized: `sender` > 64, `message` > 20000, `battery_level` 101, `timestamp` ≤ 0, `battery_temp_c: NaN` (send raw JSON with `NaN` via `content=` + `media_type`) → 422; the NaN case additionally asserts the error body does **not** contain the input string.
- `test_body_over_64kb_413` — Content-Length path in-process; chunked path via a direct unit call of `BodySizeLimitMiddleware` with a fake scope/receive/send.
- `test_device_name_newlines_collapsed` — `device_name` with `\n` → 200, stored as one line.
- `test_too_many_devices_409` — seed `MAX_TRACKED_DEVICES + 1` distinct device names → last gets 409 (read the constant from `main`).

- [ ] **Step 1:** Write the module (test names + assertions above; cases from the spec inventory).
- [ ] **Step 2:** Run `.venv/bin/python -m pytest tests/test_ingestion_contract.py -q` → all pass; triage any red per Global Constraints.
- [ ] **Step 3:** Commit: `git add tests/test_ingestion_contract.py && git commit -m "test: pin the companion-app ingestion contract"`.

---

### Task 3: Security regression matrix (`tests/test_auth_matrix.py`)

**Files:**
- Create: `tests/test_auth_matrix.py`

**Interfaces:**
- Consumes: `client`, `remote_client`, `seed_sms` (Task 1).
- Produces: nothing.

Every **in-process** row of the `docs/security.md` regression checklist (spec inventory has the full list). Key pins:
- Phone-token-against-dashboard row must be **tunnel-shaped**: add `CF-Ray` header (local peers are trusted *without* a token, so an unshaped row proves nothing) → expect 403/401, never 200.
- All dashboard/Host/rate-limit tests use the pinned `client` (peer `127.0.0.1`, `Host: 127.0.0.1:8000`) or pass an explicit untrusted `Host` header per request — TestClient defaults (`testclient`/`testserver`) are untrusted and would 403 for the wrong reason.
- SSRF refusal rows (`https://169.254.169.254/...`, `https://127.0.0.1/h`) run **without** `channel_recorder` — `channels.target_is_allowed`/`_safe_addresses` must raise before any connect (endpoint returns 400/422 per actual code; assert the refusal, not a specific code the code doesn't produce).
- `send_test_email` success path (if covered) stubs `smtplib.SMTP` — the recorder does not cover it.
- Named tests: `test_no_auth_401` (incl. fail-closed with `SMS_API_TOKEN=""` via monkeypatched settings), `test_wrong_token_403`, `test_multiple_tokens`, `test_cf_service_token_201`, `test_phone_token_dashboard_403`, `test_dashboard_write_requires_header`, `test_untrusted_host_403` / `test_localhost_host_200`, `test_health_tunnel_no_telemetry`, `test_tunnel_dashboard_blocked`, `test_rate_limit_429` (N+1 bad-token requests from one peer on `remote_client`; rotating `X-Forwarded-For` still 429s — keyed on real peer), `test_admin_login_flow`, `test_category_param_sql_injection_422`.

- [ ] **Step 1:** Write the module.
- [ ] **Step 2:** Run → all pass; triage red.
- [ ] **Step 3:** Commit: `git commit -m "test: pin the security regression matrix in-process"`.

---

### Task 4: Routing (`tests/test_routing.py`)

**Files:**
- Create: `tests/test_routing.py`

**Interfaces:**
- Consumes: `client`, `channel_recorder` (Task 1); functions from `app/routing.py`: `is_catastrophic_pattern`, `pattern_is_too_slow`, `matches_text`, `rule_matches`, `resolve_destinations`, `resolve_channels`, `dispatch_message`, `send_alert`.
- Produces: nothing.

Spec inventory **test_routing.py**: first-match-wins; `drop` archives without forwarding (recorder empty, log says "Forwarding skipped"); no-match → default channels + built-in email when configured; each matcher (`match_category`, `otp_only`, `match_device`, `match_sender`/`match_body` comma alternatives and `/regex/`); `resolve_channels` batching/dedupe/disabled-skip; `dispatch_message` delivery rows + log rows + one failing channel doesn't stop others (recorder raises for one channel); ReDoS guards (`(a+)+` refused at save → 422 endpoint-level; `is_catastrophic_pattern`, `pattern_is_too_slow` unit-level); `validate_db_path` confinement (`../other.db`, absolute-outside rejected; inside-workspace accepted — find its module first, `grep -rn "def validate_db_path" main.py app/`).

- [ ] **Step 1:** Write the module.
- [ ] **Step 2:** Run → all pass; triage red.
- [ ] **Step 3:** Commit: `git commit -m "test: pin routing, matchers and ReDoS guards"`.

---

### Task 5: Pure functions (`tests/test_otp.py`, `tests/test_categorize.py`)

**Files:**
- Create: `tests/test_otp.py`, `tests/test_categorize.py`

**Interfaces:**
- Consumes: `app/otp.py:extract_otp(message) -> str | None`; `app/categorize.py:classify(sender, body, otp=None) -> str`, `learned_match_body(body) -> str`.
- Produces: nothing.

Spec inventories **test_otp.py** (keyword gate, 4–8 digit candidates filtered to 4–6, split codes `7316 0528` / `1234-5678`, prefixed `G-123456`, year-only rejected, 7–8 digit reference numbers near "OTP" rejected, junk ignored) and **test_categorize.py** (`classify` precedence spam > OTP > bank > low, one representative string per built-in family, `learned_match_body` stopword/length behavior). Pure unit tests — no fixtures beyond conftest.

- [ ] **Step 1:** Write both modules (parametrize where a family has several cases).
- [ ] **Step 2:** Run → all pass; triage red.
- [ ] **Step 3:** Commit: `git commit -m "test: pin OTP extraction and categorization"`.

---

### Task 6: Watch rules (`tests/test_watch.py`)

**Files:**
- Create: `tests/test_watch.py`

**Interfaces:**
- Consumes: `channel_recorder` (Task 1); `app/watch.py:evaluate(rule, payload) -> tuple[bool, float | None]`, `check_watch_rules(settings, device_name, payload) -> list[dict]`, `fire_watch_alert`; `app/database.py:set_watch_states`.
- Produces: nothing.

Spec inventory **test_watch.py**: `evaluate()` per metric (numeric thresholds, charging exemption for battery via `require_not_charging`, flag metrics); `check_watch_rules` state machine with recorded sender — fire on transition, repeat throttled by `repeat_minutes`, recovery alert when `notify_recovery`, no re-fire when already tripped without repeat, state persisted in `watch_state` (assert via `db` queries).

- [ ] **Step 1:** Write the module.
- [ ] **Step 2:** Run → all pass; triage red.
- [ ] **Step 3:** Commit: `git commit -m "test: pin watch-rule evaluation and alert state machine"`.

---

### Task 7: Migrations (`tests/test_migrations.py`)

**Files:**
- Create: `tests/test_migrations.py`

**Interfaces:**
- Consumes: `app/database.py:init_db`, `connect`; git history for the v1 schema (`git show f0fa763:app/database.py` — verified to exist).
- Produces: nothing.

Two fixtures, per the spec's **test_migrations.py** (updated by the builder check to cover every branch):
- **Pre-split DB (fixture A):** hand-build the `f0fa763`-era schema (messages: `id, sender, message, device_timestamp, received_at`; logs without `created_ts`; rules without `match_category`/email-group columns — verify against `git show f0fa763:app/database.py`, do not invent), insert representative rows, run `init_db`, assert: every ALTER column added (`client_ip`, `device_name`, `received_ts`, `is_read`, `category`, `category_source`, `logs.created_ts`, `rules.match_category`, the three email-group columns), backfills correct (`is_read = 1` for old rows, `received_ts` computed from `received_at`, old rows re-classified via `classify`), all new tables created, second `init_db` run idempotent.
- **Category-key remap (fixture B):** current schema via `init_db`, then direct SQL inserts with `category='important'` and `category='bank'` (both `category_source='auto'` and `'manual'`), re-run `init_db`, assert keys remapped to `important-otp`/`important-bank`, auto rows re-classified with new patterns, manual rows keep their remapped key.

- [ ] **Step 1:** Write the module.
- [ ] **Step 2:** Run → all pass; triage red.
- [ ] **Step 3:** Commit: `git commit -m "test: pin database migrations including category-key remap"`.

---

### Task 8: Retention (`tests/test_retention.py`)

**Files:**
- Create: `tests/test_retention.py`

**Interfaces:**
- Consumes: `app/database.py:purge_old_data(settings) -> dict[str, int]`, `insert_message`, `record_delivery`, `record_log`; `main.HEARTBEAT_HISTORY_DAYS`.
- Produces: nothing.

Spec inventory **test_retention.py**: messages older than `retention_days` deleted **with their `deliveries` rows**; `retention_days = 0` keeps everything; logs purged at `log_retention_days`; heartbeats at `HEARTBEAT_HISTORY_DAYS` (30); returned counts correct. Read `purge_old_data` first to pin exact cutoff semantics (e.g. whether 0 means "keep all" or "purge all") and assert actual behavior.

- [ ] **Step 1:** Write the module.
- [ ] **Step 2:** Run → all pass; triage red.
- [ ] **Step 3:** Commit: `git commit -m "test: pin retention purge cutoffs"`.

---

### Task 9: Cloudflare Access JWT (`tests/test_jwt_access.py`)

**Files:**
- Create: `tests/test_jwt_access.py`

**Interfaces:**
- Consumes: `app/access.py` — `_jwk_clients: dict[str, PyJWKClient]` (stub target), `_issuer(settings)`, `verify_phone_token`, `is_user_token`; env `SMS_ACCESS_TEAM_DOMAIN=test.cloudflareaccess.com` (Task 1) makes `_issuer` deterministic; `cryptography` + `PyJWT` (both in `requirements.txt`).
- Produces: nothing.

Spec inventory **test_jwt_access.py** (the MEMORY.md pattern): generate a local RSA keypair; sign real JWTs with `PyJWT`; stub `access._jwk_clients[issuer]` with an object whose `get_signing_key_from_jwt(token)` returns the public key (also clear `access._jwks_unavailable_until` between tests). Assert: valid user token accepted for ingestion; **service-token claims** (`common_name`, no `email`) accepted for ingestion but rejected for the dashboard (`is_user_token`); wrong key, expired, wrong `aud`, wrong `iss`, garbage → rejected. No network: the stub replaces the JWKS client entirely.

- [ ] **Step 1:** Write the module.
- [ ] **Step 2:** Run → all pass; triage red.
- [ ] **Step 3:** Commit: `git commit -m "test: pin Cloudflare Access JWT verification with local keys"`.

---

### Task 10: Export & settings masking (`tests/test_export_settings.py`)

**Files:**
- Create: `tests/test_export_settings.py`

**Interfaces:**
- Consumes: `client` (Task 1); `main._csv_safe`, `GET /dashboard/api/messag…port`, `PUT /dashboard/api/settings` (`update_settings(update: SettingsUpdate, identity: DashboardUser)`), `app/config.py:public_settings`, `app/channels.py:masked_config`, `app/database.py:iter_messages_for_export`.
- Produces: nothing.

Spec inventory **test_export_settings.py**: `_csv_safe` prefixes `= + - @` cells with `'`; CSV export streams and honors `?category=`; `public_settings` blanks every secret and reports `has_*`/counts; `masked_config` blanks secret fields and reports `_set`; **settings-PUT regression** (MEMORY.md "one of four secrets wiped"): blank secret fields keep current secrets. That last test runs `save_settings`, which mutates the `main.settings` singleton and writes `.sms-relay-settings.json` into the workspace CWD — the test must snapshot every editable settings field and delete the workspace settings file in teardown (fixture `finalizer` or try/finally), so nothing leaks into later tests.

- [ ] **Step 1:** Write the module.
- [ ] **Step 2:** Run → all pass; triage red. Then run the **full suite** (`tests/`) once to confirm no leakage from this module.
- [ ] **Step 3:** Commit: `git commit -m "test: pin CSV export, secret masking and settings-PUT regression"`.

---

### Task 11: Docs + full-suite verification

**Files:**
- Modify: `CLAUDE.md` (Testing section), `HANDOVER.md`, `MEMORY.md`, `docs/database_schema.md`

**Interfaces:**
- Consumes: the finished suite (Tasks 1–10).
- Produces: nothing (documentation only).

- [ ] **Step 1: Update docs**
  - `CLAUDE.md`: replace "There is **no automated test suite** yet" with the pytest instructions (install `requirements-dev.txt`, run `.venv/bin/python -m pytest tests/ -q`, keep the UI-harness guidance as the *only* frontend verification).
  - `HANDOVER.md`: move the "no test suite" known issue to resolved; note how to run.
  - `MEMORY.md`: add a lesson entry — suite exists; workspace-isolation pattern (conftest module level, temp copy, socket guard); `docs/database_schema.md` was stale on category keys.
  - `docs/database_schema.md`: fix the stale `'important'`/`'bank'` category keys to the current set (`important-otp`, `important-bank`, …) — verify against `app/categorize.py` and `init_db`.
- [ ] **Step 2: Full verification** — `.venv/bin/python -m pytest tests/ -q` twice consecutively, fresh process each; confirm both green and total time < 60 s. Confirm `git status` shows no real-file modifications (`.env`, `.sms-relay-settings.json`, `sms_archive.db*` untouched).
- [ ] **Step 3: Commit** — `git add CLAUDE.md HANDOVER.md MEMORY.md docs/database_schema.md && git commit -m "docs: record pytest suite and fix stale schema keys"`.

---

## Self-Review

1. **Spec coverage:** harness + 10 test modules + docs updates + runner/success criteria → Tasks 1–11 map 1:1 to the spec's sections (Option A approach, test layout, module inventory, safety invariants, success criteria). Builder-check resolutions (module-level conftest, opt-in recorder, settings-PUT cleanup, tunnel-shaped phone-token row, full migration scope) are all folded into Tasks 1, 3, 7, 10. ✓
2. **Step scan:** every step is one action with a checkable result; test lists live in the spec inventory (the executor reads both), names + pins live here. ✓
3. **Type consistency:** fixture names (`client`, `lifespan_client`, `remote_client`, `channel_recorder`, `seed_sms`, `seed_heartbeat`, `no_network`) and env values are identical across tasks. ✓
4. **Review Focus:** all five lines pinned to tasks (1: Task 1 smoke; 2: Task 1 guard; 3: Tasks 1+3; 4: Tasks 1+10+11; 5: Task 7). ✓
5. **Proportion:** plan ≈ spec length; no code bodies beyond pins and assertions. ✓