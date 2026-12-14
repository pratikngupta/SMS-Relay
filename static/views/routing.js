import { escapeHtml, listJoin } from "../lib/format.js?v=16";
import { $, $$, icon } from "../lib/dom.js?v=16";
import { debounce } from "../lib/util.js?v=16";
import { api, toast, toastError } from "../lib/http.js?v=16";
import { confirmDialog } from "../lib/modal.js?v=16";
import { go, multiPhone, state } from "../lib/state.js?v=16";
import { statusLabel } from "../lib/devices.js?v=16";
import { CHANNEL_GLYPH, channelName, stripMask } from "../lib/channels.js?v=16";
import { CATEGORY_META } from "../lib/categories.js?v=16";

export async function loadForwarding() {
  try {
    const [types, channels, rules, contactGroups] = await Promise.all([
      Object.keys(state.channelTypes).length ? state.channelTypes : api("/channel-types"),
      api("/channels"),
      api("/rules"),
      api("/contact-groups"),
    ]);
    state.channelTypes = types;
    state.channels = channels;
    state.rules = rules;
    state.contactGroups = contactGroups;
    // Rules and channels have just changed, so a remembered preview route may point at wiring
    // that no longer exists; replaying it would dim every wire on the next redraw.
    lastPreview = null;
    renderRoutingFlow();
  } catch (error) { toastError(error); }
}

export function describeRule(r) {
  const conds = [];
  if (r.match_sender) conds.push(`the sender contains <b>${escapeHtml(r.match_sender)}</b>`);
  if (r.match_body) conds.push(`the text contains <b>${escapeHtml(r.match_body)}</b>`);
  if (r.match_device) {
    // A rule pinned to a phone that never checked in can never fire — the card has to say so,
    // because drawWires deliberately connects it to nothing.
    const connected = state.devices.some((d) => d.device_name === r.match_device);
    conds.push(connected
      ? `it came from <b>${escapeHtml(r.match_device)}</b>`
      : `no connected phone named <b>${escapeHtml(r.match_device)}</b> has sent anything`);
  }
  if (r.otp_only) conds.push("it has a <b>code</b>");
  const when = conds.length ? `When ${listJoin(conds)}` : "Every SMS";
  const then = r.action === "drop"
    ? "keep it in the inbox only"
    : `send to ${listJoin(r.channel_ids.map((id) => `<b>${escapeHtml(channelName(id))}</b>`))}${emailGroupNote(r)}`;
  return `${when}, ${then}.`;
}

// The rule card's faint "· Cc: Family — ada@example.com" note: which contacts groups this rule
// puts on each email role, with the members' addresses, so the card answers who actually gets
// the mail. Members ride along with the groups list (one round trip, set atomically with the
// rest of the flow state — a second fetch would let an SSE redraw catch the half-loaded data).
// A group without resolvable members (stale id, no addresses) falls back to its name; a rule
// that sets no groups reads exactly as it did before groups existed.
function emailGroupNote(r) {
  const parts = [];
  for (const [label, ids] of [["To", r.email_to_group_ids], ["Cc", r.email_cc_group_ids], ["Bcc", r.email_bcc_group_ids]]) {
    const names = (ids || []).map((id) => {
      const group = state.contactGroups.find((g) => g.id === id);
      if (!group) return null;
      const emails = (group.members || []).map((m) => m.email).filter(Boolean);
      return emails.length ? `${group.name} — ${emails.join(", ")}` : group.name;
    }).filter(Boolean);
    if (names.length) parts.push(`${label}: ${names.map(escapeHtml).join(", ")}`);
  }
  return parts.length ? ` <span class="faint">· ${parts.join(", ")}</span>` : "";
}

// The contact groups a rule's To override delivers mail to — and only those. The To list is what
// replaces an email channel's default recipients, so it is what turns "send to Email" into "send
// to this group": the one change that makes a group a distinct destination worth its own card and
// its own wire. Cc/Bcc add recipients on top of the defaults instead of replacing them, so they
// stay on the rule card's note rather than rewiring the flow. As on the backend, a group only
// counts when it resolves to at least one address (email_channel_with_groups rewrites a role only
// when a group has members), so a card is never drawn for a group that would receive nothing.
function ruleEmailGroups(rule) {
  if (!rule || rule.action !== "forward") return null;
  const emailChannels = state.channels.filter((c) => c.type === "email");
  const targets = emailChannels.filter((c) => rule.channel_ids.map(String).includes(String(c.id)));
  if (!targets.length) return null;
  const groups = [];
  const seen = new Set();
  for (const gid of rule.email_to_group_ids || []) {
    const group = state.contactGroups.find((g) => String(g.id) === String(gid));
    if (!group || seen.has(String(gid))) continue;
    const emails = (group.members || []).map((m) => m.email).filter(Boolean);
    if (!emails.length) continue;
    seen.add(String(gid));
    groups.push(group);
  }
  if (!groups.length) return null;
  return { groups, emailOn: targets.some((c) => c.enabled), channelName: (targets.find((c) => c.builtin) || targets[0]).name };
}

// One destination card per contact group, deduped across every rule that feeds it. A card is "on"
// when at least one feeding rule is enabled and reaches an enabled email channel. Their rules wire
// to these cards directly (drawWires) in place of the generic email channel, so the Channels
// column shows the recipients a rule really uses rather than the channel's own defaults.
function emailGroupDestinations() {
  const byGroup = new Map();
  for (const rule of state.rules) {
    const res = ruleEmailGroups(rule);
    if (!res) continue;
    for (const group of res.groups) {
      const key = String(group.id);
      const entry = byGroup.get(key);
      if (entry) entry.on = entry.on || (rule.enabled && res.emailOn);
      else byGroup.set(key, {
        group,
        emails: (group.members || []).map((m) => m.email).filter(Boolean),
        on: rule.enabled && res.emailOn,
        channelName: res.channelName,
      });
    }
  }
  return [...byGroup.values()];
}

// The last "Try a message" route: a flow redraw throws away the wires, so a live highlight is
// re-applied to the new ones instead of silently disappearing.
let lastPreview = null;

export function renderRoutingFlow() {
  const phones = state.devices.length ? state.devices : [{ device_name: "Your phone", status: "offline", placeholder: true }];
  $("#flowSource").innerHTML = `<h2>Phone</h2>${phones.map((d, i) => `
    <div class="node source-node" data-node="src-${i}">
      <strong>${escapeHtml(d.device_name)}</strong>
      <span>${d.placeholder ? "Not connected yet" : statusLabel(d)}</span>
    </div>`).join("")}`;

  $("#ruleList").innerHTML = state.rules.map((r, i) => `
    <li class="node rule-node${r.enabled ? "" : " off"}" data-node="rule-${r.id}" data-id="${r.id}">
      <span class="rule-num" aria-hidden="true">${i + 1}</span>
      <div>
        <div class="rule-name"><span class="sr-only">Rule ${i + 1}: </span>${escapeHtml(r.name)}${r.enabled ? "" : ' <span class="faint">(off)</span>'}</div>
        <div class="rule-desc">${describeRule(r)}</div>
      </div>
      <div class="rule-tools">
        <button class="icon-btn" data-move="-1" type="button" aria-label="Move up" ${i === 0 ? "disabled" : ""}>${icon("up")}</button>
        <button class="icon-btn" data-move="1" type="button" aria-label="Move down" ${i === state.rules.length - 1 ? "disabled" : ""}>${icon("down")}</button>
        <button class="icon-btn" data-edit-rule type="button" aria-label="Edit rule">${icon("edit")}</button>
        <button class="icon-btn danger" data-delete-rule type="button" aria-label="Delete rule">${icon("trash")}</button>
      </div>
    </li>`).join("") || '<li class="faint">No rules yet. Everything goes to your default channels.</li>';

  const hasDrop = state.rules.some((r) => r.action === "drop");
  // A rule that emails a contact group instead of the channel defaults gets its own destination
  // card here, so the Channels column shows where the rule really sends — not just the channel.
  const groupCards = emailGroupDestinations().map(({ group, emails, on, channelName }) => `
    <div class="node channel-node group-node${on ? "" : " off"}" data-node="eg-${escapeHtml(group.id)}">
      <span class="channel-glyph" aria-hidden="true">${escapeHtml(CHANNEL_GLYPH.email || "?")}</span>
      <span class="channel-name">${escapeHtml(channelName)}</span>
      <span class="channel-sub">sends email to ${escapeHtml(group.name)} contact group</span>
      <div class="channel-members">${emails.map(escapeHtml).join(", ")}</div>
    </div>`).join("");
  $("#channelList").innerHTML = state.channels.map((c) => {
    const type = state.channelTypes[c.type]?.label || c.type;
    const subtitle = c.builtin ? (c.config.to || "Add recipients in Settings") : type;
    const tags = [
      (c.builtin ? c.enabled : c.is_default) ? '<span class="tag-default">Default</span>' : "",
      c.alerts && c.enabled ? "<span>Gets phone alerts</span>" : "",
      !c.enabled ? `<span>${c.builtin ? "Not set up" : "Turned off"}</span>` : "",
    ].join("");
    const actions = c.builtin
      ? `<button class="btn sm" data-test-builtin type="button" ${c.enabled ? "" : "disabled"}>Send test</button><button class="btn sm" data-goto-settings type="button">Set up in Settings</button>`
      : `<button class="btn sm" data-test="${c.id}" type="button">Send test</button><button class="btn sm" data-edit="${c.id}" type="button">Edit</button><button class="icon-btn danger" data-delete="${c.id}" type="button" aria-label="Delete ${escapeHtml(c.name)}">${icon("trash")}</button>`;
    return `
      <div class="node channel-node${c.enabled ? "" : " off"}" data-node="ch-${escapeHtml(c.id)}">
        <span class="channel-glyph" aria-hidden="true">${escapeHtml(CHANNEL_GLYPH[c.type] || "?")}</span>
        <span class="channel-name">${escapeHtml(c.name)}</span>
        <span class="channel-sub">${escapeHtml(subtitle)}</span>
        <div class="channel-tags">${tags}</div>
        <div class="channel-actions">${actions}</div>
      </div>`;
  }).join("") + groupCards + (hasDrop ? `<div class="node sink-node" data-node="sink">${icon("archive")}Inbox only, not sent anywhere</div>` : "");

  requestAnimationFrame(() => {
    drawWires();
    if (lastPreview) highlightRoute(lastPreview);
  });
}

export function anchor(node, side, box) {
  const r = node.getBoundingClientRect();
  return { x: (side === "right" ? r.right : r.left) - box.left, y: r.top + Math.min(r.height / 2, 26) - box.top };
}

// Which source nodes a rule can be fed by. A rule pinned to a phone that is not registered
// returns nothing: it can never match, so wiring it to every phone would claim the opposite.
export function sourcesFor(rule) {
  // With no registered phone, renderRoutingFlow still emits one placeholder source, keyed src-0.
  const keys = state.devices.length ? state.devices.map((_, i) => `src-${i}`) : ["src-0"];
  if (!rule || !rule.match_device) return keys;
  return state.devices.map((d, i) => d.device_name === rule.match_device ? `src-${i}` : null).filter(Boolean);
}

export function drawWires() {
  const flow = $("#flow");
  const svg = $("#flowWires");
  if (state.view !== "rules" || getComputedStyle(svg).display === "none") return;
  const box = flow.getBoundingClientRect();
  svg.setAttribute("viewBox", `0 0 ${box.width} ${box.height}`);
  const wires = [];
  const node = (key) => $(`[data-node="${key}"]`, flow);
  const link = (fromKey, toKey, off) => {
    const a = node(fromKey);
    const b = node(toKey);
    if (!a || !b) return;
    const p = anchor(a, "right", box);
    const q = anchor(b, "left", box);
    const dx = Math.max(24, (q.x - p.x) / 2);
    wires.push(`<path data-from="${escapeHtml(fromKey)}" data-to="${escapeHtml(toKey)}" class="${off ? "off" : ""}" d="M${p.x},${p.y} C${p.x + dx},${p.y} ${q.x - dx},${q.y} ${q.x},${q.y}"/>`);
  };
  const channelOn = (id) => state.channels.find((c) => String(c.id) === String(id))?.enabled;
  const emailChannelIds = new Set(state.channels.filter((c) => c.type === "email").map((c) => String(c.id)));
  for (const r of state.rules) {
    for (const key of sourcesFor(r)) link(key, `rule-${r.id}`, !r.enabled);
    if (r.action === "drop") { link(`rule-${r.id}`, "sink", !r.enabled); continue; }
    // A rule that overrides email recipients wires to each contact-group destination card instead
    // of the generic email channel it would otherwise deliver through.
    const emailGroups = ruleEmailGroups(r);
    for (const id of r.channel_ids) {
      if (emailGroups && emailChannelIds.has(String(id))) continue;
      link(`rule-${r.id}`, `ch-${id}`, !r.enabled || !channelOn(id));
    }
    if (emailGroups) {
      for (const g of emailGroups.groups) link(`rule-${r.id}`, `eg-${g.id}`, !r.enabled || !emailGroups.emailOn);
    }
  }
  for (const key of sourcesFor(null)) link(key, "fallback", false);
  for (const c of state.channels) {
    if (c.builtin ? c.enabled : c.enabled && c.is_default) link("fallback", `ch-${c.id}`, false);
  }
  svg.innerHTML = wires.join("");
}
if ("ResizeObserver" in window) new ResizeObserver(debounce(drawWires, 60)).observe($("#flow"));

document.fonts?.ready.then(() => drawWires());

export function highlightRoute(result) {
  const flow = $("#flow");
  for (const n of $$(".node.lit", flow)) n.classList.remove("lit");
  const start = result.rule ? `rule-${result.rule.id}` : "fallback";
  // Light the contact-group destination cards a firing rule really delivers to, not the generic
  // email channel it overrides. The preview result only carries the rule id, so look the full rule
  // (with its group overrides) up in state.
  const fullRule = result.rule ? state.rules.find((r) => r.id === result.rule.id) : null;
  const emailGroups = ruleEmailGroups(fullRule);
  const emailChannelIds = new Set(state.channels.filter((c) => c.type === "email").map((c) => String(c.id)));
  let ends;
  if (result.rule?.action === "drop") ends = ["sink"];
  else {
    ends = result.channel_ids.filter((id) => !(emailGroups && emailChannelIds.has(String(id)))).map((id) => `ch-${id}`);
    if (emailGroups) ends.push(...emailGroups.groups.map((g) => `eg-${g.id}`));
  }
  // Only the phones that can actually feed the rule light up, using the same keys the wires
  // were drawn with.
  const sources = sourcesFor(result.rule);
  const lit = new Set([...sources.map((s) => `${s}>${start}`), ...ends.map((e) => `${start}>${e}`)]);
  for (const path of $$("#flowWires path")) {
    const key = `${path.dataset.from}>${path.dataset.to}`;
    path.classList.toggle("lit", lit.has(key));
    path.classList.toggle("dim", !lit.has(key));
  }
  for (const key of [...sources, start, ...ends]) $(`[data-node="${key}"]`, flow)?.classList.add("lit");
}

$("#flow").addEventListener("click", async (event) => {
  const target = event.target.closest("button");
  if (!target) return;
  if (target.hasAttribute("data-goto-settings")) { go("settings"); return; }
  try {
    // channels
    if (target.hasAttribute("data-test-builtin")) {
      target.disabled = true;
      const result = await api("/channels/email/test", { method: "POST" }).finally(() => { target.disabled = false; });
      return toast(result.message, { title: "Test email sent" });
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
      if (!(await confirmDialog(`Delete ${channel.name}?`, "Rules that send to it will stop sending there."))) return;
      await api(`/channels/${channel.id}`, { method: "DELETE" });
      return loadForwarding();
    }
    // rules
    const row = target.closest(".rule-node");
    if (!row) return;
    const id = Number(row.dataset.id);
    const rule = state.rules.find((r) => r.id === id);
    if (target.dataset.move) {
      const ids = state.rules.map((r) => r.id);
      const from = ids.indexOf(id);
      const to = from + Number(target.dataset.move);
      [ids[from], ids[to]] = [ids[to], ids[from]];
      state.rules = await api("/rules/reorder", { method: "POST", body: { ids } });
      return renderRoutingFlow();
    }
    if (target.hasAttribute("data-edit-rule")) return ruleModal(rule);
    if (target.hasAttribute("data-delete-rule")) {
      if (!(await confirmDialog(`Delete the rule “${rule.name}”?`, "Messages it used to catch will be checked against the rules below it."))) return;
      await api(`/rules/${id}`, { method: "DELETE" });
      loadForwarding();
    }
  } catch (error) { toastError(error); }
});

export function channelModal(channel = null) {
  const types = state.channelTypes;
  const modal = $("#modal");
  const current = channel || { name: "", type: "telegram", config: {}, enabled: true, is_default: true, alerts: true };
  modal.innerHTML = `
    <form id="channelForm">
      <div class="modal-head"><h2>${channel ? "Edit channel" : "Add a channel"}</h2><button class="icon-btn" value="cancel" formmethod="dialog" formnovalidate aria-label="Close">${icon("x", "i")}</button></div>
      <div class="modal-body">
        <div class="field-row">
          <label class="field"><span>Type</span><select class="select" name="type">${Object.entries(types).map(([key, t]) => `<option value="${key}" ${key === current.type ? "selected" : ""}>${escapeHtml(t.label)}</option>`).join("")}</select></label>
          <label class="field"><span>Name</span><input class="input" name="name" required maxlength="80" value="${escapeHtml(current.name)}" placeholder="My Telegram"></label>
        </div>
        <p class="help" id="typeHelp"></p>
        <div id="typeFields"></div>
        <label class="switch field"><input type="checkbox" name="enabled" ${current.enabled ? "checked" : ""}><span>Turned on</span></label>
        <label class="switch field"><input type="checkbox" name="is_default" ${current.is_default ? "checked" : ""}><span>Default: gets SMS that no rule matches</span></label>
        <label class="switch field"><input type="checkbox" name="alerts" ${current.alerts ? "checked" : ""}><span>Tell me here when the phone goes offline or comes back</span></label>
      </div>
      <div class="modal-foot">
        <span class="inline-status" id="channelStatus" role="status"></span>
        <button class="btn" type="button" id="channelTest">Send test</button>
        <button class="btn primary" type="submit">${channel ? "Save channel" : "Add channel"}</button>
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
      const placeholder = f.secret && saved.includes(f.key) ? "Saved. Leave blank to keep it" : f.placeholder || "";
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
    // X and Cancel are formmethod="dialog" submissions: let the dialog close instead of saving.
    if (event.submitter && event.submitter.formMethod === "dialog") return;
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

export function ruleModal(rule = null) {
  const modal = $("#modal");
  const r = rule || { name: "", enabled: true, match_sender: "", match_body: "", match_device: "", otp_only: false, action: "forward", channel_ids: [] };
  const deviceNames = state.devices.map((d) => d.device_name);
  modal.innerHTML = `
    <form id="ruleForm">
      <div class="modal-head"><h2>${rule ? "Edit rule" : "Add a rule"}</h2><button class="icon-btn" value="cancel" formmethod="dialog" formnovalidate aria-label="Close">${icon("x", "i")}</button></div>
      <div class="modal-body">
        <label class="field"><span>Name</span><input class="input" name="name" required maxlength="80" value="${escapeHtml(r.name)}" placeholder="Bank codes to Telegram"></label>
        <p class="help">Every condition you fill in must match. Separate alternatives with commas, or wrap a pattern in /slashes/ to use a regular expression.</p>
        <label class="field"><span>Sender contains</span><input class="input" name="match_sender" maxlength="500" value="${escapeHtml(r.match_sender)}" placeholder="HDFC, Chase, +1555"></label>
        <label class="field"><span>Text contains</span><input class="input" name="match_body" maxlength="500" value="${escapeHtml(r.match_body)}" placeholder="debited, /order #\\d+/"></label>
        <label class="field"${multiPhone() || r.match_device ? "" : " hidden"}><span>Phone</span><select class="select" name="match_device"><option value="">Any phone</option>${
          [...new Set([...deviceNames, r.match_device].filter(Boolean))].map((n) => `<option value="${escapeHtml(n)}" ${n === r.match_device ? "selected" : ""}>${escapeHtml(n)}</option>`).join("")
        }</select></label>
        <label class="switch field"><input type="checkbox" name="otp_only" ${r.otp_only ? "checked" : ""}><span>Only SMS with a verification code</span></label>
        <div class="field"><span>Then</span>
          <div class="radio-row">
            <label><input type="radio" name="action" value="forward" ${r.action === "forward" ? "checked" : ""}>Send to channels</label>
            <label><input type="radio" name="action" value="drop" ${r.action === "drop" ? "checked" : ""}>Keep in the inbox only</label>
          </div>
        </div>
        <div class="field" id="ruleChannels"><span>Channels</span>
          <div class="check-list">${state.channels.map((c) => `
            <label><input type="checkbox" name="channel" value="${escapeHtml(c.id)}" ${r.channel_ids.includes(String(c.id)) ? "checked" : ""} ${c.builtin && !c.enabled ? "disabled" : ""}>${escapeHtml(c.name)}${c.enabled ? "" : ' <span class="faint">(off)</span>'}</label>`).join("")}
          </div>
        </div>
        <div class="field" id="ruleEmailGroups"><span>Email groups</span>
          <p class="help">Only applies when this rule sends to an Email channel. Leave a role empty to use the channel's own recipients.</p>
          ${state.contactGroups.length ? [["To", "to_group", r.email_to_group_ids], ["Cc", "cc_group", r.email_cc_group_ids], ["Bcc", "bcc_group", r.email_bcc_group_ids]].map(([label, name, selected]) => `
          <div class="role-row">
            <span class="faint">${label}</span>
            <div class="check-list">${state.contactGroups.map((g) => `
              <label><input type="checkbox" name="${name}" value="${g.id}" ${(selected || []).map(String).includes(String(g.id)) ? "checked" : ""}>${escapeHtml(g.name)} <span class="faint">(${g.member_count})</span></label>`).join("")}
            </div>
          </div>`).join("") : '<p class="help">No groups yet — create them on the Contacts page.</p>'}
        </div>
        <label class="switch field"><input type="checkbox" name="enabled" ${r.enabled ? "checked" : ""}><span>Rule is on</span></label>
      </div>
      <div class="modal-foot"><span class="inline-status" id="ruleStatus" role="status"></span><button class="btn" value="cancel" formmethod="dialog" formnovalidate>Cancel</button><button class="btn primary" type="submit">${rule ? "Save rule" : "Add rule"}</button></div>
    </form>`;
  const form = $("#ruleForm");
  const toggleAction = () => {
    const drop = form.elements.action.value === "drop";
    $("#ruleChannels").hidden = drop;
    $("#ruleEmailGroups").hidden = drop;
  };
  toggleAction();
  for (const radio of form.elements.action) radio.addEventListener("change", toggleAction);
  form.addEventListener("submit", async (event) => {
    // X and Cancel are formmethod="dialog" submissions: let the dialog close instead of saving.
    if (event.submitter && event.submitter.formMethod === "dialog") return;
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
      email_to_group_ids: $$('input[name="to_group"]:checked', form).map((i) => Number(i.value)),
      email_cc_group_ids: $$('input[name="cc_group"]:checked', form).map((i) => Number(i.value)),
      email_bcc_group_ids: $$('input[name="bcc_group"]:checked', form).map((i) => Number(i.value)),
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
    const code = result.otp ? ` It holds the code <b>${escapeHtml(result.otp)}</b>.` : "";
    const ruleText = result.rule ? `Rule <b>${escapeHtml(result.rule.name)}</b> catches it` : "No rule catches it, so it goes to your defaults";
    // Who each email channel would actually receive it under the rule's group overrides — the
    // channels' own recipients only appear where the rule does not replace them.
    const rec = (result.email_recipients || []).filter((e) => [e.to, e.cc, e.bcc].some(Boolean));
    const recipientNote = rec.map((e) => {
      const bits = [["To", e.to], ["Cc", e.cc], ["Bcc", e.bcc]].filter(([, v]) => v)
        .map(([k, v]) => `${k}: ${escapeHtml(v)}`);
      const prefix = rec.length > 1 ? `${escapeHtml(e.channel)} ` : "";
      return ` <span class="faint">· ${prefix}${bits.join(" ")}</span>`;
    }).join("");
    let route;
    if (result.rule?.action === "drop") route = `${ruleText} and keeps it in the inbox only.`;
    else if (!result.channels.length) route = `${ruleText}, but no channel that's turned on would get it. It's still saved to your inbox.`;
    else route = `${ruleText}: sent to ${listJoin(result.channels.map((c) => `<b>${escapeHtml(c)}</b>`))}${recipientNote}.`;
    const by = result.category_source === "rule" ? "one of your sorting rules"
      : result.category_source === "manual" ? "a category you set by hand"
      : "the relay's own patterns";
    const meta = CATEGORY_META[result.category] || CATEGORY_META.other;
    out.innerHTML = `<span class="try-line">${icon("route")}${route}${code}</span>` +
      `<span class="try-line">${icon(meta.icon)}Sorted as <b>${escapeHtml(result.category_label)}</b>, decided by ${by}.</span>`;
    lastPreview = result;
    highlightRoute(result);
  } catch (error) { out.textContent = error.message; }
});

// The rules page index jumps to a section; scroll-margin-top on the targets keeps the sticky
// index from covering what you jumped to.
for (const button of $$(".rules-index [data-section]")) {
  button.addEventListener("click", () =>
    document.getElementById(button.dataset.section)?.scrollIntoView({ behavior: "smooth", block: "start" }));
}
