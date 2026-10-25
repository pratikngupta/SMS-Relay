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
  { name: "seed-no-phones", view: "inbox", devices: 0,
    check: '!!document.querySelector("#phoneStrip .strip-empty") && document.querySelectorAll("#deviceFilter option").length === 1' },
  { name: "seed-delivery-trail", view: "inbox", check: '!!document.querySelector(".letter-trail .sent") && !!document.querySelector(".letter-trail .failed")' },
  { name: "seed-codes", view: "inbox", check: 'document.querySelectorAll(".otp").length === 2' },
  { name: "seed-category-low", view: "inbox",
    check: '[...document.querySelectorAll(".letter")].some((l) => l.textContent.includes("Order #4412") && l.querySelector(".cat-stamp")?.textContent.includes("Not important"))' },
];
