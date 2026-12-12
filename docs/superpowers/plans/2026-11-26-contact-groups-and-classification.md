# Contact Groups + Email CC/BCC + Sorting Overhaul — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Let the owner create named groups of email contacts, pick a group as To/CC/BCC on a forwarding rule, and re-sort the archive so Important is split into OTP and Bank-update buckets and junk is classified separately.

**Architecture:** Dashboard-owned contact/group tables (`contacts`, `contact_groups`, `contact_group_members`) referenced by `rules.email_*_group_id`; the dispatcher resolves group ids to emails when sending email channels; the message classifier is rewritten with a spam → OTP → bank → low → other check order and a one-time key migration re-sorts existing rows; a manual re-sort learns a visible `category_rules` row.

**Tech Stack:** Python 3.12-compatible FastAPI + SQLite (plain `sqlite3`, no ORM) + vanilla ES modules frontend. No automated test suite in the repo — verification is `python -c "import main"`, temp-dir curl runs, and the headless-Chrome harness in `tools/ui-check.sh` / `tests/ui/cases.mjs`.

**Spec:** `docs/superpowers/specs/2026-11-26-contact-groups-and-classification-design.md`

## Global Constraints

- Never change the ingestion contract (`/api/sms`, `/api/heartbeat` request/response shape, auth headers).
- Phone API tokens never widen to dashboard access; all new endpoints are dashboard-auth only.
- Do not touch `sms_archive.db*`, `.env`, `.sms-relay-settings.json`, or `.txt` directly — test in a temp dir via `tools/ui-check.sh`, a temp copy of the app + DB, or a temp copy of the code.
- HTTP functions stay `def` (threadpool); DB access only via `app/database.py` helpers; parameterized SQL only.
- Frontend: vanilla ES modules, no build step; `lib/` never imports a view (only `app.js` and `lib/events.js`); relative import specifiers; `escapeHtml()` on every interpolated value; no inline `style=""`/`<script>` (CSP).
- Version bumps: `?v=N` on every `static/lib/*` and `static/views/*` import in `index.html` + `app.js`, plus the `CACHE` constant in `static/sw.js`, when frontend files change.
- Category keys are stored in SQLite and referenced by rules — never rename an existing key in place; the migration maps old keys to new ones.
- DB rows for personal data (emails) are never logged — log event names and ids, not addresses.

## Review Focus

1. A rule referencing a deleted group must behave as if it had no group (channel's To/CC/BCC as today), not send an empty or garbled email.
2. A contact email typo must 422 at save time, never silently send.
3. "Important" must never be wrong by accident: a marketing message mentioning a code must stay Spam; an actual OTP must be `important-otp` even if the body mentions a bank.
4. Re-sorting the archive must never overwrite a hand-set category or a rule-set category.
5. A learned sorting rule must match only the sender's own family — a broad sender-only match would drag an unrelated promo into Important.

---

### Task 1: Contacts and groups — DB layer and dashboard API

**Files:**
- Modify: `app/database.py:35-190` (init_db), new contact/group helpers after `save_category_rule`
- Create: nothing
- Modify: `main.py` (new endpoints near the channels section, after `test_builtin_email`)

**Interfaces:**
- Consumes: nothing new (uses `connect(settings)` like everything else).
- Produces:
  - `db.list_contacts(settings) -> list[dict]` (`id, name, email`)
  - `db.save_contact(settings, data, contact_id=None) -> int` (upsert; email validated by caller)
  - `db.delete_contact(settings, contact_id) -> bool` (drops membership rows too)
  - `db.list_contact_groups(settings) -> list[dict]` (`id, name, member_count`)
  - `db.get_contact_group(settings, group_id) -> dict | None` (`id, name, created_at, members: [{id, name, email}]`)
  - `db.contacts_in_group(settings, group_id) -> list[dict]` (`{id, name, email}`)
  - `db.save_contact_group(settings, data, group_id=None) -> int` where `data` is `{name, member_ids: list[int]}` (full member replace)
  - `db.delete_contact_group(settings, group_id) -> bool` — also `UPDATE rules SET email_to_group_id = NULL/cc/bcc = NULL WHERE email_<role>=group_id` (referenced in Task 2)
  - Endpoints: `GET/POST /dashboard/api/contacts`, `DELETE /dashboard/api/contacts/{id}`, `GET /dashboard/api/contact-groups`, `GET /dashboard/api/contact-groups/{id}`, `POST /dashboard/api/contact-groups`, `PUT /dashboard/api/contact-groups/{id}`, `DELETE /dashboard/api/contact-groups/{id}`

- [ ] **Step 1: Write the failing check**

  Run against a temp copy: create the tables by importing and calling `db.init_db` with a temp `Settings`, then call `list_contact_groups`, `save_contact`, `save_contact_group`, `get_contact_group` and assert the shape. Expected: `NameError` / table-missing errors.

- [ ] **Step 2: Run it, confirm it fails**

- [ ] **Step 3: Implement the schema + helpers in `app/database.py`**

  Schema in `init_db` (idempotent, `CREATE TABLE IF NOT EXISTS` + `PRAGMA table_info` pattern like the rest):
  ```sql
  CREATE TABLE IF NOT EXISTS contacts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      email TEXT NOT NULL,
      created_at TEXT NOT NULL
  )
  CREATE TABLE IF NOT EXISTS contact_groups (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      created_at TEXT NOT NULL
  )
  CREATE TABLE IF NOT EXISTS contact_group_members (
      group_id INTEGER NOT NULL,
      contact_id INTEGER NOT NULL,
      PRIMARY KEY (group_id, contact_id)
  )
  ```
  Helpers follow the existing style: `_utc_text()` timestamps, `_rule_row`-like `_contact_row` / `_contact_group_row` dict builders. Never log email addresses.

- [ ] **Step 4: Implement the endpoints in `main.py`**

  `ContactIn = BaseModel` with `name: str = Field(min_length=1, max_length=64)`, `email: EmailStr`. `GroupIn = BaseModel` with `name: str = Field(min_length=1, max_length=80)`, `member_ids: list[int] = []` (max 200 members). Validate that every `member_ids` entry exists (404/422 otherwise; a missing contact is a 422 with the list of bad ids). Every write logs via `record_log` with `actor(identity)`.

- [ ] **Step 5: Run the check again, confirm pass**

- [ ] **Step 6: Curl smoke test** — start the temp copy, `POST` a contact, a group with 2 members, assert both are returned, delete the group and assert it's gone, `POST` a bad email and assert 422.

- [ ] **Step 7: Commit** — `feat: contacts and groups API + dashboard endpoints`

---

### Task 2: Rule-level email groups (To / CC / BCC)

**Files:**
- Modify: `app/database.py` (`init_db` for the 3 rule columns, `_rule_row`, `save_rule`)
- Modify: `app/channels.py` (`send_email` signature + config pass-through in `send()`)
- Modify: `app/routing.py` (`dispatch_message`, `send_to_channel` call site)
- Modify: `main.py` (`RuleIn`, rules endpoints, `delete_contact_group` call site)

**Interfaces:**
- Consumes: Task 1's `db.contacts_in_group` and `db.delete_contact_group`.
- Produces:
  - `send_email(settings, recipients_text, n, cc=None, bcc=None) -> None` — sets `Cc`/`Bcc` headers; recipients keep `To`-only. Empty `cc`/`bcc` mean nothing added.
  - `RuleIn` gains `email_to_group_id: int | None = None`, `email_cc_group_id: int | None = None`, `email_bcc_group_id: int | None = None`. Saved via `save_rule`; rules returned by `GET /dashboard/api/rules` carry the three ids (via `_rule_row`).
  - `routing.dispatch_message` resolves the firing rule's group ids to emails for `email` channels: clone the channel dict (`merged = {**channel, "config": {**channel["config"]}}`), set `config["to"]` to the group's emails when `email_to_group_id` is set (else keep the channel's), set `config["cc"]` / `config["bcc"]` from the group members when set.
  - `channels.send()` for `type == "email"` calls `send_email(settings, config.get("to",""), n, cc=config.get("cc"), bcc=config.get("bcc"))`.

- [ ] **Step 1: Write the failing check**

  Temp-dir script: seed a rule with `email_to_group_id`/`email_cc_group_id`/`email_bcc_group_id` via `db.save_rule`; verify `list_rules` returns them; assert `send_email` is called with a merged config that carries `to`/`cc`/`bcc` (spy on `send_email`). Expected: TypeError/AttributeError.

- [ ] **Step 2: Run it, confirm it fails**

- [ ] **Step 3: Implement the DB changes**

  In `init_db`, mirror the `match_category` column pattern: `PRAGMA table_info(rules)`, add `email_to_group_id INTEGER`, `email_cc_group_id INTEGER`, `email_bcc_group_id INTEGER` (nullable, no default). In `save_rule`, persist the three (NULL when unset). In `_rule_row`, the three pass through `dict(row)` automatically (SQLite Row -> dict includes missing column as None only if the column exists — confirm with the migration run; if a fresh DB is the only case, the pass-through is automatic).

- [ ] **Step 4: Implement `send_email` cc/bcc headers**

  In `app/channels.py`: `email["Cc"] = ", ".join(...)` and `email["Bcc"] = ", ".join(...)` whenever the params are non-empty; `To` unchanged; `send()` passes `config.get("cc")` / `config.get("bcc")` through. Validate no cc/bcc duplicates `To` (cheap guard — if identical, drop duplicate).

- [ ] **Step 5: Implement the dispatcher merge in `app/routing.py`**

  In `dispatch_message`, build the email-merged channel before `send_to_channel`. Only when `channel["type"] == "email"` and the firing rule has one of the three group ids. If a referenced group no longer exists (deleted but a stale reference survived), skip the merge silently — the channel's original `to` is used (this is the Review-Focus #1 case). Group-to emails are joined into a comma string; `send_email` splits/normalizes as before.

- [ ] **Step 6: Validate group ids in `main.py` rules endpoints**

  `RuleIn` gains the three `int | None` fields (use `Optional[int]`; `None` = unset). A validator on the class raises 422 naming the bad group ids when any referenced group does not exist. In `delete_contact_group` (Task 1) — already implemented in `db.delete_contact_group` via explicit `UPDATE rules SET ... = NULL WHERE email_to_group_id = ?` for all three roles.

- [ ] **Step 7: Run the check, confirm pass; curl the rules API**

  `POST /dashboard/api/rules` with one of the new fields + an existing group id → 201, and `GET /dashboard/api/rules` echoes it back. A rule with a bogus group id → 422. A rule with a valid group id → email sends to the group (verify with the SMTP test path — `POST /dashboard/api/channels/test` with an email channel + a rule is NOT the send path; instead verify via `db.contacts_in_group` resolution and a `send_email` spy).

- [ ] **Step 8: Commit** — `feat: rule-level email to/cc/bcc groups`

---

### Task 3: Classifier rewrite + archive re-sort

**Files:**
- Modify: `app/categorize.py` (full rewrite of patterns + labels + keys)
- Modify: `app/database.py` (`init_db` — key migration for messages, run once)
- Modify: `main.py` (`CategoryKey`, `CATEGORY_LABELS`/`CATEGORY_KEYS` imports, `match_category` validator, `category_counts`, bulk/single re-sort logging already reads `CATEGORY_LABELS` — it picks up new labels automatically)

**Interfaces:**
- Consumes: Task 1's nothing new; uses `extract_otp` (already in `app/otp.py`) — but note `categorize.classify` takes the `otp` as an argument (the DB layer passes it), keep that shape.
- Produces:
  - `CATEGORY_KEYS = ("important-otp", "important-bank", "spam", "low", "other")`
  - `CATEGORY_LABELS = {"important-otp": "Important — OTP", "important-bank": "Important — Bank update", "spam": "Spam", "low": "Not important", "other": "Unsorted"}`
  - `classify(sender, body, otp=None) -> str` — same argument order. Check order: `_SPAM` → otp/importan-otp → `_BANK` → `_LOW` → `other`.
  - `learned_match_body(body: str) -> str` — distinctive phrase extraction for Task 4.
  - Migration: on `init_db`, if any message holds an old key (`important`/`bank`), rewrite `category` for rows with `category_source IN ('auto','rule')` whose key is an old key to the remapped key (`important` → `important-otp`, `bank` → `important-bank`), then re-classify every row with `category_source = 'auto'` using the new patterns and update its `category`. Manual rows are never re-written (except to the equivalent new key).

- [ ] **Step 1: Write the failing check**

  Temp-dir script with the real `sms_archive.db` copied: `classify("BP-HDFCBK-S", "Available Bal in HDFC Bank A/c XX7609 as on yesterday:25-NOV-26 is INR 1,06,681.07")` must return `important-bank` (currently returns `other`); `classify("AD-AIRTEL-P", "Offer 8600XXX279 ke liye! Abhi recharge karein Rs348...", None)` must return `spam` (currently returns `bank`); `classify("AD-SBYONO-S", "505761 is the OTP to login to YONO Web", "505761")` must return `important-otp`.

- [ ] **Step 2: Run it, confirm failures**

- [ ] **Step 3: Implement the new `app/categorize.py`**

  Keep `CATEGORY_KEYS` order identical to the spec. Patterns:
  - `_SPAM` — extend the existing pattern with: `recharge|cashback|reward|points worth|activate now|pre-approved|offer \d|\boffer\b|limited.time|flash sale|unlimited|special offer|best offer|free offer|credit card offer|instant loan` (keep the old tokens too).
  - `_OTP` — only the `otp` argument (via `extract_otp`) decides `important-otp`; no regex fallback for OTP text.
  - `_BANK` — balance update: `available bal|avl bal|bal(?:ance|s)? in|bal[:=]\s*inr` (case-insensitive) plus bank alerts: `credited|debited|deducted|spent|withdrawn|payment received|payment alert|neft|imps|upi|ach\b|atm|debit card|credit card|card ending|card number|statement|emi\b|kyc|overdue|due date|loan alert|points worth` — wait: `points worth` would match SBI promos; the SBI "Points worth" messages must NOT be bank. Promo-check ordering (spam first) is what protects those ("points worth" and "activate now" are already in `_SPAM`). Keep `_BANK` free of promo tokens.
  - `_LOW` — keep the existing `_LOW` plus general non-actionable: `recharge|order|shipped|delivery|package|not a fraud|thank you|greetings|happy|reward points|validity|expir|sms\s*$` (careful — keep it narrower than spam).
  - Note `unlimited` matched `limit` before — remove the bare `limit` token and use `limit`/`limit\b` with a word boundary.
  - `learned_match_body(body)` — strip numbers/punctuation, keep words not in a stopword set (`the a an of in for to and or is it on at by with`), join the first 4 words with spaces, cap 45 chars; return `""` if fewer than 2 distinct words remain (caller then matches sender only).

- [ ] **Step 4: Implement the key migration in `init_db`**

  In `init_db`, after the category index exists, run a one-time check: `SELECT DISTINCT category FROM messages WHERE category IN ('important','bank')`. If any rows have old keys: `UPDATE messages SET category = CASE WHEN category='important' THEN 'important-otp' WHEN category='bank' THEN 'important-bank' END WHERE category_source != 'manual'`; then for every `category_source='auto'` row, recompute with `classify(sender, message, extract_otp(message))` and `UPDATE messages SET category = ?`. Reuse the existing `executemany` pattern already in `init_db` (it runs at the migration point when `category` is first added). Keep it idempotent: the old-key query returns nothing on a clean DB, so the pass is a no-op.

- [ ] **Step 5: Update `main.py`**

  `CategoryKey = Literal["important-otp", "important-bank", "spam", "low", "other"]`; `check_category` validator already uses `CATEGORY_KEYS` (pick up automatically). Grep for the string literals `"important"`/`"bank"` elsewhere in `main.py` and the frontend (see Task 5) and update.

- [ ] **Step 6: Run the check and a full-archive backfill**

  Temp copy of the real DB: run the re-sort migration; assert `SELECT category, count(*) FROM messages GROUP BY category` shows the new keys with sensible distribution — junk-heavy `spam` + `low`, `important-otp` small, `important-bank` dominant (check ~48 bank-ish rows re-bucket correctly: balance updates → `important-bank`, promos → `spam`). Manual and rule-source rows are untouched.

- [ ] **Step 7: Commit** — `feat: split important into otp and bank buckets, re-sort archive`

---

### Task 4: Learn from the mistake (manual re-sort creates a sorting rule)

**Files:**
- Modify: `main.py` (`set_message_category`)

**Interfaces:**
- Consumes: `learned_match_body` (Task 3), `db.save_category_rule`.
- Produces: `learned_match_body(body)` (used by Task 3); `set_message_category` appends a `category_rules` row when `payload.category` differs from the automatic result and the new category differs from the current manual/auto category.

- [ ] **Step 1: Write the failing check**

  Temp-dir script: insert a message (auto category `spam`), set it to `important-bank` via the endpoint/`update_messages` semantics, assert a `category_rules` row exists with the right `match_sender`/`match_body`/`category`. Expected: no such row.

- [ ] **Step 2: Run it, confirm absence**

- [ ] **Step 3: Implement the learning logic in `set_message_category`**

  After the manual `update_messages`, compute the automatic result: `auto, _ = categorize(settings, m["sender"], m["message"], extract_otp(m["message"]))`. If `payload.category != auto` and no identical rule exists, `db.save_category_rule(settings, {name: f"Learned: {m['sender']}", enabled: True, match_sender: m["sender"], match_body: learned_match_body(m["message"]), category: payload.category})`. Log `"Sorting rule learned", "\u201cLearned: <sender>\u201d → <label> by <actor>"`. A rule that would duplicate an existing rule (same sender + body + category) is skipped silently.

- [ ] **Step 4: Run the check, confirm learned rule is created and visible in `GET /dashboard/api/category-rules`**

- [ ] **Step 5: Commit** — `feat: learn a sorting rule from a manual re-sort`

---

### Task 5: Frontend — new category keys (inbox, chips, stamps, modal)

**Files:**
- Modify: `static/lib/categories.js` (`CATEGORY_META`, `CATEGORY_KEYS`)
- Modify: `static/views/inbox.js` (grep for the old key strings; the stamp/modal use `CATEGORY_KEYS` + `CATEGORY_META` — mostly automatic)
- Modify: `static/lib/alerts.js` / `static/lib/state.js` / any other file referencing `important`/`bank` string literals.
- Bump `?v=12` → `?v=13` in every import across `static/` and `CACHE` in `static/sw.js`.

**Interfaces:**
- Consumes: Task 3's keys.
- Produces: chips, stamps, `#categoryChips`, `#sortSummary` and the category modal all render the new five labels.

- [ ] **Step 1: Update `CATEGORY_META`** — `{"important-otp": {label: "Important — OTP", icon: "shield", tone: "attention"}, "important-bank": {label: "Important — Bank update", icon: "bank", tone: "attention"}, "spam": {label: "Spam", icon: "ban", tone: "junk"}, "low": {label: "Not important", icon: "sort", tone: "quiet"}, "other": {label: "Unsorted", icon: "sort", tone: "quiet"}}`.

- [ ] **Step 2: Grep `static/` for `"bank"` / `"important"` string literals and the `CategoryKey`-shaped filters** — update anything that filters or labels on the old keys (routing tester preview label, inbox filter default, CSV export header is backend-side — no direct JS change).

- [ ] **Step 3: Bump versions + `sw.js` CACHE**; `node --check static/lib/categories.js static/views/inbox.js static/lib/alerts.js`; load the page in the UI harness (`ONLY=inbox-loads`) and confirm no console errors and the new labels render.

- [ ] **Step 4: Commit** — `feat: frontend renders the five category buckets`

---

### Task 6: Contacts tab (UI)

**Files:**
- Create: `static/lib/contacts.js`, `static/views/contacts.js`
- Modify: `static/index.html` (nav item + `view-contacts` section + new `i-users` symbol), `static/app.js` (route `view === "contacts"` in `setView` + import), `static/lib/state.js` (`VIEWS` + alias entry)
- Modify: `static/styles.css` (group cards + contact rows, reuse `.letter`/`.field` aesthetics)

**Interfaces:**
- Consumes: Task 1 endpoints; `api` from `lib/http.js`; `toast`/`escapeHtml` from `lib/format.js`.
- Produces:
  - `state.contacts = []`, `state.contactGroups = []` (loaded by `loadContacts`/`loadContactGroups`, not on every navigation — just when the view opens).
  - `static/views/contacts.js`: a "Contacts" page — a contacts list (add form: name + email; delete button per row), and a groups section — each group is a card: name, member chips (name and email), add member (dropdown from contacts not yet in the group), delete group, edit name.
  - `setView` gains: `if (view === "contacts") loadContactsPage();`

- [ ] **Step 1: Write the failing check**

  Temp copy + seed: navigate to the Contacts view (`#contacts`) and assert `#contactsPage` renders a group card or "no contact groups yet" empty state, and that the Contacts nav item is `active`. Expected: element never appears (no view yet).

- [ ] **Step 2: Implement view + lib**

  - `static/lib/contacts.js`: `loadContacts()`, `loadContactGroups()`, `addContact(name, email)`, `deleteContact(id)`, `saveGroup(id, name, memberIds)`, `deleteGroup(id)`.
  - `static/views/contacts.js`: renders the two sections; uses `escapeHtml` on every interpolated value; contacts added via a form; members toggled via `<button>` list (add/remove with a small popover/select dropdown — a native `<select>` is fine, no custom JS modal needed for membership, but a confirm is required before deleting a group since it clears rule references).
  - `static/index.html`: `<a class="nav-item" data-view="contacts" href="#contacts"><svg class="i"><use href="#i-users"/></svg><span>Contacts</span></a>` before Settings; `<section class="view" id="view-contacts">` with empty containers; new `<symbol id="i-users">` (two-person outline) in the icons SVG.
  - `static/lib/state.js`: `VIEWS = ["inbox","phone","rules","activity","contacts","settings"]` (contacts before settings to match nav).
  - `static/app.js`: `import { loadContactsPage } from "./views/contacts.js"`, `if (view === "contacts") loadContactsPage();` in `setView`.

- [ ] **Step 3: Run the check, confirm the page renders**

- [ ] **Step 4: Bump `?v=` and `CACHE`; `node --check`; headless Chrome desktop/mobile, light/dark, console clean**

- [ ] **Step 5: Commit** — `feat: Contacts dashboard tab`

---

### Task 7: Rule modal email-group selects

**Files:**
- Modify: `static/views/routing.js` (`ruleModal` — three group selects, save/load)
- Modify: `static/lib/state.js` (nothing — uses existing `state.channels`; groups fetched via `lib/contacts.js`)

**Interfaces:**
- Consumes: Task 1's `GET /dashboard/api/contact-groups` (id, name, member_count) and Task 6's `lib/contacts.js` loader for the current group list.
- Produces: rule save carries `email_to_group_id` / `email_cc_group_id` / `email_bcc_group_id`; the modal reads/writes them.

- [ ] **Step 1: Write the failing check**

  UI harness: open the Rule modal; assert `#ruleToGroup` / `#ruleCcGroup` / `#ruleBccGroup` exist and are visible when an email channel is selected (wire `state.channels` to include at least one email channel for this case — the seed sets up no email channel, so this case needs the seed to add one or the case to set it via the UI; simplest is a seed change in Task 8).

- [ ] **Step 2: Implement the three `<select>`s in `ruleModal`**

  Block shown when `action === "forward"` AND any checked channel has `type === "email"`; hidden otherwise. `<option value="">No group (channel default)</option>` plus each group (`id` value, name label). The current rule's `email_to_group_id` etc. preselect. On save: read the three `<select>` values, send as numbers or null (empty string → null). When a channel toggle is unchecked in a modal, re-run the visibility check (mirror `toggleChannels`).

- [ ] **Step 3: Seed + harness case**

  In `tools/seed.sh`, create a sample group via the API: 1 contact (`Family <family@example.test>`), 1 group `Family`, 1 rule referencing `email_to_group_id` → the email channel. Add a `contacts-page-loads` UI case and a `rule-modal-shows-group-selects` case.

- [ ] **Step 4: Run the harness; bump versions; commit** — `feat: rule modal email group selects`

---

### Task 8: Docs + verification + handover

**Files:**
- Modify: `docs/api_endpoints.md` (new endpoints + new rule fields), `docs/database_schema.md` (new tables + rule columns), `docs/architecture.md` (classification order + learned rules + group resolution in dispatch), `HANDOVER.md`, `docs/security.md` if the email-group path affects auth.
- Modify: `tests/ui/cases.mjs` (the two cases from Task 7).

- [ ] **Step 1: Update the docs** (tables, endpoint list with request/response shapes, `HANDOVER.md` top section).

- [ ] **Step 2: Full verification**

  - `node --check` on all changed JS.
  - Temp-dir run: ingestion 201, heartbeat 200, categories API shows 5 keys, re-sort migration is a no-op on a clean DB, re-sort migration rewrites the real archive (temp copy), learned-rule flow via `POST /dashboard/api/messages/{id}/category`.
  - `tools/ui-check.sh` full run (desktop + mobile + dark).
  - Ask for the security regression checklist (`docs/security.md`) and re-run it.

- [ ] **Step 3: Commit** — `docs: contact groups, email cc/bcc and sorting overhaul`

---

## Self-Review Notes (kept in the plan, not deleted)

- Every spec section maps to a task: groups → Tasks 1/6/7 (+2 dispatch); email CC/BCC → Task 2; classifier split + archive re-sort → Task 3; learn-from-manual → Task 4; frontend categories → Task 5; Contacts tab → Task 6; docs/harness → Task 8. The "manual category never changes via auto" invariant is in Task 3's migration.
- Types/keys referenced from later tasks (`learned_match_body`, `db.contacts_in_group`, `email_to_group_id`, `important-otp`/`important-bank`) match their definitions in earlier tasks.
- Review Focus lines: 1→Task 2 Step 5, 2→Task 1 Step 4, 3→Task 3 Steps 1/3, 4→Task 3 Step 4, 5→Task 4 Step 3 (via `learned_match_body`).
