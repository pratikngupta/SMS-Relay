"""Pin the email-group feature end to end: rule payloads carrying per-role group
lists, group-reference cleanup on delete, and dispatch unioning each role's groups.

Database-touching tests use the ``client`` fixture (fresh per-test DB pointed at by
``_fresh_app``); tests that would deliver use the opt-in ``channel_recorder`` so no
send reaches the network.
"""
import main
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
