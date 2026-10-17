// Small dependency-free SVG charts: single-series bars and lines with hover tooltips.
// Colors come from CSS tokens (--series-1, --grid, text tokens) so light/dark both work.

const NS = "http://www.w3.org/2000/svg";
const PAD = { top: 8, right: 8, bottom: 20, left: 32 };

function el(name, attrs = {}, parent) {
  const node = document.createElementNS(NS, name);
  for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v);
  if (parent) parent.appendChild(node);
  return node;
}

function niceMax(value) {
  if (value <= 0) return 1;
  const exp = 10 ** Math.floor(Math.log10(value));
  const n = value / exp;
  return (n <= 1 ? 1 : n <= 2 ? 2 : n <= 5 ? 5 : 10) * exp;
}

// Rounded top corners only, anchored flat on the baseline
function barPath(x, y, w, h, r) {
  r = Math.min(r, w / 2, h);
  if (h <= 0) return "";
  return `M${x},${y + h}V${y + r}Q${x},${y} ${x + r},${y}H${x + w - r}Q${x + w},${y} ${x + w},${y + r}V${y + h}Z`;
}

function tooltip(container) {
  let tip = container.querySelector(".tooltip");
  if (!tip) {
    tip = document.createElement("div");
    tip.className = "tooltip";
    tip.hidden = true;
    container.appendChild(tip);
  }
  return {
    show(x, y, html) {
      tip.innerHTML = html;
      tip.hidden = false;
      const half = tip.offsetWidth / 2;
      tip.style.left = `${Math.max(half, Math.min(container.clientWidth - half, x))}px`;
      tip.style.top = `${y}px`;
    },
    hide() { tip.hidden = true; },
  };
}

function dataTable(container, headers, rows) {
  const details = document.createElement("details");
  details.className = "chart-table";
  details.innerHTML = `<summary>View data</summary><table><thead><tr>${headers.map((h) => `<th>${h}</th>`).join("")}</tr></thead><tbody>${
    rows.map((r) => `<tr>${r.map((c) => `<td>${c}</td>`).join("")}</tr>`).join("")
  }</tbody></table>`;
  container.appendChild(details);
}

function observe(container, render) {
  render();
  if (container._ro) container._ro.disconnect();
  let lastWidth = container.clientWidth;
  container._ro = new ResizeObserver(() => {
    if (Math.abs(container.clientWidth - lastWidth) > 4) { lastWidth = container.clientWidth; render(); }
  });
  container._ro.observe(container);
}

function yAxis(svg, max, innerH, width, format) {
  for (const value of [0, max / 2, max]) {
    const y = PAD.top + innerH - (value / max) * innerH;
    el("line", { class: "grid-line", x1: PAD.left, x2: width - PAD.right, y1: y, y2: y }, svg);
    const label = el("text", { class: "axis-label", x: PAD.left - 6, y: y + 3.5, "text-anchor": "end" }, svg);
    label.textContent = format(value);
  }
}

/** data: [{label, value, tip}] */
export function barChart(container, data, { height = 120, format = (v) => String(Math.round(v)), escape = (s) => s } = {}) {
  observe(container, () => {
    container.innerHTML = "";
    const width = Math.max(container.clientWidth, 200);
    const svg = el("svg", { viewBox: `0 0 ${width} ${height}`, height, role: "img" }, container);
    const total = data.reduce((sum, d) => sum + d.value, 0);
    svg.setAttribute("aria-label", `Bar chart, ${data.length} bars, ${total} total`);
    const innerW = width - PAD.left - PAD.right;
    const innerH = height - PAD.top - PAD.bottom;
    const max = niceMax(Math.max(...data.map((d) => d.value), 1));
    yAxis(svg, max, innerH, width, format);

    const slot = innerW / data.length;
    const gap = 2;
    const barW = Math.max(2, Math.min(28, slot - gap));
    const tip = tooltip(container);
    data.forEach((d, i) => {
      const x = PAD.left + i * slot + (slot - barW) / 2;
      const h = (d.value / max) * innerH;
      const y = PAD.top + innerH - h;
      const hit = el("rect", { class: "bar-hit", x: PAD.left + i * slot, y: PAD.top, width: slot, height: innerH }, svg);
      const bar = el("path", { class: "bar", d: barPath(x, y, barW, h, 4) }, svg);
      const show = () => { bar.classList.add("hover"); tip.show(x + barW / 2, y, d.tip || `<strong>${d.value}</strong> · ${escape(d.label)}`); };
      const hide = () => { bar.classList.remove("hover"); tip.hide(); };
      hit.addEventListener("mouseenter", show);
      hit.addEventListener("mouseleave", hide);
      hit.addEventListener("touchstart", show, { passive: true });
      // Label first, middle and last bar only to avoid collisions
      if (i === 0 || i === data.length - 1 || i === Math.floor(data.length / 2)) {
        const label = el("text", { class: "axis-label", x: x + barW / 2, y: height - 5, "text-anchor": i === 0 ? "start" : i === data.length - 1 ? "end" : "middle" }, svg);
        label.textContent = d.short || d.label;
      }
    });
    dataTable(container, ["Day", "Messages"], data.map((d) => [escape(d.label), d.value]));
  });
}

/** points: [{t (ms), v}] */
export function lineChart(container, points, {
  height = 160, yMax = null, unit = "", format = (v) => String(Math.round(v)), timeFormat, empty = "No data in this range", escape = (s) => s,
} = {}) {
  observe(container, () => {
    container.innerHTML = "";
    if (!points.length) {
      container.innerHTML = `<div class="chart-empty">${escape(empty)}</div>`;
      return;
    }
    const width = Math.max(container.clientWidth, 200);
    const svg = el("svg", { viewBox: `0 0 ${width} ${height}`, height, role: "img" }, container);
    const values = points.map((p) => p.v);
    svg.setAttribute("aria-label", `Line chart, ${points.length} points, latest ${format(values[values.length - 1])}${unit}`);
    const innerW = width - PAD.left - PAD.right;
    const innerH = height - PAD.top - PAD.bottom;
    const max = yMax ?? niceMax(Math.max(...values, 1));
    yAxis(svg, max, innerH, width, format);

    const t0 = points[0].t;
    const t1 = points[points.length - 1].t;
    const span = Math.max(t1 - t0, 1);
    const sx = (t) => PAD.left + (points.length === 1 ? innerW / 2 : ((t - t0) / span) * innerW);
    const sy = (v) => PAD.top + innerH - (Math.min(v, max) / max) * innerH;
    const coords = points.map((p) => [sx(p.t), sy(p.v)]);
    const line = coords.map(([x, y], i) => `${i ? "L" : "M"}${x.toFixed(1)},${y.toFixed(1)}`).join("");
    el("path", { class: "area", d: `${line}L${coords[coords.length - 1][0]},${PAD.top + innerH}L${coords[0][0]},${PAD.top + innerH}Z` }, svg);
    el("path", { class: "line", d: line }, svg);
    if (points.length <= 24) coords.forEach(([x, y]) => el("circle", { class: "point", cx: x, cy: y, r: 4 }, svg));
    else el("circle", { class: "point", cx: coords[coords.length - 1][0], cy: coords[coords.length - 1][1], r: 4 }, svg);

    for (const [i, t] of [[0, t0], [1, t1]]) {
      const label = el("text", { class: "axis-label", x: i ? width - PAD.right : PAD.left, y: height - 5, "text-anchor": i ? "end" : "start" }, svg);
      label.textContent = timeFormat(t);
    }

    // Crosshair + tooltip snapping to the nearest point
    const cross = el("line", { class: "crosshair", y1: PAD.top, y2: PAD.top + innerH, visibility: "hidden" }, svg);
    const dot = el("circle", { class: "hover-point", r: 5, visibility: "hidden" }, svg);
    const hit = el("rect", { x: PAD.left, y: PAD.top, width: innerW, height: innerH, fill: "transparent" }, svg);
    const tip = tooltip(container);
    const move = (clientX) => {
      const rect = svg.getBoundingClientRect();
      const x = ((clientX - rect.left) / rect.width) * width;
      let best = 0;
      coords.forEach(([cx], i) => { if (Math.abs(cx - x) < Math.abs(coords[best][0] - x)) best = i; });
      const [cx, cy] = coords[best];
      for (const node of [cross, dot]) node.setAttribute("visibility", "visible");
      cross.setAttribute("x1", cx); cross.setAttribute("x2", cx);
      dot.setAttribute("cx", cx); dot.setAttribute("cy", cy);
      const scale = rect.width / width;
      tip.show(cx * scale, cy * scale, `<strong>${format(points[best].v)}${unit}</strong> · ${escape(timeFormat(points[best].t, true))}`);
    };
    const leave = () => { for (const node of [cross, dot]) node.setAttribute("visibility", "hidden"); tip.hide(); };
    hit.addEventListener("mousemove", (e) => move(e.clientX));
    hit.addEventListener("mouseleave", leave);
    hit.addEventListener("touchmove", (e) => move(e.touches[0].clientX), { passive: true });
    hit.addEventListener("touchend", leave);

    dataTable(container, ["Time", `Value${unit ? ` (${unit.trim()})` : ""}`],
      points.slice(-50).reverse().map((p) => [escape(timeFormat(p.t, true)), format(p.v)]));
  });
}

/** Tiny axis-less trend line (phone strip). points: [{t (ms), v}] */
export function sparkline(container, points, { yMax = 100, label = "", height = 46 } = {}) {
  observe(container, () => {
    if (points.length < 2) {
      container.innerHTML = `<div class="chart-empty spark-empty">Not enough check-ins yet</div>`;
      return;
    }
    container.innerHTML = "";
    const width = Math.max(container.clientWidth, 80);
    const svg = el("svg", { viewBox: `0 0 ${width} ${height}`, height, role: "img" }, container);
    const t0 = points[0].t;
    const span = Math.max(points[points.length - 1].t - t0, 1);
    const pad = 5;
    const coords = points.map((p) => [pad + ((p.t - t0) / span) * (width - pad * 2), pad + (1 - Math.min(p.v, yMax) / yMax) * (height - pad * 2)]);
    const d = coords.map(([x, y], i) => `${i ? "L" : "M"}${x.toFixed(1)},${y.toFixed(1)}`).join("");
    el("path", { class: "area", d: `${d}L${coords[coords.length - 1][0]},${height}L${coords[0][0]},${height}Z` }, svg);
    el("path", { class: "line", d }, svg);
    const [lx, ly] = coords[coords.length - 1];
    el("circle", { class: "point", cx: lx, cy: ly, r: 4 }, svg);
    const values = points.map((p) => p.v);
    svg.setAttribute("aria-label", `${label}: from ${values[0]} to ${values[values.length - 1]}, low ${Math.min(...values)}, high ${Math.max(...values)}`);
  });
}
