export function escapeHtml(value) {
  return String(value ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#039;" }[c]));
}

export const timeFmt = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" });

export const dayFmt = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric" });

export const longDayFmt = new Intl.DateTimeFormat(undefined, { weekday: "long", month: "long", day: "numeric" });

export const fullFmt = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });

export const clockFmt = new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit", hourCycle: "h23" });

export function relTime(seconds) {
  if (!seconds) return "";
  const date = new Date(seconds * 1000);
  const diff = (Date.now() - date.getTime()) / 1000;
  if (diff < 45) return "just now";
  if (diff < 3600) return `${Math.round(diff / 60)} min ago`;
  if (diff < 6 * 3600) return `${Math.floor(diff / 3600)} h ${Math.round((diff % 3600) / 60)} min ago`;
  const today = new Date(); today.setHours(0, 0, 0, 0);
  if (date >= today) return `at ${timeFmt.format(date)}`;
  if (date >= new Date(today.getTime() - 86400000)) return `yesterday at ${timeFmt.format(date)}`;
  return `on ${dayFmt.format(date)}`;
}

export const fullTime = (seconds) => (seconds ? fullFmt.format(new Date(seconds * 1000)) : "");

export const timeTag = (seconds) => `<time data-ts="${seconds || ""}" title="${escapeHtml(fullTime(seconds))}">${escapeHtml(relTime(seconds))}</time>`;

export function duration(hours) {
  if (hours == null) return "Unknown";
  if (hours < 48) return `${Math.round(hours)} hours`;
  return `${Math.round(hours / 24)} days`;
}

export function listJoin(items) {
  if (items.length <= 1) return items.join("");
  return `${items.slice(0, -1).join(", ")} and ${items[items.length - 1]}`;
}
