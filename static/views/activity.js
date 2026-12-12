import { clockFmt, escapeHtml, fullTime, longDayFmt } from "../lib/format.js?v=14";
import { $, $$ } from "../lib/dom.js?v=14";
import { debounce } from "../lib/util.js?v=14";
import { api, toastError } from "../lib/http.js?v=14";
import { state } from "../lib/state.js?v=14";

export async function loadLogs() {
  try {
    const params = new URLSearchParams({ limit: "200" });
    if (state.logLevel) params.set("level", state.logLevel);
    if (state.logQ) params.set("q", state.logQ);
    state.logs = await api(`/logs?${params}`);
    renderLogs();
  } catch (error) { toastError(error); }
}

export function dayLabel(seconds) {
  const date = new Date(seconds * 1000);
  const today = new Date(); today.setHours(0, 0, 0, 0);
  if (date >= today) return "Today";
  if (date >= new Date(today.getTime() - 86400000)) return "Yesterday";
  return longDayFmt.format(date);
}

export const LEVEL_WORD = { WARNING: "Warning", ERROR: "Error", CRITICAL: "Critical", DEBUG: "Debug" };

export function renderLogs() {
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
