import { $, $$ } from "./dom.js?v=12";
import { state } from "./state.js?v=12";

export const CHANNEL_GLYPH = { email: "@", telegram: "TG", discord: "DC", slack: "SL", ntfy: "nt", pushover: "PO", webhook: "{ }" };

export const channelName = (id) => state.channels.find((c) => String(c.id) === String(id))?.name ?? `#${id}`;

export const channelActive = (c) => c.enabled;

export const stripMask = (config) => Object.fromEntries(Object.entries(config).filter(([k]) => k !== "_set"));
