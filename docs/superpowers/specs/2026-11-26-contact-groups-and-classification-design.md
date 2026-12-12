# Contact groups + email CC/BCC + smarter sorting — design

Date: 2026-11-26. Branch: `dev`. Scope: new contact-group management, per-rule email group
assignment (To/CC/BCC), and a re-built message classifier that splits Important into OTP and
bank-update. Touches `app/`, `main.py`, `static/`, the DB schema (3 new tables) and docs.

The ingestion contract, auth model and the five rules (manual > owner rule > built-in) are unchanged.

## Intent

Two gaps behind one idea: the owner forwards SMS to people and wants to organise that in
reusable groups, and the archive is full of junk that misclassifies (marketing sitting next to OTP messages,
"Available Bal" sitting in Unsorted).

- **Contact groups**: named groups of email contacts. A routing rule picks a group for a given
  email role — e.g. the "family" group as To for a bank-update rule, and the same "family"
  group as BCC in another rule.
- **Sorting**: Important splits into `important-otp` (only OTP messages) and `important-bank` (bank
  updates: balance updates, debits/credits, card/UPI/NEFT alerts). Everything else is
  junk/not-important/unsorted. When the owner re-sorts a message by hand, the relay learns a
  sorting rule from it so the same mistake stops happening.

## Approaches

**Where the group role lives.** (1) On the email channel config: one To/CC/BCC per channel,
same for every rule pointing at it. (2) On the rule: each rule carries its own To/CC/BCC group,
overriding the channel's To. (3) In the dispatcher as a `notify_groups` map on the message.

Picked **(2)** — the owner's example is exactly this ("a group as primary for 1 update, the
same group as BCC in another rule"). (1) collapses every rule to identical recipients.
(3) spreads the config across files for no gain.

**Where the Contacts UI goes.** (1) A new sixth tab (Inbox, Phone, Rules, Activity,
Settings, Contacts). (2) A section inside Settings. Picked **(1)** — a rules page or settings
section would hide a whole data domain (contacts/groups CRUD) inside an unrelated screen.

**How sorting learns.** (1) Silently rewrite the classifier on startup. (2) On a manual
re-sort, create a `category_rules` row the owner can see and edit/delete. Picked **(2)** for
the learn-from-mistake part — the DB record is visible, editable and deletable, so nothing
silently starts matching. The built-in patterns are fixed separately, and the archive is
re-sorted once with the fixed patterns.

## Database changes (new tables, no migrations frameworks)

- `contacts`: `id INTEGER PK AUTOINCREMENT`, `name TEXT NOT NULL` (≤64), `email TEXT NOT NULL`
  (≤254, validated), `created_at TEXT`.
- `contact_groups`: `id INTEGER PK AUTOINCREMENT`, `name TEXT NOT NULL` (≤80),
  `created_at TEXT`.
- `contact_group_members`: `group_id INTEGER NOT NULL`, `contact_id INTEGER NOT NULL`,
  `PRIMARY KEY (group_id, contact_id)`.

`rules` gains three nullable integer columns: `email_to_group_id`, `email_cc_group_id`,
`email_bcc_group_id`. All three NULL by default. A group id is validated to exist when the
rule is saved; deleting a group clears the reference from every rule (falls back to the
channel's To).

## Classification layout (5 buckets)

| Key            | Label                | Contents                                                        |
| -------------- | ------------------- | -------------------------------------------------------------- |
| `important-otp` | Important — OTP | Only messages where `extract_otp` finds a code                  |
| `important-bank` | Important — Bank update | All bank alerts: balance updates (`Available Bal…`, `Avl bal…`), credits/debits/spent/deducted, UPI/NEFT/ACH/cards, loans/EMI/kyc/statement, due dates |
| `spam` | Spam | Marketing/promo: unsubscribe/offers/cashback/recharge/reward points/pre-approved loan offers/etc. |
| `low` | Not important | Greetings, order-ish notifications, recharge success, "number inactive" retention pings |
| `other` | Unsorted | Everything else                                                 |

Check order: **spam → important-otp (OTP wins if a code is found) → important-bank → low → other**.

Why this order: a marketing message that happens to mention a code must not promote to Important
(false-Important is worse than Unsorted), and an actual OTP must beat bank detection.

Why the old `bank` bucket disappears: the owner confirmed bank updates are Important, not a
separate bucket. Old `important` → re-classified by the fixed patterns (manual choices are kept;
`category_source = 'auto'` rows are recomputed with the new patterns; the `important`/`bank`
keys are remapped to `important-otp`/`important-bank` so nothing is left with a dangling key).

**Learn from the mistake.** When the owner sets a category by hand on a single message and it
differs from the automatic result, create a `category_rules` row automatically:
`match_sender = sender`, `match_body` = a distinctive phrase derived from the message body
(first ~40 chars of words that are not stopwords, capped), `category = chosen`. The rule is a
normal row — visible, editable, deletable — and the log records "Sorting rule learned from
#id". It is not created for bulk re-sorts and only when the new category actually differs.

## Email flow (rule-level groups)

In `dispatch_message`, when the firing rule is present and a target channel is `email`:

- To: if the rule sets `email_to_group_id`, resolve the group's contacts and use their emails;
  otherwise keep the channel's configured To (settings `forwarding_email` for the built-in
  channel).
- Cc: if the rule sets `email_cc_group_id`, the group's emails are added to `Cc`.
- Bcc: if the rule sets `email_bcc_group_id`, the group's emails are added to `Bcc` (never in To).

`send_email()` gains `cc`/`bcc` parameters; the message sets `Cc`/`Bcc` headers. The built-in
email channel and custom email channels behave identically. `channels.py` gains a `cc`/`bcc`
pass-through on the channel config path only (rule-level resolution lives in `routing.py`).

Test-email paths are unchanged.

## API

All `/dashboard/api/...`, dashboard-authed, JSON. All writes log via `record_log` with actor.

- `GET /contacts` → `[{id, name, email}]`
- `POST /contacts` `{name, email}` → 201 `{id, name, email}`
- `DELETE /contacts/{id}` → 204 (also drops membership)
- `GET /contact-groups` → `[{id, name, member_count}]`
- `GET /contact-groups/{id}` → `{id, name, members: [{id, name, email}]}`
- `POST /contact-groups` `{name, member_ids}` → 201
- `PUT /contact-groups/{id}` `{name, member_ids}` → 200 (full member replace)
- `DELETE /contact-groups/{id}` → 204 (clears references from rules)
- Rules: `POST/PUT /rules` and `/rules/{id}` gain optional `email_to_group_id`,
  `email_cc_group_id`, `email_bcc_group_id` (int or null). Same shape in the preview/report.

## Frontend

- New "Contacts" nav tab (6th), `static/views/contacts.js`, `lib/contacts.js`: group cards
  (name, member list, add/remove member, edit, delete), a contacts list (add/delete).
- Rule modal: an "Email recipients (for email channels)" block shown when the rule forwards and
  any checked channel is email: three dropdowns (To group / CC group / BCC group). Values save
  as `email_*_group_id`.
- Inbox category stamps/chips/summary read the new keys (`CATEGORY_META` in
  `static/lib/categories.js`).
- Category modal (stamp click) offers the five keys.

## Constraints

- Ingestion contract and auth unchanged. Phone tokens never widen.
- Contact emails are personal data: served only via dashboard endpoints; not logged.
- Secrets are never sent to the browser (email addresses are personal, not secret — the
  Contacts tab is the owner's own tool).
- No changes to `/api/sms`, `/api/heartbeat`.
- No automated test suite (project reality); verify via temp-dir run + curl + headless-Chrome
  harness (`tools/ui-check.sh`) additions.

## Out of scope / anti-goals

- No groups of phones, no group-level notifications beyond email, no OTP/bank-balance
  classification beyond the five buckets, no auto-send-on-classify.

## Effort

~1.5–2 days of work; mostly the Contacts UI, the group wiring in the rule + dispatcher, and
re-sorting the archive. Tests via the UI harness (new cases) and curl against a temp copy.
