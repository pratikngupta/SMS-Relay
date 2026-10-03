import logging
import sqlite3
from datetime import datetime, timezone

from .config import Settings

logger = logging.getLogger("sms_gateway")


def get_connection(settings: Settings) -> sqlite3.Connection:
    conn = sqlite3.connect(settings.db_path, check_same_thread=False)
    conn.row_factory = sqlite3.Row
    return conn


def init_db(settings: Settings) -> None:
    with get_connection(settings) as conn:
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
        columns = [row["name"] for row in conn.execute("PRAGMA table_info(messages)").fetchall()]
        if "client_ip" not in columns:
            conn.execute("ALTER TABLE messages ADD COLUMN client_ip TEXT;")
        if "device_name" not in columns:
            conn.execute("ALTER TABLE messages ADD COLUMN device_name TEXT;")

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
        conn.commit()
    logger.info("Database initialized (WAL enabled).")


def insert_message(
    settings: Settings,
    sender: str,
    message: str,
    timestamp: int,
    client_ip: str | None = None,
    device_name: str | None = None,
) -> int:
    received_at = datetime.now(timezone.utc).strftime("%Y-%m-%d %H:%M:%S UTC")
    with get_connection(settings) as conn:
        cursor = conn.execute(
            "INSERT INTO messages (sender, message, device_timestamp, received_at, client_ip, device_name) VALUES (?, ?, ?, ?, ?, ?)",
            (sender, message, timestamp, received_at, client_ip, device_name),
        )
        conn.commit()
        return cursor.lastrowid


def find_messages(settings: Settings, query: str | None, limit: int) -> list[dict]:
    with get_connection(settings) as conn:
        wildcard = f"%{query}%" if query else None
        if wildcard:
            rows = conn.execute(
                "SELECT id, sender, message, received_at, client_ip, device_name FROM messages "
                "WHERE sender LIKE ? OR message LIKE ? OR device_name LIKE ? ORDER BY id DESC LIMIT ?",
                (wildcard, wildcard, wildcard, limit),
            ).fetchall()
        else:
            rows = conn.execute(
                "SELECT id, sender, message, received_at, client_ip, device_name FROM messages ORDER BY id DESC LIMIT ?",
                (limit,),
            ).fetchall()
    return [dict(row) for row in rows]


def record_log(settings: Settings, level: str, event: str, details: str = "") -> None:
    created_at = datetime.now(timezone.utc).strftime("%Y-%m-%d %H:%M:%S UTC")
    with get_connection(settings) as conn:
        conn.execute(
            "INSERT INTO logs (level, event, details, created_at) VALUES (?, ?, ?, ?)",
            (level, event, details, created_at),
        )
        conn.commit()


def find_logs(settings: Settings, limit: int) -> list[dict]:
    with get_connection(settings) as conn:
        rows = conn.execute(
            "SELECT id, level, event, details, created_at FROM logs ORDER BY id DESC LIMIT ?",
            (limit,),
        ).fetchall()
    return [dict(row) for row in rows]
