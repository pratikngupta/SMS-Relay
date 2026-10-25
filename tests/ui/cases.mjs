// Cases for tools/ui-check.mjs. Each one opens a view in headless Chrome and asserts on the
// DOM that the relay's own JS produced. Run a subset with ONLY=<name>,<name>.
//
//   name   identifier used by ONLY and printed in the PASS/FAIL line
//   view   hash to open: inbox | phone | rules | activity | settings
//   width / height   viewport override; width < 500 is reported as mobile
//   dark   force prefers-color-scheme (default light)
//   wait   ms to let the view's fetches settle after navigating (default 2500)
//   setup  JS run before the check — clicks, typing, anything that mutates the page
//   keys   keydowns dispatched after setup, as { key, code }
//   check  JS expression that must evaluate to exactly true
//   devices  the DEVICES value this fixture needs; the case is skipped otherwise
//
// A case also fails if the page logged anything to the console as an error while it ran.
// Checks must target content the dashboard's own JS produced: the view containers are static
// markup in index.html, so asserting on them passes even when app.js fails to import.
export const cases = [
  { name: "inbox-loads", view: "inbox", check: 'document.querySelectorAll(".letter").length > 0' },
  { name: "rules-loads", view: "rules", check: '!!document.querySelector("#ruleList li")' },
  { name: "seed-watch-meta", view: "rules", check: '!!document.querySelector(".watch-meta")' },
  { name: "seed-sort-rule", view: "rules", check: '!!document.querySelector(".sort-rule")' },
  // The strip names one phone at a time (with a switcher), so the fixture's two phones are
  // proved by the filter listing both of them.
  { name: "seed-phone-strip", view: "inbox", devices: 2,
    check: '!!document.querySelector("#phoneStrip .strip-name h2") && document.querySelectorAll("#deviceFilter option").length === 3' },
  // The strip is one line: name + switcher, status, battery, signal, spark. A second row of
  // facts is the layout this replaces, so its absence is part of the assertion.
  { name: "strip-is-one-line", view: "inbox",
    check: '!!document.querySelector("#phoneStrip .strip-line") && !document.querySelector("#phoneStrip .strip-facts")' },
  { name: "strip-shows-battery-and-status", view: "inbox",
    check: '!!document.querySelector("#phoneStrip .strip-battery") && !!document.querySelector("#phoneStrip .status")' },
  // A single phone gets no filter and no switcher, so the strip cannot be tested at 1 device
  // by the two-phone cases above.
  { name: "single-phone-no-filter", view: "inbox", devices: 1,
    check: 'document.getElementById("deviceFilter").hidden && !document.querySelector("#phoneStrip .phone-switch")' },
  { name: "seed-no-phones", view: "inbox", devices: 0,
    check: '!!document.querySelector("#phoneStrip .strip-empty") && document.querySelectorAll("#deviceFilter option").length === 1' },
  { name: "seed-delivery-trail", view: "inbox", check: '!!document.querySelector(".letter-trail .sent") && !!document.querySelector(".letter-trail .failed")' },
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
];
