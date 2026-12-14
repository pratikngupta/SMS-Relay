import { $, $$, icon, refreshRelativeTimes, setLive } from "./lib/dom.js?v=15";
import { storage } from "./lib/util.js?v=15";
import { AuthRequired, api, toast, toastError } from "./lib/http.js?v=15";
import { renderIdentity } from "./lib/auth.js?v=15";
import { resolveView, state } from "./lib/state.js?v=15";
import { loadStats, renderVolume } from "./lib/stats.js?v=15";
import { loadDevices, loadStripHistory, renderPhoneStrip } from "./lib/devices.js?v=15";
import { loadCategories } from "./lib/categories.js?v=15";
import { loadAlerts } from "./lib/alerts.js?v=15";
import { connectEvents } from "./lib/events.js?v=15";
import { shortcutSheet } from "./lib/modal.js?v=15";
import { handleInboxKey, loadConversations, loadMessages, onSearch } from "./views/inbox.js?v=15";
import { copyLatestCode, loadCodes, tickCodeHero } from "./views/code-hero.js?v=15";
import { loadHistory, renderPhone } from "./views/phone.js?v=15";
import { drawWires, loadForwarding } from "./views/routing.js?v=15";
import "./views/watch.js?v=15"; // registers the alert/sorting modal and list listeners
import { loadLogs } from "./views/activity.js?v=15";
import { loadSettings, renderNotifyState } from "./views/settings.js?v=15";
import { loadContacts } from "./views/contacts.js?v=15";

export const THEMES = ["", "light", "dark"];

export const THEME_NAMES = { "": "match system", light: "light", dark: "dark" };

export function applyTheme(theme) {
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

export function setView(view) {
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
  if (view === "contacts") loadContacts();
  window.scrollTo({ top: 0 });
}

window.addEventListener("hashchange", () => {
  const view = resolveView(location.hash);
  if (view && view !== state.view) setView(view);
});

// The switcher appears in the inbox strip and on the Phone page, so it is a global listener.
document.addEventListener("change", (event) => {
  if (!event.target.classList?.contains("js-phone-select")) return;
  state.selectedDevice = event.target.value;
  storage("smsRelayPhone", state.selectedDevice);
  renderPhoneStrip();
  loadStripHistory();
  if (state.view === "phone") { renderPhone(); loadHistory(); }
});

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

$("#logoutBtn").addEventListener("click", async () => {
  try {
    const result = await api("/logout", { method: "POST" });
    window.location.href = result.logout_url || "/dashboard/";
  } catch (error) { toastError(error); }
});

// ------------------------------------------------------------------ theme

export async function boot() {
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
  await Promise.all([loadStats(), loadConversations(), loadMessages(), loadDevices(), loadCodes(), loadCategories(), loadAlerts()]);
  setView(resolveView(location.hash) || "inbox");
  loadStripHistory();
  connectEvents();
}

state.selectedDevice = storage("smsRelayPhone"); // remembered per browser; falls back to the latest phone
applyTheme(document.documentElement.dataset.theme || "");
renderNotifyState();

// ------------------------------------------------------------------ keyboard shortcuts

const SHORTCUTS = [
  { key: "/", what: "Search messages" },
  { key: "Esc", what: "Clear the search" },
  { key: "j", what: "Next conversation" },
  { key: "k", what: "Previous conversation" },
  { key: "c", what: "Copy the newest code" },
  { key: "?", what: "This list" },
];

// One keydown listener does it all: the harness (and habit) only cares about the press, and
// a dialog or a focused field means the keystroke belongs to them, not to the shortcuts.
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
  // Shortcuts are Inbox-only: a hidden section's input can't be meaningfully focused, so
  // "/" must not switch views.
  if (state.view !== "inbox") return;
  if (event.key === "/") { event.preventDefault(); document.getElementById("searchInput").focus(); return; }
  if (event.key === "c") { copyLatestCode(); return; }
  if (event.key === "j" || event.key === "k") handleInboxKey(event);
});

setInterval(() => { refreshRelativeTimes(); tickCodeHero(); }, 15000);

boot();

if ("serviceWorker" in navigator) {
  navigator.serviceWorker.register("/dashboard/sw.js", { scope: "/dashboard/" }).catch(() => {});
}
