# Dashboard UI Improvements Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Fix seven defects in the dashboard frontend, put codes at the top of the Inbox, and add Inbox keyboard shortcuts — without a framework, a build step, or any change to the API contract.

**Architecture:** All work is in `static/`. Every task is verified by a new headless-Chrome assertion harness (`tools/ui-check.mjs`) that runs DOM assertions against a throwaway copy of the relay seeded with known data, so a reviewer gets a PASS/FAIL line instead of a screenshot.

**Tech Stack:** Vanilla ES modules (no bundler), CSS custom properties, FastAPI + SQLite (untouched), Node built-ins (`fetch`, `WebSocket`) for the harness.

**Spec:** `docs/superpowers/specs/2026-10-24-ui-improvements-design.md`

## Global Constraints

- No framework, no build step, no new dependency. The harness uses Node built-ins only.
- No change to `/api/sms`, `/api/heartbeat`, the auth headers, or any endpoint shape — the Android app is deployed separately.
- CSP is `default-src 'self'`: no inline `<script>`, no `style="..."` attributes. Set `el.style.x` from JS or use a class.
- Escape every interpolated value with `escapeHtml()`.
- All API calls go through `api()`.
- `lib/` never imports a view. Only `app.js` and `lib/events.js` may import views. The import graph stays acyclic.
- DB access only through `app/database.py` helpers with parameterized SQL (not exercised by this plan).
- Never run the harness against the real working directory: it copies `main.py app static` to a temp dir, where there is no `.sms-relay-settings.json` and no real channels, so seeding cannot send a real email.
- Never point test channels at real services (ntfy.sh, api.telegram.org).
- Status colours always come with an icon or a label.
- Python 3.12 is the syntax floor (Docker), local venv is 3.14.
- Every frontend file edited here must end up on `?v=13` and `CACHE = "sms-relay-v13"` — Task 12 does the bump once, at the end.

## Review Focus

These are the inputs the spec implies but no single happy-path test covers. Each gets a case in the task that owns the code.

1. **No phone registered yet** — the routing diagram still draws, from the placeholder node. (Task 4)
2. **A rule whose `match_device` names a phone that was removed** — no wire to a node that no longer exists, and the rule must not appear to be fed by every phone. (Task 4)
3. **A code older than `CODE_TTL_SECONDS`** — the panel stays, the ring is gone, the age is stated in words. (Task 2)
4. **A dismissed code** — it never returns, and the panel falls to the next code or the empty state. (Task 2)
5. **Shortcuts while a text field or an open `<dialog>` has focus** — nothing happens. (Task 11)
6. **An SSE `delivery` event whose payload has no `created_at`** — the attempt line must not print an empty timestamp. (Task 7)
7. **Single-phone install** — no extra wires, no phone filter. (Task 3)
8. **A codes panel with nothing in it** — the airmail stripe (the one bold device) must not frame an empty panel. (Task 2)
9. **SSE reconnect** — the codes list is refetched, because SSE has no backfill. (Task 2)

---

## File map

| File | Role | Tasks |
|---|---|---|
| `tools/ui-check.mjs` | CDP driver: set viewport/theme, navigate, evaluate an assertion, print PASS/FAIL | 1 |
| `tools/ui-check.sh` | One command: temp copy → server → seed → Chrome → assertions → teardown | 1 |
| `tools/seed.sh` | Two phones, four messages (two codes, one stale, one old), delivery rows | 1 |
| `tests/ui/cases.mjs` | The assertion list; grows with each task | 1–11 |
| `static/index.html` | Codes panel order, Rules index, section ids, drop `grow` | 2, 6, 10, 12 |
| `static/views/code-hero.js` | The codes panel: live / expired / empty states, recent list, `copyLatestCode()` | 2 |
| `static/lib/devices.js` | Compact strip markup | 3 |
| `static/views/routing.js` | Per-phone source keys, wires, route highlighting, Rules index listener | 4, 6 |
| `static/styles.css` | Codes panel states, mobile band, Rules index, attempt history, day dividers, breakpoints, `watch-meta`, `timeline` | 2, 5, 6, 7, 8, 9, 10, 11 |
| `static/views/inbox.js` | `deliveryTrail` history, day dividers, `handleInboxKey` | 7, 8, 11 |
| `static/lib/events.js` | Refetch codes on connect; carry `created_at` on delivery events | 2, 7 |
| `static/lib/categories.js` | Skip chips for empty categories | 9 |
| `static/lib/modal.js` | `shortcutSheet(rows)` | 11 |
| `static/app.js` | Global `keydown` wiring | 11 |
| `static/sw.js` | `CACHE` bump | 12 |
| `CLAUDE.md` | Document the harness in the Testing section | 1 |

---

## Task 1: Headless UI check harness

**Files:**
- Create: `tools/ui-check.mjs`, `tools/ui-check.sh`, `tools/seed.sh`, `tests/ui/cases.mjs`
- Modify: `CLAUDE.md` (Testing section)

**Interfaces:**
- Produces: `cases: Array<{ name: string, view: string, width?: number, height?: number, dark?: boolean, wait?: number, setup?: string, keys?: Array<{key: string, code: string}>, check: string }>` — `check` is a JS expression evaluated in the page and must return `true` to pass. `setup` runs before the check; `keys` are dispatched through `Input.dispatchKeyEvent` before the check.
- Produces: `tools/ui-check.sh` exits 0 when every case passes, 1 otherwise. Env: `PORT` (8765), `CDP_PORT` (9223), `DEVICES` (2), `ONLY` (comma-separated case names).

- [ ] **Step 1: Write `tools/seed.sh`**

Takes `BASE` and `TOKEN` as `$1`/`$2`. Posts `DEVICES` heartbeats (2 by default; `DEVICES=1` posts only `Samsung Galaxy S22`, `DEVICES=0` posts none) using the exact payload in `docs/companion_app_protocol.md`, then four SMS to `/api/sms`:

| sender | message | timestamp |
|---|---|---|
| `HDFC Bank` | `Your OTP is 482913. It expires in 10 minutes.` | now − 2 min |
| `Chase` | `Verification code 7391 is valid for 30 minutes.` | now − 25 min |
| `Netflix` | `Your subscription renewal was successful.` | now − 4 h |
| `Amazon` | `Order #4412 has shipped. Track it in the app.` | now − 3 days |

Capture the returned ids (`{"status":"success","id":N}`) and insert delivery rows for the first message with `sqlite3 sms_archive.db`: two `failed` rows (`ntfy`, error `Connection refused`) then one `sent` row (`email`). All timestamps in epoch **milliseconds** for the API, ISO text for `created_at`.

The Rules page has nothing to render unless the seed also creates one watch rule and one sorting rule — later tasks assert on `.watch-meta` and `.sort-rule`, which do not exist on a fresh install:

```json
POST /watch-rules       {"name":"Low battery","device":null,"metric":"battery_level","operator":"below","threshold":20,"require_not_charging":false,"channels":[],"repeat_minutes":0,"notify_recovery":true,"enabled":true}
POST /category-rules    {"name":"Delivery notices","enabled":true,"position":0,"match_sender":"","match_body":"shipped","category":"low"}
```

- [ ] **Step 2: Write `tools/ui-check.sh`**

Sequence: `T=$(mktemp -d)`, copy `main.py app static` from the repo root, start `${PYTHON:-.venv/bin/python} main.py` with `SMS_API_TOKEN=tokA SMS_ADMIN_TOKEN=adm SMS_PORT=$PORT`, wait for `GET /api/health`, run `tools/seed.sh http://127.0.0.1:$PORT tokA`, start Chrome with `--headless=new --remote-debugging-port=$CDP_PORT --user-data-dir=$T/chrome --no-sandbox --disable-gpu about:blank`, run `node tools/ui-check.mjs --base http://127.0.0.1:$PORT --cdp http://127.0.0.1:$CDP_PORT`, then kill both and `rm -rf "$T"`. `CHROME` env overrides the Chrome path.

- [ ] **Step 3: Write `tools/ui-check.mjs`**

Reads `--base`, `--cdp`, `--only`. Connects to the first target from `${cdp}/json/list` over `WebSocket`, enables `Page`, `Runtime`, `Log`, collects console/`Log.entryAdded` errors into an array. For each case: `Emulation.setDeviceMetricsOverride` (`mobile: width < 500`), `Emulation.setEmulatedMedia` with the case's theme, `Page.navigate` to `${base}/dashboard/#${view}`, sleep `wait ?? 2500`, run `setup` if present, sleep 600, dispatch each `keys` entry with `Input.dispatchKeyEvent({ type: "keydown", key, code })`, then `Runtime.evaluate({ expression: check, returnByValue: true })`. A case passes when the value is `true` and no console errors were seen. Print `PASS`/`FAIL` plus the returned value; exit 1 if any failed.

- [ ] **Step 4: Add two smoke cases to `tests/ui/cases.mjs`**

`inbox-loads` (`view: "inbox"`, check: `!!document.querySelector(".inbox")`) and `rules-loads` (`view: "rules"`, check: `!!document.getElementById("flow")`).

- [ ] **Step 5: Run it and confirm it passes**

Run: `DEVICES=2 tools/ui-check.sh`
Expected: two `PASS` lines, exit 0. If Chrome is not at the default path, set `CHROME`.

- [ ] **Step 6: Document the harness in CLAUDE.md**

Under `## Testing`, add one numbered item: the harness is `tools/ui-check.sh`, it runs against a temp copy, and `ONLY=<case names>` narrows it.

- [ ] **Step 7: Commit**

```bash
git add tools/ tests/ui/ CLAUDE.md
git commit -m "feat: add headless DOM assertion harness for dashboard UI checks

Co-Authored-By: Claude Code <noreply@anthropic.com>"
```

---

## Task 2: Codes panel pinned to the top of the Inbox

**Files:**
- Modify: `static/index.html:81-82`, `static/lib/state.js:28` (add `recentCodes: []`), `static/views/code-hero.js`, `static/lib/events.js:31-48`, `static/app.js:12,109`, `static/styles.css:252-286`
- Test: `tests/ui/cases.mjs`

**Interfaces:**
- Consumes: `state.messages`, `CODE_TTL_SECONDS`, `state.dismissedCodes` (already exist).
- Produces: `loadCodes(): Promise<void>` — fetches `/messages?limit=20` **unfiltered** and sets `state.recentCodes` to messages with an `otp_code`, newest first, minus dismissed ones. `renderCodeHero({ arrived = false } = {}): void` — always renders (never sets `hidden`). `isLive(m): boolean`. `copyLatestCode(): Promise<boolean>`. New state field `state.recentCodes: Message[]`.

- [ ] **Step 1: Write the failing cases**

```js
{ name: "codes-panel-above-strip", view: "inbox",
  check: "document.querySelector('#view-inbox').children[0].id === 'codeHero'" },
{ name: "codes-panel-live-card", view: "inbox",
  check: "!!document.querySelector('#codeHero .code-digits') && !!document.querySelector('#codeHero .ring')" },
{ name: "codes-panel-recent-list", view: "inbox",
  check: "document.querySelectorAll('#codeHero .code-list li').length === 1" },
{ name: "codes-panel-unfiltered", view: "inbox",
  setup: "document.querySelector('#categoryChips button[data-category=\"spam\"]').click()",
  check: "!!document.querySelector('#codeHero .code-digits')" },
{ name: "codes-panel-expired", view: "inbox",
  setup: "document.querySelector('[data-hero-dismiss]').click()",
  check: "!!document.querySelector('#codeHero .code-digits') && !document.querySelector('#codeHero .ring') && /ago/i.test(document.querySelector('#codeHero .code-meta').textContent)" },
{ name: "codes-panel-empty", view: "inbox",
  setup: "document.querySelector('[data-hero-dismiss]').click(); document.querySelector('[data-hero-dismiss]').click()",
  check: "!!document.querySelector('#codeHero .codes-empty') && getComputedStyle(document.querySelector('#codeHero')).backgroundImage === 'none'" },
{ name: "codes-panel-dark-contrast", view: "inbox", dark: true,
  check: "!!document.querySelector('#codeHero .code-card')" },
```

- [ ] **Step 2: Run them and confirm they fail**

Run: `ONLY=codes-panel-above-strip,codes-panel-live-card,codes-panel-expired,codes-panel-empty tools/ui-check.sh`
Expected: FAIL — the panel is `hidden` and sits after the strip.

- [ ] **Step 3: Move the panel in `static/index.html`**

Put `<div class="code-hero" id="codeHero">` (no `hidden` attribute) on line 81, before `<div class="phone-strip" id="phoneStrip"></div>`.

- [ ] **Step 4: Rewrite the render path in `static/views/code-hero.js`**

Replace `freshCode()` with `isLive(m)`. `loadLatestCode()` becomes `loadCodes()` as specified above. `renderCodeHero()` picks `state.recentCodes[0]`; when it exists, render the existing card markup plus, if `state.recentCodes.length > 1`, `<ul class="code-list">` of the next four entries — each `<li>` with `sender`, an age from `timeTag(m.received_ts)`, and a `<button class="code-mini" type="button" data-copy-code="…">`. When there is no code, render `<div class="codes-empty"><strong>No codes yet</strong><p>Codes from your phone's SMS land here the moment they arrive.</p></div>`. Keep the `[data-hero-dismiss]` button. Add `aria-live="polite"` to the panel.

`isLive` decides only whether the ring is rendered; the card itself is rendered either way, and when `!isLive(m)` the meta line reads `Arrived ${timeTag(m.received_ts)}`.

- [ ] **Step 5: Wire dismiss and copy**

Extend the existing `#codeHero` click handler: `[data-hero-dismiss]` adds the id to `state.dismissedCodes` and calls `renderCodeHero()` (which now shows the next code, or the empty state); `[data-copy-code]` calls `copyText(code, "Code copied")`. Export `copyLatestCode()` returning `copyText(state.recentCodes[0]?.otp_code, "Code copied")` — it returns `false` when there is no code.

- [ ] **Step 6: Refetch codes on SSE connect and on the polling fallback**

In `static/lib/events.js`, import `loadCodes` from `../views/code-hero.js` and call it in the `hello` handler and inside the `setInterval` in `onerror`. This is required because SSE drops events rather than buffering them. In `static/app.js`, change `import { loadLatestCode, tickCodeHero }` to `import { loadCodes, tickCodeHero }` and the matching call in `boot()`.

Run: `grep -c "loadCodes" static/lib/events.js`
Expected: `3` (the import plus two call sites).

- [ ] **Step 7: Add the CSS**

In `styles.css` next to the `.code-hero` block: `.code-list { list-style: none; margin: 10px 0 0; padding: 0; display: grid; gap: 6px; }`, `.code-list li { display: flex; gap: 12px; align-items: center; }`, `.code-mini { border: 1px solid var(--rule); border-radius: var(--radius-sm); padding: 6px 10px; background: var(--sheet); font: 600 var(--t-sm)/1 var(--code); }`, `.codes-empty { padding: 16px 20px; background: var(--sheet); border-radius: 7px; color: var(--ink-2); }`, and `.code-hero.empty { background: var(--sheet); box-shadow: none; }` — the stripe is the one loud device, so an empty panel drops it. Set `hero.classList.toggle("empty", !m)` in `renderCodeHero()`.

- [ ] **Step 8: Run the cases and confirm they pass**

Run: `tools/ui-check.sh`
Expected: all cases PASS, including the two smoke cases.

- [ ] **Step 9: Confirm reduced motion still suppresses the arrival animation**

Run: `grep -n "prefers-reduced-motion" static/styles.css`
Expected: one rule matching `*` with `animation: none !important`, unchanged.

- [ ] **Step 10: Commit**

```bash
git add static/index.html static/lib/state.js static/views/code-hero.js static/lib/events.js static/app.js static/styles.css tests/ui/cases.mjs
git commit -m "feat: pin the codes panel to the top of the inbox

Co-Authored-By: Claude Code <noreply@anthropic.com>"
```

---

## Task 3: Compact phone strip

**Files:**
- Modify: `static/lib/devices.js:50-78`, `static/styles.css:227-249`
- Test: `tests/ui/cases.mjs`

**Interfaces:**
- Consumes: `statusPill(d)`, `batteryGlyph(level)`, `sparkline()`, `state.stripHistory`, `state.watchRules` — all existing.
- Produces: `renderPhoneStrip()` emits `#phoneStrip` as a single `.strip-line` row containing `.strip-name` (the device name plus the switcher), `statusPill(d)`, `<span class="strip-battery">`, `<span class="strip-signal">`, and `<div class="strip-spark">`.

- [ ] **Step 1: Write the failing cases**

```js
{ name: "strip-is-one-line", view: "inbox",
  check: "!!document.querySelector('#phoneStrip .strip-line') && !document.querySelector('#phoneStrip .strip-facts')" },
{ name: "strip-shows-battery-and-status", view: "inbox",
  check: "!!document.querySelector('#phoneStrip .strip-battery') && !!document.querySelector('#phoneStrip .status')" },
{ name: "single-phone-no-filter", view: "inbox",
  check: "document.getElementById('deviceFilter').hidden && !document.querySelector('#phoneStrip .phone-switch')" },
```

- [ ] **Step 2: Run them and confirm they fail**

Run: `ONLY=strip-is-one-line,single-phone-no-filter tools/ui-check.sh`
Expected: FAIL.

- [ ] **Step 3: Replace the strip markup**

In `renderPhoneStrip()`, emit one `<div class="strip-line">` wrapping the name, `statusPill(d)`, `phoneSwitcher("stripPhoneSelect")`, battery glyph + `<strong>%d%%</strong>`, signal, and — only when `watchTripped.length` — the tripped-alert fact. Drop "Checked in …". Keep the `strip-spark` block and the sparkline call unchanged. Keep the no-phone branch (`strip-empty`) as it is.

- [ ] **Step 4: Replace the strip CSS**

`.phone-strip { display: flex; gap: 16px; align-items: center; flex-wrap: wrap; margin-bottom: 18px; }` and `.strip-line { display: flex; gap: 12px; align-items: center; flex-wrap: wrap; min-width: 0; }`, `.strip-line h2 { font: 700 var(--t-lg)/1.2 var(--display); }`. Delete `.strip-name`, `.strip-facts`, `.strip-fact`, `.strip-fact.warn`, `.strip-fact strong` and give `.strip-battery` / `.strip-signal` the muted treatment the old facts had (`color: var(--ink-2)`, `strong` in `var(--ink)`, `.warn strong { color: var(--air-red); }`). Keep `.battery-glyph`, `.strip-spark`, `.strip-empty`. Remove the `.phone-strip` override in the 1060px media query; add `.strip-spark { width: 140px; }` in the 760px query.

- [ ] **Step 5: Run the cases and confirm they pass**

Run: `DEVICES=1 ONLY=strip-is-one-line,single-phone-no-filter tools/ui-check.sh && tools/ui-check.sh`
Expected: all PASS with one phone and with two.

- [ ] **Step 6: Commit**

```bash
git add static/lib/devices.js static/styles.css tests/ui/cases.mjs
git commit -m "refactor: compact the inbox phone strip into one line

Co-Authored-By: Claude Code <noreply@anthropic.com>"
```

---

## Task 4: Wires from every phone that feeds a rule

**Files:**
- Modify: `static/views/routing.js:40-44`, `static/views/routing.js:91-119`, `static/views/routing.js:124-136`
- Test: `tests/ui/cases.mjs`

**Interfaces:**
- Consumes: `state.devices` (array of device rows), `state.rules` (rows with `match_device`).
- Produces: `sourcesFor(rule: Rule | null): string[]` returning the source keys a rule can be fed by; `renderRoutingFlow()` sets `data-node="src-<index>"` on every source node; `highlightRoute(result)` lights every key in `sourcesFor(result.rule)`.

- [ ] **Step 1: Write the failing cases**

Seed order in `tools/seed.sh` is fixed: device 0 = `Samsung Galaxy S22`, device 1 = `Google Pixel 7`. `seed.sh` creates three rules through `POST /rules`, in this order — id 1 pinned to `Samsung Galaxy S22` via `match_device`, id 2 with no `match_device`, id 3 pinned to `Ghost Phone`, a device that is never registered:

```js
{ name: "wires-from-matching-phone-only", view: "rules",
  check: "!!document.querySelector('#flowWires path[data-from=\"src-0\"][data-to=\"rule-1\"]') && !document.querySelector('#flowWires path[data-from=\"src-1\"][data-to=\"rule-1\"]')" },
{ name: "wires-from-every-phone", view: "rules",
  check: "[...document.querySelectorAll('#flowWires path[data-to=\"rule-2\"]')].map(p => p.dataset.from).sort().join() === 'src-0,src-1'" },
{ name: "rule-with-dead-phone-wires-nothing", view: "rules",
  check: "document.querySelectorAll('#flowWires path[data-to=\"rule-3\"]').length === 0 && document.querySelector('[data-node=\"rule-3\"] .rule-desc').textContent.includes('no connected phone named Ghost Phone')" },
{ name: "fallback-wires-from-all", view: "rules",
  check: "document.querySelectorAll('#flowWires path[data-to=\"fallback\"]').length === 2" },
```

- [ ] **Step 2: Add the placeholder case, run separately**

With no phones registered at all, `renderRoutingFlow` still emits one source node (`Your phone`, `views/routing.js:39`), so the wires must still exist:

```js
{ name: "placeholder-still-wired", view: "rules",
  check: "document.querySelectorAll('#flowSource .source-node').length === 1 && document.querySelectorAll('#flowWires path[data-from=\"src-0\"]').length > 0" },
```

Run: `DEVICES=0 ONLY=placeholder-still-wired tools/ui-check.sh`
Expected: FAIL before the change (the node's key is `src`, not `src-0`), PASS after.

- [ ] **Step 3: Run the main cases and confirm they fail**

Run: `tools/ui-check.sh`
Expected: FAIL — there is only one `data-node="src"`, so `rule-1`'s single wire comes from `src` and `rule-2`'s from `src`.

- [ ] **Step 4: Add the three rules to `tools/seed.sh`**

Each is `POST /rules` with the same headers as the SMS posts:

```json
{"name":"Bank codes","enabled":true,"match_sender":"HDFC","match_body":"","match_device":"Samsung Galaxy S22","otp_only":false,"action":"forward","channel_ids":[],"match_category":"","position":0}
{"name":"Everything else","enabled":true,"match_sender":"","match_body":"","match_device":"","otp_only":false,"action":"forward","channel_ids":[],"match_category":"","position":1}
{"name":"Old phone rule","enabled":true,"match_sender":"","match_body":"","match_device":"Ghost Phone","otp_only":false,"action":"forward","channel_ids":[],"match_category":"","position":2}
```

- [ ] **Step 5: Give every source node its own key**

In `renderRoutingFlow`, emit `data-node="src-${i}"` for each phone, keeping `statusLabel(d)` and the placeholder text unchanged.

- [ ] **Step 6: Add `sourcesFor` and use it in `drawWires`**

```js
export function sourcesFor(rule) {
  // With no registered phone, renderRoutingFlow still emits one placeholder source, keyed src-0.
  const keys = state.devices.length ? state.devices.map((_, i) => `src-${i}`) : ["src-0"];
  if (!rule || !rule.match_device) return keys;
  return state.devices.map((d, i) => d.device_name === rule.match_device ? `src-${i}` : null).filter(Boolean);
}
```

Review Focus item 2: a rule pinned to a phone that is not registered returns no sources, so it draws
no wires — the rule can never fire, and wiring it to every phone would say the opposite. The rule
card has to explain itself, so in `describeRule` replace
`if (r.match_device && multiPhone()) conds.push(...)` with:

```js
if (r.match_device) {
  const connected = state.devices.some((d) => d.device_name === r.match_device);
  conds.push(connected
    ? `it came from <b>${escapeHtml(r.match_device)}</b>`
    : `no connected phone named <b>${escapeHtml(r.match_device)}</b> has sent anything`);
}
```

Replace `link("src", \`rule-${r.id}\`, !r.enabled)` with `for (const key of sourcesFor(r)) link(key, \`rule-${r.id}\`, !r.enabled);`, and replace `link("src", "fallback", false)` with `for (const key of sourcesFor(null)) link(key, "fallback", false);`.

- [ ] **Step 7: Make highlighting follow the same keys**

In `highlightRoute`, replace the literal `"src"` in the final loop with `...sourcesFor(result.rule)`.

- [ ] **Step 8: Run the cases and confirm they pass**

Run: `tools/ui-check.sh && DEVICES=0 ONLY=placeholder-still-wired tools/ui-check.sh`
Expected: all PASS.

- [ ] **Step 9: Commit**

```bash
git add static/views/routing.js tools/seed.sh tests/ui/cases.mjs
git commit -m "fix: draw a routing wire from every phone that can feed a rule

Co-Authored-By: Claude Code <noreply@anthropic.com>"
```

---

## Task 5: Search and filters survive on mobile

**Files:**
- Modify: `static/styles.css:617-620`
- Test: `tests/ui/cases.mjs`

**Interfaces:**
- Consumes: the existing `.inbox.thread-open` class set by `views/inbox.js:63`.
- Produces: nothing new; only CSS.

- [ ] **Step 1: Write the failing cases**

```js
{ name: "mobile-tools-visible", view: "inbox", width: 390, height: 844,
  setup: "document.querySelector('.conv:not(.all)').click()",
  check: "getComputedStyle(document.querySelector('.conv-tools')).display !== 'none'" },
{ name: "mobile-conv-list-hidden", view: "inbox", width: 390, height: 844,
  setup: "document.querySelector('.conv:not(.all)').click()",
  check: "getComputedStyle(document.querySelector('.conv-list')).display === 'none'" },
{ name: "desktop-conv-list-visible", view: "inbox", width: 1440, height: 1000,
  setup: "document.querySelector('.conv:not(.all)').click()",
  check: "getComputedStyle(document.querySelector('.conv-list')).display !== 'none'" },
```

- [ ] **Step 2: Run them and confirm the first two fail**

Run: `ONLY=mobile-tools-visible,desktop-conv-list-visible tools/ui-check.sh`
Expected: `mobile-tools-visible` FAIL (the pane is `display: none`), the desktop case PASS.

- [ ] **Step 3: Change the media query**

Replace `.inbox.thread-open .conv-pane { display: none; }` with:

```css
.inbox.thread-open .conv-pane { border-right: 0; }
.inbox.thread-open .conv-list { display: none; }
```

- [ ] **Step 4: Run the cases and confirm they pass**

Run: `tools/ui-check.sh`
Expected: all PASS.

- [ ] **Step 5: Commit**

```bash
git add static/styles.css tests/ui/cases.mjs
git commit -m "fix: keep inbox tools reachable when a thread is open on mobile

Co-Authored-By: Claude Code <noreply@anthropic.com>"
```

---

## Task 6: Rules page index

**Files:**
- Modify: `static/index.html:130-184`, `static/views/routing.js` (end of file), `static/styles.css:520-525`
- Test: `tests/ui/cases.mjs`

**Interfaces:**
- Consumes: existing ids `#flow` and `#previewForm`.
- Produces: `section.rule-block` ids `watchSection` and `sortSection`; a `.rules-index` nav with four buttons carrying `data-section`.

- [ ] **Step 1: Write the failing cases**

```js
{ name: "rules-index-present", view: "rules",
  check: "document.querySelectorAll('.rules-index [data-section]').length === 4" },
{ name: "rules-index-targets-exist", view: "rules",
  check: "[...document.querySelectorAll('.rules-index [data-section]')].every(b => document.getElementById(b.dataset.section))" },
{ name: "rules-index-visible-mobile", view: "rules", width: 390, height: 844,
  check: "getComputedStyle(document.querySelector('.rules-index')).display !== 'none'" },
```

- [ ] **Step 2: Run them and confirm they fail**

Run: `ONLY=rules-index-present tools/ui-check.sh`
Expected: FAIL (no such element).

- [ ] **Step 3: Add the ids and the nav in `static/index.html`**

Add `id="watchSection"` to the Phone watch `section.rule-block` and `id="sortSection"` to the sorting one. Immediately after the Rules `view-head`, insert:

```html
<nav class="rules-index" aria-label="Rules sections">
  <button type="button" data-section="flow">Where messages go</button>
  <button type="button" data-section="previewForm">Try a message</button>
  <button type="button" data-section="watchSection">Phone watch</button>
  <button type="button" data-section="sortSection">Message sorting</button>
</nav>
```

- [ ] **Step 4: Register the handler in `views/routing.js`**

```js
for (const button of $$(".rules-index [data-section]")) {
  button.addEventListener("click", () =>
    document.getElementById(button.dataset.section)?.scrollIntoView({ behavior: "smooth", block: "start" }));
}
```

- [ ] **Step 5: Add the CSS**

```css
.rules-index { position: sticky; top: 84px; z-index: 3; display: flex; gap: 6px; flex-wrap: wrap; margin-bottom: 18px; }
.rules-index button { border: 1px solid var(--rule); border-radius: var(--radius-sm); padding: 7px 12px; background: var(--sheet); color: var(--ink-2); font-weight: 600; }
.rules-index button:hover { border-color: var(--ink-2); color: var(--ink); }
.flow, .try, .rule-block { scroll-margin-top: 100px; }
```

The sticky offset is `84px` — the same value `.settings-index` uses (`styles.css:522`) — so the two in-page indices sit at the same height under the fixed topbar.

In the 760px query add `.rules-index { top: 60px; overflow-x: auto; }`.

- [ ] **Step 6: Run the cases and confirm they pass**

Run: `tools/ui-check.sh`
Expected: all PASS.

- [ ] **Step 7: Commit**

```bash
git add static/index.html static/views/routing.js static/styles.css tests/ui/cases.mjs
git commit -m "feat: add a sticky section index to the rules page

Co-Authored-By: Claude Code <noreply@anthropic.com>"
```

---

## Task 7: Show every delivery attempt

**Files:**
- Modify: `static/views/inbox.js:82-92`, `static/lib/events.js:63`, `static/styles.css:343`
- Test: `tests/ui/cases.mjs`

**Interfaces:**
- Consumes: `m.deliveries` — array of `{channel, status, error, created_at}` ordered by id.
- Produces: `deliveryTrail(deliveries: Delivery[]): string` returns the collapsed "Sent to X" line plus, for each channel with more than one attempt, `<details class="attempts"><summary>3 attempts</summary><ul><li>…</li></ul></details>`.

- [ ] **Step 1: Write the failing cases**

```js
{ name: "attempt-history-present", view: "inbox",
  setup: "document.querySelector('.conv:not(.all)').click()",
  check: "document.querySelectorAll('.letter details.attempts').length === 1" },
{ name: "attempt-history-rows", view: "inbox",
  setup: "document.querySelector('.conv:not(.all)').click()",
  check: "document.querySelectorAll('.letter details.attempts li').length === 3" },
{ name: "attempt-history-times", view: "inbox",
  setup: "document.querySelector('.conv:not(.all)').click()",
  check: "[...document.querySelectorAll('.letter details.attempts li')].every(li => /\\d/.test(li.textContent))" },
{ name: "no-expander-for-single-send", view: "inbox",
  setup: "document.querySelector('.conv.all').click()",
  check: "document.querySelectorAll('.letter details.attempts').length === 1" },
```

- [ ] **Step 2: Run them and confirm they fail**

Run: `ONLY=attempt-history-present tools/ui-check.sh`
Expected: FAIL — `details.attempts` does not exist.

- [ ] **Step 3: Group by channel in `deliveryTrail`**

Keep the latest-per-channel collapsed line. Build `byChannel: Map<string, Delivery[]>`; for each entry with `list.length > 1`, append a `<details class="attempts">` whose summary is `${list.length} attempts` and whose rows are `<li><b>${escapeHtml(d.channel)}</b> ${escapeHtml(d.status)} — ${escapeHtml(d.error || "")} <span class="attempt-time">${timeTag(new Date(d.created_at).getTime()/1000)}</span></li>`, newest first. Wrap the whole thing in `<span class="trail">` so the trail stays one flex item.

- [ ] **Step 4: Stop inventing a blank timestamp in `events.js`**

Change the `delivery` handler's synthesized entry from `{ …, created_at: "" }` to `{ …, created_at: d.created_at || new Date().toISOString() }`.

- [ ] **Step 5: Add the CSS**

`.letter-trail .trail { display: flex; gap: 8px; align-items: flex-start; flex-wrap: wrap; }`, `details.attempts { margin-top: 6px; }`, `details.attempts summary { color: var(--ink-3); font-size: var(--t-xs); font-weight: 600; }`, `details.attempts ul { list-style: none; margin: 6px 0 0; padding: 0; display: grid; gap: 4px; font-size: var(--t-xs); color: var(--ink-2); }`, `.attempt-time { color: var(--ink-3); }`.

- [ ] **Step 6: Run the cases and confirm they pass**

Run: `tools/ui-check.sh`
Expected: all PASS.

- [ ] **Step 7: Commit**

```bash
git add static/views/inbox.js static/lib/events.js static/styles.css tests/ui/cases.mjs
git commit -m "feat: show every delivery attempt for a message

Co-Authored-By: Claude Code <noreply@anthropic.com>"
```

---

## Task 8: Tighter letters and day dividers

**Files:**
- Modify: `static/views/inbox.js:100-129`, `static/views/inbox.js:140-147`, `static/styles.css:323-335`
- Test: `tests/ui/cases.mjs`

**Interfaces:**
- Consumes: `state.messages` (newest first), `dayFmt` from `lib/format.js`.
- Produces: `renderThread()` inserts `<div class="day-divider"><span>${dayFmt.format(date)}</span></div>` before the first letter of each day; `messageHtml(m)` no longer renders the date in `.when`.

- [ ] **Step 1: Write the failing cases**

```js
{ name: "day-dividers", view: "inbox",
  setup: "document.querySelector('.conv.all').click()",
  check: "document.querySelectorAll('.day-divider').length === 2" },
{ name: "no-per-letter-date", view: "inbox",
  setup: "document.querySelector('.conv.all').click()",
  check: "document.querySelector('.letter .when span:not(.sr-only)') === null" },
```

- [ ] **Step 2: Run them and confirm they fail**

Run: `ONLY=day-dividers,no-per-letter-date tools/ui-check.sh`
Expected: FAIL.

- [ ] **Step 3: Group by day in `renderThread`**

Map each message to `new Date(m.received_ts * 1000)` and emit the divider when the day string differs from the previous message's. Build the thread string in one pass; keep the existing `load-more` block at the end.

- [ ] **Step 4: Drop the date from `messageHtml`**

Delete `<span>${escapeHtml(dayFmt.format(date))}</span>` from `.when`.

- [ ] **Step 5: Add the CSS**

`.day-divider { margin: 18px 0 6px; color: var(--ink-2); font: 650 var(--t-sm)/1 var(--display); }`, `.day-divider:first-child { margin-top: 0; }`. Change `.letter` padding from `20px 0` to `14px 18px` (the horizontal inset is what keeps message
text off the pane's right border) and `.letter-trail` margin-top from `10px` to `8px`.

- [ ] **Step 6: Run the cases and confirm they pass**

Run: `tools/ui-check.sh`
Expected: all PASS.

- [ ] **Step 7: Commit**

```bash
git add static/views/inbox.js static/styles.css tests/ui/cases.mjs
git commit -m "refactor: group inbox letters by day and tighten letter spacing

Co-Authored-By: Claude Code <noreply@anthropic.com>"
```

---

## Task 9: Breakpoints and filter noise

**Files:**
- Modify: `static/styles.css:433,445,459,496,582-589,590-634`, `static/lib/categories.js:29-31`
- Test: `tests/ui/cases.mjs`

**Interfaces:**
- Consumes: existing classes `.rule-node`, `.channel-node`, `.sort-rule`, `.try-fields`, `.field-row`, `.cat-chips`.
- Produces: nothing new; behaviour only.

- [ ] **Step 1: Write the failing cases**

The seed puts four messages across three of the five categories, so at least one chip is always empty and this assertion is not vacuous.

```js
{ name: "rule-node-collapses", view: "rules", width: 700, height: 900,
  check: "getComputedStyle(document.querySelector('.rule-node')).gridTemplateColumns.split(' ').length === 1" },
{ name: "channel-node-collapses", view: "rules", width: 700, height: 900,
  check: "getComputedStyle(document.querySelector('.channel-node')).gridTemplateColumns.split(' ').length === 1" },
{ name: "sort-rule-collapses", view: "rules", width: 700, height: 900,
  check: "getComputedStyle(document.querySelector('.sort-rule')).gridTemplateColumns.split(' ').length === 1" },
{ name: "try-fields-collapses-midwidth", view: "rules", width: 1000, height: 900,
  check: "getComputedStyle(document.querySelector('.try-fields')).gridTemplateColumns.split(' ').length === 2" },
{ name: "empty-category-chips-hidden", view: "inbox",
  check: "[...document.querySelectorAll('#categoryChips button')].every(b => b.dataset.category === '' || !!b.querySelector('.chip-count'))" },
```

- [ ] **Step 2: Run them and confirm they fail**

Run: `ONLY=rule-node-collapses,empty-category-chips-hidden tools/ui-check.sh`
Expected: FAIL.

- [ ] **Step 3: Add the collapses**

In the `@media (max-width: 760px)` block: `.rule-node { grid-template-columns: minmax(0, 1fr); }`, `.channel-node { grid-template-columns: minmax(0, 1fr); }`, `.sort-rule { grid-template-columns: minmax(0, 1fr); }`. In the existing `@media (max-width: 1060px)` block: `.try-fields { grid-template-columns: minmax(0, 1fr) minmax(0, 1fr); }` and `.field-row { grid-template-columns: minmax(0, 1fr); }`.

- [ ] **Step 4: Skip empty category chips**

In `renderCategoryChips`, filter before mapping: `(state.categories || []).filter((c) => c.count > 0)`. The "All" chip stays.

- [ ] **Step 5: Run the cases and confirm they pass**

Run: `tools/ui-check.sh`
Expected: all PASS.

- [ ] **Step 6: Commit**

```bash
git add static/styles.css static/lib/categories.js tests/ui/cases.mjs
git commit -m "fix: collapse rule, channel and sorting blocks at the right widths

Co-Authored-By: Claude Code <noreply@anthropic.com>"
```

---

## Task 10: Unstyled and duplicated CSS

**Files:**
- Modify: `static/index.html:159`, `static/styles.css:471,496,629`, plus new rules for `.watch-meta` and `.timeline`
- Test: `tests/ui/cases.mjs`

**Interfaces:**
- Consumes: `watch-meta` emitted by `static/lib/alerts.js:69-70`; `<div class="timeline" id="logList">` in `static/index.html:206`.
- Produces: nothing new; rules only.

- [ ] **Step 1: Write the failing cases**

```js
{ name: "watch-meta-styled", view: "rules",
  check: "!!document.querySelector('.watch-meta') && getComputedStyle(document.querySelector('.watch-meta')).color === getComputedStyle(document.querySelector('.watch-says')).color" },
{ name: "timeline-has-rule", view: "activity",
  check: "getComputedStyle(document.querySelector('.timeline'), '::before').content !== 'none'" },
{ name: "grow-class-gone", view: "rules",
  check: "document.querySelector('#previewForm .field.grow') === null" },
```

- [ ] **Step 2: Run them and confirm they fail**

Run: `ONLY=watch-meta-styled,timeline-has-rule,grow-class-gone tools/ui-check.sh`
Expected: FAIL.

- [ ] **Step 3: Style them**

`watch-meta { color: var(--ink-2); font-size: var(--t-xs); }` next to `.watch-says`. For the activity feed: `.timeline { position: relative; }` and `.timeline::before { content: ""; position: absolute; left: 75px; top: 10px; bottom: 10px; width: 1px; background: var(--rule); }` — 75px is the centre of the dot column (`56px` time + `12px` gap + `7px` half-dot). In the 760px query set `left: 62px` for the `48px 12px` grid.

- [ ] **Step 4: Remove the dead markup and rules**

Drop `grow` from `<label class="field grow">` in `index.html`. Delete the second `.watch-list` declaration (keep the one with `list-style: none; margin: 0; padding: 0;`) and delete `.watch-card { grid-template-columns: minmax(0, 1fr); }` from the 760px query, since `.watch-card` never defines columns.

- [ ] **Step 5: Run the cases and verify the deletions**

Run: `tools/ui-check.sh && grep -c "^\.watch-list" static/styles.css`
Expected: all PASS; grep prints `1`.

- [ ] **Step 6: Commit**

```bash
git add static/index.html static/styles.css tests/ui/cases.mjs
git commit -m "fix: style watch-meta and the activity timeline, drop dead CSS

Co-Authored-By: Claude Code <noreply@anthropic.com>"
```

---

## Task 11: Inbox keyboard shortcuts

**Files:**
- Create: nothing new
- Modify: `static/views/inbox.js` (end of file), `static/lib/modal.js`, `static/app.js:1-18,119`
- Test: `tests/ui/cases.mjs`

**Interfaces:**
- Consumes: `$$(".conv")` buttons, `#searchInput`, `onSearch` (already exported), `copyLatestCode()` from `views/code-hero.js` (Task 2).
- Produces: `handleInboxKey(event: KeyboardEvent): boolean` in `views/inbox.js` — returns true when it handled the key. `shortcutSheet(rows: Array<{key: string, what: string}>): void` in `lib/modal.js`.

- [ ] **Step 1: Write the failing cases**

```js
{ name: "slash-focuses-search", view: "inbox",
  keys: [{ key: "/", code: "Slash" }],
  check: "document.activeElement.id === 'searchInput'" },
{ name: "esc-clears-search", view: "inbox",
  setup: "document.getElementById('searchInput').value = 'otp'",
  keys: [{ key: "Escape", code: "Escape" }],
  check: "document.getElementById('searchInput').value === ''" },
{ name: "j-k-walk-conversations", view: "inbox",
  keys: [{ key: "j", code: "KeyJ" }, { key: "j", code: "KeyJ" }],
  check: "[...document.querySelectorAll('.conv')].findIndex(c => c.classList.contains('active')) === 2" },
{ name: "c-copies-newest-code", view: "inbox",
  keys: [{ key: "c", code: "KeyC" }],
  check: "!!document.querySelector('#toasts .toast')" },
{ name: "question-opens-shortcut-sheet", view: "inbox",
  keys: [{ key: "?", code: "ShiftKeySlash" }],
  check: "document.getElementById('modal').open && !!document.querySelector('#modal kbd')" },
{ name: "shortcut-inert-in-a-field", view: "settings",
  setup: "document.getElementById('webhookUrl').focus()",
  keys: [{ key: "j", code: "KeyJ" }],
  check: "document.activeElement.id === 'webhookUrl'" },
{ name: "shortcut-inert-in-a-dialog", view: "rules",
  setup: "document.getElementById('addRule').click()",
  keys: [{ key: "j", code: "KeyJ" }],
  check: "document.getElementById('modal').open && document.querySelector('.conv.all').classList.contains('active')" },
```

- [ ] **Step 2: Run them and confirm they fail**

Run: `ONLY=slash-focuses-search,c-copies-newest-code tools/ui-check.sh`
Expected: FAIL.

- [ ] **Step 3: Add `handleInboxKey` to `views/inbox.js`**

```js
export function handleInboxKey(event) {
  const items = $$(".conv");
  if (!items.length) return false;
  const current = items.findIndex((c) => c.classList.contains("active"));
  const step = event.key === "j" ? 1 : -1;
  const next = Math.min(items.length - 1, Math.max(0, (current < 0 ? 0 : current) + step));
  items[next].click();
  return true;
}
```

`j`/`k` reuse the existing `.conv` click handler, so opening a thread, marking it read and loading messages behave exactly as a mouse click. `c` is handled in `app.js` rather than here, because `views/code-hero.js` already imports `views/inbox.js` and the graph must stay acyclic.

- [ ] **Step 4: Add `shortcutSheet` to `lib/modal.js`**

Build a `<dl>` of rows, each `<dt><kbd>${escapeHtml(row.key)}</kbd></dt><dd>${escapeHtml(row.what)}</dd>`, then `modal.innerHTML = …; modal.showModal();`. `<kbd>` needs a CSS rule: `kbd { font: 600 var(--t-sm)/1 var(--code); border: 1px solid var(--rule); border-radius: 4px; padding: 2px 6px; background: var(--sheet-2); }`.

- [ ] **Step 5: Wire the global listener in `app.js`**

Import `handleInboxKey` from `views/inbox.js`, `onSearch` from `views/inbox.js`, and `shortcutSheet` from `lib/modal.js`, and register:

```js
const SHORTCUTS = [
  { key: "/", what: "Search messages" },
  { key: "Esc", what: "Clear the search" },
  { key: "j", what: "Next conversation" },
  { key: "k", what: "Previous conversation" },
  { key: "c", what: "Copy the newest code" },
  { key: "?", what: "This list" },
];

document.addEventListener("keydown", (event) => {
  if (event.metaKey || event.ctrlKey || event.altKey) return;
  if (document.getElementById("modal").open) return;
  const field = event.target;
  const isField = field instanceof HTMLElement && ["INPUT", "TEXTAREA", "SELECT"].includes(field.tagName);
  if (event.key === "Escape") {
    if (isField && field.type === "search") { field.value = ""; state.q = ""; onSearch(); }
    return;
  }
  if (isField) return;
  if (event.key === "?") { shortcutSheet(SHORTCUTS); return; }
  if (state.view !== "inbox") return;
  if (event.key === "/") { event.preventDefault(); document.getElementById("searchInput").focus(); return; }
  if (event.key === "c") { copyLatestCode(); return; }
  if (event.key === "j" || event.key === "k") handleInboxKey(event);
});
```

Shortcuts are Inbox-only by the `state.view !== "inbox"` guard — a hidden section's input cannot be meaningfully focused, so `/` does not switch views.

- [ ] **Step 6: Run the cases and confirm they pass**

Run: `tools/ui-check.sh`
Expected: all PASS, with no console errors on any case.

- [ ] **Step 7: Commit**

```bash
git add static/views/inbox.js static/lib/modal.js static/app.js static/styles.css tests/ui/cases.mjs
git commit -m "feat: add inbox keyboard shortcuts and a shortcut sheet

Co-Authored-By: Claude Code <noreply@anthropic.com>"
```

---

## Task 12: Ship it — cache bust to v13

**Files:**
- Modify: `static/index.html:15,16,333`, `static/sw.js:3`, every `?v=12` import in `static/lib/*.js` and `static/views/*.js`

**Interfaces:**
- Consumes: nothing.
- Produces: `?v=13` on every frontend asset and `CACHE = "sms-relay-v13"`.

- [ ] **Step 1: Bump every pin**

Run:
```bash
grep -rl "?v=12" static | xargs sed -i 's/?v=12/?v=13/g'
sed -i 's/sms-relay-v12/sms-relay-v13/' static/sw.js
```

- [ ] **Step 2: Verify none are left**

Run: `grep -rn "v=12" static | wc -l`
Expected: `0`.

- [ ] **Step 3: Syntax-check everything**

Run: `node --check static/app.js static/charts.js static/lib/*.js static/views/*.js && node --check tools/ui-check.mjs`
Expected: no output, exit 0.

- [ ] **Step 4: Run the full harness**

Run: `tools/ui-check.sh`
Expected: every case PASS.

- [ ] **Step 5: Commit**

```bash
git add static/
git commit -m "chore: bump frontend cache version to v13

Co-Authored-By: Claude Code <noreply@anthropic.com>"
```

---

## Final check before merge

Run `tools/ui-check.sh` once with `DEVICES=1` and once with `DEVICES=2`, and eyeball the screenshots the harness produces at 1440×1000 and 390×844 in both themes for anything the assertions cannot see: the codes panel's stripe against an empty card, the wire crossings when two phones feed the same rule, and whether the day dividers read as structure rather than decoration.
