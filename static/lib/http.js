import { escapeHtml } from "./format.js?v=12";
import { $, $$, icon } from "./dom.js?v=12";
import { showLogin } from "./auth.js?v=12";

export const API = "/dashboard/api";

export function errorMessage(detail, fallback) {
  if (!detail) return fallback;
  if (typeof detail === "string") return detail;
  if (Array.isArray(detail)) return detail.map((d) => `${(d.loc || []).slice(-1)[0] ?? ""}: ${d.msg}`).join("; ");
  return detail.message || fallback;
}

export class AuthRequired extends Error {}

export async function api(path, { method = "GET", body } = {}) {
  const headers = { "X-SMS-Relay": "1" };
  if (body !== undefined) headers["Content-Type"] = "application/json";
  const response = await fetch(`${API}${path}`, {
    method, headers, credentials: "same-origin", body: body === undefined ? undefined : JSON.stringify(body),
  });
  let data = null;
  try { data = await response.json(); } catch { /* empty body */ }
  if (response.status === 401) {
    showLogin(data?.detail);
    throw new AuthRequired("Sign-in required");
  }
  if (!response.ok) {
    const error = new Error(errorMessage(data?.detail ?? data?.message, `Request failed (${response.status})`));
    error.status = response.status;
    error.data = data;
    throw error;
  }
  return data;
}

export function toast(text, { title, action, tone, timeout = 5000 } = {}) {
  const node = document.createElement("div");
  node.className = `toast${tone === "error" ? " error" : ""}`;
  node.setAttribute("role", tone === "error" ? "alert" : "status");
  node.innerHTML = `<div class="toast-text">${title ? `<strong>${escapeHtml(title)}</strong>` : ""}${escapeHtml(text)}</div>`;
  if (action) {
    const button = document.createElement("button");
    button.type = "button";
    button.textContent = action.label;
    button.addEventListener("click", () => { action.run(); node.remove(); });
    node.appendChild(button);
  }
  const close = document.createElement("button");
  close.type = "button";
  close.setAttribute("aria-label", "Dismiss");
  close.innerHTML = icon("x");
  close.addEventListener("click", () => node.remove());
  node.appendChild(close);
  $("#toasts").appendChild(node);
  setTimeout(() => node.remove(), timeout);
}

export const toastError = (error) => { if (!(error instanceof AuthRequired)) toast(error.message, { tone: "error" }); };

export async function copyText(text, label = "Copied") {
  try {
    await navigator.clipboard.writeText(text);
    toast(`${label}: ${text}`, { timeout: 2500 });
    return true;
  } catch {
    toast("This browser blocked clipboard access. Select the text and copy it instead.", { tone: "error" });
    return false;
  }
}

export const webhookUrl = () => `${location.origin}/api/sms`;

// Chrome routes Esc through the form rather than the dialog, and every modal's submit handler
// prevents the default — so the dialog has to be closed by hand.
