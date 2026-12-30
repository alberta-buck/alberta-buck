// A small line chart: the lines in an SVG stretched to its box (strokes kept
// at pixel width), the labels in HTML over it, so text stays legible at any
// width, a phone's included.  No library: a few hundred points per line.

import { h } from "./dom.js";

const SVG = "http://www.w3.org/2000/svg";
const W = 1000;
const H = 100;
const MAX_POINTS = 800;

const svg = (tag, attrs = {}) => {
  const el = document.createElementNS(SVG, tag);
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, String(v));
  return el;
};

// 1, 2 or 5 times a power of ten: about `n` steps over [lo, hi].
function niceStep(lo, hi, n = 3) {
  const raw = (hi - lo) / n;
  const p = 10 ** Math.floor(Math.log10(raw));
  const m = raw / p;
  return (m >= 5 ? 10 : m >= 2 ? 5 : m >= 1 ? 2 : 1) * p;
}

/** A chart: `series` [{label, color (a CSS colour or var), dash}], `fmt`
 *  for its axis and legend values, `ref` a y worth a guide line (1 for an
 *  index).  update(xs, ys) redraws: ys[k] the k-th series' values (null
 *  where it has none).  The legend reads the latest day; hovering the plot
 *  moves a guide to the nearest day and the legend reads that day. */
export function lineChart({ title, series, fmt = (v) => v.toPrecision(3), ref = null, height = 130,
                            note, unit = "day" }) {
  const legend = h("div", { class: "legend" });
  const markerDetail = h("p", { class: "hint", hidden: true });
  const plot = h("div", { class: "plot", style: `height:${height}px` });
  const box = svg("svg", { viewBox: `0 0 ${W} ${H}`, preserveAspectRatio: "none", "aria-hidden": "true" });
  plot.append(box);
  const el = h("figure", { class: "chart" },
    h("figcaption", {}, h("span", { class: "chart-title" }, title), legend), plot,
    note ? h("div", { class: "hint" }, note) : null, markerDetail);
  const guide = h("div", { class: "guide", hidden: true });
  plot.append(guide);
  const playhead = h("div", { class: "price-playhead", hidden: true });
  plot.append(playhead);
  let shown = { xs: [], ys: [] };
  let bounds = null, progress = null;
  let hover = null;                     // the hovered index, or null: the latest

  plot.addEventListener("pointermove", (e) => {
    const { xs } = shown;
    if (xs.length < 2) return;
    const r = plot.getBoundingClientRect();
    const [start, end] = bounds;
    const x = start + ((e.clientX - r.left) / (r.width || 1)) * (end - start);
    let lo = 0;
    let hi = xs.length - 1;
    while (hi - lo > 1) { const m = (lo + hi) >> 1; if (xs[m] < x) lo = m; else hi = m; }
    hover = Math.abs(xs[lo] - x) <= Math.abs(xs[hi] - x) ? lo : hi;
    guide.hidden = false;
    guide.style.left = `${((xs[hover] - start) / (end - start)) * 100}%`;
    fillLegend(shown.ys);
  });
  plot.addEventListener("pointerleave", () => {
    hover = null;
    guide.hidden = true;
    fillLegend(shown.ys);
  });

  function setPlayhead(time) {
    progress = time;
    playhead.hidden = !bounds || progress === null || progress < bounds[0] || progress > bounds[1];
    if (!playhead.hidden) playhead.style.left = `${100 * (progress - bounds[0]) / (bounds[1] - bounds[0])}%`;
  }

  function update(xs, ys, markers = [], lines = []) {
    shown = { xs, ys };
    if (hover !== null && hover >= xs.length) hover = null;
    box.replaceChildren();
    markerDetail.hidden = true;
    for (const lab of plot.querySelectorAll(".ylab, .xlab, .nodata")) lab.remove();
    const vals = [...ys.flat(), ...markers.map((m) => m.y)].filter((v) => v !== null && Number.isFinite(v));
    if (xs.length < 2 || vals.length === 0) {
      bounds = null;
      setPlayhead(progress);
      plot.append(h("span", { class: "nodata" }, "waiting for the world…"));
      fillLegend(ys);
      return;
    }
    let lo = Math.min(...vals, ...(ref !== null ? [ref] : []));
    let hi = Math.max(...vals, ...(ref !== null ? [ref] : []));
    if (hi - lo < Math.abs(hi) * 1e-4 + 1e-12) {
      const pad = Math.abs(hi) * 0.01 || 1;
      lo -= pad;
      hi += pad;
    }
    const padY = (hi - lo) * 0.06;
    lo -= padY;
    hi += padY;
    const x0 = xs[0];
    const x1 = markers.reduce((last, marker) => Math.max(last, marker.x), xs.at(-1));
    bounds = [x0, x1];
    setPlayhead(progress);
    const X = (x) => ((x - x0) / (x1 - x0 || 1)) * W;
    const Y = (y) => H - ((y - lo) / (hi - lo)) * H;

    const step = niceStep(lo, hi);
    for (let v = Math.ceil(lo / step) * step; v <= hi; v += step) {
      box.append(svg("line", { x1: 0, x2: W, y1: Y(v), y2: Y(v), class: "grid",
                               "vector-effect": "non-scaling-stroke" }));
      plot.append(h("span", { class: "ylab", style: `top:${(Y(v) / H) * 100}%` }, fmt(v)));
    }
    if (ref !== null) {
      box.append(svg("line", { x1: 0, x2: W, y1: Y(ref), y2: Y(ref), class: "ref",
                               "vector-effect": "non-scaling-stroke" }));
    }
    const xstep = niceStep(x0, x1, 4) || 1;
    for (let x = Math.ceil(x0 / xstep) * xstep; x <= x1; x += xstep) {
      const at = (X(x) / W) * 100;
      if (at > 92) continue;
      plot.append(h("span", { class: "xlab", style: `left:${at}%` }, `${unit} ${Math.round(x)}`));
    }

    for (const { x, detail } of lines) {
      if (x < x0 || x > x1) continue;
      const line = svg("line", { x1: X(x), x2: X(x), y1: 0, y2: H, class: "event-line", "vector-effect": "non-scaling-stroke" });
      const title = svg("title");
      title.textContent = detail;
      line.append(title);
      box.append(line);
    }
    const every = Math.max(1, Math.ceil(xs.length / MAX_POINTS));
    series.forEach((s, k) => {
      let d = "";
      let pen = false;
      xs.forEach((x, i) => {
        const y = ys[k]?.[i];
        if (i % every && i !== xs.length - 1) return;
        if (y === null || y === undefined || !Number.isFinite(y)) { pen = false; return; }
        d += `${pen ? "L" : "M"}${X(x).toFixed(1)} ${Y(y).toFixed(2)}`;
        pen = true;
      });
      if (d) {
        box.append(svg("path", { d, fill: "none", class: "line",
                                 style: `stroke:${s.color}${s.dash ? ";stroke-dasharray:6 4" : ""}`,
                                 "vector-effect": "non-scaling-stroke" }));
      }
    });
    const groups = new Map();
    for (const marker of markers) {
      if (!groups.has(marker.group)) groups.set(marker.group, []);
      groups.get(marker.group).push(marker);
    }
    for (const group of groups.values()) {
      if (!group.some((m) => m.side === "buy") || !group.some((m) => m.side === "sell")) continue;
      const x = group.reduce((sum, m) => sum + X(m.x), 0) / group.length;
      const y = group.reduce((sum, m) => sum + Y(m.y), 0) / group.length;
      for (const m of group) box.append(svg("line", { x1: x, y1: y, x2: X(m.x), y2: Y(m.y),
        class: "rebalance-connection", "vector-effect": "non-scaling-stroke" }));
    }
    for (const m of markers) {
      const x = X(m.x), y = Y(m.y), direction = m.side === "buy" ? -1 : 1;
      const marker = svg("path", { d: `M${x} ${y + 2.8 * direction}L${x - 6} ${y - 2.8 * direction}L${x + 6} ${y - 2.8 * direction}Z`,
        class: "rebalance-marker", fill: m.color, tabindex: 0, "aria-label": m.detail });
      const title = svg("title");
      title.textContent = m.detail;
      marker.append(title);
      const describe = () => { markerDetail.textContent = m.detail; markerDetail.hidden = false; };
      marker.addEventListener("pointerenter", describe);
      marker.addEventListener("focus", describe);
      box.append(marker);
    }
    if (markers.length) box.removeAttribute("aria-hidden");
    else box.setAttribute("aria-hidden", "true");
    fillLegend(ys);
  }

  function fillLegend(ys) {
    const at = hover;
    const keys = series.map((s, k) => {
      const col = ys[k] ?? [];
      let v = null;
      if (at !== null) v = Number.isFinite(col[at]) ? col[at] : null;
      else for (let i = col.length - 1; i >= 0; i--) if (col[i] !== null && Number.isFinite(col[i])) { v = col[i]; break; }
      return h("span", { class: "key" },
        h("span", { class: `swatch${s.dash ? " dash" : ""}`, style: `border-color:${s.color}` }),
        s.label, v === null ? null : h("span", { class: "num" }, ` ${fmt(v)}`));
    });
    if (at !== null && shown.xs[at] !== undefined) keys.unshift(h("span", { class: "key at" }, `${unit} ${shown.xs[at]}`));
    legend.replaceChildren(...keys);
  }

  update([], series.map(() => []));
  return { el, update, setPlayhead };
}
