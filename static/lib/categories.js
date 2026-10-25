import { escapeHtml } from "./format.js?v=12";
import { $, icon } from "./dom.js?v=12";
import { debounce } from "./util.js?v=12";
import { api, toastError } from "./http.js?v=12";
import { state } from "./state.js?v=12";

export const CATEGORY_META = {
  important: { label: "Important", icon: "alert", tone: "attention" },
  bank: { label: "Bank", icon: "bank", tone: "attention" },
  spam: { label: "Spam", icon: "ban", tone: "junk" },
  low: { label: "Not important", icon: "sort", tone: "quiet" },
  other: { label: "Unsorted", icon: "sort", tone: "quiet" },
};

export const CATEGORY_KEYS = Object.keys(CATEGORY_META);

export const categoryLabel = (key) => CATEGORY_META[key]?.label ?? "Unsorted";

export async function loadCategories() {
  try {
    state.categories = await api("/categories");
    renderCategoryChips();
    renderSortSummary();
  } catch (error) { toastError(error); }
}

export function renderCategoryChips() {
  const total = (state.categories || []).reduce((sum, c) => sum + c.count, 0);
  const chip = (key, label, count) =>
    `<button type="button" data-category="${escapeHtml(key)}" class="${state.category === key ? "active" : ""}">${escapeHtml(label)}${count ? ` <span class="chip-count">${count}</span>` : ""}</button>`;
  // Only categories the archive actually holds are offered: an empty one is a chip that can
  // only ever say "no matches". The All chip stays regardless.
  $("#categoryChips").innerHTML = chip("", "All", total) + (state.categories || []).filter((c) => c.count > 0).map((c) => chip(c.key, c.label, c.count)).join("");
}

export function renderSortSummary() {
  $("#sortSummary").innerHTML = (state.categories || []).map((c) =>
    `<span class="sort-tally">${icon(CATEGORY_META[c.key]?.icon || "sort")}<strong>${c.count.toLocaleString()}</strong>${escapeHtml(c.label)}</span>`).join("");
}

export const loadCategoriesSoon = debounce(loadCategories, 800);
