// The farm page: what a farm owes and is worth with its usual loans, and with BUCKs.
import paths from "./paths.json";
import { EXAMPLE, runFarm } from "./farm.js";
import { lineChart } from "../ui/chart.js";
import { field, fill, h, prefs } from "../ui/dom.js";

const HISTORIES = { history: "2020 to 2025: prices rose fast", median: "2009 to 2014: a middling rise", flat: "2011 to 2016: flat in US dollars, crops fell" };
const GROUPS = [
  ["What you own and owe", [["land", "Land, buildings and machinery ($)"], ["mortgage", "Mortgage ($)"], ["rate", "Mortgage rate (%)", .05],
    ["yearsLeft", "Years left to pay"], ["cash", "Cash in the bank ($)"], ["lineLimit", "Operating line, limit ($)"], ["lineRate", "Operating line, rate (%)", .05]]],
  ["A usual year", [["sales", "Sales ($)"], ["costs", "Costs, before loan payments ($)"], ["living", "What your family draws ($)"]]],
  ["What could change", [["renewsIn", "Mortgage renews in (years, 0 = doesn't)"], ["renewalRate", "Rate after it renews (%)", .05],
    ["badYear", "Year with a bad harvest (0 = none)"], ["badLoss", "Share of that harvest lost (%)"]]],
  ["Finer points", [["penaltyMonths", "Penalty to repay the mortgage early (months of interest)"], ["insurance", "Insurance to issue BUCKs (% of the cover a year)", .05],
    ["tradeCost", "Cost to sell BUCKs (%)", .05], ["savingsRate", "Interest your bank pays on savings (%)", .05]]],
];
const LIMITS = { yearsLeft: [1, 40], renewsIn: [0, 5], badYear: [0, 5], badLoss: [0, 100], land: [1, 1e9], penaltyMonths: [0, 24] };
const REASONS = [["interest", "Interest it didn't pay"], ["relief", "Relief: 2% a year off the BUCKs it owes"], ["dearer", "Its BUCKs cost more to buy back, as prices rose"],
  ["savings", "What its savings earned in the basket, against the bank"], ["insurance", "Insurance to issue BUCKs"], ["fees", "Penalties and the cost of selling BUCKs"]];

const saved = (() => { try { return JSON.parse(prefs.get("farm", "")) ?? {}; } catch { return {}; } })();
const farm = { ...EXAMPLE, ...Object.fromEntries(Object.entries(saved).filter(([key, value]) => key in EXAMPLE && Number.isFinite(value))) };
let currency = saved.currency === "USD" ? "USD" : "CAD", shown = saved.shown in HISTORIES ? saved.shown : "history";

const dollars = (n) => `${n < 0 ? "-" : ""}$${Math.abs(Math.round(n / 100) * 100).toLocaleString("en-US")}`;
const pct = (n) => `${n > 0 ? "+" : ""}${(100 * n).toFixed(0)}%`;
const headline = h("h2"), summary = h("p"), problem = h("p", { class: "hint", role: "alert" });
const table = h("div", { class: "table-wrap" }), reasons = h("dl", { class: "kv" }), reasonsTitle = h("h3");
const lines = [{ label: "usual loans", color: "var(--s2)" }, { label: "with BUCKs", color: "var(--s1)" }];
const short = (n) => `${n < 0 ? "-" : ""}$${Math.abs(n) >= 1e6 ? `${(Math.abs(n) / 1e6).toFixed(2)}M` : `${Math.round(Math.abs(n) / 1000)}k`}`;
const chart = (title, series, note) => lineChart({ title, series, note, fmt: short, height: 180, unit: "year" });
const owes = chart("What each farm owes, less its cash and savings", lines, "BUCKs are counted at what they would cost to buy back that day.");
const lead = chart("How far ahead the farm with BUCKs is", [lines[1]], "Below zero, the farm with the usual loans is ahead.");
const currencySel = h("select", { "aria-label": "Currency", onchange: (e) => { currency = e.target.value; draw(); } },
  h("option", { value: "CAD" }, "Canadian dollars"), h("option", { value: "USD" }, "US dollars"));
const shownSel = h("select", { "aria-label": "Prices to show", onchange: (e) => { shown = e.target.value; draw(); } },
  Object.entries(HISTORIES).map(([value, label]) => h("option", { value }, label)));
const inputs = {};

function draw() {
  for (const [key, input] of Object.entries(inputs)) {
    if (!input.checkValidity() || input.value === "") { problem.textContent = `Check “${input.getAttribute("aria-label")}”.`; return; }
    farm[key] = input.valueAsNumber;
  }
  problem.textContent = "";
  prefs.set("farm", JSON.stringify({ ...farm, currency, shown }));
  currencySel.value = currency;
  shownSel.value = shown;
  const results = Object.fromEntries(Object.keys(HISTORIES).map((name) => [name, runFarm(farm, paths[name], currency)]));
  const r = results[shown], end = r.rows.at(-1);
  headline.textContent = `After five years the farm with BUCKs is ${dollars(Math.abs(r.ahead))} ${r.ahead >= 0 ? "ahead" : "behind"}.`;
  const moved = (n) => `${n < 0 ? "fell" : "rose"} ${Math.abs(100 * n).toFixed(0)}%`;
  const holds = (s) => `owes ${dollars(s.owed)} and has ${dollars(s.savings)} put by`;
  summary.textContent = `It ${holds(end.buck)}. The farm with the usual loans ${holds(end.usual)}. `
    + `Over those years a basket of goods ${moved(r.basketRise)} and farm prices ${moved(r.cropRise)}.`;
  const head = ["Prices from", "Basket", "Farm prices", "BUCKs ahead", "In opening dollars", "Short, usual", "Short, BUCKs"];
  fill(table, h("table", { "aria-label": "Three histories" }, h("thead", {}, h("tr", {}, head.map((t, i) => h("th", i ? { class: "r" } : {}, t)))),
    h("tbody", {}, Object.entries(results).map(([name, x]) => h("tr", {}, h("td", {}, HISTORIES[name]),
      [pct(x.basketRise), pct(x.cropRise), dollars(x.ahead), dollars(x.aheadOpening), `${x.shortMonths.usual} mo`, `${x.shortMonths.buck} mo`].map((v) => h("td", { class: "r" }, v)))))));
  const years = r.rows.map((row) => +(row.month / 12).toFixed(2));
  owes.update(years, ["usual", "buck"].map((side) => r.rows.map((row) => row[side].owed - row[side].savings)));
  lead.update(years, [r.rows.map((row) => row.buck.worth - row.usual.worth)]);
  reasonsTitle.textContent = "Where the difference comes from";
  fill(reasons, REASONS.flatMap(([key, label]) => [h("dt", {}, label), h("dd", {}, dollars(r.why[key]))]), h("dt", {}, "Ahead"), h("dd", {}, dollars(r.ahead)));
}

const form = h("div", { class: "card form" }, GROUPS.map(([title, items]) => h("fieldset", {}, h("legend", {}, title),
  h("div", { class: "row" }, items.map(([key, label, step = 1]) => {
    const [min, max] = LIMITS[key] ?? [0, step === 1 ? 1e9 : 40];
    inputs[key] = h("input", { type: "number", "aria-label": label, min, max, step: step === 1 && max === 1e9 ? "any" : step, value: farm[key], oninput: draw });
    return field(label, inputs[key]);
  })))),
h("button", { type: "button", onclick: () => { for (const [key, input] of Object.entries(inputs)) input.value = EXAMPLE[key]; draw(); } }, "Back to the example farm"));

fill(document.getElementById("farm"),
  h("p", {}, "Here is one farm, twice. One keeps its mortgage and operating line. The other insures its land, issues BUCKs against it and pays those loans off. "
    + "Both have the same land, crops, costs and family. The numbers below are an example. Put in your own."),
  h("div", { class: "row" }, field("Money", currencySel), field("Prices to show", shownSel)),
  h("div", { class: "card", "aria-live": "polite" }, headline, summary, problem),
  h("div", { class: "chart-grid" }, owes.el, lead.el),
  h("div", { class: "card" }, reasonsTitle, reasons), table, form,
  h("details", { class: "card" }, h("summary", {}, "What this assumes"), h("ul", {}, [
    "Goods, farm prices and the exchange rate are what they were. K and the BUCK's price come from five-year runs of the BUCK's contracts on those prices. No BUCK has ever traded.",
    "Sales follow the Bank of Canada's farm price index. Costs, living and land follow the basket. Your crops and your land may not.",
    "The BUCK farm issues as much as K allows, up to what it owes. If K falls, nobody calls its BUCKs.",
    "Every run opens at harvest. Half the sales come in September and half in October. Half the costs come evenly through the year, and half from April to June.",
    "Both farms repay up to 15% of the mortgage early each year when they have the cash. After that the usual farm saves in the bank, and the BUCK farm in the basket.",
    "A farm is short when it needs more than its operating line. Nobody forecloses here.",
    "Tax, crop insurance and support programs are left out.",
  ].map((t) => h("li", {}, t)))));
draw();
