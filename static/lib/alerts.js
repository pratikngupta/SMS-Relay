import { escapeHtml, listJoin } from "./format.js?v=12";
import { $, $$, icon } from "./dom.js?v=12";
import { debounce } from "./util.js?v=12";
import { api, toastError } from "./http.js?v=12";
import { CATEGORY_META, categoryLabel } from "./categories.js?v=12";
import { channelName } from "./channels.js?v=12";
import { state } from "./state.js?v=12";

export function flagWord(metric, value) {
  if (metric === "signal") return String(value || "").toLowerCase() === "connected" ? "Connected" : "No signal";
  if (metric === "charging") return value ? "Charging" : "Not charging";
  return value ? "Forwarding on" : "Paused in the app";
}

export function numberText(value) {
  if (value === null || value === undefined) return "no reading yet";
  return Number.isInteger(value) ? String(value) : value.toFixed(1);
}

/* The bar is where the phone is, the tick is where the alert fires. */

export function dialSvg(spec, rule, reading) {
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

export function renderWatch() {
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

export function describeSortRule(rule) {
  const conds = [];
  if (rule.match_sender) conds.push(`the sender contains <b>${escapeHtml(rule.match_sender)}</b>`);
  if (rule.match_body) conds.push(`the text contains <b>${escapeHtml(rule.match_body)}</b>`);
  const when = conds.length ? `When ${listJoin(conds)}` : "Every message";
  return `${when}, sort it as <b>${escapeHtml(categoryLabel(rule.category))}</b>.`;
}

export function renderSortRules() {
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

export async function loadAlerts() {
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

export const trippedWatch = () => state.watchRules.filter((rule) => (rule.readings || []).some((r) => r.tripped));

export function renderAlertBadge() {
  const count = trippedWatch().length;
  $("#navAlerts").textContent = count || "";
}

export const loadAlertsSoon = debounce(loadAlerts, 800);
