const state = { search: "", selectedDevice: null, lastHealth: null };
const $ = (selector) => document.querySelector(selector);
const API_BASE = window.location.pathname.startsWith("/dashboard") ? "/dashboard/api" : "/api";
$("#webhookUrl").value = `${window.location.origin}/api/sms`;

$("#copyWebhook").addEventListener("click", async () => {
  await navigator.clipboard.writeText($("#webhookUrl").value);
  $("#copyWebhook").textContent = "Copied";
  setTimeout(() => { $("#copyWebhook").textContent = "Copy"; }, 1800);
});

async function loadMessages() {
  try {
    const query = state.search ? `?q=${encodeURIComponent(state.search)}` : "";
    const devQuery = state.selectedDevice ? `?device=${encodeURIComponent(state.selectedDevice)}` : "";
    const [response, healthResponse] = await Promise.all([
      fetch(`${API_BASE}/messages${query}`),
      fetch(`${API_BASE}/health${devQuery}`),
    ]);
    if (!response.ok) throw new Error("Request failed");
    const messages = await response.json();
    const health = healthResponse.ok ? await healthResponse.json() : null;
    state.lastHealth = health;
    renderMessages(messages);
    renderHealth(health);

    if (health?.devices_count > 1) {
      $("#status").textContent = `Live · ${health.devices_count} phones active`;
    } else if (health?.battery_level != null) {
      const chargingIcon = health.is_charging ? " ⚡" : "";
      $("#status").textContent = `Live · ${health.device_name || "Phone"} (${health.battery_level}%${chargingIcon})`;
    } else {
      $("#status").textContent = "Waiting for phone";
    }
    $("#statusDot").classList.add("live");
  } catch {
    $("#status").textContent = "Connection paused";
    $("#statusDot").classList.remove("live");
  }
}

function renderHealth(health) {
  if (!health) {
    $("#healthSummary").textContent = "Waiting for heartbeat";
    $("#healthSummaryDetail").textContent = "No device data has been received yet";
    $("#healthSummaryDot").className = "health-summary-dot";
    $("#deviceSwitcher").hidden = true;
    return;
  }

  // Handle multi-device pills switcher
  const devices = health.devices || {};
  const deviceNames = Object.keys(devices);
  const switcher = $("#deviceSwitcher");
  const pillsContainer = $("#devicePills");

  if (deviceNames.length > 0) {
    switcher.hidden = false;
    if (!state.selectedDevice || !devices[state.selectedDevice]) {
      state.selectedDevice = health.selected_device || deviceNames[0];
    }
    pillsContainer.innerHTML = deviceNames.map((name) => {
      const d = devices[name];
      const isSelected = name === state.selectedDevice;
      const isHealthy = d.status === "healthy";
      const chg = d.is_charging ? " ⚡" : "";
      return `<button type="button" class="device-pill ${isSelected ? "active" : ""}" data-device="${escapeHtml(name)}">
        <span class="device-pill-dot ${isHealthy ? "" : "degraded"}"></span>
        <span>${escapeHtml(name)} (${d.battery_level}%${chg})</span>
      </button>`;
    }).join("");

    pillsContainer.querySelectorAll(".device-pill").forEach((btn) => {
      btn.addEventListener("click", () => {
        state.selectedDevice = btn.dataset.device;
        loadHealth();
      });
    });
  } else {
    switcher.hidden = true;
  }

  // Determine active device data to display in cards
  const activeDev = (state.selectedDevice && devices[state.selectedDevice])
    ? devices[state.selectedDevice]
    : health;

  const hasHeartbeat = activeDev?.battery_level != null;
  const isConnected = hasHeartbeat && activeDev.signal_status === "Connected";
  const isServiceActive = hasHeartbeat && activeDev.service_enabled !== false;

  let summaryText = "Waiting for heartbeat";
  if (hasHeartbeat) {
    if (!isServiceActive) {
      summaryText = `Forwarding paused on ${activeDev.device_name || "phone"}`;
    } else if (isConnected) {
      summaryText = `${activeDev.device_name || "Device"} connected & active`;
    } else {
      summaryText = `${activeDev.device_name || "Device"} has no signal`;
    }
  }

  $("#healthSummary").textContent = summaryText;
  $("#healthSummaryDetail").textContent = hasHeartbeat
    ? `${activeDev.device_name} · ${activeDev.android_version || activeDev.device_type} · ${activeDev.network_connection_mode} mode`
    : "No device data has been received yet";

  $("#healthSummaryDot").classList.toggle("connected", isConnected && isServiceActive);
  $("#healthSummaryDot").classList.toggle("degraded", hasHeartbeat && (!isConnected || !isServiceActive));

  $("#healthDevice").textContent = hasHeartbeat ? activeDev.device_name : "Unknown";
  $("#healthOs").textContent = hasHeartbeat ? (activeDev.android_version || activeDev.device_type) : "--";

  $("#healthService").textContent = hasHeartbeat ? (activeDev.service_enabled ? "Active" : "Paused") : "Unknown";
  $("#healthServiceDetail").textContent = hasHeartbeat ? (activeDev.service_enabled ? "SMS forwarding running" : "Forwarding toggle is OFF") : "--";

  $("#healthStatus").textContent = hasHeartbeat ? activeDev.signal_status : "Unknown";
  $("#healthNetwork").textContent = hasHeartbeat ? `${activeDev.network_connection_mode} mode` : "--";

  const chargeText = activeDev?.is_charging ? `Charging (${activeDev.charge_type})` : (activeDev?.charge_type || "Unplugged");
  const tempText = activeDev?.battery_temp_c != null ? ` · ${activeDev.battery_temp_c}°C` : "";
  $("#healthBattery").textContent = hasHeartbeat ? `${activeDev.battery_level}%` : "--";
  $("#healthPower").textContent = hasHeartbeat ? `${chargeText}${tempText}` : "--";

  $("#healthSmsStats").textContent = hasHeartbeat && activeDev.total_received != null
    ? `${activeDev.total_forwarded ?? 0} / ${activeDev.total_received} forwarded`
    : "--";
  $("#healthSmsFailed").textContent = hasHeartbeat && activeDev.total_failed != null
    ? `${activeDev.total_failed} failed attempts`
    : "--";

  $("#healthStorage").textContent = hasHeartbeat && activeDev.free_storage_gb != null
    ? `${activeDev.free_storage_gb} GB free`
    : "--";

  $("#healthUptime").textContent = hasHeartbeat && activeDev.uptime_hours != null
    ? `${activeDev.uptime_hours} hrs uptime`
    : "--";

  $("#healthLatency").textContent = hasHeartbeat ? `${activeDev.latency_ms} ms` : "--";
  $("#healthTimestamp").textContent = hasHeartbeat
    ? new Date(activeDev.timestamp).toLocaleString()
    : "No heartbeat received";
  $("#healthIp").textContent = hasHeartbeat && activeDev.client_ip ? `IP: ${activeDev.client_ip}` : "--";
}

async function loadHealth() {
  try {
    const devQuery = state.selectedDevice ? `?device=${encodeURIComponent(state.selectedDevice)}` : "";
    const response = await fetch(`${API_BASE}/health${devQuery}`);
    if (!response.ok) throw new Error("Request failed");
    renderHealth(await response.json());
  } catch {
    renderHealth(null);
  }
}

function renderMessages(messages) {
  $("#messageCount").textContent = messages.length;
  $("#messageList").innerHTML = messages.length ? messages.map((message) => `
    <article class="message">
      <div class="sender-col">
        <div class="sender">${escapeHtml(message.sender)}</div>
        ${message.device_name ? `<span class="device-tag">📱 ${escapeHtml(message.device_name)}</span>` : ""}
      </div>
      <div class="message-body">${escapeHtml(message.message)}</div>
      <div class="message-meta">
        <time class="timestamp">${escapeHtml(message.received_at)}</time>
        ${message.client_ip ? `<div class="client-ip">IP: ${escapeHtml(message.client_ip)}</div>` : ""}
      </div>
    </article>`).join("") : '<p class="empty">No messages found.</p>';
}

async function loadSettings() {
  const response = await fetch(`${API_BASE}/settings`);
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
    const response = await fetch(`${API_BASE}/logs`);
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
  if (!data.cf_access_client_secret) delete data.cf_access_client_secret;
  if (!data.smtp_password) delete data.smtp_password;
  const response = await fetch(`${API_BASE}/settings`, { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(data) });
  const status = $("#saveStatus");
  status.textContent = response.ok ? "Saved" : (await response.json()).detail || "Could not save";
  setTimeout(() => { status.textContent = ""; }, 3500);
});

const testEmailBtn = $("#testEmailBtn");
if (testEmailBtn) {
  testEmailBtn.addEventListener("click", async () => {
    const statusEl = $("#testEmailStatus");
    const form = $("#settingsForm");
    const originalText = testEmailBtn.textContent;

    testEmailBtn.disabled = true;
    testEmailBtn.textContent = "Sending test email...";
    statusEl.className = "test-email-status pending";
    statusEl.textContent = "Connecting to SMTP server and sending test email...";

    const payload = {
      forwarding_email: form.elements.forwarding_email ? form.elements.forwarding_email.value.trim() : "",
      smtp_host: form.elements.smtp_host ? form.elements.smtp_host.value.trim() : "",
      smtp_port: form.elements.smtp_port && form.elements.smtp_port.value ? Number(form.elements.smtp_port.value) : undefined,
      smtp_username: form.elements.smtp_username ? form.elements.smtp_username.value.trim() : "",
      smtp_password: form.elements.smtp_password ? form.elements.smtp_password.value : "",
      smtp_from: form.elements.smtp_from ? form.elements.smtp_from.value.trim() : "",
      smtp_use_tls: form.elements.smtp_use_tls ? form.elements.smtp_use_tls.checked : false,
    };

    try {
      const response = await fetch(`${API_BASE}/email/test`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      const data = await response.json();
      if (response.ok && data.success) {
        statusEl.className = "test-email-status success";
        statusEl.textContent = `✓ ${data.message || "Test email sent successfully!"}`;
      } else {
        statusEl.className = "test-email-status error";
        statusEl.textContent = `✗ ${data.message || data.detail || "Failed to send test email."}`;
      }
    } catch (err) {
      statusEl.className = "test-email-status error";
      statusEl.textContent = `✗ Network error: ${err.message}`;
    } finally {
      testEmailBtn.disabled = false;
      testEmailBtn.textContent = originalText;
    }
  });
}


function escapeHtml(value) { return String(value).replace(/[&<>"']/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#039;" }[char])); }
loadMessages(); setInterval(loadMessages, 5000); setInterval(loadLogs, 5000);
