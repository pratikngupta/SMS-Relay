import { $, $$ } from "../lib/dom.js?v=16";
import { storage } from "../lib/util.js?v=16";
import { api, copyText, toastError, webhookUrl } from "../lib/http.js?v=16";
import { state } from "../lib/state.js?v=16";
import { loadForwarding } from "./routing.js?v=16";

$("#webhookUrl").value = webhookUrl();

$("#copyWebhook").addEventListener("click", () => copyText(webhookUrl(), "Webhook URL copied"));
for (const button of $$(".settings-index [data-section]")) {
  button.addEventListener("click", () => document.getElementById(button.dataset.section).scrollIntoView({ behavior: "smooth", block: "start" }));
}

export async function loadSettings() {
  try {
    state.settings = await api("/settings");
    const form = $("#settingsForm");
    for (const [name, value] of Object.entries(state.settings)) {
      const field = form.elements[name];
      if (!field || field.dataset?.secret) continue;
      if (field.type === "checkbox") field.checked = Boolean(value);
      else field.value = value ?? "";
    }
    for (const field of $$("[data-secret]", form)) {
      field.value = "";
      field.placeholder = state.settings[field.dataset.secret] ? "Saved. Leave blank to keep it" : "Not set";
    }
    const sso = state.settings.cf_access_sso_enabled;
    $("#ssoNote").className = `note${sso ? " ok" : ""}`;
    $("#ssoNote").textContent = sso
      ? "Cloudflare Access sign-in is on. Signing in at Cloudflare is all you need."
      : "Set both to sign in once at Cloudflare, with no second password here.";
  } catch (error) { toastError(error); }
}

$("#settingsForm").addEventListener("submit", async (event) => {
  event.preventDefault();
  const form = event.currentTarget;
  const status = $("#saveStatus");
  const data = Object.fromEntries(new FormData(form));
  for (const name of ["port", "smtp_port", "rate_limit_per_minute", "retention_days", "log_retention_days", "offline_after_minutes"]) data[name] = Number(data[name]);
  for (const name of ["smtp_use_tls", "allow_tunnel_dashboard", "notify_device_offline", "allow_lan_outbound"]) data[name] = form.elements[name].checked;
  status.className = "inline-status"; status.textContent = "Saving…";
  try {
    await api("/settings", { method: "PUT", body: data });
    status.className = "inline-status ok"; status.textContent = "Settings saved";
    loadSettings();
    if (state.channels.length) loadForwarding();
  } catch (error) {
    status.className = "inline-status err"; status.textContent = error.message;
  }
  setTimeout(() => { status.textContent = ""; }, 4000);
});

$("#testEmailBtn").addEventListener("click", async () => {
  const form = $("#settingsForm");
  const button = $("#testEmailBtn");
  const status = $("#testEmailStatus");
  button.disabled = true;
  status.className = "inline-status"; status.textContent = "Sending…";
  try {
    const result = await api("/email/test", {
      method: "POST",
      body: {
        forwarding_email: form.elements.forwarding_email.value.trim(),
        smtp_host: form.elements.smtp_host.value.trim(),
        smtp_port: Number(form.elements.smtp_port.value) || undefined,
        smtp_username: form.elements.smtp_username.value.trim(),
        smtp_password: form.elements.smtp_password.value,
        smtp_from: form.elements.smtp_from.value.trim(),
        smtp_use_tls: form.elements.smtp_use_tls.checked,
      },
    });
    status.className = "inline-status ok"; status.textContent = result.message;
  } catch (error) {
    status.className = "inline-status err"; status.textContent = error.data?.message || error.message;
  } finally { button.disabled = false; }
});

export function renderNotifyState() {
  const supported = "Notification" in window;
  const enabled = storage("smsRelayNotify") === "1" && supported && Notification.permission === "granted";
  $("#notifyBtn").querySelector("span").textContent = enabled ? "Turn off" : "Turn on";
  let status = "";
  if (!supported) status = "This browser doesn't support notifications.";
  else if (Notification.permission === "denied") status = "Notifications are blocked in this browser's site settings.";
  else if (enabled) status = "On. You'll get a notification when this tab is in the background.";
  $("#notifyStatus").textContent = status;
}

$("#notifyBtn").addEventListener("click", async () => {
  if (!("Notification" in window)) return;
  if (storage("smsRelayNotify") === "1") storage("smsRelayNotify", null);
  else if ((await Notification.requestPermission()) === "granted") storage("smsRelayNotify", "1");
  renderNotifyState();
});

export function desktopNotify(m) {
  if (!document.hidden || storage("smsRelayNotify") !== "1" || !("Notification" in window) || Notification.permission !== "granted") return;
  try {
    const n = new Notification(m.otp_code ? `Code ${m.otp_code} from ${m.sender}` : `SMS from ${m.sender}`, { body: m.message.slice(0, 180), tag: `sms-${m.id}`, icon: "/static/icons/icon-192.png" });
    n.onclick = () => { window.focus(); n.close(); };
  } catch { /* some platforms only allow notifications from a service worker */ }
}
