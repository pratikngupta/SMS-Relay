# Email Groups (Multiple Groups Per Role) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Let the owner create named email contact groups and assign any number of them to the To / Cc / Bcc roles of a routing rule, with a Contacts screen and rule-editor pickers to manage it all.

**Architecture:** The contacts/groups backend (tables, CRUD helpers, API) already exists. This plan converts the rule's three single-group INTEGER columns into JSON list columns (matching `rules.channel_ids`), teaches dispatch to union each role's groups, adds `PUT /dashboard/api/contacts/{id}`, and builds the missing frontend: a 6th "Contacts" tab plus group check-lists in the rule editor.

**Tech Stack:** FastAPI + SQLite (backend, `app/`), vanilla ES modules with no build step (frontend, `static/`), pytest + FastAPI TestClient (`tests/`), headless-Chrome DOM harness (`tools/ui-check.sh`, `tests/ui/cases.mjs`).

**Spec:** `docs/superpowers/specs/2026-12-12-email-groups-multi-role-design.md`

## Global Constraints

- Python syntax ≤3.12 (Docker runs 3.12; local venv 3.14). No new dependencies.
- DB access only through `app/database.py` helpers with `with connect(settings) as conn:`; parameterized SQL only.
- Do not change the ingestion contract (`/api/sms`, `/api/heartbeat`) or the auth model.
- Frontend: CSP `default-src 'self'` — no inline `<script>`, no `style="..."` attributes; escape every interpolated value with `escapeHtml()`.
- Ship frontend changes with `?v=N` bumps on every `static/lib/*` / `static/views/*` import, on `styles.css`/`app.js`/`theme.js` in `index.html`, and `CACHE` in `static/sw.js`. Current version is 13 → bump to **14** everywhere in this feature.
- Conventional commits (`feat:`, `fix:`, `docs:`, `test:`), imperative mood.
- Test command: `.venv/bin/python -m pytest tests/ -q` (run from repo root; `tests/conftest.py` isolates into a temp workspace).
- JS syntax check: `node --check static/app.js static/charts.js static/lib/*.js static/views/*.js`.
- UI harness: `tools/ui-check.sh` (override with `ONLY=<case>`); a case passes only if its `check` is true AND the page logged no console errors.

## Review Focus

Input classes the spec implies but no single task's happy path exercises:

1. **A rule saved under the old single-group schema must survive the upgrade** with its group still assigned → Task 1 migration test.
2. **A group deleted while rules reference it** must clear those references (rules fall back to the channel's own To) without error → Task 1 cleanup test.
3. **The same address in two groups of one role** must appear once in the header → Task 3 union-dedup test.
4. **The same address in To and Cc (different groups)** must get the message once — `send_email`'s existing dedup, now much easier to hit → Task 3 fake-SMTP header test.
5. **A rule referencing a group id that no longer exists** (stale hand-crafted payload) → 422 on save (Task 2) and silent skip at dispatch (Task 3 keeps current behaviour).
6. **User-controlled names/emails** (contact name, group name) render into the dashboard → every render path escapes with `escapeHtml()`; grep `static/views/contacts.js` and `static/views/routing.js` for `innerHTML` and verify each interpolation is escaped (Task 5 final step).

---

### Task 1: Database — per-role JSON list columns + migration + cleanup

**Files:**
- Modify: `app/database.py` — `init_db` rules-column block (~lines 188-193), `_rule_row` (~652), `save_rule` (~667-690), `delete_contact_group` (~836-848)
- Test: `tests/test_migrations.py` — update `test_pre_split_database_migrates` (~line 107), add `test_single_group_columns_migrate_to_lists`

**Interfaces:**
- Consumes: existing `_parse_json(value, label)` helper, existing `contacts`/`contact_groups`/`contact_group_members` tables.
- Produces: `rules` columns `email_to_group_ids` / `email_cc_group_ids` / `email_bcc_group_ids` (TEXT, JSON arrays, `'[]'` default). `db.list_rules()` rows carry these three keys as `list[int]`. `db.save_rule(settings, data)` reads `data["email_to_group_ids"]` etc. (lists or missing). Old single-column keys are gone from rows.

- [ ] **Step 1: Write the failing tests**

In `tests/test_migrations.py`:

a) Update `test_pre_split_database_migrates`: replace the loop
`for col in ("match_category", "email_to_group_id", "email_cc_group_id", "email_bcc_group_id"):`
with
`for col in ("match_category", "email_to_group_ids", "email_cc_group_ids", "email_bcc_group_ids"):`.

b) Add a fixture-C test modelling the *intermediate* schema (the 2026-11-26 shape: rules table with the three single INTEGER columns, no JSON columns). Build it like `_build_v1_database` (raw `sqlite3` in `tmp_path`), but create the current-era `rules` table plus `contacts`, `contact_groups`, `contact_group_members`, insert:

```python
def test_single_group_columns_migrate_to_lists(tmp_path, monkeypatch):
    db_path = str(tmp_path / "pregroup.db")
    monkeypatch.setattr(main.settings, "db_path", db_path)
    _build_pregroup_database(db_path)  # rules WITH email_to_group_id=1, cc/bcc NULL; contacts/groups seeded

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
```

`_build_pregroup_database` creates only the tables `init_db` will find/merge: a `rules` table with the full current column set *except* the three new JSON columns but *with* the three single INTEGER columns (copy the CREATE from `app/database.py` and adjust), and the three contacts tables (copy verbatim from `init_db`). Seed one contact (id auto), one group with that member, one rule with `email_to_group_id = <group id>`.

c) Add the cleanup test (new file `tests/test_email_groups.py`, minimal header + imports `main`, `db`):

```python
CSRF = {"x-sms-relay": "1"}  # copied from tests/test_routing.py

def test_deleting_a_group_clears_rule_references(client):
    # create contact + group via db helpers, a rule via db.save_rule with
    # email_to_group_ids=[gid], email_cc_group_ids=[gid]
    # db.delete_contact_group(settings, gid)
    rule = db.list_rules(main.settings)[0]
    assert rule["email_to_group_ids"] == []
    assert rule["email_cc_group_ids"] == []
```

- [ ] **Step 2: Run to verify failure**

Run: `.venv/bin/python -m pytest tests/test_migrations.py tests/test_email_groups.py -q`
Expected: FAIL — new columns absent / `list_rules` rows have old keys.

- [ ] **Step 3: Implement the schema change in `app/database.py`**

- In `init_db`, after the existing `for column in ("email_to_group_id", ...)` ADD loop, add the three new columns (`TEXT NOT NULL DEFAULT '[]'`, guarded by `rule_columns`), then for each old→new pair: backfill with `UPDATE rules SET <new> = CASE WHEN <old> IS NULL THEN '[]' ELSE json_array(<old>) END`, then `ALTER TABLE rules DROP COLUMN <old>;` inside `try/except sqlite3.OperationalError: pass` (exotic runtimes keep the dead column instead of failing startup).
- `_rule_row`: parse the three new columns with `_parse_json(item[k], "rules.<k>")`; defensively `item.pop(old_key, None)` for any stale single-column keys (only present if the DROP was skipped).
- `save_rule`: values become `json.dumps(data.get("email_to_group_ids") or [])` (and cc/bcc); INSERT/UPDATE column lists use the new names.
- `delete_contact_group`: replace the three `UPDATE rules SET <col> = NULL ...` statements with a loop over all rules: parse the three lists, drop `group_id`, rewrite only rows that changed — same shape as `delete_channel`'s `channel_ids` rewrite (~lines 642-648). Keep an `except sqlite3.OperationalError` guard for a not-yet-migrated table.

- [ ] **Step 4: Run to verify pass**

Run: `.venv/bin/python -m pytest tests/ -q`
Expected: all PASS (note: `tests/test_routing.py` helper `_rule()` passes no group keys — `save_rule` must tolerate missing keys, hence `data.get(...) or []`).

- [ ] **Step 5: Commit**

```bash
git add app/database.py tests/test_migrations.py tests/test_email_groups.py
git commit -m "feat: store rule email groups as per-role lists"
```

---

### Task 2: API — `RuleIn` list fields + contact update endpoint

**Files:**
- Modify: `main.py` — `RuleIn` (~lines 1470-1505), contacts section (~lines 1386-1423)
- Test: `tests/test_email_groups.py` (extend)

**Interfaces:**
- Consumes: Task 1's `save_rule`/`list_rules` list keys; `db.get_contact_group`, `db.save_contact`, `db.get_contact`.
- Produces: `RuleIn` fields `email_to_group_ids` / `email_cc_group_ids` / `email_bcc_group_ids` (`list[int]`, default empty, `max_length=50` each); `PUT /dashboard/api/contacts/{contact_id}` accepting `ContactIn`, 404 when unknown, returns the updated contact, logs `Contact updated`.

- [ ] **Step 1: Write the failing tests** (in `tests/test_email_groups.py`; use the `client` fixture and `CSRF` header for writes, following `tests/test_routing.py` conventions)

```python
def _seed_group(name="Family", emails=("ada@example.com",)):
    # db.save_contact per email, then db.save_contact_group with member_ids
    # returns (group_id, contact_ids)

def test_rule_saves_and_updates_group_lists(client):
    gid, _ = _seed_group()
    chan = db.save_channel(main.settings, {"name": "hook", "type": "webhook",
        "config": {"url": "https://example.com/hook"}, "enabled": True,
        "is_default": False, "alerts": True})
    r = client.post("/dashboard/api/rules", headers={**CSRF, "Authorization": "***"}, json={
        "name": "bank", "enabled": True, "action": "forward", "channel_ids": [str(chan)],
        "email_to_group_ids": [gid], "email_cc_group_ids": [gid, gid],  # dupes allowed in payload
        "email_bcc_group_ids": []})
    assert r.status_code == 201
    rule = next(x for x in r.json() ... )  # GET /dashboard/api/rules, find by id
    assert rule["email_to_group_ids"] == [gid]
    # PUT with changed lists → reflected in the response

def test_rule_unknown_group_is_422(client):
    # POST rule with email_cc_group_ids=[999] → 422, detail mentions the group

def test_contact_put_updates(client):
    # POST /dashboard/api/contacts {"name":"Old","email":"old@example.com"} → 201
    # PUT same id {"name":"New","email":"new@example.com"} → 200, GET reflects
    # PUT /dashboard/api/contacts/99999 → 404
```

Note: `email_cc_group_ids: [gid, gid]` must not error (the validator checks existence, not uniqueness; dedup happens at dispatch).

- [ ] **Step 2: Run to verify failure**

Run: `.venv/bin/python -m pytest tests/test_email_groups.py -q`
Expected: FAIL — Pydantic rejects unknown list keys / ignores them (fields absent), contacts PUT is 404/405.

- [ ] **Step 3: Implement**

- `RuleIn`: replace the three `int | None` fields with
  `email_to_group_ids: list[int] = Field(default_factory=list, max_length=50)` (and cc/bcc).
  Rewrite `check_email_groups` to iterate the three lists (dedup ids before the existence check for the error message). Keep the lazy `from app import database as _db` import pattern.
- Add after `POST /dashboard/api/contacts`:

```python
@app.put("/dashboard/api/contacts/{contact_id}")
def update_contact(contact_id: int, data: ContactIn, identity: DashboardUser):
    if not db.get_contact(settings, contact_id):
        raise HTTPException(status_code=404, detail="Contact not found")
    db.save_contact(settings, {"name": data.name, "email": str(data.email)}, contact_id)
    db.record_log(settings, "INFO", "Contact updated", f"Contact \"{data.name}\" updated by {actor(identity)}")
    return db.get_contact(settings, contact_id)
```

- [ ] **Step 4: Run to verify pass** — `.venv/bin/python -m pytest tests/ -q` → all PASS.

- [ ] **Step 5: Commit**

```bash
git add main.py tests/test_email_groups.py
git commit -m "feat: rules accept multiple email groups per role; add contact update"
```

---

### Task 3: Dispatch — union each role's groups, pin header dedup

**Files:**
- Modify: `app/routing.py` — `_apply_rule_email_groups` (~lines 158-192)
- Test: `tests/test_email_groups.py` (extend), using the `channel_recorder` fixture from `tests/conftest.py` (records `{"kind": "email", "to":…, "cc":…, "bcc":…}`)

**Interfaces:**
- Consumes: Task 2's rule rows (list keys), `db.get_contact_group` (returns `members` list of `{"id","name","email"}`).
- Produces: `_apply_rule_email_groups(settings, rule, channel)` resolving `rule["email_to_group_ids"|…]` lists → ordered, in-role-deduped `"a@x, b@y"` strings overriding `channel["config"]["to"|"cc"|"bcc"]` only when non-empty.

- [ ] **Step 1: Write the failing tests**

```python
def _email_channel():  # type "email", config {"to": "base@example.com"}

def test_dispatch_unions_groups_per_role(client, channel_recorder, monkeypatch):
    # g1=[a@x.com], g2=[b@x.com, a@x.com] (dup across groups), g3=[c@x.com]
    # rule (empty matchers → matches all), channel_ids=[email channel],
    #   email_to_group_ids=[g1], email_cc_group_ids=[g1, g2], email_bcc_group_ids=[g3]
    # routing.dispatch_message(main.settings, _message())  # helper shape from test_routing.py
    rec = channel_recorder[0]
    assert rec["to"] == "a@x.com"
    assert rec["cc"] == "a@x.com, b@x.com"   # order preserved, deduped within role
    assert rec["bcc"] == "c@x.com"

def test_rule_without_groups_leaves_channel_config(client, channel_recorder):
    # rule with empty lists → rec["to"] == "base@example.com", cc/bcc None

def test_stale_group_id_is_skipped(client, channel_recorder):
    # rule referencing a deleted group id directly in the DB row (save_rule then
    # delete_contact_group is covered in Task 1; here force rule["email_cc_group_ids"]=[999]
    # via db.save_rule) → dispatch still sends, cc None

def test_send_email_dedupes_across_roles(monkeypatch):
    # Pin the EXISTING send_email behaviour groups make likely: fake smtplib.SMTP
    # (monkeypatch channels.smtplib.SMTP with a context-manager stub capturing the
    # EmailMessage), call channels.send_email with To/Cc/Bcc overlapping texts,
    # assert msg["To"]/["Cc"]/["Bcc"] headers drop cross-role duplicates.
```

- [ ] **Step 2: Run to verify failure** — `.venv/bin/python -m pytest tests/test_email_groups.py -q` → the union tests FAIL (old code reads single-int keys).

- [ ] **Step 3: Implement `_apply_rule_email_groups`**

For each role key (`email_to_group_ids`, `email_cc_group_ids`, `email_bcc_group_ids`): read the list (`rule.get(key) or []`); for each id fetch `get_contact_group`, skip missing groups silently (existing behaviour), extend an ordered list with member emails; dedup preserving first occurrence; join with `", "`; override `merged["config"][role]` only when the result is non-empty. Keep the function's early return for non-email channels.

- [ ] **Step 4: Run to verify pass** — `.venv/bin/python -m pytest tests/ -q` → all PASS.

- [ ] **Step 5: Commit**

```bash
git add app/routing.py tests/test_email_groups.py
git commit -m "feat: dispatch unions multiple email groups per role"
```

---

### Task 4: Frontend — Contacts screen, nav, state, seed, version bump

**Files:**
- Create: `static/views/contacts.js`
- Modify: `static/index.html` (nav item, `i-users` sprite symbol, `#view-contacts` section, all `?v=13`→`?v=14`)
- Modify: `static/lib/state.js` (`VIEWS`, `state.contacts`, `state.contactGroups`)
- Modify: `static/app.js` (import + `setView` case + `?v` bump)
- Modify: `static/sw.js` (`CACHE` → `sms-relay-v14`)
- Modify: every `static/**/*.js` import specifier `?v=13` → `?v=14` (`grep -rl '?v=13' static | xargs sed -i '' 's/?v=13/?v=14/g'` — macOS sed)
- Modify: `tools/seed.sh` (seed one contact + one group), `tests/ui/cases.mjs` (new case)

**Interfaces:**
- Consumes: existing `GET/POST/PUT/DELETE /dashboard/api/contacts[/{id}]` and `/contact-groups[/{id}]` (local-network peers are trusted; seed script posts directly).
- Produces: `static/views/contacts.js` exporting `loadContacts()`; `state.contacts` / `state.contactGroups` arrays; view name `"contacts"` (hash `#contacts`); DOM ids `#contactList`, `#groupList`, `#addContact`, `#addGroup`; seeded DOM content: contact "Ada Contact" \<ada@example.com\> in a group "Family".

- [ ] **Step 1: Write the failing harness case**

In `tests/ui/cases.mjs` add:

```js
{ name: "contacts-loads", view: "contacts",
  check: 'document.querySelector("#contactList").textContent.includes("Ada Contact") && document.querySelector("#groupList").textContent.includes("Family")' },
```

In `tools/seed.sh`, after the existing seeding, POST (local peer, CSRF header already sent by `post()`):

```bash
contact_id=$(post /dashboard/api/contacts '{"name": "Ada Contact", "email": "ada@example.com"}' \
  | sed -E 's/.*"id": *([0-9]+).*/\1/')
post /dashboard/api/contact-groups "{\"name\": \"Family\", \"member_ids\": [$contact_id]}" >/dev/null
```

- [ ] **Step 2: Run to verify failure**

Run: `ONLY=contacts-loads tools/ui-check.sh`
Expected: FAIL — `#view-contacts` does not exist / lists empty.

- [ ] **Step 3: Implement the frontend**

- `static/lib/state.js`: `VIEWS = ["inbox", "phone", "rules", "activity", "settings", "contacts"]`; add `contacts: []` and `contactGroups: []` to `state`.
- `static/index.html`:
  - New sprite symbol after `i-settings` (line ~25): `<symbol id="i-users" viewBox="0 0 24 24"><circle cx="9" cy="8" r="3.2"/><path d="M3.5 19c.7-3 2.9-4.6 5.5-4.6s4.8 1.6 5.5 4.6"/><circle cx="16.8" cy="9.3" r="2.4"/><path d="M16 14.7c2.4.3 4.1 1.8 4.7 4.3"/></symbol>` (two-people glyph, stroke style matching neighbours).
  - Nav item after the settings link: `<a class="nav-item" data-view="contacts" href="#contacts"><svg class="i" aria-hidden="true"><use href="#i-users"/></svg><span>Contacts</span></a>`.
  - New section after `#view-settings`, following the `#view-activity` markup pattern: `view-head` with `<h1 id="contactsTitle">Contacts</h1>` + one faint explanatory line ("Email contacts and the groups your rules can send to."), then two blocks reusing the rules-page `rule-block` pattern: Groups (`#groupList` + `#addGroup` button "New group") and Contacts (`#contactList` + `#addContact` button "New contact"). Lists are empty containers JS fills — checks must target JS-produced content, so the static markup holds no rows.
  - Bump `?v=13` → `?v=14` (styles.css, theme.js, app.js links).
- `static/app.js`: `import { loadContacts } from "./views/contacts.js?v=14";` and in `setView`: `if (view === "contacts") loadContacts();`.
- `static/sw.js`: `const CACHE = "sms-relay-v14";`.
- Bump every remaining `?v=13` in `static/**/*.js` to `?v=14`.
- `static/views/contacts.js` (new; follow `static/views/settings.js`/`routing.js` conventions — `$`/`$$`/`icon` from `../lib/dom.js?v=14`, `api`/`toastError` from `../lib/http.js?v=14`, `escapeHtml` from wherever `routing.js` imports it, `state` from `../lib/state.js?v=14`, `confirmDialog` + `toast` as used there):
  - `export async function loadContacts()`: `Promise.all([api("/contacts"), api("/contact-groups")])` → `state.contacts`, `state.contactGroups` → render both lists. Errors → `toastError`.
  - Contacts list: `<li>` rows — name, email, edit + delete icon buttons (`data-edit-contact` / `data-delete-contact`, `data-id`); one delegated click listener (pattern: routing.js `#ruleList` listener). Delete → `confirmDialog` → `api DELETE` → reload. Empty state: faint "No contacts yet."
  - Groups list: rows — name, `<span class="faint">(N)</span>` member count, edit + delete buttons; same listener pattern. Deleting a group whose id rules reference is safe (backend clears references) — confirm text should say so: "Rules using it will fall back to the channel's own recipients."
  - `contactModal(contact = null)`: `#modal` form — Name (required, maxlength 64), Email (required, type email); submit → POST/PUT; on success `modal.close()`, `loadContacts()`, toast. Follow the modal-close fix: return early when `event.submitter?.formMethod === "dialog"`.
  - `groupModal(group = null)`: Name (required, maxlength 80) + a `check-list` of all contacts (`name <span class="faint">email</span>`, checkboxes `name="member"`, value=contact id, pre-checked from `group.members`); submit collects checked ids → POST/PUT `/contact-groups`. When `state.contacts` is empty, show a help line pointing at the Contacts list below/add button instead of an empty check-list.
  - Every interpolation escaped with `escapeHtml()`; no inline styles (use existing classes: `rule-block`, `check-list`, `field`, `icon-btn`, `faint`, `inline-status`).
- Minimal CSS only if an existing class doesn't fit (add near the rules-page block in `styles.css`; styles.css version already bumped via index.html).

- [ ] **Step 4: Run to verify pass**

Run: `node --check static/app.js static/charts.js static/lib/*.js static/views/*.js`
Run: `ONLY=contacts-loads tools/ui-check.sh` → PASS
Run: `.venv/bin/python -m pytest tests/ -q` → all PASS (backend untouched, but the suite guards regressions).

- [ ] **Step 5: Commit**

```bash
git add static tools/seed.sh tests/ui/cases.mjs
git commit -m "feat: add Contacts screen for email groups"
```

---

### Task 5: Frontend — rule editor group pickers + rule list tag

**Files:**
- Modify: `static/views/routing.js` — `loadForwarding` (~line 11), `describeRule`/rule list (~lines 30-73), `ruleModal` (~lines 289-345)
- Test: `tests/ui/cases.mjs` (extend), `tools/seed.sh` (assign a group to a seeded rule)

**Interfaces:**
- Consumes: Task 4's `state.contactGroups` (loaded by `loadForwarding` now), Task 2's rule payload keys (`email_to_group_ids` etc. as `list[int]` on read/write).
- Produces: rule form fields `to_group` / `cc_group` / `bcc_group` (checkbox names, values = group ids) inside `#ruleEmailGroups`; rule rows show a faint email-group note.

- [ ] **Step 1: Write the failing harness case + seed**

In `tools/seed.sh`: capture the group id from the Task-4 `post` call (`group_id=…`), and add `"email_cc_group_ids": [$group_id]` to one seeded rule's POST body (the rule the existing cases reference as rule-2 or whichever is stable — read the rule-creation block first).

In `tests/ui/cases.mjs`:

```js
{ name: "rule-editor-email-groups", view: "rules",
  setup: "document.querySelector('[data-edit-rule]').click()",
  check: 'const f = document.querySelector("#ruleForm"); !!f && f.querySelector("#ruleEmailGroups") && f.querySelector(\'input[name="cc_group"]:checked\') && f.textContent.includes("Family")' },
{ name: "rule-list-shows-group-tag", view: "rules",
  check: '!!document.querySelector("#ruleList .rule-desc") && document.querySelector("#ruleList").textContent.includes("Cc: Family")' },
```

- [ ] **Step 2: Run to verify failure**

Run: `ONLY=rule-editor-email-groups,rule-list-shows-group-tag tools/ui-check.sh` → FAIL (no pickers, no tag).

- [ ] **Step 3: Implement in `static/views/routing.js`**

- `loadForwarding`: add `api("/contact-groups")` to the `Promise.all` → `state.contactGroups = groups` (keep the existing destructuring tidy).
- `ruleModal`: after the `#ruleChannels` block add:

```html
<div class="field" id="ruleEmailGroups"><span>Email groups</span>
  <p class="help">Only applies when this rule sends to an Email channel. Leave a role empty to use the channel's own recipients.</p>
  <!-- three .check-list rows labelled To / Cc / Bcc, one checkbox per group:
       name + " (N)" member count; checkbox names to_group / cc_group / bcc_group,
       values = group ids; pre-checked from (r.email_to_group_ids || []).map(String) etc. -->
</div>
```

Hide/show it with the action radios exactly like `#ruleChannels` (extend `toggleChannels`). If `state.contactGroups` is empty, render a help line ("Create groups on the Contacts page.") instead of the three lists. Submit body gains:

```js
email_to_group_ids: $$('input[name="to_group"]:checked', form).map((i) => Number(i.value)),
email_cc_group_ids: $$('input[name="cc_group"]:checked', form).map((i) => Number(i.value)),
email_bcc_group_ids: $$('input[name="bcc_group"]:checked', form).map((i) => Number(i.value)),
```

- Rule list: in `describeRule` (or the row template), when `r.action === "forward"` and any role list is non-empty, append a faint note built from group names, e.g. ` · Cc: Family, Bcc: Work` (role label + names joined by ", "; names escaped). Resolve ids → names via `state.contactGroups`.
- Review Focus #6: grep the new/changed `innerHTML` templates in this file and confirm every interpolation goes through `escapeHtml()`.

- [ ] **Step 4: Run to verify pass**

Run: `node --check static/views/routing.js`
Run: `ONLY=rule-editor-email-groups,rule-list-shows-group-tag,contacts-loads,rules-loads tools/ui-check.sh` → PASS
Run: `.venv/bin/python -m pytest tests/ -q` → all PASS.

- [ ] **Step 5: Commit**

```bash
git add static/views/routing.js tools/seed.sh tests/ui/cases.mjs
git commit -m "feat: assign email groups to rule To/Cc/Bcc in the rule editor"
```

---

### Task 6: Docs, full verification, screenshots, handover

**Files:**
- Modify: `docs/api_endpoints.md` (rules payload: three list fields; new contacts PUT; contact-groups notes)
- Modify: `docs/database_schema.md` (rules columns: `email_to_group_ids` / `email_cc_group_ids` / `email_bcc_group_ids` JSON lists replacing the single ints)
- Modify: `HANDOVER.md` (session summary at the top, per repo convention)
- Verify (no new code):

- [ ] **Step 1: Full backend suite** — `.venv/bin/python -m pytest tests/ -q` → all PASS.
- [ ] **Step 2: JS syntax** — `node --check static/app.js static/charts.js static/lib/*.js static/views/*.js` → clean.
- [ ] **Step 3: Full UI harness** — `tools/ui-check.sh` → every case PASS, no console errors.
- [ ] **Step 4: Screenshots** (CLAUDE.md testing rule 6): headless Chrome, fresh `--user-data-dir` per run, desktop 1440×1000 and mobile 390×844, light and dark, of `#contacts` (with seeded Ada/Family) and `#rules` with the rule editor open showing the checked Cc group; check the console for errors.
- [ ] **Step 5: Docs + HANDOVER, then commit**

```bash
git add docs HANDOVER.md
git commit -m "docs: record email groups feature"
```
