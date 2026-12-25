// The controls that change a running Savings world. Definitions, ranges and
// effects live in src/scenarios/live-settings.js, so the page and the command
// line change the same things.
import { UTILIZATION_BP } from "../../../src/agents/owner-cohorts.js";
import { LIVE_SETTINGS } from "../../../src/scenarios/live-settings.js";
import { fill, h } from "./dom.js";

const TARGET_K = 0.5;
const millions = (raw) => `${(Number(raw) / 1e12).toFixed(1)}M`;
const shown = ({ scale = 1, unit }, value) => `${value / scale}${unit === "%" ? "%" : ` ${unit}`}`;
const GROUPS = [["demand", "BUCK demand", "More BUCKs held and used support a higher K."],
  ["supply", "BUCK supply from owners and firms", "Owners issue BUCKs against insured property to pay off mortgages. Firms issue against their own assets."],
  ["growth", "What the economy makes", "Assets wear out. Upkeep, new assets and better methods decide what each person makes."]];

/** What the economy holds, what owners owe, and how far that is from the target K. */
export function steerReadout(row) {
  const e = row?.operatingEconomy, o = row?.ownerCohorts;
  if (!e || e.business_buck == null) return null;
  const held = BigInt(e.business_buck) + BigInt(e.citizen_buck);
  const wanted = BigInt(e.liquid_target_buck ?? 0) + BigInt(e.portfolio_target_buck ?? 0);
  const shares = BigInt(e.shares_bought_buck ?? 0), output = e.output_a_person_ppm;
  if (!o) return { held, wanted, shares, output };
  const debt = BigInt(o.principal_buck), pledged = BigInt(o.enrolled_buck);
  const firmDebt = BigInt(e.firm_debt_buck ?? 0), firmPledged = BigInt(e.firm_pledged_buck ?? 0);
  const gap = pledged * BigInt(TARGET_K * 100) * UTILIZATION_BP / 1_000_000n - debt;
  return { held, wanted, shares, output, debt, pledged, firmDebt, firmPledged, loans: BigInt(o.loans_usdc), gap: gap > 0n ? gap : 0n };
}

/** Every change so far, oldest first. */
export const steerChanges = (rows) => rows.flatMap((row) => row.liveChanges ?? []);

export function steerPanel(submit) {
  const items = new Map();
  let opening = null, generation = 0;
  const status = h("p", { class: "hint", role: "status", "aria-live": "polite" });
  const readout = h("dl", { class: "kv steer-readout" });
  const history = h("ol", { class: "steer-history" });
  const historyBox = h("details", { hidden: true }, h("summary", {}, "Changes so far"), history);
  const restore = h("button", { type: "button", hidden: true, onclick: () => {
    const sets = Object.fromEntries([...items].filter(([key, item]) => opening && key in opening && item.value !== opening[key])
      .map(([key]) => [key, opening[key]]));
    if (Object.keys(sets).length) send(sets);
  } }, "Return to opening values");

  async function send(sets) {
    const ticket = generation;
    const touched = Object.keys(sets).map((key) => items.get(key));
    for (const item of touched) item.pending = true;
    status.textContent = "Queued for the next simulated day.";
    try {
      await submit(sets);
      if (ticket !== generation) return;
      for (const [key, value] of Object.entries(sets)) show(items.get(key), value);
      status.textContent = "Applied. Agents respond from the next simulated day.";
    } catch (error) {
      if (ticket !== generation) return;
      status.textContent = error?.message ?? "The change was refused.";
      for (const item of touched) show(item, item.value);
    } finally {
      if (ticket === generation) for (const item of touched) item.pending = false;
    }
  }

  function show(item, value) {
    item.value = value;
    item.input.value = value;
    item.input.setAttribute("aria-valuetext", shown(item.setting, value));
    item.output.textContent = shown(item.setting, value);
    restore.hidden = !opening || ![...items].some(([key, { value: now }]) => key in opening && now !== opening[key]);
  }

  const groups = GROUPS.map(([group, title, hint]) => {
    const fields = LIVE_SETTINGS.filter((setting) => setting.group === group).map((setting) => {
      const { key, label, hint: about, min, max, step } = setting;
      const output = h("span", { class: "num", "aria-hidden": "true" }, "–");
      const input = h("input", { type: "range", min, max, step, disabled: true,
        "aria-label": label, "aria-description": about, "data-live": key });
      const field = h("div", { class: "steer-field", hidden: true },
        h("span", { class: "steer-label" }, label), output, input, h("span", { class: "hint" }, about));
      const item = { setting, input, output, field, value: null, pending: false };
      input.addEventListener("input", () => {
        item.dragging = true;
        output.textContent = shown(setting, input.valueAsNumber);
      });
      input.addEventListener("change", () => {
        item.dragging = false;
        if (input.valueAsNumber !== item.value) send({ [key]: input.valueAsNumber });
      });
      items.set(key, item);
      return { field, minor: setting.minor };
    });
    const main = fields.filter((f) => !f.minor), minor = fields.filter((f) => f.minor);
    const section = h("section", {}, h("h4", {}, title), h("p", { class: "hint" }, hint), main.map((f) => f.field),
      minor.length ? h("details", {}, h("summary", {}, `More ${group} settings`), minor.map((f) => f.field)) : null);
    return { section, fields: fields.map((f) => f.field) };
  });
  const el = h("section", { class: "card steer", hidden: true, "aria-labelledby": "steer-title" },
    h("div", { class: "card-head" }, h("h3", { id: "steer-title" }, "Steer the economy"), restore),
    h("p", { class: "hint" }, "These change the running world. Dashed lines on the K and BUCK charts mark each change."),
    readout, groups.map(({ section }) => section), status, historyBox);

  function update(rows, live) {
    const last = rows.at(-1), values = last?.liveSettings;
    el.hidden = !values || !Object.keys(values).length;
    if (el.hidden) return;
    opening ??= rows[0].liveSettings;
    for (const [key, item] of items) {
      item.field.hidden = !(key in values);
      item.input.disabled = !live;
      // A frame sent before a queued change still carries the old value.
      if (key in values && !item.pending && !item.dragging && item.day !== last.day) show(item, values[key]);
      item.day = last.day;
    }
    for (const { section, fields } of groups) section.hidden = fields.every((field) => field.hidden);
    const r = steerReadout(last);
    fill(readout, r ? [
      h("dt", {}, "BUCKs held by firms and citizens"), h("dd", {}, `${millions(r.held)} of ${millions(r.wanted)} wanted`),
      ...(r.output ? [h("dt", {}, "Output a person"), h("dd", {}, `${(r.output / 1e4).toFixed(1)}% of day 0`)] : []),
      ...(r.shares ? [h("dt", {}, "Citizens' shares in firms"), h("dd", {}, `${millions(r.shares)} put in`)] : []),
      ...(r.debt == null ? [] : [
        h("dt", {}, "BUCKs issued by owners"), h("dd", {}, `${millions(r.debt)} on ${millions(r.pledged)} of property`),
        ...(r.firmPledged ? [h("dt", {}, "BUCKs issued by firms"),
          h("dd", {}, `${millions(r.firmDebt)} on ${millions(r.firmPledged)} of assets`)] : []),
        h("dt", {}, "Owners' mortgages outside BUCKs"), h("dd", {}, `$${millions(r.loans)}`),
        h("dt", { title: "What owners could have issued with K at the target and their limit fully used, less what they have issued now. Other issuers change it." },
          `More BUCK demand needed for K ${TARGET_K}`), h("dd", {}, r.gap ? `about ${millions(r.gap)}` : "none")]),
    ] : []);
    const changes = steerChanges(rows);
    historyBox.hidden = !changes.length;
    fill(history, changes.map(({ day, key, from, to }) => {
      const { setting } = items.get(key);
      return h("li", {}, `Day ${day}: ${setting.label}, ${shown(setting, from)} to ${shown(setting, to)}`);
    }));
  }

  function clear() {
    generation += 1;
    opening = null;
    el.hidden = true;
    status.textContent = "";
    for (const item of items.values()) Object.assign(item, { value: null, pending: false, dragging: false, day: null });
  }

  return { el, update, clear };
}

/** Chart lines for the changes, one per day. */
export function steerLines(rows) {
  const labels = new Map(LIVE_SETTINGS.map((setting) => [setting.key, setting]));
  const days = new Map();
  for (const { day, key, from, to } of steerChanges(rows)) {
    const setting = labels.get(key);
    const text = `${setting.label} ${shown(setting, from)} to ${shown(setting, to)}`;
    days.set(day, days.has(day) ? `${days.get(day)}. ${text}` : `Day ${day}: ${text}`);
  }
  return [...days].map(([x, detail]) => ({ x, detail }));
}
