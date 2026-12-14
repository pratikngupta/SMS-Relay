import { escapeHtml } from "../lib/format.js?v=16";
import { $, $$, icon } from "../lib/dom.js?v=16";
import { api, toast, toastError } from "../lib/http.js?v=16";
import { confirmDialog } from "../lib/modal.js?v=16";
import { state } from "../lib/state.js?v=16";

// Email contacts and the groups rules can send them to. Everything on this screen is
// admin data: every interpolated value goes through escapeHtml(), and deletes confirm
// first because a group's members keep living in the other groups that reference them.

export async function loadContacts() {
  try {
    const [contacts, groups] = await Promise.all([api("/contacts"), api("/contact-groups")]);
    state.contacts = contacts;
    state.contactGroups = groups;
    renderContacts();
    renderGroups();
  } catch (error) { toastError(error); }
}

function renderContacts() {
  $("#contactList").innerHTML = state.contacts.map((c) => `
    <li class="contact-row" data-id="${c.id}">
      <div class="contact-id">
        <strong>${escapeHtml(c.name)}</strong>
        <span class="faint">${escapeHtml(c.email)}</span>
      </div>
      <div class="row-tools">
        <button class="icon-btn" data-edit-contact type="button" aria-label="Edit ${escapeHtml(c.name)}">${icon("edit")}</button>
        <button class="icon-btn danger" data-delete-contact type="button" aria-label="Delete ${escapeHtml(c.name)}">${icon("trash")}</button>
      </div>
    </li>`).join("") || '<li class="faint">No contacts yet. Add the email addresses your rules should send to.</li>';
}

function renderGroups() {
  $("#groupList").innerHTML = state.contactGroups.map((g) => `
    <li class="contact-row" data-id="${g.id}">
      <div class="contact-id">
        <strong>${escapeHtml(g.name)}</strong>
        <span class="faint">${g.member_count} ${g.member_count === 1 ? "contact" : "contacts"}</span>
      </div>
      <div class="row-tools">
        <button class="icon-btn" data-edit-group type="button" aria-label="Edit ${escapeHtml(g.name)}">${icon("edit")}</button>
        <button class="icon-btn danger" data-delete-group type="button" aria-label="Delete ${escapeHtml(g.name)}">${icon("trash")}</button>
      </div>
    </li>`).join("") || '<li class="faint">No groups yet. A group bundles contacts so a rule can send to all of them at once.</li>';
}

$("#contactList").addEventListener("click", async (event) => {
  const target = event.target.closest("button");
  if (!target) return;
  const row = target.closest("li[data-id]");
  const contact = state.contacts.find((c) => c.id === Number(row.dataset.id));
  try {
    if (target.hasAttribute("data-edit-contact")) return contactModal(contact);
    if (target.hasAttribute("data-delete-contact")) {
      if (!(await confirmDialog(`Delete ${contact.name}?`, "Groups containing this contact will lose it."))) return;
      await api(`/contacts/${contact.id}`, { method: "DELETE" });
      toast("Contact deleted", { timeout: 2500 });
      loadContacts();
    }
  } catch (error) { toastError(error); }
});

$("#groupList").addEventListener("click", async (event) => {
  const target = event.target.closest("button");
  if (!target) return;
  const row = target.closest("li[data-id]");
  const group = state.contactGroups.find((g) => g.id === Number(row.dataset.id));
  try {
    if (target.hasAttribute("data-edit-group")) return groupModal(group);
    if (target.hasAttribute("data-delete-group")) {
      if (!(await confirmDialog(`Delete ${group.name}?`, "Rules using it will fall back to the channel's own recipients."))) return;
      await api(`/contact-groups/${group.id}`, { method: "DELETE" });
      toast("Group deleted", { timeout: 2500 });
      loadContacts();
    }
  } catch (error) { toastError(error); }
});

export function contactModal(contact = null) {
  const modal = $("#modal");
  modal.innerHTML = `
    <form id="contactForm">
      <div class="modal-head"><h2>${contact ? "Edit contact" : "Add a contact"}</h2><button class="icon-btn" value="cancel" formmethod="dialog" formnovalidate aria-label="Close">${icon("x", "i")}</button></div>
      <div class="modal-body">
        <label class="field"><span>Name</span><input class="input" name="name" required maxlength="64" value="${escapeHtml(contact?.name || "")}" placeholder="Ada"></label>
        <label class="field"><span>Email</span><input class="input" name="email" type="email" required maxlength="254" value="${escapeHtml(contact?.email || "")}" placeholder="ada@example.com"></label>
      </div>
      <div class="modal-foot"><span class="inline-status" id="contactStatus" role="status"></span><button class="btn" value="cancel" formmethod="dialog" formnovalidate>Cancel</button><button class="btn primary" type="submit">${contact ? "Save contact" : "Add contact"}</button></div>
    </form>`;
  const form = $("#contactForm");
  form.addEventListener("submit", async (event) => {
    // X and Cancel are formmethod="dialog" submissions: let the dialog close instead of saving.
    if (event.submitter && event.submitter.formMethod === "dialog") return;
    event.preventDefault();
    try {
      await api(contact ? `/contacts/${contact.id}` : "/contacts", {
        method: contact ? "PUT" : "POST",
        body: { name: form.elements.name.value.trim(), email: form.elements.email.value.trim() },
      });
      modal.close();
      loadContacts();
      toast(contact ? "Contact saved" : "Contact added", { timeout: 2500 });
    } catch (error) {
      $("#contactStatus").className = "inline-status err";
      $("#contactStatus").textContent = error.message;
    }
  });
  modal.showModal();
}

export function groupModal(group = null) {
  const modal = $("#modal");
  const memberIds = new Set((group?.members || []).map((m) => m.id));
  modal.innerHTML = `
    <form id="groupForm">
      <div class="modal-head"><h2>${group ? "Edit group" : "New group"}</h2><button class="icon-btn" value="cancel" formmethod="dialog" formnovalidate aria-label="Close">${icon("x", "i")}</button></div>
      <div class="modal-body">
        <label class="field"><span>Name</span><input class="input" name="name" required maxlength="80" value="${escapeHtml(group?.name || "")}" placeholder="Family"></label>
        <div class="field"><span>Members</span>
          ${state.contacts.length ? `<div class="check-list">${state.contacts.map((c) => `
            <label><input type="checkbox" name="member" value="${c.id}" ${memberIds.has(c.id) ? "checked" : ""}>${escapeHtml(c.name)} <span class="faint">${escapeHtml(c.email)}</span></label>`).join("")}</div>`
            : '<p class="help">No contacts yet — add contacts below first, then come back to build groups.</p>'}
        </div>
      </div>
      <div class="modal-foot"><span class="inline-status" id="groupStatus" role="status"></span><button class="btn" value="cancel" formmethod="dialog" formnovalidate>Cancel</button><button class="btn primary" type="submit">${group ? "Save group" : "Add group"}</button></div>
    </form>`;
  const form = $("#groupForm");
  form.addEventListener("submit", async (event) => {
    // X and Cancel are formmethod="dialog" submissions: let the dialog close instead of saving.
    if (event.submitter && event.submitter.formMethod === "dialog") return;
    event.preventDefault();
    try {
      await api(group ? `/contact-groups/${group.id}` : "/contact-groups", {
        method: group ? "PUT" : "POST",
        body: {
          name: form.elements.name.value.trim(),
          member_ids: $$('input[name="member"]:checked', form).map((input) => Number(input.value)),
        },
      });
      modal.close();
      loadContacts();
      toast(group ? "Group saved" : "Group added", { timeout: 2500 });
    } catch (error) {
      $("#groupStatus").className = "inline-status err";
      $("#groupStatus").textContent = error.message;
    }
  });
  modal.showModal();
}

$("#addContact").addEventListener("click", () => contactModal());
$("#addGroup").addEventListener("click", () => groupModal());
