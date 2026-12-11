"""Pin retention purge cutoffs in purge_old_data. Messages (and their deliveries)
are deleted only when retention_days > 0 — 0 keeps everything — while logs purge on
log_retention_days and heartbeats on HEARTBEAT_HISTORY_DAYS regardless. A
self-contained Settings points each test at its own tmp database; rows are aged by
inserting through the real helpers and then UPDATE-ing the timestamp, because
insert_message / record_log / upsert_device all stamp now().
"""
import time

from app import database as db
from app.config import Settings

_DAY = 86400


def _settings(tmp_path, *, retention_days, log_retention_days=30) -> Settings:
    settings = Settings(db_path=str(tmp_path / "retention.db"),
                         retention_days=retention_days, log_retention_days=log_retention_days)
    db.init_db(settings)
    return settings


def _age_message(settings, sender, received_ts) -> int:
    msg_id = db.insert_message(settings, sender, "hello", int(received_ts * 1000))
    with db.connect(settings) as conn:
        conn.execute("UPDATE messages SET received_ts = ? WHERE id = ?", (received_ts, msg_id))
    return msg_id


def test_messages_and_their_deliveries_purge_at_retention(tmp_path):
    settings = _settings(tmp_path, retention_days=30)
    now = time.time()
    old_id = _age_message(settings, "+15550001111", now - 40 * _DAY)  # past the 30-day cutoff
    new_id = _age_message(settings, "+15550002222", now - 10 * _DAY)  # inside, kept
    db.record_delivery(settings, old_id, "builtin:email", True)
    db.record_delivery(settings, new_id, "builtin:email", True)

    removed = db.purge_old_data(settings)

    assert removed == {"messages": 1, "logs": 0, "heartbeats": 0}
    with db.connect(settings) as conn:
        msg_ids = {row["id"] for row in conn.execute("SELECT id FROM messages")}
        delivery_msg_ids = {row["message_id"] for row in conn.execute("SELECT message_id FROM deliveries")}
    assert new_id in msg_ids and old_id not in msg_ids
    # The old message's delivery row is deleted with it; the new one's delivery survives.
    assert new_id in delivery_msg_ids and old_id not in delivery_msg_ids


def test_retention_zero_keeps_everything(tmp_path):
    settings = _settings(tmp_path, retention_days=0)
    very_old = _age_message(settings, "+15550001111", time.time() - 365 * _DAY)
    db.record_delivery(settings, very_old, "builtin:email", True)

    removed = db.purge_old_data(settings)

    assert removed == {"messages": 0, "logs": 0, "heartbeats": 0}  # 0 means "keep all", not "purge all"
    with db.connect(settings) as conn:
        assert conn.execute("SELECT COUNT(*) FROM messages").fetchone()[0] == 1
        assert conn.execute("SELECT COUNT(*) FROM deliveries").fetchone()[0] == 1


def test_logs_purge_at_log_retention(tmp_path):
    settings = _settings(tmp_path, retention_days=0, log_retention_days=30)
    now = time.time()
    # record_log stamps created_ts = now; age the old row back past the cutoff.
    db.record_log(settings, "INFO", "old event", "x")
    db.record_log(settings, "INFO", "new event", "y")
    with db.connect(settings) as conn:
        conn.execute("UPDATE logs SET created_ts = ? WHERE event = 'old event'", (now - 40 * _DAY,))

    removed = db.purge_old_data(settings)

    assert removed == {"messages": 0, "logs": 1, "heartbeats": 0}
    with db.connect(settings) as conn:
        events = {row["event"] for row in conn.execute("SELECT event FROM logs")}
    assert events == {"new event"}


def test_heartbeats_purge_at_history_window(tmp_path):
    settings = _settings(tmp_path, retention_days=0)
    assert db.HEARTBEAT_HISTORY_DAYS == 30
    now = time.time()
    db.upsert_device(settings, "hb-old", {"battery_level": 40}, "127.0.0.1", "ray-old")
    db.upsert_device(settings, "hb-new", {"battery_level": 80}, "127.0.0.1", "ray-new")
    with db.connect(settings) as conn:
        conn.execute("UPDATE heartbeats SET ts = ? WHERE device_name = 'hb-old'",
                     (now - (db.HEARTBEAT_HISTORY_DAYS + 10) * _DAY,))

    removed = db.purge_old_data(settings)

    assert removed == {"messages": 0, "logs": 0, "heartbeats": 1}
    with db.connect(settings) as conn:
        names = {row["device_name"] for row in conn.execute("SELECT device_name FROM heartbeats")}
    assert names == {"hb-new"}
