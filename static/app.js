const state = { search: "" };
const $ = (selector) => document.querySelector(selector);
$("#webhookUrl").value = `${window.location.origin}/api/sms`;

$("#copyWebhook").addEventListener("click", async () => {
  await navigator.clipboard.writeText($("#webhookUrl").value);
  $("#copyWebhook").textContent = "Copied";
  setTimeout(() => { $("#copyWebhook").textContent = "Copy"; }, 1800);
});

async function loadMessages() {
  try {
    const query = state.search ? `?q=${encodeURIComponent(state.search)}` : "";
    const [response, healthResponse] = await Promise.all([fetch(`/api/messages${query}`), fetch("/api/health")]);
    if (!response.ok) throw new Error("Request failed");
    const messages = await response.json();
    const health = healthResponse.ok ? await healthResponse.json() : null;
    renderMessages(messages);
    renderHealth(health);
    const battery = health?.battery_level == null ? "No heartbeat" : `${health.battery_level}% battery`;
    $("#status").textContent = `Live · ${battery}`;
    $("#statusDot").classList.add("live");
  } catch {
    $("#status").textContent = "Connection paused";
    $("#statusDot").classList.remove("live");
  }
}

function renderHealth(health) {
  const hasHeartbeat = health?.battery_level != null;
  const isConnected = hasHeartbeat && health.signal_status === "Connected";
  $("#healthSummary").textContent = hasHeartbeat ? (isConnected ? "Device connected" : "Device has no signal") : "Waiting for heartbeat";
  $("#healthSummaryDetail").textContent = hasHeartbeat
    ? `${health.device_name} · ${health.network_connection_mode}`
    : "No device data has been received yet";
  $("#healthSummaryDot").classList.toggle("connected", isConnected);
  $("#healthSummaryDot").classList.toggle("degraded", hasHeartbeat && !isConnected);
  $("#healthDevice").textContent = hasHeartbeat ? `${health.device_name} · ${health.device_type}` : "Unknown";
  $("#healthStatus").textContent = hasHeartbeat ? health.signal_status : "Unknown";
  $("#healthBattery").textContent = hasHeartbeat ? `${health.battery_level}%` : "--";
  $("#healthNetwork").textContent = hasHeartbeat ? `${health.signal_status} · ${health.network_connection_mode}` : "Unknown";
  $("#healthLatency").textContent = hasHeartbeat ? `${health.latency_ms} ms` : "--";
  $("#healthTimestamp").textContent = hasHeartbeat
    ? new Date(health.timestamp).toLocaleString()
    : "No heartbeat received";
}

async function loadHealth() {
  try {
    const response = await fetch("/api/health");
    if (!response.ok) throw new Error("Request failed");
    renderHealth(await response.json());
  } catch {
    renderHealth(null);
  }
}

function renderMessages(messages) {
  $("#messageCount").textContent = messages.length;
  $("#messageList").innerHTML = messages.length ? messages.map((message) => `
    <article class="message"><div class="sender">${escapeHtml(message.sender)}</div>
    <div class="message-body">${escapeHtml(message.message)}</div>
    <div class="message-meta">
      <time class="timestamp">${escapeHtml(message.received_at)}</time>
      ${message.client_ip ? `<div class="client-ip">IP: ${escapeHtml(message.client_ip)}</div>` : ""}
    </div></article>`).join("") : '<p class="empty">No messages found.</p>';
}

async function loadSettings() {
  const response = await fetch("/api/settings");
  const settings = await response.json();
  const form = $("#settingsForm");
  Object.entries(settings).forEach(([name, value]) => {
    const field = form.elements[name];
    if (!field) return;
    if (field.type === "checkbox") field.checked = Boolean(value);
    else field.value = value ?? "";
  });
}

async function loadLogs() {
  try {
    const response = await fetch("/api/logs");
    if (!response.ok) throw new Error("Request failed");
    const logs = await response.json();
    $("#logCount").textContent = logs.length;
    $("#logList").innerHTML = logs.length ? logs.map((log) => `
      <article class="log-entry ${log.level.toLowerCase()}">
        <span class="log-level">${escapeHtml(log.level)}</span>
        <div><strong>${escapeHtml(log.event)}</strong><p>${escapeHtml(log.details)}</p></div>
        <time>${escapeHtml(log.created_at)}</time>
      </article>`).join("") : '<p class="empty">No logs yet.</p>';
  } catch {
    $("#logList").innerHTML = '<p class="empty">Logs are unavailable.</p>';
  }
}

$("#searchInput").addEventListener("input", (event) => { state.search = event.target.value.trim(); loadMessages(); });
document.querySelectorAll(".tab").forEach((tab) => tab.addEventListener("click", () => {
  document.querySelectorAll(".tab").forEach((item) => item.classList.toggle("active", item === tab));
  const inbox = tab.dataset.view === "inbox";
  const status = tab.dataset.view === "status";
  const logs = tab.dataset.view === "logs";
  $("#inboxView").hidden = !inbox; $("#statusView").hidden = !status; $("#logsView").hidden = !logs; $("#settingsView").hidden = inbox || status || logs;
  if (status) loadHealth();
  if (logs) loadLogs();
  if (!inbox && !status && !logs) loadSettings();
}));

$("#settingsForm").addEventListener("submit", async (event) => {
  event.preventDefault();
  const form = event.currentTarget;
  const data = Object.fromEntries(new FormData(form));
  data.port = Number(data.port);
  data.smtp_port = Number(data.smtp_port);
  data.rate_limit_per_minute = Number(data.rate_limit_per_minute || 60);
  data.smtp_use_tls = form.elements.smtp_use_tls ? form.elements.smtp_use_tls.checked : false;
  data.allow_tunnel_dashboard = form.elements.allow_tunnel_dashboard ? form.elements.allow_tunnel_dashboard.checked : false;
  if (!data.api_token) delete data.api_token;
  if (!data.admin_token) delete data.admin_token;
  if (!data.smtp_password) delete data.smtp_password;
  const response = await fetch("/api/settings", { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(data) });
  const status = $("#saveStatus");
  status.textContent = response.ok ? "Saved" : (await response.json()).detail || "Could not save";
  setTimeout(() => { status.textContent = ""; }, 3500);
});

function escapeHtml(value) { return String(value).replace(/[&<>"']/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#039;" }[char])); }
loadMessages(); setInterval(loadMessages, 5000); setInterval(loadLogs, 5000);
