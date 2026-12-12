import { lineChart } from "../charts.js?v=13";
import { dayFmt, duration, escapeHtml, fullFmt, timeFmt, timeTag } from "../lib/format.js?v=13";
import { $, $$, icon } from "../lib/dom.js?v=13";
import { debounce, storage } from "../lib/util.js?v=13";
import { api, toastError, webhookUrl } from "../lib/http.js?v=13";
import { confirmDialog } from "../lib/modal.js?v=13";
import { currentDevice, state } from "../lib/state.js?v=13";
import { loadStats } from "../lib/stats.js?v=13";
import { loadDevices, phoneSwitcher, statusPill } from "../lib/devices.js?v=13";

export function renderPhone() {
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
    renderPhone();
    loadHistory();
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

export async function loadHistory() {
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

export const loadHistorySoon = debounce(loadHistory, 800);
