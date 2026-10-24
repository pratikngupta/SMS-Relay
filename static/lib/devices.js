import { sparkline } from "../charts.js?v=12";
import { escapeHtml, timeTag } from "./format.js?v=12";
import { $, $$, icon } from "./dom.js?v=12";
import { debounce } from "./util.js?v=12";
import { api, toastError, webhookUrl } from "./http.js?v=12";
import { currentDevice, multiPhone, state } from "./state.js?v=12";

export function statusLabel(d) {
  if (d.status === "offline") return "Offline";
  if (d.status === "degraded") return d.service_enabled === false ? "Forwarding paused" : "No signal";
  return "Healthy";
}

export const statusPill = (d) => `<span class="status ${d.status}"><span class="dot" aria-hidden="true"></span>${statusLabel(d)}</span>`;

export function batteryGlyph(level) {
  const width = Math.max(1, Math.round((Math.min(100, level) / 100) * 22));
  return `<svg class="battery-glyph" viewBox="0 0 30 15" aria-hidden="true"><rect class="case" x="0.7" y="0.7" width="25.6" height="13.6" rx="3"/><rect class="cap" x="27.3" y="4.5" width="2.2" height="6" rx="1"/><rect class="level ${level <= 15 ? "low" : ""}" x="2.6" y="2.6" width="${width}" height="9.8" rx="1.6"/></svg>`;
}

export function phoneSwitcher(id) {
  if (!multiPhone()) return "";
  const current = currentDevice()?.device_name;
  return `<label class="phone-switch"><span class="sr-only">Show phone</span><select class="select js-phone-select" id="${id}">${
    state.devices.map((d) => `<option value="${escapeHtml(d.device_name)}" ${d.device_name === current ? "selected" : ""}>${escapeHtml(d.device_name)}</option>`).join("")
  }</select></label>`;
}

export async function loadDevices() {
  try {
    state.devices = await api("/devices");
    state.devicesLoaded = true;
    renderDeviceOptions();
    renderPhoneStrip();
    // View-specific repaints are the caller's job: a shared module cannot import views.
  } catch (error) { toastError(error); }
}

export async function loadStripHistory() {
  const d = currentDevice();
  if (!d) return;
  try {
    state.stripHistory = await api(`/device-history?device=${encodeURIComponent(d.device_name)}&hours=24`);
    renderPhoneStrip();
  } catch (error) { toastError(error); }
}

export const loadStripHistorySoon = debounce(loadStripHistory, 800);

export function renderPhoneStrip() {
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

export function renderDeviceOptions() {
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
