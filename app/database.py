import json
import logging
import sqlite3
import time
from contextlib import contextmanager, suppress
from datetime import datetime, timezone
from typing import Iterator

from .categorize import CATEGORY_KEYS, CATEGORY_LABELS, classify
from .config import Settings
from .events import broker
from .otp import extract_otp

logger = logging.getLogger("sms_gateway")

HEARTBEAT_HISTORY_DAYS = 30


@contextmanager
def connect(settings: Settings) -> Iterator[sqlite3.Connection]:
    """Open a connection, commit on success, and always close it."""
    conn = sqlite3.connect(settings.db_path, timeout=10)
    conn.row_factory = sqlite3.Row
    try:
        yield conn
        conn.commit()
    finally:
        conn.close()


def _parse_json(raw: str, context: str):
    """Parse a JSON column; raise a clear error rather than an opaque JSONDecodeError if the
    stored row is corrupt. Own schema, so a failure here means disk corruption, not bad user input."""
    try:
        return json.loads(raw)
    except json.JSONDecodeError as error:
        raise RuntimeError(f"Unparseable JSON in {context}: {error}") from error


def _lastrowid(cursor: sqlite3.Cursor) -> int:
    """The row id an INSERT produced; sqlite3 types it as `int | None`."""
    row_id = cursor.lastrowid
    if row_id is None:
        raise RuntimeError("INSERT did not return a row id")
    return row_id


def _utc_text(ts: float | None = None) -> str:
    return datetime.fromtimestamp(ts or time.time(), timezone.utc).strftime("%Y-%m-%d %H:%M:%S UTC")


def init_db(settings: Settings) -> None:
    with connect(settings) as conn:
        conn.execute("PRAGMA journal_mode=WAL;")
        conn.execute("PRAGMA synchronous=NORMAL;")
        conn.execute("""
            CREATE TABLE IF NOT EXISTS messages (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                sender TEXT NOT NULL,
                message TEXT NOT NULL,
                device_timestamp INTEGER NOT NULL,
                received_at TEXT NOT NULL,
                client_ip TEXT
            )
        """)
        columns = {row["name"] for row in conn.execute("PRAGMA table_info(messages)").fetchall()}
        if "client_ip" not in columns:
            conn.execute("ALTER TABLE messages ADD COLUMN client_ip TEXT;")
        if "device_name" not in columns:
            conn.execute("ALTER TABLE messages ADD COLUMN device_name TEXT;")
        if "received_ts" not in columns:
            conn.execute("ALTER TABLE messages ADD COLUMN received_ts REAL;")
            conn.execute(
                "UPDATE messages SET received_ts = CAST(strftime('%s', substr(received_at, 1, 19)) AS REAL) "
                "WHERE received_ts IS NULL"
            )
        if "is_read" not in columns:
            conn.execute("ALTER TABLE messages ADD COLUMN is_read INTEGER NOT NULL DEFAULT 0;")
            # Messages archived before read-tracking existed shouldn't all show up as unread
            conn.execute("UPDATE messages SET is_read = 1")
        conn.execute("CREATE INDEX IF NOT EXISTS idx_messages_sender ON messages(sender)")
        conn.execute("CREATE INDEX IF NOT EXISTS idx_messages_received_ts ON messages(received_ts)")
        if "category" not in columns:
            conn.execute("ALTER TABLE messages ADD COLUMN category TEXT NOT NULL DEFAULT 'other';")
            conn.execute("ALTER TABLE messages ADD COLUMN category_source TEXT NOT NULL DEFAULT 'auto';")
            # Sort the existing archive with the built-in patterns so the filters work on old messages too
            conn.executemany(
                "UPDATE messages SET category = ? WHERE id = ?",
                [(classify(row["sender"], row["message"], extract_otp(row["message"])), row["id"])
                 for row in conn.execute("SELECT id, sender, message FROM messages").fetchall()],
            )
        conn.execute("CREATE INDEX IF NOT EXISTS idx_messages_category ON messages(category)")

        # One-time key migration: Important was split into important-otp / important-bank and
        # the old bank bucket was folded into important-bank. Old rows with the pre-split keys
        # are remapped (manual choices are kept, just moved to their new key), then every
        # auto-sorted row is re-classified with the new patterns so stale matches don't linger.
        old_keys = conn.execute(
            "SELECT DISTINCT category FROM messages WHERE category IN ('important', 'bank')"
        ).fetchall()
        if old_keys:
            conn.execute(
                "UPDATE messages SET category = CASE WHEN category = 'important' THEN 'important-otp' "
                "WHEN category = 'bank' THEN 'important-bank' END "
                "WHERE category IN ('important', 'bank')"
            )
            for row in conn.execute(
                "SELECT id, sender, message FROM messages WHERE category_source = 'auto'"
            ).fetchall():
                conn.execute(
                    "UPDATE messages SET category = ? WHERE id = ?",
                    (classify(row["sender"], row["message"], extract_otp(row["message"])), row["id"]),
                )

        conn.execute("""
            CREATE TABLE IF NOT EXISTS settings (
                name TEXT PRIMARY KEY,
                value TEXT NOT NULL
            )
        """)
        conn.execute("""
            CREATE TABLE IF NOT EXISTS logs (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                level TEXT NOT NULL,
                event TEXT NOT NULL,
                details TEXT NOT NULL,
                created_at TEXT NOT NULL
            )
        """)
        log_columns = {row["name"] for row in conn.execute("PRAGMA table_info(logs)").fetchall()}
        if "created_ts" not in log_columns:
            conn.execute("ALTER TABLE logs ADD COLUMN created_ts REAL;")
            conn.execute(
                "UPDATE logs SET created_ts = CAST(strftime('%s', substr(created_at, 1, 19)) AS REAL) "
                "WHERE created_ts IS NULL"
            )
        conn.execute("""
            CREATE TABLE IF NOT EXISTS devices (
                name TEXT PRIMARY KEY,
                payload TEXT NOT NULL,
                client_ip TEXT,
                cf_ray TEXT,
                first_seen REAL NOT NULL,
                last_seen REAL NOT NULL,
                offline_alerted INTEGER NOT NULL DEFAULT 0
            )
        """)
        conn.execute("""
            CREATE TABLE IF NOT EXISTS heartbeats (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                device_name TEXT NOT NULL,
                ts REAL NOT NULL,
                battery_level INTEGER,
                is_charging INTEGER,
                battery_temp_c REAL,
                latency_ms INTEGER,
                signal_status TEXT,
                service_enabled INTEGER
            )
        """)
        conn.execute("CREATE INDEX IF NOT EXISTS idx_heartbeats_device_ts ON heartbeats(device_name, ts)")
        conn.execute("""
            CREATE TABLE IF NOT EXISTS channels (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                name TEXT NOT NULL,
                type TEXT NOT NULL,
                config TEXT NOT NULL,
                enabled INTEGER NOT NULL DEFAULT 1,
                is_default INTEGER NOT NULL DEFAULT 1,
                alerts INTEGER NOT NULL DEFAULT 1,
                created_at TEXT NOT NULL
            )
        """)
        conn.execute("""
            CREATE TABLE IF NOT EXISTS rules (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                name TEXT NOT NULL,
                enabled INTEGER NOT NULL DEFAULT 1,
                position INTEGER NOT NULL DEFAULT 0,
                match_sender TEXT NOT NULL DEFAULT '',
                match_body TEXT NOT NULL DEFAULT '',
                match_device TEXT NOT NULL DEFAULT '',
                otp_only INTEGER NOT NULL DEFAULT 0,
                action TEXT NOT NULL DEFAULT 'forward',
                channel_ids TEXT NOT NULL DEFAULT '[]'
            )
        """)
        rule_columns = {row["name"] for row in conn.execute("PRAGMA table_info(rules)").fetchall()}
        if "match_category" not in rule_columns:
            conn.execute("ALTER TABLE rules ADD COLUMN match_category TEXT NOT NULL DEFAULT '';")
        for column in ("email_to_group_id", "email_cc_group_id", "email_bcc_group_id"):
            if column not in rule_columns:
                conn.execute(f"ALTER TABLE rules ADD COLUMN {column} INTEGER;")
        # Per-role group lists replace the single-group INTEGER columns (2026-12-12 design):
        # add the JSON columns, move any old reference into a one-element list, then drop the
        # old column. DROP COLUMN needs SQLite >= 3.35; on an exotic runtime the dead column
        # stays instead of failing startup, and _rule_row pops it defensively. Column names are
        # literals throughout — identifiers never go through string construction.
        if "email_to_group_ids" not in rule_columns:
            conn.execute("ALTER TABLE rules ADD COLUMN email_to_group_ids TEXT NOT NULL DEFAULT '[]'")
            if "email_to_group_id" in rule_columns:
                for row in conn.execute(
                    "SELECT id, email_to_group_id FROM rules WHERE email_to_group_id IS NOT NULL"
                ).fetchall():
                    conn.execute("UPDATE rules SET email_to_group_ids = ? WHERE id = ?",
                                 (json.dumps([row[1]]), row[0]))
                with suppress(sqlite3.OperationalError):
                    conn.execute("ALTER TABLE rules DROP COLUMN email_to_group_id")
        if "email_cc_group_ids" not in rule_columns:
            conn.execute("ALTER TABLE rules ADD COLUMN email_cc_group_ids TEXT NOT NULL DEFAULT '[]'")
            if "email_cc_group_id" in rule_columns:
                for row in conn.execute(
                    "SELECT id, email_cc_group_id FROM rules WHERE email_cc_group_id IS NOT NULL"
                ).fetchall():
                    conn.execute("UPDATE rules SET email_cc_group_ids = ? WHERE id = ?",
                                 (json.dumps([row[1]]), row[0]))
                with suppress(sqlite3.OperationalError):
                    conn.execute("ALTER TABLE rules DROP COLUMN email_cc_group_id")
        if "email_bcc_group_ids" not in rule_columns:
            conn.execute("ALTER TABLE rules ADD COLUMN email_bcc_group_ids TEXT NOT NULL DEFAULT '[]'")
            if "email_bcc_group_id" in rule_columns:
                for row in conn.execute(
                    "SELECT id, email_bcc_group_id FROM rules WHERE email_bcc_group_id IS NOT NULL"
                ).fetchall():
                    conn.execute("UPDATE rules SET email_bcc_group_ids = ? WHERE id = ?",
                                 (json.dumps([row[1]]), row[0]))
                with suppress(sqlite3.OperationalError):
                    conn.execute("ALTER TABLE rules DROP COLUMN email_bcc_group_id")
        conn.execute("""
            CREATE TABLE IF NOT EXISTS deliveries (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                message_id INTEGER NOT NULL,
                channel TEXT NOT NULL,
                status TEXT NOT NULL,
                error TEXT,
                created_at TEXT NOT NULL
            )
        """)
        conn.execute("CREATE INDEX IF NOT EXISTS idx_deliveries_message ON deliveries(message_id)")

        conn.execute("""
            CREATE TABLE IF NOT EXISTS category_rules (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                name TEXT NOT NULL,
                enabled INTEGER NOT NULL DEFAULT 1,
                position INTEGER NOT NULL DEFAULT 0,
                match_sender TEXT NOT NULL DEFAULT '',
                match_body TEXT NOT NULL DEFAULT '',
                category TEXT NOT NULL DEFAULT 'other',
                created_at TEXT NOT NULL
            )
        """)
        conn.execute("""
            CREATE TABLE IF NOT EXISTS watch_rules (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                name TEXT NOT NULL,
                device TEXT,
                metric TEXT NOT NULL,
                operator TEXT NOT NULL DEFAULT 'below',
                threshold REAL NOT NULL DEFAULT 0,
                require_not_charging INTEGER NOT NULL DEFAULT 0,
                channels TEXT NOT NULL DEFAULT '[]',
                repeat_minutes INTEGER NOT NULL DEFAULT 0,
                notify_recovery INTEGER NOT NULL DEFAULT 1,
                enabled INTEGER NOT NULL DEFAULT 1,
                created_at TEXT NOT NULL
            )
        """)
        conn.execute("""
            CREATE TABLE IF NOT EXISTS watch_state (
                rule_id INTEGER NOT NULL,
                device TEXT NOT NULL,
                tripped INTEGER NOT NULL DEFAULT 0,
                value REAL,
                last_fired_ts REAL,
                updated_ts REAL NOT NULL,
                PRIMARY KEY (rule_id, device)
            )
        """)
        conn.execute("""
            CREATE TABLE IF NOT EXISTS contacts (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                name TEXT NOT NULL,
                email TEXT NOT NULL,
                created_at TEXT NOT NULL
            )
        """)
        conn.execute("""
            CREATE TABLE IF NOT EXISTS contact_groups (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                name TEXT NOT NULL,
                created_at TEXT NOT NULL
            )
        """)
        conn.execute("""
            CREATE TABLE IF NOT EXISTS contact_group_members (
                group_id INTEGER NOT NULL,
                contact_id INTEGER NOT NULL,
                PRIMARY KEY (group_id, contact_id)
            )
        """)
    logger.info("Database initialized (WAL enabled).")


# ---------------------------------------------------------------- messages

MESSAGE_COLUMNS = "id, sender, message, device_timestamp, received_at, received_ts, client_ip, device_name, is_read, category, category_source"


def insert_message(
    settings: Settings,
    sender: str,
    message: str,
    timestamp: int,
    client_ip: str | None = None,
    device_name: str | None = None,
    category: str = "other",
    category_source: str = "auto",
) -> int:
    now = time.time()
    with connect(settings) as conn:
        cursor = conn.execute(
            "INSERT INTO messages (sender, message, device_timestamp, received_at, received_ts, client_ip, device_name, is_read, category, category_source) "
            "VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, ?)",
            (sender, message, timestamp, _utc_text(now), now, client_ip, device_name, category, category_source),
        )
        return _lastrowid(cursor)


def _message_filters(
    query: str | None = None,
    device: str | None = None,
    sender: str | None = None,
    unread: bool = False,
    category: str | None = None,
) -> tuple[str, list]:
    clauses, params = [], []
    if query:
        wildcard = f"%{query}%"
        clauses.append("(sender LIKE ? OR message LIKE ? OR device_name LIKE ?)")
        params += [wildcard, wildcard, wildcard]
    if device:
        clauses.append("device_name = ?")
        params.append(device)
    if sender:
        clauses.append("sender = ?")
        params.append(sender)
    if unread:
        clauses.append("is_read = 0")
    if category:
        clauses.append("category = ?")
        params.append(category)
    return (" WHERE " + " AND ".join(clauses)) if clauses else "", params


def find_messages(
    settings: Settings,
    query: str | None,
    limit: int,
    device: str | None = None,
    sender: str | None = None,
    unread: bool = False,
    before_id: int | None = None,
    category: str | None = None,
) -> list[dict]:
    where, params = _message_filters(query, device, sender, unread, category)
    if before_id:
        where += (" AND " if where else " WHERE ") + "id < ?"
        params.append(before_id)
    with connect(settings) as conn:
        rows = conn.execute(
            f"SELECT {MESSAGE_COLUMNS} FROM messages{where} ORDER BY id DESC LIMIT ?",
            (*params, limit),
        ).fetchall()
        messages = [dict(row) for row in rows]
        if messages:
            ids = [m["id"] for m in messages]
            placeholders = ",".join("?" * len(ids))
            deliveries: dict[int, list[dict]] = {}
            for row in conn.execute(
                f"SELECT message_id, channel, status, error, created_at FROM deliveries "
                f"WHERE message_id IN ({placeholders}) ORDER BY id",
                ids,
            ):
                deliveries.setdefault(row["message_id"], []).append(
                    {"channel": row["channel"], "status": row["status"], "error": row["error"], "created_at": row["created_at"]}
                )
            for m in messages:
                m["is_read"] = bool(m["is_read"])
                m["deliveries"] = deliveries.get(m["id"], [])
    return messages


def iter_messages_for_export(
    settings: Settings, query: str | None, device: str | None, sender: str | None, category: str | None = None
) -> Iterator[dict]:
    """Yield matching messages one row at a time. A multi-year archive can be hundreds of megabytes,
    so the CSV export streams these rows instead of building a list of them in memory."""
    where, params = _message_filters(query, device, sender, category=category)
    with connect(settings) as conn:
        cursor = conn.execute(f"SELECT {MESSAGE_COLUMNS} FROM messages{where} ORDER BY id DESC", params)
        for row in cursor:
            yield dict(row)


def get_message(settings: Settings, message_id: int) -> dict | None:
    with connect(settings) as conn:
        row = conn.execute(f"SELECT {MESSAGE_COLUMNS} FROM messages WHERE id = ?", (message_id,)).fetchone()
    return dict(row) if row else None


def find_conversations(settings: Settings, device: str | None = None, query: str | None = None, limit: int = 200) -> list[dict]:
    where, params = _message_filters(query, device)
    with connect(settings) as conn:
        rows = conn.execute(
            f"""
            SELECT sender, COUNT(*) AS count, SUM(CASE WHEN is_read = 0 THEN 1 ELSE 0 END) AS unread,
                   MAX(id) AS last_id
            FROM messages{where}
            GROUP BY sender ORDER BY last_id DESC LIMIT ?
            """,
            (*params, limit),
        ).fetchall()
        conversations = [dict(row) for row in rows]
        if conversations:
            ids = [c["last_id"] for c in conversations]
            placeholders = ",".join("?" * len(ids))
            last = {
                row["id"]: row
                for row in conn.execute(
                    f"SELECT id, message, received_at, received_ts, device_name FROM messages WHERE id IN ({placeholders})", ids
                )
            }
            for c in conversations:
                row = last.get(c["last_id"])
                c["last_message"] = row["message"] if row else ""
                c["last_received_at"] = row["received_at"] if row else None
                c["last_received_ts"] = row["received_ts"] if row else None
                c["last_device"] = row["device_name"] if row else None
    return conversations


def update_messages(settings: Settings, action: str, ids: list[int] | None = None, sender: str | None = None, all_messages: bool = False, max_rows: int | None = None, category: str | None = None) -> int:
    if ids:
        placeholders = ",".join("?" * len(ids))
        where, params = f" WHERE id IN ({placeholders})", list(ids)
    elif sender:
        where, params = " WHERE sender = ?", [sender]
    elif all_messages:
        where, params = "", []
    else:
        return 0
    # A sender match is unbounded, so cap how many rows a single delete may touch (ids are already
    # bounded upstream). Read the matching ids first so deliveries are deleted for exactly the rows removed.
    with connect(settings) as conn:
        if action == "delete":
            select_limit = f" LIMIT {int(max_rows)}" if max_rows else ""
            rows = [r[0] for r in conn.execute(f"SELECT id FROM messages{where}{select_limit}", params).fetchall()]
            if not rows:
                return 0
            placeholders = ",".join("?" * len(rows))
            conn.execute(f"DELETE FROM deliveries WHERE message_id IN ({placeholders})", rows)
            cursor = conn.execute(f"DELETE FROM messages WHERE id IN ({placeholders})", rows)
            return cursor.rowcount
        if action == "category":
            cursor = conn.execute(f"UPDATE messages SET category = ?, category_source = 'manual'{where}", [category, *params])
            return cursor.rowcount
        cursor = conn.execute(f"UPDATE messages SET is_read = ?{where}", [1 if action == "read" else 0, *params])
        return cursor.rowcount


def record_delivery(settings: Settings, message_id: int, channel: str, ok: bool, error: str | None = None) -> str:
    # Returns the stored timestamp so the live event carries the same time the row got: the
    # attempt history sorts by it, and the browser's clock would not agree with the server's.
    created_at = _utc_text()
    with connect(settings) as conn:
        conn.execute(
            "INSERT INTO deliveries (message_id, channel, status, error, created_at) VALUES (?, ?, ?, ?, ?)",
            (message_id, channel, "sent" if ok else "failed", error, created_at),
        )
    return created_at


def message_stats(settings: Settings, tz_offset_minutes: int = 0, days: int = 14) -> dict:
    now = time.time()
    offset = tz_offset_minutes * 60
    # Start of the local day `days - 1` days ago, expressed in UTC seconds
    local_midnight = (now + offset) // 86400 * 86400 - offset
    start = local_midnight - (days - 1) * 86400
    with connect(settings) as conn:
        total = conn.execute("SELECT COUNT(*) FROM messages").fetchone()[0]
        unread = conn.execute("SELECT COUNT(*) FROM messages WHERE is_read = 0").fetchone()[0]
        today = conn.execute("SELECT COUNT(*) FROM messages WHERE received_ts >= ?", (local_midnight,)).fetchone()[0]
        per_day_rows = conn.execute(
            "SELECT CAST((received_ts - ?) / 86400 AS INTEGER) AS bucket, COUNT(*) AS count FROM messages "
            "WHERE received_ts >= ? GROUP BY bucket",
            (start, start),
        ).fetchall()
        per_device_rows = conn.execute(
            "SELECT COALESCE(device_name, '') AS device, COUNT(*) AS count FROM messages "
            "WHERE received_ts >= ? GROUP BY device ORDER BY count DESC",
            (start,),
        ).fetchall()
        failed = conn.execute(
            "SELECT COUNT(*) FROM deliveries WHERE status = 'failed' AND created_at >= ?",
            (_utc_text(local_midnight),),
        ).fetchone()[0]
        category_rows = conn.execute("SELECT category, COUNT(*) AS count FROM messages GROUP BY category").fetchall()
    counts = {row["bucket"]: row["count"] for row in per_day_rows}
    by_category = {row["category"]: row["count"] for row in category_rows}
    per_day = []
    for i in range(days):
        day_start = start + i * 86400
        per_day.append({
            "day": datetime.fromtimestamp(day_start + offset, timezone.utc).strftime("%Y-%m-%d"),
            "count": counts.get(i, 0),
        })
    return {
        "total": total,
        "unread": unread,
        "today": today,
        "failed_deliveries_today": failed,
        "per_day": per_day,
        "per_device": [{"device": row["device"] or None, "count": row["count"]} for row in per_device_rows],
        "per_category": [{"key": key, "label": CATEGORY_LABELS[key], "count": by_category.get(key, 0)} for key in CATEGORY_KEYS],
    }


def category_counts(settings: Settings) -> list[dict]:
    with connect(settings) as conn:
        rows = conn.execute("SELECT category, COUNT(*) AS count FROM messages GROUP BY category").fetchall()
    counts = {row["category"]: row["count"] for row in rows}
    return [{"key": key, "label": CATEGORY_LABELS[key], "count": counts.get(key, 0)} for key in CATEGORY_KEYS]


# ---------------------------------------------------------------- logs

def record_log(settings: Settings, level: str, event: str, details: str = "") -> None:
    now = time.time()
    with connect(settings) as conn:
        conn.execute(
            "INSERT INTO logs (level, event, details, created_at, created_ts) VALUES (?, ?, ?, ?, ?)",
            (level, event, details, _utc_text(now), now),
        )
        log_id = conn.execute("SELECT last_insert_rowid()").fetchone()[0]
    broker.publish("log", {"id": log_id, "level": level, "event": event, "details": details,
                           "created_at": _utc_text(now), "created_ts": now})


def find_logs(settings: Settings, limit: int, level: str | None = None, query: str | None = None) -> list[dict]:
    clauses, params = [], []
    if level:
        clauses.append("level = ?")
        params.append(level.upper())
    if query:
        clauses.append("(event LIKE ? OR details LIKE ?)")
        params += [f"%{query}%", f"%{query}%"]
    where = (" WHERE " + " AND ".join(clauses)) if clauses else ""
    with connect(settings) as conn:
        rows = conn.execute(
            f"SELECT id, level, event, details, created_at, created_ts FROM logs{where} ORDER BY id DESC LIMIT ?",
            (*params, limit),
        ).fetchall()
    return [dict(row) for row in rows]


# ---------------------------------------------------------------- devices

def upsert_device(settings: Settings, name: str, payload: dict, client_ip: str, cf_ray: str) -> bool:
    """Store the latest heartbeat. Returns True if the device had been flagged offline."""
    now = time.time()
    with connect(settings) as conn:
        row = conn.execute("SELECT offline_alerted FROM devices WHERE name = ?", (name,)).fetchone()
        was_offline = bool(row and row["offline_alerted"])
        conn.execute(
            """
            INSERT INTO devices (name, payload, client_ip, cf_ray, first_seen, last_seen, offline_alerted)
            VALUES (?, ?, ?, ?, ?, ?, 0)
            ON CONFLICT(name) DO UPDATE SET payload = excluded.payload, client_ip = excluded.client_ip,
                cf_ray = excluded.cf_ray, last_seen = excluded.last_seen, offline_alerted = 0
            """,
            (name, json.dumps(payload), client_ip, cf_ray, now, now),
        )
        conn.execute(
            "INSERT INTO heartbeats (device_name, ts, battery_level, is_charging, battery_temp_c, latency_ms, signal_status, service_enabled) "
            "VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
            (
                name, now, payload.get("battery_level"), int(bool(payload.get("is_charging"))),
                payload.get("battery_temp_c"), payload.get("latency_ms"), payload.get("signal_status"),
                int(bool(payload.get("service_enabled", True))),
            ),
        )
    return was_offline


def list_devices(settings: Settings) -> list[dict]:
    with connect(settings) as conn:
        rows = conn.execute(
            "SELECT name, payload, client_ip, cf_ray, first_seen, last_seen, offline_alerted FROM devices ORDER BY last_seen DESC"
        ).fetchall()
    devices = []
    for row in rows:
        item = dict(row)
        item["payload"] = _parse_json(item["payload"], f"devices.payload ({item['name']})")
        devices.append(item)
    return devices


def mark_device_offline_alerted(settings: Settings, name: str) -> None:
    with connect(settings) as conn:
        conn.execute("UPDATE devices SET offline_alerted = 1 WHERE name = ?", (name,))


def delete_device(settings: Settings, name: str) -> bool:
    with connect(settings) as conn:
        cursor = conn.execute("DELETE FROM devices WHERE name = ?", (name,))
        conn.execute("DELETE FROM heartbeats WHERE device_name = ?", (name,))
        conn.execute("DELETE FROM watch_state WHERE device = ?", (name,))
        return cursor.rowcount > 0


def device_history(settings: Settings, name: str, hours: int) -> list[dict]:
    since = time.time() - hours * 3600
    with connect(settings) as conn:
        rows = conn.execute(
            "SELECT ts, battery_level, is_charging, battery_temp_c, latency_ms, signal_status, service_enabled "
            "FROM heartbeats WHERE device_name = ? AND ts >= ? ORDER BY ts",
            (name, since),
        ).fetchall()
    return [dict(row) for row in rows]


# ---------------------------------------------------------------- channels & rules

def _channel_row(row: sqlite3.Row) -> dict:
    item = dict(row)
    item["config"] = _parse_json(item["config"], "channels.config")
    for key in ("enabled", "is_default", "alerts"):
        item[key] = bool(item[key])
    return item


def list_channels(settings: Settings) -> list[dict]:
    with connect(settings) as conn:
        rows = conn.execute("SELECT * FROM channels ORDER BY id").fetchall()
    return [_channel_row(row) for row in rows]


def get_channel(settings: Settings, channel_id: int) -> dict | None:
    with connect(settings) as conn:
        row = conn.execute("SELECT * FROM channels WHERE id = ?", (channel_id,)).fetchone()
    return _channel_row(row) if row else None


def save_channel(settings: Settings, data: dict, channel_id: int | None = None) -> int:
    values = (
        data["name"], data["type"], json.dumps(data["config"]),
        int(data["enabled"]), int(data["is_default"]), int(data["alerts"]),
    )
    with connect(settings) as conn:
        if channel_id is None:
            cursor = conn.execute(
                "INSERT INTO channels (name, type, config, enabled, is_default, alerts, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
                (*values, _utc_text()),
            )
            return _lastrowid(cursor)
        conn.execute(
            "UPDATE channels SET name = ?, type = ?, config = ?, enabled = ?, is_default = ?, alerts = ? WHERE id = ?",
            (*values, channel_id),
        )
        return channel_id


def delete_channel(settings: Settings, channel_id: int) -> bool:
    with connect(settings) as conn:
        cursor = conn.execute("DELETE FROM channels WHERE id = ?", (channel_id,))
        # Drop the channel from any rule that referenced it
        for row in conn.execute("SELECT id, channel_ids FROM rules").fetchall():
            ids = [c for c in _parse_json(row["channel_ids"], "rules.channel_ids") if c != str(channel_id)]
            conn.execute("UPDATE rules SET channel_ids = ? WHERE id = ?", (json.dumps(ids), row["id"]))
        for row in conn.execute("SELECT id, channels FROM watch_rules").fetchall():
            ids = [c for c in _parse_json(row["channels"], "watch_rules.channels") if c != str(channel_id)]
            conn.execute("UPDATE watch_rules SET channels = ? WHERE id = ?", (json.dumps(ids), row["id"]))
        return cursor.rowcount > 0


def _rule_row(row: sqlite3.Row) -> dict:
    item = dict(row)
    item["channel_ids"] = _parse_json(item["channel_ids"], "rules.channel_ids")
    for key in ("email_to_group_ids", "email_cc_group_ids", "email_bcc_group_ids"):
        if key in item:
            item[key] = _parse_json(item[key], f"rules.{key}")
    # If the schema upgrade could not DROP the single-group columns (SQLite < 3.35) they linger
    # as dead ints; never surface them next to the lists.
    for key in ("email_to_group_id", "email_cc_group_id", "email_bcc_group_id"):
        item.pop(key, None)
    item["enabled"] = bool(item["enabled"])
    item["otp_only"] = bool(item["otp_only"])
    return item


def list_rules(settings: Settings) -> list[dict]:
    with connect(settings) as conn:
        rows = conn.execute("SELECT * FROM rules ORDER BY position, id").fetchall()
    return [_rule_row(row) for row in rows]


def save_rule(settings: Settings, data: dict, rule_id: int | None = None) -> int:
    values = (
        data["name"], int(data["enabled"]), data["match_sender"], data["match_body"], data["match_device"],
        int(data["otp_only"]), data["action"], json.dumps(data["channel_ids"]), data.get("match_category", ""),
        json.dumps(data.get("email_to_group_ids") or []), json.dumps(data.get("email_cc_group_ids") or []),
        json.dumps(data.get("email_bcc_group_ids") or []),
    )
    with connect(settings) as conn:
        if rule_id is None:
            position = conn.execute("SELECT COALESCE(MAX(position), 0) + 1 FROM rules").fetchone()[0]
            cursor = conn.execute(
                "INSERT INTO rules (name, enabled, match_sender, match_body, match_device, otp_only, action, channel_ids, match_category, email_to_group_ids, email_cc_group_ids, email_bcc_group_ids, position) "
                "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                (*values, position),
            )
            return _lastrowid(cursor)
        conn.execute(
            "UPDATE rules SET name = ?, enabled = ?, match_sender = ?, match_body = ?, match_device = ?, otp_only = ?, "
            "action = ?, channel_ids = ?, match_category = ?, email_to_group_ids = ?, email_cc_group_ids = ?, email_bcc_group_ids = ? WHERE id = ?",
            (*values, rule_id),
        )
        return rule_id


def delete_rule(settings: Settings, rule_id: int) -> bool:
    with connect(settings) as conn:
        return conn.execute("DELETE FROM rules WHERE id = ?", (rule_id,)).rowcount > 0


def reorder_rules(settings: Settings, ids: list[int]) -> None:
    with connect(settings) as conn:
        for position, rule_id in enumerate(ids, start=1):
            conn.execute("UPDATE rules SET position = ? WHERE id = ?", (position, rule_id))


# ---------------------------------------------------------------- sorting (category) rules

def _category_rule_row(row: sqlite3.Row) -> dict:
    item = dict(row)
    item["enabled"] = bool(item["enabled"])
    return item


def list_category_rules(settings: Settings) -> list[dict]:
    with connect(settings) as conn:
        rows = conn.execute("SELECT * FROM category_rules ORDER BY position, id").fetchall()
    return [_category_rule_row(row) for row in rows]


def save_category_rule(settings: Settings, data: dict, rule_id: int | None = None) -> int:
    values = (data["name"], int(data["enabled"]), data["match_sender"], data["match_body"], data["category"])
    with connect(settings) as conn:
        if rule_id is None:
            position = conn.execute("SELECT COALESCE(MAX(position), 0) + 1 FROM category_rules").fetchone()[0]
            cursor = conn.execute(
                "INSERT INTO category_rules (name, enabled, match_sender, match_body, category, position, created_at) "
                "VALUES (?, ?, ?, ?, ?, ?, ?)",
                (*values, position, _utc_text()),
            )
            return _lastrowid(cursor)
        conn.execute(
            "UPDATE category_rules SET name = ?, enabled = ?, match_sender = ?, match_body = ?, category = ? WHERE id = ?",
            (*values, rule_id),
        )
        return rule_id


def delete_category_rule(settings: Settings, rule_id: int) -> bool:
    with connect(settings) as conn:
        return conn.execute("DELETE FROM category_rules WHERE id = ?", (rule_id,)).rowcount > 0


# ---------------------------------------------------------------- contacts and groups


def _contact_row(row: sqlite3.Row) -> dict:
    return {"id": row["id"], "name": row["name"], "email": row["email"]}


def _contact_group_row(row: sqlite3.Row, member_count: int | None = None, members: list[dict] | None = None) -> dict:
    item = {"id": row["id"], "name": row["name"], "created_at": row["created_at"]}
    if member_count is not None:
        item["member_count"] = member_count
    if members is not None:
        item["members"] = members
    return item


def list_contacts(settings: Settings) -> list[dict]:
    with connect(settings) as conn:
        rows = conn.execute("SELECT id, name, email FROM contacts ORDER BY name COLLATE NOCASE, id").fetchall()
    return [_contact_row(row) for row in rows]


def get_contact(settings: Settings, contact_id: int) -> dict | None:
    with connect(settings) as conn:
        row = conn.execute("SELECT id, name, email FROM contacts WHERE id = ?", (contact_id,)).fetchone()
    return _contact_row(row) if row else None


def save_contact(settings: Settings, data: dict, contact_id: int | None = None) -> int:
    values = (data["name"], data["email"])
    with connect(settings) as conn:
        if contact_id is None:
            cursor = conn.execute(
                "INSERT INTO contacts (name, email, created_at) VALUES (?, ?, ?)",
                (*values, _utc_text()),
            )
            return _lastrowid(cursor)
        conn.execute("UPDATE contacts SET name = ?, email = ? WHERE id = ?", (*values, contact_id))
        return contact_id


def delete_contact(settings: Settings, contact_id: int) -> bool:
    with connect(settings) as conn:
        conn.execute("DELETE FROM contact_group_members WHERE contact_id = ?", (contact_id,))
        return conn.execute("DELETE FROM contacts WHERE id = ?", (contact_id,)).rowcount > 0


def list_contact_groups(settings: Settings) -> list[dict]:
    """Every group with its member count and members.

    Members ride along so the Rules screen can show who a rule's group actually delivers to in
    the same round trip that loads the groups — a second per-group fetch would open a window in
    which the flow redraws with half the data (the SSE device handler re-renders on its own).
    """
    with connect(settings) as conn:
        rows = conn.execute("SELECT id, name, created_at FROM contact_groups ORDER BY name COLLATE NOCASE, id").fetchall()
        counts = conn.execute(
            "SELECT group_id, COUNT(*) AS n FROM contact_group_members GROUP BY group_id"
        ).fetchall()
        member_rows = conn.execute(
            "SELECT m.group_id AS group_id, c.id, c.name, c.email FROM contacts c "
            "JOIN contact_group_members m ON m.contact_id = c.id "
            "ORDER BY c.name COLLATE NOCASE, c.id"
        ).fetchall()
    by_id = {row["group_id"]: row["n"] for row in counts}
    members_by_group: dict[int, list[dict]] = {}
    for member in member_rows:
        members_by_group.setdefault(member["group_id"], []).append(_contact_row(member))
    return [
        _contact_group_row(row, member_count=by_id.get(row["id"], 0),
                           members=members_by_group.get(row["id"], []))
        for row in rows
    ]


def get_contact_group(settings: Settings, group_id: int) -> dict | None:
    with connect(settings) as conn:
        row = conn.execute("SELECT id, name, created_at FROM contact_groups WHERE id = ?", (group_id,)).fetchone()
        if row is None:
            return None
        member_rows = conn.execute(
            "SELECT c.id, c.name, c.email FROM contacts c "
            "JOIN contact_group_members m ON m.contact_id = c.id "
            "WHERE m.group_id = ? ORDER BY c.name COLLATE NOCASE, c.id",
            (group_id,),
        ).fetchall()
    return _contact_group_row(row, members=[_contact_row(m) for m in member_rows])


def contacts_in_group(settings: Settings, group_id: int) -> list[dict]:
    with connect(settings) as conn:
        rows = conn.execute(
            "SELECT c.id, c.name, c.email FROM contacts c "
            "JOIN contact_group_members m ON m.contact_id = c.id "
            "WHERE m.group_id = ? ORDER BY c.id",
            (group_id,),
        ).fetchall()
    return [_contact_row(row) for row in rows]


def save_contact_group(settings: Settings, data: dict, group_id: int | None = None) -> int:
    with connect(settings) as conn:
        if group_id is None:
            cursor = conn.execute(
                "INSERT INTO contact_groups (name, created_at) VALUES (?, ?)",
                (data["name"], _utc_text()),
            )
            group_id = _lastrowid(cursor)
        else:
            conn.execute("UPDATE contact_groups SET name = ? WHERE id = ?", (data["name"], group_id))
        conn.execute("DELETE FROM contact_group_members WHERE group_id = ?", (group_id,))
        conn.executemany(
            "INSERT OR IGNORE INTO contact_group_members (group_id, contact_id) VALUES (?, ?)",
            [(group_id, cid) for cid in data.get("member_ids", [])],
        )
        return group_id


def delete_contact_group(settings: Settings, group_id: int) -> bool:
    with connect(settings) as conn:
        conn.execute("DELETE FROM contact_group_members WHERE group_id = ?", (group_id,))
        # Drop the group from every rule's role lists — rules fall back to the channel's own
        # recipients. Same rewrite shape as delete_channel's channel_ids cleanup; every column
        # name is a literal and every value stays parameterized.
        try:
            rows = conn.execute(
                "SELECT id, email_to_group_ids, email_cc_group_ids, email_bcc_group_ids FROM rules"
            ).fetchall()
            for row in rows:
                kept = [
                    [i for i in _parse_json(row["email_to_group_ids"], "rules.email_to_group_ids") if i != group_id],
                    [i for i in _parse_json(row["email_cc_group_ids"], "rules.email_cc_group_ids") if i != group_id],
                    [i for i in _parse_json(row["email_bcc_group_ids"], "rules.email_bcc_group_ids") if i != group_id],
                ]
                original = [
                    _parse_json(row["email_to_group_ids"], "rules.email_to_group_ids"),
                    _parse_json(row["email_cc_group_ids"], "rules.email_cc_group_ids"),
                    _parse_json(row["email_bcc_group_ids"], "rules.email_bcc_group_ids"),
                ]
                if kept != original:
                    conn.execute(
                        "UPDATE rules SET email_to_group_ids = ?, email_cc_group_ids = ?, email_bcc_group_ids = ? WHERE id = ?",
                        (json.dumps(kept[0]), json.dumps(kept[1]), json.dumps(kept[2]), row["id"]),
                    )
        except sqlite3.OperationalError:
            # Rules table predates the email-group columns (schema migration runs at startup; a
            # direct helper call after init_db always has the columns).
            pass
        return conn.execute("DELETE FROM contact_groups WHERE id = ?", (group_id,)).rowcount > 0


# ---------------------------------------------------------------- phone watch rules

def _watch_row(row: sqlite3.Row) -> dict:
    item = dict(row)
    item["channels"] = _parse_json(item["channels"], "watch_rules.channels")
    item["enabled"] = bool(item["enabled"])
    item["require_not_charging"] = bool(item["require_not_charging"])
    item["notify_recovery"] = bool(item["notify_recovery"])
    return item


def list_watch_rules(settings: Settings) -> list[dict]:
    with connect(settings) as conn:
        rows = conn.execute("SELECT * FROM watch_rules ORDER BY id").fetchall()
        states = conn.execute("SELECT rule_id, device, tripped, value, last_fired_ts, updated_ts FROM watch_state").fetchall()
    rules = [_watch_row(row) for row in rows]
    by_rule: dict[int, list[dict]] = {}
    for row in states:
        by_rule.setdefault(row["rule_id"], []).append(dict(row))
    for rule in rules:
        rule["states"] = sorted(by_rule.get(rule["id"], []), key=lambda s: (s["device"] or ""))
    return rules


def get_watch_rule(settings: Settings, rule_id: int) -> dict | None:
    with connect(settings) as conn:
        row = conn.execute("SELECT * FROM watch_rules WHERE id = ?", (rule_id,)).fetchone()
    return _watch_row(row) if row else None


def save_watch_rule(settings: Settings, data: dict, rule_id: int | None = None) -> int:
    values = (
        data["name"], data.get("device") or None, data["metric"], data["operator"], float(data["threshold"]),
        int(data.get("require_not_charging", False)), json.dumps(data.get("channels", [])),
        int(data.get("repeat_minutes", 0)), int(data.get("notify_recovery", True)), int(data["enabled"]),
    )
    with connect(settings) as conn:
        if rule_id is None:
            cursor = conn.execute(
                "INSERT INTO watch_rules (name, device, metric, operator, threshold, require_not_charging, channels, "
                "repeat_minutes, notify_recovery, enabled, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                (*values, _utc_text()),
            )
            return _lastrowid(cursor)
        conn.execute(
            "UPDATE watch_rules SET name = ?, device = ?, metric = ?, operator = ?, threshold = ?, require_not_charging = ?, "
            "channels = ?, repeat_minutes = ?, notify_recovery = ?, enabled = ? WHERE id = ?",
            (*values, rule_id),
        )
        # The condition may have changed, so forget the old tripped state and re-check on the next heartbeat
        conn.execute("DELETE FROM watch_state WHERE rule_id = ?", (rule_id,))
        return rule_id


def delete_watch_rule(settings: Settings, rule_id: int) -> bool:
    with connect(settings) as conn:
        cursor = conn.execute("DELETE FROM watch_rules WHERE id = ?", (rule_id,))
        conn.execute("DELETE FROM watch_state WHERE rule_id = ?", (rule_id,))
        return cursor.rowcount > 0


def set_watch_states(settings: Settings, updates: list[tuple[int, str, bool, float | None, float | None]]) -> None:
    """Record tripped state for several rules in one transaction (a heartbeat touches them all)."""
    if not updates:
        return
    now = time.time()
    with connect(settings) as conn:
        conn.executemany(
            "INSERT INTO watch_state (rule_id, device, tripped, value, last_fired_ts, updated_ts) VALUES (?, ?, ?, ?, ?, ?) "
            "ON CONFLICT(rule_id, device) DO UPDATE SET tripped = excluded.tripped, value = excluded.value, "
            "last_fired_ts = excluded.last_fired_ts, updated_ts = excluded.updated_ts",
            [(rule_id, device, int(tripped), value, fired_ts, now) for rule_id, device, tripped, value, fired_ts in updates],
        )


# ---------------------------------------------------------------- retention

def purge_old_data(settings: Settings) -> dict[str, int]:
    now = time.time()
    removed = {"messages": 0, "logs": 0, "heartbeats": 0}
    with connect(settings) as conn:
        if settings.retention_days > 0:
            cutoff = now - settings.retention_days * 86400
            conn.execute(
                "DELETE FROM deliveries WHERE message_id IN (SELECT id FROM messages WHERE received_ts < ?)", (cutoff,)
            )
            removed["messages"] = conn.execute("DELETE FROM messages WHERE received_ts < ?", (cutoff,)).rowcount
        removed["logs"] = conn.execute(
            "DELETE FROM logs WHERE created_ts < ?", (now - settings.log_retention_days * 86400,)
        ).rowcount
        removed["heartbeats"] = conn.execute(
            "DELETE FROM heartbeats WHERE ts < ?", (now - HEARTBEAT_HISTORY_DAYS * 86400,)
        ).rowcount
    return removed
