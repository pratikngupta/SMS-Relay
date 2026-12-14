import { $, $$ } from "../lib/dom.js?v=15";

// Build a DOM node without innerHTML: every user value is set via textContent/.value, so
// template markup can never carry unescaped content.
function el(tag, attrs = {}, children = []) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs)) {
    if (value === undefined || value === null) continue;
    if (key === "className") node.className = value;
    else if (key === "textContent") node.textContent = value;
    else if (key === "hidden") node.hidden = Boolean(value);
    else if (key.startsWith("data-")) node.dataset[key.slice(5)] = value;
    else if (key === "value") node.value = value;
    else if (key === "checked") node.checked = Boolean(value);
    else node.setAttribute(key, String(value));
  }
  for (const child of Array.isArray(children) ? children : [children]) {
    if (child === undefined || child === null) continue;
    node.append(child instanceof Node ? child : document.createTextNode(String(child)));
  }
  return node;
}

function fieldWrap(labelText, control) {
  const label = el("label", { className: "field" });
  label.append(el("span", { textContent: labelText }));
  label.append(control);
  return label;
}

function selectWithOptions(name, options, selected) {
  const select = el("select", { className: "select", name });
  for (const [value, label] of options) {
    const option = el("option", { value, textContent: label });
    if (String(value) === String(selected)) option.selected = true;
    select.append(option);
  }
  return select;
}
import { api, toast, toastError } from "../lib/http.js?v=15";
import { confirmDialog } from "../lib/modal.js?v=15";
import { CATEGORY_KEYS, CATEGORY_META, loadCategories } from "../lib/categories.js?v=15";
import { loadAlerts } from "../lib/alerts.js?v=15";
import { state } from "../lib/state.js?v=15";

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
  const form = el("form", { id: "watchForm" });

  const head = el("div", { className: "modal-head" }, [
    el("h2", { textContent: rule ? "Edit alert" : "Add an alert" }),
    el("button", { className: "icon-btn", value: "cancel", formmethod: "dialog", formnovalidate: "", "aria-label": "Close", type: "button", textContent: "✕" }),
  ]);
  const body = el("div", { className: "modal-body" });

  const nameInput = el("input", { className: "input", name: "name", required: "", maxlength: "80", value: r.name, placeholder: "Battery low on the work phone" });
  body.append(fieldWrap("Name", nameInput));

  const devices = [...new Set([...state.devices.map((d) => d.device_name), r.device].filter(Boolean))];
  const deviceSelect = selectWithOptions("device", [["", "Any phone"], ...devices.map((n) => [n, n])], r.device);
  body.append(fieldWrap("Phone", deviceSelect));

  const metricSelect = selectWithOptions("metric", Object.entries(metrics).map(([key, spec]) => [key, spec.label]), r.metric);
  body.append(fieldWrap("Watch", metricSelect));

  const operatorSelect = selectWithOptions("operator", [["below", "falls below"], ["above", "goes above"]], r.operator);
  const thresholdInput = el("input", { className: "input", name: "threshold", type: "number", min: "0", max: "100", step: "1", value: String(Number(r.threshold)) });
  const compareRow = el("div", { className: "field-row", id: "watchCompare" }, [
    fieldWrap("Trigger when it", operatorSelect),
    fieldWrap("Threshold", thresholdInput),
  ]);
  body.append(compareRow);

  const chargingInput = el("input", { type: "checkbox", name: "require_not_charging" });
  chargingInput.checked = Boolean(r.require_not_charging);
  const chargingLabel = el("label", { className: "switch field", id: "watchCharging" }, [
    chargingInput,
    el("span", { textContent: "Only while the phone is not charging" }),
  ]);
  chargingLabel.hidden = true;
  body.append(chargingLabel);

  const channelChecks = state.channels.map((c) => {
    const checkbox = el("input", { type: "checkbox", name: "channel", value: String(c.id) });
    checkbox.checked = r.channels.map(String).includes(String(c.id));
    checkbox.disabled = c.builtin && !c.enabled;
    const label = el("label");
    label.append(checkbox);
    label.append(document.createTextNode(c.name));
    if (!c.enabled) label.append(el("span", { className: "faint", textContent: "(off)" }));
    return label;
  });
  const channelsField = el("div", { className: "field" }, [
    el("span", { textContent: "Tell these channels" }),
    el("div", { className: "check-list" }, channelChecks),
  ]);
  body.append(channelsField);

  const repeatInput = el("input", { className: "input", name: "repeat_minutes", type: "number", min: "0", max: "1440", value: String(Number(r.repeat_minutes)) });
  body.append(fieldWrap("Repeat while it stays tripped (minutes, 0 = once)", repeatInput));

  const notifyRecoveryInput = el("input", { type: "checkbox", name: "notify_recovery" });
  notifyRecoveryInput.checked = Boolean(r.notify_recovery);
  body.append(el("label", { className: "switch field" }, [
    notifyRecoveryInput,
    el("span", { textContent: "Tell me when it is back to normal" }),
  ]));

  const enabledInput = el("input", { type: "checkbox", name: "enabled" });
  enabledInput.checked = Boolean(r.enabled);
  body.append(el("label", { className: "switch field" }, [
    enabledInput,
    el("span", { textContent: "Alert is on" }),
  ]));

  body.append(el("p", { className: "try-result", id: "watchPreview", "aria-live": "polite" }));

  const formFooter = el("div", { className: "modal-foot" }, [
    el("span", { className: "inline-status", id: "watchStatus", role: "status" }),
    el("button", { className: "btn", id: "watchCheck", textContent: "Check the phones now" }),
    el("button", { className: "btn primary", type: "submit", textContent: rule ? "Save alert" : "Add alert" }),
  ]);

  form.append(head);
  form.append(body);
  form.append(formFooter);
  modal.replaceChildren(form);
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
      const readings = result.readings.map((r) => `${r.device_name}: ${r.value === null ? "no reading yet" : String(r.value)}${r.tripped ? " — would fire" : " — fine"}`);
      out.replaceChildren(
        document.createTextNode(
          result.sentence + " " + (readings.length ? readings.join(" · ") : "No phone matches this alert yet.") + " Nothing was sent.",
        ),
      );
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
  const r = rule || { name: "", enabled: true, match_sender: "", match_body: "", category: "important-otp" };

  const form = el("form", { id: "sortForm" });
  const head = el("div", { className: "modal-head" }, [
    el("h2", { textContent: rule ? "Edit sorting rule" : "Add a sorting rule" }),
    el("button", { className: "icon-btn", value: "cancel", formmethod: "dialog", formnovalidate: "", "aria-label": "Close", type: "button", textContent: "✕" }),
  ]);
  const body = el("div", { className: "modal-body" });

  const nameInput = el("input", { className: "input", name: "name", required: "", maxlength: "80", value: r.name, placeholder: "Work numbers are important" });
  body.append(fieldWrap("Name", nameInput));
  body.append(el("p", { className: "help", textContent: "Every condition you fill in must match. Separate alternatives with commas, or wrap a pattern in /slashes/ to use a regular expression." }));

  const senderInput = el("input", { className: "input", name: "match_sender", maxlength: "500", value: r.match_sender, placeholder: "HDFC, +1555" });
  body.append(fieldWrap("Sender contains", senderInput));

  const bodyInput = el("input", { className: "input", name: "match_body", maxlength: "500", value: r.match_body, placeholder: "/order #\\d+/, delivery" });
  body.append(fieldWrap("Text contains", bodyInput));

  const categorySelect = selectWithOptions("category", CATEGORY_KEYS.map((key) => [key, CATEGORY_META[key].label]), r.category);
  body.append(fieldWrap("Sort as", categorySelect));

  const enabledInput = el("input", { type: "checkbox", name: "enabled" });
  enabledInput.checked = Boolean(r.enabled);
  body.append(el("label", { className: "switch field" }, [
    enabledInput,
    el("span", { textContent: "Rule is on" }),
  ]));

  body.append(el("p", { className: "help", textContent: "Rules are checked from the top and the first one that matches wins. A category you set by hand on a message always beats a rule." }));

  const formFooter = el("div", { className: "modal-foot" }, [
    el("span", { className: "inline-status", id: "sortStatus", role: "status" }),
    el("button", { className: "btn", value: "cancel", formmethod: "dialog", formnovalidate: "", textContent: "Cancel" }),
    el("button", { className: "btn primary", type: "submit", textContent: rule ? "Save rule" : "Add rule" }),
  ]);

  form.append(head);
  form.append(body);
  form.append(formFooter);
  modal.replaceChildren(form);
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
