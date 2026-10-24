import { escapeHtml } from "../lib/format.js?v=12";
import { $, $$, icon } from "../lib/dom.js?v=12";
import { api, toast, toastError } from "../lib/http.js?v=12";
import { confirmDialog } from "../lib/modal.js?v=12";
import { CATEGORY_KEYS, CATEGORY_META, loadCategories } from "../lib/categories.js?v=12";
import { loadAlerts } from "../lib/alerts.js?v=12";
import { state } from "../lib/state.js?v=12";

export function watchBody(form) {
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

export function watchModal(rule = null) {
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

export function watchBodyFromRule(rule, enabled) {
  return {
    name: rule.name, device: rule.device || null, metric: rule.metric, operator: rule.operator,
    threshold: rule.threshold, require_not_charging: rule.require_not_charging,
    channels: rule.channels, repeat_minutes: rule.repeat_minutes,
    notify_recovery: rule.notify_recovery, enabled,
  };
}

export function sortRuleModal(rule = null) {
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
