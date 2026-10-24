import { escapeHtml } from "./format.js?v=12";
import { $, $$ } from "./dom.js?v=12";
import { state } from "./state.js?v=12";

export function showLogin(detail) {
  const options = typeof detail === "object" && detail ? detail : {};
  $("#login").hidden = false;
  const adminLogin = options.admin_login !== false;
  $("#loginFields").hidden = !adminLogin;
  $("#loginReload").hidden = !options.access_sso;
  $("#loginText").textContent = options.access_sso && adminLogin
    ? "Your Cloudflare Access session has expired. Reload to sign in again, or use the admin token."
    : options.access_sso
      ? "Your Cloudflare Access session has expired. Reload the page to sign in again."
      : "Enter the admin token to open the dashboard.";
  if (adminLogin) setTimeout(() => $("#loginToken").focus(), 50);
}

export function renderIdentity() {
  const me = state.me;
  if (!me) return;
  const labels = {
    "local": "Signed in from your local network",
    "cloudflare-access": "Signed in with Cloudflare Access",
    "admin-token": "Signed in with the admin token",
    "admin-session": "Signed in with the admin token",
  };
  const name = me.method === "local" ? "Local network" : me.user;
  const initial = (name.replace(/[^\p{L}\p{N}]/gu, "")[0] || "?").toUpperCase();
  $("#identity").innerHTML = `<span class="avatar" aria-hidden="true">${escapeHtml(initial)}</span><span class="who">${escapeHtml(name)}</span>`;
  $("#identity").title = labels[me.method] || "";
  $("#logoutBtn").hidden = !me.can_logout;
}
