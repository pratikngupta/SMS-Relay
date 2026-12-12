# Email groups with multiple groups per role — design

Date: 2026-12-12. Branch: `dev`. Supersedes the "one group per role" part of
`2026-11-26-contact-groups-and-classification-design.md`; everything else in that doc stands.
Status: **approved** (owner chose "multiple groups per role" and auto-approved plans on 2026-12-12).

## Intent

The owner forwards SMS over email to different people and wants reusable, named groups of email
contacts, assignable to the To / Cc / Bcc roles of a routing rule — including **more than one
group per role** (owner's example: "group 2 and 3 on Cc, group 1 on Bcc"). Each group holds any
number of contacts.

## What already exists (verified in code, 2026-12-12)

- DB: `contacts`, `contact_groups`, `contact_group_members` tables; full CRUD helpers in
  `app/database.py`.
- API: `/dashboard/api/contacts` (GET/POST/DELETE) and `/dashboard/api/contact-groups`
  (GET list/one, POST, PUT, DELETE). **No PUT for a single contact** — adding it.
- `rules` carries `email_to_group_id` / `email_cc_group_id` / `email_bcc_group_id`
  (single INTEGER each); dispatch resolves them in `app/routing.py:_apply_rule_email_groups`;
  `app/channels.py:send_email` already builds To/Cc/Bcc with duplicate-address dedup.
- Frontend: **nothing** — zero references to contacts in `static/`. No Contacts screen, no
  group pickers. The feature is invisible today.

## Goals

1. Each rule role (To/Cc/Bcc) accepts a **list** of group ids; addresses union (dedup order:
   To wins, then Cc, then Bcc — already in `send_email`).
2. A Contacts screen (6th tab, per the 2026-11-26 design): manage contacts and groups.
3. Group pickers in the rule editor: three check-lists (To / Cc / Bcc) over the owner's groups,
   only meaningful when the rule forwards to an Email channel.
4. Migrate existing single-group rule data without loss.

## Non-goals

- No changes to the ingestion contract, auth model, or the Settings-page global
  `forwarding_email` (the builtin "Email (Settings)" channel keeps its own To list; rule group
  overrides apply to it like any email channel).
- No live SSE events for contacts/groups (single-admin dashboard; refetch on view load).
- No per-channel To/Cc/Bcc fields on the channel form — assignment stays on the rule (the
  2026-11-26 design's decision, unchanged).

## Constraints

- Python ≤3.12 syntax (Docker is 3.12). No migration framework — additive `ALTER TABLE` in
  `init_db`, matching the existing pattern (`app/database.py:188-193`).
- JSON text columns, matching how `rules.channel_ids` is stored.
- Frontend: vanilla ES modules, no build step, `escapeHtml()` on interpolation, no inline
  styles/scripts (CSP), `?v=N` bumps + `sw.js` CACHE bump on ship.
- Secrets/limits: group ids validated to exist on rule save (422 otherwise); existing
  member-id validation pattern reused.

## Approaches considered

**Multiple groups per role** — owner's choice:
1. *One group per role (as already built)*: cheapest, but cannot express "groups 2 and 3 on Cc"
   as two separate groups; the owner would have to merge groups. **Rejected by owner.**
2. *Multiple groups per role*: matches the example exactly. Chosen.

**How the lists are stored** (for the chosen approach):
1. *Join table `rule_email_groups(rule_id, role, group_id)`*: cleanest relational shape, but a
   new table + new query pattern, inconsistent with how `rules.channel_ids` is stored.
2. *JSON text columns* `email_to_group_ids` / `email_cc_group_ids` / `email_bcc_group_ids`
   (`'[]'` default), parsed in `_rule_row` like `channel_ids`. Group-delete cleanup rewrites the
   arrays exactly like `delete_channel` rewrites `channel_ids` (`app/database.py:642-648`).
   **Chosen** — consistent with the codebase, smallest diff.
3. *Comma-separated ids in the existing INTEGER columns*: type-hostile, fragile. Rejected.

**Migration**: add the three TEXT columns; copy each old non-NULL integer into a one-element
JSON array; then `ALTER TABLE … DROP COLUMN` the old three (SQLite ≥3.35; both runtimes —
Docker 3.12 and local 3.14 — bundle newer). DROP is wrapped in `try/except
sqlite3.OperationalError` so an exotic runtime keeps the dead columns instead of failing startup;
`_rule_row` pops any stale old keys defensively.

## The how, as decided

- API: `RuleIn` swaps the three optional ints for `email_to_group_ids` /
  `email_cc_group_ids` / `email_bcc_group_ids` (`list[int]`, default empty, `max_length=50`
  each); the `model_validator` checks every referenced group exists (422 otherwise). Responses
  return the parsed lists. Old singular keys in a request body are ignored (Pydantic default) —
  the dashboard is the only client and ships in lockstep.
- `PUT /dashboard/api/contacts/{contact_id}` added (db helper already supports update); logged
  like the other config changes.
- Dispatch: for each role, fetch each referenced group in order, union member emails preserving
  order, dedup; empty/missing → leave the channel config untouched (current behaviour).
- UI: new `static/views/contacts.js` + `#view-contacts` section + 6th nav item (new `i-users`
  sprite symbol). Rule editor gains an "Email groups" block (shown for `action=forward`) with
  three check-lists; the rule list item shows a faint tag when groups are assigned.
- Tests: pytest for migration (old data → lists), rule API (multi-group save/update, unknown
  group 422), group-delete cleanup, dispatch union; UI harness case for the Contacts screen.

## Left to the builder

Exact markup/CSS for the Contacts screen (reuse `.rule-block`, `.check-list`, modal patterns),
rule-list tag wording, and harness case details.
