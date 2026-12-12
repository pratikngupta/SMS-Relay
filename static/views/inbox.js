import { clockFmt, dayFmt, escapeHtml, fullTime, listJoin, timeTag } from "../lib/format.js?v=14";
import { $, $$, icon } from "../lib/dom.js?v=14";
import { debounce } from "../lib/util.js?v=14";
import { API, api, copyText, toast, toastError } from "../lib/http.js?v=14";
import { confirmDialog } from "../lib/modal.js?v=14";
import { PAGE_SIZE, multiPhone, state } from "../lib/state.js?v=14";
import { loadStats } from "../lib/stats.js?v=14";
import { CATEGORY_KEYS, CATEGORY_META, categoryLabel, loadCategories } from "../lib/categories.js?v=14";

export function messageQuery(extra = {}) {
  const params = new URLSearchParams();
  if (state.q) params.set("q", state.q);
  if (state.device) params.set("device", state.device);
  if (state.selectedSender) params.set("sender", state.selectedSender);
  if (state.unreadOnly) params.set("unread", "true");
  if (state.category) params.set("category", state.category);
  for (const [k, v] of Object.entries(extra)) params.set(k, v);
  return params.toString();
}

export async function loadConversations() {
  try {
    const params = new URLSearchParams();
    if (state.device) params.set("device", state.device);
    if (state.q) params.set("q", state.q);
    state.conversations = await api(`/conversations?${params}`);
    renderConversations();
  } catch (error) { toastError(error); }
}

export function renderConversations() {
  const list = $("#convList");
  let convs = state.conversations;
  if (state.unreadOnly) convs = convs.filter((c) => c.unread > 0);
  const totalUnread = state.conversations.reduce((sum, c) => sum + c.unread, 0);
  const totalCount = state.conversations.reduce((sum, c) => sum + c.count, 0);
  const allItem = `
    <button class="conv all ${totalUnread ? "unread" : ""} ${state.selectedSender === null ? "active" : ""}" data-sender="">
      <span class="conv-name">All messages</span>
      <span class="conv-time">${totalUnread ? `${totalUnread} unread` : ""}</span>
      <span class="conv-snippet">${totalCount.toLocaleString()} ${totalCount === 1 ? "message" : "messages"}${state.device ? ` from ${escapeHtml(state.device)}` : ""}</span>
    </button>`;
  const items = convs.map((c) => {
    const snippet = c.last_otp ? `Code <span class="code-inline">${escapeHtml(c.last_otp)}</span>` : escapeHtml(c.last_message);
    return `
      <button class="conv ${c.unread ? "unread" : ""} ${state.selectedSender === c.sender ? "active" : ""}" data-sender="${escapeHtml(c.sender)}">
        <span class="conv-name">${escapeHtml(c.sender)}${c.unread ? `<span class="sr-only">, ${c.unread} unread</span>` : ""}</span>
        <span class="conv-time">${timeTag(c.last_received_ts)}</span>
        <span class="conv-snippet">${snippet}</span>
      </button>`;
  }).join("");
  const filtered = state.q || state.device || state.unreadOnly;
  const empty = !convs.length
    ? `<div class="empty"><strong>${filtered ? "No matches" : "Nothing here yet"}</strong>${filtered ? "Try a different search or filter." : "SMS from your phone will land here the moment they arrive."}</div>`
    : "";
  list.innerHTML = allItem + items + empty;
}

$("#convList").addEventListener("click", (event) => {
  const item = event.target.closest(".conv");
  if (!item) return;
  state.selectedSender = item.dataset.sender || null;
  $("#inbox").classList.add("thread-open");
  if (window.matchMedia("(max-width: 760px)").matches) $("#inbox").scrollIntoView({ block: "start" });
  renderConversations();
  loadMessages();
});

$("#threadBack").addEventListener("click", () => $("#inbox").classList.remove("thread-open"));

export async function loadMessages({ append = false } = {}) {
  try {
    const before = append && state.messages.length ? { before_id: state.messages[state.messages.length - 1].id } : {};
    const page = await api(`/messages?${messageQuery({ limit: PAGE_SIZE, ...before })}`);
    state.messages = append ? state.messages.concat(page) : page;
    state.hasMore = page.length === PAGE_SIZE;
    renderThread();
    scheduleMarkRead();
  } catch (error) { toastError(error); }
}

export function deliveryTrail(deliveries) {
  // Deliveries arrive oldest first, so grouping by channel keeps each channel's history in order.
  const byChannel = new Map();
  for (const d of deliveries || []) {
    const history = byChannel.get(d.channel);
    if (history) history.push(d);
    else byChannel.set(d.channel, [d]);
  }
  const lines = [];
  const sent = [];
  const failed = [];
  for (const [channel, history] of byChannel) {
    if (history[history.length - 1].status === "sent") sent.push(escapeHtml(channel));
    else failed.push(history[history.length - 1]);
  }
  if (sent.length) lines.push(`<span class="sent">${icon("check")}Sent to ${listJoin(sent)}</span>`);
  for (const d of failed) {
    lines.push(`<span class="failed" title="${escapeHtml(d.error || "Delivery failed")}">${icon("x")}Couldn't reach ${escapeHtml(d.channel)}</span>`);
  }
  // A channel that tried more than once hides its earlier attempts behind a summary; the
  // collapsed line already tells the whole story when there was only one try.
  for (const [channel, history] of byChannel) {
    if (history.length < 2) continue;
    const rows = [...history].reverse().map((d) => {
      // A successful attempt has no error, so the dash only belongs when there is one to show.
      const detail = d.error ? ` — ${escapeHtml(d.error)}` : "";
      return `<li><b>${escapeHtml(channel)}</b> ${escapeHtml(d.status)}${detail} <span class="attempt-time">${timeTag(new Date(d.created_at).getTime() / 1000)}</span></li>`;
    }).join("");
    lines.push(`<details class="attempts"><summary>${history.length} attempts</summary><ul>${rows}</ul></details>`);
  }
  // A div, not a span: the expander is flow content and cannot sit inside phrasing content.
  return lines.length ? `<div class="trail">${lines.join("")}</div>` : "";
}

export function categoryStamp(m) {
  const meta = CATEGORY_META[m.category] || CATEGORY_META.other;
  const byHand = m.category_source === "manual" ? ' <span class="faint">by you</span>' : "";
  return `<button class="cat-stamp ${meta.tone}" type="button" data-category-set="${m.id}" title="Change how this message is sorted">${icon(meta.icon)}${escapeHtml(meta.label)}${byHand}</button>`;
}

export function messageHtml(m) {
  const showSender = state.selectedSender === null;
  const date = new Date(m.received_ts * 1000);
  return `
    <article class="letter${m.is_read ? "" : " unread"}" data-id="${m.id}" data-ts="${m.received_ts}">
      <div class="when">
        ${m.is_read ? "" : '<span class="sr-only">Unread message</span>'}
        <b title="${escapeHtml(fullTime(m.received_ts))}">${escapeHtml(clockFmt.format(date))}</b>
      </div>
      <div>
        <div class="letter-top">
          ${showSender ? `<button class="letter-from" data-open-sender="${escapeHtml(m.sender)}" type="button">${escapeHtml(m.sender)}</button>` : ""}
          ${categoryStamp(m)}
        </div>
        ${m.otp_code ? `<button class="otp" type="button" data-copy="${escapeHtml(m.otp_code)}" aria-label="Copy code ${escapeHtml(m.otp_code)}"><span class="digits">${escapeHtml(m.otp_code)}</span><span class="hint">${icon("copy")}Copy</span></button>` : ""}
        <div class="letter-body">${escapeHtml(m.message)}</div>
        <div class="letter-trail">
          ${deliveryTrail(m.deliveries)}
          ${multiPhone() && m.device_name ? `<span>${icon("phone")}${escapeHtml(m.device_name)}</span>` : ""}
        </div>
      </div>
      <div class="letter-actions">
        <button class="icon-btn" data-action="${m.is_read ? "unread" : "read"}" type="button" title="Mark as ${m.is_read ? "unread" : "read"}" aria-label="Mark as ${m.is_read ? "unread" : "read"}">${icon(m.is_read ? "mail" : "envelope-open", "i")}</button>
        <button class="icon-btn" data-action="resend" type="button" title="Send again" aria-label="Send again">${icon("resend", "i")}</button>
        <button class="icon-btn" data-action="copy" type="button" title="Copy text" aria-label="Copy text">${icon("copy", "i")}</button>
        <button class="icon-btn danger" data-action="delete" type="button" title="Delete" aria-label="Delete message">${icon("trash", "i")}</button>
      </div>
    </article>`;
}

export function renderThread() {
  const conv = state.conversations.find((c) => c.sender === state.selectedSender);
  $("#threadTitle").textContent = state.selectedSender ?? "All messages";
  const filters = [state.device && `from ${state.device}`, state.q && `matching “${state.q}”`, state.unreadOnly && "unread only", state.category && `sorted as ${categoryLabel(state.category)}`].filter(Boolean);
  const count = conv ? `${conv.count} ${conv.count === 1 ? "message" : "messages"}` : "";
  $("#threadSub").textContent = [count, ...filters].filter(Boolean).join(", ");
  $("#deleteConversation").hidden = state.selectedSender === null;
  $("#exportCsv").href = `${API}/messages/export.csv?${messageQuery()}`;

  const thread = $("#thread");
  if (!state.messages.length) {
    thread.innerHTML = `<div class="empty"><strong>Nothing to show</strong>${state.unreadOnly ? "You've read everything." : "No messages match these filters."}</div>`;
    return;
  }
  // One divider per calendar day, printed before that day's first letter: the date belongs to
  // the group, not to every letter in it.
  let currentDay = null;
  const letters = state.messages.map((m) => {
    const day = dayFmt.format(new Date(m.received_ts * 1000));
    const divider = day === currentDay ? "" : `<div class="day-divider"><span>${escapeHtml(day)}</span></div>`;
    currentDay = day;
    return divider + messageHtml(m);
  });
  thread.innerHTML = letters.join("") +
    (state.hasMore ? '<div class="load-more"><button class="btn" id="loadMore" type="button">Show older messages</button></div>' : "");
}

$("#thread").addEventListener("click", async (event) => {
  const copy = event.target.closest("[data-copy]");
  if (copy) return copyText(copy.dataset.copy, "Code copied");
  const senderLink = event.target.closest("[data-open-sender]");
  if (senderLink) {
    state.selectedSender = senderLink.dataset.openSender;
    renderConversations();
    return loadMessages();
  }
  if (event.target.closest("#loadMore")) return loadMessages({ append: true });
  const stamp = event.target.closest("[data-category-set]");
  if (stamp) {
    const message = state.messages.find((m) => m.id === Number(stamp.dataset.categorySet));
    if (message) categoryModal(message);
    return;
  }
  const button = event.target.closest("[data-action]");
  if (!button) return;
  const id = Number(button.closest(".letter").dataset.id);
  const message = state.messages.find((m) => m.id === id);
  const action = button.dataset.action;
  try {
    if (action === "copy") return copyText(message.message, "Message copied");
    if (action === "resend") {
      await api(`/messages/${id}/resend`, { method: "POST" });
      return toast("Sending again to its channels", { timeout: 3000 });
    }
    if (action === "delete" && !(await confirmDialog("Delete this message?", "It will be permanently removed from your inbox."))) return;
    await api("/messages/bulk", { method: "POST", body: { action, ids: [id] } });
    if (action === "delete") state.messages = state.messages.filter((m) => m.id !== id);
    else message.is_read = action === "read";
    renderThread();
    refreshCounts();
  } catch (error) { toastError(error); }
});

export function categoryModal(message) {
  const modal = $("#modal");
  const current = CATEGORY_KEYS.includes(message.category) ? message.category : "other";
  modal.innerHTML = `
    <form id="categoryForm">
      <div class="modal-head"><h2>Sort this message</h2><button class="icon-btn" value="cancel" formmethod="dialog" formnovalidate aria-label="Close">${icon("x", "i")}</button></div>
      <div class="modal-body">
        <p class="help">What this is, as far as you know it. A category you set here is never changed by a rule.</p>
        <div class="radio-row">${CATEGORY_KEYS.map((key) => `
          <label><input type="radio" name="category" value="${key}" ${key === current ? "checked" : ""}>${escapeHtml(CATEGORY_META[key].label)}</label>`).join("")}
        </div>
      </div>
      <div class="modal-foot"><span class="inline-status" id="categoryStatus" role="status"></span><button class="btn" value="cancel" formmethod="dialog" formnovalidate>Cancel</button><button class="btn primary" type="submit">Save category</button></div>
    </form>`;
  const form = $("#categoryForm");
  form.addEventListener("submit", async (event) => {
    // X and Cancel are formmethod="dialog" submissions: let the dialog close instead of saving.
    if (event.submitter && event.submitter.formMethod === "dialog") return;
    event.preventDefault();
    try {
      const updated = await api(`/messages/${message.id}/category`, { method: "POST", body: { category: form.elements.category.value } });
      message.category = updated.category;
      message.category_source = updated.category_source;
      modal.close();
      renderThread();
      loadCategories();
      toast(`Sorted as ${categoryLabel(updated.category)}`, { timeout: 2500 });
    } catch (error) {
      $("#categoryStatus").className = "inline-status err";
      $("#categoryStatus").textContent = error.message;
    }
  });
  modal.showModal();
}

// Opening a conversation marks its loaded unread messages as read ("All messages" never does)
export const scheduleMarkRead = debounce(async () => {
  if (document.hidden || state.view !== "inbox" || state.unreadOnly || state.selectedSender === null) return;
  if (window.matchMedia("(max-width: 760px)").matches && !$("#inbox").classList.contains("thread-open")) return;
  const ids = state.messages.filter((m) => !m.is_read).map((m) => m.id);
  if (!ids.length) return;
  try {
    await api("/messages/bulk", { method: "POST", body: { action: "read", ids } });
    for (const m of state.messages) if (ids.includes(m.id)) m.is_read = true;
    renderThread();
    refreshCounts();
  } catch (error) { toastError(error); }
}, 1500);

document.addEventListener("visibilitychange", () => { if (!document.hidden) scheduleMarkRead(); });

export const refreshCounts = debounce(() => { loadConversations(); loadStats(); loadCategories(); }, 300);

$("#markAllRead").addEventListener("click", async () => {
  try {
    const body = state.selectedSender ? { action: "read", sender: state.selectedSender } : { action: "read", all: true };
    const result = await api("/messages/bulk", { method: "POST", body });
    for (const m of state.messages) m.is_read = true;
    renderThread();
    refreshCounts();
    toast(`Marked ${result.updated} ${result.updated === 1 ? "message" : "messages"} as read`, { timeout: 2500 });
  } catch (error) { toastError(error); }
});

$("#deleteConversation").addEventListener("click", async () => {
  const sender = state.selectedSender;
  if (!sender || !(await confirmDialog(`Delete every message from ${sender}?`, "They will be permanently removed from your inbox."))) return;
  try {
    await api("/messages/bulk", { method: "POST", body: { action: "delete", sender } });
    state.selectedSender = null;
    $("#inbox").classList.remove("thread-open");
    refreshCounts();
    loadMessages();
  } catch (error) { toastError(error); }
});

export const onSearch = debounce(() => { loadConversations(); loadMessages(); }, 250);

$("#searchInput").addEventListener("input", (e) => { state.q = e.target.value.trim(); onSearch(); });

$("#deviceFilter").addEventListener("change", (e) => { state.device = e.target.value; loadConversations(); loadMessages(); });

$("#unreadOnly").addEventListener("change", (e) => { state.unreadOnly = e.target.checked; renderConversations(); loadMessages(); });

// ------------------------------------------------------------------ routing

$("#categoryChips").addEventListener("click", (event) => {
  const button = event.target.closest("[data-category]");
  if (!button) return;
  state.category = button.dataset.category || "";
  for (const b of $$("#categoryChips button")) b.classList.toggle("active", b === button);
  loadMessages();
});

// ------------------------------------------------------------------ keyboard shortcuts

// j/k move through the conversation list. Reusing the click keeps a keyboard walk identical
// to a mouse click: opening a thread, marking it read and loading messages all happen the same way.
export function handleInboxKey(event) {
  const items = $$(".conv");
  if (!items.length) return false;
  const current = items.findIndex((c) => c.classList.contains("active"));
  const step = event.key === "j" ? 1 : -1;
  const next = Math.min(items.length - 1, Math.max(0, (current < 0 ? 0 : current) + step));
  items[next].click();
  return true;
}
