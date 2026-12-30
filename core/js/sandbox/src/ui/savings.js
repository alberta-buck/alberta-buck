// The Savings tab runs its own WebEVM worker or connects to a simulation server.

import { lineChart } from "./chart.js";
import { holdings, tradingGain } from "../savings/holdings.js";
import { ownerLabourPanel } from "./owner-labour.js";
import { openingDepositorPanel } from "./opening-depositor.js";
import { steerLines, steerPanel } from "./steer.js";
import { supplyChart } from "./supply-chart.js";
import { addr, amount, download, fill, h, parseAmount, prefs } from "./dom.js";
import { savingsDiagnostics } from "../savings/diagnostics.js";
import { SimLink } from "../savings/link.js";
import { LocalLink } from "../savings/local-link.js";
import { carriedSettings, circulationDefaults, communitySettings, defaultsStamp, establishedOperatingSettings, growthSettings, matureCapital, maturePopulation } from "../savings/community.js";
import { CUSTOM_BORROWER_FIELDS, DEFAULT_BASKET_OPENING_BUCK, DEFAULT_DEPOSITOR_USDC, SAVINGS_BORROWERS, SAVINGS_POPULATION } from "../../../src/scenarios/savings-presets.js";
import { DEPLOY_DEFAULTS } from "../../../src/buckworld.js";
import { cyclePeriod } from "../../../src/scenarios/savings-prices.js";
import { defaultCitizenArrivalRate, reservePerCitizen } from "../../../src/agents/operating-economy.js";
import { householdStatementView } from "../../../dashboard/src/household-statement.js";
import { MAX_DEVIATION_BP, Saver } from "../savings/wallet.js";
import { annualizedSavings, channels, chooseIndex, compact, dateOf, deviationBp, equityWorth, newSid, prices,
         row, serverBase, tokenFor, usd } from "../savings/model.js";

const S1 = "var(--s1)";
const S2 = "var(--s2)";
const S3 = "var(--s3)";
const S4 = "var(--s4)";
const COMMODITY_COLORS = [S1, S2, S3, S4, "var(--opaque)"];
const STATES = {
  idle: "not connected", connecting: "connecting…", building: "building the world (about a minute)…",
  live: "live", reconnecting: "reconnecting…", refused: "the server is full", failed: "the world failed",
  done: "the world has run its course", closed: "disconnected", unreachable: "no sim server",
};

const jsonPref = (k, dflt) => {
  try { return JSON.parse(prefs.get(k, "")) ?? dflt; } catch { return dflt; }
};
const f3 = (v) => v.toFixed(3);
const f4 = (v) => v.toFixed(4);
const dollars = (v) => `$${compact(v)}`;
const bucks = (v) => compact(v);
const units = (raw) => Number(raw) / 1e6;
const buckAmount = (raw) => `${units(raw).toLocaleString("en-US", { maximumFractionDigits: 6 })} BUCK`;
const usdAmount = (raw) => usd(units(raw));
const currency = (raw) => amount(BigInt(raw));
const quantity = new Intl.NumberFormat("en-US", { minimumFractionDigits: 6, maximumFractionDigits: 6 }).format;

function amountWithUnit(value, unit, title) {
  return h("span", { class: "money", title },
    h("span", { class: "num" }, value), " ", h("span", { class: "unit" }, unit));
}

const walletCurrency = (raw, unit) => amountWithUnit(raw == null ? "–" : currency(raw), unit);
const walletQuantity = (value, unit) => amountWithUnit(value == null ? "–" : quantity(value), unit);

function walletToken(raw, { symbol, decimals }) {
  const value = BigInt(raw);
  const shown = amount(value, Math.min(decimals, 6), decimals)
    + (decimals ? "" : ".") + "0".repeat(Math.max(0, 6 - decimals));
  return amountWithUnit(shown, symbol, `${amount(value, decimals, decimals)} ${symbol}`);
}

function walletReturn(roi, color = false) {
  const value = amountWithUnit(roi == null ? "–" : signed(roi * 100, quantity), "%");
  if (color && roi != null) value.querySelector(".num").classList.add(roi >= 0 ? "good" : "bad");
  return value;
}

const pct1 = (v) => `${v.toFixed(1)}%`;
const pct2 = (v) => `${v.toFixed(2)}%`;
// The held benchmark starts once the pools have settled: the world's first
// placements move thin pools a long way, and a benchmark struck in that
// churn would credit the basket with the bootstrap's noise.
const HOLD_FROM_DAY = 7;
const signed = (v, f) => (v === null || v === undefined ? "–" : `${v >= 0 ? "+" : ""}${f(v)}`);
const priceFmt = (v) => (v >= 1000 ? compact(v, 4) : v >= 10 ? v.toFixed(1) : v.toFixed(3));

export function mountSavings(ctx) {
  const panel = document.getElementById("panel-savings");
  const q = new URLSearchParams(location.search);
  const S = {
    base: null, sid: null, sets: {}, link: null, info: null, saver: null,
    rows: [], status: null, holdings: null, reading: false, drawQueued: false, readTimer: null,
    started: false, walletGeneration: 0, walletBusy: false,
  };
  ctx.savings = S;
  globalThis.savings = S;            // for the curious, in the console

  // ---- the world card ----------------------------------------------------
  const stateChip = h("span", { class: "chip" }, STATES.idle);
  const kpis = h("div", { class: "stats kpis" });
  const runBtn = h("button", { type: "button", class: "primary", onclick: () => toggleRun() }, "Pause");
  const resetBtn = h("button", { type: "button", class: "danger", onclick: () => resetWorld(),
                                 title: "Start this world over from its first day: the same link, prices and seed" },
    "Reset");
  const stepBtns = [1, 7, 30].map((n) => h("button", {
    type: "button", title: `Run ${n} simulated day${n > 1 ? "s" : ""}, then pause`,
    onclick: () => op(`Running ${n} day${n > 1 ? "s" : ""}`, { op: "step", days: n }),
  }, `${n} day${n > 1 ? "s" : ""}`));
  const chainBtns = ["l2", "l1"].map((name) => h("button", {
    type: "button", "aria-pressed": "false", dataset: { chain: name },
    title: name === "l1" ? "Callers pay mainnet gas: the wheel acts only on wide gaps"
      : "Callers pay a rollup's gas: the wheel closes narrow gaps too",
    onclick: () => op(`Switching the wheel to ${name.toUpperCase()} gas`, { op: "chain", name }),
  }, name.toUpperCase()));
  // The wheel's callers' gas profile: a server world's (a world in this tab has no gas profile).
  const gasGroup = h("span", { class: "seg", role: "group", "aria-label": "the wheel's gas" },
    h("span", { class: "seg-label" }, "Gas"), ...chainBtns);
  const shockUsd = h("input", { type: "number", min: "0.1", step: "0.1", value: "5", "aria-label": "shock size, $ millions",
                                dataset: { key: "savings:shock-usd" }, class: "narrow" });
  const shockDays = h("input", { type: "number", min: "1", step: "1", value: "3", "aria-label": "shock days",
                                 dataset: { key: "savings:shock-days" }, class: "narrow" });
  const shock = (side) => {
    const m = Number(shockUsd.value);
    const days = Math.max(1, Math.round(Number(shockDays.value)));
    if (!(m > 0)) return ctx.say("A shock needs a size in $ millions.", "error");
    return op(side === "buy" ? `Arming a $${m}M BUCK demand shock over ${days} days`
      : `Arming a $${m}M BUCK supply shock over ${days} days`,
    { op: "shock", side, usd: m * 1e6, days });
  };

  // The pace, live: a target number of seconds a simulated day (the world's "pace" op, days a second).
  const secondsIn = h("input", { type: "number", min: "0", step: "0.1", value: prefs.get("savings:seconds", "1"),
                                 "aria-label": "seconds per day", class: "narrow",
                                 onchange: () => setPace() });
  function setPace() {
    const secs = Number(secondsIn.value);
    if (!(secs >= 0)) return ctx.say("The pace needs a number of seconds a day (0: as fast as it runs).", "error");
    prefs.set("savings:seconds", String(secs));
    return op(secs ? `Pacing the world at ${secs} s a day` : "Running the world as fast as it goes",
              { op: "pace", days_per_second: secs ? 1 / secs : 0 });
  }

  // World settings: where, and what a new world is made of.
  const serverIn = h("input", { type: "text", "aria-label": "sim server", dataset: { key: "savings:server-in" },
                                size: 30 });
  const windowOptions = [h("option", { value: "median" }, "History, 2009 to 2014 (median inflation)"),
    h("option", { value: "flat" }, "History, 2011 to 2016 (flat prices)")];
  const cycleOption = h("option", { value: "three-phase" }, "Commodity cycles (simulated)");
  const sineOption = h("option", { value: "sine" }, "Sine waves with USD inflation");
  const pricesSel = h("select", { "aria-label": "prices", onchange: () => drawPriceOptions() },
    h("option", { value: "history" }, "History, 2020 to 2025 (high inflation)"), ...windowOptions,
    h("option", { value: "revert" }, "Reverting (historical volatility, trend removed)"), cycleOption, sineOption);
  const priceSetting = (label, min, max, value) => h("input", { type: "number", "aria-label": label,
    min, max, step: "any", value, class: "narrow" });
  const priceField = (label, input) => h("label", { class: "field" }, h("span", { class: "field-label" }, label), input);
  const noise = priceSetting("Price noise (%)", 0, 50, 0);
  const amplitude = priceSetting("Sine amplitude (%)", 0, 50, 12);
  const inflation = priceSetting("Annual USD inflation (%)", -30, 50, 2);
  const noiseField = priceField("Price noise (±%)", noise);
  const applyPrices = h("button", { type: "button", onclick: () => applyFuturePrices() }, "Apply to future prices");
  const priceAction = h("div", { class: "row" }, applyPrices);
  const periodFields = h("div", { class: "row" });
  const sineFields = h("div", {}, h("div", { class: "row" }, priceField("Sine amplitude (%)", amplitude),
    priceField("Annual USD inflation (%)", inflation)), periodFields);
  let periodInputs = {};
  function drawPriceOptions() {
    noiseField.hidden = !S.local;
    priceAction.hidden = !S.local;
    sineFields.hidden = !S.local || pricesSel.value !== "sine";
  }
  const borrowerSel = h("select", { "aria-label": "Additional simulated household", onchange: () => drawBorrowerSettings() },
    ...Object.entries(SAVINGS_BORROWERS).map(([key, preset]) => h("option", { value: key }, preset.label)));
  const borrowerField = priceField("Additional simulated household", borrowerSel);
  const customInputs = Object.fromEntries(Object.entries(CUSTOM_BORROWER_FIELDS).map(([key, field]) =>
    [key, h("input", { type: "number", min: field.min, max: field.max, step: ".01", required: true,
      value: field.value, "aria-label": field.label })]));
  const customFields = h("fieldset", { hidden: true },
    h("legend", {}, "Custom household opening finances"),
    h("div", { class: "row" }, Object.entries(CUSTOM_BORROWER_FIELDS)
      .map(([key, field]) => priceField(field.label, customInputs[key]))),
    h("p", { class: "hint" }, "The household starts with this cash in the account shown under Your savings wallet."));
  function drawBorrowerSettings() {
    customFields.hidden = !S.local || borrowerSel.value !== "custom";
  }
  const rebalanceSel = h("select", { "aria-label": "rebalance signal" },
    h("option", { value: "motion" }, "Full motion"),
    h("option", { value: "gap" }, "Persistent gap"),
    h("option", { value: "turn" }, "Gap and price turn"));
  const rebalanceField = h("label", { class: "field" }, h("span", { class: "field-label" }, "Rebalance signal"), rebalanceSel);
  const accumulationSel = h("select", { "aria-label": "Basket treatment" },
    h("option", { value: "false" }, "Standard upkeep"),
    h("option", { value: "true" }, "Accumulation sleeve (research)"),
    h("option", { value: "core" }, "Fixed commodity units"),
    h("option", { value: "timed" }, "Fixed units + timed buys (5% of spare credit, 60-day warmup)"),
    h("option", { value: "timed365" }, "Fixed units + timed buys (5% of spare credit, 365-day warmup)"));
  const accumulationField = h("label", { class: "field" },
    h("span", { class: "field-label" }, "Basket treatment"), accumulationSel);
  const chooseProtected = () => S.local && ["core", "timed", "timed365"].includes(accumulationSel.value);
  const openingBasket = h("input", { type: "number", min: 1, max: Number.MAX_SAFE_INTEGER, step: 1,
    required: true, value: DEFAULT_BASKET_OPENING_BUCK, "aria-describedby": "opening-basket-hint" });
  const publicReserve = h("input", { type: "number", min: 0, max: Number.MAX_SAFE_INTEGER,
    step: 1, required: true, value: DEFAULT_DEPOSITOR_USDC });
  const publicField = priceField("Opening depositor reserve (USDC)", publicReserve);
  const openingField = priceField("Opening basket deposit (BUCK)", openingBasket);
  const openingHint = h("p", { id: "opening-basket-hint", class: "hint" });
  const drawTreatment = () => {
    publicField.hidden = openingField.hidden = !S.local || chooseProtected();
    openingHint.hidden = !S.local;
    openingHint.textContent = chooseProtected() ? "Fixed units start with a separate 10,000 BUCK subscription from the bootstrap LP."
      : "Total opening value in commodities, split by basket weights. A smaller deposit reduces the basket’s trading depth. Other pool seeds stay fixed. The separate USDC reserve is an external endowment for optional purchases.";
    rebalanceField.hidden = chooseProtected() || (!S.local && !!S.info?.protected_core);
  };
  accumulationSel.addEventListener("change", drawTreatment);
  const defaultK = Number(DEPLOY_DEFAULTS.k0) / 1e18;
  const kIn = h("input", { type: "number", min: Number(DEPLOY_DEFAULTS.kmin) / 1e18,
    max: Number(DEPLOY_DEFAULTS.kmax) / 1e18, step: "any", required: true, value: defaultK });
  const kField = priceField("Starting K", kIn);
  const seedIn = h("input", { type: "text", "aria-label": "seed", placeholder: "default", size: 8,
                              dataset: { key: "savings:seed" } });
  // Ticks a simulated day: the whales re-pin the TOKEN/USDC pools and the arbitrageurs and the wheel
  // act at each, so more ticks track the commodities through the day more closely (and cost more).
  const ticksSel = h("select", { "aria-label": "ticks per day" },
    ...[1, 2, 4, 8, 12, 24].map((n) => h("option", { value: String(n) }, String(n))));
  const householdChoices = {
    surplus_policy: ["Surplus cash", [["adaptive", "Adaptive saving / discounted paydown"],
      ["basket", "Always invest"], ["retire", "Always retire liability"], ["discount", "Retire only at discount"]]],
    ...Object.fromEntries(["debtors", "savers", "investors"].map((role) =>
      [`initial_${role}`, [`Opening ${role}`, [0, 2, 6, 12, 24, 30, 60].map((n) => [n, String(n)])]])),
    ...Object.fromEntries(["debtor", "saver", "investor"].map((role) =>
      [`${role}_rate`, [`New ${role}s / year`, [0, 2, 3, 6, 12, 30, 60].map((n) => [n, String(n)])]])),
  };
  const householdDefaults = { surplus_policy: "adaptive", initial_debtors: 6, initial_savers: 6,
    initial_investors: 30, debtor_rate: 6, saver_rate: 6, investor_rate: 30 };
  const householdSelects = Object.fromEntries(Object.entries(householdChoices).map(([key, [label, choices]]) =>
    [key, h("select", { "aria-label": label }, ...choices.map(([value, text]) => h("option", { value: String(value) }, text)))]));
  const householdFields = Object.entries(householdChoices).map(([key, [label]]) =>
    h("label", { class: "field" }, h("span", { class: "field-label" }, label), householdSelects[key]));
  const communitySel = h("select", { "aria-label": "Opening community" },
    h("option", { value: "" }, "Choose household counts"),
    h("option", { value: "mature" }, "Mature community"));
  const communityField = priceField("Opening community", communitySel);
  const communityHint = h("p", { class: "hint" });
  const farmIn = h("input", { type: "checkbox" });
  const citizensIn = h("input", { type: "number", min: 0, max: 100000, step: 1, value: 10, required: true,
    "aria-label": "Opening citizens per investor or debtor" });
  const citizenArrivalsIn = h("input", { type: "number", min: 0, max: 10000000, step: "any",
    "aria-label": "New citizens per year" });
  const capitalIn = h("input", { type: "number", min: 1, max: 100000000, step: 1, placeholder: "$50 per citizen",
    "aria-label": "Opening operating capital (USD)" });
  const demandSel = h("select", { "aria-label": "Operating demand", onchange: () => drawOperatingSettings() },
    h("option", { value: "legacy" }, "Legacy capital-based"),
    h("option", { value: "income" }, "Income and adoption"));
  function demandSetting(key, label, min, max, step) {
    const initial = circulationDefaults[`operating_${key}`];
    const input = h("input", { type: "number", "aria-label": label, min, max, step, value: initial, required: true });
    return { key: `scenario.operating_${key}`, initial, input, field: priceField(label, input) };
  }
  const incomeSetting = demandSetting("income_usd", "Annual income per citizen (USD)", 1, 1000000, 1);
  const adoptionStart = demandSetting("adoption_start_pct", "Starting adoption (%)", 0, 100, .01);
  const adoptionEnd = demandSetting("adoption_end_pct", "Ending adoption (%)", 0, 100, .01);
  const adoptionDays = demandSetting("adoption_days", "Adoption ramp (days)", 0, 36500, 1);
  const adoptionFields = [adoptionStart, adoptionEnd, adoptionDays];
  const reserveFields = [
    demandSetting("short_days", "Citizen spending reserve (days)", 1, 365, 1),
    demandSetting("mid_days", "Citizen savings reserve (days)", 0, 365, 1),
    demandSetting("business_days", "Business reserve (days)", 1, 365, 1),
  ];
  const customerFields = [
    demandSetting("external_budget_usd", "Outside customer budget (USD)", 0, 100000000, 1),
    demandSetting("external_days", "Outside sales duration (days)", 1, 36500, 1),
  ];
  const demandFields = [incomeSetting, ...adoptionFields, ...reserveFields, ...customerFields];
  const usdcFlowsKey = "scenario.operating_usdc_flows";
  const balanceSheetIn = h("input", { type: "checkbox", onchange: () => drawOperatingSettings() });
  const matureOpeningKey = "scenario.operating_mature_opening";
  const matureOpeningIn = h("input", { type: "checkbox" });
  function balanceSetting(key, label, min, max, step, initial = establishedOperatingSettings[key] ?? "") {
    const input = h("input", { type: "number", "aria-label": label, min, max, step, value: initial, required: initial !== "" });
    return { key, initial, input, field: priceField(label, input) };
  }
  const capitalSettings = [
    balanceSetting("scenario.operating_wealth_usd", "Opening wealth per citizen (USDC)", 1, Number.MAX_SAFE_INTEGER, 1),
    balanceSetting("scenario.operating_convert_pct", "Opening cash available to convert (%)", 0, 100, .01),
    balanceSetting("scenario.operating_payroll_buffer_days", "USDC payroll reserve (days)", 0, 365, 1),
    balanceSetting("scenario.operating_citizens", "Opening citizens override", 1, 10000000, 1),
  ];
  const [wealthSetting] = capitalSettings;
  const portfolioSettings = [
    balanceSetting("scenario.operating_portfolio_pct", "BUCK portfolio target (%)", 0, 100, .01),
    balanceSetting("scenario.operating_portfolio_days", "Portfolio conversion ramp (days)", 0, 36500, 1),
    balanceSetting("scenario.operating_conversion_days", "Stop portfolio conversion after day", 0, 36500, 1),
  ];
  const [portfolioSetting] = portfolioSettings;
  const arrivalSettings = [
    balanceSetting("scenario.operating_arrival_days", "Stop citizen arrivals after day", 0, 36500, 1),
    balanceSetting("agents.HouseholdPopulationAgent.arrival_days", "Stop detailed household arrivals after day", 0, 36500, 1),
  ];
  const businessBorrowers = balanceSetting("scenario.business_borrowers", "Opening commercial borrowers", 0, 10000, 1, 0);
  const ownerReserve = balanceSetting("scenario.operating_owner_reserve_pct", "Opening proceeds for debt retirement (%)", 0, 100, 1, 0);
  const basketSaving = balanceSetting("scenario.operating_basket_saving_pct", "Adopters' saved wages put in the basket (%)", 0, 100, 1, 0);
  const ownerCohorts = balanceSetting("scenario.owner_cohorts", "Refinancing owner groups (0 = off)", 0, 8, 1, 0);
  const ownerFields = [
    balanceSetting("scenario.owner_loans_usd", "Conventional loans that may refinance (USD)", 0, 1e10, 1, 40_000_000),
    balanceSetting("scenario.owner_loans_per_year_usd", "More such loans per year (USD)", 0, 1e10, 1, 0),
    balanceSetting("scenario.owner_ltv_pct", "Loan to property value (%)", 1, 100, 1, 60),
    balanceSetting("scenario.owner_service_pct", "Yearly payments on all debt (%)", 6, 100, 1, 8),
    balanceSetting("scenario.owner_turnover_pct", "Properties sold per year (%)", 0, 100, 1, 6),
  ];
  const exitDays = balanceSetting("scenario.bootstrap_exit_days", "Withdraw opening funders over days (0 = never)", 0, 3650, 1, 0);
  const exitFields = [
    balanceSetting("scenario.bootstrap_exit_start", "Start withdrawing on day", 1, 3650, 1, 1),
    balanceSetting("scenario.bootstrap_floor_pct", "Seed deposit and commodity depth kept (%)", 0, 100, 1, 10),
  ];
  const handoverFields = [basketSaving, ownerCohorts, ...ownerFields, exitDays, ...exitFields];
  const balanceFields = [...capitalSettings, ...portfolioSettings, ...arrivalSettings, businessBorrowers, ownerReserve, ...handoverFields];
  function drawHandover() {
    for (const { field } of ownerFields) field.hidden = !(ownerCohorts.input.valueAsNumber > 0);
    for (const { field } of exitFields) field.hidden = !(exitDays.input.valueAsNumber > 0);
  }
  for (const { input } of [ownerCohorts, exitDays]) input.addEventListener("input", drawHandover);
  /** Whether a new world should receive this setting, given the others. */
  function handoverApplies(item) {
    if (!matureOpeningIn.checked) return item === basketSaving;
    if (ownerFields.includes(item)) return ownerCohorts.input.valueAsNumber > 0;
    if (item === exitDays || exitFields.includes(item)) return !chooseProtected() && exitDays.input.valueAsNumber > 0;
    return true;
  }
  const conversionRouteKey = "scenario.operating_conversion_route";
  const conversionRoute = h("select", { "aria-label": "Conversion route" },
    h("option", { value: "direct" }, "Direct BUCK/USDC"),
    h("option", { value: "routed" }, "Via a basket commodity"),
    h("option", { value: "best" }, "Best executable quote"));
  const businessBorrowerOptions = h("div", { hidden: true }, h("div", { class: "row" }, businessBorrowers.field,
    h("p", { class: "hint" }, "Commercial borrowers share a secured owner account separate from operating firms.")));
  const ownerOptions = h("div", { class: "row" }, ownerReserve.field,
    h("p", { class: "hint" }, "The pooled property owner can use this share of opening USDC proceeds to retire debt when BUCK costs at least 2% less than the commodity reference after trading costs. Reserve only money left over after other commitments. Zero keeps the owner passive."));
  const handoverOptions = h("div", {},
    h("h4", {}, "From opening funders to active issuers"),
    h("p", { class: "hint" }, "Refinancing owners replace conventional loans with BUCK when the price and K allow. Each group has a different lowest acceptable price. Payments come from wages citizens saved. When BUCK is cheap owners repay sooner. A property sale must clear its BUCK debt, funded by the buyer's bank loan."),
    h("div", { class: "row" }, [basketSaving, ownerCohorts, ...ownerFields].map(({ field }) => field)),
    h("p", { class: "hint" }, "Withdrawing the opening funders sells the bootstrap BUCK/USDC position to citizens for part of their savings. The bootstrap LP spends that money buying back and retiring its BUCK debt. The opening depositor takes its share of the basket in commodities."),
    h("div", { class: "row" }, [exitDays, ...exitFields].map(({ field }) => field)));
  const balanceOptions = h("div", { hidden: true },
    h("p", { class: "hint" }, "Per-citizen wealth funds checking, emergency savings and firms. The conversion limit protects their remaining opening cash. Firms can also reserve enough USDC for upcoming wages before buying BUCK. Payroll outside BUCK settles in USDC, and detailed households pay firms for living expenses. Outstanding bank mortgages reduce the collateral available for BUCK issuance."),
    h("div", { class: "row" }, capitalSettings.map(({ field }) => field)),
    h("p", { class: "hint" }, "The portfolio target sets intended BUCK holdings independently of the share of bills paid in BUCK. Blank cutoffs allow conversion and arrivals to continue. Zero stops them at opening."),
    h("div", { class: "row" }, portfolioSettings.map(({ field }) => field), priceField("Conversion route", conversionRoute)),
    h("label", { class: "inline" }, matureOpeningIn, "Fund mature operating balances at opening"),
    h("p", { class: "hint" }, "Opening citizens and firms buy BUCK at 1:1 with available USDC to fund their reserves and full portfolio targets. They buy directly from separate insured asset owners who take on BUCK debt before day zero. Later arrivals convert through the selected market route."),
    ownerOptions, handoverOptions, h("div", { class: "row" }, arrivalSettings.map(({ field }) => field)), businessBorrowerOptions);
  const balanceSettings = h("div", {}, h("label", { class: "inline" }, balanceSheetIn, "Model USDC conversion balance sheets"), balanceOptions);
  const reserveHint = h("p", { class: "hint", "aria-live": "polite" });
  function drawReserveHint() {
    ownerOptions.hidden = handoverOptions.hidden = !matureOpeningIn.checked;
    drawHandover();
    const fields = [incomeSetting, ...adoptionFields, ...reserveFields];
    if (fields.some(({ input }) => !input.validity.valid)) {
      reserveHint.textContent = "";
      return;
    }
    const [income, start, end, days, ...buffers] = fields.map(({ input }) => input.valueAsNumber);
    const target = (share) => reservePerCitizen(income, share, ...buffers).toFixed(2);
    const path = days && start !== end ? `from ${target(start)} to ${target(end)}` : target(end);
    const portfolio = wealthSetting.input.valueAsNumber * portfolioSetting.input.valueAsNumber / 100;
    reserveHint.textContent = `Citizens and businesses together aim to hold about ${path} BUCK in reserves per citizen. `
      + (matureOpeningIn.checked
        ? (Number.isFinite(portfolio) ? `The opening also targets ${usd(portfolio)} per citizen for the full BUCK portfolio. ` : "")
          + "Opening purchases depend on available cash and insured credit."
        : "Actual balances depend on available cash and how much the market can sell.");
  }
  matureOpeningIn.addEventListener("change", drawReserveHint);
  wealthSetting.input.addEventListener("input", drawReserveHint);
  portfolioSetting.input.addEventListener("input", drawReserveHint);
  for (const { input } of demandFields) input.addEventListener("input", drawReserveHint);
  function setAdoption(start, end, days) {
    adoptionStart.input.value = start;
    adoptionEnd.input.value = end;
    adoptionDays.input.value = days;
    drawReserveHint();
  }
  function zeroGrowth() {
    if (!adoptionEnd.input.reportValidity()) return;
    const end = adoptionEnd.input.value;
    setAdoption(end, end, 0);
    for (const role of ["debtor", "saver", "investor"]) householdSelects[`${role}_rate`].value = "0";
    citizenArrivalsIn.value = "0";
    drawCitizenArrivalDefault();
  }
  const adoptionSettings = h("div", { hidden: true },
    h("p", { class: "hint" }, "Adoption is the share of payments in BUCK. Income sets the payroll budget at $1 per BUCK. "
      + "Adoption changes linearly over the ramp. A zero-day ramp uses ending adoption immediately."),
    h("div", { class: "row" }, adoptionFields.map(({ field }) => field)),
    h("div", { class: "row" }, reserveFields.map(({ field }) => field)), reserveHint,
    h("div", { class: "row", role: "group", "aria-label": "Adoption presets" },
      h("button", { type: "button", onclick: () => setAdoption(adoptionStart.initial, adoptionEnd.initial, adoptionDays.initial) },
        "Steady adoption"),
      h("button", { type: "button", onclick: () => setAdoption(2, 10, 730) }, "Slow adoption"),
      h("button", { type: "button", onclick: () => setAdoption(2, 10, 90) }, "Rapid adoption"),
      h("button", { type: "button", onclick: zeroGrowth }, "Zero growth")),
    h("p", { class: "hint" }, "Zero growth holds ending adoption and stops new household and citizen arrivals. Scheduled exits still apply."),
    h("div", { class: "row" }, customerFields.map(({ field }) => field)),
    h("p", { class: "hint" }, "Outside customers buy from businesses in USDC. They spend this separate budget evenly from the first operating day, then stop. Zero disables outside sales."),
    balanceSettings);
  const capitalHint = h("p", { class: "hint" });
  function drawCommunity() {
    const mature = communitySel.value === "mature";
    for (const [key, select] of Object.entries(householdSelects)) {
      if (key.startsWith("initial_")) select.closest("label").hidden = mature;
    }
    communityHint.hidden = !mature;
    businessBorrowerOptions.hidden = !mature;
    const roster = maturePopulation.opening_members;
    const total = roster.reduce((n, m) => n + (m.represented ?? 1), 0);
    communityHint.textContent = `${total} households share ${roster.length} accounts, from first homes to retirement. `
      + "Two owners plan sales on days " + roster.filter((m) => m.sale_day).map((m) => m.sale_day).join(" and ")
      + ". Each group acts together. Your featured household remains separate.";
    const opening = mature ? `$${matureCapital.toLocaleString("en-US")} total` : "$50 per citizen";
    capitalIn.placeholder = opening;
    capitalHint.textContent = "Blank arrivals use the citizen multiplier times the combined investor and debtor "
      + "arrival rates. Enter zero for no arrivals. "
      + (balanceSheetIn.checked ? "The balance sheet below sets opening capital per citizen." : `Blank capital provides ${opening}.`)
      + " New citizens bring the same starting amount per person."
      + (demandSel.value === "legacy" ? " With fixed total capital, adding more opening citizens divides the same payroll among more people." : "");
  }
  function drawOperatingSettings() {
    const income = demandSel.value === "income";
    incomeSetting.field.hidden = adoptionSettings.hidden = !income;
    if (!income) balanceSheetIn.checked = false;
    if (!balanceSheetIn.checked) matureOpeningIn.checked = false;
    balanceOptions.hidden = !balanceSheetIn.checked;
    capitalIn.disabled = balanceSheetIn.checked;
    drawReserveHint();
    drawCommunity();
  }
  function loadOperatingSettings(sets) {
    communitySel.value = sets["scenario.community"] ?? "";
    const farm = sets["scenario.operating_farm"] ?? (communitySel.value === "mature");
    farmIn.checked = farm === true || farm === "true";
    demandSel.value = S.local && Number(sets[incomeSetting.key]) > 0 ? "income" : "legacy";
    for (const { key, initial, input } of demandFields) input.value = sets[key] ?? initial;
    balanceSheetIn.checked = [true, "true"].includes(sets[usdcFlowsKey]);
    matureOpeningIn.checked = [true, "true"].includes(sets[matureOpeningKey]);
    for (const { key, initial, input } of balanceFields) input.value = sets[key] ?? initial;
    conversionRoute.value = sets[conversionRouteKey] ?? "direct";
    S.carried = Object.fromEntries(Object.keys(carriedSettings).filter((key) => sets[key] !== undefined).map((key) => [key, sets[key]]));
    citizensIn.value = sets["scenario.citizens_per_household"] ?? 10;
    citizenArrivalsIn.value = sets["scenario.citizen_arrival_rate"] ?? "";
    capitalIn.value = sets["scenario.operating_capital_usd"] ?? "";
    drawOperatingSettings();
  }
  function applyEstablishedSettings() {
    loadOperatingSettings(growthSettings);
    for (const role of ["debtor", "saver", "investor"]) householdSelects[`${role}_rate`].value = "0";
    drawCitizenArrivalDefault();
  }
  communitySel.addEventListener("change", () => {
    farmIn.checked = communitySel.value === "mature";
    drawCommunity();
  });
  function drawCitizenArrivalDefault() {
    const rate = defaultCitizenArrivalRate(citizensIn.valueAsNumber || 0, {
      investor_rate: Number(householdSelects.investor_rate.value),
      debtor_rate: Number(householdSelects.debtor_rate.value),
    });
    citizenArrivalsIn.placeholder = String(rate);
  }
  citizensIn.addEventListener("input", drawCitizenArrivalDefault);
  for (const key of ["investor_rate", "debtor_rate"]) {
    householdSelects[key].addEventListener("change", drawCitizenArrivalDefault);
  }
  const operatingSettings = h("fieldset", {},
    h("legend", {}, "Citizen and business economy"),
    h("button", { type: "button", onclick: applyEstablishedSettings }, "Use the default economy's settings"),
    h("div", { class: "row" },
      priceField("Opening citizens per investor or debtor", citizensIn),
      priceField("New citizens per year", citizenArrivalsIn),
      priceField("Opening operating capital (USD)", capitalIn),
      h("button", { type: "button", onclick: () => { citizensIn.value = "1000"; drawCitizenArrivalDefault(); } },
        "Use 1,000 per investor or debtor")),
    capitalHint,
    h("label", { class: "inline" }, farmIn, "Track one example farm in place of the large business group"),
    h("p", { class: "hint" }, "The farm uses 10% of operating capital. Its payroll and supplier accounts are separate from the farm land mortgage."),
    h("div", { class: "row" }, priceField("Operating demand", demandSel), incomeSetting.field), adoptionSettings);
  const worldLink = h("code", { class: "wrap" });
  const newWorldHint = h("p", { class: "hint" });
  const growthButton = h("button", { type: "button", hidden: true, onclick: () => {
    if (confirm("Start the default growing economy? This replaces the current world and its opening settings.")) startWorld({ ...growthSettings });
  } }, "Default growing economy");
  const worldSettings = h("details", {}), moreConditions = h("details", {});
  fill(worldSettings, h("summary", {}, "World settings"),
    h("div", { class: "form" },
      h("label", { class: "field" }, h("span", { class: "field-label" }, "Sim server"),
        h("span", { class: "row" }, serverIn,
          h("button", { type: "button", onclick: () => { prefs.set("savings:server", serverIn.value.trim()); connect(); } },
            "Connect"))),
      h("div", { class: "row" },
        h("label", { class: "field" }, h("span", { class: "field-label" }, "Prices"), pricesSel), kField,
        h("label", { class: "field" }, h("span", { class: "field-label" }, "Seed"), seedIn),
        h("label", { class: "field" }, h("span", { class: "field-label" }, "Ticks / day"), ticksSel)),
      h("div", { class: "row" }, noiseField), sineFields, priceAction,
      fill(moreConditions, h("summary", {}, "More opening conditions"),
        h("p", { class: "hint" }, "These set the world's first day. Use Steer the economy to change a running world."),
        h("div", { class: "row" }, rebalanceField, accumulationField, openingField, publicField), openingHint,
        h("h3", { class: "grid-title" }, "Simulated households"),
        communityField, communityHint,
        h("div", { class: "row" }, ...householdFields),
        borrowerField, customFields, operatingSettings),
      h("div", { class: "row" },
        h("button", { type: "button", class: "danger", onclick: () => newWorld() }, "New world"), growthButton),
      newWorldHint, worldLink));

  const noServer = h("div", { class: "notice", hidden: true });
  const oldSettings = h("div", { class: "notice", role: "status", hidden: true },
    "The default economy has changed since this browser saved its settings, so this world uses the new default. ",
    h("button", { type: "button", onclick: () => {
      if (confirm("Start a world with your saved settings? This replaces the current world.")) startWorld(jsonPref("savings:sets", {}));
    } }, "Use my saved settings"));
  const noOwners = h("div", { class: "notice", role: "status", hidden: true },
    "This world has no property owners. Nobody redeems BUCKs when they are cheap or issues more when they are dear, "
      + "so K can run to its limit. ",
    h("button", { type: "button", onclick: () => {
      const kept = ["scenario.basket_opening_buck", "scenario.opening_depositor_usdc", "scenario.seed", "scenario.custom_borrower", "deploy.k0"];
      if (confirm("Start the default growing economy? It keeps your opening basket, starting K, seed and household. This replaces the current world.")) {
        startWorld({ ...growthSettings, ...Object.fromEntries(kept.filter((key) => S.sets[key] != null).map((key) => [key, S.sets[key]])) });
      }
    } }, "Start again with owners"));
  const diagnosticsButton = h("button", { type: "button", hidden: true, disabled: true,
    title: "Save settings, daily markets and simulated household finances as JSON on this device.",
    onclick: () => download(`buck-savings-day-${S.rows.at(-1).day}.json`, JSON.stringify(savingsDiagnostics(S))),
  }, "Download diagnostics");
  const worldCard = h("div", { class: "card" },
    h("div", { class: "card-head" }, h("h2", {}, "The savings world"), stateChip),
    noServer, oldSettings, noOwners,
    kpis,
    h("div", { class: "row ctl" }, runBtn, resetBtn, h("span", { class: "seg-label" }, "Step"), ...stepBtns,
      gasGroup),
    h("div", { class: "row ctl" },
      h("label", { class: "inline", title: "The world's pace: at most one simulated day each this many seconds "
        + "(0: as fast as it runs). A day that takes longer to compute runs at its own speed." },
        "Pace", secondsIn, "s / day"), diagnosticsButton),
    h("div", { class: "row ctl" },
      h("span", { class: "seg-label" }, "Shock"),
      h("button", { type: "button", title: "Someone buys BUCK with USDC, uncapped, over the days",
                    onclick: () => shock("buy") }, "BUCK demand"),
      h("button", { type: "button", title: "Someone issues BUCK and sells it for USDC, over the days",
                    onclick: () => shock("sell") }, "BUCK supply"),
      h("label", { class: "inline" }, "$", shockUsd, "M over"), h("label", { class: "inline" }, shockDays, "days")),
    worldSettings);

  // ---- the saver's card --------------------------------------------------
  const saveUsd = h("input", { type: "number", min: "1", step: "any", value: "10000", "aria-label": "dollars to save",
                               dataset: { key: "savings:usd" } });
  const tokenSel = h("select", { "aria-label": "token to save in", dataset: { key: "savings:token" } });
  const tokenField = priceField("In", tokenSel);
  const saveBtn = h("button", { type: "button", class: "primary", onclick: () => save() }, "Save");
  const keyLine = h("p", { class: "hint" });
  const receiptsBox = h("div", {});
  const balancesBox = h("div", {});
  const householdPosition = h("div", {});
  const householdSelector = h("select", { "aria-label": "household basket position", onchange: () => {
    positionMember = householdSelector.value;
    drawHouseholdPosition(S.rows.at(-1));
  } });
  let householdRoster = "", positionMember = null;
  const investorSummary = h("p", { class: "hint", hidden: true });
  const householdCard = h("div", { class: "card" }, h("h3", {}, "Simulated household basket positions"),
    investorSummary,
    priceField("Simulated household", householdSelector),
    householdPosition, h("p", { class: "hint" }, "Basis is the BUCK deposited for open receipts. "
      + "The share mark values them before exit costs. The balance sheet expresses that mark in USD."));
  const borrowerTitle = h("h4", {});
  const borrowerDetails = h("div", {});
  const borrowerBooks = householdStatementView();
  const statementDetails = h("details", { id: "household-statements" },
    h("summary", {}, "Financial statements"), borrowerBooks.element);
  const booksStatus = h("p", { class: "hint", role: "status" });
  const householdScope = h("p", { class: "hint" });
  const financesSelector = h("select", { "aria-label": "household finances", onchange: () => {
    S.books.selection += 1;
    Object.assign(S.books, { target: financesSelector.value, selected: null, rows: [] });
    drawHouseholdBooks();
    refreshHouseholdBooks();
  } });
  const borrowerChart = lineChart({ title: "Debt remaining (USD)", fmt: dollars, series: [
    { label: "Mortgage", color: S1 }, { label: "Mortgage + marked BUCK debt", color: S2 },
    { label: "Conventional mortgage", color: S4, dash: true },
  ], note: "A fall in the dollar value of BUCK reduces marked debt even if the household repays no principal." });
  const worthChart = lineChart({ title: "Net worth including property (USD)", fmt: dollars, series: [
    { label: "BUCK household", color: S1 }, { label: "Conventional household", color: S4, dash: true },
  ] });
  const reportBox = h("div", { hidden: true }, borrowerTitle, borrowerDetails,
    h("div", { class: "chart-grid" }, borrowerChart.el, worthChart.el), statementDetails);
  const borrowerCard = h("section", { class: "card", id: "household-finances", hidden: true },
    h("h3", {}, "Household finances"),
    householdScope,
    h("div", { class: "row" }, priceField("Simulated household", financesSelector),
      h("button", { type: "button", onclick: () => {
        worldSettings.open = moreConditions.open = true;
        borrowerSel.value = "custom";
        drawBorrowerSettings();
        customInputs.property.focus();
      } }, "Set up a custom household")),
    booksStatus, reportBox, ownerLabourPanel(() => S));
  const forecastBox = h("div", { class: "card", hidden: true });
  const rebalancesBox = h("div", { class: "card", hidden: true });
  const operatingMode = h("p", { class: "hint" });
  const openingGuide = h("p", { class: "hint", hidden: true },
    "To keep your settings and start with existing balances, open World settings and More opening conditions, check ",
    h("strong", {}, "Fund mature operating balances at opening"), " and select New world. This resets the run.");
  const operatingPopulation = h("p", { class: "hint" });
  const adoptionChart = lineChart({ title: "BUCK adoption and K", fmt: pct2, series: [
    { label: "Payroll in BUCK", color: S1 }, { label: "K", color: S3 }],
    note: "Adoption sets the share of operating payments in BUCK. The controller adjusts K in response to market prices." });
  const balancesChart = lineChart({ title: "Operating wallets (BUCK)", fmt: bucks, series: [
    { label: "Liquid balances", color: S1 }, { label: "Reserve target", color: S4, dash: true }],
    note: "Includes citizen working cash, emergency savings and business reserves. A target can exceed available funds." });
  const circulationCharts = h("div", { class: "chart-grid", hidden: true }, balancesChart.el, adoptionChart.el);
  const supply = supplyChart();
  const ownership = supplyChart({ basket: true });
  let pendingDepositor = null;
  const depositor = openingDepositorPanel(async (order) => {
    const link = S.link, rows = S.rows;
    if (!S.local || link?.state !== "live") throw new Error("Wait for a live local world");
    const state = await link.call("sim_opening_depositor", [order]);
    if (link !== S.link || rows !== S.rows) return null;
    pendingDepositor = { rows, state };
    return state;
  });
  const operatingBalances = h("dl", { class: "kv" });
  const operatingFlows = h("dl", { class: "kv" });
  const openingRefusal = h("p", { class: "hint", hidden: true });
  const openingBalances = h("dl", { class: "kv" });
  const ownerDecision = h("p", { class: "hint", hidden: true });
  const matureOpening = h("section", { hidden: true, "aria-labelledby": "mature-opening-title" },
    h("h4", { id: "mature-opening-title" }, "Mature opening settlement"), openingRefusal, openingBalances, ownerDecision);
  const handoverBalances = h("dl", { class: "kv" });
  const handover = h("section", { hidden: true, "aria-labelledby": "handover-title" },
    h("h4", { id: "handover-title" }, "Active issuers and opening funders"), handoverBalances);
  const conversionRows = h("tbody");
  const routedConversionCounts = h("dl", { class: "kv" });
  const tradeDiagnostics = h("details", { hidden: true }, h("summary", {}, "Operating trade diagnostics"),
    h("p", { class: "hint" }, "Requests count the same shortfall again on each retry. "
      + "Cash and pool depth limit the amount quoted. Only fills count toward completed trades. "
      + "All rows except today’s fills are cumulative."),
    h("div", { class: "table-wrap" }, h("table", { "aria-label": "Operating conversion orders" },
      h("thead", {}, h("tr", {}, ["Trade input", "Buy BUCK (USDC)", "Sell BUCK (BUCK)"]
        .map((label, i) => h("th", { scope: "col", class: i ? "r" : "" }, label)))), conversionRows)),
    routedConversionCounts);
  const businessRows = h("tbody");
  const firmSelect = h("select", { "aria-label": "Business account", onchange: drawFirm });
  const firmLedger = h("dl", { class: "kv" });
  const firmBooks = h("div", { hidden: true }, priceField("Business account", firmSelect),
    h("p", { class: "hint" }, "Each account covers the whole group. Payments and receipts are cumulative."), firmLedger);
  const operatingCard = h("section", { class: "card operating-economy", hidden: true, "aria-labelledby": "operating-economy-title" },
    h("h3", { id: "operating-economy-title" }, "Citizen and business economy"),
    operatingMode, openingGuide, operatingPopulation, matureOpening, handover,
    h("h4", {}, "Operating balances"), operatingBalances,
    h("h4", {}, "Cumulative flows"), operatingFlows, tradeDiagnostics,
    h("details", {}, h("summary", {}, "Business groups"),
      h("div", { class: "table-wrap" }, h("table", {},
        h("thead", {}, h("tr", {}, ["Group", "Businesses", "BUCK held", "Reserve target (days)"]
          .map((label, i) => h("th", { scope: "col", class: i ? "r" : "" }, label)))),
        businessRows)), firmBooks));
  // How a saving works on the world's basket (the equity basket; the pro-rata one is retired).
  const HOW = {
    equity: ["Saving mints the TOKEN at its market price (the world's TOKENs are faucets), ",
      "deposits it and takes a receipt: shares of the basket's equity.  The basket draws K of credit ",
      "against it and its wheel places it in the pools; redeeming pays your shares' value in BUCK, less ",
      "the treasury's quarter of any gain.  Your key is registered as an identity (with the world's issuer) ",
      "before its first redemption: only identities may hold BUCK."],
    protectedCore: "Saving uses the household’s cash above its reserve to buy BUCK. The basket keeps the deposited BUCK "
      + "and borrows BUCK to buy the fixed commodity units for the receipt. Withdrawals depend on available cash and sale proceeds.",
  };
  const howLine = h("p", { class: "hint" }, HOW.equity);
  const walletScope = h("p", { class: "hint" });
  const walletStatus = h("p", { class: "hint", hidden: true });
  const walletCard = h("div", { class: "card" },
    h("div", { class: "card-head" }, h("h2", {}, "Your savings wallet")),
    walletScope,
    keyLine,
    h("div", { class: "row" },
      h("label", { class: "field" }, h("span", { class: "field-label" }, "Save (USD)"), saveUsd),
      tokenField, saveBtn),
    howLine, walletStatus,
    receiptsBox, balancesBox);

  // ---- the charts --------------------------------------------------------
  const charts = {
    householdNet: lineChart({ title: "Households: financial net worth (USD)", fmt: dollars, series: [
      { label: "BUCK route", color: S1 }, { label: "untouched mortgage", color: S2 }],
      note: "Arrived households only, with the same starting cash and income. Includes basket assets, insurance "
        + "principal and unpaid expenses; excludes the insured property common to both paths. Basket shares "
        + "are marked before exit costs; pro-rata receipts use principal. New arrivals change the totals." }),
    householdMortgage: lineChart({ title: "External mortgages remaining (USD)", fmt: dollars, series: [
      { label: "BUCK route", color: S1 }, { label: "untouched mortgage", color: S2 }] }),
    householdFlows: lineChart({ title: "Households: cumulative allocation", fmt: bucks, series: [
      { label: "investment purchases (USD)", color: S1 }, { label: "liabilities retired (BUCK)", color: S2 }],
      note: "Purchases include BUCK kept in wallets while investors wait to deposit. The two lines use different currencies." }),
    householdBasket: lineChart({ title: "Households: open basket positions (BUCK)", fmt: bucks, series: [
      { label: "capital at risk", color: S1 }, { label: "share mark", color: S2 }],
      note: "Remaining deposit basis and current share mark, before exit costs. Deposits and redemptions "
        + "change these totals; their difference is the mark on open positions, not realized profit." }),
    buck: lineChart({ title: "BUCK", ref: 1, fmt: f3, series: [
      { label: "USD per BUCK (pool)", color: S1 }, { label: "the basket, in BUCK", color: S2 }],
      note: "K steers the basket's BUCK price to 1; the BUCK/USDC pool says what a BUCK fetches." }),
    k: lineChart({ title: "K: credit per unit of insured value", fmt: f4, ref: 0.5, series: [{ label: "K", color: S3 }],
      note: "The guide marks 0.5. Mortgages need a K near their share of the property's value to refinance fully." }),
    index: lineChart({ title: "The savings index", ref: 1, fmt: f4, series: [
      { label: "share mark", color: S1 }, { label: `its commodities, held from day ${HOLD_FROM_DAY}`, color: S4, dash: true }],
      note: "The basket share price in BUCK, before withdrawal costs, compared with holding its declared commodities." }),
    wheel: lineChart({ title: "The work wheel (cumulative)", fmt: dollars, series: [
      { label: "to depositors", color: S1 }, { label: "to callers", color: S2 }, { label: "gas", color: S4 }],
      note: "Consistency cycles through TOKEN/USDC, TOKEN/BUCK and BUCK/USDC: the harvest reaches the depositors." }),
    ops: lineChart({ title: "The undertakings' open books (BUCK)", fmt: bucks, series: [
      { label: "issued", color: S1 }, { label: "absorbed", color: S2 }],
      note: "BUCK the undertakings have issued at a premium and not yet bought back, and BUCK bought at a "
        + "discount and not yet sold back." }),
    earned: lineChart({ title: "What the desks earned over holding (BUCK)", ref: 0, fmt: bucks, series: [
      { label: "the monetary desk", color: S1 }, { label: "the undertakings", color: S2 }],
      note: "Each desk's book -- what it owns, less what it has drawn -- against the commodities it started "
        + "with simply held, at the same prices: above zero, operating has paid." }),
    credit: lineChart({ title: "The basket's credit (BUCK)", fmt: bucks, series: [
      { label: "equity", color: S1 }, { label: "lien", color: S2 }, { label: "liquidity", color: S3 }],
      note: "The depositors' equity; the BUCK the basket has drawn (at most K times that equity) to pair "
        + "its commodities in the pools; the BUCK it keeps ready for exits." }),
    machineSteps: lineChart({ title: "What the basket's wheel did (cumulative BUCK)", fmt: bucks, series: [
      { label: "paired", color: S1 }, { label: "sold", color: S2 }, { label: "bought", color: S3 }],
      note: "A deposit is paired at once with BUCKs the basket issues beside it: nothing is sold to place "
        + "it.  After that each commodity is worked on its own toward its target: one above it is sold "
        + "and one below it bought, held back while its price is still parting from the others and then "
        + "released at a steady rate.  The basket's credit carries the difference between the two." }),
    protectedDebt: lineChart({ title: "Outstanding principal (BUCK)", fmt: bucks, ref: 0, series: [
      { label: "Core debt", color: S1 }, { label: "Overlay debt", color: S2 }],
      note: "Core debt financed the required units. Overlay debt financed extra inventory." }),
    deskOps: lineChart({ title: "The desk's operations (cumulative BUCK)", fmt: bucks, series: [
      { label: "absorbed (Q1)", color: S1 }, { label: "retired (Q2)", color: S2 },
      { label: "supplied (Q3)", color: S3 }, { label: "issued (Q4)", color: S4 }],
      note: "Q1 buys cheap BUCK with the desk's reserve, Q3 sells it back when BUCK is dear: supply "
        + "unchanged.  Q4 issues when BUCK stays dear, Q2 retires when it stays cheap." }),
    machineSignal: lineChart({ title: "The desk's signal: BUCK over its basket (%)", ref: 0, fmt: pct2, series: [
      { label: "premium (as last sampled)", color: S1 }],
      note: "Above zero BUCK is dear, and the desk supplies or issues; below, cheap, and it absorbs or "
        + "retires.  It acts only beyond an outer band, and outright only once the reading has stayed "
        + "beyond it for days on end (the Desk signal above counts them)." }),
    deskInv: lineChart({ title: "The desk's inventory (BUCK)", fmt: bucks, series: [
      { label: "BUCK it holds", color: S1 }, { label: "BUCK it has issued", color: S2 }],
      note: "What its operations have left it holding: read it beside what it earned -- a desk that "
        + "damps BUCK by holding a position it could never unwind has moved the loss, not removed it." }),
  };
  const leanGrid = h("div", { class: "chart-grid small" });
  S.lean = [];
  const leanTitle = h("h3", { class: "grid-title" },
    "The basket's lean against price: each commodity's weight, % (actual, leaned target, declared)");
  const legacyBasket = h("div", {});
  fill(legacyBasket, h("div", { class: "stack" },
    h("h3", { class: "grid-title" }, "The basket: its credit, and what its wheel did"),
    h("div", { class: "chart-grid" }, charts.credit.el, charts.machineSteps.el), leanTitle, leanGrid));
  const coreRows = h("tbody");
  const coreBalances = h("p", { class: "hint" });
  const coreCard = h("section", { class: "card", hidden: true, "aria-labelledby": "protected-core-title" },
    h("h3", { id: "protected-core-title" }, "Protected commodity core"), coreBalances,
    h("div", { class: "table-wrap" }, h("table", { "aria-label": "Protected commodity units" },
      h("thead", {}, h("tr", {}, ["Commodity", "Required units", "Recorded units", "Vault custody", "Extra inventory"]
        .map((label, i) => h("th", { scope: "col", class: i ? "r" : null }, label)))), coreRows)));
  const coreDebtBox = h("div", { hidden: true }, charts.protectedDebt.el);
  const commodityGrid = h("div", { class: "chart-grid small" });
  S.commodity = [];

  const steer = steerPanel(steerWorld);
  // Where the world runs decides the intro: a sim server's economy, or this tab's (connect()).
  const intro = h("p", { class: "intro" });
  const describe = (local) => fill(intro, local
    ? ["The Alberta Buck economy runs in this tab. Choose the population, any additional household, and commodity prices under ",
       "World settings. Watch households refinance, save and invest as TOKEN, BUCK and USDC prices move. ",
       "Use the shock controls or save with the simulated wallet. A reload starts a new world.",
       ctx.savingsOnly ? "" : "  It is a separate world from the other tabs', on a clock of its own."]
    : ["A whole Alberta Buck economy runs on a server: five years of real commodity ",
       "prices (or their reverting twins: the same commodities cycling, trend removed), the BuckBasket and ",
       "its work wheel, the monetary desk and the undertakings, K, arbitrageurs pinning every TOKEN to its ",
       "commodity, depositors and retirees.  Watch it day by day, shock it, and save in it: the basket harvests the commodities' ",
       "cycles and the gaps between BUCK, USDC and the TOKENs for its depositors.",
       ctx.savingsOnly ? "" : "  It is a separate world from the other tabs', which runs in your browser on a "
         + "clock of its own."]);
  fill(panel,
    intro,
    ctx.savingsOnly ? h("p", { class: "hint" }, "The sandbox's other tools -- an identity issuer, wallets ",
      "and payments, insured credit, what an observer of the chain sees -- run in your browser, in a small ",
      "world of their own: ", h("a", { href: "https://sandbox.albertabuck.ca/" }, "sandbox.albertabuck.ca"), ".")
      : null,
    h("div", { class: "cols savings-cols" },
      h("div", { class: "stack" }, worldCard, steer.el, walletCard, householdCard),
      h("div", { class: "stack" },
        coreCard, forecastBox, rebalancesBox,
        h("div", { class: "chart-grid" }, charts.buck.el, charts.index.el, charts.wheel.el, charts.k.el),
        supply.el, ownership.el, depositor.el, circulationCharts, operatingCard),
      h("section", { class: "stack", id: "household-summary", "aria-labelledby": "household-summary-title" },
        h("h3", { class: "grid-title", id: "household-summary-title" }, "Households: refinancing and investing"),
        charts.householdNet.el, charts.householdMortgage.el, charts.householdFlows.el, charts.householdBasket.el),
      borrowerCard,
      h("div", { class: "stack savings-market-detail" },
        coreDebtBox, legacyBasket,
        h("h3", { class: "grid-title" }, "The desks: what they did, and what it earned"),
        h("div", { class: "chart-grid" }, charts.machineSignal.el, charts.deskOps.el, charts.earned.el,
          charts.deskInv.el, charts.ops.el),
        h("h3", { class: "grid-title" }, "Commodity prices: reference, TOKEN/USDC and via BUCK"),
        commodityGrid)));

  // ---- behaviour ---------------------------------------------------------

  async function op(label, msg) {
    if (!S.link) return undefined;
    return ctx.act(label, async () => {
      await S.link.op(msg);
      setTimeout(pollStatus, 300);
    }, msg.op === "step" ? `${label}: queued for the day's end.` : "Queued for the day's end.");
  }

  // Rebuild this world from its first day, on the server, in place: everyone
  // watching its link sees it start over.  A world that has run its course
  // has no day left to take the op, so a fresh connection rebuilds it.
  function resetWorld() {
    if (!S.link) return undefined;
    if (!confirm("Reset this world to its first day?  Everyone watching its link sees it start over, "
      + "and savings in it are gone.")) return undefined;
    if (S.link.state === "done") return connect(S.sets);
    return op("Resetting the world", { op: "reset" });
  }

  // The server said the world starts over: forget the old one's days, its
  // key's holdings and its receipts, and wait for the new one's first frame.
  function forgetWorld() {
    S.rows = [];
    S.info = null;
    clearWallet();
    clearPriceViews();
    clearHouseholdBooks();
    steer.clear();
    keepReceipts([]);
    S.commodity = [];
    commodityGrid.replaceChildren();
    S.lean = [];
    leanGrid.replaceChildren();
    draw();
  }

  /** Change the running world and keep the change for a later new world. */
  async function steerWorld(sets) {
    await S.link.op({ op: "tune", sets });
    for (const [key, value] of Object.entries(sets)) {
      if (key in carriedSettings) S.carried[key] = value;
      // A world that opened by ramping up does so again, to the new level.
      const ramps = adoptionDays.input.valueAsNumber > 0;
      if (key === adoptionEnd.key) setAdoption(ramps ? adoptionStart.input.value : value, value, ramps ? adoptionDays.input.value : 0);
      if (key === "scenario.citizen_arrival_rate") citizenArrivalsIn.value = value;
      const item = [...demandFields, ...balanceFields].find((field) => field.key === key);
      if (item && key !== adoptionEnd.key) item.input.value = value;
    }
    drawReserveHint();
    if (S.status?.paused) pollStatus();
  }

  function toggleRun() {
    const paused = S.status?.paused;
    return op(paused ? "Running the world" : "Pausing the world", { op: paused ? "resume" : "pause" });
  }

  function clearWallet() {
    clearTimeout(S.readTimer);
    Object.assign(S, { saver: null, holdings: null, reading: false, walletBusy: false,
      walletGeneration: S.walletGeneration + 1 });
  }

  function connect(worldSettings) {
    S.link?.close();
    S.rows = [];
    S.info = null;
    clearWallet();
    clearPriceViews();
    clearHouseholdBooks();
    steer.clear();
    S.commodity = [];
    commodityGrid.replaceChildren();
    S.lean = [];
    leanGrid.replaceChildren();
    // The world runs in this tab (a Web Worker on webevm) unless a server is asked for (?sim=), named
    // under World settings, or serves this page; ?sim=local insists on the tab.
    const saved = prefs.get("savings:server", "");
    S.local = q.get("sim") === "local" || (!q.get("sim") && !saved && !ctx.simServer);
    S.base = S.local ? "local" : serverBase({ param: q.get("sim"), configured: ctx.simServer, saved, location });
    ctx.savingsLocal = S.local;
    describe(S.local);
    ctx.onSavingsWorld?.();
    serverIn.value = S.local ? "" : S.base;
    S.sid = q.get("world") || prefs.get("savings:sid", "") || newSid();
    prefs.set("savings:sid", S.sid);
    const defaults = S.local && !q.has("world") ? growthSettings : {};
    const savedSets = jsonPref("savings:sets", null);
    const outdated = S.local && !worldSettings && savedSets && prefs.get("savings:defaults", "") !== defaultsStamp;
    oldSettings.hidden = !outdated;
    S.sets = { ...(worldSettings ?? (outdated ? growthSettings : savedSets) ?? defaults) };
    if (S.local) S.sets["scenario.borrower"] ||= "custom";
    if (S.local && !worldSettings) {
      // Opening the tab starts with the historical tape even after a previous experiment.
      delete S.sets["scenario.prices"];
      delete S.sets["scenario.price_noise_pct"];
    }
    borrowerField.hidden = !S.local;
    operatingSettings.hidden = !S.local;
    communityField.hidden = !S.local;
    if (!S.local) {
      delete S.sets["scenario.community"];
      delete S.sets["scenario.operating_farm"];
    }
    loadOperatingSettings(S.sets);
    noOwners.hidden = !S.local || Number(S.sets["scenario.owner_cohorts"]) > 0;
    accumulationField.hidden = !S.local;
    kField.hidden = growthButton.hidden = !S.local;
    tokenField.hidden = S.local;
    walletScope.textContent = S.local
      ? "Use the selected opening household’s USD cash to buy BUCK and save it in the basket."
      : "Make deposits and withdrawals from your own simulated wallet.";
    rebalanceSel.value = S.sets["machine.rebalance_mode"] ?? "motion";
    const timed = String(S.sets["machine.accumulation_enabled"]) === "true";
    const timedMode = Number(S.sets["machine.sleeve_warmup_days"]) === 365 ? "timed365" : "timed";
    accumulationSel.value = String(S.sets["machine.protected_core"]) === "true"
      ? (timed ? timedMode : "core") : String(timed);
    drawTreatment();
    kIn.value = S.sets["deploy.k0"] ?? defaultK;
    publicReserve.value = S.sets["scenario.opening_depositor_usdc"] ?? DEFAULT_DEPOSITOR_USDC;
    openingBasket.value = S.sets["scenario.basket_opening_buck"] ?? DEFAULT_BASKET_OPENING_BUCK;
    for (const option of [cycleOption, ...windowOptions]) option.hidden = option.disabled = !S.local;
    sineOption.hidden = sineOption.disabled = !S.local;
    noise.value = S.sets["scenario.price_noise_pct"] ?? 0;
    amplitude.value = S.sets["scenario.sine_amplitude_pct"] ?? 12;
    inflation.value = S.sets["scenario.usd_inflation_pct"] ?? 2;
    periodInputs = {};
    fill(periodFields);
    borrowerSel.value = S.local ? S.sets["scenario.borrower"] ?? "" : "";
    const custom = S.sets["scenario.custom_borrower"] ?? jsonPref("savings:custom-borrower", {});
    for (const [key, input] of Object.entries(customInputs)) {
      input.value = custom[key] ?? CUSTOM_BORROWER_FIELDS[key].value;
    }
    drawBorrowerSettings();
    if (!S.local) {
      delete S.sets["scenario.borrower"];
      delete S.sets["scenario.basket_opening_buck"];
      delete S.sets["scenario.opening_depositor_usdc"];
      delete S.sets["scenario.custom_borrower"];
      delete S.sets["machine.accumulation_enabled"];
      delete S.sets["machine.protected_core"];
      delete S.sets["machine.sleeve_warmup_days"];
      delete S.sets["machine.k_leak_days"];
      delete S.sets["scenario.citizens_per_household"];
      delete S.sets["scenario.citizen_arrival_rate"];
      delete S.sets["scenario.operating_capital_usd"];
      for (const { key } of demandFields) delete S.sets[key];
      for (const { key } of balanceFields) delete S.sets[key];
      for (const key of [usdcFlowsKey, matureOpeningKey, conversionRouteKey, "scenario.senior_liens", "scenario.operating_trade_diagnostics"]) delete S.sets[key];
      if (["three-phase", "sine", "median", "flat"].includes(S.sets["scenario.prices"])) delete S.sets["scenario.prices"];
      for (const key of Object.keys(S.sets)) {
        if (/^scenario\.(price_noise_pct|usd_inflation_pct|sine_)/.test(key)) delete S.sets[key];
      }
    }
    const resolvedSettings = S.local ? communitySettings(S.sets) : S.sets;
    for (const [key, select] of Object.entries(householdSelects)) {
      const fallback = (S.local ? SAVINGS_POPULATION[key] : undefined) ?? householdDefaults[key];
      const value = resolvedSettings[`agents.HouseholdPopulationAgent.${key}`];
      select.value = value == null || value === "" ? String(fallback)
        : key === "surplus_policy" ? String(value) : String(Number(value));
    }
    drawCitizenArrivalDefault();
    pricesSel.value = S.sets["scenario.prices"] || "history";
    drawPriceOptions();
    seedIn.value = S.sets["scenario.seed"] ?? "";
    const u = new URL(location.href);
    u.search = "";
    u.searchParams.set("tab", "savings");
    if (!ctx.sameOrigin) u.searchParams.set("sim", S.base);
    u.searchParams.set("world", S.sid);
    fill(newWorldHint, S.local ? "Start a new world to replace the featured household and its wallet. The other simulated households use the population settings above."
      : "Start a new world to apply these settings. Anyone with the current world’s link can watch and steer it.");
    worldLink.hidden = S.local;
    worldLink.textContent = S.local ? "" : u.toString();
    const Link = S.local ? LocalLink : SimLink;
    S.link = new Link({
      urls: S.local ? undefined : channels(S.base, S.sid, S.sets),
      sets: resolvedSettings,
      onState: (state, detail) => {
        if (state === "building") S.rows = [];          // the replay redraws from day 0
        stateChip.textContent = STATES[state] ?? state;
        stateChip.className = `chip ${state === "live" ? "good" : ["failed", "refused"].includes(state) ? "bad" : ""}`;
        if (detail) ctx.say(`The world: ${detail}`, "error");
        noServer.hidden = state !== "unreachable";
        if (state === "unreachable") {
          noServer.replaceChildren(`No sim server answers at ${S.base}.  This tab watches a world run on one: `,
            h("code", {}, "make nix-venv-sim-savings"), " serves this page and its worlds together at ",
            h("code", {}, "http://127.0.0.1:8797/"), ", or name another server under World settings (or ",
            h("code", {}, "?sim=wss://…"), " in the address).");
        }
        if (state === "live" && !S.info) loadInfo();
      },
      onReset: () => forgetWorld(),
      onProgress: (time) => {
        S.priceTime = time;
        drawForecast();
      },
      onPriceTape: ({ tape, mode, effectiveDay }) => {
        Object.assign(S, { priceTape: tape, priceMode: mode, priceChangeDay: effectiveDay, forecastStart: null });
        queueDraw();
      },
      onFrame: (f) => {
        pendingDepositor = null;
        S.rows.push(row(f));
        if (S.local) refreshHouseholdBooks();
        queueDraw();
        clearTimeout(S.readTimer);
        S.readTimer = setTimeout(readHoldings, 30);
      },
    });
    S.link.connect();
    pollStatus();
    draw();
  }

  async function loadInfo() {
    const link = S.link, generation = S.walletGeneration;
    for (let i = 0; i < 60 && S.walletGeneration === generation; i++) {
      try {
        const info = await link.call("sim_info");
        if (S.walletGeneration !== generation) return;
        if (info && info.basket) {
          S.info = info;
          if (!S.local) {
            S.saver = new Saver({ link, info, key: prefs.get("savings:key", "") });
            prefs.set("savings:key", S.saver.key);
            for (const [key, select] of Object.entries(householdSelects)) {
              select.value = String(info.households?.[key] ?? householdDefaults[key]);
            }
            drawCitizenArrivalDefault();
          }
          fill(howLine, info.protected_core ? HOW.protectedCore : S.local
            ? "Manual deposits use the household’s existing cash above its reserve. You control those receipts. "
              + "Account balances and statements update after a transaction. Charts show daily closes."
            : HOW.equity);
          drawTreatment();
          ticksSel.value = String(info.ticks_per_day ?? S.sets["scenario.ticks_per_day"] ?? (S.local ? 4 : 2));
          if (prefs.get("savings:seconds", "") !== "") setPace();
          buildCommodities();
          if (S.local) buildPriceViews();
          draw();
          readHoldings();
          return;
        }
      } catch { /* not built yet */ }
      await new Promise((r) => setTimeout(r, 2000));
    }
  }

  async function pollStatus() {
    if (!S.link) return;
    try {
      S.status = await S.link.call("sim_status");
      drawControls();
    } catch { /* between connections */ }
  }
  setInterval(() => { if (!panel.hidden && S.link?.state === "live") pollStatus(); }, 4000);

  async function readHoldings() {
    if (!S.info || S.reading || S.walletBusy) return;
    const link = S.link, generation = S.walletGeneration;
    S.reading = true;
    try {
      const holdings = S.local ? await link.call("sim_household_wallet")
        : await S.saver.holdings(receipts().filter((r) => !r.redeemedDay).map((r) => r.id));
      if (S.walletGeneration !== generation || S.walletBusy) return;
      showHoldings(holdings);
    } catch (e) {
      if (S.walletGeneration === generation) console.warn("savings: reading holdings", e);
    } finally {
      if (S.walletGeneration === generation) S.reading = false;
    }
  }

  function showHoldings(holdings) {
    S.holdings = holdings;
    drawWallet();
    if (S.local) {
      drawHouseholdPosition(S.rows.at(-1));
      if (holdings && holdings.member === S.books.selected?.member) drawSelectedHouseholdStatement();
    }
  }

  const receiptsKey = () => `savings:receipts:${S.sid}`;
  const receipts = () => jsonPref(receiptsKey(), []);
  const keepReceipts = (list) => prefs.set(receiptsKey(), JSON.stringify(list));

  async function save() {
    if (S.local) {
      let amount;
      try { amount = parseAmount(saveUsd.value, "USD to save"); }
      catch (e) { return ctx.say(e.message, "error"); }
      return householdWalletAction("save", String(amount));
    }
    const last = S.rows[S.rows.length - 1];
    if (!S.saver || !last) return ctx.say("The world is not ready yet.", "error");
    const dollarsIn = Number(saveUsd.value);
    if (!(dollarsIn > 0)) return ctx.say("Save how many dollars?", "error");
    const i = tokenSel.value === "hint" ? choice(last) : Number(tokenSel.value);
    const tok = S.info.tokens[i];
    const p = prices(last, i).usdc;
    const dev = devs()[i];
    if (dev !== undefined && dev > MAX_DEVIATION_BP) {
      return ctx.say(`${tok.symbol}'s pool is ${(dev / 100).toFixed(1)}% off its recent average: the basket `
        + `refuses deposits past ${MAX_DEVIATION_BP / 100}% (a guard against being priced by a pool that just `
        + "moved).  Choose another, or wait a day.", "error");
    }
    saveBtn.disabled = true;
    try {
      await ctx.act(`Saving ${usd(dollarsIn)} in ${tok.symbol} (it lands between simulated days)`, async () => {
        const amount = tokenFor(dollarsIn, p, tok.decimals);
        const r = await S.saver.save(i, amount, S.holdings?.balances?.[i] ?? 0n);
        keepReceipts([...receipts(), { id: r.id.toString(), day: last.day, usd: dollarsIn, i,
                                       amount: r.tokenAmount.toString() }]);
        await readHoldings();
        return r;
      }, (r) => (S.saver.equity
        ? `Saved: receipt #${r.id}, ${usd(dollarsIn)} of ${tok.symbol}: the basket's equity, `
          + `drawing ${compact(Number(r.buckMinted) / 1e6)} BUCK of credit.`
        : `Saved: receipt #${r.id}, ${usd(dollarsIn)} of ${tok.symbol} partnered with `
          + `${compact(Number(r.buckMinted) / 1e6)} BUCK.`));
    } finally {
      saveBtn.disabled = false;
    }
  }

  async function householdWalletAction(action, amount) {
    if (S.walletBusy || !S.holdings) return;
    const link = S.link, generation = S.walletGeneration;
    S.walletBusy = true;
    drawWallet();
    try {
      await ctx.act(action === "redeem" ? `Redeeming receipt #${amount}`
        : action === "retry" ? "Retrying the basket deposit" : "Buying BUCK and depositing it in the basket",
      () => link.call("sim_household_wallet_action", [action, amount ?? null]), (result) => result.message);
    } finally {
      if (S.walletGeneration === generation) {
        // A pre-action background read can still be in flight. Read the confirmed state after the command.
        try {
          const holdings = await link.call("sim_household_wallet");
          if (S.walletGeneration === generation) {
            S.walletBusy = false;
            showHoldings(holdings);
          }
        } catch { /* the next frame refreshes the wallet */ }
        if (S.walletGeneration === generation && S.walletBusy) {
          S.walletBusy = false;
          drawWallet();
        }
      }
    }
  }

  async function redeem(rec, worthUsd) {
    const last = S.rows[S.rows.length - 1];
    await ctx.act(`Redeeming receipt #${rec.id} (it lands between simulated days)`, async () => {
      const { paid } = await S.saver.redeem(rec.id);
      // BUCK at the BUCK/USDC pool; TOKEN (a pro-rata payout, or an equity
      // exit in kind) at its TOKEN/USDC pool.
      const got = paid.reduce((a, p) => a + (p.i < 0 ? (Number(p.amount) / 1e6) * last.bu
        : (Number(p.amount) / 10 ** S.info.tokens[p.i].decimals) * prices(last, p.i).usdc), 0);
      keepReceipts(receipts().map((r) => (r.id === rec.id ? { ...r, redeemedDay: last?.day, paidUsd: got, paid:
        paid.map((p) => [p.i, p.amount.toString()]) } : r)));
      await readHoldings();
      return { got, what: paidIn(paid.map((p) => p.i)) };
    }, ({ got, what }) => `Redeemed #${rec.id}: paid ${usd(got)} in ${what || "nothing"} (quoted ${usd(worthUsd)}).`);
  }

  // What a payout came in: "BUCK", "TOKENs", or "BUCK and TOKENs".
  function paidIn(indexes) {
    const buck = indexes.some((i) => i < 0);
    const toks = indexes.some((i) => i >= 0);
    return [buck && "BUCK", toks && "TOKENs"].filter(Boolean).join(" and ");
  }

  function priceSettings() {
    const priceInputs = pricesSel.value === "sine" ? [noise, amplitude, inflation, ...Object.values(periodInputs)] : [noise];
    if (S.local && priceInputs.some((input) => !input.reportValidity())) return null;
    const sets = {};
    if (pricesSel.value !== "history") sets["scenario.prices"] = pricesSel.value;
    if (S.local) {
      if (noise.value) sets["scenario.price_noise_pct"] = noise.value;
      if (pricesSel.value === "sine") {
        sets["scenario.sine_amplitude_pct"] = amplitude.value;
        sets["scenario.usd_inflation_pct"] = inflation.value;
        for (const [symbol, input] of Object.entries(periodInputs)) sets[`scenario.sine_period.${symbol}`] = input.value;
      }
    }
    return sets;
  }

  function applyFuturePrices() {
    const sets = priceSettings();
    if (sets && S.local) return op("Changing future commodity prices", { op: "price-regime", sets });
  }

  function newWorld() {
    const sets = priceSettings();
    if (sets && S.local) {
      if (![citizensIn, citizenArrivalsIn, capitalIn].every((input) => input.reportValidity())) return;
      sets["scenario.citizens_per_household"] = citizensIn.value;
      if (communitySel.value) sets["scenario.community"] = communitySel.value;
      sets["scenario.operating_farm"] = farmIn.checked;
      if (citizenArrivalsIn.value !== "") sets["scenario.citizen_arrival_rate"] = citizenArrivalsIn.value;
      if (!balanceSheetIn.checked && capitalIn.value !== "") sets["scenario.operating_capital_usd"] = capitalIn.value;
      if (demandSel.value === "income") {
        if (demandFields.some(({ input }) => !input.reportValidity())) return;
        for (const { key, input } of demandFields) sets[key] = input.valueAsNumber;
        if (balanceSheetIn.checked) {
          for (const item of balanceFields) {
            const { key, input } = item;
            if (key === businessBorrowers.key && communitySel.value !== "mature") continue;
            if (key === ownerReserve.key && !matureOpeningIn.checked) continue;
            if (handoverFields.includes(item) && !handoverApplies(item)) continue;
            if (!input.reportValidity()) return;
            if (input.value !== "") sets[key] = input.valueAsNumber;
          }
          sets[usdcFlowsKey] = sets["scenario.senior_liens"] = sets["scenario.operating_trade_diagnostics"] = true;
          sets[matureOpeningKey] = matureOpeningIn.checked;
          if (conversionRoute.value !== "direct") sets[conversionRouteKey] = conversionRoute.value;
          const owners = sets["scenario.owner_cohorts"] > 0;
          const applies = { flows: true, owners, exit: sets["scenario.bootstrap_exit_days"] > 0, lentExit: owners && sets["scenario.bootstrap_exit_days"] > 0
            && Number(S.carried["scenario.owner_local_lending"]) === 1 };
          for (const [key, value] of Object.entries(S.carried)) if (applies[carriedSettings[key]]) sets[key] = value;
        }
      }
    }
    if (S.local && !kIn.reportValidity()) return;
    if (S.local) sets["machine.k_leak_days"] = 0;
    if (S.local && !chooseProtected()) {
      if (!openingBasket.reportValidity() || !publicReserve.reportValidity()) return;
      sets["scenario.opening_depositor_usdc"] = publicReserve.valueAsNumber;
      sets["scenario.basket_opening_buck"] = openingBasket.valueAsNumber;
    }
    if (S.local && borrowerSel.value === "custom") {
      if (Object.values(customInputs).some((input) => !input.reportValidity())) return;
      if (sets) sets["scenario.custom_borrower"] = Object.fromEntries(Object.entries(customInputs)
        .map(([key, input]) => [key, input.valueAsNumber]));
    }
    if (!sets || !confirm(S.local ? "Start a new world? This resets the household population and clears the savings wallet’s simulated balances and receipts."
      : "Start a new world? This one keeps running until it is idle, but this tab leaves it.")) return;
    for (const [key, select] of Object.entries(householdSelects)) {
      if (sets["scenario.community"] && key.startsWith("initial_")) continue;
      sets[`agents.HouseholdPopulationAgent.${key}`] = select.value;
    }
    if (S.local && borrowerSel.value) sets["scenario.borrower"] = borrowerSel.value;
    if (!chooseProtected() && rebalanceSel.value !== "motion") sets["machine.rebalance_mode"] = rebalanceSel.value;
    if (S.local && ["true", "timed", "timed365"].includes(accumulationSel.value)) sets["machine.accumulation_enabled"] = "true";
    if (chooseProtected()) sets["machine.protected_core"] = "true";
    if (S.local && accumulationSel.value === "timed365") sets["machine.sleeve_warmup_days"] = 365;
    if (S.local) sets["deploy.k0"] = kIn.valueAsNumber;
    if (seedIn.value.trim()) sets["scenario.seed"] = seedIn.value.trim();
    sets["scenario.ticks_per_day"] = ticksSel.value;
    const chain = S.status?.chain;
    if (chain && chain !== "l2") sets["agents.BasketWheelAgent.chain"] = chain;
    if (sets["scenario.custom_borrower"]) prefs.set("savings:custom-borrower", JSON.stringify(sets["scenario.custom_borrower"]));
    startWorld(sets);
  }

  function startWorld(sets) {
    prefs.set("savings:sets", JSON.stringify(sets));
    prefs.set("savings:defaults", defaultsStamp);
    prefs.set("savings:sid", newSid());
    if (q.get("world")) {
      q.delete("world");
      history.replaceState(null, "", `${location.pathname}?${q}`);
    }
    connect(sets);
  }

  function buildCommodities() {
    S.commodity = S.info.tokens.map((t) => lineChart({ title: t.symbol, fmt: priceFmt, height: 100, series: [
      { label: "reference", color: S4, dash: true }, { label: "TOKEN/USDC", color: S1 }, { label: "via BUCK", color: S2 }] }));
    commodityGrid.replaceChildren(...S.commodity.map((c) => c.el));
    S.lean = S.info.protected_core ? [] : S.info.tokens.map((t) => lineChart({ title: t.symbol, fmt: pct1, height: 90, series: [
      { label: "actual", color: S1 }, { label: "leaned", color: S2 }, { label: "declared", color: S4, dash: true }] }));
    leanGrid.replaceChildren(...S.lean.map((c) => c.el));
    fill(tokenSel, h("option", { value: "hint" }, "the basket's choice"),
      S.info.tokens.map((t, i) => h("option", { value: String(i) }, t.symbol)));
  }

  function clearPriceViews() {
    Object.assign(S, { priceTape: null, priceTime: null, priceMode: null, priceChangeDay: null,
      forecastStart: null, forecast: null, forecastChange: null, rebalances: null, bets: null });
    forecastBox.hidden = rebalancesBox.hidden = true;
    fill(forecastBox);
    fill(rebalancesBox);
  }

  function buildPriceViews() {
    const series = S.info.tokens.map(({ symbol }, i) => ({ label: symbol, color: COMMODITY_COLORS[i % COMMODITY_COLORS.length] }));
    periodInputs = Object.fromEntries(series.map(({ label }, i) => [label, priceSetting(`${label} period (days)`, 2, 1827,
      S.sets[`scenario.sine_period.${label}`] ?? cyclePeriod(i))]));
    fill(periodFields, Object.entries(periodInputs).map(([symbol, input]) => priceField(`${symbol} period (days)`, input)));
    S.forecast = lineChart({ title: "Upcoming commodity reference prices", fmt: (n) => `${n.toFixed(3)}×`, series,
      note: "USD prices indexed to day 0. The vertical line follows the current simulated tick." });
    S.forecastChange = h("p", { class: "hint", hidden: true });
    fill(forecastBox, S.forecast.el, S.forecastChange);
    if (S.info.protected_core) return;
    S.rebalances = lineChart({ title: "Basket rebalancing executions", fmt: (n) => `${n.toFixed(3)}×`, series,
      note: "▲ Buy · ▼ Sell. Lines connect fills from the same wheel response. BUCK prices are indexed to day 0." });
    S.bets = lineChart({ title: "Opportunistic holdings, share of basket equity", fmt: (v) => `${v.toFixed(1)}%`, series: [
      { label: "leaned toward cheap", color: S1 }, { label: "bought on credit", color: S2 }, { label: "drift", color: S4, dash: true }],
      note: "The basket holds more than the plain weight of commodities that look cheap, expecting prices to return to their usual level. "
        + "Drift is above plain weight only because prices moved." });
    S.betsNow = h("div", { class: "table-wrap" });
    S.betsBook = h("dl", { class: "kv" });
    fill(rebalancesBox, S.rebalances.el, S.bets.el, S.betsNow, S.betsBook);
    rebalancesBox.hidden = false;
  }

  function drawForecast() {
    const tape = S.priceTape;
    if (!S.forecast || !tape?.[0]?.length) return;
    forecastBox.hidden = false;
    S.forecastChange.hidden = S.priceChangeDay === null;
    if (S.priceChangeDay !== null) S.forecastChange.textContent = `The new settings apply from day ${S.priceChangeDay}.`;
    const now = S.priceTime ?? S.rows.at(-1)?.day ?? 0;
    const start = Math.max(0, Math.floor(now / 30) * 30 - 7);
    if (S.forecastStart !== start) {
      const lines = tape.map((feed) => feed.slice(start, start + 97).map((price) => price / feed[0]));
      S.forecast.update(lines[0].map((_, i) => start + i), lines);
      S.forecastStart = start;
    }
    S.forecast.setPlayhead(Math.min(now, tape[0].length - 1));
  }

  function drawRebalances(rows) {
    if (!S.rebalances || !rows.length) return;
    const shown = rows.slice(-120);
    const tokens = S.info.tokens, base = rows[0].sb;
    const markers = shown.flatMap((r) => r.rebalanceFills.flatMap((fill) => {
      const i = fill.token;
      if (!base[i] || !tokens[i]) return [];
      const { symbol, decimals } = tokens[i];
      const amount = Number(fill.token_amount) / 10 ** decimals;
      const buck = Number(fill.buck_amount) / 1e6;
      const price = buck / amount;
      const urgency = fill.urgency === null ? "unavailable" : `${(Number(fill.urgency) / 86400e18).toPrecision(4)} share-days`;
      const gap = fill.gap === null ? "unavailable" : pct2(Number(fill.gap) / 1e16);
      const planned = fill.planned_amount === null ? "unavailable" : `${bucks(Number(fill.planned_amount) / 1e6)} BUCK`;
      const limits = ["step size", "pool depth", "portfolio ceiling"].filter((_, i) => fill.limits & (1 << i));
      if (fill.buy_budget !== null) limits.push(`available cash (${bucks(Number(fill.buy_budget) / 1e6)} BUCK for swap and pairing)`);
      const binding = limits.join(", ") || (fill.limits === null ? "unavailable" : "none applied");
      return [{ x: r.day + fill.tick / S.info.ticks_per_day, y: price * 1e6 / base[i], group: fill.group,
        color: COMMODITY_COLORS[i % COMMODITY_COLORS.length], side: fill.side,
        detail: `Day ${r.day}, tick ${fill.tick + 1} · ${fill.side} ${compact(amount)} ${symbol} for ${bucks(buck)} nominal BUCK. `
          + `Execution price ${priceFmt(price)} BUCK per ${symbol}. Urgency ${urgency}. Gap ${gap}. `
          + `Planned amount ${planned}. Limits applied: ${binding}.` }];
    }));
    S.rebalances.update(shown.map((r) => r.day), tokens.map((_, i) =>
      shown.map((r) => r.sb[i] && base[i] ? r.sb[i] / base[i] : null)), markers);
  }

  /** What a basket share owns: plain weights, and the parts that are a bet. */
  function drawHoldings(rows) {
    const now = holdings(rows.at(-1)?.basketHoldings);
    if (!S.bets) return;
    S.bets.el.hidden = S.betsNow.hidden = S.betsBook.hidden = !now;
    if (!now) return;
    const shown = rows.slice(-120), books = shown.map((r) => holdings(r.basketHoldings));
    const pct = (key) => books.map((b) => b?.equity ? 100 * b[key] / b.equity : null);
    S.bets.update(shown.map((r) => r.day), [pct("leaned"), pct("sleeve"), pct("drift")]);
    const cell = (value) => h("td", { class: "r" }, bucks(value));
    fill(S.betsNow, h("table", { "aria-label": "Basket holdings" },
      h("thead", {}, h("tr", {}, ["Commodity", "Held", "Plain weight", "Aims for", "Leaned", "Drift", "On credit"].map((t, i) => h("th", i ? { class: "r" } : {}, t)))),
      h("tbody", {}, now.tokens.map((t, i) => h("tr", {}, h("td", {}, S.info.tokens[i]?.symbol ?? "–"),
        ["held", "plain", "target", "leaned", "drift", "sleeve"].map((key) => cell(t[key])))))));
    const { gain, traded } = tradingGain(rows, S.info.tokens);
    const line = (label, value) => [h("dt", {}, label),
      h("dd", {}, `${bucks(value)} BUCK (${now.equity ? (100 * value / now.equity).toFixed(1) : "–"}% of equity)`)];
    fill(S.betsBook,
      line("Commodities at plain weights", now.plain), line("Leaned toward cheap commodities", now.leaned), line("Drift", now.drift),
      line(now.hasSleeve ? "Bought on credit by the accumulation sleeve" : "Accumulation sleeve (off)", now.sleeve),
      line("BUCKs in its pools and wallet", now.bucks), line("Less BUCKs it owes, net of relief", -now.owed), line("Equity", now.equity),
      h("dt", {}, "Gain on rebalancing trades so far, at today's prices"),
      h("dd", {}, `${bucks(gain)} BUCK on ${bucks(traded)} traded, before fees`));
  }

  function drawHouseholdPosition(last) {
    const wallet = S.local ? S.holdings : null;
    const hh = last?.households;
    investorSummary.hidden = !hh?.investors || hh.investor_wait_count == null;
    if (!investorSummary.hidden) {
      investorSummary.textContent = `At day ${last.day} close, ${hh.investor_basket_count} of ${hh.investors} investor accounts held basket deposits. `
        + `Investor wallets held ${buckAmount(hh.investor_wallet_buck)}. `
        + `${hh.investor_wait_count} last chose to wait for a lower basket price in BUCK before depositing more.`;
    }
    const closedPositions = last?.positions ?? [];
    const positions = wallet
      ? [{ member: wallet.member, label: wallet.label, role: wallet.role, roi: wallet.basket.roi, wallet },
        ...closedPositions.filter((p) => p.member !== wallet.member)]
      : closedPositions;
    const roster = positions.map((a) => `${a.member}:${a.label}:${a.role}`).join("|");
    if (roster !== householdRoster) {
      fill(householdSelector, positions.map((a) => h("option", { value: a.member }, `${a.label} (${a.role})`)));
      householdSelector.value = positions.some((a) => a.member === positionMember)
        ? positionMember : wallet?.member ?? positions[0]?.member ?? "";
      householdRoster = roster;
    }
    const a = positions.find((p) => p.member === householdSelector.value);
    if (!a) {
      fill(householdPosition, h("p", { class: "empty" }, "No simulated households have open basket positions yet."));
      return;
    }
    const linked = a.wallet;
    fill(householdPosition, linked ? h("p", { class: "hint" }, `Block ${linked.block}`) : null,
      h("dl", { class: "kv savings-amounts" },
        h("dt", {}, linked ? "Open deposit basis" : "Open capital at risk"), h("dd", {},
          linked ? walletCurrency(linked.basket.basis, "BUCK") : walletQuantity(a.atRisk ?? 0, "BUCK")),
        h("dt", {}, linked ? "Total basket share mark" : "Share mark"), h("dd", {},
          linked ? walletCurrency(linked.basket.mark, "BUCK")
            : a.mark == null ? "Unavailable" : walletQuantity(a.mark, "BUCK")),
        linked ? [
          h("dt", {}, "Manual deposits"), h("dd", {}, walletCurrency(linked.basket.manualMark, "BUCK")),
          h("dt", {}, "Automatic deposits"), h("dd", {}, walletCurrency(linked.basket.automaticMark, "BUCK")),
          h("dt", {}, "Basket holdings on balance sheet"), h("dd", {}, walletCurrency(linked.statement.buck.basket, "USD")),
        ] : [],
        h("dt", {}, "Marked return"), h("dd", {}, walletReturn(a.roi))));
  }

  function queueDraw() {
    if (S.drawQueued) return;
    S.drawQueued = true;
    requestAnimationFrame(() => {
      S.drawQueued = false;
      draw();
    });
  }

  function coreCell(raw, decimals, belowFloor = false) {
    if (raw == null) return h("td", { class: "r" }, "–");
    const units = BigInt(raw);
    const places = Math.min(decimals, 6);
    const minimum = 10n ** BigInt(decimals - places);
    const display = units > 0n && units < minimum ? `<${amount(minimum, places, decimals)}` : amount(units, places, decimals);
    return h("td", { class: "r", title: amount(units, decimals, decimals) },
      display, belowFloor ? h("div", { class: "sub" }, "Below floor") : null);
  }

  function drawCore(core, show) {
    legacyBasket.hidden = show;
    coreCard.hidden = coreDebtBox.hidden = !show;
    if (!show) return;
    const subscribed = core?.tokens[0]?.subscribed_raw;
    fill(coreBalances, core ? [
      subscribed == null ? null : `Subscribed basis ${buckAmount(subscribed)}. `,
      core.cashRaw == null ? null : `Basket cash ${buckAmount(core.cashRaw)}. `,
      core.targetRaw == null ? null : `Cash target ${buckAmount(core.targetRaw)}. `,
      core.vault ? addr(core.vault, "Vault") : null,
    ] : "Waiting for custody data.");
    fill(coreRows, (S.info?.tokens ?? []).map(({ symbol, decimals }, i) => {
      const { required_units, held_units, physical_units, extra_units } = core?.tokens[i] ?? {};
      const belowFloor = required_units != null && physical_units != null && BigInt(physical_units) < BigInt(required_units);
      return h("tr", {}, h("th", { scope: "row" }, symbol),
        coreCell(required_units, decimals), coreCell(held_units, decimals),
        coreCell(physical_units, decimals, belowFloor), coreCell(extra_units, decimals));
    }));
  }

  function draw() {
    const rows = S.rows;
    const last = rows[rows.length - 1];
    const protectedCore = !!S.info?.protected_core || !!last?.protectedCore;
    const stat = (k, v, title) => h("div", { class: "stat", title }, h("span", { class: "k" }, k), h("span", { class: "v" }, v));
    fill(kpis, last ? [
      stat("Day", `${last.day}`, dateOf(S.info?.start_date, last.day) || undefined),
      stat("Date", dateOf(S.info?.start_date, last.day) || "–"),
      stat("BUCK", `$${last.bu.toFixed(4)}`, "USD per BUCK in the BUCK/USDC pool"),
      stat("Basket", `${last.bv.toFixed(4)} BUCK`, "What the basket costs in BUCK (K steers it to 1)"),
      stat("K", last.k.toFixed(4)),
      last.households ? stat("Households", `${last.households.active} / ${last.households.scheduled}`,
        `${last.households.savers} insured savers, ${last.households.investors} investors; the rest hold mortgages.`) : null,
      last.households ? stat("Household decisions", last.households.errors ? `${last.households.errors} waiting after errors` : "ready",
        "Members with an execution error at their latest decision; pending assets remain in their accounts.") : null,
      stat("Savings index", last.D === null ? "–" : last.D.toFixed(4), "Share price in BUCK before withdrawal costs"),
      stat("A year", signed(annualizedSavings(rows), (v) => `${(v * 100).toFixed(2)}%`),
        "The savings index's growth, compounded to a year"),
      stat("Over holding", signed(overHolding(rows), (v) => `${(v * 100).toFixed(2)}%`),
        `The savings index against the basket's commodities held from day ${HOLD_FROM_DAY}`),
      protectedCore ? null : stat("Pool fees", last.eqSync === null ? "–" : bucks(last.eqSync), "BUCK the basket's pools have paid it in fees"),
      stat("Desk", last.deskNav === null || last.deskHold === null ? "–"
        : signed(last.deskNav - last.deskHold, bucks), "The monetary desk's book against its grant held, BUCK"),
      last.deskSide === null ? null : stat("Desk signal",
        last.deskSide === 0 ? "in band" : `${last.deskSide > 0 ? "cheap" : "dear"}, ${last.deskDays} d`,
        "Whether BUCK has stayed cheap or dear beyond the desk's band, and for how many days"),
      stat("To depositors", dollars(last.credited), "The work wheel's harvest, credited to the depositors"),
      stat("Pace", last.pace > 0 ? `${(1 / last.pace).toFixed(1)} s/day` : "–"),
      stat("Prices", !S.info ? "–" : S.info.local ? ({ revert: "reverting", median: "2009 to 2014", flat: "2011 to 2016", "three-phase": "commodity cycles", sine: "sine waves" }[S.priceMode] ?? S.priceMode ?? "–")
        : String(S.info.prices?.[0] ?? "").startsWith("rev-") ? "reverting" : "history",
        "Set when the world is made (World settings)"),
      protectedCore ? stat("Basket treatment", S.info?.accumulation
        ? `Fixed units + timed buys after ${S.info.sleeve_warmup_days} observations` : "Fixed commodity units")
        : stat("Rebalance", { motion: "Full motion", gap: "Persistent gap", turn: "Gap and price turn" }[S.info?.rebalance_mode] ?? "–"),
    ] : [h("span", { class: "hint" }, S.link ? STATES[S.link.state] : "")]);
    drawControls();
    drawCore(last?.protectedCore, protectedCore);
    steer.update(rows, S.link?.state === "live");
    supply.update(rows);
    ownership.update(rows);
    depositor.update(pendingDepositor?.rows === rows ? pendingDepositor.state : last?.openingDepositor);
    drawOperatingEconomy(last?.operatingEconomy, last?.supply, last?.marketDiagnostics);
    circulationCharts.hidden = last?.operatingEconomy?.adoption_bp == null;
    borrowerCard.hidden = !S.local;
    const additionalHousehold = SAVINGS_BORROWERS[S.info?.borrower ?? S.sets["scenario.borrower"]];
    householdScope.textContent = additionalHousehold
      ? `${additionalHousehold.label} joins the population at the start of this world. Your savings wallet always uses its account.`
      : "The picker lists the simulated households in this world.";
    drawForecast();
    if (rows.length === 0) {
      if (protectedCore) charts.protectedDebt.update([], [[], []]);
      drawWallet();
      return;
    }
    drawRebalances(rows);
    drawHoldings(rows);
    const xs = rows.map((r) => r.day);
    const lines = steerLines(rows);
    charts.buck.update(xs, [rows.map((r) => r.bu || null), rows.map((r) => r.bv || null)], [], lines);
    charts.k.update(xs, [rows.map((r) => r.k || null)], [], lines);
    if (!circulationCharts.hidden) {
      const operating = (key, scale) => rows.map(({ operatingEconomy: e }) =>
        e?.[key] == null ? null : Number(e[key]) / scale);
      adoptionChart.update(xs, [operating("adoption_bp", 100), rows.map((r) => r.k * 100)]);
      balancesChart.update(xs, [operating("liquid_operating_buck", 1e6), operating("liquid_target_buck", 1e6)]);
    }
    charts.householdNet.update(xs, ["nw", "hypo"].map((key) => rows.map((r) => r.households?.[key] ?? null)));
    charts.householdMortgage.update(xs, ["mortgage", "hypo_mortgage"].map((key) => rows.map((r) => r.households?.[key] ?? null)));
    charts.householdFlows.update(xs, ["invested_usd", "unwound"].map((key) => rows.map((r) => r.households?.[key] ?? null)));
    charts.householdBasket.update(xs, ["basket_at_risk", "basket_mtm"].map((key) => rows.map((r) => r.households?.[key] ?? null)));
    drawHouseholdPosition(last);
    charts.index.update(xs, [rows.map((r) => r.D), heldLine(rows)]);
    if (protectedCore) {
      charts.protectedDebt.update(xs, ["coreDebt", "overlayDebt"].map((key) => rows.map((r) => r.protectedCore?.[key] ?? null)));
    } else {
      charts.credit.update(xs, [rows.map((r) => r.E), rows.map((r) => r.L), rows.map((r) => r.Q)]);
      charts.machineSteps.update(xs, [rows.map((r) => r.eqPlace), rows.map((r) => r.eqSell), rows.map((r) => r.eqBuy)]);
    }
    charts.machineSignal.update(xs, [rows.map((r) => r.premium)]);
    charts.deskOps.update(xs, [0, 1, 2, 3].map((q) => rows.map((r) => r.dkQ[q])));
    const gap = (a, b) => (a === null || b === null ? null : a - b);
    charts.earned.update(xs, [rows.map((r) => gap(r.deskNav, r.deskHold)), rows.map((r) => gap(r.utNw, r.utHold))]);
    charts.deskInv.update(xs, [rows.map((r) => r.deskHeld), rows.map((r) => r.deskOut)]);
    S.lean.forEach((c, i) => {
      const at = (v) => (v && v[i] !== undefined ? v[i] / 100 : null);
      c.update(xs, [rows.map((r) => at(r.w)), rows.map((r) => at(r.lean)), rows.map((r) => at(r.decl))]);
    });
    charts.wheel.update(xs, [rows.map((r) => r.credited), rows.map((r) => r.callers), rows.map((r) => r.gasUsd)]);
    charts.ops.update(xs, [rows.map((r) => r.utIssued), rows.map((r) => r.utAbsorbed)]);
    S.commodity.forEach((c, i) => {
      const p = rows.map((r) => prices(r, i));
      c.update(xs, [p.map((v) => v.ref || null), p.map((v) => v.usdc || null), p.map((v) => v.viaBuck || null)]);
    });
    drawWallet();
  }

  function drawFirm() {
    const group = S.rows.at(-1)?.operatingEconomy?.business_cohorts[firmSelect.selectedIndex];
    firmBooks.hidden = group?.usdc == null;
    if (firmBooks.hidden) return;
    fill(firmLedger, [
      ["BUCK balance", "buck"], ["USDC balance", "usdc"], ["Payroll paid", "payroll_buck"],
      ["Overdue wages", "payroll_arrears_buck"], ["Customer receipts", "spending_buck"],
      ...[["USDC payroll paid", "payroll_usdc"], ["Overdue USDC wages", "payroll_arrears_usdc"],
        ["Operating citizen purchases", "spending_usdc"], ["Detailed household purchases", "household_sales_usdc"]]
        .filter(([, key]) => group[key] != null),
      ...(group.supplier_arrears_buck == null ? [] : [
        ["Outside sales", "external_sales_usdc"],
        ["Supplier invoices", "supplier_accrual_buck"], ["Unpaid invoices", "supplier_arrears_buck"],
      ]),
      ["Supplier payments", "supplier_paid_buck"], ["Supplier receipts", "supplier_received_buck"],
    ].flatMap(([label, key]) => [h("dt", {}, label), h("dd", {}, walletCurrency(group[key], key.endsWith("usdc") ? "USDC" : "BUCK"))]));
  }

  function drawOperatingEconomy(economy, supply, market) {
    operatingCard.hidden = !economy;
    if (!economy) return;
    const opening = economy.mature_opening;
    const usdcConversion = economy.payroll_due_usdc != null;
    openingGuide.hidden = Boolean(opening) || !usdcConversion || !S.local;
    if (opening) {
      fill(operatingMode, h("strong", {}, "Established opening."),
        " Opening settlement happens before day zero. Operating market trades are counted separately from day zero onward.");
    } else if (usdcConversion) {
      fill(operatingMode, h("strong", {}, "USDC conversion without an established opening."),
        " Operating wallets build BUCK balances through market trades as the run progresses.");
    } else {
      fill(operatingMode, h("strong", {}, "USDC conversion balance sheets are off."));
    }
    matureOpening.hidden = !opening;
    if (opening) {
      const { issuer, funding, refusal } = opening.settlement ?? {};
      const owner = economy.property_owner;
      ownerDecision.hidden = !owner;
      if (owner) ownerDecision.textContent = `Latest property owner decision — ${owner.status.replaceAll("-", " ")}.`;
      openingRefusal.hidden = !refusal;
      openingRefusal.textContent = refusal ? `Opening settlement refusal. ${refusal}` : "";
      fill(openingBalances, [
        ["Paid to asset owners", opening.paid_usdc, "USDC"],
        ["Opening BUCK received", opening.received_buck, "BUCK"],
        ["Opening reserve target", opening.reserve_target_buck, "BUCK"],
        ["Opening reserve shortfall", opening.reserve_shortfall_buck, "BUCK"],
        ["Opening portfolio target", opening.portfolio_target_buck, "BUCK"],
        ["Opening portfolio shortfall", opening.portfolio_shortfall_buck, "BUCK"],
        ["Insured collateral reference value", issuer?.collateral_usdc, "USDC"],
        ["Opening BUCK debt", issuer?.liability_buck, "BUCK"],
        ["Insurance premium", issuer?.premium_buck, "BUCK"],
        ["Funding advanced", funding?.advanced_buck, "BUCK"],
        ["Funding returned", funding?.returned_buck, "BUCK"],
        ["Funding shortfall", funding?.shortfall_buck, "BUCK"],
        ["Initial retirement reserve", owner?.initial_reserve_usdc, "USDC"],
        ["Reserve remaining", owner?.remaining_reserve_usdc, "USDC"],
        ["Spent on buybacks", owner?.spent_usdc, "USDC"],
        ["BUCK bought", owner?.bought_buck, "BUCK"],
        ["Principal retired", owner?.retired_buck, "BUCK"],
        ["Principal remaining", owner?.principal_buck, "BUCK"],
        ["Jubilee relief received", owner?.relief_scaled == null ? null : BigInt(owner.relief_scaled) / 10n ** 36n, "BUCK"],
        ["Premium refunded", owner?.premium_refund_buck, "BUCK"],
      ].filter(([, value]) => value != null).flatMap(([label, value, unit]) => [
        h("dt", {}, label), h("dd", {}, walletCurrency(value, unit)),
      ]));
    }
    const { ownerCohorts: owners, bootstrapExit: exit, communityLiquidity: added } = S.rows.at(-1) ?? {};
    handover.hidden = !owners && !exit;
    const paidUp = owners?.cohorts?.find((c) => c.wealthy);
    fill(handoverBalances, [
      ["Owners' BUCK debt", owners?.principal_buck, "BUCK"],
      ["Room to issue at this K", owners?.room_buck, "BUCK"],
      ["Conventional loans left", owners?.loans_usdc, "USDC"],
      ["BUCK issued by owners", owners?.issued_buck, "BUCK"],
      ["BUCK debt repaid by owners", owners?.retired_buck, "BUCK"],
      ["BUCKs outstanding from owners without loans", paidUp?.principal_buck, "BUCK"],
      ["Passed from owners who redeem to owners who issue", paidUp?.swapped_buck, "BUCK"],
      ["BUCKs issued by firms", economy.firm_debt_buck, "BUCK"],
      ["Firms' assets pledged", economy.firm_pledged_buck, "BUCK"],
      ["Bootstrap LP debt left", exit?.principal_buck, "BUCK"],
      ["Bootstrap LP debt retired", exit?.retired_buck, "BUCK"],
      ["Paid by citizens for liquidity", exit?.sold_position_usdc, "USDC"],
      ["Savings added to the BUCK/USDC pool", added?.savings_usdc, "USDC"],
      ["Spare BUCK added to the pool", added?.citizens_buck, "BUCK"],
      ["Waiting for buybacks", exit?.fund_usdc, "USDC"],
      ["Saved wages sent to the basket", economy.basket_saving_usdc, "USDC"],
    ].filter(([, value]) => value != null).flatMap(([label, value, unit]) => [
      h("dt", {}, label), h("dd", {}, walletCurrency(value, unit))]));
    const count = (value) => Number(value).toLocaleString("en-US");
    if (paidUp?.applications != null) handoverBalances.append(
      h("dt", {}, "Owners without loans who applied to issue"), h("dd", {}, count(paidUp.applications)),
      h("dt", {}, "Gave up at closing"), h("dd", {}, count(paidUp.abandoned)));
    operatingPopulation.textContent = `${count(economy.citizens)} citizens and `
      + `${count(economy.businesses)} businesses represented by shared wallets.`
      + (economy.initial_citizens && economy.opening_usdc != null
        ? ` Opening operating capital averaged ${usd(units(economy.opening_usdc) / economy.initial_citizens)} per citizen.`
        : "");
    const entry = (label, value, unit) => [h("dt", {}, label), h("dd", {}, amountWithUnit(value, unit))];
    const entries = (fields) => fields.flatMap(([label, key, unit, format = currency]) =>
      entry(label, economy[key] == null ? "–" : format(economy[key]), unit));
    const liquidShare = (total) => economy.liquid_operating_buck != null && total > 0
      ? quantity(100 * units(economy.liquid_operating_buck) / total) : "–";
    const outsidePools = market?.outside_pools_buck == null ? null : units(market.outside_pools_buck);
    fill(operatingBalances, entries([
      ["Opening citizens", "initial_citizens", "citizens", quantity],
      ["Citizens added", "arrived_citizens", "citizens", quantity],
      ["Opening capital", "opening_usdc", "USDC"],
      ["Capital from new citizens", "entrant_usdc", "USDC"],
      ["Citizen short-term spending", "citizen_short_buck", "BUCK"],
      ["Citizen short-term spending target", "citizen_short_target_buck", "BUCK"],
      ["Citizen mid-term savings", "citizen_mid_buck", "BUCK"],
      ["Citizen mid-term savings target", "citizen_mid_target_buck", "BUCK"],
      ["Mid-term savings shortfall", "citizen_mid_shortfall_buck", "BUCK"],
      ["Days of spending in mid-term savings", "citizen_mid_days_of_spending", "days", quantity],
      ["Business BUCK", "business_buck", "BUCK"],
      ["USDC reserves", "banked_usdc", "USDC"],
      ["BUCK awaiting deposit", "pending_savings_buck", "BUCK"],
      ["Citizen basket receipts", "basket_receipts", "receipts", quantity],
    ]), entries([
      ["Citizen checking", "citizen_checking_usdc", "USDC"],
      ["Citizen emergency savings", "citizen_emergency_usdc", "USDC"],
      ["Business cash", "business_usdc", "USDC"],
      ["Payroll reserve target", "payroll_buffer_usdc", "USDC"],
      ["Payroll reserve shortfall", "payroll_buffer_gap_usdc", "USDC"],
      ["Protected cash", "protected_usdc", "USDC"],
      ["Cash available for conversion", "convertible_usdc", "USDC"],
      ["BUCK portfolio target", "portfolio_target_buck", "BUCK"],
    ].filter(([, key]) => economy[key] != null)), economy.operating_income_usd != null ? [
      ...entries([
        ["Current adoption", "adoption_bp", "%", (basisPoints) => quantity(basisPoints / 100)],
        ["Annual payroll budget", "annual_payroll_buck", "BUCK"],
        ["Outside customer budget", "external_budget_usdc", "USDC"],
        ["Outside sales to date", "external_sales_usdc", "USDC"],
        ["Unspent customer budget", "external_remaining_usdc", "USDC"],
        ["Business BUCK target", "business_target_buck", "BUCK"],
        ["Liquid operating BUCK target", "liquid_target_buck", "BUCK"],
        ["Liquid operating BUCK held", "liquid_operating_buck", "BUCK"],
        ["Overdue wages", "payroll_arrears_buck", "BUCK"],
      ]),
      ...entry("Liquid operating share of supply", liquidShare(supply), "%"),
      ...entry("Supply outside trading pools", outsidePools == null ? "–" : currency(market.outside_pools_buck), "BUCK"),
      ...entry("Operating share outside pools", liquidShare(outsidePools), "%"),
      ...entries([["Supplier invoices", "supplier_accrual_buck", "BUCK"],
        ["Unpaid invoices", "supplier_arrears_buck", "BUCK"]]),
    ] : []);
    fill(operatingFlows, entries([
      ["USDC spent buying BUCK", "bought_usdc", "USDC"],
      ["USDC received from BUCK sales", "sold_usdc", "USDC"],
      ["Payroll", "payroll_buck", "BUCK"],
      ["Citizen spending", "spending_buck", "BUCK"],
      ["Unmet spending target", "spending_gap_buck", "BUCK"],
      ["Payroll less spending", "citizen_net_saving_buck", "BUCK"],
      ["Payroll transferred to mid-term savings", "reserve_refill_buck", "BUCK"],
      ["Mid-term savings released", "reserve_release_buck", "BUCK"],
      ["Supplier payments", "supplier_buck", "BUCK"],
      ["Payroll set aside for the basket", "savings_transfer_buck", "BUCK"],
      ["Basket contributions", "basket_buck", "BUCK"],
      ["Contributions at deposit prices", "basket_usdc", "USD"],
    ]), entries([
      ["USDC payroll due", "payroll_due_usdc", "USDC"],
      ["USDC payroll paid", "payroll_usdc", "USDC"],
      ["Overdue USDC wages", "payroll_arrears_usdc", "USDC"],
      ["USDC payroll shortfalls", "payroll_misses", "firm-days", count],
      ["Operating citizen purchases", "spending_usdc", "USDC"],
      ["Unmet USDC spending target", "spending_gap_usdc", "USDC"],
      ["Home renovation paid to firms", "market_homes_usdc", "USDC"],
      ["Citizen wages still saved", "saved_usdc", "USDC"],
      ["Detailed household purchases", "household_sales_usdc", "USDC"],
    ].filter(([, key]) => economy[key] != null)));
    tradeDiagnostics.hidden = economy.buy_intended_usdc == null && economy.sell_intended_buck == null;
    if (!tradeDiagnostics.hidden) {
      fill(conversionRows, [
        ["Filled input today", "filled", economy.daily_flows ?? {}],
        ["Filled input to date", "filled"],
        ["Requested input to date (includes retries)", "intended"], ["Limited by available cash", "cash_limited"],
        ["Limited by pool depth", "depth_limited"], ["Without executable quote", "unquoted"],
        ["Quoted", "quoted"], ["Awaiting approval", "approval_stalled"], ["Refused", "refused"],
        ["Spent on residual commodity", "partial"], ["Unspent after execution", "unfilled"],
      ].map(([label, stage, totals = economy]) => h("tr", {}, h("th", { scope: "row" }, label),
        ...[totals[`buy_${stage}_usdc`], totals[`sell_${stage}_buck`]]
          .map((value) => h("td", { class: "r num" }, value == null ? "–" : currency(value))))));
      fill(routedConversionCounts, entries([
        ["Routed buys filled", "route_buy_filled_orders", "orders", count],
        ["Routed buys partially filled", "route_buy_partial_orders", "orders", count],
        ["Routed buys awaiting approval", "route_buy_approval_stalled_orders", "orders", count],
        ["Routed buys refused", "route_buy_refused_orders", "orders", count],
        ["Routed sells filled", "route_sell_filled_orders", "orders", count],
        ["Routed sells partially filled", "route_sell_partial_orders", "orders", count],
        ["Routed sells awaiting approval", "route_sell_approval_stalled_orders", "orders", count],
        ["Routed sells refused", "route_sell_refused_orders", "orders", count],
      ].filter(([, key]) => economy[key] != null)));
    }
    fill(businessRows, economy.business_cohorts.map((group) => h("tr", {},
      h("th", { scope: "row" }, group.label),
      h("td", { class: "r num" }, quantity(group.businesses)),
      h("td", { class: "r num" }, currency(group.buck)),
      h("td", { class: "r num" }, quantity(group.reserve_days)))));
    const groups = economy.business_cohorts;
    if (firmSelect.length !== groups.length || groups.some((g, i) => firmSelect.options[i].text !== g.label)) {
      fill(firmSelect, groups.map((g) => h("option", {}, g.label)));
      firmSelect.selectedIndex = Math.max(0, groups.findIndex((g) => g.label === "Example farm"));
    }
    drawFirm();
  }

  function clearHouseholdBooks() {
    S.books = { roster: [], target: null, selected: null, rows: [], day: -1, selection: 0, reading: false, error: "" };
    positionMember = null;
    fill(financesSelector);
    drawHouseholdPosition();
    drawHouseholdBooks();
  }

  async function refreshHouseholdBooks() {
    const books = S.books, link = S.link, day = S.rows.at(-1)?.day;
    if (!link || !S.local || books.reading || day === undefined
        || (books.day >= day && books.target === (books.selected?.member ?? null))) return;
    const { selection, target } = books;
    const after = books.rows.at(-1)?.day ?? -1;
    books.reading = true;
    let received = false;
    try {
      const data = await link.call("sim_households", [target, after]);
      if (S.books !== books || selection !== books.selection) return;
      const { history = [], ...selected } = data.selected ?? {};
      const rosterKey = JSON.stringify(data.roster);
      if (books.rosterKey !== rosterKey) {
        fill(financesSelector, data.roster.map((m) => h("option", { value: m.member },
          `${m.label} · ${m.role}${m.exited ? " · exited" : ""}`)));
        books.rosterKey = rosterKey;
      }
      books.rows = [...(selected.member === target ? books.rows : []), ...history];
      Object.assign(books, { roster: data.roster, selected: data.selected ? selected : null,
        target: selected.member ?? null, day: data.day, error: "" });
      financesSelector.value = books.target ?? "";
      received = true;
      drawHouseholdBooks();
    } catch (e) {
      if (S.books !== books || selection !== books.selection) return;
      books.error = e.message;
      drawHouseholdBooks();
    } finally {
      books.reading = false;
      if (S.books === books && (selection !== books.selection || (received && books.day < S.rows.at(-1)?.day))) {
        refreshHouseholdBooks();
      }
    }
  }

  function drawHouseholdBooks() {
    const { roster, selected, day, rows, error } = S.books;
    financesSelector.disabled = !roster.length;
    booksStatus.textContent = error || (selected?.statement ? "" : roster.length || day < 0
      ? "Waiting for household records." : "No households have arrived.");
    booksStatus.hidden = !booksStatus.textContent;
    reportBox.hidden = !selected?.statement;
    if (reportBox.hidden) return;
    drawSelectedHouseholdStatement();
    const days = rows.map((r) => r.day);
    borrowerChart.update(days, [
      rows.map((r) => units(r.debt)), rows.map((r) => units(r.debt) + units(r.buckDebt)),
      rows.map((r) => units(r.baselineDebt)),
    ]);
    worthChart.update(days, [rows.map((r) => units(r.worth)), rows.map((r) => units(r.baselineWorth))]);
  }

  function drawSelectedHouseholdStatement() {
    const { roster, selected } = S.books;
    if (!selected?.statement) return;
    const wallet = S.holdings?.member === selected.member ? S.holdings : null;
    const { property, mortgage, income, apr } = selected.profile;
    const mark = wallet?.statement ?? selected.statement;
    borrowerTitle.textContent = roster.find((m) => m.member === selected.member)?.label ?? selected.member;
    const details = [
      selected.represented > 1 ? `Totals for ${selected.represented} households sharing one account and decision schedule.` : "",
      selected.age > 0 ? `Opening age ${Math.floor(selected.age)}.` : "",
      selected.mortgage_payments ? `Opening schedule of ${selected.mortgage_payments} payments at ${dollars(units(selected.payment))} every 30 days.` : "",
      selected.sale_day != null ? `Scheduled sale on day ${selected.sale_day}.` : "",
    ].filter(Boolean).join(" ");
    fill(borrowerDetails, h("p", { class: "hint" },
      `Arrived on day ${selected.arrived}. ` + (details ? details + " " : "")
      + (BigInt(property) ? `${dollars(units(property))} property, ${dollars(units(mortgage))} opening mortgage `
        + `at ${pct2(apr * 100)}, ${dollars(units(income))} annual income.`
        : `${dollars(units(income))} annual investment contributions.`)),
      wallet ? h("p", { class: "hint" }, `Block ${wallet.block} · BUCK cash totals all household accounts. Basket holdings value the open receipts.`) : null,
      h("dl", { class: "kv" },
        h("dt", {}, "External mortgage remaining"), h("dd", {}, usdAmount(mark.buck.mortgage)),
        h("dt", {}, "BUCK principal outstanding"), h("dd", {}, buckAmount(wallet?.principal ?? selected.principal)),
        h("dt", {}, "BUCK debt at current mark"), h("dd", {}, usdAmount(mark.buck.buck_debt)),
        h("dt", {}, "Paid to the mortgage lender"),
        h("dd", {}, usd(units(mark.buck.normal_bank_paid) + units(mark.buck.refinance))),
        h("dt", {}, "Last action"), h("dd", {}, wallet?.action ?? selected.action)),
      (wallet?.error ?? selected.error) ? h("p", { class: "hint" }, wallet?.error ?? selected.error) : null);
    borrowerBooks.update(mark);
  }

  function drawControls() {
    const st = S.status;
    diagnosticsButton.hidden = !S.local;
    diagnosticsButton.disabled = !S.rows.length;
    const live = S.link?.state === "live";
    applyPrices.disabled = !live || !S.priceTape;
    runBtn.disabled = !live;
    resetBtn.disabled = !(live || S.link?.state === "done");
    runBtn.textContent = st?.paused ? "Run" : "Pause";
    for (const b of stepBtns) b.disabled = !live;
    gasGroup.style.display = S.local ? "none" : "";
    for (const b of chainBtns) {
      b.setAttribute("aria-pressed", String(b.dataset.chain === (st?.chain ?? "l2")));
      b.disabled = !live;
    }
    if (st && live) {
      const bits = [st.paused ? `paused at day ${st.day}` : st.step_left !== null && st.step_left !== undefined
        ? `stepping (${st.step_left + 1} to go)` : "running",
        ...(S.local ? ["in this tab"] : [`wheel on ${(st.chain ?? "l2").toUpperCase()} gas`])];
      const last = S.rows[S.rows.length - 1];
      if (last?.shockActive) bits.push(`${last.shockActive} shock${last.shockActive > 1 ? "s" : ""} under way`);
      stateChip.textContent = bits.join(" · ");
    }
  }

  function drawWallet() {
    const last = S.rows[S.rows.length - 1];
    if (S.local) return drawHouseholdWallet(last);
    walletStatus.hidden = true;
    if (!S.saver || !last) {
      keyLine.textContent = "Your key appears once the world is built.";
      saveBtn.disabled = true;
      receiptsBox.replaceChildren();
      balancesBox.replaceChildren();
      return;
    }
    saveBtn.disabled = false;
    keyLine.replaceChildren("Your key (simulated, kept in this browser): ",
      h("code", { title: S.saver.address }, `${S.saver.address.slice(0, 6)}…${S.saver.address.slice(-4)}`));
    const opt = tokenSel.querySelector("option[value=hint]");
    if (opt) opt.textContent = `the basket's choice (${S.info.tokens[choice(last)]?.symbol ?? "?"})`;
    devs().forEach((d, i) => {
      const o = tokenSel.querySelector(`option[value="${i}"]`);
      if (o) {
        o.textContent = `${S.info.tokens[i].symbol}: pool ${(d / 100).toFixed(1)}% off its average`
          + (d > MAX_DEVIATION_BP ? " (refused now)" : "");
      }
    });

    const onChain = new Map((S.holdings?.receipts ?? []).map((r) => [r.id, r]));
    const list = receipts();
    // One block per receipt: what it would pay now against what it cost,
    // and against keeping the TOKEN instead -- the comparison that is exact.
    const blocks = list.map((rec) => {
      const tok = S.info.tokens[rec.i];
      const sym = tok?.symbol ?? "?";
      const head = (...extra) => h("div", { class: "receipt-head" },
        h("b", {}, `#${rec.id}`), ` ${sym}, saved on day ${rec.day}`, ...extra);
      if (rec.redeemedDay !== undefined) {
        const paidIn = (rec.paid ?? []).map(([i]) => (i < 0 ? "BUCK" : S.info.tokens[i]?.symbol))
          .filter(Boolean).join(", ");
        return h("li", { class: "receipt done" }, head(`, paid on day ${rec.redeemedDay}`),
          h("dl", { class: "kv savings-amounts" },
            h("dt", {}, "Saved"), h("dd", {}, walletQuantity(rec.usd, "USD")),
            h("dt", {}, `Paid${paidIn ? ` in ${paidIn}` : ""}`),
            h("dd", { class: "paid" }, walletQuantity(rec.paidUsd, "USD"), walletReturn(rec.paidUsd / rec.usd - 1, true))));
      }
      const c = onChain.get(rec.id);
      const worth = !c?.live ? null
        : equityWorth(c.shares, c.basis, { sp: last.sp, lam: last.lam, chg: last.chg });
      const worthUsd = worth ? (Number(worth.paid) / 1e6) * last.bu : null;
      const markRoi = last.kind === "equity" && worth && c.basis > 0n
        ? Number(worth.claim - c.basis) / Number(c.basis) : null;
      const held = (Number(BigInt(rec.amount)) / 10 ** (tok?.decimals ?? 18)) * prices(last, rec.i).usdc;
      return h("li", { class: "receipt" },
        head(c?.live ? h("button", { type: "button", onclick: () => redeem(rec, worthUsd) }, "Redeem") : null),
        h("dl", { class: "kv savings-amounts" },
          h("dt", {}, "Saved"), h("dd", {}, walletQuantity(rec.usd, "USD")),
          last.kind === "equity" && worth ? [h("dt", {}, "Open basis (BUCK)"),
            h("dd", {}, walletCurrency(c.basis, "BUCK")), h("dt", {}, "Share mark (BUCK)"),
            h("dd", {}, walletCurrency(worth.claim, "BUCK"), markRoi == null ? null : walletReturn(markRoi, true))] : [],
          h("dt", { title: last.kind === "equity"
            ? "What redeeming would pay now, in BUCK valued at the BUCK/USDC pool"
            : "What redeeming would pay now, in TOKENs valued at their USDC pools" }, "Worth now"),
          h("dd", { class: "worth" }, worthUsd === null ? "…"
            : [walletQuantity(worthUsd, "USD"), walletReturn(worthUsd / rec.usd - 1, true)]),
          worth ? [h("dt", {}, last.kind === "equity" ? "Payout in BUCK" : "Payout value in BUCK of TOKENs"),
            h("dd", {}, walletCurrency(worth.paid, "BUCK"))] : [],
          h("dt", {}, `Kept the ${sym} instead`),
          h("dd", {}, walletQuantity(held, "USD"), walletReturn(held / rec.usd - 1, true))));
    });
    fill(receiptsBox, list.length === 0 ? h("p", { class: "empty" }, "No savings yet.")
      : h("ul", { class: "receipts" }, blocks));

    const bal = (S.holdings?.balances ?? []).map((b, i) => [b, i]).filter(([b]) => b > 0n);
    const buck = S.holdings?.buck ?? 0n;
    fill(balancesBox, bal.length === 0 && buck === 0n ? null : [
      h("h3", { class: "grid-title" }, "In your wallet"),
      h("dl", { class: "kv wallet savings-amounts" },
        buck > 0n ? [h("dt", {}, "BUCK"),
          h("dd", {}, walletCurrency(buck, "BUCK"), walletQuantity(units(buck) * last.bu, "USD"))] : [],
        bal.flatMap(([b, i]) => {
          const t = S.info.tokens[i];
          const n = Number(b) / 10 ** t.decimals;
          return [h("dt", {}, t.symbol), h("dd", {}, walletToken(b, t), walletQuantity(n * prices(last, i).usdc, "USD"))];
        }))]);
  }

  function drawHouseholdWallet(last) {
    const wallet = S.holdings;
    saveBtn.disabled = !wallet || S.walletBusy || wallet.blocked || BigInt(wallet.available) <= 0n;
    walletStatus.textContent = wallet?.retry ? "BUCK purchased. The basket deposit can be retried."
      : wallet?.blocked ? "The household is finishing a transaction." : "";
    walletStatus.hidden = !walletStatus.textContent;
    if (!wallet || !last) {
      keyLine.textContent = "Available after the household opens.";
      fill(balancesBox);
      fill(receiptsBox);
      return;
    }
    keyLine.replaceChildren(`${wallet.label} account `, h("code", { title: wallet.owner },
      `${wallet.owner.slice(0, 6)}…${wallet.owner.slice(-4)}`), ` · Block ${wallet.block}`);
    fill(balancesBox, h("dl", { class: "kv wallet savings-amounts" },
      h("dt", {}, "USD in this account"), h("dd", {}, walletCurrency(wallet.cash, "USDC")),
      wallet.cash !== wallet.statement.buck.cash ? [h("dt", {}, "Total household USDC cash"),
        h("dd", {}, walletCurrency(wallet.statement.buck.cash, "USDC"))] : [],
      h("dt", {}, "USD available to save"), h("dd", {}, walletCurrency(wallet.available, "USDC")),
      h("dt", {}, "BUCK cash in this account"),
      h("dd", {}, walletCurrency(wallet.buck, "BUCK"), walletCurrency(wallet.buckCash.primaryUsd, "USD")),
      BigInt(wallet.buckCash.other) || BigInt(wallet.buckCash.otherUsd) ? [
        h("dt", {}, "BUCK cash in other household accounts"),
        h("dd", {}, walletCurrency(wallet.buckCash.other, "BUCK"), walletCurrency(wallet.buckCash.otherUsd, "USD")),
      ] : [],
      h("dt", {}, "Total household BUCK cash"),
      h("dd", {}, walletCurrency(wallet.buckCash.total, "BUCK"), walletCurrency(wallet.statement.buck.held, "USD")),
      h("dt", {}, "Basket holdings (all receipts)"),
      h("dd", {}, walletCurrency(wallet.basket.mark, "BUCK"), walletCurrency(wallet.statement.buck.basket, "USD"))));
    const blocks = wallet.receipts.map((rec) => {
      const shares = BigInt(rec.shares);
      const paid = [BigInt(rec.paid) > 0n ? walletCurrency(rec.paid, "BUCK") : null,
        ...rec.inKind.map(([address, amount]) => {
          const token = S.info.tokens.find((t) => t.address.toLowerCase() === address.toLowerCase());
          return token ? walletToken(amount, token) : null;
        })].filter(Boolean);
      return h("li", { class: `receipt${shares ? "" : " done"}` },
        h("div", { class: "receipt-head" }, h("b", {}, `#${rec.id}`), ` Saved on day ${rec.day}`,
          shares ? h("button", { type: "button", disabled: S.walletBusy || wallet.blocked,
            onclick: () => householdWalletAction("redeem", rec.id) }, "Redeem") : null),
        h("dl", { class: "kv savings-amounts" },
          h("dt", {}, "USD spent"), h("dd", {}, walletCurrency(rec.usd, "USDC")),
          shares ? [h("dt", {}, "Open basis"), h("dd", {}, walletCurrency(rec.basis, "BUCK")),
            h("dt", {}, "Share mark"), h("dd", {}, walletCurrency(rec.mark, "BUCK"))] : [],
          paid.length ? [h("dt", {}, "Paid to wallet"), h("dd", {}, paid)] : []));
    });
    fill(receiptsBox, wallet.retry ? h("button", { type: "button", disabled: S.walletBusy,
      onclick: () => householdWalletAction("retry") }, "Retry basket deposit") : null,
    blocks.length ? h("ul", { class: "receipts" }, blocks) : h("p", { class: "empty" }, "No manual deposits yet."));
  }

  // Each TOKEN/BUCK pool's distance from its recent average (bp): the deposit guard's measure.
  const devs = () => (S.holdings?.ticks ?? []).map((t) => deviationBp(t.tick, t.twap));
  const choice = (last) => chooseIndex(S.holdings?.hint, last.weights, devs(), MAX_DEVIATION_BP);

  // The basket's commodities bought on HOLD_FROM_DAY at the savings index's
  // value that day, and held: a fixed bundle's value moves by eq_hold's ratio.
  const heldLine = (rows) => {
    const a = rows.findIndex((r) => r.day >= HOLD_FROM_DAY && r.hold > 0 && r.D !== null);
    return rows.map((r, i) => (a < 0 || i < a || !(r.hold > 0) ? null : rows[a].D * (r.hold / rows[a].hold)));
  };
  const overHolding = (rows) => {
    const held = heldLine(rows);
    const last = rows[rows.length - 1];
    const h0 = held[held.length - 1];
    return last && last.D !== null && h0 ? last.D / h0 - 1 : null;
  };

  S.activate = () => {
    if (S.started) return;
    S.started = true;
    connect();
  };
}
