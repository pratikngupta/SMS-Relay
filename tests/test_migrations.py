"""Pin database migrations: the pre-split (f0fa763-era) schema upgrade and the
category-key remap. Each test builds a real SQLite database in tmp_path and runs
the actual init_db against it, so no HTTP client is needed — just a monkeypatched
db_path pointing at the fixture database.

Fixture A reproduces the v1 schema (messages/settings/logs with their old columns,
verified against `git show f0fa763:app/database.py`, not invented), inserts
representative rows, and asserts every ALTER, backfill, and new table, plus that a
second init_db run is a no-op. Fixture B exercises the important/bank ->
important-otp/important-bank remap: auto-sorted rows are re-classified with the
current patterns while manual rows keep their remapped key.
"""
import calendar
import sqlite3

import main
from app import database as db

# 2024-01-15 10:30:00 UTC, the received_at/created_at value used in fixture A.
# SQLite's strftime('%s', ...) reads such strings as UTC, matching this epoch.
_EPOCH = float(calendar.timegm((2024, 1, 15, 10, 30, 0, 0, 0, 0)))
_RECEIVED_AT = "2024-01-15 10:30:00 UTC"

_V1_OTP = ("+15550001111", "Your code is 123456")
_V1_SPAM = ("+15550002222", "Flash sale! limited-time offer")
_V1_PLAIN = ("+15550003333", "Hello there")


def _tables(conn) -> set[str]:
    return {row["name"] for row in conn.execute("SELECT name FROM sqlite_master WHERE type = 'table'")}


def _columns(conn, table: str) -> set[str]:
    # Table names are internal constants here; PRAGMA takes no bound parameter.
    return {row["name"] for row in conn.execute(f"PRAGMA table_info({table})")}


def _build_v1_database(db_path: str) -> None:
    """Recreate the f0fa763-era schema and seed representative old rows.

    v1 had only messages, settings and logs; messages lacked client_ip,
    device_name, received_ts, is_read, category and category_source, and logs
    lacked created_ts. There was no rules table at all.
    """
    conn = sqlite3.connect(db_path)
    conn.executescript(
        """
        CREATE TABLE messages (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            sender TEXT NOT NULL,
            message TEXT NOT NULL,
            device_timestamp INTEGER NOT NULL,
            received_at TEXT NOT NULL
        );
        CREATE TABLE settings (name TEXT PRIMARY KEY, value TEXT NOT NULL);
        CREATE TABLE logs (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            level TEXT NOT NULL,
            event TEXT NOT NULL,
            details TEXT NOT NULL,
            created_at TEXT NOT NULL
        );
        """
    )
    for sender, message in (_V1_OTP, _V1_SPAM, _V1_PLAIN):
        conn.execute(
            "INSERT INTO messages (sender, message, device_timestamp, received_at) VALUES (?, ?, ?, ?)",
            (sender, message, int(_EPOCH * 1000), _RECEIVED_AT),
        )
    conn.execute(
        "INSERT INTO logs (level, event, details, created_at) VALUES (?, ?, ?, ?)",
        ("INFO", "Gateway ready", "seed", _RECEIVED_AT),
    )
    conn.commit()
    conn.close()


def _build_pregroup_database(db_path: str) -> None:
    """Recreate the intermediate schema: rules carrying the three single-group INTEGER
    columns (the 2026-11-26 shape) but not the per-role JSON list columns, plus the
    contacts tables, seeded so the migration has real references to move.
    """
    conn = sqlite3.connect(db_path)
    conn.executescript(
        """
        CREATE TABLE rules (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            name TEXT NOT NULL,
            enabled INTEGER NOT NULL DEFAULT 1,
            position INTEGER NOT NULL DEFAULT 0,
            match_sender TEXT NOT NULL DEFAULT '',
            match_body TEXT NOT NULL DEFAULT '',
            match_device TEXT NOT NULL DEFAULT '',
            otp_only INTEGER NOT NULL DEFAULT 0,
            action TEXT NOT NULL DEFAULT 'forward',
            channel_ids TEXT NOT NULL DEFAULT '[]',
            match_category TEXT NOT NULL DEFAULT '',
            email_to_group_id INTEGER,
            email_cc_group_id INTEGER,
            email_bcc_group_id INTEGER
        );
        CREATE TABLE contacts (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            name TEXT NOT NULL,
            email TEXT NOT NULL,
            created_at TEXT NOT NULL
        );
        CREATE TABLE contact_groups (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            name TEXT NOT NULL,
            created_at TEXT NOT NULL
        );
        CREATE TABLE contact_group_members (
            group_id INTEGER NOT NULL,
            contact_id INTEGER NOT NULL,
            PRIMARY KEY (group_id, contact_id)
        );
        """
    )
    conn.execute("INSERT INTO contacts (id, name, email, created_at) VALUES (1, 'Ada', 'ada@example.com', ?)", (_RECEIVED_AT,))
    conn.execute("INSERT INTO contact_groups (id, name, created_at) VALUES (1, 'Family', ?)", (_RECEIVED_AT,))
    conn.execute("INSERT INTO contact_group_members (group_id, contact_id) VALUES (1, 1)")
    conn.execute(
        "INSERT INTO rules (id, name, channel_ids, email_to_group_id) VALUES (1, 'bank', '[]', 1)"
    )
    conn.commit()
    conn.close()


def test_single_group_columns_migrate_to_lists(tmp_path, monkeypatch):
    db_path = str(tmp_path / "pregroup.db")
    monkeypatch.setattr(main.settings, "db_path", db_path)
    _build_pregroup_database(db_path)

    db.init_db(main.settings)

    rules = db.list_rules(main.settings)
    assert len(rules) == 1
    assert rules[0]["email_to_group_ids"] == [1]
    assert rules[0]["email_cc_group_ids"] == []
    assert rules[0]["email_bcc_group_ids"] == []
    with db.connect(main.settings) as conn:
        cols = _columns(conn, "rules")
        assert "email_to_group_ids" in cols
        assert "email_to_group_id" not in cols  # old column dropped (SQLite >= 3.35)


def test_pre_split_database_migrates(tmp_path, monkeypatch):
    db_path = str(tmp_path / "old.db")
    monkeypatch.setattr(main.settings, "db_path", db_path)
    _build_v1_database(db_path)

    db.init_db(main.settings)

    with db.connect(main.settings) as conn:
        # Every new messages column was added to the existing table.
        msg_cols = _columns(conn, "messages")
        for col in ("client_ip", "device_name", "received_ts", "is_read", "category", "category_source"):
            assert col in msg_cols

        rows = {row["sender"]: dict(row) for row in conn.execute("SELECT * FROM messages")}
        otp = rows[_V1_OTP[0]]
        assert otp["is_read"] == 1                     # old rows are marked read
        assert abs(otp["received_ts"] - _EPOCH) < 1     # received_ts backfilled from received_at
        assert otp["category"] == "important-otp"       # old rows re-classified
        assert otp["category_source"] == "auto"
        assert rows[_V1_SPAM[0]]["category"] == "spam"
        assert rows[_V1_PLAIN[0]]["category"] == "other"

        # logs.created_ts added and backfilled from created_at.
        assert "created_ts" in _columns(conn, "logs")
        log = dict(conn.execute("SELECT * FROM logs").fetchone())
        assert abs(log["created_ts"] - _EPOCH) < 1

        # The rules table (absent in v1) is created with its later columns.
        rule_cols = _columns(conn, "rules")
        for col in ("match_category", "email_to_group_ids", "email_cc_group_ids", "email_bcc_group_ids"):
            assert col in rule_cols

        # Every post-v1 table now exists.
        tables = _tables(conn)
        for table in ("rules", "devices", "heartbeats", "channels", "deliveries",
                      "category_rules", "watch_rules", "watch_state", "contacts",
                      "contact_groups", "contact_group_members"):
            assert table in tables


def test_init_db_is_idempotent(tmp_path, monkeypatch):
    db_path = str(tmp_path / "idem.db")
    monkeypatch.setattr(main.settings, "db_path", db_path)
    _build_v1_database(db_path)

    db.init_db(main.settings)
    with db.connect(main.settings) as conn:
        before = conn.execute("SELECT COUNT(*) FROM messages").fetchone()[0]
        cats_before = [dict(r) for r in conn.execute(
            "SELECT sender, category, is_read FROM messages ORDER BY id")]

    db.init_db(main.settings)  # a second run must change nothing
    with db.connect(main.settings) as conn:
        after = conn.execute("SELECT COUNT(*) FROM messages").fetchone()[0]
        cats_after = [dict(r) for r in conn.execute(
            "SELECT sender, category, is_read FROM messages ORDER BY id")]

    assert before == after == 3
    assert cats_before == cats_after


def test_category_key_remap(tmp_path, monkeypatch):
    db_path = str(tmp_path / "remap.db")
    monkeypatch.setattr(main.settings, "db_path", db_path)
    db.init_db(main.settings)  # fresh, current-schema database

    # Seed pre-split keys, one auto-sorted and one manual for each. The body is a
    # spam message, so an auto row must be re-classified off its remapped key while
    # a manual row keeps it.
    with db.connect(main.settings) as conn:
        for category, source in (("important", "auto"), ("important", "manual"),
                                 ("bank", "auto"), ("bank", "manual")):
            conn.execute(
                "INSERT INTO messages (sender, message, device_timestamp, received_at, "
                "received_ts, is_read, category, category_source) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
                ("+15550009999", "Flash sale! limited-time offer", int(_EPOCH * 1000),
                 _RECEIVED_AT, _EPOCH, 1, category, source),
            )

    db.init_db(main.settings)  # re-running triggers the remap

    with db.connect(main.settings) as conn:
        leftover = conn.execute(
            "SELECT COUNT(*) FROM messages WHERE category IN ('important', 'bank')").fetchone()[0]
        cats = [row["category"] for row in conn.execute("SELECT category FROM messages ORDER BY id")]

    assert leftover == 0  # no pre-split keys survive
    # important/auto and bank/auto re-classify to spam; the manual rows keep their
    # remapped keys (important-otp / important-bank).
    assert cats == ["spam", "important-otp", "spam", "important-bank"]
