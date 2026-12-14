import { relTime } from "./format.js?v=15";

export const $ = (sel, root = document) => root.querySelector(sel);

export const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

export const icon = (name, cls = "i i-sm") => `<svg class="${cls}" aria-hidden="true"><use href="#i-${name}"/></svg>`;

export function refreshRelativeTimes() {
  // Only <time> tags hold a relative stamp. Inbox letters carry data-ts too (the thread groups
  // them by day), so a bare [data-ts] sweep would replace a whole letter with its own age.
  for (const node of $$("time[data-ts]")) {
    const ts = Number(node.dataset.ts);
    if (ts) node.textContent = relTime(ts);
  }
}

export function setLive(on, text) {
  const node = $("#liveStatus");
  node.classList.toggle("on", on);
  node.querySelector("span").textContent = text;
}
