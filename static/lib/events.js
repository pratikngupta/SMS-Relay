import { $, $$, setLive } from "./dom.js?v=12";
import { API, api, copyText, toast } from "./http.js?v=12";
import { currentDevice, state } from "./state.js?v=12";
import { loadStats, loadStatsSoon } from "./stats.js?v=12";
import { loadDevices, loadStripHistorySoon, renderDeviceOptions, renderPhoneStrip } from "./devices.js?v=12";
import { loadCategoriesSoon } from "./categories.js?v=12";
import { loadAlertsSoon } from "./alerts.js?v=12";
import { refreshCounts, renderThread, scheduleMarkRead } from "../views/inbox.js?v=12";
import { loadCodes, renderCodeHero } from "../views/code-hero.js?v=12";
import { loadHistory, loadHistorySoon, renderPhone } from "../views/phone.js?v=12";
import { renderRoutingFlow } from "../views/routing.js?v=12";
import { renderLogs } from "../views/activity.js?v=12";
import { desktopNotify } from "../views/settings.js?v=12";

export let source = null;

export let pollTimer = null;

export function messageMatchesView(m) {
  if (state.selectedSender && m.sender !== state.selectedSender) return false;
  if (state.device && m.device_name !== state.device) return false;
  if (state.q) {
    const q = state.q.toLowerCase();
    if (![m.sender, m.message, m.device_name || ""].some((v) => v.toLowerCase().includes(q))) return false;
  }
  return true;
}

export function connectEvents() {
  if (source) source.close();
  source = new EventSource(`${API}/events`, { withCredentials: true });
  source.addEventListener("hello", () => {
    setLive(true, "Live");
    clearInterval(pollTimer);
    pollTimer = null;
    // SSE never replays events dropped while the subscriber's queue was full, so refetch on connect.
    loadCodes();
  });
  source.addEventListener("message", (event) => {
    const m = JSON.parse(event.data);
    if (messageMatchesView(m) && !state.messages.some((x) => x.id === m.id)) {
      state.messages.unshift(m);
      renderThread();
      scheduleMarkRead();
    }
    refreshCounts();
    if (m.otp_code && !state.dismissedCodes.has(m.id) && !state.recentCodes.some((x) => x.id === m.id)) {
      state.recentCodes.unshift(m);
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
      // The attempt needs a real timestamp: without one the trail's history renders without a time.
      m.deliveries = [...(m.deliveries || []), { channel: d.channel, status: d.status, error: d.error, created_at: d.created_at || new Date().toISOString() }];
      renderThread();
    }
    if (d.status === "failed") { loadStats(); toast(d.error || "Delivery failed", { title: `Couldn't reach ${d.channel}`, tone: "error" }); }
  });
  // The flow's source nodes are keyed by position in state.devices, so a phone that joins or
  // leaves has to redraw the diagram: otherwise it never gets a node, its wires are dropped, and
  // the rule cards keep a device list that no longer matches.
  const redrawFlow = () => { if (state.view === "rules" && state.channels.length) renderRoutingFlow(); };
  source.addEventListener("device", (event) => {
    const d = JSON.parse(event.data);
    const index = state.devices.findIndex((x) => x.device_name === d.device_name);
    if (index >= 0) state.devices[index] = d; else { state.devices.unshift(d); renderDeviceOptions(); }
    renderPhoneStrip();
    if (state.view === "phone") renderPhone();
    redrawFlow();
    loadStatsSoon();
    if (currentDevice()?.device_name === d.device_name) { loadStripHistorySoon(); loadHistorySoon(); }
  });
  source.addEventListener("device_removed", (event) => {
    const { device_name: name } = JSON.parse(event.data);
    state.devices = state.devices.filter((d) => d.device_name !== name);
    renderDeviceOptions();
    renderPhoneStrip();
    if (state.view === "phone") renderPhone();
    redrawFlow();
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
    if (!pollTimer) pollTimer = setInterval(() => {
      refreshCounts();
      loadCodes();
      loadDevices().then(() => {
        if (state.view === "phone") { renderPhone(); loadHistory(); }
        if (state.view === "rules" && state.channels.length) renderRoutingFlow();
      });
    }, 15000);
    // A 401 behind Cloudflare Access shows up here as an error; surface the sign-in screen
    try { await api("/me"); } catch { /* api() shows the sign-in screen on 401 */ }
  };
}
