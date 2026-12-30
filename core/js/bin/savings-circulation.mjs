// Compare funded adoption paths in the mature local Savings world, one process per arm.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";

import { toFunctionSelector } from "viem";
import { circulationDefaults, communitySettings, growthSettings } from "../sandbox/src/savings/community.js";
import { loadAnyArtifact, nodeWebevmSession, repoRoot } from "../src/nodefs.js";
import { DEFAULT_BASKET_OPENING_BUCK } from "../src/scenarios/savings-presets.js";
import { SavingsWorld, SAVINGS_NODE_OPTIONS } from "../src/scenarios/savings-world.js";

// Whole-number scenario settings passed through unchanged when present.
const passThrough = ["owner-cohorts", "owner-loans-usd", "owner-loans-per-year-usd", "owner-ltv-pct", "owner-apr-bp", "owner-service-pct", "owner-turnover-pct", "owner-prepay-x", "owner-interest-local-pct", "owner-accept-discount-bp", "owner-local-lending", "owner-lender-returns", "owner-wealthy-pct", "owner-wealthy-asks-bp", "owner-wealthy-look-years", "bootstrap-exit-days", "bootstrap-exit-start", "bootstrap-floor-pct", "bootstrap-deposit-surplus", "liquidity-buck",
  "operating-basket-saving-pct", "operating-firm-assets-pct", "operating-firm-credit-days", "operating-firm-repay-pct", "operating-firm-repay-wear-pct", "operating-share-saving-pct", "operating-share-yield-pct", "operating-mid-days", "operating-asset-books", "operating-asset-insured-pct", "operating-firm-renewal-pct", "operating-technology-pct", "operating-wages-follow-basket", "operating-wage-share-pct", "operating-firm-spread-pct", "operating-customer-switch-pct", "operating-outside-trade", "operating-cushion-from-savings", "operating-usual-pay-days", "operating-yield-homes-pct", "operating-trust-pct", "operating-expecting", "operating-project-pct", "operating-project-timing-pct", "operating-project-weeks", "operating-sellers-spend-pct", "owner-home-renewal-pct", "owner-newcomer-loan-pct", "liquidity-wage-days"];
const arms = {
  "fixed-2": { start: 2, end: 2, adoptionDays: 0 },
  "fixed-5": { start: 5, end: 5, adoptionDays: 0 },
  "fixed-10": { start: 10, end: 10, adoptionDays: 0 },
  "fixed-20": { start: 20, end: 20, adoptionDays: 0 },
  "fixed-25": { start: 25, end: 25, adoptionDays: 0 },
  "grow-20": { start: 10, end: 20, adoptionDays: 60 },
  slow: { start: 2, end: 10, adoptionDays: 730 },
  launch: { start: 0, end: 10, adoptionDays: 90 },
  rapid: { start: 2, end: 10, adoptionDays: 90 },
  decline: { start: 10, end: 2, adoptionDays: 90 },
  page: { start: growthSettings["scenario.operating_adoption_start_pct"], end: growthSettings["scenario.operating_adoption_end_pct"],
    adoptionDays: growthSettings["scenario.operating_adoption_days"] },
};
// The page's settings whose options are not simply their names.
const pageOptions = { "operating-usdc-flows": "usdc-flows", "operating-mature-opening": "mature-opening", "senior-liens": "senior-liens",
  "operating-wages-first": "wages-first", "operating-save-buck-proceeds": "save-buck-proceeds", "operating-firm-cash-days": "firm-cash-days",
  "basket-opening-buck": "basket-opening-buck", "operating-improvement-pct": "improvement-pct", "operating-portfolio-pct": "portfolio-pct",
  "operating-portfolio-days": "portfolio-days", "operating-payroll-buffer-days": "payroll-buffer-days", "operating-wealth-usd": "wealth-usd",
  "operating-convert-pct": "convert-pct", "ticks-per-day": "ticks-per-day", "citizens-per-household": "citizens-per-household",
  "citizen-arrival-rate": "citizens-per-year" };
/** Start from the savings page's own default economy. Options still win. */
function fillFromPage(args) {
  for (const [key, value] of Object.entries(growthSettings)) {
    const name = key.replace(/^scenario\./, "").replaceAll("_", "-");
    const option = passThrough.includes(name) ? name : pageOptions[name];
    if (option) args[option] ??= typeof value === "boolean" ? value : String(value);
  }
  args["maintenance-only"] ??= true;
}
const usage = `node core/js/bin/savings-circulation.mjs --arm ${Object.keys(arms).join("|")} [options]`;
const { values: args } = parseArgs({
  options: {
    route: { type: "string" },
    "near-payoff": { type: "boolean" },
    "no-featured": { type: "boolean" },
    "usdc-flows": { type: "boolean" },
    "mature-opening": { type: "boolean" },
    "maintenance-only": { type: "boolean" },
    "no-pair-trading": { type: "boolean" },
    "sleeve-parity": { type: "boolean" },
    "wages-first": { type: "boolean" },
    "save-buck-proceeds": { type: "boolean" },
    "firm-cash-days": { type: "string" },
    tune: { type: "string", multiple: true },
    "senior-liens": { type: "boolean" },
    ...Object.fromEntries(["basket-opening-buck", "owner-reserve-pct", "improvement-pct", "citizens", "citizen-stop-day", "household-stop-day", "portfolio-pct", "saver-rate", "investor-rate",
      "portfolio-days", "conversion-days", "payroll-buffer-days", "business-borrowers", "wealth-usd", "convert-pct", "ticks-per-day", "k0-pct", "debtor-rate", "adoption-days"]
      .map((key) => [key, { type: "string" }])),
    ...Object.fromEntries([...passThrough, "k-anchor-days", "k-leak-days", "seed", "prices"].map((key) => [key, { type: "string" }])),
    arm: { type: "string" },
    days: { type: "string" },
    "citizens-per-household": { type: "string" },
    "citizens-per-year": { type: "string" },
    "debtor-multiplier": { type: "string" },
    "capital-usd": { type: "string" },
    "external-budget-usd": { type: "string" },
    "external-days": { type: "string" },
    help: { type: "boolean", short: "h" },
  },
});
if (args.help) {
  console.log(usage);
  console.log("--arm page starts from the savings page's default economy. Any option below changes it.");
  console.log("--near-payoff retains only the nearly-paid cohort of opening borrowers. Requires --citizens.");
  console.log("--no-featured omits the sandbox custom borrower to match the Python mature roster.");
  console.log("--mature-opening settles opening reserves and portfolio before day 0. Requires --usdc-flows.");
  console.log("--basket-opening-buck <whole BUCK> sets the initial commodity deposit, default 50,000,000.");
  console.log("--maintenance-only uses the local sandbox's default basket without accumulation.");
  console.log("--investor-rate and --saver-rate set annual detailed household arrivals, independently of --citizens-per-year.");
  console.log("--route direct|routed|best selects market execution. Default is direct.");
  console.log("--citizens overrides opening headcount. --citizen-stop-day caps elapsed days of entries. --household-stop-day ends detailed arrivals.");
  console.log("--payroll-buffer-days 0–365 protects each firm’s upcoming USDC wages before market purchases.");
  console.log("--usdc-flows settles complementary USDC payroll and consumption. --portfolio-pct 0–100 adds a separate BUCK reserve.");
  console.log("--improvement-pct 0–100 spends a share of past USDC wage savings on local projects every 30 days.");
  console.log("--owner-reserve-pct 0–100 reserves mature opening proceeds to buy discounted BUCK and retire debt.");
  console.log("--portfolio-days sets the ramp, --conversion-days ends new portfolio buys. Omit stops for unlimited duration.");
  console.log("--business-borrowers 0–10000 adds one commercial cohort. --senior-liens reserves existing mortgage claims.");
  console.log("--wealth-usd <per citizen> replaces --capital-usd, including business cash. --convert-pct 0–100 protects the rest.");
  console.log("--ticks-per-day 1–48, --k0-pct 10–90, --debtor-rate 0–1000 per year, --adoption-days 0–36500.");
  console.log(`${passThrough.map((key) => "--" + key).join(", ")}: whole numbers, see owner-cohorts.js and bootstrap-exit.js.`);
  console.log("--no-pair-trading with --maintenance-only leaves parity sizing only. --sleeve-parity cuts sleeve credit as BUCK gets cheap.");
  console.log("--tune DAY:setting=value changes a live setting before that day, such as 30:operating_portfolio_pct=10. Repeatable.");
  console.log("--firm-cash-days N lets firms fill BUCK reserves from cash above N days of USDC wages.");
  console.log("--save-buck-proceeds counts USDC from citizens' surplus BUCK wages as savings.");
  console.log("--wages-first lets firms use protected cash for BUCK bills due this pay period.");
  console.log("--k-anchor-days N moves resting K toward working K by 1/N a day. --k-leak-days N sets the pull back to resting K, default 0 for none. The contract default is 365.");
  console.log("--seed <integer>. --prices history|revert|three-phase|median|flat|sine.");
  console.log("--days <closes> counts from day 0. Default is 31.");
  console.log("--citizens-per-household <integer> accepts 1–100,000. Default is 10.");
  console.log("--citizens-per-year <integer> adds 0–10,000,000 citizens per year with per-capita funding. Default is 0.");
  console.log("--debtor-multiplier <integer> scales named opening debtor cohorts, up to 10,000 households each. Default is 1.");
  console.log("--external-budget-usd <integer> optionally endows outside customers once, up to 100,000,000.");
  console.log(`--external-days <integer> spans 1–36,500 days of outside sales. Default is ${circulationDefaults.operating_external_days}.`);
  console.log("--capital-usd <integer> accepts 1–100,000,000. Default is 1,000,000.");
} else {
  await run();
}

function integerOption(name, defaultValue, max = Number.MAX_SAFE_INTEGER, min = 1) {
  const value = args[name] ?? String(defaultValue);
  const parsed = Number(value);
  if (!/^(0|[1-9]\d*)$/.test(value) || parsed < min || parsed > max) {
    throw new Error(`--${name} must be an integer from ${min} to ${max}`);
  }
  return parsed;
}

async function run() {
  if (!Object.hasOwn(arms, args.arm)) throw new Error(usage);
  if (args.arm === "page") fillFromPage(args);
  const { start, end } = arms[args.arm];
  const adoptionDays = integerOption("adoption-days", arms[args.arm].adoptionDays, 36500, 0);
  const ticks = integerOption("ticks-per-day", 1, 48);
  const k0Pct = integerOption("k0-pct", 50, 90, 10);
  const businesses = integerOption("business-borrowers", 0, 10000, 0);
  const optionalDay = (key) => args[key] == null ? null : integerOption(key, 0, 36500, 0);
  const citizenStop = optionalDay("citizen-stop-day");
  const householdStop = optionalDay("household-stop-day");
  const conversionDays = optionalDay("conversion-days");
  const citizens = args.citizens && integerOption("citizens", 0, 10_000_000);
  const nearPayoff = args["near-payoff"];
  if (nearPayoff && (!citizens || businesses)) {
    throw new Error("--near-payoff requires --citizens and no commercial cohort");
  }
  const debtorRate = integerOption("debtor-rate", 0, 1000, 0);
  if (args["wealth-usd"] && args["capital-usd"]) throw new Error("Specify only one source of opening funds");
  const wealth = args["wealth-usd"] && integerOption("wealth-usd", 0, 1_000_000);
  const convert = integerOption("convert-pct", 100, 100, 0);
  const days = integerOption("days", 31);
  const citizensPerHousehold = integerOption("citizens-per-household", 10, 100_000);
  const citizenRate = integerOption("citizens-per-year", 0, 10_000_000, 0);
  const debtorMultiplier = integerOption("debtor-multiplier", 1);
  const defaultExternalBudget = circulationDefaults.operating_external_budget_usd;
  const externalBudget = integerOption("external-budget-usd", defaultExternalBudget, 100_000_000, 0);
  const externalDays = integerOption("external-days", circulationDefaults.operating_external_days, 36_500);
  const capitalUsd = integerOption("capital-usd", 1_000_000, 100_000_000);

  const root = repoRoot();
  const pricePath = "core/js/artifacts/savings-prices.json";
  const priceData = readFileSync(join(root, pricePath));
  const prices = JSON.parse(priceData);
  if (!prices.series.history.length || prices.series.history.some((tape) => tape.length < days)) {
    throw new Error("--days exceeds the packaged historical price horizon");
  }

  const sets = communitySettings({
    ...Object.fromEntries(Object.entries(circulationDefaults).map(([key, value]) => [`scenario.${key}`, value])),
    "scenario.community": "mature",
    "scenario.seed": integerOption("seed", 41404),
    ...Object.fromEntries(passThrough.filter((key) => args[key] != null)
      .map((key) => [`scenario.${key.replaceAll("-", "_")}`, integerOption(key, 0, Number.MAX_SAFE_INTEGER, 0)])),
    ...(citizens && { "scenario.operating_citizens": citizens }),
    ...(citizenStop != null && { "scenario.operating_arrival_days": citizenStop }),
    ...(householdStop != null && { "agents.HouseholdPopulationAgent.arrival_days": householdStop }),
    ...(conversionDays != null && { "scenario.operating_conversion_days": conversionDays }),
    "scenario.operating_portfolio_pct": integerOption("portfolio-pct", 0, 100, 0),
    "scenario.operating_portfolio_days": integerOption("portfolio-days", 0, 36500, 0),
    "scenario.operating_trade_diagnostics": true,
    "scenario.operating_conversion_route": args.route ?? "direct",
    "scenario.operating_usdc_flows": Boolean(args["usdc-flows"]),
    "scenario.operating_improvement_pct": integerOption("improvement-pct", 0, 100, 0),
    "scenario.operating_owner_reserve_pct": integerOption("owner-reserve-pct", 0, 100, 0),
    ...(args["mature-opening"] && { "scenario.operating_mature_opening": true }),
    "scenario.operating_payroll_buffer_days": integerOption("payroll-buffer-days", 0, 365, 0),
    "scenario.business_borrowers": businesses,
    "scenario.senior_liens": Boolean(args["senior-liens"]),
    "scenario.prices": args.prices ?? "history",
    "scenario.price_noise_pct": 0,
    "scenario.ticks_per_day": ticks,
    ...(wealth && { "scenario.operating_wealth_usd": wealth }),
    "scenario.operating_convert_pct": convert,
    "scenario.borrower": args["no-featured"] || nearPayoff ? "" : "custom",
    "scenario.citizens_per_household": citizensPerHousehold,
    "scenario.citizen_arrival_rate": citizenRate,
    "scenario.operating_farm": true,
    "scenario.operating_capital_usd": capitalUsd,
    "scenario.operating_reserve_currency": "BUCK",
    "scenario.operating_external_budget_usd": externalBudget,
    "scenario.operating_external_days": externalDays,
    "scenario.operating_adoption_start_pct": start,
    "scenario.operating_adoption_end_pct": end,
    "scenario.operating_adoption_days": adoptionDays,
    "agents.HouseholdPopulationAgent.debtor_rate": debtorRate,
    "agents.HouseholdPopulationAgent.saver_rate": integerOption("saver-rate", 0, 1000, 0),
    "agents.HouseholdPopulationAgent.investor_rate": integerOption("investor-rate", 0, 1000, 0),
    "agents.HouseholdPopulationAgent.surplus_policy": "adaptive",
    "deploy.k0": k0Pct / 100,
    "scenario.basket_opening_buck": integerOption("basket-opening-buck", DEFAULT_BASKET_OPENING_BUCK),
    "machine.accumulation_enabled": !args["maintenance-only"],
    "machine.protected_core": false,
    // K floats under its PID by default, with no pull back to its starting value.
    "machine.k_leak_days": 0,
    ...Object.fromEntries(["k-anchor-days", "k-leak-days"].filter((key) => args[key] != null)
      .map((key) => [`machine.${key.replaceAll("-", "_")}`, integerOption(key, 0, 36500, 0)])),
    ...(args["wages-first"] && { "scenario.operating_wages_first": true }),
    ...(args["firm-cash-days"] != null && { "scenario.operating_firm_cash_days": integerOption("firm-cash-days", 0, 365, 0) }),
    ...(args["save-buck-proceeds"] && { "scenario.operating_save_buck_proceeds": true }),
    ...(args["no-pair-trading"] && { "machine.pair_trading": false }),
    ...(args["sleeve-parity"] && { "machine.sleeve_parity": true }),
    "machine.sleeve_warmup_days": 60,
  });
  const rosterKey = "agents.HouseholdPopulationAgent.opening_members";
  if (nearPayoff) {
    sets[rosterKey] = sets[rosterKey].filter((m) => m.role !== "debtor" || m.id === "nearly-paid");
    assert.equal(sets[rosterKey].filter((m) => m.role === "debtor").length, 1);
  }
  if (debtorMultiplier !== 1) {
    sets[rosterKey] = sets[rosterKey].map((member) => {
      if (member.role !== "debtor" || member.id === "business-owners") return member;
      const represented = (member.represented ?? 1) * debtorMultiplier;
      if (!Number.isSafeInteger(represented) || represented < 1 || represented > 10_000) {
        throw new Error(`--debtor-multiplier makes ${member.id} represent more than 10,000 households`);
      }
      return { ...member, represented };
    });
  }
  const { default: identity } = await import("../src/identity.js");
  const session = await nodeWebevmSession({ nodeOptions: SAVINGS_NODE_OPTIONS });
  const world = new SavingsWorld({
    session, identity, prices, sets, artifacts: loadAnyArtifact,
    urArtifact: JSON.parse(readFileSync(join(root, "alberta_buck/sim/artifacts/UniversalRouter.json"), "utf8")),
  });
  await world.boot();
  const population = world.pop.pop;
  const named = population.opening_members.reduce((count, member) =>
    count + (member.role === "saver" ? 0 : member.represented), 0);
  const openingHouseholds = population.initial_investors + population.initial_debtors
    + population.initial_retirees + named + Number(Boolean(world.pop.openingDebtor));
  const openingCitizens = citizens ?? openingHouseholds * citizensPerHousehold;
  const { kctrl } = world.world;
  const [info, k0, kMin, kMax] = await Promise.all([
    world.info(),
    session.call(kctrl, "buckK0"),
    session.call(kctrl, "buckKMin"),
    session.call(kctrl, "buckKMax"),
  ]);
  assert.equal(k0, BigInt(k0Pct) * 10n ** 16n);
  assert.equal(info.genesis_timestamp, String(SAVINGS_NODE_OPTIONS.genesisTimestamp));
  assert.equal(info.accumulation, !args["maintenance-only"], "unexpected accumulation setting");
  assert.equal(info.basket_opening_buck, sets["scenario.basket_opening_buck"]);
  assert.equal(info.protected_core, false, "expected unprotected basket");
  const controls = {
    settings: sets, featured_borrower: world.openingDebtor, genesis_timestamp: info.genesis_timestamp,
    start_date: info.start_date, price_artifact: pricePath,
    price_sha256: createHash("sha256").update(priceData).digest("hex"),
    closes: days, debtor_multiplier: debtorMultiplier,
    k0: Number(k0) / 1e18, k_min: Number(kMin) / 1e18, k_max: Number(kMax) / 1e18,
  };

  const fundingSelector = toFunctionSelector("InsufficientMintFunding()");
  const creditSelector = toFunctionSelector("CreditExceeded()");
  // A relief quote can go stale before settlement. Both refusals move no funds.
  const reliefSelectors = ["ReliefLiquidityLimit()", "BadAuthorization()"].map((name) => toFunctionSelector(name));
  let fundingRefusals = 0, creditRefusals = 0, reliefRefusals = 0;
  const eventOffsets = new Map();
  const tunes = (args.tune ?? []).map((text) => {
    const match = /^(\d+):(\w+)=(\d+)$/.exec(text);
    if (!match) throw new Error(`--tune ${text} must be DAY:setting=whole number`);
    return { day: Number(match[1]), key: `scenario.${match[2]}`, value: Number(match[3]) };
  });
  // The schedules below are known only until a tune changes them.
  const firstTune = (name) => Math.min(Infinity, ...tunes.filter(({ key }) => key === `scenario.${name}`).map(({ day }) => day));
  const adoptionTuned = firstTune("operating_adoption_end_pct"), arrivalsTuned = firstTune("citizen_arrival_rate");
  let refinanceIssue = 0n, investmentIssue = 0n, premiums = 0n;
  for (let day = 0; day < days; day++) {
    const due = tunes.filter((tune) => tune.day === day);
    if (due.length) world.tune(Object.fromEntries(due.map(({ key, value }) => [key, value])));
    const frame = await world.step(null, { sampleBasket: true });
    const { operating_economy: op, households, sv, market_diagnostics: market } = frame;
    assert.equal(frame.day, day);
    const scaled = (value, field, scale = 1e6) => {
      if (value == null || !/^-?\d+$/.test(String(value)) || !Number.isFinite(Number(value))) {
        throw new Error(`day ${day}: missing or invalid ${field}`);
      }
      return Number(value) / scale;
    };
    const trusting = args["operating-trust-pct"] && day > adoptionDays;
    const expectedAdoption = day >= adoptionTuned || trusting ? op?.adoption_bp : adoptionDays > day
      ? start * 100 + Math.floor((end - start) * 100 * day / adoptionDays)
      : end * 100;
    assert.equal(op?.adoption_bp, expectedAdoption, `day ${day}: unexpected adoption`);
    const arrivals = day >= arrivalsTuned ? op.arrived_citizens : Math.floor(Math.min(day, citizenStop ?? day) * citizenRate * 4 / 1461);
    assert.equal(op.citizens, openingCitizens + arrivals, `day ${day}: unexpected operating population`);
    assert.equal(op.arrived_citizens, arrivals);
    assert.equal(BigInt(op.entrant_usdc), BigInt(op.opening_usdc) * BigInt(arrivals) / BigInt(openingCitizens));
    assert.equal(op.opening_usdc, String((wealth ? BigInt(openingCitizens) * BigInt(wealth) : BigInt(capitalUsd)) * 1_000_000n), `day ${day}: unexpected operating capital`);
    if (!debtorRate) assert.equal(households?.scheduled, sets[rosterKey].length + Number(Boolean(world.pop.openingDebtor)), `day ${day}: unexpected household roster`);
    assert.equal(op.reserve_currency, "BUCK");
    // A quoted issue can fail the live funding or credit checks. Preserve
    // each revert in the journal and reject any other transaction mismatch.
    for (const entry of session.mismatches.slice(fundingRefusals + creditRefusals + reliefRefusals)) {
      const issue = entry.tag === "credit:issue" && entry.outcome === "revert" && entry.tx;
      if (issue && entry.err.endsWith(fundingSelector)) fundingRefusals++;
      else if (issue && entry.err.endsWith(creditSelector)) creditRefusals++;
      else if (entry.tag === "credit:reduce" && entry.outcome === "revert" && entry.tx
          && reliefSelectors.some((selector) => entry.err.endsWith(selector))) reliefRefusals++;
      else assert.fail(`day ${day}: unexpected transaction ${JSON.stringify(entry)}`);
    }

    const k = scaled(frame.buckK, "K", 1e18);
    const opMoney = [
      "entrant_usdc", "annual_payroll_buck", "liquid_operating_buck", "liquid_target_buck",
      "citizen_buck", "business_buck", "citizen_mid_target_buck", "citizen_mid_shortfall_buck",
      "external_budget_usdc", "external_remaining_usdc", "external_sales_usdc",
      "banked_usdc", "bought_usdc", "sold_usdc", "payroll_buck", "payroll_accrual_buck",
      "payroll_arrears_buck", "payroll_accrued_unpaid_buck", "spending_buck", "spending_gap_buck",
      "supplier_buck", "supplier_accrual_buck", "supplier_arrears_buck", "basket_buck",
    ];
    for (const field of Object.keys(op)) {
      if (/_(usdc|buck)$/.test(field) && !opMoney.includes(field)) opMoney.push(field);
    }
    if (op.protected_usdc != null) {
      assert.equal(BigInt(op.banked_usdc), BigInt(op.protected_usdc) + BigInt(op.convertible_usdc));
      assert.equal(BigInt(op.banked_usdc), BigInt(op.citizen_checking_usdc) + BigInt(op.citizen_emergency_usdc) + BigInt(op.business_usdc));
    }
    assert.equal(BigInt(op.supplier_accrual_buck), BigInt(op.supplier_buck) + BigInt(op.supplier_arrears_buck));
    assert.equal(BigInt(op.payroll_accrual_buck), BigInt(op.payroll_buck) + BigInt(op.payroll_accrued_unpaid_buck));
    const sales = BigInt(op.external_sales_usdc);
    assert.equal(sales, BigInt(externalBudget) * 1_000_000n * BigInt(Math.min(day + 1, externalDays)) / BigInt(externalDays));
    assert.equal(sales, op.business_cohorts.reduce((sum, f) => sum + BigInt(f.external_sales_usdc), 0n));
    assert.equal(sales + BigInt(op.external_remaining_usdc), BigInt(op.external_budget_usdc));
    const vendors = BigInt(op.household_sales_usdc ?? 0);
    if (args["usdc-flows"]) {
      assert.equal(BigInt(op.payroll_due_usdc), BigInt(op.payroll_usdc) + BigInt(op.payroll_arrears_usdc));
      assert.equal(BigInt(op.planned_spending_usdc), BigInt(op.spending_usdc) + BigInt(op.spending_gap_usdc));
      if (op.improvements_usdc != null) {
        assert.equal(BigInt(op.improvements_usdc), op.business_cohorts.reduce((sum, f) => sum + BigInt(f.improvements_usdc), 0n));
        assert.equal(BigInt(op.saved_usdc) + BigInt(op.released_usdc ?? 0) + BigInt(op.improvements_usdc) + BigInt(op.spending_usdc)
          + BigInt(op.spending_arrears_usdc), BigInt(op.payroll_usdc) + BigInt(op.dividends_usdc ?? 0) + BigInt(op.sale_proceeds_usdc ?? 0));
      }
      assert.equal(vendors, op.business_cohorts.reduce((sum, f) => sum + BigInt(f.household_sales_usdc), 0n));
      assert.equal(BigInt(op.daily_flows.household_sales_usdc), op.business_cohorts.reduce((sum, f) => sum + BigInt(f.daily_flows.household_sales_usdc), 0n));
      assert.ok(vendors <= world.pop.members.reduce((sum, m) => sum + m.livingPaid, 0n));
    }
    for (const [side, unit] of [["buy", "usdc"], ["sell", "buck"]]) {
      const parts = ["depth_limited", "refused", "unquoted", "filled", "unfilled"];
      if (op.conversion_trades) parts.push("partial", "approval_stalled");
      if (side === "buy") parts.push("cash_limited");
      assert.equal(BigInt(op[side + "_intended_" + unit]),
        parts.reduce((sum, key) => sum + BigInt(op[side + "_" + key + "_" + unit]), 0n));
    }
    const opening = op.mature_opening;
    if (op.property_owner) {
      const owner = op.property_owner, issued = opening.settlement.issuer;
      assert.equal(BigInt(owner.initial_reserve_usdc), BigInt(owner.spent_usdc) + BigInt(owner.remaining_reserve_usdc));
      assert.equal(BigInt(issued.usdc_balance), BigInt(owner.cash_usdc) + BigInt(owner.spent_usdc));
      assert.equal(BigInt(issued.liability_buck), BigInt(owner.principal_buck) + BigInt(owner.retired_buck));
    }
    assert.equal(Boolean(opening), Boolean(args["mature-opening"]));
    if (opening) {
      assert.equal(opening.opening_usdc, op.opening_usdc);
      assert.equal(BigInt(opening.reserve_target_buck) + BigInt(opening.portfolio_target_buck),
        BigInt(opening.received_buck) + BigInt(opening.reserve_shortfall_buck) + BigInt(opening.portfolio_shortfall_buck));
    }
    assert.equal(BigInt(op.opening_usdc) + BigInt(op.entrant_usdc) + BigInt(op.sold_usdc) + sales + vendors
      + BigInt(frame.owner_cohorts?.interest_local_usdc ?? 0) + BigInt(frame.owner_cohorts?.invested_usdc ?? 0)
      + BigInt(op.sellers_spent_usdc ?? 0) + BigInt(frame.owner_cohorts?.lender?.returned_usdc ?? 0) + BigInt(op.exports_usdc ?? 0) - BigInt(op.imports_usdc ?? 0),
      BigInt(op.banked_usdc) + BigInt(op.bought_usdc) + BigInt(op.buy_partial_usdc ?? 0) + BigInt(opening?.paid_usdc ?? 0)
        + BigInt(op.released_usdc ?? 0) - BigInt(op.basket_saving_usdc ?? 0) - BigInt(op.cushion_saving_usdc ?? 0)
        - BigInt(op.market_shares_usdc ?? 0) - BigInt(op.market_homes_usdc ?? 0));
    assert.equal(BigInt(frame.supply), BigInt(market.pooled_net_buck) + BigInt(market.outside_pools_buck));
    const debtors = world.pop.members.filter((member) => member.p.role === "debtor");
    const debtorsTotal = (value) => Number(debtors.reduce((sum, member) => sum + value(member), 0n)) / 1e6;
    // Only actual receipts change the bank balance. The principal is
    // separate from sale proceeds and includes financed insurance.
    for (const m of debtors) {
      assert.equal(m.mortgage0 + m.externalInterest - m.externalPaid, m.mortgage, m.member);
      const events = m.refinanceMachine.events;
      for (const event of events.slice(eventOffsets.get(m) ?? 0)) {
        if (event.status !== "confirmed" || event.operation !== "issue") continue;
        const { spendable, premium, principal } = event.amounts;
        assert.equal(BigInt(spendable) + BigInt(premium), BigInt(principal), m.member);
        if (event.kind === "invest") investmentIssue += BigInt(spendable);
        else refinanceIssue += BigInt(spendable);
        premiums += BigInt(premium);
      }
      eventOffsets.set(m, events.length);
    }
    const total = (value) => Number(world.pop.members.reduce((sum, m) => sum + value(m), 0n)) / 1e6;
    const samples = frame.basket_samples.map((v) => scaled(v, "tick BVIB", 1e18));
    assert.equal(samples.length, ticks);
    const row = {
      tick_abs_error: samples.reduce((n, v) => n + Math.abs(1 - v), 0) / ticks,
      tick_signed_error: samples.reduce((n, v) => n + 1 - v, 0) / ticks,
      arm: args.arm, day, ...(day === 0 && { controls }),
      ...(opening && day === 0 && { mature_opening: opening }),
      ...(op.property_owner && { property_owner: op.property_owner }),
      ...(frame.live_changes && { live_changes: frame.live_changes }),
      ...(frame.owner_cohorts && { owner_cohorts: frame.owner_cohorts }),
      ...(frame.community_liquidity && { community_liquidity: frame.community_liquidity }),
      ...(frame.bootstrap_exit && { bootstrap_exit: frame.bootstrap_exit }),
      ...(args["operating-trust-pct"] && { adoption_bp: op.adoption_bp }),
      ...(op.yield_ppm !== undefined && { yield: op.yield_ppm / 1e6 }),
      ...(op.output_a_person_ppm && { output_a_person: op.output_a_person_ppm / 1e6, assets_a_person: op.assets_a_person_ppm / 1e6,
        ...(op.firms_losing_ppm !== undefined && { firms_losing: op.firms_losing_ppm / 1e6, firm_skill: op.firm_skill_ppm / 1e6 }),
        ...(op.assets_wanted_ppm && { assets_wanted: op.assets_wanted_ppm / 1e6 }) }),
      k, k_at_floor: BigInt(frame.buckK) === kMin, k_at_ceiling: BigInt(frame.buckK) === kMax,
      price: scaled(frame.buck_usd, "USD/BUCK"),
      bvib: scaled(frame.basketVal, "BVIB", 1e18),
      supply: scaled(frame.supply, "supply"),
      supply_breakdown: frame.supply_breakdown,
      basket_ownership: frame.basket_ownership,
      share_price_buck: scaled(sv?.sp, "basket share price", 1e18),
      basket_lien_buck: scaled(sv?.L, "basket lien"),
      net_issued_buck: scaled(frame.eq_net_issued, "LOW net issuance"),
      book_net_issued_buck: scaled(frame.book_net_issued, "TWAP net issuance"),
      book_ceiling_buck: scaled(frame.book_ceiling, "TWAP issuance ceiling"),
      sleeve_value_buck: info.accumulation ? scaled(frame.sleeve_value, "sleeve value") : 0,
      pooled_net_buck: scaled(market.pooled_net_buck, "BUCK across all pools"),
      outside_pools_buck: scaled(market.outside_pools_buck, "BUCK outside pools"),
      pool_usdc: scaled(market?.pool_usdc, "USDC pool balance"),
      pool_buck: scaled(market?.pool_buck, "BUCK pool balance"),
      adoption_bp: op.adoption_bp, citizens: op.citizens, businesses: op.businesses,
      ...Object.fromEntries(opMoney.map((field) => [field, scaled(op[field], field)])),
      ...(op.conversion_trades && {
        conversion_trades: op.conversion_trades, conversion_commodity_balances: op.conversion_commodity_balances,
        ...Object.fromEntries(Object.entries(op).filter(([key]) => /^route_.+_orders$/.test(key))),
      }),
      investor_wallet_buck: scaled(households.investor_wallet_buck, "investor wallet BUCK"),
      investor_wait_count: households.investor_wait_count,
      investor_basket_count: households.investor_basket_count,
      household_principal_buck: scaled(households.drawn, "household principal"),
      household_opening_usdc: total((m) => m.calendarMachine.actualOpening),
      household_income_usdc: total((m) => m.calendarMachine.wagesPaid + m.calendarMachine.pensionPaid),
      household_living_usdc: total((m) => m.livingPaid),
      household_bank_living_usdc: total((m) => m.livingPaid) - Number(vendors) / 1e6,
      household_insurance_usdc: total((m) => m.extPremium),
      household_closing_usdc: total((m) => m.switchPaid + m.penaltyPaid),
      household_market_buys_usdc: total((m) => m.marketPurchases),
      household_market_sales_usdc: total((m) => m.marketSales),
      debtor_count: debtors.reduce((n, m) => n + (m.represented ?? 1), 0),
      debtor_annual_income_usd: debtorsTotal((m) => m.incomeAnnual),
      debtor_monthly_payment_usd: debtorsTotal((m) => m.payment),
      debtor_interest_usd: debtorsTotal((m) => m.externalInterest),
      debtor_refinanced_usdc: debtorsTotal((m) => m.calendarMachine.refinanced),
      debtor_refinance_issued_buck: Number(refinanceIssue) / 1e6,
      debtor_investment_issued_buck: Number(investmentIssue) / 1e6,
      debtor_premium_issued_buck: Number(premiums) / 1e6,
      debtor_retired_buck: debtorsTotal((m) => m.unwound),
      debtor_relief_buck: debtors.some((m) => m.ledger.at(-1).jub == null) ? null : debtorsTotal((m) => m.ledger.at(-1).jub),
      debtor_mortgage_opening_usd: debtorsTotal((member) => member.mortgage0),
      debtor_mortgage_usd: debtorsTotal((member) => member.mortgage),
      debtor_insured_face_usd: debtorsTotal((member) => member.face),
      debtor_buys_usdc: debtorsTotal((member) => member.marketPurchases),
      debtor_sales_usdc: debtorsTotal((member) => member.marketSales),
      debtor_external_paid_usdc: debtorsTotal((member) => member.externalPaid),
      debtor_principal_buck: debtorsTotal((member) => BigInt(member.ledger.at(-1).drawn)),
      household_messages: world.pop.members.filter((m) => m.ledger?.length && m.lastError)
        .map((m) => ({ member: m.member, action: m.lastAction, reason: m.lastError })),
      funding_refusals: fundingRefusals, credit_refusals: creditRefusals, relief_refusals: reliefRefusals,
      household_errors: households.errors, household_exits: households.exited,
    };
    if (day === 0) {
      const funded = expectedAdoption && convert && !opening ? ["liquid_operating_buck", "bought_usdc"] : [];
      const adopted = expectedAdoption ? ["annual_payroll_buck", "liquid_target_buck", "payroll_accrual_buck"] : [];
      for (const field of ["pool_usdc", "pool_buck", "supply", "price", "bvib", ...funded, ...adopted]) {
        assert.ok(row[field] > 0, `day 0: no funded exposure for ${field}`);
      }
    }
    console.log(JSON.stringify(row));
  }
}
