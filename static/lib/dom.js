import { relTime } from "./format.js?v=12";

export const $ = (sel, root = document) => root.querySelector(sel);

export const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

export const icon = (name, cls = "i i-sm") => `<svg class="${cls}" aria-hidden="true"><use href="#i-${name}"/></svg>`;

export function refreshRelativeTimes() {
  for (const node of $$("[data-ts]")) {
    const ts = Number(node.dataset.ts);
    if (ts) node.textContent = relTime(ts);
  }
}

export function setLive(on, text) {
  const node = $("#liveStatus");
  node.classList.toggle("on", on);
  node.querySelector("span").textContent = text;
}
