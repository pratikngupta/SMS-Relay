# Dashboard UI improvements — design

Date: 2026-10-24. Branch: `dev`. Scope: the dashboard frontend only (`static/`). No change to
the ingestion contract, the endpoints, or the auth model.

## Intent

The relay is a tool the owner opens every day. The dashboard was rebuilt once ("Airmail",
2026-10-16) and then extended twice (phone watch, message sorting, Alerts+Routing merged into
Rules). Each extension was added correctly but bolted on, so the surface now has seven defects
that mislead or mislead-by-omission, a few interaction frictions that slow daily use, and a
hierarchy that no longer matches what the product actually is.

The goal is not a redesign. It is to make the existing design do the work it already claims to
do.

## Why now

Three things are true at the same time: the reason the dashboard gets opened is a one-time code,
and the panel that shows it is hidden most of the time; the Rules page is now the busiest screen
and has no way to navigate inside it; and the routing diagram visibly lies when more than one
phone is registered. None of these are taste problems. They are the accumulation of features that
each added a block without a place in the hierarchy.

## What the design already is (and stays)

The visual language is distinctive and should not be touched:

- **Palette.** Paper `#edf1f5` / `#0e1524`, sheet `#fafbfc` / `#151e31`, ink `#17233a` /
  `#e6ebf3`, air-blue `#2a4fa0` / `#7c9be6`, air-red `#c53b3e` / `#e5676a`, rules
  `#d5dce6` / `#26324b`. Both themes are token-driven.
- **Type.** Bricolage Grotesque for display, Atkinson Hyperlegible Next for body, Atkinson
  Hyperlegible Mono for codes and readings. A 1.25 ratio scale from 12.8px to 61px.
- **One bold device.** The airmail stripe appears only on the latest-code card
  (`styles.css:1`). That restraint is the design; it is not to be spread around.
- **Structure is information.** Dashed rules separate letters, category stamps carry a glyph as
  well as a colour, status pills pair a dot with a word, chart tooltips have a `<details>`
  table fallback, reduced motion and keyboard focus are handled.

An earlier commit deliberately removed the postmark timestamp rings in favour of a plain time
rail. Nothing here re-adds ornament that was taken out.

## Goals

1. The routing diagram shows the truth for every registered phone.
2. Search, filters and category chips are reachable on a phone-sized screen while reading a
   conversation.
3. The Rules page can be moved around without scrolling blind.
4. Every attempt to deliver a message is visible, not just the last one.
5. Opening the dashboard gets to the messages faster: fewer taps, keyboard shortcuts, less
   chrome.
6. The hierarchy on each page matches what the user is looking for — and the thing they are
   looking for is a code.

## Non-goals

- No framework, no build step, no new dependency. The vanilla ES-module structure is a
  deliberate choice that the CSP, the same-origin CSRF defence and the service worker all
  depend on.
- No change to `/api/sms` or `/api/heartbeat`, the auth headers, or the endpoint shapes.
- No new palette, no new typefaces, no new decorative motifs.
- No backend work beyond what an existing table already supports (delivery attempts are
  already stored and already sent to the browser).

## Anti-goals

A change here counts as a failure if it:

- makes the dashboard look like a generic SaaS dashboard — uniform rounded cards, one radius
  for everything, a soft grey shadow under each block;
- adds ornament that carries no information (a second airmail stripe, a postmark, a numbered
  step marker where nothing is a sequence);
- makes the multi-phone case look fine when it is not;
- hides something the owner needs at the moment they need it;
- leaves a permanent panel that is usually empty — a codes panel with nothing in it is worse
  than no codes panel at all, so the empty state has to say something useful.

## The defects, in detail

### 1. The routing diagram starts every wire at the first phone

`renderRoutingFlow` emits one source node per phone (`views/routing.js:40`), but `drawWires`
only ever links from the key `"src"`, and `node("src")` is `querySelector` — the first match
(`views/routing.js:98`). With two or more phones every rule is drawn as if it came from the
first one, and the other phones dangle with no wire.

**Behaviour wanted.** Each rule draws a wire from every phone it can match. A rule with
`match_device` draws from that phone only; a rule without it draws from all phones. The
fallback wire runs from every phone. Route highlighting follows the same keys.

### 2. On mobile, opening a conversation removes the tools

`.inbox.thread-open .conv-pane { display: none }` (`styles.css:619`) hides the whole
conversations pane at ≤760px — search, the phone filter, the unread toggle and the category
chips with it. Once you open a thread on a phone, you cannot search or filter without going
back.

**Behaviour wanted.** The tools are a separate band above the inbox, so they survive the
desktop-to-mobile switch. The conversation list remains a pane on desktop and collapses on
mobile as it does now.

**My call on how.** Rather than moving the markup, keep `.conv-pane` visible at ≤760px and hide
only `.conv-list` when a thread is open — the pane becomes a band holding the tools. This avoids
duplicating the search box, the filter and the chips into the thread header, which would give the
same controls two sources of truth.

### 3. Rules has four sections and no index

Settings has a sticky section index (`styles.css:522`). Rules has the wire diagram, "Try a
message", Phone watch and Message sorting, and nothing between them but scrolling.

**Behaviour wanted.** A sticky in-page index for Rules, consistent with Settings' treatment and
the same keyboard-accessible button pattern.

**What it plugs into.** The four blocks already exist in `index.html:136-184`: `.flow` (already
`id="flow"`), `form#previewForm`, and two `section.rule-block`s that have `aria-labelledby` but
no `id`. The Phone watch and Message sorting sections need ids before an index can point at
them. `views/settings.js:10` already handles `[data-section]` buttons with a scroll-to-section
action; the Rules index reuses that pattern rather than inventing a new one. Settings' index is a
sticky 200px column, hidden below 760px (`styles.css:587`); Rules has no sidebar, so its index is
a horizontal strip under the view heading. **My call:** keep it visible on mobile as a compact
scrollable row — unlike Settings, the Rules sections are far apart on a phone screen, so the
index earns its place there.

### 4. Delivery attempts are invisible

`deliveryTrail` (`views/inbox.js:82`) collapses `m.deliveries` to the latest attempt per
channel. The `deliveries` table holds every attempt with its timestamp and error, and the
browser already receives the full list (`app/database.py:281-292` attaches every row, ordered by
id; the columns are `channel`, `status`, `error`, `created_at`). A message that failed three
times shows one line.

**Behaviour wanted.** The collapsed line stays as the default; expanding it reveals each
attempt — channel, time, status, error. No new endpoint, no schema change.

**My call on when to show the expander:** only when a channel has more than one attempt. A single
successful delivery has nothing to expand, and a `<details>` that never opens is noise.

### 5. Classes used and never styled

`watch-meta` (`lib/alerts.js:69,70`), `timeline` (`index.html:206`) and `grow`
(`index.html:159`) appear in markup with no rule in `styles.css`. `history-slot` and
`js-phone-select` are JS hooks and legitimately need no styling.

`watch-meta` renders at browser defaults while its sibling `.watch-says` is styled — a visible
mismatch. `timeline` is an opportunity rather than a bug: the activity feed is a sequence in
time, so a rule running through the level dots is structure that carries information. `grow` is
dead — the "Try a message" grid is fixed at `1fr 2.4fr auto auto` (`styles.css:459`) and ignores
it.

### 6. Breakpoints that stop at the wrong size

`.rule-node`, `.channel-node` and `.sort-rule` keep multi-column grids at every width while
every comparable block (`.watch-card`, `.reading`, `.log`, `.letter`) collapses at 760px.
`.try-fields` and `.field-row` stay four-column between 761 and 1060px. `.phone-strip`
collapses at 760px while `.phone-body` collapses at 1060px.

### 7. Duplicate and dead rules

`.watch-list` is declared twice (`styles.css:471` and `styles.css:496`), and
`.watch-card { grid-template-columns: minmax(0, 1fr) }` at `styles.css:629` is a no-op because
the base rule never defines columns.

## The top of the Inbox: codes first

The dashboard is opened mainly to get a code out of a message before it expires. Right now the
code hero (`index.html:82`) sits below the phone strip and is `hidden` whenever no code has
arrived in the last ten minutes (`views/code-hero.js:7-11`), so most of the time the top of the
Inbox is a phone heading and an empty space where the codes should be.

**Behaviour wanted.** The codes panel is pinned at the very top of the Inbox — above the phone
strip and above the conversation list — and it is always there:

- **A live code.** The existing card: digits in groups of three or four, sender, source phone,
  the ten-minute countdown ring, a Copy button. This is unchanged; it is just never demoted.
- **A code that has passed the ten minutes.** The card stays, the ring goes, and the meta line
  says plainly how long ago it arrived. No card disappears under the user's hands.
- **No codes at all.** The panel shows an empty state that says where codes come from, in the
  interface's own voice, not a blank gap.
- **Recent codes.** Under the main card, a short list of the previous codes — sender, age, copy —
  so the second-newest is one glance away rather than a scroll through the inbox. Every message
  the dashboard already loads carries an `otp_code` field, so this list is derived from data the
  browser has; no new endpoint.

The phone strip moves below it and becomes one compact line: name, status pill, battery, signal,
sparkline. The full phone treatment stays on the Phone page.

**My calls here:** four previous codes in the list; the expired code keeps its digits visible
rather than being blanked, because an expired OTP is still worth reading if the service allows a
retry; the panel is pinned regardless of the active filters, so filtering by category never hides
the code you came for.

## Making it faster to use every day

**Baseline.** There are no global shortcuts today — the only `keydown` listener in the frontend
is the modal's dismiss handler (`lib/modal.js:20`). Reaching the Phone watch section from the
inbox currently means: click Rules, scroll past the wire diagram and the try form. Searching for
a code means clicking the search box by hand. These are the taps the shortcuts remove.

**Keyboard.** `/` focuses inbox search, `Esc` clears it, `j` and `k` move between messages, `c`
copies the newest code, `?` opens a short list of the shortcuts. Nothing that conflicts with a
typing field — every shortcut is inert when a text field has focus. The `?` sheet is a plain
dialog using the existing modal pattern.

**My calls here:** shortcuts apply only while the Inbox view is active, so they cannot surprise
someone filling in a Settings form; `j`/`k` move through the conversation list in the order it is
currently filtered, not through the thread; `/` switches to the Inbox if you are on another view
before focusing search.

**Density.** A letter currently occupies roughly 90px of vertical space. Tighten it and replace
the repeated per-message date with a day divider, matching how Activity already groups by day.
The time rail stays; the day appears once, not per letter.

**Filter noise.** Category chips with a count of zero are shown. Hide them.

## How these choices were made

The palette, typefaces and the airmail metaphor were set in the earlier redesign and are kept
because they are specific to this product: a relay is about mail arriving. The changes above are
all either corrections (the wires, the tools, the history) or hierarchy corrections (the strip,
the Rules index, the day dividers). Each one is traceable to a defect observed in the running
dashboard, not to a preference about how dashboards usually look.

## Left to the builder

Exact CSS values, the ordering of shortcuts, and whether the Rules index is a nav strip or a
sticky rail are the builder's call, as long as the behaviour described above holds and nothing
introduces a build step, a dependency, or inline styles.

## Calls I made that you should check

These are mine, not yours, and each is reversible:

1. **Codes stay on screen after they expire.** The card keeps the digits and drops the ring
   instead of vanishing at the ten-minute mark.
2. **Four previous codes in the recent list.**
3. **The codes panel ignores the active filters.** A category filter never hides the code you
   came for.
4. **Shortcuts are Inbox-only.** They do nothing on Rules, Activity or Settings.
5. **Zero-count category chips are hidden.** They come back the moment a message lands in that
   category.
6. **The Rules index stays on mobile.** Settings hides its index below 760px; Rules keeps a
   compact version.
7. **The activity feed gets a rule running through the level dots.** The feed is a sequence in
   time, so the line is structure, not ornament — but it is the only place this design adds a new
   visual device.
