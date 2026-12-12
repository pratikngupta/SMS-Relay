import { escapeHtml, timeTag } from "../lib/format.js?v=14";
import { $, icon } from "../lib/dom.js?v=14";
import { api, copyText, toastError } from "../lib/http.js?v=14";
import { storage } from "../lib/util.js?v=14";
import { CODE_TTL_SECONDS, multiPhone, state } from "../lib/state.js?v=14";
import { refreshCounts, renderThread } from "./inbox.js?v=14";

const DISMISSED_KEY = "smsRelayDismissedCodes";
const DISMISSED_LIMIT = 50; // per-browser, so keep the remembered list bounded

// Restored at import time so the first render already knows what the reader hid.
state.dismissedCodes = new Set((storage(DISMISSED_KEY) || "").split(",").filter(Boolean).map(Number));

function saveDismissed() {
  storage(DISMISSED_KEY, [...state.dismissedCodes].slice(-DISMISSED_LIMIT).join(","));
}

// Only the ring depends on freshness: an older code still belongs at the top of the inbox.
export function isLive(m) {
  return Date.now() / 1000 - m.received_ts < CODE_TTL_SECONDS;
}

export async function loadCodes() {
  try {
    // Unfiltered on purpose: the panel is a fixed instrument at the top of the inbox, not a
    // slice of the conversation, phone or category the reader happens to have selected.
    const recent = await api(`/messages?limit=20`);
    state.recentCodes = recent.filter((m) => m.otp_code);
    renderCodeHero();
  } catch (error) {
    toastError(error);
    renderCodeHero({ failed: true }); // never leave the panel blank inside the stripe
  }
}

export function codeGroups(code) {
  if (code.length === 6) return [code.slice(0, 3), code.slice(3)];
  if (code.length === 8) return [code.slice(0, 4), code.slice(4)];
  return [code];
}

export function ringState(m) {
  const left = Math.max(0, CODE_TTL_SECONDS - (Date.now() / 1000 - m.received_ts));
  const circumference = 2 * Math.PI * 24;
  const minutes = Math.ceil(left / 60);
  return {
    circumference,
    offset: circumference * (1 - left / CODE_TTL_SECONDS),
    label: minutes <= 1 ? "<1<br>min" : `${minutes}<br>min`,
    late: left < 120,
    spoken: minutes <= 1 ? "Less than a minute left" : `About ${minutes} minutes left`,
  };
}

export function renderCodeHero({ arrived = false, failed = false } = {}) {
  const hero = $("#codeHero");
  const panel = $("#codeHeroPanel");
  const status = $("#codeHeroStatus");
  // Single place that trims dismissals and keeps the list newest first, whoever changed it last.
  state.recentCodes = state.recentCodes
    .filter((m) => !state.dismissedCodes.has(m.id))
    .sort((a, b) => b.received_ts - a.received_ts);
  const m = state.recentCodes[0] || null;
  hero.classList.toggle("empty", !m);
  if (!m) {
    panel.innerHTML = failed
      ? `<div class="codes-empty"><strong>Couldn't load codes</strong><p>The relay didn't answer. Reload this page to try again.</p></div>`
      : `<div class="codes-empty"><strong>No codes yet</strong><p>Codes from your phone's SMS land here the moment they arrive.</p></div>`;
    status.textContent = failed ? "Couldn't load codes" : "No codes yet";
    return;
  }
  const ring = isLive(m) ? ringState(m) : null;
  const label = multiPhone() && m.device_name ? `Latest code from ${escapeHtml(m.device_name)}` : "Latest code";
  const others = state.recentCodes.slice(1, 5).map((code) => `
    <li>
      <strong>${escapeHtml(code.sender)}</strong>
      <span>${timeTag(code.received_ts)}</span>
      <button class="code-mini" type="button" data-copy-code="${escapeHtml(code.otp_code)}" title="Copy ${escapeHtml(code.otp_code)}">${escapeHtml(code.otp_code)}</button>
    </li>`).join("");
  panel.innerHTML = `
    <div class="code-card">
      <div>
        <div class="code-label">${label}</div>
        <button class="code-digits" type="button" data-hero-copy aria-label="Copy code ${escapeHtml(m.otp_code)}">${codeGroups(m.otp_code).map((g) => `<span>${escapeHtml(g)}</span>`).join("")}</button>
      </div>
      <div class="code-meta">
        <strong>${escapeHtml(m.sender)}</strong>
        <span>Arrived ${timeTag(m.received_ts)}</span>
        <span class="code-body">${escapeHtml(m.message)}</span>
      </div>
      <div class="code-side">
        ${ring ? `<div class="ring${ring.late ? " late" : ""}" role="img" aria-label="${ring.spoken}" title="Most codes expire within 10 minutes">
          <svg viewBox="0 0 58 58" aria-hidden="true"><circle class="track" cx="29" cy="29" r="24"/><circle class="left" cx="29" cy="29" r="24" stroke-dasharray="${ring.circumference.toFixed(2)}" stroke-dashoffset="${ring.offset.toFixed(2)}"/></svg>
          <span aria-hidden="true">${ring.label}</span>
        </div>` : ""}
        <button class="btn primary" type="button" data-hero-copy>${icon("copy")}Copy code</button>
      </div>
      ${others ? `<ul class="code-list" aria-label="Recent codes">${others}</ul>` : ""}
    </div>
    <button class="icon-btn code-close" type="button" data-hero-dismiss aria-label="Hide this code">${icon("x")}</button>`;
  status.textContent = `Latest code ${m.otp_code} from ${m.sender}`;
  if (arrived) {
    hero.classList.remove("arrived");
    void hero.offsetWidth; // restart the arrival animation
    hero.classList.add("arrived");
  }
}

export function copyLatestCode() {
  const code = state.recentCodes[0]?.otp_code;
  return code ? copyText(code, "Code copied") : false;
}

// Tick the ring without re-rendering (keeps keyboard focus on the buttons)
export function tickCodeHero() {
  const hero = $("#codeHero");
  const m = state.recentCodes[0] || null;
  if (!m) {
    if (hero.querySelector(".code-card")) renderCodeHero();
    return;
  }
  // The ring is the only part that changes with age: re-render once the code ages out of it.
  if (!isLive(m)) {
    if (hero.querySelector(".ring")) renderCodeHero();
    return;
  }
  const ring = ringState(m);
  const node = hero.querySelector(".ring");
  if (!node) return;
  node.classList.toggle("late", ring.late);
  node.setAttribute("aria-label", ring.spoken);
  $("circle.left", node).setAttribute("stroke-dashoffset", ring.offset.toFixed(2));
  $("span", node).innerHTML = ring.label;
}

$("#codeHero").addEventListener("click", async (event) => {
  const mini = event.target.closest("[data-copy-code]");
  if (mini) {
    await copyText(mini.dataset.copyCode, "Code copied");
    return;
  }
  const m = state.recentCodes[0];
  if (event.target.closest("[data-hero-dismiss]")) {
    if (!m) return;
    state.dismissedCodes.add(m.id);
    saveDismissed();
    renderCodeHero();
    return;
  }
  if (!m || !event.target.closest("[data-hero-copy]")) return;
  if (!(await copyText(m.otp_code, "Code copied"))) return;
  const stamp = document.createElement("span");
  stamp.className = "copied-stamp";
  stamp.textContent = "Copied";
  $("#codeHero").appendChild(stamp);
  setTimeout(() => stamp.remove(), 1600);
  if (!m.is_read) {
    try {
      await api("/messages/bulk", { method: "POST", body: { action: "read", ids: [m.id] } });
      m.is_read = true;
      const inThread = state.messages.find((x) => x.id === m.id);
      if (inThread) { inThread.is_read = true; renderThread(); }
      refreshCounts();
    } catch (error) { toastError(error); }
  }
});
