import { escapeHtml, timeTag } from "../lib/format.js?v=12";
import { $, icon } from "../lib/dom.js?v=12";
import { api, copyText, toastError } from "../lib/http.js?v=12";
import { CODE_TTL_SECONDS, multiPhone, state } from "../lib/state.js?v=12";
import { refreshCounts, renderThread } from "./inbox.js?v=12";

export function freshCode() {
  const m = state.latestCode;
  if (!m || state.dismissedCodes.has(m.id)) return null;
  return Date.now() / 1000 - m.received_ts < CODE_TTL_SECONDS ? m : null;
}

export async function loadLatestCode() {
  try {
    const recent = await api(`/messages?limit=20`);
    state.latestCode = recent.find((m) => m.otp_code) || null;
    renderCodeHero();
  } catch (error) { toastError(error); }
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

export function renderCodeHero({ arrived = false } = {}) {
  const hero = $("#codeHero");
  const m = freshCode();
  hero.hidden = !m;
  if (!m) { hero.innerHTML = ""; return; }
  const ring = ringState(m);
  const origin = [multiPhone() && m.device_name ? escapeHtml(m.device_name) : "", timeTag(m.received_ts)].filter(Boolean).join(", ");
  hero.innerHTML = `
    <div class="code-card">
      <div>
        <div class="code-label">Latest code</div>
        <button class="code-digits" type="button" data-hero-copy aria-label="Copy code ${escapeHtml(m.otp_code)}">${codeGroups(m.otp_code).map((g) => `<span>${escapeHtml(g)}</span>`).join("")}</button>
      </div>
      <div class="code-meta">
        <strong>${escapeHtml(m.sender)}</strong>
        <span>${origin}</span>
        <span class="code-body">${escapeHtml(m.message)}</span>
      </div>
      <div class="code-side">
        <div class="ring${ring.late ? " late" : ""}" role="img" aria-label="${ring.spoken}" title="Most codes expire within 10 minutes">
          <svg viewBox="0 0 58 58" aria-hidden="true"><circle class="track" cx="29" cy="29" r="24"/><circle class="left" cx="29" cy="29" r="24" stroke-dasharray="${ring.circumference.toFixed(2)}" stroke-dashoffset="${ring.offset.toFixed(2)}"/></svg>
          <span aria-hidden="true">${ring.label}</span>
        </div>
        <button class="btn primary" type="button" data-hero-copy>${icon("copy")}Copy code</button>
      </div>
    </div>
    <button class="icon-btn code-close" type="button" data-hero-dismiss aria-label="Hide this code">${icon("x")}</button>`;
  if (arrived) {
    hero.classList.remove("arrived");
    void hero.offsetWidth; // restart the arrival animation
    hero.classList.add("arrived");
  }
}

// Tick the ring without re-rendering (keeps keyboard focus on the buttons)

// Tick the ring without re-rendering (keeps keyboard focus on the buttons)
export function tickCodeHero() {
  const m = freshCode();
  if (!m) { if (!$("#codeHero").hidden) renderCodeHero(); return; }
  const ring = ringState(m);
  const node = $("#codeHero .ring");
  if (!node) return;
  node.classList.toggle("late", ring.late);
  node.setAttribute("aria-label", ring.spoken);
  $("circle.left", node).setAttribute("stroke-dashoffset", ring.offset.toFixed(2));
  $("span", node).innerHTML = ring.label;
}

$("#codeHero").addEventListener("click", async (event) => {
  const m = freshCode();
  if (!m) return;
  if (event.target.closest("[data-hero-dismiss]")) {
    state.dismissedCodes.add(m.id);
    renderCodeHero();
    return;
  }
  if (!event.target.closest("[data-hero-copy]")) return;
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
