"""Pin the email-group feature end to end: rule payloads carrying per-role group
lists, group-reference cleanup on delete, and dispatch unioning each role's groups.

Database-touching tests use the ``client`` fixture (fresh per-test DB pointed at by
``_fresh_app``); tests that would deliver use the opt-in ``channel_recorder`` so no
send reaches the network.
"""
import json

import main
from app import channels, routing
from app import database as db

CSRF = {"x-sms-relay": "1"}


def _webhook_channel(name="hook"):
    return db.save_channel(main.settings, {
        "name": name, "type": "webhook",
        "config": {"url": "https://example.com/hook"},
        "enabled": True, "is_default": False, "alerts": True,
    })


def _seed_group(name="Family", emails=("ada@example.com",)):
    contact_ids = [
        db.save_contact(main.settings, {"name": email.split("@")[0], "email": email})
        for email in emails
    ]
    group_id = db.save_contact_group(main.settings, {"name": name, "member_ids": contact_ids})
    return group_id, contact_ids


def test_deleting_a_group_clears_rule_references(client):
    gid, _ = _seed_group()
    chan = _webhook_channel()
    db.save_rule(main.settings, {
        "name": "bank", "enabled": True, "match_sender": "", "match_body": "",
        "match_device": "", "otp_only": False, "action": "forward",
        "channel_ids": [str(chan)],
        "email_to_group_ids": [gid], "email_cc_group_ids": [gid], "email_bcc_group_ids": [],
    })
    assert db.delete_contact_group(main.settings, gid)
    rule = db.list_rules(main.settings)[0]
    assert rule["email_to_group_ids"] == []
    assert rule["email_cc_group_ids"] == []
    assert rule["email_bcc_group_ids"] == []

def test_contact_groups_list_carries_members(client):
    # The Rules screen shows a rule's group recipients from this one list call, so the members
    # must ride along with the groups (a second per-group fetch would race the flow redraw).
    gid, _ = _seed_group("Family", ("b@x.com", "a@x.com"))
    r = client.get("/dashboard/api/contact-groups", headers=CSRF)
    assert r.status_code == 200
    group = next(g for g in r.json() if g["id"] == gid)
    assert group["member_count"] == 2
    # Members come back ordered by name like the single-group endpoint, not in insert order.
    assert [m["email"] for m in group["members"]] == ["a@x.com", "b@x.com"]
    assert all({"id", "name", "email"} <= set(m) for m in group["members"])


def test_rule_saves_and_updates_group_lists(client):
    gid, _ = _seed_group()
    chan = _webhook_channel()
    payload = {
        "name": "bank", "enabled": True, "action": "forward",
        "channel_ids": [str(chan)],
        "email_to_group_ids": [gid],
        "email_cc_group_ids": [gid, gid],  # duplicates allowed; dedup is dispatch's job
        "email_bcc_group_ids": [],
    }
    r = client.post("/dashboard/api/rules", headers=CSRF, json=payload)
    assert r.status_code == 201
    rule_id = r.json()["id"]
    assert r.json()["email_to_group_ids"] == [gid]
    assert r.json()["email_cc_group_ids"] == [gid, gid]
    assert r.json()["email_bcc_group_ids"] == []
    payload["email_cc_group_ids"] = []
    payload["email_bcc_group_ids"] = [gid]
    r2 = client.put(f"/dashboard/api/rules/{rule_id}", headers=CSRF, json=payload)
    assert r2.status_code == 200
    assert r2.json()["email_to_group_ids"] == [gid]
    assert r2.json()["email_cc_group_ids"] == []
    assert r2.json()["email_bcc_group_ids"] == [gid]


def test_rule_unknown_group_is_422(client):
    chan = _webhook_channel()
    r = client.post("/dashboard/api/rules", headers=CSRF, json={
        "name": "x", "enabled": True, "action": "forward", "channel_ids": [str(chan)],
        "email_cc_group_ids": [999],
    })
    assert r.status_code == 422
    assert "999" in r.text


def test_contact_put_updates(client):
    r = client.post("/dashboard/api/contacts", headers=CSRF,
                    json={"name": "Old", "email": "old@example.com"})
    assert r.status_code == 201
    cid = r.json()["id"]
    r2 = client.put(f"/dashboard/api/contacts/{cid}", headers=CSRF,
                    json={"name": "New", "email": "new@example.com"})
    assert r2.status_code == 200
    assert r2.json()["name"] == "New"
    assert r2.json()["email"] == "new@example.com"
    r3 = client.put("/dashboard/api/contacts/99999", headers=CSRF,
                    json={"name": "X", "email": "x@example.com"})
    assert r3.status_code == 404


def _email_channel(name="mail"):
    return db.save_channel(main.settings, {
        "name": name, "type": "email", "config": {"to": "base@example.com"},
        "enabled": True, "is_default": False, "alerts": True,
    })


def _message(message_id=1):
    return {"id": message_id, "sender": "+15551234567", "message": "hello there",
            "device_name": None, "category": "other"}


def _forward_rule(channel_id, **groups):
    return db.save_rule(main.settings, {
        "name": "all", "enabled": True, "match_sender": "", "match_body": "",
        "match_device": "", "otp_only": False, "action": "forward",
        "channel_ids": [str(channel_id)],
        "email_to_group_ids": groups.get("to", []),
        "email_cc_group_ids": groups.get("cc", []),
        "email_bcc_group_ids": groups.get("bcc", []),
    })


def test_dispatch_unions_groups_per_role(client, channel_recorder):
    g1, _ = _seed_group("One", ("a@x.com",))
    g2, _ = _seed_group("Two", ("b@x.com", "a@x.com"))  # a@x.com also sits in g1
    g3, _ = _seed_group("Three", ("c@x.com",))
    chan = _email_channel()
    _forward_rule(chan, to=[g1], cc=[g1, g2], bcc=[g3])
    routing.dispatch_message(main.settings, _message())
    rec = channel_recorder[0]
    assert rec["to"] == "a@x.com"
    assert rec["cc"] == "a@x.com, b@x.com"  # order preserved, deduped within the role
    assert rec["bcc"] == "c@x.com"


def test_rule_without_groups_leaves_channel_config(client, channel_recorder):
    chan = _email_channel()
    _forward_rule(chan)
    routing.dispatch_message(main.settings, _message())
    rec = channel_recorder[0]
    assert rec["to"] == "base@example.com"
    assert rec["cc"] is None
    assert rec["bcc"] is None


def test_stale_group_id_is_skipped(client, channel_recorder):
    chan = _email_channel()
    rule_id = _forward_rule(chan, cc=[])
    # Force a reference to a group that no longer exists (hand-edited DB, deleted between
    # validation and dispatch): delivery must still happen, minus the stale role.
    with db.connect(main.settings) as conn:
        conn.execute("UPDATE rules SET email_cc_group_ids = ? WHERE id = ?",
                     (json.dumps([999]), rule_id))
    routing.dispatch_message(main.settings, _message())
    rec = channel_recorder[0]
    assert rec["to"] == "base@example.com"
    assert rec["cc"] is None


def test_preview_lists_group_recipient_emails(client):
    gid, _ = _seed_group("Family", ("a@x.com", "b@x.com"))
    chan = _email_channel()
    _forward_rule(chan, cc=[gid])
    r = client.post("/dashboard/api/rules/preview", headers=CSRF,
                    json={"sender": "HDFC", "message": "hello there", "device_name": None})
    assert r.status_code == 200
    body = r.json()
    assert body["rule"]["name"] == "all"
    # The UI shows who actually receives the mail, so the preview carries the effective roles:
    # the channel's own To plus the group's addresses on the role the group is set for.
    assert body["email_recipients"] == [
        {"channel": "mail", "to": "base@example.com", "cc": "a@x.com, b@x.com", "bcc": None},
    ]

def test_preview_without_groups_has_no_email_recipients(client):
    chan = _email_channel()
    _forward_rule(chan)
    r = client.post("/dashboard/api/rules/preview", headers=CSRF,
                    json={"sender": "HDFC", "message": "hello there", "device_name": None})
    assert r.status_code == 200
    assert r.json().get("email_recipients") in (None, [])

def test_send_email_dedupes_across_roles(monkeypatch):
    # Groups make cross-role duplicates likely; pin the existing send_email dedup:
    # To wins, then Cc, then Bcc.
    sent = []

    class FakeSMTP:
        def __init__(self, host, port, timeout=None):
            sent.append(("connect", host, port))

        def __enter__(self):
            return self

        def __exit__(self, *exc):
            return False

        def starttls(self):
            sent.append(("starttls",))

        def login(self, user, password):
            sent.append(("login", user))

        def send_message(self, msg):
            sent.append(("message", msg))

    monkeypatch.setattr(channels.smtplib, "SMTP", FakeSMTP)
    monkeypatch.setattr(main.settings, "smtp_host", "smtp.example.com")
    n = channels.Notification(title="t", body="b")
    channels.send_email(main.settings, "a@x.com, shared@x.com", n,
                        cc="shared@x.com, b@x.com", bcc="a@x.com, c@x.com")
    msg = [item for item in sent if item[0] == "message"][0][1]
    assert msg["To"] == "a@x.com, shared@x.com"
    assert msg["Cc"] == "b@x.com"
    assert msg["Bcc"] == "c@x.com"
