import { h, amount } from "./dom.js";
import { compact } from "../savings/model.js";
import { RING, sectorPath, receiptGroups, supplyGroups, supplySlices } from "../savings/supply.js";

function svg(tag, attrs, ...children) {
  const node = document.createElementNS("http://www.w3.org/2000/svg", tag);
  for (const [name, value] of Object.entries(attrs)) node.setAttribute(name, value);
  node.append(...children);
  return node;
}
const sign = (n) => n > 0 ? "+" : n < 0 ? "−" : "";
const percent = (value, signed = false) => {
  if (value === null) return "—";
  const n = 100 * Math.abs(value);
  return (signed ? sign(value) : "") + (n && n < .01 ? "<0.01" : n.toFixed(2)) + "%";
};
const units = (value, signed = false) => {
  if (value === null) return "—";
  const n = Math.abs(Number(value) / 1e6);
  return (signed ? sign(value) : "") + (n && n < 1 ? "<1" : Math.round(n).toLocaleString("en-US"));
};

export function supplyChart({ basket = false } = {}) {
  const unit = basket ? "shares" : "BUCK";
  const titleId = basket ? "basket-ownership-title" : "supply-title";
  const groups = basket ? receiptGroups : supplyGroups;
  const headers = basket ? ["Owner", "Shares", "Stake", "Δ shares", "Change"]
    : ["Group", "BUCK", "Share", "Δ BUCK", "Change"];
  let view = basket ? "shares" : "issuers", period = 1, rows = [], live = true;
  const series = new Map();
  const controls = (label, choices, choose) => {
    const buttons = choices.map(([key, name]) => h("button", {
      type: "button", onclick: () => { choose(key); draw(); },
    }, name));
    return {
      el: h("div", { class: "seg", role: "group", "aria-label": label }, buttons),
      set: (value) => buttons.forEach((b, i) => b.setAttribute("aria-pressed", String(value === choices[i][0]))),
    };
  };
  const modes = controls(basket ? "Receipt view" : "Supply view",
    basket ? [["shares", "All owners"], ["withoutSeed", "Exclude seed"]]
      : [["issuers", "Issuers"], ["holders", "Holders"]], (v) => { view = v; });
  const windows = controls("Change over", [[1, "Day"], [7, "Week"], [30, "Month"]], (n) => { period = n; });
  const slider = h("input", { type: "range", "aria-label": basket ? "Receipt chart day" : "Supply chart day", min: 0, max: 0, step: 1,
    oninput: () => { live = false; draw(); } });
  const latest = h("button", { type: "button", onclick: () => { live = true; draw(); } }, "Latest");
  const when = h("span", { class: "hint" }), description = h("p", { class: "hint" });
  const market = h("span", { class: "hint" });
  const paths = svg("g", {}), main = svg("text", { y: 1 }), sub = svg("text", { y: 24 });
  const wheel = svg("svg", { viewBox: "-161 -161 322 322", role: "img", "aria-label": "BUCK supply by issuer" },
    paths, svg("circle", { r: RING, class: "supply-baseline" }),
    svg("g", { class: "supply-center", "text-anchor": "middle" },
      svg("text", { y: -20 }, unit), main, sub));
  const body = h("tbody");
  const table = h("table", {}, h("thead", {}, h("tr", {},
    ...headers.map((label, i) =>
      h("th", { scope: "col", class: i ? "r" : "" }, label)))), body);
  const net = h("p", { class: "supply-total" });
  const area = h("div", { class: "supply-layout" }, wheel, h("div", { class: "supply-ledger" }, table, net));
  const el = h("section", { class: "card supply-chart", hidden: true, "aria-labelledby": titleId },
    h("div", { class: "card-head" }, h("h3", { id: titleId }, basket ? "BuckBasket LP receipts" : "BUCK supply"), modes.el, windows.el),
    description, area,
    h("div", { class: "row ctl" }, when, slider, latest, market),
    h("p", { class: "hint" }, basket ? "Angle shows ownership. Radius shows the change in shares held, independent of price. Treasury shares have no receipt. Select a row for exact amounts. "
      : "Angle shows supply share. Select a row for exact BUCK amounts. ",
      "Day, Week and Month compare closes 1, 7 and 30 days apart. The dashed ring marks no change. Growth extends past it, shrinkage falls inside. Radius uses a square-root scale capped at ±25%."));

  let selected = null, hovered = null;
  function highlight(key) {
    for (const [id, item] of series) {
      item.row.classList.toggle("active", id === key);
      item.path.classList.toggle("active", id === key);
    }
    net.textContent = series.get(key)?.detail ?? net.dataset.total;
  }
  function itemFor(key) {
    if (series.has(key)) return series.get(key);
    const [name, color] = groups[key] ?? [key, "var(--muted)"];
    const title = svg("title", {});
    const path = svg("path", { fill: color, "data-group": key }, title);
    const cells = Array.from({ length: 4 }, () => h("td", { class: "r num" }));
    const button = h("button", { type: "button" }, h("span", { style: `background:${color}` }), name);
    const label = basket ? h("small", { class: "receipt-mark" }) : null;
    const row = h("tr", { "data-group": key }, h("th", { scope: "row" }, button, label), cells);
    const toggle = () => { selected = selected === key ? null : key; highlight(selected); };
    button.onclick = path.onclick = toggle;
    for (const target of [path, row]) {
      target.onpointerenter = () => { hovered = key; highlight(key); };
      target.onpointerleave = () => { hovered = null; highlight(selected); };
    }
    button.onfocus = () => highlight(key);
    button.onblur = () => highlight(selected);
    paths.append(path);
    body.append(row);
    const item = { path, name, row, cells, title, label };
    series.set(key, item);
    return item;
  }

  function draw() {
    if (!rows.length) return;
    const index = live ? rows.length - 1 : slider.valueAsNumber;
    const data = supplySlices(rows, index, view, period);
    modes.set(view);
    windows.set(period);
    slider.value = String(index);
    latest.setAttribute("aria-pressed", String(live));
    area.hidden = !data;
    const { day, k, bv } = rows[index];
    market.textContent = Number.isFinite(k) && Number.isFinite(bv)
      ? `K ${k.toFixed(4)} · Basket cost ${bv.toFixed(5)} BUCK` : "";
    when.textContent = data?.from != null ? `Day ${data.from} → ${day}` : `Day ${day}`;
    if (!data) {
      description.textContent = "This close has no breakdown for the selected view.";
      return;
    }
    const issuing = view === "issuers";
    wheel.setAttribute("aria-label", basket ? "BuckBasket equity by owner" : issuing ? "BUCK supply by issuer" : "BUCK supply by holder");
    description.textContent = (view === "withoutSeed"
      ? "Shares and percentages exclude the opening depositor and bootstrap LP. BUCK marks still use the full basket share price."
      : basket
      ? "Live receipts and shares by owner. BUCK amounts show each group’s share of basket equity at the time-weighted price, before exit costs."
      : issuing ? "Outstanding principal grouped by who issued the BUCK."
      : "Current wallet and pool balances. Pool reserves are counted once, regardless of who owns the LP position.")
      + (data.from === null ? ` No comparison available for ${period} day${period === 1 ? "" : "s"} earlier.` : "");
    const remaining = new Set(series.keys());
    for (const [position, slice] of data.slices.entries()) {
      const { key, now, delta, share, isNew, growth } = slice;
      remaining.delete(key);
      const item = itemFor(key);
      if (body.children[position] !== item.row) body.insertBefore(item.row, body.children[position] ?? null);
      item.path.setAttribute("d", sectorPath(slice));
      if (basket) {
        const count = key === "treasury" ? "Internal" : `${slice.receipts} receipt${slice.receipts === 1 ? "" : "s"}`;
        item.label.textContent = `${count} · ${units(slice.mark)} BUCK`;
      }
      const values = [units(now), percent(share), units(delta, true), isNew ? "New" : percent(growth, true)];
      item.cells.forEach((cell, i) => {
        cell.textContent = values[i];
        if (i >= 2) cell.dataset.direction = delta > 0 ? "up" : delta < 0 ? "down" : "";
      });
      item.detail = `${item.name} · ${amount(now)} ${unit}` + (delta === null ? "" :
        ` · ${delta > 0 ? "+" : ""}${amount(delta)} ${unit} (${values[3]})`)
        + (basket ? ` · ${amount(slice.mark)} BUCK` : "");
      item.title.textContent = item.detail;
      item.row.title = item.detail;
    }
    for (const key of remaining) {
      const item = series.get(key);
      item.path.remove();
      item.row.remove();
      series.delete(key);
    }
    if (!series.has(selected)) selected = null;
    main.textContent = compact(Number(data.total.now) / 1e6, 4);
    sub.textContent = `Day ${day}`;
    const { now, delta, growth } = data.total;
    net.dataset.total = `${view === "withoutSeed" ? "Excluding seed" : "Total"} · ${amount(now)} ${unit}` + (delta === null ? "" :
      ` · ${units(delta, true)} ${unit} (${percent(growth, true)})`)
      + (basket ? ` · ${data.total.receipts} receipt${data.total.receipts === 1 ? "" : "s"} · ${amount(data.total.mark)} BUCK` : "");
    highlight(series.has(hovered) ? hovered : selected);
  }

  return { el, update(next) {
    if (rows !== next) { live = true; selected = hovered = null; }
    rows = next;
    el.hidden = !rows.some((r) => basket ? r.basketOwnership : r.supplyBreakdown);
    if (el.hidden) return;
    slider.max = String(rows.length - 1);
    draw();
  } };
}
