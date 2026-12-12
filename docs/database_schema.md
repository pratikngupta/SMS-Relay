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
| `category` | TEXT NOT NULL DEFAULT 'other' | `important-otp`, `important-bank`, `spam`, `low`, `other` — keys defined in `app/categorize.py:CATEGORY_KEYS` |
| `category_source` | TEXT NOT NULL DEFAULT 'auto' | `auto` (built-in patterns), `rule` (a `category_rules` row), `manual` (set in the dashboard) |

Indexes: `idx_messages_sender(sender)`, `idx_messages_received_ts(received_ts)`, `idx_messages_category(category)`.
OTP codes are **not stored**; they are computed on read by `app/otp.py:extract_otp`.
When the `category` column is first added, the whole archive is re-sorted with the built-in
patterns in one pass (only then — the check is `PRAGMA table_info`).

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
| `match_category` | TEXT | "" = any category, otherwise one of the category keys |
| `otp_only` | INTEGER | Only matches when a code is detected |
| `action` | TEXT | `forward` or `drop` (archive only) |
| `channel_ids` | TEXT | JSON list of strings, e.g. `["email","3"]` |
| `email_to_group_ids`, `email_cc_group_ids`, `email_bcc_group_ids` | TEXT | JSON lists of contact-group ids, e.g. `[2,3]`. A rule may put several groups on one role; dispatch unions each role's members into the email's To/Cc/Bcc (deduped). Deleting a group clears its id from all three. Replaced the old single-group `email_*_group_id` INTEGER columns, which a startup migration backfilled into one-element lists and dropped. |

Deleting a channel removes its id from every rule's `channel_ids`.

## contacts

| Column | Type | Notes |
|---|---|---|
| `id` | INTEGER PK | Referenced by `contact_group_members` |
| `name` | TEXT NOT NULL | |
| `email` | TEXT NOT NULL | No uniqueness constraint — the same address may appear twice; dispatch dedups |
| `created_at` | TEXT | |

## contact_groups

| Column | Type | Notes |
|---|---|---|
| `id` | INTEGER PK | Referenced by rules' `email_*_group_ids` and `contact_group_members` |
| `name` | TEXT NOT NULL | |
| `created_at` | TEXT | |

## contact_group_members

| Column | Type | Notes |
|---|---|---|
| `group_id` | INTEGER | PK part; FK to `contact_groups` |
| `contact_id` | INTEGER | PK part; FK to `contacts` |

A group is any number of contacts under one name. Deleting a contact removes its membership rows;
deleting a group removes its membership rows and clears its id from every rule's `email_*_group_ids`.

## category_rules

Owner-defined message sorting, evaluated in `position` order; the first match wins. A category
set by hand on a message (`category_source = 'manual'`) always beats a rule, and rules always
beat the built-in patterns in `app/categorize.py`.

| Column | Type | Notes |
|---|---|---|
| `id` | INTEGER PK | |
| `name` | TEXT NOT NULL | ≤80 chars |
| `enabled` | INTEGER | |
| `position` | INTEGER | Auto-assigned on insert (max + 1) |
| `match_sender`, `match_body` | TEXT | Comma-separated substrings, or `/regex/` (validated, ≤200 chars inside the slashes) |
| `category` | TEXT NOT NULL | One of the five category keys |
| `created_at` | TEXT | |

## watch_rules

One row per phone-watch alert, checked against every heartbeat in `app/watch.py:check_watch_rules`.

| Column | Type | Notes |
|---|---|---|
| `id` | INTEGER PK | |
| `name` | TEXT NOT NULL | ≤80 chars |
| `device` | TEXT | NULL = every phone; otherwise a registered device name |
| `metric` | TEXT NOT NULL | Key of `WATCH_METRICS` (`battery`, `battery_temp`, `free_storage`, `latency`, `failed`, `uptime`, `signal`, `forwarding`, `charging`) |
| `operator` | TEXT | `below` or `above` (flag metrics always `below`) |
| `threshold` | REAL | Compared against the metric's min/max range |
| `require_not_charging` | INTEGER | Only for `battery`: don't alert while the phone is charging |
| `channels` | TEXT | JSON list of channel ids, same format as `rules.channel_ids` |
| `repeat_minutes` | INTEGER | 0 = fire once until it clears; otherwise re-alert every N minutes while tripped |
| `notify_recovery` | INTEGER | Send a "back to normal" message when the condition clears |
| `enabled` | INTEGER | |
| `created_at` | TEXT | |

Deleting a channel strips its id from every watch rule, the same as for `rules`.

## watch_state

Per (rule, phone) tripped state, so an alert fires on the transition rather than on every
heartbeat. Pruned when its rule or device is deleted.

| Column | Type | Notes |
|---|---|---|
| `rule_id`, `device` | INTEGER, TEXT | Composite key, upserted with `ON CONFLICT` |
| `tripped` | INTEGER | 1 while the condition holds |
| `value` | REAL | Last reading |
| `last_fired_ts` | REAL | Used by `repeat_minutes` |
| `updated_ts` | REAL | |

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
