import { barChart, lineChart, sparkline } from "./charts.js?v=10";

const API = "/dashboard/api";
const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

const VIEWS = ["inbox", "phone", "rules", "activity", "settings"];
const VIEW_ALIASES = { phones: "phone", forwarding: "rules", routing: "rules", alerts: "rules", watch: "rules" }; // old bookmarks
const PAGE_SIZE = 50;
const CODE_TTL_SECONDS = 10 * 60; // most one-time codes expire within 10 minutes

const state = {
  view: "inbox",
  me: null,
  settings: null,
  stats: null,
  conversations: [],
  selectedSender: null, // null = all messages
  device: "",
  q: "",
  unreadOnly: false,
  category: "", // inbox filter: "" = every category
  categories: [],
  messages: [],
  hasMore: false,
  devices: [],
  devicesLoaded: false,
  selectedDevice: null, // phone shown in the strip and on the Phone page
  stripHistory: [],
  historyHours: 72,
  latestCode: null,
  dismissedCodes: new Set(),
  channels: [],
  channelTypes: {},
  rules: [],
  watchRules: [],
  watchMetrics: null,
  sortRules: [],
  logs: [],
  logLevel: "",
  logQ: "",
};

// ------------------------------------------------------------------ helpers

function escapeHtml(value) {
  return String(value ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#039;" }[c]));
}
const icon = (name, cls = "i i-sm") => `<svg class="${cls}" aria-hidden="true"><use href="#i-${name}"/></svg>`;

function debounce(fn, ms) {
  let timer;
  return (...args) => { clearTimeout(timer); timer = setTimeout(() => fn(...args), ms); };
}

function storage(key, value) {
  try {
    if (value === undefined) return localStorage.getItem(key);
    if (value === null) localStorage.removeItem(key); else localStorage.setItem(key, value);
  } catch { /* storage unavailable */ }
  return null;
}

const timeFmt = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" });
const dayFmt = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric" });
const longDayFmt = new Intl.DateTimeFormat(undefined, { weekday: "long", month: "long", day: "numeric" });
const fullFmt = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });
const clockFmt = new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit", hourCycle: "h23" });

function relTime(seconds) {
  if (!seconds) return "";
  const date = new Date(seconds * 1000);
  const diff = (Date.now() - date.getTime()) / 1000;
  if (diff < 45) return "just now";
  if (diff < 3600) return `${Math.round(diff / 60)} min ago`;
  if (diff < 6 * 3600) return `${Math.floor(diff / 3600)} h ${Math.round((diff % 3600) / 60)} min ago`;
  const today = new Date(); today.setHours(0, 0, 0, 0);
  if (date >= today) return `at ${timeFmt.format(date)}`;
  if (date >= new Date(today.getTime() - 86400000)) return `yesterday at ${timeFmt.format(date)}`;
  return `on ${dayFmt.format(date)}`;
}
const fullTime = (seconds) => (seconds ? fullFmt.format(new Date(seconds * 1000)) : "");
const timeTag = (seconds) => `<time data-ts="${seconds || ""}" title="${escapeHtml(fullTime(seconds))}">${escapeHtml(relTime(seconds))}</time>`;

function refreshRelativeTimes() {
  for (const node of $$("[data-ts]")) {
    const ts = Number(node.dataset.ts);
    if (ts) node.textContent = relTime(ts);
  }
}

function duration(hours) {
  if (hours == null) return "Unknown";
  if (hours < 48) return `${Math.round(hours)} hours`;
  return `${Math.round(hours / 24)} days`;
}

function listJoin(items) {
  if (items.length <= 1) return items.join("");
  return `${items.slice(0, -1).join(", ")} and ${items[items.length - 1]}`;
}

function errorMessage(detail, fallback) {
  if (!detail) return fallback;
  if (typeof detail === "string") return detail;
  if (Array.isArray(detail)) return detail.map((d) => `${(d.loc || []).slice(-1)[0] ?? ""}: ${d.msg}`).join("; ");
  return detail.message || fallback;
}

class AuthRequired extends Error {}

async function api(path, { method = "GET", body } = {}) {
  const headers = { "X-SMS-Relay": "1" };
  if (body !== undefined) headers["Content-Type"] = "application/json";
  const response = await fetch(`${API}${path}`, {
    method, headers, credentials: "same-origin", body: body === undefined ? undefined : JSON.stringify(body),
  });
  let data = null;
  try { data = await response.json(); } catch { /* empty body */ }
  if (response.status === 401) {
    showLogin(data?.detail);
    throw new AuthRequired("Sign-in required");
  }
  if (!response.ok) {
    const error = new Error(errorMessage(data?.detail ?? data?.message, `Request failed (${response.status})`));
    error.status = response.status;
    error.data = data;
    throw error;
  }
  return data;
}

function toast(text, { title, action, tone, timeout = 5000 } = {}) {
  const node = document.createElement("div");
  node.className = `toast${tone === "error" ? " error" : ""}`;
  node.setAttribute("role", tone === "error" ? "alert" : "status");
  node.innerHTML = `<div class="toast-text">${title ? `<strong>${escapeHtml(title)}</strong>` : ""}${escapeHtml(text)}</div>`;
  if (action) {
    const button = document.createElement("button");
    button.type = "button";
    button.textContent = action.label;
    button.addEventListener("click", () => { action.run(); node.remove(); });
    node.appendChild(button);
  }
  const close = document.createElement("button");
  close.type = "button";
  close.setAttribute("aria-label", "Dismiss");
  close.innerHTML = icon("x");
  close.addEventListener("click", () => node.remove());
  node.appendChild(close);
  $("#toasts").appendChild(node);
  setTimeout(() => node.remove(), timeout);
}
const toastError = (error) => { if (!(error instanceof AuthRequired)) toast(error.message, { tone: "error" }); };

async function copyText(text, label = "Copied") {
  try {
    await navigator.clipboard.writeText(text);
    toast(`${label}: ${text}`, { timeout: 2500 });
    return true;
  } catch {
    toast("This browser blocked clipboard access. Select the text and copy it instead.", { tone: "error" });
    return false;
  }
}

function confirmDialog(title, text, confirmLabel = "Delete") {
  return new Promise((resolve) => {
    const modal = $("#modal");
    modal.innerHTML = `
      <form method="dialog">
        <div class="modal-head"><h2>${escapeHtml(title)}</h2></div>
        <div class="modal-body"><p class="muted">${escapeHtml(text)}</p></div>
        <div class="modal-foot"><button class="btn" value="cancel">Cancel</button><button class="btn primary" value="ok">${escapeHtml(confirmLabel)}</button></div>
      </form>`;
    modal.addEventListener("close", () => resolve(modal.returnValue === "ok"), { once: true });
    modal.showModal();
  });
}

const webhookUrl = () => `${location.origin}/api/sms`;

// Chrome routes Esc through the form rather than the dialog, and every modal's submit handler
// prevents the default — so the dialog has to be closed by hand.
$("#modal").addEventListener("keydown", (event) => {
  if (event.key === "Escape") $("#modal").close();
});

// ------------------------------------------------------------------ auth

function showLogin(detail) {
  const options = typeof detail === "object" && detail ? detail : {};
  $("#login").hidden = false;
  const adminLogin = options.admin_login !== false;
  $("#loginFields").hidden = !adminLogin;
  $("#loginReload").hidden = !options.access_sso;
  $("#loginText").textContent = options.access_sso && adminLogin
    ? "Your Cloudflare Access session has expired. Reload to sign in again, or use the admin token."
    : options.access_sso
      ? "Your Cloudflare Access session has expired. Reload the page to sign in again."
      : "Enter the admin token to open the dashboard.";
  if (adminLogin) setTimeout(() => $("#loginToken").focus(), 50);
}

$("#loginReload").addEventListener("click", () => window.location.reload());
$("#loginForm").addEventListener("submit", async (event) => {
  event.preventDefault();
  $("#loginError").textContent = "";
  try {
    await api("/login", { method: "POST", body: { token: $("#loginToken").value } });
    $("#login").hidden = true;
    $("#loginToken").value = "";
    boot();
  } catch (error) {
    if (!(error instanceof AuthRequired)) $("#loginError").textContent = error.message;
    else { $("#loginError").textContent = "That admin token didn't match. Check it and try again."; $("#login").hidden = false; }
  }
});

function renderIdentity() {
  const me = state.me;
  if (!me) return;
  const labels = {
    "local": "Signed in from your local network",
    "cloudflare-access": "Signed in with Cloudflare Access",
    "admin-token": "Signed in with the admin token",
    "admin-session": "Signed in with the admin token",
  };
  const name = me.method === "local" ? "Local network" : me.user;
  const initial = (name.replace(/[^\p{L}\p{N}]/gu, "")[0] || "?").toUpperCase();
  $("#identity").innerHTML = `<span class="avatar" aria-hidden="true">${escapeHtml(initial)}</span><span class="who">${escapeHtml(name)}</span>`;
  $("#identity").title = labels[me.method] || "";
  $("#logoutBtn").hidden = !me.can_logout;
}

$("#logoutBtn").addEventListener("click", async () => {
  try {
    const result = await api("/logout", { method: "POST" });
    window.location.href = result.logout_url || "/dashboard/";
  } catch (error) { toastError(error); }
});

// ------------------------------------------------------------------ theme

const THEMES = ["", "light", "dark"];
const THEME_NAMES = { "": "match system", light: "light", dark: "dark" };
function applyTheme(theme) {
  if (theme) document.documentElement.dataset.theme = theme; else delete document.documentElement.dataset.theme;
  storage("smsRelayTheme", theme || null);
  const iconName = theme === "light" ? "sun" : theme === "dark" ? "moon" : "auto";
  $("#themeToggle").innerHTML = icon(iconName, "i");
  $("#themeToggle").setAttribute("aria-label", `Theme: ${THEME_NAMES[theme || ""]}`);
  $("#themeSelect").value = theme || "";
  // Charts read CSS tokens at paint time; repaint the visible ones
  renderPhoneStrip();
  if (state.view === "activity") renderVolume();
  if (state.view === "phone") loadHistory();
  if (state.view === "rules") drawWires();
}
$("#themeToggle").addEventListener("click", () => applyTheme(THEMES[(THEMES.indexOf(document.documentElement.dataset.theme || "") + 1) % THEMES.length]));
$("#themeSelect").addEventListener("change", (e) => applyTheme(e.target.value));

// ------------------------------------------------------------------ navigation

function resolveView(hash) {
  const name = hash.replace(/^#/, "");
  const view = VIEW_ALIASES[name] || name;
  return VIEWS.includes(view) ? view : null;
}

function setView(view) {
  state.view = view;
  for (const item of $$(".nav-item")) {
    const active = item.dataset.view === view;
    item.classList.toggle("active", active);
    if (active) item.setAttribute("aria-current", "page"); else item.removeAttribute("aria-current");
  }
  for (const section of $$(".view")) section.classList.toggle("active", section.id === `view-${view}`);
  if (view === "phone") { renderPhone(); loadHistory(); }
  if (view === "rules") { loadForwarding(); loadAlerts(); }
  if (view === "activity") { loadLogs(); renderVolume(); }
  if (view === "settings") loadSettings();
  window.scrollTo({ top: 0 });
}
const go = (view) => { location.hash = view; };
window.addEventListener("hashchange", () => {
  const view = resolveView(location.hash);
  if (view && view !== state.view) setView(view);
});

function setLive(on, text) {
  const node = $("#liveStatus");
  node.classList.toggle("on", on);
  node.querySelector("span").textContent = text;
}

// ------------------------------------------------------------------ the phone

const currentDevice = () => state.devices.find((d) => d.device_name === state.selectedDevice) || state.devices[0] || null;
const multiPhone = () => state.devices.length > 1;

function statusLabel(d) {
  if (d.status === "offline") return "Offline";
  if (d.status === "degraded") return d.service_enabled === false ? "Forwarding paused" : "No signal";
  return "Healthy";
}
const statusPill = (d) => `<span class="status ${d.status}"><span class="dot" aria-hidden="true"></span>${statusLabel(d)}</span>`;

function batteryGlyph(level) {
  const width = Math.max(1, Math.round((Math.min(100, level) / 100) * 22));
  return `<svg class="battery-glyph" viewBox="0 0 30 15" aria-hidden="true"><rect class="case" x="0.7" y="0.7" width="25.6" height="13.6" rx="3"/><rect class="cap" x="27.3" y="4.5" width="2.2" height="6" rx="1"/><rect class="level ${level <= 15 ? "low" : ""}" x="2.6" y="2.6" width="${width}" height="9.8" rx="1.6"/></svg>`;
}

function phoneSwitcher(id) {
  if (!multiPhone()) return "";
  const current = currentDevice()?.device_name;
  return `<label class="phone-switch"><span class="sr-only">Show phone</span><select class="select js-phone-select" id="${id}">${
    state.devices.map((d) => `<option value="${escapeHtml(d.device_name)}" ${d.device_name === current ? "selected" : ""}>${escapeHtml(d.device_name)}</option>`).join("")
  }</select></label>`;
}

document.addEventListener("change", (event) => {
  if (!event.target.classList?.contains("js-phone-select")) return;
  state.selectedDevice = event.target.value;
  storage("smsRelayPhone", state.selectedDevice);
  renderPhoneStrip();
  loadStripHistory();
  if (state.view === "phone") { renderPhone(); loadHistory(); }
});

async function loadDevices() {
  try {
    state.devices = await api("/devices");
    state.devicesLoaded = true;
    renderDeviceOptions();
    renderPhoneStrip();
    if (state.view === "phone") { renderPhone(); loadHistory(); }
    if (state.view === "rules" && state.channels.length) renderRoutingFlow();
  } catch (error) { toastError(error); }
}

async function loadStripHistory() {
  const d = currentDevice();
  if (!d) return;
  try {
    state.stripHistory = await api(`/device-history?device=${encodeURIComponent(d.device_name)}&hours=24`);
    renderPhoneStrip();
  } catch (error) { toastError(error); }
}
const loadStripHistorySoon = debounce(loadStripHistory, 800);

function renderPhoneStrip() {
  const strip = $("#phoneStrip");
  const d = currentDevice();
  if (!state.devicesLoaded) return;
  if (!d) {
    strip.innerHTML = `
      <div class="strip-empty">
        <h2>No phone connected yet</h2>
        <p>In the companion app, enter <b>${escapeHtml(webhookUrl())}</b> and your token, then tap <b>Test Heartbeat</b>. Your phone will show up here.</p>
      </div>`;
    return;
  }
  const network = d.network_connection_mode === "Wi-Fi" ? "wifi" : "signal";
  const watchTripped = state.watchRules.filter((rule) => rule.enabled
    && (rule.readings || []).some((r) => r.tripped && r.device_name === d.device_name));
  strip.innerHTML = `
    <div>
      <div class="strip-name"><h2>${escapeHtml(d.device_name)}</h2>${statusPill(d)}${phoneSwitcher("stripPhoneSelect")}</div>
      <div class="strip-facts">
        <span class="strip-fact">${batteryGlyph(d.battery_level)}<strong>${d.battery_level}%</strong>${d.is_charging ? "charging" : "on battery"}</span>
        <span class="strip-fact${d.signal_status === "Connected" ? "" : " warn"}">${icon(network)}<strong>${escapeHtml(d.network_connection_mode)}</strong>${d.signal_status === "Connected" ? "" : "no signal"}</span>
        <span class="strip-fact${d.service_enabled ? "" : " warn"}"><strong>${d.service_enabled ? "Forwarding on" : "Forwarding paused"}</strong></span>
        <span class="strip-fact${d.status === "offline" ? " warn" : ""}">Checked in <strong>${timeTag(d.last_seen)}</strong></span>
        ${watchTripped.length ? `<span class="strip-fact warn">${icon("alert")}<strong>${watchTripped.length} watch ${watchTripped.length === 1 ? "alert" : "alerts"} tripped</strong></span>` : ""}
      </div>
    </div>
    <div class="strip-spark"><div class="chart" id="stripSpark"></div><span>Battery over the last 24 hours</span></div>`;
  sparkline($("#stripSpark"), state.stripHistory.map((r) => ({ t: r.ts * 1000, v: r.battery_level })), { label: "Battery over the last 24 hours" });
}

function renderPhone() {
  const view = $("#phoneView");
  const history = $("#phoneHistory");
  $("#view-phone").appendChild(history); // keep the chart node alive across re-renders
  const d = currentDevice();
  if (!d) {
    history.hidden = true;
    view.innerHTML = `
      <header class="view-head"><h1>Phone</h1></header>
      <div class="empty"><strong>No phone connected yet</strong>In the companion app, enter <b>${escapeHtml(webhookUrl())}</b> and your token, then tap <b>Test Heartbeat</b>.</div>`;
    return;
  }
  const fact = (label, value, warn = false) => `<dt>${label}</dt><dd${warn ? ' class="warn"' : ""}>${value}</dd>`;
  const level = Math.max(0, Math.min(100, d.battery_level));
  view.innerHTML = `
    <div class="phone-head">
      <div>
        <h1>${escapeHtml(d.device_name)}</h1>
        <div class="sub">${statusPill(d)}<span>${escapeHtml(d.android_version)}</span><span>Checked in ${timeTag(d.last_seen)}</span></div>
      </div>
      ${phoneSwitcher("phonePageSelect")}
    </div>
    <div class="phone-body">
      <div>
        <div class="battery-big">${d.battery_level}<small>%</small></div>
        <svg class="battery-bar" viewBox="0 0 100 10" preserveAspectRatio="none" aria-hidden="true"><rect class="track" width="100" height="10" rx="5"/><rect class="fill ${level <= 15 ? "low" : ""}" width="${level}" height="10" rx="5"/></svg>
        <p class="battery-line">${d.is_charging ? `Charging from ${escapeHtml(d.charge_type)}` : "On battery"}, ${d.battery_temp_c}°C</p>
        <dl class="facts">
          ${fact("Forwarding", d.service_enabled ? "On" : "Paused in the app", !d.service_enabled)}
          ${fact("Network", escapeHtml(d.network_connection_mode))}
          ${fact("Signal", d.signal_status === "Connected" ? "Connected" : "No signal", d.signal_status !== "Connected")}
          ${fact("SMS received by the app", d.total_received)}
          ${fact("Forwarded to the relay", d.total_forwarded)}
          ${fact("Failed to forward", d.total_failed, d.total_failed > 0)}
          ${fact("Time to reach the relay", `${d.latency_ms} ms`)}
          ${fact("Running for", duration(d.uptime_hours))}
          ${fact("Free storage", `${d.free_storage_gb} GB`)}
          ${fact("Local IP", escapeHtml(d.ip_address || "Unknown"))}
          ${fact("Gateway IP", escapeHtml(d.client_ip || "Unknown"))}
          ${fact("First seen", escapeHtml(dayFmt.format(new Date(d.first_seen * 1000))))}
        </dl>
        <div class="phone-actions"><button class="btn sm danger" id="removeDevice" type="button">${icon("trash")}Remove this phone</button></div>
      </div>
      <div class="history-slot"></div>
    </div>`;
  $(".history-slot", view).appendChild(history);
  history.hidden = false;
}

$("#phoneView").addEventListener("click", async (event) => {
  if (!event.target.closest("#removeDevice")) return;
  const d = currentDevice();
  if (!d || !(await confirmDialog(`Remove ${d.device_name}?`, "Its status and history are deleted. Messages stay in your inbox. It comes back on its next check-in.", "Remove phone"))) return;
  try {
    await api(`/devices?device=${encodeURIComponent(d.device_name)}`, { method: "DELETE" });
    state.selectedDevice = null;
    await loadDevices();
    loadStats();
  } catch (error) { toastError(error); }
});

$("#rangeChips").addEventListener("click", (event) => {
  const button = event.target.closest("[data-hours]");
  if (!button) return;
  state.historyHours = Number(button.dataset.hours);
  for (const b of $$("#rangeChips button")) b.classList.toggle("active", b === button);
  loadHistory();
});

async function loadHistory() {
  const d = currentDevice();
  if (!d || state.view !== "phone") return;
  try {
    const rows = await api(`/device-history?device=${encodeURIComponent(d.device_name)}&hours=${state.historyHours}`);
    const short = state.historyHours <= 24;
    const timeFormat = (t, full) => (full ? fullFmt.format(new Date(t)) : short ? timeFmt.format(new Date(t)) : dayFmt.format(new Date(t)));
    lineChart($("#batteryChart"), rows.map((r) => ({ t: r.ts * 1000, v: r.battery_level })), { yMax: 100, unit: "%", timeFormat, escape: escapeHtml, empty: "No check-ins in this period" });
    lineChart($("#latencyChart"), rows.map((r) => ({ t: r.ts * 1000, v: r.latency_ms })), { unit: " ms", timeFormat, escape: escapeHtml, empty: "No check-ins in this period" });
  } catch (error) { toastError(error); }
}
const loadHistorySoon = debounce(loadHistory, 800);

function renderDeviceOptions() {
  const names = state.devices.map((d) => d.device_name);
  for (const select of [$("#deviceFilter"), $("#previewDevice")]) {
    const current = select.value;
    const first = select.options[0].outerHTML;
    select.innerHTML = first + names.map((n) => `<option value="${escapeHtml(n)}">${escapeHtml(n)}</option>`).join("");
    select.value = names.includes(current) ? current : "";
  }
  // With one phone, filtering by phone is noise
  $("#deviceFilter").hidden = !multiPhone();
  $("#previewDeviceField").hidden = !multiPhone();
}

// ------------------------------------------------------------------ latest code (the hero)

function freshCode() {
  const m = state.latestCode;
  if (!m || state.dismissedCodes.has(m.id)) return null;
  return Date.now() / 1000 - m.received_ts < CODE_TTL_SECONDS ? m : null;
}

async function loadLatestCode() {
  try {
    const recent = await api(`/messages?limit=20`);
    state.latestCode = recent.find((m) => m.otp_code) || null;
    renderCodeHero();
  } catch (error) { toastError(error); }
}

function codeGroups(code) {
  if (code.length === 6) return [code.slice(0, 3), code.slice(3)];
  if (code.length === 8) return [code.slice(0, 4), code.slice(4)];
  return [code];
}

function ringState(m) {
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

function renderCodeHero({ arrived = false } = {}) {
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
function tickCodeHero() {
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

// ------------------------------------------------------------------ stats & activity volume

async function loadStats() {
  try {
    const offset = -new Date().getTimezoneOffset();
    state.stats = await api(`/stats?tz_offset=${offset}`);
    renderStats();
  } catch (error) { toastError(error); }
}

function renderStats() {
  const s = state.stats;
  if (!s) return;
  $("#navUnread").textContent = s.unread ? (s.unread > 99 ? "99+" : s.unread) : "";
  $("#navOffline").textContent = s.devices.offline || "";
  if (state.view === "activity") renderVolume();
}

function renderVolume() {
  const s = state.stats;
  if (!s) return;
  const total14 = s.per_day.reduce((sum, d) => sum + d.count, 0);
  const parts = [`${s.today} today`, `${s.unread} unread`];
  if (s.failed_deliveries_today) parts.push(`${s.failed_deliveries_today} failed ${s.failed_deliveries_today === 1 ? "delivery" : "deliveries"} today`);
  $("#volumeSummary").textContent = `${total14.toLocaleString()} messages in the last 14 days: ${listJoin(parts)}.`;
  const days = s.per_day.map((p) => {
    const date = new Date(`${p.day}T12:00:00`);
    return { label: dayFmt.format(date), value: p.count };
  });
  barChart($("#perDayChart"), days, { height: 110, escape: escapeHtml });
}

// ------------------------------------------------------------------ inbox

function messageQuery(extra = {}) {
  const params = new URLSearchParams();
  if (state.q) params.set("q", state.q);
  if (state.device) params.set("device", state.device);
  if (state.selectedSender) params.set("sender", state.selectedSender);
  if (state.unreadOnly) params.set("unread", "true");
  if (state.category) params.set("category", state.category);
  for (const [k, v] of Object.entries(extra)) params.set(k, v);
  return params.toString();
}

async function loadConversations() {
  try {
    const params = new URLSearchParams();
    if (state.device) params.set("device", state.device);
    if (state.q) params.set("q", state.q);
    state.conversations = await api(`/conversations?${params}`);
    renderConversations();
  } catch (error) { toastError(error); }
}

function renderConversations() {
  const list = $("#convList");
  let convs = state.conversations;
  if (state.unreadOnly) convs = convs.filter((c) => c.unread > 0);
  const totalUnread = state.conversations.reduce((sum, c) => sum + c.unread, 0);
  const totalCount = state.conversations.reduce((sum, c) => sum + c.count, 0);
  const allItem = `
    <button class="conv all ${totalUnread ? "unread" : ""} ${state.selectedSender === null ? "active" : ""}" data-sender="">
      <span class="conv-name">All messages</span>
      <span class="conv-time">${totalUnread ? `${totalUnread} unread` : ""}</span>
      <span class="conv-snippet">${totalCount.toLocaleString()} ${totalCount === 1 ? "message" : "messages"}${state.device ? ` from ${escapeHtml(state.device)}` : ""}</span>
    </button>`;
  const items = convs.map((c) => {
    const snippet = c.last_otp ? `Code <span class="code-inline">${escapeHtml(c.last_otp)}</span>` : escapeHtml(c.last_message);
    return `
      <button class="conv ${c.unread ? "unread" : ""} ${state.selectedSender === c.sender ? "active" : ""}" data-sender="${escapeHtml(c.sender)}">
        <span class="conv-name">${escapeHtml(c.sender)}${c.unread ? `<span class="sr-only">, ${c.unread} unread</span>` : ""}</span>
        <span class="conv-time">${timeTag(c.last_received_ts)}</span>
        <span class="conv-snippet">${snippet}</span>
      </button>`;
  }).join("");
  const filtered = state.q || state.device || state.unreadOnly;
  const empty = !convs.length
    ? `<div class="empty"><strong>${filtered ? "No matches" : "Nothing here yet"}</strong>${filtered ? "Try a different search or filter." : "SMS from your phone will land here the moment they arrive."}</div>`
    : "";
  list.innerHTML = allItem + items + empty;
}

$("#convList").addEventListener("click", (event) => {
  const item = event.target.closest(".conv");
  if (!item) return;
  state.selectedSender = item.dataset.sender || null;
  $("#inbox").classList.add("thread-open");
  if (window.matchMedia("(max-width: 760px)").matches) $("#inbox").scrollIntoView({ block: "start" });
  renderConversations();
  loadMessages();
});
$("#threadBack").addEventListener("click", () => $("#inbox").classList.remove("thread-open"));

async function loadMessages({ append = false } = {}) {
  try {
    const before = append && state.messages.length ? { before_id: state.messages[state.messages.length - 1].id } : {};
    const page = await api(`/messages?${messageQuery({ limit: PAGE_SIZE, ...before })}`);
    state.messages = append ? state.messages.concat(page) : page;
    state.hasMore = page.length === PAGE_SIZE;
    renderThread();
    scheduleMarkRead();
  } catch (error) { toastError(error); }
}

function deliveryTrail(deliveries) {
  // Latest attempt per channel
  const latest = new Map();
  for (const d of deliveries || []) latest.set(d.channel, d);
  const sent = [...latest.values()].filter((d) => d.status === "sent").map((d) => escapeHtml(d.channel));
  const failed = [...latest.values()].filter((d) => d.status !== "sent");
  return [
    sent.length ? `<span class="sent">${icon("check")}Sent to ${listJoin(sent)}</span>` : "",
    ...failed.map((d) => `<span class="failed" title="${escapeHtml(d.error || "Delivery failed")}">${icon("x")}Couldn't reach ${escapeHtml(d.channel)}</span>`),
  ].join("");
}

function categoryStamp(m) {
  const meta = CATEGORY_META[m.category] || CATEGORY_META.other;
  const byHand = m.category_source === "manual" ? ' <span class="faint">by you</span>' : "";
  return `<button class="cat-stamp ${meta.tone}" type="button" data-category-set="${m.id}" title="Change how this message is sorted">${icon(meta.icon)}${escapeHtml(meta.label)}${byHand}</button>`;
}

function messageHtml(m) {
  const showSender = state.selectedSender === null;
  const date = new Date(m.received_ts * 1000);
  return `
    <article class="letter${m.is_read ? "" : " unread"}" data-id="${m.id}">
      <div class="when">
        ${m.is_read ? "" : '<span class="sr-only">Unread message</span>'}
        <b title="${escapeHtml(fullTime(m.received_ts))}">${escapeHtml(clockFmt.format(date))}</b>
        <span>${escapeHtml(dayFmt.format(date))}</span>
      </div>
      <div>
        <div class="letter-top">
          ${showSender ? `<button class="letter-from" data-open-sender="${escapeHtml(m.sender)}" type="button">${escapeHtml(m.sender)}</button>` : ""}
          ${categoryStamp(m)}
        </div>
        ${m.otp_code ? `<button class="otp" type="button" data-copy="${escapeHtml(m.otp_code)}" aria-label="Copy code ${escapeHtml(m.otp_code)}"><span class="digits">${escapeHtml(m.otp_code)}</span><span class="hint">${icon("copy")}Copy</span></button>` : ""}
        <div class="letter-body">${escapeHtml(m.message)}</div>
        <div class="letter-trail">
          ${deliveryTrail(m.deliveries)}
          ${multiPhone() && m.device_name ? `<span>${icon("phone")}${escapeHtml(m.device_name)}</span>` : ""}
        </div>
      </div>
      <div class="letter-actions">
        <button class="icon-btn" data-action="${m.is_read ? "unread" : "read"}" type="button" title="Mark as ${m.is_read ? "unread" : "read"}" aria-label="Mark as ${m.is_read ? "unread" : "read"}">${icon(m.is_read ? "mail" : "envelope-open", "i")}</button>
        <button class="icon-btn" data-action="resend" type="button" title="Send again" aria-label="Send again">${icon("resend", "i")}</button>
        <button class="icon-btn" data-action="copy" type="button" title="Copy text" aria-label="Copy text">${icon("copy", "i")}</button>
        <button class="icon-btn danger" data-action="delete" type="button" title="Delete" aria-label="Delete message">${icon("trash", "i")}</button>
      </div>
    </article>`;
}

function renderThread() {
  const conv = state.conversations.find((c) => c.sender === state.selectedSender);
  $("#threadTitle").textContent = state.selectedSender ?? "All messages";
  const filters = [state.device && `from ${state.device}`, state.q && `matching “${state.q}”`, state.unreadOnly && "unread only", state.category && `sorted as ${categoryLabel(state.category)}`].filter(Boolean);
  const count = conv ? `${conv.count} ${conv.count === 1 ? "message" : "messages"}` : "";
  $("#threadSub").textContent = [count, ...filters].filter(Boolean).join(", ");
  $("#deleteConversation").hidden = state.selectedSender === null;
  $("#exportCsv").href = `${API}/messages/export.csv?${messageQuery()}`;

  const thread = $("#thread");
  if (!state.messages.length) {
    thread.innerHTML = `<div class="empty"><strong>Nothing to show</strong>${state.unreadOnly ? "You've read everything." : "No messages match these filters."}</div>`;
    return;
  }
  thread.innerHTML = state.messages.map(messageHtml).join("") +
    (state.hasMore ? '<div class="load-more"><button class="btn" id="loadMore" type="button">Show older messages</button></div>' : "");
}

$("#thread").addEventListener("click", async (event) => {
  const copy = event.target.closest("[data-copy]");
  if (copy) return copyText(copy.dataset.copy, "Code copied");
  const senderLink = event.target.closest("[data-open-sender]");
  if (senderLink) {
    state.selectedSender = senderLink.dataset.openSender;
    renderConversations();
    return loadMessages();
  }
  if (event.target.closest("#loadMore")) return loadMessages({ append: true });
  const stamp = event.target.closest("[data-category-set]");
  if (stamp) {
    const message = state.messages.find((m) => m.id === Number(stamp.dataset.categorySet));
    if (message) categoryModal(message);
    return;
  }
  const button = event.target.closest("[data-action]");
  if (!button) return;
  const id = Number(button.closest(".letter").dataset.id);
  const message = state.messages.find((m) => m.id === id);
  const action = button.dataset.action;
  try {
    if (action === "copy") return copyText(message.message, "Message copied");
    if (action === "resend") {
      await api(`/messages/${id}/resend`, { method: "POST" });
      return toast("Sending again to its channels", { timeout: 3000 });
    }
    if (action === "delete" && !(await confirmDialog("Delete this message?", "It will be permanently removed from your inbox."))) return;
    await api("/messages/bulk", { method: "POST", body: { action, ids: [id] } });
    if (action === "delete") state.messages = state.messages.filter((m) => m.id !== id);
    else message.is_read = action === "read";
    renderThread();
    refreshCounts();
  } catch (error) { toastError(error); }
});

// Opening a conversation marks its loaded unread messages as read ("All messages" never does)
const scheduleMarkRead = debounce(async () => {
  if (document.hidden || state.view !== "inbox" || state.unreadOnly || state.selectedSender === null) return;
  if (window.matchMedia("(max-width: 760px)").matches && !$("#inbox").classList.contains("thread-open")) return;
  const ids = state.messages.filter((m) => !m.is_read).map((m) => m.id);
  if (!ids.length) return;
  try {
    await api("/messages/bulk", { method: "POST", body: { action: "read", ids } });
    for (const m of state.messages) if (ids.includes(m.id)) m.is_read = true;
    renderThread();
    refreshCounts();
  } catch (error) { toastError(error); }
}, 1500);
document.addEventListener("visibilitychange", () => { if (!document.hidden) scheduleMarkRead(); });

const refreshCounts = debounce(() => { loadConversations(); loadStats(); loadCategories(); }, 300);

$("#markAllRead").addEventListener("click", async () => {
  try {
    const body = state.selectedSender ? { action: "read", sender: state.selectedSender } : { action: "read", all: true };
    const result = await api("/messages/bulk", { method: "POST", body });
    for (const m of state.messages) m.is_read = true;
    renderThread();
    refreshCounts();
    toast(`Marked ${result.updated} ${result.updated === 1 ? "message" : "messages"} as read`, { timeout: 2500 });
  } catch (error) { toastError(error); }
});

$("#deleteConversation").addEventListener("click", async () => {
  const sender = state.selectedSender;
  if (!sender || !(await confirmDialog(`Delete every message from ${sender}?`, "They will be permanently removed from your inbox."))) return;
  try {
    await api("/messages/bulk", { method: "POST", body: { action: "delete", sender } });
    state.selectedSender = null;
    $("#inbox").classList.remove("thread-open");
    refreshCounts();
    loadMessages();
  } catch (error) { toastError(error); }
});

const onSearch = debounce(() => { loadConversations(); loadMessages(); }, 250);
$("#searchInput").addEventListener("input", (e) => { state.q = e.target.value.trim(); onSearch(); });
$("#deviceFilter").addEventListener("change", (e) => { state.device = e.target.value; loadConversations(); loadMessages(); });
$("#unreadOnly").addEventListener("change", (e) => { state.unreadOnly = e.target.checked; renderConversations(); loadMessages(); });

// ------------------------------------------------------------------ routing

const CHANNEL_GLYPH = { email: "@", telegram: "TG", discord: "DC", slack: "SL", ntfy: "nt", pushover: "PO", webhook: "{ }" };

async function loadForwarding() {
  try {
    const [types, channels, rules] = await Promise.all([
      Object.keys(state.channelTypes).length ? state.channelTypes : api("/channel-types"),
      api("/channels"),
      api("/rules"),
    ]);
    state.channelTypes = types;
    state.channels = channels;
    state.rules = rules;
    renderRoutingFlow();
  } catch (error) { toastError(error); }
}

const channelName = (id) => state.channels.find((c) => String(c.id) === String(id))?.name ?? `#${id}`;
const channelActive = (c) => c.enabled;

function describeRule(r) {
  const conds = [];
  if (r.match_sender) conds.push(`the sender contains <b>${escapeHtml(r.match_sender)}</b>`);
  if (r.match_body) conds.push(`the text contains <b>${escapeHtml(r.match_body)}</b>`);
  if (r.match_device && multiPhone()) conds.push(`it came from <b>${escapeHtml(r.match_device)}</b>`);
  if (r.otp_only) conds.push("it has a <b>code</b>");
  const when = conds.length ? `When ${listJoin(conds)}` : "Every SMS";
  const then = r.action === "drop"
    ? "keep it in the inbox only"
    : `send to ${listJoin(r.channel_ids.map((id) => `<b>${escapeHtml(channelName(id))}</b>`))}`;
  return `${when}, ${then}.`;
}

function renderRoutingFlow() {
  const phones = state.devices.length ? state.devices : [{ device_name: "Your phone", status: "offline", placeholder: true }];
  $("#flowSource").innerHTML = `<h2>Phone</h2>${phones.map((d) => `
    <div class="node source-node" data-node="src">
      <strong>${escapeHtml(d.device_name)}</strong>
      <span>${d.placeholder ? "Not connected yet" : statusLabel(d)}</span>
    </div>`).join("")}`;

  $("#ruleList").innerHTML = state.rules.map((r, i) => `
    <li class="node rule-node${r.enabled ? "" : " off"}" data-node="rule-${r.id}" data-id="${r.id}">
      <span class="rule-num" aria-hidden="true">${i + 1}</span>
      <div>
        <div class="rule-name"><span class="sr-only">Rule ${i + 1}: </span>${escapeHtml(r.name)}${r.enabled ? "" : ' <span class="faint">(off)</span>'}</div>
        <div class="rule-desc">${describeRule(r)}</div>
      </div>
      <div class="rule-tools">
        <button class="icon-btn" data-move="-1" type="button" aria-label="Move up" ${i === 0 ? "disabled" : ""}>${icon("up")}</button>
        <button class="icon-btn" data-move="1" type="button" aria-label="Move down" ${i === state.rules.length - 1 ? "disabled" : ""}>${icon("down")}</button>
        <button class="icon-btn" data-edit-rule type="button" aria-label="Edit rule">${icon("edit")}</button>
        <button class="icon-btn danger" data-delete-rule type="button" aria-label="Delete rule">${icon("trash")}</button>
      </div>
    </li>`).join("") || '<li class="faint">No rules yet. Everything goes to your default channels.</li>';

  const hasDrop = state.rules.some((r) => r.action === "drop");
  $("#channelList").innerHTML = state.channels.map((c) => {
    const type = state.channelTypes[c.type]?.label || c.type;
    const subtitle = c.builtin ? (c.config.to || "Add recipients in Settings") : type;
    const tags = [
      (c.builtin ? c.enabled : c.is_default) ? '<span class="tag-default">Default</span>' : "",
      c.alerts && c.enabled ? "<span>Gets phone alerts</span>" : "",
      !c.enabled ? `<span>${c.builtin ? "Not set up" : "Turned off"}</span>` : "",
    ].join("");
    const actions = c.builtin
      ? `<button class="btn sm" data-test-builtin type="button" ${c.enabled ? "" : "disabled"}>Send test</button><button class="btn sm" data-goto-settings type="button">Set up in Settings</button>`
      : `<button class="btn sm" data-test="${c.id}" type="button">Send test</button><button class="btn sm" data-edit="${c.id}" type="button">Edit</button><button class="icon-btn danger" data-delete="${c.id}" type="button" aria-label="Delete ${escapeHtml(c.name)}">${icon("trash")}</button>`;
    return `
      <div class="node channel-node${c.enabled ? "" : " off"}" data-node="ch-${escapeHtml(c.id)}">
        <span class="channel-glyph" aria-hidden="true">${escapeHtml(CHANNEL_GLYPH[c.type] || "?")}</span>
        <span class="channel-name">${escapeHtml(c.name)}</span>
        <span class="channel-sub">${escapeHtml(subtitle)}</span>
        <div class="channel-tags">${tags}</div>
        <div class="channel-actions">${actions}</div>
      </div>`;
  }).join("") + (hasDrop ? `<div class="node sink-node" data-node="sink">${icon("archive")}Inbox only, not sent anywhere</div>` : "");

  requestAnimationFrame(drawWires);
}

function anchor(node, side, box) {
  const r = node.getBoundingClientRect();
  return { x: (side === "right" ? r.right : r.left) - box.left, y: r.top + Math.min(r.height / 2, 26) - box.top };
}

function drawWires() {
  const flow = $("#flow");
  const svg = $("#flowWires");
  if (state.view !== "rules" || getComputedStyle(svg).display === "none") return;
  const box = flow.getBoundingClientRect();
  svg.setAttribute("viewBox", `0 0 ${box.width} ${box.height}`);
  const wires = [];
  const node = (key) => $(`[data-node="${key}"]`, flow);
  const link = (fromKey, toKey, off) => {
    const a = node(fromKey);
    const b = node(toKey);
    if (!a || !b) return;
    const p = anchor(a, "right", box);
    const q = anchor(b, "left", box);
    const dx = Math.max(24, (q.x - p.x) / 2);
    wires.push(`<path data-from="${escapeHtml(fromKey)}" data-to="${escapeHtml(toKey)}" class="${off ? "off" : ""}" d="M${p.x},${p.y} C${p.x + dx},${p.y} ${q.x - dx},${q.y} ${q.x},${q.y}"/>`);
  };
  const channelOn = (id) => state.channels.find((c) => String(c.id) === String(id))?.enabled;
  for (const r of state.rules) {
    link("src", `rule-${r.id}`, !r.enabled);
    if (r.action === "drop") link(`rule-${r.id}`, "sink", !r.enabled);
    else for (const id of r.channel_ids) link(`rule-${r.id}`, `ch-${id}`, !r.enabled || !channelOn(id));
  }
  link("src", "fallback", false);
  for (const c of state.channels) {
    if (c.builtin ? c.enabled : c.enabled && c.is_default) link("fallback", `ch-${c.id}`, false);
  }
  svg.innerHTML = wires.join("");
}
if ("ResizeObserver" in window) new ResizeObserver(debounce(drawWires, 60)).observe($("#flow"));
document.fonts?.ready.then(() => drawWires());

function highlightRoute(result) {
  const flow = $("#flow");
  for (const n of $$(".node.lit", flow)) n.classList.remove("lit");
  const start = result.rule ? `rule-${result.rule.id}` : "fallback";
  const ends = result.rule?.action === "drop" ? ["sink"] : result.channel_ids.map((id) => `ch-${id}`);
  const lit = new Set([`src>${start}`, ...ends.map((e) => `${start}>${e}`)]);
  for (const path of $$("#flowWires path")) {
    const key = `${path.dataset.from}>${path.dataset.to}`;
    path.classList.toggle("lit", lit.has(key));
    path.classList.toggle("dim", !lit.has(key));
  }
  for (const key of ["src", start, ...ends]) $(`[data-node="${key}"]`, flow)?.classList.add("lit");
}

$("#flow").addEventListener("click", async (event) => {
  const target = event.target.closest("button");
  if (!target) return;
  if (target.hasAttribute("data-goto-settings")) { go("settings"); return; }
  try {
    // channels
    if (target.hasAttribute("data-test-builtin")) {
      target.disabled = true;
      const result = await api("/channels/email/test", { method: "POST" }).finally(() => { target.disabled = false; });
      return toast(result.message, { title: "Test email sent" });
    }
    if (target.dataset.test) {
      const channel = state.channels.find((c) => String(c.id) === target.dataset.test);
      target.disabled = true;
      const result = await api("/channels/test", { method: "POST", body: { ...channel, config: stripMask(channel.config), id: channel.id } })
        .finally(() => { target.disabled = false; });
      return toast(result.message, { title: "Test sent" });
    }
    if (target.dataset.edit) return channelModal(state.channels.find((c) => String(c.id) === target.dataset.edit));
    if (target.dataset.delete) {
      const channel = state.channels.find((c) => String(c.id) === target.dataset.delete);
      if (!(await confirmDialog(`Delete ${channel.name}?`, "Rules that send to it will stop sending there."))) return;
      await api(`/channels/${channel.id}`, { method: "DELETE" });
      return loadForwarding();
    }
    // rules
    const row = target.closest(".rule-node");
    if (!row) return;
    const id = Number(row.dataset.id);
    const rule = state.rules.find((r) => r.id === id);
    if (target.dataset.move) {
      const ids = state.rules.map((r) => r.id);
      const from = ids.indexOf(id);
      const to = from + Number(target.dataset.move);
      [ids[from], ids[to]] = [ids[to], ids[from]];
      state.rules = await api("/rules/reorder", { method: "POST", body: { ids } });
      return renderRoutingFlow();
    }
    if (target.hasAttribute("data-edit-rule")) return ruleModal(rule);
    if (target.hasAttribute("data-delete-rule")) {
      if (!(await confirmDialog(`Delete the rule “${rule.name}”?`, "Messages it used to catch will be checked against the rules below it."))) return;
      await api(`/rules/${id}`, { method: "DELETE" });
      loadForwarding();
    }
  } catch (error) { toastError(error); }
});

const stripMask = (config) => Object.fromEntries(Object.entries(config).filter(([k]) => k !== "_set"));

function channelModal(channel = null) {
  const types = state.channelTypes;
  const modal = $("#modal");
  const current = channel || { name: "", type: "telegram", config: {}, enabled: true, is_default: true, alerts: true };
  modal.innerHTML = `
    <form id="channelForm">
      <div class="modal-head"><h2>${channel ? "Edit channel" : "Add a channel"}</h2><button class="icon-btn" value="cancel" formmethod="dialog" formnovalidate aria-label="Close">${icon("x", "i")}</button></div>
      <div class="modal-body">
        <div class="field-row">
          <label class="field"><span>Type</span><select class="select" name="type">${Object.entries(types).map(([key, t]) => `<option value="${key}" ${key === current.type ? "selected" : ""}>${escapeHtml(t.label)}</option>`).join("")}</select></label>
          <label class="field"><span>Name</span><input class="input" name="name" required maxlength="80" value="${escapeHtml(current.name)}" placeholder="My Telegram"></label>
        </div>
        <p class="help" id="typeHelp"></p>
        <div id="typeFields"></div>
        <label class="switch field"><input type="checkbox" name="enabled" ${current.enabled ? "checked" : ""}><span>Turned on</span></label>
        <label class="switch field"><input type="checkbox" name="is_default" ${current.is_default ? "checked" : ""}><span>Default: gets SMS that no rule matches</span></label>
        <label class="switch field"><input type="checkbox" name="alerts" ${current.alerts ? "checked" : ""}><span>Tell me here when the phone goes offline or comes back</span></label>
      </div>
      <div class="modal-foot">
        <span class="inline-status" id="channelStatus" role="status"></span>
        <button class="btn" type="button" id="channelTest">Send test</button>
        <button class="btn primary" type="submit">${channel ? "Save channel" : "Add channel"}</button>
      </div>
    </form>`;
  const form = $("#channelForm");
  const renderFields = () => {
    const type = form.elements.type.value;
    const spec = types[type];
    const saved = channel && channel.type === type ? channel.config._set || [] : [];
    $("#typeHelp").textContent = spec.help;
    $("#typeFields").innerHTML = spec.fields.map((f) => {
      const value = channel && channel.type === type && !f.secret ? channel.config[f.key] || "" : "";
      const placeholder = f.secret && saved.includes(f.key) ? "Saved. Leave blank to keep it" : f.placeholder || "";
      const required = f.required && !(f.secret && saved.includes(f.key));
      return `<label class="field"><span>${escapeHtml(f.label)}</span><input class="input" name="cfg_${f.key}" ${f.secret ? 'type="password" autocomplete="new-password"' : ""} ${required ? "required" : ""} value="${escapeHtml(value)}" placeholder="${escapeHtml(placeholder)}"></label>`;
    }).join("");
  };
  renderFields();
  form.elements.type.addEventListener("change", renderFields);
  const collect = () => {
    const type = form.elements.type.value;
    const config = {};
    for (const f of types[type].fields) config[f.key] = form.elements[`cfg_${f.key}`].value.trim();
    return {
      name: form.elements.name.value.trim() || types[type].label,
      type, config,
      enabled: form.elements.enabled.checked,
      is_default: form.elements.is_default.checked,
      alerts: form.elements.alerts.checked,
    };
  };
  const status = $("#channelStatus");
  $("#channelTest").addEventListener("click", async () => {
    status.className = "inline-status"; status.textContent = "Sending…";
    try {
      const result = await api("/channels/test", { method: "POST", body: { ...collect(), id: channel?.id ?? null } });
      status.className = "inline-status ok"; status.textContent = result.message;
    } catch (error) {
      status.className = "inline-status err"; status.textContent = error.data?.message || error.message;
    }
  });
  form.addEventListener("submit", async (event) => {
    // X and Cancel are formmethod="dialog" submissions: let the dialog close instead of saving.
    if (event.submitter && event.submitter.formMethod === "dialog") return;
    event.preventDefault();
    try {
      await api(channel ? `/channels/${channel.id}` : "/channels", { method: channel ? "PUT" : "POST", body: collect() });
      modal.close();
      loadForwarding();
      toast(channel ? "Channel saved" : "Channel added", { timeout: 2500 });
    } catch (error) {
      status.className = "inline-status err"; status.textContent = error.message;
    }
  });
  modal.showModal();
}
$("#addChannel").addEventListener("click", () => channelModal());

function ruleModal(rule = null) {
  const modal = $("#modal");
  const r = rule || { name: "", enabled: true, match_sender: "", match_body: "", match_device: "", otp_only: false, action: "forward", channel_ids: [] };
  const deviceNames = state.devices.map((d) => d.device_name);
  modal.innerHTML = `
    <form id="ruleForm">
      <div class="modal-head"><h2>${rule ? "Edit rule" : "Add a rule"}</h2><button class="icon-btn" value="cancel" formmethod="dialog" formnovalidate aria-label="Close">${icon("x", "i")}</button></div>
      <div class="modal-body">
        <label class="field"><span>Name</span><input class="input" name="name" required maxlength="80" value="${escapeHtml(r.name)}" placeholder="Bank codes to Telegram"></label>
        <p class="help">Every condition you fill in must match. Separate alternatives with commas, or wrap a pattern in /slashes/ to use a regular expression.</p>
        <label class="field"><span>Sender contains</span><input class="input" name="match_sender" maxlength="500" value="${escapeHtml(r.match_sender)}" placeholder="HDFC, Chase, +1555"></label>
        <label class="field"><span>Text contains</span><input class="input" name="match_body" maxlength="500" value="${escapeHtml(r.match_body)}" placeholder="debited, /order #\\d+/"></label>
        <label class="field"${multiPhone() || r.match_device ? "" : " hidden"}><span>Phone</span><select class="select" name="match_device"><option value="">Any phone</option>${
          [...new Set([...deviceNames, r.match_device].filter(Boolean))].map((n) => `<option value="${escapeHtml(n)}" ${n === r.match_device ? "selected" : ""}>${escapeHtml(n)}</option>`).join("")
        }</select></label>
        <label class="switch field"><input type="checkbox" name="otp_only" ${r.otp_only ? "checked" : ""}><span>Only SMS with a verification code</span></label>
        <div class="field"><span>Then</span>
          <div class="radio-row">
            <label><input type="radio" name="action" value="forward" ${r.action === "forward" ? "checked" : ""}>Send to channels</label>
            <label><input type="radio" name="action" value="drop" ${r.action === "drop" ? "checked" : ""}>Keep in the inbox only</label>
          </div>
        </div>
        <div class="field" id="ruleChannels"><span>Channels</span>
          <div class="check-list">${state.channels.map((c) => `
            <label><input type="checkbox" name="channel" value="${escapeHtml(c.id)}" ${r.channel_ids.includes(String(c.id)) ? "checked" : ""} ${c.builtin && !c.enabled ? "disabled" : ""}>${escapeHtml(c.name)}${c.enabled ? "" : ' <span class="faint">(off)</span>'}</label>`).join("")}
          </div>
        </div>
        <label class="switch field"><input type="checkbox" name="enabled" ${r.enabled ? "checked" : ""}><span>Rule is on</span></label>
      </div>
      <div class="modal-foot"><span class="inline-status" id="ruleStatus" role="status"></span><button class="btn" value="cancel" formmethod="dialog" formnovalidate>Cancel</button><button class="btn primary" type="submit">${rule ? "Save rule" : "Add rule"}</button></div>
    </form>`;
  const form = $("#ruleForm");
  const toggleChannels = () => { $("#ruleChannels").hidden = form.elements.action.value === "drop"; };
  toggleChannels();
  for (const radio of form.elements.action) radio.addEventListener("change", toggleChannels);
  form.addEventListener("submit", async (event) => {
    // X and Cancel are formmethod="dialog" submissions: let the dialog close instead of saving.
    if (event.submitter && event.submitter.formMethod === "dialog") return;
    event.preventDefault();
    const body = {
      name: form.elements.name.value.trim(),
      enabled: form.elements.enabled.checked,
      match_sender: form.elements.match_sender.value,
      match_body: form.elements.match_body.value,
      match_device: form.elements.match_device.value,
      otp_only: form.elements.otp_only.checked,
      action: form.elements.action.value,
      channel_ids: $$('input[name="channel"]:checked', form).map((c) => c.value),
    };
    try {
      await api(rule ? `/rules/${rule.id}` : "/rules", { method: rule ? "PUT" : "POST", body });
      modal.close();
      loadForwarding();
      toast(rule ? "Rule saved" : "Rule added", { timeout: 2500 });
    } catch (error) {
      $("#ruleStatus").className = "inline-status err";
      $("#ruleStatus").textContent = error.message;
    }
  });
  modal.showModal();
}
$("#addRule").addEventListener("click", () => ruleModal());

$("#previewForm").addEventListener("submit", async (event) => {
  event.preventDefault();
  const form = event.currentTarget;
  const out = $("#previewResult");
  try {
    const result = await api("/rules/preview", {
      method: "POST",
      body: { sender: form.elements.sender.value, message: form.elements.message.value, device_name: form.elements.device_name.value || null },
    });
    const code = result.otp ? ` It holds the code <b>${escapeHtml(result.otp)}</b>.` : "";
    const ruleText = result.rule ? `Rule <b>${escapeHtml(result.rule.name)}</b> catches it` : "No rule catches it, so it goes to your defaults";
    let route;
    if (result.rule?.action === "drop") route = `${ruleText} and keeps it in the inbox only.`;
    else if (!result.channels.length) route = `${ruleText}, but no channel that's turned on would get it. It's still saved to your inbox.`;
    else route = `${ruleText}: sent to ${listJoin(result.channels.map((c) => `<b>${escapeHtml(c)}</b>`))}.`;
    const by = result.category_source === "rule" ? "one of your sorting rules"
      : result.category_source === "manual" ? "a category you set by hand"
      : "the relay's own patterns";
    const meta = CATEGORY_META[result.category] || CATEGORY_META.other;
    out.innerHTML = `<span class="try-line">${icon("route")}${route}${code}</span>` +
      `<span class="try-line">${icon(meta.icon)}Sorted as <b>${escapeHtml(result.category_label)}</b>, decided by ${by}.</span>`;
    highlightRoute(result);
  } catch (error) { out.textContent = error.message; }
});

// ------------------------------------------------------------------ alerts: phone watch and message sorting

const CATEGORY_META = {
  important: { label: "Important", icon: "alert", tone: "attention" },
  bank: { label: "Bank", icon: "bank", tone: "attention" },
  spam: { label: "Spam", icon: "ban", tone: "junk" },
  low: { label: "Not important", icon: "sort", tone: "quiet" },
  other: { label: "Unsorted", icon: "sort", tone: "quiet" },
};
const CATEGORY_KEYS = Object.keys(CATEGORY_META);
const categoryLabel = (key) => CATEGORY_META[key]?.label ?? "Unsorted";

async function loadAlerts() {
  try {
    if (!Object.keys(state.channelTypes).length) {
      const [types, channels] = await Promise.all([api("/channel-types"), api("/channels")]);
      state.channelTypes = types;
      state.channels = channels;
    }
    const [metrics, watch, sort] = await Promise.all([
      api("/watch-metrics"), api("/watch-rules"), api("/category-rules"),
    ]);
    state.watchMetrics = metrics;
    state.watchRules = watch;
    state.sortRules = sort;
    renderWatch();
    renderSortRules();
    renderAlertBadge();
  } catch (error) { toastError(error); }
}

async function loadCategories() {
  try {
    state.categories = await api("/categories");
    renderCategoryChips();
    renderSortSummary();
  } catch (error) { toastError(error); }
}

const trippedWatch = () => state.watchRules.filter((rule) => (rule.readings || []).some((r) => r.tripped));

function renderAlertBadge() {
  const count = trippedWatch().length;
  $("#navAlerts").textContent = count || "";
}

function flagWord(metric, value) {
  if (metric === "signal") return String(value || "").toLowerCase() === "connected" ? "Connected" : "No signal";
  if (metric === "charging") return value ? "Charging" : "Not charging";
  return value ? "Forwarding on" : "Paused in the app";
}

function numberText(value) {
  if (value === null || value === undefined) return "no reading yet";
  return Number.isInteger(value) ? String(value) : value.toFixed(1);
}

/* The bar is where the phone is, the tick is where the alert fires. */
function dialSvg(spec, rule, reading) {
  if (!spec.numeric) {
    const fill = reading.tripped ? "" : '<rect class="dial-fill" x="0" y="8" width="200" height="10" rx="5"/>';
    return `<svg class="dial" viewBox="0 0 200 26" preserveAspectRatio="none" aria-hidden="true"><rect class="dial-track" x="0" y="8" width="200" height="10" rx="5"/>${fill}</svg>`;
  }
  const max = spec.max || 100;
  const value = Math.max(0, Math.min(max, Number(reading.value ?? 0)));
  const trigger = Math.max(0, Math.min(max, Number(rule.threshold)));
  return `<svg class="dial" viewBox="0 0 200 26" preserveAspectRatio="none" aria-hidden="true">
    <rect class="dial-track" x="0" y="8" width="200" height="10" rx="5"/>
    <rect class="dial-fill" x="0" y="8" width="${(value / max) * 200}" height="10" rx="5"/>
    <line class="dial-mark" x1="${(trigger / max) * 200}" y1="1" x2="${(trigger / max) * 200}" y2="25"/>
  </svg>`;
}

function renderWatch() {
  const presets = state.watchMetrics?.presets || [];
  $("#watchPresets").innerHTML = presets.map((preset, i) =>
    `<button type="button" data-preset="${i}">${escapeHtml(preset.name)}</button>`).join("");

  const list = $("#watchList");
  if (!state.watchRules.length) {
    list.innerHTML = '<div class="empty"><strong>No watch alerts yet</strong>Pick a quick alert above or add your own. Each one is checked every time a phone checks in.</div>';
    return;
  }
  list.innerHTML = state.watchRules.map((rule) => {
    const spec = state.watchMetrics?.metrics[rule.metric] || { label: rule.metric, unit: "", numeric: false };
    const readings = rule.readings || [];
    const tripped = readings.some((r) => r.tripped);
    const told = rule.channels.length ? listJoin(rule.channels.map(channelName)) : "only the activity log";
    return `
      <li class="watch-card${tripped ? " tripped" : ""}${rule.enabled ? "" : " off"}" data-id="${rule.id}">
        <div class="watch-top">
          <span class="watch-name">${escapeHtml(rule.name)}</span>
          <span class="watch-state ${rule.enabled ? (tripped ? "tripped" : "ok") : ""}">${icon(rule.enabled ? (tripped ? "alert" : "check") : "bell")}${rule.enabled ? (tripped ? "Tripped now" : "OK") : "Off"}</span>
          <div class="rule-tools">
            <button class="btn sm" data-toggle-watch type="button">${rule.enabled ? "Turn off" : "Turn on"}</button>
            <button class="icon-btn" data-edit-watch type="button" aria-label="Edit alert">${icon("edit")}</button>
            <button class="icon-btn danger" data-delete-watch type="button" aria-label="Delete alert">${icon("trash")}</button>
          </div>
        </div>
        <p class="watch-says">${escapeHtml(rule.sentence)}</p>
        ${readings.length ? `<div class="readings">${readings.map((reading) => `
          <div class="reading${reading.tripped ? " tripped" : ""}">
            <span class="reading-name">${escapeHtml(reading.device_name)}</span>
            ${dialSvg(spec, rule, reading)}
            <span class="reading-value">${escapeHtml(spec.numeric ? `${numberText(reading.value)}${spec.unit}` : flagWord(rule.metric, reading.value))}</span>
          </div>`).join("")}</div>` : '<div class="watch-meta">No phone matches this alert yet.</div>'}
        <div class="watch-meta">${rule.repeat_minutes ? `Reminds you every ${rule.repeat_minutes} min while it stays tripped` : "Fires once, then waits for it to clear"} · tells ${escapeHtml(told)}</div>
      </li>`;
  }).join("");
}

function describeSortRule(rule) {
  const conds = [];
  if (rule.match_sender) conds.push(`the sender contains <b>${escapeHtml(rule.match_sender)}</b>`);
  if (rule.match_body) conds.push(`the text contains <b>${escapeHtml(rule.match_body)}</b>`);
  const when = conds.length ? `When ${listJoin(conds)}` : "Every message";
  return `${when}, sort it as <b>${escapeHtml(categoryLabel(rule.category))}</b>.`;
}

function renderSortSummary() {
  $("#sortSummary").innerHTML = (state.categories || []).map((c) =>
    `<span class="sort-tally">${icon(CATEGORY_META[c.key]?.icon || "sort")}<strong>${c.count.toLocaleString()}</strong>${escapeHtml(c.label)}</span>`).join("");
}

function renderSortRules() {
  const list = $("#sortRuleList");
  if (!state.sortRules.length) {
    list.innerHTML = '<li class="empty"><strong>No sorting rules yet</strong>The relay sorts every message with its own patterns. Add a rule when you want it to sort differently.</li>';
    return;
  }
  list.innerHTML = state.sortRules.map((rule) => {
    const meta = CATEGORY_META[rule.category] || CATEGORY_META.other;
    return `
      <li class="sort-rule${rule.enabled ? "" : " off"}" data-id="${rule.id}">
        <span class="cat-stamp ${meta.tone}">${icon(meta.icon)}${escapeHtml(meta.label)}</span>
        <div>
          <div class="rule-name">${escapeHtml(rule.name)}${rule.enabled ? "" : ' <span class="faint">(off)</span>'}</div>
          <div class="rule-desc">${describeSortRule(rule)}</div>
        </div>
        <div class="rule-tools">
          <button class="icon-btn" data-edit-sort type="button" aria-label="Edit sorting rule">${icon("edit")}</button>
          <button class="icon-btn danger" data-delete-sort type="button" aria-label="Delete sorting rule">${icon("trash")}</button>
        </div>
      </li>`;
  }).join("");
}

function renderCategoryChips() {
  const total = (state.categories || []).reduce((sum, c) => sum + c.count, 0);
  const chip = (key, label, count) =>
    `<button type="button" data-category="${escapeHtml(key)}" class="${state.category === key ? "active" : ""}">${escapeHtml(label)}${count ? ` <span class="chip-count">${count}</span>` : ""}</button>`;
  $("#categoryChips").innerHTML = chip("", "All", total) + (state.categories || []).map((c) => chip(c.key, c.label, c.count)).join("");
}
$("#categoryChips").addEventListener("click", (event) => {
  const button = event.target.closest("[data-category]");
  if (!button) return;
  state.category = button.dataset.category || "";
  for (const b of $$("#categoryChips button")) b.classList.toggle("active", b === button);
  loadMessages();
});

function watchBody(form) {
  return {
    name: form.elements.name.value.trim(),
    device: form.elements.device.value || null,
    metric: form.elements.metric.value,
    operator: form.elements.operator.value,
    threshold: Number(form.elements.threshold.value || 0),
    require_not_charging: form.elements.require_not_charging.checked,
    channels: $$('input[name="channel"]:checked', form).map((c) => c.value),
    repeat_minutes: Number(form.elements.repeat_minutes.value || 0),
    notify_recovery: form.elements.notify_recovery.checked,
    enabled: form.elements.enabled.checked,
  };
}

function watchModal(rule = null) {
  const metrics = state.watchMetrics?.metrics || {};
  const r = rule || {
    name: "", device: "", metric: "battery", operator: "below", threshold: 20,
    require_not_charging: true, channels: [], repeat_minutes: 0, notify_recovery: true, enabled: true,
  };
  const modal = $("#modal");
  modal.innerHTML = `
    <form id="watchForm">
      <div class="modal-head"><h2>${rule ? "Edit alert" : "Add an alert"}</h2><button class="icon-btn" value="cancel" formmethod="dialog" formnovalidate aria-label="Close">${icon("x", "i")}</button></div>
      <div class="modal-body">
        <label class="field"><span>Name</span><input class="input" name="name" required maxlength="80" value="${escapeHtml(r.name)}" placeholder="Battery low on the work phone"></label>
        <label class="field"><span>Phone</span><select class="select" name="device"><option value="">Any phone</option>${
          [...new Set([...state.devices.map((d) => d.device_name), r.device].filter(Boolean))].map((n) => `<option value="${escapeHtml(n)}" ${n === r.device ? "selected" : ""}>${escapeHtml(n)}</option>`).join("")
        }</select></label>
        <label class="field"><span>Watch</span><select class="select" name="metric">${Object.entries(metrics).map(([key, spec]) =>
          `<option value="${key}" ${key === r.metric ? "selected" : ""}>${escapeHtml(spec.label)}</option>`).join("")}</select></label>
        <div class="field-row" id="watchCompare">
          <label class="field"><span>Trigger when it</span><select class="select" name="operator">
            <option value="below">falls below</option><option value="above">goes above</option></select></label>
          <label class="field"><span>Threshold</span><input class="input" name="threshold" type="number" min="0" step="1" value="${Number(r.threshold)}"></label>
        </div>
        <label class="switch field" id="watchCharging" hidden><input type="checkbox" name="require_not_charging" ${r.require_not_charging ? "checked" : ""}><span>Only while the phone is not charging</span></label>
        <div class="field"><span>Tell these channels</span>
          <div class="check-list">${state.channels.map((c) => `
            <label><input type="checkbox" name="channel" value="${escapeHtml(c.id)}" ${r.channels.map(String).includes(String(c.id)) ? "checked" : ""} ${c.builtin && !c.enabled ? "disabled" : ""}>${escapeHtml(c.name)}${c.enabled ? "" : ' <span class="faint">(off)</span>'}</label>`).join("")}
          </div>
        </div>
        <label class="field"><span>Repeat while it stays tripped (minutes, 0 = once)</span><input class="input" name="repeat_minutes" type="number" min="0" max="1440" value="${Number(r.repeat_minutes)}"></label>
        <label class="switch field"><input type="checkbox" name="notify_recovery" ${r.notify_recovery ? "checked" : ""}><span>Tell me when it is back to normal</span></label>
        <label class="switch field"><input type="checkbox" name="enabled" ${r.enabled ? "checked" : ""}><span>Alert is on</span></label>
        <p class="try-result" id="watchPreview" aria-live="polite"></p>
      </div>
      <div class="modal-foot">
        <span class="inline-status" id="watchStatus" role="status"></span>
        <button class="btn" type="button" id="watchCheck">Check the phones now</button>
        <button class="btn primary" type="submit">${rule ? "Save alert" : "Add alert"}</button>
      </div>
    </form>`;
  const form = $("#watchForm");
  const syncFields = () => {
    const spec = metrics[form.elements.metric.value] || {};
    $("#watchCompare").hidden = !spec.numeric;
    $("#watchCharging").hidden = !spec.allow_charging_option;
    if (spec.numeric) {
      const threshold = form.elements.threshold;
      threshold.min = spec.min ?? 0;
      threshold.max = spec.max ?? 100;
      if (Number(threshold.value) > (spec.max ?? 100)) threshold.value = spec.max ?? 100;
      if (Number(threshold.value) < (spec.min ?? 0)) threshold.value = spec.min ?? 0;
    }
  };
  syncFields();
  form.elements.metric.addEventListener("change", syncFields);
  form.addEventListener("submit", async (event) => {
    // X and Cancel are formmethod="dialog" submissions: let the dialog close instead of saving.
    if (event.submitter && event.submitter.formMethod === "dialog") return;
    event.preventDefault();
    const body = watchBody(form);
    try {
      await api(rule ? `/watch-rules/${rule.id}` : "/watch-rules", { method: rule ? "PUT" : "POST", body });
      modal.close();
      loadAlerts();
      toast(rule ? "Alert saved" : "Alert added", { timeout: 2500 });
    } catch (error) {
      $("#watchStatus").className = "inline-status err";
      $("#watchStatus").textContent = error.message;
    }
  });
  $("#watchCheck").addEventListener("click", async () => {
    const out = $("#watchPreview");
    try {
      const result = await api("/watch-rules/preview", { method: "POST", body: watchBody(form) });
      const readings = result.readings.map((r) =>
        `${escapeHtml(r.device_name)}: ${escapeHtml(r.value === null ? "no reading yet" : String(r.value))}${r.tripped ? " — would fire" : " — fine"}`);
      out.innerHTML = `${escapeHtml(result.sentence)} ${readings.length ? `<b>${readings.join(" · ")}</b>` : "No phone matches this alert yet."} Nothing was sent.`;
    } catch (error) { out.textContent = error.message; }
  });
  modal.showModal();
}
$("#addWatch").addEventListener("click", () => watchModal());

$("#watchPresets").addEventListener("click", async (event) => {
  const button = event.target.closest("[data-preset]");
  if (!button) return;
  const preset = state.watchMetrics?.presets?.[Number(button.dataset.preset)];
  if (!preset) return;
  const channels = state.channels.filter((c) => c.alerts && c.enabled).map((c) => String(c.id));
  button.disabled = true;
  try {
    await api("/watch-rules", { method: "POST", body: { ...preset, device: null, channels, repeat_minutes: 0, notify_recovery: true, enabled: true } });
    toast(`${preset.name} alert added`, { title: "Watch", timeout: 3000 });
    await loadAlerts();
  } catch (error) { toastError(error); }
  button.disabled = false;
});

$("#watchList").addEventListener("click", async (event) => {
  const card = event.target.closest(".watch-card");
  if (!card) return;
  const rule = state.watchRules.find((r) => String(r.id) === card.dataset.id);
  if (!rule) return;
  try {
    if (event.target.closest("[data-toggle-watch]")) {
      await api(`/watch-rules/${rule.id}`, { method: "PUT", body: watchBodyFromRule(rule, !rule.enabled) });
      return loadAlerts();
    }
    if (event.target.closest("[data-edit-watch]")) return watchModal(rule);
    if (event.target.closest("[data-delete-watch]")) {
      if (!(await confirmDialog(`Delete the alert “${rule.name}”?`, "It stops checking your phones' check-ins."))) return;
      await api(`/watch-rules/${rule.id}`, { method: "DELETE" });
      return loadAlerts();
    }
  } catch (error) { toastError(error); }
});

function watchBodyFromRule(rule, enabled) {
  return {
    name: rule.name, device: rule.device || null, metric: rule.metric, operator: rule.operator,
    threshold: rule.threshold, require_not_charging: rule.require_not_charging,
    channels: rule.channels, repeat_minutes: rule.repeat_minutes,
    notify_recovery: rule.notify_recovery, enabled,
  };
}

function sortRuleModal(rule = null) {
  const modal = $("#modal");
  const r = rule || { name: "", enabled: true, match_sender: "", match_body: "", category: "important" };
  modal.innerHTML = `
    <form id="sortForm">
      <div class="modal-head"><h2>${rule ? "Edit sorting rule" : "Add a sorting rule"}</h2><button class="icon-btn" value="cancel" formmethod="dialog" formnovalidate aria-label="Close">${icon("x", "i")}</button></div>
      <div class="modal-body">
        <label class="field"><span>Name</span><input class="input" name="name" required maxlength="80" value="${escapeHtml(r.name)}" placeholder="Work numbers are important"></label>
        <p class="help">Every condition you fill in must match. Separate alternatives with commas, or wrap a pattern in /slashes/ to use a regular expression.</p>
        <label class="field"><span>Sender contains</span><input class="input" name="match_sender" maxlength="500" value="${escapeHtml(r.match_sender)}" placeholder="HDFC, +1555"></label>
        <label class="field"><span>Text contains</span><input class="input" name="match_body" maxlength="500" value="${escapeHtml(r.match_body)}" placeholder="/order #\\d+/, delivery"></label>
        <label class="field"><span>Sort as</span><select class="select" name="category">${CATEGORY_KEYS.map((key) =>
          `<option value="${key}" ${key === r.category ? "selected" : ""}>${escapeHtml(CATEGORY_META[key].label)}</option>`).join("")}</select></label>
        <label class="switch field"><input type="checkbox" name="enabled" ${r.enabled ? "checked" : ""}><span>Rule is on</span></label>
        <p class="help">Rules are checked from the top and the first one that matches wins. A category you set by hand on a message always beats a rule.</p>
      </div>
      <div class="modal-foot"><span class="inline-status" id="sortStatus" role="status"></span><button class="btn" value="cancel" formmethod="dialog" formnovalidate>Cancel</button><button class="btn primary" type="submit">${rule ? "Save rule" : "Add rule"}</button></div>
    </form>`;
  const form = $("#sortForm");
  form.addEventListener("submit", async (event) => {
    // X and Cancel are formmethod="dialog" submissions: let the dialog close instead of saving.
    if (event.submitter && event.submitter.formMethod === "dialog") return;
    event.preventDefault();
    const body = {
      name: form.elements.name.value.trim(),
      enabled: form.elements.enabled.checked,
      match_sender: form.elements.match_sender.value,
      match_body: form.elements.match_body.value,
      category: form.elements.category.value,
    };
    try {
      await api(rule ? `/category-rules/${rule.id}` : "/category-rules", { method: rule ? "PUT" : "POST", body });
      modal.close();
      loadAlerts();
      loadCategories();
      toast(rule ? "Sorting rule saved" : "Sorting rule added", { timeout: 2500 });
    } catch (error) {
      $("#sortStatus").className = "inline-status err";
      $("#sortStatus").textContent = error.message;
    }
  });
  modal.showModal();
}
$("#addSortRule").addEventListener("click", () => sortRuleModal());

$("#sortRuleList").addEventListener("click", async (event) => {
  const row = event.target.closest(".sort-rule");
  if (!row) return;
  const rule = state.sortRules.find((r) => String(r.id) === row.dataset.id);
  if (!rule) return;
  try {
    if (event.target.closest("[data-edit-sort]")) return sortRuleModal(rule);
    if (event.target.closest("[data-delete-sort]")) {
      if (!(await confirmDialog(`Delete the sorting rule “${rule.name}”?`, "Messages it used to catch fall back to the relay's own sorting."))) return;
      await api(`/category-rules/${rule.id}`, { method: "DELETE" });
      loadAlerts();
      loadCategories();
    }
  } catch (error) { toastError(error); }
});

function categoryModal(message) {
  const modal = $("#modal");
  const current = CATEGORY_KEYS.includes(message.category) ? message.category : "other";
  modal.innerHTML = `
    <form id="categoryForm">
      <div class="modal-head"><h2>Sort this message</h2><button class="icon-btn" value="cancel" formmethod="dialog" formnovalidate aria-label="Close">${icon("x", "i")}</button></div>
      <div class="modal-body">
        <p class="help">What this is, as far as you know it. A category you set here is never changed by a rule.</p>
        <div class="radio-row">${CATEGORY_KEYS.map((key) => `
          <label><input type="radio" name="category" value="${key}" ${key === current ? "checked" : ""}>${escapeHtml(CATEGORY_META[key].label)}</label>`).join("")}
        </div>
      </div>
      <div class="modal-foot"><span class="inline-status" id="categoryStatus" role="status"></span><button class="btn" value="cancel" formmethod="dialog" formnovalidate>Cancel</button><button class="btn primary" type="submit">Save category</button></div>
    </form>`;
  const form = $("#categoryForm");
  form.addEventListener("submit", async (event) => {
    // X and Cancel are formmethod="dialog" submissions: let the dialog close instead of saving.
    if (event.submitter && event.submitter.formMethod === "dialog") return;
    event.preventDefault();
    try {
      const updated = await api(`/messages/${message.id}/category`, { method: "POST", body: { category: form.elements.category.value } });
      message.category = updated.category;
      message.category_source = updated.category_source;
      modal.close();
      renderThread();
      loadCategories();
      toast(`Sorted as ${categoryLabel(updated.category)}`, { timeout: 2500 });
    } catch (error) {
      $("#categoryStatus").className = "inline-status err";
      $("#categoryStatus").textContent = error.message;
    }
  });
  modal.showModal();
}

// ------------------------------------------------------------------ activity

async function loadLogs() {
  try {
    const params = new URLSearchParams({ limit: "200" });
    if (state.logLevel) params.set("level", state.logLevel);
    if (state.logQ) params.set("q", state.logQ);
    state.logs = await api(`/logs?${params}`);
    renderLogs();
  } catch (error) { toastError(error); }
}

function dayLabel(seconds) {
  const date = new Date(seconds * 1000);
  const today = new Date(); today.setHours(0, 0, 0, 0);
  if (date >= today) return "Today";
  if (date >= new Date(today.getTime() - 86400000)) return "Yesterday";
  return longDayFmt.format(date);
}

const LEVEL_WORD = { WARNING: "Warning", ERROR: "Error", CRITICAL: "Critical", DEBUG: "Debug" };

function renderLogs() {
  if (!state.logs.length) {
    $("#logList").innerHTML = '<div class="empty"><strong>Nothing logged</strong>Nothing matches this filter.</div>';
    return;
  }
  const groups = [];
  for (const log of state.logs) {
    const label = dayLabel(log.created_ts);
    if (!groups.length || groups[groups.length - 1].label !== label) groups.push({ label, logs: [] });
    groups[groups.length - 1].logs.push(log);
  }
  $("#logList").innerHTML = groups.map((g) => `
    <section class="day">
      <h2>${escapeHtml(g.label)}</h2>
      ${g.logs.map((log) => `
        <div class="log ${escapeHtml(log.level.toLowerCase())}">
          <time class="log-time" title="${escapeHtml(fullTime(log.created_ts))}">${escapeHtml(clockFmt.format(new Date(log.created_ts * 1000)))}</time>
          <span class="log-dot" aria-hidden="true"></span>
          <div>
            <div class="log-event">${escapeHtml(log.event)}${LEVEL_WORD[log.level] ? `<small>${LEVEL_WORD[log.level]}</small>` : ""}</div>
            <div class="log-details">${escapeHtml(log.details)}</div>
          </div>
        </div>`).join("")}
    </section>`).join("");
}

$("#levelChips").addEventListener("click", (event) => {
  const button = event.target.closest("[data-level]");
  if (!button) return;
  state.logLevel = button.dataset.level;
  for (const b of $$("#levelChips button")) b.classList.toggle("active", b === button);
  loadLogs();
});
$("#logSearch").addEventListener("input", debounce((e) => { state.logQ = e.target.value.trim(); loadLogs(); }, 250));

// ------------------------------------------------------------------ settings

$("#webhookUrl").value = webhookUrl();
$("#copyWebhook").addEventListener("click", () => copyText(webhookUrl(), "Webhook URL copied"));
for (const button of $$(".settings-index [data-section]")) {
  button.addEventListener("click", () => document.getElementById(button.dataset.section).scrollIntoView({ behavior: "smooth", block: "start" }));
}

async function loadSettings() {
  try {
    state.settings = await api("/settings");
    const form = $("#settingsForm");
    for (const [name, value] of Object.entries(state.settings)) {
      const field = form.elements[name];
      if (!field || field.dataset?.secret) continue;
      if (field.type === "checkbox") field.checked = Boolean(value);
      else field.value = value ?? "";
    }
    for (const field of $$("[data-secret]", form)) {
      field.value = "";
      field.placeholder = state.settings[field.dataset.secret] ? "Saved. Leave blank to keep it" : "Not set";
    }
    const sso = state.settings.cf_access_sso_enabled;
    $("#ssoNote").className = `note${sso ? " ok" : ""}`;
    $("#ssoNote").textContent = sso
      ? "Cloudflare Access sign-in is on. Signing in at Cloudflare is all you need."
      : "Set both to sign in once at Cloudflare, with no second password here.";
  } catch (error) { toastError(error); }
}

$("#settingsForm").addEventListener("submit", async (event) => {
  event.preventDefault();
  const form = event.currentTarget;
  const status = $("#saveStatus");
  const data = Object.fromEntries(new FormData(form));
  for (const name of ["port", "smtp_port", "rate_limit_per_minute", "retention_days", "log_retention_days", "offline_after_minutes"]) data[name] = Number(data[name]);
  for (const name of ["smtp_use_tls", "allow_tunnel_dashboard", "notify_device_offline", "allow_lan_outbound"]) data[name] = form.elements[name].checked;
  status.className = "inline-status"; status.textContent = "Saving…";
  try {
    await api("/settings", { method: "PUT", body: data });
    status.className = "inline-status ok"; status.textContent = "Settings saved";
    loadSettings();
    if (state.channels.length) loadForwarding();
  } catch (error) {
    status.className = "inline-status err"; status.textContent = error.message;
  }
  setTimeout(() => { status.textContent = ""; }, 4000);
});

$("#testEmailBtn").addEventListener("click", async () => {
  const form = $("#settingsForm");
  const button = $("#testEmailBtn");
  const status = $("#testEmailStatus");
  button.disabled = true;
  status.className = "inline-status"; status.textContent = "Sending…";
  try {
    const result = await api("/email/test", {
      method: "POST",
      body: {
        forwarding_email: form.elements.forwarding_email.value.trim(),
        smtp_host: form.elements.smtp_host.value.trim(),
        smtp_port: Number(form.elements.smtp_port.value) || undefined,
        smtp_username: form.elements.smtp_username.value.trim(),
        smtp_password: form.elements.smtp_password.value,
        smtp_from: form.elements.smtp_from.value.trim(),
        smtp_use_tls: form.elements.smtp_use_tls.checked,
      },
    });
    status.className = "inline-status ok"; status.textContent = result.message;
  } catch (error) {
    status.className = "inline-status err"; status.textContent = error.data?.message || error.message;
  } finally { button.disabled = false; }
});

function renderNotifyState() {
  const supported = "Notification" in window;
  const enabled = storage("smsRelayNotify") === "1" && supported && Notification.permission === "granted";
  $("#notifyBtn").querySelector("span").textContent = enabled ? "Turn off" : "Turn on";
  $("#notifyStatus").textContent = !supported ? "This browser doesn't support notifications."
    : Notification.permission === "denied" ? "Notifications are blocked in this browser's site settings."
      : enabled ? "On. You'll get a notification when this tab is in the background." : "";
}
$("#notifyBtn").addEventListener("click", async () => {
  if (!("Notification" in window)) return;
  if (storage("smsRelayNotify") === "1") storage("smsRelayNotify", null);
  else if ((await Notification.requestPermission()) === "granted") storage("smsRelayNotify", "1");
  renderNotifyState();
});

function desktopNotify(m) {
  if (!document.hidden || storage("smsRelayNotify") !== "1" || !("Notification" in window) || Notification.permission !== "granted") return;
  try {
    const n = new Notification(m.otp_code ? `Code ${m.otp_code} from ${m.sender}` : `SMS from ${m.sender}`, { body: m.message.slice(0, 180), tag: `sms-${m.id}`, icon: "/static/icons/icon-192.png" });
    n.onclick = () => { window.focus(); n.close(); };
  } catch { /* some platforms only allow notifications from a service worker */ }
}

// ------------------------------------------------------------------ live updates (SSE)

let source = null;
let pollTimer = null;

function messageMatchesView(m) {
  if (state.selectedSender && m.sender !== state.selectedSender) return false;
  if (state.device && m.device_name !== state.device) return false;
  if (state.q) {
    const q = state.q.toLowerCase();
    if (![m.sender, m.message, m.device_name || ""].some((v) => v.toLowerCase().includes(q))) return false;
  }
  return true;
}

function connectEvents() {
  if (source) source.close();
  source = new EventSource(`${API}/events`, { withCredentials: true });
  source.addEventListener("hello", () => {
    setLive(true, "Live");
    clearInterval(pollTimer);
    pollTimer = null;
  });
  source.addEventListener("message", (event) => {
    const m = JSON.parse(event.data);
    if (messageMatchesView(m) && !state.messages.some((x) => x.id === m.id)) {
      state.messages.unshift(m);
      renderThread();
      scheduleMarkRead();
    }
    refreshCounts();
    if (m.otp_code) {
      state.latestCode = m;
      renderCodeHero({ arrived: true });
    }
    // The hero already announces codes on the inbox; toast everything else (and codes elsewhere)
    if (!m.otp_code || state.view !== "inbox") {
      toast(m.otp_code ? `Code ${m.otp_code}` : m.message.slice(0, 120), {
        title: `New SMS from ${m.sender}`,
        action: m.otp_code ? { label: "Copy code", run: () => copyText(m.otp_code, "Code copied") } : undefined,
        timeout: m.otp_code ? 15000 : 6000,
      });
    }
    desktopNotify(m);
  });
  source.addEventListener("delivery", (event) => {
    const d = JSON.parse(event.data);
    const m = state.messages.find((x) => x.id === d.message_id);
    if (m) {
      m.deliveries = [...(m.deliveries || []), { channel: d.channel, status: d.status, error: d.error, created_at: "" }];
      renderThread();
    }
    if (d.status === "failed") { loadStats(); toast(d.error || "Delivery failed", { title: `Couldn't reach ${d.channel}`, tone: "error" }); }
  });
  source.addEventListener("device", (event) => {
    const d = JSON.parse(event.data);
    const index = state.devices.findIndex((x) => x.device_name === d.device_name);
    if (index >= 0) state.devices[index] = d; else { state.devices.unshift(d); renderDeviceOptions(); }
    renderPhoneStrip();
    if (state.view === "phone") renderPhone();
    loadStatsSoon();
    if (currentDevice()?.device_name === d.device_name) { loadStripHistorySoon(); loadHistorySoon(); }
  });
  source.addEventListener("device_removed", (event) => {
    const { device_name: name } = JSON.parse(event.data);
    state.devices = state.devices.filter((d) => d.device_name !== name);
    renderDeviceOptions();
    renderPhoneStrip();
    if (state.view === "phone") renderPhone();
  });
  source.addEventListener("messages_changed", () => { refreshCounts(); });
  source.addEventListener("watch_alert", (event) => {
    const watch = JSON.parse(event.data);
    toast(watch.detail, { title: `Watch: ${watch.rule}`, timeout: 9000 });
    loadAlertsSoon();
  });
  source.addEventListener("watch_cleared", (event) => {
    const watch = JSON.parse(event.data);
    toast(`${watch.rule} is back to normal on ${watch.device_name}`, { timeout: 6000 });
    loadAlertsSoon();
  });
  source.addEventListener("category_changed", (event) => {
    const { message_id, category } = JSON.parse(event.data);
    const m = state.messages.find((x) => x.id === message_id);
    if (m) { m.category = category; renderThread(); }
    loadCategoriesSoon();
  });
  source.addEventListener("log", (event) => {
    const log = JSON.parse(event.data);
    const q = state.logQ.toLowerCase();
    if ((state.logLevel && log.level !== state.logLevel) || (q && !`${log.event} ${log.details}`.toLowerCase().includes(q))) return;
    state.logs.unshift(log);
    state.logs = state.logs.slice(0, 300);
    if (state.view === "activity") renderLogs();
  });
  source.onerror = async () => {
    setLive(false, "Reconnecting");
    // EventSource retries on its own; meanwhile poll so the page never goes stale
    if (!pollTimer) pollTimer = setInterval(() => { refreshCounts(); loadDevices(); }, 15000);
    // A 401 behind Cloudflare Access shows up here as an error; surface the sign-in screen
    try { await api("/me"); } catch { /* api() shows the sign-in screen on 401 */ }
  };
}
const loadStatsSoon = debounce(loadStats, 500);
const loadAlertsSoon = debounce(loadAlerts, 800);
const loadCategoriesSoon = debounce(loadCategories, 800);

// ------------------------------------------------------------------ boot

async function boot() {
  try {
    state.me = await api("/me");
  } catch (error) {
    if (!(error instanceof AuthRequired)) {
      setLive(false, "Offline");
      toast(error.message, { title: "Can't reach the relay", tone: "error", timeout: 10000 });
    }
    return;
  }
  renderIdentity();
  await Promise.all([loadStats(), loadConversations(), loadMessages(), loadDevices(), loadLatestCode(), loadCategories(), loadAlerts()]);
  setView(resolveView(location.hash) || "inbox");
  loadStripHistory();
  connectEvents();
}

state.selectedDevice = storage("smsRelayPhone"); // remembered per browser; falls back to the latest phone
applyTheme(document.documentElement.dataset.theme || "");
renderNotifyState();
setInterval(() => { refreshRelativeTimes(); tickCodeHero(); }, 15000);
boot();

if ("serviceWorker" in navigator) {
  navigator.serviceWorker.register("/dashboard/sw.js", { scope: "/dashboard/" }).catch(() => {});
}
