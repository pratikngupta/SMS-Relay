import { barChart, lineChart } from "./charts.js?v=5";

const API = "/dashboard/api";
const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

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
  messages: [],
  hasMore: false,
  devices: [],
  selectedDevice: null,
  historyHours: 72,
  channels: [],
  channelTypes: {},
  rules: [],
  logs: [],
  logLevel: "",
  logQ: "",
  live: false,
};
const PAGE_SIZE = 50;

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
const fullFmt = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });

function relTime(seconds) {
  if (!seconds) return "";
  const date = new Date(seconds * 1000);
  const diff = (Date.now() - date.getTime()) / 1000;
  if (diff < 45) return "just now";
  if (diff < 3600) return `${Math.round(diff / 60)}m ago`;
  if (diff < 6 * 3600) return `${Math.floor(diff / 3600)}h ${Math.round((diff % 3600) / 60)}m ago`;
  const today = new Date(); today.setHours(0, 0, 0, 0);
  if (date >= today) return timeFmt.format(date);
  if (date >= new Date(today.getTime() - 86400000)) return `Yesterday ${timeFmt.format(date)}`;
  return dayFmt.format(date);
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
  if (hours == null) return "–";
  if (hours < 48) return `${Math.round(hours)} h`;
  return `${Math.round(hours / 24)} days`;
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
  } catch {
    toast("Clipboard unavailable in this browser context", { tone: "error" });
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
    else { $("#loginError").textContent = "Invalid admin token"; $("#login").hidden = false; }
  }
});

function renderIdentity() {
  const me = state.me;
  if (!me) return;
  const labels = {
    "local": "Trusted local network",
    "cloudflare-access": "Cloudflare Access",
    "admin-token": "Admin token",
    "admin-session": "Admin session",
  };
  $("#identity").innerHTML = `${icon(me.method === "local" ? "shield" : "user", "i")}<div><strong>${escapeHtml(me.method === "local" ? "Local access" : me.user)}</strong><span>${escapeHtml(labels[me.method] || me.method)}</span></div>`;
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
function applyTheme(theme) {
  if (theme) document.documentElement.dataset.theme = theme; else delete document.documentElement.dataset.theme;
  storage("smsRelayTheme", theme || null);
  const name = theme === "light" ? "Light" : theme === "dark" ? "Dark" : "System";
  const iconName = theme === "light" ? "sun" : theme === "dark" ? "moon" : "auto";
  $("#themeToggle").innerHTML = `${icon(iconName)}<span>${name}</span>`;
  $("#themeToggleMobile").innerHTML = icon(iconName, "i");
  $("#themeSelect").value = theme || "";
  // Charts read CSS tokens at paint time; redraw so they pick up the new theme
  if (state.stats) renderStats();
}
const cycleTheme = () => applyTheme(THEMES[(THEMES.indexOf(document.documentElement.dataset.theme || "") + 1) % THEMES.length]);
$("#themeToggle").addEventListener("click", cycleTheme);
$("#themeToggleMobile").addEventListener("click", cycleTheme);
$("#themeSelect").addEventListener("change", (e) => applyTheme(e.target.value));

// ------------------------------------------------------------------ navigation

function setView(view) {
  state.view = view;
  for (const item of $$(".nav-item")) item.classList.toggle("active", item.dataset.view === view);
  for (const section of $$(".view")) section.classList.toggle("active", section.id === `view-${view}`);
  if (view === "phones") renderDevices();
  if (view === "forwarding") loadForwarding();
  if (view === "activity") loadLogs();
  if (view === "settings") loadSettings();
  if (view === "inbox") renderStats();
  window.scrollTo({ top: 0 });
  if (location.hash !== `#${view}`) history.pushState(null, "", `#${view}`);
}
for (const item of $$(".nav-item")) item.addEventListener("click", () => setView(item.dataset.view));
const VIEWS = ["inbox", "phones", "forwarding", "activity", "settings"];
window.addEventListener("hashchange", () => {
  const view = location.hash.slice(1);
  if (VIEWS.includes(view) && view !== state.view) setView(view);
});

function setLive(on, text) {
  state.live = on;
  for (const node of [$("#liveStatus"), $("#liveStatusMobile")]) {
    node.classList.toggle("on", on);
    node.querySelector("span").textContent = text;
  }
}

// ------------------------------------------------------------------ overview stats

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
  $("#statToday").textContent = s.today;
  $("#statUnread").textContent = s.unread;
  $("#statTotal").textContent = `of ${s.total.toLocaleString()} total`;
  const d = s.devices;
  $("#statPhones").textContent = d.total ? `${d.healthy + d.degraded}/${d.total}` : "0";
  $("#statPhonesSub").textContent = !d.total ? "no phones yet" : d.offline ? `${d.offline} offline` : d.degraded ? `${d.degraded} need attention` : "all healthy";
  $("#statFailed").textContent = s.failed_deliveries_today;
  $("#navUnread").textContent = s.unread ? (s.unread > 99 ? "99+" : s.unread) : "";
  $("#navOffline").textContent = d.offline || "";
  if (state.view === "inbox") {
    const days = s.per_day.map((p) => {
      const date = new Date(`${p.day}T12:00:00`);
      return { label: dayFmt.format(date), short: dayFmt.format(date), value: p.count };
    });
    barChart($("#perDayChart"), days, { height: 92, escape: escapeHtml });
  }
}

// ------------------------------------------------------------------ inbox

function messageQuery(extra = {}) {
  const params = new URLSearchParams();
  if (state.q) params.set("q", state.q);
  if (state.device) params.set("device", state.device);
  if (state.selectedSender) params.set("sender", state.selectedSender);
  if (state.unreadOnly) params.set("unread", "true");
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
    <button class="conv ${state.selectedSender === null ? "active" : ""}" data-sender="">
      <span class="avatar all">${icon("inbox", "i")}</span>
      <span class="conv-main"><span class="conv-name">All messages</span><span class="conv-snippet">${totalCount} message${totalCount === 1 ? "" : "s"}${state.device ? ` on ${escapeHtml(state.device)}` : ""}</span></span>
      <span class="conv-side"><span class="badge">${totalUnread || ""}</span></span>
    </button>`;
  const items = convs.map((c) => {
    const initial = (c.sender.replace(/[^\p{L}\p{N}]/gu, "")[0] || "#").toUpperCase();
    const snippet = c.last_otp ? `Code ${c.last_otp}` : c.last_message;
    return `
      <button class="conv ${c.unread ? "unread" : ""} ${state.selectedSender === c.sender ? "active" : ""}" data-sender="${escapeHtml(c.sender)}">
        <span class="avatar">${escapeHtml(initial)}</span>
        <span class="conv-main"><span class="conv-name">${escapeHtml(c.sender)}</span><span class="conv-snippet">${escapeHtml(snippet)}</span></span>
        <span class="conv-side"><span class="conv-time">${timeTag(c.last_received_ts)}</span><span class="badge">${c.unread || ""}</span></span>
      </button>`;
  }).join("");
  const empty = !convs.length
    ? `<div class="empty">${icon("inbox", "i")}<strong>${state.q || state.device || state.unreadOnly ? "No matches" : "No messages yet"}</strong>${state.q || state.device || state.unreadOnly ? "Try a different filter." : "SMS forwarded by your phones will appear here."}</div>`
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

function deliveryTags(deliveries) {
  // Show the latest attempt per channel
  const latest = new Map();
  for (const d of deliveries || []) latest.set(d.channel, d);
  return [...latest.values()].map((d) => d.status === "sent"
    ? `<span class="tag sent" title="Delivered ${escapeHtml(d.created_at)}">${icon("check")}${escapeHtml(d.channel)}</span>`
    : `<span class="tag failed" title="${escapeHtml(d.error || "Failed")}">${icon("x")}${escapeHtml(d.channel)}</span>`).join("");
}

function messageHtml(m) {
  const showSender = state.selectedSender === null;
  return `
    <article class="msg" data-id="${m.id}">
      <div class="msg-top">
        ${m.is_read ? "" : '<span class="unread-dot" title="Unread"></span>'}
        ${showSender ? `<button class="msg-sender" data-open-sender="${escapeHtml(m.sender)}" type="button">${escapeHtml(m.sender)}</button>` : ""}
        <span class="msg-time">${timeTag(m.received_ts)}</span>
      </div>
      ${m.otp_code ? `<button class="otp" type="button" data-copy="${escapeHtml(m.otp_code)}" title="Copy code"><span class="code">${escapeHtml(m.otp_code)}</span><span class="hint">${icon("copy")}Copy</span></button>` : ""}
      <div class="msg-body">${escapeHtml(m.message)}</div>
      <div class="msg-meta">
        ${m.device_name ? `<span class="tag">${icon("phone")}${escapeHtml(m.device_name)}</span>` : ""}
        ${deliveryTags(m.deliveries)}
        ${m.client_ip ? `<span class="faint mono" title="Received from IP">${escapeHtml(m.client_ip)}</span>` : ""}
      </div>
      <div class="msg-actions">
        <button class="icon-btn" data-action="${m.is_read ? "unread" : "read"}" type="button" title="Mark as ${m.is_read ? "unread" : "read"}" aria-label="Mark as ${m.is_read ? "unread" : "read"}">${icon(m.is_read ? "mail" : "envelope-open", "i")}</button>
        <button class="icon-btn" data-action="resend" type="button" title="Forward again" aria-label="Forward again">${icon("resend", "i")}</button>
        <button class="icon-btn" data-action="copy" type="button" title="Copy message" aria-label="Copy message">${icon("copy", "i")}</button>
        <button class="icon-btn danger" data-action="delete" type="button" title="Delete" aria-label="Delete message">${icon("trash", "i")}</button>
      </div>
    </article>`;
}

function renderThread() {
  const conv = state.conversations.find((c) => c.sender === state.selectedSender);
  $("#threadTitle").textContent = state.selectedSender ?? "All messages";
  const filters = [state.device && `on ${state.device}`, state.q && `matching “${state.q}”`, state.unreadOnly && "unread only"].filter(Boolean).join(" · ");
  $("#threadSub").textContent = conv
    ? `${conv.count} message${conv.count === 1 ? "" : "s"}${conv.last_device ? ` · last via ${conv.last_device}` : ""}${filters ? ` · ${filters}` : ""}`
    : filters;
  $("#deleteConversation").hidden = state.selectedSender === null;
  $("#exportCsv").href = `${API}/messages/export.csv?${messageQuery()}`;

  const thread = $("#thread");
  if (!state.messages.length) {
    thread.innerHTML = `<div class="empty">${icon("inbox", "i")}<strong>Nothing here</strong>${state.unreadOnly ? "No unread messages." : "No messages match these filters."}</div>`;
    return;
  }
  thread.innerHTML = state.messages.map(messageHtml).join("") +
    (state.hasMore ? '<div class="load-more"><button class="btn" id="loadMore" type="button">Load older messages</button></div>' : "");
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
  const button = event.target.closest("[data-action]");
  if (!button) return;
  const id = Number(button.closest(".msg").dataset.id);
  const message = state.messages.find((m) => m.id === id);
  const action = button.dataset.action;
  try {
    if (action === "copy") return copyText(message.message, "Message copied");
    if (action === "resend") {
      await api(`/messages/${id}/resend`, { method: "POST" });
      return toast("Forwarding again to its destinations", { timeout: 3000 });
    }
    if (action === "delete" && !(await confirmDialog("Delete message?", "This permanently removes the message from the archive."))) return;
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

const refreshCounts = debounce(() => { loadConversations(); loadStats(); }, 300);

$("#markAllRead").addEventListener("click", async () => {
  try {
    const body = state.selectedSender ? { action: "read", sender: state.selectedSender } : { action: "read", all: true };
    const result = await api("/messages/bulk", { method: "POST", body });
    for (const m of state.messages) m.is_read = true;
    renderThread();
    refreshCounts();
    toast(`Marked ${result.updated} message${result.updated === 1 ? "" : "s"} as read`, { timeout: 2500 });
  } catch (error) { toastError(error); }
});

$("#deleteConversation").addEventListener("click", async () => {
  const sender = state.selectedSender;
  if (!sender || !(await confirmDialog(`Delete conversation with ${sender}?`, "Every message from this sender will be permanently removed."))) return;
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

function renderDeviceOptions() {
  const names = state.devices.map((d) => d.device_name);
  for (const select of [$("#deviceFilter"), $("#previewDevice")]) {
    const current = select.value;
    const first = select.options[0].outerHTML;
    select.innerHTML = first + names.map((n) => `<option value="${escapeHtml(n)}">${escapeHtml(n)}</option>`).join("");
    select.value = names.includes(current) ? current : "";
  }
}

// ------------------------------------------------------------------ phones

async function loadDevices() {
  try {
    state.devices = await api("/devices");
    renderDeviceOptions();
    renderDevices();
  } catch (error) { toastError(error); }
}

const STATUS_LABEL = { healthy: "Healthy", degraded: "Needs attention", offline: "Offline" };
const statusPill = (status) => `<span class="status ${status}"><span class="dot"></span>${STATUS_LABEL[status] || status}</span>`;

function batteryBar(level) {
  const width = Math.max(0, Math.min(100, level));
  return `<svg class="battery-bar" viewBox="0 0 100 8" preserveAspectRatio="none" aria-hidden="true"><rect class="track" width="100" height="8" rx="4"/><rect class="fill ${level <= 15 ? "low" : ""}" width="${width}" height="8" rx="4"/></svg>`;
}

function deviceCard(d) {
  const charging = d.is_charging ? `Charging · ${escapeHtml(d.charge_type)}` : "On battery";
  const fact = (label, value) => `<div class="fact"><span>${label}</span><strong title="${escapeHtml(value)}">${escapeHtml(value)}</strong></div>`;
  return `
    <button class="card device ${state.selectedDevice === d.device_name ? "selected" : ""}" data-device="${escapeHtml(d.device_name)}" type="button">
      <div class="device-head">
        <div><div class="device-name">${escapeHtml(d.device_name)}</div><div class="device-os">${escapeHtml(d.android_version)}</div></div>
        ${statusPill(d.status)}
      </div>
      <div class="battery">
        <div class="battery-value">${d.battery_level}%</div>
        <div class="battery-meta">${d.is_charging ? icon("bolt") : ""} ${charging} · ${d.battery_temp_c}°C${batteryBar(d.battery_level)}</div>
      </div>
      <div class="facts">
        ${fact("Last heartbeat", relTime(d.last_seen))}
        ${fact("Forwarding", d.service_enabled ? "Active" : "Paused")}
        ${fact("Network", d.signal_status === "Connected" ? d.network_connection_mode : `${d.network_connection_mode} · ${d.signal_status}`)}
        ${fact("Forwarded", `${d.total_forwarded} of ${d.total_received}`)}
        ${fact("Failed sends", String(d.total_failed))}
        ${fact("Latency", `${d.latency_ms} ms`)}
        ${fact("Uptime", duration(d.uptime_hours))}
        ${fact("Free storage", `${d.free_storage_gb} GB`)}
        ${fact("IP address", d.client_ip || "–")}
      </div>
    </button>`;
}

function renderDevices() {
  const grid = $("#deviceGrid");
  const offline = state.devices.filter((d) => d.status === "offline").length;
  $("#phonesSub").textContent = state.devices.length
    ? `${state.devices.length} phone${state.devices.length === 1 ? "" : "s"}${offline ? ` · ${offline} offline` : ""}. Click a phone for battery and latency history.`
    : "Live health of every phone running the companion app.";
  if (!state.devices.length) {
    grid.innerHTML = `<div class="card empty">${icon("phone", "i")}<strong>No phones yet</strong>Phones appear after their first heartbeat. In the companion app, tap <b>Test Heartbeat</b>.</div>`;
    $("#deviceDetail").hidden = true;
    return;
  }
  grid.innerHTML = state.devices.map(deviceCard).join("");
  if (state.selectedDevice && !state.devices.some((d) => d.device_name === state.selectedDevice)) state.selectedDevice = null;
  $("#deviceDetail").hidden = !state.selectedDevice;
}

$("#deviceGrid").addEventListener("click", (event) => {
  const card = event.target.closest("[data-device]");
  if (!card) return;
  state.selectedDevice = state.selectedDevice === card.dataset.device ? null : card.dataset.device;
  renderDevices();
  if (state.selectedDevice) {
    loadHistory();
    $("#deviceDetail").scrollIntoView({ behavior: "smooth", block: "nearest" });
  }
});

$("#rangeChips").addEventListener("click", (event) => {
  const chip = event.target.closest("[data-hours]");
  if (!chip) return;
  state.historyHours = Number(chip.dataset.hours);
  for (const c of $$("#rangeChips .chip")) c.classList.toggle("active", c === chip);
  loadHistory();
});

async function loadHistory() {
  const name = state.selectedDevice;
  if (!name) return;
  $("#detailTitle").textContent = `${name} · history`;
  try {
    const rows = await api(`/device-history?device=${encodeURIComponent(name)}&hours=${state.historyHours}`);
    const short = state.historyHours <= 24;
    const timeFormat = (t, full) => (full ? fullFmt.format(new Date(t)) : short ? timeFmt.format(new Date(t)) : dayFmt.format(new Date(t)));
    lineChart($("#batteryChart"), rows.map((r) => ({ t: r.ts * 1000, v: r.battery_level })), { yMax: 100, unit: "%", timeFormat, escape: escapeHtml });
    lineChart($("#latencyChart"), rows.map((r) => ({ t: r.ts * 1000, v: r.latency_ms })), { unit: " ms", timeFormat, escape: escapeHtml });
  } catch (error) { toastError(error); }
}

$("#removeDevice").addEventListener("click", async () => {
  const name = state.selectedDevice;
  if (!name || !(await confirmDialog(`Remove ${name}?`, "Its status and heartbeat history are deleted. Messages are kept. It reappears on its next heartbeat."))) return;
  try {
    await api(`/devices?device=${encodeURIComponent(name)}`, { method: "DELETE" });
    state.selectedDevice = null;
    loadDevices();
    loadStats();
  } catch (error) { toastError(error); }
});

// ------------------------------------------------------------------ forwarding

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
    renderChannels();
    renderRules();
  } catch (error) { toastError(error); }
}

const channelName = (id) => state.channels.find((c) => String(c.id) === String(id))?.name ?? `#${id}`;

function renderChannels() {
  $("#channelGrid").innerHTML = state.channels.map((c) => {
    const type = state.channelTypes[c.type]?.label || c.type;
    const badges = [
      c.builtin ? (c.enabled ? '<span class="tag">Default</span>' : '<span class="tag">Not configured</span>') : "",
      !c.builtin && c.is_default ? '<span class="tag">Default</span>' : "",
      !c.builtin && c.alerts ? `<span class="tag">${icon("bell")}Alerts</span>` : "",
      c.builtin && c.alerts && c.enabled ? `<span class="tag">${icon("bell")}Alerts</span>` : "",
      !c.builtin && !c.enabled ? '<span class="tag">Disabled</span>' : "",
    ].join("");
    const subtitle = c.builtin ? (c.config.to || "Set recipients in Settings") : type;
    const actions = c.builtin
      ? `<button class="btn sm" data-test-builtin type="button" ${c.enabled ? "" : "disabled"}>Send test</button><button class="btn sm" data-goto-settings type="button">Configure in Settings</button>`
      : `<button class="btn sm" data-test="${c.id}" type="button">Send test</button><button class="btn sm" data-edit="${c.id}" type="button">${icon("edit")}Edit</button><button class="icon-btn danger" data-delete="${c.id}" type="button" aria-label="Delete channel">${icon("trash", "i")}</button>`;
    return `
      <div class="card channel ${c.enabled ? "" : "disabled"}">
        <div class="channel-head">
          <span class="channel-icon">${escapeHtml(CHANNEL_GLYPH[c.type] || "?")}</span>
          <div class="channel-title"><strong>${escapeHtml(c.name)}</strong><span>${escapeHtml(subtitle)}</span></div>
        </div>
        <div class="msg-meta">${badges}</div>
        <div class="channel-actions">${actions}</div>
      </div>`;
  }).join("");
}

$("#channelGrid").addEventListener("click", async (event) => {
  const target = event.target.closest("button");
  if (!target) return;
  if (target.hasAttribute("data-goto-settings")) return setView("settings");
  try {
    if (target.hasAttribute("data-test-builtin")) {
      target.disabled = true;
      const result = await api("/channels/email/test", { method: "POST" }).finally(() => { target.disabled = false; });
      return toast(result.message, { title: "Email sent" });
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
      if (!(await confirmDialog(`Delete ${channel.name}?`, "It will also be removed from any rules that use it."))) return;
      await api(`/channels/${channel.id}`, { method: "DELETE" });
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
      <div class="modal-head"><h2>${channel ? "Edit channel" : "Add channel"}</h2><button class="icon-btn" value="cancel" formmethod="dialog" formnovalidate aria-label="Close">${icon("x", "i")}</button></div>
      <div class="modal-body">
        <div class="field-row">
          <label class="field"><span>Type</span><select class="select" name="type">${Object.entries(types).map(([key, t]) => `<option value="${key}" ${key === current.type ? "selected" : ""}>${escapeHtml(t.label)}</option>`).join("")}</select></label>
          <label class="field"><span>Name</span><input class="input" name="name" required maxlength="80" value="${escapeHtml(current.name)}" placeholder="e.g. My Telegram"></label>
        </div>
        <p class="help" id="typeHelp"></p>
        <div id="typeFields"></div>
        <label class="switch field"><input type="checkbox" name="enabled" ${current.enabled ? "checked" : ""}><span>Enabled</span></label>
        <label class="switch field"><input type="checkbox" name="is_default" ${current.is_default ? "checked" : ""}><span>Default: receives SMS that match no rule</span></label>
        <label class="switch field"><input type="checkbox" name="alerts" ${current.alerts ? "checked" : ""}><span>Alerts: phone offline / back online</span></label>
      </div>
      <div class="modal-foot">
        <span class="inline-status" id="channelStatus" role="status"></span>
        <button class="btn" type="button" id="channelTest">Send test</button>
        <button class="btn primary" type="submit">${channel ? "Save" : "Add channel"}</button>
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
      const placeholder = f.secret && saved.includes(f.key) ? "Saved. Leave blank to keep" : f.placeholder || "";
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

function describeRule(r) {
  const conds = [];
  if (r.match_sender) conds.push(`sender contains <b>${escapeHtml(r.match_sender)}</b>`);
  if (r.match_body) conds.push(`message contains <b>${escapeHtml(r.match_body)}</b>`);
  if (r.match_device) conds.push(`phone is <b>${escapeHtml(r.match_device)}</b>`);
  if (r.otp_only) conds.push("it contains a <b>verification code</b>");
  const when = conds.length ? `If ${conds.join(" and ")}` : "Every SMS";
  const then = r.action === "drop"
    ? "archive only (don't forward)"
    : `forward to ${r.channel_ids.map((id) => `<b>${escapeHtml(channelName(id))}</b>`).join(", ")}`;
  return `${when} → ${then}`;
}

function renderRules() {
  const list = $("#ruleList");
  if (!state.rules.length) {
    list.innerHTML = `<div class="card empty">${icon("route", "i")}<strong>No rules yet</strong>All SMS go to your default channels. Add a rule to route codes, banks or a specific phone somewhere else.</div>`;
    return;
  }
  list.innerHTML = state.rules.map((r, i) => `
    <div class="card rule ${r.enabled ? "" : "disabled"}" data-id="${r.id}">
      <div class="rule-order">
        <button class="icon-btn" data-move="-1" type="button" aria-label="Move up" ${i === 0 ? "disabled" : ""}>${icon("up")}</button>
        <span class="rule-num">${i + 1}</span>
        <button class="icon-btn" data-move="1" type="button" aria-label="Move down" ${i === state.rules.length - 1 ? "disabled" : ""}>${icon("down")}</button>
      </div>
      <div><div class="rule-name">${escapeHtml(r.name)}${r.enabled ? "" : ' <span class="tag">Disabled</span>'}</div><div class="rule-desc">${describeRule(r)}</div></div>
      <div class="rule-side">
        <button class="btn sm" data-edit-rule type="button">${icon("edit")}Edit</button>
        <button class="icon-btn danger" data-delete-rule type="button" aria-label="Delete rule">${icon("trash", "i")}</button>
      </div>
    </div>`).join("");
}

$("#ruleList").addEventListener("click", async (event) => {
  const row = event.target.closest(".rule");
  const button = event.target.closest("button");
  if (!row || !button) return;
  const id = Number(row.dataset.id);
  const rule = state.rules.find((r) => r.id === id);
  try {
    if (button.dataset.move) {
      const ids = state.rules.map((r) => r.id);
      const from = ids.indexOf(id);
      const to = from + Number(button.dataset.move);
      [ids[from], ids[to]] = [ids[to], ids[from]];
      state.rules = await api("/rules/reorder", { method: "POST", body: { ids } });
      return renderRules();
    }
    if (button.hasAttribute("data-edit-rule")) return ruleModal(rule);
    if (button.hasAttribute("data-delete-rule")) {
      if (!(await confirmDialog(`Delete rule “${rule.name}”?`, "SMS it used to route will fall through to later rules or the defaults."))) return;
      await api(`/rules/${id}`, { method: "DELETE" });
      loadForwarding();
    }
  } catch (error) { toastError(error); }
});

function ruleModal(rule = null) {
  const modal = $("#modal");
  const r = rule || { name: "", enabled: true, match_sender: "", match_body: "", match_device: "", otp_only: false, action: "forward", channel_ids: [] };
  const deviceNames = state.devices.map((d) => d.device_name);
  modal.innerHTML = `
    <form id="ruleForm">
      <div class="modal-head"><h2>${rule ? "Edit rule" : "Add rule"}</h2><button class="icon-btn" value="cancel" formmethod="dialog" formnovalidate aria-label="Close">${icon("x", "i")}</button></div>
      <div class="modal-body">
        <label class="field"><span>Name</span><input class="input" name="name" required maxlength="80" value="${escapeHtml(r.name)}" placeholder="e.g. Bank codes to Telegram"></label>
        <p class="help">All filled-in conditions must match. Separate alternatives with commas; wrap a pattern in /slashes/ for a regular expression.</p>
        <label class="field"><span>Sender contains</span><input class="input" name="match_sender" maxlength="500" value="${escapeHtml(r.match_sender)}" placeholder="e.g. HDFC, Chase, +1555"></label>
        <label class="field"><span>Message contains</span><input class="input" name="match_body" maxlength="500" value="${escapeHtml(r.match_body)}" placeholder="e.g. debited, /order #\\d+/"></label>
        <label class="field"><span>Phone</span><select class="select" name="match_device"><option value="">Any phone</option>${
          [...new Set([...deviceNames, r.match_device].filter(Boolean))].map((n) => `<option value="${escapeHtml(n)}" ${n === r.match_device ? "selected" : ""}>${escapeHtml(n)}</option>`).join("")
        }</select></label>
        <label class="switch field"><input type="checkbox" name="otp_only" ${r.otp_only ? "checked" : ""}><span>Only SMS containing a verification code</span></label>
        <div class="field"><span>Then</span>
          <div class="radio-row">
            <label><input type="radio" name="action" value="forward" ${r.action === "forward" ? "checked" : ""}>Forward to channels</label>
            <label><input type="radio" name="action" value="drop" ${r.action === "drop" ? "checked" : ""}>Archive only (don't forward)</label>
          </div>
        </div>
        <div class="field" id="ruleChannels"><span>Channels</span>
          <div class="check-list">${state.channels.map((c) => `
            <label><input type="checkbox" name="channel" value="${escapeHtml(c.id)}" ${r.channel_ids.includes(String(c.id)) ? "checked" : ""} ${c.builtin && !c.enabled ? "disabled" : ""}>${escapeHtml(c.name)}${c.enabled ? "" : ' <span class="faint">(disabled)</span>'}</label>`).join("")}
          </div>
        </div>
        <label class="switch field"><input type="checkbox" name="enabled" ${r.enabled ? "checked" : ""}><span>Enabled</span></label>
      </div>
      <div class="modal-foot"><span class="inline-status" id="ruleStatus" role="status"></span><button class="btn" value="cancel" formmethod="dialog" formnovalidate>Cancel</button><button class="btn primary" type="submit">${rule ? "Save" : "Add rule"}</button></div>
    </form>`;
  const form = $("#ruleForm");
  const toggleChannels = () => { $("#ruleChannels").hidden = form.elements.action.value === "drop"; };
  toggleChannels();
  for (const radio of form.elements.action) radio.addEventListener("change", toggleChannels);
  form.addEventListener("submit", async (event) => {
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
    const code = result.otp ? ` Detected code <b>${escapeHtml(result.otp)}</b>.` : "";
    if (result.rule?.action === "drop") out.innerHTML = `Matches rule <b>${escapeHtml(result.rule.name)}</b>: archived only, not forwarded.${code}`;
    else if (!result.channels.length) out.innerHTML = `${result.rule ? `Matches rule <b>${escapeHtml(result.rule.name)}</b>, but` : "No rule matches and"} no enabled channels would receive it. It is still saved to the inbox.${code}`;
    else out.innerHTML = `${result.rule ? `Matches rule <b>${escapeHtml(result.rule.name)}</b>` : "No rule matches, so it goes to the defaults"}: ${result.channels.map((c) => `<b>${escapeHtml(c)}</b>`).join(", ")}.${code}`;
  } catch (error) { out.textContent = error.message; }
});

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

function logHtml(log) {
  return `
    <div class="log ${escapeHtml(log.level.toLowerCase())}">
      <span class="log-level"><span class="dot"></span>${escapeHtml(log.level)}</span>
      <div><div class="log-event">${escapeHtml(log.event)}</div><div class="log-details">${escapeHtml(log.details)}</div></div>
      <span class="log-time">${timeTag(log.created_ts)}</span>
    </div>`;
}

function renderLogs() {
  $("#logList").innerHTML = state.logs.length
    ? state.logs.map(logHtml).join("")
    : `<div class="empty">${icon("activity", "i")}<strong>No activity</strong>Nothing matches these filters.</div>`;
}

$("#levelChips").addEventListener("click", (event) => {
  const chip = event.target.closest("[data-level]");
  if (!chip) return;
  state.logLevel = chip.dataset.level;
  for (const c of $$("#levelChips .chip")) c.classList.toggle("active", c === chip);
  loadLogs();
});
$("#logSearch").addEventListener("input", debounce((e) => { state.logQ = e.target.value.trim(); loadLogs(); }, 250));

// ------------------------------------------------------------------ settings

$("#webhookUrl").value = `${location.origin}/api/sms`;
$("#copyWebhook").addEventListener("click", () => copyText($("#webhookUrl").value, "Webhook URL copied"));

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
      field.placeholder = state.settings[field.dataset.secret] ? "Saved. Leave blank to keep" : "Not set";
    }
    const sso = state.settings.cf_access_sso_enabled;
    $("#ssoNote").className = `note${sso ? " ok" : ""}`;
    $("#ssoNote").textContent = sso
      ? "Cloudflare Access SSO is on: signing in to Access is all you need for remote access."
      : "With both set, signing in to Cloudflare Access is all you need: no second password.";
  } catch (error) { toastError(error); }
}

$("#settingsForm").addEventListener("submit", async (event) => {
  event.preventDefault();
  const form = event.currentTarget;
  const status = $("#saveStatus");
  const data = Object.fromEntries(new FormData(form));
  for (const name of ["port", "smtp_port", "rate_limit_per_minute", "retention_days", "log_retention_days", "offline_after_minutes"]) data[name] = Number(data[name]);
  for (const name of ["smtp_use_tls", "allow_tunnel_dashboard", "notify_device_offline"]) data[name] = form.elements[name].checked;
  status.className = "inline-status"; status.textContent = "Saving…";
  try {
    await api("/settings", { method: "PUT", body: data });
    status.className = "inline-status ok"; status.textContent = "Saved";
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
  $("#notifyBtn").querySelector("span").textContent = enabled ? "Disable" : "Enable";
  $("#notifyStatus").textContent = !supported ? "Not supported in this browser"
    : Notification.permission === "denied" ? "Blocked in browser settings"
      : enabled ? "On: you'll be notified when this tab is in the background" : "";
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
    const n = new Notification(m.otp_code ? `Code ${m.otp_code} · ${m.sender}` : `SMS from ${m.sender}`, { body: m.message.slice(0, 180), tag: `sms-${m.id}`, icon: "/static/icons/icon-192.png" });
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
    toast(m.otp_code ? `Code ${m.otp_code}` : m.message.slice(0, 120), {
      title: `New SMS from ${m.sender}`,
      action: m.otp_code ? { label: "Copy code", run: () => copyText(m.otp_code, "Code copied") } : undefined,
      timeout: m.otp_code ? 15000 : 6000,
    });
    desktopNotify(m);
  });
  source.addEventListener("delivery", (event) => {
    const d = JSON.parse(event.data);
    const m = state.messages.find((x) => x.id === d.message_id);
    if (m) {
      m.deliveries = [...(m.deliveries || []), { channel: d.channel, status: d.status, error: d.error, created_at: "" }];
      renderThread();
    }
    if (d.status === "failed") { loadStats(); toast(`${d.channel}: ${d.error || "delivery failed"}`, { title: "Forwarding failed", tone: "error" }); }
  });
  source.addEventListener("device", (event) => {
    const d = JSON.parse(event.data);
    const index = state.devices.findIndex((x) => x.device_name === d.device_name);
    if (index >= 0) state.devices[index] = d; else { state.devices.unshift(d); renderDeviceOptions(); }
    renderDevices();
    loadStatsSoon();
    if (state.selectedDevice === d.device_name) loadHistorySoon();
  });
  source.addEventListener("device_removed", (event) => {
    const { device_name: name } = JSON.parse(event.data);
    state.devices = state.devices.filter((d) => d.device_name !== name);
    renderDevices();
    renderDeviceOptions();
  });
  source.addEventListener("messages_changed", () => { refreshCounts(); });
  source.addEventListener("log", (event) => {
    const log = JSON.parse(event.data);
    const q = state.logQ.toLowerCase();
    if ((state.logLevel && log.level !== state.logLevel) || (q && !`${log.event} ${log.details}`.toLowerCase().includes(q))) return;
    state.logs.unshift(log);
    state.logs = state.logs.slice(0, 300);
    if (state.view === "activity") renderLogs();
  });
  source.onerror = async () => {
    setLive(false, "Reconnecting…");
    // EventSource retries on its own; meanwhile poll so the page never goes stale
    if (!pollTimer) pollTimer = setInterval(() => { refreshCounts(); loadDevices(); }, 15000);
    // A 401 behind Cloudflare Access shows up here as an error; surface the sign-in screen
    try { await api("/me"); } catch { /* api() shows the login screen on 401 */ }
  };
}
const loadStatsSoon = debounce(loadStats, 500);
const loadHistorySoon = debounce(loadHistory, 800);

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
  await Promise.all([loadStats(), loadConversations(), loadMessages(), loadDevices()]);
  connectEvents();
  const view = location.hash.slice(1);
  if (VIEWS.includes(view)) setView(view);
}

applyTheme(document.documentElement.dataset.theme || "");
renderNotifyState();
setInterval(refreshRelativeTimes, 30000);
boot();

if ("serviceWorker" in navigator) {
  navigator.serviceWorker.register("/dashboard/sw.js", { scope: "/dashboard/" }).catch(() => {});
}
