import { barChart } from "../charts.js?v=12";
import { dayFmt, escapeHtml, listJoin } from "./format.js?v=12";
import { $, $$ } from "./dom.js?v=12";
import { debounce } from "./util.js?v=12";
import { api, toastError } from "./http.js?v=12";
import { state } from "./state.js?v=12";

export async function loadStats() {
  try {
    const offset = -new Date().getTimezoneOffset();
    state.stats = await api(`/stats?tz_offset=${offset}`);
    renderStats();
  } catch (error) { toastError(error); }
}

export function renderStats() {
  const s = state.stats;
  if (!s) return;
  $("#navUnread").textContent = s.unread ? (s.unread > 99 ? "99+" : s.unread) : "";
  $("#navOffline").textContent = s.devices.offline || "";
  if (state.view === "activity") renderVolume();
}

export function renderVolume() {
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

export const loadStatsSoon = debounce(loadStats, 500);
