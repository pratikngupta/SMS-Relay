export const VIEWS = ["inbox", "phone", "rules", "activity", "settings", "contacts"];

export const VIEW_ALIASES = { phones: "phone", forwarding: "rules", routing: "rules", alerts: "rules", watch: "rules" }; // old bookmarks

export const PAGE_SIZE = 50;

export const CODE_TTL_SECONDS = 10 * 60; // most one-time codes expire within 10 minutes

export const state = {
  view: "inbox",
  me: null,
  settings: null,
  stats: null,
  conversations: [],
  selectedSender: null, // null = all messages
  device: "",
  q: "",
  unreadOnly: false,
  category: "", // inbox filter: "" = every category
  categories: [],
  messages: [],
  hasMore: false,
  devices: [],
  devicesLoaded: false,
  selectedDevice: null, // phone shown in the strip and on the Phone page
  stripHistory: [],
  historyHours: 72,
  recentCodes: [],
  dismissedCodes: new Set(),
  channels: [],
  channelTypes: {},
  contacts: [],
  contactGroups: [],
  rules: [],
  watchRules: [],
  watchMetrics: null,
  sortRules: [],
  logs: [],
  logLevel: "",
  logQ: "",
};

export const go = (view) => { location.hash = view; };

export function resolveView(hash) {
  const name = hash.replace(/^#/, "");
  const view = VIEW_ALIASES[name] || name;
  return VIEWS.includes(view) ? view : null;
}

export const currentDevice = () => state.devices.find((d) => d.device_name === state.selectedDevice) || state.devices[0] || null;

export const multiPhone = () => state.devices.length > 1;
