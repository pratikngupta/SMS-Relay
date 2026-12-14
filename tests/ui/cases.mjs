// Cases for tools/ui-check.mjs. Each one opens a view in headless Chrome and asserts on the
// DOM that the relay's own JS produced. Run a subset with ONLY=<name>,<name>.
//
//   name   identifier used by ONLY and printed in the PASS/FAIL line
//   view   hash to open: inbox | phone | rules | activity | settings
//   width / height   viewport override; width < 500 is reported as mobile
//   dark   force prefers-color-scheme (default light)
//   wait   ms to let the view's fetches settle after navigating (default 2500)
//   setup  JS run before the check — clicks, typing, anything that mutates the page
//   settle ms to let a setup's async work land before the check (default 600)
//   keys   keydowns dispatched after setup, as { key, code }
//   keySettle  ms to keep re-evaluating the check (every 300 ms) after the keys for async
//              key handlers (toasts); defaults to 2000 when a case dispatches keys
//   check  JS expression that must evaluate to exactly true
//   devices  the DEVICES value this fixture needs; the case is skipped otherwise
//
// A case also fails if the page logged anything to the console as an error while it ran.
// Checks must target content the dashboard's own JS produced: the view containers are static
// markup in index.html, so asserting on them passes even when app.js fails to import.
// A heartbeat the check has to see has to be posted synchronously: an unawaited fetch can land
// after the check runs, which makes a genuine redraw look like a failure.
const beat = (device) => `(() => { const x = new XMLHttpRequest(); x.open("POST", "/api/heartbeat", false); x.setRequestHeader("Content-Type", "application/json"); x.setRequestHeader("Authorization", "Bearer tokA"); x.send(JSON.stringify({ type: "heartbeat", device_name: "${device}", battery_level: 55, latency_ms: 30, timestamp: Date.now() })); return x.status; })()`;

export const cases = [
  { name: "inbox-loads", view: "inbox", check: 'document.querySelectorAll(".letter").length > 0' },
  { name: "rules-loads", view: "rules", check: '!!document.querySelector("#ruleList li")' },
  // The Contacts screen renders the seeded contact and group (seed.sh creates them through the
  // dashboard API); the lists are filled by JS, so this also proves contacts.js loaded.
  { name: "contacts-loads", view: "contacts",
    check: 'document.querySelector("#contactList").textContent.includes("Ada Contact") && document.querySelector("#groupList").textContent.includes("Family")' },
  // The rule editor's group pickers: the seeded "Bank codes" rule carries the Family group on
  // Cc, so opening its editor must show the checked box; the rule list must say so too.
  { name: "rule-editor-email-groups", view: "rules",
    setup: "document.querySelector('[data-edit-rule]').click()",
    check: 'const f = document.querySelector("#ruleForm"); !!f && !!f.querySelector("#ruleEmailGroups") && !!f.querySelector(\'input[name="cc_group"]:checked\') && f.textContent.includes("Family")' },
  { name: "rule-list-shows-group-tag", view: "rules",
    check: 'document.querySelector("#ruleList").textContent.includes("Cc: Family")' },
  // The group note lists the members' addresses, not just the group name: the card has to
  // answer "who actually gets this" without opening the editor.
  { name: "rule-list-shows-group-member-emails", view: "rules",
    check: 'document.querySelector("#ruleList").textContent.includes("Cc: Family") && document.querySelector("#ruleList").textContent.includes("ada@example.com")' },
  // A rule that puts a contact group on To gets its own destination card in the Channels column —
  // the channel name, the group, and the members' addresses — and its wire runs to that card
  // instead of to the generic Email channel, so the diagram shows the recipients it really uses.
  { name: "rule-email-group-gets-a-channel-card", view: "rules",
    check: "(() => { const card = [...document.querySelectorAll('#channelList .group-node')].find((n) => n.textContent.includes('Family')); if (!card) return false; const wires = [...document.querySelectorAll('#flowWires path')]; const incoming = wires.find((p) => p.dataset.to === card.dataset.node); if (!incoming) return false; const ruleAlsoToEmail = wires.some((p) => p.dataset.from === incoming.dataset.from && p.dataset.to === 'ch-email'); return card.textContent.includes('Email (Settings)') && card.textContent.includes('sends email to Family contact group') && card.textContent.includes('ada@example.com') && !ruleAlsoToEmail; })()" },
  { name: "seed-watch-meta", view: "rules", check: '!!document.querySelector(".watch-meta")' },
  { name: "seed-sort-rule", view: "rules", check: '!!document.querySelector(".sort-rule")' },
  // Routing wires, keyed by the order /dashboard/api/devices lists phones (most recently seen
  // first) — seed.sh makes the Samsung the newest, so it is src-0 and the Pixel src-1. Rule 1
  // is pinned to the Samsung, rule 2 to no phone, rule 3 to a phone that never checked in.
  { name: "wires-from-matching-phone-only", view: "rules", devices: 2,
    check: "!!document.querySelector('#flowWires path[data-from=\"src-0\"][data-to=\"rule-1\"]') && !document.querySelector('#flowWires path[data-from=\"src-1\"][data-to=\"rule-1\"]')" },
  { name: "wires-from-every-phone", view: "rules", devices: 2,
    check: "[...document.querySelectorAll('#flowWires path[data-to=\"rule-2\"]')].map(p => p.dataset.from).sort().join() === 'src-0,src-1'" },
  // A rule pinned to a phone that is not registered can never fire, so it draws no wires and
  // the card has to say why.
  { name: "rule-with-dead-phone-wires-nothing", view: "rules", devices: 2,
    check: "document.querySelectorAll('#flowWires path[data-to=\"rule-3\"]').length === 0 && document.querySelector('[data-node=\"rule-3\"] .rule-desc').textContent.includes('no connected phone named Ghost Phone')" },
  { name: "fallback-wires-from-all", view: "rules", devices: 2,
    check: "document.querySelectorAll('#flowWires path[data-to=\"fallback\"]').length === 2" },
  // The preview highlight uses the same wire keys: only the phone the SMS came from lights up.
  // The setup chains an async preview request, so it declares the settle it needs to land — the
  // 600 ms default only covers a plain repaint, and the flow now carries contact-group cards too.
  { name: "preview-lights-the-matching-phone", view: "rules", devices: 2, settle: 1500,
    setup: "const form = document.querySelector('#previewForm'); form.elements.sender.value = 'HDFC Bank'; form.elements.message.value = 'Your OTP is 12345'; form.elements.device_name.value = 'Samsung Galaxy S22'; form.requestSubmit()",
    check: "[...document.querySelectorAll('#flowWires path.lit')].map(p => `${p.dataset.from}>${p.dataset.to}`).join() === 'src-0>rule-1,rule-1>ch-email'" },
  // With no phone registered at all the flow still emits the "Your phone" placeholder source,
  // keyed src-0, and the fallback wire still hangs off it.
  { name: "placeholder-still-wired", view: "rules", devices: 0,
    check: "document.querySelectorAll('#flowSource .source-node').length === 1 && document.querySelectorAll('#flowWires path[data-from=\"src-0\"]').length > 0" },
  // One phone means one source: nothing may be wired from a second, imaginary phone.
  { name: "single-phone-wires-from-one-source", view: "rules", devices: 1,
    check: "[...document.querySelectorAll('#flowWires path')].filter(p => /^(rule-\\d+|fallback)$/.test(p.dataset.to)).every(p => p.dataset.from === 'src-0') && document.querySelectorAll('#flowWires path[data-from=\"src-1\"]').length === 0" },
  // The strip names one phone at a time (with a switcher), so the fixture's two phones are
  // proved by the filter listing both of them.
  { name: "seed-phone-strip", view: "inbox", devices: 2,
    check: '!!document.querySelector("#phoneStrip .strip-name h2") && document.querySelectorAll("#deviceFilter option").length === 3' },
  // The strip is one line: name + switcher, status, battery, signal, spark. A second row of
  // facts is the layout this replaces, so its absence is part of the assertion.
  { name: "strip-is-one-line", view: "inbox", devices: 2,
    check: '!!document.querySelector("#phoneStrip .strip-line") && !document.querySelector("#phoneStrip .strip-facts")' },
  { name: "strip-shows-battery-and-status", view: "inbox", devices: 2,
    check: '!!document.querySelector("#phoneStrip .strip-battery") && !!document.querySelector("#phoneStrip .status")' },
  // A single phone gets no filter and no switcher, so the strip cannot be tested at 1 device
  // by the two-phone cases above.
  { name: "single-phone-no-filter", view: "inbox", devices: 1,
    check: 'document.getElementById("deviceFilter").hidden && !document.querySelector("#phoneStrip .phone-switch")' },
  { name: "seed-no-phones", view: "inbox", devices: 0,
    check: '!!document.querySelector("#phoneStrip .strip-empty") && document.querySelectorAll("#deviceFilter option").length === 1' },
  { name: "seed-delivery-trail", view: "inbox", check: '!!document.querySelector(".letter-trail .sent") && !!document.querySelector(".letter-trail .failed")' },
  // A retried forward leaves several attempts for the same channel. Only a channel that tried
  // more than once gets an expander: a one-row expander is a click that shows nothing the
  // collapsed line already says. The retried trail is seeded on the HDFC message (seed.sh), and
  // the conversation list is ordered by message id, not arrival, so the sender is named.
  { name: "attempt-history-present", view: "inbox",
    setup: "document.querySelector('.conv[data-sender=\"HDFC Bank\"]').click()",
    check: "document.querySelectorAll('.letter details.attempts').length === 1" },
  // seed.sh retried ntfy three times (two failures, then a success) and tried email once, so
  // only ntfy expands and its expander holds three rows.
  { name: "attempt-history-rows", view: "inbox",
    setup: "document.querySelector('.conv[data-sender=\"HDFC Bank\"]').click()",
    check: "document.querySelectorAll('.letter details.attempts li').length === 3" },
  // The successful attempt has no error text, so its row must not end in a dangling separator.
  { name: "attempt-history-rows-no-dangling-separator", view: "inbox",
    setup: "document.querySelector('.conv[data-sender=\"HDFC Bank\"]').click()",
    check: "(() => { const rows = [...document.querySelectorAll('.letter details.attempts li')]; return rows.some((li) => /sent/i.test(li.textContent)) && !rows.some((li) => /—\s*$/.test(li.textContent.trim())); })()" },
  // relTime() reads "just now" seconds after seeding, so the rows have no digits to match. What
  // has to hold is that every row carries a real, parseable timestamp (a failed date parse
  // leaves data-ts empty) and that the newest attempt is listed first.
  { name: "attempt-history-times", view: "inbox",
    setup: "document.querySelector('.conv[data-sender=\"HDFC Bank\"]').click()",
    check: "(() => { const stamps = [...document.querySelectorAll('.letter details.attempts li time')].map((t) => Number(t.dataset.ts)); return stamps.length === 3 && stamps.every((ts) => ts > 0) && stamps[0] > stamps[1] && stamps[1] > stamps[2]; })()" },
  // Seen across the whole inbox, only the retried channel expands: the single-attempt channel
  // and the three messages with no deliveries at all stay collapsed.
  { name: "no-expander-for-single-send", view: "inbox",
    setup: "document.querySelector('.conv.all').click()",
    check: "(() => { const letters = [...document.querySelectorAll('.letter')]; return letters.length === 4 && letters.filter((l) => l.querySelector('details.attempts')).length === 1; })()" },
  // Clicking the summary has to actually open the history. The click is deferred because the
  // conversation click re-renders the thread, and opening the old node would be thrown away.
  { name: "attempt-history-opens", view: "inbox", settle: 1500,
    setup: "document.querySelector('.conv[data-sender=\"HDFC Bank\"]').click(); setTimeout(() => document.querySelector('.letter details.attempts summary')?.click(), 400)",
    check: "!!document.querySelector('.letter details.attempts[open]') && document.querySelectorAll('.letter details.attempts li').length === 3" },
  // Letters are grouped by day: walking the thread top to bottom, every letter sits under a
  // divider that names its calendar day, and there is exactly one divider per distinct day. The
  // expected count is derived from the letters' own timestamps — seed.sh ages the fixture relative
  // to "now", so a hard-coded number of days would drift with the wall clock.
  { name: "day-dividers", view: "inbox",
    setup: "document.querySelector('.conv.all').click()",
    check: "(() => { const letters = [...document.querySelectorAll('#thread > .letter')]; if (!letters.length || letters.some((l) => !/^\\d+$/.test(l.dataset.ts || ''))) return false; const fmt = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric' }); const nodes = [...document.querySelectorAll('#thread > .day-divider, #thread > .letter')]; const days = []; let current = null; for (const node of nodes) { if (node.classList.contains('day-divider')) { current = node.textContent.trim(); days.push(current); } else if (fmt.format(new Date(Number(node.dataset.ts) * 1000)) !== current) return false; } return days.length > 0 && days.length === new Set(days).size; })()" },
  // The day belongs to the divider, not to every letter: the rail carries only the clock time.
  { name: "no-per-letter-date", view: "inbox",
    setup: "document.querySelector('.conv.all').click()",
    check: "document.querySelector('.letter .when span:not(.sr-only)') === null" },
  // Letters now carry data-ts for the day grouping, and app.js refreshes every [data-ts] node's
  // textContent every 15s. If that sweep reaches an article, the letter is replaced by its own
  // "2 min ago" label. The refresh interval is the only thing that can do it, so this case has to
  // outlast one tick.
  { name: "letters-survive-the-time-refresh", view: "inbox", wait: 18000,
    check: "document.querySelectorAll('.letter .letter-body').length === 4 && [...document.querySelectorAll('.letter')].every((l) => l.querySelector('.letter-actions button'))" },
  { name: "seed-codes", view: "inbox", check: 'document.querySelectorAll(".otp").length === 2' },
  { name: "seed-category-low", view: "inbox",
    check: '[...document.querySelectorAll(".letter")].some((l) => l.textContent.includes("Order #4412") && l.querySelector(".cat-stamp")?.textContent.includes("Not important"))' },
  { name: "codes-panel-above-strip", view: "inbox",
    check: 'document.querySelector("#view-inbox").children[0].id === "codeHero"' },
  { name: "codes-panel-live-card", view: "inbox",
    check: '!!document.querySelector("#codeHero .code-digits") && !!document.querySelector("#codeHero .ring")' },
  { name: "codes-panel-recent-list", view: "inbox",
    check: 'document.querySelectorAll("#codeHero .code-list li").length === 1' },
  // The seeded sorting rule puts the Amazon message in "low"; spam is never seeded, so this
  // filters on a category the fixture actually produces (Task 9 hides zero-count chips).
  { name: "codes-panel-unfiltered", view: "inbox",
    setup: "document.querySelector('#categoryChips button[data-category=\"low\"]').click()",
    check: '!!document.querySelector("#codeHero .code-digits")' },
  { name: "codes-panel-dark-contrast", view: "inbox", dark: true,
    check: '!!document.querySelector("#codeHero .code-card")' },
  // Inbox keyboard shortcuts. These sit above the codes-dismiss cases on purpose: dismissals
  // persist in this browser's localStorage for the whole run, so `c` would have nothing to copy
  // if it ran after them — and the toast assertion names the code, not just "a toast appeared".
  { name: "slash-focuses-search", view: "inbox",
    keys: [{ key: "/", code: "Slash" }],
    check: "document.activeElement.id === 'searchInput'" },
  // CDP rejects a keyDown whose `text` is longer than one character, so the Escape press must
  // declare an empty text instead of defaulting to the key name. The setup focuses the field
  // because Esc clears the search only when the keystroke belongs to it.
  { name: "esc-clears-search", view: "inbox",
    setup: "document.getElementById('searchInput').focus(); document.getElementById('searchInput').value = 'otp'",
    keys: [{ key: "Escape", code: "Escape", text: "" }],
    check: "document.getElementById('searchInput').value === ''" },
  { name: "j-k-walk-conversations", view: "inbox",
    keys: [{ key: "j", code: "KeyJ" }, { key: "j", code: "KeyJ" }],
    check: "[...document.querySelectorAll('.conv')].findIndex(c => c.classList.contains('active')) === 2" },
  { name: "c-copies-newest-code", view: "inbox",
    keys: [{ key: "c", code: "KeyC" }],
    check: "!!document.querySelector('#toasts .toast') && /Code copied: \\d+/i.test(document.querySelector('#toasts .toast').textContent)" },
  { name: "question-opens-shortcut-sheet", view: "inbox",
    keys: [{ key: "?", code: "ShiftKeySlash" }],
    check: "document.getElementById('modal').open && !!document.querySelector('#modal kbd') && document.querySelectorAll('#modal kbd').length === 6" },
  // Guard cases, run on the inbox so they exercise the guards they name rather than the view
  // guard: a shortcut typed into a focused field must not move the selection, and one typed
  // while a dialog is open must not either.
  { name: "shortcut-inert-in-a-field", view: "inbox",
    setup: "document.getElementById('searchInput').focus()",
    keys: [{ key: "j", code: "KeyJ" }],
    check: "document.getElementById('searchInput').value.includes('j') && [...document.querySelectorAll('.conv')].findIndex(c => c.classList.contains('active')) === 0" },
  { name: "shortcut-inert-in-a-dialog", view: "inbox",
    keys: [{ key: "?", code: "ShiftKeySlash" }, { key: "j", code: "KeyJ" }],
    check: "document.getElementById('modal').open && [...document.querySelectorAll('.conv')].findIndex(c => c.classList.contains('active')) === 0" },
  // Everything below dismisses codes, and dismissals are remembered in this browser, so these
  // cases have to come after the ones that expect to see codes.
  { name: "codes-panel-expired", view: "inbox",
    setup: 'document.querySelector("[data-hero-dismiss]").click()',
    check: '!!document.querySelector("#codeHero .code-digits") && !document.querySelector("#codeHero .ring") && /ago/i.test(document.querySelector("#codeHero .code-meta").textContent)' },
  { name: "codes-panel-empty", view: "inbox",
    setup: "while (document.querySelector('[data-hero-dismiss]')) document.querySelector('[data-hero-dismiss]').click()",
    check: '!!document.querySelector("#codeHero .codes-empty") && getComputedStyle(document.querySelector("#codeHero")).backgroundImage === "none" && document.querySelectorAll(".otp").length === 2' },
  // The codes dismissed above are still hidden on this fresh page load; the setup clears the
  // stored ids so a later case could start from the full fixture again.
  { name: "codes-panel-dismiss-persist", view: "inbox",
    setup: "localStorage.removeItem('smsRelayDismissedCodes')",
    check: '!!document.querySelector("#codeHero .codes-empty")' },
  // On mobile the inbox is one column: opening a thread hides the conversation list but the
  // search and filters have to stay reachable above it.
  { name: "mobile-tools-visible", view: "inbox", width: 390, height: 844,
    setup: "document.querySelector('.conv:not(.all)').click()",
    check: "getComputedStyle(document.querySelector('.conv-pane')).display !== 'none' && getComputedStyle(document.querySelector('.conv-tools')).display !== 'none'" },
  { name: "mobile-conv-list-hidden", view: "inbox", width: 390, height: 844,
    setup: "document.querySelector('.conv:not(.all)').click()",
    check: "getComputedStyle(document.querySelector('.conv-list')).display === 'none'" },
  { name: "desktop-conv-list-visible", view: "inbox", width: 1440, height: 1000,
    setup: "document.querySelector('.conv:not(.all)').click()",
    check: "getComputedStyle(document.querySelector('.conv-list')).display !== 'none'" },
  // The rules flow stacks to one column below 760px, so the node cards have to lose their
  // side columns too; "Try a message" pairs up at midwidth, before the full collapse.
  { name: "rule-node-collapses", view: "rules", width: 700, height: 900,
    check: "getComputedStyle(document.querySelector('.rule-node')).gridTemplateColumns.split(' ').length === 1" },
  { name: "channel-node-collapses", view: "rules", width: 700, height: 900,
    check: "getComputedStyle(document.querySelector('.channel-node')).gridTemplateColumns.split(' ').length === 1" },
  { name: "sort-rule-collapses", view: "rules", width: 700, height: 900,
    check: "getComputedStyle(document.querySelector('.sort-rule')).gridTemplateColumns.split(' ').length === 1" },
  { name: "try-fields-collapses-midwidth", view: "rules", width: 1000, height: 900,
    check: "getComputedStyle(document.querySelector('.try-fields')).gridTemplateColumns.split(' ').length === 2" },
  // The rules page index: four entries, each pointing at a section that actually exists, and it
  // has to survive the mobile collapse (unlike the settings index, which is dropped below 1060px).
  { name: "rules-index-present", view: "rules",
    check: "document.querySelectorAll('.rules-index [data-section]').length === 4" },
  // Counting the buttons first is what makes this non-vacuous: `[].every(...)` is true when the
  // nav does not exist at all.
  { name: "rules-index-targets-exist", view: "rules",
    check: "(() => { const buttons = [...document.querySelectorAll('.rules-index [data-section]')]; return buttons.length === 4 && buttons.every((b) => document.getElementById(b.dataset.section)); })()" },
  { name: "rules-index-visible-mobile", view: "rules", width: 390, height: 844,
    check: "getComputedStyle(document.querySelector('.rules-index')).display !== 'none'" },
  // Pinned over the flow, the index has to be a solid band: transparent gaps between the buttons
  // would show rule cards cut through the middle of the nav.
  { name: "rules-index-band-is-opaque", view: "rules",
    check: "getComputedStyle(document.querySelector('.rules-index')).backgroundColor !== 'rgba(0, 0, 0, 0)'" },
  // overflow-x: auto on a wrapped band is not free — a non-visible overflow-x makes overflow-y
  // clip as well, which cuts the 2px outline-offset of :focus-visible on the first and last
  // button. The buttons wrap, so the declaration buys nothing.
  { name: "rules-index-does-not-clip-its-buttons", view: "rules", width: 390, height: 844,
    check: "getComputedStyle(document.querySelector('.rules-index')).overflowY === 'visible'" },
  // scroll-margin-top has to clear the pinned band (84→122 desktop, 60→141 once the buttons wrap),
  // or a jump leaves the section's heading underneath the nav the user just clicked.
  { name: "rules-index-jump-clears-the-band", view: "rules", settle: 2000,
    setup: "document.querySelector('.rules-index [data-section=\"flow\"]').click()",
    check: "document.getElementById('flow').getBoundingClientRect().top >= document.querySelector('.rules-index').getBoundingClientRect().bottom" },
  { name: "rules-index-jump-clears-the-band-mobile", view: "rules", width: 390, height: 844, settle: 2000,
    setup: "document.querySelector('.rules-index [data-section=\"previewForm\"]').click()",
    check: "document.getElementById('previewForm').getBoundingClientRect().top >= document.querySelector('.rules-index').getBoundingClientRect().bottom" },
  // The sticky phone column has to park below the band, not behind it. Right after a jump its
  // position is the same as the scroll-margin value, so the assertion is insensitive to the CSS
  // `top`; scrolling the flow past the viewport top is what makes sticky actually clamp.
  { name: "sticky-phone-column-parks-below-the-band", view: "rules", settle: 1200,
    setup: "window.scrollTo(0, document.getElementById('flow').offsetTop + 60)",
    check: "document.getElementById('flowSource').getBoundingClientRect().top >= document.querySelector('.rules-index').getBoundingClientRect().bottom" },
  // The fixture fills three of the five categories, so a zero-count chip is always present to hide.
  { name: "empty-category-chips-hidden", view: "inbox",
    check: "[...document.querySelectorAll('#categoryChips button')].every(b => b.dataset.category === '' || !!b.querySelector('.chip-count'))" },
  // Unstyled leftovers: the watch card's footer line and the activity feed's dot rail.
  { name: "watch-meta-styled", view: "rules",
    check: "!!document.querySelector('.watch-meta') && getComputedStyle(document.querySelector('.watch-meta')).color === getComputedStyle(document.querySelector('.watch-says')).color" },
  { name: "timeline-has-rule", view: "activity",
    check: "getComputedStyle(document.querySelector('.timeline'), '::before').content !== 'none'" },
  // CSS has no `//` comments: a bare `// line` swallows the rule that follows it, so a style that
  // looks written is silently dead. This pins one of those rules by its computed value.
  { name: "settings-note-hairline", view: "settings",
    check: "getComputedStyle(document.querySelector('.note')).padding === '10px 12px'" },
  // Same arithmetic as the rules index: the settings nav pins at 84px, so `.set` jumping at 80
  // landed the heading above the nav the user just clicked. The last sections cannot be used here
  // — jumping to them is clamped by the bottom of the page (measured: set-server lands at 225
  // whatever scroll-margin-top says) — so the guard uses one whose scroll takes effect.
  { name: "settings-index-jump-clears-the-nav", view: "settings", settle: 2000,
    setup: "document.querySelector('.settings-index [data-section=\"set-alerts\"]').click()",
    check: "document.getElementById('set-alerts').getBoundingClientRect().top >= document.querySelector('.settings-index').getBoundingClientRect().top" },
  { name: "grow-class-gone", view: "rules",
    check: "document.querySelector('#previewForm .field.grow') === null" },
  // Registers a third phone, so it has to run last: every later case would see three devices.
  // ui-check.sh starts the relay with SMS_API_TOKEN=tokA, which is the token this heartbeat uses.
  { name: "device-event-redraws-wires", view: "rules", devices: 2, settle: 1500,
    setup: beat("Nexus One"),
    check: "document.querySelectorAll('#flowSource .source-node').length === 3 && document.querySelector('#flowSource .source-node[data-node=\"src-0\"] strong').textContent === 'Nexus One' && !!document.querySelector('#flowWires path[data-from=\"src-0\"][data-to=\"fallback\"]')" },
  // A flow redraw throws away the wires, so a preview highlight that is still live has to be
  // re-applied to the new ones — and re-keyed to the phone that actually fed the rule. The
  // heartbeat is deliberately delayed so the preview has answered before the redraw happens.
  { name: "redraw-keeps-the-preview-highlight", view: "rules", devices: 2, settle: 1500,
    setup: "document.querySelector('#previewForm').elements.sender.value = 'HDFC Bank'; document.querySelector('#previewForm').elements.message.value = 'Your OTP is 12345'; document.querySelector('#previewForm').elements.device_name.value = 'Samsung Galaxy S22'; document.querySelector('#previewForm').requestSubmit(); setTimeout(() => " + beat("Nexus One") + ", 400)",
    check: "document.querySelectorAll('#flowSource .source-node').length === 3 && [...document.querySelectorAll('#flowWires path.lit')].map(p => `${p.dataset.from}>${p.dataset.to}`).sort().join() === 'rule-1>ch-email,src-1>rule-1'" },
  // A remembered route is only worth replaying while it still exists: preview a rule, delete it,
  // then let a phone check in. Without clearing the remembered route the redraw replays the dead
  // rule's keys, and every wire that is not one of them gets dimmed.
  { name: "deleted-rule-clears-the-preview-highlight", view: "rules", devices: 2, settle: 1500,
    setup: "document.querySelector('#previewForm').elements.sender.value = 'HDFC Bank'; document.querySelector('#previewForm').elements.message.value = 'Your OTP is 12345'; document.querySelector('#previewForm').elements.device_name.value = 'Samsung Galaxy S22'; document.querySelector('#previewForm').requestSubmit(); setTimeout(() => { document.querySelector('#ruleList .rule-node [data-delete-rule]').click(); document.querySelector('#modal .btn.primary').click(); setTimeout(() => " + beat("Nexus One") + ", 400); }, 250)",
    check: "document.querySelectorAll('#ruleList .rule-node').length === 3 && document.querySelectorAll('#flowSource .source-node').length === 3 && document.querySelectorAll('#flowWires path').length > 0 && document.querySelectorAll('#flowWires path.dim').length === 0" },
];
