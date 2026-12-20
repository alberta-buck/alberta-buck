// Compare funded adoption paths in the mature local Savings world, one process per arm.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";

import { toFunctionSelector } from "viem";
import { circulationDefaults, communitySettings } from "../sandbox/src/savings/community.js";
import { loadAnyArtifact, nodeWebevmSession, repoRoot } from "../src/nodefs.js";
import { SavingsWorld, SAVINGS_NODE_OPTIONS } from "../src/scenarios/savings-world.js";

const arms = {
  "fixed-2": { start: 2, end: 2, adoptionDays: 0 },
  "fixed-5": { start: 5, end: 5, adoptionDays: 0 },
  "fixed-10": { start: 10, end: 10, adoptionDays: 0 },
  "fixed-25": { start: 25, end: 25, adoptionDays: 0 },
  slow: { start: 2, end: 10, adoptionDays: 730 },
  rapid: { start: 2, end: 10, adoptionDays: 90 },
  decline: { start: 10, end: 2, adoptionDays: 90 },
};
const usage = `node core/js/bin/savings-circulation.mjs --arm ${Object.keys(arms).join("|")} [options]`;
const { values: args } = parseArgs({
  options: {
    "senior-liens": { type: "boolean" },
    ...Object.fromEntries(["business-borrowers", "wealth-usd", "convert-pct", "ticks-per-day", "k0-pct", "debtor-rate", "adoption-days"]
      .map((key) => [key, { type: "string" }])),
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
  console.log("--business-borrowers 0–10000 adds one commercial cohort. --senior-liens reserves existing mortgage claims.");
  console.log("--wealth-usd <per citizen> replaces --capital-usd, including business cash. --convert-pct 0–100 protects the rest.");
  console.log("--ticks-per-day 1–48, --k0-pct 10–90, --debtor-rate 0–1000 per year, --adoption-days 0–36500.");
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
  const { start, end } = arms[args.arm];
  const adoptionDays = integerOption("adoption-days", arms[args.arm].adoptionDays, 36500, 0);
  const ticks = integerOption("ticks-per-day", 1, 48);
  const k0Pct = integerOption("k0-pct", 50, 90, 10);
  const businesses = integerOption("business-borrowers", 0, 10000, 0);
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
    "scenario.seed": 41404,
    "scenario.business_borrowers": businesses,
    "scenario.senior_liens": Boolean(args["senior-liens"]),
    "scenario.prices": "history",
    "scenario.price_noise_pct": 0,
    "scenario.ticks_per_day": ticks,
    ...(wealth && { "scenario.operating_wealth_usd": wealth }),
    "scenario.operating_convert_pct": convert,
    "scenario.borrower": "custom",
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
    "agents.HouseholdPopulationAgent.saver_rate": 0,
    "agents.HouseholdPopulationAgent.investor_rate": 0,
    "agents.HouseholdPopulationAgent.surplus_policy": "adaptive",
    "deploy.k0": k0Pct / 100,
    "machine.accumulation_enabled": true,
    "machine.protected_core": false,
    "machine.sleeve_warmup_days": 60,
  });
  const rosterKey = "agents.HouseholdPopulationAgent.opening_members";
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
  const openingCitizens = openingHouseholds * citizensPerHousehold;
  const { kctrl } = world.world;
  const [info, k0, kMin, kMax] = await Promise.all([
    world.info(),
    session.call(kctrl, "buckK0"),
    session.call(kctrl, "buckKMin"),
    session.call(kctrl, "buckKMax"),
  ]);
  assert.equal(k0, BigInt(k0Pct) * 10n ** 16n);
  assert.equal(info.genesis_timestamp, String(SAVINGS_NODE_OPTIONS.genesisTimestamp));
  assert.equal(info.accumulation, true, "expected deployed accumulation sleeve");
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
  let fundingRefusals = 0, creditRefusals = 0;
  for (let day = 0; day < days; day++) {
    const frame = await world.step(null, { sampleBasket: true });
    const { operating_economy: op, households, sv, market_diagnostics: market } = frame;
    assert.equal(frame.day, day);
    const scaled = (value, field, scale = 1e6) => {
      if (value == null || !/^-?\d+$/.test(String(value)) || !Number.isFinite(Number(value))) {
        throw new Error(`day ${day}: missing or invalid ${field}`);
      }
      return Number(value) / scale;
    };
    const expectedAdoption = adoptionDays > day
      ? start * 100 + Math.floor((end - start) * 100 * day / adoptionDays)
      : end * 100;
    assert.equal(op?.adoption_bp, expectedAdoption, `day ${day}: unexpected adoption`);
    const arrivals = Math.floor(day * citizenRate * 4 / 1461);
    assert.equal(op.citizens, openingCitizens + arrivals, `day ${day}: unexpected operating population`);
    assert.equal(op.arrived_citizens, arrivals);
    assert.equal(BigInt(op.entrant_usdc), BigInt(op.opening_usdc) * BigInt(arrivals) / BigInt(openingCitizens));
    assert.equal(op.opening_usdc, String((wealth ? BigInt(openingCitizens) * BigInt(wealth) : BigInt(capitalUsd)) * 1_000_000n), `day ${day}: unexpected operating capital`);
    if (!debtorRate) assert.equal(households?.scheduled, 10 + Number(businesses > 0), `day ${day}: unexpected household roster`);
    assert.equal(op.reserve_currency, "BUCK");
    // A quoted issue can fail the live funding or credit checks. Preserve
    // each revert in the journal and reject any other transaction mismatch.
    for (const entry of session.mismatches.slice(fundingRefusals + creditRefusals)) {
      const issue = entry.tag === "credit:issue" && entry.outcome === "revert" && entry.tx;
      if (issue && entry.err.endsWith(fundingSelector)) fundingRefusals++;
      else if (issue && entry.err.endsWith(creditSelector)) creditRefusals++;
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
    assert.equal(BigInt(op.opening_usdc) + BigInt(op.entrant_usdc) + BigInt(op.sold_usdc) + sales,
      BigInt(op.banked_usdc) + BigInt(op.bought_usdc));
    assert.equal(BigInt(frame.supply), BigInt(market.pooled_net_buck) + BigInt(market.outside_pools_buck));
    const debtors = world.pop.members.filter((member) => member.p.role === "debtor");
    const debtorsTotal = (value) => Number(debtors.reduce((sum, member) => sum + value(member), 0n)) / 1e6;
    const samples = frame.basket_samples.map((v) => scaled(v, "tick BVIB", 1e18));
    assert.equal(samples.length, ticks);
    const row = {
      tick_abs_error: samples.reduce((n, v) => n + Math.abs(1 - v), 0) / ticks,
      tick_signed_error: samples.reduce((n, v) => n + 1 - v, 0) / ticks,
      arm: args.arm, day, ...(day === 0 && { controls }),
      k, k_at_floor: BigInt(frame.buckK) === kMin, k_at_ceiling: BigInt(frame.buckK) === kMax,
      price: scaled(frame.buck_usd, "USD/BUCK"),
      bvib: scaled(frame.basketVal, "BVIB", 1e18),
      supply: scaled(frame.supply, "supply"),
      share_price_buck: scaled(sv?.sp, "basket share price", 1e18),
      basket_lien_buck: scaled(sv?.L, "basket lien"),
      net_issued_buck: scaled(frame.eq_net_issued, "LOW net issuance"),
      book_net_issued_buck: scaled(frame.book_net_issued, "TWAP net issuance"),
      book_ceiling_buck: scaled(frame.book_ceiling, "TWAP issuance ceiling"),
      sleeve_value_buck: scaled(frame.sleeve_value, "sleeve value"),
      pooled_net_buck: scaled(market.pooled_net_buck, "BUCK across all pools"),
      outside_pools_buck: scaled(market.outside_pools_buck, "BUCK outside pools"),
      pool_usdc: scaled(market?.pool_usdc, "USDC pool balance"),
      pool_buck: scaled(market?.pool_buck, "BUCK pool balance"),
      adoption_bp: op.adoption_bp, citizens: op.citizens, businesses: op.businesses,
      ...Object.fromEntries(opMoney.map((field) => [field, scaled(op[field], field)])),
      investor_wallet_buck: scaled(households.investor_wallet_buck, "investor wallet BUCK"),
      investor_wait_count: households.investor_wait_count,
      investor_basket_count: households.investor_basket_count,
      household_principal_buck: scaled(households.drawn, "household principal"),
      debtor_count: debtors.reduce((n, m) => n + (m.represented ?? 1), 0),
      debtor_annual_income_usd: debtorsTotal((m) => m.incomeAnnual),
      debtor_monthly_payment_usd: debtorsTotal((m) => m.payment),
      debtor_interest_usd: debtorsTotal((m) => m.externalInterest),
      debtor_refinanced_usdc: debtorsTotal((m) => m.calendarMachine.refinanced),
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
      funding_refusals: fundingRefusals, credit_refusals: creditRefusals,
      household_errors: households.errors, household_exits: households.exited,
    };
    if (day === 0) {
      for (const field of ["pool_usdc", "pool_buck", "supply", "price", "bvib", "annual_payroll_buck",
        "liquid_target_buck", ...(convert ? ["liquid_operating_buck", "bought_usdc"] : []), "payroll_accrual_buck"]) {
        assert.ok(row[field] > 0, `day 0: no funded exposure for ${field}`);
      }
    }
    console.log(JSON.stringify(row));
  }
}
