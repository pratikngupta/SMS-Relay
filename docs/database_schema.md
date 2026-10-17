# Database schema

SQLite file at `settings.db_path` (default `sms_archive.db`), WAL mode, `synchronous=NORMAL`.
All schema creation and migrations live in `init_db()` in `app/database.py`. It runs at startup
and after every settings save, and is idempotent (`CREATE TABLE IF NOT EXISTS`, column checks
via `PRAGMA table_info`). There is no migration framework; add new columns the same way.

Timestamps: `*_ts` columns are UNIX seconds (REAL, UTC). `*_at` columns are display strings
`"YYYY-MM-DD HH:MM:SS UTC"`. Query and sort by `*_ts`; keep `*_at` for backward compatibility.

## messages

| Column | Type | Notes |
|---|---|---|
| `id` | INTEGER PK AUTOINCREMENT | Returned to the phone as `id` |
| `sender` | TEXT NOT NULL | ≤64 chars (validated by API) |
| `message` | TEXT NOT NULL | ≤20000 chars |
| `device_timestamp` | INTEGER NOT NULL | Phone's timestamp as sent (the app sends **ms**) |
| `received_at` | TEXT NOT NULL | Display string, UTC |
| `received_ts` | REAL | v2 migration; backfilled from `received_at` |
| `client_ip` | TEXT | From `CF-Connecting-IP` / `X-Forwarded-For` / socket |
| `device_name` | TEXT | From payload or `X-Device-Name` header; may be NULL |
| `is_read` | INTEGER NOT NULL DEFAULT 0 | v2 migration sets **all existing rows to 1** |

Indexes: `idx_messages_sender(sender)`, `idx_messages_received_ts(received_ts)`.
OTP codes are **not stored**; they are computed on read by `app/otp.py:extract_otp`.

## deliveries

One row per forwarding attempt (resends add rows; the UI shows the latest per channel).

| Column | Type | Notes |
|---|---|---|
| `id` | INTEGER PK | |
| `message_id` | INTEGER NOT NULL | → messages.id (no FK constraint; deleted with the message in code) |
| `channel` | TEXT NOT NULL | Channel **name** at send time |
| `status` | TEXT NOT NULL | `sent` or `failed` |
| `error` | TEXT | ≤300 chars, secrets redacted |
| `created_at` | TEXT NOT NULL | Display string |

Index: `idx_deliveries_message(message_id)`.

## devices

Latest heartbeat per phone (≤50 phones; the 51st new name gets HTTP 409).

| Column | Type | Notes |
|---|---|---|
| `name` | TEXT PK | `device_name` from the heartbeat |
| `payload` | TEXT NOT NULL | JSON of the full `HeartbeatPayload` |
| `client_ip`, `cf_ray` | TEXT | From the latest heartbeat |
| `first_seen`, `last_seen` | REAL NOT NULL | UNIX seconds |
| `offline_alerted` | INTEGER NOT NULL DEFAULT 0 | 1 after an offline alert; reset by next heartbeat |

Status is computed, not stored: see `device_view()` / `device_is_offline()` in `main.py`.

## heartbeats

History for charts; pruned after `HEARTBEAT_HISTORY_DAYS` (30).

| Column | Type |
|---|---|
| `id` | INTEGER PK |
| `device_name` | TEXT NOT NULL |
| `ts` | REAL NOT NULL |
| `battery_level`, `latency_ms` | INTEGER |
| `is_charging`, `service_enabled` | INTEGER (0/1) |
| `battery_temp_c` | REAL |
| `signal_status` | TEXT |

Index: `idx_heartbeats_device_ts(device_name, ts)`.

## channels

User-added destinations. The built-in email channel is **virtual** (id `"email"`, built from
Settings by `builtin_email_channel()`), not a row.

| Column | Type | Notes |
|---|---|---|
| `id` | INTEGER PK | Referenced by rules as a **string** (`"3"`) |
| `name` | TEXT NOT NULL | |
| `type` | TEXT NOT NULL | Key of `CHANNEL_TYPES` in `app/channels.py` |
| `config` | TEXT NOT NULL | JSON; includes secrets (bot tokens, webhook URLs) in plaintext |
| `enabled` | INTEGER | |
| `is_default` | INTEGER | Receives SMS that match no rule |
| `alerts` | INTEGER | Receives phone offline/online alerts |
| `created_at` | TEXT | |

## rules

| Column | Type | Notes |
|---|---|---|
| `id` | INTEGER PK | |
| `name` | TEXT NOT NULL | |
| `enabled` | INTEGER | |
| `position` | INTEGER | Evaluation order (ascending), set by `/rules/reorder` |
| `match_sender`, `match_body`, `match_device` | TEXT | Comma-separated alternatives; `/regex/` allowed for sender/body |
| `otp_only` | INTEGER | Only matches when a code is detected |
| `action` | TEXT | `forward` or `drop` (archive only) |
| `channel_ids` | TEXT | JSON list of strings, e.g. `["email","3"]` |

Deleting a channel removes its id from every rule's `channel_ids`.

## logs

Activity log (also pushed live as SSE `log` events by `record_log`).

| Column | Type | Notes |
|---|---|---|
| `id` | INTEGER PK | |
| `level` | TEXT | `INFO`, `WARNING`, `ERROR`, … |
| `event` | TEXT | Short title, e.g. "SMS received" |
| `details` | TEXT | Free text; config changes end with `by <actor>` |
| `created_at` | TEXT | Display string |
| `created_ts` | REAL | v2 migration; used for retention |

## settings

Legacy key/value table, currently **unused**. Runtime settings persist to
`.sms-relay-settings.json` in the working directory (`app/config.py:save_settings`).

## Retention (`purge_old_data`, hourly)

- messages older than `retention_days` (0 = never) plus their deliveries
- logs older than `log_retention_days` (default 30)
- heartbeats older than 30 days
