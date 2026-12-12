---
name: SMS Relay
description: Self-hosted SMS archive and relay — quiet, precise, warm; letters arriving from your phone and sent on.
colors:
  paper: "#edf1f5"
  sheet: "#fafbfc"
  sheet-2: "#e3e8ef"
  rule: "#d5dce6"
  rule-strong: "#b9c3d1"
  ink: "#17233a"
  ink-2: "#55617a"
  ink-3: "#7a859a"
  air-blue: "#2a4fa0"
  air-red: "#c53b3e"
  on-blue: "#ffffff"
  good: "#0ca30c"
  good-ink: "#0a6b2a"
  warning: "#fab219"
  critical: "#d03b3b"
typography:
  display:
    fontFamily: "Bricolage Grotesque, Atkinson Hyperlegible Next, system-ui, sans-serif"
    fontSize: "39px"
    fontWeight: 700
    lineHeight: 1.05
    letterSpacing: "-0.02em"
  body:
    fontFamily: "Atkinson Hyperlegible Next, system-ui, -apple-system, Segoe UI, sans-serif"
    fontSize: "14px"
    fontWeight: 400
    lineHeight: 1.5
  label:
    fontFamily: "Atkinson Hyperlegible Next, system-ui, -apple-system, Segoe UI, sans-serif"
    fontSize: "12.8px"
    fontWeight: 600
  code:
    fontFamily: "Atkinson Hyperlegible Mono, ui-monospace, Menlo, monospace"
    fontSize: "16px"
    fontWeight: 600
    letterSpacing: "0.04em"
rounded:
  sm: "7px"
  md: "10px"
  lg: "12px"
  pill: "999px"
components:
  button-default:
    backgroundColor: "{colors.sheet}"
    textColor: "{colors.ink}"
    rounded: "{rounded.sm}"
    padding: "8px 14px"
  button-primary:
    backgroundColor: "{colors.air-blue}"
    textColor: "{colors.on-blue}"
    rounded: "{rounded.sm}"
    padding: "8px 14px"
  input-text:
    backgroundColor: "{colors.sheet}"
    textColor: "{colors.ink}"
    rounded: "{rounded.sm}"
    padding: "9px 12px"
  chip-category:
    backgroundColor: "transparent"
    textColor: "{colors.ink-2}"
    rounded: "{rounded.pill}"
    padding: "8px 12px"
---

# Design System: SMS Relay

## Overview

**Creative North Star: "Airmail"**

Every SMS is a letter: it arrives from the phone, it is read, it is forwarded on. The UI is the
quiet paper room around that mail. It is deliberately **quiet, precise, and warm** — a utility
you keep open all day, not a dashboard you look at with delight every five minutes.

The one bold device is the red/blue airmail stripe. It appears only on the latest-code card,
because that card is the moment the product exists: a code needs to reach you before it
expires. Everywhere else is restrained — hairline rules, soft shadows, tabular digits — so
the one stripe is actually seen.

**Key Characteristics:**
- One metaphor, one accent pair (blue = action, red = attention), one bold element
- Flat at rest; depth appears as a response to state, not as decoration
- Hairline rules over shadows; 10px radius; no gradients (except the one stripe)
- Light and dark in parity, prefers-reduced-motion honored
- Tabular numerals everywhere digits appear

## Colors

The palette is a cool paper and navy-ink pair with one postal-accent pair, designed so the two
accents mean exactly what they say: **blue is for things you can act on, red is for things
you should notice.** Status colors borrow good/warning/critical discipline but never stand
alone — they always arrive with an icon or a label.

### Primary
- **Airmail Blue** (#2a4fa0 / #7c9be6 dark): the action accent — links, primary buttons,
  active navigation, unread dots, focus rings, chart lines. Used sparingly; rarity is the point.

### Secondary
- **Post Red** (#c53b3e / #e5676a dark): the attention accent — offline/critical state,
  danger buttons, errors, the top stripe color, tripped watch states. Never a success color.

### Neutral
- **Paper** (#edf1f5 / #0e1524): page background, the "desk" everything sits on.
- **Sheet** (#fafbfc / #151e31): the raised surface — cards, input fields, modals, toasts.
- **Sheet-2** (#e3e8ef / #1d283f): the sunken surface — strip-name dropdown, segmented track, avatar.
- **Rule** (#d5dce6 / #26324b): hairline borders and dividers.
- **Rule-Strong** (#b9c3d1 / #38476a): stronger borders — input borders, figure rules, chip fallbacks.
- **Ink** (#17233a / #e6ebf3): primary text, headings, wordmark, toast background.
- **Ink-2** (#55617a / #a3aec2): secondary text — body, captions, list snippets.
- **Ink-3** (#7a859a / #7d89a1): faint text — timestamps, helper text, hints.

### Status
- **Good** (#0ca30c / #5fd38a) and **Good-Ink** (#0a6b2a / #5fd38a): healthy states, success.
- **Warning** (#fab219 / not overridden): amber — "needs attention", the live dot when SSE is idle.
- **Critical** (#d03b3b / not overridden): the offline/critical dot, low-battery fill, tripped dials.

### Named Rules
**The One Voice Rule.** Airmail Blue and Post Red are the only two accents, and they never
appear in the same small component (no blue button with a red label, no red chip on a blue
card).

**The One Stripe Rule.** The red/blue airmail stripe appears on exactly one component — the
latest-code card — and is never used decoratively elsewhere.

**The Color-Never-Alone Rule.** No status, alert, or severity is carried by color alone; an
icon or label always accompanies it.

## Typography

**Display Font:** Bricolage Grotesque (with Atkinson Hyperlegible Next, system-ui as fallback)
**Body Font:** Atkinson Hyperlegible Next (with system-ui, -apple-system, Segoe UI as fallback)
**Mono Font:** Atkinson Hyperlegible Mono (with ui-monospace, Menlo as fallback)

**Character:** Display and body are a contrasting pair: Bricolage carries the headlines with
a slightly playful, characterful weight; Atkinson carries everything else with an
intentionally legible, humanist rhythm at a small size. Mono is used only for digits and
codes that must be read exactly.

### Hierarchy
- **Display** (700, 39px clamp → 61px hero, line-height 1.05, letter-spacing -0.02em):
  view headings, the phone-head title at clamp(39px, 7vw, 76px), big battery digits.
- **Headline** (700, 20-31px): section headings, card titles, thread names.
- **Title** (650, 16-20px): field labels, letter sources, active names.
- **Body** (400, 14px, line-height 1.5, max 72ch): letter text, descriptions, snippets.
- **Label** (600, 12.8px): timestamps, captions, badges, buttons, form labels.
- **Code** (600, 16-61px): OTP digits and codes, tabular-nums, letter-spacing 0.04em.

### Named Rules
**The Digits-Are-Numbers Rule.** Every numeric readout — battery, latency, counts, timestamps —
uses tabular numerals (font-variant-numeric: tabular-nums on body). Codes use the mono font.

**The Display-Is-for-Headlines Rule.** Bricolage is reserved for headlines, the wordmark, the
phone-head title, big digits and status summaries. It never appears in body copy.

## Layout

Single-column shell; a max-width page with a sticky top bar above it.

- **Container:** `--page: 1180px`, `.main` padding 28px 24px 64px; `.topbar` is sticky.
- **Mobile (≤760px):** the top nav becomes a fixed bottom tab bar (5 equal columns); `.main`
  pads for safe-area + nav height; the wordmark shrinks; identity/live-dot keep their icons but
  drop their labels.
- **Desktop (≤1060px):** the rules flow diagram collapses to two columns, the phone body to one
  column, the settings index hides, fields stack.
- **Spacing rhythm:** 6-14px gaps on controls, 18-26px between blocks, 44px before page-level
  sections (try-fields), 26px view-head margin, 18px conv/thread gaps.
- **Measure:** letter bodies cap at 72ch (`--measure`).
- **Sticky offsets:** the topbar is 60px (54px mobile); pinned indices and scroll-margins are
  set below it (84px / 130px desktop, 60px / 150px mobile).

No fixed grid, no card grid-cram; this is a column of content sections inside a frame.

## Elevation & Depth

**Soft and quiet.** The system is flat by default; depth appears only as a response to state.
Resting surfaces are separated by tonal layers (paper → sheet → sheet-2) and hairline rules,
not by shadows.

### Shadow Vocabulary
- **Ambient** (`box-shadow: 0 1px 0 rgba(23,35,58,0.04), 0 8px 24px -12px rgba(23,35,58,0.18)`):
  the hero code card, login card, dialogs, toasts. One hairline plus a soft 8px blur at rest.
- **Pop** (`box-shadow: 0 18px 48px -12px rgba(23,35,58,0.35)`): modal and toast surfaces —
  the only things that should feel "lifted off the desk" with a real drop.

### Named Rules
**The Flat-By-Default Rule.** Surfaces rest flat; shadows appear only on interaction or state
(hover lifts are absent — borders move instead).

**The Hairline Rule.** Hairline 1px borders (`--rule`) are the default separator. A shadow is
never used as a substitute for a divider.

## Shapes

**Form language:** soft, rounded, paper-like. Corner radius is **10px** at rest and **7px**
for controls; pills (999px) are reserved for chips, badges, segments, and the switch track.
Borders are 1px hairlines in `--rule` (or `--rule-strong` for inputs, figure rules); dashed
borders are reserved for quiet/empty/off state (e.g. the empty fallback rule).

- **Buttons:** 7px radius, 1px solid border, `8px 14px` padding, medium weight, `var(--radius-sm)`.
- **Inputs:** 7px radius, 1px `--rule-strong` border, 9px 12px padding; focus gives a 3px
  air-blue ring (`0 0 0 3px var(--air-blue-soft)`) + border color shift.
- **Cards/containers:** 10px radius, hairline border, `--sheet` background.
- **Modal:** 14px radius, `--shadow-pop`, 1px `--rule` border, 560px max width.
- **Toast:** 10px radius, `--ink` background, `--paper` text, pop shadow.
- **Badge:** pill, air-blue background, white text, 11.5px/700 — or air-red for alert-like.
- **Dots and status:** circular (999px), 9px, tinted by state.
- **Avatar:** circle (999px), 28px, `sheet-2` background, 700 weight.

## Components

### Buttons
- **Shape:** 7px radius, 1px solid border, medium weight, white-space nowrap.
- **Default:** sheet background, ink-2 border-start, ink text. Hover: border darkens to `--ink-2`.
- **Primary:** air-blue background, air-blue border, white text. Hover: `filter: brightness(1.08)`.
- **Danger:** text and (on hover) border are air-red.
- **Small (sm):** 5px 10px padding, 12.8px text. **Wide:** 100% width.
- **Icon-btn:** 34px square, radius 7px, transparent at rest; hover gives sheet-2 background.
  **Link-btn:** borderless, 600 weight, faint at rest. **Add-btn:** air-blue text, borderless,
  underline on hover.

### Inputs / Fields
- **Style:** 1px `--rule-strong` border, 7px radius, sheet background, 9px 12px padding.
- **Focus:** 3px air-blue soft ring + air-blue border (not a darker border, not an outline).
- **Error state:** error/inline-status classes (`.inline-status.err` → air-red text), never a
  red border without a label; no filled red fields.
- **Switch:** 36×21px track, 7px-radius-ish (999px), air-blue when on, white knob.
- **Segmented:** pill group, 3px padding, 7px inactive radius, sheet-2 track.

### Navigation
- **Style:** topbar (sticky, 60px, 88% paper + blur, 1px bottom rule); wordmark on the left,
  5-column nav (inbox, phones, rules, activity, settings) in the middle, live-dot + identity
  + theme toggle on the right.
- **Default:** ink-2 text, 10px horizontal padding, 600 weight, no icon (desktop).
- **Hover / Active:** hover → ink text; active → ink text + 2px underline rule at bottom.
- **Mobile:** fixed bottom tab bar, grid of 5 columns, icons shown (11px labels), active =
  air-blue-soft background + air-blue text.

### Chips / Stamps
- **Pill chips (category filter):** 1px `--rule` border, 999px radius, 8px 12px, 600/12.5px.
  Active: ink background + paper text.
- **Category stamp (on letters):** pill, 6px radius, 1px border, 12px text; three tones —
  **attention** (air-blue, soft blue bg), **junk** (air-red, soft red bg), **quiet** (dashed,
  no fill). Color never stands alone; every stamp carries an icon.
- **Badge:** 19px min-width, 999px, 11.5px/700 — air-blue at rest, air-red for alerts.

### Cards / Containers
- **Corner style:** 10px radius.
- **Background:** `--sheet` (rest), `--sheet-2` for the sunken inner track.
- **Shadow strategy:** flat at rest; the hero code card is the one exception — see below.
- **Border:** 1px `--rule` hairline. No card shadows at rest.

### The Code Hero (signature component)
- **Shape:** 12px radius, a red/blue diagonal airmail stripe repeating every 40px as the
  outer wrapper. Inside it, a sheet card.
- **This is the only bold device** in the system. An empty hero drops the stripe and shows a
  plain card — the stripe is a reward for something being found.
- **Content:** label ("Latest code"), 61px mono digits (letter-spacing 0.06em, cursor:copy),
  a 58px countdown ring, sender + body meta, and a copy-button.
- **Motion:** `hero-in` animation (translateY + rotate-in) on arrival.
- **Stamp:** after a copy, a rotated "✓ Copied" stamp sits over the card for 0.35s.

### Letter / Conversation
- **Form:** grid — 64px time rail, body on the right; 1px dashed `--rule` border between letters.
- **Unread:** blue dot in the left time column + 800-weight sender name; the time-column also
  carries an unread indicator.
- **Action:** the body text capped at 72ch, 1.55 line-height.
- **Corresponding rule:** every letter in the thread is a reply from a sender; the day divider
  is the only other letter-shaped object, and is never a card.

### Charts
- **Stroke style:** 2px line, 1px grid lines, 11px sans axis labels, single series in air-blue
  (which also serves as the 1st-series token).
- **Area:** air-blue at 8% opacity under the line.
- **Hover:** crosshair (ink-3, dashed) + a 2px sheet-stroked dot.
- **Tooltip:** ink background, paper text, 7px radius, soft shadow, 12px, nowrap.
- **Table:** a "View data" <details> with a 12.8px table — the accessibility mirror.

### Dialog / Modal
- **Surface:** 14px radius, 1px `--rule` border, `--shadow-pop`, 560px max width, 5%-opacity dark backdrop.
- **Layout:** head (title + X), scrollable body, footer with inline-status on the left + Cancel / Submit.
- **Inputs stack:** labels + 1px-strong inputs, 6px gap between fields, 16px between fields.

### Toasts
- **Position:** fixed bottom-right, 10px stack gap, 380px max width.
- **Shape:** 10px radius, ink background + paper text, pop shadow; error toasts are air-red
  background + white text.
- **Motion:** translateY + fade-in 0.2s.

### Login
- **Card:** centered, 400px max, 1px rule border, 14px radius, soft shadow.
- **Form:** stacked labels/inputs, submit primary, footer link to escape the dashboard.

### Timeline / Log
- **Rail:** 1px `--rule` hairline down the centres of 9px dots; 56px time column on the left.
- **Dots:** good (info), warning (warning), critical (error).
- **Day headers:** sticky at 60px top, display font, 20px.

## Do's and Don'ts

### Do
- **Do** keep the airmail stripe on exactly one component — the latest-code card — and nowhere else.
- **Do** separate resting cards with a 1px `--rule` hairline, not a shadow.
- **Do** use air-blue for actions, unread states, active nav and focus — and nothing else.
- **Do** use tabular numerals and the mono font for codes, and Bricolage for headlines only.
- **Do** carry status with an icon or label, never color alone.
- **Do** keep light and dark in parity — every token is defined for both.
- **Do** honor `prefers-reduced-motion` — animations are always decorative, never load-bearing.

### Don't
- **Don't** add dashboard-as-art-gallery decoration: no gradients, no glassmorphism, no
  stock photography, no decorative blur other than the topbar hairline blur.
- **Don't** add display typography outside headlines, wordmark, or big digits.
- **Don't** add a second accent pair, or a third status color — extend good/warning/critical only.
- **Don't** invent a shadow at rest; borders move border-color on hover, not the shadow.
- **Don't** put the airmail stripe on any other component; it is not a decoration.
- **Don't** use the hero-in/stamp animations to signal anything other than a real arrival/copy.
