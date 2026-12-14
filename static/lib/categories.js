import { $ } from "./dom.js?v=16";
import { debounce } from "./util.js?v=16";
import { api, toastError } from "./http.js?v=16";
import { state } from "./state.js?v=16";

export const CATEGORY_META = {
  "important-otp": { label: "Important — OTP", icon: "shield", tone: "attention" },
  "important-bank": { label: "Important — Bank update", icon: "bank", tone: "attention" },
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

function chipButton(key, label, count) {
  const button = document.createElement("button");
  button.type = "button";
  button.dataset.category = key;
  button.className = state.category === key ? "active" : "";
  button.append(document.createTextNode(label));
  if (count) {
    const counter = document.createElement("span");
    counter.className = "chip-count";
    counter.textContent = String(count);
    button.append(document.createTextNode(" "));
    button.append(counter);
  }
  return button;
}

function tallyItem(c) {
  const span = document.createElement("span");
  span.className = "sort-tally";
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("class", "i i-sm");
  svg.setAttribute("aria-hidden", "true");
  const use = document.createElementNS("http://www.w3.org/2000/svg", "use");
  use.setAttribute("href", `#i-${CATEGORY_META[c.key]?.icon || "sort"}`);
  svg.append(use);
  span.append(svg);
  const strong = document.createElement("strong");
  strong.textContent = c.count.toLocaleString();
  span.append(strong);
  span.append(document.createTextNode(c.label));
  return span;
}

export function renderCategoryChips() {
  const total = (state.categories || []).reduce((sum, c) => sum + c.count, 0);
  const container = $("#categoryChips");
  container.replaceChildren(
    chipButton("", "All", total),
    ...(state.categories || []).filter((c) => c.count > 0).map((c) => chipButton(c.key, c.label, c.count)),
  );
}

export function renderSortSummary() {
  const container = $("#sortSummary");
  container.replaceChildren(
    ...(state.categories || []).map((c) => tallyItem(c)),
  );
}

export const loadCategoriesSoon = debounce(loadCategories, 800);
