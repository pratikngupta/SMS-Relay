import json
import logging
import sqlite3
import time
from contextlib import contextmanager
from datetime import datetime, timezone
from typing import Iterator

from .config import Settings
from .events import broker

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
    logger.info("Database initialized (WAL enabled).")


# ---------------------------------------------------------------- messages

MESSAGE_COLUMNS = "id, sender, message, device_timestamp, received_at, received_ts, client_ip, device_name, is_read"


def insert_message(
    settings: Settings,
    sender: str,
    message: str,
    timestamp: int,
    client_ip: str | None = None,
    device_name: str | None = None,
) -> int:
    now = time.time()
    with connect(settings) as conn:
        cursor = conn.execute(
            "INSERT INTO messages (sender, message, device_timestamp, received_at, received_ts, client_ip, device_name, is_read) "
            "VALUES (?, ?, ?, ?, ?, ?, ?, 0)",
            (sender, message, timestamp, _utc_text(now), now, client_ip, device_name),
        )
        return cursor.lastrowid


def _message_filters(
    query: str | None = None,
    device: str | None = None,
    sender: str | None = None,
    unread: bool = False,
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
    return (" WHERE " + " AND ".join(clauses)) if clauses else "", params


def find_messages(
    settings: Settings,
    query: str | None,
    limit: int,
    device: str | None = None,
    sender: str | None = None,
    unread: bool = False,
    before_id: int | None = None,
) -> list[dict]:
    where, params = _message_filters(query, device, sender, unread)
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


def iter_messages_for_export(settings: Settings, query: str | None, device: str | None, sender: str | None) -> list[dict]:
    where, params = _message_filters(query, device, sender)
    with connect(settings) as conn:
        rows = conn.execute(f"SELECT {MESSAGE_COLUMNS} FROM messages{where} ORDER BY id DESC", params).fetchall()
    return [dict(row) for row in rows]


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


def update_messages(settings: Settings, action: str, ids: list[int] | None = None, sender: str | None = None, all_messages: bool = False, max_rows: int | None = None) -> int:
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
        cursor = conn.execute(f"UPDATE messages SET is_read = ?{where}", [1 if action == "read" else 0, *params])
        return cursor.rowcount


def record_delivery(settings: Settings, message_id: int, channel: str, ok: bool, error: str | None = None) -> None:
    with connect(settings) as conn:
        conn.execute(
            "INSERT INTO deliveries (message_id, channel, status, error, created_at) VALUES (?, ?, ?, ?, ?)",
            (message_id, channel, "sent" if ok else "failed", error, _utc_text()),
        )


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
    counts = {row["bucket"]: row["count"] for row in per_day_rows}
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
    }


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
        item["payload"] = json.loads(item["payload"])
        devices.append(item)
    return devices


def mark_device_offline_alerted(settings: Settings, name: str) -> None:
    with connect(settings) as conn:
        conn.execute("UPDATE devices SET offline_alerted = 1 WHERE name = ?", (name,))


def delete_device(settings: Settings, name: str) -> bool:
    with connect(settings) as conn:
        cursor = conn.execute("DELETE FROM devices WHERE name = ?", (name,))
        conn.execute("DELETE FROM heartbeats WHERE device_name = ?", (name,))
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
    item["config"] = json.loads(item["config"])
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
            return cursor.lastrowid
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
            ids = [c for c in json.loads(row["channel_ids"]) if c != str(channel_id)]
            conn.execute("UPDATE rules SET channel_ids = ? WHERE id = ?", (json.dumps(ids), row["id"]))
        return cursor.rowcount > 0


def _rule_row(row: sqlite3.Row) -> dict:
    item = dict(row)
    item["channel_ids"] = json.loads(item["channel_ids"])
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
        int(data["otp_only"]), data["action"], json.dumps(data["channel_ids"]),
    )
    with connect(settings) as conn:
        if rule_id is None:
            position = conn.execute("SELECT COALESCE(MAX(position), 0) + 1 FROM rules").fetchone()[0]
            cursor = conn.execute(
                "INSERT INTO rules (name, enabled, match_sender, match_body, match_device, otp_only, action, channel_ids, position) "
                "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
                (*values, position),
            )
            return cursor.lastrowid
        conn.execute(
            "UPDATE rules SET name = ?, enabled = ?, match_sender = ?, match_body = ?, match_device = ?, otp_only = ?, "
            "action = ?, channel_ids = ? WHERE id = ?",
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
